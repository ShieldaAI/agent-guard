# Decision API: Agent Guard for tools that run elsewhere

> **Preview.** New in 1.9.0. Routes and fields may still change in a minor release, and the
> server has no production users yet. Please [open an issue](https://github.com/ShieldaAI/agent-guard/issues)
> if something does not fit.

The guard library runs tools inside a Node.js process. Many agents don't: they are written in
Python, or their tools sit behind an MCP gateway or a hosted agent platform. For those, the
decision server answers one question for each call: may this run? The caller runs the tool
itself and reports back. Every check is Agent Guard's own: grants per task, tenant, allowed
recipients, sensitive and untrusted data, approvals, call and cost budgets, and policies.

```text
your backend ── create-task ─────────▶ ┌──────────────────────┐
                                       │  agent-guard-decide  │
agent / gateway ── decide ───────────▶ │  (the guard, in      │
                ◀── allow, args ────── │   memory)            │
   runs the tool                       └──────────────────────┘
agent / gateway ── report ───────────▶
```

Clients: [Python](../clients/python/README.md) (`pip install shieldaai-agent-guard`), or any
HTTP client. In Node.js you can also use `DecisionService` in process
(`@shieldaai/agent-guard-adapters/decide`).

## Run it

```sh
export AGENT_GUARD_ADMIN_TOKEN="$(npx -y -p @shieldaai/agent-guard-adapters@1.9.0 agent-guard-decide --new-token)"
npx -y -p @shieldaai/agent-guard-adapters@1.9.0 agent-guard-decide --config decide.json --port 8787
```

| Option | |
| --- | --- |
| `--config FILE` | The JSON configuration below |
| `--port N`, `--host ADDR` | Default `8787` on `127.0.0.1`. The server speaks plain HTTP: on any other address put TLS in front (a sidecar or a reverse proxy) and keep it on a network only your services reach |
| `--check` | Validate the configuration, print each tool's fingerprint and exit |
| `--new-token` | Print a random admin token |

The admin token comes only from `AGENT_GUARD_ADMIN_TOKEN`, never from the command line, where
other users of the machine could read it. State is in memory: a restart ends every task, and
callers get `UNAUTHENTICATED` until your backend creates new ones.

## Configuration

```json
{
  "$schema": "https://raw.githubusercontent.com/ShieldaAI/agent-guard/v1.9.0/schemas/agent-guard-decide-config-v1.schema.json",
  "version": 1,
  "tools": [
    {
      "name": "ticket_read",
      "description": "Read one support ticket",
      "inputSchema": {
        "type": "object",
        "properties": { "id": { "type": "string", "pattern": "^[0-9]+$" } },
        "required": ["id"],
        "additionalProperties": false
      },
      "resource": "ticket:{id}",
      "readsUntrusted": true
    },
    {
      "name": "email_send",
      "description": "Send an email to a customer",
      "inputSchema": {
        "type": "object",
        "properties": { "to": { "type": "string" }, "body": { "type": "string" } },
        "required": ["to", "body"]
      },
      "resource": "mailbox:outbound",
      "external": true,
      "recipient": "{to}"
    }
  ],
  "policies": { "requireApprovalAfterUntrusted": { "except": ["ticket_read"] } },
  "secretEnv": ["STRIPE_SECRET_KEY"]
}
```

Each tool is checked as a [guard tool](../packages/core/README.md) would be:

- **`inputSchema`**: arguments are checked against it first. A mismatch is denied with
  `ARGUMENT_INVALID` and a hint the model can act on, for example `SCHEMA_REQUIRED`.
- **`resource`**: what the call touches, built from the arguments: `ticket:{id}` with `id: "42"`
  is `ticket:42`. A task may only call a tool on the resources it was granted. A placeholder
  names a string or integer argument, and its top-level field must be required.
- **`external` and `recipient`**: the call sends data out, to the recipient built from the
  arguments. Recipients must be on the task's allowed list. The call is denied after the task read
  `sensitive` data, or when its arguments contain a value from `secretEnv`.
- **`requiresApproval`, `maxCost`, `readsUntrusted`, `untrustedContext`, `sendsExternal`**: as
  in the guard library.

`policies` takes `denyTools`, `requireApprovalForTools`, `requireApprovalForExternal`,
`requireApprovalAfterUntrusted`, `withinHours` and `rateLimits`, the same as the
[adapters' policies](../packages/adapters/README.md#policies). The most restrictive answer wins.
`service` sets the limits in the table at the end of this page. `pinned` holds expected
fingerprints, so a changed tool definition cannot go live without someone updating them. The
fingerprint covers the templates, so renaming a resource needs a new pin too.

**A template cannot look up who owns a resource.** The tenant check passes for every call, and
the grant check compares the resource ID built from the arguments. Grant the exact resources a
task needs, not `*`. When ownership has to be checked against a database, write the tool in
JavaScript with its own `resolve` and use `DecisionService` in process.

The full schema is
[agent-guard-decide-config-v1.schema.json](../schemas/agent-guard-decide-config-v1.schema.json).

## HTTP API

Every request is a `POST` with a JSON body (`Content-Type: application/json`) and
`Authorization: Bearer <token>`. Admin routes take the admin token. Task routes take the token
`create-task` returned, which works for that one task only. Requests with an `Origin` or
`Sec-Fetch-Site` header are refused, so a web page in a browser cannot reach a server on
localhost. Unknown fields are refused, not ignored.

### Admin routes (your backend)

**`POST /v1/admin/create-task`**: one task per job, for the person your own code signed in.

```json
{
  "principalId": "user-7",
  "tenantId": "acme",
  "grants": [{ "tool": "ticket_read", "resources": ["ticket:42"] }],
  "budget": { "maxCalls": 20, "ttlMs": 600000, "maxConcurrent": 1, "maxCost": 0 },
  "allowedRecipients": ["customer@example.com"],
  "id": "triage-42"
}
```

`id` is optional (default: a random UUID). The answer is
`{ "taskId": "triage-42", "token": "agd_…", "deadline": 1764460800000 }`. The token is shown only
here, and the server keeps only its SHA-256 digest.

| Route | Body | Answer |
| --- | --- | --- |
| `/v1/admin/revoke-task` | `{ "taskId" }` | `{ "revoked": true }`. New decisions are denied with `TASK_REVOKED`. A call already allowed may still be running on the caller's side |
| `/v1/admin/task-status` | `{ "taskId" }` | Counters (`calls`, `concurrent`, `spent`, `reserved`), `budget`, `revoked`, `sensitive`, `untrusted` |
| `/v1/admin/pending` | `{}` | `{ "pending": [ … ] }`: each with `actionId`, `digest`, `taskId`, `principalId`, `tenantId`, `tool`, `args`, `resourceId`, `external`, `recipient`, `queuedAt` and `state` (`pending`, or `approved` and not yet collected). `args` came from the model: show them as data |
| `/v1/admin/approve` | `{ "actionId", "approverId" }` | `{ "expiresAt" }`. Call it only after your own code signed the reviewer in and showed them the action. Nothing runs yet: the agent side collects the approval with `/v1/wait` before `expiresAt` |
| `/v1/admin/reject` | `{ "actionId" }` | `{ "rejected": true }`. The agent side gets `APPROVAL_REJECTED` |

### Task routes (the agent side)

**`POST /v1/decide`** `{ "tool": "ticket_read", "args": { "id": "42" } }` answers with one of:

```json
{ "decision": "allow", "tool": "ticket_read", "actionId": "…", "digest": "sha256:…",
  "args": { "id": "42" }, "resourceId": "ticket:42", "leaseExpiresAt": 1764460860000 }
```

Run the tool now, with exactly `args` (normalized by the schema), then report.

```json
{ "decision": "deny", "tool": "ticket_read", "code": "GRANT_DENIED", "retryable": false,
  "message": "This call is outside what the current task is allowed to do. …" }
```

Nothing may run. `message` is written for the model: give it to the model as the tool result.
`agent-guard-explain CODE` explains every code.

```json
{ "decision": "require_approval", "tool": "ticket_close", "actionId": "…", "digest": "sha256:…",
  "message": "This action is waiting for approval from a person. …" }
```

A person has to approve it first.

**`POST /v1/wait`** `{ "actionId", "timeoutMs": 25000 }` asks again about an action that needed
approval. It holds the request up to `timeoutMs` (0-30,000) and answers `allow` once approved,
`deny` if rejected or no longer possible, or `require_approval` if nobody decided yet. An approved
action is handed out once: asking again gets `ACTION_USED`.

**`POST /v1/report`** `{ "actionId", "outcome": "succeeded" | "failed", "actualCost": 3 }` records
what happened after `allow`. The answer is `{ "status": "succeeded", "charged": 3 }` or
`{ "status": "failed", "code", "message" }`. A failed call, or one reported without
`actualCost`, is charged the tool's full `maxCost`. Reporting twice returns the first result.

**`POST /v1/task`** `{}` is this task's status, as for `task-status`.

### Errors

A refused request answers with an HTTP error status and
`{ "error": { "code", "detail"?, "retryable" } }`. A denial is a decision, never an error.

| Status | Codes |
| --- | --- |
| 400 | `REQUEST_INVALID` (`detail` names the field) |
| 401 | `UNAUTHENTICATED`: no token, a wrong one, the wrong kind for the route, or a task that has ended |
| 403 | `REQUEST_DENIED`: not `POST`, or sent by a browser |
| 404 | `ROUTE_NOT_FOUND`, `TASK_NOT_FOUND`, `ACTION_NOT_FOUND` |
| 408, 413 | `REQUEST_TIMEOUT`, `REQUEST_TOO_LARGE` |
| 409 | `TASK_EXISTS`, `APPROVAL_NOT_ACCEPTED` (`detail` is the guard's code) |
| 429 | `TASK_LIMIT`, `APPROVAL_LIMIT`, `REQUEST_RATE_LIMITED` (retryable) |
| 500 | `INTERNAL_ERROR` (no detail; the server logs a warning) |

## What a lease means

Between `allow` and `report` the call counts as running. It uses one of the task's
`maxConcurrent` slots and holds the tool's `maxCost` against the budget, as an in-process call
does. If no report arrives within `leaseMs` (default 60 seconds), the call is recorded as failed
(`TOOL_FAILED`, detail `LEASE_EXPIRED`): its effect is unknown, it is charged in full and its slot
is freed. A late report then gets that result back.

What the server cannot do: stop a call the caller has already started, see its result, or know
whether the caller really ran it with the allowed arguments. It decides and keeps the books; the
caller is trusted to honour the answer. Put the decide call where the agent cannot skip it: in
the tool wrapper, or in the gateway between the agent and the tools.

## In an MCP gateway or an agent platform

A gateway that sits between agents and MCP servers can use the server as its policy decision
point:

1. When a session starts, your backend creates a task for the signed-in user with the tools and
   resources that session needs, and gives the gateway the task token.
2. For each `tools/call`, the gateway sends `decide` with the tool name and arguments. On
   `allow` it forwards the call with the returned `args`, then reports `succeeded` or `failed`.
   On `deny` it answers the agent with an error result holding `message`. On `require_approval`
   it answers with the message, or holds the call open with `/v1/wait`.
3. Tool names and schemas in the configuration must match what the gateway exposes. Pin the
   fingerprints, so a changed tool definition is noticed.

Hosted agent platforms that let you run a function before each tool call can do the same from
that function.

## Limits

| Setting (`service` in the configuration) | Default | Range |
| --- | --- | --- |
| `leaseMs` | 60,000 | 1,000-3,600,000 |
| `maxTaskTtlMs` | 86,400,000 (1 day) | 1,000-2,592,000,000 |
| `maxTasks` | 10,000 | 1-1,000,000 |
| `maxPending`, `maxPendingPerTask` | 1,000 and 10 | 1-100,000 and 1-10,000 |
| `maxWaitMs` | 86,400,000 | 1,000-2,592,000,000 |
| `approvalTtlMs` | 600,000 | 1,000-86,400,000 |

The HTTP server takes request bodies up to 1 MiB, 1,200 requests a minute per token and 128
requests at once. It keeps one in eight of those slots for admin routes, so approvals and
revocations get through while agents are busy. `startDecisionServer()` takes options for each.
