import { resolveExposition } from '../../srv/lib/exposition';
import * as persistence from '../../srv/lib/resource-persistence';
import { stateToolNames } from '../../srv/lib/state-tool-names';
import {
  assertToolAllowed,
  isReadOnlyTool,
} from '../../srv/lib/tool-authorization';
import {
  buildRawToolExpositionMap,
  buildToolExpositionMap,
} from '../../srv/lib/tool-exposition-map';
import { runWithReadOnlyTools } from '../../srv/request-session';

describe('state tool names', () => {
  it('discovers the library state tools and classifies them as not writing SAP on both maps', () => {
    const create = jest.spyOn(persistence, 'createResourcePersistence');
    const names = stateToolNames();
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
    expect([...names].sort()).toEqual([
      'DiscardResource',
      'GetScriptRun',
      'ListResources',
      'ReadResource',
      'RunScript',
      'StopScript',
      'WriteResource',
      'WriteScript',
    ]);
    expect(stateToolNames()).toBe(names);
    const reader = resolveExposition(['MCP_Reader']);
    for (const map of [buildToolExpositionMap(), buildRawToolExpositionMap()]) {
      for (const name of names) {
        expect(map.get(name)).toBe('readonly');
        expect(isReadOnlyTool(name)).toBe(true);
        expect(isReadOnlyTool(name, { readOnlyHint: false })).toBe(true);
        expect(() =>
          assertToolAllowed(name, map.get(name), reader),
        ).not.toThrow();
        runWithReadOnlyTools(() => {
          expect(() =>
            assertToolAllowed(name, map.get(name), reader),
          ).not.toThrow();
        });
        expect(() => assertToolAllowed(name, map.get(name), [])).toThrow();
      }
      expect(isReadOnlyTool('UpdateClass')).toBe(false);
      expect(() =>
        assertToolAllowed('UpdateClass', map.get('UpdateClass'), reader),
      ).toThrow();
    }
  });
});
