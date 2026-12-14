import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import type { ApiSpec, Operation, TypeRef, UnionType } from '../../src/ir/types.js';

/**
 * Follow-up G22 of #815: a `oneOf` as a request body had no
 * `compositionKind`, and only the `mapping` that the document writes. The
 * same schema as a field, a response or a webhook payload had
 * `compositionKind: 'oneOf'` and the discriminator that the parser finds:
 * the mapping of the document, the values that the variants pin under the
 * `discriminator` keyword, or the property that tells the variants apart
 * when there is no keyword.
 *
 * Now a request body union has the two keys, under `requestBody` and under
 * each entry of `requestBodyContents`. One function reads the discriminator
 * for a field and for a body (`inlineUnionDiscriminator`). The oracle of
 * this file: the two keys of a body are those of the same schema as a
 * field. Only the names in a derived mapping differ, because a body gives
 * its inline variants names of its own.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const CSV_TYPE = 'text/csv';
const XML_TYPE = 'application/xml';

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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g22-'));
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
const KEYWORD = { discriminator: { propertyName: 'kind' } };

/** The components of each document. `Zoo.dog` is an inline object: a pointer to it settles to the model `ZooDog`. */
const components = (version: Version, extra: Schema = {}): Schema => ({
  AnyPet: { oneOf: [ref('Dog'), ref('Bird')] },
  Bird: kindObject(version, 'bird'),
  BirdAlias: ref('Bird'),
  BirdKind: pinned(version, 'bird'),
  Cat: kindObject(version, 'cat'),
  Dog: kindObject(version, 'dog'),
  Pet: obj({ id: str }),
  Zoo: obj({ dog: kindObject(version, 'zoo'), label: str }),
  ...extra,
});

interface DocOptions {
  version?: Version;
  /** `null`: no `operationId`, so the names come from the path. */
  operationId?: string | null;
  schemas?: Schema;
  paths?: Schema;
}

const operation = (operationId: string | null, content: Record<string, unknown>, extra: Schema = {}): Schema => ({
  ...(operationId === null ? {} : { operationId }),
  tags: ['Pets'],
  requestBody: {
    required: true,
    content: Object.fromEntries(Object.entries(content).map(([type, schema]) => [type, { schema }])),
  },
  responses: { 204: { description: 'ok' } },
  ...extra,
});

/** `POST /pets` with the request body `content`: one schema for each media type. */
function petsDoc(content: Record<string, unknown>, options: DocOptions = {}): Schema {
  const { version = '3.1.0', operationId = 'createPet', schemas, paths } = options;
  return {
    openapi: version,
    info: { title: 'Pets', version: '1.0.0' },
    paths: { '/pets': { post: operation(operationId, content) }, ...paths },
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
const fieldOf = (spec: ApiSpec, model: string, field: string): TypeRef | undefined =>
  spec.models.find((m) => m.name === model)?.fields.find((f) => f.name === field)?.type;

const unwrap = (type: TypeRef | undefined): TypeRef | undefined =>
  type?.kind === 'nullable' ? unwrap(type.inner) : type;
/** The union that a type is, through `nullable` wrappers. */
const unionOf = (type: TypeRef | undefined): UnionType | undefined => {
  const inner = unwrap(type);
  return inner?.kind === 'union' ? inner : undefined;
};
/** The model that a variant is: the model, or the model below a `nullable` wrapper. */
const modelOf = (variant: TypeRef): string | undefined => {
  const inner = unwrap(variant);
  return inner?.kind === 'model' ? inner.name : undefined;
};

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
      if (type.compositionKind) keys.push(type.compositionKind);
      if (type.discriminator) {
        keys.push(`discriminator ${type.discriminator.property} ${JSON.stringify(type.discriminator.mapping)}`);
      }
      return `union(${type.variants.map(show).join(' | ')}${keys.map((key) => `; ${key}`).join('')})`;
    }
    case 'primitive':
      return type.format ? `${type.type}:${type.format}` : type.type;
  }
}

/** Whether a schema writes a `mapping` with an entry. */
const writesMapping = (schema: Schema): boolean =>
  Object.keys((schema.discriminator as { mapping?: object } | undefined)?.mapping ?? {}).length > 0;

/**
 * The two keys of a union, for a compare of two sites. A site gives its
 * inline variants names of its own, so a target of a derived mapping that
 * names the i-th variant is written `#i`. A mapping that the document
 * writes is the same text at each site, and is compared as written.
 */
