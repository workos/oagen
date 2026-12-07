import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import { diffSpecs } from '../../src/differ/diff.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up F04 of #814: the parser typed one request body schema in two
 * ways. One function typed the schema of the media type that `requestBody`
 * comes from (the pick). The parser typed the schema of each other media
 * type as it types a field. So an inline `oneOf` had two types in one
 * operation. Outside the pick it had a `compositionKind`, a discriminator
 * that the parser found, no fold into one object, and other variant names.
 *
 * Now one function types the schema of each media type. The oracle of this
 * file: a media type outside the pick has the type that the same schema has
 * as `requestBody` when it is the only media type. Only the names contain
 * the media type.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const MULTIPART_TYPE = 'multipart/form-data';
const CSV_TYPE = 'text/csv';
const XML_TYPE = 'application/xml';
/** The part of a model name that a media type outside the pick adds (`mediaTypeNameFragment`). */
const FRAGMENTS: Record<string, string> = {
  [FORM_TYPE]: 'ApplicationXWwwFormUrlencoded',
  [MULTIPART_TYPE]: 'MultipartFormData',
  [CSV_TYPE]: 'TextCsv',
  [XML_TYPE]: 'ApplicationXml',
};

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

interface Parsed {
  spec: ApiSpec;
  warnings: string[];
}

/** The IR of `doc` and each warning of the parser. */
async function parse(doc: unknown, options: Parameters<typeof parseSpec>[1] = {}): Promise<Parsed> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-f04-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    return { spec: await parseSpec(file, options), warnings };
  } finally {
    console.warn = warn;
  }
}

type Schema = Record<string, unknown>;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str = { type: 'string' };
const obj = (properties: Schema, extra: Schema = {}): Schema => ({ type: 'object', properties, ...extra });
/** A property with one value: `const` in OpenAPI 3.1, an `enum` of one value in 3.0. */
const pinned = (version: Version, value: string): Schema =>
  version === '3.0.3' ? { type: 'string', enum: [value] } : { type: 'string', const: value };
/** An object that has `kind` with one value, and `name`. */
const kindObject = (version: Version, kind: string, extra: Schema = {}): Schema =>
  obj({ kind: pinned(version, kind), name: str }, { required: ['kind'], ...extra });
const MARK = { 'x-public-client': true };

/** The component models, and `ZooDog`, the model of the field `Zoo.dog`. */
const COMPONENTS = ['AnyPet', 'Bird', 'Dog', 'Pet', 'Size', 'Zoo', 'ZooDog'];
const components = (version: Version, extra: Schema = {}): Schema => ({
  AnyPet: { oneOf: [ref('Dog'), ref('Bird')] },
  Bird: kindObject(version, 'bird'),
  Dog: kindObject(version, 'dog', MARK),
  Pet: obj({ id: str }),
  Size: { type: 'string', enum: ['small', 'large'] },
  Zoo: obj({ dog: kindObject(version, 'zoo') }),
  ...extra,
});

interface DocOptions {
  version?: Version;
  /** `null`: no `operationId`, so the names come from the path. */
  operationId?: string | null;
  schemas?: Schema;
  operation?: Schema;
  paths?: Schema;
}

/** `POST /pets` with the request body `content`: one schema for each media type. */
function petsDoc(content: Record<string, unknown>, options: DocOptions = {}): Schema {
  const { version = '3.1.0', operationId = 'createPet', schemas, operation, paths } = options;
  return {
    openapi: version,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          ...(operationId === null ? {} : { operationId }),
          tags: ['Pets'],
          requestBody: {
            required: true,
            content: Object.fromEntries(Object.entries(content).map(([type, schema]) => [type, { schema }])),
          },
          responses: { 204: { description: 'ok' } },
          ...operation,
        },
      },
      ...paths,
    },
    components: { schemas: components(version, schemas) },
  };
}

const opsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opOf = (spec: ApiSpec, name = 'createPet'): Operation => {
  const op = opsOf(spec).find((o) => o.name === name);
  expect(op, name).toBeDefined();
  return op!;
};
/** The type of the media type `contentType` in `requestBodyContents`. */
const entryOf = (op: Operation, contentType: string): TypeRef | undefined =>
  op.requestBodyContents?.find((c) => c.contentType === contentType)?.type;

/** One line for a type: the names, and each key of a union that an emitter can read. */
function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return JSON.stringify(type.value);
    case 'union': {
      const keys: string[] = [];
      if (type.compositionKind) keys.push(`compositionKind ${type.compositionKind}`);
      if (type.discriminator) {
        keys.push(`discriminator ${type.discriminator.property} ${JSON.stringify(type.discriminator.mapping)}`);
      }
      return `union(${type.variants.map(show).join(' | ')}${keys.map((key) => `; ${key}`).join('')})`;
    }
    case 'primitive':
      return type.format ? `${type.type}:${type.format}` : type.type;
  }
}

const showModel = (model: Model): string => {
  const fields = model.fields.map((f) => `${f.name}${f.required ? '' : '?'}: ${show(f.type)}`).join(', ');
  return `model ${model.name} { ${fields} }`;
};

/** The request body of each operation, and each model and enum that is not a component of `components`. */
function requestSide({ spec, warnings }: Parsed): string[] {
  const lines: string[] = [];
  for (const op of opsOf(spec)) {
    lines.push(`${op.name}: requestBody ${show(op.requestBody)}`);
    for (const content of op.requestBodyContents ?? []) {
      const shared = content.type === op.requestBody ? ' (the TypeRef of requestBody)' : '';
      lines.push(`  ${content.contentType}: ${show(content.type)}${shared}`);
    }
  }
  for (const model of spec.models) if (!COMPONENTS.includes(model.name)) lines.push(showModel(model));
  for (const e of spec.enums) {
    if (!COMPONENTS.includes(e.name)) lines.push(`enum ${e.name} [${e.values.map((v) => v.value).join(', ')}]`);
  }
  for (const warning of warnings) lines.push(`warning: ${warning}`);
  return lines;
}

/**
 * What the parser gives for one media type, without the name of the media
 * type: its type, each inline model and enum of the document, and each
 * warning. `contentType` `undefined` reads `requestBody`.
 */
