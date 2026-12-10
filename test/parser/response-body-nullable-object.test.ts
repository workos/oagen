import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import { diffSpecs } from '../../src/differ/diff.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up G24 of #815: the body of a success response lost the `null`
 * that its schema admits. The parser reads such a body in a list of
 * readings: a list envelope, a single-resource wrapper, an object, an
 * `allOf`, an array. Some readings make their own type and do not ask the
 * type builder. Those readings kept no `null`. So `{ type: 'object',
 * nullable: true, properties }` was the model as `response`, and
 * `nullable` of the model in another media type, in a `default` body and
 * on a field.
 *
 * Now one function gives each reading the `null` of its body
 * (`withBodyNull`, by `declaresNull`). The oracle of this file: a success
 * body has the type that the same schema has on a field. Only the names of
 * the models are different.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
type Version = (typeof VERSIONS)[number];
const JSON_TYPE = 'application/json';
const NDJSON_TYPE = 'application/x-ndjson';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

interface Parsed {
  spec: ApiSpec;
  warnings: string[];
}

/** The IR of `doc` and each warning of the parser. */
async function parse(doc: unknown): Promise<Parsed> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g24-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    return { spec: await parseSpec(file), warnings };
  } finally {
    console.warn = warn;
  }
}

type Schema = Record<string, unknown>;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str: Schema = { type: 'string' };
const bool: Schema = { type: 'boolean' };
const obj = (properties: Schema, extra: Schema = {}): Schema => ({ type: 'object', properties, ...extra });
/** An object with OAS 3.0 `nullable: true` beside its `type`. The parser reads the flag in a 3.1 document too. */
const flagged = (properties: Schema, extra: Schema = {}): Schema => obj(properties, { nullable: true, ...extra });
/** An object with an OAS 3.1 type list that names `null`. */
const listed = (properties: Schema, extra: Schema = {}): Schema => ({ type: ['object', 'null'], properties, ...extra });
/** A schema that admits `null` only: `type: 'null'` in OpenAPI 3.1, an `enum` of `null` in 3.0. */
const nullSchema = (version: Version): Schema => (version === '3.0.3' ? { enum: [null] } : { type: 'null' });
/** A property with one value: `const` in OpenAPI 3.1, an `enum` of one value in 3.0. */
const pinned = (version: Version, value: string): Schema =>
  version === '3.0.3' ? { type: 'string', enum: [value] } : { type: 'string', const: value };
/** The resource of a single-resource wrapper: an object with a tag. */
const resource = (version: Version, extra: Schema = {}): Schema =>
  obj({ object: pinned(version, 'pet'), name: str }, extra);
const item = obj({ name: str });
const envelope = { data: { type: 'array', items: item }, has_more: bool };
const cursor = [{ name: 'after', in: 'query', schema: str }];

/** A Response Object with `schema` under each media type of `types`. */
const body = (schema: unknown, types: string[] = [JSON_TYPE]): Schema => ({
  description: 'ok',
  content: Object.fromEntries(types.map((type) => [type, { schema }])),
});

interface DocOptions {
  version?: Version;
  schemas?: Schema;
  responses?: Schema;
  webhooks?: Schema;
}

/** A document with one operation, `operationId` on `GET /pets`, with `operation` as its other keys. */
function doc(operationId: string, operation: Schema, options: DocOptions = {}): Schema {
  const { version = '3.1.0', schemas = {}, responses, webhooks } = options;
  return {
    openapi: version,
    info: { title: 'Pets', version: '1.0.0' },
    paths: { '/pets': { get: { operationId, tags: ['Pets'], ...operation } } },
    ...(webhooks && { webhooks }),
    components: { schemas, ...(responses && { responses }) },
  };
}

const onlyOp = (spec: ApiSpec): Operation => spec.services[0].operations[0];
const modelOf = (spec: ApiSpec, name: string): Model => {
  const model = spec.models.find((m) => m.name === name);
  if (!model) throw new Error(`no model ${name} among ${spec.models.map((m) => m.name).join(', ')}`);
  return model;
};

/** A type in one line: `nullable<CreatePetResponse>`, `ListPetsItem[]`. */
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
    case 'enum':
      return type.name;
    case 'literal':
      return JSON.stringify(type.value);
    case 'union':
      return `union(${type.variants.map(show).join(' | ')})`;
    default:
      return type.type;
  }
}

/** `show` with `M` for each model name, so that two places with different names compare equal. */
function shape(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'nullable':
      return `nullable<${shape(type.inner)}>`;
    case 'array':
      return `${shape(type.items)}[]`;
    case 'map':
      return `map<${shape(type.valueType)}>`;
    case 'model':
      return 'M';
    case 'enum':
      return 'E';
    case 'literal':
      return JSON.stringify(type.value);
    case 'union':
      return `union(${type.variants.map(shape).join(' | ')})`;
    default:
      return type.type;
  }
}

/** The type of the content entry of `contentType` among `contents`. */
const contentType = (contents: Array<{ contentType: string; type: TypeRef }> | undefined, type: string) =>
  contents?.find((content) => content.contentType === type)?.type;