function keysOf(type: TypeRef | undefined, written: boolean): unknown {
  const union = unionOf(type);
  if (!union) return 'not a union';
  const target = (name: string): string => {
    const index = union.variants.findIndex((variant) => modelOf(variant) === name);
    return written || index === -1 ? name : `#${index}`;
  };
  return {
    compositionKind: union.compositionKind,
    discriminator: union.discriminator
      ? {
          property: union.discriminator.property,
          mapping: Object.entries(union.discriminator.mapping).map(([value, name]) => [value, target(name)]),
        }
      : 'none',
  };
}

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g22: the document of the follow-up, OpenAPI %s', (version) => {
  // One inline `oneOf` at four sites: a request body, a response, a field, and a webhook payload.
  const union = (): Schema => ({ oneOf: [kindObject(version, 'dog'), kindObject(version, 'bird')] });
  const doc = (): Schema => ({
    openapi: version,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: operation(
          'createPet',
          { [JSON_TYPE]: union() },
          { responses: { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: union() } } } } },
        ),
      },
    },
    webhooks: {
      petAdopted: { post: { requestBody: { content: { [JSON_TYPE]: { schema: union() } } }, responses: {} } },
    },
    components: { schemas: { Holder: obj({ body: union() }) } },
  });
  // A `const` names its variant. An `enum` of one value does not: the variants get the name of
  // the body and a number.
  const [dog, bird] =
    version === '3.1.0' ? ['DogCreatePetRequest', 'BirdCreatePetRequest'] : ['CreatePetRequest', 'CreatePetRequest2'];

  it('gives the request body the two keys that the same schema has at each other site', async () => {
    const { spec } = await parse(doc());
    const op = opOf(spec);
    // Before the fix: `union(DogCreatePetRequest | BirdCreatePetRequest)`, with no other key.
    expect(op.requestBody).toEqual({
      kind: 'union',
      variants: [
        { kind: 'model', name: dog },
        { kind: 'model', name: bird },
      ],
      compositionKind: 'oneOf',
      discriminator: { property: 'kind', mapping: { dog, bird } },
    });
    expect({
      requestBody: show(op.requestBody),
      response: show(op.response),
      field: show(fieldOf(spec, 'Holder', 'body')),
      webhook: show(spec.webhooks?.[0]?.requestBody),
    }).toEqual({
      requestBody: `union(${dog} | ${bird}; oneOf; discriminator kind {"dog":"${dog}","bird":"${bird}"})`,
      response:
        'union(CreatePetResponse | BirdCreatePetResponse; oneOf; ' +
        'discriminator kind {"dog":"CreatePetResponse","bird":"BirdCreatePetResponse"})',
      field:
        'union(HolderBody | BirdHolderBody; oneOf; discriminator kind {"dog":"HolderBody","bird":"BirdHolderBody"})',
      webhook:
        'union(PetAdoptedPayload | BirdPetAdoptedPayload; oneOf; ' +
        'discriminator kind {"dog":"PetAdoptedPayload","bird":"BirdPetAdoptedPayload"})',
    });
  });

  it('gives the four sites the same two keys', async () => {
    const { spec } = await parse(doc());
    const op = opOf(spec);
    const field = keysOf(fieldOf(spec, 'Holder', 'body'), false);
    expect(field).toEqual({
      compositionKind: 'oneOf',
      discriminator: {
        property: 'kind',
        mapping: [
          ['dog', '#0'],
          ['bird', '#1'],
        ],
      },
    });
    expect(keysOf(op.requestBody, false)).toEqual(field);
    expect(keysOf(op.response, false)).toEqual(field);
    expect(keysOf(spec.webhooks?.[0]?.requestBody, false)).toEqual(field);
  });

  it('gives each media type of the body the two keys, with the names of that media type', async () => {
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: union(), [FORM_TYPE]: union() }, { version }));
    const op = opOf(spec);
    const fragment = 'ApplicationXWwwFormUrlencoded';
    const [formDog, formBird] = [dog, bird].map((name) => name.replace('Request', `${fragment}Request`));
    expect(show(op.requestBody)).toBe(
      `union(${dog} | ${bird}; oneOf; discriminator kind {"dog":"${dog}","bird":"${bird}"})`,
    );
    expect(entryOf(op, JSON_TYPE)).toBe(op.requestBody);
    expect(show(entryOf(op, FORM_TYPE))).toBe(
      `union(${formDog} | ${formBird}; oneOf; discriminator kind {"dog":"${formDog}","bird":"${formBird}"})`,
    );
  });
});

// ---------------------------------------------------------------------------
// The oracle: the two keys of a body are those of the same schema as a field
// ---------------------------------------------------------------------------

