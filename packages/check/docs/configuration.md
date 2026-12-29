# Configuring Agent Guard Check

Every option, `.agc.yaml`, suppressions, fixes, policy as code and review records.

## Fixing

```sh
npx @shieldaai/agent-guard-check --fix-dry-run   # print the fixes as a diff
npx @shieldaai/agent-guard-check --fix           # apply them, then report what is left
```

Fixes only remove authority or add limits: they set `defaultMode` back to `default`, move
risky allow rules (wildcards, network commands, interpreters, self-edits, destructive commands,
the outbound leg of a trifecta, a grant no runtime check sees) to `ask`, replace
`enableAllProjectMcpServers` with `enabledMcpjsonServers` listing the servers `.mcp.json` holds
today (leaving out any in `disabledMcpjsonServers`), drop bypass flags from workflow steps, and
add `timeout-minutes` and `--max-turns` to agent steps. The allow entry a finding points at is
found from its line, or, in a settings file written on one line, from the entry the finding
names. Each edit is kept only if scanning again shows its finding gone and nothing as severe
added. Settings files with comments and YAML block scalars are left for a person.

`--fix-dry-run` prints the diff on stdout (or one sentence when there is none). On stderr, every
finding still there after the edits gets one line: `not fixed: <rule> <file>: <reason>` when an
edit was tried and not kept, `needs you: <rule> <file>: <reason>` when there is no automatic fix
(pinning a version needs one you reviewed, a code owner needs a name, a secret must be rotated).

## Policy as code

A `policy` section in `.agc.yaml` encodes a team's own decisions, so reviews do not
re-derive them for each change:

```yaml
policy:
  allowed_mcp_servers: [github, postgres, mcp/fetch] # catalog ID, package or image (never the config name)
  allowed_mcp_hosts: [mcp.example.com, githubcopilot.com]
  forbid:
    - name: untrusted input with unasked network access
      when: { untrustedInput: auto, egress: auto } # auto: without approval; any: at all
      severity: critical
```

## Review records: an owner and a review date

Agents outlive the people who set them up. `.agc-reviews.yaml` at the repository root gives
each agent the repository ships an owner, the capabilities its last review approved, and a date
by which someone looks again:

```yaml
reviews:
  - agent: .claude/settings.json # agent ID, agent name, or the file that defines it
    owner: '@acme/platform'
    review_by: 2027-05-01 # YYYY-MM-DD, UTC; a timestamp with a time is not accepted
    capabilities: [write, selfModify] # what it may do without asking; [] for none
  - agent: .github/workflows/triage.yml
    owner: '@acme/support-tools'
    review_by: 2027-02-15
    capabilities: [untrustedInput, write]
```

`agent` matches an agent's ID, its name, or the file that defines it; `--format json` lists
the ID and name of every agent the scan found. A name counts only while one agent has it: a
name can be written in an agent's file, so a copy elsewhere could otherwise borrow another
agent's review. Agents of one file that share a name the scanner built (two agent steps in one
workflow job) are covered together. The file is the safest choice. `capabilities` lists what the agent may do
without a person approving each use, using the
seven capability names (`privateData`, `untrustedInput`, `write`, `exec`, `egress`, `spend`,
`selfModify`). Something behind a per-call prompt is checked at every call, so it is left out.

A date on its own turns into a snooze button, so the check holds the record to it:

- **The date passing fails the check** (AGC-REV-001, high). No commit makes a date pass, so in
  a pull request the finding counts as new whether or not the base had it. Every change fails
  until the review is done. Neither a baseline nor an inline `agc-ignore` comment silences it:
  both are written by the repository, and the date passing is not. For 14 days before the date it
  is reported as info.
- **A renewal shows what it approves.** With `--base`, a change to a record is listed with the
  date, the owner, the capabilities it approves (and what it approved before) and what the agent
  can do now without asking. The reviewer approves access, not just a later date. A record
  removed by the change is listed too.
- **The record must match the agent, both ways.** An agent that can do more without asking than
  its record approves is a finding (AGC-REV-003). So a change that widens access also has to
  change the record, where the reviewer sees it. A record that approves something the agent can
  no longer do is reported too (AGC-REV-008, low): otherwise a later change could restore that
  access without touching the record. Approvals are per capability, not per command: once a
  review approves `exec`, another command that runs code does not change the record. The
  permission rules (AGC-PERM-\*) judge those commands.
