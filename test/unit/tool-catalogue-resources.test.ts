import type { WorkerProfile } from '@mcp-abap-adt/llm-agent';
import {
  executorCatalogueResources,
  listToolDefsFromExporter,
  runWithCallerExposition,
} from '../../srv/agent-manager';
import {
  loadAccessRestrictions,
  resetAccessPolicyForTest,
} from '../../srv/lib/access-restrictions';
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import { DialogueRagMcpClient } from '../../srv/lib/dialogue-rag-tools';
import { resolveExposition } from '../../srv/lib/exposition';
import { ExternalMcp, parseExternalMcp } from '../../srv/lib/external-mcp';
import { HubResourceStore } from '../../srv/lib/hub-resource-store';
import { LongSessionRegistry } from '../../srv/lib/long-session';
import { ragToolNames } from '../../srv/lib/rag-tool-catalogue';
import {
  HubSessionKeys,
  runAsResourceCaller,
} from '../../srv/lib/resource-identity';
import { MemoryResourcePersistence } from '../../srv/lib/resource-persistence';
import { resourceReadClient } from '../../srv/lib/resource-read-client';
import type { SystemType } from '../../srv/lib/system-type';
import {
  type ToolCatalogueMode,
  toolClass,
  toolClasses,
} from '../../srv/lib/tool-catalogue-resources';
import {
  UserMcpBridge,
  userMcpRegistration,
} from '../../srv/lib/user-mcp-bridge';
import {
  runWithProfileTools,
  runWithSessionId,
} from '../../srv/request-session';

const profile: WorkerProfile = {
  name: 'executor',
  description: '',
  systemPrompt: '',
  result: 'report',
  tools: { deny: ['GetProgram'] },
};
const identity = { userId: 'alice', sessionId: 'session', admin: false };
const prefix = 'mcp-abap://tools/';

afterEach(() => resetAccessPolicyForTest());

test('every library and hub tool has a known task class', () => {
  const names = [
    ...listToolDefsFromExporter().map(({ name }) => name),
    'FindTools',
    ...ragToolNames,
  ];
  expect(
    names.filter((name) => !toolClass.safeParse(toolClasses[name]).success),
  ).toEqual([]);
  expect(Object.keys(toolClasses).sort()).toEqual([...new Set(names)].sort());
});

async function fixture(mode: ToolCatalogueMode) {
  const externalCall = jest.fn(async () => ({
    ok: true as const,
    value: { content: 'result' },
  }));
  const external = new ExternalMcp(
    parseExternalMcp({
      LLM_AGENT_EXECUTOR_MCP: 'references',
      LLM_AGENT_ANALYST_MCP: 'other',
    }),
    () => [],
    async () => ({
      listTools: async () => ({
        ok: true,
        value: [
          {
            name: 'lookup',
            description: 'Looks up a reference. Extra detail.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string' },
                optional: { type: 'string' },
              },
              required: ['query'],
            },
          },
        ],
      }),
      callTool: externalCall,
    }),
  );
  await external.clients('executor');
  await external.clients('analyst');
  const store = new HubResourceStore(
    4,
    () => new MemoryResourcePersistence(),
    async () => executorCatalogueResources(profile, mode, external),
  );
  const keys = new HubSessionKeys({ stores: [store] });
  const key = runAsResourceCaller(identity, () => keys.begin());
  return { store, key, keys, externalCall };
}

function asCaller<T>(
  work: () => T,
  {
    role = 'MCP_Reader',
    systemType,
  }: { role?: string; systemType?: SystemType } = {
    systemType: 'onprem',
  },
) {
  return runWithSessionId(
    identity.sessionId,
    () => runWithCallerExposition(resolveExposition([role]), work, systemType),
    undefined,
    identity.userId,
  );
}

