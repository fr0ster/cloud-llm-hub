import {
  LlmError,
  MODEL_CONTEXT_EXCEEDED,
  type ToolCallRecord,
} from '@mcp-abap-adt/llm-agent';
import { unwrapBuilderResult } from '@mcp-abap-adt/llm-agent-libs';
import { reportLlmSpend } from '../../srv/lib/llm-failure';
import { bindCaller } from '../../srv/lib/rag-caller';
import * as sessionTurns from '../../srv/lib/session-turns';
import * as toolCallDiagnostics from '../../srv/lib/tool-call-diagnostics';
import { testAccess } from './helpers/test-rag-access';

const mockInfo = jest.fn();
jest.mock(
  '@sap/cds',
  () => ({
    __esModule: true,
    default: {
      log: (area: string) => ({
        info(...args: Parameters<typeof mockInfo>) {
          if (area === 'agent-mcp') mockInfo(...args);
        },
        warn() {},
        error() {},
        debug() {},
      }),
      get context() {
        return { user: require('./helpers/channel-harness').harness.user };
      },
    },
  }),
  { virtual: true },
);
jest.mock('../../srv/env-setup', () => ({}));
jest.mock('../../srv/agent-manager', () => ({
  ...require('./helpers/channel-harness').agentManagerMock(),
  createAgentProfileSource: () => ({
    list: async () => ({ ok: true, value: [] }),
    getPrompts: async () => ({ ok: true, value: {} }),
    get: async (name: string) => ({
      ok: true,
      value: {
        name,
        description: '',
        systemPrompt: '',
        tools: name === 'writer' ? { allow: ['write'] } : 'read-only',
        result: name === 'checker' ? 'verdict' : 'report',
      },
    }),
  }),
}));
jest.mock('../../srv/lib/request-connection', () =>
  require('./helpers/channel-harness').requestConnectionMock(),
);
jest.mock('../../srv/connections/destinationResolver', () => ({
  // Records itself into `harness.events`: it's the first thing
  // `buildConnectionForDestination` calls, so its absence is how a test
  // proves a closed destination is refused before a connection is built.
  resolveDestinationSapConfig: async () => {
    require('./helpers/channel-harness').harness.events.push(
      'resolveDestinationSapConfig',
    );
    return {
      proxyType: 'Internet',
      authenticationType: 'OAuth2JWTBearer',
      sapConfig: { authType: 'jwt' },
      destinationName: 'DEST',
    };
  },
}));
jest.mock('../../srv/connections/connectionFactory', () => ({
  createConnection: () => ({ connect: async () => {} }),
}));
jest.mock('../../srv/lib/request-system-context', () =>
  require('./helpers/channel-harness').requestSystemMock(),
);
jest.mock('../../srv/lib/principal', () => ({
  ...jest.requireActual('../../srv/lib/principal'),
  computeDumpScope: () => undefined,
}));
// The SDK's server, reduced to what the test needs from it: the callback
// `registerTool` was handed, so a test can call it the way the SDK does —
// with the request's `extra`, whose signal the transport aborts on close.
jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => {
  const definitions = new Map<
    string,
    { description: string; inputSchema: object }
  >();
  const tools = new Map<
    string,
    (args: unknown, extra: { signal: AbortSignal }) => unknown
  >();
  return {
    tools,
    definitions,
    McpServer: class {
      registerTool(
        name: string,
        config: { description: string; inputSchema: object },
        cb: (args: unknown, extra: { signal: AbortSignal }) => unknown,
      ) {
        tools.set(name, cb);
        definitions.set(name, config);
      }
      async connect() {}
    },
  };
});
jest.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: class {
    async close() {}
  },
}));

import type { Request } from 'express';
import { z } from 'zod';
import { getCollectionRegistry } from '../../srv/agent-manager';
import {
  createAgentMcpServerForRequest,
  executeStep,
} from '../../srv/agent-mcp';
import { userCollectionId } from '../../srv/collection-ids';
import {
  LongSessionRegistry,
  longSessions,
  setLongSessionsForTest,
} from '../../srv/lib/long-session';
import { lifecycleHooks } from '../../srv/lib/session-lifecycle';
import { deferred, harness, tick } from './helpers/channel-harness';
import {
  overflowMessage,
  overflowWithSapWarning,
  recorderForOverflow,
} from './helpers/context-overflow';

const caller = { userId: 'alice', exposition: undefined };
const req = { headers: { 'x-sap-destination': 'DEST' } } as unknown as Request;
const tools = jest.requireMock('@modelcontextprotocol/sdk/server/mcp.js').tools;
const call = (name: string, args = {}) =>
  tools.get(name)(args, { signal: new AbortController().signal });
