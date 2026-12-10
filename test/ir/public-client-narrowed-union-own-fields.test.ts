import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Field, HttpMethod, Model, Operation, Service, TypeRef, UnionType } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up G03 of #820, #822 and #824: an operation without
 * `x-public-client` is kept through the marked variants of its union body,
 * and the run narrows the union to those variants. Four things kept a part
 * of a variant that left, or of a field that left:
 *
 * 1. The own `fields` of a union component. The parser gives such a
 *    component the properties of its inline variants as optional fields.
 *    The run narrowed `variants` and left `fields`.
 * 2. The hint of the operation. `defaults`, `inferFromClient` and the lists
 *    of a `split` wrapper kept the name of a field that only a variant that
 *    left declares.
 * 3. The mapping of a union that a field writes inline. No walk read an
 *    entry that names a model outside the variants, so that model kept its
 *    omitted fields for a request body.
 * 4. The discriminator of a union that a request body reaches, when
 *    `omitFields` has its property. The variants lost the field, and the
 *    union kept the discriminator.
 *
 * The oracle for 1 and 2 is the document by hand: the same document with
 * the unmarked variants deleted from the union.
 */

// ---------------------------------------------------------------------------
// Helpers: documents
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const SECRET = 'secret';
const NONE: PublicClientOptions = {};
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const MARK = { 'x-public-client': true };
const STR = { type: 'string' };
const BOOL = { type: 'boolean' };

type Schema = Record<string, unknown>;
type Schemas = Record<string, Schema>;
type Hints = Record<string, OperationHint>;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g03-own-fields-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await parseSpec(file);
  } finally {
    warn.mockRestore();
  }
}

/**
 * The surface, with two checks that each case must pass: the run does not
 * change its input, and a second run over the result changes nothing.
 */
function narrow(input: ApiSpec, hints?: Hints, options: PublicClientOptions = NONE): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  const twice = toPublicClientSurface(once.spec, once.operationHints, options);
  expect(twice).toEqual(once);
  return once;
}

const schemaRef = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const object = (properties: Schema, extra: Schema = {}): Schema => ({ type: 'object', properties, ...extra });
const oneOf = (...variants: (string | Schema)[]): Schema => ({
  oneOf: variants.map((v) => (typeof v === 'string' ? schemaRef(v) : v)),
});
/** A property that has one value, as each version writes it. */
const pin = (openapi: string, value: string): Schema =>
  openapi === '3.0.3' ? { type: 'string', enum: [value] } : { type: 'string', const: value };
/** A response of an operation that returns the component `name`. */
const returns = (name: string): Schema => ({
  responses: { 200: { description: 'Done', content: { [JSON_TYPE]: { schema: schemaRef(name) } } } },
});

interface PetsDoc {
  openapi: string;
  schemas: Schemas;
  /** The schema of each media type of the body of `POST /pets`, in document order. */
  content: Record<string, Schema>;
  /** More keys of the Operation Object of `POST /pets`, and more paths. */
  operation?: Schema;
  paths?: Schema;
}

/** A document with one operation, `POST /pets` (`createPet`), that carries no mark. */
function petsDoc({ openapi, schemas, content, operation, paths }: PetsDoc) {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: {
            content: Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }])),
          },
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
      },
      ...paths,
    },
    components: { schemas },
  };
}

/** One more operation, with a JSON body. */
const sender = (route: string, operationId: string, schema: Schema, more: Schema = {}): Schema => ({
  [route]: {
    post: {
      operationId,
      tags: ['Pets'],
      requestBody: { content: { [JSON_TYPE]: { schema } } },
      responses: { 204: { description: 'Done' } },
      ...more,
    },
  },
});

/**
 * The document by hand: `schemas` with the unmarked variants deleted from
 * the `oneOf` or the `anyOf` of each component of `names`. A `null` variant
 * needs no mark.
 */
function byHand(schemas: Schemas, ...names: string[]): Schemas {
  const next = { ...schemas };
  for (const name of names) next[name] = unionByHand(schemas[name], schemas);
  return next;
}

/** `schema` with the unmarked variants deleted from its `oneOf` or its `anyOf`. */
function unionByHand(schema: Schema, schemas: Schemas): Schema {
  const marked = (variant: Schema): boolean => {
    if (variant.type === 'null') return true;
    const target = typeof variant.$ref === 'string' ? schemas[variant.$ref.split('/').pop()!] : variant;
    return target?.['x-public-client'] === true;
  };
  const next = { ...schema };
  for (const keyword of ['oneOf', 'anyOf']) {
    if (Array.isArray(schema[keyword])) next[keyword] = (schema[keyword] as Schema[]).filter(marked);
  }
  return next;
}

// ---------------------------------------------------------------------------
// Helpers: the IR
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const STRING: TypeRef = { kind: 'primitive', type: 'string' };

function op(httpMethod: HttpMethod, p: string, extra: Partial<Operation> = {}): Operation {
  return {
    name: '',
    httpMethod,
    path: p,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
    ...extra,
  };
}

function field(name: string, type: TypeRef = STRING, extra: Partial<Field> = {}): Field {
  return { name, type, required: false, ...extra };
}

function model(name: string, fields: (string | Field)[], extra: Partial<Model> = {}): Model {
  return { name, fields: fields.map((f) => (typeof f === 'string' ? field(f) : f)), ...extra } as Model;
}

const ref = (name: string): TypeRef => ({ kind: 'model', name });
const array = (items: TypeRef): TypeRef => ({ kind: 'array', items });
const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });
const mapOf = (valueType: TypeRef): TypeRef => ({ kind: 'map', valueType });
/** A union that a body or a field writes inline, with a discriminator when `mapping` is there. */
const inline = (variants: TypeRef[], mapping?: Record<string, string>, property = 'kind'): UnionType => ({
  kind: 'union',
  variants,
  compositionKind: 'oneOf',
  ...(mapping ? { discriminator: { property, mapping } } : {}),
});

function svc(name: string, ops: Operation[]): Service {
  return { name, operations: ops };
}

function api(services: Service[], models: Model[]): ApiSpec {
  return {
    name: 'Pets',
    version: '1.0.0',
    baseUrl: 'https://api.test.com',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner)} | null`;
  if (type.kind === 'array') return `${show(type.items)}[]`;
  if (type.kind === 'map') return `map of ${show(type.valueType)}`;
  if (type.kind === 'union') {
    const mapping = type.discriminator
      ? ` by ${type.discriminator.property} [${Object.entries(type.discriminator.mapping)
          .map(([value, name]) => `${value}: ${name}`)
          .join(', ')}]`
      : '';
    return `(${type.variants.map(show).join(' | ')})${mapping}`;
  }
  if (type.kind === 'model') return type.name;
  if (type.kind === 'enum') return `enum ${type.name}`;
  if (type.kind === 'literal') return JSON.stringify(type.value);
  return type.type;
}

const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opAt = (spec: ApiSpec, key = 'POST /pets'): Operation => {
  const found = allOps(spec).find((o) => keyOf(o) === key);
  if (!found) throw new Error(`no operation ${key}`);
  return found;
};

/** One line per kept operation: each body entry. */
function bodies(spec: ApiSpec): string[] {
  return allOps(spec).map((o) => {
    const entries = o.requestBodyContents
      ? o.requestBodyContents.map((c) => `${c.contentType}: ${show(c.type)}`).join('; ')
      : show(o.requestBody);
    return `${keyOf(o)}: ${entries}`;
  });
}

/** One line for a model: its fields with their types, its variants and its discriminator. */
function line(m: Model): string {
  const fields = ` { ${m.fields.map((f) => (f.type.kind === 'primitive' ? f.name : `${f.name}: ${show(f.type)}`)).join(', ')} }`;
  const variants = m.variants ? ` = ${m.variants.map(show).join(' | ') || '(no variant)'}` : '';
  const mapping = m.discriminator
    ? ` by ${m.discriminator.property} [${Object.entries(m.discriminator.mapping)
        .map(([value, name]) => `${value}: ${name}`)
        .join(', ')}]`
    : '';
  return `${m.name}${m.fields.length > 0 ? fields : ''}${variants}${mapping}`;
}

function find(spec: ApiSpec, name: string): Model {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
}

const lines = (spec: ApiSpec, ...names: string[]): string[] => names.map((name) => line(find(spec, name)));
const fieldNames = (m: Model): string[] => m.fields.map((f) => f.name);
const modelNames = (spec: ApiSpec): string[] => spec.models.map((m) => m.name);

// The oracle. Each function is written apart from the code under test.

/** Each model name in a type, at each depth of a wrapper, with the targets of each mapping. */
function namesIn(type: TypeRef | undefined, out: string[] = []): string[] {
  if (!type) return out;
  if (type.kind === 'model') out.push(type.name);
  else if (type.kind === 'nullable') namesIn(type.inner, out);
  else if (type.kind === 'array') namesIn(type.items, out);
  else if (type.kind === 'map') namesIn(type.valueType, out);
  else if (type.kind === 'union') {
    for (const v of type.variants) namesIn(v, out);
    out.push(...Object.values(type.discriminator?.mapping ?? {}));
  }
  return out;
}

function bodyRefs(o: Operation): TypeRef[] {
  return [...(o.requestBody ? [o.requestBody] : []), ...(o.requestBodyContents ?? []).map((c) => c.type)];
}

/** The models that the request bodies of `o` reach, through each reference. */
function bodyReach(spec: ApiSpec, o: Operation): Model[] {
  const byName = new Map(spec.models.map((m) => [m.name, m]));
  const seen = new Set<string>();
  const queue = bodyRefs(o).flatMap((type) => namesIn(type));
  while (queue.length > 0) {
    const name = queue.pop()!;
    const m = byName.get(name);
    if (seen.has(name) || !m) continue;
    seen.add(name);
    for (const f of m.fields) namesIn(f.type, queue);
    for (const v of [...(m.variants ?? []), ...(m.bases ?? [])]) namesIn(v, queue);
    queue.push(...Object.values(m.discriminator?.mapping ?? {}));
  }
  return spec.models.filter((m) => seen.has(m.name));
}

/** Each union that `type` writes inline, at each depth of a wrapper and of a variant. */
function unionsIn(type: TypeRef | undefined, out: UnionType[] = []): UnionType[] {
  if (!type) return out;
  if (type.kind === 'nullable') unionsIn(type.inner, out);
  else if (type.kind === 'array') unionsIn(type.items, out);
  else if (type.kind === 'map') unionsIn(type.valueType, out);
  else if (type.kind === 'union') {
    out.push(type);
    for (const v of type.variants) unionsIn(v, out);
  }
  return out;
}

/**
 * The discriminator property of each union that a request body of `o`
 * reaches: a union that a body entry writes inline, a union that a field or
 * a variant of a reached model writes inline, and a reached union component.
 */
function bodyDiscriminators(spec: ApiSpec, o: Operation): string[] {
  const reached = bodyReach(spec, o);
  const types = [...bodyRefs(o), ...reached.flatMap((m) => [...m.fields.map((f) => f.type), ...(m.variants ?? [])])];
  return [
    ...types.flatMap((type) => unionsIn(type)).flatMap((u) => (u.discriminator ? [u.discriminator.property] : [])),
    ...reached.flatMap((m) => (m.variants && m.discriminator ? [m.discriminator.property] : [])),
  ];
}

/**
 * The names of the fields that a value of `type` can have: the fields of a
 * model, and for a union the fields of each of its variants. A union
 * component is read by its variants.
 */
function sendable(spec: ApiSpec, type: TypeRef | undefined, seen = new Set<string>()): Set<string> {
  const out = new Set<string>();
  if (!type) return out;
  if (type.kind === 'nullable') return sendable(spec, type.inner, seen);
  if (type.kind === 'union') {
    for (const v of type.variants) for (const name of sendable(spec, v, seen)) out.add(name);
    return out;
  }
  if (type.kind !== 'model' || seen.has(type.name)) return out;
  const m = spec.models.find((x) => x.name === type.name);
  if (!m) return out;
  if (!m.variants) return new Set(fieldNames(m));
  const next = new Set([...seen, m.name]);
  for (const v of m.variants) for (const name of sendable(spec, v, next)) out.add(name);
  return out;
}

/** The names of the fields that the variants that are object models declare. */
function declaredByVariants(spec: ApiSpec, variants: TypeRef[]): Set<string> {
  const names = new Set<string>();
  for (const v of variants) {
    const inner = v.kind === 'nullable' ? v.inner : v;
    const m = inner.kind === 'model' ? spec.models.find((x) => x.name === inner.name) : undefined;
    if (m && !m.variants) for (const f of m.fields) names.add(f.name);
  }
  return names;
}

/** Each name that a hint has, in its six lists. */
function hintNames(hint: OperationHint | undefined): string[] {
  if (!hint) return [];
  return [hint, ...(hint.split ?? [])].flatMap((lists) => [
    ...Object.keys(lists.defaults ?? {}),
    ...(lists.inferFromClient ?? []),
    ...('exposedParams' in lists ? (lists.exposedParams ?? []) : []),
    ...('optionalParams' in lists ? (lists.optionalParams ?? []) : []),
  ]);
}

/**
 * Each place of the surface that keeps a part of a variant that left.
 * `input` is the IR of the document, and `surface` is its surface.
 *
 * - A union component that a request body reaches has an own field that
 *   none of its variants declares, and that a variant of the same component
 *   of the document declares. Only a variant that is an object model gives
 *   a union component a field.
 * - The hint of an operation kept through its variants has a name that a
 *   request body of the document has a field for, and that the operation of
 *   the surface has no place for.
 */
function leftovers(input: ApiSpec, surface: PublicClientSurface): string[] {
  const out: string[] = [];
  for (const o of allOps(surface.spec)) {
    const written = opAt(input, keyOf(o));
    if (written.extensions?.['x-public-client'] === true) continue;
    for (const m of bodyReach(surface.spec, o)) {
      if (!m.variants) continue;
      const now = declaredByVariants(surface.spec, m.variants);
      const full = input.models.find((x) => x.name === m.name || `${x.name}PublicClient` === m.name);
      const was = declaredByVariants(input, full?.variants ?? []);
      for (const f of m.fields) {
        if (!now.has(f.name) && was.has(f.name))
          out.push(`${keyOf(o)}: ${m.name} has the field ${f.name} of a variant that left`);
      }
    }
    const was = new Set(bodyRefs(written).flatMap((type) => [...sendable(input, type)]));
    const now = new Set(bodyRefs(o).flatMap((type) => [...sendable(surface.spec, type)]));
    const parameters = new Set(
      [
        ...o.pathParams,
        ...o.queryParams,
        ...(o.bodyOwnedQueryParams ?? []),
        ...o.headerParams,
        ...(o.cookieParams ?? []),
      ].map((p) => p.name),
    );
    for (const name of hintNames(surface.operationHints?.[keyOf(o)])) {
      if (was.has(name) && !now.has(name) && !parameters.has(name)) out.push(`${keyOf(o)}: the hint names ${name}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. The own fields of a narrowed union component
