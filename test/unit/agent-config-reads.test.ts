import cds from '@sap/cds';
import {
  clearAgentConfig,
  loadAgentConfig,
  parseDestinationMapping,
  parseSkillRagK,
  parseTimeZone,
} from '../../srv/agent-config';
import { BuildValidationError } from '../../srv/lib/build-validation-error';

// Settings that used to be read from process.env at their point of use. They
// are parsed once, here, and handed in (config is parsed only in agent-config).
describe('agent config: settings read at the point of use before', () => {
  it('validates the deployment time zone and leaves the UTC default to the library', () => {
    expect(parseTimeZone({})).toBeUndefined();
    expect(parseTimeZone({ LLM_AGENT_TIME_ZONE: '  ' })).toBeUndefined();
    expect(parseTimeZone({ LLM_AGENT_TIME_ZONE: ' Asia/Tbilisi ' })).toBe(
      'Asia/Tbilisi',
    );
    expect(() =>
      parseTimeZone({ LLM_AGENT_TIME_ZONE: 'invalid/zone' }),
    ).toThrow('LLM_AGENT_TIME_ZONE');
  });

  it('parseSkillRagK: default 3, truncated, floored at 0', () => {
    expect(parseSkillRagK({})).toBe(3);
    expect(parseSkillRagK({ LLM_AGENT_SKILL_RAG_K: 'x' })).toBe(3);
    expect(parseSkillRagK({ LLM_AGENT_SKILL_RAG_K: '5.9' })).toBe(5);
    expect(parseSkillRagK({ LLM_AGENT_SKILL_RAG_K: '-2' })).toBe(0);
    expect(parseSkillRagK({ LLM_AGENT_SKILL_RAG_K: '0' })).toBe(0);
  });

  it('parseDestinationMapping: pairs, trimmed, malformed ones skipped', () => {
    expect(parseDestinationMapping({})).toEqual({});
    expect(
      parseDestinationMapping({
        DESTINATION_MAPPING: 'DEV.100 = DEST_A, QAS.600=DEST_B,broken,=x',
      }),
    ).toEqual({ 'DEV.100': 'DEST_A', 'QAS.600': 'DEST_B' });
  });

  describe('loadAgentConfig', () => {
    const saved = { ...process.env };
    beforeEach(() => {
      process.env = { ...saved };
      for (const k of [
        'LLM_AGENT_TOOL_CATALOGUE',
        'LLM_AGENT_TEMPERATURE',
        'SAP_CORE_AI_TEMPERATURE',
        'LLM_AGENT_MAX_TOKENS',
        'SAP_CORE_AI_MAX_TOKENS',
        'LLM_AGENT_TIME_ZONE',
        'LLM_AGENT_CLASSIFIER_MODEL',
        'LLM_AGENT_PLANNER_MODEL',
        'LLM_AGENT_SKILL_RAG_K',
        'LLM_AGENT_ALLOW_LLM_ONLY_FALLBACK',
        'DESTINATION_MAPPING',
        'LLM_AGENT_RAG_TYPE',
        'LLM_AGENT_DESTINATION_SOURCE',
      ])
        delete process.env[k];
      process.env.LLM_AGENT_MODEL = 'main-model';
      clearAgentConfig();
    });
    it('loads the tool catalogue mode from file, environment and launch flags', () => {
      const prior = cds.env.agent;
      try {
        cds.env.agent = {};
        expect(loadAgentConfig([]).toolCatalogue).toBe('split');
        cds.env.agent = { toolCatalogue: 'single' };
        expect(loadAgentConfig([]).toolCatalogue).toBe('single');
        process.env.LLM_AGENT_TOOL_CATALOGUE = 'off';
        expect(loadAgentConfig([]).toolCatalogue).toBe('off');
        expect(loadAgentConfig(['--tool-catalogue=split']).toolCatalogue).toBe(
          'split',
        );
        expect(
          loadAgentConfig(['--tool-catalogue', 'single']).toolCatalogue,
        ).toBe('single');
        expect(() => loadAgentConfig(['--tool-catalogue=invalid'])).toThrow();
      } finally {
        cds.env.agent = prior;
      }
    });
    it('rejects catalog mode with an unsupported provider before server startup', () => {
      process.env.LLM_AGENT_PROVIDER = 'openai';
      process.env.LLM_AGENT_MODELS = 'catalog,extra';
      expect(() => loadAgentConfig()).toThrow(BuildValidationError);
      expect(() => loadAgentConfig()).toThrow('LLM_AGENT_MODELS');
    });

    it('accepts Anthropic catalog mode before server startup', () => {
      process.env.LLM_AGENT_PROVIDER = 'anthropic';
      process.env.LLM_AGENT_MODELS = 'catalog,extra';
      expect(loadAgentConfig().llm.provider).toBe('anthropic');
    });

    afterAll(() => {
      process.env = saved;
      clearAgentConfig();
    });

    it.each([undefined, '', '   ', ' planner-model '])(
      'parses optional planner model %s',
      (value) => {
        if (value === undefined) delete process.env.LLM_AGENT_PLANNER_MODEL;
        else process.env.LLM_AGENT_PLANNER_MODEL = value;
        expect(loadAgentConfig().llm.plannerModel).toBe(
          value?.trim() || undefined,
        );
      },
    );

    it('loads the deployment time zone and rejects invalid startup configuration', () => {
      expect(loadAgentConfig().timeZone).toBeUndefined();
      process.env.LLM_AGENT_TIME_ZONE = ' Asia/Tbilisi ';
      expect(loadAgentConfig().timeZone).toBe('Asia/Tbilisi');
      process.env.LLM_AGENT_TIME_ZONE = 'invalid/zone';
      expect(() => loadAgentConfig()).toThrow('LLM_AGENT_TIME_ZONE');
    });

    it('uses the model temperature default and supports off over the legacy fallback', () => {
      expect(loadAgentConfig().llm.temperature).toBeUndefined();
      process.env.SAP_CORE_AI_TEMPERATURE = '0.3';
      expect(loadAgentConfig().llm.temperature).toBe(0.3);
      process.env.LLM_AGENT_TEMPERATURE = 'off';
      expect(loadAgentConfig().llm.temperature).toBeUndefined();
      process.env.LLM_AGENT_TEMPERATURE = '0';
      expect(loadAgentConfig().llm.temperature).toBe(0);
    });

    it('leaves output tokens to the provider and honors explicit overrides', () => {
      expect(loadAgentConfig().llm.maxTokens).toBeUndefined();
      process.env.LLM_AGENT_MAX_TOKENS = '';
      expect(loadAgentConfig().llm.maxTokens).toBeUndefined();
      process.env.SAP_CORE_AI_MAX_TOKENS = '4096';
      expect(loadAgentConfig().llm.maxTokens).toBe(4096);
      process.env.LLM_AGENT_MAX_TOKENS = '8192';
      expect(loadAgentConfig().llm.maxTokens).toBe(8192);
    });

    it.each(['invalid', '0.7junk', 'NaN', 'Infinity', '1e999', '   '])(
      'rejects invalid temperature %s at startup',
      (value) => {
        process.env.LLM_AGENT_TEMPERATURE = value;
        expect(() => loadAgentConfig()).toThrow(BuildValidationError);
        expect(() => loadAgentConfig()).toThrow('LLM_AGENT_TEMPERATURE');
      },
    );

    it('classifier model falls back to the main model', () => {
      expect(loadAgentConfig().llm.classifierModel).toBe('main-model');
      process.env.LLM_AGENT_CLASSIFIER_MODEL = 'helper-model';
      expect(loadAgentConfig().llm.classifierModel).toBe('helper-model');
    });

    it('carries the skill cap, the fallback switch and the mapping', () => {
      let c = loadAgentConfig();
      expect(c.agent.skillRagK).toBe(3);
      expect(c.agent.allowLlmOnlyFallback).toBe(false);
      expect(c.mcp.systemDestinations).toEqual({});

      process.env.LLM_AGENT_SKILL_RAG_K = '1';
      process.env.LLM_AGENT_ALLOW_LLM_ONLY_FALLBACK = 'true';
      process.env.DESTINATION_MAPPING = 'DEV.100=DEST_A';
      c = loadAgentConfig();
      expect(c.agent.skillRagK).toBe(1);
      expect(c.agent.allowLlmOnlyFallback).toBe(true);
      expect(c.mcp.systemDestinations).toEqual({ 'DEV.100': 'DEST_A' });
    });
  });
});

