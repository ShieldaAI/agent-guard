// The team file as text, and the CI check on it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ControlRoom, roomRoutes } from '../dist/control-entry.js';

const CLI = fileURLToPath(new URL('../dist/room-cli.js', import.meta.url));
const EXAMPLE = fileURLToPath(new URL('../../../examples/control-room/', import.meta.url));

const agent = (can, talksTo = {}) => ({ job: 'x', maxCalls: 9, hours: 1, can, talksTo });
/** The route of the article: Support reads tickets, and the bank key is four conversations away. */
const team = () => ({
  name: 'Shop',
  credentials: { bank: 'the bank key', database: 'the database password' },
  tools: {
    ticket_read: { does: 'read a ticket', effect: 'read' },
    customer_read: { does: 'look up a customer', effect: 'read', uses: ['database'] },
    invoice_read: { does: 'read invoices', effect: 'read' },
    payout_send: { does: 'pay money out', effect: 'pay', uses: ['bank'] },
  },
  agents: {
    support: agent({ ticket_read: ['t'] }, { planner: 'needs' }),
    planner: agent({}, { billing: 'money' }),
    billing: agent({ customer_read: ['c'] }, { bookkeeper: 'refunds' }),
    bookkeeper: agent({ invoice_read: ['i'] }, { payouts: 'what to pay' }),
    payouts: agent({ payout_send: ['bank:main'] }),
  },
});
const tools = (definition, reads = ['ticket_read']) =>
  Object.keys(definition.tools).map(name => ({
    name,
    description: 'x',
    inputSchema: { type: 'object' },
    parse: value => value,
    resolve: () => ({ resourceId: 'x', tenantId: 'default' }),
    execute: () => ({ value: 'done' }),
    ...(reads.includes(name) ? { readsUntrusted: true } : {}),
  }));
const text = (definition, reads, extra = {}) =>
  roomRoutes(new ControlRoom({ team: definition, tools: tools(definition, reads), ...extra }).snapshot());
const lines = (...given) =>
  text(...given)
    .split('\n')
    .filter(line => line && !line.startsWith('#'));

test('routes: every way from outside text to a key or an action, and what runs without a question', () => {
  assert.deepEqual(lines(team()), [
    'alone billing: customer_read on c',
    'alone bookkeeper: invoice_read on i',
    'alone payouts: payout_send on bank:main',
    'alone support: ticket_read on t',
    'guard payout_send: one yes covers one call',
    'outside support: ticket_read',
    'route support > planner > billing > bookkeeper > payouts: payout_send, key bank',
    'route support > planner > billing: customer_read, key database',
    'talk billing > bookkeeper',
    'talk bookkeeper > payouts',
    'talk planner > billing',
    'talk support > planner',
  ]);
});

test('routes: a person on the way ends a route, wherever they are asked', () => {
  const routes = definition => lines(definition).filter(line => line.startsWith('route') && line.includes('bank'));
  const read = team();
  read.agents.planner.talksTo.billing = { about: 'money', ask: true };
  const payment = team();
  payment.agents.payouts.can.payout_send = { on: ['bank:main'], ask: true };
  const outside = { ...team(), askAfterOutsideText: ['pay'] };
  for (const definition of [read, payment, outside]) assert.deepEqual(routes(definition), []);
  // Some places still open, or open for the first calls: the route is there.
  const some = team();
  some.agents.payouts.can.payout_send = { on: ['a', 'b'], ask: ['a'], askAfter: 3 };
  assert.equal(routes(some).length, 1);
  assert.ok(lines(some).includes('alone payouts: payout_send on b, asks after 3'));
  const most = team();
  most.agents.payouts.can.payout_send = { on: ['*'], ask: ['b', 'a'] };
  assert.ok(lines(most).includes('alone payouts: payout_send on *, not a, b'));
  // Nobody reads text from outside: there is nowhere for a route to start.
  assert.deepEqual(
    lines(team(), []).filter(line => /^(route|outside)/.test(line)),
    [],
  );
});