/** Each way to write a `oneOf` that the parser types as a union in a body and as a field. */
const UNIONS: Record<string, (version: Version) => Schema> = {
  'two inline objects that pin `kind`': (v) => ({ oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }),
  'three inline objects that pin `kind`': (v) => ({
    oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird'), kindObject(v, 'cat')],
  }),
  'two inline objects with titles': (v) => ({
    oneOf: [kindObject(v, 'dog', { title: 'DogForm' }), kindObject(v, 'bird', { title: 'BirdForm' })],
  }),
  'two inline objects `{ a }` and `{ b }`': () => ({ oneOf: [obj({ a: str }), obj({ b: str })] }),
  'two inline objects that pin one value': (v) => ({
    oneOf: [kindObject(v, 'dog'), kindObject(v, 'dog', { required: ['kind', 'name'] })],
  }),
  'two inline objects that share a value before `kind`': (v) => ({
    oneOf: [
      obj({ v: pinned(v, 'v1'), kind: pinned(v, 'dog'), name: str }),
      obj({ v: pinned(v, 'v1'), kind: pinned(v, 'bird'), name: str }),
    ],
  }),
  'values that are names of `Object.prototype`': (v) => ({
    oneOf: [kindObject(v, 'constructor'), kindObject(v, 'toString'), kindObject(v, '__proto__')],
  }),
  'values pinned through an `allOf` and through a const component': (v) => ({
    oneOf: [obj({ kind: { allOf: [pinned(v, 'dog')] }, name: str }), obj({ kind: ref('BirdKind'), name: str })],
  }),
  'two inline objects under the keyword, nullable': (v) =>
    v === '3.0.3'
      ? { nullable: true, oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')], ...KEYWORD }
      : { oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird'), { type: 'null' }], ...KEYWORD },
  'two inline objects under the keyword, beside a nullable `type`': (v) =>
    v === '3.0.3'
      ? { type: 'object', nullable: true, oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')], ...KEYWORD }
      : { type: ['object', 'null'], oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')], ...KEYWORD },
  'two inline objects, nullable': (v) =>
    v === '3.0.3'
      ? { nullable: true, oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }
      : { oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird'), { type: 'null' }] },
  'two `$ref` variants': () => ({ oneOf: [ref('Dog'), ref('Bird')] }),
  'three `$ref` variants': () => ({ oneOf: [ref('Dog'), ref('Bird'), ref('Cat')] }),
  'two `$ref` variants under the keyword': () => ({ oneOf: [ref('Dog'), ref('Bird')], ...KEYWORD }),
  'two `$ref` variants with a `mapping` for each': () => ({
    oneOf: [ref('Dog'), ref('Bird')],
    discriminator: { propertyName: 'kind', mapping: { dog: '#/components/schemas/Dog', bird: 'Bird' } },
  }),
  'two `$ref` variants with a `mapping` for one': () => ({
    oneOf: [ref('Dog'), ref('Bird')],
    discriminator: { propertyName: 'kind', mapping: { dog: '#/components/schemas/Dog' } },
  }),
  'a `mapping` with a target that is no variant': () => ({
    oneOf: [ref('Dog'), ref('Bird')],
    discriminator: { propertyName: 'kind', mapping: { dog: 'Dog', other: 'cat_dto', pet: '#/components/schemas/Pet' } },
  }),
  'an empty `mapping`': () => ({
    oneOf: [ref('Dog'), ref('Bird')],
    discriminator: { propertyName: 'kind', mapping: {} },
  }),
  'the keyword on a property that no variant pins': () => ({
    oneOf: [ref('Dog'), ref('Bird')],
    discriminator: { propertyName: 'name' },
  }),
  'two `$ref` variants, nullable': (v) =>
    v === '3.0.3'
      ? { nullable: true, oneOf: [ref('Dog'), ref('Bird')] }
      : { oneOf: [ref('Dog'), ref('Bird'), { type: 'null' }] },
  'two `$ref` variants beside a nullable `type`': (v) =>
    v === '3.0.3'
      ? { type: 'object', nullable: true, oneOf: [ref('Dog'), ref('Bird')] }
      : { type: ['object', 'null'], oneOf: [ref('Dog'), ref('Bird')] },
  'two `$ref` variants with limits and a description': () => ({
    description: 'A pet.',
    maxProperties: 4,
    oneOf: [ref('Dog'), ref('Bird')],
  }),
  'a `$ref` and an inline object': (v) => ({ oneOf: [ref('Dog'), kindObject(v, 'bird')] }),
  'a `$ref` and an inline object under the keyword': (v) => ({
    oneOf: [ref('Dog'), kindObject(v, 'bird')],
    ...KEYWORD,
  }),
  'one `$ref` variant': () => ({ oneOf: [ref('Dog')] }),
  'one `$ref` two times': () => ({ oneOf: [ref('Dog'), ref('Dog')] }),
  'a `$ref` and an alias of a component': () => ({ oneOf: [ref('Dog'), ref('BirdAlias')] }),
  'a string and a `$ref`': () => ({ oneOf: [str, ref('Dog')] }),
  'a string and a `$ref` under the keyword': () => ({ oneOf: [str, ref('Dog')], ...KEYWORD }),
  '`allOf` wrappers of two components': () => ({ oneOf: [{ allOf: [ref('Dog')] }, { allOf: [ref('Bird')] }] }),
  'a nullable wrapper of a component, and a `$ref`': (v) => ({
    oneOf: [
      v === '3.0.3' ? { nullable: true, allOf: [ref('Dog')] } : { oneOf: [ref('Dog'), { type: 'null' }] },
      ref('Bird'),
    ],
  }),
  'a union component and a model': () => ({ oneOf: [ref('AnyPet'), ref('Pet')] }),
  'a nested union that pins `kind`, and a `$ref`': (v) => ({
    oneOf: [{ oneOf: [kindObject(v, 'dog'), kindObject(v, 'bird')] }, ref('Cat')],
  }),
  'a pointer variant and a `$ref`': () => ({ oneOf: [ref('Zoo/properties/dog'), ref('Bird')] }),
  'a pointer variant and a `$ref` under the keyword': () => ({
    oneOf: [ref('Zoo/properties/dog'), ref('Bird')],
    ...KEYWORD,
  }),
  'a pointer variant and an inline object': (v) => ({ oneOf: [ref('Zoo/properties/dog'), kindObject(v, 'bird')] }),
  'a `mapping` entry that is a pointer': () => ({
    oneOf: [ref('Zoo/properties/dog'), ref('Bird')],
    discriminator: { propertyName: 'kind', mapping: { zoo: '#/components/schemas/Zoo/properties/dog' } },
  }),
  'a `mapping` entry that is a pointer outside the variants': () => ({
    oneOf: [ref('Dog'), ref('Bird')],
    discriminator: { propertyName: 'kind', mapping: { zoo: '#/components/schemas/Zoo/properties/dog', dog: 'Dog' } },
  }),
  'a pointer variant to a string, and a `$ref`': () => ({ oneOf: [ref('Zoo/properties/label'), ref('Bird')] }),
  'a pointer variant to a string, and a `$ref`, under the keyword': () => ({
    oneOf: [ref('Zoo/properties/label'), ref('Bird')],
    ...KEYWORD,
  }),
  'a nullable inline variant under the keyword, and a `$ref`': (v) => ({
    oneOf: [v === '3.0.3' ? kindObject(v, 'dog') : { ...kindObject(v, 'dog'), type: ['object', 'null'] }, ref('Bird')],
    ...KEYWORD,
  }),
};

/** The sites of one document: the same schema as a field and as the body of five operations. */
const SITES = {
  'the JSON body': (spec: ApiSpec) => opOf(spec, 'jsonAlone').requestBody,
  'the form body': (spec: ApiSpec) => opOf(spec, 'formAlone').requestBody,
  'a body outside the pick': (spec: ApiSpec) => entryOf(opOf(spec, 'jsonThenCsv'), CSV_TYPE),
  'a body outside the pick, before the JSON body': (spec: ApiSpec) => entryOf(opOf(spec, 'csvThenJson'), CSV_TYPE),
  'a body that the parser does not read as `requestBody`': (spec: ApiSpec) => entryOf(opOf(spec, 'xmlAlone'), XML_TYPE),
} as const;

/** One document with `schema` as the field `Holder.body`, and as the body at each site of `SITES`. */
function sitesDoc(version: Version, schema: () => Schema): Schema {
  return {
    openapi: version,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/a': { post: operation('jsonAlone', { [JSON_TYPE]: schema() }) },
      '/b': { post: operation('formAlone', { [FORM_TYPE]: schema() }) },
      '/c': { post: operation('jsonThenCsv', { [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: schema() }) },
      '/d': { post: operation('csvThenJson', { [CSV_TYPE]: schema(), [JSON_TYPE]: ref('Pet') }) },
      '/e': { post: operation('xmlAlone', { [XML_TYPE]: schema() }) },
    },
    components: { schemas: components(version, { Holder: obj({ body: schema() }) }) },
  };
}

describe.each(VERSIONS)(
  '#g22: the two keys of a body are those of the same schema as a field, OpenAPI %s',
  (version) => {
    it.each(Object.keys(UNIONS))('%s', async (label) => {
      const schema = (): Schema => UNIONS[label](version);
      const { spec } = await parse(sitesDoc(version, schema));
      const written = writesMapping(schema());
      const field = fieldOf(spec, 'Holder', 'body');
      const expected = keysOf(field, written);
      // Each row is a union as a field, with `compositionKind`.
      expect(unionOf(field)?.compositionKind, 'the field').toBe('oneOf');
      const models = new Set(spec.models.map((m) => m.name));
      for (const [site, read] of Object.entries(SITES)) {
        const body = read(spec);
        expect(keysOf(body, written), site).toEqual(expected);
        // A derived mapping names only the models of the variants of its union.
        const union = unionOf(body)!;
        if (written || !union.discriminator) continue;
        const variants = union.variants.map(modelOf);
        for (const target of Object.values(union.discriminator.mapping)) {
          expect(variants, `${site}: ${target}`).toContain(target);
          expect(models.has(target), `${site}: ${target}`).toBe(true);
        }
      }
    });

    it('has a row for each of the three sources of a discriminator, and for a union with none', async () => {
      // What the rows above compare, counted: the oracle is not empty.
      const counts = { written: 0, keyword: 0, implicit: 0, none: 0 };
      for (const make of Object.values(UNIONS)) {
        const schema = make(version);
        const { spec } = await parse(sitesDoc(version, () => make(version)));
        const union = unionOf(opOf(spec, 'jsonAlone').requestBody)!;
        if (!union.discriminator) counts.none++;
        else if (writesMapping(schema)) counts.written++;
        else if (schema.discriminator) counts.keyword++;
        else counts.implicit++;
      }
      expect(counts).toEqual({ written: 5, keyword: 10, implicit: 18, none: 8 });
    });
  },
);

// ---------------------------------------------------------------------------
// Neighbors: the type of each body, as text
// ---------------------------------------------------------------------------

describe('#g22: the neighbors of the document, OpenAPI 3.1.0', () => {
  const pin = (kind: string, extra: Schema = {}): Schema => kindObject('3.1.0', kind, extra);
  /** `requestBody` with the schema as the JSON body, and the type of the same schema under `text/csv`. */
  const both = async (schema: Schema): Promise<[string, string]> => {
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }));
    const op = opOf(spec);
    return [show(op.requestBody), show(entryOf(op, CSV_TYPE))];
  };
  const refs = [ref('Dog'), ref('Bird')];
  const found = 'union(Dog | Bird; oneOf; discriminator kind {"dog":"Dog","bird":"Bird"})';

  it('finds the property that tells two components apart, without the keyword', async () => {
    // Before the fix: `union(Dog | Bird)`.
    expect(await both({ oneOf: refs })).toEqual([found, found]);
  });

  it('reads the values that the variants pin, under the keyword without a `mapping`', async () => {
    // Before the fix: `union(Dog | Bird; discriminator kind {})`.
    expect(await both({ oneOf: refs, ...KEYWORD })).toEqual([found, found]);
    expect(await both({ oneOf: refs, discriminator: { propertyName: 'kind', mapping: {} } })).toEqual([found, found]);
  });

  it('keeps the mapping that the document writes, and adds `compositionKind`', async () => {
    // Before the fix: the same discriminator, and no `compositionKind`.
    const one = { propertyName: 'kind', mapping: { dog: '#/components/schemas/Dog' } };
    const partial = 'union(Dog | Bird; oneOf; discriminator kind {"dog":"Dog"})';
    expect(await both({ oneOf: refs, discriminator: one })).toEqual([partial, partial]);
    const spelled = { propertyName: 'kind', mapping: { dog: 'Dog', other: 'cat_dto' } };
    const asWritten = 'union(Dog | Bird; oneOf; discriminator kind {"dog":"Dog","other":"cat_dto"})';
    expect(await both({ oneOf: refs, discriminator: spelled })).toEqual([asWritten, asWritten]);
  });

  it('names an inline variant in the mapping by the model of the body', async () => {
    expect(await both({ oneOf: [pin('dog'), pin('bird')] })).toEqual([
      'union(DogCreatePetRequest | BirdCreatePetRequest; oneOf; ' +
        'discriminator kind {"dog":"DogCreatePetRequest","bird":"BirdCreatePetRequest"})',
      'union(DogCreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; oneOf; ' +
        'discriminator kind {"dog":"DogCreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})',
    ]);
    // A title does not name a variant of a body, so the mapping does not have the title.
    expect(await both({ oneOf: [pin('dog', { title: 'DogForm' }), pin('bird', { title: 'BirdForm' })] })).toEqual([
      'union(DogCreatePetRequest | BirdCreatePetRequest; oneOf; ' +
        'discriminator kind {"dog":"DogCreatePetRequest","bird":"BirdCreatePetRequest"})',
      'union(DogCreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; oneOf; ' +
        'discriminator kind {"dog":"DogCreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})',
    ]);
    expect(await both({ oneOf: [ref('Dog'), pin('bird')] })).toEqual([
      'union(Dog | BirdCreatePetRequest; oneOf; discriminator kind {"dog":"Dog","bird":"BirdCreatePetRequest"})',
      'union(Dog | BirdCreatePetTextCsvRequest; oneOf; discriminator kind {"dog":"Dog","bird":"BirdCreatePetTextCsvRequest"})',
    ]);
  });

  it('gives a union with no discriminator `compositionKind` only', async () => {
    // Before the fix each of these had no key.
    const [a] = await both({ oneOf: [obj({ a: str }), obj({ b: str })] });
    expect(a).toBe('union(CreatePetRequest | CreatePetRequestWithB; oneOf)');
    expect((await both({ oneOf: [ref('Dog')] }))[0]).toBe('union(Dog; oneOf)');
    expect((await both({ oneOf: [str, ref('Dog')] }))[0]).toBe('union(string | Dog; oneOf)');
    expect((await both({ oneOf: [ref('AnyPet'), ref('Pet')] }))[0]).toBe('union(AnyPet | Pet; oneOf)');
    // Two variants pin one value: no property tells them apart.
    expect((await both({ oneOf: [pin('dog'), pin('dog', { required: ['kind', 'name'] })] }))[0]).toBe(
      'union(DogCreatePetRequest | DogCreatePetRequest2; oneOf)',
    );
    // Under the keyword a variant without a name gives the mapping `{}`, as at each other site.
    expect((await both({ oneOf: [str, ref('Dog')], ...KEYWORD }))[0]).toBe(
      'union(string | Dog; oneOf; discriminator kind {})',
    );
  });

  it('gives a nullable body the two keys below the `nullable` wrapper', async () => {
    const wrapped = `nullable<${found}>`;
    expect(await both({ oneOf: [...refs, { type: 'null' }] })).toEqual([wrapped, wrapped]);
    expect(await both({ oneOf: refs, nullable: true })).toEqual([wrapped, wrapped]);
    expect(await both({ type: ['object', 'null'], oneOf: refs })).toEqual([wrapped, wrapped]);
    // A `oneOf` of inline objects under the keyword does not fold when the body can be `null`.
    // Before the fix its mapping was `{}`.
    expect(await both({ oneOf: [pin('dog'), pin('bird'), { type: 'null' }], ...KEYWORD })).toEqual([
      'nullable<union(DogCreatePetRequest | BirdCreatePetRequest; oneOf; ' +
        'discriminator kind {"dog":"DogCreatePetRequest","bird":"BirdCreatePetRequest"})>',
      'nullable<union(DogCreatePetTextCsvRequest | BirdCreatePetTextCsvRequest; oneOf; ' +
        'discriminator kind {"dog":"DogCreatePetTextCsvRequest","bird":"BirdCreatePetTextCsvRequest"})>',
    ]);
  });

  it('names a nullable inline variant by its model', async () => {
    const schema = { oneOf: [{ ...pin('dog'), type: ['object', 'null'] }, pin('bird')] };
    expect((await both(schema))[0]).toBe(
      'nullable<union(nullable<CreatePetRequest> | BirdCreatePetRequest; oneOf; ' +
        'discriminator kind {"dog":"CreatePetRequest","bird":"BirdCreatePetRequest"})>',
    );
  });

  it('keeps the limits of the body on the union, beside the two keys', async () => {
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: { oneOf: refs, maxProperties: 4 } }));
    expect(opOf(spec).requestBody).toEqual({
      kind: 'union',
      variants: [
        { kind: 'model', name: 'Dog' },
        { kind: 'model', name: 'Bird' },
      ],
      compositionKind: 'oneOf',
      discriminator: { property: 'kind', mapping: { dog: 'Dog', bird: 'Bird' } },
      constraints: { maxProperties: 4 },
    });
  });
});

