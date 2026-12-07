import type { AddressInfo } from 'node:net';
import type { EmbeddableMcpServer } from '@mcp-abap-adt/lib/embeddable';
import { NO_IDLE_BOUND } from '@mcp-abap-adt/lib/state';
import express from 'express';
import { z } from 'zod';
import {
  type CredentialBinding,
  type LongSession,
  LongSessionRegistry,
  setLongSessionsForTest,
} from '../../srv/lib/long-session';

jest.mock('../../srv/env-setup', () => ({}));
jest.mock('@sap/cds', () => ({
  __esModule: true,
  default: {
    log: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    context: {
      user: { id: 'reader', is: (role: string) => role === 'MCP_Reader' },
    },
  },
}));
jest.mock('../../srv/connections/destinationResolver', () => ({
  resolveDestinationSapConfig: async (destinationName: string) => ({
    destinationName,
    proxyType: 'Internet',
    authenticationType: 'NoAuthentication',
    sapConfig: { url: 'http://sap', authType: 'basic' },
  }),
}));

// The session's held connection, as acquireSessionConnection answers it.
const mockConnection = (id: number) => ({
  id,
  connect: async () => {},
  disconnect: async () => {},
  close: async () => {},
  reset() {},
  setSessionType() {},
  getSessionId: () => null,
  getBaseUrl: async () => 'http://sap',
  makeAdtRequest: async () => {
    throw new Error('offline');
  },
});
let mockHeld = mockConnection(1);
let mockGate: Promise<void> | undefined;
const mockDirectKeys: string[] = [];
const mockDirectCredentials: CredentialBinding[] = [];
const mockAcquire = jest.fn(async () => {
  await mockGate;
  return { handled: false, connection: mockHeld };
});
jest.mock('../../srv/lib/session-connection', () => ({
  ...jest.requireActual('../../srv/lib/session-connection'),
  acquireSessionConnection: () => mockAcquire(),
  acquireDirectSessionConnection: (
    _session: LongSession,
    _req: express.Request,
    _res: express.Response,
    key: string,
    credential: CredentialBinding,
  ) => {
    mockDirectKeys.push(key);
    mockDirectCredentials.push(credential);
    return mockAcquire();
  },
}));

// Every library instance built, and what was asked of it.
const mockEvents: string[] = [];
const mockIdleBounds: Array<
  ConstructorParameters<typeof EmbeddableMcpServer>[0]['stateIdleMinutes']
> = [];
let mockBuilt = 0;
jest.mock('@mcp-abap-adt/lib/embeddable', () => {
  const actual = jest.requireActual<
    typeof import('@mcp-abap-adt/lib/embeddable')
  >('@mcp-abap-adt/lib/embeddable');
  const Actual = actual.EmbeddableMcpServer;
  return {
    ...actual,
    EmbeddableMcpServer: class extends Actual {
      readonly serial: number;
      constructor(options: ConstructorParameters<typeof Actual>[0]) {
        super(options);
        mockIdleBounds.push(options.stateIdleMinutes);
        mockBuilt += 1;
        this.serial = mockBuilt;
        mockEvents.push(`build ${this.serial}`);
      }
      async dispose(): Promise<void> {
        mockEvents.push(`dispose ${this.serial}`);
        return super.dispose();
      }
      async terminalClose(): Promise<void> {
        mockEvents.push(`close ${this.serial}`);
        return super.terminalClose();
      }
    },
  };
});

import { sessionMcpHandler } from '../../srv/mcp-manager';

const toolsAnswer = z.object({
  result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
});
const callAnswer = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ text: z.string() })),
  }),
});

let registry: LongSessionRegistry;
let base: string;
let close: () => Promise<void>;

