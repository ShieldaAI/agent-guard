// 1.8.0 usability fixes: the pull-request headline, a missing base ref, an empty repository,
// AGC-PERM-007, the via list, fixes for compact settings files, and the short --help.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '@shieldaai/agent-guard-check';
import { findingsFor, mcp, scanFiles, settings } from './helpers.mjs';

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'agc-ux-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

async function run(args, cwd) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    stdout: text => (stdout += text),
    stderr: text => (stderr += text),
    cwd,
    env: {},
  });
  return { code, stdout, stderr };
}

function git(dir, ...args) {
  const result = spawnSync(
    'git',
    ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const github = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github@2025.4.8'] };
// One line, as editors and scripts often write it.
const compact = value => `${JSON.stringify(value)}\n`;

test('--base: a new finding with no capability widened is the headline, not "no authority gained"', async t => {
  const dir = repo({
    '.claude/settings.json': compact({ permissions: { allow: ['Bash(*)', 'mcp__github', 'mcp__github__*'] } }),
    '.mcp.json': mcp({ github }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'trunk');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  writeFileSync(
    join(dir, '.claude/settings.json'),
    compact({
      permissions: { allow: ['Bash(*)', 'mcp__github', 'mcp__github__*'], defaultMode: 'bypassPermissions' },
    }),
  );
  const result = await run(['.', '--base', 'trunk'], dir);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /This change adds 1 finding\(s\): 1 critical\./);
  assert.match(result.stdout, /No capability widened/);
  assert.doesNotMatch(result.stdout, /No agent gained authority/);
  // The trifecta and coverage findings did not change; only the grant they quote did.
  assert.doesNotMatch(result.stdout, /Resolved by this change/);
  const body = JSON.parse((await run(['.', '--base', 'trunk', '--format', 'json'], dir)).stdout);
  const added = body.findings.filter(finding => body.diff.added.includes(finding.fingerprint));
  assert.deepEqual(
    added.map(finding => finding.ruleId),
    ['AGC-PERM-001'],
  );
  const markdown = (await run(['.', '--base', 'trunk', '--format', 'markdown'], dir)).stdout;
  assert.match(
    markdown,
    /^### Agent Guard Check: This change adds 1 finding\(s\): 1 critical; no capability widened$/m,
  );
});

test('--base: agent-wide findings keep their fingerprint when the quoted grant moves to another file', () => {
  const base = scanFiles({
    '.claude/settings.json': settings({ allow: ['WebFetch', 'mcp__db'] }),
    '.mcp.json': mcp({ db: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres@0.6.2'] } }),
  });
  const head = scanFiles({
    '.claude/settings.json': settings({ allow: ['WebFetch', 'mcp__db', 'Bash(curl:*)'] }),
    '.mcp.json': mcp({ db: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres@0.6.2'] } }),
  });
  for (const rule of ['AGC-TRI-001', 'AGC-COV-001']) {
    const before = findingsFor(base, rule).map(finding => finding.fingerprint);
    const after = findingsFor(head, rule).map(finding => finding.fingerprint);
    if (before.length || after.length) assert.deepEqual(after, before, rule);
  }
});

test('--base with a ref that does not exist names the branches that do', async t => {
  const dir = repo({ 'README.md': 'x\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'trunk');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'branch', 'release');
  const result = await run(['.', '--base', 'main'], dir);
  assert.equal(result.code, 2);
  assert.match(
    result.stderr,
    /"main" is not a branch, tag or commit in this repository\. Branches here: release, trunk\./,
  );
  assert.doesNotMatch(result.stderr, /ls-tree|fatal/);
  const outside = mkdtempSync(join(tmpdir(), 'agc-ux-nogit-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const none = await run(['.', '--base', 'main'], outside);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /is not a git repository/);
});

test('an empty repository says which files it looked for', async t => {
  const dir = repo({ 'README.md': 'nothing here\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await run(['.'], dir);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /0 agent\(s\), no findings/);
  assert.match(result.stdout, /No agent configuration found here\. Looked for:/);
  assert.match(result.stdout, /\.claude\/settings\.json/);
  assert.match(result.stdout, /\.github\/workflows/);
});

test('AGC-PERM-007: enableAllProjectMcpServers in project settings', () => {
  const flagged = scanFiles({
    '.claude/settings.json': settings({}, { enableAllProjectMcpServers: true }),
    '.mcp.json': mcp({ github }),
  });
  const [finding] = findingsFor(flagged, 'AGC-PERM-007');
  assert.ok(finding);
  assert.equal(finding.severity, 'medium');
  assert.equal(finding.location.file, '.claude/settings.json');
  assert.equal(finding.location.line, 3);
  const named = scanFiles({
    '.claude/settings.json': settings({}, { enabledMcpjsonServers: ['github'], enableAllProjectMcpServers: false }),
    '.mcp.json': mcp({ github }),
  });
  assert.equal(findingsFor(named, 'AGC-PERM-007').length, 0);
});

test('--fix replaces enableAllProjectMcpServers with the servers .mcp.json holds today', async t => {
  const dir = repo({
    '.claude/settings.json': settings(
      { allow: ['Bash(npm test:*)'] },
      { enabledMcpjsonServers: ['docs'], enableAllProjectMcpServers: true },
    ),
    '.mcp.json': mcp({ github, docs: { type: 'http', url: 'https://docs.example.com/mcp' } }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await run(['.', '--fix', '--fail-on', 'none'], dir);
  assert.match(result.stderr, /fixed: AGC-PERM-007/);
  const after = JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8'));
  assert.equal(after.enableAllProjectMcpServers, undefined);
  assert.deepEqual(after.enabledMcpjsonServers, ['docs', 'github']);
  assert.deepEqual(Object.keys(after), ['permissions', 'enabledMcpjsonServers']);
});

test('the via list shows a whole-server MCP grant once', async t => {
  const dir = repo({
    '.claude/settings.json': settings({ allow: ['mcp__github', 'mcp__github__*'] }),
    '.mcp.json': mcp({ github }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { stdout } = await run(['.', '--fail-on', 'none'], dir);
  assert.match(stdout, /via mcp__github(\n|,)/);
  assert.doesNotMatch(stdout, /mcp__github, mcp__github__\*/);
});

test('--fix-dry-run edits a one-line settings file and explains every finding it leaves', async t => {
  const dir = repo({
    '.claude/settings.json': compact({
      permissions: { allow: ['Bash(*)', 'mcp__github', 'mcp__github__*'], defaultMode: 'bypassPermissions' },
      enableAllProjectMcpServers: true,
    }),
    '.mcp.json': mcp({ github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await run(['.', '--fix-dry-run'], dir);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /\+    "defaultMode": "default"/);
  assert.match(result.stdout, /"ask": \[/);
  assert.match(result.stdout, /"enabledMcpjsonServers"/);
  assert.doesNotMatch(result.stdout, /No safe fixes/);
  assert.match(result.stderr, /needs you: AGC-SUP-001 \.mcp\.json: pinning needs a version/);
  assert.match(result.stderr, /needs you: AGC-GOV-001/);
  // Nothing was written.
  assert.match(readFileSync(join(dir, '.claude/settings.json'), 'utf8'), /bypassPermissions/);
});

test('--fix-dry-run reads a planted line of unclosed escaped quotes in linear time', async t => {
  // 600 KB of `\"!` after an unclosed quote: a regular expression that retries from every quote
  // took minutes on this line (CodeQL js/polynomial-redos); one pass takes milliseconds.
  const line = `  "permissions": { "allow": ["Bash(*)"] } // "${'\\"!'.repeat(200_000)}`;
  const dir = repo({ '.claude/settings.json': `{\n${line}\n}\n` });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const started = Date.now();
  const result = await run(['.', '--fix-dry-run'], dir);
  assert.equal(result.code, 0);
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  assert.match(result.stderr, /needs you: AGC-PERM-002 \.claude\/settings\.json/);
});

test('--fix-dry-run with nothing it can fix says why for each finding', async t => {
  const dir = repo({
    '.mcp.json': mcp({ github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await run(['.', '--fix-dry-run'], dir);
  assert.match(result.stdout, /No safe automatic fix for these \d+ finding\(s\)/);
  assert.match(result.stderr, /needs you: AGC-SUP-001/);
});

test('--help is short and --help-all has every option', async () => {
  const short = await run(['--help'], tmpdir());
  assert.ok(short.stdout.split('\n').length <= 26, `${short.stdout.split('\n').length} lines`);
  for (const option of ['--base', '--format', '--fail-on', '--fix-dry-run', '--mcp [root]', '--help-all'])
    assert.ok(short.stdout.includes(option), option);
  const all = await run(['--help-all'], tmpdir());
  for (const option of ['--agent-map-url', '--github-repo', '--import-sarif', '--write-baseline', '--hook'])
    assert.ok(all.stdout.includes(option), option);
});

// Found by the 1.8.0 review.

test('--fix reports only findings still there after every edit', async t => {
  const dir = repo({
    '.claude/settings.json': compact({
      permissions: { allow: ['Bash(*)', 'WebFetch', 'Read(~/.ssh/**)', 'Bash(curl:*)'] },
    }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await run(['.', '--fix', '--fail-on', 'none'], dir);
  const left = new Set([...result.stdout.matchAll(/ (AGC-[A-Z]+-\d+) /g)].map(match => match[1]));
  for (const [, rule] of result.stderr.matchAll(/^(?:needs you|not fixed): (AGC-[A-Z]+-\d+) /gm))
    assert.ok(left.has(rule), `${rule} is explained but no longer reported`);
});

test('--base passes on git’s own reason when git cannot read the repository', async t => {
  const dir = repo({ 'README.md': 'x\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.repositoryformatversion', '1');
  git(dir, 'config', 'extensions.agcunknownextension', 'true');
  const result = await run(['.', '--base', 'main'], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /git could not read .*extension/i);
  assert.doesNotMatch(result.stderr, /is not a git repository/);
});

test('AGC-PERM-007 belongs to the agent of the folder its settings are in', () => {
  const result = scanFiles({
    '.claude/settings.json': settings({ allow: ['Bash(npm test:*)'] }),
    'packages/x/.claude/settings.json': settings({}, { enableAllProjectMcpServers: true }),
    'packages/x/.mcp.json': mcp({ github }),
  });
  const [finding] = findingsFor(result, 'AGC-PERM-007');
  assert.equal(finding.agentId, 'claude-code:packages/x');
});

test('the AGC-PERM-007 fix leaves out rejected servers and reads .mcp.json with comments', async t => {
  const dir = repo({
    '.claude/settings.json': settings({}, { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['evil'] }),
    '.mcp.json': `{\n  // reviewed 2026-11\n  "mcpServers": {\n    "good": ${JSON.stringify(github)},\n    "evil": ${JSON.stringify(github)},\n  }\n}\n`,
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await run(['.', '--fix', '--fail-on', 'none'], dir);
  assert.match(result.stderr, /fixed: AGC-PERM-007/);
  const after = JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(after.enabledMcpjsonServers, ['good']);
  assert.deepEqual(after.disabledMcpjsonServers, ['evil']);
});