// ---------------------------------------------------------------------------
// The names in a derived mapping follow the models
// ---------------------------------------------------------------------------

describe('#g22: a derived mapping names the models of the union, after each pass', () => {
  const pin = (kind: string, extra: Schema = {}): Schema => kindObject('3.1.0', kind, extra);
  const union = (): Schema => ({ oneOf: [pin('dog'), pin('bird')] });

  /** Each target of the mapping of `type` is a variant of `type` and a model of `spec`. */
  const expectTrueMapping = (spec: ApiSpec, type: TypeRef | undefined): void => {
    const body = unionOf(type);
    expect(body?.discriminator).toBeDefined();
    const variants = body!.variants.map(modelOf);
    expect(Object.values(body!.discriminator!.mapping)).toEqual(variants);
    for (const name of variants) expect(spec.models.map((m) => m.name)).toContain(name);
  };

  it('has the names that `schemaNameTransform` gives', async () => {
    const options = { schemaNameTransform: (name: string) => `Api${name}` };
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: union(), [CSV_TYPE]: union() }), options);
    const op = opOf(spec);
    expect(unionOf(op.requestBody)?.discriminator?.mapping).toEqual({
      dog: 'ApiDogCreatePetRequest',
      bird: 'ApiBirdCreatePetRequest',
    });
    expect(unionOf(entryOf(op, CSV_TYPE))?.discriminator?.mapping).toEqual({
      dog: 'ApiDogCreatePetTextCsvRequest',
      bird: 'ApiBirdCreatePetTextCsvRequest',
    });
  });

  it('has the names from the path when the operation has no `operationId`', async () => {
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: union(), [CSV_TYPE]: union() }, { operationId: null }));
    const [op] = opsOf(spec);
    expectTrueMapping(spec, op.requestBody);
    expectTrueMapping(spec, entryOf(op, CSV_TYPE));
    expect(unionOf(op.requestBody)?.discriminator?.mapping).toEqual({
      dog: 'DogPetsPostRequest',
      bird: 'BirdPetsPostRequest',
    });
  });

  it('follows a variant of the pick that steps around a component of another shape', async () => {
    const schemas = { DogCreatePetRequest: obj({ other: str }) };
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: union() }, { schemas }));
    const op = opOf(spec);
    expectTrueMapping(spec, op.requestBody);
    // A pass gives the inline model another name, and the entry follows the variant.
    expect(show(op.requestBody)).toBe(
      'union(CreatePetDogCreatePetRequest | BirdCreatePetRequest; oneOf; ' +
        'discriminator kind {"dog":"CreatePetDogCreatePetRequest","bird":"BirdCreatePetRequest"})',
    );
    expect(spec.models.find((m) => m.name === 'DogCreatePetRequest')?.fields.map((f) => f.name)).toEqual(['other']);
  });

  it('follows a variant outside the pick that steps around a component of another shape', async () => {
    const schemas = { DogCreatePetTextCsvRequest: obj({ other: str }) };
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: union() }, { schemas }));
    const entry = entryOf(opOf(spec), CSV_TYPE);
    expectTrueMapping(spec, entry);
    expect(unionOf(entry)?.discriminator?.mapping).toEqual({
      dog: 'DogCreatePetTextCsvRequest2',
      bird: 'BirdCreatePetTextCsvRequest',
    });
  });

  it('follows a nullable variant whose model a pass renames', async () => {
    // The nullable variant takes the name of the body, and the component `CreatePetRequest` has
    // another shape. A pass renames the inline model, and the entry follows the variant.
    const schema = { oneOf: [{ ...pin('dog'), type: ['object', 'null'] }, pin('bird')] };
    const { spec, warnings } = await parse(
      petsDoc({ [JSON_TYPE]: schema }, { schemas: { CreatePetRequest: obj({ other: str }) } }),
    );
    const op = opOf(spec);
    expectTrueMapping(spec, op.requestBody);
    const mapping = unionOf(op.requestBody)!.discriminator!.mapping;
    expect(mapping.dog).not.toBe('CreatePetRequest');
    expect(spec.models.find((m) => m.name === mapping.dog)?.fields.map((f) => f.name)).toEqual(['kind', 'name']);
    expect(warnings.join('\n')).toContain('CreatePetRequest');
  });

  it('gives two operations with one body schema the mapping of their own models', async () => {
    const paths = { '/birds': { post: operation('createBird', { [JSON_TYPE]: union(), [CSV_TYPE]: union() }) } };
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: union(), [CSV_TYPE]: union() }, { paths }));
    for (const name of ['createPet', 'createBird']) {
      const op = opOf(spec, name);
      expectTrueMapping(spec, op.requestBody);
      expectTrueMapping(spec, entryOf(op, CSV_TYPE));
    }
    expect(unionOf(opOf(spec, 'createBird').requestBody)?.discriminator?.mapping).toEqual({
      dog: 'DogCreateBirdRequest',
      bird: 'BirdCreateBirdRequest',
    });
  });

  it('gives each operation of a shared Request Body Object the two keys', async () => {
    const shared = { $ref: '#/components/requestBodies/NewPet' };
    const doc = {
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1.0.0' },
      paths: {
        '/pets': {
          post: {
            operationId: 'createPet',
            tags: ['Pets'],
            requestBody: shared,
            responses: { 204: { description: 'ok' } },
          },
        },
        '/pets/all': {
          put: {
            operationId: 'replacePet',
            tags: ['Pets'],
            requestBody: shared,
            responses: { 204: { description: 'ok' } },
          },
        },
      },
      components: {
        schemas: components('3.1.0'),
        requestBodies: { NewPet: { content: { [JSON_TYPE]: { schema: union() }, [CSV_TYPE]: { schema: union() } } } },
      },
    };
    const { spec } = await parse(doc);
    for (const name of ['createPet', 'replacePet']) {
      const op = opOf(spec, name);
      expectTrueMapping(spec, op.requestBody);
      expectTrueMapping(spec, entryOf(op, CSV_TYPE));
    }
  });
});

