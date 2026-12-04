import { z } from 'zod';
import { isReadOnlyTools, profileToolAllowed } from '../request-session';
import { collectionAddress } from './collection-address';
import {
  allowsReadOnlyEffect,
  isDialogueRagWorker,
  isDialogueResultReader,
} from './dialogue-rag-scope';
import { collectionTrustArgs, recordTrustArgs } from './trust-guard';

const session = z
  .string()
  .min(1)
  .describe(
    'Live caller-owned session key; may also come from header or cookie',
  )
  .optional();
const collection = z
  .string()
  .min(1)
  .describe('Existing collection name or physical id');
const offset = z.number().int().nonnegative().optional();
const enabled = z.boolean();

export const ragMcpSchemas = {
  rag_persist: z
    .object({
      session,
      collection,
      records: z.array(z.string().min(1)).optional(),
      name: z.string().min(1),
    })
    .strict(),
  collection_set_trust: collectionTrustArgs
    .extend({ session, collection })
    .strict(),
  record_set_trust: recordTrustArgs
    .extend({ session, collection, record: z.string().min(1) })
    .strict(),
  collection_create: z
    .object({
      session,
      name: z.string().min(1),
      scope: z.enum(['user', 'session']),
    })
    .strict(),
  collection_delete: z.object({ session, collection }).strict(),
  record_add: z
    .object({
      session,
      collection,
      record: z.string().min(1).describe('Exact document id').optional(),
      text: z.string().min(1).describe('Full record text, preserved verbatim'),
      title: z.string().describe('Record title').optional(),
      source: z.string().describe('Attribution only; no URL fetch').optional(),
    })
    .strict(),
  record_update: z
    .object({
      session,
      collection,
      record: z.string().min(1).describe('Exact document id'),
      text: z.string().min(1).describe('Full record text, preserved verbatim'),
      title: z.string().describe('Record title').optional(),
      source: z.string().describe('Attribution only; no URL fetch').optional(),
    })
    .strict(),
  record_delete: z
    .object({
      session,
      collection,
      record: z.string().min(1).describe('Exact document id'),
    })
    .strict(),
  rag_search: z.object({
    session,
    query: z.string().min(1),
    collections: z.array(collection).optional(),
    k: z.number().int().min(1).default(8),
  }),
  rag_read: z.object({
    session,
    collection,
    id: z.string().min(1),
    offset,
    limit: z
      .number()
      .int()
      .min(1)
      .max(32000)
      .default(32000)
      .describe(
        'Number of text characters to return from offset (a page size, not a line or record count). Omit it to get the default page; continue from next.',
      ),
  }),
  session_history_read: z
    .object({
      session,
      cursor: z
        .string()
        .min(1)
        .optional()
        .describe('Opaque next cursor from the previous page'),
    })
    .strict(),
  collections_list: z.object({ session }),
  collection_set_enabled: z.object({ session, collection, enabled }),
  collection_records: z.object({
    session,
    collection,
    offset,
    limit: z.number().int().min(1).max(200).default(50),
  }),
  record_set_enabled: z.object({
    session,
    collection,
    id: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    uploadId: z.string().optional(),
    enabled,
  }),
};
export {
  type CollectionAddress,
  collectionAddress,
} from './collection-address';

