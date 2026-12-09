import { InMemoryRag, TextOnlyEmbedding } from '@mcp-abap-adt/llm-agent';
import {
  ExpositionFilteringRag,
  getSharedCorpusDocs,
} from '../../srv/agent-manager';
import { AgentToolPermissions } from '../../srv/lib/agent-profile-tools';
import { resolveExposition } from '../../srv/lib/exposition';
import { stateToolNames } from '../../srv/lib/state-tool-names';
import { runWithProfileTools } from '../../srv/request-session';

const envelopeTools = [
  'CreateReadEnvelope',
  'ExecuteReadEnvelope',
  'DiscardReadEnvelope',
  'ListReadEnvelopes',
].map((name) => `tool:${name}`);
const stateTools = [...stateToolNames(), 'FindTools'].map(
  (name) => `tool:${name}`,
);

async function search(
  seed: string,
  role: string,
  readerCount = 2,
  writerCount = 5,
) {
  const reader = new InMemoryRag();
  const writer = new InMemoryRag();
  const docs = getSharedCorpusDocs();
  for (const name of [seed, 'GetSqlQuery', 'SearchObject', 'GetTable']) {
    const doc = docs.find((item) => item.name === name);
    if (!doc) throw new Error(`Missing ${name}`);
    const store = doc.readOnlyHint === true ? reader : writer;
    await store.writer().upsertRaw(doc.id, seed, {
      id: doc.id,
      name,
      exposition: doc.exposition,
    });
  }
  const rag = new ExpositionFilteringRag(
    reader,
    writer,
    undefined,
    0,
    undefined,
    undefined,
    'off',
    'hard',
    readerCount,
    writerCount,
  );
  const result = await rag.query(new TextOnlyEmbedding(seed), 100, {
    ragFilter: { exposition: resolveExposition([role]) },
  });
  if (!result.ok) throw new Error('Query failed');
  return result.value;
}

it('expands writer seeds with allowed reads, checks and activation, without duplicates', async () => {
  const rows = await search('UpdateProgram', 'MCP_Developer');
  const names = rows.map((row) => row.metadata.id);
  expect(names).toEqual(
    expect.arrayContaining([
      'tool:UpdateProgram',
      'tool:CheckProgram',
      'tool:ActivateProgram',
      'tool:GetProgram',
    ]),
  );
  expect(new Set(names).size).toBe(names.length);
  expect(names[0]).not.toBe('tool:ActivateProgram');
});

it('expands reader seeds with envelope and state tools beyond the reader budget', async () => {
  const rows = await search('GetProgram', 'MCP_Reader', 1, 1);
  expect(rows).toHaveLength(1 + envelopeTools.length + stateTools.length);
  expect(rows.map((row) => row.metadata.id)).toEqual(
    expect.arrayContaining([...envelopeTools, ...stateTools]),
  );
  expect(
    rows.every(
      (row) =>
        row.metadata.exposition === 'readonly' ||
        row.metadata.exposition === 'search',
    ),
  ).toBe(true);
});

it('generic envelope reads add companions but no object cluster members', async () => {
  const rows = await search('GetSqlQuery', 'MCP_Developer', 1, 1);
  expect(rows).toHaveLength(1 + envelopeTools.length + stateTools.length);
  expect(rows[0].metadata.id).toBe('tool:GetSqlQuery');
  expect(rows.map((row) => row.metadata.id)).toEqual(
    expect.arrayContaining([...envelopeTools, ...stateTools]),
  );
});

it('offers only the envelope companions allowed by the profile for a class read', async () => {
  const ids = await runWithProfileTools(
    new AgentToolPermissions([
      'GetClass',
      'CreateReadEnvelope',
      'ExecuteReadEnvelope',
    ]),
    async () =>
      (await search('GetClass', 'MCP_Reader', 1, 1)).map(
        (row) => row.metadata.id,
      ),
  );
  expect(ids).toEqual([
    'tool:GetClass',
    'tool:CreateReadEnvelope',
    'tool:ExecuteReadEnvelope',
  ]);
});

it('does not expand reader seeds for a write role', async () => {
  const rows = await search('GetProgram', 'MCP_Developer', 1, 1);
  expect(rows.map((row) => row.metadata.id)).not.toContain(
    'tool:ActivateProgram',
  );
});

it('caps both collections independently even when the caller requests a larger K', async () => {
  const reader = new InMemoryRag();
  const writer = new InMemoryRag();
  for (const [store, names, exposition] of [
    [reader, ['GetSqlQuery', 'SearchObject', 'GetObjectsList'], 'readonly'],
    [writer, ['WriterGenericA', 'WriterGenericB', 'WriterGenericC'], 'high'],
  ] as const) {
    for (const name of names) {
      await store.writer().upsertRaw(`tool:${name}`, 'query', {
        id: `tool:${name}`,
        name,
        exposition,
        readOnlyHint: exposition === 'readonly',
      });
    }
  }
  const readerQuery = jest.spyOn(reader, 'query');
  const writerQuery = jest.spyOn(writer, 'query');
  const rag = new ExpositionFilteringRag(
    reader,
    writer,
    undefined,
    0,
    undefined,
    undefined,
    'off',
    'hard',
    1,
    2,
  );
  const result = await rag.query(new TextOnlyEmbedding('query'), 100, {
    ragFilter: { exposition: resolveExposition(['MCP_Developer']) },
  });
  if (!result.ok) throw new Error('query failed');
  expect(
    result.value.filter(
      (row) =>
        row.metadata.exposition === 'readonly' &&
        ![...envelopeTools, ...stateTools].some((id) => id === row.metadata.id),
    ),
  ).toHaveLength(1);
  expect(
    result.value.filter((row) => row.metadata.exposition === 'high'),
  ).toHaveLength(2);
  expect(readerQuery.mock.calls[0][1]).toBe(3);
  expect(writerQuery.mock.calls[0][1]).toBe(6);
});
