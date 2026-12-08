import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, '../../src/cli/index.ts');
const FIXTURES = resolve(__dirname, '../fixtures');

// Each test of this file starts the bin entry (`src/cli/index.ts`) in a real
// process.
function run(
  args: string[],
  env?: Record<string, string>,
  opts?: { cwd?: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'node',
      ['--import', 'tsx', CLI, ...args],
      {
        cwd: opts?.cwd,
        env: { ...process.env, ...env, OPENAPI_SPEC_PATH: undefined, DOTENV_CONFIG_PATH: '/dev/null' },
      },
      (error, stdout, stderr) => {
        resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr });
      },
    );
  });
}

describe('CLI', () => {
  describe('parse', () => {
    it('exits 1 with error when --spec is missing and OPENAPI_SPEC_PATH is unset', async () => {
      const result = await run(['parse'], { OPENAPI_SPEC_PATH: '' });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('--spec <path> or OPENAPI_SPEC_PATH env var is required');
    });

    it('parses a valid spec and outputs JSON', async () => {
      const result = await run(['parse', '--spec', `${FIXTURES}/minimal.yml`]);

      expect(result.code).toBe(0);
      const ir = JSON.parse(result.stdout);
      expect(ir.name).toBe('Minimal API');
    });

    it('exits 1 when spec file does not exist', async () => {
      const result = await run(['parse', '--spec', 'nonexistent.yml']);

      expect(result.code).toBe(1);
      expect(result.stderr).not.toBe('');
    });
  });

  describe('generate', () => {
    it('exits 1 with error when --spec is missing and OPENAPI_SPEC_PATH is unset', async () => {
      const result = await run(['generate', '--lang', 'node', '--output', '/tmp/test-out'], { OPENAPI_SPEC_PATH: '' });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('--spec <path> or OPENAPI_SPEC_PATH env var is required');
    });

    it('exits 1 when --lang is missing', async () => {
      const result = await run(['generate', '--spec', `${FIXTURES}/minimal.yml`, '--output', '/tmp/test-out']);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('--lang');
    });

    it('exits 1 when --output is missing', async () => {
      const result = await run(['generate', '--spec', `${FIXTURES}/minimal.yml`, '--lang', 'node']);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('--output');
    });

    it('--dry-run lists files without writing to disk', async () => {
      const result = await run(
        [
          'generate',
          '--spec',
          `${FIXTURES}/minimal.yml`,
          '--lang',
          'node',
          '--output',
          '/tmp/oagen-dry-run-test',
          '--dry-run',
        ],
        undefined,
        { cwd: FIXTURES },
      );

      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/\.ts/);
    });
  });
});

