import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { ControlRoom, controlReport, newControlKey, startControlServer } from '../dist/control-entry.js';

const object = properties => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const text = { type: 'string', maxLength: 500 };
function desk(change = {}, options = {}) {
  let now = 1_800_000_000_000;
  const ran = [];
  const tool = (name, schema, resourceId, extra = {}) => ({
    name,
    description: name,
    inputSchema: object(schema),
    parse: value => value,
    resolve: args => ({
      resourceId: resourceId(args),
      tenantId: 'shop',
      ...(extra.recipient ? { recipient: args.to } : {}),
    }),
    execute: args => {
      ran.push([name, args]);
      if (args.body === 'boom') throw new Error('boom');
      return { value: 'done' };
    },
    ...(extra.recipient ? { sendsExternal: true } : {}),
    ...(extra.untrusted ? { readsUntrusted: true } : {}),
  });
  const team = {
    name: 'Shop',
    tools: {
      inbox: { does: 'read messages', effect: 'read', names: { 'message:1': 'from Ana' } },
      email: { does: 'email a customer', effect: 'send' },
      pay: { does: 'pay an invoice', effect: 'pay', everyTime: true },
      files: { does: 'change files', effect: 'change' },
    },
    agents: {
      writer: {
        job: 'Writes to customers.',
        owner: 'Lena',
        maxCalls: 20,
        hours: change.hours ?? 1,
        sendsTo: ['ana@example.com'],
        can: { inbox: ['message:1'], email: { on: ['customer:ana@example.com'], ask: true }, ...change.writer },
      },
      payer: {
        job: 'Pays.',
        owner: 'Paul',
        maxCalls: 5,
        hours: 1,
        can: { pay: { on: ['invoice:1', 'invoice:2'], ask: ['invoice:2'], because: 'small' } },
      },
    },
    ...change.team,
  };
  const room = new ControlRoom({
    team,
    tenantId: 'shop',
    clock: () => now,
    onHostError: () => {},
    tools: [
      tool('inbox', { id: text }, a => `message:${a.id}`, { untrusted: true }),
      tool('email', { to: text, body: text }, a => `customer:${a.to}`, { recipient: true }),
      tool('pay', { id: text }, a => `invoice:${a.id}`),
      tool('files', { path: text }, a => `file:${a.path}`),
    ],
    ...options,
  });
  return {
    room,
    ran,
    team,
    tick: ms => {
      now += ms;
    },
  };
}
const mail = (body = 'hi') => ({ name: 'email', input: { to: 'ana@example.com', body } });
const codes = room => room.snapshot().problems.map(item => item.code);

