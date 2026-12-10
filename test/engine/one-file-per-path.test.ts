import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  applyFileHeaders,
  buildEmitterContext,
  generateAllFiles,
  generateFiles,
} from '../../src/engine/generate-files.js';
import { integrateGeneratedFiles } from '../../src/engine/integrate.js';
import { oneFileForEachPath, samePathWarning } from '../../src/engine/one-file-per-path.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter, GeneratedFile } from '../../src/engine/types.js';
import { writeFiles } from '../../src/engine/writer.js';
import { parseSpec } from '../../src/parser/parse.js';

// Follow-up of #819. An emitter can return two `GeneratedFile` entries that
// the writer resolves to one path: two models whose names give one file
// name, or one class that the emitter writes for each operation that uses
// it. The engine gave each entry to the writer and said nothing. The writer
// applies each entry to the file that the entry before it made. Thus the
// file on the disk was the first entry, the last entry or a merge of them,
// as the write options and the language decide.
//
// Now the engine checks the list before a write (`filesOfRun`, in
// `generateFiles`). Entries of one path that are the same file are one
// entry. Entries of one path that are not the same file get a warning that
// names the path and two of the entries. The writer gets them as before.

const A = 'first content\n';
const B = 'second content\n';
const C = 'third content\n';
const overwrite = { overwriteExisting: true };

/** The warning of the engine for two entries of one path. */
const warning = (
  first: string,
  other: string,
  path: string,
  { options = [] as string[], count = 2, where = '' } = {},
): string => {
  const [differs, result] =
    options.length === 0
      ? ['different content', 'thus the file on the disk can be the first, the last or a merge of them']
      : [`the same content and different write options (${options.join(', ')})`, 'each with its own options'];
  return (
    `[oagen] Warning: ${first} and ${other} return one path${where}, "${path}", with ${differs}. ` +
    `${count} files of the run have this path. The writer applies each one in turn, ${result}. ` +
    `Return one file for each path.`
  );
};

/** What each method of the emitter returns. A method that the row does not name returns no file. */
interface Returned {
  language?: string;
  header?: string;
  models?: GeneratedFile[];
  enums?: GeneratedFile[];
  resources?: GeneratedFile[];
  client?: GeneratedFile[];
  errors?: GeneratedFile[];
  signatures?: GeneratedFile[];
  tests?: GeneratedFile[];
}

const copies = (files: GeneratedFile[] = []) => files.map((file) => ({ ...file }));
const emitterOf = (returned: Returned): Emitter => ({
  language: returned.language ?? 'lines',
  fileHeader: () => returned.header ?? '',
  generateModels: () => copies(returned.models),
  generateEnums: () => copies(returned.enums),
  generateResources: () => copies(returned.resources),
  generateClient: () => copies(returned.client),
  generateErrors: () => copies(returned.errors),
  ...(returned.signatures ? { generateTypeSignatures: () => copies(returned.signatures) } : {}),
  generateTests: () => copies(returned.tests),
});

type Tree = Record<string, string>;

/** Each file below `dir`, without the manifest: path to content. */
function readTree(dir: string, root = dir): Tree {
  const tree: Tree = {};
  if (!existsSync(dir)) return tree;
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) Object.assign(tree, readTree(full, root));
    else if (entry !== '.oagen-manifest.json') tree[relative(root, full)] = readFileSync(full, 'utf-8');
  }
  return tree;
}
const manifestFiles = (dir: string): string[] =>
  JSON.parse(readFileSync(join(dir, '.oagen-manifest.json'), 'utf-8')).files;

const doc = (openapi: string) => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    '/pets': {
      get: {
        operationId: 'getPet',
        tags: ['Pets'],
        'x-public-client': true,
        responses: {
          200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } },
        },
      },
    },
    '/owners': {
      get: {
        operationId: 'getOwner',
        tags: ['Owners'],
        responses: {
          200: {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Owner' } } },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Pet: { type: 'object', properties: { id: { type: 'string' } } },
      Owner: { type: 'object', properties: { id: { type: 'string' } } },
    },
  },
});

