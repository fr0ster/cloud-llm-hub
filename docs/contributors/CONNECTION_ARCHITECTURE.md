# Connection Architecture

**Date:** December 1, 2025  
**Version:** 1.0  
**Author:** AI Assistant

---

## SAP destinations

The hub connects to SAP through `CloudSdkAbapConnection`. The factory takes a
resolved destination name and configuration. Deployments use the BTP
Destination service. Local development uses a named entry in the SAP Cloud
SDK `destinations` environment variable.

Internet destinations reach systems accessible from the hub. Cloud Connector
destinations reach SAP systems through BTP Connectivity.

```typescript
import { createConnection } from './connections/connectionFactory';

const connection = createConnection({ sapConfig, destinationName });
```

The SAP Cloud SDK handles destination authentication, proxy routing and
Cloud Connector access. The hub applies any permitted caller SAP credentials
and client override, then manages the ADT session and CSRF token.

## Connection lifecycle

### CSRF token handling

```typescript
private async fetchCsrfToken(url: string): Promise<string> {
  const response = await executeHttpRequest(
    { destinationName: this.destinationName },
    {
      method: 'GET',
      url: `${baseUrl}/sap/bc/adt/discovery`,
      headers: {
        'x-csrf-token': 'fetch',
        'Accept': 'application/atomsvc+xml'
      }
    }
  );
  return response.headers['x-csrf-token'];
}
```

### The three "sessions" — do not conflate them

Three different things get called a session in this codebase, and mixing them up has produced real
bugs. They are independent: one being on or off says nothing about the others.

| # | Name used here | Between | Identified by | Ended by |
|---|---|---|---|---|
| 1 | **MCP session** | client ↔ cloud-llm-hub | `Mcp-Session-Id` | — *(we run without one: `sessionIdGenerator: undefined`)* |
| 2 | **ABAP session** | cloud-llm-hub ↔ ABAP | the **server-issued** `SAP_SESSIONID_<SID>_<CLIENT>` | ICF logoff (see below) |
| 3 | **ADT stateful mode** | *inside* an ABAP session | `x-sap-adt-sessiontype` | the same header set to `stateless` |

The word "stateless" is ambiguous on its own — always say **which** of the three.

> A `SAP_SESSIONID` **we generated ourselves** does not belong in row 2. It is app-server
> stickiness only and names no server session, which is why `closeSession()` compares the cookie's
> *value* against `generatedSapSessionId` and never logs off on the strength of our own.

**An ABAP session is the server's entity, not ours.** We do not create it: the logon *is* the
establishing request, and the server hands the cookie back. We can only hold it or return it.

**ADT stateful mode is also the server's entity**, layered on top of a session, and it exists for
one purpose: to bind **locks** to that session. Reads do not need it, and the server saves
resources by not keeping a context between requests. This is why a read-only connection and a
mutating chain cost the server very different things.

### Returning an ABAP session

#### What this code does today

`CloudSdkAbapConnection.closeSession()` runs **one or two** requests, and which ones is decided by
what the connection is actually holding — not by any notion of system type:

| Condition | Request sent |
|---|---|
| the chain went stateful, or we minted an id | `GET /sap/bc/adt/compatibility/graph` with `x-sap-adt-sessiontype: stateless` — ends ADT stateful mode, releasing an edit-lock |
| the jar holds a **server-issued** `SAP_SESSIONID` | `GET /sap/public/bc/icf/logoff` with that cookie — gives the ABAP session back |

**When both run, the logoff can find the session already gone.** On some systems the ADT
stateless release also ends the platform session; the logoff then answers `400 Session Timed Out
or Not Found — Session no longer exists` (measured 2026-09-30 on an Internet destination). After a
**successful** release that 400 is logged at debug — the session is gone, which is the goal.
Without a successful release it stays a warning. The logoff is still always sent: on other
systems (the on-premise leak) the release did not give the session back and the logoff did.

> **Known gap: the ABAP Cloud session lifecycle is not implemented.**
>
> Cloud (`ProxyType: Internet`) destinations are a **supported** scenario, not a future one:
> `request-connection.ts` has a dedicated path for them (destination JWT / OAuth2SAMLBearerAssertion
> principal propagation), there are unit tests for a cloud destination without caller credentials,
> and the deployment docs offer SAP BTP ABAP Environment over an Internet destination.
>
> What is missing is the session half. `CloudSdkAbapConnection` never sends the
> `POST /sap/bc/adt/core/http/sessions` that **creates** an ABAP Cloud security session, and
> `closeSession()` sends the ICF logoff **only when the server issued a `SAP_SESSIONID`**. Per
> upstream's measurement, an ABAP Cloud system without that create request answers with
> `sap-usercontext` and `sap-XSRF_*` and **no session at all** — so on such a system there is
> nothing for a lock to be bound to and nothing to release. Reads are unaffected; mutating chains
> are the exposure. This is a present gap in a supported configuration, not a risk to plan for.

