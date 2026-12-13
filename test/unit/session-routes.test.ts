/**
 * The session routes and the plain-mode switches, through `srv/server.ts`'s
 * own `bootstrap` on a real Express app: what a client sees on the wire.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const handlers: Record<string, (...args: unknown[]) => unknown> = {};
const user = { id: 'alice', toolRole: true };
const mockAgentCollections = new Map<string, CollectionMeta>();
mockAgentCollections.set('agents', {
  id: 'agents',
  logicalId: 'agents',
  displayName: 'Agents',
  description: '',
  scope: 'global',
  collectionKind: 'agents',
  createdAt: '',
  documentCount: 0,
  sourceCount: 0,
});
const pass = (_req: unknown, _res: unknown, next: () => void) => next();

jest.mock(
  '@sap/cds',
  () => {
    const log = () => ({ info() {}, warn() {}, error() {}, debug() {} });
    return {
      __esModule: true,
      default: {
        on: (event: string, fn: (...args: unknown[]) => unknown) => {
          handlers[event] = fn;
        },
        log,
        middlewares: { before: [pass, pass, pass] },
        get context() {
          return {
            user: {
              id: user.id,
              is: (role: string) =>
                user.toolRole && role !== 'system-user' && role !== 'anonymous',
            },
          };
        },
      },
      log,
    };
  },
  { virtual: true },
);
jest.mock('../../srv/lib/btp-destinations', () => ({
  ...jest.requireActual<typeof import('../../srv/lib/btp-destinations')>(
    '../../srv/lib/btp-destinations',
  ),
  getAvailableDestinations: async () => [],
}));
jest.mock('../../srv/env-setup', () => ({}));
jest.mock('../../srv/agent-config', () => ({
  ...jest.requireActual('../../srv/agent-config'),
  ensureAiCoreCredentials: () => {},
  getAgentConfig: () => ({
    agent: { chatCoordinator: 'adaptive' },
    rag: { backends: { session: 'vector' } },
    mcp: { destination: '' },
  }),
}));
jest.mock('../../srv/agent-manager', () => ({
  isProvidersReady: () => false,
  getCollectionRegistry: () => ({
    getCollection: async (id: string) => mockAgentCollections.get(id) ?? null,
    readAgentCollection: async (id: string) => {
      const meta = mockAgentCollections.get(id);
      return meta ? { meta, documents: [] } : null;
    },
  }),
  setSessionDestination: () => {},
  forgetSessionDestination: () => {},
  getSharedHistoryRag: () => undefined,
  collectionsRestoreStatus: () => ({ state: 'off' }),
}));
jest.mock('../../srv/agent-mcp', () => ({}));
jest.mock('../../srv/rag-handler', () => ({ registerRagRoutes: () => {} }));
/** The chat handlers themselves are not under test: they say they were reached. */
jest.mock('../../srv/openai-handler', () => ({
  handleChatCompletions: (
    req: { longSession?: { key: string } },
    res: { json(b: unknown): void },
  ) => res.json({ reached: 'chat', session: req.longSession?.key ?? null }),
  handleModels: () => {},
  handleUsage: () => {},
}));
jest.mock('../../srv/anthropic-handler', () => ({
  handleAnthropicMessages: (
    req: { longSession?: { key: string } },
    res: { json(b: unknown): void },
  ) => res.json({ reached: 'messages', session: req.longSession?.key ?? null }),
}));

import {
  type IRag,
  RagError,
  TextOnlyEmbedding,
} from '@mcp-abap-adt/llm-agent';
import express from 'express';
import { z } from 'zod';
import { parseExternalMcp } from '../../srv/lib/external-mcp';
import * as gatekeeper from '../../srv/lib/gatekeeper';
import { longSessions } from '../../srv/lib/long-session';
import { clearSessionConfig } from '../../srv/lib/session-config';
import {
  assertToolSearchHealthy,
  queryToolCorpus,
  toolSearchFailure,
} from '../../srv/lib/tool-search-health';
import type { UserMcpCall } from '../../srv/lib/user-mcp-bridge';
import {
  userMcpClient,
  withUserMcpToolsRag,
} from '../../srv/lib/user-mcp-tools';
import type { CollectionMeta } from '../../srv/rag-collections';
import { runWithSessionId } from '../../srv/request-session';
import { SESSION_COOKIE, SESSION_HEADER } from '../../srv/session-id';

require('../../srv/server');

let server: Server;
let base: string;

beforeAll(async () => {
  process.env.LLM_AGENT_MAX_SESSIONS_PER_USER = '2';
  clearSessionConfig();
  const app = express();
  handlers.bootstrap(app);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  delete process.env.LLM_AGENT_MAX_SESSIONS_PER_USER;
  clearSessionConfig();
  await new Promise<void>((r) => server.close(() => r()));
});

