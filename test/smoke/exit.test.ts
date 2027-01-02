import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const node = [process.execPath, '--import', import.meta.resolve('tsx')];

// A pipe holds 64 KiB. A script that calls `process.exit` after it prints
// makes no more than two write attempts, so no more than two times that size
// can arrive. Each large output of this file is larger.
const pipeBuffer = 64 * 1024;

// A script takes some seconds when the machine is busy. A script that does
// not exit stops after this time.
const timeout = 60_000;

// The real path: a script reads its own directory from `import.meta.url`.
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oagen-smoke-exit-')));
const input = (name: string) => join(dir, name);

// `sdk-test.ts` starts the runner `sdk-<lang>.ts` that is beside it, and the
// repository has no runner. So the directory gets a copy of the scripts with
// a runner for the language "fake". The copy imports `src` through a link,
// and `npx` of `sdk-test.ts` finds tsx and tsc through the `node_modules` link.
// A contributor can have a runner of an emitter project in `scripts/smoke`.
// The copy leaves out each runner, so "fake" is its only language.
const runner = /^sdk-(?!test\.ts$).+\.ts$/;
const script = (name: string) => join(root, 'scripts/smoke', name);
const copied = (name: string) => join(dir, 'scripts/smoke', name);

// The reader takes 1 KiB each 5 ms. A script writes its report faster, so
// the pipe becomes full while the script has more to write.
const slowReader = '"$NODE" "$READER"';

// This reader takes one block and holds the pipe for some time. Then it
// closes the pipe.
const earlyCloser = '{ dd bs=4096 count=1 >/dev/null 2>&1; sleep 0.3; }';

const operations = 2000;
const operation = (i: number) => `retrieveWidgetNumber${String(i).padStart(4, '0')}`;

/** One captured exchange for each operation. */
function results(source: string, outcome: string, method = 'GET', status = 200) {
  const exchanges = Array.from({ length: operations }, (_, i) => {
    const name = operation(i);
    const request = { method, path: `/widgets${i}`, queryParams: {}, body: null };
    const response = { status, body: { name: 'a' } };
    return { operationId: `Widgets.${name}`, service: 'Widgets', operationName: name, request, response, outcome };
  });
  return { source, timestamp: '2027-01-01T00:00:00.000Z', specVersion: '1.0.0', exchanges };
}

beforeAll(() => {
  const file = (name: string, content: unknown) => writeFileSync(input(name), JSON.stringify(content));
  file('raw.json', results('raw', 'success'));
  // Each operation gives one CRITICAL finding of four lines.
  file('skipped.json', results('sdk-fake', 'skipped'));
  // Each operation gives one INFO line, and the exit code is 0.
  file('created.json', results('sdk-fake', 'success', 'GET', 201));
  // The spec has GET for each path, so each exchange gives one CRITICAL line.
  file('posted.json', results('sdk-node', 'success', 'POST'));
  file('got.json', results('sdk-node', 'success'));
  const paths = Object.fromEntries(
    Array.from({ length: operations }, (_, i) => [
      `/widgets${i}`,
      { get: { operationId: operation(i), responses: { 200: { description: 'ok' } } } },
    ]),
  );
  file('spec.json', { openapi: '3.1.0', info: { title: 't', version: '1.0.0' }, paths });
  writeFileSync(input('cut.json'), '{"skipOperations": [');

  writeFileSync(
    input('reader.mjs'),
    [
      "import { readSync, writeSync } from 'node:fs';",
      'const block = Buffer.alloc(1024);',
      'const wait = new Int32Array(new SharedArrayBuffer(4));',
      'for (let size; (size = readSync(0, block)) > 0; ) {',
      '  writeSync(1, block.subarray(0, size));',
      '  Atomics.wait(wait, 0, 0, 5);',
      '}',
    ].join('\n'),
  );

  const filter = (source: string) => !runner.test(basename(source));
  cpSync(join(root, 'scripts'), join(dir, 'scripts'), { recursive: true, filter });
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  cpSync(join(root, 'tsconfig.json'), join(dir, 'tsconfig.json'));
  symlinkSync(join(root, 'src'), join(dir, 'src'));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  // The runner copies the results that FAKE_RESULTS names, or it exits with
  // the code in FAKE_EXIT.
  writeFileSync(
    copied('sdk-fake.ts'),
    [
      "import { copyFileSync } from 'node:fs';",
      "const code = Number(process.env.FAKE_EXIT ?? '0');",
      "if (code === 0) copyFileSync(process.env.FAKE_RESULTS ?? '', 'smoke-results-sdk-fake.json');",
      'console.log(`fake runner: exit ${code}`);',
      'process.exitCode = code;',
    ].join('\n'),
  );

  // An SDK with one type error.
  mkdirSync(input('sdk'));
  writeFileSync(
    input('sdk/tsconfig.json'),
    '{ "compilerOptions": { "noEmit": true, "strict": true }, "files": ["index.ts"] }',
  );
  writeFileSync(input('sdk/index.ts'), 'export const count: number = "one";\n');
});

