import {
  DEFAULT_RESOURCE_MAX_MB,
  LiveSessionKeys,
  type ResourceInput,
} from '@mcp-abap-adt/lib/embeddable';
import {
  type IRagProvider,
  symmetricEmbedder,
  VectorRag,
} from '@mcp-abap-adt/llm-agent';
import {
  HubResourceStore,
  resourceMaxMb,
} from '../../srv/lib/hub-resource-store';

import {
  HubSessionKeys,
  runAsResourceCaller,
} from '../../srv/lib/resource-identity';
import {
  MemoryResourcePersistence,
  ProviderResourcePersistence,
} from '../../srv/lib/resource-persistence';
import { runWithSessionId } from '../../srv/request-session';

function begin(keys: HubSessionKeys, userId: string, admin = false) {
  return runAsResourceCaller({ userId, sessionId: userId, admin }, () =>
    keys.begin(),
  );
}

function fixture() {
  const create = jest.fn(() => new MemoryResourcePersistence());
  const store = new HubResourceStore(4, create);
  const keys = new HubSessionKeys({ stores: [store] });
  return { store, keys, create };
}

async function write(
  store: HubResourceStore,
  key: ReturnType<HubSessionKeys['begin']>,
  input: ResourceInput,
) {
  const ref = await store.write(key, input);
  if ('refused' in ref) throw new Error(ref.refused);
  return ref;
}