afterEach(async () => {
  delete process.env.LLM_AGENT_PLAIN_API;
  clearSessionConfig();
  user.id = 'alice';
  user.toolRole = true;
  await longSessions().closeAll('explicit');
});

async function openOne(body: unknown = {}) {
  const res = await fetch(`${base}/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { res, body: await res.json() };
}

async function openMcpSession() {
  const { body } = await openOne();
  const key = z.object({ session: z.string() }).parse(body).session;
  const session = longSessions().get(user.id, key);
  if (!session) throw new Error('Session missing');
  return session;
}

const bridgeRegistration = {
  name: 'work',
  transport: 'browser',
  tools: [
    {
      name: 'read',
      description: 'Read',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
    },
  ],
};
const writeRegistration = {
  ...bridgeRegistration,
  writes: true,
  tools: [
    {
      name: 'write',
      description: 'Write',
      inputSchema: { type: 'object' },
    },
  ],
};

function bridgeRequest(
  key: string | undefined,
  method: 'PUT' | 'POST' | 'DELETE',
  path = '',
  payload?: object,
) {
  return fetch(`${base}/v1/session/user-mcp${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(key ? { [SESSION_HEADER]: key } : {}),
    },
    body: payload && JSON.stringify(payload),
  });
}

test('user MCP registration validates the whole catalogue, replaces a server and deletes one or all', async () => {
  const session = await openMcpSession();
  const payload = { servers: [bridgeRegistration] };
  expect((await bridgeRequest(undefined, 'PUT', '', payload)).status).toBe(400);
  expect((await bridgeRequest(session.key, 'PUT', '', payload)).status).toBe(
    204,
  );
  const planner = await bridgeRequest(session.key, 'PUT', '', {
    servers: [{ ...bridgeRegistration, roles: ['planner'] }],
  });
  expect(planner.status).toBe(400);
  expect(await planner.json()).toEqual({
    error: {
      code: 'INVALID_USER_MCP_REQUEST',
      message: 'User MCP roles must be analyst, executor, or checker',
    },
  });
  for (const server of [
    { ...bridgeRegistration, name: 'DOCS' },
    { ...bridgeRegistration, name: 'broken__alias' },
    { ...bridgeRegistration, transport: 'stdio' },
    { ...bridgeRegistration, roles: ['admin'] },
    { ...bridgeRegistration, writes: 'true' },
    {
      ...bridgeRegistration,
      tools: [...bridgeRegistration.tools, ...bridgeRegistration.tools],
    },
    {
      ...bridgeRegistration,
      tools: [{ ...bridgeRegistration.tools[0], name: 'user__collision' }],
    },
    {
      ...bridgeRegistration,
      tools: [
        { ...bridgeRegistration.tools[0], inputSchema: { type: 'array' } },
      ],
    },
  ]) {
    expect(
      (await bridgeRequest(session.key, 'PUT', '', { servers: [server] }))
        .status,
    ).toBe(400);
  }
  expect(session.userMcp?.catalogue().map((tool) => tool.name)).toEqual([
    'user__work__read',
  ]);
  expect(
    (
      await bridgeRequest(session.key, 'PUT', '', {
        servers: [
          {
            ...bridgeRegistration,
            tools: [{ ...bridgeRegistration.tools[0], name: 'list' }],
          },
          { ...bridgeRegistration, name: 'second', transport: 'companion' },
        ],
      })
    ).status,
  ).toBe(204);
  expect(session.userMcp?.catalogue().map((tool) => tool.name)).toEqual([
    'user__work__list',
    'user__second__read',
  ]);
  expect(
    (await bridgeRequest(session.key, 'DELETE', '?server=work')).status,
  ).toBe(204);
  expect(session.userMcp?.catalogue().map((tool) => tool.name)).toEqual([
    'user__second__read',
  ]);
  expect((await bridgeRequest(session.key, 'DELETE')).status).toBe(204);
  expect(session.userMcp?.catalogue()).toEqual([]);
});

test('user MCP rejects missing or invalid executor IDs on subscriptions and invalid IDs on registration', async () => {
  const session = await openMcpSession();
  for (const query of [
    '',
    '&executorId=',
    '&executorId=a%20b',
    '&executorId=a%0A',
    '&executorId=a&executorId=b',
  ]) {
    const response = await fetch(
      `${base}/v1/session/events?userMcp=browser&server=work${query}`,
      { headers: { [SESSION_HEADER]: session.key } },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_USER_MCP_REQUEST' },
    });
  }
  for (const executorId of [123, '', 'a b', ['a']]) {
    const response = await bridgeRequest(session.key, 'PUT', '', {
      executorId,
      servers: [bridgeRegistration],
    });
    expect(response.status).toBe(400);
  }
  expect(session.userMcp).toBeUndefined();
});

