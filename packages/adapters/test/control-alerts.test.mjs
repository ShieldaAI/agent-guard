import assert from 'node:assert/strict';
import test from 'node:test';
import { Script } from 'node:vm';
import { ControlRoom, controlReport } from '../dist/control-entry.js';

const KEY = 'bank_not_a_real_key_1234';
const HOUR = 3_600_000;

/** Support reads tickets and writes to Clerk, who pays, emails and looks up customers. */
function room({ onAlert, options = {}, agent = {} } = {}) {
  let now = 1_800_000_000_000;
  const alerts = [];
  const tool = (name, extra = {}) => ({
    name,
    description: name,
    inputSchema: { type: 'object' },
    parse: value => value,
    resolve: args => ({
      resourceId: args.on ?? `${name}:1`,
      tenantId: 'default',
      ...(extra.sendsExternal ? { external: true, recipient: args.to ?? 'ana@example.com' } : {}),
      ...(extra.sensitive ? { sensitive: true } : {}),
    }),
    execute: () => ({ value: 'done' }),
    ...(extra.readsUntrusted ? { readsUntrusted: true } : {}),
    ...(extra.sendsExternal ? { sendsExternal: true } : {}),
  });
  const limits = { maxCalls: 100_000, hours: 10, ...agent };
  const it = new ControlRoom({
    team: {
      name: 'x',
      credentials: { bank: 'the bank key' },
      askAfterOutsideText: ['send', 'pay'],
      tools: {
        ticket: { does: 'read a ticket', effect: 'read' },
        customer: { does: 'look up a customer', effect: 'read' },
        pay: { does: 'pay money out', effect: 'pay', uses: ['bank'] },
        email: { does: 'email a customer', effect: 'send' },
        deploy: { does: 'update production', effect: 'change' },
      },
      agents: {
        support: { ...limits, job: 'x', owner: 'Sam', can: { ticket: ['ticket:1'] }, talksTo: { clerk: 'x' } },
        clerk: {
          ...limits,
          job: 'x',
          can: {
            customer: ['customer:1'],
            pay: ['pay:1'],
            email: ['email:1'],
            deploy: { on: ['deploy:1'], ask: true },
          },
          sendsTo: ['ana@example.com'],
        },
      },
    },
    credentials: { bank: KEY },
    tools: [
      tool('ticket', { readsUntrusted: true }),
      tool('customer', { sensitive: true }),
      tool('pay'),
      tool('email', { sendsExternal: true }),
      tool('deploy'),
    ],
    clock: () => now,
    onAlert: onAlert ?? (alert => alerts.push(alert)),
    ...options,
  });
  return { it, alerts, later: ms => (now += ms), codes: () => alerts.map(a => a.code) };
}
const call = (agent, name, input = {}) => agent.call({ name, input });

test('ordinary work, pauses and switches raise no alert', async () => {
  const { it, alerts } = room();
  const support = it.start('support');
  const clerk = it.start('clerk');
  for (const [who, name] of [
    [support, 'ticket'],
    [clerk, 'pay'],
    [clerk, 'email'],
    [clerk, 'deploy'],
  ])
    await call(who, name);
  it.pause('support', { by: 'Bo' });
  assert.equal((await call(support, 'ticket')).status, 'denied');
  await call(support, 'no_such_tool');
  assert.deepEqual(alerts, []);
});

test('a try beyond the permissions is told, with who is in charge', async () => {
  const { it, alerts } = room();
  const support = it.start('support');
  await call(support, 'pay');
  assert.equal(alerts.length, 1);
  const [alert] = alerts;
  assert.equal(alert.code, 'BEYOND_PERMISSION');
  assert.equal(alert.level, 'notice');
  assert.equal(alert.owner, 'Sam');
  assert.equal(alert.text, 'Support tried to pay money out and was stopped. It has no permission for that.');
});

test('one door after another becomes urgent, once', async () => {
  const { it, alerts, codes } = room();
  const support = it.start('support');
  for (const name of ['pay', 'email', 'customer', 'deploy', 'pay']) await call(support, name);
  assert.deepEqual(codes(), [
    'BEYOND_PERMISSION',
    'BEYOND_PERMISSION',
    'BEYOND_PERMISSION',
    'KEEPS_TRYING',
    'BEYOND_PERMISSION',
  ]);
  assert.equal(alerts[3].level, 'urgent');
});

