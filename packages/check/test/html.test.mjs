// The page in plain words (--format html), and one line for servers the files say nothing about.
import assert from 'node:assert/strict';
import test from 'node:test';
import { formatHtml, formatText } from '@shieldaai/agent-guard-check';
import { mcp, scanFiles, settings } from './helpers.mjs';

const agent = (name, server) => `---\nname: ${name}\ndescription: d\ntools: mcp__${server}\nmodel: haiku\n---\nWork.\n`;

test('the page leads with what to fix and says what each agent can do', () => {
  const page = formatHtml(
    scanFiles({ '.claude/settings.json': settings({ allow: ['Bash(*)'], defaultMode: 'bypassPermissions' }) }),
  );
  assert.match(page, /<h1>\d+ things? to fix<\/h1>/);
  assert.match(page, /Without asking/);
  assert.match(page, /Run programs/);
  assert.doesNotMatch(page, /<script/);
});
test('names and paths from the repository cannot become markup', () => {
  const page = formatHtml(
    scanFiles({
      '.claude/agents/x.md': agent('"<img src=x onerror=alert(1)>"', 'desk'),
      '.mcp.json': mcp({ '<b>x</b>': { command: 'x' } }),
    }),
  );
  assert.doesNotMatch(page, /<img|<b>x/);
});
test('a server the files say nothing about is one line, and the page does not call it fine', () => {
  const result = scanFiles({
    '.claude/agents/a.md': agent('a', 'desk'),
    '.mcp.json': mcp({ desk: { command: 'desk-server' } }),
  });
  const text = formatText(result);
  const own = text.slice(text.indexOf('Subagent a'), text.indexOf('Findings:'));
  assert.equal(own.match(/mcp__desk/g)?.length, 1, text);
  assert.match(own, /not known/);
  const page = formatHtml(result);
  assert.match(page, /What its tools do/);
  assert.doesNotMatch(page, /Nothing found that needs fixing/);
});
test('notes with one fix are one entry, however many agents they name', () => {
  const files = Object.fromEntries(['a', 'b', 'c'].map(name => [`.claude/agents/${name}.md`, agent(name, 'desk')]));
  assert.equal(formatText(scanFiles(files)).match(/AGC-GOV-003/g)?.length, 1);
});
test('an empty project says so', () => assert.match(formatHtml(scanFiles({})), /No agents found here/));
