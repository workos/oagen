import { Console } from 'node:console';
import { createHash } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, join, sep } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import { expect, vi } from 'vitest';

// The runner of the CLI for the tests.
//
// A test that needs the CLI calls `runCli(args)`. By default the CLI runs in
// the process of the test: a real process for each call takes some hundred
// milliseconds, most of it for the start of Node and the load of the modules.
// `OAGEN_CLI_TESTS=process` starts a real process for each call, and
// `{ mode: 'process' }` does that for one call.
//
// A run in the process of the test gets what a new process gets:
//
// - new modules: the registries of the emitters and the extractors, each
//   module-level cache and the config file start empty, and nothing of the
//   run stays in the modules of the test;
// - its own `process.argv`, `process.env`, working directory, `process.exit`,
//   `process.exitCode`, `console`, `process.stdout.write` and
//   `process.stderr.write`. The runner puts each back after the run;
// - the real `execFileSync`, with the output of the child in the result: the
//   smoke step of `verify` starts its scripts with `stdio: 'inherit'`.
//
// One run is active at a time: a second call waits for the first.
//
// What is not the same as in a new process:
//
// - `dotenv/config` does not run. The bin entry imports it, and the runner
//   starts below the bin entry;
// - a module mock of the test file (`vi.mock`) and its fake timers also act
//   on the CLI. `execFileSync` is the exception;
// - the report of an error that no code catches does not have the first lines
//   of the report of Node, and its stack lines are those of this loader;
// - an exit does not stop code that is not in the chain of the command: the
//   runner drops its output, but its other effects stay;
// - vitest keeps the first transform of a module for the full run. The runner
//   stops when the CLI loads a file that changed after its first load.

/** What one run of the CLI gave. */
export interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

export type CliMode = 'process' | 'inprocess';

export interface CliRunOptions {
  /** The working directory of the run. Default: the working directory of the tests. */
  cwd?: string;
  /**
   * The full environment of the run, as the `env` option of `execFile`: a key
   * that is absent or `undefined` is not set. Default: `hermeticEnv()`.
   */
  env?: NodeJS.ProcessEnv;
  /** `process` starts a real process for this call. Default: `OAGEN_CLI_TESTS`, or `inprocess`. */
  mode?: CliMode;
}

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ENTRY = join(ROOT, 'src/cli/index.ts');
const require = createRequire(import.meta.url);
/** `node --import <this>` loads TypeScript, from each working directory. */
const TSX = pathToFileURL(require.resolve('tsx')).href;
// The two modules that a test file is likely to mock. `require` gives the
// modules of Node, and a `vi.mock` does not reach them.
const childProcess = require('node:child_process') as typeof import('node:child_process');
const fs = require('node:fs') as typeof import('node:fs');
/** The timer of Node: fake timers of a test replace the global one. */
const nextTurn = setImmediate;

/**
 * The environment of the tests, without a spec path and without a `.env`
 * file: a run reads its spec from `--spec` only.
 */
export function hermeticEnv(): NodeJS.ProcessEnv {
  return { ...process.env, OPENAPI_SPEC_PATH: undefined, DOTENV_CONFIG_PATH: '/dev/null' };
}

/** The mode of a call that does not give one: `OAGEN_CLI_TESTS`, or `inprocess`. */
function defaultMode(): CliMode {
  const mode = process.env.OAGEN_CLI_TESTS ?? 'inprocess';
  if (mode !== 'process' && mode !== 'inprocess') {
    throw new Error(`OAGEN_CLI_TESTS must be "process" or "inprocess". It is "${mode}".`);
  }
  return mode;
}

/**
 * Run the CLI with `args` (the arguments after `oagen`). The result has the
 * exit code, the text of stdout and the text of stderr.
 */
export async function runCli(args: readonly string[], options: CliRunOptions = {}): Promise<CliRun> {
  const mode = options.mode ?? defaultMode();
  const call = nextCall();
  const run = await (mode === 'process'
    ? runInRealProcess(args, options)
    : exclusive(() => runInProcess(args, options)));
  record(call, mode, args, options, run);
  return run;
}

// ---------------------------------------------------------------------------
// A real process
// ---------------------------------------------------------------------------

