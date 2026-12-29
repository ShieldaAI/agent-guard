// AGC-PERM-008: a change that gives an agent a shell and the web fails, other changes and full scans do not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffScans, parseConfig } from '@shieldaai/agent-guard-check';
import { findingsFor, scanFiles, settings } from './helpers.mjs';

const ID = 'AGC-PERM-008';
const PATH = '.claude/agents/fixer.md';
const agent = (tools, extra = '') =>
  `---\nname: fixer\ndescription: Fixes bugs.\n${tools === undefined ? '' : `tools: ${tools}\n`}${extra}---\nFix bugs.\n`;
const change = (before, after, options = {}) =>
  diffScans(scanFiles(before, options), scanFiles(after, options)).added.filter(finding => finding.ruleId === ID);

test('an agent that gains a shell and the web is a new high finding, even when each use asks', () => {
  for (const [before, after] of [
    ['mcp__shop', 'mcp__shop, Bash, WebFetch'],
    ['Read', 'Read, Bash'],
    ['Read, WebFetch', 'Read, WebFetch, Bash'],
    // No `tools` line means every tool the session has.
    ['Read', undefined],
  ]) {
    const found = change({ [PATH]: agent(before) }, { [PATH]: agent(after) });
    assert.equal(found.length, 1, `${before} -> ${after}`);
    assert.equal(found[0].severity, 'high');
    assert.equal(found[0].location.file, PATH);
    assert.match(found[0].message, /Subagent fixer run code \(Bash/);
    assert.equal(found[0].agentId, `subagent:${PATH}`);
  }
});

test('changes that do not cross that line are not reported', () => {
  const same = (before, after) => assert.deepEqual(change(before, after), []);
  same({ [PATH]: agent('Read') }, { [PATH]: agent('Read, WebFetch') });
  same({ [PATH]: agent('Read, Bash') }, { [PATH]: agent('Read, Bash, WebFetch') });
  same({ [PATH]: agent('Read, Bash') }, { [PATH]: agent('Read') });
  same({ [PATH]: agent('Read') }, { [PATH]: agent(undefined, 'disallowedTools: Bash, PowerShell, Monitor\n') });
  // A new agent is listed as such, not failed.
  same({ '.claude/settings.json': settings({}) }, { '.claude/settings.json': settings({}), [PATH]: agent('Bash') });
});

test('a full scan does not report or count it', () => {
  const result = scanFiles({ [PATH]: agent('Bash, WebFetch') });
  assert.equal(findingsFor(result, ID).length, 0);
  assert.equal(result.suppressed.length, 0);
});

test('an ignore entry accepts it; an inline comment the change adds does not', () => {
  const before = { [PATH]: agent('Read') };
  const config = parseConfig(
    `ignore:\n  - rule: ${ID}\n    path: ${PATH}\n    reason: runs in a sandbox with no secrets\n`,
  );
  assert.deepEqual(change(before, { [PATH]: agent('Bash, WebFetch') }, { config }), []);
  const inline = { [PATH]: agent('Bash, WebFetch').replace('---', `--- # agc-ignore ${ID}: fine`) };
  assert.equal(change(before, inline).length, 1);
});

test('the command exits 1 on the change and 0 on a full scan', t => {
  const root = mkdtempSync(join(tmpdir(), 'agc-shell-web-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const done = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
    assert.equal(done.status, 0, String(done.stderr));
  };
  const cli = (...args) =>
    spawnSync(process.execPath, [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), root, ...args], {
      encoding: 'utf8',
    });
  mkdirSync(join(root, '.claude/agents'), { recursive: true });
  writeFileSync(join(root, PATH), agent('mcp__shop'));
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, PATH), agent('mcp__shop, Bash, WebFetch'));
  const changed = cli('--base', 'HEAD');
  assert.equal(changed.status, 1, changed.stderr);
  assert.match(changed.stdout, /This change adds 1 finding\(s\): 1 high/);
  assert.equal(cli().status, 0);
});
