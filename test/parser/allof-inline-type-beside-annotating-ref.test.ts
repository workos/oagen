import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import { clearSchemaNameTransform, extractSchemas, type SchemaObject } from '../../src/parser/schemas.js';
import { readInlineAllOf, saysWhatInstanceIs, splicedAllOfMembers } from '../../src/parser/inline-models.js';
import type { ApiSpec, Field, Model, Parameter, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #769: an `allOf` member that is a `$ref` to a component that says
 * nothing of what an instance is (`When: { format: 'date-time', description:
 * 'When to remind.' }`) is read as the keywords written in its place beside
 * a member that says what one is (#731). Only a `$ref` was asked that, so
 * `allOf: [{ $ref: Text }, { $ref: When }]` was the `string` with the
 * `format`, and `allOf: [{ type: 'string' }, { $ref: When }]` — the same
 * typing member written inline — was the reference to `When`: `unknown`,
 * the `format` and the text lost. A member that says what an instance is
 * counts now however it is written: a `$ref` to a schema that says so, or
 * the same schema written inline. What the schema writes beside its
 * `allOf` is not asked, as before.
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-769-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));
/** `doc` parsed, with the warnings that one parse printed. */
async function read(doc: unknown): Promise<{ spec: ApiSpec; warned: string[] }> {
  warn.mockClear();
  const spec = await parse(doc);
  return { spec, warned: warnings() };
}

type Doc = Record<string, unknown>;
type Schema = Doc | boolean;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const string = { type: 'string' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];

/** The issue's annotating component, and the same keywords written as a member. */
const when = { format: 'date-time', description: 'When to remind.' };
const When = ref('When');

/**
 * The issue's document: `POST /notes` (`createNote`) taking `$ref: Note` and
 * returning `204`, with `Text: { type: 'string' }`, `When`, `Any: true`,
 * `Empty: {}`, `Limit: { maxLength: 40 }`, `Owner { name }`, `Kind` (an
 * enum) and `Note`, beside `schemas` and `paths`.
 */
const document = (openapi: Version, schemas: Doc, paths: Doc = {}) => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    '/notes': {
      post: {
        operationId: 'createNote',
        requestBody: { required: true, ...json(ref('Note')) },
        responses: { '204': { description: 'No Content' } },
      },
    },
    ...paths,
  },
  components: {
    schemas: {
      Text: string,
      When: when,
      Any: true,
      Empty: {},
      Limit: { maxLength: 40 },
      Owner: { type: 'object', properties: { name: string } },
      Kind: { type: 'string', enum: ['cat', 'dog'] },
      Note: { type: 'object', properties: { id: string } },
      ...schemas,
    },
  },
});
/** `Note.remindAt` written as `remindAt`, beside `schemas`. */
const noteDoc = (openapi: Version, remindAt: unknown, schemas: Doc = {}) =>
  document(openapi, { Note: { type: 'object', properties: { remindAt } }, ...schemas });

const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
const fieldOf = (spec: ApiSpec, name: string, field: string): Field | undefined =>
  modelOf(spec, name)?.fields.find((f) => f.name === field);

