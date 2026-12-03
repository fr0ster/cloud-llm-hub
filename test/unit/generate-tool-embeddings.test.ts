jest.mock(
  '@sap/cds',
  () => ({
    __esModule: true,
    default: { log: () => ({ info() {}, warn() {}, error() {}, debug() {} }) },
  }),
  { virtual: true },
);

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type AgentConfig,
  clearAgentConfig,
  loadAgentConfig,
} from '../../srv/agent-config';
import {
  getSharedCorpusDocs,
  loadToolEmbeddingBundle,
} from '../../srv/agent-manager';
import { clearGatekeeperConfig } from '../../srv/lib/gatekeeper-config';
import { type Embedding, embedderFingerprint } from '../../srv/lib/providers';
import { createCollectionProvider } from '../../srv/lib/rag-provider-factory';
import {
  COMMITTED_BUNDLE_FINGERPRINT,
  fingerprintHash,
  type SharedCorpusDoc,
} from '../../srv/lib/tool-corpus';
import {
  applyMtaext,
  checkCanary,
  decideToolBuild,
  installCliErrorHandlers,
  loadBuildConfiguration,
  loadTargetConfig,
  reportBuildError,
  requireBuildCredentials,
  resolveAiCoreCredentials,
  toolBuildConfig,
} from '../../tools/generate-tool-embeddings';

const RAG_VARS = [
  'LLM_AGENT_RAG_TYPE',
  'LLM_AGENT_TOOLS_RAG_BACKEND',
  'LLM_AGENT_SESSION_RAG_BACKEND',
  'LLM_AGENT_RAG_BACKEND',
  'LLM_AGENT_EMBEDDER',
  'LLM_AGENT_EMBEDDING_MODEL',
  'LLM_AGENT_EMBEDDING_COMPATIBLE_RESOURCE_GROUPS',
  'LLM_AGENT_EMBEDDER_URL',
  'LLM_AGENT_EMBEDDER_API_KEY',
  'LLM_AGENT_QDRANT_URL',
  'LLM_AGENT_PROVIDER',
  'LLM_AGENT_BASE_URL',
  'LLM_AGENT_RESOURCE_GROUP',
];

const docs: SharedCorpusDoc[] = [
  {
    id: 'tool:GetClass',
    name: 'GetClass',
    text: 'read a class',
    exposition: 'readonly',
    cached: true,
  },
  {
    id: 'tool:CreateClass',
    name: 'CreateClass',
    text: 'create a class',
    exposition: 'high',
    cached: true,
  },
];

/** The configured embedder's fingerprint; the test fails if there is none. */
function fingerprintOf(config: AgentConfig) {
  const e = config.rag.embedder;
  if (!e) throw new Error('expected an embedder in this configuration');
  return embedderFingerprint(e);
}

let dir: string;
function mtaext(parameters: Record<string, unknown>): string {
  const file = path.join(
    dir,
    `t-${Math.random().toString(36).slice(2)}.mtaext`,
  );
  const lines = Object.entries(parameters).map(
    ([k, v]) => `  ${k}: ${v === null ? 'null' : JSON.stringify(v)}`,
  );
  fs.writeFileSync(
    file,
    `_schema-version: '3.3.0'\nID: x\nextends: y\nparameters:\n${lines.join('\n')}\n`,
  );
  return file;
}

