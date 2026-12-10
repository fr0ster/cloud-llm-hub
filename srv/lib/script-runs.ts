import { ScriptRunOwner } from '@mcp-abap-adt/lib/embeddable';
import {
  InMemoryScriptRuns,
  launchConfiguration,
  scriptRunner,
  scriptRunsSupported,
} from '@mcp-abap-adt/script-runs';
import { HubResourceStore } from './hub-resource-store';
import { logger } from './logger';

/**
 * The process's one owner of script runs (`@mcp-abap-adt/lib` 26.2): every
 * server instance and agent request gets the same one, so a run started on
 * one is read and stopped on another. Undefined where Node cannot launch the
 * runner (before 22.13): then no script tool is listed anywhere.
 */
let owner: ScriptRunOwner | undefined;
let resolved = false;
let closed = false;

/**
 * The library's owner, refusing every start once the hub's shutdown began:
 * an instance built before it (a plain MCP request the shutdown does not
 * drain) still holds the owner, and its start must not launch a child after
 * the last kill.
 */
class HubScriptRunOwner extends ScriptRunOwner {
  override async start(
    input: Parameters<ScriptRunOwner['start']>[0],
  ): ReturnType<ScriptRunOwner['start']> {
    if (closed) return { refused: 'shutdown' };
    return super.start(input);
  }
}

function createOwner(): ScriptRunOwner | undefined {
  if (!scriptRunsSupported()) return undefined;
  try {
    return new HubScriptRunOwner({
      store: new InMemoryScriptRuns({ prefix: 'clh-' }),
      // The hub resource scopes: a script and the session tools share access.
      resources: new HubResourceStore(),
      runner: scriptRunner(launchConfiguration()),
    });
  } catch {
    // The runner's packages could not be resolved: no script tools.
    return undefined;
  }
}

export function hubScriptRunOwner(): ScriptRunOwner | undefined {
  // From the shutdown's start no instance gets the owner: no new run.
  if (closed) return undefined;
  if (!resolved) {
    resolved = true;
    owner = createOwner();
    if (!owner)
      logger.warn(
        'Script runs are unavailable: Node 22.13 or later runs them; no script tool is listed.',
      );
  }
  return owner;
}

/**
 * The hub's shutdown: no new run from here, every run stopped and every child
 * killed. Called at the shutdown's start and again once the running requests
 * drained, which kills a run a start already under way launched meanwhile.
 */
export function killScriptRuns(): void {
  closed = true;
  owner?.killAll();
}
