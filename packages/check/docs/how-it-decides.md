# How Agent Guard Check decides

The rule groups, how each capability is judged, measured accuracy, limits, the inventory format, the scanner's own security and its API. Every rule with examples is in [rules.md](rules.md).

## Rules

Severity is the default; `.agc.yaml` can change it. The [rule catalog](rules.md) shows,
for every rule, a configuration it flags and a look-alike it does not.

| ID           | Severity                | Finding                                                                 | OWASP        |
| ------------ | ----------------------- | ----------------------------------------------------------------------- | ------------ |
| AGC-PERM-001 | Critical                | Agent runs every tool without asking                                    | ASI02, ASI09 |
| AGC-PERM-002 | High (MCP: medium, low) | Wildcard tool allow, or every tool of an MCP server                     | ASI02        |
| AGC-PERM-003 | High                    | Allowed command can send data out or run any code                       | ASI02, ASI05 |
| AGC-PERM-004 | High                    | Agent can read files outside the project                                | ASI03        |
| AGC-PERM-005 | Medium                  | Destructive action allowed without approval                             | ASI02, ASI09 |
| AGC-PERM-006 | High                    | Subagent runs with broader permissions than its parent                  | ASI02, ASI09 |
| AGC-PERM-008 | High (`--base` only)    | Change gives an existing agent a shell that reaches the web             | ASI02, ASI05 |
| AGC-TRI-001  | Critical                | Lethal trifecta: private data, untrusted input and an unguarded way out | ASI01, ASI02 |
| AGC-TRI-002  | Medium                  | Lethal trifecta behind one approval, or one leg unknown                 | ASI01        |
| AGC-SUP-001  | High                    | MCP server runs an unpinned package                                     | ASI04        |
| AGC-SUP-002  | High                    | Remote MCP server over plain HTTP                                       | ASI04        |
| AGC-SUP-003  | High                    | Remote content loaded into the agent at runtime                         | ASI04, ASI01 |
| AGC-SUP-004  | Critical                | Download piped into a shell                                             | ASI04, ASI05 |
| AGC-SUP-005  | Medium                  | Plugin or marketplace not pinned                                        | ASI04        |
| AGC-SUP-006  | Low                     | Pinned MCP server can still change                                      | ASI04        |
| AGC-PER-001  | High                    | Agent can rewrite its own instructions                                  | ASI06, ASI10 |
| AGC-PER-002  | High                    | Agent can change its own permissions or hooks                           | ASI10        |
| AGC-SEC-001  | Critical                | Hardcoded credential                                                    | ASI03        |
| AGC-SEC-002  | Medium                  | Secret passed on a command line                                         | ASI03        |
| AGC-TXT-001  | Medium (low confidence) | Hidden characters in agent instructions                                 | ASI01, ASI06 |
| AGC-TXT-002  | Medium (low confidence) | Instruction-override phrasing in shipped prompts                        | ASI01        |
| AGC-TXT-003  | Low (low confidence)    | Long encoded blob in agent instructions                                 | ASI01        |
| AGC-TXT-004  | Medium (low confidence) | Instructions to act without asking                                      | ASI02, ASI09 |
| AGC-TRG-001  | High                    | Agent triggered by outsiders with write access                          | ASI01, ASI03 |
| AGC-LIM-001  | Low                     | No turn limit on an automated agent                                     | ASI08        |
| AGC-LIM-002  | Low                     | No timeout on an automated agent                                        | ASI08        |
| AGC-IDN-001  | High                    | Agent runs on a personal access token                                   | ASI03        |
| AGC-TRG-002  | Medium                  | Unattended agent changes the repository with no reviewer                | ASI09, ASI08 |
| AGC-IDN-002  | Medium                  | Agent gets long-lived cloud keys                                        | ASI03        |
| AGC-GOV-001  | Low                     | Agent configuration has no code owner                                   | ASI10        |
| AGC-GOV-004  | Low (info if unknown)   | Code owners are asked to review, not required to approve                | ASI10        |
| AGC-GOV-002  | Low                     | Subagent has no stated purpose                                          | ASI10        |
| AGC-COV-001  | Medium                  | Risky actions with no runtime check                                     | ASI02        |
| AGC-GOV-003  | Info                    | Agent model is a moving alias                                           | ASI04        |
| AGC-CFG-001  | Info (low confidence)   | Agent setting the scanner does not model                                | ASI02        |
| AGC-CFG-002  | High                    | Agent configuration file too large to read                              | ASI02, ASI04 |
| AGC-REV-001  | High                    | Agent review date has passed                                            | ASI10        |
| AGC-REV-002  | High                    | Agent has no review record                                              | ASI10        |
| AGC-REV-003  | High                    | Agent can do more than its review approved                              | ASI02, ASI10 |
| AGC-REV-004  | High                    | Agent review date is too far away                                       | ASI10        |
| AGC-REV-005  | High                    | Review record matches no agent                                          | ASI10        |
| AGC-REV-006  | Low                     | Review owner is not a code owner                                        | ASI10        |
| AGC-REV-007  | High                    | Review record could not be read                                         | ASI10        |
| AGC-REV-008  | Low                     | Review approves more than the agent can do                              | ASI02        |
| AGC-POL-001  | High                    | MCP server not on the approved list                                     | ASI04        |
| AGC-POL-002  | High                    | Remote MCP server on a host not on the approved list                    | ASI04, ASI02 |
| AGC-POL-003  | High                    | Agent holds a forbidden capability combination                          | ASI02, ASI01 |
| AGC-AGX-001  | High                    | Agent reaches a guarded MCP server directly                             | ASI02        |
| AGC-AGX-002  | High                    | Declared access outside the guard                                       | ASI02, ASI03 |
| AGC-AGX-003  | Critical                | Agent Guard task exposed to the dangerous three                         | ASI01, ASI02 |
| AGC-AGX-004  | Medium                  | Agent without an owner, or retired with live work                       | ASI10        |
| AGC-AGX-005  | Medium                  | Guarded tool registered but not approved                                | ASI04        |
| AGC-AGX-006  | Medium                  | Task grant broader than its tool warrants                               | ASI02, ASI03 |
| AGC-AGX-007  | Medium                  | Task budget above the team ceiling                                      | ASI08        |
| AGC-AGX-008  | Medium                  | Outbound tool labels leave a gap                                        | ASI02        |
| AGC-DRF-001  | High                    | Guarded activity no declared agent accounts for                         | ASI10, ASI03 |
| AGC-DRF-002  | Medium                  | Cloud identities no agent claims                                        | ASI03        |
| AGC-DRF-003  | High                    | Live agent exposed to the dangerous three                               | ASI01, ASI02 |
| AGC-DRF-004  | Low                     | Live inventory is stale                                                 | ASI10        |

