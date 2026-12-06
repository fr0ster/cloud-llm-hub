import { LiveSessionKeys } from '@mcp-abap-adt/lib/embeddable';
import {
  noConnectionContext,
  ReadOnlyHandlersGroup,
} from '@mcp-abap-adt/lib/handlers';
import { readOnlyToolNames } from '@mcp-abap-adt/lib/tool-set';
import {
  agentHandlerEntries,
  getSharedCorpusDocs,
} from '../../srv/agent-manager';
import { AgentReadServer } from '../../srv/lib/agent-read-server';
import { resolveExposition } from '../../srv/lib/exposition';
import { LongSessionRegistry } from '../../srv/lib/long-session';
import { rawHandlerRegistry } from '../../srv/lib/raw-handler-registry';
import {
  createEnvelopeOwner,
  readOptions,
  SessionReadBuffers,
  sessionReadBuffers,
} from '../../srv/lib/session-read-buffers';
import {
  assertToolAllowed,
  isReadOnlyTool,
} from '../../srv/lib/tool-authorization';
import { corpusByRole } from '../../srv/lib/tool-corpus';
import { buildToolExpositionMap } from '../../srv/lib/tool-exposition-map';
import { isWriteTool } from '../../srv/lib/write-guardrail';
import { runWithReadOnlyTools } from '../../srv/request-session';

