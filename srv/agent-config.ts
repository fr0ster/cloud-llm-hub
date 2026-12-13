import {
  type ClientHistory,
  configuredClientHistory,
} from './lib/client-history';
import { deployModel } from './lib/deploy-model';
import {
  configuredExecutionLimits,
  configuredLimit,
  configuredPromptCaching,
  configuredReasoningEffort,
  configuredRoleModel,
} from './lib/deploy-role-config';
import type { ExecutionLimits } from './lib/execution-limits';
import { type ExternalMcpConfig, parseExternalMcp } from './lib/external-mcp';
import { configuredMaxTokens } from './lib/max-tokens-config';
import { foundationMaxTokens } from './lib/model-capabilities';
import { validateModelCatalogProvider } from './lib/model-catalog';
import { parseModelAllowlist } from './lib/model-policy';
import { configuredTemperature } from './lib/temperature-config';
import {
  type ToolCatalogueMode,
  toolCatalogueMode,
} from './lib/tool-catalogue-resources';
import { parseTrustDefaults, type TrustDefaults } from './lib/trust';
/**
 * Agent Configuration Module
 *
 * Reads configuration from environment variables (set via mta.yaml or CF CLI).
 * This configuration is used by Agent Service (OData) and OpenAI-compatible
 * endpoints to connect SmartAgent to LLM (SAP AI Core) and MCP.
 *
 * Architecture:
 * - Configuration comes from environment variables (mta.yaml deployment or CF CLI)
 * - SAP AI Core access: the service key comes from the aicore binding in VCAP_SERVICES or
 *   AICORE_SERVICE_KEY, read by srv/lib/llm-factory.ts (llm-agent 27 providers read no env)
 * - MCP destination is resolved via SAP Cloud SDK (same as MCP proxy)
 *
 * Configuration variables:
 * - LLM_AGENT_MODEL: Model name (e.g., 'gpt-4o-mini', 'claude-3-5-sonnet')
 * - LLM_AGENT_TEMPERATURE: Temperature (unset uses the provider/model default; a number overrides it; off explicitly omits the parameter)
 * - LLM_AGENT_MAX_TOKENS: Optional output token limit (unset uses the provider default)
 * - LLM_AGENT_MCP_DESTINATION: Destination name for MCP/ABAP connection (required)
 * - LLM_AGENT_MCP_ENDPOINT: MCP proxy endpoint URL (optional, defaults to local)
 * - LLM_AGENT_MODE: SmartAgent mode: 'smart' | 'pass' | 'hard' (default: 'smart')
 * - LLM_AGENT_CHAT_COORDINATOR: 'adaptive' | 'fixed' | 'dialogue' (default: 'adaptive')
 * - LLM_AGENT_PLAN_MAX_STEPS / MAX_REVISIONS / MAX_DURATION_MS: optional positive integers
 *   (library defaults: 20 / 3 / 300000)
 * - LLM_AGENT_MAX_ITERATIONS: Max tool loop iterations (default: unlimited)
 * - LLM_AGENT_RAG_TYPE: RAG backend: 'in-memory' | 'ollama' (default: 'in-memory')
 * - LLM_AGENT_EXPOSITION: (deprecated — tool filtering now role-based via RAG)
 */

import type { IThrottleStrategy } from '@mcp-abap-adt/llm-agent';
import cds from '@sap/cds';
import { validateConfiguredCollectionId } from './collection-ids';
import { coordinatorName } from './lib/agent-profile-records';
import { BuildValidationError } from './lib/build-validation-error';
import { readPositiveIntFrom } from './lib/env-int';
import {
  describeGatekeeperConfig,
  gatekeeperConfig,
} from './lib/gatekeeper-config';
import {
  DESTINATION_SYSTEM_TYPE_PROPERTY,
  parseSystemType,
  type SystemType,
} from './lib/system-type';
import { WaitAsNeeded, WaitIfShortEnough } from './lib/throttle-strategy';

export type SmartAgentMode = 'smart' | 'pass' | 'hard';
export type RagType = 'in-memory' | 'ollama';

export type LlmProvider =
  | 'sap-ai-sdk'
  | 'sap-aicore-foundation'
  | 'openai'
  | 'anthropic'
  | 'deepseek';

export type ToolRetrievalConfig =
  | { strategy: 'rag'; model?: string }
  | { strategy: 'llm'; model: string };

export type EmbedderKind = 'sap-ai-core' | 'openai' | 'ollama';
export type RagBackendKind =
  | 'in-memory'
  | 'vector'
  | 'qdrant'
  | 'hana-vector'
  | 'pg-vector';
export type RagStoreClass = 'tools' | 'session' | 'persistent';
export interface EmbedderConfig {
  kind: EmbedderKind;
  model: string;
  url?: string;
  apiKey?: string;
  resourceGroup?: string;
  scenario?: 'foundation-models';
}
export interface QdrantConfig {
  url: string;
  apiKey?: string;
  prefix: string;
}
export interface HanaRagConfig {
  /** Name of the bound HDI service instance; unset = the library's default lookup. */
  serviceName?: string;
}
export interface PgRagConfig {
  url: string;
  user?: string;
  password?: string;
  schema?: string;
}
export interface RagConfig {
  embeddingDimension?: number;
  compatibleEmbeddingResourceGroups?: string[];
  embedder: EmbedderConfig | null;
  backends: Record<RagStoreClass, RagBackendKind>;
  qdrant?: QdrantConfig;
  hana?: HanaRagConfig;
  pg?: PgRagConfig;
}
export interface EnvDestination {
  name: string;
  url: string;
  proxyType: string;
  authentication: string;
  sapClient?: string;
  /** The entry's `SAP_SYSTEM_TYPE` field; the request edge reads it back from the Cloud SDK. */
  systemType?: SystemType;
}
export type DestinationConfig =
  | { source: 'btp' }
  | { source: 'env'; destinations: EnvDestination[] };

