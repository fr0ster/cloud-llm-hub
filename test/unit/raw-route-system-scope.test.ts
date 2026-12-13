import type { IAbapConnection } from '@mcp-abap-adt/interfaces-adt-connection';
import { HandlerExporter } from '@mcp-abap-adt/lib/handlers';
import { getRequestContext } from '@mcp-abap-adt/lib/request-context';
import { getSystemInformation } from '@mcp-abap-adt/lib/utils';
import { buildConnectionForDestination } from '../../srv/lib/background-connection';
import { loggerAdapter } from '../../srv/lib/logger';
import { safeStop } from '../../srv/lib/request-connection';
import {
  requestSystemContextResolver,
  requestSystemContextRules,
  resolveRequestSystem,
  runWithRequestSystem,
} from '../../srv/lib/request-system-context';
import { connectionSystemType } from '../../srv/lib/system-identity-cache';

// Bootstrap logging is tested with real CAP in logging-config.test.ts.
jest.mock('../../srv/lib/logging-config', () => ({
  applyLoggingConfig: jest.fn(),
}));

jest.mock(
  '@sap/cds',
  () => ({
    __esModule: true,
    default: {
      log: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
      context: {
        user: { id: 'alice', is: (role: string) => role !== 'system-user' },
      },
    },
  }),
  { virtual: true },
);

jest.mock('../../srv/connections/destinationResolver', () => ({
  // DEST: per-user credentials (the in-scope deployments). DEST_SVC: a
  // destination with its own auth, the only way to reach a create with no
  // x-sap-login and so no responsible at all.
  resolveDestinationSapConfig: async (destinationName: string) =>
    destinationName === 'DEST_SVC'
      ? {
          destinationName,
          proxyType: 'Internet',
          authenticationType: 'BasicAuthentication',
          sapConfig: { url: 'http://sap.invalid', authType: 'basic' },
        }
      : {
          destinationName,
          proxyType: 'OnPremise',
          authenticationType: 'NoAuthentication',
          sapConfig: { url: 'http://sap.invalid', authType: 'basic' },
        },
}));

type Sent = {
  method: string;
  url: string;
  data?: Parameters<IAbapConnection['makeAdtRequest']>[0]['data'];
  responsible?: string;
};
const wire: Sent[] = [];
/**
 * When set, every POST waits here until `expected` POSTs are in flight, so
 * concurrent requests are provably inside their scopes at the same time.
 */
const overlap = {
  expected: 0,
  arrived: 0,
  release: (() => {}) as () => void,
  all: Promise.resolve() as Promise<void>,
  arm(n: number) {
    overlap.expected = n;
    overlap.arrived = 0;
    overlap.all = new Promise<void>((r) => {
      overlap.release = r;
    });
  },
};

let systemUser: string | undefined;

jest.mock('../../srv/connections/connectionFactory', () => {
  const actual = jest.requireActual('../../srv/connections/connectionFactory');
  return {
    ...actual,
    createConnection: () => ({
      connect: async () => {},
      getBaseUrl: async () => 'http://sap.invalid',
      getSessionId: () => 'session',
      setSessionType: () => {},
      makeAdtRequest: async (
        o: Parameters<IAbapConnection['makeAdtRequest']>[0],
      ) => {
        wire.push({
          method: o.method,
          url: o.url,
          data: o.data,
          responsible:
            (await getSystemInformation())?.userName ??
            getRequestContext()?.login,
        });
        if (o.url.endsWith('/systeminformation')) {
          if (!systemUser) throw { response: { status: 404 } };
          return { status: 200, headers: {}, data: { userName: systemUser } };
        }
        if (o.url.endsWith('/discovery')) {
          return {
            status: 200,
            headers: { 'content-type': 'application/atomsvc+xml' },
            data: `<app:service xmlns:app="http://www.w3.org/2007/app">
              <app:workspace><app:collection href="/sap/bc/adt/abapgit/repos"/></app:workspace>
            </app:service>`,
          };
        }
        if (overlap.expected > 0 && o.method === 'POST') {
          overlap.arrived += 1;
          if (overlap.arrived === overlap.expected) overlap.release();
          await overlap.all;
        }
        return { status: 201, statusText: 'Created', headers: {}, data: '' };
      },
    }),
  };
});

beforeEach(() => {
  wire.length = 0;
  systemUser = undefined;
});

