import {
  type IQueryEmbedding,
  type IRag,
  type RagResult,
  TextOnlyEmbedding,
} from '@mcp-abap-adt/llm-agent';
import { ExpositionFilteringRag } from '../../srv/agent-manager';
import { stateToolNames } from '../../srv/lib/state-tool-names';
import { ToolQueryAnalyzer } from '../../srv/lib/tool-query-analyzer';

it('selects per action, merges by first occurrence and searches skills on the whole step', async () => {
  const step =
    'List package Z_TEST, read its tables and update program Z_REPORT';
  const subtasks = [
    { text: 'List objects of package Z_TEST', writes: false },
    { text: 'Read source of tables in package Z_TEST', writes: false },
    { text: 'Update program Z_REPORT', writes: true },
  ];
  const chat = jest.fn().mockResolvedValue({
    ok: true,
    value: {
      content: JSON.stringify({
        translation: step,
        needsAbapSystem: true,
        writes: true,
        subtasks,
      }),
    },
  });
  const row = (
    name: string,
    score: number,
    readOnlyHint: boolean,
  ): RagResult => ({
    text: name,
    score,
    metadata: {
      id: `tool:${name}`,
      exposition: readOnlyHint ? 'readonly' : 'high',
      readOnlyHint,
    },
  });
  const reader = jest.fn(async (query: IQueryEmbedding, _k: number) => ({
    ok: true as const,
    value:
      query.text === subtasks[0].text
        ? [
            row('GetPackageContents', 0.7, true),
            row('GetPackageTree', 0.6, true),
            row('GetClass', 0.5, true),
          ]
        : query.text === subtasks[1].text
          ? [
              row('GetTable', 0.99, true),
              row('GetPackageContents', 0.95, true),
              row('GetClass', 0.9, true),
            ]
          : [row('GetClass', 1, true)],
  }));
  const writer = jest.fn(async (_query: IQueryEmbedding, _k: number) => ({
    ok: true as const,
    value: [
      row('UpdateProgram', 0.99, false),
      row('CreateDomain', 0.98, false),
    ],
  }));
  const skills = jest.fn(async (_query: IQueryEmbedding, _k: number) => ({
    ok: true as const,
    value: [{ text: 'Skill', score: 0.9, metadata: { id: 'skill:read' } }],
  }));
  const rag = new ExpositionFilteringRag(
    { ...innerWith([]), query: reader },
    { ...innerWith([]), query: writer },
    { ...innerWith([]), query: skills },
    3,
    new ToolQueryAnalyzer({ chat, streamChat: jest.fn() }),
  );
  const result = await rag.query(new TextOnlyEmbedding(step), 10, {
    ragFilter: { exposition: ['readonly', 'high'] },
  });
  if (!result.ok) throw result.error;
  const ids = result.value.map((r) => r.metadata.id);
  const seeds = [
    'tool:GetPackageContents',
    'tool:GetPackageTree',
    'tool:GetTable',
    'tool:UpdateProgram',
  ];
  expect(ids.filter((id) => seeds.includes(String(id)))).toEqual(seeds);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).not.toContain('tool:GetClass');
  expect(ids).not.toContain('tool:CreateDomain');
  expect(ids).toContain('tool:CreateProgram'); // existing writer expansion
  expect(ids).toContain('skill:read');
  expect(reader.mock.calls.map(([query]) => query.text)).toEqual(
    subtasks.map(({ text }) => text),
  );
  expect(writer.mock.calls.map(([query]) => query.text)).toEqual(
    subtasks.map(({ text }) => text),
  );
  expect(skills.mock.calls.map(([query]) => query.text)).toEqual([step]);
  expect(chat).toHaveBeenCalledTimes(1);
  reader.mockClear();
  writer.mockClear();
  skills.mockClear();
  const scriptResult = await rag.query(
    new TextOnlyEmbedding(step),
    10,
    {
      ragFilter: { exposition: ['readonly', 'high'] },
    },
    new Set(['UpdateProgram', 'CreateDomain']),
  );
  if (!scriptResult.ok) throw scriptResult.error;
  expect(scriptResult.value.map((r) => r.metadata.id)).toEqual([
    'tool:UpdateProgram',
    'tool:CreateDomain',
  ]);
  expect(reader.mock.calls.map(([query]) => query.text)).toEqual([step]);
  expect(writer.mock.calls.map(([query]) => query.text)).toEqual([step]);
  expect(skills).not.toHaveBeenCalled();
  expect(chat).toHaveBeenCalledTimes(1);
});

