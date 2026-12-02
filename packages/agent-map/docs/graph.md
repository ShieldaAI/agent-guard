# Agent Map: what the graph shows

Topology, discovery, boundary flags, activity outside the guard and IAM policy evidence. Agent Map is experimental (labs); see the [README](../README.md).

## Topology

`get_agent_topology` draws the agents you may see as one graph. Optional arguments:
`sourceId`, `teamId` and `environment`. All three only choose which agents are drawn: every
agent in your view, in every source, still counts when deciding what is shared, so a filter
never turns a shared item into a dedicated one. The read therefore always covers every source
you may see, so `sourceId` narrows what is drawn and the answer's size, not the store read. A
`sourceId` you may not see, or that does not exist, is `MAP_NOT_FOUND`. `agentsInView` gives
how many agents were compared.

- `agents` lists each drawn agent with its owner, team, lifecycle, environments and
  `dangerousThree` flag, its `isolation` summary, its `lastChange` and
  `delegationParentsNotShown`: how many of its tasks were delegated or handed off from a
  task that is not a drawn agent's (outside your view, undeclared or filtered out). That
  count names nothing.
- `hubs` are items held by two or more agents: an MCP server (separately declared
  connections with one `server_id` and one `transport_ref` are one hub), a cloud identity, a
  credential, a resource binding, a caller principal that several live tasks use, or a
  network segment that several deployments are declared on. `agentCount` counts every holder
  in your view and `agentsNotDrawn` those the filters left out. Hubs stay within one source,
  except a cloud identity: one IAM ARN used from several sources is one hub with
  `sourceId: null` and the sources in `sourceIds`.
- `links` start with agent-to-agent links: `delegates_to` and `hands_off_to` (parent to
  child task), `depends_on` (a resource binding depends on one only the other agent holds)
  and `can_send_to` (a task lists another agent's task principal as an allowed recipient; an
  inferred string match, marked `match: "recipient_equals_principal"`). Each carries its
  evidence in `via` (at most 5) and `viaTotal`. Then links from an agent to a hub
  (`uses_mcp_server`, `uses_cloud_identity`, `uses_credential`, `uses_resource`,
  `uses_principal`, `uses_network_segment`). Only live tasks (not revoked, not past their
  deadline at capture) make links or caller principals.
- `isolation` gives, for `mcp_server`, `cloud_identity`, `principal`, `credential` and
  `resource`, a `status` with `total` and `shared`. `shared` always stands. `dedicated`
  (all-teams readers) or `dedicated_in_view` (team readers) and `none_declared` need the
  layer's collection to be complete (`mcp` coverage for servers, `tasks` for principals,
  `manifest` for the rest); otherwise the status is `unknown`, or `not_collected` when the
  source does not collect that layer and holds nothing of it.
- `isolation.egress` lists the sending tools, the allowed recipients of live tasks and the
  approved destinations (at most 10 each, with totals), and whether paths around the guard
  are `found`, `none_declared` or `unknown`. Its `status` is `allowlisted` (a tool declares
  external sending and recipients are listed), `refused` (sending tools, but no recipient
  listed, so the executor refuses every external send), `none_declared` (every tool declares
  it does not send) or `unknown` (`reason: "no_tools"` when no tool is recorded,
  `"recipients_not_recorded"` when a live task has no recorded list); an `allowlisted` status
  with `reason: "recipients_partly_recorded"` means some live task has no recorded list, so
  the allowlist shown may be incomplete. Live means not
  revoked and not past its deadline at capture. The
  executor also checks every delegation ancestor's list, so the recipients are an upper
  bound.
- `isolation.network` is what the host declared in manifest v4 for the agent's deployments:
  `status` (`declared`, `partial`, `not_declared`, or `unknown` for an older manifest),
  `segment` (`shared`; `dedicated` or `dedicated_in_view`, or `none_declared` when no segment
  is declared, only when every deployment in view of that source declared its network, since
  an undeclared one may sit on the same segment; otherwise `unknown`), `egress` (the widest of `none`,
  `allowlist`, `open`), `egressTargets` (at most 10, with the total) and `sandbox` (the
  weakest of `vm`, `container`, `process`, `none`). One `open` deployment makes the agent
  `open` and one without a sandbox makes it `none` even when others declared nothing;
  otherwise an incomplete declaration, or a stored value outside these lists, reads
  `unknown`. A segment hub has `entityId: null`: it is a declared name, not one node. It is a declaration, not an
  observation of network traffic.
