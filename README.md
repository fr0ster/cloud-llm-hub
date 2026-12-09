<p align="center"><img src="docs/assets/brand/flywheel-256.png" width="128" alt="Human-AI flywheel symbol"></p>

# Cloud LLM Hub 🚀

**Enterprise-ready intelligent agent hub** connecting SAP ABAP systems, reusable project context, MCP tools, AI assistants (Cline, Claude Desktop), and automation tools (n8n, CI/CD, custom apps).

**✨ Key Features:**

- ⚡ **One-command setup** - Get started in 60 seconds
- 🔒 **Enterprise security** - XSUAA authentication, on-premise support
- 🔌 **Stream-HTTP transport** - SSE currently disabled
- 🧠 **Evolvable agent model** - extend capabilities through hub development or per-request client-provided tools
- 🛠️ **Automation tools** - YAML-driven configuration, CI/CD ready
- 🌐 **Cloud & on-premise** - Seamless SAP Cloud Connector integration

| File or Folder | Purpose                                                                           |
| -------------- | --------------------------------------------------------------------------------- |
| `app/`         | SAP BTP approuter scaffolding and local default-env configuration                 |
| `db/`          | CAP data models (currently unused, reserved for future persistence)               |
| `srv/`         | MCP proxy implementation (`mcp-proxy.ts`, `mcp-manager.ts`, connectivity helpers) |
| `docs/`        | End-user and operator documentation (usage guides, ADRs, testing cheatsheets)     |
| `tools/`       | Utility scripts (e.g., `update-cline-connection.js` for Cline header sync)        |

## Product Intent and Target Consumers

`mcp-abap-adt` (base layer) was created as a practical toolset for **AI-assisted development / AI pair programming** in SAP ABAP contexts.

`cloud-llm-hub` is the enterprise iteration of that foundation:

- keeps developer productivity goals, but adds a knowledge-first enterprise runtime model;
- enables teams to accumulate and reuse development/support experience together as shared organizational knowledge, so LLM-assisted workflows become more valuable over time;
- increases effectiveness of both the LLM and the developer: the LLM removes routine work, while the developer focuses on decisions that require human judgment;
- enforces role model and function-level authorization boundaries for shared enterprise usage.

It should be treated as an **evolvable intelligent agent**, not a fixed proxy. Its capability surface can grow in two ways:

- by developing `cloud-llm-hub` itself: platform features, role policy, RAG behavior, SAP destination handling, built-in tool orchestration, and UI/runtime improvements;
- by letting consuming services bring their own request-scoped tools through the OpenAI-compatible `tools` field. A service can expose domain actions or service-specific MCP-backed capabilities for a particular request, and the SmartAgent can use those alongside the hub's SAP/RAG capabilities without changing `cloud-llm-hub` code.

Priority of goals in `cloud-llm-hub`:

1. accumulate and reuse experience from real development/support work;
2. improve AI-assisted outcomes from session to session;
3. evolve agent capabilities without fragmenting platform governance;
4. apply enterprise-grade role and function boundaries.

Target consumers are SAP technical teams:

- SAP support engineers;
- SAP developers (ABAP developers and SAP consultants working as developers).

This project is not positioned as a generic public API business platform or a commercial pipeline product.

## Core Knowledge Model (3 RAG Bases)

The killer feature for consumers is not only MCP integration; it is systematic knowledge accumulation.

1. Client/domain RAG
- customer-specific knowledge: known incidents, analysis outcomes, problem resolutions, internal documents, and constraints for the supported SAP landscape.

2. General SAP engineering RAG
- cross-project SAP knowledge: best practices, anti-patterns, ABAP/RAP BO specifics, legacy on-premise specifics, and modern cloud specifics.

3. Pair-programming session RAG
- durable memory from user+AI collaboration: decisions, accepted approaches, implementation notes, and lessons that should be reused in future sessions.

Enterprise controls (XSUAA roles, scope-based access, separation of functions) are critical, but they support this primary knowledge objective.

## 🎯 Quick Start for Consumers

**New to Cloud LLM Hub?** Start here:

1. **[🚀 Getting Started](docs/usage/GETTING_STARTED.md)** - Complete onboarding guide
2. **[🔌 MCP Connection](docs/usage/MCP_CONNECTION.md)** - Connect Cline / Claude Desktop / agent frameworks
3. **[🤖 OpenAI Agent](docs/usage/OPENAI_AGENT.md)** - Use `/v1/chat/completions` from any OpenAI-compatible client