test('the team file is enforced, and the picture is what the guard decided', async () => {
  const { room, ran } = desk();
  const writer = room.start('writer');
  assert.deepEqual(
    writer.tools.map(item => item.name),
    ['inbox', 'email'],
  );
  assert.equal((await writer.call({ name: 'inbox', input: { id: '1' } })).status, 'ok');
  assert.equal((await writer.call({ name: 'inbox', input: { id: '2' } })).code, 'GRANT_DENIED');
  assert.equal((await writer.call({ name: 'pay', input: { id: '1' } })).status, 'denied');
  const waiting = await writer.call(mail());
  assert.equal(waiting.status, 'waiting_for_approval');
  assert.equal(ran.length, 1);
  const shot = room.snapshot();
  assert.deepEqual(shot.counts, { ran: 1, waiting: 1, refused: 2, failed: 0, declined: 0, expired: 0 });
  assert.equal(shot.waiting[0].afterOutsideText, true);
  assert.deepEqual(shot.roles[0].tried, [{ tool: 'pay', does: 'pay an invoice', times: 1 }]);
  assert.equal(room.snapshot({ arguments: false }).waiting[0].args, undefined);
  JSON.parse(JSON.stringify(shot));
});
test('ask can cover some resources and leave the others free', async () => {
  const { room } = desk();
  const payer = room.start('payer');
  assert.equal((await payer.call({ name: 'pay', input: { id: '1' } })).status, 'ok');
  assert.equal((await payer.call({ name: 'pay', input: { id: '2' } })).status, 'waiting_for_approval');
});
test('yes runs exactly what was shown, once, under the name of the person', async () => {
  const { room, ran } = desk();
  const writer = room.start('writer');
  const { actionId } = await writer.call(mail());
  await assert.rejects(room.approve(actionId, { by: 'Mia', digest: 'other' }));
  await assert.rejects(room.approve(actionId, { by: '' }));
  assert.equal((await room.approve(actionId, { by: 'Mia', digest: room.snapshot().waiting[0].digest })).status, 'ok');
  await assert.rejects(room.approve(actionId, { by: 'Mia' }));
  assert.equal(ran.length, 1);
  assert.equal(room.snapshot().events.at(-1).by, 'Mia');
  assert.equal((await writer.call(mail())).status, 'waiting_for_approval');
});
test('no runs nothing and is in the history', async () => {
  const people = [];
  const { room, ran } = desk({}, { onPerson: event => people.push(event.did) });
  const { actionId } = await room.start('writer').call(mail());
  room.decline(actionId, { by: 'Mia' });
  assert.equal(ran.length, 0);
  assert.equal(room.snapshot().counts.declined, 1);
  assert.deepEqual(people, ['declined']);
});
test('yes to the next few: counted, for the same agent and recipient, and only for its time', async () => {
  const { room, ran, tick } = desk();
  const writer = room.start('writer');
  const other = room.start('writer', { id: 'writer-2' });
  const { actionId } = await writer.call(mail());
  await room.approve(actionId, { by: 'Mia', next: { calls: 2, minutes: 10 } });
  assert.equal((await writer.call(mail('second'))).status, 'ok');
  assert.equal((await other.call(mail())).status, 'waiting_for_approval');
  assert.equal(room.snapshot().events.filter(event => event.standing).length, 1);
  assert.equal((await writer.call(mail('third'))).status, 'ok');
  assert.equal((await writer.call(mail('fourth'))).status, 'waiting_for_approval');
  assert.equal(ran.length, 3);
  const again = room.snapshot().waiting.find(item => item.agent === 'writer');
  await room.approve(again.id, { by: 'Mia', next: { calls: 5, minutes: 10 } });
  tick(11 * 60_000);
  assert.equal((await writer.call(mail())).status, 'waiting_for_approval');
});
test('text from outside read after the yes ends its reach', async () => {
  const { room } = desk();
  const writer = room.start('writer');
  const { actionId } = await writer.call(mail());
  await room.approve(actionId, { by: 'Mia', next: { calls: 5, minutes: 10 } });
  await writer.call({ name: 'inbox', input: { id: '1' } });
  assert.equal((await writer.call(mail())).status, 'waiting_for_approval');
});
test('a tool marked everyTime cannot be said yes to in advance', async () => {
  const { room, ran } = desk();
  const { actionId } = await room.start('payer').call({ name: 'pay', input: { id: '2' } });
  await assert.rejects(room.approve(actionId, { by: 'Mia', next: { calls: 2, minutes: 5 } }));
  assert.equal(ran.length, 0);
  assert.equal(room.snapshot().waiting.length, 1);
});
test('a standing yes can be ended', async () => {
  const { room } = desk();
  const writer = room.start('writer');
  const { actionId } = await writer.call(mail());
  await room.approve(actionId, { by: 'Mia', next: { calls: 5, minutes: 10 } });
  room.endStanding(room.snapshot().standing[0].id, { by: 'Mia' });
  assert.equal((await writer.call(mail())).status, 'waiting_for_approval');
});
test('a pause and a switch stop new calls and calls already waiting', async () => {
  const { room, ran } = desk();
  const writer = room.start('writer');
  const { actionId } = await writer.call(mail());
  room.pause('writer', { by: 'Mia' });
  assert.equal((await writer.call({ name: 'inbox', input: { id: '1' } })).code, 'POLICY_DENIED');
  assert.equal((await room.approve(actionId, { by: 'Mia' })).status, 'denied');
  room.resume('writer', { by: 'Mia' });
  assert.equal((await writer.call({ name: 'inbox', input: { id: '1' } })).status, 'ok');
  room.switchTool('inbox', false, { by: 'Mia' });
  assert.equal((await writer.call({ name: 'inbox', input: { id: '1' } })).code, 'POLICY_DENIED');
  room.pause(undefined, { by: 'Mia' });
  assert.equal(room.snapshot().paused, true);
  assert.equal(ran.filter(([name]) => name === 'email').length, 0);
});
test('a stopped agent can do nothing, and what it had waiting is gone', async () => {
  const { room } = desk();
  const writer = room.start('writer');
  await writer.call(mail());
  writer.stop();
  assert.equal((await writer.call({ name: 'inbox', input: { id: '1' } })).status, 'denied');
  assert.equal(room.snapshot().waitingTotal, 0);
  assert.equal(room.agent('writer'), undefined);
});
test('a task made past the room is refused', async () => {
  const { room } = desk();
  const task = room.guard.createTask({
    id: 'hidden',
    principalId: 'x',
    tenantId: 'shop',
    grants: [{ tool: 'inbox', resources: ['*'] }],
    budget: { maxCalls: 5, maxConcurrent: 1, maxCost: 0, deadline: 1_800_000_000_000 + 60_000 },
  });
  await assert.rejects(async () => room.guard.prepare(task, { tool: 'inbox', args: { id: '1' } }), {
    code: 'POLICY_DENIED',
  });
});
test('a rule in code still applies and is shown in words', async () => {
  const { room } = desk({}, { rules: [{ says: 'Nothing on Sundays.', policy: () => 'deny' }] });
  assert.equal((await room.start('writer').call({ name: 'inbox', input: { id: '1' } })).code, 'POLICY_DENIED');
  assert.deepEqual(room.snapshot().rules, ['Nothing on Sundays.']);
  assert.throws(() => desk({}, { rules: [{ policy: () => 'allow' }] }));
});
test('mistakes in a team file are errors, never an open door', () => {
  const on = ['customer:ana@example.com'];
  for (const email of [{ on, asks: true }, { on, ask: ['customer:anna@example.com'] }, { on: [] }, { on, ask: 'yes' }])
    assert.throws(() => desk({ writer: { email } }), { code: 'INVALID_OPTIONS' });
  assert.throws(() => desk({ writer: { unknown: ['x'] } }));
  assert.throws(() => desk({ team: { agents: {} } }));
  assert.throws(() => desk().room.start('nobody'));
});
test('the page points at what looks wrong, and because settles it', async () => {
  const on = ['customer:ana@example.com'];
  assert.deepEqual(codes(desk().room), []);
  assert.deepEqual(codes(desk({ writer: { email: on } }).room), ['OUTSIDE_TEXT_AND_FREE_HAND']);
  assert.deepEqual(codes(desk({ writer: { email: { on, because: 'she asked for it' } } }).room), []);
  assert.deepEqual(codes(desk({ writer: { files: ['*'] } }).room), ['EVERYTHING']);
  const { room } = desk();
  const writer = room.start('writer');
  await writer.call({ name: 'pay', input: { id: '1' } });
  assert.deepEqual(codes(room), ['WANTED_MORE']);
  const { actionId } = await writer.call(mail('boom'));
  assert.equal((await room.approve(actionId, { by: 'Mia' })).status, 'failed');
  assert.ok(codes(room).includes('CALLS_FAILED'));
});
test('a wait of an hour is a problem', async () => {
  const { room, tick } = desk({ writer: {}, hours: 4 });
  const writer = room.start('writer');
  await writer.call(mail());
  tick(59 * 60_000);
  assert.deepEqual(codes(room), []);
  tick(60_000);
  assert.deepEqual(codes(room), ['WAITING_LONG']);
});
test('words that hide a send are flagged', () => {
  const tools = structuredClone(desk().team.tools);
  tools.email.effect = 'read';
  assert.ok(codes(desk({ team: { tools } }).room).includes('WORDS_DO_NOT_MATCH'));
});
test('the report holds no arguments unless asked, and text in it cannot become markup', async () => {
  const { room } = desk({}, { explain: () => '</script><img src=x>' });
  await room.start('writer').call(mail('</script><script>alert(1)</script>'));
  assert.equal(controlReport(room.snapshot()).match(/<\/script>/g).length, 2);
  assert.ok(!controlReport(room.snapshot()).includes('<img'));
  assert.ok(!controlReport(room.snapshot({ arguments: false })).includes('alert(1)'));
});

