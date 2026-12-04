// TEMPORARY(script-runs-handler-exporter): the agent channels' script runs.
import { noConnectionContext } from '@mcp-abap-adt/lib/handlers';
import type { ExpositionLevel } from '../../srv/lib/exposition';

type ServerOptions = ConstructorParameters<
  typeof import('@mcp-abap-adt/lib/embeddable').EmbeddableMcpServer
>[0];
const optionsSeen: ServerOptions[] = [];
const registries: ExpositionLevel[][] = [];

jest.mock('@mcp-abap-adt/lib/embeddable', (): object => ({
  ...jest.requireActual<typeof import('@mcp-abap-adt/lib/embeddable')>(
    '@mcp-abap-adt/lib/embeddable',
  ),
  EmbeddableMcpServer: class {
    constructor(options: ServerOptions) {
      optionsSeen.push(options);
    }
    async connect(): Promise<void> {
      throw new Error('stop after the options were seen');
    }
  },
}));
jest.mock('@mcp-abap-adt/script-runs', (): object => ({
  scriptRunsSupported: () => true,
  InMemoryScriptRuns: class {},
  launchConfiguration: () => ({}),
  scriptRunner: () => ({}),
}));
const profilesSeen: boolean[] = [];
jest.mock('../../srv/lib/raw-handler-registry', (): object => ({
  readEffectHandlerRegistry: (exposition: ExpositionLevel[]) => {
    registries.push(exposition);
    // What the calling worker's profile allows, read where the registry is built.
    profilesSeen.push(
      jest
        .requireActual<typeof import('../../srv/request-session')>(
          '../../srv/request-session',
        )
        .profileToolAllowed('GetClass'),
    );
    return {};
  },
}));
jest.mock('../../srv/lib/system-identity-cache', (): object => ({
  connectionSystemType: () => 'onprem',
}));

import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import { AgentScriptServer } from '../../srv/lib/agent-script-server';
import {
  hubScriptRunOwner,
  killScriptRuns,
  scriptRunPrincipalOf,
} from '../../srv/lib/script-runs';
import { runWithProfileTools } from '../../srv/request-session';

beforeEach((): void => {
  optionsSeen.length = 0;
  registries.length = 0;
  profilesSeen.length = 0;
});

async function startWith(
  exposition: ExpositionLevel[],
  principal: string | undefined,
): Promise<ServerOptions> {
  const server = new AgentScriptServer(
    noConnectionContext(),
    exposition,
    principal,
  );
  await expect(server.call('GetScriptRun', {})).rejects.toThrow(
    'stop after the options were seen',
  );
  return optionsSeen[0];
}

test('a developer script on the agent channels gets the read-effect registry of its roles', async (): Promise<void> => {
  const options = await startWith(
    ['readonly', 'search', 'system', 'high'],
    'alice',
  );
  expect(registries).toEqual([['readonly', 'search', 'system', 'high']]);
  expect(options.scriptRuns?.owner).toBe(hubScriptRunOwner());
  expect(options.scriptRuns?.tools).toBe('full');
  expect(options.scriptRuns?.scope).toBe('reads');
});

test('the run belongs to the hub user who started it', async (): Promise<void> => {
  const alice = await startWith(['readonly'], 'alice');
  optionsSeen.length = 0;
  const bob = await startWith(['readonly'], 'bob');
  expect(alice.scriptRunPrincipal).toBe('alice');
  expect(bob.scriptRunPrincipal).toBe('bob');
});

test('without a hub user no principal is stated, so the library refuses the run', async (): Promise<void> => {
  const options = await startWith(['readonly'], undefined);
  expect(options.scriptRunPrincipal).toBeUndefined();
});

test('the run outlives the request: closing the transport never ends it', async (): Promise<void> => {
  const options = await startWith(['readonly'], 'alice');
  expect(options.transportCloseEndsSession).toBe(false);
});

test('only the script-run tools go through the script server', async (): Promise<void> => {
  const server = new AgentScriptServer(
    noConnectionContext(),
    ['readonly'],
    'alice',
  );
  await expect(server.call('GetClass', {})).rejects.toThrow(
    'Not a script-run tool: GetClass',
  );
  expect(optionsSeen).toHaveLength(0);
});

test('a technical client gets no principal: CAP gives every one the same id', (): void => {
  expect(scriptRunPrincipalOf('system', true)).toBeUndefined();
  expect(scriptRunPrincipalOf('alice', false)).toBe('alice');
  expect(scriptRunPrincipalOf(undefined, false)).toBeUndefined();
  expect(scriptRunPrincipalOf('anonymous', false)).toBeUndefined();
});

test('concurrent calls of one request each build their own server in their own profile', async (): Promise<void> => {
  const server = new AgentScriptServer(
    noConnectionContext(),
    ['readonly'],
    'alice',
  );
  const withProfile = (tools: string[]) =>
    runWithProfileTools(new AgentToolPermissions(tools), () =>
      expect(server.call('RunScript', { script: 'return 1' })).rejects.toThrow(
        'stop after the options were seen',
      ),
    );
  await Promise.all([
    withProfile(['RunScript', 'GetSourcePart']),
    withProfile(['RunScript', 'GetClass']),
  ]);
  expect(optionsSeen).toHaveLength(2);
  expect([...profilesSeen].sort()).toEqual([false, true]);
});

test('the hub shutdown kills every script process and refuses every later start', async (): Promise<void> => {
  const owner = hubScriptRunOwner();
  if (!owner) throw new Error('no owner');
  const killAll = jest.spyOn(owner, 'killAll').mockImplementation(() => {});
  killScriptRuns();
  expect(killAll).toHaveBeenCalledTimes(1);
  expect(hubScriptRunOwner()).toBeUndefined();
  // An instance built before the shutdown still holds the owner.
  const start = owner.start.bind(owner);
  await expect(
    start({
      instance: {},
      owner: { system: 's', client: '', user: 'alice' },
      script: 'return 1',
      snapshot: {} as Extract<
        Parameters<typeof owner.start>[0],
        { readonly snapshot: object }
      >['snapshot'],
    }),
  ).resolves.toEqual({ refused: 'shutdown' });
  killScriptRuns();
  expect(killAll).toHaveBeenCalledTimes(2);
});
