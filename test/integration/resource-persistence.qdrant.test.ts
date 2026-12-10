/** Run against an isolated local Qdrant, using LLM_AGENT_QDRANT_URL. */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { parseRagConfig } from '../../srv/agent-config';
import {
  createResourcePersistence,
  type PersistentResource,
} from '../../srv/lib/resource-persistence';

const url = process.env.LLM_AGENT_QDRANT_URL;
if (url && /:6333\b/.test(url)) throw new Error('use an isolated Qdrant port');
const d = url ? describe : describe.skip;
const prefix = `clh-resources-${randomBytes(8).toString('hex')}`;
const storeName = `${prefix}_h_resources`;
const catalogName = `${prefix}-collections-catalog`;

async function qdrant(path: string, init?: RequestInit) {
  const response = await fetch(`${url}${path}`, init);
  if (!response.ok)
    throw new Error(
      `${path}: HTTP ${response.status} ${await response.text()}`,
    );
  return response.json();
}

d('resource persistence on Qdrant', () => {
  afterAll(async () => {
    for (const name of [storeName, catalogName])
      await qdrant(`/collections/${name}`, { method: 'DELETE' });
  });

  it('creates a one-dimensional store without embedding and reopens both scopes', async () => {
    const rag = parseRagConfig(
      {
        LLM_AGENT_RAG_BACKEND: 'qdrant',
        LLM_AGENT_QDRANT_URL: url,
        LLM_AGENT_QDRANT_PREFIX: prefix,
        LLM_AGENT_EMBEDDING_DIMENSION: '768',
      },
      { provider: 'openai' },
    );
    const user: PersistentResource = {
      uri: 'mcp-abap://resource/0123456789abcdef0123456789abcdef',
      scope: 'user',
      kind: 'checkpoint',
      mime_type: 'text/plain',
      bytes: 5,
      text: 'saved',
      ownerUserId: 'alice',
      authorUserId: 'alice',
      savedAt: 1,
    };
    const global: PersistentResource = {
      uri: 'mcp-abap://resource/fedcba9876543210fedcba9876543210',
      scope: 'global',
      kind: 'script',
      mime_type: 'text/javascript',
      bytes: 9,
      text: 'return 2;',
      authorUserId: 'admin',
      savedAt: 2,
    };
    const first = createResourcePersistence(rag);
    await first.save(user);
    await first.save(global);

    const info = z
      .object({
        result: z.object({
          config: z.object({
            params: z.object({ vectors: z.object({ size: z.number() }) }),
          }),
        }),
      })
      .parse(await qdrant(`/collections/${storeName}`));
    expect(info.result.config.params.vectors.size).toBe(1);

    // Fresh provider and persistence instance, as after a hub restart.
    const reopened = createResourcePersistence(rag);
    expect(await reopened.read(user.uri)).toEqual(user);
    expect(await reopened.read(global.uri)).toEqual(global);
    expect(await reopened.list()).toEqual(
      expect.arrayContaining([user, global]),
    );
    expect(await reopened.list()).toHaveLength(2);
    expect(await reopened.delete(user.uri)).toBe(true);
    expect(await reopened.delete(global.uri)).toBe(true);
    expect(await first.list()).toEqual([]);
  });
});