function runInRealProcess(args: readonly string[], options: CliRunOptions): Promise<CliRun> {
  return new Promise((done) => {
    childProcess.execFile(
      process.execPath,
      ['--import', TSX, ENTRY, ...args],
      { cwd: options.cwd, env: options.env ?? hermeticEnv(), maxBuffer: Infinity },
      (error, stdout, stderr) => {
        done({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr });
      },
    );
  });
}

// ---------------------------------------------------------------------------
// The process of the test
// ---------------------------------------------------------------------------

let last: Promise<unknown> = Promise.resolve();

/** Run `task` after each task before it: a run changes the state of the process. */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = last.then(task, task);
  last = result.catch(() => undefined);
  return result;
}

/** What the replacement of `process.exit` throws, to stop the code that called it. */
class ExitSignal extends Error {
  constructor() {
    super('The CLI called process.exit().');
  }
}

/** Set `target[key]` to `value`. The result puts the property back as it was. */
function swap<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): () => void {
  const own = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: own?.enumerable ?? true,
  });
  return () => {
    if (own) Object.defineProperty(target, key, own);
    else delete target[key];
  };
}

async function runInProcess(args: readonly string[], options: CliRunOptions): Promise<CliRun> {
  if (!isMainThread) {
    throw new Error(
      'The CLI runs in the process of a test in the `forks` pool only: a thread cannot change directory.',
    );
  }
  const stdout: string[] = [];
  const stderr: string[] = [];
  /** `false` after the end of the run: a real process writes nothing after its end. */
  let open = true;
  const sink = (chunks: string[]) => (chunk: unknown) => {
    if (open) chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
  };
  const out = sink(stdout);
  const err = sink(stderr);
  /** The code of the first `process.exit` call, or `1` after an error that no code caught. */
  let ended: number | undefined;
  const end = (code: number): void => {
    ended ??= code;
    open = false;
  };
  /** An error that no code caught: a real process reports it and exits with 1. */
  const fatal = (error: unknown): void => {
    if (error instanceof ExitSignal || ended !== undefined) return;
    err(`${fatalReport(error)}\n\nNode.js ${process.version}\n`);
    end(1);
  };
  const exit = ((code?: number | string | null) => {
    end(Number(code ?? process.exitCode ?? 0));
    throw new ExitSignal();
  }) as typeof process.exit;

  const argv = [process.execPath, ENTRY, ...args];
  const restore: (() => void)[] = [];
  let code: number;
  try {
    restore.push(swapEnv(options.env ?? hermeticEnv()));
    const cwd = process.cwd();
    restore.push(() => process.chdir(cwd));
    if (options.cwd !== undefined) process.chdir(options.cwd);
    restore.push(swap(process, 'argv', argv));
    const exitCode = process.exitCode;
    restore.push(() => {
      process.exitCode = exitCode;
    });
    process.exitCode = undefined;
    restore.push(swap(process, 'exit', exit));
    restore.push(swap(process.stdout, 'write', writer(out) as typeof process.stdout.write));
    restore.push(swap(process.stderr, 'write', writer(err) as typeof process.stderr.write));
    restore.push(swap(globalThis, 'console', new Console({ stdout: stream(out), stderr: stream(err) })));
    restore.push(await swapExecFileSync(out, err));
    restore.push(swapListeners('uncaughtException', fatal));
    restore.push(swapListeners('unhandledRejection', fatal));
    const modules = freshModules();
    restore.push(modules.restore);

    // The bin entry does these steps. It parses with `program.parse()`: this
    // call waits for the command.
    const main = async (): Promise<void> => {
      const { createProgram } = await import('../../src/cli/run.js');
      const program = await createProgram(argv);
      await program.parseAsync(argv);
    };
    await main().catch(fatal);
    // An error that no code caught arrives one turn after the code that made it.
    if (ended === undefined) await new Promise((resolve) => nextTurn(resolve));
    code = ended ?? Number(process.exitCode ?? 0);
    open = false;
    modules.check();
  } finally {
    open = false;
    for (const undo of restore.reverse()) undo();
  }
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
}

