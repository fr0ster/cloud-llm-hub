import { z } from 'zod';
import type { ConnectionOptions } from '../../srv/connections/connectionFactory';
import { createConnection } from '../../srv/connections/connectionFactory';
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import { buildConnectionForDestination } from '../../srv/lib/background-connection';
import { resolveExposition } from '../../srv/lib/exposition';
import { safeStop } from '../../srv/lib/request-connection';
import { runWithProfileTools } from '../../srv/request-session';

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
  resolveDestinationSapConfig: async (
    destinationName: string,
    jwt?: string,
  ) => ({
    destinationName,
    proxyType: 'OnPremise',
    authenticationType:
      destinationName === 'PP' ? 'PrincipalPropagation' : 'NoAuthentication',
    sapConfig: {
      url: 'http://sap',
      authType: destinationName === 'PP' ? 'jwt' : 'basic',
      jwtToken: jwt,
    },
  }),
}));

import {
  buildEmbeddedMcpAdapter,
  runWithRequestConnection,
} from '../../srv/agent-manager';

const created: Array<{
  options: ConnectionOptions;
  connection: ReturnType<typeof makeConnection>;
}> = [];

function makeConnection() {
  return {
    connect: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    setSessionType() {},
    getSessionId: () => 'session',
    getBaseUrl: async () => 'http://sap.invalid',
    makeAdtRequest: jest.fn(async () => {
      throw new Error('offline');
    }),
  };
}

jest.mock('../../srv/connections/connectionFactory', () => ({
  ...jest.requireActual<
    typeof import('../../srv/connections/connectionFactory')
  >('../../srv/connections/connectionFactory'),
  createConnection: (options: ConnectionOptions) => {
    const connection = makeConnection();
    created.push({ options, connection });
    return connection;
  },
}));

beforeEach(() => {
  created.length = 0;
});

const request = (user: string) => ({
  headers: {
    'x-sap-login': user,
    'x-sap-password': `secret-${user}`,
    'x-sap-client': '600',
    authorization: `Bearer token-${user}`,
  },
});

it.each(['BASIC', 'PP'])(
  'isolates concurrent agent calls across resolver awaits (%s)',
  async (style) => {
    const adapter = await buildEmbeddedMcpAdapter(style);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let arrived = 0;
    const used: string[] = [];
    // Preserve the real exporter wrappers and groups; substitute only ADT I/O.
    const run = async (user: string) => {
      const { connection } = await buildConnectionForDestination(
        request(user),
        style,
      );
      connection.getBaseUrl = async () => {
        if (++arrived === 2) release();
        await gate;
        return 'http://sap';
      };
      connection.makeAdtRequest = async () => {
        used.push(user);
        throw new Error(`connection-${user}`);
      };
      return runWithRequestConnection(
        connection,
        () => adapter.callTool('GetClass', { class_name: 'ZCL_TEST' }),
        undefined,
        ['readonly', 'high', 'search', 'system'],
      );
    };
    await Promise.all([run('ALICE'), run('BOB')]);
    expect(used).toContain('ALICE');
    expect(used).toContain('BOB');
    await Promise.all(created.map(({ connection }) => safeStop(connection)));
    for (const { options } of created) {
      expect(options.destinationName).toBe(style);
      expect(options.sapConfig.client).toBe('600');
    }
    const configs = created.map(({ options }) => options.sapConfig);
    if (style === 'PP') {
      expect(configs.map((config) => config.jwtToken)).toEqual([
        'token-ALICE',
        'token-BOB',
      ]);
      expect(configs.every((config) => config.username === undefined)).toBe(
        true,
      );
    } else {
      expect(configs.map((config) => config.username)).toEqual([
        'ALICE',
        'BOB',
      ]);
    }
  },
);

it.each(['RuntimeRunClass', 'RuntimeRunProgram'])(
  'refuses agent background execution for %s',
  async (name) => {
    const adapter = await buildEmbeddedMcpAdapter('BASIC');
    const listed = await adapter.listTools();
    expect(listed.ok).toBe(true);
    if (listed.ok)
      expect(
        listed.value.find((t) => t.name === name)?.inputSchema?.properties,
      ).not.toHaveProperty('background');
    const result = await runWithRequestConnection(
      createConnection({
        sapConfig: { url: 'http://sap.invalid', authType: 'basic' },
        destinationName: 'DEST',
      }),
      () => adapter.callTool(name, { background: true }),
      undefined,
      ['readonly', 'high', 'search', 'system'],
    );
    expect(JSON.stringify(result)).toContain('background_runs_unavailable');
  },
);

it('the reader role refuses embedded write and execution calls before SAP I/O', async () => {
  const adapter = await buildEmbeddedMcpAdapter('BASIC');
  const { connection } = await buildConnectionForDestination(
    request('ALICE'),
    'BASIC',
  );
  const reader = resolveExposition(['MCP_Reader']);
  const denied = [
    'RuntimeRunClass',
    'RuntimeRunProgram',
    'RuntimeCreateProfilerTraceParameters',
    'DiscardBackgroundRun',
    'CreateClass',
    'CreateInclude',
    'UpdateInclude',
    'UpdateIncludeMetadata',
    'DeleteInclude',
    'ActivateInclude',
  ];
  const listing = await adapter.listTools();
  if (!listing.ok) throw listing.error;
  const listed = new Set(listing.value.map((tool) => tool.name));
  expect(listed.has('GetClass')).toBe(true);
  const io = created[0].connection.makeAdtRequest;
  io.mockClear();
  const guarded = denied.filter((name) => listed.has(name));
  expect(guarded).toContain('CreateClass');
  expect(guarded).toContain('RuntimeRunClass');
  for (const name of guarded) {
    const result = await runWithRequestConnection(
      connection,
      () => adapter.callTool(name, {}),
      undefined,
      reader,
    );
    expect(result).toMatchObject({ ok: true, value: { isError: true } });
  }
  expect(io).not.toHaveBeenCalled();
  await safeStop(connection);
});

