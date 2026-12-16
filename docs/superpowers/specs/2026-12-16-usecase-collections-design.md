# Use-case collections — design

**Status:** draft, 2026-12-16. Implementation starts after `@mcp-abap-adt/lib` 26.6.0 (guides, script library, `RunScripts`, script-only actions).

## Why

The executor's tool strategy decides how it works. Today the hub chooses the executor's tools along two axes that know nothing about the task:

- **access:** XSUAA roles mapped to exposition levels (`srv/lib/exposition.ts`) and the allow/deny lists of [access restrictions](./2026-12-07-access-restrictions-design.md);
- **task classes:** eight fixed classes in `srv/tool-classes.json`, served as catalogue resources `mcp-abap://tools/<class>` (`srv/lib/tool-catalogue-resources.ts`).

Per step, `selectStepTools` (`srv/lib/tool-selection.ts`) ranks tools by search. Nothing says "for analysing a short dump, these tools, these scripts, this guide and these hints are the useful ones". Scripts make deterministic data gathering cheap (one call, no model turns), but the model reaches for a script only when something tells it the script exists and fits.

This design adds **use cases**: records in RAG collections that name, for one kind of task, the useful tools, scripts, guides, hints and prompt parts. The executor's tool set follows the chosen use case, always inside the caller's access.

## Goals

- Use cases, guides, hints and prompt parts live in RAG collections, searchable like any other collection, in global, user and session scope.
- A use-case record references tools, tool classes, scripts, guides, hints and prompt parts **by id**; nothing is copied into it.
- The executor's tools for a step are the intersection of the caller's access, its profile's `tools` policy and the chosen use case. A use case only narrows.
- A use case may name **gathering scripts**: deterministic data collection that runs before planning (`RunScripts`), whose results land as session records the planner and analyst read.
- The library's guides and script library (26.6.0) reach the hub's collections and resources, filtered by the same access decision; the hub's own records override them (the hub owns tool guidance).
- Every reference is checked when a record is written and again whenever the tool catalogue changes (startup, library upgrade).

## Non-goals

- A second access decision. Access stays where it is: roles, exposition levels, access restrictions, the per-call check in `assertToolAllowed` (`srv/lib/tool-authorization.ts`).
- Learning use cases automatically. Writing them goes through the admin or the separate remembering process (see *Write rules*); that process is its own design.
- Dynamic script parallelism (see *Related work*).
- Changing tool texts of the library.

## Anti-goals

- A use case that widens a caller's tools.
- A reference to a tool, script, guide or hint the hub does not serve: it is refused at write, and an existing one turns the record and the hub's health to error.
- Guide or hint texts pushed into the model's context unasked: the context carries a use case's ids and short descriptions; bodies are read on demand (`rag_read`, `ReadResource`).

## Current state (facts this design builds on)

- **Collections.** `CollectionMeta` (`srv/rag-collections.ts:171-202`) has `scope: global|user|session` and `collectionKind?: knowledge|agents|task-results`. There is no collection-level instruction/information flag; the split exists only for skills (`kind: base|informational|correction`, `srv/lib/filesystem-skill.ts`).
- **Write rules.** A global collection is written only by an admin (`MCP_Admin`) over REST (`srv/lib/rag-access.ts`). `agents` is REST-only: a tool write gets `TOOL_FORBIDDEN`. User copies of `agents` are made by `copyFrom` (`srv/rag-handler.ts:497-520`) and selected per session (`agentsCollectionId`).
- **Trust.** Classes and defaults in `srv/lib/trust.ts`: system 4.8, correction 4.9, target 4.3, docs 4.2, user 3.5, session 4, global 3. Effective trust = record ?? collection ?? class.
- **Tool corpus.** Not a collection: the stores `tools-reader` / `tools-writer` (`srv/lib/tool-corpus.ts`), texts built by `baseToolText` and `buildToolDocs` (`srv/agent-manager.ts`), hub overrides in `HUB_DESCRIPTIONS` (`srv/lib/state-tools.ts`).
- **Scripts.** Resources, not collections: `HubResourceStore` (`srv/lib/hub-resource-store.ts`) keeps user scripts (owner-written) and global scripts (admin-written) in `h_resources`.
- **Profiles.** `tools` policy `all | read-only | {allow, deny}`; `effectiveProfileTools` (`srv/lib/agent-profile-tools.ts`) intersects catalogue, grants, parent and policy; nested scopes only narrow (`srv/request-session.ts`).
- **Exchange.** Task results are immutable records of the session collection `task-results` (`srv/lib/task-result-store.ts`); workers read them by reference.