test('deleting an invalid ranked user MCP catalogue restores search in its session', async () => {
  const session = await openMcpSession();
  const payload = { servers: [bridgeRegistration] };
  expect((await bridgeRequest(session.key, 'PUT', '', payload)).status).toBe(
    204,
  );
  const tools: IRag = {
    query: async () => ({ ok: true, value: [] }),
    getById: async () => ({ ok: true, value: null }),
    healthCheck: async () => ({ ok: true, value: undefined }),
  };
  const rag = withUserMcpToolsRag(
    tools,
    'executor',
    parseExternalMcp({ LLM_AGENT_MCP_SELECTION: 'user__work=rag' }),
    () => ({
      embedQuery: async () => ({ vector: [1, 0] }),
      embedDocument: async () => ({ vector: [] }),
    }),
  );
  const search = () =>
    runWithSessionId(
      session.key,
      () => rag.query(new TextOnlyEmbedding('read'), 1),
      [],
      session.userId,
      { admin: false, channel: 'openai', userMcpSession: session },
    );
  await expect(search()).resolves.toMatchObject({
    ok: false,
    error: { code: 'USER_MCP_CATALOGUE_INVALID' },
  });
  expect((await fetch(`${base}/health`)).status).toBe(200);
  expect(
    (await bridgeRequest(session.key, 'DELETE', '?server=work')).status,
  ).toBe(204);
  await expect(search()).resolves.toEqual({ ok: true, value: [] });
});

const callEvent = z.object({
  callId: z.uuid(),
  server: z.string(),
  tool: z.string(),
  arguments: z.record(z.string(), z.json()),
  replay: z.literal(true).optional(),
});