/** A type in a word: `string(date-time)`, `nullable<string>`, `string[]`, `(string | integer)`, `enum NoteRemindAt`. */
const show = (type: TypeRef | undefined): string => {
  if (!type) return 'none';
  switch (type.kind) {
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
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

/** What a field or a parameter carries beside its type, as `key=value` words; empty when it carries nothing. */
const carried = (node: Field | Parameter | undefined): string => {
  if (!node) return '';
  const { description, deprecated, readOnly, writeOnly, constraints, extensions, externalDocs } = node as Field;
  const { default: fallback, example } = node as Field;
  const words = Object.entries({
    description,
    deprecated,
    readOnly,
    writeOnly,
    default: fallback,
    example,
    constraints,
    extensions,
    externalDocs,
  })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  return words.length > 0 ? ` <${words.join(' ')}>` : '';
};

/** `Note.remindAt`: its type, the fields of the model it names, and what the field carries. */
const remindAtLine = (spec: ApiSpec): string => {
  const field = fieldOf(spec, 'Note', 'remindAt');
  const named = field?.type.kind === 'nullable' ? field.type.inner : field?.type;
  const model = named?.kind === 'model' ? modelOf(spec, named.name) : undefined;
  const fields = model
    ? ` { ${model.fields.map((f) => f.name).join(', ')} }${model.description ? ` "${model.description}"` : ''}`
    : '';
  return `${show(field?.type)}${fields}${carried(field)}`;
};
type Row = readonly [label: string, remindAt: unknown, schemas?: Doc];
const table = async (openapi: Version, rows: readonly Row[]): Promise<string> => {
  const lines: string[] = [];
  for (const [label, remindAt, schemas] of rows) {
    lines.push(`${label}: ${remindAtLine(await parse(noteDoc(openapi, remindAt, schemas)))}`);
  }
  return lines.join('\n');
};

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

/**
 * The two documents are one IR — every model, enum, operation and warning —
 * and `diffSpecs` reports nothing between them, in either direction.
 */
async function expectOneIr(first: unknown, second: unknown, label = ''): Promise<ApiSpec> {
  const [a, b] = [await read(first), await read(second)];
  expect(a.spec, label).toEqual(b.spec);
  expect(a.warned, label).toEqual(b.warned);
  expect(diffSpecs(a.spec, b.spec).changes, label).toEqual([]);
  expect(diffSpecs(b.spec, a.spec).changes, label).toEqual([]);
  return a.spec;
}

/** Read `run` with `schemas` as the document's components, as the parser reads a schema while it extracts them. */
const within = <T>(schemas: Record<string, SchemaObject>, run: () => T): T => {
  const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    extractSchemas(schemas);
    return run();
  } finally {
    clearSchemaNameTransform();
    quiet.mockRestore();
  }
};

/**
 * A component that says nothing of what an instance is: the components the
 * `$ref` spelling needs, the `$ref`, and the members written in its place.
 */
interface Annotation {
  label: string;
  components: Doc;
  byRef: Doc;
  inline: Schema[];
}
const annotation = (label: string, value: Schema): Annotation => ({
  label,
  components: { Ann: value },
  byRef: ref('Ann'),
  inline: [value],
});
const ANNOTATIONS: readonly Annotation[] = [
  annotation('a `format` and a `description` (the issue)', when),
  annotation('a `format`', { format: 'date-time' }),
  annotation('a `description`', { description: 'When to remind.' }),
  annotation('`deprecated: true`', { deprecated: true }),
  annotation('a `default`', { default: 'now' }),
  annotation('an `example`', { example: '2026-01-01T00:00:00Z' }),
  annotation('a `maxLength` limit', { maxLength: 40 }),
  annotation('a `minimum` limit', { minimum: 1 }),
  annotation('a `pattern`', { pattern: '^a' }),
  annotation('`readOnly: true`', { readOnly: true }),
  annotation('`writeOnly: true`', { writeOnly: true }),
  annotation('a `title`', { title: 'Titled' }),
  annotation('an `x-*` key', { 'x-note': 'n' }),
  annotation('an `externalDocs` link', { externalDocs: { url: 'https://example.com/when' } }),
  annotation('a `not` that vetoes `null`', { not: { type: 'null' } }),
  annotation('a `required` list', { required: ['at'] }),
  annotation('`true`', true),
  annotation('`{}`', {}),
  annotation('`false`', false),
  annotation('`nullable: true` with no `type`', { description: 'Maybe.', nullable: true }),
  annotation('`items` that say nothing', { items: {} }),
  annotation('a union of bare limits', { anyOf: [{ required: ['at'] }, { maxProperties: 9 }] }),
  annotation('a wrapper around a `description`', { allOf: [{ description: 'Wrapped.' }] }),
  annotation('a documented wrapper around a limit', { description: 'Outer.', allOf: [{ maxLength: 5 }] }),
  annotation('several keywords', { description: 'Several.', deprecated: true, maxLength: 9, format: 'uuid' }),
  { label: 'an alias of one', components: { Ann: ref('Target'), Target: when }, byRef: ref('Ann'), inline: [when] },
  {
    label: 'an alias of an alias',
    components: { Ann: ref('Mid'), Mid: ref('Target'), Target: when },
    byRef: ref('Ann'),
    inline: [when],
  },
  {
    label: 'a wrapper around a `$ref` to one',
    components: { Ann: { allOf: [ref('Target')] }, Target: when },
    byRef: ref('Ann'),
    inline: [{ allOf: [when] }],
  },
];
const issue = ANNOTATIONS[0]!;

/** A member written inline that says what an instance is. */
interface Typing {
  label: string;
  member: (openapi: Version) => Schema;
}
const nullableString = (openapi: Version): Doc =>
  openapi === '3.0.3' ? { type: 'string', nullable: true } : { type: ['string', 'null'] };
const object = { type: 'object', properties: { at: string } };
const TYPINGS: readonly Typing[] = [
  { label: 'a `string`', member: () => string },
  { label: 'an `integer`', member: () => ({ type: 'integer' }) },
  { label: 'a `number`', member: () => ({ type: 'number' }) },
  { label: 'a `boolean`', member: () => ({ type: 'boolean' }) },
  { label: '`type: null`', member: () => ({ type: 'null' }) },
  { label: 'a nullable `string`', member: nullableString },
  { label: 'a type list', member: () => ({ type: ['string', 'integer'] }) },
  { label: 'a `string` with a `format`', member: () => ({ type: 'string', format: 'uuid' }) },
  { label: 'a documented `string`', member: () => ({ type: 'string', description: 'Own text.', maxLength: 3 }) },
  { label: 'an array', member: () => ({ type: 'array', items: string }) },
  { label: '`items` with no `type`', member: () => ({ items: string }) },
  { label: 'an array of a `$ref`', member: () => ({ type: 'array', items: ref('Text') }) },
  { label: 'an enum', member: () => ({ type: 'string', enum: ['soon', 'later'] }) },
  { label: 'an `enum` with no `type`', member: () => ({ enum: ['soon', 'later'] }) },
  { label: 'a `const`', member: () => ({ const: 'soon' }) },
  { label: 'a `oneOf`', member: () => ({ oneOf: [string, { type: 'integer' }] }) },
  { label: 'an `anyOf`', member: () => ({ anyOf: [string, { type: 'integer' }] }) },
  { label: 'a `oneOf` of one `$ref`', member: () => ({ oneOf: [ref('Owner')] }) },
  { label: 'a nullable union', member: () => ({ anyOf: [ref('Owner'), { type: 'null' }] }) },
  { label: 'a wrapper around a `type`', member: () => ({ allOf: [string] }) },
  { label: 'a wrapper around a wrapper', member: () => ({ allOf: [{ allOf: [string] }] }) },
  { label: 'a documented wrapper', member: () => ({ description: 'Inner.', allOf: [string] }) },
  { label: 'an object', member: () => object },
  { label: '`properties` with no `type`', member: () => ({ properties: { at: string } }) },
  { label: 'a bare `object`', member: () => ({ type: 'object' }) },
  { label: 'a map', member: () => ({ type: 'object', additionalProperties: string }) },
];
/**
 * What a schema may write beside its `allOf` that says what an instance
 * is. Not asked (see "Left as is" in the PR): beside each, the `$ref` is
 * the reference the `allOf` is read as, as before.
 */
const BESIDE: ReadonlyArray<readonly [string, (openapi: Version) => Doc]> = [
  ['a `type`', () => string],
  ['a nullable `type`', nullableString],
  ['a list of one type', () => ({ type: ['string'] })],
  ['a type list', () => ({ type: ['string', 'integer'] })],
  ['an array', () => ({ type: 'array', items: string })],
  ['an enum', () => ({ type: 'string', enum: ['soon', 'later'] })],
  ['a `const`', () => ({ const: 'soon' })],
  ['a `oneOf`', () => ({ oneOf: [string, { type: 'integer' }] })],
  ['an object', () => object],
  ['`properties` with no `type`', () => ({ properties: { at: string } })],
  ['a bare `object`', () => ({ type: 'object' })],
  ['a map', () => ({ type: 'object', additionalProperties: string })],
];
const typingOf = (label: string): Typing => TYPINGS.find((typing) => typing.label === label)!;
const A_STRING = typingOf('a `string`');
/** A few of each, for the tables that cross them with something else. */
const FEW_TYPINGS = [
  'a `string`',
  'a nullable `string`',
  'an array',
  'an enum',
  'a `oneOf`',
  'an object',
  'a wrapper around a `type`',
].map(typingOf);
const FEW_ANNOTATIONS = ['a `format` and a `description` (the issue)', 'a `maxLength` limit'].map((label) =>
  ANNOTATIONS.find((a) => a.label === label)!,
);
/** The tables that read a few hundred documents take longer than a test's 20 s on a loaded machine. */
const SLOW = 120_000;

/** The members of the `allOf` under test: the typing member first, and the `$ref` first. */
type Layout = (typing: Schema, annotating: readonly Schema[]) => Schema[];
const BOTH_ORDERS: ReadonlyArray<readonly [string, Layout]> = [
  ['the member first', (t, a) => [t, ...a]],
  ['the `$ref` first', (t, a) => [...a, t]],
];

/**
 * One row of the oracle: the document with the `$ref` to the annotating
 * component, and the document with that component's keywords written in
 * the `$ref`'s place — at `Note.remindAt`, or wherever `at` puts it.
 */
const twins = (
  openapi: Version,
  typing: Typing,
  { components, byRef, inline }: Annotation,
  layout: Layout,
  at: (schema: Doc) => { schemas?: Doc; paths?: Doc } = (schema) => ({
    schemas: { Note: { type: 'object', properties: { remindAt: schema } } },
  }),
): [byRef: unknown, inline: unknown] => {
  const built = (annotating: readonly Schema[]) => {
    const { schemas = {}, paths = {} } = at({ allOf: layout(typing.member(openapi), annotating) });
    return document(openapi, { ...schemas, ...components }, paths);
  };
  return [built([byRef]), built(inline)];
};

describe('#769 an `allOf` of an inline type and a `$ref` to a component that only annotates', () => {
  describe.each(VERSIONS)('OpenAPI %s', (openapi) => {
    /** The issue's documents, and the neighbors its text names. */
    const files: Record<string, unknown> = {
      'inline.json': noteDoc(openapi, { allOf: [string, when] }),
      'ref.json': noteDoc(openapi, { allOf: [string, When] }),
      'two-refs.json': noteDoc(openapi, { allOf: [ref('Text'), When] }),
      'ref-true.json': noteDoc(openapi, { allOf: [string, ref('Any')] }),
      'ref-empty.json': noteDoc(openapi, { allOf: [string, ref('Empty')] }),
      'inline-true.json': noteDoc(openapi, { allOf: [string, true] }),
      'inline-empty.json': noteDoc(openapi, { allOf: [string, {}] }),
      'ref-first.json': noteDoc(openapi, { allOf: [When, string] }),
    };

    it("types the issue's `ref.json` as `inline.json` and `two-refs.json` (the issue's script)", async () => {
      const lines: string[] = [];
      for (const [name, doc] of Object.entries(files)) {
        const { description, type } = fieldOf(await parse(doc), 'Note', 'remindAt')!;
        lines.push(`${name} ${JSON.stringify({ description, type })}`);
      }
      // The issue's output was `ref.json {"type":{"kind":"primitive","type":"unknown"}}`, and the same for
      // `ref-true.json`, `ref-empty.json` and `ref-first.json`.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "inline.json {"description":"When to remind.","type":{"kind":"primitive","type":"string","format":"date-time"}}
        ref.json {"description":"When to remind.","type":{"kind":"primitive","type":"string","format":"date-time"}}
        two-refs.json {"description":"When to remind.","type":{"kind":"primitive","type":"string","format":"date-time"}}
        ref-true.json {"type":{"kind":"primitive","type":"string"}}
        ref-empty.json {"type":{"kind":"primitive","type":"string"}}
        inline-true.json {"type":{"kind":"primitive","type":"string"}}
        inline-empty.json {"type":{"kind":"primitive","type":"string"}}
        ref-first.json {"description":"When to remind.","type":{"kind":"primitive","type":"string","format":"date-time"}}"
      `);
      expect(warnings()).toEqual([]);
    });

    it(
      'reports nothing between the spellings, in both directions (`oagen diff` exits 0)',
      async () => {
        for (const [first, second] of [
          ['inline.json', 'ref.json'],
          ['inline.json', 'two-refs.json'],
          ['inline.json', 'ref-first.json'],
          ['inline-true.json', 'ref-true.json'],
          ['inline-empty.json', 'ref-empty.json'],
        ] as const) {
          // The issue: exit 2 with a breaking `field-type-changed` on `remindAt`, either way, for the first pair.
          await expectOneIr(files[first], files[second], first);
          expect(await diffExit(files[first], files[second]), `${first} → ${second}`).toBe(0);
          expect(await diffExit(files[second], files[first]), `${second} → ${first}`).toBe(0);
        }
      },
      SLOW,
    );

    it(
      'reads the `$ref` as the keywords in its place however the component says nothing',
      async () => {
        const lines: string[] = [];
        for (const annotating of ANNOTATIONS) {
          for (const [order, layout] of BOTH_ORDERS) {
            const label = `${annotating.label}, ${order}`;
            const spec = await expectOneIr(...twins(openapi, A_STRING, annotating, layout), label);
            if (order === 'the member first') lines.push(`${annotating.label}: ${remindAtLine(spec)}`);
          }
        }
        // Each was `unknown`: the reference to the component.
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "a \`format\` and a \`description\` (the issue): string(date-time) <description="When to remind.">
          a \`format\`: string(date-time)
          a \`description\`: string <description="When to remind.">
          \`deprecated: true\`: string <deprecated=true>
          a \`default\`: string <default="now">
          an \`example\`: string <example="2026-01-01T00:00:00Z">
          a \`maxLength\` limit: string <constraints={"maxLength":40}>
          a \`minimum\` limit: string <constraints={"minimum":1}>
          a \`pattern\`: string <constraints={"pattern":"^a"}>
          \`readOnly: true\`: string <readOnly=true>
          \`writeOnly: true\`: string <writeOnly=true>
          a \`title\`: string
          an \`x-*\` key: string <extensions={"x-note":"n"}>
          an \`externalDocs\` link: string <externalDocs={"url":"https://example.com/when"}>
          a \`not\` that vetoes \`null\`: string
          a \`required\` list: string
          \`true\`: string
          \`{}\`: string
          \`false\`: string
          \`nullable: true\` with no \`type\`: string <description="Maybe.">
          \`items\` that say nothing: string
          a union of bare limits: unknown
          a wrapper around a \`description\`: string <description="Wrapped.">
          a documented wrapper around a limit: string <description="Outer." constraints={"maxLength":5}>
          several keywords: string(uuid) <description="Several." deprecated=true constraints={"maxLength":9}>
          an alias of one: string(date-time) <description="When to remind.">
          an alias of an alias: string(date-time) <description="When to remind.">
          a wrapper around a \`$ref\` to one: string(date-time) <description="When to remind.">"
        `);
      },
      SLOW,
    );

    it(
      'reads it so whatever member says what an instance is',
      async () => {
        const lines: string[] = [];
        for (const typing of TYPINGS) {
          for (const annotating of FEW_ANNOTATIONS) {
            for (const [order, layout] of BOTH_ORDERS) {
              const label = `${typing.label}, ${annotating.label}, ${order}`;
              const spec = await expectOneIr(...twins(openapi, typing, annotating, layout), label);
              if (annotating === issue && order === 'the member first') {
                lines.push(`${typing.label}: ${remindAtLine(spec)}`);
              }
            }
          }
        }
        // Each was `unknown` — the reference to `When` — but for the object rows, which were the same model
        // without the text, and the map and the bare `object`, which were a model with no fields.
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "a \`string\`: string(date-time) <description="When to remind.">
          an \`integer\`: integer(date-time) <description="When to remind.">
          a \`number\`: number(date-time) <description="When to remind.">
          a \`boolean\`: boolean(date-time) <description="When to remind.">
          \`type: null\`: unknown <description="When to remind.">
          a nullable \`string\`: nullable<string(date-time)> <description="When to remind.">
          a type list: (string(date-time) | integer(date-time)) <description="When to remind.">
          a \`string\` with a \`format\`: string(uuid) <description="When to remind.">
          a documented \`string\`: string(date-time) <description="When to remind." constraints={"maxLength":3}>
          an array: string[] <description="When to remind.">
          \`items\` with no \`type\`: string[] <description="When to remind.">
          an array of a \`$ref\`: string[] <description="When to remind.">
          an enum: enum NoteRemindAt <description="When to remind.">
          an \`enum\` with no \`type\`: enum NoteRemindAt <description="When to remind.">
          a \`const\`: "soon" <description="When to remind.">
          a \`oneOf\`: (string | integer) <description="When to remind.">
          an \`anyOf\`: (string | integer) <description="When to remind.">
          a \`oneOf\` of one \`$ref\`: (model Owner) <description="When to remind.">
          a nullable union: nullable<model Owner> { name } <description="When to remind.">
          a wrapper around a \`type\`: string(date-time) <description="When to remind.">
          a wrapper around a wrapper: string(date-time) <description="When to remind.">
          a documented wrapper: string(date-time) <description="When to remind.">
          an object: model NoteRemindAt { at } "When to remind." <description="When to remind.">
          \`properties\` with no \`type\`: model NoteRemindAt { at } "When to remind." <description="When to remind.">
          a bare \`object\`: map<unknown> <description="When to remind.">
          a map: map<string> <description="When to remind.">"
        `);
      },
      SLOW,
    );

    it(
      'reads it so wherever the `$ref` stands among the members, and however many there are',
      async () => {
        const limit = { maxLength: 40 };
        const layouts: ReadonlyArray<readonly [string, (t: Schema, a: Schema, b: Schema) => Schema[]]> = [
          ['[T, A, B]', (t, a, b) => [t, a, b]],
          ['[A, B, T]', (t, a, b) => [a, b, t]],
          ['[A, T, B]', (t, a, b) => [a, t, b]],
          ['[T, A, A]', (t, a) => [t, a, a]],
          ['[T, A, B, A, B]', (t, a, b) => [t, a, b, a, b]],
          ['[T, A, own text]', (t, a) => [t, a, { description: 'Own.' }]],
          ['[own text, A, T]', (t, a) => [{ description: 'Own.' }, a, t]],
          ['[T, A, B, deprecated]', (t, a, b) => [t, a, b, { deprecated: true }]],
          ['[T, A, a typed `$ref`]', (t, a) => [t, a, ref('Text')]],
          ['[T, { allOf: [A] }]', (t, a) => [t, { allOf: [a] }]],
          ['[T, { allOf: [A, B] }]', (t, a, b) => [t, { allOf: [a, b] }]],
          ['[{ allOf: [T, A] }]', (t, a) => [{ allOf: [t, a] }]],
          ['[{ allOf: [T] }, { allOf: [A] }]', (t, a) => [{ allOf: [t] }, { allOf: [a] }]],
          ['[{ allOf: [{ allOf: [A] }] }, T]', (t, a) => [{ allOf: [{ allOf: [a] }] }, t]],
        ];
        const lines: string[] = [];
        for (const typing of FEW_TYPINGS) {
          for (const [name, layout] of layouts) {
            const t = typing.member(openapi);
            const spec = await expectOneIr(
              noteDoc(openapi, { allOf: layout(t, When, ref('Limit')) }),
              noteDoc(openapi, { allOf: layout(t, when, limit) }),
              `${typing.label}: ${name}`,
            );
            if (typing === A_STRING) lines.push(`${name}: ${remindAtLine(spec)}`);
          }
        }
        // `[T, A, B]` was the model with no fields two `$ref`s are (#715), `NoteRemindAt {}`, and `[{ allOf: [T, A] }]`
        // and each row with one `$ref` `unknown`. Beside a typed `$ref` the `allOf` is the reference to `Text`, as
        // it was, now with the `format` and the text.
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "[T, A, B]: string(date-time) <description="When to remind." constraints={"maxLength":40}>
          [A, B, T]: string(date-time) <description="When to remind." constraints={"maxLength":40}>
          [A, T, B]: string(date-time) <description="When to remind." constraints={"maxLength":40}>
          [T, A, A]: string(date-time) <description="When to remind.">
          [T, A, B, A, B]: string(date-time) <description="When to remind." constraints={"maxLength":40}>
          [T, A, own text]: string(date-time) <description="When to remind.">
          [own text, A, T]: string(date-time) <description="Own.">
          [T, A, B, deprecated]: string(date-time) <description="When to remind." deprecated=true constraints={"maxLength":40}>
          [T, A, a typed \`$ref\`]: string(date-time) <description="When to remind.">
          [T, { allOf: [A] }]: string(date-time) <description="When to remind.">
          [T, { allOf: [A, B] }]: string(date-time) <description="When to remind." constraints={"maxLength":40}>
          [{ allOf: [T, A] }]: string(date-time)
          [{ allOf: [T] }, { allOf: [A] }]: string(date-time) <description="When to remind.">
          [{ allOf: [{ allOf: [A] }] }, T]: string(date-time) <description="When to remind.">"
        `);
      },
      SLOW,
    );

    it(
      'reads it so at every site an `allOf` is written at',
      async () => {
        const note = (remindAt: unknown): Doc => ({ type: 'object', properties: { remindAt } });
        const sites: ReadonlyArray<readonly [string, (schema: Doc) => { schemas?: Doc; paths?: Doc }]> = [
          ['a property', (schema) => ({ schemas: { Note: note(schema) } })],
          ['array items', (schema) => ({ schemas: { Note: note({ type: 'array', items: schema }) } })],
          ['map values', (schema) => ({ schemas: { Note: note({ type: 'object', additionalProperties: schema }) } })],
          ['a union variant', (schema) => ({ schemas: { Note: note({ oneOf: [schema, { type: 'boolean' }] }) } })],
          ['a component', (schema) => ({ schemas: { Stamp: schema, Note: note(ref('Stamp')) } })],
          [
            'a property redeclared across the members of the model',
            (schema) => ({
              schemas: {
                Note: {
                  allOf: [
                    { type: 'object', properties: { remindAt: schema } },
                    { type: 'object', properties: { remindAt: { description: 'Redeclared.' } } },
                  ],
                },
              },
            }),
          ],
          [
            'a query parameter',
            (schema) => ({
              paths: {
                '/stamps': {
                  get: {
                    operationId: 'listStamps',
                    parameters: [{ name: 'at', in: 'query', schema }],
                    responses: { '204': { description: 'No Content' } },
                  },
                },
              },
            }),
          ],
          [
            'a request body',
            (schema) => ({
              paths: {
                '/stamps': {
                  post: {
                    operationId: 'createStamp',
                    requestBody: { required: true, ...json(schema) },
                    responses: { '204': { description: 'No Content' } },
                  },
                },
              },
            }),
          ],
          [
            'a response body',
            (schema) => ({
              paths: {
                '/stamps': {
                  get: { operationId: 'getStamp', responses: { '200': { description: 'OK', ...json(schema) } } },
                },
              },
            }),
          ],
          [
            'a response header',
            (schema) => ({
              paths: {
                '/stamps': {
                  get: {
                    operationId: 'getStamp',
                    responses: { '200': { description: 'OK', headers: { 'X-At': { schema } }, ...json(ref('Note')) } },
                  },
                },
              },
            }),
          ],
        ];
        const typings = ['a `string`', 'an enum', 'an object'].map(typingOf);
        const lines: string[] = [];
        for (const [site, at] of sites) {
          for (const typing of typings) {
            for (const annotating of typing === A_STRING ? FEW_ANNOTATIONS : [issue]) {
              for (const [order, layout] of BOTH_ORDERS) {
                const label = `${site}: ${typing.label}, ${annotating.label}, ${order}`;
                const spec = await expectOneIr(...twins(openapi, typing, annotating, layout, at), label);
                if (typing !== A_STRING || annotating !== issue || order !== 'the member first') continue;
                const [operation] = spec.services.flatMap((service) => service.operations).slice(1);
                const field = fieldOf(spec, 'Note', 'remindAt');
                const parameter = operation?.queryParams[0];
                const header = operation?.responseHeaders?.[0];
                const body = operation?.requestBody ?? (header ? undefined : operation?.response);
                const read = parameter
                  ? `${show(parameter.type)}${carried(parameter)}`
                  : header
                    ? `${show(header.type)}${carried(header as unknown as Field)}`
                    : body
                      ? show(body)
                      : `${show(field?.type)}${carried(field)}`;
                lines.push(`${site}: ${read}`);
              }
            }
          }
        }
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "a property: string(date-time) <description="When to remind.">
          array items: string(date-time)[]
          map values: map<string(date-time)>
          a union variant: (string(date-time) | boolean)
          a component: string(date-time) <description="When to remind.">
          a property redeclared across the members of the model: string(date-time) <description="Redeclared.">
          a query parameter: string(date-time) <description="When to remind.">
          a request body: string(date-time)
          a response body: string(date-time)
          a response header: string(date-time)"
        `);
      },
      SLOW,
    );

    it(
      'reads it so whether the component is declared before or after the schema that names it',
      async () => {
        for (const typing of [A_STRING, typingOf('an object')]) {
          for (const annotating of ANNOTATIONS) {
            const [, layout] = BOTH_ORDERS[0]!;
            const first = (members: readonly Schema[]) => ({
              openapi,
              info: { title: 'Repro', version: '1.0.0' },
              paths: {
                '/notes': {
                  post: {
                    operationId: 'createNote',
                    requestBody: { required: true, ...json(ref('Note')) },
                    responses: { '204': { description: 'No Content' } },
                  },
                },
              },
              // The annotating component first, then the schemas that name it.
              components: {
                schemas: {
                  ...annotating.components,
                  Text: string,
                  Owner: { type: 'object', properties: { name: string } },
                  Note: {
                    type: 'object',
                    properties: { remindAt: { allOf: layout(typing.member(openapi), members) } },
                  },
                },
              },
            });
            const label = `${typing.label}, ${annotating.label}`;
            const spec = await expectOneIr(first([annotating.byRef]), first(annotating.inline), label);
            // And one reading with the component declared last.
            const last = await parse(twins(openapi, typing, annotating, layout)[0]);
            expect(fieldOf(spec, 'Note', 'remindAt'), label).toEqual(fieldOf(last, 'Note', 'remindAt'));
          }
        }
      },
      SLOW,
    );

    it(
      'keeps what the member writes itself, and conjoins the limits, as with the keywords inline',
      async () => {
        const annotating = annotation('every keyword', {
          description: 'The component’s text.',
          format: 'date-time',
          maxLength: 40,
          minLength: 2,
          default: 'now',
          example: 'then',
          deprecated: true,
        });
        const rows: ReadonlyArray<readonly [string, Typing]> = [
          ['a member that writes none of them', A_STRING],
          [
            'a member that writes its own text and a stricter limit',
            { label: 'own', member: () => ({ type: 'string', description: 'The member’s text.', maxLength: 3 }) },
          ],
          [
            'a member that writes the same `format`',
            { label: 'same', member: () => ({ type: 'string', format: 'date-time' }) },
          ],
          [
            'a member that writes another `format`',
            { label: 'other', member: () => ({ type: 'string', format: 'uuid' }) },
          ],
          [
            'a member that writes its own `default` and `example`',
            { label: 'own default', member: () => ({ type: 'string', default: 'never', example: 'soon' }) },
          ],
        ];
        const lines: string[] = [];
        for (const [label, typing] of rows) {
          for (const [order, layout] of BOTH_ORDERS) {
            const spec = await expectOneIr(...twins(openapi, typing, annotating, layout), `${label}, ${order}`);
            lines.push(`${label}, ${order}: ${remindAtLine(spec)}`);
          }
        }
        // As with the keywords written inline (`allOfWrapperLayer`, `extractConstraints`, #745): the component's
        // text, `default`, `example` and flag are the wrapper layer's, which the field reads before the typing
        // member's own; the stricter limit wins; and a `format` beside the `type` is never replaced.
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "a member that writes none of them, the member first: string(date-time) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>
          a member that writes none of them, the \`$ref\` first: string(date-time) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>
          a member that writes its own text and a stricter limit, the member first: string(date-time) <description="The component’s text." deprecated=true default="now" example="then" constraints={"maxLength":3,"minLength":2}>
          a member that writes its own text and a stricter limit, the \`$ref\` first: string(date-time) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":3}>
          a member that writes the same \`format\`, the member first: string(date-time) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>
          a member that writes the same \`format\`, the \`$ref\` first: string(date-time) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>
          a member that writes another \`format\`, the member first: string(uuid) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>
          a member that writes another \`format\`, the \`$ref\` first: string(uuid) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>
          a member that writes its own \`default\` and \`example\`, the member first: string(date-time) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>
          a member that writes its own \`default\` and \`example\`, the \`$ref\` first: string(date-time) <description="The component’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>"
        `);
        // A text the schema writes beside its `allOf` comes before the component's, as before a member's.
        expect(
          await table(openapi, [
            [
              'the schema’s own text',
              { description: 'The schema’s text.', allOf: [string, annotating.byRef] },
              annotating.components,
            ],
            ['the same, inline', { description: 'The schema’s text.', allOf: [string, ...annotating.inline] }],
          ]),
        ).toMatchInlineSnapshot(`
          "the schema’s own text: string(date-time) <description="The schema’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>
          the same, inline: string(date-time) <description="The schema’s text." deprecated=true default="now" example="then" constraints={"minLength":2,"maxLength":40}>"
        `);
      },
      SLOW,
    );

    it('reads what is written beside the `$ref` with it, as beside a typed `$ref` (#731)', async () => {
      // `partsInPlace` reads the keywords a member writes beside its `$ref` (the text, flags, limits and `format` a
      // field reads there) before the component's, on either version; the member that types the `allOf` being
      // written inline changes none of that.
      const sibling = { ...When, description: 'Own text.', maxLength: 5 };
      const spec = await expectOneIr(
        noteDoc(openapi, { allOf: [string, sibling] }),
        noteDoc(openapi, { allOf: [ref('Text'), sibling] }),
      );
      await expectOneIr(
        noteDoc(openapi, { allOf: [string, sibling] }),
        noteDoc(openapi, { allOf: [string, { description: 'Own text.', maxLength: 5 }, when] }),
      );
      expect(remindAtLine(spec)).toMatchInlineSnapshot(
        `"string(date-time) <description="Own text." constraints={"maxLength":5}>"`,
      );
    });

    it('leaves the `$ref` the reference it is where no member says what an instance is (#569)', async () => {
      const limit = { Limits: { minProperties: 1 } };
      const rows: readonly Row[] = [
        // The issue's controls: `alone.json`, `beside-annotation.json` and `bare-ref.json`.
        ['alone', { allOf: [When] }],
        ['beside a `description` of the field’s own', { allOf: [When, { description: 'Own text.' }] }],
        ['the `$ref` itself', When],
        ['beside `deprecated: true`', { allOf: [When, { deprecated: true }] }],
        ['beside a limit', { allOf: [When, { maxLength: 5 }] }],
        ['beside a `format`', { allOf: [When, { format: 'uuid' }] }],
        ['beside `{}`', { allOf: [When, {}] }],
        ['beside `true`', { allOf: [When, true] }],
        ['beside `items` that say nothing', { allOf: [When, { items: {} }] }],
        ['beside a wrapper around a text', { allOf: [When, { allOf: [{ description: 'Own text.' }] }] }],
        ['beside a text on the `allOf`', { description: 'Own text.', allOf: [When] }],
        ['beside a limit on the `allOf`', { maxLength: 5, allOf: [When] }],
        ['beside `nullable: true` on the `allOf`', { nullable: true, allOf: [When] }],
        ['two such `$ref`s', { allOf: [When, ref('Limits')] }, limit],
        ['to `true`, alone', { allOf: [ref('Any')] }],
        ['to `{}`, beside a text', { allOf: [ref('Empty'), { description: 'Own text.' }] }],
        ['under a lone wrapper', { allOf: [{ allOf: [When] }] }],
      ];
      // Each as on the base: `unknown`, the field documenting itself, and two `$ref`s the model with no fields (#715).
      expect(await table(openapi, rows)).toMatchInlineSnapshot(`
        "alone: unknown
        beside a \`description\` of the field’s own: unknown <description="Own text.">
        the \`$ref\` itself: unknown <description="When to remind.">
        beside \`deprecated: true\`: unknown <deprecated=true>
        beside a limit: unknown <constraints={"maxLength":5}>
        beside a \`format\`: unknown
        beside \`{}\`: unknown
        beside \`true\`: unknown
        beside \`items\` that say nothing: unknown
        beside a wrapper around a text: unknown <description="Own text.">
        beside a text on the \`allOf\`: unknown <description="Own text.">
        beside a limit on the \`allOf\`: unknown <constraints={"maxLength":5}>
        beside \`nullable: true\` on the \`allOf\`: unknown
        two such \`$ref\`s: model NoteRemindAt {  }
        to \`true\`, alone: unknown
        to \`{}\`, beside a text: unknown <description="Own text.">
        under a lone wrapper: unknown"
      `);
      // The two spellings are meant to differ here: with the keywords in its place the first row is `unknown` too,
      // but documented, as #569 reads the bare `$ref`.
      expect(await table(openapi, [['alone, the keywords in its place', { allOf: [when] }]])).toMatchInlineSnapshot(
        `"alone, the keywords in its place: unknown <description="When to remind.">"`,
      );
    });

    it('leaves the `$ref` the reference beside what the schema writes beside its `allOf`', async () => {
      // Not asked here (the PR's "Left as is"): a keyword of the schema the `allOf` is written on types the schema
      // only where the `allOf` does not, and a `$ref` member types it. So each is read as before — the reference,
      // `unknown`, or the merge the schema's own `properties` make with it — where the same keywords written in
      // the `$ref`'s place leave the schema typed by its own keyword. The same split the issue describes, one step out.
      const lines: string[] = [];
      for (const [label, beside] of BESIDE) {
        const byRef = remindAtLine(await parse(noteDoc(openapi, { ...beside(openapi), allOf: [When] })));
        const inline = remindAtLine(await parse(noteDoc(openapi, { ...beside(openapi), allOf: [when] })));
        lines.push(`${label}: ${byRef} | ${inline}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a \`type\`: unknown | string(date-time) <description="When to remind.">
        a nullable \`type\`: nullable<unknown> | nullable<string(date-time)> <description="When to remind.">
        a list of one type: unknown | string(date-time) <description="When to remind.">
        a type list: (string(date-time) | integer(date-time)) | (string(date-time) | integer(date-time)) <description="When to remind.">
        an array: unknown | string[] <description="When to remind.">
        an enum: unknown | enum NoteRemindAt <description="When to remind.">
        a \`const\`: unknown | "soon" <description="When to remind.">
        a \`oneOf\`: unknown | (string | integer) <description="When to remind.">
        an object: model NoteRemindAt { at } | model NoteRemindAt { at } <description="When to remind.">
        \`properties\` with no \`type\`: model NoteRemindAt { at } | model NoteRemindAt { at } <description="When to remind.">
        a bare \`object\`: unknown | map<unknown> <description="When to remind.">
        a map: unknown | map<string> <description="When to remind.">"
      `);
      // A lone bare `allOf` is the member the `allOf` is read as (#675), with or without a `$ref` under it, and
      // a map whose values are a `$ref` to `true` (#767) is a keyword beside the `allOf` like any other.
      expect(
        await table(openapi, [
          ['a `type`, the `$ref` under a lone wrapper', { type: 'string', allOf: [{ allOf: [When] }] }],
          ['a `type`, the keywords under a lone wrapper', { type: 'string', allOf: [{ allOf: [when] }] }],
          [
            'a map of any values, by a `$ref` to `true`',
            { type: 'object', additionalProperties: ref('Any'), allOf: [When] },
          ],
        ]),
      ).toMatchInlineSnapshot(`
        "a \`type\`, the \`$ref\` under a lone wrapper: unknown
        a \`type\`, the keywords under a lone wrapper: unknown
        a map of any values, by a \`$ref\` to \`true\`: unknown"
      `);
    });

    it('leaves a `$ref` to a component that says what an instance is the second `$ref` it is (#731)', async () => {
      const typed = { Stamp: { type: 'string', format: 'date-time', description: 'When to remind.' } };
      expect(
        await table(openapi, [
          // The issue's `two-refs.json`: both members `$ref`s, as #739 reads them.
          ['a typed `$ref` and the `$ref`', { allOf: [ref('Text'), When] }],
          ['a `$ref` to a component that annotates and types, alone', { allOf: [ref('Stamp')] }, typed],
          ['the same beside an inline `type`', { allOf: [string, ref('Stamp')] }, typed],
          ['the same beside a `type` on the `allOf`', { type: 'string', allOf: [ref('Stamp')] }, typed],
          ['the same beside an inline object', { allOf: [object, ref('Stamp')] }, typed],
          ['a `$ref` to a model beside an inline `type`', { allOf: [string, ref('Owner')] }],
          ['a `$ref` to a model beside a `type` on the `allOf`', { type: 'object', allOf: [ref('Owner')] }],
          ['a `$ref` to an enum beside a `type` on the `allOf`', { type: 'string', allOf: [ref('Kind')] }],
        ]),
      ).toMatchInlineSnapshot(`
        "a typed \`$ref\` and the \`$ref\`: string(date-time) <description="When to remind.">
        a \`$ref\` to a component that annotates and types, alone: string(date-time)
        the same beside an inline \`type\`: string(date-time)
        the same beside a \`type\` on the \`allOf\`: string(date-time)
        the same beside an inline object: model NoteRemindAt { at }
        a \`$ref\` to a model beside an inline \`type\`: model Owner { name }
        a \`$ref\` to a model beside a \`type\` on the \`allOf\`: model Owner { name }
        a \`$ref\` to an enum beside a \`type\` on the \`allOf\`: enum Kind"
      `);
    });

    it('reads it beside a type in the values of a map, a `$ref` to `true` included (#767)', async () => {
      // Where the two readings meet: the values an `allOf` of a type and a `$ref` to `true`.
      const spec = await expectOneIr(
        noteDoc(openapi, { type: 'object', additionalProperties: { allOf: [string, ref('Any')] } }),
        noteDoc(openapi, { type: 'object', additionalProperties: { allOf: [string, true] } }),
      );
      // It was `map<unknown>`.
      expect(remindAtLine(spec)).toMatchInlineSnapshot(`"map<string>"`);
    });
  });

  describe('the one predicate', () => {
    const at = (name: string): SchemaObject => ({ $ref: `#/components/schemas/${name}` });
    const components: Record<string, SchemaObject> = {
      Text: { type: 'string' },
      When: { format: 'date-time', description: 'When to remind.' },
      Limit: { maxLength: 40 },
      Wrapped: { allOf: [at('When')] },
      Owner: { type: 'object', properties: { name: { type: 'string' } } },
    };
    const members = (list: SchemaObject[]) => splicedAllOfMembers(list, components).members;

    it('`splicedAllOfMembers` reads the `$ref` in place beside a member that says what an instance is', () => {
      const text: SchemaObject = { type: 'string' };
      // Beside a `$ref` to a schema that says so (#731), and beside the same schema written inline.
      expect(members([at('Text'), at('When')])).toEqual([at('Text'), components.When]);
      expect(members([text, at('When')])).toEqual([text, components.When]);
      expect(members([at('When'), text])).toEqual([components.When, text]);
      expect(members([text, at('When'), at('Limit')])).toEqual([text, components.When, components.Limit]);
      // The member that stands in place is the document's own component, not a copy of it.
      expect(members([text, at('When')])[1]).toBe(components.When);
      // Beside every kind of member `saysWhatInstanceIs` answers for.
      for (const typing of [
        { type: 'array', items: { type: 'string' } },
        { items: { type: 'string' } },
        { enum: ['a', 'b'] },
        { const: 'a' },
        { type: 'null' },
        { properties: { at: { type: 'string' } } },
        { additionalProperties: { type: 'string' } },
        { oneOf: [{ type: 'string' }, { type: 'integer' }] },
        { anyOf: [at('Owner')] },
        { allOf: [{ type: 'string' }] },
        { allOf: [{ allOf: [at('Text')] }] },
      ] as SchemaObject[]) {
        expect(saysWhatInstanceIs(typing, components), JSON.stringify(typing)).toBe(true);
        expect(members([typing, at('When')])[1], JSON.stringify(typing)).toBe(components.When);
      }
    });

    it('leaves the members as written where none says what an instance is', () => {
      for (const annotating of [
        { description: 'Own.' },
        { deprecated: true },
        { maxLength: 5 },
        { format: 'uuid' },
        { items: {} },
        { nullable: true },
        { required: ['at'] },
        { not: { type: 'null' } },
        { anyOf: [{ required: ['at'] }, { maxProperties: 1 }] },
        {},
      ] as SchemaObject[]) {
        const label = JSON.stringify(annotating);
        expect(saysWhatInstanceIs(annotating, components), label).toBe(false);
        const beside = [at('When'), annotating];
        expect(members(beside), label).toBe(beside);
        expect(readInlineAllOf(beside, undefined, components), label).toBe('reference');
      }
      // A wrapper around annotations says nothing either: beside the `$ref` it is opened as before (#675), the
      // `$ref` left the member that types the `allOf`.
      const wrapper: SchemaObject = { allOf: [{ description: 'Own.' }] };
      expect(saysWhatInstanceIs(wrapper, components)).toBe(false);
      expect(members([at('When'), wrapper])).toEqual([at('When'), { description: 'Own.' }]);
      // A value that is no Schema Object says nothing (`null` written as a member is read by no reader of one).
      for (const value of [true, false, 5, 'text', []] as unknown as SchemaObject[]) {
        const beside = [at('When'), value];
        expect(members(beside), JSON.stringify(value)).toBe(beside);
      }
      // A lone wrapper stays the member the `allOf` is read as, as written.
      const lone = [{ allOf: [at('When')] }] as SchemaObject[];
      expect(members(lone)).toBe(lone);
    });

    it('asks the members alone, never the schema the `allOf` is written on', () => {
      // What the schema writes beside its `allOf` is not asked: the `$ref` stays the reference, as before.
      const alone = [at('When')];
      for (const beside of [
        { type: 'string' },
        { type: ['string', 'null'] },
        { enum: ['a', 'b'] },
        { items: { type: 'string' } },
        { additionalProperties: { type: 'string' } },
        { oneOf: [{ type: 'string' }, { type: 'integer' }] },
        { properties: { at: { type: 'string' } } },
      ] as SchemaObject[]) {
        expect(readInlineAllOf(alone, beside, components), JSON.stringify(beside)).toBe('reference');
      }
    });

    it('asks an `allOf` the readers cannot read as written what it was asked before', () => {
      // A keyword that holds another kind of value, at any depth, was never read beside the `$ref` that was the
      // reference; read as the member that types the `allOf` it would fail a document that parsed.
      for (const unreadable of [
        { enum: 5 },
        { items: null },
        { type: 'string', enum: 'a' },
        { type: 'string', required: 'at' },
        { type: 'object', properties: { at: null } },
        { type: 'string', allOf: 'x' },
        { type: 'string', oneOf: [null] },
      ] as unknown as SchemaObject[]) {
        const label = JSON.stringify(unreadable);
        // As a member beside the `$ref`, and beside a member that says what an instance is.
        const beside = [unreadable, at('When')];
        expect(members(beside), label).toBe(beside);
        const third = [{ type: 'string' }, at('When'), unreadable] as SchemaObject[];
        expect(members(third), label).toBe(third);
        // A `$ref` to a schema that says what an instance is still counts beside it, as it did (#731).
        expect(members([at('Text'), at('When'), unreadable]), label).toEqual([at('Text'), components.When, unreadable]);
      }
      // The schema the `allOf` is written on is handed in for that one question: an `allOf` written on a schema
      // the readers cannot read, or beside a `$ref` (beside which nothing is read, #618), is read as it was.
      const typed = [{ type: 'string' }, at('When')] as SchemaObject[];
      for (const owner of [
        { required: 5 },
        { properties: 'x' },
        { enum: 5 },
        { $ref: '#/components/schemas/Text' },
        { $ref: false },
      ] as unknown as SchemaObject[]) {
        expect(splicedAllOfMembers(typed, components, owner).members, JSON.stringify(owner)).toBe(typed);
      }
      // What a readable schema writes there changes nothing: the member types the `allOf`, whatever stands beside it.
      for (const owner of [{ description: 'Own.' }, { required: ['at'] }, { type: 'string' }] as SchemaObject[]) {
        expect(splicedAllOfMembers(typed, components, owner).members, JSON.stringify(owner)).toEqual([
          typed[0],
          components.When,
        ]);
      }
    });

    it('`readInlineAllOf` reads the `allOf` by the member that types it, whichever way that member is written', () => {
      const read = (list: SchemaObject[], wrapper?: SchemaObject) => readInlineAllOf(list, wrapper, components);
      expect(read([at('Text'), at('When')])).toBe('reference');
      expect(read([{ type: 'string' }, at('When')])).toBe('unwrapped');
      expect(read([at('When'), { type: 'string' }])).toBe('unwrapped');
      expect(read([{ type: 'string' }, at('When'), at('Limit')])).toBe('unwrapped');
      expect(read([{ oneOf: [{ type: 'string' }, { type: 'integer' }] }, at('When')])).toBe('unwrapped');
      expect(read([{ type: 'object', properties: { at: { type: 'string' } } }, at('When')])).toBe('merged');
      // A typed `$ref` beside the inline type is the reference the `allOf` is read as, as it was.
      expect(read([{ type: 'string' }, at('When'), at('Owner')])).toBe('reference');
      expect(read([{ type: 'string' }, at('Owner')])).toBe('reference');
      // No member says what an instance is: the reference, and two the merge two `$ref`s are (#569, #715).
      expect(read([at('When')])).toBe('reference');
      expect(read([at('When'), { description: 'Own.' }])).toBe('reference');
      expect(read([at('When'), at('Limit')])).toBe('merged');
    });

    it('answers alike for the document’s own components, where no map is handed in', () => {
      within(components, () => {
        const text: SchemaObject = { type: 'string' };
        expect(splicedAllOfMembers([text, at('When')]).members).toEqual([text, components.When]);
        expect(readInlineAllOf([text, at('When')])).toBe('unwrapped');
        expect(readInlineAllOf([at('When')])).toBe('reference');
        expect(readInlineAllOf([at('When')], text)).toBe('reference');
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
    const schemas = { Self: { allOf: [ref('Self')] }, Never: false };
    /** Each position the change reads, or reads a `$ref` beside. `Ann` is the annotating component. */
    const positions: ReadonlyArray<readonly [string, (value: unknown) => { remindAt: unknown; Ann?: unknown }]> = [
      ['the member beside the `$ref`', (value) => ({ remindAt: { allOf: [value, When] } })],
      ['the member after the `$ref`', (value) => ({ remindAt: { allOf: [When, value] } })],
      ['a third member, beside an inline `type`', (value) => ({ remindAt: { allOf: [string, When, value] } })],
      ['a third member, beside an inline object', (value) => ({ remindAt: { allOf: [object, When, value] } })],
      [
        'a member of a wrapper beside an inline `type`',
        (value) => ({ remindAt: { allOf: [string, { allOf: [When, value] }] } }),
      ],
      [
        'the `allOf` of a wrapper beside an inline `type`',
        (value) => ({ remindAt: { allOf: [string, When, { allOf: value }] } }),
      ],
      ['the `type` of the member', (value) => ({ remindAt: { allOf: [{ type: value }, When] } })],
      ['the `items` of the member', (value) => ({ remindAt: { allOf: [{ items: value }, When] } })],
      ['the `enum` of the member', (value) => ({ remindAt: { allOf: [{ enum: value }, When] } })],
      ['the `properties` of the member', (value) => ({ remindAt: { allOf: [{ properties: value }, When] } })],
      ['the `oneOf` of the member', (value) => ({ remindAt: { allOf: [{ oneOf: value }, When] } })],
      ['the `allOf` of the member', (value) => ({ remindAt: { allOf: [{ allOf: value }, When] } })],
      [
        'the `additionalProperties` of the member',
        (value) => ({ remindAt: { allOf: [{ additionalProperties: value }, When] } }),
      ],
      [
        'the `type` of the schema, beside the members',
        (value) => ({ remindAt: { type: value, allOf: [string, When] } }),
      ],
      [
        'the `items` of the schema, beside the members',
        (value) => ({ remindAt: { items: value, allOf: [string, When] } }),
      ],
      [
        'the `enum` of the schema, beside the members',
        (value) => ({ remindAt: { enum: value, allOf: [string, When] } }),
      ],
      [
        'the `properties` of the schema, beside the members',
        (value) => ({ remindAt: { properties: value, allOf: [object, When] } }),
      ],
      [
        'the `oneOf` of the schema, beside the members',
        (value) => ({ remindAt: { oneOf: value, allOf: [string, When] } }),
      ],
      [
        'the `required` of the schema, beside the members',
        (value) => ({ remindAt: { required: value, allOf: [object, When] } }),
      ],
      [
        'the component, beside an inline `type`',
        (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: value }),
      ],
      [
        'the component, beside an inline object',
        (value) => ({ remindAt: { allOf: [object, ref('Ann')] }, Ann: value }),
      ],
      [
        'a member of the component’s `allOf`',
        (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: { allOf: [value] } }),
      ],
      ['the component’s `allOf`', (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: { allOf: value } })],
      [
        'the component’s `description`',
        (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: { description: value } }),
      ],
      ['the component’s `format`', (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: { format: value } })],
      [
        'the component’s `maxLength`',
        (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: { maxLength: value } }),
      ],
      [
        'the component’s `required`',
        (value) => ({ remindAt: { allOf: [object, ref('Ann')] }, Ann: { required: value } }),
      ],
      ['the component’s `not`', (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: { not: value } })],
      ['the component’s `items`', (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: { items: value } })],
      [
        'the component’s `default`',
        (value) => ({ remindAt: { allOf: [string, ref('Ann')] }, Ann: { default: value } }),
      ],
    ];

    it(
      'with any value where the change reads one, or reads a `$ref` beside one',
      async () => {
        const lines: string[] = [];
        for (const [position, at_] of positions) {
          /** The kinds of value by what `Note.remindAt` is with one there. */
          const outcomes = new Map<string, string[]>();
          for (const [kind, value] of kinds) {
            const { remindAt, Ann } = at_(value);
            const doc = noteDoc('3.1.0', remindAt, { ...schemas, ...(Ann !== undefined && { Ann }) });
            const spec = await parse(doc).catch((error: Error) => error);
            const outcome = spec instanceof Error ? 'fails' : show(fieldOf(spec, 'Note', 'remindAt')?.type);
            outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), kind]);
          }
          lines.push(`${position}:`, ...[...outcomes].map(([outcome, among]) => `  ${outcome}: ${among.join(', ')}`));
        }
        // `fails` is a document that failed before too (checked against the base row by row, on both versions).
        // Every other row parsed before and parses now. Where the component is `{ type: 'null' }`
        // beside an inline `type`, the reference is the bare `Ann` (#785: `nullable<Ann>`; `null`
        // fails the `type` the other member writes).
        expect(lines.join('\n')).toMatchInlineSnapshot(`
          "the member beside the \`$ref\`:
            unknown: true, false, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number
            fails: null, a \`$ref\` to nothing
            model Self: a component that composes itself
            model NoteRemindAt: a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
          the member after the \`$ref\`:
            unknown: true, false, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number
            fails: null, a \`$ref\` to nothing
            model Self: a component that composes itself
            model NoteRemindAt: a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
          a third member, beside an inline \`type\`:
            string(date-time): true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: null, a \`$ref\` to nothing
            unknown: \`{ type: "null" }\`, a \`$ref\` that is a number
            model Self: a component that composes itself
          a third member, beside an inline object:
            model NoteRemindAt: true, false, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: null, a \`$ref\` to nothing
          a member of a wrapper beside an inline \`type\`:
            string(date-time): true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: null, a \`$ref\` to nothing
            unknown: \`{ type: "null" }\`, a \`$ref\` that is a number
            model Self: a component that composes itself
          the \`allOf\` of a wrapper beside an inline \`type\`:
            fails: true, false, a number, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            string: null, a string
            string(date-time): an empty list
          the \`type\` of the member:
            unknown: true, false, null, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            nullable<unknown>: an empty list
            fails: a \`$ref\` to nothing
          the \`items\` of the member:
            unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}
            unknown[]: \`{ type: "null" }\`, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: a \`$ref\` to nothing
            model Self[]: a component that composes itself
          the \`enum\` of the member:
            unknown: true, false, null, a number, a string, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            enum NoteRemindAt: an empty list
            nullable<unknown>: a list of \`null\`
            fails: a \`$ref\` to nothing
          the \`properties\` of the member:
            model NoteRemindAt: true, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            unknown: false
            fails: null, a \`$ref\` to nothing
          the \`oneOf\` of the member:
            fails: true, false, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            unknown: null, an empty list
          the \`allOf\` of the member:
            fails: true, false, a number, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            unknown: null, a string, an empty list
          the \`additionalProperties\` of the member:
            unknown: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: a \`$ref\` to nothing
          the \`type\` of the schema, beside the members:
            string(date-time): true, false, null, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            nullable<unknown>: an empty list
            fails: a \`$ref\` to nothing
          the \`items\` of the schema, beside the members:
            string(date-time): true, false, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            unknown: null
            fails: a \`$ref\` to nothing
          the \`enum\` of the schema, beside the members:
            unknown: true, false, null, a number, a string, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            string(date-time): an empty list, a list of \`null\`
            fails: a \`$ref\` to nothing
          the \`properties\` of the schema, beside the members:
            model NoteRemindAt: true, false, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: null, a \`$ref\` to nothing
          the \`oneOf\` of the schema, beside the members:
            fails: true, false, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            unknown: null
            string(date-time): an empty list
          the \`required\` of the schema, beside the members:
            fails: true, a number, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`true\`
            model NoteRemindAt: false, null, a string, an empty list, a list of \`null\`, a \`$ref\` to \`false\`
          the component, beside an inline \`type\`:
            string: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: null, a \`$ref\` to nothing
            model Ann: \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself
          the component, beside an inline object:
            model NoteRemindAt: true, false, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: null, a \`$ref\` to nothing
          a member of the component’s \`allOf\`:
            string: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: null, a \`$ref\` to nothing
            model Ann: \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself
          the component’s \`allOf\`:
            fails: true, false, null, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            string: an empty list
          the component’s \`description\`:
            string: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: a \`$ref\` to nothing
          the component’s \`format\`:
            string: true, false, null, a number, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            string(text): a string
            fails: a \`$ref\` to nothing
          the component’s \`maxLength\`:
            string: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: a \`$ref\` to nothing
          the component’s \`required\`:
            fails: true, a number, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`true\`
            model NoteRemindAt: false, null, a string, an empty list, a list of \`null\`, a \`$ref\` to \`false\`
          the component’s \`not\`:
            string: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            fails: a \`$ref\` to nothing
          the component’s \`items\`:
            string: true, false, a number, a string, an empty list, a list of \`null\`, {}
            fails: null, a \`$ref\` to nothing
            unknown[]: \`{ type: "null" }\`, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
            model Self[]: a component that composes itself
          the component’s \`default\`:
            string: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`"
        `);
      },
      SLOW,
    );
  });
});
