import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

interface DestinationConfig {
  mcpConnection: { endpoint: string; definition: object };
  abapConnection: {
    mode: string;
    destination: { name: string };
    systemType?: string;
    client?: string;
    auth?: { type: string; username: string; password: string };
  };
}

const tool = require('../../tools/update-cline-connection.js') as {
  buildConnectionConfigFromNewSchema: (
    raw: DestinationConfig,
    name: string,
  ) => { sap?: { systemType?: string; destinationName: string } };
  convertDefinitionToClineConnection: (definition: object) => { type: string };
  handleSapConfiguration: (
    config: object,
    state: { headers: Record<string, string> },
    context: object,
    options: { scope: string; connection: string },
  ) => Promise<string[]>;
  TEMPLATE_RENDERERS: Record<string, () => string>;
};

const example = 'docs/templates/mcp-config/cloud-destination.yaml';

test.each([
  ['generated', () => tool.TEMPLATE_RENDERERS['cloud-destination']()],
  ['checked-in', () => readFileSync(example, 'utf8')],
] as const)(
  'uses the agent endpoint and a named destination in the %s template',
  (_name, render) => {
    const raw = yaml.load(render()) as DestinationConfig;
    const { endpoint, definition } = raw.mcpConnection;
    expect(new URL(endpoint.replace(/<[^>]+>/, 'host')).pathname).toBe(
      '/mcp/agent/stream/http',
    );
    expect(
      tool.convertDefinitionToClineConnection({ ...definition, endpoint }).type,
    ).toBe('streamableHttp');
    expect(tool.buildConnectionConfigFromNewSchema(raw, 'sap-dev').sap).toEqual(
      {
        mode: 'destination',
        destinationName: 'SAP_ABAP_DEST',
      },
    );
  },
);

function apply(config: object, headers: Record<string, string>) {
  return tool.handleSapConfiguration(
    config,
    { headers },
    {},
    {
      scope: 'all',
      connection: 'sap-dev',
    },
  );
}

it('sets destination overrides and clears legacy headers in existing settings', async () => {
  const raw = yaml.load(
    tool.TEMPLATE_RENDERERS['cloud-destination'](),
  ) as DestinationConfig;
  raw.abapConnection.systemType = ' Cloud ';
  raw.abapConnection.client = '100';
  raw.abapConnection.auth = {
    type: 'basic',
    username: 'developer',
    password: 'secret',
  };
  const headers = {
    Authorization: 'Bearer hub-token',
    'X-SAP-URL': 'https://sap.example.invalid',
    'x-sap-auth-type': 'jwt',
    'x-sap-jwt-token': 'old',
    'x-sap-username': 'old',
  };
  await apply(tool.buildConnectionConfigFromNewSchema(raw, 'sap-dev'), headers);
  expect(headers).toEqual({
    Authorization: 'Bearer hub-token',
    'x-sap-destination': 'SAP_ABAP_DEST',
    'x-sap-system-type': 'cloud',
    'x-sap-client': '100',
    'x-sap-login': 'developer',
    'x-sap-password': 'secret',
  });
});

it('uses the destination system type when no request override is set', async () => {
  const headers = { 'x-sap-system-type': 'cloud' };
  await apply({ sap: { destinationName: 'SAP_DEV' } }, headers);
  expect(headers).toEqual({ 'x-sap-destination': 'SAP_DEV' });
});

it('rejects an invalid SAP system type', async () => {
  await expect(
    apply({ sap: { destinationName: 'SAP_DEV', systemType: 'bogus' } }, {}),
  ).rejects.toThrow(/Unsupported SAP system type "bogus"/);
});

it('requires a named destination for SAP configuration', async () => {
  await expect(apply({ sap: { destinationName: '' } }, {})).rejects.toThrow(
    /sap.destination.name/,
  );
});
