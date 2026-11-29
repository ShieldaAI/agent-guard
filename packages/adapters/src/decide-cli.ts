#!/usr/bin/env node
// agent-guard-decide: serve decision-only authorization from a JSON configuration file.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { DecisionError } from './decide.js';
import { loadDecisionConfig } from './decide-config.js';
import { startDecisionServer, weak } from './decide-http.js';

const VERSION: string = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof manifest.version === 'string' ? manifest.version : 'unknown';
  } catch {
    return 'unknown';
  }
})();
const TOKEN_ENV = 'AGENT_GUARD_ADMIN_TOKEN';
const USAGE = `Usage: agent-guard-decide --config FILE [--port N] [--host ADDR]
       agent-guard-decide --check --config FILE
       agent-guard-decide --new-token

Serves decision-only authorization over HTTP: an agent or gateway asks whether a tool call
may run, runs it itself, and reports back. Every check is Agent Guard's own.

  --config FILE   JSON configuration (schemas/agent-guard-decide-config-v1.schema.json)
  --port N        Port to listen on (default 8787)
  --host ADDR     Address to listen on (default 127.0.0.1). Plain HTTP: on any other
                  address, put TLS in front and keep it on a private network.
  --check         Validate the configuration, print each tool's fingerprint, and exit
  --new-token     Print a new random admin token and exit
  --version       Print the version
  --help          Print this help

Environment:
  ${TOKEN_ENV}
                  Admin token (43 or more base64url characters), required to serve.
                  Use --new-token to make one. It is never read from the command line.
  Each name in "secretEnv" in the configuration, set to a value of 8 characters or more.

API reference: https://github.com/ShieldaAI/agent-guard/blob/main/docs/decide-api.md
`;

function fail(message: string, code = 2): never {
  process.stderr.write(`agent-guard-decide: ${message}\n`);
  process.exit(code);
}

let values: {
  config?: string;
  port?: string;
  host?: string;
  check?: boolean;
  'new-token'?: boolean;
  version?: boolean;
  help?: boolean;
};
try {
  ({ values } = parseArgs({
    options: {
      config: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      check: { type: 'boolean' },
      'new-token': { type: 'boolean' },
      version: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  }));
} catch (error) {
  fail(`${(error as Error).message}\n\n${USAGE}`);
}

if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (values.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (values['new-token']) {
  process.stdout.write(`${randomBytes(32).toString('base64url')}\n`);
  process.exit(0);
}
if (!values.config) fail(`--config is required.\n\n${USAGE}`);

let parsed: unknown;
try {
  parsed = JSON.parse(readFileSync(values.config, 'utf8'));
} catch (error) {
  const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'file not found' : 'not valid JSON';
  fail(`cannot read ${values.config}: ${reason}.`);
}

let loaded: ReturnType<typeof loadDecisionConfig>;
try {
  loaded = loadDecisionConfig(parsed, { env: process.env });
} catch (error) {
  if (error instanceof DecisionError) {
    const pointer = error.detail === undefined || error.detail === '' ? '/' : error.detail;
    const secret = /^\/secretEnv\/(\d+)$/.exec(pointer);
    const name = secret ? (parsed as { secretEnv?: unknown[] }).secretEnv?.[Number(secret[1])] : undefined;
    fail(
      typeof name === 'string'
        ? `${values.config}: secretEnv names ${name.replace(/[^A-Za-z0-9_]/g, '?')}, which is not set or is shorter than 8 characters.`
        : `${values.config}: invalid configuration at ${pointer}.`,
    );
  }
  throw error;
}
const names = Object.keys(loaded.fingerprints);

if (values.check) {
  process.stdout.write(`${values.config}: ${names.length} tool(s), configuration valid.\n`);
  for (const name of names) process.stdout.write(`  ${name}  ${loaded.fingerprints[name]}\n`);
  process.exit(0);
}

const adminToken = process.env[TOKEN_ENV];
if (!adminToken) fail(`set ${TOKEN_ENV} to an admin token (agent-guard-decide --new-token makes one).`);
if (!/^[A-Za-z0-9_-]{43,256}$/.test(adminToken) || weak(adminToken))
  fail(`${TOKEN_ENV} must be 43-256 random base64url characters (agent-guard-decide --new-token makes one).`);
const port = values.port === undefined ? 8787 : /^\d{1,5}$/.test(values.port) ? Number(values.port) : -1;
if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) fail('--port must be an integer from 0 to 65535.');
const host = values.host ?? '127.0.0.1';

let server: Awaited<ReturnType<typeof startDecisionServer>>;
try {
  server = await startDecisionServer({ ...loaded.server, service: loaded.service, adminToken, port, host });
} catch (error) {
  if (error instanceof DecisionError)
    fail(
      error.detail === 'host'
        ? '--host must be an IP address or localhost.'
        : `${values.config}: invalid configuration at /server/${error.detail ?? ''} (out of range).`,
    );
  const code = (error as NodeJS.ErrnoException).code;
  fail(code === 'EADDRINUSE' ? `port ${port} is already in use.` : `cannot listen: ${code ?? 'unknown error'}.`, 1);
}
const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
process.stderr.write(`agent-guard-decide ${VERSION} listening on ${server.url} (${names.length} tool(s))\n`);
if (!loopback)
  process.stderr.write(
    'agent-guard-decide: listening beyond loopback over plain HTTP. Put TLS in front and keep it on a private network.\n',
  );
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  loaded.service.close();
  void server.close().finally(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
