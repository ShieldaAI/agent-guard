# Host the control room and get notified

The [control room](control-room.md) has a page where people see their agents at any moment and answer
what waits for a yes. This guide puts that page at an address of your own and sends notifications to
your chat. Preview.

**Who runs what.** You host it. There is no Shielda cloud service, no account, and nothing is sent to us.
The page, your agents' tools and their credentials run in one Node.js process on your server.

## Start it

One file holds the team, the tools and who may look or decide. The
[example](../examples/control-room/room.mjs) works as it is.

```sh
npm install @shieldaai/agent-guard-adapters
npx agent-guard-room --new-secret            # prints a value for AGENT_GUARD_SECRET
export AGENT_GUARD_SECRET=...                # keep it where you keep passwords
npx agent-guard-room room.mjs --links        # each person's own link
npx agent-guard-room room.mjs                # the page is at http://127.0.0.1:7400
```

The same command can [fail a build when a new route to a key appears](control-room.md#fail-the-build-when-a-new-route-appears).

Everything that differs between machines is an environment variable:

| Variable | Needed | Meaning |
| --- | --- | --- |
| `AGENT_GUARD_SECRET` | yes | Everyone's link is made from it, so links stay the same after a restart. A new value ends all links |
| `AGENT_GUARD_ALERT_WEBHOOK` | for notifications | Where they go. Without it nobody is notified, and the start says so |
| `AGENT_GUARD_ALERT_LEVEL` | no | `urgent` leaves out alerts that are only worth knowing. Questions still come |
| `AGENT_GUARD_PUBLIC_URL` | when hosted | The address people open, for example `https://agents.example.com`. Used in links and notifications |
| `PORT`, `HOST` | no | Default `7400` and `127.0.0.1`. In a container set `HOST=0.0.0.0` |

## Notifications

**Who sends them.** Your control room, the moment it happens, straight to your chat.

**Set it up.**

1. Get a webhook address from your chat. Slack: an app with "Incoming Webhooks" on. Discord: channel
   settings, Integrations, Webhooks. Teams: a workflow that posts when a webhook request is received.
   Anything else that takes a JSON `POST` works too, for example a service that sends email or pages
   somebody.
2. Put it in `AGENT_GUARD_ALERT_WEBHOOK`. Whoever has this address can post in your channel, so treat it as
   a password.
3. Start the room. It sends "The control room of … has started" right away and prints whether your chat
   accepted it. If it says `NOT WORKING`, the reason is on the line with the warning.

**What comes, and when.**

| You get | When |
| --- | --- |
| "Waiting for a yes or no: Deployer wants to put a new version online (the live shop)." | A question starts to wait. More within the same minute come as one message |
| "Support tried to … and was stopped." | An agent tried something it has no permission for |
| "URGENT: …" | The same agent tried three different things, or private data or a key was about to go out |
| "… wants to … Text from outside reached it through Support, then Planner." | A request passed through other agents before it asked for a yes |

Each message names who is in charge and links to the page. It never holds what an agent wrote, or
anyone's personal link: people answer on the page, not in the chat. All codes and how repeats are held
back are in [Get told when an agent tries more](control-room.md#get-told-when-an-agent-tries-more).

A message that cannot be delivered is tried three times and then dropped with a warning in the log.
A notification is a hint, not the record: the page has everything.

**In your own program**, without `agent-guard-room`:

```js
import { ControlRoom, webhook } from '@shieldaai/agent-guard-adapters/control';

const chat = webhook({ url: process.env.AGENT_GUARD_ALERT_WEBHOOK, page: 'https://agents.example.com' });
new ControlRoom({ team, tools, onAlert: chat.onAlert, onWaiting: chat.onWaiting });
```

Both are plain functions, so you can send some alerts elsewhere, for example by `owner`.

## Put it on a server

The [Dockerfile](../examples/control-room/Dockerfile) next to the example runs it as a container:

```sh
docker build -t control-room examples/control-room
docker run -p 127.0.0.1:7400:7400 -e AGENT_GUARD_SECRET -e AGENT_GUARD_ALERT_WEBHOOK \
  -e AGENT_GUARD_PUBLIC_URL=https://agents.example.com control-room
```

Any host that runs one container works. Four things matter:

- **HTTPS in front.** The room speaks plain HTTP. Most container platforms add HTTPS; on your own server a
  proxy does, for example Caddy with `agents.example.com { reverse_proxy 127.0.0.1:7400 }`.
- **Exactly one, always on.** State is in memory. Two copies would each know half, and a copy that sleeps or
  restarts forgets what was waiting, the counters and pauses. Turn off autoscaling and scale to zero.
- **Your own sign-in, if you have one.** A personal link is a key: whoever has it can answer as that person.
  For a page on the internet put your company sign-in or VPN in front as well. If your agents reach the
  room over the same address, `/agent/` has to stay reachable for them.
- **Health check:** `GET /healthz` answers `ok`.

To take one person's access away, remove them from `people` and restart. To replace a link that got out,
change `AGENT_GUARD_SECRET` and hand out new links.

## Your agents

`onStart({ room, server })` in the room file is where your program begins. Start an agent per job with
`room.start('deployer')`, give `agent.tools` and `agent.call` to your model loop, and `agent.stop()` it at
the end. Without `onStart`, one agent of every kind is started, and it stops working after its `hours`.

Agents in Claude Code, Codex or Cursor connect with
[`agent-guard-connect`](control-room.md#agents-in-claude-code-codex-cursor-and-other-mcp-clients). Add
`agentKeys: { folder: '.agent-keys' }` to the room file. The key files are new on every start, so this
suits agents on the same machine.