describe('chat coordinator configuration', () => {
  const saved = { ...process.env };
  const names = [
    'LLM_AGENT_CHAT_COORDINATOR',
    'LLM_AGENT_PLAN_MAX_STEPS',
    'LLM_AGENT_PLAN_MAX_REVISIONS',
    'LLM_AGENT_PLAN_MAX_DURATION_MS',
  ];
  beforeEach(() => {
    process.env = { ...saved };
    for (const name of names) delete process.env[name];
  });
  afterAll(() => {
    process.env = saved;
    clearAgentConfig();
  });
  it('chatCoordinator defaults to adaptive', () => {
    expect(loadAgentConfig().agent).toHaveProperty(
      'chatCoordinator',
      'adaptive',
    );
  });
  it('LLM_AGENT_CHAT_COORDINATOR=fixed is read', () => {
    process.env.LLM_AGENT_CHAT_COORDINATOR = 'fixed';
    expect(loadAgentConfig().agent).toHaveProperty('chatCoordinator', 'fixed');
  });
  it('invalid LLM_AGENT_CHAT_COORDINATOR throws', () => {
    process.env.LLM_AGENT_CHAT_COORDINATOR = 'wrong';
    expect(() => loadAgentConfig()).toThrow('LLM_AGENT_CHAT_COORDINATOR');
  });
  it('plan budget env vars are read and malformed values throw', () => {
    const vars = names.slice(1);
    for (const name of vars) process.env[name] = '7';
    expect(loadAgentConfig().agent).toHaveProperty('planBudget', {
      maxSteps: 7,
      maxRevisions: 7,
      maxDurationMs: 7,
    });
    for (const name of vars) {
      for (const bad of ['x', '0', '-1', '1.5']) {
        process.env[name] = bad;
        expect(() => loadAgentConfig()).toThrow(name);
      }
      process.env[name] = '7';
    }
  });
  it('unset plan budget leaves planBudget fields undefined', () => {
    expect(loadAgentConfig().agent).toHaveProperty('planBudget', {
      maxSteps: undefined,
      maxRevisions: undefined,
      maxDurationMs: undefined,
    });
  });
});