/** Content-free context telemetry; disabled unless explicitly selected. */
export function parseContextCapture(
  env: NodeJS.ProcessEnv = process.env,
): 'off' | 'stats' | 'full' {
  const value = env.LLM_AGENT_CONTEXT_CAPTURE?.trim() || 'off';
  if (value !== 'off' && value !== 'stats' && value !== 'full')
    throw new BuildValidationError(
      'Invalid LLM_AGENT_CONTEXT_CAPTURE: expected off, stats or full',
    );
  return value;
}

export function parsePlannerKnowledge(env: NodeJS.ProcessEnv): string[] {
  const names = [
    ...new Set(
      (env.LLM_AGENT_PLANNER_KNOWLEDGE ?? 'planning')
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
  if (names.length > 10)
    throw new Error(
      'LLM_AGENT_PLANNER_KNOWLEDGE supports at most 10 collections',
    );
  return names;
}

export function parseTimeZone(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = env.LLM_AGENT_TIME_ZONE?.trim();
  if (!value) return undefined;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value });
  } catch {
    throw new BuildValidationError(
      'Invalid LLM_AGENT_TIME_ZONE: expected an IANA time zone',
    );
  }
  return value;
}

export interface AgentProfilesConfig {
  collectionId: string;
  plannerRecord: string;
  timeoutMs?: number;
}

export function parseAgentProfilesConfig(
  env: NodeJS.ProcessEnv = process.env,
): AgentProfilesConfig {
  const planner = coordinatorName.safeParse(
    env.LLM_AGENT_PLANNER_RECORD ?? 'coordinator',
  );
  if (!planner.success) throw new Error('Invalid LLM_AGENT_PLANNER_RECORD');
  return {
    collectionId: validateConfiguredCollectionId(
      env.LLM_AGENT_PROFILES_COLLECTION ?? 'agents',
    ),
    plannerRecord: planner.data,
    timeoutMs: readPositiveIntFrom(env, 'LLM_AGENT_PROFILE_TIMEOUT_MS'),
  };
}

export interface AgentConfig {
  toolCatalogue?: ToolCatalogueMode;
  toolRetrieval?: ToolRetrievalConfig;
  limits: ExecutionLimits;
  trust: { defaults: TrustDefaults };
  externalMcp?: ExternalMcpConfig;
  profiles?: AgentProfilesConfig;
  timeZone?: string;
  /**
   * LLM Configuration
   */
  llm: {
    contextCapture?: 'off' | 'stats' | 'full';
    /** LLM provider. The default is sap-ai-sdk. */
    provider: LlmProvider;

    /** Model name (e.g., 'gpt-4o-mini', 'claude-3-5-sonnet') */
    model: string;

    /**
     * Model for the helper calls (classification, query translation):
     * `LLM_AGENT_CLASSIFIER_MODEL`, else {@link model}.
     */
    classifierModel: string;

    /** Optional plan author and default coordinator model: LLM_AGENT_PLANNER_MODEL.
     * Unset follows the deploy main model. */
    plannerModel?: string;
    /** Optional coordinator override; defaults to the planner model. */
    coordinatorModel?: string;
    executorModel?: string;
    checkerModel?: string;

    /** Temperature (0.0 - 2.0) */
    temperature: number | undefined;

    /** Explicit output token limit */
    maxTokens?: number;

    /** API key for openai/anthropic/deepseek providers */
    apiKey?: string;

    /** Base URL for openai-compatible providers (e.g., https://api.openai.com/v1) */
    baseUrl?: string;

    /** SAP AI Core resource group */
    resourceGroup?: string;

    /**
     * What the provider does when the LLM service throttles it (HTTP 429).
     *
     * Since llm-agent 24.0.0 this is a strategy, not a number: the library
     * establishes the facts and leaves the decision to whoever can see who is
     * waiting. That is us. See `srv/lib/throttle-strategy.ts`.
     */
    whenThrottled: IThrottleStrategy;
  };

  /**
   * MCP Configuration
   */
  mcp: {
    /**
     * MCP destination name for ABAP connection
     * This destination must be configured in Destination service
     * The MCP proxy will use this destination to connect to ABAP
     */
    destination: string;

    /**
     * MCP proxy endpoint URL
     * If not provided, will be constructed from request (for BTP) or use localhost
     */
    endpoint?: string;

    /**
     * SAP system code → destination name (`DEV.100` → `S4HANA_DEV`), from
     * `DESTINATION_MAPPING` = `DEV.100=S4HANA_DEV,QAS.600=S4HANA_QAS`.
     */
    systemDestinations: Record<string, string>;
  };