type Row = Omit<RagResult, 'text'>;
const embedding = new TextOnlyEmbedding('test');

function innerWith(rows: Row[]): IRag {
  return {
    query: async () => ({
      ok: true as const,
      value: rows.map((row) => ({ text: '', ...row })),
    }),
    getById: async () => ({ ok: true, value: null }),
    healthCheck: async () => ({ ok: true, value: undefined }),
    writer: () => undefined,
  };
}

it('keeps whole-step skill retrieval separate when reader tools and skills share a store', async () => {
  const step = 'List package Z_TEST and read its tables';
  const subtasks = [
    { text: 'List objects of package Z_TEST', writes: false },
    { text: 'Read source of tables in package Z_TEST', writes: false },
  ];
  const chat = jest.fn().mockResolvedValue({
    ok: true,
    value: {
      content: JSON.stringify({
        translation: step,
        needsAbapSystem: true,
        writes: false,
        subtasks,
      }),
    },
  });
  const query = jest.fn(async (embedding: IQueryEmbedding) => {
    const whole = embedding.text === step;
    const name = whole
      ? 'GetClass'
      : embedding.text === subtasks[0].text
        ? 'GetPackageContents'
        : 'GetTable';
    return {
      ok: true as const,
      value: [
        {
          text: name,
          score: 0.9,
          metadata: {
            id: `tool:${name}`,
            exposition: 'readonly',
            readOnlyHint: true,
          },
        },
        {
          text: 'Skill',
          score: 1,
          metadata: { id: whole ? 'skill:whole-step' : 'skill:subtask-only' },
        },
      ],
    };
  });
  const rag = new ExpositionFilteringRag(
    { ...innerWith([]), query },
    undefined,
    undefined,
    3,
    new ToolQueryAnalyzer({ chat, streamChat: jest.fn() }),
  );
  const result = await rag.query(new TextOnlyEmbedding(step), 10, {
    ragFilter: { exposition: ['readonly'] },
  });
  if (!result.ok) throw result.error;
  const ids = result.value.map((r) => r.metadata.id);
  expect(ids).toEqual(
    expect.arrayContaining([
      'tool:GetPackageContents',
      'tool:GetTable',
      'skill:whole-step',
    ]),
  );
  expect(ids).not.toContain('tool:GetClass');
  expect(ids).not.toContain('skill:subtask-only');
  expect(query.mock.calls.map(([embedding]) => embedding.text)).toEqual([
    ...subtasks.map(({ text }) => text),
    step,
  ]);
});

describe('ExpositionFilteringRag exposition filter', () => {
  const rows: Row[] = [
    { score: 0.9, metadata: { id: 'tool:CreateDomain', exposition: 'high' } },
    { score: 0.8, metadata: { id: 'tool:GetPackageContents' } }, // untagged tool
    { score: 0.75, metadata: { id: 'skill:creating-domain' } }, // write skill → high
    { score: 0.7, metadata: { id: 'skill:some-consumer-skill' } }, // untagged skill
  ];

  it('keeps an UNtagged skill regardless of role (instructions default)', async () => {
    const rag = new ExpositionFilteringRag(innerWith(rows));
    const res = await rag.query(embedding, 10, {
      ragFilter: { exposition: ['readonly', 'search'] },
    });
    if (!res.ok) throw new Error('query failed');
    const ids = res.value.map((r) => r.metadata.id);
    expect(ids).toContain('skill:some-consumer-skill');
  });

  it('keeps a WRITE skill for a read-only caller, but not its tool', async () => {
    // Skills are NOT governed by roles: a skill is instruction text and grants
    // nothing. The TOOL it describes is what the role gates, and the call is
    // refused by assertToolAllowed — so the executor gets a real error to
    // report rather than silently narrating a create it never performed.
    const rag = new ExpositionFilteringRag(innerWith(rows));
    const res = await rag.query(embedding, 10, {
      ragFilter: { exposition: ['readonly', 'search', 'system'] },
    });
    if (!res.ok) throw new Error('query failed');
    const ids = res.value.map((r) => r.metadata.id);
    expect(ids).toContain('skill:creating-domain');
    expect(ids).not.toContain('tool:CreateDomain');
  });

  it('keeps a WRITE skill for a role that has its exposition', async () => {
    const rag = new ExpositionFilteringRag(innerWith(rows));
    const res = await rag.query(embedding, 10, {
      ragFilter: { exposition: ['readonly', 'search', 'system', 'high'] },
    });
    if (!res.ok) throw new Error('query failed');
    const ids = res.value.map((r) => r.metadata.id);
    expect(ids).toContain('skill:creating-domain');
    expect(ids).toContain('tool:CreateDomain');
  });

  it('still drops an untagged TOOL when a role filter is active', async () => {
    const rag = new ExpositionFilteringRag(innerWith(rows));
    const res = await rag.query(embedding, 10, {
      ragFilter: { exposition: ['high'] },
    });
    if (!res.ok) throw new Error('query failed');
    const ids = res.value.map((r) => r.metadata.id);
    expect(ids).not.toContain('tool:GetPackageContents');
    expect(ids).toContain('tool:CreateDomain');
  });

  it('falls back to reader level when no role filter reaches it', async () => {
    // Measured on staging: some pipeline steps search without a role filter,
    // and this used to return everything — CreateDomain included — to a reader.
    // Unknown caller now means the least privilege, not all of it.
    const rag = new ExpositionFilteringRag(innerWith(rows));
    const res = await rag.query(embedding, 10, {});
    if (!res.ok) throw new Error('query failed');
    const ids = res.value.map((r) => r.metadata.id);
    expect(ids).not.toContain('tool:CreateDomain');
    expect(ids).toContain('skill:creating-domain'); // skills are not role-gated
  });
});

