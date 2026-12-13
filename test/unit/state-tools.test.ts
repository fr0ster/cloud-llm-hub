// The fake connections reach no SAP system: no identity lookup.
jest.mock('../../srv/lib/request-system-context', (): object => ({
  ...jest.requireActual<typeof import('../../srv/lib/request-system-context')>(
    '../../srv/lib/request-system-context',
  ),
  requestSystemContextResolver: async () => null,
}));

import type { IAbapConnection } from '@mcp-abap-adt/interfaces-adt-connection';
import type { ToolResultLike } from '@mcp-abap-adt/lib/handlers';
import { HandlerExporter } from '@mcp-abap-adt/lib/handlers';
import type {
  CallOptions,
  IMcpClient,
  IRag,
  IUsageRecorder,
} from '@mcp-abap-adt/llm-agent';
import {
  DefaultRequestLogger,
  NoopRequestLogger,
} from '@mcp-abap-adt/llm-agent-libs';
import cds from '@sap/cds';
import { z } from 'zod';
import { agentScriptPolicy } from '../../srv/agent-manager';
import { registerFreshConnection } from '../../srv/connections/fresh-connections';
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import { HubResourceStore } from '../../srv/lib/hub-resource-store';
import { loggerAdapter } from '../../srv/lib/logger';
import {
  type LongSession,
  LongSessionRegistry,
} from '../../srv/lib/long-session';
import { loopReads, ReadDedup } from '../../srv/lib/read-dedup';
import { RecordingMcpClient } from '../../srv/lib/recording-mcp-client';
import { resourceIdentityScope } from '../../srv/lib/resource-identity';
import {
  callerAccounting,
  runWithScriptCaller,
  type ScriptCallerClient,
  scriptRunTools,
  scriptToolSearch,
} from '../../srv/lib/script-embedder-tools';
import { killScriptRuns } from '../../srv/lib/script-runs';
import {
  bindingExporterOptions,
  callStateTool,
  failureAnswer,
  hubScriptTools,
  runWithScriptPolicy,
  type ScriptPolicy,
  stateToolDocs,
} from '../../srv/lib/state-tools';
import { bindSystemIdentity } from '../../srv/lib/system-identity-cache';
import { assertToolAllowed } from '../../srv/lib/tool-authorization';
import { buildToolExpositionMap } from '../../srv/lib/tool-exposition-map';
import { toolResultBudget } from '../../srv/lib/tool-result-cap';
import {
  profileToolAllowed,
  runWithProfileTools,
  runWithReadOnlyTools,
  runWithSessionId,
} from '../../srv/request-session';

const reads: ScriptPolicy = {
  allowed: new Set(['GetProgram', 'CreateProgram']),
  readsOnly: true,
};

function connectionFor(login: string): IAbapConnection {
  const connection: IAbapConnection = {
    connect: async () => {},
    disconnect: async () => {},
    getBaseUrl: async () => 'https://sap',
    getSessionId: () => null,
    setSessionType() {},
    async makeAdtRequest(options) {
      if (options.url.endsWith('/systeminformation'))
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {},
          request: {},
          data: { userName: login.toUpperCase(), systemID: 'DEV' },
        };
      if (options.url.includes('/repository/informationsystem/search'))
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {},
          request: {},
          data: '<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core"><adtcore:objectReference adtcore:name="ZCL_FIXTURE" adtcore:type="CLAS/OC" adtcore:packageName="$TMP" adtcore:uri="/sap/bc/adt/oo/classes/zcl_fixture" adtcore:description="Fixture"/></adtcore:objectReferences>',
        };
      throw new Error(`Unexpected SAP request: ${options.url}`);
    },
  };
  bindSystemIdentity(connection, {
    sapConfig: {
      url: 'https://sap/path',
      client: '100',
      authType: 'basic',
      username: login,
      password: 'secret',
    },
    destinationName: 'SAP',
    authenticationType: 'BasicAuthentication',
  });
  // A run opens a connection of its own; this one never reaches SAP.
  registerFreshConnection(connection, () => connectionFor(login));
  return connection;
}

function registry(): LongSessionRegistry {
  return new LongSessionRegistry(
    { ttlMs: 60_000, maxSessions: 10, maxPerUser: 10, queueLength: 2 },
    { onClose: async () => {} },
  );
}

