import { AsyncLocalStorage } from 'node:async_hooks';
import { LiveSessionKeys, type SessionKey } from '@mcp-abap-adt/lib/embeddable';
import cds from '@sap/cds';
import {
  getRagCallerIdentity,
  getRequestSessionId,
  getRequestUserId,
  type RagCallerIdentity,
} from '../request-session';
import type { ExpositionLevel } from './exposition';
import type { SystemType } from './system-type';

export interface ResourceIdentity {
  readonly userId: string;
  readonly sessionId: string | undefined;
  readonly admin: boolean;
  readonly exposition?: ExpositionLevel[];
  readonly channel?: RagCallerIdentity['channel'];
  readonly systemType?: SystemType;
}

type ResourceOwner = Pick<ResourceIdentity, 'userId' | 'sessionId'>;

export const resourceIdentityScope = new AsyncLocalStorage<ResourceIdentity>();
/** Each library key's owner, fixed at its start. */
const owners = new Map<SessionKey, ResourceOwner>();
/** The roles of each hub session's latest call, by user and session. */
const roles = new Map<
  string,
  Pick<ResourceIdentity, 'admin' | 'exposition' | 'channel' | 'systemType'>
>();

function roleKey({ userId, sessionId }: ResourceOwner): string {
  return `${userId}\u0000${sessionId ?? ''}`;
}

function identified(identity: ResourceIdentity | undefined) {
  return identity?.userId && identity.userId !== 'anonymous'
    ? identity
    : undefined;
}

/**
 * Runs one call of a hub session as the resource caller. Its roles
 * become the roles of every library key of that session, a script's later
 * calls (no caller scope) included: a role lost since the run started is
 * lost to the run too.
 */
export function runAsResourceCaller<T>(
  identity: ResourceIdentity,
  work: () => T,
): T {
  if (identified(identity))
    roles.set(roleKey(identity), {
      admin: identity.admin,
      exposition: identity.exposition && [...identity.exposition],
      channel: identity.channel,
      systemType: identity.systemType,
    });
  return resourceIdentityScope.run(identity, work);
}

/** Capture the hub caller when the library creates its opaque session key. */
export class HubSessionKeys extends LiveSessionKeys {
  override begin(): SessionKey {
    const key = super.begin();
    const identity = identified(resourceIdentityScope.getStore());
    if (identity)
      owners.set(key, {
        userId: identity.userId,
        sessionId: identity.sessionId,
      });
    return key;
  }
}

/** The key's owner as recorded at its start, with its session's latest role. */
export function resourceIdentity(
  key: SessionKey | undefined,
): ResourceIdentity | undefined {
  if (key !== undefined) {
    const owner = owners.get(key);
    return (
      owner && { ...owner, ...(roles.get(roleKey(owner)) ?? { admin: false }) }
    );
  }
  const scoped = resourceIdentityScope.getStore();
  if (scoped) return identified(scoped);
  return identified({
    userId: getRequestUserId() ?? cds.context?.user?.id ?? '',
    sessionId: getRequestSessionId(),
    admin: getRagCallerIdentity().admin,
  });
}

export function forgetResourceIdentity(key: SessionKey): void {
  const owner = owners.get(key);
  owners.delete(key);
  if (!owner) return;
  const role = roleKey(owner);
  for (const other of owners.values()) if (roleKey(other) === role) return;
  roles.delete(role);
}
