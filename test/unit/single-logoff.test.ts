// Bootstrap logging is tested with real CAP in logging-config.test.ts.
jest.mock('../../srv/lib/logging-config', () => ({
  applyLoggingConfig: jest.fn(),
}));

jest.mock('@sap-cloud-sdk/http-client', () => ({
  executeHttpRequest: jest.fn(),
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
  resolveDestinationSapConfig: async (destinationName: string) => ({
    destinationName,
    proxyType: 'Internet',
    authenticationType: 'NoAuthentication',
    sapConfig: { url: 'https://example', authType: 'basic', client: '100' },
  }),
}));

import { executeHttpRequest } from '@sap-cloud-sdk/http-client';
import { CloudSdkAbapConnection } from '../../srv/connections/CloudSdkAbapConnection';
import { buildConnectionForDestination } from '../../srv/lib/background-connection';
import { safeStop } from '../../srv/lib/request-connection';
import { releaseRequestConnection } from '../../srv/lib/session-connection';

const mockExec = executeHttpRequest as jest.Mock;
const logoffs = () =>
  mockExec.mock.calls.filter((c) =>
    String(c[1]?.url ?? '').includes('/sap/public/bc/icf/logoff'),
  ).length;

beforeEach(() => {
  mockExec.mockReset();
  // An on-premise answer: the logon is the establishing call and a real
  // SAP_SESSIONID arrives with it.
  mockExec.mockImplementation(async () => ({
    status: 200,
    data: '',
    headers: {
      'x-csrf-token': 'csrf',
      'set-cookie': [
        'sap-XSRF_DEV_100=abc; path=/',
        'SAP_SESSIONID_DEV_100=SERVER_ISSUED; path=/',
      ],
    },
  }));
});

it('CloudSdkAbapConnection: concurrent closeSession calls send one logoff', async () => {
  const c = new CloudSdkAbapConnection(
    { url: 'https://example', authType: 'basic', client: '100' },
    'DEST',
  );
  await c.connect();
  await Promise.all([c.closeSession(), c.closeSession(), safeStop(c)]);
  expect(logoffs()).toBe(1);
  // A later call finds no session left and sends nothing.
  await c.closeSession();
  expect(logoffs()).toBe(1);
});

it('concurrent releases of an agent connection send one logoff', async () => {
  const r = await buildConnectionForDestination(
    {
      headers: {
        'x-sap-destination': 'DEST',
        'x-sap-login': 'developer',
        'x-sap-password': 'secret',
      },
    },
    'DEST',
  );
  expect(r.connection).toBeInstanceOf(CloudSdkAbapConnection);
  await Promise.all([
    releaseRequestConnection(r.connection),
    releaseRequestConnection(r.connection),
  ]);
  expect(logoffs()).toBe(1);
});

const get = (c: CloudSdkAbapConnection) =>
  c.makeAdtRequest({
    url: '/sap/bc/adt/discovery',
    method: 'GET',
    timeout: 5000,
  });

it('a session reopened after a completed closeSession gets its own logoff', async () => {
  const c = new CloudSdkAbapConnection(
    { url: 'https://example', authType: 'basic', client: '100' },
    'DEST',
  );
  await c.connect();
  await c.closeSession();
  expect(logoffs()).toBe(1);
  // closeSession alone does not end the connection: a new request reopens a
  // session, and the next close must give that one back too.
  await get(c);
  await c.closeSession();
  expect(logoffs()).toBe(2);
});

describe('after the teardown (safeStop → close) nothing reopens a session', () => {
  const conn = () =>
    new CloudSdkAbapConnection(
      { url: 'https://example', authType: 'basic', client: '100' },
      'DEST',
    );

  it('an early client abort: the handler reaching SAP afterwards is refused, nothing is sent', async () => {
    const connection = conn();
    await safeStop(connection);
    const sent = mockExec.mock.calls.length;
    await expect(
      connection.makeAdtRequest({
        url: '/sap/bc/adt/discovery',
        method: 'GET',
        timeout: 5000,
      }),
    ).rejects.toThrow(/is closed/);
    await expect(connection.connect()).rejects.toThrow(/is closed/);
    expect(mockExec.mock.calls.length).toBe(sent);
    await safeStop(connection);
    expect(logoffs()).toBe(0);
  });

  it('a request inside an open section still runs; the logoff follows the section', async () => {
    const c = conn();
    await c.connect();
    c.beginCriticalSection();
    const stop = safeStop(c);
    await new Promise((r) => setTimeout(r, 20));
    await expect(get(c)).resolves.toBeDefined(); // e.g. the chain's UNLOCK
    expect(logoffs()).toBe(0);
    c.endCriticalSection();
    await stop;
    expect(logoffs()).toBe(1);
    await expect(get(c)).rejects.toThrow(/is closed/);
  });
});