describe('two generated files with one path (follow-up of #819)', () => {
  let tmp: string;
  let warnings: string[];
  let log: string[];

  beforeEach(() => {
    tmp = mkdtempSync(join(os.tmpdir(), 'oagen-one-path-'));
    warnings = [];
    log = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warnings.push(args.join(' ')));
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void log.push(args.join(' ')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe('oneFileForEachPath', () => {
    const sourcesOf = (files: GeneratedFile[]) => files.map((_, index) => `entry[${index}]`);
    const check = (files: GeneratedFile[], dir = 'sdk') => oneFileForEachPath(files, sourcesOf(files), dir);

    it('gives the lists of the caller when no path has two entries', () => {
      const files = [
        { path: 'a.txt', content: A },
        { path: 'b.txt', content: A },
      ];
      const sources = sourcesOf(files);
      const result = oneFileForEachPath(files, sources, 'sdk');

      expect(result.files).toBe(files);
      expect(result.sources).toBe(sources);
      expect(result.conflicts).toEqual([]);
    });

    it('makes one entry of the entries that are the same file, and keeps the first', () => {
      const first = { path: 'a.txt', content: A };
      const between = { path: 'b.txt', content: B };
      const result = check([first, between, { path: 'a.txt', content: A }, { path: 'a.txt', content: A }]);

      expect(result.files).toEqual([first, between]);
      expect(result.files[0]).toBe(first);
      expect(result.sources).toEqual(['entry[0]', 'entry[1]']);
      expect(result.conflicts).toEqual([]);
    });

    it('keeps an entry that a second writer needs, also when it is the same file as an earlier entry', () => {
      const files = [
        { path: 'a.txt', content: A },
        { path: 'a.txt', content: A },
        { path: 'a.txt', content: A },
        { path: 'b.txt', content: A },
        { path: 'b.txt', content: A },
      ];
      const sources = sourcesOf(files);

      const result = oneFileForEachPath(files, sources, 'sdk', new Set([2]));
      expect(result.files).toEqual([files[0], files[2], files[3]]);
      expect(result.files[1]).toBe(files[2]);
      expect(result.sources).toEqual(['entry[0]', 'entry[2]', 'entry[3]']);
      expect(result.conflicts).toEqual([]);

      // With each repeat needed, the function drops no entry.
      expect(oneFileForEachPath(files, sources, 'sdk', new Set([1, 2, 4])).files).toBe(files);
    });

    it('reads an option that an entry does not set as its default', () => {
      const result = check([
        { path: 'a.txt', content: A },
        { path: 'a.txt', content: A, skipIfExists: false, overwriteExisting: false, integrateTarget: true },
        // `applyFileHeaders` read `headerPlacement` already, so it is no part of the file.
        { path: 'a.txt', content: A, headerPlacement: 'skip' },
      ]);

      expect(result.files).toEqual([{ path: 'a.txt', content: A }]);
      expect(result.conflicts).toEqual([]);
    });

    it('records the path, each entry, and the first entry that is not the same file as the first', () => {
      const files = [
        { path: 'a.txt', content: A },
        { path: 'b.txt', content: C },
        { path: 'a.txt', content: A },
        { path: 'a.txt', content: B },
        { path: 'a.txt', content: A },
      ];
      const result = check(files);

      // Each entry stays in its place: the writer applies them in turn.
      expect(result.files).toBe(files);
      expect(result.conflicts).toEqual([
        {
          path: 'a.txt',
          entries: [
            { index: 0, source: 'entry[0]', path: 'a.txt' },
            { index: 2, source: 'entry[2]', path: 'a.txt' },
            { index: 3, source: 'entry[3]', path: 'a.txt' },
            { index: 4, source: 'entry[4]', path: 'a.txt' },
          ],
          other: { index: 3, source: 'entry[3]', path: 'a.txt' },
          differs: 'content',
        },
      ]);
    });

    it.each([
      ['skipIfExists', { skipIfExists: true }],
      ['overwriteExisting', { overwriteExisting: true }],
      ['integrateTarget', { integrateTarget: false }],
    ] as const)('records entries with the same content that do not agree on %s', (option, set) => {
      const files = [
        { path: 'a.txt', content: A, ...set },
        { path: 'a.txt', content: A },
      ];
      const result = check(files);

      expect(result.files).toBe(files);
      expect(result.conflicts).toMatchObject([{ path: 'a.txt', differs: [option] }]);
    });

    it('names each option that differs, and the content before an option', () => {
      const both = check([
        { path: 'a.txt', content: A, skipIfExists: true, integrateTarget: false },
        { path: 'a.txt', content: A, overwriteExisting: true },
      ]);
      expect(both.conflicts[0].differs).toEqual(['skipIfExists', 'overwriteExisting', 'integrateTarget']);

      const content = check([
        { path: 'a.txt', content: A, skipIfExists: true },
        { path: 'a.txt', content: B },
      ]);
      expect(content.conflicts[0].differs).toBe('content');
    });

    it.each([
      ['./types/Pet.txt', 'types/Pet.txt'],
      ['types/Pet.txt', 'types//Pet.txt'],
      ['types/x/../Pet.txt', 'types/./Pet.txt'],
      ['../sdk/types/Pet.txt', 'types/Pet.txt'],
    ])('compares the paths as the writer resolves them: %s and %s are one path', (one, two) => {
      const differ = check([
        { path: one, content: A },
        { path: two, content: B },
      ]);
      expect(differ.conflicts).toMatchObject([
        { path: one, other: { index: 1, path: two }, entries: [{ path: one }, { path: two }] },
      ]);

      // With the same content they are one file, and each spelling stays:
      // the manifest records the spelling of a path.
      const same = check([
        { path: one, content: A },
        { path: two, content: A },
        { path: one, content: A },
        { path: two, content: A },
      ]);
      expect(same.files.map((file) => file.path)).toEqual([one, two]);
      expect(same.conflicts).toEqual([]);
    });

    it.each([
      ['types/pet.txt', 'types/Pet.txt', 'the case of a letter'],
      ['types/Pet.txt', 'Types/Pet.txt', 'the case of a letter of a directory'],
      ['types/Pet.txt', 'types/Pet.txt ', 'a space at the end'],
      ['café.txt', 'café.txt', 'the Unicode form'],
    ])('reads %j and %j as two paths: they differ in %s', (one, two) => {
      // A disk can make one file of the two. The check does not ask the disk.
      const files = [
        { path: one, content: A },
        { path: two, content: B },
      ];
      const result = check(files);

      expect(result.files).toBe(files);
      expect(result.conflicts).toEqual([]);
    });

    it('reads the directory of the writer: ../a.txt is not a.txt', () => {
      const files = [
        { path: '../a.txt', content: A },
        { path: 'a.txt', content: B },
      ];
      expect(check(files).conflicts).toEqual([]);
      // In the directory `/`, the writer resolves the two to `/a.txt`.
      expect(check(files, '/').conflicts).toHaveLength(1);
    });

    it('gives one record for each path, in the order of the first entry of the path', () => {
      const result = check([
        { path: 'b.txt', content: A },
        { path: 'a.txt', content: A },
        { path: 'a.txt', content: B },
        { path: 'b.txt', content: B },
      ]);
      expect(result.conflicts.map((conflict) => conflict.path)).toEqual(['b.txt', 'a.txt']);
    });

    it('gives the same result for its own result', () => {
      const files = [
        { path: 'a.txt', content: A },
        { path: 'a.txt', content: A },
        { path: 'b.txt', content: A },
        { path: './b.txt', content: A },
        { path: 'b.txt', content: A },
        { path: 'c.txt', content: A },
        { path: 'c.txt', content: B },
      ];
      const once = check(files);
      const twice = oneFileForEachPath(once.files, once.sources, 'sdk');

      expect(once.files.map((file) => file.path)).toEqual(['a.txt', 'b.txt', './b.txt', 'c.txt', 'c.txt']);
      expect(twice.files).toBe(once.files);
      expect(twice.sources).toBe(once.sources);
      expect(twice.conflicts.map((conflict) => conflict.path)).toEqual(['c.txt']);
    });
  });

  describe('samePathWarning', () => {
    it('names the path, the two entries and what differs', () => {
      const [conflict] = oneFileForEachPath(
        [
          { path: 'types/Pet.txt', content: A },
          { path: 'types/Pet.txt', content: B },
        ],
        ['generateModels[0]', 'generateClient[0]'],
        'sdk',
      ).conflicts;

      expect(samePathWarning(conflict)).toMatchInlineSnapshot(
        `"[oagen] Warning: generateModels[0] and generateClient[0] return one path, "types/Pet.txt", with different content. 2 files of the run have this path. The writer applies each one in turn, thus the file on the disk can be the first, the last or a merge of them. Return one file for each path."`,
      );
    });

    it('names the options that differ, the other spelling of the path, and the directory', () => {
      const [conflict] = oneFileForEachPath(
        [
          { path: './a.txt', content: A, skipIfExists: true },
          { path: 'a.txt', content: A, overwriteExisting: true },
          { path: 'a.txt', content: B },
        ],
        ['generateModels[0]', 'generateModels[1]', 'generateTests[0]'],
        'sdk',
      ).conflicts;

      expect(samePathWarning(conflict, 'target')).toMatchInlineSnapshot(
        `"[oagen] Warning: generateModels[0] and generateModels[1] ("a.txt") return one path of the target, "./a.txt", with the same content and different write options (skipIfExists, overwriteExisting). 3 files of the run have this path. The writer applies each one in turn, each with its own options. Return one file for each path."`,
      );
      expect(samePathWarning(conflict, 'target')).toBe(
        warning('generateModels[0]', 'generateModels[1] ("a.txt")', './a.txt', {
          options: ['skipIfExists', 'overwriteExisting'],
          count: 3,
          where: ' of the target',
        }),
      );
    });
  });

  // The OpenAPI version changes no result of these tests. They run for one version.
  describe.each(['3.1.0'])('generate, OpenAPI %s', (openapi) => {
    let count = 0;

    /** Run `generate` with an emitter that returns `returned`. */
    async function run(
      returned: Returned,
      more: {
        dryRun?: boolean;
        target?: boolean;
        services?: string[];
        publicClient?: boolean;
        /** Files of the output directory before the run. */
        disk?: Tree;
        /** Files of the target before the run. */
        targetDisk?: Tree;
        /** Run in the directory of an earlier run. */
        dir?: string;
      } = {},
    ) {
      const dir = more.dir ?? join(tmp, `run-${count++}`);
      const outputDir = join(dir, 'out');
      const target = more.target ? join(dir, 'target') : undefined;
      for (const [root, tree] of [
        [outputDir, more.disk],
        [join(dir, 'target'), more.targetDisk],
      ] as const) {
        for (const [path, content] of Object.entries(tree ?? {})) {
          mkdirSync(dirname(join(root, path)), { recursive: true });
          writeFileSync(join(root, path), content);
        }
      }
      const specFile = join(tmp, `spec-${openapi}.json`);
      writeFileSync(specFile, JSON.stringify(doc(openapi)));
      warnings.length = 0;
      log.length = 0;
      const files = await generate(await parseSpec(specFile), emitterOf(returned), {
        namespace: 'Pets',
        outputDir,
        target,
        dryRun: more.dryRun,
        services: more.services,
        publicClient: more.publicClient,
      });
      return {
        dir,
        outputDir,
        files,
        paths: files.map((file) => file.path),
        warnings: [...warnings],
        log: [...log],
        disk: readTree(outputDir),
        target: target ? readTree(target) : undefined,
      };
    }

    describe('the case of the follow-up: two methods return one path with two contents', () => {
      const returned: Returned = {
        models: [{ path: 'types/Pet.txt', content: A }],
        client: [{ path: 'types/Pet.txt', content: B }],
      };

      it('gives a warning that names the path and the two sources', async () => {
        const result = await run(returned);

        // Before: no message.
        expect(result.warnings).toEqual([warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt')]);
        // The run does not stop, and the writer gets the two entries, as
        // before. This language has no grammar, so the first entry stays.
        expect(result.paths).toEqual(['types/Pet.txt', 'types/Pet.txt']);
        expect(result.disk).toEqual({ 'types/Pet.txt': A });
        expect(manifestFiles(result.outputDir)).toEqual(['types/Pet.txt']);
      });

      it('gives the same warning with --dry-run, and writes no file', async () => {
        const result = await run(returned, { dryRun: true });

        expect(result.warnings).toEqual([warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt')]);
        expect(result.paths).toEqual(['types/Pet.txt', 'types/Pet.txt']);
        expect(result.disk).toEqual({});
      });

      it('gives the same warning and the same file in a second run', async () => {
        const first = await run(returned);
        const second = await run(returned, { dir: first.dir });

        expect(second.warnings).toEqual(first.warnings);
        expect(second.disk).toEqual(first.disk);
      });

      it.each([
        ['a --services run', { services: ['Pets'] }],
        ['a --public-client run', { publicClient: true }],
      ])('gives the same warning in %s', async (_name, mode) => {
        const result = await run(returned, mode);

        expect(result.warnings).toEqual([warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt')]);
        expect(result.disk).toEqual({ 'types/Pet.txt': A });
      });
    });

    describe('entries that are the same file', () => {
      it('is one file, with no message', async () => {
        const result = await run({
          models: [{ path: 'types/Pet.txt', content: A }],
          client: [{ path: 'types/Pet.txt', content: A }],
          tests: [{ path: 'types/Pet.txt', content: A }],
        });

        expect(result.warnings).toEqual([]);
        // Before: the path three times.
        expect(result.paths).toEqual(['types/Pet.txt']);
        expect(result.disk).toEqual({ 'types/Pet.txt': A });
        expect(manifestFiles(result.outputDir)).toEqual(['types/Pet.txt']);

        const dry = await run(
          { models: [{ path: 'types/Pet.txt', content: A }], client: [{ path: 'types/Pet.txt', content: A }] },
          { dryRun: true },
        );
        expect(dry.warnings).toEqual([]);
        expect(dry.paths).toEqual(['types/Pet.txt']);
      });

      it('is one file when the entries have the same header', async () => {
        const result = await run({
          header: '// generated',
          models: [{ path: 'types/Pet.txt', content: A }],
          client: [{ path: 'types/Pet.txt', content: A }],
        });

        expect(result.warnings).toEqual([]);
        expect(result.files).toEqual([{ path: 'types/Pet.txt', content: `// generated\n\n${A}`, skipIfExists: false }]);
      });

      it('is one file for the fixtures that a test emitter returns for each operation', async () => {
        // The emitters of the WorkOS SDKs return a JSON fixture one time for
        // each test that reads it: with `skipIfExists` (Node) or with
        // `overwriteExisting` (Python, PHP), and with no header.
        const fixture = (path: string, more: Partial<GeneratedFile>): GeneratedFile => ({
          path,
          content: '{"a":1}',
          headerPlacement: 'skip',
          ...more,
        });
        const result = await run({
          header: '// generated',
          tests: [
            fixture('fixtures/list-flag.json', { skipIfExists: true }),
            fixture('fixtures/list-group.json', overwrite),
            fixture('fixtures/list-flag.json', { skipIfExists: true }),
            fixture('fixtures/list-group.json', overwrite),
            fixture('fixtures/list-flag.json', { skipIfExists: true }),
          ],
        });

        expect(result.warnings).toEqual([]);
        expect(result.paths).toEqual(['fixtures/list-flag.json', 'fixtures/list-group.json']);
        expect(result.disk).toEqual({ 'fixtures/list-flag.json': '{"a":1}', 'fixtures/list-group.json': '{"a":1}' });
      });

      it('keeps each spelling of the path, because the manifest records the spelling', async () => {
        const result = await run({
          models: [
            { path: 'a.txt', content: A },
            { path: './a.txt', content: A },
          ],
          client: [
            { path: 'a.txt', content: A },
            { path: 'x/../a.txt', content: A },
          ],
        });

        expect(result.warnings).toEqual([]);
        // Before: `a.txt` two times.
        expect(result.paths).toEqual(['a.txt', './a.txt', 'x/../a.txt']);
        expect(result.disk).toEqual({ 'a.txt': A });
        // As before. A run that drops a spelling makes the next prune remove the file.
        expect(manifestFiles(result.outputDir)).toEqual(['./a.txt', 'a.txt', 'x/../a.txt']);
      });

      it('counts a file that the writer does not touch one time', async () => {
        const result = await run(
          { models: [{ path: 'types/Pet.txt', content: A }], client: [{ path: 'types/Pet.txt', content: A }] },
          { disk: { 'types/Pet.txt': '@oagen-ignore-file\nby hand\n' } },
        );

        // Before: `Ignored 2 files (@oagen-ignore-file)`.
        expect(result.log).toContain('Ignored 1 files (@oagen-ignore-file)');
        expect(result.disk).toEqual({ 'types/Pet.txt': '@oagen-ignore-file\nby hand\n' });
      });

      it('writes the merge of a file of the user one time, with the same result', async () => {
        const pet = 'export interface Pet {\n  id: string;\n}\n';
        const result = await run(
          {
            language: 'node',
            models: [{ path: 'src/pet.ts', content: pet }],
            client: [{ path: 'src/pet.ts', content: pet }],
          },
          { disk: { 'src/pet.ts': 'export interface Hand {\n  id: string;\n}\n' } },
        );

        expect(result.warnings).toEqual([]);
        expect(result.paths).toEqual(['src/pet.ts']);
        expect(result.disk).toEqual({ 'src/pet.ts': `export interface Hand {\n  id: string;\n}\n\n${pet}` });
      });
    });

    describe('entries with one path and two contents: the writer gets them as before', () => {
      it.each<[string, Returned, Tree]>([
        [
          'the last entry, with overwriteExisting',
          {
            models: [{ path: 'types/Pet.txt', content: A, ...overwrite }],
            client: [{ path: 'types/Pet.txt', content: B, ...overwrite }],
          },
          { 'types/Pet.txt': B },
        ],
        [
          'a deep merge, for a .json file',
          {
            models: [{ path: 'pkg.json', content: '{"a":1,"list":[1]}' }],
            client: [{ path: 'pkg.json', content: '{"b":2,"list":[2]}' }],
          },
          { 'pkg.json': '{\n  "a": 1,\n  "list": [\n    2\n  ],\n  "b": 2\n}\n' },
        ],
        [
          'an AST merge, for a language with a grammar',
          {
            language: 'node',
            models: [{ path: 'src/pet.ts', content: 'export interface Pet {\n  id: string;\n}\n' }],
            client: [{ path: 'src/pet.ts', content: 'export interface Owner {\n  id: string;\n}\n' }],
          },
          { 'src/pet.ts': 'export interface Pet {\n  id: string;\n}\n\nexport interface Owner {\n  id: string;\n}\n' },
        ],
        [
          'the first entry, when the second has skipIfExists',
          {
            models: [{ path: 'types/Pet.txt', content: A }],
            client: [{ path: 'types/Pet.txt', content: B, skipIfExists: true }],
          },
          { 'types/Pet.txt': A },
        ],
        [
          'the first entry, when it holds @oagen-ignore-file',
          {
            models: [{ path: 'types/Pet.txt', content: `@oagen-ignore-file\n${A}` }],
            client: [{ path: 'types/Pet.txt', content: B, ...overwrite }],
          },
          { 'types/Pet.txt': `@oagen-ignore-file\n${A}` },
        ],
      ])('gives the warning, and the disk holds %s', async (_name, returned, disk) => {
        const path = returned.models![0].path;
        const result = await run(returned);

        expect(result.warnings).toEqual([warning('generateModels[0]', 'generateClient[0]', path)]);
        expect(result.paths).toEqual([path, path]);
        expect(result.disk).toEqual(disk);
      });

      it('leaves a file of the user as it is, as before', async () => {
        const result = await run(
          { models: [{ path: 'types/Pet.txt', content: A }], client: [{ path: 'types/Pet.txt', content: B }] },
          { disk: { 'types/Pet.txt': 'by hand\n' } },
        );

        expect(result.warnings).toHaveLength(1);
        expect(result.disk).toEqual({ 'types/Pet.txt': 'by hand\n' });
      });

      it('names the first entry that differs, and counts each entry of the path', async () => {
        // The PHP emitter of the WorkOS SDKs returns the class of a
        // parameter group one time for each operation that has the group.
        // In one of four entries, the member is optional.
        const result = await run({
          resources: [
            { path: 'lib/ParentResourceById.php', content: A, ...overwrite },
            { path: 'lib/Other.php', content: C, ...overwrite },
            { path: 'lib/ParentResourceById.php', content: A, ...overwrite },
            { path: 'lib/ParentResourceById.php', content: B, ...overwrite },
            { path: 'lib/ParentResourceById.php', content: A, ...overwrite },
          ],
        });

        expect(result.warnings).toEqual([
          warning('generateResources[0]', 'generateResources[3]', 'lib/ParentResourceById.php', { count: 4 }),
        ]);
        // No entry goes: the last entry decides the file, as before.
        expect(result.paths).toEqual([
          'lib/ParentResourceById.php',
          'lib/Other.php',
          'lib/ParentResourceById.php',
          'lib/ParentResourceById.php',
          'lib/ParentResourceById.php',
        ]);
        expect(result.disk).toEqual({ 'lib/ParentResourceById.php': A, 'lib/Other.php': C });
      });

      it('names two entries of one method', async () => {
        // Two models whose names give one file name.
        const result = await run({
          models: [
            { path: 'models/user_profile.txt', content: 'UserProfile\n' },
            { path: 'models/user_profile.txt', content: 'User_Profile\n' },
          ],
        });

        expect(result.warnings).toEqual([warning('generateModels[0]', 'generateModels[1]', 'models/user_profile.txt')]);
      });

      it('names each method of the emitter as a source', async () => {
        const one = (content: string): GeneratedFile[] => [{ path: 'x.txt', content }];
        const all = await run({
          models: one('1'),
          enums: one('2'),
          resources: one('3'),
          client: one('4'),
          errors: one('5'),
          signatures: one('6'),
          tests: one('7'),
        });
        expect(all.warnings).toEqual([warning('generateModels[0]', 'generateEnums[0]', 'x.txt', { count: 7 })]);

        const pairs: [Returned, string, string][] = [
          [{ enums: one('1'), resources: one('2') }, 'generateEnums[0]', 'generateResources[0]'],
          [{ resources: one('1'), client: one('2') }, 'generateResources[0]', 'generateClient[0]'],
          [{ client: one('1'), errors: one('2') }, 'generateClient[0]', 'generateErrors[0]'],
          [{ errors: one('1'), signatures: one('2') }, 'generateErrors[0]', 'generateTypeSignatures[0]'],
          [{ signatures: one('1'), tests: one('2') }, 'generateTypeSignatures[0]', 'generateTests[0]'],
        ];
        for (const [returned, first, other] of pairs) {
          expect((await run(returned, { dryRun: true })).warnings).toEqual([warning(first, other, 'x.txt')]);
        }
      });

      it('gives one warning for each path', async () => {
        const result = await run({
          models: [
            { path: 'a.txt', content: A },
            { path: 'b.txt', content: A },
          ],
          client: [
            { path: 'b.txt', content: B },
            { path: 'a.txt', content: B },
          ],
        });

        expect(result.warnings).toEqual([
          warning('generateModels[0]', 'generateClient[1]', 'a.txt'),
          warning('generateModels[1]', 'generateClient[0]', 'b.txt'),
        ]);
      });

      it('compares the content with its header', async () => {
        const returned: Returned = {
          models: [{ path: 'types/Pet.txt', content: A }],
          client: [{ path: 'types/Pet.txt', content: A, headerPlacement: 'skip' }],
        };

        // One entry gets the header and the other does not: two contents.
        const withHeader = await run({ ...returned, header: '// generated' });
        expect(withHeader.warnings).toEqual([warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt')]);
        // With no header, the two are the same bytes.
        const noHeader = await run(returned);
        expect(noHeader.warnings).toEqual([]);
        expect(noHeader.paths).toEqual(['types/Pet.txt']);
      });

      it('compares the paths as the writer resolves them', async () => {
        const result = await run({
          models: [{ path: './types/Pet.txt', content: A }],
          client: [{ path: 'types/x/../Pet.txt', content: B }],
        });

        expect(result.warnings).toEqual([
          warning('generateModels[0]', 'generateClient[0] ("types/x/../Pet.txt")', './types/Pet.txt'),
        ]);
        expect(Object.keys(result.disk)).toEqual(['types/Pet.txt']);
      });
    });

    describe('entries with one path, the same content and other write options', () => {
      it.each<[string, Partial<GeneratedFile>, Partial<GeneratedFile>]>([
        ['skipIfExists', { skipIfExists: true }, {}],
        ['overwriteExisting', {}, { overwriteExisting: true }],
        ['integrateTarget', { integrateTarget: false }, {}],
      ])('gives a warning that names %s, and the writer gets the two', async (option, first, second) => {
        const result = await run({
          models: [{ path: 'types/Pet.txt', content: A, ...first }],
          client: [{ path: 'types/Pet.txt', content: A, ...second }],
        });

        expect(result.warnings).toEqual([
          warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt', { options: [option] }),
        ]);
        expect(result.paths).toEqual(['types/Pet.txt', 'types/Pet.txt']);
        expect(result.disk).toEqual({ 'types/Pet.txt': A });
      });

      it('lets the entry with overwriteExisting write over a file of the user, as before', async () => {
        const result = await run(
          {
            models: [{ path: 'types/Pet.txt', content: A, skipIfExists: true }],
            client: [{ path: 'types/Pet.txt', content: A, ...overwrite }],
          },
          { disk: { 'types/Pet.txt': 'by hand\n' } },
        );

        // The first entry leaves the file, and the second writes over it.
        // One entry with the options of the first would leave the file.
        expect(result.warnings).toEqual([
          warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt', {
            options: ['skipIfExists', 'overwriteExisting'],
          }),
        ]);
        expect(result.disk).toEqual({ 'types/Pet.txt': A });
      });

      it('gives the target the entry that is for the target, as before', async () => {
        const result = await run(
          {
            models: [{ path: 'types/Pet.txt', content: A, integrateTarget: false }],
            client: [{ path: 'types/Pet.txt', content: A }],
          },
          { target: true },
        );

        // One entry with the options of the first would give the target no file.
        expect(result.warnings).toEqual([
          warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt', { options: ['integrateTarget'] }),
        ]);
        expect(result.target).toEqual({ 'types/Pet.txt': A });
      });
    });

    describe('the list of the target pass', () => {
      // The target pass removes the `<language>/` prefix of a path. Thus two
      // paths of the output directory can be one path of the target.
      const twoPaths: Returned = {
        models: [{ path: 'lines/a.txt', content: A }],
        client: [{ path: 'a.txt', content: B }],
      };
      const ofTarget = warning('generateModels[0] ("lines/a.txt")', 'generateClient[0]', 'a.txt', {
        where: ' of the target',
      });

      it('gives a warning for two paths of the output that are one path of the target', async () => {
        const result = await run(twoPaths, { target: true });

        // Before: no message.
        expect(result.warnings).toEqual([ofTarget]);
        expect(result.disk).toEqual({ 'lines/a.txt': A, 'a.txt': B });
        // As before: the target has no grammar for this language, so the first entry stays.
        expect(result.target).toEqual({ 'a.txt': A });
      });

      it('gives the same warning with --dry-run', async () => {
        expect((await run(twoPaths, { target: true, dryRun: true })).warnings).toEqual([ofTarget]);
      });

      it('gives no warning without a target: the two are two files', async () => {
        const result = await run(twoPaths);

        expect(result.warnings).toEqual([]);
        expect(result.disk).toEqual({ 'lines/a.txt': A, 'a.txt': B });
      });

      it('gives no message when the two have the same content', async () => {
        const result = await run(
          { models: [{ path: 'lines/a.txt', content: A }], client: [{ path: 'a.txt', content: A }] },
          { target: true },
        );

        expect(result.warnings).toEqual([]);
        expect(result.target).toEqual({ 'a.txt': A });
      });

      it('gives no message when the two differ only in skipIfExists: the target pass does not read it', async () => {
        const result = await run(
          {
            models: [{ path: 'lines/a.txt', content: A, skipIfExists: true }],
            client: [{ path: 'a.txt', content: A }],
          },
          { target: true },
        );

        expect(result.warnings).toEqual([]);
        expect(result.target).toEqual({ 'a.txt': A });
      });

      it('gives one warning for a path that the two directories share', async () => {
        const result = await run(
          { models: [{ path: 'types/Pet.txt', content: A }], client: [{ path: 'types/Pet.txt', content: B }] },
          { target: true },
        );

        expect(result.warnings).toEqual([warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt')]);
        expect(result.target).toEqual({ 'types/Pet.txt': A });
      });

      it('does not count an entry that is not for the target', async () => {
        const result = await run(
          {
            models: [{ path: 'lines/a.txt', content: A, integrateTarget: false }],
            client: [{ path: 'a.txt', content: B }],
          },
          { target: true },
        );

        expect(result.warnings).toEqual([]);
        expect(result.target).toEqual({ 'a.txt': B });
      });

      it('gives a second warning when the target joins a third entry to a path of the output', async () => {
        const result = await run(
          {
            models: [{ path: 'a.txt', content: A }],
            client: [{ path: 'a.txt', content: B }],
            tests: [{ path: 'lines/a.txt', content: C }],
          },
          { target: true },
        );

        expect(result.warnings).toEqual([
          warning('generateModels[0]', 'generateClient[0]', 'a.txt'),
          warning('generateModels[0]', 'generateClient[0]', 'a.txt', { count: 3, where: ' of the target' }),
        ]);
      });

      it('keeps each entry of a conflict of the target, also the entry that is a repeat for the output', async () => {
        // The two entries of `lines/a.txt` are the same file for the output
        // directory. In the target, `a.txt` comes between them. The three
        // have `overwriteExisting`, so the last entry decides the file of
        // the target. Without the last entry, the target would hold B.
        const returned: Returned = {
          models: [{ path: 'lines/a.txt', content: A, ...overwrite }],
          client: [{ path: 'a.txt', content: B, ...overwrite }],
          tests: [{ path: 'lines/a.txt', content: A, ...overwrite }],
        };
        const result = await run(returned, { target: true });

        expect(result.paths).toEqual(['lines/a.txt', 'a.txt', 'lines/a.txt']);
        expect(result.warnings).toEqual([
          warning('generateModels[0] ("lines/a.txt")', 'generateClient[0]', 'a.txt', {
            count: 3,
            where: ' of the target',
          }),
        ]);
        expect(result.disk).toEqual({ 'lines/a.txt': A, 'a.txt': B });
        expect(result.target).toEqual({ 'a.txt': A });
        // `--dry-run` gives the same list.
        expect((await run(returned, { target: true, dryRun: true })).paths).toEqual(result.paths);

        // With no target, the two are one file, and no writer reads the second.
        const noTarget = await run(returned);
        expect(noTarget.paths).toEqual(['lines/a.txt', 'a.txt']);
        expect(noTarget.warnings).toEqual([]);
        expect(noTarget.disk).toEqual({ 'lines/a.txt': A, 'a.txt': B });
      });

      it('makes one entry of a repeat when the path of the target has no conflict', async () => {
        const result = await run(
          {
            models: [{ path: 'lines/a.txt', content: A, ...overwrite }],
            client: [{ path: 'a.txt', content: A, ...overwrite }],
            tests: [
              { path: 'lines/a.txt', content: A, ...overwrite },
              { path: 'a.txt', content: A, ...overwrite },
            ],
          },
          { target: true },
        );

        expect(result.paths).toEqual(['lines/a.txt', 'a.txt']);
        expect(result.warnings).toEqual([]);
        expect(result.target).toEqual({ 'a.txt': A });
      });

      it('makes one entry of a repeat that is not for the target', async () => {
        // The target pass does not get the entries of `lines/a.txt`, so no
        // writer applies the second after an entry of another content.
        const result = await run(
          {
            models: [{ path: 'lines/a.txt', content: A, ...overwrite, integrateTarget: false }],
            client: [{ path: 'a.txt', content: B, ...overwrite }],
            tests: [{ path: 'lines/a.txt', content: A, ...overwrite, integrateTarget: false }],
          },
          { target: true },
        );

        expect(result.paths).toEqual(['lines/a.txt', 'a.txt']);
        expect(result.warnings).toEqual([]);
        expect(result.target).toEqual({ 'a.txt': B });
      });
    });

    describe('the check changes no file', () => {
      const pet = 'export interface Pet {\n  id: string;\n}\n';
      const owner = 'export interface Owner {\n  id: string;\n}\n';
      /** Each kind of entry that the writer reads in its own way, as [emitter, files of the user]. */
      const rows: [string, Returned, Tree][] = [
        ['no option', { models: [{ path: 'a.txt', content: A }], client: [{ path: 'a.txt', content: B }] }, {}],
        [
          'overwriteExisting',
          {
            header: '// generated',
            models: [{ path: 'a.txt', content: A, ...overwrite }],
            client: [{ path: 'a.txt', content: B, ...overwrite }],
            tests: [{ path: 'a.txt', content: A, ...overwrite }],
          },
          { 'a.txt': 'by hand\n' },
        ],
        [
          'skipIfExists',
          {
            models: [{ path: 'a.txt', content: A, skipIfExists: true }],
            client: [{ path: 'a.txt', content: B, skipIfExists: true }],
          },
          {},
        ],
        [
          'a .json file',
          {
            models: [{ path: 'pkg.json', content: '{"a":1,"list":[1]}' }],
            client: [{ path: 'pkg.json', content: '{"b":2,"list":[2]}' }],
          },
          { 'pkg.json': '{"mine":true}' },
        ],
        [
          'a language with a grammar',
          {
            language: 'node',
            header: '// generated',
            models: [{ path: 'src/pet.ts', content: pet }],
            client: [{ path: 'src/pet.ts', content: owner }],
          },
          { 'src/pet.ts': 'export interface Hand {\n  id: string;\n}\n' },
        ],
        [
          'a test file',
          {
            tests: [
              { path: 'pet_test.go', content: A },
              { path: 'pet_test.go', content: B, ...overwrite },
            ],
          },
          { 'pet_test.go': 'by hand\n' },
        ],
        [
          'the spellings of one path',
          { models: [{ path: './a.txt', content: A }], client: [{ path: 'a.txt', content: B, ...overwrite }] },
          {},
        ],
        [
          'two paths of the output that are one path of the target, with a repeat',
          {
            models: [{ path: 'lines/a.txt', content: A, ...overwrite }],
            client: [{ path: 'a.txt', content: B, ...overwrite }],
            tests: [{ path: 'lines/a.txt', content: A, ...overwrite }],
          },
          {},
        ],
        [
          'the same, as .json files with no option',
          {
            models: [{ path: 'lines/c.json', content: '{"a":1,"k":[1]}' }],
            client: [{ path: 'c.json', content: '{"b":2,"k":[2]}' }],
            tests: [
              { path: 'lines/c.json', content: '{"a":1,"k":[1]}' },
              { path: 'c.json', content: '{"b":2,"k":[2]}' },
            ],
          },
          { 'c.json': '{"mine":true}' },
        ],
        [
          'the same, in a language with a grammar',
          {
            language: 'node',
            header: '// generated',
            models: [{ path: 'node/src/pet.ts', content: pet }],
            client: [{ path: 'src/pet.ts', content: owner }],
            tests: [{ path: 'node/src/pet.ts', content: pet }],
          },
          { 'src/pet.ts': 'export interface Hand {\n  id: string;\n}\n' },
        ],
      ];

      /** What the two writers make of the list of the emitter, with no check. */
      async function writeUnchecked(returned: Returned, disk: Tree): Promise<{ disk: Tree; target: Tree }> {
        const dir = join(tmp, `unchecked-${count++}`);
        const outputDir = join(dir, 'out');
        const targetDir = join(dir, 'target');
        for (const [path, content] of Object.entries(disk)) {
          for (const root of [outputDir, targetDir]) {
            mkdirSync(dirname(join(root, path)), { recursive: true });
            writeFileSync(join(root, path), content);
          }
        }
        const specFile = join(tmp, `spec-${openapi}.json`);
        writeFileSync(specFile, JSON.stringify(doc(openapi)));
        const parsed = await parseSpec(specFile);
        const emitter = emitterOf(returned);
        const ctx = buildEmitterContext(parsed, { namespace: 'Pets', outputDir });
        const header = emitter.fileHeader();
        const files = applyFileHeaders(generateAllFiles(parsed, emitter, ctx), header);
        await writeFiles(files, outputDir, { language: emitter.language, header });
        await integrateGeneratedFiles({ files, language: emitter.language, targetDir, header });
        return { disk: readTree(outputDir), target: readTree(targetDir) };
      }

      it.each(rows)('writes what the writers make of the list of the emitter: %s', async (_name, returned, disk) => {
        const unchecked = await writeUnchecked(returned, disk);

        // With no target, the files of the output directory.
        const result = await run(returned, { disk });
        expect(result.disk).toEqual(unchecked.disk);

        // With a target, the files of the two directories.
        const withTarget = await run(returned, { disk, targetDisk: disk, target: true });
        expect(withTarget.warnings.length).toBeGreaterThan(0);
        expect(withTarget.disk).toEqual(unchecked.disk);
        expect(withTarget.target).toEqual(unchecked.target);
      });

      it.each(rows)(
        'writes the SDK of an emitter that returns each file one time: %s',
        async (_name, returned, disk) => {
          // `once` returns the first entry of the row one time. `repeated`
          // returns that entry three times: two times from `generateModels`
          // and one time from `generateTests`.
          const once: Returned = { language: returned.language, header: returned.header };
          const first = (returned.models ?? returned.tests)!.slice(0, 1);
          once.models = first;
          const repeated: Returned = { ...once, models: [...first, ...first], tests: first };

          const one = await run(once, { disk });
          const three = await run(repeated, { disk });

          expect(three.warnings).toEqual([]);
          expect(three.files).toEqual(one.files);
          expect(three.disk).toEqual(one.disk);
          expect(manifestFiles(three.outputDir)).toEqual(manifestFiles(one.outputDir));
          expect(three.log).toEqual(one.log);
        },
      );
    });

    describe('left as it is', () => {
      it('gives no message for two names that differ only in case', async () => {
        const result = await run({
          models: [{ path: 'types/pet.txt', content: A }],
          client: [{ path: 'types/Pet.txt', content: B }],
        });

        // On a disk that does not tell the two apart, the writer makes one
        // file of them, as before. The check does not ask the disk.
        expect(result.warnings).toEqual([]);
        expect(result.paths).toEqual(['types/pet.txt', 'types/Pet.txt']);
      });

      it('gives a file with skipIfExists and no header its header in the second run, not in the first', async () => {
        const returned: Returned = {
          header: '// generated',
          models: [{ path: 'README.txt', content: A, skipIfExists: true, headerPlacement: 'skip' }],
          client: [{ path: 'README.txt', content: A, skipIfExists: true, headerPlacement: 'skip' }],
        };
        const first = await run(returned);

        // Before, the second entry was a second run for the writer: it found
        // a file with no header and added the header. Now the first run
        // writes the file as one entry does.
        expect(first.warnings).toEqual([]);
        expect(first.disk).toEqual({ 'README.txt': A });
        // The second run adds the header, as it does for a path with one entry.
        expect((await run(returned, { dir: first.dir })).disk).toEqual({ 'README.txt': `// generated\n\n${A}` });
        const single = await run({ ...returned, client: [] });
        expect(single.disk).toEqual({ 'README.txt': A });
        expect((await run({ ...returned, client: [] }, { dir: single.dir })).disk).toEqual({
          'README.txt': `// generated\n\n${A}`,
        });
      });
    });

    describe('runs with no path two times', () => {
      it('gives the list of the emitter, with no message', async () => {
        const result = await run({
          models: [{ path: 'types/Pet.txt', content: A }],
          client: [{ path: 'client.txt', content: B }],
        });

        expect(result.warnings).toEqual([]);
        expect(result.paths).toEqual(['types/Pet.txt', 'client.txt']);
        expect(result.disk).toEqual({ 'types/Pet.txt': A, 'client.txt': B });
      });

      it('gives no file for an emitter that returns none', async () => {
        const result = await run({});

        expect(result.warnings).toEqual([]);
        expect(result.paths).toEqual([]);
      });
    });

    describe('the functions of the package', () => {
      const returned: Returned = {
        models: [
          { path: 'types/Pet.txt', content: A },
          { path: 'same.txt', content: A },
        ],
        client: [
          { path: 'types/Pet.txt', content: B },
          { path: 'same.txt', content: A },
        ],
      };
      const spec = async () => {
        const specFile = join(tmp, `spec-${openapi}.json`);
        writeFileSync(specFile, JSON.stringify(doc(openapi)));
        return parseSpec(specFile);
      };

      it('checks the list in generateFiles, the one place', async () => {
        const result = generateFiles(await spec(), emitterOf(returned), { namespace: 'Pets', outputDir: tmp });

        expect(result.files.map((file) => file.path)).toEqual(['types/Pet.txt', 'same.txt', 'types/Pet.txt']);
        expect(warnings).toEqual([warning('generateModels[0]', 'generateClient[0]', 'types/Pet.txt')]);
      });

      it('checks the list of the target pass in generateFiles too, for a target that is not empty', async () => {
        const twoPaths = emitterOf({
          models: [{ path: 'lines/a.txt', content: A }],
          client: [{ path: 'a.txt', content: B }],
        });
        const base = { namespace: 'Pets', outputDir: join(tmp, 'out') };

        generateFiles(await spec(), twoPaths, { ...base, target: join(tmp, 'target') });
        expect(warnings).toEqual([
          warning('generateModels[0] ("lines/a.txt")', 'generateClient[0]', 'a.txt', { where: ' of the target' }),
        ]);

        // `generate` runs no target pass for an empty target.
        warnings.length = 0;
        generateFiles(await spec(), twoPaths, { ...base, target: '' });
        expect(warnings).toEqual([]);
      });

      it('gives each entry of the emitter in generateAllFiles, as before', async () => {
        const parsed = await spec();
        const ctx = buildEmitterContext(parsed, { namespace: 'Pets', outputDir: tmp });
        const files = generateAllFiles(parsed, emitterOf(returned), ctx);

        expect(files.map((file) => file.path)).toEqual(['types/Pet.txt', 'same.txt', 'types/Pet.txt', 'same.txt']);
        expect(warnings).toEqual([]);
      });
    });
  });
});
