import { afterAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { sdkBehaviorOverrideFaults, type SdkBehavior } from '../../src/ir/sdk-behavior.js';

// Follow-up of #817. README.md showed a `sdkBehavior` key of
// `oagen.config.ts` that `OagenConfig` did not declare and that no code
// read. The test of #817 compares the config table of docs/cli.md with the
// type. These tests compare the config examples of the docs with the type,
// and they give the `sdkBehavior` example of README.md to the CLI.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = resolve(ROOT, 'src/cli/index.ts');

/** The Markdown files that a user reads: README.md, and each file below `docs/` and `skills/`. */
function markdownFiles(): string[] {
  const below = (dir: string): string[] =>
    (readdirSync(resolve(ROOT, dir), { recursive: true }) as string[])
      .filter((name) => name.endsWith('.md'))
      .map((name) => join(dir, name));
  return ['README.md', ...below('docs'), ...below('skills')].sort();
}

interface CodeBlock {
  /** The file, from the root of the repository. */
  file: string;
  /** The line of the first line of code. The first line of a file is line 1. */
  line: number;
  code: string;
}

const CODE_LANGUAGES = new Set(['ts', 'typescript', 'js', 'javascript', 'mjs']);

/** The fenced TypeScript and JavaScript blocks of a Markdown file. */
function codeBlocks(file: string): CodeBlock[] {
  const lines = readFileSync(resolve(ROOT, file), 'utf-8').split('\n');
  const blocks: CodeBlock[] = [];
  let open: { fence: string; keep: boolean; start: number } | undefined;
  lines.forEach((text, index) => {
    const trimmed = text.trim();
    if (!open) {
      if (!trimmed.startsWith('```')) return;
      const fence = trimmed.startsWith('````') ? '````' : '```';
      open = { fence, keep: CODE_LANGUAGES.has(trimmed.slice(fence.length).trim()), start: index + 1 };
      return;
    }
    if (trimmed !== open.fence) return;
    if (open.keep) blocks.push({ file, line: open.start + 1, code: lines.slice(open.start, index).join('\n') });
    open = undefined;
  });
  return blocks;
}

/** The expression below `as`, `satisfies` and parentheses. */
function unwrapped(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * The config objects of a code block: the object that the block exports as
 * its default, and the object of a variable that has the type `OagenConfig`.
 */
function configObjects(block: CodeBlock): ts.ObjectLiteralExpression[] {
  const source = ts.createSourceFile(`${block.file}.ts`, block.code, ts.ScriptTarget.Latest, true);
  const objects: ts.ObjectLiteralExpression[] = [];
  const keep = (expression: ts.Expression | undefined): void => {
    const object = expression && unwrapped(expression);
    if (object && ts.isObjectLiteralExpression(object)) objects.push(object);
  };
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) keep(statement.expression);
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const type = declaration.type;
      if (type && ts.isTypeReferenceNode(type) && type.typeName.getText(source) === 'OagenConfig') {
        keep(declaration.initializer);
      }
    }
  }
  return objects;
}

/** The keys that an object literal writes. A spread (`...plugin`) writes no key of its own. */
function writtenKeys(object: ts.ObjectLiteralExpression): string[] {
  const keys: string[] = [];
  for (const property of object.properties) {
    const name = property.name;
    if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) keys.push(name.text);
  }
  return keys;
}

/** The keys that `OagenConfig` declares. */
function configKeys(): string[] {
  const file = resolve(ROOT, 'src/cli/config-loader.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true);
  const keys: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== 'OagenConfig') continue;
    for (const member of statement.members) {
      if (member.name && ts.isIdentifier(member.name)) keys.push(member.name.text);
    }
  }
  return keys;
}

interface Example {
  /** `README.md:153`: the file and the line of the first line of the code block. */
  where: string;
  keys: string[];
  code: string;
}

/** Each config example of the docs. */
function configExamples(): Example[] {
  return markdownFiles()
    .flatMap(codeBlocks)
    .flatMap((block) =>
      configObjects(block).map((object) => ({
        where: `${block.file}:${block.line}`,
        keys: writtenKeys(object),
        code: block.code,
      })),
    );
}

describe('follow-up of #817: the config examples of the docs', () => {
  const examples = configExamples();
  const declared = configKeys();

  it('finds the examples: an export default object, and an object of the type OagenConfig', () => {
    // The test must not pass because it found no example.
    expect(declared).toContain('sdkBehavior');
    expect(examples.length).toBeGreaterThan(5);
    const files = new Set(examples.map((example) => example.where.split(':')[0]));
    expect([...files]).toEqual(
      expect.arrayContaining([
        'README.md',
        'docs/cli.md',
        'docs/advanced/public-client.md',
        'docs/advanced/transform-spec.md',
        'docs/core/compatibility-policy.md',
      ]),
    );
    // The two forms that the docs use.
    expect(examples.filter((example) => example.code.includes('export default {')).length).toBeGreaterThan(0);
    expect(examples.filter((example) => example.code.includes('const config: OagenConfig = {')).length).toBeGreaterThan(
      0,
    );
  });

  it('use no key that OagenConfig does not declare', () => {
    const unknown = examples.flatMap((example) =>
      example.keys.filter((key) => !declared.includes(key)).map((key) => `${example.where}: ${key}`),
    );
    expect(unknown).toEqual([]);
  });

  describe('the sdkBehavior example of README.md', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oagen-config-examples-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const readme = examples.filter(
      (example) => example.where.startsWith('README.md:') && example.keys.includes('sdkBehavior'),
    );

    it('is one example, and sdkBehavior is its one key', () => {
      expect(readme.map((example) => example.keys)).toEqual([['sdkBehavior']]);
    });

    it('as the config of oagen parse, gives the policy that the example states', async () => {
      // The block is the config file, as written. It has no type, so Node can load it.
      const config = join(dir, 'oagen.config.mjs');
      const spec = join(dir, 'spec.json');
      writeFileSync(config, `${readme[0].code}\n`);
      writeFileSync(spec, JSON.stringify({ openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: {} }));

      const overrides = ((await import(pathToFileURL(config).href)) as { default: { sdkBehavior: unknown } }).default
        .sdkBehavior;
      expect(sdkBehaviorOverrideFaults(overrides)).toEqual([]);

      const stdout = await new Promise<string>((done, fail) => {
        execFile(
          'node',
          ['--import', 'tsx', CLI, '--config', config, 'parse', '--spec', spec],
          { env: { ...process.env, OPENAPI_SPEC_PATH: undefined, DOTENV_CONFIG_PATH: '/dev/null' } },
          (error, out) => (error ? fail(error) : done(out)),
        );
      });
      const { sdk } = JSON.parse(stdout) as { sdk: SdkBehavior };
      expect(sdk.retry.backoff).toEqual({ initialDelay: 0.5, multiplier: 2, maxDelay: 8, jitterFactor: 0.5 });
      expect(sdk.timeout).toEqual({ defaultTimeoutSeconds: 30, timeoutEnvVar: 'SDK_REQUEST_TIMEOUT' });
      expect(sdk.pagination).toEqual({ autoPageDelayMs: 0 });
      expect(sdk.retry.maxRetries).toBe(3);
    });
  });
});