// ---------------------------------------------------------------------------

/** `NewPet`: two inline variants. The first one carries the mark and declares `breed`. */
const newPet = (keyword: 'oneOf' | 'anyOf' = 'oneOf'): Schemas => ({
  NewPet: { [keyword]: [object({ breed: STR }, MARK), object({ indoor: BOOL })] },
});

interface FieldsRow {
  name: string;
  schemas: (openapi: string) => Schemas;
  /** The own fields of `NewPet` on the surface. */
  fields: string[];
}

const FIELDS_ROWS: FieldsRow[] = [
  { name: 'two inline variants, and the first one carries the mark', schemas: () => newPet(), fields: ['breed'] },
  {
    name: 'the unmarked variant is the first one',
    schemas: () => ({ NewPet: oneOf(object({ indoor: BOOL }), object({ breed: STR }, MARK)) }),
    fields: ['breed'],
  },
  {
    name: 'two of three inline variants carry the mark',
    schemas: () => ({
      NewPet: oneOf(object({ breed: STR }, MARK), object({ indoor: BOOL }), object({ wings: STR }, MARK)),
    }),
    fields: ['breed', 'wings'],
  },
  { name: 'the keyword is anyOf', schemas: () => newPet('anyOf'), fields: ['breed'] },
  {
    name: 'each variant is a $ref: the component has no field',
    schemas: () => ({ NewPet: oneOf('Dog', 'Cat'), Dog: object({ breed: STR }, MARK), Cat: object({ indoor: BOOL }) }),
    fields: [],
  },
  {
    name: 'a $ref variant with the mark, and an inline variant',
    schemas: () => ({ NewPet: oneOf('Dog', object({ indoor: BOOL })), Dog: object({ breed: STR }, MARK) }),
    fields: [],
  },
  {
    name: 'an inline variant with the mark, and a $ref variant',
    schemas: () => ({ NewPet: oneOf(object({ breed: STR }, MARK), 'Cat'), Cat: object({ indoor: BOOL }) }),
    fields: ['breed'],
  },
  {
    name: 'each variant requires its property',
    schemas: () => ({
      NewPet: oneOf(
        object({ breed: STR }, { ...MARK, required: ['breed'] }),
        object({ indoor: BOOL }, { required: ['indoor'] }),
      ),
    }),
    fields: ['breed'],
  },
  {
    name: 'the two variants declare one property in the same way',
    schemas: () => ({
      NewPet: oneOf(object({ name: STR, breed: STR }, MARK), object({ name: STR, indoor: BOOL })),
    }),
    fields: ['name', 'breed'],
  },
  {
    name: 'each variant has a title',
    schemas: () => ({
      NewPet: oneOf(object({ breed: STR }, { ...MARK, title: 'Dog' }), object({ indoor: BOOL }, { title: 'Cat' })),
    }),
    fields: ['breed'],
  },
  {
    name: 'the unmarked variant is a string',
    schemas: () => ({ NewPet: oneOf(object({ breed: STR }, MARK), STR) }),
    fields: ['breed'],
  },
  {
    name: 'the unmarked variant is a oneOf of two inline objects',
    schemas: () => ({
      NewPet: oneOf(object({ breed: STR }, MARK), oneOf(object({ indoor: BOOL }), object({ lives: STR }))),
    }),
    fields: ['breed'],
  },
  {
    name: 'the unmarked variant is an allOf with a base',
    schemas: () => ({
      NewPet: oneOf(object({ breed: STR }, MARK), { allOf: [schemaRef('Base'), object({ indoor: BOOL })] }),
      Base: object({ id: STR }),
    }),
    fields: ['breed'],
  },
  {
    name: 'the union permits null',
    schemas: (openapi) => ({
      NewPet:
        openapi === '3.0.3'
          ? { nullable: true, ...newPet().NewPet }
          : oneOf(object({ breed: STR }, MARK), object({ indoor: BOOL }), { type: 'null' }),
    }),
    fields: ['breed'],
  },
  {
    name: 'each variant has a property that is an inline object',
    schemas: () => ({
      NewPet: oneOf(object({ owner: object({ name: STR }) }, MARK), object({ home: object({ city: STR }) })),
    }),
    fields: ['owner'],
  },
];

describe.each(VERSIONS)('#g03: the own fields of a narrowed union component, OpenAPI %s', (openapi) => {
  const content = { [JSON_TYPE]: schemaRef('NewPet') };

  it('keeps the fields of the variants that stay only (#820, #822, #824)', async () => {
    const input = await parse(petsDoc({ openapi, schemas: newPet(), content }));
    // The parser gives the component the properties of each inline variant.
    expect(lines(input, 'NewPet')).toEqual(['NewPet { breed, indoor } = NewPetWithBreed | NewPetWithIndoor']);
    const { spec } = narrow(input);
    // Before the fix: `NewPet { breed, indoor } = NewPetWithBreed`.
    expect(lines(spec, 'NewPet')).toEqual(['NewPet { breed } = NewPetWithBreed']);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPet`]);
  });

  it.each(FIELDS_ROWS)('has the fields of the document by hand: $name', async (row) => {
    const schemas = row.schemas(openapi);
    const input = await parse(petsDoc({ openapi, schemas, content }));
    const surface = narrow(input);
    const narrowed = find(surface.spec, 'NewPet');
    expect(fieldNames(narrowed)).toEqual(row.fields);
    // The oracle: the fields that the parser gives for the document by hand.
    const hand = await parse(petsDoc({ openapi, schemas: byHand(schemas, 'NewPet'), content }));
    expect(narrowed.fields).toEqual(find(hand, 'NewPet').fields);
    // A field that stays is the object of the document.
    for (const f of narrowed.fields) expect(find(input, 'NewPet').fields).toContain(f);
    expect(leftovers(input, surface)).toEqual([]);
  });

  it('gives the copy the fields of the public variants, and keeps each field for a reader as written', async () => {
    const schemas = newPet();
    // 1. A response reads the component.
    const returned = await parse(petsDoc({ openapi, schemas, content, operation: returns('NewPet') }));
    const forResponse = narrow(returned).spec;
    expect(lines(forResponse, 'NewPet', 'NewPetPublicClient')).toEqual([
      'NewPet { breed, indoor } = NewPetWithBreed | NewPetWithIndoor',
      'NewPetPublicClient { breed } = NewPetWithBreed',
    ]);
    expect(find(forResponse, 'NewPet')).toBe(find(returned, 'NewPet'));
    expect(bodies(forResponse)).toEqual([`POST /pets: ${JSON_TYPE}: NewPetPublicClient`]);
    // 2. An operation that carries the mark sends the component with every variant.
    const marked = sender('/pets/import', 'importPet', schemaRef('NewPet'), MARK);
    const beside = await parse(petsDoc({ openapi, schemas, content, paths: marked }));
    const forMarked = narrow(beside).spec;
    expect(lines(forMarked, 'NewPet', 'NewPetPublicClient')).toEqual([
      'NewPet { breed, indoor } = NewPetWithBreed | NewPetWithIndoor',
      'NewPetPublicClient { breed } = NewPetWithBreed',
    ]);
    expect(bodies(forMarked)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient`,
      `POST /pets/import: ${JSON_TYPE}: NewPet`,
    ]);
  });

  it('keeps the component as written for an operation that carries the mark', async () => {
    const input = await parse(petsDoc({ openapi, schemas: newPet(), content, operation: MARK }));
    const { spec } = narrow(input);
    expect(find(spec, 'NewPet')).toBe(find(input, 'NewPet'));
    expect(narrow(input, undefined, OMIT).spec.models).toEqual(input.models);
  });

  it('has one narrowed form at each reference that the body reaches', async () => {
    // The form body is an array of the component, and a field of the kept variant names it too.
    const schemas = {
      NewPet: oneOf(object({ breed: STR, friend: schemaRef('NewPet') }, MARK), object({ indoor: BOOL })),
    };
    const both = { [JSON_TYPE]: schemaRef('NewPet'), [FORM_TYPE]: { type: 'array', items: schemaRef('NewPet') } };
    const input = await parse(petsDoc({ openapi, schemas, content: both }));
    const surface = narrow(input);
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPet; ${FORM_TYPE}: NewPet[]`]);
    expect(fieldNames(find(surface.spec, 'NewPet'))).toEqual(['breed', 'friend']);
    expect(leftovers(input, surface)).toEqual([]);
    // With a response that reads the component, each reference of the body names the copy.
    const returned = await parse(petsDoc({ openapi, schemas, content: both, operation: returns('NewPet') }));
    const copied = narrow(returned);
    expect(bodies(copied.spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient; ${FORM_TYPE}: NewPetPublicClient[]`,
    ]);
    expect(fieldNames(find(copied.spec, 'NewPet'))).toEqual(['breed', 'friend', 'indoor']);
    expect(fieldNames(find(copied.spec, 'NewPetPublicClient'))).toEqual(['breed', 'friend']);
    expect(leftovers(returned, copied)).toEqual([]);
  });

  it('does not reach a model that only a field of a variant that left names', async () => {
    // The parser gives the component a model of its own for the inline object of each property:
    // `NewPetOwner` and `NewPetHome`. Before the fix the narrowed body reached `NewPetHome` through
    // the field `home`, and the engine wrote it into the public-client SDK.
    const schemas = {
      NewPet: oneOf(
        object({ owner: object({ name: STR, [SECRET]: STR }) }, MARK),
        object({ home: object({ city: STR, [SECRET]: STR }) }),
      ),
    };
    const input = await parse(petsDoc({ openapi, schemas, content }));
    expect(lines(input, 'NewPet')).toEqual([
      'NewPet { owner: NewPetOwner, home: NewPetHome } = NewPetWithOwner | NewPetWithHome',
    ]);
    const { spec } = narrow(input);
    expect(lines(spec, 'NewPet')).toEqual(['NewPet { owner: NewPetOwner } = NewPetWithOwner']);
    expect(bodyReach(spec, opAt(spec)).map((m) => m.name)).toEqual([
      'NewPet',
      'NewPetWithOwner',
      'NewPetWithOwnerOwner',
      'NewPetOwner',
    ]);
    // Decision 4: `omitFields` removes a name from the own fields of the component, and from each
    // model that the body reaches. The body does not reach `NewPetHome`, so that model does not change.
    const omitted = narrow(input, undefined, OMIT).spec;
    expect(lines(omitted, 'NewPetOwner', 'NewPetWithOwnerOwner', 'NewPetHome', 'NewPetWithHomeHome')).toEqual([
      'NewPetOwner { name }',
      'NewPetWithOwnerOwner { name }',
      'NewPetHome { city, secret }',
      'NewPetWithHomeHome { city, secret }',
    ]);
    expect(find(omitted, 'NewPetHome')).toBe(find(input, 'NewPetHome'));
    // What an emitter gets.
    const written: string[] = [];
    const emitter: Emitter = {
      language: 'test-lang',
      generateModels: (models) => {
        written.push(...models.map(line));
        return [];
      },
      generateEnums: () => [],
      generateResources: () => [],
      generateClient: () => [],
      generateErrors: () => [],
      generateTests: () => [],
      fileHeader: () => '# generated',
    };
    await generate(input, emitter, { namespace: 'Pets', outputDir: '/nonexistent', dryRun: true, publicClient: true });
    expect(written).toEqual([
      'NewPet { owner: NewPetOwner } = NewPetWithOwner',
      'NewPetWithOwner { owner: NewPetWithOwnerOwner }',
      'NewPetWithOwnerOwner { name, secret }',
      'NewPetOwner { name, secret }',
    ]);
  });

  it('removes an omitted name from the own fields too, in each form of the component (decision 4)', async () => {
    const schemas = {
      NewPet: oneOf(object({ breed: STR, [SECRET]: STR }, MARK), object({ indoor: BOOL, [SECRET]: STR })),
    };
    const marked = sender('/pets/import', 'importPet', schemaRef('NewPet'), MARK);
    const input = await parse(petsDoc({ openapi, schemas, content, operation: returns('NewPet'), paths: marked }));
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient`,
      `POST /pets/import: ${JSON_TYPE}: NewPetPublicClientAllVariants`,
    ]);
    // The response keeps each field. The marked body has the fields of each variant, and the narrowed
    // body has those of the public variant. No request body has `secret`.
    expect(lines(spec, 'NewPet', 'NewPetPublicClientAllVariants', 'NewPetPublicClient')).toEqual([
      'NewPet { breed, secret, indoor } = NewPetWithBreed | NewPetWithIndoor',
      'NewPetPublicClientAllVariants { breed, indoor } = NewPetWithBreedPublicClient | NewPetWithIndoorPublicClient',
      'NewPetPublicClient { breed } = NewPetWithBreedPublicClient',
    ]);
    // A run without the option and then a run with it give the result of one run.
    const first = narrow(input);
    expect(lines(first.spec, 'NewPet', 'NewPetPublicClient')).toEqual([
      'NewPet { breed, secret, indoor } = NewPetWithBreed | NewPetWithIndoor',
      'NewPetPublicClient { breed, secret } = NewPetWithBreed',
    ]);
    expect(narrow(first.spec, first.operationHints, OMIT)).toEqual(narrow(input, undefined, OMIT));
  });
});

describe.each(ONE_VERSION)('#g03: a body group of a narrowed union component, OpenAPI %s', (openapi) => {
  // A member of a body group has the type of the field that it names (#827). For a union component
  // with inline variants, that is the field of the component itself. So a member must have the type
  // of the field of the narrowed component, and a member of a field that left must leave.
  const schemas: Schemas = {
    NewPet: oneOf(object({ breed: STR, owner: object({ name: STR }) }, MARK), object({ indoor: BOOL })),
  };
  const groups = {
    'x-mutually-exclusive-body-groups': {
      pet: { optional: false, variants: { dog: ['breed', 'owner'], cat: ['indoor'] } },
    },
  };
  const members = (o: Operation): string[] =>
    (o.parameterGroups ?? []).flatMap((group) =>
      group.variants.map(
        (v) => `${group.name}.${v.name}(${v.parameters.map((p) => `${p.name}: ${show(p.type)}`).join(', ')})`,
      ),
    );

  it('gives a member the type of the field of the narrowed component, and removes a member of a field that left', async () => {
    const content = { [JSON_TYPE]: schemaRef('NewPet') };
    const input = await parse(petsDoc({ openapi, schemas, content, operation: groups }));
    expect(members(opAt(input))).toEqual(['pet.dog(breed: string, owner: NewPetOwner)', 'pet.cat(indoor: boolean)']);
    const { spec } = narrow(input);
    expect(lines(spec, 'NewPet')).toEqual(['NewPet { breed, owner: NewPetOwner } = NewPetWithBreed']);
    expect(members(opAt(spec))).toEqual(['pet.dog(breed: string, owner: NewPetOwner)']);
    // Each member has the type of the field of the component that the body sends.
    const sent = find(spec, 'NewPet');
    for (const member of opAt(spec).parameterGroups![0].variants[0].parameters) {
      expect(member.type).toEqual(sent.fields.find((f) => f.name === member.name)?.type);
    }
  });

  it('gives a member the type of the field of the copy, when a response reads the component', async () => {
    const content = { [JSON_TYPE]: schemaRef('NewPet') };
    const input = await parse(petsDoc({ openapi, schemas, content, operation: { ...groups, ...returns('NewPet') } }));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPetPublicClient`]);
    const sent = find(spec, 'NewPetPublicClient');
    expect(fieldNames(sent)).toEqual(['breed', 'owner']);
    expect(members(opAt(spec))).toHaveLength(1);
    for (const member of opAt(spec).parameterGroups![0].variants[0].parameters) {
      expect(member.type).toEqual(sent.fields.find((f) => f.name === member.name)?.type);
    }
  });
});

