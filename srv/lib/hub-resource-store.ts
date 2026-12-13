import { randomBytes } from 'node:crypto';
import {
  DEFAULT_RESOURCE_MAX_MB,
  type IResourceStore,
  mimeTypeOf,
  RESOURCE_INPUT_OUTSIDE_DOMAIN_WORDS,
  RESOURCE_URI_PREFIX,
  type ResourceInput,
  type ResourceRecord,
  type ResourceReference,
  type ResourceRefused,
  type ResourceScopeInfo,
  type ResourceTooLarge,
  resourceInputProblem,
  resourceMaxBytes,
  type SessionKey,
} from '@mcp-abap-adt/lib/embeddable';
import { readPositiveIntFrom } from './env-int';
import { forgetResourceIdentity, resourceIdentity } from './resource-identity';
import {
  createResourcePersistence,
  type PersistentResource,
  type ResourcePersistence,
} from './resource-persistence';
import {
  type CatalogueResolver,
  executorToolResources,
  toolCataloguePrefix,
} from './tool-catalogue-resources';

/** The local .env is loaded without overriding environment; launch flags win. */
export function resourceMaxMb(
  env: NodeJS.ProcessEnv = process.env,
  launch: readonly string[] = process.argv.slice(2),
): number {
  env = { ...env };
  for (let i = 0; i < launch.length; i++) {
    const arg = launch[i];
    if (arg.startsWith('--resource-max-mb=')) {
      env.MCP_RESOURCE_MAX_MB = arg.slice('--resource-max-mb='.length);
    } else if (arg === '--resource-max-mb') {
      const next = launch[++i];
      if (!next || next.startsWith('--'))
        throw new Error('--resource-max-mb requires a value');
      env.MCP_RESOURCE_MAX_MB = next;
    }
  }
  const max =
    readPositiveIntFrom(env, 'MCP_RESOURCE_MAX_MB') ?? DEFAULT_RESOURCE_MAX_MB;
  resourceMaxBytes(max, 'MCP_RESOURCE_MAX_MB');
  return max;
}

const scopes: readonly ResourceScopeInfo[] = [
  {
    name: 'session',
    description: 'Transfers kept in this session only, until it ends.',
    kinds: ['transfer'],
  },
  {
    name: 'user',
    description: 'Scripts and checkpoints saved for your user across sessions.',
    kinds: ['script', 'checkpoint'],
  },
  {
    name: 'global',
    description:
      'Scripts shared by all identified hub users; only administrators may write or discard them.',
    kinds: ['script'],
  },
  {
    name: 'tools',
    description: 'Read-only executor tool catalogue.',
    kinds: [],
  },
];

function referenceOf({
  uri,
  kind,
  scope,
  mime_type,
  bytes,
}: ResourceRecord): ResourceReference {
  return { uri, kind, scope, mime_type, bytes };
}

function recordOf(record: ResourceRecord): ResourceRecord {
  return { ...referenceOf(record), text: record.text };
}

function reaches(
  key: SessionKey | undefined,
  record: PersistentResource,
): boolean {
  const identity = resourceIdentity(key);
  return (
    !!identity &&
    (record.scope === 'global' ||
      ((key !== undefined || identity.sessionId !== undefined) &&
        record.ownerUserId === identity.userId))
  );
}

/** Session transfers in memory; user and global resources in the hub store. */
export class HubResourceStore implements IResourceStore {
  readonly scopes = scopes;
  private readonly sessions = new Map<
    SessionKey,
    Map<string, ResourceRecord>
  >();
  private readonly maxBytes: number;
  private persistence?: ResourcePersistence;

  constructor(
    private readonly maxMegabytes = resourceMaxMb(),
    private readonly createPersistence = createResourcePersistence,
    private readonly catalogue: CatalogueResolver = executorToolResources,
  ) {
    this.maxBytes = resourceMaxBytes(maxMegabytes);
  }

  private persistent(): ResourcePersistence {
    this.persistence ??= this.createPersistence();
    return this.persistence;
  }

