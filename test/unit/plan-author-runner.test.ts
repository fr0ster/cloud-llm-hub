import { bindTestCaller } from './helpers/bind-test-caller';

const taskCaller = {
  sessionId: 'test-session',
  userId: 'test-user',
  isAdmin: false,
};

import {
  type ILlm,
  type IMcpClient,
  InMemoryRag,
} from '@mcp-abap-adt/llm-agent';
import { SmartAgentBuilder } from '@mcp-abap-adt/llm-agent-libs';
import {
  MCPClientWrapper,
  McpClientAdapter,
} from '@mcp-abap-adt/llm-agent-mcp';
import type { AgentConfig } from '../../srv/agent-config';
import * as agentConfig from '../../srv/agent-config';
import {
  buildAgentForDestination,
  buildLlmOnlyAgent,
  buildPlannerAgent,
  ExpositionFilteringRag,
  getCollectionRegistry,
  getSmartAgent,
  initProviders,
  releasePlannerAgent,
} from '../../srv/agent-manager';
import { loadAgentProfileSeeds } from '../../srv/lib/agent-profile-seeds';
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import { resolveExposition } from '../../srv/lib/exposition';
import { makeHubLlm } from '../../srv/lib/llm-factory';
import { longSessions } from '../../srv/lib/long-session';
import { startProviders } from '../../srv/lib/providers';
import {
  HubSessionKeys,
  runAsResourceCaller,
} from '../../srv/lib/resource-identity';
import { hubScriptRunOwner } from '../../srv/lib/script-runs';
import { WaitIfShortEnough } from '../../srv/lib/throttle-strategy';
import {
  UserMcpBridge,
  userMcpRegistration,
} from '../../srv/lib/user-mcp-bridge';
import {
  profileToolAllowed,
  runWithProfileTools,
  runWithSessionId,
} from '../../srv/request-session';
import { liveSession } from './helpers/canonical-rag';

jest.mock('../../srv/lib/llm-factory', () => ({
  ...jest.requireActual('../../srv/lib/llm-factory'),
  makeHubLlm: jest.fn(),
}));
const config: AgentConfig = {
  limits: {},
  trust: {
    defaults: {
      global: 3,
      system: 4.8,
      correction: 4.9,
      target: 4.3,
      docs: 4.2,
      'user-mcp': 4.1,
      client: 4.4,
      user: 3.5,
      session: 4,
    },
  },
  llm: {
    provider: 'openai',
    model: 'test',
    classifierModel: 'test',
    temperature: 0,
    maxTokens: 2000,
    apiKey: 'fake',
    baseUrl: 'http://localhost',
    whenThrottled: new WaitIfShortEnough(20_000),
  },
  mcp: { destination: '', systemDestinations: {} },
  agent: {
    dialogue: {
      executors: 7,
      executorPool: 6,
      maxTasks: 50,
      maxCorrections: 2,
    },
    chatCoordinator: 'adaptive',
    mode: 'smart',
    maxIterations: 10,
    ragType: 'in-memory',
    ragQueryK: 5,
    skillRagK: 0,
    allowLlmOnlyFallback: false,
  },
  rag: {
    embedder: null,
    backends: {
      tools: 'in-memory',
      session: 'in-memory',
      persistent: 'in-memory',
    },
  },
  destinations: { source: 'btp' },
};

const readTools = [
  'rag_search',
  'rag_read',
  'collection_records',
  'collections_list',
];
const offered: string[][] = [];
const model: ILlm = {
  model: 'planner-test',
  chat: async (_messages, tools) => {
    offered.push((tools ?? []).map((tool) => tool.name));
    return { ok: true, value: { content: 'ready', finishReason: 'stop' } };
  },
  streamChat: async function* (_messages, tools) {
    offered.push((tools ?? []).map((tool) => tool.name));
    yield {
      ok: true as const,
      value: { content: 'ready', finishReason: 'stop' as const },
    };
  },
};

beforeAll(async () => {
  jest.mocked(makeHubLlm).mockResolvedValue(model);
  initProviders(await startProviders(config));
  await bindTestCaller(taskCaller);
  const seeds = await loadAgentProfileSeeds();
  jest.spyOn(getCollectionRegistry(), 'readAgentCollection').mockResolvedValue({
    meta: {
      id: 'agents',
      logicalId: 'agents',
      displayName: 'Agents',
      description: '',
      scope: 'global',
      collectionKind: 'agents',
      documentCount: seeds.length,
      sourceCount: 0,
      createdAt: '',
    },
    documents: seeds.map((seed) => ({ ...seed, createdAt: '' })),
  });
});

