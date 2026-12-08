import { dirname, join } from 'node:path';
import type {
  HandlerEntry,
  ToolArgs,
  ToolResultLike,
} from '@mcp-abap-adt/lib/handlers';
import { z } from 'zod';

const libDist = dirname(require.resolve('@mcp-abap-adt/lib'));

// Eligibility is the same library predicate used by the script dispatcher.
// The installed library does not expose this module as a package subpath.
const {
  scriptEligible,
}: {
  scriptEligible(entry: HandlerEntry): boolean;
} = require(join(libDist, 'lib/scriptRuns/eligibility.js'));
const {
  readOnlyToolNames,
}: {
  readOnlyToolNames(): ReadonlySet<string>;
} = require(join(libDist, 'lib/toolSet.js'));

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
  const reads = readOnlyToolNames();
  return entries.filter((entry) => {
    const name = entry.toolDefinition.name;
    return (
      directAllowed(name) &&
      scriptEligible(entry) &&
      (entry.scriptResource === true || (allowed.has(name) && reads.has(name)))
    );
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

// The library exports listing shapes from individual handlers, rather than
// through HandlerEntry. Read these actual descriptors, never infer columns
// from the tool name. Extra notes describe conditional/grouped semantics
// which the descriptors themselves do not express.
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
  SearchObject: [
    'handlers/search/readonly/handleSearchObject.js',
    'SEARCH_HITS_LISTS',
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
    case 'GetWhereUsed': {
      const lib: {
        WHERE_USED_LISTS: Lists;
        WHERE_USED_CODE_LISTS: Lists;
        WHERE_USED_HEADS: HeadShape[];
      } = require(
        join(libDist, 'handlers/system/readonly/handleGetWhereUsed.js'),
      );
      return `${listingAnswer(lib.WHERE_USED_LISTS, lib.WHERE_USED_HEADS)} With in_object: ${listingAnswer(lib.WHERE_USED_CODE_LISTS)}`;
    }
    case 'GetPackageContents': {
      const lib: {
        CONTENTS_LISTS: { bare: Lists; described: Lists };
      } = require(
        join(libDist, 'handlers/package/readonly/handleGetPackageContents.js'),
      );
      return `${listingAnswer(lib.CONTENTS_LISTS.bare)} With include_descriptions: ${listingAnswer(lib.CONTENTS_LISTS.described)}`;
    }
    case 'GetPackageTree': {
      const lib: {
        PACKAGE_TREE_LISTS: { bare: Lists; described: Lists };
      } = require(
        join(libDist, 'handlers/system/high/handleGetPackageTree.js'),
      );
      return `${listingAnswer(lib.PACKAGE_TREE_LISTS.bare)} With include_descriptions: ${listingAnswer(lib.PACKAGE_TREE_LISTS.described)}`;
    }
    case 'GetObjectsByType': {
      const lib: {
        OBJECTS_BY_TYPE_LISTS: { described: Lists; bare: Lists };
        OBJECTS_BY_TYPE_HEADS: HeadShape[];
      } = require(
        join(libDist, 'handlers/search/readonly/handleGetObjectsByType.js'),
      );
      return `${listingAnswer(lib.OBJECTS_BY_TYPE_LISTS.described, lib.OBJECTS_BY_TYPE_HEADS)} Without short descriptions: ${listingAnswer(lib.OBJECTS_BY_TYPE_LISTS.bare)}`;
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

const sourceAnswer = (nameField: string) =>
  `JSON: source (default) {success, ${nameField}, version, part, source}; source is text, with start_line, end_line, line_count (whole source) when a range is requested. metadata: {success, ${nameField}, part, metadata} (raw metadata document). size: {success, ${nameField}, version, part, source (URI), bytes, lines, source_hash, etag?}.`;

// Both data readers use DATA_ANSWERS in handleGetSqlQuery.js.
const dataAnswer =
  "Terse TSV: header names are the selected table/query columns, one row per record; # total_rows is SAP's selection count when reported; # rows states how many were listed and what cut them. Medium JSON: sql_query, row_number, execution_time, total_rows, rows_listed, cut_by?, columns (with type and description), rows. Full adds document.";
const answerNotes: Record<string, string> = {
  WriteScript:
    'JSON {uri, kind: "script", scope: "session", mime_type, bytes}. Pass uri as script_uri to RunScript with args for each run.',
  GetWhereUsed:
    'The # total N line counts references SAP counts, not distinct objects or returned rows. # package X groups usages. Typed rows have type, name, element, uri, usage. # in CLAS/OC <name> introduces a class object (type CLAS/OC): following member rows have empty type AND name; inherit both from the # in line. Other object types can also have # in groups. With in_object, # in_object reports the usage count and # no_snippet_sent reports missing source lines; medium JSON has total_references, result_description, references. Multiple objects use separate # object TYPE NAME sections, with # error on failures.',
  GetPackageContents:
    'Rows are under # package X; tech_name is populated only when different, uri when name is empty. Multiple requested packages are in # asked sections; failed walks have # error lines. Medium JSON rows have name, type, package_name, description?, tech_name?, uri? (nameless), not_loaded?; an object array for one package, or an array of {package_name, objects} / {package_name, error} for several.',
  GetObjectOutline:
    'Default terse TSV: # object TYPE NAME, # source URI; indented rows name, type, visibility, line, source (only when different). Medium JSON has success, object_type, object_name, version, outline (recursive component tree with links and children). view: parts returns JSON with success, object_type, object_name, version, view, elements (type, name, scope, include, readable, first_line?, last_line?, informational?, address?, ref?, interface?, address_refusal?) and interfaces (id, kind, include, first_line, last_line, text, shares? or failure fields); use ref or address as GetSourcePart targets. view: kinds returns JSON with kinds [{type,count}] and includes [{include,count}].',
  GetSourcePart:
    'JSON {success, object_type, object_name, function_group?, version, parts}. Each parts entry is {kind:"part", address, include, text, first_line, last_line, line_count, start_line?, end_line?, shares, source_hash, etag?}; per-target failures have kind "refusal" with code and payload, or "sap" with failure fields.',
  GetPackage:
    'Medium and full JSON: {success, package_name, version, part, metadata} with metadata.sub_packages entries.',
  GetPackageTree:
    'Root is the package row, followed by each node at its depth. Multiple packages are grouped by # asked, with # error on failures. Medium JSON is a tree with name, type, tech_name?, uri?, description?, not_loaded?, children?.',
  GetObjectInfo:
    'Terse TSV tree: type, name, description, package, then child rows at their depth; multi-object calls have # asked and # error lines. Medium and full are JSON trees.',
  GetTable: sourceAnswer('table_name'),
  GetTableContents: dataAnswer,
  GetSqlQuery: dataAnswer,
  GetClass: sourceAnswer('class_name'),
};

export function buildToolCard(entry: HandlerEntry) {
  const { name, description, inputSchema } = entry.toolDefinition;
  const schema: ArgumentSchema = z.toJSONSchema(inputSchema, { io: 'input' });
  const answer = [libraryAnswer(name), answerNotes[name]]
    .filter(Boolean)
    .join(' ');
  return {
    name,
    summary: firstSentence(description),
    arguments: argumentsOf(schema),
    answer:
      answer ||
      'No detailed answer shape is published. ' +
        (description.match(/(?:Returns|Answers)\b[^\n]+/i)?.[0] ?? ''),
  };
}

export async function callFindTools(
  args: ToolArgs,
  find: (query: string) => Promise<HandlerEntry[]>,
): Promise<ToolResultLike> {
  if (typeof args.query !== 'string' || !args.query.trim())
    return {
      isError: true,
      content: [{ type: 'text', text: 'query must be a non-empty string.' }],
    };
  const entries = await find(args.query);
  return {
    content: [
      { type: 'text', text: JSON.stringify(entries.map(buildToolCard)) },
    ],
  };
}
