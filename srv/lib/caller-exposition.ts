import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExpositionLevel } from './exposition';
import type { SystemType } from './system-type';

export const callerExposition = new AsyncLocalStorage<{
  exposition: ExpositionLevel[] | undefined;
  systemType?: SystemType;
}>();

/** Bind profile grants before a headless call has a SAP connection. */
export function runWithCallerExposition<T>(
  exposition: ExpositionLevel[] | undefined,
  run: () => T,
  systemType?: SystemType,
): T {
  return callerExposition.run({ exposition, systemType }, run);
}