describe('ExpositionFilteringRag — skill K cap (LLM_AGENT_SKILL_RAG_K, default 3)', () => {
  // 2 tools + 5 skills, score-descending. The inner double ignores k and returns
  // these verbatim, so the cap logic is what's under test.
  const many: Row[] = [
    {
      score: 0.99,
      metadata: {
        id: 'tool:GetPackageContents',
        exposition: 'high',
        readOnlyHint: true,
      },
    },
    { score: 0.98, metadata: { id: 'skill:s1' } },
    { score: 0.97, metadata: { id: 'skill:s2' } },
    { score: 0.96, metadata: { id: 'skill:s3' } },
    { score: 0.95, metadata: { id: 'skill:s4' } },
    { score: 0.94, metadata: { id: 'skill:s5' } },
    {
      score: 0.93,
      metadata: {
        id: 'tool:GetPackageTree',
        exposition: 'high',
        readOnlyHint: true,
      },
    },
  ];
  const count = (ids: RagResult['metadata']['id'][], pfx: string) =>
    ids.filter((i) => typeof i === 'string' && i.startsWith(pfx)).length;

  it('caps skills at 3 while tools keep their full budget (role filter active)', async () => {
    const rag = new ExpositionFilteringRag(innerWith(many));
    const res = await rag.query(embedding, 10, {
      ragFilter: { exposition: ['high'] },
    });
    if (!res.ok) throw new Error('query failed');
    const ids = res.value.map((r) => r.metadata.id);
    expect(count(ids, 'skill:')).toBe(3); // 5 offered → capped to 3
    expect(count(ids, 'tool:')).toBe(2); // both tools survive
    expect(ids).toContain('skill:s1'); // top-scored skills kept
    expect(ids).not.toContain('skill:s5'); // lowest dropped
  });

  it('takes the cap it is given (config.agent.skillRagK)', async () => {
    const one = new ExpositionFilteringRag(
      innerWith(many),
      undefined,
      undefined,
      1,
    );
    const r1 = await one.query(embedding, 10, {
      ragFilter: { exposition: ['high'] },
    });
    if (!r1.ok) throw new Error('query failed');
    expect(
      count(
        r1.value.map((r) => r.metadata.id),
        'skill:',
      ),
    ).toBe(1);

    const none = new ExpositionFilteringRag(
      innerWith(many),
      undefined,
      undefined,
      0,
    );
    const r0 = await none.query(embedding, 10, {
      ragFilter: { exposition: ['high'] },
    });
    if (!r0.ok) throw new Error('query failed');
    expect(
      count(
        r0.value.map((r) => r.metadata.id),
        'skill:',
      ),
    ).toBe(0);
  });

  it('caps skills when no role filter reaches it, and drops write tools', async () => {
    const rag = new ExpositionFilteringRag(innerWith(many));
    const res = await rag.query(embedding, 10, {});
    if (!res.ok) throw new Error('query failed');
    const ids = res.value.map((r) => r.metadata.id);
    expect(count(ids, 'skill:')).toBe(3);
    // Both fixture tools are `high`; an unknown caller gets reader level.
    expect(
      ids
        .filter((id) => typeof id === 'string' && id.startsWith('tool:'))
        .sort(),
    ).toEqual(
      [...stateToolNames(), 'FindTools'].map((name) => `tool:${name}`).sort(),
    );
  });

  it('recovers a tool ranked below k*3 when many skills outrank it', async () => {
    // 18 skills all outrank a single tool. With k=5 a fixed k*3=15 over-fetch would
    // stop before the tool and starve it; the over-fetch adds the known skill count,
    // so the tool is still reached. An inner double that RESPECTS the requested K.
    const rows: Row[] = [
      ...Array.from({ length: 18 }, (_v, i) => ({
        score: 0.99 - i * 0.001,
        metadata: { id: `skill:s${i}` },
      })),
      { score: 0.5, metadata: { id: 'tool:CreateDomain', exposition: 'high' } },
    ];
    const kRespectingInner: IRag = {
      ...innerWith(rows),
      query: async (_e, reqK) => ({
        ok: true as const,
        value: rows.slice(0, reqK).map((row) => ({ text: '', ...row })),
      }),
      writer: () => ({
        upsertRaw: async () => ({ ok: true as const, value: undefined }),
        deleteByIdRaw: async () => ({ ok: true as const, value: true }),
      }),
    };
    const rag = new ExpositionFilteringRag(kRespectingInner);
    // Populate the store's known-skill-count via the writer (as the builder does).
    const w = rag.writer();
    if (!w) throw new Error('no writer');
    for (let i = 0; i < 18; i++) await w.upsertRaw(`skill:s${i}`, 't', {});

    const res = await rag.query(embedding, 5, {
      ragFilter: { exposition: ['high'] },
    });
    if (!res.ok) throw new Error('query failed');
    const ids = res.value.map((r) => r.metadata.id);
    expect(ids).toContain('tool:CreateDomain'); // recovered despite ranking below k*3
    expect(count(ids, 'skill:')).toBe(3); // still capped
  });
});

