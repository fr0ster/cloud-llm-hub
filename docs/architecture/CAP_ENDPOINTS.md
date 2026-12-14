# CAP Endpoint Paths

## McpProxyService (@path: 'mcp-proxy')

⚠️ **IMPORTANT**: Authorization differs by surface. The OData endpoints of `McpProxyService` need an authenticated XSUAA user — there is no `@requires` annotation on the service in the CDS model, so no particular role is enforced there. The raw `/mcp/**` and `/v1/**` routes are different: `requireMcpRole` from `srv/lib/require-mcp-role.ts` rejects a token that carries none of **`MCP_Reader`, `MCP_Developer`** with 403. A valid JWT alone is not enough for those.

> **Note**: The CDS service path was changed from `'mcp'` to `'mcp-proxy'` to avoid
> conflicting with custom Express routes on `/mcp/agent/stream/http`. See
> [CAP_EXPRESS_AUTH.md](../development/CAP_EXPRESS_AUTH.md#cds-service-path-conflict).

### Health

- **Method**: GET
- **URL**: `/odata/v4/mcp-proxy/Health()`
- **Parameters**: none
- **Authorization**: ✅ Authenticated XSUAA user required (OData surface — no specific scope enforced; `/mcp/**` and `/v1/**` additionally require an MCP role)
- **Example**:
  ```bash
  GET http://localhost:4004/odata/v4/mcp-proxy/Health()
  Authorization: Basic YWxpY2U6  # for development (alice)
  # or
  Authorization: Bearer <JWT_TOKEN>  # for production
  ```

### ProbeDestination

- **Method**: GET
- **URL**: `/odata/v4/mcp-proxy/ProbeDestination?destination=NAME`
- **Or via positional parameter**: `/odata/v4/mcp-proxy/ProbeDestination(destination='NAME')`
- **Parameters**:
  - `destination` (String, required) - destination name
- **Authorization**: ✅ Authenticated XSUAA user required (OData surface — no specific scope enforced)
- **Implementation**: Uses SAP Cloud SDK's `executeHttpRequest` for automatic destination resolution, authentication, and proxy configuration.
- **Examples**:

  ```bash
  # Via query parameter (recommended)
  GET http://localhost:4004/odata/v4/mcp-proxy/ProbeDestination?destination=S4HANA

  # Via positional parameter
  GET http://localhost:4004/odata/v4/mcp-proxy/ProbeDestination(destination='S4HANA')

  # Production with Bearer token
  GET https://<your-app>.cfapps.<region>.hana.ondemand.com/odata/v4/mcp-proxy/ProbeDestination?destination=S4HANA
  Authorization: Bearer <JWT_TOKEN>
  ```

### InvokeTool (Deprecated)

- **Method**: POST
- **URL**: `/odata/v4/mcp-proxy/InvokeTool`
- **Status**: ⚠️ Deprecated - use `/mcp/agent/stream/http` instead

## Express Endpoints (Non-CAP)

These endpoints are registered directly in Express and bypass CAP's OData layer.

### Agent MCP (Streamable HTTP)

`POST /mcp/agent/stream/http` accepts authenticated JSON-RPC requests.
`requireMcpRole` requires `MCP_Reader` or `MCP_Developer`. Send
`Content-Type: application/json` and `Accept: application/json, text/event-stream`.
Use `tools/list` for discovery, `list_destinations` for SAP destinations,
and `execute_step` for SAP work. Open a hub session with `session_open`, pass its
key in `x-clh-session` when executing a step, and close it with `session_close`.
The transport issues no `Mcp-Session-Id`.
See [Agent MCP](API_REFERENCE.md#11-agent-mcp) for session and tool details.

## Important Rules for OData V4

### 1. Functions with parentheses `()`

CAP functions **always** require `()` at the end:

- ✅ Correct: `/odata/v4/mcp-proxy/Health()`
- ✅ Correct: `/odata/v4/auth/CheckAuth()`
- ❌ Incorrect: `/odata/v4/mcp-proxy/Health`
- ❌ Incorrect: `/odata/v4/auth/CheckAuth`

### 2. Function Parameters

Two methods are available:

**A) Query parameters (recommended for arrays and complex types)**

```
GET /odata/v4/mcp-proxy/ProbeDestination?destination=S4HANA
GET /odata/v4/auth/CheckRoles?required=["MCP_Developer"]
```

**B) Positional parameters in URL**