function open(sessions: LongSessionRegistry, userId: string): LongSession {
  const session = sessions.open(userId, {});
  if ('refused' in session) throw new Error(session.refused);
  return session;
}

function call(
  name: string,
  args: Record<string, string>,
  session: LongSession | undefined,
  connection: IAbapConnection,
  policy: ScriptPolicy = reads,
): Promise<ToolResultLike> {
  return callStateTool(name, args, {
    session,
    userId: session?.userId ?? 'alice',
    context: { connection, logger: loggerAdapter },
    policy,
  });
}

function text(result: ToolResultLike): string {
  return (result.content ?? [])
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n');
}

async function written(
  session: LongSession,
  connection: IAbapConnection,
): Promise<string> {
  const result = await call(
    'WriteResource',
    { kind: 'transfer', text: 'graph' },
    session,
    connection,
  );
  expect(result.isError).not.toBe(true);
  const uri = /mcp-abap:\/\/resource\/[0-9a-f]{32}/.exec(text(result))?.[0];
  if (!uri) throw new Error(`no URI in ${text(result)}`);
  return uri;
}

afterAll((): void => {
  killScriptRuns();
});

test('the hub lists the eight stateful tools with its own texts', (): void => {
  const docs = stateToolDocs();
  expect(docs.map((doc) => doc.name).sort()).toEqual([
    'DiscardResource',
    'GetScriptRun',
    'ListResources',
    'ReadResource',
    'RunScript',
    'StopScript',
    'WriteResource',
    'WriteScript',
  ]);
  const runScript = docs.find((doc) => doc.name === 'RunScript');
  expect(runScript?.description).toContain('deterministic pipeline');
  expect(runScript?.description).toContain('script_uri');
  expect(runScript?.description).toContain('args');
  expect(runScript?.description).toContain('WriteScript');
  expect(runScript?.description).toContain('structuredContent');
  const writeScript = docs.find((doc) => doc.name === 'WriteScript');
  expect(writeScript?.description).toContain('user scope across sessions');
  expect(writeScript?.inputSchema).toMatchObject({
    properties: { script: { type: 'string' } },
    required: ['script'],
  });
});

test('a binding’s scripts reach the abapGit tools', (): void => {
  const names = new HandlerExporter({
    ...bindingExporterOptions(),
    systemType: 'onprem',
  }).getToolNames();
  expect(names).toEqual(
    expect.arrayContaining(['ListAbapGitRepos', 'PullAbapGitRepo']),
  );
});

test.each([
  ['WriteResource', { text: 'x' }],
  ['WriteScript', { script: 'return 1;' }],
] as const)(
  'no hub session, no %s: refused, nothing sent',
  async (name, args): Promise<void> => {
    const result = await call(name, args, undefined, connectionFor('alice'));
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('long_session_required');
  },
);

test('an unidentified SAP connection gets no binding', async (): Promise<void> => {
  const session = open(registry(), 'alice');
  const result = await call(
    'WriteResource',
    { text: 'x' },
    session,
    {} as IAbapConnection,
  );
  expect(result.isError).toBe(true);
  expect(text(result)).toContain('state_unavailable');
});

test('a resource is its hub session’s and its SAP principal’s alone', async (): Promise<void> => {
  const sessions = registry();
  const first = open(sessions, 'alice');
  const second = open(sessions, 'alice');
  const alice = connectionFor('alice');
  const uri = await written(first, alice);

  // A later call of the same session and principal reaches it.
  const again = await call(
    'ReadResource',
    { uri },
    first,
    connectionFor('alice'),
  );
  expect(text(again)).toContain('graph');

  // Another hub session of the same user does not.
  const other = await call('ReadResource', { uri }, second, alice);
  expect(text(other)).not.toContain('graph');
  const listed = await call('ListResources', {}, second, alice);
  expect(text(listed)).not.toContain(uri);

  // Nor another SAP login in the same hub session.
  const bob = await call('ReadResource', { uri }, first, connectionFor('bob'));
  expect(text(bob)).not.toContain('graph');
});

