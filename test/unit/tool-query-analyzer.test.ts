import {
  type ILlm,
  type IRag,
  LlmError,
  MODEL_CONTEXT_EXCEEDED,
  QueryEmbedding,
  TextOnlyEmbedding,
} from '@mcp-abap-adt/llm-agent';
import { DefaultRequestLogger } from '@mcp-abap-adt/llm-agent-libs';
import { ExpositionFilteringRag } from '../../srv/agent-manager';
import { deniedToolCount } from '../../srv/lib/access-restrictions';
import {
  createCallRegister,
  runWithAdmission,
} from '../../srv/lib/admission-scope';
import { SessionLlms, sessionLlms } from '../../srv/lib/session-llms';
import { ToolQueryAnalyzer } from '../../srv/lib/tool-query-analyzer';

const original = 'Створи домен для таблиці';
const translated = 'Create a domain for the table';
const llmWith = (chat: jest.Mock) => ({ chat }) as any;

describe('ToolQueryAnalyzer', () => {
  const subtasks = [
    { text: 'List objects of package Z_TEST', writes: false },
    { text: 'Read the source of table Z_TABLE', writes: false },
    { text: 'Update program Z_REPORT', writes: true },
  ];

  it('returns ordered action-specific subtasks in one cached classifier call', async () => {
    const chat = jest
      .fn<ReturnType<ILlm['chat']>, Parameters<ILlm['chat']>>()
      .mockResolvedValue({
        ok: true,
        value: {
          content: JSON.stringify({
            translation: translated,
            needsAbapSystem: true,
            writes: true,
            subtasks,
          }),
          finishReason: 'stop',
        },
      });
    const analyzer = new ToolQueryAnalyzer({ chat, streamChat: jest.fn() });
    for (let i = 0; i < 2; i++)
      expect(await analyzer.analyze(original)).toEqual({
        text: translated,
        needsAbapSystem: true,
        writes: true,
        subtasks,
      });
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it.each([
    undefined,
    null,
    [],
    'read table',
    [{ text: '', writes: false }],
    [{ text: 'Read table', writes: 'false' }],
    [{ text: 'Read table' }],
  ])(
    'preserves the translated step without subtasks for invalid subtasks %j',
    async (invalidSubtasks) => {
      const chat = jest
        .fn<ReturnType<ILlm['chat']>, Parameters<ILlm['chat']>>()
        .mockResolvedValue({
          ok: true,
          value: {
            content: JSON.stringify({
              translation: translated,
              needsAbapSystem: true,
              writes: true,
              subtasks: invalidSubtasks,
            }),
            finishReason: 'stop',
          },
        });
      const analyzer = new ToolQueryAnalyzer({ chat, streamChat: jest.fn() });
      expect(await analyzer.analyze(original)).toEqual({
        text: translated,
        needsAbapSystem: true,
        writes: true,
        subtasks: [],
      });
      await analyzer.analyze(original);
      expect(chat).toHaveBeenCalledTimes(1);
    },
  );

  it('discards subtasks when the step does not need a SAP system', async () => {
    const chat = jest
      .fn<ReturnType<ILlm['chat']>, Parameters<ILlm['chat']>>()
      .mockResolvedValue({
        ok: true,
        value: {
          content: JSON.stringify({
            translation: 'Hello',
            needsAbapSystem: false,
            writes: false,
            subtasks,
          }),
          finishReason: 'stop',
        },
      });
    expect(
      await new ToolQueryAnalyzer({ chat, streamChat: jest.fn() }).analyze(
        'Hello',
      ),
    ).toEqual({
      text: 'Hello',
      needsAbapSystem: false,
      writes: false,
      subtasks: [],
    });
  });
  it('shares a terminal context failure and clears the settled lookup', async () => {
    const chat = jest.fn<ReturnType<ILlm['chat']>, Parameters<ILlm['chat']>>();
    chat
      .mockResolvedValueOnce({
        ok: false,
        error: new LlmError('private context', MODEL_CONTEXT_EXCEEDED),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          content: JSON.stringify({
            translation: translated,
            needsAbapSystem: true,
            writes: true,
          }),
          finishReason: 'stop',
        },
      });
    const analyzer = new ToolQueryAnalyzer({ chat, async *streamChat() {} });
    const first = analyzer.analyze(original);
    const second = analyzer.analyze(original);
    const failure = {
      code: MODEL_CONTEXT_EXCEEDED,
      message: 'Запит перевищує контекст моделі',
    };
    await Promise.all([
      expect(first).rejects.toMatchObject(failure),
      expect(second).rejects.toMatchObject(failure),
    ]);
    expect(chat).toHaveBeenCalledTimes(1);
    await expect(analyzer.analyze(original)).resolves.toMatchObject({
      text: translated,
    });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('constructs the classifier LLM only when needed and reuses it', async () => {
    const chat = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        content: JSON.stringify({
          translation: translated,
          writes: false,
          needsAbapSystem: true,
        }),
      },
    });
    const factory = jest.fn().mockResolvedValue(llmWith(chat));
    const translator = new ToolQueryAnalyzer(factory);
    expect(factory).not.toHaveBeenCalled();
    await translator.analyze('Create a domain');
    expect(factory).toHaveBeenCalledTimes(1);
    await translator.analyze(original);
    await translator.analyze(`${original}?`);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledTimes(3);
  });

  it('sends the full supplied conversation to the classifier', async () => {
    const chat = jest.fn().mockResolvedValue({ ok: false });
    const history = Array.from({ length: 8 }, (_, index) => ({
      role: 'assistant' as const,
      content: `${'x'.repeat(750)} tail-${index}`,
    }));
    await new ToolQueryAnalyzer(llmWith(chat)).analyze('do the same', history);
    expect(chat.mock.calls[0][0][1].content).toContain(JSON.stringify(history));
  });

  it('skips requests shorter than three characters', async () => {
    const chat = jest.fn();
    expect(await new ToolQueryAnalyzer(llmWith(chat)).analyze('hi')).toEqual({
      text: 'hi',
      needsAbapSystem: true,
    });
    expect(chat).not.toHaveBeenCalled();
  });

  it.each([
    'abc',
    'Zeige die Felder der Tabelle MARA',
    'pokazhy polya tablytsi MARA',
  ])('uses the single model call translation for %s', async (text) => {
    const chat = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        content: JSON.stringify({
          translation: translated,
          writes: false,
          needsAbapSystem: true,
        }),
      },
    });
    expect(await new ToolQueryAnalyzer(llmWith(chat)).analyze(text)).toEqual({
      text: translated,
      writes: false,
      needsAbapSystem: true,
      subtasks: [],
    });
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('trims and caches translations, sharing concurrent calls', async () => {
    const chat = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        content: JSON.stringify({
          translation: ` ${translated} `,
          writes: false,
          needsAbapSystem: true,
        }),
      },
    });
    const translator = new ToolQueryAnalyzer(llmWith(chat));
    expect(
      await Promise.all([
        translator.analyze(original),
        translator.analyze(original),
      ]),
    ).toEqual([
      {
        text: translated,
        needsAbapSystem: true,
        writes: false,
        subtasks: [],
      },
      {
        text: translated,
        needsAbapSystem: true,
        writes: false,
        subtasks: [],
      },
    ]);
    expect(await translator.analyze(original)).toEqual({
      text: translated,
      writes: false,
      needsAbapSystem: true,
      subtasks: [],
    });
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it.each(['throw', 'error', 'empty'])(
    'falls back to original text on %s',
    async (kind) => {
      const chat =
        kind === 'throw'
          ? jest.fn().mockRejectedValue(new Error('offline'))
          : jest
              .fn()
              .mockResolvedValue(
                kind === 'error'
                  ? { ok: false, error: new Error('offline') }
                  : { ok: true, value: { content: '  ' } },
              );
      expect(
        await new ToolQueryAnalyzer(llmWith(chat)).analyze(original),
      ).toEqual({ text: original, needsAbapSystem: true });
    },
  );

  it('does not cache a failed translation: the next query tries again', async () => {
    const chat = jest
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        ok: true,
        value: {
          content: JSON.stringify({
            translation: translated,
            writes: false,
            needsAbapSystem: true,
          }),
        },
      });
    const translator = new ToolQueryAnalyzer(llmWith(chat));
    expect(await translator.analyze(original)).toEqual({
      text: original,
      needsAbapSystem: true,
    });
    expect(await translator.analyze(original)).toEqual({
      text: translated,
      writes: false,
      needsAbapSystem: true,
      subtasks: [],
    });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('asks a failed LLM factory again on the next query', async () => {
    const chat = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        content: JSON.stringify({
          translation: translated,
          writes: false,
          needsAbapSystem: true,
        }),
      },
    });
    const factory = jest
      .fn()
      .mockRejectedValueOnce(new Error('no credentials yet'))
      .mockResolvedValue(llmWith(chat));
    const translator = new ToolQueryAnalyzer(factory);
    expect(await translator.analyze(original)).toEqual({
      text: original,
      needsAbapSystem: true,
    });
    expect(await translator.analyze(original)).toEqual({
      text: translated,
      writes: false,
      needsAbapSystem: true,
      subtasks: [],
    });
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used translation after 500 entries', async () => {
    const chat = jest.fn().mockResolvedValue({
      ok: true,
      value: {
        content: JSON.stringify({
          translation: translated,
          writes: false,
          needsAbapSystem: true,
        }),
      },
    });
    const translator = new ToolQueryAnalyzer(llmWith(chat));
    for (let i = 0; i < 500; i++) await translator.analyze(`${original}${i}`);
    await translator.analyze(`${original}0`);
    await translator.analyze(`${original}500`);
    await translator.analyze(`${original}0`);
    expect(chat).toHaveBeenCalledTimes(501);
    await translator.analyze(`${original}1`);
    expect(chat).toHaveBeenCalledTimes(502);
  });
});

