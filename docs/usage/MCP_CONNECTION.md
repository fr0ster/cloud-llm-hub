# MCP Stream-HTTP Connection

Cloud LLM Hub provides its agent over the Model Context Protocol (MCP) at `/mcp/agent/stream/http`
for external clients coordinating SAP work through BTP destinations.

## Endpoint

| Method | Path               | Description                     |
|--------|--------------------|---------------------------------|
| POST   | `/mcp/agent/stream/http` | MCP Stream-HTTP (JSON-RPC 2.0)  |

**Protocol:** [MCP Specification](https://modelcontextprotocol.io/specification)
**Transport:** StreamableHTTP (request-response with SSE streaming)

## Authentication

Requires an XSUAA JWT token with MCP role scopes.

```bash
# Obtain token (see docs/usage/OPENAI_AGENT.md for details)
npm run get:key && npm run get:token
```

Required roles (assign via BTP Cockpit -> Security -> Role Collections):

There are **two levels**, and the line between them is *effect*: does the tool
change anything in the system?

| Level | What it reaches | Tools your role allows |
|-------|-----------------|---------|
| **Reader** | everything that changes nothing — reading objects and source, search, and system diagnostics (structure, where-used, dumps, profiler data, `GetSqlQuery`) | Read tools |
| **Developer** | Reader, plus the high-level tools that change things — create / update / delete / activate, and running ABAP | Read and write tools |

The agent MCP lists orchestration, destination, session, execution and RAG tools.
The executor selects ABAP handlers according to caller roles, the selected
agent profile, access restrictions, and the destination's SAP system type.

Tool access and administration use separate role collections:

| Role Collection | Scopes Included | Access |
|---|---|---|
| MCP Reader Access | MCP_Reader | Reader |
| MCP Developer Access | MCP_Reader + MCP_Developer | Developer |
| MCP Admin Access | MCP_Admin | Administrative endpoints only; no tools |

Assign Admin plus a tool role to users who need both. Existing Analyst holders use Reader.

**The MCP role is not the only gate.** Every ABAP tool runs under **your own SAP
credentials** — the hub keeps no service user and fails closed without them — so
SAP's own authorizations apply on top. `GetSqlQuery` reads what your SAP user is
allowed to read, not whatever it asks for; a create tool still needs the ABAP
authority to create.

It is also a smaller step than it looks: `ReadTable` and `GetTableContents` are
already `readonly`, so a Reader could always read table contents. `GetSqlQuery`
adds a **selection condition** over the same data under the same SAP
authorizations — it is `ReadTable` with a WHERE clause, not new reach. The MCP role decides which tools you may invoke; the SAP
system decides what they may do.

Two consequences worth knowing:

- **Running ABAP is a Developer action.** `RuntimeRunClass` and
  `RuntimeRunProgram` sit in the upstream `system` group with the diagnostics,
  but executing arbitrary code can change anything, so they are grouped with
  the write tools.
- **The low-level group and the compact facade are not served.** Use the core
  tools for size, source parts, keyword documentation, validation and data reads.
  Type group writes use the object-oriented tools on onprem only.

### The role decides what may RUN, not just what is offered

Your roles are checked twice, and the second check is the one that matters:

1. **Retrieval** — tool search only returns tools your roles cover, so the model is
   normally not even aware of the rest.
2. **Execution** — every tool call is authorized before it runs.

The second exists because the first cannot be complete: if you name a tool in your
prompt, the model will ask for it by name whether or not search offered it. Without
role checks at execution, a read-only caller could reach a create tool that way.

So a `MCP_Reader` asking for `CreateDomain` explicitly gets:

```
Tool "CreateDomain" was not executed: it belongs to the "high" group and your roles
grant only [readonly, search, system]. Asking for it by name does not grant it — a
different MCP role is required.
```

This is not a retry-able condition. Get the role assigned, or use a tool your role covers.

**References:**
- [SAP BTP Role Collections](https://help.sap.com/docs/btp/sap-business-technology-platform/role-collections-and-roles)
- [xs-security.json Configuration](https://help.sap.com/docs/btp/sap-business-technology-platform/application-security-descriptor-configuration-syntax)

## Required Headers

| Header              | Required | Description                              |
|---------------------|----------|------------------------------------------|
| `Authorization`     | Yes      | `Bearer <XSUAA_JWT_TOKEN>`              |
| `Content-Type`      | Yes      | `application/json`                       |
| `Accept`            | Yes      | `application/json, text/event-stream`    |
| `X-SAP-Destination` | To select a destination when opening a session or running a step in a session without a destination | Configured BTP destination |
| `x-clh-session` | Required by `execute_step` unless its `session` argument is supplied | Key from `session_open` or `POST /v1/session` |

## Connection Flow

### Step 1: Initialize

```bash
curl -X POST "$BASE_URL/mcp/agent/stream/http" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-SAP-Destination: $SAP_DESTINATION" \
  -d '{
    "jsonrpc": "2.0",
    "id": "1",
    "method": "initialize",
    "params": {
      "protocolVersion": "2024-11-05",
      "capabilities": {},
      "clientInfo": {
        "name": "my-client",
        "version": "1.0.0"
      }
    }
  }'
```

The transport issues no `Mcp-Session-Id`. Each `execute_step` call requires a
live hub session owned by the caller, including a single step.

### Step 2: List Available Tools

```bash
curl -X POST "$BASE_URL/mcp/agent/stream/http" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-SAP-Destination: $SAP_DESTINATION" \
  -d '{"jsonrpc": "2.0", "id": "2", "method": "tools/list"}'
```

The result includes `list_destinations`, `execute_step`, session and
orchestration tools, and role-appropriate RAG operations.

### Step 3: Open a Hub Session

```bash
SESSION=$(curl -fsS "$BASE_URL/mcp/agent/stream/http" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-SAP-Destination: $SAP_DESTINATION" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"session_open","arguments":{}}}' |
  jq -er '.result.content[0].text | fromjson | .session')
```

### Step 4: Execute a Step

```bash
curl -X POST "$BASE_URL/mcp/agent/stream/http" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "X-SAP-Destination: $SAP_DESTINATION" \
  -H "x-clh-session: $SESSION" \
  -d '{
    "jsonrpc": "2.0",
    "id": "4",
    "method": "tools/call",
    "params": {
      "name": "execute_step",
      "arguments": {
        "task": "Find classes matching ZCL_* and summarize their purpose."
      }
    }
  }'
```

### Step 5: Close the Hub Session

Run this request when you finish, including after a failed step.

```bash
curl -fsS "$BASE_URL/mcp/agent/stream/http" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d "$(jq -nc --arg session "$SESSION" \
    '{jsonrpc:"2.0",id:5,method:"tools/call",params:{name:"session_close",arguments:{session:$session}}}')"
```

## Connecting AI Assistants

### Cline (VS Code)

Use the connection setup tool:

```bash
npm run update:cline
```

Or configure manually in `~/.config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "cloud-llm-hub": {
      "url": "https://your-app.cfapps.eu10.hana.ondemand.com/mcp/agent/stream/http",
      "headers": {
        "Authorization": "Bearer <XSUAA_JWT_TOKEN>",
        "X-SAP-Destination": "<destination-name>"
      }
    }
  }
}
```

### Claude Desktop

In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "sap-abap": {
      "url": "https://your-app.cfapps.eu10.hana.ondemand.com/mcp/agent/stream/http",
      "headers": {
        "Authorization": "Bearer <XSUAA_JWT_TOKEN>",
        "X-SAP-Destination": "<destination-name>"
      }
    }
  }
}
```

### Custom Client (TypeScript)

```typescript
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const headers = new Headers({
  Authorization: `Bearer ${XSUAA_JWT_TOKEN}`,
  'X-SAP-Destination': '<destination-name>',
});
const transport = new StreamableHTTPClientTransport(
  new URL('https://your-app.cfapps.eu10.hana.ondemand.com/mcp/agent/stream/http'),
  { requestInit: { headers } },
);

const client = new Client({ name: 'my-client', version: '1.0.0' }, {});
await client.connect(transport);

const tools = await client.listTools();
console.log(`Available tools: ${tools.tools.length}`);

const opened = await client.callTool({
  name: 'session_open',
  arguments: {},
});
const content = opened.content.find((item) => item.type === 'text');
if (opened.isError || !content) throw new Error('Could not open a hub session');
const { session } = JSON.parse(content.text);
headers.set('x-clh-session', session);
try {
  const result = await client.callTool({
    name: 'execute_step',
    arguments: { task: 'Find classes matching ZCL_* and summarize their purpose.' },
  });
  if (result.isError) throw new Error('The SAP step failed');
  console.log(result);
} finally {
  const closed = await client.callTool({
    name: 'session_close',
    arguments: { session },
  });
  await client.close();
  if (closed.isError) throw new Error('Could not close the hub session');
}
```

**Reference:** [@modelcontextprotocol/sdk](https://www.npmjs.com/package/@modelcontextprotocol/sdk)

## OData Health & Diagnostics

In addition to MCP, CAP OData services provide health checks:

```bash
# Auth check
curl "$BASE_URL/odata/v4/auth/CheckAuth()" -H "Authorization: Bearer $JWT"

# MCP health
curl "$BASE_URL/odata/v4/mcp-proxy/Health()" -H "Authorization: Bearer $JWT"

# Probe destination connectivity
curl "$BASE_URL/odata/v4/mcp-proxy/ProbeDestination(destination='<destination-name>')" \
  -H "Authorization: Bearer $JWT"

# Agent health
curl "$BASE_URL/odata/v4/agent/Health()" -H "Authorization: Bearer $JWT"
```

## Local Proxy (`npm run proxy`)

For local development against a deployed `cloud-llm-hub-srv`, the repo ships a wrapper around `mcp-abap-adt-proxy` that handles CF authentication, app-route resolution, and service-key refresh in one command.

### Quick start

```bash
npm install                        # ships @mcp-abap-adt/proxy as a devDependency
cf login --sso
cf target -o <your-org> -s <space>
npm run proxy "$SAP_DESTINATION"           # destination is positional; defaults to server-side default
```

The proxy listens on `http://localhost:3001/mcp/agent/stream/http` and forwards every request to the live `cloud-llm-hub-srv` route in the targeted CF subaccount. On first launch it triggers an interactive OAuth flow in your default browser; subsequent calls reuse the cached session until it expires (≈24h).

### What the script does on each launch

1. **Validates CF auth.** Fails fast with a clear error if you're not logged in, no org/space targeted, or the OAuth token has expired (`cf target` cached values mask this — the script probes with `cf orgs`).
2. **Resolves the app route** via `cf app cloud-llm-hub-srv`. If the app isn't deployed in the targeted space (wrong subaccount), it errors out instead of producing a proxy bound to an empty URL.
3. **Refreshes the service key** by pulling `cf service-key cloud-llm-hub-auth mcp` and writing it to `~/.config/mcp-abap-adt/service-keys/mcp.json`. If the cached key was for a different subaccount, the corresponding session file is wiped so the next request triggers a fresh auth flow against the right tenant. Without this step, switching CF target between subaccounts produces `WrongAudienceError` 500s on every request.

Confirmation lines look like:

```
✓ CF target:  <ORG> / <SPACE>
✓ App route:  <subaccount>-cloud-llm-hub-srv.cfapps.<landscape>
✓ Service key: cloud-llm-hub-auth/mcp (<identityzone>)
```

### Environment overrides

| Variable | Default | Purpose |
|----------|---------|---------|
| `APP` | `cloud-llm-hub-srv` | CF app to proxy to |
| `BTP` | `mcp` | Cache filename under `~/.config/mcp-abap-adt/service-keys/` |
| `CONSUMER` | `cloud-llm-hub-auth` | xsuaa instance for the OAuth flow. Must support `authorization_code` grant + have `redirect-uris: ["http://localhost:*/**"]`. The `*-consumer` xsuaa instances (analyst/developer) are `client_credentials`-only and won't drive a browser flow. |
| `CONSUMER_KEY` | `mcp` | Service-key on `$CONSUMER` |
| `PORT` | `3001` | Local HTTP port |

Override only when running against a non-standard topology (e.g. a fork with different module names).

### Common errors

| Error | Cause | Fix |
|-------|-------|-----|
| `ERROR: not logged into Cloud Foundry` | No CF token | `cf login --sso` |
| `ERROR: CF auth token expired or invalid` | Stale token | `cf login --sso` to refresh |
| `ERROR: app 'cloud-llm-hub-srv' not found in '<org>' / '<space>'` | Wrong CF target | `cf target -o … -s …` |
| Proxy returns 502 with `WrongAudienceError` | Cached service-key from a previous subaccount | Re-run `npm run proxy` — the script auto-refreshes the key (since v6.5.3). For older versions, manually delete `~/.config/mcp-abap-adt/service-keys/mcp.json`. |
| `Authorization Request Error` in the browser | `$CONSUMER` xsuaa rejects the redirect URI (e.g. you switched it to a `*-consumer` instance) | Reset `CONSUMER` to default (`cloud-llm-hub-auth`) — that's the only xsuaa configured for the browser OAuth flow. |

## Smoke Testing

```bash
bash test/smoke/test-cloud-endpoints.sh
```

See `.env.example` for token setup instructions.

## Related Documentation

- [OpenAI-Compatible Agent](OPENAI_AGENT.md) - Connect via OpenAI API
- [CAP Express Auth](../development/CAP_EXPRESS_AUTH.md) - How auth works on custom routes
