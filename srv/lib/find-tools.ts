import { dirname, join } from 'node:path';
import {
  type HandlerEntry,
  outputJsonSchema,
  type SapEnvironment,
  scriptEligible,
  type ToolArgs,
  type ToolResultLike,
} from '@mcp-abap-adt/lib/handlers';
import type { McpTool, RagResult } from '@mcp-abap-adt/llm-agent';
import { z } from 'zod';

const libDist = dirname(require.resolve('@mcp-abap-adt/lib'));
// Reuse the library's registration projection, which is not on its public barrel.
const {
  servedDefinition,
  variantOfEnvironment,
}: typeof import('@mcp-abap-adt/lib/dist/lib/variantToolSet') = require(
  join(libDist, 'lib/variantToolSet.js'),
);

export const findToolsDefinition = {
  name: 'FindTools',
  description:
    'Finds script-callable session tools for one sub-need, with arguments and answer shapes.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object' as const,
    properties: {
      query: { type: 'string' as const, description: 'One sub-need in words.' },
    },
    required: ['query'],
  },
};

export function scriptToolCandidates(
  entries: readonly HandlerEntry[],
  allowed: ReadonlySet<string>,
  directAllowed: (name: string) => boolean,
): HandlerEntry[] {
  return entries.filter((entry) => {
    const name = entry.toolDefinition.name;
    return directAllowed(name) && scriptEligible(entry) && allowed.has(name);
  });
}

type Scalar = string | number | boolean | null;
type ArgumentSchema = z.core.JSONSchema.JSONSchema;
interface ArgumentCard {
  name: string;
  type: string;
  required: boolean;
  enum?: Scalar[];
  description: string;
  properties?: ArgumentCard[];
  items?: Omit<ArgumentCard, 'name' | 'required'>;
  alternatives?: Omit<ArgumentCard, 'name' | 'required'>[];
}

interface ToolCard {
  name: string;
  summary: string;
  arguments: ArgumentCard[];
  answer: string;
  structured?: ReturnType<typeof outputJsonSchema>;
}

function firstSentence(text: string): string {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? line;
}

function argumentFields(
  schema: ArgumentSchema,
): Omit<ArgumentCard, 'name' | 'required'> {
  const alternatives = schema.anyOf ?? schema.oneOf;
  return {
    type: Array.isArray(schema.type)
      ? schema.type.join(' | ')
      : (schema.type ?? (alternatives ? 'union' : 'unspecified')),
    ...(schema.enum
      ? { enum: schema.enum }
      : schema.const !== undefined
        ? { enum: [schema.const] }
        : {}),
    description: (schema.description ?? '').trim().replace(/\s+/g, ' '),
    ...(schema.properties ? { properties: argumentsOf(schema) } : {}),
    ...(schema.items &&
    typeof schema.items === 'object' &&
    !Array.isArray(schema.items)
      ? { items: argumentFields(schema.items) }
      : {}),
    ...(alternatives ? { alternatives: alternatives.map(argumentFields) } : {}),
  };
}

function argumentsOf(schema: ArgumentSchema): ArgumentCard[] {
  return Object.entries(schema.properties ?? {}).flatMap(([name, property]) =>
    typeof property === 'object'
      ? [
          {
            name,
            required: schema.required?.includes(name) ?? false,
            ...argumentFields(property),
          },
        ]
      : [],
  );
}