const saved = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtaext-'));
  for (const k of RAG_VARS) delete process.env[k];
});
afterEach(() => {
  process.env = { ...saved };
  clearAgentConfig();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('applyMtaext', () => {
  it('sets a parameter and overrides a pre-set value', () => {
    const env: NodeJS.ProcessEnv = { LLM_AGENT_TOOLS_RAG_BACKEND: 'vector' };
    applyMtaext(mtaext({ LLM_AGENT_TOOLS_RAG_BACKEND: 'qdrant' }), env);
    expect(env.LLM_AGENT_TOOLS_RAG_BACKEND).toBe('qdrant');
  });

  it('stringifies scalars and leaves null parameters out', () => {
    const env: NodeJS.ProcessEnv = { KEEP: 'me' };
    applyMtaext(mtaext({ LLM_AGENT_MAX_TOKENS: 32000, KEEP: null }), env);
    expect(env.LLM_AGENT_MAX_TOKENS).toBe('32000');
    expect(env.KEEP).toBe('me');
  });
});

describe('loadTargetConfig', () => {
  it.each(['explicit', 'aicore', 'ai-core'])(
    'does not read malformed default-env.json with %s environment credentials',
    (source) => {
      delete process.env.AICORE_SERVICE_KEY;
      delete process.env.VCAP_SERVICES;
      const credentials = {
        clientid: 'higher-priority',
        clientsecret: 'secret',
      };
      if (source === 'explicit')
        process.env.AICORE_SERVICE_KEY = JSON.stringify(credentials);
      else
        process.env.VCAP_SERVICES = JSON.stringify({
          [source]: [{ credentials }],
        });
      const defaultPath = path.resolve(__dirname, '../../default-env.json');
      const nativeFs = jest.requireActual<typeof fs>('node:fs');
      const read = nativeFs.readFileSync;
      const exists = nativeFs.existsSync;
      const existsSpy = jest
        .spyOn(nativeFs, 'existsSync')
        .mockImplementation((file) => file === defaultPath || exists(file));
      const readSpy = jest
        .spyOn(nativeFs, 'readFileSync')
        .mockImplementation(((file: fs.PathOrFileDescriptor, options: never) =>
          file === defaultPath
            ? '{malformed'
            : read(file, options)) as typeof read);
      try {
        expect(() => loadTargetConfig([])).not.toThrow();
        expect(JSON.parse(process.env.AICORE_SERVICE_KEY as string)).toEqual(
          credentials,
        );
        expect(readSpy.mock.calls.some(([file]) => file === defaultPath)).toBe(
          false,
        );
      } finally {
        readSpy.mockRestore();
        existsSpy.mockRestore();
      }
    },
  );

  it('applies --mtaext before loadAgentConfig, so the file wins over the environment', () => {
    process.env.LLM_AGENT_RAG_TYPE = 'vector';
    process.env.LLM_AGENT_EMBEDDING_MODEL = 'model-a';
    const config = loadTargetConfig([
      '--mtaext',
      mtaext({ LLM_AGENT_EMBEDDING_MODEL: 'model-b' }),
    ]);
    expect(config.rag.embedder?.model).toBe('model-b');
  });
});

describe('toolBuildConfig', () => {
  it('a HANA deployment builds tool vectors without opening HANA (no VCAP_SERVICES locally)', () => {
    delete process.env.VCAP_SERVICES;
    const config = loadTargetConfig([
      '--mtaext',
      mtaext({
        LLM_AGENT_RAG_TYPE: 'vector',
        LLM_AGENT_RAG_BACKEND: 'hana-vector',
        LLM_AGENT_SESSION_RAG_BACKEND: 'hana-vector',
        LLM_AGENT_EMBEDDER: 'sap-ai-core',
        LLM_AGENT_PROVIDER: 'sap-ai-sdk',
      }),
    ]);
    const embedding = { retrieval: {} } as unknown as Embedding;
    expect(() => createCollectionProvider(config.rag, embedding)).toThrow(
      /VCAP_SERVICES/,
    );
    const built = toolBuildConfig(config);
    expect(built.rag.backends).toEqual({
      tools: config.rag.backends.tools,
      session: 'in-memory',
      persistent: 'in-memory',
    });
    expect(createCollectionProvider(built.rag, embedding)).toBeNull();
    expect(config.rag.backends.persistent).toBe('hana-vector');
  });
});

describe('decideToolBuild', () => {
  it('legacy .mtaext (RAG_TYPE vector, provider openai): build a per-fingerprint bundle', () => {
    applyMtaext(
      mtaext({ LLM_AGENT_RAG_TYPE: 'vector', LLM_AGENT_PROVIDER: 'openai' }),
      process.env,
    );
    const config = loadAgentConfig();
    const fp = fingerprintOf(config);
    const d = decideToolBuild(config, fp, docs, () => null);
    expect(d.action).toBe('build-bundle');
    expect(d.action === 'build-bundle' && d.file).toMatch(
      /^tool-embeddings\.[0-9a-f]{12}\.json$/,
    );
  });

  it('same config with a fully matching bundle: skip', () => {
    applyMtaext(
      mtaext({ LLM_AGENT_RAG_TYPE: 'vector', LLM_AGENT_PROVIDER: 'openai' }),
      process.env,
    );
    const config = loadAgentConfig();
    const fp = fingerprintOf(config);
    const bundle = {
      header: { embedderFingerprint: fp, embeddingDim: 2 },
      entries: docs.map((x) => ({
        id: x.id,
        name: x.name,
        text: x.text,
        vector: [1, 0],
      })),
    };
    let asked = '';
    const d = decideToolBuild(config, fp, docs, (file) => {
      asked = file;
      return bundle;
    });
    expect(d.action).toBe('skip');
    expect(asked).toMatch(/^tool-embeddings\.[0-9a-f]{12}\.json$/);
  });

  it('a bundle stale for one tool: build', () => {
    process.env.LLM_AGENT_RAG_TYPE = 'vector';
    process.env.LLM_AGENT_PROVIDER = 'openai';
    const config = loadAgentConfig();
    const fp = fingerprintOf(config);
    const bundle = {
      header: { embedderFingerprint: fp, embeddingDim: 2 },
      entries: [
        { id: docs[0].id, name: docs[0].name, text: docs[0].text, vector: [1] },
      ],
    };
    expect(decideToolBuild(config, fp, docs, () => bundle).action).toBe(
      'build-bundle',
    );
  });

  it('skips the build when the committed bundle uses a configured previous resource group', () => {
    process.env.LLM_AGENT_RAG_TYPE = 'vector';
    process.env.LLM_AGENT_RESOURCE_GROUP = 'new-group';
    process.env.LLM_AGENT_EMBEDDING_COMPATIBLE_RESOURCE_GROUPS =
      COMMITTED_BUNDLE_FINGERPRINT.resourceGroup;
    const config = loadAgentConfig();
    const bundle = {
      header: {
        embedderFingerprint: COMMITTED_BUNDLE_FINGERPRINT,
        embeddingDim: 2,
      },
      entries: docs.map((doc) => ({ ...doc, vector: [1, 0] })),
    };
    expect(
      decideToolBuild(config, fingerprintOf(config), docs, (file) =>
        file === 'tool-embeddings.json' ? bundle : null,
      ),
    ).toEqual({
      action: 'skip',
      reason: 'tool-embeddings.json already matches',
    });
  });

  it('default AI Core config rebuilds a bundle with a stale tool description', () => {
    applyMtaext(mtaext({ LLM_AGENT_RAG_TYPE: 'vector' }), process.env);
    const config = loadAgentConfig();
    expect(config.rag.embedder?.kind).toBe('sap-ai-core');
    const fp = fingerprintOf(config);
    expect(fp.resourceGroup).toBe('default');
    const file = `tool-embeddings.${fingerprintHash(fp)}.json`;
    const committed = loadToolEmbeddingBundle('tool-embeddings.json');
    if (!committed) throw new Error('Expected the committed tool bundle');
    // Model an existing default-group bundle without relying on local files.
    const bundle = {
      ...committed,
      header: { ...committed.header, embedderFingerprint: fp },
    };
    const readBundle = (name: string) => (name === file ? bundle : null);
    const corpus = getSharedCorpusDocs();
    expect(decideToolBuild(config, fp, corpus, readBundle)).toEqual({
      action: 'skip',
      reason: `${file} already matches`,
    });
    const d = decideToolBuild(
      config,
      fp,
      corpus.map((doc, index) =>
        index === 0 ? { ...doc, text: `${doc.text} changed schema` } : doc,
      ),
      readBundle,
    );
    expect(d).toEqual({
      action: 'build-bundle',
      file,
    });
  });

  it('no RAG variables: none', () => {
    const config = loadAgentConfig();
    expect(decideToolBuild(config, null, docs, () => null)).toEqual({
      action: 'none',
      reason: 'tools are in-memory',
    });
  });

  it('tools on qdrant: build-qdrant, whatever bundles exist', () => {
    process.env.LLM_AGENT_RAG_TYPE = 'vector';
    process.env.LLM_AGENT_TOOLS_RAG_BACKEND = 'qdrant';
    process.env.LLM_AGENT_QDRANT_URL = 'http://localhost:6433';
    const config = loadAgentConfig();
    const fp = fingerprintOf(config);
    const reader = jest.fn(() => null);
    expect(decideToolBuild(config, fp, docs, reader)).toEqual({
      action: 'build-qdrant',
    });
    expect(reader).not.toHaveBeenCalled();
  });
});

describe('deployment AI Core credentials (no network)', () => {
  const individual = {
    AICORE_CLIENT_ID: 'client',
    AICORE_CLIENT_SECRET: 'secret',
    AICORE_AUTH_URL: 'https://auth.invalid',
    AICORE_BASE_URL: 'https://api.invalid',
  };
  it.each(['aicore', 'ai-core'])(
    'uses environment %s credentials before every fallback and preserves other bindings',
    (label) => {
      const credentials = {
        clientid: 'environment',
        clientsecret: 'env-secret',
      };
      const hana = [{ credentials: { host: 'hana.invalid' } }];
      const env: NodeJS.ProcessEnv = {
        ...individual,
        VCAP_SERVICES: JSON.stringify({ [label]: [{ credentials }], hana }),
      };
      resolveAiCoreCredentials(
        env,
        {
          aicore: [{ credentials: { clientid: 'fallback' } }],
        },
        'unused-file',
      );
      expect(JSON.parse(env.AICORE_SERVICE_KEY as string)).toEqual(credentials);
      expect(JSON.parse(env.VCAP_SERVICES as string)).toEqual({ hana });
    },
  );
  it.each(['aicore', 'ai-core'])(
    'uses environment-only %s credentials',
    (label) => {
      const env: NodeJS.ProcessEnv = {
        VCAP_SERVICES: JSON.stringify({
          [label]: [{ credentials: { clientid: 'environment-only' } }],
        }),
      };
      resolveAiCoreCredentials(env);
      expect(JSON.parse(env.AICORE_SERVICE_KEY as string).clientid).toBe(
        'environment-only',
      );
      expect(JSON.parse(env.VCAP_SERVICES as string)).toEqual({});
    },
  );
  it.each(['aicore', 'ai-core'])(
    'prefers an explicit key over %s bindings and individual variables',
    (label) => {
      const env = {
        ...individual,
        AICORE_SERVICE_KEY: '{"clientid":"explicit"}',
        VCAP_SERVICES: JSON.stringify({
          [label]: [{ credentials: { clientid: 'binding' } }],
        }),
      };
      resolveAiCoreCredentials(
        env,
        { [label]: [{ credentials: { clientid: 'default' } }] },
        'unused-file',
      );
      expect(JSON.parse(env.AICORE_SERVICE_KEY).clientid).toBe('explicit');
      expect(JSON.parse(env.VCAP_SERVICES)[label]).toBeUndefined();
    },
  );
  it.each(['aicore', 'ai-core'])(
    'prefers default-env %s bindings over individual variables and a key file',
    (label) => {
      const env: NodeJS.ProcessEnv = { ...individual };
      resolveAiCoreCredentials(
        env,
        { [label]: [{ credentials: { clientid: 'binding' } }] },
        'unused-file',
      );
      expect(JSON.parse(env.AICORE_SERVICE_KEY as string).clientid).toBe(
        'binding',
      );
    },
  );
  it('rejects malformed environment VCAP without disclosing its contents', () => {
    expect(() =>
      resolveAiCoreCredentials({ VCAP_SERVICES: 'private malformed value' }),
    ).toThrow('Could not read VCAP_SERVICES as JSON');
  });
  it('reuses the runtime mapping before trying the file', () => {
    const env: NodeJS.ProcessEnv = { ...individual };
    resolveAiCoreCredentials(env, {}, 'unused-file');
    expect(JSON.parse(env.AICORE_SERVICE_KEY as string)).toEqual({
      clientid: 'client',
      clientsecret: 'secret',
      url: individual.AICORE_AUTH_URL,
      serviceurls: { AI_API_URL: individual.AICORE_BASE_URL },
    });
  });
  it('uses the optional file last and never includes malformed contents in errors', () => {
    const file = path.join(dir, 'key.json');
    fs.writeFileSync(file, '{"clientid":"file"}');
    const env: NodeJS.ProcessEnv = {};
    resolveAiCoreCredentials(env, {}, file);
    expect(JSON.parse(env.AICORE_SERVICE_KEY as string).clientid).toBe('file');
    fs.writeFileSync(file, 'secret malformed JSON');
    expect(() => resolveAiCoreCredentials({}, {}, file)).toThrow(
      'Could not read AI Core service key JSON from --aicore-key file',
    );
  });
  it('allows missing credentials until regeneration and names every option', () => {
    resolveAiCoreCredentials({}, {});
    delete process.env.AICORE_SERVICE_KEY;
    process.env.LLM_AGENT_RAG_TYPE = 'vector';
    process.env.LLM_AGENT_EMBEDDER = 'sap-ai-core';
    const config = loadAgentConfig();
    expect(() => requireBuildCredentials(config)).toThrow(
      /AICORE_SERVICE_KEY.*default-env.json.*AICORE_CLIENT_ID.*--aicore-key/,
    );
  });
});

describe('CLI error reporting', () => {
  it.each([
    ['LLM_GATEKEEPER_QUEUE_LENGTH', '1', 'a queue needs a door'],
    [
      'LLM_GATEKEEPER_QUEUE_LENGTH',
      'credential-secret',
      'positive whole number',
    ],
    ['LLM_AGENT_TOOL_GATE', 'credential-secret', 'expected classifier or off'],
    ['LLM_AGENT_EMBEDDER', 'credential-secret', 'expected one of'],
  ])('reports local %s validation safely', (name, value, diagnostic) => {
    clearGatekeeperConfig();
    delete process.env.LLM_GATEKEEPER_MAX_LIVE_SESSIONS;
    delete process.env.LLM_GATEKEEPER_QUEUE_LENGTH;
    if (name === 'LLM_AGENT_EMBEDDER')
      process.env.LLM_AGENT_RAG_TYPE = 'vector';
    const file = mtaext({ [name]: value });
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      try {
        loadBuildConfiguration(['--mtaext', file]);
        throw new Error('expected configuration failure');
      } catch (error) {
        reportBuildError(error);
      }
      expect(output).toHaveBeenCalledTimes(1);
      const line = output.mock.calls[0][0] as string;
      expect(line).toContain(name);
      expect(line).toContain(diagnostic);
      expect(line).not.toContain('credential-secret');
      expect(line).not.toContain('AI Core embedding request failed');
    } finally {
      clearGatekeeperConfig();
      output.mockRestore();
    }
  });

  it('withholds source excerpts from malformed configuration YAML', () => {
    const file = path.join(dir, 'invalid.mtaext');
    fs.writeFileSync(file, 'parameters: [credential-secret');
    expect(() => loadBuildConfiguration(['--mtaext', file])).toThrow(
      'Could not read --mtaext configuration as YAML',
    );
  });

  const hint =
    'AI Core embedding request failed; check the AI Core credentials and network; details withheld because they can contain credentials';

  it('prints only safe metadata from a downstream embedding failure', async () => {
    const secrets = [
      'url-user',
      'url-password',
      'lowercase-secret',
      '??????',
      'percent%2fsecret',
      'percent%2Fsecret',
      'header-token',
      'multiline-token',
      'body-secret',
      'stack-secret',
      'query-secret',
    ];
    const payload = `${secrets.join(' ')}\nAuthorization:\n Bearer multiline-token`;
    const error = Object.assign(new TypeError(payload), {
      code: 'ECONNREFUSED',
      stack: 'stack-secret',
      config: {
        url: 'https://url-user:url-password@api.invalid:443/private-path?token=query-secret',
      },
      response: {
        status: 401,
        data: payload,
        headers: { Authorization: payload },
      },
      headers: { Authorization: payload },
    });
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await Promise.reject(error).catch(reportBuildError);
      expect(output).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith(
        `TypeError code=ECONNREFUSED status=401 host=api.invalid: ${hint}`,
      );
      const line = output.mock.calls[0][0] as string;
      for (const secret of [...secrets, 'private-path', 'Authorization'])
        expect(line).not.toContain(secret);
    } finally {
      output.mockRestore();
    }
  });

  it.each([
    new Error('private-message'),
    'private-string',
    {
      name: 'secret\nname',
      code: 'lowercase-secret',
      status: '401',
      config: { url: 'invalid url' },
    },
  ])('omits unsafe or unavailable metadata', (error) => {
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      reportBuildError(error);
      expect(output).toHaveBeenCalledWith(`Error: ${hint}`);
    } finally {
      output.mockRestore();
    }
  });

  it('preserves the fixed missing credentials validation message', () => {
    delete process.env.AICORE_SERVICE_KEY;
    process.env.LLM_AGENT_RAG_TYPE = 'vector';
    process.env.LLM_AGENT_EMBEDDER = 'sap-ai-core';
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      try {
        requireBuildCredentials(loadAgentConfig());
      } catch (error) {
        reportBuildError(error);
      }
      expect(output).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Error: AI Core credentials required to regenerate tool vectors:/,
        ),
      );
    } finally {
      output.mockRestore();
    }
  });

  it('preserves the fixed malformed key file validation message', () => {
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      try {
        resolveAiCoreCredentials({}, {}, path.join(dir, 'missing-key.json'));
      } catch (error) {
        reportBuildError(error);
      }
      expect(output).toHaveBeenCalledWith(
        'Error: Could not read AI Core service key JSON from --aicore-key file',
      );
    } finally {
      output.mockRestore();
    }
  });
});