describe.each(ONE_VERSION)('#g03: an alias of a narrowed union component, OpenAPI %s', (openapi) => {
  // A component that is only a `$ref` to a union component is an alias of it (#837). The parser gives
  // the alias the properties of the variants too. The alias and the component lose the same fields,
  // and the fields that stay have the same order: the order of the variants that stay.
  it.each([
    ['two inline variants', [object({ breed: STR }, MARK), object({ indoor: BOOL })], ['breed']],
    [
      'the unmarked variant declares a shared property first',
      [object({ name: STR, indoor: BOOL }), object({ breed: STR, name: STR }, MARK)],
      ['breed', 'name'],
    ],
    [
      'two of three variants carry the mark',
      [object({ name: STR, indoor: BOOL }), object({ breed: STR, name: STR }, MARK), object({ wings: STR }, MARK)],
      ['breed', 'name', 'wings'],
    ],
  ] as const)('gives the alias the fields of the component: %s', async (_name, variants, fields) => {
    const schemas: Schemas = { NewPet: oneOf(...variants), Alias: schemaRef('NewPet') };
    const content = { [JSON_TYPE]: schemaRef('Alias') };
    const input = await parse(petsDoc({ openapi, schemas, content }));
    const { spec } = narrow(input);
    expect(fieldNames(find(spec, 'NewPet'))).toEqual(fields);
    expect(fieldNames(find(spec, 'Alias'))).toEqual(fields);
    // The oracle: the document by hand.
    const hand = await parse(petsDoc({ openapi, schemas: byHand(schemas, 'NewPet'), content }));
    expect(find(spec, 'NewPet').fields).toEqual(find(hand, 'NewPet').fields);
    expect(find(spec, 'Alias').fields).toEqual(find(hand, 'Alias').fields);
  });
});

describe('#g03: the own fields of a narrowed union component, in an IR', () => {
  const dog = (): Model => model('Dog', ['breed'], PUBLIC);
  const cat = (): Model => model('Cat', ['indoor']);
  const createPet = (extra: Partial<Operation> = {}): Operation =>
    op('post', '/pets', { requestBody: ref('NewPet'), ...extra });
  const component = (fields: string[], variants: TypeRef[], extra: Partial<Model> = {}): Model =>
    model('NewPet', fields, { variants, compositionKind: 'oneOf', ...extra });

  it('keeps a field that no variant of the component declares', () => {
    // The parser makes no such field. In an IR that was made by hand it is a property of the component.
    const input = api(
      [svc('Pets', [createPet()])],
      [component(['id', 'breed', 'indoor'], [ref('Dog'), ref('Cat')]), dog(), cat()],
    );
    expect(lines(narrow(input).spec, 'NewPet')).toEqual(['NewPet { id, breed } = Dog']);
  });

  it('keeps a field that a variant that stays declares too (decision 2)', () => {
    const models = [
      component(['name', 'indoor'], [ref('Dog'), ref('Cat')]),
      model('Dog', ['breed', 'name'], PUBLIC),
      model('Cat', ['indoor', 'name']),
    ];
    expect(lines(narrow(api([svc('Pets', [createPet()])], models)).spec, 'NewPet')).toEqual(['NewPet { name } = Dog']);
  });

  it('reads the variants that are object models only: a variant that is a union gives the component no field', () => {
    // The parser gives a component the properties of its inline object variants, and no property of
    // a variant that is a union. `Group` is such a variant: it carries the mark and stays. `indoor`
    // is a field of `Cat`, which leaves, so it leaves, also when a variant of `Group` declares it.
    // No object variant declares `breed` and `size`, so the two are fields of the component itself.
    const models = [
      component(['breed', 'size', 'indoor'], [nullable(ref('Group')), ref('Cat')]),
      model('Group', [], { variants: [ref('Dog'), ref('Puppy')], compositionKind: 'oneOf', ...PUBLIC }),
      dog(),
      model('Puppy', ['size', 'indoor']),
      cat(),
    ];
    const { spec } = narrow(api([svc('Pets', [createPet()])], models));
    expect(lines(spec, 'NewPet')).toEqual(['NewPet { breed, size } = Group | null']);
  });

  it('ends for a component that is its own variant, and for a variant that names no model', () => {
    const models = [
      component(['breed', 'indoor', 'ghost'], [ref('NewPet'), ref('Dog'), ref('Cat'), ref('Ghost')]),
      dog(),
      cat(),
    ];
    const { spec } = narrow(api([svc('Pets', [createPet()])], models));
    // No variant declares `ghost`: the document has no model `Ghost`. So the field stays.
    expect(lines(spec, 'NewPet')).toEqual(['NewPet { breed, ghost } = Dog']);
  });

  it('changes no field when each variant carries the mark', () => {
    const written = component(['breed', 'indoor'], [ref('Dog'), ref('Cat')]);
    const input = api([svc('Pets', [createPet()])], [written, dog(), model('Cat', ['indoor'], PUBLIC)]);
    const narrowed = find(narrow(input).spec, 'NewPet');
    expect(narrowed).toEqual(written);
  });

  it('does not narrow a component that the body does not send: a field of a variant reads it as written', () => {
    // `POST /pets` sends `NewPet`, and `Dog.toy` is `Toy`. No body sends `Toy`, so it keeps its
    // variants and its fields.
    const toy = model('Toy', ['size', 'squeak'], { variants: [ref('Ball'), ref('Bone')], compositionKind: 'oneOf' });
    const models = [
      component(['toy', 'indoor'], [ref('Dog'), ref('Cat')]),
      model('Dog', [field('toy', ref('Toy'))], PUBLIC),
      cat(),
      toy,
      model('Ball', ['size'], PUBLIC),
      model('Bone', ['squeak']),
    ];
    const { spec } = narrow(api([svc('Pets', [createPet()])], models));
    expect(lines(spec, 'NewPet', 'Dog')).toEqual(['NewPet { toy } = Dog', 'Dog { toy: Toy }']);
    expect(find(spec, 'Toy')).toBe(toy);
  });

  it('gives each of two narrowed components the fields of its own variants', () => {
    const models = [
      component(['breed', 'indoor'], [ref('Dog'), ref('Cat')]),
      model('Toy', ['size', 'squeak'], { variants: [ref('Ball'), ref('Bone')], compositionKind: 'oneOf' }),
      dog(),
      cat(),
      model('Ball', ['size'], PUBLIC),
      model('Bone', ['squeak']),
    ];
    const sendToy = op('post', '/toys', { requestBody: ref('Toy') });
    const { spec } = narrow(api([svc('Pets', [createPet(), sendToy])], models));
    expect(lines(spec, 'NewPet', 'Toy')).toEqual(['NewPet { breed } = Dog', 'Toy { size } = Ball']);
  });
});

// ---------------------------------------------------------------------------
// 2. The hint of an operation kept through its variants
// ---------------------------------------------------------------------------

/** `Dog` and `Puppy` carry the mark. `Cat` and `Bird` do not. */
const PETS: Schemas = {
  Dog: object({ breed: STR, name: STR, [SECRET]: STR }, MARK),
  Puppy: object({ breed: STR, age: { type: 'integer' }, [SECRET]: STR }, MARK),
  Cat: object({ indoor: BOOL, name: STR, lives: { type: 'integer' }, [SECRET]: STR }),
  Bird: object({ wings: STR, indoor: BOOL, [SECRET]: STR }),
};

