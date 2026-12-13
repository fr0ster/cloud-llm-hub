/**
 * The library's stateful tools in the hub: script runs (RunScript,
 * GetScriptRun, StopScript) and scoped resources (WriteResource, WriteScript,
 * ReadResource, ListResources, DiscardResource), `@mcp-abap-adt/lib` 26.5.13.
 *
 * Runs and session transfers belong to a library long session. The hub
 * gives each of its own long sessions one library session per SAP system and
 * stable principal (`stateBindingKey`): a binding, the entries one
 * `getHandlerEntries()` of a `HandlerExporter` answered. A binding is reached
 * only through its hub session and ends with it, so no other session, user or
 * SAP principal sees its runs or session transfers. User and global resources
 * follow the hub resource store's access rules. Calls without a hub session
 * are refused.
 *
 * What a script may call is fixed at its run's start: the hub opens a policy
 * scope around the RunScript dispatch, and the strategy's `admit` (read by
 * the library at the run's start) closes over that scope's snapshot. Both
 * agent and plain MCP scripts reach only what their caller's direct calls pass.
 * An agent's script also reaches the hub and external tools of its worker's
 * client (script-embedder-tools.ts), through that client's own gates.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IAbapConnection } from '@mcp-abap-adt/interfaces-adt-connection';
import {
  type IScriptTools,
  type LiveSessionKeys,
  type ScriptToolCall,
  type ScriptToolVerdict,
  sessionStoresOf,
} from '@mcp-abap-adt/lib/embeddable';
import {
  type HandlerContext,
  HandlerExporter,
  type HandlerExporterOptions,
  type ToolArgs,
  type ToolResultLike,
} from '@mcp-abap-adt/lib/handlers';
import { return_error } from '@mcp-abap-adt/lib/utils';
import { z } from 'zod';
import type { ToolDocInput } from '../agent-manager';
import { freshConnectionOf } from '../connections/fresh-connections';
import {
  getRagCallerIdentity,
  type RagCallerIdentity,
} from '../request-session';
import {
  isToolDenied,
  restrictionExporterOptions,
} from './access-restrictions';
import type { ExpositionLevel } from './exposition';
import { loggerAdapter } from './logger';
import type { LongSession } from './long-session';
import {
  requestSystemContextResolver,
  requestSystemContextRules,
} from './request-system-context';
import { HubSessionKeys, runAsResourceCaller } from './resource-identity';
import { scriptRunTools } from './script-embedder-tools';
import { hubScriptRunOwner } from './script-runs';
import { readOptions } from './session-read-buffers';
import { SessionStateBindings } from './session-state-bindings';
import { stateToolNames } from './state-tool-names';
import { connectionSystemType, stateBindingKey } from './system-identity-cache';

/** What a run's script may call, fixed where RunScript is called. */
export interface ScriptPolicy {
  /** The tools the caller's direct calls pass. */
  readonly allowed: ReadonlySet<string>;
  /** Only tools that change nothing (agent channels). */
  readonly readsOnly: boolean;
}

interface PolicyScope {
  readonly policy: ScriptPolicy;
  /** The library tools of the binding the run starts on. */
  readonly libraryNames: ReadonlySet<string>;
}

const policyScope = new AsyncLocalStorage<PolicyScope>();

/** Runs `work` with `policy` in force for any run it starts. */
export function runWithScriptPolicy<T>(
  policy: ScriptPolicy,
  libraryNames: ReadonlySet<string>,
  work: () => T,
): T {
  return policyScope.run({ policy, libraryNames }, work);
}

function verdict(
  policy: ScriptPolicy | undefined,
  call: ScriptToolCall,
): ScriptToolVerdict {
  if (!policy) return { allowed: false, words: 'no caller policy is in force' };
  if (policy.readsOnly && !call.readOnly)
    return { allowed: false, words: 'an agent script only reads' };
  if (!policy.allowed.has(call.name))
    return { allowed: false, words: 'the caller may not call this tool' };
  return { allowed: true };
}

/**
 * The strategy every binding shares. The library reads `admit` at each run's
 * start, inside the RunScript call: the getter takes the policy in force
 * there and the run keeps the closure over it.
 */
export const hubScriptTools: IScriptTools = {
  get admit() {
    const policy = policyScope.getStore()?.policy;
    return (call: ScriptToolCall) => verdict(policy, call);
  },
  // The calling worker's hub and external tools (script-embedder-tools.ts),
  // decided at each run's start inside its RunScript call; none without a
  // policy or a caller scope.
  embedderTools: {
    list: (_caller, { signal }) =>
      scriptRunTools(policyScope.getStore()?.libraryNames ?? new Set(), signal),
  },
};

let keys: LiveSessionKeys | undefined;

/** The process's registry of library session keys, over the owner's stores. */
function stateKeys(): LiveSessionKeys | undefined {
  const owner = hubScriptRunOwner();
  if (!owner) return undefined;
  keys ??= new HubSessionKeys({
    stores: sessionStoresOf({ scriptRunOwner: owner }),
  });
  return keys;
}

