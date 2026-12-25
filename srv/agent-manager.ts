import type { ToolTrust } from '@mcp-abap-adt/llm-agent';
import {
  assertAccessAllowed,
  deniedToolCount,
  isToolDenied,
  restrictionExporterOptions,
} from './lib/access-restrictions';
import {
  checkerRagResultProvenance,
  readCheckerSource,
} from './lib/checker-source';
import {
  adaptiveCheckerOutput,
  createCheckerWorker,
  withCheckerBrief,
} from './lib/checker-verdict';
import {
  submitVerdictTool,
  verdictToolsEnabled,
} from './lib/checker-verdict-tool';
import {
  clientHistoryWindow,
  consumerHistoryRag,
  coordinatorContextMessages,
  withCoordinatorContext,
} from './lib/client-history';
import { clientToolTrust } from './lib/client-tool-trust';
import { coordinatorModel } from './lib/coordinator-model';
import {
  coordinatorToolsClient as createCoordinatorToolsClient,
  currentCoordinatorRun,
} from './lib/coordinator-tools-client';
import {
  currentLimit,
  runLimitOptions,
  withExecutionLimits,
} from './lib/execution-limits';
import {
  currentExecutorModel,
  type ExecutorStepArgs,
  runExecutorStep as executeExecutorStep,
} from './lib/executor-step';
import { ExternalMcp } from './lib/external-mcp';
import {
  parseModelAllowlist,
  resolveAgentModel,
  resolveRequestModel,
} from './lib/model-policy';
import { callOptionsFor } from './lib/rag-caller';
import { isRagMigrationReady } from './lib/rag-readiness';
import {
  allowedDialogueRoleModel,
  currentRoleModel,
  roleOfProfile,
} from './lib/role-models-scope';
import { toolDefinitionAnnotations } from './lib/tool-definition-effects';
import { objectToolText } from './lib/tool-objects';
import {
  assertToolSearchHealthy,
  queryToolCorpus,
  toolSearchFailure,
} from './lib/tool-search-health';
import {
  selectStepTools,
  type ToolSelection,
  withToolCompanions,
} from './lib/tool-selection';
import { resolverFor, TrustResolver } from './lib/trust-resolver';
import { TrustStore } from './lib/trust-store';
import { userMcpRoles } from './lib/user-mcp-bridge';
import { acceptsUserMcpPolicyName, isUserMcpName } from './lib/user-mcp-names';
import {
  ownsUserMcpTool,
  userMcpCatalogue,
  userMcpClient,
  userMcpDataPrompt,
  userMcpToolTrust,
  withUserMcpToolsRag,
} from './lib/user-mcp-tools';
import { reportWorkerActivity } from './lib/worker-activity';

export function runExecutorStep(...args: ExecutorStepArgs) {
  return executeExecutorStep(createAgentProfileSource, ...args);
}

export function coordinatorToolsClient() {
  return createCoordinatorToolsClient({
    getSmartAgent,
    runExecutorStep,
    wrapRun: currentCoordinatorRun(),
  });
}

import { toolSearchText } from '@mcp-abap-adt/lib/tool-search';
import { AgentProfileRunner } from './lib/agent-profile-runner';
import { AgentProfileSource } from './lib/agent-profile-source';
import { effectiveProfileTools } from './lib/agent-profile-tools';
import {
  callerExposition,
  runWithCallerExposition,
} from './lib/caller-exposition';

export { runWithCallerExposition } from './lib/caller-exposition';

import { compositeMcpClient } from './lib/composite-mcp-client';
import { watchDestinations } from './lib/destination-watch';
import { guardLlmOnlyAgent } from './lib/llm-only-guard';
import { longSessionsIfReady } from './lib/long-session';
import {
  dialogueRagToolAllowed,
  isRagTool,
  isRagToolExposed,
  ragDescription,
  ragSchema,
  ragToolEffect,
  ragToolNames,
} from './lib/rag-tool-catalogue';
import {
  isResourceReader,
  resourceReadClient,
} from './lib/resource-read-client';
import {
  catalogueResources,
  configureToolCatalogue,
  requiredArguments,
  type ToolCatalogueMode,
  toolClasses,
} from './lib/tool-catalogue-resources';
import { withToolResultCap } from './lib/tool-result-cap';
/**
 * Agent Manager - SmartAgent lifecycle management
 *
 * Builds and manages SmartAgent instances using SmartAgentBuilder.
 * Configuration comes from environment variables (set via mta.yaml or CF CLI).
 *
 * Architecture:
 * - SmartAgentBuilder wires together: LLM, MCP, RAG, resilience, metrics
 * - LLM: SAP AI Core via sap-ai-sdk provider
 * - MCP: Embedded HandlerExporter (in-process)
 * - RAG: VectorRag for tools; other local stores keep keyword fallback
 * - RAG query: the tools store translates a query to English first
 *   (ToolQueryAnalyzer on the classifier-model LLM); no query expander and
 *   no reranker are wired — retrieval is the store's own vector top-K
 * - Resilience: CircuitBreaker for LLM + embedder failures
 * - No tool-result cache: the MCP server owns caching
 * - Metrics: InMemoryMetrics for request/tool/RAG/LLM counters and latencies
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  envelopedDescription,
  LiveSessionKeys,
} from '@mcp-abap-adt/lib/embeddable';
import {
  type HandlerContext,
  HandlerExporter,
  type ToolArgs,
  type ToolResultLike,
} from '@mcp-abap-adt/lib/handlers';
import {
  type AdaptiveStep,
  type CallOptions,
  ClineClientAdapter,
  FallbackLlmCallStrategy,
  type IAdaptiveController,
  type ILlm,
  type IMcpClient,
  InMemoryRag,
  type IQueryEmbedder,
  type IQueryEmbedding,
  type IRag,
  type IRagBackendWriter,
  type IRagEditor,
  type IRagProvider,
  type ISubAgent,
  type LlmError,
  type Message,
  OrchestratorError,
  QueryEmbedding,
  type RagMetadata,
  type RagResult,
  stampRagOwner,
  TextOnlyEmbedding,
  type ToolCandidate,
  terminalRunError,
  type WorkerProfile,
} from '@mcp-abap-adt/llm-agent';
import {
  ADAPTIVE_CONTROLLER_SYSTEM,
  AdaptiveCoordinatorHandler,
  DagPlanInterpreter,
  InMemoryMetrics,
  type IStageHandler,
  LlmAdaptiveController,
  LlmToolRetriever,
  type SmartAgent,
  SmartAgentBuilder,
  type SmartAgentHandle,
  SmartAgentSubAgent,
  unwrapBuilderResult,
  validateSteps,
} from '@mcp-abap-adt/llm-agent-libs';
import {
  MCPClientWrapper,
  McpClientAdapter,
} from '@mcp-abap-adt/llm-agent-mcp';
import cds from '@sap/cds';
import { z } from 'zod';
import {
  type AgentConfig,
  getAgentConfig,
  type RagBackendKind,
} from './agent-config';
import {
  additionalReadEntries,
  isReadEnvelopeCall,
} from './lib/additional-read-handlers';
import { runOutsideAdmission, trackCall } from './lib/admission-scope';
import { AgentReadServer } from './lib/agent-read-server';
import { destinationRequiresCredentials } from './lib/destination-authentication';
import {
  callFindTools,
  findToolsDefinition,
  findToolsHits,
  scriptToolCandidates,
  servedOn,
} from './lib/find-tools';
import {
  createHubRagAccess,
  getHubRagAccess,
  initHubRagAccess,
} from './lib/rag-access';
import { scriptAllowedToolNames } from './lib/raw-handler-registry';
import { createReadDedupContextStrategy } from './lib/read-dedup';
import {
  callerAccounting,
  scriptToolSearch,
} from './lib/script-embedder-tools';
import {
  createEnvelopeOwner,
  readOptions,
  sessionReadBuffers,
} from './lib/session-read-buffers';
import {
  callStateTool,
  isStateTool,
  scriptCatalogue,
  stateToolDocs,
} from './lib/state-tools';
import {
  connectionSapIdentity,
  connectionSystemType,
} from './lib/system-identity-cache';

export { destinationRequiresCredentials } from './lib/destination-authentication';

import {
  DialogueRagMcpClient,
  dialogueResultToolSelection,
  llmOnlyReadToolSelection,
  runWithDialogueRagTools,
  withDialogueRagTools,
} from './lib/dialogue-rag-tools';
import { type ExpositionLevel, resolveExposition } from './lib/exposition';
import { FixedExecutorPlanner } from './lib/fixed-executor-planner';
import { runWithoutLlmSpend, safeContextExceeded } from './lib/llm-failure';
import {
  asOutage,
  outageClassifier,
  outageFromToolResult,
} from './lib/mcp-outage';
import { NoticeFinalizer } from './lib/notice-finalizer';
import {
  logAdaptiveStepStop,
  withPipelineStep,
} from './lib/pipeline-failure-logging';
import {
  agentQueryEmbedder,
  type EmbedderFingerprint,
  type Providers,
} from './lib/providers';
import { RecordingMcpClient } from './lib/recording-mcp-client';
import {
  requestSystemContextResolver,
  requestSystemContextRules,
} from './lib/request-system-context';
import {
  adaptiveRunRecordStore,
  getRunRecordStore,
} from './lib/run-record-store';
import {
  initSessionHistoryRouter,
  SessionHistoryRouter,
} from './lib/session-history-collection';
import {
  assertToolAllowed,
  isReadOnlyTool,
  type ToolEffectAnnotations,
} from './lib/tool-authorization';
import {
  bundleFilesFor,
  collectionFor,
  compatibleFingerprintHashes,
  corpusByRole,
  fingerprintHash,
  fingerprintMatches,
  recordIsCurrent,
  type SharedCorpusDoc,
  toolStoreName,
} from './lib/tool-corpus';
import { ToolQueryAnalyzer } from './lib/tool-query-analyzer';
import { volatileHistoryProvider } from './lib/volatile-history-provider';

export type { SharedCorpusDoc } from './lib/tool-corpus';
export { collectionFor, fingerprintMatches } from './lib/tool-corpus';

import { buildToolExpositionMap } from './lib/tool-exposition-map';
import { withWriteActions, withWriteActionsLlm } from './lib/tool-journal';
import { trackedLlm } from './lib/tracked-llm';
import {
  getRequestHistory,
  getRequestSessionId,
  getRequestUserId,
  hasProfileToolScope,
  isReadOnlyTools,
  isToolGateBypassed,
  profileToolAllowed,
  runWithSessionId,
} from './request-session';

// ---------------------------------------------------------------------------
// Tool intent cache — pre-generated by tools/generate-tool-intents.ts
// ---------------------------------------------------------------------------
// Maps tool name → { text, enriched } where enriched = text + Intent: keywords.
// Every corpus tool must have an entry: startup never enriches (no LLM calls);
// an uncached tool is a ToolCorpusMissingError (see loadToolCorpus).
// ---------------------------------------------------------------------------
let toolIntentCache: Record<string, { text: string; enriched: string }> | null =
  null;

function getToolIntentCache(): typeof toolIntentCache {
  if (toolIntentCache !== undefined && toolIntentCache !== null)
    return toolIntentCache;
  const cachePath = path.resolve(__dirname, 'tool-intents.json');
  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
      toolIntentCache = parsed;
      cds.log('agent-manager').info('Loaded tool intent cache', {
        entries: Object.keys(parsed).length,
      });
    } else {
      toolIntentCache = null;
    }
  } catch {
    toolIntentCache = null;
  }
  return toolIntentCache;
}

// ---------------------------------------------------------------------------
// ExpositionFilteringRag — wraps tools store with role-based filtering
// ---------------------------------------------------------------------------
// Tools are vectorized with metadata.exposition = group name (readonly, high, etc.).
// On query, strips the user/destination namespace (tools have no namespace) but
// post-filters results to only return tools whose exposition is in the caller's
// allowed set (from ragFilter.exposition).
//
// FAIL-CLOSED on two different absences, and they mean opposite things:
//   - ragFilter.exposition MISSING  → fall back to Reader level. Measured on
//     staging: some pipeline steps search without one, and returning everything
//     there handed CreateDomain to a caller holding only MCP_Reader.
//   - ragFilter.exposition EMPTY [] → deny all. An empty set is a caller with no
//     MCP role, not a caller we failed to ask about.
//
// A tool carrying NO exposition tag is dropped either way — being unclassified
// must not be a way past the filter.
//
// SKILLS are not governed by roles. A skill is instruction TEXT and grants
// nothing; the tool it describes is what the role gates, and assertToolAllowed
// refuses the call itself.
// ---------------------------------------------------------------------------

// Cap how many `skill:*` entries a single RAG query may surface. Skills and tools
// are searched together and compete for the same top-K, so without a cap a
// RAP prompt (all 18 skills are RAP-adjacent) fills most of the top-K with skills and
// starves tool selection — observed live: 12 of 15 slots were skills. We give tools
// their full k and limit skills to the top-N by score. The agent passes
// `config.agent.skillRagK` (`LLM_AGENT_SKILL_RAG_K`); 0 disables skill injection.
export const DEFAULT_SKILL_RAG_K = 3;

const isSkillId = (id: unknown): boolean =>
  typeof id === 'string' && id.startsWith('skill:');

export class ExpositionFilteringRag implements IRag, IRagEditor {
  private skillTrustPool?: ReturnType<typeof buildSkillsPool>;
  /**
   * Two effect collections, searched separately. Exposition remains an
   * independent permission filter: a reader tool can require the high tier.
   * Callers without write rights never search the writer collection.
   *
   * `writer` is optional so a single-store construction (tests, in-memory mode)
   * keeps working: everything then lives in `inner` and behaves as before.
   *
   * `skillStore`, when given, takes every `skill:*` entry instead of the tool
   * collections. The `qdrant` backend passes one: its tool collections are
   * built and owned by the build step and receive no runtime writes, while
   * skills are vectorized per process at agent build. Queries search it
   * alongside the tool collections, so skills are found exactly as before.
   */
  constructor(
    private inner: IRag,
    private writerStore?: IRag,
    private skillStore?: IRag,
    private readonly skillRagK: number = DEFAULT_SKILL_RAG_K,
    private readonly analyzer?: ToolQueryAnalyzer,
    private readonly queryEmbedder?: IQueryEmbedder,
    private readonly toolGate: 'classifier' | 'off' = getAgentConfig().agent
      .toolGate ?? 'classifier',
    private readonly agentMode = getAgentConfig().agent.mode,
    private readonly kReader = getAgentConfig().agent.kReader ?? 5,
    private readonly kWriter = getAgentConfig().agent.kWriter ?? 2,
    private readonly toolSelection: ToolSelection = getAgentConfig().agent
      .toolSelection ?? 'step-kind',
    private readonly backend: RagBackendKind = getAgentConfig().rag.backends
      .tools,
    private readonly probeQueryEmbedder?: IQueryEmbedder,
    private readonly subtaskKReader = getAgentConfig().agent.subtaskKReader ??
      2,
    private readonly subtaskKWriter = getAgentConfig().agent.subtaskKWriter ??
      1,
  ) {}

  private search(
    store: IRag,
    role: string,
    embedding: IQueryEmbedding,
    k: number,
    options: CallOptions,
  ) {
    return queryToolCorpus(
      store,
      `${role} tool corpus (${this.backend})`,
      () => store.query(embedding, k, options),
      async () => {
        const embedder = this.probeQueryEmbedder ?? this.queryEmbedder;
        const text = 'tool search readiness probe';
        const probe = embedder
          ? new QueryEmbedding(text, embedder)
          : new TextOnlyEmbedding(text);
        // Even a local side store with keyword fallback must reach the embedder.
        if (embedder) await probe.toVector();
        return store.query(probe, 1);
      },
      options.signal,
    );
  }

  /** The store selected by a tool's read-only effect. */
  private storeFor(readOnlyHint: boolean | undefined): IRag {
    return this.writerStore && collectionFor(readOnlyHint) === 'writer'
      ? this.writerStore
      : this.inner;
  }

  /** The store an entry is written to: skills to `skillStore` when there is one. */
  private storeForEntry(id: string, readOnlyHint: boolean | undefined): IRag {
    return isSkillId(id)
      ? (this.skillStore ?? this.inner)
      : this.storeFor(readOnlyHint);
  }

  // Skill ids (`skill:<name>`) already vectorized into THIS shared store. The
  // llm-agent builder re-runs its skill-vectorization loop on every build(), and
  // buildAgentForDestination calls build() once per destination against the SAME
  // shared store — so without this, the 18 skills get re-embedded N times
  // (VectorRag.upsert embeds first, then idempotent-replaces by id), reintroducing
  // embedding calls on the deliberately embedding-free cold-start path (v6.21.0).
  // The text for a given skill id is fixed within a process, so a second upsert of
  // the same id is pure waste — skip it. delete/clear reset the guard so an edited
  // skill re-vectorizes.
  private readonly vectorizedSkillIds = new Set<string>();

  async upsert(
    text: string,
    metadata: Record<string, unknown>,
    options?: CallOptions,
  ) {
    const { id: rawId, ...rest } = metadata;
    const id = typeof rawId === 'string' ? rawId : '';
    if (!id) throw new Error('metadata.id is required for upsert');
    // Route here too: any id-carrying upsert (skills, callers outside the
    // corpus load) must land in its effect collection. Legacy callers may
    // omit the effect; recover it from the tool definition in the corpus.
    const target = this.storeForEntry(
      id,
      typeof rest.readOnlyHint === 'boolean'
        ? rest.readOnlyHint
        : getSharedCorpusDocs().find((doc) => doc.id === id)?.readOnlyHint,
    );
    const writer = target.writer?.() ?? this.inner.writer?.();
    if (!writer) throw new Error('Inner RAG is not editable');
    const res = await writer.upsertRaw(
      id,
      text,
      stampRagOwner(rest, { scope: 'global' }),
      options,
    );
    if (!res.ok) return res;
    return { ok: true as const, value: { id } };
  }

  /** Every collection, so nothing that touches one silently misses another. */
  private get stores(): IRag[] {
    return [this.inner, this.writerStore, this.skillStore].filter(
      (s): s is IRag => s !== undefined,
    );
  }

  // An id lives in exactly one collection, but the caller does not know which —
  // so delete/get/clear/health must span both or they return the wrong answer
  // for every writer-collection entry.
  async deleteById(id: string, options?: CallOptions) {
    const writers = this.stores.map((s) => s.writer?.()).filter(Boolean);
    if (writers.length === 0) throw new Error('Inner RAG is not editable');
    // deleteByIdRaw returns Result<boolean>. The id lives in ONE collection, so
    // the other legitimately answers false — returning the last store's answer
    // would report a successful delete as false. OR the booleans, and surface
    // the first real error instead of letting a later success bury it.
    let deletedSomewhere = false;
    for (const w of writers) {
      // biome-ignore lint/style/noNonNullAssertion: filtered above
      const res = await w!.deleteByIdRaw(id, options);
      if (!res.ok) return res;
      deletedSomewhere = deletedSomewhere || res.value;
    }
    return { ok: true as const, value: deletedSomewhere };
  }

  async getById(id: string, options?: CallOptions) {
    // Stop at the first ERROR rather than walking past it — otherwise a failing
    // store is masked by the other one's legitimate "not here".
    let last = await this.inner.getById(id, options);
    if (!last.ok || last.value) return last;
    for (const store of this.stores.slice(1)) {
      last = await store.getById(id, options);
      if (!last.ok || last.value) return last;
    }
    return last;
  }

  writer(): IRagBackendWriter | undefined {
    const inner = this.inner.writer?.();
    if (!inner) return undefined;
    const seen = this.vectorizedSkillIds;
    // Route by effect, with definitions supplying metadata absent from older
    // bundles/callers. Skills retain their separate store when provided.
    const pick = (
      id: string,
      metadata: RagMetadata | undefined,
    ): IRagBackendWriter => {
      const target = this.storeForEntry(
        id,
        typeof metadata?.readOnlyHint === 'boolean'
          ? metadata.readOnlyHint
          : getSharedCorpusDocs().find((doc) => doc.id === id)?.readOnlyHint,
      );
      return (target === this.inner ? inner : target.writer?.()) ?? inner;
    };
    // Dedup skill:* re-vectorization (see vectorizedSkillIds above). Everything
    // else passes straight through.
    return {
      upsertRaw: async (id, text, metadata, options) => {
        const skill = id.startsWith('skill:');
        if (skill && seen.has(id)) {
          return { ok: true as const, value: undefined };
        }
        const write = () =>
          pick(id, metadata).upsertRaw(
            id,
            text,
            stampRagOwner(metadata ?? {}, { scope: 'global' }),
            options,
          );
        // Profile builds may populate the shared skill index on first use.
        const res = await (skill ? runWithoutLlmSpend(write) : write());
        if (res.ok && skill) seen.add(id);
        return res;
      },
      deleteByIdRaw: async (id, options) => {
        if (id.startsWith('skill:')) seen.delete(id);
        // Both collections are asked (the id is in one, the caller cannot know
        // which), and the booleans are OR-ed: a successful delete in either must
        // not be reported as false because the other did not hold it.
        let deletedSomewhere = false;
        for (const store of this.stores) {
          const w = store === this.inner ? inner : store.writer?.();
          if (!w) continue;
          const res = await w.deleteByIdRaw(id, options);
          if (!res.ok) return res;
          deletedSomewhere = deletedSomewhere || res.value;
        }
        return { ok: true as const, value: deletedSomewhere };
      },
      ...(inner.clearAll && {
        clearAll: async () => {
          seen.clear();
          for (const store of this.stores.slice(1)) {
            const res = await store.writer?.()?.clearAll?.();
            // A store that failed to clear is not a store that cleared.
            if (res && !res.ok) return res;
          }
          // biome-ignore lint/style/noNonNullAssertion: guarded by the spread condition
          return inner.clearAll!();
        },
      }),
      ...(inner.upsertPrecomputedRaw && {
        upsertPrecomputedRaw: async (
          id: string,
          text: string,
          vector: number[],
          metadata: RagMetadata,
          options?: CallOptions,
        ) => {
          const target = pick(id, metadata);
          // The spread condition guarantees inner has it; the routed target may
          // not, so fall back rather than assert.
          const write =
            target.upsertPrecomputedRaw ?? inner.upsertPrecomputedRaw;
          if (!write) return { ok: true as const, value: undefined };
          const res = await write(
            id,
            text,
            vector,
            stampRagOwner(metadata, { scope: 'global' }),
            options,
          );
          if (res.ok && id.startsWith('skill:')) seen.add(id);
          return res;
        },
      }),
    };
  }

  async query(
    embedding: IQueryEmbedding,
    k: number,
    options?: CallOptions & {
      ragFilter?: { namespace?: string; exposition?: string[] };
    },
    scriptNames?: ReadonlySet<string>,
  ) {
    const gateEnabled =
      !scriptNames &&
      this.agentMode !== 'hard' &&
      this.toolGate !== 'off' &&
      !isToolGateBypassed();
    const analyzer = this.analyzer;
    const decision =
      analyzer && embedding.text
        ? await analyzer.analyze(embedding.text, getRequestHistory(), options)
        : {
            text: embedding.text,
            needsAbapSystem: true,
            writes: undefined,
            subtasks: undefined,
          };
    // Tool searches must use their own retry policy even when the caller's
    // memoized embedding was built for a non-tool RAG collection.
    const originalEmbedding = embedding;
    const embed = (text: string) =>
      this.queryEmbedder
        ? new QueryEmbedding(text, this.queryEmbedder, {
            ...options,
            ...(options?.usage
              ? {
                  usage: options.usage.with({
                    role: 'embedding',
                    component: 'query-embedder',
                  }),
                }
              : {}),
          })
        : text === originalEmbedding.text
          ? originalEmbedding
          : new TextOnlyEmbedding(text);
    embedding = embed(decision.text);
    const log = cds.log('tool-rag');
    // The caller's exposition, from the request options when the pipeline
    // forwards them and from the request-scoped store when it does not.
    //
    // It does not always forward them. The pipeline runs tool selection TWICE
    // per request: once from the orchestrator, which passes our options
    // through, and once from the pipeline handler, which rebuilds its own —
    // and it is the SECOND selection that reaches the model. Measured on prod:
    // the first search saw all four roles and put CreateDomain top with 0.738;
    // the second arrived with no filter, fell back to Reader, searched the
    // reader collection alone and offered fifteen read tools. The model then
    // answered, correctly for what it was given, that no tool creates a domain.
    //
    // The ALS store is the same value `assertToolAllowed` enforces on, so the
    // two lines of defence cannot disagree about who is asking — and it
    // survives every async hop, which is precisely what options did not.
    const allowedExpositions =
      options?.ragFilter?.exposition ?? connectionALS.getStore()?.exposition;
    const expositionSource = options?.ragFilter?.exposition
      ? 'ragFilter'
      : connectionALS.getStore()?.exposition
        ? 'request-store'
        : 'none';
    // Strip ragFilter — tools use exposition metadata, not namespace
    const { ragFilter: _unused, ...cleanOpts } = options ?? {};
    // Over-fetch so that (a) exposition post-filtering doesn't starve results and
    // (b) tools crowded out of the top-K by skills can be recovered before the cap.
    // A fixed multiplier is not enough: if every skill outranks the tools, the top
    // k*3 could be all skills and tools would never be fetched. We know exactly how
    // many skills live in this store (the writer tracks them), so add that headroom
    // to GUARANTEE k tools are reachable even when all skills rank first.
    const headroom =
      this.vectorizedSkillIds.size +
      deniedToolCount() +
      (scriptNames
        ? getSharedCorpusDocs().filter((doc) => !scriptNames.has(doc.name))
            .length
        : 0);
    const overFetchK = k * 3 + headroom;
    // FindTools retains its whole-query ranked selection and legacy K values.
    const subtasks = scriptNames ? [] : (decision.subtasks ?? []);
    const grantsWriteLevel = (allowedExpositions ?? []).some(
      (e) => e === 'high',
    );
    const queries = subtasks.length
      ? subtasks
      : [{ text: decision.text, writes: decision.writes }];
    const kReader = subtasks.length ? this.subtaskKReader : this.kReader;
    const kWriter = subtasks.length ? this.subtaskKWriter : this.kWriter;
    const sharedSkills = !scriptNames && !this.skillStore && this.skillRagK > 0;
    const wholeQueryIndex = queries.findIndex(
      ({ text }) => text === decision.text,
    );
    const groupsPromise = Promise.all(
      queries.map(async ({ text }, index) => {
        const queryEmbedding = text === decision.text ? embedding : embed(text);
        // Shared stores contain skills as well as tools. Preserve their whole-text
        // search depth when a subtask already uses that text.
        const readerK =
          sharedSkills && index === wholeQueryIndex
            ? Math.max(kReader, this.kReader)
            : kReader;
        const searches = [
          this.search(
            this.inner,
            'reader',
            queryEmbedding,
            readerK * 3 + headroom,
            cleanOpts,
          ),
        ];
        if (this.writerStore && grantsWriteLevel)
          searches.push(
            this.search(
              this.writerStore,
              'writer',
              queryEmbedding,
              kWriter * 3 + headroom,
              cleanOpts,
            ),
          );
        return Promise.all(searches);
      }),
    );
    // Skills are always retrieved on the whole translated step, never on its
    // subtasks. In shared stores the reader holds the skill entries.
    const separateSkills =
      this.skillStore && !scriptNames
        ? [
            this.search(
              this.skillStore,
              'skills',
              embedding,
              overFetchK,
              cleanOpts,
            ),
          ]
        : sharedSkills && wholeQueryIndex < 0
          ? [
              this.search(
                this.inner,
                'reader',
                embedding,
                this.kReader * 3 + headroom,
                cleanOpts,
              ),
            ]
          : [];
    const [groups, separateSkillParts] = await Promise.all([
      groupsPromise,
      Promise.all(separateSkills),
    ]);
    const skillParts =
      sharedSkills && wholeQueryIndex >= 0
        ? (groups[wholeQueryIndex] ?? [])
        : separateSkillParts;
    const parts = [...groups.flat(), ...separateSkillParts];
    const failed = parts.find((r) => !r.ok);
    const result = failed
      ? failed
      : {
          ok: true as const,
          value: parts
            .flatMap((r) => (r.ok ? r.value : []))
            .sort((a, b) => b.score - a.score),
        };

    const select = (rows: RagResult[], writes: boolean | undefined) =>
      selectStepTools(
        rows.filter((row) => !isSkillId(row.metadata.id)),
        getSharedCorpusDocs(),
        writes,
        grantsWriteLevel,
        isAllowed,
        kReader,
        kWriter,
        this.toolSelection,
        !!scriptNames,
      );

    if (result.ok) {
      log.debug('RAG tool search results', {
        k,
        overFetchK,
        kReader,
        kWriter,
        writes: decision.writes,
        totalResults: result.value.length,
        // The EFFECTIVE value, not the requested one: with no role the filter
        // falls back to reader level, and logging 'all' there would describe
        // the opposite of what actually happened.
        exposition: allowedExpositions ?? resolveExposition(['MCP_Reader']),
        roleFilterReceived: !!allowedExpositions,
        expositionSource,
        results: result.value.map((r) => ({
          id: r.metadata.id,
          score: Math.round(r.score * 1000) / 1000,
          exposition: r.metadata.exposition ?? 'none',
        })),
      });
    }

    if (!result.ok) return result;
    // Neither the options nor the request store named a role. Measured on
    // staging: some pipeline steps search without one, and this branch used to
    // return EVERYTHING — 56 tools including CreateDomain — to a reader.
    // Execution was still refused, but the model wasted iterations on calls it
    // could never make, and the first of the two lines of defence was doing
    // nothing.
    //
    // Reaching here now means the request has no bound exposition at all, not
    // merely that one pipeline step dropped it: that case is answered from the
    // request store above.
    //
    // Fail-closed like every other unknown here: offer only what EVERY role may
    // run. Skills are not role-governed and pass through untouched.
    const effectiveExpositions =
      allowedExpositions ?? resolveExposition(['MCP_Reader']);

    // Post-filter by allowed exposition levels. A tool WITHOUT an exposition
    // tag is excluded when a role filter is active — otherwise an un-tagged tool
    // (e.g. a group not mapped in getToolExpositionMap) would bypass role-based
    // filtering and reach every role. Every exposed tool must carry an exposition.
    const allowed = new Set(effectiveExpositions);
    const isAllowed = (r: RagResult) => {
      // Skills are instruction TEXT, not callable tools. `exposition` gates tool
      // ACCESS; a skill cannot be invoked, so role-filtering it would only hide
      // rules while changing nothing about what the caller may do. The builder
      // upserts them with empty metadata (`upsertRaw('skill:<name>', text, {})`),
      // so without this they would all be dropped and skill injection would
      // silently do nothing. Narrow on purpose: ONLY the `skill:` prefix — an
      // untagged TOOL must still be dropped (the v6.22.0 bypass fix).
      const id = r.metadata.id;
      if (typeof id === 'string' && id.startsWith('skill:')) {
        // Skills are NOT governed by roles. A skill is instruction TEXT, not a
        // callable tool, so it grants nothing on its own.
        //
        // This used to gate tagged skills, on the grounds that a write skill
        // handed to a read-only caller makes the executor narrate a create it
        // cannot perform. That reasoning belonged to a version where nothing
        // stopped the call itself: the executor found no write tool, did
        // nothing, and described success. Now the call is refused explicitly by
        // assertToolAllowed, so the executor gets a real error to report instead
        // of silence to paper over.
        return !scriptNames;
      }
      return (
        typeof id === 'string' &&
        (!scriptNames || scriptNames.has(id.replace(/^tool:/, ''))) &&
        !isToolDenied(id.replace(/^tool:/, '')) &&
        profileToolAllowed(id.replace(/^tool:/, '')) &&
        !!r.metadata.exposition &&
        allowed.has(r.metadata.exposition as string) &&
        (!isReadOnlyTools() ||
          (typeof id === 'string' &&
            isReadOnlyTool(
              id.replace(/^tool:/, ''),
              getToolAnnotations().get(id.replace(/^tool:/, '')),
            )))
      );
    };
    const filtered = result.value.filter(isAllowed);
    if (gateEnabled && decision.needsAbapSystem === false) {
      log.info('Tool search subtasks', JSON.stringify({ subtasks: [] }));
      log.info('tool gate closed', { reason: 'classifier' });
      // A worker may only be passing or reading session resources in this step.
      // Keep its permitted state tools even when SAP relevance closes the gate.
      return {
        ok: true as const,
        value: hasProfileToolScope() ? select([], decision.writes) : [],
      };
    }

    if (filtered.length < result.value.length) {
      log.debug('RAG tool search filtered by exposition', {
        before: result.value.length,
        after: filtered.length,
        removed: result.value
          .filter(
            (r) =>
              r.metadata.exposition &&
              !allowed.has(r.metadata.exposition as string),
          )
          .map((r) => r.metadata.id),
      });
    }

    const selected = groups.map((group, index) =>
      select(
        group.flatMap((r) => (r.ok ? r.value : [])).filter(isAllowed),
        queries[index]?.writes,
      ),
    );
    const toolName = (row: RagResult) =>
      String(row.metadata.id).replace(/^tool:/, '');
    if (!scriptNames)
      log.info(
        'Tool search subtasks',
        JSON.stringify({
          subtasks: (decision.needsAbapSystem ? queries : []).map(
            (subtask, index) => ({
              ...subtask,
              tools: selected[index]?.map(toolName) ?? [],
            }),
          ),
        }),
      );
    const toolsByName = new Map<string, RagResult>();
    for (const row of selected.flat()) {
      const name = toolName(row);
      if (!toolsByName.has(name)) toolsByName.set(name, row);
    }
    const tools = [...toolsByName.values()];
    if (scriptNames) return { ok: true as const, value: tools };
    const skills = skillParts
      .flatMap((r) => (r.ok ? r.value : []))
      .filter((row) => isSkillId(row.metadata.id) && isAllowed(row))
      .sort((a, b) => b.score - a.score)
      .slice(0, this.skillRagK);
    this.skillTrustPool ??= buildSkillsPool();
    return {
      ok: true as const,
      value: await trustedSkillResults(
        [...tools, ...skills],
        currentTrustResolver(),
        this.skillTrustPool,
      ),
    };
  }

  async healthCheck() {
    let last = await this.inner.healthCheck();
    for (const store of this.stores.slice(1)) {
      if (!last.ok) return last;
      last = await store.healthCheck();
    }
    return last;
  }
}

