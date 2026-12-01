import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import { isDeclaredProperty, namedSchema, type SchemaObject } from '../../src/parser/schemas.js';
import { mapValueSchema } from '../../src/parser/inline-models.js';
import { pointerSteps } from '../../src/parser/schema-pointers.js';
import type { ApiSpec, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #767: `additionalProperties` written as a `$ref` to a component
 * that is `true` or `{}` was read as a `$ref`, an object with a key: beside
 * `properties` it gave a component the catch-all field
 * `additionalProperties: map<unknown>`, and beside `patternProperties` it
 * was the schema the map's values were typed from, where `true` and `{}`
 * written inline give no such field, `true` leaves the values to the first
 * pattern and `{}` types them `unknown`. The inline and the `$ref` spelling
 * of one schema gave two models, and `oagen diff` between them reported a
 * field added and a type changed. The three readers that decide from what
 * `additionalProperties` says (`extractModel`, `mapValueSchema` and the
 * JSON Pointer walk that mirrors both) now read a `$ref` there as the
 * schema it names (`namedSchema`, the walk #746's `isDeclaredProperty`
 * answers from) and then decide as they decide for that schema written in
 * its place. A keyword written beside the `$ref` is read by the document's
 * version: with the `$ref` in an OAS 3.1 document, where such a `$ref` is a
 * schema with a keyword and stays the reference it was, and not at all in
 * an OAS 3.0 one (review of #777).
 */

/** One directory for every document this file writes, each under a name of its own. */
let root: string | undefined;
let documents = 0;
afterAll(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
}, 60_000);

let warn: MockInstance;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

type Doc = Record<string, unknown>;

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  root ??= await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-767-'));
  const file = path.join(root, `${documents++}-${name}`);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** What a document parses to, with the warnings the parse printed. */
interface Reading {
  spec: ApiSpec;
  warnings: string[];
}
async function read(doc: unknown): Promise<Reading> {
  const before = warn.mock.calls.length;
  const spec = await parseSpec(await writeDoc(doc));
  return { spec, warnings: warn.mock.calls.slice(before).map(([message]) => String(message)) };
}
const parse = async (doc: unknown): Promise<ApiSpec> => (await read(doc)).spec;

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

/** The two documents parse to one IR and `oagen diff` between them exits 0, in either direction. */
async function expectNoDiff(first: unknown, second: unknown, label = ''): Promise<void> {
  const [firstSpec, secondSpec] = [await parse(first), await parse(second)];
  expect(firstSpec, label).toEqual(secondSpec);
  expect(diffSpecs(firstSpec, secondSpec).changes, label).toEqual([]);
  expect(diffSpecs(secondSpec, firstSpec).changes, label).toEqual([]);
  expect(await diffExit(first, second), label).toBe(0);
  expect(await diffExit(second, first), label).toBe(0);
}

/** `value` where a schema goes, as a document may write it. */
const written = (value: unknown): SchemaObject => value as SchemaObject;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const at = (pointer: string) => ({ $ref: `#/components/schemas/${pointer}` });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const string = { type: 'string' };

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];

// ---------------------------------------------------------------------------
// Rendering

const show = (type: TypeRef | undefined): string => {
  if (type === undefined) return 'none';
  switch (type.kind) {
    case 'primitive':
      return type.type;
    case 'array':
      return `${show(type.items)}[]`;
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return JSON.stringify(type.value);
    case 'union':
      return `(${type.variants.map(show).join(' | ')})`;
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'map':
      return `map<${show(type.valueType)}>`;
  }
};

/** The `getPet` operation as every document here writes it, left out of a rendering it says nothing in. */
const PLAIN_OPERATION = 'getPet(path petId: string) -> Pet';

/** One line for a parsed document: its models with their fields, then its operations and webhooks. */
function render(spec: ApiSpec, only?: ReadonlySet<string>): string {
  const models = spec.models
    .filter((model) => !only || only.has(model.name))
    .map((model) => {
      const fields = model.fields.map((field) => `${field.name}${field.required ? '' : '?'}: ${show(field.type)}`);
      const union = model.variants ? ` = ${model.compositionKind}(${model.variants.map(show).join(' | ')})` : '';
      return `${model.name} { ${fields.join(', ')} }${union}`;
    });
  const operations = spec.services
    .flatMap((service) => service.operations)
    .map((op) => {
      const params = [
        ...op.pathParams.map((p) => `path ${p.name}: ${show(p.type)}`),
        ...op.queryParams.map((p) => `query ${p.name}: ${show(p.type)}`),
      ];
      const body = op.requestBody ? ` body ${show(op.requestBody)}` : '';
      const headers = op.responseHeaders?.length
        ? ` headers[${op.responseHeaders.map((h) => `${h.name}: ${show(h.type)}`).join(', ')}]`
        : '';
      const errors = op.errors.length ? ` errors[${op.errors.map((e) => `${e.statusCode}: ${show(e.type)}`)}]` : '';
      const page = op.pagination ? ` paged ${op.pagination.strategy} of ${show(op.pagination.itemType)}` : '';
      return `${op.name}(${params.join(', ')})${body} -> ${show(op.response)}${headers}${errors}${page}`;
    })
    .filter((line) => line !== PLAIN_OPERATION);
  const webhooks = (spec.webhooks ?? []).map((hook) => `webhook ${hook.name} body ${show(hook.requestBody)}`);
  return [...models, ...operations, ...webhooks].join('; ');
}

/** A reading on one line: the document, then each warning without its prefix. */
const line = ({ spec, warnings }: Reading, only?: ReadonlySet<string>): string =>
  [render(spec, only), ...warnings.map((warning) => `!! ${warning.replace('[oagen] Warning: ', '')}`)].join(' ');

/** The model and enum references of the IR that name no model or enum the IR holds. */
function danglingReferences(spec: ApiSpec): string[] {
  const models = new Set(spec.models.map((model) => model.name));
  const enums = new Set(spec.enums.map((entry) => entry.name));
  const dangling = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (typeof value !== 'object' || value === null) return;
    const node = value as { kind?: unknown; name?: unknown };
    if (node.kind === 'model' && typeof node.name === 'string' && !models.has(node.name)) dangling.add(node.name);
    if (node.kind === 'enum' && typeof node.name === 'string' && !enums.has(node.name)) dangling.add(node.name);
    Object.values(value).forEach(walk);
  };
  const { sdk: _sdk, ...rest } = spec;
  walk(rest);
  return [...dangling];
}

// ---------------------------------------------------------------------------
// The positions `additionalProperties` is written at

type Build = (value: unknown) => Doc;

/** `doc` with `schemas` among its `components/schemas`: after its own, or before them (`first`). */
function withSchemas(doc: Doc, schemas: Doc, first = false): Doc {
  const components = doc['components'] as { schemas: Doc };
  const merged = first ? { ...schemas, ...components.schemas } : { ...components.schemas, ...schemas };
  return { ...doc, components: { ...components, schemas: merged } };
}

const object = (properties: Doc, more: Doc = {}) => ({ type: 'object', properties, ...more });
/** `{ id }` with `additionalProperties` beside its `properties`. */
const open = (v: unknown) => object({ id: string }, { additionalProperties: v });
/** A map whose one pattern types its values `string`, with `additionalProperties` beside it. */
const patterned = (v: unknown) => ({ type: 'object', patternProperties: { '^x-': string }, additionalProperties: v });
const patternedTwice = (v: unknown) => ({
  type: 'object',
  patternProperties: { '^x-': string, '^n-': { type: 'integer' } },
  additionalProperties: v,
});
/** A map whose pattern's values are an inline object, which the parser builds a model for. */
const patternedObject = (v: unknown) => ({
  type: 'object',
  patternProperties: { '^x-': object({ label: string }) },
  additionalProperties: v,
});
/** A map with no pattern. */
const plain = (v: unknown) => ({ type: 'object', additionalProperties: v });

/**
 * Every position `additionalProperties` is written at (`written`: each
 * builder writes `value` there) and the sites that name such an
 * `additionalProperties`, or the pattern beside it, by a JSON Pointer
 * (`pointer`): `Pet { name }` and `GET /pets/{petId}` (`getPet`) returning
 * `$ref: Pet`, as the issue's documents are, with what the position needs
 * beside them.
 */
