#!/usr/bin/env node
// agent-guard-room: runs one control room and its page as a service. Settings that differ between
// machines, and every secret, come from environment variables.
import { createHmac, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ControlRoom, type ControlRoomOptions } from './control.js';
import { startControlServer, type ControlPerson, type ControlServer } from './control-http.js';
import { weak } from './decide-http.js';
import { AdapterError } from './errors.js';
import { webhook } from './webhook.js';

/** What the room file exports as its default. */
export interface RoomFile extends ControlRoomOptions {
  /** Who may open the page, and what they may do there. Their keys come from AGENT_GUARD_SECRET. */
  people: Readonly<Record<string, ControlPerson['may']>>;
  /** Start your agents here. Without it one agent of every kind is started, each for its `hours`. */
  onStart?: (running: { room: ControlRoom; server: ControlServer }) => unknown;
  /** Folder for the key files of `agent-guard-connect`. */
  agentKeys?: { folder: string };
}

const USAGE = `Usage: agent-guard-room FILE            run the control room in FILE and its page
       agent-guard-room FILE --links    print each person's own link, then stop
       agent-guard-room --new-secret    print a new AGENT_GUARD_SECRET, then stop

FILE is a JavaScript module: export default { team, tools, people: { Mia: 'decide' } }

Environment:
  AGENT_GUARD_SECRET         Required. Everyone's link is made from it, so links stay the same
                             after a restart. Changing it ends all of them.
  AGENT_GUARD_ALERT_WEBHOOK  Where notifications go: a Slack, Discord or Teams webhook, or any
                             https address that takes JSON. Without it nobody is notified.
  AGENT_GUARD_ALERT_LEVEL    urgent: leave out alerts that are only worth knowing.
  AGENT_GUARD_PUBLIC_URL     The address people open, for example https://agents.example.com
  PORT                       Default 7400.
  HOST                       Default 127.0.0.1. In a container 0.0.0.0, with HTTPS in front.

Guide: https://github.com/ShieldaAI/agent-guard/blob/main/docs/host-the-control-room.md
`;
class Stop extends Error {}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      links: { type: 'boolean' },
      'new-secret': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  const say = (text: string): void => void process.stdout.write(`${text}\n`);
  if (values.help) return say(USAGE.trimEnd());
  if (values['new-secret']) return say(randomBytes(32).toString('base64url'));
  const [file, ...rest] = positionals;
  if (file === undefined || rest.length > 0) throw new Stop(`name one file.\n\n${USAGE}`);

  const { env } = process;
  // An empty variable is how many platforms write "not set".
  const get = (name: string): string | undefined => env[name]?.trim() || undefined;
  const secret = get('AGENT_GUARD_SECRET');
  if (secret === undefined || !/^[A-Za-z0-9_-]{43,256}$/.test(secret) || weak(secret))
    throw new Stop('set AGENT_GUARD_SECRET to the output of: agent-guard-room --new-secret');
  const publicUrl = get('AGENT_GUARD_PUBLIC_URL');
  const port = Number(get('PORT') ?? 7400);
  const level = get('AGENT_GUARD_ALERT_LEVEL');
  if (level !== undefined && level !== 'urgent' && level !== 'all')
    throw new Stop('AGENT_GUARD_ALERT_LEVEL is either "urgent" or "all"');

  const loaded = ((await import(pathToFileURL(resolve(file)).href)) as { default?: RoomFile }).default;
  if (loaded === null || typeof loaded !== 'object') throw new Stop(`${file} has no default export`);
  const { people: named, onStart, agentKeys, ...options } = loaded;
  if (named === null || typeof named !== 'object' || Object.keys(named).length === 0)
    throw new Stop(`${file}: people is missing, for example { Mia: 'decide' }`);
  const people = Object.fromEntries(
    Object.entries(named).map(([name, may]) => [
      name,
      { may, key: createHmac('sha256', secret).update(`agent-guard person ${name}`).digest('base64url') },
    ]),
  );
  if (values.links) {
    const base = publicUrl ?? `http://127.0.0.1:${port}`;
    if (!URL.canParse(base)) throw new Stop('AGENT_GUARD_PUBLIC_URL is not an address');
    for (const [name, person] of Object.entries(people))
      say(`${name} (${person.may}): ${new URL(base).origin}/#${person.key}`);
    return;
  }

  const address = get('AGENT_GUARD_ALERT_WEBHOOK');
  const chat =
    address === undefined
      ? undefined
      : webhook({
          url: address,
          ...(publicUrl === undefined ? {} : { page: publicUrl }),
          ...(level === 'urgent' ? { only: level } : {}),
        });
  const { onAlert, onWaiting } = options;
  const room = new ControlRoom({
    ...options,
    ...(chat
      ? {
          onAlert: alert => {
            void chat.onAlert(alert);
            return onAlert?.(alert);
          },
          onWaiting: question => {
            void chat.onWaiting(question);
            return onWaiting?.(question);
          },
        }
      : {}),
  });
  if (!onStart) for (const kind of Object.keys(options.team.agents)) room.start(kind);
  const server = await startControlServer({
    room,
    people,
    port,
    host: get('HOST') ?? '127.0.0.1',
    ...(publicUrl === undefined ? {} : { publicUrl }),
    ...(agentKeys === undefined ? {} : { agentKeys }),
  });
  const stop = (): void => {
    void server.close().finally(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  say(`Page: ${publicUrl ?? server.url}`);
  say(`Personal links: agent-guard-room ${file} --links (with the same environment)`);
  // Also the test that notifications arrive. A restart forgets what was waiting, so it is worth a word.
  if (!chat) say('Notifications: off. Set AGENT_GUARD_ALERT_WEBHOOK to turn them on.');
  else if (
    await chat.send(
      `The control room of ${options.team.name ?? 'your agents'} has started. Alerts and questions will arrive here.`,
    )
  )
    say('Notifications: on, and the first message was accepted.');
  else say('Notifications: NOT WORKING. The first message was not accepted; see the warning.');
  await onStart?.({ room, server });
}

main().catch((error: unknown) => {
  const known = error instanceof Stop || error instanceof AdapterError;
  const text = error instanceof Error ? (known ? error.message : (error.stack ?? error.message)) : String(error);
  process.stderr.write(`agent-guard-room: ${text}\n`);
  process.exit(known ? 2 : 1);
});
