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
  type ResourceTooLarge,
  resourceInputProblem,
  resourceMaxBytes,
  type SessionKey,
} from '@mcp-abap-adt/lib/embeddable';
import { readPositiveIntFrom } from './env-int';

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

/** Session resources only; the library owns the live keys and their lifetime. */
export class HubResourceStore implements IResourceStore {
  private readonly sessions = new Map<
    SessionKey,
    Map<string, ResourceRecord>
  >();
  private readonly maxBytes: number;

  constructor(private readonly maxMegabytes = resourceMaxMb()) {
    this.maxBytes = resourceMaxBytes(maxMegabytes);
  }

  async write(
    key: SessionKey,
    input: ResourceInput,
  ): Promise<ResourceReference | ResourceTooLarge> {
    const problem = resourceInputProblem(input, this.maxBytes);
    if (problem === 'outside-domain')
      throw new Error(RESOURCE_INPUT_OUTSIDE_DOMAIN_WORDS);
    if (problem === 'too-large')
      return { refused: 'too-large', maxMegabytes: this.maxMegabytes };

    let records = this.sessions.get(key);
    if (!records) {
      records = new Map();
      this.sessions.set(key, records);
    }
    let uri: string;
    do {
      uri = RESOURCE_URI_PREFIX + randomBytes(16).toString('hex');
    } while (records.has(uri));
    const reference: ResourceReference = {
      uri,
      kind: input.kind,
      scope: 'session',
      mime_type: mimeTypeOf(input),
      bytes: Buffer.byteLength(input.text),
    };
    records.set(uri, { ...reference, text: input.text });
    return reference;
  }

  async read(
    key: SessionKey | undefined,
    uri: string,
  ): Promise<ResourceRecord | undefined> {
    const record =
      key === undefined ? undefined : this.sessions.get(key)?.get(uri);
    return record && { ...record };
  }

  async list(
    key: SessionKey | undefined,
  ): Promise<readonly ResourceReference[]> {
    if (key === undefined) return [];
    return [...(this.sessions.get(key)?.values() ?? [])].map(
      ({ uri, kind, scope, mime_type, bytes }) => ({
        uri,
        kind,
        scope,
        mime_type,
        bytes,
      }),
    );
  }

  async discard(key: SessionKey | undefined, uri: string): Promise<boolean> {
    if (key === undefined) return false;
    return this.sessions.get(key)?.delete(uri) ?? false;
  }

  async endSession(key: SessionKey): Promise<void> {
    this.sessions.delete(key);
  }
}