  /**
   * SmartAgent orchestration settings
   */
  agent: {
    /** Agent mode: 'smart' (full orchestration), 'pass' (passthrough), 'hard' (tools only) */
    mode: SmartAgentMode;
    chatCoordinator: 'adaptive' | 'fixed' | 'dialogue';
    plannerKnowledge?: string[];
    dialogue: {
      executors: number;
      executorPool?: number;
      maxTasks: number;
      maxCorrections: number;
      waitTickMs?: number;
      longTaskMs?: number;
      taskOutputChars?: number;
    };
    planBudget?: {
      maxSteps?: number;
      maxRevisions?: number;
      maxDurationMs?: number;
    };

    /** Maximum tool loop iterations */
    maxIterations: number;
    toolResultMaxChars?: number;
    maxToolCalls?: number;

    /** RAG backend type */
    ragType: RagType;

    /** Max recent consumer messages when client history is on; ignored when off. */
    historyRecencyWindow?: number;
    /** Weighted reciprocal rank fusion settings for stored session turns. */
    historyRecencyWeight?: number;
    historyRrfK?: number;
    /** Client dialogue policy; omission defaults to current turn only. */
    clientHistory?: ClientHistory;

    /** History turn retrieval count and legacy budget for other RAG stores (default: 5). */
    ragQueryK: number;
    /** Reader tool seeds per whole-query search (default: 5). */
    kReader?: number;
    /** Writer tool seeds per whole-query search (default: 2). */
    kWriter?: number;
    /** Reader tool seeds per analyzed subtask (default: 2). */
    subtaskKReader?: number;
    /** Writer tool seeds per analyzed subtask (default: 1). */
    subtaskKWriter?: number;
    /** Tool selection strategy; default chosen by oracle evaluation. */
    toolSelection?: 'per-collection' | 'step-kind';

    /**
     * Most `skill:*` entries one RAG query may surface (`LLM_AGENT_SKILL_RAG_K`,
     * default 3; 0 disables skills). Skills and tools compete for one top-K.
     */
    toolGate?: 'classifier' | 'off';
    toolGateTimeoutMs?: number;
    skillRagK: number;

    /**
     * `LLM_AGENT_ALLOW_LLM_ONLY_FALLBACK=true`: a request that names no
     * destination may fall back to the LLM-only agent when the default one
     * is not ready.
     */
    allowLlmOnlyFallback: boolean;
  };

  /** Embedder + per-class RAG backend selection. */
  rag: RagConfig;

  /** Where SAP destinations come from: the BTP Destination service, or env-provided. */
  destinations: DestinationConfig;
}

const BACKENDS: readonly RagBackendKind[] = [
  'in-memory',
  'vector',
  'qdrant',
  'hana-vector',
  'pg-vector',
];
const EMBEDDERS: readonly EmbedderKind[] = ['sap-ai-core', 'openai', 'ollama'];
const CLASS_VARS: Record<RagStoreClass, string> = {
  tools: 'LLM_AGENT_TOOLS_RAG_BACKEND',
  session: 'LLM_AGENT_SESSION_RAG_BACKEND',
  persistent: 'LLM_AGENT_RAG_BACKEND',
};
const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small';

