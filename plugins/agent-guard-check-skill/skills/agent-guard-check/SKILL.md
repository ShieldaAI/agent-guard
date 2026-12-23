---
name: agent-guard-check
description: Shows what each AI agent configured in a repository can do and flags authority it does not need. Use before and after changing agent configuration (Claude Code settings and subagents, .mcp.json, Codex or Gemini settings, Copilot custom agents, plugin marketplaces, workflows that run agents), when reviewing a pull request that touches it, or when asked whether an agent setup is safe.
license: Apache-2.0
---

# Agent Guard Check

Agent Guard Check reads agent configuration and lists what each agent is allowed to do (reach
private data or untrusted input, write, run code, send data out, spend, change itself) and whether
a person approves it first. It flags authority the agent does not need, with a file, a line and a
fix for each finding. It only reads files and never runs repository code.

## Running the scanner

The scanner is the open-source npm package `@shieldaai/agent-guard-check`. This skill does not
include it: the command below downloads the exact version it names from npm the first time and
runs it on the user's computer. Before the first run in a session, tell the user this and get
their agreement. If they decline, or the sandbox blocks network access, give them the command to
run themselves.

It needs Node.js 22 or newer. Start it from a folder outside the repository and pass the
repository's path, so the repository's own `.npmrc` or `node_modules` cannot change which scanner
runs. The parentheses keep the shell in the repository afterwards:

```sh
repo="$(git rev-parse --show-toplevel)"
(cd "$(mktemp -d)" && npx --yes @shieldaai/agent-guard-check@1.10.0 "$repo")
```

This lists every agent and every finding. Add `--base HEAD` after `"$repo"` to report only what
uncommitted changes made worse, or `--base origin/main` for everything a branch changed.

Exit code 0 means no finding at or above the fail-on severity (high by default), 1 means there is
one, and 2 is a usage or read error.

## When you change agent configuration

1. Before editing, run the scanner and note what the agents can do now.
2. Make the change.
3. Run it again with `--base HEAD`. It reports only what the change made worse: authority that
   grew and new findings.
4. If it reports a finding at high or critical severity, fix it or ask the user to accept it
   before you hand the change back. Say which finding it is and why it matters.

If the second run says git failed (a folder that is not a git repository, or one with no commits
yet), leave out `--base` and compare the full results from before and after instead.

## Reading the result

- Each agent is listed with its capabilities. `yes, no approval` is the risky level; `yes, with
  approval` means a person is asked first; `unknown` means the scanner could not tell, and is
  treated as a risk.
- AGC-TRI-001 (lethal trifecta) is the most serious finding: one agent can read private data, read
  untrusted input and send data out, all without approval. Fix it by putting the outbound path
  behind approval (move the rule from `permissions.allow` to `permissions.ask`) or by removing one
  of the three.
- Every finding names a file, a line and a fix. `--list-rules` gives the reasoning behind each
  rule.

## Fixing

- Prefer removing authority over adding exceptions: narrow an allow rule, move it to ask, pin an
  MCP server to an exact version, drop a bypass mode.
- `--fix-dry-run` prints the safe fixes as a diff without changing anything. Apply the ones the
  user agrees with through your normal edit tools, so they see and approve each change, then check
  again.
- Do not hide a finding to finish a task. Only when the user decides to accept one, record their
  reason: a comment `agc-ignore AGC-XXX-000: <reason>` on the line above it, or an `ignore` entry
  with a `reason` in `.agc.yaml`.
- Keep approvals in place. Widening an allow list or turning approvals off is never the fix for a
  finding.
- Keep tokens out of `.mcp.json`, settings and workflows. Use environment variables or secrets.
- A clean scan is not proof that an agent is safe: the scanner judges configuration, not what a
  server or tool does at run time. Say so when you report one.