function typed({ spec, warnings }: Parsed, contentType: string | undefined, fragment: string): unknown {
  const [op] = opsOf(spec);
  const type = contentType === undefined ? op.requestBody : entryOf(op, contentType);
  const view = {
    type: type ?? null,
    models: spec.models.filter((m) => !COMPONENTS.includes(m.name)),
    enums: spec.enums.filter((e) => !COMPONENTS.includes(e.name)),
    warnings,
  };
  return JSON.parse(JSON.stringify(view).split(`${fragment}Request`).join('Request'));
}

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#f04: the document of the follow-up, OpenAPI %s', (version) => {
  // One inline `oneOf` with the same two variants under two media types.
  const union = (): Schema => ({ oneOf: [kindObject(version, 'dog'), kindObject(version, 'bird')] });
  // A `const` names its variant. An `enum` of one value does not: the variants get the name of
  // the body and a number.
  const names =
    version === '3.1.0'
      ? {
          json: ['DogCreatePetRequest', 'BirdCreatePetRequest'],
          form: [
            'DogCreatePetApplicationXWwwFormUrlencodedRequest',
            'BirdCreatePetApplicationXWwwFormUrlencodedRequest',
          ],
        }
      : {
          json: ['CreatePetRequest', 'CreatePetRequest2'],
          form: ['CreatePetApplicationXWwwFormUrlencodedRequest', 'CreatePetApplicationXWwwFormUrlencodedRequest2'],
        };
  // #g22: the union has the two keys that a field of the same schema has. F04 pinned a union
  // without them.
  const unionOf = ([dog, bird]: string[]): string =>
    `union(${dog} | ${bird}; compositionKind oneOf; discriminator kind {"dog":"${dog}","bird":"${bird}"})`;
  const jsonUnion = unionOf(names.json);
  const formUnion = unionOf(names.form);

  it('gives the form body the type of the JSON body, with the names of its media type', async () => {
    const op = opOf((await parse(petsDoc({ [JSON_TYPE]: union(), [FORM_TYPE]: union() }, { version }))).spec);
    expect(show(op.requestBody)).toBe(jsonUnion);
    // Before the fix: `union(CreatePetApplicationXWwwFormUrlencodedRequest |
    // BirdCreatePetApplicationXWwwFormUrlencodedRequest; compositionKind oneOf; discriminator kind {...})`.
    expect(show(entryOf(op, FORM_TYPE))).toBe(formUnion);
    expect(entryOf(op, JSON_TYPE)).toBe(op.requestBody);
  });

  it('gives each media type the same type in the other order of the media types', async () => {
    const written = await parse(petsDoc({ [JSON_TYPE]: union(), [FORM_TYPE]: union() }, { version }));
    const swapped = await parse(petsDoc({ [FORM_TYPE]: union(), [JSON_TYPE]: union() }, { version }));
    const [a, b] = [opOf(written.spec), opOf(swapped.spec)];
    expect(b.requestBodyContentTypes).toEqual([FORM_TYPE, JSON_TYPE]);
    expect(b.requestBody).toEqual(a.requestBody);
    expect(entryOf(b, FORM_TYPE)).toEqual(entryOf(a, FORM_TYPE));
    expect(entryOf(b, JSON_TYPE)).toEqual(entryOf(a, JSON_TYPE));
    expect(swapped.spec.models).toEqual(written.spec.models);
  });

  it('gives the form body the same type when it is the only media type, without the media type in the names', async () => {
    const both = await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [FORM_TYPE]: union() }, { version }));
    const alone = await parse(petsDoc({ [FORM_TYPE]: union() }, { version }));
    expect(opOf(alone.spec).requestBodyContentType).toBe(FORM_TYPE);
    expect(show(opOf(alone.spec).requestBody)).toBe(jsonUnion);
    expect(typed(both, FORM_TYPE, FRAGMENTS[FORM_TYPE])).toEqual(typed(alone, undefined, FRAGMENTS[FORM_TYPE]));
  });

  it('prints the whole request side', async () => {
    const parsed = await parse(petsDoc({ [JSON_TYPE]: union(), [FORM_TYPE]: union() }, { version }));
    expect(requestSide(parsed)).toEqual([
      `createPet: requestBody ${jsonUnion}`,
      `  ${JSON_TYPE}: ${jsonUnion} (the TypeRef of requestBody)`,
      `  ${FORM_TYPE}: ${formUnion}`,
      `model ${names.json[0]} { kind: "dog", name?: string }`,
      `model ${names.json[1]} { kind: "bird", name?: string }`,
      `model ${names.form[0]} { kind: "dog", name?: string }`,
      `model ${names.form[1]} { kind: "bird", name?: string }`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// The oracle: a media type outside the pick, and the same schema as `requestBody`
// ---------------------------------------------------------------------------

/** Each way to write a request body. A row marked `moved` had two types before the fix: in each version, or in one. */
const BODIES: Record<string, { schema: (version: Version) => Schema; moved?: true | Version }> = {
  // --- a `oneOf` at the top of the body: two types before the fix
  'oneOf of inline objects that pin `kind`': {
    schema: (v) => ({ oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }),
    moved: true,
  },
  'oneOf of inline objects with an `enum` of one value on `kind`': {
    schema: () => ({ oneOf: [kindObject('3.0.3', 'dog'), kindObject('3.0.3', 'bird')] }),
    moved: true,
  },
  'oneOf of inline objects with other fields and no pin': {
    schema: () => ({ oneOf: [obj({ a: str }), obj({ b: str })] }),
    moved: true,
  },
  'oneOf of inline objects with the same fields and no pin': {
    schema: () => ({ oneOf: [obj({ a: str }), obj({ a: str }, { required: ['a'] })] }),
    moved: true,
  },
  'oneOf of inline objects with titles': {
    schema: (v) => ({
      oneOf: [
        { title: 'DogForm', ...kindObject(v, 'dog') },
        { title: 'BirdForm', ...kindObject(v, 'bird') },
      ],
    }),
    moved: true,
  },
  'oneOf of inline objects, one with a title': {
    schema: () => ({ oneOf: [obj({ a: str }), { title: 'Second', ...obj({ a: str }) }] }),
    moved: true,
  },
  'oneOf of inline objects that pin one value two times': {
    schema: (v) => ({ oneOf: [kindObject(v, 'dog'), kindObject(v, 'dog', { required: ['kind', 'name'] })] }),
    moved: true,
  },
  'oneOf of inline objects whose pins give one name': {
    schema: (v) => ({ oneOf: [kindObject(v, 'big-dog'), kindObject(v, 'big_dog', { required: ['kind', 'name'] })] }),
    moved: true,
  },
  'oneOf of inline objects with the pin on a later property': {
    schema: (v) => ({
      oneOf: [
        obj({ name: str, grant_type: pinned(v, 'password') }),
        obj({ name: str, grant_type: pinned(v, 'refresh_token') }),
      ],
    }),
    moved: true,
  },
  'oneOf of inline objects with nested objects': {
    schema: (v) => ({
      oneOf: [
        obj({ kind: pinned(v, 'dog'), owner: obj({ id: str }) }),
        obj({ kind: pinned(v, 'bird'), owner: obj({ id: str }, { required: ['id'] }) }),
      ],
    }),
    moved: true,
  },
  'oneOf of inline objects with `x-` keys': {
    schema: (v) => ({ 'x-top': 1, oneOf: [kindObject(v, 'dog', MARK), kindObject(v, 'bird', { 'x-note': 'n' })] }),
    moved: true,
  },
  'oneOf of inline objects whose variants are an `allOf`': {
    schema: () => ({
      oneOf: [{ allOf: [ref('Dog'), obj({ a: str })] }, { allOf: [ref('Bird'), obj({ b: str })] }],
    }),
    moved: true,
  },
  'oneOf of refs': { schema: () => ({ oneOf: [ref('Dog'), ref('Bird')] }), moved: true },
  'oneOf of refs with a description and a limit': {
    schema: () => ({ description: 'The pet.', minProperties: 1, oneOf: [ref('Dog'), ref('Bird')] }),
    moved: true,
  },
  'oneOf of refs with a discriminator and a mapping': {
    schema: () => ({
      oneOf: [ref('Dog'), ref('Bird')],
      discriminator: {
        propertyName: 'kind',
        mapping: { dog: '#/components/schemas/Dog', bird: '#/components/schemas/Bird' },
      },
    }),
    moved: true,
  },
  'oneOf of refs with a discriminator and no mapping': {
    schema: () => ({ oneOf: [ref('Dog'), ref('Bird')], discriminator: { propertyName: 'kind' } }),
    moved: true,
  },
  'oneOf of a ref and a JSON Pointer, with a mapping': {
    schema: () => ({
      oneOf: [ref('Dog'), { $ref: '#/components/schemas/Zoo/properties/dog' }],
      discriminator: {
        propertyName: 'kind',
        mapping: { dog: '#/components/schemas/Dog', zoo: '#/components/schemas/Zoo/properties/dog' },
      },
    }),
    moved: true,
  },
  'oneOf of inline objects with a discriminator (the fold into one object)': {
    schema: (v) => ({
      oneOf: [
        kindObject(v, 'dog'),
        obj({ kind: pinned(v, 'bird'), wings: { type: 'integer' } }, { required: ['kind'] }),
      ],
      discriminator: { propertyName: 'kind' },
    }),
    moved: true,
  },
  'oneOf of a ref and an inline object with a discriminator': {
    schema: (v) => ({ oneOf: [ref('Dog'), kindObject(v, 'bird')], discriminator: { propertyName: 'kind' } }),
    moved: true,
  },
  'oneOf of an inline object and a ref with a discriminator and a mapping': {
    schema: (v) => ({
      oneOf: [kindObject(v, 'dog'), ref('Bird')],
      discriminator: { propertyName: 'kind', mapping: { bird: '#/components/schemas/Bird' } },
    }),
    moved: true,
  },
  'oneOf of a ref and an inline object': {
    schema: (v) => ({ oneOf: [ref('Dog'), kindObject(v, 'bird')] }),
    moved: true,
  },
  'nullable oneOf of refs': {
    schema: (v) =>
      v === '3.0.3'
        ? { nullable: true, oneOf: [ref('Dog'), ref('Bird')] }
        : { oneOf: [ref('Dog'), ref('Bird'), { type: 'null' }] },
    moved: true,
  },
  'nullable oneOf of inline objects': {
    schema: (v) =>
      v === '3.0.3'
        ? { nullable: true, oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }
        : { oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird'), { type: 'null' }] },
    moved: true,
  },
  'nullable oneOf of inline objects with a discriminator': {
    schema: (v) =>
      v === '3.0.3'
        ? {
            nullable: true,
            oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')],
            discriminator: { propertyName: 'kind' },
          }
        : {
            oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird'), { type: 'null' }],
            discriminator: { propertyName: 'kind' },
          },
    moved: true,
  },
  'nullable wrapper around one inline object': {
    schema: (v) =>
      v === '3.0.3'
        ? { nullable: true, oneOf: [obj({ name: str }, { description: 'Inner.' })] }
        : { oneOf: [obj({ name: str }, { description: 'Inner.' }), { type: 'null' }] },
    moved: true,
  },
  'oneOf of one inline object': {
    schema: () => ({ description: 'One.', oneOf: [obj({ name: str })] }),
    moved: true,
  },
  'oneOf of one ref': { schema: () => ({ oneOf: [ref('Dog')] }), moved: true },
  'oneOf of a string and a ref': { schema: () => ({ oneOf: [str, ref('Dog')] }), moved: true },
  'oneOf of a ref to an enum and an integer': {
    schema: () => ({ oneOf: [ref('Size'), { type: 'integer' }] }),
    moved: true,
  },
  'oneOf of a const and an object': {
    schema: (v) => ({
      oneOf: [v === '3.0.3' ? { type: 'string', enum: ['none'] } : { const: 'none' }, obj({ name: str })],
    }),
    moved: true,
  },
  'oneOf of an array of objects, a map and an object': {
    schema: () => ({
      oneOf: [
        { type: 'array', items: obj({ label: str }) },
        { type: 'object', additionalProperties: obj({ value: str }) },
        obj({ name: str }),
      ],
    }),
    moved: true,
  },
  'oneOf of two arrays of inline objects': {
    schema: () => ({
      oneOf: [
        { type: 'array', items: obj({ a: str }) },
        { type: 'array', items: obj({ b: str }) },
      ],
    }),
    moved: true,
  },
  'oneOf with a nested oneOf variant': {
    schema: (v) => ({ oneOf: [obj({ name: str }), { oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }] }),
    moved: true,
  },
  'oneOf with a nested anyOf variant and an enum variant': {
    schema: () => ({
      oneOf: [{ anyOf: [obj({ a: str }), obj({ b: str })] }, { type: 'string', enum: ['x', 'y'] }, ref('Dog')],
    }),
    moved: true,
  },
  'oneOf with a nullable object variant': {
    schema: (v) => ({
      oneOf: [
        obj({ a: str }),
        v === '3.0.3' ? obj({ b: str }, { nullable: true }) : { oneOf: [obj({ b: str }), { type: 'null' }] },
      ],
    }),
    moved: true,
  },
  'oneOf beside `properties`': {
    schema: (v) => ({ properties: { shared: str }, oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }),
    moved: true,
  },
  'oneOf with no variant': { schema: () => ({ oneOf: [] }), moved: true },
  // --- a `null` beside a `type`: the pick lost it before the fix, and the other media types read it
  'nullable object': {
    schema: (v) =>
      v === '3.0.3' ? obj({ name: str }, { nullable: true }) : { type: ['object', 'null'], properties: { name: str } },
    moved: '3.0.3',
  },
  'object beside `nullable: true` and a `type`': { schema: () => obj({ name: str }, { nullable: true }), moved: true },
  'oneOf of refs beside `type: object` and `nullable: true`': {
    schema: () => ({ type: 'object', nullable: true, oneOf: [ref('Dog'), ref('Bird')] }),
    moved: true,
  },
  'oneOf of inline objects beside `type: object` and `nullable: true`': {
    schema: (v) => ({ type: 'object', nullable: true, oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }),
    moved: true,
  },
  'oneOf of refs beside a nullable `type`': {
    schema: (v) =>
      v === '3.0.3'
        ? { type: 'object', nullable: true, description: 'A pet.', oneOf: [ref('Dog'), ref('Bird')] }
        : { type: ['object', 'null'], oneOf: [ref('Dog'), ref('Bird')] },
    moved: true,
  },
  'oneOf of inline objects with a discriminator beside a nullable `type`': {
    schema: (v) => ({
      ...(v === '3.0.3' ? { type: 'object', nullable: true } : { type: ['object', 'null'] }),
      oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')],
      discriminator: { propertyName: 'kind' },
    }),
    moved: true,
  },
  'oneOf of one inline object beside `nullable: true` and a `type`': {
    schema: () => ({ type: 'object', nullable: true, oneOf: [obj({ name: str })] }),
    moved: true,
  },
  // --- a `$ref` with a keyword beside it: the pick lost the `$ref` before the fix
  '$ref beside `type: object` and `properties`': {
    schema: () => ({ ...ref('Dog'), type: 'object', properties: { note: str } }),
    moved: true,
  },
  '$ref beside `properties`': { schema: () => ({ ...ref('Dog'), properties: { note: str } }), moved: true },
  '$ref beside a oneOf of refs': { schema: () => ({ ...ref('Pet'), oneOf: [ref('Dog'), ref('Bird')] }), moved: true },
  '$ref beside a oneOf of inline objects': {
    schema: (v) => ({ ...ref('Pet'), oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }),
    moved: true,
  },
  '$ref beside a oneOf of inline objects with a discriminator': {
    schema: (v) => ({
      ...ref('Pet'),
      oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')],
      discriminator: { propertyName: 'kind' },
    }),
    moved: true,
  },
  // --- `properties` beside another keyword that can type the schema, with no `type`: two types before the fix
  '`properties` beside an `enum`': { schema: () => ({ properties: { note: str }, enum: ['x', 'y'] }), moved: true },
  '`properties` beside a `const`': { schema: () => ({ properties: { note: str }, const: 'x' }), moved: true },
  '`properties` beside `items`': {
    schema: () => ({ properties: { note: str }, items: obj({ label: str }) }),
    moved: true,
  },
  // --- each other body: one type before the fix too
  object: { schema: () => obj({ name: str }) },
  'object with a nested object, an array of objects and an enum': {
    schema: () =>
      obj(
        {
          owner: obj({ id: str }),
          toys: { type: 'array', items: obj({ label: str }) },
          size: { type: 'string', enum: ['small', 'large'] },
        },
        { required: ['owner'] },
      ),
  },
  'object with a description, a limit and `deprecated`': {
    schema: () =>
      obj({ name: { type: 'string', maxLength: 5 } }, { description: 'A pet.', minProperties: 1, deprecated: true }),
  },
  'object with a field that is a oneOf of inline objects': {
    schema: (v) => obj({ pet: { oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }, owner: obj({ id: str }) }),
  },
  'object with a field that is a oneOf of inline objects with titles': {
    schema: (v) =>
      obj({
        pet: {
          oneOf: [
            { title: 'DogForm', ...kindObject(v, 'dog') },
            { title: 'BirdForm', ...kindObject(v, 'bird') },
          ],
        },
      }),
  },
  'object with an `allOf` beside its properties': {
    schema: () => ({ allOf: [ref('Dog')], properties: { extra: str } }),
  },
  'oneOf of string consts (an enum)': {
    schema: (v) =>
      v === '3.0.3'
        ? {
            oneOf: [
              { type: 'string', enum: ['a'] },
              { type: 'string', enum: ['b'] },
            ],
          }
        : { oneOf: [{ const: 'a' }, { const: 'b' }] },
  },
  'oneOf beside an allOf': { schema: () => ({ allOf: [ref('Dog')], oneOf: [obj({ a: str }), obj({ b: str })] }) },
  'oneOf beside an anyOf': {
    schema: () => ({ oneOf: [ref('Dog'), ref('Bird')], anyOf: [obj({ a: str }), obj({ b: str })] }),
  },
  'anyOf of refs': { schema: () => ({ anyOf: [ref('Dog'), ref('Bird')] }) },
  'anyOf of inline objects that pin `kind`': {
    schema: (v) => ({ anyOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }),
  },
  'anyOf of one inline object': { schema: () => ({ anyOf: [obj({ name: str })] }) },
  'allOf of a ref and an inline object': { schema: () => ({ allOf: [ref('Dog'), obj({ extra: str })] }) },
  'allOf with a oneOf member': {
    schema: (v) => ({ allOf: [obj({ a: str }), { oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }] }),
  },
  'nullable wrapper around a ref': {
    schema: (v) =>
      v === '3.0.3' ? { nullable: true, allOf: [ref('Dog')] } : { oneOf: [ref('Dog'), { type: 'null' }] },
  },
  'array of inline objects': { schema: () => ({ type: 'array', items: obj({ name: str }) }) },
  'array of a oneOf of inline objects': {
    schema: (v) => ({ type: 'array', items: { oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] } }),
  },
  'map of inline objects': { schema: () => ({ type: 'object', additionalProperties: obj({ name: str }) }) },
  ref: { schema: () => ref('Dog') },
  '$ref beside a description': { schema: () => ({ ...ref('Dog'), description: 'The dog.' }) },
  '`properties` beside `nullable: true` and no `type`': {
    schema: () => ({ nullable: true, properties: { name: str } }),
  },
  'ref to a oneOf component': { schema: () => ref('AnyPet') },
  string: { schema: () => str },
  'inline enum': { schema: () => ({ type: 'string', enum: ['a', 'b'] }) },
  'empty schema': { schema: () => ({}) },
};

describe.each(VERSIONS)('#f04: one schema has one type in each media type, OpenAPI %s', (version) => {
  // A row with `(two types before the fix)` in its name failed before the fix. Each other row
  // passed: it holds what must not change.
  const rows = Object.entries(BODIES).map(
    ([label, body]) =>
      [body.moved === true || body.moved === version ? `${label} (two types before the fix)` : label, body] as const,
  );
  const FORM = FRAGMENTS[FORM_TYPE];
  const XML = FRAGMENTS[XML_TYPE];
  /** A view without the warning that says the parser reads no media type of the body as `requestBody`. */
  const withoutUnreadWarning = (view: unknown): unknown => {
    const { warnings, ...rest } = view as { warnings: string[] };
    return { ...rest, warnings: warnings.filter((warning) => !warning.includes('is not read as requestBody')) };
  };

  it.each(rows)('%s', async (_label, body) => {
    const schema = (): Schema => body.schema(version);
    // What `requestBody` is when the schema is the only media type of the body.
    const alone = await parse(petsDoc({ [JSON_TYPE]: schema() }, { version }));
    // The schema outside the pick. The JSON body is a `$ref`, which makes no model.
    const second = await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [FORM_TYPE]: schema() }, { version }));
    expect(opOf(second.spec).requestBody).toEqual({ kind: 'model', name: 'Pet' });
    expect(typed(second, FORM_TYPE, FORM)).toEqual(typed(alone, undefined, FORM));
    // The other order of the two media types.
    const swapped = await parse(petsDoc({ [FORM_TYPE]: schema(), [JSON_TYPE]: ref('Pet') }, { version }));
    expect(typed(swapped, FORM_TYPE, FORM)).toEqual(typed(alone, undefined, FORM));
    // A media type that the parser does not read as `requestBody`, alone: the body is in
    // `requestBodyContents` only.
    const unread = await parse(petsDoc({ [XML_TYPE]: schema() }, { version }));
    expect(opOf(unread.spec).requestBody).toBeUndefined();
    expect(withoutUnreadWarning(typed(unread, XML_TYPE, XML))).toEqual(typed(alone, undefined, XML));
    // An operation without an `operationId`: the names come from the path.
    const pathNamed = { version, operationId: null };
    const aloneByPath = await parse(petsDoc({ [JSON_TYPE]: schema() }, pathNamed));
    const secondByPath = await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [FORM_TYPE]: schema() }, pathNamed));
    expect(typed(secondByPath, FORM_TYPE, FORM)).toEqual(typed(aloneByPath, undefined, FORM));
  });
});