describe('dialogue configuration', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    for (const k of [
      'LLM_AGENT_CHAT_COORDINATOR',
      'LLM_AGENT_DIALOGUE_EXECUTORS',
      'LLM_AGENT_DIALOGUE_EXECUTOR_POOL',
      'LLM_AGENT_DIALOGUE_MAX_TASKS',
      'LLM_AGENT_DIALOGUE_TASK_OUTPUT_CHARS',
      'LLM_AGENT_DIALOGUE_MAX_CORRECTIONS',
    ])
      delete process.env[k];
  });
  afterEach(() => {
    process.env = { ...saved };
  });
  it('accepts dialogue with default limits', () => {
    process.env.LLM_AGENT_CHAT_COORDINATOR = 'dialogue';
    expect(loadAgentConfig().agent).toMatchObject({
      chatCoordinator: 'dialogue',
      dialogue: {
        executors: 3,
        executorPool: undefined,
        maxTasks: 50,
        maxCorrections: 2,
      },
    });
  });
  it('ignores the retired follow deadline setting', () => {
    process.env.LLM_AGENT_DIALOGUE_FOLLOW_MAX_MS = 'invalid';
    expect(loadAgentConfig().agent.dialogue).not.toHaveProperty('followMaxMs');
  });
  it('reads limits and rejects malformed values', () => {
    for (const name of [
      'LLM_AGENT_DIALOGUE_EXECUTORS',
      'LLM_AGENT_DIALOGUE_EXECUTOR_POOL',
      'LLM_AGENT_DIALOGUE_MAX_TASKS',
      'LLM_AGENT_DIALOGUE_TASK_OUTPUT_CHARS',
    ])
      process.env[name] = '8';
    expect(loadAgentConfig().agent).toHaveProperty('dialogue', {
      executors: 8,
      executorPool: 8,
      maxTasks: 8,
      maxCorrections: 2,
      waitTickMs: undefined,
      longTaskMs: undefined,
      taskOutputChars: 8,
    });
    for (const name of [
      'LLM_AGENT_DIALOGUE_EXECUTORS',
      'LLM_AGENT_DIALOGUE_EXECUTOR_POOL',
      'LLM_AGENT_DIALOGUE_MAX_TASKS',
      'LLM_AGENT_DIALOGUE_TASK_OUTPUT_CHARS',
    ]) {
      for (const bad of ['x', '0', '-1', '1.5']) {
        process.env[name] = bad;
        expect(() => loadAgentConfig()).toThrow(name);
      }
      process.env[name] = '8';
    }
  });
  it('reads correction limits including zero and rejects malformed limits', () => {
    for (const raw of ['0', '3']) {
      process.env.LLM_AGENT_DIALOGUE_MAX_CORRECTIONS = raw;
      expect(loadAgentConfig().agent.dialogue.maxCorrections).toBe(Number(raw));
    }
    for (const raw of ['-1', '1.5', 'x', '1e3', '9007199254740992']) {
      process.env.LLM_AGENT_DIALOGUE_MAX_CORRECTIONS = raw;
      expect(() => loadAgentConfig()).toThrow(
        'LLM_AGENT_DIALOGUE_MAX_CORRECTIONS',
      );
    }
  });
});