- `lastChange` is `changed`, `unchanged`, `added` (the agent is not in the previous
  snapshot) or `no_previous_snapshot`, with `categories` and `counts` as `get_changes`
  reports them for that agent, at most 5 `items`, the `total` and the two snapshot times. A
  node that existed before and only became reachable is judged by its own change, never
  reported as added.
- `removedAgents` lists, per source, the agents in the previous snapshot that are gone from
  the current one (at most 100, `removedAgentsTotal` counts them all), under the same
  filters.
- Agent-to-agent links, hubs and hub links are each capped (2000, 1000 and 2000); `linksTotal`,
  `agentLinksTotal` and `hubsTotal` count them all, and `hubsTruncated` and `linksTruncated`
  say when a list was cut.
- Boundary flags have their own work budget. When the fleet is too large to evaluate in
  time, every flag reads `unknown` and `flagsUnavailable` says why; the rest still answers.

Capacity: with the default store limits (`maxNodes` 2,000) the store's read limit binds
first (see [Capacity](operations.md#capacity)). When the full answer would pass 90% of the response limit,
it comes back with `compact: true`: every status, count and total, without the detail lists
(change items, recipients, destinations, egress targets, link evidence). If that still does
not fit, the links from agents to shared items are left out too (`hubLinksOmitted: true`);
agent-to-agent links, every hub with its `agentCount`, and each agent's isolation stay. With
the default 1 MiB response limit that holds roughly 500 agents of typical size; past it the
answer fails with `MAP_LIMIT_EXCEEDED`. A store with raised read limits needs a raised
`maxResponseBytes` (up to 8 MiB) too; `teamId` and `environment` narrow what is drawn. Every
response also stays within 100,000 JSON values, about 1,200 agents at 8 MiB.

Limits. Everything is declared evidence: a hub or a link shows that agents could exchange
data, not that they did. Network isolation is the host's declaration; no traffic is
observed. `lastChange` is a diff of the two retained snapshots of a source; changes in
between and their exact time are not recorded. A team reader compares only the agents it
may see (`visibility: "own_teams"`).

## Discovery

The map lists declared agents only. Two operations point at what a manifest may be
missing. They never create an agent and never grant or block anything. Both are for
readers with `allTeams: true`, because what they list belongs to no team. A team reader
gets `{ visibility: "all_teams_required", status: "not_visible", note }` and nothing
else: no names, no counts, and the same answer whether or not anything would be listed.

**Undeclared activity.** A task is undeclared when no manifest task binding assigns it to
a deployment of a declared agent; a caller principal is undeclared when none of its tasks
is assigned.

- `get_inventory_health` adds `undeclaredActivity` to each source:
  `{ status, tasks, tasksIsMinimum, principals, principalsIsMinimum, manifest }`. `status`
  is `complete`, or `partial` when counting stopped at 10,000. `manifest: "not_collected"`
  marks a source enrolled without a manifest, where every task counts.
- `list_undeclared_activity` (`sourceId`, optional `kind` of `tasks` or `principals`)
  returns `items`, `total`, `totalIsMinimum`, paging fields, the same `counts` and a
  snapshot `receipt`. A task item has `taskId`, `principalId`, `delegated`, `derived`,
  `revoked`, `parentDeclared` and up to 32 `tools`. `parentDeclared: true` usually means a
  sub-task that only lacks its own binding.
- Only activity through an enrolled executor is seen. An agent that does not use the
  guard leaves nothing here.

**Unclaimed cloud identities.** `list_unclaimed_identities` reads the AWS collections in
the graph (see the [AWS guide](https://github.com/ShieldaAI/agent-guard/blob/main/deployment/cartography/AWS.md)).

- `identities` are IAM roles and users whose exact ARN no declared execution binding
  names. Each has `arn`, `kind`, `name`, `path`, `tenantId`, `partition`, `accountId` and
  `candidate: true`. Most roles are not agents; these are candidates to review.
- `accounts` has one entry per enrolled account, `complete` or `unknown` with a `reason`
  (`stale`, `collection_invalid`, `changed`, `limit_exceeded`, `claims_limit_exceeded`).
  An unknown account lists none of its identities.
- `status` is `complete`, `partial` or `unknown`. With `unknown`, `total` is `null` and
  the list is empty; unknown is never an empty list presented as "none".
- Role assumption, instance profiles and federation are not followed. At most 64
  collections, 50,000 identities per account and 10,000 declared ARNs are compared.

## Boundary flags

`get_agent_access` returns `boundaryFlags` with one flag, `dangerous_three`: whether one
of the agent's live tasks can read private data, read outside content and send data out.

| Status | Meaning |
| --- | --- |
| `exposed` | All three apply and a declared sending tool runs without approval. |
| `mitigated` | All three apply, but every possible sender needs approval or is refused after outside content. |
| `unknown` | The declarations do not settle at least one of the three. |
| `absent` | At least one of the three is known not to apply. |

- Each of the three (`privateData`, `outsideContent`, `externalSend`) is `present`,
  `absent` or `unknown`, with evidence naming the task, tool and resource binding.
- An agent's status is that of its worst live task, ranked exposed, unknown, mitigated,
  absent, so a mitigated task never hides one that might be exposed.
- Only an explicit `readsUntrusted: false` or `sendsExternal: false` rules a tool out.
  Older inventories, unregistered tools, delegation ancestors outside the reader's scope
  and chains deeper than 16 ancestors make the affected part `unknown`; `notes` says
  which.
- A task counts as live only if no delegation ancestor or handoff source is revoked and
  none has expired.
- `list_agents` adds the status with `includeFlags: true` (one extra read of the returned
  page) and filters with `flag: "dangerous_three"` (everything but `absent`) or
  `flagStatus`.

The flag is declared evidence, not proof that data can leave.

## Outside the guard

`get_agent_access` also returns `outsideGuard`:

- `directAccess`: per deployment, the paths the host declared that act without the guard
  (a shell, a database client, an SDK). The status is `found`, `none_declared` (the host's
  own claim, not a check) or `unknown` (the host has not said).
- `identityScope`: for each tool that runs under a static AWS identity, the collected S3
  buckets that identity has a policy candidate on but the tool's grants do not bind
  (`broader_than_grants`), or `matches_grants`, or `unknown` with a reason. A record lists
  at most 100 extra buckets; a cut list is marked `truncated` and keeps its status.

`list_resources` and `get_resource_access` report the same evidence from the resource's
side. Only S3 identity policies and host declarations are checked. Bucket policies, SCPs
and permission boundaries are not, so the buckets are candidates, and `none_found` is not
proof that no path exists.

## IAM policy evidence

Where the collector has AWS evidence, `get_agent_access`, `get_agent_inventory`
(`policies` section), `explain_access` and `find_agents_with_access` return
`policyEvidence`: one record per task, binding and action, with `status` (`complete`,
`unavailable`, `not_collected`), a `reason`, an observation time and `candidates`, an
array with at most one entry.

- Three S3 mappings are supported: `s3:GetObject`, `s3:PutObject`, `s3:ListBucket`.
- A candidate is bucket-level evidence (`resourceScope: "bucket_summary"`) with a
  condition flag and the names of its condition keys. It does not authorize an exact
  object or prefix, and an empty result does not prove denial.
- No raw policy, condition value or unrelated provider data is returned.
- Evidence older than the snapshot's enrolled age limit, capped by `policyMaxAgeSeconds`
  (two hours by default), is reported `stale`, not used.
- At most 512 task/binding/action pairs are evaluated per read, each operation narrowed to
  what it shows. `explain_access` fails with `MAP_LIMIT_EXCEEDED` past that; the others
  answer with coverage `unknown` (see above).

`assessment` is always `unknown`: this metadata never changes what the executor admits.
