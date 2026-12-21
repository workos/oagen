import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');
const valid = resolve(import.meta.dirname, '../fixtures/minimal.yml');

describe('oagen diff — no comparison report (#946)', () => {
  it.each([
    { side: 'old', filename: 'gone.json', contents: undefined },
    { side: 'new', filename: 'partial.json', contents: '{"openapi":"3.1.0","paths":{' },
  ])('exits 3 when --$side cannot read $filename', ({ side, filename, contents }) => {
    const dir = mkdtempSync(join(tmpdir(), 'oagen-diff-failure-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, filename);
    if (contents !== undefined) writeFileSync(path, contents);
    const specs = { old: valid, new: valid, [side]: path };
    const args = ['diff', '--old', specs.old, '--new', specs.new];
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], { encoding: 'utf8' });

    expect(result.status).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(filename);
  });
});