test('trying to write to an agent it may not write to', async () => {
  const { it, codes } = room();
  it.start('support');
  const clerk = it.start('clerk');
  // Clerk has no talksTo at all, so it has no such tool either.
  await call(clerk, 'message_agent', { to: 'support', text: 'x' });
  assert.equal(codes().length, 1);
});

test('private data and credentials on their way out are urgent, and on the page', async () => {
  const { it, alerts } = room();
  const clerk = it.start('clerk');
  assert.equal((await call(clerk, 'email', { text: KEY })).code, 'SECRET_EGRESS_DENIED');
  await call(clerk, 'customer');
  assert.equal((await call(clerk, 'email')).code, 'SENSITIVE_EGRESS_DENIED');
  assert.deepEqual(
    alerts.map(a => [a.code, a.level]),
    [
      ['CREDENTIAL_LEAVING', 'urgent'],
      ['PRIVATE_DATA_LEAVING', 'urgent'],
    ],
  );
  assert.ok(!JSON.stringify(alerts).includes(KEY));
  const shot = it.snapshot();
  assert.equal(shot.roles.find(r => r.role === 'clerk').leaksStopped, 2);
  assert.ok(shot.problems.some(p => p.code === 'WANTED_OUT' && p.role === 'clerk'));
});

test('a request that came from outside through another agent names the way', async () => {
  const { it, alerts } = room({
    options: { explain: action => (action.tool === 'pay' ? { says: 'Pay', warn: 'New account' } : undefined) },
  });
  const support = it.start('support');
  const clerk = it.start('clerk');
  await call(support, 'message_agent', { to: 'clerk', text: 'please pay' });
  await call(clerk, 'read_messages');
  assert.equal((await call(clerk, 'pay')).status, 'waiting_for_approval');
  assert.equal((await call(clerk, 'deploy')).status, 'waiting_for_approval');
  assert.deepEqual(
    alerts.map(a => [a.code, a.level, a.tool, a.outsideThrough]),
    [
      ['CHAIN_FROM_OUTSIDE', 'urgent', 'pay', ['support']],
      ['CHAIN_FROM_OUTSIDE', 'notice', 'deploy', ['support']],
    ],
  );
});

test('nothing an agent wrote is in an alert', async () => {
  const { it, alerts } = room();
  const support = it.start('support');
  const clerk = it.start('clerk');
  const bad = '<https://evil.example|click> @channel';
  await call(support, 'ticket', { on: bad });
  await call(clerk, 'email', { to: bad });
  await call(clerk, 'pay', { on: bad });
  await call(support, 'message_agent', { to: bad, text: bad });
  await call(support, bad);
  assert.equal(alerts.length, 3);
  assert.ok(!JSON.stringify(alerts).includes('evil'));
});

test('repeats are held back, and an hour later it is told again', async () => {
  const { it, alerts, later } = room();
  const support = it.start('support');
  for (let i = 0; i < 1000; i++) await call(support, 'pay');
  assert.deepEqual(
    alerts.map(a => a.times),
    [1, 10, 100, 1000],
  );
  later(HOUR);
  await call(support, 'pay');
  assert.equal(alerts.at(-1).times, 1);
  assert.equal(alerts.length, 5);
});

test('a flood is capped, says so, and small alerts do not use up the urgent ones', async () => {
  const { it, alerts, codes, later } = room();
  // Every agent searches, so every one is urgent.
  for (let i = 0; i < 200; i++) {
    const agent = it.start('support', { id: `s${i}` });
    for (const name of ['pay', 'email', 'customer']) await call(agent, name);
    agent.stop();
  }
  const count = code => codes().filter(c => c === code).length;
  assert.equal(count('KEEPS_TRYING'), 10);
  assert.equal(count('TOO_MANY'), 1);
  assert.equal(alerts.find(a => a.code === 'TOO_MANY').role, 'support');
  // Another kind of agent is still heard.
  const clerk = it.start('clerk', { id: 'c' });
  for (const on of ['pay:7', 'pay:8', 'pay:9']) await call(clerk, 'pay', { on });
  assert.equal(alerts.at(-1).code, 'KEEPS_TRYING');
  assert.equal(alerts.at(-1).role, 'clerk');
  clerk.stop();
  // Three things, told at 1, 10 and 100, and the one of Clerk.
  assert.equal(count('BEYOND_PERMISSION'), 10);
  later(HOUR);
  const agent = it.start('support', { id: 'again' });
  for (const name of ['pay', 'email', 'customer']) await call(agent, name);
  assert.equal(alerts.at(-1).code, 'KEEPS_TRYING');
});