const logicalName = z.string().regex(/^(?!.*__)[a-z0-9][a-z0-9_-]*$/);
const sessionName = logicalName.describe(
  'Logical collection name in this session only',
);
export const workerRagSchemas = {
  ...ragMcpSchemas,
  session_history_read: ragMcpSchemas.session_history_read.omit({
    session: true,
  }),
  collection_create: z.object({ name: sessionName }).strict(),
  record_add: ragMcpSchemas.record_add
    .omit({ session: true })
    .extend({ collection: sessionName }),
  record_update: ragMcpSchemas.record_update
    .omit({ session: true })
    .extend({ collection: sessionName }),
  record_set_enabled: ragMcpSchemas.record_set_enabled
    .omit({ session: true })
    .extend({ collection: sessionName })
    .strict(),
};
export const coordinatorRagSchemas = {
  ...ragMcpSchemas,
  session_history_read: ragMcpSchemas.session_history_read.omit({
    session: true,
  }),
  rag_read: ragMcpSchemas.rag_read
    .omit({ session: true })
    .extend({ collection: collectionAddress })
    .strict(),
  collection_records: ragMcpSchemas.collection_records
    .omit({ session: true })
    .extend({ collection: collectionAddress })
    .strict(),
  rag_search: ragMcpSchemas.rag_search
    .omit({ session: true })
    .extend({ collections: z.array(collectionAddress).optional() })
    .strict(),
  collections_list: z.object({}).strict(),
  rag_persist: z
    .object({
      from: collectionAddress.extend({
        scope: z.literal('session'),
        collection: sessionName,
      }),
      to: collectionAddress.extend({
        scope: z.literal('user'),
        collection: logicalName.describe(
          'Logical collection name belonging to the caller',
        ),
      }),
      records: z.array(z.string().min(1)).optional(),
    })
    .strict(),
};
export function ragSchema(name: RagMcpTool, role?: 'worker' | 'coordinator') {
  return role === 'worker'
    ? workerRagSchemas[name]
    : role === 'coordinator'
      ? coordinatorRagSchemas[name]
      : ragMcpSchemas[name];
}
export function dialogueRagToolAllowed(
  name: RagMcpTool,
  role?: 'worker' | 'coordinator',
) {
  if (role === 'coordinator')
    return ragToolEffect(name) === 'read' || name === 'rag_persist';
  if (role === 'worker')
    return (
      ragToolEffect(name) === 'read' ||
      [
        'collection_create',
        'record_add',
        'record_update',
        'record_set_enabled',
      ].includes(name)
    );
  return name !== 'rag_persist';
}
export function ragDescription(
  name: RagMcpTool,
  role?: 'worker' | 'coordinator',
) {
  if (name === 'session_history_read') return ragDescriptions[name];
  if (role === 'coordinator')
    return name === 'rag_persist'
      ? 'Copy from an explicit session address to an explicit user address, creating the target. Omitted records selects all enabled records; idempotent by record id.'
      : ragDescriptions[name] +
          ' Use explicit scope and logical collection names; global includes @skills and is read-only. No scope fallback.';
  if (role === 'worker') {
    const descriptions: Partial<Record<RagMcpTool, string>> = {
      collection_create:
        'Create a collection idempotently with a logical name in your own session.',
      record_add:
        'Add one unchunked text record to an existing collection of your own session. Optional record is an exact id; existing ids fail with RECORD_EXISTS. source is attribution only, no URL fetch. Maximum UTF-8 JSON arguments: 10 MiB.',
      record_update:
        'Replace full record text in an existing collection of your own session; retain omitted title/source. No URL fetch. Maximum UTF-8 JSON arguments: 10 MiB.',
      record_set_enabled:
        'Enable or disable a record by id or all chunks of a source upload in your own session. Requires write permission.',
    };
    const description =
      descriptions[name] ??
      ragDescriptions[name] +
        ' Read results label collections session/name, user/name or global/name; bare read names retain session-first resolution.';
    return (
      description +
      ' Results stay in the session; the coordinator decides where to keep them.'
    );
  }
  return ragDescriptions[name];
}
export type RagMcpTool = keyof typeof ragMcpSchemas;
export const ragToolNames: RagMcpTool[] = [
  'rag_persist',
  'collection_set_trust',
  'record_set_trust',
  'collection_create',
  'collection_delete',
  'record_add',
  'record_update',
  'record_delete',
  'rag_search',
  'rag_read',
  'session_history_read',
  'collections_list',
  'collection_set_enabled',
  'collection_records',
  'record_set_enabled',
];
const workerScope =
  ' Dialogue workers write only session collections; the coordinator persists them to user collections.';
const writeConditions =
  ' Eligible user/session knowledge collections; existing global mutations require MCP_Admin where REST resolves them; agents collections are excluded. Requires a live caller-owned session (argument or x-clh-session). Maximum UTF-8 JSON arguments: 10 MiB.';