// The bin entry is a thin file: it imports `dotenv/config`, awaits
// `createProgram(process.argv)` and calls `program.parse()`. These tests make
// sure that the process of a user ends as it did when the entry held the
// full program.
describe('CLI: the bin entry in a real process', () => {
  let tmp: string;
  /** The source of an emitter that writes one file, for a config file. */
  const emitter = `{ language: 'from-config', generateModels: () => [], generateEnums: () => [], generateResources: () => [], generateClient: () => [{ path: 'client.txt', content: 'client' }], generateErrors: () => [], generateTests: () => [], fileHeader: () => '' }`;
  const write = (name: string, content: string): string => {
    const file = join(tmp, name);
    writeFileSync(file, content);
    return file;
  };

  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(join(os.tmpdir(), 'oagen-bin-entry-')));
  });

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  describe('the exits of Commander', () => {
    it('--help prints the help of the program on stdout and exits 0', async () => {
      const result = await run(['--help']);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout.startsWith('Usage: oagen [options] [command]\n')).toBe(true);
      expect(result.stdout).toContain('--config <path>');
      expect(result.stdout).toContain('generate [options]');
    });

    it('--version prints the version and exits 0', async () => {
      expect(await run(['--version'])).toEqual({ code: 0, stdout: '0.0.1\n', stderr: '' });
    });

    it('prints the help on stderr and exits 1 when no command is given', async () => {
      const result = await run([]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.startsWith('Usage: oagen [options] [command]\n')).toBe(true);
    });

    it('exits 1 for a command that is not known', async () => {
      expect(await run(['nope'])).toEqual({ code: 1, stdout: '', stderr: "error: unknown command 'nope'\n" });
    });

    it('exits 1 for an option that is not known', async () => {
      expect(await run(['--nope'])).toEqual({ code: 1, stdout: '', stderr: "error: unknown option '--nope'\n" });
    });
  });

  describe('the config file', () => {
    it('is loaded before Commander runs, with --config before or after the command', async () => {
      const config = write('emitter.config.mjs', `export default { emitters: [${emitter}] };\n`);
      const generate = ['generate', '--spec', `${FIXTURES}/minimal.yml`, '--lang', 'from-config', '--dry-run'];
      const output = ['--output', join(tmp, 'out')];

      const before = await run(['--config', config, ...generate, ...output]);
      const after = await run([...generate, ...output, '--config', config]);

      // The emitter of the config file is registered when the command runs.
      expect(before).toEqual({ code: 0, stdout: expect.stringContaining('client.txt'), stderr: '' });
      expect(after).toEqual(before);
    });

    it('exits 1 with the error and its hint when the config file does not exist', async () => {
      const config = join(tmp, 'absent.config.mjs');

      expect(await run(['--config', config, 'parse', '--spec', `${FIXTURES}/minimal.yml`])).toEqual({
        code: 1,
        stdout: '',
        stderr: `ConfigLoadError: Config file not found: ${config}\nHint: Check that the path passed to --config exists.\n`,
      });
    });
  });

  describe('the end of the process', () => {
    it('exits 1 with the error of a command that fails', async () => {
      const result = await run(['generate', '--spec', `${FIXTURES}/minimal.yml`, '--lang', 'nope', '--output', tmp]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.split('\n')[0]).toBe('RegistryError: Unknown language: nope. Available: (none)');
    });

    it('ends at once when a command fails, also while a timer is active', async () => {
      // The timer keeps a process for ten minutes, and `process.exit` does not
      // wait for it. A process that waits makes this test time out.
      const config = write('timer.config.mjs', 'setInterval(() => {}, 600_000);\nexport default {};\n');

      const result = await run([
        '--config',
        config,
        'generate',
        '--spec',
        `${FIXTURES}/minimal.yml`,
        '--lang',
        'nope',
        '--output',
        tmp,
      ]);

      expect(result.code).toBe(1);
      expect(result.stderr.split('\n')[0]).toBe('RegistryError: Unknown language: nope. Available: (none)');
    });

    it('exits with process.exitCode when a command sets it: compat-diff with a breaking change', async () => {
      const snapshot = (...names: string[]): string =>
        JSON.stringify({
          schemaVersion: '1',
          source: { extractedAt: '2026-01-01T00:00:00.000Z', language: 'node' },
          policies: {
            callerUsesParamNames: false,
            constructorOrderMatters: false,
            constructorParameterNamesArePublicApi: false,
            methodParameterNamesArePublicApi: false,
            overloadsArePublicApi: false,
            arityIsPublicApi: false,
          },
          symbols: names.map((fqName) => ({
            id: `symbol:${fqName}`,
            kind: 'service_accessor',
            fqName,
            displayName: fqName,
            visibility: 'public',
            stability: 'stable',
            sourceKind: 'generated_service_wrapper',
          })),
        });
      const baseline = write('baseline.json', snapshot('Pets', 'Owners'));
      const paths = (candidate: string) => ['compat-diff', '--baseline', baseline, '--candidate', candidate];

      const breaking = await run(paths(write('breaking.json', snapshot('Pets'))));
      const same = await run(paths(baseline));

      expect(breaking.code).toBe(1);
      expect(breaking.stderr).toBe('');
      expect(breaking.stdout).toContain('[symbol_removed] Owners');
      expect(same.code).toBe(0);
      expect(same.stderr).toBe('');
    });
  });

  describe('dotenv', () => {
    /** `node --import <this>` loads TypeScript from each working directory. */
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    /** Start the bin in `cwd` and let dotenv read the `.env` file there: `run` points dotenv at `/dev/null`. */
    const runWithDotenv = (cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((done) => {
        execFile(
          process.execPath,
          ['--import', tsx, CLI, ...args],
          { cwd, env: { ...process.env, OPENAPI_SPEC_PATH: undefined, DOTENV_CONFIG_PATH: undefined } },
          (error, stdout, stderr) => {
            done({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr });
          },
        );
      });

    it('reads the .env file of the working directory before the CLI reads the environment', async () => {
      const dir = mkdtempSync(join(tmp, 'dotenv-'));
      writeFileSync(join(dir, '.env'), `OPENAPI_SPEC_PATH=${FIXTURES}/minimal.yml\n`);
      const empty = mkdtempSync(join(tmp, 'no-dotenv-'));

      const withFile = await runWithDotenv(dir, ['parse']);
      const without = await runWithDotenv(empty, ['parse']);

      expect(withFile.code).toBe(0);
      expect(JSON.parse(withFile.stdout).name).toBe('Minimal API');
      expect(without.code).toBe(1);
      expect(without.stderr).toContain('--spec <path> or OPENAPI_SPEC_PATH env var is required');
    });
  });
});