// The functions that stop the processes that are still alive.
const stops = new Set<() => void>();

/**
 * Stop `child` with `stop` when it is still alive near the end of the time
 * of a test, and at the end of the file. Thus no test leaves a process when
 * it passes, fails or takes too long.
 */
function limit(child: ChildProcess, stop: () => void) {
  const end = () => {
    try {
      stop();
    } catch {
      // The process is gone.
    }
  };
  const timer = setTimeout(end, timeout - 5000);
  stops.add(end);
  child.once('close', () => {
    clearTimeout(timer);
    stops.delete(end);
  });
}

afterAll(() => {
  for (const stop of stops) stop();
  rmSync(dir, { recursive: true, force: true });
});

/** One run of a script. `cwd` is the name of its directory, which `prepare` fills. */
interface Run {
  cwd: string;
  script: string;
  args?: string[];
  env?: Record<string, string>;
  prepare?: (cwd: string) => void;
}

let runs = 0;

/**
 * The options of `spawn` for one run, in a new directory. The scripts write
 * their result files into the working directory. No API key, spec path or
 * `.env` file of the machine reaches a script, and `npx` does not use the
 * network.
 */
function options({ cwd, env, prepare }: Run) {
  const path = input(`run-${runs++}-${cwd}`);
  mkdirSync(path);
  prepare?.(path);
  const none = { OPENAPI_SPEC_PATH: undefined, SMOKE_CONFIG: undefined, API_KEY: undefined, T_API_KEY: undefined };
  const fixed = { DOTENV_CONFIG_PATH: '/dev/null', npm_config_offline: 'true', NODE: process.execPath };
  return { cwd: path, env: { ...process.env, ...none, ...fixed, READER: input('reader.mjs'), ...env } };
}