```
GET /odata/v4/mcp-proxy/ProbeDestination(destination='S4HANA')
GET /odata/v4/auth/CheckRoles(required=['MCP_Reader'])
```

### 3. Arrays in Query Parameters

Arrays are passed as JSON, URL encoded:

- ✅ Correct: `?required=["MCP_Reader"]` (JSON array)
- ✅ URL encoded: `?required=%5B%22MCP_Reader%22%5D`
- ❌ Incorrect: `?required=MCP_Reader`
- ❌ Incorrect: `?required[]=MCP_Reader`

### 4. Authorization

#### Development (Basic Auth)

```bash
# alice (MCP_Admin + MCP_Developer + MCP_Reader)
Authorization: Basic YWxpY2U6

# bob (MCP_Developer + MCP_Reader)
Authorization: Basic Ym9iOg==

# carol (MCP_Reader)
Authorization: Basic Y2Fyb2w6

# dave (MCP_Reader)
Authorization: Basic ZGF2ZTo=
```

#### Production (Bearer JWT)

```bash
Authorization: Bearer <JWT_TOKEN>
```

The JWT token must contain one of: `MCP_Reader`, `MCP_Developer`.

## Examples for Postman

### Health Check (only works with authorization!)

```
GET http://localhost:4004/odata/v4/mcp-proxy/Health()

Headers:
  Authorization: Basic YWxpY2U6  # alice: (empty password)

Or in production:
  Authorization: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9...
```

### ProbeDestination

```
GET http://localhost:4004/odata/v4/mcp-proxy/ProbeDestination?destination=ABAP_DEV

Headers:
  Authorization: Basic YWxpY2U6  # alice
```

**Expected Response:**

```json
{
  "destination": "ABAP_DEV",
  "connectivity": "internet",
  "proxyType": "Internet",
  "authentication": "BasicAuthentication",
  "sapClient": "100",
  "cloudConnectorLocationId": "",
  "tokenExpiresAt": 0,
  "probe": {
    "status": 200,
    "statusText": "OK",
    "contentType": "application/atomsvc+xml"
  },
  "timestamp": "2025-11-04T09:30:00.000Z"
}
```

### Stream HTTP (MCP protocol)

```
POST http://localhost:4004/mcp/agent/stream/http

Headers:
  Authorization: Basic YWxpY2U6
  Content-Type: application/json
  Accept: application/json, text/event-stream

Body:
  {"jsonrpc":"2.0","id":"1","method":"ping"}
```

## Testing Endpoints

### Using the YAML Test Runner

- Copy the template and fill values:

  ```bash
  cp test/integration.yaml.template test/integration.yaml
  # Edit test/integration.yaml
  ```

- Run tests:

  ```bash
  npm test
  ```

- YAML fields: `baseUrl`, `auth.header`, `sap.destination.*`, optional `timeoutMs`, `headers`.

#### Manual Testing with curl

```bash
# Health check (CAP function)
curl -H "Authorization: Basic YWxpY2U6" \
  http://localhost:4004/odata/v4/mcp-proxy/Health()

# Destination probe (CAP function)
curl -H "Authorization: Basic YWxpY2U6" \
  "http://localhost:4004/odata/v4/mcp-proxy/ProbeDestination?destination=S4HANA"

# Stream HTTP (Express endpoint)
curl -X POST \
  -H "Authorization: Basic YWxpY2U6" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":"1","method":"ping"}' \
  http://localhost:4004/mcp/agent/stream/http
```

## Troubleshooting

### Error: "Service has no handler"

- Check if the handler file matches the service name:
  - `McpProxyService` → `srv/mcp-proxy.ts`

### Error: "Forbidden" or "Unauthorized"

