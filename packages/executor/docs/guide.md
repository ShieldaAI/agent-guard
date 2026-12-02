# Agent Guard executor guide

Tasks and tokens, approvals, unknown outcomes, budgets, memory, the sandbox, the inventory and the built-in tools. The executor is labs; see the [README](../README.md).

## Tasks and tokens

A **task** is one unit of agent work: a principal, a tenant, a list of grants (tool plus
resources), optional allowed recipients and a budget. `createTask()` returns
`{ taskId, token }`. The token is 32 random bytes; give it to the agent through a channel
only that agent can read.

- `delegateTask(parentId, options)` creates a child task. A child can hold only what every
  ancestor holds, and its calls count against every ancestor's budget.
- `createTask(options, { sourceTaskId })` starts a new root that shares the source task's
  family, labels and revocation. A set of tasks linked this way is a **task family**.
- `revokeTask(taskId)` denies the task and everything derived from it, quarantines the
  memory those tasks wrote and aborts their running handlers.
- `markSensitive(taskId)` labels the family as holding sensitive data, which blocks
  external sends.

`DurableExecutor` is the host's administration object. Never hand it to untrusted code.
Agents reach it through `startExecutorServer()`, which listens on `127.0.0.1` only:

- Task routes (`/v1/task/prepare`, `execute`, `execution`, `snapshot`, `cancel`,
  `delegate`) take the task token as a bearer credential and derive identity from it.
- Admin routes (`/v1/admin/create-task`, `action`, `approve`, `revoke`, `reconcile`,
  `audit`) take the separate `adminToken`. The approver identity is the `operatorId` the
  host configured, never a request field.
- `ExecutorClient` wraps the task routes. It refuses plaintext HTTP to a remote host and
  redirects, bounds responses, and asks for cancellation when its signal aborts.

The server has no browser login, OAuth or public TLS listener. For a remote agent, put
your own authenticated transport in front of it. Use one executor per SQLite file on a
local filesystem: a second owner is refused, and there is no distributed mode.

A tool's handler runs in the host process. Arguments pass the tool's `parse`, then
`resolve` names the resource, tenant, recipient and `resourceVersion` the call touches.
The executor applies the guard's checks (grant, tenant, recipient, deadline, sensitivity,
budget) and then your optional `policy`, which can only tighten them. Changing the policy
or a tool's definition invalidates every action prepared before the change.
`unapproveTool(name)` withdraws a tool's approval; `unregisterTool(name)` removes the tool
and its ledger record, and actions already prepared for it fail with `TOOL_CHANGED`.

