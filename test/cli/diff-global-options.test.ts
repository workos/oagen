import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');

it.each([
  { args: ['diff', '--old', 'old.json', '--new', 'new.json'], code: 3 },
  { args: ['generate', '--lang', 'diff'], code: 1 },
  { args: ['--', 'diff'], code: 3 },
])('finds the command after a mistyped global option and its value in $args (#1019)', ({ args, code }) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, '--cofig', 'oagen.config.ts', ...args], {
    encoding: 'utf8',
  });
  expect(result.stderr).toContain("unknown option '--cofig'");
  expect(result.stdout).toBe('');
  expect(result.status).toBe(code);
});

it.each([
  // A --config without a value takes the next argument as its path.
  { args: ['--config', 'diff', '--old', 'old.json', '--new', 'old.json'], error: 'Config file not found', code: 3 },
  { args: ['--config', 'diff', 'parse'], error: 'Config file not found', code: 1 },
  // A --config=<path> holds its own value, so a path named "diff" is not the command.
  { args: ['--config=diff'], error: 'Config file not found', code: 1 },
  { args: ['--config=diff', '--old', 'old.json', '--new', 'old.json'], error: 'Config file not found', code: 1 },
  // A later --config=<path> replaces the separate value.
  { args: ['--config', 'diff', '--config=missing.mjs'], error: 'Config file not found', code: 1 },
  { args: ['--config=missing.mjs', '--config', 'diff'], error: 'Config file not found', code: 3 },
  // Commander runs the first argument after the option terminator.
  {
    args: ['--', 'diff', '--old', 'old.json', '--new', 'old.json'],
    error: "required option '--old <path>' not specified",
    code: 3,
  },
  { args: ['generate', '--', 'diff'], error: "required option '--lang <language>' not specified", code: 1 },
])('uses the exit code of the command that runs for $args (#1019)', ({ args, error, code }) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], { encoding: 'utf8' });
  expect(result.stderr).toContain(error);
  expect(result.stdout).toBe('');
  expect(result.status).toBe(code);
});