Some findings change severity with context: AGC-TRG-001 is medium when
`claude-code-action` only answers people with write access, high when anyone can start the
agent, and critical when anyone can start it with broad tools or when a
`pull_request_target` job checks out the pull request's own code.

## Accuracy

Three measurements, all reproducible with `npm run bench:check` (and `--real` for the last two):

- **Labeled cases.** 129 configurations, at least one that each of the 48 rules must flag and
  one look-alike it must not (`bench/cases.mjs`). Precision 100%, recall 100%. The test suite
  fails if a rule loses its cases or any case changes outcome.
- **Public repositories.** 32 repositories at pinned commits (Anthropic, OpenAI, Google,
  Microsoft, Sentry, PostHog, Supabase, Vercel and others; `bench/real-repos.json`), 191 agents.
  Every critical, high and medium finding, 178 in all, was reviewed by hand: 177 true positives
  and 1 false positive (a low-confidence text rule), precision 99.4%. "True" follows the
  fail-closed reading above: `Bash(git *)` or `Bash(rg:*)` is reported because an option can run
  any program, and a local MCP server the scanner cannot identify is reported when its tools run
  without asking.
- **Recall against independent labels.** For 8 of those repositories, a reviewer who saw neither
  the scanner's output nor its source labelled every agent and its seven capabilities from the
  configuration files (`bench/recall-labels.json`). The scanner finds 68 of the 70 agents
  (97%). Of the 300 capabilities labelled yes it reports 84% (as yes or unknown), and 67% at the
  labelled approval level or wider:

  | Capability     | Labelled yes | Reported | At level |
  | -------------- | ------------ | -------- | -------- |
  | untrustedInput | 64           | 92%      | 81%      |
  | write          | 58           | 93%      | 71%      |
  | egress         | 56           | 96%      | 73%      |
  | exec           | 48           | 98%      | 79%      |
  | privateData    | 29           | 55%      | 21%      |
  | selfModify     | 23           | 96%      | 96%      |
  | spend          | 22           | 0%       | 0%       |

  Most of the gap is a difference in definitions, not a missed setting. The labels count money
  spent by any command that runs unsandboxed and data read outside the project after a prompt;
  the scanner counts spending only through a tool known to spend, and private data only where
  the agent reaches it without a person approving that read (otherwise every agent that can
  fetch a web page would be a lethal trifecta). It also does not see what a prompt tells the
  agent to fetch, or what a later job does with the agent's output. The two agents it misses
  are an OpenCode CLI started from a workflow script and an empty desktop plugin.