function set(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

/**
 * Parse the embedder and per-class RAG backend selection from the environment.
 *
 * Per-class variables (`LLM_AGENT_TOOLS_RAG_BACKEND`, `LLM_AGENT_SESSION_RAG_BACKEND`,
 * `LLM_AGENT_RAG_BACKEND`) override the legacy `LLM_AGENT_RAG_TYPE` default for that
 * class. Mixing `LLM_AGENT_RAG_TYPE=in-memory` with a per-class override that is not
 * `in-memory` is rejected as contradictory. An embedder is only required — and only
 * accepted — when at least one class is not `in-memory`.
 */
export function parseRagConfig(
  env: NodeJS.ProcessEnv,
  llm: {
    provider: LlmProvider;
    apiKey?: string;
    baseUrl?: string;
    resourceGroup?: string;
  },
): RagConfig {
  const embeddingDimension = readPositiveIntFrom(
    env,
    'LLM_AGENT_EMBEDDING_DIMENSION',
  );
  const dimensionConfig =
    embeddingDimension === undefined ? {} : { embeddingDimension };
  const compatibleEmbeddingResourceGroups = (
    env.LLM_AGENT_EMBEDDING_COMPATIBLE_RESOURCE_GROUPS ?? ''
  )
    .split(',')
    .map((group) => group.trim())
    .filter(Boolean);
  const ragType = set(env, 'LLM_AGENT_RAG_TYPE');
  const legacy: RagBackendKind =
    !ragType || ragType === 'in-memory' ? 'in-memory' : 'vector';
  const backends = {} as Record<RagStoreClass, RagBackendKind>;
  for (const cls of Object.keys(CLASS_VARS) as RagStoreClass[]) {
    const name = CLASS_VARS[cls];
    const raw = set(env, name);
    if (raw !== undefined && !BACKENDS.includes(raw as RagBackendKind)) {
      throw new BuildValidationError(
        `Invalid ${name}: expected one of ${BACKENDS.join(', ')}, got ${JSON.stringify(raw)}`,
      );
    }
    if (raw !== undefined && ragType === 'in-memory' && raw !== 'in-memory') {
      throw new BuildValidationError(
        `LLM_AGENT_RAG_TYPE=in-memory and ${name}=${raw} contradict each other`,
      );
    }
    backends[cls] = (raw as RagBackendKind | undefined) ?? legacy;
  }
  if (backends.tools === 'hana-vector' || backends.tools === 'pg-vector') {
    throw new BuildValidationError(
      `${CLASS_VARS.tools}=${backends.tools} is not supported yet: the tool corpus on HANA/Postgres is a later project; use in-memory, vector or qdrant`,
    );
  }

  const needsEmbedder = Object.values(backends).some((b) => b !== 'in-memory');
  const kindRaw = set(env, 'LLM_AGENT_EMBEDDER');
  if (!needsEmbedder) {
    if (kindRaw !== undefined) {
      throw new BuildValidationError(
        'LLM_AGENT_EMBEDDER is set, but every RAG class is in-memory, so nothing would use it',
      );
    }
    return { embedder: null, backends, ...dimensionConfig };
  }
  if (kindRaw !== undefined && !EMBEDDERS.includes(kindRaw as EmbedderKind)) {
    throw new BuildValidationError(
      `Invalid LLM_AGENT_EMBEDDER: expected one of ${EMBEDDERS.join(', ')}, got ${JSON.stringify(kindRaw)}`,
    );
  }
  const kind =
    (kindRaw as EmbedderKind | undefined) ??
    (llm.provider === 'sap-ai-sdk' || llm.provider === 'sap-aicore-foundation'
      ? 'sap-ai-core'
      : 'openai');
  const model = set(env, 'LLM_AGENT_EMBEDDING_MODEL');
  let embedder: EmbedderConfig;
  if (kind === 'sap-ai-core') {
    if (llm.provider === 'sap-aicore-foundation') {
      if (!model)
        throw new BuildValidationError(
          'LLM_AGENT_EMBEDDING_MODEL must name a deployed embedding model for sap-ai-core with sap-aicore-foundation.',
        );
      embedder = {
        kind,
        model,
        resourceGroup: llm.resourceGroup,
        scenario: 'foundation-models',
      };
    } else {
      embedder = {
        kind,
        model: model ?? DEFAULT_EMBEDDING_MODEL,
        resourceGroup: llm.resourceGroup,
      };
    }
  } else if (kind === 'openai') {
    embedder = {
      kind,
      model: model ?? DEFAULT_EMBEDDING_MODEL,
      url: set(env, 'LLM_AGENT_EMBEDDER_URL') ?? llm.baseUrl,
      apiKey: set(env, 'LLM_AGENT_EMBEDDER_API_KEY') ?? llm.apiKey,
    };
  } else {
    if (!model)
      throw new BuildValidationError(
        'LLM_AGENT_EMBEDDER=ollama needs LLM_AGENT_EMBEDDING_MODEL (no default model)',
      );
    embedder = {
      kind,
      model,
      url: set(env, 'LLM_AGENT_EMBEDDER_URL') ?? 'http://localhost:11434',
    };
  }
  // Drop undefined keys so configs compare structurally.
  for (const k of Object.keys(embedder) as (keyof EmbedderConfig)[]) {
    if (embedder[k] === undefined) delete embedder[k];
  }

  const rag: RagConfig = {
    embedder,
    backends,
    ...dimensionConfig,
    ...(kind === 'sap-ai-core' && compatibleEmbeddingResourceGroups.length
      ? { compatibleEmbeddingResourceGroups }
      : {}),
  };
  if (Object.values(backends).includes('qdrant')) {
    const url = set(env, 'LLM_AGENT_QDRANT_URL');
    if (!url)
      throw new BuildValidationError(
        'A RAG class uses qdrant, but LLM_AGENT_QDRANT_URL is not set',
      );
    const apiKey = set(env, 'LLM_AGENT_QDRANT_API_KEY');
    rag.qdrant = {
      // Paths are appended as `${url}/collections`; a trailing slash would double it.
      url: url.replace(/\/+$/, ''),
      prefix: set(env, 'LLM_AGENT_QDRANT_PREFIX') ?? 'cloud-llm-hub',
      ...(apiKey ? { apiKey } : {}),
    };
  }
  if (Object.values(backends).includes('hana-vector')) {
    const serviceName = set(env, 'LLM_AGENT_HANA_SERVICE');
    rag.hana = serviceName ? { serviceName } : {};
  }
  if (Object.values(backends).includes('pg-vector')) {
    const url = set(env, 'LLM_AGENT_PG_URL');
    if (!url)
      throw new BuildValidationError(
        'A RAG class uses pg-vector, but LLM_AGENT_PG_URL is not set',
      );
    const user = set(env, 'LLM_AGENT_PG_USER');
    const password = set(env, 'LLM_AGENT_PG_PASSWORD');
    const schema = set(env, 'LLM_AGENT_PG_SCHEMA');
    rag.pg = {
      url,
      ...(user ? { user } : {}),
      ...(password ? { password } : {}),
      ...(schema ? { schema } : {}),
    };
  }
  return rag;
}

/** @deprecated Automatic critic removed; retained as an inert compatibility parser. */
export function parseSapRelevanceScore(_env: NodeJS.ProcessEnv): number {
  return 0.48;
}

/** `LLM_AGENT_SKILL_RAG_K`: a finite number, truncated and floored at 0; else 3. */
export function parseSkillRagK(env: NodeJS.ProcessEnv): number {
  const parsed = Number(env.LLM_AGENT_SKILL_RAG_K);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 3;
}

/** `DESTINATION_MAPPING` = `DEV.100=S4HANA_DEV,QAS.600=S4HANA_QAS`; malformed pairs are skipped. */
export function parseDestinationMapping(
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const pair of (env.DESTINATION_MAPPING || '').split(',')) {
    const [system, dest] = pair.split('=').map((s) => s.trim());
    if (system && dest) mapping[system] = dest;
  }
  return mapping;
}

/**
 * A field by name, matched case-insensitively and stringified — the lookup the
 * request-time resolver applies to the same entry (`getCaseInsensitive` in
 * `destinationResolver.ts`), so a value that would be refused per request is
 * refused here, at startup.
 */
function pickAnyCase(
  o: Record<string, unknown>,
  key: string,
): string | undefined {
  const wanted = key.toLowerCase();
  const hit =
    key in o ? key : Object.keys(o).find((k) => k.toLowerCase() === wanted);
  const v = hit === undefined ? undefined : o[hit];
  return v === undefined || v === null ? undefined : String(v);
}

