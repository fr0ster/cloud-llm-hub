# Connecting Claude Code to the hub with OAuth

This guide connects Claude Code straight to the hub's agent MCP endpoint on SAP BTP, without a local proxy. You sign in to the hub with OAuth (XSUAA) in the browser. How the hub then reaches SAP depends on the destination:

- **Principal propagation:** the hub passes your identity on, and SAP sees you as your own SAP user. No SAP password is involved.
- **Basic authentication** (an on-premise destination without principal propagation): the hub needs your SAP user and password. Claude Code sends them in `X-SAP-*` headers filled from environment variables; the hub passes them to SAP and does not store them.

Steps marked *basic authentication only* apply to the second case. For the agent MCP tools see [CLAUDE_CODE_AGENT.md](./CLAUDE_CODE_AGENT.md).

## Step 1. Access

1. A Claude Code licence.
2. A hub role collection with the `MCP_Reader` scope, and `MCP_Developer` if you need to change SAP objects. Ask the hub administrator. These two scopes open the SAP tools. `MCP_Admin` opens no SAP tool, but it adds administrative MCP features (`session_set_models`, and the `models` and `limits` parameters of `session_open`); hub administrators who hold it add `<xsappname>.MCP_Admin` to `scopes`.
3. A user in each SAP system behind the destinations (ask SAP Basis): mapped for principal propagation, or with a password for basic authentication.

## Step 2. Parameters

| What | Value |
|---|---|
| Endpoint | `https://<hub-srv-host>/mcp/agent/stream/http` |
| XSUAA | `https://<subdomain>.authentication.<region>.hana.ondemand.com` |
| Service key | the hub's XSUAA service key (`credentials.clientid`, `clientsecret`, `xsappname`) |
| Callback port | a free local port, for example `7889` |
| SAP credentials | *basic authentication only:* a local env file with `SAP_LOGIN` and `SAP_PASSWORD` |
| SAP client | *basic authentication only, if the destination does not set it:* `<client>`, for example `100` |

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

### Basic authentication only: SAP headers

Add a `headers` block next to `oauth`. Claude Code substitutes the `${...}` variables from the environment it was started in:

```json
      "headers": {
        "X-SAP-Login": "${SAP_LOGIN}",
        "X-SAP-Password": "${SAP_PASSWORD}",
        "X-SAP-Client": "<client>"
      },
```

- Keep the variables as `${...}`: the file must hold no password.
- `X-SAP-Client` is needed only if the destination does not set the client. It overrides the client of every destination you reach through this server, principal propagation included, so set it only when all those destinations use that client.
- For destinations with principal propagation the hub ignores `X-SAP-Login` and `X-SAP-Password`, so one configuration serves both kinds.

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

With basic authentication, add the headers to the same `claude mcp add` command, in single quotes so that PowerShell does not substitute the variables itself:

```powershell
  --header 'X-SAP-Login: ${SAP_LOGIN}' --header 'X-SAP-Password: ${SAP_PASSWORD}' --header 'X-SAP-Client: <client>'
```

The command creates or overwrites the entry in `.mcp.json`; if the server already exists, run `claude mcp remove hub-agent -s project` first. Afterwards add `authServerMetadataUrl` and `scopes` to the `oauth` block by hand: `claude mcp add` cannot set them.

