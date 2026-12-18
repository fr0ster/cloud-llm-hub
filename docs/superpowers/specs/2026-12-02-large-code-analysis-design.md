# Large code analysis without context overload

Status: design, 2026-12-02. Stage 1 of
[2026-11-27-large-read-throughput-goal.md](2026-11-27-large-read-throughput-goal.md).

## Goal of this stage

The hub analyses large volumes of ABAP code — a package, a transport, a class of
hundreds of thousands of characters — and no agent's context ever holds the whole
code. A context holds what the current step needs; everything else stays in the
session RAG and travels between agents as record ids. Source code and rows asked for
verbatim leave the hub from the stored original, never retyped by a model.

Done when the measurement below holds: per LLM call the context occupancy does not
grow with the code size, and verbatim output equals the SAP tool result byte for byte.

The goal's other items — one user's requests queueing, the fixed ~17 s per call,
misread requests, the outage of 2026-11-26 — are later stages, each after a
re-measurement on the current release.

## Prerequisite

Hub on mcp-abap-adt 26 (branch `chore/mcp-abap-adt-lib-26`): core tools only, a read
buffer per long session, read envelopes with their companion tools. What lib 26 gives
and where it stops:

- `part: "size"` (bytes, lines, hash, no text) on every source read. SAP sends the
  whole source for it: it saves the model's context, not SAP's work.
- `GetObjectOutline` (`view: "kinds"`, `view: "parts"`) and `GetSourcePart` for
  `CLAS/OC`, `INTF/OI`, `PROG/P`, `PROG/I`, `FUGR/F` (and `FUGR/FF` parts). Other
  object types are read whole.
- The read buffer serves the partial reads (outline, source parts) on `304 Not
  Modified`; whole reads, RFC and envelope reads are whole.
- On a legacy system the partial reads are refused before any request; there the
  flow reads whole and relies on the wrapper below.
- Measured on an onprem system through the local hub: size plus outline of a
  448 k-character class in one step of 19 s with no source text in the model's
  context.

## Flow of an analysis

1. **Inventory.** Objects of the package or transport with their size, no text.
2. **Overview.** Per object with an outline: its outline; per source: a deterministic
   abaplint summary. Stored; the coordinator gets ids and sizes.
3. **Parts.** Outlined types are read by part; other types whole. A large result is
   stored in chunks by the wrapper.
4. **Analysis in pieces.** The coordinator splits the work into tasks by objects or
   chunk groups. Each task runs in its own executor context with its chunk ids only,
   writes findings with the chunk ids it cites, returns a short notice.
5. **Summary.** The analyst summarises from the finding records; the checker verifies
   a finding against the cited chunk quote.
6. **Delivery** as the prompt says.

## Components

### 1. Tool-result wrapper

**Where.** In front of every hub model: every MCP client the hub builds for its own
agents — the recordable and the composite client, the planner's recorder, the
LLM-only client, the user's MCP tools (browser bridge) and external MCP servers.
The raw MCP endpoint is not wrapped: its consumer's model is unknown to the hub, so
its results stay as the tool returned them (same tools, same answers).

**What.** Every result's original is kept in the result store (below) under a ref, so
any result can be delivered verbatim by `$ref`. Below the threshold the model gets
the content inline together with its ref, and the original is one record, not
indexed. At or above it the result is chunked and indexed, and the model gets only a
compact reference:

```json
{ "kind": "tool-result-ref", "ref": "<id>", "tool": "<name>",
  "size": { "chars": 447651, "lines": 9812 }, "chunks": 41,
  "outline": "<record id of the outline record>" }
```

Arguments and outline are records of their own, never inlined in the ref.

**Threshold.** Configuration (file < env < launch parameter): a default plus
per-model values. It replaces `LLM_AGENT_TOOL_RESULT_MAX_CHARS` and
`tool-result-cap.ts`, including its user-MCP exemption: the user's MCP results are
wrapped like any other.

**Reads of stored results are paged, not re-stored.** The wrapper does not store a
read of a stored result again; instead both reads page by the same budget the
wrapper uses — the reading model's threshold above, applied to the **full serialised
answer**:

- `rag_read` hands that budget to its pager (`readLoopPage` today takes a fixed
  budget and, when even its smallest page does not fit, returns the oversized page
  for an outer cap to reject — that fallback goes);
- `collection_records` gains the same pager: records in order while the serialised
  answer fits, then `next`; its count `limit` stays an upper bound the caller sets;
- the original record is read by range, never whole: `rag_read` on it pages by the
  cores — from the chunk records when they are indexed, otherwise from the core
  ranges computed by the chunker before indexing and stored with the original — so
  reading the original after a failed indexing pages exactly like reading its chunks;