function pick(
  o: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v !== '') return v;
  }
  return undefined;
}

/**
 * Parse where SAP destinations come from: the BTP Destination service (default),
 * or the Cloud SDK `destinations` env var (`LLM_AGENT_DESTINATION_SOURCE=env`) —
 * used off-platform, where no Destination service is reachable.
 */
export function parseDestinationConfig(
  env: NodeJS.ProcessEnv,
): DestinationConfig {
  const source = set(env, 'LLM_AGENT_DESTINATION_SOURCE') ?? 'btp';
  if (source === 'btp') return { source };
  if (source !== 'env') {
    throw new BuildValidationError(
      `Invalid LLM_AGENT_DESTINATION_SOURCE: expected btp or env, got ${JSON.stringify(source)}`,
    );
  }
  const raw = set(env, 'destinations');
  if (!raw)
    throw new BuildValidationError(
      'LLM_AGENT_DESTINATION_SOURCE=env needs the Cloud SDK `destinations` variable',
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BuildValidationError(
      'The `destinations` variable is not valid JSON',
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new BuildValidationError(
      'The `destinations` variable must be a JSON array with at least one destination',
    );
  }
  const destinations = parsed.map((d, i): EnvDestination => {
    const o = (d ?? {}) as Record<string, unknown>;
    const name = pick(o, 'name', 'Name');
    const url = pick(o, 'url', 'URL');
    if (!name || !url)
      throw new BuildValidationError(
        `destinations[${i}] needs a name and a url`,
      );
    const sapClient = pick(o, 'sapClient', 'sap-client');
    // Checked here so a typo stops the start, not the first request.
    const systemType = parseSystemType(
      pickAnyCase(o, DESTINATION_SYSTEM_TYPE_PROPERTY),
      `destinations[${i}] (${name}) field ${DESTINATION_SYSTEM_TYPE_PROPERTY}`,
    );
    return {
      name,
      url,
      proxyType: pick(o, 'proxyType', 'ProxyType') ?? 'Internet',
      authentication:
        pick(o, 'authentication', 'Authentication') ?? 'NoAuthentication',
      ...(sapClient ? { sapClient } : {}),
      ...(systemType ? { systemType } : {}),
    };
  });
  return { source: 'env', destinations };
}

/**
 * Load agent configuration from environment variables
 *
 * Configuration priority:
 * 1. Environment variables (set via mta.yaml or CF CLI)
 * 2. Default values
 *
 * @throws Error if required configuration is missing
 */
let warnedClusterStrategy = false;
export function loadAgentConfig(
  launch: readonly string[] = process.argv.slice(2),
): AgentConfig {
  const agentFile:
    | {
        subtaskKReader?: number | string;
        subtaskKWriter?: number | string;
        toolCatalogue?: string;
      }
    | undefined = cds.env?.agent;
  let catalogue =
    process.env.LLM_AGENT_TOOL_CATALOGUE ?? agentFile?.toolCatalogue ?? 'split';
  for (let i = 0; i < launch.length; i++) {
    const arg = launch[i];
    if (arg.startsWith('--tool-catalogue='))
      catalogue = arg.slice('--tool-catalogue='.length);
    else if (arg === '--tool-catalogue') {
      const next = launch[++i];
      if (!next || next.startsWith('--'))
        throw new Error('--tool-catalogue requires a value');
      catalogue = next;
    }
  }
  const historyRetrievalFile:
    | { recencyWeight?: number | string; rrfK?: number | string }
    | undefined = cds.env?.historyRetrieval;
  const historyRecencyWeight = parseHistoryRankingNumber(
    'LLM_AGENT_HISTORY_RECENCY_WEIGHT',
    process.env.LLM_AGENT_HISTORY_RECENCY_WEIGHT ??
      historyRetrievalFile?.recencyWeight,
    1,
  );
  const historyRrfK = parseHistoryRankingNumber(
    'LLM_AGENT_HISTORY_RRF_K',
    process.env.LLM_AGENT_HISTORY_RRF_K ?? historyRetrievalFile?.rrfK,
    60,
  );
  const toolRetrievalFile: { strategy?: string; model?: string } | undefined =
    cds.env?.toolRetrieval;
  const toolRetrieval = parseToolRetrievalConfig(
    process.env.LLM_AGENT_TOOL_RETRIEVAL ??
      toolRetrievalFile?.strategy ??
      'rag',
    process.env.LLM_AGENT_TOOL_RETRIEVAL_MODEL ?? toolRetrievalFile?.model,
  );
  if (
    process.env.LLM_AGENT_TOOLS_CLUSTER_STRATEGY !== undefined &&
    !warnedClusterStrategy
  ) {
    warnedClusterStrategy = true;
    cds
      .log('agent-config')
      .warn(
        'LLM_AGENT_TOOLS_CLUSTER_STRATEGY is ignored; use LLM_AGENT_TOOLS_SELECTION.',
      );
  }
  validateModelCatalogProvider();
  const log = cds.log('agent-config');

  // Validated here because this runs at startup. A malformed limit must stop
  // the service before it takes traffic, not on the first request that meets it.
  const gatekeeper = gatekeeperConfig();

  // LLM Configuration
  const provider = (process.env.LLM_AGENT_PROVIDER ||
    'sap-ai-sdk') as LlmProvider;

  // All callers share one account. A ceiling is an explicit opt-in without a door.
  const configuredThrottleMaxWaitMs = readThrottleMaxWaitMs();
  const throttleMaxWaitMs =
    gatekeeper.maxLiveSessions === undefined
      ? configuredThrottleMaxWaitMs
      : undefined;
  const throttleStrategy =
    throttleMaxWaitMs === undefined
      ? new WaitAsNeeded()
      : new WaitIfShortEnough(throttleMaxWaitMs);
  const model = deployModel();
  const temperature = configuredTemperature();
  configuredPromptCaching();
  configuredReasoningEffort();
  for (const role of [
    'coordinator',
    'planner',
    'executor',
    'checker',
    'classifier',
  ] as const) {
    configuredPromptCaching(role);
    configuredReasoningEffort(role);
  }
  const maxTokens = configuredMaxTokens();
  const resourceGroup =
    process.env.LLM_AGENT_RESOURCE_GROUP?.trim() || undefined;
  const apiKey = process.env.LLM_AGENT_API_KEY || '';
  const baseUrl = process.env.LLM_AGENT_BASE_URL || '';

  const rag = parseRagConfig(process.env, {
    provider,
    apiKey: apiKey || undefined,
    baseUrl: baseUrl || undefined,
    resourceGroup,
  });
  const destinations = parseDestinationConfig(process.env);

  // MCP Configuration (optional — empty = LLM-only mode without MCP tools)
  const mcpDestination = process.env.LLM_AGENT_MCP_DESTINATION || '';

  const mcpEndpoint =
    process.env.LLM_AGENT_MCP_ENDPOINT || process.env.MCP_ENDPOINT;

  // SmartAgent settings
  const mode = (process.env.LLM_AGENT_MODE || 'smart') as SmartAgentMode;
  const limits = configuredExecutionLimits();
  const configuredIterations = configuredLimit('LLM_AGENT_MAX_ITERATIONS');
  const maxIterations =
    configuredIterations === 'off'
      ? Infinity
      : (configuredIterations ?? Infinity);
  const ragType = (process.env.LLM_AGENT_RAG_TYPE || 'in-memory') as RagType;

  // History recency window (max recent messages from client history)
  const historyRecencyWindowRaw = process.env.LLM_AGENT_HISTORY_RECENCY_WINDOW;
  const historyRecencyWindow = historyRecencyWindowRaw
    ? Number.parseInt(historyRecencyWindowRaw, 10)
    : undefined;

  // RAG query K — number of tools selected per query
  const ragQueryK = Number.parseInt(
    process.env.LLM_AGENT_RAG_QUERY_K || '5',
    10,
  );

  const parsedCatalogue = toolCatalogueMode.safeParse(catalogue);
  if (!parsedCatalogue.success)
    throw new BuildValidationError(
      'Invalid LLM_AGENT_TOOL_CATALOGUE: expected split, single or off',
    );
  const config: AgentConfig = {
    toolCatalogue: parsedCatalogue.data,
    toolRetrieval,
    limits,
    trust: {
      defaults: parseTrustDefaults(process.env.LLM_AGENT_TRUST_DEFAULTS),
    },
    externalMcp: parseExternalMcp(process.env),
    profiles: parseAgentProfilesConfig(),
    timeZone: parseTimeZone(),
    llm: {
      contextCapture: parseContextCapture(),
      provider,
      model,
      classifierModel: process.env.LLM_AGENT_CLASSIFIER_MODEL?.trim() || model,
      executorModel: configuredRoleModel('executor'),
      checkerModel: configuredRoleModel('checker'),
      plannerModel: process.env.LLM_AGENT_PLANNER_MODEL?.trim() || undefined,
      coordinatorModel:
        process.env.LLM_AGENT_COORDINATOR_MODEL?.trim() || undefined,
      temperature,
      maxTokens,
      apiKey: apiKey || undefined,
      baseUrl: baseUrl || undefined,
      resourceGroup,
      whenThrottled: throttleStrategy,
    },
    mcp: {
      destination: mcpDestination,
      endpoint: mcpEndpoint,
      systemDestinations: parseDestinationMapping(process.env),
    },
    agent: {
      mode,
      plannerKnowledge: parsePlannerKnowledge(process.env),
      chatCoordinator: parseChatCoordinator(
        process.env.LLM_AGENT_CHAT_COORDINATOR,
      ),
      dialogue: {
        executors:
          readPositiveIntFrom(process.env, 'LLM_AGENT_DIALOGUE_EXECUTORS') ?? 3,
        executorPool: readPositiveIntFrom(
          process.env,
          'LLM_AGENT_DIALOGUE_EXECUTOR_POOL',
        ),
        taskOutputChars: dialogueTaskOutputChars(),
        maxTasks: dialogueMaxTasks(),
        maxCorrections: dialogueMaxCorrections(),
        waitTickMs: dialogueWaitLimit('LLM_AGENT_DIALOGUE_WAIT_TICK_MS'),
        longTaskMs: dialogueWaitLimit('LLM_AGENT_DIALOGUE_LONG_TASK_MS'),
      },
      planBudget: {
        maxSteps: readPositiveIntFrom(process.env, 'LLM_AGENT_PLAN_MAX_STEPS'),
        maxRevisions: readPositiveIntFrom(
          process.env,
          'LLM_AGENT_PLAN_MAX_REVISIONS',
        ),
        maxDurationMs: readPositiveIntFrom(
          process.env,
          'LLM_AGENT_PLAN_MAX_DURATION_MS',
        ),
      },
      maxIterations,
      toolResultMaxChars: parseToolResultMaxChars(),
      maxToolCalls: parseMaxToolCalls(),
      ragType,
      historyRecencyWindow,
      historyRecencyWeight,
      historyRrfK,
      clientHistory: configuredClientHistory(),
      ragQueryK,
      toolSelection: parseToolSelection(process.env.LLM_AGENT_TOOLS_SELECTION),
      kReader: parseToolSearchK(process.env.LLM_AGENT_TOOLS_K_READER, 5),
      kWriter: parseToolSearchK(process.env.LLM_AGENT_TOOLS_K_WRITER, 2),
      subtaskKReader: parseToolSearchK(
        toolSearchKValue(
          launch,
          '--subtask-k-reader',
          process.env.LLM_AGENT_SUBTASK_K_READER,
          agentFile?.subtaskKReader,
        ),
        2,
      ),
      subtaskKWriter: parseToolSearchK(
        toolSearchKValue(
          launch,
          '--subtask-k-writer',
          process.env.LLM_AGENT_SUBTASK_K_WRITER,
          agentFile?.subtaskKWriter,
        ),
        1,
      ),
      toolGate: parseToolGate(process.env.LLM_AGENT_TOOL_GATE),
      toolGateTimeoutMs: parseToolGateTimeoutMs(
        process.env.LLM_AGENT_TOOL_GATE_TIMEOUT_MS,
      ),
      skillRagK: parseSkillRagK(process.env),
      allowLlmOnlyFallback:
        process.env.LLM_AGENT_ALLOW_LLM_ONLY_FALLBACK === 'true',
    },
    rag,
    destinations,
  };

  if (provider === 'sap-aicore-foundation') {
    for (const model of new Set([
      ...parseModelAllowlist(),
      config.llm.model,
      config.llm.classifierModel,
      config.llm.plannerModel,
      config.llm.coordinatorModel,
      config.llm.executorModel,
      config.llm.checkerModel,
      toolRetrieval.model,
    ])) {
      if (model) foundationMaxTokens(model);
    }
  }

  log.info('Agent configuration loaded', {
    provider: config.llm.provider,
    // Logged because it is the setting nobody can otherwise confirm arrived:
    // it only shows itself under load, as the difference between an answer and
    // a dropped connection.
    throttleStrategy: config.llm.whenThrottled.name,
    ...(throttleMaxWaitMs !== undefined ? { throttleMaxWaitMs } : {}),
    model: config.llm.model,
    mcpDestination: config.mcp.destination,
    mcpEndpoint: config.mcp.endpoint || 'auto-detect',
    agentMode: config.agent.mode,
    chatCoordinator: config.agent.chatCoordinator,
    planBudget: config.agent.planBudget,
    maxIterations: config.agent.maxIterations,
    toolResultMaxChars: config.agent.toolResultMaxChars,
    maxToolCalls: config.agent.maxToolCalls,
    ragType: config.agent.ragType,
    clientHistory: config.agent.clientHistory,
    historyRecencyWindow: config.agent.historyRecencyWindow ?? 'unlimited',
    historyRecencyWeight,
    historyRrfK,
    gatekeeper: describeGatekeeperConfig(gatekeeper),
    ragBackends: config.rag.backends,
    embedder: config.rag.embedder?.kind,
    destinationSource: config.destinations.source,
  });

  return config;
}

/**
 * Get agent configuration (singleton)
 * Configuration is loaded once and cached
 */
let cachedConfig: AgentConfig | null = null;

/**
 * Read the wait budget from the environment.
 *
 * `Number(v) || default` was wrong in three directions at once: a negative
 * number and `Infinity` both passed straight through to the library, a
 * fractional value was never rounded, and an explicit `0` — the one value an
 * operator writes deliberately, meaning do not wait at all — was indistinguish-
 * able from nonsense and silently became the default.
 *
 * Zero is honoured. Anything that is not a whole, finite, non-negative number
 * of milliseconds is refused loudly rather than half-applied, because this
 * setting shows itself only under load.
 */
function readThrottleMaxWaitMs(): number | undefined {
  const raw = process.env.LLM_AGENT_THROTTLE_MAX_WAIT_MS;
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new BuildValidationError(
      `Invalid LLM_AGENT_THROTTLE_MAX_WAIT_MS: expected a whole number of milliseconds, 0 or more, got ${JSON.stringify(raw)}`,
    );
  }
  return n;
}

