import { ScriptRunOwner } from '@mcp-abap-adt/lib/embeddable';
import {
  HandlerExporter,
  noConnectionContext,
  ScriptRunHandlersGroup,
} from '@mcp-abap-adt/lib/handlers';
import { InMemoryScriptRuns } from '@mcp-abap-adt/script-runs';
import { HubResourceStore } from './hub-resource-store';

let names: ReadonlySet<string> | undefined;

/** Enumerate the public metadata once, without launching a script or a child. */
export function stateToolNames(): ReadonlySet<string> {
  if (names) return names;
  const owner = new ScriptRunOwner({
    resources: new HubResourceStore(),
    store: new InMemoryScriptRuns(),
    runner: {
      launch() {
        throw new Error('Tool name probe cannot launch scripts');
      },
      readMessage: () => undefined,
    },
  });
  const exporter = new HandlerExporter({
    scriptRuns: {
      owner,
      tools: { admit: () => ({ allowed: false, words: 'Tool name probe' }) },
    },
  });
  const entries = exporter.getHandlerEntries();
  try {
    names = new Set([
      ...entries
        .filter((entry) => entry.scriptResource === true)
        .map((entry) => entry.toolDefinition.name),
      ...new ScriptRunHandlersGroup(noConnectionContext())
        .getHandlers()
        .map((entry) => entry.toolDefinition.name),
    ]);
    return names;
  } finally {
    void exporter.endSession(entries);
  }
}