## Design

### Two axes

| Axis | Decides | Lives in |
|---|---|---|
| Access | what the caller may run | roles, exposition levels, access restrictions (unchanged) |
| Use case | which of those tools, scripts and texts fit this task | use-case collections (new) |

The executor's tools for a step:

```
access(caller) ∩ profile.tools ∩ useCase.tools
```

`useCase.tools` is applied as one more nested profile-tools scope, so the existing narrowing (`runWithProfileTools`) enforces it and `assertToolAllowed` stays the final check. Without a chosen use case the step behaves as today.

### Collection kinds

`collectionKind` gains three instruction kinds:

| Kind | Holds | Default logical id |
|---|---|---|
| `usecases` | use-case records | `usecases` |
| `guides` | how to do something with given tools | `guides` |
| `hints` | short advice for one tool or step | `hints` |

Prompt parts stay in the `agents` collection (profiles are prompts); a use case references a profile by name and may add prompt parts as hints. Tools stay in the tool corpus and scripts stay resources: a use case references them by tool name, class name and script URI.

`usecases`, `guides` and `hints` are **instructions**:

- `rag_search` without `collections` does not search them (as for `agents` and `task-results`); a caller names them explicitly;
- `rag_persist` refuses them as target, and no worker tool writes them;
- they are written over REST only, like `agents`: global by an admin, a user copy by its owner (`copyFrom`, as for `agents`); a session copy does not exist;
- trust class: global records `system` (4.8), user copies `correction` (4.9), imported library guides `target` (4.3).

### Use-case record

One record per use case. Its text (title + description + when to use) is what `rag_search` matches. Its metadata:

```json
{
  "id": "dump-analysis",
  "title": "Analyse a short dump",
  "when": "The user names a runtime error, a dump id or a failing program run.",
  "profile": "executor",
  "tools": { "classes": ["read", "runtime"], "allow": ["GetDump"], "deny": [] },
  "scripts": ["mcp-abap://resource/<hex32>"],
  "gather": [{ "script": "mcp-abap://resource/<hex32>", "args": { "since": "$input.since" } }],
  "guides": ["dumps-reading"],
  "hints": ["dump-stack-first"],
  "scriptOnly": ["Debug*"],
  "requiresSession": true
}
```

- `tools`: classes from `srv/tool-classes.json` plus exact names; `deny` removes. The resolved set is a tool-name set.
- `scripts`: scripts the executor may run for this use case (listed to it with their descriptions).
- `gather`: scripts the coordinator asks the executor to run before planning (see *Gathering*). `$input.<name>` takes a value the coordinator extracted from the request; any other value is literal.
- `guides`, `hints`: ids in the guide and hint collections of the same or a wider scope.
- `scriptOnly`: tools the use case reaches only from its scripts (the debugger); requires the library's script-only actions and is applied to the script view only.
- `requiresSession`: the step runs only inside a hub session (always true when `scriptOnly` names debugger tools: one debugging slot per SAP user).

### Choosing a use case