test('routes: what the guard itself asks about or refuses after outside text', () => {
  const bank = found => found.filter(line => line.startsWith('route') && line.includes('payout_send'));
  const given = (name, extra) =>
    new ControlRoom({
      team: team(),
      tools: tools(team()).map(tool => (tool.name === name ? { ...tool, ...extra } : tool)),
    }).snapshot();
  const of = snapshot => roomRoutes(snapshot).split('\n');
  for (const [untrustedContext, says] of [
    ['deny', 'refused'],
    ['require_approval', 'asks'],
  ]) {
    const found = of(given('payout_send', { untrustedContext }));
    assert.deepEqual(bank(found), []);
    assert.ok(found.includes(`guard payout_send: ${says} after outside text`));
    // Payouts reads nothing from outside itself, so on its own it still pays.
    assert.ok(found.includes('alone payouts: payout_send on bank:main'));
    // As the default it holds the messages too, and nothing gets past the first agent.
    const all = lines(team(), undefined, { guard: { untrustedContextDefault: untrustedContext } });
    assert.ok(all.includes(`guard message_agent: ${says} after outside text`));
    assert.deepEqual(
      all.filter(line => line.startsWith('route')),
      [],
    );
  }
  assert.ok(!of(given('payout_send', { controlPlane: true })).some(line => /^(route|alone) .*payout_send/.test(line)));
  // `read` in the team file, but every call sends something outside.
  const sends = { sendsExternal: true };
  assert.ok(of(given('invoice_read', sends)).some(line => /^route .*: invoice_read$/.test(line)));
  const asking = roomRoutes({ ...given('invoice_read', sends), askAfterOutsideText: ['send'] });
  assert.doesNotMatch(asking, /^route .*: invoice_read$/m);
  assert.match(asking, /^guard invoice_read: asks after outside text$/m);
});

test('routes: grants and protections that must not change unnoticed', () => {
  const base = text(team());
  const changed = change => {
    const other = team();
    const reads = change(other);
    assert.notEqual(text(other, reads), base);
  };
  changed(other => void (other.agents.payouts.sendsTo = ['ana@example.com']));
  changed(other => void (other.tools.payout_send.everyTime = false));
  // Also when no tool is marked, because a call may be marked when it is made.
  assert.notEqual(text(team(), []), text({ ...team(), askAfterOutsideText: ['pay'] }, []));
  // An agent that reads such text is asked from its first call.
  const both = { ...team(), askAfterOutsideText: ['pay'] };
  both.agents.support.can.payout_send = ['x'];
  assert.ok(!lines(both).some(line => line.startsWith('alone support: payout_send')));
  const rule = { says: 'Ask.', policy: () => 'require_approval' };
  assert.notEqual(text(team(), [], { rules: [rule] }), text(team(), [], { rules: [rule, rule] }));
  // Without conversations, this name is the team's own.
  const own = { name: 'x', tools: { read_messages: { does: 'read', effect: 'read' } } };
  own.agents = { a: { job: 'x', maxCalls: 1, hours: 1, can: { read_messages: ['*'] } } };
  assert.deepEqual(lines(own, ['read_messages']), ['alone a: read_messages on *', 'outside a: read_messages']);
});

test('routes: the order in the team file changes nothing, and a loop ends', () => {
  const one = team();
  one.agents.support.talksTo = { planner: 'x', billing: 'y', bookkeeper: 'z' };
  one.agents.billing.talksTo = { payouts: 'x', planner: 'y' };
  const two = structuredClone(one);
  two.agents = Object.fromEntries(
    Object.entries(two.agents)
      .reverse()
      .map(([name, role]) => [name, { ...role, talksTo: Object.fromEntries(Object.entries(role.talksTo).reverse()) }]),
  );
  two.tools = Object.fromEntries(Object.entries(two.tools).reverse());
  assert.equal(text(one), text(two));
});

test('routes: a name cannot pass for another line', () => {
  const odd = team();
  odd.agents['a > b\nroute x'] = agent({ payout_send: ['x, not y', '\u202e', '\u{e0041}', '#', 'x\u3164'] });
  const rules = [{ says: 'No\nalone x', policy: () => ({ effect: 'allow' }) }];
  const found = lines(odd, undefined, { rules });
  assert.ok(
    found.includes(
      String.raw`alone "a > b\nroute x": payout_send on "#", "\u202e", "\udb40\udc41", "x, not y", "x\u3164"`,
    ),
    found.join('\n'),
  );
  assert.ok(found.includes(String.raw`rule "No\nalone x"`));
  assert.ok(!found.some(line => /^(alone x|route x)/.test(line)));
});

