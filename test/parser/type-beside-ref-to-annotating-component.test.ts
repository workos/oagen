import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec, type OpenApiDocument } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import { clearSchemaNameTransform, extractSchemas, type SchemaObject } from '../../src/parser/schemas.js';
import { refReadAsAllOfMember, refSiblingsAsAllOf, saysWhatInstanceIs } from '../../src/parser/inline-models.js';
import type { ApiSpec, Field, Model, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #790. With `When: { format: 'date-time', description: 'When to
 * remind.' }`, a component that only annotates, four spellings are one
 * schema:
 *
 * - `{ type: 'string', format: 'date-time', description: 'When to remind.' }` (inline),
 * - `{ allOf: [{ type: 'string' }, { $ref: When }] }` (all-of; #769),
 * - `{ type: 'string', allOf: [{ $ref: When }] }` (beside, in OAS 3.0 and 3.1),
 * - `{ $ref: When, type: 'string' }` (sibling, in OAS 3.1, where `$ref` is an applicator).
 *
 * The last two were `unknown`: the schema an `allOf` is written on was not
 * asked what an instance is (part A), and a schema that writes a `$ref` was
 * the reference to every reader, whatever stood beside it (part B). Part B
 * is one step ahead of the readers (`refSiblingsAsAllOf`): the document is
 * read with `{ $ref: R, ...K }` written as `{ ...K, allOf: [{ $ref: R }] }`.
 */

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

let warn: MockInstance;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});
const warnings = (): string[] => warn.mock.calls.map(([m]) => String(m));

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-790-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));
/** `doc` parsed, with the warnings that one parse printed; the error's first line where it does not parse. */
async function read(doc: unknown): Promise<{ spec?: ApiSpec; warned: string[]; error?: string }> {
  warn.mockClear();
  try {
    const spec = await parse(doc);
    return { spec, warned: warnings() };
  } catch (error) {
    return { warned: warnings(), error: String((error as Error).message).split('\n')[0] };
  }
}

type Doc = Record<string, unknown>;
type Schema = Doc | boolean;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const string = { type: 'string' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });

const VERSIONS = ['3.1.0', '3.0.3'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
type Version = (typeof VERSIONS)[number];

/** The issue's annotating component, and the same keywords written out. */
const when = { format: 'date-time', description: 'When to remind.' };
const When = ref('When');

/** The components every document of this file holds. */
const FIXED: Doc = {
  When: when,
  Text: string,
  Any: true,
  Empty: {},
  Never: false,
  NeverAlias: ref('Never'),
  Limit: { maxLength: 40 },
  Owner: { type: 'object', properties: { name: string } },
  Pet: { type: 'object', properties: { id: string } },
};

/** `GET /notes/{noteId}` (`getNote`) returning `$ref: Note`, beside `schemas`, `paths` and the other sections. */
const document = (openapi: Version, schemas: Doc, paths: Doc = {}, more: Doc = {}): Doc => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    '/notes/{noteId}': {
      get: {
        operationId: 'getNote',
        parameters: [{ name: 'noteId', in: 'path', required: true, schema: string }],
        responses: { '200': { description: 'OK', ...json(ref('Note')) } },
      },
    },
    ...paths,
  },
  ...(more['webhooks'] !== undefined && { webhooks: more['webhooks'] }),
  components: {
    schemas: { ...FIXED, Note: { type: 'object', properties: { id: string } }, ...schemas },
    ...(more['components'] as Doc | undefined),
  },
});
/** `Note.p` written as `p`, beside `schemas`. */
const noteDoc = (openapi: Version, p: unknown, schemas: Doc = {}): Doc =>
  document(openapi, { Note: { type: 'object', properties: { p } }, ...schemas });

const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
const fieldOf = (spec: ApiSpec, name: string, field: string): Field | undefined =>
  modelOf(spec, name)?.fields.find((f) => f.name === field);

/** A type in a word: `string(date-time)`, `string | null`, `string[]`, `map<string>`, `(string | integer)`. */
const show = (type: TypeRef | undefined): string => {
  if (!type) return 'none';
  switch (type.kind) {
    case 'nullable':
      return `${show(type.inner)} | null`;
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'union':
      return `(${type.variants.map(show).join(' | ')})`;
    case 'primitive':
      return `${type.type}${type.format ? `(${type.format})` : ''}`;
    case 'literal':
      return JSON.stringify(type.value);
    default:
      return `${type.kind} ${type.name}`;
  }
};
/** A field in a line: its type, its description, its limits. */
const fieldLine = (field: Field | undefined): string =>
  field === undefined
    ? 'no field'
    : `${show(field.type)}${field.description ? ` "${field.description}"` : ''}${
        field.constraints ? ` ${JSON.stringify(field.constraints)}` : ''
      }`;
/** `Note.p` of `doc`, in a line; the error where the document does not parse. */
const pLine = async (doc: unknown): Promise<string> => {
  const { spec, error } = await read(doc);
  return spec ? fieldLine(fieldOf(spec, 'Note', 'p')) : `fails: ${error}`;
};
/** The models and enums of `spec` by name, each model with its fields. */
const namesOf = (spec: ApiSpec): string =>
  [
    ...spec.models.map((m) => `${m.name} { ${m.fields.map((f) => f.name).join(', ')} }`),
    ...spec.enums.map((e) => `enum ${e.name}`),
  ].join('; ');

/** `oagen diff --old <old> --new <new>`: the exit code it ends with. */
async function diffExit(oldDoc: unknown, newDoc: unknown): Promise<number> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const files = { old: await writeDoc(oldDoc, 'old.json'), new: await writeDoc(newDoc, 'new.json') };
    const error = (await diffCommand(files).catch((e: unknown) => e)) as { exitCode: number };
    return error.exitCode;
  } finally {
    log.mockRestore();
  }
}

/** The two documents are one IR (every model, enum, operation and warning), and `diffSpecs` reports nothing, either way. */
async function expectOneIr(first: unknown, second: unknown, label = ''): Promise<ApiSpec> {
  const [a, b] = [await read(first), await read(second)];
  expect(a.error, label).toBeUndefined();
  expect(b.error, label).toBeUndefined();
  expect(a.spec, label).toEqual(b.spec);
  expect(a.warned, label).toEqual(b.warned);
  expect(diffSpecs(a.spec!, b.spec!).changes, label).toEqual([]);
  expect(diffSpecs(b.spec!, a.spec!).changes, label).toEqual([]);
  return a.spec!;
}

/** Read `run` with `schemas` as the document's components, as the parser reads a schema while it extracts them. */
const within = <T>(schemas: Record<string, SchemaObject>, openapi: Version, run: () => T): T => {
  const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    extractSchemas(schemas, { document: { openapi, components: { schemas } } });
    return run();
  } finally {
    clearSchemaNameTransform();
    quiet.mockRestore();
  }
};

/** The tables that read a few hundred documents take longer than a test's 20 s on a loaded machine. */
const SLOW = 120_000;

/** A keyword that says what an instance is: what a schema writes beside the reference. */
const KEYWORDS: ReadonlyArray<readonly [string, (openapi: Version) => Doc]> = [
  ['a `type`', () => string],
  ['a nullable `type`', (v) => (v === '3.0.3' ? { type: 'string', nullable: true } : { type: ['string', 'null'] })],
  ['a type list', () => ({ type: ['string', 'integer'] })],
  ['a list of one type', () => ({ type: ['string'] })],
  ['`items`', () => ({ items: string })],
  ['an array', () => ({ type: 'array', items: string })],
  ['an `enum`', () => ({ type: 'string', enum: ['soon', 'later'] })],
  ['a `const`', () => ({ const: 'soon' })],
  ['a `oneOf`', () => ({ oneOf: [string, { type: 'integer' }] })],
  ['an `anyOf`', () => ({ anyOf: [string, { type: 'integer' }] })],
  ['`properties`', () => ({ properties: { at: string } })],
  ['an object', () => ({ type: 'object', properties: { at: string }, required: ['at'] })],
  ['a map', () => ({ type: 'object', additionalProperties: string })],
  ['a bare `object`', () => ({ type: 'object' })],
  ['`additionalProperties` with no `type`', () => ({ additionalProperties: string })],
];
const keywordOf = (label: string) => KEYWORDS.find(([l]) => l === label)![1];

/** A component that says nothing of what an instance is: what the `$ref` names, and the value in its place. */
const COMPONENTS: ReadonlyArray<readonly [string, Doc, Schema]> = [
  ['a `format` and a `description` (the issue)', { Ann: when }, when],
  [
    'annotations alone',
    { Ann: { description: 'When.', deprecated: true, example: 'x' } },
    { description: 'When.', deprecated: true, example: 'x' },
  ],
  ['limits', { Ann: { maxLength: 40, minLength: 2 } }, { maxLength: 40, minLength: 2 }],
  ['a `format`', { Ann: { format: 'date-time' } }, { format: 'date-time' }],
  ['`{}`', { Ann: {} }, {}],
  ['`true`', { Ann: true }, true],
  ['a chain of `$ref`s', { Ann: ref('Mid'), Mid: ref('End'), End: when }, when],
  [
    'one that also writes `nullable: true`',
    { Ann: { description: 'Maybe.', nullable: true } },
    { description: 'Maybe.', nullable: true },
  ],
  ['a wrapper', { Ann: { allOf: [{ description: 'Wrapped.' }] } }, { allOf: [{ description: 'Wrapped.' }] }],
];

/** One schema in five spellings: the keyword `k` and the component `Ann` (`value` written in its place). */
const spellings = (k: Doc, value: Schema) => ({
  member: { allOf: [k, value] },
  besideInline: { ...k, allOf: [value] },
  allOf: { allOf: [k, ref('Ann')] },
  beside: { ...k, allOf: [ref('Ann')] },
  sibling: { ...ref('Ann'), ...k },
});

