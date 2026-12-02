import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Json } from '@shieldaai/agent-guard';
import { DecisionError, type DecisionService } from './decide.js';

/** Options for `startDecisionServer()`. */
export interface DecisionServerOptions {
  service: DecisionService;
  /**
   * Bearer token for the `/v1/admin/` routes: creating and revoking tasks and approving
   * actions. An independent random secret of 43-256 base64url characters (32 bytes or more).
   * Keep it in the host; never give it to the agent side.
   */
  adminToken: string;
  /** Port; default 0 (any free port). */
  port?: number;
  /**
   * Address to listen on; default `127.0.0.1`. The server speaks plain HTTP: on any other
   * address put it behind TLS (a sidecar or a reverse proxy) on a network only your services reach.
   */
  host?: string;
  /** Largest request body, in bytes. Integer 1,024-16,777,216, default 1,048,576. */
  maxRequestBytes?: number;
  /** Time to receive a request, in milliseconds. Integer 1,000-120,000, default 10,000. */
  requestTimeoutMs?: number;
  /** Open TCP connections. Integer 1-4,096, default 256. */
  maxConnections?: number;
  /** Requests handled at once; more get REQUEST_RATE_LIMITED. Integer 2-4,096, default 128. */
  maxActiveRequests?: number;
  /** Requests per minute per token. Integer 1-1,000,000, default 1,200. */
  requestsPerMinutePerCredential?: number;
  /**
   * Requests one token may have in progress at once (a held `/v1/wait` counts), so one task
   * cannot take every slot from the others. Integer 1-4,096, default 8.
   */
  maxActiveRequestsPerCredential?: number;
}

/** A running decision server. */
export interface DecisionServer {
  readonly server: Server;
  /** For example `http://127.0.0.1:8787`. */
  readonly url: string;
  close(): Promise<void>;
}

/** Codes the HTTP layer adds to the service's own `DecisionError` codes. */
export type DecisionHttpErrorCode =
  | 'UNAUTHENTICATED'
  | 'REQUEST_DENIED'
  | 'ROUTE_NOT_FOUND'
  | 'REQUEST_TOO_LARGE'
  | 'REQUEST_TIMEOUT'
  | 'REQUEST_RATE_LIMITED'
  | 'INTERNAL_ERROR';

const STATUS: Readonly<Record<string, number>> = Object.freeze({
  REQUEST_INVALID: 400,
  UNAUTHENTICATED: 401,
  REQUEST_DENIED: 403,
  ROUTE_NOT_FOUND: 404,
  TASK_NOT_FOUND: 404,
  ACTION_NOT_FOUND: 404,
  TASK_EXISTS: 409,
  APPROVAL_NOT_ACCEPTED: 409,
  REQUEST_TOO_LARGE: 413,
  TASK_LIMIT: 429,
  REQUEST_RATE_LIMITED: 429,
  REQUEST_TIMEOUT: 408,
  INTERNAL_ERROR: 500,
});
const RETRYABLE = new Set(['TASK_LIMIT', 'REQUEST_RATE_LIMITED', 'REQUEST_TIMEOUT']);
const TASK_ROUTES = new Set(['/v1/decide', '/v1/wait', '/v1/report', '/v1/task']);
const ADMIN_ROUTES = new Set([
  '/v1/admin/create-task',
  '/v1/admin/revoke-task',
  '/v1/admin/task-status',
  '/v1/admin/pending',
  '/v1/admin/approve',
  '/v1/admin/reject',
]);
const WINDOW_MS = 60_000;
const MAX_TRACKED_CREDENTIALS = 16_384;

class HttpError extends Error {
  constructor(readonly code: DecisionHttpErrorCode) {
    super(code);
  }
}
type Body = { readonly [key: string]: Json };
/** A token with few distinct characters (`aaaa…`) was typed, not generated. */
export function weak(token: string): boolean {
  return new Set(token).size < 16;
}
const digest = (token: string): Buffer => createHash('sha256').update(token).digest();

function bounded(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < min || selected > max)
    throw new DecisionError('INVALID_OPTIONS', name);
  return selected;
}
function only(body: Body, allowed: readonly string[]): void {
  for (const key of Object.keys(body))
    if (!allowed.includes(key))
      // The field's name only when it looks like one: an error never repeats request data.
      throw new DecisionError('REQUEST_INVALID', /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) ? key : 'body');
}
async function readBody(request: IncomingMessage, limit: number): Promise<Body> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new DecisionError('REQUEST_INVALID', 'content-type');
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError('REQUEST_TOO_LARGE');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > limit) throw new HttpError('REQUEST_TOO_LARGE');
    chunks.push(bytes);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new DecisionError('REQUEST_INVALID', 'body');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new DecisionError('REQUEST_INVALID', 'body');
  return parsed as Body;
}

