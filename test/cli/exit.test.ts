import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');
const node = [process.execPath, '--import', import.meta.resolve('tsx'), cli];

// A pipe holds 64 KiB. Without the wait in `exitProcess`, the CLI makes no
// more than two write attempts before `process.exit`, so no more than two
// times that size can arrive. Each large output of this file is larger, so
// no reader can get all of it from a CLI that does not wait.
const pipeBuffer = 64 * 1024;

// The reader takes one byte, which shows that the CLI wrote its output. Then
// it waits before it reads the remaining bytes. A CLI that does not wait for
// its reader is gone at that time. A CLI that waits gives all its output to
// a reader of any speed, so the result does not depend on the time. The wait
// is longer than the interval of the probe in `exitProcess`, so the probe
// runs while the reader holds the pipe.
const lateReader = '{ dd bs=1 count=1 2>/dev/null; sleep 0.3; cat; }';

// This reader takes one block and holds the pipe for some time, so the CLI
// writes more data and waits again. Then the reader closes the pipe. On
// macOS, Node gets no event for that close when the pipe is a named pipe.
const earlyCloser = '{ dd bs=4096 count=1 >/dev/null 2>&1; sleep 0.3; }';

// The CLI takes 2 s of processor time for the documents of #1060, and more
// when the machine is busy. A CLI that does not exit stops after this time.
const timeout = 60_000;

// The tables of `it.each` read the directory before `beforeAll` runs.
const dir = mkdtempSync(join(tmpdir(), 'oagen-exit-'));
// The CLI finds no config and no `.env` in the temporary directory.
const options = { cwd: dir, env: { ...process.env, OPENAPI_SPEC_PATH: undefined } };

/**
 * The document of #1060: one request body with 600 string properties. `first`
 * replaces the keywords of the first property.
 */
function spec(property: Record<string, unknown>, first = property) {
  const properties = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`note${i}`, i ? property : first]));
  const schema = { type: 'object', properties };
  const requestBody = { required: true, content: { 'application/json': { schema } } };
  const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'ok' } } };
  return { openapi: '3.1.0', info: { title: 'Pets', version: '1.0.0' }, paths: { '/pets': { post } } };
}

/** `diff` arguments for two documents of the temporary directory. */
function specs(before: string, after: string) {
  return ['--old', join(dir, `${before}.json`), '--new', join(dir, `${after}.json`)];
}

