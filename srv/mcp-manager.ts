import { bearerToken } from './lib/principal';
import {
  bindSystemIdentity,
  connectionSapIdentity,
  connectionSystemType,
  warmSystemIdentity,
} from './lib/system-identity-cache';
import { processConnectionOpened } from './lib/usage/process-resources';
// Import env setup FIRST to ensure MCP_SKIP_ENV_LOAD is set before submodule imports
import './env-setup';

import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AbapConnection, SapConfig } from '@mcp-abap-adt/connection';
import { validateAuthHeaders } from '@mcp-abap-adt/header-validator';
import type { IAbapConnection } from '@mcp-abap-adt/interfaces-adt-connection';
import {
  HEADER_AUTHORIZATION,
  HEADER_SAP_CLIENT,
  HEADER_SAP_DESTINATION,
  HEADER_SAP_LOGIN,
  HEADER_SAP_PASSWORD,
  HEADER_SAP_URL,
} from '@mcp-abap-adt/interfaces-network';
import { EmbeddableMcpServer } from '@mcp-abap-adt/lib/embeddable';
import type { ToolArgs, ToolResultLike } from '@mcp-abap-adt/lib/handlers';
import { requestContextFromHeaders } from '@mcp-abap-adt/lib/request-context';
import { NO_IDLE_BOUND } from '@mcp-abap-adt/lib/state';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import cds from '@sap/cds';
import type { Request, Response } from 'express';
import {
  extractConnectivityContext,
  shouldUseConnectivity,
} from './connections';
import { createConnection } from './connections/connectionFactory';
import {
  type DestinationResolution,
  resolveDestinationSapConfig,
} from './connections/destinationResolver';
import { accessPolicy, assertAccessAllowed } from './lib/access-restrictions';
import { isReadEnvelopeCall } from './lib/additional-read-handlers';
import { AgentReadServer } from './lib/agent-read-server';
import { logErrorSafely } from './lib/errorUtils';
import { describeCaller, resolveExposition } from './lib/exposition';
import { maskLoginForLog } from './lib/log-mask';
import { loggerAdapter } from './lib/logger';
import {
  type CredentialBinding,
  type LongSession,
  longSessionsIfReady,
} from './lib/long-session';
import {
  policyHandlerRegistry,
  scriptAllowedToolNames,
} from './lib/raw-handler-registry';
import { type EstablishResult, safeStop } from './lib/request-connection';
import {
  requestSystemContextResolver,
  requestSystemContextRules,
  resolveRequestSystem,
  runWithRequestSystem,
} from './lib/request-system-context';
import { directSapAllowed } from './lib/session-config';
import {
  acquireDirectSessionConnection,
  acquireSessionConnection,
} from './lib/session-connection';
import {
  createEnvelopeOwner,
  readOptions,
  sessionReadBuffers,
} from './lib/session-read-buffers';
import {
  callStateTool,
  failureAnswer,
  isStateTool,
  stateToolDocs,
} from './lib/state-tools';
import { resolveSystemType, type SystemType } from './lib/system-type';
import { assertToolAllowed } from './lib/tool-authorization';
import { buildRawToolExpositionMap } from './lib/tool-exposition-map';
import { resolveSessionKey } from './session-id';

interface SapContext {
  sapConfig: SapConfig;
  source: 'headers' | 'destination';
  destination?: DestinationResolution;
  /** The declared system kind (`lib/system-type.ts`): header, destination, else onprem. */
  systemType: SystemType;
}

function summarizeJwt(token?: string): { preview: string; length: number } {
  if (!token) {
    return { preview: 'none', length: 0 };
  }
  return { preview: '[redacted]', length: token.length };
}

/**
 * Extract SAP configuration from HTTP request headers
 *
 * This function centralizes SAP config extraction logic and uses:
 * - validateAuthHeaders() from @mcp-abap-adt/header-validator for direct connections
 * - resolveDestinationSapConfig() for BTP Destination connections
 *
 * @param req - HTTP request with SAP configuration in headers
 * @returns SAP context with config, source, and optional destination info
 */