/** The part of the IR that does not depend on the version of the document. */
const irOf = (spec: ApiSpec) => ({ models: spec.models, enums: spec.enums, services: spec.services });

// ---------------------------------------------------------------------------
// The reported document
// ---------------------------------------------------------------------------

describe('#g24: the primary response body keeps the null of an object', () => {
  describe.each(ONE_VERSION)('OpenAPI %s', (version) => {
    it('types `type: object` with `nullable: true` as the nullable model in each place', async () => {
      const schema = flagged({ name: str });
      const { spec } = await parse(
        doc(
          'createPet',
          { responses: { 200: body(schema, [JSON_TYPE, NDJSON_TYPE]), default: body(schema) } },
          { version, schemas: { Holder: obj({ body: schema }) } },
        ),
      );
      const op = onlyOp(spec);
      // Before the fix, the first line was `response: CreatePetResponse`.
      expect(
        [
          `response: ${show(op.response)}`,
          `${JSON_TYPE}: ${show(contentType(op.responseContents, JSON_TYPE))}`,
          `${NDJSON_TYPE}: ${show(contentType(op.responseContents, NDJSON_TYPE))}`,
          `default: ${show(op.defaultResponse?.type)}`,
          `field: ${show(modelOf(spec, 'Holder').fields[0].type)}`,
        ].join('\n'),
      ).toMatchInlineSnapshot(`
        "response: nullable<CreatePetResponse>
        application/json: nullable<CreatePetResponse>
        application/x-ndjson: nullable<CreatePetApplicationXNdjsonResponse>
        default: nullable<CreatePetDefaultResponse>
        field: nullable<HolderBody>"
      `);
      // The entry of the primary media type holds the same object as `response`.
      expect(contentType(op.responseContents, JSON_TYPE)).toBe(op.response);
    });

    it('does not change the model of the body', async () => {
      const { spec } = await parse(
        doc(
          'createPet',
          {
            responses: {
              200: body(flagged({ name: str }, { description: 'A pet.', required: ['name'], minProperties: 1 })),
            },
          },
          { version },
        ),
      );
      expect(spec.models).toEqual([
        {
          name: 'CreatePetResponse',
          description: 'A pet.',
          fields: [{ name: 'name', type: { kind: 'primitive', type: 'string' }, required: true }],
          constraints: { minProperties: 1 },
        },
      ]);
    });

    it('gives the same type when the JSON media type is not the first', async () => {
      const schema = flagged({ name: str });
      const { spec } = await parse(
        doc('createPet', { responses: { 200: body(schema, [NDJSON_TYPE, JSON_TYPE]) } }, { version }),
      );
      const op = onlyOp(spec);
      expect(show(op.response)).toBe('nullable<CreatePetResponse>');
      expect(show(contentType(op.responseContents, NDJSON_TYPE))).toBe('nullable<CreatePetApplicationXNdjsonResponse>');
    });
  });
});

// ---------------------------------------------------------------------------
// The oracle: a success body has the type of the same schema on a field
// ---------------------------------------------------------------------------

interface Spelling {
  label: string;
  /** The versions that can write the spelling; each version when absent. */
  versions?: readonly Version[];
  schema: (version: Version) => Schema;
  schemas?: Schema;
  /** The shape that each place must have. */
  expected: string;
}

const Pet = obj({ id: str });
const NullPet = flagged({ id: str });

