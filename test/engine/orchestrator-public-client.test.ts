import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { generate } from '../../src/engine/orchestrator.js';
import { readManifest, writeManifest } from '../../src/engine/manifest.js';
import type { Emitter, EmitterContext } from '../../src/engine/types.js';
import type { ApiSpec, Field, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

const PUBLIC = { extensions: { 'x-public-client': true } };

function op(httpMethod: HttpMethod, p: string, extra: Partial<Operation> = {}): Operation {
  return {
    name: '',
    httpMethod,
    path: p,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
    ...extra,
  };
}

function field(name: string, type: TypeRef = { kind: 'primitive', type: 'string' }): Field {
  return { name, type, required: true };
}

function model(name: string, fields: Field[], extra: Partial<Model> = {}): Model {
  return { name, fields, ...extra } as Model;
}

function ref(name: string): TypeRef {
  return { kind: 'model', name };
}

function svc(name: string, ops: Operation[]): Service {
  return { name, operations: ops };
}

/**
 * Jwks is reached by the public operation; Secret only by the confidential one
 * and by a webhook; Event carries an `event` discriminator field and is
 * reached by nothing — the full-run blanket would keep it anyway.
 */
const spec: ApiSpec = {
  name: 'TestApi',
  version: '1.0.0',
  baseUrl: 'https://api.test.com',
  services: [
    svc('Sso', [
      op('get', '/sso/jwks', { ...PUBLIC, response: ref('Jwks') }),
      op('get', '/sso/secret', { response: ref('Secret') }),
    ]),
    svc('Auth', [
      op('post', '/auth/token', {
        requestBody: { kind: 'union', variants: [ref('PasswordGrant'), ref('CodeGrant')] },
        response: ref('Session'),
      }),
    ]),
  ],
  webhooks: [
    {
      name: 'secret.rotated',
      httpMethod: 'post',
      headerParams: [],
      queryParams: [],
      requestBody: ref('Secret'),
    } as unknown as NonNullable<ApiSpec['webhooks']>[number],
  ],
  models: [
    model('Jwks', [field('keys')]),
    model('Secret', [field('value')]),
    model('Session', [field('access_token')]),
    model('Event', [field('event', { kind: 'literal', value: 'secret.rotated' })]),
    model('PasswordGrant', [field('grant_type'), field('client_secret'), field('password')]),
    model('CodeGrant', [field('grant_type'), field('client_secret'), field('code')], PUBLIC),
  ],
  enums: [],
  sdk: defaultSdkBehavior(),
};

const hints: Record<string, OperationHint> = {
  'POST /auth/token': {
    split: [
      { name: 'authenticate_with_password', targetVariant: 'PasswordGrant', inferFromClient: ['client_secret'] },
      { name: 'authenticate_with_code', targetVariant: 'CodeGrant', inferFromClient: ['client_id', 'client_secret'] },
    ],
  },
};

function recordingEmitter() {
  const seen: { models: string[]; services: string[]; ctx?: EmitterContext } = { models: [], services: [] };
  const emitter: Emitter = {
    language: 'test-lang',
    generateModels: (models) => {
      seen.models = models.map((m) => m.name);
      return [];
    },
    generateEnums: () => [],
    generateResources: (services, ctx) => {
      seen.services = services.map((s) => s.name);
      seen.ctx = ctx;
      return services.map((s) => ({ path: `${s.name}.txt`, content: s.operations.map((o) => o.path).join('\n') }));
    },
    generateClient: () => [],
    generateErrors: () => [],
    generateTests: () => [],
    fileHeader: () => '# generated',
  };
  return { emitter, seen };
}

describe('generate --public-client', () => {
  it('hands the emitter the narrowed surface, the pruned models and the signal', async () => {
    const { emitter, seen } = recordingEmitter();
    const files = await generate(spec, emitter, {
      namespace: 'Test',
      outputDir: '/nonexistent',
      dryRun: true,
      operationHints: hints,
      publicClient: true,
      publicClientOmitFields: ['client_secret'],
    });

    expect(seen.services).toEqual(['Sso', 'Auth']);
    expect(files.map((f) => f.content.split('\n').pop())).toEqual(['/sso/jwks', '/auth/token']);
    // Secret (confidential operation and webhook only) and Event (blanket only) are gone.
    expect(seen.models).toEqual(['Jwks', 'Session', 'CodeGrant']);
    expect(seen.ctx?.publicClient).toBe(true);
    expect(seen.ctx?.spec.webhooks).toBeUndefined();

    const token = seen.ctx?.resolvedOperations?.find((r) => r.operation.path === '/auth/token');
    expect(token?.wrappers?.map((w) => w.name)).toEqual(['authenticate_with_code']);
    expect(token?.wrappers?.[0].inferFromClient).toEqual(['client_id']);
    const code = seen.ctx?.spec.models.find((m) => m.name === 'CodeGrant');
    expect(code?.fields.map((f) => f.name)).toEqual(['grant_type', 'code']);
  });

  it('leaves a full run as it was', async () => {
    const { emitter, seen } = recordingEmitter();
    await generate(spec, emitter, {
      namespace: 'Test',
      outputDir: '/nonexistent',
      dryRun: true,
      operationHints: hints,
    });

    expect(seen.services).toEqual(['Sso', 'Auth']);
    expect(seen.models).toEqual(['Jwks', 'Secret', 'Session', 'Event', 'PasswordGrant', 'CodeGrant']);
    expect(seen.ctx?.publicClient).toBeUndefined();
    const token = seen.ctx?.resolvedOperations?.find((r) => r.operation.path === '/auth/token');
    expect(token?.wrappers).toHaveLength(2);
  });

  it('validates model hints against the full spec, not the narrowed one', async () => {
    const { emitter } = recordingEmitter();
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      generate(spec, emitter, {
        namespace: 'Test',
        outputDir: '/nonexistent',
        dryRun: true,
        operationHints: hints,
        modelHints: { Secret: 'Sso' },
        publicClient: true,
      }),
    ).resolves.toBeDefined();
    spy.mockRestore();
  });
});

