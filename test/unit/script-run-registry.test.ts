// What a script may call (the policy of state-tools.ts), on the library's
// real handler groups.
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import {
  policyHandlerRegistry,
  readEffectHandlerRegistry,
} from '../../srv/lib/raw-handler-registry';
import { stateToolNames } from '../../srv/lib/state-tool-names';
import {
  assertToolAllowed,
  isReadOnlyTool,
} from '../../srv/lib/tool-authorization';
import { toolDefinitionAnnotations } from '../../srv/lib/tool-definition-effects';
import { buildRawToolExpositionMap } from '../../srv/lib/tool-exposition-map';
import {
  runWithProfileTools,
  runWithReadOnlyTools,
} from '../../srv/request-session';

const developer = ['readonly', 'search', 'system', 'high'] as const;

type Registry = ReturnType<typeof readEffectHandlerRegistry>;
function toolsOf(registry: Registry) {
  return registry
    .getHandlerGroups()
    .flatMap((group) => group.getHandlers())
    .map((entry) => entry.toolDefinition);
}
function scriptTools(
  exposition: Parameters<typeof readEffectHandlerRegistry>[0],
) {
  return toolsOf(readEffectHandlerRegistry(exposition));
}

test('a developer script reaches no tool that changes the system', (): void => {
  const tools = scriptTools([...developer]);
  expect(tools.length).toBeGreaterThan(0);
  for (const tool of tools)
    expect(isReadOnlyTool(tool.name, toolDefinitionAnnotations(tool))).toBe(
      true,
    );
  const names = tools.map((tool) => tool.name);
  for (const write of [
    'RuntimeRunClass',
    'RuntimeRunProgram',
    'RuntimeCreateProfilerTraceParameters',
    'UpdateClass',
    'UpdateSourcePart',
    'CreateClass',
    'DeleteClass',
    'ActivateObjects',
  ])
    expect(names).not.toContain(write);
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