export interface StateBinding {
  entries: readonly HandlerEntryLike[];
  close(): Promise<void>;
}

type HandlerEntryLike = ReturnType<
  HandlerExporter['getHandlerEntries']
>[number];

export function isStateTool(name: string): boolean {
  return stateToolNames().has(name);
}

function refused(text: string): ToolResultLike {
  return { isError: true, content: [{ type: 'text', text }] };
}

export interface StateCall {
  /** The hub long session the call belongs to; none: no state. */
  session: LongSession | undefined;
  /** The hub user the session belongs to. */
  userId: string;
  context: HandlerContext;
  policy: ScriptPolicy;
  exposition?: ExpositionLevel[];
  channel?: RagCallerIdentity['channel'];
}

/**
 * The tools a binding's scripts reach, before the policy: the same on every
 * channel, as one hub session's binding serves its agents and its plain MCP
 * calls alike.
 */
export function bindingExporterOptions(): HandlerExporterOptions {
  return {
    ...restrictionExporterOptions(),
    systemContextResolver: requestSystemContextResolver,
    systemContextRules: requestSystemContextRules,
    includeReadOnly: true,
    includeHighLevel: true,
    includeSystem: true,
    includeData: true,
    includeSearch: true,
    // The policy's `admit` decides first, as for every other tool.
    includeAbapGit: true,
    partsPerEnvelope: readOptions().partsPerEnvelope,
    requestsInFlight: readOptions().requestsInFlight,
    logger: loggerAdapter,
  };
}

/** Metadata of the actual script dispatch catalogue; no SAP call is made. */
export function scriptCatalogue(
  systemType?: ReturnType<typeof connectionSystemType>,
) {
  const owner = hubScriptRunOwner();
  const keys = stateKeys();
  const exporter = new HandlerExporter({
    ...bindingExporterOptions(),
    systemType,
    ...(owner && keys
      ? { scriptRuns: { owner, keys, tools: hubScriptTools } }
      : {}),
  });
  const entries = exporter.getHandlerEntries();
  void exporter.endSession(entries);
  return entries;
}

/**
 * One call of a stateful tool, on the binding of the call's hub session and
 * SAP principal; the policy scope is open for the call, so a RunScript call
 * fixes its run's policy.
 */
export async function callStateTool(
  name: string,
  args: ToolArgs,
  call: StateCall,
): Promise<ToolResultLike> {
  if (isToolDenied(name))
    return refused(
      `Tool "${name}" was not executed: access restrictions do not allow it.`,
    );
  if (!call.session)
    return refused(
      'long_session_required: open a hub session (POST /v1/session) and send its key in x-clh-session; nothing was sent.',
    );
  const connection: IAbapConnection = call.context.connection;
  const bindingKey = stateBindingKey(connection, call.userId);
  if (!bindingKey)
    return refused(
      'state_unavailable: the SAP system or user of this call is not identified; nothing was sent.',
    );
  const owner = hubScriptRunOwner();
  const registry = stateKeys();
  if (!owner || !registry)
    return refused('script_runs_unavailable: this hub cannot run scripts.');
  const systemType = connectionSystemType(connection);
  const session = call.session;
  return runAsResourceCaller(
    {
      userId: session.userId,
      sessionId: session.key,
      admin: getRagCallerIdentity().admin,
      channel: call.channel ?? getRagCallerIdentity().channel,
      exposition: call.exposition,
      systemType,
    },
    async () => {
      session.stateBindings ??= new SessionStateBindings();
      const binding = session.stateBindings.get(bindingKey, () => {
        const exporter = new HandlerExporter({
          ...bindingExporterOptions(),
          systemType,
          scriptRuns: {
            owner,
            tools: hubScriptTools,
            keys: registry,
            freshConnection: async (from) => {
              const fresh = freshConnectionOf(from);
              if (!fresh) throw new Error('fresh_connection_unavailable');
              return fresh();
            },
          },
        });
        const entries = exporter.getHandlerEntries();
        return { entries, close: () => exporter.endSession(entries) };
      });
      const entry = binding.entries.find(
        (candidate) => candidate.toolDefinition.name === name,
      );
      if (!entry) throw new Error(`Unknown MCP tool: ${name}`);
      try {
        const result = await runWithScriptPolicy(
          call.policy,
          new Set(
            binding.entries.map((library) => library.toolDefinition.name),
          ),
          () => entry.call(call.context, args),
        );
        return wireResult(result);
      } catch (error) {
        // A refusal (`ServerRefusal`: unknown URI, run limit, ...) is an answer
        // to the caller, in the library's words; any other failure goes on to
        // the channel's own handling (outages).
        if (error instanceof Error && 'serverRefusal' in error)
          return failureAnswer(error);
        throw error;
      }
    },
  );
}