test('WriteScript returns a user script resource reference that ReadResource can retrieve', async (): Promise<void> => {
  const sessions = registry();
  const session = open(sessions, 'alice');
  const alice = connectionFor('alice');
  const script = 'return args.value;';
  try {
    const result = await call('WriteScript', { script }, session, alice);
    expect(result.isError).not.toBe(true);
    const reference = z
      .object({
        uri: z.string(),
        kind: z.literal('script'),
        scope: z.literal('user'),
        mime_type: z.literal('text/javascript'),
        bytes: z.number(),
      })
      .parse(JSON.parse(text(result)));
    expect(reference).toEqual({
      uri: expect.stringMatching(/^mcp-abap:\/\/resource\/[0-9a-f]{32}$/),
      kind: 'script',
      scope: 'user',
      mime_type: 'text/javascript',
      bytes: Buffer.byteLength(script),
    });
    const saved = await call(
      'ReadResource',
      { uri: reference.uri },
      session,
      alice,
    );
    expect(JSON.parse(text(saved))).toEqual({ ...reference, text: script });
  } finally {
    await sessions.close(session.userId, session.key, 'explicit');
  }
});

test('state bindings capture the admin role from the request or the agent scope', async () => {
  const sessions = registry();
  const agent = open(sessions, 'agent-admin');
  const request = open(sessions, 'request-admin');
  const normal = open(sessions, 'normal-user');
  const connection = connectionFor('alice');
  const args = { kind: 'script', scope: 'global', text: 'return 1;' };
  const prior = cds.context;
  try {
    cds.context = {
      user: new cds.User({
        id: request.userId,
        attr: {},
        roles: ['MCP_Admin'],
      }),
    } as typeof cds.context;
    const direct = await call('WriteResource', args, request, connection);
    expect(direct.isError).not.toBe(true);
    expect(text(direct)).toContain('"scope":"global"');

    cds.context = undefined;
    const viaAgent = await runWithSessionId(
      agent.key,
      () => call('WriteResource', args, agent, connection),
      [],
      agent.userId,
      { admin: true, channel: 'openai' },
    );
    expect(viaAgent.isError).not.toBe(true);
    expect(text(viaAgent)).toContain('"scope":"global"');
    expect(
      (await call('WriteResource', args, normal, connection)).isError,
    ).toBe(true);
  } finally {
    cds.context = prior;
    for (const s of [agent, request, normal])
      await sessions.close(s.userId, s.key, 'explicit');
  }
});

test('a binding follows the admin role of its session’s latest call', async () => {
  const sessions = registry();
  const session = open(sessions, 'role-change');
  const connection = connectionFor('alice');
  const args = { kind: 'script', scope: 'global', text: 'return 1;' };
  const as = (roles: string[]) => {
    cds.context = {
      user: new cds.User({ id: session.userId, attr: {}, roles }),
    } as typeof cds.context;
  };
  const prior = cds.context;
  try {
    as(['MCP_Admin']);
    const first = await call('WriteResource', args, session, connection);
    expect(first.isError).not.toBe(true);
    const { uri } = JSON.parse(text(first));

    as(['MCP_Reader']);
    expect(
      (await call('WriteResource', args, session, connection)).isError,
    ).toBe(true);
    const kept = await call('DiscardResource', { uri }, session, connection);
    expect(text(kept)).not.toContain('true');

    as(['MCP_Admin']);
    const again = await call('WriteResource', args, session, connection);
    expect(again.isError).not.toBe(true);
    const gone = await call('DiscardResource', { uri }, session, connection);
    expect(gone.isError).not.toBe(true);
    const read = await call('ReadResource', { uri }, session, connection);
    expect(text(read)).not.toContain('return 1;');
  } finally {
    cds.context = prior;
    await sessions.close(session.userId, session.key, 'explicit');
  }
});
test('the hub session’s close ends its library sessions', async (): Promise<void> => {
  const sessions = registry();
  const session = open(sessions, 'alice');
  const alice = connectionFor('alice');
  const uri = await written(session, alice);
  await sessions.close(session.userId, session.key, 'explicit');
  expect(session.stateBindings).toBeDefined();
  const after = await call('ReadResource', { uri }, session, alice);
  expect(text(after)).not.toContain('graph');
});

