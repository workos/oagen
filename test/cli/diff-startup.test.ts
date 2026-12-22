import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');
const specs = ['--old', 'old.json', '--new', 'new.json'];

function run(args: string[], cwd?: string) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

describe('oagen diff startup failures (#984)', () => {
  it.each([
    { args: ['diff', '--old', 'old.json'], error: 'required option' },
    { args: ['diff', '--wire', '--old', 'old.json', '--new'], error: 'argument missing' },
    { args: ['diff', ...specs, '--bogus'], error: 'unknown option' },
    { args: ['diff', ...specs, '--config'], error: 'argument missing' },
    { args: ['diff', '--config', 'gone.ts', ...specs], error: 'Config file not found' },
    { args: ['--config', 'gone.ts', 'diff', ...specs], error: 'Config file not found' },
    { args: ['--config=gone.ts', 'diff', ...specs], error: 'Config file not found' },
  ])('returns 3 without a report for $args', ({ args, error }) => {
    const result = run(args);
    expect(result.status).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(error);
  });

  it('reports an unknown global option before diff as a startup failure', () => {
    const result = run(['--bogus', 'diff', ...specs]);
    expect(result.status).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain("unknown option '--bogus'");
  });

  it('returns 3 when the discovered config throws', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oagen-diff-config-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'oagen.config.mjs'), 'throw new Error("boom")');
    const result = run(['diff', ...specs], dir);
    expect(result.status).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('boom');
  });

  it('preserves help and the exit codes of other commands with diff as a value', () => {
    expect(run(['diff', '--help']).status).toBe(0);
    expect(run(['--config', 'diff', 'parse']).status).toBe(1);
    expect(run(['generate', '--lang', 'diff']).status).toBe(1);
  });
});