// ---------------------------------------------------------------------------
// A variant that is a pointer deeper into a component
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g22: a body with a pointer variant, OpenAPI %s', (version) => {
  const pointer = ref('Zoo/properties/dog');
  const read = async (schema: Schema): Promise<[string, string, string[]]> => {
    const parsed = await parse(petsDoc({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }, { version }));
    const op = opOf(parsed.spec);
    return [show(op.requestBody), show(entryOf(op, CSV_TYPE)), parsed.warnings];
  };

  it('names the pointer variant in a derived mapping by the model that it settles to', async () => {
    // Before the fix: `union(ZooDog | Bird)` without the keyword, and the mapping `{}` under it.
    const settled = 'union(ZooDog | Bird; oneOf; discriminator kind {"zoo":"ZooDog","bird":"Bird"})';
    expect(await read({ oneOf: [pointer, ref('Bird')] })).toEqual([settled, settled, []]);
    expect(await read({ oneOf: [pointer, ref('Bird')], ...KEYWORD })).toEqual([settled, settled, []]);
  });

  it('settles an entry that the document writes as a pointer, as before', async () => {
    const mapping = { zoo: '#/components/schemas/Zoo/properties/dog' };
    const settled = 'union(ZooDog | Bird; oneOf; discriminator kind {"zoo":"ZooDog"})';
    expect(await read({ oneOf: [pointer, ref('Bird')], discriminator: { propertyName: 'kind', mapping } })).toEqual([
      settled,
      settled,
      [],
    ]);
  });

  it('derives no mapping when the pointer settles to a type that is not a model', async () => {
    const label = ref('Zoo/properties/label');
    const none = 'union(string | Bird; oneOf)';
    expect(await read({ oneOf: [label, ref('Bird')] })).toEqual([none, none, []]);
    const empty = 'union(string | Bird; oneOf; discriminator kind {})';
    expect(await read({ oneOf: [label, ref('Bird')], ...KEYWORD })).toEqual([empty, empty, []]);
  });
});

