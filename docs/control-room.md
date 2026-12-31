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
| `talksTo` | Which other agents it may write to, and what about. See below |
| `uses` | On a tool: the credentials it needs, by their name under `credentials` |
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

## Agents that work together

Separate permissions stop an agent from using another one's tools. They do not stop it from asking
the other one to. It is the same as in a network: closing a port does not help when a trusted service
passes the request on. So the team file also says who may talk to whom, and text from outside keeps
its mark on the way.

```js
export const team = {
  name: 'Software company',
  credentials: { stripe: 'the Stripe key', mail: 'the mail key' },
  askAfterOutsideText: ['send', 'pay'],
  tools: {
    ticket_read: { does: 'read a ticket', effect: 'read' },
    refund: { does: 'refund a charge', effect: 'pay', uses: ['stripe'] },
    email: { does: 'email a customer', effect: 'send', uses: ['mail'] },
  },
  agents: {
    support: {
      job: 'Reads tickets.',
      can: { ticket_read: ['ticket:481'] },
      talksTo: { billing: 'double charges' },
      maxCalls: 30,
      hours: 8,
    },
    billing: {
      job: 'Refunds charges.',
      can: { refund: ['charge:481'] },
      talksTo: { mailer: { about: 'what to tell the customer', ask: true } },
      maxCalls: 30,
      hours: 8,
    },
    mailer: {
      job: 'Writes to customers.',
      can: { email: ['customer:ana@example.com'] },
      sendsTo: ['ana@example.com'],
      maxCalls: 20,
      hours: 8,
    },
  },
};
```

**Who may talk to whom.** Agents with `talksTo` get the tool `message_agent`, the ones they may write
to get `read_messages`. Both go through the guard like every other tool. It is one way: Billing can
answer Support only if Billing lists it too. With `ask: true` a person reads each message before it is
delivered. Agents of different tenants never reach each other. Address
an agent by kind when there is one of that kind, otherwise by id. At most 20 unread messages per sender
wait in an inbox. `onMessage` tells your code that an
agent has something to read, so you can give it a turn.

**Marks travel with the message.** An agent that has a tool marked `readsUntrusted` can be fed text by
anyone, so everything it writes is marked, from its first message. Billing takes the mark over when it
reads the message, and so does whoever Billing writes to next. With `askAfterOutsideText: ['send',
'pay']`, an agent with the mark has to ask a person before it sends or spends, even where it may
normally do that alone. The card says how the text got there.

Private data is marked the same way: an agent that made a call marked `sensitive`, or was told about it
by one that did, cannot send anything out. Both marks stay until the agent is stopped, so start a fresh
one per job.

**Credentials stay with the tools.** Pass the values to the room, not to your tools:

```js
new ControlRoom({
  team,
  tools, // execute: (args, { credentials }) => refund(args.id, credentials.stripe)
  credentials: { stripe: process.env.STRIPE_KEY, mail: process.env.MAIL_KEY },
});
```

Each tool gets the ones it `uses` and no others. An agent never gets one: a value that shows up in a
result is cut out, and a call that would send one outside is refused. Both look for the exact value. An
encoded or split one is not recognised.

**If one agent were taken over.** The page draws who may write to whom and what each one can do. Pick
an agent to see what somebody could cause through it: without a person, only after a yes, or not at all.

Or pick a credential and see who can really get it used. Often one agent has it and several others reach
it through a chain that nobody drew on purpose: Support writes to a planner, the planner to Billing,
Billing to the one agent that pays. "Worth knowing" names such a chain when it starts with text from
outside and ends in sending or paying, and the one conversation that closes it when a person reads it.

`group: 'Finance'` on an agent draws the agents of one part of the company together. It is for the
page: what separates groups is `talksTo`.

## Fail the build when a new route appears