// ---------------------------------------------------------------------------
// Tool → exposition group mapping
// ---------------------------------------------------------------------------
// Each tool belongs to exactly one exposition group (readonly, high, search,
// system). Built once at startup from handler group instances.
// Used to tag tools in RAG metadata for role-based filtering.
// ---------------------------------------------------------------------------

let toolAnnotations: Map<string, ToolEffectAnnotations | undefined> | undefined;
function getToolAnnotations(): Map<string, ToolEffectAnnotations | undefined> {
  toolAnnotations ??= new Map(
    exporterEntries().map((e) => [
      e.toolDefinition.name,
      toolDefinitionAnnotations(e.toolDefinition),
    ]),
  );
  return toolAnnotations;
}

let toolExpositionMap: Map<string, ExpositionLevel> | null = null;

function getToolExpositionMap(): Map<string, ExpositionLevel> {
  if (toolExpositionMap) return toolExpositionMap;

  // Built in lib/tool-exposition-map.ts so the map — a security artefact — can
  // be tested without booting CAP.
  toolExpositionMap = buildToolExpositionMap(
    CLOUD_LOCAL_TOOL_EXPOSITIONS,
    loggerAdapter,
  );

  cds.log('agent-manager').info('Built tool exposition map', {
    total: toolExpositionMap.size,
    readonly: [...toolExpositionMap.values()].filter((v) => v === 'readonly')
      .length,
    high: [...toolExpositionMap.values()].filter((v) => v === 'high').length,
    search: [...toolExpositionMap.values()].filter((v) => v === 'search')
      .length,
    system: [...toolExpositionMap.values()].filter((v) => v === 'system')
      .length,
  });

  return toolExpositionMap;
}

// ---------------------------------------------------------------------------
// Per-request connection override via AsyncLocalStorage
// ---------------------------------------------------------------------------
// SmartAgent tool definitions are shared per destination, but ABAP calls must
// use the current user's per-request connection. callToolHandler reads from ALS
// and refuses to call SAP when no request connection is present.
// ---------------------------------------------------------------------------

type AbapConnectionLike =
  import('@mcp-abap-adt/interfaces-adt-connection').IAbapConnection;

interface DumpScope {
  principalHash: string;
  resolvedDestination: string;
  effectiveClient: string;
}

// Process-wide buffer for cloud-local dump sections. Must be a singleton: a
// per-call buffer would never hit, defeating the whole point of caching the
// 185K-token formatted payload across GetDumpSection calls. Keys carry only the
// principalHash (never the raw SAP login), so entries are principal-isolated.
// Lazily built: `makeDefaultDumpBuffer` is imported mid-file (below), so a
// top-level `const` would hit its temporal dead zone under CommonJS transpile.
let dumpBufferSingleton: DumpBufferStore | undefined;
function getDumpBuffer(): DumpBufferStore {
  if (!dumpBufferSingleton) {
    dumpBufferSingleton = makeDefaultDumpBuffer(process.env);
  }
  return dumpBufferSingleton;
}

const connectionALS = new AsyncLocalStorage<{
  connection: AbapConnectionLike;
  context: HandlerContext;
  readServer: AgentReadServer;
  /** The hub session this request's stateful tools work in; none: no state. */
  stateSession?: RequestReadSession;
  dumpScope?: DumpScope;
  /**
   * Exposition groups the CALLER's roles grant, from `resolveExposition`.
   *
   * The agent's handler map holds every tool and is cached per destination, not
   * per user — so this is the only thing that tells a tool call who is asking.
   * `invokeEmbeddedTool` refuses to dispatch without it.
   */
  exposition?: ExpositionLevel[];
}>();

interface RequestReadSession {
  sessionId: string;
  userId: string;
}

/** One library session per request's read envelopes; retired with them. */
const requestEnvelopeKeys = new LiveSessionKeys();

function requestHandlerContext(
  connection: AbapConnectionLike,
  session?: RequestReadSession,
): HandlerContext {
  const sessionId = session?.sessionId ?? getRequestSessionId();
  const userId = session?.userId ?? getRequestUserId();
  const sapIdentity = connectionSapIdentity(connection);
  // The request's envelopes live in a library session of their own.
  const envelopeKey = requestEnvelopeKeys.begin();
  return {
    connection,
    logger: loggerAdapter,
    envelopes: createEnvelopeOwner(),
    envelopeKey: () => envelopeKey,
    ...(sessionId &&
      userId &&
      sapIdentity && {
        readBuffer: sessionReadBuffers.scope(userId, sessionId, sapIdentity),
      }),
  };
}

/** Bind this request's connection before agent.process/streamProcess.
 * The returned disposer closes the request's read envelopes; the caller
 * still owns the SAP connection.
 */
export function setRequestConnection(
  connection: AbapConnectionLike,
  dumpScope?: DumpScope,
  exposition?: ExpositionLevel[],
): () => Promise<void> {
  const context = requestHandlerContext(connection);
  const readServer = new AgentReadServer(context, exposition ?? []);
  connectionALS.enterWith({
    connection,
    context,
    readServer,
    stateSession: requestStateSession(),
    dumpScope,
    exposition,
  });
  return () => closeRequestReads(context, readServer);
}

/** The request's hub session, where its stateful tools keep their state. */
function requestStateSession(
  session?: RequestReadSession,
): RequestReadSession | undefined {
  const sessionId = session?.sessionId ?? getRequestSessionId();
  const userId = session?.userId ?? getRequestUserId();
  return sessionId && userId ? { sessionId, userId } : undefined;
}

async function closeRequestReads(
  context: HandlerContext,
  readServer: AgentReadServer,
): Promise<void> {
  // The runs and resources of the request's calls stay with its hub session.
  try {
    await readServer.close();
  } finally {
    try {
      await context.envelopes?.dispose();
    } finally {
      const key = context.envelopeKey?.();
      if (key) await requestEnvelopeKeys.retire(key)?.end(async () => {});
    }
  }
}

/**
 * Run `fn` with the per-request connection bound for its ENTIRE async subtree.
 *
 * Unlike setRequestConnection (enterWith), `als.run()` keeps the store alive
 * across every await/promise hop inside `fn` — including the SmartAgent pipeline
 * and the MCP tool calls it makes. This is what callToolHandler relies on:
 * without it the store is lost by the time a tool runs and the call fails with
 * "SAP credentials are required". Per-request isolation is preserved (each
 * request gets its own run() scope), which matters on the shared server.
 */
export function runWithRequestConnection<T>(
  connection: AbapConnectionLike,
  fn: () => Promise<T>,
  dumpScope?: DumpScope,
  exposition?: ExpositionLevel[],
  session?: RequestReadSession,
): Promise<T> {
  const context = requestHandlerContext(connection, session);
  const readServer = new AgentReadServer(context, exposition ?? []);
  return connectionALS.run(
    {
      connection,
      context,
      readServer,
      stateSession: requestStateSession(session),
      dumpScope,
      exposition,
    },
    async () => {
      try {
        return await fn();
      } finally {
        await closeRequestReads(context, readServer);
      }
    },
  );
}

import { resolveDestinationSapConfig } from './connections/destinationResolver';
import {
  clearDestinationsCache,
  getAvailableDestinations,
} from './lib/btp-destinations';
import {
  CLOUD_LOCAL_TOOL_EXPOSITIONS,
  CLOUD_LOCAL_TOOLS,
  mergeCloudLocalTools,
} from './lib/cloud-local-tools';
import {
  createCollectionPersistence,
  PersistentHistoryStore,
  type RestoreStatus,
  type RetryRestoreOptions,
  retryRestore,
  storePrefixFor,
} from './lib/collection-persistence';
import type { PromptCachingRole } from './lib/deploy-role-config';
import { type DumpBufferStore, makeDefaultDumpBuffer } from './lib/dump-buffer';
import {
  handleGetDumpSectionCall,
  parseFormattedDumpPayload,
} from './lib/get-dump-section';
import { hubLlmKey, makeHubLlm } from './lib/llm-factory';
import { loggerAdapter } from './lib/logger';
import {
  collectionDimension,
  createCollectionProvider,
  isPersistentKind,
  PROVIDER_DEFAULT_DIMENSION,
  providerVectorDimension,
} from './lib/rag-provider-factory';
import {
  appendBaseSkills,
  buildSkillsPool,
  logSkillsPool,
} from './lib/skills-pool';
import { systemToolTrust } from './lib/system-tool-trust';
import { skillDescriptionsRag, trustedSkillResults } from './lib/trusted-skill';
import { CollectionRegistry } from './rag-collections';

function toJsonSchema(inputSchema: z.ZodObject) {
  // SAP AI Core Orchestration expects the parameter schema without these keys.
  const { $schema, additionalProperties, ...schema } = z.toJSONSchema(
    inputSchema,
    { io: 'input' },
  );
  return schema;
}

// NOTE: Custom stage handlers (CustomClassifyHandler, CustomToolSelectHandler,
// CustomRagUpsertHandler) and StructuredPipelineDefinition removed in 6.0.0.
// llm-agent now uses DefaultPipeline with consumer-defined RAG stores only.

export type DestinationAgentHandle = SmartAgentHandle & {
  executor: SmartAgent;
  recMcp: RecordingMcpClient;
  workers: ReadonlyMap<string, ISubAgent>;
  profileRunner: AgentProfileRunner;
  trustResolver: TrustResolver;
  toolTrust: ReturnType<typeof getSystemToolTrust>;
  toolTrustFor: (
    resolver: TrustResolver,
  ) => ReturnType<typeof getSystemToolTrust>;
};
export type HubAgentHandle = SmartAgentHandle & Partial<DestinationAgentHandle>;
const agentHandles = new Map<string, HubAgentHandle>();

/** Set to true after initSmartAgents() completes, regardless of destination success */
let initializationDone = false;

/** Agent without MCP tools — used while the subaccount has no destination */
let llmOnlyHandle: SmartAgentHandle | null = null;
/** Agent without MCP tools — the escape-hatch fallback for an existing but
 * unreachable destination (LLM_AGENT_ALLOW_LLM_ONLY_FALLBACK) */
let llmOnlyFallbackHandle: SmartAgentHandle | null = null;