describe('lib 26 embedding', () => {
  it('exposes upstream schemas for size, outlines, partial reads and required counts', () => {
    const definitions = new Map(
      agentHandlerEntries().map((entry) => [
        entry.toolDefinition.name,
        entry.toolDefinition,
      ]),
    );
    const schema = (name: string) => {
      const definition = definitions.get(name);
      if (!definition) throw new Error(`Missing ${name}`);
      return definition.inputSchema;
    };
    expect(
      schema('GetClass').safeParse({ class_name: 'ZCL_TEST', part: 'size' })
        .success,
    ).toBe(true);
    expect(
      schema('GetObjectOutline').safeParse({
        object_type: 'CLAS/OC',
        object_name: 'ZCL_TEST',
        view: 'parts',
      }).success,
    ).toBe(true);
    expect(
      schema('GetObjectOutline').safeParse({
        object_type: 'CLAS/OC',
        object_name: 'ZCL_TEST',
        view: 'kinds',
      }).success,
    ).toBe(true);
    expect(
      schema('GetSourcePart').safeParse({
        object_type: 'CLAS/OC',
        object_name: 'ZCL_TEST',
        targets: [{ ref: 'method-ref' }],
      }).success,
    ).toBe(true);
    expect(
      schema('GetSqlQuery').safeParse({ sql_query: 'SELECT * FROM T000' })
        .success,
    ).toBe(false);
    expect(
      schema('GetTableContents').safeParse({ table_name: 'T000' }).success,
    ).toBe(false);
    expect(schema('GetClass').shape).toHaveProperty('envelope_handle');
  });

  it('exposes the partial-update schema with a required source hash and transport request support', () => {
    const definition = agentHandlerEntries().find(
      (entry) => entry.toolDefinition.name === 'UpdateSourcePart',
    )?.toolDefinition;
    if (!definition) throw new Error('Missing UpdateSourcePart');
    const schema = definition.inputSchema;
    const args = {
      object_type: 'CLAS/OC',
      object_name: 'ZCL_TEST',
      include: '/sap/bc/adt/oo/classes/zcl_test/source/main',
      edits: [
        { relative_to: 'include', diff: '@@ -1,1 +1,1 @@\n-old\n+new\n' },
      ],
      transport_request: 'TESTK900001',
    };
    expect(schema.safeParse(args).success).toBe(false);
    const parsed = schema.safeParse({ ...args, source_hash: 'source-hash' });
    if (!parsed.success) throw parsed.error;
    expect(parsed.data).toMatchObject({
      source_hash: 'source-hash',
      transport_request: args.transport_request,
    });
    expect(schema.shape).not.toHaveProperty('envelope_handle');
    expect(definition.available_in).toEqual(['onprem', 'cloud']);
  });

  it('classifies partial updates as writes for the corpus, role, checker and write guard', () => {
    const name = 'UpdateSourcePart';
    const map = buildToolExpositionMap();
    const reader = resolveExposition(['MCP_Reader']);
    const developer = resolveExposition(['MCP_Developer']);
    const roles = corpusByRole(getSharedCorpusDocs());
    expect(roles.reader.some((doc) => doc.name === name)).toBe(false);
    expect(roles.writer.filter((doc) => doc.name === name)).toEqual([
      expect.objectContaining({ exposition: 'high', cached: true }),
    ]);
    expect(map.get(name)).toBe('high');
    expect(isWriteTool(name)).toBe(true);
    expect(isReadOnlyTool(name, { readOnlyHint: true })).toBe(false);
    expect(() => assertToolAllowed(name, map.get(name), reader)).toThrow();
    expect(() =>
      assertToolAllowed(name, map.get(name), developer),
    ).not.toThrow();
    runWithReadOnlyTools(() => {
      expect(() =>
        assertToolAllowed(name, map.get(name), developer, {
          readOnlyHint: true,
        }),
      ).toThrow('read-only');
    });
  });
  it('isolates scopes by hub session, caller, destination and SAP user', () => {
    const buffers = new SessionReadBuffers();
    const a = buffers.scope('alice', 'session', 'destination:user1');
    expect(a).toBeDefined();
    expect(buffers.scope('alice', 'session', 'destination:user1')).toBe(a);
    expect(buffers.scope('alice', 'session', 'destination:user2')).not.toBe(a);
    expect(buffers.scope('alice', 'session', 'other:user1')).not.toBe(a);
    expect(buffers.scope('alice', 'other', 'destination:user1')).not.toBe(a);
    expect(buffers.scope('bob', 'session', 'destination:user1')).not.toBe(a);
    buffers.release('alice', 'session');
    expect(buffers.has('alice', 'session')).toBe(false);
    expect(buffers.scope('alice', 'session', 'destination:user1')).not.toBe(a);
    expect(buffers.has('bob', 'session')).toBe(true);
  });

  it('releases the long-session buffer with session teardown', async () => {
    const registry = new LongSessionRegistry(
      { ttlMs: 1000, maxSessions: 5, maxPerUser: 5, queueLength: 2 },
      { onClose: async () => {} },
    );
    const session = registry.open('alice', {});
    if ('refused' in session) throw new Error(session.refused);
    sessionReadBuffers.scope(session.userId, session.key, 'sap-user');
    expect(sessionReadBuffers.has(session.userId, session.key)).toBe(true);
    await registry.close(session.userId, session.key, 'explicit');
    expect(sessionReadBuffers.has(session.userId, session.key)).toBe(false);
  });

  it('leaves the buffer unbounded by default, validates sizes and supports disablement', () => {
    expect(readOptions({})).toMatchObject({
      enabled: true,
      maxMegabytes: undefined,
      openEnvelopes: undefined,
      keepRawParts: false,
    });
    expect(readOptions({ LLM_AGENT_READ_BUFFER: 'false' }).enabled).toBe(false);
    expect(
      readOptions({
        LLM_AGENT_READ_BUFFER_MB: '12',
        LLM_AGENT_BATCH_OPEN_ENVELOPES: '4',
      }),
    ).toMatchObject({ maxMegabytes: 12, openEnvelopes: 4 });
    expect(() => readOptions({ LLM_AGENT_READ_BUFFER_MB: '0' })).toThrow(
      'LLM_AGENT_READ_BUFFER_MB',
    );
    expect(() =>
      readOptions({ LLM_AGENT_BATCH_OPEN_ENVELOPES: '1.2' }),
    ).toThrow('LLM_AGENT_BATCH_OPEN_ENVELOPES');
    expect(
      readOptions({ LLM_AGENT_READ_BUFFER_MB: '12' }, ['--read-buffer-mb=20'])
        .maxMegabytes,
    ).toBe(20);
    expect(
      readOptions({ LLM_AGENT_READ_BUFFER: 'true' }, ['--read-buffer=false'])
        .enabled,
    ).toBe(false);
  });

  it('creates distinct owners and never hands an envelope to another instance', async () => {
    const first = createEnvelopeOwner();
    const second = createEnvelopeOwner();
    const key = new LiveSessionKeys().begin();
    const envelope = first.create(key);
    expect(first.list(key)).toEqual([envelope]);
    expect(second.list(key)).toEqual([]);
    expect(() => second.find(envelope.handle, key)).toThrow();
    await first.dispose();
    expect(first.size()).toBe(0);
  });

  it('uses the library dispatcher for the agent envelope lifecycle', async () => {
    const envelopes = createEnvelopeOwner();
    const server = new AgentReadServer(
      { ...noConnectionContext(), envelopes },
      resolveExposition(['MCP_Reader']),
    );
    try {
      const created = await server.call('CreateReadEnvelope', {});
      expect(created.isError).toBe(false);
      expect(envelopes.size()).toBe(1);
      const listed = await server.call('ListReadEnvelopes', {});
      expect(listed.isError).toBe(false);
      expect(JSON.stringify(listed)).toContain('envelope_handle');
    } finally {
      await server.close();
    }
    expect(envelopes.size()).toBe(0);
  });

  it('exposes new reads in the agent and raw reader sets and type group writes only to developers', () => {
    const reader = resolveExposition(['MCP_Reader']);
    const developer = resolveExposition(['MCP_Developer']);
    const map = buildToolExpositionMap();
    const rawNames = new Set(
      rawHandlerRegistry(reader)
        .getHandlerGroups()
        .flatMap((group) =>
          group.getHandlers().map((entry) => entry.toolDefinition.name),
        ),
    );
    const agentNames = new Set(
      agentHandlerEntries().map((entry) => entry.toolDefinition.name),
    );
    for (const names of [rawNames, agentNames, map.keys()]) {
      expect([...names].filter((name) => /^Handler[A-Z]/.test(name))).toEqual(
        [],
      );
    }
    const reads = [
      'GetSourcePart',
      'GetObjectOutline',
      'GetAbapKeywordDocumentation',
      'GetTypeGroup',
      'GetTypeGroupVersions',
      'GetTypeGroupVersionSource',
      'GetTypeGroupVersionDiff',
      'CreateReadEnvelope',
      'ExecuteReadEnvelope',
      'DiscardReadEnvelope',
      'ListReadEnvelopes',
      'GetLocalTypes',
      'GetLocalDefinitions',
      'GetLocalMacros',
      'GetLocalTestClass',
      'CheckClass',
      'MemorySnapshotList',
      'MemorySnapshotGet',
      'MemorySnapshotDelta',
      'ListServiceBindingTypes',
      'ValidateServiceBinding',
    ];
    for (const name of reads) {
      expect(rawNames.has(name)).toBe(true);
      expect(agentNames.has(name)).toBe(true);
      expect(() =>
        assertToolAllowed(name, map.get(name), reader),
      ).not.toThrow();
    }
    for (const { toolDefinition } of new ReadOnlyHandlersGroup(
      noConnectionContext(),
    ).getHandlers()) {
      expect(() =>
        assertToolAllowed(
          toolDefinition.name,
          map.get(toolDefinition.name),
          reader,
        ),
      ).not.toThrow();
    }
    for (const name of [
      'CreateTypeGroup',
      'UpdateTypeGroup',
      'DeleteTypeGroup',
      'ActivateTypeGroup',
      'UpdateSourcePart',
    ]) {
      expect(rawNames.has(name)).toBe(false);
      expect(agentNames.has(name)).toBe(true);
      expect(readOnlyToolNames().has(name)).toBe(false);
      expect(() => assertToolAllowed(name, map.get(name), reader)).toThrow();
      expect(() =>
        assertToolAllowed(name, map.get(name), developer),
      ).not.toThrow();
    }
  });
});