function admitted(
  policy: ScriptPolicy | undefined,
  name: string,
  readOnly: boolean,
): string {
  // The library reads `admit` once, at a run's start, and keeps the function.
  const admit = policy
    ? runWithScriptPolicy(policy, new Set(), () => hubScriptTools.admit)
    : hubScriptTools.admit;
  const verdict = admit(
    {
      name,
      args: {},
      readOnly,
      caller: { system: 'S', client: '100', user: 'ALICE' },
    },
    { signal: new AbortController().signal },
  );
  if (verdict instanceof Promise)
    throw new Error('synchronous verdict expected');
  return verdict.allowed ? 'allowed' : verdict.words;
}

test('a run keeps the policy in force at its start', (): void => {
  expect(admitted(reads, 'GetProgram', true)).toBe('allowed');
  expect(admitted(reads, 'CreateProgram', false)).toBe(
    'an agent script only reads',
  );
  expect(admitted(reads, 'GetClass', true)).toBe(
    'the caller may not call this tool',
  );
  const developer: ScriptPolicy = {
    allowed: new Set(['CreateProgram']),
    readsOnly: false,
  };
  expect(admitted(developer, 'CreateProgram', false)).toBe('allowed');
  expect(admitted(undefined, 'GetProgram', true)).toBe(
    'no caller policy is in force',
  );
  // Session resources require explicit admission, just like SAP tools.
  for (const name of [
    'WriteResource',
    'WriteScript',
    'ReadResource',
    'ListResources',
  ])
    expect(admitted(developer, name, true)).toBe(
      'the caller may not call this tool',
    );
});

test('a profile that forbids a direct WriteResource also forbids it in a script', () => {
  const exposition = ['readonly'] as const;
  const map = buildToolExpositionMap();
  runWithProfileTools(
    new AgentToolPermissions(['RunScript', 'ReadResource']),
    () => {
      expect(() =>
        assertToolAllowed(
          'WriteResource',
          map.get('WriteResource'),
          exposition,
        ),
      ).toThrow('the agent profile forbids it');
      expect(() =>
        assertToolAllowed('ReadResource', map.get('ReadResource'), exposition),
      ).not.toThrow();
      const policy = agentScriptPolicy([...exposition], 'onprem');
      expect(admitted(policy, 'WriteResource', true)).toBe(
        'the caller may not call this tool',
      );
      expect(admitted(policy, 'ReadResource', true)).toBe('allowed');
    },
  );
});

test('a checker script uses the hub read-only ceiling, not the library classification', () => {
  const exposition = ['readonly', 'search', 'system', 'high'] as const;
  const map = buildToolExpositionMap();
  runWithReadOnlyTools(() => {
    expect(() =>
      assertToolAllowed('RunUnitTest', map.get('RunUnitTest'), exposition),
    ).not.toThrow();
    expect(() =>
      assertToolAllowed('CreateClass', map.get('CreateClass'), exposition),
    ).toThrow('checker tools are read-only');
    const policy = agentScriptPolicy([...exposition], 'onprem');
    expect(admitted(policy, 'RunUnitTest', false)).toBe('allowed');
    expect(admitted(policy, 'CreateClass', false)).toBe(
      'the caller may not call this tool',
    );
  });
});

test('invalid state tool arguments yield a diagnostic', async (): Promise<void> => {
  const session = open(registry(), 'alice');
  const pending = call('WriteResource', {}, session, connectionFor('alice'));
  const answer = await pending.catch(failureAnswer);
  expect(answer.isError).toBe(true);
  expect(answer.content?.[0]?.type).toBe('text');
});