function positions(openapi: Version): Record<'written' | 'pointer', Array<[string, Build]>> {
  const document = (schemas: Doc, response: unknown = json(ref('Pet')), operation: Doc = {}, more: Doc = {}): Doc => ({
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
          responses: { '200': { description: 'OK', ...(response as object) } },
          ...operation,
        },
      },
    },
    ...more,
    components: { schemas },
  });
  const pet = (extra: Doc = {}, more: Doc = {}) => object({ name: string, ...extra }, more);
  const nullVariant = openapi === '3.0.3' ? { enum: [null] } : { type: 'null' };
  const nullableObject = (rest: Doc) =>
    openapi === '3.0.3' ? { type: 'object', nullable: true, ...rest } : { type: ['object', 'null'], ...rest };
  const owner = object({ ownerName: string });
  const tag = object({ label: string });
  const tagOutput = { allOf: [ref('Tag'), { type: 'object', required: ['label'] }] };
  const post = (requestBody: unknown) => ({
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          requestBody,
          responses: { '200': { description: 'OK', ...json(ref('Pet')) } },
        },
      },
    },
  });
  const parameter = (schema: unknown) => ({
    parameters: [
      { name: 'petId', in: 'path', required: true, schema: string },
      { name: 'filter', in: 'query', schema },
    ],
  });
  const webhook = (schema: unknown) => ({
    webhooks: {
      'pet.created': {
        post: { operationId: 'petCreated', requestBody: json(schema), responses: { '200': { description: 'OK' } } },
      },
    },
  });
  const list = { operationId: 'listPets', parameters: [{ name: 'after', in: 'query', schema: string }] };
  const envelope = (v: unknown) =>
    object(
      { data: { type: 'array', items: ref('Pet') }, list_metadata: object({ after: string }) },
      { additionalProperties: v },
    );

  const written_: Array<[string, Build]> = [
    // A component: beside its `properties` it is the catch-all field's schema.
    ['component: beside `properties`', (v) => document({ Pet: pet({}, { additionalProperties: v }) })],
    [
      'component: beside `properties`, no `type`',
      (v) => document({ Pet: { properties: { name: string }, additionalProperties: v } }),
    ],
    [
      'component: nullable, beside `properties`',
      (v) => document({ Pet: nullableObject({ properties: { name: string }, additionalProperties: v }) }),
    ],
    [
      'component: beside empty `properties`',
      (v) => document({ Pet: { type: 'object', properties: {}, additionalProperties: v } }),
    ],
    [
      'component: beside `properties` and `required`',
      (v) => document({ Pet: pet({}, { required: ['name'], additionalProperties: v }) }),
    ],
    [
      'component: beside `properties`, composed by another component',
      (v) =>
        document(
          { Pet: pet({}, { additionalProperties: v }), PetOutput: { allOf: [ref('Pet'), object({ extra: string })] } },
          json(ref('PetOutput')),
        ),
    ],
    [
      'component: beside `properties` and an `allOf`',
      (v) =>
        document({
          Owner: owner,
          Pet: { allOf: [ref('Owner')], properties: { name: string }, additionalProperties: v },
        }),
    ],
    [
      'component: an inline `allOf` member beside `properties`',
      (v) => document({ Owner: owner, Pet: { allOf: [ref('Owner'), pet({}, { additionalProperties: v })] } }),
    ],
    [
      'component: two inline `allOf` members, the other `additionalProperties: true`',
      (v) =>
        document({
          Pet: {
            allOf: [pet({}, { additionalProperties: true }), object({ extra: string }, { additionalProperties: v })],
          },
        }),
    ],
    [
      'component: a `oneOf` variant beside `properties`',
      (v) => document({ Pet: { oneOf: [open(v), object({ other: string })] } }),
    ],
    ['component: a map with a pattern', (v) => document({ Pet: pet({ extra: ref('Extra') }), Extra: patterned(v) })],
    ['component: a map with no pattern', (v) => document({ Pet: pet({ extra: ref('Extra') }), Extra: plain(v) })],
    [
      "component: the issue's `Pet`",
      (v) => document({ Pet: pet({ tags: patterned(v) }, { additionalProperties: v }) }),
    ],
    // A field.
    ['field: an inline object beside `properties`', (v) => document({ Pet: pet({ owner: open(v) }) })],
    ['field: a map with a pattern', (v) => document({ Pet: pet({ tags: patterned(v) }) })],
    ['field: a map with two patterns', (v) => document({ Pet: pet({ tags: patternedTwice(v) }) })],
    ['field: a map with a pattern of inline objects', (v) => document({ Pet: pet({ tags: patternedObject(v) }) })],
    ['field: a map with no pattern', (v) => document({ Pet: pet({ tags: plain(v) }) })],
    [
      'field: `additionalProperties` with no `type`',
      (v) => document({ Pet: pet({ tags: { additionalProperties: v } }) }),
    ],
    [
      'field: a pattern and `additionalProperties` with no `type`',
      (v) => document({ Pet: pet({ tags: { patternProperties: { '^x-': string }, additionalProperties: v } }) }),
    ],
    [
      'field: a nullable map with a pattern',
      (v) =>
        document({
          Pet: pet({ tags: nullableObject({ patternProperties: { '^x-': string }, additionalProperties: v }) }),
        }),
    ],
    [
      'field: a nullable wrapper around a map with a pattern',
      (v) => document({ Pet: pet({ tags: { oneOf: [patterned(v), nullVariant] } }) }),
    ],
    ['field: an `allOf` of one map with a pattern', (v) => document({ Pet: pet({ tags: { allOf: [patterned(v)] } }) })],
    [
      'field: array `items`, a map with a pattern',
      (v) => document({ Pet: pet({ list: { type: 'array', items: patterned(v) } }) }),
    ],
    [
      'field: array `items`, an inline object beside `properties`',
      (v) => document({ Pet: pet({ list: { type: 'array', items: open(v) } }) }),
    ],
    ['field: map values, a map with a pattern', (v) => document({ Pet: pet({ nested: plain(patterned(v)) }) })],
    [
      'field: a union variant, a map with a pattern',
      (v) => document({ Pet: pet({ value: { oneOf: [patterned(v), string] } }) }),
    ],
    [
      'field: a named union variant, a map with a pattern of inline objects',
      (v) => document({ Pet: pet({ either: ref('Either') }), Either: { oneOf: [patternedObject(v), string] } }),
    ],
    [
      'field: an `allOf` of two maps, the other `additionalProperties: true`',
      (v) => document({ Pet: pet({ tags: { allOf: [patterned(true), patterned(v)] } }) }),
    ],
    // Two declarations of one property (#744): the values of each map are the ones it is typed by.
    [
      'two declarations: this map, then a map of `TagOutput`',
      (v) =>
        document(
          {
            Tag: tag,
            TagOutput: tagOutput,
            Pet: pet({ tags: plain(v) }),
            PetOutput: { allOf: [ref('Pet'), object({ tags: plain(ref('TagOutput')) })] },
          },
          json(ref('PetOutput')),
        ),
    ],
    [
      'two declarations: a map of `Tag`, then this map',
      (v) =>
        document(
          {
            Tag: tag,
            TagOutput: tagOutput,
            Pet: pet({ tags: plain(ref('Tag')) }),
            PetOutput: { allOf: [ref('Pet'), object({ tags: plain(v) })] },
          },
          json(ref('PetOutput')),
        ),
    ],
    [
      'two declarations: this map with a pattern, then a map of `TagOutput`',
      (v) =>
        document(
          {
            Tag: tag,
            TagOutput: tagOutput,
            Pet: pet({ tags: patterned(v) }),
            PetOutput: { allOf: [ref('Pet'), object({ tags: plain(ref('TagOutput')) })] },
          },
          json(ref('PetOutput')),
        ),
    ],
    [
      'two declarations: this map twice',
      (v) =>
        document(
          { Pet: pet({ tags: plain(v) }), PetOutput: { allOf: [ref('Pet'), object({ tags: plain(v) })] } },
          json(ref('PetOutput')),
        ),
    ],
    [
      'two declarations: two inline `allOf` members, this map then a map of `Tag`',
      (v) => document({ Tag: tag, Pet: { allOf: [object({ tags: plain(v) }), object({ tags: plain(ref('Tag')) })] } }),
    ],
    // An operation.
    ['response body: inline, beside `properties`', (v) => document({ Pet: pet() }, json(open(v)))],
    ['response body: a map with a pattern', (v) => document({ Pet: pet() }, json(patterned(v)))],
    ['response body: a map with no pattern', (v) => document({ Pet: pet() }, json(plain(v)))],
    [
      '`404` body: a map with a pattern',
      (v) =>
        document({ Pet: pet() }, undefined, {
          responses: {
            '200': { description: 'OK', ...json(ref('Pet')) },
            '404': { description: 'No', ...json(patterned(v)) },
          },
        }),
    ],
    ['request body: inline, beside `properties`', (v) => document({ Pet: pet() }, undefined, {}, post(json(open(v))))],
    ['request body: a map with a pattern', (v) => document({ Pet: pet() }, undefined, {}, post(json(patterned(v))))],
    ['request body: a map with no pattern', (v) => document({ Pet: pet() }, undefined, {}, post(json(plain(v))))],
    ['query parameter: a map with a pattern', (v) => document({ Pet: pet() }, undefined, parameter(patterned(v)))],
    ['query parameter: an object beside `properties`', (v) => document({ Pet: pet() }, undefined, parameter(open(v)))],
    [
      'response header: a map with a pattern',
      (v) => document({ Pet: pet() }, { headers: { 'X-Meta': { schema: patterned(v) } }, ...json(ref('Pet')) }),
    ],
    ['webhook payload: a map with a pattern', (v) => document({ Pet: pet() }, undefined, {}, webhook(patterned(v)))],
    ['webhook payload: beside `properties`', (v) => document({ Pet: pet() }, undefined, {}, webhook(open(v)))],
    ['list envelope: inline, beside `properties`', (v) => document({ Pet: pet() }, json(envelope(v)), list)],
    [
      'list envelope: a component, beside `properties`',
      (v) => document({ Pet: pet(), PetList: envelope(v) }, json(ref('PetList')), list),
    ],
  ];

  const pointer: Array<[string, Build]> = [
    [
      'pointer: to the catch-all, from a response body',
      (v) => document({ Pet: pet(), Box: open(v) }, json(at('Box/additionalProperties'))),
    ],
    [
      'pointer: to the catch-all, from a property',
      (v) => document({ Pet: pet({ again: at('Box/additionalProperties') }), Box: open(v) }),
    ],
    [
      "pointer: to a patterned map's `additionalProperties`, from a response body",
      (v) => document({ Pet: pet({ tags: patterned(v) }) }, json(at('Pet/properties/tags/additionalProperties'))),
    ],
    [
      "pointer: to a patterned map's `additionalProperties`, from a property",
      (v) => document({ Pet: pet({ tags: patterned(v), again: at('Pet/properties/tags/additionalProperties') }) }),
    ],
    [
      "pointer: to a patterned map's pattern, from a response body",
      (v) => document({ Pet: pet({ tags: patterned(v) }) }, json(at('Pet/properties/tags/patternProperties/^x-'))),
    ],
    [
      "pointer: to a patterned map's second pattern, from a response body",
      (v) => document({ Pet: pet({ tags: patternedTwice(v) }) }, json(at('Pet/properties/tags/patternProperties/^n-'))),
    ],
    [
      "pointer: to a plain map's `additionalProperties`, from a response body",
      (v) => document({ Pet: pet({ tags: plain(v) }) }, json(at('Pet/properties/tags/additionalProperties'))),
    ],
    [
      "pointer: to a plain map's `additionalProperties`, from a property",
      (v) => document({ Pet: pet({ tags: plain(v), again: at('Pet/properties/tags/additionalProperties') }) }),
    ],
    [
      "pointer: to a map component's `additionalProperties`, from a response body",
      (v) =>
        document({ Pet: pet({ extra: ref('Extra') }), Extra: patterned(v) }, json(at('Extra/additionalProperties'))),
    ],
  ];

  return { written: written_, pointer };
}

/**
 * The components every document here declares for the schema a `$ref`
 * names (`value`), so the `$ref` spelling and the inline one differ in
 * nothing but what is written as `additionalProperties`: the component, an
 * alias of it, a chain of aliases, a property and an
 * `additionalProperties` written so for a JSON Pointer to name, and a
 * property written as a `$ref` to it; an alias and a property that write
 * a keyword beside their `$ref` to it (`NamedNoted`, `Holder.noted`), and
 * `Note`, a component that only annotates, to hold such a `$ref` to.
 */
const naming = (value: unknown): Doc => ({
  Named: value,
  NamedAlias: ref('Named'),
  N1: ref('Named'),
  N2: ref('N1'),
  N3: ref('N2'),
  N4: ref('N3'),
  N5: ref('N4'),
  NamedNoted: { ...ref('Named'), description: 'Beside.' },
  Note: { description: 'Beside.' },
  Holder: {
    type: 'object',
    properties: {
      held: string,
      direct: value,
      byRef: ref('Named'),
      noted: { ...ref('Named'), description: 'Beside.' },
    },
  },
  Open: { type: 'object', properties: { id: string }, additionalProperties: value },
});

/**
 * Every form of a `$ref` that leads to `Named` with nothing written beside
 * a `$ref` on the way: what is written, and whether the components come
 * first.
 */
const FORMS: ReadonlyArray<readonly [label: string, written: unknown, first?: boolean]> = [
  ['a `$ref` to the component', ref('Named')],
  ['the same, the components written first', ref('Named'), true],
  ['a `$ref` to an alias of it', ref('NamedAlias')],
  ['the alias, the components written first', ref('NamedAlias'), true],
  ['a chain of six `$ref`s', ref('N5')],
  ['a JSON Pointer to a property written so', at('Holder/properties/direct')],
  ['a JSON Pointer to a property that is a `$ref` to it', at('Holder/properties/byRef')],
  ['a JSON Pointer to an `additionalProperties` written so', at('Open/additionalProperties')],
];

/**
 * Every form of a `$ref` that leads to `Named` with a keyword written
 * beside a `$ref` on the way: beside the `$ref` written as
 * `additionalProperties`, or beside the `$ref` of an alias or a property
 * the chain goes through. `pointer` marks the forms that are a JSON
 * Pointer themselves, which is typed as one where the `$ref` is typed.
 */
const BESIDE: ReadonlyArray<readonly [label: string, written: unknown, pointer?: boolean]> = [
  ['a description beside the `$ref`', { ...ref('Named'), description: 'Beside.' }],
  ['`deprecated` beside the `$ref`', { ...ref('Named'), deprecated: true }],
  ['a `type` beside the `$ref`', { ...ref('Named'), type: 'integer' }],
  ['a `format` beside the `$ref`', { ...ref('Named'), format: 'int32' }],
  ['an `x-*` key beside the `$ref`', { ...ref('Named'), 'x-internal': true }],
  ['`$comment` beside the `$ref`', { ...ref('Named'), $comment: 'Beside.' }],
  ['a `summary` beside the `$ref`', { ...ref('Named'), summary: 'Beside.' }],
  ['an alias that writes a description beside its `$ref`', ref('NamedNoted')],
  ['a JSON Pointer to a property that writes a description beside its `$ref`', at('Holder/properties/noted')],
  ['a JSON Pointer with a description beside it', { ...at('Holder/properties/direct'), description: 'Beside.' }, true],
];

// ---------------------------------------------------------------------------