// ---------------------------------------------------------------------------
// The names of the inline variants, and the keys of the union
// ---------------------------------------------------------------------------

describe('#f04: a `oneOf` outside the pick is the union that the pick gives', () => {
  const second = async (schema: Schema, options: DocOptions = {}): Promise<string[]> =>
    requestSide(await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: schema }, options))).slice(2);
  const pin = (kind: string, extra: Schema = {}): Schema => kindObject('3.1.0', kind, extra);

  it('names a variant from the string const of a property, before the name of the body', async () => {
    // Before the fix: `union(CreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; compositionKind oneOf;
    // discriminator kind {"dog":"CreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})`.
    expect(await second({ oneOf: [pin('dog'), pin('bird')] })).toMatchInlineSnapshot(`
      [
        "  text/csv: union(DogCreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})",
        "model DogCreatePetTextCsvRequest { kind: "dog", name?: string }",
        "model BirdCreatePetTextCsvRequest { kind: "bird", name?: string }",
      ]
    `);
  });

  it('names a variant without a const from its content: the name of the body, a property, a number', async () => {
    expect(await second({ oneOf: [obj({ a: str }), obj({ b: str }), obj({ a: str }, { required: ['a'] })] }))
      .toMatchInlineSnapshot(`
        [
          "  text/csv: union(CreatePetTextCsvRequest | CreatePetTextCsvRequestWithB | CreatePetTextCsvRequest3; compositionKind oneOf)",
          "model CreatePetTextCsvRequest { a?: string }",
          "model CreatePetTextCsvRequestWithB { b?: string }",
          "model CreatePetTextCsvRequest3 { a: string }",
        ]
      `);
  });

  it('does not name a variant from its title alone', async () => {
    // Before the fix the titles were the names of the models: `DogForm` and `BirdForm`.
    const titled = (title: string, kind: string): Schema => ({ title, ...pin(kind) });
    expect(await second({ oneOf: [titled('DogForm', 'dog'), titled('BirdForm', 'bird')] })).toMatchInlineSnapshot(`
      [
        "  text/csv: union(DogCreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})",
        "model DogCreatePetTextCsvRequest { kind: "dog", name?: string }",
        "model BirdCreatePetTextCsvRequest { kind: "bird", name?: string }",
      ]
    `);
    const untyped = (title: string, field: string): Schema => ({ title, ...obj({ [field]: str }) });
    expect(await second({ oneOf: [untyped('DogForm', 'bark'), untyped('BirdForm', 'song')] })).toMatchInlineSnapshot(`
      [
        "  text/csv: union(DogFormCreatePetTextCsvRequest | BirdFormCreatePetTextCsvRequest; compositionKind oneOf)",
        "model DogFormCreatePetTextCsvRequest { bark?: string }",
        "model BirdFormCreatePetTextCsvRequest { song?: string }",
      ]
    `);
  });

  it('gives the union `compositionKind` and the discriminator that a field has (#g22)', async () => {
    const refs = [ref('Dog'), ref('Bird')];
    // F04 pinned the union of the pick here: no `compositionKind`, and the mapping of the
    // document only (`union(Dog | Bird)`, `discriminator kind {}`). #g22 gives each `oneOf` body
    // the two keys of a field: the mapping that the parser finds, or the mapping of the document.
    const found =
      '  text/csv: union(Dog | Bird; compositionKind oneOf; discriminator kind {"dog":"Dog","bird":"Bird"})';
    expect(await second({ oneOf: refs })).toEqual([found]);
    expect(await second({ oneOf: refs, discriminator: { propertyName: 'kind' } })).toEqual([found]);
    const mapping = { dog: '#/components/schemas/Dog' };
    expect(await second({ oneOf: refs, discriminator: { propertyName: 'kind', mapping } })).toEqual([
      '  text/csv: union(Dog | Bird; compositionKind oneOf; discriminator kind {"dog":"Dog"})',
    ]);
  });

  it('folds a `oneOf` of inline objects under a `discriminator` into one object', async () => {
    const schema = {
      description: 'A dog or a bird.',
      oneOf: [
        pin('dog'),
        obj({ kind: { const: 'bird' }, wings: { type: 'integer' } }, { required: ['kind', 'wings'] }),
      ],
      discriminator: { propertyName: 'kind' },
    };
    // Before the fix: a union of `CreatePetTextCsvRequest` and `BirdCreatePetTextCsvRequest`.
    expect(await second(schema)).toMatchInlineSnapshot(`
      [
        "  text/csv: CreatePetTextCsvRequest",
        "model CreatePetTextCsvRequest { kind: enum CreatePetTextCsvRequestKind, name?: string, wings?: integer }",
        "enum CreatePetTextCsvRequestKind [dog, bird]",
      ]
    `);
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: schema }));
    expect(spec.models.find((m) => m.name === 'CreatePetTextCsvRequest')?.description).toBe('A dog or a bird.');
  });

  it('keeps the union when the body can be `null`, as the pick does', async () => {
    const schema = { oneOf: [pin('dog'), pin('bird'), { type: 'null' }], discriminator: { propertyName: 'kind' } };
    expect(await second(schema)).toMatchInlineSnapshot(`
      [
        "  text/csv: nullable<union(DogCreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})>",
        "model DogCreatePetTextCsvRequest { kind: "dog", name?: string }",
        "model BirdCreatePetTextCsvRequest { kind: "bird", name?: string }",
      ]
    `);
    // OpenAPI 3.0: `nullable: true` beside the `oneOf` is the `null` variant.
    const flagged = {
      nullable: true,
      oneOf: [kindObject('3.0.3', 'dog'), kindObject('3.0.3', 'bird')],
      discriminator: { propertyName: 'kind' },
    };
    expect(await second(flagged, { version: '3.0.3' })).toMatchInlineSnapshot(`
      [
        "  text/csv: nullable<union(CreatePetTextCsvRequest | CreatePetTextCsvRequest2; compositionKind oneOf; discriminator kind {"dog":"CreatePetTextCsvRequest","bird":"CreatePetTextCsvRequest2"})>",
        "model CreatePetTextCsvRequest { kind: "dog", name?: string }",
        "model CreatePetTextCsvRequest2 { kind: "bird", name?: string }",
      ]
    `);
  });

  it('types each other variant under the name of the body', async () => {
    const schema = {
      oneOf: [
        obj({ name: str }),
        { oneOf: [pin('dog'), pin('bird')] },
        { type: 'array', items: obj({ label: str }) },
        { type: 'string', enum: ['x', 'y'] },
      ],
    };
    expect(await second(schema)).toMatchInlineSnapshot(`
      [
        "  text/csv: union(CreatePetTextCsvRequest | union(CreatePetTextCsvRequestVariant2 | BirdCreatePetTextCsvRequestVariant2; compositionKind oneOf; discriminator kind {"dog":"CreatePetTextCsvRequestVariant2","bird":"BirdCreatePetTextCsvRequestVariant2"}) | CreatePetTextCsvRequestItem[] | enum CreatePetTextCsvRequestVariant4; compositionKind oneOf)",
        "model CreatePetTextCsvRequest { name?: string }",
        "model CreatePetTextCsvRequestVariant2 { kind: "dog", name?: string }",
        "model BirdCreatePetTextCsvRequestVariant2 { kind: "bird", name?: string }",
        "model CreatePetTextCsvRequestItem { label?: string }",
        "enum CreatePetTextCsvRequestVariant4 [x, y]",
      ]
    `);
    // The same names, without the media type, when the schema is `requestBody`.
    const alone = requestSide(await parse(petsDoc({ [JSON_TYPE]: schema }))).slice(1);
    const withoutMediaType = (line: string): string =>
      line.split('TextCsvRequest').join('Request').replace(CSV_TYPE, JSON_TYPE);
    expect((await second(schema)).map(withoutMediaType)).toEqual(
      alone.map((line) => line.replace(' (the TypeRef of requestBody)', '')),
    );
  });

  it('names the variants from the path when the operation has no `operationId`', async () => {
    expect(await second({ oneOf: [pin('dog'), pin('bird')] }, { operationId: null })).toMatchInlineSnapshot(`
      [
        "  text/csv: union(DogPetsPostTextCsvRequest | BirdPetsPostTextCsvRequest; compositionKind oneOf; discriminator kind {"dog":"DogPetsPostTextCsvRequest","bird":"BirdPetsPostTextCsvRequest"})",
        "model DogPetsPostTextCsvRequest { kind: "dog", name?: string }",
        "model BirdPetsPostTextCsvRequest { kind: "bird", name?: string }",
      ]
    `);
  });

  it('gives the names of the variants to `schemaNameTransform`, as the pick does', async () => {
    const union = { oneOf: [pin('dog'), pin('bird')] };
    const options = { schemaNameTransform: (name: string) => `Api${name}` };
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: union, [CSV_TYPE]: union }), options);
    const op = opOf(spec);
    // #g22: the mapping names the models, so it has the names that the transform gives.
    expect(show(op.requestBody)).toBe(
      'union(ApiDogCreatePetRequest | ApiBirdCreatePetRequest; compositionKind oneOf; ' +
        'discriminator kind {"dog":"ApiDogCreatePetRequest","bird":"ApiBirdCreatePetRequest"})',
    );
    // Before the fix: `CreatePetTextCsvRequest` and `BirdCreatePetTextCsvRequest`, which the transform did not get.
    expect(show(entryOf(op, CSV_TYPE))).toBe(
      'union(ApiDogCreatePetTextCsvRequest | ApiBirdCreatePetTextCsvRequest; compositionKind oneOf; ' +
        'discriminator kind {"dog":"ApiDogCreatePetTextCsvRequest","bird":"ApiBirdCreatePetTextCsvRequest"})',
    );
  });

  it('types the same union under three media types with one rule', async () => {
    const union = (): Schema => ({ oneOf: [pin('dog'), pin('bird')] });
    const content = { [CSV_TYPE]: union(), 'application/vnd.pet+json': union(), [MULTIPART_TYPE]: union() };
    // No `application/json`: the pick is the `+json` media type.
    expect(requestSide(await parse(petsDoc(content)))).toMatchInlineSnapshot(`
      [
        "createPet: requestBody union(DogCreatePetRequest | BirdCreatePetRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetRequest","bird":"BirdCreatePetRequest"})",
        "  text/csv: union(DogCreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})",
        "  application/vnd.pet+json: union(DogCreatePetRequest | BirdCreatePetRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetRequest","bird":"BirdCreatePetRequest"}) (the TypeRef of requestBody)",
        "  multipart/form-data: union(DogCreatePetMultipartFormDataRequest | BirdCreatePetMultipartFormDataRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetMultipartFormDataRequest","bird":"BirdCreatePetMultipartFormDataRequest"})",
        "model DogCreatePetRequest { kind: "dog", name?: string }",
        "model BirdCreatePetRequest { kind: "bird", name?: string }",
        "model DogCreatePetTextCsvRequest { kind: "dog", name?: string }",
        "model BirdCreatePetTextCsvRequest { kind: "bird", name?: string }",
        "model DogCreatePetMultipartFormDataRequest { kind: "dog", name?: string }",
        "model BirdCreatePetMultipartFormDataRequest { kind: "bird", name?: string }",
      ]
    `);
  });
});

