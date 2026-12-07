import { ensureModelCatalog } from './lib/model-catalog';
import { ragReadinessGuard, setRagMigrationReady } from './lib/rag-readiness';
import { RAG_WRITE_MAX_BYTES } from './lib/rag-write-operations';
import { requireAdminRole } from './lib/require-admin-role';
import {
  beginUsageShutdown,
  closeUsageSessions,
} from './lib/usage/session-records';
import {
  completeUsageShutdown,
  USAGE_SHUTDOWN_TIMEOUT_MS,
} from './lib/usage/shutdown';
import {
  handleDeleteUserMcp,
  handlePutUserMcp,
  handleUserMcpResult,
  invalidUserMcpRequest,
} from './lib/user-mcp-handler';
import {
  handleGetSessionModels,
  handlePutSessionModels,
} from './session-models-handler';
import { createUsageRouter } from './usage-handler';
/**
 * Custom server.ts for CAP bootstrap.
 * This file is automatically loaded by CAP and registers streaming endpoints.
 *
 * CRITICAL: Environment variables must be set BEFORE imports
 * The mcp-abap-adt submodule has auto-start code that runs on import
 *
 * NOTE: cloud-llm-hub always gets SAP configuration from HTTP headers (X-SAP-Destination
 * or X-SAP-URL, X-SAP-JWT-TOKEN, etc.), not from .env files. The .env file is only needed
 * when running mcp-abap-adt standalone (not through cloud-llm-hub).
 */

// Import env setup FIRST to ensure MCP_SKIP_ENV_LOAD is set before any submodule imports
import './env-setup';

import {
  HEADER_SAP_DESTINATION,
  HEADER_SAP_URL,
} from '@mcp-abap-adt/interfaces-network';
import cds from '@sap/cds';
import type { Application, NextFunction, Request, Response } from 'express';
import express from 'express';
import { z } from 'zod';
import { ensureAiCoreCredentials, getAgentConfig } from './agent-config';
import {
  collectionsRestoreStatus,
  getCollectionRegistry,
  getDestinationMappings,
  initProviders,
  initSmartAgents,
  isProvidersReady,
  refreshDestinations,
  resolveSystemDestination,
  startCollectionRestore,
} from './agent-manager';
import { createAgentMcpServerForRequest } from './agent-mcp';
import { handleAnthropicMessages } from './anthropic-handler';
import { accessPolicy } from './lib/access-restrictions';
import { createAgentProfileWaiter } from './lib/agent-profile-seeds';
import { createBasicToBearerMiddleware } from './lib/basic-to-bearer';
import { getAvailableDestinations } from './lib/btp-destinations';
import { restoreHealth } from './lib/collection-persistence';
import {
  handleDialogueAck,
  handleDialogueEvents,
} from './lib/dialogue-events-handler';
import { closeDialogue } from './lib/dialogue-sessions';
import { initializeDialogueStore } from './lib/dialogue-store';
import {
  formatErrorMessage,
  httpErrorText,
  logErrorSafely,
} from './lib/errorUtils';
import {
  deleteSession,
  forgetEmptySessions,
  sessionIsLive,
  shutdownGatekeeper,
} from './lib/gatekeeper';
import { gatekeeperConfig } from './lib/gatekeeper-config';
import { installThrottleObserver } from './lib/gatekeeper-metrics';
import { guardedTask } from './lib/guarded-task';
import {
  assertHubStoresEmbedder,
  assertStandaloneStoreEmbedder,
} from './lib/hub-store-embedder';
import { initLongSessions, longSessionsIfReady } from './lib/long-session';
import {
  agentStepCalls,
  jsonRpcError,
  jsonRpcErrorFor,
  mcpDestinationFailureMessage,
  mcpDestinationRefusal,
} from './lib/mcp-destination-guard';
import { needsSapConnection } from './lib/mcp-request';
import {
  openStandalonePlannerMemory,
  PLANNER_MEMORY_STORE,
} from './lib/planner-context';
import { type Providers, startProviders } from './lib/providers';
import {
  isRagMigrationReady,
  persistentMigrationProviders,
  runStartMigrations,
} from './lib/rag-migration';
import { requireMcpRole } from './lib/require-mcp-role';
import { initializeRunRecordStore } from './lib/run-record-store';
import { killScriptRuns } from './lib/script-runs';
import { sessionConfig } from './lib/session-config';
import type { LongSessionRequest } from './lib/session-connection';
import {
  drainSessionHistoryWrites,
  stopSessionHistoryWrites,
} from './lib/session-history-collection';
import {
  lifecycleHooks,
  openSession,
  resolveSession,
  SessionLimitError,
  setSessionAgentsCollection,
  startSessionSweep,
  sweepSessionCollections,
  takeRevivalNotice,
} from './lib/session-lifecycle';
import {
  requireLongSession,
  sessionMiddleware,
} from './lib/session-middleware';
import { readOptions } from './lib/session-read-buffers';
import { createSessionRecordStore } from './lib/session-record-store';
import { openAiSessionRefusal } from './lib/throttle-surfacing';
import {
  compatibleFingerprintHashes,
  fingerprintHash,
} from './lib/tool-corpus';
import {
  toolSearchReadinessGuard,
  withToolSearchHealth,
} from './lib/tool-search-health';
import { readUsageConfig } from './lib/usage/config';
import { startProcessMeter, stopProcessMeter } from './lib/usage/process-meter';
import {
  initUsage,
  type UsageRuntime,
  usageRuntime,
} from './lib/usage/runtime';
import {
  startStorageMeter,
  stopStorageMeter,
} from './lib/usage/storage-scheduler';
import { createMCPServerForRequest, sessionMcpHandler } from './mcp-manager';
import {
  handleChatCompletions,
  handleModels,
  handleUsage,
} from './openai-handler';
import { registerRagRoutes } from './rag-handler';
import { buildClearCookie, resolveSessionKey, sessionIdOf } from './session-id';