/** Immutable LLM clients shared by model name. */
const modelLlms = new Map<string, ReturnType<typeof makeHubLlm>>();
const planAuthorLlms = new Map<string, ReturnType<typeof makeHubLlm>>();
let sharedClassifierLlm: ReturnType<typeof makeHubLlm> | null = null;

/** Check if at least one SmartAgent is initialized and ready */
export function isAgentReady(): boolean {
  return !toolSearchFailure() && (initializationDone || agentHandles.size > 0);
}

/** Deploy main model; request choices never change this value. */
export function getCurrentModel(): string {
  return getAgentConfig().llm.model;
}

export function getCurrentPlannerModel(): string {
  return getAgentConfig().llm.plannerModel ?? getCurrentModel();
}

export function getCurrentClassifierModel(): string {
  return getAgentConfig().llm.classifierModel;
}

/** Shared metrics instance (survives agent rebuilds) */
const metrics = new InMemoryMetrics();

/** Get agent metrics snapshot */
export function getAgentMetrics() {
  return metrics.snapshot();
}

// ---------------------------------------------------------------------------
// Multi-destination state management
// ---------------------------------------------------------------------------

/** Per-destination pre-built state for fast switching */
export interface DestinationState {
  mcpAdapter: McpClientAdapter | null;
  toolsRag: ExpositionFilteringRag;
  toolCount: number;
  status: 'pending' | 'ready' | 'vectorizing' | 'error' | 'unreachable';
  error?: string | LlmError;
  /** BTP destination ProxyType ('OnPremise' | 'Internet'), when known. */
  proxyType?: string;
  /**
   * True when this destination requires the caller's own SAP credentials
   * (on-premise / NoAuthentication). The chat UI uses this to prompt for
   * login/password on connect. Cloud destinations (JWT) are false.
   */
  requiresCredentials?: boolean;
  authentication?: string;
  /**
   * When the background retry loop will next look at this destination, as an
   * epoch millisecond timestamp. Set only while `status === 'unreachable'`
   * and a retry is armed; `undefined` when nothing is scheduled.
   */
  nextProbeAt?: number;
}

/** Map of destination name → pre-built state */
const destinationStates = new Map<string, DestinationState>();

/**
 * In-flight `initDestination` promises, keyed by destination name.
 * Guarantees at most ONE concurrent vectorization per destination: every
 * caller (startup warm, background loop, /destinations/refresh, the retry
 * timer, and the lazy path in getSmartAgent) goes through
 * `ensureDestinationInit`, so a refresh/retry racing a first request cannot
 * double-vectorize the same destination.
 */
const destinationInits = new Map<string, Promise<DestinationState>>();

// ---------------------------------------------------------------------------
// System-to-destination mapping (e.g., "DEV.100" → "S4HANA_DEV")
// ---------------------------------------------------------------------------
// Configured via DESTINATION_MAPPING env var: "DEV.100=S4HANA_DEV,QAS.600=S4HANA_QAS"

const systemDestinationMap = new Map<string, string>();

/** Load the configured DESTINATION_MAPPING at startup */
function initDestinationMapping(): void {
  const log = cds.log('agent-manager');
  for (const [system, dest] of Object.entries(
    getAgentConfig().mcp.systemDestinations,
  )) {
    systemDestinationMap.set(system, dest);
  }
  if (systemDestinationMap.size > 0) {
    log.info('Destination mapping loaded', {
      mappings: Object.fromEntries(systemDestinationMap),
    });
  }
}

/**
 * Resolve a SAP system code (e.g., "DEV.100") to a BTP destination name.
 * Returns the destination name if found and active, or an error.
 */
export function resolveSystemDestination(systemCode: string): {
  ok: boolean;
  destination?: string;
  error?: string;
} {
  const dest = systemDestinationMap.get(systemCode);
  if (!dest) {
    return {
      ok: false,
      error: `No destination mapping for system "${systemCode}". Configure DESTINATION_MAPPING env var.`,
    };
  }

  // Resolving a system code is just a NAME mapping — it must NOT require the
  // destination to be vectorized. With no blocking startup init, a cold-start
  // caller may resolve before warmup finishes; absent / pending / vectorizing
  // are all resolvable. Fail only on a terminal state (unreachable / error).
  const state = destinationStates.get(dest);
  if (state?.status === 'unreachable' || state?.status === 'error') {
    const error =
      state.error instanceof Error ? state.error.message : state.error;
    return {
      ok: false,
      error: `Destination "${dest}" (mapped from "${systemCode}") is ${state.status}: ${error || 'unavailable'}`,
    };
  }

  // Kick off warmup (fire-and-forget) so a resolve also starts vectorization;
  // the subsequent getSmartAgent call then waits on the same shared init.
  if (!agentHandles.has(dest)) {
    ensureDestinationInit(dest).catch(() => undefined);
  }

  return { ok: true, destination: dest };
}

/** Get all configured system-to-destination mappings */
export function getDestinationMappings(): Record<string, string> {
  return Object.fromEntries(systemDestinationMap);
}

/**
 * Last-used destination per (user, session), for detecting switches.
 *
 * Keyed by the user as well as the session: keyed by the session alone, two
 * users whose sessions carried the same id shared an entry, so one user's
 * destination could be read for another's request.
 */
const lastDestinationBySession = new Map<string, string>();

function destinationKey(userId: string, sessionId: string): string {
  // A tuple, not a join: no separator keeps ("a", "b c") and ("a b", "c") apart
  // whatever a caller puts in a cookie.
  return JSON.stringify([userId, sessionId]);
}

/** Last-used destination for a user's session, or the configured default. */
export function getCurrentDestination(
  userId?: string,
  sessionId?: string,
): string {
  if (userId && sessionId) {
    return (
      lastDestinationBySession.get(destinationKey(userId, sessionId)) ||
      getAgentConfig().mcp.destination
    );
  }
  return getAgentConfig().mcp.destination;
}

/** Track which destination a user's session is using. */
export function setSessionDestination(
  userId: string,
  sessionId: string,
  destination: string,
): void {
  lastDestinationBySession.set(destinationKey(userId, sessionId), destination);
}

/** Forget a user's session destination. Nothing cleared it before. */
export function forgetSessionDestination(
  userId: string,
  sessionId: string,
): void {
  lastDestinationBySession.delete(destinationKey(userId, sessionId));
}

/**
 * LLM-only mode with no destination in the subaccount yet: the LLM answers,
 * but nothing SAP-side (MCP tools) works until a destination appears.
 */
export function isWaitingForDestinations(): boolean {
  return !getAgentConfig().mcp.destination && destinationStates.size === 0;
}

/** Get all destination states for API/UI consumption */
export function getDestinationStates(): Array<{
  name: string;
  status: string;
  toolCount: number;
  error?: string;
  proxyType?: string;
  requiresCredentials?: boolean;
  authentication?: string;
}> {
  return [...destinationStates.entries()].map(([name, state]) => ({
    name,
    status: state.status,
    toolCount: state.toolCount,
    error: state.error instanceof Error ? state.error.message : state.error,
    proxyType: state.proxyType,
    requiresCredentials: state.requiresCredentials,
    authentication: state.authentication,
  }));
}

/**
 * Refresh unreachable destinations on demand (called from API endpoint).
 * Re-runs initDestination for all unreachable destinations.
 * Returns updated destination states.
 */
export async function refreshDestinations(): Promise<
  ReturnType<typeof getDestinationStates>
> {
  const log = cds.log('agent-manager');

  // Force re-fetch from BTP (clear 5-min cache)
  clearDestinationsCache();
  const available = await getAvailableDestinations();

  // New destinations not yet in state map
  const newDests = available.filter((d) => !destinationStates.has(d.name));

  // Already known unreachable destinations
  const unreachable = [...destinationStates.entries()]
    .filter(([, s]) => s.status === 'unreachable')
    .map(([name]) => name);

  log.info('Manual destination refresh triggered', {
    fetched: available.map((d) => d.name),
    new: newDests.map((d) => d.name),
    unreachable,
  });

  for (const d of newDests) {
    await ensureDestinationInit(d.name);
  }

  for (const name of unreachable) {
    await ensureDestinationInit(name);
    const state = destinationStates.get(name);
    if (state?.status === 'ready') {
      log.info('Destination recovered after manual refresh', {
        destination: name,
        toolCount: state.toolCount,
      });
    }
  }

  return getDestinationStates();
}

// ---------------------------------------------------------------------------
// Providers (built once at startup by server.ts, spec §4.1)
// ---------------------------------------------------------------------------

let providers: Providers | null = null;

/** Called once by server startup; components get instances, not config. */
export function initProviders(p: Providers): void {
  historyProviders.clear();
  sharedHistoryRag?.setQueryEmbedder(
    p.embedding ? agentQueryEmbedder(p.embedding) : undefined,
  );
  // Provider-only consumers do not need access stores. Validate the backend
  // when an agent or caller first requests access, retaining real persistence.
  initHubRagAccess(() =>
    createHubRagAccess(p.collections ?? null, p.stores.backendOf('persistent')),
  );
  providers = p;
}

export function getProviders(): Providers {
  if (!providers)
    throw new Error(
      'providers not initialized: startProviders() must run before use',
    );
  return providers;
}

/**
 * The query embedder for a search the hub runs itself (a chat's collections):
 * one embedding of the query, shared by every store searched with it. The chat
 * controller carries none, since it retrieves nothing.
 */
export function getQueryEmbedder(): IQueryEmbedder | undefined {
  const e = providers?.embedding;
  return e ? agentQueryEmbedder(e, 'collection-retrieval') : undefined;
}

/** False until startup has built and migrated every hub provider. */
export function isProvidersReady(): boolean {
  return providers !== null && isRagMigrationReady();
}

// ---------------------------------------------------------------------------
// Collection Registry (singleton — manages dynamic RAG collections)
// ---------------------------------------------------------------------------

let collectionRegistryInstance: CollectionRegistry | null = null;
let trustResolverInstance: TrustResolver | undefined;
let trustStoreInstance: TrustStore | undefined;
export function getTrustResolver(): TrustResolver {
  const registry = getCollectionRegistry();
  if (!trustResolverInstance)
    trustResolverInstance = new TrustResolver(
      registry,
      trustStoreInstance,
      getAgentConfig().trust.defaults,
    );
  return trustResolverInstance;
}
export function getTrustStore(): TrustStore | undefined {
  return trustStoreInstance;
}

/** Get or create the shared CollectionRegistry. */
export function getCollectionRegistry(): CollectionRegistry {
  if (!collectionRegistryInstance) {
    const {
      embedding: e,
      stores,
      collections,
      compatibleEmbeddingResourceGroups,
    } = getProviders();
    const persistentKind = stores.backendOf('persistent');
    if (isPersistentKind(persistentKind)) {
      // Explicit, never a silent in-memory fallback for a persistent kind.
      if (!collections || !e)
        throw new Error(
          `LLM_AGENT_RAG_BACKEND is "${persistentKind}" but no collection provider was built (an embedder is required)`,
        );
      cds.log('rag-collections').info('Persistent collections', {
        backend: persistentKind,
        dimension: collectionDimension(persistentKind),
      });
    }
    collectionRegistryInstance = new CollectionRegistry({
      embedder: e?.retrieval ?? null,
      breaker: e?.breaker ?? null,
      // LLM_AGENT_RAG_BACKEND, not "vector whenever an embedder exists":
      // another class's embedder must not move persistent collections.
      defaultBackend: persistentKind,
      // A persistent kind: user and session collections go to its catalog.
      ...(collections && e
        ? {
            persistence: createCollectionPersistence(
              collections,
              fingerprintHash(e.fingerprint),
              {
                compatibleEmbedderHashes: compatibleFingerprintHashes(
                  e.fingerprint,
                  compatibleEmbeddingResourceGroups,
                ),
                vectorDimension: providerVectorDimension(collections),
                storePrefix: storePrefixFor(
                  persistentKind,
                  getAgentConfig().rag.qdrant?.prefix,
                ),
              },
            ),
          }
        : {}),
    });
  }
  if (!collectionRegistryInstance.trustResolver) {
    trustResolverInstance = new TrustResolver(
      collectionRegistryInstance,
      trustStoreInstance,
      getAgentConfig().trust.defaults,
    );
    collectionRegistryInstance.trustResolver = trustResolverInstance;
  }
  return collectionRegistryInstance;
}

/**
 * Start restoring persistent collections into the registry, retrying until it
 * succeeds (30 s, doubling to 5 min; each attempt logged). Called by server
 * startup right after `initProviders`. A no-op when nothing persists. The
 * promise resolves once restored; nothing need wait for it — the registry's
 * methods wait for the restore themselves, and /health reports it.
 */
export async function startCollectionRestore(
  opts: Omit<RetryRestoreOptions, 'log'> = {},
): Promise<void> {
  const registry = getCollectionRegistry();
  const { collections, stores, embedding } = getProviders();
  if (!trustStoreInstance) {
    const kind = stores.backendOf('persistent');
    let dimension = PROVIDER_DEFAULT_DIMENSION;
    trustStoreInstance = collections
      ? new TrustStore(
          new PersistentHistoryStore(collections, cds.log('trust-store'), {
            storePrefix: storePrefixFor(
              kind,
              getAgentConfig().rag.qdrant?.prefix,
            ),
            storeName: 'h_trust',
            beforeOpen: async () => {
              if (kind === 'qdrant' && embedding)
                dimension = (
                  await embedding.retrieval.embedDocument('dimension probe')
                ).vector.length;
            },
          }),
          () => dimension,
        )
      : new TrustStore(new InMemoryRag(), dimension);
    trustResolverInstance = new TrustResolver(
      registry,
      trustStoreInstance,
      getAgentConfig().trust.defaults,
    );
    registry.trustResolver = trustResolverInstance;
  }
  if (registry.restoreStatus().state === 'off') return Promise.resolve();
  const log = cds.log('rag-collections');
  return retryRestore(() => registry.restore(), {
    ...opts,
    log: {
      info: (m, d) => (d === undefined ? log.info(m) : log.info(m, d)),
      warn: (m, d) => (d === undefined ? log.warn(m) : log.warn(m, d)),
    },
  });
}

/**
 * Where the restore of persistent collections stands, for /health. Before the
 * providers are built, a configured persistent kind is `pending`.
 */
export function collectionsRestoreStatus(): RestoreStatus {
  if (!isProvidersReady())
    return isPersistentKind(getAgentConfig().rag.backends.persistent)
      ? { state: 'pending' }
      : { state: 'off' };
  return getCollectionRegistry().restoreStatus();
}

/**
 * A tools store with the configured skill cap. Every tool store the agent
 * builds goes through here, so the cap is read from the config in one place.
 */
function toolsStore(
  inner: IRag,
  writer?: IRag,
  skills?: IRag,
  analyzer?: ToolQueryAnalyzer,
  queryEmbedder?: IQueryEmbedder,
  toolGate?: 'classifier' | 'off',
  backend: RagBackendKind = getAgentConfig().rag.backends.tools,
  probeQueryEmbedder?: IQueryEmbedder,
): ExpositionFilteringRag {
  return new ExpositionFilteringRag(
    inner,
    writer,
    skills,
    getAgentConfig().agent.skillRagK,
    analyzer,
    queryEmbedder,
    toolGate,
    undefined,
    undefined,
    undefined,
    undefined,
    backend,
    probeQueryEmbedder,
  );
}

/** Create a tools RAG store (one per destination), wrapped to ignore ragFilter */
async function createToolsRagStore(
  stores: Providers['stores'],
  translateQueries: boolean,
  queryEmbedder?: IQueryEmbedder,
  toolGate?: 'classifier' | 'off',
  probeQueryEmbedder?: IQueryEmbedder,
): Promise<ExpositionFilteringRag> {
  // One backend per collection. They are separate stores, not one store with a
  // tag: a tool a role cannot run must not be searchable by that role at all.
  // The name is ignored by the `vector` backend; `qdrant` tool stores are
  // opened by loadToolCorpus under their fixed role names. Queries are
  // translated by the wrapper, not by a backend preprocessor.
  const makeBackend = () => stores.create('tools', 'unused');
  return toolsStore(
    makeBackend(),
    makeBackend(),
    undefined,
    translateQueries ? createToolQueryAnalyzer() : undefined,
    queryEmbedder,
    toolGate,
    stores.backendOf('tools'),
    probeQueryEmbedder,
  );
}

export function createToolQueryAnalyzer(): ToolQueryAnalyzer {
  const config = getAgentConfig();
  return new ToolQueryAnalyzer(
    async () =>
      makeHubLlm(
        {
          contextCapture: config.llm.contextCapture,
          provider: config.llm.provider,
          apiKey: config.llm.apiKey,
          baseURL: config.llm.baseUrl,
          component: 'analyst',
          role: 'classifier',
          model: config.llm.classifierModel,
          maxTokens: config.llm.maxTokens,
          resourceGroup: config.llm.resourceGroup,
          whenThrottled: config.llm.whenThrottled,
        },
        config.llm.temperature === undefined ? undefined : 0.1,
      ),
    config.agent.toolGateTimeoutMs,
  );
}

/** One router for the configured session backend; the trusted caller selects a collection. */
let sharedHistoryRag: SessionHistoryRouter | undefined;

export function getSharedHistoryRag(): SessionHistoryRouter {
  if (sharedHistoryRag) return sharedHistoryRag;
  const config = getAgentConfig();
  const kind = getProviders().stores.backendOf('session');
  const provider = isPersistentKind(kind)
    ? historyProvider(kind)
    : volatileHistoryProvider((name) =>
        getProviders().stores.create('session', name),
      );
  const embedding = getProviders().embedding;
  sharedHistoryRag = new SessionHistoryRouter(provider, {
    storeUrl: kind === 'qdrant' ? config.rag.qdrant?.url : undefined,
    historyRecencyWeight: config.agent.historyRecencyWeight,
    historyRrfK: config.agent.historyRrfK,
    queryEmbedder: embedding ? agentQueryEmbedder(embedding) : undefined,
    embedderFp:
      embedding && isPersistentKind(kind)
        ? fingerprintHash(embedding.fingerprint)
        : undefined,
    storageBackend: kind,
    trustResolver: () => resolverFor(getCollectionRegistry()),
    log: cds.log('session-history'),
    storePrefix: storePrefixFor(kind, config.rag.qdrant?.prefix),
  });
  initSessionHistoryRouter(sharedHistoryRag);
  return sharedHistoryRag;
}

/**
 * The provider of the `session` class's backend: the collections' provider
 * when both classes are on the same backend, else one of its own.
 */
const historyProviders = new Map<RagBackendKind, IRagProvider>();

export function historyProvider(kind: RagBackendKind): IRagProvider {
  const cached = historyProviders.get(kind);
  if (cached) return cached;
  const p = getProviders();
  if (p.stores.backendOf('persistent') === kind && p.collections)
    return p.collections;
  if (!p.embedding)
    throw new Error(
      `LLM_AGENT_SESSION_RAG_BACKEND is "${kind}" but no embedder was built`,
    );
  const provider = createCollectionProvider(
    getAgentConfig().rag,
    p.embedding,
    process.env,
    undefined,
    kind,
  );
  if (!provider)
    throw new Error(`no history provider for session backend "${kind}"`);
  historyProviders.set(kind, provider);
  return provider;
}

// ---------------------------------------------------------------------------
// Tool vectorization (extracted for reuse across destinations)
// ---------------------------------------------------------------------------

/** Minimal tool shape needed to assemble a tool-doc (from listTools OR HandlerExporter). */
export type ToolDocInput = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: ToolEffectAnnotations;
};
type ToolDocBasicEntry = {
  name: string;
  description: string;
  paramNames: string;
  text: string;
};

function toolParamNames(inputSchema: ToolDocInput['inputSchema']): string[] {
  if (inputSchema instanceof z.ZodObject) return Object.keys(inputSchema.shape);
  if (!inputSchema || typeof inputSchema !== 'object') return [];
  if ('properties' in inputSchema) {
    const properties = inputSchema.properties;
    return properties && typeof properties === 'object'
      ? Object.keys(properties)
      : [];
  }
  return Object.entries(inputSchema)
    .filter(([, value]) => value instanceof z.ZodType)
    .map(([name]) => name);
}

/**
 * The base "Tool / Description / Parameters" text of one tool — the text the
 * intent generator enriches and caches (`srv/tool-intents.json`, `text`), so
 * the generator and runtime must build it the same way. Parameters are the
 * input schema's property names, whether it comes from Zod or MCP JSON Schema.
 */