describe.each(ONE_VERSION)('#g03: the hint of an operation kept through its variants, OpenAPI %s', (openapi) => {
  const KEY = 'POST /pets';
  const hintOf = (surface: PublicClientSurface, key = KEY): OperationHint | undefined => surface.operationHints?.[key];

  it('removes a field of a variant that left from defaults and inferFromClient (#822, #824)', async () => {
    const hints: Hints = { [KEY]: { defaults: { indoor: true, breed: 'x' }, inferFromClient: ['indoor', 'breed'] } };
    // The body is a `$ref` to a union component, and then a union that the media type writes.
    for (const schema of [schemaRef('NewPet'), oneOf('Dog', 'Cat')]) {
      const schemas = { ...PETS, NewPet: oneOf('Dog', 'Cat') };
      const input = await parse(petsDoc({ openapi, schemas, content: { [JSON_TYPE]: schema } }));
      const surface = narrow(input, hints);
      // Before the fix the hint stayed as written.
      expect(hintOf(surface)).toEqual({ defaults: { breed: 'x' }, inferFromClient: ['breed'] });
      expect(leftovers(input, surface)).toEqual([]);
    }
  });

  it('removes it from each list of a split wrapper too', async () => {
    const hints: Hints = {
      [KEY]: {
        split: [
          {
            name: 'create_dog',
            targetVariant: 'Dog',
            defaults: { indoor: true, breed: 'x' },
            inferFromClient: ['lives', 'name'],
            exposedParams: ['breed', 'indoor', 'wings'],
            optionalParams: ['indoor', 'breed'],
          },
          { name: 'create_cat', targetVariant: 'Cat', exposedParams: ['indoor'] },
        ],
      },
    };
    const input = await parse(
      petsDoc({ openapi, schemas: PETS, content: { [JSON_TYPE]: oneOf('Dog', 'Cat', 'Bird') } }),
    );
    const surface = narrow(input, hints);
    expect(hintOf(surface)).toEqual({
      split: [
        {
          name: 'create_dog',
          targetVariant: 'Dog',
          defaults: { breed: 'x' },
          inferFromClient: ['name'],
          exposedParams: ['breed'],
          optionalParams: ['breed'],
        },
      ],
    });
    expect(leftovers(input, surface)).toEqual([]);
  });

  it('keeps a name that a variant that stays declares too', async () => {
    // `Dog` and `Cat` declare `name`, and `Dog` and `Puppy` declare `breed`.
    const hints: Hints = { [KEY]: { defaults: { name: 'rex', breed: 'x', age: 1 }, inferFromClient: ['name', 'age'] } };
    const input = await parse(
      petsDoc({ openapi, schemas: PETS, content: { [JSON_TYPE]: oneOf('Dog', 'Cat', 'Puppy') } }),
    );
    expect(hintOf(narrow(input, hints))).toEqual(hints[KEY]);
  });

  it('keeps a name that no variant of the document declares', async () => {
    // The document does not say what `client_id` and `audience` are. They are not fields of a variant
    // that left, so the hint keeps them, as the hint of a full run does.
    const hints: Hints = {
      [KEY]: {
        defaults: { audience: 'api', indoor: true },
        inferFromClient: ['client_id', 'indoor'],
        split: [{ name: 'create_dog', targetVariant: 'Dog', inferFromClient: ['client_id', 'indoor'] }],
      },
    };
    const input = await parse(petsDoc({ openapi, schemas: PETS, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') } }));
    expect(hintOf(narrow(input, hints))).toEqual({
      defaults: { audience: 'api' },
      inferFromClient: ['client_id'],
      split: [{ name: 'create_dog', targetVariant: 'Dog', inferFromClient: ['client_id'] }],
    });
  });

  it.each(['query', 'header', 'cookie', 'path'] as const)(
    'keeps a name that a %s parameter of the operation has',
    async (location) => {
      const hints: Hints = { 'POST /pets/{id}': { defaults: { indoor: true, lives: 9 }, inferFromClient: ['indoor'] } };
      const parameter = {
        name: location === 'path' ? 'id' : 'indoor',
        in: location,
        required: location === 'path',
        schema: BOOL,
      };
      const doc = (parameters: Schema[]) => ({
        openapi,
        info: { title: 'Pets', version: '1.0.0' },
        paths: {
          [location === 'path' ? '/pets/{indoor}' : '/pets/{id}']: {
            post: {
              operationId: 'createPet',
              tags: ['Pets'],
              parameters,
              requestBody: { content: { [JSON_TYPE]: { schema: oneOf('Dog', 'Cat') } } },
              responses: { 204: { description: 'Done' } },
            },
          },
        },
        components: { schemas: PETS },
      });
      const id = { name: 'id', in: 'path', required: true, schema: STR };
      const parameters = location === 'path' ? [{ ...parameter, name: 'indoor' }] : [id, parameter];
      const key = location === 'path' ? 'POST /pets/{indoor}' : 'POST /pets/{id}';
      const input = await parse(doc(parameters));
      const surface = narrow(input, { [key]: hints['POST /pets/{id}'] });
      // The operation has a place for `indoor`, and no place for `lives`.
      expect(hintOf(surface, key)).toEqual({ defaults: { indoor: true }, inferFromClient: ['indoor'] });
      expect(leftovers(input, surface)).toEqual([]);
    },
  );

  it('reads each media type that stays, and no media type that the run drops', async () => {
    const hints: Hints = {
      [KEY]: { defaults: { indoor: true, lives: 9, wings: 'w', breed: 'x' }, inferFromClient: ['indoor', 'wings'] },
    };
    // 1. The form body `Bird` is not a union, so it stays, and it declares `indoor` and `wings`.
    const stays = { [JSON_TYPE]: oneOf('Dog', 'Cat'), [FORM_TYPE]: schemaRef('Bird') };
    const first = await parse(petsDoc({ openapi, schemas: PETS, content: stays }));
    expect(bodies(narrow(first).spec)).toEqual([`POST /pets: ${JSON_TYPE}: (Dog); ${FORM_TYPE}: Bird`]);
    expect(hintOf(narrow(first, hints))).toEqual({
      defaults: { indoor: true, wings: 'w', breed: 'x' },
      inferFromClient: ['indoor', 'wings'],
    });
    // 2. The run drops the JSON body, which has no public variant. The form body keeps `Dog` only.
    const dropped = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') };
    const second = await parse(petsDoc({ openapi, schemas: PETS, content: dropped }));
    const surface = narrow(second, hints);
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${FORM_TYPE}: (Dog)`]);
    expect(hintOf(surface)).toEqual({ defaults: { breed: 'x' }, inferFromClient: [] });
    expect(leftovers(second, surface)).toEqual([]);
  });

  it('keeps the hint of an operation that carries the mark as written', async () => {
    const hints: Hints = {
      [KEY]: { defaults: { indoor: true, breed: 'x' }, inferFromClient: ['indoor'] },
      'POST /pets/import': { defaults: { indoor: true, breed: 'x' }, inferFromClient: ['indoor'] },
    };
    const marked = sender('/pets/import', 'importPet', oneOf('Dog', 'Cat'), MARK);
    const input = await parse(
      petsDoc({ openapi, schemas: PETS, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') }, paths: marked }),
    );
    expect(narrow(input, hints).operationHints).toEqual({
      [KEY]: { defaults: { breed: 'x' }, inferFromClient: [] },
      'POST /pets/import': hints['POST /pets/import'],
    });
  });

  it('removes the names of omitFields and the fields of a variant that left, and gives two runs the hint of one run', async () => {
    const hints: Hints = {
      [KEY]: {
        defaults: { indoor: true, breed: 'x', [SECRET]: 's' },
        inferFromClient: [SECRET, 'indoor', 'client_id'],
        split: [
          { name: 'create_dog', targetVariant: 'Dog', exposedParams: ['breed', SECRET, 'lives'] },
          { name: 'create_cat', targetVariant: 'Cat', exposedParams: ['indoor'] },
        ],
      },
    };
    const schemas = { ...PETS, NewPet: oneOf('Dog', 'Cat') };
    const input = await parse(
      petsDoc({ openapi, schemas, content: { [JSON_TYPE]: schemaRef('NewPet') }, operation: returns('Dog') }),
    );
    const surface = narrow(input, hints, OMIT);
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPet`]);
    expect(hintOf(surface)).toEqual({
      defaults: { breed: 'x' },
      inferFromClient: ['client_id'],
      split: [{ name: 'create_dog', targetVariant: 'DogPublicClient', exposedParams: ['breed'] }],
    });
    const first = narrow(input, hints);
    expect(hintOf(first)).toEqual({
      defaults: { breed: 'x', [SECRET]: 's' },
      inferFromClient: [SECRET, 'client_id'],
      split: [{ name: 'create_dog', targetVariant: 'Dog', exposedParams: ['breed', SECRET] }],
    });
    expect(narrow(first.spec, first.operationHints, OMIT)).toEqual(surface);
  });

  it('gives an emitter no default and no inferred field of a variant that left', async () => {
    const hints: Hints = { [KEY]: { defaults: { indoor: true, breed: 'x' }, inferFromClient: ['indoor', 'name'] } };
    const input = await parse(petsDoc({ openapi, schemas: PETS, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') } }));
    const run = async (publicClient: boolean) => {
      const got: string[] = [];
      const emitter: Emitter = {
        language: 'test-lang',
        generateModels: () => [],
        generateEnums: () => [],
        generateResources: (_services, ctx) => {
          for (const r of ctx.resolvedOperations ?? []) {
            got.push(
              `${keyOf(r.operation)}: defaults ${JSON.stringify(r.defaults)} inferFromClient ${JSON.stringify(r.inferFromClient)}`,
            );
          }
          return [];
        },
        generateClient: () => [],
        generateErrors: () => [],
        generateTests: () => [],
        fileHeader: () => '# generated',
      };
      await generate(input, emitter, {
        namespace: 'Pets',
        outputDir: '/nonexistent',
        dryRun: true,
        operationHints: hints,
        publicClient,
      });
      return got;
    };
    expect(await run(false)).toEqual([
      'POST /pets: defaults {"indoor":true,"breed":"x"} inferFromClient ["indoor","name"]',
    ]);
    // Before the fix a public-client run gave the same line.
    expect(await run(true)).toEqual(['POST /pets: defaults {"breed":"x"} inferFromClient ["name"]']);
  });
});

// ---------------------------------------------------------------------------
// 3. The mapping of an inline union is a reference (decision 5)
// ---------------------------------------------------------------------------

describe('#g03: the mapping of a union that a field or a body writes inline is a reference', () => {
  const KIND = ['kind', SECRET];
  /** `Holder.either` is a union with the one variant `Dog`, and its mapping names `Cat` too. */
  const holder = (type: TypeRef = inline([ref('Dog')], { dog: 'Dog', cat: 'Cat' })): Model =>
    model('Holder', [field('either', type)]);
  const pets = (): Model[] => [model('Dog', KIND), model('Cat', KIND)];
  const importPet = (extra: Partial<Operation> = {}): Operation =>
    op('post', '/pets/import', { requestBody: ref('Holder'), ...PUBLIC, ...extra });

  it('strips a model that only such a mapping names, and copies it when a response reads it (G01)', () => {
    // The document of the candidate: `importPet` carries the mark, sends `Holder` and returns `Cat`.
    const returned = api([svc('Pets', [importPet({ response: ref('Cat') })])], [holder(), ...pets()]);
    const { spec } = narrow(returned, undefined, OMIT);
    // Before the fix: `either: (Dog) by kind [dog: Dog, cat: Cat]`, and `Cat` keeps `secret`.
    expect(spec.models.map(line)).toEqual([
      'Holder { either: (Dog) by kind [dog: Dog, cat: CatPublicClient] }',
      'Dog { kind }',
      'Cat { kind, secret }',
      'CatPublicClient { kind }',
    ]);
    // Without the response, `Cat` changes in place.
    const alone = api([svc('Pets', [importPet()])], [holder(), ...pets()]);
    expect(narrow(alone, undefined, OMIT).spec.models.map(line)).toEqual([
      'Holder { either: (Dog) by kind [dog: Dog, cat: Cat] }',
      'Dog { kind }',
      'Cat { kind }',
    ]);
    // No model that the body reaches has the field.
    for (const input of [returned, alone]) {
      const surface = narrow(input, undefined, OMIT).spec;
      const reached = bodyReach(surface, opAt(surface, 'POST /pets/import'));
      expect(reached.filter((m) => fieldNames(m).includes(SECRET))).toEqual([]);
    }
  });

  it('changes nothing without omitFields', () => {
    const input = api([svc('Pets', [importPet({ response: ref('Cat') })])], [holder(), ...pets()]);
    expect(narrow(input).spec.models).toEqual(input.models);
  });

  it.each([
    ['a nullable union', (u: UnionType): TypeRef => nullable(u)],
    ['the items of an array', (u: UnionType): TypeRef => array(u)],
    ['the values of a map', (u: UnionType): TypeRef => mapOf(u)],
    ['a variant of a union', (u: UnionType): TypeRef => inline([u, STRING])],
  ])('follows the mapping at each depth of a type: %s', (_name, wrap) => {
    const type = wrap(inline([ref('Dog')], { dog: 'Dog', cat: 'Cat' }));
    const input = api([svc('Pets', [importPet({ response: ref('Cat') })])], [holder(type), ...pets()]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(modelNames(spec)).toEqual(['Holder', 'Dog', 'Cat', 'CatPublicClient']);
    expect(JSON.stringify(find(spec, 'Holder'))).toContain('"cat":"CatPublicClient"');
  });

  it('follows the mapping of a union that a body entry writes inline', () => {
    const body = inline([ref('Dog')], { dog: 'Dog', cat: 'Cat' });
    const input = api([svc('Pets', [importPet({ requestBody: body, response: ref('Cat') })])], pets());
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(['POST /pets/import: (Dog) by kind [dog: Dog, cat: CatPublicClient]']);
    expect(lines(spec, 'Cat', 'CatPublicClient')).toEqual(['Cat { kind, secret }', 'CatPublicClient { kind }']);
  });

  it('reads the mapping for a reader as written: a narrowed body gets a copy of a component that the mapping names', () => {
    // `POST /pets` is kept through `Dog` and sends `NewPet`. A reader as written names `NewPet` only in
    // the mapping of a union that it writes inline: the body of an operation that carries the mark, a
    // response, and a field of a model that a response reads.
    const models = (): Model[] => [
      model('NewPet', [], { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' }),
      model('Dog', ['breed'], PUBLIC),
      model('Cat', ['indoor']),
      model('Pet', ['id']),
      model('Page', [field('item', inline([ref('Pet')], { pet: 'Pet', other: 'NewPet' }))]),
    ];
    const createPet = (extra: Partial<Operation> = {}): Operation =>
      op('post', '/pets', { requestBody: ref('NewPet'), ...extra });
    const union = inline([ref('Pet')], { pet: 'Pet', other: 'NewPet' });
    const readers: Operation[][] = [
      [createPet(), importPet({ requestBody: union })],
      [createPet({ response: union })],
      [createPet({ response: ref('Page') })],
    ];
    for (const operations of readers) {
      const { spec } = narrow(api([svc('Pets', operations)], models()));
      expect(bodies(spec)[0]).toBe('POST /pets: NewPetPublicClient');
      expect(lines(spec, 'NewPet', 'NewPetPublicClient')).toEqual(['NewPet = Dog | Cat', 'NewPetPublicClient = Dog']);
    }
    // No such reader: the component changes in place.
    const alone = narrow(api([svc('Pets', [createPet()])], models())).spec;
    expect(lines(alone, 'NewPet')).toEqual(['NewPet = Dog']);
  });

  it('reads the mapping from a narrowed body: a kept variant reaches the component that the body sends', () => {
    // `Dog.either` names `NewPet` in its mapping only. The narrowed body reaches `NewPet` there, so
    // that reference reads the public variants too, and it follows the copy.
    const models = [
      model('NewPet', [], { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' }),
      model('Dog', [field('either', inline([ref('Leaf')], { leaf: 'Leaf', pet: 'NewPet' }))], PUBLIC),
      model('Cat', ['indoor']),
      model('Leaf', ['id']),
    ];
    const createPet = op('post', '/pets', { requestBody: ref('NewPet'), response: ref('NewPet') });
    const { spec } = narrow(api([svc('Pets', [createPet])], models));
    expect(spec.models.map(line)).toEqual([
      'NewPet = Dog | Cat',
      'NewPetPublicClient = DogPublicClient',
      'Dog { either: (Leaf) by kind [leaf: Leaf, pet: NewPet] }',
      'DogPublicClient { either: (Leaf) by kind [leaf: Leaf, pet: NewPetPublicClient] }',
      'Cat { indoor }',
      'Leaf { id }',
    ]);
  });

  it.each(ONE_VERSION)('reads the mapping that a document writes, OpenAPI %s', async (openapi) => {
    // The parser keeps an entry of a mapping that names a schema outside the `oneOf`.
    const either = {
      oneOf: [schemaRef('Dog')],
      discriminator: {
        propertyName: 'kind',
        mapping: { dog: '#/components/schemas/Dog', cat: '#/components/schemas/Cat' },
      },
    };
    const schemas = {
      Holder: object({ either }),
      Dog: object({ kind: STR, [SECRET]: STR }),
      Cat: object({ kind: STR, [SECRET]: STR }),
    };
    const input = await parse(
      petsDoc({
        openapi,
        schemas,
        content: { [JSON_TYPE]: schemaRef('Holder') },
        operation: { ...MARK, ...returns('Cat') },
      }),
    );
    expect(lines(input, 'Holder')).toEqual(['Holder { either: (Dog) by kind [dog: Dog, cat: Cat] }']);
    const { spec } = narrow(input, undefined, OMIT);
    expect(lines(spec, 'Holder', 'Dog', 'Cat', 'CatPublicClient')).toEqual([
      'Holder { either: (Dog) by kind [dog: Dog, cat: CatPublicClient] }',
      'Dog { kind }',
      'Cat { kind, secret }',
      'CatPublicClient { kind }',
    ]);
  });
});

// The other side (decision 7): a reader as written names a model only in the mapping of a union
// that it writes inline. That reader reads the model as written, so the model must not lose an
// omitted field in place.
describe('#g03: the mapping of a union that a response writes inline is a reference', () => {
  /** A union of `A` and `B`. Its mapping names `Leaf`, which is no variant. */
  const mapped = (more: TypeRef[] = []): UnionType =>
    inline([ref('A'), ref('B'), ...more], { a: 'A', b: 'B', leaf: 'Leaf' });
  const models = (): Model[] => [
    model('Holder', ['name', field('leaf', ref('Leaf'))]),
    model('Leaf', ['kind', SECRET]),
    model('A', ['kind']),
    model('B', ['kind']),
  ];
  const send = (requestBody: TypeRef, extra: Partial<Operation>): Operation =>
    op('post', '/holders', { requestBody, ...PUBLIC, ...extra });
  const COPIED = ['Leaf { kind, secret }', 'LeafPublicClient { kind }'];

  it.each([
    ['the body has a field of the model', ref('Holder'), mapped(), 'Holder', 'Holder { name, leaf: LeafPublicClient }'],
    ['the body is the model', ref('Leaf'), mapped(), 'LeafPublicClient', 'Holder { name, leaf: Leaf }'],
    [
      'the union has the model as a variant too',
      ref('Holder'),
      mapped([ref('Leaf')]),
      'Holder',
      'Holder { name, leaf: LeafPublicClient }',
    ],
  ])('copies a model that the response names in the mapping: %s', (_name, requestBody, response, body, holder) => {
    const input = api([svc('Holders', [send(requestBody, { response })])], models());
    const { spec } = narrow(input, undefined, OMIT);
    // Before the fix, in the first two rows: `Leaf { kind }` in place, so the response lost the field.
    expect(spec.models.map(line)).toEqual([holder, ...COPIED, 'A { kind }', 'B { kind }']);
    expect(find(spec, 'Leaf')).toBe(find(input, 'Leaf'));
    const kept = opAt(spec, 'POST /holders');
    expect(show(kept.requestBody)).toBe(body);
    // The response is the response of the document: its mapping names the model as written.
    expect(kept.response).toEqual(response);
    expect(bodyReach(spec, kept).filter((m) => fieldNames(m).includes(SECRET))).toEqual([]);
  });

  it.each([
    ['a nullable response', (u: UnionType): Partial<Operation> => ({ response: nullable(u) })],
    ['the items of an array response', (u: UnionType): Partial<Operation> => ({ response: array(u) })],
    ['the values of a map response', (u: UnionType): Partial<Operation> => ({ response: mapOf(u) })],
    ['a variant of a union response', (u: UnionType): Partial<Operation> => ({ response: inline([u, STRING]) })],
    ['an error', (u: UnionType): Partial<Operation> => ({ errors: [{ statusCode: 400, type: u }] })],
    [
      'a query parameter',
      (u: UnionType): Partial<Operation> => ({ queryParams: [{ name: 'filter', type: u, required: false }] }),
    ],
  ])('reads the mapping of each reader as written, at each depth: %s', (_name, reader) => {
    const input = api([svc('Holders', [send(ref('Holder'), reader(mapped()))])], models());
    const { spec } = narrow(input, undefined, OMIT);
    expect(lines(spec, 'Holder', 'Leaf', 'LeafPublicClient')).toEqual([
      'Holder { name, leaf: LeafPublicClient }',
      ...COPIED,
    ]);
    expect(find(spec, 'Leaf')).toBe(find(input, 'Leaf'));
  });

  it('reads the mapping of a union in a field or a variant of a model that the response reads', () => {
    const page = model('Page', [field('item', mapped())]);
    const result = model('Result', [], { variants: [mapped(), ref('A')], compositionKind: 'oneOf' });
    for (const read of [page, result]) {
      const operation = send(ref('Holder'), { response: ref(read.name) });
      const input = api([svc('Holders', [operation])], [...models(), read]);
      const { spec } = narrow(input, undefined, OMIT);
      expect(lines(spec, 'Holder', 'Leaf', 'LeafPublicClient')).toEqual([
        'Holder { name, leaf: LeafPublicClient }',
        ...COPIED,
      ]);
      // The model that the response reads is the object of the document.
      expect(find(spec, read.name)).toBe(find(input, read.name));
    }
  });

  it('changes the model in place when no reader as written names it, and changes nothing without omitFields', () => {
    const alone = api([svc('Holders', [send(ref('Holder'), {})])], models());
    expect(lines(narrow(alone, undefined, OMIT).spec, 'Holder', 'Leaf')).toEqual([
      'Holder { name, leaf: Leaf }',
      'Leaf { kind }',
    ]);
    const input = api([svc('Holders', [send(ref('Holder'), { response: mapped() })])], models());
    expect(narrow(input).spec.models).toEqual(input.models);
  });

  it.each(ONE_VERSION)('reads the mapping of a response that a document writes, OpenAPI %s', async (openapi) => {
    const target = (name: string): string => `#/components/schemas/${name}`;
    const either = {
      oneOf: [schemaRef('A'), schemaRef('B')],
      discriminator: { propertyName: 'kind', mapping: { a: target('A'), b: target('B'), leaf: target('Leaf') } },
    };
    const schemas = {
      Holder: object({ name: STR, leaf: schemaRef('Leaf') }),
      Leaf: object({ kind: STR, [SECRET]: STR }),
      A: object({ kind: STR }),
      B: object({ kind: STR }),
    };
    const responses = { 200: { description: 'Done', content: { [JSON_TYPE]: { schema: either } } } };
    const input = await parse(
      petsDoc({ openapi, schemas, content: { [JSON_TYPE]: schemaRef('Holder') }, operation: { ...MARK, responses } }),
    );
    expect(show(opAt(input).response)).toBe('(A | B) by kind [a: A, b: B, leaf: Leaf]');
    const { spec } = narrow(input, undefined, OMIT);
    expect(lines(spec, 'Holder', 'Leaf', 'LeafPublicClient')).toEqual([
      'Holder { name, leaf: LeafPublicClient }',
      ...COPIED,
    ]);
    expect(show(opAt(spec).response)).toBe('(A | B) by kind [a: A, b: B, leaf: Leaf]');
  });
});

// ---------------------------------------------------------------------------
// 4. A discriminator on an omitted field (decision 6)
// ---------------------------------------------------------------------------

const KIND: PublicClientOptions = { omitFields: ['kind'] };

describe.each(VERSIONS)('#g03: a union loses a discriminator on an omitted field, OpenAPI %s', (openapi) => {
  const schemas = (): Schemas => ({
    AnyPet: oneOf('Dog', 'Bird'),
    Dog: object({ kind: pin(openapi, 'dog'), name: STR }, MARK),
    Bird: object({ kind: pin(openapi, 'bird'), name: STR }),
  });
  const content = { [JSON_TYPE]: schemaRef('AnyPet') };

  it('removes the discriminator of a union component that a body sends (G22)', async () => {
    const input = await parse(petsDoc({ openapi, schemas: schemas(), content }));
    expect(lines(input, 'AnyPet')).toEqual(['AnyPet = Dog | Bird by kind [dog: Dog, bird: Bird]']);
    // Without the option the narrowed component keeps the discriminator, with the entry that stays.
    expect(lines(narrow(input).spec, 'AnyPet')).toEqual(['AnyPet = Dog by kind [dog: Dog]']);
    // Before the fix: `AnyPet = Dog by kind [dog: Dog]`, and `Dog { name }`.
    const { spec } = narrow(input, undefined, KIND);
    expect(lines(spec, 'AnyPet', 'Dog')).toEqual(['AnyPet = Dog', 'Dog { name }']);
    expect(find(spec, 'AnyPet')).not.toHaveProperty('discriminator');
    // Each other key of the component stays, in its place.
    const { discriminator: _discriminator, ...rest } = find(narrow(input).spec, 'AnyPet');
    expect(find(spec, 'AnyPet')).toEqual(rest);
    expect(Object.keys(find(spec, 'AnyPet'))).toEqual(Object.keys(rest));
  });

  it('removes it for an operation that carries the mark, and keeps it for a response', async () => {
    const marked = await parse(petsDoc({ openapi, schemas: schemas(), content, operation: MARK }));
    expect(lines(narrow(marked, undefined, KIND).spec, 'AnyPet', 'Dog', 'Bird')).toEqual([
      'AnyPet = Dog | Bird',
      'Dog { name }',
      'Bird { name }',
    ]);
    const returned = await parse(
      petsDoc({ openapi, schemas: schemas(), content, operation: { ...MARK, ...returns('AnyPet') } }),
    );
    const { spec } = narrow(returned, undefined, KIND);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: AnyPetPublicClient`]);
    expect(lines(spec, 'AnyPet', 'AnyPetPublicClient', 'Dog', 'DogPublicClient')).toEqual([
      'AnyPet = Dog | Bird by kind [dog: Dog, bird: Bird]',
      'AnyPetPublicClient = DogPublicClient | BirdPublicClient',
      `Dog { kind: ${show(find(returned, 'Dog').fields[0].type)}, name }`,
      'DogPublicClient { name }',
    ]);
    expect(find(spec, 'AnyPet')).toBe(find(returned, 'AnyPet'));
  });

  it('removes it from the narrowed copy and from the copy with every variant', async () => {
    const paths = sender('/pets/import', 'importPet', schemaRef('AnyPet'), MARK);
    const input = await parse(petsDoc({ openapi, schemas: schemas(), content, operation: returns('AnyPet'), paths }));
    const surface = narrow(input, undefined, KIND);
    expect(bodies(surface.spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: AnyPetPublicClient`,
      `POST /pets/import: ${JSON_TYPE}: AnyPetPublicClientAllVariants`,
    ]);
    expect(lines(surface.spec, 'AnyPet', 'AnyPetPublicClientAllVariants', 'AnyPetPublicClient')).toEqual([
      'AnyPet = Dog | Bird by kind [dog: Dog, bird: Bird]',
      'AnyPetPublicClientAllVariants = DogPublicClient | BirdPublicClient',
      'AnyPetPublicClient = DogPublicClient',
    ]);
    // A run without the option and then a run with it give the result of one run.
    const first = narrow(input);
    expect(lines(first.spec, 'AnyPetPublicClient')).toEqual(['AnyPetPublicClient = Dog by kind [dog: Dog]']);
    expect(narrow(first.spec, first.operationHints, KIND)).toEqual(surface);
  });

  it('removes it from a union that a field of a body model writes inline', async () => {
    const holder = { ...schemas(), Holder: object({ pet: oneOf('Dog', 'Bird'), id: STR }) };
    const input = await parse(
      petsDoc({ openapi, schemas: holder, content: { [JSON_TYPE]: schemaRef('Holder') }, operation: MARK }),
    );
    expect(lines(input, 'Holder')).toEqual(['Holder { pet: (Dog | Bird) by kind [dog: Dog, bird: Bird], id }']);
    const { spec } = narrow(input, undefined, KIND);
    expect(lines(spec, 'Holder', 'Dog', 'Bird')).toEqual([
      'Holder { pet: (Dog | Bird), id }',
      'Dog { name }',
      'Bird { name }',
    ]);
    // Each other key of the union stays.
    const pet = find(spec, 'Holder').fields[0].type;
    const { discriminator: _discriminator, ...rest } = find(input, 'Holder').fields[0].type as UnionType;
    expect(pet).toEqual(rest);
    // The field that does not change is the object of the document.
    expect(find(spec, 'Holder').fields[1]).toBe(find(input, 'Holder').fields[1]);
  });

  it('removes it from the type of a member of a body group, as from the field that the member names', async () => {
    // A member of a body group has the type of the field that it names (#827). `Holder.pet` is a
    // union that pins `kind`, and the group names `pet`. The field loses the discriminator, so the
    // member must lose it too: an emitter then has one type for the field.
    const more = {
      ...schemas(),
      Holder: object({ pet: oneOf('Dog', 'Bird'), id: STR }),
      Other: object({ indoor: BOOL }),
    };
    const groups = {
      'x-mutually-exclusive-body-groups': { choice: { optional: false, variants: { a: ['pet'], b: ['indoor'] } } },
    };
    const body = { [JSON_TYPE]: oneOf('Holder', 'Other') };
    const memberOf = (spec: ApiSpec) => opAt(spec).parameterGroups![0].variants[0].parameters[0];
    const input = await parse(petsDoc({ openapi, schemas: more, content: body, operation: { ...MARK, ...groups } }));
    expect(show(memberOf(input).type)).toBe('(Dog | Bird) by kind [dog: Dog, bird: Bird]');
    const { spec } = narrow(input, undefined, KIND);
    expect(show(memberOf(spec).type)).toBe('(Dog | Bird)');
    expect(memberOf(spec).type).toEqual(find(spec, 'Holder').fields[0].type);
    // A response reads `Holder`: the member has the type of the field of the copy.
    const returned = await parse(
      petsDoc({ openapi, schemas: more, content: body, operation: { ...MARK, ...groups, ...returns('Holder') } }),
    );
    const copied = narrow(returned, undefined, KIND).spec;
    expect(show(memberOf(copied).type)).toBe('(DogPublicClient | BirdPublicClient)');
    expect(memberOf(copied).type).toEqual(find(copied, 'HolderPublicClient').fields[0].type);
    expect(show(find(copied, 'Holder').fields[0].type)).toBe('(Dog | Bird) by kind [dog: Dog, bird: Bird]');
    // Without the option, and with another name, the member is the object of the document.
    for (const options of [NONE, { omitFields: ['id'] }]) {
      expect(memberOf(narrow(input, undefined, options).spec)).toBe(memberOf(input));
    }
  });

  it('removes the own field and the discriminator of a component with inline variants', async () => {
    const own = {
      NewPet: oneOf(
        object({ kind: pin(openapi, 'dog'), breed: STR }, MARK),
        object({ kind: pin(openapi, 'cat'), indoor: BOOL }),
      ),
    };
    const input = await parse(petsDoc({ openapi, schemas: own, content: { [JSON_TYPE]: schemaRef('NewPet') } }));
    expect(lines(input, 'NewPet')).toEqual([
      'NewPet { kind: enum NewPetKind, breed, indoor } = DogNewPet | CatNewPet by kind [dog: DogNewPet, cat: CatNewPet]',
    ]);
    expect(lines(narrow(input).spec, 'NewPet')).toEqual([
      'NewPet { kind: enum NewPetKind, breed } = DogNewPet by kind [dog: DogNewPet]',
    ]);
    expect(lines(narrow(input, undefined, KIND).spec, 'NewPet', 'DogNewPet')).toEqual([
      'NewPet { breed } = DogNewPet',
      'DogNewPet { breed }',
    ]);
  });

  // Decision 8: one rule for each place of a union that a request body reaches.
  const pets = oneOf('Dog', 'Bird');
  const holder = (property: Schema): Schemas => ({ Holder: object({ pet: property }) });
  it.each([
    ['the body is the union', pets, {}, '(Dog | Bird)', []],
    [
      'a field of the body model is the union',
      schemaRef('Holder'),
      holder(pets),
      'Holder',
      ['Holder { pet: (Dog | Bird) }'],
    ],
    ['the body is an array of the union', { type: 'array', items: pets }, {}, '(Dog | Bird)[]', []],
    ['the body is a union component', schemaRef('AnyPet'), {}, 'AnyPet', ['AnyPet = Dog | Bird']],
    [
      'the items of an array field are the union',
      schemaRef('Holder'),
      holder({ type: 'array', items: pets }),
      'Holder',
      ['Holder { pet: (Dog | Bird)[] }'],
    ],
    [
      'the values of a map field are the union',
      schemaRef('Holder'),
      holder({ type: 'object', additionalProperties: pets }),
      'Holder',
      ['Holder { pet: map of (Dog | Bird) }'],
    ],
  ] as [string, Schema, Schemas, string, string[]][])(
    'removes it at each place of a union that the body reaches: %s',
    async (_name, body, more, sent, expected) => {
      const all = { ...schemas(), ...more };
      const input = await parse(petsDoc({ openapi, schemas: all, content: { [JSON_TYPE]: body }, operation: MARK }));
      expect(bodyDiscriminators(input, opAt(input))).toContain('kind');
      const { spec } = narrow(input, undefined, KIND);
      // Before the fix: each union but the union of the body root kept `by kind [dog: Dog, bird: Bird]`.
      expect(bodyDiscriminators(spec, opAt(spec))).toEqual([]);
      expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: ${sent}`]);
      const names = expected.map((text) => text.split(' ')[0]);
      expect(lines(spec, ...names, 'Dog', 'Bird')).toEqual([...expected, 'Dog { name }', 'Bird { name }']);
      // With another name each union keeps its discriminator.
      const other = narrow(input, undefined, { omitFields: ['name'] }).spec;
      expect(bodyDiscriminators(other, opAt(other))).toEqual(bodyDiscriminators(input, opAt(input)));
    },
  );

  it('keeps a discriminator on a field that is not omitted', async () => {
    const input = await parse(petsDoc({ openapi, schemas: schemas(), content, operation: MARK }));
    const { spec } = narrow(input, undefined, { omitFields: ['name'] });
    expect(lines(spec, 'AnyPet', 'Dog')).toEqual([
      'AnyPet = Dog | Bird by kind [dog: Dog, bird: Bird]',
      `Dog { kind: ${show(find(input, 'Dog').fields[0].type)} }`,
    ]);
    expect(find(spec, 'AnyPet')).toEqual(find(input, 'AnyPet'));
  });
});

describe('#g03: a union loses a discriminator on an omitted field, in an IR', () => {
  const pets = (): Model[] => [model('Dog', ['kind', 'name']), model('Cat', ['kind', 'name'])];
  const mapping = { dog: 'Dog', cat: 'Cat' };
  const union = (): UnionType => ({
    ...inline([ref('Dog'), ref('Cat')], mapping),
    constraints: { minProperties: 1 },
  });
  const importPet = (requestBody: TypeRef, extra: Partial<Operation> = {}): Operation =>
    op('post', '/pets/import', { requestBody, ...PUBLIC, ...extra });
  const bare = (): TypeRef => ({
    kind: 'union',
    variants: [ref('Dog'), ref('Cat')],
    compositionKind: 'oneOf',
    constraints: { minProperties: 1 },
  });

  it.each([
    ['the body', (u: TypeRef): TypeRef => u],
    ['a nullable body', (u: TypeRef): TypeRef => nullable(u)],
    ['the items of an array body', (u: TypeRef): TypeRef => array(u)],
    ['the values of a map body', (u: TypeRef): TypeRef => mapOf(u)],
    ['a variant of the union that the body is', (u: TypeRef): TypeRef => inline([u, STRING])],
  ])('removes it from a union that a body entry writes inline: %s', (_name, wrap) => {
    const input = api([svc('Pets', [importPet(wrap(union()))])], pets());
    const { spec } = narrow(input, undefined, KIND);
    // The union keeps its variants, its keyword and its limits.
    expect(opAt(spec, 'POST /pets/import').requestBody).toEqual(wrap(bare()));
    expect(lines(spec, 'Dog', 'Cat')).toEqual(['Dog { name }', 'Cat { name }']);
    // Without the option, and with another name, the body is the object of the document.
    for (const options of [NONE, { omitFields: ['name'] }]) {
      const kept = narrow(input, undefined, options).spec;
      expect(opAt(kept, 'POST /pets/import').requestBody).toBe(opAt(input, 'POST /pets/import').requestBody);
    }
  });

  it.each([
    ['the type of the field', (u: TypeRef): TypeRef => u],
    ['a nullable field', (u: TypeRef): TypeRef => nullable(u)],
    ['the items of an array field', (u: TypeRef): TypeRef => array(u)],
    ['the values of a map field', (u: TypeRef): TypeRef => mapOf(u)],
    ['a variant of the union of the field', (u: TypeRef): TypeRef => inline([u, STRING])],
    ['the items of an array in the values of a map field', (u: TypeRef): TypeRef => mapOf(array(u))],
  ])('removes it from a union that a field of a reached model writes inline (decision 8): %s', (_name, wrap) => {
    // The body is `Outer`. It reaches `Holder` through a field, and `Holder.pet` has the union.
    const models = (): Model[] => [
      model('Outer', [field('holder', ref('Holder'))]),
      model('Holder', [field('pet', wrap(union())), 'id']),
      ...pets(),
    ];
    const input = api([svc('Pets', [importPet(ref('Outer'))])], models());
    expect(bodyDiscriminators(input, opAt(input, 'POST /pets/import'))).toEqual(['kind']);
    const { spec } = narrow(input, undefined, KIND);
    // Before the fix: `Dog { name }` and `Cat { name }`, and the union of the field kept `kind`.
    expect(find(spec, 'Holder').fields[0].type).toEqual(wrap(bare()));
    expect(bodyDiscriminators(spec, opAt(spec, 'POST /pets/import'))).toEqual([]);
    expect(lines(spec, 'Dog', 'Cat')).toEqual(['Dog { name }', 'Cat { name }']);
    // A response reads `Holder`: the field of the copy loses the discriminator, and `Holder` keeps it.
    const returned = api([svc('Pets', [importPet(ref('Outer'), { response: ref('Holder') })])], models());
    const copied = narrow(returned, undefined, KIND).spec;
    expect(find(copied, 'Holder')).toBe(find(returned, 'Holder'));
    expect(find(copied, 'HolderPublicClient').fields.map((f) => f.name)).toEqual(['pet', 'id']);
    expect(bodyDiscriminators(copied, opAt(copied, 'POST /pets/import'))).toEqual([]);
    // Without the option the model is the object of the document. With another name the union stays.
    expect(find(narrow(input).spec, 'Holder')).toBe(find(input, 'Holder'));
    const other = narrow(input, undefined, { omitFields: ['name'] }).spec;
    expect(find(other, 'Holder').fields[0].type).toEqual(wrap(union()));
  });

  it('removes it in each media type, and the entry that requestBody is read from still shares its type', () => {
    const json = union();
    const operation = importPet(json, {
      requestBodyContentType: JSON_TYPE,
      requestBodyContentTypes: [JSON_TYPE, FORM_TYPE],
      requestBodyContents: [
        { contentType: JSON_TYPE, type: json },
        { contentType: FORM_TYPE, type: array(union()) },
      ],
    });
    const { spec } = narrow(api([svc('Pets', [operation])], pets()), undefined, KIND);
    const kept = opAt(spec, 'POST /pets/import');
    expect(kept.requestBodyContents?.map((c) => c.type)).toEqual([bare(), array(bare())]);
    expect(kept.requestBodyContents?.[0].type).toBe(kept.requestBody);
  });

  it('removes it from a union in a variant of a union component', () => {
    // `Group` has a variant that is a union written inline.
    const models = [
      model('Group', [], { variants: [union(), ref('Leaf')], compositionKind: 'oneOf' }),
      model('Holder', [field('group', ref('Group'))]),
      model('Leaf', ['id']),
      ...pets(),
    ];
    const { spec } = narrow(api([svc('Pets', [importPet(ref('Holder'))])], models), undefined, KIND);
    expect(spec.models.map(line)).toEqual([
      'Group = (Dog | Cat) | Leaf',
      'Holder { group: Group }',
      'Leaf { id }',
      'Dog { name }',
      'Cat { name }',
    ]);
  });

  it('keeps the discriminator of a model that dispatches by its mapping and has no variants', () => {
    // `Base` is an object model: an `allOf` with a `oneOf` member, for example. Its mapping is the one
    // place that names `Dog` and `Cat`. Without it the body has no variant, and a later run does not
    // reach the two models. So `Base` keeps the discriminator, and the two models lose the field.
    const models = [model('Base', ['kind', 'id'], { discriminator: { property: 'kind', mapping } }), ...pets()];
    const input = api([svc('Pets', [importPet(ref('Base'))])], models);
    const surface = narrow(input, undefined, KIND);
    expect(surface.spec.models.map(line)).toEqual([
      'Base { id } by kind [dog: Dog, cat: Cat]',
      'Dog { name }',
      'Cat { name }',
    ]);
    // A run with one name and then a run with the other name give the result of one run.
    const both: PublicClientOptions = { omitFields: ['kind', 'name'] };
    const later = toPublicClientSurface(surface.spec, surface.operationHints, { omitFields: ['name'] });
    expect(later).toEqual(narrow(input, undefined, both));
    expect(later.spec.models.map(line)).toEqual(['Base { id } by kind [dog: Dog, cat: Cat]', 'Dog', 'Cat']);
  });

  it('still reads the mapping of a discriminator that leaves: its targets lose the omitted fields', () => {
    // The mapping of the union names `Cat`, which is no variant. A value of the discriminator can
    // select `Cat`, so `Cat` loses `kind`, as it does on the base. The mapping leaves with the
    // discriminator.
    const holder = (): Model => model('Holder', [field('either', inline([ref('Dog')], mapping))]);
    const input = api([svc('Pets', [importPet(ref('Holder'))])], [holder(), ...pets()]);
    expect(narrow(input, undefined, KIND).spec.models.map(line)).toEqual([
      'Holder { either: (Dog) }',
      'Dog { name }',
      'Cat { name }',
    ]);
    // A response reads `Cat`: the run makes the copy without the field, as on the base.
    const returned = api([svc('Pets', [importPet(ref('Holder'), { response: ref('Cat') })])], [holder(), ...pets()]);
    expect(narrow(returned, undefined, KIND).spec.models.map(line)).toEqual([
      'Holder { either: (Dog) }',
      'Dog { name }',
      'Cat { kind, name }',
      'CatPublicClient { name }',
    ]);
    // The same for a union component with an entry outside its variants.
    const component = model('AnyPet', [], {
      variants: [ref('Dog')],
      compositionKind: 'oneOf',
      discriminator: { property: 'kind', mapping },
    });
    const sent = api([svc('Pets', [importPet(ref('AnyPet'))])], [component, ...pets()]);
    expect(narrow(sent, undefined, KIND).spec.models.map(line)).toEqual([
      'AnyPet = Dog',
      'Dog { name }',
      'Cat { name }',
    ]);
  });

  it('gives two runs the models of one run for each request body, when an earlier run removed a mapping', () => {
    // The mapping of `Holder.either` names `Cat`, which is no variant. A run with `kind` removes the
    // field from `Cat`, and then it removes the mapping. A later run with `name` does not reach `Cat`.
    // One run with the two names reaches it. No request body of the two results refers to `Cat`.
    const holder = model('Holder', [field('either', inline([ref('Dog')], mapping))]);
    const input = api([svc('Pets', [importPet(ref('Holder'))])], [holder, ...pets()]);
    const one = narrow(input, undefined, { omitFields: ['kind', 'name'] });
    const first = narrow(input, undefined, KIND);
    const two = toPublicClientSurface(first.spec, first.operationHints, { omitFields: ['name'] });
    expect(one.spec.models.map(line)).toEqual(['Holder { either: (Dog) }', 'Dog', 'Cat']);
    expect(two.spec.models.map(line)).toEqual(['Holder { either: (Dog) }', 'Dog', 'Cat { name }']);
    const reached = (surface: PublicClientSurface): Model[] =>
      bodyReach(surface.spec, opAt(surface.spec, 'POST /pets/import'));
    expect(reached(two)).toEqual(reached(one));
    expect(reached(two).map((m) => m.name)).toEqual(['Holder', 'Dog']);
    expect(two.spec.services).toEqual(one.spec.services);
    // The other order gives the result of one run: the mapping is there in the two runs.
    const other = narrow(input, undefined, { omitFields: ['name'] });
    expect(toPublicClientSurface(other.spec, other.operationHints, KIND)).toEqual(one);
  });

  it('copies a model that only loses its discriminator, when a response reads it', () => {
    const models = [
      model('AnyPet', [], {
        variants: [ref('Dog'), ref('Cat')],
        compositionKind: 'oneOf',
        discriminator: { property: 'kind', mapping },
      }),
      model('Dog', ['name']),
      model('Cat', ['name']),
    ];
    const input = api([svc('Pets', [importPet(ref('AnyPet'), { response: ref('AnyPet') })])], models);
    const { spec } = narrow(input, undefined, KIND);
    expect(spec.models.map(line)).toEqual([
      'AnyPet = Dog | Cat by kind [dog: Dog, cat: Cat]',
      'AnyPetPublicClient = Dog | Cat',
      'Dog { name }',
      'Cat { name }',
    ]);
    expect(bodies(spec)).toEqual(['POST /pets/import: AnyPetPublicClient']);
  });
});

// ---------------------------------------------------------------------------
// 5. The oracle: the surface of the document by hand
// ---------------------------------------------------------------------------

type Keyword = 'oneOf' | 'anyOf';

interface Layout {
  name: string;
  /** The variants of `NewPet`, in document order. A string is a `$ref` to that component. */
  variants: (string | Schema)[];
}

/** `secret` is in each variant, so that `omitFields` has a field to remove in each of them. */
const inlineDog = object({ breed: STR, name: STR, [SECRET]: STR }, MARK);
const inlineCat = object({ indoor: BOOL, name: STR, lives: { type: 'integer' }, [SECRET]: STR });
const inlineBird = object({ wings: STR, [SECRET]: STR }, MARK);
/** An unmarked inline variant that shares no property with a component of `PETS`. */
const inlineFish = object({ fins: STR, tank: BOOL });

const LAYOUTS: Layout[] = [
  { name: 'two inline variants', variants: [inlineDog, inlineCat] },
  { name: 'three inline variants, the unmarked one first', variants: [inlineCat, inlineDog, inlineBird] },
  { name: 'two $ref variants', variants: ['Dog', 'Cat'] },
  { name: 'a $ref variant, an inline variant and a $ref variant', variants: ['Puppy', inlineFish, 'Dog'] },
  { name: 'an inline variant and two $ref variants', variants: [inlineBird, 'Cat', 'Dog'] },
];

interface Spelling {
  name: string;
  /** The media types of the body of `POST /pets`. */
  content: (keyword: Keyword, layout: Layout) => Record<string, Schema>;
  /** Whether the body sends the component `NewPet`. */
  component: boolean;
}

const unionOf = (keyword: Keyword, layout: Layout): Schema => ({
  [keyword]: layout.variants.map((v) => (typeof v === 'string' ? schemaRef(v) : v)),
});

const SPELLINGS: Spelling[] = [
  { name: 'a $ref to the component', content: () => ({ [JSON_TYPE]: schemaRef('NewPet') }), component: true },
  {
    name: 'the component as JSON, and an array of it as a form',
    content: () => ({ [JSON_TYPE]: schemaRef('NewPet'), [FORM_TYPE]: { type: 'array', items: schemaRef('NewPet') } }),
    component: true,
  },
  {
    name: 'a union that the media type writes',
    content: (keyword, layout) => ({ [JSON_TYPE]: unionOf(keyword, layout) }),
    component: false,
  },
];

interface Sharing {
  name: string;
  operation?: Schema;
  paths?: Schema;
}

const SHARINGS: Sharing[] = [
  { name: 'no other reader' },
  { name: 'a response reads the component', operation: returns('NewPet') },
  {
    name: 'an operation that carries the mark sends the component',
    paths: sender('/pets/import', 'importPet', schemaRef('NewPet'), MARK),
  },
];

const ORACLE_HINTS: Hints = Object.fromEntries(
  ['POST /pets', 'POST /pets/import'].map((key) => [
    key,
    {
      defaults: { indoor: true, breed: 'x', wings: 'w', fins: 'f', audience: 'api', [SECRET]: 's' },
      inferFromClient: ['lives', 'name', 'age', 'tank', 'client_id', SECRET],
      split: [
        { name: 'with_dog', targetVariant: 'Dog', defaults: { lives: 9 }, exposedParams: ['breed', 'indoor', SECRET] },
        { name: 'with_cat', targetVariant: 'Cat', optionalParams: ['indoor'] },
        {
          name: 'with_puppy',
          targetVariant: 'Puppy',
          inferFromClient: ['indoor', 'age'],
          optionalParams: ['wings', 'fins'],
        },
      ],
    },
  ]),
);

/** The names of the properties that `variants` declare, through each `$ref`. */
const propertiesOf = (variants: (string | Schema)[]): Set<string> =>
  new Set(variants.flatMap((v) => Object.keys((typeof v === 'string' ? PETS[v] : v).properties as Schema)));

/** `hint` without the names of `left`, in each of its six lists. */
function hintWithout(hint: OperationHint, left: ReadonlySet<string>): OperationHint {
  const keep = (names: string[] | undefined): string[] | undefined => names?.filter((name) => !left.has(name));
  const pick = <T>(record: Record<string, T> | undefined): Record<string, T> | undefined =>
    record && Object.fromEntries(Object.entries(record).filter(([name]) => !left.has(name)));
  return JSON.parse(
    JSON.stringify({
      ...hint,
      defaults: pick(hint.defaults),
      inferFromClient: keep(hint.inferFromClient),
      split: hint.split?.map((s) => ({
        ...s,
        defaults: pick(s.defaults),
        inferFromClient: keep(s.inferFromClient),
        exposedParams: keep(s.exposedParams),
        optionalParams: keep(s.optionalParams),
      })),
    }),
  );
}

/**
 * The hints by hand: `hints` without each name of a property that only an
 * unmarked variant of `layout` declares. The hint of `POST /pets/import`
 * stays: that operation carries the mark.
 */
function hintsByHand(hints: Hints, layout: Layout): Hints {
  const marked = (v: string | Schema): boolean => (typeof v === 'string' ? PETS[v] : v)['x-public-client'] === true;
  const stays = propertiesOf(layout.variants.filter(marked));
  const left = new Set([...propertiesOf(layout.variants)].filter((name) => !stays.has(name)));
  return { ...hints, 'POST /pets': hintWithout(hints['POST /pets'], left) };
}

describe.each(ONE_VERSION)('#g03: the surface is the surface of the document by hand, OpenAPI %s', (openapi) => {
  const rows = (['oneOf', 'anyOf'] as const).flatMap((keyword) =>
    LAYOUTS.flatMap((layout) =>
      SPELLINGS.flatMap((spelling) =>
        SHARINGS.map((sharing) => ({
          name: `${keyword}; ${layout.name}; ${spelling.name}; ${sharing.name}`,
          keyword,
          layout,
          spelling,
          sharing,
        })),
      ),
    ),
  );

  it.each(rows)('$name', async ({ keyword, layout, spelling, sharing }) => {
    const schemas: Schemas = { ...PETS, NewPet: unionOf(keyword, layout) };
    const docOf = (hand: boolean) => {
      const narrowedLayout: Layout = hand
        ? {
            ...layout,
            variants: (unionByHand(unionOf(keyword, layout), schemas)[keyword] as Schema[]).map((v) =>
              typeof v.$ref === 'string' ? v.$ref.split('/').pop()! : v,
            ),
          }
        : layout;
      return petsDoc({
        openapi,
        // A reader as written reads the component of the document. So the document by hand keeps
        // `NewPet`, and its narrowed body sends a second component with the public variants.
        schemas: hand ? { ...schemas, HandPet: unionOf(keyword, narrowedLayout) } : schemas,
        content: hand
          ? JSON.parse(
              JSON.stringify(spelling.content(keyword, narrowedLayout)).replaceAll('schemas/NewPet', 'schemas/HandPet'),
            )
          : spelling.content(keyword, layout),
        operation: sharing.operation,
        paths: sharing.paths,
      });
    };
    const input = await parse(docOf(false));
    const hand = await parse(docOf(true));
    const marked = layout.variants.filter((v) => (typeof v === 'string' ? PETS[v] : v)['x-public-client'] === true);
    for (const options of [NONE, OMIT]) {
      const surface = narrow(input, ORACLE_HINTS, options);
      // 1. No place keeps a part of a variant that left: a walk that is written apart from the run.
      expect(leftovers(input, surface)).toEqual([]);
      const created = opAt(surface.spec);
      if (spelling.component) {
        // 2. The component that the narrowed body sends has the fields that the parser gives for
        //    the document by hand, less the omitted ones. A field that stays is a field of the
        //    document, with the type of the document or of its copy.
        const sent = find(surface.spec, show(created.requestBody));
        const byHandFields = find(hand, 'HandPet').fields.filter((f) => !options.omitFields?.includes(f.name));
        expect(fieldNames(sent)).toEqual(byHandFields.map((f) => f.name));
        expect(sent.variants).toHaveLength(marked.length);
        if (options === NONE) expect(sent.fields).toEqual(byHandFields);
      }
      // 3. The hints are those of the document by hand, with the hints by hand. The names of the
      //    targets aside: the two documents give other names to the models of the variants.
      const handSurface = narrow(hand, hintsByHand(ORACLE_HINTS, layout), options);
      const lists = (hints: Hints | undefined) =>
        JSON.parse(JSON.stringify(hints), (key, value: unknown) => (key === 'targetVariant' ? undefined : value));
      // A component that is a union of one inline variant is one object in the parser. The
      // document by hand has no union then, and no operation `POST /pets` on its surface.
      const handKeeps = allOps(handSurface.spec).some((o) => keyOf(o) === 'POST /pets');
      expect(handKeeps).toBe(!spelling.component || marked.length > 1 || typeof marked[0] === 'string');
      if (handKeeps) expect(lists(surface.operationHints)).toEqual(lists(handSurface.operationHints));
      // 4. An operation that carries the mark keeps its hint and each field of its body, less the
      //    omitted names.
      if (sharing.paths) {
        const importKey = 'POST /pets/import';
        const omitted = new Set(options.omitFields ?? []);
        expect(lists({ [importKey]: surface.operationHints![importKey] })).toEqual(
          lists({ [importKey]: hintWithout(ORACLE_HINTS[importKey], omitted) }),
        );
        expect([...sendable(surface.spec, opAt(surface.spec, importKey).requestBody)].sort()).toEqual(
          [...propertiesOf(layout.variants)].filter((name) => !omitted.has(name)).sort(),
        );
      }
    }
    // 5. Two runs give the result of one run.
    const first = narrow(input, ORACLE_HINTS);
    expect(narrow(first.spec, first.operationHints, OMIT)).toEqual(narrow(input, ORACLE_HINTS, OMIT));
  });
});

// ---------------------------------------------------------------------------
// 6. Left as it is
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g03: left as it is, OpenAPI %s', (openapi) => {
  const content = { [JSON_TYPE]: schemaRef('NewPet') };

  it('keeps the merged type of a field that a variant that stays and a variant that left declare with two types', async () => {
    // The parser gives the component one field with the two types. The IR does not say which variant
    // gave which type, so the field stays as the parser wrote it. By hand the field has one type.
    const schemas = { NewPet: oneOf(object({ name: STR, breed: STR }, MARK), object({ name: BOOL, indoor: BOOL })) };
    const input = await parse(petsDoc({ openapi, schemas, content }));
    const { spec } = narrow(input);
    expect(lines(spec, 'NewPet', 'NewPetWithBreed')).toEqual([
      'NewPet { name: (string | boolean), breed } = NewPetWithBreed',
      'NewPetWithBreed { name, breed }',
    ]);
    expect(find(spec, 'NewPet').fields[0]).toBe(find(input, 'NewPet').fields[0]);
    const hand = await parse(petsDoc({ openapi, schemas: byHand(schemas, 'NewPet'), content }));
    expect(lines(hand, 'NewPet')).toEqual(['NewPet { name, breed }']);
  });

  it('keeps each value of the enum that the parser makes of the values that inline variants pin', async () => {
    const schemas = {
      NewPet: oneOf(
        object({ kind: pin(openapi, 'dog'), breed: STR }, MARK),
        object({ kind: pin(openapi, 'cat'), indoor: BOOL }),
      ),
    };
    const input = await parse(petsDoc({ openapi, schemas, content }));
    const { spec } = narrow(input);
    expect(lines(spec, 'NewPet')).toEqual([
      'NewPet { kind: enum NewPetKind, breed } = DogNewPet by kind [dog: DogNewPet]',
    ]);
    // The run leaves the enums of the document as they are.
    expect(spec.enums).toBe(input.enums);
    expect(spec.enums.find((e) => e.name === 'NewPetKind')?.values.map((v) => v.value)).toEqual(['dog', 'cat']);
    // The variant model has the one value.
    expect(lines(spec, 'DogNewPet')).toEqual(['DogNewPet { kind: "dog", breed }']);
  });

  it('keeps a field that a $ref variant that stays declares too (decision 2)', async () => {
    // The parser gives the component the properties of its inline variants only, so by hand the
    // component has no field. `Dog` stays and declares `indoor`, so the narrowed body can send it.
    const schemas = {
      NewPet: oneOf('Dog', object({ indoor: BOOL })),
      Dog: object({ indoor: BOOL, breed: STR }, MARK),
    };
    const input = await parse(petsDoc({ openapi, schemas, content }));
    expect(lines(narrow(input).spec, 'NewPet')).toEqual(['NewPet { indoor } = Dog']);
    const hand = await parse(petsDoc({ openapi, schemas: byHand(schemas, 'NewPet'), content }));
    expect(lines(hand, 'NewPet')).toEqual(['NewPet = Dog']);
  });

  it('keeps a name of a split wrapper that its target variant does not declare, when another variant that stays declares it', async () => {
    // The run asks one thing for each list: does the narrowed operation have a place for the name?
    // `age` is a field of `Puppy`, which stays. So the wrapper of `Dog` keeps it, as in a full run.
    const hints: Hints = {
      'POST /pets': { split: [{ name: 'create_dog', targetVariant: 'Dog', exposedParams: ['age', 'indoor'] }] },
    };
    const input = await parse(
      petsDoc({ openapi, schemas: PETS, content: { [JSON_TYPE]: oneOf('Dog', 'Puppy', 'Cat') } }),
    );
    expect(narrow(input, hints).operationHints).toEqual({
      'POST /pets': { split: [{ name: 'create_dog', targetVariant: 'Dog', exposedParams: ['age'] }] },
    });
  });
});

// ---------------------------------------------------------------------------
// 7. The bodies that the parser keeps as a union for a marked variant (#845, #846)
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g03: a body that is a union only for a marked variant, OpenAPI %s', (openapi) => {
  /** A `oneOf` that admits `null` too, as each version writes it. */
  const orNull = (variants: (string | Schema)[]): Schema =>
    openapi === '3.0.3' ? { ...oneOf(...variants), nullable: true } : oneOf(...variants, { type: 'null' });
  const hints = (): Hints => ({
    'POST /pets': {
      defaults: { breed: 'x', indoor: true, code: 'c', password: 'p' },
      inferFromClient: ['breed', 'indoor', 'code', 'password', 'client_id'],
    },
  });
  const pets = (): Schemas => ({ Dog: object({ breed: STR }, MARK), Cat: object({ indoor: BOOL }) });

  it('removes the hint names of a variant that left an inline oneOf with a discriminator (#846)', async () => {
    // Each variant is an inline object that pins `grant_type`. Without a mark the parser makes one
    // object of such a body. With the mark on one variant the body is the union (#846).
    const password = object({ grant_type: pin(openapi, 'password'), password: STR });
    const code = object({ grant_type: pin(openapi, 'authorization_code'), code: STR }, MARK);
    const body = { ...oneOf(password, code), discriminator: { propertyName: 'grant_type' } };
    const input = await parse(petsDoc({ openapi, schemas: {}, content: { [JSON_TYPE]: body } }));
    const kept = input.models.find((m) => m.extensions?.['x-public-client'] === true)!.name;
    const surface = narrow(input, hints());
    expect(bodies(surface.spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: (${kept}) by grant_type [authorization_code: ${kept}]`,
    ]);
    // Only the variant that left declares `password`. No schema declares `breed` and `indoor`.
    expect(surface.operationHints).toEqual({
      'POST /pets': {
        defaults: { breed: 'x', indoor: true, code: 'c' },
        inferFromClient: ['breed', 'indoor', 'code', 'client_id'],
      },
    });
    // The union loses a discriminator on an omitted field, as each other union of a body does.
    const omitted = narrow(input, hints(), { omitFields: ['grant_type'] });
    expect(bodies(omitted.spec)).toEqual([`POST /pets: ${JSON_TYPE}: (${kept})`]);
    expect(fieldNames(find(omitted.spec, kept))).toEqual(['code']);
    expect(omitted.operationHints).toEqual(surface.operationHints);
  });

  it('removes them for a marked variant beside null, when one more variant left (#845)', async () => {
    const content = { [JSON_TYPE]: orNull(['Dog', 'Cat']) };
    const surface = narrow(await parse(petsDoc({ openapi, schemas: pets(), content })), hints());
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: (Dog) | null`]);
    expect(surface.operationHints).toEqual({
      'POST /pets': {
        defaults: { breed: 'x', code: 'c', password: 'p' },
        inferFromClient: ['breed', 'code', 'password', 'client_id'],
      },
    });
    // One variant beside `null`: no variant leaves, and the hint stays as written. `Cat` declares
    // `indoor`, and the body as written does not send `Cat`.
    const one = { [JSON_TYPE]: orNull(['Dog']) };
    const alone = narrow(await parse(petsDoc({ openapi, schemas: pets(), content: one })), hints());
    expect(bodies(alone.spec)).toEqual([`POST /pets: ${JSON_TYPE}: (Dog) | null`]);
    expect(alone.operationHints).toEqual(hints());
  });

  it('narrows the own fields of a component under the wrapper of a body that admits null (#845)', async () => {
    const variants = [object({ breed: STR }, MARK), object({ indoor: BOOL })];
    // The `null` is beside the `$ref` in the body, or in the component itself.
    const spellings: [Schemas, Schema][] = [
      [{ NewPet: oneOf(...variants) }, orNull(['NewPet'])],
      [{ NewPet: orNull(variants) }, schemaRef('NewPet')],
    ];
    for (const [schemas, body] of spellings) {
      const input = await parse(petsDoc({ openapi, schemas, content: { [JSON_TYPE]: body } }));
      expect(fieldNames(find(input, 'NewPet'))).toEqual(['breed', 'indoor']);
      const surface = narrow(input, hints());
      expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPet | null`]);
      expect(lines(surface.spec, 'NewPet')).toEqual(['NewPet { breed } = NewPetWithBreed']);
      expect(surface.operationHints?.['POST /pets']).toEqual({
        defaults: { breed: 'x', code: 'c', password: 'p' },
        inferFromClient: ['breed', 'code', 'password', 'client_id'],
      });
    }
  });
});
