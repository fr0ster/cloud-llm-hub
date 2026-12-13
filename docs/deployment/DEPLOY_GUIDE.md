# Deployment Guide

## Prerequisites

1. SAP BTP account with Cloud Foundry space
2. MTA Build Tool installed (`npm install -g mbt`)
3. Cloud Foundry CLI installed

## Setup

### 1. Create MTA Extension File

```bash
# Copy template
cp docs/deployment/templates/mcp-sap-ai-core.mtaext.template .mtaext

# Edit .mtaext with your actual values
# Replace all YOUR_* placeholders
```

### 2. Configure Parameters in `.mtaext`

Edit `.mtaext` and set:

- **LLM_AGENT_MODEL**: Your LLM model name (e.g., `gpt-4o-mini`, `claude-3-5-sonnet`, `deepseek-chat`)
- **LLM_AGENT_TEMPERATURE**: Unset uses the provider/model default; set a number to override; `off` explicitly omits the parameter.
- **LLM_AGENT_CLIENT_HISTORY**: `off` (default) keeps the last user message and following assistant/tool messages; `on` forwards all client messages, subject to `LLM_AGENT_HISTORY_RECENCY_WINDOW`. Only off retrieves earlier complete turns from session history RAG using `LLM_AGENT_RAG_QUERY_K` (code 5; base deployment 15). Only `off` and `on` are accepted; invalid values fail startup. See [CONFIG_USAGE](../llm-agent/CONFIG_USAGE.md).
- **LLM_AGENT_PROMPT_CACHING**: `on` (default) or `off`; `true`/`false` are aliases. Optional `LLM_AGENT_COORDINATOR_PROMPT_CACHING`, `LLM_AGENT_PLANNER_PROMPT_CACHING`, `LLM_AGENT_EXECUTOR_PROMPT_CACHING`, `LLM_AGENT_CHECKER_PROMPT_CACHING` and `LLM_AGENT_CLASSIFIER_PROMPT_CACHING` override global for each role (classifier also covers helpers). Empty inherits; invalid values fail startup. See [CONFIG_USAGE](../llm-agent/CONFIG_USAGE.md).
- **LLM_AGENT_REASONING_EFFORT** sets the deployment-wide reasoning effort. Optional `LLM_AGENT_COORDINATOR_REASONING_EFFORT`, `LLM_AGENT_PLANNER_REASONING_EFFORT`, `LLM_AGENT_EXECUTOR_REASONING_EFFORT`, `LLM_AGENT_CHECKER_REASONING_EFFORT`, and `LLM_AGENT_CLASSIFIER_REASONING_EFFORT` override it for each role. Classifier settings also cover helpers. Empty or unset role values inherit the global value. If both are empty or unset, the model uses its default. Invalid values fail startup. See [CONFIG_USAGE](../llm-agent/CONFIG_USAGE.md).
- **LLM_AGENT_MAX_TOKENS** sets an optional output token limit. Leave it unset to use the provider/model default.
- **LLM_AGENT_MCP_DESTINATION**: BTP Destination name for ABAP connection

Example:
```yaml
modules:
  - name: cloud-llm-hub-srv
    properties:
      LLM_AGENT_MODEL: "gpt-4o-mini"
      # Unset uses the provider/model default; set a number to override; off explicitly omits.
      LLM_AGENT_TEMPERATURE: ""
      LLM_AGENT_MAX_TOKENS: ""
      LLM_AGENT_MCP_DESTINATION: "DEV_ABAP_SYSTEM"
```

### SAP AI Core with foundation-models deployments

Keep the SAP AI Core service binding active. Set these MTA extension parameters
to use the running `foundation-models` deployments in your resource group:

```yaml
parameters:
  LLM_AGENT_PROVIDER: "sap-aicore-foundation"
  LLM_AGENT_RESOURCE_GROUP: "<resource-group>"
  LLM_AGENT_MODEL: "<deployed-chat-model>"
  LLM_AGENT_MODELS: "catalog"
  LLM_AGENT_RAG_TYPE: "vector"
  LLM_AGENT_EMBEDDER: "sap-ai-core"
  LLM_AGENT_EMBEDDING_MODEL: "text-embedding-3-small"
```

