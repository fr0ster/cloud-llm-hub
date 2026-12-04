import * as fs from 'node:fs';
import * as path from 'node:path';
import { load } from 'js-yaml';

const REASONING_EFFORT_PARAMS = [
  'LLM_AGENT_REASONING_EFFORT',
  'LLM_AGENT_COORDINATOR_REASONING_EFFORT',
  'LLM_AGENT_PLANNER_REASONING_EFFORT',
  'LLM_AGENT_EXECUTOR_REASONING_EFFORT',
  'LLM_AGENT_CHECKER_REASONING_EFFORT',
  'LLM_AGENT_CLASSIFIER_REASONING_EFFORT',
];

// Secrets go through .env → cf set-env (tools/deploy.sh), never through mta.yaml.
const CARRIED = [
  'LLM_AGENT_CLIENT_HISTORY',
  'LLM_AGENT_HISTORY_RECENCY_WEIGHT',
  'LLM_AGENT_HISTORY_RRF_K',
  'LLM_AGENT_PROMPT_CACHING',
  'LLM_AGENT_COORDINATOR_PROMPT_CACHING',
  'LLM_AGENT_PLANNER_PROMPT_CACHING',
  'LLM_AGENT_EXECUTOR_PROMPT_CACHING',
  'LLM_AGENT_CHECKER_PROMPT_CACHING',
  'LLM_AGENT_CLASSIFIER_PROMPT_CACHING',
  ...REASONING_EFFORT_PARAMS,
  'LLM_AGENT_LOG_LEVEL',
  'LLM_AGENT_LOG_LEVELS',
  'LLM_AGENT_EMBEDDER',
  'LLM_AGENT_EMBEDDING_MODEL',
  'LLM_AGENT_EMBEDDER_URL',
  'LLM_AGENT_TOOLS_RAG_BACKEND',
  'LLM_AGENT_SESSION_RAG_BACKEND',
  'LLM_AGENT_RAG_BACKEND',
  'LLM_AGENT_RAG_TYPE',
  'LLM_AGENT_QDRANT_URL',
  'LLM_AGENT_QDRANT_PREFIX',
  'LLM_AGENT_HANA_SERVICE',
  'LLM_AGENT_PG_URL',
  'LLM_AGENT_PG_SCHEMA',
  'LLM_AGENT_DESTINATION_SOURCE',
  'LLM_AGENT_SESSION_TTL_MS',
  'LLM_AGENT_SESSION_STORE',
  'LLM_AGENT_PLAIN_API',
  'LLM_AGENT_PLAIN_MCP',
];

it('every listed non-secret setting reaches cloud-llm-hub-srv', () => {
  const mta = load(
    fs.readFileSync(path.resolve(__dirname, '../../mta.yaml'), 'utf8'),
  ) as {
    parameters: Record<string, unknown>;
    modules: { name: string; properties?: Record<string, unknown> }[];
  };
  const srv = mta.modules.find((m) => m.name === 'cloud-llm-hub-srv');
  for (const name of CARRIED) {
    expect([name, name in mta.parameters]).toEqual([name, true]);
    expect([name, srv?.properties?.[name]]).toEqual([name, `\${${name}}`]);
  }
});

const NEW = [
  'LLM_AGENT_COORDINATOR_PROMPT_CACHING',
  'LLM_AGENT_PLANNER_PROMPT_CACHING',
  'LLM_AGENT_EXECUTOR_PROMPT_CACHING',
  'LLM_AGENT_CHECKER_PROMPT_CACHING',
  'LLM_AGENT_CLASSIFIER_PROMPT_CACHING',
  ...REASONING_EFFORT_PARAMS,
  'LLM_AGENT_EMBEDDER',
  'LLM_AGENT_EMBEDDER_URL',
  'LLM_AGENT_TOOLS_RAG_BACKEND',
  'LLM_AGENT_SESSION_RAG_BACKEND',
  'LLM_AGENT_RAG_BACKEND',
  'LLM_AGENT_QDRANT_URL',
  'LLM_AGENT_QDRANT_PREFIX',
  'LLM_AGENT_HANA_SERVICE',
  'LLM_AGENT_PG_URL',
  'LLM_AGENT_PG_SCHEMA',
  'LLM_AGENT_DESTINATION_SOURCE',
];

it('every deployment template documents the new parameters', () => {
  const dir = path.resolve(__dirname, '../../docs/deployment/templates');
  for (const f of fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.mtaext.template'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const name of [
      ...NEW,
      'LLM_AGENT_CLIENT_HISTORY',
      'LLM_AGENT_LOG_LEVEL',
      'LLM_AGENT_LOG_LEVELS',
    ]) {
      expect([
        f,
        name,
        new RegExp(`^\\s*#?\\s*${name}:`, 'm').test(text),
      ]).toEqual([f, name, true]);
    }
  }
});

// A parameter with no value cannot be resolved by the deploy service unless the
// deployment's .mtaext sets it ("Unable to resolve ...#LLM_AGENT_DESTINATION_SOURCE").
// Existing deployments set none of the new ones, so each needs a default; the
// empty string reads as "not set" in agent-config.ts, i.e. today's behaviour.
it('every new parameter has a default, so a deployment without it still resolves', () => {
  const mta = load(
    fs.readFileSync(path.resolve(__dirname, '../../mta.yaml'), 'utf8'),
  ) as { parameters: Record<string, unknown> };
  for (const name of NEW) {
    expect([name, mta.parameters[name]]).toEqual([name, '']);
  }
  expect(mta.parameters.LLM_AGENT_PROMPT_CACHING).toBe('on');
  expect(mta.parameters.LLM_AGENT_CLIENT_HISTORY).toBe('off');
  expect(mta.parameters.LLM_AGENT_HISTORY_RECENCY_WEIGHT).toBe('1');
  expect(mta.parameters.LLM_AGENT_HISTORY_RRF_K).toBe('60');
});

// Templates no longer set an iteration limit, so the base descriptor must
// resolve it on its own: empty means no limit.
it('LLM_AGENT_MAX_ITERATIONS resolves without an .mtaext value', () => {
  const mta = load(
    fs.readFileSync(path.resolve(__dirname, '../../mta.yaml'), 'utf8'),
  ) as { parameters: Record<string, unknown> };
  expect(mta.parameters.LLM_AGENT_MAX_ITERATIONS).toBe('');
});

it('only LLM_AGENT_MODEL has to name a model in an .mtaext', () => {
  const mta = load(
    fs.readFileSync(path.resolve(__dirname, '../../mta.yaml'), 'utf8'),
  ) as { parameters: Record<string, unknown> };
  const bare = Object.entries(mta.parameters)
    .filter(([k, v]) => k.endsWith('_MODEL') && (v === null || v === undefined))
    .map(([k]) => k);
  expect(bare).toEqual(['LLM_AGENT_MODEL']);
  expect('LLM_AGENT_PRESENTATION_MODEL' in mta.parameters).toBe(false);
});