**For Developers:**

```bash
npm install
cds watch --profile development
```

### Run locally (no BTP)

A BTP-free setup — Ollama for the LLM and embeddings, a local Qdrant for
tool vectors, and a SAP destination from an env variable. See
[**docs/development/LOCAL_RUN.md**](docs/development/LOCAL_RUN.md).

The proxy listens on `http://localhost:4004`. Development mode enables Basic authentication with mock users (`alice`, `bob`).

Tool-loop iteration and tool-call limits are off by default. Set `LLM_AGENT_MAX_ITERATIONS` or `LLM_AGENT_MAX_TOOL_CALLS` to a positive integer to enable a limit, or `off` to disable it explicitly. Per-role `LLM_AGENT_<ROLE>_MAX_ITERATIONS` / `MAX_TOOL_CALLS` override global values (`ROLE`: `COORDINATOR`, `EXECUTOR`, `CHECKER`); per-session settings override configuration per value. `LLM_AGENT_TOOL_RESULT_MAX_CHARS` defaults to `60000` (`0` or `off` disables it). Oversized results return an error naming the tool, size and limit and asking for a narrower request, without partial data. See [configuration reference](docs/llm-agent/CONFIG_USAGE.md).

## Streamable HTTP & Session Handling

- The proxy exposes the Stream-HTTP endpoint (`POST /mcp/stream/http`). The route is registered in `srv/server.ts`; the MCP server (one per hub session, else one per request) and a transport per request are built in `srv/mcp-manager.ts`. (`srv/mcp-proxy.ts` is the OData service — Health, ProbeDestination, ListDestinations.)
- An **OpenAI-compatible chat endpoint** (`POST /v1/chat/completions`) and an **Anthropic Messages API endpoint** (`POST /v1/messages`) are also available. The Anthropic endpoint enables Claude CLI connections via the `ANTHROPIC_BASE_URL` environment variable — it translates the Anthropic message format through the SmartAgent pipeline and streams back Anthropic-compatible SSE events.
- Embedded MCP servers live in `srv/mcp-manager.ts`. A request inside a hub session (`x-clh-session`; the system named by a destination, or by `x-sap-url` with its credentials where `LLM_AGENT_DIRECT_SAP_CONNECTION=true` allows it) is served by that session's own library instance on the session's SAP connection, so locks, a batch and read envelopes last as long as the session; the instance goes with the session or when the session's SAP connection is renewed. A request without a session gets a server of its own, ended with the request.
- The transport is **stateless** (`sessionIdGenerator: undefined` in `srv/mcp-manager.ts`): no `Mcp-Session-Id` is issued and none is expected. Every request carries its own `x-sap-*` headers and gets its own server instance, so there is no session to re-initialize.
- **System type is declared, never guessed:** `x-sap-system-type` (`onprem` | `cloud` | `legacy`), else the destination's `SAP_SYSTEM_TYPE` property, else `onprem`. **Created objects** are attributed to `x-sap-responsible`, else the uppercased `x-sap-login`; a create with neither is refused (`system_context_missing`) before anything reaches SAP. See [SAP Connection Headers](docs/architecture/API_REFERENCE.md#system-type).
- Detailed connection and session examples are documented in [`docs/usage/MCP_CONNECTION.md`](docs/usage/MCP_CONNECTION.md) and the [`Stream-HTTP` API reference](docs/architecture/API_REFERENCE.md#12-stream-http).

Tool search defaults to `LLM_AGENT_TOOLS_SELECTION=step-kind`: each analyzed subtask receives reader top-k (`LLM_AGENT_SUBTASK_K_READER=2`) or writer object clusters (`LLM_AGENT_SUBTASK_K_WRITER=1`) according to its read/write flag. Tools are merged in subtask order. Whole-query fallback and FindTools retain `LLM_AGENT_TOOLS_K_READER=5` and `LLM_AGENT_TOOLS_K_WRITER=2`. See [tool selection configuration and measurements](docs/llm-agent/CONFIG_USAGE.md).

For model discovery, set `LLM_AGENT_MODELS=catalog` with provider `sap-ai-sdk`
(SAP AI Core) or `anthropic`. The catalog uses the configured provider credential;
Anthropic shares the chat API key and optional base URL. See
[model selection](docs/llm-agent/CONFIG_USAGE.md#model-selection).

## Destination Diagnostics

- `GET /odata/v4/mcp-proxy/ProbeDestination?destination=<name>` (CAP function) resolves a Destination service entry using SAP Cloud SDK's `executeHttpRequest`, establishes connectivity (including Connectivity proxy when required for on-premise destinations), performs an ADT discovery request, and returns the HTTP status. Responses include metadata such as proxy type, SAP client, Cloud Connector location ID, authentication type, and the probe timestamp. Requires the same authorization as the MCP streaming endpoints. The implementation leverages SAP Cloud SDK for automatic destination resolution, authentication handling, and proxy configuration.

## Authentication & Connectivity

- XSUAA scopes and role collections live in [`xs-security.json`](xs-security.json). The proxy maps scopes to CAP roles via a custom auth shim.
- Authentication is handled in-process using CAP service invocations (`srv.run()`) to eliminate network overhead and ensure proper user/tenant/locale context propagation.
- **Destination Handling**: All destination interactions (internet and on-premise) use SAP Cloud SDK's `executeHttpRequest` from `@sap-cloud-sdk/http-client`, which automatically handles:
  - Destination resolution and URL construction
  - Authentication (Basic, OAuth2ClientCredentials, OAuth2SAMLBearerAssertion)
  - Token lifecycle management and refresh
  - Proxy configuration (including Cloud Connector for on-premise destinations)
- **On-Premise Connectivity**: The Connectivity service is configured in `mta.yaml` with a specified `ConnectorID` for Cloud Connector integration. When a destination with `ProxyType=OnPremise` is used, `executeHttpRequest` automatically routes requests through the Connectivity proxy.
- The `tools/update-cline-connection.js` utility synchronizes `cline_mcp_settings.json` with SAP JWT tokens and MCP headers. It works both inside the repository (with automatic defaults) and standalone (with explicit `--settings`), and supports both CLI and YAML modes. CLI overrides such as `--mcp-endpoint`, `--mcp-type`, `--mcp-username`, and `--mcp-password ""` allow generating ready-to-apply templates without manual edits.

## Tooling & Tests

- **Code Quality**: Biome configured for consistent code style (it replaced ESLint and Prettier).
  - Run `npm run lint:check` to check for issues.
  - Run `npm run lint` to auto-fix them.
  - Run `npm run format` to format code.
- **Integration tests**: YAML-driven test runner via `npm test` (requires `test/integration.yaml` config).
  - Copy `test/integration.yaml.template` to `test/integration.yaml` and fill in your values.
  - Supports both local and BTP deployments, configures SAP context (direct/destination mode).
- **Endpoint test script**: `tools/test-endpoints.sh` covers MCP, OpenAI-compatible, and Anthropic Messages API protocols against local and BTP deployments.
- **Local MCP proxy** (`npm run proxy [DESTINATION]`): convenience wrapper around `@mcp-abap-adt/proxy` that bridges `localhost:3001` to the deployed `cloud-llm-hub-srv` in the targeted CF subaccount. Use it during local development so MCP clients (Cline, Claude Desktop, scripts, `curl`) can hit the service through `localhost` without juggling JWT tokens, BTP destinations, or the public approuter URL on every request — the proxy handles XSUAA auth-code flow once per session and self-heals its service-key cache when CF target switches. See [`docs/usage/MCP_CONNECTION.md` → Local Proxy](docs/usage/MCP_CONNECTION.md#local-proxy-npm-run-proxy).
- Legacy smoke tests under `test/smoke/` (manual scripts for health and Stream-HTTP).
- Run `npm exec -- tsc --noEmit` to type-check the project.
- Manual verification steps are covered by [`docs/deployment/TESTING_AFTER_DEPLOYMENT.md`](docs/deployment/TESTING_AFTER_DEPLOYMENT.md) and [`docs/llm-agent/TESTING.md`](docs/llm-agent/TESTING.md).

## 📚 Documentation

Full documentation is organized by purpose in the **[docs/](docs/)** directory — the canonical index with section groupings is **[docs/README.md](docs/README.md)**. Highlights:

### 🎯 For New Users

- **[🚀 Getting Started](docs/usage/GETTING_STARTED.md)** — onboarding guide
- **[🔌 MCP Connection](docs/usage/MCP_CONNECTION.md)** — connecting Cline / Claude Desktop / agent frameworks
- **[🐛 Troubleshooting](docs/usage/TROUBLESHOOTING.md)** — common issues
- **[🤖 OpenAI Agent](docs/usage/OPENAI_AGENT.md)** — `/v1/chat/completions` consumer guide

### 🏗️ Architecture

- **[🗺️ Architecture Overview](docs/architecture/ARCHITECTURE.md)**
- **[📡 API Reference](docs/architecture/API_REFERENCE.md)** — full API spec
- **[🔌 CAP Endpoints](docs/architecture/CAP_ENDPOINTS.md)** — service endpoints
- **[🧩 Extension Guide](docs/architecture/EXTENSION_GUIDE.md)** — adding tools / providers
- **[✨ Features](docs/architecture/FEATURES.md)** — capabilities overview
- **[📊 MCP Header Matrix](docs/architecture/MCP_HEADER_MATRIX.md)** — routing / auth header reference

### 🚀 Deployment

- **[📘 Deploy Guide](docs/deployment/DEPLOY_GUIDE.md)** — full BTP / CF deployment
- **[⚡ Quick Deploy](docs/deployment/QUICK_DEPLOY.md)** — accelerated path
- **[✅ Testing After Deployment](docs/deployment/TESTING_AFTER_DEPLOYMENT.md)** — post-deploy verification
- **[📋 Installation Plan](docs/deployment/INSTALLATION_PLAN.md)** / **[📄 Summary](docs/deployment/INSTALLATION_SUMMARY.md)**

### 🛠️ Development

- **[📖 Contributing Guide](CONTRIBUTING.md)**
- **[👥 Contributors](CONTRIBUTORS.md)**
- **[🎨 Code Style](docs/contributors/CODE_STYLE.md)**
- **[🔗 Connection Architecture](docs/contributors/CONNECTION_ARCHITECTURE.md)** — BTP destination vs. direct connection factory pattern
- **[🔐 CAP Express Auth](docs/development/CAP_EXPRESS_AUTH.md)** — XSUAA + middleware notes
- **[🌐 Cross-Platform Guide](docs/development/CROSS_PLATFORM_GUIDE.md)** / **[🪟 Windows Setup](docs/development/WINDOWS_SETUP.md)**

### 🤖 LLM Agent

- **[⚙️ Config Usage](docs/llm-agent/CONFIG_USAGE.md)** — SmartAgent configuration
- **[🧩 Embedded Usage](docs/llm-agent/EMBEDDED_USAGE.md)** — embedding the pipeline
- **[🧪 Testing](docs/llm-agent/TESTING.md)**

### 🎓 Tutorials

- **[🧭 AI Pair-Programming Principles](docs/tutorials/AI_PAIR_PROGRAMMING_PRINCIPLES.md)**
- **[📦 Creating a RAP Business Object](docs/tutorials/rap-bo-creation/README.md)** — concrete Material Master walkthrough
- **[📚 Building a RAP BO with AI](docs/tutorials/rap-bo-book-catalog/README.md)** — advanced AI-assisted Book Catalog flow
- **[🔎 Codebase Analysis with AI](docs/tutorials/codebase-analysis/README.md)** — analyze how a codebase implements a target mechanism

### 📁 Additional Resources

- **[📋 Configuration Templates](docs/templates/)** — ready-to-use MCP configs
- **[💡 Examples](docs/examples/)** — a Claude Code sub-agent for the hub; example BTP applications that use the hub live in a separate repository

## Deployment Notes

- Use the optimized build command `npm run build:mta` before pushing to SAP BTP.
- The build process in `mta.yaml` uses a custom builder with `npm ci --omit=dev` and aggressive cleanup (removal of source maps, documentation, and development tools) to achieve a small deployment footprint (**~16MB**).
- The `mta.yaml` descriptor packages both the CAP service and approuter, and automatically provisions:
  - XSUAA service (`cloud-llm-hub-auth`) for authentication
  - Destination service (`cloud-llm-hub-destination`) for destination management
  - Connectivity service (`cloud-llm-hub-connectivity`) with `ConnectorID: AA45023094B911E8B0C6F0E30A06C478` for on-premise connectivity via Cloud Connector
- Deploy with `npm run deploy`. All services are automatically bound to the application.
- **Important:** After deployment, the XSUAA service might be updated. You may need to recreate the service key (`cf create-service-key cloud-llm-hub-auth mcp`) and fetch it again using `npm run get:key`.
- For local XSUAA testing, copy `default-env.json.template` to `default-env.json` and fill in service credentials, or use `npm run update:env` to fetch credentials from the deployed application.

## Configuration & Secrets

Sensitive configuration (like LLM model names, destination names) should not be committed to Git. Instead, use an MTA Extension Descriptor:

1. Copy the template:
   ```bash
   cp docs/deployment/templates/mcp-sap-ai-core.mtaext.template .mtaext
   ```
2. Edit `.mtaext` with your real values. This file is git-ignored.
3. Build and deploy:
   ```bash
   npm run build:mta   # mbt build -t gen/mta_archives --mtar cloud-llm-hub.mtar
   npm run deploy      # deploys HDI artifacts when enabled, then deploys the MTA
   ```

### SAP access restrictions

The hub applies a single start-time policy across plain MCP, agent MCP, and scripts, for all users and destinations. It narrows the tools granted by roles and SAP authorization; it never adds permissions. Without settings, nothing is restricted.

| Environment variable | YAML key under `restrictions:` | Launch flag |
|---|---|---|
| `MCP_ALLOW_ACTIONS` | `allow-actions` | `--allow-actions` |
| `MCP_DEFAULT_ACTION` | `default-action` | `--default-action` |
| `MCP_DENY_ACTIONS` | `deny-actions` | `--deny-actions` |
| `MCP_ALLOWED_PACKAGES` | `allowed-packages` | `--allowed-packages` |
| `MCP_ALLOWED_REQUESTS` | `allowed-requests` | `--allowed-requests` |
| `MCP_DENIED_TABLES` | `denied-tables` | `--denied-tables` |
| `MCP_ALLOWED_TABLES` | `allowed-tables` | `--allowed-tables` |

Set `LLM_AGENT_RESTRICTIONS_FILE` to an optional YAML file containing the library's restriction rows. For example:

```yaml
restrictions:
  deny-actions: [Delete*]
  allowed-packages: ['$TMP', 'ZTEAM/**']
  allowed-tables: [T000]
```

List entries are comma-separated in environment variables and launch flags. YAML accepts sequences or strings. Exact allowed actions take precedence over matching denials; an allowlist implies a deny default unless `default-action: allow` is stated. Precedence is file < environment < launch parameter, independently for each row. The hub passes through launch flags only when its launcher accepts them; `npm start` uses `cds-serve`, which rejects unknown flags. Use the file or environment with `npm start` and on Cloud Foundry (via `.mtaext` or `cf set-env`). The file must exist in the deployed application's filesystem. Restart to apply changes. Invalid settings, a missing configured file, or both table lists stop startup; the start log reports restrictions and unmatched deny entries.

Package and request checks apply only to names supplied in the call: reads are not package-checked, and an object named without its package is not resolved to a package. Table lists bound table contents and free SQL alike: `GetTableContents` is checked by its table, and a `GetSqlQuery` query by every table it reads (joins, subqueries, `WITH`, `UNION`, CDS views); a query naming a table outside the lists, or one whose tables cannot be determined, is refused `table_not_allowed` before it reaches SAP. To close SQL entirely, deny the action (`MCP_DENY_ACTIONS=GetSqlQuery`). To deny saving scripts by either resource writer, use `MCP_DENY_ACTIONS=WriteResource,WriteScript` (or the prefix `Write*`). Denying only WriteResource does not deny WriteScript; with `default-action: deny`, exact-name allow lists must name WriteScript separately to admit it. An allowed package or request list refuses abapGit link and pull (`abapgit_import_not_allowed`). SAP authorization remains the boundary. Non-SAP hub tools and external MCP tools are unaffected. See the library's [Access restrictions](https://github.com/fr0ster/mcp-abap-adt/blob/main/docs/user-guide/ACCESS_RESTRICTIONS.md) for matching, syntax, and limitations.
