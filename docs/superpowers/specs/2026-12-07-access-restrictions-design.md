# Access restrictions: the hub configures and applies the library's lists

Status: draft for review (round 3).

## 1. What the library offers

`@mcp-abap-adt/lib` (26.x) narrows what a caller can do with start-time
settings. A setting only takes away; with none set, nothing is restricted and
SAP's authorization decides.

| Setting | Library env | Library YAML (`restrictions.*`) |
|---|---|---|
| Allowed actions | `MCP_ALLOW_ACTIONS` | `allow-actions` |
| Default action | `MCP_DEFAULT_ACTION` | `default-action` |
| Denied actions | `MCP_DENY_ACTIONS` | `deny-actions` |
| Allowed packages | `MCP_ALLOWED_PACKAGES` | `allowed-packages` |
| Allowed requests | `MCP_ALLOWED_REQUESTS` | `allowed-requests` |
| Denied tables | `MCP_DENIED_TABLES` | `denied-tables` |
| Allowed tables | `MCP_ALLOWED_TABLES` | `allowed-tables` |

Only the library's own binaries read these. An embedder passes them as
options:

- `readAccessRestrictions(argv, env, yaml)` (`@mcp-abap-adt/lib/config`)
  reads all rows (argv beats env beats YAML, row by row) into
  `AccessRestrictions { deniedActions, allowedActions?, defaultAction?, lists }`;
  a malformed entry throws `ParameterRefusal` naming the form. (A list
  entry's refusal names its place; an enum row such as `MCP_DEFAULT_ACTION`
  may quote the given text. These settings hold no secrets.)
- Tool set: `withoutDenied(groups, deniedActions, policy)` (root export)
  removes denied tools and compact values from handler groups;
  `HandlerExporterOptions` takes `deniedActions` and the `ToolActionPolicy`
  (`allowedActions`, `defaultAction`) itself.
- Call checks: `accessChecksFor(lists)` gives the `IAccessChecks` strategy
  (none when no call-time list is set). `BaseMcpServer` /
  `EmbeddableMcpServer` and `HandlerExporter` take it as `accessChecks`.
- abapGit: `abapGitRestrictions: { packages, requests }` (exporter and
  server); with an allowed-packages or allowed-requests entry, link and pull
  are refused `abapgit_import_not_allowed`.

What the call checks do **not** cover (library, ACCESS_RESTRICTIONS.md):
package and request lists check the package / request a call names — reads
are not checked, and a call that names no package is not resolved to its
object's package. Table lists check the table a data tool names; they do not
parse SQL: `GetSqlQuery` must be denied (`MCP_DENY_ACTIONS=GetSqlQuery`) for
a table list to bound what is read. The hub serves the full data tools, so
the docs say this next to the settings.

Today the hub passes none of them: on every channel only the hub's roles and
SAP's authorization limit a call.

## 2. Settings in the hub

The hub reads the same rows with the library's own reader, so names, syntax
and refusals are the library's:

- **Config file (base):** an optional YAML file with a `restrictions:` section
  in the library's format. Its path comes from `LLM_AGENT_RESTRICTIONS_FILE`.
  It is loaded with `loadYamlConfig(table, path)` over the access rows only;
  a path given whose file does not exist stops the start (the library's
  `readConfigFile` template-writing behaviour is not used). Unset: no file
  layer.
