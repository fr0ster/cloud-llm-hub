/**
 * TEMPORARY(script-runs-handler-exporter): writes srv/script-run-tools.json,
 * the script-run tools (RunScript, GetScriptRun, StopScript) exactly as
 * `@mcp-abap-adt/lib` lists them, for the agent channels' tool list and the
 * tool corpus. `HandlerExporter` does not serve them yet and the library
 * exports no static definition, so they are read from a library server once
 * per upgrade. Delete with srv/lib/agent-script-server.ts.
 *
 * Usage: npx tsx tools/generate-script-run-tools.ts  (Node 22.13 or later)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { noConnectionContext } from '@mcp-abap-adt/lib/handlers';
import { AgentScriptServer } from '../srv/lib/agent-script-server';

const OUTPUT = path.resolve(__dirname, '../srv/script-run-tools.json');

async function main() {
  const server = new AgentScriptServer(
    noConnectionContext(),
    ['readonly', 'search', 'system', 'high'],
    'generator',
  );
  try {
    const tools = await server.tools();
    if (tools.length !== 3)
      throw new Error(`Expected 3 script-run tools, got ${tools.length}`);
    fs.writeFileSync(OUTPUT, `${JSON.stringify(tools, null, 2)}\n`);
    console.log(`Wrote ${tools.map((tool) => tool.name).join(', ')}`);
  } finally {
    await server.close();
  }
}

main().then(
  () => process.exit(0),
  (error: Error) => {
    console.error(error.message);
    process.exit(1);
  },
);
