# Releasing the npm packages

Seven ESM workspaces (core, MCP, scenarios, adapters, executor, Agent Map, Check) are versioned together under `@shieldaai`;
the private viewer and Python Cartography are not published. Gates: [release notes](releases/1.10.0.md),
root [release state](../release-state.json) (do not publish while blocked), [support and limits](support-and-limits.md).

## Checklist

1. Confirm publishing rights in the npm `shieldaai` organization. Never put a token in the repository.
2. Update the version in the root, all seven package and the private viewer manifests, and internal
   dependency versions together. Set `publishConfig.tag` to `latest` (stable) or `alpha`.
   Never publish changed source under an existing version. The check's pinned version moves too:
   the Action, the skill, the pre-commit hook, the README, `packages/check/server.json` and the
   plugin in `plugins/agent-guard-check` (its three manifests, the skill, the README and
   `VERSION` in `scripts/start-mcp-server.mjs`), and its skills-only copy in `plugins/agent-guard-check-skill` (manifest, its own `SKILL.md`, and the README regenerated with `readmeFor`). `scripts/plugins.test.mjs` and
   `packages/check/test/release.test.mjs` fail until every pin matches.
3. Run the checks and pack; tarballs in `artifacts/` hold only JS, declarations, metadata, README, license.
4. In the same release pull request, set `release-state.json` to `schemaVersion: 1`, the exact `version`,
   `status: "approved"`, an empty `blockers` array and nonempty `evidence`. One pull request per release:
   `npm publish` is still blocked by the preflight until this file approves the version, and nothing is
   published until step 5 holds.
5. Merge, then require CI and CodeQL to pass on the exact merged commit before publishing. If they fail,
   fix forward in a new pull request; do not publish from a commit whose checks failed.
6. Publish one package at a time in the order below. Before the next one, wait for the version to
   appear and verify its `gitHead`, registry integrity and package bytes. Never use `--ignore-scripts` to bypass publish hooks.
7. Install the exact versions from the registry into a clean project, then tag and create the GitHub release.
8. After npm serves the new version: push the version tag to the standalone Action repository,
   move `plugin-stable` to the release commit, and for OpenAI upload the archives from
   `npm run pack:plugins`. Anthropic's directory and Antigravity read the plugin folder from
   GitHub. The MCP Registry needs nothing: publishing the GitHub release starts
   `.github/workflows/mcp-registry.yml`, which waits for npm and publishes
   `packages/check/server.json` with the repository's OIDC token. To publish an existing release
   by hand: `gh workflow run mcp-registry.yml -f version=<version>`.

Release notes link the release pull request and its CI run; add the merged commit's CI run in the GitHub release. If you publish from CI, use npm trusted publishing with `--provenance` so each package carries a signed statement of the commit it was built from. No workflow holds a publishing token except, while npm/cli#9969 is open, an `NPM_TOKEN` secret in the `release` environment that a maintainer adds for a release and deletes after (below).

Timing signals (admission during polling, and the constrained observer) do not run on pull requests or on a schedule:
shared runners pass and fail them on identical code. Run them by hand (`gh workflow run constrained-observer.yml`,
`gh workflow run cartography-pilot.yml -f full_benchmark=true`); the job summary shows the p95 ratio, skipped polls and
reasons. They are never a required check.

## Publishing from GitHub Actions (trusted publishing)

From 1.9.0, `.github/workflows/publish.yml` publishes a release when its GitHub release is
published, or by hand from the tag: `gh workflow run publish.yml --ref v<version> -f
version=<version>`. A `build` job, which cannot get an OIDC token, checks that the tag is on main
and matches the packages, builds, runs the release preflight, packs the seven npm packages and
builds the Python client. Two publish jobs in the `release` environment then only download those
files and upload what each registry does not have yet: npm with provenance (core first; `latest`
moves only forward, an older line gets a `v<major>.<minor>-latest` tag) and PyPI. Each registry
accepts the job's GitHub OIDC token, so there is no stored token and no browser approval per
package.

