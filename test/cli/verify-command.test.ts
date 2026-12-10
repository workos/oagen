import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolve, dirname } from 'node:path';
import { writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(__dirname, '../fixtures');
const MINIMAL_SPEC = resolve(FIXTURES, 'minimal.yml');
const PUBLIC_SPEC = resolve(FIXTURES, 'public-client.yml');
const PUBLIC_SHARED_SPEC = resolve(FIXTURES, 'public-client-shared.yml');

// Mock child_process.execFileSync to avoid launching real smoke scripts. The
// rest of the module stays real: the engine imports `execFile` from it.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(),
}));

// Mock the extractor registry
const mockExtract = vi.fn();
vi.mock('../../src/compat/extractor-registry.js', async () => {
  const { nodeHints } = await import('../../src/compat/language-hints.js');
  return {
    getExtractor: () => ({
      language: 'test-lang',
      hints: nodeHints,
      extract: mockExtract,
    }),
  };
});

// Mock overlay module for retry loop tests
const mockBuildOverlayLookup = vi.fn();
const mockPatchOverlay = vi.fn();
vi.mock('../../src/compat/overlay.js', async () => {
  const actual = await import('../../src/compat/overlay.js');
  return {
    buildOverlayLookup: (...args: unknown[]) => mockBuildOverlayLookup(...args),
    patchOverlay: (...args: unknown[]) => mockPatchOverlay(...args),
    isPatchableChange: actual.isPatchableChange,
  };
});

// Mock orchestrator for retry loop tests
const mockGenerate = vi.fn();
vi.mock('../../src/engine/orchestrator.js', () => ({
  generate: (...args: unknown[]) => mockGenerate(...args),
}));

// Mock emitter registry for retry loop tests
const mockGetEmitter = vi.fn();
vi.mock('../../src/engine/registry.js', () => ({
  getEmitter: (lang: string) => mockGetEmitter(lang),
}));

import { verifyCommand } from '../../src/cli/verify.js';
import type { Emitter, EmitterContext } from '../../src/engine/types.js';
import type { ApiSpec } from '../../src/ir/types.js';
import type { OpenApiDocument } from '../../src/parser/parse.js';

/**
 * What the emitter gets from one call the retry made to the mocked
 * `generate`: the same arguments go through the real `generate`, as a dry run.
 */
async function emitterContextOf(call: unknown[]): Promise<EmitterContext> {
  const { generate } = await vi.importActual<typeof import('../../src/engine/orchestrator.js')>(
    '../../src/engine/orchestrator.js',
  );
  let seen: EmitterContext | undefined;
  const emitter: Emitter = {
    language: 'test-lang',
    generateModels: () => [],
    generateEnums: () => [],
    generateResources: (_services, ctx) => {
      seen = ctx;
      return [];
    },
    generateClient: () => [],
    generateErrors: () => [],
    generateTests: () => [],
    fileHeader: () => '',
  };
  const [spec, , options] = call as [ApiSpec, unknown, Parameters<typeof generate>[2]];
  await generate(spec, emitter, { ...options, dryRun: true });
  return seen!;
}

/**
 * Minimal ApiSurface with one class and one interface.
 */
function makeSurface(overrides?: Partial<Record<string, unknown>>) {
  return {
    language: 'test-lang',
    extractedFrom: '/sdk',
    extractedAt: '2024-01-01T00:00:00Z',
    classes: {
      Users: {
        name: 'Users',
        methods: {
          listUsers: [{ name: 'listUsers', params: [], returnType: 'User[]', async: true }],
        },
        properties: {},
        constructorParams: [],
      },
    },
    interfaces: {
      User: {
        name: 'User',
        fields: { id: { name: 'id', type: 'string', optional: false } },
        extends: [],
      },
    },
    typeAliases: {},
    enums: {},
    exports: {},
    ...overrides,
  };
}