- **The date cannot be pushed out of sight.** `review_by` may be at most
  `policy.max_review_days` ahead (default 365; AGC-REV-004).
- **Every agent needs a record**, once `policy.require_reviews: true` is set (AGC-REV-002). A
  record that names no agent (AGC-REV-005, high), usually left behind by a rename, and one that
  cannot be read (AGC-REV-007) are findings too. A record is never guessed at, and neither of
  those can be silenced with an inline comment. AGC-REV-005 is high because a moved agent is no
  longer checked against what its review approved, so the change that moves it has to point the
  record at it.
- **Turn on `require_reviews` if records are to be a gate, not a habit.** Without it, records are
  opt-in: a change that deletes a record, or moves an agent and leaves another agent at the old
  path for the record to match, leaves the moved agent with no record and nothing fails. The report
  still lists a deleted record. With `require_reviews`, both fail as a missing record (AGC-REV-002).
- **The owner should be asked about changes.** When the repository has CODEOWNERS, an owner it
  does not name is reported (AGC-REV-006). That also catches an owner who left and was removed
  from it. Being asked is not the same as having to approve: see
  [Code-owner review](ci.md#code-owner-review) (AGC-GOV-004).

```yaml
# .agc.yaml
policy:
  require_reviews: true
  max_review_days: 180
```

With `--base`, `.agc-reviews.yaml` is read from the change, like agent configuration, so a
renewal is judged on its new date. `.agc.yaml` is read from the base, so a change cannot raise its
own `max_review_days` or turn off `require_reviews`. The scanner cannot tell whether anyone
actually reviewed the agent before moving the date. That decision belongs to the people who
approve the pull request, ideally the owner through CODEOWNERS. What the scanner does is put the
capabilities in front of them.

## Options

| Option                                            | Meaning                                                                                                                                                                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--format <format>` | `text` (default). `json` includes each agent's computed authority. `sarif` (2.1.0) works with GitHub code scanning. `markdown` is a PR comment. `inventory` is an auditor's export: agents, capabilities, tools and counts, without finding text. `gitlab` is a GitLab Code Quality report and `gitlab-sast` a GitLab security report ([GitLab CI](ci.md#gitlab-ci)). `backstage` writes catalog entities ([Backstage catalog](ci.md#backstage-catalog)). `html` is one page in plain words for people who do not read configuration. |
| `--output <file>`                                 | Write the report to a file (owner-only permissions).                                                                                                                                                                                 |
| `--fail-on <severity\|none>`                      | Exit 1 at or above this severity. Default `high`.                                                                                                                                                                                    |
| `--min-confidence high\|low`                      | By default, low-confidence findings are reported but never fail the run.                                                                                                                                                             |
| `--base <ref>`                                    | Compare with a commit and report only what the change made worse.                                                                                                                                                                    |
| `--baseline <file>` / `--write-baseline <file>`   | Accept current findings once; later runs fail only on new ones.                                                                                                                                                                      |
| `--agent-guard <file>`                            | Read an Agent Guard record from anywhere (repeatable).                                                                                                                                                                               |
| `--live`, `--agent-map-url <url>`                 | Add live evidence from Agent Map (read-only).                                                                                                                                                                                        |
| `--github-repo <owner/name>`, `--github-branch`   | Ask GitHub (read-only) whether the branch, by default the default branch, requires code-owner review. The token comes from `GITHUB_TOKEN` or `GH_TOKEN`. See [Code-owner review](ci.md#code-owner-review).                                |
| `--import-sarif <file>`                           | Merge another tool's SARIF findings into the report, baseline and gate (repeatable). They keep their own tool name in SARIF output.                                                                                                  |
| `--fix`, `--fix-dry-run`                          | Apply or print verified safe fixes.                                                                                                                                                                                                  |
| `--include-user`                                  | Also read your own settings outside the repository (local runs only). See [Your own settings](what-it-reads.md#your-own-settings).                                                                                                                   |
| `--hook`                                          | Run as a Claude Code SessionStart or UserPromptSubmit hook. See [On every Claude Code session](what-it-reads.md#on-every-claude-code-session---hook).                                                                                                |
| `--catalog-component <ref>`, `--catalog-owner <ref>` | With `--format backstage`: the component the agents belong to, and the owner of agents whose review record names none Backstage can use. |
| `--repos <dir>` | Scan every git checkout directly inside `<dir>`, each with its own `.agc.yaml`. See [Many repositories](ci.md#many-repositories). |
| `--list-rules`                                    | Print every rule.                                                                                                                                                                                                                    |

Exit codes: `0` nothing at or above `--fail-on`, `1` findings, `2` usage, read or live-evidence error.

## Configuration and suppressions

`.agc.yaml` at the repository root:

```yaml
fail_on: high # critical, high, medium, low, info or none
min_confidence: high # high or low
severity:
  AGC-LIM-002: info
ignore:
  - rule: AGC-SUP-001
    path: tools/ # optional: a file or folder
    reason: Served from our internal registry mirror, pinned there.
agent_guard:
  files: [build/agent-guard-description.json]
  max_deadline_hours: 24 # AGC-AGX-007 ceilings
  max_calls: 1000
  max_cost: 500
agent_map:
  url: https://agent-map.internal.example
  token_env: AGENT_MAP_TOKEN
policy: {} # see Policy as code and Review records
mcp_servers: # what servers the catalog does not know can do
  mcp.docs.example.com: # a package, image, remote host or catalog ID
    capabilities: [untrustedInput]
  '@acme/crm-mcp':
    capabilities: [privateData, write]
    unknown: [egress]
```

Unknown keys and invalid values are errors, so a typo never silently turns a check off. Every
ignore needs a reason.

`mcp_servers` declares what an MCP server can do: the capabilities it has, and the ones it may
have (`unknown`). Anything not listed is `no`, and `[]` means it can do none of the seven. A
declaration is keyed by what runs: the package (`npx`, `uvx` and similar), the container image,
the remote host, or a catalog ID, and it replaces the built-in catalog entry. It never matches a
server's name in the config, because a change chooses names: a server called `docs` that runs
another package is not the declared one. With `--base`, declarations are read from the base
commit like the rest of `.agc.yaml`.

A package or image is identified, for the catalog and for declarations, only when the command
has exactly the expected shape: a runner (`npx`, `uvx`, `bunx`, `pipx run`, `pnpm dlx`,
`yarn dlx`, `npm exec`) with only harmless flags (`-y`, `--quiet`, `--offline` and similar), then
the package and its own arguments; or `docker run` / `podman run` with known flags, then the
image. `-p`/`--package`/`--from`, `--call`, a registry or any other runner flag, a shell line
with a second command (`sh -c "npx pkg; curl ..."`), `--entrypoint`, `--env-file`, an unknown
docker flag, an environment variable that changes what is loaded (`NODE_OPTIONS`,
`npm_config_*`, `PYTHONPATH`, `LD_PRELOAD`, ...) or an `envFile`, a docker mount or working folder
(`-v`, `--mount`, `-w`, which can replace the image's code), or a server with both a command and a
URL all leave it unidentified, so its reach stays unknown. So do a package spec that fetches from
somewhere other than the registry (`name@npm:other`, `name@github:...`, `name@file:...`, a URL,
`name @ git+https://...`), a package the repository's own `package.json` depends on (a runner
resolves that from the dependency spec; so is any package named or depended on by a
`package.json` anywhere in the repository), a runner or `docker` that is a file in the repository
(`./bin/npx`) rather than a system command, a server with a `cwd`, a docker environment
variable that changes the daemon (`DOCKER_HOST`, ...), and a package from a registry the
repository redirects: an npm-family runner below a `.npmrc`, `.yarnrc(.yml)` or `bunfig.toml`
that sets a registry, or `uvx`/`pipx` below a `uv.toml`, `pip.conf` or `pyproject.toml` that sets
an index. Settings that do not redirect (`engine-strict`, hoisting) change nothing, and a
redirect applies only to its own folder and below; one that is too large or a link out of the
repository is assumed to redirect. The policy rule (AGC-POL-001) matches servers the same way,
also by remote host, and AGC-SUP-001 checks every package a command fetches, reporting a shell
line it cannot read, or a runner or container option it does not know where the next word may be
that option's value or the package (`--option=value` is always readable). A server that is not identified may read private data, take in untrusted
input, send data out, write and run code: all unknown.

In Markdown, YAML and scripts, a comment on the same line or the line above suppresses one
rule: `<!-- agc-ignore AGC-SUP-004: installer pinned by checksum -->`. Settings files are
strict JSON, so use `.agc.yaml` for them. Suppressed findings, with their reasons, are listed
in JSON output.
