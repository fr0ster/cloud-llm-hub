import { HandlerExporter } from '@mcp-abap-adt/lib/handlers';
import { createConnection } from '../../srv/connections/connectionFactory';
import { resolveExposition } from '../../srv/lib/exposition';
import { outageFromToolResult } from '../../srv/lib/mcp-outage';
import { rawHandlerRegistry } from '../../srv/lib/raw-handler-registry';
import { isReadOnlyTool } from '../../srv/lib/tool-authorization';
import { buildToolExpositionMap } from '../../srv/lib/tool-exposition-map';
import { isWriteTool } from '../../srv/lib/write-guardrail';

it('reader receives GetClass with part and developer receives one copy', () => {
  const map = buildToolExpositionMap();
  expect(map.get('GetClass')).toBe('readonly');
  expect(resolveExposition(['MCP_Reader'])).toContain(map.get('GetClass'));
  for (const includeHighLevel of [false, true]) {
    const entries = new HandlerExporter({
      includeHighLevel,
    }).getHandlerEntries();
    const reads = entries.filter((e) => e.toolDefinition.name === 'GetClass');
    expect(reads).toHaveLength(1);
    expect(reads[0].toolDefinition.inputSchema.shape).toHaveProperty('part');
    expect(entries.some((e) => e.toolDefinition.name === 'SessionOpen')).toBe(
      false,
    );
  }
});

it.each([
  'UpdatePackage',
  'DeletePackage',
  'SortAndCompressTransportTask',
  'MoveTransportObjects',
  'DiscardBackgroundRun',
])('%s is a write for both guards', (name) => {
  expect(isWriteTool(name)).toBe(true);
  expect(isReadOnlyTool(name, { readOnlyHint: true })).toBe(false);
  expect(buildToolExpositionMap().get(name)).toBe('high');
});

it.each(['RuntimeRunClass', 'RuntimeRunProgram'])(
  '%s remains execution despite read-only hints',
  (name) => {
    expect(isReadOnlyTool(name, { readOnlyHint: true })).toBe(false);
  },
);

it('classifies the automatically composed background-run readers', () => {
  const map = buildToolExpositionMap();
  expect(map.get('GetBackgroundRun')).toBe('readonly');
  expect(map.get('ListBackgroundRuns')).toBe('readonly');
});

it.each(['tunnel_timeout', 'no_scc_registration'])(
  'v20 ADT failure rendering preserves [%s]',
  async (status) => {
    const connection = createConnection({
      sapConfig: { url: 'http://sap', authType: 'basic' },
      destinationName: 'SAP_DEV',
    });
    connection.getBaseUrl = async () => 'http://sap';
    Object.assign(connection, { isConnected: () => true });
    connection.makeAdtRequest = async () => {
      throw new Error(`network failed [${status}]`);
    };
    const context = { connection };
    const entry = new HandlerExporter({ systemType: 'onprem' })
      .getHandlerEntries()
      .find((e) => e.toolDefinition.name === 'GetClass');
    if (!entry) throw new Error('GetClass missing');
    const args = { class_name: 'ZCL_X' };
    const result = await entry.call(context, args);
    expect(JSON.stringify(result)).toContain('connection');
    expect(outageFromToolResult(result, 'SAP')?.status).toBe(status);
  },
);

it('authentication_failed without an outage tag remains a credential error', () => {
  expect(
    outageFromToolResult(
      {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: 'authentication_failed',
              message: 'Credentials refused',
            }),
          },
        ],
      },
      'SAP',
    ),
  ).toBeUndefined();
});

it.each(['client_threw', 'authentication_failed'])(
  '%s structured failure retains outage classification',
  (error) => {
    for (const status of ['tunnel_timeout', 'no_scc_registration']) {
      const result = {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error,
              message: `Request failed [${status}]`,
              raw_body: `SAP proxy [${status}]`,
            }),
          },
        ],
      };
      expect(outageFromToolResult(result, 'SAP')?.status).toBe(status);
    }
  },
);
