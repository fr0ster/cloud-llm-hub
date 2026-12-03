import {
  forgetSessionDestination,
  getCollectionRegistry,
  isProvidersReady,
} from '../agent-manager';
import { clearSession, hasSessionHistory } from '../session-store';
import {
  deleteCollectionOverrides,
  hasCollectionOverrides,
} from './collection-toggle';
import { hasDialogueState } from './dialogue-store';
import { hasRunRecord } from './run-record-store';
import { disposeSessionLlms } from './session-llms';
import { sessionReadBuffers } from './session-read-buffers';

/**
 * Every store keyed by one session, in one place.
 *
 * Logout, clear-chat and eviction each used to remember their own list, and
 * each remembered a different one: the history and the collections were
 * cleared, the destination never was, and a map nothing wrote was cleared on
 * every path. A bound that dropped only the history would be theatre — the
 * documents are where most of the memory is.
 *
 * Synchronous on purpose. Retention calls it inside the same turn of the event
 * loop in which it decided the session could go (Task 5), so nothing can take a
 * lease between the decision and the deletion.
 */
export function deleteSessionState(userId: string, sessionId: string): void {
  sessionReadBuffers.release(userId, sessionId);
  disposeSessionLlms({ userId, key: sessionId });
  deleteCollectionOverrides(userId, sessionId);
  clearSession(sessionId, userId);
  forgetSessionDestination(userId, sessionId);
  // Before startup has built the providers there is no registry, and so no
  // session collection to remove.
  if (isProvidersReady())
    getCollectionRegistry().deleteSessionCollections(userId, sessionId);
}

/**
 * Whether this session still holds turns, unexpired run and
 * dialogue records, or session collections. The destination name is not counted — a few bytes
 * that would keep a session retained after everything else had gone.
 */
export function hasSessionState(userId: string, sessionId: string): boolean {
  return (
    sessionReadBuffers.has(userId, sessionId) ||
    hasCollectionOverrides(userId, sessionId) ||
    hasSessionHistory(sessionId, userId) ||
    hasRunRecord(userId, sessionId) ||
    hasDialogueState(userId, sessionId) ||
    (isProvidersReady() &&
      getCollectionRegistry().hasSessionCollections(userId, sessionId))
  );
}
