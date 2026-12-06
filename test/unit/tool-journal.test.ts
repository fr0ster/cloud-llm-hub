import type { IMcpClient } from '@mcp-abap-adt/llm-agent';
import { runWithDialogueRagTools } from '../../srv/lib/dialogue-rag-scope';
import { RecordingMcpClient } from '../../srv/lib/recording-mcp-client';
import {
  type JournalEntry,
  journalOutcome,
  journalTargets,
  writeActions,
} from '../../srv/lib/tool-journal';

const taskXml =
  '<?xml version="1.0"?><tm:root xmlns:tm="http://www.sap.com/cts/adt/tm" tm:number="DEVK900007"/>';

function sapWrite(
  name: string,
  content: JournalEntry['result']['content'],
  isError = false,
): JournalEntry {
  return {
    call: { id: 'write', name, arguments: { transport_number: 'DEVK900001' } },
    result: { content, isError },
    answered: true,
    write: true,
    system: 'sap',
  };
}

test.each([
  ['CLAS/OC', 'class'],
  ['INTF/OI', 'interface'],
  ['PROG/P', 'program'],
  ['PROG/I', 'include'],
  ['FUGR/F', 'functionGroup'],
  ['FUGR/FF', 'functionModule'],
])('identifies an UpdateSourcePart target for %s', (objectType, type) => {
  const entry = sapWrite('UpdateSourcePart', {
    include: '/sap/bc/adt/source/main',
    source_hash: 'new-hash',
    edits: [{ first_line: 1, last_line: 2 }],
  });
  entry.call.arguments = {
    object_type: objectType,
    object_name: 'ZOBJECT',
    ...(objectType === 'FUGR/FF' ? { function_group: 'ZGROUP' } : {}),
  };
  const targets = [
    {
      type,
      name: 'ZOBJECT',
      ...(objectType === 'FUGR/FF' ? { function_group: 'ZGROUP' } : {}),
    },
  ];
  expect(journalTargets(entry)).toEqual(targets);
  expect(writeActions([entry])).toContain(
    `"operation":"UpdateSourcePart","targets":${JSON.stringify(targets)}`,
  );
});

test('records the requested source-part target even when the write is refused', () => {
  const entry = sapWrite(
    'UpdateSourcePart',
    {
      kind: 'refusal',
      code: 'include_not_member',
    },
    true,
  );
  entry.call.arguments = {
    object_type: 'CLAS/OC',
    object_name: 'ZCL_TEST',
  };
  expect(journalTargets(entry)).toEqual([{ type: 'class', name: 'ZCL_TEST' }]);
  expect(journalOutcome(entry)).toBe('failed');
});

test('identifies read targets for source parts and tools without a named SAP object', () => {
  const sourcePart = sapWrite('GetSourcePart', 'source text');
  sourcePart.write = false;
  sourcePart.call.arguments = {
    object_type: 'CLAS/OC',
    object_name: 'ZCL_TEST',
  };
  expect(journalTargets(sourcePart)).toEqual([
    { type: 'class', name: 'ZCL_TEST' },
  ]);
  const query = sapWrite('GetSqlQuery', {
    rows: [{ value: 'private result' }],
  });
  query.write = false;
  query.call.arguments = { sql: 'SELECT value FROM ZTABLE' };
  expect(journalTargets(query)).toEqual([
    { type: 'tool', name: 'GetSqlQuery' },
  ]);
  expect(writeActions([query])).not.toContain('SELECT');
  expect(writeActions([query])).not.toContain('private result');
});

test.each([
  { object_type: 'invalid', object_name: 'ZOBJECT' },
  { object_type: 'CLAS/OC', object_name: '' },
  { object_type: 'CLAS/OC' },
])('does not invent a target for invalid source-part arguments %p', (args) => {
  const entry = sapWrite('UpdateSourcePart', 'refused', true);
  entry.call.arguments = args;
  expect(journalTargets(entry)).toEqual([]);
});