async function opened() {
  const result = await call('session_open');
  return JSON.parse(result.content[0].text).session;
}
beforeEach(async () => {
  harness.reset();
  harness.user.is = () => true;
  tools.clear();
  if (!(await getCollectionRegistry().getCollection('agents')))
    await getCollectionRegistry().createCollection({
      id: 'agents',
      logicalId: 'agents',
      displayName: 'Agents',
      description: '',
      scope: 'global',
      collectionKind: 'agents',
    });
  setLongSessionsForTest(
    new LongSessionRegistry(
      { ttlMs: 3600000, maxSessions: 10, maxPerUser: 10, queueLength: 3 },
      lifecycleHooks(),
    ),
  );
  await createAgentMcpServerForRequest(req);
});
afterEach(() => setLongSessionsForTest(undefined));
it('session_open returns an ls- key', async () => {
  const result = JSON.parse((await call('session_open')).content[0].text);
  expect(result).toEqual({
    session: expect.stringMatching(/^ls-/),
    ttlSeconds: 3600,
    destination: 'DEST',
    agentsCollectionId: 'agents',
  });
});
it('session_close closes it (second close ? SESSION_NOT_FOUND)', async () => {
  const session = await opened();
  expect(
    JSON.parse((await call('session_close', { session })).content[0].text),
  ).toEqual({ closed: true });
  expect((await call('session_close', { session })).content[0].text).toContain(
    'SESSION_NOT_FOUND',
  );
});
it('execute_step with session reuses one connection across two calls', async () => {
  const session = await opened();
  await executeStep(req, caller, { session, task: 'first' });
  await executeStep(req, caller, { session, task: 'second' });
  expect(harness.establishCalls).toEqual(['DEST']);
  expect(harness.events).not.toContain('safeStop');
  expect(harness.seenOptions.map((o) => o.sessionId)).toEqual([
    session,
    session,
  ]);
  expect(harness.seenOptions[0].trace).not.toEqual(
    harness.seenOptions[1].trace,
  );
});
it('strips provider output from execute_step diagnostics and skill logs', async () => {
  const diagnostics = jest.spyOn(toolCallDiagnostics, 'logToolCallDiagnostics');
  const session = await opened();
  const step = 'llm_request_iter_2';
  const message = { role: 'assistant', content: 'Worker reply' };
  const expected = { messages: [message], tools: [] };
  const data = {
    ...expected,
    messages: [{ ...message, providerOutput: { items: ['opaque'] } }],
  };
  mockInfo.mockClear();
  harness.process = async (_messages, options) => {
    options.sessionLogger?.logStep(step, data, 'llm');
    options.sessionLogger?.logStep('skills_selected', data);
    return { ok: true, value: { content: 'done' } };
  };

  try {
    await executeStep(req, caller, { session, task: 'Run' });
    expect(diagnostics).toHaveBeenCalledWith(step, expected, {
      channel: 'execute_step',
      destination: 'DEST',
    });
    expect(
      mockInfo.mock.calls.filter(([name]) => name === 'skills_selected'),
    ).toStrictEqual([
      ['skills_selected', { destination: 'DEST', data: expected }],
    ]);
  } finally {
    diagnostics.mockRestore();
  }
});

it('execute_step calls of one session run one after another', async () => {
  const session = await opened();
  const gate = deferred();
  harness.process = async () => {
    await gate.promise;
    return { ok: true, value: { content: 'done' } };
  };
  const first = executeStep(req, caller, { session, task: 'first' });
  await tick();
  const second = executeStep(req, caller, { session, task: 'second' });
  await tick();
  expect(harness.seenOptions).toHaveLength(1);
  gate.resolve();
  await Promise.all([first, second]);
  expect(harness.seenOptions).toHaveLength(2);
});
it("execute_step with another destination than the session's ? error naming both", async () => {
  const session = await opened();
  const result = await executeStep(req, caller, {
    session,
    destination: 'OTHER',
    task: 'first',
  });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('DEST');
  expect(result.content[0].text).toContain('OTHER');
  expect(harness.seenOptions).toHaveLength(0);
});
it('execute_step leaves prior turns to semantic history retrieval', async () => {
  const session = await opened();
  const messages: unknown[] = [];
  harness.process = async (m) => {
    messages.push(m);
    return { ok: true, value: { content: 'answer' } };
  };
  await executeStep(req, caller, { session, task: 'first' });
  await executeStep(req, caller, { session, task: 'second' });
  expect(messages[1]).toEqual([{ role: 'user', content: 'second' }]);
});
it('execute_step without session refuses and names the header', async () => {
  const result = await executeStep(req, caller, { task: 'first' });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('SESSION_REQUIRED');
  expect(result.content[0].text).toContain('x-clh-session');
  expect(harness.seenOptions).toHaveLength(0);
});