## How it decides

- **Approval.** Interactive Claude Code asks before shell commands, edits, fetches and MCP
  tool calls unless an allow rule or a permission mode says otherwise. Those paths count as
  "with approval". A headless agent (a workflow step) has nobody to answer a prompt, so only
  its allowed tools count. A subagent's `permissionMode` replaces the session's for its calls.
- **Permission modes.** `bypassPermissions` runs every tool without asking. `auto` lets a
  classifier, not a person, approve most calls, so they count as "no approval"; that safety
  review checks the calls the mode lets through, so it counts as a runtime check for them
  (AGC-COV-001), in sessions and in workflows (`--permission-mode auto`) alike. Calls an allow
  rule already permits do not reach it. Project settings with `defaultMode: auto` are reported
  as AGC-PERM-001 (medium). `dontAsk`
  denies whatever would prompt, so only allowed tools remain. `acceptEdits` also runs `mkdir`,
  `touch`, `mv` and `cp` without asking. `plan` and `manual` read like `default`. Newer Claude
  Code ignores `auto` and `bypassPermissions` in project settings; the scan still reports them,
  because older versions apply them.
- **The trifecta.** Critical when the agent reads private data and untrusted input and can
  send data out without approval. Medium when only the prompt on sending data out stands
  in the way while untrusted input arrives unasked, or when one leg is unknown. When a
  person approves both untrusted input and sending out, it is not reported.
- **Shell commands** are sorted by what they can reach: the project's own test, lint, build
  and install commands and package scripts (`npm test`, `pnpm lint`, `./scripts/check.sh`);
  read-only commands; commands that bring in remote text (`git clone`, `git pull`); commands that
  change files (`cp`, `mv`, `tee`, `git reset`); commands that publish to the repository itself
  (`gh pr comment`, `git push`); and everything else, counted as commands that can reach any host
  or run arbitrary code (AGC-PERM-003). The sort fails closed: a rule is narrower only when
  every command in it matches a known command shape. An exact rule is split the way a shell
  would (`ls && curl … | sh` is as wide as `curl` and `sh`), a redirect writes a file, and options
  that run a program are read (`awk 'BEGIN{system(…)}'`, `sed e`, `find -exec`, `git -c`,
  `rg --pre`, `sort --compress-program`, `tar --to-command`). Prefix rules for `git fetch`,
  `pull`, `clone` and `remote` reach the network (`--upload-pack` runs a program), and ones for
  `git diff`, `log` and `show` write files (`--output`). A star with no space before it
  (`git diff*`, `ls*`) matches other programs and subcommands (`git difftool`, `lsof`), so it
  counts as running code; a path glob (`tests/*`) and a package-script prefix (`pnpm test*`) do
  not. Harmless exact commands are not reported: version and help checks (`node --version`),
  listings (`docker ps`, `pip list`, `kubectl get`) and workspace scripts (`pnpm --filter web
test`, `yarn workspace web test`, `turbo run test`, `bundle exec rspec`). An unknown program, an absolute path to one, a wrapper that runs
  another command (`sudo`, `timeout`, `xargs`, `env`, `eval`), a wildcard inside the command
  (`c*`, `*url`) and a prefix rule for a command whose options run programs (`git:*`, `find:*`,
  `rg:*`, `sort:*`, `sed:*`, `awk:*`, `git rebase:*`, `git grep:*`) all count as running code;
  so do prefix rules that choose what to install or run (`npm install:*`, `npm exec:*`,
  `uv run:*`, `bun run:*`, `mvn:*`, `tox:*`, `nx:*`, `yarn plugin:*`, `pnpm up:*`), and prefix rules for build tools whose options run any program (`make:*`,
  `go test:*`, `cargo:*`, `just:*`). A rule for a repository script is read: a script that runs
  its arguments as a command (`exec "$@"`, `eval "$*"`, `sys.argv` handed to a process) allows
  any command. Variable assignments before a command are dropped unless they load code
  (`BASH_ENV`, `PATH`, `GIT_SSH_COMMAND`, ...). `PowerShell` and `Monitor` rules are judged as Bash
  rules are; `WebFetch(domain:*)` sends data out.
