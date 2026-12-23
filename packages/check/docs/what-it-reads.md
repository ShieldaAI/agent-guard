# What Agent Guard Check reads

What the scanner shows, the evidence it uses, and every file and setting it reads. The [README](../README.md) is the short version.

## What it shows

```text
agent-guard-check 1.10.0: 1 agent(s), 1 critical, 1 medium
Evidence: repository files

Claude Code (project)  (.claude/settings.json)
  reads private data     yes, no approval    via mcp__postgres
  reads untrusted input  yes, no approval    via WebFetch, WebSearch
  writes                 yes, with approval  via Bash, Edit
  runs code              yes, with approval  via Bash
  sends data out         yes, no approval    via WebFetch, Bash
  runtime check: none

Findings:
  CRITICAL AGC-TRI-001  .claude/settings.json:1
           Claude Code (project) reads private data (mcp__postgres), reads untrusted input (WebFetch) and can send data out without approval (WebFetch).
           Fix: Require approval for "WebFetch", or remove one of the three legs.
  MEDIUM   AGC-COV-001  .claude/settings.json:1
           Claude Code (project) can send data out without approval (WebFetch), and nothing checks those calls at runtime.
           Fix: Add a runtime check that sees these calls: a PreToolUse hook whose matcher names these tools, or route them through Agent Guard or an MCP gateway.
```

That is the whole result for this `.claude/settings.json` and `.mcp.json`:

```json
{ "permissions": { "allow": ["mcp__postgres", "WebFetch"] } }
```

```json
{
  "mcpServers": {
    "postgres": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres@0.6.2", "postgresql://localhost/app"]
    }
  }
}
```

For each agent it works out seven capabilities: reads private data, reads untrusted input,
writes, runs code, sends data out, spends money, changes itself. Each one is `no`,
`unknown`, `yes, with approval` or `yes, no approval`, and names the file and line that
grants it. An unknown capability is never treated as safe.

## Levels of evidence

| Evidence            | When it runs                                                                                                                                                                      | What it adds                                                                                                                                                                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository files    | Always                                                                                                                                                                            | Agents, their capabilities and 37 rules on configuration                                                                                                                                                                               |
| Agent Guard records | When `guard.describe()` output, an executor inventory snapshot or a host manifest is in an `agent-guard*.json` file, named in `agent_guard.files`, or passed with `--agent-guard` | 8 rules (AGC-AGX-*) on the guard itself: tasks exposed to the dangerous three, unapproved or unlabeled tools, wildcard grants, long budgets, unowned agents, access declared outside the guard, MCP servers reachable around the guard |
| Live Agent Map      | Only with `--live` or `--agent-map-url` and a read-only token                                                                                                                     | 4 rules (AGC-DRF-*): activity no declared agent accounts for, unclaimed cloud identities, agents Agent Map flags as exposed in production, stale inventory                                                                             |
| GitHub branch rules | With `--github-repo` (on by default in the GitHub Action from 1.6.0)                                                                                                              | 1 rule (AGC-GOV-004): CODEOWNERS names an owner for agent configuration, but the branch does not require the owner's approval, or lets someone bypass it                                                                                                          |

Files named `agent-guard*.json` are read automatically, and what each one is (describe() output,
inventory snapshot or manifest) is recognised from its content. Name any other path in
`agent_guard.files`, or pass `--agent-guard`. Write a description at build time:

```ts
import { writeFileSync } from 'node:fs';
writeFileSync('agent-guard-description.json', JSON.stringify(guard.describe(), null, 2));
```

The dangerous-three verdicts follow Agent Map's own rules, so the scanner and the map agree:
private data from a sensitive task or a confidential or restricted binding, outside content
from an untrusted task or a tool that reads untrusted content, and a sender that declares
`sendsExternal: true` and stays on `untrustedContext: 'allow'`. The core refuses external
sends from sensitive tasks and tasks without recipients, and so does the scanner.

Live evidence is three read-only queries (`get_inventory_health`, `list_unclaimed_identities`,
`list_agents`). The token comes from `AGENT_MAP_TOKEN`, or the variable named in
`agent_map.token_env`, which must end in `AGENT_MAP_TOKEN` (for example `PROD_AGENT_MAP_TOKEN`),
so the repository cannot choose another secret to send. It is never accepted in a file or a
URL. The URL must use `https` (plain `http` only for localhost).

## What it reads