it('refuses missing or changed credentials as MCP errors without closing the held connection', async () => {
  const credentials = jest.requireMock('../../srv/lib/request-connection');
  const session = await opened();
  await executeStep(req, caller, { session, task: 'first' });
  const held = longSessions().get('alice', session)?.connection;
  const spy = jest.spyOn(credentials, 'readRequestCredential');
  try {
    spy.mockReturnValue({ kind: 'none' });
    const missing = await executeStep(req, caller, { session, task: 'second' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('SAP_CREDENTIALS_REQUIRED');
    spy.mockReturnValue({ kind: 'basic', sapLogin: 'BOB' });
    const mismatch = await executeStep(req, caller, { session, task: 'third' });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.content[0].text).toContain('SESSION_CREDENTIAL_MISMATCH');
    expect(harness.establishCalls).toHaveLength(1);
    expect(longSessions().get('alice', session)?.connection).toBe(held);
  } finally {
    spy.mockRestore();
  }
});
it('refuses unknown and another user sessions', async () => {
  const session = await opened();
  for (const [userId, key] of [
    ['bob', session],
    ['alice', 'ls-unknown'],
  ]) {
    const result = await executeStep(
      req,
      { userId, exposition: undefined },
      { session: key, task: 'first' },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('SESSION_NOT_FOUND');
  }
  expect(harness.seenOptions).toHaveLength(0);
});
it('session_open returns SESSION_LIMIT at the cap', async () => {
  setLongSessionsForTest(
    new LongSessionRegistry(
      { ttlMs: 3600000, maxSessions: 1, maxPerUser: 1, queueLength: 0 },
      lifecycleHooks(),
    ),
  );
  await opened();
  const result = await call('session_open');
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('SESSION_LIMIT');
});
it('session_close answers closed even when cleanup fails', async () => {
  setLongSessionsForTest(
    new LongSessionRegistry(
      { ttlMs: 3600000, maxSessions: 1, maxPerUser: 1, queueLength: 0 },
      {
        onClose: async () => {
          throw new Error('cleanup failed');
        },
      },
    ),
  );
  const session = await opened();
  expect(
    JSON.parse((await call('session_close', { session })).content[0].text),
  ).toEqual({ closed: true });
  expect((await call('session_close', { session })).content[0].text).toContain(
    'SESSION_NOT_FOUND',
  );
});

it('R19 first execute_step adopts destination', async () => {
  const emptyReq = { headers: {} } as unknown as Request;
  await createAgentMcpServerForRequest(emptyReq);
  const session = await opened();
  const result = await executeStep(emptyReq, caller, {
    session,
    destination: 'DEST',
    task: 'first',
  });
  expect(result.isError).not.toBe(true);
  expect(longSessions().get('alice', session)?.destination).toBe('DEST');
  expect(harness.establishCalls).toEqual(['DEST']);
});

async function directHandle(
  records: ToolCallRecord[] = [
    {
      call: { id: '', name: 'CreateDomain', arguments: {} },
      result: { content: '{"success":true,"status":"inactive"}' },
    },
  ],
) {
  const { getSmartAgent } = await import('../../srv/agent-manager');
  const handle = await getSmartAgent(undefined, 'DEST');
  const executor = { process: jest.fn(handle.agent.process) };
  const extras = {
    executor,
    criticLlm: { chat: jest.fn(), streamChat: async function* () {} },
    recMcp: {
      ...(handle as unknown as { recMcp: object }).recMcp,
      getToolRecords: jest.fn(() => records),
    },
  };
  Object.assign(handle, extras);
  return { handle, ...extras };
}

it.each([
  { rejected: false, write: false },
  { rejected: true, write: false },
  { rejected: false, write: true },
  { rejected: true, write: true },
])(
  'execute_step reports terminal model context overflow (rejected=$rejected, write=$write)',
  async ({ rejected, write }) => {
    const error = new Error('private wrapper', {
      cause: new LlmError(
        'private prompt and credential',
        MODEL_CONTEXT_EXCEEDED,
      ),
    });
    const { recorder, callTool } = recorderForOverflow();
    harness.useRecorder(recorder);
    harness.process = async (_messages, options) => {
      if (write) await recorder.callTool('CreateClass', {}, options);
      if (rejected) throw error;
      return { ok: false, error };
    };
    const result = await executeStep(req, caller, {
      session: await opened(),
      task: 'hello',
    });
    const message = write ? overflowWithSapWarning : overflowMessage;
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: {
        result: message,
        error: {
          code: MODEL_CONTEXT_EXCEEDED,
          message,
          status: 400,
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(callTool).toHaveBeenCalledTimes(write ? 1 : 0);
    expect(
      recorder.getToolRecords(harness.seenOptions[0]?.trace?.traceId),
    ).toEqual([]);
    expect(harness.events.filter((event) => event === 'pipeline')).toHaveLength(
      1,
    );
  },
);

it('runs only the executor and passes its output through verbatim', async () => {
  const { handle, executor } = await directHandle();
  const coordinator = jest.spyOn(handle.agent, 'process');
  harness.process = async () => ({
    ok: true,
    value: { content: '  answer\n' },
  });
  try {
    const result = await executeStep(req, caller, {
      session: await opened(),
      task: 'hello',
    });
    expect(result.content[0].text).toBe('  answer\n');
    expect(executor.process).toHaveBeenCalledTimes(1);
    expect(coordinator).not.toHaveBeenCalled();
  } finally {
    coordinator.mockRestore();
    Reflect.deleteProperty(handle, 'executor');
  }
});

it('execute_step returns worker text unchanged after a failed write', async () => {
  const { handle, recMcp, criticLlm } = await directHandle([
    {
      call: {
        id: 'rag',
        name: 'record_add',
        arguments: { collection: 'drafts', record: 'ZREQ' },
      },
      result: {
        content: { collection: 'drafts', record: 'ZREQ', created: true },
      },
    },
    {
      call: {
        id: 'sap',
        name: 'CreateDomain',
        arguments: { domain_name: 'ZREQ' },
      },
      result: { content: { success: false, error: 'Domain already exists' } },
    },
  ]);
  const content = 'I created SAP domain ZREQ.';
  harness.process = async () => ({ ok: true, value: { content } });
  try {
    const result = await executeStep(req, caller, {
      session: await opened(),
      task: 'create the domain',
    });
    expect(result.content[0].text).toContain(content);
    expect(result.content[0].text).not.toContain('UNVERIFIED_WRITE');
    expect(recMcp.getToolRecords).not.toHaveBeenCalled();
    expect(criticLlm.chat).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(handle, 'executor');
  }
});

it('direct executor steps receive only the current turn', async () => {
  const { handle, executor } = await directHandle();
  const session = await opened();
  try {
    await executeStep(req, caller, { session, task: 'first' });
    await executeStep(req, caller, { session, task: 'second' });
    expect(executor.process.mock.calls[1][0]).toEqual([
      { role: 'user', content: 'second' },
    ]);
  } finally {
    Reflect.deleteProperty(handle, 'executor');
  }
});

it('falls back to the agent for an LLM-only handle', async () => {
  const { getSmartAgent } = await import('../../srv/agent-manager');
  const handle = await getSmartAgent(undefined, 'DEST');
  const process = jest.spyOn(handle.agent, 'process');
  try {
    const result = await executeStep(req, caller, {
      session: await opened(),
      task: 'hello',
    });
    expect(result.content[0].text).toBe('done');
    expect(process).toHaveBeenCalledTimes(1);
  } finally {
    process.mockRestore();
  }
});

it('execute_step scopes the tool gate bypass to the executor call', async () => {
  const { isToolGateBypassed } = await import('../../srv/request-session');
  harness.process = async () => {
    expect(isToolGateBypassed()).toBe(true);
    return { ok: true, value: { content: 'done' } };
  };
  await executeStep(req, caller, {
    session: await opened(),
    task: 'Read the class',
    destination: 'DEST',
  });
  expect(isToolGateBypassed()).toBe(false);
});

it('execute_step returns executor usage and ends with the footer with recording off', async () => {
  const previous = process.env.LLM_AGENT_USAGE;
  delete process.env.LLM_AGENT_USAGE;
  try {
    harness.process = async () => ({
      ok: true,
      value: {
        content: 'done',
        usage: { promptTokens: 7, completionTokens: 4, totalTokens: 11 },
      },
    });
    const result = await executeStep(req, caller, {
      session: await opened(),
      task: 'work',
    });
    expect(result).toMatchObject({
      structuredContent: {
        result: 'done',
        usage: {
          prompt_tokens: 7,
          completion_tokens: 4,
          total_tokens: 11,
          duration_ms: expect.any(Number),
        },
      },
    });
    const [text, usage] = result.content[0].text.split('\n[usage] ');
    expect(text).toBe('done');
    expect(result).toMatchObject({
      structuredContent: { usage: JSON.parse(usage) },
    });
  } finally {
    if (previous === undefined) delete process.env.LLM_AGENT_USAGE;
    else process.env.LLM_AGENT_USAGE = previous;
  }
});

it('execute_step reports observed usage and makes no critic call', async () => {
  const { handle, criticLlm } = await directHandle();
  const usage = { promptTokens: 7, completionTokens: 4, totalTokens: 11 };
  harness.process = async () => {
    reportLlmSpend(usage, 'executor-model');
    return {
      ok: true,
      value: {
        content: 'done',
        usage: { ...usage, models: { unknown: { ...usage, requests: 1 } } },
      },
    };
  };
  try {
    const result = await executeStep(req, caller, {
      session: await opened(),
      task: 'work',
    });
    expect(result).toMatchObject({
      structuredContent: {
        result: 'done',
        usage: {
          total_tokens: 11,
          models: {
            'executor-model': {
              prompt_tokens: 7,
              completion_tokens: 4,
              total_tokens: 11,
              requests: 1,
            },
          },
        },
      },
    });
    expect(result).not.toHaveProperty('structuredContent.usage.models.unknown');
    expect(result).not.toHaveProperty('structuredContent.usage_reviewer');
    expect(criticLlm.chat).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(handle, 'executor');
  }
});

it.each(['', ' \n\t'])(
  'execute_step reports empty executor content %j with usage',
  async (content: string) => {
    harness.process = async () => ({
      ok: true,
      value: {
        content,
        iterations: 2,
        toolCallCount: 0,
        stopReason: 'stop',
        usage: { promptTokens: 7, completionTokens: 4, totalTokens: 11 },
      },
    });
    const result = await executeStep(req, caller, {
      session: await opened(),
      task: 'work',
    });
    const text = result.content[0]?.text;
    expect(result.isError).toBe(true);
    expect(text).toMatch(/^EMPTY_RESULT on destination "DEST":/);
    expect(text).toContain('executor finished without a reply');
    expect(text).toContain('iterations=2 toolCallCount=0 stopReason=stop');
    const [message, usage] = text.split('\n[usage] ');
    expect(result).toMatchObject({
      structuredContent: { result: message, usage: JSON.parse(usage) },
    });
  },
);

it('execute_step reports empty executor content without known usage', async () => {
  harness.process = async () => ({ ok: true, value: { content: '' } });
  const result = await executeStep(req, caller, {
    session: await opened(),
    task: 'work',
  });
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toMatch(
    /^EMPTY_RESULT on destination "DEST":/,
  );
  expect(result.content[0]?.text).not.toContain('[usage]');
});

it('execute_step preserves HTTP arrival time while agent resolution waits', async () => {
  const request = new Proxy(req, {});
  const gate = deferred();
  harness.agentGate = gate.promise;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1793275200000);
  try {
    const session = await opened();
    const done = executeStep(request, caller, { session, task: 'first' });
    clock.mockReturnValue(1793275260000);
    gate.resolve();
    await done;
    expect(harness.seenOptions).toHaveLength(1);
    expect(harness.seenOptions[0].requestStartedAt).toBe(1793275200000);
  } finally {
    gate.resolve();
    clock.mockRestore();
  }
});

test('MCP session_open selects own copy, preserves omission, rejects foreign and deleted copies', async () => {
  const registry = getCollectionRegistry();
  const own = userCollectionId('mcp-agents', 'alice');
  const foreign = userCollectionId('mcp-agents', 'bob');
  for (const [id, owner] of [
    [own, 'alice'],
    [foreign, 'bob'],
  ])
    await registry.createCollection({
      id,
      logicalId: 'mcp-agents',
      displayName: '',
      description: '',
      scope: 'user',
      owner,
      collectionKind: 'agents',
    });
  const wire = z.object({
    session: z.string(),
    agentsCollectionId: z.string(),
  });
  const opened = wire.parse(
    JSON.parse(
      (await call('session_open', { agentsCollectionId: own })).content[0].text,
    ),
  );
  expect(opened.agentsCollectionId).toBe(own);
  for (const agentsCollectionId of [foreign, 'missing']) {
    expect(
      (
        await call('session_open', {
          session: opened.session,
          agentsCollectionId,
        })
      ).isError,
    ).toBe(true);
    expect(
      longSessions().get('alice', opened.session)?.agentsCollectionId,
    ).toBe(own);
  }
  expect(
    wire.parse(
      JSON.parse(
        (await call('session_open', { session: opened.session })).content[0]
          .text,
      ),
    ).agentsCollectionId,
  ).toBe(own);
  await registry.deleteCollection(own);
  expect(
    (
      await call('session_open', {
        session: opened.session,
        agentsCollectionId: own,
      })
    ).isError,
  ).toBe(true);
  expect(longSessions().get('alice', opened.session)?.agentsCollectionId).toBe(
    own,
  );
});

test('execute_step ignores agents selection supplied as an extra execution field', async () => {
  const session = await opened();
  const input = { session, task: 'work', agentsCollectionId: 'missing' };
  const result = await executeStep(req, caller, input);
  expect(result.isError).not.toBe(true);
  expect(longSessions().get('alice', session)?.agentsCollectionId).toBe(
    'agents',
  );
});

it('agent MCP lists session settings and orchestration tools', async () => {
  const { coordinatorToolsClient } = await import(
    '../../srv/lib/coordinator-tools-client'
  );
  const { DialogueRagMcpClient } = await import(
    '../../srv/lib/dialogue-rag-tools'
  );
  const internal = await new DialogueRagMcpClient(
    coordinatorToolsClient(coordinatorDependencies()),
  ).listTools();
  if (!internal.ok) throw new Error(internal.error.message);
  expect(internal.value.map((tool) => tool.name).sort()).toEqual(
    [...tools.keys(), 'deliver', 'new_request', 'search_knowledge']
      .filter(
        (name) =>
          ![
            'session_open',
            'session_close',
            'session_set_models',
            'execute_step',
            'list_destinations',
          ].includes(name),
      )
      .sort(),
  );
  const { PlannerToolsClient } = await import('@mcp-abap-adt/llm-agent-libs');
  const library = await new PlannerToolsClient().listTools();
  if (!library.ok) throw new Error(library.error.message);
  const catalogue = await coordinatorToolsClient(
    coordinatorDependencies(),
  ).listTools();
  if (!catalogue.ok) throw new Error(catalogue.error.message);
  for (const tool of library.value)
    expect(catalogue.value).toContainEqual(tool);
  // session_history_read joined the session tools (full history in order).
  expect(tools.has('session_history_read')).toBe(true);
  expect(tools.size).toBe(27);
  const {
    executeStepSchema,
    EXECUTE_STEP_DESCRIPTION,
    listDestinationsDefinition,
  } = await import('../../srv/lib/coordinator-tool-definitions');
  const { definitions } = jest.requireMock<{
    definitions: Map<string, { description: string; inputSchema: object }>;
  }>('@modelcontextprotocol/sdk/server/mcp.js');
  expect(definitions.get('execute_step')?.inputSchema).toBe(executeStepSchema);
  expect(definitions.get('list_destinations')).toBe(listDestinationsDefinition);
  expect(EXECUTE_STEP_DESCRIPTION.length).toBeGreaterThan(1000);
  for (const name of ['execute_step', 'list_destinations']) {
    expect(internal.value.some((tool) => tool.name === name)).toBe(false);
    expect(
      await coordinatorToolsClient(coordinatorDependencies()).callTool(
        name,
        {},
      ),
    ).toMatchObject({ ok: true, value: { isError: true } });
  }
  for (const name of [
    'plan_create',
    'plan_revise',
    'plan_get',
    'plan_update',
    'delegate_task',
    'get_task',
    'list_tasks',
    'stop_task',
  ])
    expect(tools.has(name)).toBe(true);
});

it.each(['checker', 'writer'])(
  'execute_step resolves %s through the profile runner and enforces its grants',
  async (worker) => {
    const manager = jest.requireMock<typeof import('../../srv/agent-manager')>(
      '../../srv/agent-manager',
    );
    const { AgentProfileRunner } = await import(
      '../../srv/lib/agent-profile-runner'
    );
    const { profileToolAllowed } = await import('../../srv/request-session');
    const original = manager.getSmartAgent;
    const runner = new AgentProfileRunner({
      catalogue: () => [
        { name: 'read', effect: 'read' },
        { name: 'write', effect: 'write' },
      ],
      grants: () => new Set(['read']),
      buildPlanner: async () => {
        throw new Error('No coordinator turn expected');
      },
      buildWorker: async (profile) => ({
        name: profile.name,
        capabilities: { contextPolicy: 'optional' },
        run: async () => {
          if (profile.name === 'writer' && !profileToolAllowed('write'))
            throw new Error('Worker tool forbidden by caller grants');
          return { output: '{"verdict":"pass"}' };
        },
      }),
    });
    const spy = jest
      .spyOn(manager, 'getSmartAgent')
      .mockImplementation(async (...args) => ({
        ...(await original(...args)),
        profileRunner: runner,
      }));
    try {
      const result = await executeStep(req, caller, {
        session: await opened(),
        task: 'Check',
        worker,
      });
      const { coordinatorToolsClient } = await import(
        '../../srv/lib/coordinator-tools-client'
      );
      const { runWithSessionId } = await import('../../srv/request-session');
      const session = await opened();
      const internal = runWithSessionId(
        session,
        () =>
          coordinatorToolsClient(coordinatorDependencies()).callTool(
            'execute_step',
            {
              task: 'Check',
              worker,
            },
          ),
        undefined,
        'alice',
      );
      await expect(internal).resolves.toMatchObject({
        ok: true,
        value: { isError: true },
      });

      if (worker === 'checker') {
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toContain('"verdict":"pass"');
      } else {
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('forbidden by caller grants');
      }
    } finally {
      spy.mockRestore();
    }
  },
);

it('coordinator refuses execute_step without resolving a worker', async () => {
  const { coordinatorToolsClient } = await import(
    '../../srv/lib/coordinator-tools-client'
  );
  const dependencies = coordinatorDependencies();
  const resolve = jest.fn(dependencies.getSmartAgent);
  const client = coordinatorToolsClient({
    ...dependencies,
    getSmartAgent: resolve,
  });
  expect(await client.callTool('execute_step', { task: 'Read' })).toMatchObject(
    { ok: true, value: { isError: true } },
  );
  expect(resolve).not.toHaveBeenCalled();
});

function coordinatorDependencies() {
  const manager = jest.requireMock<typeof import('../../srv/agent-manager')>(
    '../../srv/agent-manager',
  );
  const { runExecutorStep } = jest.requireActual<
    typeof import('../../srv/lib/executor-step')
  >('../../srv/lib/executor-step');
  return {
    wrapRun: <T extends { ok: boolean }>(
      run: (signal: AbortSignal | undefined) => Promise<T>,
    ) => run(undefined),
    getSmartAgent: manager.getSmartAgent,
    runExecutorStep: (
      ...args: Parameters<
        typeof import('../../srv/agent-manager').runExecutorStep
      >
    ) => runExecutorStep(manager.createAgentProfileSource, ...args),
  };
}
const sessionToolsSavedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...sessionToolsSavedEnv };
});