async function connectExecutor(
  key: string,
  executorId = 'browser-a',
  cursor?: string,
) {
  const query = new URLSearchParams({
    userMcp: 'browser',
    server: 'work',
    executorId,
  });
  const response = await fetch(`${base}/v1/session/events?${query}`, {
    headers: {
      [SESSION_HEADER]: key,
      ...(cursor ? { 'Last-Event-ID': cursor } : {}),
    },
  });
  expect(response.status).toBe(200);
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing SSE body');
  const decoder = new TextDecoder();
  let pending = '';
  return {
    async nextCall() {
      for (;;) {
        const end = pending.indexOf('\n\n');
        if (end !== -1) {
          const event = pending.slice(0, end);
          pending = pending.slice(end + 2);
          const data = event
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (event.startsWith('event: user_mcp_call\n') && data)
            return callEvent.parse(JSON.parse(data.slice(6)));
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error('SSE closed before the call arrived');
        pending += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

test('user MCP delivers and resumes calls over SSE, isolates results and releases an active turn on close', async () => {
  const session = await openMcpSession();
  const other = await openMcpSession();
  expect(
    (
      await bridgeRequest(session.key, 'PUT', '', {
        servers: [bridgeRegistration],
      })
    ).status,
  ).toBe(204);
  const client = userMcpClient('executor');
  const call = (signal?: AbortSignal) =>
    runWithSessionId(
      session.key,
      () =>
        client.callTool('user__work__read', { lookup: 'sample' }, { signal }),
      [],
      session.userId,
      { admin: false, channel: 'openai', userMcpSession: session },
    );
  await expect(call()).resolves.toMatchObject({
    ok: false,
    error: { code: 'USER_MCP_UNAVAILABLE' },
  });
  const first = await connectExecutor(session.key);
  try {
    const result = call();
    const event = await first.nextCall();
    expect(event).toEqual({
      callId: event.callId,
      server: 'work',
      tool: 'read',
      arguments: { lookup: 'sample' },
    });
    await first.cancel();
    const again = await connectExecutor(
      session.key,
      'browser-b',
      'last-dialogue-message',
    );
    try {
      expect(await again.nextCall()).toEqual({ ...event, replay: true });
      const path = `/results/${event.callId}`;
      const reply = {
        result: { content: [{ type: 'text', text: 'sample result' }] },
      };
      expect((await bridgeRequest(other.key, 'POST', path, reply)).status).toBe(
        404,
      );
      user.id = 'bob';
      expect(
        (await bridgeRequest(session.key, 'POST', path, reply)).status,
      ).toBe(404);
      user.id = 'alice';
      user.toolRole = true;
      expect(
        (
          await bridgeRequest(session.key, 'POST', path, {
            ...reply,
            error: 'both fields',
          })
        ).status,
      ).toBe(400);
      expect(
        (await bridgeRequest(session.key, 'POST', path, reply)).status,
      ).toBe(204);
      await expect(result).resolves.toMatchObject({
        ok: true,
        value: reply.result,
      });
      expect(
        (await bridgeRequest(session.key, 'POST', path, reply)).status,
      ).toBe(404);

      const failed = call();
      const failure = await again.nextCall();
      const error = { message: 'Executor reported a tool error', code: -32603 };
      expect(
        (
          await bridgeRequest(
            session.key,
            'POST',
            `/results/${failure.callId}`,
            { error },
          )
        ).status,
      ).toBe(204);
      await expect(failed).resolves.toMatchObject({
        ok: true,
        value: { isError: true, content: error },
      });

      const stop = new AbortController();
      const aborted = call(stop.signal);
      const cancelled = await again.nextCall();
      stop.abort();
      await expect(aborted).resolves.toMatchObject({
        ok: false,
        error: { code: 'USER_MCP_ABORTED' },
      });
      expect(
        (
          await bridgeRequest(
            session.key,
            'POST',
            `/results/${cancelled.callId}`,
            reply,
          )
        ).status,
      ).toBe(404);

      const closing = longSessions().run(session, () => call());
      await again.nextCall();
      const closed = await fetch(`${base}/v1/session`, {
        method: 'DELETE',
        headers: { [SESSION_HEADER]: session.key },
      });
      expect(closed.status).toBe(204);
      await expect(closing).resolves.toMatchObject({
        ok: false,
        error: { code: 'SESSION_CLOSED' },
      });
      expect(session.userMcp?.catalogue()).toEqual([]);
    } finally {
      await again.cancel();
    }
  } finally {
    await first.cancel();
  }
});

test('a replayed user MCP write can settle as outcome unknown and is not replayed again', async () => {
  const session = await openMcpSession();
  expect(
    (
      await bridgeRequest(session.key, 'PUT', '', {
        servers: [writeRegistration],
      })
    ).status,
  ).toBe(204);
  const call = (id: string) =>
    runWithSessionId(
      session.key,
      () => userMcpClient('executor').callTool('user__work__write', { id }),
      [],
      session.userId,
      { admin: false, channel: 'openai', userMcpSession: session },
    );
  const first = await connectExecutor(session.key);
  try {
    const original = call('first');
    const event = await first.nextCall();
    expect(event.replay).toBeUndefined();
    await first.cancel();
    const second = await connectExecutor(session.key);
    try {
      expect(await second.nextCall()).toEqual({ ...event, replay: true });
      const path = `/results/${event.callId}`;
      expect(
        (
          await bridgeRequest(session.key, 'POST', path, {
            outcome: 'unknown',
            error: 'extra field',
          })
        ).status,
      ).toBe(400);
      expect(
        (await bridgeRequest(session.key, 'POST', path, { outcome: 'unknown' }))
          .status,
      ).toBe(204);
      await expect(original).resolves.toMatchObject({
        ok: false,
        error: {
          code: 'USER_MCP_OUTCOME_UNKNOWN',
          message:
            'USER_MCP_OUTCOME_UNKNOWN: The write may or may not have been applied',
        },
      });
      expect(
        (await bridgeRequest(session.key, 'POST', path, { outcome: 'unknown' }))
          .status,
      ).toBe(404);
    } finally {
      await second.cancel();
    }
    const third = await connectExecutor(session.key);
    try {
      const next = call('second');
      const sent = await third.nextCall();
      expect(sent).toEqual({
        callId: sent.callId,
        server: 'work',
        tool: 'write',
        arguments: { id: 'second' },
      });
      const result = { content: 'stored' };
      expect(
        (
          await bridgeRequest(session.key, 'POST', `/results/${sent.callId}`, {
            result,
          })
        ).status,
      ).toBe(204);
      await expect(next).resolves.toMatchObject({ ok: true, value: result });
    } finally {
      await third.cancel();
    }
  } finally {
    await first.cancel();
  }
});

test.each(['subscription', 'registration'])(
  'a different executor taking over via %s never receives a delivered write',
  async (takeover) => {
    const session = await openMcpSession();
    const register = (executorId: string) =>
      bridgeRequest(session.key, 'PUT', '', {
        executorId,
        servers: [writeRegistration],
      });
    expect((await register('browser-a')).status).toBe(204);
    const bridge = session.userMcp;
    const [tool] = bridge?.catalogue() ?? [];
    if (!bridge || !tool) throw new Error('Write registration missing');

    const first = await connectExecutor(session.key, 'browser-a');
    try {
      const pending = bridge.call(tool, { id: 'original' });
      const sent = await first.nextCall();
      const reply = { result: { content: 'applied' } };
      const rejectLateResult = async () => {
        const late = await bridgeRequest(
          session.key,
          'POST',
          `/results/${sent.callId}`,
          reply,
        );
        expect(late.status).toBe(404);
        expect(await late.json()).toMatchObject({
          error: { code: 'USER_MCP_CALL_NOT_FOUND' },
        });
        await expect(pending).resolves.toMatchObject({
          ok: false,
          error: { code: 'USER_MCP_OUTCOME_UNKNOWN' },
        });
      };
      if (takeover === 'registration') {
        expect((await register('browser-b')).status).toBe(204);
        await rejectLateResult();
      }
      const second = await connectExecutor(session.key, 'browser-b');
      try {
        await rejectLateResult();
        const [currentTool] = bridge.catalogue();
        const next = bridge.call(currentTool, { id: 'next' });
        const received = await second.nextCall();
        expect(received.callId).not.toBe(sent.callId);
        expect(received.arguments).toEqual({ id: 'next' });
        expect(received.replay).toBeUndefined();
        expect(
          (
            await bridgeRequest(
              session.key,
              'POST',
              `/results/${received.callId}`,
              reply,
            )
          ).status,
        ).toBe(204);
        await expect(next).resolves.toMatchObject({
          ok: true,
          value: reply.result,
        });
      } finally {
        await second.cancel();
      }
    } finally {
      await first.cancel();
    }
  },
);

test.each(['unregister', 'remove tool', 'revoke writes'] as const)(
  'a pending write settles and rejects late results after %s',
  async (change) => {
    const session = await openMcpSession();
    const registration = {
      ...bridgeRegistration,
      writes: true,
      tools: [
        ...bridgeRegistration.tools,
        {
          name: 'write',
          description: 'Write',
          inputSchema: { type: 'object' },
        },
      ],
    };
    const register = (server = registration) =>
      bridgeRequest(session.key, 'PUT', '', { servers: [server] });
    expect((await register()).status).toBe(204);
    const bridge = session.userMcp;
    if (!bridge) throw new Error('Bridge missing');
    const events: UserMcpCall[] = [];
    const detach = bridge.subscribe('browser', ['work'], {
      executorId: 'browser-a',
      send: (event) => {
        events.push(event);
        return true;
      },
      close: () => {},
    });
    const pending = runWithSessionId(
      session.key,
      () =>
        userMcpClient('executor').callTool('user__work__write', { id: '1' }),
      [],
      session.userId,
      { admin: false, channel: 'openai', userMcpSession: session },
    );
    expect(events).toHaveLength(1);
    detach();
    const response =
      change === 'unregister'
        ? await bridgeRequest(session.key, 'DELETE', '?server=work')
        : await register({
            ...registration,
            writes: change !== 'revoke writes',
            tools:
              change === 'remove tool'
                ? bridgeRegistration.tools
                : registration.tools,
          });
    expect(response.status).toBe(204);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'USER_MCP_OUTCOME_UNKNOWN',
        message: expect.stringContaining(
          'The write may or may not have been applied',
        ),
      },
    });
    const send = jest.fn(() => true);
    const reconnected = bridge.subscribe('browser', ['work'], {
      executorId: 'browser-a',
      send,
      close: () => {},
    });
    expect(send).not.toHaveBeenCalled();
    reconnected();
    expect((await register()).status).toBe(204);
    bridge.subscribe('browser', ['work'], {
      executorId: 'browser-a',
      send,
      close: () => {},
    });
    expect(send).not.toHaveBeenCalled();
    const late = await bridgeRequest(
      session.key,
      'POST',
      `/results/${events[0].callId}`,
      {
        result: { content: 'stored' },
      },
    );
    expect(late.status).toBe(404);
    expect(await late.json()).toMatchObject({
      error: { code: 'USER_MCP_CALL_NOT_FOUND' },
    });
  },
);

function chat(headers: Record<string, string> = {}, path = 'chat/completions') {
  return fetch(`${base}/v1/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
}

test('bootstrap allows catalogue recovery while other routes wait for tool search readiness', async () => {
  process.env.LLM_AGENT_PLAIN_API = 'true';
  const session = await openMcpSession();
  let failed = true;
  const failure = {
    ok: false as const,
    error: new RagError('private backend response'),
  };
  const probe = jest.fn(async () =>
    failed ? failure : { ok: true as const, value: [] },
  );
  await queryToolCorpus(
    {},
    'reader tool corpus (qdrant)',
    async () => failure,
    probe,
  );
  try {
    for (const route of [
      '/health',
      '/HEALTH/',
      '/mcp/health',
      '/MCP/HEALTH/',
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const response = await fetch(base + route, { method });
        expect(response.status).toBe(503);
        if (method === 'GET')
          expect(await response.json()).toMatchObject({ status: 'DOWN' });
      }
    }
    expect(probe).not.toHaveBeenCalled();
    const payload = { servers: [bridgeRegistration] };
    expect((await bridgeRequest(session.key, 'PUT', '', payload)).status).toBe(
      204,
    );
    expect(session.userMcp?.catalogue()).toHaveLength(1);
    expect(
      (
        await fetch(`${base}/V1/SESSION/USER-MCP/?server=work`, {
          method: 'DELETE',
          headers: { [SESSION_HEADER]: session.key },
        })
      ).status,
    ).toBe(204);
    expect(session.userMcp?.catalogue()).toEqual([]);
    expect((await bridgeRequest(session.key, 'PUT', '', payload)).status).toBe(
      204,
    );
    expect((await bridgeRequest(undefined, 'DELETE')).status).toBe(400);
    expect(probe).not.toHaveBeenCalled();
    const routes = [
      '/v1/chat/completions',
      '/v1/messages',
      '/v1/rag/collections',
      '/v1/session',
      '/v1/session/models',
      '/v1/session/events',
      '/v1/session/user-mcp',
      '/v1/session/user-mcp/results/c1143887-95b4-4086-9325-2a7587935412',
      '/v1/models',
      '/v1/usage',
      '/v1/token',
      '/v1/ping',
      '/v1/destinations/resolve',
      '/v1/destinations/mappings',
      '/mcp/agent/stream/http',
      '/V1/SESSION/',
      '/MCP/AGENT/STREAM/HTTP',
      '/health/extra',
      '/chat/webapp/api/sessions',
      '/odata/v4/api',
      '/missing',
    ];
    for (const route of routes) {
      for (const method of [
        'GET',
        'HEAD',
        'POST',
        'PUT',
        'DELETE',
        'OPTIONS',
      ]) {
        if (
          route === '/v1/session/user-mcp' &&
          (method === 'PUT' || method === 'DELETE')
        )
          continue;
        const response = await fetch(base + route, { method });
        expect(response.status).toBe(503);
        if (method !== 'HEAD')
          expect(await response.json()).toMatchObject({
            error: { code: 'tool_search_unavailable' },
          });
      }
    }
    // The guard runs before body parsers and route-specific validation.
    const malformed = await fetch(`${base}/v1/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(malformed.status).toBe(503);
    expect(longSessions().size()).toBe(1);
    failed = false;
    probe.mockClear();
    expect((await fetch(`${base}/health`)).status).toBe(503);
    expect(probe).not.toHaveBeenCalled();
    expect((await fetch(`${base}/v1/ping`)).status).toBe(204);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(toolSearchFailure()).toBeUndefined();
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/mcp/health`)).status).toBe(200);
    expect((await openOne()).res.status).toBe(201);
  } finally {
    failed = false;
    await assertToolSearchHealthy();
  }
});

describe('POST /v1/session', () => {
  it('POST /v1/session → 201 with ls- key without a long-session cookie', async () => {
    const { res, body } = await openOne({ destination: 'DEV' });
    expect(res.status).toBe(201);
    expect(body).toEqual({
      session: expect.stringMatching(/^ls-/),
      ttlSeconds: 3600,
      destination: 'DEV',
      agentsCollectionId: 'agents',
    });
    expect(res.headers.get('set-cookie')).not.toContain(body.session);
    expect(longSessions().get('alice', body.session)?.destination).toBe('DEV');
  });

  it('without a destination: null', async () => {
    const { res, body } = await openOne();
    expect(res.status).toBe(201);
    expect(body.destination).toBeNull();
  });

  it('a destination that is not a string → 400', async () => {
    const { res } = await openOne({ destination: 42 });
    expect(res.status).toBe(400);
  });

  it('SESSION_LIMIT → 429', async () => {
    await openOne();
    await openOne();
    const { res, body } = await openOne();
    expect(res.status).toBe(429);
    expect(body).toMatchObject({ error: { code: 'SESSION_LIMIT' } });
  });

  it('a stale key in the cookie does not stop a new open', async () => {
    const res = await fetch(`${base}/v1/session`, {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE}=ls-gone` },
    });
    expect(res.status).toBe(201);
  });
});