test.each([
  ['terse', { success: true, task_number: 'DEVK900007' }],
  ['full', { 'tm:root': { '@': { 'tm:number': 'DEVK900007' } } }],
  ['raw', taskXml],
  [
    'raw with cleanup',
    { result: taskXml, cleanup: { message: 'Task typing refused' } },
  ],
] satisfies [string, JournalEntry['result']['content']][])(
  'identifies a created task from the %s response',
  (_detail, content) => {
    const entry = sapWrite('CreateTransportTask', content);
    expect(journalTargets(entry)).toEqual([
      { type: 'transport', name: 'DEVK900007' },
    ]);
    expect(journalOutcome(entry)).toBe('succeeded');
  },
);

test.each([
  ['AddTransportObject', { accepted: true, added: 'unknown' }],
  [
    'MoveTransportObjects',
    { accepted: true, objects: [{ object: 'R3TR DOMA ZSTATUS' }] },
  ],
  ['UpdateDomain', { data: 'unrecognized projection' }],
  ['CreateTransportTask', { success: true, task_number: null }],
  ['CreateTransportTask', '<tm:root tm:number="DEVK900007">'],
] satisfies [string, JournalEntry['result']['content']][])(
  '%s records an unconfirmed write when its response does not confirm the change',
  (name, content) => {
    expect(journalOutcome(sapWrite(name, content))).toBe('unconfirmed');
  },
);

test('keeps a completed operation succeeded and records its secondary cleanup error', () => {
  const cleanup = {
    error: 'client_threw',
    message: 'Unlock failed',
    left_locked: true,
  };
  const entry = sapWrite(
    'UpdateDomain',
    [
      {
        type: 'text',
        text: JSON.stringify({
          operation: 'succeeded',
          error: 'cleanup_failed',
          status: 500,
          cleanup,
        }),
      },
    ],
    true,
  );
  expect(journalOutcome(entry)).toBe('succeeded');
  expect(writeActions([entry])).toContain(JSON.stringify(cleanup));
});

test('lists writes with outcomes and compact read citations for the current journal', async () => {
  const inner: IMcpClient = {
    async listTools() {
      return { ok: true, value: [] };
    },
    async callTool(name) {
      if (name === 'GetDomain')
        return {
          ok: true,
          value: {
            content: { domain_name: 'ZFAIL', description: 'Read result' },
          },
        };
      if (name === 'DeleteDomain')
        return {
          ok: false,
          error: {
            name: 'McpError',
            code: 'MCP_TRANSPORT',
            message: 'Connection lost',
          },
        };
      if (name === 'UpdateDomain')
        return {
          ok: true,
          value: { content: { success: false, domain_name: 'ZFAIL' } },
        };
      if (name === 'record_update')
        return {
          ok: true,
          value: { content: { success: false, content: 'Record absent' } },
        };
      if (name === 'record_add')
        return {
          ok: true,
          value: {
            content: {
              collection: 'session/drafts',
              record: 'record-1',
              created: true,
            },
          },
        };
      return {
        ok: true,
        value: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                task_number: 'DEVK900007',
              }),
            },
          ],
        },
      };
    },
  };
  const rec = new RecordingMcpClient(inner);
  const trace = { traceId: 'turn' };
  await rec.callTool(
    'CreateTransportTask',
    { transport_number: 'DEVK900001' },
    { trace },
  );
  await rec.callTool(
    'record_add',
    { collection: { scope: 'session', collection: 'drafts' } },
    { trace },
  );
  await rec.callTool('UpdateDomain', { domain_name: 'ZFAIL' }, { trace });
  await rec.callTool('DeleteDomain', { domain_name: 'ZPENDING' }, { trace });
  await rec.callTool('GetDomain', { domain_name: 'ZFAIL' }, { trace });
  await runWithDialogueRagTools(() =>
    rec.callTool(
      'record_update',
      { collection: 'drafts', record: 'missing' },
      { trace },
    ),
  );
  const journal = rec.getToolJournal(trace.traceId);
  const actions = writeActions(journal);
  const facts = actions
    ?.split('\n')
    .slice(1)
    .map((line) => JSON.parse(line));
  expect(facts).toEqual([
    {
      callId: journal[0].call.id,
      system: 'sap',
      operation: 'CreateTransportTask',
      targets: [{ type: 'transport', name: 'DEVK900007' }],
      outcome: 'succeeded',
    },
    {
      callId: journal[1].call.id,
      system: 'rag',
      operation: 'record_add',
      targets: [{ scope: 'session', collection: 'drafts', record: 'record-1' }],
      outcome: 'succeeded',
    },
    {
      callId: journal[2].call.id,
      system: 'sap',
      operation: 'UpdateDomain',
      targets: [{ type: 'domain', name: 'ZFAIL' }],
      outcome: 'failed',
    },
    {
      callId: journal[3].call.id,
      system: 'sap',
      operation: 'DeleteDomain',
      targets: [{ type: 'domain', name: 'ZPENDING' }],
      outcome: 'unconfirmed',
    },
    {
      callId: journal[4].call.id,
      system: 'sap',
      tool: 'GetDomain',
      targets: [{ type: 'domain', name: 'ZFAIL' }],
    },
    {
      callId: journal[5].call.id,
      system: 'rag',
      operation: 'record_update',
      targets: [{ scope: 'session', collection: 'drafts', record: 'missing' }],
      outcome: 'failed',
    },
  ]);
  expect(actions).not.toContain('Read result');
  expect(journalOutcome(journal[4])).toBe('succeeded');
  expect(writeActions(rec.getToolJournal('other-turn'))).toBeUndefined();
});