test('RunScript receives structuredContent beside legacy content from a permitted SAP read', async () => {
  const sessions = registry();
  const session = open(sessions, 'alice');
  const alice = connectionFor('alice');
  const policy: ScriptPolicy = {
    allowed: new Set(['SearchObject']),
    readsOnly: true,
  };
  try {
    const started = await call(
      'RunScript',
      {
        script:
          'const result = await mcp.call("SearchObject", { object_name: "ZCL_FIXTURE" }); return { content: result.content, structuredContent: result.structuredContent, isError: result.isError === true };',
      },
      session,
      alice,
      policy,
    );
    expect(started.isError).not.toBe(true);
    const { handle } = z
      .object({ handle: z.string(), state: z.literal('running') })
      .parse(JSON.parse(text(started)));
    const schema = z.object({
      state: z.string(),
      result: z.json().optional(),
      error: z.json().optional(),
    });
    let answer: z.infer<typeof schema>;
    do {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const result = await call(
        'GetScriptRun',
        { handle },
        session,
        alice,
        policy,
      );
      expect(result.isError).not.toBe(true);
      answer = schema.parse(JSON.parse(text(result)));
    } while (answer.state === 'running' || answer.state === 'starting');
    if (answer.state !== 'finished') throw new Error(JSON.stringify(answer));
    expect(answer).toMatchObject({
      state: 'finished',
      result: {
        isError: false,
        content: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining('ZCL_FIXTURE'),
          }),
        ]),
        structuredContent: {
          answer: {
            kind: 'answer',
            data: {
              items: [
                expect.objectContaining({
                  object_type: 'CLAS/OC',
                  object_name: 'ZCL_FIXTURE',
                  package: '$TMP',
                  role: 'result',
                }),
              ],
              totals: { items: 1, containers: 0 },
            },
          },
        },
      },
    });
  } finally {
    await sessions.close(session.userId, session.key, 'explicit');
  }
});

async function finishedRun(
  started: ToolResultLike,
  session: LongSession,
  connection: IAbapConnection,
  policy: ScriptPolicy,
) {
  expect(started.isError).not.toBe(true);
  const { handle } = z
    .object({ handle: z.string() })
    .parse(JSON.parse(text(started)));
  const schema = z.object({
    state: z.string(),
    result: z.json().optional(),
    error: z.json().optional(),
  });
  let answer: z.infer<typeof schema>;
  do {
    await new Promise<void>((resolve) => setImmediate(resolve));
    answer = schema.parse(
      JSON.parse(
        text(
          await call('GetScriptRun', { handle }, session, connection, policy),
        ),
      ),
    );
  } while (answer.state === 'running' || answer.state === 'starting');
  return answer;
}

test('a script WriteResource retains its binding identity without async context', async () => {
  const sessions = registry();
  const session = open(sessions, 'script-owner');
  const second = open(sessions, 'script-owner');
  const other = open(sessions, 'other-owner');
  const connection = connectionFor('alice');
  const original = HubResourceStore.prototype.write;
  const spy = jest
    .spyOn(HubResourceStore.prototype, 'write')
    .mockImplementation(function (this: HubResourceStore, key, input) {
      // Simulate the dispatcher losing the caller's async context.
      return resourceIdentityScope.exit(() => original.call(this, key, input));
    });
  const policy = { allowed: new Set(['WriteResource']), readsOnly: true };
  try {
    const started = await call(
      'RunScript',
      {
        script:
          'return await mcp.call("WriteResource", { kind: "checkpoint", text: "script checkpoint" });',
      },
      session,
      connection,
      policy,
    );
    const answer = await finishedRun(started, session, connection, policy);
    expect(answer.state).toBe('finished');
    expect(spy).toHaveBeenCalledTimes(1);
    const listed = await call('ListResources', {}, second, connection);
    const uri = z
      .object({
        resources: z.array(
          z.object({ uri: z.string(), kind: z.string(), scope: z.string() }),
        ),
      })
      .parse(JSON.parse(text(listed)))
      .resources.find(
        (ref) => ref.kind === 'checkpoint' && ref.scope === 'user',
      )?.uri;
    if (!uri) throw new Error(`no resource in ${text(listed)}`);
    expect(
      text(await call('ReadResource', { uri }, second, connection)),
    ).toContain('script checkpoint');
    expect(
      text(await call('ListResources', {}, other, connection)),
    ).not.toContain(uri);
  } finally {
    spy.mockRestore();
    for (const s of [session, second, other])
      await sessions.close(s.userId, s.key, 'explicit');
  }
});
/** A worker's tool stack: its recording client over hub and external tools. */
function workerClient(tools: string[]) {
  const map = buildToolExpositionMap();
  const callTool = jest.fn<
    ReturnType<IMcpClient['callTool']>,
    Parameters<IMcpClient['callTool']>
  >(async (name) => ({
    ok: true,
    value: {
      content: `${name} ran; profile allows record_delete: ${profileToolAllowed('record_delete')}`,
    },
  }));
  const inner: IMcpClient = {
    listTools: async () => ({
      ok: true,
      value: tools.map((name) => ({ name, description: '', inputSchema: {} })),
    }),
    callTool,
  };
  return {
    callTool,
    client: new RecordingMcpClient(inner, (name) => map.get(name)),
  };
}

