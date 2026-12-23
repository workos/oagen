import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');

it.each([
  { args: ['diff', '--old', 'old.json', '--new', 'new.json'], code: 3 },
  { args: ['generate', '--lang', 'diff'], code: 1 },
  { args: ['--', 'diff'], code: 1 },
])('finds the command after a mistyped global option and its value in $args (#1019)', ({ args, code }) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, '--cofig', 'oagen.config.ts', ...args], {
    encoding: 'utf8',
  });
  expect(result.stderr).toContain("unknown option '--cofig'");
  expect(result.stdout).toBe('');
  expect(result.status).toBe(code);
});