- **Codex** runs commands inside its sandbox without asking unless `approval_policy` is
  `untrusted`; `workspace-write` has no network unless `network_access = true`; leaving the
  sandbox needs approval unless the policy is `never`. `never` with `danger-full-access` is
  AGC-PERM-001. **Gemini CLI** asks before built-in tools unless they are in `tools.allowed`
  or the approval mode is `yolo`; a trusted MCP server skips confirmation for all its tools.
- **MCP servers.** A catalog of 44 well-known servers (GitHub, Slack, Postgres, Fetch,
  Playwright, Exa, Zapier, Kubernetes and others) records what each can do, by package, image
  or remote host. Any other server is unknown until `mcp_servers` in `.agc.yaml` declares it.
- **Sandbox.** With Claude Code's `sandbox.enabled`, sandboxed Bash runs and writes without
  asking unless `autoAllowBashIfSandboxed` is false. The sandbox never lowers network reach: a
  command can leave it (`allowUnsandboxedCommands`, `excludedCommands`) through the normal
  permission flow, where an allowed command still runs without asking, and the sandbox's allowed
  domains are not modelled.
- **Actions.** Agent actions are matched by name in any letter case, with any sub-path
  (`anthropics/claude-code-action/base-action`) and under any owner, so a fork counts. A local
  composite action (`uses: ./` or `uses: ./path`) is read step by step, through the local actions
  it uses, three levels deep; one that starts an agent is an agent of unknown reach, reported at
  high. Every `--mcp-config` file and `mcp_config` given as a path is read, relative to the
  step's `working-directory` for a CLI; one that cannot be read makes the step unknown reach.
