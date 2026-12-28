# Control room: see and decide what a team of agents may do

For anyone who runs more than one agent and has to answer three questions without reading code: who
may do what, what is waiting for me, and what looks wrong. You write one team file. The guard
enforces it, and the page people open is drawn from the same file, so the two cannot disagree.

Preview, in `@shieldaai/agent-guard-adapters/control`. Node.js only. State is in memory, in one process.

## The team file

Every tool gets a few plain words. Every kind of agent gets a job, an owner and the list of things it
may touch.

```js
// team.mjs
export const team = {
  name: 'Corner Bakery',
  tools: {
    inbox_read: { does: 'read customer messages', effect: 'read' },
    customer_email: { does: 'email a customer', effect: 'send', names: { 'customer:ana@example.com': 'Ana' } },
    deploy: {
      does: 'put a new version online',
      effect: 'change',
      everyTime: true,
      names: { 'site:staging': 'the test site', 'site:production': 'the live shop' },
    },
  },
  agents: {
    'customer-writer': {
      job: 'Writes back to customers.',
      owner: 'Lena',
      can: {
        inbox_read: ['message:1'],
        customer_email: { on: ['customer:ana@example.com'], ask: true },
      },
      sendsTo: ['ana@example.com'],
      maxCalls: 10,
      hours: 8,
    },
    deployer: {
      job: 'Puts new versions online.',
      owner: 'Jonas',
      can: { deploy: { on: ['site:staging', 'site:production'], ask: ['site:production'] } },
      maxCalls: 20,
      hours: 8,
    },
  },
};
```

| Field | Meaning |
| --- | --- |
| `does` | The words after "can": `email a customer`. The page, the history and the warnings use them |
| `effect` | `read`, `change`, `run`, `send` or `pay`. Picks the icon and what counts as risky |
| `names` | Names for resource IDs, so people read "the live shop" and not `site:production` |
| `everyTime` | Every call needs its own yes. Use it for what cannot be undone. Always so for `pay`, unless you set `false` |
| `can` | A list of resource IDs: the agent does it on its own. `{ on, ask: true }`: a person says yes each time. `ask` can also list only some of the resources |
| `askAfter` | How many calls one agent may make on its own under this permission. After that it asks. A list limits what one call may do, this limits how often |
| `because` | Why something risky is fine. The page shows it and stops flagging it |
| `sendsTo`, `maxCalls`, `hours` | Exact recipients, most calls and most time for one agent |

Anything not in the file is refused. A misspelt field is an error, not an open door.

## Start it

`tools` are the definitions you already pass to `registerTool()`.

```js
import { ControlRoom, newControlKey, startControlServer } from '@shieldaai/agent-guard-adapters/control';

const room = new ControlRoom({
  team,
  tools,
  explain: ({ tool, args }) => (tool === 'customer_email' ? `Email ${args.to}` : undefined),
});
for (const kind of Object.keys(team.agents)) room.start(kind);

const server = await startControlServer({
  room,
  port: 7400,
  people: {
    Mia: { key: newControlKey(), may: 'decide' },
    Lena: { key: newControlKey(), may: 'own' }, // only for agents whose owner is Lena
  },
  agentKeys: { folder: '.agent-keys' },
});
// Give Mia this link privately: it holds her key. Never log it.
const link = server.link('Mia');
```

In your own agent loop, `const agent = room.start('deployer')` gives `agent.tools` (only its own
tools) and `agent.call`, the dispatcher the [provider adapters](../packages/adapters/README.md) take.

`start(kind, { id, tenantId })` starts as many agents of one kind as you need. The page shows them as
one row. With one tenant per customer, one team file serves them all: a tool's `resolve` says whose
resource it is, and an agent of another tenant is refused.

Rules that do not fit a list go in `rules: [{ says: 'Nothing on Sundays.', policy }]`. The page shows
`says`. The strictest answer wins.

## Agents in Claude Code, Codex, Cursor and other MCP clients

`agentKeys` writes one private file per agent. `agent-guard-connect` is a small MCP server that
turns that file into the agent's tools. In a Claude Code subagent:

```yaml
---
name: deployer
description: Puts new versions of the shop online.
tools: mcp__shop-deployer
mcpServers:
  - shop-deployer:
      type: stdio
      command: npx
      args: ["-y", "-p", "@shieldaai/agent-guard-adapters", "agent-guard-connect", "--key-file", "/path/to/.agent-keys/deployer.key"]
---
```

Keep the `tools` line. Without it a subagent also gets every tool of the main session, and those do
not go through the guard. An agent that has a shell of its own can read other key files: give agents
that need a shell a separate machine account or container.

## The page

1. **Waiting for an answer.** What would happen, in a sentence from `explain`. Whoever is signed in
   sees their own first (the name in `people` is the `owner` in the team file), and may open the ones
   for others. Yes runs that request, once. "Let it do the next few alone" covers 5 more calls of the
   same agent, tool, resource, version and recipient for one hour. It ends when the agent reads text
   from outside, never covers a call your `explain` warns about, and does not exist for `everyTime`
   tools, which every `pay` tool is unless you say otherwise.

   `explain` can return `{ says, show, warn, advice }`. `show` is what a person needs to decide, such
   as the text of a saved draft. `warn` puts your own red flag on the card, `advice` says what to do
   about it. With either, Yes has to be pressed twice.
2. **Worth knowing.** Known patterns, each with what to do:
   - reads outside text and can send or pay without asking;
   - may do something to everything;
   - was refused something, or failed halfway;
   - is close to its limit;
   - has a permission it never uses;
   - keeps people busy with the same question.

   These are fixed rules, not a judgement. An empty list is not proof that all is well.
3. **Who may do what.** First three short answers: who can spend money alone, who after a yes, and
   what is sent without anyone being asked. Then one row per kind of agent: what it does on its own, what it asks about, what it
   tried and was refused.
4. **What happened.** As a list in sentences, and as a picture you can play back.

Pause one kind of agent or everyone, or switch one tool off. New calls are refused at once, also those
that were already waiting. A call that is already running finishes.

The page never adds a permission. When an agent needs more, someone changes the team file, where the
change can be reviewed.

## A page to send or keep

```js
import { writeFileSync } from 'node:fs';
import { controlReport } from '@shieldaai/agent-guard-adapters/control';
writeFileSync('report.html', controlReport(room.snapshot({ arguments: false })));
```

One file, no server, nothing loaded from elsewhere, no buttons. `arguments: false` leaves out what the
waiting calls would send. Agent, tool and resource names stay in it.

## Limits

- At most 100 calls wait at once unless you raise `approvals.maxPending`. Past it, calls are refused
  and the page says how many questions nobody saw.
- Call `agent.stop()` when an agent's work is done. The room then forgets it and its id is free.
- One process, in memory. A restart forgets what was waiting, the counters, pauses and switches.
- The server speaks plain HTTP on this computer. For anyone else, put TLS and your own sign-in in
  front and name the host in `publicHosts`.
- Whoever holds a person's link can decide as that person. Give most people `own` or `watch`; every
  card says who can say yes to it.
- `own` also lets a person pause everyone, because stopping is always safe. Starting everyone again
  and switching tools off takes `decide`.
- The guard sees only calls that go through it. Tools the agent has elsewhere are not on the page;
  [Agent Guard Check](../packages/check/README.md) reads your agent configuration to find those.
