import {
  DEFAULT_RESOURCE_MAX_MB,
  LiveSessionKeys,
  type ResourceInput,
} from '@mcp-abap-adt/lib/embeddable';
import {
  HubResourceStore,
  resourceMaxMb,
} from '../../srv/lib/hub-resource-store';

describe('HubResourceStore', () => {
  it('isolates session resources, including scripts and checkpoints, by live key', async () => {
    const store = new HubResourceStore(4);
    const keys = new LiveSessionKeys({ stores: [store] });
    const first = keys.begin();
    const second = keys.begin();
    const inputs: ResourceInput[] = [
      { kind: 'transfer', text: 'ä' },
      { kind: 'script', text: 'return 1;' },
      { kind: 'checkpoint', text: '{"step":1}', mime_type: 'application/json' },
    ];
    const refs = await Promise.all(
      inputs.map((input) => store.write(first, input)),
    );
    const other = await store.write(second, {
      kind: 'transfer',
      text: 'other',
    });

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
        scope: 'session',
        mime_type: 'text/javascript',
        bytes: 9,
      },
      {
        uri: expect.stringMatching(/^mcp-abap:\/\/resource\/[0-9a-f]{32}$/),
        kind: 'checkpoint',
        scope: 'session',
        mime_type: 'application/json',
        bytes: 10,
      },
    ]);
    expect(await store.list(first)).toEqual(refs);
    expect(await store.list(second)).toEqual([other]);
    expect(await store.list(undefined)).toEqual([]);
    for (const [index, ref] of refs.entries()) {
      if ('refused' in ref) throw new Error(ref.refused);
      expect(await store.read(first, ref.uri)).toEqual({
        ...ref,
        text: inputs[index].text,
      });
      expect(await store.read(second, ref.uri)).toBeUndefined();
      expect(await store.read(undefined, ref.uri)).toBeUndefined();
      expect(await store.discard(second, ref.uri)).toBe(false);
      expect(await store.discard(undefined, ref.uri)).toBe(false);
    }
    const firstRef = refs[0];
    if ('refused' in firstRef) throw new Error(firstRef.refused);
    expect(await store.discard(first, firstRef.uri)).toBe(true);
    expect(await store.discard(first, firstRef.uri)).toBe(false);
    expect(await store.read(first, firstRef.uri)).toBeUndefined();
    expect(await store.list(first)).toEqual(refs.slice(1));
    const scriptUri = 'mcp-abap://scripts/example.js';
    expect(await store.read(first, scriptUri)).toBeUndefined();
    expect(await store.read(undefined, scriptUri)).toBeUndefined();
    expect(await store.discard(first, scriptUri)).toBe(false);
    await keys.retire(first)?.end(async () => {});
    expect(await store.list(first)).toEqual([]);
    expect(await store.list(second)).toEqual([other]);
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