describe('HubResourceStore', () => {
  it('offers three writable scopes and one read-only scope and defaults each kind to its scope', async () => {
    const { store, keys } = fixture();
    expect(store.scopes.map(({ name, kinds }) => ({ name, kinds }))).toEqual([
      { name: 'session', kinds: ['transfer'] },
      { name: 'user', kinds: ['script', 'checkpoint'] },
      { name: 'global', kinds: ['script'] },
      { name: 'tools', kinds: [] },
    ]);
    const first = begin(keys, 'alice');
    const inputs: ResourceInput[] = [
      { kind: 'transfer', text: '\u00e4' },
      { kind: 'script', text: 'return 1;' },
      { kind: 'checkpoint', text: '{"step":1}', mime_type: 'application/json' },
    ];
    const refs = await Promise.all(
      inputs.map((input) => write(store, first, input)),
    );
    expect(refs).toEqual([
      {
        uri: expect.stringMatching(/^mcp-abap:\/\/resource\/[0-9a-f]{32}$/),
        kind: 'transfer',
        scope: 'session',
        mime_type: 'text/plain',
        bytes: 2,
      },
      {
        uri: expect.stringMatching(/^mcp-abap:\/\/resource\/[0-9a-f]{32}$/),
        kind: 'script',
        scope: 'user',
        mime_type: 'text/javascript',
        bytes: 9,
      },
      {
        uri: expect.stringMatching(/^mcp-abap:\/\/resource\/[0-9a-f]{32}$/),
        kind: 'checkpoint',
        scope: 'user',
        mime_type: 'application/json',
        bytes: 10,
      },
    ]);
    expect(await store.list(first)).toEqual(refs);
    for (const [index, ref] of refs.entries())
      expect(await store.read(first, ref.uri)).toEqual({
        ...ref,
        text: inputs[index].text,
      });
  });

  it('refuses unsupported scopes, kinds and callers without explaining why', async () => {
    const { store, keys, create } = fixture();
    const user = begin(keys, 'alice');
    const anonymous = begin(keys, 'anonymous', true);
    const missing = keys.begin();
    const cases: [
      ReturnType<HubSessionKeys['begin']>,
      ResourceInput,
      string,
    ][] = [
      [user, { kind: 'transfer', scope: 'other', text: 'x' }, 'other'],
      [user, { kind: 'script', scope: 'session', text: 'x' }, 'session'],
      [user, { kind: 'transfer', scope: 'user', text: 'x' }, 'user'],
      [user, { kind: 'checkpoint', scope: 'global', text: 'x' }, 'global'],
      [user, { kind: 'script', scope: 'global', text: 'x' }, 'global'],
      [anonymous, { kind: 'script', text: 'x' }, 'user'],
      [missing, { kind: 'checkpoint', text: 'x' }, 'user'],
      [anonymous, { kind: 'script', scope: 'global', text: 'x' }, 'global'],
      [missing, { kind: 'script', scope: 'global', text: 'x' }, 'global'],
    ];
    for (const [key, input, scope] of cases)
      expect(await store.write(key, input)).toEqual({
        refused: 'scope',
        scope,
      });
    expect(
      await store.write(anonymous, { kind: 'transfer', text: 'x' }),
    ).toMatchObject({ scope: 'session' });
    expect(create).not.toHaveBeenCalled();
  });

  it('isolates transfers by key and user resources by hub user, even for admins', async () => {
    const { store, keys } = fixture();
    const first = begin(keys, 'alice');
    const second = begin(keys, 'alice');
    const other = begin(keys, 'bob', true);
    const transfer = await write(store, first, {
      kind: 'transfer',
      text: 'data',
    });
    const script = await write(store, first, {
      kind: 'script',
      text: 'return 1;',
    });
    const checkpoint = await write(store, first, {
      kind: 'checkpoint',
      text: 'saved',
    });
    expect(await store.list(first)).toEqual([transfer, script, checkpoint]);
    expect(await store.list(second)).toEqual([script, checkpoint]);
    expect(await store.list(other)).toEqual([]);
    for (const ref of [transfer, script, checkpoint]) {
      expect(await store.read(other, ref.uri)).toBeUndefined();
      expect(await store.discard(other, ref.uri)).toBe(false);
    }
    expect(await store.read(second, transfer.uri)).toBeUndefined();
    expect(await store.discard(second, transfer.uri)).toBe(false);
    expect(await store.read(second, script.uri)).toEqual({
      ...script,
      text: 'return 1;',
    });
    expect(await store.discard(second, checkpoint.uri)).toBe(true);
    expect(await store.discard(second, checkpoint.uri)).toBe(false);
    await keys.retire(first)?.end(async () => {});
    expect(await store.list(first)).toEqual([]);
    expect(await store.list(second)).toEqual([script]);
    expect(await store.read(second, script.uri)).toBeDefined();
    expect(await store.read(second, transfer.uri)).toBeUndefined();
    expect(await store.discard(second, script.uri)).toBe(true);
  });

  it('shares global scripts with identified users, but only admins can discard them', async () => {
    const { store, keys } = fixture();
    const admin = begin(keys, 'admin', true);
    const user = begin(keys, 'alice');
    const anonymous = begin(keys, 'anonymous');
    const ref = await write(store, admin, {
      kind: 'script',
      scope: 'global',
      text: 'return 2;',
    });
    expect(await store.list(user)).toEqual([ref]);
    expect(await store.read(user, ref.uri)).toEqual({
      ...ref,
      text: 'return 2;',
    });
    expect(await store.discard(user, ref.uri)).toBe(false);
    expect(await store.list(anonymous)).toEqual([]);
    expect(await store.read(anonymous, ref.uri)).toBeUndefined();
    expect(await store.discard(anonymous, ref.uri)).toBe(false);
    await keys.retire(admin)?.end(async () => {});
    expect(await store.list(user)).toEqual([ref]);
    expect(await store.discard(begin(keys, 'other-admin', true), ref.uri)).toBe(
      true,
    );
    expect(await store.list(user)).toEqual([]);
  });

  it('uses async identity only for keyless reads and lists, never for discard or keyed calls', async () => {
    const { store, keys } = fixture();
    const admin = begin(keys, 'admin', true);
    const missing = keys.begin();
    const global = await write(store, admin, {
      kind: 'script',
      scope: 'global',
      text: 'shared',
    });
    const user = await write(store, admin, { kind: 'script', text: 'private' });
    const transfer = await write(store, admin, {
      kind: 'transfer',
      text: 'temporary',
    });
    expect(await store.list(undefined)).toEqual([]);
    expect(await store.read(undefined, global.uri)).toBeUndefined();
    await runAsResourceCaller(
      { userId: 'admin', sessionId: undefined, admin: true },
      async () => {
        expect(await store.list(undefined)).toEqual([global]);
        expect(await store.read(undefined, global.uri)).toEqual({
          ...global,
          text: 'shared',
        });
        for (const ref of [user, transfer])
          expect(await store.read(undefined, ref.uri)).toBeUndefined();
        expect(await store.discard(undefined, global.uri)).toBe(false);
        expect(await store.list(missing)).toEqual([]);
        expect(await store.read(missing, global.uri)).toBeUndefined();
        expect(
          await store.write(missing, { kind: 'script', text: 'x' }),
        ).toEqual({ refused: 'scope', scope: 'user' });
      },
    );
    expect(await store.list(admin)).toEqual([transfer, user, global]);
  });

  it('gives a key the admin role of its session’s latest call, whatever that call did', async () => {
    const { store, keys } = fixture();
    const key = begin(keys, 'alice', true);
    const global = await write(store, key, {
      kind: 'script',
      scope: 'global',
      text: 'shared',
    });
    // A later call of the same session without the role, touching no resource.
    runAsResourceCaller(
      { userId: 'alice', sessionId: 'alice', admin: false },
      () => undefined,
    );
    // The script's own calls arrive without a caller scope.
    expect(
      await store.write(key, { kind: 'script', scope: 'global', text: 'x' }),
    ).toEqual({ refused: 'scope', scope: 'global' });
    expect(await store.discard(key, global.uri)).toBe(false);
    // Another session of the same user changes nothing for this key.
    runAsResourceCaller(
      { userId: 'alice', sessionId: 'other', admin: true },
      () => undefined,
    );
    expect(await store.discard(key, global.uri)).toBe(false);
    runAsResourceCaller(
      { userId: 'alice', sessionId: 'alice', admin: true },
      () => undefined,
    );
    expect(await store.discard(key, global.uri)).toBe(true);
  });

  it('does not create persistence for metadata probes or session-only operations without identity', async () => {
    const { store, keys, create } = fixture();
    const key = keys.begin();
    expect(store.scopes).toHaveLength(4);
    const ref = await write(store, key, { kind: 'transfer', text: 'x' });
    expect(await store.read(key, ref.uri)).toBeDefined();
    expect(await store.list(key)).toEqual([ref]);
    await keys.retire(key)?.end(async () => {});
    expect(create).not.toHaveBeenCalled();
  });
  it('stores persistent records with zero vectors and hub ownership, without embedding', async () => {
    const embed = jest.fn(async () => {
      throw new Error('No embedding');
    });
    const rag = new VectorRag(symmetricEmbedder({ embed }));
    const writer = rag.writer();
    const precomputed = jest.spyOn(writer, 'upsertPrecomputedRaw');
    jest.spyOn(rag, 'writer').mockReturnValue(writer);
    const provider: IRagProvider = {
      name: 'test',
      kind: 'vector',
      editable: true,
      supportedScopes: ['global'],
      createCollection: jest.fn(async () => ({
        ok: true as const,
        value: {
          rag,
          editor: {
            upsert: async () => {
              throw new Error('Raw writes required');
            },
            deleteById: async () => {
              throw new Error('Raw writes required');
            },
          },
        },
      })),
    };
    const store = new HubResourceStore(
      4,
      () => new ProviderResourcePersistence(provider, 2),
    );
    const keys = new HubSessionKeys({ stores: [store] });
    const alice = begin(keys, 'alice');
    const bob = begin(keys, 'bob', true);
    expect(provider.createCollection).not.toHaveBeenCalled();
    const script = await write(store, alice, {
      kind: 'script',
      text: 'return 1;',
    });
    const global = await write(store, bob, {
      kind: 'script',
      scope: 'global',
      text: 'return 2;',
    });
    expect(provider.createCollection).toHaveBeenCalledTimes(1);
    expect(provider.createCollection).toHaveBeenCalledWith(
      'h_resources',
      expect.objectContaining({
        scope: 'global',
        collectionName: 'h_resources',
      }),
    );
    expect(precomputed).toHaveBeenCalledWith(
      script.uri.slice(-32),
      'return 1;',
      [0, 0],
      {
        ...script,
        ownerScope: 'global',
        ownerUserId: 'alice',
        authorUserId: 'alice',
        savedAt: expect.any(Number),
      },
    );
    expect(precomputed).toHaveBeenCalledWith(
      global.uri.slice(-32),
      'return 2;',
      [0, 0],
      {
        ...global,
        ownerScope: 'global',
        authorUserId: 'bob',
        savedAt: expect.any(Number),
      },
    );
    expect(await store.read(alice, script.uri)).toEqual({
      ...script,
      text: 'return 1;',
    });
    expect(await store.read(bob, script.uri)).toBeUndefined();
    expect(await store.list(bob)).toEqual([global]);
    expect(
      await runWithSessionId(
        undefined,
        () => store.list(undefined),
        [],
        'alice',
      ),
    ).toEqual([global]);
    expect(await store.discard(bob, script.uri)).toBe(false);
    expect(await store.discard(bob, global.uri)).toBe(true);
    expect(await store.read(alice, global.uri)).toBeUndefined();
    expect(embed).not.toHaveBeenCalled();
  });

  it('bounds UTF-8 bytes per resource, not total bytes or count', async () => {
    const store = new HubResourceStore(DEFAULT_RESOURCE_MAX_MB);
    const key = new LiveSessionKeys().begin();
    const text = 'ä'.repeat(2 * 1024 * 1024);
    for (let i = 0; i < 2; i++) {
      expect(await store.write(key, { kind: 'transfer', text })).toMatchObject({
        bytes: 4 * 1024 * 1024,
      });
    }
    expect(
      await store.write(key, { kind: 'transfer', text: `${text}x` }),
    ).toEqual({ refused: 'too-large', maxMegabytes: 4 });
    expect(await store.list(key)).toHaveLength(2);
    await expect(
      store.write(key, { kind: 'script', text: '', mime_type: '' }),
    ).rejects.toThrow('outside the store');
    await store.endSession(key);
    expect(await store.list(key)).toEqual([]);
  });

  it('uses the default, environment and launch overrides with library validation', async () => {
    expect(resourceMaxMb({}, [])).toBe(DEFAULT_RESOURCE_MAX_MB);
    expect(resourceMaxMb({ MCP_RESOURCE_MAX_MB: '6' }, [])).toBe(6);
    expect(
      resourceMaxMb({ MCP_RESOURCE_MAX_MB: '6' }, ['--resource-max-mb=8']),
    ).toBe(8);
    expect(
      resourceMaxMb({ MCP_RESOURCE_MAX_MB: '6' }, ['--resource-max-mb', '9']),
    ).toBe(9);
    expect(() => resourceMaxMb({}, ['--resource-max-mb'])).toThrow(
      'requires a value',
    );
    for (const value of ['3', '4.5', '0', 'NaN', '999999999999999999']) {
      expect(() => resourceMaxMb({ MCP_RESOURCE_MAX_MB: value }, [])).toThrow(
        'MCP_RESOURCE_MAX_MB',
      );
    }
    const store = new HubResourceStore(
      resourceMaxMb({ MCP_RESOURCE_MAX_MB: '5' }, []),
    );
    const key = new LiveSessionKeys().begin();
    expect(
      await store.write(key, {
        kind: 'transfer',
        text: 'x'.repeat(5 * 1024 * 1024),
      }),
    ).toMatchObject({ bytes: 5 * 1024 * 1024 });
    expect(
      await store.write(key, {
        kind: 'transfer',
        text: 'x'.repeat(5 * 1024 * 1024 + 1),
      }),
    ).toEqual({ refused: 'too-large', maxMegabytes: 5 });
  });
});
