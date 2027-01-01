# @shieldaai/agent-guard-check

Agent permissions live in files that change in ordinary pull requests: a permission list, an MCP
server, a hook, a CI trigger. One line can turn a harmless agent into one that reads private data,
takes in untrusted text and can send data out. A reviewer sees a JSON diff, not that consequence.

Agent Guard Check reads those files and shows what each agent in a repository can do. On a pull
request it reports only what the change made worse. It reads files only: it never runs repository
code, never starts an MCP server and makes no network calls unless you ask for them.

```sh
npx @shieldaai/agent-guard-check@1.12.0
```

Node.js 22 or later. No account, no API key, no telemetry. Two runtime dependencies (`yaml`,
`smol-toml`), both pinned.

## What a pull request looks like

A pull request replaces one read-only GitHub tool with the whole GitHub server and adds `WebFetch`.
`npx @shieldaai/agent-guard-check@1.12.0 --base main` prints:

```text
agent-guard-check 1.12.0: 1 agent(s), 1 critical, 2 medium, 1 low
Evidence: repository files

This change adds 3 finding(s): 1 critical, 2 medium.
Authority widened by this change:
  Claude Code (project): writes yes, with approval -> yes, no approval
  Claude Code (project): sends data out yes, with approval -> yes, no approval
Resolved by this change: 1 finding(s).

Claude Code (project)  (.claude/settings.json)
  reads private data     yes, no approval    via mcp__github
  reads untrusted input  yes, no approval    via mcp__github, WebFetch, Bash
  writes                 yes, no approval    via mcp__github, Bash, Edit
  runs code              yes, no approval    via Bash(npm test:*), Bash
  sends data out         yes, no approval    via mcp__github, WebFetch, Bash
  changes itself         yes, with approval  via Bash, Edit
  runtime check: none

New findings:
  CRITICAL AGC-TRI-001  .mcp.json:3
           Claude Code (project) reads private data (mcp__github), reads untrusted input (mcp__github) and can send data out without approval (mcp__github).
           Fix: Require approval for "mcp__github", or remove one of the three legs.
  MEDIUM   AGC-PERM-002  .claude/settings.json:3
           "mcp__github" allows every GitHub tool without asking, including ones that send data out.
           Fix: List the read-only GitHub tools the agent needs, for example "mcp__github__get_…", and leave the rest behind approval.
  MEDIUM   AGC-COV-001  .mcp.json:3
           Claude Code (project) can send data out without approval (mcp__github), and nothing checks those calls at runtime.
           Fix: Add a runtime check that sees these calls: a PreToolUse hook whose matcher names these tools, or route them through Agent Guard or an MCP gateway.
```

It exits 1 because the change added a finding at or above `high`. Findings the base branch already
had do not fail the run, so existing debt does not block unrelated work.

## GitHub Action

```yaml
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: ShieldaAI/agent-guard-check-action@v1
```