describe('tool-only query translation', () => {
  const store = () => ({
    query: jest.fn().mockResolvedValue({ ok: true, value: [] }),
  });

  it.each([
    {
      kind: 'whole query',
      subtasks: undefined,
      texts: [translated],
      readerK: 5,
      writerK: 2,
    },
    {
      kind: 'subtasks',
      subtasks: [
        { text: 'Read the table', writes: false },
        { text: 'Create the domain', writes: true },
      ],
      texts: ['Read the table', 'Create the domain'],
      readerK: 2,
      writerK: 1,
    },
  ])(
    'searches reader and writer collections at $kind depth',
    async ({ subtasks, texts, readerK, writerK }) => {
      const corpus = () => ({
        query: jest
          .fn<ReturnType<IRag['query']>, Parameters<IRag['query']>>()
          .mockResolvedValue({ ok: true, value: [] }),
        healthCheck: async () => ({ ok: true as const, value: undefined }),
        getById: async () => ({ ok: true as const, value: null }),
      });
      const reader = corpus();
      const writer = corpus();
      const chat = jest.fn().mockResolvedValue({
        ok: true,
        value: {
          content: JSON.stringify({
            translation: translated,
            needsAbapSystem: true,
            writes: true,
            subtasks,
          }),
        },
      });
      const rag = new ExpositionFilteringRag(
        reader,
        writer,
        undefined,
        0,
        new ToolQueryAnalyzer({ chat, streamChat: jest.fn() }),
        undefined,
        'classifier',
        'smart',
        5,
        2,
        'step-kind',
        'in-memory',
        undefined,
        2,
        1,
      );
      const result = await rag.query(new TextOnlyEmbedding(original), 10, {
        ragFilter: { exposition: ['high'] },
      });
      expect(result.ok).toBe(true);
      for (const [backend, k] of [
        [reader, readerK],
        [writer, writerK],
      ] as const) {
        expect(
          backend.query.mock.calls.map(([embedding, depth]) => [
            embedding.text,
            depth,
          ]),
        ).toEqual(texts.map((text) => [text, k * 3 + deniedToolCount()]));
      }
    },
  );

  it.each([false, true])(
    'translates every tool collection and preserves history and collection text (embedder: %s)',
    async (vectors) => {
      const reader = store();
      const writer = store();
      const skills = store();
      const history = store();
      const collection = store();
      const chat = jest.fn().mockResolvedValue({
        ok: true,
        value: {
          content: JSON.stringify({
            translation: translated,
            writes: false,
            needsAbapSystem: true,
          }),
        },
      });
      const embedder = {
        embedQuery: jest.fn().mockResolvedValue({ vector: [1] }),
      };
      const rag = new ExpositionFilteringRag(
        reader as any,
        writer as any,
        skills as any,
        3,
        new ToolQueryAnalyzer(llmWith(chat)),
        vectors ? embedder : undefined,
      );
      const embedding = new TextOnlyEmbedding(original);
      await Promise.all([
        rag.query(embedding, 10, { ragFilter: { exposition: ['high'] } }),
        history.query(embedding),
        collection.query(embedding),
      ]);
      for (const backend of [reader, writer, skills]) {
        const searched = backend.query.mock.calls[0][0];
        expect(searched.text).toBe(translated);
        expect(searched).toBeInstanceOf(
          vectors ? QueryEmbedding : TextOnlyEmbedding,
        );
        if (vectors) expect(await searched.toVector()).toEqual([1]);
      }
      expect(embedding.text).toBe(original);
      expect(history.query.mock.calls[0][0].text).toBe(original);
      expect(collection.query.mock.calls[0][0].text).toBe(original);
      expect(embedder.embedQuery).toHaveBeenCalledTimes(vectors ? 1 : 0);
    },
  );
});