beforeAll(() => {
  const file = (name: string, content: unknown) => writeFileSync(join(dir, name), JSON.stringify(content));
  // The documents of #1060 give 600 breaking changes.
  file('old.json', spec({ type: 'string', maxLength: 50 }));
  file('new.json', spec({ type: 'string', maxLength: 40 }));
  // A new description for each property gives 600 documentation changes,
  // which take less time to compare. One more change gives the exit code.
  const text = { type: 'string', maxLength: 50, description: 'One note.' };
  file('text.json', spec({ ...text, description: 'A note.' }));
  file('new-text.json', spec(text));
  file('wider.json', spec(text, { ...text, maxLength: 60 }));
  file('narrower.json', spec(text, { ...text, maxLength: 40 }));
  // Each entry approves nothing, so each entry gives one line on stderr.
  const allow = Array.from({ length: 4000 }, (_, i) => ({
    operation: 'POST /pets',
    kind: 'request-body-changed',
    pointer: `/paths/~1pets/post/requestBody/content/application~1json/schema/properties/gone${i}/maxLength`,
    reason: 'No document has this property.',
  }));
  writeFileSync(join(dir, 'unused.mjs'), `export default ${JSON.stringify({ diff: { allow } })}`);
  // A plugin that holds a handle open.
  writeFileSync(join(dir, 'timer.mjs'), 'setInterval(() => {}, 1_000_000);\nexport default {};');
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

/**
 * Run a shell script with the command line of the CLI in `"$@"`. The result
 * has the exit status of the shell and its stdout, its stderr and its file
 * descriptor 3.
 */
async function shell(script: string, args: string[]) {
  // The shell leads a process group, so one signal stops the shell, the CLI
  // and the reader. A CLI that does not exit then gives the status `null`.
  const child = spawn('bash', ['-c', script, 'bash', ...node, ...args], {
    ...options,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  limit(child, () => process.kill(-child.pid!, 'SIGKILL'));
  const [status, stdout, stderr, extra] = await Promise.all([
    once(child, 'close').then(([code]) => code as number | null),
    text(child.stdout!),
    text(child.stderr!),
    text(child.stdio[3] as Readable),
  ]);
  return { status, stdout, stderr, extra };
}

/**
 * Run `oagen <args> | <reader>` in a shell, so the CLI writes to a pipe of
 * the shell. The pipes that `spawn` makes are sockets, and a socket holds
 * more than a pipe on Linux.
 *
 * `piped` names the output that goes through the pipe: stdout, stderr, or
 * `both` on one pipe, as with `2>&1`. The test reads the other output at
 * once. With `pipefail`, the status of the shell is the exit code of the CLI.
 */
async function run(args: string[], piped: 'stdout' | 'stderr' | 'both' = 'stdout', reader = lateReader) {
  const redirect = { stdout: '', stderr: '2>&1 >&3', both: '2>&1' }[piped];
  const { status, stdout, stderr, extra } = await shell(`set -o pipefail; "$@" ${redirect} | ${reader}`, args);
  return piped === 'stderr' ? { status, stdout: extra, stderr: stdout } : { status, stdout, stderr };
}

/** A complete report is the JSON text of one value and a newline. */
function report(stdout: string) {
  const value = JSON.parse(stdout);
  expect(stdout).toBe(`${JSON.stringify(value, null, 2)}\n`);
  return value;
}

describe.concurrent('output through a pipe before the exit (#1060)', { timeout }, () => {
  it.each([
    { name: 'the breaking wire diff of #1060', args: specs('old', 'new'), status: 2, summary: { breaking: 600 } },
    {
      name: 'a breaking wire diff',
      args: specs('text', 'narrower'),
      status: 2,
      summary: { breaking: 1, additive: 0, documentation: 600 },
    },
    {
      name: 'an additive wire diff',
      args: specs('text', 'wider'),
      status: 1,
      summary: { breaking: 0, additive: 1, documentation: 600 },
    },
    {
      name: 'a wire diff of documentation only',
      args: specs('text', 'new-text'),
      status: 0,
      summary: { breaking: 0, additive: 0, documentation: 600 },
    },
    {
      name: 'the breaking SDK diff of #1060',
      args: ['--sdk', ...specs('old', 'new')],
      status: 2,
      summary: { breaking: 1 },
    },
    {
      name: 'the reverse SDK diff of #1060',
      args: ['--sdk', ...specs('new', 'old')],
      status: 1,
      summary: { additive: 1 },
    },
  ])('prints the whole report of $name', async ({ args, status, summary }) => {
    const result = await run(['diff', ...args]);
    expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(2 * pipeBuffer);
    expect(report(result.stdout).summary).toMatchObject(summary);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(status);
  });

  it.each(['stdout', 'stderr'] as const)(
    'prints the whole report and the whole reason for an exit 2 with %s on the pipe',
    async (piped) => {
      const result = await run(['--config', join(dir, 'unused.mjs'), 'diff', ...specs('text', 'new-text')], piped);
      expect(report(result.stdout).summary).toMatchObject({ breaking: 0, documentation: 600 });
      expect(Buffer.byteLength(result.stderr)).toBeGreaterThan(2 * pipeBuffer);
      expect(result.stderr).toBe(
        Array.from({ length: 4000 }, (_, i) => `diff.allow[${i}] matches no breaking change.\n`).join(''),
      );
      expect(result.status).toBe(2);
    },
  );

  it('prints the reason after the report when stdout and stderr share a pipe', async () => {
    const args = ['--config', join(dir, 'unused.mjs'), 'diff', ...specs('text', 'new-text')];
    // A file takes each write at once, so it gives the order of the writes.
    const path = join(dir, 'shared.txt');
    const fd = openSync(path, 'w');
    const [command, ...flags] = node;
    const child = spawn(command, [...flags, ...args], { ...options, stdio: ['ignore', fd, fd] });
    limit(child, () => child.kill('SIGKILL'));
    const [status] = await once(child, 'close');
    closeSync(fd);
    const expected = readFileSync(path, 'utf8');
    expect(expected.endsWith('diff.allow[3999] matches no breaking change.\n')).toBe(true);
    expect(status).toBe(2);

    const result = await run(args, 'both');
    expect(result.stdout).toBe(expected);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(2);
  });

  it('exits with the code of the report when the reader closes the pipe early', async () => {
    const result = await run(['diff', ...specs('text', 'narrower')], 'stdout', earlyCloser);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(2);
  });

  // The CLI writes to the named pipe, and `wait` gives its exit code.
  it('exits with the code of the report when the reader closes a named pipe early', async () => {
    const script = `mkfifo named-pipe; "$@" > named-pipe & ${earlyCloser} < named-pipe; wait $!`;
    const result = await shell(script, ['diff', ...specs('text', 'narrower')]);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(2);
  });

  // `true` reads nothing and closes the pipe before the CLI writes to it.
  it.each([
    { name: 'a report', command: 'diff --old text.json --new narrower.json', piped: 'stdout', status: 2 },
    {
      name: 'a report and a reason',
      command: 'diff --old text.json --new narrower.json --config unused.mjs',
      piped: 'both',
      status: 2,
    },
    { name: 'a failed comparison', command: 'diff --old missing.json --new narrower.json', piped: 'stderr', status: 3 },
    {
      name: 'an error of Commander',
      command: 'diff --old text.json --new narrower.json --unknown',
      piped: 'stderr',
      status: 3,
    },
    { name: 'the help', command: 'diff --help', piped: 'stdout', status: 0 },
    { name: 'a missing spec', command: 'parse', piped: 'stderr', status: 1 },
  ] as const)('keeps the exit code of $name when no reader has the pipe of $piped', async (row) => {
    const result = await run(row.command.split(' '), row.piped, 'true');
    expect(result.status).toBe(row.status);
  });

  it('exits when a config holds a handle open', async () => {
    const result = await run(['--config', join(dir, 'timer.mjs'), 'diff', ...specs('text', 'narrower')]);
    expect(report(result.stdout).summary).toMatchObject({ breaking: 1, documentation: 600 });
    expect(result.status).toBe(2);
  });

  it('prints the whole report of an SDK diff without a change', async () => {
    const result = await run(['diff', '--sdk', ...specs('old', 'old')]);
    expect(report(result.stdout)).toMatchObject({ changes: [], summary: { breaking: 0, additive: 0 } });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it.each([
    { mode: 'wire', flags: [] },
    { mode: 'SDK', flags: ['--sdk'] },
  ])('prints no report and exits 3 when the $mode comparison fails', async ({ flags }) => {
    const result = await run(['diff', ...flags, ...specs('missing', 'new')]);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('ENOENT');
    expect(result.status).toBe(3);
  });

  it.each([
    { name: 'the help', command: '--help', status: 0, stdout: 'Usage: oagen [options] [command]', stderr: '' },
    {
      name: 'the help of a command',
      command: 'diff --help',
      status: 0,
      stdout: 'Usage: oagen diff [options]',
      stderr: '',
    },
    { name: 'the version', command: '--version', status: 0, stdout: '0.0.1\n', stderr: '' },
    { name: 'no command', command: '', status: 1, stdout: '', stderr: 'Usage: oagen [options] [command]' },
    {
      name: 'an unknown command',
      command: 'unknown',
      status: 1,
      stdout: '',
      stderr: "error: unknown command 'unknown'",
    },
    {
      name: 'an unknown option',
      command: 'diff --old old.json --new new.json --unknown',
      status: 3,
      stdout: '',
      stderr: "error: unknown option '--unknown'",
    },
    {
      name: 'two modes',
      command: 'diff --old old.json --new new.json --wire --sdk',
      status: 3,
      stdout: '',
      stderr: 'error: --sdk and --wire cannot be used together\n',
    },
  ])('keeps the output and the exit code of Commander for $name', async ({ command, status, stdout, stderr }) => {
    const result = await run(command.split(' ').filter(Boolean));
    expect(result.stdout.startsWith(stdout), result.stdout).toBe(true);
    expect(result.stderr.startsWith(stderr), result.stderr).toBe(true);
    if (!stdout) expect(result.stdout).toBe('');
    if (!stderr) expect(result.stderr).toBe('');
    expect(result.status).toBe(status);
  });

  it.each(['parse', 'resolve', 'generate --lang node --output out'])(
    'prints one error and exits 1 for `%s` without a spec',
    async (command) => {
      const result = await run(command.split(' '));
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('error: --spec <path> or OPENAPI_SPEC_PATH env var is required\n');
      expect(result.status).toBe(1);
    },
  );
});