const SPELLINGS: Spelling[] = [
  // The schema of the report, and what can be beside it.
  { label: 'object, nullable: true', schema: () => flagged({ name: str }), expected: 'nullable<M>' },
  {
    label: 'object, nullable: true, required',
    schema: () => flagged({ name: str }, { required: ['name'] }),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, title',
    schema: () => flagged({ name: str }, { title: 'Named Thing' }),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, a tag',
    schema: (v) => flagged({ object: pinned(v, 'pet'), name: str }),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, deprecated',
    schema: () => flagged({ name: str }, { deprecated: true }),
    expected: 'nullable<M>',
  },
  { label: 'object, nullable: true, no property', schema: () => flagged({}), expected: 'nullable<M>' },
  {
    label: 'object, nullable: true, additionalProperties',
    schema: () => flagged({ name: str }, { additionalProperties: str }),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, a nested object',
    schema: () => flagged({ owner: obj({ name: str }) }),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, the fields of a list envelope',
    schema: () => flagged(envelope),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, a discriminator',
    schema: () => flagged({ kind: str }, { discriminator: { propertyName: 'kind' } }),
    expected: 'nullable<M>',
  },
  // Beside a composition.
  {
    label: 'object, nullable: true, beside an allOf of a $ref',
    schema: () => flagged({ name: str }, { allOf: [ref('Pet')] }),
    schemas: { Pet },
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, beside an allOf of limits',
    schema: () => flagged({ name: str }, { allOf: [{ required: ['name'] }] }),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, beside a oneOf of limits',
    schema: () => flagged({ name: str }, { oneOf: [{ required: ['name'] }] }),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, beside an anyOf of limits',
    schema: () => flagged({ name: str }, { anyOf: [{ required: ['name'] }, { maxProperties: 1 }] }),
    expected: 'nullable<M>',
  },
  {
    label: 'object, nullable: true, beside a oneOf of objects',
    schema: () => flagged({ name: str }, { oneOf: [obj({ a: str }), obj({ b: str })] }),
    expected: 'nullable<union(M | M)>',
  },
  // The flag wins over a `not` in an `allOf` beside it (`wrapsOwnType`), for a field and for a body.
  {
    label: 'object, nullable: true, beside an allOf that rejects null',
    schema: (v) => flagged({ name: str }, { allOf: [{ not: nullSchema(v) }] }),
    expected: 'nullable<M>',
  },
  // An `allOf` of one member: the `null` of the wrapper, and the `null` of the member.
  {
    label: 'allOf of an object, below type: object and nullable: true',
    schema: () => ({ type: 'object', nullable: true, allOf: [obj({ name: str })] }),
    expected: 'nullable<M>',
  },
  {
    label: 'allOf of an object and a description, below the flag',
    schema: () => ({ type: 'object', nullable: true, allOf: [obj({ name: str }), { description: 'Text.' }] }),
    expected: 'nullable<M>',
  },
  { label: 'allOf of a nullable object', schema: () => ({ allOf: [flagged({ name: str })] }), expected: 'nullable<M>' },
  {
    label: 'allOf of an allOf of a nullable object',
    schema: () => ({ allOf: [{ allOf: [flagged({ name: str })] }] }),
    expected: 'nullable<M>',
  },
  {
    label: 'allOf of a string, below type: string and nullable: true',
    schema: () => ({ type: 'string', nullable: true, allOf: [{ type: 'string', minLength: 1 }] }),
    expected: 'nullable<string>',
  },
  {
    label: 'allOf of an array, below type: array and nullable: true',
    schema: () => ({ type: 'array', nullable: true, allOf: [{ type: 'array', items: item }] }),
    expected: 'nullable<M[]>',
  },
  {
    label: 'allOf of two objects, below the flag',
    schema: () => ({ type: 'object', nullable: true, allOf: [obj({ name: str }), obj({ age: { type: 'integer' } })] }),
    expected: 'nullable<M>',
  },
  {
    label: 'allOf of a $ref, below type: object and nullable: true',
    schema: () => ({ type: 'object', nullable: true, allOf: [ref('Pet')] }),
    schemas: { Pet },
    expected: 'nullable<M>',
  },
  // The spellings of OpenAPI 3.1.
  { label: 'type list with null', versions: ['3.1.0'], schema: () => listed({ name: str }), expected: 'nullable<M>' },
  {
    label: 'type list with null first',
    versions: ['3.1.0'],
    schema: () => ({ type: ['null', 'object'], properties: { name: str } }),
    expected: 'nullable<M>',
  },
  {
    label: 'allOf of an object, below a type list with null',
    versions: ['3.1.0'],
    schema: () => ({ type: ['object', 'null'], allOf: [obj({ name: str })] }),
    expected: 'nullable<M>',
  },
  {
    label: 'allOf of an object with a type list',
    versions: ['3.1.0'],
    schema: () => ({ allOf: [listed({ name: str })] }),
    expected: 'nullable<M>',
  },
  {
    label: 'oneOf of an object and null',
    schema: (v) => ({ oneOf: [obj({ name: str }), nullSchema(v)] }),
    expected: 'nullable<M>',
  },
  {
    label: 'anyOf of an object and null',
    schema: (v) => ({ anyOf: [obj({ name: str }), nullSchema(v)] }),
    expected: 'nullable<M>',
  },
  {
    label: 'oneOf of an object, nullable: true',
    schema: () => ({ oneOf: [obj({ name: str })], nullable: true }),
    expected: 'nullable<M>',
  },
  {
    label: 'oneOf of a $ref and null',
    schema: (v) => ({ oneOf: [ref('Pet'), nullSchema(v)] }),
    schemas: { Pet },
    expected: 'nullable<M>',
  },
  // References.
  {
    label: '$ref to a nullable component',
    schema: () => ref('NullPet'),
    schemas: { NullPet },
    expected: 'nullable<M>',
  },
  {
    label: 'allOf of a $ref to a nullable component',
    schema: () => ({ allOf: [ref('NullPet')] }),
    schemas: { NullPet },
    expected: 'nullable<M>',
  },
  // Not an object.
  {
    label: 'array, nullable: true',
    schema: () => ({ type: 'array', nullable: true, items: item }),
    expected: 'nullable<M[]>',
  },
  { label: 'string, nullable: true', schema: () => ({ type: 'string', nullable: true }), expected: 'nullable<string>' },
  {
    label: 'map, nullable: true',
    schema: () => ({ type: 'object', nullable: true, additionalProperties: str }),
    expected: 'nullable<map<string>>',
  },
  // No `null`: these schemas admit none, in a body and on a field.
  { label: 'object', schema: () => obj({ name: str }), expected: 'M' },
  { label: 'object, nullable: false', schema: () => obj({ name: str }, { nullable: false }), expected: 'M' },
  {
    label: 'properties and nullable: true with no type',
    schema: () => ({ nullable: true, properties: { name: str } }),
    expected: 'M',
  },
  {
    label: '$ref beside nullable: true',
    schema: () => ({ ...ref('Pet'), nullable: true }),
    schemas: { Pet },
    expected: 'M',
  },
  {
    label: '$ref beside type: object and nullable: true',
    schema: () => ({ ...ref('Pet'), type: 'object', nullable: true }),
    schemas: { Pet },
    expected: 'M',
  },
  {
    label: 'allOf of a $ref beside nullable: true with no type',
    schema: () => ({ allOf: [ref('Pet')], nullable: true }),
    schemas: { Pet },
    expected: 'M',
  },
  {
    label: 'allOf of an object beside nullable: true with no type',
    schema: () => ({ allOf: [obj({ name: str })], nullable: true }),
    expected: 'M',
  },
  {
    label: 'allOf of a nullable object and a member that rejects null',
    schema: (v) => ({ allOf: [flagged({ name: str }), { not: nullSchema(v) }] }),
    expected: 'M',
  },
  {
    label: 'allOf of an object with a type list and a member that rejects null',
    versions: ['3.1.0'],
    schema: () => ({ allOf: [listed({ name: str }), { not: { type: 'null' } }] }),
    expected: 'M',
  },
];

