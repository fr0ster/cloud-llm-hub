import type { JSONRPCRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

const baseUrl = process.env.TEST_BASE_URL;
const describeIfConfigured = baseUrl ? describe : describe.skip;
const toolList = z.object({
  result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
});

function request(user: string | undefined, message: JSONRPCRequest) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(user
      ? { Authorization: `Basic ${Buffer.from(`${user}:`).toString('base64')}` }
      : {}),
  };
  return fetch(`${baseUrl}/mcp/agent/stream/http`, {
    method: 'POST',
    headers,
    body: JSON.stringify(message),
  });
}

function listTools(user?: string) {
  return request(user, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
}

describeIfConfigured('Agent MCP role exposition with development auth', () => {
  test('negotiates MCP without allocating a transport session', async () => {
    const response = await request('carol', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'role-exposition-test', version: '1.0.0' },
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.has('mcp-session-id')).toBe(false);
    expect(await response.json()).toMatchObject({
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'cloud-llm-hub-agent' },
      },
    });
  });

  test.each([
    { user: 'alice', admin: true },
    { user: 'bob', admin: false },
    { user: 'carol', admin: false },
    { user: 'dave', admin: false },
  ])('$user can discover agent tools', async ({ user, admin }) => {
    const response = await listTools(user);
    expect(response.status).toBe(200);
    const { result } = toolList.parse(await response.json());
    const names = result.tools.map(({ name }) => name);
    expect(names).toEqual(
      expect.arrayContaining([
        'list_destinations',
        'execute_step',
        'session_open',
        'session_close',
      ]),
    );
    expect(names.includes('session_set_models')).toBe(admin);
  });

  test('a caller without credentials cannot discover agent tools', async () => {
    const response = await listTools();
    expect([401, 403]).toContain(response.status);
    expect(await response.json()).toMatchObject({
      error: response.status === 401 ? 'Unauthorized' : 'Forbidden',
    });
  });
});
