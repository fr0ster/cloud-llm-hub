#!/usr/bin/env node
/**
 * Exercise an SAP read through agent MCP on a running hub.
 * Set SAP_DESTINATION and the applicable credentials before running this script.
 */
const { config } = require('dotenv');

config({ quiet: true });

const { SAP_DESTINATION, SAP_LOGIN, SAP_PASSWORD, SAP_CLIENT } = process.env;
const baseUrl = process.env.TEST_BASE_URL || 'http://localhost:4004';
const auth = process.env.AUTH_HEADER || 'Basic YWxpY2U6';

async function main() {
  if (!SAP_DESTINATION) {
    console.log('Set SAP_DESTINATION to run the agent MCP connectivity test.');
    return;
  }

  const headers = {
    Authorization: auth,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'X-SAP-Destination': SAP_DESTINATION,
    ...(SAP_LOGIN ? { 'X-SAP-Login': SAP_LOGIN } : {}),
    ...(SAP_PASSWORD ? { 'X-SAP-Password': SAP_PASSWORD } : {}),
    ...(SAP_CLIENT ? { 'X-SAP-Client': SAP_CLIENT } : {}),
  };

  async function request(id, method, params, session) {
    const response = await fetch(`${baseUrl}/mcp/agent/stream/http`, {
      method: 'POST',
      headers: session ? { ...headers, 'x-clh-session': session } : headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const body = await response.json();
    if (!response.ok || body.error || body.result?.isError) {
      throw new Error(`${method} failed (HTTP ${response.status})`);
    }
    return body.result;
  }

  function readPayload(result) {
    const text = result?.content?.find((item) => item.type === 'text')?.text;
    return JSON.parse(text);
  }

  const initialized = await request(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'abap-connection-test', version: '1.0.0' },
  });
  if (!initialized?.protocolVersion)
    throw new Error('Invalid initialize response');

  const opened = await request(2, 'tools/call', {
    name: 'session_open',
    arguments: { destination: SAP_DESTINATION },
  });
  const { session } = readPayload(opened);
  if (typeof session !== 'string' || !session)
    throw new Error('session_open returned no hub session key');

  let closed;
  try {
    const result = await request(
      3,
      'tools/call',
      {
        name: 'execute_step',
        arguments: {
          task: 'Read the field names of table T000 and list them.',
        },
      },
      session,
    );
    if (!result?.content?.some((item) => item.type === 'text' && item.text)) {
      throw new Error('The SAP step returned no text');
    }
  } finally {
    closed = await request(4, 'tools/call', {
      name: 'session_close',
      arguments: { session },
    });
  }
  if (readPayload(closed).closed !== true)
    throw new Error('session_close did not confirm closure');
  console.log('Agent MCP completed the SAP step and closed the hub session.');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