test('split lists only effective executor classes, not reader policy, with distinct external destinations', async () => {
  resetAccessPolicyForTest(
    loadAccessRestrictions({ MCP_DENY_ACTIONS: 'GetClass' }, []),
  );
  const { store, key, externalCall } = await fixture('split');
  await asCaller(async () => {
    const listed = await store.list(key);
    expect(listed.map(({ uri }) => uri)).toEqual(
      expect.arrayContaining([
        `${prefix}read`,
        `${prefix}search`,
        `${prefix}data`,
        `${prefix}external/references`,
      ]),
    );
    expect(listed.map(({ uri }) => uri)).not.toContain(
      `${prefix}external/other`,
    );
    expect((await store.read(key, `${prefix}change`))?.text).not.toMatch(
      /^CreateClass /m,
    );
    const read = await runWithProfileTools(
      new AgentToolPermissions(['ReadResource', 'ListResources']),
      () => store.read(key, `${prefix}read`),
    );
    expect(read).toMatchObject({
      scope: 'tools',
      kind: 'transfer',
      mime_type: 'text/markdown',
    });
    expect(read?.text).toContain('GetInclude');
    expect(read?.text).not.toMatch(/^GetClass —/m);
    expect(read?.text).not.toMatch(/^GetProgram —/m);
    const refs = await store.read(key, `${prefix}external/references`);
    expect(refs?.text).toContain(
      'references__lookup — Looks up a reference. — required: query',
    );
    expect(refs?.text).not.toContain('Extra detail');
    expect(refs?.text).not.toContain('optional');
    expect(refs?.bytes).toBe(Buffer.byteLength(refs?.text ?? ''));
    expect(
      await store.write(key, {
        kind: 'transfer',
        scope: 'tools',
        text: 'not writable',
      }),
    ).toEqual({ refused: 'scope', scope: 'tools' });
    expect(await store.discard(key, `${prefix}read`)).toBe(false);
    expect(await store.read(key, `${prefix}read`)).toEqual(read);
    // Recompute on every read, including a newly changed tool restriction.
    resetAccessPolicyForTest(
      loadAccessRestrictions({ MCP_DENY_ACTIONS: 'GetInclude' }, []),
    );
    expect((await store.read(key, `${prefix}read`))?.text).not.toMatch(
      /^GetInclude —/m,
    );
  });
  expect(externalCall).not.toHaveBeenCalled();
  expect(await store.list(undefined)).toEqual([]);
});

test.each(['single', 'off'] as const)(
  'measurement mode %s changes virtual resources only',
  async (mode) => {
    const { store, key } = await fixture(mode);
    await asCaller(async () => {
      const list = await store.list(key);
      if (mode === 'single') {
        expect(list.map(({ uri }) => uri)).toEqual([`${prefix}all`]);
        const all = await store.read(key, `${prefix}all`);
        expect(all?.text).toContain('## read:');
        expect(all?.text).toContain('## external/references:');
      } else {
        expect(list).toEqual([]);
        expect(await store.read(key, `${prefix}all`)).toBeUndefined();
      }
      expect(await store.read(key, `${prefix}read`)).toBeUndefined();
    });
  },
);

test.each(['cloud', 'legacy'] as const)(
  'LLM-only reads expose the %s executor catalogue for a developer',
  async (systemType) => {
    const { store } = await fixture('single');
    const client = resourceReadClient(() => store);
    await asCaller(
      async () => {
        const result = await client.callTool('ReadResource', {
          uri: `${prefix}all`,
        });
        if (!result.ok || result.value.isError)
          throw new Error('Catalogue resource unavailable');
        expect(result.value.content).toContain('RunScript —');
        expect(result.value.content).not.toContain('CreateProgram —');
        if (systemType === 'cloud')
          expect(result.value.content).toContain('CreateClass —');
        else expect(result.value.content).not.toContain('CreateClass —');
      },
      { role: 'MCP_Developer', systemType },
    );
  },
);

test('a session without a known SAP system retains only non-SAP catalogue entries', async () => {
  const { store } = await fixture('single');
  await asCaller(
    async () => {
      const all = await store.read(undefined, `${prefix}all`);
      expect(all?.text).toContain('rag_read —');
      expect(all?.text).toContain('references__lookup —');
      expect(all?.text).not.toMatch(
        /^(CreateProgram|CreateClass|GetInclude|RunScript) —/m,
      );
    },
    { role: 'MCP_Developer' },
  );
});

