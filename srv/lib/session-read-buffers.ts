import {
  DEFAULT_READ_BUFFER_MB,
  InstanceEnvelopes,
  InstanceReadBuffer,
  type ReadBufferScope,
} from '@mcp-abap-adt/lib/embeddable';
import { readPositiveIntFrom } from './env-int';

/** Local .env is loaded without overriding environment; launch flags win. */
export function readOptions(
  env: NodeJS.ProcessEnv = process.env,
  launch: readonly string[] = process.argv.slice(2),
) {
  const flags: Readonly<Record<string, string>> = {
    '--read-buffer': 'LLM_AGENT_READ_BUFFER',
    '--read-buffer-mb': 'LLM_AGENT_READ_BUFFER_MB',
    '--batch-open-envelopes': 'LLM_AGENT_BATCH_OPEN_ENVELOPES',
    '--batch-keep-raw-parts': 'LLM_AGENT_BATCH_KEEP_RAW_PARTS',
    '--batch-parts-per-envelope': 'LLM_AGENT_BATCH_PARTS_PER_ENVELOPE',
    '--requests-in-flight': 'LLM_AGENT_REQUESTS_IN_FLIGHT',
  };
  env = { ...env };
  for (let i = 0; i < launch.length; i++) {
    const arg = launch[i];
    const split = arg.indexOf('=');
    const flag = split < 0 ? arg : arg.slice(0, split);
    if (!Object.hasOwn(flags, flag)) continue;
    const name = flags[flag];
    const next = launch[i + 1];
    if (split >= 0) env[name] = arg.slice(split + 1);
    else if (next !== undefined && !next.startsWith('--')) {
      env[name] = next;
      i++;
    } else if (flag === '--read-buffer' || flag === '--batch-keep-raw-parts')
      env[name] = 'true';
    else throw new Error(`${flag} requires a value`);
  }
  const enabled = env.LLM_AGENT_READ_BUFFER?.trim();
  if (enabled && enabled !== 'true' && enabled !== 'false')
    throw new Error('Invalid LLM_AGENT_READ_BUFFER: expected true or false');
  const rawParts = env.LLM_AGENT_BATCH_KEEP_RAW_PARTS?.trim();
  if (rawParts && rawParts !== 'true' && rawParts !== 'false')
    throw new Error(
      'Invalid LLM_AGENT_BATCH_KEEP_RAW_PARTS: expected true or false',
    );
  const maxMegabytes = readPositiveIntFrom(env, 'LLM_AGENT_READ_BUFFER_MB');
  if (enabled === 'false' && maxMegabytes !== undefined)
    throw new Error(
      'LLM_AGENT_READ_BUFFER_MB cannot be set with LLM_AGENT_READ_BUFFER=false',
    );
  return {
    enabled: enabled !== 'false',
    maxMegabytes: maxMegabytes ?? DEFAULT_READ_BUFFER_MB,
    openEnvelopes: readPositiveIntFrom(env, 'LLM_AGENT_BATCH_OPEN_ENVELOPES'),
    keepRawParts: rawParts === 'true',
    partsPerEnvelope: readPositiveIntFrom(
      env,
      'LLM_AGENT_BATCH_PARTS_PER_ENVELOPE',
    ),
    requestsInFlight: readPositiveIntFrom(env, 'LLM_AGENT_REQUESTS_IN_FLIGHT'),
  };
}

export function createEnvelopeOwner(): InstanceEnvelopes {
  const options = readOptions();
  return new InstanceEnvelopes({
    keepRawParts: options.keepRawParts,
    openEnvelopes: options.openEnvelopes,
  });
}

interface SessionBuffer {
  buffer: InstanceReadBuffer;
  scopes: Map<string, ReadBufferScope>;
}

/** No independent lifetime: the hub's session teardown drops its buffer. */
export class SessionReadBuffers {
  private readonly sessions = new Map<string, SessionBuffer>();

  scope(
    userId: string,
    sessionId: string,
    sapIdentity: string,
  ): ReadBufferScope | undefined {
    const options = readOptions();
    if (
      !options.enabled ||
      !userId ||
      userId === 'anonymous' ||
      !sessionId ||
      !sapIdentity
    )
      return undefined;
    const key = JSON.stringify([userId, sessionId]);
    let session = this.sessions.get(key);
    if (!session) {
      session = {
        buffer: new InstanceReadBuffer({ maxMegabytes: options.maxMegabytes }),
        scopes: new Map(),
      };
      this.sessions.set(key, session);
    }
    const scopeKey = JSON.stringify([userId, sessionId, sapIdentity]);
    let scope = session.scopes.get(scopeKey);
    if (!scope) {
      scope = session.buffer.scope(scopeKey);
      session.scopes.set(scopeKey, scope);
    }
    return scope;
  }

  has(userId: string, sessionId: string): boolean {
    return this.sessions.has(JSON.stringify([userId, sessionId]));
  }

  release(userId: string, sessionId: string): void {
    this.sessions.delete(JSON.stringify([userId, sessionId]));
  }
}

export const sessionReadBuffers = new SessionReadBuffers();