/**
 * Serves a decision service over HTTP: JSON request bodies, `POST` only, bearer tokens.
 * Task routes take the task token from `createTask()`; admin routes take `adminToken`. The
 * API is described in docs/decide-api.md. Browsers are refused (any `Origin` or
 * `Sec-Fetch-Site` header), so a web page cannot reach a server on localhost.
 */
export async function startDecisionServer(options: DecisionServerOptions): Promise<DecisionServer> {
  if (options === null || typeof options !== 'object') throw new DecisionError('INVALID_OPTIONS');
  const service = options.service;
  if (service === null || typeof service !== 'object' || typeof service.decide !== 'function')
    throw new DecisionError('INVALID_OPTIONS', 'service');
  if (typeof options.adminToken !== 'string' || !/^[A-Za-z0-9_-]{43,256}$/.test(options.adminToken))
    throw new DecisionError('INVALID_OPTIONS', 'adminToken');
  if (weak(options.adminToken)) throw new DecisionError('INVALID_OPTIONS', 'adminToken');
  const adminHash = digest(options.adminToken);
  const host = options.host ?? '127.0.0.1';
  if (typeof host !== 'string' || (isIP(host) === 0 && host !== 'localhost'))
    throw new DecisionError('INVALID_OPTIONS', 'host');
  const port = bounded(options.port, 0, 0, 65_535, 'port');
  const limit = bounded(options.maxRequestBytes, 1_048_576, 1_024, 16_777_216, 'maxRequestBytes');
  const timeout = bounded(options.requestTimeoutMs, 10_000, 1_000, 120_000, 'requestTimeoutMs');
  const maxConnections = bounded(options.maxConnections, 256, 1, 4_096, 'maxConnections');
  const maxActive = bounded(options.maxActiveRequests, 128, 2, 4_096, 'maxActiveRequests');
  const perCredential = bounded(
    options.requestsPerMinutePerCredential,
    1_200,
    1,
    1_000_000,
    'requestsPerMinutePerCredential',
  );
  const perCredentialActive = bounded(
    options.maxActiveRequestsPerCredential,
    8,
    1,
    4_096,
    'maxActiveRequestsPerCredential',
  );
  // Approvals and revocations stay reachable while agents use every other slot.
  const adminReserve = Math.max(1, Math.floor(maxActive / 8));
  const windows = new Map<string, { started: number; count: number }>();
  let active = 0;
  const activePerCredential = new Map<string, number>();
  const charge = (credential: Buffer, now: number): void => {
    const key = credential.toString('hex');
    let window = windows.get(key);
    if (!window || now - window.started >= WINDOW_MS) {
      windows.delete(key);
      if (windows.size >= MAX_TRACKED_CREDENTIALS) windows.delete(windows.keys().next().value!);
      windows.set(key, (window = { started: now, count: 0 }));
    }
    if (++window.count > perCredential) throw new HttpError('REQUEST_RATE_LIMITED');
  };

  const handle = async (route: string, body: Body, taskId: string | undefined): Promise<unknown> => {
    switch (route) {
      case '/v1/decide':
        only(body, ['tool', 'args', 'callId']);
        if (typeof body.tool !== 'string') throw new DecisionError('REQUEST_INVALID', 'tool');
        return service.decide(taskId!, {
          tool: body.tool,
          ...(body.args === undefined ? {} : { args: body.args }),
          ...(body.callId === undefined ? {} : { callId: body.callId as string }),
        });
      case '/v1/wait':
        only(body, ['actionId', 'timeoutMs']);
        if (body.timeoutMs !== undefined && typeof body.timeoutMs !== 'number')
          throw new DecisionError('REQUEST_INVALID', 'timeoutMs');
        return service.wait(
          taskId!,
          body.actionId as string,
          body.timeoutMs === undefined ? {} : { timeoutMs: body.timeoutMs as number },
        );
      case '/v1/report':
        only(body, ['actionId', 'outcome', 'actualCost']);
        return service.report(taskId!, body.actionId as string, {
          outcome: body.outcome as 'succeeded' | 'failed',
          ...(body.actualCost === undefined ? {} : { actualCost: body.actualCost as number }),
        });
      case '/v1/task':
        only(body, []);
        return service.status(taskId!);
      case '/v1/admin/create-task': {
        only(body, ['id', 'principalId', 'tenantId', 'grants', 'budget', 'allowedRecipients']);
        return service.createTask(body as unknown as Parameters<DecisionService['createTask']>[0]);
      }
      case '/v1/admin/revoke-task':
        only(body, ['taskId']);
        service.revokeTask(body.taskId as string);
        return { revoked: true };
      case '/v1/admin/task-status':
        only(body, ['taskId']);
        return service.status(body.taskId as string);
      case '/v1/admin/pending':
        only(body, ['taskId', 'tenantId']);
        return {
          pending: service.pending({
            ...(body.taskId === undefined ? {} : { taskId: body.taskId as string }),
            ...(body.tenantId === undefined ? {} : { tenantId: body.tenantId as string }),
          }),
        };
      case '/v1/admin/approve':
        only(body, ['actionId', 'approverId']);
        return service.approve(body.actionId as string, { approverId: body.approverId as string });
      case '/v1/admin/reject':
        only(body, ['actionId']);
        service.reject(body.actionId as string);
        return { rejected: true };
      default:
        throw new HttpError('ROUTE_NOT_FOUND');
    }
  };

  const server = createServer(
    { maxHeaderSize: 8_192, requestTimeout: timeout, headersTimeout: timeout },
    (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      let counted = false;
      let credentialKey = '';
      const respond = (status: number, value: unknown) => {
        if (res.headersSent || res.destroyed) return;
        res.writeHead(status);
        res.end(JSON.stringify(value));
      };
      void (async () => {
        try {
          if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined)
            throw new HttpError('REQUEST_DENIED');
          const route = req.url ?? '';
          const admin = ADMIN_ROUTES.has(route);
          if (!admin && !TASK_ROUTES.has(route)) throw new HttpError('ROUTE_NOT_FOUND');
          if (req.method !== 'POST') throw new HttpError('REQUEST_DENIED');
          const auth = req.headers.authorization;
          if (
            typeof auth !== 'string' ||
            !auth.startsWith('Bearer ') ||
            auth.length > 300 ||
            req.headersDistinct.authorization?.length !== 1
          )
            throw new HttpError('UNAUTHENTICATED');
          const token = auth.slice(7);
          // The credential is recognized before it can spend a window or a slot.
          const hash = digest(token);
          const taskId = admin ? undefined : service.authenticate(token);
          if (admin ? !timingSafeEqual(hash, adminHash) : taskId === undefined) throw new HttpError('UNAUTHENTICATED');
          charge(hash, performance.now());
          if (active >= (admin ? maxActive : maxActive - adminReserve)) throw new HttpError('REQUEST_RATE_LIMITED');
          credentialKey = hash.toString('hex');
          const mine = activePerCredential.get(credentialKey) ?? 0;
          if (!admin && mine >= perCredentialActive) throw new HttpError('REQUEST_RATE_LIMITED');
          activePerCredential.set(credentialKey, mine + 1);
          active += 1;
          counted = true;
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            req.destroy();
          }, timeout);
          timer.unref();
          let body: Body;
          try {
            body = await readBody(req, limit);
          } catch (error) {
            if (timedOut) throw new HttpError('REQUEST_TIMEOUT');
            throw error;
          } finally {
            clearTimeout(timer);
          }
          respond(200, await handle(route, body, taskId));
        } catch (error) {
          const code =
            error instanceof HttpError || error instanceof DecisionError
              ? error.code === 'INVALID_OPTIONS'
                ? 'INTERNAL_ERROR'
                : error.code
              : 'INTERNAL_ERROR';
          // A client that went away mid-request is not a server fault: nothing to log.
          const gone = req.destroyed || res.destroyed || (error as NodeJS.ErrnoException)?.code === 'ECONNRESET';
          if (code === 'INTERNAL_ERROR' && !gone)
            process.emitWarning('Agent Guard decision server: internal error', {
              code: 'AGENT_GUARD_DECIDE_INTERNAL',
              detail: error instanceof Error ? (error.stack ?? error.message) : String(error),
            });
          const detail = error instanceof DecisionError && code !== 'INTERNAL_ERROR' ? error.detail : undefined;
          respond(STATUS[code] ?? 500, {
            error: { code, ...(detail === undefined ? {} : { detail }), retryable: RETRYABLE.has(code) },
          });
        } finally {
          if (counted) {
            active -= 1;
            const left = (activePerCredential.get(credentialKey) ?? 1) - 1;
            if (left > 0) activePerCredential.set(credentialKey, left);
            else activePerCredential.delete(credentialKey);
          }
        }
      })();
    },
  );
  server.maxConnections = maxConnections;
  server.on('upgrade', (_request, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new DecisionError('INVALID_OPTIONS', 'host');
  const shown = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return Object.freeze({
    server,
    url: `http://${shown}:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  });
}
