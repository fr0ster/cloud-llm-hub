# Connecting Claude Code to the hub with OAuth (principal propagation)

This guide connects Claude Code straight to the hub's agent MCP endpoint on SAP BTP. You sign in with OAuth (XSUAA) in the browser; no local proxy and no SAP password are involved. The hub reaches the SAP systems through destinations with principal propagation, so SAP sees you as your own SAP user.

If a destination needs your SAP user and password instead (an on-premise destination with basic authentication), use [CLAUDE_CODE_AGENT_DIRECT.md](./CLAUDE_CODE_AGENT_DIRECT.md). For the agent MCP tools see [CLAUDE_CODE_AGENT.md](./CLAUDE_CODE_AGENT.md).

## Step 1. Access

1. A Claude Code licence.
2. A hub role collection with the `MCP_Reader` scope, and `MCP_Developer` if you need to change SAP objects. Ask the hub administrator. These are the only scopes for MCP tools; `MCP_Admin` grants administrative endpoints only.
3. A user in each SAP system behind the destinations, mapped for principal propagation (ask SAP Basis).

## Step 2. Parameters

| What | Value |
|---|---|
| Endpoint | `https://<hub-srv-host>/mcp/agent/stream/http` |
| XSUAA | `https://<subdomain>.authentication.<region>.hana.ondemand.com` |
| Service key | the hub's XSUAA service key (`credentials.clientid`, `clientsecret`, `xsappname`) |
| Callback port | a free local port, for example `7889` |

`xsappname` looks like `cloud-llm-hub-<guid>!t<number>`.

## Step 3. Server configuration

Put `.mcp.json` in the root of the project you start Claude Code from:

```json
{
  "mcpServers": {
    "hub-agent": {
      "type": "http",
      "url": "https://<hub-srv-host>/mcp/agent/stream/http",
      "oauth": {
        "clientId": "<credentials.clientid>",
        "callbackPort": 7889,
        "authServerMetadataUrl": "https://<subdomain>.authentication.<region>.hana.ondemand.com/.well-known/openid-configuration",
        "scopes": "openid <xsappname>.MCP_Reader <xsappname>.MCP_Developer"
      }
    }
  }
}
```

- `url` — the hub's agent MCP endpoint.
- `clientId` — the hub's OAuth client. The file holds no secret, so it can be committed.
- `callbackPort` — the local port the browser returns the sign-in code to; it must be free.
- `authServerMetadataUrl` — the XSUAA OpenID configuration. It is required: the hub does not serve `/.well-known/...` itself.
- `scopes` — `openid` plus the role scopes. The field is `scopes` (plural); with `scope`, Claude Code requests every scope from the XSUAA metadata and sign-in fails with `invalid_scope: email`.
- List only scopes your role collection grants. A scope you do not have breaks the whole sign-in with `invalid_scope`. For read-only work, list only `MCP_Reader`.
- Do not add an `Authorization` header: it switches the built-in OAuth off.

## Step 4. OAuth client secret

If you use several Claude accounts, set `CLAUDE_CONFIG_DIR` before this step and keep the same value when you start `claude` and sign in (steps 6–7): Claude Code reads the secret only from that directory, and it does not read `MCP_CLIENT_SECRET` again at sign-in.

The secret is in the service key (`credentials.clientsecret`). Pass it once to `claude mcp add`; Claude Code keeps it in its `.credentials.json` (in `CLAUDE_CONFIG_DIR`, by default `~/.claude`). Never put it in `.mcp.json`, git or a chat.

```powershell
$k = (Get-Content "<path-to-service-key>.json" -Raw | ConvertFrom-Json).credentials
$env:MCP_CLIENT_SECRET = $k.clientsecret
claude mcp add --transport http --scope project --client-id $k.clientid --client-secret --callback-port 7889 `
  hub-agent "https://<hub-srv-host>/mcp/agent/stream/http"
