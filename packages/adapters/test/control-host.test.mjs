// The parts that turn a control room into something people can open and are told about.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ControlRoom, newControlKey, startControlServer, webhook } from '../dist/control-entry.js';

const CLI = fileURLToPath(new URL('../dist/room-cli.js', import.meta.url));

/** A chat that takes messages, or answers with the given statuses first. */
async function chat(t, ...answers) {
  const got = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    got.push(JSON.parse(body));
    res.writeHead(answers.shift() ?? 200).end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { got, url: `http://127.0.0.1:${server.address().port}/hook/secret-part` };
}
const until = async check => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('waited too long');
};
const alert = {
  at: 1,
  level: 'notice',
  code: 'BEYOND_PERMISSION',
  text: 'A <b> & c.',
  fix: 'Look.',
  owner: 'Mia',
  times: 10,
};
const question = { at: 1, text: 'Clerk wants to pay.', agent: 'clerk', role: 'clerk', tool: 'pay', waiting: 1 };

test('webhook: each service gets the form it understands', async t => {
  const { got, url } = await chat(t);
  for (const format of ['slack', 'discord', 'teams', undefined])
    await webhook({ url, page: 'https://agents.example.com', ...(format ? { format } : {}) }).onAlert(alert);
  const text = 'A <b> & c. 10 times within the hour. Look. In charge: Mia.\nhttps://agents.example.com';
  assert.deepEqual(got[0], { text: text.replace('<b> &', '&lt;b&gt; &amp;') });
  assert.deepEqual(got[1], { content: text, allowed_mentions: { parse: [] } });
  assert.equal(got[2].attachments[0].content.body[0].text, text);
  assert.deepEqual([got[3].text, got[3].code, got[3].times], [text, 'BEYOND_PERMISSION', 10]);
});

test('webhook: only urgent ones when asked, and questions in a row are one message', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { got, url } = await chat(t);
  const to = webhook({ url, only: 'urgent' });
  await to.onAlert(alert);
  await to.onAlert({ ...alert, level: 'urgent' });
  assert.match(got[0].text, /^URGENT: /);
  await to.onWaiting(question);
  await to.onWaiting({ ...question, waiting: 2 });
  await to.onWaiting({ ...question, waiting: 3 });
  assert.equal(got.length, 2);
  t.mock.timers.tick(60_000);
  while (got.length < 3) await new Promise(resolve => setImmediate(resolve));
  assert.match(got[2].text, /2 more questions in the last minute\. 3 in all/);
});

test('webhook: tries again when the service is down, gives up, and never names the address', async t => {
  const errors = [];
  const onError = error => errors.push(error.message);
  const down = await chat(t, 500);
  assert.equal(await webhook({ url: down.url, onError }).send('x'), true);
  assert.equal(down.got.length, 2);
  const wrong = await chat(t, 404);
  assert.equal(await webhook({ url: wrong.url, onError }).send('x'), false);
  assert.deepEqual(errors, ['the webhook did not take a message: it answered 404']);
  for (const options of [
    { url: 'http://chat.example.com/secret-part' },
    { url: 'secret-part' },
    { url: down.url, format: 'x' },
    { url: down.url, page: 'https://a.example/#key' },
  ])
    assert.throws(
      () => webhook(options),
      error => error.code === 'INVALID_OPTIONS' && !error.message.includes('secret-part'),
    );
});