// ---------------------------------------------------------------------------
// A name that another model has
// ---------------------------------------------------------------------------

describe('#f04: a variant outside the pick steps around a name that another shape has', () => {
  const pin = (kind: string, extra: Schema = {}): Schema => kindObject('3.1.0', kind, extra);
  const csv = (schema: Schema): Record<string, unknown> => ({ [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: schema });
  const lines = async (doc: Schema): Promise<string[]> => requestSide(await parse(doc));

  it('numbers a const-named variant when a component of another shape has its name', async () => {
    const doc = petsDoc(csv({ oneOf: [pin('dog'), pin('bird')] }), {
      schemas: { DogCreatePetTextCsvRequest: obj({ other: str }) },
    });
    expect(await lines(doc)).toMatchInlineSnapshot(`
      [
        "createPet: requestBody Pet",
        "  application/json: Pet (the TypeRef of requestBody)",
        "  text/csv: union(DogCreatePetTextCsvRequest2 | BirdCreatePetTextCsvRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetTextCsvRequest2","bird":"BirdCreatePetTextCsvRequest"})",
        "model DogCreatePetTextCsvRequest { other?: string }",
        "model DogCreatePetTextCsvRequest2 { kind: "dog", name?: string }",
        "model BirdCreatePetTextCsvRequest { kind: "bird", name?: string }",
      ]
    `);
  });

  it('shares a component of the same shape', async () => {
    const doc = petsDoc(csv({ oneOf: [pin('dog'), pin('bird')] }), {
      schemas: { DogCreatePetTextCsvRequest: pin('dog') },
    });
    expect(await lines(doc)).toMatchInlineSnapshot(`
      [
        "createPet: requestBody Pet",
        "  application/json: Pet (the TypeRef of requestBody)",
        "  text/csv: union(DogCreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})",
        "model DogCreatePetTextCsvRequest { kind: "dog", name?: string }",
        "model BirdCreatePetTextCsvRequest { kind: "bird", name?: string }",
      ]
    `);
  });

  it('numbers the variant that has the name of the body, and not the others', async () => {
    const doc = petsDoc(csv({ oneOf: [obj({ a: str }), obj({ b: str })] }), {
      schemas: { CreatePetTextCsvRequest: obj({ other: str }) },
    });
    // The pick does the same beside a model of its own operation: `CreatePetRequest2`, `CreatePetRequestWithB`.
    expect(await lines(doc)).toMatchInlineSnapshot(`
      [
        "createPet: requestBody Pet",
        "  application/json: Pet (the TypeRef of requestBody)",
        "  text/csv: union(CreatePetTextCsvRequest2 | CreatePetTextCsvRequestWithB; compositionKind oneOf)",
        "model CreatePetTextCsvRequest { other?: string }",
        "model CreatePetTextCsvRequest2 { a?: string }",
        "model CreatePetTextCsvRequestWithB { b?: string }",
      ]
    `);
  });

  it('steps around the body of another operation, in each order of the paths', async () => {
    const other = {
      post: {
        operationId: 'createPetTextCsv',
        tags: ['Pets'],
        requestBody: { content: { [JSON_TYPE]: { schema: obj({ other: str }) } } },
        responses: { 204: { description: 'ok' } },
      },
    };
    const first = petsDoc(csv({ oneOf: [obj({ a: str }), obj({ b: str })] }), { paths: { '/csv': other } });
    const { '/pets': pets, ...rest } = first.paths as Record<string, unknown>;
    const second = { ...first, paths: { ...rest, '/pets': pets } };
    const expected = [
      'model CreatePetTextCsvRequest { other?: string }',
      'model CreatePetTextCsvRequest2 { a?: string }',
      'model CreatePetTextCsvRequestWithB { b?: string }',
    ];
    for (const doc of [first, second]) {
      const { spec } = await parse(doc);
      expect(show(entryOf(opOf(spec), CSV_TYPE))).toBe(
        'union(CreatePetTextCsvRequest2 | CreatePetTextCsvRequestWithB; compositionKind oneOf)',
      );
      expect(show(opOf(spec, 'createPetTextCsv').requestBody)).toBe('CreatePetTextCsvRequest');
      expect(
        spec.models
          .filter((m) => !COMPONENTS.includes(m.name))
          .map(showModel)
          .sort(),
      ).toEqual(expected);
    }
  });

  it('moves the whole body to the next name when a nested model has the name of a component', async () => {
    const doc = petsDoc(
      csv({ oneOf: [pin('dog', { properties: { kind: { const: 'dog' }, owner: obj({ id: str }) } }), pin('bird')] }),
      {
        schemas: { DogCreatePetTextCsvRequestOwner: obj({ other: str }) },
      },
    );
    expect(await lines(doc)).toMatchInlineSnapshot(`
      [
        "createPet: requestBody Pet",
        "  application/json: Pet (the TypeRef of requestBody)",
        "  text/csv: union(DogCreatePetTextCsvRequest2 | BirdCreatePetTextCsvRequest2; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetTextCsvRequest2","bird":"BirdCreatePetTextCsvRequest2"})",
        "model DogCreatePetTextCsvRequestOwner { other?: string }",
        "model DogCreatePetTextCsvRequest2 { kind: "dog", owner?: DogCreatePetTextCsvRequest2Owner }",
        "model DogCreatePetTextCsvRequest2Owner { id?: string }",
        "model BirdCreatePetTextCsvRequest2 { kind: "bird", name?: string }",
      ]
    `);
  });

  it('moves the folded object and its enum to the next name', async () => {
    const fold = { oneOf: [pin('dog'), pin('bird')], discriminator: { propertyName: 'kind' } };
    const doc = petsDoc(csv(fold), { schemas: { CreatePetTextCsvRequest: obj({ other: str }) } });
    expect(await lines(doc)).toMatchInlineSnapshot(`
      [
        "createPet: requestBody Pet",
        "  application/json: Pet (the TypeRef of requestBody)",
        "  text/csv: CreatePetTextCsvRequest2",
        "model CreatePetTextCsvRequest { other?: string }",
        "model CreatePetTextCsvRequest2 { kind: enum CreatePetTextCsvRequest2Kind, name?: string }",
        "enum CreatePetTextCsvRequest2Kind [dog, bird]",
      ]
    `);
  });

  it('keeps the name of the enum of the folded object for the enum, beside a parameter model of that name', async () => {
    // The parser holds the enum names of each deferred site before a model takes a name. It reads
    // the body outside the pick there with the function that types it, so this enum is in the list.
    const fold = { oneOf: [pin('dog'), pin('bird')], discriminator: { propertyName: 'kind' } };
    const parameters = [{ name: 'create_pet_text_csv_request_kind', in: 'query', schema: obj({ q: str }) }];
    const { spec } = await parse(petsDoc(csv(fold), { operation: { parameters } }));
    expect(spec.enums.map((e) => e.name).filter((name) => name !== 'Size')).toEqual(['CreatePetTextCsvRequestKind']);
    expect(show(opOf(spec).queryParams[0].type)).toBe('PetsCreatePetTextCsvRequestKind');
    expect(spec.models.filter((m) => !COMPONENTS.includes(m.name)).map(showModel)).toEqual([
      'model CreatePetTextCsvRequest { kind: enum CreatePetTextCsvRequestKind, name?: string }',
      'model PetsCreatePetTextCsvRequestKind { q?: string }',
    ]);
  });

  it('shares the models of two spellings of one media type, and steps when the shapes differ', async () => {
    const union = (...kinds: string[]): Schema => ({ oneOf: kinds.map((kind) => pin(kind)) });
    const same = { [JSON_TYPE]: ref('Pet'), [XML_TYPE]: union('dog', 'bird'), 'APPLICATION/XML': union('dog', 'bird') };
    expect(await lines(petsDoc(same))).toMatchInlineSnapshot(`
      [
        "createPet: requestBody Pet",
        "  application/json: Pet (the TypeRef of requestBody)",
        "  application/xml: union(DogCreatePetApplicationXmlRequest | BirdCreatePetApplicationXmlRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetApplicationXmlRequest","bird":"BirdCreatePetApplicationXmlRequest"})",
        "  APPLICATION/XML: union(DogCreatePetApplicationXmlRequest | BirdCreatePetApplicationXmlRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetApplicationXmlRequest","bird":"BirdCreatePetApplicationXmlRequest"})",
        "model DogCreatePetApplicationXmlRequest { kind: "dog", name?: string }",
        "model BirdCreatePetApplicationXmlRequest { kind: "bird", name?: string }",
      ]
    `);
    const other = {
      [JSON_TYPE]: ref('Pet'),
      [XML_TYPE]: union('dog', 'bird'),
      'APPLICATION/XML': { oneOf: [pin('dog', { required: ['kind', 'name'] }), pin('cat')] },
    };
    expect(await lines(petsDoc(other))).toMatchInlineSnapshot(`
      [
        "createPet: requestBody Pet",
        "  application/json: Pet (the TypeRef of requestBody)",
        "  application/xml: union(DogCreatePetApplicationXmlRequest | BirdCreatePetApplicationXmlRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetApplicationXmlRequest","bird":"BirdCreatePetApplicationXmlRequest"})",
        "  APPLICATION/XML: union(DogCreatePetApplicationXmlRequest2 | CatCreatePetApplicationXmlRequest; compositionKind oneOf; discriminator kind {"dog":"DogCreatePetApplicationXmlRequest2","cat":"CatCreatePetApplicationXmlRequest"})",
        "model DogCreatePetApplicationXmlRequest { kind: "dog", name?: string }",
        "model BirdCreatePetApplicationXmlRequest { kind: "bird", name?: string }",
        "model DogCreatePetApplicationXmlRequest2 { kind: "dog", name: string }",
        "model CatCreatePetApplicationXmlRequest { kind: "cat", name?: string }",
      ]
    `);
    // The names do not follow the order of the two keys in the document.
    const { [XML_TYPE]: lower, 'APPLICATION/XML': upper, ...rest } = other;
    const swapped = requestSide(await parse(petsDoc({ ...rest, 'APPLICATION/XML': upper, [XML_TYPE]: lower })));
    expect(swapped.filter((line) => line.includes('/xml:') || line.includes('/XML:')).sort()).toEqual(
      (await lines(petsDoc(other))).filter((line) => line.includes('/xml:') || line.includes('/XML:')).sort(),
    );
  });

  it('gives each warning one time for a body that the parser types more than one time', async () => {
    const taken = { schemas: { CreatePetTextCsvRequest: obj({ other: str }) } };
    const unknown = 'Unknown schema shape treated as unknown';
    // The parser types the body under `CreatePetTextCsvRequest`, then under `CreatePetTextCsvRequest2`.
    const unread = { oneOf: [str, { type: 'integer' }], anyOf: [{ type: 'boolean' }, { type: 'number' }] };
    expect((await parse(petsDoc(csv(unread), taken))).warnings).toEqual([
      '[oagen] Warning: `anyOf` beside `oneOf` is not read: the two unions cannot both type the schema, ' +
        'which is typed by its `oneOf` alone (context: CreatePetTextCsvRequest)',
    ]);
    // A variant with a shape that the parser does not know: before the fix one warning too.
    const variant = { oneOf: [obj({ a: str }), { oneOf: [] }] };
    expect((await parse(petsDoc(csv(variant), taken))).warnings).toEqual([
      `[oagen] Warning: ${unknown} (context: CreatePetTextCsvRequest)`,
    ]);
    const open = { anyOf: [obj({ a: str }), { oneOf: [] }] };
    expect((await parse(petsDoc(csv(open), taken))).warnings).toEqual([
      `[oagen] Warning: ${unknown} (context: CreatePetTextCsvRequest2)`,
    ]);
    // A field with such a shape: before the fix the warning came one time for each name that the
    // parser tried for the body, three times here.
    const field = obj({ a: str, weird: { oneOf: [] } });
    expect((await parse(petsDoc(csv(field), taken))).warnings).toEqual([
      `[oagen] Warning: ${unknown} (context: weird)`,
    ]);
    // The same warnings, one time each, when no name is taken.
    expect((await parse(petsDoc(csv(field)))).warnings).toEqual([`[oagen] Warning: ${unknown} (context: weird)`]);
    expect((await parse(petsDoc(csv(variant)))).warnings).toEqual([
      `[oagen] Warning: ${unknown} (context: CreatePetTextCsvRequest)`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// The public-client surface
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#f04: the public-client surface, OpenAPI %s', (version) => {
  /** The surface. A second run with the same input changes nothing. */
  const narrow = (spec: ApiSpec) => {
    const once = toPublicClientSurface(spec, undefined, {});
    expect(toPublicClientSurface(once.spec, once.operationHints, {})).toEqual(once);
    return once;
  };

  it('is the surface of the document without the JSON media type, with no exception (the document of #810)', async () => {
    // `Dog` has the mark. Only the form body has a public variant, so the run drops the JSON body.
    const content = {
      [JSON_TYPE]: { oneOf: [ref('Pet'), ref('Bird')] },
      [FORM_TYPE]: { oneOf: [ref('Dog'), ref('Bird')] },
    };
    const surface = narrow((await parse(petsDoc(content, { version }))).spec);
    const { [JSON_TYPE]: _json, ...formOnly } = content;
    const byHand = narrow((await parse(petsDoc(formOnly, { version }))).spec);
    // #g22: the narrowed union keeps `compositionKind`, and its mapping has the variant that stays.
    expect(opOf(surface.spec).requestBody).toEqual({
      kind: 'union',
      variants: [{ kind: 'model', name: 'Dog' }],
      compositionKind: 'oneOf',
      discriminator: { property: 'kind', mapping: { dog: 'Dog' } },
    });
    // Before F04 only a body outside the pick had the two keys. Now each `oneOf` body has them.
    expect(surface).toEqual(byHand);
  });

  it('keeps the operation through a marked inline variant of the form body', async () => {
    const union = { oneOf: [kindObject(version, 'dog', MARK), kindObject(version, 'bird')] };
    const content = { [JSON_TYPE]: { oneOf: [ref('Pet'), ref('Bird')] }, [FORM_TYPE]: union };
    const surface = narrow((await parse(petsDoc(content, { version }))).spec);
    const { [JSON_TYPE]: _json, ...formOnly } = content;
    const byHand = narrow((await parse(petsDoc(formOnly, { version }))).spec);
    const kept =
      version === '3.1.0'
        ? 'DogCreatePetApplicationXWwwFormUrlencodedRequest'
        : 'CreatePetApplicationXWwwFormUrlencodedRequest';
    expect(show(opOf(surface.spec).requestBody)).toBe(
      `union(${kept}; compositionKind oneOf; discriminator kind {"dog":"${kept}"})`,
    );
    expect(opOf(surface.spec).requestBodyContentType).toBe(FORM_TYPE);
    // The document without the JSON media type gives the same surface, without the media type in the names.
    const withoutFragment = JSON.parse(JSON.stringify(surface).split(`${FRAGMENTS[FORM_TYPE]}Request`).join('Request'));
    expect(withoutFragment).toEqual(JSON.parse(JSON.stringify(byHand)));
  });

  it('keeps an operation through a marked variant of a `oneOf` under a `discriminator`, in the pick or outside it (#g23)', async () => {
    // A `oneOf` of inline objects under a `discriminator` is one object when no variant carries
    // the mark. Its variants are then not in the IR, in the pick or outside it.
    const fold = (mark: Schema): Schema => ({
      oneOf: [kindObject(version, 'dog', mark), kindObject(version, 'bird')],
      discriminator: { propertyName: 'kind' },
    });
    const unmarkedPick = await parse(petsDoc({ [JSON_TYPE]: fold({}) }, { version }));
    expect(show(opOf(unmarkedPick.spec).requestBody)).toBe('CreatePetRequest');
    expect(narrow(unmarkedPick.spec).spec.services).toEqual([]);
    const unmarkedOutside = await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [FORM_TYPE]: fold({}) }, { version }));
    expect(show(entryOf(opOf(unmarkedOutside.spec), FORM_TYPE))).toBe('CreatePetApplicationXWwwFormUrlencodedRequest');
    expect(narrow(unmarkedOutside.spec).spec.services).toEqual([]);
    // A variant with the mark stops the fold (#g23). Before, the body was the one object, and the
    // run kept no operation through it.
    const [dog, bird] = version === '3.1.0' ? ['DogCreatePet', 'BirdCreatePet'] : ['CreatePet', 'CreatePet'];
    const second = version === '3.1.0' ? '' : '2';
    const asPick = await parse(petsDoc({ [JSON_TYPE]: fold(MARK) }, { version }));
    expect(show(opOf(asPick.spec).requestBody)).toBe(
      `union(${dog}Request | ${bird}Request${second}; compositionKind oneOf; ` +
        `discriminator kind {"dog":"${dog}Request","bird":"${bird}Request${second}"})`,
    );
    expect(show(opOf(narrow(asPick.spec).spec).requestBody)).toBe(
      `union(${dog}Request; compositionKind oneOf; discriminator kind {"dog":"${dog}Request"})`,
    );
    const outside = await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [FORM_TYPE]: fold(MARK) }, { version }));
    const form = FRAGMENTS[FORM_TYPE];
    expect(show(entryOf(opOf(outside.spec), FORM_TYPE))).toBe(
      `union(${dog}${form}Request | ${bird}${form}Request${second}; compositionKind oneOf; ` +
        `discriminator kind {"dog":"${dog}${form}Request","bird":"${bird}${form}Request${second}"})`,
    );
    expect(show(entryOf(opOf(narrow(outside.spec).spec), FORM_TYPE))).toBe(
      `union(${dog}${form}Request; compositionKind oneOf; discriminator kind {"dog":"${dog}${form}Request"})`,
    );
    // A variant written as a `$ref` to a component stops the fold: the union and the mark stay.
    const withRef = { oneOf: [ref('Dog'), kindObject(version, 'bird')], discriminator: { propertyName: 'kind' } };
    for (const content of [{ [JSON_TYPE]: withRef }, { [JSON_TYPE]: ref('Pet'), [FORM_TYPE]: withRef }]) {
      const kept = narrow((await parse(petsDoc(content, { version }))).spec).spec;
      const body = Object.keys(content).length === 1 ? opOf(kept).requestBody : entryOf(opOf(kept), FORM_TYPE);
      expect(show(body)).toBe('union(Dog; compositionKind oneOf; discriminator kind {"dog":"Dog"})');
    }
  });
});

