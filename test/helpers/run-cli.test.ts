import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEmitter, registerEmitter } from '../../src/engine/registry.js';
import { hermeticEnv, runCli, type CliRunOptions } from './run-cli.js';

// The CLI tests run the CLI in the process of the test (`runCli`). These
// tests compare such a run with a run of the bin in a real process, and they
// make sure that a run leaves the process and the modules of the test as
// they were.

const FIXTURES = fileURLToPath(new URL('../fixtures', import.meta.url));
/** The working directory of the tests, before the first run. */
const CWD = process.cwd();
const MINIMAL = join(FIXTURES, 'minimal.yml');

/** The source of an emitter that writes one file, for a config file. */
const emitterSource = (language: string): string =>
  `{ language: ${JSON.stringify(language)}, generateModels: () => [], generateEnums: () => [], generateResources: () => [], ` +
  `generateClient: () => [{ path: 'client.txt', content: 'client' }], generateErrors: () => [], generateTests: () => [], fileHeader: () => '' }`;

/** A compat snapshot with one symbol for each name. */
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

let tmp: string;
/** Write a file in the temporary directory and give its path. */
const write = (name: string, content: string): string => {
  const file = join(tmp, name);
  writeFileSync(file, content);
  return file;
};

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(os.tmpdir(), 'oagen-run-cli-')));
  write('baseline.json', snapshot('Pets', 'Owners'));
  write('candidate.json', snapshot('Pets'));
  // A smoke runner writes to the stdout and the stderr of `verify`: its stdio is `inherit`.
  for (const [name, code] of [
    ['smoke-pass.mjs', 0],
    ['smoke-fail.mjs', 1],
  ] as const) {
    write(
      name,
      `console.log('the smoke runner writes to stdout');\nconsole.error('the smoke runner writes to stderr');\nprocess.exit(${code});\n`,
    );
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** One call in a real process, then the same call in the process of the test. */
const both = async (args: string[], options: CliRunOptions = {}) => ({
  real: await runCli(args, { ...options, mode: 'process' }),
  here: await runCli(args, { ...options, mode: 'inprocess' }),
});

describe('runCli: a run in the process of the test gives what a real process gives', () => {
  const smoke = (runner: string): string[] => [
    'verify',
    '--lang',
    'pets',
    '--output',
    join(tmp, 'sdk'),
    '--raw-results',
    join(tmp, 'raw.json'),
    '--smoke-runner',
    join(tmp, runner),
  ];
  const cases: { name: string; args: () => string[]; options?: () => CliRunOptions; code: number }[] = [
    { name: '--help: Commander writes the help to stdout and exits with 0', args: () => ['--help'], code: 0 },
    { name: '--version: Commander exits with 0', args: () => ['--version'], code: 0 },
    { name: 'no argument: Commander writes the help to stderr and exits with 1', args: () => [], code: 1 },
    { name: 'a command that Commander does not know', args: () => ['nope'], code: 1 },
    {
      name: 'a required option that is absent',
      args: () => ['generate', '--spec', MINIMAL, '--output', join(tmp, 'out')],
      code: 1,
    },
    { name: 'an action that calls process.exit: parse without --spec', args: () => ['parse'], code: 1 },
    { name: 'a command that ends: parse', args: () => ['parse', '--spec', MINIMAL], code: 0 },
    {
      name: 'a command that fails: generate for a language without an emitter',
      args: () => ['generate', '--spec', MINIMAL, '--lang', 'nope', '--output', join(tmp, 'out')],
      code: 1,
    },
    {
      name: 'a config file that does not exist: the error comes before Commander runs',
      args: () => ['--config', join(tmp, 'absent.config.mjs'), 'parse', '--spec', MINIMAL],
      code: 1,
    },
    {
      name: 'a command that sets process.exitCode: compat-diff with a breaking change',
      args: () => ['compat-diff', '--baseline', join(tmp, 'baseline.json'), '--candidate', join(tmp, 'candidate.json')],
      code: 1,
    },
    {
      name: 'a working directory: a relative path, and the config file of the directory',
      args: () => ['generate', '--spec', 'minimal.yml', '--lang', 'node', '--output', join(tmp, 'dry'), '--dry-run'],
      options: () => ({ cwd: FIXTURES }),
      code: 0,
    },
    {
      name: 'an environment: OPENAPI_SPEC_PATH gives the spec',
      args: () => ['parse'],
      options: () => ({ env: { ...hermeticEnv(), OPENAPI_SPEC_PATH: MINIMAL } }),
      code: 0,
    },
    {
      name: 'a child with stdio inherit that passes: the smoke runner of verify',
      args: () => smoke('smoke-pass.mjs'),
      options: () => ({ cwd: tmp }),
      code: 0,
    },
    {
      name: 'a child with stdio inherit that fails: the smoke runner of verify',
      args: () => smoke('smoke-fail.mjs'),
      options: () => ({ cwd: tmp }),
      code: 1,
    },
  ];

  it.each(cases)('$name', async ({ args, options, code }) => {
    const { real, here } = await both(args(), options?.());
    expect(here).toEqual(real);
    expect(real.code).toBe(code);
    // No case passes with two empty results.
    expect(real.stdout + real.stderr).not.toBe('');
  });

  it('an exit stops the code that called it: generate --help writes no file', async () => {
    const config = write('help.config.mjs', `export default { emitters: [${emitterSource('pets')}] };\n`);
    const output = join(tmp, 'after-help');
    const args = ['generate', '--config', config, '--spec', MINIMAL, '--lang', 'pets', '--output', output];
    // Without `--help`, the command writes the file of the emitter.
    expect(await runCli(args, { mode: 'inprocess' })).toMatchObject({ code: 0, stderr: '' });
    expect(existsSync(join(output, 'client.txt'))).toBe(true);
    rmSync(output, { recursive: true });

    const { real, here } = await both([...args, '--help']);
    expect(here).toEqual(real);
    expect(here.code).toBe(0);
    // Commander calls `process.exit` after the help. Code that continues runs the command.
    expect(existsSync(output)).toBe(false);
  });

  it('the output of the smoke runner is in the result, in the order of the run', async () => {
    const run = await runCli(smoke('smoke-pass.mjs'), { mode: 'inprocess', cwd: tmp });
    expect(run.stderr).toBe('the smoke runner writes to stderr\n');
    const lines = run.stdout.split('\n');
    const step = lines.indexOf('Step 1: Smoke test + diff');
    const child = lines.indexOf('the smoke runner writes to stdout');
    const end = lines.indexOf('Verify: all checks passed');
    expect(step).toBeGreaterThan(-1);
    expect(child).toBeGreaterThan(step);
    expect(end).toBeGreaterThan(child);
  });

  it('an error that no code catches: exit code 1, and the report of Node without its first lines', async () => {
    const { real, here } = await both(['parse', '--spec', join(tmp, 'absent.yml')]);
    expect(real).toMatchObject({ code: 1, stdout: '' });
    expect(here).toMatchObject({ code: 1, stdout: '' });
    // The report of a real process starts with a line of Node itself, its source line and a mark.
    expect(real.stderr).toMatch(/^node:internal\/process\/promises:\d+\n/);
    expect(here.stderr).toMatch(/^\[Error: ENOENT: no such file or directory, open '[^']*absent\.yml'\] \{\n/);
    expect(here.stderr).toMatch(/\n\nNode\.js v\d+\.\d+\.\d+\n$/);
    expect(real.stderr.endsWith(here.stderr)).toBe(true);
  });
});

describe('runCli: a run in the process of the test leaves the process as it was', () => {
  const builtin = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
  /** Each piece of the process that a run sets. */
  const state = () => ({
    cwd: process.cwd(),
    argv: process.argv,
    env: { ...process.env },
    exitCode: process.exitCode,
    exit: process.exit,
    console: globalThis.console,
    stdoutWrite: process.stdout.write,
    stderrWrite: process.stderr.write,
    ownWrites: [Object.hasOwn(process.stdout, 'write'), Object.hasOwn(process.stderr, 'write')],
    uncaughtException: process.rawListeners('uncaughtException'),
    unhandledRejection: process.rawListeners('unhandledRejection'),
    execFileSync: builtin.execFileSync,
  });

  it.each<{ name: string; args: () => string[]; code: number }>([
    { name: 'a run that ends', args: () => ['parse', '--spec', MINIMAL], code: 0 },
    { name: 'a run that calls process.exit', args: () => ['parse'], code: 1 },
    {
      name: 'a run that sets process.exitCode',
      args: () => ['compat-diff', '--baseline', join(tmp, 'baseline.json'), '--candidate', join(tmp, 'candidate.json')],
      code: 1,
    },
    {
      name: 'a run with an error that no code catches',
      args: () => ['parse', '--spec', join(tmp, 'absent.yml')],
      code: 1,
    },
  ])('after $name', async ({ args, code }) => {
    const before = state();
    const run = await runCli(args(), {
      mode: 'inprocess',
      cwd: tmp,
      env: { ...hermeticEnv(), OAGEN_RUN_CLI_TEST: 'set for the run only', HOME: undefined },
    });
    expect(run.code).toBe(code);
    const after = state();
    // Each function and each object is the one of before, not an equal one.
    for (const key of Object.keys(before) as (keyof typeof before)[]) {
      if (typeof before[key] === 'function') expect(after[key], key).toBe(before[key]);
    }
    expect(after.console).toBe(before.console);
    expect(after.argv).toBe(before.argv);
    expect(after).toEqual(before);
    // No run before this one left the process in its directory.
    expect(after.cwd).toBe(CWD);
    expect(after.cwd).not.toBe(tmp);
  });

  it('gives the run its own argv, environment and working directory', async () => {
    const config = write(
      'state.config.mjs',
      `console.error(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), set: process.env.OAGEN_RUN_CLI_TEST, spec: process.env.OPENAPI_SPEC_PATH ?? null, dotenv: process.env.DOTENV_CONFIG_PATH }));\nexport default {};\n`,
    );
    const args = ['--config', config, 'parse', '--spec', MINIMAL];
    vi.stubEnv('OPENAPI_SPEC_PATH', 'a path of the developer');
    const { real, here } = await both(args, { cwd: tmp, env: { ...hermeticEnv(), OAGEN_RUN_CLI_TEST: 'yes' } });
    expect(here).toEqual(real);
    expect(JSON.parse(here.stderr)).toEqual({ args, cwd: tmp, set: 'yes', spec: null, dotenv: '/dev/null' });
  });

  it('keeps the output of the CLI away from a spy of the test', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const run = await runCli(['parse', '--spec', MINIMAL], { mode: 'inprocess' });
    expect(run.stdout).toContain('"name": "Minimal API"');
    expect(log).not.toHaveBeenCalled();
    expect(out).not.toHaveBeenCalled();
    // The spy of the test is active again after the run.
    console.log('after the run');
    expect(log).toHaveBeenCalledWith('after the run');
  });

  it('runs one call at a time', async () => {
    const titles = ['One', 'Two', 'Three', 'Four'];
    const runs = await Promise.all(
      titles.map((title) => {
        const dir = join(tmp, `cwd-${title}`);
        mkdirSync(dir);
        writeFileSync(
          join(dir, 'spec.json'),
          JSON.stringify({ openapi: '3.1.0', info: { title, version: '1' }, paths: {} }),
        );
        // Each run reads `spec.json` of its own working directory.
        return runCli(['parse', '--spec', 'spec.json'], { mode: 'inprocess', cwd: dir });
      }),
    );
    expect(runs.map((run) => [run.code, run.stderr, JSON.parse(run.stdout).name])).toEqual(
      titles.map((title) => [0, '', title]),
    );
  });
});

describe('runCli: a run in the process of the test has modules of its own', () => {
  it('gives each run empty registries, and leaves the registry of the test as it was', async () => {
    registerEmitter({
      language: 'of-the-test',
      generateModels: () => [],
      generateEnums: () => [],
      generateResources: () => [],
      generateClient: () => [],
      generateErrors: () => [],
      generateTests: () => [],
      fileHeader: () => '',
    });
    const registry = await import('../../src/engine/registry.js');
    const config = write('one.config.mjs', `export default { emitters: [${emitterSource('of-the-config')}] };\n`);
    const generate = (lang: string, ...more: string[]) =>
      both(['generate', '--spec', MINIMAL, '--lang', lang, '--output', join(tmp, 'registry'), '--dry-run', ...more]);

    // The emitter of the test is not in the registry of a run.
    const first = await generate('of-the-test', '--config', config);
    expect(first.here).toEqual(first.real);
    expect(first.here.stderr).toContain('Unknown language: of-the-test. Available: of-the-config\n');
    // The emitter of the config is there for the run with the config,
    const second = await generate('of-the-config', '--config', config);
    expect(second.here).toEqual(second.real);
    expect(second.here).toMatchObject({ code: 0, stderr: '' });
    // and it is not there for the next run.
    const third = await generate('of-the-config');
    expect(third.here).toEqual(third.real);
    expect(third.here.stderr).toContain('Unknown language: of-the-config. Available: (none)\n');

    // The modules of the test are the modules of before the runs.
    expect(await import('../../src/engine/registry.js')).toBe(registry);
    expect(registry.getEmitter).toBe(getEmitter);
    expect(getEmitter('of-the-test').language).toBe('of-the-test');
    expect(() => getEmitter('of-the-config')).toThrow('Unknown language: of-the-config. Available: of-the-test');
  });

  it('evaluates a config file again for each run', async () => {
    // The module counts its evaluations in the process: a real process starts at 1 each time.
    const config = write(
      'counter.config.mjs',
      `globalThis.oagenRunCliTestLoads = (globalThis.oagenRunCliTestLoads ?? 0) + 1;\nlet runs = 0;\nruns += 1;\nconsole.error(\`run \${runs} of this module\`);\nexport default {};\n`,
    );
    const args = ['--config', config, 'parse', '--spec', MINIMAL];
    const first = await runCli(args, { mode: 'inprocess' });
    const second = await runCli(args, { mode: 'inprocess' });
    expect([first.stderr, second.stderr]).toEqual(['run 1 of this module\n', 'run 1 of this module\n']);
    expect((globalThis as { oagenRunCliTestLoads?: number }).oagenRunCliTestLoads).toBe(2);
    delete (globalThis as { oagenRunCliTestLoads?: number }).oagenRunCliTestLoads;
  });

  it('stops when the CLI loads a file that changed after its first load', async () => {
    const one = 'export default { docUrl: "https://one.example" };\n';
    const config = write('changes.config.mjs', one);
    const args = ['--config', config, 'parse', '--spec', MINIMAL];
    expect(await runCli(args, { mode: 'inprocess' })).toMatchObject({ code: 0, stderr: '' });
    // The same content a second time is the content that vitest has.
    writeFileSync(config, one);
    expect(await runCli(args, { mode: 'inprocess' })).toMatchObject({ code: 0, stderr: '' });

    writeFileSync(config, 'export default { docUrl: 1 };\n');
    await expect(runCli(args, { mode: 'inprocess' })).rejects.toThrow(
      `The CLI loaded ${config}, and the file changed after its first load.`,
    );
    // A real process reads the new content, and the runner is ready for the next call.
    expect((await runCli(args, { mode: 'process' })).code).toBe(0);
    expect(await runCli(['--version'], { mode: 'inprocess' })).toEqual({ code: 0, stdout: '0.0.1\n', stderr: '' });
  });
});

describe('runCli: the mode and the log', () => {
  /** A config file that writes the id of the process that loads it. */
  const pidConfig = () => write('pid.config.mjs', 'console.error(process.pid);\nexport default {};\n');

  it.each<{ mode: string | undefined; own: boolean }>([
    { mode: undefined, own: true },
    { mode: 'inprocess', own: true },
    { mode: 'process', own: false },
  ])('OAGEN_CLI_TESTS=$mode: the process of the test runs the CLI: $own', async ({ mode, own }) => {
    vi.stubEnv('OAGEN_CLI_TESTS', mode);
    const run = await runCli(['--config', pidConfig(), 'parse', '--spec', MINIMAL]);
    expect(run.code).toBe(0);
    expect(run.stderr.trim() === String(process.pid)).toBe(own);
  });

  it('the mode of a call comes before OAGEN_CLI_TESTS', async () => {
    const args = ['--config', pidConfig(), 'parse', '--spec', MINIMAL];
    vi.stubEnv('OAGEN_CLI_TESTS', 'process');
    expect((await runCli(args, { mode: 'inprocess' })).stderr.trim()).toBe(String(process.pid));
    vi.stubEnv('OAGEN_CLI_TESTS', 'inprocess');
    expect((await runCli(args, { mode: 'process' })).stderr.trim()).not.toBe(String(process.pid));
  });

  it('refuses a value of OAGEN_CLI_TESTS that is not a mode', async () => {
    vi.stubEnv('OAGEN_CLI_TESTS', 'both');
    await expect(runCli(['--version'])).rejects.toThrow(
      'OAGEN_CLI_TESTS must be "process" or "inprocess". It is "both".',
    );
  });

  it('writes one line for each call to the directory that OAGEN_CLI_TESTS_LOG names', async () => {
    const directory = join(tmp, 'log');
    vi.stubEnv('OAGEN_CLI_TESTS_LOG', directory);
    await runCli(['--version'], { mode: 'inprocess' });
    await runCli(['parse'], { mode: 'process', cwd: tmp });
    const lines = readFileSync(join(directory, 'run-cli.test.ts.jsonl'), 'utf-8').trim().split('\n');
    const call = {
      file: fileURLToPath(import.meta.url),
      test: 'runCli: the mode and the log > writes one line for each call to the directory that OAGEN_CLI_TESTS_LOG names',
    };
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { ...call, call: 1, mode: 'inprocess', args: ['--version'], code: 0, stdout: '0.0.1\n', stderr: '' },
      {
        ...call,
        call: 2,
        mode: 'process',
        args: ['parse'],
        cwd: tmp,
        code: 1,
        stdout: '',
        stderr: 'error: --spec <path> or OPENAPI_SPEC_PATH env var is required\n',
      },
    ]);
  });
});