describe("#767 the issue's documents", () => {
  const document = (additional: unknown, openapi: Version = '3.1.0') => ({
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
          responses: { '200': { description: 'OK', ...json(ref('Pet')) } },
        },
      },
    },
    components: {
      schemas: {
        Any: true,
        Empty: {},
        Never: false,
        Pet: {
          type: 'object',
          properties: {
            name: string,
            tags: { type: 'object', patternProperties: { '^x-': string }, additionalProperties: additional },
          },
          additionalProperties: additional,
        },
      },
    },
  });
  const files: ReadonlyArray<readonly [string, unknown]> = [
    ['inline.json', true],
    ['ref.json', ref('Any')],
    ['empty.json', {}],
    ['ref-empty.json', ref('Empty')],
    ['false.json', false],
    ['ref-false.json', ref('Never')],
  ];

  /** The issue's script: each field of `Pet` as `name: type`. */
  const typeOf = (type: TypeRef): string =>
    type.kind === 'map'
      ? `map<${typeOf(type.valueType)}>`
      : ((type as { type?: string }).type ?? (type as { name?: string }).name ?? type.kind);
  const fieldsOf = async (doc: unknown): Promise<string> => {
    const { models } = await parse(doc);
    const { fields } = models.find(({ name }) => name === 'Pet')!;
    return fields.map(({ name, type }) => `${name}: ${typeOf(type)}`).join(', ');
  };

  it.each(VERSIONS)(
    "prints the issue's script output: `ref.json` as `inline.json`, `ref-empty.json` as `empty.json` (OpenAPI %s)",
    async (openapi) => {
      const lines: string[] = [];
      for (const [file, additional] of files) lines.push(`${file} ${await fieldsOf(document(additional, openapi))}`);
      // On the base the second line was `ref.json name: string, tags: map<unknown>, additionalProperties: map<unknown>`,
      // and the fourth the same for `ref-empty.json`. The `false` pair is #746's, unchanged.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "inline.json name: string, tags: map<string>
        ref.json name: string, tags: map<string>
        empty.json name: string, tags: map<unknown>
        ref-empty.json name: string, tags: map<unknown>
        false.json name: string, tags: map<string>
        ref-false.json name: string, tags: map<string>"
      `);
    },
  );

  it.each(VERSIONS)('reports nothing between the spellings, in either direction (OpenAPI %s)', async (openapi) => {
    // On the base `oagen diff --old inline.json --new ref.json` exited 2 both ways (a field added or removed, and
    // a breaking type change on `tags`), `--old empty.json --new ref-empty.json` 1, and the reverse 2.
    await expectNoDiff(document(true, openapi), document(ref('Any'), openapi));
    await expectNoDiff(document({}, openapi), document(ref('Empty'), openapi));
    await expectNoDiff(document(false, openapi), document(ref('Never'), openapi));
    for (const [, additional] of files) expect((await read(document(additional, openapi))).warnings).toEqual([]);
  });

  it('tells a `$ref` to `true` from one to `{}` beside a pattern, as it tells `true` from `{}`', async () => {
    // `true` leaves a map's values to the pattern, `{}` types them `unknown` on its own: the named schema itself
    // reaches the reader, not a yes or no.
    expect(await diffExit(document(true), document({}))).toBe(2);
    expect(await diffExit(document(ref('Any')), document(ref('Empty')))).toBe(2);
    const [byTrue, byEmpty] = [await parse(document(ref('Any'))), await parse(document(ref('Empty')))];
    expect(diffSpecs(byTrue, byEmpty).changes).toEqual(
      diffSpecs(await parse(document(true)), await parse(document({}))).changes,
    );
  });
});

describe.each(VERSIONS)('#767 `additionalProperties` written as a `$ref`, OpenAPI %s', (openapi) => {
  const { written: writtenAt, pointer } = positions(openapi);
  const table = [...writtenAt, ...pointer];

  /** Every position, by every form of a `$ref` to `value`, against `value` written in the `$ref`'s place. */
  async function expectReadAsWritten(value: unknown, rows = table, forms = FORMS): Promise<void> {
    for (const [position, build] of rows) {
      const inline = {
        after: await read(withSchemas(build(value), naming(value))),
        first: await read(withSchemas(build(value), naming(value), true)),
      };
      for (const [form, written_, first] of forms) {
        const label = `${position}: ${form}`;
        const expected = first ? inline.first : inline.after;
        const reading = await read(withSchemas(build(written_), naming(value), first));
        expect(reading.spec, label).toEqual(expected.spec);
        expect(reading.warnings, label).toEqual(expected.warnings);
        expect(danglingReferences(reading.spec), label).toEqual([]);
        // One IR, so nothing for `oagen diff` to report: asked of the differ once per position.
        if (form !== forms[0]![0]) continue;
        expect(diffSpecs(expected.spec, reading.spec).changes, label).toEqual([]);
        expect(diffSpecs(reading.spec, expected.spec).changes, label).toEqual([]);
      }
    }
  }

  it('is the `true` it names at every position, by every form of the `$ref`', async () => {
    expect(table.length).toBeGreaterThanOrEqual(55);
    await expectReadAsWritten(true);
  }, 120_000);

  it('is the `{}` it names at every position, by every form of the `$ref`', async () => {
    await expectReadAsWritten({});
  }, 120_000);

  it('reads a keyword written beside a `$ref` on the way by the document’s version, at every position', async () => {
    // OAS 3.1 applies a keyword beside a `$ref` with it, so the `$ref` is a schema with a keyword and stays the
    // reference it was: it reads as a `$ref` to a component that only annotates does (`Note`), whichever key
    // that only annotates stands beside it and whatever the `$ref` leads to. OAS 3.0 reads nothing beside a
    // `$ref`, so there it is the schema it names, read as that schema written in its place.
    // A `type` beside the `$ref` says what an instance is, and `true` and `{}` say nothing of it, so on OAS 3.1
    // that form is the `type` (workos/oagen#790: it read as the `$ref` to `Note` does, the values `unknown`):
    // `{ $ref: Named, type: 'integer' }` reads as `{ type: 'integer', allOf: [{ $ref: Named }] }` and as `{
    // type: 'integer' }` do.
    const later = openapi !== '3.0.3';
    const typedForm = 'a `type` beside the `$ref`';
    for (const [value, forms] of [
      [true, BESIDE],
      [{}, [BESIDE[0]!, BESIDE[2]!, BESIDE[7]!, BESIDE[9]!]],
    ] as const) {
      for (const [position, build] of table) {
        const annotated = await read(withSchemas(build(later ? ref('Note') : value), naming(value)));
        const typed = await read(withSchemas(build({ type: 'integer' }), naming(value)));
        const twin = await read(withSchemas(build({ type: 'integer', allOf: [ref('Named')] }), naming(value)));
        for (const [form, written_, pointer] of forms) {
          const label = `${position}: ${form}, to ${JSON.stringify(value)}`;
          const expected = later && form === typedForm ? typed : annotated;
          const reading = await read(withSchemas(build(written_), naming(value)));
          expect(reading.spec, label).toEqual(expected.spec);
          if (later && form === typedForm) expect(reading.spec, label).toEqual(twin.spec);
          // A JSON Pointer that is typed is settled, and reported where it lands on no schema, as any pointer is.
          if (!(later && pointer)) expect(reading.warnings, label).toEqual(expected.warnings);
          expect(danglingReferences(reading.spec), label).toEqual([]);
        }
      }
    }
  }, 240_000);

  it('reads a `$ref` to `false` as that `false` whatever is written beside it, in both versions (#746)', async () => {
    for (const [position, build] of table) {
      const inline = await read(withSchemas(build(false), naming(false)));
      for (const written_ of [
        { ...ref('Named'), description: 'Beside.' },
        { ...ref('Named'), type: 'integer' },
        ref('NamedNoted'),
      ]) {
        const reading = await read(withSchemas(build(written_), naming(false)));
        expect(reading.spec, `${position}: ${JSON.stringify(written_)}`).toEqual(inline.spec);
      }
    }
  }, 120_000);

  it('types every position as the schema written there types it', async () => {
    // What each position reads `true` and `{}` as, written inline: the reading every `$ref` above is held to.
    // On the base a `$ref` to either gave each component here that has `properties` the field
    // `additionalProperties?: map<unknown>`, typed every map with a pattern `map<unknown>`, and typed a site
    // that points at such an `additionalProperties` from the field or the values the `$ref` then gave.
    const lines: string[] = [];
    for (const [position, build] of table) {
      const [yes, empty] = [await read(build(true)), await read(build({}))];
      lines.push(position, `  true: ${line(yes)}`, `  {}:   ${line(empty)}`);
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "component: beside \`properties\`
        true: Pet { name?: string }
        {}:   Pet { name?: string }
      component: beside \`properties\`, no \`type\`
        true: Pet { name?: string }
        {}:   Pet { name?: string }
      component: nullable, beside \`properties\`
        true: Pet { name?: string }; getPet(path petId: string) -> nullable<Pet>
        {}:   Pet { name?: string }; getPet(path petId: string) -> nullable<Pet>
      component: beside empty \`properties\`
        true: Pet {  }
        {}:   Pet {  }
      component: beside \`properties\` and \`required\`
        true: Pet { name: string }
        {}:   Pet { name: string }
      component: beside \`properties\`, composed by another component
        true: Pet { name?: string }; PetOutput { name?: string, extra?: string }; getPet(path petId: string) -> PetOutput
        {}:   Pet { name?: string }; PetOutput { name?: string, extra?: string }; getPet(path petId: string) -> PetOutput
      component: beside \`properties\` and an \`allOf\`
        true: Owner { ownerName?: string }; Pet { name?: string, ownerName?: string }
        {}:   Owner { ownerName?: string }; Pet { name?: string, ownerName?: string }
      component: an inline \`allOf\` member beside \`properties\`
        true: Owner { ownerName?: string }; Pet { ownerName?: string, name?: string }
        {}:   Owner { ownerName?: string }; Pet { ownerName?: string, name?: string }
      component: two inline \`allOf\` members, the other \`additionalProperties: true\`
        true: Pet { name?: string, extra?: string }
        {}:   Pet { name?: string, extra?: string }
      component: a \`oneOf\` variant beside \`properties\`
        true: Pet { id?: string, other?: string } = oneOf(PetWithId | PetWithOther); PetWithId { id?: string }; PetWithOther { other?: string }
        {}:   Pet { id?: string, other?: string } = oneOf(PetWithId | PetWithOther); PetWithId { id?: string }; PetWithOther { other?: string }
      component: a map with a pattern
        true: Pet { name?: string, extra?: Extra }; Extra {  }
        {}:   Pet { name?: string, extra?: Extra }; Extra {  }
      component: a map with no pattern
        true: Pet { name?: string, extra?: Extra }; Extra {  }
        {}:   Pet { name?: string, extra?: Extra }; Extra {  }
      component: the issue's \`Pet\`
        true: Pet { name?: string, tags?: map<string> }
        {}:   Pet { name?: string, tags?: map<unknown> }
      field: an inline object beside \`properties\`
        true: Pet { name?: string, owner?: PetOwner }; PetOwner { id?: string }
        {}:   Pet { name?: string, owner?: PetOwner }; PetOwner { id?: string }
      field: a map with a pattern
        true: Pet { name?: string, tags?: map<string> }
        {}:   Pet { name?: string, tags?: map<unknown> }
      field: a map with two patterns
        true: Pet { name?: string, tags?: map<string> }
        {}:   Pet { name?: string, tags?: map<unknown> }
      field: a map with a pattern of inline objects
        true: Pet { name?: string, tags?: map<PetTags> }; PetTags { label?: string }
        {}:   Pet { name?: string, tags?: map<unknown> }
      field: a map with no pattern
        true: Pet { name?: string, tags?: map<unknown> }
        {}:   Pet { name?: string, tags?: map<unknown> }
      field: \`additionalProperties\` with no \`type\`
        true: Pet { name?: string, tags?: unknown }
        {}:   Pet { name?: string, tags?: unknown }
      field: a pattern and \`additionalProperties\` with no \`type\`
        true: Pet { name?: string, tags?: unknown }
        {}:   Pet { name?: string, tags?: unknown }
      field: a nullable map with a pattern
        true: Pet { name?: string, tags?: nullable<map<string>> }
        {}:   Pet { name?: string, tags?: nullable<map<unknown>> }
      field: a nullable wrapper around a map with a pattern
        true: Pet { name?: string, tags?: nullable<map<string>> }
        {}:   Pet { name?: string, tags?: nullable<map<unknown>> }
      field: an \`allOf\` of one map with a pattern
        true: Pet { name?: string, tags?: map<string> }
        {}:   Pet { name?: string, tags?: map<unknown> }
      field: array \`items\`, a map with a pattern
        true: Pet { name?: string, list?: map<string>[] }
        {}:   Pet { name?: string, list?: map<unknown>[] }
      field: array \`items\`, an inline object beside \`properties\`
        true: Pet { name?: string, list?: PetList[] }; PetList { id?: string }
        {}:   Pet { name?: string, list?: PetList[] }; PetList { id?: string }
      field: map values, a map with a pattern
        true: Pet { name?: string, nested?: map<map<string>> }
        {}:   Pet { name?: string, nested?: map<map<unknown>> }
      field: a union variant, a map with a pattern
        true: Pet { name?: string, value?: (map<string> | string) }
        {}:   Pet { name?: string, value?: (map<unknown> | string) }
      field: a named union variant, a map with a pattern of inline objects
        true: Pet { name?: string, either?: Either }; Either {  } = oneOf(map<EitherVariant1> | string); EitherVariant1 { label?: string }
        {}:   Pet { name?: string, either?: Either }; Either {  } = oneOf(map<unknown> | string)
      field: an \`allOf\` of two maps, the other \`additionalProperties: true\`
        true: Pet { name?: string, tags?: unknown } !! Unknown schema shape treated as unknown (context: tags)
        {}:   Pet { name?: string, tags?: unknown } !! Unknown schema shape treated as unknown (context: tags)
      two declarations: this map, then a map of \`TagOutput\`
        true: Tag { label?: string }; TagOutput { label: string }; Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<TagOutput> }; getPet(path petId: string) -> PetOutput
        {}:   Tag { label?: string }; TagOutput { label: string }; Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<TagOutput> }; getPet(path petId: string) -> PetOutput
      two declarations: a map of \`Tag\`, then this map
        true: Tag { label?: string }; TagOutput { label: string }; Pet { name?: string, tags?: map<Tag> }; PetOutput { name?: string, tags?: map<Tag> }; getPet(path petId: string) -> PetOutput
        {}:   Tag { label?: string }; TagOutput { label: string }; Pet { name?: string, tags?: map<Tag> }; PetOutput { name?: string, tags?: map<Tag> }; getPet(path petId: string) -> PetOutput
      two declarations: this map with a pattern, then a map of \`TagOutput\`
        true: Tag { label?: string }; TagOutput { label: string }; Pet { name?: string, tags?: map<string> }; PetOutput { name?: string, tags?: map<string> }; getPet(path petId: string) -> PetOutput
        {}:   Tag { label?: string }; TagOutput { label: string }; Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<TagOutput> }; getPet(path petId: string) -> PetOutput
      two declarations: this map twice
        true: Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> PetOutput
        {}:   Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> PetOutput
      two declarations: two inline \`allOf\` members, this map then a map of \`Tag\`
        true: Tag { label?: string }; Pet { tags?: map<Tag> }
        {}:   Tag { label?: string }; Pet { tags?: map<Tag> }
      response body: inline, beside \`properties\`
        true: Pet { name?: string }; GetPetResponse { id?: string }; getPet(path petId: string) -> GetPetResponse
        {}:   Pet { name?: string }; GetPetResponse { id?: string }; getPet(path petId: string) -> GetPetResponse
      response body: a map with a pattern
        true: Pet { name?: string }; getPet(path petId: string) -> map<string>
        {}:   Pet { name?: string }; getPet(path petId: string) -> map<unknown>
      response body: a map with no pattern
        true: Pet { name?: string }; getPet(path petId: string) -> map<unknown>
        {}:   Pet { name?: string }; getPet(path petId: string) -> map<unknown>
      \`404\` body: a map with a pattern
        true: Pet { name?: string }; getPet(path petId: string) -> Pet errors[404: map<string>]
        {}:   Pet { name?: string }; getPet(path petId: string) -> Pet errors[404: map<unknown>]
      request body: inline, beside \`properties\`
        true: Pet { name?: string }; CreatePetRequest { id?: string }; createPet() body CreatePetRequest -> Pet
        {}:   Pet { name?: string }; CreatePetRequest { id?: string }; createPet() body CreatePetRequest -> Pet
      request body: a map with a pattern
        true: Pet { name?: string }; createPet() body map<string> -> Pet
        {}:   Pet { name?: string }; createPet() body map<unknown> -> Pet
      request body: a map with no pattern
        true: Pet { name?: string }; createPet() body map<unknown> -> Pet
        {}:   Pet { name?: string }; createPet() body map<unknown> -> Pet
      query parameter: a map with a pattern
        true: Pet { name?: string }; getPet(path petId: string, query filter: map<string>) -> Pet
        {}:   Pet { name?: string }; getPet(path petId: string, query filter: map<unknown>) -> Pet
      query parameter: an object beside \`properties\`
        true: Pet { name?: string }; PetsFilter { id?: string }; getPet(path petId: string, query filter: PetsFilter) -> Pet
        {}:   Pet { name?: string }; PetsFilter { id?: string }; getPet(path petId: string, query filter: PetsFilter) -> Pet
      response header: a map with a pattern
        true: Pet { name?: string }; getPet(path petId: string) -> Pet headers[X-Meta: map<string>]
        {}:   Pet { name?: string }; getPet(path petId: string) -> Pet headers[X-Meta: map<unknown>]
      webhook payload: a map with a pattern
        true: Pet { name?: string }; webhook pet.created body map<string>
        {}:   Pet { name?: string }; webhook pet.created body map<unknown>
      webhook payload: beside \`properties\`
        true: Pet { name?: string }; PetCreatedPayload { id?: string }; webhook pet.created body PetCreatedPayload
        {}:   Pet { name?: string }; PetCreatedPayload { id?: string }; webhook pet.created body PetCreatedPayload
      list envelope: inline, beside \`properties\`
        true: Pet { name?: string }; ListMetadata { after?: string }; listPets(query after: string) -> Pet[] paged cursor of Pet
        {}:   Pet { name?: string }; ListMetadata { after?: string }; listPets(query after: string) -> Pet[] paged cursor of Pet
      list envelope: a component, beside \`properties\`
        true: Pet { name?: string }; PetList { data?: Pet[], list_metadata?: PetListListMetadata }; PetListListMetadata { after?: string }; listPets(query after: string) -> PetList paged cursor of PetList
        {}:   Pet { name?: string }; PetList { data?: Pet[], list_metadata?: PetListListMetadata }; PetListListMetadata { after?: string }; listPets(query after: string) -> PetList paged cursor of PetList
      pointer: to the catch-all, from a response body
        true: Pet { name?: string }; Box { id?: string }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Box/additionalProperties" in Pets.getPet.response: no schema at that pointer — typing the site as unknown
        {}:   Pet { name?: string }; Box { id?: string }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Box/additionalProperties" in Pets.getPet.response: the values are typed from another schema than "additionalProperties" — typing the site as unknown
      pointer: to the catch-all, from a property
        true: Pet { name?: string, again?: unknown }; Box { id?: string } !! Unresolved schema $ref "#/components/schemas/Box/additionalProperties" in Pet.again: no schema at that pointer — typing the site as unknown
        {}:   Pet { name?: string, again?: unknown }; Box { id?: string } !! Unresolved schema $ref "#/components/schemas/Box/additionalProperties" in Pet.again: the values are typed from another schema than "additionalProperties" — typing the site as unknown
      pointer: to a patterned map's \`additionalProperties\`, from a response body
        true: Pet { name?: string, tags?: map<string> }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/additionalProperties" in Pets.getPet.response: no schema at that pointer — typing the site as unknown
        {}:   Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown
      pointer: to a patterned map's \`additionalProperties\`, from a property
        true: Pet { name?: string, tags?: map<string>, again?: unknown } !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/additionalProperties" in Pet.again: no schema at that pointer — typing the site as unknown
        {}:   Pet { name?: string, tags?: map<unknown>, again?: unknown }
      pointer: to a patterned map's pattern, from a response body
        true: Pet { name?: string, tags?: map<string> }; getPet(path petId: string) -> string
        {}:   Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/patternProperties/^x-" in Pets.getPet.response: the values are typed from another schema than "patternProperties/^x-" — typing the site as unknown
      pointer: to a patterned map's second pattern, from a response body
        true: Pet { name?: string, tags?: map<string> }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/patternProperties/^n-" in Pets.getPet.response: the values are typed from another schema than "patternProperties/^n-" — typing the site as unknown
        {}:   Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/patternProperties/^n-" in Pets.getPet.response: the values are typed from another schema than "patternProperties/^n-" — typing the site as unknown
      pointer: to a plain map's \`additionalProperties\`, from a response body
        true: Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/additionalProperties" in Pets.getPet.response: no schema at that pointer — typing the site as unknown
        {}:   Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown
      pointer: to a plain map's \`additionalProperties\`, from a property
        true: Pet { name?: string, tags?: map<unknown>, again?: unknown } !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/additionalProperties" in Pet.again: no schema at that pointer — typing the site as unknown
        {}:   Pet { name?: string, tags?: map<unknown>, again?: unknown }
      pointer: to a map component's \`additionalProperties\`, from a response body
        true: Pet { name?: string, extra?: Extra }; Extra {  }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Extra/additionalProperties" in Pets.getPet.response: no schema at that pointer — typing the site as unknown
        {}:   Pet { name?: string, extra?: Extra }; Extra {  }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Extra/additionalProperties" in Pets.getPet.response: model "Extra" is no map to read "additionalProperties" from — typing the site as unknown"
    `);
  }, 120_000);

  it('stays the `false` it names where #746 reads it so, and the value schema it was in a map with no pattern', async () => {
    // The control: nothing here moved. Beside `properties` and beside a pattern the `$ref` is the `false` it
    // names; in a map with no pattern it is still read for a type, `unknown` (so a JSON Pointer `$ref` there is
    // typed, and reported when it names no schema, and a pointer to the `additionalProperties` is typed from it).
    const lines: string[] = [];
    for (const [position, build] of table) {
      const [inline, byRef] = [
        await read(withSchemas(build(false), { Never: false })),
        await read(withSchemas(build(ref('Never')), { Never: false })),
      ];
      expect(byRef.spec, position).toEqual(inline.spec);
      if (JSON.stringify(byRef.warnings) !== JSON.stringify(inline.warnings)) {
        lines.push(position, `  false: ${line(inline)}`, `  $ref:  ${line(byRef)}`);
      }
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "pointer: to a plain map's \`additionalProperties\`, from a response body
        false: Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/additionalProperties" in Pets.getPet.response: no schema at that pointer — typing the site as unknown
        $ref:  Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown"
    `);
  }, 120_000);

  it('reads a number, a string or a list behind the `$ref` as the same value written in its place', async () => {
    // No schema, and no reader fails on one: `0` and `''` read as `false` does (#746), `1.5` and `'x'` as `true`
    // does, `[]` as `{}` does. Where the values are typed, the IR is the inline one's at every position.
    const forms = FORMS.slice(0, 1);
    for (const value of [1.5, 'x']) await expectReadAsWritten(value, table, forms);
    for (const value of [0, '', []]) {
      for (const [position, build] of table) {
        const inline = await read(withSchemas(build(value), naming(value)));
        const byRef = await read(withSchemas(build(ref('Named')), naming(value)));
        expect(byRef.spec, `${position}: ${JSON.stringify(value)}`).toEqual(inline.spec);
      }
    }
  }, 120_000);
});

describe('#767 a keyword written beside the `$ref` (review of #777)', () => {
  const document = (X: unknown, openapi: Version) => ({
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
          responses: { '200': { description: 'OK', ...json(ref('Pet')) } },
        },
      },
    },
    components: {
      schemas: {
        Any: true,
        Empty: {},
        Never: false,
        Note: { description: 'Extra keys.' },
        AnyNoted: { ...ref('Any'), description: 'Extra keys.' },
        Pet: {
          type: 'object',
          properties: {
            name: string,
            tags: { type: 'object', patternProperties: { '^x-': string }, additionalProperties: X },
          },
          additionalProperties: X,
        },
      },
    },
  });
  const noted = { ...ref('Any'), description: 'Extra keys.' };
  const spellings: ReadonlyArray<readonly [string, unknown]> = [
    ['{ description }', { description: 'Extra keys.' }],
    ['{ $ref: Note }', ref('Note')],
    ['{ $ref: Any, description }', noted],
    ['{ $ref: AnyNoted }', ref('AnyNoted')],
    ['{ $ref: Any, deprecated: true }', { ...ref('Any'), deprecated: true }],
    ['{ $ref: Any, x-internal: true }', { ...ref('Any'), 'x-internal': true }],
    ['{ $ref: Any, $comment }', { ...ref('Any'), $comment: 'Extra keys.' }],
    ['{ $ref: Empty, description }', { ...ref('Empty'), description: 'Extra keys.' }],
    ['{ type: integer }', { type: 'integer' }],
    ['{ $ref: Any, type: integer }', { ...ref('Any'), type: 'integer' }],
    ['{ $ref: Any }', ref('Any')],
    ['{ $ref: Empty }', ref('Empty')],
    ['{ $ref: Never, description }', { ...ref('Never'), description: 'Extra keys.' }],
  ];

  it('keeps the catch-all field and the values on OAS 3.1, and is the schema the `$ref` names on OAS 3.0', async () => {
    const lines: string[] = [];
    for (const openapi of VERSIONS) {
      for (const [label, X] of spellings) {
        const reading = await read(document(X, openapi));
        expect(reading.warnings, `${openapi} ${label}`).toEqual([]);
        lines.push(`${openapi} ${label}: ${render(reading.spec)}`);
      }
    }
    // The reviewer's rows. On OAS 3.1.0 every `$ref` with a key beside it that only annotates reads as `{
    // description }` and `{ $ref: Note }` do, as on the base; before the review it read as `{ $ref: Any }` does
    // (`Pet { name?: string, tags?: map<string> }`). A `type` beside the `$ref` keeps the field too, and types
    // it: `{ $ref: Any, type: 'integer' }` is `{ type: 'integer' }` there (workos/oagen#790: the reference was
    // typed `unknown`, `map<unknown>`, the type builder reading every schema that writes a `$ref` as the
    // reference alone). On OAS 3.0.3 nothing beside a `$ref` is read, so each is the `true` or the `{}` it names.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "3.1.0 { description }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.1.0 { $ref: Note }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.1.0 { $ref: Any, description }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.1.0 { $ref: AnyNoted }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.1.0 { $ref: Any, deprecated: true }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.1.0 { $ref: Any, x-internal: true }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.1.0 { $ref: Any, $comment }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.1.0 { $ref: Empty, description }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.1.0 { type: integer }: Pet { name?: string, tags?: map<integer>, additionalProperties?: map<integer> }
      3.1.0 { $ref: Any, type: integer }: Pet { name?: string, tags?: map<integer>, additionalProperties?: map<integer> }
      3.1.0 { $ref: Any }: Pet { name?: string, tags?: map<string> }
      3.1.0 { $ref: Empty }: Pet { name?: string, tags?: map<unknown> }
      3.1.0 { $ref: Never, description }: Pet { name?: string, tags?: map<string> }
      3.0.3 { description }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.0.3 { $ref: Note }: Pet { name?: string, tags?: map<unknown>, additionalProperties?: map<unknown> }
      3.0.3 { $ref: Any, description }: Pet { name?: string, tags?: map<string> }
      3.0.3 { $ref: AnyNoted }: Pet { name?: string, tags?: map<string> }
      3.0.3 { $ref: Any, deprecated: true }: Pet { name?: string, tags?: map<string> }
      3.0.3 { $ref: Any, x-internal: true }: Pet { name?: string, tags?: map<string> }
      3.0.3 { $ref: Any, $comment }: Pet { name?: string, tags?: map<string> }
      3.0.3 { $ref: Empty, description }: Pet { name?: string, tags?: map<unknown> }
      3.0.3 { type: integer }: Pet { name?: string, tags?: map<integer>, additionalProperties?: map<integer> }
      3.0.3 { $ref: Any, type: integer }: Pet { name?: string, tags?: map<string> }
      3.0.3 { $ref: Any }: Pet { name?: string, tags?: map<string> }
      3.0.3 { $ref: Empty }: Pet { name?: string, tags?: map<unknown> }
      3.0.3 { $ref: Never, description }: Pet { name?: string, tags?: map<string> }"
    `);
  });

  it('reports what `oagen diff` reported on the base between the reviewer’s documents', async () => {
    const annotation = { description: 'Extra keys.' };
    // OAS 3.1.0: nothing between the `$ref` with a description beside it and the annotation or a `$ref` to it.
    await expectNoDiff(document(noted, '3.1.0'), document(annotation, '3.1.0'));
    await expectNoDiff(document(noted, '3.1.0'), document(ref('Note'), '3.1.0'));
    await expectNoDiff(document(ref('AnyNoted'), '3.1.0'), document(ref('Note'), '3.1.0'));
    expect(await diffExit(document(noted, '3.1.0'), document(true, '3.1.0'))).toBe(2);
    expect(await diffExit(document(true, '3.1.0'), document(noted, '3.1.0'))).toBe(2);
    // OAS 3.0.3: the description beside the `$ref` is not read, so the document is the one that writes `true`.
    await expectNoDiff(document(noted, '3.0.3'), document(true, '3.0.3'));
    await expectNoDiff(document(ref('AnyNoted'), '3.0.3'), document(true, '3.0.3'));
    expect(await diffExit(document(noted, '3.0.3'), document(annotation, '3.0.3'))).toBe(2);
    // The bare `$ref` and the `$ref` to `false` read alike in both.
    for (const openapi of VERSIONS) {
      await expectNoDiff(document(ref('Any'), openapi), document(true, openapi));
      await expectNoDiff(document({ ...ref('Never'), description: 'Extra keys.' }, openapi), document(false, openapi));
    }
  }, 60_000);
});

describe.each(VERSIONS)('#767 a `$ref` to a schema with a keyword, OpenAPI %s', (openapi) => {
  const { written: writtenAt, pointer } = positions(openapi);
  const table = [...writtenAt, ...pointer];
  const at_ = (name: string): Build => table.find(([position]) => position === name)![1];

  it('keeps the catch-all field and the values a component that only annotates gives', async () => {
    // Written inline such a schema is an object with a key, so the `$ref` to it keeps what it gave (decision:
    // no special case). `unknown`, the type of a `$ref` to a component that says nothing of an instance.
    const lines: string[] = [];
    for (const [label, value] of [
      ['{ description }', { description: 'Anything.' }],
      ['{ deprecated: true }', { deprecated: true }],
      ['{ title }', { title: 'Anything' }],
    ] as const) {
      for (const position of [
        'component: beside `properties`',
        'field: a map with a pattern',
        'field: a map with no pattern',
        'pointer: to the catch-all, from a response body',
        "pointer: to a patterned map's `additionalProperties`, from a response body",
        "pointer: to a patterned map's pattern, from a response body",
      ]) {
        const [inline, byRef, byAlias] = [
          await read(withSchemas(at_(position)(value), naming(value))),
          await read(withSchemas(at_(position)(ref('Named')), naming(value))),
          await read(withSchemas(at_(position)(ref('NamedAlias')), naming(value))),
        ];
        expect(byRef.spec, `${position}: ${label}`).toEqual(inline.spec);
        expect(byRef.warnings, `${position}: ${label}`).toEqual(inline.warnings);
        expect(byAlias.spec, `${position}: ${label}`).toEqual(inline.spec);
        if (label === '{ description }') lines.push(`${position}: ${line(byRef, new Set(['Pet', 'Box']))}`);
      }
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "component: beside \`properties\`: Pet { name?: string, additionalProperties?: map<unknown> }
      field: a map with a pattern: Pet { name?: string, tags?: map<unknown> }
      field: a map with no pattern: Pet { name?: string, tags?: map<unknown> }
      pointer: to the catch-all, from a response body: Pet { name?: string }; Box { id?: string, additionalProperties?: map<unknown> }; getPet(path petId: string) -> unknown
      pointer: to a patterned map's \`additionalProperties\`, from a response body: Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown
      pointer: to a patterned map's pattern, from a response body: Pet { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> unknown !! Unresolved schema $ref "#/components/schemas/Pet/properties/tags/patternProperties/^x-" in Pets.getPet.response: the values are typed from another schema than "patternProperties/^x-" — typing the site as unknown"
    `);
  }, 120_000);

  it('reads every position alike for such a component, two declarations of one map apart', async () => {
    // The `$ref` is the value schema, typed as any `$ref` is. Where a second map is declared for the property,
    // a `$ref` declared first stands as a typing declaration does (`unknown`), where the inline annotation takes
    // the other map's values: the reading of two declarations of a property, not of `additionalProperties`.
    const value = { description: 'Anything.' };
    const apart: string[] = [];
    for (const [position, build] of table) {
      const [inline, byRef] = [
        await read(withSchemas(build(value), naming(value))),
        await read(withSchemas(build(ref('Named')), naming(value))),
      ];
      if (JSON.stringify(byRef.spec) === JSON.stringify(inline.spec)) {
        expect(byRef.warnings, position).toEqual(inline.warnings);
        continue;
      }
      const models = new Set(['Pet', 'PetOutput']);
      apart.push(position, `  inline: ${line(inline, models)}`, `  $ref:   ${line(byRef, models)}`);
    }
    expect(apart.join('\n')).toMatchInlineSnapshot(`
      "two declarations: this map, then a map of \`TagOutput\`
        inline: Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<TagOutput> }; getPet(path petId: string) -> PetOutput
        $ref:   Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> PetOutput
      two declarations: a map of \`Tag\`, then this map
        inline: Pet { name?: string, tags?: map<Tag> }; PetOutput { name?: string, tags?: map<Tag> }; getPet(path petId: string) -> PetOutput
        $ref:   Pet { name?: string, tags?: map<Tag> }; PetOutput { name?: string, tags?: map<Tag> }; getPet(path petId: string) -> PetOutput
      two declarations: this map with a pattern, then a map of \`TagOutput\`
        inline: Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<TagOutput> }; getPet(path petId: string) -> PetOutput
        $ref:   Pet { name?: string, tags?: map<unknown> }; PetOutput { name?: string, tags?: map<unknown> }; getPet(path petId: string) -> PetOutput
      two declarations: two inline \`allOf\` members, this map then a map of \`Tag\`
        inline: Pet { tags?: map<Tag> }
        $ref:   Pet { tags?: map<unknown> }"
    `);
  }, 120_000);

  it('keeps a typed component the typed map it is', async () => {
    const lines: string[] = [];
    const components = {
      Count: { type: 'integer' },
      Tag: object({ label: string }),
      Kind: { type: 'string', enum: ['a', 'b'] },
      Tags: { type: 'array', items: string },
      MaybeCount: openapi === '3.0.3' ? { type: 'integer', nullable: true } : { type: ['integer', 'null'] },
    };
    for (const name of Object.keys(components)) {
      for (const position of [
        'component: beside `properties`',
        'field: a map with a pattern',
        'field: a map with no pattern',
        'pointer: to the catch-all, from a response body',
      ]) {
        const reading = await read(withSchemas(at_(position)(ref(name)), components));
        lines.push(`$ref ${name}, ${position}: ${line(reading, new Set(['Pet', 'Box']))}`);
      }
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "$ref Count, component: beside \`properties\`: Pet { name?: string, additionalProperties?: map<integer> }
      $ref Count, field: a map with a pattern: Pet { name?: string, tags?: map<integer> }
      $ref Count, field: a map with no pattern: Pet { name?: string, tags?: map<integer> }
      $ref Count, pointer: to the catch-all, from a response body: Pet { name?: string }; Box { id?: string, additionalProperties?: map<integer> }; getPet(path petId: string) -> integer
      $ref Tag, component: beside \`properties\`: Pet { name?: string, additionalProperties?: map<Tag> }
      $ref Tag, field: a map with a pattern: Pet { name?: string, tags?: map<Tag> }
      $ref Tag, field: a map with no pattern: Pet { name?: string, tags?: map<Tag> }
      $ref Tag, pointer: to the catch-all, from a response body: Pet { name?: string }; Box { id?: string, additionalProperties?: map<Tag> }; getPet(path petId: string) -> Tag
      $ref Kind, component: beside \`properties\`: Pet { name?: string, additionalProperties?: map<enum Kind> }
      $ref Kind, field: a map with a pattern: Pet { name?: string, tags?: map<enum Kind> }
      $ref Kind, field: a map with no pattern: Pet { name?: string, tags?: map<enum Kind> }
      $ref Kind, pointer: to the catch-all, from a response body: Pet { name?: string }; Box { id?: string, additionalProperties?: map<enum Kind> }; getPet(path petId: string) -> enum Kind
      $ref Tags, component: beside \`properties\`: Pet { name?: string, additionalProperties?: map<string[]> }
      $ref Tags, field: a map with a pattern: Pet { name?: string, tags?: map<string[]> }
      $ref Tags, field: a map with no pattern: Pet { name?: string, tags?: map<string[]> }
      $ref Tags, pointer: to the catch-all, from a response body: Pet { name?: string }; Box { id?: string, additionalProperties?: map<string[]> }; getPet(path petId: string) -> string[]
      $ref MaybeCount, component: beside \`properties\`: Pet { name?: string, additionalProperties?: map<nullable<integer>> }
      $ref MaybeCount, field: a map with a pattern: Pet { name?: string, tags?: map<nullable<integer>> }
      $ref MaybeCount, field: a map with no pattern: Pet { name?: string, tags?: map<nullable<integer>> }
      $ref MaybeCount, pointer: to the catch-all, from a response body: Pet { name?: string }; Box { id?: string, additionalProperties?: map<nullable<integer>> }; getPet(path petId: string) -> nullable<integer>"
    `);
    // The same as the primitive written in the `$ref`'s place.
    for (const [position, build] of table) {
      const [inline, byRef] = [
        await read(withSchemas(build({ type: 'integer' }), components)),
        await read(withSchemas(build(ref('Count')), components)),
      ];
      expect(byRef.spec, position).toEqual(inline.spec);
      expect(byRef.warnings, position).toEqual(inline.warnings);
    }
  }, 120_000);
});