export function getAgentConfig(): AgentConfig {
  if (!cachedConfig) {
    cachedConfig = loadAgentConfig();
  }
  return cachedConfig;
}

/**
 * Clear cached configuration (useful for testing)
 */
export function clearAgentConfig(): void {
  cachedConfig = null;
}

/**
 * Check whether SAP AI Core service binding is available.
 *
 * The sap-ai-sdk reads credentials from AICORE_SERVICE_KEY env var
 * or from 'aicore' / 'ai-core' entries in VCAP_SERVICES.
 * When AI Core resource is set to `active: false` in mta.yaml (no binding),
 * none of these will be present and agent endpoints cannot function.
 */
export function isAiCoreConfigured(): boolean {
  if (process.env.AICORE_SERVICE_KEY) return true;

  const vcap = process.env.VCAP_SERVICES;
  if (!vcap) return false;

  try {
    const services = JSON.parse(vcap);
    return !!(services.aicore?.[0] || services['ai-core']?.[0]);
  } catch {
    return false;
  }
}

/**
 * Ensure AI Core credentials are available.
 * Priority: VCAP_SERVICES > AICORE_SERVICE_KEY > individual AICORE_* env vars
 */
export function ensureAiCoreCredentials(): void {
  if (isAiCoreConfigured()) return;

  const key = aiCoreServiceKeyFromEnv(process.env);
  if (key) process.env.AICORE_SERVICE_KEY = key;
}

