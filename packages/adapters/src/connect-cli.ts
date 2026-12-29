#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

// The MCP server one agent gets: it holds no permissions of its own. It forwards each call to the
// control server with that agent's key, so what the agent may do is decided there.

const USAGE = `Usage: agent-guard-connect --key-file <file> [--url http://127.0.0.1:7400]

An MCP server (stdio) that gives one agent its own tools from an Agent Guard control room.
Start the room with startControlServer({ agentKeys: { folder } }); it writes one key file per agent.
`;
/** The protocol versions this speaks, newest first. */
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
type Message = { id?: string | number | null; method?: string; params?: Record<string, unknown> };

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'key-file': { type: 'string' },
      url: { type: 'string', default: 'http://127.0.0.1:7400' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help || values['key-file'] === undefined) {
    process[values.help ? 'stdout' : 'stderr'].write(USAGE);
    process.exitCode = values.help ? 0 : 2;
    return;
  }
  const keyFile = values['key-file'];
  const base = new URL(values.url);
  if (base.pathname !== '/') throw new Error('give --url without a path');
  // Without TLS the key would cross the network in the clear.
  if (base.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
    throw new Error('use https for a control room on another machine');
  const ask = async (route: string, body: unknown): Promise<Record<string, unknown>> => {
    const response = await fetch(new URL(route, base), {
      method: 'POST',
      redirect: 'error',
      // Read each time: the room writes a new key when it restarts.
      headers: { authorization: `Bearer ${readFileSync(keyFile, 'utf8').trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`the control room answered ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };
  const answer = (
    id: Message['id'],
    value: { result: unknown } | { error: { code: number; message: string } },
  ): void => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...value })}\n`);
  };
  const handle = async (message: Message): Promise<void> => {
    const { id, method, params = {} } = message;
    if (id === undefined || id === null) return; // a notification
    try {
      if (method === 'initialize')
        answer(id, {
          result: {
            protocolVersion: VERSIONS.includes(String(params.protocolVersion)) ? params.protocolVersion : VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'agent-guard-connect', version: '1' },
          },
        });
      else if (method === 'ping') answer(id, { result: {} });
      else if (method === 'tools/list') answer(id, { result: await ask('/agent/tools', {}) });
      else if (method === 'tools/call') {
        const outcome = await ask('/agent/call', { name: params.name, input: params.arguments ?? {} });
        const { status, result, code, message: words, actionId } = outcome;
        answer(id, {
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(status === 'ok' ? { status, result } : { status, code, actionId, message: words }),
              },
            ],
            isError: status === 'denied' || status === 'failed',
          },
        });
      } else answer(id, { error: { code: -32601, message: 'Method not found' } });
    } catch (error) {
      // Nothing ran as far as this process knows; the reason goes to the log, not to the model.
      process.stderr.write(`agent-guard-connect: ${error instanceof Error ? error.message : String(error)}\n`);
      answer(id, {
        error: { code: -32603, message: 'The control room could not be reached or refused this agent. Do not retry.' },
      });
    }
  };
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim() === '') continue;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      answer(null, { error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    if (message !== null && typeof message === 'object') void handle(message);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`agent-guard-connect: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
