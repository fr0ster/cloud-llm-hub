# Agent MCP header matrix

Send Streamable HTTP requests to `/mcp/agent/stream/http`. SAP-backed calls
use a named destination. The same Cline template works for Internet and
Cloud Connector destinations. Its `abapConnection.destination.name` sets
`X-SAP-Destination`. Configure the destination URL, proxy type, authentication
and Cloud Connector location in the destination itself.

| Header | When to send | Value |
| --- | --- | --- |
| `Authorization` | For authenticated hub requests | Hub bearer token, or Basic credentials for a development user when mocked authentication is enabled |
| `X-SAP-Destination` | To select a destination for an SAP-backed call | The configured destination name. `execute_step` can select a destination with its `destination` argument when the session has no destination |
| `x-clh-session` | For `execute_step` unless its `session` argument is supplied | The caller's live hub session key |
| `X-SAP-Login` and `X-SAP-Password` | For Cloud Connector destinations that require caller credentials and for `NoAuthentication`. A complete pair can override destination-managed authentication where supported | The caller's SAP username and password |
| `X-SAP-Client` | Optional | A per-request override for the destination's SAP client |
| `X-SAP-System-Type` | Optional | `onprem`, `cloud` or `legacy`. The destination's `SAP_SYSTEM_TYPE` applies when the header is absent. The default is `onprem` |
| `X-SAP-Responsible` | Optional | Explicit responsible user for ADT creates |
| `X-SAP-Master-System` | Optional | Explicit master system for ADT creates |
| `X-ABAPGit-Remote`, `X-ABAPGit-User` and `X-ABAPGit-Token` | For an authenticated Git remote used by an abapGit tool | The approved HTTPS remote URL, Git username and Git token for the current tool request |

The hub forwards the authenticated user's bearer token where destination
authentication depends on that user. The destination supplies technical
credentials for destination-managed authentication.

## Cline configuration

Start with [the destination template](../templates/mcp-config/cloud-destination.yaml).
The `mcpConnection.auth` block sets `Authorization`. A bearer token can come
from an XSUAA service key, a file, an environment variable or a command.
For a destination that requires the caller's SAP credentials, set
`abapConnection.auth.type: basic` and supply `username` and `password`.
Optional `abapConnection.client` and `abapConnection.systemType` set the
client and system type headers. A `headers` block can supply other request
headers. A `null` value deletes a saved header.