// ---------------------------------------------------------------------------
// One IR for the spellings of one union
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g22: the spellings of one discriminator, OpenAPI %s', (version) => {
  it('gives one IR for a body with a full `mapping`, with the keyword only, and with no keyword', async () => {
    const variants = [ref('Dog'), ref('Bird')];
    const full = {
      propertyName: 'kind',
      mapping: { dog: '#/components/schemas/Dog', bird: '#/components/schemas/Bird' },
    };
    const spellings = [{ oneOf: variants, discriminator: full }, { oneOf: variants, ...KEYWORD }, { oneOf: variants }];
    const specs: ApiSpec[] = [];
    for (const schema of spellings) {
      specs.push((await parse(petsDoc({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }, { version }))).spec);
    }
    // Before the fix the three bodies had three discriminators: the mapping, `{}`, and none.
    expect(opOf(specs[1]).requestBody).toEqual(opOf(specs[0]).requestBody);
    expect(opOf(specs[2]).requestBody).toEqual(opOf(specs[0]).requestBody);
    for (const from of specs) {
      for (const to of specs) expect(diffSpecs(from, to).changes).toEqual([]);
    }
  });
});

describe('#g22: what `oagen diff` reports for a change of a `oneOf` body', () => {
  const two = [ref('Dog'), ref('Bird')];
  const three = [ref('Dog'), ref('Bird'), ref('Cat')];
  /** The classification of each change from the body `from` to the body `to`. */
  const report = async (from: Schema, to: Schema): Promise<string[]> => {
    const before = (await parse(petsDoc({ [JSON_TYPE]: from }))).spec;
    const after = (await parse(petsDoc({ [JSON_TYPE]: to }))).spec;
    return diffSpecs(before, after).changes.map((change) => `${change.kind}: ${change.classification}`);
  };

  it('reports a variant that the body gets as additive, and a variant that it loses as breaking', async () => {
    // The new entry of the mapping does not change the report: it was the same before the fix.
    expect(await report({ oneOf: two }, { oneOf: three })).toEqual(['operation-modified: additive']);
    expect(await report({ oneOf: three }, { oneOf: two })).toEqual(['operation-modified: breaking']);
    expect(await report({ oneOf: two, ...KEYWORD }, { oneOf: three, ...KEYWORD })).toEqual([
      'operation-modified: additive',
    ]);
  });

  it('reports no change when the document gets the keyword, or the mapping that the parser derives', async () => {
    // Before the fix each of the two was a breaking change of the body, and no change of a field.
    expect(await report({ oneOf: two }, { oneOf: two, ...KEYWORD })).toEqual([]);
    const mapping = { dog: '#/components/schemas/Dog', bird: '#/components/schemas/Bird' };
    expect(await report({ oneOf: two }, { oneOf: two, discriminator: { propertyName: 'kind', mapping } })).toEqual([]);
  });

  it('reports a body that changes from `oneOf` to `anyOf`', async () => {
    // Before the fix this was no change: the `oneOf` body had no `compositionKind` to compare.
    expect(await report({ oneOf: two }, { anyOf: two })).toEqual(['operation-modified: breaking']);
  });
});