/**
 * RAG collection management routes (/v1/rag/*). Mounted in `bootstrap`, filled
 * once the async provider startup has finished (spec §4.1); until then it is
 * empty and a gate in front of it answers 503 for those paths.
 */
const ragRouter = express.Router();

/**
 * Type guard for MCP request body
 */
function isMcpRequestBody(body: unknown): body is {
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
  id?: string | number;
} {
  return body !== null && typeof body === 'object' && !Array.isArray(body);
}

/**
 * Destination guard: a SAP-backed MCP call that names no destination, in a
 * subaccount that has none, is answered with what to configure — the MCP
 * server is never built for it. Calls that need no SAP pass.
 *
 * @returns true when the call was refused (the response is sent)
 */
async function refuseWithoutDestination(
  req: Request,
  res: Response,
  body: unknown,
  needsSap: boolean,
  named: boolean,
): Promise<boolean> {
  if (!needsSap) return false;
  const direct = !!req.headers[HEADER_SAP_URL];
  const available =
    direct || named
      ? []
      : (await getAvailableDestinations()).map((d) => d.name);
  const refusal = mcpDestinationRefusal(named, direct, available);
  if (!refusal) return false;
  cds.log('mcp-proxy').info('MCP call refused by the destination guard', {
    reason: refusal.reason,
  });
  const error = jsonRpcErrorFor(body, refusal.message, {
    reason: refusal.reason,
  });
  if (error) {
    res
      .writeHead(503, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(error));
  } else {
    res.writeHead(202).end();
  }
  return true;
}

/**
 * Stream-HTTP endpoint handler - proxies to embedded MCP server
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
 * @param req - HTTP request
 * @param res - HTTP response
 */