describe.each([
  ['LLM_AGENT_DIALOGUE_WAIT_TICK_MS', 'waitTickMs'],
  ['LLM_AGENT_DIALOGUE_LONG_TASK_MS', 'longTaskMs'],
] as const)('%s', (name, field) => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  test.each([undefined, '', ' ', '0', '30000'])('reads %s', (raw) => {
    if (raw === undefined) delete process.env[name];
    else process.env[name] = raw;
    expect(loadAgentConfig().agent.dialogue[field]).toBe(
      raw?.trim() ? Number(raw) : undefined,
    );
  });
  test.each(['-1', '1.5', '1e3', '0x10', ' 1', 'x', '9007199254740992'])(
    'rejects %s',
    (raw) => {
      process.env[name] = raw;
      expect(() => loadAgentConfig()).toThrow(name);
    },
  );
});

describe('history ranking configuration', () => {
  const originalFile = cds.env.historyRetrieval;
  const names = ['LLM_AGENT_HISTORY_RECENCY_WEIGHT', 'LLM_AGENT_HISTORY_RRF_K'];
  const saved = { ...process.env };
  beforeEach(() => {
    process.env = { ...saved };
    for (const name of names) delete process.env[name];
    cds.env.historyRetrieval = undefined;
    clearAgentConfig();
  });
  afterEach(() => {
    process.env = { ...saved };
    cds.env.historyRetrieval = originalFile;
    clearAgentConfig();
  });

  it('uses default weights and rank constant', () => {
    expect(loadAgentConfig().agent).toMatchObject({
      historyRecencyWeight: 1,
      historyRrfK: 60,
    });
  });

  it('resolves file and environment settings in increasing precedence', () => {
    cds.env.historyRetrieval = { recencyWeight: 2.5, rrfK: 20 };
    expect(loadAgentConfig().agent).toMatchObject({
      historyRecencyWeight: 2.5,
      historyRrfK: 20,
    });
    process.env.LLM_AGENT_HISTORY_RECENCY_WEIGHT = '0';
    process.env.LLM_AGENT_HISTORY_RRF_K = '40';
    expect(loadAgentConfig().agent).toMatchObject({
      historyRecencyWeight: 0,
      historyRrfK: 40,
    });
  });

  it.each(names)('rejects invalid values for %s at startup', (name) => {
    for (const raw of [
      '-1',
      '',
      '   ',
      'NaN',
      'Infinity',
      '1e999',
      '0x10',
      '0.5junk',
    ]) {
      process.env[name] = raw;
      expect(() => loadAgentConfig()).toThrow(BuildValidationError);
      expect(() => loadAgentConfig()).toThrow(name);
    }
  });

  it('rejects an invalid CAP file setting', () => {
    cds.env.historyRetrieval = { recencyWeight: -1 };
    expect(() => loadAgentConfig()).toThrow('LLM_AGENT_HISTORY_RECENCY_WEIGHT');
    cds.env.historyRetrieval = { rrfK: 'invalid' };
    expect(() => loadAgentConfig()).toThrow('LLM_AGENT_HISTORY_RRF_K');
  });
});
