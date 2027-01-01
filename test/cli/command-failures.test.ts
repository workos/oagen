import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const cli = resolve(import.meta.dirname, '../../src/cli/index.ts');

// The tables of `it.each` read the paths before a `beforeAll` hook runs.
const dir = mkdtempSync(join(tmpdir(), 'oagen-failures-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Write a file into the temporary directory. Return its path. */
function file(name: string, content: string): string {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** Run the CLI in the temporary directory. It finds no config and no `.env` there. */
function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, OPENAPI_SPEC_PATH: undefined, ...env },
  });
}

const document = { openapi: '3.1.0', info: { title: 'Pets', version: '1.0.0' }, paths: {} };
const good = file('good.json', JSON.stringify(document));
const missing = join(dir, 'missing.json');

/** A config whose `transformSpec` throws `value`, which is JavaScript source. */
function throwingConfig(name: string, value: string): string {
  return file(`${name}/oagen.config.mjs`, `export default { transformSpec() { throw ${value}; } };\n`);
}

// One line: the name of the error and its message. Where a row gives the full
// text, oagen or Node writes that text. The parser library writes the others.
const oneLine = expect.stringMatching(/^Error: [^\n]+\n$/);
// Two lines: an error of oagen has its hint on the second line.
const withHint = expect.stringMatching(/^SpecParseError: [^\n]+\nHint: [^\n]+\n$/);

describe('oagen parse — a failure without a stack trace (#1060)', () => {
  const noFile = `Error: ENOENT: no such file or directory, open '${missing}'\n`;
  const content = { 'application/json': { schema: { $ref: '#/components/schemas/Gone' } } };
  const getPet = { get: { operationId: 'getPet', responses: { 200: { description: 'A pet.', content } } } };

  it.each<{ kind: string; args: string[]; env?: Record<string, string>; stderr: unknown }>([
    { kind: 'a path that names no file', args: ['parse', '--spec', missing], stderr: noFile },
    {
      kind: 'an OPENAPI_SPEC_PATH that names no file',
      args: ['parse'],
      env: { OPENAPI_SPEC_PATH: missing },
      stderr: noFile,
    },
    {
      kind: 'a path that names a directory',
      args: ['parse', '--spec', dir],
      stderr: 'Error: EISDIR: illegal operation on a directory, read\n',
    },
    {
      kind: 'a JSON document that is cut off',
      args: ['parse', '--spec', file('cut.json', '{"openapi": "3.1.0", "info": ')],
      stderr: expect.stringMatching(/^Error: [^\n]*cut\.json[^\n]*\n$/),
    },
    {
      kind: 'a YAML document with a syntax error',
      args: ['parse', '--spec', file('syntax.yml', 'openapi: 3.1.0\ninfo: [unclosed\n')],
      stderr: expect.stringMatching(/^Error: [^\n]*syntax\.yml[^\n]*\n$/),
    },
    { kind: 'an empty file', args: ['parse', '--spec', file('zero.json', '')], stderr: oneLine },
    { kind: 'a document without a version', args: ['parse', '--spec', file('empty.json', '{}')], stderr: oneLine },
    {
      kind: 'a Swagger 2.0 document',
      args: [
        'parse',
        '--spec',
        file('swagger.json', JSON.stringify({ ...document, openapi: undefined, swagger: '2.0' })),
      ],
      stderr: withHint,
    },
    {
      kind: 'a $ref to a component that no document has',
      args: ['parse', '--spec', file('dangling.json', JSON.stringify({ ...document, paths: { '/pets': getPet } }))],
      stderr: withHint,
    },
    {
      kind: 'a transformSpec that throws an error',
      args: ['--config', throwingConfig('error', 'new Error("the transform stopped")'), 'parse', '--spec', good],
      stderr: 'Error: the transform stopped\n',
    },
    {
      kind: 'a transformSpec that throws a string',
      args: ['--config', throwingConfig('string', '"the transform stopped"'), 'parse', '--spec', good],
      stderr: 'Error: the transform stopped\n',
    },
  ])('reports $kind with the message alone', ({ args, env, stderr }) => {
    const result = run(args, env);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual(stderr);
  });

  it('keeps a warning of the parser on stderr and the IR on stdout', () => {
    const legacy = file('legacy.json', JSON.stringify({ ...document, 'x-webhooks': {} }));
    const result = run(['parse', '--spec', legacy]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).name).toBe('Pets');
    expect(result.stderr).toMatch(/^\[oagen\] Warning: [^\n]+\n$/);
  });
});

// One run that fails for each command. The directory has no config, so no
// language has an emitter or an extractor.
const failures: Record<string, { args: string[]; status: number }> = {
  parse: { args: ['--spec', missing], status: 1 },
  generate: { args: ['--spec', missing, '--lang', 'node', '--output', join(dir, 'out')], status: 1 },
  // Exit 1 of `diff` means a complete report. A comparison that fails gives 3.
  diff: { args: ['--old', missing, '--new', good], status: 3 },
  extract: {
    args: ['--sdk-path', join(dir, 'sdk'), '--lang', 'node', '--output', join(dir, 'surface.json')],
    status: 1,
  },
  'compat-extract': {
    args: ['--sdk-path', join(dir, 'sdk'), '--lang', 'node', '--output', join(dir, 'out')],
    status: 1,
  },
  'compat-diff': { args: ['--baseline', missing, '--candidate', missing], status: 1 },
  'compat-summary': { args: ['--report', missing], status: 1 },
  verify: { args: ['--spec', missing, '--lang', 'node', '--output', join(dir, 'sdk')], status: 1 },
  resolve: { args: ['--spec', missing], status: 1 },
  // `init` refuses a project that has a config.
  init: {
    args: ['--lang', 'node', '--project', dirname(file('project/oagen.config.ts', 'export default {};\n'))],
    status: 1,
  },
};

describe('a failure of each command (#1060)', () => {
  it('has a run that fails for each command of `oagen --help`', () => {
    const help = run(['--help']).stdout;
    const commands = help
      .slice(help.indexOf('Commands:'))
      .split('\n')
      .flatMap((line) => /^ {2}(\S+)/.exec(line)?.[1] ?? []);
    expect(Object.keys(failures).sort()).toEqual(commands.filter((name) => name !== 'help').sort());
  });

  it.each(Object.entries(failures))('%s writes the message alone and no stack trace', (command, { args, status }) => {
    const result = run([command, ...args]);
    expect(result.status).toBe(status);
    expect(result.stdout).toBe('');
    // The name of the error and its message. An error of oagen has its hint
    // on a second line.
    expect(result.stderr).toMatch(/^\w*Error: [^\n]+\n(Hint: [^\n]+\n)?$/);
  });
});