export async function extractSapContext(req: Request): Promise<SapContext> {
  const log = cds.log('mcp-manager');
  const destinationName = (
    req.headers[HEADER_SAP_DESTINATION] as string | undefined
  )?.trim();
  const sapClientHeader = (
    req.headers[HEADER_SAP_CLIENT] as string | undefined
  )?.trim();

  // Priority 1: BTP Destination (cloud-llm-hub specific)
  // This is NOT covered by validateAuthHeaders because it requires BTP Destination Service
  if (destinationName) {
    // Extract JWT from Authorization header if available
    // Note: JWT is only used for Principal Propagation destinations (OAuth2SAMLBearerAssertion)
    // For BasicAuthentication and OAuth2ClientCredentials, destination has its own credentials
    const authHeader = req.headers[HEADER_AUTHORIZATION.toLowerCase()] as
      | string
      | undefined;
    const jwtToken = bearerToken(authHeader);

    // Check for x-sap-login / x-sap-password for destination with Basic override
    const sapLogin = (
      req.headers[HEADER_SAP_LOGIN] as string | undefined
    )?.trim();
    const sapPassword = (
      req.headers[HEADER_SAP_PASSWORD] as string | undefined
    )?.trim();

    const resolved = await resolveDestinationSapConfig(
      destinationName,
      jwtToken,
    );
    if (
      resolved.authenticationType === 'PrincipalPropagation' &&
      (sapLogin || sapPassword)
    ) {
      log.debug(
        'Ignoring x-sap-login/x-sap-password because the destination uses principal propagation',
      );
    }
    const sapConfig: SapConfig = { ...resolved.sapConfig };
    // Declared: x-sap-system-type, else the destination's SAP_SYSTEM_TYPE,
    // else onprem. An unknown value is refused here with a 400.
    const systemType = resolveSystemType(req.headers, resolved.systemType);

    const destinationRequiresUserCredentials =
      ((resolved.proxyType ?? '').toLowerCase() === 'onpremise' &&
        resolved.authenticationType !== 'PrincipalPropagation') ||
      resolved.authenticationType === 'NoAuthentication';

    if (destinationRequiresUserCredentials && (!sapLogin || !sapPassword)) {
      const error = new Error(
        `Destination "${destinationName}" requires SAP username and password. ` +
          'Provide x-sap-login and x-sap-password headers.',
      ) as Error & { statusCode?: number; code?: string };
      error.statusCode = 401;
      error.code = 'SAP_CREDENTIALS_REQUIRED';
      throw error;
    }

    // Override with Basic auth from headers if provided
    if (
      resolved.authenticationType !== 'PrincipalPropagation' &&
      sapLogin &&
      sapPassword
    ) {
      sapConfig.authType = 'basic';
      sapConfig.username = sapLogin;
      sapConfig.password = sapPassword;
      delete sapConfig.jwtToken;
      log.info('Destination auth overridden with x-sap-login/x-sap-password', {
        destination: destinationName,
        username: maskLoginForLog(sapLogin),
      });
    }

    if (sapClientHeader) {
      sapConfig.client = sapClientHeader;
    }

    const { preview, length } = summarizeJwt(sapConfig.jwtToken);
    log.info('SAP config resolved from destination', {
      destination: resolved.destinationName,
      proxyType: resolved.proxyType ?? 'Internet',
      systemType,
      authType: sapConfig.authType,
      client: sapConfig.client || 'none',
      tokenPreview: preview,
      tokenLength: length,
    });

    return {
      sapConfig,
      source: 'destination',
      destination: resolved,
      systemType,
    };
  }

  // Priority 2: Direct connection (Basic/JWT) - use validateAuthHeaders
  // This centralizes header validation logic from mcp-abap-adt. Off unless
  // the operator allows it: by default the hub reaches SAP only through
  // destinations.
  if (req.headers[HEADER_SAP_URL] && !directSapAllowed()) {
    const error = new Error(
      'Direct SAP connections (x-sap-url) are disabled on this hub: name a destination in x-sap-destination, or ask the operator to set LLM_AGENT_DIRECT_SAP_CONNECTION=true.',
    ) as Error & { statusCode?: number; code?: string };
    error.statusCode = 403;
    error.code = 'DIRECT_SAP_CONNECTION_DISABLED';
    throw error;
  }
  // The kind is x-sap-system-type, else onprem — never guessed from x-sap-url
  // or the auth type. Refused first: a bad value costs nothing else.
  const systemType = resolveSystemType(req.headers);
  const validationResult = validateAuthHeaders(req.headers);

  // Log validation warnings
  if (validationResult.warnings.length > 0) {
    log.debug('Header validation warnings', {
      warnings: validationResult.warnings,
    });
  }

  // Check validation errors
  if (!validationResult.isValid || !validationResult.config) {
    const errorMessages = validationResult.errors.join('; ');
    log.error('Header validation failed', {
      errors: validationResult.errors,
      availableHeaders: Object.keys(req.headers).filter((h) =>
        h.toLowerCase().includes('sap'),
      ),
    });
    throw new Error(`Invalid authentication headers: ${errorMessages}`);
  }

  // Extract config from validation result
  const config = validationResult.config;

  // Build SapConfig from validated headers
  const sapConfig: SapConfig = {
    url: config.sapUrl || '',
    authType: (config.authType === 'xsuaa'
      ? 'jwt'
      : config.authType) as SapConfig['authType'],
  };

  // Add client if provided
  if (sapClientHeader) {
    sapConfig.client = sapClientHeader;
  } else if (config.sapClient) {
    sapConfig.client = config.sapClient;
  }

  // Add credentials based on auth type
  if (config.authType === 'basic') {
    if (!config.username || !config.password) {
      throw new Error('Basic auth requires username and password');
    }
    sapConfig.username = config.username;
    sapConfig.password = config.password;
  } else if (config.authType === 'jwt' || config.authType === 'xsuaa') {
    if (!config.jwtToken) {
      throw new Error('JWT auth requires JWT token');
    }
    sapConfig.jwtToken = config.jwtToken;

    // NOTE: cloud-llm-hub does NOT support token refresh for direct connections
    // Clients must refresh tokens themselves and send new JWT token in each request
    // For BTP Destinations, token management is automatic via BTP
  }

  const { preview, length } = summarizeJwt(sapConfig.jwtToken);
  log.info('SAP config extracted from headers (via validateAuthHeaders)', {
    url: sapConfig.url,
    systemType,
    authType: sapConfig.authType,
    client: sapConfig.client || 'none',
    tokenPreview: preview,
    tokenLength: length,
  });

  return {
    sapConfig,
    source: 'headers',
    systemType,
  };
}