- every page makes progress: a page holds at least one whole chunk (core). A chunk is never
  larger than the embedder's limit, and the start check refuses a configuration
  whose threshold is below the largest possible serialised one-chunk page — so "no
  page fits" cannot happen at run time, and is not handled by cutting.

### 2. Result store

- A protected collection kind `tool-results`, one collection per stored result,
  created in the caller's session: the id carries user and session
  (`sessionCollectionId`), and every read checks both, as for session collections.
- Readable by every agent of that session through `rag_read` / `collection_records`,
  as `task-results` is today: the read exception that lets a profile without RAG
  readers read its own task results (`ownTaskResults`) and the checker's source
  exception extend to `tool-results` of the same session. Writes only by the wrapper.
- The **original** is written first as one whole record (the source of truth) with
  the chunker's core ranges; the chunks are indexed after. An indexing failure is an error and marks the store
  unhealthy (one failure policy), the original stays readable by its ref.

### 3. Chunkers (always present, lossless)

- Units: offsets are UTF-16 code-unit offsets into the original text as the tool
  returned it (a structured result: its JSON serialisation as the tool loop sends it).
- Each chunk has a non-overlapping core range; context headers and overlap are kept
  in separate fields, never in the core. Concatenated cores equal the original;
  checked when written and again after reading the stored chunks back.
- ABAP source → abaplint blocks (class definition / implementation, METHOD, FORM,
  MODULE, FUNCTION, events), header comments with their block; a block above the
  embedder's limit is cut at statement ends.
- TSV → rows, header repeated in the header field; JSON → items; markdown →
  headings; otherwise lines.
- **Final split for every format:** any atom still above the embedder's limit — one
  statement, one JSON item, one row, one line — is cut at code-point boundaries, and
  the chunk is marked `split: "chars"`. No format fails for size.
- Override per server or `server/tool` in configuration; an unknown name is a start
  error.

### 4. Deterministic code summary

`AbapCodeSummary` (hub tool, read-only, every channel): for an object or a stored
source, the abaplint AST summary — methods with lines and branches, database
statements with tables, function and method calls, raises, inferred `NEW #` types.
No model. Statements abaplint does not parse and missing superclasses are listed in
the summary as such.

### 5. Context per task

- An executor task gets the chunk ids of its piece; reading them adds to its own
  context only. A next piece is a next task with a fresh context, not a longer one —
  the coordinator's split (prompt rule) and the delegation per piece make this the
  path; `LegacyAccumulateContextStrategy` stays inside one task.
- Before each provider call the hub knows what it is about to send: fixed parts
  (system prompt, brief, tool definitions) plus retrieved parts, estimated with a
  per-model characters-per-token ratio calibrated from real provider usage (a
  configured start value until usage exists). Retrieved parts are included by
  relevance up to the model's context length; if the fixed parts alone do not fit, the
  call ends with an honest error before it is sent. Free space is never a reason to
  add.

### 6. Coordinator rules (prompt only)

Large objects: size, outline, then the parts needed. Split analysis into tasks by
objects or chunk groups. Pass ids, never content. Read the delivery from the prompt.

## Delivery

From the user's prompt:

| Prompt | Hub | Answer |
|---|---|---|
| "Analyse the development in package Z…" | the report is written by the agents | the report |
| "… and save it as markdown in a file" | the user's file-capable MCP writes it | short notice: file, size |
| "… and save it to a RAG collection" | stored in the named (or session) collection | short notice: what, where, size |
| "… give me the source of class X" | the stored original | the original, verbatim |

**References are expanded by the hub, never by a model.** A model writes a reference
where content goes — in a tool argument for the file MCP, or in its answer — as
`{"$ref": "<id>"}`. Before the call (or before the answer leaves the hub) the hub
checks the reference belongs to the caller's user and session, rebuilds the original
from the cores, and substitutes the text. A file MCP never sees hub ids.

**Without a file-capable MCP** the hub cannot write files: the content stays stored
and the answer says so with its ref. A disconnected executor and an unknown write
outcome answer `USER_MCP_UNAVAILABLE` and `USER_MCP_OUTCOME_UNKNOWN`, as today.

**Channels.** The user's browser MCP exists only where a browser bridge exists (the
WebUI); on the agent MCP channel the client's own tools write files, and the hub
returns the original verbatim (expanded reference) for it to write. The tool set is
the same on every channel; what differs is which user MCP is connected.

## Measurement

On the PoC, before and after: analysis of a package and of `/DMO/CL_FLIGHT_LEGACY`
(448 k characters), and a verbatim source request. Per LLM call: context occupancy
(must not grow with the code size), tokens per model, wall time, chunk ids cited in
the answer; verbatim output compared with the tool result byte for byte.

## Open

- Per-handler chunkers for external MCP servers without a mapping: default by
  structure, then lines.