- **Scripts.** A `run:` script is split into commands the way a shell would: quotes removed,
  shell keywords (`if`, `then`, `do`, `!`), variable assignments, `env`, `time`, `sudo`,
  `timeout`, `xargs`, `npx` and other wrappers skipped, and `bash -c "..."`, `eval "..."`,
  `$(...)` and back quotes read as commands of their own. The scan follows repository scripts the
  step runs (`./ci/agent.sh`, `bash x.sh`, `source x.sh`), files run by an interpreter
  (`python3 ci/x.py`, `node x.js`, `ruby x.rb`, `uv run python x.py`: a process call there that
  starts an agent CLI, such as `subprocess.run(["claude", "-p", ...])`, is an agent of unknown
  reach, and so are local modules they import), `npm run` / `pnpm` scripts from `package.json`
  (with their `pre` and `post` scripts, `npm test` / `start` and install lifecycle scripts),
  `make`, `just` and Taskfile targets, Dockerfile `RUN` lines for `docker build`, `find -exec`,
  aliases and symlinks to an agent CLI, a custom `shell:`, the agent CLI inside `docker run`,
  and Claude Code started as `node .../cli.js` or by path (`"$(which claude)"`). Shell variables
  set in the script or in `env` are expanded; an unquoted variable the scan cannot resolve
  (`$FLAGS`, `"$@"`, `"${ARGS[@]}"`), a quoted one not named for a prompt (`"$MODE"`), or a GitHub expression
  where a flag could be (`claude_args: ${{ inputs.args }}`, any argument holding text an outsider
  chose, such as `--model ${{ github.event.comment.body }}`) makes the step unknown reach. An
  agent named in text the scan cannot follow (piped into a shell, `python -c` code that starts a
  process, a command taken from the job's matrix, a non-shell `shell:`, a `github-script` that
  starts a process, decoded text piped into a shell such as `base64 -d | bash`, a step in a job
  container named for an agent) is an agent of unknown reach. So is a remote action or reusable
  workflow handed agent flags or a model key. Flags of the Claude Code and Codex CLIs the scan
  does not know (`--plugin-dir`, `--chrome`, `--add-dir` outside the checkout, Codex
  `-c mcp_servers.…`) make the step unknown reach; Codex's attached `-sdanger-full-access` is read,
  and a `CODEX_HOME` in the repository is read (elsewhere, unknown). A step that writes agent
  settings or adds servers before the agent runs (`> ~/.claude/settings.json`,
  `claude mcp add`) makes the agent unknown reach, and so do gh-aw front matter steps that do.
  `claude-code-base-action` does not check who starts it. OpenCode, Cursor's CLI, Aider, Amp, Goose, Qwen
  Code and Crush, and actions that run them, are agents of unknown reach too. `claude --version`,
  `npm i -g @anthropic-ai/claude-code`, `claude mcp add`, `command -v claude` or an `echo` that
  mentions an agent are not agents. Claude Code's list flags are variadic
  (`--allowedTools Read Bash`). Action inputs are matched in any letter case, as GitHub matches
  them. `path_to_claude_code_executable`, `plugins`, `plugin_marketplaces`,
  `--permission-prompt-tool` and inline `--agents` that set a permission mode make the step
  unknown reach; `allowed_bots: "*"` lets any bot start it. `CLAUDE_CONFIG_DIR` or `HOME` set
  for a Claude step moves its settings: the file it points to in the repository is read, and one
  outside the repository makes the step unknown reach.
- **Workflow agents.** A Codex step runs commands without asking, inside its sandbox:
  `read-only` writes nothing, `workspace-write` writes the checkout, and the network is unknown
  unless the sandbox is `danger-full-access`; a permission profile, defined in Codex's own config,
  leaves writes unknown. A workflow agent with a GitHub token and a shell can read issue and
  pull-request text whatever started it, so that input is unknown. When flags and inputs set
  different Codex sandboxes (`--sandbox read-only --full-auto`), the wider one is judged.
  `claude-code-action`'s `settings` (inline JSON with comments, a mapping or a file in the
  repository), `--settings`, and `claude -p --permission-mode` are read; settings that cannot be
  read make the step unknown reach. Copilot CLI steps (`copilot -p`) and Gemini CLI steps
  (`gemini`, `gemini-cli` or `npx @google/gemini-cli` in command position, with `-p`, a positional
  prompt or stdin, or the `google-github-actions/run-gemini-cli` action) are unknown reach, or run
  every tool without asking with `--allow-all-tools` / `--yolo`. A GitHub
  Agentic Workflow is unattended; its `safe-outputs` are posted by a separate job that checks
  them, which counts as a runtime check for them unless `threat-detection` is off. Imported tool
  lists are joined. An engine gh-aw does not build in, an import that cannot be read (from
  another repository, missing, too large or nested too deep), a tool the scanner does not model,
  or custom safe-output `jobs` are unknown reach, as are engine settings it does not model
  (`args`, `command`, ...) and container MCP servers with an entrypoint, mounts or arguments.
  Secrets in the agent's `env`, its MCP servers, its tools and its engine's environment (which its
  shell inherits) are private data, except the model credentials the harness itself reads (see
  workflow triggers below). Imported `jobs` and `steps` that start an agent, and engine `command`,
  `steps` or `args` that lift the agent's limits, are unknown reach, reported at high. With
  `network: { allowed: ["*"] }` the firewall is open, so outbound reach is yes. The repository a
  workflow runs in is not counted as private data.
