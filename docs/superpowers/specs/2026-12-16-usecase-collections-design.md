# Use-case collections — design

**Status:** draft, 2026-12-16. Implementation starts after `@mcp-abap-adt/lib` 26.6.0 (guides, script library, `RunScripts`, script-only actions).

## Why

The executor's tool strategy decides how it works. Today the hub chooses the executor's tools along two axes that know nothing about the task:

- **access:** XSUAA roles mapped to exposition levels (`srv/lib/exposition.ts`) and the allow/deny lists of [access restrictions](./2026-12-07-access-restrictions-design.md);
- **task classes:** eight fixed classes in `srv/tool-classes.json`, served as catalogue resources `mcp-abap://tools/<class>` (`srv/lib/tool-catalogue-resources.ts`).

Per step, `selectStepTools` (`srv/lib/tool-selection.ts`) ranks tools by search. Nothing says "for analysing a short dump, these tools, these scripts, this guide and these hints are the useful ones". Scripts make deterministic data gathering cheap (one call, no model turns), but the model reaches for a script only when something tells it the script exists and fits.

This design adds **use cases**: records in RAG collections that name, for one kind of task, the useful tools, scripts, guides, hints and prompt parts. The executor's tool set follows the chosen use case, always inside the caller's access and the profile's policy.

## Goals

- Use cases, guides and hints live in RAG collections, global and per user, searchable like any other collection.
- A use-case record references tools, tool classes, scripts, guides, hints and a profile **by stable id**; nothing is copied into it.
- The tools of a step are the intersection of the caller's access, the profile's `tools` policy and the chosen use case. A use case only narrows, for direct calls and for scripts alike.
- A use case may name **gathering scripts**: deterministic data collection that runs before planning (`RunScripts`), each script's answer a session record the planner and analyst read.
- The library's guides and script library (26.6.0) reach the hub's collections and resources under stable ids; the hub's own entries override them (the hub owns tool guidance).
- Every reference is valid while the use case exists: checked when the use case is written, guarded when a referenced entry changes, and checked again at startup.

## Non-goals

- A second access decision. Access stays where it is: roles, exposition levels, access restrictions, the per-call check in `assertToolAllowed` (`srv/lib/tool-authorization.ts`).
- Learning use cases automatically. Writing them goes through the admin or the separate remembering process; that process is its own design.
- Dynamic script parallelism (see *Related work*).
- Changing the library's tool texts.

## Anti-goals

- A use case that widens a caller's tools, directly or from a script.
- A use case whose reference points at nothing.
- Guide or hint bodies pushed into the model's context unasked: the context carries a use case's ids and short descriptions; bodies are read on demand (`rag_read`, `ReadResource`).

## Current state (facts this design builds on)

- **Collections.** `CollectionMeta` (`srv/rag-collections.ts:171-202`) has `scope: global|user|session` and `collectionKind?: knowledge|agents|task-results`. There is no collection-level instruction/information flag; the split exists only for skills (`kind: base|informational|correction`, `srv/lib/filesystem-skill.ts`).
- **Write rules.** Writing a global collection needs `MCP_Admin` (`canWrite`, `srv/lib/rag-access.ts:87-104`). Only `agents` is additionally REST-only: a tool write gets `TOOL_FORBIDDEN` (`collectionWriteError`, `srv/lib/rag-access.ts:34-77`). A user copy of `agents` is made from the global one by `copyFrom` (`srv/rag-collections.ts:1705-1760`); a session selects one `agents` collection (`agentsCollectionId`, `srv/lib/agent-profile-source.ts:88-128`), which replaces the global one for that session.
- **Trust.** Classes and defaults in `srv/lib/trust.ts`: system 4.8, correction 4.9, target 4.3, docs 4.2, user 3.5, session 4, global 3. Effective trust = record ?? collection ?? class.
- **Tool corpus.** Not a collection: the stores `tools-reader` / `tools-writer` (`srv/lib/tool-corpus.ts`), texts built by `baseToolText` and `buildToolDocs` (`srv/agent-manager.ts`), hub overrides in `HUB_DESCRIPTIONS` (`srv/lib/state-tools.ts`).
- **Scripts.** Resources, not collections: `HubResourceStore` (`srv/lib/hub-resource-store.ts`) keeps user scripts and checkpoints (owner-written) and global scripts (admin-written) in `h_resources`. `write` mints a random URI each time; the persisted schema has no logical name, source or description (`srv/lib/resource-persistence.ts:20-40`).
- **Profiles.** `tools` policy `all | read-only | {allow, deny}`; `effectiveProfileTools` (`srv/lib/agent-profile-tools.ts`) intersects catalogue, grants, parent and policy; nested scopes only narrow (`srv/request-session.ts:83-101`). The script catalogue goes through the same check: `scriptAllowedToolNames` filters by `assertToolAllowed`, which asks `profileToolAllowed` (`srv/lib/raw-handler-registry.ts:55-123`).
- **Delegation.** `delegate_task` belongs to llm-agent and carries `worker`, `goal`, `model`, `step_id`, `context`; no structured field for anything else.
- **Exchange.** The task board stores one record per task, its final output, under the task id in the session collection `task-results`; only the session store's own capability writes there (`srv/lib/task-result-store.ts`, `srv/lib/rag-access.ts:50`).
- **MCP callers.** SAP tools run only in the executor. The user's own MCP servers are bridged to analyst, executor and checker (`srv/lib/user-mcp-bridge.ts:23`).

