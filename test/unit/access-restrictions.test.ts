import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IAbapConnection } from '@mcp-abap-adt/interfaces-adt-connection';
import { HandlerExporter, type ToolArgs } from '@mcp-abap-adt/lib/handlers';
import {
  type IRag,
  type RagResult,
  TextOnlyEmbedding,
} from '@mcp-abap-adt/llm-agent';
import express, { type Request } from 'express';
import { z } from 'zod';

jest.mock('../../srv/env-setup', () => ({}));
jest.mock('@sap/cds', () => ({
  __esModule: true,
  default: {
    log: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    context: {
      user: { id: 'alice', is: (role: string) => role === 'MCP_Developer' },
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
jest.mock('../../srv/connections/connectionFactory', () => ({
  ...jest.requireActual<
    typeof import('../../srv/connections/connectionFactory')
  >('../../srv/connections/connectionFactory'),
  createConnection: () => connection(),
}));
jest.mock('../../srv/lib/request-system-context', () => ({
  ...jest.requireActual<typeof import('../../srv/lib/request-system-context')>(
    '../../srv/lib/request-system-context',
  ),
  requestSystemContextResolver: async () => null,
}));

import {
  buildEmbeddedMcpAdapter,
  ExpositionFilteringRag,
  getHandlerExporterConfig,
  getSharedCorpusDocs,
  runWithRequestConnection,
} from '../../srv/agent-manager';
import { registerFreshConnection } from '../../srv/connections/fresh-connections';
import {
  accessPolicy,
  allowedToolNames,
  buildAccessPolicy,
  isToolDenied,
  loadAccessRestrictions,
  resetAccessPolicyForTest,
} from '../../srv/lib/access-restrictions';
import { AgentReadServer } from '../../srv/lib/agent-read-server';
import { CLOUD_LOCAL_TOOL_EXPOSITIONS } from '../../srv/lib/cloud-local-tools';
import { resolveExposition } from '../../srv/lib/exposition';
import { loggerAdapter } from '../../srv/lib/logger';
import { LongSessionRegistry } from '../../srv/lib/long-session';
import { needsSapConnection } from '../../srv/lib/mcp-request';
import { hubScriptRunOwner, killScriptRuns } from '../../srv/lib/script-runs';
import { createEnvelopeOwner } from '../../srv/lib/session-read-buffers';
import {
  bindingExporterOptions,
  callStateTool,
  stateToolDocs,
} from '../../srv/lib/state-tools';
import { bindSystemIdentity } from '../../srv/lib/system-identity-cache';
import { corpusHash } from '../../srv/lib/tool-corpus';
import { buildRawToolExpositionMap } from '../../srv/lib/tool-exposition-map';
import { createMCPServerForRequest } from '../../srv/mcp-manager';

const io = jest
  .fn<
    ReturnType<IAbapConnection['makeAdtRequest']>,
    Parameters<IAbapConnection['makeAdtRequest']>
  >()
  .mockImplementation(async (options) => {
    if (options.url === '/sap/bc/adt/core/http/systeminformation')
      return {
        status: 200,
        statusText: 'OK',
        headers: {},
        data: { userName: 'ALICE' },
        config: {},
        request: {},
      };
    throw new Error('Unexpected SAP request');
  });

function connection(): IAbapConnection {
  const fake: IAbapConnection = {
    connect: async () => {},
    disconnect: async () => {},
    getBaseUrl: async () => 'http://sap',
    getSessionId: () => null,
    setSessionType() {},
    makeAdtRequest: io,
  };
  bindSystemIdentity(fake, {
    sapConfig: {
      url: 'http://sap',
      client: '100',
      authType: 'basic',
      username: 'ALICE',
      password: 'secret',
    },
    destinationName: 'SAP',
    authenticationType: 'BasicAuthentication',
  });
  registerFreshConnection(fake, connection);
  return fake;
}

const exposition = resolveExposition(['MCP_Developer']);
const restrictedEnv = {
  MCP_DENY_ACTIONS:
    'Delete*,GetClass,GetSqlQuery,RuntimeGetDumpById,WriteResource,WriteScript,RunScript',
  MCP_ALLOWED_PACKAGES: '$TMP',
  MCP_ALLOWED_TABLES: 'T000',
};

function setRestrictions(env: NodeJS.ProcessEnv = restrictedEnv): void {
  resetAccessPolicyForTest(loadAccessRestrictions(env, []));
}

beforeEach(() => {
  io.mockClear();
  setRestrictions();
});
afterEach(() => resetAccessPolicyForTest());
afterAll(() => {
  killScriptRuns();
});

test('file, environment and launch parameters override independently by row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-access-'));
  const file = join(dir, 'restrictions.yaml');
  try {
    writeFileSync(
      file,
      'restrictions:\n  deny-actions: [Delete*]\n  allowed-packages: ["$TMP"]\n  allowed-requests: [DEVK9*]\n',
    );
    const policy = loadAccessRestrictions(
      {
        LLM_AGENT_RESTRICTIONS_FILE: file,
        MCP_DENY_ACTIONS: 'GetClass',
        MCP_ALLOWED_PACKAGES: 'ZTEAM',
      },
      ['--deny-actions=GetProgram'],
    );
    expect(policy.deniedActions.map((entry) => entry.text)).toEqual([
      'GetProgram',
    ]);
    expect(policy.lists.allowedPackages).toEqual(
      loadAccessRestrictions({ MCP_ALLOWED_PACKAGES: 'ZTEAM' }, []).lists
        .allowedPackages,
    );
    expect(policy.lists.allowedRequests).toEqual(
      loadAccessRestrictions({ MCP_ALLOWED_REQUESTS: 'DEVK9*' }, []).lists
        .allowedRequests,
    );
    expect(() =>
      loadAccessRestrictions(
        { LLM_AGENT_RESTRICTIONS_FILE: join(dir, 'missing.yaml') },
        [],
      ),
    ).toThrow('does not exist');
    writeFileSync(file, 'restrictions:\n  default-action: wrong\n');
    expect(() =>
      loadAccessRestrictions({ LLM_AGENT_RESTRICTIONS_FILE: file }, []),
    ).toThrow('default-action');
  } finally {
    rmSync(file, { force: true });
    rmdirSync(dir);
  }
});

test('invalid environment and conflicting table lists fail closed', () => {
  expect(() =>
    loadAccessRestrictions({ MCP_DENY_ACTIONS: 'Get*Class' }, []),
  ).toThrow('MCP_DENY_ACTIONS');
  expect(() =>
    loadAccessRestrictions(
      { MCP_ALLOWED_TABLES: 'T000', MCP_DENIED_TABLES: 'T001' },
      [],
    ),
  ).toThrow('not given together');
});

test('the unrestricted catalog has every name, no checks and no abapGit signal', () => {
  const unrestricted = buildAccessPolicy(loadAccessRestrictions({}, []));
  expect(unrestricted.allowed).toEqual(
    new Set(buildRawToolExpositionMap(CLOUD_LOCAL_TOOL_EXPOSITIONS).keys()),
  );
  expect(unrestricted.accessChecks).toBeUndefined();
  expect(
    loadAccessRestrictions(
      {
        LLM_AGENT_RESTRICTIONS_FILE: '',
        MCP_ALLOW_ACTIONS: '',
        MCP_DEFAULT_ACTION: '',
        MCP_DENY_ACTIONS: '',
        MCP_ALLOWED_PACKAGES: '',
        MCP_ALLOWED_REQUESTS: '',
        MCP_ALLOWED_TABLES: '',
        MCP_DENIED_TABLES: '',
      },
      [],
    ),
  ).toEqual(unrestricted.restrictions);

  expect(unrestricted.abapGitRestrictions).toEqual({
    packages: false,
    requests: false,
  });
});

test('CatalogGroup filters every tool when deny-actions is *', () => {
  expect(
    buildAccessPolicy(loadAccessRestrictions({ MCP_DENY_ACTIONS: '*' }, []))
      .allowed.size,
  ).toBe(0);
});

test.each([
  ['GetClass', ['GetClass']],
  ['GetSqlQuery', ['GetSqlQuery']],
  ['RunScript', ['RunScript']],
  ['WriteResource', ['WriteResource']],
  ['WriteScript', ['WriteScript']],
  ['RuntimeGetDumpById', ['RuntimeGetDumpById', 'GetDumpSection']],
  ['GetDumpSection', ['GetDumpSection']],
] as const)(
  'CatalogGroup removes exactly the names denied by %s',
  (action, names) => {
    const all = buildAccessPolicy(loadAccessRestrictions({}, [])).allowed;
    for (const name of names) expect(all.has(name)).toBe(true);
    const denied = new Set<string>(names);
    setRestrictions({ MCP_DENY_ACTIONS: action });
    expect(accessPolicy().denied).toEqual(denied);
    expect(allowedToolNames()).toEqual(
      new Set([...all].filter((name) => !denied.has(name))),
    );
  },
);

test('CatalogGroup removes every Delete* name and no other name', () => {
  const all = buildAccessPolicy(loadAccessRestrictions({}, [])).allowed;
  const deletes = [...all].filter((name) => name.startsWith('Delete'));
  expect(deletes).toContain('DeleteClass');
  setRestrictions({ MCP_DENY_ACTIONS: 'Delete*' });
  expect(accessPolicy().denied).toEqual(new Set(deletes));
  expect(allowedToolNames()).toEqual(
    new Set([...all].filter((name) => !name.startsWith('Delete'))),
  );
});

test('CatalogGroup keeps exactly the allow-list when defaultAction is deny', () => {
  expect(
    buildAccessPolicy(
      loadAccessRestrictions(
        {
          MCP_ALLOW_ACTIONS:
            'GetClass,GetTableContents,RunScript,WriteResource,WriteScript,GetDumpSection,RuntimeGetDumpById',
          MCP_DEFAULT_ACTION: 'deny',
        },
        [],
      ),
    ).allowed,
  ).toEqual(
    new Set([
      'GetClass',
      'GetTableContents',
      'RunScript',
      'WriteResource',
      'WriteScript',
      'GetDumpSection',
      'RuntimeGetDumpById',
    ]),
  );
});

test('an exact allow-list must name WriteScript separately; Write* denies both resource writers', () => {
  setRestrictions({
    MCP_DEFAULT_ACTION: 'deny',
    MCP_ALLOW_ACTIONS: 'WriteResource',
  });
  expect(allowedToolNames()).toEqual(new Set(['WriteResource']));
  expect(isToolDenied('WriteScript')).toBe(true);
  setRestrictions({ MCP_DENY_ACTIONS: 'Write*' });
  expect(isToolDenied('WriteResource')).toBe(true);
  expect(isToolDenied('WriteScript')).toBe(true);
});

test('the process policy is cached and removes the expected final catalog names', () => {
  const all = buildAccessPolicy(loadAccessRestrictions({}, [])).allowed;
  const denied = new Set(
    [...all].filter(
      (name) =>
        name.startsWith('Delete') ||
        [
          'GetClass',
          'GetSqlQuery',
          'RuntimeGetDumpById',
          'GetDumpSection',
          'WriteResource',
          'WriteScript',
          'RunScript',
        ].includes(name),
    ),
  );
  expect(allowedToolNames()).toEqual(
    new Set([...all].filter((name) => !denied.has(name))),
  );
  expect(accessPolicy().abapGitRestrictions).toEqual({
    packages: true,
    requests: false,
  });
  expect(accessPolicy().accessChecks).toBeDefined();
  expect(allowedToolNames()).toBe(accessPolicy().allowed);
  const savedEnv = process.env;
  process.env = { NODE_ENV: 'test', ...restrictedEnv };
  try {
    resetAccessPolicyForTest();
    const cached = accessPolicy();
    process.env.MCP_DENY_ACTIONS = '*';
    expect(accessPolicy()).toBe(cached);
    expect(allowedToolNames().has('GetProgram')).toBe(true);
  } finally {
    process.env = savedEnv;
  }
});

test('restrictions do not change the shared corpus documents or corpus hash', () => {
  setRestrictions({});
  const baseline = getSharedCorpusDocs();
  expect(baseline.map((doc) => doc.name)).toEqual(
    expect.arrayContaining(['GetClass', 'GetSqlQuery', 'GetDumpSection']),
  );
  setRestrictions({ MCP_DENY_ACTIONS: '*' });
  expect(allowedToolNames().size).toBe(0);
  const restricted = getSharedCorpusDocs();
  expect(restricted).toEqual(baseline);
  expect(corpusHash(restricted)).toBe(corpusHash(baseline));
  expect(stateToolDocs().some((doc) => doc.name === 'RunScript')).toBe(true);
});

function store(rows: RagResult[]): IRag {
  return {
    query: jest.fn(async (_embedding, k) => ({
      ok: true as const,
      value: rows.slice(0, k),
    })),
    healthCheck: async () => ({ ok: true, value: undefined }),
    getById: async () => ({ ok: true, value: null }),
  };
}

test('denied hits cannot crowd out readers or writers before step selection or retrieval', async () => {
  const docs = getSharedCorpusDocs();
  const readers = docs
    .filter((doc) => doc.readOnlyHint && allowedToolNames().has(doc.name))
    .slice(0, 6);
  const writers = docs
    .filter((doc) => !doc.readOnlyHint && allowedToolNames().has(doc.name))
    .slice(0, 3);
  const rows = (readOnly: boolean): RagResult[] =>
    [
      ...docs.filter(
        (doc) =>
          Boolean(doc.readOnlyHint) === readOnly &&
          !allowedToolNames().has(doc.name),
      ),
      ...(readOnly ? readers : writers),
    ].map((doc, index) => ({
      text: doc.text,
      score: 1 / (index + 1),
      metadata: {
        id: doc.id,
        exposition: doc.exposition,
        readOnlyHint: doc.readOnlyHint,
      },
    }));
  const reader = store(rows(true));
  const writer = store(rows(false));
  const rag = new ExpositionFilteringRag(
    reader,
    writer,
    undefined,
    undefined,
    undefined,
    undefined,
    'off',
    undefined,
    5,
    2,
    'per-collection',
  );
  const embedding = new TextOnlyEmbedding('test');
  const result = await rag.query(embedding, 5, { ragFilter: { exposition } });
  expect(result.ok).toBe(true);
  if (!result.ok) throw result.error;
  expect(reader.query).toHaveBeenCalledWith(
    embedding,
    15 + accessPolicy().denied.size,
    {},
  );
  expect(writer.query).toHaveBeenCalledWith(
    embedding,
    6 + accessPolicy().denied.size,
    {},
  );

  // Companion tools may be appended at score zero after the ranked caps.
  const ranked = result.value.filter((row) => row.score > 0);
  expect(new Set(ranked.map((row) => row.metadata.id))).toEqual(
    new Set(
      [...readers.slice(0, 5), ...writers.slice(0, 2)].map((doc) => doc.id),
    ),
  );
  expect(ranked).toHaveLength(7);
  expect(
    result.value.every((row) =>
      allowedToolNames().has(String(row.metadata.id).replace(/^tool:/, '')),
    ),
  ).toBe(true);
  expect(readers).toHaveLength(6);
  expect(writers).toHaveLength(3);
});

test('a restriction denies only catalog names it removed', () => {
  setRestrictions({ MCP_DENY_ACTIONS: 'Delete*' });
  expect(isToolDenied('DeleteClass')).toBe(true);
  expect(isToolDenied('GetClass')).toBe(false);
  // External MCP tools and other names outside the SAP catalog are not theirs.
  expect(isToolDenied('docs_search')).toBe(false);
});

const createArgs = {
  program_name: 'ZTEST',
  package_name: 'ZOTHER',
  transport_request: 'DEVK900001',
};
const tableArgs = { table_name: 'T001', max_rows: 1 };

test.each([
  ['agent', getHandlerExporterConfig],
  ['script binding', bindingExporterOptions],
] as const)(
  '%s exporter refuses creation in a package outside the allow-list',
  async (_channel, config) => {
    setRestrictions({
      MCP_ALLOWED_PACKAGES: '$TMP',
      MCP_DENY_ACTIONS: 'GetClass',
    });
    const exporter = new HandlerExporter(config());
    const entries = exporter.getHandlerEntries();
    try {
      expect(entries.map((entry) => entry.toolDefinition.name)).not.toContain(
        'GetClass',
      );
      const create = entries.find(
        (entry) => entry.toolDefinition.name === 'CreateProgram',
      );
      if (!create) throw new Error('CreateProgram must remain available');
      const result = await create.call(
        { connection: connection(), logger: loggerAdapter },
        createArgs,
      );
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('package_not_allowed');
      expect(io).not.toHaveBeenCalled();
    } finally {
      await exporter.endSession(entries);
    }
  },
);

test('agent MCP lists only permitted tools and refuses direct and cloud-local calls before SAP I/O', async () => {
  const adapter = await buildEmbeddedMcpAdapter('SAP');
  const list = await adapter.listTools();
  expect(list.ok).toBe(true);
  if (!list.ok) throw list.error;
  expect(list.value.every((tool) => allowedToolNames().has(tool.name))).toBe(
    true,
  );
  expect(list.value.map((tool) => tool.name)).toContain('GetProgram');
  await runWithRequestConnection(
    connection(),
    async () => {
      for (const name of [
        'GetClass',
        'GetDumpSection',
        'RunScript',
        'RuntimeGetDumpById',
      ])
        expect(JSON.stringify(await adapter.callTool(name, {}))).toContain(
          'access restrictions',
        );
      expect(
        JSON.stringify(await adapter.callTool('CreateProgram', createArgs)),
      ).toContain('package_not_allowed');
      expect(
        JSON.stringify(await adapter.callTool('GetTableContents', tableArgs)),
      ).toContain('table_not_allowed');
    },
    undefined,
    exposition,
  );
  expect(io).not.toHaveBeenCalled();
});

test('a denied plain MCP call does not need to establish a SAP session', () => {
  const call = (name: string) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: {} },
  });
  expect(needsSapConnection(call('GetClass'))).toBe(false);
  expect(needsSapConnection(call('RunScript'))).toBe(false);
  expect(needsSapConnection(call('WriteResource'))).toBe(false);
  expect(needsSapConnection(call('WriteScript'))).toBe(false);
  expect(needsSapConnection([call('GetClass'), call('DeleteClass')])).toBe(
    false,
  );
  expect(needsSapConnection(call('GetProgram'))).toBe(true);
  expect(needsSapConnection([call('GetClass'), call('GetProgram')])).toBe(true);
});