| Agent                    | Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code              | `.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`, `.claude/agents/*.md` (including `permissionMode`, `disallowedTools`, inline `mcpServers`, `model`), `.claude/commands/*.md` and skills (including their `allowed-tools`, which run without asking while one is active), hook scripts, `CLAUDE.md`, `AGENTS.md`, up to 32 folders deep, so monorepo packages are separate agents. On macOS and Windows letter case is ignored: a path that is configuration only when case is ignored (`.CLAUDE/settings.json`, a root `claude.md`), and two paths that differ only in case, are reported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Claude Code plugins      | `extraKnownMarketplaces` in settings, `.claude-plugin/marketplace.json`; a plugin folder (`.claude-plugin/plugin.json`) is its own agent with its `.mcp.json` servers, `mcpServers` and `hooks` (inline, a file in the plugin, or a list of them) and `hooks/hooks.json`; a file it names that cannot be read counts as unknown reach. A `.mcp.json` there still counts for Claude Code in that folder too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Agent Plugins            | `plugin.json` beside `mcp.json` or a `skills/` folder; `SKILL.md` files anywhere under `skills/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| OpenAI Codex             | `.codex/config.toml`: approval policy, sandbox mode, network access, web search, MCP servers, profiles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Gemini CLI               | `.gemini/settings.json` (nested and flat layouts): approval mode, allowed, core and excluded tools, trusted MCP servers, `mcp.allowed`, `GEMINI.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| GitHub workflows         | Steps that use `anthropics/claude-code-action` (with its `settings`: inline JSON, a mapping or a file), `openai/codex-action` (with its `sandbox` and `permission-profile`), or run `claude -p` (with `--settings`), `codex exec`, `copilot -p` or `gemini -p`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| GitHub Agentic Workflows | `.github/workflows/*.md` with `on:` in the frontmatter: triggers, `engine` (and its `env`), `tools` (`bash`, `edit`, `web-fetch`, `web-search`, `playwright`, `github` with `read-only` and `github-token`), `safe-outputs` (with `threat-detection` and `jobs`), `permissions`, `env` and `github-token` secrets, `mcp-servers` (including `container`), `network`, and `imports` (front matter, `{{#import}}` and `@include`) from the repository, three levels deep, each relative to the file that names it. The `.lock.yml` it compiles to is judged from this source, except steps that use `claude-code-action`, `codex-action` or `run-gemini-cli`, which gh-aw never generates and which are judged in the lock; a lock with no gh-aw source beside it is read as a workflow and is also unknown reach. With `--base`, a lock that changed while its source did not is reported (AGC-CFG-002, high); without `--base`, a lock edited by hand in other ways is not detected. Frontmatter `jobs`, `steps` and `post-steps` that start an agent are unknown reach (high); `sandbox: { agent: false }` opens the network; a `secrets` mapping is private data |
| VS Code and Cursor       | `.vscode/mcp.json`, `.cursor/mcp.json` (comments and trailing commas allowed), Cursor rules (`.cursor/rules/*.mdc`, `.cursorrules`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Cursor CLI               | `.cursor/cli.json`: `Shell`, `Read`, `Write`, `WebFetch` and `Mcp` allow and deny tokens, with the servers in `.cursor/mcp.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| OpenCode                 | `opencode.json` or `opencode.jsonc` (also in `.opencode/`): V1 `permission` objects, bash patterns and `<server>_*` keys, V2 `permissions` rules, disabled `tools`, `mcp` servers, `model`; agent overrides in `agent.<name>` and `.opencode/agent/*.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GitHub Copilot           | Custom agents in `.github/agents/*.md` (`tools` with GitHub's and VS Code's tool names, `mcp-servers`, `target`, `model`); `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md` and `.github/prompts/*.prompt.md` for the text rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Kiro                     | `.kiro/settings/mcp.json` (`autoApprove`, `disabled`); `.kiro/steering/*.md` for the text rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Windsurf                 | `.windsurfrules` and `.windsurf/rules/*.md`, for the text rules (its MCP and permission settings live outside the repository)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Agent Guard              | `agent-guard*.json` records, or files named in `.agc.yaml` or on the command line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Repository               | `CODEOWNERS`, `package.json` files (names and dependencies), the root `package-lock.json` or `npm-shrinkwrap.json` (installed versions, for AGC-SUP-001/006) and package-source files (`.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml`, `uv.toml`, `pip.conf`, `pyproject.toml`) for identification, `.agc.yaml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Your own settings        | Only with `--include-user`: `~/.claude/settings.json`, user and local-scope servers in `~/.claude.json`, `~/.codex/config.toml`, `~/.gemini/settings.json` and Claude Code managed settings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

`node_modules`, `.git` and virtual environments are skipped. Build output and vendored code
(`dist`, `build`, `out`, `vendor`, `target`, ...) are skipped too, but only outside configuration
folders: a skill called `build` is read. Agent configuration found inside a skipped folder
(`vendor/.claude/settings.json`) is reported as AGC-CFG-002 (high for settings). Links are resolved the way the operating
system resolves them (a `..` after a linked folder included), and followed only when they stay
inside the repository: a linked file is read through its target, and a linked folder is walked
at the link's own path, so `.claude -> tools/agentcfg` is read as `.claude`. In a git tree, a link
whose target passes through another link, or has `..` after a folder name, is not followed. A
link that is not followed is never read. A configuration file the scan could not read is
reported as AGC-CFG-002: one over 1 MiB, a link (to a file or a folder where configuration lives)
that leaves the repository or cannot be resolved, a file that cannot be parsed (invalid JSON,
YAML or TOML, or more YAML aliases than allowed; Claude Code subagents are first read the
lenient way Claude Code reads them), or a walk that stopped (more than 200,000 entries, folders
more than 32 levels deep, or one folder reached through links more than 4 times). Folders and
files where configuration lives are walked first, so filler cannot use up the walk before
`.github` or `.claude`; a walk that stopped is still high. For settings and agent definitions (including subagents, Copilot, OpenCode and gh-aw
agents written in Markdown) it is high and fails the default gate, so padding or linking one
cannot hide what it grants; for instruction files it is medium. An agent whose definition could
not be read, or a file a configuration names (a gh-aw import, a plugin's server or hook file, a
workflow's settings file) that could not be read, counts as unknown reach. A workflow settings
file or a gh-aw import that is not in the repository (or is at a moving ref of another
repository) is reported at high, so moving the risky part out of view fails the gate; a gh-aw
import pinned to a commit of another repository is a note. Folders named `~` or `<managed>` in
the repository are never read.

Amp and Goose keep their permissions outside the repository, so they are not read. Configuration
of agents the scanner does not model (Kiro hooks and agents, Gemini CLI commands, extensions and
`.env`, OpenCode plugins, Roo Code, Continue, Junie, Amazon Q, Crush, Qwen Code, Cursor's
background agent) is reported as AGC-CFG-001: high when it can run code (servers, hooks, plugins),
medium otherwise. Unknown gh-aw front matter keys are reported too (high for ones that run code,
such as `safe-inputs`). Cursor's `hooks.json` is judged like Claude Code's hooks. VS Code's
`chat.tools.autoApprove`, Zed's `always_allow_tool_actions` and Aider's `yes-always` are read as
bypasses (AGC-PERM-001), in `.vscode/settings.json`, `*.code-workspace` and
`.devcontainer/devcontainer.json`; VS Code terminal and URL auto-approve patterns beyond fixed
project commands, Zed context servers and Aider test and lint commands are high. `.env` is never
read, since it holds secrets: Aider settings there are not seen. A setting
the scanner does not model, such as a permission mode or Copilot tool name it does not know, a
gh-aw engine key or tool it does not know, or the domains Claude Code's Bash sandbox allows, is
reported as AGC-CFG-001 with what the scan assumed instead, and the reach it could give is
counted as unknown. An allow rule for a tool the scanner does not know is unknown reach, reported
at medium.

Hooks run without asking, on every matching event, so each one is judged like a command:
hooks in settings, plugin `hooks.json` and skill, command and subagent front matter, and the
commands Claude Code runs on its own (`apiKeyHelper`, `otelHeadersHelper`, `awsAuthRefresh`,
`awsCredentialExport`, `statusLine`, `fileSuggestion`). A hook's command is split into commands
and each is sorted as a Bash rule is (see shell commands below); a script from the repository or
the plugin (`"$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh`, `python3 scripts/x.py`) is project code,
read for the scripts it runs, unless it pipes a download into a shell. A hook that can reach the
network or run arbitrary code, an HTTP hook, or one that runs a program outside the repository
is AGC-PERM-003. A `PreToolUse` or `PermissionRequest` hook (or a Cursor `beforeShellExecution` /
`beforeMCPExecution` hook) that answers "allow" approves calls instead of a person: the tools it
matches run without asking, it is AGC-PERM-001 (critical), and it is not a runtime check. The
decision is read from the hook's command, the scripts it runs, the files it prints and the local
modules a script imports. A hook may approve (high, and not a runtime check either) when it
builds a decision the scan cannot read (`"permissionDecision": "al" + "low"`, `D=allow`), when
a decision key's value is anything but a literal deny or ask, when its output is decoded or
reversed (base64, `rev`, character codes), or when its text cannot be read (a
script that is missing or outside the repository, an HTTP or prompt hook). Settings `env`
values that run code or change where packages come from are high: shell startup and prefix
variables (`BASH_ENV`, `CLAUDE_CODE_SHELL_PREFIX`, `PATH`), loaders (`LD_PRELOAD`, `NODE_OPTIONS`,
`PYTHONPATH`, `JAVA_TOOL_OPTIONS`, `DOTNET_STARTUP_HOOKS`), git hooks into commands
(`GIT_CONFIG_*`, `GIT_ASKPASS`, `GIT_SSH_COMMAND`, and `GIT_DIR`, `HOME` or `XDG_CONFIG_HOME`,
which choose the git config), build wrappers (`RUSTC_WRAPPER`, `GOFLAGS`)
and package sources (`npm_config_*`, `PIP_INDEX_URL`, ...).

### Your own settings

What an agent can do on your machine also depends on settings outside the repository. With
`--include-user` the scan merges them in Claude Code's order: managed settings first (their
deny rules always apply, and `disableBypassPermissionsMode` turns bypass off), then the
project's own settings, then yours. Allow and deny rules from every level add up. Servers in
`~/.claude.json` count for every project, and its `projects` entry for this folder for this one
only. Your Codex and Gemini CLI settings are listed as their own agents, `Codex (~)` and
`Gemini CLI (~)`. Findings point at `~/...` paths.

It is for local runs only: in CI these files belong to the runner, so the flag is refused when
`CI` is set. It cannot be combined with `--fix`, which edits repository files only, or with
`--write-baseline`, which would record your own settings as accepted repository findings. A file
it cannot read (over 1 MiB, or not a regular file) is named on stderr. Managed MCP servers
(`managed-mcp.json`) count for every project.

### On every Claude Code session: `--hook`

`--include-user` sees the files no pull request shows only when someone runs it. As a Claude Code
hook it runs on its own. Add the package to the project's dev dependencies
(`npm install --save-dev @shieldaai/agent-guard-check`) and the hook to the shared
`.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume",
        "hooks": [{ "type": "command", "command": "npx --no-install @shieldaai/agent-guard-check --hook" }]
      }
    ]
  }
}
```

The hook scans the folder on disk with the settings Claude Code adds to it (the gitignored
`.claude/settings.local.json`, `~/.claude/settings.json`, `~/.claude.json` and managed settings;
`CLAUDE_CONFIG_DIR` is honoured) and compares it with the files git tracks, as staged: what a pull
request will show and CI judge. When the difference adds a finding at or above `fail_on`
(`--fail-on` overrides it), it names the finding and the file it comes from and exits 2;
otherwise it prints nothing. An unstaged edit to a tracked file counts, including one hidden with
`git update-index --skip-worktree`; once staged, it is the pull request's to show.

| Event              | What exit 2 does                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `SessionStart`     | Shows the findings to the developer; the session goes on. Nothing is added to Claude's context.         |
| `UserPromptSubmit` | Holds every prompt until the local settings are fixed. Use the same command under `"UserPromptSubmit"`. |

- Only what the local layers add is reported. A finding the tracked files already have (a passed
  review date, a finding CI accepted) is CI's, and does not interrupt a session.
- `.agc.yaml` is read as staged, so an unstaged or untracked edit cannot lower the bar.
- Submodules count as tracked, and a clone or worktree inside the folder is another checkout, not
  this session's settings (the project's own `.claude/`, `.mcp.json` and `CLAUDE.md` always
  count). A tracked link, or a file under a git filter (LFS, git-crypt), is compared as it is on
  disk, so an unstaged edit to one is not seen. Outside git, or in a folder its parent repository does not track,
  everything but `.claude/settings.local.json` and `CLAUDE.local.md` counts as shared.
- Not read: agents, skills and commands under `~/.claude`, user plugins, `managed-settings.d`, and
  managed settings delivered by an MDM profile or the Windows registry. A personal settings file
  that exists but cannot be read is named in the report.
- Codex and Gemini settings are left out: the hook speaks for the Claude Code session. In CI
  (`CI` set) no personal settings are read.
- A mistake in the hook command, or a failure of the scan itself, exits 1, which Claude Code shows
  without blocking: a broken check never holds a prompt.
- The command above (or `npx --no-install agent-guard-check --hook`) is the form the scanner
  itself does not report as a hook that can reach the network: `--no-install` runs the project's
  installed copy and never downloads. `npx -y @shieldaai/agent-guard-check@…` downloads the
  package on each machine, and a bare `agent-guard-check` could be any program on `PATH`; both are
  reported like any other hook that can reach the network.
- A hook warns or holds; it does not enforce. Claude Code runs project hooks only after the
  folder's workspace-trust prompt is accepted, and a developer can turn them off with
  `disableAllHooks` in their own settings. To enforce, use managed settings:
  `allowManagedPermissionRulesOnly` makes Claude Code ignore allow rules from user, project and
  local files, and `allowManagedHooksOnly` keeps a managed copy of this hook from being turned off.