interface Place {
  label: string;
  doc: (spelling: Spelling, version: Version) => Schema;
  read: (spec: ApiSpec) => TypeRef | undefined;
}

const placeDoc = (spelling: Spelling, version: Version, operation: Schema, options: DocOptions = {}): Schema =>
  doc('createPet', operation, { version, ...options, schemas: { ...spelling.schemas, ...options.schemas } });
const noContent = { 204: { description: 'ok' } };
const hook = (schema: unknown): Schema => ({
  post: { requestBody: { content: { [JSON_TYPE]: { schema } } }, responses: { 200: { description: 'ok' } } },
});

/** The places that classify a success body. Before the fix, the readings named above lost the `null` in each. */
const SUCCESS_BODIES: Place[] = [
  {
    label: 'the body of the 200, JSON',
    doc: (s, v) => placeDoc(s, v, { responses: { 200: body(s.schema(v)) } }),
    read: (spec) => onlyOp(spec).response,
  },
  {
    label: 'the body of a 201 with no 200',
    doc: (s, v) => placeDoc(s, v, { responses: { 201: body(s.schema(v)) } }),
    read: (spec) => onlyOp(spec).response,
  },
  {
    label: 'the body of the 200, with no JSON media type',
    doc: (s, v) => placeDoc(s, v, { responses: { 200: body(s.schema(v), [NDJSON_TYPE]) } }),
    read: (spec) => onlyOp(spec).response,
  },
  {
    label: 'the JSON body beside another media type',
    doc: (s, v) => placeDoc(s, v, { responses: { 200: body(s.schema(v), [JSON_TYPE, NDJSON_TYPE]) } }),
    read: (spec) => onlyOp(spec).response,
  },
  {
    label: 'the JSON body after another media type',
    doc: (s, v) => placeDoc(s, v, { responses: { 200: body(s.schema(v), [NDJSON_TYPE, JSON_TYPE]) } }),
    read: (spec) => onlyOp(spec).response,
  },
  {
    label: 'the body of a 202 after a 200',
    doc: (s, v) => placeDoc(s, v, { responses: { 200: body(str), 202: body(s.schema(v)) } }),
    read: (spec) => onlyOp(spec).successResponses?.find((entry) => entry.statusCode === 202)?.type,
  },
  {
    label: 'the body of a component response at 200',
    doc: (s, v) =>
      placeDoc(
        s,
        v,
        { responses: { 200: { $ref: '#/components/responses/Card' } } },
        { responses: { Card: body(s.schema(v)) } },
      ),
    read: (spec) => onlyOp(spec).response,
  },
];

/** The places that type a schema as a field. They kept the `null` before the fix, and they keep it. */
const OTHER_PLACES: Place[] = [
  {
    label: 'another media type of the 200',
    doc: (s, v) => placeDoc(s, v, { responses: { 200: body(s.schema(v), [JSON_TYPE, NDJSON_TYPE]) } }),
    read: (spec) => contentType(onlyOp(spec).responseContents, NDJSON_TYPE),
  },
  {
    label: 'the body of a 404',
    doc: (s, v) => placeDoc(s, v, { responses: { ...noContent, 404: body(s.schema(v)) } }),
    read: (spec) => onlyOp(spec).errors[0]?.type,
  },
  {
    label: 'the default body',
    doc: (s, v) => placeDoc(s, v, { responses: { ...noContent, default: body(s.schema(v)) } }),
    read: (spec) => onlyOp(spec).defaultResponse?.type,
  },
  {
    label: 'the body of a 2XX range',
    doc: (s, v) => placeDoc(s, v, { responses: { ...noContent, '2XX': body(s.schema(v)) } }),
    read: (spec) => onlyOp(spec).rangeResponses?.[0]?.type,
  },
  {
    label: 'a webhook payload',
    doc: (s, v) => placeDoc(s, v, { responses: noContent }, { webhooks: { petAdopted: hook(s.schema(v)) } }),
    read: (spec) => spec.webhooks?.[0]?.requestBody,
  },
  {
    label: 'a callback payload',
    doc: (s, v) =>
      placeDoc(s, v, { responses: noContent, callbacks: { onDone: { '{$request.body#/url}': hook(s.schema(v)) } } }),
    read: (spec) => onlyOp(spec).callbacks?.[0]?.requestBody,
  },
];