test('the coordinator and plan author have no user MCP catalogue grants, tools or dispatch path', async () => {
  const sessionId = liveSession(taskCaller.userId, taskCaller.sessionId);
  const session = longSessions().get(taskCaller.userId, sessionId);
  if (!session) throw new Error('Missing long session');
  const toolName = 'user__work__lookup';
  const bridge = new UserMcpBridge();
  session.userMcp = bridge;
  bridge.register(
    userMcpRegistration.parse({
      servers: [
        {
          name: 'work',
          transport: 'browser',
          tools: [
            {
              name: 'lookup',
              description: 'Lookup',
              inputSchema: { type: 'object' },
              annotations: { readOnlyHint: true },
            },
          ],
        },
      ],
    }).servers,
  );
  const send = jest.fn(() => true);
  bridge.subscribe('browser', ['work'], {
    executorId: 'browser-a',
    send,
    close: () => {},
  });
  const embedded = new MCPClientWrapper({
    transport: 'embedded',
    listToolsHandler: async () => [],
    callToolHandler: async () => ({ content: [] }),
  });
  await embedded.connect();
  const handle = await buildAgentForDestination(
    new McpClientAdapter(embedded),
    new ExpositionFilteringRag(new InMemoryRag()),
    config,
  );
  const slots = jest.spyOn(SmartAgentBuilder.prototype, 'withMcpClients');
  try {
    await runWithSessionId(
      sessionId,
      async () => {
        const runner = handle.profileRunner;
        for (const role of [
          'analyst',
          'executor',
          'checker',
          'coordinator',
          'planner-author',
        ]) {
          const bind = runner.bind({
            name: role,
            description: '',
            systemPrompt: '',
            result: 'report',
            tools: { allow: [toolName] },
          });
          expect(bind(() => profileToolAllowed(toolName))).toBe(
            role === 'analyst' || role === 'executor' || role === 'checker',
          );
        }
        for (const prepare of [
          () => runner.preparePlanner({ systemPrompt: 'Coordinate' }),
          () =>
            runner.preparePlanAuthor({ systemPrompt: 'Plan', mode: 'create' }),
        ]) {
          const prepared = await prepare();
          if (!prepared.ok) throw new Error(prepared.error.message);
          const client = slots.mock.calls.at(-1)?.[0][0];
          if (!client) throw new Error('Missing planner MCP client');
          const listed = await client.listTools();
          if (!listed.ok) throw listed.error;
          expect(listed.value.map(({ name }) => name)).not.toContain(toolName);
          await expect(client.callTool(toolName, {})).resolves.toMatchObject({
            ok: false,
            error: { code: 'TOOL_FORBIDDEN' },
          });
          const options = await bindTestCaller(taskCaller);
          const result = await prepared.value.process(
            'Look up a record',
            options,
          );
          expect(result.ok).toBe(true);
          expect(offered.at(-1)).not.toContain(toolName);
        }
      },
      [],
      session.userId,
      { channel: 'openai', admin: false, userMcpSession: session },
    );
    expect(send).not.toHaveBeenCalled();
  } finally {
    slots.mockRestore();
    await handle.close();
    await longSessions().close(session.userId, sessionId, 'explicit');
  }
});

