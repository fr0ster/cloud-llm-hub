import { resolveExposition } from '../../srv/lib/exposition';
import { scriptAllowedToolNames } from '../../srv/lib/raw-handler-registry';
import { assertToolAllowed } from '../../srv/lib/tool-authorization';
import {
  buildRawToolExpositionMap,
  buildToolExpositionMap,
} from '../../srv/lib/tool-exposition-map';

it.each(['cloud', 'onprem'] as const)(
  'classifies script-visible abapGit tools on %s by role',
  async (systemType) => {
    const reader = resolveExposition(['MCP_Reader']);
    const directLookup = buildToolExpositionMap();
    const lookup = buildRawToolExpositionMap();

    for (const role of ['MCP_Reader', 'MCP_Developer']) {
      const exposition = resolveExposition([role]);
      const allowed = scriptAllowedToolNames(
        exposition,
        (name) => assertToolAllowed(name, directLookup.get(name), exposition),
        systemType,
      );
      const tools = [...allowed].map((name) => ({ name }));
      expect(tools.some(({ name }) => name === 'UpdateSourcePart')).toBe(
        role === 'MCP_Developer',
      );
      expect(tools.some(({ name }) => name === 'HandlerUpdatePartial')).toBe(
        false,
      );
      const git = tools
        .map(({ name }) => name)
        .filter((name) => name.includes('AbapGit'));
      const expected = [
        'ListAbapGitRepos',
        'CheckAbapGitExternalRepo',
        'GetAbapGitStaging',
        'CheckAbapGitRepo',
        'GetAbapGitFile',
        ...(systemType === 'cloud'
          ? ['GetAbapGitModifiedObjects', 'GetAbapGitErrorLog']
          : []),
      ];
      if (role === 'MCP_Developer') {
        const writes = [
          'LinkAbapGitRepo',
          'UnlinkAbapGitRepo',
          'PullAbapGitRepo',
          'PushAbapGitRepo',
          systemType === 'cloud'
            ? 'GetAbapGitBranchInfo'
            : 'SwitchAbapGitBranch',
        ];
        for (const name of writes) {
          expect(() =>
            assertToolAllowed(name, lookup.get(name), reader),
          ).toThrow();
        }
        expected.push(...writes);
      }
      expect(git.sort()).toEqual(expected.sort());
      for (const name of git) {
        expect(() =>
          assertToolAllowed(name, lookup.get(name), exposition),
        ).not.toThrow();
      }
    }
  },
);