describe('ExpositionFilteringRag writer — skill re-vectorization dedup', () => {
  function recordingInner() {
    const upserts: string[] = [];
    const backend = {
      upsertRaw: async (id: string) => {
        upserts.push(id);
        return { ok: true as const, value: undefined };
      },
      deleteByIdRaw: async () => ({ ok: true as const, value: true }),
    };
    return {
      upserts,
      rag: {
        ...innerWith([]),
        writer: () => backend,
      },
    };
  }

  it('embeds a skill id once and skips the re-upsert (per shared store)', async () => {
    const { upserts, rag } = recordingInner();
    const store = new ExpositionFilteringRag(rag);
    const w = store.writer();
    if (!w) throw new Error('no writer');
    // Simulate build() upserting the same skill on two destination builds.
    await w.upsertRaw('skill:creating-draft-table', 'Skill: …', {});
    await w.upsertRaw('skill:creating-draft-table', 'Skill: …', {});
    expect(upserts).toEqual(['skill:creating-draft-table']); // second is a no-op
  });

  it('does NOT dedup non-skill (tool) upserts', async () => {
    const { upserts, rag } = recordingInner();
    const store = new ExpositionFilteringRag(rag);
    const w = store.writer();
    if (!w) throw new Error('no writer');
    await w.upsertRaw('tool:CreateDomain', 'x', {});
    await w.upsertRaw('tool:CreateDomain', 'x', {});
    expect(upserts).toEqual(['tool:CreateDomain', 'tool:CreateDomain']);
  });

  it('re-vectorizes a skill after it is deleted (edited-skill path)', async () => {
    const { upserts, rag } = recordingInner();
    const store = new ExpositionFilteringRag(rag);
    const w = store.writer();
    if (!w) throw new Error('no writer');
    await w.upsertRaw('skill:s', 'v1', {});
    await w.deleteByIdRaw('skill:s');
    await w.upsertRaw('skill:s', 'v2', {});
    expect(upserts).toEqual(['skill:s', 'skill:s']);
  });
});