describe('closing', () => {
  it('responds while cleanup is pending and immediately refuses new turns', async () => {
    const { body } = await openOne();
    const registry = longSessions();
    const original = registry.close.bind(registry);
    let settle!: () => void;
    const gate = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const close = jest
      .spyOn(registry, 'close')
      .mockImplementation(async (...args) => {
        await original(...args);
        await gate;
      });
    try {
      const response = await Promise.race([
        fetch(`${base}/v1/session`, {
          method: 'DELETE',
          headers: { [SESSION_HEADER]: body.session },
        }),
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error('HTTP close waited for cleanup')),
            500,
          ),
        ),
      ]);
      expect(response.status).toBe(204);
      expect(close).toHaveBeenCalled();
      expect((await chat({ [SESSION_HEADER]: body.session })).status).toBe(404);
    } finally {
      settle();
      await new Promise((resolve) => setImmediate(resolve));
      close.mockRestore();
    }
  });
  it('event channel requires an owned long session after the middleware chain', async () => {
    expect((await fetch(`${base}/v1/session/events`)).status).toBe(404);
    const { body } = await openOne();
    user.id = 'bob';
    expect(
      (
        await fetch(`${base}/v1/session/events`, {
          headers: { [SESSION_HEADER]: body.session },
        })
      ).status,
    ).toBe(404);
    user.id = 'alice';
    user.toolRole = true;
    // The test config uses the default coordinator, so an owned key reaches 409.
    expect(
      (
        await fetch(`${base}/v1/session/events`, {
          headers: { [SESSION_HEADER]: body.session },
        })
      ).status,
    ).toBe(409);
  });
  it('DELETE /v1/session with the header closes the long session → 204', async () => {
    const { body } = await openOne();
    const res = await fetch(`${base}/v1/session`, {
      method: 'DELETE',
      headers: { [SESSION_HEADER]: body.session },
    });
    expect(res.status).toBe(204);
    expect(longSessions().has('alice', body.session)).toBe(false);
    // Closed means gone: the key is refused from now on.
    expect((await chat({ [SESSION_HEADER]: body.session })).status).toBe(404);
  });

  it('POST /v1/session/close with the cookie (sendBeacon) → 204, cookie expired', async () => {
    const { body } = await openOne();
    const res = await fetch(`${base}/v1/session/close`, {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE}=${body.session}` },
    });
    expect(res.status).toBe(204);
    expect(longSessions().has('alice', body.session)).toBe(true);
  });

  it('closing a key that is already gone → 204', async () => {
    const res = await fetch(`${base}/v1/session`, {
      method: 'DELETE',
      headers: { [SESSION_HEADER]: 'ls-gone' },
    });
    expect(res.status).toBe(204);
  });

  it('without a long session: the clear-chat of today → 204', async () => {
    const res = await fetch(`${base}/v1/session`, {
      method: 'DELETE',
      headers: { cookie: `${SESSION_COOKIE}=s-plain` },
    });
    expect(res.status).toBe(204);
  });
});

describe('plain mode', () => {
  it('chat without key in default mode → 400 SESSION_REQUIRED', async () => {
    const res = await chat();
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'SESSION_REQUIRED' },
    });
  });

  it('/v1/messages without key in default mode → 400 SESSION_REQUIRED', async () => {
    const res = await chat({}, 'messages');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      type: 'error',
      error: { code: 'SESSION_REQUIRED' },
    });
  });

  it('chat with the key of an open session reaches the handler in it', async () => {
    const { body } = await openOne();
    const res = await chat({ [SESSION_HEADER]: body.session });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      reached: 'chat',
      session: body.session,
    });
  });

  it("plain mode on → today's behaviour", async () => {
    process.env.LLM_AGENT_PLAIN_API = 'true';
    clearSessionConfig();
    const res = await chat();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reached: 'chat', session: null });
    const m = await chat({}, 'messages');
    expect(await m.json()).toEqual({ reached: 'messages', session: null });
  });

  it('R16 header wins over a different cookie on the wire', async () => {
    const { body } = await openOne();
    const res = await chat({
      [SESSION_HEADER]: body.session,
      cookie: `${SESSION_COOKIE}=ls-other`,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      reached: 'chat',
      session: body.session,
    });
  });

  it("another user's key → 404 SESSION_NOT_FOUND", async () => {
    const { body } = await openOne();
    user.id = 'mallory';
    const res = await chat({ [SESSION_HEADER]: body.session });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: { code: 'SESSION_NOT_FOUND' },
    });
  });

  it('rejects callers without a tool role before creating the agent MCP server', async () => {
    user.toolRole = false;
    const res = await fetch(`${base}/mcp/agent/stream/http`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'Forbidden' });
  });

  it('refuses an SAP-backed call with only an SAP URL header', async () => {
    const res = await fetch(`${base}/mcp/agent/stream/http`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sap-url': 'https://sap.example.invalid',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'execute_step', arguments: { task: 'Read a class' } },
      }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32001, data: { reason: 'no_destinations' } },
    });
  });

  it.each(['GET', 'POST'])(
    'the removed MCP route returns 404 on %s',
    async (method) => {
      const res = await fetch(`${base}/mcp/stream/http`, { method });
      expect(res.status).toBe(404);
    },
  );

  it('the CORS preflight lets the session header through', async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'OPTIONS',
    });
    expect(res.headers.get('access-control-allow-headers')).toContain(
      SESSION_HEADER,
    );
  });
});

describe('retention and an open long session', () => {
  it('its first request is admitted as presented, though it holds nothing yet', async () => {
    const { body } = await openOne();
    expect(gatekeeper.sessionIsLive('alice', body.session)).toBe(true);
    const a = await gatekeeper.admitPipeline('alice', body.session, undefined, {
      presented: true,
    });
    if (!('admitted' in a))
      throw new Error(`not admitted: ${JSON.stringify(a)}`);
    a.admitted.release();
    // Its collections are the session's to delete, not the hourly sweep's.
    expect(gatekeeper.maySweepSession('alice', body.session)).toBe(false);
  });
});

test('REST selection is owner-only even for admin, rejects invalid choices, and omission preserves', async () => {
  const meta: CollectionMeta = {
    id: 'own',
    logicalId: 'own',
    displayName: '',
    description: '',
    scope: 'user',
    owner: 'alice',
    collectionKind: 'agents',
    createdAt: '',
    documentCount: 0,
    sourceCount: 0,
  };
  mockAgentCollections.set('own', meta);
  mockAgentCollections.set('foreign', { ...meta, id: 'foreign', owner: 'bob' });
  mockAgentCollections.set('knowledge', {
    ...meta,
    id: 'knowledge',
    collectionKind: 'knowledge',
  });
  mockAgentCollections.set('agents', {
    ...meta,
    id: 'agents',
    logicalId: 'agents',
    scope: 'global',
    owner: undefined,
  });
  const wire = z.object({
    session: z.string(),
    agentsCollectionId: z.string(),
  });
  const opened = await fetch(`${base}/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentsCollectionId: 'own' }),
  });
  expect(opened.status).toBe(201);
  const session = wire.parse(await opened.json());
  expect(session.agentsCollectionId).toBe('own');
  const update = (body: object) =>
    fetch(`${base}/v1/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-clh-session': session.session,
      },
      body: JSON.stringify(body),
    });
  for (const agentsCollectionId of [
    'foreign',
    'missing',
    'knowledge',
    '',
    42,
  ]) {
    expect((await update({ agentsCollectionId })).status).toBe(400);
    expect(
      longSessions().get('alice', session.session)?.agentsCollectionId,
    ).toBe('own');
  }
  expect(wire.parse(await (await update({})).json()).agentsCollectionId).toBe(
    'own',
  );
  expect(
    wire.parse(await (await update({ agentsCollectionId: 'agents' })).json())
      .agentsCollectionId,
  ).toBe('agents');
  mockAgentCollections.delete('own');
  expect((await update({ agentsCollectionId: 'own' })).status).toBe(400);
  expect(longSessions().get('alice', session.session)?.agentsCollectionId).toBe(
    'agents',
  );
});

test.each(['chat/completions', 'messages'])(
  'REST %s ignores agents selection in execution inputs',
  async (path) => {
    const { body } = await openOne();
    const response = await fetch(`${base}/v1/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [SESSION_HEADER]: body.session,
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'Hello' }],
        agentsCollectionId: 'missing',
      }),
    });
    expect(response.status).toBe(200);
    expect(longSessions().get('alice', body.session)?.agentsCollectionId).toBe(
      'agents',
    );
  },
);

