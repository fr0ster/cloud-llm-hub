import {
  accessChecksFor,
  accessStartLine,
  unmatchedEntries,
  withoutDenied,
} from '@mcp-abap-adt/lib';
import {
  ACCESS_RESTRICTION_ROWS,
  loadYamlConfig,
  ParameterRefusal,
  readAccessRestrictions,
} from '@mcp-abap-adt/lib/config';
import {
  BaseHandlerGroup,
  type HandlerEntry,
  noConnectionContext,
} from '@mcp-abap-adt/lib/handlers';
import type { IRag } from '@mcp-abap-adt/llm-agent';
import { z } from 'zod';
import {
  CLOUD_LOCAL_TOOL_EXPOSITIONS,
  CLOUD_LOCAL_TOOLS,
} from './cloud-local-tools';
import { logger } from './logger';
import { rawHandlerGroups } from './raw-handler-registry';
import {
  buildRawToolExpositionMap,
  HANDLER_GROUPS,
} from './tool-exposition-map';

export function loadAccessRestrictions(
  env = process.env,
  argv = process.argv.slice(2),
) {
  const path = env.LLM_AGENT_RESTRICTIONS_FILE;
  const yaml = path
    ? loadYamlConfig(
        {
          program: 'cloud-llm-hub',
          rows: ACCESS_RESTRICTION_ROWS,
          removed: [],
        },
        path,
      )
    : undefined;
  if (path && yaml === null)
    throw new ParameterRefusal(`The config file ${path} does not exist`);
  return readAccessRestrictions(argv, env, yaml);
}

class CatalogGroup extends BaseHandlerGroup {
  protected groupName = 'Catalog';

  private readonly entries = this.catalogEntries();

  getHandlers(): HandlerEntry[] {
    return this.entries;
  }

  private catalogEntries(): HandlerEntry[] {
    const entries = rawHandlerGroups([...HANDLER_GROUPS]).flatMap((group) =>
      group.getHandlers(),
    );
    const byName = new Map(
      entries.map((entry) => [entry.toolDefinition.name, entry]),
    );
    // Metadata-only entries for tools implemented outside the raw registry.
    const docs = new Map(CLOUD_LOCAL_TOOLS.map((doc) => [doc.name, doc]));
    for (const name of buildRawToolExpositionMap(
      CLOUD_LOCAL_TOOL_EXPOSITIONS,
    ).keys()) {
      if (!byName.has(name)) {
        const doc = docs.get(name);
        const schema = doc && z.fromJSONSchema(doc.inputSchema);
        byName.set(name, {
          toolDefinition: {
            name,
            description: doc?.description ?? '',
            inputSchema: schema instanceof z.ZodObject ? schema : z.object({}),
          },
          async call() {
            throw new Error('Catalog entries are not callable');
          },
        });
      }
    }
    return [...byName.values()];
  }
}

export function buildAccessPolicy(restrictions = loadAccessRestrictions()) {
  const catalog = new CatalogGroup(noConnectionContext());
  const names = new Set(
    catalog.getHandlers().map((entry) => entry.toolDefinition.name),
  );
  const allowed = new Set(
    withoutDenied([catalog], restrictions.deniedActions, restrictions)
      .flatMap((group) => group.getHandlers())
      .map((entry) => entry.toolDefinition.name),
  );
  for (const tool of CLOUD_LOCAL_TOOLS) {
    if (tool.calls.some((name) => !allowed.has(name)))
      allowed.delete(tool.name);
  }
  const { lists, deniedActions } = restrictions;
  logger.info(
    accessStartLine(
      restrictions,
      unmatchedEntries([catalog], deniedActions),
      lists.allowedPackages?.some((entry) => entry.kind === 'subtree') ?? false,
    ),
  );
  return {
    restrictions,
    allowed,
    denied: new Set([...names].filter((name) => !allowed.has(name))),
    accessChecks: accessChecksFor(lists),
    abapGitRestrictions: {
      packages: lists.allowedPackages !== undefined,
      requests: lists.allowedRequests !== undefined,
    },
  };
}

let policy: ReturnType<typeof buildAccessPolicy> | undefined;

export function accessPolicy() {
  policy ??= buildAccessPolicy();
  return policy;
}

/** Test seam: replace the cached policy, or restore lazy startup loading. */
export function resetAccessPolicyForTest(
  restrictions?: ReturnType<typeof loadAccessRestrictions>,
): void {
  if (process.env.NODE_ENV !== 'test')
    throw new Error('Access policy reset is only available in tests');
  policy =
    restrictions === undefined ? undefined : buildAccessPolicy(restrictions);
}

export function allowedToolNames(): ReadonlySet<string> {
  return accessPolicy().allowed;
}

export function deniedToolCount(): number {
  return accessPolicy().denied.size;
}

export function assertAccessAllowed(name: string): void {
  if (!allowedToolNames().has(name))
    throw new Error(
      `Tool "${name}" was not executed: access restrictions do not allow it.`,
    );
}

export function restrictionExporterOptions() {
  const { restrictions, accessChecks, abapGitRestrictions } = accessPolicy();
  return {
    deniedActions: restrictions.deniedActions,
    allowedActions: restrictions.allowedActions,
    defaultAction: restrictions.defaultAction,
    accessChecks,
    abapGitRestrictions,
  };
}

/** Narrow the retriever's search without changing the stored corpus or its writer. */
export function withRestrictedToolsRag(rag: IRag): IRag {
  return new Proxy(rag, {
    get(target, prop) {
      if (prop === 'query')
        return async (
          ...[embedding, k, options]: Parameters<IRag['query']>
        ) => {
          const { denied } = accessPolicy();
          const result = await target.query(
            embedding,
            k + denied.size,
            options,
          );
          if (!result.ok || !denied.size) return result;
          return {
            ok: true as const,
            value: result.value
              .filter(
                (row) =>
                  !denied.has(String(row.metadata.id).replace(/^tool:/, '')),
              )
              .slice(0, k),
          };
        };
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