const fieldOf = async (spelling: Spelling, version: Version): Promise<TypeRef> => {
  const { spec } = await parse(
    placeDoc(
      spelling,
      version,
      { responses: noContent },
      { schemas: { Holder: obj({ body: spelling.schema(version) }) } },
    ),
  );
  return modelOf(spec, 'Holder').fields[0].type;
};

describe('#g24: a success body has the type of the same schema on a field', () => {
  describe.each(VERSIONS)('OpenAPI %s', (version) => {
    const spellings = SPELLINGS.filter((spelling) => (spelling.versions ?? VERSIONS).includes(version));

    it.each(spellings)('$label', async (spelling) => {
      const field = shape(await fieldOf(spelling, version));
      expect(field).toBe(spelling.expected);
      const shapes: Record<string, string> = {};
      for (const place of [...SUCCESS_BODIES, ...OTHER_PLACES]) {
        shapes[place.label] = shape(place.read((await parse(place.doc(spelling, version))).spec));
      }
      expect(shapes).toEqual(Object.fromEntries(Object.keys(shapes).map((label) => [label, field])));
    });
  });
});

// ---------------------------------------------------------------------------
// The OAS 3.0 flag against the OAS 3.1 type list
// ---------------------------------------------------------------------------

describe('#g24: the document with the flag gives the IR of the document with the type list', () => {
  type Write = (properties: Schema, extra?: Schema) => Schema;
  const rows: Array<{ label: string; operation: (write: Write) => Schema; responses?: (write: Write) => Schema }> = [
    { label: 'an object at 200', operation: (o) => ({ responses: { 200: body(o({ name: str })) } }) },
    {
      label: 'an object at 200 in two media types',
      operation: (o) => ({ responses: { 200: body(o({ name: str }), [JSON_TYPE, NDJSON_TYPE]) } }),
    },
    {
      label: 'an object at 200 and at 202',
      operation: (o) => ({ responses: { 200: body(o({ name: str })), 202: body(o({ name: str })) } }),
    },
    {
      label: 'an object with text, a flag, limits and a nested object',
      operation: (o) => ({
        responses: {
          200: body(
            o(
              { name: str, owner: obj({ id: str }) },
              { description: 'A pet.', deprecated: true, required: ['name'], minProperties: 1, 'x-key': 1 },
            ),
          ),
        },
      }),
    },
    { label: 'a list envelope that nothing pages', operation: (o) => ({ responses: { 200: body(o(envelope)) } }) },
    {
      label: 'a list envelope with a cursor parameter',
      operation: (o) => ({ parameters: cursor, responses: { 200: body(o(envelope)) } }),
    },
    {
      label: 'a component response',
      operation: () => ({ responses: { 200: { $ref: '#/components/responses/Card' } } }),
      responses: (o) => ({ Card: body(o({ name: str }), [JSON_TYPE, NDJSON_TYPE]) }),
    },
  ];

  it.each(rows)('$label', async ({ operation, responses }) => {
    const of = (version: Version, write: Write) =>
      parse(doc('listPets', operation(write), { version, ...(responses && { responses: responses(write) }) }));
    const flag = await of('3.0.3', flagged);
    const list = await of('3.1.0', listed);
    // Before the fix, `response` of the first document had no `nullable`, and `diffSpecs` gave `operation-modified`.
    expect(irOf(flag.spec)).toEqual(irOf(list.spec));
    expect(diffSpecs(flag.spec, list.spec).changes).toEqual([]);
    expect(diffSpecs(list.spec, flag.spec).changes).toEqual([]);
    // The parser reads the flag in a 3.1 document as in a 3.0 document.
    expect(irOf((await of('3.1.0', flagged)).spec)).toEqual(irOf(flag.spec));
  });

  it('names two later bodies that differ in null only as the type list names them', async () => {
    // The 202 admits `null` and the 203 does not. Thus the two are two bodies, each with its own name.
    const of = (version: Version, write: Write) =>
      parse(
        doc(
          'createPet',
          { responses: { 200: body(str), 202: body(write({ name: str })), 203: body(obj({ name: str })) } },
          { version },
        ),
      );
    const flag = await of('3.0.3', flagged);
    const types = (onlyOp(flag.spec).successResponses ?? []).map((entry) => `${entry.statusCode}: ${show(entry.type)}`);
    // Before the fix: `202: CreatePetResponse202` and `203: CreatePetResponse202`, one model.
    expect(types).toEqual(['200: string', '202: nullable<CreatePetResponse202>', '203: CreatePetResponse203']);
    expect(irOf(flag.spec)).toEqual(irOf((await of('3.1.0', listed)).spec));
  });

  it('keeps one model for two later bodies that the two admit null', async () => {
    const { spec } = await parse(
      doc('createPet', {
        responses: { 200: body(str), 202: body(flagged({ name: str })), 203: body(flagged({ name: str })) },
      }),
    );
    const types = (onlyOp(spec).successResponses ?? []).map((entry) => `${entry.statusCode}: ${show(entry.type)}`);
    expect(types).toEqual([
      '200: string',
      '202: nullable<CreatePetResponse202>',
      '203: nullable<CreatePetResponse202>',
    ]);
    expect(spec.models.map((model) => model.name)).toEqual(['CreatePetResponse202']);
  });
});