describe('shared cookie jar isolation', () => {
  it.each([undefined, '', '   '])(
    'opens a separate session with header %p',
    async (header) => {
      const a = await openOne();
      const cookie = `${SESSION_COOKIE}=${a.body.session}`;
      const headers: Record<string, string> = { cookie };
      if (header !== undefined) headers[SESSION_HEADER] = header;
      const b = await fetch(`${base}/v1/session`, { method: 'POST', headers });
      const opened = z.object({ session: z.string() }).parse(await b.json());
      expect(b.status).toBe(201);
      expect(opened.session).not.toBe(a.body.session);
      expect((await chat(headers)).status).toBe(400);
      expect(
        (await fetch(`${base}/v1/session/events`, { headers })).status,
      ).toBe(404);
      expect(
        (await fetch(`${base}/v1/session`, { method: 'DELETE', headers }))
          .status,
      ).toBe(204);
      expect(longSessions().has('alice', a.body.session)).toBe(true);
    },
  );

  it('reuses only an explicit owned key', async () => {
    const a = await openOne();
    const response = await fetch(`${base}/v1/session`, {
      method: 'POST',
      headers: { [SESSION_HEADER]: a.body.session },
    });
    expect(
      z.object({ session: z.string() }).parse(await response.json()).session,
    ).toBe(a.body.session);
  });
});

it('mounts the session models routes with caller-owned session isolation', async () => {
  const missing = await fetch(`${base}/v1/session/models`);
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({
    error: { field: 'x-clh-session' },
  });
  const opened = await openOne();
  const headers = {
    [SESSION_HEADER]: String(opened.body.session),
    'content-type': 'application/json',
  };
  const saved = await fetch(`${base}/v1/session/models`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ limits: { toolResultMaxChars: 'off' } }),
  });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    limits: { toolResultMaxChars: 'off' },
    canEdit: true,
  });
  user.id = 'bob';
  expect(
    (await fetch(`${base}/v1/session/models`, { headers })).status,
  ).toBeGreaterThanOrEqual(400);
  expect(
    (
      await fetch(`${base}/v1/session/models`, {
        method: 'PUT',
        headers,
        body: '{}',
      })
    ).status,
  ).toBeGreaterThanOrEqual(400);
});
