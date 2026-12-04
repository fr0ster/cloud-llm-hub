/**
 * TEMPORARY(script-runs-handler-exporter): the script-run tools on the agent
 * channels, as `@mcp-abap-adt/lib` lists them (srv/script-run-tools.json,
 * tools/generate-script-run-tools.ts). Listed only where the process can run
 * scripts. On the agent channels a script reaches only the caller's read
 * tools (agent-script-server.ts), so all three are read tools, listed with
 * every role's reads, like the library's read-only sets. Delete with
 * srv/lib/agent-script-server.ts once `HandlerExporter` serves script runs.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ToolDocInput } from '../agent-manager';
import { hubScriptRunOwner } from './script-runs';

const definitionSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.custom<Tool['inputSchema']>(
    (value) => typeof value === 'object' && value !== null,
  ),
});
const definitions = z
  .array(definitionSchema)
  .parse(
    JSON.parse(
      readFileSync(join(__dirname, '..', 'script-run-tools.json'), 'utf8'),
    ),
  );

export const SCRIPT_RUN_TOOL_DOCS: ToolDocInput[] = definitions.map(
  (definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    annotations: { readOnlyHint: true },
  }),
);

/** With every role's read tools. */
export const SCRIPT_RUN_TOOL_EXPOSITIONS: Record<string, string> = {
  RunScript: 'readonly',
  GetScriptRun: 'readonly',
  StopScript: 'readonly',
};

/** The script-run tools this process lists: none where scripts cannot run. */
export function scriptRunToolDocs(): ToolDocInput[] {
  return hubScriptRunOwner() ? SCRIPT_RUN_TOOL_DOCS : [];
}