test('LLM-only local read tools share the executor session resources without a SAP connection', async () => {
  const { store, key, keys } = await fixture('split');
  const client = new DialogueRagMcpClient(
    resourceReadClient(() => store),
    undefined,
    false,
    true,
  );
  const transfer = await store.write(key, {
    kind: 'transfer',
    text: 'handed off',
  });
  const checkpoint = await store.write(key, {
    kind: 'checkpoint',
    text: 'saved',
  });
  if ('refused' in transfer || 'refused' in checkpoint)
    throw new Error('Resource write failed');
  const otherKey = runAsResourceCaller(
    { ...identity, sessionId: 'other' },
    () => keys.begin(),
  );
  const other = await store.write(otherKey, {
    kind: 'transfer',
    text: 'private',
  });
  if ('refused' in other) throw new Error('Resource write failed');
  await asCaller(async () => {
    expect(await client.listTools()).toMatchObject({
      ok: true,
      value: expect.arrayContaining([
        expect.objectContaining({ name: 'ReadResource' }),
        expect.objectContaining({ name: 'ListResources' }),
      ]),
    });
    const listing = await client.callTool('ListResources', {});
    expect(listing.ok && listing.value.content).toContain(transfer.uri);
    expect(listing.ok && listing.value.content).toContain(checkpoint.uri);
    expect(listing.ok && listing.value.content).not.toContain(other.uri);
    const result = await client.callTool('ReadResource', {
      uri: `${prefix}read`,
    });
    expect(result.ok && result.value.content).toContain('GetInclude');
    expect(
      await client.callTool('ReadResource', { uri: transfer.uri }),
    ).toMatchObject({
      ok: true,
      value: { content: expect.stringContaining('handed off') },
    });
    expect(
      await client.callTool('ReadResource', { uri: other.uri }),
    ).toMatchObject({ ok: true, value: { isError: true } });
    expect(
      await client.callTool('DiscardResource', { uri: transfer.uri }),
    ).toMatchObject({ ok: true, value: { isError: true } });
  });
});

test('each user MCP server belongs only to its session and executor role', async () => {
  const { store } = await fixture('split');
  const registry = new LongSessionRegistry(
    { ttlMs: 60000, maxSessions: 3, maxPerUser: 3, queueLength: 0 },
    { onClose: async () => {} },
  );
  const session = registry.open(identity.userId, { key: identity.sessionId });
  const other = registry.open(identity.userId, { key: 'other' });
  if ('refused' in session || 'refused' in other)
    throw new Error('Session unavailable');
  const bridge = new UserMcpBridge();
  bridge.register(
    userMcpRegistration.parse({
      servers: [
        {
          name: 'references',
          transport: 'browser',
          roles: ['executor'],
          tools: [
            {
              name: 'browse',
              description: 'Read a reference.',
              inputSchema: { type: 'object' },
              annotations: { readOnlyHint: true },
            },
          ],
        },
        {
          name: 'analyst-only',
          transport: 'browser',
          roles: ['analyst'],
          tools: [
            {
              name: 'browse',
              description: 'Read a reference.',
              inputSchema: { type: 'object' },
              annotations: { readOnlyHint: true },
            },
          ],
        },
      ],
    }).servers,
  );
  session.userMcp = bridge;
  const list = (live: typeof session) =>
    runWithSessionId(
      live.key,
      () => store.list(undefined),
      undefined,
      live.userId,
      { channel: 'openai', admin: false, userMcpSession: live },
    );
  expect((await list(session)).map(({ uri }) => uri)).toContain(
    'mcp-abap://tools/user-mcp/references',
  );
  expect((await list(session)).map(({ uri }) => uri)).not.toContain(
    'mcp-abap://tools/user-mcp/analyst-only',
  );
  expect((await list(other)).map(({ uri }) => uri)).not.toContain(
    'mcp-abap://tools/user-mcp/references',
  );
});
