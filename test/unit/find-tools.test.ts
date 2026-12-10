import { handlerSystemDefinition } from '@mcp-abap-adt/lib/compact-shared';
import {
  type HandlerEntry,
  outputJsonSchema,
  type SapEnvironment,
} from '@mcp-abap-adt/lib/handlers';
import {
  InMemoryRag,
  type RagResult,
  TextOnlyEmbedding,
} from '@mcp-abap-adt/llm-agent';
import { z } from 'zod';
import {
  buildEmbeddedMcpAdapter,
  ExpositionFilteringRag,
  runWithCallerExposition,
} from '../../srv/agent-manager';
import {
  loadAccessRestrictions,
  resetAccessPolicyForTest,
} from '../../srv/lib/access-restrictions';
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import {
  buildScriptToolCard,
  buildToolCard,
  callFindTools,
  findToolsHits,
  scriptToolCandidates,
  servedOn,
} from '../../srv/lib/find-tools';
import { scriptCatalogue } from '../../srv/lib/state-tools';
import { ToolQueryAnalyzer } from '../../srv/lib/tool-query-analyzer';
import { capToolResult } from '../../srv/lib/tool-result-cap';
import { runWithProfileTools } from '../../srv/request-session';

jest.mock('../../srv/connections/destinationResolver', () => ({
  resolveDestinationSapConfig: async () => ({
    proxyType: 'OnPremise',
    authenticationType: 'NoAuthentication',
  }),
}));

function entry(
  name: string,
  systemType: SapEnvironment = 'onprem',
): HandlerEntry {
  const result = scriptCatalogue(systemType).find(
    (candidate) => candidate.toolDefinition.name === name,
  );
  if (!result) throw new Error(`Missing fixture: ${name}`);
  return result;
}

it('builds concise summaries and typed arguments, including nested union arguments', () => {
  const card = buildToolCard({
    ...entry('GetClass'),
    toolDefinition: {
      name: 'GetClass',
      description: 'Reads a class. More words.',
      inputSchema: z.object({
        name: z.string().describe('A name. Other details.'),
        part: z.enum(['source', 'metadata']).optional(),
      }),
    },
  });
  expect(card.summary).toBe('Reads a class.');
  expect(card.arguments).toEqual([
    {
      name: 'name',
      type: 'string',
      required: true,
      description: 'A name. Other details.',
    },
    {
      name: 'part',
      type: 'string',
      required: false,
      enum: ['source', 'metadata'],
      description: '',
    },
  ]);
  expect(
    buildToolCard(entry('GetSourcePart')).arguments.find(
      ({ name }) => name === 'targets',
    )?.items?.alternatives,
  ).toHaveLength(2);
});

it.each(['cloud', 'onprem'] as const)(
  'uses the %s catalogue variant for draft and ATC cards',
  async (systemType) => {
    const draft = entry('GetObjectDraft', systemType);
    const atc = entry('RunATC', systemType);
    const draftCard = buildToolCard(draft, systemType);
    const atcCard = buildToolCard(atc, systemType);
    const draftTypes = draftCard.arguments.find(
      ({ name }) => name === 'object_type',
    )?.enum;
    const atcTypes = atcCard.arguments
      .find(({ name }) => name === 'objects')
      ?.items?.properties?.find(({ name }) => name === 'type')?.enum;
    expect(draftTypes).toContain('CLASS');
    expect(atcTypes).toContain('class');
    if (systemType === 'cloud') {
      expect(draftTypes).not.toContain('PROGRAM');
      expect(draftTypes).not.toContain('INCLUDE');
      expect(draftCard.summary).toContain('function module');
      expect(atcTypes).not.toContain('program');
      expect(atcTypes).not.toContain('program_include');
    } else {
      expect(draftCard).toEqual(buildToolCard(draft));
      expect(atcCard).toEqual(buildToolCard(atc));
      expect(draftTypes).toContain('PROGRAM');
      expect(draftTypes).toContain('INCLUDE');
      expect(atcTypes).toContain('program');
      expect(atcTypes).toContain('program_include');
    }
    const result = await callFindTools(
      { query: 'draft and ATC' },
      async () => [draft, atc],
      systemType,
    );
    expect(result.content?.[0]?.text).toBe(
      JSON.stringify([draftCard, atcCard]),
    );
  },
);