describe('#767 two maps declared for one property (#744)', () => {
  const schemas = {
    Any: true,
    Empty: {},
    Never: false,
    Note: { description: 'Anything.' },
    Tag: object({ label: string }),
    TagOutput: { allOf: [ref('Tag'), { type: 'object', required: ['label'] }] },
  };
  const document = (first: unknown, second: unknown, openapi: Version = '3.1.0') => ({
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets': {
        get: { operationId: 'listPets', responses: { '200': { description: 'OK', ...json(ref('PetOutput')) } } },
      },
    },
    components: {
      schemas: {
        ...schemas,
        Pet: object({ name: string, tags: first }),
        PetOutput: { allOf: [ref('Pet'), object({ tags: second })] },
      },
    },
  });
  const tagsOf = async (doc: unknown): Promise<string> => {
    const { models } = await parse(doc);
    return show(models.find(({ name }) => name === 'PetOutput')!.fields.find(({ name }) => name === 'tags')!.type);
  };

  it('takes the other map’s values beside values that are a `$ref` to `true` or `{}`, as beside `true` or `{}`', async () => {
    const values: ReadonlyArray<readonly [string, unknown]> = [
      ['true', true],
      ['$ref to true', ref('Any')],
      ['{}', {}],
      ['$ref to {}', ref('Empty')],
      ['false', false],
      ['$ref to false', ref('Never')],
      ['{ description }', { description: 'Anything.' }],
      ['$ref to { description }', ref('Note')],
    ];
    const lines: string[] = [];
    for (const openapi of VERSIONS) {
      for (const [label, value] of values) {
        const row = [
          await tagsOf(document(plain(value), plain(ref('TagOutput')), openapi)),
          await tagsOf(document(plain(ref('Tag')), plain(value), openapi)),
          await tagsOf(document(patterned(value), plain(ref('TagOutput')), openapi)),
          await tagsOf(document(plain(value), plain(value), openapi)),
        ];
        lines.push(`${openapi} ${label}: ${row.join(' / ')}`);
      }
    }
    // Columns: this map then a map of `TagOutput` / a map of `Tag` then this map / this map with a pattern
    // `'^x-': string` then a map of `TagOutput` / this map twice.
    // On the base the first and third column of `$ref to true` and of `$ref to {}` were `map<unknown>` (#756,
    // "Left as is": the `$ref` declared first stood as the values). A `$ref` to a component that only annotates
    // still stands so: the reading of two declarations of a property, which a `$ref` to `true` first keeps too.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "3.1.0 true: map<TagOutput> / map<Tag> / map<string> / map<unknown>
      3.1.0 $ref to true: map<TagOutput> / map<Tag> / map<string> / map<unknown>
      3.1.0 {}: map<TagOutput> / map<Tag> / map<TagOutput> / map<unknown>
      3.1.0 $ref to {}: map<TagOutput> / map<Tag> / map<TagOutput> / map<unknown>
      3.1.0 false: map<TagOutput> / map<Tag> / map<string> / map<unknown>
      3.1.0 $ref to false: map<TagOutput> / map<Tag> / map<string> / map<unknown>
      3.1.0 { description }: map<TagOutput> / map<Tag> / map<TagOutput> / map<unknown>
      3.1.0 $ref to { description }: map<unknown> / map<Tag> / map<unknown> / map<unknown>
      3.0.3 true: map<TagOutput> / map<Tag> / map<string> / map<unknown>
      3.0.3 $ref to true: map<TagOutput> / map<Tag> / map<string> / map<unknown>
      3.0.3 {}: map<TagOutput> / map<Tag> / map<TagOutput> / map<unknown>
      3.0.3 $ref to {}: map<TagOutput> / map<Tag> / map<TagOutput> / map<unknown>
      3.0.3 false: map<TagOutput> / map<Tag> / map<string> / map<unknown>
      3.0.3 $ref to false: map<TagOutput> / map<Tag> / map<string> / map<unknown>
      3.0.3 { description }: map<TagOutput> / map<Tag> / map<TagOutput> / map<unknown>
      3.0.3 $ref to { description }: map<unknown> / map<Tag> / map<unknown> / map<unknown>"
    `);
  }, 60_000);

  it('reports nothing between the two spellings of each pair', async () => {
    for (const [inline, named] of [
      [true, ref('Any')],
      [{}, ref('Empty')],
    ] as const) {
      await expectNoDiff(
        document(plain(inline), plain(ref('TagOutput'))),
        document(plain(named), plain(ref('TagOutput'))),
      );
      await expectNoDiff(
        document(patterned(inline), plain(ref('TagOutput'))),
        document(patterned(named), plain(ref('TagOutput'))),
      );
      await expectNoDiff(document(plain(ref('Tag')), plain(inline)), document(plain(ref('Tag')), plain(named)));
    }
  }, 60_000);
});

describe('#767 a document that writes both spellings', () => {
  const document = (schemas: Doc, paths?: Doc) => ({
    openapi: '3.1.0',
    info: { title: 'Repro', version: '1.0.0' },
    paths: paths ?? {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
          responses: { '200': { description: 'OK', ...json(ref('Pet')) } },
        },
      },
    },
    components: { schemas: { Any: true, Empty: {}, ...schemas } },
  });
  const body = (v: unknown) => object({ id: string, tags: patterned(v) });
  const operation = (operationId: string, v: unknown) => ({
    post: {
      operationId,
      requestBody: json(body(v)),
      responses: { '200': { description: 'OK', ...json(body(v)) } },
    },
  });
  /** One declaration writes `additionalProperties: true`, the other writes `v`. */
  const rows: ReadonlyArray<readonly [string, Build]> = [
    [
      'two variants of a component union declare a map with a pattern',
      (v) =>
        document({
          Pet: { oneOf: [object({ a: string, tags: patterned(true) }), object({ b: string, tags: patterned(v) })] },
        }),
    ],
    [
      'two variants of a component union declare a map with no pattern',
      (v) =>
        document({ Pet: { oneOf: [object({ a: string, tags: plain(true) }), object({ b: string, tags: plain(v) })] } }),
    ],
    [
      'two `allOf` members declare a map with a pattern',
      (v) => document({ Pet: { allOf: [object({ tags: patterned(true) }), object({ tags: patterned(v) })] } }),
    ],
    [
      'two components beside `properties`, both variants of a field',
      (v) =>
        document({
          Pet: object({ either: { oneOf: [ref('A'), ref('B')] } }),
          A: object({ id: string }, { additionalProperties: true }),
          B: object({ id: string }, { additionalProperties: v }),
        }),
    ],
    [
      'the inline bodies of two operations',
      (v) =>
        document(
          { Pet: object({ name: string }) },
          { '/a': operation('createA', true), '/b': operation('createB', v) },
        ),
    ],
  ];

  it('reads `true` beside a `$ref` to `true` as `true` twice, and `true` beside a `$ref` to `{}` as beside `{}`', async () => {
    const lines: string[] = [];
    for (const [position, build] of rows) {
      const [twice, byRef, withEmpty, byRefToEmpty] = [
        await read(build(true)),
        await read(build(ref('Any'))),
        await read(build({})),
        await read(build(ref('Empty'))),
      ];
      expect(byRef.spec, position).toEqual(twice.spec);
      expect(byRef.warnings, position).toEqual(twice.warnings);
      expect(byRefToEmpty.spec, position).toEqual(withEmpty.spec);
      expect(byRefToEmpty.warnings, position).toEqual(withEmpty.warnings);
      const models = new Set(['Pet', 'B', 'CreateBRequest']);
      lines.push(position, `  true:  ${render(twice.spec, models)}`, `  {}:    ${render(withEmpty.spec, models)}`);
    }
    // On the base the `$ref` to `true` read as the `{}` row does in the first and the last pair, and gave `B`
    // the field `additionalProperties?: map<unknown>` in the fourth, as the `$ref` to `{}` did.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "two variants of a component union declare a map with a pattern
        true:  Pet { a?: string, tags?: map<string>, b?: string } = oneOf(PetWithA | PetWithB)
        {}:    Pet { a?: string, tags?: (map<string> | map<unknown>), b?: string } = oneOf(PetWithA | PetWithB)
      two variants of a component union declare a map with no pattern
        true:  Pet { a?: string, tags?: map<unknown>, b?: string } = oneOf(PetWithA | PetWithB)
        {}:    Pet { a?: string, tags?: map<unknown>, b?: string } = oneOf(PetWithA | PetWithB)
      two \`allOf\` members declare a map with a pattern
        true:  Pet { tags?: map<string> }
        {}:    Pet { tags?: map<string> }
      two components beside \`properties\`, both variants of a field
        true:  Pet { either?: (A | B) }; B { id?: string }
        {}:    Pet { either?: (A | B) }; B { id?: string }
      the inline bodies of two operations
        true:  Pet { name?: string }; CreateBRequest { id?: string, tags?: map<string> }; createA() body CreateARequest -> CreateAResponse; createB() body CreateBRequest -> CreateBResponse
        {}:    Pet { name?: string }; CreateBRequest { id?: string, tags?: map<unknown> }; createA() body CreateARequest -> CreateAResponse; createB() body CreateBRequest -> CreateBResponse"
    `);
  });
});