describe('verifyCommand', () => {
  let tmpDir: string;
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = resolve(os.tmpdir(), `oagen-verify-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    // Default: extractor returns same surface as baseline (100% preserved)
    mockExtract.mockResolvedValue(makeSurface());

    // Default overlay mock: return a dummy overlay object
    const dummyOverlay = {
      methodByOperation: new Map(),
      httpKeyByMethod: new Map(),
      interfaceByName: new Map(),
      typeAliasByName: new Map(),
      requiredExports: new Map(),
      modelNameByIR: new Map(),
      fileBySymbol: new Map(),
    };
    mockBuildOverlayLookup.mockReturnValue(dummyOverlay);
    mockPatchOverlay.mockReturnValue(dummyOverlay);
    mockGenerate.mockResolvedValue([]);
    mockGetEmitter.mockReturnValue({ language: 'test-lang' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
    // Clean up any diagnostics files
    try {
      rmSync('verify-diagnostics.json', { force: true });
    } catch {
      /* ignore */
    }
  });

  // ── Compat verification paths ─────────────────────────────────────────

  it('runs compat check with full scope when --api-surface provided without --spec', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Also need smoke baseline to exist — create one
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    // Mock execFileSync to succeed (smoke test passes)
    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    await verifyCommand({
      lang: 'test-lang',
      output: tmpDir,
      apiSurface: surfacePath,
      rawResults: rawPath,
    });

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Compat verification'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('compat:'));
    expect(consoleSpy).toHaveBeenCalledWith('Compat: passed');
  });

  it('runs compat check with spec-only scope when --spec is provided', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    await verifyCommand({
      spec: MINIMAL_SPEC,
      lang: 'test-lang',
      output: tmpDir,
      apiSurface: surfacePath,
      rawResults: rawPath,
    });

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('scoped to spec'));
    expect(consoleSpy).toHaveBeenCalledWith('Compat: passed');
  });

  it('exits 1 when --scope spec-only but no --spec given', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    await expect(
      verifyCommand({
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        scope: 'spec-only',
        rawResults: resolve(tmpDir, 'raw.json'),
      }),
    ).rejects.toThrow('--scope spec-only requires --spec');
  });

  it('exits 1 when compat violations are found', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Return a different surface (missing the User interface)
    mockExtract.mockResolvedValue({
      ...makeSurface(),
      interfaces: {},
    });

    await expect(
      verifyCommand({
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        rawResults: resolve(tmpDir, 'raw.json'),
      }),
    ).rejects.toThrow('Compat violations found');
  });

  it('writes diagnostics JSON when --diagnostics and compat passes', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await verifyCommand({
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        rawResults: rawPath,
        diagnostics: true,
      });

      expect(existsSync(resolve(tmpDir, 'verify-diagnostics.json'))).toBe(true);
    } finally {
      process.chdir(origCwd);
    }
  });

  it('writes diagnostics when compat fails and --diagnostics is set', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    mockExtract.mockResolvedValue({ ...makeSurface(), interfaces: {} });

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await expect(
        verifyCommand({
          lang: 'test-lang',
          output: tmpDir,
          apiSurface: surfacePath,
          rawResults: resolve(tmpDir, 'raw.json'),
          diagnostics: true,
        }),
      ).rejects.toThrow('Compat violations found');

      expect(existsSync(resolve(tmpDir, 'verify-diagnostics.json'))).toBe(true);
    } finally {
      process.chdir(origCwd);
    }
  });

  it('reports additions when candidate has new symbols', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Return a surface with extra symbols
    mockExtract.mockResolvedValue({
      ...makeSurface(),
      interfaces: {
        ...makeSurface().interfaces,
        NewInterface: { name: 'NewInterface', fields: {}, extends: [] },
      },
    });

    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    await verifyCommand({
      lang: 'test-lang',
      output: tmpDir,
      apiSurface: surfacePath,
      rawResults: rawPath,
    });

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('new symbols added'));
  });

  // ── Smoke baseline paths ──────────────────────────────────────────────

  it('exits 1 when no --spec and no raw baseline exists', async () => {
    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await expect(
        verifyCommand({
          lang: 'test-lang',
          output: tmpDir,
        }),
      ).rejects.toThrow('--spec <path> or OPENAPI_SPEC_PATH env var is required');
    } finally {
      process.chdir(origCwd);
    }
  });

  it('generates spec-only baseline when no raw results and --spec provided', async () => {
    // Lines 211-223: runScript for baseline + smoke
    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await verifyCommand({
        spec: MINIMAL_SPEC,
        lang: 'test-lang',
        output: tmpDir,
      });

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Generating spec-only baseline'));
      expect(consoleSpy).toHaveBeenCalledWith('\nVerify: all checks passed');
    } finally {
      process.chdir(origCwd);
    }
  });

  it('exits 1 when baseline generation fails', async () => {
    // Lines 217-220: runScript throws → baseline gen failed
    const { execFileSync } = await import('node:child_process');
    let callCount = 0;
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
      callCount++;
      if (callCount === 1) throw new Error('baseline script failed');
      return '';
    });

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await expect(
        verifyCommand({
          spec: MINIMAL_SPEC,
          lang: 'test-lang',
          output: tmpDir,
        }),
      ).rejects.toThrow('Baseline generation failed');
    } finally {
      process.chdir(origCwd);
    }
  });

  // ── Smoke test success path ───────────────────────────────────────────

  it('runs smoke test and reports success', async () => {
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    await verifyCommand({
      lang: 'test-lang',
      output: tmpDir,
      rawResults: rawPath,
    });

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Smoke test + diff'));
    expect(consoleSpy).toHaveBeenCalledWith('\nVerify: all checks passed');
  });

  it('uses custom --smoke-runner when provided', async () => {
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    await verifyCommand({
      lang: 'test-lang',
      output: tmpDir,
      rawResults: rawPath,
      smokeRunner: '/custom/runner.ts',
    });

    expect(execFileSync).toHaveBeenCalledWith(
      'npx',
      expect.arrayContaining(['tsx', '/custom/runner.ts']),
      expect.anything(),
    );
  });

  it('uses node for .js smoke runner', async () => {
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    await verifyCommand({
      lang: 'test-lang',
      output: tmpDir,
      rawResults: rawPath,
      smokeRunner: '/custom/runner.js',
    });

    expect(execFileSync).toHaveBeenCalledWith('node', expect.arrayContaining(['/custom/runner.js']), expect.anything());
  });

  it('passes --smoke-config to smoke script', async () => {
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');
    const configPath = resolve(tmpDir, 'smoke-config.json');
    writeFileSync(configPath, '{}');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    await verifyCommand({
      lang: 'test-lang',
      output: tmpDir,
      rawResults: rawPath,
      smokeConfig: configPath,
    });

    expect(execFileSync).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(['--smoke-config', configPath]),
      expect.anything(),
    );
  });

  // ── Smoke test failure paths ──────────────────────────────────────────

  it('exits 1 with findings when smoke test fails', async () => {
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('smoke failed');
    });

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await expect(
        verifyCommand({
          lang: 'test-lang',
          output: tmpDir,
          rawResults: rawPath,
        }),
      ).rejects.toThrow('Smoke test findings');
    } finally {
      process.chdir(origCwd);
    }
  });

  it('exits 2 when smoke-compile-errors.json exists', async () => {
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    // Create the compile errors marker file
    writeFileSync(resolve(tmpDir, 'smoke-compile-errors.json'), '["error"]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('compile error');
    });

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await expect(
        verifyCommand({
          lang: 'test-lang',
          output: tmpDir,
          rawResults: rawPath,
        }),
      ).rejects.toThrow('compile errors');
    } finally {
      process.chdir(origCwd);
    }
  });

  it('reads findings count from smoke-diff-findings.json when it exists', async () => {
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');
    writeFileSync(resolve(tmpDir, 'smoke-diff-findings.json'), JSON.stringify([{ id: 1 }, { id: 2 }]));

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('smoke failed');
    });

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await expect(
        verifyCommand({
          lang: 'test-lang',
          output: tmpDir,
          rawResults: rawPath,
          diagnostics: true,
        }),
      ).rejects.toThrow('Smoke test findings');

      // Should have written diagnostics with findingsCount
      const diag = JSON.parse(
        (await import('node:fs')).readFileSync(resolve(tmpDir, 'verify-diagnostics.json'), 'utf-8'),
      );
      expect(diag.smokeCheck.findingsCount).toBe(2);
      expect(diag.smokeCheck.passed).toBe(false);
    } finally {
      process.chdir(origCwd);
    }
  });

  // ── Retry loop (--max-retries) ────────────────────────────────────────

  it('skips retry when --max-retries 0 and exits 1 on violations', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Candidate is missing the User interface → breaking violation
    mockExtract.mockResolvedValue({ ...makeSurface(), interfaces: {} });

    await expect(
      verifyCommand({
        spec: MINIMAL_SPEC,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        rawResults: resolve(tmpDir, 'raw.json'),
        maxRetries: 0,
      }),
    ).rejects.toThrow('Compat violations found');

    // generate should NOT be called when maxRetries is 0
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('retries and converges when emitter is fixed on second attempt', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    // First extraction: missing interface (violation). After retry: correct surface.
    mockExtract
      .mockResolvedValueOnce({ ...makeSurface(), interfaces: {} }) // attempt 0: violation
      .mockResolvedValue(makeSurface()); // attempt 1: converged

    await verifyCommand({
      spec: MINIMAL_SPEC,
      lang: 'test-lang',
      output: tmpDir,
      apiSurface: surfacePath,
      rawResults: rawPath,
      maxRetries: 3,
    });

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Retry 1/3'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('converged after 1 retry'));
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('regenerates with --public-client on retry', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    mockExtract.mockResolvedValueOnce({ ...makeSurface(), interfaces: {} }).mockResolvedValue(makeSurface());

    await verifyCommand({
      spec: PUBLIC_SPEC,
      lang: 'test-lang',
      output: tmpDir,
      apiSurface: surfacePath,
      rawResults: rawPath,
      maxRetries: 3,
      publicClient: true,
      publicClientOmitFields: ['client_secret'],
    });

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ publicClient: true, publicClientOmitFields: ['client_secret'] }),
    );
    // The retry hands `generate` the full spec, as `generate --public-client`
    // gets it (#809). `generate` narrows it, so the emitter still gets the
    // narrowed surface.
    const regenerated = mockGenerate.mock.calls[0][0] as { services: { operations: { path: string }[] }[] };
    expect(regenerated.services.flatMap((s) => s.operations.map((o) => o.path)).sort()).toEqual([
      '/auth/token',
      '/sso/jwks',
      '/sso/secret',
    ]);
    const ctx = await emitterContextOf(mockGenerate.mock.calls[0]);
    expect(ctx.spec.services.flatMap((s) => s.operations.map((o) => o.path)).sort()).toEqual([
      '/auth/token',
      '/sso/jwks',
    ]);
  });

  it('keeps a wrapper whose target variant was copied through to the retry', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    mockExtract.mockResolvedValueOnce({ ...makeSurface(), interfaces: {} }).mockResolvedValue(makeSurface());

    await verifyCommand({
      spec: PUBLIC_SHARED_SPEC,
      lang: 'test-lang',
      output: tmpDir,
      apiSurface: surfacePath,
      rawResults: rawPath,
      maxRetries: 3,
      publicClient: true,
      publicClientOmitFields: ['client_secret'],
      operationHints: {
        'POST /auth/token': {
          split: [
            {
              name: 'authenticate_with_code',
              targetVariant: 'CodeGrant',
              inferFromClient: ['client_id', 'client_secret'],
              exposedParams: ['code'],
            },
          ],
        },
      },
    });

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    const [regenerated, , options] = mockGenerate.mock.calls[0] as [
      { models: { name: string }[] },
      unknown,
      { operationHints?: Record<string, { split?: { targetVariant: string }[] }> },
    ];
    // The retry gives `generate` the spec and the hints as the config has them (#809).
    expect(regenerated.models.map((m) => m.name)).not.toContain('CodeGrantPublicClient');
    expect(options.operationHints?.['POST /auth/token']?.split?.map((s) => s.targetVariant)).toEqual(['CodeGrant']);
    // CodeGrant is also the response, so the request gets a stripped copy and the wrapper follows it.
    const ctx = await emitterContextOf(mockGenerate.mock.calls[0]);
    expect(ctx.spec.models.map((m) => m.name)).toContain('CodeGrantPublicClient');
    const token = ctx.resolvedOperations?.find((r) => r.operation.path === '/auth/token');
    expect(token?.wrappers?.map((w) => w.targetVariant)).toEqual(['CodeGrantPublicClient']);
    expect(token?.wrappers?.[0].inferFromClient).toEqual(['client_id']);
  });

  it('exits 1 after exhausting max retries without convergence', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Return a slightly different (but still failing) surface each call so score varies.
    // attempt 0: missing interface (score low), attempt 1: still missing (same score → stall)
    // To avoid stall, make the second extraction improve slightly but not converge,
    // then the third extraction stays the same (exhausting maxRetries=1 check).
    // For a clean exhaustion test: use maxRetries=1, return violations each time.
    // attempt 0 → score X, attempt 1 → score slightly higher (> X) so no stall,
    //   but attempt === maxRetries(1) → exit 1.
    let callCount = 0;
    mockExtract.mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        // attempt 0: missing interface and class (score 0)
        return { ...makeSurface(), interfaces: {}, classes: {} };
      }
      // attempt 1: only missing interface (higher score — no stall)
      return { ...makeSurface(), interfaces: {} };
    });

    await expect(
      verifyCommand({
        spec: MINIMAL_SPEC,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        rawResults: resolve(tmpDir, 'raw.json'),
        maxRetries: 1,
      }),
    ).rejects.toThrow('Compat violations found');

    // One retry was attempted (generate called once), then max reached
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('exits 1 immediately when violations are not patchable', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Return surface with only a signature violation (not patchable by overlay)
    mockExtract.mockResolvedValue({
      ...makeSurface(),
      classes: {
        Users: {
          name: 'Users',
          methods: {
            // listUsers exists but with a changed return type → signature violation
            listUsers: [{ name: 'listUsers', params: [], returnType: 'string', async: true }],
          },
          properties: {},
          constructorParams: [],
        },
      },
    });

    await expect(
      verifyCommand({
        spec: MINIMAL_SPEC,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        rawResults: resolve(tmpDir, 'raw.json'),
        maxRetries: 3,
      }),
    ).rejects.toThrow('Compat violations found');

    expect(mockGenerate).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('No patchable violations'));
  });

  it('detects stall when preservation score does not improve', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Always return the same violations (same score) — stall detected on attempt 1
    mockExtract.mockResolvedValue({ ...makeSurface(), interfaces: {} });

    // Stall is detected on the second loop iteration (attempt 1) because
    // the preservation score is the same as prevScore set on attempt 0.
    // generate will be called once (for the retry after attempt 0).
    await expect(
      verifyCommand({
        spec: MINIMAL_SPEC,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        rawResults: resolve(tmpDir, 'raw.json'),
        maxRetries: 3,
      }),
    ).rejects.toThrow('Compat violations found');

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Stalled'));
    // generate is called once (the retry after attempt 0 succeeds in patching,
    // but the stall is detected when attempt 1 checks the result)
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('populates retryLoop diagnostics when converged', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));
    const rawPath = resolve(tmpDir, 'raw.json');
    writeFileSync(rawPath, '[]');

    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');

    mockExtract
      .mockResolvedValueOnce({ ...makeSurface(), interfaces: {} }) // attempt 0: violation
      .mockResolvedValue(makeSurface()); // attempt 1: converged

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await verifyCommand({
        spec: MINIMAL_SPEC,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        rawResults: rawPath,
        maxRetries: 3,
        diagnostics: true,
      });

      expect(existsSync(resolve(tmpDir, 'verify-diagnostics.json'))).toBe(true);
      const diag = JSON.parse(
        (await import('node:fs')).readFileSync(resolve(tmpDir, 'verify-diagnostics.json'), 'utf-8'),
      );
      expect(diag.retryLoop).toBeDefined();
      expect(diag.retryLoop.converged).toBe(true);
      expect(diag.retryLoop.attempts).toBe(1);
      expect(diag.retryLoop.patchedPerIteration).toHaveLength(1);
    } finally {
      process.chdir(origCwd);
    }
  });

  it('populates retryLoop diagnostics when not converged', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Always violating
    mockExtract.mockResolvedValue({ ...makeSurface(), interfaces: {} });

    const origCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await expect(
        verifyCommand({
          spec: MINIMAL_SPEC,
          lang: 'test-lang',
          output: tmpDir,
          apiSurface: surfacePath,
          rawResults: resolve(tmpDir, 'raw.json'),
          maxRetries: 1,
          diagnostics: true,
        }),
      ).rejects.toThrow('Compat violations found');

      expect(existsSync(resolve(tmpDir, 'verify-diagnostics.json'))).toBe(true);
      const diag = JSON.parse(
        (await import('node:fs')).readFileSync(resolve(tmpDir, 'verify-diagnostics.json'), 'utf-8'),
      );
      expect(diag.retryLoop).toBeDefined();
      expect(diag.retryLoop.converged).toBe(false);
    } finally {
      process.chdir(origCwd);
    }
  });

  it('does not retry when no --spec is provided (no parsedSpec)', async () => {
    const surfacePath = resolve(tmpDir, 'surface.json');
    writeFileSync(surfacePath, JSON.stringify(makeSurface()));

    // Missing interface → violation
    mockExtract.mockResolvedValue({ ...makeSurface(), interfaces: {} });

    await expect(
      verifyCommand({
        lang: 'test-lang',
        output: tmpDir,
        apiSurface: surfacePath,
        rawResults: resolve(tmpDir, 'raw.json'),
        maxRetries: 3, // even with retries configured, no spec means no retry
      }),
    ).rejects.toThrow('Compat violations found');

    // generate should NOT be called — no spec means shouldRetry is false
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

describe('#567', () => {
  // `verify` has to parse every spec it reads as `generate` parses it, and
  // its overlay retry has to regenerate with the settings `generate` hands
  // the engine, or it reads models the SDK does not have and rewrites the
  // SDK into another one.
  let tmpDir: string;
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  const pet = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
  const ok = (schema: unknown) => ({ '200': { description: 'ok', content: { 'application/json': { schema } } } });
  const doc = (paths: Record<string, unknown>) => ({
    openapi: '3.1.0',
    info: { title: 'pets', version: '1' },
    paths,
    components: { schemas: { Pet: pet } },
  });
  // GET /pets with an `after` query parameter and a list envelope is detected
  // as cursor pagination, so the envelope is the iterator's and `Pet` the only
  // model; under `pagination: { strategy: 'none' }` it is a plain operation
  // and generation writes `ListPetsResponse` and `ListPetsResponseListMetadata`
  // beside `Pet`.
  const listDoc = doc({
    '/pets': {
      get: {
        operationId: 'listPets',
        parameters: [{ name: 'after', in: 'query', schema: { type: 'string' } }],
        responses: ok({
          type: 'object',
          required: ['data', 'list_metadata'],
          properties: {
            data: { type: 'array', items: { $ref: '#/components/schemas/Pet' } },
            list_metadata: { type: 'object', properties: { after: { type: 'string' } } },
          },
        }),
      },
    },
  });
  const noPagination = { 'GET /pets': { pagination: { strategy: 'none' as const } } };
  const iface = (name: string, fields: Record<string, string>) => ({
    name,
    fields: Object.fromEntries(Object.entries(fields).map(([n, type]) => [n, { name: n, type, optional: false }])),
    extends: [],
  });
  const petInterfaces = {
    ListPetsResponse: iface('ListPetsResponse', { data: 'Pet[]', list_metadata: 'ListPetsResponseListMetadata' }),
    ListPetsResponseListMetadata: iface('ListPetsResponseListMetadata', { after: 'string' }),
    Pet: iface('Pet', { name: 'string' }),
  };
  const write = (name: string, content: unknown) => {
    const file = resolve(tmpDir, name);
    writeFileSync(file, JSON.stringify(content));
    return file;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = resolve(os.tmpdir(), `oagen-verify-567-${process.pid}`);
    mkdirSync(tmpDir, { recursive: true });
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dummyOverlay = {
      methodByOperation: new Map(),
      httpKeyByMethod: new Map(),
      interfaceByName: new Map(),
      typeAliasByName: new Map(),
      requiredExports: new Map(),
      modelNameByIR: new Map(),
      fileBySymbol: new Map(),
    };
    mockBuildOverlayLookup.mockReturnValue(dummyOverlay);
    mockPatchOverlay.mockReturnValue(dummyOverlay);
    mockGenerate.mockResolvedValue([]);
    mockGetEmitter.mockReturnValue({ language: 'test-lang' });
    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses the compat scope with operationHints, as generate does', async () => {
    // The SDK lost the two envelope models the hint makes generation write.
    const spec = write('list.json', listDoc);
    const apiSurface = write('baseline.json', makeSurface({ classes: {}, interfaces: petInterfaces }));
    mockExtract.mockResolvedValue(makeSurface({ classes: {}, interfaces: { Pet: petInterfaces.Pet } }));
    const opts = {
      spec,
      lang: 'test-lang',
      output: tmpDir,
      apiSurface,
      rawResults: write('raw.json', []),
      maxRetries: 0,
    };

    // Parsed without the hint, the removed models are not in scope: verify passes.
    await verifyCommand(opts);
    expect(consoleSpy).toHaveBeenCalledWith('(scoped to spec: 1/3 baseline symbols in scope)');
    expect(consoleSpy).toHaveBeenCalledWith('Compat: passed');

    await expect(verifyCommand({ ...opts, operationHints: noPagination })).rejects.toThrow('Compat violations found');
    expect(consoleSpy).toHaveBeenCalledWith('(scoped to spec: 3/3 baseline symbols in scope)');
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [symbol_removed] breaking: ListPetsResponse — Symbol "ListPetsResponse" was removed',
    );
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [symbol_removed] breaking: ListPetsResponseListMetadata.after — Symbol "ListPetsResponseListMetadata.after" was removed',
    );
  });

  it('parses both staleness inputs with operationHints, as generate does', async () => {
    // The new spec dropped GET /pets, so the SDK's two envelope models are
    // stale. They are found only when the old spec is parsed with the hint
    // that made generation write them; the new spec, parsed either way,
    // names `Pet` alone, and no operation reads it. `generate` writes no
    // `Pet` from the new spec, so `Pet` is stale in the two runs: the SDK of
    // the old spec held it. Before, `Pet` was not stale, because the new
    // document still holds the component.
    const oldSpec = write('old.json', listDoc);
    const spec = write('new.json', doc({}));
    const apiSurface = write('baseline.json', makeSurface({ classes: {}, interfaces: petInterfaces }));
    mockExtract.mockResolvedValue(makeSurface({ classes: {}, interfaces: petInterfaces }));
    const opts = { spec, oldSpec, lang: 'test-lang', output: tmpDir, apiSurface, rawResults: write('raw.json', []) };

    const stalePet = '  [staleness] warning: Pet — Interface "Pet" is in the OpenAPI spec, but no operation reads it';
    await verifyCommand(opts);
    expect(consoleSpy).toHaveBeenCalledWith('Found 1 stale symbol(s):');
    expect(consoleSpy).toHaveBeenCalledWith(stalePet);
    expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('ListPetsResponse'));

    await verifyCommand({ ...opts, operationHints: noPagination });
    expect(consoleSpy).toHaveBeenCalledWith('Found 3 stale symbol(s):');
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [staleness] warning: ListPetsResponse — Interface "ListPetsResponse" is no longer defined in the OpenAPI spec',
    );
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [staleness] warning: ListPetsResponseListMetadata — Interface "ListPetsResponseListMetadata" is no longer defined in the OpenAPI spec',
    );
  });

  it('regenerates with the settings generate hands the engine, from the IR generate reads', async () => {
    // The retry's one regeneration gets every engine setting, and an IR whose
    // doc links `docUrl` has expanded, as `generate` expands them.
    const spec = write('users.json', {
      openapi: '3.1.0',
      info: { title: 'users', version: '1' },
      paths: {
        '/users': {
          get: {
            operationId: 'listUsers',
            description: 'Lists every [User](/reference/users/user).',
            responses: ok({ type: 'array', items: { $ref: '#/components/schemas/User' } }),
          },
        },
      },
      components: {
        schemas: { User: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
      },
    });
    const apiSurface = write('baseline.json', makeSurface());
    mockExtract
      .mockResolvedValueOnce({ ...makeSurface(), interfaces: {} }) // attempt 0: violation
      .mockResolvedValue(makeSurface()); // attempt 1: converged
    const settings = {
      operationHints: { 'GET /users': { name: 'list_all' } },
      mountRules: { Users: 'People' },
      operationNaming: 'operationId' as const,
      modelHints: { User: 'Users' },
      emitterOptions: { flavor: 'retry' },
    };

    await verifyCommand({
      spec,
      lang: 'test-lang',
      output: tmpDir,
      apiSurface,
      rawResults: write('raw.json', []),
      maxRetries: 3,
      docUrl: 'https://docs.example.com',
      ...settings,
    });

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('converged after 1 retry'));
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    const [ir, , options] = mockGenerate.mock.calls[0] as [ApiSpec, unknown, Record<string, unknown>];
    expect(options).toMatchObject(settings);
    expect(ir.services[0].operations[0].description).toBe(
      'Lists every [User](https://docs.example.com/reference/users/user).',
    );
  });

  it('hands the smoke baseline and the runner the IR it parsed, as generate parses it', async () => {
    // The smoke scripts run as subprocesses and parse `--spec` bare, so the
    // spec-only baseline listed `Pets.petsControllerList` and
    // `Pets.petsControllerGet` under a transform that strips
    // `PetsController_`, and `Pets.get` under a `transformSpec` that drops
    // `/pets/{id}`, where `generate` reads `Pets.list` alone. Now both
    // scripts get `--ir`: the IR `verify` parsed, in a file that lives while
    // they run.
    const spec = write(
      'pets-controller.json',
      doc({
        '/pets': {
          get: {
            operationId: 'PetsController_list',
            responses: ok({ type: 'array', items: { $ref: '#/components/schemas/Pet' } }),
          },
        },
        '/pets/{id}': {
          get: {
            operationId: 'PetsController_get',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: ok({ $ref: '#/components/schemas/Pet' }),
          },
        },
      }),
    );
    const runner = resolve(tmpDir, 'runner.mjs');
    const calls: Array<{ args: string[]; irPath?: string; operations?: string[] }> = [];
    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation((_bin: string, args: string[]) => {
      const irPath = args.includes('--ir') ? args[args.indexOf('--ir') + 1] : undefined;
      // Read it now: the file lives only while the smoke scripts run.
      const ir = irPath ? (JSON.parse(readFileSync(irPath, 'utf-8')) as ApiSpec) : undefined;
      const operations = ir?.services.flatMap((s) => s.operations.map((o) => `${s.name}.${o.name}`));
      calls.push({ args, irPath, operations });
      return '';
    });
    const smoke = async (settings: Partial<Parameters<typeof verifyCommand>[0]>) => {
      calls.length = 0;
      const origCwd = process.cwd();
      process.chdir(tmpDir); // no raw baseline here, so the spec-only one is generated
      try {
        await verifyCommand({ spec, lang: 'test-lang', output: tmpDir, smokeRunner: runner, ...settings });
      } finally {
        process.chdir(origCwd);
      }
      return [...calls];
    };
    const strip = (id: string) => (id.startsWith('PetsController_') ? id.slice('PetsController_'.length) : id);
    const dropGet = (d: OpenApiDocument) => {
      delete (d.paths as Record<string, unknown>)['/pets/{id}'];
      return d;
    };

    const bare = await smoke({});
    expect(bare.map((c) => c.operations)).toEqual([
      ['Pets.petsControllerList', 'Pets.petsControllerGet'],
      ['Pets.petsControllerList', 'Pets.petsControllerGet'],
    ]);

    const parsed = await smoke({ operationIdTransform: strip, transformSpec: dropGet });
    expect(parsed.map((c) => c.operations)).toEqual([['Pets.list'], ['Pets.list']]);
    // One file, handed to the baseline and to the runner beside `--spec`, and
    // gone once they ran.
    const [baseline, run] = parsed;
    // The script runs as `npx tsx scripts/smoke/baseline.ts` from the source
    // tree and as `node dist/scripts/smoke/baseline.mjs` beside a build, so
    // find it by name rather than by position.
    const script = baseline.args.findIndex((arg) => /smoke\/baseline\.(ts|mjs)$/.test(arg));
    expect(script).toBeGreaterThanOrEqual(0);
    expect(baseline.args.slice(script + 1)).toEqual(['--spec', spec, '--ir', baseline.irPath]);
    expect(run.args).toEqual([
      runner,
      '--lang',
      'test-lang',
      '--sdk-path',
      tmpDir,
      '--raw-results',
      'smoke-results-spec-baseline.json',
      '--spec',
      spec,
      '--ir',
      baseline.irPath,
    ]);
    expect(existsSync(baseline.irPath!)).toBe(false);
  });
});

describe('#600', () => {
  // The compat scope and the staleness check have to read the classes and
  // methods the config's `mountRules`, `operationHints` and `operationNaming`
  // resolve the operations to — what `generate` writes — not the IR's service
  // and operation names, or a service remounted by `mountRules` is scoped out
  // of `verify` and never found stale.
  let tmpDir: string;
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  const ok = (schema: unknown) => ({ '200': { description: 'ok', content: { 'application/json': { schema } } } });
  const pet = { $ref: '#/components/schemas/Pet' };
  const listPets = { get: { operationId: 'list', tags: ['Pets'], responses: ok({ type: 'array', items: pet }) } };
  const getPet = {
    get: {
      operationId: 'get',
      tags: ['Pets'],
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      responses: ok(pet),
    },
  };
  // The issue's `pets.json`.
  const doc = (paths: Record<string, unknown>) => ({
    openapi: '3.1.0',
    info: { title: 'pets', version: '1' },
    tags: [{ name: 'Pets' }],
    paths,
    components: { schemas: { Pet: { type: 'object', properties: { name: { type: 'string' } } } } },
  });
  const petsDoc = doc({ '/pets': listPets, '/pets/{id}': getPet });
  // The issue's settings: `generate` writes `Animals.list_all` and
  // `Animals.get_pet`.
  const settings = { mountRules: { Pets: 'Animals' }, operationHints: { 'GET /pets': { name: 'list_all' } } };
  const method = (name: string) => [{ name, params: [], returnType: 'Pet', async: true }];
  const animals = (...methods: string[]) => ({
    name: 'Animals',
    methods: Object.fromEntries(methods.map((m) => [m, method(m)])),
    properties: {},
    constructorParams: [],
  });
  const interfaces = {
    Pet: { name: 'Pet', fields: { name: { name: 'name', type: 'string', optional: true } }, extends: [] },
  };
  const write = (name: string, content: unknown) => {
    const file = resolve(tmpDir, name);
    writeFileSync(file, JSON.stringify(content));
    return file;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = resolve(os.tmpdir(), `oagen-verify-600-${process.pid}`);
    mkdirSync(tmpDir, { recursive: true });
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('scopes compat to the classes and methods the settings resolve the operations to', async () => {
    // The baseline is the SDK `generate` wrote: `Animals` with `list_all` and
    // `get_pet`, and `Pet`. The SDK lost `list_all`.
    const spec = write('pets.json', petsDoc);
    const apiSurface = write(
      'baseline.json',
      makeSurface({ classes: { Animals: animals('list_all', 'get_pet') }, interfaces }),
    );
    mockExtract.mockResolvedValue(makeSurface({ classes: { Animals: animals('get_pet') }, interfaces }));
    const opts = {
      spec,
      lang: 'test-lang',
      output: tmpDir,
      apiSurface,
      rawResults: write('raw.json', []),
      maxRetries: 0,
    };

    // Without the settings, `Animals` is no name the spec derives: scoped out,
    // and the lost method passes.
    await verifyCommand(opts);
    expect(consoleSpy).toHaveBeenCalledWith('(scoped to spec: 1/2 baseline symbols in scope)');
    expect(consoleSpy).toHaveBeenCalledWith('Compat: passed');

    await expect(verifyCommand({ ...opts, ...settings })).rejects.toThrow('Compat violations found');
    expect(consoleSpy).toHaveBeenCalledWith('(scoped to spec: 2/2 baseline symbols in scope)');
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [symbol_removed] breaking: Animals.list_all — Symbol "Animals.list_all" was removed',
    );
  });

  it("matches the resolved method names in the SDK's casing", async () => {
    // A Node SDK writes `listAll` and `getPet` for the same operations.
    const spec = write('pets.json', petsDoc);
    const apiSurface = write(
      'baseline.json',
      makeSurface({ classes: { Animals: animals('listAll', 'getPet') }, interfaces }),
    );
    mockExtract.mockResolvedValue(makeSurface({ classes: { Animals: animals('getPet') }, interfaces }));

    await expect(
      verifyCommand({
        spec,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface,
        rawResults: write('raw.json', []),
        maxRetries: 0,
        ...settings,
      }),
    ).rejects.toThrow('Compat violations found');
    expect(consoleSpy).toHaveBeenCalledWith('(scoped to spec: 2/2 baseline symbols in scope)');
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [symbol_removed] breaking: Animals.listAll — Symbol "Animals.listAll" was removed',
    );
  });

  it('finds a remounted service and its methods stale', async () => {
    const oldSpec = write('old.json', petsDoc);
    const apiSurface = write(
      'baseline.json',
      makeSurface({ classes: { Animals: animals('list_all', 'get_pet') }, interfaces }),
    );
    mockExtract.mockResolvedValue(makeSurface({ classes: { Animals: animals('list_all', 'get_pet') }, interfaces }));
    const opts = { oldSpec, lang: 'test-lang', output: tmpDir, apiSurface, rawResults: write('raw.json', []) };

    // The new spec dropped `GET /pets`: `Animals.list_all` is dead code.
    const spec = write('new.json', doc({ '/pets/{id}': getPet }));
    await verifyCommand({ ...opts, spec });
    expect(consoleSpy).toHaveBeenCalledWith('No stale symbols detected.');

    await verifyCommand({ ...opts, spec, ...settings });
    expect(consoleSpy).toHaveBeenCalledWith('Found 1 stale symbol(s):');
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [staleness] warning: Animals.list_all — Method "Animals.list_all" is no longer defined in the OpenAPI spec',
    );

    // The new spec dropped the `Pets` tag: the `Animals` class is dead code,
    // reported once.
    const empty = write('empty.json', doc({}));
    await verifyCommand({ ...opts, spec: empty, ...settings });
    expect(consoleSpy).toHaveBeenCalledWith('Found 1 stale symbol(s):');
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [staleness] warning: Animals — Class "Animals" is no longer defined in the OpenAPI spec',
    );
  });

  it('keeps a baseline method the overlay maps to a spec operation in scope, under its own name', async () => {
    // `generate --api-surface` wrote `Animals.fetchAll` for `GET /pets`, the
    // name the manifest in `--output` maps the route to, through the overlay;
    // the SDK renamed it `listPets`. The method paths for `Animals` were
    // `list_all`, `list`, `get_pet` and `get`, so `filterSurface` dropped
    // `fetchAll` from the baseline and the rename passed at `2/2`.
    const overlay = (routes: Record<string, string>) => ({
      methodByOperation: new Map(
        Object.entries(routes).map(([httpKey, methodName]) => [
          httpKey,
          { className: 'Animals', methodName, params: [], returnType: 'Pet' },
        ]),
      ),
      httpKeyByMethod: new Map(Object.entries(routes).map(([httpKey, m]) => [`Animals.${m}`, httpKey])),
      interfaceByName: new Map(),
      typeAliasByName: new Map(),
      requiredExports: new Map(),
      modelNameByIR: new Map(),
      fileBySymbol: new Map(),
    });
    const spec = write('pets.json', petsDoc);
    const apiSurface = write(
      'baseline.json',
      makeSurface({ classes: { Animals: animals('fetchAll', 'getPet', 'legacy') }, interfaces }),
    );
    mockExtract.mockResolvedValue(makeSurface({ classes: { Animals: animals('listPets', 'getPet') }, interfaces }));
    const opts = {
      spec,
      lang: 'test-lang',
      output: tmpDir,
      apiSurface,
      rawResults: write('raw.json', []),
      maxRetries: 0,
      ...settings,
    };

    // A route the spec does not declare keeps nothing in scope: `legacy` is
    // hand-written, and `fetchAll` matches no resolved name.
    mockBuildOverlayLookup.mockReturnValue(overlay({ 'GET /legacy': 'legacy' }));
    await verifyCommand(opts);
    expect(consoleSpy).toHaveBeenCalledWith('(scoped to spec: 2/2 baseline symbols in scope)');
    expect(consoleSpy).toHaveBeenCalledWith('Compat: passed');

    mockBuildOverlayLookup.mockReturnValue(overlay({ 'GET /pets': 'fetchAll', 'GET /pets/{id}': 'getPet' }));
    await expect(verifyCommand(opts)).rejects.toThrow('Compat violations found');
    expect(consoleSpy).toHaveBeenCalledWith('(scoped to spec: 2/2 baseline symbols in scope)');
    expect(consoleSpy).toHaveBeenCalledWith(
      '  [symbol_removed] breaking: Animals.fetchAll — Symbol "Animals.fetchAll" was removed',
    );
    // Built as `generate --api-surface` builds it: from the baseline, the
    // manifest in `--output` (none here), the spec and the language's hints.
    expect(mockBuildOverlayLookup).toHaveBeenLastCalledWith(
      JSON.parse(readFileSync(apiSurface, 'utf-8')),
      undefined,
      expect.objectContaining({ services: expect.any(Array) }),
      expect.objectContaining({ derivedModelNames: expect.any(Function) }),
    );
  });
});

describe('#809', () => {
  // `generate --public-client` checks `modelHints` against the full spec,
  // builds the compat overlay from it, and then narrows it. The overlay retry
  // must give `generate` that spec and the hints of the config. If not, it
  // stops on a config that `generate --public-client` accepts. The compat
  // scope and the staleness check still read the narrowed surface.
  let tmpDir: string;
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let dummyOverlay: Record<string, Map<string, unknown>>;

  const list = (name: string) => ({
    '200': {
      description: 'ok',
      content: { 'application/json': { schema: { type: 'array', items: { $ref: `#/components/schemas/${name}` } } } },
    },
  });
  const object = { type: 'object', properties: { id: { type: 'string' } } };
  // The issue's `repro.json`: `Admin` is confidential, `Pets` is public.
  const doc = (openapi: string, more: { paths?: Record<string, unknown>; schemas?: Record<string, unknown> } = {}) => ({
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/admin/owners': { get: { operationId: 'listOwners', tags: ['Admin'], responses: list('Owner') } },
      '/pets': { get: { operationId: 'listPets', tags: ['Pets'], 'x-public-client': true, responses: list('Pet') } },
      ...more.paths,
    },
    components: { schemas: { Owner: object, Pet: object, ...more.schemas } },
  });
  const cls = (name: string, ...methods: string[]) => ({
    name,
    methods: Object.fromEntries(methods.map((m) => [m, [{ name: m, params: [], returnType: 'void', async: true }]])),
    properties: {},
    constructorParams: [],
  });
  const iface = (name: string) => ({
    name,
    fields: { id: { name: 'id', type: 'string', optional: true } },
    extends: [],
  });
  // What a public-client SDK of the document holds.
  const publicSdk = { classes: { Pets: cls('Pets', 'listPets') }, interfaces: { Pet: iface('Pet') } };
  const write = (name: string, content: unknown) => {
    const file = resolve(tmpDir, name);
    writeFileSync(file, JSON.stringify(content));
    return file;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = resolve(os.tmpdir(), `oagen-verify-809-${process.pid}`);
    mkdirSync(tmpDir, { recursive: true });
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    dummyOverlay = {
      methodByOperation: new Map(),
      httpKeyByMethod: new Map(),
      interfaceByName: new Map(),
      typeAliasByName: new Map(),
      requiredExports: new Map(),
      modelNameByIR: new Map(),
      fileBySymbol: new Map(),
    };
    mockBuildOverlayLookup.mockReturnValue(dummyOverlay);
    mockPatchOverlay.mockReturnValue(dummyOverlay);
    mockGenerate.mockResolvedValue([]);
    mockGetEmitter.mockReturnValue({ language: 'test-lang' });
    const { execFileSync } = await import('node:child_process');
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // The OpenAPI version changes no result of these tests. They run for one version.
  describe.each(['3.1.0'])('OpenAPI %s', (openapi) => {
    it('hands the retry the full spec and the hints of the config, as generate --public-client gets them', async () => {
      const spec = write('repro.json', doc(openapi));
      const apiSurface = write('baseline.json', makeSurface(publicSdk));
      // The SDK lost `Pet`: a patchable change, so the loop retries.
      mockExtract
        .mockResolvedValueOnce(makeSurface({ ...publicSdk, interfaces: {} }))
        .mockResolvedValue(makeSurface(publicSdk));
      const operationHints = { 'GET /pets': { name: 'list_pets' }, 'GET /admin/owners': { name: 'list_everyone' } };
      const modelHints = { Owner: 'Admin' };

      await verifyCommand({
        spec,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface,
        rawResults: write('raw.json', []),
        maxRetries: 3,
        publicClient: true,
        publicClientOmitFields: ['client_secret'],
        operationHints,
        modelHints,
      });

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('converged after 1 retry'));
      expect(mockGenerate).toHaveBeenCalledTimes(1);
      const [ir, , options] = mockGenerate.mock.calls[0] as [ApiSpec, unknown, Record<string, unknown>];
      // The full spec: the service the surface drops is there, so the check
      // of `modelHints` in `generate` finds `Admin`.
      expect(ir.services.map((s) => s.name)).toEqual(['Admin', 'Pets']);
      expect(options.operationHints).toBe(operationHints);
      expect(options.modelHints).toBe(modelHints);
      expect(options).toMatchObject({ publicClient: true, publicClientOmitFields: ['client_secret'] });
      // `verify` builds the overlay of the compat scope and the overlay of the
      // retry from the spec that the emitter gets, as `generate --api-surface`
      // builds its overlay: the surface. Only the models that the SDK holds
      // get an entry (`written`), each of them gets a name of its own, and a
      // model that keeps `client_secret` gets no type that does not have it.
      expect(mockBuildOverlayLookup).toHaveBeenCalledTimes(2);
      for (const call of mockBuildOverlayLookup.mock.calls) {
        const surface = call[2] as ApiSpec;
        expect(surface.services.map((s) => s.name)).toEqual(['Pets']);
        expect(surface.models.map((m) => m.name)).toEqual(['Owner', 'Pet']);
        const options = call[4] as { written: ApiSpec };
        expect(options).toEqual({
          written: expect.objectContaining({ services: surface.services }),
          omittedFields: ['client_secret'],
        });
        expect(options.written.models.map((m) => m.name)).toEqual(['Pet']);
      }

      // `generate` accepts those arguments and narrows them itself.
      const ctx = await emitterContextOf(mockGenerate.mock.calls[0]);
      expect(ctx.spec.services.map((s) => s.name)).toEqual(['Pets']);
      expect(ctx.resolvedOperations?.map((r) => `${r.mountOn}.${r.methodName}`)).toEqual(['Pets.list_pets']);
      expect(ctx.modelHints).toBe(modelHints);
      expect(ctx.publicClient).toBe(true);
    });

    it('keeps the compat scope and the staleness check on the narrowed surface', async () => {
      // The baseline also holds `Admin`, a class only a full SDK has. It
      // holds the classes of two operations the old spec had: `Toys` is
      // public and `Keys` is confidential. Only `Pets` and `Pet` are in
      // scope, and only `Toys` is stale. With the full spec, `Admin` is in
      // scope (`3/5`) and `Keys` is stale too.
      const spec = write('repro.json', doc(openapi));
      const oldSpec = write(
        'old.json',
        doc(openapi, {
          paths: {
            '/toys': {
              get: { operationId: 'listToys', tags: ['Toys'], 'x-public-client': true, responses: list('Pet') },
            },
            '/keys': { get: { operationId: 'listKeys', tags: ['Keys'], responses: list('Owner') } },
          },
        }),
      );
      const apiSurface = write(
        'baseline.json',
        makeSurface({
          classes: {
            ...publicSdk.classes,
            Admin: cls('Admin', 'listOwners'),
            Keys: cls('Keys', 'listKeys'),
            Toys: cls('Toys', 'listToys'),
          },
          interfaces: publicSdk.interfaces,
        }),
      );
      mockExtract.mockResolvedValue(makeSurface(publicSdk));

      await verifyCommand({
        spec,
        oldSpec,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface,
        rawResults: write('raw.json', []),
        maxRetries: 3,
        publicClient: true,
        modelHints: { Owner: 'Admin' },
      });

      expect(consoleSpy).toHaveBeenCalledWith('(scoped to spec: 2/5 baseline symbols in scope)');
      expect(consoleSpy).toHaveBeenCalledWith('Compat: passed');
      expect(consoleSpy).toHaveBeenCalledWith('Found 1 stale symbol(s):');
      expect(consoleSpy).toHaveBeenCalledWith(
        '  [staleness] warning: Toys — Class "Toys" is no longer defined in the OpenAPI spec',
      );
      expect(mockGenerate).not.toHaveBeenCalled();
    });

    it('without --public-client, calls generate with the arguments it got before', async () => {
      const fullSdk = {
        classes: { ...publicSdk.classes, Admin: cls('Admin', 'listOwners') },
        interfaces: { ...publicSdk.interfaces, Owner: iface('Owner') },
      };
      const spec = write('repro.json', doc(openapi));
      const apiSurface = write('baseline.json', makeSurface(fullSdk));
      mockExtract
        .mockResolvedValueOnce(makeSurface({ ...fullSdk, interfaces: {} }))
        .mockResolvedValue(makeSurface(fullSdk));
      const settings = {
        operationHints: { 'GET /pets': { name: 'list_pets' } },
        mountRules: { Admin: 'Staff' },
        operationNaming: 'path' as const,
        modelHints: { Owner: 'Admin' },
        // `generate` checks the entries, so the retry gives it the map too.
        fieldHints: { Owner: { id: 'ownerId' } },
        emitterOptions: { flavor: 'retry' },
      };

      await verifyCommand({
        spec,
        lang: 'test-lang',
        output: tmpDir,
        apiSurface,
        rawResults: write('raw.json', []),
        maxRetries: 3,
        // The config's value reaches every run; without the flag nothing reads it.
        publicClientOmitFields: ['client_secret'],
        ...settings,
      });

      expect(mockGenerate).toHaveBeenCalledTimes(1);
      const [ir, emitter, options] = mockGenerate.mock.calls[0] as [ApiSpec, unknown, Record<string, unknown>];
      // One spec serves the overlays, the compat scope and the regeneration.
      expect(ir.services.map((s) => s.name)).toEqual(['Admin', 'Pets']);
      expect(mockBuildOverlayLookup).toHaveBeenCalledTimes(2);
      for (const call of mockBuildOverlayLookup.mock.calls) expect(call[2]).toBe(ir);
      expect(emitter).toEqual({ language: 'test-lang' });
      // Exactly these keys, and the config's own objects.
      expect(options).toStrictEqual({
        namespace: ir.name,
        outputDir: tmpDir,
        overlayLookup: dummyOverlay,
        apiSurface: makeSurface(fullSdk),
        ...settings,
        // The models that the parser read `fieldHints` for.
        fieldHintTargets: { Owner: ['id'] },
        publicClient: undefined,
        publicClientOmitFields: ['client_secret'],
      });
      expect(options.operationHints).toBe(settings.operationHints);
      expect(options.fieldHints).toBe(settings.fieldHints);
      expect(options.overlayLookup).toBe(dummyOverlay);
    });
  });
});
