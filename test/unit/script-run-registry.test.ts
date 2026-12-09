// What a script may call (the policy of state-tools.ts), on the library's
// real handler groups.
import {
  assertAccessAllowed,
  loadAccessRestrictions,
  resetAccessPolicyForTest,
} from '../../srv/lib/access-restrictions';
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import {
  policyHandlerRegistry,
  scriptAllowedToolNames,
} from '../../srv/lib/raw-handler-registry';
import { stateToolNames } from '../../srv/lib/state-tool-names';
import { assertToolAllowed } from '../../srv/lib/tool-authorization';
import { buildRawToolExpositionMap } from '../../srv/lib/tool-exposition-map';
import {
  runWithProfileTools,
  runWithReadOnlyTools,
} from '../../srv/request-session';

const developer = ['readonly', 'search', 'system', 'high'] as const;

type Registry = ReturnType<typeof policyHandlerRegistry>;
function toolsOf(registry: Registry) {
  return registry
    .getHandlerGroups()
    .flatMap((group) => group.getHandlers())
    .map((entry) => entry.toolDefinition);
}
function scriptTools(exposition: Parameters<typeof policyHandlerRegistry>[0]) {
  return toolsOf(policyHandlerRegistry(exposition));
}

test('a developer script reaches the changes its direct calls pass', (): void => {
  const names = scriptTools([...developer]).map((tool) => tool.name);
  expect(names).toEqual(
    expect.arrayContaining([
      'CreateClass',
      'UpdateClass',
      'UpdateSourcePart',
      'ActivateObjects',
    ]),
  );
  const map = buildRawToolExpositionMap();
  for (const name of names)
    expect(() =>
      assertToolAllowed(name, map.get(name), [...developer]),
    ).not.toThrow();
});

test('a developer script still reads the source in parts', (): void => {
  const names = scriptTools([...developer]).map((tool) => tool.name);
  expect(names).toEqual(
    expect.arrayContaining(['GetClass', 'GetSourcePart', 'GetObjectOutline']),
  );
});

test('a reader on plain MCP may list and call the stateful tools', (): void => {
  const map = buildRawToolExpositionMap();
  const names = [...stateToolNames()];
  expect(names.sort()).toEqual([
    'DiscardResource',
    'GetScriptRun',
    'ListResources',
    'ReadResource',
    'RunScript',
    'StopScript',
    'WriteResource',
    'WriteScript',
  ]);
  // Raw MCP authorizes without annotations.
  for (const name of names)
    expect(() =>
      assertToolAllowed(name, map.get(name), ['readonly', 'search']),
    ).not.toThrow();
  const exposition = ['readonly', 'search'] as const;
  const scriptNames = () =>
    scriptAllowedToolNames(
      [...exposition],
      (name) => {
        assertToolAllowed(name, map.get(name), exposition);
        assertAccessAllowed(name);
      },
      'onprem',
    );
  expect([...scriptNames()]).toEqual(expect.arrayContaining(names));
  try {
    resetAccessPolicyForTest(
      loadAccessRestrictions({ MCP_DENY_ACTIONS: 'WriteResource' }, []),
    );
    expect(scriptNames().has('WriteResource')).toBe(false);
    expect(scriptNames().has('ReadResource')).toBe(true);
  } finally {
    resetAccessPolicyForTest();
  }
});

test('a reader on plain MCP: its scripts reach nothing its direct calls cannot', (): void => {
  const names = toolsOf(
    policyHandlerRegistry(['readonly', 'search', 'system']),
  ).map((tool) => tool.name);
  expect(names).not.toContain('RuntimeRunClass');
  expect(names).not.toContain('RuntimeRunProgram');
  expect(names).toContain('GetClass');
});

test('an agent script honours the active profile: a tool it forbids is out', (): void => {
  const names = runWithProfileTools(
    new AgentToolPermissions(['GetSourcePart', 'GetObjectOutline']),
    () => scriptTools([...developer]).map((tool) => tool.name),
  );
  expect(names.sort()).toEqual(['GetObjectOutline', 'GetSourcePart']);
});

test("a checker's script stays read-only like its direct calls", (): void => {
  const names = runWithReadOnlyTools(() =>
    toolsOf(policyHandlerRegistry([...developer])).map((tool) => tool.name),
  );
  expect(names).not.toContain('UpdateClass');
  expect(names).toContain('GetClass');
});