describe('#767 the schema a `$ref` names', () => {
  const schemas = written({
    Never: false,
    NeverAlias: ref('Never'),
    Zero: 0,
    Blank: '',
    Nothing: null,
    Any: true,
    AnyAlias: ref('Any'),
    Empty: {},
    EmptyAlias: ref('Empty'),
    Note: { description: 'Anything.' },
    Text: string,
    Number: 1.5,
    Word: 'x',
    List: [],
    Wrapped: { allOf: [ref('Any')] },
    Self: ref('Self'),
    Ping: ref('Pong'),
    Pong: ref('Ping'),
    IntoCycle: ref('Ping'),
    Dangling: ref('Missing'),
    AnyNoted: { ...ref('Any'), description: 'Beside.' },
    EmptyNoted: { ...ref('Empty'), description: 'Beside.' },
    NeverNoted: { ...ref('Never'), description: 'Beside.' },
    Holder: {
      type: 'object',
      properties: {
        any: true,
        open: {},
        gone: false,
        text: string,
        byRef: ref('Any'),
        noted: { ...ref('Any'), description: 'Beside.' },
        again: at('Holder/properties/again'),
      },
      additionalProperties: true,
    },
  }) as unknown as Record<string, SchemaObject>;

  it('is what the document wrote where the `$ref` leads, through any chain', () => {
    expect(namedSchema(ref('Any'), schemas)).toBe(true);
    expect(namedSchema(ref('AnyAlias'), schemas)).toBe(true);
    expect(namedSchema(ref('Empty'), schemas)).toBe(schemas['Empty']);
    expect(namedSchema(ref('EmptyAlias'), schemas)).toBe(schemas['Empty']);
    expect(namedSchema(ref('Never'), schemas)).toBe(false);
    expect(namedSchema(ref('NeverAlias'), schemas)).toBe(false);
    expect(namedSchema(ref('Note'), schemas)).toBe(schemas['Note']);
    expect(namedSchema(ref('Text'), schemas)).toBe(string);
    expect(namedSchema(ref('Wrapped'), schemas)).toBe(schemas['Wrapped']);
    for (const [name, value] of [
      ['Zero', 0],
      ['Blank', ''],
      ['Nothing', null],
      ['Number', 1.5],
      ['Word', 'x'],
    ] as const) {
      expect(namedSchema(ref(name), schemas), name).toBe(value);
    }
    expect(namedSchema(ref('List'), schemas)).toBe(schemas['List']);
    // A `$ref` to `false` is that `false` whatever is written beside it, as `isDeclaredProperty` reads it (#746).
    expect(namedSchema({ ...ref('Never'), description: 'Beside.', type: 'string' }, schemas)).toBe(false);
    expect(namedSchema({ ...ref('Never'), description: 'Beside.' }, schemas, 'ignore')).toBe(false);
    expect(namedSchema(ref('NeverNoted'), schemas)).toBe(false);
    expect(namedSchema({ ...ref('Zero'), 'x-internal': true }, schemas)).toBe(0);
    // A JSON Pointer to the value it lands on, and on through a `$ref` written there.
    expect(namedSchema(at('Holder/properties/any'), schemas)).toBe(true);
    expect(namedSchema(at('Holder/properties/open'), schemas)).toEqual({});
    expect(namedSchema(at('Holder/properties/gone'), schemas)).toBe(false);
    expect(namedSchema(at('Holder/properties/text'), schemas)).toBe(string);
    expect(namedSchema(at('Holder/properties/byRef'), schemas)).toBe(true);
    expect(namedSchema(at('Holder/additionalProperties'), schemas)).toBe(true);
    // A chain as long as the document writes it.
    const chain: Record<string, SchemaObject> = { N0: written(true) };
    for (let hop = 1; hop <= 500; hop++) chain[`N${hop}`] = ref(`N${hop - 1}`);
    expect(namedSchema(ref('N500'), chain)).toBe(true);
    chain['N0'] = written({});
    expect(namedSchema(ref('N500'), chain)).toBe(chain['N0']);
  });

  it('is the `$ref` as written when a keyword stands beside a `$ref` on the way, where the document reads it', () => {
    // An OAS 3.1 document, and a caller outside a parse: the keyword applies with the `$ref` (JSON Schema
    // 2020-12), so what is written is a schema with a keyword, whichever key it is and wherever on the way.
    const beside: unknown[] = [
      { ...ref('Any'), description: 'Beside.' },
      { ...ref('Any'), type: 'integer' },
      { ...ref('Any'), format: 'int32' },
      { ...ref('Any'), deprecated: true },
      { ...ref('Any'), nullable: true },
      { ...ref('Any'), 'x-internal': true },
      { ...ref('Any'), $comment: 'Beside.' },
      { ...ref('Any'), summary: 'Beside.' },
      { ...ref('Empty'), description: 'Beside.' },
      { ...ref('AnyAlias'), description: 'Beside.' },
      { ...ref('Text'), description: 'Beside.' },
      { ...ref('Number'), description: 'Beside.' },
      ref('AnyNoted'),
      ref('EmptyNoted'),
      at('Holder/properties/noted'),
      { ...at('Holder/properties/any'), description: 'Beside.' },
    ];
    for (const value of beside) {
      expect(namedSchema(value, schemas), JSON.stringify(value)).toBe(value);
      expect(namedSchema(value, schemas, 'override'), JSON.stringify(value)).toBe(value);
    }
    // An OAS 3.0 document reads nothing beside a `$ref`: the chain is followed whatever stands there.
    const followed: ReadonlyArray<readonly [unknown, unknown]> = [
      [{ ...ref('Any'), description: 'Beside.' }, true],
      [{ ...ref('Any'), type: 'integer' }, true],
      [{ ...ref('Any'), 'x-internal': true }, true],
      [{ ...ref('Any'), $comment: 'Beside.' }, true],
      [{ ...ref('Empty'), description: 'Beside.' }, schemas['Empty']],
      [{ ...ref('AnyAlias'), description: 'Beside.' }, true],
      [{ ...ref('Text'), description: 'Beside.' }, string],
      [ref('AnyNoted'), true],
      [ref('EmptyNoted'), schemas['Empty']],
      [at('Holder/properties/noted'), true],
      [{ ...at('Holder/properties/any'), description: 'Beside.' }, true],
    ];
    for (const [value, named] of followed) {
      expect(namedSchema(value, schemas, 'ignore'), JSON.stringify(value)).toBe(named);
    }
    // Nothing but the `$ref`: followed in both. And `false` is `false` in both, whatever stands beside it.
    for (const siblings of ['override', 'ignore'] as const) {
      expect(namedSchema(ref('Any'), schemas, siblings)).toBe(true);
      expect(namedSchema(ref('AnyAlias'), schemas, siblings)).toBe(true);
      expect(namedSchema(ref('Empty'), schemas, siblings)).toBe(schemas['Empty']);
      expect(namedSchema({ ...ref('Never'), description: 'Beside.' }, schemas, siblings)).toBe(false);
      expect(namedSchema({ ...ref('Never'), type: 'integer' }, schemas, siblings)).toBe(false);
      expect(namedSchema(ref('NeverNoted'), schemas, siblings)).toBe(false);
      expect(namedSchema({ ...ref('NeverNoted'), 'x-internal': true }, schemas, siblings)).toBe(false);
    }
  });

  it('is the schema itself when it is no `$ref`', () => {
    for (const value of [true, false, null, undefined, 0, 1.5, '', 'x', [], [string], {}, string, { allOf: [true] }]) {
      expect(namedSchema(value, schemas), JSON.stringify(value)).toBe(value);
    }
  });

  it('is the `$ref` as written when it names nothing or leads back to itself', () => {
    const unresolved: unknown[] = [
      ref('Missing'),
      ref('Dangling'),
      ref('Self'),
      ref('Ping'),
      ref('Pong'),
      ref('IntoCycle'),
      at('Holder/properties/again'),
      at('Holder/properties/absent'),
      at('Holder/properties'),
      at('Holder/type'),
      at('Any/properties/x'),
      { $ref: '#/components/responses/Any' },
      { $ref: '#/components/schemas/' },
      { $ref: 'https://example.com/schemas.json#/Any' },
      { $ref: 5 },
      { $ref: null },
      { $ref: false },
    ];
    for (const value of unresolved) expect(namedSchema(value, schemas), JSON.stringify(value)).toBe(value);
    // Outside a parse, or in a map that lacks the component, there is nothing to resolve it in.
    const toAny = ref('Any');
    expect(namedSchema(toAny)).toBe(toAny);
    expect(namedSchema(toAny, {})).toBe(toAny);
  });

  it('is the walk `isDeclaredProperty` answers from: a property is declared when anything is there to read', () => {
    const values: unknown[] = [
      true,
      false,
      null,
      undefined,
      0,
      1.5,
      '',
      'x',
      [],
      {},
      string,
      { $ref: 5 },
      at('Holder/properties/any'),
      at('Holder/properties/gone'),
      at('Holder/properties/absent'),
      at('Holder/properties/noted'),
      ...Object.keys(schemas).map(ref),
      ...Object.keys(schemas).map((name) => ({ ...ref(name), description: 'Beside.' })),
      ref('Missing'),
    ];
    for (const value of values) {
      expect(isDeclaredProperty(value, schemas), JSON.stringify(value)).toBe(Boolean(namedSchema(value, schemas)));
    }
    // #746's answers, unchanged.
    for (const name of ['Never', 'NeverAlias', 'Zero', 'Blank', 'Nothing', 'NeverNoted']) {
      expect(isDeclaredProperty(ref(name), schemas), name).toBe(false);
      expect(isDeclaredProperty({ ...ref(name), description: 'Beside.' }, schemas), name).toBe(false);
    }
    for (const name of [
      'Any',
      'AnyAlias',
      'Empty',
      'Note',
      'Text',
      'Number',
      'Word',
      'List',
      'Self',
      'Ping',
      'Dangling',
    ]) {
      expect(isDeclaredProperty(ref(name), schemas), name).toBe(true);
    }
  });

  /** `additionalProperties` by each spelling: what is written, and what it reads as. */
  const SPELLINGS: ReadonlyArray<readonly [string, unknown]> = [
    ['true', true],
    ['$ref to true', ref('Any')],
    ['an alias of true', ref('AnyAlias')],
    ['a pointer to true', at('Holder/properties/any')],
    ['$ref to true, a description beside it', { ...ref('Any'), description: 'Beside.' }],
    ['$ref to true, a type beside it', { ...ref('Any'), type: 'string' }],
    ['an alias of true that writes a description beside its $ref', ref('AnyNoted')],
    ['{}', {}],
    ['$ref to {}', ref('Empty')],
    ['an alias of {}', ref('EmptyAlias')],
    ['a pointer to {}', at('Holder/properties/open')],
    ['$ref to {}, a description beside it', { ...ref('Empty'), description: 'Beside.' }],
    ['false', false],
    ['$ref to false', ref('Never')],
    ['$ref to false, a description beside it', { ...ref('Never'), description: 'Beside.' }],
    ['{ description }', { description: 'Anything.' }],
    ['$ref to { description }', ref('Note')],
    ['{ type: string }', string],
    ['$ref to { type: string }', ref('Text')],
    ['$ref to 1.5', ref('Number')],
    ['$ref to a missing component', ref('Missing')],
    ['$ref to itself', ref('Self')],
    ['$ref into a cycle', ref('IntoCycle')],
  ];

  it('picks the schema a map’s values are typed from by the schema `additionalProperties` names', () => {
    const pattern = { type: 'integer' };
    const lines: string[] = [];
    for (const [label, additional] of SPELLINGS) {
      const told = (map: SchemaObject): string => {
        const values = mapValueSchema(map, schemas);
        return values === null
          ? 'none (unknown)'
          : values === pattern
            ? 'the pattern'
            : values === additional
              ? '`additionalProperties`, as written'
              : JSON.stringify(values);
      };
      const beside = written({
        type: 'object',
        patternProperties: { '^x-': pattern },
        additionalProperties: additional,
      });
      const alone = written({ type: 'object', additionalProperties: additional });
      lines.push(`${label}: beside a pattern ${told(beside)}; alone ${told(alone)}`);
    }
    // On the base every `$ref` here was `additionalProperties`, as written, beside a pattern and alone, a `$ref`
    // to `false` beside a pattern apart (#746). A `$ref` that names nothing, or itself, still is: the bundler
    // rejects a document that writes one, so only a caller that hands a schema of its own meets it. So is a
    // `$ref` with a keyword beside it, or through an alias that writes one: called outside a parse, the reader
    // takes the keyword with the `$ref`, as it does in an OAS 3.1 document.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "true: beside a pattern the pattern; alone none (unknown)
      $ref to true: beside a pattern the pattern; alone none (unknown)
      an alias of true: beside a pattern the pattern; alone none (unknown)
      a pointer to true: beside a pattern the pattern; alone none (unknown)
      $ref to true, a description beside it: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      $ref to true, a type beside it: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      an alias of true that writes a description beside its $ref: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      {}: beside a pattern none (unknown); alone none (unknown)
      $ref to {}: beside a pattern none (unknown); alone none (unknown)
      an alias of {}: beside a pattern none (unknown); alone none (unknown)
      a pointer to {}: beside a pattern none (unknown); alone none (unknown)
      $ref to {}, a description beside it: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      false: beside a pattern the pattern; alone none (unknown)
      $ref to false: beside a pattern the pattern; alone \`additionalProperties\`, as written
      $ref to false, a description beside it: beside a pattern the pattern; alone \`additionalProperties\`, as written
      { description }: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      $ref to { description }: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      { type: string }: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      $ref to { type: string }: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      $ref to 1.5: beside a pattern the pattern; alone none (unknown)
      $ref to a missing component: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      $ref to itself: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written
      $ref into a cycle: beside a pattern \`additionalProperties\`, as written; alone \`additionalProperties\`, as written"
    `);
  });

  it('ends a JSON Pointer to it where the same pointer to the schema it names ends', () => {
    const lines: string[] = [];
    const end = (schema: SchemaObject, path: string[]): string => {
      const steps = pointerSteps(schema, path, schemas);
      return 'problem' in steps ? steps.problem : 'a schema';
    };
    for (const [label, additional] of SPELLINGS) {
      const box = written({ type: 'object', properties: { id: string }, additionalProperties: additional });
      const beside = written({
        type: 'object',
        patternProperties: { '^x-': { type: 'integer' } },
        additionalProperties: additional,
      });
      const alone = written({ type: 'object', additionalProperties: additional });
      lines.push(
        label,
        `  beside \`properties\`: ${end(box, ['additionalProperties'])}`,
        `  beside a pattern: ${end(beside, ['additionalProperties'])}; the pattern: ${end(beside, ['patternProperties', '^x-'])}`,
        `  alone: ${end(alone, ['additionalProperties'])}`,
      );
    }
    // Each `$ref` row is the row of the schema it names, one apart: a `$ref` to `false` in a map with no pattern
    // is still the value schema (#746), where `false` written there is no schema. A `$ref` to `true` or `{}`
    // with a keyword beside it is a schema with a keyword here, as in an OAS 3.1 document: the `{ description }`
    // row.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "true
        beside \`properties\`: no schema at that pointer
        beside a pattern: no schema at that pointer; the pattern: a schema
        alone: no schema at that pointer
      $ref to true
        beside \`properties\`: no schema at that pointer
        beside a pattern: no schema at that pointer; the pattern: a schema
        alone: no schema at that pointer
      an alias of true
        beside \`properties\`: no schema at that pointer
        beside a pattern: no schema at that pointer; the pattern: a schema
        alone: no schema at that pointer
      a pointer to true
        beside \`properties\`: no schema at that pointer
        beside a pattern: no schema at that pointer; the pattern: a schema
        alone: no schema at that pointer
      $ref to true, a description beside it
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      $ref to true, a type beside it
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      an alias of true that writes a description beside its $ref
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      {}
        beside \`properties\`: the values are typed from another schema than "additionalProperties"
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      $ref to {}
        beside \`properties\`: the values are typed from another schema than "additionalProperties"
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      an alias of {}
        beside \`properties\`: the values are typed from another schema than "additionalProperties"
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      a pointer to {}
        beside \`properties\`: the values are typed from another schema than "additionalProperties"
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      $ref to {}, a description beside it
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      false
        beside \`properties\`: no schema at that pointer
        beside a pattern: no schema at that pointer; the pattern: a schema
        alone: no schema at that pointer
      $ref to false
        beside \`properties\`: no schema at that pointer
        beside a pattern: no schema at that pointer; the pattern: a schema
        alone: a schema
      $ref to false, a description beside it
        beside \`properties\`: no schema at that pointer
        beside a pattern: no schema at that pointer; the pattern: a schema
        alone: a schema
      { description }
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      $ref to { description }
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      { type: string }
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      $ref to { type: string }
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      $ref to 1.5
        beside \`properties\`: no schema at that pointer
        beside a pattern: no schema at that pointer; the pattern: a schema
        alone: no schema at that pointer
      $ref to a missing component
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      $ref to itself
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema
      $ref into a cycle
        beside \`properties\`: a schema
        beside a pattern: a schema; the pattern: the values are typed from another schema than "patternProperties/^x-"
        alone: a schema"
    `);
  });
});