/** Where a schema is written: each builds the schemas, paths and other sections that hold `x`. */
type Placed = { schemas?: Doc; paths?: Doc; components?: Doc; webhooks?: Doc };
const noContent = { '204': { description: 'No Content' } };
const SITES: ReadonlyArray<readonly [site: string, at: (x: Schema) => Placed, versions?: ReadonlyArray<Version>]> = [
  ['a field', (x) => ({ schemas: { Note: { type: 'object', properties: { p: x } } } })],
  ['a component', (x) => ({ schemas: { Thing: x, Note: { type: 'object', properties: { p: ref('Thing') } } } })],
  ['array items', (x) => ({ schemas: { Note: { type: 'object', properties: { p: { type: 'array', items: x } } } } })],
  [
    'map values',
    (x) => ({ schemas: { Note: { type: 'object', properties: { p: { type: 'object', additionalProperties: x } } } } }),
  ],
  [
    'a union variant',
    (x) => ({ schemas: { Note: { type: 'object', properties: { p: { oneOf: [x, { type: 'boolean' }] } } } } }),
  ],
  [
    'a request body',
    (x) => ({
      paths: {
        '/things': {
          post: { operationId: 'createThing', requestBody: { required: true, ...json(x) }, responses: noContent },
        },
      },
    }),
  ],
  [
    'a response body',
    (x) => ({
      paths: {
        '/things': { get: { operationId: 'getThing', responses: { '200': { description: 'OK', ...json(x) } } } },
      },
    }),
  ],
  [
    'the primary response, beside a `201`',
    (x) => ({
      paths: {
        '/things': {
          post: {
            operationId: 'makeThing',
            responses: {
              '200': { description: 'OK', ...json(x) },
              '201': { description: 'Created', ...json(ref('Pet')) },
            },
          },
        },
      },
    }),
  ],
  [
    'the `data` of a list envelope',
    (x) => ({
      paths: {
        '/things': {
          get: {
            operationId: 'listThings',
            responses: {
              '200': {
                description: 'OK',
                ...json({
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: x },
                    list_metadata: { type: 'object', properties: { after: string } },
                  },
                }),
              },
            },
          },
        },
      },
    }),
  ],
  [
    'a query parameter',
    (x) => ({
      paths: {
        '/things': {
          get: {
            operationId: 'listThings',
            parameters: [{ name: 'filter', in: 'query', schema: x }],
            responses: noContent,
          },
        },
      },
    }),
  ],
  [
    'a response header',
    (x) => ({
      paths: {
        '/things': {
          get: {
            operationId: 'getThing',
            responses: { '200': { description: 'OK', headers: { 'X-Thing': { schema: x } }, ...json(ref('Pet')) } },
          },
        },
      },
    }),
  ],
  [
    'a `components/parameters` entry',
    (x) => ({
      components: { parameters: { Filter: { name: 'filter', in: 'query', schema: x } } },
      paths: {
        '/things': {
          get: {
            operationId: 'listThings',
            parameters: [{ $ref: '#/components/parameters/Filter' }],
            responses: noContent,
          },
        },
      },
    }),
  ],
  [
    'a `components/responses` entry',
    (x) => ({
      components: { responses: { Thing: { description: 'OK', ...json(x) } } },
      paths: {
        '/things': { get: { operationId: 'getThing', responses: { '200': { $ref: '#/components/responses/Thing' } } } },
      },
    }),
  ],
  [
    'a webhook payload',
    (x) => ({
      webhooks: {
        'thing.made': {
          post: {
            operationId: 'thingMade',
            requestBody: { required: true, ...json(x) },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }),
    ['3.1.0'],
  ],
  [
    'a callback body',
    (x) => ({
      paths: {
        '/things': {
          post: {
            operationId: 'createThing',
            responses: noContent,
            callbacks: {
              onDone: {
                '{$request.body#/url}': {
                  post: {
                    operationId: 'thingDone',
                    requestBody: { required: true, ...json(x) },
                    responses: { '200': { description: 'OK' } },
                  },
                },
              },
            },
          },
        },
      },
    }),
  ],
  [
    'a schema a JSON Pointer lands on',
    (x) => ({
      schemas: {
        Holder: { type: 'object', properties: { held: x } },
        Note: { type: 'object', properties: { p: { $ref: '#/components/schemas/Holder/properties/held' } } },
      },
    }),
  ],
];
/** The sites whose schema is a request body: an operation's, a webhook's, a callback's. */
const BODY_SITES: ReadonlySet<string> = new Set(['a request body', 'a webhook payload', 'a callback body']);
const placed = (openapi: Version, at: (x: Schema) => Placed, x: Schema, components: Doc = {}): Doc => {
  const { schemas = {}, paths = {}, ...more } = at(x);
  return document(openapi, { ...schemas, ...components }, paths, more);
};

describe('#790 a keyword that says what an instance is beside a `$ref` to, or an `allOf` of, a component that only annotates', () => {
  describe("the issue's documents", () => {
    /** `Note: { remindAt: X, reminders: { type: 'object', additionalProperties: X } }`. */
    const build = (openapi: Version, X: unknown) =>
      document(openapi, {
        Note: { type: 'object', properties: { remindAt: X, reminders: { type: 'object', additionalProperties: X } } },
      });
    const files: Record<string, Doc> = {
      'inline.json': build('3.1.0', { type: 'string', ...when }),
      'all-of.json': build('3.1.0', { allOf: [string, When] }),
      'sibling.json': build('3.1.0', { ...When, type: 'string' }),
      'beside.json': build('3.1.0', { type: 'string', allOf: [When] }),
      'nullable-inline.json': build('3.0.3', { type: 'string', nullable: true, ...when }),
      'nullable-beside.json': build('3.0.3', { type: 'string', nullable: true, allOf: [When] }),
    };
    /** The line the issue's script prints for one file. */
    const scriptLine = async (doc: Doc): Promise<string> => {
      const { fields } = modelOf(await parse(doc), 'Note')!;
      return fields
        .map(({ description, name, type }) => `${name}: ${show(type)}${description ? ` "${description}"` : ''}`)
        .join(', ');
    };

    it("types `sibling.json` and `beside.json` as `all-of.json` (the issue's script)", async () => {
      const lines: string[] = [];
      for (const [file, doc] of Object.entries(files)) lines.push(`${file} ${await scriptLine(doc)}`);
      // It was `sibling.json remindAt: unknown "When to remind.", reminders: map<unknown>`, `beside.json
      // remindAt: unknown, reminders: map<unknown>` and `nullable-beside.json remindAt: unknown | null,
      // reminders: map<unknown | null>`.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "inline.json remindAt: string(date-time) "When to remind.", reminders: map<string(date-time)>
        all-of.json remindAt: string(date-time) "When to remind.", reminders: map<string(date-time)>
        sibling.json remindAt: string(date-time) "When to remind.", reminders: map<string(date-time)>
        beside.json remindAt: string(date-time) "When to remind.", reminders: map<string(date-time)>
        nullable-inline.json remindAt: string(date-time) | null "When to remind.", reminders: map<string(date-time) | null>
        nullable-beside.json remindAt: string(date-time) | null "When to remind.", reminders: map<string(date-time) | null>"
      `);
      expect(warnings()).toEqual([]);
    });

    it(
      'reports nothing between any two of the spellings, in both directions (`oagen diff` exits 0)',
      async () => {
        // Each exited 2, a breaking `field-type-changed` on `remindAt` and on `reminders`, but for `inline.json`
        // and `all-of.json`.
        const four = ['inline.json', 'all-of.json', 'sibling.json', 'beside.json'];
        for (const first of four) {
          for (const second of four) {
            if (first === second) continue;
            expect(await diffExit(files[first], files[second]), `${first} → ${second}`).toBe(0);
          }
        }
        expect(await diffExit(files['nullable-inline.json'], files['nullable-beside.json'])).toBe(0);
        expect(await diffExit(files['nullable-beside.json'], files['nullable-inline.json'])).toBe(0);
        // And the four are one IR, apart from nothing: every model, enum, operation and warning.
        for (const file of four.slice(1)) await expectOneIr(files['inline.json'], files[file], file);
        await expectOneIr(files['nullable-inline.json'], files['nullable-beside.json']);
      },
      SLOW,
    );

    it('keeps `sibling.json` the reference in an OAS 3.0 document, and types `beside.json` there too', async () => {
      const lines: string[] = [];
      for (const [file, X] of [
        ['oas30/inline.json', { type: 'string', ...when }],
        ['oas30/all-of.json', { allOf: [string, When] }],
        ['oas30/sibling.json', { ...When, type: 'string' }],
        ['oas30/beside.json', { type: 'string', allOf: [When] }],
      ] as const) {
        lines.push(`${file} ${await scriptLine(build('3.0.3', X))}`);
      }
      // In OAS 3.0 the keywords beside a Reference Object are ignored: `sibling.json` is as it was. A keyword
      // beside an `allOf` applies with its members in both versions: `oas30/beside.json` was `remindAt: unknown,
      // reminders: map<unknown>`.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "oas30/inline.json remindAt: string(date-time) "When to remind.", reminders: map<string(date-time)>
        oas30/all-of.json remindAt: string(date-time) "When to remind.", reminders: map<string(date-time)>
        oas30/sibling.json remindAt: unknown "When to remind.", reminders: map<unknown>
        oas30/beside.json remindAt: string(date-time) "When to remind.", reminders: map<string(date-time)>"
      `);
    });
  });

  describe.each(VERSIONS)('one schema in every spelling, OpenAPI %s', (openapi) => {
    /** `sibling` is one more spelling of the schema where the document reads what stands beside a `$ref`. */
    const readsBesideRef = openapi === '3.1.0';

    it(
      'reads every keyword that says what an instance is alike, as a member, beside the `allOf` and beside the `$ref`',
      async () => {
        const lines: string[] = [];
        for (const [label, write] of KEYWORDS) {
          const s = spellings(write(openapi), when);
          const components = { Ann: when };
          // Each `$ref` spelling is the IR of the same document with the component's keywords in the `$ref`'s
          // place, and `sibling` is the IR of `beside`.
          await expectOneIr(noteDoc(openapi, s.allOf, components), noteDoc(openapi, s.member, components), label);
          const beside = await expectOneIr(
            noteDoc(openapi, s.beside, components),
            noteDoc(openapi, s.besideInline, components),
            label,
          );
          if (readsBesideRef) {
            await expectOneIr(noteDoc(openapi, s.sibling, components), noteDoc(openapi, s.beside, components), label);
          } else {
            // The reference, typed as the component is, as before.
            expect(await pLine(noteDoc(openapi, s.sibling, components)), label).toBe('unknown "When to remind."');
          }
          lines.push(`${label}: ${fieldLine(fieldOf(beside, 'Note', 'p'))}`);
        }
        // What the schema is beside the `allOf` on both versions, and beside the `$ref` on OAS 3.1. Each was
        // `unknown` (beside the `$ref`: `unknown "When to remind."`), but for the two with `properties` beside
        // the `allOf`, which were the model, the text not on the field.
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "a \`type\`: string(date-time) "When to remind."
          a nullable \`type\`: string(date-time) | null "When to remind."
          a type list: (string(date-time) | integer(date-time)) "When to remind."
          a list of one type: string(date-time) "When to remind."
          \`items\`: string[] "When to remind."
          an array: string[] "When to remind."
          an \`enum\`: enum NoteP "When to remind."
          a \`const\`: "soon" "When to remind."
          a \`oneOf\`: (string | integer) "When to remind."
          an \`anyOf\`: (string | integer) "When to remind."
          \`properties\`: model NoteP "When to remind."
          an object: model NoteP "When to remind."
          a map: map<string> "When to remind."
          a bare \`object\`: map<unknown> "When to remind."
          \`additionalProperties\` with no \`type\`: unknown "When to remind.""
        `);
      },
      SLOW,
    );

    it(
      'reads every component that says nothing of what an instance is alike',
      async () => {
        const lines: string[] = [];
        for (const [label, components, value] of COMPONENTS) {
          for (const keyword of ['a `type`', 'an array', 'an object']) {
            const s = spellings(keywordOf(keyword)(openapi), value);
            const name = `${label}, ${keyword}`;
            await expectOneIr(noteDoc(openapi, s.allOf, components), noteDoc(openapi, s.member, components), name);
            const beside = await expectOneIr(
              noteDoc(openapi, s.beside, components),
              noteDoc(openapi, s.besideInline, components),
              name,
            );
            if (readsBesideRef) {
              await expectOneIr(noteDoc(openapi, s.sibling, components), noteDoc(openapi, s.beside, components), name);
            }
            if (keyword === 'a `type`') lines.push(`${label}: ${fieldLine(fieldOf(beside, 'Note', 'p'))}`);
          }
        }
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "a \`format\` and a \`description\` (the issue): string(date-time) "When to remind."
          annotations alone: string "When."
          limits: string {"minLength":2,"maxLength":40}
          a \`format\`: string(date-time)
          \`{}\`: string
          \`true\`: string
          a chain of \`$ref\`s: string(date-time) "When to remind."
          one that also writes \`nullable: true\`: string "Maybe."
          a wrapper: string "Wrapped.""
        `);
      },
      SLOW,
    );

    it(
      'reads it so at every site a schema is written at',
      async () => {
        const s = spellings(string, when);
        const components = { Ann: when };
        /**
         * The IR less the keys a body's text is carried on: `requestBodyDescription`, and the `description` of
         * each entry of `requestBodyContents`, which is the same text for one media type.
         */
        const lessBodyText = (spec: ApiSpec | undefined): unknown =>
          JSON.parse(
            JSON.stringify(spec, (key, value: unknown) => {
              if (key === 'requestBodyDescription') return undefined;
              if (key === 'requestBodyContents' && Array.isArray(value)) {
                return value.map((entry: Record<string, unknown>) =>
                  Object.fromEntries(Object.entries(entry).filter(([name]) => name !== 'description')),
                );
              }
              return value;
            }),
          );
        for (const [site, at, versions] of SITES) {
          if (versions && !versions.includes(openapi)) continue;
          const [allOf, beside, sibling] = [s.allOf, s.beside, s.sibling].map((x) =>
            placed(openapi, at, x, components),
          );
          // Each `$ref` spelling is the IR of the document that writes the keywords in the `$ref`'s place.
          await expectOneIr(allOf, placed(openapi, at, s.member, components), `${site}: all-of`);
          await expectOneIr(beside, placed(openapi, at, s.besideInline, components), `${site}: beside`);
          if (readsBesideRef) await expectOneIr(sibling, beside, `${site}: sibling`);
          else {
            // The reference, as before: another IR than the `allOf` spelling's.
            const [a, b] = [await read(sibling), await read(beside)];
            expect(a.error, site).toBeUndefined();
            expect(a.spec, site).not.toEqual(b.spec);
          }
          // And for a `type` the spellings are one IR with the keywords written out, as the issue expects —
          // but for the text of a request body. A body written `{ type: 'string', allOf: [{ description }] }`
          // has no `requestBodyDescription`, with no `$ref` in it, where `{ allOf: [{ type: 'string' }, {
          // description }] }` has one; the `$ref` spellings part there as those two do (not this issue's).
          const inline = placed(openapi, at, { type: 'string', ...when }, components);
          if (BODY_SITES.has(site)) {
            const [a, b, c] = [await read(allOf), await read(beside), await read(inline)];
            expect(lessBodyText(b.spec), site).toEqual(lessBodyText(a.spec));
            expect(c.spec, site).toEqual(a.spec);
            expect(diffSpecs(a.spec!, b.spec!).changes, site).toEqual([]);
            expect(diffSpecs(b.spec!, a.spec!).changes, site).toEqual([]);
            continue;
          }
          await expectOneIr(beside, allOf, `${site}: beside and all-of`);
          await expectOneIr(inline, allOf, `${site}: inline`);
        }
      },
      SLOW,
    );

    it(
      'reads a keyword and its nested models alike beside the `$ref` and beside the `allOf`, names and warnings included',
      async () => {
        if (!readsBesideRef) return;
        const rows: ReadonlyArray<readonly [string, Doc]> = [
          [
            'a union of titled objects, one titled as a component is named',
            {
              oneOf: [
                { title: 'Circle', type: 'object', properties: { r: { type: 'number' } } },
                { title: 'Pet', type: 'object', properties: { side: { type: 'number' } } },
              ],
            },
          ],
          [
            'nested objects and an enum',
            {
              type: 'object',
              properties: { inner: { type: 'object', properties: { deep: { type: 'string', enum: ['a', 'b'] } } } },
            },
          ],
          ['an array of inline objects', { type: 'array', items: { type: 'object', properties: { at: string } } }],
          ['a shape the parser does not read', { additionalProperties: string }],
          ['a `$ref` beside a `$ref`, in `items`', { type: 'array', items: { ...ref('Ann'), type: 'integer' } }],
        ];
        const lines: string[] = [];
        for (const [label, k] of rows) {
          for (const [site, at] of SITES.slice(0, 2)) {
            const s = spellings(k, when);
            const spec = await expectOneIr(
              placed(openapi, at, s.sibling, { Ann: when }),
              placed(openapi, at, s.beside, { Ann: when }),
              `${label}, ${site}`,
            );
            if (site === 'a field') lines.push(`${label}: ${namesOf(spec)}${warnings().length ? ' ⚠' : ''}`);
          }
        }
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "a union of titled objects, one titled as a component is named: Owner { name }; Pet { id }; Note { p }; CircleNoteP { r }; PetNoteP { side }
          nested objects and an enum: Owner { name }; Pet { id }; Note { p }; NoteP { inner }; NotePInner { deep }; enum NotePInnerDeep
          an array of inline objects: Owner { name }; Pet { id }; Note { p }; NoteP { at }
          a shape the parser does not read: Owner { name }; Pet { id }; Note { p } ⚠
          a \`$ref\` beside a \`$ref\`, in \`items\`: Owner { name }; Pet { id }; Note { p }"
        `);
      },
      SLOW,
    );
  });

  describe('beside the `allOf` (part A), OAS 3.0 and 3.1 alike', () => {
    it.each(VERSIONS)(
      'keeps the `null` the `type` beside the `allOf` names, and no other (#785), OpenAPI %s',
      async (openapi) => {
        const nullable = openapi === '3.0.3' ? { type: 'string', nullable: true } : { type: ['string', 'null'] };
        const schemas = {
          NullableWhen: { ...when, nullable: true },
          NullWhen: { type: 'null', description: 'Nothing.' },
          MaybeWhen: { type: ['string', 'null'], format: 'date-time' },
        };
        const rows: ReadonlyArray<readonly [string, Doc]> = [
          ['a nullable `type` beside the `allOf`', { ...nullable, allOf: [When] }],
          ['the same, the keywords in its place', { ...nullable, allOf: [when] }],
          [
            'a `type` beside an annotating component that writes `nullable: true`',
            { type: 'string', allOf: [ref('NullableWhen')] },
          ],
          ['the same as a member', { allOf: [string, ref('NullableWhen')] }],
          // A component that writes a `type` says what an instance is: the `$ref` to it is the reference, as before.
          ["a `type` beside a component that writes `type: 'null'`", { type: 'string', allOf: [ref('NullWhen')] }],
          ['a `type` beside a nullable typed component', { type: 'string', allOf: [ref('MaybeWhen')] }],
        ];
        const lines: string[] = [];
        for (const [label, p] of rows) lines.push(`${label}: ${await pLine(noteDoc(openapi, p, schemas))}`);
        // The first row was `unknown | null`, and the third `unknown`.
        expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a nullable \`type\` beside the \`allOf\`: string(date-time) | null "When to remind."
        the same, the keywords in its place: string(date-time) | null "When to remind."
        a \`type\` beside an annotating component that writes \`nullable: true\`: string(date-time) "When to remind."
        the same as a member: string(date-time) "When to remind."
        a \`type\` beside a component that writes \`type: 'null'\`: model NullWhen
        a \`type\` beside a nullable typed component: string(date-time)"
      `);
      },
    );

    it.each(ONE_VERSION)(
      'takes the text of the first member that only annotates, as the keywords in its place do, OpenAPI %s',
      async (openapi) => {
        // `{ type: 'string', allOf: [{ $ref: When }, { description: 'Own text.' }] }` was `unknown "Own text."`: the
        // reference to `When`, documented by the member beside it. Read in place, `When` is the first member that
        // only annotates, and the field takes the first such text (`allOfWrapperLayer`), as with the keywords
        // written there. The text the schema writes beside its `allOf` comes before both.
        const rows: ReadonlyArray<readonly [string, Doc]> = [
          ['the `$ref`, then a text', { type: 'string', allOf: [When, { description: 'Own text.' }] }],
          ['the keywords in its place, then a text', { type: 'string', allOf: [when, { description: 'Own text.' }] }],
          ['a text, then the `$ref`', { type: 'string', allOf: [{ description: 'Own text.' }, When] }],
          ['a text beside the `allOf`', { type: 'string', description: 'Own text.', allOf: [When] }],
        ];
        const lines: string[] = [];
        for (const [label, p] of rows) lines.push(`${label}: ${await pLine(noteDoc(openapi, p))}`);
        expect(lines.join('\n')).toMatchInlineSnapshot(`
        "the \`$ref\`, then a text: string(date-time) "When to remind."
        the keywords in its place, then a text: string(date-time) "When to remind."
        a text, then the \`$ref\`: string(date-time) "Own text."
        a text beside the \`allOf\`: string(date-time) "Own text.""
      `);
        await expectOneIr(noteDoc(openapi, rows[0]![1]), noteDoc(openapi, rows[1]![1]));
      },
    );

    it.each(ONE_VERSION)(
      'opens a lone wrapper that only annotates, beside a keyword that types the schema, OpenAPI %s',
      async (openapi) => {
        // An inline spelling changes here: `{ type: 'string', allOf: [{ allOf: [{ format }] }] }` was `unknown` with
        // an "Unknown schema shape" warning, the wrapper being the member the `allOf` was read as.
        const rows: ReadonlyArray<readonly [string, Doc]> = [
          ['the keywords under a lone wrapper', { type: 'string', allOf: [{ allOf: [{ format: 'date-time' }] }] }],
          ['the same, no wrapper', { type: 'string', allOf: [{ format: 'date-time' }] }],
          ['the `$ref` under a lone wrapper', { type: 'string', allOf: [{ allOf: [When] }] }],
          ['the `$ref` under a lone wrapper, nothing beside the `allOf`', { allOf: [{ allOf: [When] }] }],
        ];
        const lines: string[] = [];
        for (const [label, p] of rows) lines.push(`${label}: ${await pLine(noteDoc(openapi, p))}`);
        expect(lines.join('\n')).toMatchInlineSnapshot(`
        "the keywords under a lone wrapper: string(date-time)
        the same, no wrapper: string(date-time)
        the \`$ref\` under a lone wrapper: string(date-time) "When to remind."
        the \`$ref\` under a lone wrapper, nothing beside the \`allOf\`: unknown"
      `);
        expect(warnings()).toEqual([]);
        await expectOneIr(noteDoc(openapi, rows[0]![1]), noteDoc(openapi, rows[1]![1]));
      },
    );
  });

  describe('beside the `$ref` (part B): the document is read with the `allOf` written', () => {
    const schemas = FIXED as Record<string, SchemaObject>;
    /** The pass, on a document of OAS 3.1. */
    const rewritten = <T>(doc: T): T => refSiblingsAsAllOf(doc, 'override');
    const pOf = (doc: unknown): Doc =>
      (doc as { components: { schemas: { Note: { properties: { p: Doc } } } } }).components.schemas.Note.properties.p;

    it('writes the `$ref` as the last member of an `allOf` on the keywords beside it', () => {
      const out = rewritten(noteDoc('3.1.0', { ...When, type: 'string', description: 'Own text.' }));
      expect(pOf(out)).toEqual({ type: 'string', description: 'Own text.', allOf: [When] });
      // After the members of an `allOf` the schema writes beside the `$ref`, which JSON Schema applies with it:
      // no member the document wrote changes its place.
      expect(pOf(rewritten(noteDoc('3.1.0', { ...When, allOf: [string, ref('Limit')] })))).toEqual({
        allOf: [string, ref('Limit'), When],
      });
      // At every depth, one schema under another.
      expect(pOf(rewritten(noteDoc('3.1.0', { ...When, type: 'array', items: { ...When, type: 'integer' } })))).toEqual(
        {
          type: 'array',
          items: { type: 'integer', allOf: [When] },
          allOf: [When],
        },
      );
    });

    it('never writes to the document it is handed: the document a `transformSpec` hook returns stays as it was', async () => {
      // `parseSpec` reads a path, so the one object of a caller that reaches the parser is a hook's.
      const callerDoc = noteDoc(
        '3.1.0',
        { ...When, type: 'string' },
        { Thing: { ...When, type: 'array', items: string } },
      );
      const before = structuredClone(callerDoc);
      const held = pOf(callerDoc);
      const file = await writeDoc(noteDoc('3.1.0', string));
      const transformSpec = () => callerDoc as OpenApiDocument;
      const first = await parseSpec(file, { transformSpec });
      const second = await parseSpec(file, { transformSpec });
      expect(callerDoc).toEqual(before);
      expect(pOf(callerDoc)).toBe(held);
      expect(held).toEqual({ ...When, type: 'string' });
      // It is read as the same document read from a file is, both times.
      expect(fieldLine(fieldOf(first, 'Note', 'p'))).toBe('string(date-time) "When to remind."');
      expect(second).toEqual(first);
      expect(await parse(callerDoc)).toEqual(first);
      // A document no part of which can be written to.
      const freeze = (value: unknown): unknown => {
        if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
          Object.freeze(value);
          Object.values(value).forEach(freeze);
        }
        return value;
      };
      const frozen = freeze(structuredClone(callerDoc)) as Doc;
      const out = rewritten(frozen);
      expect(out).not.toBe(frozen);
      expect(pOf(out)).toEqual({ type: 'string', allOf: [When] });
    });

    it('returns the document itself where it rewrites nothing, and its own answer on a second run', () => {
      for (const p of [
        { type: 'string', allOf: [When] },
        When,
        { ...When, description: 'Own text.' },
        { ...ref('Text'), type: 'integer' },
      ]) {
        const doc = noteDoc('3.1.0', p);
        expect(rewritten(doc), JSON.stringify(p)).toBe(doc);
      }
      const once = rewritten(noteDoc('3.1.0', { ...When, type: 'string' }));
      expect(rewritten(once)).toBe(once);
      // No document of OAS 3.0 is rewritten: nothing beside a `$ref` is read there.
      const oas30 = noteDoc('3.0.3', { ...When, type: 'string' });
      expect(refSiblingsAsAllOf(oas30, 'ignore')).toBe(oas30);
      // What is no document.
      for (const value of [undefined, null, 5, 'text', []]) expect(rewritten(value)).toBe(value);
    });

    it('leaves an OAS 3.0 document as it was read: nothing beside a `$ref` applies there', async () => {
      const rows: ReadonlyArray<readonly [string, Doc]> = [
        ['a `type` beside the `$ref`', { ...When, type: 'string' }],
        ['a nullable `type`', { ...When, type: 'string', nullable: true }],
        ['an array', { ...When, type: 'array', items: string }],
        ['an object', { ...When, type: 'object', properties: { at: string } }],
        ['a `type` beside a `$ref` to `true`', { ...ref('Any'), type: 'integer' }],
        ['an `allOf` beside the `$ref`', { ...When, allOf: [string] }],
      ];
      const lines: string[] = [];
      for (const [label, p] of rows) {
        lines.push(`${label}: ${await pLine(noteDoc('3.0.3', p))} | ${await pLine(noteDoc('3.1.0', p))}`);
      }
      // OAS 3.0.3 | OAS 3.1.0. The first column is the reference, typed as the component is, as before.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a \`type\` beside the \`$ref\`: unknown "When to remind." | string(date-time) "When to remind."
        a nullable \`type\`: unknown "When to remind." | string(date-time) | null "When to remind."
        an array: unknown "When to remind." | string[] "When to remind."
        an object: unknown "When to remind." | model NoteP "When to remind."
        a \`type\` beside a \`$ref\` to \`true\`: unknown | integer
        an \`allOf\` beside the \`$ref\`: unknown "When to remind." | string(date-time) "When to remind.""
      `);
    });

    it('reads it so whichever way the components are ordered, and through a chain of such `$ref`s', async () => {
      const cases: ReadonlyArray<readonly [string, Doc]> = [
        // `B` is typed by the `type` beside its own `$ref`, so the `$ref` to it keeps precedence over `A`'s `type`.
        [
          'A { $ref: B, type: string }, B { $ref: When, type: integer }',
          { A: { ...ref('B'), type: 'string' }, B: { ...When, type: 'integer' } },
        ],
        [
          'A { $ref: B, type: string }, B { $ref: C }, C { $ref: When, description }',
          { A: { ...ref('B'), type: 'string' }, B: ref('C'), C: { ...When, description: 'C.' } },
        ],
        [
          'A { $ref: B, description }, B { $ref: When, type: string }',
          { A: { ...ref('B'), description: 'A.' }, B: { ...When, type: 'string' } },
        ],
        ['A { $ref: When, allOf: [{ $ref: A }] }', { A: { ...When, allOf: [ref('A')] } }],
      ];
      const lines: string[] = [];
      for (const [label, components] of cases) {
        const forward = { ...components, Note: { type: 'object', properties: { p: ref('A') } } };
        const backward = Object.fromEntries(Object.entries({ ...FIXED, ...forward }).reverse());
        const [a, b] = [
          await parse(document('3.1.0', forward)),
          await parse({ ...document('3.1.0', {}), components: { schemas: backward } }),
        ];
        const byName = (spec: ApiSpec) => [...spec.models].sort((x, y) => (x.name < y.name ? -1 : 1));
        expect(byName(b), label).toEqual(byName(a));
        lines.push(`${label}: ${fieldLine(fieldOf(a, 'Note', 'p'))}`);
      }
      // Each was `unknown`, with the text.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "A { $ref: B, type: string }, B { $ref: When, type: integer }: integer(date-time) "When to remind."
        A { $ref: B, type: string }, B { $ref: C }, C { $ref: When, description }: string(date-time) "C."
        A { $ref: B, description }, B { $ref: When, type: string }: string(date-time) "A."
        A { $ref: When, allOf: [{ $ref: A }] }: model A"
      `);
    });

    it('reads only where a schema stands: an example, a default, a `const`, an `enum` member and an extension are data', () => {
      const data = { ...When, type: 'string' };
      const doc = document('3.1.0', {
        Note: {
          type: 'object',
          properties: {
            p: { ...When, type: 'string', default: data, example: data, examples: [data], 'x-thing': data },
            withConst: { const: data },
            withEnum: { enum: [data] },
            // A property NAMED `$ref`, beside one named `type`: the `properties` map is no schema.
            named: { type: 'object', properties: { $ref: string, type: string } },
            mapped: {
              oneOf: [ref('Owner')],
              discriminator: { propertyName: 'kind', mapping: { $ref: '#/components/schemas/When', type: 'string' } },
            },
          },
          example: { p: data },
          'x-ext': { nested: data },
        },
      }) as {
        paths: Record<
          string,
          { get: { parameters: Doc[]; responses: Record<string, { content: Record<string, Doc> }> } }
        >;
      };
      const media = doc.paths['/notes/{noteId}']!.get.responses['200']!.content['application/json']!;
      media['example'] = data;
      media['examples'] = { one: { value: data } };
      doc.paths['/notes/{noteId}']!.get.parameters[0]!['example'] = data;
      const out = rewritten(doc);
      // One schema is rewritten, and nothing else differs from the document as written.
      const expected = structuredClone(doc) as unknown as {
        components: { schemas: { Note: { properties: { p: Doc } } } };
      };
      const { $ref, ...beside } = expected.components.schemas.Note.properties.p;
      expected.components.schemas.Note.properties.p = { ...beside, allOf: [{ $ref }] };
      expect(out).toEqual(expected);
      expect(pOf(out)['default']).toEqual(data);
    });

    it('reads each object once: what two sites share stays shared, and a schema that holds itself ends the walk', () => {
      const shared = { ...When, type: 'string' };
      const loop: { type: string; properties: Doc } = { type: 'object', properties: {} };
      loop.properties['self'] = loop;
      loop.properties['when'] = shared;
      const doc = document('3.1.0', { Note: { type: 'object', properties: { a: shared, b: shared, loop } } });
      const out = rewritten(doc) as unknown as {
        components: { schemas: { Note: { properties: Record<string, Doc> } } };
      };
      const { a, b, loop: copied } = out.components.schemas.Note.properties;
      expect(a).toEqual({ type: 'string', allOf: [When] });
      expect(b).toBe(a);
      const held = copied!['properties'] as Doc;
      expect(held['self']).toBe(copied);
      expect(held['when']).toBe(a);
      expect(shared).toEqual({ ...When, type: 'string' });
    });

    describe('one object that the document holds as a schema and as data (Greptile on #803)', () => {
      // A YAML alias, or a `transformSpec` hook, puts one object in two places. A JSON file cannot.
      const asWritten = { ...When, type: 'string' };
      const asAllOf = { type: 'string', allOf: [When] };
      /** `doc` as a JSON file holds it: each place has its own value. */
      const unshared = <T>(doc: T): T => JSON.parse(JSON.stringify(doc)) as T;
      type Operation = { parameters: Doc[]; responses: Record<string, { content: Record<string, Doc> }> } & Doc;
      type Shaped = {
        paths: Record<string, { get: Operation }>;
        components: {
          schemas: Record<string, Doc & { properties: Record<string, Doc> }>;
          parameters?: Record<string, Doc>;
        };
      };
      const shaped = (doc: unknown): Shaped => doc as Shaped;
      const getOf = (doc: unknown): Operation => shaped(doc).paths['/notes/{noteId}']!.get;
      const mediaOf = (doc: unknown): Doc => getOf(doc).responses['200']!.content['application/json']!;
      const propertiesOf = (doc: unknown): Record<string, Doc> => shaped(doc).components.schemas['Note']!.properties;
      /** The data places of a schema, each of which holds `s`. */
      const dataPlaces = (s: Doc): Doc => ({
        withDefault: { type: 'object', default: s },
        withExample: { type: 'object', example: s },
        withExamples: { type: 'object', examples: [s] },
        withConst: { const: s },
        withEnum: { enum: [s] },
        withExtension: { type: 'object', 'x-thing': s },
        within: { type: 'object', default: { nested: [s] } },
      });
      const ORDERS: ReadonlyArray<readonly [string, (s: Doc, data: Doc) => Doc]> = [
        ['the schema first', (s, data) => ({ a: s, ...data })],
        ['the data first', (s, data) => ({ ...data, a: s })],
      ];
      const typed = (openapi: Version): string =>
        openapi === '3.1.0' ? 'string(date-time) "When to remind."' : 'unknown "When to remind."';

      it.each(VERSIONS)(
        'keeps the `default`, the `example` and the `examples` of a field as written, where a hook writes the same object as a property schema (OAS %s)',
        async (openapi) => {
          const file = await writeDoc(noteDoc(openapi, string));
          for (const [label, properties] of ORDERS) {
            const s = { ...When, type: 'string' };
            const b = { type: 'object', default: s, example: s, examples: [s] };
            const callerDoc = document(openapi, { Note: { type: 'object', properties: properties(s, { b }) } });
            const before = unshared(callerDoc);
            const spec = await parseSpec(file, { transformSpec: () => callerDoc as OpenApiDocument });
            const field = fieldOf(spec, 'Note', 'b');
            // Before, in an OAS 3.1 document: `{ type: 'string', allOf: [{ $ref: When }] }`, the text of the rewrite.
            expect(field?.default, label).toEqual(asWritten);
            expect(field?.example, label).toEqual(asWritten);
            expect(field?.examples, label).toEqual([asWritten]);
            // The parser reads the schema as before.
            expect(fieldLine(fieldOf(spec, 'Note', 'a')), label).toBe(typed(openapi));
            // The document of the hook stays as it was, and so does the object.
            expect(callerDoc, label).toEqual(before);
            expect(propertiesOf(callerDoc)['a'], label).toBe(s);
            expect(s, label).toEqual(asWritten);
          }
        },
      );

      it.each(VERSIONS)(
        'keeps the `example` and the `examples` of a parameter as written, where a hook writes the same object as a schema (OAS %s)',
        async (openapi) => {
          const file = await writeDoc(noteDoc(openapi, string));
          const places: ReadonlyArray<readonly [string, (doc: Doc, s: Doc) => void]> = [
            ['a property schema', (doc, s) => void (propertiesOf(doc)['a'] = s)],
            ['the schema of the parameter', (doc, s) => void (getOf(doc).parameters[0]!['schema'] = s)],
            ['a component', (doc, s) => void (shaped(doc).components.schemas['Stamp'] = s as never)],
          ];
          for (const [label, place] of places) {
            const s = { ...When, type: 'string' };
            const callerDoc = noteDoc(openapi, string);
            place(callerDoc, s);
            Object.assign(getOf(callerDoc).parameters[0]!, { example: s, examples: { one: { value: s } } });
            const spec = await parseSpec(file, { transformSpec: () => callerDoc as OpenApiDocument });
            const parameter = spec.services[0]?.operations[0]?.pathParams[0];
            expect(parameter?.example, label).toEqual(asWritten);
            expect(parameter?.examples, label).toEqual([asWritten]);
            expect(s, label).toEqual(asWritten);
          }
        },
      );

      it.each(VERSIONS)(
        'keeps a `default` written as a YAML alias of a property schema as written, with no hook (OAS %s)',
        async (openapi) => {
          const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-790-'));
          dirs.push(dir);
          const file = path.join(dir, 'spec.yaml');
          await fs.writeFile(
            file,
            [
              `openapi: ${openapi}`,
              'info: { title: Repro, version: 1.0.0 }',
              'paths:',
              '  /notes/{noteId}:',
              '    get:',
              '      operationId: getNote',
              '      parameters:',
              '        - { name: noteId, in: path, required: true, schema: { type: string } }',
              '      responses:',
              "        '200':",
              '          description: OK',
              '          content:',
              "            application/json: { schema: { $ref: '#/components/schemas/Note' } }",
              'components:',
              '  schemas:',
              '    When: { format: date-time, description: When to remind. }',
              '    Note:',
              '      type: object',
              '      properties:',
              // No `example` here: the bundler follows a `$ref` in an `example` value before the parser reads it.
              "        a: &s { $ref: '#/components/schemas/When', type: string }",
              '        b: { type: object, default: *s }',
              '',
            ].join('\n'),
          );
          const spec = await parseSpec(file);
          expect(fieldOf(spec, 'Note', 'b')?.default).toEqual(asWritten);
          expect(fieldLine(fieldOf(spec, 'Note', 'a'))).toBe(typed(openapi));
        },
      );

      it.each(ORDERS)(
        'rewrites the schema and keeps each data value of a schema as written, %s',
        (_label, properties) => {
          const s = { ...When, type: 'string' };
          const doc = document('3.1.0', { Note: { type: 'object', properties: properties(s, dataPlaces(s)) } });
          const before = unshared(doc);
          const out = rewritten(doc);
          // The pass rewrites one schema. Nothing else differs from the document as written.
          const expected = unshared(doc);
          propertiesOf(expected)['a'] = asAllOf;
          expect(out).toEqual(expected);
          expect(Object.keys(propertiesOf(out))).toEqual(Object.keys(propertiesOf(doc)));
          expect(doc).toEqual(before);
          expect(s).toEqual(asWritten);
        },
      );

      it('keeps data outside a schema as written: the `example` and the `examples` of a parameter and of a media type, a component example and an extension', () => {
        const s = { ...When, type: 'string' };
        const doc = document(
          '3.1.0',
          { Note: { type: 'object', properties: { a: s } } },
          {},
          { components: { examples: { One: { value: s } } } },
        );
        Object.assign(getOf(doc).parameters[0]!, { example: s, examples: { one: { value: s } } });
        Object.assign(mediaOf(doc), { example: s, examples: { one: { value: s } } });
        getOf(doc)['x-thing'] = { nested: s };
        const expected = unshared(doc);
        propertiesOf(expected)['a'] = asAllOf;
        expect(rewritten(doc)).toEqual(expected);
        expect(s).toEqual(asWritten);
      });

      it('keeps data as written where the object is a component, the schema of a parameter and the schema of a body', () => {
        const s = { ...When, type: 'string' };
        const doc = document('3.1.0', {
          Stamp: s,
          // Data holds data: the key `schema` in an `example` of a schema holds no schema.
          Note: { type: 'object', properties: { b: { type: 'object', default: s, example: { schema: s } } } },
        });
        Object.assign(getOf(doc).parameters[0]!, { schema: s, example: s, examples: { one: { value: s } } });
        getOf(doc).responses['201'] = { description: 'Created', ...json(s) } as never;
        Object.assign(mediaOf(doc), { example: s });
        Object.assign(getOf(doc).responses['201']!.content['application/json']!, { example: { nested: s } });
        const out = rewritten(doc);
        const expected = unshared(doc);
        shaped(expected).components.schemas['Stamp'] = asAllOf as never;
        getOf(expected).parameters[0]!['schema'] = asAllOf;
        getOf(expected).responses['201']!.content['application/json']!['schema'] = asAllOf;
        expect(out).toEqual(expected);
        // The three schema places share one copy, as they share one object in the document.
        const component = shaped(out).components.schemas['Stamp'];
        expect(getOf(out).parameters[0]!['schema']).toBe(component);
        expect(getOf(out).responses['201']!.content['application/json']!['schema']).toBe(component);
        expect(s).toEqual(asWritten);
      });

      it('keeps the two apart below a parameter component and a response header that have the name `schema`', () => {
        // The key `schema` holds a Parameter Object and a Header Object here, and each holds its schema under `schema`.
        const s = { ...When, type: 'string' };
        const holder = (): Doc => ({ type: 'object', properties: { a: s, b: { type: 'object', default: s } } });
        const doc = document(
          '3.1.0',
          {},
          {},
          { components: { parameters: { schema: { name: 'schema', in: 'query', schema: holder() } } } },
        );
        getOf(doc).parameters.push({ $ref: '#/components/parameters/schema' });
        Object.assign(getOf(doc).responses['200']!, { headers: { schema: { schema: holder() } } });
        const expected = unshared(doc);
        const headers = (from: unknown) => (getOf(from).responses['200'] as unknown as { headers: Doc }).headers;
        const held = (from: unknown): Doc[] => [
          shaped(from).components.parameters!['schema']!['schema'] as Doc,
          (headers(from)['schema'] as Doc)['schema'] as Doc,
        ];
        for (const schema of held(expected)) (schema['properties'] as Doc)['a'] = asAllOf;
        const out = rewritten(doc);
        expect(out).toEqual(expected);
        // The two schemas share the copy of `s` as a schema, and the copy of `s` as data.
        const [first, second] = held(out).map((schema) => schema['properties'] as Record<string, Doc>);
        expect(second!['a']).toBe(first!['a']);
        expect(second!['b']!['default']).toBe(first!['b']!['default']);
        expect(s).toEqual(asWritten);
      });

      it('rewrites a schema that two schema places share at the two places, and keeps one copy for the data places', () => {
        const s = { ...When, type: 'string' };
        const doc = document('3.1.0', {
          Note: {
            type: 'object',
            properties: {
              a: s,
              b: s,
              c: { type: 'object', default: s, example: s },
              // One schema holds the object as a schema and as data.
              d: { type: 'array', items: s, default: s },
            },
          },
        });
        const { a, b, c, d } = propertiesOf(rewritten(doc));
        expect(a).toEqual(asAllOf);
        expect(b).toBe(a);
        expect(d!['items']).toBe(a);
        expect(c!['default']).toEqual(asWritten);
        expect(c!['default']).not.toBe(a);
        // What the data places share stays shared.
        expect(c!['example']).toBe(c!['default']);
        expect(d!['default']).toBe(c!['default']);
        expect(s).toEqual(asWritten);
      });

      it('stops on a schema that holds itself as data, and on data that leads back to the schema', () => {
        // `s` is its own `default`.
        const s: Doc = { ...When, type: 'string' };
        s['default'] = s;
        // `t` holds `data`, `data` holds `t`, and `data` holds itself.
        const t: Doc = { ...When, type: 'integer' };
        const data: Doc = { nested: t };
        data['self'] = data;
        t['x-back'] = data;
        // `loop` holds itself as a schema, and a field holds `loop` as data.
        const loop: { type: string; properties: Doc } = { type: 'object', properties: {} };
        loop.properties['self'] = loop;
        loop.properties['when'] = s;
        const doc = document('3.1.0', {
          Note: {
            type: 'object',
            properties: { a: s, b: t, c: { type: 'object', example: data, default: loop }, loop },
          },
        });
        const { a, b, c, loop: copied } = propertiesOf(rewritten(doc));
        // `s` as a schema, and `s` as data: the data holds itself as before, with the `$ref`.
        expect(Object.keys(a!)).toEqual(['type', 'default', 'allOf']);
        expect(a!['allOf']).toEqual([When]);
        const kept = a!['default'] as Doc;
        expect(kept).not.toBe(a);
        expect(Object.keys(kept)).toEqual(['$ref', 'type', 'default']);
        expect(kept['default']).toBe(kept);
        // `t` as a schema, and the data that leads back to `t` as written.
        expect(Object.keys(b!)).toEqual(['type', 'x-back', 'allOf']);
        const back = b!['x-back'] as Doc;
        expect(back['self']).toBe(back);
        expect(Object.keys(back['nested'] as Doc)).toEqual(['$ref', 'type', 'x-back']);
        expect((back['nested'] as Doc)['x-back']).toBe(back);
        expect(c!['example']).toBe(back);
        // `loop` as a schema holds itself and the rewritten `s`. `loop` as data holds itself and `s` as written.
        const held = copied!['properties'] as Doc;
        expect(held['self']).toBe(copied);
        expect(held['when']).toBe(a);
        const written = c!['default'] as Doc;
        expect(written).not.toBe(copied);
        expect((written['properties'] as Doc)['self']).toBe(written);
        expect((written['properties'] as Doc)['when']).toBe(kept);
        // The document is as it was.
        expect(s['default']).toBe(s);
        expect(Object.keys(s)).toEqual(['$ref', 'type', 'default']);
        expect(Object.keys(t)).toEqual(['$ref', 'type', 'x-back']);
      });

      it('does not write to an object of a class of its own, which the copy holds as the document does', () => {
        class Held {
          $ref = When.$ref;
          type = 'string';
        }
        const held = new Held();
        const doc = document('3.1.0', {
          Note: { type: 'object', properties: { a: { ...When, type: 'string' }, held, b: { default: held } } },
        });
        const out = rewritten(doc);
        expect(propertiesOf(out)['a']).toEqual(asAllOf);
        expect(propertiesOf(out)['held']).toBe(held);
        expect(propertiesOf(out)['b']!['default']).toBe(held);
        expect(Object.keys(held)).toEqual(['$ref', 'type']);
      });

      describe('data outside the schemas that holds the schema of a site under a key `schema` (follow-up of #803)', () => {
        // Such data has the shape of a Media Type Object. Before, the copy read its key `schema` as a schema.
        /** A value that holds `s` under the key `schema`, and under one other key. */
        const keyed = (s: Doc): Doc => ({ schema: s, other: s });
        const keyedAsWritten = { schema: asWritten, other: asWritten };
        /** `POST /things` (`createThing`), which sends `s` as its body. */
        const createThing = (s: Doc): Doc => ({
          '/things': {
            post: { operationId: 'createThing', requestBody: { required: true, ...json(s) }, responses: noContent },
          },
        });
        /** The Media Type Object of the body of `createThing`. */
        const bodyOf = (doc: unknown): Doc =>
          (doc as { paths: Record<string, { post: { requestBody: { content: Record<string, Doc> } } }> }).paths[
            '/things'
          ]!.post.requestBody.content['application/json']!;
        const operationOf = (spec: ApiSpec, operationId: string) =>
          spec.services.flatMap((service) => service.operations).find((o) => o.operationId === operationId);

        it.each(VERSIONS)(
          'keeps the `example` and the `examples` of a parameter as written, where a hook writes the schema of a body below them (OAS %s)',
          async (openapi) => {
            const file = await writeDoc(noteDoc(openapi, string));
            const s = { ...When, type: 'string' };
            const callerDoc = document(openapi, {}, createThing(s));
            Object.assign(getOf(callerDoc).parameters[0]!, {
              example: keyed(s),
              examples: { one: { value: keyed(s) } },
            });
            const before = unshared(callerDoc);
            const spec = await parseSpec(file, { transformSpec: () => callerDoc as OpenApiDocument });
            const parameter = operationOf(spec, 'getNote')?.pathParams[0];
            // Before, in an OAS 3.1 document: `schema` was `{ type: 'string', allOf: [{ $ref: When }] }`, the text of
            // the rewrite, and `other` was as written.
            expect(parameter?.example).toEqual(keyedAsWritten);
            expect(parameter?.examples).toEqual([keyedAsWritten]);
            // The parser reads the body as before.
            expect(show(operationOf(spec, 'createThing')?.requestBody)).toBe(
              openapi === '3.1.0' ? 'string(date-time)' : 'unknown',
            );
            expect(callerDoc).toEqual(before);
            expect(s).toEqual(asWritten);
          },
        );

        it.each(VERSIONS)(
          'keeps the `example` and the `examples` of a parameter as written, where a YAML alias writes the schema of a body below them, with no hook (OAS %s)',
          async (openapi) => {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-790-'));
            dirs.push(dir);
            const file = path.join(dir, 'spec.yaml');
            await fs.writeFile(
              file,
              [
                `openapi: ${openapi}`,
                'info: { title: Repro, version: 1.0.0 }',
                // The anchor comes before each alias of it.
                'components:',
                '  schemas:',
                '    When: { format: date-time, description: When to remind. }',
                "    Note: { type: object, properties: { a: &s { $ref: '#/components/schemas/When', type: string } } }",
                'paths:',
                '  /things:',
                '    post:',
                '      operationId: createThing',
                '      parameters:',
                '        - name: q',
                '          in: query',
                '          schema: { type: string }',
                '          example: { schema: *s, other: *s }',
                '          examples: { one: { value: { schema: *s, other: *s } } }',
                '      requestBody:',
                '        required: true',
                '        content:',
                '          application/json: { schema: *s }',
                '      responses:',
                "        '204': { description: No Content }",
                '',
              ].join('\n'),
            );
            const spec = await parseSpec(file);
            const operation = operationOf(spec, 'createThing');
            expect(operation?.queryParams[0]?.example).toEqual(keyedAsWritten);
            expect(operation?.queryParams[0]?.examples).toEqual([keyedAsWritten]);
            expect(show(operation?.requestBody)).toBe(openapi === '3.1.0' ? 'string(date-time)' : 'unknown');
            expect(fieldLine(fieldOf(spec, 'Note', 'a'))).toBe(typed(openapi));
          },
        );

        it('keeps each such value as written: the `example` and the `examples` of a parameter and of a media type, a component example and an extension', () => {
          const s = { ...When, type: 'string' };
          const doc = document('3.1.0', {}, createThing(s), { components: { examples: { One: { value: keyed(s) } } } });
          Object.assign(getOf(doc).parameters[0]!, { example: keyed(s), examples: { one: { value: keyed(s) } } });
          Object.assign(mediaOf(doc), { example: keyed(s), examples: { one: { value: keyed(s) } } });
          getOf(doc)['x-thing'] = keyed(s);
          doc['x-root'] = { nested: [keyed(s)] };
          const before = unshared(doc);
          const out = rewritten(doc);
          // The pass rewrites the schema of the body. Nothing else differs from the document as written.
          const expected = unshared(doc);
          bodyOf(expected)['schema'] = asAllOf;
          expect(out).toEqual(expected);
          // Before, the `schema` of each of these values was the `allOf` text, and each `other` was as written.
          const { example, examples } = getOf(out).parameters[0]! as {
            example: Doc;
            examples: { one: { value: Doc } };
          };
          const media = mediaOf(out) as { example: Doc; examples: { one: { value: Doc } } };
          const component = (out as { components: { examples: { One: { value: Doc } } } }).components.examples.One;
          const values: ReadonlyArray<readonly [string, unknown]> = [
            ['the `example` of a parameter', example],
            ['an `examples` value of a parameter', examples.one.value],
            ['the `example` of a media type', media.example],
            ['an `examples` value of a media type', media.examples.one.value],
            ['a `components.examples` value', component.value],
            ['an extension of an operation', getOf(out)['x-thing']],
            ['an extension of the document', (out['x-root'] as { nested: Doc[] }).nested[0]],
          ];
          for (const [label, value] of values) expect(value, label).toEqual(keyedAsWritten);
          expect(doc).toEqual(before);
          expect(s).toEqual(asWritten);
        });

        it('reads a document that shares the object as the same document with each place written out, at each site', () => {
          for (const [site, at] of SITES) {
            const s = { ...When, type: 'string' };
            const doc = placed('3.1.0', at, s);
            getOf(doc).parameters[0]!['example'] = keyed(s);
            getOf(doc)['x-thing'] = keyed(s);
            const before = unshared(doc);
            const out = rewritten(doc);
            // The pass rewrites the schema at the site, as in the document that shares no object.
            const expected = rewritten(unshared(doc));
            expect(expected, site).not.toEqual(before);
            expect(out, site).toEqual(expected);
            expect(getOf(out).parameters[0]!['example'], site).toEqual(keyedAsWritten);
            expect(getOf(out)['x-thing'], site).toEqual(keyedAsWritten);
            // Each place that the walk reads holds the `allOf`: a second run finds no `$ref` to rewrite.
            expect(rewritten(out), site).toBe(out);
            expect(doc, site).toEqual(before);
          }
        });

        it('rewrites a schema that two sites share at the two sites, and keeps one copy for the values that hold it as data', () => {
          const s = { ...When, type: 'string' };
          const doc = document('3.1.0', {}, createThing(s));
          Object.assign(getOf(doc).parameters[0]!, { schema: s, example: keyed(s) });
          getOf(doc)['x-thing'] = keyed(s);
          const out = rewritten(doc);
          const parameter = getOf(out).parameters[0]!;
          expect(parameter['schema']).toEqual(asAllOf);
          expect(bodyOf(out)['schema']).toBe(parameter['schema']);
          const example = parameter['example'] as Doc;
          expect(example).toEqual(keyedAsWritten);
          expect(example['schema']).not.toBe(parameter['schema']);
          // What the data places share stays shared.
          expect(example['other']).toBe(example['schema']);
          expect((getOf(out)['x-thing'] as Doc)['schema']).toBe(example['schema']);
          expect(s).toEqual(asWritten);
        });

        it('keeps the `schema` of an object that no reader reads as written: a parameter component that no operation names, and a `103` response', () => {
          const s = { ...When, type: 'string' };
          const doc = document('3.1.0', {}, createThing(s), {
            components: { parameters: { Unread: { name: 'unread', in: 'query', schema: s } } },
          });
          getOf(doc).responses['103'] = { description: 'Early Hints', ...json(s) } as never;
          // The pass rewrites a `$ref` only where a reader reads a schema. Before, each of the two held the `allOf`.
          const expected = unshared(doc);
          bodyOf(expected)['schema'] = asAllOf;
          expect(rewritten(doc)).toEqual(expected);
          // The document that shares no object gives the same result.
          expect(rewritten(unshared(doc))).toEqual(expected);
          expect(s).toEqual(asWritten);
        });

        it('keeps such a value as written where the object is the body of a response component that no operation returns', () => {
          // No site of the walk reads this body. The parser reads it to reserve its names, so the pass rewrites it.
          const s = { ...When, type: 'string' };
          const doc = document(
            '3.1.0',
            {},
            {},
            { components: { responses: { Unused: { description: 'Unused', ...json(s) } } } },
          );
          getOf(doc).parameters[0]!['example'] = keyed(s);
          const expected = unshared(doc);
          const unusedOf = (from: unknown): Doc =>
            (from as { components: { responses: { Unused: { content: Record<string, Doc> } } } }).components.responses
              .Unused.content['application/json']!;
          unusedOf(expected)['schema'] = asAllOf;
          expect(rewritten(doc)).toEqual(expected);
          expect(s).toEqual(asWritten);
        });

        it('keeps an extension that is the same object as the `components.schemas` map as written', () => {
          const doc = document('3.1.0', { Stamp: { ...When, type: 'string' } });
          const { schemas } = shaped(doc).components;
          doc['x-schemas'] = schemas;
          getOf(doc)['x-thing'] = { schemas };
          const before = unshared(doc);
          const out = rewritten(doc);
          // The pass rewrites the component. Before, the two extensions held the rewritten component too.
          const expected = unshared(doc);
          shaped(expected).components.schemas['Stamp'] = asAllOf as never;
          expect(out).toEqual(expected);
          expect((out['x-schemas'] as Doc)['Stamp']).toEqual(asWritten);
          // The two extensions share one copy, as they share one object in the document.
          expect((getOf(out)['x-thing'] as Doc)['schemas']).toBe(out['x-schemas']);
          expect(doc).toEqual(before);
          expect(shaped(doc).components.schemas).toBe(schemas);
        });

        it('stops on a value that holds itself and the schema of a site, where the schema holds that value', () => {
          // `value` holds `s` and itself, and `s` holds `value` as data.
          const s: Doc = { ...When, type: 'string' };
          const value: Doc = { schema: s };
          value['self'] = value;
          s['x-back'] = value;
          const doc = document('3.1.0', {}, createThing(s));
          getOf(doc).parameters[0]!['example'] = value;
          const out = rewritten(doc);
          // The schema of the body.
          const body = bodyOf(out)['schema'] as Doc;
          expect(Object.keys(body)).toEqual(['type', 'x-back', 'allOf']);
          expect(body['allOf']).toEqual([When]);
          // The value outside the schemas holds itself, and the object as written.
          const example = getOf(out).parameters[0]!['example'] as Doc;
          expect(example['self']).toBe(example);
          const held = example['schema'] as Doc;
          expect(held).not.toBe(body);
          expect(Object.keys(held)).toEqual(['$ref', 'type', 'x-back']);
          expect(held['x-back']).toBe(example);
          // The data of the schema holds itself too, and the object as written. The `x-back` of the schema and
          // the `example` of the parameter are one object in the document, and each place holds data. Thus they
          // are one copy (#872: before, the `example` stood outside the schemas and had a copy of its own).
          const back = body['x-back'] as Doc;
          expect(back).toBe(example);
          expect(back['self']).toBe(back);
          expect(Object.keys(back['schema'] as Doc)).toEqual(['$ref', 'type', 'x-back']);
          expect((back['schema'] as Doc)['x-back']).toBe(back);
          // The document is as it was.
          expect(value['self']).toBe(value);
          expect(value['schema']).toBe(s);
          expect(Object.keys(s)).toEqual(['$ref', 'type', 'x-back']);
        });
      });
    });

    it('leaves a `$ref` that leads to `false` the `false` it is, whatever stands beside it (#746)', async () => {
      const rows: ReadonlyArray<readonly [string, Doc | boolean]> = [
        ['{ $ref: Never, type: string }', { ...ref('Never'), type: 'string' }],
        ['{ $ref: NeverAlias, type: string }', { ...ref('NeverAlias'), type: 'string' }],
        ['false', false],
        // The `allOf` spelling is read as `allOf: [false]` is: a member that gives nothing (#728), so they part.
        ['{ type: string, allOf: [{ $ref: Never }] }', { type: 'string', allOf: [ref('Never')] }],
        ['{ type: string, allOf: [false] }', { type: 'string', allOf: [false] }],
      ];
      const lines: string[] = [];
      for (const openapi of VERSIONS) {
        for (const [label, p] of rows) lines.push(`${openapi} ${label}: ${await pLine(noteDoc(openapi, p))}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "3.1.0 { $ref: Never, type: string }: no field
        3.1.0 { $ref: NeverAlias, type: string }: no field
        3.1.0 false: no field
        3.1.0 { type: string, allOf: [{ $ref: Never }] }: string
        3.1.0 { type: string, allOf: [false] }: string
        3.0.3 { $ref: Never, type: string }: no field
        3.0.3 { $ref: NeverAlias, type: string }: no field
        3.0.3 false: no field
        3.0.3 { type: string, allOf: [{ $ref: Never }] }: string
        3.0.3 { type: string, allOf: [false] }: string"
      `);
      const doc = noteDoc('3.1.0', { ...ref('Never'), type: 'string' });
      expect(rewritten(doc)).toBe(doc);
    });

    it('keeps a `$ref` to a schema that says what an instance is the reference, whatever `type` stands beside it', async () => {
      const more = {
        MaybeOwner: { type: ['object', 'null'], properties: { name: string } },
        MaybeText: { type: ['string', 'null'] },
      };
      const rows: ReadonlyArray<readonly [string, Doc]> = [
        ['{ $ref: Text, type: integer }', { ...ref('Text'), type: 'integer' }],
        ['{ $ref: Owner, type: [object, null] }', { ...ref('Owner'), type: ['object', 'null'] }],
        ['{ $ref: Owner, type: string }', { ...ref('Owner'), type: 'string' }],
        ['{ $ref: MaybeOwner, type: object }', { ...ref('MaybeOwner'), type: 'object' }],
        ['{ $ref: MaybeText, type: string }', { ...ref('MaybeText'), type: 'string' }],
      ];
      const lines: string[] = [];
      for (const [label, p] of rows) {
        const doc = noteDoc('3.1.0', p, more);
        expect(rewritten(doc), label).toBe(doc);
        lines.push(`${label}: ${await pLine(doc)} | ${await pLine(noteDoc('3.0.3', p, more))}`);
      }
      // OAS 3.1.0 | OAS 3.0.3. JSON Schema applies the `type` beside the `$ref` too (`{ $ref: Text, type:
      // 'integer' }` admits no instance), and the parser reads the reference alone there, as before, but for
      // its `null`: on OAS 3.1 a `type` beside the `$ref` that names no `null` takes the `null` of the
      // reference away, as beside `allOf: [{ $ref }]` (#785 review; the last two rows were `| null` in both).
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "{ $ref: Text, type: integer }: string | string
        { $ref: Owner, type: [object, null] }: model Owner | model Owner
        { $ref: Owner, type: string }: model Owner | model Owner
        { $ref: MaybeOwner, type: object }: model MaybeOwner | model MaybeOwner | null
        { $ref: MaybeText, type: string }: string | string | null"
      `);
    });

    it('leaves the reference beside annotations, limits and a `format` alone, documented and limited by them (#569)', async () => {
      const rows: ReadonlyArray<readonly [string, Doc]> = [
        ['{ $ref: When }', When],
        ['{ $ref: When, description }', { ...When, description: 'Own text.' }],
        ['{ $ref: When, maxLength }', { ...When, maxLength: 5 }],
        ['{ $ref: When, format }', { ...When, format: 'date' }],
        ['{ $ref: When, deprecated }', { ...When, deprecated: true }],
        ['{ $ref: When, nullable }', { ...When, nullable: true }],
        // Two `$ref`s to components that only annotate: nothing says what an instance is.
        ['{ $ref: When, allOf: [{ $ref: Limit }] }', { ...When, allOf: [ref('Limit')] }],
      ];
      const lines: string[] = [];
      for (const [label, p] of rows) {
        const doc = noteDoc('3.1.0', p);
        expect(rewritten(doc), label).toBe(doc);
        lines.push(`${label}: ${await pLine(doc)}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "{ $ref: When }: unknown "When to remind."
        { $ref: When, description }: unknown "Own text."
        { $ref: When, maxLength }: unknown "When to remind." {"maxLength":5}
        { $ref: When, format }: unknown "When to remind."
        { $ref: When, deprecated }: unknown "When to remind."
        { $ref: When, nullable }: unknown "When to remind."
        { $ref: When, allOf: [{ $ref: Limit }] }: unknown "When to remind.""
      `);
    });

    it("reads a `type` beside a `$ref` to `true` or `{}` as that `type`, in a map's values too (#767)", async () => {
      const rows: ReadonlyArray<readonly [string, Doc]> = [
        ['{ $ref: Any, type: integer }', { ...ref('Any'), type: 'integer' }],
        ['{ $ref: Empty, type: integer }', { ...ref('Empty'), type: 'integer' }],
        [
          'a map of { $ref: Any, type: integer }',
          { type: 'object', additionalProperties: { ...ref('Any'), type: 'integer' } },
        ],
        [
          'a map of { type: integer, allOf: [{ $ref: Any }] }',
          { type: 'object', additionalProperties: { type: 'integer', allOf: [ref('Any')] } },
        ],
        ['a map of { type: integer }', { type: 'object', additionalProperties: { type: 'integer' } }],
      ];
      const lines: string[] = [];
      for (const [label, p] of rows)
        lines.push(`${label}: ${await pLine(noteDoc('3.1.0', p))} | ${await pLine(noteDoc('3.0.3', p))}`);
      // OAS 3.1.0 | OAS 3.0.3. The first three were `unknown`, `unknown` and `map<unknown>` on 3.1 too.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "{ $ref: Any, type: integer }: integer | unknown
        { $ref: Empty, type: integer }: integer | unknown
        a map of { $ref: Any, type: integer }: map<integer> | map<unknown>
        a map of { type: integer, allOf: [{ $ref: Any }] }: map<integer> | map<integer>
        a map of { type: integer }: map<integer> | map<integer>"
      `);
    });

    it('reads a JSON Pointer `$ref` that lands on `true` as a `$ref` to `Any: true` is read (#788)', async () => {
      // A pointer that lands on a property written `true` says nothing of what an instance is, as `Any: true`
      // says nothing (#788), so a `type` beside it, or beside an `allOf` of it, types the schema.
      const pointer = { $ref: '#/components/schemas/Holder/properties/any' };
      const more = { Holder: { type: 'object', properties: { any: true } } };
      const lines: string[] = [];
      for (const openapi of VERSIONS) {
        for (const [label, byPointer, byRef] of [
          ['a `type` beside the `$ref`', { ...pointer, type: 'string' }, { ...ref('Any'), type: 'string' }],
          [
            'a `type` beside an `allOf` of the `$ref`',
            { type: 'string', allOf: [pointer] },
            { type: 'string', allOf: [ref('Any')] },
          ],
          ['a `type` as a member beside the `$ref`', { allOf: [string, pointer] }, { allOf: [string, ref('Any')] }],
        ] as const) {
          const spec = await expectOneIr(noteDoc(openapi, byPointer, more), noteDoc(openapi, byRef, more), label);
          lines.push(`${openapi} ${label}: ${fieldLine(fieldOf(spec, 'Note', 'p'))}`);
        }
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "3.1.0 a \`type\` beside the \`$ref\`: string
        3.1.0 a \`type\` beside an \`allOf\` of the \`$ref\`: string
        3.1.0 a \`type\` as a member beside the \`$ref\`: string
        3.0.3 a \`type\` beside the \`$ref\`: unknown
        3.0.3 a \`type\` beside an \`allOf\` of the \`$ref\`: string
        3.0.3 a \`type\` as a member beside the \`$ref\`: string"
      `);
    });

    it('keeps the `null` the `type` beside the `$ref` names, and no other (#785)', async () => {
      const more = { NullableWhen: { ...when, nullable: true } };
      const rows: ReadonlyArray<readonly [string, Doc, Doc]> = [
        [
          'a type list that names `null`',
          { ...When, type: ['string', 'null'] },
          { type: ['string', 'null'], allOf: [When] },
        ],
        [
          'a `type` beside a component that writes `nullable: true`',
          { ...ref('NullableWhen'), type: 'string' },
          { type: 'string', allOf: [ref('NullableWhen')] },
        ],
      ];
      const lines: string[] = [];
      for (const [label, sibling, beside] of rows) {
        const spec = await expectOneIr(noteDoc('3.1.0', sibling, more), noteDoc('3.1.0', beside, more), label);
        lines.push(`${label}: ${fieldLine(fieldOf(spec, 'Note', 'p'))}`);
      }
      // They were `unknown "When to remind."`, with no `null`.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a type list that names \`null\`: string(date-time) | null "When to remind."
        a \`type\` beside a component that writes \`nullable: true\`: string(date-time) "When to remind.""
      `);
    });

    it('reads an `allOf` written beside the `$ref` with it, the `$ref` one more member after its own', async () => {
      const rows: ReadonlyArray<readonly [string, Doc, Doc]> = [
        ['{ $ref: When, allOf: [{ type: string }] }', { ...When, allOf: [string] }, { allOf: [string, When] }],
        ['{ $ref: When, allOf: [{ $ref: Text }] }', { ...When, allOf: [ref('Text')] }, { allOf: [ref('Text'), When] }],
        [
          '{ $ref: When, type: string, allOf: [{ $ref: Limit }] }',
          { ...When, type: 'string', allOf: [ref('Limit')] },
          { type: 'string', allOf: [ref('Limit'), When] },
        ],
      ];
      const lines: string[] = [];
      for (const [label, sibling, twin] of rows) {
        const spec = await expectOneIr(noteDoc('3.1.0', sibling), noteDoc('3.1.0', twin), label);
        lines.push(`${label}: ${fieldLine(fieldOf(spec, 'Note', 'p'))} | ${await pLine(noteDoc('3.0.3', sibling))}`);
      }
      // OAS 3.1.0 | OAS 3.0.3 (the reference, as before, on both versions until now).
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "{ $ref: When, allOf: [{ type: string }] }: string(date-time) "When to remind." | unknown "When to remind."
        { $ref: When, allOf: [{ $ref: Text }] }: string(date-time) "When to remind." | unknown "When to remind."
        { $ref: When, type: string, allOf: [{ $ref: Limit }] }: string(date-time) "When to remind." {"maxLength":40} | unknown "When to remind.""
      `);
    });

    it('types a JSON Pointer to such a schema as the schema is typed, and reports one to a keyword of it as before', async () => {
      const lines: string[] = [];
      for (const [name, p] of [
        ['sibling', { ...When, type: 'string' }],
        ['beside', { type: 'string', allOf: [When] }],
      ] as const) {
        for (const [what, pointer] of [
          ['the schema', '#/components/schemas/Note/properties/p'],
          ['its `type`', '#/components/schemas/Note/properties/p/type'],
        ] as const) {
          const { spec, warned } = await read(
            document('3.1.0', { Note: { type: 'object', properties: { p, q: { $ref: pointer } } } }),
          );
          lines.push(
            `${name}, a pointer to ${what}: ${fieldLine(fieldOf(spec!, 'Note', 'q'))}${warned.length ? ' ⚠' : ''}`,
          );
        }
      }
      // The first was `unknown`. A pointer to `…/p/allOf/0` of the sibling spelling names a path the source
      // does not have, and the bundler fails the document before the parser reads it, as before.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "sibling, a pointer to the schema: string(date-time)
        sibling, a pointer to its \`type\`: unknown ⚠
        beside, a pointer to the schema: string(date-time)
        beside, a pointer to its \`type\`: unknown ⚠"
      `);
      const missing = await read(
        document('3.1.0', {
          Note: {
            type: 'object',
            properties: {
              p: { ...When, type: 'string' },
              q: { $ref: '#/components/schemas/Note/properties/p/allOf/0' },
            },
          },
        }),
      );
      expect(missing.error).toMatch(/Can't resolve \$ref/);
    });

    it('leaves a JSON Pointer into an `allOf` beside the `$ref` on the member it names in the document', async () => {
      // The pass writes the `$ref` after the members the schema writes, so no index of the source moves
      // (Greptile on #803: written first, it took `allOf/0`, and a pointer to that member named `When`).
      const at = (pointer: string) => ({ $ref: `#/components/schemas/${pointer}` });
      const pointed = (openapi: Version, alias: Doc, fields: Doc) =>
        document(openapi, { Alias: alias, Note: { type: 'object', properties: { p: ref('Alias'), ...fields } } });
      const line = async (doc: Doc) => {
        const { spec, warned } = await read(doc);
        const fields = modelOf(spec!, 'Note')!.fields.map((f) => `${f.name}: ${fieldLine(f)}`);
        return `${fields.join(', ')}${warned.length ? ' ⚠' : ''}`;
      };
      const rows: ReadonlyArray<readonly [string, Doc, Doc]> = [
        ['{ $ref: When, allOf: [{ $ref: Text }] }', { ...When, allOf: [ref('Text')] }, { q: at('Alias/allOf/0') }],
        [
          '{ $ref: When, allOf: [{ type: string }, { $ref: Limit }] }',
          { ...When, allOf: [string, ref('Limit')] },
          { q0: at('Alias/allOf/0'), q1: at('Alias/allOf/1') },
        ],
        [
          '{ $ref: When, type: object, allOf: [{ properties: { x } }] }',
          { ...When, type: 'object', allOf: [{ type: 'object', properties: { x: string } }] },
          { x: at('Alias/allOf/0/properties/x') },
        ],
      ];
      const lines: string[] = [];
      for (const openapi of VERSIONS) {
        for (const [label, alias, fields] of rows) {
          lines.push(`${openapi} ${label}: ${await line(pointed(openapi, alias, fields))}`);
          if (openapi === '3.0.3') continue;
          // One IR with the `allOf` the schema is one schema with, whose members stand at the same indexes.
          const { $ref, allOf, ...beside } = alias as { $ref: string; allOf: Schema[] };
          await expectOneIr(
            pointed(openapi, alias, fields),
            pointed(openapi, { ...beside, allOf: [...allOf, { $ref }] }, fields),
            label,
          );
        }
      }
      // `q`, `q0`, `q1` and `x` are the pointers. On OAS 3.1 `q` was `string` before this issue too, and `q1`
      // `unknown` with the limit: each pointer reads the member it names, as it did. On OAS 3.0 every row is
      // as it was.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "3.1.0 { $ref: When, allOf: [{ $ref: Text }] }: p: string(date-time) "When to remind.", q: string
        3.1.0 { $ref: When, allOf: [{ type: string }, { $ref: Limit }] }: p: string(date-time) "When to remind." {"maxLength":40}, q0: string(date-time) {"maxLength":40}, q1: unknown {"maxLength":40}
        3.1.0 { $ref: When, type: object, allOf: [{ properties: { x } }] }: p: model Alias, x: string
        3.0.3 { $ref: When, allOf: [{ $ref: Text }] }: p: unknown "When to remind.", q: string
        3.0.3 { $ref: When, allOf: [{ type: string }, { $ref: Limit }] }: p: unknown "When to remind.", q0: unknown, q1: unknown {"maxLength":40} ⚠
        3.0.3 { $ref: When, type: object, allOf: [{ properties: { x } }] }: p: unknown "When to remind.", x: unknown ⚠"
      `);
      // The one index the pass adds is a path the source does not have: the bundler fails such a document.
      const added = await read(pointed('3.1.0', { ...When, allOf: [ref('Text')] }, { q: at('Alias/allOf/1') }));
      expect(added.error).toMatch(/Can't resolve \$ref/);
    });

    describe('a component written so (#618 read it as an alias)', () => {
      const aliased = (alias: Doc, more: Doc = {}) =>
        document('3.1.0', { Alias: alias, Note: { type: 'object', properties: { p: ref('Alias') } }, ...more });

      it('is the schema its `allOf` twin is: a primitive, an array or an enum with no model, and a model beside `properties` or a union', async () => {
        const rows: ReadonlyArray<readonly [string, Doc]> = [
          ['{ $ref: When, type: string }', { type: 'string' }],
          ['{ $ref: When, type: [string, null] }', { type: ['string', 'null'] }],
          ['{ $ref: When, type: array, items }', { type: 'array', items: string }],
          ['{ $ref: When, type: string, enum }', { type: 'string', enum: ['a', 'b'] }],
          ['{ $ref: When, type: object, properties }', { type: 'object', properties: { at: string } }],
          ['{ $ref: When, oneOf: [Owner, Pet] }', { oneOf: [ref('Owner'), ref('Pet')] }],
        ];
        const lines: string[] = [];
        for (const [label, k] of rows) {
          const spec = await expectOneIr(aliased({ ...When, ...k }), aliased({ ...k, allOf: [When] }), label);
          lines.push(`${label}: ${fieldLine(fieldOf(spec, 'Note', 'p'))}; ${namesOf(spec)}`);
        }
        // Each field was `unknown "When to remind."`, the alias of `When`, with the models `Owner`, `Pet` and
        // `Note` alone (the enum row was `enum Alias` already). The last two rows gain the model `Alias`: no
        // model or enum the document had is renamed.
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "{ $ref: When, type: string }: string(date-time) "When to remind."; Owner { name }; Pet { id }; Note { p }
          { $ref: When, type: [string, null] }: string(date-time) | null "When to remind."; Owner { name }; Pet { id }; Note { p }
          { $ref: When, type: array, items }: string[] "When to remind."; Owner { name }; Pet { id }; Note { p }
          { $ref: When, type: string, enum }: enum Alias; Owner { name }; Pet { id }; Note { p }; enum Alias
          { $ref: When, type: object, properties }: model Alias; Owner { name }; Pet { id }; Note { p }; Alias { at }
          { $ref: When, oneOf: [Owner, Pet] }: model Alias; Owner { name }; Pet { id }; Note { p }; Alias {  }"
        `);
      });

      it('stays the alias beside annotations, and beside a `$ref` to a typed schema', async () => {
        const rows: ReadonlyArray<readonly [string, Doc]> = [
          ['{ $ref: When, description }', { ...When, description: 'Own.' }],
          ['{ $ref: Text, type: integer }', { ...ref('Text'), type: 'integer' }],
          ['{ $ref: Owner, type: [object, null] }', { ...ref('Owner'), type: ['object', 'null'] }],
        ];
        const lines: string[] = [];
        for (const [label, alias] of rows) {
          const doc = aliased(alias);
          expect(rewritten(doc), label).toBe(doc);
          const spec = await parse(doc);
          lines.push(`${label}: ${fieldLine(fieldOf(spec, 'Note', 'p'))}; ${namesOf(spec)}`);
        }
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "{ $ref: When, description }: unknown "Own."; Owner { name }; Pet { id }; Note { p }
          { $ref: Text, type: integer }: string; Owner { name }; Pet { id }; Note { p }
          { $ref: Owner, type: [object, null] }: model Alias; Owner { name }; Pet { id }; Note { p }; Alias { name }"
        `);
      });

      it('is that schema where a member names it too: beside a `$ref` to an object the two merge, and beside a `$ref` to an array the member is read in its place (workos/oagen#864; follow-up: the text under the `allOf` of a typed member)', async () => {
        // `Note.p` is `allOf: [{ $ref: Maybe }, { $ref: Typed }]`, and `Maybe` admits `null`. `Typed` said nothing
        // of what an instance is, so the member was read in place: `p` was the `$ref` to `Maybe` (and, after
        // #785, without its `null`). `Typed` is the schema its twin is now. Two `$ref` members that each say
        // what an instance is are merged into a model where the merge reads a property (the object row). The
        // `null` of `Maybe` is rejected in each spelling.
        //
        // Where no member brings a property (the array row), the two are the first `$ref`, with `Typed` read
        // in its place (workos/oagen#864; that row was the model `NoteP {  }`). So each spelling of `Typed`
        // reads as the same schema written in the member reads. The `$ref` spelling and the `allOf` spelling
        // of `Typed` are one IR, the pair that #790 asks for.
        //
        // Follow-up, pinned below as it is: a typed member beside a `$ref` gives the field the text that the
        // member writes itself (`{ type, description }`), and not the text under the `allOf` of the member
        // (`{ type, allOf: [{ $ref: When }] }`). So the spelling of `Typed` that writes the keywords of `When`
        // itself documents `p`, and the two other spellings do not. The type and the models are equal.
        const merged = (openapi: Version, maybe: Doc, typed: Doc) =>
          noteDoc(openapi, { allOf: [ref('Maybe'), ref('Typed')] }, { Maybe: maybe, Typed: typed });
        const maybe = (openapi: Version, type: string, rest: Doc): Doc =>
          openapi === '3.1.0' ? { type: [type, 'null'], ...rest } : { type, nullable: true, ...rest };
        const rows: ReadonlyArray<readonly [string, string, Doc, string | undefined]> = [
          ['{ $ref: When, type: array } beside a nullable array', 'array', { items: string }, 'When to remind.'],
          [
            '{ $ref: When, type: object } beside a nullable object',
            'object',
            { properties: { name: string } },
            undefined,
          ],
        ];
        /** The IR with no text on `Note.p`. */
        const withoutText = (spec: ApiSpec): ApiSpec => ({
          ...spec,
          models: spec.models.map((model) =>
            model.name === 'Note'
              ? { ...model, fields: model.fields.map((field) => ({ ...field, description: undefined })) }
              : model,
          ),
        });
        const lines: string[] = [];
        for (const [label, type, rest, ownText] of rows) {
          const line = (spec: ApiSpec) => `${fieldLine(fieldOf(spec, 'Note', 'p'))}; ${namesOf(spec)}`;
          const doc = (openapi: Version, typed: Doc) => merged(openapi, maybe(openapi, type, rest), typed);
          const spec = await expectOneIr(doc('3.1.0', { ...When, type }), doc('3.1.0', { type, allOf: [When] }), label);
          expect(fieldOf(spec, 'Note', 'p')?.description, label).toBeUndefined();
          // `Typed` with the keywords of `When` written on it: the same type and the same models, and the
          // text of `p` that the member written inline gives (none in a merge).
          const own = await parse(doc('3.1.0', { type, ...when }));
          expect(withoutText(own), label).toEqual(withoutText(spec));
          expect(fieldOf(own, 'Note', 'p')?.description, label).toBe(ownText);
          expect(show(fieldOf(own, 'Note', 'p')?.type), label).toBe(show(fieldOf(spec, 'Note', 'p')?.type));
          if (ownText === undefined) {
            await expectOneIr(doc('3.1.0', { ...When, type }), doc('3.1.0', { type, ...when }), label);
          }
          // With no annotation at all, `Typed: { type }` gives the same field and the same models.
          expect(line(await parse(doc('3.1.0', { type }))), label).toBe(line(spec));
          lines.push(`${label}: ${line(spec)}`);
          lines.push(`  \`Typed\` with the keywords of \`When\` written on it: ${line(own)}`);
          // On OAS 3.0 nothing beside a `$ref` applies: `Typed` is the alias of `When`, and the member is read
          // in place. The twin is the merge there too.
          lines.push(`  on 3.0.3: ${line(await parse(doc('3.0.3', { ...When, type })))}`);
          lines.push(`  on 3.0.3, the twin: ${line(await parse(doc('3.0.3', { type, allOf: [When] })))}`);
          // The same keywords written in the member are one IR with their `allOf` spelling too, as at every
          // site. A member that is only `type: 'array'` narrows the array of the first member (#785). A member
          // that is only `type: 'object'` merges with the model of the first member, as it did before.
          const inline = (openapi: Version, member: Doc) =>
            noteDoc(openapi, { allOf: [ref('Maybe'), member] }, { Maybe: maybe(openapi, type, rest) });
          const written = await expectOneIr(
            inline('3.1.0', { ...When, type }),
            inline('3.1.0', { type, allOf: [When] }),
            label,
          );
          lines.push(`  written in the member: ${line(written)}`);
          if (type === 'array') {
            // Each spelling of `Typed` that the second `$ref` names is one IR with the same schema written in
            // the member (the two documents hold the same components).
            for (const typed of [{ type, allOf: [When] }, { type, ...when }, { type }]) {
              const member = noteDoc(
                '3.1.0',
                { allOf: [ref('Maybe'), typed] },
                { Maybe: maybe('3.1.0', type, rest), Typed: typed },
              );
              await expectOneIr(doc('3.1.0', typed), member, `${label}: ${JSON.stringify(typed)}`);
            }
          }
          const ownInline = await parse(inline('3.1.0', { type, ...when }));
          lines.push(`  the keywords of \`When\` written in the member: ${line(ownInline)}`);
          lines.push(`  the bare \`type\` in the member: ${line(await parse(inline('3.1.0', { type })))}`);
          lines.push(`  written in the member, on 3.0.3: ${line(await parse(inline('3.0.3', { ...When, type })))}`);
        }
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "{ $ref: When, type: array } beside a nullable array: string[]; Owner { name }; Pet { id }; Note { p }
            \`Typed\` with the keywords of \`When\` written on it: string[] "When to remind."; Owner { name }; Pet { id }; Note { p }
            on 3.0.3: string[] | null "When to remind."; Owner { name }; Pet { id }; Note { p }
            on 3.0.3, the twin: string[]; Owner { name }; Pet { id }; Note { p }
            written in the member: string[]; Owner { name }; Pet { id }; Note { p }
            the keywords of \`When\` written in the member: string[] "When to remind."; Owner { name }; Pet { id }; Note { p }
            the bare \`type\` in the member: string[]; Owner { name }; Pet { id }; Note { p }
            written in the member, on 3.0.3: string[] | null "When to remind."; Owner { name }; Pet { id }; Note { p }
          { $ref: When, type: object } beside a nullable object: model NoteP; Owner { name }; Pet { id }; Note { p }; Maybe { name }; Typed {  }; NoteP { name }
            \`Typed\` with the keywords of \`When\` written on it: model NoteP; Owner { name }; Pet { id }; Note { p }; Maybe { name }; Typed {  }; NoteP { name }
            on 3.0.3: model Maybe | null "When to remind."; Owner { name }; Pet { id }; Note { p }; Maybe { name }
            on 3.0.3, the twin: model NoteP; Owner { name }; Pet { id }; Note { p }; Maybe { name }; Typed {  }; NoteP { name }
            written in the member: model NoteP; Owner { name }; Pet { id }; Note { p }; Maybe { name }; NoteP { name }
            the keywords of \`When\` written in the member: model NoteP; Owner { name }; Pet { id }; Note { p }; Maybe { name }; NoteP { name }
            the bare \`type\` in the member: model NoteP; Owner { name }; Pet { id }; Note { p }; Maybe { name }; NoteP { name }
            written in the member, on 3.0.3: model Maybe | null "When to remind."; Owner { name }; Pet { id }; Note { p }; Maybe { name }"
        `);
      });

      it('takes its name as a component does where an inline model would mint the same one', async () => {
        // `NoteOwner` is the name the parser mints for the inline object `Note.owner`. A component of that
        // name written `{ $ref: When, type: 'object', properties }` was no model, so the field took the name;
        // it is a model now and keeps its name, as the same component written `{ type: 'object', properties,
        // allOf: [{ $ref: When }] }` does, and the field's model steps past it.
        const clash = (noteOwner: Doc) =>
          document('3.1.0', {
            NoteOwner: noteOwner,
            Note: {
              type: 'object',
              properties: { owner: { type: 'object', properties: { name: string } }, other: ref('NoteOwner') },
            },
          });
        const k = { type: 'object', properties: { nick: string } };
        const spec = await expectOneIr(clash({ ...When, ...k }), clash({ ...k, allOf: [When] }));
        expect(namesOf(spec)).toMatchInlineSnapshot(
          `"Owner { name }; Pet { id }; Note { owner, other }; NoteOwner { nick }; NoteOwner2 { name }"`,
        );
        const note = modelOf(spec, 'Note')!;
        expect(note.fields.map((f) => `${f.name}: ${show(f.type)}`)).toEqual([
          'owner: model NoteOwner2',
          'other: model NoteOwner',
        ]);
        // On OAS 3.0 the component is the alias it was, and the field's model has the name.
        const oas30 = await parse({ ...clash({ ...When, ...k }), openapi: '3.0.3' });
        expect(namesOf(oas30)).toMatchInlineSnapshot(
          `"Owner { name }; Pet { id }; Note { owner, other }; NoteOwner { name }"`,
        );
      });
    });

    describe('the one predicate', () => {
      const ask = (schema: unknown, openapi: Version = '3.1.0') =>
        within(schemas, openapi, () => refReadAsAllOfMember(schema));

      it('`refReadAsAllOfMember` holds where every clause does', () => {
        // The issue's schema, and each keyword that says what an instance is.
        expect(ask({ ...When, type: 'string' })).toBe(true);
        for (const [label, write] of KEYWORDS) expect(ask({ ...When, ...write('3.1.0') }), label).toBe(true);
        expect(ask({ ...ref('Any'), type: 'integer' })).toBe(true);
        expect(ask({ ...ref('Empty'), type: 'integer' })).toBe(true);
        expect(ask({ ...When, allOf: [string] })).toBe(true);
        expect(ask({ ...When, allOf: [ref('Text')] })).toBe(true);
        // 1. The document reads what stands beside a `$ref`: OAS 3.1.
        expect(ask({ ...When, type: 'string' }, '3.0.3')).toBe(false);
        expect(refReadAsAllOfMember({ ...When, type: 'string' }, schemas, 'ignore')).toBe(false);
        expect(refReadAsAllOfMember({ ...When, type: 'string' }, schemas, 'override')).toBe(true);
        // 2. The `$ref` is a string that names a schema.
        expect(ask({ ...ref('Missing'), type: 'string' })).toBe(false);
        for (const value of [false, true, null, 5, {}, []]) expect(ask({ $ref: value, type: 'string' })).toBe(false);
        expect(ask({ type: 'string' })).toBe(false);
        for (const value of [undefined, null, true, false, 5, 'text', []]) expect(ask(value)).toBe(false);
        // 3. It does not lead to `false`.
        expect(ask({ ...ref('Never'), type: 'string' })).toBe(false);
        expect(ask({ ...ref('NeverAlias'), type: 'string' })).toBe(false);
        // 4. What it names says nothing of what an instance is.
        expect(ask({ ...ref('Text'), type: 'integer' })).toBe(false);
        expect(ask({ ...ref('Owner'), type: ['object', 'null'] })).toBe(false);
        // 5. What stands beside it says what an instance is, and is readable as written.
        expect(ask(When)).toBe(false);
        for (const beside of [
          { description: 'Own.' },
          { maxLength: 5 },
          { format: 'date' },
          { deprecated: true },
          { nullable: true },
        ]) {
          expect(ask({ ...When, ...beside }), JSON.stringify(beside)).toBe(false);
        }
        expect(ask({ ...When, allOf: [ref('Limit')] })).toBe(false);
        for (const unreadable of [
          { enum: 5 },
          { items: null },
          { type: 'string', required: 'at' },
          { type: 'string', allOf: 'x' },
          { type: 'string', oneOf: [null] },
        ]) {
          expect(ask({ ...When, ...unreadable }), JSON.stringify(unreadable)).toBe(false);
        }
      });

      it("`saysWhatInstanceIs` reads a `$ref` with such a keyword beside it as it reads the `allOf`, by the document's version", () => {
        const typed = { ...When, type: 'string' };
        expect(within(schemas, '3.1.0', () => saysWhatInstanceIs(typed))).toBe(true);
        expect(within(schemas, '3.0.3', () => saysWhatInstanceIs(typed))).toBe(false);
        expect(saysWhatInstanceIs(typed, schemas, 'override')).toBe(true);
        expect(saysWhatInstanceIs(typed, schemas, 'ignore')).toBe(false);
        // Through a `$ref` to it: a chain of such `$ref`s is typed by the first that writes a `type`.
        const chained = { ...schemas, Typed: typed as SchemaObject };
        expect(saysWhatInstanceIs(ref('Typed'), chained, 'override')).toBe(true);
        expect(refReadAsAllOfMember({ ...ref('Typed'), type: 'integer' }, chained, 'override')).toBe(false);
        // What says nothing still says nothing, and a `$ref` alone answers for what it names.
        expect(saysWhatInstanceIs(When, schemas, 'override')).toBe(false);
        expect(saysWhatInstanceIs({ ...When, description: 'Own.' }, schemas, 'override')).toBe(false);
        expect(saysWhatInstanceIs({ ...ref('Never'), type: 'string' }, schemas, 'override')).toBe(false);
        expect(saysWhatInstanceIs(ref('Text'), schemas, 'override')).toBe(true);
        // A schema that reaches itself through the `allOf` beside its `$ref` ends the walk.
        const loop = { ...schemas, Loop: { ...When, allOf: [ref('Loop')] } as SchemaObject };
        expect(saysWhatInstanceIs(ref('Loop'), loop, 'override')).toBe(true);
      });
    });
  });

  describe('every document that parsed before parses still', () => {
    /** A value of every kind a document may write where a schema, or a keyword's value, goes. */
    const kinds: ReadonlyArray<readonly [string, unknown]> = [
      ['true', true],
      ['false', false],
      ['null', null],
      ['a number', 5],
      ['a string', 'text'],
      ['an empty list', []],
      ['a list of `null`', [null]],
      ['{}', {}],
      ['`{ type: "null" }`', { type: 'null' }],
      ['a `$ref` to nothing', ref('Missing')],
      ['a `$ref` that is a number', { $ref: 5 }],
      ['a component that composes itself', ref('Self')],
      ['a `$ref` to `false`', ref('Never')],
      ['a `$ref` to `true`', ref('Any')],
    ];
    const more = { Self: { allOf: [ref('Self')] } };
    /** Each position the pass reads, or reads a `$ref` beside. `Ann` is the component the `$ref` names. */
    const positions: ReadonlyArray<readonly [string, (value: unknown) => { p: unknown; Ann?: unknown }]> = [
      ['the `type` beside the `$ref`', (value) => ({ p: { ...When, type: value } })],
      ['the `items` beside the `$ref`', (value) => ({ p: { ...When, items: value } })],
      ['the `enum` beside the `$ref`', (value) => ({ p: { ...When, enum: value } })],
      ['the `const` beside the `$ref`', (value) => ({ p: { ...When, const: value } })],
      ['the `oneOf` beside the `$ref`', (value) => ({ p: { ...When, oneOf: value } })],
      ['the `properties` beside the `$ref`', (value) => ({ p: { ...When, properties: value } })],
      ['the `additionalProperties` beside the `$ref`', (value) => ({ p: { ...When, additionalProperties: value } })],
      [
        'the `required` beside the `$ref` and a `type`',
        (value) => ({ p: { ...When, type: 'object', required: value } }),
      ],
      ['the `allOf` beside the `$ref`', (value) => ({ p: { ...When, allOf: value } })],
      ['a member of the `allOf` beside the `$ref`', (value) => ({ p: { ...When, allOf: [value] } })],
      ['the `$ref` itself, beside a `type`', (value) => ({ p: { $ref: value, type: 'string' } })],
      ['the component, beside a `type`', (value) => ({ p: { ...ref('Ann'), type: 'string' }, Ann: value })],
      [
        'the component a `$ref` with a `type` beside it names',
        (value) => ({ p: ref('Ann'), Ann: { $ref: value, type: 'string' } }),
      ],
      [
        'the `items` of the component, beside a `type`',
        (value) => ({ p: { ...ref('Ann'), type: 'string' }, Ann: { items: value } }),
      ],
      [
        'the `allOf` of the component, beside a `type`',
        (value) => ({ p: { ...ref('Ann'), type: 'string' }, Ann: { allOf: value } }),
      ],
    ];

    it(
      'with any value where the pass reads one, or reads a `$ref` beside one',
      async () => {
        const lines: string[] = [];
        for (const openapi of VERSIONS) {
          lines.push(`OpenAPI ${openapi}`);
          for (const [position, at_] of positions) {
            /** The kinds of value by what `Note.p` is with one there. */
            const outcomes = new Map<string, string[]>();
            for (const [kind, value] of kinds) {
              const { p, Ann } = at_(value);
              const doc = noteDoc(openapi, p, { ...more, ...(Ann !== undefined && { Ann }) });
              const { spec } = await read(doc);
              const outcome = spec ? show(fieldOf(spec, 'Note', 'p')?.type) : 'fails';
              outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), kind]);
              // The document reads as the one that writes the `allOf` does, wherever the pass rewrites it.
              const twin = refSiblingsAsAllOf(doc, openapi === '3.1.0' ? 'override' : 'ignore');
              if (twin !== doc) expect((await read(twin)).spec, `${position}: ${kind}`).toEqual(spec);
            }
            lines.push(
              `  ${position}:`,
              ...[...outcomes].map(([outcome, among]) => `    ${outcome}: ${among.join(', ')}`),
            );
          }
        }
        // `fails` is a document that failed before too (checked against the base row by row, on both versions).
        // Every other row parsed before and parses now. On OAS 3.0.3 every row is as it was. On OAS 3.1 one row
        // follows the review fix of #785: `{ $ref: Ann, type: 'string' }` over `Ann: { type: 'null' }` is the
        // bare `Ann` (it was `Ann | null`), since the `type` beside the `$ref` names no `null`.
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "OpenAPI 3.1.0
            the \`type\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              unknown | null: an empty list
              fails: a \`$ref\` to nothing
            the \`items\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}
              unknown[]: \`{ type: "null" }\`, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
              model Self[]: a component that composes itself
            the \`enum\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              enum NoteP: an empty list
              unknown | null: a list of \`null\`
              fails: a \`$ref\` to nothing
            the \`const\` beside the \`$ref\`:
              true: true
              false: false
              unknown | null: null
              5: a number
              "text": a string
              unknown[]: an empty list, a list of \`null\`
              map<unknown>: {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            the \`oneOf\` beside the \`$ref\`:
              fails: true, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              unknown: false, null, an empty list
            the \`properties\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`
              model NoteP: {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
            the \`additionalProperties\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
            the \`required\` beside the \`$ref\` and a \`type\`:
              unknown: true, false, null, a number, a string, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              map<unknown>: an empty list, a list of \`null\`
              fails: a \`$ref\` to nothing
            the \`allOf\` beside the \`$ref\`:
              fails: true, false, a number, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              unknown: null, a string, an empty list
            a member of the \`allOf\` beside the \`$ref\`:
              unknown: true, false, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: null, a \`$ref\` to nothing
              model Self: a component that composes itself
            the \`$ref\` itself, beside a \`type\`:
              unknown: true, a number, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              string: false, null
              fails: a string
            the component, beside a \`type\`:
              string: true, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`true\`
              none: false, a \`$ref\` to \`false\`
              fails: null, a \`$ref\` to nothing
              model Ann: \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself
            the component a \`$ref\` with a \`type\` beside it names:
              model Ann: true, a number, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              string: false, null
              fails: a string
            the \`items\` of the component, beside a \`type\`:
              string: true, false, a number, a string, an empty list, a list of \`null\`, {}
              fails: null, a \`$ref\` to nothing
              unknown[]: \`{ type: "null" }\`, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              model Self[]: a component that composes itself
            the \`allOf\` of the component, beside a \`type\`:
              fails: true, false, null, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              string: an empty list
          OpenAPI 3.0.3
            the \`type\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
            the \`items\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
            the \`enum\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
            the \`const\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            the \`oneOf\` beside the \`$ref\`:
              fails: true, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              unknown: false, null, an empty list
            the \`properties\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
            the \`additionalProperties\` beside the \`$ref\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
            the \`required\` beside the \`$ref\` and a \`type\`:
              unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: a \`$ref\` to nothing
            the \`allOf\` beside the \`$ref\`:
              fails: true, false, a number, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              unknown: null, a string, an empty list
            a member of the \`allOf\` beside the \`$ref\`:
              unknown: true, false, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              fails: null, a \`$ref\` to nothing
            the \`$ref\` itself, beside a \`type\`:
              unknown: true, a number, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              string: false, null
              fails: a string
            the component, beside a \`type\`:
              unknown: true, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`true\`
              none: false, a \`$ref\` to \`false\`
              fails: null, a \`$ref\` to nothing
              model Ann | null: \`{ type: "null" }\`
              model Ann: a \`$ref\` that is a number, a component that composes itself
            the component a \`$ref\` with a \`type\` beside it names:
              model Ann: true, a number, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              string: false, null
              fails: a string
            the \`items\` of the component, beside a \`type\`:
              unknown[]: true, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              unknown: false
              fails: null, a \`$ref\` to nothing
              model Self[]: a component that composes itself
            the \`allOf\` of the component, beside a \`type\`:
              fails: true, false, null, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
              unknown: an empty list"
        `);
      },
      SLOW,
    );
  });
});