describe('analyzer cancellation', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  it.each(['factory', 'chat'])(
    'waits beyond old deadline during %s until cancelled',
    async (stage) => {
      const chat = jest.fn(
        (_messages?: any, _tools?: any, _options?: any) =>
          new Promise<any>(() => {}),
      );
      const factory = jest.fn(() =>
        stage === 'factory'
          ? new Promise<any>(() => {})
          : Promise.resolve(llmWith(chat)),
      );
      const analyzer = new ToolQueryAnalyzer(factory, 4000);
      for (let attempt = 0; attempt < 2; attempt++) {
        const controller = new AbortController();
        const pending = analyzer.analyze('original request', [], {
          signal: controller.signal,
        });
        let settled = false;
        void pending.then(() => {
          settled = true;
        });
        await jest.advanceTimersByTimeAsync(3999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(10_000);
        expect(settled).toBe(false);
        controller.abort();
        expect(await pending).toEqual({
          text: 'original request',
          needsAbapSystem: true,
        });
        expect((analyzer as any).pending.size).toBe(0);
      }
      expect(factory).toHaveBeenCalledTimes(2);
      if (stage === 'chat') {
        expect(chat).toHaveBeenCalledTimes(2);
        expect(chat.mock.calls[0][2].signal.aborted).toBe(true);
      }
    },
  );
  it('drains admission on caller abort when chat ignores abort', async () => {
    const chat = jest.fn(() => new Promise<any>(() => {}));
    const analyzer = new ToolQueryAnalyzer(llmWith(chat), 4000);
    const admission = createCallRegister();
    const controller = new AbortController();
    const pending = runWithAdmission(admission, () =>
      analyzer.analyze(original, [], { signal: controller.signal }),
    );
    let drained = false;
    const drain = admission.drain().then(() => {
      drained = true;
    });
    await jest.advanceTimersByTimeAsync(3999);
    expect(drained).toBe(false);
    expect(admission.outstanding).toBe(1);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(drained).toBe(false);
    controller.abort();
    expect(await pending).toEqual({ text: original, needsAbapSystem: true });
    await drain;
    expect(admission.outstanding).toBe(0);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])(
    'isolates abort of waiter %s from shared work',
    async (index) => {
      let complete!: (value: any) => void;
      const chat = jest.fn(
        () =>
          new Promise<any>((resolve) => {
            complete = resolve;
          }),
      );
      const analyzer = new ToolQueryAnalyzer(llmWith(chat));
      const controllers = [new AbortController(), new AbortController()];
      const requests = controllers.map((controller) =>
        analyzer.analyze(original, [], {
          signal: controller.signal,
        }),
      );
      await jest.advanceTimersByTimeAsync(0);
      controllers[index].abort();
      expect(await requests[index]).toEqual({
        text: original,
        needsAbapSystem: true,
      });
      complete({
        ok: true,
        value: {
          content: JSON.stringify({
            translation: translated,
            writes: false,
            needsAbapSystem: false,
          }),
        },
      });
      expect(await requests[1 - index]).toEqual({
        text: translated,
        writes: false,
        needsAbapSystem: false,
        subtasks: [],
      });
      expect(chat).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each(['factory', 'chat'])(
    'settles external abort during %s',
    async (stage) => {
      const chat = jest.fn(
        (_messages?: any, _tools?: any, _options?: any) =>
          new Promise<any>(() => {}),
      );
      const factory = jest.fn(() =>
        stage === 'factory'
          ? new Promise<any>(() => {})
          : Promise.resolve(llmWith(chat)),
      );
      const analyzer = new ToolQueryAnalyzer(factory);
      const controller = new AbortController();
      const pending = analyzer.analyze('original request', [], {
        signal: controller.signal,
      });
      await jest.advanceTimersByTimeAsync(0);
      controller.abort();
      expect(await pending).toEqual({
        text: 'original request',
        needsAbapSystem: true,
      });
      // The last caller leaving aborts the shared work.
      expect((analyzer as any).pending.size).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
      if (stage === 'chat')
        expect(chat.mock.calls[0][2].signal.aborted).toBe(true);
    },
  );
});

test('a session waiting on a 429 retry does not hold another session query', async () => {
  const a = new SessionLlms();
  const b = new SessionLlms();
  let release!: () => void;
  const retryAfter = new Promise<void>((resolve) => {
    release = resolve;
  });
  const scopes: Array<string | undefined> = [];
  const chat = jest.fn(async () => {
    const scope = sessionLlms.getStore()?.quotaScope;
    scopes.push(scope);
    if (scope === a.quotaScope) await retryAfter;
    return {
      ok: true,
      value: {
        content: JSON.stringify({
          translation: 'Read table',
          writes: false,
          needsAbapSystem: true,
        }),
      },
    };
  });
  const analyzer = new ToolQueryAnalyzer(llmWith(chat));
  const first = a.run(() => analyzer.analyze('Read table'));
  try {
    await expect(b.run(() => analyzer.analyze('Read table'))).resolves.toEqual({
      text: 'Read table',
      writes: false,
      needsAbapSystem: true,
      subtasks: [],
    });
    expect(scopes).toEqual([a.quotaScope, b.quotaScope]);
    await analyzer.analyze('Read table');
    expect(scopes).toHaveLength(3);
  } finally {
    release();
    await first;
  }
});

describe('ToolQueryAnalyzer spend in the request summary', () => {
  const analysis = JSON.stringify({
    translation: translated,
    needsAbapSystem: true,
    writes: false,
  });

  it('logs the analysis per model to the request logger of the call', async () => {
    const chat = jest
      .fn<ReturnType<ILlm['chat']>, Parameters<ILlm['chat']>>()
      .mockResolvedValue({
        ok: true,
        value: {
          content: analysis,
          finishReason: 'stop',
          usageByModel: {
            'model-a': {
              promptTokens: 10,
              completionTokens: 2,
              totalTokens: 12,
              requests: 1,
            },
            'model-b': {
              promptTokens: 4,
              completionTokens: 1,
              totalTokens: 5,
              requests: 1,
            },
          },
        },
      });
    const requestLogger = new DefaultRequestLogger();
    requestLogger.startRequest('trace-a');
    await new ToolQueryAnalyzer({ chat, streamChat: jest.fn() }).analyze(
      original,
      [],
      { requestLogger, trace: { traceId: 'trace-a' } },
    );
    const summary = requestLogger.getSummary('trace-a');
    expect(summary.byModel).toEqual({
      'model-a': expect.objectContaining({ totalTokens: 12, requests: 1 }),
      'model-b': expect.objectContaining({ totalTokens: 5, requests: 1 }),
    });
    expect(summary.byComponent).toEqual({
      classifier: expect.objectContaining({ totalTokens: 17, requests: 2 }),
    });
  });

  it('logs a translation under the model of the LLM when the answer names none', async () => {
    const chat = jest
      .fn<ReturnType<ILlm['chat']>, Parameters<ILlm['chat']>>()
      .mockResolvedValue({
        ok: true,
        value: {
          content: translated,
          finishReason: 'stop',
          usage: { promptTokens: 6, completionTokens: 3, totalTokens: 9 },
        },
      });
    const requestLogger = new DefaultRequestLogger();
    requestLogger.startRequest('trace-t');
    await new ToolQueryAnalyzer({
      chat,
      streamChat: jest.fn(),
      model: 'model-t',
    }).analyze(original, [], {
      requestLogger,
      trace: { traceId: 'trace-t' },
      translationOnly: true,
    });
    const summary = requestLogger.getSummary('trace-t');
    expect(summary.byModel).toEqual({
      'model-t': expect.objectContaining({ totalTokens: 9, requests: 1 }),
    });
    expect(Object.keys(summary.byComponent)).toEqual(['translate']);
  });
});