describe('#767 a document that parsed still parses', () => {
  /** Every kind of value a document may write as `additionalProperties`, with the components it names. */
  const kinds: ReadonlyArray<readonly [string, unknown, Doc?]> = [
    ['not written', undefined],
    ['true', true],
    ['false', false],
    ['null', null],
    ['0', 0],
    ['1.5', 1.5],
    ["''", ''],
    ["'x'", 'x'],
    ['[]', []],
    ['[string]', [string]],
    ['{}', {}],
    ['a string schema', string],
    ['an object schema', object({ label: string })],
    ['an `allOf` of `true`', { allOf: [true] }],
    ['a `$ref` to `true`', ref('Named'), { Named: true }],
    ['a `$ref` to `false`', ref('Named'), { Named: false }],
    ['a `$ref` to `0`', ref('Named'), { Named: 0 }],
    ['a `$ref` to `1.5`', ref('Named'), { Named: 1.5 }],
    ["a `$ref` to `''`", ref('Named'), { Named: '' }],
    ["a `$ref` to `'x'`", ref('Named'), { Named: 'x' }],
    ['a `$ref` to `[]`', ref('Named'), { Named: [] }],
    ['a `$ref` to `[string]`', ref('Named'), { Named: [string] }],
    ['a `$ref` to `{}`', ref('Named'), { Named: {} }],
    ['a `$ref` to a string schema', ref('Named'), { Named: string }],
    ['a `$ref` to a model', ref('Named'), { Named: object({ label: string }) }],
    ['a `$ref` to an enum', ref('Named'), { Named: { type: 'string', enum: ['a', 'b'] } }],
    ['a `$ref` to an array', ref('Named'), { Named: { type: 'array', items: string } }],
    ['a `$ref` to a map', ref('Named'), { Named: plain(string) }],
    ['a `$ref` to a union', ref('Named'), { Named: { oneOf: [string, { type: 'integer' }] } }],
    ['a `$ref` to an `allOf` of a `$ref` to `true`', ref('Named'), { Named: { allOf: [ref('Any')] }, Any: true }],
    ['a `$ref` that is a number', { $ref: 5 }],
    ['a `$ref` that is `null`', { $ref: null }],
    ['a `$ref` to an empty key', { $ref: '#/components/schemas/' }],
    ['a pointer to `true`', at('Holder/properties/x'), { Holder: object({ x: true }) }],
    ['a pointer to `properties`', at('Holder/properties'), { Holder: object({ x: true }) }],
    // The bundler rejects these before the parser reads them, on the base too.
    ['a `$ref` to `null`', ref('Named'), { Named: null }],
    ['a `$ref` to a missing component', ref('Missing')],
    ['a `$ref` to itself', ref('Self'), { Self: ref('Self') }],
    ['a `$ref` to a cycle of two', ref('Ping'), { Ping: ref('Pong'), Pong: ref('Ping') }],
    ['a `$ref` into another section', { $ref: '#/components/responses/Named' }],
    ['a pointer to no property', at('Holder/properties/absent'), { Holder: object({ x: true }) }],
    ['a pointer through a boolean', at('Any/properties/x'), { Any: true }],
  ];

  /** Every kind at each of `rows`: the kinds that fail, with the message, and how many documents parsed. */
  async function gate(rows: ReadonlyArray<readonly [string, Build]>): Promise<{ failures: string; parsed: number }> {
    const failures = new Map<string, Set<string>>();
    let parsed = 0;
    for (const [position, build] of rows) {
      for (const [kind, value, schemas] of kinds) {
        const outcome = await parse(withSchemas(build(value), schemas ?? {})).catch((error: Error) => error);
        if (!(outcome instanceof Error)) {
          parsed++;
          continue;
        }
        const message = outcome.message.split('\n')[0]!.replace(/: Failed to load.*/, '');
        const among = failures.get(`${kind}: ${message}`) ?? new Set<string>();
        failures.set(
          `${kind}: ${message}`,
          among.add(position.startsWith('pointer') ? 'pointer sites' : 'every position'),
        );
      }
    }
    return {
      failures: [...failures].map(([failure, among]) => `${failure} (${[...among].join(', ')})`).join('\n'),
      parsed,
    };
  }

  it('with every kind of value at every position', async () => {
    const { written: writtenAt, pointer } = positions('3.1.0');
    const { failures, parsed } = await gate([...writtenAt, ...pointer]);
    // The same rows fail on the base, with the same message: each is rejected by the bundler, or is a component
    // written `null`. A pointer site names the `additionalProperties`, so one that writes none resolves nothing.
    expect(failures).toMatchInlineSnapshot(`
      "a \`$ref\` to \`null\`: Cannot read properties of null (reading 'enum') (every position, pointer sites)
      a \`$ref\` to a missing component: Failed to parse spec: Can't resolve $ref (every position, pointer sites)
      a \`$ref\` to itself: Self-referencing circular pointer (every position, pointer sites)
      a \`$ref\` to a cycle of two: Self-referencing circular pointer (every position, pointer sites)
      a \`$ref\` into another section: Failed to parse spec: Can't resolve $ref (every position, pointer sites)
      a pointer to no property: Failed to parse spec: Can't resolve $ref (every position, pointer sites)
      a pointer through a boolean: Failed to parse spec: Can't resolve $ref (every position, pointer sites)
      not written: Failed to parse spec: Can't resolve $ref (pointer sites)"
    `);
    expect(parsed).toMatchInlineSnapshot(`1988`);
  }, 120_000);

  it('and at the positions an OAS 3.0.3 document writes another way', async () => {
    const [later, earlier] = [positions('3.1.0'), positions('3.0.3')];
    const body = (doc: Doc) => JSON.stringify({ ...doc, openapi: '' });
    const rows = [...earlier.written, ...earlier.pointer].filter(
      ([, build], index) => body(build(true)) !== body([...later.written, ...later.pointer][index]![1](true)),
    );
    expect(rows.map(([position]) => position)).toMatchInlineSnapshot(`
      [
        "component: nullable, beside \`properties\`",
        "field: a nullable map with a pattern",
        "field: a nullable wrapper around a map with a pattern",
      ]
    `);
    const { failures, parsed } = await gate(rows);
    expect(failures).toMatchInlineSnapshot(`
      "a \`$ref\` to \`null\`: Cannot read properties of null (reading 'enum') (every position)
      a \`$ref\` to a missing component: Failed to parse spec: Can't resolve $ref (every position)
      a \`$ref\` to itself: Self-referencing circular pointer (every position)
      a \`$ref\` to a cycle of two: Self-referencing circular pointer (every position)
      a \`$ref\` into another section: Failed to parse spec: Can't resolve $ref (every position)
      a pointer to no property: Failed to parse spec: Can't resolve $ref (every position)
      a pointer through a boolean: Failed to parse spec: Can't resolve $ref (every position)"
    `);
    expect(parsed).toMatchInlineSnapshot(`105`);
  }, 120_000);
});

