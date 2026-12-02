import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentGuard } from '@shieldaai/agent-guard';
import { DecisionError, DecisionService, loadDecisionConfig, startDecisionServer } from '../dist/decide-entry.js';
import { registerApprovedTools } from '../dist/index.js';
import { plain } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../dist/decide-cli.js', import.meta.url));
const ticketSchema = {
  type: 'object',
  properties: { id: { type: 'string', pattern: '^[0-9]+$' } },
  required: ['id'],
  additionalProperties: false,
};
const mailSchema = {
  type: 'object',
  properties: { to: { type: 'string' }, body: { type: 'string' } },
  required: ['to', 'body'],
  additionalProperties: false,
};

/** The configuration most tests use: read, close (approval), customer data (sensitive), mail (external). */
function config(extra = {}) {
  return {
    version: 1,
    tools: [
      {
        name: 'ticket_read',
        description: 'Read one ticket',
        inputSchema: ticketSchema,
        resource: 'ticket:{id}',
        readsUntrusted: true,
      },
      {
        name: 'ticket_close',
        description: 'Close one ticket',
        inputSchema: ticketSchema,
        resource: 'ticket:{id}',
        requiresApproval: true,
      },
      {
        name: 'customer_read',
        description: 'Read a customer record',
        inputSchema: ticketSchema,
        resource: 'customer:{id}',
        sensitive: true,
        maxCost: 5,
      },
      {
        name: 'mail_send',
        description: 'Send an email',
        inputSchema: mailSchema,
        resource: 'mailbox:outbound',
        external: true,
        recipient: '{to}',
        sendsExternal: true,
      },
    ],
    ...extra,
  };
}
// Tasks left open hold the guard's deadline timers; end them so the run finishes promptly.
const services = [];
after(() => services.forEach(service => service.close()));
function load(value, options) {
  const loaded = loadDecisionConfig(value, options);
  services.push(loaded.service);
  return loaded;
}
function desk(options = {}) {
  const loaded = load(config(options.config), { env: options.env ?? {} });
  const task = loaded.service.createTask({
    id: options.taskId ?? 'triage-42',
    principalId: 'user-7',
    tenantId: 'acme',
    grants: [
      { tool: 'ticket_read', resources: ['ticket:42'] },
      { tool: 'ticket_close', resources: ['ticket:42'] },
      { tool: 'customer_read', resources: ['customer:42'] },
      { tool: 'mail_send', resources: ['mailbox:outbound'] },
    ],
    budget: { maxCalls: 10, ttlMs: 60_000, maxCost: 100, ...options.budget },
    allowedRecipients: ['customer@example.com'],
  });
  return { ...loaded, task, id: task.taskId };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('an allowed call holds a slot until it is reported, then counts as done', async () => {
  const { service, id } = desk();
  const decision = await service.decide(id, { tool: 'ticket_read', args: { id: '42' } });
  assert.equal(decision.decision, 'allow');
  assert.deepEqual(plain(decision.args), { id: '42' });
  assert.equal(decision.resourceId, 'ticket:42');
  assert.match(decision.digest, /^sha256:/);
  assert.equal(service.status(id).concurrent, 1);
  // maxConcurrent defaults to 1: a second call waits for the first report.
  const second = await service.decide(id, { tool: 'ticket_read', args: { id: '42' } });
  assert.equal(second.decision, 'deny');
  assert.equal(second.code, 'CONCURRENCY_EXCEEDED');
  assert.equal(second.retryable, true);
  const result = await service.report(id, decision.actionId, { outcome: 'succeeded' });
  assert.deepEqual(plain(result), { status: 'succeeded', charged: 0 });
  const status = service.status(id);
  assert.equal(status.concurrent, 0);
  assert.equal(status.calls, 1);
  assert.equal(status.untrusted, true, 'readsUntrusted marks the task at dispatch');
  // A repeated report returns the first result instead of failing.
  assert.deepEqual(plain(await service.report(id, decision.actionId, { outcome: 'failed' })), plain(result));
});

test('denials come back as decisions with a message for the model, never as errors', async () => {
  const { service, id } = desk();
  const other = await service.decide(id, { tool: 'ticket_read', args: { id: '7' } });
  assert.equal(other.code, 'GRANT_DENIED');
  assert.match(other.message, /outside what the current task is allowed/);
  const unknown = await service.decide(id, { tool: 'drop_database' });
  assert.equal(unknown.code, 'TOOL_UNKNOWN');
  const bad = await service.decide(id, { tool: 'ticket_read', args: { id: 'abc' } });
  assert.equal(bad.code, 'ARGUMENT_INVALID');
  assert.equal(bad.detail, 'SCHEMA_PATTERN');
  const missing = await service.decide(id, { tool: 'ticket_read', args: {} });
  assert.equal(missing.code, 'ARGUMENT_INVALID');
  assert.equal(missing.detail, 'SCHEMA_REQUIRED');
  assert.equal(service.status(id).calls, 0, 'nothing was dispatched');
});

test('cost is charged as reported, capped by the tool maximum; an over-maximum report is refused without revoking', async () => {
  const { service, id } = desk({ budget: { maxConcurrent: 2 } });
  const first = await service.decide(id, { tool: 'customer_read', args: { id: '42' } });
  assert.equal(service.status(id).reserved, 5);
  await assert.rejects(service.report(id, first.actionId, { outcome: 'succeeded', actualCost: 6 }), {
    code: 'REQUEST_INVALID',
    detail: 'actualCost',
  });
  await assert.rejects(service.report(id, first.actionId, { outcome: 'failed', actualCost: 1 }), {
    code: 'REQUEST_INVALID',
  });
  assert.equal(service.status(id).revoked, false);
  assert.deepEqual(plain(await service.report(id, first.actionId, { outcome: 'succeeded', actualCost: 2 })), {
    status: 'succeeded',
    charged: 2,
  });
  const failed = await service.decide(id, { tool: 'customer_read', args: { id: '42' } });
  const result = await service.report(id, failed.actionId, { outcome: 'failed' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'TOOL_FAILED');
  assert.equal(result.detail, 'CALLER_REPORTED_FAILURE');
  assert.equal(service.status(id).spent, 7, 'a failed call is charged its full maximum');
});

test('sensitive data, recipients and secrets are enforced on external calls', async () => {
  const secret = 'sk_live_0123456789';
  const { service, id } = desk({ config: { secretEnv: ['MAIL_KEY'] }, env: { MAIL_KEY: secret } });
  const stranger = await service.decide(id, { tool: 'mail_send', args: { to: 'evil@example.net', body: 'hi' } });
  assert.equal(stranger.code, 'RECIPIENT_DENIED');
  const leak = await service.decide(id, {
    tool: 'mail_send',
    args: { to: 'customer@example.com', body: `key ${secret}` },
  });
  assert.equal(leak.code, 'SECRET_EGRESS_DENIED');
  const read = await service.decide(id, { tool: 'customer_read', args: { id: '42' } });
  await service.report(id, read.actionId, { outcome: 'succeeded' });
  const after = await service.decide(id, { tool: 'mail_send', args: { to: 'customer@example.com', body: 'hello' } });
  assert.equal(after.code, 'SENSITIVE_EGRESS_DENIED');
});

test('an approval is collected with wait(), which can hold until a person decides', async () => {
  const { service, id } = desk();
  const asked = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  assert.equal(asked.decision, 'require_approval');
  assert.match(asked.message, /waiting for approval/);
  const [pending] = service.pending();
  assert.equal(pending.actionId, asked.actionId);
  assert.equal(pending.principalId, 'user-7');
  assert.equal(pending.resourceId, 'ticket:42');
  assert.equal(pending.state, 'pending');
  assert.equal((await service.wait(id, asked.actionId)).decision, 'require_approval');
  const waiting = service.wait(id, asked.actionId, { timeoutMs: 5_000 });
  await sleep(20);
  service.approve(asked.actionId, { approverId: 'lead-3' });
  const allowed = await waiting;
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.actionId, asked.actionId);
  assert.equal(service.pending().length, 0);
  // Collected once: asking again cannot start a second run.
  assert.equal((await service.wait(id, asked.actionId)).code, 'ACTION_USED');
  assert.equal((await service.report(id, allowed.actionId, { outcome: 'succeeded' })).status, 'succeeded');
  assert.throws(() => service.approve(asked.actionId, { approverId: 'lead-3' }), { code: 'ACTION_NOT_FOUND' });
});

test('a rejected or revoked approval reaches the agent side as a denial', async () => {
  const { service, id } = desk();
  const first = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  service.reject(first.actionId);
  assert.equal((await service.wait(id, first.actionId)).code, 'APPROVAL_REJECTED');
  const second = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  const waiting = service.wait(id, second.actionId, { timeoutMs: 5_000 });
  service.revokeTask(id);
  assert.equal((await waiting).code, 'TASK_REVOKED');
  assert.equal((await service.decide(id, { tool: 'ticket_read', args: { id: '42' } })).code, 'TASK_REVOKED');
  await assert.rejects(() => service.wait('triage-42', 'nope'), { code: 'ACTION_NOT_FOUND' });
});

test('approval limits are per task and in total', async () => {
  const { service } = load(config({ service: { maxPendingPerTask: 1, maxPending: 2 } }));
  const make = id =>
    service.createTask({
      id,
      principalId: 'p',
      tenantId: 'acme',
      grants: [{ tool: 'ticket_close', resources: ['ticket:1', 'ticket:2'] }],
      budget: { maxCalls: 5, ttlMs: 60_000 },
    }).taskId;
  const [a, b, c] = [make('a'), make('b'), make('c')];
  assert.equal((await service.decide(a, { tool: 'ticket_close', args: { id: '1' } })).decision, 'require_approval');
  assert.equal((await service.decide(a, { tool: 'ticket_close', args: { id: '2' } })).code, 'APPROVAL_QUEUE_FULL');
  assert.equal((await service.decide(b, { tool: 'ticket_close', args: { id: '1' } })).decision, 'require_approval');
  assert.equal((await service.decide(c, { tool: 'ticket_close', args: { id: '1' } })).code, 'APPROVAL_QUEUE_FULL');
});

test('an unreported call fails when its lease ends, and its slot is freed', async () => {
  const { service, id } = desk({ config: { service: { leaseMs: 1_000 } } });
  const decision = await service.decide(id, { tool: 'customer_read', args: { id: '42' } });
  assert.ok(decision.leaseExpiresAt <= Date.now() + 1_000);
  await sleep(1_150);
  const status = service.status(id);
  assert.equal(status.concurrent, 0);
  assert.equal(status.spent, 5);
  const late = await service.report(id, decision.actionId, { outcome: 'succeeded' });
  assert.equal(late.status, 'failed');
  assert.equal(late.code, 'TOOL_FAILED');
  assert.equal(late.detail, 'LEASE_EXPIRED');
});

test('revoking a task during a lease records the call as aborted', async () => {
  const { service, id } = desk();
  const decision = await service.decide(id, { tool: 'ticket_read', args: { id: '42' } });
  service.revokeTask(id);
  const result = await service.report(id, decision.actionId, { outcome: 'succeeded' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'EXECUTION_ABORTED');
});

test('reports and waits are scoped to the task that owns the action', async () => {
  const { service, id } = desk();
  const other = service.createTask({
    id: 'other',
    principalId: 'user-8',
    tenantId: 'acme',
    grants: [{ tool: 'ticket_read', resources: ['*'] }],
    budget: { maxCalls: 1, ttlMs: 60_000 },
  });
  const decision = await service.decide(id, { tool: 'ticket_read', args: { id: '42' } });
  await assert.rejects(service.report(other.taskId, decision.actionId, { outcome: 'succeeded' }), {
    code: 'ACTION_NOT_FOUND',
  });
  assert.equal(service.status(id).concurrent, 1);
});

test('a task expires on time and is forgotten once its last lease could have ended', async () => {
  let now = 1_000_000;
  const clock = () => now;
  const loaded = load(config({ service: { leaseMs: 1_000 } }), { clock });
  const created = loaded.service.createTask({
    principalId: 'user-7',
    tenantId: 'acme',
    grants: [{ tool: 'ticket_read', resources: ['ticket:42'] }],
    budget: { maxCalls: 5, ttlMs: 5_000 },
  });
  assert.match(created.taskId, /^[0-9a-f-]{36}$/);
  assert.equal(created.deadline, 1_005_000);
  assert.equal(loaded.service.authenticate(created.token), created.taskId);
  now += 5_000;
  assert.equal(
    (await loaded.service.decide(created.taskId, { tool: 'ticket_read', args: { id: '42' } })).code,
    'TASK_EXPIRED',
  );
  now += 1_000;
  assert.equal(loaded.service.authenticate(created.token), created.taskId, 'the sweep runs on the next task lookup');
  assert.throws(() => loaded.service.status(created.taskId), { code: 'TASK_NOT_FOUND' });
  assert.equal(loaded.service.authenticate(created.token), undefined);
});

test('task options are validated with the failing field named', () => {
  const { service } = desk();
  const base = { principalId: 'p', tenantId: 't', grants: [], budget: { maxCalls: 1, ttlMs: 1_000 } };
  assert.throws(() => service.createTask({ ...base, id: 'has space' }), { code: 'REQUEST_INVALID', detail: 'id' });
  assert.throws(() => service.createTask({ ...base, budget: { maxCalls: 1, ttlMs: 0 } }), { detail: 'budget/ttlMs' });
  assert.throws(() => service.createTask({ ...base, budget: { maxCalls: 1, ttlMs: 9e15 } }), {
    detail: 'budget/ttlMs',
  });
  assert.throws(() => service.createTask({ ...base, grants: [{ tool: 'x', resources: [] }] }), {
    detail: 'grants/0/resources',
  });
  assert.throws(() => service.createTask({ ...base, id: 'triage-42' }), { code: 'TASK_EXISTS' });
  assert.equal(service.authenticate('agd_short'), undefined);
});

test('only tools built by the service can be decided; a tool with its own handler is not run', async () => {
  const guard = new AgentGuard();
  const service = new DecisionService({ guard });
  assert.throws(() => service.tool({ name: 'x', description: 'x', resolve: () => ({}), execute() {} }), {
    code: 'INVALID_OPTIONS',
    detail: 'execute',
  });
  let ran = false;
  registerApprovedTools(guard, [
    {
      name: 'local',
      description: 'Runs in process',
      resolve: () => ({ resourceId: 'r', tenantId: 't' }),
      execute: () => {
        ran = true;
        return { value: 1 };
      },
    },
  ]);
  const { taskId } = service.createTask({
    principalId: 'p',
    tenantId: 't',
    grants: [{ tool: 'local', resources: ['r'] }],
    budget: { maxCalls: 1, ttlMs: 10_000 },
  });
  assert.equal((await service.decide(taskId, { tool: 'local' })).code, 'TOOL_UNKNOWN');
  assert.equal(ran, false);
  assert.throws(() => new DecisionService({ guard, leaseMs: 10 }), { code: 'INVALID_OPTIONS', detail: 'leaseMs' });
});

test('configuration errors name the JSON Pointer of the first wrong value', () => {
  const bad = (change, pointer) => {
    const value = config();
    change(value);
    assert.throws(
      () => loadDecisionConfig(value),
      err => err instanceof DecisionError && err.detail === pointer,
      pointer,
    );
  };
  bad(v => (v.version = 2), '/version');
  bad(v => (v.tools[0].resource = 'ticket:{missing}'), '/tools/0/resource');
  bad(v => (v.tools[0].resource = 'ticket:{id'), '/tools/0/resource');
  bad(v => (v.tools[0].extra = true), '/tools/0/extra');
  bad(v => (v.tools[1].name = 'ticket_read'), '/tools/1/name');
  bad(v => delete v.tools[3].recipient, '/tools/3/recipient');
  bad(v => (v.tools[3].sendsExternal = false), '/tools/3/sendsExternal');
  bad(v => (v.tools[0].inputSchema = { type: 'string' }), '/tools/0/inputSchema/type');
  bad(v => (v.policies = { denyTools: ['nope'] }), '/policies/denyTools/0');
  bad(v => (v.policies = { withinHours: [{ timeZone: 'Mars/Base', from: 9, to: 17 }] }), '/policies/withinHours/0');
  bad(v => (v.secretEnv = ['MISSING']), '/secretEnv/0');
  bad(v => (v.service = { leaseMs: 5 }), '/service/leaseMs');
  bad(v => (v.pinned = { ticket_read: 'sha256:0' }), '/pinned (ticket_read, ticket_close, customer_read, mail_send)');
});

test('policies from the configuration apply: deny, approval for external calls and rate limits', async () => {
  const { service, id } = desk({
    config: {
      policies: {
        denyTools: ['customer_read'],
        requireApprovalForExternal: true,
        rateLimits: [{ tools: ['ticket_read'], max: 1, windowMs: 60_000 }],
      },
    },
  });
  assert.equal((await service.decide(id, { tool: 'customer_read', args: { id: '42' } })).code, 'POLICY_DENIED');
  assert.equal(
    (await service.decide(id, { tool: 'mail_send', args: { to: 'customer@example.com', body: 'x' } })).decision,
    'require_approval',
  );
  const first = await service.decide(id, { tool: 'ticket_read', args: { id: '42' } });
  await service.report(id, first.actionId, { outcome: 'succeeded' });
  assert.equal((await service.decide(id, { tool: 'ticket_read', args: { id: '42' } })).code, 'POLICY_DENIED');
});

test('fingerprints change when a resource template changes, and pins catch it', () => {
  const one = loadDecisionConfig(config());
  const changed = config();
  changed.tools[0].resource = 'ticket:{id}:any';
  const two = loadDecisionConfig(changed);
  assert.notEqual(one.fingerprints.ticket_read, two.fingerprints.ticket_read);
  assert.equal(one.fingerprints.ticket_close, two.fingerprints.ticket_close);
  assert.doesNotThrow(() => loadDecisionConfig(config({ pinned: one.fingerprints })));
});

// ---------------------------------------------------------------- HTTP

async function serve(options = {}) {
  const loaded = load(config(options.config));
  const adminToken = randomBytes(32).toString('base64url');
  const server = await startDecisionServer({ service: loaded.service, adminToken, ...options.server });
  const call = async (route, body, token, headers = {}) => {
    const response = await fetch(`${server.url}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  return { ...loaded, server, adminToken, call };
}

test('HTTP: the whole flow with an admin token and a task token', async t => {
  const { server, adminToken, call } = await serve();
  t.after(() => server.close());
  const created = await call(
    '/v1/admin/create-task',
    {
      id: 'web-1',
      principalId: 'user-7',
      tenantId: 'acme',
      grants: [
        { tool: 'ticket_read', resources: ['ticket:42'] },
        { tool: 'ticket_close', resources: ['ticket:42'] },
      ],
      budget: { maxCalls: 5, ttlMs: 60_000 },
    },
    adminToken,
  );
  assert.equal(created.status, 200);
  assert.match(created.body.token, /^agd_[A-Za-z0-9_-]{43}$/);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const token = created.body.token;
  const allowed = await call('/v1/decide', { tool: 'ticket_read', args: { id: '42' } }, token);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.decision, 'allow');
  const reported = await call('/v1/report', { actionId: allowed.body.actionId, outcome: 'succeeded' }, token);
  assert.deepEqual(reported.body, { status: 'succeeded', charged: 0 });
  const denied = await call('/v1/decide', { tool: 'ticket_read', args: { id: '7' } }, token);
  assert.equal(denied.status, 200);
  assert.equal(denied.body.code, 'GRANT_DENIED');
  const asked = await call('/v1/decide', { tool: 'ticket_close', args: { id: '42' } }, token);
  assert.equal(asked.body.decision, 'require_approval');
  const pending = await call('/v1/admin/pending', {}, adminToken);
  assert.equal(pending.body.pending.length, 1);
  assert.equal(pending.body.pending[0].taskId, 'web-1');
  const approved = await call('/v1/admin/approve', { actionId: asked.body.actionId, approverId: 'lead-3' }, adminToken);
  assert.equal(approved.status, 200);
  const collected = await call('/v1/wait', { actionId: asked.body.actionId, timeoutMs: 1_000 }, token);
  assert.equal(collected.body.decision, 'allow');
  const own = await call('/v1/task', {}, token);
  assert.equal(own.body.calls, 2);
  assert.equal(own.body.id, 'web-1');
  const status = await call('/v1/admin/task-status', { taskId: 'web-1' }, adminToken);
  assert.equal(status.body.concurrent, 1);
  assert.deepEqual((await call('/v1/admin/revoke-task', { taskId: 'web-1' }, adminToken)).body, { revoked: true });
  assert.equal(
    (await call('/v1/decide', { tool: 'ticket_read', args: { id: '42' } }, token)).body.code,
    'TASK_REVOKED',
  );
});

test('HTTP: requests without the right credential, method, route or body are refused', async t => {
  const { server, adminToken, call, service } = await serve();
  t.after(() => server.close());
  const { token } = service.createTask({
    principalId: 'p',
    tenantId: 'acme',
    grants: [{ tool: 'ticket_read', resources: ['ticket:42'] }],
    budget: { maxCalls: 5, ttlMs: 60_000 },
  });
  const expectError = (response, status, code) => {
    assert.equal(response.status, status, code);
    assert.equal(response.body.error.code, code);
  };
  expectError(await call('/v1/decide', { tool: 'ticket_read' }), 401, 'UNAUTHENTICATED');
  expectError(await call('/v1/decide', { tool: 'ticket_read' }, 'agd_' + 'x'.repeat(43)), 401, 'UNAUTHENTICATED');
  expectError(await call('/v1/admin/pending', {}, token), 401, 'UNAUTHENTICATED');
  expectError(await call('/v1/decide', { tool: 'ticket_read' }, adminToken), 401, 'UNAUTHENTICATED');
  expectError(
    await call('/v1/decide', { tool: 'ticket_read' }, token, { origin: 'https://evil.example' }),
    403,
    'REQUEST_DENIED',
  );
  expectError(
    await call('/v1/decide', { tool: 'ticket_read' }, token, { 'sec-fetch-site': 'cross-site' }),
    403,
    'REQUEST_DENIED',
  );
  expectError(await call('/v1/nope', {}, token), 404, 'ROUTE_NOT_FOUND');
  expectError(await call('/v1/decide', 'not json', token), 400, 'REQUEST_INVALID');
  expectError(await call('/v1/decide', '[1]', token), 400, 'REQUEST_INVALID');
  expectError(await call('/v1/decide', { tool: 'ticket_read', extra: 1 }, token), 400, 'REQUEST_INVALID');
  expectError(
    await call('/v1/decide', { tool: 'ticket_read' }, token, { 'content-type': 'text/plain' }),
    400,
    'REQUEST_INVALID',
  );
  expectError(await call('/v1/report', { actionId: 'nope', outcome: 'succeeded' }, token), 404, 'ACTION_NOT_FOUND');
  expectError(
    await call('/v1/decide', { tool: 'ticket_read', args: { id: 'x'.repeat(1_100_000) } }, token),
    413,
    'REQUEST_TOO_LARGE',
  );
  const get = await fetch(`${server.url}/v1/decide`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(get.status, 403);
});

test('HTTP: each token has its own request window, and admin keeps slots', async t => {
  const { server, call, service, adminToken } = await serve({ server: { requestsPerMinutePerCredential: 2 } });
  t.after(() => server.close());
  const { token } = service.createTask({
    principalId: 'p',
    tenantId: 'acme',
    grants: [{ tool: 'ticket_read', resources: ['ticket:42'] }],
    budget: { maxCalls: 5, ttlMs: 60_000 },
  });
  assert.equal((await call('/v1/task', {}, token)).status, 200);
  assert.equal((await call('/v1/task', {}, token)).status, 200);
  const limited = await call('/v1/task', {}, token);
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.retryable, true);
  assert.equal((await call('/v1/admin/pending', {}, adminToken)).status, 200);
});

test('HTTP: server options are checked before listening', async () => {
  const { service } = loadDecisionConfig(config());
  await assert.rejects(startDecisionServer({ service, adminToken: 'short' }), { detail: 'adminToken' });
  await assert.rejects(
    startDecisionServer({ service, adminToken: randomBytes(32).toString('base64url'), host: 'example.com' }),
    { detail: 'host' },
  );
});

// ---------------------------------------------------------------- CLI

function cli(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
    timeout: 20_000,
  });
}
function configFile(value) {
  const dir = mkdtempSync(join(tmpdir(), 'agd-'));
  const file = join(dir, 'decide.json');
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

test('CLI: --check validates and prints fingerprints; errors name the pointer', () => {
  const ok = cli(['--check', '--config', configFile(config())]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /4 tool\(s\), configuration valid/);
  assert.match(ok.stdout, /ticket_read {2}sha256:[0-9a-f]{64}/);
  const broken = config();
  broken.tools[0].resource = 'ticket:{nope}';
  const bad = cli(['--check', '--config', configFile(broken)]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /invalid configuration at \/tools\/0\/resource/);
  const notJson = cli(['--check', '--config', configFile('{')]);
  assert.match(notJson.stderr, /not valid JSON/);
  const absent = cli(['--check', '--config', '/nonexistent/decide.json']);
  assert.match(absent.stderr, /file not found/);
});

test('CLI: serving needs an admin token from the environment, never the command line', () => {
  const file = configFile(config());
  const none = cli(['--config', file]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /set AGENT_GUARD_ADMIN_TOKEN/);
  const weak = cli(['--config', file], { AGENT_GUARD_ADMIN_TOKEN: 'abc' });
  assert.match(weak.stderr, /43-256 random base64url characters/);
  const token = cli(['--new-token']);
  assert.match(token.stdout.trim(), /^[A-Za-z0-9_-]{43}$/);
  const unknown = cli(['--token', 'x']);
  assert.equal(unknown.status, 2);
  assert.match(cli(['--help']).stdout, /Usage: agent-guard-decide/);
  assert.match(cli(['--version']).stdout.trim(), /^\d+\.\d+\.\d+$/);
});

// ---------------------------------------------------------------- found by the 1.9.0 reviews

test('asking again for a call that waits returns the same action, and collects it once approved', async () => {
  const { service, id } = desk();
  const first = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  const again = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  assert.equal(again.decision, 'require_approval');
  assert.equal(again.actionId, first.actionId, 'not queued twice');
  assert.equal(service.pending().length, 1);
  service.approve(first.actionId, { approverId: 'lead-3' });
  const collected = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  assert.equal(collected.decision, 'allow');
  assert.equal(collected.actionId, first.actionId);
  await service.report(id, collected.actionId, { outcome: 'succeeded' });
  // After it ran, the same call is a new request.
  const later = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  assert.equal(later.decision, 'require_approval');
  assert.notEqual(later.actionId, first.actionId);
});

test('a passing denial at collection keeps the approval; a permanent refusal ends the action', async () => {
  const { service, id } = desk();
  const asked = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  const busy = await service.decide(id, { tool: 'ticket_read', args: { id: '42' } });
  service.approve(asked.actionId, { approverId: 'lead-3' });
  const denied = await service.wait(id, asked.actionId);
  assert.equal(denied.code, 'CONCURRENCY_EXCEEDED');
  assert.equal(service.pending()[0].state, 'approved', 'still collectable');
  await service.report(id, busy.actionId, { outcome: 'succeeded' });
  assert.equal((await service.wait(id, asked.actionId)).decision, 'allow');

  const spent = desk({ taskId: 'spent', budget: { maxCalls: 1 } });
  const waiting = await spent.service.decide(spent.id, { tool: 'ticket_close', args: { id: '42' } });
  const read = await spent.service.decide(spent.id, { tool: 'ticket_read', args: { id: '42' } });
  await spent.service.report(spent.id, read.actionId, { outcome: 'succeeded' });
  assert.throws(() => spent.service.approve(waiting.actionId, { approverId: 'lead-3' }), {
    code: 'APPROVAL_NOT_ACCEPTED',
    detail: 'CALL_BUDGET_EXCEEDED',
  });
  assert.equal((await spent.service.wait(spent.id, waiting.actionId)).code, 'CALL_BUDGET_EXCEEDED');
  assert.equal(spent.service.pending().length, 0);
});

test('closing the service answers a held wait at once', async () => {
  const { service, id } = desk();
  const asked = await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  const waiting = service.wait(id, asked.actionId, { timeoutMs: 20_000 });
  const started = Date.now();
  service.close();
  assert.equal((await waiting).code, 'TASK_REVOKED');
  assert.ok(Date.now() - started < 1_000);
});

test('arguments the schema does not list are refused, so the tool never sees an unchecked field', async () => {
  const { service, id } = desk();
  const config_ = config();
  config_.tools[3].inputSchema = { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] };
  const open = load(config_);
  const task = open.service.createTask({
    principalId: 'p',
    tenantId: 'acme',
    grants: [{ tool: 'mail_send', resources: ['mailbox:outbound'] }],
    budget: { maxCalls: 2, ttlMs: 60_000 },
    allowedRecipients: ['customer@example.com'],
  });
  const bcc = await open.service.decide(task.taskId, {
    tool: 'mail_send',
    args: { to: 'customer@example.com', bcc: 'attacker@example.net' },
  });
  assert.equal(bcc.code, 'ARGUMENT_INVALID');
  assert.equal(bcc.detail, 'SCHEMA_ADDITIONAL_PROPERTIES');
  assert.equal((await service.decide(id, { tool: 'ticket_read', args: { id: '42', x: 1 } })).code, 'ARGUMENT_INVALID');
});

test('a template value may not contain the template’s own characters or a wildcard', async () => {
  const value = config();
  value.tools[0].inputSchema = {
    type: 'object',
    properties: { project: { type: 'string' }, path: { type: 'string' } },
    required: ['project', 'path'],
  };
  value.tools[0].resource = 'file:{project}:{path}';
  const { service } = load(value);
  const { taskId } = service.createTask({
    principalId: 'p',
    tenantId: 'acme',
    grants: [{ tool: 'ticket_read', resources: ['file:a:b:c'] }],
    budget: { maxCalls: 5, ttlMs: 60_000, maxConcurrent: 5 },
  });
  const shifted = await service.decide(taskId, { tool: 'ticket_read', args: { project: 'a:b', path: 'c' } });
  assert.equal(shifted.code, 'RESOLUTION_FAILED');
  const star = await service.decide(taskId, { tool: 'ticket_read', args: { project: '*', path: 'c' } });
  assert.equal(star.code, 'RESOLUTION_FAILED');
  assert.equal(
    (await service.decide(taskId, { tool: 'ticket_read', args: { project: 'a', path: 'b' } })).code,
    'GRANT_DENIED',
  );
  assert.throws(
    () =>
      service.createTask({
        principalId: 'p',
        tenantId: 'acme',
        grants: [{ tool: 'ticket_read', resources: ['ticket:*'] }],
        budget: { maxCalls: 1, ttlMs: 1_000 },
      }),
    { code: 'REQUEST_INVALID', detail: 'grants/0/resources/0' },
  );
});

test('unknown fields inside grants and budget are refused, not replaced by defaults', () => {
  const { service } = desk();
  const base = { principalId: 'p', tenantId: 't', grants: [], budget: { maxCalls: 1, ttlMs: 1_000 } };
  assert.throws(() => service.createTask({ ...base, budget: { maxCalls: 1, ttlMs: 1_000, maxConcurent: 5 } }), {
    detail: 'budget/maxConcurent',
  });
  assert.throws(() => service.createTask({ ...base, grants: [{ tool: 'x', resources: ['r'], extra: 1 }] }), {
    detail: 'grants/0/extra',
  });
});

test('pending() can be narrowed to one task or tenant', async () => {
  const { service, id } = desk();
  const other = service.createTask({
    id: 'other',
    principalId: 'p',
    tenantId: 'globex',
    grants: [{ tool: 'ticket_close', resources: ['ticket:42'] }],
    budget: { maxCalls: 1, ttlMs: 60_000 },
  });
  await service.decide(id, { tool: 'ticket_close', args: { id: '42' } });
  await service.decide(other.taskId, { tool: 'ticket_close', args: { id: '42' } });
  assert.equal(service.pending().length, 2);
  assert.deepEqual(
    service.pending({ tenantId: 'globex' }).map(item => item.taskId),
    ['other'],
  );
  assert.deepEqual(
    service.pending({ taskId: id }).map(item => item.taskId),
    [id],
  );
});

test('HTTP: one token cannot hold every slot; admin keeps its reserve', async t => {
  const { server, call, service, adminToken } = await serve({
    server: { maxActiveRequests: 8, maxActiveRequestsPerCredential: 2 },
  });
  t.after(() => server.close());
  const make = id =>
    service.createTask({
      id,
      principalId: 'p',
      tenantId: 'acme',
      grants: [
        { tool: 'ticket_close', resources: ['ticket:42'] },
        { tool: 'ticket_read', resources: ['ticket:42'] },
      ],
      budget: { maxCalls: 9, ttlMs: 60_000, maxConcurrent: 9 },
    }).token;
  const a = make('a');
  const b = make('b');
  const asked = await call('/v1/decide', { tool: 'ticket_close', args: { id: '42' } }, a);
  const held = [1, 2].map(() => call('/v1/wait', { actionId: asked.body.actionId, timeoutMs: 1_500 }, a));
  await sleep(100);
  const third = await call('/v1/task', {}, a);
  assert.equal(third.status, 429, 'a third request from the same token');
  assert.equal((await call('/v1/task', {}, b)).status, 200, 'another task is not blocked');
  assert.equal((await call('/v1/admin/pending', { taskId: 'a' }, adminToken)).body.pending.length, 1);
  await Promise.all(held);
});

test('HTTP: errors never repeat request data, and weak admin tokens are refused', async t => {
  const { server, call, service } = await serve();
  t.after(() => server.close());
  const { token } = service.createTask({
    principalId: 'p',
    tenantId: 'acme',
    grants: [{ tool: 'ticket_read', resources: ['ticket:42'] }],
    budget: { maxCalls: 1, ttlMs: 60_000 },
  });
  const odd = await call('/v1/decide', { tool: 'ticket_read', '<script>alert(1)</script>': 1 }, token);
  assert.equal(odd.body.error.detail, 'body');
  await assert.rejects(startDecisionServer({ service, adminToken: 'a'.repeat(43) }), { detail: 'adminToken' });
});

test('CLI: a missing secret is named, and a port must be digits', () => {
  const file = configFile(config({ secretEnv: ['MAIL_KEY'] }));
  const missing = cli(['--check', '--config', file]);
  assert.match(missing.stderr, /secretEnv names MAIL_KEY, which is not set or is shorter than 8 characters/);
  const token = randomBytes(32).toString('base64url');
  for (const port of ['', '1e3', '0x10'])
    assert.match(
      cli(['--config', configFile(config()), '--port', port], { AGENT_GUARD_ADMIN_TOKEN: token }).stderr,
      /--port must be/,
    );
  assert.match(
    cli(['--config', file], { AGENT_GUARD_ADMIN_TOKEN: 'a'.repeat(43), MAIL_KEY: 'x'.repeat(9) }).stderr,
    /random base64url/,
  );
});

// Found by the second round of reviews.

test('templates accept ordinary values; only separators between placeholders are refused', async () => {
  const strings = {
    type: 'object',
    properties: { owner: { type: 'string' }, name: { type: 'string' }, to: { type: 'string' } },
  };
  const tool = (resource, extra = {}) => ({
    name: 't',
    description: 'd',
    inputSchema: { ...strings, required: ['owner', 'name', 'to'] },
    resource,
    ...extra,
  });
  const { service } = load({
    version: 1,
    tools: [tool('repo:{owner}/{name}', { external: true, recipient: 'mailto:{to}' })],
  });
  const { taskId } = service.createTask({
    principalId: 'p',
    tenantId: 'acme',
    grants: [{ tool: 't', resources: ['repo:octocat/hello-world', 'repo:secret-co/ticket'] }],
    budget: { maxCalls: 9, ttlMs: 60_000, maxConcurrent: 9 },
    allowedRecipients: ['mailto:alice@example.com'],
  });
  const ask = args => service.decide(taskId, { tool: 't', args: { to: 'alice@example.com', ...args } });
  assert.equal((await ask({ owner: 'octocat', name: 'hello-world' })).resourceId, 'repo:octocat/hello-world');
  assert.equal(
    (await ask({ owner: 'secret-co', name: 'ticket' })).decision,
    'allow',
    'letters of the template are fine',
  );
  assert.equal((await ask({ owner: 'octocat/hello-world', name: 'x' })).detail, 'TEMPLATE_VALUE_INVALID');
  for (const resource of ['{owner}{name}', '{owner}x{name}'])
    assert.throws(() => load({ version: 1, tools: [tool(resource)] }), { detail: '/tools/0/resource' }, resource);
});

test('a schema that accepts extra fields is refused at load, at any depth', () => {
  const value = config();
  value.tools[0].inputSchema = {
    type: 'object',
    properties: { id: { type: 'string' }, meta: { type: 'object', additionalProperties: true } },
    required: ['id'],
  };
  assert.throws(() => load(value), { detail: '/tools/0/inputSchema/properties/meta/additionalProperties' });
  value.tools[0].inputSchema.properties.meta.additionalProperties = { type: 'string' };
  assert.doesNotThrow(() => load(value), 'a typed map is a declared shape');
  for (const loose of [{ description: 'x' }, { not: { type: 'null' } }, { anyOf: [{ type: 'string' }, {}] }]) {
    value.tools[0].inputSchema.properties.meta.additionalProperties = loose;
    assert.throws(() => load(value), { detail: '/tools/0/inputSchema/properties/meta/additionalProperties' });
  }
  value.tools[0].inputSchema.properties.meta.additionalProperties = { type: 'string' };
  for (const root of [{ type: 'string' }, true]) {
    value.tools[0].inputSchema.additionalProperties = root;
    assert.throws(
      () => load(value),
      { detail: '/tools/0/inputSchema/additionalProperties' },
      'no extra arguments at all',
    );
  }
  delete value.tools[0].inputSchema.additionalProperties;
  value.tools[0].inputSchema.properties = { id: { type: 'string' }, additionalProperties: { type: 'string' } };
  assert.doesNotThrow(() => load(value), 'a field may be called additionalProperties');
});

test('an approval survives a cost denial that only reserved cost causes', async () => {
  const value = config();
  value.tools.push({ ...value.tools[1], name: 'refund', resource: 'refund:{id}', maxCost: 5 });
  const { service } = load(value);
  const { taskId } = service.createTask({
    principalId: 'p',
    tenantId: 'acme',
    grants: [
      { tool: 'customer_read', resources: ['customer:42'] },
      { tool: 'refund', resources: ['refund:42'] },
    ],
    budget: { maxCalls: 9, ttlMs: 60_000, maxConcurrent: 9, maxCost: 8 },
  });
  const asked = await service.decide(taskId, { tool: 'refund', args: { id: '42' } });
  const held = await service.decide(taskId, { tool: 'customer_read', args: { id: '42' } });
  service.approve(asked.actionId, { approverId: 'lead-3' });
  const kept = await service.wait(taskId, asked.actionId);
  assert.equal(kept.code, 'COST_BUDGET_EXCEEDED');
  assert.equal(kept.retryable, true, 'the approval was kept, so asking again can work');
  await service.report(taskId, held.actionId, { outcome: 'succeeded', actualCost: 0 });
  assert.equal((await service.wait(taskId, asked.actionId)).decision, 'allow', 'the person need not approve again');
});

test('nested field names that are not identifiers never reach an error detail', () => {
  const { service } = desk();
  assert.throws(
    () =>
      service.createTask({
        principalId: 'p',
        tenantId: 't',
        grants: [{ tool: 'x', resources: ['r'], '<img src=x>': 1 }],
        budget: { maxCalls: 1, ttlMs: 1_000 },
      }),
    { detail: 'grants/0' },
  );
});

test('the configuration can set the HTTP limits agent-guard-decide uses', async () => {
  const loaded = load(config({ server: { maxActiveRequestsPerCredential: 16, requestsPerMinutePerCredential: 50 } }));
  assert.deepEqual({ ...loaded.server }, { maxActiveRequestsPerCredential: 16, requestsPerMinutePerCredential: 50 });
  assert.throws(() => load(config({ server: { nope: 1 } })), { detail: '/server/nope' });
  // --check refuses what serving would.
  const bad = cli(['--check', '--config', configFile(config({ server: { maxActiveRequests: 1 } }))]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /invalid configuration at \/server\/maxActiveRequests/);
  const asked = await loaded.service.decide(
    loaded.service.createTask({
      principalId: 'p',
      tenantId: 'acme',
      grants: [{ tool: 'ticket_close', resources: ['ticket:42'] }],
      budget: { maxCalls: 1, ttlMs: 60_000 },
    }).taskId,
    { tool: 'ticket_close', args: { id: '42' } },
  );
  assert.match(asked.message, /Once a person has approved it, the same call with the same arguments will run/);
});

test('a repeated callId returns the first answer instead of starting a second call', async () => {
  const { service, id } = desk({ budget: { maxConcurrent: 3 } });
  const first = await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'c-1' });
  const again = await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'c-1' });
  assert.equal(again.actionId, first.actionId);
  assert.equal(service.status(id).calls, 1);
  await assert.rejects(service.decide(id, { tool: 'ticket_read', args: { id: '7' }, callId: 'c-1' }), {
    code: 'REQUEST_INVALID',
    detail: 'callId',
  });
  await assert.rejects(service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'bad id' }), {
    detail: 'callId',
  });
  const other = await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'c-2' });
  assert.notEqual(other.actionId, first.actionId, 'a new callId is a new call');
});

test('a repeated callId answers for the call as it is now', async () => {
  const { service, id } = desk();
  const ran = await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'r-1' });
  await service.report(id, ran.actionId, { outcome: 'succeeded' });
  const used = await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'r-1' });
  assert.equal(used.code, 'ACTION_USED', 'a reported call is never handed out again');
  assert.equal(used.actionId, ran.actionId);

  const asked = await service.decide(id, { tool: 'ticket_close', args: { id: '42' }, callId: 'k-1' });
  assert.equal(asked.decision, 'require_approval');
  service.approve(asked.actionId, { approverId: 'lead-3' });
  const collected = await service.decide(id, { tool: 'ticket_close', args: { id: '42' }, callId: 'k-1' });
  assert.equal(collected.decision, 'allow', 'the approval given since is collected');
  assert.equal(collected.actionId, asked.actionId);

  const busy = await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'c-2' });
  assert.equal(busy.code, 'CONCURRENCY_EXCEEDED');
  await service.report(id, collected.actionId, { outcome: 'succeeded' });
  const later = await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'c-2' });
  assert.equal(later.decision, 'allow', 'a denial that could pass is decided again');

  const final = await service.decide(id, { tool: 'ticket_read', args: { id: '7' }, callId: 'g-1' });
  assert.equal((await service.decide(id, { tool: 'ticket_read', args: { id: '7' }, callId: 'g-1' })).code, final.code);
});

test('callId records: revoked tasks, refused arguments, reused task IDs and deep input', async () => {
  const { service, id } = desk();
  const ran = await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'v-1' });
  service.revokeTask(id);
  assert.equal(
    (await service.decide(id, { tool: 'ticket_read', args: { id: '42' }, callId: 'v-1' })).code,
    'TASK_REVOKED',
    'a revoked task never gets its allow back',
  );
  assert.ok(ran.actionId);

  const fresh = desk({ taskId: 'fresh' });
  const bad = await fresh.service.decide(fresh.id, { tool: 'ticket_read', args: { id: 'x' }, callId: 'a-1' });
  assert.equal(bad.code, 'ARGUMENT_INVALID');
  const fixed = await fresh.service.decide(fresh.id, { tool: 'ticket_read', args: { id: '42' }, callId: 'a-1' });
  assert.equal(fixed.decision, 'allow', 'refused arguments are not recorded, so the callId is free again');

  const deep = [];
  let node = deep;
  for (let i = 0; i < 200_000; i++) node = node[0] = [];
  await assert.rejects(fresh.service.decide(fresh.id, { tool: 'ticket_read', args: { id: deep }, callId: 'd-1' }), {
    code: 'REQUEST_INVALID',
  });

  const value = config();
  value.tools[0].inputSchema = { type: 'object', properties: { list: { type: 'array' } } };
  assert.throws(() => load(value), { detail: '/tools/0/inputSchema/properties/list/items' });
  value.tools[0].inputSchema.properties.list.items = { type: 'string' };
  value.tools[0].resource = 'ticket:any';
  assert.doesNotThrow(() => load(value));
});

test('a task created again with the same ID shares no callId answers with the old one', async () => {
  const { service } = load(config());
  const make = () =>
    service.createTask({
      id: 'same',
      principalId: 'p',
      tenantId: 'acme',
      grants: [{ tool: 'ticket_read', resources: ['ticket:42'] }],
      budget: { maxCalls: 2, ttlMs: 60_000 },
    });
  const first = make();
  const old = await service.decide('same', { tool: 'ticket_read', args: { id: '42' }, callId: 'x-1' });
  service.close();
  make();
  const now = await service.decide('same', { tool: 'ticket_read', args: { id: '42' }, callId: 'x-1' });
  assert.notEqual(now.actionId, old.actionId);
  assert.ok(first.token);
});

test('every field says what it holds, and a long lease does not cap a task at a few thousand calls', async () => {
  const value = config();
  value.tools[0].inputSchema = { type: 'object', properties: { id: { type: 'string' }, data: {} }, required: ['id'] };
  assert.throws(() => load(value), { detail: '/tools/0/inputSchema/properties/data' });
  value.tools[0].inputSchema.properties.data = { anyOf: [{ type: 'string' }, { type: 'null' }] };
  assert.doesNotThrow(() => load(value), 'an optional field as pydantic writes it');

  let now = 1_000_000;
  const { service } = load(config({ service: { leaseMs: 3_600_000 } }), { clock: () => now });
  const { taskId } = service.createTask({
    principalId: 'p',
    tenantId: 'acme',
    grants: [{ tool: 'ticket_read', resources: ['ticket:42'] }],
    budget: { maxCalls: 30_000, ttlMs: 7_200_000 },
  });
  for (let i = 0; i < 12_000; i++) {
    const allowed = await service.decide(taskId, { tool: 'ticket_read', args: { id: '42' }, callId: `c-${i}` });
    assert.equal(allowed.decision, 'allow', `call ${i}`);
    await service.report(taskId, allowed.actionId, { outcome: 'succeeded' });
    now += 50; // 12,000 calls over ten minutes
  }
});