/** Run a script and read its output through the pipes of `spawn`. Use it for a small output. */
async function plain(run: Run) {
  const child = spawn(node[0], [...node.slice(1), run.script, ...(run.args ?? [])], {
    ...options(run),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  limit(child, () => child.kill('SIGKILL'));
  const [status, stdout, stderr] = await Promise.all([
    once(child, 'close').then(([code]) => code as number | null),
    text(child.stdout!),
    text(child.stderr!),
  ]);
  return { status, stdout, stderr };
}

/**
 * Run a script with stdout in a file, and stderr also for `both`. A file
 * takes each write at once, so it has all the output in the order of the
 * writes.
 */
async function toFile(run: Run, both = false) {
  const settings = options(run);
  const path = `${settings.cwd}.txt`;
  const fd = openSync(path, 'w');
  const child = spawn(node[0], [...node.slice(1), run.script, ...(run.args ?? [])], {
    ...settings,
    stdio: ['ignore', fd, both ? fd : 'ignore'],
  });
  limit(child, () => child.kill('SIGKILL'));
  const [status] = (await once(child, 'close')) as [number | null];
  closeSync(fd);
  return { status, output: readFileSync(path, 'utf8') };
}

/**
 * Run `<script> | <reader>` in a shell, so the script writes to a pipe of
 * the shell. The pipes that `spawn` makes are sockets, and a socket holds
 * more than a pipe on Linux. With `both`, stderr goes through the same pipe,
 * as with `2>&1`. With `pipefail`, the status of the shell is the exit code
 * of the script.
 */
async function piped(run: Run, reader = slowReader, both = false) {
  // The shell leads a process group, so one signal stops the shell, the
  // script and the reader. A script that does not exit then gives the status `null`.
  const command = `set -o pipefail; "$@" ${both ? '2>&1' : ''} | ${reader}`;
  const child = spawn('bash', ['-c', command, 'bash', ...node, run.script, ...(run.args ?? [])], {
    ...options(run),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  limit(child, () => process.kill(-child.pid!, 'SIGKILL'));
  const [status, stdout, stderr] = await Promise.all([
    once(child, 'close').then(([code]) => code as number | null),
    text(child.stdout!),
    text(child.stderr!),
  ]);
  return { status, stdout, stderr };
}

const findings = ['--raw', input('raw.json'), '--sdk', input('skipped.json')];
/** Put the SDK results that `validate.ts` reads into the directory of a run. */
const validated = (name: string) => (cwd: string) => cpSync(input(name), join(cwd, 'smoke-results-sdk-node.json'));

describe.concurrent('smoke scripts: output through a pipe before the exit (#1060)', { timeout }, () => {
  it.each<Run & { name: string; status: number }>([
    { name: 'diff.ts with CRITICAL findings', cwd: 'diff', script: script('diff.ts'), args: findings, status: 1 },
    {
      name: 'validate.ts with CRITICAL findings',
      cwd: 'validate',
      script: script('validate.ts'),
      env: { OPENAPI_SPEC_PATH: input('spec.json') },
      prepare: validated('posted.json'),
      status: 1,
    },
    {
      name: 'sdk-test.ts with CRITICAL findings of its diff step',
      cwd: 'sdk-test',
      script: copied('sdk-test.ts'),
      args: ['--lang', 'fake', '--raw-results', input('raw.json')],
      env: { FAKE_RESULTS: input('skipped.json') },
      status: 1,
    },
    {
      name: 'diff.ts with INFO findings',
      cwd: 'diff-info',
      script: script('diff.ts'),
      args: ['--raw', input('raw.json'), '--sdk', input('created.json')],
      status: 0,
    },
  ])('prints the whole output of $name', async (run) => {
    const expected = await toFile(run);
    expect(Buffer.byteLength(expected.output)).toBeGreaterThan(2 * pipeBuffer);
    expect(expected.status).toBe(run.status);

    const result = await piped(run);
    expect(result.stdout).toBe(expected.output);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(run.status);
  });

  // A directory with the name of the findings file stops the write of that
  // file, after the script printed its report.
  it('prints the whole report and then the message when diff.ts stops with an error', async () => {
    const prepare = (cwd: string) => mkdirSync(join(cwd, 'smoke-diff-findings.json'));
    const run = { cwd: 'diff-crash', script: script('diff.ts'), args: findings, prepare };
    const expected = await toFile(run, true);
    const message = expected.output.indexOf('Smoke diff crashed: Error: EISDIR');
    expect(message).toBeGreaterThan(2 * pipeBuffer);
    expect(message).toBeGreaterThan(expected.output.indexOf('All clear: '));
    expect(expected.status).toBe(1);

    const result = await piped(run, slowReader, true);
    expect(result.stdout).toBe(expected.output);
    expect(result.status).toBe(1);
  });

  it('exits with the code of the report when the reader closes the pipe early', async () => {
    const result = await piped({ cwd: 'diff-early', script: script('diff.ts'), args: findings }, earlyCloser);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(1);
  });

  it.each<Run & { name: string; status: number; stdout?: string; stderr: string }>([
    {
      name: 'diff.ts without the raw results',
      cwd: 'diff-raw',
      script: script('diff.ts'),
      args: ['--raw', 'gone.json', '--sdk', input('skipped.json')],
      status: 1,
      stderr: "Failed to read raw results from gone.json: ENOENT: no such file or directory, open 'gone.json'\n",
    },
    {
      name: 'diff.ts without the SDK results',
      cwd: 'diff-sdk',
      script: script('diff.ts'),
      args: ['--raw', input('raw.json'), '--sdk', 'gone.json'],
      status: 1,
      stderr: "Failed to read SDK results from gone.json: ENOENT: no such file or directory, open 'gone.json'\n",
    },
    {
      name: 'validate.ts without OPENAPI_SPEC_PATH',
      cwd: 'validate-env',
      script: script('validate.ts'),
      status: 1,
      stderr: 'OPENAPI_SPEC_PATH environment variable is required\n',
    },
    {
      name: 'validate.ts without the SDK results',
      cwd: 'validate-results',
      script: script('validate.ts'),
      env: { OPENAPI_SPEC_PATH: input('spec.json') },
      status: 1,
      stdout: `Loading raw spec from ${input('spec.json')}...\nFound ${operations} operations in spec\n`,
      stderr:
        'Failed to read results from smoke-results-sdk-node.json: ' +
        "ENOENT: no such file or directory, open 'smoke-results-sdk-node.json'\n",
    },
    {
      name: 'raw.ts without an API key',
      cwd: 'raw-key',
      script: script('raw.ts'),
      args: ['--spec', input('spec.json')],
      status: 1,
      stdout: 'Parsing spec...\n',
      stderr: 'API key is required. Set T_API_KEY or API_KEY environment variable.\n',
    },
    {
      name: 'baseline.ts without a spec',
      cwd: 'baseline-spec',
      script: script('baseline.ts'),
      status: 1,
      stderr: 'OpenAPI spec path is required. Set OPENAPI_SPEC_PATH env var or pass --spec <path>.\n',
    },
    {
      name: 'sdk-test.ts without --lang',
      cwd: 'sdk-test-lang',
      script: script('sdk-test.ts'),
      status: 1,
      stderr: '--lang is required (e.g. --lang node, --lang ruby)\n',
    },
    {
      name: 'sdk-test.ts without a runner for the language',
      cwd: 'sdk-test-runner',
      script: copied('sdk-test.ts'),
      args: ['--lang', 'cobol'],
      status: 1,
      stderr:
        `No smoke runner found for language "cobol" (expected ${copied('sdk-cobol.ts')})\n` +
        'Available runners:\n  --lang fake\n',
    },
    {
      name: 'sdk-test.ts with an SDK that has a type error',
      cwd: 'sdk-test-types',
      script: copied('sdk-test.ts'),
      args: ['--lang', 'fake', '--sdk-path', input('sdk')],
      status: 2,
      stdout: `\n${'='.repeat(60)}\nType-checking SDK at ${input('sdk')}\n${'='.repeat(60)}\n`,
      stderr: '  Type check failed (1 errors). See smoke-compile-errors.json\n',
    },
  ])('keeps the message and the exit code of $name', async (run) => {
    const result = await plain(run);
    expect(result.stdout).toBe(run.stdout ?? '');
    expect(result.stderr).toBe(run.stderr);
    expect(result.status).toBe(run.status);
  });

  it('keeps exit code 1 of sdk-test.ts when its runner fails', async () => {
    const run = {
      cwd: 'sdk-test-step',
      script: copied('sdk-test.ts'),
      args: ['--lang', 'fake'],
      env: { FAKE_EXIT: '3' },
    };
    const result = await plain(run);
    expect(result.stdout).toContain('fake runner: exit 3\n');
    expect(result.stdout).not.toContain(copied('diff.ts'));
    expect(result.stderr).toBe('');
    expect(result.status).toBe(1);
  });

  // An error that a script does not expect has a label, and the exit code is 1.
  it.each<Run & { name: string; message: string }>([
    {
      name: 'diff.ts',
      cwd: 'diff-config',
      script: script('diff.ts'),
      args: [...findings, '--smoke-config', input('cut.json')],
      message: 'Smoke diff crashed: SyntaxError: ',
    },
    {
      name: 'validate.ts',
      cwd: 'validate-spec',
      script: script('validate.ts'),
      env: { OPENAPI_SPEC_PATH: 'gone.json' },
      message: "Validation crashed: Error: ENOENT: no such file or directory, open 'gone.json'\n",
    },
    {
      name: 'baseline.ts',
      cwd: 'baseline-config',
      script: script('baseline.ts'),
      args: ['--spec', input('spec.json'), '--smoke-config', input('cut.json')],
      message: 'Baseline generation failed: SyntaxError: ',
    },
    {
      name: 'raw.ts',
      cwd: 'raw-config',
      script: script('raw.ts'),
      args: ['--spec', input('spec.json'), '--smoke-config', input('cut.json')],
      message: 'Smoke test crashed: SyntaxError: ',
    },
  ])('prints the label and the error when $name stops with an error', async (run) => {
    const result = await plain(run);
    expect(result.stderr.startsWith(run.message), result.stderr).toBe(true);
    expect(result.status).toBe(1);
  });

  it.each<Run & { name: string }>([
    {
      name: 'diff.ts',
      cwd: 'diff-same',
      script: script('diff.ts'),
      args: ['--raw', input('raw.json'), '--sdk', input('raw.json')],
    },
    {
      name: 'validate.ts',
      cwd: 'validate-same',
      script: script('validate.ts'),
      env: { OPENAPI_SPEC_PATH: input('spec.json') },
      prepare: validated('got.json'),
    },
  ])('keeps exit code 0 of $name without a finding', async (run) => {
    const result = await piped(run);
    expect(result.stdout).not.toBe('');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});
