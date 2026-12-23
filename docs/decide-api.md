# Decision API: Agent Guard for tools that run elsewhere

> **Preview.** New in 1.9.0. Routes and fields may still change in a minor release, and the
> server has no production users yet. Please [open an issue](https://github.com/ShieldaAI/agent-guard/issues)
> if something does not fit.

The guard library runs tools inside a Node.js process. Many agents don't: they are written in
Python, or their tools sit behind an MCP gateway or a hosted agent platform. For those, the
decision server answers one question for each call: may this run? The caller runs the tool
itself and reports back. The checks are Agent Guard's own: grants per task and resource,
allowed recipients, sensitive and untrusted data, secrets in external calls, approvals, call
and cost budgets, and policies. (The tenant check also runs, but a tool declared in JSON always
belongs to the task's tenant; see [Configuration](#configuration).)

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
export AGENT_GUARD_ADMIN_TOKEN="$(npx -y -p @shieldaai/agent-guard-adapters@1.10.0 agent-guard-decide --new-token)"
npx -y -p @shieldaai/agent-guard-adapters@1.10.0 agent-guard-decide --config decide.json --port 8787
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
  "$schema": "https://raw.githubusercontent.com/ShieldaAI/agent-guard/v1.10.0/schemas/agent-guard-decide-config-v1.schema.json",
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
  `ARGUMENT_INVALID` and a hint the model can act on, for example `SCHEMA_REQUIRED`. Fields the
  schema does not list are refused (`SCHEMA_ADDITIONAL_PROPERTIES`): the caller runs the tool
  with these arguments, so none may skip the checks. At the top level `additionalProperties`
  must be absent or `false`; deeper down it must be `false` or say what the values are (a
  `type`, an `enum` or a `const`, as in `{ "type": "string" }`). Every field and every array's
  items must say what they hold in the same way; an `anyOf`, `oneOf` or `allOf` counts when each
  branch does (as pydantic writes an optional field). Anything else, such as a field with the
  empty schema `{}`, is refused when the server starts.
- **`resource`**: what the call touches, built from the arguments: `ticket:{id}` with `id: "42"`
  is `ticket:42`. A task may only call a tool on the resources it was granted. A placeholder
  names a string or integer argument, and its top-level field must be required. With two or
  more placeholders, the text between them must hold a separator (not a letter or digit), such
  as `:` or `/`, and values may not contain it: with `repo:{owner}/{name}`, an `owner` holding
  `/` is refused (`RESOLUTION_FAILED`), so two argument sets never name the same resource.
  `{a}{b}` and `{a}x{b}` are refused when the server starts. No value may contain `*`. The
  integer `1` and the string `"1"` do name the same resource; give the field one `type`.
- **`sensitive`**: the call reads sensitive data. Once a call that reads it has been allowed,
  the task's external calls are denied (`SENSITIVE_EGRESS_DENIED`).
- **`external` and `recipient`**: the call sends data out, to the recipient built from the
  arguments. Recipients must be on the task's allowed list. The call is denied after the task read
  `sensitive` data, or when its arguments contain a value from `secretEnv`.
- **`requiresApproval`, `maxCost`, `readsUntrusted`, `untrustedContext`, `sendsExternal`**: as
  in the guard library.

`secretEnv` names environment variables, each of which must be set to a value of 8 characters
or more when the server starts; otherwise it refuses to start and says which one. Their values
are refused in an external call's arguments (`SECRET_EGRESS_DENIED`).
`untrustedContextDefault` sets what tools without their own `untrustedContext` do once the task
read outside content (default `allow`). A tool's `metadata` is recorded in its fingerprint and
not interpreted.

`policies` takes `denyTools`, `requireApprovalForTools`, `requireApprovalForExternal`,
`requireApprovalAfterUntrusted`, `withinHours` and `rateLimits`, the same as the
[adapters' policies](../packages/adapters/README.md#policies). The most restrictive answer wins.
`service` sets the limits in the table at the end of this page. `pinned` holds expected
fingerprints, so a changed tool definition cannot go live without someone updating them. The
fingerprint covers the templates, so renaming a resource needs a new pin too.

**A template cannot look up who owns a resource.** The tenant check passes for every call, and
the grant check compares the resource ID built from the arguments. Grant the exact resources a
task needs, not `*`; a grant such as `ticket:*` is refused, since it would match only itself.
When ownership has to be checked against a database, write the tool in JavaScript with its own
`resolve` and serve it from your own process:

```js
import { AgentGuard } from '@shieldaai/agent-guard';
import { jsonSchemaParser, registerApprovedTools } from '@shieldaai/agent-guard-adapters';
import { DecisionService, startDecisionServer } from '@shieldaai/agent-guard-adapters/decide';

const guard = new AgentGuard();
const service = new DecisionService({ guard });
registerApprovedTools(guard, [
  service.tool({
    name: 'ticket_read',
    description: 'Read one support ticket',
    inputSchema: ticketSchema,
    parse: jsonSchemaParser(ticketSchema, { additionalProperties: 'reject' }),
    // Your own lookup: the guard compares the owner with the task's tenant.
    resolve: (args, task) => ({ resourceId: `ticket:${args.id}`, tenantId: tickets.ownerOf(args.id) }),
  }),
]);
await startDecisionServer({ service, adminToken: process.env.AGENT_GUARD_ADMIN_TOKEN, port: 8787 });
```

The full schema is
[agent-guard-decide-config-v1.schema.json](../schemas/agent-guard-decide-config-v1.schema.json).

## HTTP API

Every request is a `POST` with a JSON body (`Content-Type: application/json`) and
`Authorization: Bearer <token>`. Admin routes take the admin token. Task routes take the token
`create-task` returned, which works for that one task only. Requests with an `Origin` or
`Sec-Fetch-Site` header are refused, so a web page in a browser cannot reach a server on
localhost. Unknown fields are refused, not ignored, also inside `grants` and `budget`.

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
| `/v1/admin/pending` | `{}`, or `{ "taskId" }` or `{ "tenantId" }` to narrow it | `{ "pending": [ … ] }`: each with `actionId`, `digest`, `taskId`, `principalId`, `tenantId`, `tool`, `args`, `resourceId`, `external`, `recipient`, `queuedAt` and `state` (`pending`, or `approved` and not yet collected). `args` came from the model: show them as data |
| `/v1/admin/approve` | `{ "actionId", "approverId" }` | `{ "expiresAt" }`. Call it only after your own code signed the reviewer in and showed them the action. Nothing runs yet: the agent side collects the approval with `/v1/wait` before `expiresAt` |
| `/v1/admin/reject` | `{ "actionId" }` | `{ "rejected": true }`. The agent side gets `APPROVAL_REJECTED` |

### Task routes (the agent side)

**`POST /v1/decide`** `{ "tool": "ticket_read", "args": { "id": "42" }, "callId": "c-81f3" }` answers
with one of the three decisions below. `callId` (optional; letters, digits and `._:-`, up to 128)
makes the request safe to repeat: the same task sending the same `callId` again within `leaseMs`
gets the first answer back instead of a second call, so after a timeout just send it again.
Reusing a `callId` for another tool or other arguments is refused (`REQUEST_INVALID`). A repeat
answers for the call as it is now: the same `allow` while the call runs, `ACTION_USED` once it was
reported, the same final `deny`; a pending approval or a denial that may pass (`retryable`) is
decided again, so it collects an approval given since. Once the task is revoked, a repeated
`allow` answers `TASK_REVOKED`. A `callId` is remembered for `leaseMs` or five minutes,
whichever is shorter; repeated after that, it is a new call. One task may have 10,000 on record
at a time (`TASK_LIMIT` past that), and a request refused for its arguments is not recorded.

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
`agent-guard-explain CODE` explains each code. A full approval queue is a `deny` with
`APPROVAL_QUEUE_FULL`, not an error.

```json
{ "decision": "require_approval", "tool": "ticket_close", "actionId": "…", "digest": "sha256:…",
  "message": "This action is waiting for approval from a person. …" }
```

A person has to approve it first. The message tells the model so, and that the same call will run
once approved. Asking `decide` again for the same call (same tool, arguments and resource) returns
the same action rather than queuing it twice, and once a person approved it, that `decide`
collects the approval and answers `allow`. So an agent that simply retries later, or a framework
that calls the tool again, picks the approval up.

**`POST /v1/wait`** `{ "actionId", "timeoutMs": 25000 }` asks again about an action that needed
approval. It holds the request up to `timeoutMs` (0-30,000, default 0: answer at once) and
answers `allow` once approved, `deny` if rejected or no longer possible, or `require_approval` if
nobody decided yet. An approved action is handed out once: asking again gets `ACTION_USED`. If
it cannot start at that moment for a reason that passes (`CONCURRENCY_EXCEEDED`), the answer is
that `deny` and the approval stays usable; ask again later. A held wait counts against the
token's in-progress requests (8 by default).

**`POST /v1/report`** `{ "actionId", "outcome": "succeeded" | "failed", "actualCost": 3 }` records
what happened after `allow`. The answer is `{ "status": "succeeded", "charged": 3 }` or
`{ "status": "failed", "code", "detail", "message" }`; a `failed` report is recorded as
`TOOL_FAILED` with detail `CALLER_REPORTED_FAILURE`. `actualCost` goes only with `succeeded`
and must be between 0 and the tool's `maxCost` (otherwise 400, and the call stays open). A failed
call, or one reported without `actualCost`, is charged the tool's full `maxCost`. Reporting again
within `leaseMs` returns the first result.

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
| 429 | `TASK_LIMIT`, `REQUEST_RATE_LIMITED` (retryable) |
| 500 | `INTERNAL_ERROR` (no detail; the server logs a warning) |

## What a lease means

Between `allow` and `report` the call counts as running. It uses one of the task's
`maxConcurrent` slots and holds the tool's `maxCost` against the budget, as an in-process call
does. If no report arrives within `leaseMs` (default 60 seconds), or before the task's deadline
if that comes first, the call is recorded as failed (`TOOL_FAILED`, detail `LEASE_EXPIRED`): its
effect is unknown, it is charged in full and its slot is freed. A late report then gets that
result back. A `decide` whose answer the caller never received (a timeout, a dropped connection)
holds its slot until its lease ends, unless the caller sends it again with the same `callId` and
so gets the answer.

What the server cannot do: stop a call the caller has already started, see its result, or know
whether the caller really ran it with the allowed arguments. `actualCost` is what the caller
says, so the cost budget is only as honest as the caller. It decides and keeps the books; the
caller is trusted to honour the answer. Put the decide call where the agent cannot skip it: in
the tool wrapper, or in the gateway between the agent and the tools.

The admin token sees and approves every tenant's actions: keep it in one backend that does its
own sign-in and filters `pending` by tenant for each reviewer.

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
| `maxArgumentBytes` | 65,536 | 65,536-16,777,216 (over HTTP, the request body limit applies too) |

The HTTP server takes request bodies up to 1 MiB, 1,200 requests a minute per token, 8 requests in
progress per task token and 128 in all. It keeps one in eight of those slots for admin routes, so
approvals and revocations get through while agents are busy, and one task cannot take every slot
from the others. It accepts 256 connections. Off loopback, put it behind a proxy that limits
connections per client: anyone who can open connections can use them up before sending a token. On
loopback, the same is true of any process on the machine. `startDecisionServer()` takes an option
for each limit, and `agent-guard-decide` reads them from a `server` section:

```json
"server": { "maxActiveRequestsPerCredential": 16, "requestsPerMinutePerCredential": 3000 }
```

It also takes `maxActiveRequests`, `maxRequestBytes` and `requestTimeoutMs`.