it('uses variant output schemas and retains the base output when the variant omits it', () => {
  const baseOutput = z.object({ base: z.string() });
  const cloudOutput = z.object({ cloud: z.string() });
  const base = {
    description: 'Reads the base object.',
    inputSchema: z.object({ name: z.string() }),
  };
  const tool: HandlerEntry = {
    ...entry('GetClass'),
    toolDefinition: {
      name: 'GetClass',
      ...base,
      outputSchema: baseOutput,
      variants: {
        onprem: base,
        cloud: { ...base, outputSchema: cloudOutput },
      },
    },
  };
  expect(buildToolCard(tool, 'cloud').structured).toEqual(
    outputJsonSchema(cloudOutput),
  );
  expect(buildToolCard(tool, 'onprem').structured).toEqual(
    outputJsonSchema(baseOutput),
  );
});

it.each([
  'GetWhereUsed',
  'GetPackageContents',
  'SearchObject',
  'GetObjectsByType',
  'GetTable',
  'GetClass',
  'GetObjectOutline',
  'GetSourcePart',
])(
  'publishes the library output schema for %s instead of legacy text notes',
  (name) => {
    const tool = entry(name);
    const schema = tool.toolDefinition.outputSchema;
    if (!schema) throw new Error(`Missing output schema for ${name}`);
    expect(buildToolCard(tool)).toMatchObject({
      structured: outputJsonSchema(schema),
      answer:
        'In a script, read structuredContent: answer.kind identifies the answer and answer.data holds its data when present.' +
        (name === 'GetObjectOutline'
          ? ' For view parts, use the returned ref or address as GetSourcePart targets.'
          : ''),
    });
  },
);

it('preserves the published compact output schema including mixed routes', () => {
  const definition = handlerSystemDefinition();
  const schema = definition.outputSchema;
  if (!schema) throw new Error('Missing compact output schema');
  const card = buildToolCard({
    ...entry('SearchObject'),
    toolDefinition: { name: 'HandlerSystem', ...definition },
  });
  expect(card.structured).toEqual(outputJsonSchema(schema));
  expect(JSON.stringify(card.structured)).toContain('unstructured');
});

it('keeps listing descriptors and text notes for tools without an output schema', () => {
  const tree = buildToolCard(entry('GetPackageTree'));
  expect(tree).not.toHaveProperty('structured');
  expect(tree.answer).toContain('Terse TSV');
  expect(tree.answer).toContain('Columns:');
  expect(tree.answer).toContain('# asked');
  expect(buildToolCard(entry('GetSqlQuery')).answer).toContain('total_rows');
});

it('filters direct permissions, the script policy, and actual library script eligibility', () => {
  const read = entry('GetClass');
  const denied = entry('GetTable');
  const excluded: HandlerEntry = {
    ...entry('GetSourcePart'),
    scriptExcluded: 'session',
  };
  const write = entry('CreateClass');
  expect(
    scriptToolCandidates(
      [read, denied, excluded, write],
      new Set(['GetClass', 'GetTable', 'GetSourcePart', 'CreateClass']),
      (name) => name !== 'GetTable',
    ).map(({ toolDefinition }) => toolDefinition.name),
  ).toEqual(['GetClass', 'CreateClass']);
  expect(scriptToolCandidates([read], new Set(), () => true)).toEqual([]);
  // A write the policy leaves out (read-only profile, checker) is not offered.
  expect(
    scriptToolCandidates([read, write], new Set(['GetClass']), () => true).map(
      ({ toolDefinition }) => toolDefinition.name,
    ),
  ).toEqual(['GetClass']);
});