const ask = (url, path, { key, body = {}, headers = {}, method = 'POST' } = {}) =>
  new Promise((resolve, reject) => {
    const request = http.request(
      new URL(path, url),
      {
        method,
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
      },
      response => {
        let data = '';
        response
          .on('data', part => (data += part))
          .on('end', () => resolve({ status: response.statusCode, headers: response.headers, data }));
      },
    );
    request.on('error', reject);
    request.end(method === 'GET' ? undefined : JSON.stringify(body));
  });
async function served(t) {
  const { room, ran } = desk();
  room.start('writer');
  room.start('payer');
  const folder = join(mkdtempSync(join(tmpdir(), 'control-')), 'keys');
  const mia = newControlKey(),
    sam = newControlKey();
  const server = await startControlServer({
    room,
    people: { Mia: { key: mia, may: 'decide' }, Sam: { key: sam, may: 'watch' } },
    agentKeys: { folder },
  });
  t.after(() => server.close());
  return { room, ran, folder, server, mia, sam, agentKey: id => readFileSync(join(folder, `${id}.key`), 'utf8') };
}
test('server: the page carries no data, and data needs a key', async t => {
  const { server, mia } = await served(t);
  const page = await ask(server.url, '/', { method: 'GET' });
  assert.equal(page.status, 200);
  assert.ok(!page.data.includes('Writes to customers'));
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await ask(server.url, '/api/state')).status, 401);
  assert.equal((await ask(server.url, '/api/state', { key: newControlKey() })).status, 401);
  assert.equal(JSON.parse((await ask(server.url, '/api/state', { key: mia })).data).you, 'Mia');
  assert.equal(server.link('Mia'), `${server.url}/#${mia}`);
});
test('server: decisions carry the name of the key, and watchers cannot decide', async t => {
  const { server, mia, sam, agentKey, ran, room } = await served(t);
  const waiting = JSON.parse((await ask(server.url, '/agent/call', { key: agentKey('writer'), body: mail() })).data);
  assert.equal(waiting.status, 'waiting_for_approval');
  const { id, digest } = room.snapshot().waiting[0];
  for (const route of ['approve', 'decline', 'pause', 'resume', 'switch', 'end-standing'])
    assert.equal(
      (await ask(server.url, `/api/${route}`, { key: sam, body: { id, digest, tool: 'email', on: false } })).status,
      403,
    );
  assert.equal((await ask(server.url, '/api/approve', { key: mia, body: { id } })).status, 400);
  assert.equal(ran.length, 0);
  assert.equal(
    JSON.parse((await ask(server.url, '/api/approve', { key: mia, body: { id, digest, by: 'Sam' } })).data).status,
    'ok',
  );
  assert.equal(room.snapshot().events.at(-1).by, 'Mia');
  assert.equal((await ask(server.url, '/api/approve', { key: mia, body: { id, digest } })).status, 404);
});
test('server: a person with `own` answers only for the agents they are in charge of', async t => {
  const { room } = desk();
  const writer = room.start('writer');
  const payer = room.start('payer');
  const key = newControlKey();
  const boss = newControlKey();
  const server = await startControlServer({
    room,
    people: { Boss: { key: boss, may: 'decide' }, Lena: { key, may: 'own' } },
  });
  t.after(() => server.close());
  await writer.call(mail());
  await payer.call({ name: 'pay', input: { id: '2' } });
  const at = role => room.snapshot().waiting.find(item => item.role === role);
  const post = async (route, body, by = key) => {
    const { status, data } = await ask(server.url, `/api/${route}`, { key: by, body });
    return [status, JSON.parse(data).error];
  };
  const { id, digest } = at('payer');
  for (const [route, body] of [
    ['approve', { id, digest }],
    ['decline', { id }],
    ['pause', { role: 'payer' }],
    ['resume', { role: 'payer' }],
    ['resume', {}],
    ['switch', { tool: 'email', on: false }],
    ['approve', { id: 'unknown', digest }],
    ['approve', { id: 'writer', digest }],
    ['end-standing', { id: 's999' }],
  ]) {
    const [status, error] = await post(route, body);
    assert.deepEqual([status, error], [403, 'NOT_YOURS'], `${route} ${JSON.stringify(body)}`);
  }
  assert.ok(at('payer'));
  assert.deepEqual(await post('approve', { id: at('writer').id, digest: at('writer').digest }), [200, undefined]);
  assert.deepEqual(await post('pause', { role: 'writer' }), [200, undefined]);
  assert.deepEqual(await post('resume', { role: 'writer' }), [200, undefined]);
  assert.deepEqual(await post('pause', {}), [200, undefined]);
  assert.deepEqual(await post('resume', {}), [403, 'NOT_YOURS']);
  assert.deepEqual(await post('resume', {}, boss), [200, undefined]);
  const state = JSON.parse((await ask(server.url, '/api/state', { key })).data);
  assert.deepEqual(state.answers, { all: ['Boss'], own: ['Lena'] });
  await assert.rejects(startControlServer({ room, people: { Nobody: { key: newControlKey(), may: 'own' } } }), {
    code: 'INVALID_OPTIONS',
  });
});
test('server: an agent reaches its own tools and never the page', async t => {
  const { server, mia, agentKey, folder } = await served(t);
  const key = agentKey('payer');
  // Windows has no such bits: there the folder decides who may read the file.
  if (process.platform !== 'win32') assert.equal(statSync(join(folder, 'payer.key')).mode & 0o777, 0o600);
  assert.deepEqual(
    JSON.parse((await ask(server.url, '/agent/tools', { key })).data).tools.map(item => item.name),
    ['pay'],
  );
  assert.equal((await ask(server.url, '/api/state', { key })).status, 401);
  assert.equal((await ask(server.url, '/api/approve', { key })).status, 401);
  assert.equal((await ask(server.url, '/agent/tools', { key: mia })).status, 401);
  assert.equal(
    JSON.parse((await ask(server.url, '/agent/call', { key, body: { name: 'inbox', input: { id: '1' } } })).data)
      .status,
    'denied',
  );
});
test('server: other sites, other host names and other content types are refused', async t => {
  const { server, mia } = await served(t);
  assert.equal((await ask(server.url, '/api/state', { key: mia, headers: { host: 'evil.example' } })).status, 403);
  assert.equal(
    (await ask(server.url, '/api/state', { key: mia, headers: { origin: 'https://evil.example' } })).status,
    403,
  );
  assert.equal((await ask(server.url, '/api/state', { key: mia, headers: { origin: 'null' } })).status, 403);
  assert.equal(
    (await ask(server.url, '/api/state', { key: mia, headers: { 'content-type': 'text/plain' } })).status,
    400,
  );
  assert.equal((await ask(server.url, '/api/state', { key: mia, method: 'GET' })).status, 405);
});
test('server: weak, short and shared keys are not accepted', async () => {
  const { room } = desk();
  const key = newControlKey();
  for (const people of [
    {},
    { a: { key: 'short', may: 'decide' } },
    { a: { key: 'a'.repeat(43), may: 'decide' } },
    { a: { key, may: 'all' } },
    { a: { key, may: 'watch' }, b: { key, may: 'decide' } },
  ])
    await assert.rejects(startControlServer({ room, people }));
});
test('connect: an MCP client gets one agent its own tools', async t => {
  const { server, folder } = await served(t);
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../dist/connect-cli.js', import.meta.url)),
      '--url',
      server.url,
      '--key-file',
      join(folder, 'writer.key'),
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return JSON.parse((await lines.next()).value);
  };
  assert.equal((await send(1, 'initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
  const { tools } = (await send(2, 'tools/list')).result;
  assert.deepEqual(
    tools.map(item => item.name),
    ['inbox', 'email'],
  );
  assert.equal(tools[0].inputSchema.type, 'object');
  assert.match((await send(3, 'tools/call', { name: 'inbox', arguments: { id: '1' } })).result.content[0].text, /done/);
  const refused = (await send(4, 'tools/call', { name: 'pay', arguments: { id: '1' } })).result;
  assert.equal(refused.isError, true);
  assert.equal((await send(5, 'nope')).error.code, -32601);
  await server.close().catch(() => {});
  assert.equal((await send(6, 'tools/list')).error.code, -32603);
});
test('questions beyond what the queue holds are refused, shown and flagged', async () => {
  const { room, ran } = desk({}, { approvals: { maxPending: 1 } });
  const writer = room.start('writer');
  await writer.call(mail());
  assert.equal((await writer.call(mail('two'))).code, 'APPROVAL_QUEUE_FULL');
  const shot = room.snapshot();
  assert.equal(shot.turnedAway, 1);
  assert.equal(shot.counts.refused, 1);
  assert.ok(codes(room).includes('QUESTIONS_LOST'));
  assert.equal(ran.length, 0);
});
test('many agents of one kind are one row, each held to its own tenant', async () => {
  const { room } = desk({}, {});
  for (let i = 0; i < 200; i += 1) room.start('payer', { id: `payer-${i}` });
  room.start('payer', { id: 'elsewhere', tenantId: 'other-shop' });
  assert.equal(room.snapshot().roles[1].agents, 201);
  assert.equal((await room.agent('payer-7').call({ name: 'pay', input: { id: '1' } })).status, 'ok');
  assert.equal((await room.agent('elsewhere').call({ name: 'pay', input: { id: '1' } })).status, 'denied');
});
test('the script of the page is valid JavaScript', () => {
  const page = controlReport(desk().room.snapshot());
  const code = page.slice(page.indexOf('<script>') + 8, page.lastIndexOf('</script>'));
  assert.ok(code.includes('function drawMap('));
  new Script(code);
});

// Found in review: each of these once let something through or told a person something false.
test('text read while the approved call runs ends a standing yes', async () => {
  const { room, team } = desk();
  team.agents.writer.maxConcurrent = 2;
  let finish;
  const slow = new Promise(resolve => (finish = resolve));
  const schema = { type: 'object' };
  const own = new ControlRoom({
    team,
    tenantId: 'shop',
    tools: Object.keys(team.tools).map(name => ({
      name,
      description: name,
      inputSchema: schema,
      parse: value => value,
      resolve: args => ({
        tenantId: 'shop',
        resourceId: args.on,
        ...(name === 'email' ? { recipient: 'ana@example.com' } : {}),
      }),
      ...(name === 'inbox' ? { readsUntrusted: true } : {}),
      ...(name === 'email' ? { sendsExternal: true } : {}),
      execute: async args => {
        if (args.slow) await slow;
        return { value: 1 };
      },
    })),
  });
  assert.ok(room);
  const writer = own.start('writer');
  const email = extra => ({ name: 'email', input: { on: 'customer:ana@example.com', ...extra } });
  const { actionId } = await writer.call(email({ slow: true }));
  const yes = own.approve(actionId, { by: 'Mia', next: { calls: 5, minutes: 10 } });
  await writer.call({ name: 'inbox', input: { on: 'message:1' } });
  finish();
  await yes;
  assert.equal((await writer.call(email())).status, 'waiting_for_approval');
});
test('a standing yes never covers a call your own check marks', async () => {
  const explain = ({ args }) =>
    args.body === 'odd' ? { says: 'Email', warn: 'Odd.' } : args.body === 'throws' ? null.x : { says: 'Email' };
  const { room } = desk({}, { explain });
  const writer = room.start('writer');
  const { actionId } = await writer.call(mail());
  await room.approve(actionId, { by: 'Mia', next: { calls: 5, minutes: 10 } });
  const odd = await writer.call(mail('odd'));
  assert.equal(odd.status, 'waiting_for_approval');
  assert.equal((await writer.call(mail('throws'))).status, 'waiting_for_approval');
  assert.equal((await writer.call(mail('fine'))).status, 'ok');
  assert.equal(room.snapshot().waiting[0].warn, 'Odd.');
  await assert.rejects(room.approve(odd.actionId, { by: 'Mia', next: { calls: 1, minutes: 1 } }));
});
test('a pause counts while a slow rule is still deciding', async () => {
  let decide;
  const { room, ran } = desk(
    {},
    { rules: [{ says: 'Slow.', policy: () => new Promise(resolve => (decide = resolve)) }] },
  );
  const call = room.start('writer').call({ name: 'inbox', input: { id: '1' } });
  while (!decide) await new Promise(resolve => setImmediate(resolve));
  room.pause(undefined, { by: 'Mia' });
  decide('allow');
  assert.equal((await call).code, 'POLICY_DENIED');
  assert.equal(ran.length, 0);
});
test('the table says who is really asked', () => {
  const all = desk({ writer: { files: { on: ['*'], ask: ['file:secret'] } } })
    .room.snapshot()
    .roles[0].can.at(-1);
  assert.deepEqual(
    all.on.map(({ id, ask }) => [id, ask]),
    [
      ['*', false],
      ['file:secret', true],
    ],
  );
  const { team } = desk();
  const strict = new ControlRoom({
    team,
    tools: Object.keys(team.tools).map(name => ({
      name,
      description: name,
      inputSchema: { type: 'object' },
      parse: x => x,
      requiresApproval: name === 'inbox',
      resolve: () => ({ resourceId: 'message:1', tenantId: 'default' }),
      execute: () => ({ value: 1 }),
    })),
  });
  assert.equal(strict.snapshot().roles[0].can[0].ask, 'always');
});
test('a yes the guard refuses, and a tool that does not exist, are in the history', async () => {
  const { room, team } = desk();
  assert.ok(team);
  const payer = room.start('payer');
  const { actionId } = await payer.call({ name: 'pay', input: { id: '2' } });
  for (let i = 0; i < 5; i += 1) await payer.call({ name: 'pay', input: { id: '1' } });
  const outcome = await room.approve(actionId, { by: 'Mia' });
  assert.equal(outcome.status, 'denied');
  const last = room.snapshot().events.at(-1);
  assert.deepEqual([last.status, last.code], ['refused', outcome.code]);
  await room.start('writer').call({ name: 'made up', input: {} });
  assert.equal(room.snapshot().events.at(-1).tool, 'unknown tool');
});
test('a call stopped by a pause is not a reason to widen the list', async () => {
  const { room } = desk();
  const writer = room.start('writer');
  room.pause('writer', { by: 'Mia' });
  await writer.call({ name: 'inbox', input: { id: '1' } });
  room.resume('writer', { by: 'Mia' });
  assert.deepEqual(codes(room), []);
  await writer.call({ name: 'inbox', input: { id: '9' } });
  assert.deepEqual(codes(room), ['WANTED_MORE']);
});
test('a stopped agent is forgotten and its id can be used again, without its old history of reading', async () => {
  const { room, tick } = desk();
  const first = room.start('writer');
  await first.call({ name: 'inbox', input: { id: '1' } });
  await first.call(mail());
  first.stop();
  first.stop();
  assert.equal(room.snapshot().events.at(-1).code, 'TASK_REVOKED');
  const second = room.start('writer');
  assert.equal((await first.call({ name: 'inbox', input: { id: '1' } })).status, 'denied');
  await second.call(mail());
  assert.equal(room.snapshot().waiting[0].afterOutsideText, false);
  tick(3_600_001);
  assert.equal(room.snapshot().roles[0].agents, 0);
});
test('a decision made in onPending is kept', async () => {
  const seen = [];
  const made = desk(
    {},
    {
      approvals: {
        onPending: entry => {
          seen.push(made.room.snapshot().waiting.length);
          made.room.decline(entry.actionId, { by: 'bot' });
        },
      },
    },
  );
  await made.room.start('writer').call(mail());
  assert.deepEqual(seen, [1]);
  assert.equal(made.room.snapshot().counts.declined, 1);
  assert.equal(made.room.snapshot().waitingTotal, 0);
});
test('long arguments are cut and say so', async () => {
  const { room } = desk();
  await room.start('writer').call(mail('x'.repeat(30_000)));
  assert.match(room.snapshot().waiting[0].args, /cut here, 30,\d+ characters in all/);
});
test('server: ids that would share a key file, and links left in the folder', async t => {
  const { room } = desk();
  room.start('writer');
  room.start('payer', { id: 'Writer' });
  const people = { Mia: { key: newControlKey(), may: 'decide' } };
  const folder = mkdtempSync(join(tmpdir(), 'control-'));
  await assert.rejects(startControlServer({ room, people, agentKeys: { folder } }), { code: 'INVALID_OPTIONS' });
  room.agent('Writer').stop();
  const other = join(folder, 'other');
  writeFileSync(other, 'mine');
  rmSync(join(folder, 'writer.key'), { force: true });
  symlinkSync(other, join(folder, 'writer.key'));
  const server = await startControlServer({ room, people, agentKeys: { folder } });
  t.after(() => server.close());
  assert.equal(readFileSync(other, 'utf8'), 'mine');
  const key = readFileSync(join(folder, 'writer.key'), 'utf8');
  assert.equal((await ask(server.url, '/agent/tools', { key })).status, 200);
  room.agent('writer').stop();
  assert.equal((await ask(server.url, '/agent/tools', { key })).status, 401);
});

test('spending never gets "and 5 more", and advice reaches the card', async () => {
  const { room } = desk({}, { explain: () => ({ says: 'Pay', warn: 'New account.', advice: 'Ring them first.' }) });
  await room.start('payer').call({ name: 'pay', input: { id: '2' } });
  const [card] = room.snapshot().waiting;
  assert.deepEqual([card.canRepeat, card.warn, card.advice], [false, 'New account.', 'Ring them first.']);
});

test('askAfter: the first ones alone, then a person, also for calls made at the same time', async () => {
  const change = { files: { on: ['file:a'], askAfter: 2 } };
  const rules = [
    {
      says: 'Slow.',
      policy: async () => {
        await new Promise(resolve => setImmediate(resolve));
        return 'allow';
      },
    },
  ];
  const { team } = desk({ writer: change });
  assert.throws(() => desk({ writer: { files: { on: ['file:a'], askAfter: 0 } } }), { code: 'INVALID_OPTIONS' });
  for (const options of [{}, { rules }]) {
    const { room } = desk({ writer: change }, options);
    const writer = room.start('writer');
    const one = () => writer.call({ name: 'files', input: { path: 'a' } });
    const first = [(await one()).status, (await one()).status, (await one()).status];
    assert.deepEqual(first, ['ok', 'ok', 'waiting_for_approval']);
    assert.equal(room.snapshot().roles[0].can.find(item => item.tool === 'files').askAfter, 2);
    // A yes does not reset the count, and another agent of the kind has its own.
    await room.approve(room.snapshot().waiting[0].id, { by: 'Mia' });
    assert.equal((await one()).status, 'waiting_for_approval');
    assert.equal(
      (await room.start('writer', { id: 'second' }).call({ name: 'files', input: { path: 'a' } })).status,
      'ok',
    );
  }
  team.agents.writer.maxConcurrent = 5;
  const many = desk({ team }, { rules }).room.start('writer');
  const all = await Promise.all([1, 2, 3, 4].map(() => many.call({ name: 'files', input: { path: 'a' } })));
  assert.equal(all.filter(item => item.status === 'ok').length, 2);
});