// For tools without an output schema, the library still exposes listing shapes
// only in individual handler modules. Read these actual descriptors, never
// infer columns from the tool name. Extra notes describe conditional/grouped
// semantics which the descriptors themselves do not express.
interface ListingShape {
  kind: string;
  list: string;
  mark?: string;
  reason?: string;
  lists?: () => readonly ListingShape[];
  nested?: () => readonly ListingShape[];
  about?: string;
  columns?: string[];
  means?: string[];
  heads?: string[];
  tree?: boolean;
  omits?: Record<string, string>;
}
type Lists = Record<string, { shape: ListingShape }>;
interface HeadShape {
  label: string;
  about: string;
}
function describeListing(
  shape: ListingShape,
  parents = new Set<ListingShape>(),
): string {
  if (parents.has(shape))
    return `Recursive ${shape.list} rows use the same shape.`;
  const path = new Set([...parents, shape]);
  const columns = shape.columns?.map((column, index) =>
    shape.means?.[index] ? `${column} (${shape.means[index]})` : column,
  );
  return [
    shape.about ?? shape.list,
    columns && `Columns: ${columns.join(' / ')}.`,
    shape.heads?.map((head) => `# ${head} group lines.`).join(' '),
    shape.tree && 'Indented tree rows.',
    shape.kind === 'bullets' && 'Indented bullet tree.',
    shape.kind === 'sections' && 'Separate sections with head lines.',
    shape.kind === 'parts' && 'Separate parts with head lines.',
    shape.kind === 'heads' && 'Head lines.',
    shape.mark && `# ${shape.mark} special lines.`,
    shape.reason,
    ...Object.values(shape.omits ?? {}),
    ...(shape.lists?.() ?? shape.nested?.() ?? []).map((child) =>
      describeListing(child, path),
    ),
  ]
    .filter(Boolean)
    .join(' ');
}

function listingAnswer(lists: Lists, heads: HeadShape[] = []): string {
  return [
    'Terse TSV and special lines; preserve empty cells. Backslash and tabs/newlines in cells are escaped; a first cell starting with # is escaped.',
    ...heads.map(({ label, about }) => `# ${label}: ${about}.`),
    ...Object.values(lists).map(({ shape }) => describeListing(shape)),
  ].join(' ');
}

const listingDescriptors: Record<string, [string, string, string?]> = {
  GetPackage: [
    'handlers/package/high/handleGetPackage.js',
    'PACKAGE_TERSE',
    'PACKAGE_HEADS',
  ],
  RuntimeListFeeds: [
    'handlers/system/readonly/handleRuntimeListFeeds.js',
    'FEED_SCHEMAS',
    'FEED_HEADS',
  ],
  DescribeByList: [
    'handlers/system/readonly/handleDescribeByList.js',
    'DESCRIBED_LISTS',
  ],
  GetAbapKeywordDocumentation: [
    'handlers/system/readonly/handleGetAbapKeywordDocumentation.js',
    'DOCU_LISTS',
    'DOCU_HEADS',
  ],
  GetAllTypes: [
    'handlers/system/readonly/handleGetAllTypes.js',
    'TYPES_LISTS',
    'TYPES_HEADS',
  ],
  GetInactiveObjects: [
    'handlers/system/readonly/handleGetInactiveObjects.js',
    'INACTIVE_LISTS',
    'INACTIVE_HEADS',
  ],
  GetIncludesList: [
    'handlers/include/readonly/handleGetIncludesList.js',
    'INCLUDES_LISTS',
    'INCLUDES_HEADS',
  ],
  GetMainPrograms: [
    'handlers/include/readonly/handleGetMainPrograms.js',
    'MAIN_PROGRAMS_LISTS',
    'MAIN_PROGRAMS_HEADS',
  ],
  GetObjectVersions: [
    'handlers/common/readonly/handleGetObjectVersions.js',
    'VERSIONS_LISTS',
    'VERSIONS_HEADS',
  ],
  GetObjectsList: [
    'handlers/search/readonly/handleGetObjectsList.js',
    'OBJECTS_LIST_LISTS',
    'OBJECTS_LIST_HEADS',
  ],
  GetStructuresList: [
    'handlers/structure/readonly/handleGetStructuresList.js',
    'STRUCTURES_LISTS',
    'STRUCTURES_HEADS',
  ],
  GetTransaction: [
    'handlers/system/readonly/handleGetTransaction.js',
    'TRANSACTION_LISTS',
    'TRANSACTION_HEADS',
  ],
  ListATCResults: [
    'handlers/atc/high/handleListATCResults.js',
    'ATC_RESULTS_LISTS',
    'ATC_RESULTS_HEADS',
  ],
  ListTransports: [
    'handlers/transport/readonly/handleListTransports.js',
    'TRANSPORTS_LISTS',
    'TRANSPORTS_HEADS',
  ],
  ReadTransportActionLog: [
    'handlers/transport/readonly/handleReadTransportActionLog.js',
    'ACTION_LOG_LISTS',
    'ACTION_LOG_HEADS',
  ],
  ReadTransportObjects: [
    'handlers/transport/readonly/handleReadTransportObjects.js',
    'TRANSPORT_OBJECTS_LISTS',
    'TRANSPORT_OBJECTS_HEADS',
  ],
  RuntimeGetGatewayErrorLog: [
    'handlers/system/readonly/handleRuntimeGetGatewayErrorLog.js',
    'GATEWAY_ERRORS_LISTS',
    'GATEWAY_ERRORS_HEADS',
  ],
  RuntimeListProfilerTraceFiles: [
    'handlers/system/readonly/handleRuntimeListProfilerTraceFiles.js',
    'TRACE_FILES_LISTS',
    'TRACE_FILES_HEADS',
  ],
  RuntimeListSystemMessages: [
    'handlers/system/readonly/handleRuntimeListSystemMessages.js',
    'SYSTEM_MESSAGES_LISTS',
    'SYSTEM_MESSAGES_HEADS',
  ],
};

