import type { IResourceStore } from '@mcp-abap-adt/lib/embeddable';
import type { IMcpClient } from '@mcp-abap-adt/llm-agent';
import { z } from 'zod';
import { profileToolAllowed } from '../request-session';
import { isToolDenied } from './access-restrictions';
import { resourceIdentity } from './resource-identity';
import { hubScriptRunOwner } from './script-runs';

export const resourceReadNames = ['ReadResource', 'ListResources'] as const;
const readArgs = z.object({ uri: z.string().min(1) });
const listArgs = z.object({});
function inputSchema(schema: z.ZodObject) {
  const { $schema, additionalProperties, ...parameters } = z.toJSONSchema(
    schema,
    { io: 'input' },
  );
  return parameters;
}
export const resourceReadDefinitions = [
  {
    name: 'ReadResource',
    description:
      'Reads a resource by URI, including executor tool catalogue resources.',
    inputSchema: inputSchema(readArgs),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ListResources',
    description:
      'Lists session transfers, saved resources and executor tool catalogue resources by URI.',
    inputSchema: inputSchema(listArgs),
    annotations: { readOnlyHint: true },
  },
];

export function isResourceReader(name: string): boolean {
  return resourceReadNames.some((reader) => reader === name);
}

/** A local read-only adapter over the very store used by executor scripts. */
export function resourceReadClient(
  store: () => IResourceStore | undefined = () =>
    hubScriptRunOwner()?.resources,
): IMcpClient {
  const allowed = (name: string) =>
    isResourceReader(name) && !isToolDenied(name) && profileToolAllowed(name);
  return {
    listTools: async () => ({
      ok: true,
      value: resourceReadDefinitions.filter(({ name }) => allowed(name)),
    }),
    async callTool(name, args) {
      const resources = store();
      if (!allowed(name) || !resources || !resourceIdentity(undefined))
        return {
          ok: true,
          value: {
            isError: true,
            content: 'Resource tool unavailable or forbidden.',
          },
        };
      if (name === 'ReadResource') {
        const parsed = readArgs.safeParse(args);
        if (!parsed.success)
          return {
            ok: true,
            value: { isError: true, content: 'ReadResource requires uri.' },
          };
        const record = await resources.read(undefined, parsed.data.uri);
        return record
          ? { ok: true, value: { content: JSON.stringify(record) } }
          : {
              ok: true,
              value: { isError: true, content: 'Resource not found.' },
            };
      }
      if (!listArgs.safeParse(args).success)
        return {
          ok: true,
          value: { isError: true, content: 'Invalid ListResources arguments.' },
        };
      return {
        ok: true,
        value: {
          content: JSON.stringify({
            resources: await resources.list(undefined),
          }),
        },
      };
    },
  };
}