export const ragDescriptions: Record<RagMcpTool, string> = {
  rag_persist:
    'Copy records verbatim from a collection of this session into a user collection, creating it if missing. collection: the source session collection where a worker stored the records (see collections_list); name: the target user collection. Coordinator only; idempotent by record id. Omitted records selects all enabled records.',
  collection_set_trust:
    'Set global informational source trust (0 to 5, one decimal). MCP_Admin required; @skills addresses informational skills.',
  record_set_trust:
    'Set global informational record trust; null clears the override. MCP_Admin required; @skills records are skill ids (front-matter id, else directory, else <source>/<name>).',
  collection_create:
    'Create a user/session knowledge collection idempotently.' +
    workerScope +
    writeConditions,
  collection_delete: `Delete a collection.${writeConditions}`,
  record_add:
    'Add one unchunked text record, optionally with an exact caller-chosen record id (existing ids fail with RECORD_EXISTS); source is attribution only, no URL fetch.' +
    workerScope +
    writeConditions,
  record_update:
    'Update one record: replace the full text, retaining omitted title/source; source is attribution only, no URL fetch.' +
    workerScope +
    writeConditions,
  record_delete: `Delete one record by exact document id.${writeConditions}`,
  rag_search:
    'Search enabled RAG collections, optionally narrowed by collections. Return up to k hits with full record text and a note for every unavailable collection.',
  rag_read:
    'Read one RAG record by exact id, paged by characters: omit limit for a full page and follow next until it is absent. Disabled content exposes attributes and a reason only.',
  session_history_read:
    "Read the whole current session conversation in chronological order: every user and assistant turn with its time. The Relevant History in your prompt is only a selection of turns, so an answer that depends on the whole conversation or its order (what was asked first, everything done, a summary) is wrong without this read. Start with {} and pass next as cursor until next is absent. Only the caller's own session is read.",
  collections_list:
    'List readable collections and their effective session enablement. Supply {} when using the current session.',
  collection_set_enabled:
    'Enable or disable a collection for this session only.',
  collection_records:
    'List a page of record attributes and visible titles in a collection.',
  record_set_enabled:
    'Enable or disable a record by id or all chunks of a source upload. Requires write permission.',
};

export function isRagTool(name: string): name is RagMcpTool {
  return ragToolNames.some((candidate) => candidate === name);
}
/** Knowledge effects retain the target's existing ownership/admin checks. */
const ragToolEffects = {
  rag_persist: 'knowledge',
  collection_set_trust: 'write',
  record_set_trust: 'write',
  collection_create: 'knowledge',
  collection_delete: 'knowledge',
  record_add: 'knowledge',
  record_update: 'knowledge',
  record_delete: 'knowledge',
  rag_search: 'read',
  rag_read: 'read',
  session_history_read: 'read',
  collections_list: 'read',
  collection_set_enabled: 'knowledge',
  collection_records: 'read',
  record_set_enabled: 'knowledge',
} as const satisfies Record<RagMcpTool, 'read' | 'knowledge' | 'write'>;

export function ragToolEffect(name: RagMcpTool) {
  return ragToolEffects[name];
}
export function isRagWriteTool(name: string): boolean {
  return isRagTool(name) && ragToolEffect(name) !== 'read';
}
export function isRagToolExposed(
  name: RagMcpTool,
  coordinator = false,
): boolean {
  return (
    dialogueRagToolAllowed(
      name,
      coordinator
        ? 'coordinator'
        : isDialogueRagWorker()
          ? 'worker'
          : undefined,
    ) &&
    (profileToolAllowed(name) || isDialogueResultReader(name)) &&
    (!isReadOnlyTools() || allowsReadOnlyEffect(ragToolEffect(name)))
  );
}
export function eligibleRagTools(coordinator = false): RagMcpTool[] {
  return ragToolNames.filter((name) => isRagToolExposed(name, coordinator));
}
export function buildRagToolSchemas(coordinator = false) {
  const role = coordinator
    ? 'coordinator'
    : isDialogueRagWorker()
      ? 'worker'
      : undefined;
  return eligibleRagTools(coordinator).map((name) => ({
    type: 'function' as const,
    function: {
      name,
      description: ragDescription(name, role),
      parameters: z.toJSONSchema(ragSchema(name, role), { io: 'input' }),
    },
  }));
}