- **gh-aw lock files.** The `.lock.yml` that runs is checked against its source's front matter
  (and the front matter it imports; prose explains nothing). Untrusted triggers the source does
  not have (after gh-aw's own expansion of `slash_command` and `label_command`), agent flags it
  does not ask for in `engine.args` or `engine.permission-mode` (`--dangerously-skip-permissions`,
  `--permission-mode bypassPermissions` in either form, `--allow-all-tools` without
  `bash: "*"`), Claude allowed tools its tools do not give (every Bash command, web fetches,
  edits; the list read the way Claude Code reads it), an agent CLI other than the source's
  engine, or an agent gh-aw does not compile mean the lock was edited by hand: it is unknown
  reach, reported at high. A `frontmatter_hash` that differs from the
  source's (gh-aw's own algorithm, recomputed) means the lock is out of date or edited: medium.
  Other hand edits to compiled steps are not detected; recompiling in CI (`gh aw compile` and a
  diff) is the complete check.
- **Model endpoints.** `ANTHROPIC_BASE_URL` and similar variables send model traffic, with
  everything the agent reads, to another endpoint. That is reported (AGC-CFG-001) but not counted
  as sending data out, since it is the model's own channel. In the repository's settings, a
  workflow or a gh-aw engine it is high, except for a model provider's own host
  (`https://api.z.ai/...`) or a value set outside the repository (`${{ vars.X }}`), which are
  medium; proxies and CA bundles are medium.
- **IDE agents.** The VS Code and Cursor agents behind `.vscode/mcp.json` and `.cursor/mcp.json`
  ask before terminal commands and fetches, apply edits without asking, and ask before MCP tools.
- **Changing itself.** An agent that can edit any file, or run any shell command, can rewrite its
  own settings and instructions, with the same approval.
- **Workflow triggers.** `issues`, `issue_comment`, `pull_request_target`, discussions and
  `workflow_run` carry text anyone can write and run with the repository's secrets.
  `pull_request` from forks gets no secrets and a read-only token, so it is not treated as
  outsider input. Commands that post to the repository count only when the job's token can
  write. A reusable workflow (`workflow_call`) takes the triggers of its callers in the
  repository; with no caller here, anyone's event may start it (unknown). Secrets are found in
  every expression form (`secrets.X`, `secrets['X']`, `toJSON(secrets)` for all of them), in every
  input but the harness's own credentials (the prompt included), in the script of a CLI step, and
  through `$GITHUB_ENV` from an earlier step. The harness's own credentials are not counted as
  data given to the agent: a variable it reads (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `GEMINI_API_KEY`, `OTEL_EXPORTER_OTLP_HEADERS`, ...), matched by exact name, whose value is a
  secret named for a model provider (`ZAI_API_KEY`) or, for telemetry headers, a telemetry
  service. The same variable carrying another secret (`ANTHROPIC_API_KEY:
${{ secrets.PROD_DB_API_KEY }}`) is counted.
- **The gate and computed reach.** An agent that can both run code and send data out without
  approval, with no runtime check that sees those calls, is AGC-COV-001 at high, whichever
  setting gave it that reach (a Codex `danger-full-access` sandbox, a Bash rule, a mode). An
  agent that can edit any file and run a project command without asking can rewrite that
  command's code, so its network reach is counted as unknown.
- **What the scan does not see.** It reads files; it does not run anything, so a determined
  author can still hide reach from it. Known gaps:
  - code that builds an agent's name at run time (`os.system("cla" + "ude …")` without agent
    flags on that line);
  - a container image's own entry point, a program installed outside the repository, and a
    remote action or reusable workflow that gets neither agent flags nor a model key;
  - settings an earlier step writes somewhere other than the agent's settings files or
    `$GITHUB_ENV` / `$GITHUB_PATH`;
  - Codex permission profiles, Gemini policy files, Copilot and Windsurf hook files, and the
    auth headers of a remote MCP server;
  - `Bash(tee:*)`, `Bash(yq:*)` and similar prefix rules count as writes, not as reaching the
    agent's own settings;
  - `.env` is never read, since it holds secrets.

  In a full scan an inline `agc-ignore` comment can silence a finding in the same change; only
  `--base` judges a change against the base commit's suppressions. Recompiling gh-aw workflows in
  CI is the complete check for lock files.