/** Shared mapping for local deployment tools and runtime configuration. */
export function aiCoreServiceKeyFromEnv(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const {
    AICORE_AUTH_URL: url,
    AICORE_CLIENT_ID: clientid,
    AICORE_CLIENT_SECRET: clientsecret,
    AICORE_BASE_URL: baseUrl,
  } = env;
  return url && clientid && clientsecret && baseUrl
    ? JSON.stringify({
        clientid,
        clientsecret,
        url,
        serviceurls: { AI_API_URL: baseUrl },
      })
    : undefined;
}

export function parseToolGate(value: string | undefined): 'classifier' | 'off' {
  if (value === undefined || value === 'classifier') return 'classifier';
  if (value === 'off') return 'off';
  throw new BuildValidationError(
    `Invalid LLM_AGENT_TOOL_GATE: ${value}; expected classifier or off`,
  );
}

export function parseToolGateTimeoutMs(value: string | undefined): number {
  if (value === undefined) return 4000;
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2147483647)
    return parsed;
  cds
    .log('agent-config')
    .warn('Invalid LLM_AGENT_TOOL_GATE_TIMEOUT_MS; using 4000 ms');
  return 4000;
}

export function parseChatCoordinator(
  value: string | undefined,
): 'adaptive' | 'fixed' | 'dialogue' {
  if (value === undefined || value === '' || value === 'adaptive')
    return 'adaptive';
  if (value === 'fixed' || value === 'dialogue') return value;
  throw new BuildValidationError(
    `Invalid LLM_AGENT_CHAT_COORDINATOR: ${value}; expected adaptive, fixed or dialogue`,
  );
}