it('agent envelopes are recorded inside a request and retired before the next request', async () => {
  const adapter = await buildEmbeddedMcpAdapter('BASIC');
  const { connection } = await buildConnectionForDestination(
    request('ALICE'),
    'BASIC',
  );
  const reader = resolveExposition(['MCP_Reader']);
  const withinRequest = <T>(run: () => Promise<T>) =>
    runWithRequestConnection(connection, run, undefined, reader);
  try {
    const handle = await withinRequest(async () => {
      const opened = await adapter.callTool('CreateReadEnvelope', {});
      if (!opened.ok) throw opened.error;
      expect(opened.value.isError).toBe(false);
      const [{ text }] = z
        .array(z.object({ text: z.string() }))
        .parse(opened.value.content);
      const { envelope_handle } = z
        .object({ envelope_handle: z.string() })
        .parse(JSON.parse(text));
      expect(
        JSON.stringify(await adapter.callTool('ListReadEnvelopes', {})),
      ).toContain(envelope_handle);
      const recorded = await adapter.callTool('GetClass', {
        class_name: 'ZCL_TEST',
        envelope_handle,
      });
      expect(recorded).toMatchObject({ ok: true, value: { isError: false } });
      expect(JSON.stringify(recorded)).toContain(envelope_handle);
      return envelope_handle;
    });
    const listing = await withinRequest(() =>
      adapter.callTool('ListReadEnvelopes', {}),
    );
    expect(listing).toMatchObject({ ok: true, value: { isError: false } });
    expect(JSON.stringify(listing)).not.toContain(handle);
  } finally {
    await safeStop(connection);
  }
});

it('agent GetTableContents finishes on its request connection', async () => {
  const adapter = await buildEmbeddedMcpAdapter('BASIC');
  const io = jest.fn(async () => {
    await new Promise((r) => setTimeout(r, 20));
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      data: '<dataPreview:tableData xmlns:dataPreview="http://www.sap.com/adt/dataPreview"><totalRows>0</totalRows></dataPreview:tableData>',
      config: {},
      request: {},
    };
  });
  const connection = {
    connect: async () => {},
    getBaseUrl: async () => 'http://sap',
    getSessionId: () => null,
    setSessionType() {},
    makeAdtRequest: io,
  };
  const result = await runWithRequestConnection(
    connection,
    () =>
      adapter.callTool('GetTableContents', {
        table_name: 'T000',
        max_rows: 10,
        detail: 'raw',
      }),
    undefined,
    ['readonly', 'search', 'system'],
  );
  expect(io).toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain('fresh_connection_unavailable');
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.value.isError).toBe(false);
});

it('does not advertise agent timeouts or dedicated sessions', async () => {
  const adapter = await buildEmbeddedMcpAdapter('BASIC');
  const listed = await adapter.listTools();
  expect(listed.ok).toBe(true);
  if (!listed.ok) throw new Error('tool listing failed');
  for (const tool of listed.value) {
    expect(tool.inputSchema?.properties).not.toHaveProperty('timeout');
    expect(tool.description).not.toContain('Optional timeout');
    expect(tool.description).not.toContain(
      'Runs on an ABAP session of its own',
    );
  }
});

it.each([1, 0, null, '1'])(
  'rejects explicit agent timeout %p before ADT execution',
  async (timeout) => {
    const adapter = await buildEmbeddedMcpAdapter('BASIC');
    const connection = makeConnection();
    const io = connection.makeAdtRequest;
    const result = await runWithRequestConnection(
      connection,
      () =>
        adapter.callTool('GetTableContents', {
          table_name: 'T000',
          max_rows: 10,
          timeout,
        }),
      undefined,
      ['readonly', 'search', 'system'],
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('agent_timeout_unavailable');
    expect(io).not.toHaveBeenCalled();
  },
);

it('retrieval query label arrays contain no duplicates', () => {
  const queries = require('../../tools/tool-rag-queries.json');
  function check(value: unknown): void {
    if (Array.isArray(value)) {
      if (value.every((item) => typeof item === 'string'))
        expect(new Set(value).size).toBe(value.length);
      else value.forEach(check);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(check);
    }
  }
  check(queries);
});

it('profile embedded definitions and forged SAP/cloud calls share the execution guard', async () => {
  const adapter = await buildEmbeddedMcpAdapter('BASIC');
  await runWithProfileTools(
    new AgentToolPermissions(['GetClass']),
    async () => {
      const listed = await adapter.listTools();
      expect(listed.ok && listed.value.map((tool) => tool.name)).toEqual([
        'GetClass',
      ]);
      for (const name of ['CreateClass', 'GetDumpSection', 'RuntimeRunClass']) {
        expect(JSON.stringify(await adapter.callTool(name, {}))).toContain(
          'forbids',
        );
      }
    },
  );
  expect(created).toEqual([]);
});
