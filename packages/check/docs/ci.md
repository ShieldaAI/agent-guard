# Agent Guard Check in CI and in your editor

Pull-request mode, the GitHub Action, pre-commit, the container, and the plugin, MCP server and skill for coding agents.

## Pull requests: report only what got worse

```sh
npx @shieldaai/agent-guard-check --base origin/main --format markdown
```

With `--base`, the files at that commit are read with `git` (nothing is checked out) and
compared with the working tree. The report lists capabilities that grew (from `no` to `yes`,
or from "with approval" to "no approval") and findings that are new. A finding whose severity
rose counts as new, and so does a new finding that the same change silences with an inline
`agc-ignore` comment. The exit code depends on new findings only, so existing debt does not
block unrelated changes.

The change under review does not set its own gate: `.agc.yaml`, and a `--baseline` file inside
the repository, are read from the base commit. An edit to either takes effect once it is merged,
and the scanner notes on stderr that the file differs.

### GitHub Action

```yaml
name: Agent config
on: [pull_request, merge_group]
permissions:
  contents: read
  pull-requests: write # for comment: true
  security-events: write # for sarif: true
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: ShieldaAI/agent-guard/packages/check/action@<commit>
        with:
          comment: true
          sarif: true
```

On pull requests the action compares with the base commit by itself, writes the Markdown
report to the job summary, optionally uploads SARIF to code scanning and keeps one pull-request
comment up to date. It runs an exact package version (input `version`, default `1.7.0`),
from a folder outside the checkout and with the public npm registry, so a `node_modules` or
`.npmrc` committed in the pull request cannot replace the scanner.
Inputs: `path`, `fail-on`, `base`, `baseline`, `agent-guard-files`, `sarif`, `comment`,
`github-rules`, `version`.

`merge_group` runs the check again in a merge queue, on the commit that will land, compared with
the queue's base commit. It catches two pull requests that are fine alone but not together, such
as one that adds a database MCP server and another, checked before the first merged, that adds
`WebFetch`. If the check is required and the repository uses a merge queue, the queue waits for
it, so the trigger is needed there. The pull-request comment is skipped in the queue. Without a
merge queue, `merge_group` never fires; "Require branches to be up to date" in branch protection
covers the same case.

#### Code-owner review

A CODEOWNERS entry only requests the owner's review. The approval becomes required when a ruleset
or branch protection rule for the branch turns on "Require review from Code Owners". Without it, a
pull request that widens `.claude/settings.json` merges with any approval, or with none on a branch
that requires no reviews. The two settings live in different places, so a review of one rarely
shows the other.

With `--github-repo`, the scanner asks GitHub which rules apply to the branch and reports
AGC-GOV-004 when CODEOWNERS gives an owner to a file that defines an agent and nothing requires
that owner's approval. CODEOWNERS is read as GitHub reads it: the last matching line decides. On a pull request it is reported only when the change widens what an agent can
do, adds an agent or edits a review record: the change the owner should have had to approve. The
action does this by default with the workflow's own token (`github-rules: false` turns it off).

- Active rulesets, from the repository or the organization, can be read by anyone who can read the
  repository. Rulesets in "evaluate" mode enforce nothing and do not count.
- Classic branch protection settings need admin access to read, and the Actions token cannot have
  it. A branch with classic protection and no ruleset requiring code owners is reported at info:
  the scanner cannot tell. A ruleset reads the same for everyone.
- Who may bypass a rule counts too: anyone on that list can merge without the owners. The bypass
  list of a ruleset, and whether classic protection applies to admins, are readable with admin
  access only. Every rule that requires code owners applies at once, so only an actor on every
  list gets through. When the token can read the lists and one actor is on all of them,
  AGC-GOV-004 reports who (low). When it cannot read them, or the lists share no actor but a
  person could be on each through a team or role, nothing is reported for the bypass.
- If more rules apply than the scanner reads (ten pages), or GitHub does not say how a protected
  branch is protected, the answer is "cannot tell" (info), never "not required".
- If GitHub cannot be reached, or refuses the token, the scan warns on stderr and goes on without
  this rule.

### pre-commit

```yaml
repos:
  - repo: https://github.com/ShieldaAI/agent-guard
    rev: <release tag or commit>
    hooks:
      - id: agent-guard-check
```

The hook runs with `--base HEAD` when agent configuration is staged.

### Container

```sh
docker build -f packages/check/Dockerfile -t agent-guard-check .
docker run --rm --network none -v "$PWD:/repo:ro" agent-guard-check
```

The image runs as an unprivileged user and needs no network.

## Other agents: plugin, MCP server and skill

The [Agent Guard Check plugin](../../../plugins/agent-guard-check) packages the skill and the MCP
server for Claude Code, Codex and Antigravity:

```text
/plugin marketplace add ShieldaAI/agent-guard
/plugin install agent-guard-check@shielda
```

`agent-guard-check-mcp` is a read-only MCP server (stdio) so an agent can check its own
configuration before it changes it. It scans one root fixed at start-up and never leaves it.
`agent-guard-check --mcp [root]` starts the same server through the default bin (with `--mcp` as
the first argument); MCP registries list it as `io.github.ShieldaAI/agent-guard-check`. A client
that installs it from a registry runs `npx` in your project, where the project's `.npmrc` and
`node_modules` can change which package runs; the plugin's launcher avoids that, so prefer the
plugin when you check repositories you did not write.

```json
{
  "mcpServers": {
    "agent-guard-check": {
      "command": "npx",
      "args": ["-y", "-p", "@shieldaai/agent-guard-check@1.7.0", "agent-guard-check-mcp", "."]
    }
  }
}
```

The scanner reports that configuration as AGC-SUP-006 (low), as it does any pinned npx server:
it cannot see from the config that this package pins its only two dependencies exactly and that
neither has dependencies of its own. To have the lockfile fix it anyway, add the package to your
dev dependencies and start it with
`"command": "npx", "args": ["--no-install", "-p", "@shieldaai/agent-guard-check", "agent-guard-check-mcp", "."]`.

Tools: `scan_agent_config`, `check_agent_config_change` (compare with a git ref) and
`explain_agent_rule`. A Claude Code skill that tells the agent when to run the check is in
[`skill/agent-guard-check/SKILL.md`](../skill/agent-guard-check/SKILL.md).
