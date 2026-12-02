# @shieldaai/agent-guard-executor

> **Labs.** The root, `/sandbox`, `/ops` and `/pilot` exports and the ledger format follow semantic
> versioning, but the executor as a whole is early: it has been exercised by this repository's tests
> and pilot tooling, not by production users. `/inventory` is experimental. If you only need tool
> permissions, approvals and budgets in one process, use the core guard
> ([`@shieldaai/agent-guard`](https://github.com/ShieldaAI/agent-guard/blob/main/packages/core/README.md)) alone.

The durable executor for Agent Guard: it authorizes AI-agent tool calls and keeps tasks,
budgets, revocations, used approvals and outcomes in an encrypted SQLite ledger, so they
survive a restart. It serves agents through a task-scoped HTTP API, and a prepared call
runs at most once.

In this document, **the guard** is the core package, **the executor** is this package, and
**the host** is your trusted application code. If you do not need state that survives a restart,
use the guard alone; see the
[package guide](https://github.com/ShieldaAI/agent-guard/blob/main/docs/package-guide.md).

## Install

```sh
npm install @shieldaai/agent-guard-executor
```

Requires Node.js 22.13 or newer. No account or hosted service is needed.

## Quick example

```ts
import { randomBytes } from 'node:crypto';
import { DurableExecutor, startExecutorServer } from '@shieldaai/agent-guard-executor';

// In production, use a private database directory and a persistent protected key.
const executor = new DurableExecutor({ database: ':memory:', encryptionKey: randomBytes(32) });

// 1. The host registers a tool and approves its exact definition.
const fingerprint = executor.registerTool({
  name: 'report.read',
  description: 'Read a public report',
  parse(value) {
    if (value !== null) throw new Error('Expected null');
    return null;
  },
  resolve: () => ({ resourceId: 'public', tenantId: 'acme' }),
  execute: () => ({ value: 'Public report' }),
});
executor.approveTool('report.read', fingerprint);

// 2. The host creates a task: who it acts for, what it may call, and its budget.
const credential = executor.createTask({
  id: 'report-task',
  principalId: 'user-7',
  tenantId: 'acme',
  grants: [{ tool: 'report.read', resources: ['public'] }],
  budget: { maxCalls: 5, maxConcurrent: 1, maxCost: 0, deadline: Date.now() + 60_000 },
});

// 3. A call is prepared, then executed once.
const action = await executor.prepare('report-task', { tool: 'report.read', args: null });
console.log(await executor.execute('report-task', action.id)); // 'Public report'

// 4. Agents get only a task token and the server URL, never the executor object.
const server = await startExecutorServer({
  executor,
  adminToken: randomBytes(32).toString('base64url'),
  operatorId: 'authenticated-operator',
});
console.log(credential.taskId, server.url);
await server.close();
executor.close();
```

## Keeping state across a restart

Give the executor a file instead of `:memory:` and a key you keep:

```js
const executor = new DurableExecutor({
  database: '/var/lib/my-service/guard/ledger.sqlite', // the directory is yours, mode 0700, real path
  encryptionKey, // the same 32 bytes at every start, from your secret store
});
```

| After a restart | |
| --- | --- |
| Kept | Tasks, budgets and what was spent, revocations, sensitivity marks, used approvals, receipts of finished calls. |
| Done again by your code | `registerTool` and `approveTool` for every tool: tools are code. The ledger keeps each approved definition, so `toolChanges(name)` shows what changed since the last approval before you approve again. |
| Done again by a person | Any action that was prepared or approved but had not run. Executing it fails with `POLICY_CHANGED`; prepare it again and have it reviewed. |
| Left for an operator | A call that was running when the process stopped is `UNKNOWN`. It is never retried; settle it with `reconcile`. |

[`examples/restart.mjs`](https://github.com/ShieldaAI/agent-guard/blob/main/examples/restart.mjs)
shows all of this in one runnable file. The directory rules are under
[Operations](docs/operations.md#operations).

## Import paths

| Path | Contents | Stability |
| --- | --- | --- |
| `@shieldaai/agent-guard-executor` | `DurableExecutor`, task server, `ExecutorClient`, tool adapters, network policy, model tool | semver |
| `…/sandbox` | Docker sandbox, artifact broker, build provenance | semver |
| `…/ops` | keyring, key custody, recovery, ledger format | semver |
| `…/pilot` | pilot review verification | semver |
| `…/inventory` | inventory observer, host manifest, MCP inventory | experimental |
| `…/internal` | building blocks for the Agent Ops app | no guarantee |

The ledger format also follows semantic versioning: every 1.x executor opens and migrates a
ledger written by `0.1.0-alpha.3` or later. A ledger newer than the running build is refused
with `STORE_FORMAT_UNSUPPORTED` and left unchanged. Downgrade is not supported.
`executor.ledgerFormat()` reports `{ formatVersion, schema, features }`.

## More documentation

| Page | What is in it |
| --- | --- |
| [Guide](docs/guide.md) | Tasks and tokens, approvals, unknown outcomes and reconciliation, budgets, memory, the Docker sandbox, the inventory (experimental), built-in tools |
| [Operations](docs/operations.md) | Running it: keys, custody and recovery, the command-line tools; limits; every error code |

## License

Apache-2.0. See [LICENSE](https://github.com/ShieldaAI/agent-guard/blob/main/LICENSE).
