# How Agent Guard Check compares

Several tools look at AI-agent and MCP security from different angles. This page sets Agent Guard
Check beside three of them, using only what each project says about itself in its own
documentation, read on 2026-11-29. Each claim links to its source. If something here is wrong or
out of date, please [open an issue](https://github.com/ShieldaAI/agent-guard/issues). For the
runtime side (the guard library and the decision server), see
[How Agent Guard's runtime checks compare](runtime-comparison.md).

These tools mostly complement each other: a scanner that reads repository files before merge, a
scanner that connects to MCP servers and analyses their tool descriptions, and a gateway that sits
in the path of every tool call at runtime catch different things.

## At a glance

| | Agent Guard Check | Snyk Agent Scan | AgentShield (`ecc-agentshield`) | Docker MCP Gateway |
| --- | --- | --- | --- | --- |
| Kind | Static scanner for repository files | Scanner that connects to MCP servers, with remote analysis | Static scanner, with optional active and LLM modes | Runtime proxy between MCP clients and servers |
| Runs | `npx @shieldaai/agent-guard-check` | `uvx snyk-agent-scan@latest` [¹](#snyk) | `npx ecc-agentshield scan` [²](#agentshield) | `docker mcp gateway run` [³](#docker-mcp-gateway) |
| Default scope | The repository (your own settings with `--include-user`) | Agent configs it discovers on the machine, or paths you name [¹](#snyk) | `~/.claude` or the current folder [²](#agentshield) | The servers it runs [³](#docker-mcp-gateway) |
| Starts MCP servers | Never | Yes, to read tool descriptions (asks first when interactive) [¹](#snyk) | Not stated | Yes, each in a container [³](#docker-mcp-gateway) |
| Sends data elsewhere | No network calls by default [⁴](#agent-guard-check) | Yes: the Agent Scan API, with a Snyk token [¹](#snyk) | Default scan is local; `--opus` and OrcaRouter modes call a model API [²](#agentshield) | Only to the MCP servers it proxies |
| Account needed | No | Yes (`SNYK_TOKEN`; free tier has a daily limit) [¹](#snyk) | No (an API key only for the model modes) [²](#agentshield) | Not stated |
| Agents covered | Claude Code, Codex, Gemini CLI, Copilot, Cursor, VS Code, OpenCode, Kiro, Windsurf, agent workflows in GitHub Actions | Claude Code and Desktop, Cursor, Gemini CLI, Windsurf, VS Code, Copilot, Kiro, OpenCode, Codex, Amazon Q and others [¹](#snyk) | Claude Code in depth; detects OpenCode, Codex, Gemini, Zed and VS Code [²](#agentshield) | Any MCP client [³](#docker-mcp-gateway) |
| Reads MCP tool descriptions | No | Yes [¹](#snyk) | Not stated | Passes them through; poisoning is out of scope [³](#docker-mcp-gateway) |
| Pull-request mode | `--base <ref>`: compares with a git commit, reports only what got worse | Not stated | `--baseline` file and `--gate` (new critical/high findings or a lower score) [²](#agentshield) | Not applicable |
| SARIF | Yes | Not stated (`--json`) [¹](#snyk) | Yes [²](#agentshield) | Not applicable |
| GitHub Action | Yes | Not stated (`--ci` exit code) [¹](#snyk) | Yes [²](#agentshield) | Not applicable |
| Automatic fixes | `--fix`, kept only if a re-scan shows nothing as bad | Not stated | `--fix`, rolled back if the score regresses [²](#agentshield) | Not applicable |
| Blocks calls at runtime | No (the separate Agent Guard library does, for tools you route through it) | No | Optional PreToolUse runtime monitor [²](#agentshield) | Yes: secret blocking, network limits, signature checks [³](#docker-mcp-gateway) |
| License | Apache-2.0 | Apache-2.0 [¹](#snyk) | MIT [²](#agentshield) | MIT [³](#docker-mcp-gateway) |

## Where Agent Guard Check differs

- **Static and offline.** It reads files and never runs repository code, never starts an MCP server
  and sends nothing anywhere. That makes it safe to run on a pull request from a stranger and in
  CI without secrets. (With `--github-repo` it asks GitHub, read-only, about branch rules; the
  Action does that by default with the workflow token, and `github-rules: false` turns it off.)
- **Pull requests against a git base.** `--base` reads the base commit with git and compares
  capability by capability, so a change that turns "sends data out, with approval" into "without
  approval" is reported even when no single rule is new. The gate's own configuration is read from
  the base commit, so a pull request cannot loosen its own check.
- **A capability model, not only pattern rules.** For each agent it works out whether it reads
  private data, reads untrusted input, writes, runs code, sends data out, spends money or changes
  itself, and whether a person is asked first; rules such as the lethal trifecta (AGC-TRI-001) are
  judged on that model.
- **Agents in CI.** GitHub workflows that run `claude-code-action`, `codex-action`, `claude -p`,
  `codex exec`, `copilot -p` or `gemini -p`, and GitHub Agentic Workflows, are agents with their
  own triggers, tokens and permissions.

## What the others do that Agent Guard Check does not

- **Snyk Agent Scan** connects to the configured MCP servers and analyses their live tool
  descriptions and skills through its API. Its README describes it as scanning for prompt
  injections, tool poisoning and toxic flows; from v0.6 it scores MCP servers for prompt injection,
  untrusted content, private data and destructive capabilities, and skills for prompt injection,
  suspicious downloads, malicious code and secrets [¹](#snyk). Agent Guard Check never sees tool descriptions, so a server whose
  descriptions are malicious looks the same to it as an honest one.
- **AgentShield** scores a configuration from A to F, can execute hooks in a sandbox, run active
  prompt-injection tests and an LLM red-team analysis, and installs an optional runtime monitor
  [²](#agentshield). Its README lists 268 rules, most of them for Claude Code; Agent Guard Check has 59 across all the agents it reads.
- **MCP gateways** act on every call at runtime: Docker MCP Gateway runs each server in a container
  with restricted privileges, verifies image signatures, scans tool-call arguments and responses
  for secrets, can block the network and logs calls [³](#docker-mcp-gateway). Stacklok ToolHive
  ([GitHub](https://github.com/stacklok/toolhive)) and the Lasso MCP Gateway
  ([GitHub](https://github.com/lasso-security/mcp-gateway)) are other open-source gateways in this
  group. A static scanner cannot stop a call; it can only tell you, before merge, which calls an
  agent would be allowed to make.

## Sources

### Snyk

¹ [snyk/agent-scan README](https://github.com/snyk/agent-scan) (formerly Invariant Labs' MCP-Scan;
Snyk [acquired Invariant Labs](https://labs.snyk.io/resources/snyk-labs-invariant-labs) in June
2025). Installation with `uvx`, the consent prompt and `--dangerously-run-mcp-servers`, the Agent
Scan API and `SNYK_TOKEN`, supported agents, the v0.6 risk list, `--json` and `--ci`. License: Apache-2.0, from
its [LICENSE file](https://github.com/snyk/agent-scan/blob/main/LICENSE).

### AgentShield

² [affaan-m/agentshield README](https://github.com/affaan-m/agentshield) (npm package
`ecc-agentshield`). Several unrelated projects use the name AgentShield, among them a Rust scanner
for MCP server code ([`agent-shield` crate](https://docs.rs/crate/agent-shield/0.8.7/source/README.md)); this page
means the Claude Code configuration auditor. Default path, output formats including SARIF, the
GitHub Action, `--baseline`, `--save-baseline` and `--gate`, `--fix`, `--opus`, the OrcaRouter
provider, `--sandbox`, `agentshield runtime install`, harness adapters, MIT.

### Docker MCP Gateway

³ [docker/mcp-gateway README](https://github.com/docker/mcp-gateway),
[its security document](https://github.com/docker/mcp-gateway/blob/main/docs/security.md) and
[Docker's MCP Gateway docs](https://docs.docker.com/ai/mcp-catalog-and-toolkit/mcp-gateway/).
Container isolation, `--block-secrets`, `--verify-signatures`, `--block-network`, `--log-calls`,
interceptors, tool-description poisoning listed as out of scope, MIT.

### Agent Guard Check

⁴ [Agent Guard Check README](../packages/check/README.md) and
[What it reads](../packages/check/docs/what-it-reads.md).
