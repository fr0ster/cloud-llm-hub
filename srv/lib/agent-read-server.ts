import {
  BaseMcpServer,
  type ConnectionContext,
} from '@mcp-abap-adt/lib/embeddable';
import type {
  HandlerContext,
  ToolArgs,
  ToolResultLike,
} from '@mcp-abap-adt/lib/handlers';
import { noConnectionContext } from '@mcp-abap-adt/lib/handlers';
import { NO_IDLE_BOUND } from '@mcp-abap-adt/lib/state';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CallToolResultSchema,
  type JSONRPCMessage,
  type JSONRPCRequest,
  type JSONRPCResultResponse,
  LATEST_PROTOCOL_VERSION,
} from '@modelcontextprotocol/sdk/types.js';
import { accessPolicy } from './access-restrictions';
import type { ExpositionLevel } from './exposition';
import { loggerAdapter } from './logger';
import { rawHandlerRegistry } from './raw-handler-registry';
import {
  requestSystemContextResolver,
  requestSystemContextRules,
} from './request-system-context';
import { readOptions } from './session-read-buffers';
import { connectionSystemType } from './system-identity-cache';

/**
 * HandlerExporter entries don't implement the envelope recording dispatcher.
 * Reuse the public server dispatcher on an in-process transport for these
 * calls; the server is private to one agent request or a raw session's
 * open envelopes, never shared between destinations or SAP identities.
 * The host owns cancellation; there is no SDK client request timer.
 */
/** Keep one library server identity for the envelope owner; bind each call's
 * connection to that identity only after the hub checked its SAP identity. */
class ReadDispatcher extends BaseMcpServer {
  private readonly injected: Extract<ConnectionContext, { kind: 'injected' }>;

  constructor(context: HandlerContext, exposition: ExpositionLevel[]) {
    const options = readOptions();
    super({
      name: 'hub-read-dispatcher',
      accessChecks: accessPolicy().accessChecks,
      logger: loggerAdapter,
      systemType: connectionSystemType(context.connection),
      systemContextResolver: requestSystemContextResolver,
      systemContextRules: requestSystemContextRules,
      transportCloseEndsSession: false,
      stateIdleMinutes: NO_IDLE_BOUND,
      sessionKeepAliveMs: 0,
      envelopes: context.envelopes,
      readBuffer: false,
      readBufferScope: context.readBuffer,
      partsPerEnvelope: options.partsPerEnvelope,
      requestsInFlight: options.requestsInFlight,
    });
    this.injected = { kind: 'injected', connection: context.connection };
    this.setConnectionContext(this.injected);
    this.registerHandlers(rawHandlerRegistry(exposition));
  }

  bind(connection: HandlerContext['connection']): void {
    // sessionKeyOf compares the connection context by identity, not its
    // transport. The hub serializes raw calls and verifies SAP identity.
    this.injected.connection = connection;
  }
}

export class AgentReadServer {
  private transport?: InMemoryTransport;
  private server?: ReadDispatcher;
  private starting?: Promise<void>;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    {
      resolve: (response: JSONRPCResultResponse) => void;
      reject: (error: Error) => void;
    }
  >();

  constructor(
    private readonly context: HandlerContext,
    private readonly exposition: ExpositionLevel[],
  ) {}

  private receive(message: JSONRPCMessage): void {
    if (!('id' in message) || typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if ('error' in message) pending.reject(new Error(message.error.message));
    else if ('result' in message) pending.resolve(message);
    else pending.reject(new Error('Unexpected MCP response'));
  }

  private async request(
    method: string,
    params: JSONRPCRequest['params'],
  ): Promise<JSONRPCResultResponse> {
    const transport = this.transport;
    if (!transport) throw new Error('Agent read server is not connected');
    const id = ++this.nextId;
    const response = new Promise<JSONRPCResultResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      await transport.send({ jsonrpc: '2.0', id, method, params });
      return await response;
    } finally {
      this.pending.delete(id);
    }
  }

  private async start(): Promise<void> {
    const server = new ReadDispatcher(this.context, this.exposition);
    this.server = server;
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    this.transport = clientTransport;
    clientTransport.onmessage = (message) => this.receive(message);
    clientTransport.onclose = () => {
      for (const pending of this.pending.values())
        pending.reject(new Error('Agent read server closed'));
      this.pending.clear();
    };
    await server.connect(serverTransport);
    await clientTransport.start();
    await this.request('initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'hub-agent-read', version: '1.0.0' },
    });
    await clientTransport.send({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
  }

  bind(connection: HandlerContext['connection']): void {
    this.context.connection = connection;
    this.server?.bind(connection);
  }

  unbind(): void {
    this.bind(noConnectionContext().connection);
  }

  async call(name: string, args: ToolArgs): Promise<ToolResultLike> {
    this.starting ??= this.start();
    await this.starting;
    const response = await this.request('tools/call', {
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
  }

  async close(): Promise<void> {
    try {
      await this.transport?.close();
    } finally {
      try {
        await this.server?.dispose();
      } finally {
        await this.server?.terminalClose();
      }
    }
  }
}
