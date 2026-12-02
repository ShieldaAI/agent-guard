// 1.9.0: reports for GitLab and Backstage, and --repos for many repositories at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { formatBackstage, ownerRef, isEntityRef, runCli, scan } from '@shieldaai/agent-guard-check';

const RISKY = JSON.stringify({ permissions: { allow: ['Bash(*)', 'WebFetch'], defaultMode: 'bypassPermissions' } });
const GITHUB_MCP = JSON.stringify({
  mcpServers: { gh: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } },
});

function write(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}
function git(dir, ...args) {
  const result = spawnSync(
    'git',
    ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
}
function repo(t, files, name) {
  const parent = mkdtempSync(join(tmpdir(), 'agc-int-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, name ?? 'service');
  mkdirSync(dir);
  write(dir, files);
  return dir;
}
async function run(args, cwd) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, { stdout: text => (stdout += text), stderr: text => (stderr += text), cwd, env: {} });
  return { code, stdout, stderr };
}

test('gitlab: a Code Quality report with every finding, GitLab severities and stable fingerprints', async t => {
  const dir = repo(t, { '.claude/settings.json': RISKY });
  const first = await run(['.', '--format', 'gitlab', '--fail-on', 'none'], dir);
  assert.equal(first.code, 0);
  const issues = JSON.parse(first.stdout);
  assert.ok(Array.isArray(issues) && issues.length >= 3);
  const bypass = issues.find(issue => issue.check_name === 'AGC-PERM-001');
  assert.equal(bypass.severity, 'blocker', 'critical maps to blocker');
  assert.equal(bypass.type, 'issue');
  assert.deepEqual(bypass.categories, ['Security']);
  assert.equal(bypass.location.path, '.claude/settings.json');
  assert.ok(bypass.location.lines.begin >= 1);
  assert.match(bypass.fingerprint, /^[0-9a-f]{32}$/);
  assert.match(bypass.description, /^AGC-PERM-001 Agent runs every tool without asking: .* Fix: /);
  for (const issue of issues) assert.ok(['info', 'minor', 'major', 'critical', 'blocker'].includes(issue.severity));
  const again = JSON.parse((await run(['.', '--format', 'gitlab', '--fail-on', 'none'], dir)).stdout);
  assert.deepEqual(
    again.map(issue => issue.fingerprint),
    issues.map(issue => issue.fingerprint),
  );
});

test('gitlab: with --base the report still lists every finding, while the exit code counts only new ones', async t => {
  const dir = repo(t, { '.claude/settings.json': RISKY });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  const result = await run(['.', '--format', 'gitlab', '--base', 'main'], dir);
  assert.equal(result.code, 0, 'nothing new at or above high');
  assert.ok(JSON.parse(result.stdout).length >= 3, 'GitLab diffs the full reports itself');
});

test('gitlab-sast: a security report in schema 15.2.5 with stable UUIDs', async t => {
  const dir = repo(t, { '.claude/settings.json': RISKY });
  const report = JSON.parse((await run(['.', '--format', 'gitlab-sast', '--fail-on', 'none'], dir)).stdout);
  assert.equal(report.version, '15.2.5');
  assert.equal(report.scan.type, 'sast');
  assert.equal(report.scan.status, 'success');
  assert.match(report.scan.start_time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  for (const part of ['analyzer', 'scanner'])
    for (const key of ['id', 'name', 'version', 'vendor']) assert.ok(report.scan[part][key], `${part}.${key}`);
  const vuln = report.vulnerabilities.find(item => item.identifiers[0].value === 'AGC-PERM-001');
  assert.equal(vuln.severity, 'Critical');
  assert.match(vuln.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(vuln.location.file, '.claude/settings.json');
  assert.ok(vuln.solution);
  assert.match(vuln.identifiers[0].url, /rules\.md#agc-perm-001$/);
  const again = JSON.parse((await run(['.', '--format', 'gitlab-sast', '--fail-on', 'none'], dir)).stdout);
  assert.deepEqual(
    again.vulnerabilities.map(item => item.id),
    report.vulnerabilities.map(item => item.id),
  );
});

// Backstage's own rules (catalog-model FieldFormatEntityPolicy); the output was also checked
// with @backstage/catalog-model's validators when this format was written.
const NAME = /^[a-z0-9A-Z]([a-z0-9A-Z._-]{0,61}[a-z0-9A-Z])?$/;
const TAG = /^[a-z0-9:+#]+(-[a-z0-9:+#]+)*$/;

test('backstage: one valid Resource per agent, owned and linked to its component', async t => {
  const dir = repo(
    t,
    {
      '.claude/settings.json': JSON.stringify({ permissions: { allow: ['mcp__gh'] } }),
      '.mcp.json': GITHUB_MCP,
      '.github/workflows/ai.yml':
        'on: [issue_comment]\njobs:\n  triage.now:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: anthropics/claude-code-action@v1\n',
      '.agc-reviews.yaml':
        "reviews:\n  - agent: .claude/settings.json\n    owner: '@acme/Platform-Team'\n    review_by: 2099-01-01\n    capabilities: [privateData, untrustedInput, write, egress, exec, selfModify]\n",
    },
    'Billing_API',
  );
  const result = await run(
    ['.', '--format', 'backstage', '--fail-on', 'none', '--catalog-owner', 'group:default/sre'],
    dir,
  );
  assert.equal(result.code, 0, result.stderr);
  const entities = parseAllDocuments(result.stdout).map(doc => doc.toJS());
  assert.equal(entities.length, 2);
  for (const entity of entities) {
    assert.equal(entity.apiVersion, 'backstage.io/v1alpha1');
    assert.equal(entity.kind, 'Resource');
    assert.equal(entity.spec.type, 'ai-agent');
    assert.match(entity.metadata.name, NAME);
    assert.ok(entity.metadata.name.length <= 63);
    for (const tag of entity.metadata.tags) assert.match(tag, TAG);
    assert.deepEqual(entity.spec.dependencyOf, ['component:default/billing_api']);
    for (const key of Object.keys(entity.metadata.annotations))
      assert.match(key, /^agent-guard\.shielda\.ai\/[a-z-]+$/);
  }
  const claude = entities.find(
    entity => entity.metadata.annotations['agent-guard.shielda.ai/agent-id'] === 'claude-code:.',
  );
  assert.equal(claude.spec.owner, 'group:default/platform-team', 'a GitHub team in the review record');
  assert.equal(claude.metadata.annotations['agent-guard.shielda.ai/review-by'], '2099-01-01');
  assert.ok(claude.metadata.tags.includes('no-approval-sends-data-out'));
  assert.match(claude.metadata.description, /sends data out: yes, no approval/);
  const workflow = entities.find(entity => entity !== claude);
  assert.equal(workflow.spec.owner, 'group:default/sre', 'no review record: the --catalog-owner');
  assert.deepEqual(JSON.parse(workflow.metadata.annotations['agent-guard.shielda.ai/findings']).critical >= 0, true);
});

test('backstage: a long agent name becomes an entity name in linear time', async t => {
  // formatBackstage is public API: a caller can pass any name. 60,000 `_-` between two letters
  // made `[^a-z0-9]+$` retry from every position of the run (CodeQL js/polynomial-redos), about 5 s;
  // the loop that trims the ends takes milliseconds.
  const dir = repo(t, { '.claude/settings.json': RISKY });
  const result = scan({ root: dir });
  assert.equal(result.agents.length, 1);
  const name = `t${'_-'.repeat(30_000)}t`;
  const started = Date.now();
  const output = formatBackstage({ ...result, agents: [{ ...result.agents[0], name }] });
  const took = Date.now() - started;
  assert.ok(took < 1_000, `took ${took} ms`);
  const [entity] = parseAllDocuments(output).map(doc => doc.toJS());
  assert.match(entity.metadata.name, NAME);
  assert.ok(entity.metadata.name.length <= 63);
});

test('backstage: options are checked, and owners only become refs when Backstage can use them', async t => {
  const dir = repo(t, { '.claude/settings.json': RISKY });
  assert.match((await run(['.', '--catalog-owner', 'group:default/x'], dir)).stderr, /goes with --format backstage/);
  const bad = await run(['.', '--format', 'backstage', '--catalog-component', 'not a ref!'], dir);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Backstage entity reference/);
  const named = await run(
    ['.', '--format', 'backstage', '--catalog-component', 'component:payments/api', '--fail-on', 'none'],
    dir,
  );
  assert.deepEqual(parseAllDocuments(named.stdout)[0].toJS().spec.dependencyOf, ['component:payments/api']);
  assert.equal(parseAllDocuments(named.stdout)[0].toJS().spec.owner, 'unknown');
  assert.equal(ownerRef('@octocat'), 'user:default/octocat');
  assert.equal(ownerRef('@acme/sec-team'), 'group:default/sec-team');
  assert.equal(ownerRef('group:default/x'), 'group:default/x');
  assert.equal(ownerRef('Alice Smith <alice@example.com>'), undefined);
  assert.equal(isEntityRef('a'.repeat(64)), false);
});

function org(t) {
  const parent = mkdtempSync(join(tmpdir(), 'agc-org-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const make = (name, files) => {
    const dir = join(parent, name);
    mkdirSync(dir);
    git(dir, 'init', '-q');
    write(dir, files);
    return dir;
  };
  make('api', { '.claude/settings.json': RISKY });
  make('web', {
    '.mcp.json': GITHUB_MCP,
    '.claude/settings.json': JSON.stringify({ permissions: { allow: ['mcp__gh'] } }),
  });
  make('docs', {});
  // Its own .agc.yaml: nothing below critical fails a scan of it, here as alone.
  make('lenient', {
    '.claude/settings.json': JSON.stringify({ permissions: { allow: ['WebFetch'] } }),
    '.agc.yaml': 'fail_on: critical\n',
  });
  mkdirSync(join(parent, 'not-a-repo'));
  write(join(parent, 'not-a-repo'), { '.claude/settings.json': RISKY });
  return parent;
}

test('--repos: one table for every checkout, with the most common rules', async t => {
  const parent = org(t);
  const result = await run(['--repos', parent], tmpdir());
  assert.equal(result.code, 1, 'api has critical findings');
  assert.match(result.stdout, /: 4 repositories, 3 with agents, 3 agent\(s\)/);
  assert.match(result.stdout, /^api +1 +1 /m);
  assert.doesNotMatch(result.stdout, /not-a-repo/, 'a folder without .git is not a checkout');
  assert.doesNotMatch(result.stdout, /^docs /m, 'repositories without agents are counted, not listed');
  assert.match(result.stdout, /Most common:\n {2}AGC-/);
});

test('--repos: JSON, inventory and Markdown', async t => {
  const parent = org(t);
  const json = JSON.parse((await run(['--repos', parent, '--format', 'json'], tmpdir())).stdout);
  assert.equal(json.kind, 'agent-guard-check-repos');
  assert.deepEqual(
    json.repositories.map(repo => repo.name),
    ['api', 'docs', 'lenient', 'web'],
  );
  assert.equal(json.summary.withAgents, 3);
  assert.ok(json.rules[0].repositories >= json.rules.at(-1).repositories);
  const api = json.repositories.find(repo => repo.name === 'api');
  assert.ok(
    api.findings.some(finding => finding.ruleId === 'AGC-PERM-001' && finding.file === '.claude/settings.json'),
  );
  const inventory = JSON.parse((await run(['--repos', parent, '--format', 'inventory'], tmpdir())).stdout);
  assert.equal(inventory.kind, 'agent-guard-check-inventory-set');
  assert.equal(inventory.repositories.find(repo => repo.name === 'web').inventory.kind, 'agent-guard-check-inventory');
  const markdown = (await run(['--repos', parent, '--format', 'markdown'], tmpdir())).stdout;
  assert.match(markdown, /^## Agent permissions across 4 repositories/);
  assert.match(markdown, /\| api \| 1 \| 1 \|/);
});

test('--repos: each repository keeps its own fail_on unless --fail-on is given', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'agc-org-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, 'lenient');
  mkdirSync(dir);
  git(dir, 'init', '-q');
  write(dir, {
    '.claude/settings.json': JSON.stringify({ permissions: { allow: ['Bash(*)'] } }),
    '.agc.yaml': 'fail_on: none\n',
  });
  assert.equal((await run(['--repos', parent], tmpdir())).code, 0);
  assert.equal((await run(['--repos', parent, '--fail-on', 'low'], tmpdir())).code, 1);
});

test('--repos: refuses options that belong to one repository, and links are not followed', async t => {
  const parent = org(t);
  for (const args of [
    ['--repos', parent, '--base', 'main'],
    ['--repos', parent, '--fix'],
    ['--repos', parent, '--include-user'],
    ['--repos', parent, '--format', 'sarif'],
    ['--repos', parent, 'somewhere'],
  ]) {
    const result = await run(args, tmpdir());
    assert.equal(result.code, 2, args.join(' '));
  }
  const missing = await run(['--repos', join(parent, 'nope')], tmpdir());
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /is not a folder/);
  const outside = mkdtempSync(join(tmpdir(), 'agc-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  git(outside, 'init', '-q');
  write(outside, { '.claude/settings.json': RISKY });
  symlinkSync(outside, join(parent, 'linked'), 'junction'); // 'junction' needs no privilege on Windows
  const json = JSON.parse((await run(['--repos', parent, '--format', 'json'], tmpdir())).stdout);
  assert.ok(!json.repositories.some(repo => repo.name === 'linked'));
  const empty = mkdtempSync(join(tmpdir(), 'agc-empty-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const none = await run(['--repos', empty], tmpdir());
  assert.equal(none.code, 0);
  assert.match(none.stderr, /no git checkouts found/);
});

// Found by the 1.9.0 reviews.

test('backstage: names and owners Backstage would reject are never written', async t => {
  for (const ref of ['group:default/team-', 'group:default/a.', 'x/-y']) assert.equal(isEntityRef(ref), false, ref);
  assert.equal(ownerRef('@acme/team_'), undefined);
  const dir = repo(t, { '.claude/settings.json': RISKY });
  const owned = await run(
    ['.', '--format', 'backstage', '--fail-on', 'none', '--catalog-owner', '@acme/payments'],
    dir,
  );
  const [entity] = parseAllDocuments(owned.stdout).map(doc => doc.toJS());
  assert.equal(entity.spec.owner, 'group:default/payments', 'a GitHub team, as in review records');
  // The wildcard allow is a finding about the settings file that defines this agent: counted.
  const counts = JSON.parse(entity.metadata.annotations['agent-guard.shielda.ai/findings']);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const all = JSON.parse((await run(['.', '--format', 'json', '--fail-on', 'none'], dir)).stdout).findings;
  assert.equal(total, all.filter(f => f.location.file === '.claude/settings.json').length);
});

test('gitlab: Markdown from repository files stays text', async t => {
  const dir = repo(t, {
    '.claude/settings.json': JSON.stringify({
      permissions: { allow: ['Bash(curl [x](https://evil.example) ![](https://evil.example/p.png) :*)'] },
    }),
  });
  // GitLab references in SAST text stay text too.
  const { escapeGitlab } = await import('../dist/integrations.js');
  // Each reference is broken by a backslash or a word joiner (from escapeMd).
  const joiner = String.fromCharCode(0x2060);
  const escaped = escapeGitlab('ping @evil and #12, !3, &4, $5, %6, ~bug');
  assert.doesNotMatch(escaped, new RegExp(`(^|[^\\\\${joiner}])[@#!&$%~](?=\\w)`), escaped);
  assert.match(escaped, /ping /);
  for (const format of ['gitlab', 'gitlab-sast']) {
    const text = (await run(['.', '--format', format, '--fail-on', 'none'], dir)).stdout;
    assert.doesNotMatch(text, /[^\\]\[x\]\(https:\/\/evil/, format);
    assert.doesNotMatch(text, /[^\\]!\[\]\(/, format);
  }
});

test('--repos: an unreadable .agc.yaml stops the run, as it stops a scan of that repository', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'agc-org-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, 'broken');
  mkdirSync(dir);
  git(dir, 'init', '-q');
  write(dir, {
    '.claude/settings.json': JSON.stringify({ permissions: { allow: ['Read'] } }),
    '.agc.yaml': 'fail_on: bogus\n',
  });
  assert.equal((await run(['.'], dir)).code, 2, 'alone');
  const result = await run(['--repos', parent], tmpdir());
  assert.equal(result.code, 2);
  assert.match(result.stderr, /\.agc\.yaml could not be read in broken/);
  assert.match(result.stdout, /Could not read broken\/\.agc\.yaml/);
  const markdown = await run(['--repos', parent, '--format', 'markdown'], tmpdir());
  assert.match(markdown.stdout, /- Could not read broken\/\.agc\.yaml/, 'the Markdown report shows it too');
});
