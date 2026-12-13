import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ResourceRecord } from '@mcp-abap-adt/lib/embeddable';
import { z } from 'zod';
import type { ToolDocInput } from '../agent-manager';
import type { ResourceIdentity } from './resource-identity';

export const toolClass = z.enum([
  'search',
  'read',
  'data',
  'change',
  'quality',
  'transport',
  'runtime',
  'scripts',
]);
export const toolClasses = z
  .record(z.string(), toolClass)
  .parse(
    JSON.parse(readFileSync(join(__dirname, '../tool-classes.json'), 'utf8')),
  );
export const toolCatalogueMode = z.enum(['split', 'single', 'off']);
export type ToolCatalogueMode = z.infer<typeof toolCatalogueMode>;

export const toolCataloguePrefix = 'mcp-abap://tools/';

const headings: Record<z.infer<typeof toolClass>, string> = {
  search: 'Find objects, dependencies, packages and lists.',
  read: 'Read sources, outlines and metadata.',
  data: 'Read table contents and query data.',
  change: 'Create, update or delete objects and records.',
  quality: 'Activate objects, check syntax and work with tests and ATC.',
  transport: 'Read and manage transports and tasks.',
  runtime: 'Inspect runtime diagnostics, logs and traces.',
  scripts: 'Run scripts and manage session resources and read envelopes.',
};

export interface CatalogueTool {
  name: string;
  description?: string;
  required: readonly string[];
  className: string;
}

export function requiredArguments(
  schema: ToolDocInput['inputSchema'],
): string[] {
  return (
    z.object({ required: z.array(z.string()).optional() }).safeParse(schema)
      .data?.required ?? []
  );
}

function purpose(description = ''): string {
  const text = description
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.split(/(?<=[.!?])\s/)[0] || 'No description provided.';
}

export function catalogueResources(
  tools: readonly CatalogueTool[],
  mode: ToolCatalogueMode,
): ResourceRecord[] {
  if (mode === 'off') return [];
  const sections = new Map<string, string[]>();
  for (const tool of tools) {
    const lines = sections.get(tool.className) ?? [];
    lines.push(
      `${tool.name} — ${purpose(tool.description)} — required: ${tool.required.join(', ') || 'none'}`,
    );
    sections.set(tool.className, lines);
  }
  const markdown = [...sections]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([name, lines]) =>
        [
          name,
          `## ${name}: ${toolClass.safeParse(name).success ? headings[toolClass.parse(name)] : 'Tools from this MCP server.'}\n\n${lines.sort().join('\n')}\n`,
        ] as const,
    );
  const resources =
    mode === 'single'
      ? ([['all', markdown.map(([, text]) => text).join('\n')]] as const)
      : markdown;
  return resources.map(([name, text]) => ({
    uri: toolCataloguePrefix + name,
    kind: 'transfer',
    scope: 'tools',
    mime_type: 'text/markdown',
    bytes: Buffer.byteLength(text),
    text,
  }));
}

export type CatalogueResolver = (
  identity: ResourceIdentity,
) => Promise<ResourceRecord[]>;
let resolveCatalogue: CatalogueResolver = async () => [];

/** The agent manager supplies the same permissions and metadata as its workers. */
export function configureToolCatalogue(resolver: CatalogueResolver): void {
  resolveCatalogue = resolver;
}

export function executorToolResources(
  identity: ResourceIdentity,
): Promise<ResourceRecord[]> {
  return resolveCatalogue(identity);
}
