import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import cds from '@sap/cds';
import { JSON_SCHEMA, load } from 'js-yaml';
import type { RagDocument } from '../rag-collections';
import {
  type AgentProfileRecord,
  profileFrontmatter,
  validateAgentProfileRecord,
} from './agent-profile-records';
import { awaitModelCatalog } from './model-catalog';

type ProfileSynchronizationResult = { ok: true } | { ok: false; error: Error };

export function createAgentProfileWaiter(
  synchronization: Promise<void>,
): (signal: AbortSignal) => Promise<void> {
  const waiters = new Set<(result: ProfileSynchronizationResult) => void>();
  let settled: ProfileSynchronizationResult | undefined;
  const settle = (result: ProfileSynchronizationResult) => {
    settled = result;
    for (const waiter of waiters) waiter(result);
    waiters.clear();
  };
  // Subscribe at startup, outside request context. Requests only join the set.
  void synchronization.then(
    () => settle({ ok: true }),
    (error: Error) => settle({ ok: false, error }),
  );
  return async (signal) => {
    signal.throwIfAborted();
    const result =
      settled ??
      (await new Promise<ProfileSynchronizationResult>((resolve, reject) => {
        const complete = (result: ProfileSynchronizationResult) => {
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        };
        const onAbort = () => {
          waiters.delete(complete);
          reject(signal.reason);
        };
        waiters.add(complete);
        signal.addEventListener('abort', onAbort, { once: true });
      }));
    signal.throwIfAborted();
    if (!result.ok) throw result.error;
  };
}

export interface AgentProfileSeedStore {
  /** Must resolve the exact global identity and await backend restoration. */
  ensureGlobal(): Promise<void>;
  read(): Promise<RagDocument[]>;
  /** One complete record per backend upsert. */
  upsert(record: AgentProfileRecord): Promise<RagDocument>;
}
export interface AgentProfileSeedFile {
  readonly filename: string;
  readonly content: string;
}
export function parseAgentProfileSeeds(
  files: readonly AgentProfileSeedFile[],
): AgentProfileRecord[] {
  const names = new Set<string>();
  return files.map(({ filename, content }) => {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
    if (!match) throw new Error(`Invalid seed ${filename}: frontmatter`);
    let fields: ReturnType<typeof profileFrontmatter.safeParse>;
    try {
      fields = profileFrontmatter.safeParse(
        load(match[1], { schema: JSON_SCHEMA }),
      );
    } catch {
      throw new Error(`Invalid seed ${filename}: YAML`);
    }
    if (!fields.success)
      throw new Error(
        `Invalid seed ${filename}: ${fields.error.issues[0]?.path.join('.') || 'metadata'}`,
      );
    const metadata = fields.data;
    if (basename(filename, '.md') !== metadata.name)
      throw new Error(`Invalid seed ${filename}: name`);
    if (names.has(metadata.name))
      throw new Error(`Invalid seed ${filename}: duplicate name`);
    names.add(metadata.name);
    return {
      id: metadata.name,
      text: content.slice(match[0].length),
      metadata: { ...metadata, canonicalKey: metadata.name },
    };
  });
}
export async function loadAgentProfileSeeds(
  directory = join(__dirname, '../agent-profiles'),
): Promise<AgentProfileRecord[]> {
  const filenames = (await readdir(directory))
    .filter((name) => name.endsWith('.md'))
    .sort();
  const files = await Promise.all(
    filenames.map(async (filename) => ({
      filename,
      content: await readFile(join(directory, filename), 'utf8'),
    })),
  );
  return parseAgentProfileSeeds(files);
}

let shippedSeeds: AgentProfileRecord[] | undefined;

function needsSeedPolicy({ metadata }: RagDocument): boolean {
  return metadata.kind === 'planner-author' && metadata.tools === undefined;
}

/** Fill the legacy planner-author policy from the matching release seed. */
export async function normalizeStoredAgentProfiles(
  documents: RagDocument[],
  seeds?: readonly AgentProfileRecord[],
): Promise<RagDocument[]> {
  if (!documents.some(needsSeedPolicy)) return documents;
  let release = seeds ?? shippedSeeds;
  if (!release) {
    const defaults = await loadAgentProfileSeeds();
    shippedSeeds ??= defaults;
    release = shippedSeeds;
  }
  return documents.map((document) => {
    if (!needsSeedPolicy(document)) return document;
    const seed = release.find(({ id }) => id === document.id);
    return seed?.metadata.kind === 'planner-author'
      ? {
          ...document,
          metadata: { ...document.metadata, tools: seed.metadata.tools },
        }
      : document;
  });
}

type MetadataValue =
  | string
  | number
  | boolean
  | undefined
  | MetadataValue[]
  | { [key: string]: MetadataValue };

function canonicalMetadata(value: MetadataValue): MetadataValue {
  if (Array.isArray(value)) return value.map(canonicalMetadata);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, field]) => [key, canonicalMetadata(field)]),
  );
}

export async function seedAgentProfiles(
  store: AgentProfileSeedStore,
  seeds: readonly AgentProfileRecord[],
  plannerRecord: string,
): Promise<void> {
  const pendingCatalog = awaitModelCatalog();
  if (pendingCatalog) await pendingCatalog;
  // Validate all seeds before mutation; release seeds replace changed built-ins.
  const names = new Set<string>();
  const validatedSeeds = seeds.map((seed) =>
    validateAgentProfileRecord({ ...seed, createdAt: '' }),
  );
  for (const seed of validatedSeeds) {
    if (names.has(seed.id)) throw new Error('Duplicate agent seed name');
    names.add(seed.id);
  }
  await store.ensureGlobal();
  const existing = await store.read();
  const normalized = await normalizeStoredAgentProfiles(
    existing,
    validatedSeeds,
  );
  const legacyIds = new Set(
    normalized
      .filter((document, index) => document !== existing[index])
      .map(({ id }) => id),
  );
  const validate = (documents: RagDocument[]) => {
    const records = new Map<string, AgentProfileRecord>();
    for (const document of documents) {
      const record = validateAgentProfileRecord(document);
      if (records.has(record.id))
        throw new Error('Duplicate agent record identity');
      records.set(record.id, record);
    }
    return records;
  };
  const records = validate(normalized);
  for (const required of [
    'analyst',
    'executor',
    'checker',
    '_worker-base',
    plannerRecord,
    'planner-create',
    'planner-revise',
  ])
    if (
      !names.has(required) &&
      !existing.some((record) => record.id === required)
    )
      throw new Error(`Missing required agent seed: ${required}`);
  const log = cds.log('agent-profiles');
  let updated = 0;
  for (const seed of validatedSeeds) {
    const record = records.get(seed.id);
    if (
      !record ||
      legacyIds.has(seed.id) ||
      record.text !== seed.text ||
      JSON.stringify(canonicalMetadata(record.metadata)) !==
        JSON.stringify(canonicalMetadata(seed.metadata))
    ) {
      validateAgentProfileRecord(await store.upsert(seed));
      updated++;
      log.info('Built-in agent profile updated', { id: seed.id });
    }
  }
  const stored = await store.read();
  validate(stored);
  for (const required of [
    'analyst',
    'executor',
    'checker',
    '_worker-base',
    plannerRecord,
    'planner-create',
    'planner-revise',
  ])
    if (!stored.some((record) => record.id === required))
      throw new Error(`Missing required agent record: ${required}`);
  log.info('Built-in agent profiles synchronized', {
    updated,
    unchanged: validatedSeeds.length - updated,
  });
}