/**
 * Result of creating MCP server for a single request
 */
export interface McpServerResult {
  /** EmbeddableMcpServer instance */
  server: EmbeddableMcpServer;
  /** Connection used by this server */
  connection: AbapConnection;
  /** Transport for handling the request */
  transport: StreamableHTTPServerTransport;
  /**
   * Hand the request to the transport INSIDE this request's system scope
   * (responsible, login, master system — `lib/request-system-context.ts`), as
   * the agent channels do. Without the scope lib 16 finds no responsible and
   * refuses every create with `system_context_missing`.
   */
  handle: (
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
  ) => Promise<void>;
  /** Cleanup function - MUST be called after request completes */
  cleanup: () => Promise<void>;
}

/** The JSON-RPC message fields the raw channel reads before dispatch. */
type RpcBody = {
  method?: string;
  id?: string | number;
  jsonrpc?: string;
  params?: { name?: string; arguments?: ToolArgs };
};

/** The caller's exposition; a caller without an MCP role is refused. */
function callerExposition(): {
  caller: ReturnType<typeof describeCaller>;
  exposition: ReturnType<typeof describeCaller>['exposition'];
} {
  // `describeCaller` reports WHO as well as WHAT, because the two are
  // routinely confused: a technical token runs as `system` with the client's
  // own scopes, so a human holding every role collection can still arrive
  // here as reader-only.
  const caller = describeCaller(cds.context?.user);
  const exposition = caller.exposition;
  if (exposition.length === 0) {
    throw new Error(
      caller.technical
        ? `Access denied: authenticated as technical client "${caller.id}" (client_credentials), which holds no MCP scope. A human's role collections do not apply to a technical token.`
        : 'Access denied: user has no MCP roles assigned',
    );
  }
  return { caller, exposition };
}

/** The library instance of the raw channel on `connection`. */
function newMcpServer(p: {
  connection: IAbapConnection;
  readBuffer: ReturnType<typeof sessionReadBuffers.scope> | undefined;
  sapContext: SapContext;
  exposition: ReturnType<typeof describeCaller>['exposition'];
  /** The instance lives as long as its hub session, which owns its end. */
  sessionOwned?: boolean;
}): EmbeddableMcpServer {
  const { sapConfig, destination, systemType } = p.sapContext;
  return new EmbeddableMcpServer({
    ...(p.sessionOwned ? { stateIdleMinutes: NO_IDLE_BOUND } : {}),
    readBuffer: p.readBuffer,
    envelopes: createEnvelopeOwner(),
    partsPerEnvelope: readOptions().partsPerEnvelope,
    requestsInFlight: readOptions().requestsInFlight,
    connection: p.connection,
    logger: loggerAdapter,
    systemType,
    handlersRegistry: policyHandlerRegistry(p.exposition),
    accessChecks: accessPolicy().accessChecks,
    abapGitRestrictions: accessPolicy().abapGitRestrictions,
    systemContextResolver: requestSystemContextResolver,
    systemContextRules: requestSystemContextRules,
    // A transport belongs to one HTTP request; the hub owns session teardown.
    transportCloseEndsSession: false,
    // Return an unconnected NEW instance: v20 connects and closes it.
    freshConnection: async () =>
      destination
        ? createConnection({
            sapConfig: { ...sapConfig },
            destinationName: destination.destinationName,
          })
        : createConnection({ sapConfig: { ...sapConfig }, systemType }),
  });
}