- Check if Authorization header is set
- Check if the token contains one of the issued scopes (`MCP_Reader`, `MCP_Developer`)
- For development, check if the user exists in `package.json` → `cds.requires.auth[development].users`

### Error: "Function not found" or 404

- CAP functions require `()` at the end: `/odata/v4/mcp-proxy/Health()` not `/odata/v4/mcp-proxy/Health`
- Express endpoints don't use `/odata/v4/` prefix: `/mcp/agent/stream/http` not `/odata/v4/mcp-proxy/stream/http`

### Error: "Malformed parameters"

- Check array format: must be JSON array `["role"]`, not string `"role"`
- URL encode arrays: `["MCP_Reader"]` → `%5B%22MCP_Reader%22%5D`

## Endpoint Summary

| Endpoint Type      | Path Prefix       | Authorization | Purpose                                               |
| ------------------ | ----------------- | ------------- | ----------------------------------------------------- |
| **CAP Functions**  | `/odata/v4/mcp-proxy/*` | **Required**  | OData V4 service functions (Health, ProbeDestination) |
| **Express Routes** | `/mcp/*`          | **Required**  | Direct Express endpoints (stream/http)                |

### CAP Functions

- Use OData V4 syntax: `/odata/v4/mcp-proxy/Health()`
- Functions require `()` at the end
- Parameters can be query params or positional: `?destination=NAME` or `(destination='NAME')`

### Express Endpoints

- Direct Express routes: `/mcp/agent/stream/http`
- No OData prefix required
- Carries agent MCP JSON-RPC requests

## Service-to-Service Authentication (consumer xsuaa tiers)

For service-to-service integrations via `client_credentials`, the deployment provisions three xsuaa instances, each granting a different default scope. External consumer services obtain credentials from whichever tier matches their required tool set.

| xsuaa instance | Default scope | Exposition tiers | Example consumer |
|---|---|---|---|
| `cloud-llm-hub-auth` (main) | `MCP_Reader` (via `authorities`) | `readonly + search + system` | Read-only monitors, health checks |
| `cloud-llm-hub-analyst-consumer` | `MCP_Reader` | `readonly`, `search`, `system` | Dump analysis services (dumps, SQL, profiling) |
| `cloud-llm-hub-developer-consumer` | `MCP_Developer` | `+ high` (CRUD) | Internal CI tooling (CreateUnitTest, activation) |

`MCP_Admin` grants administrative endpoints only and has no dedicated consumer or tool exposition.

### How the cross-app scope grant works

1. **The provider grants.** The `cloud-llm-hub-auth` resource in `mta.yaml` carries the scopes in its `config` (not in `xs-security.json`). `MCP_Reader` and `MCP_Developer` name their consumer in `grant-as-authority-to-apps` as `$XSAPPNAME(application,cloud-llm-hub-<tier>-consumer-${space-guid})`. MTA fills in the space guid; xsuaa resolves the tenant suffix (`!tNNN`) of the referenced app itself.
2. **The consumer accepts.** Each `xs-security-<tier>-consumer.json` declares `"authorities": ["$ACCEPT_GRANTED_AUTHORITIES"]` — it takes whatever the provider granted it, without naming the provider.
3. At `client_credentials` token issuance time, xsuaa inlines the granted scope into the consumer's token. `cloud-llm-hub-srv` accepts it unchanged because `@sap/xssec` validates signature, `iss`, and `aud` within the shared subaccount trust boundary — all three are common across xsuaa instances in the same subaccount.

Nothing in these descriptors names a subaccount, so a deployment needs no edits to them. `tools/make-staging-mta.js` renames the whole `config` for staging, so a staging deployment grants its own consumers, not production's.

To check a deployment, fetch a `client_credentials` token for a consumer and confirm its `scope` claim holds the granted scope: `tools/verify-consumer-xsuaa.sh`.

### Overriding in a deployment

A deployment that needs different grants overrides the `config` of these resources in its `.mtaext` (a key set there replaces the same key from `mta.yaml`). Prefer that to editing the descriptor files in a fork: an edited tracked file can conflict on every upstream update.