it('discovers WriteScript only when both the script policy and direct restrictions allow it', () => {
  const writeScript = entry('WriteScript');
  expect(writeScript.scriptResource).toBe(true);
  const allowed = new Set(['WriteScript']);
  expect(scriptToolCandidates([writeScript], allowed, () => true)).toEqual([
    writeScript,
  ]);
  expect(scriptToolCandidates([writeScript], new Set(), () => true)).toEqual(
    [],
  );
  expect(scriptToolCandidates([writeScript], allowed, () => false)).toEqual([]);
  const card = buildToolCard(writeScript);
  expect(card.arguments).toEqual([
    expect.objectContaining({ name: 'script', type: 'string', required: true }),
  ]);
  expect(card.answer).toContain(
    'uri, kind: "script", scope: "session", mime_type, bytes',
  );
});

it('validates the input and returns cards as JSON text without calling SAP', async () => {
  const search = jest.fn(async () => [entry('GetClass')]);
  expect((await callFindTools({ query: '' }, search)).isError).toBe(true);
  expect(search).not.toHaveBeenCalled();
  const result = await callFindTools({ query: 'class' }, search);
  expect(search).toHaveBeenCalledWith('class');
  expect(result.content?.[0]?.text).toBe(
    JSON.stringify([buildToolCard(entry('GetClass'))]),
  );
});

it('without a connection, ranks only eligible permitted tools served on every system type and returns base cards', async () => {
  const inner = new InMemoryRag();
  for (const name of [
    'GetClass',
    'GetTable',
    'GetSourcePart',
    'CreateReadEnvelope',
    'WriteScript',
    'ReadResource',
    'ListResources',
  ]) {
    await inner.writer().upsertRaw(`tool:${name}`, 'read class', {
      exposition: 'readonly',
      readOnlyHint: true,
    });
  }
  await inner.writer().upsertRaw('tool:CreateClass', 'read class', {
    exposition: 'high',
    readOnlyHint: false,
  });
  const chat = jest.fn().mockResolvedValue({
    ok: true,
    value: {
      content: JSON.stringify({
        translation: 'read class',
        needsAbapSystem: false,
        writes: false,
      }),
    },
  });
  const rag = new ExpositionFilteringRag(
    inner,
    undefined,
    undefined,
    0,
    new ToolQueryAnalyzer({ chat, streamChat: jest.fn() }),
    undefined,
    'classifier',
    'smart',
    2,
    1,
  );
  const adapter = await buildEmbeddedMcpAdapter('test', rag);
  const listed = await adapter.listTools();
  if (!listed.ok) throw listed.error;
  expect(listed.value.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['RunScript', 'FindTools']),
  );
  expect(
    listed.value.find(({ name }) => name === 'RunScript')?.description,
  ).toContain('structuredContent');
  const resultNames = async () => {
    const result = await adapter.callTool('FindTools', { query: 'read class' });
    if (!result.ok) throw result.error;
    expect(result.value.isError).not.toBe(true);
    const [item] = z
      .array(z.object({ type: z.literal('text'), text: z.string() }))
      .parse(result.value.content);
    if (!item) throw new Error('Missing MCP text');
    const text = item.text;
    const cards = z
      .array(z.object({ name: z.string() }))
      .parse(JSON.parse(text));
    expect(cards.map(({ name }) => name)).toEqual(['WriteScript']);
    expect(text).toBe(JSON.stringify([buildToolCard(entry('WriteScript'))]));
    return cards;
  };
  try {
    resetAccessPolicyForTest(
      loadAccessRestrictions({ MCP_DENY_ACTIONS: 'ReadResource' }, []),
    );
    await runWithCallerExposition(['readonly'], () =>
      runWithProfileTools(
        new AgentToolPermissions([
          'FindTools',
          'RunScript',
          'GetClass',
          'GetTable',
          'CreateReadEnvelope',
          'CreateClass',
          'WriteScript',
          'ReadResource',
        ]),
        resultNames,
      ),
    );
    expect(chat).toHaveBeenCalled();
  } finally {
    resetAccessPolicyForTest();
  }
});