export async function handleStreamHTTP(
  req: Request,
  res: Response,
): Promise<void> {
  const log = cds.log('mcp-proxy/stream-http');
  let body: unknown = null;
  let cleanup: (() => Promise<void>) | null = null;

  // The plain MCP is off by default (LLM_AGENT_PLAIN_MCP): every call stands
  // alone there, with no long session. The agent MCP is the external channel.
  if (!sessionConfig().plainMcp) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: 'PLAIN_MCP_DISABLED',
        message:
          'The plain MCP endpoint is disabled on this hub. Connect through the agent MCP at /mcp/agent/stream/http, or ask the operator to set LLM_AGENT_PLAIN_MCP=true.',
        supportedEndpoint: '/mcp/agent/stream/http',
      }),
    );
    return;
  }

  // Only handle POST requests (like mcp-abap-adt)
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method not allowed');
    return;
  }

  try {
    // Read request body first (like mcp-abap-adt does)
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    if (chunks.length > 0) {
      const bodyString = Buffer.concat(chunks).toString('utf-8');
      log.debug('Raw body received', {
        bodyLength: bodyString.length,
      });
      try {
        body = JSON.parse(bodyString);
      } catch {
        body = bodyString || null;
      }
    }

    // Log request details for debugging
    if (isMcpRequestBody(body)) {
      const toolName =
        body.params?.name || body.method?.replace('tools/', '') || 'unknown';
      const toolArgs = body.params?.arguments || {};
      log.info('MCP request', {
        method: body.method,
        toolName,
        toolArgs:
          Object.keys(toolArgs).length > 0
            ? {
                class_name: toolArgs.class_name || toolArgs.className,
                object_name: toolArgs.object_name || toolArgs.objectName,
                table_name: toolArgs.table_name || toolArgs.tableName,
                allKeys: Object.keys(toolArgs),
              }
            : {},
        requestId: body.id || 'no-id',
      });
    }

    // Create NEW MCP server for this request (per-request architecture).
    // The ABAP connection is opened only when the message actually reaches SAP.
    const establish = needsSapConnection(body);
    const named = !!(
      req.headers[HEADER_SAP_DESTINATION] as string | undefined
    )?.trim();
    if (await refuseWithoutDestination(req, res, body, establish, named)) {
      return;
    }
    // Inside a hub session the session's library instance answers, on the
    // session's connection; otherwise a server for this request alone.
    const result =
      (await sessionMcpHandler(req, res, { establish })) ??
      (await createMCPServerForRequest(req, { establish }));
    cleanup = result.cleanup;
    if (!establish) {
      log.debug('MCP request answered without opening a SAP session', {
        method: isMcpRequestBody(body) ? body.method : 'batch',
      });
    }

    // Close transport when response closes
    res.on('close', () => {
      if (cleanup) {
        cleanup().catch((err) => {
          log.warn('Cleanup failed on response close', { error: String(err) });
        });
      }
    });

    // Handle HTTP request through transport, inside this request's system
    // scope (responsible / login / master system) like the agent channels.
    try {
      await result.handle(req, res, body);
    } catch (transportError: unknown) {
      const errorObj = transportError as {
        message?: string;
        constructor?: { name?: string };
      };
      const errorDetails: Record<string, unknown> = {
        error_type: errorObj?.constructor?.name || 'Unknown',
        error_message: errorObj?.message || String(transportError),
        toolName: isMcpRequestBody(body)
          ? body.params?.name || 'unknown'
          : 'unknown',
      };

      const transportErr = transportError as {
        response?: { status?: number; statusText?: string };
      };
      if (transportErr?.response) {
        errorDetails.http_status = transportErr.response.status;
        errorDetails.http_status_text = transportErr.response.statusText;
      }

      log.error('Transport request failed', errorDetails);
      throw transportError;
    }

    log.debug('Request completed');
  } catch (error: unknown) {
    const context: Record<string, unknown> = {
      path: req.path,
      method: req.method,
    };

    if (isMcpRequestBody(body)) {
      context.tool_name =
        body.params?.name || body.method?.replace('tools/', '') || 'unknown';
    }

    logErrorSafely(log, 'HTTP request handling', error, context);

    if (!res.headersSent) {
      const err = error as {
        response?: { status?: number };
        statusCode?: number;
      };
      const statusCode = err?.response?.status || err?.statusCode || 500;
      const userMessage = formatErrorMessage(error);
      const destination = (
        req.headers[HEADER_SAP_DESTINATION] as string | undefined
      )?.trim();
      if (destination) {
        // The destination failed while the call ran: say which and what to check.
        res
          .writeHead(statusCode, { 'Content-Type': 'application/json' })
          .end(
            JSON.stringify(
              jsonRpcError(
                isMcpRequestBody(body) ? body.id : null,
                mcpDestinationFailureMessage(destination, userMessage),
                { reason: 'destination_failed', destination },
              ),
            ),
          );
      } else {
        res.writeHead(statusCode).end(httpErrorText(statusCode, userMessage));
      }
    } else {
      res.end();
    }
  } finally {
    // Ensure cleanup always runs
    if (cleanup) {
      try {
        await cleanup();
      } catch (err) {
        log.warn('Cleanup failed', { error: String(err) });
      }
    }
  }
}

/** Whether the request came over HTTPS (directly or behind the approuter). */
function isSecure(req: Request): boolean {
  return !!(req.secure || req.headers['x-forwarded-proto'] === 'https');
}

/**
 * POST /v1/session — open a long session (the HTTP form of `session_open`).
 *
 * Answers 201 with the key, which the client sends in `x-clh-session` from now
 * on. Cookies never select a long session.
 */
export async function handleOpenSession(
  req: Request,
  res: Response,
): Promise<void> {
  const destination = (req.body as { destination?: unknown } | undefined)
    ?.destination;
  if (destination !== undefined && typeof destination !== 'string') {
    res.status(400).json({
      error: {
        message: 'destination must be a string',
        type: 'invalid_request_error',
      },
    });
    return;
  }
  const userId = cds.context?.user?.id ?? 'anonymous';
  const parsedInput = z
    .object({ agentsCollectionId: z.string().optional() })
    .safeParse(req.body ?? {});
  if (!parsedInput.success) {
    res
      .status(400)
      .json({ error: { message: 'agentsCollectionId must be a string' } });
    return;
  }
  const input = parsedInput.data;
  let s: Awaited<ReturnType<typeof openSession>>;
  try {
    const existing = (req as LongSessionRequest).longSession;
    if (
      existing &&
      existing.userId === userId &&
      resolveSessionKey(req).key === existing.key
    ) {
      await setSessionAgentsCollection(existing, input?.agentsCollectionId);
      s = existing;
    } else
      s = await openSession(
        userId,
        destination?.trim() || undefined,
        input?.agentsCollectionId,
      );
  } catch (error) {
    res.status(400).json({
      error: {
        message:
          error instanceof Error
            ? error.message
            : 'Invalid session configuration',
      },
    });
    return;
  }
  if ('refused' in s) {
    // A new key never exists already: the refusal is the cap.
    const r = openAiSessionRefusal('SESSION_LIMIT');
    res.status(r.status).json(r.body);
    return;
  }
  if (
    req.headers.cookie
      ?.split(';')
      .some((part) => part.trim().startsWith('clh_session=ls-'))
  )
    res.setHeader('Set-Cookie', buildClearCookie(isSecure(req)));
  res.status(201).json({
    session: s.key,
    ttlSeconds: Math.floor(sessionConfig().ttlMs / 1000),
    destination: s.destination ?? null,
    agentsCollectionId: s.agentsCollectionId,
  });
}