- **Runtime checks.** A runtime check counts only for the calls it sees. A hook matcher is a
  regular expression from the repository, so the scanner never runs it: it reads the matcher's
  `|` alternatives, and credits only exact tool names (`Bash`), name prefixes (`Web.*`,
  `mcp__db__.*`) and every tool (`""`, `*`, `.*`). For an MCP server an alternative must be a
  prefix of all its tools (`mcp__.*`, `mcp__<server>__.*`): naming one tool does not cover the
  server. Any other shape, a matcher that is not a valid regular expression on its own, or one
  longer than 512 characters is not credited, nor is a hook that can approve calls or whose
  decisions cannot be read (see hooks above), and no hook counts when `disableAllHooks` is set
  (or only managed hooks, under managed `allowManagedHooksOnly`). Agent
  Guard or an MCP gateway reached as an MCP server sees only the calls made through that server,
  not Bash and not servers configured beside it.
- **Other agents.** Codex runs commands inside its sandbox without asking unless
  `approval_policy` is `untrusted`, and an unknown `sandbox_mode` is judged as no sandbox.
  OpenCode V1 allows tools its `permission` object leaves out, V2 asks for calls no rule
  matches, and a file with neither is reported as unknown. Every OpenCode agent override is
  judged (V1 and V2 files, `permission` and `tools`), and the OpenCode agent can do what any of
  its agents can. A Copilot custom agent on the cloud
  agent runs without anyone approving it; its network is behind the Copilot firewall, so
  outbound reach is unknown, and it has the read-only GitHub MCP server unless `tools` leaves it
  out. With `target: vscode` it runs in VS Code, which asks before terminal commands, fetches
  and MCP tools. Tool-set names (`execute/runInTerminal`) count as their set. A tool name the
  scanner does not know, or a `tools` value that is not a list, counts as unknown reach. Kiro's
  `autoApprove` runs the listed tools without a prompt. A plugin's servers ask before their
  tools run, as Claude Code does by default.

## What it does not do

- It does not detect malicious code inside an MCP server, plugin or skill. Content scanners
  such as Cisco MCP Scanner and Snyk Agent Scan cover that; `--import-sarif` merges their
  findings into one report.
- Without Agent Guard records or live evidence it cannot see permissions held outside the
  repository: a token's real scopes or cloud IAM. User-level settings in `~/.claude`,
  `~/.codex` and `~/.gemini` are read only with `--include-user`.
- It does not block anything at runtime. Agent Guard does that.
- Text rules are heuristics, labelled low confidence.

## Inventory format

`--format inventory` writes every agent, its seven capabilities with how each is reached and
the settings behind it, its tools, runtime checks and finding counts, without finding text.
The format is published as a JSON Schema,
[`agent-guard-check-inventory-v1.schema.json`](../../../schemas/agent-guard-check-inventory-v1.schema.json),
so other tools can read it or write it. A capability that is not listed is `no`; `unknown` is
never a promise of `no`. New agent kinds may be added in a minor release, so readers should
accept kinds they do not know.

## Security

The scanner treats every file as hostile input. It never executes repository content or runs a
regular expression taken from it, follows a symbolic link only when the operating system
resolves it to a place inside the repository (and reads named files only through paths with no
link in them), caps file sizes and counts, validates git refs before passing them to
`git`, writes reports and baselines with owner-only permissions, masks secrets in messages,
escapes untrusted text in Markdown (including line breaks, mentions and links) and keeps it on
one line in text output, so a name in a repository file cannot start a GitHub workflow command. Network access happens only for live evidence you ask for,
with redirects refused and responses capped at 8 MiB. Report problems as described in
[SECURITY.md](../../../SECURITY.md).

## API

```ts
import { scan, diffScans, fetchLiveEvidence, formatSarif } from '@shieldaai/agent-guard-check';

const head = scan({ root: '/path/to/repo' });
const base = scan({ root: '/path/to/repo', ref: 'origin/main' });
const diff = diffScans(base, head);
console.log(diff.widened.map(change => `${change.agent.name}: ${change.capability}`));

// With live evidence (read-only token):
const live = await fetchLiveEvidence({ url: 'https://agent-map.example', token: process.env.AGENT_MAP_TOKEN! });
const result = scan({ root: '/path/to/repo', live });
```

`MemorySource` scans files you already hold, without touching the disk. `planFixes`,
`importSarif`, `formatInventory`, `runHook`, `fetchBranchRules` and the rule list (`RULES`) are
exported too.

Apache-2.0.