Use the model names from the running chat and embedding deployments. If your
extension sets `LLM_AGENT_CLASSIFIER_MODEL` or separate role models, use deployed
names from the same resource group. Leave the classifier model empty to use the
configured chat model. For keyword-only RAG, set `LLM_AGENT_RAG_TYPE` to
`in-memory` and omit the embedder settings. See the [SAP AI Core foundation-models configuration](../llm-agent/CONFIG_USAGE.md#sap-ai-core-foundation-models).

### SAP AI Core service key for an unbound deployment

If the deployment uses SAP AI Core credentials from a service key, download the
service key JSON from SAP BTP. Run the extractor from the deployment checkout,
or point `--dir` at that checkout.

```bash
node tools/add-aicore-service-key.js /path/to/service-key.json \
  --dir /path/to/deploy-checkout
```

The extractor updates only `AICORE_AUTH_URL`, `AICORE_CLIENT_ID`,
`AICORE_CLIENT_SECRET`, and `AICORE_BASE_URL` in `.env`. The Hub appends
`/oauth/token` to the authentication base URL. `tools/deploy.sh` loads the four
variables into the Cloud Foundry app environment. Keep the service key JSON and
the generated `.env` outside version control.

Set the resource group (`LLM_AGENT_RESOURCE_GROUP`) and provider
(`LLM_AGENT_PROVIDER`) in `.mtaext` as deployment settings.

## Build and Deploy

### Option 1: Using npm scripts (Recommended)

The repository already ships these — do not redefine them:

```bash
npm run build      # npx cds b
npm run build:mta  # npx mbt build -t gen/mta_archives --mtar cloud-llm-hub.mtar
npm run deploy     # deploys HDI artifacts when enabled, then deploys the MTA
```

Run `build:mta` then `deploy`. Note that `deploy` already passes `-e .mtaext`, so the extension
descriptor must exist at the repository root.

### Option 2: Manual commands

#### 1. Build the MTA archive

`mta.yaml` runs `npx cds build --production` in its `before-all` step, so a separate `cds build`
is not needed here.

```bash
mbt build -t gen/mta_archives --mtar cloud-llm-hub.mtar -e .mtaext
```

#### 2. Deploy to Cloud Foundry

```bash
bash tools/deploy-hdi-tables.sh --mtaext .mtaext
cf deploy gen/mta_archives/cloud-llm-hub.mtar -e .mtaext --abort-on-error --delete-services
```

## Troubleshooting

### Error: "property is not provided"

Make sure you:
1. Created `.mtaext` from template
2. Filled in all required values
3. Used `-e .mtaext` flag in `mbt build` command

### Error: "field not found in type mta.EXT"

Check that parameters are under `properties:` in the module section:

```yaml
modules:
  - name: cloud-llm-hub-srv
    properties:        # ← Important!
      LLM_AGENT_MODEL: "your-model"
```

## Files

- `docs/deployment/templates/*.mtaext.template` - Templates, one per scenario (committed to Git)
- `.mtaext` - Your config (NOT committed, in .gitignore)
- `mta.yaml` - MTA descriptor (committed to Git)

## Persistent RAG on HANA

User and session RAG collections (and session history) can live in SAP HANA Cloud through the
`hana-vector` provider. This is opt-in: with no HANA settings the hub behaves as before.

**1. Service.** An HDI container (`hana` service, plan `hdi-shared`) on your HANA Cloud instance. Create
it once, for example `cf create-service hana hdi-shared hdi-llm`. The MTA binds this existing container
(step 3); it does not create one.

**2. Tables.** `@mcp-abap-adt/hana-vector-rag` ships eight HDI artifacts:
- six `.hdbtable` files: `RAG_DOCUMENTS`, `RAG_COLLECTIONS`, `rag_roles`, `rag_role_assignments`,
  `rag_collection_roles`, `rag_session_bindings`;
- two `.hdbconstraint` files with their foreign keys: `rag_role_assignments_role_fk`,
  `rag_collection_roles_role_fk`.

`tools/deploy.sh` and `npm run deploy` apply the artifacts and the usage tables to the active HDI
service in the extension descriptor before deploying the new runtime. The helper starts a temporary
`@sap/hdi-deploy` app and waits for a successful deployment. Use
`bash tools/deploy-hdi-tables.sh --dry-run --mtaext <descriptor>` to preview the operation.
The vector column is fixed at `REAL_VECTOR(1536)`.

**3. `.mtaext`.** `mta.yaml` declares the resource `cloud-llm-hub-hdi` as an inactive, optional
`org.cloudfoundry.existing-service` with a placeholder `service-name`, so nothing changes by default. An
extension descriptor cannot change a resource type, so the `.mtaext` only switches the resource on and
names the existing container. Every template in `docs/deployment/templates/` carries this block
commented out:

```yaml
resources:
  - name: cloud-llm-hub-hdi
    active: true
    parameters: { service-name: "hdi-llm" }
```

Then set the backend parameters in the same `.mtaext` (`LLM_AGENT_RAG_BACKEND: "hana-vector"`,
`LLM_AGENT_SESSION_RAG_BACKEND: "hana-vector"`, `LLM_AGENT_HANA_SERVICE: "hdi-llm"`). Remove `active: true`
from the block to turn the resource off again. Staging (`cloud-llm-hub-staging-hdi`) must use a container
of its own: with a shared catalog it would restore and serve production's collections and history.

If you want the MTA to **create** the container instead of binding an existing one, that is a change to
`mta.yaml` itself, not to `.mtaext`: set the resource's `type: com.sap.xs.hdi-container` with
`parameters: { service: hana, service-plan: hdi-shared }`. The standard deploy scripts expect the
HDI service to exist before the application deploy.

**4. Secrets.** The embedder key (`LLM_AGENT_EMBEDDER_API_KEY`) is not an MTA parameter: put it in the
fork's `.env`, which `tools/deploy.sh` applies with `cf set-env`. HANA credentials come from the service
binding (`VCAP_SERVICES`), not from `.env`.

**5. Health check.** Keep the Cloud Foundry default port health check. If the first restore of collections
fails (HANA unreachable at boot), `/health` answers 503 while the hub retries in the background (30 s,
doubling to 5 min). Switching the app to an `http` health check on `/health` would turn that into a restart
loop, killing the instance that is about to recover. `mta.yaml` sets no `health-check-type`; do not add one.

Tool-corpus search failures and docs MCP query-embedding failures make `/health` return 503 `DOWN` with a content-free `toolSearch.error`. Every API route and MCP endpoint is refused until a request-driven probe of each failed store succeeds; GET/HEAD health checks report state without triggering recovery. Restore the embedder/vector backend, then retry a non-health request. Probes can verify the embedder through an open circuit breaker immediately, without waiting for a recovery timer. Tool-search query embeddings and probes retain the standard 24,000-character input cap. HTTP 429 waits for the provider's `Retry-After` (seconds or HTTP-date), or exponential backoff starting at two seconds and doubling if no valid interval is provided, then retries without an attempt cap or timeout; only the caller's abort signal cancels the wait. A 429 does not mark the hub unhealthy or count as a breaker failure; a recovery probe keeps the existing unhealthy state until it succeeds. Every non-429 failure propagates on the first provider call and marks the hub unhealthy. SAP tool stores and local skills use `fallbackOnQueryEmbeddingError: false`. Non-tool RAG keeps its composed retries and default embedding fallback. Docs MCP connection failures alone do not mark the hub unhealthy. See [Tool-search health and recovery](../llm-agent/CONFIG_USAGE.md#tool-search-health-and-recovery) for the retry policy.

The tool-search policy is supplied by llm-agent 33.1.0 / llm-agent-rag 30.11.0 composition (`retry: false`, `WaitAsTold` with `fallbackBackoffMs: 2000`) around a fresh provider, inside the shared breaker. `Retry-After` is a minimum wait and the shared quota gate may add wake-up jitter; explicit `Retry-After: 0` skips fallback backoff. OpenAI/Ollama embedders 31.0.0 make one transport attempt; non-tool RAG and document embeddings retain their retries through separate default composition. SAP AI Core still uses the hub adapter, which allows hidden SDK retries and does not forward abort signals to SDK I/O. Its composition handles surfaced rate limits and abortable quota waits, but cannot guarantee one transport attempt or cancellation of an in-flight SDK request; the adapter update is a separate task.

At startup, Qdrant tool collections must have current completion records. Zero points produce only a warning and searches return no tools. Nonempty collections must contain exactly the expected number of points for each role; a partial or oversized collection produces `ToolCorpusMissingError` and 503. Rebuild the corpus for the target configuration with `npx tsx tools/generate-tool-embeddings.ts`, then restart.

**6. Dimension and other embedders.** The shipped tables are `REAL_VECTOR(1536)`, matching
`text-embedding-3-small`. Another embedder needs regenerated DDL. Nothing stops the hub at startup over a
mismatch: the library checks the tables lazily, per store. Tables of another dimension make the collections
restore as `unavailable`, and writes are refused with `SHARED_LAYOUT_NOT_DEPLOYED`; an embedder of another
width makes every write and search fail with `INVALID_VECTOR`. There is no fallback to memory. The startup
log line `Persistent collections` shows the configured dimension. Behaviour and error codes are in
[CONFIG_USAGE.md](../llm-agent/CONFIG_USAGE.md#persistent-rag-collections).

**Postgres.** `LLM_AGENT_RAG_BACKEND: "pg-vector"` with `LLM_AGENT_PG_URL` (and optionally
`LLM_AGENT_PG_SCHEMA`) in `.mtaext`; `LLM_AGENT_PG_USER` and `LLM_AGENT_PG_PASSWORD` only in `.env`.

HANA is reachable only from Cloud Foundry, so there is no local run against it; use PGlite, Qdrant or
the in-memory providers for local work.

## Upgrading the RAG storage layout for llm-agent 35

- **Qdrant.** Startup converts Hub-managed data collections to `max_sim` multivectors before admitting
  requests. Each collection's action appears in the startup log. Restarting resumes an interrupted
  conversion. Keep other writers off the target collections during the upgrade and use a single
  runtime instance for the first start.
- **PostgreSQL.** Startup applies the package's idempotent `fragment_ordinal` migration to
  `rag_documents` in the configured schema. The Hub's database login needs permission to alter the
  table. Existing rows get ordinal `0`.
  The Hub uses the shared layout. For existing databases, after the fragment ordinal migration,
  apply `node_modules/@mcp-abap-adt/pg-vector-rag/ddl/migrations/002-ordered-created-at.sql`
  with a DDL-capable deployment user before serving session history reads. For a custom schema,
  generate the corresponding statements with the package's `orderedIndexSql(table, 'shared', schema)`.
  The two indexes support timestamp/ID keyset reads; new deployments using the updated shared-layout
  DDL already include them. The Hub does not automatically apply this ordered-read migration.
- **SAP HANA Cloud.** The deploy scripts apply the updated `RAG_DOCUMENTS.hdbtable` through HDI.
  Startup verifies `RAG_DOCUMENTS.FRAGMENT_ORDINAL` and fails if the column is missing.

The manual release step for SAP AI Core is to regenerate the precomputed tool-embeddings bundle
with real SAP AI Core access and the target configuration. Run
`npx tsx tools/generate-tool-embeddings.ts --mtaext <descriptor>` with the credentials available to
the build, or pass `--aicore-key <file>`. Verify the generated bundle matches the entire tool corpus
and include it in the release. A stale bundle on the `vector` tools backend leaves requests for SAP
ABAP destinations returning HTTP 503. See [Tool corpus and the embedding bundle](../contributors/TOOL_CORPUS.md).

## Multi-Destination Support (v2.2+)

After deployment, Cloud LLM Hub automatically discovers SAP ABAP destinations from BTP Destination Service.

### How It Works

1. Startup does **not** block on any destination — the app is ready immediately. `LLM_AGENT_MCP_DESTINATION` is only an optional "warm this first" hint (no longer privileged).
2. All SAP ABAP destinations are discovered automatically and initialized in the background (equally). The tool vectors are not computed here: `tools/deploy.sh` builds them before `mbt build`. A request to a not-yet-ready destination waits up to `LLM_AGENT_DESTINATION_INIT_WAIT_MS` (default 90s) then is served, instead of erroring.
3. The UI shows all destinations with live status indicators

### Discovery Heuristic

Destinations are included if they match:
- **ProxyType:** `OnPremise`
- **Authentication:** `BasicAuthentication`
- **Not excluded:** OData endpoints, `/srvd_a2x/` services, and technical names (`cloud-connector`, `connectivity`)

### Adding New Destinations

Simply create a new destination in BTP Destination Service with the criteria above. Cloud LLM Hub will discover it automatically (within 5 min cache TTL) — no redeployment needed.

### Per-Request Destination Override

Clients can switch destinations per request using the `X-SAP-Destination` header:

```bash
curl -X POST .../v1/chat/completions \
  -H "X-SAP-Destination: S4HANA_TST" \
  -H "Content-Type: application/json" \
  -d '{"messages": [...]}'
```

## Security

**Never commit `.mtaext`** — it contains sensitive configuration!

The `.mtaext` file is in `.gitignore` and will not be committed to Git.


## Deploy a docs MCP destination

The extension templates include a commented docs MCP block. Merge it into your extension's existing `parameters` and `resources` sections. Under the existing `cloud-llm-hub-destination` resource, `parameters.config.init_data.subaccount` creates a subaccount destination during deployment with `existing_destinations_policy: update`. Set its configurable `Name` and docs MCP endpoint `URL`; keep `Type: HTTP`, `ProxyType: Internet`, and `Authentication: NoAuthentication`.

List that same destination name in the desired comma-separated role variables: `LLM_AGENT_PLANNER_MCP`, `LLM_AGENT_EXECUTOR_MCP`, `LLM_AGENT_CHECKER_MCP`, and `LLM_AGENT_ANALYST_MCP`. Optionally set `LLM_AGENT_MCP_TRUST` to `DOCS_MCP=4.2` using your destination name. The planner role list is retained for configuration and namespace compatibility; it does not enable planner clients or planner-only discovery. Empty active role lists disable docs MCP; empty trust uses the profile/deployment `docs` default. Deploy the extension with the MTA as usual: deployment provisions the destination without manual cockpit creation. The hub resolves it through `resolveHttpDestination` and the bound destination service. Customer URLs belong only in the extension.

### External documentation MCP selection

`LLM_AGENT_MCP_SELECTION` accepts comma-separated `DEST=direct|rag|auto` entries. Empty means `auto` for every destination. Direct mode always includes connected tools permitted for the worker role and profile policy. RAG mode embeds tool names and descriptions into a separate runtime memory index and selects relevant tools alongside corpus results. Refresh replaces only that destination's index entries.

`LLM_AGENT_MCP_DIRECT_MAX` is a positive integer (default `12`); invalid values warn and use the default. Auto uses direct mode at or below this tool count and RAG above it. RAG requires the hub embedder. For example, set `LLM_AGENT_EXECUTOR_MCP=DOCS_MCP` and `LLM_AGENT_MCP_SELECTION=DOCS_MCP=auto`. Role destination lists still control access.

## SAP access restrictions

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