async function callTool(
  headers: Record<string, string>,
  name: string,
  args: Record<string, string>,
) {
  const requestHeaders = { 'x-sap-password': 'secret', ...headers };
  const { connection } = await buildConnectionForDestination(
    { headers: requestHeaders },
    headers['x-sap-destination'] ?? 'DEST',
  );
  const exporter = new HandlerExporter({
    includeHighLevel: true,
    systemType: connectionSystemType(connection),
    systemContextResolver: requestSystemContextResolver,
    systemContextRules: requestSystemContextRules,
  });
  const entries = exporter.getHandlerEntries();
  try {
    const entry = entries.find(
      ({ toolDefinition }) => toolDefinition.name === name,
    );
    if (!entry) throw new Error(`Missing handler for ${name}`);
    const result = await runWithRequestSystem(
      resolveRequestSystem(requestHeaders),
      () => entry.call({ connection, logger: loggerAdapter }, args),
    );
    return { isError: result.isError, text: JSON.stringify(result) };
  } finally {
    await exporter.endSession(entries);
    await safeStop(connection);
  }
}

function createClass(headers: Record<string, string>) {
  return callTool(headers, 'CreateClass', {
    class_name: 'ZCL_SCOPE_PROBE',
    package_name: '$TMP',
  });
}

it('scopes abapGit credentials to the request and its remote', async () => {
  const remote = 'https://git.invalid/team/repo.git';
  const secured = resolveRequestSystem({
    'x-abapgit-remote': remote,
    'x-abapgit-user': 'git-user',
    'x-abapgit-token': 'git-token',
  });
  const readContext = () => Promise.resolve(getRequestContext()?.abapGitRemote);
  const [bound, anonymous] = await Promise.all([
    runWithRequestSystem(secured, readContext),
    runWithRequestSystem(resolveRequestSystem({}), readContext),
  ]);
  expect(bound).toEqual({ url: remote, user: 'git-user', token: 'git-token' });
  expect(anonymous).toBeUndefined();
});

describe('agent handlers in the request system scope', () => {
  it('the uppercased x-sap-login reaches lib as the responsible person', async () => {
    const r = await createClass({ 'x-sap-login': 'developer' });
    expect(r.isError).not.toBe(true);
    expect(r.text).not.toContain('system_context_missing');
    const post = wire.find((s) => s.method === 'POST');
    expect(post).toBeDefined();
    expect(post?.responsible).toBe('DEVELOPER');
    expect(String(post?.data)).not.toContain('adtcore:responsible=');
  });

  it.each(['onprem', 'cloud'])(
    'uses the systeminformation user for a create on %s',
    async (systemType) => {
      systemUser = 'CONNECTED';
      const r = await createClass({
        'x-sap-login': 'hint',
        'x-sap-system-type': systemType,
      });
      expect(r.text).not.toContain('system_context_missing');
      expect(wire.find((s) => s.method === 'POST')?.responsible).toBe(
        'CONNECTED',
      );
    },
  );

  it('two concurrent requests each create with their own uppercased login', async () => {
    overlap.arm(2);
    try {
      await Promise.all([
        createClass({ 'x-sap-login': 'alice' }),
        createClass({ 'x-sap-login': 'bob' }),
      ]);
    } finally {
      overlap.expected = 0;
    }
    const responsibles = wire
      .filter((s) => s.method === 'POST')
      .map((s) => s.responsible)
      .sort();
    expect(responsibles).toEqual(['ALICE', 'BOB']);
  });

  it('x-sap-responsible overrides the login', async () => {
    await createClass({
      'x-sap-login': 'developer',
      'x-sap-responsible': 'owner',
    });
    const post = wire.find((s) => s.method === 'POST');
    expect(post?.responsible).toBe('OWNER');
  });

  it('class creation leaves creator attribution to the authenticated SAP user', async () => {
    const r = await createClass({ 'x-sap-destination': 'DEST_SVC' });
    expect(r.text).not.toContain('system_context_missing');
    expect(String(wire.find((s) => s.method === 'POST')?.data)).not.toContain(
      'adtcore:responsible=',
    );
  });

  it('an invalid x-sap-system-type is refused with a 400', async () => {
    await expect(
      createClass({ 'x-sap-login': 'developer', 'x-sap-system-type': 'bogus' }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_SYSTEM_TYPE' });
    expect(wire).toHaveLength(0);
  });
});