`systemType` in `lib/system-type.ts` is **declared, never derived**: the `x-sap-system-type` header,
else the destination's `SAP_SYSTEM_TYPE` property, else `onprem` (`srv/lib/system-type.ts`). It
selects which *tools* to expose (on-prem-only tools such as `CreateProgram`).
Responsible resolution uses systeminformation on every system type, after an explicit responsible header and before the login fallback. For a destination connection it has nothing
to do with how a session is released.

**Only ever log off while holding the session cookie.** The session limit is per USER and the pool
is shared with that user's SAP GUI logons, so a connector that tidied up sessions it did not open
would eventually close somebody's GUI.

Both on-premise and cloud SAP systems can expose the ADT session resource.
The request or destination declares the system type via `x-sap-system-type`
or `SAP_SYSTEM_TYPE`. The release call tells SAP that the client has finished
using the session.

### Locks: why cleanup is mandatory, and what to do when it fails

**Dropping the connection does NOT end the session.** The connection object is ours and dies with
the request; the ABAP session is the server's and lives on **until it times out**, holding the
object as *"currently editing"*. That is the whole reason every connection built here is closed
explicitly, and the reason a `closeSession()` that released nothing was a live defect rather than
an inefficiency. Cleanup is best-effort in its *implementation* — it never throws into the caller —
but it is not optional in its *intent*.

- **`lock` turns ADT stateful mode on; `unlock` turns it off.** The mode is scoped to the lock's
  life, not the request's.
- **That restore sits on the happy path.** In `@mcp-abap-adt/adt-clients` the on/off calls are
  asymmetric (152 `stateful` vs 147 `stateless`) and few sit in `finally`, so a chain that dies
  before `unlock` leaves the mode on. `closeSession()` is what covers this today: it ends stateful
  mode and then hands the session back, whatever the chain did. If connections are ever pooled and
  reused, the pool must perform that normalisation itself rather than trust the handler.
- **A lock is bound to the ABAP session.** Ending the session releases the lock — the guaranteed
  lever when the state is uncertain, and the reason the logoff is worth sending even after a failed
  stateless call.
- **A held lock announces itself.** The next attempt to edit that object fails with *"user X is
  currently editing"* — an ADT session lock, not an SM12 enqueue. If we track which session took
  the lock, that error is attributable and recoverable: log that session off and the lock goes with
  it.

The design consequence is about **recovery, not permission**: cleanup must also be diagnosable, so
that the case where it fails has a way out other than waiting for the server timeout. It does not
make a skipped cleanup acceptable.

### Stateful sessions & the orphaned-lock fix (`CloudSdkAbapConnection`)

An ADT write runs a **stateful chain** — `validate → create → LOCK → update → unlock → activate` —
and **every request must stay on one connection to the one app-server instance behind the
connectivity proxy**, or the session (and its edit-lock) is lost with a **400 "Session not found"**
and the object is left created-but-locked (orphaned). On the BTP connectivity path two things are
needed to hold that session — both handled inside `CloudSdkAbapConnection`:

1. **Client-generated `SAP_SESSIONID_<SID>_<CLIENT>` — as a FALLBACK.** When the server issues no
   such cookie, the client provides one: a stable, unique base64url value (suffix derived from the
   server's `sap-XSRF_<SID>_<CLIENT>`), generated **once and never changed for the connection's
   lifetime**, sent on every request. A real server-issued value always wins —
   `ensureGeneratedSessionCookie` returns early when one is already in the jar.

   > Measured on DEV (2026-08-21): that system **does** issue its own `SAP_SESSIONID_DEV_100` on
   > every CSRF fetch, so the generated id never applies there. An earlier version of this document
   > claimed SAP issues none on this path; that was wrong, and acting on it is why the first attempt
   > at releasing read-only sessions released nothing.
2. **One keep-alive socket per connector** (a `maxSockets: 1` keep-alive **`httpAgent`** on every
   `executeHttpRequest`). Cloud SDK otherwise builds a fresh agent per call over a shared socket
   pool, so a **cold** chain can send LOCK on one socket/tunnel and the follow-up GET on another →
   session not found. Pinning to one socket keeps the whole chain on one tunnel → one instance.
   **Only `httpAgent` is overridden** — on-prem ADT reaches the Cloud Connector over plain HTTP;
   `httpsAgent` is left to the SDK, which owns destination TLS (TrustAll / trust store / client-cert
   mTLS), so HTTPS destinations keep their TLS config.

Rules of thumb: **one destination = one session = one connector = one connection**; and **never
blind-retry a stateful ADT write** on a session error (it piles up locked/duplicate objects — the
old 400-retry was removed). A `SESSION_LOST` warning records the session anomaly.
A domain update reads after LOCK in the same stateful session. That read exposed the socket
routing problem in the Cloud Connector path.

### Authentication Flow

**BTP Destination (OAuth2ClientCredentials):**

```
Client → cloud-llm-hub → BTP Destination Service → UAA (get token)
                         │                           │
                         │←──────── OAuth token ──────┘
                         │
                         └──→ ABAP System
                              Authorization: Bearer <token>
```

**BTP Destination (Principal Propagation):**

```
User → BTP → cloud-llm-hub → BTP Destination Service
       │                      │
       │ User JWT             │ Exchange token
       │                      ↓
       │                     UAA (SAML assertion)
       │                      │
       └──────────────────────┴──→ ABAP System
                                   (with user context)
```

### Token Management

The BTP Destination service handles technical token acquisition and refresh.
For user-dependent authentication, the caller provides a current hub bearer
token.

## Usage examples

### Local development

Define a named destination in the Cloud SDK `destinations` environment
variable and select it through `X-SAP-Destination`. See
[Local development](../development/LOCAL_RUN.md) for a complete example.

### BTP deployment

**BTP Destination (created in Cockpit):**

```
Name: SAP_CLOUD
Type: HTTP
URL: https://sap-cloud.example.com:443
ProxyType: Internet
Authentication: OAuth2ClientCredentials
tokenServiceURL: https://myapp.authentication.eu10.hana.ondemand.com/oauth/token
clientId: sb-myapp!t12345
clientSecret: *** (encrypted)
Additional Properties:
  sap-client=100
```

**HTTP Request to cloud-llm-hub**

Use the [session lifecycle](../usage/MCP_CONNECTION.md#connection-flow) for
both destination types below. Call `session_open` on the selected destination,
copy its key to `x-clh-session` for `execute_step`, then use `session_close`
with that key after the step.

```http
POST /mcp/agent/stream/http
Host: cloud-llm-hub.cfapps.eu10.hana.ondemand.com
Content-Type: application/json
Accept: application/json, text/event-stream
X-SAP-Destination: <destination-name>
X-SAP-Client: 100
Authorization: Bearer <user-jwt-token>
x-clh-session: <hub-session-key>

{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "execute_step",
    "arguments": { "task": "Summarize class ZCL_MY_CLASS." }
  }
}
```

**What happens:**

1. cloud-llm-hub receives request with header `X-SAP-Destination: <destination-name>`
2. `destinationResolver` resolves destination via BTP Destination Service
3. `CloudSdkAbapConnection` is created with destination name
4. Cloud SDK automatically:
   - Gets OAuth token from UAA
   - Configures proxy (if needed)
   - Adds authentication headers
5. ADT request is executed to ABAP
6. Response is returned to client

---

### On-premise via Cloud Connector

**BTP Destination:**

```
Name: SAP_ONPREM
Type: HTTP
URL: http://sapecc.internal:8000
ProxyType: OnPremise  ← IMPORTANT!
Authentication: BasicAuthentication
User: DEVELOPER
Password: *** (encrypted)
Additional Properties:
  sap-client=100
  CloudConnectorLocationId=mycc-location
```

**Cloud Connector Configuration:**

```
Virtual Host: sapecc.internal
Virtual Port: 8000
Internal Host: 192.168.1.100
Internal Port: 8000
Access Control: Allow /sap/bc/adt/*
```

**HTTP Request:**

```http
POST /mcp/agent/stream/http
Content-Type: application/json
Accept: application/json, text/event-stream
Authorization: Bearer <user-jwt-token>
X-SAP-Login: <sap-login>
X-SAP-Password: <sap-password>
X-SAP-Destination: <destination-name>
x-clh-session: <hub-session-key>

{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "execute_step",
    "arguments": { "task": "Summarize report Z_EXAMPLE." }
  }
}
```

**What happens:**

1. CloudSdkAbapConnection sees `ProxyType: OnPremise`
2. Cloud SDK automatically routes via Cloud Connector
3. Cloud Connector forwards request to internal network
4. ECC system receives request from internal network
5. Response via Cloud Connector → BTP → Client

---

## Connection setup and tests

Resolve the destination before building the connection. For per-request agent
calls, use `establishRequestConnection` or `buildConnectionForDestination`
to apply caller authentication and client overrides. Wrap the agent work in
the request connection scope and release the SAP session when the work ends.

The factory tests cover destination selection. The destination authentication
and session lifecycle tests exercise SAP caller identity and connection cleanup.

## 📚 Additional Resources

- [SAP Cloud SDK Documentation](https://sap.github.io/cloud-sdk/)
- [BTP Destination Service](https://help.sap.com/docs/connectivity/sap-btp-connectivity-cf/destinations)
- [Cloud Connector](https://help.sap.com/docs/connectivity/sap-btp-connectivity-cf/cloud-connector)
- [mcp-abap-adt (upstream repository)](https://github.com/fr0ster/mcp-abap-adt)

---

**Version:** 1.0  
**Last Updated:** December 1, 2025  
**Author:** AI Assistant


### Embedded agent dispatch

The agent transport calls each lib handler entry with the request's authenticated
connection. The exporter applies the request's SAP system type and resolves the
system context within the call. Basic authentication and principal propagation
both use the connection established for the caller.

Agent long reads run on that request connection and `trackCall` tracks them until
completion. Lib 24 removes `timeout` from tool schemas. An explicit `timeout` on
the agent transport returns `agent_timeout_unavailable` before handler execution.
The hub has no background-run store. Agent `RuntimeRunClass` and
`RuntimeRunProgram` calls reject `background: true` with
`background_runs_unavailable`; their agent discovery schemas omit that option.
The embedded adapter enforces `assertToolAllowed` before dispatch, including calls to tools named explicitly by the model.