// ---------------------------------------------------------------------------
// The readings that do not give the body as it is
// ---------------------------------------------------------------------------

describe('#g24: a list envelope that admits null', () => {
  const paged = (schema: Schema, version: Version, extra: DocOptions = {}) =>
    parse(
      doc(
        'listPets',
        { parameters: cursor, responses: { 200: body(schema, [JSON_TYPE, NDJSON_TYPE]) } },
        { version, ...extra },
      ),
    );
  /** `response`, the paging fields, and the other media type of a paged operation. */
  const read = (spec: ApiSpec): string => {
    const op = onlyOp(spec);
    const p = op.pagination;
    return [
      `response: ${show(op.response)}`,
      `pagination: ${p ? `${p.strategy}, dataPath ${p.dataPath}, itemType ${show(p.itemType)}` : '(none)'}`,
      `${NDJSON_TYPE}: ${show(contentType(op.responseContents, NDJSON_TYPE))}`,
    ].join('\n');
  };
  const NULL_LIST = [
    'response: nullable<ListPetsItem[]>',
    'pagination: cursor, dataPath data, itemType ListPetsItem',
    `${NDJSON_TYPE}: nullable<ListPetsApplicationXNdjsonResponse>`,
  ].join('\n');

  describe.each(ONE_VERSION)('OpenAPI %s', (version) => {
    const spellings: Array<{ label: string; versions?: readonly Version[]; schema: Schema }> = [
      { label: 'type: object and nullable: true', schema: flagged(envelope) },
      { label: 'a type list with null', versions: ['3.1.0'], schema: listed(envelope) },
      {
        label: 'an allOf of two objects below the flag',
        schema: {
          type: 'object',
          nullable: true,
          allOf: [obj({ data: envelope.data }), obj({ has_more: envelope.has_more })],
        },
      },
      {
        label: 'an allOf of two objects that each admit null',
        schema: { allOf: [flagged({ data: envelope.data }), flagged({ has_more: envelope.has_more })] },
      },
      {
        label: 'properties beside an allOf, below the flag',
        schema: flagged({ data: envelope.data }, { allOf: [obj({ has_more: envelope.has_more })] }),
      },
    ];

    it.each(spellings.filter((spelling) => (spelling.versions ?? VERSIONS).includes(version)))(
      'gives a nullable list for $label',
      async ({ schema }) => {
        // Before the fix: `response: ListPetsItem[]`. The body kept as the envelope was nullable for the `allOf` and the type list.
        expect(read((await paged(schema, version)).spec)).toBe(NULL_LIST);
      },
    );

    it('has one wrapper when the envelope and its data admit null', async () => {
      const schema = flagged({ ...envelope, data: { ...envelope.data, nullable: true } });
      expect(read((await paged(schema, version)).spec)).toBe(NULL_LIST);
    });

    it('has one wrapper when the data is a $ref to a nullable array component', async () => {
      const schema = flagged({ ...envelope, data: ref('Pets') });
      const { spec } = await paged(schema, version, {
        schemas: { Pets: { type: 'array', nullable: true, items: item } },
      });
      expect(show(onlyOp(spec).response)).toBe('nullable<PetsItem[]>');
      expect(show(onlyOp(spec).pagination?.itemType)).toBe('PetsItem');
    });

    it('reads the item type again when the data is a JSON Pointer', async () => {
      // The pending reference is `response` and `itemType`. The wrapper must be on the two, or the settle leaves `itemType` as the array.
      const Holder = obj({ owners: { type: 'array', items: item } });
      const schema = flagged({ ...envelope, data: ref('Holder/properties/owners') });
      const { spec } = await paged(schema, version, { schemas: { Holder } });
      const op = onlyOp(spec);
      expect(show(op.response)).toBe('nullable<HolderOwner[]>');
      expect(show(op.pagination?.itemType)).toBe('HolderOwner');
      expect(op.pagination?.dataPath).toBe('data');
    });

    it('keeps the envelope that nothing pages as a nullable model', async () => {
      const { spec } = await parse(doc('listPets', { responses: { 200: body(flagged(envelope)) } }, { version }));
      // Before the fix: `ListPetsResponse`.
      expect(show(onlyOp(spec).response)).toBe('nullable<ListPetsResponse>');
      expect(onlyOp(spec).pagination).toBeUndefined();
    });

    it('keeps the envelope of `strategy: none` as a nullable model', async () => {
      const { spec } = await parse(
        doc(
          'listPets',
          { parameters: cursor, 'x-pagination': { strategy: 'none' }, responses: { 200: body(flagged(envelope)) } },
          { version },
        ),
      );
      expect(show(onlyOp(spec).response)).toBe('nullable<ListPetsResponse>');
      expect(onlyOp(spec).pagination).toBeUndefined();
    });

    it('keeps the wrapper of an explicit dataPath as a nullable model', async () => {
      const schema = flagged({ ...envelope, rows: { type: 'array', items: obj({ id: str }) } });
      const { spec } = await parse(
        doc(
          'listPets',
          {
            parameters: cursor,
            'x-pagination': { strategy: 'cursor', param: 'after', dataPath: 'rows' },
            responses: { 200: body(schema) },
          },
          { version },
        ),
      );
      const op = onlyOp(spec);
      expect(show(op.response)).toBe('nullable<ListPetsResponse>');
      expect(op.pagination).toMatchObject({ dataPath: 'rows', itemType: { kind: 'model' } });
    });

    it('does not change an envelope that admits no null', async () => {
      const NOT_NULL = NULL_LIST.replaceAll(/nullable<([^>]+)>/g, '$1');
      expect(read((await paged(obj(envelope), version)).spec)).toBe(NOT_NULL);
      // `nullable: true` with no `type` admits no `null`, in a body and on a field.
      expect(read((await paged({ nullable: true, properties: envelope }, version)).spec)).toBe(NOT_NULL);
    });

    it('does not change an envelope whose data admits null', async () => {
      const schema = obj({ ...envelope, data: { ...envelope.data, nullable: true } });
      const { spec } = await paged(schema, version);
      expect(show(onlyOp(spec).response)).toBe('nullable<ListPetsItem[]>');
      expect(show(contentType(onlyOp(spec).responseContents, NDJSON_TYPE))).toBe('ListPetsApplicationXNdjsonResponse');
    });
  });
});