test('a script calls a hub tool through its worker client, in the worker context', async () => {
  const sessions = registry();
  const session = open(sessions, 'alice');
  const alice = connectionFor('alice');
  const { client, callTool } = workerClient(['record_add', 'record_delete']);
  try {
    const started = await runWithProfileTools(
      new AgentToolPermissions(['RunScript', 'GetScriptRun', 'record_add']),
      () =>
        runWithScriptCaller(client, undefined, () =>
          call(
            'RunScript',
            {
              script:
                'return await mcp.call("record_add", { collection: "result", text: "x" });',
            },
            session,
            alice,
          ),
        ),
    );
    const answer = await finishedRun(started, session, alice, reads);
    expect(answer).toMatchObject({
      state: 'finished',
      result: {
        content: [
          {
            type: 'text',
            text: 'record_add ran; profile allows record_delete: false',
          },
        ],
      },
    });
    expect(callTool).toHaveBeenCalledWith(
      'record_add',
      { collection: 'result', text: 'x' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  } finally {
    await sessions.close(session.userId, session.key, 'explicit');
  }
});

test('a hub tool the profile forbids directly is no tool of a script', async () => {
  const sessions = registry();
  const session = open(sessions, 'alice');
  const alice = connectionFor('alice');
  const { client, callTool } = workerClient(['record_add']);
  try {
    const started = await runWithProfileTools(
      new AgentToolPermissions(['RunScript', 'GetScriptRun']),
      () =>
        runWithScriptCaller(client, undefined, () =>
          call(
            'RunScript',
            {
              script:
                'return await mcp.call("record_add", { collection: "result", text: "x" });',
            },
            session,
            alice,
          ),
        ),
    );
    const answer = await finishedRun(started, session, alice, reads);
    expect(answer).toMatchObject({ result: { isError: true } });
    expect(callTool).not.toHaveBeenCalled();
  } finally {
    await sessions.close(session.userId, session.key, 'explicit');
  }
});

test('a checker script reaches reading hub tools only', async () => {
  const { client, callTool } = workerClient(['rag_read', 'record_add']);
  const signal = new AbortController().signal;
  const run = await runWithReadOnlyTools(() =>
    runWithScriptCaller(client, undefined, () =>
      scriptRunTools(new Set(), signal),
    ),
  );
  expect(run.tools.map((tool) => tool.name)).toEqual(['rag_read']);
  const refused = await run.call(
    'record_add',
    { collection: 'result', text: 'x' },
    { signal },
  );
  expect(refused).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('not a tool of this script') }],
  });
  // The client's own gate, as a direct call meets it.
  const direct = await runWithReadOnlyTools(() =>
    client.callForScript(
      'record_add',
      { collection: 'result', text: 'x' },
      { signal },
    ),
  );
  expect(direct).toMatchObject({
    ok: true,
    value: {
      isError: true,
      content: expect.stringContaining('checker tools are read-only'),
    },
  });
  expect(callTool).not.toHaveBeenCalled();
});

test('a script is offered no library tool of its path, no script tool and no verdict tool', async () => {
  const { client, callTool } = workerClient([
    'GetProgram',
    'RunScript',
    'FindTools',
    'submit_verdict',
    'docs_search',
    'WriteResource',
  ]);
  const signal = new AbortController().signal;
  const run = await runWithScriptCaller(client, undefined, () =>
    scriptRunTools(new Set(['GetProgram', 'WriteResource']), signal),
  );
  expect(run.tools.map((tool) => tool.name)).toEqual(['docs_search']);
  expect(
    await run.call('GetProgram', { program_name: 'Z' }, { signal }),
  ).toMatchObject({ isError: true });
  expect(callTool).not.toHaveBeenCalled();
});