beforeAll(async () => {
  const app = express();
  app.post('/mcp', express.json(), async (req, res) => {
    const handler = await sessionMcpHandler(req, res, { establish: true });
    if (!handler) {
      res.status(204).end();
      return;
    }
    await handler.handle(req, res, req.body);
  });
  app.use(
    (
      err: Error & { statusCode?: number; code?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res
        .status(err.statusCode ?? 500)
        .json({ error: err.message, code: err.code });
    },
  );
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise<void>((resolve) => server.close(() => resolve()));
});
afterAll(() => close());

beforeEach(() => {
  registry = new LongSessionRegistry(
    { ttlMs: 60_000, maxSessions: 10, maxPerUser: 10, queueLength: 10 },
    { onClose: async () => {} },
  );
  setLongSessionsForTest(registry);
  mockHeld = mockConnection(1);
  mockGate = undefined;
  mockAcquire.mockClear();
  mockDirectKeys.length = 0;
  mockDirectCredentials.length = 0;
  mockEvents.length = 0;
  mockIdleBounds.length = 0;
  mockBuilt = 0;
});
afterEach(() => {
  setLongSessionsForTest(undefined);
  delete process.env.LLM_AGENT_DIRECT_SAP_CONNECTION;
});

function openSession(): LongSession {
  const opened = registry.open('reader', {});
  if ('refused' in opened) throw new Error(opened.refused);
  return opened;
}

let id = 0;
async function post(
  session: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  system: Record<string, string> = { 'x-sap-destination': 'DEV' },
): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...system,
      'x-sap-login': 'DEVELOPER',
      'x-sap-password': 'test-only',
      ...(session ? { 'x-clh-session': session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
}

describe('one library instance per hub session (plain MCP)', () => {
  it('serves every request of a session from the same instance', async () => {
    const s = openSession();
    const first = toolsAnswer.parse(
      await (await post(s.key, 'tools/list')).json(),
    );
    const second = toolsAnswer.parse(
      await (await post(s.key, 'tools/list')).json(),
    );
    expect(first.result.tools.length).toBeGreaterThan(0);
    expect(second.result.tools.map((t) => t.name)).toEqual(
      first.result.tools.map((t) => t.name),
    );
    expect(mockEvents).toEqual(['build 1']);
    expect(s.mcpInstance?.connection).toBe(mockHeld);
  });

  it('keeps library state until the hub session ends, not on an idle clock', async () => {
    const s = openSession();
    await post(s.key, 'tools/list');
    expect(mockIdleBounds).toEqual([NO_IDLE_BOUND]);
  });

  it('gives each session an instance of its own', async () => {
    const a = openSession();
    const b = openSession();
    await post(a.key, 'tools/list');
    await post(b.key, 'tools/list');
    await post(a.key, 'tools/list');
    expect(mockEvents).toEqual(['build 1', 'build 2']);
    expect(a.mcpInstance?.server).not.toBe(b.mcpInstance?.server);
  });

  it('replaces the instance when the session holds a new connection', async () => {
    const s = openSession();
    await post(s.key, 'tools/list');
    mockHeld = mockConnection(2);
    await post(s.key, 'tools/list');
    expect(mockEvents).toEqual(['build 1', 'dispose 1', 'close 1', 'build 2']);
    expect(s.mcpInstance?.connection).toBe(mockHeld);
  });

  it('closes the instance once with the session', async () => {
    const s = openSession();
    await post(s.key, 'tools/list');
    await registry.close('reader', s.key, 'explicit');
    expect(mockEvents).toEqual(['build 1', 'dispose 1', 'close 1']);
    expect(s.mcpInstance).toBeUndefined();
  });

  it('runs the requests of one session one after another', async () => {
    const s = openSession();
    let release!: () => void;
    mockGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = post(s.key, 'tools/list');
    const second = post(s.key, 'tools/list');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockAcquire).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(mockAcquire).toHaveBeenCalledTimes(2);
    expect(mockEvents).toEqual(['build 1']);
  });

  it('refuses a tool outside the caller roles before the session runs', async () => {
    const s = openSession();
    const answer = callAnswer.parse(
      await (
        await post(s.key, 'tools/call', {
          name: 'CreateProgram',
          arguments: { program_name: 'ZX' },
        })
      ).json(),
    );
    expect(answer.result.isError).toBe(true);
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockEvents).toEqual([]);
  });

  it('refuses a system named by x-sap-url unless the operator allows it', async () => {
    const s = openSession();
    const answer = await post(
      s.key,
      'tools/list',
      {},
      {
        'x-sap-url': 'http://sap.example',
        'x-sap-auth-type': 'basic',
      },
    );
    expect(answer.status).toBe(403);
    expect(await answer.json()).toMatchObject({
      code: 'DIRECT_SAP_CONNECTION_DISABLED',
    });
    expect(mockAcquire).not.toHaveBeenCalled();
    expect(mockEvents).toEqual([]);
  });

  it('keeps the session instance for a system named by x-sap-url', async () => {
    process.env.LLM_AGENT_DIRECT_SAP_CONNECTION = 'true';
    const s = openSession();
    const direct = {
      'x-sap-url': 'http://sap.example',
      'x-sap-auth-type': 'basic',
      'x-sap-client': '100',
    };
    await post(s.key, 'tools/list', {}, direct);
    await post(s.key, 'tools/list', {}, direct);
    expect(mockEvents).toEqual(['build 1']);
    expect(mockDirectKeys).toEqual([
      JSON.stringify(['onprem', 'http://sap.example', '100']),
      JSON.stringify(['onprem', 'http://sap.example', '100']),
    ]);
  });

  it('binds a direct SAP JWT to its own principal unless it is the hub bearer', async () => {
    process.env.LLM_AGENT_DIRECT_SAP_CONNECTION = 'true';
    const s = openSession();
    const jwt = (token: string, bearer?: string) => ({
      'x-sap-url': 'http://sap.example',
      'x-sap-auth-type': 'jwt',
      'x-sap-jwt-token': token,
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    });
    await post(s.key, 'tools/list', {}, jwt('sap-token-of-another-user'));
    await post(
      s.key,
      'tools/list',
      {},
      jwt('hub-bearer-token-of-reader', 'hub-bearer-token-of-reader'),
    );
    const users = mockDirectCredentials.map(
      (c) => z.object({ jwtUser: z.string() }).parse(c).jwtUser,
    );
    expect(users[0]).toMatch(/^token:[0-9a-f]{64}$/);
    expect(users[1]).toBe('reader');
  });

  it('a client that leaves while queued does not hold the session', async () => {
    const s = openSession();
    let release!: () => void;
    mockGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = post(s.key, 'tools/list');
    const leaving = new AbortController();
    const second = fetch(`${base}/mcp`, {
      method: 'POST',
      signal: leaving.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-sap-destination': 'DEV',
        'x-sap-login': 'DEVELOPER',
        'x-sap-password': 'test-only',
        'x-clh-session': s.key,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    leaving.abort();
    await second;
    release();
    await first;
    const third = toolsAnswer.parse(
      await (await post(s.key, 'tools/list')).json(),
    );
    expect(third.result.tools.length).toBeGreaterThan(0);
  });

  it('leaves a request without a live session to the per-request server', async () => {
    expect((await post(undefined, 'tools/list')).status).toBe(204);
    expect((await post('ls-unknown', 'tools/list')).status).toBe(204);
    expect(mockAcquire).not.toHaveBeenCalled();
  });
});