/** The report of Node for an error that no code caught, without its first lines (see the top of the file). */
function fatalReport(error: unknown): string {
  // Node colors the report when `FORCE_COLOR` asks for colors: stderr of a real run is a pipe.
  const colors = ['', '1', 'true', '2', '3'].includes(process.env.FORCE_COLOR ?? 'not set');
  return inspect(error, { colors, customInspect: false, depth: Math.max(inspect.defaultOptions.depth ?? 2, 5) });
}

/** Make `process.env` equal to `env`. The result puts the environment back. */
function swapEnv(env: NodeJS.ProcessEnv): () => void {
  const before = { ...process.env };
  const set = (to: NodeJS.ProcessEnv): void => {
    for (const key of Object.keys(process.env)) if (to[key] === undefined) delete process.env[key];
    for (const [key, value] of Object.entries(to)) if (value !== undefined) process.env[key] = value;
  };
  set(env);
  return () => set(before);
}

/** A `write` for `process.stdout` or `process.stderr` that gives each chunk to `take`. */
function writer(take: (chunk: unknown) => void) {
  return (chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
    take(chunk);
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') queueMicrotask(() => (done as () => void)());
    return true;
  };
}

/** A stream for a `Console` that gives each chunk to `take`. */
function stream(take: (chunk: unknown) => void): Writable {
  return new Writable({
    decodeStrings: false,
    write(chunk, _encoding, callback) {
      take(chunk);
      callback();
    },
  });
}

/** Replace each listener of a process event with `listener`. The result puts the listeners back. */
function swapListeners(
  event: 'uncaughtException' | 'unhandledRejection',
  listener: (error: unknown) => void,
): () => void {
  const before = process.rawListeners(event);
  process.removeAllListeners(event);
  process.on(event, listener);
  return () => {
    process.removeAllListeners(event);
    for (const one of before) process.on(event, one as (...args: unknown[]) => void);
  };
}

type ExecFileSync = typeof childProcess.execFileSync;

/**
 * Give the CLI an `execFileSync` that starts the real child, and that puts
 * the output of a child with `stdio: 'inherit'` in the result of the run: in
 * a real run that output goes to the stdout and the stderr of the CLI.
 *
 * The CLI reads the function from `node:child_process` itself, or from the
 * mock of the test file. The two get the function.
 */
async function swapExecFileSync(out: (chunk: unknown) => void, err: (chunk: unknown) => void): Promise<() => void> {
  const real = childProcess.execFileSync;
  const captured = ((file: string, ...rest: unknown[]) => {
    const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
    const options = ((Array.isArray(rest[0]) ? rest[1] : rest[0]) ?? {}) as { stdio?: unknown };
    const stdio = typeof options.stdio === 'string' ? [options.stdio, options.stdio, options.stdio] : options.stdio;
    if (!Array.isArray(stdio) || (stdio[1] !== 'inherit' && stdio[2] !== 'inherit')) {
      return (real as (...all: unknown[]) => unknown)(file, ...rest);
    }
    const piped = stdio.map((to, fd) => ((fd === 1 || fd === 2) && to === 'inherit' ? 'pipe' : to));
    const child = childProcess.spawnSync(file, args, { ...options, stdio: piped } as never);
    if (stdio[1] === 'inherit' && child.stdout) out(child.stdout);
    if (stdio[2] === 'inherit' && child.stderr) err(child.stderr);
    if (child.error) throw child.error;
    if (child.status !== 0) throw Object.assign(new Error(`Command failed: ${[file, ...args].join(' ')}`), child);
    return stdio[1] === 'inherit' ? null : child.stdout;
  }) as ExecFileSync;

  childProcess.execFileSync = captured;
  syncBuiltinESMExports();
  // With a `vi.mock` of the test file, the CLI reads the function from the object of the mock.
  const seen = (await import('node:child_process')) as { execFileSync: ExecFileSync };
  const mocked = seen.execFileSync !== captured ? seen.execFileSync : undefined;
  if (mocked) seen.execFileSync = captured;
  return () => {
    if (mocked) seen.execFileSync = mocked;
    childProcess.execFileSync = real;
    syncBuiltinESMExports();
  };
}

// ---------------------------------------------------------------------------
// New modules for each run
// ---------------------------------------------------------------------------