## Design

### Two axes

| Axis | Decides | Lives in |
|---|---|---|
| Access | what the caller may run | roles, exposition levels, access restrictions (unchanged) |
| Use case | which of those tools, scripts and texts fit this task | use-case collections (new) |

For a step with a use case `u`:

```
base    = access(caller) ∩ profile.tools
direct  = base ∩ (u.tools ∪ infra(u)) − u.scriptOnly
script  = base ∩ (u.tools ∪ u.scriptOnly ∪ resources)
```

- `infra(u)`: the tools a use case needs to work, added by resolution: `RunScript`, `RunScripts`, `GetScriptRun`, `StopScript`, `ReadResource`, `WriteResource`, `ListResources`, `DiscardResource` and `FindTools`, always, whether or not `u` names scripts (the executor writes inline scripts for any use case; the executor's rules call `FindTools` before writing a script, and `RunScript` answers through `GetScriptRun`); the RAG readers always. They are still inside `base`.
- `resources`: `ReadResource`, `WriteResource`, `ListResources`, `DiscardResource`, so a script keeps answers as resources, reads them back and discards transfers it no longer needs, as the executor's rules ask. Inside `base` too.
- `direct` is applied as one more nested profile-tools scope, so `runWithProfileTools` enforces it and `assertToolAllowed` stays the final check.
- `script` is a sibling of `direct`, not nested in it: the binding keeps `base` and, when a script run starts, enters a profile-tools scope of `script` taken from `base`. Everything a script calls runs inside that scope: the library handlers (`scriptAllowedToolNames` and `assertToolAllowed`), the hub and external tools of the recording client (`srv/lib/recording-mcp-client.ts`), and the run's policy (`runWithScriptPolicy` / `hubScriptTools.admit`). A tool in `script` but not in `direct` is therefore callable from a script and refused directly.
- Discovery follows the same split: `FindTools` ranks the tools of `script` (so the executor reads the cards of `scriptOnly` tools before writing a script), while a direct call of any of them is still refused by `direct`.
- Every script the executor starts, by URI or inline, in `RunScript` or in each item of `RunScripts`, calls only tools in `script`. The use case's script list is advice, not a permission: what a script can do is bounded by `script`, whatever its source.
- `u.scriptOnly` names tools a use case uses only from scripts (the debugger). They must already be in `base`: a use case never grants them. The debugger's tools get an exposition level (`high`, Developer) and a place in the profile policy like any other tool.

Without a use case a step behaves as today.

### Collection kinds

`collectionKind` gains three instruction kinds:

| Kind | Holds | Default logical id |
|---|---|---|
| `usecases` | use-case records | `usecases` |
| `guides` | how to do something with given tools | `guides` |
| `hints` | short advice for one tool or step | `hints` |

Prompt parts stay in the `agents` collection (profiles are prompts); a use case references a profile by name. Tools stay in the tool corpus and scripts stay resources.

Rules for the three kinds (as for `agents`):

- **Scopes:** a global collection, and per user a copy made from the global one with `copyFrom`. No session copies.
- **Selection:** a session selects one collection of each kind (`usecasesCollectionId`, `guidesCollectionId`, `hintsCollectionId`, beside `agentsCollectionId`); the selected one replaces the global one for that session. Default: the global one.
- **Writes:** REST only; a tool write gets `TOOL_FORBIDDEN`. Global needs `MCP_Admin`; a user copy is written by its owner. `rag_persist` refuses them as target.
- **Search:** `rag_search` without `collections` does not search them, as for `agents` and `task-results`; a caller names them explicitly.
- **Trust:** global records class `system` (4.8), user copies `correction` (4.9), imported library guides `target` (4.3).

### Stable script identity

The resource store gains, for script resources, a logical `name`, a `source` (`hub`, `user`, `mcp:script-library`) and a `description`. A global script is addressed by name: writing a name that exists replaces the body and keeps the URI. Use cases reference global scripts by name and user scripts by name within the owner's scope; resolution maps a name to its URI, preferring `source: hub` over the library's. A use case never stores a URI.

### Use-case record

One record per use case. Its text (title + description + when to use) is what `rag_search` matches. Its metadata:

```json
{
  "id": "dump-analysis",
  "title": "Analyse a short dump",
  "when": "The user names a runtime error, a dump id or a failing program run.",
  "profile": "executor",
  "tools": { "classes": ["read"], "allow": ["RuntimeGetDumpById"], "deny": [] },
  "scripts": ["dump-context"],
  "gather": [{ "script": "dump-context", "args": { "since": "$input.since" } }],
  "guides": ["dumps-reading"],
  "hints": ["dump-stack-first"],
  "scriptOnly": [],
  "requiresSession": true
}
```

- `profile`: an enabled worker profile of the selected `agents` collection. A step with this use case runs with this profile: `delegate_task.worker` must name it, and a different worker is refused with a named error (no use case runs under another profile's prompt or policy).
- `tools`: classes from `srv/tool-classes.json` plus exact tool names; `deny` removes exact names. No patterns.
- `scripts`: script names the executor is offered for this use case, with their descriptions.
- `gather`: scripts run before planning; each `script` must be one of `scripts`. `$input.<name>` takes a value the coordinator extracted from the request; any other value is literal.
- `guides`, `hints`: record ids in the session's selected guide and hint collections.
- `scriptOnly`: exact tool names, or patterns (`*` as the only wildcard) expanded against the tool catalogue when the record is checked; a pattern that expands to nothing is an error.
- `requiresSession`: the step runs only inside a hub session; required when `scriptOnly` names debugger tools (one debugging slot per SAP user).

### Choosing a use case

1. The coordinator searches its session's `usecases` collection (`rag_search` with the collection named) with the user's request. Whether it chooses once per request or per step is a session strategy (`useCaseChoice: per-request | per-step`): per request is the economical one (one search, fewer coordinator turns), per step the precise one (narrower tool sets, more turns). The default comes from measurement.
2. It passes the chosen id in a structured field `use_case` of `delegate_task` (an llm-agent change: the field is carried to the task and to the worker's binding). No `use_case` means no use case.
3. The hub binds the executor run: it resolves the id in the session's selected collection, applies `direct` and `script`, filters the step's candidates (`destinationToolCandidateAllowed`) and the catalogue resources (`executorCatalogueResources`) by `direct`, and lists the use case's scripts, guide ids and hint ids in the executor's context.
4. A `use_case` that does not resolve, is disabled or is in error fails the step with a named error; it never falls back to "all tools".

The coordinator's rules for choosing stay in its prompt (no hardcoded routing); `useCaseChoice` tells it which of the two it follows.

### Gathering

For a use case with `gather`:

1. The coordinator's first step is a gathering task for the executor, with the use case.
2. The executor runs the gathering scripts in one `RunScripts` call. The call answers once every script has ended, so the executor waits in that one call and the task ends after it.
3. The hub writes each script's answer as its own record of the session's `task-results` collection, through the store's own capability: id `<task id>/gather/<index>`, metadata `{ kind: 'gather-result', taskId, useCase, script, index, state }`. The task's own record lists these ids.
4. Dependent steps get the references as with any task result; the planner and the analyst read them with `rag_read` / `collection_records`.

Gathering scripts are deterministic, so their records can be replayed and compared across runs.

### Who calls MCP

The executor stays the only caller of system tools: SAP tools, external MCP servers and the user's own MCP servers. The hub's own readers (`rag_search`, `rag_read`, `collection_records`, `collections_list`, `ReadResource`, `ListResources`) are not system calls and stay open to every role as today. Phase 2 closes the two paths that still reach other roles:

- the user-MCP bridge (`srv/lib/user-mcp-bridge.ts`) serves the executor alone, not analyst and checker;
- configured external MCP servers (`srv/lib/external-mcp.ts`) are assigned to the executor alone: a configuration that assigns one to another role is refused at startup, and `clients(role)` gives no client to another role.

### Library guides and scripts (26.6.0)

- At startup and on every library upgrade the hub reads the library's guides and script library through the library's access decision (`toolAccess`) for the hub's tool set.
- Guides are written to the global `guides` collection under their library id with source `mcp:guides` and trust class `target`. Scripts are written as global script resources under their library name with `source: mcp:script-library`; re-import keeps names and URIs.
- A hub entry with the same id or name wins; the imported one stays for provenance.
- A library guide or script whose tools the hub does not serve is not imported, and the import logs it.

### Reference integrity

**On write of a use case,** refused with the missing references named, when any of these fails:

- `profile` names an enabled worker profile of the global `agents` collection (for a global use case) or of the owner's `agents` copy or the global one (for a user copy);
- every tool name and class exists in the tool catalogue and `srv/tool-classes.json`;
- every script name resolves to a resource of kind `script` at the record's scope or global; every `gather[].script` is in `scripts`;
- every guide and hint id resolves in the global collection (for a global use case) or in the owner's copy or the global one (for a user copy);
- every `scriptOnly` entry expands to at least one tool, and the library serves script-only actions.

**On selection and binding:** references resolve in the session's selected collections, which replace the global ones. When a session selects an `agents`, `usecases`, `guides` or `hints` collection, every use case of the selected `usecases` collection is checked against the selected set; a selection that leaves any of them unresolved is refused, naming them. Binding a step checks its use case again and fails the step with a named error on a miss.

**On change of a referenced entry:** discarding a script; deleting or disabling a guide, hint or profile record; deleting a whole `agents`, `guides` or `hints` collection — each is refused while a use case that could resolve against it references the entry, naming the use cases. A global entry is guarded against global use cases and every user copy of `usecases`. A user's copy of `agents`, `guides` or `hints` is guarded against that user's copy of `usecases` and against the global use cases, since a session may select the global `usecases` beside the user's copies. Replacing a script body or a record's text is allowed.

**At startup and after a library upgrade:** every use case is checked again, since the tool catalogue may have changed. A use case that fails gets status error and the hub's health turns unhealthy (one system-wide failure policy); the coordinator does not see a use case in error.

### Debugger

The hub adds the library's debugger groups with exposition `high`. A use case reaches them only through `scriptOnly`, inside `base`, in a hub session. The model never sees a debugger tool directly. The use case's scripts own the breakpoint and listener cleanup the library asks of a run.

## Phases

1. **Collections and records:** the three kinds, selection fields, write rules, trust classes, record schema, script identity, reference integrity, REST for admin and user copies. Testable without the library upgrade.
2. **Binding:** `use_case` in `delegate_task` (llm-agent), the `direct` and `script` sets, candidate and catalogue filtering, context listing; the user-MCP bridge to the executor alone.
3. **Gathering:** gathering tasks with `RunScripts` (library 26.6.0) and per-script records.
4. **Library imports and debugger:** guides and script library, script-only debugger.

Each phase ends with a measurement on the local hub (tokens per model, steps, correctness) against the same prompts without use cases; a phase stays only if it does not make results worse.

## Testing

- Unit: record schema; every reference check, including profile, script kind, `gather` ⊂ `scripts`, pattern expansion; refusals of tool writes, `rag_persist` and non-admin global writes; refusal of discarding, disabling or deleting a referenced entry or collection; refusal of a selection that breaks a use case; trust classes; `direct` and `script` never wider than `base`; a `scriptOnly` tool callable from a script, listed by `FindTools` and refused directly; an inline script and every `RunScripts` item limited to `script`; a worker that differs from the use case's profile; an unresolved `use_case`; no external or user MCP client for a role other than the executor.
- Integration on the local hub: a use case narrows the executor's candidates and catalogue; gathering writes one record per script; a startup with a broken reference is unhealthy.
- Live on an on-premise test system: one read-only use case end to end; the debugger use case only after phase 4.

## Related work

- **Dynamic script parallelism.** In the library's next release the script-run owner takes `scriptRunsParallel` (scripts of one `RunScripts` call) and `parallelCalls` (sessions of one run) as fixed numbers at construction. Each script opens its own SAP connections through the hub's `freshConnection` (`srv/lib/state-tools.ts:245`), so the hub sees every connection made but holds none waiting. Choosing the numbers per call from the hub's current state (process memory and CPU, active long sessions, the caller's sessions) needs the library to read them from the host per call. Its own design, after that library change.
- **Long calls per client.** Claude Code waits for a long `execute_step`; Codex and agy stop at about 110 s or poll the result from a subagent and spend tokens on each poll. The agent MCP channel needs a per-client interaction strategy (synchronous with progress, or asynchronous with a `get_task` that waits until a state change or a wait the client declares). Its own design; `get_task` belongs to llm-agent.
- [Access restrictions](./2026-12-07-access-restrictions-design.md), [source trust](./2026-11-01-source-trust-design.md), [agent profiles](./2026-10-30-agent-profiles-design.md), [lib 26.5 sessions and resources](./2026-12-06-lib-26.5-sessions-resources-design.md), [unified RAG tools](./2026-10-31-unified-rag-tools-design.md).

## Open questions

1. Who writes hints in practice: only the admin, or also the remembering process once it exists?
