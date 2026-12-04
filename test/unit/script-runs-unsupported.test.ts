// Before Node 22.13 the library cannot launch its runner: no script tool anywhere.
jest.mock('@mcp-abap-adt/script-runs', (): object => ({
  scriptRunsSupported: () => false,
}));

import { mergeCloudLocalTools } from '../../srv/lib/cloud-local-tools';
import { scriptRunToolDocs } from '../../srv/lib/script-run-tools';
import {
  hubScriptRunOwner,
  killScriptRuns,
  scriptRunScope,
} from '../../srv/lib/script-runs';

test('no owner: the agent channels list no script tool', (): void => {
  expect(hubScriptRunOwner()).toBeUndefined();
  expect(scriptRunToolDocs()).toEqual([]);
  expect(
    mergeCloudLocalTools([]).filter((tool) =>
      ['RunScript', 'GetScriptRun', 'StopScript'].includes(tool.name),
    ),
  ).toEqual([]);
});

test('no owner: the shutdown has nothing to kill', (): void => {
  expect(() => killScriptRuns()).not.toThrow();
});

test('plain MCP scope follows the caller roles', (): void => {
  expect(scriptRunScope(['readonly', 'search'])).toBe('reads');
  expect(scriptRunScope(['readonly', 'high'])).toBe('all');
});