**Basic authentication only: configuration hash.** Claude Code stores the secret under a key computed from `type`, `url` and `headers`. `claude mcp add` computes it from the literal `${SAP_LOGIN}` strings, while sign-in computes it from the substituted values, so sign-in does not find the secret and XSUAA answers `Bad credentials`. After `claude mcp add`, set the SAP variables (step 6) and copy the secret entry with the script in [CLAUDE_CODE_AGENT_DIRECT.md, section 4](./CLAUDE_CODE_AGENT_DIRECT.md#4-pitfall-configuration-hash-and-client-secret), replacing the server name `sap-agent-direct` with `hub-agent`. Repeat the copy whenever the SAP user or password changes. If you change `url`, `type` or a literal header such as `X-SAP-Client`, the source hash changes too: repeat the whole of step 4 (remove the server, add it again with the secret, then copy). Without headers (principal propagation only) the pitfall does not apply.

## Step 5. Tool-call timeout (recommended)

For an HTTP server, Claude Code abandons each request after 60 s by default, and a hub step can take longer. Raise the limit above 60000 ms, either for this server with a `timeout` field (milliseconds) in its `.mcp.json` entry, next to `url`:

```json
      "timeout": 300000,
```

or for all servers with `MCP_TOOL_TIMEOUT`, in the project's `.claude/settings.json`:

```json
{ "env": { "MCP_TOOL_TIMEOUT": "300000" } }
```

or in the terminal before starting `claude`:

```powershell
$env:MCP_TOOL_TIMEOUT = "300000"
```

## Step 6. Start Claude Code

1. If you use several Claude accounts, set `CLAUDE_CONFIG_DIR` to the same value as in step 4.
2. *Basic authentication only:* set `SAP_LOGIN` and `SAP_PASSWORD` in the same terminal, before starting `claude`. Load them from the env file with the script in [CLAUDE_CODE_AGENT_DIRECT.md, section 3](./CLAUDE_CODE_AGENT_DIRECT.md#3-sap-environment-variables). If they are empty, the headers go out empty and the hub refuses the destination.
3. Start `claude` in the project root.
4. When asked whether to use the project server `hub-agent` from `.mcp.json`, answer **Yes**.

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
- The OAuth client secret lives only in Claude Code's `.credentials.json`. Never copy or commit that file or its `.bak-*` copies.
- *Basic authentication:* the SAP user and password live only in the env file and the environment; `.mcp.json` holds only `${...}`. If the password leaked, change it in SAP, update the env file and repeat the copy at the end of step 4.
- Never type tokens or passwords into the chat: everything in the chat is kept in the session log.
- If the client secret leaked: delete the service key (`cf delete-service-key`), create a new one (`cf create-service-key`) and repeat step 4.

## Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| `invalid_scope: … is invalid` at sign-in | `scopes` lists a scope your role collection lacks | keep only the scopes you hold (`MCP_Reader`, `MCP_Developer`, `MCP_Admin`), then step 7 |
| `invalid_scope: email` | `scope` instead of `scopes` | rename the field |
| `Bad credentials` after sign-in | no client secret stored, `CLAUDE_CONFIG_DIR` differs from step 4, or (basic authentication) the secret sits under the unexpanded hash | step 4 with the same `CLAUDE_CONFIG_DIR`, including the hash step |
| `needs authentication` after changing the SAP user or password | the configuration hash changed | the copy at the end of step 4, then step 7 |
| `needs authentication` or `no secret under …` after changing `url` or a header | the source hash changed too | the whole of step 4, then step 7 |
| Every hub call fails with an authorization error | the sign-in expired | `/mcp` → `hub-agent` → Authenticate |
| 403 from the hub | the user lacks `MCP_Reader` or `MCP_Developer` | assign the role collection in the BTP cockpit, then Re-authenticate |
| The browser does not return to Claude Code | the callback port is taken | free the port or pick another one in `callbackPort` and `claude mcp add`, then sign in again |
| Redirect URI error in the browser | `http://localhost:<port>/callback` not allowed for the client | adjust `redirect-uris` in `xs-security.json` |
| `hub-agent` missing from `/mcp` | Claude Code started outside the project root, or the project server was rejected in step 6 | `claude mcp reset-project-choices`, then start again |
| Calls break off after about 60 s | neither the server `timeout` nor `MCP_TOOL_TIMEOUT` is above 60000 | step 5 |
| `requires your SAP username and password` | the destination uses basic authentication, and the headers are missing or empty | add the headers (step 3), set the variables (step 6) |
| `Bad credentials` from SAP | wrong SAP user or password, locked user, wrong client | check the env file and `X-SAP-Client` |
| 404 from the hub | the hub is restarting (deployment) | wait and retry |