// ---------------------------------------------------------------------------
// What does not change
// ---------------------------------------------------------------------------

describe('#g22: what does not change', () => {
  const pin = (kind: string, extra: Schema = {}): Schema => kindObject('3.1.0', kind, extra);
  const body = async (schema: Schema, options: DocOptions = {}): Promise<string> =>
    show(opOf((await parse(petsDoc({ [JSON_TYPE]: schema }, options))).spec).requestBody);

  it('keeps the names of the variants of a body', async () => {
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: { oneOf: [pin('dog'), pin('bird')] } }));
    expect(spec.models.map((m) => m.name).filter((name) => name.endsWith('Request'))).toEqual([
      'DogCreatePetRequest',
      'BirdCreatePetRequest',
    ]);
  });

  it('keeps the fold of a `oneOf` of inline objects under the keyword into one object', async () => {
    expect(await body({ oneOf: [pin('dog'), pin('bird')], ...KEYWORD })).toBe('CreatePetRequest');
  });

  it('keeps each body that the parser types as it types a field', async () => {
    expect(await body({ anyOf: [ref('Dog'), ref('Bird')] })).toBe('union(Dog | Bird; anyOf)');
    expect(await body({ anyOf: [ref('Dog'), ref('Bird')], ...KEYWORD })).toBe(
      'union(Dog | Bird; anyOf; discriminator kind {"dog":"Dog","bird":"Bird"})',
    );
    expect(await body({ oneOf: [ref('Dog'), { type: 'null' }] })).toBe('nullable<Dog>');
    expect(await body(ref('AnyPet'))).toBe('AnyPet');
    expect(await body({ oneOf: [{ const: 'a' }, { const: 'b' }] })).toBe('enum CreatePetRequest');
    expect(await body({ type: 'array', items: { oneOf: [ref('Dog'), ref('Bird')] } })).toBe(
      'union(Dog | Bird; oneOf; discriminator kind {"dog":"Dog","bird":"Bird"})[]',
    );
  });

  it('keeps a body that is a type list a union without `compositionKind`', async () => {
    expect(await body({ type: ['object', 'string'], properties: { name: str } })).toBe(
      'union(CreatePetRequest | string)',
    );
  });

  it('keeps the union component of a body as it is', async () => {
    const { spec } = await parse(petsDoc({ [JSON_TYPE]: ref('AnyPet') }));
    const anyPet = spec.models.find((m) => m.name === 'AnyPet');
    expect(anyPet?.compositionKind).toBe('oneOf');
    expect(anyPet?.discriminator).toEqual({ property: 'kind', mapping: { dog: 'Dog', bird: 'Bird' } });
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe('#g22: left as it is', () => {
  const pin = (kind: string, extra: Schema = {}): Schema => kindObject('3.1.0', kind, extra);
  const sites = async (
    schema: Schema,
    schemas: Schema = {},
  ): Promise<{ field: string; body: string; models: string[] }> => {
    const doc = petsDoc({ [JSON_TYPE]: schema }, { schemas: { Holder: obj({ body: schema }), ...schemas } });
    const { spec } = await parse(doc);
    return {
      field: show(fieldOf(spec, 'Holder', 'body')),
      body: show(opOf(spec).requestBody),
      models: spec.models.map((m) => m.name),
    };
  };

  // This row changed in #g25. The body was `union(; oneOf)`: a union of no variant, with
  // `compositionKind` only. An empty `oneOf` is no union now, so the body has the reading of the
  // field.
  it('gives a `oneOf` with no variant the reading of a field: `unknown` (#g25)', async () => {
    const { field, body } = await sites({ oneOf: [] });
    expect({ field, body }).toEqual({ field: 'unknown', body: 'unknown' });
  });

  it('keeps a nullable wrapper around one inline object a union of one variant, where a field is the model', async () => {
    const { field, body } = await sites({ oneOf: [obj({ name: str }), { type: 'null' }] });
    expect({ field, body }).toEqual({
      field: 'nullable<HolderBody>',
      body: 'nullable<union(CreatePetRequest; oneOf)>',
    });
  });

  it('gives no entry to an inline variant whose type list names a second type', async () => {
    // The type of such a variant is a union of a model and a string. A pass that renames the
    // model moves a mapping entry only with a variant that is a model, or a nullable model. So
    // the body gives the variant no name, and derives no mapping.
    const schema = { oneOf: [{ ...pin('dog'), type: ['object', 'string'] }, ref('Bird')] };
    const { field, body } = await sites(schema);
    expect(body).toBe('union(union(CreatePetRequest | string) | Bird; oneOf)');
    expect(field).toBe(
      'union(union(HolderBody | string) | Bird; oneOf; discriminator kind {"dog":"HolderBody","bird":"Bird"})',
    );
    expect((await sites({ ...schema, ...KEYWORD })).body).toBe(
      'union(union(CreatePetRequest | string) | Bird; oneOf; discriminator kind {})',
    );
    // With a component that has the name of the body, a pass renames the inline model. No entry
    // of the body names the component.
    const renamed = await sites(schema, { CreatePetRequest: obj({ other: str }) });
    expect(renamed.body).toBe('union(union(CreatePetRequest2 | string) | Bird; oneOf)');
  });

  // This row changed in #873. A body read such a variant as the reference, and the body could be
  // `null`: `nullable<union(Dog | Bird | Cat; oneOf)>`, and `discriminator kind {}` under the
  // keyword. A field read it as a `null` variant: `nullable<union(Bird | Cat; …)>`. Now a variant
  // with a `$ref` is the reference at each site, so the body and the field are those of the plain
  // `$ref`, and the body derives the mapping.
  it('reads a `$ref` variant that writes `type: null` beside it as the reference, in a body and in a field (#873)', async () => {
    const mapped = 'union(Dog | Bird | Cat; oneOf; discriminator kind {"dog":"Dog","bird":"Bird","cat":"Cat"})';
    const plain = { oneOf: [ref('Dog'), ref('Bird'), ref('Cat')] };
    for (const type of ['null', ['null']]) {
      const schema = { oneOf: [{ ...ref('Dog'), type }, ref('Bird'), ref('Cat')] };
      const { field, body } = await sites(schema);
      expect(body).toBe(mapped);
      expect(field).toBe(mapped);
      expect((await sites({ ...schema, ...KEYWORD })).body).toBe(mapped);
      expect({ field, body }).toEqual(await sites(plain).then(({ field, body }) => ({ field, body })));
    }
  });
});