describe('#g24: a single-resource wrapper that admits null', () => {
  describe.each(VERSIONS)('OpenAPI %s', (version) => {
    const wrappers: Array<{ label: string; schema: Schema; before: string }> = [
      { label: 'the wrapper has the flag', schema: flagged({ pet: resource(version) }), before: 'Pet' },
      {
        label: 'the resource has the flag',
        schema: obj({ pet: resource(version, { nullable: true }) }),
        before: 'Pet',
      },
      {
        label: 'the wrapper and the resource have the flag',
        schema: flagged({ pet: resource(version, { nullable: true }) }),
        before: 'Pet',
      },
      {
        label: 'the required resource has the flag, beside another property',
        schema: obj({ pet: resource(version, { nullable: true }), note: str }, { required: ['pet'] }),
        before: 'Pet',
      },
      {
        label: 'the resource is a oneOf of one object below type: object and the flag',
        schema: obj({ pet: { type: 'object', nullable: true, oneOf: [resource(version)] } }),
        before: 'Pet',
      },
      {
        label: 'the resource is a oneOf of one object that has the flag',
        schema: obj({ pet: { oneOf: [resource(version, { nullable: true })] } }),
        before: 'Pet',
      },
      {
        label: 'the wrapper has the flag and the resource is a oneOf of one object',
        schema: flagged({ pet: { oneOf: [resource(version)] } }),
        before: 'Pet',
      },
      // These two had the `null` before the fix (#677), and they keep one wrapper.
      {
        label: 'the resource is a oneOf of an object and null',
        schema: obj({ pet: { oneOf: [resource(version), nullSchema(version)] } }),
        before: 'nullable<Pet>',
      },
      {
        label: 'the wrapper has the flag and the resource is a oneOf of an object and null',
        schema: flagged({ pet: { oneOf: [resource(version), nullSchema(version)] } }),
        before: 'nullable<Pet>',
      },
    ];
    // The tag names the model in a 3.1 document (`const`). In a 3.0 document the name comes from the operation.
    const name = version === '3.1.0' ? 'Pet' : 'GetPet';

    it.each(wrappers)('gives the nullable resource when $label', async ({ schema }) => {
      const { spec } = await parse(doc('getPet', { responses: { 200: body(schema) } }, { version }));
      expect(show(onlyOp(spec).response)).toBe(`nullable<${name}>`);
      expect(spec.models.map((model) => model.name)).toEqual([name]);
    });

    it('does not change a wrapper that admits no null', async () => {
      const { spec } = await parse(
        doc('getPet', { responses: { 200: body(obj({ pet: resource(version) })) } }, { version }),
      );
      expect(show(onlyOp(spec).response)).toBe(name);
    });
  });
});

// ---------------------------------------------------------------------------
// The public-client surface
// ---------------------------------------------------------------------------

