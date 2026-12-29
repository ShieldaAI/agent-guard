import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { ControlRoom, RoomAgent } from './control.js';
import { controlPage } from './control-page.js';
import { weak } from './decide-http.js';
import { AdapterError, isAdapterError } from './errors.js';

/** Someone who may open the control page. */
export interface ControlPerson {
  /** Their own random key: 43-256 base64url characters. `newControlKey()` makes one. */
  key: string;
  /**
   * `decide`: may answer for every agent, pause, and switch tools off. `own`: the same answers, but
   * only for agents whose `owner` in the team file is this person's name; may also pause everyone.
   * `watch`: may only look.
   */
  may: 'decide' | 'own' | 'watch';
}
/** Options for `startControlServer()`. */
export interface ControlServerOptions {
  room: ControlRoom;
  /** People by name. The name is what the log records next to a decision. */
  people: Readonly<Record<string, ControlPerson>>;
  /** Port; default 0 (any free port). */
  port?: number;
  /** Address to listen on; default `127.0.0.1`. Plain HTTP: anywhere else put TLS in front. */
  host?: string;
  /**
   * The address people open when TLS or a proxy sits in front, for example `https://agents.example.com`.
   * `link()` then uses it.
   */
  publicUrl?: string;
  /**
   * Also let running agents reach their tools here, for `agent-guard-connect`. The server writes one
   * private file per agent into this folder, `<agent id>.key`, new on every start.
   */
  agentKeys?: { folder: string };
}
/** A running control server. */
export interface ControlServer {
  readonly server: Server;
  /** For example `http://127.0.0.1:7400`. */
  readonly url: string;
  /** The page address for one person, under `publicUrl` when there is one. The key is after the `#`, which browsers do not send to the server. */
  link(person: string): string;
  /** Lets an agent started later in through `agent-guard-connect`: writes its key file. */
  admit(agentId: string): void;
  close(): Promise<void>;
}

const LIMIT = 1_048_576;
const digest = (key: string): Buffer => createHash('sha256').update(key).digest();
/** A new random key for one person. */
export const newControlKey = (): string => randomBytes(32).toString('base64url');

class Refused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
type Body = { readonly [key: string]: unknown };

async function readBody(request: IncomingMessage): Promise<Body> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new Refused(400, 'REQUEST_INVALID');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > LIMIT) throw new Refused(413, 'REQUEST_TOO_LARGE');
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Refused(400, 'REQUEST_INVALID');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Refused(400, 'REQUEST_INVALID');
  return parsed as Body;
}
function text(body: Body, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value === '' || value.length > 1_000) throw new Refused(400, 'REQUEST_INVALID');
  return value;
}

/**
 * Serves the control page and, when asked, the agents' own tool calls. A person opens
 * `link('name')`; every request carries their key, and what they decide is recorded under
 * their name. An agent's key reaches only that agent's tools, never the page.
 */