/**
 * DELETE /v1/session, and POST /v1/session/close for `sendBeacon`.
 *
 * A long session is closed for good (`explicit`): its ABAP session, history,
 * session collections, destination and record. Respond after requesting close;
 * cooperative task settlement and cleanup run in the background.
 * Without a long session: the clear-chat of before.
 */
export async function handleCloseSession(
  req: Request,
  res: Response,
): Promise<void> {
  const s = (req as LongSessionRequest).longSession;
  if (
    s &&
    s.userId === (cds.context?.user?.id ?? 'anonymous') &&
    resolveSessionKey(req).key === s.key
  ) {
    guardedTask(
      'long session cleanup',
      cds.log('session'),
      () =>
        Promise.all([
          // Start stopping even if the registry is waiting for an active turn.
          closeDialogue(s.userId, s.key, 'explicit', false),
          longSessionsIfReady()?.close(s.userId, s.key, 'explicit'),
        ]),
      { errorTypeOnly: true },
    )();
    // The cookie named the closed session: clear it, so that a later plain
    // request is not refused for a key that is gone.
    if (
      req.headers.cookie
        ?.split(';')
        .some((part) => part.trim() === `clh_session=${s.key}`)
    )
      res.setHeader('Set-Cookie', buildClearCookie(isSecure(req)));
    res.writeHead(204);
    res.end();
    return;
  }
  const sessionId = sessionIdOf(req);
  if (!sessionId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { message: 'no session (the clh_session cookie is required)' },
      }),
    );
    return;
  }
  const userId = cds.context?.user?.id ?? 'anonymous';
  // Answered at the mark. The session is unreachable from this moment; its
  // bytes go when the last operation against them has stopped — a pipeline
  // runs to its own end, a RAG upload is cancelled and then waited for.
  void deleteSession(userId, sessionId).catch((err) =>
    cds.log('session').warn('session removal failed', {
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  res.writeHead(204);
  res.end();
}

// NOTE: Destination probe is implemented as CAP function ProbeDestination in mcp-proxy.ts
// It uses executeHttpRequest from SAP Cloud SDK for automatic destination handling

/**
 * Register middleware and endpoints for /mcp and /v1 routes.
 *
 * Authentication uses CAP's built-in middleware (cds.middlewares.before)
 * applied to custom Express routes. This handles both:
 * - Development: mocked auth via Basic header (users from package.json cds config)
 * - Production: XSUAA JWT validation via @sap/xssec
 *
 * Custom Express routes registered in cds.on('bootstrap') don't go through
 * CAP's middleware chain automatically, so we apply context + auth manually.
 * See: https://cap.cloud.sap/docs/node.js/cds-serve#cds-middlewares
 * See: docs/development/CAP_EXPRESS_AUTH.md
 *
 * Role-based authorization for MCP tools is handled in mcp-manager.ts
 * by checking cds.context.user roles.
 */
cds.on('bootstrap', (app: Application) => {
  // First, and synchronously. CAP emits `bootstrap` inside `cds_server` with a
  // plain EventEmitter emit, so a throw here rejects what `cds serve` awaits and
  // no server ever listens. On `served` the same throw was caught and logged as
  // "will retry on first request", and the service came up answering 500.
  gatekeeperConfig();
  ensureAiCoreCredentials();
  // Configuration shape errors stop the server here, before it listens. The
  // instances are built from it later, in `served`.
  getAgentConfig();
  accessPolicy();
  readOptions();
  // After getAgentConfig(): the default store follows the session RAG backend.
  // Logged here, not in agent-config.ts, which session-config imports.
  const sessions = sessionConfig();
  initializeRunRecordStore(sessions, getAgentConfig().rag);
  initializeDialogueStore(sessions, getAgentConfig().rag);

  const log = cds.log('mcp-proxy/bootstrap');
  log.info('Long-session configuration', { ...sessions });
  // The registry with its record store. A store the configuration names but
  // cannot build stops the server here, like any other configuration error.
  initLongSessions(
    lifecycleHooks(createSessionRecordStore(sessions, getAgentConfig().rag)),
  );

  // The agent MCP route awaits migration, collection restore and profile sync.
  const guardRagReadiness = ragReadinessGuard(isRagMigrationReady);
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (
      (req.method === 'PUT' || req.method === 'DELETE') &&
      /^\/v1\/session\/user-mcp\/?$/i.test(req.path)
    )
      return next();
    const checkToolSearch = () => toolSearchReadinessGuard(req, res, next);
    if (
      req.method === 'POST' &&
      /^\/mcp\/agent\/stream\/http\/?$/i.test(req.path)
    )
      return checkToolSearch();
    return guardRagReadiness(req, res, checkToolSearch);
  });

  // Before CAP's own /health (mounted after `bootstrap`), so this one answers.
  // 200 { status: 'UP' } as CAP's does; with persistent collections, 503 with
  // the restore's state and cause until the restore has succeeded.
  app.get('/health', (_req: Request, res: Response) => {
    const h = withToolSearchHealth(restoreHealth(collectionsRestoreStatus()));
    res.status(h.status).json(h.body);
  });

  log.info('Registering /mcp endpoints');

  // Serve chat UI static files (app/chat/webapp is copied to gen/srv/app/chat/webapp during build)
  const chatPath = require('node:path').join(
    __dirname,
    'app',
    'chat',
    'webapp',
  );
  app.use('/chat/webapp', express.static(chatPath));

  /**
   * Fix Content-Type and Accept headers for Cline compatibility
   */
  app.use(
    '/mcp/stream/http',
    (req: Request, _res: Response, next: NextFunction) => {
      if (req.headers['content-type'] === 'application/x-ndjson') {
        req.headers['content-type'] = 'application/json';
      }
      const accept = req.headers.accept || '';
      if (
        !accept.includes('application/json') ||
        !accept.includes('text/event-stream')
      ) {
        req.headers.accept = 'application/json, text/event-stream';
      }
      next();
    },
  );

  // Reuse CAP's built-in auth middleware for custom Express routes.
  // Custom routes registered via cds.on('bootstrap') don't go through CAP's
  // middleware chain automatically. We apply context + auth middleware manually
  // so that cds.context.user is populated for both mocked (dev) and XSUAA JWT (prod).
  // See: docs/development/CAP_EXPRESS_AUTH.md
  const [context, , auth] = cds.middlewares.before;
  const wrappedAuth = createBasicToBearerMiddleware(auth);

  // CAP's jwt-auth middleware calls next(401) / next(403) (passing the
  // numeric status as the error argument) on missing/invalid/expired JWT.
  // Without an Express error-handling middleware in the chain, the default
  // handler turns that into "500 Internal Server Error" with an HTML body
  // — opaque to MCP/OpenAI clients and easily mistaken for a server bug
  // (the dump-monitor 502 Bad Gateway incident in PR #75 was exactly this).
  // Map the auth error codes to a small JSON body so clients can react
  // (refresh token, surface auth UI, etc.) instead of guessing.
  const authJsonErrorHandler = (
    err: unknown,
    _req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    if (res.headersSent) {
      next(err);
      return;
    }
    let status: number | undefined;
    if (typeof err === 'number' && err >= 400 && err < 600) status = err;
    else if (err && typeof err === 'object' && 'status' in err) {
      const s = (err as { status: unknown }).status;
      if (typeof s === 'number') status = s;
    }
    if (status === 401 || status === 403) {
      res.status(status).json({
        error: status === 401 ? 'Unauthorized' : 'Forbidden',
        message:
          status === 401
            ? 'Authentication failed: token missing, invalid, or expired'
            : 'Access denied',
      });
      return;
    }
    next(err);
  };

  app.use('/mcp', context, wrappedAuth, requireMcpRole, authJsonErrorHandler);

  // Request logger for debugging
  app.use('/mcp/stream', (req: Request, _res: Response, next: NextFunction) => {
    const debugLog = cds.log('mcp-proxy/request-logger');
    debugLog.info('Request received', {
      method: req.method,
      path: req.originalUrl,
      userId: cds.context?.user?.id,
      authorization: req.headers.authorization ? 'present' : 'missing',
    });
    next();
  });

  // StreamableHTTP endpoint: POST only
  app.post('/mcp/stream/http', async (req: Request, res: Response) => {
    try {
      await handleStreamHTTP(req, res);
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      log.error('Handler error', {
        path: req.path,
        error: error.message,
      });
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal Server Error' });
      }
    }
  });

  // MCP health check
  app.get('/mcp/health', (_req: Request, res: Response) => {
    const health = withToolSearchHealth({
      status: 200,
      body: {
        status: 'ok',
        transport: 'StreamableHTTP',
        endpoint: '/mcp/stream/http',
        timestamp: new Date().toISOString(),
      },
    });
    res.status(health.status).json(health.body);
  });

  // Handle GET requests to /mcp/stream/http (should be POST)
  app.get('/mcp/stream/http', (_req: Request, res: Response) => {
    res.status(405).json({
      error: 'Method Not Allowed',
      message: 'StreamableHTTP endpoint requires POST method, not GET',
      supportedMethod: 'POST',
      endpoint: '/mcp/stream/http',
    });
  });

  // Planner/controller surface — exposes `list_destinations` + `execute_step`
  // (the executor agent behind it). Same /mcp auth as above. See srv/agent-mcp.ts.
  app.post('/mcp/agent/stream/http', async (req: Request, res: Response) => {
    const alog = cds.log('mcp-proxy/agent-stream');
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    res.once('close', abort);
    let cleanup: (() => Promise<void>) | null = null;
    try {
      // Read the JSON-RPC body first (same as handleStreamHTTP).
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let body: unknown = null;
      if (chunks.length > 0) {
        const s = Buffer.concat(chunks).toString('utf-8');
        try {
          body = JSON.parse(s);
        } catch {
          body = s || null;
        }
      }

      // Only execute_step reaches SAP; it names its system by argument or
      // by the connection's default X-SAP-Destination header.
      const steps = agentStepCalls(body);
      const named =
        steps.allNamed ||
        !!(req.headers[HEADER_SAP_DESTINATION] as string | undefined)?.trim();
      if (
        await refuseWithoutDestination(req, res, body, steps.runsStep, named)
      ) {
        return;
      }

      await waitForAgentProfiles(disconnected.signal);
      const result = await createAgentMcpServerForRequest(req);
      cleanup = result.cleanup;
      if (disconnected.signal.aborted) return;
      res.on('close', () => {
        cleanup?.().catch((err) =>
          alog.warn('cleanup on close failed', { error: String(err) }),
        );
      });
      await result.transport.handleRequest(req, res, body);
    } catch (err) {
      if (disconnected.signal.aborted) return;
      const error = err instanceof Error ? err : new Error(String(err));
      alog.error('agent-stream handler error', { error: error.message });
      if (!res.headersSent) {
        const limited = err instanceof SessionLimitError;
        res.status(limited ? 429 : 500).json({
          error: limited ? 'SESSION_LIMIT' : 'Internal Server Error',
        });
      }
    } finally {
      res.off('close', abort);
      if (cleanup) {
        try {
          await cleanup();
        } catch (err) {
          alog.warn('cleanup failed', { error: String(err) });
        }
      }
    }
  });

  app.get('/mcp/agent/stream/http', (_req: Request, res: Response) => {
    res.status(405).json({
      error: 'Method Not Allowed',
      message: 'StreamableHTTP endpoint requires POST method, not GET',
      supportedMethod: 'POST',
      endpoint: '/mcp/agent/stream/http',
    });
  });

  // Handle requests to /mcp/stream/sse (not supported)
  app.all('/mcp/stream/sse', (_req: Request, res: Response) => {
    res.status(404).json({
      error: 'SSE endpoint not available',
      message:
        'This server only supports StreamableHTTP transport. Use POST /mcp/stream/http instead.',
      supportedEndpoint: '/mcp/stream/http',
      method: 'POST',
    });
  });

  // -------------------------------------------------------------------
  // OpenAI-compatible endpoints (/v1/*)
  // -------------------------------------------------------------------

  // Reuse CAP auth + role check for /v1 routes (same auth-error JSON handler
  // as /mcp so OpenAI/Anthropic clients get 401 JSON instead of 500 HTML).
  app.use(
    '/v1/usage',
    context,
    wrappedAuth,
    createUsageRouter(),
    authJsonErrorHandler,
  );
  app.use('/v1', context, wrappedAuth, requireMcpRole, authJsonErrorHandler);

  app.get('/v1/ping', (_req: Request, res: Response) => {
    res.status(204).end();
  });

  // Chat session parameters must be parsed before session resolution.
  app.post(
    ['/v1/chat/completions', '/v1/messages'],
    express.json({ limit: RAG_WRITE_MAX_BYTES }),
  );

  // Every /v1 request runs under a session this service issued: a long
  // session named by its key (chat body session, x-clh-session, or cookie), or the
  // per-request session of the plain mode (the cookie). x-session-id is not
  // read.
  app.use(
    '/v1',
    sessionMiddleware({
      userIdOf: () => cds.context?.user?.id ?? 'anonymous',
      isLive: sessionIsLive,
      resolveSession,
      touchSession: (s) => longSessionsIfReady()?.touch(s.userId, s.key),
      takeRevivalNotice,
      keyOptional: (req) =>
        req.path === '/session' || req.path === '/session/close',
    }),
  );

  // CORS preflight for /v1/* routes
  app.options('/v1/{*path}', (_req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, POST, PUT, DELETE, OPTIONS',
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      // No X-Session-Id: no route reads it. x-clh-session carries the key of
      // a long session this service issued.
      'Content-Type, Authorization, Last-Event-ID, X-Rag-Collections, x-clh-session, x-clh-turn-id, x-clh-model-coordinator, x-clh-model-planner, x-clh-model-executor, x-clh-model-checker, x-clh-params-coordinator, x-clh-params-planner, x-clh-params-executor, x-clh-params-checker, x-clh-limits',
    );
    res.writeHead(204);
    res.end();
  });

  const parseUserMcpJson = express.json({ limit: Number.POSITIVE_INFINITY });
  const userMcpJson = (req: Request, res: Response, next: NextFunction) => {
    parseUserMcpJson(req, res, (error) => {
      if (error) invalidUserMcpRequest(res);
      else next();
    });
  };
  app.put('/v1/session/user-mcp', userMcpJson, handlePutUserMcp);
  app.delete('/v1/session/user-mcp', handleDeleteUserMcp);
  app.post(
    '/v1/session/user-mcp/results/:callId',
    userMcpJson,
    handleUserMcpResult,
  );

  // Parse JSON body for /v1/* routes
  app.use('/v1', express.json({ limit: RAG_WRITE_MAX_BYTES }));

  // RAG collection management routes (/v1/rag/*): registered into `ragRouter`
  // once the providers are ready; until then those paths answer 503.
  app.use('/v1', (req: Request, res: Response, next: NextFunction) => {
    if (!isProvidersReady() && req.path.startsWith('/rag')) {
      res.status(503).json({ error: { message: 'RAG not ready yet' } });
      return;
    }
    next();
  });
  app.use('/v1', ragRouter);

  // POST /v1/chat/completions — main chat (streaming + non-streaming)
  // Outside a long session only in plain mode (LLM_AGENT_PLAIN_API).
  app.post(
    '/v1/chat/completions',
    requireLongSession('openai'),
    handleChatCompletions as never,
  );

  // POST /v1/messages — Anthropic Messages API (streaming + non-streaming)
  app.post(
    '/v1/messages',
    requireLongSession('anthropic'),
    handleAnthropicMessages as never,
  );

  // GET /v1/models — model list (no auth required via /v1 middleware above)
  app.get('/v1/models', handleModels as never);

  // GET /v1/usage — token usage
  app.get('/v1/usage', handleUsage as never);

  // POST /v1/destinations/refresh — re-init unreachable destinations
  app.post('/v1/destinations/refresh', (async (
    _req: Request,
    res: Response,
  ) => {
    try {
      const states = await refreshDestinations();
      res.json({ destinations: states });
    } catch (err) {
      res.status(500).json({
        error: { message: (err as Error).message },
      });
    }
  }) as never);

  // GET /v1/destinations/resolve?system=DEV.100 — resolve system code to BTP destination
  app.get('/v1/destinations/resolve', ((req: Request, res: Response) => {
    const system = req.query.system as string;
    if (!system) {
      res.status(400).json({
        error: {
          message: 'system query parameter required (e.g., ?system=DEV.100)',
        },
      });
      return;
    }
    const result = resolveSystemDestination(system);
    if (!result.ok) {
      res.status(404).json({ error: { message: result.error } });
      return;
    }
    res.json({ system, destination: result.destination });
  }) as never);

  // GET /v1/destinations/mappings — list all system-to-destination mappings
  app.get('/v1/destinations/mappings', ((_req: Request, res: Response) => {
    res.json({ mappings: getDestinationMappings() });
  }) as never);

  // GET /v1/token — return the caller's JWT token (for API access from external tools)
  app.get('/v1/token', ((req: Request, res: Response) => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      res.json({ token: auth.slice(7) });
    } else {
      res
        .status(401)
        .json({ error: { message: 'No Bearer token found in request' } });
    }
  }) as never);

  // POST /v1/session — open a long session. DELETE /v1/session and
  // POST /v1/session/close (sendBeacon) — close it, or clear a plain session.
  app.get('/v1/session/events', handleDialogueEvents as never);
  app.post('/v1/session/events/ack', handleDialogueAck as never);
  app.get('/v1/session/models', handleGetSessionModels);
  app.put('/v1/session/models', requireAdminRole, handlePutSessionModels);
  app.post('/v1/session', handleOpenSession as never);
  app.delete('/v1/session', handleCloseSession as never);
  app.post('/v1/session/close', handleCloseSession as never);

  log.info('Custom Express endpoints registered', {
    streamHttp: 'POST /mcp/stream/http',
    chatCompletions: 'POST /v1/chat/completions',
    anthropicMessages: 'POST /v1/messages',
    models: 'GET /v1/models',
    usage: 'GET /v1/usage',
    sessionOpen: 'POST /v1/session',
    sessionClose: 'DELETE /v1/session, POST /v1/session/close',
    ragCollections: '/v1/rag/collections (CRUD + upload + query)',
    destinationProbe:
      'GET /mcp-proxy/ProbeDestination?destination=NAME (CAP function)',
  });
});

