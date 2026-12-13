/** Request headers are scoped here; identity is shared across the authenticated session. */

import {
  getRequestContext,
  type RequestContext,
  requestContextFromHeaders,
  runWithRequestContext,
  type SystemContextResolver,
  type SystemContextRules,
} from '@mcp-abap-adt/lib/request-context';
import {
  cachedSystemIdentity,
  isCloudSystemIdentity,
  resolveSystemIdentity,
} from './system-identity-cache';

/** Read the session cache, with a populating fallback for legacy callers. */
export const requestSystemContextResolver: SystemContextResolver = async (
  connection,
) => {
  const cached = cachedSystemIdentity(connection);
  const identity =
    cached !== undefined ? cached : await resolveSystemIdentity(connection);
  if (identity && !identity.responsible && !isCloudSystemIdentity(connection)) {
    // lib clears login for every non-null answer, even a master-system-only one.
    return {
      ...identity,
      responsible: getRequestContext()?.login?.toUpperCase(),
    };
  }
  return identity;
};

/** What lib uses for ADT creates and for the default transport user. */
export interface RequestSystem {
  /** Stated responsible (`x-sap-responsible`): wins over lookup and login. */
  responsible?: string;
  /** The request's login (`x-sap-login`): a responsible hint when the endpoint has no user, including PP. */
  login?: string;
  masterSystem?: string;
  abapGitRemote?: RequestContext['abapGitRemote'];
}

function pick(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined || first === null) return undefined;
  return String(first).trim() || undefined;
}

/** This request's values, from its headers; a missing one stays `undefined`. */
export function resolveRequestSystem(
  headers: Record<string, string | string[] | undefined>,
): RequestSystem {
  // SAP user IDs are stored UPPERCASE in the user master; login is
  // case-insensitive but the responsible-person lookup is NOT, so a lowercase
  // proxy login (e.g. "developer") is rejected as an invalid person. lib 16
  // passes the login through as it is, so both values are uppercased here —
  // both map to an SAP user-ID.
  const { abapGitRemote } = requestContextFromHeaders(headers);
  return {
    ...(abapGitRemote && { abapGitRemote }),
    responsible: pick(headers, 'x-sap-responsible')?.toUpperCase(),
    login: pick(headers, 'x-sap-login')?.toUpperCase(),
    masterSystem: pick(headers, 'x-sap-master-system')?.toUpperCase(),
  };
}

/**
 * Run `fn` — and everything it awaits — with this request's values in lib's
 * request scope. Enter it inside the admitted section, right before the run.
 */
export async function runWithRequestSystem<T>(
  values: RequestSystem,
  fn: () => Promise<T>,
): Promise<T> {
  const ctx: RequestContext = {
    // Both keys are always present: lib lets a present key replace the process
    // value even when it is `undefined`, so a request without a value never
    // borrows the one some other request or the process left behind. A present
    // `responsible` key also masks the process login: only this request's
    // `login` can stand in for it.
    responsible: values.responsible,
    login: values.login,
    masterSystem: values.masterSystem,
    abapGitRemote: values.abapGitRemote,
    // Inside a scope lib takes `masterLanguage` from the scope alone, so a
    // scope without the key would drop the process language. Nothing sets the
    // language per request here, so the process value is carried in.
    masterLanguage: process.env.SAP_LANGUAGE,
  };
  return runWithRequestContext(ctx, fn);
}

/** Preserve the hub's explicit-header, system-user, then login precedence. */
export const requestSystemContextRules: SystemContextRules = {
  parametersFor(lookup, call) {
    const responsible =
      call.responsible ?? lookup.system?.responsible ?? call.login;
    const masterSystem = call.masterSystem ?? lookup.system?.masterSystem;
    return responsible || masterSystem ? { responsible, masterSystem } : null;
  },
};