/** Throws when the caller may not call the tool: roles, then restrictions. */
function rawToolGate(
  exposition: ReturnType<typeof describeCaller>['exposition'],
): (name: string) => void {
  const policyMap = buildRawToolExpositionMap();
  return (name: string) => {
    assertToolAllowed(name, policyMap.get(name), exposition);
    assertAccessAllowed(name);
  };
}

/**
 * A transport for one HTTP request. The protocol result is filtered at the
 * hub boundary; calls are checked before dispatch, including names omitted
 * from tools/list.
 */
function filteredTransport(
  allowedTool: (name: string) => void,
): StreamableHTTPServerTransport {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // Stateless mode
    enableJsonResponse: true,
    allowedOrigins: undefined,
    allowedHosts: undefined,
    enableDnsRebindingProtection: false,
  });
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    if (
      'result' in message &&
      message.result &&
      'tools' in message.result &&
      Array.isArray(message.result.tools)
    ) {
      const listed: { name: string }[] = message.result.tools;
      // The stateful tools with the hub's descriptions (state-tools.ts).
      const stateTools = stateToolDocs().filter(
        (doc) => !listed.some((tool) => tool.name === doc.name),
      );
      message = {
        ...message,
        result: {
          ...message.result,
          tools: [...listed, ...stateTools].filter((tool) => {
            try {
              allowedTool(tool.name);
              return true;
            } catch {
              return false;
            }
          }),
        },
      };
    }
    return send(message, options);
  };
  return transport;
}

/** A refused tools/call answered as its JSON-RPC result; true when refused. */
function refusedToolCall(
  rpc: RpcBody | undefined,
  allowedTool: (name: string) => void,
  res: ServerResponse,
): boolean {
  if (rpc?.method !== 'tools/call') return false;
  try {
    allowedTool(rpc.params?.name ?? '');
    return false;
  } catch (error) {
    writeToolResult(res, rpc.id ?? null, {
      isError: true,
      content: [
        {
          type: 'text',
          text: error instanceof Error ? error.message : String(error),
        },
      ],
    });
    return true;
  }
}

function writeToolResult(
  res: ServerResponse,
  id: string | number | null,
  result: ToolResultLike,
): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

/** The request's system scope (responsible, login, master system). */
function requestSystemOf(
  httpReq: IncomingMessage,
): Parameters<typeof runWithRequestSystem>[0] {
  return {
    ...resolveRequestSystem(httpReq.headers),
    abapGitRemote: requestContextFromHeaders(httpReq.headers).abapGitRemote,
  };
}

/**
 * A stateful tool's call on the binding of the hub session; every failure
 * answers the JSON-RPC call, as the server's own registration does: invalid
 * arguments included.
 */
function callSessionStateTool(
  name: string,
  args: ToolArgs,
  p: {
    session: LongSession | undefined;
    userId: string;
    connection: IAbapConnection;
    readBuffer: ReturnType<typeof sessionReadBuffers.scope> | undefined;
    exposition: ReturnType<typeof describeCaller>['exposition'];
  },
): Promise<ToolResultLike> {
  return callStateTool(name, args, {
    session: p.session,
    userId: p.userId,
    context: {
      connection: p.connection,
      logger: loggerAdapter,
      readBuffer: p.readBuffer,
    },
    exposition: p.exposition,
    channel: 'mcp-agent',
    // What this caller's direct calls pass, writes included.
    policy: {
      allowed: scriptAllowedToolNames(
        p.exposition,
        rawToolGate(p.exposition),
        connectionSystemType(p.connection),
      ),
      readsOnly: false,
    },
  }).catch(failureAnswer);
}

/** What the raw route runs for one request. */
export interface McpRequestHandler {
  handle: McpServerResult['handle'];
  cleanup: McpServerResult['cleanup'];
}

