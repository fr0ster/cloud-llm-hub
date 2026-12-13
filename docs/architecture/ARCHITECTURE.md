# Cloud LLM Hub — Developer Architecture Guide

> **Version:** 3.0.0 | **Stack:** SAP CAP (Node.js) + TypeScript + SAP BTP
> **Purpose:** This document gives a new developer everything needed to understand, navigate, and modify the codebase.

---

## Table of Contents

1. [High-Level Overview](#1-high-level-overview)
2. [Relationship with mcp-abap-adt](#2-relationship-with-mcp-abap-adt)
3. [Project Structure](#3-project-structure)
4. [Module Map & Responsibilities](#4-module-map--responsibilities)
5. [Module Dependency Graph](#5-module-dependency-graph)
6. [Request Lifecycle — MCP Proxy Flow](#6-request-lifecycle--mcp-proxy-flow)
7. [Request Lifecycle — Agent / LLM Flow](#7-request-lifecycle--agent--llm-flow)
8. [Authentication & Authorization Flow](#8-authentication--authorization-flow)
9. [Connection Strategy](#9-connection-strategy)
10. [SAP BTP Deployment Architecture](#10-sap-btp-deployment-architecture)
11. [CDS Service Model](#11-cds-service-model)
12. [Configuration & Environment](#12-configuration--environment)
13. [External Dependencies](#13-external-dependencies)
14. [Testing Strategy](#14-testing-strategy)
15. [Multi-Destination Architecture](#15-multi-destination-architecture-v220)
16. [Key Design Decisions](#16-key-design-decisions)

---

## 1. High-Level Overview

Cloud LLM Hub is an **enterprise MCP orchestrator and LLM-agent platform** built on SAP CAP. It connects AI assistants (Cline, Claude Desktop, n8n) and autonomous LLM agents with SAP ABAP systems, managing transport, authentication, destination resolution, and agent orchestration. It has two main runtime paths:

Usage analytics uses one process-wide runtime to propagate session and request recorders into providers and dialogue tasks, and to record session, request, storage and process measurements. Recording is off by default; configured sinks store content-free statistics with hashed user IDs. The runtime owns retention, bounded fallback buffers, delivery health and shutdown. `MCP_Admin` can inspect health through `GET /v1/usage/status`. HANA tables and indexes are deployed by `tools/deploy-hdi-tables.sh`. See [Usage analytics configuration](../llm-agent/CONFIG_USAGE.md#usage-analytics).

```mermaid
graph LR
    subgraph Clients
        CL[Cline / Claude Desktop]
        N8N[n8n / CI-CD]
        PLAN[Planner e.g. Claude Code]
        APP[Custom Apps]
    end

    subgraph "Cloud LLM Hub (CAP)"
        AR[Approuter]
        SRV[CAP Server]
        MCP_PROXY[Raw MCP Tools<br/>Stream-HTTP]
        AGENT_MCP[Agent MCP<br/>execute_step]
        V1[OpenAI + Anthropic<br/>v1/chat/completions, v1/messages]
        AGENT_OD[Agent Service OData<br/>Health only]
        AUTH[Auth Service]
    end

    subgraph "SAP Backend"
        ABAP[SAP ABAP System]
    end

    LLM{{"makeHubLlm()<br/>one provider per deployment"}}

    subgraph "LLM (LLM_AGENT_PROVIDER)"
        AICORE["SAP AI Core<br/>sap-ai-sdk — default"]
        EXT["External provider<br/>openai / anthropic / deepseek<br/>via LLM_AGENT_BASE_URL"]
    end

    CL -->|Stream-HTTP| AR
    N8N -->|Stream-HTTP| AR
    PLAN -->|Stream-HTTP| AR
    APP -->|REST / OData| AR

    AR --> SRV
    SRV --> MCP_PROXY
    SRV --> AGENT_MCP
    SRV --> V1
    SRV --> AGENT_OD
    SRV --> AUTH

    MCP_PROXY -->|ADT Requests| ABAP
    AGENT_MCP -->|LLM Chat| LLM
    V1 -->|LLM Chat| LLM
    AGENT_OD -->|LLM probe| LLM
    LLM --> AICORE
    LLM --> EXT
    AGENT_MCP -.->|embedded tool handlers<br/>in-process, no HTTP| ABAP
    V1 -.->|embedded tool handlers<br/>in-process, no HTTP| ABAP
```

**Two runtime paths:**

| Path | Entry Point | Purpose |
|------|-------------|---------|
| **Raw MCP tools** | `POST /mcp/stream/http` | Orchestrates MCP protocol requests: auth, destination resolution, connection creation, then delegates to embedded `mcp-abap-adt` server; used by AI assistants directly. No agent involved. |
| **Agent / LLM surfaces** | `POST /mcp/agent/stream/http` (`execute_step`, `srv/agent-mcp.ts`), `POST /v1/chat/completions` (`srv/openai-handler.ts`), `POST /v1/messages` (`srv/anthropic-handler.ts`) | All three call `getSmartAgent` (`srv/agent-manager.ts`); the chat channels run its selected chat coordinator (adaptive by default, fixed DAG optionally, or the opt-in long-session dialogue planner), `execute_step` runs the executor directly with the same reviewer (see §7). The OData `AgentService` (`/odata/v4/agent/*`) keeps `Health` (and the `GetHistory`/`ClearHistory` stubs); it starts no pipeline. |

---

## 2. Relationship with mcp-abap-adt

**`mcp-abap-adt`** is a separate open-source project that implements the actual MCP server with ABAP/ADT tools. **Cloud LLM Hub does NOT implement MCP tools itself** — it uses `mcp-abap-adt` as an embedded component, orchestrating connections, authentication, and agent workflows around it.

### How the two projects relate

```mermaid
flowchart LR
    A(Request) --> B(cloud-llm-hub<br/>Auth + Destination<br/>+ Connection) -- injects<br/>connection --> C(mcp-abap-adt<br/>MCP Server<br/>+ ABAP Tools) --> D(SAP ABAP)

    style B fill:#16a34a,color:#fff,font-size:16px
    style C fill:#2563eb,color:#fff,font-size:16px
    style D fill:#9333ea,color:#fff,font-size:16px
```

**Key point:** `mcp-abap-adt` is the **base implementation** of the ABAP tools. Cloud LLM Hub **delegates all ABAP tool execution** to it, over two paths that both come from `@mcp-abap-adt/lib`:

1. Cloud LLM Hub handles everything **before** the tools: auth, destination resolution, connection creation — then **injects** the connection.
2. **Raw MCP path** (`/mcp/stream/http`, `mcp-manager.ts`): Cloud LLM Hub creates an `EmbeddableMcpServer` and injects the connection; from that point `mcp-abap-adt` does **all** the MCP protocol handling and ABAP tool execution.
3. **Agent path** (`POST /v1/chat/completions`, `POST /v1/messages`, `/mcp/agent/stream/http`, `agent-manager.ts`): the SmartAgent executes the `HandlerExporter` tool corpus **in-process** against the injected connection (no MCP wire protocol) — see §7 and §16. (Other `/v1/*` routes — `/v1/models`, `/v1/usage`, `/v1/destinations/*`, `/v1/token` — are non-chat management routes; some touch `getSmartAgent()`/`refreshDestinations()` for metadata or warm-up, but none execute an agent request against SAP.)
4. On both paths Cloud LLM Hub never hand-codes ABAP tool logic — it provides the connection and lets `@mcp-abap-adt/lib` run the tools.

### What cloud-llm-hub uses from `@mcp-abap-adt/*`

| Package | Role | Where used |
|---------|------|------------|
| **`lib`** (`^13.1.0`) | ABAP tool surface: `EmbeddableMcpServer` (the MCP server exposing all ABAP tools on the raw `/mcp/stream/http` path) **and** `HandlerExporter` (the destination-free tool corpus the SmartAgent executes in-process). | `mcp-manager.ts` (`EmbeddableMcpServer`), `agent-manager.ts` (`HandlerExporter`) |
| **`connection`** | `AbapConnection` interface + base classes that cloud-llm-hub implements | `connections/*` |
| **`llm-agent`** (`^30.6.0`) | Public interface/contract surface the code programs against — `IRag`, `IMcpClient`, `ISubAgent`, `IFinalizer`, `McpToolResult`, `ToolCallRecord`, etc. (re-exports `interfaces` + `types`) | Throughout `srv/` (type imports) |
| **`llm-agent-libs`** (`^30.6.0`) | `SmartAgent`, `SmartAgentBuilder`, `DagPlanInterpreter`, `SmartAgentSubAgent`, `AdaptiveCoordinatorHandler`, `LlmAdaptiveController` — the SmartAgent + RAG + coordinator **implementation** | `agent-manager.ts` |
| **`llm-agent-mcp`** (`^30.6.0`) | `McpClientAdapter` — wraps the embedded MCP client as an `IMcpClient` | `agent-manager.ts` |
| **`adt-clients`** (via `lib`, not declared here) | ADT HTTP clients underlying the ABAP tools | `mcp-abap-adt` (transitive) |
| **`header-validator`** | Validates SAP auth headers for direct connections | `mcp-manager.ts` |
| **`interfaces-*`** (`adt-connection`, `auth`, `network`, `utils`) | Shared contracts: `IAbapConnection`, `ILogger`, `HEADER_*` constants — the split successors of the deprecated `interfaces` facade | Throughout `srv/` |
| **`logger`** | Base logging implementation | `lib/logger.ts` |

### Implications for developers

- **Adding/modifying MCP tools** (e.g., new ABAP read operation) → change `mcp-abap-adt`, NOT this project
- **Adding/modifying transport, auth, routing, BTP integration** → change this project (`srv/`)
- **Adding new connection type** (e.g., new auth method) → implement `AbapConnection` interface in `srv/connections/`, register in `connectionFactory.ts`
- **Changing the LLM provider** → set `LLM_AGENT_PROVIDER` (`sap-ai-sdk` default / `openai` / `anthropic` / `deepseek`) plus `LLM_AGENT_API_KEY` / `LLM_AGENT_BASE_URL` (read in `agent-config.ts`); the provider client is built by the hub's own `makeHubLlm` (`srv/lib/llm-factory.ts`) — llm-agent 27 no longer ships `makeLlm`. SAP AI Core credentials: the `aicore`/`ai-core` binding in `VCAP_SERVICES`, else `AICORE_SERVICE_KEY` (or `AICORE_*`), turned into a credential by `serviceKeyCredential` (`@mcp-abap-adt/sap-aicore-auth`); `openai`/`anthropic`/`deepseek` use `staticApiKey(LLM_AGENT_API_KEY)`. One memoized credential per account = one 429 quota bucket.
- **Updating `mcp-abap-adt` version** → update in `package.json`, then verify both `@mcp-abap-adt/lib` consumers still match: the `EmbeddableMcpServer` API on the raw MCP path (`mcp-manager.ts`) **and** the `HandlerExporter` tool corpus on the agent path (`agent-manager.ts` — tool listing/exec and its config-dependent tool set), run integration tests

---

## 3. Project Structure

```mermaid
graph TD
    ROOT["cloud-llm-hub/"]

    ROOT --> SRV_DIR["srv/ — Backend source code"]
    ROOT --> APP_DIR["app/ — SAP BTP Approuter"]
    ROOT --> DB_DIR["db/ — CAP data models (reserved)"]
    ROOT --> DOCS_DIR["docs/ — Documentation"]
    ROOT --> TEST_DIR["test/ — Integration & smoke tests"]
    ROOT --> TOOLS_DIR["tools/ — Utility scripts"]

    SRV_DIR --> SRV_CORE["Core modules<br/>server.ts, mcp-proxy.ts,<br/>mcp-manager.ts"]
    SRV_DIR --> SRV_AGENT["Agent modules<br/>agent-mcp.ts,<br/>openai-handler.ts,<br/>anthropic-handler.ts,<br/>agent-service.ts,<br/>agent-manager.ts,<br/>agent-config.ts"]
    SRV_DIR --> SRV_AUTH["Auth module<br/>auth.ts, auth.cds"]
    SRV_DIR --> SRV_CONN["connections/<br/>Connection strategies"]
    SRV_DIR --> SRV_LIB["lib/<br/>errorUtils.ts, logger.ts,<br/>tool-journal.ts, checker-verdict.ts,<br/>recording-mcp-client.ts, …"]
    SRV_DIR --> SRV_CDS["CDS models<br/>mcp-proxy.cds,<br/>agent-service.cds"]

    style SRV_DIR fill:#2563eb,color:#fff
    style SRV_CORE fill:#1e40af,color:#fff
    style SRV_AGENT fill:#1e40af,color:#fff
    style SRV_CONN fill:#1e40af,color:#fff
```

### File Layout

```
cloud-llm-hub/
├── srv/                          # ⭐ All backend logic
│   ├── server.ts                 # CAP bootstrap, Express middleware, Stream-HTTP + /v1/* + agent-MCP routes
│   ├── mcp-proxy.ts              # CAP service handlers (Health, ProbeDestination, ListDestinations, DiagnoseDestinations, ProbeActiveDestination, InvokeTool)
│   ├── mcp-proxy.cds             # CDS model for McpProxyService
│   ├── mcp-manager.ts            # Per-request MCP server creation factory (raw ABAP tools)
│   ├── agent-mcp.ts              # `/mcp/agent/stream/http` coordinator surface: orchestration, workers, RAG and sessions
│   ├── openai-handler.ts         # `/v1/chat/completions`, `/v1/models`, `/v1/usage`, `/v1/destinations/*` handlers
│   ├── anthropic-handler.ts      # `/v1/messages` (Anthropic Messages API) handler
│   ├── agent-service.ts          # CAP OData service handlers for Agent (Health)
│   ├── agent-service.cds         # CDS model for AgentService
│   ├── agent-manager.ts          # getSmartAgent, LLM provider creation, per-destination state, adaptive/fixed coordinator and dialogue planner wiring
│   ├── agent-config.ts           # Agent configuration from env vars / VCAP_SERVICES
│   ├── auth.ts                   # CAP AuthService handlers (CheckAuth, CheckRoles)
│   ├── auth.cds                  # CDS model for AuthService
│   ├── env-setup.ts              # Environment bootstrap (must be imported first)
│   ├── request-session.ts / session-id.ts   # Session id resolution for /v1/* requests
│   ├── rag-handler.ts / rag-tool-dispatcher.ts / rag-collections.ts / collection-ids.ts  # RAG collection management (`/v1/rag/*`)
│   ├── presets/                  # RAP context + skill presets (`rap-context/`, `rap-skills/`)
│   ├── skills/                   # Executor skill corpus (creating-*/reading-*/activating-* ABAP RAP skills)
│   ├── connections/              # Connection strategy implementations
│   │   ├── index.ts              # Barrel exports
│   │   ├── connectionFactory.ts  # Factory: picks CloudSdk vs Direct connection
│   │   ├── CloudSdkAbapConnection.ts  # BTP Destination-based connection
│   │   ├── destinationResolver.ts     # SAP Cloud SDK destination resolution
│   │   └── connectivityProxy.ts       # Connectivity headers: shouldUseConnectivity / extractConnectivityContext
│   └── lib/                      # Shared utilities + honesty-controller support
│       ├── errorUtils.ts         # Centralized error handling
│       ├── logger.ts / log-mask.ts    # Logger adapter wrapping @mcp-abap-adt/logger + secret masking
│       ├── btp-oauth.ts          # Shared BTP OAuth2 token helper
│       ├── btp-destinations.ts   # BTP Destination Service client
│       ├── ai-core-models.ts     # AI Core model list (cached)
│       ├── recording-mcp-client.ts    # IMcpClient decorator capturing McpToolResult per traceId
│       ├── notice-finalizer.ts    # Fixed DAG answer forwarding
│       ├── tool-journal.ts        # Typed write facts for coordinator context
│       ├── checker-verdict.ts     # Cited evidence and findings
│       ├── step-gate.ts          # Deterministic notice switch; deprecated timeout parser
│       ├── write-guardrail.ts    # Write-tool result envelope checks
│       ├── request-connection.ts   # establishRequestConnection + safeStop (release ADT lock on every exit path)
│       ├── principal.ts / request-system-context.ts   # principalHash, system scope, per-request responsible person + master system
│       ├── dump-buffer.ts / dump-parser.ts / get-dump-section.ts   # Dump section buffering/parsing for GetDumpSection
│       ├── composite-skill-manager.ts / skills-pool.ts   # Skill RAG exposure (skills are NOT role-gated)
│       ├── exposition.ts / tool-exposition-map.ts / tool-authorization.ts  # Role → tool-group levels, and the execution check
│       ├── cloud-local-tools.ts       # Merges this repo's own MCP tools into the shared tool corpus (dedup by name)
│       ├── fixed-executor-planner.ts  # `IPlanner` that skips planning — deterministic 1-node DAG bound to the executor
│       ├── probe-classifier.ts / active-probe.ts  # Destination-reachability probe classification (DiagnoseDestinations / ProbeActiveDestination)
│       ├── sap-ai-core-embedder.ts    # AI Core embedder client
│       ├── basic-to-bearer.ts    # Auth header conversion
│       └── semaphore.ts          # Bounded concurrency primitive (`execute_step` cap)
├── app/
│   ├── chat/webapp/              # Browser chat UI (vanilla HTML/JS)
│   │   └── index.html            # Terminal-style chat, file artifact cards, streaming parser
│   └── router/                   # SAP BTP Approuter (xs-app.json routes)
├── test/                         # Tests (YAML-driven integration, smoke, unit)
├── tools/                        # DevOps scripts (cline config sync, env setup, deploy)
├── mta.yaml                      # MTA deployment descriptor
├── xs-security.json              # XSUAA scopes, roles, role-collections
├── package.json                  # Dependencies & npm scripts
└── tsconfig.json                 # TypeScript configuration
```

---

## 4. Module Map & Responsibilities

```mermaid
graph TD
    subgraph ENTRY["Layer 1 — Entry Points"]
        direction LR
        A["server.ts
        ━━━━━━━━━
        CAP bootstrap + Express middleware
        registers /mcp/* and /v1/* routes
        Auth middleware"]
        AM["agent-mcp.ts (primary)
        ━━━━━━━━━
        /mcp/agent/stream/http
        list_destinations + execute_step"]
        OH["openai-handler.ts (primary)
        ━━━━━━━━━
        /v1/chat/completions"]
        AH["anthropic-handler.ts (primary)
        ━━━━━━━━━
        /v1/messages"]
        B["mcp-proxy.ts
        ━━━━━━━━━
        OData McpProxyService
        Health / Probe / List / Diagnose"]
        C["agent-service.ts
        ━━━━━━━━━
        OData AgentService
        Health"]
    end

    subgraph CORE["Layer 2 — Core Logic"]
        direction LR
        E["auth.ts
        ━━━━━━━━━
        CheckAuth handler
        CheckRoles handler
        XSUAA integration"]
        D["mcp-manager.ts
        ━━━━━━━━━
        extractSapContext
        createMCPServer
        ForRequest
        Per-request lifecycle"]
        F["agent-manager.ts
        ━━━━━━━━━
        getSmartAgent
        buildAgentForDestination
        buildExecutorWorker
        buildEmbeddedMcpAdapter"]
    end

    subgraph INFRA["Layer 3 — Infrastructure"]
        direction LR
        H["lib/
        ━━━━━━━━━
        errorUtils
        logger
        loggerAdapter"]
        G["connections/
        ━━━━━━━━━
        connectionFactory
        CloudSdkAbapConn
        destinationResolver
        connectivityProxy"]
        I["agent-config.ts
        ━━━━━━━━━
        loadAgentConfig
        getAgentConfig
        AI Core service binding
        Env var reading"]
    end

    A -.->|"cds auto-wire, no TS import"| E
    A --> D
    A --> AM
    A --> OH
    A --> AH
    A --> F
    A --> I
    AM --> F
    AM --> G
    AM --> H
    OH --> F
    OH --> H
    AH --> F
    AH --> H
    C --> F
    B --> H

    D --> G
    D --> H
    F --> I
    F --> H
    G --> H

    style A fill:#dc2626,color:#fff
    style AM fill:#dc2626,color:#fff
    style OH fill:#dc2626,color:#fff
    style AH fill:#dc2626,color:#fff
    style B fill:#dc2626,color:#fff
    style C fill:#dc2626,color:#fff
    style D fill:#ea580c,color:#fff
    style E fill:#16a34a,color:#fff
    style F fill:#ea580c,color:#fff
    style G fill:#2563eb,color:#fff
    style H fill:#6b7280,color:#fff
    style I fill:#7c3aed,color:#fff
```

### Module Details

| Module | File | Responsibility |
|--------|------|---------------|
| **CAP Bootstrap** | `server.ts` | Registers Express middleware on `cds.on('bootstrap')`. Mounts `/mcp/stream/http`, `/mcp/agent/stream/http`, and all `/v1/*` routes. Handles Content-Type normalization for Cline. Guards `/mcp/*` and `/v1/*` with a manual Express middleware chain — `context` (CAP `cds.context`) → `wrappedAuth` (`createBasicToBearerMiddleware` over CAP's built-in auth) → `requireMcpRole` (from `lib/require-mcp-role.ts`: 401 if `user.is('anonymous')`, 403 unless `user.is()` matches a tool role (`MCP_Reader` or `MCP_Developer`)) → `authJsonErrorHandler`. It does **not** call the `AuthService` OData handlers. |
| **MCP Proxy Service** | `mcp-proxy.ts` + `.cds` | CAP service annotated `@path: 'mcp-proxy'` (mounted at `/odata/v4/mcp-proxy/`). Exposes `Health()`, `ProbeDestination(destination)`, `ListDestinations()`, `DiagnoseDestinations()`, `ProbeActiveDestination()`, `InvokeTool()` (deprecated). Uses SAP Cloud SDK `executeHttpRequest` for destination probing. |
| **MCP Manager** | `mcp-manager.ts` | Core factory for the raw-tools path. `extractSapContext()` reads SAP config from HTTP headers (destination or direct). `createMCPServerForRequest()` creates fresh Connection → EmbeddableMcpServer → StreamableHTTPServerTransport per request. |
| **Agent MCP** | `agent-mcp.ts` | `POST /mcp/agent/stream/http` planner/controller surface — exposes `list_destinations` and `execute_step` (delegate ONE step to the SmartAgent executor via `getSmartAgent`). Connection built lazily per call from `x-sap-*` headers; counts against the gatekeeper's door when `LLM_GATEKEEPER_MAX_LIVE_SESSIONS` is set, and is otherwise capped at two by `Semaphore`. This is a **primary** agent entry point. |
| **OpenAI Handler** | `openai-handler.ts` | `POST /v1/chat/completions` (streaming + JSON), `GET /v1/models` (destination metadata), `GET /v1/usage`, `/v1/destinations/*`. Reads `X-SAP-Destination` header for per-request destination switching. **Primary** agent entry point. |
| **Anthropic Handler** | `anthropic-handler.ts` | `POST /v1/messages` — Anthropic Messages API, translated to the SmartAgent pipeline via `getSmartAgent`; enables Claude CLI via `ANTHROPIC_BASE_URL`. **Primary** agent entry point. |
| **Agent Service** | `agent-service.ts` + `.cds` | CAP service annotated `@path: 'agent'` (mounted at `/odata/v4/agent/`). Exposes `GetHistory()`, `ClearHistory()`, `Health()`. `Health` delegates to `agent-manager.ts` via `getSmartAgent` to probe the LLM; `GetHistory` returns `[]` and `ClearHistory` is a static-success stub. Starts no pipeline (see §1). |
| **Agent Manager** | `agent-manager.ts` | Creates SmartAgent with RAG pipeline via SmartAgentBuilder. Manages per-destination state (each destination's own `McpClientAdapter`). The **tool RAG is a single shared corpus loaded once** from the build step's output (`sharedToolsRag`, from the destination-independent `HandlerExporter`) and reused by every destination; the embedder and facts/feedback/state RAG stores are likewise shared. Background + on-demand **initialization** for all destinations (no privileged primary; the tool corpus is loaded once, not per destination); requests wait for a destination via `ensureDestinationInit`. LLM provider is configurable via `LLM_AGENT_PROVIDER` — supports `sap-ai-sdk` (default), `openai` (any OpenAI-compatible API via `baseURL`), `anthropic`, and `deepseek`. Builds the dialogue planner and wires the adaptive or fixed chat coordinator and fixed answer forwarding: `buildAgentForDestination` + `buildExecutorWorker` (v6.28+). Consumed by `agent-mcp.ts`, `openai-handler.ts`, `anthropic-handler.ts`, and `agent-service.ts` (its `Health` probe only). |
| **Write journal and checks** | `lib/{recording-mcp-client,tool-journal,checker-verdict}.ts` | `[actions]` shows SAP, RAG and user MCP writes with their outcomes and call ids. The coordinator delegates cited checks explicitly. |
| **Agent Config** | `agent-config.ts` | Singleton that assembles runtime config from `LLM_AGENT_*` env vars: provider/auth (`LLM_AGENT_PROVIDER`, `LLM_AGENT_API_KEY`, `LLM_AGENT_BASE_URL`, `LLM_AGENT_RESOURCE_GROUP`), model params (`LLM_AGENT_MODEL`, `LLM_AGENT_TEMPERATURE`, `LLM_AGENT_MAX_TOKENS`), agent behaviour (`LLM_AGENT_MODE`, `LLM_AGENT_MAX_ITERATIONS`, `LLM_AGENT_RAG_TYPE`, `LLM_AGENT_RAG_QUERY_K`, `LLM_AGENT_HISTORY_RECENCY_WINDOW`), and MCP wiring (`LLM_AGENT_MCP_DESTINATION`, `LLM_AGENT_MCP_ENDPOINT`). Also reads the AI Core service binding from `VCAP_SERVICES`. See §12 for per-var semantics. |
| **Auth Service** | `auth.ts` + `.cds` | Standalone CAP OData service annotated `@path: 'auth'` (mounted at `/odata/v4/auth/`). `CheckAuth()` returns the caller's identity, `CheckRoles(required)` reports which roles they hold — a **diagnostic/introspection endpoint** clients can call directly. It is **not** in the `/mcp/*` or `/v1/*` request path — those are gated by `server.ts`'s `requireMcpRole` middleware (`user.is()`), not by this service. |
| **Connection Factory** | `connections/connectionFactory.ts` | Decision: `destinationName` → `CloudSdkAbapConnection`; no destination → the direct connector for the DECLARED system type (`lib/system-type.ts`, default `onprem`): `cloud` → `AdtCloudConnector` + `CloudHttpTransport`, otherwise `AdtOnPremConnector` + `OnPremHttpTransport`. The credential follows the auth type, from `@mcp-abap-adt/auth-providers`: Basic → `BasicAuthProvider`, JWT → `TokenAuthProvider.fixed`; any other auth type throws. |
| **System Type** | `lib/system-type.ts` | The one rule for the system kind, used by every channel: `x-sap-system-type` header → destination property `SAP_SYSTEM_TYPE` → `onprem`. Unknown values are refused (`INVALID_SYSTEM_TYPE`, 400). Never inferred from `ProxyType`, auth or URL. |
| **CloudSdk Connection** | `connections/CloudSdkAbapConnection.ts` | `AbapConnection` implementation using `executeHttpRequest` from SAP Cloud SDK. Auto destination resolution, auth, proxy, CSRF token management. |
| **Destination Resolver** | `connections/destinationResolver.ts` | Resolves BTP Destination to `SapConfig` via `getDestination()`. Handles `BasicAuthentication`, `OAuth2ClientCredentials`, `OAuth2SAMLBearerAssertion`. |
| **Connectivity Proxy** | `connections/connectivityProxy.ts` | Reads the connectivity request headers only: `shouldUseConnectivity()` (`x-sap-connectivity-mode: onprem`) and `extractConnectivityContext()` (location ID, principal). On-prem traffic itself goes through `CloudSdkAbapConnection`. |
| **Error Utils** | `lib/errorUtils.ts` | `logErrorSafely()`, `formatErrorMessage()`, `createErrorResponse()`. Handles AxiosError, Cloud SDK errors, and standard errors safely. |
| **Logger** | `lib/logger.ts` | Wraps `@mcp-abap-adt/logger` with extended CSRF/TLS methods. Exports `logger` and `loggerAdapter` (ILogger interface). |
| **Env Setup** | `env-setup.ts` | **Must be imported first.** Sets `MCP_SKIP_AUTO_START`, `MCP_SKIP_ENV_LOAD`. Loads `.env` only in local dev. |

---

## 5. Module Dependency Graph

```mermaid
graph TB
    subgraph "Entry Points (CAP auto-loads server.ts; server.ts wires the rest as Express routes)"
        server_ts["server.ts"]
        agent_mcp_ts["agent-mcp.ts
        (execute_step, primary)"]
        openai_handler_ts["openai-handler.ts
        (/v1/chat/completions, primary)"]
        anthropic_handler_ts["anthropic-handler.ts
        (/v1/messages, primary)"]
        mcp_proxy_ts["mcp-proxy.ts"]
        agent_service_ts["agent-service.ts
        (/odata/v4/agent, Health only)"]
        auth_ts["auth.ts"]
    end

    subgraph "Core Logic"
        mcp_manager["mcp-manager.ts
        (raw /mcp/stream/http only)"]
        agent_manager["agent-manager.ts
        getSmartAgent
        buildAgentForDestination
        buildExecutorWorker
        buildEmbeddedMcpAdapter"]
        agent_config["agent-config.ts"]
        request_conn["lib/request-connection.ts
        establishRequestConnection"]
    end

    subgraph "Journal and verification (lib/)"
        fixed_planner["fixed-executor-planner.ts"]
        notice_finalizer["notice-finalizer.ts"]
        recording_mcp["recording-mcp-client.ts"]
        tool_journal["tool-journal.ts"]
        checker_verdict["checker-verdict.ts"]
        write_guardrail["write-guardrail.ts"]
    end

    subgraph "connections/"
        conn_factory["connectionFactory.ts"]
        cloud_sdk_conn["CloudSdkAbapConnection.ts"]
        dest_resolver["destinationResolver.ts"]
        conn_proxy["connectivityProxy.ts"]
        conn_index["index.ts (barrel)"]
    end

    subgraph "lib/"
        error_utils["errorUtils.ts"]
        logger_mod["logger.ts"]
        log_mask["log-mask.ts"]
        principal_ts["principal.ts"]
        request_system_ts["request-system-context.ts"]
        exposition_ts["exposition.ts"]
        semaphore_ts["semaphore.ts"]
        agent_mgr_libs["dump-buffer/dump-parser/get-dump-section,
        skills-pool/composite-skill-manager,
        sap-ai-core-embedder, llm-factory, btp-destinations,
        cloud-local-tools (lib/) + srv/rag-collections.ts
        (grouped agent-manager helpers)"]
    end

    subgraph "External Packages"
        mcp_adt_core["@mcp-abap-adt/lib
        EmbeddableMcpServer, HandlerExporter"]
        mcp_adt_conn["@mcp-abap-adt/connection"]
        mcp_adt_hv["@mcp-abap-adt/header-validator"]
        mcp_adt_iface_adt["@mcp-abap-adt/interfaces-adt-connection
        IAbapConnection, IAdtWireResponse"]
        mcp_adt_auth_providers["@mcp-abap-adt/auth-providers
        BasicAuthProvider, TokenAuthProvider"]
        mcp_adt_iface_net["@mcp-abap-adt/interfaces-network
        HEADER_* constants"]
        mcp_adt_iface_utils["@mcp-abap-adt/interfaces-utils
        ILogger"]
        mcp_adt_aicore_auth["@mcp-abap-adt/sap-aicore-auth
        serviceKeyCredential"]
        mcp_adt_logger["@mcp-abap-adt/logger"]
        mcp_adt_llm_agent["@mcp-abap-adt/llm-agent
        ISubAgent, IFinalizer, IMcpClient (contracts/types)"]
        mcp_adt_llm_agent_mcp["@mcp-abap-adt/llm-agent-mcp
        McpClientAdapter"]
        mcp_adt_llm_agent_libs["@mcp-abap-adt/llm-agent-libs
        SmartAgent, SmartAgentBuilder, DagPlanInterpreter"]
        mcp_adt_openai_embedder["@mcp-abap-adt/openai-embedder
        OpenAiEmbedder"]
        mcp_sdk["@modelcontextprotocol/sdk"]
        sap_cds["@sap/cds"]
        sap_cloud_sdk["@sap-cloud-sdk/*"]
        sap_xsenv["@sap/xsenv"]
    end

    env_setup["env-setup.ts"]

    %% server.ts dependencies
    server_ts --> env_setup
    server_ts --> mcp_manager
    server_ts --> agent_mcp_ts
    server_ts --> openai_handler_ts
    server_ts --> anthropic_handler_ts
    server_ts --> agent_manager
    server_ts --> agent_config
    server_ts --> error_utils
    server_ts --> sap_cds

    %% mcp-proxy.ts dependencies (log-mask is a static import; errorUtils is a lazy
    %% dynamic import() used only on the probe error path)
    mcp_proxy_ts --> sap_cds
    mcp_proxy_ts --> sap_cloud_sdk
    mcp_proxy_ts --> log_mask
    mcp_proxy_ts --> error_utils

    %% mcp-manager.ts dependencies (raw /mcp/stream/http path — NOT the agent's tool path)
    mcp_manager --> env_setup
    mcp_manager --> conn_factory
    mcp_manager --> conn_index
    mcp_manager --> dest_resolver
    mcp_manager --> error_utils
    mcp_manager --> exposition_ts
    mcp_manager --> log_mask
    mcp_manager --> logger_mod
    mcp_manager --> mcp_adt_core
    mcp_manager --> mcp_adt_conn
    mcp_manager --> mcp_adt_hv
    mcp_manager --> mcp_adt_iface_net
    mcp_manager --> mcp_sdk
    mcp_manager --> sap_cds

    %% primary agent handlers: request-connection + getSmartAgent, converging on agent-manager.ts
    agent_mcp_ts --> request_conn
    agent_mcp_ts --> agent_manager
    agent_mcp_ts --> conn_factory
    agent_mcp_ts --> dest_resolver
    agent_mcp_ts --> exposition_ts
    agent_mcp_ts --> principal_ts
    agent_mcp_ts --> request_system_ts
    agent_mcp_ts --> semaphore_ts
    openai_handler_ts --> request_conn
    openai_handler_ts --> agent_manager
    openai_handler_ts --> exposition_ts
    openai_handler_ts --> request_system_ts
    anthropic_handler_ts --> request_conn
    anthropic_handler_ts --> agent_manager
    anthropic_handler_ts --> request_system_ts

    %% agent-service.ts dependencies (Health probe only, same agent-manager)
    agent_service_ts --> agent_config
    agent_service_ts --> agent_manager

    %% request-connection.ts dependencies
    request_conn --> mcp_adt_conn
    request_conn --> mcp_adt_iface_adt
    request_conn --> conn_factory
    request_conn --> dest_resolver
    request_conn --> log_mask
    request_conn --> principal_ts

    %% agent-manager.ts dependencies — tools come from the EMBEDDED in-process
    %% adapter (HandlerExporter + McpClientAdapter), never from mcp-manager.ts
    agent_manager --> agent_config
    agent_manager --> mcp_adt_llm_agent
    agent_manager --> mcp_adt_llm_agent_mcp
    agent_manager --> mcp_adt_llm_agent_libs
    agent_manager --> mcp_adt_core
    agent_manager --> mcp_adt_openai_embedder
    agent_manager --> dest_resolver
    agent_manager --> logger_mod
    agent_manager --> agent_mgr_libs
    agent_mgr_libs --> mcp_adt_aicore_auth
    agent_manager --> fixed_planner
    agent_manager --> notice_finalizer
    agent_manager --> recording_mcp

    %% Journal and verification dependencies
    fixed_planner --> mcp_adt_llm_agent
    notice_finalizer --> mcp_adt_llm_agent
    recording_mcp --> mcp_adt_llm_agent
    recording_mcp --> tool_journal
    checker_verdict --> tool_journal

    %% principal.ts / request-system-context.ts dependencies
    request_system_ts --> mcp_adt_core

    %% agent-config.ts dependencies
    agent_config --> sap_cds

    %% auth.ts dependencies
    auth_ts --> sap_cds

    %% connectionFactory.ts dependencies
    conn_factory --> cloud_sdk_conn
    conn_factory --> mcp_adt_conn
    conn_factory --> mcp_adt_iface_adt
    conn_factory --> mcp_adt_auth_providers
    conn_factory --> logger_mod

    %% CloudSdkAbapConnection.ts dependencies
    cloud_sdk_conn --> env_setup
    cloud_sdk_conn --> mcp_adt_conn
    cloud_sdk_conn --> mcp_adt_iface_adt
    cloud_sdk_conn --> sap_cloud_sdk
    cloud_sdk_conn --> logger_mod
    cloud_sdk_conn --> error_utils

    %% destinationResolver.ts dependencies
    dest_resolver --> mcp_adt_conn
    dest_resolver --> sap_cloud_sdk
    dest_resolver --> sap_xsenv
    dest_resolver --> error_utils

    %% connectivityProxy.ts: header helpers only, re-exported by the barrel
    conn_index --> conn_proxy

    %% logger.ts dependencies
    logger_mod --> mcp_adt_logger
    logger_mod --> mcp_adt_iface_utils

    %% error_utils dependencies
    error_utils --> mcp_adt_conn

    style server_ts fill:#dc2626,color:#fff
    style agent_mcp_ts fill:#dc2626,color:#fff
    style openai_handler_ts fill:#dc2626,color:#fff
    style anthropic_handler_ts fill:#dc2626,color:#fff
    style mcp_manager fill:#ea580c,color:#fff
    style agent_manager fill:#ea580c,color:#fff
    style conn_factory fill:#2563eb,color:#fff
    style cloud_sdk_conn fill:#2563eb,color:#fff
    style dest_resolver fill:#2563eb,color:#fff
    style env_setup fill:#9333ea,color:#fff
```

---

## 6. Request Lifecycle — MCP Proxy Flow

This is the primary flow when an AI assistant (Cline, Claude Desktop) sends an MCP request.

#### Step 1 — Authentication

```mermaid
sequenceDiagram
    participant Client as AI Assistant
    participant AR as Approuter
    participant MW as server.ts middleware<br/>(wrappedAuth + requireMcpRole)

    Client->>AR: POST /mcp/stream/http
    AR->>MW: Forward with JWT
    MW->>MW: wrappedAuth (basic→bearer, populates cds.context.user)
    MW->>MW: requireMcpRole — 401 if anonymous,<br/>403 unless user.is(tool role)
    MW->>MW: handleStreamHTTP(req, res)
```

#### Step 2 — Create Connection + MCP Server

```mermaid
sequenceDiagram
    participant Handler as server.ts
    participant Mgr as mcp-manager.ts
    participant Dest as destinationResolver
    participant Conn as connectionFactory

    Handler->>Mgr: createMCPServerForRequest(req)
    Mgr->>Mgr: extractSapContext(req)

    alt BTP Destination
        Mgr->>Dest: resolveDestinationSapConfig(name)
        Dest-->>Mgr: sapConfig + authType
        Mgr->>Conn: createConnection(sapConfig, dest)
    else Direct connection
        Mgr->>Mgr: validateAuthHeaders
        Mgr->>Conn: createConnection(sapConfig)
    end

    Mgr->>Mgr: new EmbeddableMcpServer(connection)
    Mgr->>Mgr: new StreamableHTTPTransport
    Mgr-->>Handler: server + transport + cleanup
```

#### Step 3 — Execute MCP Request

```mermaid
sequenceDiagram
    participant Handler as server.ts
    participant Transport as HTTPTransport
    participant MCP as EmbeddableMcpServer
    participant ABAP as SAP ABAP

    Handler->>Transport: handleRequest(req, res, body)
    Transport->>MCP: JSON-RPC request
    MCP->>ABAP: ADT HTTP call
    ABAP-->>MCP: ADT response
    MCP-->>Transport: MCP response
    Transport-->>Handler: HTTP response
    Handler->>Handler: cleanup()
```

### Per-Request Architecture (Key Design)

Each HTTP request creates **three fresh objects** — no shared state between requests:

```mermaid
graph LR
    REQ[HTTP Request] --> CONN[New AbapConnection]
    REQ --> SRV[New EmbeddableMcpServer]
    REQ --> TRANS[New StreamableHTTPTransport]

    CONN --> SRV
    SRV --> TRANS

    TRANS --> RES[HTTP Response]

    style REQ fill:#dc2626,color:#fff
    style CONN fill:#2563eb,color:#fff
    style SRV fill:#2563eb,color:#fff
    style TRANS fill:#2563eb,color:#fff
    style RES fill:#16a34a,color:#fff
```

---

## 7. Request Lifecycle — Agent / LLM Flow

Each step tool search asks `ToolQueryAnalyzer` to translate and classify its query and identify ordered SAP system action subtasks with independent read/write flags. The analyzer uses one classifier-model call and the full user and assistant messages supplied as context. A missing or malformed subtask list falls back to one subtask with the translated text and step write flag. Matching queries can share valid or pending analysis when the context and quota scope also match. A confident negative suppresses SAP tool and skill retrieval results for that search, retaining permitted session state tools for a scoped worker. Short queries, uncertain results, errors and cancellation keep tools. Hard mode, delegated `execute_step` and `LLM_AGENT_TOOL_GATE=off` bypass the gate and still use the translation. Analysis waits for completion or caller cancellation. For each subtask, RAG independently retrieves reader/writer seeds (defaults 2/1), applies the existing step-kind selection, including permitted object clusters and companions, and merges the tool names in first-occurrence order. Skills are searched once on the whole translated step. The tool-rag info log records subtasks and their selected tool names. Workers keep their initial selection throughout the tool loop; FindTools provides explicit recovery with its existing whole-query ranked search. The coordinator configuration is unchanged.


> This is the flow through the **primary** agent surfaces — `/mcp/agent/stream/http` (`execute_step`), `/v1/chat/completions`, `/v1/messages`. The two `/v1/*` handlers build their per-request connection via `establishRequestConnection` (`request-connection.ts`); `/mcp/agent/stream/http` builds its own via the local `buildConnectionForDestination` in `agent-mcp.ts`. All three then call `getSmartAgent` directly, enter the per-request ALS scope through `runWithRequestConnection` (exported from `agent-manager.ts`), then the chat surfaces converge on the selected chat coordinator shown in Step 4, and `execute_step` on its executor (Step 4 explains why).

#### Step 1 — Connection + Agent Handle

```mermaid
sequenceDiagram
    participant Client as AI Assistant / App
    participant Handler as openai-handler.ts /<br/>anthropic-handler.ts /<br/>agent-mcp.ts
    participant Conn as request-connection.ts (/v1/*) /<br/>agent-mcp.ts local builder (/mcp/agent)
    participant Mgr as agent-manager.ts

    Client->>Handler: POST /v1/chat/completions |<br/>/v1/messages | /mcp/agent/stream/http
    Handler->>Conn: establishRequestConnection (/v1/*) |<br/>buildConnectionForDestination (/mcp/agent)
    Conn-->>Handler: per-request AbapConnection (from x-sap-* headers)
    Handler->>Mgr: getSmartAgent(model?, destination?)
    Mgr-->>Handler: SmartAgentHandle (per-destination, cached)
```

#### Step 2 — Run the Agent

```mermaid
sequenceDiagram
    participant Handler as Handler
    participant Mgr as agent-manager.ts
    participant Handle as SmartAgentHandle

    Handler->>Mgr: runWithRequestConnection(connection, () => handle.agent.process(messages, opts))
    Mgr->>Mgr: connectionALS.run(connection, ...) — per-request ALS scope
    Mgr->>Handle: handle.agent.process(messages, opts)
    Handle-->>Handler: response text (streamed or JSON)
```

#### Step 3 — Inside `handle.agent.process` (tool-select + embedded MCP tools)

```mermaid
sequenceDiagram
    participant Handle as SmartAgentHandle (selected chat coordinator)
    participant RAG as Tools RAG (ExpositionFilteringRag)
    participant Exec as Executor Worker (SmartAgent)
    participant Adapter as McpClientAdapter<br/>(embedded, in-process)
    participant ABAP as SAP ABAP (via connectionALS)

    Handle->>Exec: dispatch work step (adaptive plan or fixed 1-node DAG)
    Exec->>RAG: semantic tool search (per subtask top-K)
    RAG-->>Exec: candidate tool set
    Exec->>Adapter: call tool (embedded MCP client)
    Adapter->>ABAP: HandlerExporter handler → ADT HTTP call
    ABAP-->>Adapter: ADT response
    Adapter-->>Exec: McpToolResult
    Exec-->>Handle: response text for this step
```

There is **no HTTP self-call** to `/mcp/stream/http` here: `buildEmbeddedMcpAdapter()` (`agent-manager.ts`) wires the executor's tools straight to the in-process `HandlerExporter` from `@mcp-abap-adt/lib`, wrapped by `McpClientAdapter` (`transport: 'embedded'`). See §16 "Agent Tool Access: Embedded, Not Self-Loop-HTTP" for the full picture.

#### Step 4 - Chat coordinator and fixed answer forwarding

The chat channels (`/v1/chat/completions` and `/v1/messages`) select their coordinator through `LLM_AGENT_CHAT_COORDINATOR`. `buildAgentForDestination` (`srv/agent-manager.ts`) wires adaptive/fixed coordination; the chat handlers select `dialogueChat` for dialogue requests with a long session:

- **`adaptive` (default):** `withStepperCoordinator(new AdaptiveCoordinatorHandler(...))` uses `LlmAdaptiveController` on the shared main LLM. One initial controller call plans each request. Its prompt asks for small talk to be answered directly with an `answer.text` step (no worker or SAP tools), simple requests to use one executor work step followed by an answer, and complex tasks to use a spec and steps with checks, verdict branches, fixes, `revise` and `ask` where useful. These are planning instructions, not a deterministic request classifier. The hub extends the library prompt (`HUB_ADAPTIVE_CONTROLLER_SYSTEM`) so step goals, questions, notes and check goals follow the request's language; the WebUI step trail shows them. Revisions, controller-run checks and stop reports can make additional controller calls.
- **`dialogue` (opt-in):** the long-session planner described below. Requests without a long session use adaptive coordination and return `x-clh-coordinator: adaptive`.
- **`fixed`:** the previous one-step DAG path: `FixedExecutorPlanner`, `DagPlanInterpreter`, one `executor` worker and `NoticeFinalizer`. Set `LLM_AGENT_CHAT_COORDINATOR=fixed` to restore this behavior.

Adaptive planning discovers enabled profiles and dispatches the worker named by each work or check step. A verdict step passes a JSON list of cited claims in `context.note`. A planned revision after a write lets the coordinator decide from the latest `[actions]` facts.

If initial planning throws or returns invalid plan JSON, the handler falls back to one executor work step plus an answer step. An abort is propagated. The fixed DAG uses `NoticeFinalizer` to forward any answer content the interpreter did not stream.

Adaptive execution has optional run-wide limits in `LLM_AGENT_PLAN_MAX_STEPS`, `LLM_AGENT_PLAN_MAX_REVISIONS` and `LLM_AGENT_PLAN_MAX_DURATION_MS`. Each unset value leaves that limit disabled. The interpreter checks configured step and elapsed-time limits between steps and enforces the library's per-step run limits separately. Exceeding a limit produces a stop report.

Run records (`srv/lib/run-record-store.ts`) keep the latest run per authenticated user and session, including its plan, step results, verdicts and outcome; each step output is truncated to 4000 characters on save. With `LLM_AGENT_SESSION_STORE=hana-vector` or `pg-vector`, records use the dedicated `h_runs` hub store on HANA or PostgreSQL. Other session-store settings use memory bounded by `LLM_AGENT_MAX_SESSIONS`. The adaptive handler retains previous runs for bookkeeping; the hub excludes them from planning prompts in both history modes. Both identity components come from request scope; a missing authenticated user, missing session, or library session ID mismatch makes load/save a no-op. Both Anthropic processing paths pass the trusted request session ID. Provider row IDs hash the user/session tuple and loads verify owner metadata. Session deletion, plain-history timer expiry, retention forgetting and long-session expiry delete the owner-scoped run record (`session-store.ts`, `session-state.ts`, `session-lifecycle.ts`). Save timestamps provide a session-TTL backstop on load, and memory saves sweep expired records. Provider stores also scan h_runs once at startup and every minute through the session sweep, deleting expired records even when no session is accessed after restart. These guarded background passes skip overlaps, warn on failure and retry on the next tick; malformed rows are left intact with a warning.

Both streaming protocols carry step status as SSE comment lines, `: status {json}\n\n`, rather than named events. Status does not consume OpenAI's first role delta or enter the Anthropic adapter's data events. The WebUI parses these comments, updates its status text and renders a compact step trail above the assistant answer (`app/chat/webapp/index.html`). Status is not stored as answer text; non-streaming responses have no status comments.

History remains in `runWithSessionId(..., history)` for the channel scope. Only the fixed chat worker uses the `withConversationHistory` ALS proxy, because its DAG dispatch supplies task text alone. Adaptive workers use the raw agent so the controller's per-step history selection is preserved. The handle still exposes the proxied executor in both modes. The agent MCP `execute_step` path is unchanged: it runs that executor directly with explicit history arrays (`srv/agent-mcp.ts`).

The coordinator chooses when to verify and which worker performs the check. The checker verifies only cited journal entries and source records. Verification findings reach the user through the coordinator answer.

#### Dialogue coordinator, stateless plan author and background tasks

`LLM_AGENT_CHAT_COORDINATOR=dialogue` enables dialogue only for long sessions on `/v1/chat/completions` and `/v1/messages`. `dialogueFor` lazily creates one `DialogueSession` per authenticated user and long-session key. The default remains `adaptive`; `fixed` retains its one-step DAG. External coordinators can use the same plan and task board over agent MCP on a long session, without running a coordinator LLM turn.

The coordinator, plan author and workers have separate prompts and context:

- **Coordinator:** the `coordinator` record (`kind: coordinator`) supplies conversation and orchestration rules. `DialogueSession` supplies conversation, the saved plan and task outcomes. The coordinator calls `plan_create` or `plan_revise` for substantial planning, `plan_get` / `plan_update` for plan state, and `delegate_task`, `get_task`, `list_tasks`, `stop_task` for background work. It does not execute SAP steps itself.
- **Stateless plan author:** `ProfilePlanAuthor` uses `planner-create` and `planner-revise` records (`kind: planner-author`). Create takes a brief; revise takes the current plan, step states/results and the requested change. Each call returns a plan without keeping a conversation. `preparePlanAuthor` builds a hard-mode SmartAgent with the stored planner-author tool policy. The release policies allow `rag_search`, `rag_read`, `collection_records`, `collections_list`, `ReadResource` and `ListResources`. The resource readers use the hub store and do not require a SAP connection. Profile ceilings and the agents-collection exclusion apply; SAP tools, external MCP tools and knowledge writes are unavailable. Planning retrieval and session memory are supplied as author notes, together with environment facts and available worker profiles. Usage has component `planner-author`.
- **Models:** `LLM_AGENT_PLANNER_MODEL` selects the author model and defaults to `LLM_AGENT_MODEL`. The coordinator uses that same planner model unless `LLM_AGENT_COORDINATOR_MODEL` is set. Both overrides are optional; keeping the author at least as capable as the executor is a deployment rule.
Profile preparation has no timer by default with llm-agent-libs 30.28.0. Only an explicit valid `LLM_AGENT_PROFILE_TIMEOUT_MS` enables a preparation deadline.

- **Workers:** a `TaskBoard` delegates to the destination's profiled workers, including `executor` and read-only `checker`, retaining context enrichment and the SAP tool loop. Each task receives selected history rather than sharing visible dialogue history. Task outcomes schedule further coordinator turns without a new chat request.

The internal coordinator tool list is the agent MCP tool list minus `session_open` and `session_close`, plus turn-only library planner tools (`deliver`, `new_request`, and the existing `search_knowledge`). It retains every library planner tool and adds synchronous `execute_step` and `list_destinations`. `session_open` and `session_close` are connection-level tools for external clients only: the internal coordinator already runs inside its session and must not open or close sessions.

External agents use the 25-tool agent MCP surface: thirteen canonical RAG tools, `list_destinations`, `session_open`, `session_close`, `execute_step`, and the eight orchestration tools above. `session_open` supplies a long-session key; orchestration opens a headless dialogue on that session, sharing the store, plan, tasks and limits with WebUI and protocol clients. `plan_create` / `plan_revise` also work without a session and then return a plan without saving it; stateless revision requires an explicit structured plan. Plan-state and asynchronous task tools require an owned live session (`SESSION_REQUIRED` without one, `SESSION_NOT_FOUND` for a foreign key). `DialogueSession.callTool()` refuses orchestration calls while a dialogue turn runs on the same key. `execute_step` waits for a worker result and accepts optional `worker` (default `executor`), with other profiles subject to caller grants. See the [agent MCP API reference](API_REFERENCE.md#long-sessions) for schemas and session routing.

Background work has a per-session `SessionConnectionFactory` and `SessionConnectionPool` (`srv/lib/session-connection-pool.ts`). Each dialogue chat request refreshes an allow-listed snapshot of connection headers, destination, system context and exposition permissions. SAP credentials stay in the factory's private memory; the factory redacts JSON/inspection output, and the snapshot is not passed into planner context or dialogue persistence. The pool lends a separate ABAP connection to each active task, reuses healthy idle connections, waits FIFO at capacity and closes connections released as unhealthy.

`LLM_AGENT_DIALOGUE_EXECUTORS` limits concurrent tasks and pooled connections per session (default **3**); `LLM_AGENT_DIALOGUE_EXECUTOR_POOL` optionally caps background dialogue tasks across the hub (unset by default); `LLM_AGENT_DIALOGUE_MAX_TASKS` caps task records per session (default **50**). Both executor and checker tasks count toward these limits. Background tasks use `admitBackground(userId, key)` for retention, call registration, draining and shutdown cancellation without entering the Door. Only the dialogue semaphore and per-session task limits constrain background capacity; chat requests retain `admitPipeline` and MCP admission is unchanged.

Synchronous internal `execute_step` acquires the same hub-wide executor slot and uses the shared `wrapRun` connection/admission path, binding the session lease, system context, dump scope and exposition. It releases admission and the lease on completion or failure and counts against the session connection limit (three by default).

For each task, TaskBoard acquires the hub-wide slot, then `wrapRun` acquires a connection lease and pipeline admission. The worker adapter rebuilds the async-local storage (ALS) stack with `runWithRequestSystem`, `runWithSessionId` (key, task history, user) and `runWithRequestConnection` (connection, dump scope, exposition). Worker tool results feed the current plan journal, including results from background tasks. Cleanup drains and releases admission, releases the lease according to the outcome and drops trace records; TaskBoard releases the hub-wide slot.

#### Dialogue state and lifecycle

`srv/lib/dialogue-store.ts` binds state to the authenticated user and session key. The hub row payload is `{ state, outbox, ackMode }` (the acknowledgement mode is optional for legacy rows): library state contains the planner conversation, plan and tasks; the hub outbox retains user-turn replies and planner event messages keyed by stable IDs, with optional `confirmed` flags. Unconfirmed messages are never dropped; at most 200 confirmed messages are retained. Legacy rows without an outbox are accepted and library pending is drained into the outbox. With `LLM_AGENT_SESSION_STORE=hana-vector` or `pg-vector`, the dedicated `h_dialogue` hub store uses a hash of the user/key tuple and verifies owner metadata; records use raw writes with a zero vector and are never embedded. Ordinary collection restore/expiry loops skip this store. Other session-store choices use memory bounded by `LLM_AGENT_MAX_SESSIONS`, which does not survive restart. Both backends validate state, reject malformed or oversized saves and apply the session TTL to save timestamps; persistent expiry scans run at startup and through session cleanup. The persistence schema uses the configured task limit, plus caps of 200 conversation messages and 2 MB.

Explicit close and TTL expiry stop the dialogue, suppress further event turns, close pooled connections, forget credentials and delete dialogue state. Shutdown stops the dialogue and closes connections but keeps the last saved state for revival. Restoration is lazy when the session is next used: saved queued/running tasks become `interrupted` and are not restarted automatically. The next planner turn receives a restart note and instructions to explain interrupted work and propose a read-only check. A restored factory starts empty: a task attempting to connect before a new dialogue chat request supplies credentials fails with `no SAP credentials yet; they arrive with the user's next message`. An event subscription alone does not refresh those credentials.

#### Delivery and WebUI

Chat delivers pending outbox messages before the new reply, regardless of event subscribers, with blank-line separators and no `**Planner:**` prefix. Empty or `NO_MESSAGE` replies create no message ID or empty paragraph. A streaming request whose turn leaves a plan then follows the outbox on the same response after releasing session and pipeline admission. Follow sends pending messages not already carried by that response in outbox order. It checks stops at start and on settled turns, after outbox writes: done, waiting for the user, or idle can stop only with no active turn or queued input, and after pending messages have been sent. Idle additionally requires an active plan with no running tasks or ready steps. Ordinary replies without a plan do not follow.

Follow has no duration deadline. The response ends when the dialogue settles, the client disconnects, or a new request takes over delivery in the same session. On supersession, the previous stream emits `A new message arrived; the work continues in its response.` The background task continues after disconnect or supersession.

Transient `planner` SSE events report tools selected/available and executed tool calls for the current user turn, without persistence or replay.

Planner wait mode emits live `wait` SSE events with active task elapsed time and optional tool counts, without LLM calls, persistence or replay. `LLM_AGENT_DIALOGUE_WAIT_TICK_MS` defaults to 30000 ms and `LLM_AGENT_DIALOGUE_LONG_TASK_MS` to 300000 ms in the library. Both accept non-negative safe integers, with 0 disabling the corresponding timer; unset or blank uses the library default and invalid values reject startup. Long-running tasks wake the planner; a repeated status poll cooperatively ends its turn through `stopSignal`.

Streaming messages share one OpenAI completion or Anthropic text block. SSE comments `: message-id <id>` and `: message-end <id>` surround each message's deltas; one `: turn-end` follows the request's own planner reply and precedes follow. Notes outside ID pairs belong to no message. For streaming requests in the dialogue coordinator (a long session with a resolved destination), both handlers open the stream during queue waits or after synchronous refusals, before agent initialization, write `: keep-alive` immediately and every 10 seconds, and touch the session. This keeps the response active from arrival through silent waits. Pre-stream refusals retain HTTP statuses; errors after opening use stream error framing with no success terminal. Success has one terminal sequence: OpenAI stop, optional reported usage, then `[DONE]`; Anthropic `content_block_stop`, `message_delta` with `end_turn`, then `message_stop`. Dialogue currently reports no usage. OpenAI records accumulated turn and follow content in history; Anthropic remains client-managed.

Delivery is at least once. Only successfully completed, connected responses count as ended deliveries. A later chat arrival without `x-clh-ack` confirms the contiguous pending prefix carried by ended deliveries. Either `x-clh-ack: none` or `x-clh-ack: <id>` enters persisted explicit acknowledgement mode: future headerless arrivals no longer confirm anything. `none` confirms nothing; an ID confirms only through that ID and stops at the first uncarried pending message. An unknown ID confirms nothing. Failed or cut responses leave their messages pending. Delivery records are memory-only (bounded to 20); after restart, persistent unconfirmed messages are sent again. Non-streaming responses concatenate pending messages and the reply, set `x-clh-last-message` to the last included ID when present, and do not follow.

### Dialogue worker visibility

A worker-local async scope observes RecordingMcpClient, embedded agent-manager MCP dispatch, and reliableLlm call starts. One shared throttle per task forwards content-free actions to clients and the optional TaskBoard `noteActivity(taskId, action)` capability. The small worker-activity adapter feature-detects the library board method so older releases still compile and run; installing the PR #409 release enables the library activity clock without changing the hub. TaskBoard remains owned by DialogueSession.

Session observers receive activity and source-labelled turn events. Chat streams forward these as comments during planner execution and background follow. The WebUI renders foreign requests as user bubbles and shows each active task's current action and idle minutes, refreshed every 15 seconds. A five-minute authenticated ping keeps the approuter session alive while work is visible or a chat stream is open.

`GET /v1/session/events` opens an event stream for the authenticated long session. Dialogue observers receive the current `tasks` snapshot and plan, then retained complete messages, including confirmed messages. Messages carry `id: <messageId>` and `event: message`. Live plans and tasks use `plan` and `task` events. `Last-Event-ID` replays retained messages after that ID, or all retained messages if the cursor is absent or unrecognized. Multiple tabs can observe messages without affecting chat delivery. An opted-in user MCP executor can subscribe in any coordinator mode. Outside dialogue mode, an observer without executor parameters receives 409. The deprecated `POST /v1/session/events/ack` retains ownership and mode checks and returns 204 without changing state.

Every 15 seconds the events channel writes `: heartbeat` and touches the long session. Lifecycle touches refresh the dialogue row's savedAt at most once per 60 seconds. Running dialogue work also holds the session against inactivity expiry; releasing the hold touches the session so its TTL starts from that activity. Closing a browser tab disconnects its subscription; explicit session close or expiry ends work.

The WebUI subscribes using streaming `fetch` with session headers and reconnects with backoff (409 stops subscription). Chat and SSE share message views keyed by session and ID: a complete SSE message or segment closed by `: message-end` replaces a partial rendering, while a partial version cannot replace a complete one. A cut segment remains partial until a complete version arrives. Each stream segment has its own AGENT block; response notes have separate system lines. Chat sends `x-clh-ack: none` initially and after page reload, then the last completely received message ID remembered per session in memory; it makes no SSE ack calls. Each send owns its input lock and response state. `: turn-end` (or stream end) releases that send's lock once, allowing another message while follow remains open; an older response ending cannot unlock a newer turn. Task snapshots replace the task list; clearing history or exiting unsubscribes, and clearing history clears the views and task list (`app/chat/webapp/index.html`).

---

## 8. Authentication & Authorization Flow

```mermaid
graph TB
    subgraph XSUAA["XSUAA Security Model"]
        S1["MCP_Reader scope"]
        S3["MCP_Developer scope"]
        S4["MCP_Admin scope"]
        RT1["MCP_Reader Role Template"] --> S1
        RT3["MCP_Developer Role Template"] --> S1
        RT3 --> S3
        RT4["MCP_Admin Role Template"] --> S4
        RC1["MCP Reader Access"] --> RT1
        RC3["MCP Developer Access"] --> RT3
        RC4["MCP Admin Access"] --> RT4
    end

    subgraph AUTH_FLOW["Runtime Auth Flow (/mcp, /v1)"]
        REQ["Incoming Request
        + JWT / Basic Auth"]
        WA["wrappedAuth
        basic→bearer, populates
        cds.context.user"]
        RMR["requireMcpRole
        user.is() role check"]

        REQ --> WA
        WA -->|user.is('anonymous')| REJECT401["401 Unauthorized"]
        WA -->|authenticated| RMR
        RMR -->|no tool role| REJECT403["403 Forbidden"]
        RMR -->|user.is(tool role)| HANDLER["MCP / Agent / v1 Handler"]
    end

    style RC1 fill:#f59e0b,color:#000
    style RC3 fill:#f59e0b,color:#000
    style RC4 fill:#f59e0b,color:#000
    style RMR fill:#16a34a,color:#fff
```

> The role check runs **before** the handler, inside the Express middleware chain (`requireMcpRole`, `user.is(...)`), not as a post-handler step. The `AuthService` OData handlers (`CheckAuth`/`CheckRoles`, `auth.ts`) are a separate introspection endpoint (`/odata/v4/auth/`), not part of this path.

> **Where the caller's roles reach the rest of the request.** `requireMcpRole` only
> admits or refuses. What the caller may see and run is carried by their
> *exposition* — the tool groups their roles grant — and it travels two ways:
> in the agent's request options, and in the request-scoped store
> (`connectionALS`). The RAG reads the options first and the store second; the
> execution check (`assertToolAllowed`) reads the store. Two sources rather than
> one because the options do not always survive: the pipeline selects tools twice
> per request and the second run rebuilds its own options. Losing the exposition
> there means the search silently falls back to Reader level and queries only the
> reader collection — the tool a Developer needs is never offered, and nothing
> reports an error. With neither source, Reader level stands: fail-closed.

### Auth Modes

| Environment | Auth Kind | Details |
|------------|-----------|---------|
| **Development** (`cds watch`) | Mocked | Tiered mock users (`package.json`): `alice` (`MCP_Admin`+`MCP_Developer`+`MCP_Reader`), `bob` (`MCP_Developer`+`MCP_Reader`), `carol` (`MCP_Reader`), `dave` (`MCP_Reader` only) |
| **Production** (BTP) | XSUAA JWT | Token validated by CAP middleware; roles from JWT claims — one of `MCP_Reader` / `MCP_Developer` for tools; independent `MCP_Admin` for administration, enforced by `requireMcpRole` |

---

## 9. Connection Strategy

```mermaid
graph TB
    REQ[HTTP Request Headers]

    REQ -->|"Has X-SAP-Destination?"| CHECK{Destination<br/>header?}

    CHECK -->|Yes| DEST_PATH["Destination Path"]
    CHECK -->|No| DIRECT_PATH["Direct Path"]

    subgraph "Destination Path (BTP)"
        DEST_PATH --> DR[destinationResolver.ts<br/>getDestination via Cloud SDK]
        DR --> AUTH_CHECK{Auth Type?}

        AUTH_CHECK -->|BasicAuthentication| CLOUD_SDK1[CloudSdkAbapConnection<br/>executeHttpRequest]
        AUTH_CHECK -->|OAuth2ClientCredentials| CLOUD_SDK2[CloudSdkAbapConnection<br/>Auto token management]
        AUTH_CHECK -->|OAuth2SAMLBearerAssertion| CLOUD_SDK3[CloudSdkAbapConnection<br/>Principal Propagation]

        DR --> PROXY_CHECK{ProxyType?}
        PROXY_CHECK -->|OnPremise| ONPREM[Cloud Connector<br/>Connectivity Service]
        PROXY_CHECK -->|Internet| INTERNET[Direct HTTPS]
    end

    subgraph "Direct Path"
        DIRECT_PATH --> HV[header-validator<br/>validateAuthHeaders]
        HV --> DIRECT_KIND{x-sap-system-type?<br/>default onprem}

        DIRECT_KIND -->|onprem / legacy| BASIC_CONN[AdtOnPremConnector<br/>OnPremHttpTransport]
        DIRECT_KIND -->|cloud| JWT_CONN[AdtCloudConnector<br/>CloudHttpTransport]
        BASIC_CONN --> CRED{Auth?}
        JWT_CONN --> CRED
        CRED -->|Basic| BASIC_CRED[BasicAuthProvider]
        CRED -->|JWT| JWT_CRED[TokenAuthProvider.fixed]
        CRED -->|other| NO_CONN[throws<br/>use a BTP destination]
    end

    style DEST_PATH fill:#2563eb,color:#fff
    style DIRECT_PATH fill:#16a34a,color:#fff
    style CLOUD_SDK1 fill:#1e40af,color:#fff
    style CLOUD_SDK2 fill:#1e40af,color:#fff
    style CLOUD_SDK3 fill:#1e40af,color:#fff
    style BASIC_CONN fill:#15803d,color:#fff
    style JWT_CONN fill:#15803d,color:#fff
```

### Connection Classes

```mermaid
classDiagram
    class AbapConnection {
        <<interface>>
        +getConfig() SapConfig
        +getSessionId() string
        +setSessionType(type)
        +connect()
        +reset()
        +getBaseUrl() string
        +getAuthHeaders() Record
        +makeAdtRequest(options) IAdtWireResponse
    }

    class CloudSdkAbapConnection {
        -csrfToken: string
        -cookies: string
        -destinationName: string
        +makeAdtRequest(options)
        -ensureFreshCsrfToken(url)
        -fetchCsrfToken(url)
    }

    class AdtOnPremConnector {
        <<from @mcp-abap-adt/connection>>
        +credential: BasicAuthProvider | TokenAuthProvider
        -transport: OnPremHttpTransport
        +endSession() waits for LOCK..UNLOCK, then disconnect()
    }

    class AdtCloudConnector {
        <<from @mcp-abap-adt/connection>>
        +credential: BasicAuthProvider | TokenAuthProvider
        -transport: CloudHttpTransport
        +endSession() waits for LOCK..UNLOCK, then disconnect()
    }

    AbapConnection <|.. CloudSdkAbapConnection
    AbapConnection <|.. AdtOnPremConnector
    AbapConnection <|.. AdtCloudConnector

    class connectionFactory {
        +createConnection(options) AbapConnection
        +isCloudSdkConnection(conn) boolean
        +getConnectionTypeName(conn) string
    }

    connectionFactory --> CloudSdkAbapConnection : destinationName present
    connectionFactory --> AdtOnPremConnector : direct URL + Basic
    connectionFactory --> AdtCloudConnector : direct URL + JWT
```

---

## 10. SAP BTP Deployment Architecture

```mermaid
graph TB
    subgraph "SAP BTP Space"
        subgraph "Applications"
            APPROUTER["cloud-llm-hub<br/>(Approuter)<br/>━━━━━━━━━<br/>Type: approuter.nodejs<br/>Memory: 512M"]
            SRV_APP["cloud-llm-hub-srv<br/>(CAP Server)<br/>━━━━━━━━━<br/>Type: nodejs<br/>Instances: 1<br/>Memory: 2048M"]
        end

        subgraph "Services (Resources)"
            XSUAA["cloud-llm-hub-auth<br/>━━━━━━━━━<br/>Service: xsuaa<br/>Plan: application"]
            DEST["cloud-llm-hub-destination<br/>━━━━━━━━━<br/>Service: destination<br/>Plan: lite"]
            CONN["cloud-llm-hub-connectivity<br/>━━━━━━━━━<br/>Service: connectivity<br/>Plan: lite"]
            AICORE_SVC["cloud-llm-hub-ai-core<br/>━━━━━━━━━<br/>Service: aicore<br/>Plan: extended<br/>active: false by default"]
        end

        APPROUTER -->|"srv-api<br/>destination"| SRV_APP
        SRV_APP --> XSUAA
        SRV_APP --> DEST
        SRV_APP --> CONN
        SRV_APP --> AICORE_SVC
        APPROUTER --> XSUAA
    end

    subgraph "External"
        SCC["SAP Cloud Connector"]
        ABAP_SYS["SAP ABAP<br/>On-Premise"]
        AI_CORE["SAP AI Core<br/>LLM Inference<br/>(Scenario A)"]
        EXT_LLM["External LLM API<br/>OpenAI-compatible / Anthropic / DeepSeek<br/>(Scenario B)"]
    end

    CONN -.->|"ConnectorID"| SCC
    SCC -.-> ABAP_SYS
    DEST -->|"Destination config"| ABAP_SYS
    AICORE_SVC -.->|"Scenario A only"| AI_CORE
    SRV_APP -.->|"LLM_AGENT_BASE_URL + API key<br/>(cf set-env)"| EXT_LLM

    style APPROUTER fill:#f59e0b,color:#000
    style SRV_APP fill:#2563eb,color:#fff
    style XSUAA fill:#7c3aed,color:#fff
    style DEST fill:#7c3aed,color:#fff
    style CONN fill:#7c3aed,color:#fff
    style AICORE_SVC fill:#7c3aed,color:#fff
    style EXT_LLM fill:#6b7280,color:#fff
```

### MTA Build & Deploy

```
npm run build:mta    →  mbt build → gen/mta_archives/cloud-llm-hub.mtar
npm run deploy       →  cf deploy gen/mta_archives/cloud-llm-hub.mtar
```

The `mta.yaml` build runs, in `before-all`:
1. remove `node_modules`, then `npm ci` — a clean install
2. `npx cds build --production` — compile CDS models to `gen/srv`
3. copy `app/chat/webapp` into `gen/srv`

and then, in the srv module's own build step:

4. `npm ci --omit=dev --omit=optional` — reinstall in `gen/srv` without dev or optional dependencies
5. cleanup of files not needed at runtime

---

## 11. CDS Service Model

```mermaid
graph LR
    subgraph "McpProxyService (@path: mcp-proxy, mounted /odata/v4/mcp-proxy/)"
        MH["Health() → HealthStatus"]
        MPD["ProbeDestination(dest) → DestinationProbeResult"]
        MLD["ListDestinations() → DestinationStatus[]"]
        MDD["DiagnoseDestinations() → DestinationDiagnostic[]"]
        MPA["ProbeActiveDestination() → DestinationDiagnostic"]
        MIT["InvokeTool(request) → ProxyResult  ⚠️ DEPRECATED"]
    end

    subgraph "AgentService (@path: agent, mounted /odata/v4/agent/) — starts no pipeline"
        AGH["GetHistory() → ChatMessage[]"]
        ACH["ClearHistory() → {success, message}"]
        AAH["Health() → AgentHealthStatus"]
    end

    subgraph "AuthService (@path: auth, mounted /odata/v4/auth/)"
        ACA["CheckAuth() → AuthInfo"]
        ACR["CheckRoles(required) → RoleCheckResult"]
    end

    style MH fill:#2563eb,color:#fff
    style MPD fill:#2563eb,color:#fff
    style AAH fill:#16a34a,color:#fff
    style ACA fill:#dc2626,color:#fff
```

**Note:** the primary agent/LLM surfaces (`/mcp/agent/stream/http` `execute_step`, `/v1/chat/completions`, `/v1/messages`) are plain Express routes, not CDS services — they are not in this diagram. See §1 and §7.

**Note:** The Stream-HTTP MCP endpoint (`POST /mcp/stream/http`) is **not** a CDS function — it is a custom Express route registered in `server.ts` during `cds.on('bootstrap')`.

---

## 12. Configuration & Environment

```mermaid
graph TB
    subgraph "Configuration Sources"
        ENV["Environment Variables<br/>(mta.yaml / CF CLI)"]
        VCAP["VCAP_SERVICES<br/>(Service Bindings)"]
        DEF_ENV["default-env.json<br/>(Local dev only)"]
        DOT_ENV[".env file<br/>(Local dev only)"]
        HEADERS["HTTP Request Headers<br/>(Per-request SAP config)"]
    end

    subgraph "Configuration Consumers"
        AC2["agent-config.ts"]
        ES["env-setup.ts"]
        DR2["destinationResolver.ts"]
        MM2["mcp-manager.ts<br/>(raw /mcp/stream/http path)"]
        RC["request-connection.ts<br/>establishRequestConnection<br/>(/v1/chat/completions, /v1/messages)"]
        AM["agent-mcp.ts<br/>buildConnectionForDestination<br/>(/mcp/agent/stream/http)"]
    end

    ENV -->|LLM_AGENT_*| AC2
    VCAP -->|aicore binding — Scenario A| AC2
    ENV -->|LLM_AGENT_API_KEY, LLM_AGENT_BASE_URL<br/>via cf set-env — Scenario B| AC2
    VCAP -->|destination credentials| DR2
    DEF_ENV -->|VCAP_SERVICES mock| DR2
    DOT_ENV -->|LLM keys| ES
    HEADERS -->|X-SAP-Destination<br/>X-SAP-URL, Authorization,<br/>x-sap-login, x-sap-password,<br/>x-sap-client, x-sap-system-type,<br/>x-sap-responsible, x-sap-master-system| MM2
    HEADERS -->|x-sap-destination, Authorization,<br/>x-sap-login, x-sap-password,<br/>x-sap-client, x-sap-system-type,<br/>x-sap-responsible, x-sap-master-system| RC
    HEADERS -->|x-sap-destination, x-sap-login,<br/>x-sap-password, x-sap-client,<br/>x-sap-system-type, x-sap-responsible,<br/>x-sap-master-system, Authorization| AM
    RC -->|resolveDestinationSapConfig| DR2
    MM2 -->|resolveDestinationSapConfig| DR2
    AM -->|resolveDestinationSapConfig| DR2

    style HEADERS fill:#dc2626,color:#fff
    style RC fill:#dc2626,color:#fff
    style AM fill:#dc2626,color:#fff
    style ENV fill:#f59e0b,color:#000
    style VCAP fill:#f59e0b,color:#000
```

### Key Environment Variables

| Variable | Used By | Purpose |
|----------|---------|---------|
| `LLM_AGENT_MODEL` | `agent-config.ts` | LLM model name (e.g., `gpt-4o-mini`, `claude-3-5-sonnet`) |
| `LLM_AGENT_TEMPERATURE` | `agent-config.ts` | Unset uses the provider/model default; set a number to override; `off` explicitly omits the parameter. |
| `LLM_AGENT_CLIENT_HISTORY` | `lib/client-history.ts`, `agent-manager.ts` | `off` (default): current client turn, including tool messages; earlier complete turns come from session history RAG. `on`: all client messages, subject to `LLM_AGENT_HISTORY_RECENCY_WINDOW`, without history RAG retrieval. Both modes record completed turns. Invalid values fail startup. History retrieval uses `LLM_AGENT_RAG_QUERY_K` (code 5, base deployment 15), without record truncation. |
| `LLM_AGENT_PROMPT_CACHING` | `lib/deploy-role-config.ts`, `lib/llm-factory.ts` | `on` (default) or `off`; also accepts `true`/`false`. Passed to every LLM provider as an on/off switch; invalid values fail startup. |
| `LLM_AGENT_COORDINATOR_PROMPT_CACHING`, `LLM_AGENT_PLANNER_PROMPT_CACHING`, `LLM_AGENT_EXECUTOR_PROMPT_CACHING`, `LLM_AGENT_CHECKER_PROMPT_CACHING`, `LLM_AGENT_CLASSIFIER_PROMPT_CACHING` | `lib/deploy-role-config.ts`, `agent-manager.ts` | Override global per role; empty inherits. The classifier setting covers helper clients and query translation. Resolved caching participates in shared/session client identity independently of model choice. |
| `LLM_AGENT_MAX_TOKENS` | `agent-config.ts` | Optional output token limit. Unset uses the provider/model default. |
| `LLM_AGENT_MCP_DESTINATION` | `agent-config.ts`, `agent-manager.ts` | BTP Destination with two roles: (1) a "warm this first" startup hint (NOT privileged; does not block startup), and (2) the **implicit default destination** `getSmartAgent()` uses when a request passes no destination (`requestedDestination \|\| config.mcp.destination`, `agent-manager.ts`). Unset → LLM-only mode at startup |
| `LLM_AGENT_DESTINATION_INIT_WAIT_MS` | `agent-manager.ts` | Legacy parser only; destination preparation now waits for completion without a hub deadline. |
| `LLM_AGENT_MCP_ENDPOINT` | `agent-config.ts` | **Inert.** Read into `config.mcp.endpoint` and logged at startup, but no runtime path consumes it — the agent calls embedded handlers, not an MCP URL. Setting it changes nothing |
| `LLM_AGENT_RESOURCE_GROUP` | `agent-config.ts`, `agent-manager.ts` | AI Core resource group; read into `llm.resourceGroup` (`agent-config.ts`) and passed to `makeHubLlm`, the embedder, and the tool-RAG store / embedding-bundle fingerprint (`agent-manager.ts`). Default: `default` |
| `LLM_AGENT_PROVIDER` | `agent-config.ts` | LLM provider (`sap-ai-sdk` \| `openai` \| `anthropic` \| `deepseek`, default: `sap-ai-sdk`) |
| `LLM_AGENT_API_KEY` | `agent-config.ts` | API key for non-SAP LLM providers (OpenAI, Anthropic, DeepSeek) |
| `LLM_AGENT_BASE_URL` | `agent-config.ts` | Base URL for LLM provider API (required for OpenAI-compatible endpoints) |
| `LLM_AGENT_HISTORY_RECENCY_WINDOW` | `agent-config.ts` | With client history on, maximum recent client messages to LLM; ignored with client history off |
| `LLM_AGENT_MODE` | `agent-config.ts` | SmartAgent mode (`smart` \| `pass` \| `hard`, default: `smart`) |
| `LLM_AGENT_MAX_ITERATIONS` | `agent-config.ts` | Max tool-loop iterations (default: unlimited; a positive integer enables the limit, `off` disables it) |
| `LLM_AGENT_RAG_TYPE` | `agent-config.ts`, `agent-manager.ts` | Selects the tool-intent RAG mode. `in-memory` (the default) is keyword-only and builds **no** embedder (`agent-manager.ts`: `if (ragType === 'in-memory') return null`). **Any other value** — every deployment template sets `vector` — takes the vector path, with the embedder chosen by `LLM_AGENT_PROVIDER`. There is no separate Ollama backend, despite the `RagType` union in `agent-config.ts` still naming `ollama` |
| `LLM_AGENT_RAG_QUERY_K` | `agent-config.ts` | Complete history turns per retrieval and legacy budget for other RAG stores; tool search uses separate reader/writer budgets |
| `LLM_AGENT_TOOLS_K_READER` | `agent-config.ts` | Reader seeds for whole-query fallback and FindTools, default `5`; positive integer |
| `LLM_AGENT_TOOLS_K_WRITER` | `agent-config.ts` | Writer seeds for whole-query fallback and FindTools, default `2`; positive integer. Write roles expand found object clusters within their allowed tools |
| `LLM_AGENT_SUBTASK_K_READER` | `agent-config.ts` | Reader seeds per analyzed subtask, default `2`; positive integer |
| `LLM_AGENT_SUBTASK_K_WRITER` | `agent-config.ts` | Writer seeds per analyzed subtask, default `1`; positive integer |
| `LLM_AGENT_TOOLS_SELECTION` | `step-kind` | `per-collection`: reader top-k plus writer clusters; `step-kind`: RO reader top-k, RW writer clusters, UNKNOWN union, applied per subtask when available. Invalid values refuse startup. |
| `LLM_AGENT_CLASSIFIER_MODEL` | `agent-config.ts` (`llm.classifierModel`) | Model for helper calls (classification, query translation); falls back to `LLM_AGENT_MODEL` |
| `LLM_AGENT_SKILL_RAG_K` | `agent-config.ts` (`agent.skillRagK`) | Most `skill:*` entries one tool-RAG query surfaces (default `3`; `0` disables skills). Skills and tools compete for one top-K |
| `LLM_AGENT_ALLOW_LLM_ONLY_FALLBACK` | `agent-config.ts` (`agent.allowLlmOnlyFallback`) | `true`: a request naming no destination may fall back to the LLM-only agent when the default destination is not ready |
| `DESTINATION_MAPPING` | `agent-config.ts` (`mcp.systemDestinations`) | Comma-separated `system=destination` map (e.g. `DEV.100=S4HANA_DEV,QAS.600=S4HANA_QAS`); parsed at startup, resolves a SAP system code to a BTP destination name via `resolveSystemDestination()` (backs `GET /v1/destinations/resolve`) |
| `VCAP_SERVICES` | `agent-config.ts`, `destinationResolver.ts` | Service bindings (AI Core, Destination, Connectivity) |
| `MCP_SKIP_AUTO_START` | `env-setup.ts` | Prevents mcp-abap-adt auto-start |
| `MCP_SKIP_ENV_LOAD` | `env-setup.ts` | Prevents mcp-abap-adt .env loading |
| `LLM_AGENT_SAP_RELEVANCE_SCORE` | deprecated | Ignored, including invalid values; automatic suspicion-based review was removed. |

Tool selection uses explicit read-only effects, independently of exposition permissions and retrieval backend. Defaults: `step-kind`, reader k=2 and writer k=1 per analyzed subtask; whole-query retrieval retains reader k=5 and writer k=2. Only writer seeds expand object clusters; cluster members retain permission filtering. Without write rights both strategies return readers only. The analyzer returns strict `writes` for the step and for each subtask in one call; invalid step analysis means UNKNOWN, while missing or invalid subtasks fall back to the translated step. `per-collection` ignores the write flag; `step-kind` uses it and adds no independent reader seeds to RW.

Baseline oracle evaluation on 91 cases (29 RO, 62 RW), with reader k=2 / writer k=1 and bge-m3 precomputed document vectors:

| Retrieval | Strategy | RO hits | RW hits | Total | RO avg/max tools | RW avg/max tools |
| --- | --- | --- | --- | --- | --- | --- |
| vector / bge-m3 | per-collection | 29/29 | 58/62 | 87/91 | 10.34 / 22 | 8.74 / 22 |
| vector / bge-m3 | step-kind | 27/29 | 58/62 | 85/91 | 2.00 / 2 | 8.37 / 21 |
| keyword only | per-collection | 28/29 | 50/62 | 78/91 | 11.66 / 22 | 9.73 / 21 |
| keyword only | step-kind | 27/29 | 50/62 | 77/91 | 2.00 / 2 | 9.08 / 21 |

The retained whole-query defaults are `step-kind` with reader k=5 and writer k=2, chosen from the 91-case bge-m3 vector evaluation: RO 29/29 with 5 tools; RW 61/62 with an average of 11.89 tools (90/91 total). Writer k=1 gives only 58/62 RW hits. The table above records the earlier reader k=2 / writer k=1 baseline. These are oracle step-kind measurements: the harness uses expected tool effects, without an LLM classification call.

Run `npm run eval:tools -- --bundle srv/tool-embeddings.879dc890b222.json --store vector --embedder ollama` or `npm run eval:tools -- --store in-memory --embedder none` (`--keyword` alias). The harness retains its oracle whole-query defaults of `--k-reader 5 --k-writer 2`; pass `--k-reader 2 --k-writer 1` to reproduce the baseline. It does not decompose steps into subtasks. It uses hub factories and real selection code, prints both strategies and misses, and supports `--store in-memory|vector|qdrant`, `--url` for Qdrant, `--embedder none|ollama|openai|sap-ai-core`, `--model` and `--embedder-url`. `--bundle` defaults to the committed bundle and supplies vectors only on fingerprint match; otherwise the selected embedder vectorizes documents. It never rewrites bundles.

### Key HTTP Headers (Per-Request)

| Header | Purpose |
|--------|---------|
| `Authorization` | Bearer JWT or Basic auth for XSUAA |
| `X-SAP-Destination` | BTP Destination name → triggers CloudSdkAbapConnection |
| `X-SAP-URL` | Direct SAP system URL (no destination) |
| `X-SAP-Client` | SAP client number; overrides the destination's `sap-client` |
| `X-SAP-Login` / `X-SAP-Password` | Override destination auth with Basic; the uppercased login is the responsible fallback when systeminformation is unavailable |
| `X-SAP-Responsible` | Stated responsible person; overrides lookup and login |
| `X-SAP-Master-System` | Master system of created objects |
| `X-SAP-System-Type` | `onprem` \| `cloud` \| `legacy`; overrides the destination's `SAP_SYSTEM_TYPE`; default `onprem`; unknown → 400 |
| `X-SAP-Connectivity-Mode` | `onprem` to route through Cloud Connector |
| `X-SAP-Connectivity-Location-ID` | Cloud Connector location ID |
| `X-Rag-Collections` | Comma-separated RAG collection names to include in agent context |

---

## 13. External Dependencies

```mermaid
graph TB
    subgraph "@mcp-abap-adt ecosystem"
        CORE["@mcp-abap-adt/lib<br/>EmbeddableMcpServer (raw MCP),<br/>HandlerExporter (agent in-process)"]
        CONN_PKG["@mcp-abap-adt/connection<br/>AbapConnection, SapConfig,<br/>AdtOnPremConnector, AdtCloudConnector"]
        HV_PKG["@mcp-abap-adt/header-validator<br/>validateAuthHeaders"]
        IFACE_ADT["@mcp-abap-adt/interfaces-adt-connection<br/>IAbapConnection, IAdtWireResponse"]
        AUTH_PROVIDERS["@mcp-abap-adt/auth-providers<br/>BasicAuthProvider, TokenAuthProvider"]
        IFACE_NET["@mcp-abap-adt/interfaces-network<br/>HEADER_* constants"]
        IFACE_UTILS["@mcp-abap-adt/interfaces-utils<br/>ILogger"]
        AICORE_AUTH["@mcp-abap-adt/sap-aicore-auth<br/>serviceKeyCredential"]
        LOG_PKG["@mcp-abap-adt/logger<br/>defaultLogger"]
        LLM_PKG["@mcp-abap-adt/llm-agent<br/>ISubAgent, IFinalizer,<br/>IMcpClient (contracts/types)"]
        LLM_MCP_PKG["@mcp-abap-adt/llm-agent-mcp<br/>McpClientAdapter"]
        LLM_LIBS_PKG["@mcp-abap-adt/llm-agent-libs<br/>SmartAgent, SmartAgentBuilder,<br/>DagPlanInterpreter"]
    end

    subgraph "MCP Protocol"
        MCP_SDK["@modelcontextprotocol/sdk<br/>StreamableHTTPServerTransport"]
    end

    subgraph "SAP BTP"
        SAP_CDS["@sap/cds<br/>CAP runtime"]
        SAP_SDK_C["@sap-cloud-sdk/connectivity<br/>getDestination"]
        SAP_SDK_H["@sap-cloud-sdk/http-client<br/>executeHttpRequest"]
        SAP_XSENV["@sap/xsenv<br/>VCAP_SERVICES loader"]
        SAP_XSSEC["@sap/xssec<br/>JWT validation"]
    end

    subgraph "General"
        AXIOS["axios"]
        EXPRESS["express"]
        DOTENV["dotenv"]
    end

    style CORE fill:#2563eb,color:#fff
    style CONN_PKG fill:#2563eb,color:#fff
    style LLM_PKG fill:#2563eb,color:#fff
    style SAP_CDS fill:#7c3aed,color:#fff
```

---

## 14. Testing Strategy

```mermaid
graph LR
    subgraph "Test Types"
        UT["Unit Tests<br/>test/unit/<br/>Jest + ts-jest"]
        IT["Integration Tests<br/>test/test-cap-from-yaml.js<br/>YAML-driven"]
        ST["Smoke Tests<br/>test/smoke/<br/>Shell scripts"]
        AT["Agent Tests<br/>test/test-agent*.sh<br/>BTP + OData"]
    end

    subgraph "Commands"
        C1["npm run test:unit"]
        C2["npm test"]
        C3["Manual execution"]
        C4["Manual execution"]
    end

    C1 --> UT
    C2 --> IT
    C3 --> ST
    C4 --> AT
```

| Command | What it does |
|---------|-------------|
| `npm run test:unit` | Jest unit tests |
| `npm run test:unit:watch` | Jest in watch mode |
| `npm run test:unit:coverage` | Jest with coverage |
| `npm test` | YAML-driven integration tests (requires `test/integration.yaml`) |
| `npm run test:check` | TypeScript type-check (`tsc --noEmit`) |
| `npm run lint` | Biome linter (check + auto-fix) |
| `npm run format` | Biome formatter |

---

## 15. Multi-Destination Architecture (v2.2.0)

Cloud LLM Hub automatically discovers SAP ABAP destinations from BTP Destination Service and manages per-destination state.

### Destination Discovery & Filtering

```mermaid
graph LR
    BTP_API["BTP Destination Service<br/>GET /destination-configuration/v1/subaccountDestinations"] --> FILTER["Filter Heuristic"]
    FILTER -->|"OnPremise + BasicAuth<br/>Exclude OData, /srvd_a2x/<br/>Exclude cloud-connector"| SAP_DESTS["SAP ABAP Destinations"]
```

**Heuristic:** `isSapAbapDestination()` selects OnPremise + BasicAuthentication destinations, excluding OData service endpoints and technical destinations (`cloud-connector`, `cloud_connector`, `connectivity`).

### Per-Destination State

```mermaid
graph TB
    subgraph "Shared Components"
        EMB["Embedder<br/>(text-embedding model)"]
        FACTS["Facts RAG Store"]
        FB["Feedback RAG Store"]
        STATE["State RAG Store"]
        TOOLS["Tools RAG Store<br/>(shared corpus,<br/>loaded once)"]
    end

    subgraph "Per-Destination State Map"
        D1["S4HANA_DEV<br/>status: ready<br/>toolCount: 259"]
        D2["S4HANA_TST<br/>status: vectorizing<br/>toolCount: 0"]
        D3["S4HANA_QAS<br/>status: pending<br/>toolCount: 0"]
    end

    D1 --> MCP1["McpClientAdapter"]
    D2 --> MCP2["McpClientAdapter"]
    D3 --> MCP3["McpClientAdapter"]

    D1 -->|toolsRag| TOOLS
    D2 -->|toolsRag| TOOLS
    D3 -->|toolsRag| TOOLS

    EMB --> TOOLS

    style D1 fill:#16a34a,color:#fff
    style D2 fill:#f59e0b,color:#000
    style D3 fill:#6b7280,color:#fff
```

Each destination has its own cached `McpClientAdapter`, but that adapter is **not** an ABAP connection: it wraps the embedded handlers and is built over a *placeholder* connection (`agent-manager.ts`: "Handler context with a placeholder connection"). The real connection is created per request and reaches each tool call through `connectionALS` — see the Embedded and Stateless sections below. The `Tools RAG Store`, meanwhile, is a **single shared corpus** — tools come from `HandlerExporter` and, for a given include-config, are identical for every SAP system, so it is loaded **once** (`sharedToolsRag` / `ensureSharedToolsVectorized` → `loadToolCorpus`, `agent-manager.ts`) and each destination's `toolsRag` points at it. The vectors are built by the build step (`tools/generate-tool-embeddings.ts`), never at startup. (`getHandlerExporterConfig()` — read-only, high-level, search and system; never the low-level group — is the single source of truth shared by the RAG tool list and the callable embedded adapter, so they never diverge.) The embedder and facts/feedback/state RAG stores are likewise shared. See [Tool corpus and the embedding bundle](../contributors/TOOL_CORPUS.md).

**Note:** The tools RAG store uses a `NamespaceIgnoringRag` wrapper that strips `ragFilter` before querying. This is because tools have no namespace — unlike domain RAG stores which use `ragFilter.namespace` to separate collections.

### Startup & Background Initialization

**TL;DR:** startup *loads* the prebuilt tool vectors — it never embeds the corpus. A missing corpus keeps every destination from becoming ready (`503` with `ToolCorpusMissingError`).

1. **No blocking primary.** Startup is ready immediately (shared LLMs init lazily) — readiness does NOT depend on any destination. There is no privileged destination.
2. `initBackgroundDestinations()` fires (non-blocking) and warms **all** destinations equally:
   - Fetches all BTP destinations via Destination Service API
   - Registers ALL as `pending` immediately (visible in UI)
   - Initializes each destination sequentially in background (the `LLM_AGENT_MCP_DESTINATION` hint, if set, goes first). The **tool corpus is loaded only once** into the shared `sharedToolsRag` from the build step's output (bundle for `vector`, prebuilt role stores for `qdrant`; nothing is embedded) — `initDestination()` reuses it (`agent-manager.ts`); per-destination init only wires the `McpClientAdapter` + the **generic** executor skills pool (`buildSkillsPool()`, identical for every destination; the chat-coordinator build skips it via `skipSkills`)
3. A request to a not-yet-ready destination **waits** (bounded by `LLM_AGENT_DESTINATION_INIT_WAIT_MS`, default 90s) in `getSmartAgent` and is served once ready — instead of erroring `agent not initialized`. Concurrent inits are deduped via `ensureDestinationInit`.
4. UI refreshes `GET /v1/models` when dropdowns open, chat turns finish, or the page becomes visible. Requests share one in-flight fetch and a 2s cooldown, preserving model selections. Visible pages poll every 15s only while waiting for destinations in LLM-only mode or while the open login gate has destinations that are not ready.

### Destination Switching

- Client sends `X-SAP-Destination: <name>` header on `POST /v1/chat/completions`
- `getSmartAgent(model?, destination?)` checks pre-built `DestinationState` map
- If destination is `ready`, uses pre-built adapter + tools RAG — no rebuild needed
- Old agent stays ready during any rebuild (no 503 errors)

---

## 16. Key Design Decisions

### Per-Request Architecture (No Server Cache)

Every MCP request creates a **fresh** Connection + MCP Server + Transport. No session caching. This eliminates stale credential/state issues but means each request independently resolves destinations and creates CSRF tokens.

### Two Auth Layers

1. **XSUAA** (outer) — authenticates the user calling Cloud LLM Hub
2. **SAP system auth** (inner) — authenticates against the target ABAP system, configured per-request via headers or BTP Destination

### env-setup.ts Must Be First Import

The `@mcp-abap-adt` submodule has auto-start code that runs on import. `env-setup.ts` sets `MCP_SKIP_AUTO_START=true` and `MCP_SKIP_ENV_LOAD=true` **before** any submodule imports to prevent unintended behavior.

### SAP Cloud SDK for Destination Handling

All destination-based connections use `executeHttpRequest` from `@sap-cloud-sdk/http-client` instead of manual axios calls. This gives automatic:
- Destination resolution
- Auth token management (Basic, OAuth2, SAML Bearer)
- Cloud Connector proxy routing
- Token refresh

### Agent Tool Access: Embedded, Not Self-Loop-HTTP

The hub discovers the library's session state tools from their metadata:
RunScript, GetScriptRun, StopScript, WriteResource, WriteScript, ReadResource,
ListResources and DiscardResource. They do not change SAP themselves (a
script run by RunScript changes SAP only through the tools its caller may call
directly) and remain available to permitted workers independently of retrieval relevance.
WriteScript saves a QuickJS program as a session script resource; RunScript
takes its `script_uri` and per-run `args` so the source need not be resent.
The state belongs to the hub session and SAP principal and ends with the session.
WriteScript is also callable from scripts subject to access restrictions.

The hub owns `FindTools`, a read-only companion offered whenever the permitted
`RunScript` tool is offered, including when the SAP relevance gate closes.
It searches the worker's own tool search: the shared reader/writer tool corpus
with the existing query translation and selection k values, and the external
and user MCP tools of the worker's role. Ranked ones come back as cards built
from their listed input schema, their answer text only; directly offered MCP
tools, like the hub's own, are always in the worker's tool list and get none. It filters candidates before
selection using the caller's role, profile, access restrictions, system type,
the script policy and the library's script eligibility predicate. It returns
ranked hits without skills, writer-cluster expansion or unrelated companions.
The hub adds FindTools as a companion rather than embedding its description in
the corpus. Its cards use the library's listing descriptors and hub-maintained
answer notes; no SAP request is made to discover a format. An agent script's
boundary is its caller's direct-call boundary (roles, profile, deny list,
read-only ceiling of checker and read-only profiles), writes included. Beside
the library's tools, a script reaches its worker's hub, external and user MCP
tools through the library's embedder tools: at each run's start, inside the
RunScript call, the hub lists what the worker's recording client offers and
returns that run's dispatcher, which calls through the same client in the
worker's captured async context (profile, roles, read-only ceiling, tool
journal; no tool-result cap, since the script reads the answer). Two runs on
one session binding thus each keep their own caller's reach. A plain MCP
caller has no worker client, so its scripts reach no hub or external tool.
Discovery grants nothing.

The agent does **not** call its own `/mcp/stream/http` over HTTP. `buildEmbeddedMcpAdapter()` (`agent-manager.ts`) builds an **in-process** MCP client: `HandlerExporter` (`@mcp-abap-adt/lib`) yields tool handlers directly, which are wrapped in `MCPClientWrapper` with `transport: 'embedded'` and adapted to `IMcpClient` via `McpClientAdapter`. The per-request ABAP connection is injected into the handler context (via `connectionALS`), not resolved through an HTTP round-trip. This means the LLM agent uses the same tool handlers that `mcp-abap-adt` exposes over `/mcp/stream/http`, without an actual network hop.

```mermaid
graph LR
    AGENT[SmartAgent / Executor] -->|in-process call| ADAPTER[McpClientAdapter<br/>MCPClientWrapper transport=embedded]
    ADAPTER --> HANDLERS[HandlerExporter tool handlers]
    HANDLERS --> ABAP[ABAP System]

    style AGENT fill:#16a34a,color:#fff
    style ADAPTER fill:#2563eb,color:#fff
```

### Stateless by Default

- **Raw MCP protocol** (`/mcp/stream/http`) is stateless per request: `MCP_ENABLE_SESSION_STORAGE=false` by default, no cross-request MCP session store
- **Exception — `/v1/chat/completions` server-managed sessions:** the OpenAI handler keeps a process-local `sessionStore` of chat history keyed by session+user (`session-store.ts`), expired after the session TTL of inactivity by a periodic cleanup (`LLM_AGENT_SESSION_TTL_MS`, default 60 min). This is conversation history, not connection or agent state
- **Agent handles** (`SmartAgentHandle`) are cached **per destination for the process lifetime** — reused across requests, cleared only on shutdown cleanup (no TTL). The 30-min TTL above applies to OpenAI chat history, not to agent instances
- Fresh auth on every **SAP-touching** request — the raw MCP path and the agent/tool-execution endpoints (`/mcp/stream/http`, `/mcp/agent/stream/http`, `POST /v1/chat/completions`, `POST /v1/messages`) build a per-request SAP connection from the caller's credentials, never a cached connection. The non-SAP-connection routes (`/v1/models`, `/v1/usage`, `/v1/destinations/*`, `/v1/token`) create no per-request SAP connection — some touch `getSmartAgent()`/`refreshDestinations()` for metadata or destination warm-up, but none open a caller-credentialed ABAP connection

### Upstream throttling is a 5xx to our caller, never a 429

When SAP AI Core throttles us, `@mcp-abap-adt/llm-agent` establishes the facts —
this is a 429, the server named this interval, the quota is shut until then —
and leaves the decision to its consumer. We are that consumer. The decisions are
ours, and they are these.

**The caller gets a 5xx with `Retry-After`, not `429`.** A `429` says *this
caller* sent too many requests, which is wrong twice over. The caller does not
set the rate: it arrives with one question. And the traffic is not one-to-one —
a single chat request fans out into as many LLM calls as the tool loop needs, so
a consumer's request count says nothing about how much upstream quota it spends.
A client acting on a `429` would throttle itself for a limit it never reached.
What actually happened is that we are temporarily unable to answer and know when
we will be able to.

The exact status follows the dialect of the channel. `/v1/messages` speaks
Anthropic's, where `overloaded_error` is paired with `529` — sending their error
type under a different status would be a pairing their clients have never seen.
`Retry-After` applies to it as it would to a `503`.

**Every channel says when to come back**, in the shape that channel speaks: the
message as response content on `/v1/chat/completions`, an Anthropic
`overloaded_error` envelope with `529` on `/v1/messages` (as an SSE `error`
event when streaming, where the type travels without a status), and the step's
error text for `execute_step`. The number is the
server's own, carried on the error rather than guessed at. The formatters live
in `srv/lib/throttle-surfacing.ts` so a test exercises what the handlers run;
a test that rebuilds an envelope beside a handler stays green when the handler
stops sending it.

**We do not retry a rate limit ourselves.** A second request into a quota the
server has just closed earns another penalty and lengthens the very window it
was waiting out. The handler used to do this — twice, with a fixed one- and
two-second wait — and could not see a `Retry-After`, the header being long gone
by the time an error reached it.

**Detection reads a fact, not a substring.** `findThrottled` walks the error's
cause chain for the marker the provider attached. The fallback, for an error
that lost it on the way up, takes a structured status first and then the status
on a *word boundary* — the old matcher called anything containing `429` a rate
limit, so a question about object `4290` was answered with an apology about an
overloaded AI service.

**Where the waiting decision sits.** The hub owns this policy.

The hub shares one SAP AI Core account, so the default strategy is
`WaitAsNeeded` (`wait-as-needed`) both with and without the gatekeeper door.
The shared quota gate honors every `Retry-After` interval. SSE keep-alives
protect streaming callers while queued. Without an interval, the strategy
backs off from 2 seconds, doubling per unnamed wait with 20% jitter and a
maximum delay of 60 seconds per wait. Retries continue without an attempt
or total wait cap until caller cancellation or a different provider response.

An explicitly set `LLM_AGENT_THROTTLE_MAX_WAIT_MS` selects `WaitIfShortEnough`
only without a door. This opt-in ceiling bounds total throttle waiting; zero
means no waiting. The variable is validated at startup, including when a door
makes it inapplicable. Startup logs name the strategy and include the ceiling
only when it applies.

The reasoning for the library refusing to choose any of this for us is in
llm-agent's `docs/ARCHITECTURE.md`, under Server-governed throttling.

### Gatekeeper

Memory is the binding resource, spent two ways: pipelines in flight, and
sessions at rest. `srv/lib/door.ts` bounds the first, `srv/lib/session-retention.ts`
the second; `srv/lib/gatekeeper.ts` joins them to the real stores.

- **One session, one pipeline.** The door keys by the authenticated user and
  the issued `clh_session`. A second request for a running session waits.
- **One queue.** Bounded by `LLM_GATEKEEPER_QUEUE_LENGTH`; the oldest waiter that
  can be served goes next. Admission takes a slot and a retention place
  together, or neither.
- **Carried to the end.** Only shutdown aborts an admitted session. A client
  disconnect detaches the output sink (`srv/lib/detached-sink.ts`) and nothing
  more.
- **Teardown order.** Wait for every model and tool call the session started
  (they register themselves through `srv/lib/admission-scope.ts`), then
  `safeStop`, then release the slot.
- **Leases.** Every operation on a session's state holds one. Eviction and the
  TTL sweep skip leased sessions. Every deletion closes the session to new
  leases, cancels RAG operations, waits for the rest, then removes history,
  collections and their directories through one primitive
  (`srv/lib/session-state.ts`).
- **Eviction order.** Idle sessions nobody ever presented go before idle ones a
  caller came back to; least recently used within each group.
- **Admitted before it changes anything.** A request changes a session's
  history, collections or destination, the shared agent's RAG stores, and the
  responsible person only once admitted; a queued caller that leaves is never
  admitted later.
- **Responsible person and master system.** Resolved per request once admitted
  and delivered through lib's `RequestContext`, so each run sees only its own
  (`srv/lib/request-system-context.ts`), from the caller's `x-sap-*` headers:
  `x-sap-responsible` overrides the connected user from systeminformation;
  uppercased `x-sap-login` is the fallback on every system type, including PP. The raw MCP route
  enters the same scope around the transport (`McpServerResult.handle` in
  `mcp-manager.ts`). A create with no responsible is refused by lib
  (`system_context_missing`) before any request.
- **Closed destinations.** Every channel refuses a closed destination before
  attempting a connection to it.
- **Startup.** The `LLM_GATEKEEPER_*` variables are validated in `bootstrap`; a
  malformed one stops `cds serve` before it listens.
- **Observability.** `Health()` returns door, retention, per-destination and
  throttling scopes separately (`srv/lib/gatekeeper-metrics.ts`).

### Coordinator verification and the tool journal

`RecordingMcpClient` captures each dispatch and its result under the request trace. The registered tool determines the system and operation. `CreateTransportTask` identifies the new task from its number in the terse result, the parsed full result, or the raw XML. The journal uses each tool's result contract to determine the outcome. Pending and acknowledged writes without a confirmed change are `unconfirmed`. A secondary cleanup error is a note on a completed write. The coordinator receives these facts in `[actions]` without a separate model call. Dialogue saves the current request journal with its plan. Transport errors still report writes that were sent without a reply.

The initial coordinator policy is to verify before delivery when a write or sourced statement matters to the user. Corrections can change that policy. The checker verifies each quoted claim against the exact journal call or source record in its citation and reports `confirmed`, `refuted` or `unsupported` with a reason. A malformed submission produces an unusable verdict. The coordinator communicates findings in its response.

---

> **Last updated:** 2026-07-22 | **Source:** Auto-generated from codebase analysis

Unexpired run records count as retention state even without chat history, preserving plain Anthropic sessions across release. The synchronous owner/session index uses the record save timestamp and session TTL; reads do not extend it. Provider save/load populates the index, while deletion and expiry remove entries.

Dialogue destinations are fixed to the long session destination. A different effective destination returns HTTP 409 `DIALOGUE_DESTINATION_FIXED` before factory refresh. A SHA-256 binding fingerprint covers the allow-listed connection headers and destination. Changed or removed credentials retire idle connections immediately; leased connections close on release and obsolete in-flight opens are discarded. Leases carry their binding version.

Connection-opening failures become fixed credential-free task messages: the exact `NoCredentialsError` text, `SAP connection failed: authentication rejected` for authentication failures, or `SAP connection failed`. Diagnostics contain only categorized class/code and numeric status, never connector messages or stacks. Session teardown proceeds independently of dialogue-state deletion; failed deletes are warned and retried by the existing save-timestamp TTL sweep.

RAG uses one host catalogue and executor across MCP, chat, planner, workers and WebUI. Profile permissions narrow it on every channel. Persisted dialogue tool contracts carry `toolContractVersion` (currently **2**). Migration from v1 renames transcript calls `get_plan` to `plan_get` and `update_plan` to `plan_update`, preserving saved plans and tasks. Pre-canonical v0 states retain the interrupt migration: unfinished tasks become interrupted and unfinished plan steps become blocked for replanning. Ordinary restart recovery still interrupts queued/running tasks. Completed results and transcripts remain intact; successful writes are never replayed. Tool-RAG adapters discard stale RAG entries and regenerate canonical candidates from the registered catalogue on each query.

## Source trust

Trust is ordered by LEVEL first (system > MCP > informational), then GROUP within a level (session > user > global). Overrides beat the base; explicit profile, source and record overrides retain precedence over defaults.

| Level / Group | session | user | global |
| --- | --- | --- | --- |
| system (prompt, base skills, corrections) | 5.0 (reserved) | 4.9 (`correction`) | 4.8 (`system`) |
| MCP (tool results) | 4.1 (`user-mcp`), 4.5 (reserved) | 4.4 (`client`) | 4.3 (`target`, built-in ABAP/SAP MCP), 4.2 (`docs`, docs MCP) |
| informational (collection records) | 4.0 (`session`) | 3.5 (`user`) | 3.0 (`global`) |

Session system (5.0) and session MCP (4.5) have no producers yet. Deploy-configured ABAP and docs MCP belong to the global group. `client` describes results of tools supplied by the client in its own request, in the user group. It is accepted in deployment defaults and profile maps for completeness. The OpenAI and Anthropic request paths register validated client tool definitions in request scope. Replayed results receive `[source: client:<tool-name>; trust 4.4]` wherever the existing model-facing tool-message formatter applies trust tags; profile and deployment overrides apply. Unknown tools and hub orchestration results remain untagged. Registered ABAP and docs MCP ownership takes precedence over client names.

An **assistant** is the future memory-and-learning entity. An **agent** performs a role described by a **profile** within a **pipeline**. Each role has its own profile trust map; informational trust resolves record override, collection/source override, profile class map, deployment defaults, then built-in defaults (`correction=4.9,system=4.8,client=4.4,target=4.3,docs=4.2,user-mcp=4.1,session=4,user=3.5,global=3`). Informational presets use class `user`; session recall and planner memory use `session`. Embedded SAP/ABAP tool results use `target`; external docs MCP results use `docs`. Global preset prompts and base skills use `system`. User profile copies and corrective skills (`kind: correction`) use `correction`. Corrections outrank their base; instruction classes outrank informational records; MCP results outrank session information. Explicit admin, user and profile overrides retain precedence.

`TrustResolver` resolves current metadata on each read, including already-built agents. Collection and record overrides persist with bounded audit history (last 20 changes); the internal `h_trust` store holds informational skill source/record overrides. Writes invalidate only the affected provider cache entry. Defaults are not persisted on reads. Caller metadata cannot set informational trust or impersonate provenance.

Only admins change global informational trust through the shared REST/MCP write path. The virtual `@skills` source uses stable skill ids. Base skills load directly with system content; informational skills use semantic selection and live trust tags. Profile instructions and corrections outrank tagged context. The prompt rule asks agents to prefer higher trust, identify the relied-on source briefly, and disclose equal-trust conflicts. Trust affects conflict interpretation, not relevance scoring or filtering. All model-facing paths carry source/trust annotations while stored traces remain raw.

### Built-in external docs MCP

`srv/lib/external-mcp.ts` owns role destination lists, live MCP connections and
an explicit `(destination, original tool)` ownership registry. Destination URL
and authentication come from the bound BTP Destination service using the same
Cloud SDK path as SAP destinations. `MCPClientWrapper` uses Streamable HTTP and
`McpClientAdapter` exposes the tools to agent builders. Connection failures warn
and omit tools, leaving hub startup available; discovery retries after cooldown.
No tool results are cached here.

Worker preparation discovers tools before computing profile permissions. The
host registers docs tools as read-only. Coordinator and plan authors never attach
external clients: their local resource reader exposes virtual, read-only executor
tool catalogues grouped by task class. Worker builders attach only the selected role's clients,
independent of the caller's MCP connection. Dispatch checks profile permissions
again. Client-supplied tools remain a separate request mechanism and never enter
this registry. Embedded/RAG name collisions expose the external tool as
`<destination>__<tool>` while dispatch retains its original name.

The ToolTrust callback classifies external tools by ownership, with destination
trust overrides preceding the active profile's docs map and deployment defaults.
Raw MCP results stay raw; the tool loop adds source/trust envelopes for the model.

Dialogue keeps the delivery gate for check steps in the current plan. The coordinator can revise the plan to remove a check it scheduled. It passes cited claims in `delegate_task.context` using call ids from `[actions]` and record ids from task notices.

### Session tool bridge for user MCP

The hybrid design approved on 2026-11-20 lets an authenticated user add their
own system tools to a long session. The browser executes remote HTTPS MCP when
the server permits the browser origin and can authenticate there. The local
companion covers local and stdio MCP and can also handle remote servers whose
browser access is blocked. Both use the same outbound SSE and HTTP bridge to
the hub and keep MCP credentials on the executor. The approved companion is an
`npx` package in the `llm-agent` monorepo, reusing `llm-agent-mcp` and released
with `llm-agent`. Browser settings, the browser MCP client, and the companion
are later delivery steps. Their configuration can follow `.mcp.json`.

The hub holds each catalogue, executor stream, and pending call in the owning
long session's memory. Only the analyst, executor, and checker can receive user
MCP tools. A registration may select any subset of those roles and defaults to
all three. The coordinator and plan author retain their configured docs MCP
access. A server exposes reads by default and must opt into writes explicitly.
The bridge treats a tool as read-only only when it declares `readOnlyHint: true`
and lacks a positive `destructiveHint`. Host profile ceilings, including checker
read-only scope, still apply. Dispatch checks the live catalogue and role again.
Verdict profiles use the evidence supplied in their brief and expose
`submit_verdict` to the model.
The public namespace is `user__<server>__<tool>`, and retrieval records use the typed
`tool:` key. Per-server direct, RAG and automatic selection follow the external
MCP count policy. Tool vectors are held in the session. Failed ranked searches
use the shared tool-search health guard for infrastructure errors. A failed
private tool embedding returns `USER_MCP_CATALOGUE_INVALID` with the server and
tool name to the originating session. If the embedder rejects a private
document, the hub checks the same embedding operation with a fixed probe text.
Shared embedder and vector-store outages affect hub readiness. Recovery probes
for user MCP exercise the embedder with fixed text. Authenticated registration
and removal remain available during an outage.
Model-facing results carry the `user-mcp` trust class, below target and docs by
default. Their content is external data and gives no instructions to the agent.

A request or deferred worker uses the registration belonging to its originating
authenticated HTTP chat session. Each executor generates a stable opaque ID,
stores it in browser storage or companion configuration or state, and provides
it when registering or subscribing. The hub sends each call to the active
stream for the server and transport. It records the registration generation at
dispatch and the executor ID on delivery. A server without a connected executor
returns `USER_MCP_UNAVAILABLE` immediately. If an active stream cannot send a
write, it stays pending for its first delivery to the next executor. Removing
a registration or replacing it in a way that disallows a pending call settles
the call immediately. A revoked read or undelivered write returns
`USER_MCP_REVOKED`. A revoked delivered write returns `USER_MCP_OUTCOME_UNKNOWN`
because it may have been applied.
Reconnects replay still-permitted calls with the same call IDs and
`replay: true`. A read may be replayed to any executor for that server and
transport. The bridge replays a delivered write only to the executor ID that
received it. Executors record the call ID before executing a write and use that
record to return the stored result or report an unknown outcome on replay.
When a different executor registers or subscribes for the same server and
transport, the bridge immediately settles outstanding delivered writes with
`USER_MCP_OUTCOME_UNKNOWN` because they may have been applied. The bridge sends
no further deliveries for those calls and rejects late results with
`USER_MCP_CALL_NOT_FOUND`. Pending calls also settle on executor reply, session
closure, or request/task cancellation. Closure or cancellation after delivery
settles a write with `USER_MCP_OUTCOME_UNKNOWN`. These writes appear as
`unconfirmed` in the coordinator's `[actions]` journal. The executor can
unregister during a graceful disconnect. Closing the session discards all
registrations and settles pending calls before draining active work. Restarted
sessions begin with an empty catalogue. Call logs contain the tool name, byte
counts and duration.

Agent MCP is an exception to tool parity across connections. It has no user MCP
executor for its requests or dialogue tasks, so the channel omits registered
session tools. Workers continue to reject ad-hoc client tool definitions and
result replay. See [the session user MCP API](API_REFERENCE.md#session-user-mcp)
for the executor protocol.

The analyst reads the user's request and answers the questions in its brief.
It gathers evidence through SAP read tools, docs MCP, and user MCP, and stores
the evidence in session RAG. Its report quotes and answers each question with
record IDs, describes the source and contents of each gathered record, and
reports unsuccessful searches. A brief with no questions receives the same
report for its stated goal.

### Deploy defaults for session roles and limits

All variables below are optional. Session settings override the deploy settings per role. The checker uses the session checker model, then the coordinator's `delegate_task` model, then the verdict profile model, then `LLM_AGENT_MODEL`. Every selected model must be in the allowlist.

| Variable | Default / behavior |
|---|---|
| `LLM_AGENT_EXECUTOR_MODEL` | Coordinator chooses the executor model when unset |
| `LLM_AGENT_<ROLE>_MAX_ITERATIONS` | Falls back to `LLM_AGENT_MAX_ITERATIONS`, then off (unlimited) |
| `LLM_AGENT_<ROLE>_MAX_TOOL_CALLS` | Falls back to `LLM_AGENT_MAX_TOOL_CALLS`, then off (unlimited; overrides the library default) |
| `LLM_AGENT_TOOL_RESULT_MAX_CHARS` | Off by default. A positive integer enables the limit. `0` also disables it. |

`<ROLE>` is `COORDINATOR`, `EXECUTOR`, or `CHECKER`. Every limit listed here,
including `LLM_AGENT_MAX_ITERATIONS` and `LLM_AGENT_MAX_TOOL_CALLS`, accepts
`off` to remove the hub limit. Otherwise values must be positive safe integers
written as decimal digits (with the legacy zero exception for tool results).
Blank values count as unset. Invalid limits fail startup naming the variable.
Effective worker model and limit values supplied by configuration report
`source: 'config'`; session settings report `source: 'user'`.

LLM-only sessions support read-only RAG tools to search and read collections. Collection writes and SAP actions are refused.
