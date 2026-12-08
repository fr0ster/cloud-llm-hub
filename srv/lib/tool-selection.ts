import type { IToolRetriever, RagResult } from '@mcp-abap-adt/llm-agent';
import { findToolsDefinition } from './find-tools';
import { stateToolNames } from './state-tool-names';
import type { SharedCorpusDoc } from './tool-corpus';
import { collectionFor } from './tool-corpus';
import { toolObjects } from './tool-objects';

export type ToolSelection = 'per-collection' | 'step-kind';

const readEnvelopeCompanions = new Set([
  'CreateReadEnvelope',
  'ExecuteReadEnvelope',
  'DiscardReadEnvelope',
  'ListReadEnvelopes',
]);

const sourcePartCompanions = new Set(['GetSourcePart', 'GetObjectOutline']);

function companionNames(names: Set<string>, needsEnvelope: boolean) {
  return new Set([
    // Selection is shared across workers; keep session state tools whenever allowed.
    ...stateToolNames(),
    ...(needsEnvelope ? readEnvelopeCompanions : []),
    ...(names.has('UpdateSourcePart') ? sourcePartCompanions : []),
  ]);
}

/** The LLM retriever receives an already permission-filtered catalogue. */
export function withToolCompanions(retriever: IToolRetriever): IToolRetriever {
  return {
    name: retriever.name,
    async retrieve(request, options) {
      const result = await retriever.retrieve(request, options);
      if (!result.ok) return result;
      const allowed = new Set(request.candidates.map(({ name }) => name));
      const names = new Set(
        result.value.names.filter((name) => allowed.has(name)),
      );
      const needsEnvelope = request.candidates.some(({ name, inputSchema }) => {
        const properties = inputSchema.properties;
        return (
          names.has(name) &&
          properties !== null &&
          typeof properties === 'object' &&
          Object.hasOwn(properties, 'envelope_handle')
        );
      });
      const companions = companionNames(names, needsEnvelope);
      // Full conversation reads must remain available independently of tool relevance.
      if (
        request.candidates.some(({ name }) => name === 'session_history_read')
      )
        companions.add('session_history_read');
      for (const { name } of request.candidates) {
        if (companions.has(name)) names.add(name);
      }
      if (names.has('RunScript') && allowed.has(findToolsDefinition.name))
        names.add(findToolsDefinition.name);
      return { ...result, value: { ...result.value, names: [...names] } };
    },
  };
}

/** Shared by production retrieval and the oracle evaluation harness. */
export function selectStepTools(
  rows: RagResult[],
  docs: SharedCorpusDoc[],
  writes: boolean | undefined,
  grantsWriteLevel: boolean,
  isAllowed: (row: RagResult) => boolean,
  kReader = 5,
  kWriter = 2,
  strategy: ToolSelection = 'step-kind',
  rankedOnly = false,
): RagResult[] {
  if (strategy === 'per-collection') writes = undefined;
  const byName = new Map(docs.map((doc) => [doc.name, doc]));
  const nameOf = (row: RagResult) =>
    String(row.metadata.id).replace(/^tool:/, '');
  const hintOf = (row: RagResult) => {
    const hint = row.metadata.readOnlyHint;
    return typeof hint === 'boolean'
      ? hint
      : byName.get(nameOf(row))?.readOnlyHint;
  };
  const allowed = rows.filter(isAllowed);
  const readers = allowed
    .filter((row) => collectionFor(hintOf(row)) === 'reader')
    .sort((a, b) => b.score - a.score)
    .slice(0, kReader);
  const writers =
    grantsWriteLevel && writes !== false
      ? allowed
          .filter((row) => collectionFor(hintOf(row)) === 'writer')
          .sort((a, b) => b.score - a.score)
          .slice(0, kWriter)
      : [];
  const found = (!grantsWriteLevel || writes !== true ? readers : []).concat(
    writers,
  );
  if (rankedOnly)
    return found
      .sort((a, b) => b.score - a.score)
      .filter(
        (row, index) =>
          found.findIndex((other) => nameOf(other) === nameOf(row)) === index,
      );
  const objects = new Set(
    writers.map((row) => toolObjects[nameOf(row)]).filter(Boolean),
  );
  const names = new Set(found.map(nameOf));
  const addAllowed = (doc: SharedCorpusDoc) => {
    if (names.has(doc.name)) return;
    const row: RagResult = {
      text: doc.text,
      score: 0,
      metadata: {
        id: doc.id,
        name: doc.name,
        exposition: doc.exposition,
        readOnlyHint: doc.readOnlyHint,
      },
    };
    if (isAllowed(row)) {
      found.push(row);
      names.add(doc.name);
    }
  };
  for (const doc of docs) {
    if (toolObjects[doc.name] && objects.has(toolObjects[doc.name]))
      addAllowed(doc);
  }
  // Companion tools are included even when they were not retrieved.
  // Check the complete selection, including reads added by writer expansion.
  const companions = companionNames(
    names,
    found.some((row) => byName.get(nameOf(row))?.acceptsEnvelopeHandle),
  );
  for (const doc of docs) {
    if (companions.has(doc.name)) addAllowed(doc);
  }
  if (names.has('RunScript'))
    addAllowed({
      id: 'tool:FindTools',
      name: findToolsDefinition.name,
      text: findToolsDefinition.description,
      exposition: 'readonly',
      readOnlyHint: true,
      cached: false,
    });
  return found.filter(
    (row, index) =>
      found.findIndex((other) => nameOf(other) === nameOf(row)) === index,
  );
}