function libraryAnswer(name: string): string | undefined {
  switch (name) {
    case 'GetPackageTree': {
      const lib: {
        PACKAGE_TREE_LISTS: { bare: Lists; described: Lists };
      } = require(
        join(libDist, 'handlers/system/high/handleGetPackageTree.js'),
      );
      return `${listingAnswer(lib.PACKAGE_TREE_LISTS.bare)} With include_descriptions: ${listingAnswer(lib.PACKAGE_TREE_LISTS.described)}`;
    }
    case 'SearchSource': {
      const lib: {
        SEARCH_SOURCE_LISTS: Record<'lines' | 'snippets' | 'objects', Lists>;
        SEARCH_SOURCE_HEADS: HeadShape[];
      } = require(
        join(libDist, 'handlers/system/readonly/handleSearchSource.js'),
      );
      return Object.entries(lib.SEARCH_SOURCE_LISTS)
        .map(
          ([mode, lists]) =>
            `${mode}: ${listingAnswer(lists, lib.SEARCH_SOURCE_HEADS)}`,
        )
        .join(' ');
    }
    default: {
      const descriptor = listingDescriptors[name];
      if (!descriptor) return undefined;
      const [file, lists, heads] = descriptor;
      const lib: Record<string, Lists | HeadShape[]> = require(
        join(libDist, file),
      );
      const shapes = lib[lists];
      const headShapes = heads ? lib[heads] : undefined;
      if (!shapes || Array.isArray(shapes)) return undefined;
      return listingAnswer(shapes, Array.isArray(headShapes) ? headShapes : []);
    }
  }
}

// Both data readers use DATA_ANSWERS in handleGetSqlQuery.js.
const dataAnswer =
  "Terse TSV: header names are the selected table/query columns, one row per record; # total_rows is SAP's selection count when reported; # rows states how many were listed and what cut them. Medium JSON: sql_query, row_number, execution_time, total_rows, rows_listed, cut_by?, columns (with type and description), rows. Full adds document.";
const answerNotes: Record<string, string> = {
  WriteScript:
    'JSON {uri, kind: "script", scope: "session", mime_type, bytes}. Pass uri as script_uri to RunScript with args for each run.',
  GetPackage:
    'Medium and full JSON: {success, package_name, version, part, metadata} with metadata.sub_packages entries.',
  GetPackageTree:
    'Root is the package row, followed by each node at its depth. Multiple packages are grouped by # asked, with # error on failures. Medium JSON is a tree with name, type, tech_name?, uri?, description?, not_loaded?, children?.',
  GetObjectInfo:
    'Terse TSV tree: type, name, description, package, then child rows at their depth; multi-object calls have # asked and # error lines. Medium and full are JSON trees.',
  GetTableContents: dataAnswer,
  GetSqlQuery: dataAnswer,
};

/** Without a system type, only offer tools served on every environment. */
export function servedOn(
  entry: HandlerEntry,
  systemType?: SapEnvironment,
): boolean {
  if (systemType === undefined)
    return (['onprem', 'cloud', 'legacy'] as const).every((type) =>
      servedOn(entry, type),
    );
  const definition = entry.toolDefinition;
  const variant = variantOfEnvironment(systemType);
  return (
    (!definition.available_in?.length ||
      definition.available_in.includes(systemType)) &&
    (!definition.variants || !!definition.variants[variant]) &&
    servedDefinition(definition, variant) !== undefined
  );
}