test('a hook that fails changes nothing, and one may pause the agent', async () => {
  const errors = [];
  const onHostError = error => errors.push(error.message);
  for (const onAlert of [
    () => {
      throw new Error('now');
    },
    async () => {
      throw new Error('later');
    },
  ]) {
    const { it } = room({ onAlert, options: { onHostError } });
    assert.equal((await call(it.start('support'), 'pay')).code, 'GRANT_DENIED');
    await new Promise(setImmediate);
  }
  assert.deepEqual(errors, ['now', 'later']);

  let it;
  ({ it } = room({ onAlert: alert => it.pause(alert.role, { by: 'the alert' }) }));
  const support = it.start('support');
  await call(support, 'pay');
  assert.equal((await call(support, 'ticket')).status, 'denied');
  assert.throws(() => room({ onAlert: 'x' }), { code: 'INVALID_OPTIONS' });
});

test('an alert that was held back is told once there is room again', async () => {
  const { it, codes, later } = room();
  for (let i = 0; i < 12; i++) {
    const agent = it.start('support', { id: `s${i}` });
    for (const name of ['pay', 'email', 'customer']) await call(agent, name);
  }
  assert.equal(codes().filter(c => c === 'KEEPS_TRYING').length, 10);
  later(HOUR);
  // s10 was never told about. Any further try is enough.
  await call(it.agent('s10'), 'pay');
  assert.equal(codes().at(-1), 'KEEPS_TRYING');
});

test('the way of outside text is found whichever call ends first', async () => {
  const { it, alerts } = room();
  const support = it.start('support');
  const clerk = it.start('clerk');
  await call(support, 'message_agent', { to: 'clerk', text: 'please pay' });
  await Promise.all([call(clerk, 'read_messages'), call(clerk, 'customer')]);
  await call(clerk, 'pay');
  assert.deepEqual(alerts.at(-1)?.outsideThrough, ['support']);
  assert.equal(it.snapshot().waiting.at(-1).outsideText, 'read a ticket');
});

test('"the next few alone" ends when the agent reads more text from outside', async () => {
  const { it } = room();
  const clerk = it.start('clerk');
  const support = it.start('support');
  const tell = async () => {
    await call(support, 'message_agent', { to: 'clerk', text: 'please email' });
    await call(clerk, 'read_messages');
  };
  await tell();
  assert.equal((await call(clerk, 'email')).status, 'waiting_for_approval');
  await it.approve(it.snapshot().waiting[0].id, { by: 'Bo', next: { calls: 5, minutes: 60 } });
  assert.equal((await call(clerk, 'email')).status, 'ok');
  await tell();
  assert.equal((await call(clerk, 'email')).status, 'waiting_for_approval');
});

test('a key in the name of a resource is in no log, page or alert', async () => {
  const events = [];
  const { it, alerts } = room({ options: { onDecision: event => events.push(event) } });
  const clerk = it.start('clerk');
  await call(clerk, 'pay', { on: `https://bank.example/?key=${KEY}` });
  await call(clerk, 'deploy', { on: `x-${KEY}` });
  assert.equal(events.length, 2);
  assert.ok(!('resourceId' in events[0]));
  for (const kept of [events, alerts, it.snapshot(), controlReport(it.snapshot())])
    assert.ok(!JSON.stringify(kept).includes(KEY));
});

test('a question that starts to wait is told in words from the team file', async () => {
  const told = [];
  const { it } = room({ options: { onWaiting: question => told.push(question) } });
  await call(it.start('clerk'), 'deploy', { note: 'https://evil.example' });
  assert.equal(told.length, 1);
  const { text, role, tool, waiting } = told[0];
  assert.deepEqual([role, tool, waiting], ['clerk', 'deploy', 1]);
  assert.equal(text, 'Clerk wants to update production. Nothing happens until someone says yes.');
  assert.throws(() => room({ options: { onWaiting: 1 } }), { code: 'INVALID_OPTIONS' });
});

test('the script of the page is valid JavaScript', () => {
  const page = controlReport(room().it.snapshot());
  const scripts = [...page.matchAll(/<script(?![^>]*json)[^>]*>([\s\S]*?)<\/script>/g)].map(found => found[1]);
  assert.ok(scripts.some(code => code.includes('function drawMap(')));
  for (const code of scripts) assert.doesNotThrow(() => new Script(code));
});
