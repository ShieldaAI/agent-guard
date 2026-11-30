# How Agent Guard's runtime checks compare

Agent Guard's guard library and its decision server ([decision API](decide-api.md)) decide, call by
call, whether an AI agent's tool call may run. This page sets them beside other tools that act at
runtime, using what each project says about itself in its own documentation, read on 2026-11-30.
Each claim links to its source. If something here is wrong or out of date, please
[open an issue](https://github.com/ShieldaAI/agent-guard/issues). For the scanner, Agent Guard
Check, see [How Agent Guard Check compares](comparison.md).

These tools answer different questions, and several work well together:

- **Policy engines** (OPA, Cerbos) answer "may this principal do this action on this resource?" from
  the request alone.
- **Agent gateways with policy** (Amazon Bedrock AgentCore Gateway and Policy, Permit MCP Gateway)
  sit in the path of every tool call and enforce rules there.
- **MCP gateways** (Docker MCP Gateway, Kong's AI MCP Proxy) isolate and route MCP servers.
- **Guardrails** (NVIDIA NeMo Guardrails, Meta LlamaFirewall) check content: injections, unsafe
  code, malformed calls.
- **Agent identity** (Microsoft Entra Agent ID) gives agents identities and access governance.

## At a glance

| | Agent Guard | AgentCore Policy | Permit MCP Gateway | Cerbos | OPA | Docker MCP Gateway |
| --- | --- | --- | --- | --- | --- | --- |
| Kind | Library and self-hosted decision server | Policy for AgentCore Gateway (managed AWS service) [¹](#amazon-bedrock-agentcore) | Hosted or self-hosted MCP gateway [²](#permit-mcp-gateway) | Policy decision point [³](#cerbos) | Policy engine [⁴](#open-policy-agent) | Local MCP proxy [⁵](#docker-mcp-gateway) |
| Who runs the tool | The guard (library), or the caller after `allow` (decision server) | The gateway, inline [¹](#amazon-bedrock-agentcore) | The gateway, inline [²](#permit-mcp-gateway) | The caller [³](#cerbos) | The caller (the agent harness) [⁴](#open-policy-agent) | The gateway, inline [⁵](#docker-mcp-gateway) |
| Decision sees | Task, principal, tenant, tool, checked arguments, resource, recipient, and the task's state (calls, cost, calls in flight, sensitive and outside-content marks) | Principal, tool, arguments; earlier calls in the session [¹](#amazon-bedrock-agentcore) | Agent, approving person, tool, server, trust level [²](#permit-mcp-gateway) | Principal, action, resource attributes (arguments can be one) [³](#cerbos) | What the harness sends: tool calls and parameters [⁴](#open-policy-agent) | Per-tool enable/disable in profiles [⁵](#docker-mcp-gateway) |
| State that changes later decisions | Yes: per [task family](glossary.md) (sensitive data read, outside content read, calls, cost, calls in flight) | Yes: temporal policies over earlier calls in a caller-named session, windows up to 24 hours [¹](#amazon-bedrock-agentcore) | Session identity checks; does not classify returned data [²](#permit-mcp-gateway) | No: stateless [³](#cerbos) | None described [⁴](#open-policy-agent) | Not stated |
| Approval by a person | Bound to one exact call (digest of tool, arguments, resource), single use | A policy can require an earlier approval call with matching fields within a time window; single use not stated [¹](#amazon-bedrock-agentcore) | One request per held call, then it runs; Enterprise plans [²](#permit-mcp-gateway) | Through iProov, a single-use credential for one action [³](#cerbos) | Not stated | Not stated |
| Budgets | Calls, cost and concurrency per task your backend creates, with cost held for calls in flight | `count` and `sum` per caller-named session (a new session starts a new count); per-user rate limits [¹](#amazon-bedrock-agentcore) | Rate limits (HTTP 429) [²](#permit-mcp-gateway) | Not stated | Not stated | CPU and memory limits per container [⁵](#docker-mcp-gateway) |
| Tool definitions pinned | With pins (`pinned` in `registerApprovedTools` and the server configuration), and with `@shieldaai/agent-guard-mcp`, where every definition starts unapproved and you approve it by its reviewed digest: a changed definition is refused until reviewed | Not stated (the policy schema is generated from the tools) [¹](#amazon-bedrock-agentcore) | Not stated | Not stated | Not stated | Docker's own `mcp/` catalog images pinned by digest and signature [⁵](#docker-mcp-gateway) |
| Detects prompt injection | No | Not stated | Not claimed: an optional LLM judge grades each call against the server's intent and, Permit says, can miss an injected call [²](#permit-mcp-gateway) | No | No | Out of scope [⁵](#docker-mcp-gateway) |
| License | Apache-2.0 | Managed service; the Dogwood engine is Apache-2.0 [¹](#amazon-bedrock-agentcore) | Not stated | Apache-2.0 [³](#cerbos) | Apache-2.0 [⁴](#open-policy-agent) | MIT [⁵](#docker-mcp-gateway) |
| Runs where | Anywhere Node.js 22 runs; no account | AWS regions that support it [¹](#amazon-bedrock-agentcore) | Hosted, or your own on Enterprise [²](#permit-mcp-gateway) | Your own, plus Cerbos Hub [³](#cerbos) | Your own [⁴](#open-policy-agent) | Your machine [⁵](#docker-mcp-gateway) |

## Where Agent Guard differs

- **Labels, not history queries.** A tool is declared `sensitive`, `readsUntrusted` or `external`
  once, and the guard applies the consequences to every task: after a sensitive read, external
  calls are denied; after outside content, the tools you chose need a person. AgentCore's temporal
  policies can express similar rules, written per rule as conditions on earlier calls, within
  windows of up to 24 hours and a limit of 20 temporal policies per engine
  [¹](#amazon-bedrock-agentcore).
- **Approvals bound to one exact call.** An approval is issued for the digest of one prepared call
  (tool, normalized arguments, resource, task) and is spent when that call starts; any other call
  needs its own. On the decision server, asking again for the same call collects it.
- **The caller can run the tool.** The decision server answers `allow` with the checked arguments,
  holds the call's concurrency slot and maximum cost until the caller reports, and records a call
  never reported as failed with an unknown effect. That suits Python agents and existing gateways
  that already run tools. The managed gateways run the tool themselves; OPA and Cerbos return a
  decision but keep no record of what ran.
- **Tool definitions pinned by fingerprint.** In one process, a tool whose name, description,
  schema or labels changed is refused until someone approves the new definition; with
  `@shieldaai/agent-guard-mcp`, every MCP definition starts unapproved until you approve its
  reviewed digest. Tools registered at start-up are approved
  as they are unless you give pins, so pin the fingerprints and a changed tool cannot reach a model
  unreviewed.
- **Self-hosted, open source, no account.** It runs in your process or next to it, with no cloud
  service. AgentCore Policy is an AWS managed service; Permit's own-hosted gateway needs an
  Enterprise plan [²](#permit-mcp-gateway).

## What the others do that Agent Guard does not

- **AgentCore Gateway and Policy** run as a managed AWS service with Cedar policies, identity from
  OAuth or IAM, per-user rate limits, and filtering of `tools/list` to tools a caller could be
  allowed. Enforcement is inline, so a caller cannot skip it [¹](#amazon-bedrock-agentcore). With
  the decision server, the caller is trusted to honour the answer. AgentCore's temporal policies
  can also match fields of earlier calls' results, such as an approval call that returned
  `approved: true` [¹](#amazon-bedrock-agentcore); the decision server never sees results.
- **Permit MCP Gateway** adds a consent flow with trust levels and expiry, an LLM judge that grades
  each call against the task's intent, and checks for agent identity drift [²](#permit-mcp-gateway).
- **OPA and Cerbos** are general policy engines with their own languages, widely deployed for far
  more than agents [³](#cerbos) [⁴](#open-policy-agent). Agent Guard's policies are code or a fixed
  set of JSON options.
- **Docker MCP Gateway** runs each MCP server in a container with resource limits, verifies the
  signatures of Docker's own `mcp/` catalog images, blocks secrets in arguments and responses by
  default, and can restrict the network [⁵](#docker-mcp-gateway). **Kong's AI MCP Proxy** adds
  per-tool ACLs for consumers and OAuth 2.1 for MCP, in Kong's Enterprise offering
  [⁶](#kong-ai-mcp-proxy).
- **NeMo Guardrails** validates tool calls against declared tools and their schemas, and checks
  that tool results link to earlier calls [⁷](#nvidia-nemo-guardrails). **LlamaFirewall** detects
  prompt injection and jailbreaks, audits an agent's reasoning for goal hijacking, and scans
  generated code [⁸](#meta-llamafirewall). Agent Guard detects none of these; it limits what a
  misled agent can do.
- **Microsoft Entra Agent ID** gives agents managed identities, sponsors, Conditional Access and
  audit logs [⁹](#microsoft-entra-agent-id). Agent Guard takes the principal and tenant from your
  own sign-in and has no identity provider.

## Using them together

- A gateway you control can call the decision server before each `tools/call` and report after
  it, adding task grants, approvals and budgets to its isolation and routing. With an off-the-shelf
  gateway this needs a hook that calls an outside service before each call; the pages cited here
  do not document one for Docker's or Kong's gateways (Kong would need a custom plugin).
- A guardrail in front of the model (LlamaFirewall, NeMo Guardrails) catches injected content;
  Agent Guard limits what a call that gets through can reach.
- On AWS, AgentCore Policy enforces inline at the gateway; Agent Guard fits where tools run outside
  it, or where you need to run without a cloud service.

## Sources

Read on 2026-11-30, and the claims about AgentCore, Permit, Cerbos, OPA, Docker, Kong and Entra
were checked again the same day against the linked pages, quoting their wording. Every claim above
is a paraphrase with its link.

### Amazon Bedrock AgentCore

¹ [Policy generally available
(2026-03-03)](https://aws.amazon.com/about-aws/whats-new/2026/03/policy-amazon-bedrock-agentcore-generally-available);
[Policy core
concepts](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-core-concepts.html)
(principal, tool, `context.input`, schema generated from the tools, default deny); [Temporal
policies](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-temporal.html)
(session ID header, `formerly within`, `since within`, `count`, `sum`, 20 per engine, 24-hour
windows, sessions ended when a temporal policy changes); [Introducing
Dogwood](https://aws.amazon.com/blogs/opensource/introducing-dogwood-runtime-verification-for-ai-agents/)
(the confidential-information and approval examples); [New capabilities in AgentCore
(2026-08-06)](https://aws.amazon.com/blogs/machine-learning/control-agent-behaviors-and-cost-beyond-a-single-action-new-capabilities-in-amazon-bedrock-agentcore/)
(session spending, recorded approvals, per-user rate limits, Dogwood under Apache-2.0); [Gateway
with
Policy](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/use-gateway-with-policy.html)
(inline enforcement, filtered `tools/list`, MCP tools only).

### Permit MCP Gateway

² [Overview](https://docs.permit.io/permit-mcp-gateway/overview) (agent and person checks, trust
levels, returned data not classified, hosting, rate limits); [Human in the
loop](https://docs.permit.io/permit-mcp-gateway/human-in-the-loop/) (one request per held call,
Enterprise plans); [Advanced
features](https://docs.permit.io/permit-mcp-gateway/advanced-features/) (LLM judge, identity
drift); [Announcement](https://www.permit.io/blog/announcing-permit-mcp-gateway).

### Cerbos

³ [cerbos/cerbos](https://github.com/cerbos/cerbos) (stateless PDP, Apache-2.0); [Dynamic
authorization for MCP
servers](https://www.cerbos.dev/features-benefits-and-use-cases/dynamic-authorization-for-MCP-servers);
[Governing AI agents at the
gateway](https://www.cerbos.dev/blog/governing-ai-agents-at-the-gateway-with-cerbos-and-agentgateway)
(arguments as a resource attribute); [Human-in-the-loop approval with
iProov](https://www.cerbos.dev/blog/human-in-the-loop-approval-for-ai-agents-cerbos-iproov)
(single-use credential for one action).

### Open Policy Agent

⁴ [OPA documentation](https://www.openpolicyagent.org/docs) (decision decoupled from enforcement,
Apache-2.0); [Agent tool calling](https://www.openpolicyagent.org/docs/agent-tool-calling) (the
harness sends tool calls and runs them only when nothing is denied).

### Docker MCP Gateway

⁵ [docker/mcp-gateway](https://github.com/docker/mcp-gateway) (MIT, per-tool profiles) and its
[security document](https://github.com/docker/mcp-gateway/blob/main/docs/security.md) (secret
blocking, call logging, signature verification, container limits, network restriction, injection
and description poisoning out of scope); [Docker's MCP Gateway
docs](https://docs.docker.com/ai/mcp-catalog-and-toolkit/mcp-gateway/).

### Kong AI MCP Proxy

⁶ [AI MCP Proxy plugin](https://developer.konghq.com/plugins/ai-mcp-proxy/) (Enterprise, per-tool
ACLs); [AI MCP OAuth2 plugin](https://developer.konghq.com/plugins/ai-mcp-oauth2/).

### NVIDIA NeMo Guardrails

⁷ [NVIDIA-NeMo/Guardrails](https://github.com/NVIDIA-NeMo/Guardrails) (Apache-2.0; the application
runs tools); [Tool-calling
rails](https://docs.nvidia.com/nemo/guardrails/configure-guardrails/guardrail-catalog/tool-calling).

### Meta LlamaFirewall

⁸ [LlamaFirewall README](https://github.com/meta-llama/PurpleLlama/tree/main/LlamaFirewall)
(PromptGuard 2, AlignmentCheck, CodeShield, trace scanning) and its
[license](https://github.com/meta-llama/PurpleLlama/blob/main/LlamaFirewall/LICENSE) (MIT).

### Microsoft Entra Agent ID

⁹ [What is Microsoft Entra Agent
ID](https://learn.microsoft.com/en-us/entra/agent-id/what-is-microsoft-entra-agent-id)
(identities, sponsors, Conditional Access, audit logs; extending Entra security to agents needs
Microsoft Agent 365).
