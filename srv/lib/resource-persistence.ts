import { RESOURCE_URI_PREFIX } from '@mcp-abap-adt/lib/embeddable';
import type {
  IRag,
  IRagBackendWriter,
  IRagProvider,
  IRagScanner,
} from '@mcp-abap-adt/llm-agent';
import { isRagScanner, stampRagOwner } from '@mcp-abap-adt/llm-agent';
import { z } from 'zod';
import { getAgentConfig, type RagConfig } from '../agent-config';
import { ensureResourceStore, storePrefixFor } from './collection-persistence';
import {
  createCollectionProvider,
  defaultCtors,
  isPersistentKind,
  PROVIDER_DEFAULT_DIMENSION,
  type RagCtors,
} from './rag-provider-factory';

const fields = {
  uri: z.string().regex(/^mcp-abap:\/\/resource\/[0-9a-f]{32}$/),
  mime_type: z.string().min(1).max(127),
  bytes: z.number().int().nonnegative(),
  text: z.string(),
  authorUserId: z.string().min(1),
  savedAt: z.number().finite(),
};
const schema = z.discriminatedUnion('scope', [
  z.object({
    ...fields,
    scope: z.literal('user'),
    kind: z.enum(['script', 'checkpoint']),
    ownerUserId: z.string().min(1),
  }),
  z.object({
    ...fields,
    scope: z.literal('global'),
    kind: z.literal('script'),
  }),
]);

export type PersistentResource = z.infer<typeof schema>;

export interface ResourcePersistence {
  save(record: PersistentResource): Promise<void>;
  read(uri: string): Promise<PersistentResource | undefined>;
  list(): Promise<PersistentResource[]>;
  delete(uri: string): Promise<boolean>;
}

export class MemoryResourcePersistence implements ResourcePersistence {
  private readonly records = new Map<string, PersistentResource>();

  async save(record: PersistentResource): Promise<void> {
    this.records.set(record.uri, record);
  }
  async read(uri: string): Promise<PersistentResource | undefined> {
    return this.records.get(uri);
  }
  async list(): Promise<PersistentResource[]> {
    return [...this.records.values()];
  }
  async delete(uri: string): Promise<boolean> {
    return this.records.delete(uri);
  }
}

type Opened = {
  scanner: IRagScanner;
  rag: IRag;
  writer: IRagBackendWriter &
    Required<Pick<IRagBackendWriter, 'upsertPrecomputedRaw'>>;
};

/** The physical store is hub-owned; resource access is checked by HubResourceStore. */
export class ProviderResourcePersistence implements ResourcePersistence {
  private opening?: Promise<Opened>;
  private readonly zeroVector: number[];

  constructor(
    private readonly provider: IRagProvider,
    dimension: number,
    private readonly storePrefix?: string,
  ) {
    this.zeroVector = new Array<number>(dimension).fill(0);
  }

  private store(): Promise<Opened> {
    if (!this.opening) {
      const run = this.open().catch((error) => {
        if (this.opening === run) this.opening = undefined;
        throw error;
      });
      this.opening = run;
    }
    return this.opening;
  }

  private async open(): Promise<Opened> {
    const result = await ensureResourceStore(
      this.provider,
      this.zeroVector.length,
      this.storePrefix,
    );
    if (!result.ok) throw result.error;
    const writer = result.value.writer?.();
    if (!writer?.upsertPrecomputedRaw)
      throw new Error(
        'resource store requires upsertPrecomputedRaw; resources are never embedded',
      );
    if (!isRagScanner(result.value))
      throw new Error('resource store cannot be scanned');
    return {
      scanner: result.value,
      rag: result.value,
      writer: writer as Opened['writer'],
    };
  }

  async save(record: PersistentResource): Promise<void> {
    const { text, ...metadata } = record;
    const { writer } = await this.store();
    const result = await writer.upsertPrecomputedRaw(
      record.uri.slice(RESOURCE_URI_PREFIX.length),
      text,
      this.zeroVector,
      stampRagOwner(metadata, { scope: 'global' }),
    );
    if (!result.ok) throw result.error;
  }

  async read(uri: string): Promise<PersistentResource | undefined> {
    if (!fields.uri.safeParse(uri).success) return undefined;
    const { rag } = await this.store();
    const result = await rag.getById(uri.slice(RESOURCE_URI_PREFIX.length));
    if (!result.ok) throw result.error;
    if (!result.value) return undefined;
    const parsed = schema.safeParse({
      ...result.value.metadata,
      text: result.value.text,
    });
    return parsed.success && parsed.data.uri === uri ? parsed.data : undefined;
  }

  async list(): Promise<PersistentResource[]> {
    const { scanner } = await this.store();
    const records: PersistentResource[] = [];
    let cursor: string | undefined;
    do {
      const page = await scanner.scan(cursor === undefined ? {} : { cursor });
      if (!page.ok) throw page.error;
      for (const row of page.value.records) {
        const parsed = schema.safeParse({ ...row.metadata, text: row.text });
        if (parsed.success && parsed.data.uri === RESOURCE_URI_PREFIX + row.id)
          records.push(parsed.data);
      }
      if (page.value.cursor !== undefined && page.value.cursor === cursor)
        throw new Error('resource store scan did not advance');
      cursor = page.value.cursor;
    } while (cursor !== undefined);
    return records;
  }

  async delete(uri: string): Promise<boolean> {
    const { writer } = await this.store();
    const result = await writer.deleteByIdRaw(
      uri.slice(RESOURCE_URI_PREFIX.length),
    );
    if (!result.ok) throw result.error;
    return result.value;
  }
}

const neverEmbedded = async (): Promise<never> => {
  throw new Error('resources are never embedded');
};

export function createResourcePersistence(
  rag: RagConfig = getAgentConfig().rag,
  env: NodeJS.ProcessEnv = process.env,
  ctors: RagCtors = defaultCtors,
): ResourcePersistence {
  const kind = rag.backends.persistent;
  // Resources stay in memory only when the hub's persistent collections do too.
  if (!isPersistentKind(kind)) return new MemoryResourcePersistence();
  const provider = createCollectionProvider(
    rag,
    { retrieval: { embedDocument: neverEmbedded, embedQuery: neverEmbedded } },
    env,
    ctors,
  );
  if (!provider) throw new Error(`no provider for resource store "${kind}"`);
  // Qdrant has independent collection dimensions; resources need only one zero.
  const dimension = kind === 'qdrant' ? 1 : PROVIDER_DEFAULT_DIMENSION;
  return new ProviderResourcePersistence(
    provider,
    dimension,
    storePrefixFor(kind, rag.qdrant?.prefix),
  );
}
