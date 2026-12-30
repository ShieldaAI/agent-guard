#!/usr/bin/env node
// agent-guard-room: runs one control room and its page as a service. Settings that differ between
// machines, and every secret, come from environment variables.
import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ControlRoom, type ControlRoomOptions } from './control.js';
import { startControlServer, type ControlPerson, type ControlServer } from './control-http.js';
import { weak } from './decide-http.js';
import { AdapterError } from './errors.js';
import { isRoutes, roomRoutes, routeChanges } from './routes.js';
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
       agent-guard-room FILE --save-routes PATH
                                        write what the agents do without a person to PATH, then stop
       agent-guard-room FILE --check-routes PATH
                                        for CI: exit with 1 when that differs from PATH

FILE is a JavaScript module: export default { team, tools, people: { Mia: 'decide' } }

The two routes commands need no environment, start no agent and call no tool.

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

/** Opens the file once, so what is checked is what is written. */
function saveRoutes(path: string, text: string): void {
  const file = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o666);
  try {
    // A typo must not cost anyone their room file.
    const old = readFileSync(file, 'utf8');
    if (old !== '' && !isRoutes(old)) throw new Stop(`${path} is another file. Nothing was changed.`);
    const bytes = Buffer.from(text);
    for (let done = 0; done < bytes.length;) done += writeSync(file, bytes, done, bytes.length - done, done);
    ftruncateSync(file, bytes.length);
  } finally {
    closeSync(file);
  }
}

function routes(file: string, options: ControlRoomOptions, save: string | undefined, check: string | undefined): void {
  // Values of credentials change nothing here, and a CI job should not have them.
  const { credentials: _, ...rest } = options;
  const now = roomRoutes(new ControlRoom(rest).snapshot());
  const path = (save ?? check)!;
  const again = `agent-guard-room ${file} --save-routes ${path}`;
  let text = `${path}: up to date.\n`;
  let code = 0;
  if (save !== undefined) {
    saveRoutes(path, now);
    text = `${path}: saved. Commit it, and check it in CI with --check-routes.\n`;
  } else {
    let saved: string;
    try {
      saved = readFileSync(path, 'utf8');
    } catch {
      throw new Stop(`cannot read ${path}. Create it with: ${again}`);
    }
    if (!isRoutes(saved)) throw new Stop(`${path} is not a routes file. Create it with: ${again}`);
    const changes = routeChanges(saved, now);
    if (changes !== undefined) {
      text = `${path} does not match ${file}.\n\n${changes}\n\nIf this is what you want, save it and have the new file reviewed:\n  ${again}\n`;
      code = 1;
    }
  }
  // The room file may hold a connection open, and a CI job would wait for it.
  process.stdout.write(text, () => process.exit(code));
}

async function load(file: string): Promise<RoomFile> {
  const loaded = ((await import(pathToFileURL(resolve(file)).href)) as { default?: RoomFile }).default;
  if (loaded === null || typeof loaded !== 'object') throw new Stop(`${file} has no default export`);
  return loaded;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      links: { type: 'boolean' },
      'new-secret': { type: 'boolean' },
      'save-routes': { type: 'string' },
      'check-routes': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  const say = (text: string): void => void process.stdout.write(`${text}\n`);
  if (values.help) return say(USAGE.trimEnd());
  if (values['new-secret']) return say(randomBytes(32).toString('base64url'));
  const [file, ...rest] = positionals;
  if (file === undefined || rest.length > 0) throw new Stop(`name one file.\n\n${USAGE}`);
  const { 'save-routes': save, 'check-routes': check } = values;
  if (save !== undefined || check !== undefined) {
    if (!(save ?? check) || (save !== undefined && check !== undefined) || values.links)
      throw new Stop('use one of --save-routes PATH, --check-routes PATH and --links');
    // With nothing left to do Node.js would end with 0, and a check that never ran would pass.
    process.once('beforeExit', () => {
      process.stderr.write(`agent-guard-room: ${file} never finished loading\n`);
      process.exit(2);
    });
    const { people: _, onStart: __, agentKeys: ___, ...options } = await load(file);
    return routes(file, options, save, check);
  }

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

  const { people: named, onStart, agentKeys, ...options } = await load(file);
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
  const usage = String((error as { code?: unknown } | null)?.code).startsWith('ERR_PARSE_ARGS');
  const known = error instanceof Stop || error instanceof AdapterError || usage;
  // For the check, 1 means that the routes differ.
  const checking = process.argv.some(arg => /^--(save|check)-routes(=|$)/.test(arg));
  const text = error instanceof Error ? (known ? error.message : (error.stack ?? error.message)) : String(error);
  process.stderr.write(`agent-guard-room: ${text}\n`);
  process.exit(known || checking ? 2 : 1);
});