// Pre-initialize SmartAgent at server startup (after all CAP services are served).
// This runs MCP connection + tool vectorization so the first user request is fast.
// IMPORTANT: Do NOT await — vectorization takes 60+ seconds and would block the
// server from listening on port 8080, causing CF health check timeout (60s).
// The 503 readiness guard in openai-handler.ts protects against requests before ready.
let waitForAgentProfiles = createAgentProfileWaiter(Promise.resolve());
cds.on('served', () => {
  void ensureModelCatalog();
  installThrottleObserver();
  const log = cds.log('agent-manager/init');
  // Both sweeps start here, whatever initialisation does next. Inside its
  // success path, a failed first init left neither running until restart. Each tick is guarded: a throw inside a timer
  // is an uncaught exception, and CAP would shut the process down on it.
  // Hourly: expired session collections, skipping any session with an
  // operation still running against it — the next pass collects those.
  // The registry exists only once the providers are built; until then there
  // is no session collection to sweep.
  setInterval(
    guardedTask('Session collection sweep', log, () =>
      isProvidersReady()
        ? sweepSessionCollections(getCollectionRegistry())
        : undefined,
    ),
    60 * 60 * 1000,
  ).unref();
  // Every five minutes, beside the history sweep: a session whose turns have
  // expired and which owns no collection stops counting.
  setInterval(
    guardedTask('Empty session forget', log, () => forgetEmptySessions()),
    5 * 60 * 1000,
  ).unref();
  log.info(
    'Starting providers, then pre-initializing SmartAgent (MCP connect + tool vectorization) — non-blocking',
  );
  // Providers first (short: embedder prefetch + instances), then the registry
  // and its routes, then the long agent warm-up. Nothing before this point
  // builds an embedder, a store or a registry.
  //
  // Two failure classes, handled apart. A provider failure is a deployment or
  // configuration mistake (a missing embedder package, a constructor refusing
  // its settings), never an outage: the process exits non-zero so the platform
  // reports it instead of a healthy instance answering 503 forever. An agent
  // warm-up failure can be an outage (AI Core, a destination) and is retried.
  const agentProfilesReady = Promise.resolve()
    .then(
      (): Promise<UsageRuntime | undefined> =>
        initUsage(
          readUsageConfig(process.env, getAgentConfig().rag.backends.session),
          { rag: getAgentConfig().rag },
        ),
    )
    .then((runtime: UsageRuntime | undefined): Promise<Providers> => {
      if (runtime?.enabled('process'))
        startProcessMeter(
          runtime,
          readUsageConfig(process.env, getAgentConfig().rag.backends.session)
            .processIntervalMs,
        );
      if (runtime?.enabled('storage'))
        startStorageMeter(
          runtime,
          readUsageConfig(process.env, getAgentConfig().rag.backends.session)
            .storageIntervalMs,
        );
      return startProviders(getAgentConfig());
    })
    .then(async (p) => {
      initProviders(p);
      const migration = await runStartMigrations(p, (line) => log.info(line));
      if (!migration.ok) throw migration.error;
      if (p.embedding) {
        const embedderFp = fingerprintHash(p.embedding.fingerprint);
        setRagMigrationReady(false);
        for (const provider of persistentMigrationProviders(p).keys()) {
          const result = await assertHubStoresEmbedder(provider, embedderFp);
          if (!result.ok) throw result.error;
        }
        if (p.stores.backendOf('session') === 'qdrant') {
          const opened = await openStandalonePlannerMemory(p.stores);
          if (!opened.ok) throw opened.error;
          if (opened.value) {
            const result = await assertStandaloneStoreEmbedder(
              opened.value,
              p.stores.qdrantCollection(PLANNER_MEMORY_STORE),
              compatibleFingerprintHashes(
                p.embedding.fingerprint,
                p.compatibleEmbeddingResourceGroups,
              ),
            );
            if (!result.ok) throw result.error;
          }
        }
        setRagMigrationReady(true);
      }
      startSessionSweep();
      registerRagRoutes(ragRouter, getCollectionRegistry());
      // Restore and validate configuration before initializing agents.
      await startCollectionRestore();
      const profiles = getAgentConfig().profiles;
      if (profiles)
        await getCollectionRegistry().seedAgentConfiguration(
          profiles.collectionId,
          profiles.plannerRecord,
        );
      log.info('Providers ready');
    });
  waitForAgentProfiles = createAgentProfileWaiter(agentProfilesReady);
  void agentProfilesReady.then(
    () =>
      initSmartAgents().then(
        () => {
          log.info('SmartAgents initialized and ready');
        },
        (err) => {
          log.warn(
            'SmartAgent initialization failed, will retry on first request',
            { error: err instanceof Error ? err.message : String(err) },
          );
        },
      ),
    (err) => {
      log.error('Provider startup failed, exiting', {
        error: err instanceof Error ? err.message : String(err),
      });
      // Not cds.shutdown(): it closes the server without an exit code (the
      // force-exit that follows is process.exit() with 0), and before
      // `cds serve` has listened it is still the library default, which
      // exits 0 too. A failed start must end non-zero.
      process.exit(1);
    },
  );
});