/** A failed call as an answer, in the library's words (plain MCP answers it). */
export function failureAnswer(error: unknown): ToolResultLike {
  return wireResult(return_error(error));
}

/**
 * The answer as an MCP client takes it: a `json` item as its text, as the
 * library's own registration does (plain MCP answers this result as is).
 */
function wireResult(result: ToolResultLike): ToolResultLike {
  const content = (result.content ?? []).map((item) => ({
    type: 'text',
    text:
      item.type === 'json' && item.json !== undefined
        ? JSON.stringify(item.json)
        : (item.text ?? ''),
  }));
  return result.isError ? { isError: true, content } : { content };
}

/** The hub's texts: the library's are defaults (scripts are pipelines here). */
const HUB_DESCRIPTIONS: Record<string, string> = {
  RunScript:
    "Build a deterministic pipeline: a JavaScript program calls the session's tools by name with mcp.call(name, args), processes their results and passes data from one tool to the next inside the program. Use it when several tool calls feed each other or a large amount of data must be reduced: only what the program returns enters the conversation, so intermediate results cost no context. Return only what the next step needs (for example a call or dependency graph with object, include and line references), never whole sources or full result lists. mcp.call resolves to the tool's result { content, isError? }: take the text of content (JSON or TSV, as that tool answers) and parse it before reading fields; a failed call resolves with isError instead of throwing. The program reaches the tools you may call yourself: the SAP system's, the hub's and connected MCP servers'; a tool outside the SAP system answers text only, never structuredContent. Save a program that may run again once with WriteScript, then run it by its URI with script_uri; pass the values that change in args, a JSON object the program reads as args, instead of writing the program again. A call or two whose results the next step needs in full gains nothing from a script. The run is asynchronous: this call returns a handle; read the state and the program's return value with GetScriptRun.",
  GetScriptRun:
    "Reads one of this session's script runs by its handle: its state and, once the run has ended, the program's return value or its error. Without a handle, lists this session's runs.",
  WriteResource:
    'Keeps text under a URI for later steps or scripts. Session scope keeps transfers until the session ends. User scope saves scripts and checkpoints for your user across sessions. Global scope shares scripts with all identified hub users; only administrators can write or discard them. Defaults: transfers to session, scripts and checkpoints to user.',
  WriteScript:
    'Saves a QuickJS program in user scope across sessions as a script resource and returns its reference (uri, kind, scope, mime_type, bytes). Save a program that may run again once, then call RunScript with script_uri and args for each run instead of carrying its text through the conversation. Only your hub user can read or discard it.',
  ReadResource:
    'Reads a resource by URI: a transfer in this session, a saved resource of your hub user, or a shared global script. Read it only when the next step needs the text itself; pass the URI on otherwise.',
  ListResources:
    "Lists this session's transfers, your saved user resources and shared global scripts: URI, kind, scope and size.",
  DiscardResource:
    'Discards a session transfer or your saved user resource by URI. Only administrators can discard global scripts.',
};

let docs: ToolDocInput[] | undefined;

function jsonSchema(inputSchema: z.ZodObject) {
  // SAP AI Core Orchestration expects the parameter schema without these keys.
  const { $schema, additionalProperties, ...schema } = z.toJSONSchema(
    inputSchema,
    { io: 'input' },
  );
  return schema;
}

/** The stateful tools as the hub lists them: none where scripts cannot run. */
export function stateToolDocs(options?: {
  forRetrieval?: boolean;
}): ToolDocInput[] {
  const registry = stateKeys();
  const owner = hubScriptRunOwner();
  if (!owner || !registry) return [];
  if (!docs) {
    const exporter = new HandlerExporter({
      systemType: 'onprem',
      scriptRuns: { owner, tools: hubScriptTools, keys: registry },
    });
    const entries = exporter.getHandlerEntries();
    docs = entries
      .filter((entry) => isStateTool(entry.toolDefinition.name))
      .map(({ toolDefinition }) => ({
        name: toolDefinition.name,
        description:
          HUB_DESCRIPTIONS[toolDefinition.name] ?? toolDefinition.description,
        inputSchema: jsonSchema(toolDefinition.inputSchema),
        annotations: { readOnlyHint: true },
      }));
    void exporter.endSession(entries);
  }
  // Return the stable retrieval text to the corpus builder: the new result
  // channel changes how to consume an answer, not which tool to select.
  // The live tool descriptions must not instruct scripts to parse structured answers.
  if (options?.forRetrieval) return docs;
  return docs.map((doc) =>
    doc.name === 'RunScript'
      ? {
          ...doc,
          description: (doc.description ?? '').replace(
            "mcp.call resolves to the tool's result { content, isError? }: take the text of content (JSON or TSV, as that tool answers) and parse it before reading fields;",
            "mcp.call resolves to the tool's result { content, structuredContent?, isError? }: read structuredContent (answer.kind and answer.data when present) for tools that provide it; parse the text of content (JSON or TSV) only when there is no structured answer;",
          ),
        }
      : doc,
  );
}