test('destination author offers exactly six canonical read tools and inherits caller ceilings', async () => {
  const client = new MCPClientWrapper({
    transport: 'embedded',
    listToolsHandler: async () => [],
    callToolHandler: async () => ({ content: [] }),
  });
  await client.connect();
  const handle = await buildAgentForDestination(
    new McpClientAdapter(client),
    new ExpositionFilteringRag(new InMemoryRag()),
    config,
  );
  const clients = jest.spyOn(SmartAgentBuilder.prototype, 'withMcpClients');
  const prepared = await runWithSessionId(
    'author-session',
    () =>
      handle.profileRunner.preparePlanAuthor({
        systemPrompt: 'Plan',
        mode: 'create',
      }),
    undefined,
    'alice',
  );
  if (!prepared.ok) throw new Error(prepared.error.message);
  const authorClient = clients.mock.calls.at(-1)?.[0][0];
  if (!authorClient) throw new Error('Missing author MCP client');
  await expect(authorClient.callTool('record_add', {})).rejects.toThrow(
    'forbidden',
  );
  const registry = getCollectionRegistry();
  const agents = {
    id: 'agents',
    logicalId: 'agents',
    displayName: 'agents',
    description: '',
    scope: 'global' as const,
    collectionKind: 'agents' as const,
    documentCount: 1,
    sourceCount: 0,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };
  const meta = jest.spyOn(registry, 'getCollection').mockResolvedValue(agents);
  const list = jest
    .spyOn(registry, 'listCollections')
    .mockResolvedValue([agents]);
  liveSession('alice', 'author-session');
  try {
    for (const name of readTools) {
      const result = await runWithSessionId(
        'author-session',
        () =>
          authorClient.callTool(name, {
            collection: 'agents',
            collections: ['agents'],
            record: 'coordinator',
            query: 'secret',
          }),
        undefined,
        'alice',
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('Missing tool result');
      if (name === 'collections_list') {
        expect(result.value.content).toBe('{"collections":[]}');
      } else {
        expect(result.value.isError).toBe(true);
      }
    }
  } finally {
    meta.mockRestore();
    list.mockRestore();
  }
  clients.mockRestore();
  await runWithSessionId(
    'author-session',
    () =>
      prepared.value.process('Create a plan', {
        caller: taskCaller,
        sessionId: taskCaller.sessionId,
      }),
    undefined,
    'alice',
  );
  expect(offered.at(-1)?.sort()).toEqual(
    [...readTools, 'ReadResource', 'ListResources'].sort(),
  );

  const restricted = await runWithSessionId(
    'author-session',
    () =>
      runWithProfileTools(new AgentToolPermissions(['rag_read']), () =>
        handle.profileRunner.preparePlanAuthor({
          systemPrompt: 'Revise',
          mode: 'revise',
        }),
      ),
    undefined,
    'alice',
  );
  if (!restricted.ok) throw new Error(restricted.error.message);
  await runWithSessionId(
    'author-session',
    () =>
      restricted.value.process('Revise a plan', {
        caller: taskCaller,
        sessionId: taskCaller.sessionId,
      }),
    undefined,
    'alice',
  );
  expect(offered.at(-1)).toEqual(['rag_read']);
});

test.each([undefined, 'explicit-planner'])(
  'author uses the deploy main model unless planner model is set (%s)',
  async (plannerModel) => {
    const authorConfig: AgentConfig = {
      ...config,
      llm: { ...config.llm, model: 'author-deploy-default', plannerModel },
    };
    const configSpy = jest
      .spyOn(agentConfig, 'getAgentConfig')
      .mockReturnValue(authorConfig);
    jest.mocked(makeHubLlm).mockImplementation(async (options) => ({
      ...model,
      model: options.model,
    }));
    const empty: IMcpClient = {
      listTools: async () => ({ ok: true, value: [] }),
      callTool: async () => ({ ok: true, value: { content: '' } }),
    };
    const selected = jest.spyOn(SmartAgentBuilder.prototype, 'withMainLlm');
    try {
      for (const mainModel of ['main-before-switch', 'main-after-switch']) {
        await getSmartAgent(mainModel);
        const callsBeforeAuthor = jest.mocked(makeHubLlm).mock.calls.length;
        const author = await buildPlannerAgent(authorConfig, 'Author', empty);
        releasePlannerAgent(author);
        expect(makeHubLlm).toHaveBeenCalledTimes(
          callsBeforeAuthor + (mainModel === 'main-before-switch' ? 1 : 0),
        );
        expect(makeHubLlm).toHaveBeenLastCalledWith(
          expect.objectContaining({
            component: 'planner-author',
            model: plannerModel ?? authorConfig.llm.model,
          }),
          config.llm.temperature,
        );
        expect(selected.mock.calls.at(-1)?.[0].model).toBe(
          plannerModel ?? authorConfig.llm.model,
        );
      }
    } finally {
      selected.mockRestore();
      configSpy.mockRestore();
    }
  },
);

// Configured coordinator models are checked against the allowlist at runtime.
let previousAllowlist: string | undefined;
beforeEach(() => {
  previousAllowlist = process.env.LLM_AGENT_MODELS;
  process.env.LLM_AGENT_MODELS = 'coordinator-model,C';
});
afterEach(() => {
  if (previousAllowlist === undefined) delete process.env.LLM_AGENT_MODELS;
  else process.env.LLM_AGENT_MODELS = previousAllowlist;
});

test('a configured coordinator model outside the allowlist never builds an LLM', async () => {
  jest.mocked(makeHubLlm).mockClear();
  await expect(
    buildPlannerAgent(
      { ...config, llm: { ...config.llm, coordinatorModel: 'not-allowed' } },
      'Coordinate',
    ),
  ).rejects.toThrow('coordinator.model: MODEL_NOT_ALLOWED');
  expect(makeHubLlm).not.toHaveBeenCalled();
});

test('coordinator defaults to planner model and an override selects a separate model', async () => {
  jest.mocked(makeHubLlm).mockImplementation(async (options) => ({
    ...model,
    model: options.model,
  }));
  const selected = jest.spyOn(SmartAgentBuilder.prototype, 'withMainLlm');
  const plannerConfig = {
    ...config,
    llm: { ...config.llm, plannerModel: 'planner-model' },
  };
  const coordinator = await buildPlannerAgent(plannerConfig, 'Coordinate');
  releasePlannerAgent(coordinator);
  expect(selected.mock.calls.at(-1)?.[0].model).toBe('planner-model');
  expect(makeHubLlm).toHaveBeenLastCalledWith(
    expect.objectContaining({ model: 'planner-model' }),
    0,
  );
  const overrideConfig = {
    ...plannerConfig,
    llm: { ...plannerConfig.llm, coordinatorModel: 'coordinator-model' },
  };
  const override = await buildPlannerAgent(overrideConfig, 'Coordinate');
  releasePlannerAgent(override);
  expect(selected.mock.calls.at(-1)?.[0].model).toBe('coordinator-model');
  expect(makeHubLlm).toHaveBeenLastCalledWith(
    expect.objectContaining({ model: 'coordinator-model' }),
    0,
  );
  const empty: IMcpClient = {
    listTools: async () => ({ ok: true, value: [] }),
    callTool: async () => ({ ok: true, value: { content: '' } }),
  };
  const author = await buildPlannerAgent(overrideConfig, 'Author', empty);
  releasePlannerAgent(author);
  expect(selected.mock.calls.at(-1)?.[0].model).toBe('planner-model');
  selected.mockRestore();
  // The cached planner LLM is reused; the coordinator override never replaces it.
  await author.process('Plan', {
    caller: taskCaller,
    sessionId: taskCaller.sessionId,
  });
});

test.each([
  [undefined, undefined, 'A', 'A'],
  [undefined, 'B', 'B', 'B'],
  ['C', undefined, 'C', 'A'],
  ['C', 'B', 'C', 'B'],
] as const)(
  'runtime dialogue models with coordinator=%s and planner=%s',
  async (coordinatorModel, plannerModel, expectedCoordinator, expectedPlanner) => {
    jest.mocked(makeHubLlm).mockImplementation(async (options) => ({
      ...model,
      model: options.model,
    }));
    const selected = jest.spyOn(SmartAgentBuilder.prototype, 'withMainLlm');
    const roleConfig: AgentConfig = {
      ...config,
      llm: { ...config.llm, model: 'A', coordinatorModel, plannerModel },
    };
    const empty: IMcpClient = {
      listTools: async () => ({ ok: true, value: [] }),
      callTool: async () => ({ ok: true, value: { content: '' } }),
    };
    try {
      const coordinator = await buildPlannerAgent(roleConfig, 'Coordinate');
      releasePlannerAgent(coordinator);
      expect(selected.mock.calls.at(-1)?.[0].model).toBe(expectedCoordinator);
      const author = await buildPlannerAgent(roleConfig, 'Author', empty);
      releasePlannerAgent(author);
      expect(selected.mock.calls.at(-1)?.[0].model).toBe(expectedPlanner);
    } finally {
      selected.mockRestore();
    }
  },
);

test('the LLM-only builder reads the live executor catalogue from the hub store', async () => {
  const slots = jest.spyOn(SmartAgentBuilder.prototype, 'withMcpClients');
  const handle = await buildLlmOnlyAgent(config, 'waiting');
  try {
    const client = slots.mock.calls.at(-1)?.[0][0];
    if (!client) throw new Error('Missing LLM-only read client');
    await runWithSessionId(
      'catalogue-session',
      async () => {
        const listed = await client.listTools();
        expect(listed.ok && listed.value.map(({ name }) => name)).toEqual(
          expect.arrayContaining(['ReadResource', 'ListResources']),
        );
        const result = await client.callTool('ReadResource', {
          uri: 'mcp-abap://tools/read',
        });
        expect(result).toMatchObject({
          ok: true,
          value: { content: expect.stringContaining('rag_read') },
        });
        expect(result.ok && result.value.content).not.toContain('GetClass');
      },
      undefined,
      'alice',
    );
  } finally {
    slots.mockRestore();
    await handle.close();
  }
});

test('an identified library key resolves the executor catalogue outside its request scope', async () => {
  const store = hubScriptRunOwner()?.resources;
  if (!store) throw new Error('Missing hub resource store');
  const keys = new HubSessionKeys({ stores: [store] });
  const key = runAsResourceCaller(
    {
      userId: 'alice',
      sessionId: 'catalogue-key',
      admin: false,
      exposition: resolveExposition(['MCP_Reader']),
      channel: 'mcp-agent',
      systemType: 'onprem',
    },
    () => keys.begin(),
  );
  try {
    const record = await store.read(key, 'mcp-abap://tools/read');
    expect(record?.text).toContain('GetInclude');
    expect(await store.list(key)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uri: 'mcp-abap://tools/search' }),
      ]),
    );
    expect(
      (await store.read(key, 'mcp-abap://tools/change'))?.text,
    ).not.toMatch(/^CreateClass /m);
  } finally {
    await keys.retire(key)?.end(async () => {});
  }
});
