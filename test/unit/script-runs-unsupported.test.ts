// Before Node 22.13 the library cannot launch its runner: no script tool anywhere.
jest.mock('@mcp-abap-adt/script-runs', (): object => ({
  scriptRunsSupported: () => false,
}));

import { mergeCloudLocalTools } from '../../srv/lib/cloud-local-tools';
import { hubScriptRunOwner, killScriptRuns } from '../../srv/lib/script-runs';
import { stateToolDocs } from '../../srv/lib/state-tools';

test('no owner: the agent channels list no stateful tool', (): void => {
  expect(hubScriptRunOwner()).toBeUndefined();
  expect(stateToolDocs()).toEqual([]);
  expect(
    mergeCloudLocalTools([]).filter((tool) =>
      [
        'RunScript',
        'GetScriptRun',
        'StopScript',
        'WriteResource',
        'WriteScript',
        'ReadResource',
        'ListResources',
        'DiscardResource',
      ].includes(tool.name),
    ),
  ).toEqual([]);
});

test('no owner: the shutdown has nothing to kill', (): void => {
  expect(() => killScriptRuns()).not.toThrow();
});