// ---------------------------------------------------------------------------
// `oagen diff`
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#f04: `oagen diff` between two documents, OpenAPI %s', (version) => {
  const union = (): Schema => ({ oneOf: [kindObject(version, 'dog'), kindObject(version, 'bird')] });

  it('reports no change between the two orders of the media types', async () => {
    const written = await parse(petsDoc({ [JSON_TYPE]: union(), [FORM_TYPE]: union() }, { version }));
    const swapped = await parse(petsDoc({ [FORM_TYPE]: union(), [JSON_TYPE]: union() }, { version }));
    expect(diffSpecs(written.spec, swapped.spec).changes).toEqual([]);
    expect(diffSpecs(swapped.spec, written.spec).changes).toEqual([]);
  });

  it('does not report the form body as retyped when the JSON media type goes', async () => {
    // The form body becomes `requestBody`. Its type is the same, so only the names of its models move.
    const both = await parse(petsDoc({ [JSON_TYPE]: union(), [FORM_TYPE]: union() }, { version }));
    const formOnly = await parse(petsDoc({ [FORM_TYPE]: union() }, { version }));
    const change = diffSpecs(both.spec, formOnly.spec).changes.find((c) => c.kind === 'operation-modified');
    // Before the fix: `retyped: ['application/x-www-form-urlencoded']`.
    expect(change).toMatchObject({
      requestBodyChanged: false,
      requestBodyContentTypeChange: { added: [], removed: [JSON_TYPE], retyped: [], reparameterized: [] },
    });
  });
});