describe('CLI fatal handlers and trusted diagnostics', () => {
  it.each(['unhandledRejection', 'uncaughtException'] as const)(
    'sanitizes %s and exits unsuccessfully',
    (event) => {
      const on = jest.spyOn(process, 'on').mockReturnValue(process);
      const output = jest.spyOn(console, 'error').mockImplementation(() => {});
      const exit = jest.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('exit sentinel');
      });
      try {
        const fail = installCliErrorHandlers();
        expect(on).toHaveBeenCalledWith(event, fail);
        const handler = on.mock.calls.find(([name]) => name === event)?.[1];
        const error = Object.assign(new Error('private-message'), {
          stack: 'private-stack',
          code: 'ECONNRESET',
          response: { status: 401, data: 'private-body' },
          config: {
            url: 'https://user:password@api.invalid/path?secret=value',
          },
        });
        expect(() => handler?.(error)).toThrow('exit sentinel');
        expect(exit).toHaveBeenCalledWith(1);
        expect(output).toHaveBeenCalledTimes(1);
        expect(output).toHaveBeenCalledWith(
          'Error code=ECONNRESET status=401 host=api.invalid: AI Core embedding request failed; check the AI Core credentials and network; details withheld because they can contain credentials',
        );
      } finally {
        on.mockRestore();
        output.mockRestore();
        exit.mockRestore();
      }
    },
  );

  it('prints the local unused embedder configuration diagnostic verbatim', () => {
    process.env.LLM_AGENT_EMBEDDER = 'sap-ai-core';
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      try {
        loadAgentConfig();
        throw new Error('expected config to fail');
      } catch (error) {
        reportBuildError(error);
      }
      expect(output).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith(
        'Error: LLM_AGENT_EMBEDDER is set, but every RAG class is in-memory, so nothing would use it',
      );
    } finally {
      output.mockRestore();
    }
  });

  it('prints the local canary diagnostic verbatim', async () => {
    const embedder = {
      embed: jest
        .fn()
        .mockResolvedValueOnce({ vector: [1, 0] })
        .mockResolvedValueOnce({ vector: [0, 1] }),
    };
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await checkCanary(embedder as never).catch(reportBuildError);
      expect(output).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith(
        'Error: ABORT: canary embeddings non-deterministic (cosine 0.000000) \u2014 embedder unstable; the built vectors would not match at runtime.',
      );
    } finally {
      output.mockRestore();
    }
  });

  it('keeps downstream canary failures sanitized', async () => {
    const error = Object.assign(new Error('private SDK message'), {
      code: 'ECONNRESET',
      response: { status: 401, data: 'private response' },
      config: { url: 'https://user:password@api.invalid/path?token=secret' },
    });
    const embedder = { embed: jest.fn().mockRejectedValue(error) };
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await checkCanary(embedder as never).catch(reportBuildError);
      expect(output).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith(
        'Error code=ECONNRESET status=401 host=api.invalid: AI Core embedding request failed; check the AI Core credentials and network; details withheld because they can contain credentials',
      );
    } finally {
      output.mockRestore();
    }
  });
});
