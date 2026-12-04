import { ScriptRunOwner } from '@mcp-abap-adt/lib/embeddable';
import {
  InMemoryScriptRuns,
  launchConfiguration,
  scriptRunner,
  scriptRunsSupported,
} from '@mcp-abap-adt/script-runs';
import type { ExpositionLevel } from './exposition';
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

/**
 * Whose a run is: the hub user. A technical client (client credentials)
 * runs as CAP's shared `system` id, so it gets no principal and the library
 * refuses its runs (`script_owner_unknown`): no client reads another's run.
 */
export function scriptRunPrincipalOf(
  userId: string | undefined,
  technical: boolean,
): string | undefined {
  if (technical || !userId || userId === 'anonymous') return undefined;
  return userId;
}

/**
 * Which script-run tools a caller's roles get: a role that changes the
 * system runs scripts over every tool it has; a read-only role's scripts
 * reach only its read tools (the library's `-ro` semantics).
 */
export function scriptRunScope(
  exposition: readonly ExpositionLevel[],
): 'all' | 'reads' {
  return exposition.includes('high') ? 'all' : 'reads';
}

/** The script tools; a script calls none of them. */
export const SCRIPT_RUN_TOOLS = ['RunScript', 'GetScriptRun', 'StopScript'];

export function isScriptRunTool(name: string): boolean {
  return SCRIPT_RUN_TOOLS.includes(name);
}