Each line of a team file can look harmless in a review while the change opens a way from a customer
ticket to the bank key. `agent-guard-room` writes down what can happen without a person, as text you
commit next to the [room file](host-the-control-room.md#start-it):

```sh
npx agent-guard-room room.mjs --save-routes agent-routes.txt
```

```text
alone payouts: payout_send on bank:main
outside support: ticket_read
route support > planner > billing > payouts: payout_send, key bank
talk support > planner
```

| Line | Meaning |
| --- | --- |
| `route` | Text from outside can get this done and no person is on the way. Listed for every tool that does more than read, and every tool that uses a key |
| `alone` | Runs without a question. `asks after 5` is `askAfter`; `on *, not x` means everything except x |
| `talk` | One agent writes to another and no person reads it first |
| `sends` | A recipient from `sendsTo` |
| `outside` | The agent reads text from outside with this tool. Routes start here, also when a person approves the reading |
| `guard` | A protection: the tool asks or is refused after outside text, or one yes covers one call |
| `rule` | A rule in your code, in the words of `says`. It may ask or refuse more than the file shows |

In CI, check that the file still matches:

```yaml
# .github/workflows/agent-routes.yml
name: Agent routes
on: pull_request
permissions:
  contents: read
jobs:
  routes:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci
      - run: npx agent-guard-room room.mjs --check-routes agent-routes.txt
```

The check fails when any line differs and puts new routes first. Whoever wants the change saves the file
again, so the new route is a line in the pull request. The check alone doesn't stop them from doing
that: give `agent-routes.txt` a code owner and require their review.

- The check loads the room file, so it runs that file's code. It starts no agent and calls no tool. Values
  missing from `credentials` are fine. Anything else the file needs to load, it needs here too: set the
  chat address with `AGENT_GUARD_ALERT_WEBHOOK` and not with `webhook()` in the file.
- It exits with 0 when the file matches, with 1 when it differs and with 2 when it can't check.
- A route is the shortest way to each action. Other ways show up as new `talk` lines.
- The file holds the resource IDs and recipients from your team file, in some teams those of customers.
  It never holds the value of a credential.
- Not in the file, so a change goes unnoticed: `maxCalls`, `hours` and `maxCost`, and what the code of a
  tool or a rule does.
- A tool that marks single calls in `resolve` can't be seen beforehand. Use `readsUntrusted: true` for
  text from outside and `sendsExternal: true` for sending.

In your own script, `roomRoutes(room.snapshot())` returns the same text.

## Get told when an agent tries more

Stopping a call is not enough if nobody hears of it. The room calls your `onAlert` when an agent tries to
get further, and `onWaiting` when a question starts to wait. Nothing is sent until you connect them.
`webhook()` posts both to Slack, Discord, Teams or any address that takes JSON:

```js
import { ControlRoom, webhook } from '@shieldaai/agent-guard-adapters/control';

const chat = webhook({ url: process.env.AGENT_GUARD_ALERT_WEBHOOK });
new ControlRoom({ team, tools, onAlert: chat.onAlert, onWaiting: chat.onWaiting });
```

Setting up the webhook, and an address where people can open the page at any moment:
[Host the control room and get notified](host-the-control-room.md).

| Code | Level | When |
| --- | --- | --- |
| `BEYOND_PERMISSION`, `BEYOND_TALK` | notice | It tried a tool, a thing, a recipient or an agent that is not on its list |
| `KEEPS_TRYING` | urgent | The same agent has tried three different things it may not do |
| `PRIVATE_DATA_LEAVING`, `CREDENTIAL_LEAVING` | urgent | Private data or a key was in a call that goes outside |
| `CHAIN_FROM_OUTSIDE` | notice | A person is asked for a yes, and text from outside got there through other agents. Not for reading or writing to an agent. Urgent when your `explain` gives a `warn` |
| `TOO_MANY` | urgent | More than 10 alerts of one level about one kind of agent in an hour, or 30 in all: the rest is held back. `role` is missing when it is about all |

The first one comes at once, repeats at 10, 100 and 1,000 times within the hour. Pauses, switches and
used-up budgets raise none. The text is made of words from the team file, never of what an agent wrote, so
nobody can put a link into your chat through it. Your function may act too:
`if (role) room.pause(role, { by: 'alert' })`. Without the `if`, an alert about no one agent pauses everyone.

An alert says that something was tried, not that somebody attacked: agents also try things by mistake.
What an agent may do alone raises none, even when it was talked into it. For every single decision use
`onDecision`.

## Agents in Claude Code, Codex, Cursor and other MCP clients

`agentKeys` writes one private file per agent. `agent-guard-connect` is a small MCP server that
turns that file into the agent's tools. On Windows the files get the permissions of the folder they are
in, so use one that only your account can read. In a Claude Code subagent:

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
   - reads outside text and can send or pay without asking, itself or through an agent it writes to;
   - may do something to everything;
   - was refused something, or failed halfway;
   - is close to its limit;
   - has a permission it never uses;
   - keeps people busy with the same question.

   These are fixed rules, not a judgement. An empty list is not proof that all is well.
3. **If one agent were taken over.** Shown when agents talk to each other or use credentials.
4. **Who may do what.** First three short answers: who can spend money alone, who after a yes, and
   what is sent without anyone being asked. Then one row per kind of agent: what it does on its own, what it asks about, what it
   tried and was refused.
5. **What happened.** As a list in sentences, and as a picture you can play back.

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
  front and set `publicUrl` ([how to host it](host-the-control-room.md)).
- Whoever holds a person's link can decide as that person. Give most people `own` or `watch`; every
  card says who can say yes to it.
- `own` also lets a person pause everyone, because stopping is always safe. Starting everyone again
  and switching tools off takes `decide`.
- Marks follow messages, not files. When one agent writes to a repository or a database and another
  reads it, mark the reading tool `readsUntrusted`, or set `untrusted: true` in its `resolve`.
- A program that runs the agents and copies one's report into the next one's instructions is a
  conversation the guard does not see. Let the agents use `message_agent`, and give each a fixed task.
- A tool that marks single calls with `untrusted: true` in `resolve` sets the mark when it is called.
  The page cannot know that beforehand: use `readsUntrusted` where you can.
- An allowed agent can still be talked into what it may do alone. The page lists that as "Could happen
  without a person". Keep the list short.
- The guard sees only calls that go through it. Tools the agent has elsewhere are not on the page;
  [Agent Guard Check](../packages/check/README.md) reads your agent configuration to find those.
