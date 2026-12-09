import cds from '@sap/cds';
import {
  clearAgentConfig,
  loadAgentConfig,
  parseToolSearchK,
} from '../../srv/agent-config';

const originalStrategy = process.env.LLM_AGENT_TOOLS_SELECTION;
const originalReader = process.env.LLM_AGENT_TOOLS_K_READER;
const originalWriter = process.env.LLM_AGENT_TOOLS_K_WRITER;
const originalSubtaskReader = process.env.LLM_AGENT_SUBTASK_K_READER;
const originalSubtaskWriter = process.env.LLM_AGENT_SUBTASK_K_WRITER;
const originalAgentFile = cds.env.agent;
afterEach(() => {
  if (originalSubtaskReader === undefined)
    delete process.env.LLM_AGENT_SUBTASK_K_READER;
  else process.env.LLM_AGENT_SUBTASK_K_READER = originalSubtaskReader;
  if (originalSubtaskWriter === undefined)
    delete process.env.LLM_AGENT_SUBTASK_K_WRITER;
  else process.env.LLM_AGENT_SUBTASK_K_WRITER = originalSubtaskWriter;
  cds.env.agent = originalAgentFile;
  if (originalReader === undefined) delete process.env.LLM_AGENT_TOOLS_K_READER;
  else process.env.LLM_AGENT_TOOLS_K_READER = originalReader;
  if (originalWriter === undefined) delete process.env.LLM_AGENT_TOOLS_K_WRITER;
  else process.env.LLM_AGENT_TOOLS_K_WRITER = originalWriter;
  if (originalStrategy === undefined)
    delete process.env.LLM_AGENT_TOOLS_SELECTION;
  else process.env.LLM_AGENT_TOOLS_SELECTION = originalStrategy;
  clearAgentConfig();
});
it('loads subtask depths with file, environment and launch precedence', () => {
  delete process.env.LLM_AGENT_SUBTASK_K_READER;
  delete process.env.LLM_AGENT_SUBTASK_K_WRITER;
  cds.env.agent = {};
  expect(loadAgentConfig([]).agent).toMatchObject({
    subtaskKReader: 2,
    subtaskKWriter: 1,
  });
  cds.env.agent = { subtaskKReader: 3, subtaskKWriter: 4 };
  expect(loadAgentConfig([]).agent).toMatchObject({
    subtaskKReader: 3,
    subtaskKWriter: 4,
  });
  process.env.LLM_AGENT_SUBTASK_K_READER = '6';
  expect(loadAgentConfig([]).agent).toMatchObject({
    subtaskKReader: 6,
    subtaskKWriter: 4,
  });
  process.env.LLM_AGENT_SUBTASK_K_WRITER = '7';
  expect(loadAgentConfig([]).agent).toMatchObject({
    subtaskKReader: 6,
    subtaskKWriter: 7,
  });
  expect(
    loadAgentConfig(['--subtask-k-reader=8', '--subtask-k-writer', '9']).agent,
  ).toMatchObject({ subtaskKReader: 8, subtaskKWriter: 9 });
});
it('defaults to step-kind/5/2 with unset environment and reads independent overrides', () => {
  delete process.env.LLM_AGENT_TOOLS_K_READER;
  delete process.env.LLM_AGENT_TOOLS_K_WRITER;
  clearAgentConfig();
  delete process.env.LLM_AGENT_TOOLS_SELECTION;
  expect(loadAgentConfig().agent).toMatchObject({
    kReader: 5,
    kWriter: 2,
    toolSelection: 'step-kind',
  });
  process.env.LLM_AGENT_TOOLS_K_READER = '3';
  process.env.LLM_AGENT_TOOLS_K_WRITER = '7';
  clearAgentConfig();
  expect(loadAgentConfig().agent).toMatchObject({ kReader: 3, kWriter: 7 });
});
it.each(['0', '-1', '1.5', '2junk', '', 'NaN', 'Infinity'])(
  'rejects invalid K %s',
  (value) => {
    expect(() => parseToolSearchK(value, 2)).toThrow('positive integer');
  },
);

it.each(['per-collection', 'step-kind'])(
  'reads selection strategy %s',
  (strategy) => {
    process.env.LLM_AGENT_TOOLS_SELECTION = strategy;
    clearAgentConfig();
    expect(loadAgentConfig().agent.toolSelection).toBe(strategy);
  },
);
it.each(['invalid', '', 'ALL-SEEDS'])(
  'rejects invalid selection strategy %s at config load',
  (strategy) => {
    process.env.LLM_AGENT_TOOLS_SELECTION = strategy;
    clearAgentConfig();
    expect(() => loadAgentConfig()).toThrow(
      'LLM_AGENT_TOOLS_SELECTION must be one of: per-collection, step-kind',
    );
  },
);

it('warns only once when the removed strategy variable is set', () => {
  const previous = process.env.LLM_AGENT_TOOLS_CLUSTER_STRATEGY;
  const warn = jest
    .spyOn(cds.log('agent-config'), 'warn')
    .mockImplementation(() => {});
  try {
    process.env.LLM_AGENT_TOOLS_CLUSTER_STRATEGY = 'obsolete';
    clearAgentConfig();
    loadAgentConfig();
    clearAgentConfig();
    loadAgentConfig();
    expect(
      warn.mock.calls.filter((call) =>
        String(call[0]).includes('LLM_AGENT_TOOLS_CLUSTER_STRATEGY'),
      ),
    ).toHaveLength(1);
  } finally {
    if (previous === undefined)
      delete process.env.LLM_AGENT_TOOLS_CLUSTER_STRATEGY;
    else process.env.LLM_AGENT_TOOLS_CLUSTER_STRATEGY = previous;
    warn.mockRestore();
  }
});