/** Optional task-output size setting for dialogue sessions. */
export function dialogueTaskOutputChars(): number | undefined {
  return readPositiveIntFrom(
    process.env,
    'LLM_AGENT_DIALOGUE_TASK_OUTPUT_CHARS',
  );
}

/** Task limit for the dialogue TaskBoard. */
export function dialogueMaxTasks(): number {
  return readPositiveIntFrom(process.env, 'LLM_AGENT_DIALOGUE_MAX_TASKS') ?? 50;
}

/** Maximum serialized tool-result characters; zero disables the safety net. */
export function parseToolResultMaxChars(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value = configuredLimit('LLM_AGENT_TOOL_RESULT_MAX_CHARS', env);
  return value === 'off' ? 0 : (value ?? 0);
}

/** Per-run tool-call budget; unset preserves the library default. */
export function parseMaxToolCalls(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const value = configuredLimit('LLM_AGENT_MAX_TOOL_CALLS', env);
  return value === 'off' ? undefined : value;
}

function parseHistoryRankingNumber(
  name: string,
  raw: string | number | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' &&
          /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim())
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value) || value < 0)
    throw new BuildValidationError(
      `Invalid ${name}: expected a finite nonnegative number`,
    );
  return value;
}

function dialogueWaitLimit(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 0)
    throw new BuildValidationError(
      `Invalid ${name}: expected a nonnegative whole number`,
    );
  return value;
}

export function dialogueMaxCorrections(): number {
  const name = 'LLM_AGENT_DIALOGUE_MAX_CORRECTIONS';
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return 2;
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 0)
    throw new BuildValidationError(
      `Invalid ${name}: expected a nonnegative whole number`,
    );
  return value;
}

/** Resolve tool depth from the file, environment and launch in that order. */
function toolSearchKValue(
  launch: readonly string[],
  flag: string,
  env: string | undefined,
  file: number | string | undefined,
): string | undefined {
  let value = env ?? (file === undefined ? undefined : String(file));
  for (let i = 0; i < launch.length; i++) {
    const arg = launch[i];
    if (arg.startsWith(`${flag}=`)) value = arg.slice(flag.length + 1);
    else if (arg === flag) {
      const next = launch[++i];
      if (!next || next.startsWith('--'))
        throw new Error(`${flag} requires a value`);
      value = next;
    }
  }
  return value;
}

/** Positive integer retrieval depths for the two tool collections. */
export function parseToolSearchK(
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('Tool search K must be a positive integer');
  }
  return parsed;
}

export function parseToolSelection(
  value: string | undefined,
): 'per-collection' | 'step-kind' {
  if (value === undefined) return 'step-kind';
  if (value === 'per-collection' || value === 'step-kind') return value;
  throw new Error(
    'LLM_AGENT_TOOLS_SELECTION must be one of: per-collection, step-kind',
  );
}

function parseToolRetrievalConfig(
  strategy: string,
  model: string | undefined,
): ToolRetrievalConfig {
  if (model !== undefined && typeof model !== 'string')
    throw new BuildValidationError('toolRetrieval.model must be a model ID');
  const modelId = model?.trim() || undefined;
  switch (typeof strategy === 'string' ? strategy.trim() : strategy) {
    case 'rag':
      return { strategy: 'rag', ...(modelId && { model: modelId }) };
    case 'llm':
      if (!modelId)
        throw new BuildValidationError(
          'toolRetrieval.model (LLM_AGENT_TOOL_RETRIEVAL_MODEL) is required when toolRetrieval.strategy is llm',
        );
      return { strategy: 'llm', model: modelId };
    default:
      throw new BuildValidationError(
        'toolRetrieval.strategy (LLM_AGENT_TOOL_RETRIEVAL) must be rag or llm',
      );
  }
}