1. The coordinator searches `usecases` (`rag_search` with the collection named) with the user's request.
2. It names the chosen use-case id in the delegate brief of each step it gives the executor, or names none.
3. The hub binds the executor run: it resolves the use case (session copy rules as for `agents`: the session's chosen collection, else global), adds the nested tools scope, filters the step's candidates (`destinationToolCandidateAllowed`) and the catalogue resources (`executorCatalogueResources`) by it, and lists the use case's scripts, guide ids and hint ids in the executor's context.
4. A brief that names an unknown or unreadable use case fails the step with a named error; it never falls back to "all tools".

The coordinator's rules for choosing stay in its prompt (no hardcoded routing).

### Gathering

For a use case with `gather`:

1. The coordinator's first step is a gathering step for the executor.
2. The executor runs the gathering scripts in one `RunScripts` call.
3. Each script's answer becomes a record of the session's `task-results` collection, as any task result.
4. The planner and the analyst read those records by reference; they call no MCP tool (the executor stays the only MCP caller).

Gathering scripts are deterministic, so their records can be replayed and compared across runs.

### Library guides and scripts (26.6.0)

- At startup and on every library upgrade the hub reads the library's guides and script library through the library's access decision (`toolAccess`) for the hub's tool set.
- Guides are written to the global `guides` collection with source `mcp:guides` and trust class `target`; library scripts become global script resources with source `mcp:script-library`.
- A hub record with the same id wins (trust `system`); the imported one stays for provenance.
- A library guide or script whose tools the hub does not serve is not imported, and the import logs it.

### Reference checks

A record is checked when written and every use case again at startup:

- every tool name exists in the hub's tool catalogue and every class in `srv/tool-classes.json`;
- every script URI resolves in `HubResourceStore` at the record's scope or wider;
- every guide and hint id resolves at the record's scope or wider;
- `scriptOnly` is used only when the library serves script-only actions.

A failed write is refused naming the missing references. A failed startup check sets the record's status to error and the hub's health to unhealthy (one system-wide failure policy); the coordinator does not see a use case in error.

### Debugger

The hub adds the library's debugger groups to the **script view only**, and only for use cases that name them in `scriptOnly`. The model never sees a debugger tool. A debugging use case requires a hub session; its scripts own the breakpoint and listener cleanup the library asks of a run.

## Phases

1. **Collections and records:** the three kinds, write rules, trust classes, record schema, reference checks, REST for admin and user copies. Testable without the library upgrade.
2. **Binding:** the coordinator's use-case id in briefs, the nested tools scope, candidate and catalogue filtering, context listing.
3. **Gathering:** gathering steps with `RunScripts` (library 26.6.0) and their records.
4. **Library imports and debugger:** guides and script library, script-only debugger.

Each phase ends with a measurement on the local hub (tokens per model, steps, correctness) against the same prompts without use cases; a phase stays only if it does not make results worse.

## Testing

- Unit: record schema, reference checks (missing tool, class, script, guide; wider-scope resolution), write refusals (tool write, `rag_persist`, non-admin global), trust classes, nested scope narrowing (a use case never widens), unknown use case in a brief.
- Integration on the local hub: a use case narrows the executor's candidates and catalogue; gathering records appear in `task-results`; a startup with a broken reference is unhealthy.
- Live on E19: one read-only use case end to end; the debugger use case only after phase 4 and only on E19.

## Related work

- **Dynamic script parallelism.** The library takes `scriptRunsParallel` and `parallelCalls` as fixed numbers when the script-run owner is built. Scripts open their SAP sessions through their own connectors, so the hub cannot meter them at connection time. Choosing the numbers from the hub's current state (process memory and CPU, active long sessions, the caller's sessions) needs the library to read them per call from the host. Its own design, after a library change.
- [Access restrictions](./2026-12-07-access-restrictions-design.md), [source trust](./2026-11-01-source-trust-design.md), [agent profiles](./2026-10-30-agent-profiles-design.md), [lib 26.5 sessions and resources](./2026-12-06-lib-26.5-sessions-resources-design.md), [unified RAG tools](./2026-10-31-unified-rag-tools-design.md).

## Open questions

1. Should the coordinator choose one use case per request or one per step?
2. Does a user copy of `usecases` replace the global collection for the session (as `agents` does) or add to it?
3. Who writes hints in practice: only the admin, or also the remembering process once it exists?