test('agent-guard-room: saves the routes, and the check fails on a new one', () => {
  const folder = mkdtempSync(join(tmpdir(), 'routes-'));
  const saved = join(folder, 'agent-routes.txt');
  const file = join(folder, 'room.mjs');
  /** As in a CI job: no environment, a secret that is missing, and a connection that stays open. */
  const write = (definition, reads = ['ticket_read']) =>
    writeFileSync(
      file,
      `console.log('starting');
setInterval(() => {}, 1000);
export default {
  team: ${JSON.stringify(definition)},
  credentials: { bank: process.env.NOT_THERE },
  tools: ${JSON.stringify(tools(definition, reads))}.map(tool => ({
    ...tool, parse: v => v, resolve: () => ({ resourceId: 'x', tenantId: 'default' }), execute: () => ({ value: 1 }),
  })),
  people: { Mia: 'decide' },
  onStart() { throw new Error('started'); },
};`,
    );
  const run = (...args) => {
    const env = { PATH: process.env.PATH };
    return spawnSync(process.execPath, [CLI, file, ...args], { encoding: 'utf8', env, timeout: 20_000 });
  };
  const check = () => run('--check-routes', saved);

  const safe = { ...team(), askAfterOutsideText: ['pay'] };
  write(safe);
  const missing = check();
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--save-routes/);
  assert.equal(run('--save-routes', saved).status, 0);
  assert.equal(readFileSync(saved, 'utf8'), text(safe));
  assert.equal(check().status, 0);
  // Git on Windows may change the line ends.
  writeFileSync(saved, text(safe).replaceAll('\n', '\r\n'));
  assert.equal(check().status, 0);

  write(team());
  const added = check();
  assert.equal(added.status, 1, added.stderr);
  assert.match(added.stdout, /NEW ROUTE: .*\n {2}\+ route support > planner > .* > payouts: payout_send, key bank\n/);

  // A route must not disappear quietly because the mark on the reading tool did.
  write(safe, []);
  const unmarked = check();
  assert.equal(unmarked.status, 1);
  assert.match(unmarked.stdout, /GONE: no longer marked .*\n {2}- outside support: ticket_read\n/);

  // The saved file has a merge conflict, is empty, or is another file.
  write(safe);
  writeFileSync(saved, `${text(safe)}<<<<<<< HEAD\n`);
  assert.equal(check().status, 1);
  for (const other of ['', '{}\n']) {
    writeFileSync(saved, other);
    assert.equal(check().status, 2);
  }
  // Only its own file is ever replaced.
  assert.equal(run('--save-routes', saved).status, 2);
  assert.equal(readFileSync(saved, 'utf8'), '{}\n');
  // Nothing of a longer file stays behind.
  writeFileSync(saved, `${text(safe)}${'route old > line: tool\n'.repeat(50)}`);
  assert.equal(run('--save-routes', saved).status, 0);
  assert.equal(readFileSync(saved, 'utf8'), text(safe));
  writeFileSync(saved, '{}\n');
  for (const args of [
    ['--save-routes', saved, '--check-routes', saved],
    ['--save-routes', ''],
    ['--check-routes', saved, '--links'],
  ])
    assert.equal(run(...args).status, 2);
  assert.equal(readFileSync(saved, 'utf8'), '{}\n');
});

test('agent-guard-room: a check that could not run is never a pass', () => {
  const folder = mkdtempSync(join(tmpdir(), 'routes-'));
  const saved = join(folder, 'agent-routes.txt');
  writeFileSync(saved, text(team()));
  const run = (code, ...args) => {
    const file = join(folder, 'room.mjs');
    writeFileSync(file, code);
    return spawnSync(process.execPath, [CLI, file, ...args], { encoding: 'utf8', timeout: 20_000 });
  };
  const never = run('await new Promise(() => {}); export default {};', '--check-routes', saved);
  assert.deepEqual([never.status, /never finished loading/.test(never.stderr)], [2, true]);
  for (const code of ['throw new Error("x")', 'export default {', 'export default {}', 'export const a = 1'])
    assert.equal(run(code, '--check-routes', saved).status, 2, code);
  for (const args of [['--check-route', saved], ['--check-routes']]) assert.equal(run('', ...args).status, 2);
  const nowhere = join(folder, 'missing', 'x.txt');
  assert.equal(run(`export default ${'{}'}`, '--save-routes', nowhere).status, 2);
  const itself = run('export default {}', '--save-routes', join(folder, 'room.mjs'));
  assert.equal(itself.status, 2);
  assert.equal(readFileSync(join(folder, 'room.mjs'), 'utf8'), 'export default {}');
});

test('the example room and its routes file match', () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [CLI, 'room.mjs', '--check-routes', 'agent-routes.txt'],
    { cwd: EXAMPLE, encoding: 'utf8' },
  );
  assert.equal(status, 0, stdout + stderr);
});
