/**
 * The hub's own tools and external MCP tools, reachable from a script
 * (RunScript): the library's embedder-tools strategy over the calling
 * worker's tool client, the same client its direct calls go through.
 *
 * A worker's direct calls pass its recording client (profile policy, a
 * checker's read-only ceiling, the tool journal) and the clients behind it
 * (RAG ownership and scope, external MCP ownership per destination, the user
 * MCP bridge of its session). That client opens a caller scope around every
 * call it dispatches; RunScript is one of them, so the run's start finds the
 * scope and keeps it. Each later call of the script runs in the async context
 * captured there — the worker's user, hub session, roles and profile — and
 * goes through the same client: what a direct call refuses, a script call
 * refuses with the same words. Without a caller scope (plain MCP, a caller
 * without a recording client) a script reaches no hub or external tool.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  EmbedderScriptRunTools,
  EmbedderScriptTool,
  ScriptToolAnswer,
} from '@mcp-abap-adt/lib/embeddable';
import type {
  CallOptions,
  IMcpClient,
  IRag,
  McpContentBlock,
  McpError,
  McpTool,
  McpToolResult,
  Result,
} from '@mcp-abap-adt/llm-agent';
import { z } from 'zod';

/** What a script call needs of the worker's tool client. */
export interface ScriptCallerClient {
  /** The tools a direct call is offered; the library's own stay on its path. */
  listForScript(options: CallOptions): Promise<Result<McpTool[], McpError>>;
  /** One call as a direct call passes it, its answer whole. */
  callForScript(
    name: string,
    args: Parameters<IMcpClient['callTool']>[1],
    options: CallOptions,
  ): Promise<Result<McpToolResult, McpError>>;
  /** The worker's tool search, which FindTools ranks these tools with. */
  scriptToolsRag?(): IRag | undefined;
}

/** What the caller's call carries for accounting: its trace and recorders. */
export type CallerAccounting = Pick<
  CallOptions,
  'trace' | 'usage' | 'requestLogger'
>;

interface CallerScope {
  readonly client: ScriptCallerClient;
  readonly call: CallerAccounting;
}

const callerScope = new AsyncLocalStorage<CallerScope>();

/** Runs `work` with `client` as the caller of any script run it starts. */
export function runWithScriptCaller<T>(
  client: ScriptCallerClient,
  options: CallOptions | undefined,
  work: () => T,
): T {
  return callerScope.run(
    {
      client,
      call: {
        trace: options?.trace,
        usage: options?.usage,
        requestLogger: options?.requestLogger,
      },
    },
    work,
  );
}

/**
 * The accounting of the call in progress, for work it does on its own (the
 * tool search of FindTools); none outside a worker's call.
 */
export function callerAccounting(): CallerAccounting | undefined {
  return callerScope.getStore()?.call;
}

/**
 * A script's calls may outlast the request that started the run: they keep its
 * trace and usage recorder; the client logs them to its request logger only
 * while that request runs.
 */
function scriptAccounting({ trace, usage, requestLogger }: CallerAccounting) {
  return { trace, usage, requestLogger };
}

/** Never offered to a script: the run's own tools and the reserved verdict. */
const NOT_EMBEDDER_TOOLS = new Set([
  'RunScript',
  'GetScriptRun',
  'StopScript',
  'WriteScript',
  'FindTools',
  'submit_verdict',
]);

const jsonObject = z.record(z.string(), z.json());

function embedderTool(tool: McpTool): EmbedderScriptTool {
  const schema = jsonObject.safeParse(tool.inputSchema);
  return { name: tool.name, inputSchema: schema.success ? schema.data : {} };
}

const jsonArgs = z.record(z.string(), z.json());

function text(value: McpToolResult['content'] | McpContentBlock): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** The client's answer as a script reads every tool's answer. */
function scriptAnswer(
  result: Result<McpToolResult, McpError>,
): ScriptToolAnswer {
  if (!result.ok)
    return {
      isError: true,
      content: [{ type: 'text', text: result.error.message }],
    };
  const { content, isError } = result.value;
  const items = Array.isArray(content)
    ? content.map((item) => ({
        type: 'text' as const,
        text:
          item.type === 'text' && typeof item.text === 'string'
            ? item.text
            : text(item),
      }))
    : [{ type: 'text' as const, text: text(content) }];
  return isError ? { isError: true, content: items } : { content: items };
}

/** A refusal of a call this run's script may not make. */
function refused(name: string, reason: string): ScriptToolAnswer {
  return {
    isError: true,
    content: [
      { type: 'text', text: `Tool "${name}" was not executed: ${reason}.` },
    ],
  };
}

/** A run that reaches no hub or external tool. */
const NO_TOOLS: EmbedderScriptRunTools = {
  tools: [],
  call: (name) => refused(name, 'it is not a tool of this script'),
};

/** What a script of this caller is offered beside the library's tools. */
async function offeredTools(
  scope: CallerScope,
  libraryNames: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<McpTool[]> {
  const listed = await scope.client.listForScript({
    signal,
    ...scriptAccounting(scope.call),
  });
  if (!listed.ok) throw listed.error;
  return listed.value.filter(
    (tool) =>
      !libraryNames.has(tool.name) && !NOT_EMBEDDER_TOOLS.has(tool.name),
  );
}

/**
 * For FindTools: the worker's tool search and the tools a script of the
 * worker reaches beside the library's, by name; none without a caller scope
 * or a tool search.
 */
export async function scriptToolSearch(
  libraryNames: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<{ rag: IRag; tools: ReadonlyMap<string, McpTool> } | undefined> {
  const scope = callerScope.getStore();
  const rag = scope?.client.scriptToolsRag?.();
  if (!scope || !rag) return undefined;
  const tools = await offeredTools(scope, libraryNames, signal);
  return { rag, tools: new Map(tools.map((tool) => [tool.name, tool])) };
}

/**
 * The tools and the dispatcher of a run starting now, inside its RunScript
 * call; none without a caller scope. `libraryNames` are the library tools of
 * the run's path: the library refuses a start whose embedder tools repeat one.
 */
export async function scriptRunTools(
  libraryNames: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<EmbedderScriptRunTools> {
  const scope = callerScope.getStore();
  if (!scope) return NO_TOOLS;
  // The worker's whole async context: user, hub session, roles, profile.
  const inCaller = AsyncLocalStorage.snapshot();
  const tools = await offeredTools(scope, libraryNames, signal);
  // Only what the start listed: the library dispatches nothing else here.
  const offered = new Set(tools.map((tool) => tool.name));
  return {
    tools: tools.map(embedderTool),
    call: async (name, args, options) => {
      if (!offered.has(name))
        return refused(name, 'it is not a tool of this script');
      const parsed = jsonArgs.safeParse(args);
      if (!parsed.success)
        return refused(name, 'its arguments must be a JSON object');
      return scriptAnswer(
        await inCaller(() =>
          scope.client.callForScript(name, parsed.data, {
            signal: options.signal,
            ...scriptAccounting(scope.call),
          }),
        ),
      );
    },
  };
}
