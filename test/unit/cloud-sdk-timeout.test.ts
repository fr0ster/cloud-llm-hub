/**
 * CloudSdkAbapConnection.makeAdtRequest() sets no deadline.
 *
 * A timeout here is a problem the connector creates: a long ADT request means
 * a lot of data or a loaded system, and cutting it makes the outcome
 * unpredictable. The consumer that wants a bound closes the connection itself,
 * so no `timeout` — not even the one the ADT client passes — reaches
 * executeHttpRequest, inside a critical section or out of it.
 */

import { AdtRuntimeClient } from '@mcp-abap-adt/adt-clients';
import type { AbapRequestOptions } from '@mcp-abap-adt/connection';
import type { executeHttpRequest } from '@sap-cloud-sdk/http-client';
import axios, { AxiosHeaders } from 'axios';

const mockExec = jest.fn<
  ReturnType<typeof executeHttpRequest>,
  Parameters<typeof executeHttpRequest>
>();
jest.mock('@sap-cloud-sdk/http-client', () => ({
  ...jest.requireActual<typeof import('@sap-cloud-sdk/http-client')>(
    '@sap-cloud-sdk/http-client',
  ),
  executeHttpRequest: (...args: Parameters<typeof executeHttpRequest>) =>
    mockExec(...args),
}));
jest.mock('../../srv/env-setup', () => ({}), { virtual: true });

import { CloudSdkAbapConnection } from '../../srv/connections/CloudSdkAbapConnection';
import { logger } from '../../srv/lib/logger';

function makeConn() {
  return new CloudSdkAbapConnection(
    {
      url: 'http://sap.example.com:44300',
      authType: 'basic',
      username: 'DEVELOPER',
      password: 'configured-sap-password',
      client: '600',
    },
    'S4HANA_QAS',
  );
}

function lastOpts() {
  const calls = mockExec.mock.calls;
  return calls[calls.length - 1][1] as { timeout?: number };
}

beforeEach(() => jest.clearAllMocks());

it.each(['MODIFY', 'MODIFY ENTITIES', 'A&B + 100%'])(
  'encodes raw keyword documentation query %s once through the SDK',
  async (query) => {
    const sdk = jest.requireActual<typeof import('@sap-cloud-sdk/http-client')>(
      '@sap-cloud-sdk/http-client',
    );
    const originalAdapter = axios.defaults.adapter;
    const paths: string[] = [];
    axios.defaults.adapter = async (config) => {
      paths.push(axios.getUri(config));
      return {
        config,
        data: '<html><title>Documentation</title></html>',
        headers: new AxiosHeaders(),
        status: 200,
        statusText: 'OK',
      };
    };
    mockExec.mockImplementationOnce((_destination, config, options) =>
      sdk.executeHttpRequest(
        {
          url: 'http://sap.example.com:44300',
          authentication: 'NoAuthentication',
        },
        config,
        options,
      ),
    );
    try {
      const result = await new AdtRuntimeClient(makeConn())
        .getKeywordDocumentation()
        .query({ query });
      expect(result.ok).toBe(true);
      expect(paths).toEqual([
        `http://sap.example.com:44300/sap/bc/adt/docu/abap/langu?query=${encodeURIComponent(query)}`,
      ]);
      expect(new URL(paths[0]).searchParams.get('query')).toBe(query);
    } finally {
      axios.defaults.adapter = originalAdapter;
    }
  },
);

it('admits a conditional read 304 without accepting other non-success statuses', async () => {
  const connection = makeConn();
  mockExec.mockResolvedValueOnce({
    status: 304,
    data: '',
    headers: { etag: 'test-etag' },
    request: {},
  });
  const response = await connection.makeAdtRequest({
    url: '/sap/bc/adt/oo/classes/zcl_test/source/main',
    method: 'GET',
    timeout: 0,
    headers: { 'If-None-Match': 'test-etag' },
    admitNotModified: true,
  });
  expect(response.status).toBe(304);
  const config = mockExec.mock.calls[0][1];
  expect(config?.headers).toMatchObject({ 'If-None-Match': 'test-etag' });
  const validate = config?.validateStatus;
  if (!validate) throw new Error('Missing conditional-read status admission');
  expect(validate(200)).toBe(true);
  expect(validate(304)).toBe(true);
  expect(validate(302)).toBe(false);
  expect(validate(404)).toBe(false);
  expect(mockExec).toHaveBeenCalledTimes(1);
});