it('aborts the in-flight FindTools RAG query when the caller aborts', async () => {
  const controller = new AbortController();
  const rag = new ExpositionFilteringRag(new InMemoryRag());
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const query = jest
    .spyOn(rag, 'query')
    .mockImplementation(async (_embedding, _k, options) => {
      notifyStarted();
      const signal = options?.signal;
      if (signal) {
        if (!signal.aborted)
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
        signal.throwIfAborted();
      }
      return { ok: true, value: [] };
    });
  const adapter = await buildEmbeddedMcpAdapter('test', rag);
  const pending = runWithCallerExposition(['readonly'], () =>
    adapter.callTool(
      'FindTools',
      { query: 'read class' },
      { signal: controller.signal },
    ),
  );
  await Promise.race([started, pending]);
  controller.abort();
  expect(await pending).toMatchObject({
    ok: false,
    error: { code: 'ABORTED' },
  });
  expect(query.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
  expect(query.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  await expect(query.mock.results[0]?.value).rejects.toMatchObject({
    name: 'AbortError',
  });
});

it('uses the reader and writer k on ranked hits without injecting companions', async () => {
  const reader = new InMemoryRag();
  const writer = new InMemoryRag();
  const rows: RagResult[] = [
    {
      text: 'excluded',
      score: 10,
      metadata: {
        id: 'tool:GetTable',
        exposition: 'readonly',
        readOnlyHint: true,
      },
    },
    {
      text: 'first',
      score: 5,
      metadata: {
        id: 'tool:GetClass',
        exposition: 'readonly',
        readOnlyHint: true,
      },
    },
    {
      text: 'second',
      score: 4,
      metadata: {
        id: 'tool:GetPackageContents',
        exposition: 'readonly',
        readOnlyHint: true,
      },
    },
    {
      text: 'third',
      score: 3,
      metadata: {
        id: 'tool:GetSourcePart',
        exposition: 'readonly',
        readOnlyHint: true,
      },
    },
    {
      text: 'writer first',
      score: 6,
      metadata: {
        id: 'tool:CreateClass',
        exposition: 'high',
        readOnlyHint: false,
      },
    },
    {
      text: 'writer second',
      score: 2,
      metadata: {
        id: 'tool:CreateTable',
        exposition: 'high',
        readOnlyHint: false,
      },
    },
  ];
  jest.spyOn(reader, 'query').mockResolvedValue({
    ok: true,
    value: rows.filter((row) => row.metadata.readOnlyHint),
  });
  jest.spyOn(writer, 'query').mockResolvedValue({
    ok: true,
    value: rows.filter((row) => !row.metadata.readOnlyHint),
  });
  const rag = new ExpositionFilteringRag(
    reader,
    writer,
    undefined,
    0,
    undefined,
    undefined,
    'off',
    'smart',
    2,
    1,
  );
  const selected = await rag.query(
    new TextOnlyEmbedding('class'),
    99,
    { ragFilter: { exposition: ['readonly', 'high'] } },
    new Set([
      'GetClass',
      'GetPackageContents',
      'GetSourcePart',
      'CreateClass',
      'CreateTable',
    ]),
  );
  if (!selected.ok) throw selected.error;
  expect(selected.value.map((row) => row.metadata.id)).toEqual([
    'tool:CreateClass',
    'tool:GetClass',
    'tool:GetPackageContents',
  ]);
});

it('offers only the tools served on the system type', () => {
  const names = (systemType: SapEnvironment) =>
    scriptCatalogue(systemType)
      .filter((entry) => servedOn(entry, systemType))
      .map(({ toolDefinition }) => toolDefinition.name);
  expect(names('onprem')).toContain('ActivateProgram');
  expect(names('cloud')).not.toContain('ActivateProgram');
  expect(names('cloud')).toContain('CreateClass');
  expect(names('legacy')).not.toContain('GetClass');
  expect(names('legacy')).not.toContain('CreateClass');
  expect(names('legacy')).toContain('WriteScript');
});

it('checks available_in even when the on-premise variant serves the tool', () => {
  for (const name of ['GetClass', 'CreateClass']) {
    const tool = entry(name);
    expect(servedOn(tool, 'onprem')).toBe(true);
    expect(servedOn(tool, 'cloud')).toBe(true);
    expect(servedOn(tool, 'legacy')).toBe(false);
    expect(servedOn(tool)).toBe(false);
  }
  expect(servedOn(entry('WriteScript'))).toBe(true);
});

it('cards for the installed script-callable catalogue are serializable', () => {
  for (const systemType of ['onprem', 'cloud'] as const) {
    const entries = scriptCatalogue(systemType).filter((entry) =>
      servedOn(entry, systemType),
    );
    const eligible = scriptToolCandidates(
      entries,
      new Set(entries.map(({ toolDefinition }) => toolDefinition.name)),
      () => true,
    );
    expect(eligible.length).toBeGreaterThan(0);
    for (const entry of eligible) {
      const card = buildToolCard(entry, systemType);
      const output =
        entry.toolDefinition.variants?.[systemType].outputSchema ??
        entry.toolDefinition.outputSchema;
      expect(card.name).toBe(entry.toolDefinition.name);
      expect(card.answer).not.toBe('');
      expect(card.structured).toEqual(
        output ? outputJsonSchema(output) : undefined,
      );
      expect(() => JSON.stringify(card)).not.toThrow();
    }
  }
});

it('does not discard the cards at the generic result-size boundary', () => {
  const result = {
    content: JSON.stringify([buildToolCard(entry('GetWhereUsed'))]),
  };
  expect(capToolResult(result, 1, 'FindTools')).toEqual({ result });
});

test('FindTools cards an external tool beside library tools, in rank order', async () => {
  const docs = {
    name: 'docs_search',
    description: 'Searches the docs. Returns hits.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to find.' },
        top: { type: 'integer', enum: [5, 10] },
      },
      required: ['query'],
    },
  };
  expect(buildScriptToolCard(docs)).toEqual({
    name: 'docs_search',
    summary: 'Searches the docs.',
    arguments: [
      {
        name: 'query',
        required: true,
        type: 'string',
        description: 'What to find.',
      },
      {
        name: 'top',
        required: false,
        type: 'integer',
        enum: [5, 10],
        description: '',
      },
    ],
    answer: expect.stringContaining('answer.content[0].text'),
  });
  const result = await callFindTools({ query: 'class docs' }, async () => [
    docs,
    entry('GetClass'),
  ]);
  expect(result.content?.[0]?.text).toBe(
    JSON.stringify([
      buildScriptToolCard(docs),
      buildToolCard(entry('GetClass')),
    ]),
  );
});