describe('#767 left as is', () => {
  const document = (pet: unknown, schemas: Doc = {}) => ({
    openapi: '3.1.0',
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
          responses: { '200': { description: 'OK', ...json(ref('Pet')) } },
        },
      },
    },
    components: { schemas: { Any: true, Empty: {}, Pet: pet, ...schemas } },
  });
  const pet = (extra: Doc = {}, more: Doc = {}) => object({ name: string, ...extra }, more);

  it('reads a `$ref` to `true` or `{}` anywhere else as the reference it was', async () => {
    // Only `additionalProperties` is read by the schema it names. Each row: the value written `true`, as a
    // `$ref` to `true`, and as a `$ref` to `{}`.
    const rows: ReadonlyArray<readonly [string, Build]> = [
      [
        'a property two `allOf` members declare, this one first, then a string',
        (v) => document({ allOf: [object({ meta: v }), object({ meta: string })] }),
      ],
      ['a property', (v) => document(pet({ meta: v }))],
      ['array `items`', (v) => document(pet({ list: { type: 'array', items: v } }))],
      [
        '`unevaluatedProperties` of a map',
        (v) => document(pet({ tags: { type: 'object', unevaluatedProperties: v } })),
      ],
      ['`unevaluatedProperties` beside `properties`', (v) => document(pet({}, { unevaluatedProperties: v }))],
      [
        '`unevaluatedProperties` beside a pattern',
        (v) =>
          document(pet({ tags: { type: 'object', patternProperties: { '^x-': string }, unevaluatedProperties: v } })),
      ],
      [
        'a `patternProperties` value',
        (v) => document(pet({ tags: { type: 'object', patternProperties: { '^x-': v } } })),
      ],
      [
        'a `patternProperties` value beside `properties`',
        (v) => document(pet({}, { patternProperties: { '^x-': v } })),
      ],
    ];
    const lines: string[] = [];
    for (const [position, build] of rows) {
      const cells = [];
      for (const value of [true, ref('Any'), ref('Empty')]) cells.push(render(await parse(build(value))));
      lines.push(
        position,
        ...cells.map((cell, index) => `  ${['true', '$ref to true', '$ref to {}'][index]}: ${cell}`),
      );
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a property two \`allOf\` members declare, this one first, then a string
        true: Pet { meta?: string }
        $ref to true: Pet { meta?: unknown }
        $ref to {}: Pet { meta?: unknown }
      a property
        true: Pet { name?: string, meta?: unknown }
        $ref to true: Pet { name?: string, meta?: unknown }
        $ref to {}: Pet { name?: string, meta?: unknown }
      array \`items\`
        true: Pet { name?: string, list?: unknown[] }
        $ref to true: Pet { name?: string, list?: unknown[] }
        $ref to {}: Pet { name?: string, list?: unknown[] }
      \`unevaluatedProperties\` of a map
        true: Pet { name?: string, tags?: map<unknown> }
        $ref to true: Pet { name?: string, tags?: map<unknown> }
        $ref to {}: Pet { name?: string, tags?: map<unknown> }
      \`unevaluatedProperties\` beside \`properties\`
        true: Pet { name?: string }
        $ref to true: Pet { name?: string }
        $ref to {}: Pet { name?: string }
      \`unevaluatedProperties\` beside a pattern
        true: Pet { name?: string, tags?: map<string> }
        $ref to true: Pet { name?: string, tags?: map<string> }
        $ref to {}: Pet { name?: string, tags?: map<string> }
      a \`patternProperties\` value
        true: Pet { name?: string, tags?: map<unknown> }
        $ref to true: Pet { name?: string, tags?: map<unknown> }
        $ref to {}: Pet { name?: string, tags?: map<unknown> }
      a \`patternProperties\` value beside \`properties\`
        true: Pet { name?: string }
        $ref to true: Pet { name?: string }
        $ref to {}: Pet { name?: string }"
    `);
  });

  it('compares two schemas by what they write: `true` and a `$ref` to `true` are two spellings, as `true` and `{}` are', async () => {
    // #737. Two unions under one root, each with a variant titled `Circle`: the two share the bare title when
    // their shapes are one (`schemaShapeKey`, a fingerprint of the schema as written), and each is named with
    // its context when they differ. A document that writes one spelling throughout reads as the one that writes
    // the other throughout; one that writes each in a variant is two shapes, on the base and here.
    const variant = (title: string, kind: string, properties: Doc, more: Doc = {}) => ({
      title,
      type: 'object',
      properties: { kind: { const: kind }, ...properties },
      required: ['kind'],
      ...more,
    });
    const names = async (shape: object, marker: object): Promise<string> => {
      const union = (circle: object) => ({ oneOf: [circle, variant('Square', 'square', { side: string })] });
      const spec = await parse(document(pet({ shape: union(shape), marker: union(marker) })));
      return spec.models
        .map((model) => model.name)
        .filter((name) => name !== 'Pet')
        .join(', ');
    };
    const circle = (additionalProperties: unknown) => variant('Circle', 'circle', {}, { additionalProperties });
    expect(await names(circle(true), circle(true))).toBe('Circle, Square');
    expect(await names(circle(ref('Any')), circle(ref('Any')))).toBe('Circle, Square');
    expect(await names(circle(true), circle({}))).toBe('CirclePetShape, Square, CirclePetMarker');
    expect(await names(circle(true), circle(ref('Any')))).toBe('CirclePetShape, Square, CirclePetMarker');
  });
});
