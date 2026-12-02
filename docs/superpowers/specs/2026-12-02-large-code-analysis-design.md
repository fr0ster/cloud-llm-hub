# Large code analysis without context overload

Status: design, 2026-12-02. Goal: [2026-11-27-large-read-throughput-goal.md](2026-11-27-large-read-throughput-goal.md).

## Goal

The hub analyses large volumes of ABAP code — a package, a transport, a class of
hundreds of thousands of characters — and no agent's context ever holds the whole
code. A context holds what the current step needs; everything else stays in the
session RAG and travels between agents as record ids.

Delivery of the result is secondary and follows the user's prompt (below).

## What exists

- mcp-abap-adt 26 (hub branch `chore/mcp-abap-adt-lib-26`): `part: "size"` on every
  source read (bytes, lines, hash, no text); `GetObjectOutline` with `view: "kinds"`
  and `view: "parts"` (elements with their interfaces and part addresses);
  `GetSourcePart` (one element's lines); a read buffer per long session that answers a
  repeated partial read from SAP's `304 Not Modified`; read envelopes.
  Measured on an onprem system through the local hub: size plus outline of a
  448 k-character class in one step of 19 s, no source read.
- Session RAG with session-scoped collections, `rag_read` / `collection_records` on
  every channel, history in a session collection.
- Agents exchange results by record id; the checker verifies
  cited records, it does not redo the work.
- `srv/lib/tool-result-cap.ts` rejects a result above `LLM_AGENT_TOOL_RESULT_MAX_CHARS`
  (default off). This design replaces it.
- MCP itself has no RAG and no retyping problem: the fix lives in the hub.

## Flow of an analysis

1. **Inventory.** Objects of the package or transport with their size
   (`part: "size"`), no text. A few TSV lines.
2. **Overview.** Per object its outline (`kinds`, `parts`) and a deterministic
   abaplint summary (methods, database access, calls, raises, branches per method).
   Stored in the session RAG; the coordinator gets ids and sizes.
3. **Parts.** Code is read by part (`GetSourcePart`) or whole; a large result goes to
   the session RAG in chunks (below). Repeated reads come from the read buffer.
4. **Analysis in pieces.** The coordinator splits the work by objects or chunk groups.
   Each executor sees only its chunks, writes its findings to the RAG with the chunk
   ids it cites, and returns a short notice.
5. **Summary.** The analyst summarises from the finding records, not from the code.
   The checker verifies findings against the cited chunk quote.
6. **Delivery** as the prompt says.

## Components

### 1. Tool-result wrapper (hub)

One wrapper around every MCP tool call (mcp-abap-adt and external MCP) decides:

- **inline** — the result fits;
- **stored** — the result goes to a new session collection in chunks; the model gets
  `{ kind: "tool-result-ref", collection, callId, size: { chars, lines }, outline,
  source: { tool, arguments } }`.

The threshold is configuration (file < env < launch parameter): a default plus
optional per-model values; the upper bound is the reading model's context length
against its real provider-reported occupancy. No truncation anywhere: a stored result
is whole.

Replaces `tool-result-cap.ts` and `LLM_AGENT_TOOL_RESULT_MAX_CHARS`.

### 2. Chunkers (always present, lossless)

- ABAP source → abaplint: top-level blocks (class definition / implementation,
  METHOD, FORM, MODULE, FUNCTION, events); header comments travel with their block;
  a large block or code without structure is cut at statement ends.
- TSV → rows with the header repeated; JSON → items; markdown → headings.
- Otherwise → lines; an unsplittable line above the embedder limit is cut by
  characters and marked.
- Every chunk keeps its own non-overlapping core range; concatenated cores equal the
  original byte for byte (checked on every write). Size-based chunks add a small
  overlap only to the embedded text; structural chunks get a context header
  (object, include, block).
- Override per server or `server/tool` in configuration; an unknown name is a start
  error; a chunker failing on its input is an error, never a silent switch.

### 3. Deterministic code summary (tool)

`AbapCodeSummary` (hub tool, read-only): for a stored source or an object, the
abaplint AST summary — methods with lines and branches, database statements with
tables, function and method calls, raises, inferred `NEW #` types. Runs without a
model. Known gaps of abaplint (RAP and test syntax it does not parse, missing SAP
superclasses) are reported as such in the summary, never hidden.

### 4. Coordinator rules (prompt, no hard-coded flow)

- Large objects: size, then outline, then the parts needed; never the whole source
  into a context to analyse it.
- Split analysis by objects or chunk groups; pass collection and record ids, never
  content.
- The delivery the prompt asks for (answer, file, RAG collection) is read from the
  prompt.

### 5. Context limit by relevance

What enters a context is decided by relevance; the model's context length is only
the upper bound. Free space is never a reason to add.

## Delivery

From the user's prompt:

| Prompt | Hub | Answer |
|---|---|---|
| "Analyse the development in package Z…" | the report is written by the agents | the report |
| "… and save it as markdown in a file" | written through the user's file-capable MCP, the stored content passed by id | short notice: file, size |
| "… and save it to a RAG collection" | stored in the named (or session) collection | short notice: what, where, size |

Without a file-capable MCP the hub cannot write files: the report stays in the
session RAG and the answer says so honestly, with its id. Source code or rows asked
for verbatim go out from the stored original, never retyped by a model.

## Measurement

On the PoC, before and after: package analysis and `/DMO/CL_FLIGHT_LEGACY`
(448 k characters). Per LLM call the context occupancy (it must not grow with the code
size), tokens per model, wall time, and whether the answer cites chunk ids.

## Not in scope

Separate items after a re-measurement on the current release: one user's requests
queueing, the fixed ~17 s per call, misread requests, the outage of 2026-11-26.

## Open

- Where per-handler chunkers live for external MCP servers without a mapping (default:
  structure, then lines).
- llm-agent per-run collections ("attach a collection to the calling pipeline") —
  needed only if executors cannot read their own stored results through the session
  RAG tools.