import {
  currentLimit,
  getExecutionLimits,
  setExecutionLimits,
} from '../../srv/lib/execution-limits';
import { currentExecutorModel } from '../../srv/lib/executor-step';
import {
  getRoleModels,
  setRoleModels,
} from '../../srv/lib/role-model-settings';

test('session_open with models stores them for the opened session', async () => {
  process.env.LLM_AGENT_MODELS = 'test-model';
  const result = await call('session_open', {
    models: { executor: { model: 'test-model' } },
  });
  const key = JSON.parse(result.content[0].text).session;
  expect(getRoleModels('alice', key)).toEqual({
    executor: { model: 'test-model' },
  });
});

test('session_set_models replaces them and returns effective models', async () => {
  process.env.LLM_AGENT_MODELS = 'test-model';
  const session = await opened();
  setRoleModels('alice', session, { checker: { model: 'test-model' } });
  const result = await call('session_set_models', {
    session,
    models: { executor: { model: 'test-model' } },
  });
  expect(JSON.parse(result.content[0].text)).toMatchObject({
    settings: { executor: { model: 'test-model' } },
    effective: { executor: { model: 'test-model', source: 'user' } },
    limits: {},
    effectiveLimits: expect.any(Object),
  });
  expect(getRoleModels('alice', session).checker).toBeUndefined();
});