export async function startControlServer(options: ControlServerOptions): Promise<ControlServer> {
  const bad = (name: string): never => {
    throw new AdapterError('INVALID_OPTIONS', name);
  };
  if (options === null || typeof options !== 'object' || typeof options.room?.snapshot !== 'function') bad('ROOM');
  const { room } = options;
  const owners = new Set(room.snapshot({ arguments: false }).roles.map(role => role.owner));
  const people = Object.entries(options.people ?? {}).map(([name, value]) => {
    if (
      name.trim() === '' ||
      typeof value?.key !== 'string' ||
      !/^[A-Za-z0-9_-]{43,256}$/.test(value.key) ||
      weak(value.key)
    )
      bad('PEOPLE_KEY');
    if (!['decide', 'own', 'watch'].includes(value.may)) bad('PEOPLE_MAY');
    // A misspelled name would leave agents without the person who answers for them.
    if (value.may === 'own' && !owners.has(name)) bad('PEOPLE_OWN_NOTHING');
    return { name, key: value.key, hash: digest(value.key), may: value.may };
  });
  if (people.length === 0 || new Set(people.map(item => item.key)).size !== people.length) bad('PEOPLE');
  const host = options.host ?? '127.0.0.1';
  if (typeof host !== 'string' || (isIP(host) === 0 && host !== 'localhost')) bad('HOST');
  const port = options.port ?? 0;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) bad('PORT');
  let shown: URL | undefined;
  if (options.publicUrl !== undefined) {
    if (typeof options.publicUrl !== 'string' || !URL.canParse(options.publicUrl)) bad('PUBLIC_URL');
    shown = new URL(options.publicUrl);
    // The page lives at the root, and a key must not cross a network in the clear.
    const near = ['127.0.0.1', 'localhost', '[::1]'].includes(shown.hostname);
    if (!(shown.protocol === 'https:' || (near && shown.protocol === 'http:')) || shown.href !== `${shown.origin}/`)
      bad('PUBLIC_URL');
  }
  /** The very agent a key was made for: its id may belong to another one later. */
  const agents = new Map<string, RoomAgent>();
  /** The hash of its key by agent id. */
  const hashes = new Map<string, string>();
  /** `Writer.key` and `writer.key` are one file on many disks: two agents would share a key. */
  const files = new Map<string, string>();
  const folder = options.agentKeys?.folder;
  const admit = (id: string): void => {
    const agent = room.agent(id);
    if (folder === undefined || agent === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id))
      return bad('AGENT');
    const taken = files.get(id.toLowerCase());
    if (taken !== undefined && taken !== id && room.agent(taken) !== undefined) return bad('AGENT_CASE');
    files.set(id.toLowerCase(), id);
    const key = randomBytes(32).toString('base64url');
    const file = join(folder, `${id}.key`);
    // A new file, never through a link someone left there.
    rmSync(file, { force: true });
    writeFileSync(file, key, { mode: 0o600, flag: 'wx' });
    const hash = digest(key).toString('hex');
    agents.delete(hashes.get(id) ?? '');
    agents.set(hash, agent);
    hashes.set(id, hash);
  };
  if (folder !== undefined) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const id of room.agentIds()) admit(id);
  }
  const named = (may: ControlPerson['may']): string[] => people.filter(item => item.may === may).map(item => item.name);
  const answers = { all: named('decide'), own: named('own') };
  /** What someone who answers only for their own agents may do. Stopping everyone is always safe. */
  const isOwn = (route: string, body: Body, name: string): boolean => {
    if (route === '/api/pause' && body.role === undefined) return true;
    if (route === '/api/pause' || route === '/api/resume')
      return typeof body.role === 'string' && room.ownerOf({ role: body.role }) === name;
    if (typeof body.id !== 'string') return false;
    if (route === '/api/end-standing') return room.ownerOf({ standing: body.id }) === name;
    return (route === '/api/approve' || route === '/api/decline') && room.ownerOf({ call: body.id }) === name;
  };
  const page = controlPage(null);
  // A page on another site could point its own host name at this address (DNS rebinding).
  const names = new Set([
    '127.0.0.1',
    'localhost',
    '[::1]',
    isIP(host) === 6 ? `[${host}]` : host,
    ...(shown ? [shown.hostname] : []),
  ]);
  const find = (header: string | undefined): Buffer | undefined =>
    header !== undefined && header.startsWith('Bearer ') && header.length < 300 ? digest(header.slice(7)) : undefined;

  const decide = async (route: string, body: Body, by: string): Promise<unknown> => {
    switch (route) {
      case '/api/approve': {
        const next = body.next as { calls: number; minutes: number } | undefined;
        const outcome = await room.approve(text(body, 'id'), {
          by,
          digest: text(body, 'digest'),
          ...(next === undefined ? {} : { next }),
        });
        return { status: outcome.status, ...('code' in outcome ? { code: outcome.code } : {}) };
      }
      case '/api/decline':
        room.decline(text(body, 'id'), { by });
        return {};
      case '/api/pause':
      case '/api/resume': {
        const role = body.role === undefined ? undefined : text(body, 'role');
        if (route === '/api/pause') room.pause(role, { by });
        else room.resume(role, { by });
        return {};
      }
      case '/api/switch':
        if (typeof body.on !== 'boolean') throw new Refused(400, 'REQUEST_INVALID');
        room.switchTool(text(body, 'tool'), body.on, { by });
        return {};
      case '/api/end-standing':
        room.endStanding(text(body, 'id'), { by });
        return {};
      default:
        throw new Refused(404, 'ROUTE_NOT_FOUND');
    }
  };

  // Checked often: connections that say nothing would otherwise keep people out for half a minute.
  const timing = { requestTimeout: 15_000, headersTimeout: 5_000, connectionsCheckingInterval: 2_000 };
  const server = createServer({ maxHeaderSize: 8_192, ...timing }, (req, res) => {
    const send = (status: number, value: string, type: string): void => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': page.policy,
        // The rest of a request that was too long is not read.
        ...(status === 413 ? { Connection: 'close' } : {}),
      });
      res.end(value);
    };
    const json = (status: number, value: unknown): void => send(status, JSON.stringify(value), 'application/json');
    void (async () => {
      try {
        // For the platform that runs it. Says only that the process answers.
        if (req.url === '/healthz' && req.method === 'GET') return send(200, 'ok', 'text/plain');
        const site = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
        if (!names.has(site)) throw new Refused(403, 'REQUEST_DENIED');
        const { origin } = req.headers;
        if (
          origin !== undefined &&
          origin !== shown?.origin &&
          (!URL.canParse(origin) || new URL(origin).host !== req.headers.host)
        )
          throw new Refused(403, 'REQUEST_DENIED');
        const route = req.url ?? '';
        if (route === '/' && req.method === 'GET') return send(200, page.html, 'text/html; charset=utf-8');
        const key = find(req.headers.authorization);
        if (route.startsWith('/agent/')) {
          // Found by the hash of the key: how long that takes says nothing about the key itself.
          const hash = key?.toString('hex') ?? '';
          const agent = agents.get(hash);
          // An agent's key is not for browsers: a page that got hold of one gets nothing.
          const gone = agent !== undefined && room.agent(agent.id) !== agent;
          if (gone) {
            agents.delete(hash);
            if (hashes.get(agent.id) === hash) hashes.delete(agent.id);
          }
          if (!agent || gone || origin !== undefined) throw new Refused(401, 'UNAUTHENTICATED');
          if (req.method !== 'POST') throw new Refused(405, 'REQUEST_DENIED');
          const body = await readBody(req);
          if (route === '/agent/tools') return json(200, { tools: agent.tools });
          if (route === '/agent/call')
            return json(200, await agent.call({ name: text(body, 'name'), input: body.input ?? {} }));
          throw new Refused(404, 'ROUTE_NOT_FOUND');
        }
        const who = key && people.find(item => timingSafeEqual(item.hash, key));
        if (!who) throw new Refused(401, 'UNAUTHENTICATED');
        if (req.method !== 'POST') throw new Refused(405, 'REQUEST_DENIED');
        const body = await readBody(req);
        if (route === '/api/state') return json(200, { you: who.name, may: who.may, answers, room: room.snapshot() });
        if (who.may === 'watch') throw new Refused(403, 'ONLY_WATCHING');
        if (who.may === 'own' && !isOwn(route, body, who.name)) throw new Refused(403, 'NOT_YOURS');
        return json(200, await decide(route, body, who.name));
      } catch (error) {
        if (error instanceof Refused) return json(error.status, { error: error.code });
        if (isAdapterError(error)) return json(error.code === 'APPROVAL_NOT_FOUND' ? 404 : 409, { error: error.code });
        if (!req.destroyed)
          process.emitWarning('Agent Guard control server: internal error', {
            code: 'AGENT_GUARD_CONTROL_INTERNAL',
            detail: error instanceof Error ? (error.stack ?? error.message) : String(error),
          });
        return json(500, { error: 'INTERNAL_ERROR' });
      }
    })();
  });
  server.maxConnections = 256;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new AdapterError('INVALID_OPTIONS', 'HOST');
  const url = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`;
  return Object.freeze({
    server,
    url,
    link: (name: string) => `${shown?.origin ?? url}/#${people.find(item => item.name === name)?.key ?? bad('PERSON')}`,
    admit,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  });
}