`approveTool(name, fingerprint, { approverId, reviewedAgainst })` records the approved
definition in the ledger with the time, the approver and the fingerprint it replaced.
`toolChanges(name)` compares the current registration with that record, also after a
restart, and returns the changed fields with old and new values, heuristic hints and the
recorded `approval`. It covers the definition (name, description, schema, metadata, flags),
never what the handler does; its values are the tool's own text and must be shown as data.
Definitions over `maxToolDefinitionBytes` (64 KiB by default) are approved by fingerprint
only. Details are in the [API contract](../../../docs/api-contract.md#what-changed-in-a-tool-definition).

## Approvals

A call needs a human approval when the tool sets `requiresApproval`, the policy returns
`require_approval`, or the family has read outside content and the tool's
`untrustedContext` is `require_approval`. `execute()` then fails with `APPROVAL_REQUIRED`
until the host approves that exact action.

```ts
import { randomBytes } from 'node:crypto';
import { DurableExecutor } from '@shieldaai/agent-guard-executor';

const executor = new DurableExecutor({ database: ':memory:', encryptionKey: randomBytes(32) });
const fingerprint = executor.registerTool({
  name: 'refund.send',
  description: 'Send a refund',
  requiresApproval: true,
  maxCost: 5,
  resolve: () => ({ resourceId: 'order-17', tenantId: 'acme' }),
  execute: () => ({ value: 'sent', actualCost: 3 }),
});
executor.approveTool('refund.send', fingerprint);
executor.createTask({
  id: 'refund-task',
  principalId: 'user-7',
  tenantId: 'acme',
  grants: [{ tool: 'refund.send', resources: ['order-17'] }],
  budget: { maxCalls: 1, maxConcurrent: 1, maxCost: 5, deadline: Date.now() + 60_000 },
});
const action = await executor.prepare('refund-task', { tool: 'refund.send', args: { amount: 3 } });

// Read the action back from the ledger and show that to the reviewer.
const stored = executor.preparedAction(action.id);
console.log(stored.action.tool, stored.action.args, stored.action.resourceId, stored.digest);

const approvalId = executor.approve(action.id, {
  approverId: 'reviewer-2',
  expiresAt: Date.now() + 30_000,
});
try {
  console.log(await executor.execute('refund-task', action.id, { approvalId }));
} catch {
  // The handler may have run. Look at the receipt before doing anything else.
  if (executor.execution('refund-task', action.id).status === 'UNKNOWN') {
    // After checking the refund backend, record what really happened.
    executor.reconcile(action.id, { outcome: 'FAILED', actualCost: 0, reference: 'refund-api:8841' });
  }
}
executor.close();
```

**Always use the read-back.** An agent can describe one action and hand over the ID of
another. `preparedAction(actionId)`, or `POST /v1/admin/action` with `{ "actionId" }`,
returns the stored tool, arguments, resource, recipient, digest and status for that ID:
what would actually run.

An approval is bound to the action's digest, is used once, and expires at `expiresAt`,
which cannot be later than the task's deadline. One action can hold
`maxApprovalsPerAction` unused approvals (default 4). For a tool whose `untrustedContext`
is `require_approval` or `deny`, an approval given before the family read outside content
is refused afterwards with `APPROVAL_CONTEXT_CHANGED`. When the
reviewer says no, call `cancel(taskId, actionId)` so that an earlier approval cannot be
used; `recordReviewDecision(actionId, 'denied')` only records the refusal in the decision
traces. A restart withdraws every tool approval and every prepared action: review them
again.

## Unknown outcomes and reconciliation

An action moves through `PREPARED`, then `RUNNING` (admitted, budget reserved, approval
used), then `SUCCEEDED`, `FAILED` or `UNKNOWN`. Admission is one ledger commit and
settlement is another. Ledgers written by earlier versions may also show `ADMITTED`, which
means the same as `RUNNING`.

What `execute()` throws tells you whether the handler started:

- **Before the handler starts**, the error is the executor's own refusal (`APPROVAL_REQUIRED`,
  `TOOL_CHANGED`, `CALL_BUDGET_EXCEEDED`, `STORE_CAPACITY_EXCEEDED` and so on). Nothing ran.
- **After it starts**, an error thrown by your handler is always `TOOL_FAILED`. If the
  thrown error has a safe uppercase `code`, it is kept as `detail`; the message stays in
  the host. A handler cannot make its error look like an executor decision.
- `EXECUTION_ABORTED` means the call was cancelled, revoked or ran past its deadline.
  With `detail: 'EFFECT_COMMITTED'` the handler finished, but the result is withheld. Do
  not retry it. The receipt is `SUCCEEDED`, with one exception: if the settlement itself
  could not be written, the error also has `ledgerError` and the receipt is `UNKNOWN` or
  still `RUNNING`.
- `RESULT_INVALID` and `COST_REPORT_INVALID` mean the handler returned something
  malformed. Both also revoke the task.