test('plain MCP lists only permitted tools and refuses denied actions and packages', async () => {
  const request = Object.assign(Object.create(express.request) as Request, {
    headers: {
      'x-sap-destination': 'SAP',
      'x-sap-login': 'ALICE',
      'x-sap-password': 'secret',
      'x-sap-client': '100',
    },
  });
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bound = await createMCPServerForRequest(request, {
      establish: false,
    });
    try {
      await bound.handle(
        req,
        res,
        JSON.parse(Buffer.concat(chunks).toString()),
      );
    } finally {
      await bound.cleanup();
    }
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  try {
    const address = http.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing HTTP address');
    const post = async (method: string, name?: string, args: ToolArgs = {}) => {
      const response = await fetch(`http://127.0.0.1:${address.port}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          ...(name ? { params: { name, arguments: args } } : {}),
        }),
      });
      return response.text();
    };
    const listed = z
      .object({
        result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
      })
      .parse(JSON.parse(await post('tools/list')));
    expect(
      listed.result.tools.every((tool) => allowedToolNames().has(tool.name)),
    ).toBe(true);
    expect(listed.result.tools.map((tool) => tool.name)).toContain(
      'GetProgram',
    );
    const refusal = z.object({
      result: z.object({
        isError: z.literal(true),
        content: z.array(z.object({ text: z.string() })),
      }),
    });
    for (const [name, args, reason] of [
      ['GetClass', { class_name: 'ZTEST' }, 'access restrictions'],
      ['CreateProgram', createArgs, 'package_not_allowed'],
      ['GetTableContents', tableArgs, 'table_not_allowed'],
    ] as const) {
      const answer = refusal.parse(
        JSON.parse(await post('tools/call', name, args)),
      );
      expect(
        answer.result.content.map((item) => item.text).join('\n'),
      ).toContain(reason);
    }
    expect(io).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

test('read envelope recording checks the table before sending the read', async () => {
  const envelopes = createEnvelopeOwner();
  const server = new AgentReadServer(
    { connection: connection(), envelopes, logger: loggerAdapter },
    exposition,
  );
  try {
    expect((await server.call('CreateReadEnvelope', {})).isError).toBe(false);
    const listed = await server.call('ListReadEnvelopes', {});
    const handle = JSON.stringify(listed).match(
      /envelope_handle\\?":\\?"([^"\\]+)/,
    )?.[1];
    if (!handle) throw new Error('Missing envelope handle');
    const result = await server.call('GetTableContents', {
      ...tableArgs,
      envelope_handle: handle,
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('table_not_allowed');
    const denied = await server.call('GetClass', { class_name: 'ZTEST' });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toContain('GetClass');
    expect(io).not.toHaveBeenCalled();
  } finally {
    await server.close();
  }
});

test.each(['RunScript', 'WriteScript'])(
  'callStateTool refuses a denied %s even in an open session before creating a binding',
  async (name) => {
    setRestrictions({ MCP_DENY_ACTIONS: name });
    const sessions = new LongSessionRegistry(
      { ttlMs: 60_000, maxSessions: 10, maxPerUser: 10, queueLength: 2 },
      { onClose: async () => {} },
    );
    const session = sessions.open('alice', {});
    if ('refused' in session) throw new Error(session.refused);
    try {
      const result = await callStateTool(
        name,
        { script: 'return 1;' },
        {
          session,
          userId: 'alice',
          context: { connection: connection(), logger: loggerAdapter },
          policy: { allowed: new Set([name]), readsOnly: false },
        },
      );
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('access restrictions');
      expect(session.stateBindings).toBeUndefined();
      expect(io).not.toHaveBeenCalled();
    } finally {
      await sessions.close(session.userId, session.key, 'explicit');
    }
  },
);

test('a state binding script cannot call a denied tool or create in a denied package', async () => {
  setRestrictions({
    MCP_DENY_ACTIONS: 'GetClass,WriteResource,WriteScript',
    MCP_ALLOWED_PACKAGES: '$TMP',
  });
  const owner = hubScriptRunOwner();
  if (!owner) throw new Error('Script owner unavailable');
  const sessions = new LongSessionRegistry(
    { ttlMs: 60_000, maxSessions: 10, maxPerUser: 10, queueLength: 2 },
    { onClose: async () => {} },
  );
  const session = sessions.open('alice', {});
  if ('refused' in session) throw new Error(session.refused);
  const start = jest.spyOn(owner, 'start').mockImplementation(async (input) => {
    if (!('context' in input)) throw new Error('Expected exporter run context');
    const context = input.context({});
    try {
      await context.connect();
      io.mockClear();
      const signal = new AbortController().signal;
      const denied = await context.dispatch('GetClass', {}, signal);
      expect(JSON.stringify(denied)).toContain('not a tool of this channel');
      const deniedScript = await context.dispatch(
        'WriteScript',
        { script: 'return 1;' },
        signal,
      );
      expect(JSON.stringify(deniedScript)).toContain(
        'not a tool of this channel',
      );
      const disallowed = await context.dispatch(
        'CreateProgram',
        createArgs,
        signal,
      );
      expect(JSON.stringify(disallowed)).toContain('package_not_allowed');
      expect(io).not.toHaveBeenCalled();
    } finally {
      await context.dispose();
    }
    return {
      handle: 'test',
      state: 'running',
      started_at: '2026-12-07T00:00:00Z',
    };
  });
  try {
    const call = {
      session,
      userId: 'alice',
      context: { connection: connection(), logger: loggerAdapter },
      policy: {
        allowed: new Set(['GetClass', 'CreateProgram']),
        readsOnly: false,
      },
    };
    expect((await callStateTool('WriteResource', {}, call)).isError).toBe(true);
    expect(
      (await callStateTool('WriteScript', { script: 'return 1;' }, call))
        .isError,
    ).toBe(true);
    const result = await callStateTool(
      'RunScript',
      { script: 'return await mcp.call("GetClass", {});' },
      call,
    );
    expect(result.isError).not.toBe(true);
    expect(start).toHaveBeenCalled();
  } finally {
    start.mockRestore();
    await sessions.close(session.userId, session.key, 'explicit');
  }
});