function small() {
  const tool = {
    name: 'files',
    description: 'x',
    inputSchema: { type: 'object' },
    parse: value => value,
    resolve: () => ({ resourceId: 'f', tenantId: 'default' }),
    execute: () => ({ value: 'done' }),
  };
  const agent = { job: 'x', maxCalls: 9, hours: 1, can: { files: ['f'] } };
  return new ControlRoom({
    team: {
      name: 'x',
      tools: { files: { does: 'read files', effect: 'read' } },
      agents: { writer: { ...agent, owner: 'Lena' }, s1: { ...agent, owner: 'Paul' }, deployer: agent },
    },
    tools: [tool],
  });
}
const send = (url, route, key, headers = {}, body = {}) =>
  fetch(url + route, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

test('a key ends with its agent, even when the id is used again', async t => {
  const room = small();
  const first = room.start('writer', { id: 'a1' });
  const folder = mkdtempSync(join(tmpdir(), 'control-'));
  const people = { Mia: { key: newControlKey(), may: 'decide' } };
  const server = await startControlServer({ room, people, agentKeys: { folder } });
  t.after(() => server.close());
  const read = () => readFileSync(join(folder, 'a1.key'), 'utf8');
  const old = read();
  assert.equal((await send(server.url, '/agent/tools', old)).status, 200);
  first.stop();
  room.start('deployer', { id: 'a1' });
  assert.equal((await send(server.url, '/agent/tools', old)).status, 401);
  server.admit('a1');
  assert.equal((await send(server.url, '/agent/tools', old)).status, 401);
  assert.equal((await send(server.url, '/agent/tools', read())).status, 200);
});

test('behind HTTPS: the public address in links, its origin accepted, others not', async t => {
  const room = small();
  const key = newControlKey();
  const people = { Mia: { key, may: 'decide' } };
  const server = await startControlServer({ room, people, publicUrl: 'https://Agents.Example.com:8443' });
  t.after(() => server.close());
  assert.equal(server.link('Mia'), `https://agents.example.com:8443/#${key}`);
  // As sent by a proxy that puts its own target into Host.
  const from = origin => send(server.url, '/api/state', key, { origin }).then(answer => answer.status);
  assert.equal(await from('https://agents.example.com:8443'), 200);
  assert.equal(await from('https://evil.example'), 403);
  assert.equal(await from('http://agents.example.com:8443'), 403);
  const health = await fetch(`${server.url}/healthz`);
  assert.deepEqual([health.status, await health.text()], [200, 'ok']);
  for (const publicUrl of ['http://agents.example.com', 'https://a.example/x', 'https://a.example/#k', 'x', 5])
    await assert.rejects(startControlServer({ room, people, publicUrl }), { code: 'INVALID_OPTIONS' });
});

test('a kind of agent named like a standing yes does not lend its owner', async t => {
  const room = small();
  const key = newControlKey();
  const server = await startControlServer({ room, people: { Lena: { key, may: 'own' } } });
  t.after(() => server.close());
  room.pause('s1', { by: 'Paul' });
  assert.equal((await send(server.url, '/api/resume', key, {}, { role: 's1' })).status, 403);
  assert.equal(room.ownerOf({ standing: 's1' }), undefined);
  assert.equal(room.ownerOf({ role: 's1' }), 'Paul');
});

const FILE = `
import { writeFileSync } from 'node:fs';
export default {
  team: {
    name: 'Shop',
    tools: { deploy: { does: 'update the shop', effect: 'change' }, wipe: { does: 'empty the shop', effect: 'change' } },
    agents: {
      deployer: { job: 'x', owner: 'Lena', maxCalls: 9, hours: 1, can: { deploy: { on: ['shop'], ask: true } } },
      other: { job: 'x', maxCalls: 9, hours: 1, can: { wipe: { on: ['shop'], ask: true } } },
    },
  },
  tools: ['deploy', 'wipe'].map(name => ({
    name, description: 'x', inputSchema: { type: 'object' }, parse: v => v,
    resolve: () => ({ resourceId: 'shop', tenantId: 'default' }), execute: () => ({ value: 'done' }),
  })),
  people: { Mia: 'decide', Lena: 'own' },
  async onStart({ room }) {
    const agent = room.start('deployer');
    await agent.call({ name: 'deploy', input: {} });
    await agent.call({ name: 'wipe', input: {} });
  },
};
`;
test('agent-guard-room: page, links and notifications from environment variables', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'room-'));
  const file = join(folder, 'room.mjs');
  writeFileSync(file, FILE);
  const secret = spawnSync(process.execPath, [CLI, '--new-secret'], { encoding: 'utf8' }).stdout.trim();
  const { got, url } = await chat(t);
  // An address nobody uses, so two test runs do not meet.
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const env = {
    PATH: process.env.PATH,
    AGENT_GUARD_SECRET: secret,
    AGENT_GUARD_ALERT_WEBHOOK: url,
    AGENT_GUARD_PUBLIC_URL: `http://localhost:${port}`,
    PORT: String(port),
  };
  const run = (extra, ...args) =>
    spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...env, ...extra } });

  const links = run({}, file, '--links').stdout;
  const key = /^Mia \(decide\): http:\/\/localhost:\d+\/#([\w-]{43})$/m.exec(links)?.[1];
  assert.ok(key, links);
  assert.match(links, /^Lena \(own\): /m);
  assert.equal(run({}, file, '--links').stdout, links);
  assert.notEqual(run({ AGENT_GUARD_SECRET: newControlKey() }, file, '--links').stdout, links);

  const child = spawn(process.execPath, [CLI, file], { env });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', chunk => (out += chunk));
  child.stderr.on('data', chunk => (out += chunk));
  await until(() => got.length >= 3);
  assert.match(out, /Notifications: on, and the first message was accepted/);
  // Nothing that opens a door is in the log.
  for (const hidden of [key, secret, 'secret-part']) assert.ok(!out.includes(hidden));
  const texts = got.map(item => item.text).join('\n');
  assert.match(texts, /The control room of Shop has started/);
  assert.match(
    texts,
    /Waiting for a yes or no: Deployer wants to update the shop\..*In charge: Lena\.\nhttp:\/\/localhost/,
  );
  assert.match(texts, /Deployer tried to empty the shop and was stopped/);
  const state = await (await send(`http://127.0.0.1:${port}`, '/api/state', key)).json();
  assert.deepEqual([state.you, state.room.waiting.length], ['Mia', 1]);
  child.kill('SIGTERM');
  // Windows ends a process at once, without a chance to close.
  const [code] = await once(child, 'exit');
  if (process.platform !== 'win32') assert.equal(code, 0);

  for (const [extra, says] of [
    [{ AGENT_GUARD_SECRET: '' }, /--new-secret/],
    [{ AGENT_GUARD_ALERT_WEBHOOK: 'http://chat.example.com/secret-part' }, /WEBHOOK_URL/],
    [{ AGENT_GUARD_ALERT_LEVEL: 'loud' }, /AGENT_GUARD_ALERT_LEVEL/],
    [{ PORT: 'x' }, /PORT/],
  ]) {
    const { status, stderr } = run(extra, file);
    assert.equal(status, 2, stderr);
    assert.match(stderr, says);
    assert.ok(!stderr.includes('secret-part'));
  }
});