describe('generate --public-client: one directory, one mode', () => {
  async function tmp(): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-mode-'));
  }

  it('refuses a public-client run over a directory generated in full mode', async () => {
    const dir = await tmp();
    try {
      await writeManifest(dir, { language: 'test-lang', files: ['Sso.txt'] });
      const { emitter } = recordingEmitter();
      await expect(
        generate(spec, emitter, { namespace: 'Test', outputDir: dir, dryRun: true, publicClient: true }),
      ).rejects.toThrow(/generated in full mode/);
    } finally {
      await fs.rm(dir, { recursive: true });
    }
  });

  it('refuses a public-client run over a full-mode directory even under --no-prune', async () => {
    const dir = await tmp();
    try {
      await writeManifest(dir, { language: 'test-lang', files: ['Sso.txt'] });
      const { emitter } = recordingEmitter();
      await expect(
        generate(spec, emitter, { namespace: 'Test', outputDir: dir, dryRun: true, publicClient: true, noPrune: true }),
      ).rejects.toThrow(/generated in full mode/);
    } finally {
      await fs.rm(dir, { recursive: true });
    }
  });

  it('refuses a full run over a directory generated as a public-client SDK', async () => {
    const dir = await tmp();
    try {
      await writeManifest(dir, { language: 'test-lang', files: ['Sso.txt'], publicClient: true });
      const { emitter } = recordingEmitter();
      await expect(generate(spec, emitter, { namespace: 'Test', outputDir: dir, dryRun: true })).rejects.toThrow(
        /generated as a public-client SDK/,
      );
    } finally {
      await fs.rm(dir, { recursive: true });
    }
  });

  it('accepts a public-client run over a public-client directory and records the mode', async () => {
    const dir = await tmp();
    try {
      await writeManifest(dir, { language: 'test-lang', files: ['Sso.txt'], publicClient: true });
      const { emitter } = recordingEmitter();
      await generate(spec, emitter, { namespace: 'Test', outputDir: dir, publicClient: true });
      expect((await readManifest(dir))?.publicClient).toBe(true);
      const files = await fs.readdir(dir);
      expect(files).toContain('Sso.txt');
    } finally {
      await fs.rm(dir, { recursive: true });
    }
  });

  it('writes a full-mode manifest without the flag', async () => {
    const dir = await tmp();
    try {
      const { emitter } = recordingEmitter();
      await generate(spec, emitter, { namespace: 'Test', outputDir: dir });
      expect((await readManifest(dir))?.publicClient).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true });
    }
  });
});
