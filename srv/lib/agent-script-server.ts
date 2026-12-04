/**
 * TEMPORARY(script-runs-handler-exporter): script runs on the agent channels.
 *
 * `@mcp-abap-adt/lib` 26.2 offers script runs (RunScript, GetScriptRun,
 * StopScript) through `EmbeddableMcpServer` only; the hub's agents call
 * handlers through `HandlerExporter`, which has none yet. Until the library
 * adds them there, an agent's script-run call goes to a library server built
 * for the request: the caller's READ tools only (every entry of its roles
 * whose effect is a read, as the library's read-only sets), the process's one
 * script-run owner and the hub user as the run's principal. The library runs
 * the program and admits each of its tool calls exactly as a model's call. A
 * script on the agent channels therefore never changes the system; the write
 * journal and checker see every write as before. Writing scripts stay on the
 * plain MCP channel until HandlerExporter serves script runs. Delete this module, its tool file and
 * their call sites once `HandlerExporter` serves script runs.
 */
import { EmbeddableMcpServer } from '@mcp-abap-adt/lib/embeddable';
import type {
  HandlerContext,
  ToolArgs,
  ToolResultLike,
} from '@mcp-abap-adt/lib/handlers';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CallToolResultSchema,
  type JSONRPCMessage,
  type JSONRPCRequest,
  type JSONRPCResultResponse,
  LATEST_PROTOCOL_VERSION,
  ListToolsResultSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { freshConnectionOf } from '../connections/fresh-connections';
import type { ExpositionLevel } from './exposition';
import { loggerAdapter } from './logger';
import { readEffectHandlerRegistry } from './raw-handler-registry';
import {
  requestSystemContextResolver,
  requestSystemContextRules,
} from './request-system-context';
import { hubScriptRunOwner, isScriptRunTool } from './script-runs';
import { connectionSystemType } from './system-identity-cache';

/** A script-run tool as the library lists it. */
export interface ScriptRunToolDefinition {
  name: string;
  description: string;
  inputSchema: Tool['inputSchema'];
  annotations?: Tool['annotations'];
}

type Pending = Map<
  number,
  {
    resolve: (response: JSONRPCResultResponse) => void;
    reject: (error: Error) => void;
  }
>;

/**
 * One call's own connection to its own library server: transport, pending
 * requests and close belong to this call alone, so concurrent calls of one
 * request (agents with different profiles) never share a server or registry.
 */
class ScriptCall {
  private nextId = 0;
  private readonly pending: Pending = new Map();

  private constructor(private readonly transport: InMemoryTransport) {
    transport.onmessage = (message) => this.receive(message);
    transport.onclose = () => {
      for (const pending of this.pending.values())
        pending.reject(new Error('Agent script server closed'));
      this.pending.clear();
    };
  }

  static async open(server: EmbeddableMcpServer): Promise<ScriptCall> {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const call = new ScriptCall(clientTransport);
    try {
      await server.connect(serverTransport);
      await clientTransport.start();
      await call.request('initialize', {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'hub-agent-script', version: '1.0.0' },
      });
      await clientTransport.send({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      return call;
    } catch (error) {
      await call.close();
      throw error;
    }
  }

  private receive(message: JSONRPCMessage): void {
    if (!('id' in message) || typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if ('error' in message) pending.reject(new Error(message.error.message));
    else if ('result' in message) pending.resolve(message);
    else pending.reject(new Error('Unexpected MCP response'));
  }

  async request(
    method: string,
    params: JSONRPCRequest['params'],
  ): Promise<JSONRPCResultResponse> {
    const id = ++this.nextId;
    const response = new Promise<JSONRPCResultResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      await this.transport.send({ jsonrpc: '2.0', id, method, params });
      return await response;
    } finally {
      this.pending.delete(id);
    }
  }

  /** The transport only: a run started on this call goes on. */
  async close(): Promise<void> {
    await this.transport.close();
  }
}

export class AgentScriptServer {
  constructor(
    private readonly context: HandlerContext,
    private readonly exposition: ExpositionLevel[],
    private readonly principal: string | undefined,
  ) {}

  /**
   * A library server built now, in the calling worker's context: its
   * registry is what that worker's direct calls pass (roles, profile, a
   * checker's read-only ceiling).
   */
  private server(): EmbeddableMcpServer {
    const owner = hubScriptRunOwner();
    if (!owner) throw new Error('script_runs_unavailable');
    const connection = this.context.connection;
    const fresh = freshConnectionOf(connection);
    return new EmbeddableMcpServer({
      connection,
      logger: loggerAdapter,
      systemType: connectionSystemType(connection),
      handlersRegistry: readEffectHandlerRegistry(this.exposition),
      systemContextResolver: requestSystemContextResolver,
      systemContextRules: requestSystemContextRules,
      // The run outlives the request: closing a call's transport never ends
      // it. The process's owner keeps it; the hub's shutdown kills it.
      transportCloseEndsSession: false,
      readBuffer: this.context.readBuffer,
      ...(fresh && { freshConnection: async () => fresh() }),
      scriptRuns: { owner, tools: 'full', scope: 'reads' },
      ...(this.principal && { scriptRunPrincipal: this.principal }),
    });
  }

  private async session<T>(work: (call: ScriptCall) => Promise<T>): Promise<T> {
    const call = await ScriptCall.open(this.server());
    try {
      return await work(call);
    } finally {
      await call.close();
    }
  }

  /** The script-run tools this request's role gets, as the library lists them. */
  async tools(): Promise<ScriptRunToolDefinition[]> {
    return this.session(async (call) => {
      const response = await call.request('tools/list', {});
      return ListToolsResultSchema.parse(response.result)
        .tools.filter((tool) => isScriptRunTool(tool.name))
        .map((tool) => ({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
          ...(tool.annotations && { annotations: tool.annotations }),
        }));
    });
  }

  async call(name: string, args: ToolArgs): Promise<ToolResultLike> {
    if (!isScriptRunTool(name))
      throw new Error(`Not a script-run tool: ${name}`);
    return this.session(async (call) => {
      const response = await call.request('tools/call', {
        name,
        arguments: args,
      });
      const result = CallToolResultSchema.parse(response.result);
      return {
        isError: result.isError === true,
        content: result.content.map((item) => ({
          type: 'text',
          text: item.type === 'text' ? item.text : JSON.stringify(item),
        })),
      };
    });
  }

  /** Nothing outlives a call here: every call closes its own transport. */
  async close(): Promise<void> {}
}
