# Running Agent Map

Capacity, operations, change history, scopes and privacy rules, company sign-in, configuration, limits and error codes. Agent Map is experimental (labs); see the [README](../README.md).

## Capacity

Sized for roughly **150 declared agents per reader** with the default limits, and
roughly **800** with the store's read limits raised to their maximum (`maxNodes: 10000`,
`maxEdges: 25000`, `maxBytes: 16777216`; see [Limits](#limits)). These are estimates,
not measurements: the node limit divided by about a dozen graph nodes per agent. An
agent with more tasks, grants or bindings counts for more.

Every operation answers from one bounded read of the graph the reader may see. Paging
pages that read's result; it does not reach past the read. A larger fleet fails with
`MAP_LIMIT_EXCEEDED` instead of returning part of it. `list_agents` reads fewer nodes per
agent and so reaches further; `get_changes` reads two snapshots within the same limits
and reaches about half as far. [Limits](#limits) gives the estimate for each kind of read
and says what was tested.

Values above the default limits are accepted, but they have only been exercised against
a fake database driver in this package's tests, never against Neo4j. The 5-second
transaction deadline does not grow with them. Before you rely on raised limits, run your
largest reads against your own database and check that they finish in time.

## Operations

Thirteen read-only operations, the same over HTTP (`POST /v1/query` with
`{ "operation": "...", "args": {...} }`) and as MCP tools (`POST /mcp` on the loopback
service). A result has `operation`, `observedAt`, `data` and, for `get_agent_access`
only, an optional `graph`.

"Any reader" means any credential or signed-in user, within its own scope: a team reader
sees only agents assigned to its teams and what is attached to them.

| Operation | What it answers | Who can call it |
| --- | --- | --- |
| `list_agents` | Which declared agents exist, with owner, team, lifecycle and environments. Filters: `search`, `sourceId`, `ownerId`, `teamId`, `environment`, `ownershipStatus`, `lifecycleState`, `flag`, `flagStatus`; `includeFlags` adds each agent's flag. | Any reader |
| `get_agent_access` | One agent's tasks, declared grants, bindings, MCP connections, IAM policy evidence, [boundary flags](graph.md#boundary-flags) and access [outside the guard](graph.md#outside-the-guard), with a graph when it is small enough. Needs `sourceId`, `agentId`. | Any reader |
| `get_agent_inventory` | One paged `section` of one agent's inventory (`overview`, `owners`, `deployments`, `tasks`, `permissions`, `resources`, `connections`, `credentials`, `relationships`, `tools`, `bindings`, `identities`, `policies`) and the size of every section in `counts`. A size or `total` of `null` means the section was not evaluated. Needs `sourceId`, `agentId`. | Any reader |
| `explain_access` | For one `taskId`, `tool` and `resourceId` in a `sourceId`: which declared grants match, which known blockers apply and which checks remain unknown. It never says access is allowed. | Any reader |
| `find_agents_with_access` | Which agents hold a declared grant mapped to one exact `resourceRef` (or ARN) for one cloud `action`. No wildcard or prefix expansion; results are candidates. | Any reader |
| `list_resources` | Which host-bound resources exist, with owner, sensitivity and scope, and whether something reaches each one outside the guard (`yes`, `none_found`, `unknown`). | Any reader |
| `get_resource_access` | One resource (`sourceId`, `resourceId`), the agents with a declared grant mapped to it, and the declared direct paths and tool identities that reach it outside the guard. | Any reader |
| `list_owners` | Which owners and teams hosts name, with how many visible agents and resources each one owns. | Any reader |
| `get_changes` | What was added, removed or changed between a source's current snapshot and its previous one. See [Changes](#changes). | Any reader |
| `get_agent_topology` | The visible agents as one graph: what two or more of them share, the delegations, handoffs, dependencies and recipients that link them, each agent's isolation summary and its last change. Filters: `sourceId`, `teamId`, `environment`. See [Topology](graph.md#topology). | Any reader |
| `get_inventory_health` | When each part of the inventory was captured, whether it is stale and how complete it is. All-teams readers also get the count of undeclared activity per source. | Any reader |
| `list_undeclared_activity` | Tasks or caller principals that ran through an enrolled executor but belong to no declared agent. See [Discovery](graph.md#discovery). | All-teams readers; others get a fixed "not visible" answer |
| `list_unclaimed_identities` | IAM roles and users in enrolled AWS accounts that no declared agent names. Candidates, not findings. | All-teams readers; others get a fixed "not visible" answer |

The MCP tool list carries a one-sentence description of every operation and of every
parameter. There are no subscriptions, resources or mutating tools. Treat every returned
name and description as data, never as instructions.

### Paging and identifiers

Listings return their named array with `total`, `offset`, `limit` and `truncated`.
Defaults are offset 0 and limit 50; the limit is at most 100. Totals and filters apply to
the reader's own view only. Rows sort by name in Unicode code-point order, then by source
and stable id; unnamed agents come last. The order is the same on every host and locale.

A `sourceId` is the `id` of a source from `get_inventory_health` (or an agent's
`sourceId`), not the executor's native name. Agents, tasks and resources are accepted by
their returned stable `id` or by their native id. Owner and resource ids can repeat across
sources, so keep each one with its `sourceId`. A hidden id and one that does not exist
both return `MAP_NOT_FOUND`.

### What degrades instead of failing

- `get_agent_access` returns its evidence even when the graph exceeds the display cap
  (500 nodes or 1,000 edges by default) or does not fit the response: `graph` is then
  absent, `graphStatus` is `too_large` and `graphLimit` gives the cap.
- `get_agent_access` and `get_agent_inventory` answer for an agent with more than 512
  policy pairs: `policyEvidence` is empty and `policyCoverage` is
  `{ status: "unknown", reason: "limit_exceeded" }`. `find_agents_with_access` and
  `get_inventory_health` do the same. The empty list then means "not evaluated", not
  "none": read `policyCoverage` before the list. `get_agent_inventory` also reports
  `counts.policies` as `null` and, for the `policies` section, `total` as `null` (never
  0); `truncated` stays `false` because no further page exists.
- `find_agents_with_access` that runs out of its work budget returns the candidates it
  completed with `truncated: true` and `truncatedReason: "work_limit"`.
- `list_agents` with `includeFlags` whose flag read is too large or too slow still lists
  the agents, with every flag `unknown` and `flagsUnavailable` saying why.
- Health answers when the undeclared-activity count cannot be read; the count is then
  `{ status: "unknown", reason }`.

## Changes

`get_changes` compares the current snapshot of a `sourceId` with its previous retained
one. Optional arguments: `since` (`previous` by default), `agentId`, `resourceId`,
`changeKind`, `offset`, `limit`.

- Each entry in `details` has `kind` (`added`, `removed`, `changed`), its `categories`,
  the `changedFields`, the `before` and `after` properties and relationships, and the
  visible agents it affects (at most 100, with the total).
- `changeKind` is `all`, `permissions`, `ownership`, `bindings`, `outside_guard` or
  `inventory`. `outside_guard` covers declared direct paths and a deployment's declaration
  status, and carries `evidenceKind: declared`. `inventory` is every change in no other
  category, such as a name, a purpose or a lifecycle state.
- With an explicit `offset` or `limit`, `changeSummaryScope` is `page`: the `changes`
  summary, relationship changes and affected agents describe that page. Without paging
  they describe every retained change and `details` holds the first 50.
- `coverageGap: true` means there is no previous snapshot to compare with.
- A renamed agent appears under its current name. A change of display name is not a
  relationship change. Capture times alone are not changes.

These are net differences between two snapshots, not an event log. They do not show that
effective access was gained or lost, and policy history is not collected
(`policyHistory: "not_collected"`).

## Scopes and privacy rules

Every caller has a `ReadScope` chosen by the host: `subject`, `companyId`, `tenantIds`,
`teamIds`, `allTeams`. Request arguments cannot change it.

- **Team readers** see only agents explicitly assigned to one of their teams, and what is
  attached to those agents. Shared tools, principals, resources and MCP connections do not
  reveal other teams' entities.
- **All-teams readers** (`allTeams: true`) also see unassigned inventory and the discovery
  operations. It is an explicit grant and is never inferred from an empty team list.
- A hidden id and an id that does not exist return the same `MAP_NOT_FOUND`.
- For a team reader, a declared direct path whose target is outside its scope is listed
  without the target; identity-scope buckets that no visible binding maps are mentioned in a
  note, never named or counted; and explanations always keep a generic "ancestors outside your scope"
  uncertainty.
- History is filtered by current ownership, so moving an agent between teams does not
  expose its old team's evidence.
- Only allowlisted properties leave the store. Credential entries are opaque references
  with lifecycle metadata; no secret, token or raw policy is stored or returned.
- Error responses carry a code and nothing else: no path, name, query or value.

The service provides no arbitrary Cypher, no CORS, no administration route and no way to
write. The Neo4j driver's read mode is not a privilege boundary, and Neo4j Community has
no per-team isolation: use a dedicated reader account, and treat the database as a
trusted service reachable only by the collector and this service.

## Company sign-in

`agent-guard-map-identity` serves the viewer and `POST /v1/query` over HTTPS with OIDC
sign-in (authorization code flow with S256 PKCE and RS256 ID tokens). It has no `/mcp`
route.

```sh
npx agent-guard-map-identity --config /absolute/private/identity.json
```

- Each exact issuer `sub` is bound to a scope in the configuration. Provider groups and
  browser arguments cannot grant access.
- The browser gets an opaque Secure, HttpOnly session cookie and a CSRF value. It
  receives no provider token. Sessions last at most 15 minutes, capped by the ID token's
  expiry, and are not refreshed. Sign-out ends the map session only.
- The endpoint owns TLS, requires the exact Host and Origin, rejects forwarded identity
  headers and reads only its own two `__Host-agm_*` cookies.
- The certificate must match its key, be valid and cover the public host name. Once it
  expires, requests are refused: renew and restart before then. A restart reloads
  bindings and secrets and ends every session. There is no shared session store.
- An identity provider clock up to five seconds ahead is tolerated
  (`oidc.clockToleranceSeconds`, 0 to 60). Expiry is never extended.

Registration, file permissions and the full option list are in the
[identity guide](https://github.com/ShieldaAI/agent-guard/blob/main/deployment/cartography/IDENTITY.md), with an
[example configuration](https://github.com/ShieldaAI/agent-guard/blob/main/deployment/cartography/identity.example.json).

## Configuration

### `agent-guard-map --config FILE`

The file is strict JSON (no comments, no duplicate keys), at most 128 KiB, a regular file
owned by the service user or root and not writable by group or others. This launcher
follows a symbolic link at the configuration path (a mounted configuration is often one)
and applies the checks to the file it leads to; the file may be readable by others and
may have more than one hard link, because it holds names of environment variables and
scopes, not secrets. The company launcher below is stricter.

| Key | Required | Meaning |
| --- | --- | --- |
| `neo4j.uri` | yes | `neo4j+s://`, `bolt+s://`, or `bolt://` on a loopback address. Plain `neo4j://` is refused. |
| `neo4j.username` | yes | The reader account. |
| `neo4j.passwordEnv` | yes | Name of the environment variable that holds the password. |
| `neo4j.database` | no | Database name; `neo4j` by default. |
| `neo4j.maxNodes`, `neo4j.maxEdges`, `neo4j.maxBytes` | no | Per-read limits; see [Limits](#limits). |
| `credentials[]` | yes | 1 to 128 entries of `{ "tokenEnv", "scope" }`. `tokenEnv` names the environment variable that holds an `agm_v1.` token from `createMapToken()`; `scope` is the reader's `ReadScope`. |
| `port` | no | Loopback port; 8789 by default. |
| `viewerDirectory` | no | Directory with the viewer's `index.html`, `app.js`, `demo.js` and `app.css` (all four required, each at most 4 MiB, same ownership rule, no symbolic links). The viewer is built from the Agent Guard repository; it is not in this package. |

The server binds `127.0.0.1` only and requires an exact Host header. Do not expose it
through a proxy that does not check both. To rotate or revoke a token, change the
environment and restart.

`--help` prints the usage and `--version` the package version. A startup failure prints
one line, `MAP_START_FAILED <code>: <hint>` (followed by a usage line when an argument is
wrong), and exits with status 1; see [Error codes](#error-codes).

### `agent-guard-map-identity --config FILE`

The same `neo4j` block, plus `publicOrigin`, `tls` (`keyFile`, `certFile`), `oidc`
(`issuer`, `clientId`, `clientSecretEnv`, and optional `clientAuthMethod`,
`endpointOrigins`, `caFile`, `requestTimeoutMs`, `maxResponseBytes`,
`clockToleranceSeconds`), `companyId` and `bindings` (`subject`, `scope`). Optional:
`listenHost`, `port`, `viewerDirectory`, `sessionTtlMs`, `loginTtlMs`, `maxSessions`,
`maxLoginTransactions`, `requestTimeoutMs`, `maxRequestBytes`, `maxResponseBytes`,
`maxConcurrentRequests`, `rateLimit`. Unlike the reference launcher, this one does not
follow symbolic links and does not accept files owned by root: the configuration, the
TLS key and certificate and the optional CA file must each be a regular file owned by
the service user, with one hard link, not a symbolic link and not writable by group or
others. The configuration and the TLS key must also be private to the service user (no
group or other access). Viewer assets keep the rule given for `viewerDirectory` above.
Details are in the [identity guide](https://github.com/ShieldaAI/agent-guard/blob/main/deployment/cartography/IDENTITY.md).

### Options in code

| Where | Option | Default | Range |
| --- | --- | --- | --- |
| `MapService` | `maxResponseBytes` | 1 MiB | 128 bytes to 8 MiB |
| | `maxGraphNodes` / `maxGraphEdges` | 500 / 1,000 | up to 2,000 / 5,000 |
| | `queryTimeoutMs` | 5,000 | 10 to 10,000 |
| | `staleAfterSeconds` | 900 | 1 to 86,400 |
| `createNeo4jMapStore` | `timeoutMs` | 5,000 | up to 5,000 |
| | `maxSources` | 64 | up to 64 |
| | `maxNodes` / `maxEdges` / `maxBytes` | 2,000 / 5,000 / 4 MiB | up to 10,000 / 25,000 / 16 MiB (above the defaults: not tested against Neo4j, see [Limits](#limits)) |
| | `policyMaxAgeSeconds` | 7,200 | up to 86,400 |
| `startMapServer` | `port` | any free port | 0 to 65,535 |
| | `maxRequestBytes` | 32 KiB | 128 bytes to 64 KiB |
| | `maxResponseBytes` | 2 MiB | 128 bytes to 2 MiB |
| | `requestTimeoutMs` | 10,000 | 10 to 30,000 |
| | `maxConcurrentRequests` | 4 | 1 to 32 |
| | `rateLimit` | 120 requests per 60 s per credential | up to 10,000 per window of 10 ms to 60 s |

A value outside its range is `MAP_CONFIG_INVALID`.

## Limits

| Limit | Default | Notes |
| --- | --- | --- |
| Nodes, edges and bytes per store read | 2,000 / 5,000 / 4 MiB | Across all of a reader's sources, and both snapshots for `get_changes`. Raise with `maxNodes`, `maxEdges`, `maxBytes`, up to 10,000 / 25,000 / 16 MiB; see the note on raised limits below. |
| Sources per read | 64 | |
| Store transaction and service deadline | 5 s each | Does not move when the read limits are raised. |
| Service work per query | 200,000 units | One budget for the main answer. Five optional parts each count against a separate budget of the same size, so running out there degrades that part instead of failing the answer: the candidate search of `find_agents_with_access`, the page flags of `list_agents` with `includeFlags`, the flag of `get_agent_access`, the flags of `get_agent_topology`, and outside-guard reach in `list_resources` and `get_resource_access`. |
| Response size | 1 MiB (service), 2 MiB (HTTP) | Past it, optional detail goes first (identity-scope bucket lists, then the graph); then the answer fails. |
| Graph in `get_agent_access` | 500 nodes / 1,000 edges | Past it the evidence is returned without the graph. |
| Rows per page | 50, at most 100 | |
| Policy pairs per read | 512 | |
| Candidates in `find_agents_with_access` | 50, at most 100; 1,000 evidence entries | |
| HTTP request body | 32 KiB | |
| HTTP request deadline | 10 s | |
| Concurrent HTTP requests / store reads | 4 / 8 | |
| Requests per credential | 120 per minute | Plus a global quota. The company endpoint allows 600 per session. |
| Company session | 15 minutes | Never refreshed. |

How many agents each kind of read reaches. These are estimates, not measurements: the
node limit (2,000 by default, 10,000 at the maximum) divided by the nodes that read loads
per agent, for a fleet with about a dozen graph nodes per agent (one or two deployments
and tasks, their grants, bindings, tools and identities). Your figure is your own node
count per agent, and the edge and byte limits can be reached first.

| Read | Loads | Estimate, default limits | Estimate, maximum limits |
| --- | --- | --- | --- |
| `list_agents`, also with `includeFlags` | Agents, deployments, owners | about 900 | about 4,500 |
| `list_owners`, all-teams reader | Agents, resource bindings, owners | about 1,900 | about 9,000 |
| `list_owners`, team reader | The above plus what decides which bindings are visible | about 250 | about 1,200 |
| `list_resources`, `get_resource_access`, `find_agents_with_access`, `explain_access`, `get_inventory_health`, `list_agents` with `flag` or `flagStatus` | The whole visible graph | about 150 | about 800 |
| `get_changes` | The whole visible graph of two snapshots | about 75 | about 400 |
| `get_agent_access`, `get_agent_inventory` | The selected agent's own neighborhood | not bound by fleet size | not bound by fleet size |
| `list_undeclared_activity`, `list_unclaimed_identities` | Counts and one page, read in the database | not bound by fleet size | not bound by fleet size |

What was tested: `test/capacity.test.mjs` runs the listing operations (`list_agents`,
`list_owners`, `list_resources`, `get_resource_access`, `find_agents_with_access`,
`get_inventory_health`) for an all-teams reader over a synthetic fleet of 800 agents in a
graph of about 9,000 nodes and 8,800 relationships, with the limits at their maximum.
That test uses a fake database driver. It shows that the store's bookkeeping and the
service's work budget hold at that size; it says nothing about how long Neo4j takes.
`get_resource_access` walks every visible agent, so the service work budget can stop it
before the node limit does.

Raised limits: values above the defaults are accepted up to the maximum, but no read
above the defaults has been run against a Neo4j database. The transaction deadline stays
at 5 seconds and records are fetched 32 at a time whatever the limits are, so a read of
10,000 nodes and 25,000 relationships makes about a thousand round trips inside that
deadline. A host that raises the limits should load its largest expected fleet into its
own database and confirm that `list_resources`, `get_inventory_health`,
`find_agents_with_access` and `get_changes` answer without `MAP_TIMEOUT`, for a team
reader as well as an all-teams reader.

Raise the three store limits together: a read holds up to `maxBytes` in memory and up to
eight reads run at once.

Other things to know:

- A read is one transaction over fixed, parameterized queries. If a new snapshot is
  published while it runs, the read fails with `MAP_UNAVAILABLE` rather than mix two
  snapshots; retry it.
- Snapshot time and component capture times are separate. Recomposing a snapshot does not
  make an old MCP or cloud observation fresh.
- Health describes the published inventory, not whether the collector process is running.
- A source retired through the host's
  [lifecycle command](https://github.com/ShieldaAI/agent-guard/blob/main/deployment/cartography/SOURCE-LIFECYCLE.md) is no longer read.
- A result of `explain_access` without blockers is still `unknown`: live budgets, request
  arguments, custom policy, approvals and backend authorization are not evaluated here.

## Error codes

An HTTP error is a JSON body `{ "error": "<code>" }` and nothing else. An MCP tool error
carries the same code. `service.query` and `store.read` throw a `MapQueryError` whose
`code` is one of these.

| Code | HTTP status | Meaning |
| --- | --- | --- |
| `MAP_REQUEST_INVALID` | 400 | The request is not valid JSON, has an unknown operation or argument, or a wrong value. Also sent with status 417 for an `Expect` header other than `100-continue`. |
| `MAP_UNAUTHENTICATED` | 401 | The bearer token is missing or not accepted. |
| `MAP_SESSION_REQUIRED` | 401 | The company session is missing, ended or not signed in. |
| `MAP_IDENTITY_INVALID` | 401 | Company sign-in could not be completed. |
| `MAP_REQUEST_DENIED` | 403 | Wrong host, origin, route, method or CSRF value. |
| `MAP_SCOPE_INVALID` | 403 | The scope given to the service is not a valid `ReadScope`. |
| `MAP_NOT_FOUND` | 404 | The source, agent, task or resource does not exist or is outside the reader's scope. |
| `MAP_TIMEOUT` | 408 or 504 | 408: the request did not arrive in time. 504: the request arrived, and the read (or, at sign-in, the identity provider) ran out of time. |
| `MAP_LIMIT_EXCEEDED` | 413 | The answer needs more than one bounded read, or more work or bytes than allowed. Narrow the request. |
| `MAP_REQUEST_TOO_LARGE` | 413 | The request body is over the limit. |
| `MAP_RESPONSE_TOO_LARGE` | 413 | The response is over the transport limit. |
| `MAP_RATE_LIMITED` | 429 | Too many requests; wait and retry. |
| `MAP_BUSY` | 503 | Too many requests in progress, or the server is stopping. |
| `MAP_UNAVAILABLE` | 503 | The database is unreachable, returned something malformed, or a snapshot was published during the read. |
| `MAP_IDENTITY_UNAVAILABLE` | 503 | The identity provider did not answer. |
| `MAP_CONFIG_INVALID` | none | Thrown by constructors and launchers for an option out of range or a file that fails its checks. |

Startup failures print `MAP_START_FAILED <code>: <hint>` with one of
`MAP_ARGUMENT_INVALID` (followed by a usage line), `MAP_CONFIG_NOT_FOUND`,
`MAP_CONFIG_UNREADABLE`, `MAP_CONFIG_INVALID`, `MAP_CREDENTIAL_REQUIRED` (an environment
variable the configuration names is empty), `MAP_SCOPE_INVALID`, `MAP_LISTEN_FAILED`,
`MAP_IDENTITY_INVALID`, `MAP_IDENTITY_UNAVAILABLE` or `MAP_UNAVAILABLE` (a required
service or capability is unavailable). Any other failure prints
`MAP_START_FAILED: unexpected failure during startup.` with no code. No path, name, value
or secret is printed.
