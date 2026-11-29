# @shieldaai/agent-map

> **Labs: experimental.** Agent Map is a research preview. It shares the Agent Guard version number,
> but its API and graph model are outside the 1.x compatibility promise and may change in any minor
> release. It has no production users and needs a Neo4j graph filled by a Python collector that is
> not on npm. If you want to know what your agents can do today, start with
> [Agent Guard Check](https://github.com/ShieldaAI/agent-guard/tree/main/packages/check#readme),
> which needs none of this.

A read-only inventory service for AI agents. It answers questions such as "which agents
exist and who owns them", "what was this agent granted", "which agents could touch this
resource" and "what changed since the last snapshot", over HTTP, over MCP and for a
browser viewer. It reads a Neo4j graph and never prepares, approves or executes anything.

What it shows is evidence: declared grants, host observations and cloud policy
candidates. None of it is a decision that access is allowed, and a missing fact is
reported as `unknown`, never as "none".

## Before you start

You need three things. Only the first is on npm.

1. **Node.js 22.13 or later** on a POSIX host (Linux or macOS). The launchers need
   non-blocking, no-follow file opens; native Windows is not supported.
2. **Neo4j 5.23 or later**, reachable over verified TLS (`neo4j+s://` or `bolt+s://`), or
   over plain `bolt://` on a literal loopback address only.
3. **A graph filled by the Agent Guard Cartography collector.** The collector is a Python
   program in the Agent Guard repository and is **not published to npm**. It reads an
   executor's inventory and a host manifest and publishes immutable snapshots that this
   service reads. Follow the
   [collector README](https://github.com/ShieldaAI/agent-guard/blob/main/integrations/cartography/README.md) and the
   [setup guide](https://github.com/ShieldaAI/agent-guard/blob/main/docs/guides/agent-cartography.md).

Without a collector-filled graph the service starts and answers, with nothing in it. The
[quick start](#quick-start) below needs neither Neo4j nor the collector: it runs the
service over an in-memory store so you can see the interface first.

The map lists only agents that a person declared in a host manifest. It does not scan
infrastructure, code, networks or identity providers. See
[how agents get onto the map](https://github.com/ShieldaAI/agent-guard/blob/main/docs/guides/agent-cartography.md#how-agents-get-onto-the-map).

## Quick start

```sh
mkdir map-try && cd map-try
npm init -y
npm install @shieldaai/agent-map
```

Save this as `try.mjs` and run `node try.mjs`. It starts the loopback service over an
in-memory store with one agent, asks it one question over HTTP and stops.

```js
import { MapService, createMapToken, startMapServer } from '@shieldaai/agent-map';

// A store is anything with `read(scope, request)`. This one holds one declared agent in memory.
const projection = {
  id: 'projection-1',
  snapshotId: 'snapshot-1',
  generatedAt: new Date().toISOString(),
  status: 'published',
  nodes: [
    {
      id: 'node-1',
      entityId: 'agent:support',
      label: 'GuardAgent',
      sourceId: 'demo',
      projectionId: 'projection-1',
      properties: { agent_id: 'support-assistant', name: 'Support assistant', team_id: 'support' },
    },
  ],
  edges: [],
  coverage: { tasks: { status: 'complete' } },
};
const store = {
  async read() {
    return {
      sources: [
        { id: 'demo', tenantId: 'engineering', sourceId: 'demo', profile: 'host', current: projection, previous: null },
      ],
    };
  },
};

const token = createMapToken();
const server = await startMapServer({
  service: new MapService(store),
  credentials: [
    {
      token,
      scope: { subject: 'me', companyId: 'example', tenantIds: ['engineering'], teamIds: [], allTeams: true },
    },
  ],
});
const response = await fetch(`${server.url}/v1/query`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ operation: 'list_agents', args: {} }),
});
const { data } = await response.json();
console.log(data.agents.map(agent => `${agent.name} (${agent.lifecycleState}, ${agent.ownershipStatus})`));
await server.close();
```

It prints `[ 'Support assistant (unknown, unknown)' ]`: the agent is listed, and the
lifecycle and ownership nobody declared read `unknown`.

### Run it against Neo4j

Write a configuration file (see [Configuration](docs/operations.md#configuration)), keep the secrets in the
environment, and start the launcher:

```json
{
  "neo4j": {
    "uri": "bolt://127.0.0.1:7687",
    "username": "agent_map_reader",
    "passwordEnv": "AGENT_MAP_NEO4J_PASSWORD"
  },
  "credentials": [
    {
      "tokenEnv": "AGENT_MAP_READER_TOKEN",
      "scope": {
        "subject": "platform-reader",
        "companyId": "example-company",
        "tenantIds": ["engineering"],
        "teamIds": ["platform"],
        "allTeams": false
      }
    }
  ]
}
```

```sh
export AGENT_MAP_NEO4J_PASSWORD='...'
export AGENT_MAP_READER_TOKEN="$(node -e "import('@shieldaai/agent-map').then(m => console.log(m.createMapToken()))")"
npx agent-guard-map --config ./map.json
```

The launcher prints `{"url":"http://127.0.0.1:8789","mode":"read-only"}` and serves
`POST /v1/query` and `POST /mcp` on that loopback address. Send the token as
`Authorization: Bearer <token>`:

```sh
curl -s http://127.0.0.1:8789/v1/query \
  -H "Authorization: Bearer $AGENT_MAP_READER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"operation":"list_agents","args":{}}'
```

Neither launcher connects to Neo4j at startup: an unreachable or misconfigured database
shows as `MAP_UNAVAILABLE` on queries. For browser access by company staff, use the
second launcher, `agent-guard-map-identity`, which serves HTTPS with OIDC sign-in; see
[Company sign-in](docs/operations.md#company-sign-in).

## Use it from code

The service takes any `MapStore`. This example needs no database; for real inventory use
`createNeo4jMapStore` and close it when the host shuts down.

```ts
import { MapService, validateReadScope, type MapStore } from '@shieldaai/agent-map';

const store: MapStore = {
  async read() {
    return { sources: [] };
  },
};
const service = new MapService(store);
const scope = validateReadScope({
  subject: 'reader',
  companyId: 'example',
  tenantIds: ['engineering'],
  teamIds: ['platform'],
  allTeams: false,
});
const response = await service.query(scope, 'list_agents', {});
console.log(response.data);
```

A custom `MapStore` is a trusted adapter: it must apply the reader's scope itself. The
service validates what it is given (allowlisted properties, the shape and binding path of
policy evidence) but does not turn an unscoped store into a scoped one. `MapReadRequest`
tells a store what a read needs (`summary`, `owners`, `policy`, `boundary` and so on); a
store that ignores it and returns the whole scoped graph is still correct.

To embed the company endpoint, load the TLS material and secrets in trusted host code.
The host API takes loaded PEM strings and an absolute viewer directory; the launcher adds
the private-file checks.

```ts
import { readFile } from 'node:fs/promises';
import { MapService, startMapIdentityServer, type MapIdentityServer, type MapStore } from '@shieldaai/agent-map';

export async function startCompanyReference(clientSecret: string): Promise<MapIdentityServer> {
  const store: MapStore = {
    async read() {
      return { sources: [] };
    },
  };
  return startMapIdentityServer({
    service: new MapService(store),
    publicOrigin: 'https://localhost:8788',
    listenHost: '127.0.0.1',
    port: 8788,
    tls: {
      key: await readFile('/absolute/private/tls/server-key.pem', 'utf8'),
      cert: await readFile('/absolute/private/tls/server-chain.pem', 'utf8'),
    },
    oidc: {
      issuer: 'https://login.example.invalid',
      clientId: 'replace-with-registered-client-id',
      clientSecret,
    },
    companyId: 'example-company',
    bindings: [
      {
        subject: 'replace-with-exact-idp-sub',
        scope: {
          subject: 'platform-reader',
          companyId: 'example-company',
          tenantIds: ['engineering'],
          teamIds: ['platform'],
          allTeams: false,
        },
      },
    ],
    viewerDirectory: '/absolute/path/to/viewer/dist',
  });
}
```

`bindings[].subject` is the exact `sub` from the identity provider; `scope.subject` is a
local alias. The returned server offers `replaceBindings`, `revokeSubject` and
`invalidateSessions` to host code only; each ends every current session. Call `close()`
on shutdown.

Other exports: `startMapServer` and `createMapToken` (the loopback service),
`createMapMcpServer(service, scope)` (an MCP server for a scope that trusted host code
chooses), `validateReadScope`, `MAP_OPERATIONS`, `MAP_INPUT_SCHEMAS` and
`validateQueryArguments`.

`@shieldaai/agent-map/service` exports the service alone, without the Neo4j store or the
servers: `MapService`, `MAP_OPERATIONS`, `MAP_INPUT_SCHEMAS`, `validateQueryArguments`
and four names that only this subpath exports, not the package root:
`MAP_OPERATION_DESCRIPTIONS` (one sentence per operation) and the closed vocabularies
`MAP_LABELS`, `MAP_RELATIONSHIPS` and `MAP_PROPERTIES`. The subpath does not load
`neo4j-driver`, `openid-client` or an HTTP server, but it is not free of Node built-ins:
it imports `node:buffer`, and through `@shieldaai/agent-guard` also `node:crypto` and
`node:util/types`. A browser bundle must supply stand-ins for those three, as the viewer
build does.

## More documentation

| Page | What is in it |
| --- | --- |
| [What the graph shows](docs/graph.md) | Topology, discovery, boundary flags, activity outside the guard, IAM policy evidence |
| [Running Agent Map](docs/operations.md) | Capacity, operations, change history, scopes and privacy rules, company sign-in, configuration, limits, error codes |

## Related

- [Viewer](https://github.com/ShieldaAI/agent-guard/blob/main/apps/agent-map/README.md): the browser interface for this service.
- [Operations runbook](https://github.com/ShieldaAI/agent-guard/blob/main/deployment/cartography/RUNBOOK.md): collecting, publishing and
  serving in one place.
- [Package guide](https://github.com/ShieldaAI/agent-guard/blob/main/docs/package-guide.md): which Agent Guard package does what.
- [Risk map](https://github.com/ShieldaAI/agent-guard/blob/main/docs/risks.md): which risks the map helps with, and which it does not.

## License

Apache-2.0. See [LICENSE](LICENSE).