describe('#g24: the public-client surface of an operation with a nullable response', () => {
  const tokenDoc = (version: Version, write: (properties: Schema) => Schema): Schema =>
    doc(
      'createToken',
      {
        'x-public-client': true,
        requestBody: { content: { [JSON_TYPE]: { schema: ref('Token') } } },
        responses: { 200: body(write({ token: ref('Token'), client_secret: str })) },
      },
      { version, schemas: { Token: obj({ code: str, client_secret: str }) } },
    );
  const OPTIONS = { omitFields: ['client_secret'] };

  it.each(ONE_VERSION)('keeps the wrapper and is stable, OpenAPI %s', async (version) => {
    const { spec } = await parse(tokenDoc(version, flagged));
    const once = toPublicClientSurface(spec, undefined, OPTIONS);
    expect(show(onlyOp(once.spec).response)).toBe('nullable<CreateTokenResponse>');
    expect(toPublicClientSurface(once.spec, once.operationHints, OPTIONS)).toEqual(once);
  });

  it.each(ONE_VERSION)('hides what it hides for the response with no null, OpenAPI %s', async (version) => {
    // The oracle: the surface of the document with the flag is the surface of the document
    // without it, with the wrapper around `response` and around its content entry.
    const withNull = toPublicClientSurface((await parse(tokenDoc(version, flagged))).spec, undefined, OPTIONS);
    const without = toPublicClientSurface((await parse(tokenDoc(version, obj))).spec, undefined, OPTIONS);
    const op = onlyOp(withNull.spec);
    expect(op.response).toEqual({ kind: 'nullable', inner: onlyOp(without.spec).response });
    const bare = (type: TypeRef): TypeRef => (type.kind === 'nullable' ? type.inner : type);
    const unwrapped: Operation = {
      ...op,
      response: bare(op.response),
      ...(op.responseContents && {
        responseContents: op.responseContents.map((content) => ({ ...content, type: bare(content.type) })),
      }),
    };
    expect(unwrapped).toEqual(onlyOp(without.spec));
    expect(withNull.spec.models).toEqual(without.spec.models);
    expect(withNull.operationHints).toEqual(without.operationHints);
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe('#g24: left as it is', () => {
  it('does not unwrap a single-resource wrapper that a type list makes nullable', async () => {
    // The readings ask for `type: 'object'`. With a type list the body is the model of the wrapper, and no `null` is lost.
    const { spec } = await parse(doc('getPet', { responses: { 200: body(listed({ pet: resource('3.1.0') })) } }));
    expect(show(onlyOp(spec).response)).toBe('nullable<GetPetResponse>');
    expect(spec.models.map((model) => model.name)).toEqual(['GetPetResponse', 'GetPetResponsePet']);
    const inner = await parse(
      doc('getPet', { responses: { 200: body(obj({ pet: { ...resource('3.1.0'), type: ['object', 'null'] } })) } }),
    );
    expect(show(onlyOp(inner.spec).response)).toBe('GetPetResponse');
    expect(show(modelOf(inner.spec, 'GetPetResponse').fields[0].type)).toBe('nullable<GetPetResponsePet>');
  });

  it('names a nullable body from its tag for the flag only', async () => {
    const tagged = { object: pinned('3.1.0', 'pet'), name: str };
    const flag = await parse(doc('getPet', { responses: { 200: body(flagged(tagged)) } }));
    const list = await parse(doc('getPet', { responses: { 200: body(listed(tagged)) } }));
    expect(show(onlyOp(flag.spec).response)).toBe('nullable<Pet>');
    expect(show(onlyOp(list.spec).response)).toBe('nullable<GetPetResponse>');
  });

  it('has two wrappers for a nullable envelope over a pointer to a nullable array', async () => {
    // The settle writes the type of the pointed schema in place of the pending reference, below
    // the wrapper of the site. This is the form of each nullable site over such a pointer (#609).
    const Holder = obj({ owners: { type: 'array', nullable: true, items: item } });
    const { spec } = await parse(
      doc(
        'listPets',
        {
          parameters: cursor,
          responses: { 200: body(flagged({ ...envelope, data: ref('Holder/properties/owners') })) },
        },
        { schemas: { Holder } },
      ),
    );
    expect(show(onlyOp(spec).response)).toBe('nullable<nullable<HolderOwner[]>>');
    expect(show(onlyOp(spec).pagination?.itemType)).toBe('HolderOwner');
  });

  it('keeps the null of properties beside an enum, whichever reading the body has', async () => {
    // A success body and a field read this schema differently (the object, or the enum). That is
    // not a question of `null`: the two admit it.
    const schema = flagged({ name: str }, { enum: [{ name: 'a' }, null] });
    const { spec } = await parse(
      doc('createPet', { responses: { 200: body(schema) } }, { schemas: { Holder: obj({ body: schema }) } }),
    );
    expect(onlyOp(spec).response.kind).toBe('nullable');
    expect(modelOf(spec, 'Holder').fields[0].type.kind).toBe('nullable');
  });
});
