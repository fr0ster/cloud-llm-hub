/**
 * The tool → exposition-group map: the table every role check is made of.
 *
 * Built from the upstream handler groups, then corrected where those groups do
 * not match the boundary we actually enforce. The upstream split is by API
 * LEVEL; ours is by EFFECT (does the tool change anything). They agree for most
 * tools, which is why the groups are the starting point rather than a hand
 * list — but where they disagree, the overrides win.
 *
 * Extracted from `agent-manager` so it can be exercised without booting CAP:
 * the map is a security artefact and needs tests of its own.
 */

import {
  abapGitReadEntries,
  abapGitWriteEntries,
  BackgroundRunHandlersGroup,
  HighLevelHandlersGroup,
  noConnectionContext,
  ReadOnlyHandlersGroup,
  RuntimeRunHandlersGroup,
  SearchHandlersGroup,
  SystemHandlersGroup,
} from '@mcp-abap-adt/lib/handlers';
import { AdditionalReadHandlersGroup } from './additional-read-handlers';
import type { ExpositionLevel } from './exposition';
import { SYSTEM_TOOLS_THAT_WRITE } from './exposition';
import { stateToolNames } from './state-tool-names';

/** Minimal logger the handler groups need to be constructed. */
export interface QuietLogger {
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
  debug(...a: unknown[]): void;
}

const NOOP_LOGGER: QuietLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

/** The upstream groups, in the order that decides ties. */
export const HANDLER_GROUPS: readonly ExpositionLevel[] = [
  'readonly',
  'high',
  'search',
  'system',
] as const;

export const DATA_TOOL_EXPOSITIONS: ReadonlyMap<string, ExpositionLevel> =
  new Map([
    ['GetTableContents', 'readonly'],
    ['GetSqlQuery', 'system'],
  ]);

/**
 * Build the map. Pure: no network, no connection — the groups are constructed
 * with a placeholder connection purely to enumerate their tool names.
 *
 * A tool present in several groups keeps the FIRST group that claimed it, which
 * is why {@link HANDLER_GROUPS} order matters.
 */
export function buildToolExpositionMap(
  cloudLocalExpositions: Record<string, string> = {},
  logger: QuietLogger = NOOP_LOGGER,
): Map<string, ExpositionLevel> {
  const ctx = { ...noConnectionContext(), logger };

  const groups: Array<{ name: ExpositionLevel; group: HandlerGroupLike }> = [
    { name: 'readonly', group: new ReadOnlyHandlersGroup(ctx) },
    { name: 'readonly', group: new AdditionalReadHandlersGroup(ctx) },
    { name: 'high', group: new HighLevelHandlersGroup(ctx) },
    { name: 'search', group: new SearchHandlersGroup(ctx) },
    { name: 'system', group: new SystemHandlersGroup(ctx) },
    { name: 'high', group: new RuntimeRunHandlersGroup(ctx) },
    { name: 'readonly', group: new BackgroundRunHandlersGroup(ctx) },
  ];

  const map = new Map<string, ExpositionLevel>();
  for (const { name, group } of groups) {
    for (const tool of toolNamesOf(group)) {
      if (!map.has(tool)) map.set(tool, name);
    }
  }
  for (const [tool, level] of DATA_TOOL_EXPOSITIONS) map.set(tool, level);

  // Tools this codebase adds itself.
  for (const [tool, level] of Object.entries(cloudLocalExpositions)) {
    map.set(tool, level as ExpositionLevel);
  }

  // Corrections where the upstream group does not match the effect.
  for (const [tool, level] of Object.entries(SYSTEM_TOOLS_THAT_WRITE)) {
    if (map.has(tool)) map.set(tool, level);
  }

  map.set('DiscardBackgroundRun', 'high');
  for (const tool of [
    'GetSourcePart',
    'GetAbapKeywordDocumentation',
    'GetObjectOutline',
  ])
    map.set(tool, 'readonly');
  // Hub session state changes no SAP object; script calls have their own admission.
  for (const name of stateToolNames()) map.set(name, 'readonly');
  map.set('FindTools', 'readonly');
  return map;
}

/** Role policy for the full library catalogue used to authorize script calls. */
export function buildRawToolExpositionMap(
  cloudLocalExpositions: Record<string, string> = {},
): Map<string, ExpositionLevel> {
  const map = buildToolExpositionMap(cloudLocalExpositions);
  for (const { toolDefinition } of abapGitReadEntries()) {
    map.set(toolDefinition.name, 'readonly');
  }
  for (const { toolDefinition } of abapGitWriteEntries()) {
    map.set(toolDefinition.name, 'high');
  }
  return map;
}

/** Shape we need from a handler group — just its tool names. */
export interface HandlerGroupLike {
  getHandlers(): Array<{
    toolDefinition?: { name?: string };
    definition?: { name?: string };
  }>;
}

/** Tool names a group exposes, in declaration order. */
export function toolNamesOf(group: HandlerGroupLike): string[] {
  return group
    .getHandlers()
    .map((h) => h.toolDefinition?.name ?? h.definition?.name ?? '')
    .filter((n): n is string => n.length > 0);
}
