import type { SapConfig } from '@mcp-abap-adt/connection';
import { CloudSdkAbapConnection } from './CloudSdkAbapConnection';
import { registerFreshConnection } from './fresh-connections';

export interface ConnectionOptions {
  sapConfig: SapConfig;
  destinationName: string;
  sessionId?: string;
}

/** Build a connection to a named SAP destination. */
export function createConnection(
  options: ConnectionOptions,
): CloudSdkAbapConnection {
  const { sapConfig, destinationName, sessionId } = options;
  if (!destinationName?.trim()) {
    throw new Error('An SAP destination name is required.');
  }
  const connection = new CloudSdkAbapConnection(
    sapConfig,
    destinationName,
    sessionId,
  );
  registerFreshConnection(connection, () =>
    createConnection({ ...options, sapConfig: { ...sapConfig } }),
  );
  return connection;
}