export function baseToolText(t: ToolDocInput): string {
  const paramNames = toolParamNames(t.inputSchema).join(', ');
  const search = toolSearchText(t.name);
  return [
    `Tool: ${t.name}`,
    `Description: ${t.description}`,
    paramNames ? `Parameters: ${paramNames}` : '',
    search
      ? `Keywords: ${search.keywords.join(', ')}\nIntent: ${search.semantic}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Assemble the FINAL tool-doc corpus text — destination-independent and
 * deterministic for CACHED tools. This is the single source of truth for the
 * embedded text, shared by runtime vectorization and the build-time embedding
 * generator (`tools/generate-tool-embeddings.ts`). Byte-identical to the former
 * inline logic: base "Tool/Description/Parameters" text → `tool-intents.json`
 * enriched text when present → CRUD/"Workflow:" hints appended.
 *
 * Params are read via `toJsonSchema` so a raw Zod `inputSchema` (HandlerExporter)
 * yields the same names as an already-JSON-Schema `inputSchema` (listTools).
 *
 * Returns `entries` (final text, with hints) and `uncached` (base entries, NO
 * hints — the LLM enrich step consumes these and OVERWRITES the entry text,
 * preserving the existing hints-loss quirk for uncached tools). `cached` flags
 * whether the tool had an enriched intent (so the generator can fail-fast).
 */
export function buildToolDocs(tools: ToolDocInput[]): {
  entries: { name: string; text: string; cached: boolean }[];
  uncached: ToolDocBasicEntry[];
} {
  const basicEntries: ToolDocBasicEntry[] = tools.map((t) => ({
    name: t.name,
    description: t.description || '',
    paramNames: toolParamNames(t.inputSchema).join(', '),
    text: baseToolText(t),
  }));

  // Pre-generated intent cache: cached (enriched) tools are deterministic; the
  // rest are collected as uncached for the LLM enrich step downstream.
  const cache = getToolIntentCache();
  const uncached: ToolDocBasicEntry[] = [];
  const entries = basicEntries.map((t) => {
    const cached = cache?.[t.name];
    // A changed description invalidates the cached intent.
    if (cached?.text === t.text && cached.enriched?.includes('\nIntent:')) {
      return { name: t.name, text: cached.enriched, cached: true };
    }
    uncached.push(t);
    return { name: t.name, text: t.text, cached: false };
  });

  // Enrich CRUD tool descriptions with related operation context (BM25/vector
  // recall). Appended to both cached and uncached text.
  const toolNameSet = new Set(basicEntries.map((t) => t.name));
  for (const t of entries) {
    const m = t.name.match(/^(Create|Update|Get)(.+)$/);
    if (!m) continue;
    const [, verb, object] = m;
    const objWords = object.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    const hints: string[] = [];
    if (verb === 'Create') {
      if (toolNameSet.has(`Update${object}`))
        hints.push(
          `After creating, use Update${object} (update ${objWords}) to add source code/content.`,
        );
      if (toolNameSet.has(`Activate${object}`))
        hints.push(
          `Use Activate${object} (activate ${objWords}) to activate after creation.`,
        );
    } else if (verb === 'Update') {
      if (toolNameSet.has(`Create${object}`))
        hints.push(
          `Also used after create ${objWords} (Create${object}) to add implementation.`,
        );
    } else if (verb === 'Get') {
      if (toolNameSet.has(`Update${object}`))
        hints.push(
          `Use to inspect current ${objWords} before update (Update${object}), or verify after create (Create${object}).`,
        );
    }
    if (hints.length > 0) {
      t.text += `\nWorkflow: ${hints.join(' ')}`;
    }
  }

  for (const entry of entries) {
    if (getToolExpositionMap().get(entry.name) !== 'high') continue;
    const original = basicEntries.find((tool) => tool.name === entry.name);
    const text = objectToolText(entry.name, original?.description ?? '');
    if (text) {
      entry.text = text;
      const basic = uncached.find((tool) => tool.name === entry.name);
      if (basic) basic.text = text;
    }
  }
  return { entries, uncached };
}

// ---------------------------------------------------------------------------
// Shared tool corpus (destination-independent, vectorized ONCE)
// ---------------------------------------------------------------------------
// The tool set + intent text is identical for every destination (tools come
// from HandlerExporter, not from a per-destination system), so the tool-RAG is
// built ONCE and shared by all destination agents instead of re-vectorized N
// times. Read-only after build → safe to share across agents.

/**
 * HandlerExporter include-config — the single source of truth shared by the RAG
 * tool list (`listToolDefsFromExporter`) and the callable MCP adapter
 * (`buildEmbeddedMcpAdapter`) so they never diverge.
 *
 * The hub serves the read-only and high-level tools, plus search and system.
 * It has no use for the low-level API: it duplicates the high-level tools at a
 * finer grain, and exposing both lets the agent pick a low-level step for a
 * "create" the high-level tool does whole. The agent uses the object-oriented
 * API.
 */
export function corpusExporterConfig() {
  return {
    systemContextResolver: requestSystemContextResolver,
    systemContextRules: requestSystemContextRules,
    includeReadOnly: true,
    includeHighLevel: true,
    includeSystem: true,
    includeData: true,
    includeSearch: true,
    partsPerEnvelope: readOptions().partsPerEnvelope,
    requestsInFlight: readOptions().requestsInFlight,
    logger: loggerAdapter,
  };
}

export function getHandlerExporterConfig() {
  return { ...corpusExporterConfig(), ...restrictionExporterOptions() };
}

/** Static, unrestricted destination-free tool names. */
let embeddedToolNames: ReadonlySet<string> | undefined;
let externalDocs: ExternalMcp | undefined;
export function reservedToolNames(): string[] {
  return [
    ...getToolExpositionMap().keys(),
    ...ragToolNames,
    submitVerdictTool.name,
  ];
}
export function docsMcp(): ExternalMcp {
  if (externalDocs) return externalDocs;
  const configured = getAgentConfig().externalMcp ?? {
    roles: { planner: [], executor: [], checker: [], analyst: [] },
    trust: {},
  };
  // Retain configured namespaces, but never discover planner-only destinations.
  externalDocs = new ExternalMcp(
    configured,
    reservedToolNames,
    undefined,
    undefined,
    undefined,
    externalToolEmbedder,
    () => providers?.embedding?.probeQueryEmbedder,
    ['planner'],
  );
  return externalDocs;
}
function externalToolEmbedder() {
  return (
    providers?.embedding?.toolSearchRetrieval ?? providers?.embedding?.retrieval
  );
}

function withExternalToolsRag(
  rag: IRag,
  role: string,
  config: AgentConfig,
): IRag {
  return withUserMcpToolsRag(
    docsMcp().withToolsRag(rag, role),
    role,
    config.externalMcp,
    () =>
      providers?.embedding?.userMcpToolSearchRetrieval ??
      externalToolEmbedder(),
    () => providers?.embedding?.probeQueryEmbedder,
  );
}

function acceptsExternalPolicyName(name: string): boolean {
  return acceptsUserMcpPolicyName(name) || docsMcp().acceptsPolicyName(name);
}

function builtInToolTrust(resolver: TrustResolver): ToolTrust {
  const system = systemToolTrust(isEmbeddedSystemTool, resolver);
  const client = clientToolTrust(resolver);
  return (name) =>
    userMcpToolTrust(name, resolver) ??
    docsMcp().toolTrust(name, resolver) ??
    system(name) ??
    client(name);
}

export function isEmbeddedSystemTool(name: string): boolean {
  embeddedToolNames ??= new Set(
    exporterEntries().map((e) => e.toolDefinition.name),
  );
  return name === findToolsDefinition.name || embeddedToolNames.has(name);
}
function currentTrustResolver(): TrustResolver {
  return resolverFor(
    collectionRegistryInstance ?? {
      trustResolver: new TrustResolver(
        undefined,
        trustStoreInstance,
        getAgentConfig().trust.defaults,
      ),
    },
  );
}
export function getSystemToolTrust() {
  return builtInToolTrust(currentTrustResolver());
}

const SAP_READ_GUIDANCE =
  'For large ABAP source, first read part:"size". Use GetObjectOutline with view:"kinds" then view:"parts" and filters, and GetSourcePart for only the needed elements. Provide explicit row_number for GetSqlQuery and max_rows for GetTableContents, based on the requested data. Provide max_objects for memory snapshot reads. On legacy, use the supported whole or ranged reads.';

function agentToolDescription(description: string): string {
  // The exporter describes a server-owned fresh session for long reads.
  return description
    .replace(
      ' Runs on an ABAP session of its own and answers its result in the call.',
      '',
    )
    .replace(
      ' Runs on an ABAP session of its own. By default the run goes on after the call, and its result comes back under the run_handle the call gives; with background false the result comes back in the call.',
      '',
    );
}

// Read the shipped admission table: it is the same table the server uses.
const batchRows: { set: string; tool: string }[] = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(require.resolve('@mcp-abap-adt/lib')),
      '..',
      'tools',
      'batch-handlers.json',
    ),
    'utf8',
  ),
);
const envelopeReads = new Set(
  batchRows.filter((row) => row.set === 'core').map((row) => row.tool),
);

function envelopeSurface(
  name: string,
  description: string,
  inputSchema: z.ZodObject,
) {
  if (!envelopeReads.has(name)) return { description, inputSchema };
  return {
    description: envelopedDescription(description, name, true),
    inputSchema: inputSchema.extend({
      envelope_handle: z
        .string()
        .optional()
        .describe(
          'Handle of an open read envelope; the result comes back when executed.',
        ),
    }),
  };
}

function exporterEntries(config = corpusExporterConfig()) {
  return [
    ...new HandlerExporter(config).getHandlerEntries(),
    ...additionalReadEntries(),
  ].map((entry) => {
    const def = entry.toolDefinition;
    return {
      ...entry,
      toolDefinition: {
        ...def,
        ...envelopeSurface(def.name, def.description, def.inputSchema),
      },
    };
  });
}

export function agentHandlerEntries() {
  return exporterEntries(getHandlerExporterConfig()).filter(
    (entry) => !isToolDenied(entry.toolDefinition.name),
  );
}

function toolSurfaceForSystem(
  definition: ReturnType<typeof exporterEntries>[number]['toolDefinition'],
  systemType?: ReturnType<typeof connectionSystemType>,
) {
  if (!systemType) return definition;
  if (
    definition.available_in?.length &&
    !definition.available_in.includes(systemType)
  )
    return undefined;
  const variant =
    definition.variants?.[systemType === 'cloud' ? 'cloud' : 'onprem'];
  if (definition.variants && !variant) return undefined;
  return variant
    ? {
        ...definition,
        ...envelopeSurface(
          definition.name,
          variant.description,
          variant.inputSchema,
        ),
      }
    : definition;
}

export function listToolDefsFromExporter(
  systemType?: ReturnType<typeof connectionSystemType>,
): ToolDocInput[] {
  const coreTools = exporterEntries().flatMap((e) => {
    const definition = toolSurfaceForSystem(e.toolDefinition, systemType);
    return definition
      ? [
          {
            name: definition.name,
            annotations: toolDefinitionAnnotations(definition),
            description: agentToolDescription(definition.description),
            inputSchema: toJsonSchema(definition.inputSchema),
          },
        ]
      : [];
  });
  return mergeCloudLocalTools(coreTools);
}

/**
 * The canonical shared tool corpus (deterministic for cached tools) — the single
 * source of truth for both the build-time embedding generator and the runtime
 * bundle loader's per-entry text match. Built from `HandlerExporter` (no
 * destination) via `buildToolDocs`; `cached` marks tools with a pre-generated
 * intent (uncached tools are LLM-enriched at runtime, not part of the bundle).
 */
export function getSharedCorpusDocs(): SharedCorpusDoc[] {
  const definitions = listToolDefsFromExporter();
  const byName = new Map(
    definitions.map((definition) => [definition.name, definition]),
  );
  const { entries } = buildToolDocs(definitions);
  const expoMap = getToolExpositionMap();
  return entries.map((e) => ({
    id: `tool:${e.name}`,
    name: e.name,
    text: e.text,
    exposition: expoMap.get(e.name),
    cached: e.cached,
    readOnlyHint: byName.get(e.name)?.annotations?.readOnlyHint,
    acceptsEnvelopeHandle: toolParamNames(
      byName.get(e.name)?.inputSchema,
    ).includes('envelope_handle'),
  }));
}

// ---------------------------------------------------------------------------
// Build-time embedding bundle (srv/tool-embeddings.json)
// ---------------------------------------------------------------------------
// Precomputed embeddings for the full corpus, generated by
// tools/generate-tool-embeddings.ts. Loaded at startup via upsertPrecomputedRaw
// with ZERO embedding calls on the happy path (the vector space is gated by a
// config-only fingerprint; each vector by per-entry text identity).

export type { EmbedderFingerprint };

export type ToolEmbeddingBundle = {
  header: {
    embedderFingerprint: EmbedderFingerprint;
    embeddingDim: number;
    coreVersion?: string;
    generatedAt?: string;
    canary?: { text: string; vector: number[] };
  };
  entries: {
    id: string;
    name: string;
    text: string;
    vector: number[];
    exposition?: string;
    readOnlyHint?: boolean;
  }[];
};

/**
 * Pure plan (no embedding, no store writes — unit-testable): given a bundle, the
 * runtime corpus docs, and the runtime fingerprint, decide what loads from the
 * bundle (fingerprint match + per-entry text identity) vs what must be
 * vectorized at runtime (missing / changed text). A fingerprint mismatch
 * invalidates the WHOLE bundle.
 */
export function planBundleLoad(
  bundle: ToolEmbeddingBundle | null,
  runtimeDocs: SharedCorpusDoc[],
  runtime: EmbedderFingerprint,
  resourceGroups?: readonly string[],
): {
  usable: boolean;
  toLoad: {
    id: string;
    text: string;
    vector: number[];
    exposition?: string;
    readOnlyHint?: boolean;
  }[];
  supplementNames: string[];
} {
  if (
    !bundle ||
    !fingerprintMatches(
      bundle.header.embedderFingerprint,
      runtime,
      resourceGroups,
    )
  ) {
    return {
      usable: false,
      toLoad: [],
      supplementNames: runtimeDocs.map((d) => d.name),
    };
  }
  const byId = new Map(bundle.entries.map((e) => [e.id, e]));
  const toLoad: {
    id: string;
    text: string;
    vector: number[];
    exposition?: string;
    readOnlyHint?: boolean;
  }[] = [];
  const supplementNames: string[] = [];
  for (const d of runtimeDocs) {
    const be = byId.get(d.id);
    if (be && be.text === d.text) {
      toLoad.push({
        id: d.id,
        text: d.text,
        vector: be.vector,
        exposition: d.exposition,
        readOnlyHint: d.readOnlyHint,
      });
    } else {
      supplementNames.push(d.name);
    }
  }
  return { usable: true, toLoad, supplementNames };
}

export function loadToolEmbeddingBundle(
  file: string,
): ToolEmbeddingBundle | null {
  const p = path.resolve(__dirname, file);
  try {
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as ToolEmbeddingBundle;
  } catch {
    return null;
  }
}

/**
 * The tool vectors this configuration needs were not built. A deployment
 * defect (spec §4.4): startup never embeds the corpus, so the fix is to run the
 * build step for the target configuration and restart.
 */
export class ToolCorpusMissingError extends Error {
  constructor(detail: string) {
    super(
      `Tool vectors for this configuration were not built (${detail}). ` +
        'Run the build step: npx tsx tools/generate-tool-embeddings.ts with the target configuration.',
    );
    this.name = 'ToolCorpusMissingError';
  }
}

type BundleReader = (file: string) => ToolEmbeddingBundle | null;

export function planToolBundleLookup(
  fp: EmbedderFingerprint,
  docs: SharedCorpusDoc[],
  read: BundleReader,
  resourceGroups?: readonly string[],
) {
  const [target, ...alternatives] = bundleFilesFor(fp, resourceGroups);
  let selected = {
    file: target,
    plan: planBundleLoad(read(target), docs, fp, resourceGroups),
  };
  for (const file of alternatives) {
    if (selected.plan.usable && selected.plan.supplementNames.length === 0)
      break;
    const bundle = read(file);
    if (!bundle) continue;
    const plan = planBundleLoad(bundle, docs, fp, resourceGroups);
    if (
      plan.usable &&
      (!selected.plan.usable || plan.supplementNames.length === 0)
    )
      selected = { file, plan };
  }
  return { target, ...selected };
}

/** Catalog records by store name → their attributes. */
type CatalogReader = (p: Providers) => Promise<Map<string, unknown>>;

const defaultBundleReader: BundleReader = (file) =>
  loadToolEmbeddingBundle(file);

/** The catalog's records: Qdrant collection name → record attributes. */
const defaultCatalogReader: CatalogReader = async (p) => {
  const r = await p.stores.readToolCatalog();
  if (!r.ok) throw r.error;
  return r.value;
};

let readBundle: BundleReader = defaultBundleReader;
let readCatalog: CatalogReader = defaultCatalogReader;

export function setBundleReaderForTest(fn: BundleReader): void {
  readBundle = fn;
}
export function setCatalogReaderForTest(fn: CatalogReader): void {
  readCatalog = fn;
}
export function resetToolCorpusReadersForTest(): void {
  readBundle = defaultBundleReader;
  readCatalog = defaultCatalogReader;
}

/**
 * Load the built tool corpus for the configured `tools` backend. Never embeds
 * and never calls an LLM (spec §4.4):
 * - in-memory: the texts, keyword-only;
 * - vector: the bundle whose fingerprint AND every entry match;
 * - qdrant: current completion records and exact point counts in both role stores.
 * Anything else is a {@link ToolCorpusMissingError} naming the build step.
 *
 * `translateQueries: false` disables tool-query translation for measurement.
 * The server always keeps the default on every backend.
 */
export async function loadToolCorpus(
  p: Providers,
  docs: SharedCorpusDoc[],
  opts: { translateQueries?: boolean; toolGate?: 'classifier' | 'off' } = {},
): Promise<{ store: ExpositionFilteringRag; count: number }> {
  const uncached = docs.filter((x) => !x.cached).map((x) => x.name);
  if (uncached.length) {
    const shown = uncached.slice(0, 20).join(', ');
    const more =
      uncached.length > 20 ? ` and ${uncached.length - 20} more` : '';
    throw new ToolCorpusMissingError(
      `${uncached.length} tools have no intent in tool-intents.json — run ` +
        `npx tsx tools/generate-tool-intents.ts first: ${shown}${more}`,
    );
  }
  const backend = p.stores.backendOf('tools');

  if (backend === 'in-memory' || !p.embedding) {
    const store = toolsStore(
      new InMemoryRag(),
      new InMemoryRag(),
      undefined,
      opts.translateQueries === false ? undefined : createToolQueryAnalyzer(),
      undefined,
      opts.toolGate,
    );
    const w = store.writer();
    if (!w) throw new Error('Tool corpus store is not writable (in-memory)');
    let count = 0;
    for (const x of docs) {
      const res = await w.upsertRaw(x.id, x.text, {
        exposition: x.exposition,
        readOnlyHint: x.readOnlyHint,
      });
      if (!res.ok) throw corpusWriteError(x.id, res.error);
      count++;
    }
    return { store, count };
  }

  const fp = p.embedding.fingerprint;
  const resourceGroups = p.compatibleEmbeddingResourceGroups;
  if (backend === 'qdrant') {
    const roles = corpusByRole(docs);
    const names = {
      reader: toolStoreName('reader'),
      writer: toolStoreName('writer'),
    };
    const catalog = await readCatalog(p);
    const problems: string[] = [];
    for (const role of ['reader', 'writer'] as const) {
      const collection = p.stores.qdrantCollection(names[role]);
      if (!catalog.has(collection))
        problems.push(`${role}: no record for ${collection}`);
      else if (
        !recordIsCurrent(
          catalog.get(collection),
          fp,
          roles[role],
          resourceGroups,
        )
      )
        problems.push(
          `${role}: record is stale for ${collection} (built for another embedder or corpus)`,
        );
      else {
        const count = await p.stores.countPoints('tools', names[role]);
        if (!count.ok) throw count.error;
        if (count.value === 0)
          cds
            .log('tool-rag')
            .warn(`${role}: ${collection} is empty; no tools available`);
        else if (count.value !== roles[role].length)
          problems.push(
            `${role}: ${collection} has ${count.value} points; expected ${roles[role].length}`,
          );
      }
    }
    if (problems.length) throw new ToolCorpusMissingError(problems.join('; '));
    // Skills go to a per-process side store: the role stores are the build
    // step's and take no runtime writes (see ExpositionFilteringRag).
    const store = toolsStore(
      p.stores.create('tools', names.reader),
      p.stores.create('tools', names.writer),
      p.stores.createLocalTools(),
      opts.translateQueries === false ? undefined : createToolQueryAnalyzer(),
      agentQueryEmbedder(p.embedding, 'tool-search'),
      opts.toolGate,
      backend,
      p.embedding.probeQueryEmbedder,
    );
    return { store, count: docs.length };
  }

  const { target, plan } = planToolBundleLookup(
    fp,
    docs,
    readBundle,
    resourceGroups,
  );
  if (!plan.usable || plan.supplementNames.length > 0) {
    throw new ToolCorpusMissingError(
      plan.usable
        ? `bundle is stale for: ${plan.supplementNames.join(', ')}`
        : `no bundle ${target}`,
    );
  }
  const store = await createToolsRagStore(
    p.stores,
    opts.translateQueries ?? true,
    agentQueryEmbedder(p.embedding, 'tool-search'),
    opts.toolGate,
    p.embedding.probeQueryEmbedder,
  );
  const write = store.writer()?.upsertPrecomputedRaw;
  if (!write)
    throw new Error(
      'Tool corpus store cannot take precomputed vectors (vector backend)',
    );
  let count = 0;
  for (const e of plan.toLoad) {
    const res = await write(e.id, e.text, e.vector, {
      exposition: e.exposition,
      readOnlyHint: e.readOnlyHint,
    });
    if (!res.ok) throw corpusWriteError(e.id, res.error);
    count++;
  }
  return { store, count };
}

/** A failed corpus write: the load fails, naming the tool, instead of a partial corpus. */
function corpusWriteError(id: string, cause: { message: string }): Error {
  return new Error(`Tool corpus load failed writing ${id}: ${cause.message}`);
}

let sharedToolsRag: ExpositionFilteringRag | null = null;
let sharedToolsInit: Promise<ExpositionFilteringRag> | null = null;
let sharedToolCount = 0;
// The last failed load's error — a missing corpus, or an unreachable Qdrant
// catalog — so a request that needs tools can say WHY it cannot have them
// instead of "still initializing". Cleared on success.
let sharedToolsLoadError: Error | null = null;

/**
 * Load (once) and return the shared tool-RAG store. Global single-flight:
 * concurrent callers share ONE load; on success `sharedToolsRag` is cached and
 * reused; on failure the in-flight promise is cleared so a later call retries.
 * The load never embeds the corpus — see {@link loadToolCorpus}.
 */
function ensureSharedToolsVectorized(): Promise<ExpositionFilteringRag> {
  if (sharedToolsRag) return Promise.resolve(sharedToolsRag);
  if (sharedToolsInit) return sharedToolsInit;
  const log = cds.log('agent-manager');
  // Process-owned: whichever request happens to trigger the load must not be
  // charged for it — the corpus is shared, and its slot must not wait on it.
  sharedToolsInit = runOutsideAdmission(async () => {
    const { store, count } = await loadToolCorpus(
      getProviders(),
      getSharedCorpusDocs(),
    );
    sharedToolCount = count;
    sharedToolsRag = store;
    sharedToolsLoadError = null;
    log.info('Shared tool corpus loaded', {
      toolCount: count,
      backend: getProviders().stores.backendOf('tools'),
    });
    return store;
  });
  sharedToolsInit.catch((err) => {
    sharedToolsLoadError = err instanceof Error ? err : new Error(String(err));
    // Allow a retry on the next call after a failed load.
    sharedToolsInit = null;
  });
  return sharedToolsInit;
}

// ---------------------------------------------------------------------------
// Per-destination initialization
// ---------------------------------------------------------------------------

/**
 * Initialize a single destination: build MCP adapter, vectorize tools, build SmartAgent.
 * Updates destinationStates map and agentHandles map.
 */
async function initDestination(
  destinationName: string,
): Promise<DestinationState> {
  const log = cds.log('agent-manager');
  const config = getAgentConfig();

  log.info('Initializing destination', { destination: destinationName });

  // Carry destination metadata (proxyType/auth) so the UI can prompt for SAP
  // credentials on connect for on-premise destinations. Preserve any value
  // already set by the pre-populate pass.
  const prev = destinationStates.get(destinationName);
  let proxyType = prev?.proxyType;
  let authentication = prev?.authentication;
  let requiresCredentials = prev?.requiresCredentials;
  if (proxyType === undefined) {
    try {
      const meta = (await getAvailableDestinations()).find(
        (d) => d.name === destinationName,
      );
      if (meta) {
        proxyType = meta.proxyType;
        authentication = meta.authentication;
        requiresCredentials = destinationRequiresCredentials(
          meta.proxyType,
          meta.authentication,
        );
      }
    } catch {
      // Non-fatal: UI falls back to the 401 SAP_CREDENTIALS_REQUIRED prompt.
    }
  }

  // Shared tool corpus — loaded ONCE from the build step's output and reused by
  // every destination (destination-independent); the first caller triggers
  // the load, the rest share it. Nothing is embedded here.
  const sharedRag = await ensureSharedToolsVectorized();

  const state: DestinationState = {
    mcpAdapter: null,
    toolsRag: sharedRag,
    toolCount: sharedToolCount,
    status: 'vectorizing',
    proxyType,
    authentication,
    requiresCredentials,
  };
  destinationStates.set(destinationName, state);

  try {
    state.mcpAdapter = await buildEmbeddedMcpAdapter(
      destinationName,
      sharedRag,
    );

    // Build a full SmartAgent for this destination, referencing the SHARED
    // tool RAG (no per-destination re-vectorization).
    const adapter = state.mcpAdapter;
    const handle = await withExecutionLimits({}, () =>
      buildAgentForDestination(adapter, sharedRag, config),
    );
    agentHandles.set(destinationName, handle);
    state.status = 'ready';
    log.info('Destination ready', {
      destination: destinationName,
      toolCount: state.toolCount,
    });
  } catch (err) {
    const overflow = safeContextExceeded(err);
    const errorMsg =
      overflow?.message ?? (err instanceof Error ? err.message : String(err));
    state.error = overflow ?? errorMsg;
    // Distinguish unreachable (probe failed) from other init errors
    if (errorMsg.includes('unreachable')) {
      state.status = 'unreachable';
      log.warn('Destination unreachable, skipping', {
        destination: destinationName,
        error: errorMsg,
      });
    } else {
      state.status = 'error';
      log.error('Destination initialization failed', {
        destination: destinationName,
        error: errorMsg,
      });
    }
  }

  return state;
}

/**
 * Init a destination through the in-flight dedup map: if an init for `name` is
 * already running, return that promise; otherwise start one and register it,
 * clearing the entry when it settles. Callers that only want a READY handle
 * (getSmartAgent) must check `agentHandles` first — this always (re)runs
 * `initDestination` when nothing is in flight, which is what refresh/retry want.
 */
function ensureDestinationInit(name: string): Promise<DestinationState> {
  const existing = destinationInits.get(name);
  if (existing) return existing;
  // Process-owned: the caller that happens to trigger a destination's first
  // init must not be charged for it — the init is shared via single-flight.
  const p = runOutsideAdmission(() =>
    runWithoutLlmSpend(() => initDestination(name)),
  ).finally(() => {
    destinationInits.delete(name);
  });
  destinationInits.set(name, p);
  return p;
}

/**
 * Initialize remaining destinations in background (after primary is ready).
 * Fetches available SAP destinations from BTP Destination Service and
 * vectorizes each one's MCP tools into a separate RAG store.
 */
async function initBackgroundDestinations(): Promise<void> {
  const log = cds.log('agent-manager');

  try {
    const destinations = await getAvailableDestinations();
    // No privileged primary: warm ALL destinations. The configured
    // LLM_AGENT_MCP_DESTINATION is only an optional "warm this first" hint —
    // it is initialized like any other, just earlier in the queue.
    const hint = getAgentConfig().mcp.destination;
    const ordered = hint
      ? [
          ...destinations.filter((d) => d.name === hint),
          ...destinations.filter((d) => d.name !== hint),
        ]
      : destinations;

    if (ordered.length === 0) {
      log.info('No destinations to initialize');
      return;
    }

    log.info('Starting background destination warmup', {
      destinations: ordered.map((d) => d.name),
      warmFirst: hint || null,
    });

    // Register all destinations as 'pending' immediately so UI sees the full list
    for (const dest of ordered) {
      if (!destinationStates.has(dest.name)) {
        destinationStates.set(dest.name, {
          mcpAdapter: null,
          toolsRag: toolsStore(new InMemoryRag(), new InMemoryRag()),
          toolCount: 0,
          status: 'pending',
          proxyType: dest.proxyType,
          authentication: dest.authentication,
          requiresCredentials: destinationRequiresCredentials(
            dest.proxyType,
            dest.authentication,
          ),
        });
      }
    }

    // Sequential: each destination does embedding calls, avoid overwhelming the
    // embedding API. (No destination-level concurrency limit today; a later
    // change can add LLM_AGENT_DEST_INIT_CONCURRENCY if this proves too slow.)
    for (const dest of ordered) {
      const state = destinationStates.get(dest.name);
      if (state?.status === 'ready') continue;
      await ensureDestinationInit(dest.name);
    }

    const states = [...destinationStates.values()];
    log.info('Background destination initialization complete', {
      total: destinationStates.size,
      ready: states.filter((s) => s.status === 'ready').length,
      unreachable: states.filter((s) => s.status === 'unreachable').length,
      errors: states.filter((s) => s.status === 'error').length,
    });

    // Schedule periodic retry for unreachable destinations
    scheduleUnreachableRetry();
  } catch (err) {
    log.warn('Background destination initialization failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Periodically retry unreachable destinations (every 5 min) */
const UNREACHABLE_RETRY_INTERVAL_MS = 5 * 60 * 1000;
let unreachableRetryTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * True for the whole span of one retry tick — from the moment its timer
 * fires to the moment it either re-arms or gives up. `scheduleUnreachableRetry`
 * treats this exactly like a pending timer: a second chain must not start
 * just because the first one is momentarily between "timer fired" and
 * "timer re-armed".
 */
let probeRunning = false;
/**
 * The deadline the currently-pending timer commits to, or `undefined` when
 * no timer is pending. Lets `closeDestination` stamp a destination that
 * closes while a timer is already counting down with the REAL remaining
 * wait, instead of leaving it unstamped until that timer happens to fire.
 */
let nextProbeDeadline: number | undefined;

/**
 * Stamp every unreachable destination with the deadline this timer commits
 * to, then arm it. Stamping and arming happen together, from the same `now`,
 * so a `Retry-After` built from `nextProbeAt` is never later than the wait
 * this timer actually keeps.
 *
 * Clears any timer already pending first: two chains racing to arm would
 * otherwise leave the earlier one orphaned-but-still-firing while
 * `unreachableRetryTimer` only remembers the later one.
 */
function armProbe(): void {
  if (unreachableRetryTimer) clearTimeout(unreachableRetryTimer);
  const at = Date.now() + UNREACHABLE_RETRY_INTERVAL_MS;
  nextProbeDeadline = at;
  for (const [, state] of destinationStates) {
    if (state.status === 'unreachable') state.nextProbeAt = at;
  }
  unreachableRetryTimer = setTimeout(runProbe, UNREACHABLE_RETRY_INTERVAL_MS);
}

/**
 * One retry tick. A `setTimeout` re-armed only after the probe work
 * finishes — not a `setInterval` — so the next deadline is measured from
 * when this tick actually ended, not from when the previous one started.
 * With an interval, a stamp written at the end of a slow probe would already
 * be later than the tick it claims to describe.
 */
async function runProbe(): Promise<void> {
  probeRunning = true;
  unreachableRetryTimer = null;
  // No timer is pending for the length of this run — `closeDestination`
  // must not treat this deadline as real until `armProbe` sets a fresh one.
  nextProbeDeadline = undefined;
  const log = cds.log('agent-manager');

  // A throw anywhere in here (notably `ensureDestinationInit` →
  // `initDestination`'s unguarded `await ensureSharedToolsVectorized()`,
  // which rejects whenever the shared corpus load fails) must not leave
  // `probeRunning` stuck true forever — every later `closeDestination` would
  // see it and arm nothing, for the rest of the process's life. It also must
  // not reject this function's own promise: `setTimeout(runProbe, ...)`
  // below drops it, so an uncaught rejection here becomes an unhandled one.
  try {
    const unreachable = [...destinationStates.entries()].filter(
      ([, s]) => s.status === 'unreachable',
    );
    // Clear the stamp on everything about to be re-probed: a stamp left over
    // from the timer that just fired is already in the past, and reading it
    // mid-run would report `Retry-After: 1` instead of "no number yet".
    for (const [, state] of unreachable) state.nextProbeAt = undefined;

    if (unreachable.length > 0) {
      log.info('Retrying unreachable destinations', {
        destinations: unreachable.map(([name]) => name),
      });

      for (const [name] of unreachable) {
        await ensureDestinationInit(name);
        const state = destinationStates.get(name);
        if (state?.status === 'ready') {
          log.info('Previously unreachable destination is now ready', {
            destination: name,
            toolCount: state.toolCount,
          });
        }
      }
    }
  } catch (err) {
    log.warn('Probe run failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    probeRunning = false;
  }

  // Re-arm (or clear) only after `probeRunning` is back down — a failed run
  // still re-arms when destinations remain unreachable, and a close that
  // raced the failure sees the flag down rather than assuming this call
  // will arm a timer on its behalf.
  const stillUnreachable = [...destinationStates.values()].filter(
    (s) => s.status === 'unreachable',
  );
  if (stillUnreachable.length === 0) {
    // Nothing left to probe — the loop stops until something closes again.
    // Also covers any stray stamp left on a destination that isn't
    // `unreachable` any more.
    for (const [, state] of destinationStates) state.nextProbeAt = undefined;
    return;
  }
  armProbe();
}

function scheduleUnreachableRetry(): void {
  if (unreachableRetryTimer || probeRunning) return;
  armProbe();
}

/**
 * Mark a destination unreachable because MCP could not be reached.
 *
 * Creates the entry when there is none: a destination that fails on its very
 * first call has no state yet, and returning early there would silently keep
 * the door open on the system we just found to be gone.
 *
 * The field is `error` — the one `DestinationState` already has — not a second
 * one beside it.
 */
export function closeDestination(name: string, reason: string): void {
  const existing = destinationStates.get(name);
  if (existing) {
    existing.status = 'unreachable';
    existing.error = reason;
  } else {
    // The same shape the background discovery pass builds for a pending
    // destination (above, where `status: 'pending'` entries are created).
    // `toolsRag` is not optional on `DestinationState` and is read without a
    // guard in several places, so a half-built entry would surface later as
    // a different bug.
    destinationStates.set(name, {
      mcpAdapter: null,
      toolsRag: toolsStore(new InMemoryRag(), new InMemoryRag()),
      toolCount: 0,
      status: 'unreachable',
      error: reason,
    });
  }
  cds
    .log('agent-manager')
    .warn('destination closed', { destination: name, reason });

  // `scheduleUnreachableRetry` below is a no-op while a timer is already
  // pending, so without this a destination closed mid-countdown would report
  // no `Retry-After` for up to the rest of that interval. While a probe run
  // is actually in flight (no timer pending — `runProbe` cleared it), leave
  // this destination unstamped: the run stamps or clears it itself, from the
  // same `now` as every other destination it just finished checking.
  if (unreachableRetryTimer && nextProbeDeadline !== undefined) {
    const state = destinationStates.get(name);
    if (state) state.nextProbeAt = nextProbeDeadline;
  }

  scheduleUnreachableRetry();
}

export function isDestinationClosed(name: string): boolean {
  return destinationStates.get(name)?.status === 'unreachable';
}

/** Every destination this process knows about, closed or not. */
export function knownDestinations(): string[] {
  return [...destinationStates.keys()];
}

/**
 * Seconds until we next LOOK at this destination — not an estimate of when SAP
 * returns, which we cannot know. Coming back sooner is certainly wasted.
 */
export function retryAfterForDestination(
  name: string,
  now = Date.now(),
): number | undefined {
  const at = destinationStates.get(name)?.nextProbeAt;
  if (at === undefined) return undefined;
  return Math.max(1, Math.ceil((at - now) / 1000));
}

/** Test seam: set the scheduled probe without running the real timer. */
export function setNextProbeAtForTest(
  name: string,
  at: number | undefined,
): void {
  const state = destinationStates.get(name);
  if (state) state.nextProbeAt = at;
}

/**
 * Test seam: whether OUR probe timer is currently armed.
 *
 * Not `jest.getTimerCount()`: under fake timers that counts every timer in
 * the whole module graph (CDS, HTTP clients, other libraries this module
 * pulls in transitively), not just this one.
 */
export function isProbeTimerArmedForTest(): boolean {
  return unreachableRetryTimer !== null;
}

/**
 * Test seam: forget every destination and stop the probe timer.
 *
 * The timer matters as much as the state. `closeDestination` arms a five-minute
 * `setTimeout`, so a test that closes a destination and returns leaves Jest
 * holding an open handle — reported as a leak, or waited on after the suite
 * has finished.
 */
export function clearDestinationStatesForTest(): void {
  if (unreachableRetryTimer) clearTimeout(unreachableRetryTimer);
  unreachableRetryTimer = null;
  probeRunning = false;
  nextProbeDeadline = undefined;
  destinationStates.clear();
}

function assertAgentToolAllowed(
  name: string,
  exposition: ExpositionLevel[] | undefined,
) {
  assertToolAllowed(
    name,
    getToolExpositionMap().get(name),
    exposition,
    getToolAnnotations().get(name),
  );
  assertAccessAllowed(name);
}

/**
 * The policy captured at RunScript start, also used for tool discovery: what
 * a direct call of the same caller passes, writes included — the roles, the
 * active profile and a read-only ceiling (checker, read-only profile).
 */
export function agentScriptPolicy(
  exposition: ExpositionLevel[],
  systemType?: ReturnType<typeof connectionSystemType>,
) {
  return {
    allowed: scriptAllowedToolNames(
      exposition,
      (name) => assertAgentToolAllowed(name, exposition),
      systemType,
    ),
    // The allowed set is the whole boundary, including the hub's read-only
    // ceiling. The library's read-only classification is not the hub's.
    readsOnly: false,
  };
}

/**
 * Build embedded MCP client (in-process, no HTTP).
 *
 * Uses HandlerExporter to get tool definitions and handlers directly,
 * then wraps them in MCPClientWrapper with `transport: 'embedded'`.
 * Connection is resolved from BTP Destination and injected as handler context.
 */
export async function buildEmbeddedMcpAdapter(
  destinationName: string,
  findRag?: ExpositionFilteringRag,
): Promise<McpClientAdapter> {
  const log = cds.log('agent-manager');

  // Resolve destination metadata for proxy type/system type only. Do not probe
  // or connect here: on-premise destinations must not use a destination service
  // user at startup. Real ABAP credentials are supplied per request.
  await resolveDestinationSapConfig(destinationName, undefined, {
    metadataOnly: true,
  });

  // Load all handlers once. Tool selection applies the caller's role per request.
  const entries = agentHandlerEntries();

  // Cache tool names for discovery; dispatch creates call-local handlers.
  const definitions = new Map(
    entries.map((entry) => [entry.toolDefinition.name, entry.toolDefinition]),
  );
  const toolNames = new Set(definitions.keys());
  // Dispatched to the binding of the request's hub session (state-tools.ts).
  for (const def of stateToolDocs()) {
    if (!isToolDenied(def.name)) toolNames.add(def.name);
  }

  if (toolNames.has('RunScript') && !isToolDenied(findToolsDefinition.name))
    toolNames.add(findToolsDefinition.name);

  log.info('Building embedded MCP client', {
    destination: destinationName,
    connectionType: 'per-request',
    toolCount: entries.length,
    tools: [...toolNames],
  });

  // Named dispatcher so cloud-local tools can recurse by name (GetDumpSection
  // fetches the formatted dump via RuntimeGetDumpById through this same path).
  async function invokeEmbeddedTool(
    name: string,
    args: ToolArgs,
    signal?: AbortSignal,
  ): Promise<ToolResultLike> {
    // AUTHORIZATION FIRST — before any dispatch, including the cloud-local
    // branch below and the recursive RuntimeGetDumpById call it makes.
    //
    // The exposition filter only decides what is OFFERED to the model; it
    // cannot stop a model that asks for a tool by name because the user put
    // that name in the prompt. toolNames holds every tool and is cached per
    // destination, so without this check any caller could reach any tool.
    assertAgentToolAllowed(
      name,
      connectionALS.getStore()?.exposition ??
        (name === findToolsDefinition.name
          ? callerExposition.getStore()?.exposition
          : undefined),
    );

    if (name === findToolsDefinition.name && toolNames.has(name)) {
      const scope = connectionALS.getStore();
      // Without a connection, offer only tools served on every system type
      // and build their cards from the base definition.
      const systemType = scope && connectionSystemType(scope.connection);
      return callFindTools(
        args,
        async (query) => {
          const exposition =
            scope?.exposition ?? callerExposition.getStore()?.exposition ?? [];
          const policy = agentScriptPolicy(exposition, systemType);
          const candidates = scriptToolCandidates(
            scriptCatalogue(systemType).filter((entry) =>
              servedOn(entry, systemType),
            ),
            policy.allowed,
            (candidate) =>
              !isToolDenied(candidate) &&
              destinationToolCandidateAllowed(
                { name: candidate },
                { ragFilter: { exposition } },
              ),
          );
          const byName = new Map(
            candidates.map((entry) => [entry.toolDefinition.name, entry]),
          );
          // The worker's own tool search also ranks the external and user
          // MCP tools its scripts reach; without it, library tools only.
          const others = await scriptToolSearch(toolNames, signal);
          const rag =
            others?.rag ?? findRag ?? (await ensureSharedToolsVectorized());
          const result = await rag.query(
            new TextOnlyEmbedding(query),
            getAgentConfig().agent.ragQueryK,
            // The worker call's trace and recorders: the search's embedding
            // is accounted to its session and request.
            { ragFilter: { exposition }, signal, ...callerAccounting() },
            others
              ? new Set([...byName.keys(), ...others.tools.keys()])
              : new Set(byName.keys()),
          );
          if (!result.ok) throw result.error;
          return findToolsHits(result.value, byName, others?.tools);
        },
        systemType,
      );
    }

    // Cloud-local tool: branch before the unknown-tool
    // check. Principal-scoped via the ALS dumpScope; the raw login is never in
    // the key/log — only its hash.
    // Only intercept when core does NOT own this name — consistent with the
    // corpus/listTools dedupe where a future core GetDumpSection wins.
    if (name === 'GetDumpSection' && !toolNames.has('GetDumpSection')) {
      const dumpScope = connectionALS.getStore()?.dumpScope;
      log.info('GetDumpSection dispatch', {
        destination: destinationName,
        principalHash: dumpScope?.principalHash,
        hasScope: !!dumpScope,
      });
      return handleGetDumpSectionCall(
        {
          dumpId: typeof args.dump_id === 'string' ? args.dump_id : undefined,
          section: typeof args.section === 'string' ? args.section : undefined,
        },
        {
          dumpScope,
          buffer: getDumpBuffer(),
          fetchFormatted: (id: string) =>
            invokeEmbeddedTool('RuntimeGetDumpById', {
              dump_id: id,
              view: 'formatted',
              response_mode: 'payload',
            }).then(parseFormattedDumpPayload),
        },
      );
    }

    if (!toolNames.has(name)) {
      throw new Error(`Unknown MCP tool: ${name}`);
    }
    if (args != null && Object.hasOwn(args, 'timeout')) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'agent_timeout_unavailable: omit the timeout argument.',
          },
        ],
      };
    }
    // Per-request connection override: if ALS has a connection, use it
    // instead of any shared/service-user destination connection.
    const requestScope = connectionALS.getStore();
    if (!requestScope) {
      throw new Error(
        `SAP credentials are required for destination "${destinationName}".`,
      );
    }
    const effectiveContext = requestScope.context;
    const systemType = connectionSystemType(effectiveContext.connection);
    const definition = definitions.get(name);
    if (
      (definition?.available_in?.length &&
        !definition.available_in.includes(systemType)) ||
      (definition?.variants &&
        !definition.variants[systemType === 'cloud' ? 'cloud' : 'onprem'])
    )
      throw new Error(`Tool "${name}" is not available on ${systemType}`);
    const useReadServer = isReadEnvelopeCall(name, args);

    if (
      (name === 'RuntimeRunClass' || name === 'RuntimeRunProgram') &&
      args?.background === true
    ) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'background_runs_unavailable: the hub has no background store; use foreground execution.',
          },
        ],
      };
    }
    // The exporter applies the request connection's system type and resolver.
    try {
      reportWorkerActivity(`tool ${name}`);
      let toolCall: Promise<ToolResultLike>;
      if (useReadServer) {
        toolCall = requestScope.readServer.call(name, args);
      } else if (isStateTool(name)) {
        const state = requestScope.stateSession;
        toolCall = callStateTool(name, args, {
          session:
            state && longSessionsIfReady()?.get(state.userId, state.sessionId),
          userId: state?.userId ?? '',
          context: effectiveContext,
          // Fixed here, in the calling worker's context: its roles, profile
          // and a checker's read-only ceiling; a script passes what a direct call passes.
          policy: agentScriptPolicy(requestScope.exposition ?? [], systemType),
          exposition: requestScope.exposition,
        });
      } else {
        const entry = new HandlerExporter({
          ...getHandlerExporterConfig(),
          systemType,
        })
          .getHandlerEntries()
          .find((e) => e.toolDefinition.name === name);
        if (!entry) throw new Error(`Unknown MCP tool: ${name}`);
        toolCall = entry.call(effectiveContext, args);
      }

      // Registered before it is awaited. An ADT call is asynchronous in
      // substance: the slot, and the ADT session, must outlive it even when
      // everything waiting on it has stopped.
      const result = await trackCall(toolCall);

      // Most ABAP handlers never throw: `@mcp-abap-adt/lib`'s error answer
      // catches the connector's tagged failure and RETURNS
      // `{ isError: true, content: [...] }` — a successful dispatch as far as
      // the `try` above is concerned, so the `catch` below and its `asOutage`
      // never run. Read the same tag out of the RETURNED result here instead.
      const outage = outageFromToolResult(result, destinationName);
      if (outage) throw outage;

      log.info('MCP tool call', {
        destination: destinationName,
        tool: name,
        argsKeys: Object.keys(args || {}),
        isError: result.isError === true,
        connectionOverride: !!requestScope,
      });
      return result;
    } catch (err) {
      log.error('MCP tool call failed', {
        tool: name,
        argsKeys: Object.keys(args || {}),
      });
      // The connector has already decided what happened and written its verdict
      // into the message; this re-raises it in a form that survives the
      // embedded wrapper's string-only return.
      throw asOutage(err, destinationName) ?? err;
    }
  }

  // Use embedded transport — direct in-process handler calls
  const mcpClient = new MCPClientWrapper({
    transport: 'embedded',
    listToolsHandler: async () => {
      const list = entries
        .filter((e) => !isRagTool(e.toolDefinition.name))
        .map((e) => ({
          name: e.toolDefinition.name,
          annotations: toolDefinitionAnnotations(e.toolDefinition),
          description: agentToolDescription(e.toolDefinition.description),
          inputSchema: toJsonSchema(e.toolDefinition.inputSchema),
        }));
      // Append cloud-local GetDumpSection unless a core tool already claims the
      // name (same dedupe policy as the corpus). Its inputSchema is already a
      // JSON schema, so it is NOT run through toJsonSchema.
      if (
        !isToolDenied('GetDumpSection') &&
        !entries.some((e) => e.toolDefinition.name === 'GetDumpSection')
      ) {
        const def = CLOUD_LOCAL_TOOLS[0];
        list.push({
          name: def.name,
          annotations: def.annotations,
          description: def.description ?? '',
          inputSchema: def.inputSchema as ReturnType<typeof toJsonSchema>,
        });
      }
      // The hub's descriptions; the listed entries carry no stateful tool.
      for (const def of stateToolDocs()) {
        if (
          isToolDenied(def.name) ||
          entries.some((e) => e.toolDefinition.name === def.name)
        )
          continue;
        list.push({
          name: def.name,
          annotations: def.annotations,
          description: def.description ?? '',
          inputSchema: def.inputSchema as ReturnType<typeof toJsonSchema>,
        });
      }
      if (toolNames.has(findToolsDefinition.name))
        list.push({
          ...findToolsDefinition,
          inputSchema: toJsonSchema(
            z.object({
              query: z
                .string()
                .describe(
                  findToolsDefinition.inputSchema.properties.query.description,
                ),
            }),
          ),
        });
      return list;
    },
    // The embedded wrapper projects the result to content and isError for the
    // model. Scripts dispatch through their state binding, retaining both channels.
    callToolHandler: async (name, args, signal) =>
      invokeEmbeddedTool(name, args, signal),
  });

  // connect() populates internal tools list from listToolsHandler
  await mcpClient.connect();

  const adapter = new McpClientAdapter(mcpClient);
  const listTools = adapter.listTools.bind(adapter);
  adapter.listTools = async (options) => {
    const result = await listTools(options);
    const connection = connectionALS.getStore()?.connection;
    const systemType = connection && connectionSystemType(connection);
    return result.ok
      ? {
          ok: true,
          value: result.value.flatMap((tool) => {
            const definition = definitions.get(tool.name);
            if (
              isRagTool(tool.name) ||
              !profileToolAllowed(tool.name) ||
              (isReadOnlyTools() &&
                !isReadOnlyTool(tool.name, getToolAnnotations().get(tool.name)))
            )
              return [];
            if (!definition) return [tool];
            const surface = toolSurfaceForSystem(definition, systemType);
            if (!surface) return [];
            if (surface === definition) return [tool];
            return [
              {
                ...tool,
                description: agentToolDescription(surface.description),
                inputSchema: toJsonSchema(surface.inputSchema),
              },
            ];
          }),
        }
      : result;
  };
  return adapter;
}

/** Create shared LLM instances (called once, reused across all agents) */
function getOrCreateRoleLlm(
  config: AgentConfig,
  model: string,
  component: 'chat' | 'planner-author' | 'tool-retriever',
  role?: PromptCachingRole,
): ReturnType<typeof makeHubLlm> {
  const clients = component === 'planner-author' ? planAuthorLlms : modelLlms;
  const llmConfig = {
    contextCapture: config.llm.contextCapture,
    provider: config.llm.provider,
    model,
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseUrl,
    resourceGroup: config.llm.resourceGroup,
    whenThrottled: config.llm.whenThrottled,
    ...(component !== 'tool-retriever' && { maxTokens: config.llm.maxTokens }),
    component,
    role,
  };
  const temperature = config.llm.temperature;
  const clientKey = hubLlmKey(llmConfig, temperature);
  let llm = clients.get(clientKey);
  if (!llm) {
    llm = makeHubLlm(llmConfig, temperature).then(trackedLlm);
    clients.set(clientKey, llm);
  }
  return llm;
}

function getOrCreateSharedLlms(
  config: AgentConfig,
  component: 'chat' | 'planner-author' = 'chat',
  role: PromptCachingRole = 'coordinator',
): {
  mainLlm: ReturnType<typeof makeHubLlm>;
  classifierLlm: ReturnType<typeof makeHubLlm>;
} {
  const mainLlm = getOrCreateRoleLlm(config, config.llm.model, component, role);
  if (!sharedClassifierLlm) {
    const classifierModel = config.llm.classifierModel;
    sharedClassifierLlm = makeHubLlm(
      {
        contextCapture: config.llm.contextCapture,
        provider: config.llm.provider,
        apiKey: config.llm.apiKey,
        baseURL: config.llm.baseUrl,
        component: 'classifier',
        role: 'classifier',
        model: classifierModel,
        maxTokens: config.llm.maxTokens,
        resourceGroup: config.llm.resourceGroup,
        whenThrottled: config.llm.whenThrottled,
      },
      config.llm.temperature === undefined ? undefined : 0.1,
    ).then(trackedLlm);
  }
  return {
    mainLlm,
    classifierLlm: sharedClassifierLlm,
  };
}

async function configureToolRetriever(
  builder: SmartAgentBuilder,
  config: AgentConfig,
): Promise<void> {
  if (config.toolRetrieval?.strategy === 'llm') {
    const llm = await getOrCreateRoleLlm(
      config,
      config.toolRetrieval.model,
      'tool-retriever',
    );
    builder.withToolRetriever(withToolCompanions(new LlmToolRetriever(llm)));
  }
}

function destinationToolCandidateAllowed(
  { name }: Pick<ToolCandidate, 'name'>,
  options?: CallOptions,
): boolean {
  if (isRagTool(name)) return isRagToolExposed(name);
  if (!profileToolAllowed(name)) return false;
  if (name === submitVerdictTool.name) return verdictToolsEnabled();

  const exposition = getToolExpositionMap().get(name);
  if (!exposition) return docsMcp().owns(name) || ownsUserMcpTool(name);
  const requested = options?.ragFilter?.exposition;
  const allowed = Array.isArray(requested)
    ? requested
    : (connectionALS.getStore()?.exposition ??
      resolveExposition(['MCP_Reader']));
  return (
    !isToolDenied(name) &&
    allowed.includes(exposition) &&
    (!isReadOnlyTools() || isReadOnlyTool(name, getToolAnnotations().get(name)))
  );
}

const SESSION_HISTORY_GUIDANCE =
  "Relevant History is a selection of this session's turns by relevance and recency, shown oldest first with times. When statements in it conflict, the newer one takes priority. For questions about the whole conversation (what was asked first, everything we did, or a summary), read the full history in order using session_history_read, following next until absent.";

/** Profiles other than the executor reselect; calls without a profile keep their set. */
function shouldReselectTools(role?: string): boolean {
  return role !== undefined && role !== 'executor';
}

/**
 * Shared builder configuration for destination-bound SmartAgents — the tool
 * loop, tool RAG, skills pool, MCP tools, and resilience/caching knobs common
 * to BOTH `buildAgentForDestination` (today's single coordinator-less agent)
 * and `buildExecutorWorker` (Task 7's coordinator-less executor worker), so
 * the two build paths cannot drift. Deliberately stops short of `.build()` —
 * callers add any build-specific wiring (e.g. `withRequestLogger`) and build.
 */
export async function configureDestinationAgentBuilder(
  mcpAdapter: IMcpClient,
  toolsRag: ExpositionFilteringRag,
  config: AgentConfig,
  opts?: {
    skipSkills?: boolean;
    skipRetrieval?: boolean;
    systemPrompt?: string;
    role?: string;
    limitRole?: 'coordinator' | 'executor' | 'checker';
    signal?: AbortSignal;
  },
): Promise<SmartAgentBuilder> {
  const { mainLlm: mainLlmPromise, classifierLlm: classifierLlmPromise } =
    getOrCreateSharedLlms(config, 'chat', opts?.limitRole ?? 'executor');
  const mainLlm = await mainLlmPromise;
  const classifierLlm = await classifierLlmPromise;

  // Keep the builder's startup chat probe specific to orchestration.
  const skipModelValidation = config.llm.provider !== 'sap-ai-sdk';

  const roleResolver = resolverFor(getCollectionRegistry());
  const skillsPool = buildSkillsPool({ resolver: () => roleResolver });
  await logSkillsPool(skillsPool);
  const role = opts?.role ?? 'executor';
  // Runtime workers declare their profile role. Shared warm-up builds reuse the base client.
  const sessionTools = userMcpRoles.some((allowed) => allowed === opts?.role)
    ? userMcpClient(role)
    : undefined;
  const system = await appendBaseSkills(
    [
      opts?.systemPrompt,
      SAP_READ_GUIDANCE,
      SESSION_HISTORY_GUIDANCE,
      sessionTools && userMcpDataPrompt,
    ]
      .filter(Boolean)
      .join('\n'),
    skillsPool,
  );
  const externalClients = await docsMcp().clients(role, opts, roleResolver);
  const workerClient =
    mcpAdapter instanceof RecordingMcpClient
      ? mcpAdapter.includeClients(externalClients, sessionTools)
      : undefined;
  const builder = new SmartAgentBuilder({
    skipModelValidation,
    agent: {
      timeZone: config.timeZone,
      ...runLimitOptions(opts?.limitRole ?? 'executor', config.agent),
      mode: config.agent.mode,
      historyRecencyWindow: clientHistoryWindow(
        config.agent.clientHistory,
        config.agent.historyRecencyWindow,
      ),
      refreshToolsPerIteration: false,
      // The executor uses FindTools instead of reselection; calls without a profile keep their set.
      toolReselectPerIteration: shouldReselectTools(opts?.role),
      ragQueryK: config.agent.ragQueryK,
      // Disable classifier — all input treated as action. Ensures tool search always runs.
      classificationEnabled: false,
      ragTranslateEnabled: false,
    },
    prompts: {
      system,
      classifier: [
        'You are a Semantic Intent Analyzer. Decompose the user message into logical tasks.',
        'For each task, identify:',
        '  - "type": action (tasks, knowledge questions, SAP operations) or chat (greetings, math, jokes).',
        '  - "text": the actual task description.',
        '  - "context": "sap-abap" if SAP terms present, otherwise "general".',
        '  - "dependency": "independent" or "sequential".',
        '',
        'Rules:',
        '- Multi-step requests: split into separate "action" subprompts with "sequential" dependency.',
        '- Independent tasks: separate subprompts with "independent" dependency.',
        '- Knowledge/factual questions MUST be "action" — NOT "chat".',
        '- Requests to read, list, show, check, analyze, or get any data = "action".',
        '- Only greetings ("hi", "hello"), pure math, and jokes without data requests = "chat".',
        '',
        'Return ONLY a JSON array.',
      ].join('\n'),
    },
  })
    .withRagAccess(getHubRagAccess().access)
    .withToolLoopContextStrategyFactory(createReadDedupContextStrategy)
    .withToolTrust(builtInToolTrust(roleResolver))
    .withMainLlm(mainLlm)
    .withClassifierLlm(classifierLlm)
    .withToolCandidateFilter(destinationToolCandidateAllowed)
    .withMcpClients([
      workerClient ??
        withToolResultCap(
          compositeMcpClient(
            [...externalClients, new DialogueRagMcpClient(mcpAdapter)],
            sessionTools,
          ),
          config.agent.toolResultMaxChars,
        ),
    ]);

  // External candidates join the role after SAP exposition filtering.
  // Their runtime indexes never write into the prebuilt corpus.
  if (!opts?.skipRetrieval) {
    const roleToolsRag = sessionTools
      ? withExternalToolsRag(toolsRag, role, config)
      : docsMcp().withToolsRag(toolsRag, role);
    // FindTools ranks a script's external and user MCP tools with it.
    workerClient?.rankScriptToolsWith(roleToolsRag);
    builder.setToolsRag(withDialogueRagTools(roleToolsRag));
    await configureToolRetriever(builder, config);
  }

  // Every destination agent recalls complete turns from its bound session,
  // independently of tool and skill retrieval.
  const historyRag =
    config.agent.clientHistory === 'on'
      ? consumerHistoryRag
      : getSharedHistoryRag();
  if (historyRag) builder.setHistoryRag(historyRag);

  // Mandatory skill pool. The builder vectorizes each skill into toolsRag as
  // `skill:<name>` = "Skill: <name>\n<description>" and the hardcoded flow
  // injects the matched skill's body into the system message. Wired here (agent
  // level), so chat and execute_step behave identically.
  //
  // Skipped when `opts.skipSkills` is set — the DAG controller build (see
  // `buildAgentForDestination`) has its tool-loop stage gated off whenever a
  // coordinator is active (`default-pipeline.js`: `{id:'tool-loop',
  // when:'!coordinatorActive'}`), so the controller never consults skills.
  // Vectorizing them there is a wasted real embedding call (18 skills) on
  // every destination init and regresses cold-start; the executor worker
  // (which DOES run the tool-loop) keeps skills enabled.
  if (!opts?.skipSkills) {
    builder.withSkillManager(skillsPool.informationalSkills());
    if (!opts?.skipRetrieval)
      builder.addRagCollection({
        name: 'skills',
        rag: skillDescriptionsRag(toolsRag),
        meta: { scope: 'global', displayName: 'Skill descriptions' },
        idempotent: true,
      });
  }

  // Share embedder across all RAG queries
  const e = getProviders().embedding;
  if (e && !opts?.skipRetrieval) builder.withEmbedder(agentQueryEmbedder(e));

  builder
    .withClassification(false) // Disable classifier — treat all input as action.
    // Classifier caused tool selection to be skipped for "chat" queries.
    // Without classifier, RAG query + tool selection always runs.
    .withLlmCallStrategy(new FallbackLlmCallStrategy())
    .withToolSelectionStrategy(dialogueResultToolSelection)
    .withToolReselection(shouldReselectTools(opts?.role))
    // No tool-result cache. The one this used to install was keyed by tool name
    // and arguments alone and shared by every caller of the destination, so a
    // hit handed one user another's result past assertToolAllowed and their own
    // SAP connection — and replayed write tools. Caching belongs to the MCP
    // server, which knows what may be cached and for whom.
    .withMetrics(metrics)
    .withClientAdapter(new ClineClientAdapter())
    // Consumer-owned seam: tells the tool loop an MCP failure means the
    // destination is unavailable (fail loud) rather than a tool-level error to
    // feed back to the LLM, using the same verdict the connector already
    // wrote. Installed HERE, not only on the DAG-coordinator's own builder in
    // `buildAgentForDestination`: that builder's tool-loop stage is gated off
    // while a coordinator is active, so it never calls tools and never
    // consults this classifier. The executor worker's builder — built from
    // this same shared helper — is the one whose tool loop actually runs
    // tools and needs it.
    .withMcpFailureClassifier(outageClassifier);

  // Default hardcoded flow — matches PoC for minimal token overhead.
  // Tools store wrapped with ExpositionFilteringRag to strip ragFilter
  // (tools have no namespace, but opts carry ragFilter for user isolation).

  return builder;
}

/** The library's controller prompt plus the hub's language rule: step goals,
 *  questions and notes reach the user (WebUI step trail), so they follow the
 *  request's language. */
export const HUB_ADAPTIVE_CONTROLLER_SYSTEM =
  ADAPTIVE_CONTROLLER_SYSTEM +
  '\nWrite every step goal, question, note and check goal in the language of the request. The workers answer in that language.' +
  '\nStart by verifying before delivery when a write or sourced statement matters. The coordinator profile can adjust this policy.' +
  '\nAssign a check step only to "self" or the checker profile, and never use the worker of any target step.' +
  '\nFor a verdict profile, set context.note to a string containing only the JSON array of cited claims. For SAP or RAG citations, include kind "read" or "write" and evidence {callId} from [actions]. When evidence depends on a future tool call, schedule a revise step first. Use a revise step to decide what to do with checker findings.';

export async function buildPlannerAgent(
  config: AgentConfig,
  systemPrompt: string,
  authorClient?: IMcpClient,
  _options?: CallOptions,
  recorder?: RecordingMcpClient,
): Promise<SmartAgent> {
  const llm = await getOrCreateSharedLlms(
    {
      ...config,
      llm: {
        ...config.llm,
        model: allowedDialogueRoleModel(
          authorClient ? 'planner' : 'coordinator',
          config.llm,
        ),
      },
    },
    authorClient ? 'planner-author' : 'chat',
    authorClient ? 'planner' : 'coordinator',
  ).mainLlm;
  const roleResolver = resolverFor(getCollectionRegistry());
  const skillsPool = buildSkillsPool({ resolver: () => roleResolver });
  const system = await appendBaseSkills(
    authorClient
      ? systemPrompt
      : `${systemPrompt}\n${SESSION_HISTORY_GUIDANCE}`,
    skillsPool,
  );
  const plannerClient =
    authorClient ??
    // The coordinator has no profile tool policy; its fixed controls also read hub resources.
    new DialogueRagMcpClient(
      compositeMcpClient([resourceReadClient(), coordinatorToolsClient()]),
      undefined,
      true,
    );
  // Hard planners retain their local control and knowledge tools.
  const plannerTools: IRag = {
    query: async (_query, _k, options) => {
      const listed = await plannerClient.listTools(options);
      if (!listed.ok) return listed;
      return {
        ok: true,
        value: listed.value
          .filter((tool) => !isUserMcpName(tool.name))
          .map((tool) => ({
            text: `Tool: ${tool.name}`,
            metadata: { id: `tool:${tool.name}`, name: tool.name },
            score: 1,
          })),
      };
    },
    getById: async () => ({ ok: true, value: null }),
    healthCheck: async () => ({ ok: true, value: undefined }),
  };
  const plannerRecorder = new RecordingMcpClient(
    compositeMcpClient([plannerClient]),
    undefined,
    config.agent.toolResultMaxChars,
    recorder !== undefined,
    recorder,
  );
  const builder = new SmartAgentBuilder({
    // Authors are built per call; validation would send an unattributed completion.
    skipModelValidation:
      Boolean(authorClient) || config.llm.provider !== 'sap-ai-sdk',
    agent: {
      timeZone: config.timeZone,
      ...runLimitOptions('coordinator', config.agent),
      classificationEnabled: false,
      historyRecencyWindow: clientHistoryWindow(
        config.agent.clientHistory,
        config.agent.historyRecencyWindow,
      ),
      ragQueryK: config.agent.ragQueryK,
      ragTranslateEnabled: false,
    },
    prompts: {
      system,
    },
  })
    .withRagAccess(getHubRagAccess().access)
    .withToolTrust(builtInToolTrust(roleResolver))
    .withMainLlm(authorClient ? llm : withWriteActionsLlm(llm))
    .withMcpClients([plannerRecorder])
    .setHistoryRag(
      config.agent.clientHistory === 'on'
        ? consumerHistoryRag
        : getSharedHistoryRag(),
    )
    .setToolsRag(plannerTools)
    .withClassification(false)
    .withMode('hard');
  await configureToolRetriever(builder, config);
  if (authorClient)
    builder.withToolLoopContextStrategyFactory(createReadDedupContextStrategy);
  const handle = unwrapBuilderResult(await builder.build());
  return handle.agent;
}
export function releasePlannerAgent(_agent: SmartAgent): void {}

export function createAgentProfileSource(
  userId: string,
  selectedCollectionId?: () => string | Promise<string>,
): AgentProfileSource {
  const profiles = getAgentConfig().profiles ?? {
    collectionId: 'agents',
    plannerRecord: 'coordinator',
  };
  const sessionId = getRequestSessionId();
  return new AgentProfileSource(getCollectionRegistry(), {
    acceptsPolicyName: acceptsExternalPolicyName,
    prepareCatalogue: async () => {
      docsMcp().refresh();
    },
    catalogue: () => [
      ...destinationProfileToolCatalogue(),
      ...userMcpCatalogue(),
    ],
    userId,
    globalCollectionId: profiles.collectionId,
    selectedCollectionId:
      selectedCollectionId ??
      (() => {
        return (
          (sessionId
            ? longSessionsIfReady()?.get(userId, sessionId)?.agentsCollectionId
            : undefined) ?? profiles.collectionId
        );
      }),
    plannerRecord: profiles.plannerRecord,
    timeoutMs: profiles.timeoutMs,
  });
}

/** Preparation is bounded only by caller cancellation. */
async function prepareCompatibilityWorker<T>(
  _config: AgentConfig,
  options: CallOptions | undefined,
  prepare: (options: CallOptions) => Promise<T>,
): Promise<T> {
  options?.signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  options?.signal?.addEventListener('abort', abort, { once: true });
  let rejectAbort: (() => void) | undefined;
  try {
    const stopped = new Promise<never>((_resolve, reject) => {
      rejectAbort = () =>
        reject(new Error('Agent profile preparation cancelled'));
      controller.signal.addEventListener('abort', rejectAbort, { once: true });
    });
    const value = await Promise.race([
      prepare({ ...options, signal: controller.signal }),
      stopped,
    ]);
    controller.signal.throwIfAborted();
    return value;
  } finally {
    options?.signal?.removeEventListener('abort', abort);
    if (rejectAbort)
      controller.signal.removeEventListener('abort', rejectAbort);
  }
}

/** Keep registered identities even when deployment restrictions remove their grant. */
export function destinationProfileToolCatalogue(external = docsMcp()) {
  return [
    { name: submitVerdictTool.name, effect: 'read' as const },
    ...[...getToolExpositionMap().keys()]
      .filter((name: string) => !isRagTool(name))
      .map((name) => ({
        name,
        effect: isReadOnlyTool(name, getToolAnnotations().get(name))
          ? ('read' as const)
          : ('write' as const),
      })),
    ...external.catalogue(),
    ...ragToolNames.map((name) => ({
      name,
      effect: ragToolEffect(name),
    })),
  ];
}

function profileCatalogue(role?: string, external = docsMcp()) {
  return [
    ...destinationProfileToolCatalogue(external),
    ...(role ? userMcpCatalogue(role) : []),
  ];
}

function profileGrants(role?: string, external = docsMcp()) {
  return new Set(
    profileCatalogue(role, external)
      .filter((tool) => {
        if (isToolDenied(tool.name)) return false;
        if (role === 'planner-author')
          return (
            Boolean(getRequestUserId()) &&
            (isResourceReader(tool.name) ||
              (isRagTool(tool.name) && tool.effect === 'read'))
          );
        if (tool.name === submitVerdictTool.name || ownsUserMcpTool(tool.name))
          return true;
        if (external.owns(tool.name))
          return role ? external.toolNames(role).includes(tool.name) : true;
        if (isRagTool(tool.name)) return Boolean(getRequestUserId());
        const caller = callerExposition.getStore();
        const allowed = caller
          ? caller.exposition
          : connectionALS.getStore()?.exposition;
        return (
          allowed?.some(
            (level) => level === getToolExpositionMap().get(tool.name),
          ) &&
          (!allowed.every((level) => level !== 'high') ||
            tool.effect === 'read')
        );
      })
      .map((tool) => tool.name),
  );
}

configureToolCatalogue(async (identity) => {
  if (!identity.sessionId || !providers) return [];
  const mode = getAgentConfig().toolCatalogue ?? 'split';
  if (mode === 'off') return [];
  const resolve = async () => {
    // Discover executor metadata, never call an external tool from the reader.
    await docsMcp().clients('executor');
    const resolved = await createAgentProfileSource(identity.userId).get(
      'executor',
    );
    if (!resolved.ok) return [];
    return executorCatalogueResources(resolved.value, mode);
  };
  if (
    identity.userId === getRequestUserId() &&
    identity.sessionId === getRequestSessionId()
  )
    return resolve();
  // A library key can be read by a script after its HTTP request has ended.
  // Never borrow another request's roles or browser MCP bridge.
  return runWithSessionId(
    identity.sessionId,
    () =>
      runWithCallerExposition(
        identity.exposition,
        resolve,
        identity.systemType,
      ),
    undefined,
    identity.userId,
    {
      admin: identity.admin,
      channel: identity.channel ?? 'mcp-agent',
      userMcpSession:
        identity.channel !== 'mcp-agent'
          ? longSessionsIfReady()?.get(
              identity.userId,
              identity.sessionId ?? '',
            )
          : undefined,
    },
  );
});

/** Render the live role catalogue without borrowing the reader's profile ceiling. */
export function executorCatalogueResources(
  profile: WorkerProfile,
  mode: ToolCatalogueMode,
  external = docsMcp(),
) {
  if (mode === 'off' || profile.result === 'verdict') return [];
  const permissions = runWithDialogueRagTools(() =>
    effectiveProfileTools({
      acceptsPolicyName: acceptsExternalPolicyName,
      catalogue: profileCatalogue('executor', external),
      grants: profileGrants('executor', external),
      result: profile.result,
      policy: profile.tools,
    }),
  );
  const connection = connectionALS.getStore()?.connection;
  const systemType =
    callerExposition.getStore()?.systemType ??
    (connection && connectionSystemType(connection));
  const library = systemType ? listToolDefsFromExporter(systemType) : [];
  const definitions = [
    ...library,
    ...(library.some((tool) => tool.name === 'RunScript') &&
    !isToolDenied('RunScript')
      ? [findToolsDefinition]
      : []),
    ...ragToolNames
      .filter((name) => dialogueRagToolAllowed(name, 'worker'))
      .map((name) => ({
        name,
        description: ragDescription(name, 'worker'),
        inputSchema: z.toJSONSchema(ragSchema(name, 'worker'), { io: 'input' }),
      })),
  ].flatMap((tool) => {
    const className = toolClasses[tool.name];
    return className
      ? [
          {
            name: tool.name,
            description: tool.description,
            required: requiredArguments(tool.inputSchema),
            className,
          },
        ]
      : [];
  });
  const externalTools = external.toolDefinitions('executor').map((tool) => ({
    name: tool.name,
    description: tool.description,
    required: requiredArguments(tool.inputSchema),
    className: `external/${encodeURIComponent(tool.destination)}`,
  }));
  const user = userMcpCatalogue('executor').map((tool) => ({
    name: tool.name,
    description: tool.definition.description,
    required: requiredArguments(tool.definition.inputSchema),
    className: `user-mcp/${encodeURIComponent(tool.server.name)}`,
  }));
  return catalogueResources(
    [...definitions, ...externalTools, ...user].filter((tool) =>
      permissions.allows(tool.name),
    ),
    mode,
  );
}

function destinationProfileRunner(
  mcpAdapter: IMcpClient,
  toolsRag: ExpositionFilteringRag,
  config: AgentConfig,
  injectHistory = false,
): AgentProfileRunner {
  return new AgentProfileRunner({
    acceptsPolicyName: acceptsExternalPolicyName,
    trustResolver: getTrustResolver,
    prepareTools: async (role, options) => {
      await docsMcp().clients(role, options);
    },
    planAuthorPolicy: async (mode, options) => {
      const result = await createAgentProfileSource(
        getRequestUserId() ?? 'anonymous',
      ).planAuthorPolicy(mode, options);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    catalogue: profileCatalogue,
    grants: profileGrants,
    buildWorker: async (profile, systemPrompt, options) => {
      options?.signal?.throwIfAborted();
      if (profile.result === 'verdict') {
        const { mainLlm } = getOrCreateSharedLlms(
          {
            ...config,
            llm: {
              ...config.llm,
              model: profile.model ?? getAgentConfig().llm.model,
            },
          },
          'chat',
          'checker',
        );
        return createCheckerWorker(
          profile.name,
          profile.description,
          systemPrompt,
          await mainLlm,
          (caller, target, recordId) =>
            readCheckerSource(
              getCollectionRegistry(),
              caller,
              target,
              recordId,
            ),
          (caller, entry, target) =>
            'scope' in target
              ? checkerRagResultProvenance(
                  getCollectionRegistry(),
                  caller,
                  target,
                )
              : getSystemToolTrust()(entry.call.name),
        );
      }
      const builder = await configureDestinationAgentBuilder(
        mcpAdapter,
        toolsRag,
        {
          ...config,
          llm: {
            ...config.llm,
            model: profile.model ?? getAgentConfig().llm.model,
          },
        },
        {
          systemPrompt,
          role: profile.name,
          limitRole: roleOfProfile(profile),
          signal: options?.signal,
        },
      );
      options?.signal?.throwIfAborted();
      const handle = unwrapBuilderResult(await builder.build());
      options?.signal?.throwIfAborted();
      return new SmartAgentSubAgent(
        profile.name,
        injectHistory ? withConversationHistory(handle.agent) : handle.agent,
        { description: profile.description },
      );
    },
    buildPlanAuthor: async (input, options) => {
      const { systemPrompt } = input;
      options?.signal?.throwIfAborted();
      const client = new DialogueRagMcpClient(resourceReadClient(), () => {
        const registry = getCollectionRegistry();
        return new Proxy(registry, {
          get(target, property) {
            if (property === 'getCollection')
              return async (id: string) => {
                const meta = await target.getCollection(id);
                return meta?.collectionKind === 'agents' ? null : meta;
              };
            if (property === 'listCollections')
              return async (
                ...args: Parameters<typeof registry.listCollections>
              ) =>
                (await target.listCollections(...args)).filter(
                  (meta) => meta.collectionKind !== 'agents',
                );
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });
      const allowed = (name: string) =>
        isResourceReader(name) ||
        (isRagTool(name) && ragToolEffect(name) === 'read');
      const filtered: IMcpClient = {
        listTools: async (callOptions) => {
          const result = await client.listTools(callOptions);
          return result.ok
            ? {
                ok: true,
                value: result.value.filter(
                  (tool) => allowed(tool.name) && profileToolAllowed(tool.name),
                ),
              }
            : result;
        },
        callTool: async (name, args, callOptions) => {
          if (!profileToolAllowed(name))
            throw new Error('Plan author profile forbids tool');
          if (!allowed(name)) throw new Error('Plan author tool forbidden');
          return client.callTool(name, args, callOptions);
        },
      };
      const agent = await buildPlannerAgent(
        {
          ...config,
          llm: {
            ...config.llm,
            model: getAgentConfig().llm.model,
            plannerModel:
              currentRoleModel('planner') ?? config.llm.plannerModel,
          },
        },
        systemPrompt,
        filtered,
        options,
        mcpAdapter instanceof RecordingMcpClient ? mcpAdapter : undefined,
      );
      releasePlannerAgent(agent);
      return agent;
    },
    buildPlanner: async (systemPrompt, options) => {
      const model = currentRoleModel('coordinator') ?? coordinatorModel();
      const planner = await buildPlannerAgent(
        model
          ? { ...config, llm: { ...config.llm, coordinatorModel: model } }
          : config,
        systemPrompt,
        undefined,
        options,
        mcpAdapter instanceof RecordingMcpClient ? mcpAdapter : undefined,
      );
      const release = (): void => {
        releasePlannerAgent(planner);
        options?.signal?.removeEventListener('abort', release);
      };
      options?.signal?.addEventListener('abort', release, { once: true });
      if (options?.signal?.aborted) {
        release();
        options.signal.throwIfAborted();
      }
      return new Proxy(planner, {
        get(target, property, receiver) {
          if (property === 'process')
            return (...args: Parameters<SmartAgent['process']>) =>
              target.process(...args).finally(release);
          return Reflect.get(target, property, receiver);
        },
      });
    },
  });
}

/**
 * Build a SmartAgent for a specific destination.
 * Shares LLM, embedder, facts/feedback/state RAG, metrics across all agents.
 */
export async function buildAgentForDestination(
  mcpAdapter: IMcpClient,
  toolsRag: ExpositionFilteringRag,
  config: AgentConfig,
): Promise<DestinationAgentHandle> {
  // Both the worker and coordinator use this trace-scoped tool journal.
  const recMcp = new RecordingMcpClient(
    new DialogueRagMcpClient(mcpAdapter),
    (name) => getToolExpositionMap().get(name),
    config.agent.toolResultMaxChars,
  );
  let executor: SmartAgent | undefined;
  let rawExecutor: SmartAgent | undefined;
  const executorWorker = await buildExecutorWorker(
    recMcp,
    toolsRag,
    config,
    (agent, rawAgent) => {
      executor = agent;
      rawExecutor = rawAgent;
    },
    { injectHistory: config.agent.chatCoordinator === 'fixed' },
  );

  // Reuse the destination main LLM for coordinator turns.
  const { mainLlm: mainLlmPromise } = getOrCreateSharedLlms({
    ...config,
    llm: { ...config.llm, model: getAgentConfig().llm.model },
  });
  const coordinatorBaseLlm = await mainLlmPromise;

  // Controller retrieves session history, while skipping tool/skill retrieval.
  // Its tool-loop is gated off
  // whenever the coordinator is active, so the controller never
  // consults the skills pool (see `configureDestinationAgentBuilder`).
  // Only the executor worker above needs the real skill vectorization. The
  // controller itself never calls tools under the coordinator, so the bare
  // mcpAdapter (not recMcp) is fine here.
  const builder = await configureDestinationAgentBuilder(
    mcpAdapter,
    toolsRag,
    config,
    { skipSkills: true, skipRetrieval: true, limitRole: 'coordinator' },
  );

  if (!rawExecutor) throw new Error('Executor agent was not built');
  const profileRunner = destinationProfileRunner(recMcp, toolsRag, config);
  const profileSource = (options?: CallOptions) =>
    createAgentProfileSource(
      options?.caller?.userId ?? getRequestUserId() ?? 'anonymous',
    );
  const profileWorker = (name: string, description = ''): ISubAgent => ({
    name,
    description,
    capabilities: { contextPolicy: 'optional' },
    run: async (input) => {
      const worker = await prepareCompatibilityWorker(
        config,
        input,
        async (options) => {
          const resolved = await profileSource(options).resolveWorker(
            name,
            options,
          );
          if (!resolved.ok) throw new Error(resolved.error.message);
          const prepared = await profileRunner.createWorker(
            resolved.value,
            options,
          );
          if (!prepared.ok) throw new Error(prepared.error.message);
          return prepared.value;
        },
      );
      input.signal?.throwIfAborted();
      return worker.run(input);
    },
  });
  const workers = new Map<string, ISubAgent>([
    ['executor', executorWorker],
    ['checker', profileWorker('checker')],
  ]);
  if (config.agent.chatCoordinator !== 'fixed') {
    // Resolve at call time: the destination and controller are shared across requests.
    const coordinatorLlm = async (): Promise<ILlm> => {
      const model = requestModel.getStore();
      return model
        ? getOrCreateSharedLlms({
            ...config,
            llm: { ...config.llm, model },
          }).mainLlm
        : coordinatorBaseLlm;
    };
    const requestLlm: ILlm = {
      get model() {
        return requestModel.getStore() ?? coordinatorBaseLlm.model;
      },
      chat: async (messages, tools, options) =>
        (await coordinatorLlm()).chat(
          coordinatorContextMessages(messages),
          tools,
          options,
        ),
      streamChat: async function* (messages, tools, options) {
        yield* (await coordinatorLlm()).streamChat(
          coordinatorContextMessages(messages),
          tools,
          options,
        );
      },
    };
    const budget = config.agent.planBudget;
    const coordinator: IStageHandler = {
      async execute(context, stageConfig, span) {
        const options = context.options;
        const source = profileSource(options);
        const [profiles, prompts] = await Promise.all([
          source.list(options),
          source.getPrompts(options),
        ]);
        const byName = new Map(workers);
        const verdictWorkers = new Set(['checker']);
        if (profiles.ok) {
          for (const { name, description, result } of profiles.value) {
            if (name !== 'executor')
              byName.set(name, profileWorker(name, description));
            if (result === 'verdict') verdictWorkers.add(name);
            else verdictWorkers.delete(name);
          }
        }
        const traceId = options?.trace?.traceId;
        const journal = () => recMcp.getToolJournal(traceId);
        const briefs = new Map<string, { claims: string; fromWork: boolean }>();
        const selfWorkerAlias = '$self';
        let deferAnswer = false;
        const prepareSteps = (steps: AdaptiveStep[]): AdaptiveStep[] => {
          const prepared = steps.map((step): AdaptiveStep => {
            if (
              (step.kind !== 'work' && step.kind !== 'check') ||
              !verdictWorkers.has(step.worker) ||
              (step.kind === 'check' && step.worker === 'self')
            )
              return step;
            briefs.set(step.id, {
              claims: step.context?.note ?? '',
              fromWork: step.kind === 'work',
            });
            // The interpreter only branches on check results. Keep the
            // sequential path for determinate verdicts from a work step.
            return step.kind === 'check'
              ? { ...step, onPartial: 'end' }
              : {
                  ...step,
                  kind: 'check',
                  worker:
                    step.worker === 'self' ? selfWorkerAlias : step.worker,
                  targets: [],
                  onPass: 'next',
                  onFail: 'next',
                  onPartial: 'end',
                };
          });
          deferAnswer ||=
            briefs.size > 0 || steps.some((step) => step.kind === 'revise');
          return prepared;
        };
        let currentStep: string | undefined;
        const dispatchWorkers = new Map(
          [...byName].map(([name, worker]) => [
            name,
            {
              ...worker,
              async run(input: Parameters<ISubAgent['run']>[0]) {
                // An answer sourced from this step can still be blocked by
                // verification. Let the interpreter emit it after the branch.
                const emit = input.onPartial;
                if (deferAnswer && emit)
                  input = {
                    ...input,
                    onPartial: (chunk) => {
                      if (chunk.kind === 'content' && chunk.ephemeral)
                        emit(chunk);
                    },
                  };
                const runWorker = () =>
                  withPipelineStep(currentStep, () => worker.run(input));
                if (!verdictWorkers.has(name)) return runWorker();
                const brief = briefs.get(currentStep ?? '');
                let result: Awaited<ReturnType<typeof worker.run>>;
                try {
                  result = await withCheckerBrief(
                    {
                      claims: brief?.claims ?? '',
                      journal: new Map(
                        journal().map((entry) => [entry.call.id, entry]),
                      ),
                    },
                    runWorker,
                  );
                } catch (error) {
                  // Only a returned fail verdict should take the sequential branch.
                  if (!brief?.fromWork || terminalRunError(error)) throw error;
                  throw new OrchestratorError(
                    'Checker could not retrieve a verdict.',
                    'VERDICT_RETRIEVAL_FAILED',
                  );
                }
                return {
                  ...result,
                  output: adaptiveCheckerOutput(result),
                };
              },
            },
          ]),
        );
        const selfWorker = dispatchWorkers.get('self');
        if (selfWorker && verdictWorkers.has('self')) {
          // The interpreter reserves "self" in check steps for the controller.
          dispatchWorkers.set(selfWorkerAlias, {
            ...selfWorker,
            name: selfWorkerAlias,
          });
          verdictWorkers.add(selfWorkerAlias);
        }
        const prompt = prompts.ok ? prompts.value.coordinator : undefined;
        const base = new LlmAdaptiveController(
          withWriteActionsLlm(requestLlm),
          {
            systemPrompt: prompt
              ? HUB_ADAPTIVE_CONTROLLER_SYSTEM +
                '\nApply the following coordinator profile with the adaptive plan interface above.\n' +
                prompt
              : HUB_ADAPTIVE_CONTROLLER_SYSTEM,
          },
        );
        const controller: IAdaptiveController = {
          name: base.name,
          get model() {
            return base.model;
          },
          async plan(input) {
            const result = await base.plan({
              ...input,
              workers: input.workers.filter(
                ({ name }) => name !== selfWorkerAlias,
              ),
              previousRun: undefined,
            });
            return {
              ...result,
              plan: {
                ...result.plan,
                steps: prepareSteps(result.plan.steps),
              },
            };
          },
          async revise(input) {
            const result = await base.revise(input);
            const cursor = input.plan.steps.findIndex(
              ({ id }) => id === currentStep,
            );
            const takenIds = new Set(
              input.plan.steps.slice(0, cursor + 1).map(({ id }) => id),
            );
            const validated = validateSteps(result.steps, {
              workers: [...byName.keys()],
              takenIds,
              knownIds: takenIds,
            });
            if (!validated.ok)
              throw Object.assign(new Error(validated.error), {
                usage: result.usage,
                model: result.model,
                usageCalls: result.usageCalls,
              });
            return { ...result, steps: prepareSteps(validated.value) };
          },
          check: (input) => base.check(input),
          report: (input) => base.report(input),
        };
        const stage: IStageHandler = new AdaptiveCoordinatorHandler({
          controller,
          workers: dispatchWorkers,
          runRecords: adaptiveRunRecordStore(getRunRecordStore()),
          budget,
          logWorkerUsage: verdictWorkers,
          fallbackWorker: 'executor',
        });
        // The library sends the step id in status events, before invoking the worker.
        const scopedContext = new Proxy(context, {
          get(target, key, receiver) {
            if (key !== 'yield') return Reflect.get(target, key, receiver);
            const emit: typeof target.yield = (chunk) => {
              if (chunk.ok && chunk.value.status?.state === 'started')
                currentStep = chunk.value.status.stepId;
              target.yield(chunk);
            };
            return emit;
          },
        });
        const ok = await withWriteActions(journal, () =>
          stage.execute(scopedContext, stageConfig, span),
        );
        if (!ok && context.error && currentStep)
          logAdaptiveStepStop(context.error.code, currentStep, traceId);
        return ok;
      },
    };
    builder.withStepperCoordinator(withCoordinatorContext(coordinator));
  } else {
    builder.withDagCoordinator({
      planner: new FixedExecutorPlanner(),
      interpreter: new DagPlanInterpreter(),
      // Key MUST be 'executor' — FixedExecutorPlanner hardcodes `agent:
      // 'executor'` on the single DAG node; a mismatched key makes the
      // interpreter throw PLAN_INVALID.
      workers: new Map([['executor', executorWorker]]),
      finalizer: new NoticeFinalizer(),
      // errorStrategy omitted -> AbortErrorStrategy default;
      // reviewer omitted -> no plan-gate (NoopReviewStrategy default).
    });
  }

  // NOTE: this builder's OWN tool-loop stage is gated off while the DAG
  // coordinator is active (see `configureDestinationAgentBuilder` below), so
  // it never consults an `mcpFailureClassifier` itself. The classifier that
  // actually matters — the one the executor worker's tool loop calls — is
  // wired inside `configureDestinationAgentBuilder`, which both this build and
  // `buildExecutorWorker` share.
  const handle = unwrapBuilderResult(await builder.build());

  // Expose recMcp on the handle so channel handlers can call
  // `recMcp.dropRequest(traceId)` in their `finally` block — nobody else
  // drops it, so the per-trace bucket would otherwise leak.
  if (!rawExecutor || !executor)
    throw new Error('Executor agent was not built');
  const destinationHandle = Object.assign(handle, {
    recMcp,
    executor,
    workers,
    profileRunner,
    trustResolver: getTrustResolver(),
    toolTrust: getSystemToolTrust(),
    toolTrustFor: (resolver: TrustResolver) => builtInToolTrust(resolver),
  });

  return destinationHandle;
}

/**
 * The executor and request journal exposed by a destination for `execute_step`.
 */
export type ExecutorAgentHandle = SmartAgentHandle &
  (
    | { executor?: undefined }
    | { executor: SmartAgent; recMcp: RecordingMcpClient }
  );

/**
 * Build the coordinator-less executor worker — the SAME tool-loop SmartAgent
 * configuration as `buildAgentForDestination` (via the shared
 * `configureDestinationAgentBuilder` helper), MINUS any coordinator. The
 * caller passes a `RecordingMcpClient` AS `mcpAdapter` so every tool call the
 * worker makes is captured in the request journal. Token
 * telemetry uses the builder's default logger. Wrapped as an `ISubAgent` by
 * reusing the library's own `SmartAgentSubAgent` — no bespoke wrapper.
 */
export async function buildExecutorWorker(
  mcpAdapter: IMcpClient,
  toolsRag: ExpositionFilteringRag,
  config: AgentConfig,
  exposeExecutor?: (agent: SmartAgent, rawAgent: SmartAgent) => void,
  options: { injectHistory: boolean } = { injectHistory: true },
): Promise<ISubAgent> {
  const runner = destinationProfileRunner(
    mcpAdapter,
    toolsRag,
    config,
    options.injectHistory,
  );
  const resolve = async (options: CallOptions) => {
    options.signal?.throwIfAborted();
    const source = createAgentProfileSource(getRequestUserId() ?? 'anonymous');
    const resolved = await source.resolveWorker('executor', options);
    if (!resolved.ok) throw new Error('Executor profile unavailable');
    return resolved.value;
  };
  const builder = await configureDestinationAgentBuilder(
    mcpAdapter,
    toolsRag,
    config,
  );
  const handle = unwrapBuilderResult(await builder.build());
  const prepareDirect = (options?: CallOptions) =>
    prepareCompatibilityWorker(config, options, async (callOptions) => {
      const resolved = await resolve(callOptions);
      const selectedModel = resolveAgentModel(
        {
          requested: currentExecutorModel() ?? requestModel.getStore(),
          profile: resolved.profile.model,
        },
        parseModelAllowlist(),
        getAgentConfig().llm.model,
      );
      if (!selectedModel.ok && currentExecutorModel() !== undefined)
        throw new Error(selectedModel.error);
      resolved.profile = {
        ...resolved.profile,
        model: selectedModel.ok
          ? selectedModel.value
          : getAgentConfig().llm.model,
      };
      callOptions?.signal?.throwIfAborted();
      const freshBuilder = await runner.bind(resolved.profile)(() =>
        configureDestinationAgentBuilder(
          mcpAdapter,
          toolsRag,
          {
            ...config,
            llm: {
              ...config.llm,
              model: resolved.profile.model ?? getAgentConfig().llm.model,
            },
          },
          {
            role: resolved.profile.name,
            signal: callOptions.signal,
            systemPrompt: [
              resolved.workerBase ?? '',
              resolved.profile.systemPrompt,
            ].join('\n'),
          },
        ),
      );
      callOptions.signal?.throwIfAborted();
      const fresh = unwrapBuilderResult(await freshBuilder.build());
      callOptions?.signal?.throwIfAborted();
      return {
        agent: withConversationHistory(fresh.agent),
        scope: runner.bind(resolved.profile),
      };
    });
  const executor = new Proxy(handle.agent, {
    get(target, property, receiver) {
      if (property === 'process')
        return async (...args: Parameters<SmartAgent['process']>) => {
          if (args[1]?.externalResults?.size)
            throw new Error('TOOL_FORBIDDEN: external result replay');
          const prepared = await prepareDirect(args[1]);
          const result = await prepared.scope(() =>
            prepared.agent.process(args[0], {
              ...args[1],
              ...(args[1]?.caller ? callOptionsFor(args[1].caller) : {}),
              // Registered session tools run through the guarded MCP client.
              externalTools: [],
              externalResults: undefined,
            }),
          );
          if (result.ok && result.value.toolCalls?.length)
            throw new Error('TOOL_FORBIDDEN: external execution');
          return result;
        };
      if (property === 'streamProcess')
        return async function* (
          ...args: Parameters<SmartAgent['streamProcess']>
        ) {
          if (args[1]?.externalResults?.size)
            throw new Error('TOOL_FORBIDDEN: external result replay');
          const prepared = await prepareDirect(args[1]);
          const iterator = prepared.agent
            .streamProcess(args[0], {
              ...args[1],
              ...(args[1]?.caller ? callOptionsFor(args[1].caller) : {}),
              externalTools: [],
              externalResults: undefined,
            })
            [Symbol.asyncIterator]();
          try {
            while (true) {
              const next = await prepared.scope(() => iterator.next());
              if (next.done) return;
              if (next.value.ok && next.value.value.toolCalls?.length)
                throw new Error('TOOL_FORBIDDEN: external execution');
              yield next.value;
            }
          } finally {
            await prepared.scope(() => iterator.return?.());
          }
        };
      return Reflect.get(target, property, receiver);
    },
  });
  exposeExecutor?.(executor, handle.agent);
  return {
    name: 'executor',
    description: '',
    capabilities: { contextPolicy: 'optional' },
    run: async (input) => {
      const worker = await prepareCompatibilityWorker(
        config,
        input,
        async (options) => {
          const resolved = await resolve(options);
          options.signal?.throwIfAborted();
          const worker = await runner.createWorker(
            { ...resolved, model: requestModel.getStore() },
            options,
          );
          if (!worker.ok) throw new Error(worker.error.message);
          return worker.value;
        },
      );
      input.signal?.throwIfAborted();
      return worker.run(input);
    },
  };
}

/**
 * Give the executor the conversation it is a turn of.
 *
 * `SmartAgentSubAgent` calls `agent.process(prompt)` with the STRING the DAG
 * coordinator composed (`Task: …`). The agent treats a string as a lone message
 * with no history and an array as a conversation, so every request arrived
 * looking like a first one: ask it to create a domain, then say "make a data
 * element from that domain", and it answers that it needs the domain name.
 *
 * The turns are read at call time from the request scope, so a worker that runs
 * outside a request (startup warm-up) simply sees none and behaves as before.
 * Only the string form is rewritten — an array already carries its own history
 * and must not be second-guessed.
 */
export function withConversationHistory(agent: SmartAgent): SmartAgent {
  return new Proxy(agent, {
    get(target, prop, receiver) {
      if (prop !== 'process') return Reflect.get(target, prop, receiver);
      return (textOrMessages: string | Message[], opts?: unknown) => {
        const prior = getRequestHistory();
        const input =
          typeof textOrMessages === 'string' && prior.length > 0
            ? [...prior, { role: 'user' as const, content: textOrMessages }]
            : textOrMessages;
        return (
          target.process as (
            i: string | Message[],
            o?: unknown,
          ) => ReturnType<SmartAgent['process']>
        )(input, opts);
      };
    },
  });
}

/**
 * Build a SmartAgent with read-only RAG tools — LLM-only mode.
 *
 * @param why - `waiting`: the subaccount has no SAP destination yet;
 * `unreachable`: one exists but cannot be reached (the escape-hatch fallback).
 * The two need different remedies, so the prompt tells them apart.
 */
export async function buildLlmOnlyAgent(
  config: AgentConfig,
  why: 'waiting' | 'unreachable',
): Promise<SmartAgentHandle> {
  const log = cds.log('agent-manager');
  const { mainLlm: mainLlmPromise, classifierLlm: classifierLlmPromise } =
    getOrCreateSharedLlms(config);
  const mainLlm = await mainLlmPromise;
  const classifierLlm = await classifierLlmPromise;

  const builder = new SmartAgentBuilder({
    skipModelValidation: config.llm.provider !== 'sap-ai-sdk',
    agent: {
      timeZone: config.timeZone,
      ...runLimitOptions('coordinator', config.agent),
      // Pass mode skips tool selection; LLM-only sessions always support reads.
      mode: 'smart',
      historyRecencyWindow: clientHistoryWindow(
        config.agent.clientHistory,
        config.agent.historyRecencyWindow,
      ),
      refreshToolsPerIteration: false,
      toolReselectPerIteration: false,
      ragQueryK: config.agent.ragQueryK,
      classificationEnabled: false,
      ragTranslateEnabled: false,
    },
    prompts: {
      system: await appendBaseSkills(
        [
          why === 'waiting'
            ? 'You are a helpful AI assistant. SAP tools are unavailable — no SAP system destination is configured.'
            : 'You are a helpful AI assistant. SAP tools are unavailable — the SAP system destination is unreachable.',
          "Answer questions using your knowledge and search or read the user's collections with the RAG read tools when needed. You cannot store, change or delete records or collections, run SAP operations, checks or delegation. Never report an action as done or started.",
          why === 'waiting'
            ? 'Say plainly that the hub is waiting for SAP destinations, and that full functionality (ABAP tools) needs at least one SAP destination added to the BTP subaccount — it is picked up automatically once it exists.'
            : 'Say plainly that the SAP destination exists but cannot be reached right now, and that its connectivity (the destination, the Cloud Connector) needs checking — do not suggest adding a destination.',
          SESSION_HISTORY_GUIDANCE,
          "Respond in the user's language. Code and object names always in English.",
        ].join('\n'),
        // Base skill tags follow the deployment's configured trust defaults.
        buildSkillsPool({ resolver: () => getTrustResolver() }),
      ),
    },
  })
    .withRagAccess(getHubRagAccess().access)
    .withMcpClients([
      withToolResultCap(
        new DialogueRagMcpClient(resourceReadClient(), undefined, false, true),
        config.agent.toolResultMaxChars,
      ),
    ])
    .withToolSelectionStrategy(llmOnlyReadToolSelection)
    .withToolTrust(getSystemToolTrust())
    .withMainLlm(mainLlm)
    .withClassifierLlm(classifierLlm)
    .withClassification(false)
    .withLlmCallStrategy(new FallbackLlmCallStrategy())
    .withMetrics(metrics)
    .setHistoryRag(
      config.agent.clientHistory === 'on'
        ? consumerHistoryRag
        : getSharedHistoryRag(),
    )
    .withClientAdapter(new ClineClientAdapter());

  await configureToolRetriever(builder, config);
  const e = getProviders().embedding;
  if (e) builder.withEmbedder(agentQueryEmbedder(e));

  const handle = unwrapBuilderResult(await builder.build());
  // `config.llm.classifierModel` defaults to the main model name, so only the
  // variable itself says that a classifier was chosen. Otherwise the decision
  // uses this request agent's immutable generation model.
  const inner = handle.agent;
  handle.agent = guardLlmOnlyAgent(inner, {
    decide: process.env.LLM_AGENT_CLASSIFIER_MODEL?.trim()
      ? classifierLlm
      : await getOrCreateSharedLlms(config, 'chat', 'classifier').mainLlm,
    why,
  });
  log.info('LLM-only agent built (read-only RAG tools)');
  return handle;
}

/**
 * Get SmartAgent handle for a destination.
 *
 * Each destination has its own SmartAgent with isolated MCP connection.
 * Shared resources: LLM, embedder, facts/feedback/state RAG, metrics.
 */
/**
 * Legacy configuration parser (no longer bounds destination preparation). Env `LLM_AGENT_DESTINATION_INIT_WAIT_MS`; malformed/≤0 → 90 s.
 */
export function getDestinationInitWaitMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const v = Number(env.LLM_AGENT_DESTINATION_INIT_WAIT_MS);
  return Number.isFinite(v) && v > 0 ? v : 90_000;
}

const requestModel = new AsyncLocalStorage<string>();

/** Bind a model to one request without mutating the shared destination agent. */
export function withRequestModel(agent: SmartAgent, model: string): SmartAgent {
  return new Proxy(agent, {
    get(target, property, receiver) {
      if (property === 'process')
        return (...args: Parameters<SmartAgent['process']>) =>
          requestModel.run(model, () =>
            target.process(args[0], { ...args[1], model }),
          );
      if (property === 'streamProcess')
        return async function* (
          ...args: Parameters<SmartAgent['streamProcess']>
        ) {
          const iterator = requestModel.run(model, () =>
            target
              .streamProcess(args[0], { ...args[1], model })
              [Symbol.asyncIterator](),
          );
          try {
            while (true) {
              const next = await requestModel.run(model, () => iterator.next());
              if (next.done) return;
              yield next.value;
            }
          } finally {
            await requestModel.run(model, () => iterator.return?.());
          }
        };
      return Reflect.get(target, property, receiver);
    },
  });
}

async function defaultLlmOnlyHandle(
  config: AgentConfig,
  why: 'waiting' | 'unreachable',
): Promise<SmartAgentHandle> {
  const handle = await withExecutionLimits({}, () =>
    buildLlmOnlyAgent(config, why),
  );
  return scopedLlmOnlyHandle(handle, config, why);
}

/** Resolve scoped limits at invocation time; cached fallback agents retain defaults. */
function scopedLlmOnlyHandle(
  handle: SmartAgentHandle,
  config: AgentConfig,
  why: 'waiting' | 'unreachable',
): SmartAgentHandle {
  const scoped = () =>
    currentLimit('coordinator', 'maxIterations') !== undefined ||
    currentLimit('coordinator', 'maxToolCalls') !== undefined;
  return {
    ...handle,
    agent: new Proxy(handle.agent, {
      get(target, property, receiver) {
        if (property === 'process')
          return async (...args: Parameters<SmartAgent['process']>) => {
            const agent = scoped()
              ? (await buildLlmOnlyAgent(config, why)).agent
              : target;
            return agent.process(...args);
          };
        if (property === 'streamProcess')
          return async function* (
            ...args: Parameters<SmartAgent['streamProcess']>
          ) {
            const agent = scoped()
              ? (await buildLlmOnlyAgent(config, why)).agent
              : target;
            yield* agent.streamProcess(...args);
          };
        return Reflect.get(target, property, receiver);
      },
    }),
  };
}

export async function getSmartAgent(
  requestedModel?: string,
  requestedDestination?: string,
  scopedExecutor = false,
): Promise<HubAgentHandle> {
  await assertToolSearchHealthy();
  const log = cds.log('agent-manager');
  const config = getAgentConfig();

  const resolved = resolveRequestModel(requestedModel, parseModelAllowlist());
  if (resolved.ignored)
    log.warn('Ignoring request model outside allowlist', {
      model: resolved.ignored,
    });
  if (resolved.model) {
    const base = await getSmartAgent(undefined, requestedDestination);
    const selected = {
      ...config,
      llm: {
        ...config.llm,
        model: resolved.model,
        coordinatorModel: resolved.model,
      },
    };
    // Destination agents and their workers are shared across request models.
    if (base.profileRunner)
      return { ...base, agent: withRequestModel(base.agent, resolved.model) };
    return {
      ...base,
      ...scopedLlmOnlyHandle(
        await buildLlmOnlyAgent(selected, 'waiting'),
        selected,
        'waiting',
      ),
    };
  }

  // --- Destination lookup (no hot-swap — each dest has its own agent) ---
  const destName = requestedDestination || config.mcp.destination;
  const isExplicit = !!requestedDestination;
  const allowFallback = config.agent.allowLlmOnlyFallback;

  // Session limits are build-time inputs. Never cache this scoped handle.
  const forCall = async (shared: HubAgentHandle): Promise<HubAgentHandle> => {
    if (!scopedExecutor) return shared;
    const state = destinationStates.get(destName);
    if (!state?.mcpAdapter || !state.toolsRag)
      throw new Error('Destination resources unavailable for scoped executor');
    return buildAgentForDestination(state.mcpAdapter, state.toolsRag, config);
  };

  // Ready → serve immediately.
  let handle = agentHandles.get(destName);
  if (handle) {
    return forCall(handle);
  }

  // Nothing configured at all → LLM-only (there is genuinely nothing to wait
  // for). This is not the "explicit destination not ready" case.
  if (!destName) {
    if (!llmOnlyHandle) {
      llmOnlyHandle = await defaultLlmOnlyHandle(config, 'waiting');
    }
    return llmOnlyHandle;
  }

  const isTerminal = (s?: string) => s === 'error' || s === 'unreachable';

  // Not ready and not terminal (absent / unknown / pending / vectorizing):
  // WAIT for this destination's vectorization instead of erroring. All callers
  // share one init via ensureDestinationInit; no hub deadline cuts preparation.
  if (!isTerminal(destinationStates.get(destName)?.status)) {
    await ensureDestinationInit(destName).catch((err) => {
      const overflow = safeContextExceeded(err);
      if (overflow) throw overflow;
    });
    handle = agentHandles.get(destName);
    if (handle) {
      return forCall(handle);
    }
  }

  // Still not ready after the wait: timed out (still vectorizing) or terminal
  // (error/unreachable). Fail fast for an explicit destination — silently
  // degrading to LLM-only would fabricate an answer from training data instead
  // of hitting the caller's SAP system (issue #83). Non-explicit requests get
  // LLM-only ONLY with the escape hatch (LLM_AGENT_ALLOW_LLM_ONLY_FALLBACK);
  // otherwise they also throw a retryable 503 (the init keeps running, so a
  // retry shortly after usually succeeds).
  const destState = destinationStates.get(destName);
  const initError = destState?.error;
  if (initError instanceof Error) throw initError;
  const status = destState?.status ?? 'unknown';

  if (isExplicit || !allowFallback) {
    // A failed tool-corpus load is why the destination cannot become ready
    // (a missing corpus will not fix itself by retrying), so name it instead
    // of "initializing".
    const detail = sharedToolsLoadError
      ? sharedToolsLoadError.message
      : isTerminal(status)
        ? initError || status
        : `still initializing after ${Math.round(getDestinationInitWaitMs() / 1000)}s — retry shortly`;
    const destError = new Error(
      `Destination "${destName}" is ${status}: ${detail}`,
    ) as Error & {
      statusCode?: number;
      code?: string;
      destinationStatus?: string;
      destination?: string;
    };
    destError.statusCode = 503;
    destError.code = 'destination_unreachable';
    destError.destinationStatus = status;
    destError.destination = destName;
    log.warn('Destination not ready after wait — refusing LLM-only fallback', {
      destination: destName,
      status,
      explicit: isExplicit,
    });
    throw destError;
  }

  // Non-explicit + escape hatch → legacy permissive LLM-only.
  log.warn('Destination not ready after wait — using LLM-only fallback', {
    destination: destName,
    status,
  });
  if (!llmOnlyFallbackHandle) {
    llmOnlyFallbackHandle = await defaultLlmOnlyHandle(config, 'unreachable');
  }
  return llmOnlyFallbackHandle;
}

/**
 * Bootstrap the agent layer. Readiness does NOT depend on any destination:
 * the app is ready as soon as the process is up (shared LLMs init lazily on
 * first agent build). ALL destinations warm in the background and/or on demand
 * — there is no privileged, blocking "primary". A request to a not-yet-ready
 * destination waits (bounded) in getSmartAgent instead of erroring.
 * Called once from server.ts on startup.
 */
export async function initSmartAgents(): Promise<void> {
  const log = cds.log('agent-manager');
  await logSkillsPool(buildSkillsPool());
  initDestinationMapping();
  const config = getAgentConfig();
  const destName = config.mcp.destination;

  // LLM-only mode: no MCP destination configured at all.
  if (!destName) {
    log.info('No MCP destination configured — starting in LLM-only mode', {
      model: getCurrentModel(),
      mode: config.agent.mode,
    });
    llmOnlyHandle = await defaultLlmOnlyHandle(config, 'waiting');
    initializationDone = true;
    watchForDestinations();
    return;
  }

  // Ready immediately — no blocking destination init. (Removing the primary
  // fixes: broken primary degrading startup, and non-primary destinations
  // erroring for minutes after every deploy.)
  initializationDone = true;
  log.info('SmartAgents ready — destinations warm in background/on-demand', {
    model: getCurrentModel(),
    embeddingModel: config.rag.embedder?.model ?? null,
    mode: config.agent.mode,
    warmFirst: destName,
  });

  discoveringDestinations = false;
  startDestinationWarmup();
}

/**
 * Background: build the shared tool corpus ONCE (fire-and-forget — readiness
 * does not wait on it; getSmartAgent/initDestination await it on the request
 * path via the bounded wait). Then warm ALL SAP destinations (the configured
 * one first as a non-privileged hint). Non-blocking — never gates readiness.
 */
function startDestinationWarmup(): void {
  const log = cds.log('agent-manager');
  ensureSharedToolsVectorized().catch((err) => {
    // A missing corpus is a deployment defect, not a transient: say so loudly.
    // The process keeps running, but no destination ever becomes ready: every
    // SAP request answers 503 naming this error. Build the corpus and restart.
    if (err instanceof ToolCorpusMissingError) {
      log.error('Shared tool corpus missing', { error: err.message });
      return;
    }
    log.warn('Shared tool corpus load error', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  initBackgroundDestinations().catch((err) => {
    log.warn('Background destination warmup error', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * LLM-only mode waits for SAP destinations: poll the BTP Destination service
 * and, once the subaccount has one, switch to the working mode — load the tool
 * corpus and warm the destinations exactly as a normal start does. The UI sees
 * them in /v1/models and opens the login gate. Interval:
 * LLM_AGENT_DESTINATION_WATCH_MS (default 60 s).
 */
let discoveringDestinations = true;
export function getDestinationDiscoveryState():
  | 'discovering'
  | 'none'
  | 'available' {
  if (getDestinationStates().length) return 'available';
  return discoveringDestinations ? 'discovering' : 'none';
}
function watchForDestinations(): void {
  const log = cds.log('agent-manager');
  const intervalMs =
    Number(process.env.LLM_AGENT_DESTINATION_WATCH_MS) > 0
      ? Number(process.env.LLM_AGENT_DESTINATION_WATCH_MS)
      : 60_000;
  log.info('Waiting for SAP destinations', { intervalMs });
  watchDestinations(
    async () => {
      try {
        clearDestinationsCache();
        const found = await getAvailableDestinations();
        if (!found.length) return false;
        log.info('SAP destinations appeared; switching to working mode', {
          destinations: found.map((d) => d.name),
        });
        startDestinationWarmup();
        return true;
      } catch (err) {
        log.info('Destination watch failed', {
          errorType: err instanceof Error ? err.name : typeof err,
        });
        return false;
      }
    },
    () => {
      discoveringDestinations = false;
    },
    intervalMs,
  );
}

/**
 * Gracefully close all SmartAgents (call on shutdown)
 */
export async function closeSmartAgent(): Promise<void> {
  const log = cds.log('agent-manager');
  for (const [dest, handle] of agentHandles) {
    log.info('Closing SmartAgent', { destination: dest });
    await handle.close().catch((err) => {
      log.warn('Failed to close SmartAgent', {
        destination: dest,
        error: String(err),
      });
    });
  }
  agentHandles.clear();
}