// ---------------------------------------------------------------------------
// What does not change
// ---------------------------------------------------------------------------

describe('#f04: what does not change', () => {
  const pin = (kind: string, extra: Schema = {}): Schema => kindObject('3.1.0', kind, extra);

  // This row changed in #g22. F04 left `requestBody` of a `oneOf` body as it was: no
  // `compositionKind`, and the mapping of the document only. Now the body has the two keys that
  // the same schema has as a field. The names of its variants and the fold did not change.
  it('gives `requestBody` of a `oneOf` body the two keys of a field (#g22): `compositionKind`, and the discriminator that the parser finds', async () => {
    const lines = async (schema: Schema): Promise<string> =>
      show(opOf((await parse(petsDoc({ [JSON_TYPE]: schema }))).spec).requestBody);
    expect(await lines({ oneOf: [pin('dog'), pin('bird')] })).toBe(
      'union(DogCreatePetRequest | BirdCreatePetRequest; compositionKind oneOf; ' +
        'discriminator kind {"dog":"DogCreatePetRequest","bird":"BirdCreatePetRequest"})',
    );
    const found = 'union(Dog | Bird; compositionKind oneOf; discriminator kind {"dog":"Dog","bird":"Bird"})';
    expect(await lines({ oneOf: [ref('Dog'), ref('Bird')] })).toBe(found);
    expect(await lines({ oneOf: [ref('Dog'), ref('Bird')], discriminator: { propertyName: 'kind' } })).toBe(found);
    expect(await lines({ oneOf: [pin('dog'), pin('bird')], discriminator: { propertyName: 'kind' } })).toBe(
      'CreatePetRequest',
    );
    // #g25: a `oneOf` with no variant is no union. The body is `unknown`, as a field is.
    expect(await lines({ oneOf: [] })).toBe('unknown');
  });

  it('keeps the type of a body outside the pick that is not a `oneOf`', async () => {
    const second = async (schema: Schema): Promise<string[]> =>
      requestSide(await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: schema }))).slice(2);
    expect(await second(obj({ owner: obj({ id: str }), mode: { type: 'string', enum: ['a', 'b'] } }))).toEqual([
      '  text/csv: CreatePetTextCsvRequest',
      'model CreatePetTextCsvRequest { owner?: CreatePetTextCsvRequestOwner, mode?: enum CreatePetTextCsvRequestMode }',
      'model CreatePetTextCsvRequestOwner { id?: string }',
      'enum CreatePetTextCsvRequestMode [a, b]',
    ]);
    // The parser types an `anyOf` as it types a field, in the pick and outside it.
    expect(await second({ anyOf: [ref('Dog'), ref('Bird')] })).toEqual([
      '  text/csv: union(Dog | Bird; compositionKind anyOf)',
    ]);
    expect(await second({ type: 'array', items: obj({ name: str }) })).toEqual([
      '  text/csv: CreatePetTextCsvRequest[]',
      'model CreatePetTextCsvRequest { name?: string }',
    ]);
    // The parser types a `oneOf` in a field of the body as it types each field, in the pick and outside it.
    expect(await second(obj({ pet: { oneOf: [ref('Dog'), ref('Bird')] } }))).toEqual([
      '  text/csv: CreatePetTextCsvRequest',
      'model CreatePetTextCsvRequest { pet?: union(Dog | Bird; compositionKind oneOf; discriminator kind {"dog":"Dog","bird":"Bird"}) }',
    ]);
  });

  it('keeps the name of a body outside the pick beside a component of that name', async () => {
    const doc = petsDoc(
      { [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: obj({ row: str }) },
      { schemas: { CreatePetTextCsvRequest: obj({ other: str }) } },
    );
    expect(requestSide(await parse(doc)).slice(2)).toEqual([
      '  text/csv: CreatePetTextCsvRequest2',
      'model CreatePetTextCsvRequest { other?: string }',
      'model CreatePetTextCsvRequest2 { row?: string }',
    ]);
  });

  it('keeps the payload of a webhook: one type in each media type, as a field has', async () => {
    const union = (): Schema => ({ oneOf: [pin('dog'), pin('bird')] });
    const doc = {
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1.0.0' },
      paths: {},
      webhooks: {
        petAdopted: {
          post: {
            requestBody: { content: { [JSON_TYPE]: { schema: union() }, [CSV_TYPE]: { schema: union() } } },
            responses: {},
          },
        },
      },
    };
    const [webhook] = (await parse(doc)).spec.webhooks ?? [];
    expect(show(webhook.requestBody)).toBe(
      'union(PetAdoptedPayload | BirdPetAdoptedPayload; compositionKind oneOf; ' +
        'discriminator kind {"dog":"PetAdoptedPayload","bird":"BirdPetAdoptedPayload"})',
    );
    expect(show(webhook.requestBodyContents?.[1].type)).toBe(
      'union(PetAdoptedTextCsvPayload | BirdPetAdoptedTextCsvPayload; compositionKind oneOf; ' +
        'discriminator kind {"dog":"PetAdoptedTextCsvPayload","bird":"BirdPetAdoptedTextCsvPayload"})',
    );
  });

  it('keeps a response body: one type in each media type, as a field has', async () => {
    const union = (): Schema => ({ oneOf: [pin('dog'), pin('bird')] });
    const doc = {
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1.0.0' },
      paths: {
        '/pets': {
          get: {
            operationId: 'getPet',
            tags: ['Pets'],
            responses: {
              200: {
                description: 'ok',
                content: { [JSON_TYPE]: { schema: union() }, 'application/x-ndjson': { schema: union() } },
              },
            },
          },
        },
      },
    };
    const op = opOf((await parse(doc)).spec, 'getPet');
    expect(show(op.response)).toBe(
      'union(GetPetResponse | BirdGetPetResponse; compositionKind oneOf; ' +
        'discriminator kind {"dog":"GetPetResponse","bird":"BirdGetPetResponse"})',
    );
    expect(show(op.responseContents?.[1].type)).toBe(
      'union(GetPetApplicationXNdjsonResponse | BirdGetPetApplicationXNdjsonResponse; compositionKind oneOf; ' +
        'discriminator kind {"dog":"GetPetApplicationXNdjsonResponse","bird":"BirdGetPetApplicationXNdjsonResponse"})',
    );
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#f04: what the pick lost, and each media type reads now, OpenAPI %s', (version) => {
  /** `requestBody` with the schema as the JSON body, and the type of the same schema under `text/csv`. */
  const both = async (schema: Schema): Promise<{ pick: string; outside: string; models: string[] }> => {
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }, { version }));
    const op = opOf(spec);
    return {
      pick: show(op.requestBody),
      outside: show(entryOf(op, CSV_TYPE)),
      models: spec.models.filter((m) => !COMPONENTS.includes(m.name)).map(showModel),
    };
  };

  it('reads a body that writes a `$ref` as the reference, with `properties` beside it', async () => {
    // Before the fix `requestBody` was `CreatePetRequest { note }`: the pick lost `Pet`. A media
    // type outside the pick was `Pet`. Nothing beside a `$ref` is read, as at each other site.
    expect(await both({ ...ref('Pet'), type: 'object', properties: { note: str } })).toEqual({
      pick: 'Pet',
      outside: 'Pet',
      models: [],
    });
    expect(await both({ ...ref('Pet'), properties: { note: str } })).toEqual({
      pick: 'Pet',
      outside: 'Pet',
      models: [],
    });
  });

  it('reads a body that writes a `$ref` as the reference, with a `oneOf` beside it', async () => {
    // Before the fix `requestBody` was the union of the `oneOf`, or its one folded object.
    const refs = { ...ref('Pet'), oneOf: [ref('Dog'), ref('Bird')] };
    expect(await both(refs)).toEqual({ pick: 'Pet', outside: 'Pet', models: [] });
    const inline = { ...ref('Pet'), oneOf: [kindObject(version, 'dog'), kindObject(version, 'bird')] };
    expect(await both(inline)).toEqual({ pick: 'Pet', outside: 'Pet', models: [] });
    expect(await both({ ...inline, discriminator: { propertyName: 'kind' } })).toEqual({
      pick: 'Pet',
      outside: 'Pet',
      models: [],
    });
  });

  it('reads OpenAPI 3.0 `nullable: true` beside `type: object`, as `type: [object, null]`', async () => {
    // Before the fix `requestBody` was `CreatePetRequest`: the pick lost the flag.
    expect(await both(obj({ name: str }, { nullable: true }))).toEqual({
      pick: 'nullable<CreatePetRequest>',
      outside: 'nullable<CreatePetTextCsvRequest>',
      models: ['model CreatePetRequest { name?: string }', 'model CreatePetTextCsvRequest { name?: string }'],
    });
    if (version === '3.1.0') {
      // The 3.1 spelling was nullable before the fix too.
      expect(await both({ type: ['object', 'null'], properties: { name: str } })).toEqual({
        pick: 'nullable<CreatePetRequest>',
        outside: 'nullable<CreatePetTextCsvRequest>',
        models: ['model CreatePetRequest { name?: string }', 'model CreatePetTextCsvRequest { name?: string }'],
      });
    }
  });

  it('reads a `null` beside the `type` of a `oneOf` body', async () => {
    // Before the fix `requestBody` was `union(Dog | Bird)`: the pick read `null` from a `null`
    // variant, and from the flag beside a `oneOf` without a `type`, and from no other place.
    // #g22: the union has the two keys of a field.
    const union = 'nullable<union(Dog | Bird; compositionKind oneOf; discriminator kind {"dog":"Dog","bird":"Bird"})>';
    const nullable = { pick: union, outside: union, models: [] };
    expect(await both({ type: 'object', nullable: true, oneOf: [ref('Dog'), ref('Bird')] })).toEqual(nullable);
    if (version === '3.1.0') {
      expect(await both({ type: ['object', 'null'], oneOf: [ref('Dog'), ref('Bird')] })).toEqual(nullable);
    }
    // The spellings that the pick read before the fix give the same type.
    expect(await both({ nullable: true, oneOf: [ref('Dog'), ref('Bird')] })).toEqual(nullable);
    if (version === '3.1.0') {
      expect(await both({ oneOf: [ref('Dog'), ref('Bird'), { type: 'null' }] })).toEqual(nullable);
    }
  });

  it('does not fold a `oneOf` that writes `null` beside its `type` into one object', async () => {
    // A body that can be `null` is not one object. Before the fix the pick folded this one and
    // lost the `null`. A `null` variant, and the flag without a `type`, kept the union.
    const union = {
      oneOf: [kindObject(version, 'dog'), kindObject(version, 'bird')],
      discriminator: { propertyName: 'kind' },
    };
    const typed = await both({ type: 'object', nullable: true, ...union });
    const flagged = await both({ nullable: true, ...union });
    expect(typed).toEqual(flagged);
    // #g22: the mapping has the value that each variant pins. Before, it was `{}`.
    const keys =
      /^nullable<union\(.*; compositionKind oneOf; discriminator kind \{"dog":"[A-Za-z0-9]+","bird":"[A-Za-z0-9]+"\}\)>$/;
    expect(typed.pick).toMatch(keys);
    expect(typed.outside).toMatch(keys);
    expect(typed.models).toHaveLength(4);
  });

  it('keeps each body that writes no `$ref` and no `null` beside a `type`', async () => {
    // `nullable: true` with no `type` and no `oneOf` beside it declares nothing, here as at each other site.
    expect(await both({ nullable: true, properties: { name: str } })).toMatchObject({
      pick: 'CreatePetRequest',
      outside: 'CreatePetTextCsvRequest',
    });
    expect(await both(ref('Pet'))).toEqual({ pick: 'Pet', outside: 'Pet', models: [] });
    expect(await both({ ...ref('Pet'), description: 'The pet.' })).toEqual({ pick: 'Pet', outside: 'Pet', models: [] });
    expect(await both(obj({ name: str }))).toMatchObject({
      pick: 'CreatePetRequest',
      outside: 'CreatePetTextCsvRequest',
    });
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe('#f04: left as it is', () => {
  // This row changed in #g27. F04 left such a body as the type of the pick: the object of
  // `properties`, in each media type. Before F04 a media type outside the pick was the enum, the
  // literal or the array. Now each media type has that reading, the reading of a field: the type
  // builder reads an `enum`, a `const` and `items` before `properties`.
  it('reads an `enum`, a `const` or `items` before `properties` beside it when the body has no `type` (#g27)', async () => {
    const second = async (schema: Schema): Promise<string[]> => {
      const { spec } = await parse(petsDoc({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }));
      return [show(opOf(spec).requestBody), show(entryOf(opOf(spec), CSV_TYPE))];
    };
    expect(await second({ properties: { note: str }, enum: ['x', 'y'] })).toEqual([
      'enum CreatePetRequest',
      'enum CreatePetTextCsvRequest',
    ]);
    expect(await second({ properties: { note: str }, const: 'x' })).toEqual(['"x"', '"x"']);
    expect(await second({ properties: { note: str }, items: obj({ label: str }) })).toEqual([
      'CreatePetRequest[]',
      'CreatePetTextCsvRequest[]',
    ]);
  });

  // This row changed in #g25. F04 left a `oneOf` with no variant as the type of the pick: a union
  // of no variant, without a warning (`union(; compositionKind oneOf)` after #g22). Before F04 a
  // body outside the pick was `unknown`, with a warning. Now each media type has that reading, the
  // reading of a field: an empty `oneOf` types nothing.
  it('types a `oneOf` with no variant as `unknown`, with a warning, in the pick and outside it (#g25)', async () => {
    const parsed = await parse(petsDoc({ [JSON_TYPE]: { oneOf: [] }, [CSV_TYPE]: { oneOf: [] } }));
    expect(requestSide(parsed)).toEqual([
      'createPet: requestBody unknown',
      '  application/json: unknown (the TypeRef of requestBody)',
      '  text/csv: unknown',
      'warning: [oagen] Warning: Unknown schema shape treated as unknown (context: CreatePetRequest)',
      'warning: [oagen] Warning: Unknown schema shape treated as unknown (context: CreatePetTextCsvRequest)',
    ]);
  });
});