Remove-Item env:MCP_CLIENT_SECRET
```

The command creates or overwrites the entry in `.mcp.json`; if the server already exists, run `claude mcp remove hub-agent -s project` first. Afterwards add `authServerMetadataUrl` and `scopes` to the `oauth` block by hand: `claude mcp add` cannot set them.

The configuration has no headers, so the configuration-hash pitfall of [CLAUDE_CODE_AGENT_DIRECT.md](./CLAUDE_CODE_AGENT_DIRECT.md#4-pitfall-configuration-hash-and-client-secret) does not apply here.

## Step 5. Tool-call timeout (recommended)

Claude Code abandons a tool call after about 60 s by default, and a hub step can take longer. Raise the client timeout in the project's `.claude/settings.json`:

```json
{ "env": { "MCP_TOOL_TIMEOUT": "300000" } }
```

or in the terminal before starting `claude`:

```powershell
$env:MCP_TOOL_TIMEOUT = "300000"
```

## Step 6. Start Claude Code

1. If you use several Claude accounts, set `CLAUDE_CONFIG_DIR` to the same value as in step 4.
2. Start `claude` in the project root.
3. When asked whether to use the project server `hub-agent` from `.mcp.json`, answer **Yes**.

## Step 7. Sign in

1. Type `/mcp`.
2. Select `hub-agent` → **Authenticate**.
3. Sign in to SAP BTP in the browser that opens.
4. When the browser reports that sign-in is complete, return to the terminal. `/mcp` shows `hub-agent` as **connected**.

Sign-in is interactive: `claude -p` cannot open a browser. Before an unattended run, sign in once through `/mcp`; Claude Code stores and refreshes the token.

If you change `scopes`, use **Re-authenticate**: the stored token carries the old scope set.

## Step 8. Check

1. Ask Claude Code: `List the destinations of hub-agent`. The SAP systems behind the hub's destinations appear.
2. Call `session_open` with one of the destinations, then `execute_step` with the returned key in its `session` argument and a read task, for example "show the definition of table T000".
3. Call `session_close` with the same key.

## Step 9. Security

- `MCP_Developer` lets the hub write to SAP, and the hub runs its SAP tools itself without asking Claude Code for permission. Grant and request `MCP_Developer` only to users who change SAP objects; everyone else uses `MCP_Reader`, which the hub enforces on every tool call.
- The OAuth client secret lives only in Claude Code's `.credentials.json`. Never copy or commit that file.
- Never type tokens or passwords into the chat: everything in the chat is kept in the session log.
- If the client secret leaked: delete the service key (`cf delete-service-key`), create a new one (`cf create-service-key`) and repeat step 4.

## Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| `invalid_scope: … is invalid` at sign-in | `scopes` lists a scope your role collection lacks | remove it (only `MCP_Reader`, `MCP_Developer`), then step 7 |
| `invalid_scope: email` | `scope` instead of `scopes` | rename the field |
| `Bad credentials` after sign-in | no client secret stored, or `CLAUDE_CONFIG_DIR` differs from step 4 | step 4 with the same `CLAUDE_CONFIG_DIR` |
| Every hub call fails with an authorization error | the sign-in expired | `/mcp` → `hub-agent` → Authenticate |
| 403 from the hub | the user lacks `MCP_Reader` or `MCP_Developer` | assign the role collection in the BTP cockpit, then Re-authenticate |
| The browser does not return to Claude Code | the callback port is taken | free the port or pick another one in `callbackPort` and `claude mcp add`, then sign in again |
| Redirect URI error in the browser | `http://localhost:<port>/callback` not allowed for the client | adjust `redirect-uris` in `xs-security.json` |
| `hub-agent` missing from `/mcp` | Claude Code started outside the project root, or the project server was rejected in step 6 | `claude mcp reset-project-choices`, then start again |
| Calls break off after about 60 s | `MCP_TOOL_TIMEOUT` not set | step 5 |
| A destination asks for your SAP user and password | the destination uses basic authentication, not principal propagation | use [CLAUDE_CODE_AGENT_DIRECT.md](./CLAUDE_CODE_AGENT_DIRECT.md) |
| 404 from the hub | the hub is restarting (deployment) | wait and retry |
