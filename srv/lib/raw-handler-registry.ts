import { withoutDenied } from '@mcp-abap-adt/lib';
import {
  AbapGitHandlersGroup,
  BackgroundRunHandlersGroup,
  type BaseHandlerGroup,
  CompositeHandlersRegistry,
  DataHandlersGroup,
  HighLevelHandlersGroup,
  type IHandlerGroup,
  NoDedupStrategy,
  noConnectionContext,
  ReadOnlyHandlersGroup,
  RuntimeRunHandlersGroup,
  type SapEnvironment,
  SearchHandlersGroup,
  SystemHandlersGroup,
} from '@mcp-abap-adt/lib/handlers';
import { accessPolicy } from './access-restrictions';
import { AdditionalReadHandlersGroup } from './additional-read-handlers';
import type { ExpositionLevel } from './exposition';
import { servedOn } from './find-tools';
import { stateToolNames } from './state-tool-names';
import {
  assertToolAllowed,
  type ToolEffectAnnotations,
} from './tool-authorization';
import { toolDefinitionAnnotations } from './tool-definition-effects';
import {
  buildRawToolExpositionMap,
  DATA_TOOL_EXPOSITIONS,
} from './tool-exposition-map';

export function rawHandlerRegistry(exposition: ExpositionLevel[]) {
  return new CompositeHandlersRegistry(
    restrictGroups(rawHandlerGroups(exposition)),
    true,
    restrictGroups,
  );
}

/**
 * The tools a script's calls may reach: exactly those a direct call of the
 * same caller passes (`assertToolAllowed` against the raw policy map — the
 * roles, and on an agent path the active profile and a checker's read-only
 * ceiling, read where this is built). A script's calls skip the hub's own
 * call-time checks, so the registry the library gets is the whole boundary.
 */
export function policyHandlerRegistry(exposition: ExpositionLevel[]) {
  return filteredRegistry(exposition, () => true);
}

/**
 * Snapshot the caller's direct-call gate, including session tools (which
 * are not part of the raw handler groups), on the caller's system type.
 */
export function scriptAllowedToolNames(
  exposition: ExpositionLevel[],
  assertDirectAllowed: (name: string) => void,
  systemType?: SapEnvironment,
): ReadonlySet<string> {
  const names = [
    ...policyHandlerRegistry(exposition)
      .getHandlerGroups()
      .flatMap((group) => group.getHandlers())
      .filter((entry) => servedOn(entry, systemType))
      .map((entry) => entry.toolDefinition.name),
    ...stateToolNames(),
  ];
  return new Set(
    names.filter((name) => {
      try {
        assertDirectAllowed(name);
        return true;
      } catch {
        return false;
      }
    }),
  );
}

function filteredRegistry(
  exposition: ExpositionLevel[],
  keep: (
    name: string,
    annotations: ToolEffectAnnotations | undefined,
  ) => boolean,
) {
  const policy = buildRawToolExpositionMap();
  const groups = restrictGroups(rawHandlerGroups(exposition)).flatMap(
    (group) => {
      const allowed = group.getHandlers().filter(({ toolDefinition }) => {
        const annotations = toolDefinitionAnnotations(toolDefinition);
        if (!keep(toolDefinition.name, annotations)) return false;
        try {
          assertToolAllowed(
            toolDefinition.name,
            policy.get(toolDefinition.name),
            exposition,
            annotations,
          );
          return true;
        } catch {
          return false;
        }
      });
      if (!allowed.length) return [];
      group.getHandlers = () => allowed;
      return [group];
    },
  );
  return new CompositeHandlersRegistry(groups, true, restrictGroups);
}

// Apply the same policy to explicit groups and any groups inferred by the server.
function restrictGroups(groups: BaseHandlerGroup[]): BaseHandlerGroup[];
function restrictGroups(groups: IHandlerGroup[]): IHandlerGroup[];
function restrictGroups(groups: IHandlerGroup[]) {
  const { restrictions, allowed } = accessPolicy();
  return withoutDenied(groups, restrictions.deniedActions, restrictions).map(
    (group) => {
      const entries = group
        .getHandlers()
        .filter((entry) => allowed.has(entry.toolDefinition.name));
      group.getHandlers = () => entries;
      return group;
    },
  );
}

export function rawHandlerGroups(
  exposition: ExpositionLevel[],
): BaseHandlerGroup[] {
  const context = noConnectionContext();
  const high = exposition.includes('high')
    ? [new HighLevelHandlersGroup(context)]
    : [];
  const overriding = new Set(
    high.flatMap((group) =>
      group.getHandlers().map((entry) => entry.toolDefinition.name),
    ),
  );
  const groups: BaseHandlerGroup[] = [];
  if (exposition.includes('readonly'))
    groups.push(
      new ReadOnlyHandlersGroup(context, overriding, new NoDedupStrategy()),
    );
  if (exposition.includes('readonly'))
    groups.push(new AdditionalReadHandlersGroup(context));
  groups.push(...high);
  if (exposition.includes('high')) {
    groups.push(new AbapGitHandlersGroup(context));
  } else if (exposition.includes('readonly')) {
    groups.push(new AbapGitHandlersGroup(context, 'reads'));
  }
  if (exposition.includes('system'))
    groups.push(
      new SystemHandlersGroup(context),
      new RuntimeRunHandlersGroup(context),
      new BackgroundRunHandlersGroup(context),
    );
  if (exposition.includes('search'))
    groups.push(new SearchHandlersGroup(context));
  const data = new DataHandlersGroup(context);
  const dataEntries = data.getHandlers().filter(({ toolDefinition }) => {
    const level = DATA_TOOL_EXPOSITIONS.get(toolDefinition.name);
    return level !== undefined && exposition.includes(level);
  });
  if (dataEntries.length) {
    data.getHandlers = () => dataEntries;
    groups.push(data);
  }
  return groups;
}