  async write(
    key: SessionKey,
    input: ResourceInput,
  ): Promise<ResourceReference | ResourceTooLarge | ResourceRefused> {
    const problem = resourceInputProblem(input, this.maxBytes);
    if (problem === 'outside-domain')
      throw new Error(RESOURCE_INPUT_OUTSIDE_DOMAIN_WORDS);
    const scope =
      input.scope ?? (input.kind === 'transfer' ? 'session' : 'user');
    const offered = scopes.find((candidate) => candidate.name === scope);
    const identity = resourceIdentity(key);
    if (
      !offered?.kinds.includes(input.kind) ||
      (scope !== 'session' && !identity) ||
      (scope === 'global' && !identity?.admin)
    )
      return { refused: 'scope', scope };
    if (problem === 'too-large')
      return { refused: 'too-large', maxMegabytes: this.maxMegabytes };

    const uri = RESOURCE_URI_PREFIX + randomBytes(16).toString('hex');
    const reference: ResourceReference = {
      uri,
      kind: input.kind,
      scope,
      mime_type: mimeTypeOf(input),
      bytes: Buffer.byteLength(input.text),
    };
    if (scope === 'session') {
      let records = this.sessions.get(key);
      if (!records) {
        records = new Map();
        this.sessions.set(key, records);
      }
      records.set(uri, { ...reference, text: input.text });
    } else if (identity) {
      const record = {
        ...reference,
        text: input.text,
        authorUserId: identity.userId,
        savedAt: Date.now(),
      };
      if (scope === 'user' && input.kind !== 'transfer')
        await this.persistent().save({
          ...record,
          scope,
          kind: input.kind,
          ownerUserId: identity.userId,
        });
      else if (scope === 'global' && input.kind === 'script')
        await this.persistent().save({ ...record, scope, kind: input.kind });
    }
    return reference;
  }

  private sessionRecords(key: SessionKey | undefined): ResourceRecord[] {
    if (key !== undefined) return [...(this.sessions.get(key)?.values() ?? [])];
    const caller = resourceIdentity(undefined);
    if (!caller?.sessionId) return [];
    return [...this.sessions].flatMap(([ownerKey, records]) => {
      const owner = resourceIdentity(ownerKey);
      return owner?.userId === caller.userId &&
        owner.sessionId === caller.sessionId
        ? [...records.values()]
        : [];
    });
  }

  async read(
    key: SessionKey | undefined,
    uri: string,
  ): Promise<ResourceRecord | undefined> {
    const identity = resourceIdentity(key);
    if (uri.startsWith(toolCataloguePrefix))
      return identity
        ? (await this.catalogue(identity)).find((record) => record.uri === uri)
        : undefined;
    const record =
      key === undefined
        ? this.sessionRecords(key).find((record) => record.uri === uri)
        : this.sessions.get(key)?.get(uri);
    if (record) return recordOf(record);
    if (!resourceIdentity(key)) return undefined;
    const saved = await this.persistent().read(uri);
    return saved && reaches(key, saved) ? recordOf(saved) : undefined;
  }

  async list(
    key: SessionKey | undefined,
  ): Promise<readonly ResourceReference[]> {
    const records = this.sessionRecords(key);
    const identity = resourceIdentity(key);
    if (identity) {
      records.push(...(await this.catalogue(identity)));
      const saved = await this.persistent().list();
      for (const scope of ['user', 'global']) {
        for (const record of saved) {
          if (record.scope === scope && reaches(key, record))
            records.push(record);
        }
      }
    }
    return records.map(referenceOf);
  }

  async discard(key: SessionKey | undefined, uri: string): Promise<boolean> {
    if (key === undefined || uri.startsWith(toolCataloguePrefix)) return false;
    if (this.sessions.get(key)?.delete(uri)) return true;
    if (!resourceIdentity(key)) return false;
    const saved = await this.persistent().read(uri);
    if (
      !saved ||
      !reaches(key, saved) ||
      (saved.scope === 'global' && !resourceIdentity(key)?.admin)
    )
      return false;
    return this.persistent().delete(uri);
  }

  async endSession(key: SessionKey): Promise<void> {
    this.sessions.delete(key);
    forgetResourceIdentity(key);
  }
}