function read(
  system: 'sap' | 'rag',
  name: string,
  args: Record<string, unknown>,
  content: JournalEntry['result']['content'],
  isError = false,
): JournalEntry {
  return {
    call: { id: 'read', name, arguments: args },
    result: { content, isError },
    answered: true,
    write: false,
    system,
  };
}

test('a search cites each hit by collection and record', () => {
  const entry = read(
    'rag',
    'rag_search',
    { query: 'x', collections: ['session/notes'] },
    {
      hits: [
        { collection: 'session/notes', id: 'r1', text: 'a', score: 0.9 },
        { collection: 'user/specs', id: 'r2', text: 'b', score: 0.5 },
      ],
    },
  );
  expect(journalTargets(entry)).toEqual([
    { scope: 'session', collection: 'notes', record: 'r1' },
    { scope: 'user', collection: 'specs', record: 'r2' },
  ]);
});

test('a search without hits cites the collections it searched', () => {
  const entry = read(
    'rag',
    'rag_search',
    { query: 'x' },
    { hits: [], searched: ['session/notes', 'user/specs'] },
  );
  expect(journalTargets(entry)).toEqual([
    { scope: 'session', collection: 'notes' },
    { scope: 'user', collection: 'specs' },
  ]);
});

test('a search without a role cites a global hit by its physical id', () => {
  const entry = read(
    'rag',
    'rag_search',
    { query: 'x' },
    { hits: [{ collection: 'shared', id: 'r1', text: 'a', score: 0.9 }] },
  );
  expect(journalTargets(entry)).toEqual([
    { scope: 'global', collection: 'shared', record: 'r1' },
  ]);
});

test("a script run's failure is what GetScriptRun read, not a failed read", () => {
  const failedRun = read(
    'sap',
    'GetScriptRun',
    { handle: 'clh-1' },
    { state: 'failed', error: { message: 'script exception' } },
  );
  expect(journalOutcome(failedRun)).toBe('succeeded');
  const refused = read(
    'sap',
    'GetScriptRun',
    { handle: 'clh-1' },
    { error: 'unknown handle' },
    true,
  );
  expect(journalOutcome(refused)).toBe('failed');
});