**npm trusted publishing does not work for this repository yet.** npm's OIDC exchange rejects
GitHub's immutable subject claim (`repo:ShieldaAI@<id>/agent-guard@<id>:…`), which repositories
created after 2026-07-15 always use and cannot switch off; npm then tries an unauthenticated
upload and gets `E404` on `PUT` ([npm/cli#9969](https://github.com/npm/cli/issues/9969)). The
1.9.0 run failed this way. PyPI accepts the same token. Until npm fixes it, publish npm one of two
ways:

- **From your machine** (what 1.9.0 used): the commands under [Commands](#commands), from a full
  clone of the merged commit, with the token described below.
- **From the workflow with a fallback token**: add a granular npm token (read and write on the
  `@shieldaai` packages only, short expiry) as the secret `NPM_TOKEN` in the `release` environment,
  publish the release (or rerun the failed `npm` job), then delete the secret and revoke the token.
  npm tries OIDC first and uses the token only when the exchange fails, so nothing changes once npm
  fixes the bug. Provenance is still recorded: it uses the job's OIDC token, not the npm one.

Either way, a publish that exits 0 is not proof. With 2FA on the account, npm may only *stage* a
token publish for approval on npmjs.com; the version is missing until someone approves it. The
workflow waits up to 10 minutes for every version it submitted and fails, naming them, if any is
still missing. From your machine, check each with `npm view <package>@<version> version gitHead`.

One-time setup by a maintainer:

- **GitHub**: an environment named `release` whose deployment policy allows only tags matching
  `v*` (add a required reviewer if you want one click per release), and a tag ruleset so only
  maintainers can create `v*` tags.
- **npm**: for each `@shieldaai` package, Settings → Trusted publisher → GitHub Actions, with
  organization `ShieldaAI`, repository `agent-guard`, workflow `publish.yml` and environment
  `release`. Or from the command line (npm 11.15 or later, signed in with 2FA; a 2FA-bypass token
  is refused): `npm trust github @shieldaai/<package> --file publish.yml --repository
  ShieldaAI/agent-guard --environment release --allow-publish`. At the first 2FA prompt, npm
  offers to skip 2FA for five minutes, which covers the other packages.
- **PyPI**: a pending trusted publisher for `shieldaai-agent-guard` with the same four values (it
  becomes a normal one after the first upload, which is also when the name is reserved).

Until that is set up (and for npm, until npm/cli#9969 is fixed), publish with the commands below
from a clean clone of the merged commit. A granular npm token with "Bypass two-factor authentication" ticked, kept in a temporary
`NPM_CONFIG_USERCONFIG` file, stops npm asking for an approval per package. npm plans to take direct
publishing away from such tokens (targeted for January 2027; they will only stage a publish that a
maintainer approves), so treat this as a stopgap until trusted publishing works. Never put a token on
the command line; the shell keeps it in its history.

## Commands

```sh
npm login --auth-type=web --registry=https://registry.npmjs.org/
npm whoami
npm org ls shieldaai
npm ci --ignore-scripts
npm run check
npm run pack
```

Publish from a full clone of the repository at the release commit, not from a `git worktree` checkout:
npm does not record `gitHead` when it publishes from a worktree, and a published version cannot be
corrected. `@shieldaai/agent-guard@1.1.0` has no `gitHead` for this reason; its bytes match the reviewed pack.

Publish in this order, one command per verified step:

```sh
npm publish --workspace packages/core --access public --tag latest
npm publish --workspace packages/mcp --access public --tag latest
npm publish --workspace packages/scenarios --access public --tag latest
npm publish --workspace packages/adapters --access public --tag latest
npm publish --workspace packages/executor --access public --tag latest
npm publish --workspace packages/agent-map --access public --tag latest
npm publish --workspace packages/check --access public --tag latest
```

Wait for each with `npm view <package>@<version> version dist-tags --json`. Then verify and release (`RELEASE_COMMIT` = verified merged commit):

```sh
mkdir -p artifacts/registry-1.10.0
for package in @shieldaai/agent-guard @shieldaai/agent-guard-mcp \
  @shieldaai/agent-guard-scenarios @shieldaai/agent-guard-adapters @shieldaai/agent-guard-executor \
  @shieldaai/agent-map @shieldaai/agent-guard-check; do
  npm view "$package@1.10.0" version dist.integrity gitHead --json
  npm view "$package" dist-tags --json
  npm pack "$package@1.10.0" --ignore-scripts --pack-destination artifacts/registry-1.10.0
done
git tag -a v1.10.0 "$RELEASE_COMMIT" -m 'Agent Guard 1.10.0'
git push origin refs/tags/v1.10.0
gh release create v1.10.0 artifacts/registry-1.10.0/*-1.10.0.tgz --verify-tag --latest \
  --title 'Agent Guard 1.10.0' --notes-file docs/releases/1.10.0.md
```

## Rollback and partial publication

npm versions are immutable: never reuse a published version or change source to repair a mismatch.
Do not move `latest` back from an accepted stable release. If publication stops partway, keep the
approved commit, reviewed artifacts and each upload result, and reconcile all seven versions with the
registry commands above. A temporary 404 or lost connection does not prove npm rejected an upload;
await a still-processing upload, never repeat it. Resume, in order, only packages confirmed not accepted.
Create no tag or GitHub release until all seven packages and registry-installed consumers pass.
Service image rollback: [upgrade and rollback procedure](../deployment/production/upgrades.md).

