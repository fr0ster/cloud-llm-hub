import { HandlerExporter } from '@mcp-abap-adt/lib/handlers';

jest.mock('../../srv/env-setup', () => ({}));
jest.mock('../../srv/connections/destinationResolver', () => ({
  resolveDestinationSapConfig: async () => ({
    sapConfig: { url: 'http://sap', authType: 'basic' },
  }),
}));

import {
  buildEmbeddedMcpAdapter,
  destinationProfileToolCatalogue,
} from '../../srv/agent-manager';
import { effectiveProfileTools } from '../../srv/lib/agent-profile-tools';
import { resolveExposition } from '../../srv/lib/exposition';
import { RecordingMcpClient } from '../../srv/lib/recording-mcp-client';
import {
  assertToolAllowed,
  isReadOnlyTool,
} from '../../srv/lib/tool-authorization';
import { buildToolExpositionMap } from '../../srv/lib/tool-exposition-map';
import {
  runWithProfileTools,
  runWithReadOnlyTools,
} from '../../srv/request-session';

const writes = [
  'CreateInclude',
  'UpdateInclude',
  'UpdateIncludeMetadata',
  'DeleteInclude',
  'ActivateInclude',
];
const map = buildToolExpositionMap();

test('include writes follow program tools in the executor catalogue and channel', async () => {
  const catalogue = destinationProfileToolCatalogue();
  const executor = effectiveProfileTools({
    catalogue,
    grants: new Set(catalogue.map((tool) => tool.name)),
    result: 'report',
    policy: 'all',
  });
  const client = new RecordingMcpClient(await buildEmbeddedMcpAdapter('SAP'));
  await runWithProfileTools(executor, async () => {
    const result = await client.listTools();
    if (!result.ok) throw result.error;
    const listed = result.value.map((tool) => tool.name);
    for (const name of [...writes, 'CreateProgram', 'UpdateProgram']) {
      expect(listed).toContain(name);
      expect(executor.allows(name)).toBe(true);
      expect(map.get(name)).toBe('high');
      expect(() =>
        assertToolAllowed(
          name,
          map.get(name),
          resolveExposition(['MCP_Developer']),
        ),
      ).not.toThrow();
    }
  });
});

test.each([
  { result: 'report', policy: 'read-only' },
  { result: 'verdict', policy: 'all' },
] as const)(
  '$result/$policy refuses include writes and lists GetMainPrograms',
  async ({ result, policy }) => {
    const catalogue = destinationProfileToolCatalogue();
    const permissions = effectiveProfileTools({
      catalogue,
      grants: new Set(catalogue.map((tool) => tool.name)),
      result,
      policy,
    });
    const client = new RecordingMcpClient(await buildEmbeddedMcpAdapter('SAP'));
    await runWithProfileTools(permissions, async () => {
      const listed = await client.listTools();
      if (!listed.ok) throw listed.error;
      expect(listed.value.map((tool) => tool.name)).toContain(
        'GetMainPrograms',
      );
      for (const name of writes) {
        expect(permissions.allows(name)).toBe(false);
        expect(listed.value.map((tool) => tool.name)).not.toContain(name);
        expect(await client.callTool(name, {})).toMatchObject({
          ok: true,
          value: { isError: true },
        });
      }
    });
  },
);

test.each(writes)(
  '%s cannot bypass reader or checker guards with read-only hints',
  (name) => {
    expect(isReadOnlyTool(name, { readOnlyHint: true })).toBe(false);
    expect(() =>
      assertToolAllowed(name, 'readonly', resolveExposition(['MCP_Reader']), {
        readOnlyHint: true,
      }),
    ).toThrow();
    runWithReadOnlyTools(() => {
      expect(() =>
        assertToolAllowed(name, 'high', resolveExposition(['MCP_Developer']), {
          readOnlyHint: true,
        }),
      ).toThrow('read-only');
    });
  },
);

test('include writes are onprem only, main programs also cloud, and CreateProgram has no program type argument', () => {
  const entries = new HandlerExporter().getHandlerEntries();
  for (const name of writes) {
    const entry = entries.find((tool) => tool.toolDefinition.name === name);
    expect(entry?.toolDefinition.available_in).toEqual(['onprem']);
  }
  expect(
    entries.find((tool) => tool.toolDefinition.name === 'GetMainPrograms')
      ?.toolDefinition.available_in,
  ).toEqual(['onprem', 'cloud']);
  const program = entries.find(
    (tool) => tool.toolDefinition.name === 'CreateProgram',
  );
  if (!program) throw new Error('Missing CreateProgram');
  expect(program.toolDefinition.inputSchema.shape).not.toHaveProperty(
    'program_type',
  );
  expect(map.get('GetMainPrograms')).toBe('readonly');
  expect(() =>
    assertToolAllowed(
      'GetMainPrograms',
      'readonly',
      resolveExposition(['MCP_Reader']),
    ),
  ).not.toThrow();
});