it('sends a credential-bearing ADT request once, stateless and without logging its failure', async () => {
  const connection = makeConn();
  connection.setSessionType('stateful');
  mockExec.mockResolvedValueOnce({
    status: 200,
    data: '',
    headers: {
      'set-cookie': ['sap-contextid=session', 'sap-usercontext=sap-client=600'],
    },
    request: {},
  });
  await connection.makeAdtRequest({
    url: '/sap/bc/adt/discovery',
    method: 'GET',
    timeout: 0,
  });
  mockExec.mockClear();
  const refusal = Object.assign(new Error('PROVIDER_SECRET'), {
    response: { status: 403, data: 'PROVIDER_SECRET' },
  });
  mockExec.mockResolvedValueOnce({
    status: 200,
    data: '',
    headers: { 'x-csrf-token': 'csrf-token' },
    request: {},
  });
  mockExec.mockRejectedValueOnce(refusal);
  const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
  try {
    await expect(
      connection.makeAdtRequest({
        url: '/sap/bc/adt/abapgit/repos',
        method: 'POST',
        timeout: 0,
        headers: { 'X-SAP-ADT-SessionType': 'stateful' },
        noLog: true,
        noResend: true,
        stateless: true,
      }),
    ).rejects.toBe(refusal);
    expect(mockExec).toHaveBeenCalledTimes(2);
    const [, request, options] = mockExec.mock.calls[1];
    expect(request).toMatchObject({
      method: 'POST',
      maxRedirects: 0,
      headers: {
        'x-sap-adt-sessiontype': 'stateless',
        'x-csrf-token': 'csrf-token',
        Cookie: 'sap-usercontext=sap-client=600',
      },
    });
    expect(request?.headers).not.toHaveProperty('X-SAP-ADT-SessionType');
    expect(options).toEqual({ fetchCsrfToken: false });
    expect(error).not.toHaveBeenCalled();
  } finally {
    error.mockRestore();
  }
});

describe('CloudSdkAbapConnection.makeAdtRequest deadline', () => {
  const send = (conn: CloudSdkAbapConnection, timeout: number | undefined) =>
    // Older callers can omit the timeout field.
    conn.makeAdtRequest({
      url: '/sap/bc/adt/repository/informationsystem/search',
      method: 'GET',
      ...(timeout === undefined ? {} : { timeout }),
    } as AbapRequestOptions);

  beforeEach(() =>
    mockExec.mockResolvedValue({
      status: 200,
      data: '<ok/>',
      headers: {},
      request: {},
    }),
  );

  it.each([
    ['set by the caller', 90_000],
    ['0 from the ADT client', 0],
    ['omitted', undefined],
  ])('sends no timeout when it is %s', async (_label, timeout) => {
    await send(makeConn(), timeout);
    expect(mockExec).toHaveBeenCalled();
    expect(lastOpts().timeout).toBeUndefined();
  });

  it('sends none inside a critical section either', async () => {
    const conn = makeConn();
    conn.beginCriticalSection();
    await send(conn, 30_000);
    expect(lastOpts().timeout).toBeUndefined();
    conn.endCriticalSection();
  });
});

it.each(['text', 'object'] as const)(
  'forwards the full SAP %s failure and masks credentials in the full diagnostic log',
  async (format) => {
    const detail = 'SAP refused the operation. '.repeat(150);
    const tail = 'Last SAP diagnostic';
    const data =
      format === 'text'
        ? `<error>${detail}<Password>xml-secret-value</Password> configured-sap-password ${tail}</error>`
        : {
            message: detail,
            password: 'object-secret-value',
            req: { reason: tail },
          };
    const loggedBody =
      format === 'text'
        ? `<error>${detail}<Password>«redacted»</Password> [redacted] ${tail}</error>`
        : JSON.stringify({
            message: detail,
            password: '«redacted»',
            req: { reason: tail },
          });
    const forwardedBody = structuredClone(data);
    const error = Object.assign(new Error('Request failed'), {
      response: {
        status: 400,
        data,
        headers: {
          'set-cookie': 'sid=secret-cookie',
          'x-csrf-token': 'csrf-secret',
        },
      },
    });
    mockExec.mockRejectedValueOnce(error);
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      await expect(
        makeConn().makeAdtRequest({
          url: '/sap/bc/adt/discovery',
          method: 'GET',
          timeout: 0,
        }),
      ).rejects.toMatchObject({
        response: { status: 400, data: forwardedBody },
      });
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('ADT request failed'),
        expect.objectContaining({ responseData: loggedBody }),
      );
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toMatch(
        /xml-secret-value|configured-sap-password|object-secret-value|secret-cookie|csrf-secret/,
      );
    } finally {
      log.mockRestore();
    }
  },
);