- **Environment:** the library's `MCP_*` names above (on CF: `.mtaext` / `cf
  set-env`, like `MCP_RESOURCE_MAX_MB`).
- **Launch parameters:** the hub passes `process.argv.slice(2)` to the reader,
  so the library's flags (`--deny-actions …`) apply where the hub is started
  by a launcher that passes them through. `npm start` runs `cds-serve`, which
  refuses unknown flags; there, and on CF, the file and the environment are
  the ways to set them. No new launcher in this PR.

Precedence: config file < environment < launch parameter, row by row.

Read once at startup (`srv/lib/access-restrictions.ts`, one module, cached).
A malformed entry, a missing configured file, or denied tables together with
allowed tables stops the hub's start with the library's words (fail closed).

The start log carries `accessStartLine(restrictions, unmatched, tree)`: what
is restricted and which deny entries matched no tool.

One set for the whole hub: every channel, user and destination.

## 3. Where the hub applies them

### 3.1 The catalog: one allowed-name set

The hub's tool catalog is not only the library's groups: data tools, extra
reads and the stateful tools are added after the groups
(`tool-exposition-map.ts`), and the cloud-local tools (`CLOUD_LOCAL_TOOLS`,
e.g. `GetDumpSection`) are hub-implemented but read SAP through library
tools.

So the policy is applied once to the **final** catalog, not only to groups:
`allowedToolNames()` (in `access-restrictions.ts`) builds one
`CatalogGroup extends BaseHandlerGroup` (the library's `withoutDenied`
filters only `BaseHandlerGroup` instances and passes any other
`IHandlerGroup` through unchanged) holding a `HandlerEntry` per SAP catalog
name — library groups, the entries added after them, the stateful tools and
the cloud-local tools (their `ToolDocInput` converted to a `toolDefinition`
with a handler that is never called) — runs `withoutDenied` over it with the
policy, and keeps the surviving names. A test pins that `deny-actions=*`
leaves none (so a silently unfiltered group is caught). A cloud-local tool
is also removed when a library tool it calls is removed (`GetDumpSection` ↔
`RuntimeGetDumpById`); each cloud-local tool declares the library tools it
calls (`CLOUD_LOCAL_TOOLS[].calls`).

Every listing and dispatch path consults that set:

- **tools/list** (plain MCP and agent MCP, including the adapter's own
  additions such as `GetDumpSection`) lists only allowed names.
- **Tool retrieval — the corpus is not changed.** The corpus (embeddings
  bundle, Qdrant points and corpus hash, `getSharedCorpusDocs()`) is built
  from an **unrestricted** exporter configuration
  (`corpusExporterConfig()`, today's `getHandlerExporterConfig()` without
  restriction options), so `be.text === d.text`, the corpus hash and the
  point count keep matching under any restriction. Runtime exporters (§ below)
  use the restricted configuration; the two are separate functions.
  Allowed tools' texts may still mention a denied companion (workflow
  hints); a call of it is refused at dispatch.
- **Tool retrieval — restriction before the caps.** The hub's step selection
  (`selectStepTools`) already drops rows through `isAllowed` before it takes
  `kReader` / `kWriter`; `isAllowed` also drops names outside the allowed set.
  The fetch sizes (`overFetchK`, `readerFetchK`, `writerFetchK`) grow by the
  number of denied catalog names, so denied hits cannot take the places of
  allowed ones: after dropping them at least as many allowed hits remain as
  before, unless the corpus has none. The `toolsRag` given to the library's
  retriever (`setToolsRag`) is that `ExpositionFilteringRag`, so its results
  are already restricted with the reader and writer budgets and the
  companions kept; no further wrapper trims them. `withToolCandidateFilter`
  (today `destinationToolCandidateAllowed`) also drops denied names from the
  candidates.
- **Dispatch:** a call of a name outside the set is refused before anything
  is sent — plain MCP tools/call, agent direct calls, cloud-local dispatch
  (`agent-manager.ts`, before `RuntimeGetDumpById` is reached), and the
  stateful tools.
- **Registries and runtime exporters** also filter, so the library never
  holds a denied handler at run time: `policyHandlerRegistry` and
  `rawHandlerRegistry` (`raw-handler-registry.ts`) wrap their groups in
  `withoutDenied`; every runtime `HandlerExporter` gets `deniedActions`,
  `allowedActions`, `defaultAction` (the restricted
  `getHandlerExporterConfig()` for agents' calls, `bindingExporterOptions()`
  for scripts). `stateToolDocs()` and `state-tool-names.ts` keep the
  unrestricted list (they feed the corpus and the name classification); the
  allowed set decides whether a stateful tool is listed or called. A
  script's call of a denied tool answers the library's "not a tool of this
  channel".

### 3.2 Call checks (packages, requests, tables)

`accessChecksFor(lists)` is built once and passed as `accessChecks` to every
library server or exporter that runs a SAP handler:

- the per-request `EmbeddableMcpServer` (`srv/mcp-manager.ts`, plain MCP);
- the read-envelope dispatcher `ReadDispatcher` (`srv/lib/agent-read-server.ts`,
  a `BaseMcpServer`): calls with an `envelope_handle` on agents and plain MCP
  go there, and the library checks such a read when it is recorded in the
  envelope;
- `getHandlerExporterConfig()` (agents' direct calls) and
  `bindingExporterOptions()` (scripts: a run's calls go through the binding's
  entries).

A refused direct call answers the library's refusal like any tool error and
the journal records it as failed. A refused call inside a script is returned
to the script as `isError`; inner script calls are not journaled (the hub's
rule), so only the outer RunScript / GetScriptRun is.

### 3.3 abapGit

`abapGitRestrictions: { packages: lists.allowedPackages !== undefined,
requests: lists.allowedRequests !== undefined }` to the `EmbeddableMcpServer`
and to the binding's exporter (`includeAbapGit: true`).

### 3.4 Unchanged

- Hub tools that do not reach SAP (RAG, agent MCP, session tools, external
  MCP servers) are outside the library's lists.
- Role checks (`tool-authorization.ts`) stay: a restriction narrows within
  what a role allows, never adds.

## 4. Tests

- `access-restrictions.test.ts`: precedence file < env < argv per row;
  malformed entry, missing configured file, denied+allowed tables throw at
  load; nothing set → every name allowed, no checks, no abapGit signal.
- Catalog: `Delete*`, an exact name, an allow-list with
  `defaultAction: deny`, a data tool, a stateful tool, `GetDumpSection` and
  `RuntimeGetDumpById` (removing the latter removes the former) — the allowed
  set holds exactly the expected names.
- Listing and selection: tools/list on plain MCP and agent MCP lacks a denied
  name; the corpus docs and their hash are unchanged by a restriction; with
  denied tools outscoring allowed ones, step selection still returns
  `kReader` / `kWriter` allowed tools and their companions.
- `CatalogGroup`: `deny-actions=*` leaves no name.
- Dispatch: plain MCP tools/call, an agent direct call, `GetDumpSection` and a
  script's `mcp.call` of a denied tool are refused, nothing sent (fake
  connection).
- Call checks: with an allowed-packages entry a create elsewhere is refused on
  plain MCP, an agent call and a script call; with an allowed-tables entry a
  `GetTableContents` of another table is refused directly and through an
  envelope (`ReadDispatcher`).
- Live (local hub, test system, own package): `MCP_ALLOWED_PACKAGES=$TMP` — a
  create in `$TMP` passes, elsewhere refused; `MCP_DENY_ACTIONS=Delete*` —
  the delete tools are gone from tools/list.

## 5. Docs

- README / deployment docs: the settings, the file variable, the limits from
  §1 (reads not package-checked; deny `GetSqlQuery` with a table list), a
  link to the library's ACCESS_RESTRICTIONS.md, commented `.mtaext` lines.
- CHANGELOG: Added.

## 6. Out of scope

- Restrictions per role or per destination (proposals: role → tools in
  config, roles per destination) — they would pick one restriction set per
  request; this spec gives the single set they would extend.
- A launcher in front of `cds-serve` for launch parameters.
- A settings UI.