/** One module of the worker, as vitest keeps it. `vi.resetModules()` clears the last four fields. */
interface ModuleNode {
  file?: string;
  promise?: unknown;
  exports?: unknown;
  evaluated: boolean;
  importers: Set<string>;
}

/**
 * The modules of this worker. vitest has no public way to put a module back
 * after `vi.resetModules()`, so this reads its registry (vitest 4: the
 * `EvaluatedModules` of the Vite module runner).
 */
function moduleNodes(): ModuleNode[] {
  const state = (globalThis as { __vitest_worker__?: { evaluatedModules?: { idToModuleMap?: unknown } } })
    .__vitest_worker__;
  const nodes = state?.evaluatedModules?.idToModuleMap;
  const list = nodes instanceof Map ? ([...nodes.values()] as ModuleNode[]) : [];
  if (
    list.length === 0 ||
    list.some((node) => typeof node.evaluated !== 'boolean' || !(node.importers instanceof Set))
  ) {
    throw new Error(
      'test/helpers/run-cli.ts cannot read the module registry of this vitest version. ' +
        'Change `moduleNodes()` for it, or run the CLI tests with OAGEN_CLI_TESTS=process.',
    );
  }
  return list;
}

/** The hash of each file that a run loaded and that can change during the tests, at its first load. */
const firstLoads = new Map<string, string>();
/** The files of the repository that no test writes: the hash of each one for each run costs too much. */
const SOURCES = join(ROOT, 'src') + sep;

/**
 * Make the next import of each module evaluate the module again, as in a new
 * process. `restore` drops the modules of the run and puts the modules of
 * the test back: a later `import()` of the test gives the module that its
 * static imports have.
 */
function freshModules(): { check: () => void; restore: () => void } {
  const before = moduleNodes().map((node) => ({
    node,
    promise: node.promise,
    exports: node.exports,
    evaluated: node.evaluated,
    importers: [...node.importers],
  }));
  vi.resetModules();
  // vitest keeps its own modules and the mocks through a reset. Put back only what the reset cleared.
  const cleared = before.filter(
    ({ node, promise, evaluated }) => node.promise !== promise || node.evaluated !== evaluated,
  );
  return {
    check() {
      // vitest transforms a module one time for the full run, and it does not
      // look at the file again. A file that changed gives its first content.
      for (const { file, evaluated } of moduleNodes()) {
        if (!evaluated || !file || file.startsWith(SOURCES) || file.includes(`${sep}node_modules${sep}`)) continue;
        if (!fs.existsSync(file)) continue;
        const content = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        const first = firstLoads.get(file) ?? content;
        firstLoads.set(file, first);
        if (first !== content) {
          throw new Error(
            `The CLI loaded ${file}, and the file changed after its first load. ` +
              'vitest keeps the first content of a module for the full run, so the run did not read the new content. ' +
              "Write the new content to a file with another name, or run this call with `{ mode: 'process' }`.",
          );
        }
      }
    },
    restore() {
      vi.resetModules();
      for (const { node, promise, exports, evaluated, importers } of cleared) {
        node.promise = promise;
        node.exports = exports;
        node.evaluated = evaluated;
        for (const importer of importers) node.importers.add(importer);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The record of each call
// ---------------------------------------------------------------------------

interface Call {
  file: string;
  test: string;
  call: number;
}

const calls = new Map<string, number>();

/** The test of the call and the number of the call in that test. */
function nextCall(): Call {
  const state = expect.getState();
  const test = state.currentTestName ?? '(no test)';
  const call = (calls.get(test) ?? 0) + 1;
  calls.set(test, call);
  return { file: state.testPath ?? '', test, call };
}

/**
 * With `OAGEN_CLI_TESTS_LOG=<directory>`, write one JSON line for the call to
 * `<directory>/<test file>.jsonl`: a comparison of the two modes reads the
 * lines.
 */
function record(call: Call, mode: CliMode, args: readonly string[], options: CliRunOptions, run: CliRun): void {
  const directory = process.env.OAGEN_CLI_TESTS_LOG;
  if (!directory) return;
  fs.mkdirSync(directory, { recursive: true });
  const line = JSON.stringify({ ...call, mode, args, cwd: options.cwd, ...run });
  fs.appendFileSync(join(directory, `${basename(call.file)}.jsonl`), `${line}\n`);
}