test('a tool schema FindTools cannot read gives a card without arguments', () => {
  expect(
    buildScriptToolCard({
      name: 'odd',
      description: 'Odd tool',
      inputSchema: { properties: 'none' },
    }).arguments,
  ).toEqual([]);
});

test('FindTools cards ranked tools a script reaches, never direct MCP tools', () => {
  const docs = { name: 'docs_search', description: '', inputSchema: {} };
  const mail = { name: 'user__mail__send', description: '', inputSchema: {} };
  const getClass = entry('GetClass');
  const row = (name: string, selection?: 'direct') => ({
    text: `Tool: ${name}`,
    metadata: { id: `tool:${name}`, name, ...(selection ? { selection } : {}) },
    score: 1,
  });
  expect(
    findToolsHits(
      [
        row('docs_search'),
        row('GetClass'),
        row('user__mail__send', 'direct'),
        row('rag_read'),
      ],
      new Map([['GetClass', getClass]]),
      new Map([
        ['docs_search', docs],
        ['user__mail__send', mail],
      ]),
    ),
  ).toEqual([docs, getClass]);
  // Without a worker tool search, library tools only.
  expect(
    findToolsHits(
      [row('docs_search'), row('GetClass')],
      new Map([['GetClass', getClass]]),
      undefined,
    ),
  ).toEqual([getClass]);
});
