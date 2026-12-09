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
import { z } from 'zod';
import { agentScriptPolicy } from '../../srv/agent-manager';
import { registerFreshConnection } from '../../srv/connections/fresh-connections';
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import { loggerAdapter } from '../../srv/lib/logger';
import {
  type LongSession,
  LongSessionRegistry,
} from '../../srv/lib/long-session';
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
import {
  runWithProfileTools,
  runWithReadOnlyTools,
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
  expect(writeScript?.description).toContain(
    'script resource ends with this session',
  );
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

test('WriteScript returns a session script resource reference that ReadResource can retrieve', async (): Promise<void> => {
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
        scope: z.literal('session'),
        mime_type: z.literal('text/javascript'),
        bytes: z.number(),
      })
      .parse(JSON.parse(text(result)));
    expect(reference).toEqual({
      uri: expect.stringMatching(/^mcp-abap:\/\/resource\/[0-9a-f]{32}$/),
      kind: 'script',
      scope: 'session',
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
    ? runWithScriptPolicy(policy, () => hubScriptTools.admit)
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

test('invalid arguments become an error answer for plain MCP', async (): Promise<void> => {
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