// Only shutdown ends an admitted session. Long sessions close first: their
// ABAP sessions end, their state and records stay for revival. A close waits
// for the session's running request, which the gatekeeper's abort ends.
cds.on('shutdown', async (error?: Error) => {
  // Script runs end at once: every run stopped, every child process killed.
  killScriptRuns();
  if (error) void stopSessionHistoryWrites();
  const runtime = usageRuntime();
  const usageDeadline = Date.now() + USAGE_SHUTDOWN_TIMEOUT_MS;
  if (runtime) beginUsageShutdown();
  const closing = longSessionsIfReady()?.closeAll('shutdown');
  const pipelines = error
    ? shutdownGatekeeper()
    : shutdownGatekeeper({ drain: true });
  const draining = Promise.all([closing, pipelines]).then((): void => {
    // A start already under way when the shutdown began may have launched a
    // run meanwhile: the second kill, once the requests drained, ends it.
    killScriptRuns();
  });
  if (!error) {
    await draining;
    await drainSessionHistoryWrites();
  }
  if (!runtime) return;
  await completeUsageShutdown(
    usageDeadline,
    draining,
    closeUsageSessions,
    async (remainingMs: number): Promise<void> => {
      const runtime = usageRuntime();
      if (runtime) stopStorageMeter(runtime);
      if (runtime) stopProcessMeter(runtime);
      await runtime?.close(remainingMs);
    },
  );
});
