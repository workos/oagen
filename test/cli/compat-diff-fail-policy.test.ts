import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compatDiffCommand } from '../../src/cli/compat-diff.js';
import type { CompatParameter, CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { COMPAT_SCHEMA_VERSION } from '../../src/compat/schema.js';

// Follow-up of #817. `compat-diff` and `verify` each decided with their own
// expression. Now the two ask one function (`applyCompatFailPolicy`).
// `compat-diff` gets its level from `--fail-on` and reads no approval, so its
// exit codes are the same. One thing changes: a level that is not known
// stops the command. Before, it was read as `breaking`.

const parameter = (publicName: string): CompatParameter => ({
  publicName,
  position: 0,
  required: false,
  nullable: false,
  hasDefault: true,
  passing: 'options_object',
  type: { name: 'string' },
  sensitivity: { order: false, publicName: false, requiredness: true, type: true },
});
const symbol = (fqName: string, more?: Partial<CompatSymbol>): CompatSymbol => ({
  id: `symbol:${fqName}`,
  kind: 'service_accessor',
  fqName,
  displayName: fqName,
  visibility: 'public',
  stability: 'stable',
  sourceKind: 'generated_service_wrapper',
  ...more,
});
const list = (parameterName: string) =>
  symbol('Pets.list', { kind: 'callable', ownerFqName: 'Pets', parameters: [parameter(parameterName)] });
const snapshot = (symbols: CompatSymbol[]): CompatSnapshot => ({
  schemaVersion: COMPAT_SCHEMA_VERSION,
  source: { extractedAt: '2026-01-01T00:00:00.000Z', language: 'node' },
  policies: {
    callerUsesParamNames: false,
    constructorOrderMatters: false,
    constructorParameterNamesArePublicApi: false,
    methodParameterNamesArePublicApi: false,
    overloadsArePublicApi: false,
    arityIsPublicApi: false,
  },
  symbols,
});

// The candidate of each change, against the baseline `Pets`, `Pets.list(max)`
// and `Owners`.
const BASELINE = snapshot([symbol('Pets'), list('max'), symbol('Owners')]);
const CANDIDATES = {
  'no change': BASELINE,
  // `symbol_added`.
  additive: snapshot([symbol('Pets'), list('max'), symbol('Owners'), symbol('Toys')]),
  // `parameter_renamed`, soft-risk where the names of parameters are not public.
  'soft-risk': snapshot([symbol('Pets'), list('limit'), symbol('Owners')]),
  // `symbol_removed`.
  breaking: snapshot([symbol('Pets'), list('max')]),
};
type Change = keyof typeof CANDIDATES;

describe('#G12 compat-diff: the fail policy decides the exit code', () => {
  let tmp: string;
  let log: string[];

  beforeEach(() => {
    tmp = mkdtempSync(join(os.tmpdir(), 'oagen-compat-diff-policy-'));
    log = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void log.push(args.join(' ')));
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    rmSync(tmp, { recursive: true, force: true });
  });

  const files = (change: Change) => {
    const baseline = join(tmp, 'baseline.json');
    const candidate = join(tmp, 'candidate.json');
    writeFileSync(baseline, JSON.stringify(BASELINE));
    writeFileSync(candidate, JSON.stringify(CANDIDATES[change]));
    return { baseline, candidate };
  };

  // The exit codes of before: `--fail-on` decides, and `breaking` is the default.
  it.each<{ failOn: string | undefined; fails: Change[] }>([
    { failOn: undefined, fails: ['breaking'] },
    { failOn: 'breaking', fails: ['breaking'] },
    { failOn: 'soft-risk', fails: ['soft-risk', 'breaking'] },
    { failOn: 'none', fails: [] },
  ])('with --fail-on $failOn, the command fails on $fails', async ({ failOn, fails }) => {
    for (const change of Object.keys(CANDIDATES) as Change[]) {
      process.exitCode = undefined;
      await compatDiffCommand({ ...files(change), failOn });
      expect(process.exitCode, change).toBe(fails.includes(change) ? 1 : undefined);
    }
  });

  it.each(['bogus', '', 'None', 'soft_risk'])(
    'stops on the unknown level %j before it reads a file',
    async (failOn) => {
      // Before: the level was read as `breaking`, and this run gave exit 0.
      const output = join(tmp, 'report.json');
      await expect(compatDiffCommand({ ...files('soft-risk'), failOn, output })).rejects.toMatchObject({
        name: 'CommandError',
        exitCode: 1,
        message: `error: --fail-on: unknown fail level ${JSON.stringify(failOn)}. The levels are "none", "breaking", "soft-risk".`,
      });
      expect(log).toEqual([]);
      expect(existsSync(output)).toBe(false);
      // The files are not read: the error is the same without them.
      await expect(
        compatDiffCommand({ baseline: join(tmp, 'no-such.json'), candidate: join(tmp, 'no-such.json'), failOn }),
      ).rejects.toThrow('unknown fail level');
    },
  );

  it('through the CLI: the exit codes, and the error of an unknown level', async () => {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const cli = (...args: string[]): Promise<{ code: number; stderr: string }> =>
      new Promise((done) => {
        execFile(
          process.execPath,
          [join(root, 'node_modules/tsx/dist/cli.mjs'), join(root, 'src/cli/index.ts'), 'compat-diff', ...args],
          { cwd: tmp, env: { ...process.env, OPENAPI_SPEC_PATH: undefined, DOTENV_CONFIG_PATH: '/dev/null' } },
          (error, _stdout, stderr) =>
            done({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stderr }),
        );
      });
    const { baseline, candidate } = files('soft-risk');
    const paths = ['--baseline', baseline, '--candidate', candidate];

    expect(
      await Promise.all([
        cli(...paths),
        cli(...paths, '--fail-on', 'breaking'),
        cli(...paths, '--fail-on', 'soft-risk'),
        cli(...paths, '--fail-on', 'none'),
        cli(...paths, '--fail-on', 'bogus'),
      ]),
    ).toEqual([
      { code: 0, stderr: '' },
      { code: 0, stderr: '' },
      { code: 1, stderr: '' },
      { code: 0, stderr: '' },
      {
        code: 1,
        stderr: 'error: --fail-on: unknown fail level "bogus". The levels are "none", "breaking", "soft-risk".\n',
      },
    ]);
  }, 120_000);
});
