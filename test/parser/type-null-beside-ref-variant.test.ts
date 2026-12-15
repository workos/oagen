import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import { isNullSchema, type SchemaObject } from '../../src/parser/schemas.js';
import type { ApiSpec, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #873: a union variant that writes `type: 'null'` (or `type:
 * ['null']`) beside a `$ref` was read as the `null` variant. The test for
 * a `null` variant (`isNullSchema`) read the `type` before it looked at
 * the `$ref`. So `tag: { oneOf: [{ $ref: Kind, type: 'null' }, { type:
 * 'integer' }] }` was `nullable<integer>`: the union lost `Kind` and got a
 * `null`. The same schema on a field was `Kind`, and `oagen diff` between
 * this spelling and the plain `$ref` exited 2.
 *
 * Now a schema that writes a `$ref` is never the `null` variant. The
 * oracle of this file: a document that writes the `type` beside the `$ref`
 * gives the IR and the warnings of the document that writes the plain
 * `$ref`, at each site that holds a union.
 *
 * The tests run for OAS 3.1.0 and 3.0.3. The parser reads the version for
 * a keyword beside a `$ref`, which is the subject of this file.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];
type Schema = Record<string, unknown>;
/** The variant of a union: a schema that names the component `target`. */
type Variant = (target: string) => Schema;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-873-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

interface Parsed {
  spec: ApiSpec;
  warnings: string[];
}

/** The IR of `doc` and each warning of the parser. */
async function parse(doc: unknown): Promise<Parsed> {
  const file = await writeDoc(doc);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const spec = await parseSpec(file);
    return { spec, warnings: warn.mock.calls.map((args) => args.map(String).join(' ')) };
  } finally {
    warn.mockRestore();
  }
}

/** The exit code of `oagen diff --old <first> --new <second>`. */
async function diffExit(first: unknown, second: unknown): Promise<number> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const files = { old: await writeDoc(first, 'old.json'), new: await writeDoc(second, 'new.json') };
    const error = (await diffCommand(files).catch((e: unknown) => e)) as { exitCode: number };
    return error.exitCode;
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
}

/** The two documents give one IR and the same warnings, and `diffSpecs` reports nothing in the two directions. */
function expectSameReading(actual: Parsed, expected: Parsed, label: string): void {
  expect(actual, label).toEqual(expected);
  expect(JSON.stringify(actual.spec) === JSON.stringify(expected.spec), label).toBe(true);
  expect(diffSpecs(actual.spec, expected.spec).changes, label).toEqual([]);
  expect(diffSpecs(expected.spec, actual.spec).changes, label).toEqual([]);
}

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str: Schema = { type: 'string' };
const int: Schema = { type: 'integer' };
const bool: Schema = { type: 'boolean' };
const nul = (): Schema => ({ type: 'null' });
const obj = (properties: Schema, required?: string[]): Schema => ({
  type: 'object',
  properties,
  ...(required ? { required } : {}),
});
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const body = (schema: unknown) => ({ required: true, ...json(schema) });
const ok = (schema: unknown) => ({ '200': { description: 'OK', ...json(schema) } });
const query = (name: string, schema: unknown) => ({ name, in: 'query', schema });
/** An object with a `kind` of one value. */
const pinned = (kind: string, extra: string): Schema =>
  obj({ kind: { type: 'string', enum: [kind] }, [extra]: str }, ['kind']);

/** The plain `$ref`: the twin of each spelling. */
const plainRef: Variant = (target) => ref(target);
/** The two spellings of a `type` that names `null` alone. */
const NULL_TYPES: Array<[string, unknown]> = [
  ["type: 'null'", 'null'],
  ["type: ['null']", ['null']],
];
const typedNull =
  (type: unknown): Variant =>
  (target) => ({ ...ref(target), type });

/** The components that a variant can name. */
const targets = (version: Version): Schema => ({
  Kind: { type: 'string', enum: ['cat', 'dog'] },
  Owner: obj({ id: str }),
  Dog: pinned('dog', 'bark'),
  Bird: pinned('bird', 'song'),
  Cat: pinned('cat', 'purr'),
  Tags: { type: 'array', items: str },
  Name: { type: 'string' },
  NullableOwner:
    version === '3.0.3'
      ? { type: 'object', nullable: true, properties: { id: str } }
      : { type: ['object', 'null'], properties: { id: str } },
  OwnerList: { type: 'array', items: ref('Owner') },
  PetPage: obj({ data: { type: 'array', items: ref('Owner') }, has_more: bool }, ['data']),
  Flag: { type: 'boolean' },
  Described: { description: 'Nothing.' },
  Nothing: { type: 'null' },
});
const TARGET_NAMES = new Set(Object.keys(targets('3.1.0')));

/** The parts of a document that a site adds to `GET /pets/{petId}` (`getPet`), which returns `Pet`. */
interface Parts {
  /** Properties of `Pet`. */
  pet?: Schema;
  schemas?: Schema;
  parameters?: unknown[];
  /** Headers of the `200` response of `getPet`. */
  headers?: Schema;
  /** More responses of `getPet`. */
  responses?: Schema;
  paths?: Schema;
  webhooks?: Schema;
}

function documentOf(version: Version, parts: Parts, targetsFirst = true): Schema {
  const holders = { ...parts.schemas, Pet: obj({ id: str, ...parts.pet }) };
  const schemas = targetsFirst ? { ...targets(version), ...holders } : { ...holders, ...targets(version) };
  return {
    openapi: version,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: str }, ...(parts.parameters ?? [])],
          responses: {
            '200': { description: 'OK', ...(parts.headers ? { headers: parts.headers } : {}), ...json(ref('Pet')) },
            ...parts.responses,
          },
        },
      },
      ...parts.paths,
    },
    ...(parts.webhooks ? { webhooks: parts.webhooks } : {}),
    components: { schemas },
  };
}

/** `POST /pets` (`createPet`). */
const post = (operation: Schema): Parts => ({
  paths: { '/pets': { post: { operationId: 'createPet', responses: ok(ref('Pet')), ...operation } } },
});
/** `GET /pets` (`listPets`), with an `after` parameter. */
const list = (schema: unknown): Parts => ({
  paths: { '/pets': { get: { operationId: 'listPets', parameters: [query('after', str)], responses: ok(schema) } } },
});
const webhook = (schema: unknown): Parts => ({
  webhooks: {
    petChanged: {
      post: { operationId: 'petChanged', requestBody: body(schema), responses: { '200': { description: 'OK' } } },
    },
  },
});
const animals = (x: Variant): Schema[] => [x('Dog'), ref('Bird'), ref('Cat')];
const mapping = {
  dog: '#/components/schemas/Dog',
  bird: '#/components/schemas/Bird',
  cat: '#/components/schemas/Cat',
};
/** Two inline variants that pin `kind` to a value or `null`. */
const kindVariants = (): Schema[] => [
  obj({ kind: { enum: ['cat', null] }, a: str }),
  obj({ kind: { enum: ['dog', null] }, b: str }),
];

/** Each site that can hold the schema: in a union, and on its own where another reader reads it. */
const SITES: Record<string, (x: Variant) => Parts> = {
  // A field.
  'a field, `oneOf`': (x) => ({ pet: { f: { oneOf: [x('Kind'), int] } } }),
  'a field, `anyOf`': (x) => ({ pet: { f: { anyOf: [x('Kind'), int] } } }),
  'a field, the variant last': (x) => ({ pet: { f: { oneOf: [int, x('Kind')] } } }),
  'a field, one variant': (x) => ({ pet: { f: { oneOf: [x('Kind')] } } }),
  'a field, two such variants': (x) => ({ pet: { f: { oneOf: [x('Kind'), x('Owner')] } } }),
  'a field, beside a `null` variant': (x) => ({ pet: { f: { oneOf: [x('Kind'), int, nul()] } } }),
  'a field, a model': (x) => ({ pet: { f: { oneOf: [x('Owner'), int] } } }),
  'a field, a nullable wrapper around a model': (x) => ({ pet: { f: { oneOf: [x('Owner'), nul()] } } }),
  'a field, a nullable wrapper around an enum': (x) => ({ pet: { f: { anyOf: [x('Kind'), nul()] } } }),
  'a field, `nullable: true` beside the union': (x) => ({ pet: { f: { oneOf: [x('Owner')], nullable: true } } }),
  'a field, an array component': (x) => ({ pet: { f: { oneOf: [x('Tags'), int] } } }),
  'a field, a primitive component': (x) => ({ pet: { f: { oneOf: [x('Name'), int] } } }),
  'a field, a nullable component': (x) => ({ pet: { f: { oneOf: [x('NullableOwner'), int] } } }),
  'a field, under the `discriminator` keyword': (x) => ({
    pet: { f: { oneOf: animals(x), discriminator: { propertyName: 'kind' } } },
  }),
  'a field, with a `mapping`': (x) => ({
    pet: { f: { oneOf: animals(x), discriminator: { propertyName: 'kind', mapping } } },
  }),
  'a field, a derived discriminator': (x) => ({ pet: { f: { oneOf: animals(x) } } }),
  'a field, beside string consts': (x) => ({ pet: { f: { oneOf: [{ const: 'a' }, { const: 'b' }, x('Kind')] } } }),
  'a field, a variant of a nested union': (x) => ({ pet: { f: { oneOf: [{ oneOf: [x('Kind'), int] }, bool] } } }),
  'a field, a union member of an `allOf`': (x) => ({
    pet: { f: { allOf: [ref('Owner'), { oneOf: [x('Dog'), nul()] }] } },
  }),
  'a field, an `allOf` around the union': (x) => ({ pet: { f: { allOf: [{ oneOf: [x('Kind'), int] }] } } }),
  'a field, `properties` beside the union': (x) => ({
    pet: { f: { type: 'object', properties: { extra: str }, oneOf: [x('Dog'), ref('Bird')] } },
  }),
  'a field, a `oneOf` beside an `anyOf`': (x) => ({
    pet: { f: { oneOf: [x('Dog'), ref('Bird')], anyOf: [x('Owner'), nul()] } },
  }),
  'a field, the `kind` of a variant': (x) => ({
    pet: {
      f: {
        oneOf: [
          obj({ kind: { oneOf: [x('Kind'), nul()] }, a: str }, ['kind']),
          obj({ kind: { type: 'string', enum: ['bird'] }, b: str }, ['kind']),
        ],
      },
    },
  }),
  // The items of an array, the values of a map.
  'the items of an array': (x) => ({ pet: { f: { type: 'array', items: { oneOf: [x('Kind'), int] } } } }),
  'the items of an array, models': (x) => ({
    pet: { f: { type: 'array', items: { oneOf: [x('Dog'), ref('Bird')] } } },
  }),
  'the values of a map': (x) => ({
    pet: { f: { type: 'object', additionalProperties: { oneOf: [x('Kind'), int] } } },
  }),
  // A component.
  'a union component': (x) => ({ schemas: { Tag: { oneOf: [x('Kind'), int] } }, pet: { f: ref('Tag') } }),
  'a union component, `anyOf`': (x) => ({ schemas: { Tag: { anyOf: [x('Kind'), int] } }, pet: { f: ref('Tag') } }),
  'a union component, models': (x) => ({
    schemas: { Animal: { oneOf: [x('Dog'), ref('Bird')] } },
    pet: { f: ref('Animal') },
  }),
  'a union component, under the `discriminator` keyword': (x) => ({
    schemas: { Animal: { oneOf: animals(x), discriminator: { propertyName: 'kind' } } },
    pet: { f: ref('Animal') },
  }),
  'a component, a nullable wrapper around a model': (x) => ({
    schemas: { MaybeOwner: { oneOf: [x('Owner'), nul()] } },
    pet: { f: ref('MaybeOwner') },
  }),
  'a component, a nullable wrapper around an enum': (x) => ({
    schemas: { MaybeKind: { oneOf: [x('Kind'), nul()] } },
    pet: { f: ref('MaybeKind') },
  }),
  'a component, a nullable wrapper around an array': (x) => ({
    schemas: { MaybeTags: { oneOf: [x('Tags'), nul()] } },
    pet: { f: ref('MaybeTags') },
  }),
  'a component, one variant': (x) => ({ schemas: { OneOwner: { oneOf: [x('Owner')] } }, pet: { f: ref('OneOwner') } }),
  'a component, beside string consts': (x) => ({
    schemas: { Mood: { oneOf: [{ const: 'a' }, { const: 'b' }, x('Kind')] } },
    pet: { f: ref('Mood') },
  }),
  'a composed component': (x) => ({
    schemas: { Composed: { allOf: [ref('Owner'), { oneOf: [x('Dog'), ref('Bird')] }] } },
    pet: { f: ref('Composed') },
  }),
  'a composed component, a nullable wrapper': (x) => ({
    schemas: { Composed: { allOf: [ref('Owner'), { oneOf: [x('Dog'), nul()] }] } },
    pet: { f: ref('Composed') },
  }),
  'a component, `properties` beside the union': (x) => ({
    schemas: { Shape: { type: 'object', properties: { extra: str }, oneOf: [x('Dog'), ref('Bird')] } },
    pet: { f: ref('Shape') },
  }),
  'a field of a component': (x) => ({
    schemas: { Holder: obj({ inner: { oneOf: [x('Kind'), int] } }) },
    pet: { f: ref('Holder') },
  }),
  // A JSON Pointer into the union.
  'a pointer to the union': (x) => ({
    pet: { f: { oneOf: [x('Kind'), int] }, g: { $ref: '#/components/schemas/Pet/properties/f' } },
  }),
  'a pointer to the variant': (x) => ({
    pet: { f: { oneOf: [x('Kind'), int] }, g: { $ref: '#/components/schemas/Pet/properties/f/oneOf/0' } },
  }),
  'a pointer to a nullable wrapper': (x) => ({
    pet: { f: { oneOf: [x('Owner'), nul()] }, g: { $ref: '#/components/schemas/Pet/properties/f' } },
  }),
  // A parameter and a header.
  'a query parameter, `oneOf`': (x) => ({ parameters: [query('q', { oneOf: [x('Kind'), int] })] }),
  'a query parameter, `anyOf`': (x) => ({ parameters: [query('q', { anyOf: [x('Kind'), int] })] }),
  'a query parameter, a nullable wrapper': (x) => ({ parameters: [query('q', { anyOf: [x('Kind'), nul()] })] }),
  'a query parameter, the items of an array': (x) => ({
    parameters: [query('q', { type: 'array', items: { anyOf: [x('Kind'), int] } })],
  }),
  'a header parameter': (x) => ({
    parameters: [{ name: 'X-Tag', in: 'header', schema: { oneOf: [x('Kind'), int] } }],
  }),
  'a cookie parameter': (x) => ({
    parameters: [{ name: 'tag', in: 'cookie', schema: { anyOf: [x('Kind'), int] } }],
  }),
  'a response header': (x) => ({ headers: { 'X-Tag': { schema: { oneOf: [x('Kind'), int] } } } }),
  // A request body.
  'a request body, a model and an inline object': (x) =>
    post({ requestBody: body({ oneOf: [x('Owner'), obj({ name: str })] }) }),
  'a request body, models': (x) => post({ requestBody: body({ oneOf: animals(x) }) }),
  'a request body, under the `discriminator` keyword': (x) =>
    post({ requestBody: body({ oneOf: animals(x), discriminator: { propertyName: 'kind' } }) }),
  'a request body, with a `mapping`': (x) =>
    post({ requestBody: body({ oneOf: animals(x), discriminator: { propertyName: 'kind', mapping } }) }),
  'a request body, a nullable wrapper': (x) => post({ requestBody: body({ oneOf: [x('Owner'), nul()] }) }),
  'a request body, one variant': (x) => post({ requestBody: body({ oneOf: [x('Owner')] }) }),
  'a request body, `anyOf`': (x) => post({ requestBody: body({ anyOf: [x('Owner'), obj({ name: str })] }) }),
  'a request body, a nullable `anyOf` wrapper': (x) => post({ requestBody: body({ anyOf: [x('Owner'), nul()] }) }),
  'a request body, an enum and a primitive': (x) => post({ requestBody: body({ oneOf: [x('Kind'), int] }) }),
  'a request body, a field': (x) => post({ requestBody: body(obj({ tag: { oneOf: [x('Kind'), int] } })) }),
  'a request body, a form': (x) =>
    post({
      requestBody: {
        required: true,
        content: { 'application/x-www-form-urlencoded': { schema: { oneOf: [x('Dog'), ref('Bird')] } } },
      },
    }),
  'a request body, a union component': (x) => ({
    schemas: { NewPet: { oneOf: animals(x) } },
    ...post({ requestBody: body(ref('NewPet')) }),
  }),
  // A response.
  'a response': (x) => post({ responses: ok({ oneOf: [x('Kind'), int] }) }),
  'a response, models': (x) => post({ responses: ok({ oneOf: [x('Dog'), ref('Bird')] }) }),
  'a response, a nullable wrapper': (x) => post({ responses: ok({ oneOf: [x('Owner'), nul()] }) }),
  'a response, an array': (x) => post({ responses: ok({ type: 'array', items: { oneOf: [x('Dog'), ref('Bird')] } }) }),
  'a response, a nullable wrapper under `data`': (x) =>
    post({ responses: ok(obj({ data: { oneOf: [x('Owner'), nul()] } }, ['data'])) }),
  'a response, a union under `data`': (x) =>
    post({ responses: ok(obj({ data: { oneOf: [x('Dog'), ref('Bird')] } }, ['data'])) }),
  'a response, beside an object with a const `object`': (x) =>
    post({
      responses: ok(
        obj({ data: { oneOf: [obj({ object: { type: 'string', enum: ['pet'] }, id: str }, ['object']), x('Owner')] } }),
      ),
    }),
  'an error body': (x) => ({
    responses: { '400': { description: 'Bad', ...json({ oneOf: [x('Owner'), obj({ message: str })] }) } },
  }),
  'an error body, a field': (x) => ({
    responses: { '400': { description: 'Bad', ...json(obj({ detail: { oneOf: [x('Kind'), int] } })) } },
  }),
  'an error body, a nullable wrapper': (x) => ({
    responses: { '404': { description: 'Missing', ...json({ oneOf: [x('Owner'), nul()] }) } },
  }),
  'a `default` response': (x) => ({
    responses: { default: { description: 'Other', ...json({ oneOf: [x('Dog'), ref('Bird')] }) } },
  }),
  // A webhook and a callback.
  'a webhook payload': (x) => webhook({ oneOf: [x('Dog'), ref('Bird')] }),
  'a webhook payload, a field': (x) => webhook(obj({ data: { oneOf: [x('Kind'), int] } })),
  'a callback': (x) =>
    post({
      requestBody: body(obj({ url: str })),
      callbacks: {
        onEvent: {
          '{$request.body#/url}': {
            post: {
              requestBody: body({ oneOf: [x('Dog'), ref('Bird')] }),
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      },
    }),
  // A list envelope.
  'a list envelope, the items': (x) =>
    list(obj({ data: { type: 'array', items: { oneOf: [x('Dog'), ref('Bird')] } }, has_more: bool }, ['data'])),
  'a list envelope, nullable items': (x) =>
    list(obj({ data: { type: 'array', items: { oneOf: [x('Owner'), nul()] } }, has_more: bool }, ['data'])),
  'a list envelope, a nullable wrapper around `data`': (x) =>
    list(obj({ data: { oneOf: [x('OwnerList'), nul()] }, has_more: bool }, ['data'])),
  'a list envelope, a union under `data`': (x) =>
    list(obj({ data: { oneOf: [{ type: 'array', items: ref('Owner') }, x('Tags')] }, has_more: bool }, ['data'])),
  'a list envelope, a nullable wrapper around the envelope': (x) => list({ oneOf: [x('PetPage'), nul()] }),
  'a list envelope, a variant of the body': (x) =>
    list({ oneOf: [x('PetPage'), obj({ data: { type: 'array', items: str } })] }),
  'a list envelope, a nullable wrapper around the stop field': (x) =>
    list(obj({ data: { type: 'array', items: ref('Owner') }, has_more: { oneOf: [x('Flag'), nul()] } }, ['data'])),
  'a list envelope, a union as the stop field': (x) =>
    list(obj({ data: { type: 'array', items: ref('Owner') }, has_more: { oneOf: [x('Flag'), bool] } }, ['data'])),
  'a list envelope, the cursor of the metadata': (x) =>
    list(
      obj(
        {
          data: { type: 'array', items: ref('Owner') },
          list_metadata: { oneOf: [obj({ after: { oneOf: [x('Name'), nul()] } }), nul()] },
        },
        ['data'],
      ),
    ),
  // The schema on its own, where a reader that is no reader of a union reads it.
  'on its own: a field': (x) => ({ pet: { f: x('Kind'), g: x('Owner') } }),
  'on its own: a component': (x) => ({
    schemas: { Alias: x('Owner') },
    pet: { f: ref('Alias'), g: { oneOf: [ref('Alias'), int] } },
  }),
  'on its own: a request body and a response': (x) =>
    post({ requestBody: body(x('Owner')), responses: ok(x('Owner')) }),
  'on its own: two members of an `allOf`': (x) => ({ pet: { f: { allOf: [x('Owner'), x('Dog')] } } }),
  'on its own: a member of an `allOf` beside a `$ref`': (x) => ({
    pet: { f: { allOf: [x('NullableOwner'), ref('Dog')] } },
  }),
  'on its own: two declarations of one property': (x) => ({
    schemas: { Twice: { allOf: [obj({ p: x('Owner') }), obj({ p: x('Owner') })] } },
    pet: { f: ref('Twice') },
  }),
  'on its own: a declaration after a nullable declaration': (x) => ({
    schemas: { Twice: { allOf: [obj({ p: ref('NullableOwner') }), obj({ p: x('NullableOwner') })] } },
    pet: { f: ref('Twice') },
  }),
  'on its own: the own declaration beside a union': (x) => ({
    pet: { f: { type: 'object', properties: { kind: x('Name') }, oneOf: kindVariants() } },
  }),
  'on its own: the own declaration beside a union, a component': (x) => ({
    schemas: { Shape: { type: 'object', properties: { kind: x('Name') }, oneOf: kindVariants() } },
    pet: { f: ref('Shape') },
  }),
  'on its own: the declaration of a variant beside an own declaration': (x) => ({
    pet: {
      f: {
        type: 'object',
        properties: { kind: str },
        oneOf: [obj({ kind: x('Kind'), a: str }), obj({ kind: { enum: ['bird'] }, b: str })],
      },
    },
  }),
};

/** A type, in full. */
function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'primitive':
      return type.type;
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'union': {
      const discriminator = type.discriminator
        ? `; ${type.discriminator.property} ${JSON.stringify(type.discriminator.mapping)}`
        : '';
      return `union(${type.variants.map(show).join(' | ')}${discriminator})`;
    }
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return JSON.stringify(type.value);
    default:
      return JSON.stringify(type);
  }
}

const fieldOf = (spec: ApiSpec, model: string, field: string): TypeRef | undefined =>
  spec.models.find((m) => m.name === model)?.fields.find((f) => f.name === field)?.type;
const operationOf = (spec: ApiSpec, name: string) =>
  spec.services.flatMap((service) => service.operations).find((operation) => operation.name === name);
const names = (spec: ApiSpec): string[] =>
  [...spec.models, ...spec.enums].map(({ name }) => name).filter((name) => !TARGET_NAMES.has(name));

/** What a site adds to the components: the models with their fields, and the operations. */
function summaryOf(spec: ApiSpec): string {
  const lines: string[] = [];
  for (const model of spec.models) {
    if (TARGET_NAMES.has(model.name)) continue;
    const fields = model.fields.filter((f) => f.name !== 'id').map((f) => `${f.name}: ${show(f.type)}`);
    const variants = model.variants ? ` variants(${model.variants.map(show).join(' | ')})` : '';
    lines.push(`${model.name} { ${fields.join(', ')} }${variants}`);
  }
  for (const operation of spec.services.flatMap((service) => service.operations)) {
    const parts: string[] = [];
    for (const p of [...operation.queryParams, ...operation.headerParams, ...(operation.cookieParams ?? [])]) {
      if (p.name !== 'after') parts.push(`${p.name}: ${show(p.type)}`);
    }
    if (operation.requestBody) parts.push(`body: ${show(operation.requestBody)}`);
    parts.push(`response: ${show(operation.response)}`);
    for (const header of operation.responseHeaders ?? []) parts.push(`header ${header.name}: ${show(header.type)}`);
    for (const error of operation.errors) if (error.type) parts.push(`${error.statusCode}: ${show(error.type)}`);
    if (operation.pagination?.itemType) parts.push(`items: ${show(operation.pagination.itemType)}`);
    for (const callback of operation.callbacks ?? []) parts.push(`callback: ${show(callback.requestBody)}`);
    lines.push(`${operation.name}: ${parts.join(', ')}`);
  }
  for (const hook of spec.webhooks ?? []) lines.push(`webhook ${hook.name}: ${show(hook.requestBody)}`);
  return lines.join('; ');
}

// ---------------------------------------------------------------------------
// The documents of the issue
// ---------------------------------------------------------------------------

/** The document of the issue: `Pet.kind` is `X`, and `Pet.tag` is `oneOf: [X, { type: 'integer' }]`. */
const issueDocument = (version: Version, X: () => Schema, targetsFirst = true): Schema =>
  documentOf(version, { pet: { kind: X(), tag: { oneOf: [X(), int] } } }, targetsFirst);

describe('#873: the documents of the issue', () => {
  /** What stands beside `$ref: Kind`, with the name of the file of the issue. */
  const BESIDE: Array<[string, Schema]> = [
    ['plain', {}],
    ['type-null', { type: 'null' }],
    ['type-null-list', { type: ['null'] }],
    ['const-null', { const: null }],
    ['enum-null', { enum: [null] }],
    ['string-null', { type: ['string', 'null'] }],
    ['nullable-true', { nullable: true }],
  ];
  const linesOf = async (version: Version): Promise<string> => {
    const lines: string[] = [];
    for (const [name, beside] of BESIDE) {
      const { spec } = await parse(issueDocument(version, () => ({ ...ref('Kind'), ...beside })));
      lines.push(`${name}: kind: ${show(fieldOf(spec, 'Pet', 'kind'))}, tag: ${show(fieldOf(spec, 'Pet', 'tag'))}`);
    }
    return lines.join('\n');
  };

  it('reads `type: null` beside the `$ref` as each other keyword beside it: the variant is `Kind` (OAS 3.1.0)', async () => {
    // Before, the lines `type-null` and `type-null-list` were `tag: nullable<integer>`.
    expect(await linesOf('3.1.0')).toMatchInlineSnapshot(`
      "plain: kind: enum Kind, tag: union(enum Kind | integer)
      type-null: kind: enum Kind, tag: union(enum Kind | integer)
      type-null-list: kind: enum Kind, tag: union(enum Kind | integer)
      const-null: kind: enum Kind, tag: union(enum Kind | integer)
      enum-null: kind: enum Kind, tag: union(enum Kind | integer)
      string-null: kind: enum Kind, tag: union(enum Kind | integer)
      nullable-true: kind: enum Kind, tag: union(enum Kind | integer)"
    `);
  });

  it('gives the same lines in an OAS 3.0.3 document', async () => {
    expect(await linesOf('3.0.3')).toBe(await linesOf('3.1.0'));
  });

  for (const version of VERSIONS) {
    for (const targetsFirst of [true, false]) {
      const order = targetsFirst ? '`Kind` before `Pet`' : '`Kind` after `Pet`';
      it(`gives one IR for the two documents, and \`oagen diff\` reports nothing (OAS ${version}, ${order})`, async () => {
        const plain = issueDocument(version, () => ref('Kind'), targetsFirst);
        for (const [label, type] of NULL_TYPES) {
          const typed = issueDocument(version, () => ({ ...ref('Kind'), type }), targetsFirst);
          expectSameReading(await parse(typed), await parse(plain), label);
          // Before, the two commands exited 2, with a breaking `field-type-changed` on `Pet.tag`.
          expect(await diffExit(typed, plain), label).toBe(0);
          expect(await diffExit(plain, typed), label).toBe(0);
        }
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Each site
// ---------------------------------------------------------------------------

describe('#873: each site reads the variant as the plain `$ref`', () => {
  for (const version of VERSIONS) {
    describe(`OAS ${version}`, () => {
      for (const [site, parts] of Object.entries(SITES)) {
        it(site, async () => {
          const plain = await parse(documentOf(version, parts(plainRef)));
          for (const [label, type] of NULL_TYPES) {
            expectSameReading(await parse(documentOf(version, parts(typedNull(type)))), plain, label);
          }
        });
      }
    });
  }

  it('gives these types (OAS 3.1.0, `type: null` beside the `$ref`)', async () => {
    // Before, each union of these sites lost the variant and was nullable. A union of such
    // variants only was `nullable<union()>`, and a pointer to the variant was `unknown`.
    const SHOWN = [
      'a field, `oneOf`',
      'a field, one variant',
      'a field, two such variants',
      'a field, beside a `null` variant',
      'a field, a nullable wrapper around a model',
      'a field, under the `discriminator` keyword',
      'the items of an array',
      'the values of a map',
      'a union component',
      'a component, a nullable wrapper around a model',
      'a pointer to the variant',
      'a query parameter, `anyOf`',
      'a header parameter',
      'a response header',
      'a request body, a model and an inline object',
      'a request body, under the `discriminator` keyword',
      'a request body, a nullable wrapper',
      'a response',
      'a response, beside an object with a const `object`',
      'an error body',
      'a webhook payload',
      'a callback',
      'a list envelope, the items',
      'a list envelope, a nullable wrapper around `data`',
    ];
    const lines: string[] = [];
    for (const site of SHOWN) {
      const { spec } = await parse(documentOf('3.1.0', SITES[site]!(typedNull('null'))));
      lines.push(`${site}: ${summaryOf(spec)}`);
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a field, \`oneOf\`: Pet { f: union(enum Kind | integer) }; getPet: response: Pet
      a field, one variant: Pet { f: union(enum Kind) }; getPet: response: Pet
      a field, two such variants: Pet { f: union(enum Kind | Owner) }; getPet: response: Pet
      a field, beside a \`null\` variant: Pet { f: nullable<union(enum Kind | integer)> }; getPet: response: Pet
      a field, a nullable wrapper around a model: Pet { f: nullable<Owner> }; getPet: response: Pet
      a field, under the \`discriminator\` keyword: Pet { f: union(Dog | Bird | Cat; kind {"dog":"Dog","bird":"Bird","cat":"Cat"}) }; getPet: response: Pet
      the items of an array: Pet { f: union(enum Kind | integer)[] }; getPet: response: Pet
      the values of a map: Pet { f: map<union(enum Kind | integer)> }; getPet: response: Pet
      a union component: Tag {  } variants(enum Kind | integer); Pet { f: Tag }; getPet: response: Pet
      a component, a nullable wrapper around a model: MaybeOwner {  } variants(Owner); Pet { f: nullable<MaybeOwner> }; getPet: response: Pet
      a pointer to the variant: Pet { f: union(enum Kind | integer), g: enum Kind }; getPet: response: Pet
      a query parameter, \`anyOf\`: Pet {  }; getPet: q: union(enum Kind | integer), response: Pet
      a header parameter: Pet {  }; getPet: X-Tag: union(enum Kind | integer), response: Pet
      a response header: Pet {  }; getPet: response: Pet, header X-Tag: union(enum Kind | integer)
      a request body, a model and an inline object: Pet {  }; CreatePetRequest { name: string }; getPet: response: Pet; createPet: body: union(Owner | CreatePetRequest), response: Pet
      a request body, under the \`discriminator\` keyword: Pet {  }; getPet: response: Pet; createPet: body: union(Dog | Bird | Cat; kind {"dog":"Dog","bird":"Bird","cat":"Cat"}), response: Pet
      a request body, a nullable wrapper: Pet {  }; getPet: response: Pet; createPet: body: nullable<Owner>, response: Pet
      a response: Pet {  }; getPet: response: Pet; createPet: response: union(enum Kind | integer)
      a response, beside an object with a const \`object\`: Pet {  }; CreatePetResponse { data: union(CreatePetResponseData | Owner) }; CreatePetResponseData { object: "pet" }; getPet: response: Pet; createPet: response: CreatePetResponse
      an error body: Pet {  }; OptionalErrorBody { message: string }; getPet: response: Pet, 400: union(Owner | OptionalErrorBody)
      a webhook payload: Pet {  }; getPet: response: Pet; webhook petChanged: union(Dog | Bird; kind {"dog":"Dog","bird":"Bird"})
      a callback: Pet {  }; CreatePetRequest { url: string }; getPet: response: Pet; createPet: body: CreatePetRequest, response: Pet, callback: union(Dog | Bird; kind {"dog":"Dog","bird":"Bird"})
      a list envelope, the items: Pet {  }; getPet: response: Pet; listPets: response: union(Dog | Bird; kind {"dog":"Dog","bird":"Bird"})[], items: union(Dog | Bird; kind {"dog":"Dog","bird":"Bird"})
      a list envelope, a nullable wrapper around \`data\`: Pet {  }; getPet: response: Pet; listPets: response: nullable<Owner[]>, items: Owner"
    `);
  });
});

// ---------------------------------------------------------------------------
// A request body, and a declaration
// ---------------------------------------------------------------------------

describe('#873: a type list beside a `$ref` variant of a request body', () => {
  const bodyOf = async (version: Version, schema: Schema): Promise<string> =>
    show(
      operationOf((await parse(documentOf(version, post({ requestBody: body(schema) })))).spec, 'createPet')
        ?.requestBody,
    );

  for (const version of VERSIONS) {
    it(`adds no \`null\` to the body (OAS ${version})`, async () => {
      // The body reads the variant as the reference. Before, the body read a `null` from the
      // type list of each variant, a `$ref` variant included: `nullable<union(Dog | Bird | Cat; …)>`.
      const plain = await bodyOf(version, { oneOf: animals(plainRef) });
      expect(plain).toBe('union(Dog | Bird | Cat; kind {"dog":"Dog","bird":"Bird","cat":"Cat"})');
      for (const type of [['object', 'null'], ['null'], 'null']) {
        expect(await bodyOf(version, { oneOf: animals(typedNull(type)) }), JSON.stringify(type)).toBe(plain);
      }
      const typed = post({ requestBody: body({ oneOf: animals(typedNull(['object', 'null'])) }) });
      const twin = post({ requestBody: body({ oneOf: animals(plainRef) }) });
      expectSameReading(await parse(documentOf(version, typed)), await parse(documentOf(version, twin)), version);
    });
  }

  it('keeps the `null` of the type list of an inline variant', async () => {
    const inline = { type: ['object', 'null'], properties: { name: str } };
    expect(await bodyOf('3.1.0', { oneOf: [inline, ref('Bird')] })).toMatchInlineSnapshot(
      `"nullable<union(nullable<CreatePetRequest> | Bird)>"`,
    );
  });
});

describe('#873: a declaration is no variant of a union', () => {
  for (const version of VERSIONS) {
    it(`reads no rejection of \`null\` from \`type: null\` beside the \`$ref\` of an own declaration (OAS ${version})`, async () => {
      // The own `kind` pins no value, and each variant pins one value or `null`. The variant is
      // the narrower declaration when the own declaration forbids no `null` (`forbidsNull`).
      // `{ $ref: Name, type: 'null' }` forbids none, as the plain `$ref`. That reader asked
      // `isNullSchema`, which is now `false` for a `$ref`: it asks the `type` itself.
      const site = SITES['on its own: the own declaration beside a union']!;
      const lines: string[] = [];
      for (const [label, type] of NULL_TYPES) {
        const { spec } = await parse(documentOf(version, site(typedNull(type))));
        lines.push(
          `${label}: ${names(spec)
            .map((name) => `${name}.kind: ${show(fieldOf(spec, name, 'kind'))}`)
            .join(', ')}`,
        );
      }
      expect(lines.join('\n')).toBe(
        [
          `type: 'null': Pet.kind: (none), PetF.kind: nullable<"cat">, DogPetF.kind: nullable<"dog">`,
          `type: ['null']: Pet.kind: (none), PetF.kind: nullable<"cat">, DogPetF.kind: nullable<"dog">`,
        ].join('\n'),
      );
    });
  }
});

// ---------------------------------------------------------------------------
// What stays, and the limits of the rule
// ---------------------------------------------------------------------------

describe('#873: the limits of the rule', () => {
  const tagOf = async (version: Version, variant: unknown): Promise<{ tag: string; warnings: string[] }> => {
    const { spec, warnings } = await parse(documentOf(version, { pet: { tag: { oneOf: [variant, int] } } }));
    return { tag: show(fieldOf(spec, 'Pet', 'tag')), warnings };
  };

  it('keeps each spelling of the `null` variant that writes no `$ref`', async () => {
    for (const variant of [
      { type: 'null' },
      { type: ['null'] },
      { const: null },
      { enum: [null] },
      { type: 'null', description: 'Nothing.' },
      { type: 'null', allOf: [{ description: 'Nothing.' }] },
    ]) {
      expect((await tagOf('3.1.0', variant)).tag, JSON.stringify(variant)).toBe('nullable<integer>');
    }
  });

  it('leaves `{ $ref: Described, type: null }` a `null` variant in OAS 3.1, where `Described` only annotates', async () => {
    // An OAS 3.1 document reads such a `$ref` with the keywords beside it: the parser writes it
    // as `{ type: 'null', allOf: [{ $ref: Described }] }` before a reader runs. An OAS 3.0
    // document ignores the keywords beside the `$ref`, and the variant is the plain `$ref`.
    const typed = { ...ref('Described'), type: 'null' };
    expect((await tagOf('3.1.0', typed)).tag).toBe('nullable<integer>');
    expect((await tagOf('3.1.0', { type: 'null', allOf: [ref('Described')] })).tag).toBe('nullable<integer>');
    // Before, this was `nullable<integer>` too.
    expect((await tagOf('3.0.3', typed)).tag).toBe('union(unknown | integer)');
    expect(await tagOf('3.0.3', typed)).toEqual(await tagOf('3.0.3', ref('Described')));
  });

  it('reads a `$ref` to a `null` component as the plain `$ref` to it', async () => {
    for (const version of VERSIONS) {
      const plain = await tagOf(version, ref('Nothing'));
      // Since #917, the plain `$ref` is the `null` variant, as `{ type: 'null' }` in its place is.
      // Before #917, the two spellings were `union(nullable<Nothing> | integer)`.
      expect(plain.tag, version).toBe('nullable<integer>');
      for (const [label, type] of NULL_TYPES) {
        expect(await tagOf(version, { ...ref('Nothing'), type }), `${version}, ${label}`).toEqual(plain);
      }
    }
  });

  it('leaves `type: null` beside a composition a `null` variant', async () => {
    // Not a subject of #873: the rule is for a keyword beside a `$ref`. On a field, the two
    // spellings of the `type` beside this `allOf` give two types (`Kind`, `nullable<unknown>`).
    for (const version of VERSIONS) {
      for (const variant of [
        { type: 'null', allOf: [ref('Kind')] },
        { type: ['null'], allOf: [ref('Kind')] },
        { type: 'null', oneOf: [ref('Kind')] },
        { type: 'null', anyOf: [ref('Kind'), ref('Owner')] },
      ]) {
        expect((await tagOf(version, variant)).tag, `${version}, ${JSON.stringify(variant)}`).toBe('nullable<integer>');
      }
    }
  });

  it('reads a `$ref` that is no string by the test of `classifyInlineSchema`', async () => {
    // A truthy `$ref` is a `$ref` to each reader: the variant is the reference, which names no
    // component, as the plain twin is. Before, `type: null` beside it made a `null` variant with
    // no warning. A falsy `$ref` is no `$ref` to a reader, and the `type` makes a `null` variant.
    const lines: string[] = [];
    for (const value of [true, 1, [], {}, false, 0, '', null]) {
      const typed = await tagOf('3.1.0', { $ref: value, type: 'null' });
      const list = await tagOf('3.1.0', { $ref: value, type: ['null'] });
      expect(list, JSON.stringify(value)).toEqual(typed);
      if (value) expect(typed, JSON.stringify(value)).toEqual(await tagOf('3.1.0', { $ref: value }));
      lines.push(`${JSON.stringify(value)}: ${typed.tag}${typed.warnings.length > 0 ? ' (1 warning)' : ''}`);
      for (const warning of typed.warnings) expect(warning).toContain('Unresolved schema $ref');
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "true: union(unknown | integer) (1 warning)
      1: union(unknown | integer) (1 warning)
      []: union(unknown | integer) (1 warning)
      {}: union(unknown | integer) (1 warning)
      false: nullable<integer>
      0: nullable<integer>
      "": nullable<integer>
      null: nullable<integer>"
    `);
  });

  it('answers the test of a `null` variant', () => {
    const kind = '#/components/schemas/Kind';
    const answers = (
      [
        { $ref: kind, type: 'null' },
        { $ref: kind, type: ['null'] },
        { $ref: kind, const: null },
        { $ref: kind, enum: [null] },
        { $ref: kind, type: ['string', 'null'] },
        { $ref: kind },
        { type: 'null' },
        { type: ['null'] },
        { type: 'null', description: 'Nothing.' },
        { const: null },
        { enum: [null] },
        { type: ['string', 'null'] },
        { type: 'string', const: null },
        { $ref: '', type: 'null' },
      ] as unknown as SchemaObject[]
    ).map((schema) => `${JSON.stringify(schema)}: ${isNullSchema(schema)}`);
    expect(answers.join('\n')).toMatchInlineSnapshot(`
      "{"$ref":"#/components/schemas/Kind","type":"null"}: false
      {"$ref":"#/components/schemas/Kind","type":["null"]}: false
      {"$ref":"#/components/schemas/Kind","const":null}: false
      {"$ref":"#/components/schemas/Kind","enum":[null]}: false
      {"$ref":"#/components/schemas/Kind","type":["string","null"]}: false
      {"$ref":"#/components/schemas/Kind"}: false
      {"type":"null"}: true
      {"type":["null"]}: true
      {"type":"null","description":"Nothing."}: true
      {"const":null}: true
      {"enum":[null]}: true
      {"type":["string","null"]}: false
      {"type":"string","const":null}: false
      {"$ref":"","type":"null"}: true"
    `);
  });
});