- The built-in tools keep their documented codes (see [Error codes](operations.md#error-codes)) for
  refusals they raise themselves. An error thrown by a callback you gave them (the model
  tool's `complete`, the outbound tool's `credential`, the sandbox tool's `onResult`, the
  artifact broker's `clock`) is `TOOL_FAILED` like any handler error, whatever its code.

After `TOOL_FAILED`, `EXECUTION_ABORTED` without a detail, or a crash, the receipt is
`UNKNOWN`: the effect may or may not have happened. The executor never retries, refunds or
releases the reservation by itself. Check the backend, then call
`reconcile(actionId, { outcome, actualCost, reference })`. The reference is stored as a
hash, and a second settlement is refused. On restart, every action that was `RUNNING`
becomes `UNKNOWN`. This is not exactly-once delivery to a remote system; use the
backend's idempotency keys or status API where it has them.

`execution(taskId, actionId)` returns the receipt: `{ id, status, charged?, reconciliation? }`.
Use it when a response was lost. Starting a new action instead can repeat an effect.
`listExecutions({ tenantId })` lists a tenant's `UNKNOWN` work for an operator.

`cancel(taskId, actionId)` retires a prepared action or asks a running handler to stop
through its `signal`. Cancellation is cooperative: an effect the backend already accepted
is not undone.

If the ledger itself cannot be written while a call is failing, the caller still gets the
error that explains the call, with the store error attached as `error.ledgerError`. The
action then stays `RUNNING`, and `reconcile()` accepts it once that call has returned.
`cancel()` stops the running handler even when its own ledger write fails.

**A revocation the ledger could not record.** `revokeTask()` also stops the running
handlers and denies the task in this process when its ledger write fails. It then throws
`OPERATION_FAILED` with `detail: 'REVOCATION_NOT_DURABLE'` and the store error as `cause`;
`POST /v1/admin/revoke` answers 503 with
`{ "error": "OPERATION_FAILED", "retryable": true, "detail": "REVOCATION_NOT_DURABLE" }`.
The executor records the revocation with its next ledger write that succeeds and tries
once more in `close()`. Calling `revokeTask()` again is always safe and returns normally
once the revocation is in the ledger. What remains: if no write succeeds before the
process exits, the revocation is lost, and after a restart the task is valid again until
it expires. So treat this error as "not revoked yet": repeat the call until it succeeds,
and do not restart the process in between if you can avoid it.

## Budgets

A task's `budget` has `maxCalls`, `maxConcurrent`, `maxCost` and `deadline` (clock
milliseconds). Costs are integers in a unit you choose. A tool declares `maxCost`; the
executor reserves that amount on the task and every ancestor at admission, and the handler
may return a smaller `actualCost`. With no `actualCost`, the full `maxCost` is charged.

- Budgets are never reset. Calls, spending and reservations survive a restart.
- An `UNKNOWN` action keeps its reservation and its concurrency slot until reconciled.
- `snapshot(taskId)` returns `{ calls, concurrent, spent, reserved, sensitive, untrusted }`.
- The deadline is checked again just before the handler is called. A call that expires
  while being persisted settles `FAILED` at zero cost, and the handler does not run.
- The backend or provider must enforce the declared maximum: the executor counts what the
  handler reports.

A system clock that steps backward makes the next start fail with `CLOCK_INVALID`. After
checking the host clock, start once with `acceptClockSkewMs`; the executor records
`CLOCK_SKEW_ACCEPTED` and continues.

## Memory

`registerMemoryTools()` registers `memory.read` and `memory.write` and returns their
fingerprints for you to approve. Grants name exact entry IDs.

- A write names the version it expects (`ifVersion`). If the entry changed, the call fails
  with `MEMORY_VERSION_CHANGED` and settles `FAILED` at zero cost, because nothing was
  written.
- A read returns a labelled, versioned envelope. Reading a sensitive entry makes the
  reader's family sensitive.
- Content written by a family that has read outside content is marked `untrusted`, and
  reading it marks the reader's family the same way. `importMemory({ …, untrusted: true })`
  sets the mark on content the host imports.
- `importMemory()` is the host's own write. Imported entries are sensitive unless you pass
  `sensitive: false`.
- `quarantineMemory(tenantId, entryId)` blocks an entry and every entry derived from it.
  It fails with `MEMORY_UNAVAILABLE` if the tenant has no such entry.
- `rollbackMemory(tenantId, entryId, version)` appends an old version as the newest one.
  It never lowers sensitivity. History is kept; quarantine is the only form of deletion.

Labels follow data only through these tools and through `sourceTaskId` handoffs. A file
the agent reads some other way carries no label, so label imported workspaces at the
session boundary.

## Sandbox

`@shieldaai/agent-guard-executor/sandbox` runs a command over selected copies of workspace
files in a Docker container that is non-root, read-only, without capabilities and without
network. It needs a Linux Docker daemon; on macOS and Windows that means a local Linux VM.

- `createSandboxTool(options)` returns a tool that puts every run behind the executor:
  the approval is bound to the exact bytes copied into the container, and a changed input
  needs a new review.
- `ArtifactBroker` signs a receipt for each input, export, stdout and stderr with the
  tenant, content hash, sensitivity and source tasks. Stream receipts cover the exact bytes
  written (`stdoutBase64`, `stderrBase64`). Raw input is sensitive unless the host says
  otherwise.
- `admitBuildArtifact()` admits an externally built file only with a signed attestation
  that matches the host's `buildPolicy`. See the
  [build artifact guide](https://github.com/ShieldaAI/agent-guard/blob/main/docs/guides/build-artifact-admission.md).
- Exports are reviewed by hash and written with `writeReviewedExports()`.

One path rule applies to inputs, exports, receipts, build policy and the private-file
adapter: a relative path of at most 240 UTF-8 bytes, in NFC, with `/` separators, no `.` or
`..` segment, no control character or any of `\ : * ? " < > |`, no Windows device name,
and no two paths in a list that differ only by case. Paths are checked before anything
runs. Symbolic links and hard-linked files are refused.

Windows needs a fixed local drive and Windows PowerShell; follow the
[deployment profiles](https://github.com/ShieldaAI/agent-guard/blob/main/deployment/README.md)
before enabling it there. The sandbox is not a networked coding-agent session, and a
signature does not make untrusted content trustworthy.

## Inventory (experimental)

`@shieldaai/agent-guard-executor/inventory` exports a read-only picture of what one tenant's
tasks may do: grants, budgets, usage, delegation and tool approval state. It is
experimental: the API may change in a minor release, and it makes no promise about
admission latency while it is polled frequently.

```ts
import { randomBytes } from 'node:crypto';
import { DurableExecutor } from '@shieldaai/agent-guard-executor';
import { createInventoryObserverToken, startInventoryServer } from '@shieldaai/agent-guard-executor/inventory';

const executor = new DurableExecutor({
  database: ':memory:',
  encryptionKey: randomBytes(32),
  inventory: { companyId: 'acme', sourceId: 'executor-eu-1', enrollmentGeneration: 'enrollment-1' },
});
// Direct, synchronous read for the host.
console.log(executor.inventorySnapshot({ tenantId: 'acme' }).ledgerRevision);

// Separate loopback listener for a collector, with its own credential.
const token = createInventoryObserverToken();
const observer = await startInventoryServer({
  executor,
  observers: [{ token, tenantIds: ['acme'], profile: 'core' }],
});
const response = await fetch(`${observer.url}/v1/inventory/snapshot`, {
  method: 'POST',
  redirect: 'error',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ tenantId: 'acme' }),
});
console.log(response.status);
await observer.close();
executor.close();
```

- A snapshot covers exactly one tenant and is complete: there are no filters or pages. A
  limit that is exceeded fails with `INVENTORY_LIMIT_EXCEEDED`; nothing is truncated.
- Snapshots contain no credentials, arguments, results, memory or events. Resource and
  recipient identifiers are keyed hashes unless `inventory.referenceMode` is `'raw'`.
  Task, principal and tool names are visible, so keep secrets out of identifiers.
- Reading a snapshot runs no policy, parser or handler and changes nothing in the ledger.
- `ledgerRevision` is the ledger-wide commit counter. An observer scoped to one tenant can
  see that writes happened for other tenants, but not what they were or for whom.
- Observer tokens cannot call task or admin routes, and task tokens cannot read inventory.
- `validateInventoryManifest()` and `composeInventorySnapshot()` add host-declared agents,
  deployments and resource bindings (`profile: 'host'`); `loadInventoryManifestFile()`
  reads the manifest from a private file. `composeMcpInventorySnapshot()` adds MCP
  connection state (`profile: 'host-mcp'`). A manifest can describe, never grant.
  Manifest v3 adds declared paths around the guard (`directAccess`); v4 adds each
  deployment's declared network isolation (`networkIsolation`: segment, egress and
  sandbox). A host snapshot with a v3 or v4 manifest is inventory schema v2.
- All listeners of one executor share one worker and must use the same `workerScheduling`
  and `reuseUnchangedMs`; a different value is refused with `INVENTORY_CONFIG_INVALID`.
- After a restore, clone, key rotation or change of profile, use a new
  `enrollmentGeneration`.

The [cartography guide](https://github.com/ShieldaAI/agent-guard/blob/main/docs/guides/agent-cartography.md)
and the [inventory contract](https://github.com/ShieldaAI/agent-guard/blob/main/docs/agent-cartography-contract.md)
describe the manifest versions, the observer's HTTP rules and the collector.

## Built-in tools and adapters

Each of these returns a `ToolDefinition` for the host to register and approve.
`publicToolDefinition(tool)` returns only the metadata that is safe to show a model.

- `createPrivateFileTools({ directory, tenantId, resourcePrefix })`: `.read` and `.write`
  for a private directory the executor owns. A prepared call is bound to the file's
  version and rechecked at dispatch; writes need approval by default and are atomic. Keep
  the directory out of every sandbox workspace.
- `createHttpGetTool()`: fixed, host-approved JSON URLs behind agent-facing aliases, with
  an optional ETag bound at preparation.
- `createOutboundJsonTool()`: sends `{ recipient, payload }` to one configured endpoint.
  The credential comes from a host callback after admission and never reaches the agent.
  Writes are never retried.
- `createModelTool()`: a fixed model, tenant and recipient with a host provider callback;
  each request reserves its cost first. `createExecutorModelProvider()` adapts it to a
  provider interface.
- `createRestrictedFetch(policy)`: a `fetch` limited to exact origins. It checks resolved
  addresses, refuses private addresses unless listed, ignores proxy settings, never follows
  redirects, and bounds bytes and time.