/**
 * The raw channel inside a hub session: one library instance per session,
 * on the session's held connection (`acquireSessionConnection`: the same
 * credential rules as the agent channels), so locks, a batch and read
 * envelopes last as long as the session. Every request of the session runs
 * in the session's queue, on a transport of its own connected to that
 * instance; the instance goes when the session's connection changes or the
 * session closes. The system is a destination's (BTP ABAP, Cloud Connector)
 * or the one x-sap-url names with its credentials. `undefined` when the
 * request is not one: no live session, or a message that does not reach SAP.
 */
export async function sessionMcpHandler(
  req: Request,
  res: Response,
  opts: { establish: boolean },
): Promise<McpRequestHandler | undefined> {
  if (!opts.establish) return undefined;
  const { key } = resolveSessionKey(req);
  const sessions = longSessionsIfReady();
  if (!key || !sessions) return undefined;
  const sapContext = await extractSapContext(req);
  const destination = sapContext.destination?.destinationName;
  const { caller, exposition } = callerExposition();
  const session = sessions.get(caller.id, key);
  if (!session) return undefined;
  // A destination's connection (BTP ABAP, Cloud Connector), else the system
  // the request names by x-sap-url with its own credentials.
  const sessionConnection = () =>
    destination
      ? acquireSessionConnection(session, req, res, destination)
      : acquireDirectSessionConnection(
          session,
          req,
          res,
          directSystemKey(sapContext),
          directCredential(req, sapContext, caller.id),
          () => establishDirectConnection(req, res, sapContext),
        );
  const log = cds.log('mcp-manager');
  const allowedTool = rawToolGate(exposition);

  const handle = async (
    httpReq: IncomingMessage,
    httpRes: ServerResponse,
    body: unknown,
  ): Promise<void> => {
    const rpc = body as RpcBody;
    if (refusedToolCall(rpc, allowedTool, httpRes)) return;
    // Watched from the start: a client that leaves while the request waits
    // in the session's queue must not hold the queue.
    const answered = new Promise<void>((resolve) => {
      if (httpRes.closed) resolve();
      else httpRes.once('close', () => resolve());
    });
    const ran = await runWithRequestSystem(requestSystemOf(httpReq), () =>
      sessions.run(session, async () => {
        const acquired = await sessionConnection();
        if (acquired.handled) return;
        const connection = acquired.connection;
        const sapIdentity = connectionSapIdentity(connection);
        const readBuffer = sapIdentity
          ? sessionReadBuffers.scope(caller.id, session.key, sapIdentity)
          : undefined;
        const name = rpc?.params?.name;
        if (
          rpc?.jsonrpc === '2.0' &&
          rpc.method === 'tools/call' &&
          rpc.id !== undefined &&
          name &&
          isStateTool(name)
        ) {
          const result = await callSessionStateTool(
            name,
            rpc.params?.arguments ?? {},
            { session, userId: caller.id, connection, readBuffer, exposition },
          );
          writeToolResult(httpRes, rpc.id, result);
          return;
        }
        const server = await sessionInstance(session, connection, () =>
          newMcpServer({
            connection,
            readBuffer,
            sapContext,
            exposition,
            sessionOwned: true,
          }),
        );
        const transport = filteredTransport(allowedTool);
        // The answer is written when the call ends, after handleRequest
        // returns: the transport stays until the response is done.
        await server.connect(transport);
        try {
          await transport.handleRequest(httpReq, httpRes, body);
          await answered;
        } finally {
          try {
            await transport.close();
          } catch (err) {
            log.warn('Failed to close transport of a session request', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }),
    );
    if (ran && 'refused' in ran && !httpRes.headersSent) {
      writeToolResult(httpRes, rpc?.id ?? null, {
        isError: true,
        content: [{ type: 'text', text: ran.refused }],
      });
    }
  };

  // The session owns the instance and the connection: a request ends nothing.
  return { handle, cleanup: async () => undefined };
}

/** The system a request names by x-sap-url: kind, URL and client. */
function directSystemKey(sapContext: SapContext): string {
  return JSON.stringify([
    sapContext.systemType,
    sapContext.sapConfig.url,
    sapContext.sapConfig.client ?? '',
  ]);
}

/** What a request on x-sap-url authenticates with: its login, or the JWT. */
function directCredential(
  req: Request,
  sapContext: SapContext,
  hubUserId: string,
): CredentialBinding {
  const { sapConfig } = sapContext;
  const scope = sapConfig.client ? { sapClient: sapConfig.client } : {};
  if (sapConfig.authType === 'basic')
    return { kind: 'basic', sapLogin: sapConfig.username, ...scope };
  if (sapConfig.jwtToken)
    return {
      kind: 'jwt',
      // The hub's own bearer is the hub user's: a new one renews. Any other
      // SAP token is its own principal (system-identity-cache.ts), so another
      // token is another SAP user, refused as a mismatch.
      jwtUser:
        sapConfig.jwtToken === bearerToken(req.headers.authorization)
          ? hubUserId
          : `token:${createHash('sha256').update(sapConfig.jwtToken).digest('hex')}`,
      jwt: sapConfig.jwtToken,
      ...scope,
    };
  return { kind: 'none', ...scope };
}

/**
 * A connection to the system named by x-sap-url, connected and its identity
 * bound, as the per-request server opens one; a failed connect is answered
 * 401 here.
 */
async function establishDirectConnection(
  req: Request,
  res: Response,
  sapContext: SapContext,
): Promise<EstablishResult> {
  const { sapConfig, systemType } = sapContext;
  const connection = createConnection({ sapConfig, systemType });
  try {
    await connection.connect();
    processConnectionOpened(connection);
    bindSystemIdentity(connection, {
      systemType,
      sapConfig,
      jwt: bearerToken(req.headers.authorization),
    });
    await warmSystemIdentity(connection, systemType);
    return { connection, handled: false };
  } catch (err) {
    await safeStop(connection);
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          type: 'SAP_CREDENTIALS_FAILED',
          message: `SAP connection failed for ${sapConfig.url}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        },
      }),
    );
    return { handled: true };
  }
}

/**
 * The session's instance on `connection`: the held one, else a new one in
 * place of an instance on a connection the session no longer holds.
 */
async function sessionInstance(
  session: LongSession,
  connection: IAbapConnection,
  build: () => EmbeddableMcpServer,
): Promise<EmbeddableMcpServer> {
  const held = session.mcpInstance;
  if (held && held.connection === connection && held.server) return held.server;
  session.mcpInstance = undefined;
  await held?.close();
  const server = build();
  const log = cds.log('mcp-manager');
  session.mcpInstance = {
    connection,
    server,
    // The connection is the session's: dropSessionConnection stops it.
    close: async () => {
      try {
        await server.dispose();
      } catch (err) {
        log.warn('Failed to dispose a session MCP instance', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        try {
          await server.terminalClose();
        } catch (err) {
          log.warn('Failed to close a session MCP instance', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
  };
  return server;
}

/**
 * Create MCP server instance for a single HTTP request
 *
 * ## Per-Request Architecture
 *
 * Each POST request creates:
 * 1. **New connection** - Fresh AbapConnection (CloudSdkAbapConnection or direct)
 * 2. **New MCP server** - Fresh EmbeddableMcpServer with that connection
 * 3. **New transport** - StreamableHTTPServerTransport for this request
 *
 * This follows the standard MCP pattern where each request is independent.
 *
 * ### Connection Types:
 *
 * **With x-sap-destination header:**
 * - Uses CloudSdkAbapConnection
 * - BTP Destination Service manages authentication
 * - Supports Principal Propagation, OAuth2, Basic auth via BTP
 *
 * **Without x-sap-destination (direct connection):**
 * - Uses AdtOnPremConnector (Basic) or AdtCloudConnector (JWT) from @mcp-abap-adt/connection
 * - Simple JWT or Basic auth directly to SAP
 * - NO token refresh - client must send valid token each request
 *
 * @param req - HTTP request with SAP configuration in headers
 * @param opts.establish - Whether to open the ABAP connection now. `connect()`
 *   is the establishing call, so it COSTS ONE SAP SESSION — pass false for
 *   JSON-RPC methods that never reach SAP (`initialize`, `tools/list`, `ping`,
 *   notifications). An MCP client that pings every 10s would otherwise log on
 *   and off every 10s. Defaults to true so any caller that does not classify
 *   its request keeps the old, always-connect behaviour.
 * @returns MCP server, connection, transport, and cleanup function
 */
export async function createMCPServerForRequest(
  req: Request,
  opts: { establish?: boolean } = {},
): Promise<McpServerResult> {
  const establish = opts.establish !== false;
  const log = cds.log('mcp-manager');

  try {
    const sapContext = await extractSapContext(req);
    const { sapConfig, destination, systemType } = sapContext;

    const connectivityFromHeader = shouldUseConnectivity(req);
    const destinationRequiresConnectivity =
      (destination?.proxyType ?? '').toLowerCase() === 'onpremise';
    const useConnectivity =
      connectivityFromHeader || destinationRequiresConnectivity;
    const connectivityContext = extractConnectivityContext(req);

    if (
      !connectivityContext.locationId &&
      destination?.cloudConnectorLocationId
    ) {
      connectivityContext.locationId = destination.cloudConnectorLocationId;
    }

    log.info('Creating new MCP server for request', {
      sapUrl: sapConfig.url,
      authType: sapConfig.authType,
      destination: destination?.destinationName ?? 'none',
      useConnectivity,
    });

    // Resolve exposition from CAP auth (cds.context.user) — before any
    // connection is built, so a refused caller costs no SAP session.
    const { caller, exposition } = callerExposition();

    log.info('Resolved MCP exposition for caller', caller);

    // Create NEW connection for this request: a destination's
    // CloudSdkAbapConnection, or the direct connector for the declared kind.
    const connection = destination
      ? createConnection({
          sapConfig,
          destinationName: destination.destinationName,
        })
      : createConnection({ sapConfig, systemType });
    // From here on every exit path that does not hand the connection to the
    // caller (whose cleanup ends it) ends the session itself.
    try {
      try {
        // Only when this request actually reaches SAP. EmbeddableMcpServer's
        // constructor merely stores the connection (its handler registry is built
        // from a null-connection context), and the wrapper lambdas call
        // getConnection() lazily — so an unconnected connection is safe to inject
        // and costs nothing on the ABAP side.
        if (establish) {
          await connection.connect();
          processConnectionOpened(connection);
          bindSystemIdentity(connection, {
            systemType,
            sapConfig,
            destinationName: destination?.destinationName,
            authenticationType: destination?.authenticationType,
            jwt: bearerToken(req.headers.authorization),
          });
          await warmSystemIdentity(connection, systemType);
        }
      } catch (connectErr) {
        const error = new Error(
          `SAP connection failed for destination "${destination?.destinationName ?? 'none'}": ${
            connectErr instanceof Error
              ? connectErr.message
              : String(connectErr)
          }`,
        ) as Error & { statusCode?: number; code?: string };
        error.statusCode = 401;
        error.code = 'SAP_CREDENTIALS_FAILED';
        throw error;
      }

      log.debug('Connection created', {
        connectionType: connection.constructor.name,
        destinationName: destination?.destinationName,
        authType: sapConfig.authType,
      });

      // Create NEW EmbeddableMcpServer with injected connection. The DECLARED
      // kind (never the proxy type) decides which tools are exposed (e.g. the
      // onprem-only CreateProgram) and, in lib 16, whether a create asks the
      // system for its responsible (cloud) or takes the login (onprem) — per
      // instance, without mutating the global SAP_SYSTEM_TYPE env var.
      const { key } = resolveSessionKey(req);
      const sessions = longSessionsIfReady();
      const session = key && sessions?.get(caller.id, key);
      const sapIdentity = connectionSapIdentity(connection);
      const readBuffer =
        session && sapIdentity
          ? sessionReadBuffers.scope(caller.id, session.key, sapIdentity)
          : undefined;
      // Script runs and resources are not this instance's: they live in the
      // binding of the request's hub session (state-tools.ts), dispatched below.
      const mcpServer = newMcpServer({
        connection,
        readBuffer,
        sapContext,
        exposition,
      });

      const allowedTool = rawToolGate(exposition);
      const transport = filteredTransport(allowedTool);

      // A run started in one request is read in the next one of the same
      // hub session: the call goes to that session's binding, serialised
      // with the session's other calls. No session, no state.
      const stateCall = async (
        name: string,
        args: ToolArgs,
      ): Promise<ToolResultLike> => {
        const call = (live: typeof session | undefined) =>
          callSessionStateTool(name, args, {
            session: live || undefined,
            userId: caller.id,
            connection,
            readBuffer,
            exposition,
          });
        if (!sessions || !session) return call(undefined);
        const result = await sessions.run(session, () => call(session));
        return 'refused' in result
          ? {
              isError: true,
              content: [{ type: 'text', text: result.refused }],
            }
          : result;
      };

      // Connect transport to MCP server
      await mcpServer.connect(transport);

      log.info('MCP server created for request', {
        connectionType: connection.constructor.name,
        hasDestination: !!destination?.destinationName,
      });

      // Cleanup function - MUST be called after request completes
      // Once per request: the server calls it from the response's `close`
      // listener AND from its `finally`; both get the same teardown.
      // Raw HTTP is normally stateless. A live x-clh-session can keep an
      // additional read-only dispatcher for its open envelopes. Never share
      // an InstanceEnvelopes between EmbeddableMcpServer instances.
      const envelopeCall = async (
        name: string,
        args: ToolArgs,
      ): Promise<ToolResultLike> => {
        const refused = (text: string): ToolResultLike => ({
          isError: true,
          content: [{ type: 'text', text }],
        });
        if (!sessions || !session || !sapIdentity)
          return refused(
            'envelopes_unavailable: a raw read envelope requires a live x-clh-session and an identified SAP user.',
          );
        const result = await sessions.run(session, async () => {
          session.rawEnvelopeInstances ??= new Map();
          const instances = session.rawEnvelopeInstances;
          let instance = instances.get(sapIdentity);
          if (!instance) {
            const envelopes = createEnvelopeOwner();
            const server = new AgentReadServer(
              { connection, logger: loggerAdapter, envelopes, readBuffer },
              resolveExposition(['MCP_Reader']),
            );
            instance = {
              server,
              envelopes,
              close: () => server.close(),
            };
            instances.set(sapIdentity, instance);
          }
          instance.server.bind(connection);
          try {
            return await instance.server.call(name, args);
          } finally {
            instance.server.unbind();
            if (instance.envelopes.size() === 0) {
              instances.delete(sapIdentity);
              await instance.close();
            }
          }
        });
        return 'refused' in result ? refused(result.refused) : result;
      };

      let cleaning: Promise<void> | null = null;
      let rawEnvelopeRun: Promise<ToolResultLike> | undefined;
      const cleanup = (): Promise<void> => {
        cleaning ??= teardown();
        return cleaning;
      };
      const teardown = async () => {
        // A disconnected HTTP client does not interrupt a dispatched envelope.
        await rawEnvelopeRun?.catch(() => undefined);
        try {
          await transport.close();
        } catch (err) {
          log.warn('Failed to close transport during cleanup', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        // End the server-side ADT session (releases a left-open edit-lock):
        // closeSession + reset for a destination connection, endSession (the
        // logoff, after any LOCK..UNLOCK) for a direct connector. Never throws.
        try {
          await mcpServer.dispose();
        } finally {
          try {
            await mcpServer.terminalClose();
          } finally {
            await safeStop(connection);
          }
        }
      };

      const handle = (
        httpReq: IncomingMessage,
        res: ServerResponse,
        body: unknown,
      ): Promise<void> => {
        const rpc = body as RpcBody;
        if (refusedToolCall(rpc, allowedTool, res)) return Promise.resolve();
        return runWithRequestSystem(requestSystemOf(httpReq), async () => {
          const name = rpc?.params?.name;
          const args = rpc?.params?.arguments ?? {};
          if (
            rpc?.jsonrpc === '2.0' &&
            rpc.method === 'tools/call' &&
            rpc.id !== undefined &&
            name &&
            isReadEnvelopeCall(name, args)
          ) {
            rawEnvelopeRun = envelopeCall(name, args);
            const result = await rawEnvelopeRun;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
            return;
          }
          if (
            rpc?.jsonrpc === '2.0' &&
            rpc.method === 'tools/call' &&
            rpc.id !== undefined &&
            name &&
            isStateTool(name)
          ) {
            rawEnvelopeRun = stateCall(name, args);
            const result = await rawEnvelopeRun;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
            return;
          }
          await transport.handleRequest(httpReq, res, body);
        });
      };

      return {
        server: mcpServer,
        connection,
        transport,
        handle,
        cleanup,
      };
    } catch (setupErr) {
      await safeStop(connection);
      throw setupErr;
    }
    // biome-ignore lint/suspicious/noExplicitAny: Error type from MCP server creation is not fully typed
  } catch (err: any) {
    // biome-ignore lint/suspicious/noExplicitAny: Context can contain any values
    const context: Record<string, any> = {
      destination: (req.headers[HEADER_SAP_DESTINATION] as string) || undefined,
    };

    logErrorSafely(log, 'MCP server creation', err, context);

    if (err instanceof Error) {
      const errWithCode = err as Error & { statusCode?: number; code?: string };
      errWithCode.statusCode = errWithCode.statusCode || 502;
      errWithCode.code =
        errWithCode.code || err?.name || 'MCP_SERVER_CREATION_FAILED';
    }

    throw err;
  }
}