test('a coordinator entry is refused with field "coordinator"', async () => {
  const session = await opened();
  for (const update of [
    { models: { coordinator: 'auto' } },
    { limits: { coordinator: { maxIterations: 3 } } },
  ]) {
    const result = await call('session_set_models', { session, ...update });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.field).toBe('coordinator');
  }
});

test('session_set_models is listed for an MCP_Admin user and absent for others', async () => {
  expect(tools.has('session_set_models')).toBe(true);
  tools.clear();
  harness.user.is = () => false;
  await createAgentMcpServerForRequest(req);
  expect(tools.has('session_set_models')).toBe(false);
});

test('without MCP_Admin: session_set_models is absent and a direct call is refused as unknown; session_open has no models/limits in its schema and refuses them if sent', async () => {
  tools.clear();
  harness.user.is = () => false;
  await createAgentMcpServerForRequest(req);
  expect(tools.has('session_set_models')).toBe(false);
  const sdk = jest.requireMock<{
    definitions: Map<string, { inputSchema: z.ZodObject }>;
  }>('@modelcontextprotocol/sdk/server/mcp.js');
  const schema = sdk.definitions.get('session_open')?.inputSchema;
  expect(schema?.shape.models).toBeUndefined();
  expect(schema?.shape.limits).toBeUndefined();
  expect(schema?.safeParse({ models: {} }).success).toBe(false);
  for (const input of [{ models: {} }, { limits: {} }])
    expect((await call('session_open', input)).isError).toBe(true);
});