On a pull request (or in a merge queue) it compares with the base commit by itself, writes the
report to the job summary and fails on new findings at or above `high`. It also asks GitHub,
read-only and with the workflow token, whether the branch requires code-owner review
(`github-rules: false` turns that off). Add `with: { comment: true,
sarif: true }` for one pull-request comment kept up to date and GitHub code scanning (they need
`pull-requests: write` and `security-events: write`). For a security check, pin the action to a
full commit SHA instead of `@v1`. The full workflow, every input and the code-owner check are in
[CI and editors](docs/ci.md#github-action).

## What it reads

Claude Code (settings, `.mcp.json`, subagents, skills, hooks, plugins), OpenAI Codex, Gemini CLI,
GitHub Copilot custom agents, Cursor and the Cursor CLI, VS Code, OpenCode, Kiro, Windsurf, GitHub
workflows that run `claude-code-action`, `codex-action`, `claude -p`, `codex exec`, `copilot -p` or
`gemini -p`, and GitHub Agentic Workflows. For each agent it works out seven capabilities (reads
private data, reads untrusted input, writes, runs code, sends data out, spends money, changes
itself) and whether a person is asked first. The file-by-file list is in
[What it reads](docs/what-it-reads.md#what-it-reads).

Add `--include-user` on your own machine to include `~/.claude`, `~/.claude.json`, `~/.codex`,
`~/.gemini` and managed settings.

## What it flags

60 rules in 16 groups. The ones that come up most:

| Group | Rules | Examples |
| --- | --- | --- |
| Permissions (PERM) | 8 | `defaultMode: bypassPermissions`, `Bash(*)`, a whole MCP server allowed, `enableAllProjectMcpServers` |
| Lethal trifecta (TRI) | 2 | private data, untrusted input and a way out, all without approval |
| Supply chain (SUP) | 6 | an MCP server run by `npx` with no version, `curl … \| sh` in a hook, remote MCP over plain HTTP |
| Secrets (SEC), identity (IDN) | 4 | a token in a config file, an agent on a personal access token |
| Triggers (TRG), limits (LIM) | 4 | an agent workflow that outsiders can trigger with write access, no turn limit |
| Persistence (PER), instructions (TXT) | 6 | an agent that can edit its own settings, hidden characters in `CLAUDE.md` |
| Governance (GOV), coverage (COV), config (CFG) | 7 | no code owner for agent config, risky calls no runtime check sees |

The rest (review records, policy as code, Agent Guard records, live Agent Map evidence) run only
when you configure them. Every rule, with an example that fires and one that does not, is in
[docs/rules.md](docs/rules.md). Rule IDs are stable.

## Fixing

```sh
npx @shieldaai/agent-guard-check@1.12.0 --fix-dry-run   # print the diff
npx @shieldaai/agent-guard-check@1.12.0 --fix           # write it
```

Fixes only ever remove authority: a broad allow entry moves to `ask`, `bypassPermissions` becomes
`default`, `enableAllProjectMcpServers` becomes a list of today's servers, an agent workflow step
gets a turn limit and a timeout. Each edit is kept only if a fresh scan shows its finding gone and
nothing as bad in its place. Every finding it does not fix gets a line saying why (pinning a
version needs a version you reviewed; a code owner needs a name).

## Other ways to run it

| Where | How |
| --- | --- |
| GitLab CI | `--format gitlab` for the merge request widget, `--base "$CI_MERGE_REQUEST_DIFF_BASE_SHA"` as the gate ([setup](docs/ci.md#gitlab-ci)) |
| pre-commit | `id: agent-guard-check` from this repository ([setup](docs/ci.md#pre-commit)) |
| Container | `docker run --rm --network none -v "$PWD:/repo:ro" …` ([build](docs/ci.md#container)) |
| Claude Code, Codex, Antigravity | `/plugin marketplace add ShieldaAI/agent-guard`, then `/plugin install agent-guard-check@shielda` ([plugin](../../plugins/agent-guard-check)) |
| Any agent that reads skills | `npx skills add ShieldaAI/agent-guard --skill agent-guard-check` (uses the separate [skills](https://github.com/vercel-labs/skills) command) |
| Any MCP client | `agent-guard-check-mcp`, a read-only MCP server; `io.github.ShieldaAI/agent-guard-check` in the MCP Registry ([details](docs/ci.md#other-agents-plugin-mcp-server-and-skill)) |
| Every Claude Code session | `--hook` as a SessionStart hook ([details](docs/what-it-reads.md#on-every-claude-code-session---hook)) |
| Many repositories | `--repos <dir>`: one table for every checkout in a folder ([details](docs/ci.md#many-repositories)) |
| Someone who does not read configuration | `--format html --output agents.html`: one page in plain words, what to fix and what each agent can do |
| Backstage | `--format backstage`: one catalog entity per agent, with what it can do ([details](docs/ci.md#backstage-catalog)) |

## How it compares

It never starts an MCP server or sends your configuration anywhere, it compares a pull request
with its base commit capability by capability, and it covers agents in GitHub workflows as well as
on developer machines. It does not read live MCP tool descriptions (Snyk Agent Scan does) or block
calls at runtime (MCP gateways do).
[Comparison with Snyk Agent Scan, AgentShield and MCP gateways](../../docs/comparison.md).

## Maturity

Released since 1.3.0. Command-line flags, exit codes, rule IDs and the JSON and SARIF output follow
semantic versioning; a minor release can add rules, so pin the exact version in CI. It is tested
against [labelled cases for every rule](bench/cases.mjs) and runs on this repository's own pull
requests. It has no known production users yet: if it misreads your configuration, please
[open an issue](https://github.com/ShieldaAI/agent-guard/issues).

## Documentation

| Page | What is in it |
| --- | --- |
| [What it reads](docs/what-it-reads.md) | The capability table, levels of evidence, every file and setting it reads, `--include-user`, `--hook` |
| [CI and editors](docs/ci.md) | `--base`, the GitHub Action and its inputs, code-owner review, GitLab CI, pre-commit, the container, `--repos`, the Backstage catalog, the plugin and MCP server |
| [Configuration](docs/configuration.md) | Every option, `.agc.yaml`, baselines and suppressions, fixes, policy as code, review records |
| [How it decides](docs/how-it-decides.md) | How each capability is judged, measured accuracy, what it does not do, the inventory format, security, the API |
| [Rules](docs/rules.md) | Every rule with examples |

With [Agent Guard](../../README.md) it also reads the guard's own records (tool labels, task
grants, host manifests), and with a running Agent Map it compares the repository with what is
deployed.

Licensed under Apache-2.0.