test('without a worker client a script reaches no hub or external tool', async () => {
  const signal = new AbortController().signal;
  const run = await scriptRunTools(new Set(), signal);
  expect(run.tools).toEqual([]);
  expect(await run.call('docs_search', {}, { signal })).toMatchObject({
    isError: true,
  });
});

test('a stop reaches the hub tool a script is waiting on', async () => {
  const map = buildToolExpositionMap();
  let seen: AbortSignal | undefined;
  const inner: IMcpClient = {
    listTools: async () => ({
      ok: true,
      value: [{ name: 'docs_search', description: '', inputSchema: {} }],
    }),
    callTool: (_name, _args, options) =>
      new Promise((resolve) => {
        seen = options?.signal;
        options?.signal?.addEventListener('abort', () =>
          resolve({ ok: true, value: { content: 'aborted', isError: true } }),
        );
      }),
  };
  const client = new RecordingMcpClient(inner, (name) => map.get(name));
  const stop = new AbortController();
  const run = await runWithScriptCaller(client, undefined, () =>
    scriptRunTools(new Set(), stop.signal),
  );
  const pending = run.call('docs_search', {}, { signal: stop.signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  stop.abort();
  await expect(pending).resolves.toMatchObject({ isError: true });
  expect(seen?.aborted).toBe(true);
});

test('two runs on one session reach each the hub tools of its own caller', async () => {
  const sessions = registry();
  const session = open(sessions, 'alice');
  const alice = connectionFor('alice');
  const writer = workerClient(['record_add']);
  const checker = workerClient(['record_add']);
  const script =
    'return await mcp.call("record_add", { collection: "result", text: "x" });';
  try {
    const first = await runWithProfileTools(
      new AgentToolPermissions(['RunScript', 'GetScriptRun', 'record_add']),
      () =>
        runWithScriptCaller(writer.client, undefined, () =>
          call('RunScript', { script }, session, alice),
        ),
    );
    const second = await runWithReadOnlyTools(() =>
      runWithScriptCaller(checker.client, undefined, () =>
        call('RunScript', { script }, session, alice),
      ),
    );
    expect(await finishedRun(second, session, alice, reads)).toMatchObject({
      result: { isError: true },
    });
    expect(await finishedRun(first, session, alice, reads)).toMatchObject({
      state: 'finished',
      result: {
        content: [{ text: expect.stringContaining('record_add ran') }],
      },
    });
    expect(writer.callTool).toHaveBeenCalledTimes(1);
    expect(checker.callTool).not.toHaveBeenCalled();
  } finally {
    await sessions.close(session.userId, session.key, 'explicit');
  }
});

test('FindTools searches the other tools of a script with the tool search of its worker', async () => {
  const { client } = workerClient(['GetProgram', 'docs_search', 'RunScript']);
  const signal = new AbortController().signal;
  // Without a tool search, FindTools stays on library tools.
  expect(
    await runWithScriptCaller(client, undefined, () =>
      scriptToolSearch(new Set(['GetProgram']), signal),
    ),
  ).toBeUndefined();
  const rag: IRag = {
    query: async () => ({ ok: true, value: [] }),
    getById: async () => ({ ok: true, value: null }),
    healthCheck: async () => ({ ok: true, value: undefined }),
  };
  client.rankScriptToolsWith(rag);
  const search = await runWithScriptCaller(client, undefined, () =>
    scriptToolSearch(new Set(['GetProgram']), signal),
  );
  expect(search?.rag).toBe(rag);
  expect([...(search?.tools.keys() ?? [])]).toEqual(['docs_search']);
  expect(await scriptToolSearch(new Set(), signal)).toBeUndefined();
});

test('a script call carries no result budget and no read record of its worker model', async () => {
  const map = buildToolExpositionMap();
  const seen: { budget?: number; reads?: ReadDedup }[] = [];
  const inner: IMcpClient = {
    listTools: async () => ({
      ok: true,
      value: [{ name: 'rag_read', description: '', inputSchema: {} }],
    }),
    callTool: async () => {
      seen.push({
        budget: toolResultBudget.getStore(),
        reads: loopReads.getStore(),
      });
      return { ok: true, value: { content: 'x'.repeat(1000) } };
    },
  };
  const client = new RecordingMcpClient(inner, (name) => map.get(name), 160);
  const signal = new AbortController().signal;
  const reads = new ReadDedup();
  // The worker's context as a script run captures it.
  const result = await toolResultBudget.run(160, () =>
    loopReads.run(reads, () =>
      client.callForScript('rag_read', { id: 'a' }, { signal }),
    ),
  );
  expect(seen).toEqual([{ budget: 0, reads: undefined }]);
  expect(result).toMatchObject({
    ok: true,
    value: { content: 'x'.repeat(1000) },
  });
  // A direct call of the model keeps both.
  await toolResultBudget.run(160, () =>
    loopReads.run(reads, () =>
      client.callTool('rag_read', { id: 'a' }, { signal }),
    ),
  );
  expect(seen[1]).toEqual({ budget: 160, reads });
});

test('FindTools and script calls are accounted to the worker call that made them', async () => {
  const usage: IUsageRecorder = { record: jest.fn(), with: () => usage };
  const requestLogger = new NoopRequestLogger();
  const trace = { traceId: 'trace-1' };
  const seen: CallOptions[] = [];
  const client: ScriptCallerClient = {
    listForScript: async (options) => {
      seen.push(options);
      return {
        ok: true,
        value: [{ name: 'docs_search', description: '', inputSchema: {} }],
      };
    },
    callForScript: async (_name, _args, options) => {
      seen.push(options);
      return { ok: true, value: { content: 'hits' } };
    },
  };
  const signal = new AbortController().signal;
  const run = await runWithScriptCaller(
    client,
    { trace, usage, requestLogger, signal },
    async () => {
      // FindTools' own search: the whole accounting of the call.
      expect(callerAccounting()).toEqual({ trace, usage, requestLogger });
      return scriptRunTools(new Set(), signal);
    },
  );
  await run.call('docs_search', {}, { signal });
  // The client decides whether the request still takes the call's spend.
  expect(seen).toEqual([
    { signal, trace, usage, requestLogger },
    { signal, trace, usage, requestLogger },
  ]);
  expect(callerAccounting()).toBeUndefined();
});

test("a script call's spend reaches the request summary only while its request runs", async () => {
  const entry = (callId: string) => ({
    callId,
    component: 'embedding' as const,
    model: 'embedder',
    promptTokens: 7,
    completionTokens: 0,
    totalTokens: 7,
    durationMs: 0,
    requestId: 'trace-live',
  });
  let finishLate!: () => void;
  let lateStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    lateStarted = resolve;
  });
  const inner: IMcpClient = {
    listTools: async () => ({
      ok: true,
      value: [{ name: 'rag_read', description: '', inputSchema: {} }],
    }),
    callTool: async (_name, args, options) => {
      const id = String(args.id);
      if (id === 'late')
        // Starts while the request runs and logs after it ended.
        await new Promise<void>((resolve) => {
          finishLate = resolve;
          lateStarted();
        });
      options?.requestLogger?.logLlmCall(entry(id));
      return { ok: true, value: { content: id } };
    },
  };
  const client = new RecordingMcpClient(inner);
  const requestLogger = new DefaultRequestLogger();
  requestLogger.startRequest('trace-live');
  const trace = { traceId: 'trace-live' };
  const signal = new AbortController().signal;
  // The worker's own call (RunScript in a real run) opens the request's delta.
  await client.callTool('rag_read', { id: 'direct' }, { trace, signal });
  await client.callForScript(
    'rag_read',
    { id: 'live' },
    { trace, requestLogger, signal },
  );
  expect(requestLogger.getSummary('trace-live').totals.totalTokens).toBe(7);
  const late = client.callForScript(
    'rag_read',
    { id: 'late' },
    { trace, requestLogger, signal },
  );
  await started;
  // The request ends and the logger serves the next one.
  client.dropRequest(trace.traceId);
  requestLogger.startRequest('trace-next');
  finishLate();
  await late;
  await client.callForScript(
    'rag_read',
    { id: 'after' },
    { trace, requestLogger, signal },
  );
  expect(requestLogger.getSummary('trace-next').totals.totalTokens).toBe(0);
});