test('session_set_models for a session of another user is refused as not found', async () => {
  const session = await opened();
  harness.user.id = 'bob';
  tools.clear();
  try {
    await createAgentMcpServerForRequest(req);
    expect(
      await call('session_set_models', { session, models: {} }),
    ).toMatchObject({
      isError: true,
      content: [{ text: 'SESSION_NOT_FOUND' }],
    });
  } finally {
    harness.user.id = 'alice';
  }
});

test('models and limits are validated together and applied all-or-nothing', async () => {
  const session = await opened();
  setExecutionLimits('alice', session, { executor: { maxIterations: 7 } });
  const result = await call('session_set_models', {
    session,
    models: { executor: { model: 'test-model' } },
    limits: { planStepBudget: 3 },
  });
  expect(result.isError).toBe(true);
  expect(getRoleModels('alice', session)).toEqual({});
  expect(getExecutionLimits('alice', session)).toEqual({
    executor: { maxIterations: 7 },
  });
});

test('execute_step runs on the session executor model', async () => {
  process.env.LLM_AGENT_MODELS = 'test-model';
  const session = await opened();
  setRoleModels('alice', session, { executor: { model: 'test-model' } });
  harness.process = async () => {
    expect(currentExecutorModel()).toBe('test-model');
    return { ok: true, value: { content: 'done' } };
  };
  expect(
    (await executeStep(req, caller, { session, task: 'Read' })).isError,
  ).toBeUndefined();
});

