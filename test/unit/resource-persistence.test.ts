import {
  type IRetrievalEmbedder,
  RagError,
  VectorRagProvider,
} from '@mcp-abap-adt/llm-agent';
import { parseRagConfig, type RagBackendKind } from '../../srv/agent-config';
import {
  PROVIDER_DEFAULT_DIMENSION,
  type RagCtors,
} from '../../srv/lib/rag-provider-factory';
import {
  createResourcePersistence,
  MemoryResourcePersistence,
  type PersistentResource,
  ProviderResourcePersistence,
} from '../../srv/lib/resource-persistence';

const record: PersistentResource = {
  uri: 'mcp-abap://resource/0123456789abcdef0123456789abcdef',
  kind: 'script',
  scope: 'user',
  ownerUserId: 'alice',
  authorUserId: 'alice',
  mime_type: 'text/javascript',
  text: 'return 1;',
  bytes: 9,
  savedAt: 1,
};

function config(persistent: RagBackendKind) {
  const env = {
    LLM_AGENT_RAG_BACKEND: persistent,
    LLM_AGENT_SESSION_RAG_BACKEND: 'pg-vector',
    LLM_AGENT_SESSION_STORE: persistent === 'pg-vector' ? 'none' : 'pg-vector',
    LLM_AGENT_PG_URL: 'postgres://localhost/db',
    LLM_AGENT_QDRANT_URL: 'http://localhost:6433',
    LLM_AGENT_QDRANT_PREFIX: 'test-hub',
    LLM_AGENT_EMBEDDING_DIMENSION: '768',
    VCAP_SERVICES: JSON.stringify({
      hana: [
        {
          name: 'hdi',
          credentials: {
            host: 'localhost',
            port: '30015',
            schema: 'TEST',
            user: 'u',
            password: 'p',
          },
        },
      ],
    }),
  };
  return { env, rag: parseRagConfig(env, { provider: 'openai' }) };
}

function fakes() {
  const constructed: {
    kind: RagBackendKind;
    provider: VectorRagProvider;
    embedder: IRetrievalEmbedder;
  }[] = [];
  const ctor = (kind: RagBackendKind) =>
    class extends VectorRagProvider {
      constructor({ embedder }: { embedder: IRetrievalEmbedder }) {
        super({ name: kind, embedder, supportedScopes: ['global'] });
        jest.spyOn(embedder, 'embedDocument');
        jest.spyOn(embedder, 'embedQuery');
        jest.spyOn<VectorRagProvider, 'createCollection'>(
          this,
          'createCollection',
        );
        constructed.push({ kind, provider: this, embedder });
      }
    };
  const ctors: RagCtors = {
    HanaVectorRagProvider: ctor('hana-vector'),
    PgVectorRagProvider: ctor('pg-vector'),
    QdrantRagProvider: ctor('qdrant'),
  };
  return { constructed, ctors };
}

describe('createResourcePersistence', () => {
  it.each([
    ['hana-vector', 'h_resources', PROVIDER_DEFAULT_DIMENSION],
    ['pg-vector', 'h_resources', PROVIDER_DEFAULT_DIMENSION],
    ['qdrant', 'test-hub_h_resources', 1],
  ] as const)(
    'uses the persistent %s class, with explicit dimension and no embedding',
    async (kind, storeName, dimension) => {
      const { env, rag } = config(kind);
      const { constructed, ctors } = fakes();
      const store = createResourcePersistence(rag, env, ctors);
      expect(store).toBeInstanceOf(ProviderResourcePersistence);
      expect(constructed).toHaveLength(1);
      const [entry] = constructed;
      expect(entry.kind).toBe(kind);
      await store.save(record);
      expect(entry.provider.createCollection).toHaveBeenCalledWith(
        storeName,
        expect.objectContaining({
          scope: 'global',
          collectionName: 'h_resources',
          dimension,
        }),
      );
      expect(await store.read(record.uri)).toEqual(record);
      expect(await store.list()).toEqual([record]);
      expect(await store.delete(record.uri)).toBe(true);
      expect(entry.embedder.embedDocument).not.toHaveBeenCalled();
      expect(entry.embedder.embedQuery).not.toHaveBeenCalled();
    },
  );

  it.each(['in-memory', 'vector'] as const)(
    'uses memory for the non-persistent %s class even with persistent sessions',
    async (kind) => {
      const { env, rag } = config(kind);
      const { constructed, ctors } = fakes();
      const store = createResourcePersistence(rag, env, ctors);
      expect(store).toBeInstanceOf(MemoryResourcePersistence);
      expect(constructed).toEqual([]);
      await store.save(record);
      expect(await store.read(record.uri)).toEqual(record);
    },
  );

  it('throws on invalid persistent backend configuration', () => {
    const { rag } = config('qdrant');
    expect(() =>
      createResourcePersistence({ ...rag, qdrant: undefined }),
    ).toThrow('rag.qdrant is missing');
  });

  it('propagates a provider failure and retries the provider instead of falling back to memory', async () => {
    const { env, rag } = config('qdrant');
    const { constructed, ctors } = fakes();
    const store = createResourcePersistence(rag, env, ctors);
    const error = new RagError('unavailable', 'CONNECTION_ERROR');
    jest
      .spyOn(constructed[0].provider, 'createCollection')
      .mockResolvedValueOnce({
        ok: false,
        error,
      });
    await expect(store.save(record)).rejects.toBe(error);
    await store.save(record);
    expect(await store.read(record.uri)).toEqual(record);
    expect(constructed[0].provider.createCollection).toHaveBeenCalledTimes(2);
  });
});
