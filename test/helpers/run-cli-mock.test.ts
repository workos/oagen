import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';

// Many CLI test files mock `execFileSync`, so that their direct calls of
// `verifyCommand` start no smoke script. A real process of the CLI does not
// see that mock.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(),
}));

import { runSmokeCheck } from '../../src/verify/run-smoke-check.js';
import { runCli } from './run-cli.js';

describe('runCli in a test file that mocks execFileSync', () => {
  let tmp: string;

  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(join(os.tmpdir(), 'oagen-run-cli-mock-')));
    writeFileSync(
      join(tmp, 'smoke.mjs'),
      `console.log('the smoke runner writes to stdout');\nconsole.error('the smoke runner writes to stderr');\nprocess.exit(1);\n`,
    );
  });

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('the CLI starts the real smoke runner, and the mock records no call', async () => {
    const mock = vi.mocked(execFileSync);
    mock.mockImplementation(() => 'the mock of the test');
    const args = [
      'verify',
      '--lang',
      'pets',
      '--output',
      join(tmp, 'sdk'),
      '--raw-results',
      join(tmp, 'raw.json'),
      '--smoke-runner',
      join(tmp, 'smoke.mjs'),
    ];

    const real = await runCli(args, { mode: 'process', cwd: tmp });
    const here = await runCli(args, { mode: 'inprocess', cwd: tmp });
    // The runner fails: with the mock, the smoke step passes and the exit code is 0.
    expect(here).toEqual(real);
    expect(here.code).toBe(1);
    expect(here.stdout).toContain('the smoke runner writes to stdout\n');
    expect(here.stderr).toContain('the smoke runner writes to stderr\n');
    expect(mock).not.toHaveBeenCalled();

    // After the run, the modules of the test call the mock again.
    expect(execFileSync('node', ['--version'])).toBe('the mock of the test');
    expect(runSmokeCheck({ lang: 'pets', output: tmp, rawResults: join(tmp, 'raw.json') })).toMatchObject({
      passed: true,
    });
    expect(mock).toHaveBeenCalledTimes(2);
  });
});