test('execute_step honours a session executor maxIterations and another session on the same destination keeps the default', async () => {
  const { SmartAgentBuilder } = await import('@mcp-abap-adt/llm-agent-libs');
  const { runLimitOptions } = await import('../../srv/lib/execution-limits');
  const limited = await opened();
  const defaults = await opened();
  setExecutionLimits('alice', limited, { executor: { maxIterations: 3 } });
  const rounds: number[] = [];
  harness.process = async (_messages, options) => {
    let count = 0;
    const llm: import('@mcp-abap-adt/llm-agent').ILlm = {
      chat: async () => {
        count++;
        return {
          ok: true,
          value: {
            content: '',
            toolCalls: [{ id: String(count), name: 'tick', arguments: {} }],
            finishReason: 'tool_calls',
          },
        };
      },
      streamChat: async function* (messages, tools, options) {
        yield await llm.chat(messages, tools, options);
      },
    };
    const handle = unwrapBuilderResult(
      await new SmartAgentBuilder({
        skipModelValidation: true,
        agent: {
          ...runLimitOptions('executor', { maxIterations: 10 }),
          classificationEnabled: false,
          ragTranslateEnabled: false,
        },
      })
        .withRagAccess(
          testAccess(
            [limited, defaults].map((sessionId) => ({
              sessionId,
              userId: caller.userId,
              isAdmin: false,
            })),
          ),
        )
        .withMainLlm(llm)
        .withMcpClients([
          {
            listTools: async () => ({
              ok: true,
              value: [
                {
                  name: 'tick',
                  description: '',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            }),
            callTool: async () => ({ ok: true, value: { content: 'tick' } }),
          },
        ])
        .withClassification(false)
        .withMode('hard')
        .build(),
    );
    const result = await handle.agent.process('Run', options);
    expect(result).toMatchObject({ ok: true });
    rounds.push(count);
    return result.ok
      ? { ok: true, value: { content: result.value.content } }
      : { ok: false, error: new Error(result.error.message) };
  };
  await executeStep(req, caller, { session: limited, task: 'Run' });
  await executeStep(req, caller, { session: defaults, task: 'Run' });
  expect(rounds).toEqual([3, 10]);
  expect(currentLimit('executor', 'maxIterations')).toBeUndefined();
});

test('session_set_models accepts null to restore a default limit', async () => {
  const session = await opened();
  setExecutionLimits('alice', session, { toolResultMaxChars: 'off' });
  const result = await call('session_set_models', {
    session,
    limits: { toolResultMaxChars: null },
  });
  expect(result.isError).not.toBe(true);
  expect(getExecutionLimits('alice', session)).toEqual({});
  expect(JSON.parse(result.content[0].text)).toMatchObject({
    effectiveLimits: {
      toolResultMaxChars: {
        source: expect.stringMatching(/^(config|default)$/),
      },
    },
  });
});

it('execute_step forwards the bound caller and refuses another owner before dispatch', async () => {
  const session = await opened();
  await executeStep(req, caller, { session, task: 'first' });
  const options = harness.seenOptions[0];
  expect(options.caller).toEqual({
    sessionId: session,
    userId: 'alice',
    isAdmin: true,
  });
  expect(options.sessionId).toBe(options.caller?.sessionId);
  expect((await bindCaller(session, 'bob', false)).ok).toBe(false);
});

it('execute_step refuses a session bound to another owner before dispatch', async () => {
  const session = await opened();
  expect((await bindCaller(session, 'bob', false)).ok).toBe(true);
  const result = await executeStep(req, caller, { session, task: 'first' });
  expect(result.isError).toBe(true);
  expect(harness.seenOptions).toHaveLength(0);
});

it('execute_step registers completed history before returning its MCP result', async () => {
  const session = await opened();
  const recorded = jest
    .spyOn(sessionTurns, 'recordTurn')
    .mockImplementation(() => {});
  try {
    await executeStep(req, caller, { session, task: 'remember this' }).then(
      (result) => {
        expect(result.isError).not.toBe(true);
        expect(recorded).toHaveBeenCalledTimes(1);
        expect(recorded.mock.calls[0][1]).toEqual({
          role: 'user',
          content: 'remember this',
        });
      },
    );
  } finally {
    recorded.mockRestore();
  }
});