export function buildToolCard(
  entry: HandlerEntry,
  systemType?: SapEnvironment,
): ToolCard {
  const definition =
    systemType === undefined
      ? entry.toolDefinition
      : servedDefinition(
          entry.toolDefinition,
          variantOfEnvironment(systemType),
        );
  if (!definition)
    throw new Error(
      `Tool "${entry.toolDefinition.name}" is not served on ${systemType}`,
    );
  const { name, description, inputSchema, outputSchema } = definition;
  const schema: ArgumentSchema = z.toJSONSchema(inputSchema, { io: 'input' });
  const card = {
    name,
    summary: firstSentence(description),
    arguments: argumentsOf(schema),
  };
  if (outputSchema)
    return {
      ...card,
      structured: outputJsonSchema(outputSchema),
      answer:
        'In a script, read structuredContent: answer.kind identifies the answer and answer.data holds its data when present.' +
        (name === 'GetObjectOutline'
          ? ' For view parts, use the returned ref or address as GetSourcePart targets.'
          : ''),
    };
  const answer = [libraryAnswer(name), answerNotes[name]]
    .filter(Boolean)
    .join(' ');
  return {
    ...card,
    answer:
      answer ||
      'No detailed answer shape is published. ' +
        (description.match(/(?:Returns|Answers)\b[^\n]+/i)?.[0] ?? ''),
  };
}

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const schemaType = z.enum([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
]);

/** A JSON Schema of a tool outside the library, read as FindTools reads one. */
const argumentSchema: z.ZodType<ArgumentSchema> = z.lazy(() =>
  z
    .object({
      type: z
        .union([schemaType, z.array(schemaType)])
        .optional()
        .catch(undefined),
      enum: z.array(scalar).optional().catch(undefined),
      const: scalar.optional().catch(undefined),
      description: z.string().optional(),
      properties: z.record(z.string(), argumentSchema).optional(),
      required: z.array(z.string()).optional(),
      items: argumentSchema.optional(),
      anyOf: z.array(argumentSchema).optional(),
      oneOf: z.array(argumentSchema).optional(),
    })
    .catch({}),
);

/**
 * A hub, external or user MCP tool a script reaches beside the library's:
 * its arguments as the tool lists them, its answer as text.
 */
export function buildScriptToolCard(tool: McpTool): ToolCard {
  return {
    name: tool.name,
    summary: firstSentence(tool.description),
    arguments: argumentsOf(argumentSchema.parse(tool.inputSchema)),
    answer:
      'Not a library tool: no structuredContent. In a script, read the answer text from answer.content[0].text and parse it when the tool answers JSON; answer.isError marks a failure or refusal.',
  };
}

/**
 * The ranked hits FindTools cards: library tools, and the other tools a
 * script reaches. A direct MCP tool is in the worker's tool list whatever the
 * query, like the hub's own tools: no card.
 */
export function findToolsHits(
  rows: readonly RagResult[],
  library: ReadonlyMap<string, HandlerEntry>,
  others: ReadonlyMap<string, McpTool> | undefined,
): (HandlerEntry | McpTool)[] {
  return rows.flatMap((row) => {
    const name = String(row.metadata.id).replace(/^tool:/, '');
    const found =
      library.get(name) ??
      (row.metadata.selection === 'direct' ? undefined : others?.get(name));
    return found ? [found] : [];
  });
}

export async function callFindTools(
  args: ToolArgs,
  find: (query: string) => Promise<readonly (HandlerEntry | McpTool)[]>,
  systemType?: SapEnvironment,
): Promise<ToolResultLike> {
  if (typeof args.query !== 'string' || !args.query.trim())
    return {
      isError: true,
      content: [{ type: 'text', text: 'query must be a non-empty string.' }],
    };
  const entries = await find(args.query);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          entries.map((entry) =>
            'toolDefinition' in entry
              ? buildToolCard(entry, systemType)
              : buildScriptToolCard(entry),
          ),
        ),
      },
    ],
  };
}
