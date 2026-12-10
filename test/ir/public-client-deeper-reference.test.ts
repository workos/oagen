import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { collectReferencedNames } from '../../src/engine/generate-files.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import { collectModelTypeRefs, collectOperationTypeRefs, walkTypeRef } from '../../src/ir/types.js';
import type { ApiSpec, Field, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up F08 of #811 and #813: a body kept through its variants reached
 * the unmarked variants through a deeper reference. The run copied a union
 * component for the narrowed bodies and replaced the reference of the body
 * only. A field of a kept variant, a base, or the items of an array body
 * still named the component as written, with every variant.
 *
 * Now each body kept through its variants reads each model as its operation
 * reads it when it is the only kept operation of the document. The names of
 * the copies are the only difference.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const OMIT: PublicClientOptions = { omitFields: ['secret'] };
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
const inline = (...variants: TypeRef[]): TypeRef => ({ kind: 'union', variants });

/** A `oneOf` component over `variants`, with the mapping the parser writes for it. */
function union(name: string, variants: string[], extra: Partial<Model> = {}): Model {
  return model(name, [], {
    variants: variants.map(ref),
    compositionKind: 'oneOf',
    discriminator: { property: 'kind', mapping: Object.fromEntries(variants.map((v) => [v.toLowerCase(), v])) },
    ...extra,
  });
}

function svc(name: string, ops: Operation[]): Service {
  return { name, operations: ops };
}

/** An operation with one entry per media type; the first is the one `requestBody` is read from. */
function withBodies(entries: [string, TypeRef][]): Partial<Operation> {
  return {
    requestBody: entries[0][1],
    requestBodyContentType: entries[0][0],
    requestBodyContentTypes: entries.map(([contentType]) => contentType),
    requestBodyContents: entries.map(([contentType, type]) => ({ contentType, type })),
  };
}

/**
 * `NewPet = Dog | Cat` and `Toy = Ball | Bone`. `Dog` and `Ball` carry the
 * mark. `changes` replaces a model of that name, and adds each other model.
 */
function pets(changes: Model[] = []): Model[] {
  const models = [
    model('Dog', ['kind', 'secret'], PUBLIC),
    model('Cat', ['kind', 'secret']),
    union('NewPet', ['Dog', 'Cat']),
    model('Ball', ['kind', 'secret'], PUBLIC),
    model('Bone', ['kind', 'secret']),
    union('Toy', ['Ball', 'Bone']),
    model('Pet', ['id']),
  ];
  const byName = new Map(changes.map((m) => [m.name, m]));
  const names = new Set(models.map((m) => m.name));
  return [...models.map((m) => byName.get(m.name) ?? m), ...changes.filter((m) => !names.has(m.name))];
}

/** `Dog` with one more field. */
const dogWith = (...fields: Field[]): Model => model('Dog', ['kind', 'secret', ...fields], PUBLIC);
/** `Dog` has a field `friend: NewPet`: the document of the follow-up. */
const friends = (): Model[] => pets([dogWith(field('friend', ref('NewPet')))]);

/** Kept through `Dog`: it sends `NewPet`. */
const createPet = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/pets', { requestBody: ref('NewPet'), ...extra });
/** Kept through `Ball`: it sends `Toy`. */
const sendToy = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/toys', { requestBody: ref('Toy'), ...extra });
/** Kept through `Dog` and `Ball`: it sends `NewPet` as JSON and `Toy` as a form. */
const adoptPet = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/adoptions', {
    ...withBodies([
      [JSON_TYPE, ref('NewPet')],
      [FORM_TYPE, ref('Toy')],
    ]),
    ...extra,
  });
/** Marked as a whole: it sends `NewPet` with every variant. */
const importPet = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/pets/import', { ...PUBLIC, requestBody: ref('NewPet'), ...extra });

function api(services: Service[], models: Model[] = friends()): ApiSpec {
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

/**
 * The surface, with two checks every case must pass: the input is not
 * touched, and a second run over the result changes nothing.
 */
function narrow(
  input: ApiSpec,
  hints?: Record<string, OperationHint>,
  options: PublicClientOptions = {},
): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  const twice = toPublicClientSurface(once.spec, once.operationHints, options);
  expect(twice).toEqual(once);
  return once;
}

function show(type: TypeRef | undefined, models: Model[]): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner, models)} | null`;
  if (type.kind === 'array') return `${show(type.items, models)}[]`;
  if (type.kind === 'map') return `map of ${show(type.valueType, models)}`;
  if (type.kind === 'union') return `inline (${type.variants.map((v) => show(v, [])).join(' | ')})`;
  if (type.kind === 'model') {
    const variants = models.find((m) => m.name === type.name)?.variants;
    return variants ? `${type.name} (${variants.map((v) => show(v, [])).join(' | ')})` : type.name;
  }
  return type.kind === 'primitive' ? type.type : type.kind;
}

/** One line per kept operation: each body entry with the variants its union has. */
function bodies(spec: ApiSpec): string[] {
  return spec.services
    .flatMap((s) => s.operations)
    .map((o) => {
      const entries = o.requestBodyContents
        ? o.requestBodyContents.map((c) => `${c.contentType}: ${show(c.type, spec.models)}`).join('; ')
        : show(o.requestBody, spec.models);
      return `${o.httpMethod.toUpperCase()} ${o.path}: ${entries}`;
    });
}

/** One line for a model: its fields with their types, its variants, its bases and its mapping. */
function line(m: Model): string {
  const fields =
    m.fields.length > 0
      ? ` { ${m.fields.map((f) => (f.type.kind === 'primitive' ? f.name : `${f.name}: ${show(f.type, [])}`)).join(', ')} }`
      : '';
  const variants = m.variants ? ` = ${m.variants.map((v) => show(v, [])).join(' | ')}` : '';
  const bases = m.bases ? ` extends ${m.bases.map((b) => show(b, [])).join(', ')}` : '';
  const mapping = m.discriminator
    ? ` [${Object.entries(m.discriminator.mapping)
        .map(([value, name]) => `${value}: ${name}`)
        .join(', ')}]`
    : '';
  return `${m.name}${fields}${variants}${bases}${mapping}`;
}

/** One line per model, in order. */
const modelLines = (spec: ApiSpec): string[] => spec.models.map(line);

function find(spec: ApiSpec, name: string): Model {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
}

const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opAt = (spec: ApiSpec, key: string): Operation => {
  const found = allOps(spec).find((o) => keyOf(o) === key);
  if (!found) throw new Error(`no operation ${key}`);
  return found;
};
const isMarked = (node: { extensions?: Record<string, unknown> } | undefined): boolean =>
  node?.extensions?.['x-public-client'] === true;
const byName = (spec: ApiSpec): Map<string, Model> => new Map(spec.models.map((m) => [m.name, m]));

function bodyRefs(o: Operation): TypeRef[] {
  return [...(o.requestBody ? [o.requestBody] : []), ...(o.requestBodyContents ?? []).map((c) => c.type)];
}

function nonBodyRefs(o: Operation): TypeRef[] {
  const { requestBody: _body, requestBodyContents: _contents, ...rest } = o;
  return collectOperationTypeRefs(rest as Operation);
}

/** The models `roots` reach through fields, variants, bases and discriminator mappings. Written apart from the code under test. */
function reach(roots: TypeRef[], models: Model[]): Set<string> {
  const lookup = new Map(models.map((m) => [m.name, m]));
  const seen = new Set<string>();
  const stack: string[] = [];
  const push = (type: TypeRef): void => walkTypeRef(type, { model: (r) => stack.push(r.name) });
  roots.forEach(push);
  while (stack.length > 0) {
    const name = stack.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const m = lookup.get(name);
    if (!m) continue;
    [...collectModelTypeRefs(m), ...(m.bases ?? [])].forEach(push);
    stack.push(...Object.values(m.discriminator?.mapping ?? {}));
  }
  return seen;
}

/** The models that the request bodies of operation `key` reach, in `spec`. */
const bodyReach = (spec: ApiSpec, key: string): string[] => [...reach(bodyRefs(opAt(spec, key)), spec.models)].sort();

/**
 * Whether two lists of body entries are the same, names aside: each
 * reference leads to the same thing in the two. The same wrappers, the same
 * fields with the same types, the same bases, variants and mapping. A pair
 * of models that is under comparison is taken as equal when the walk meets
 * it again, so a model that refers to itself ends. Written apart from the
 * code under test.
 *
 * With `narrower`, a union of `a` can have a part of the variants of the
 * union of `b` at that place, in order, and a part of its mapping.
 */
function sameBodies(
  a: TypeRef[],
  modelsA: Map<string, Model>,
  b: TypeRef[],
  modelsB: Map<string, Model>,
  { omit = [], narrower = false }: { omit?: string[]; narrower?: boolean } = {},
): boolean {
  const assumed = new Set<string>();
  type Mapping = { property: string; mapping?: Record<string, string> } | undefined;
  const eqMapping = (da: Mapping, db: Mapping): boolean => {
    if (!da || !db) return da === db;
    if (da.property !== db.property) return false;
    const ea = Object.entries(da.mapping ?? {});
    const eb = Object.entries(db.mapping ?? {});
    if (!narrower)
      return ea.length === eb.length && ea.every(([value, name], i) => value === eb[i][0] && eqModel(name, eb[i][1]));
    return ea.every(([value, name]) => {
      const other = eb.find(([v]) => v === value);
      return other !== undefined && eqModel(name, other[1]);
    });
  };
  const eqList = (xs: TypeRef[] | undefined, ys: TypeRef[] | undefined): boolean => {
    if (!xs || !ys) return xs === ys;
    return xs.length === ys.length && xs.every((x, i) => eqType(x, ys[i]));
  };
  const eqVariants = (xs: TypeRef[] | undefined, ys: TypeRef[] | undefined): boolean => {
    if (!narrower) return eqList(xs, ys);
    if (!xs || !ys) return xs === ys;
    let at = 0;
    for (const x of xs) {
      let found = false;
      while (at < ys.length && !found) {
        // A trial that fails must not leave its assumptions behind.
        const before = [...assumed];
        found = eqType(x, ys[at]);
        if (!found) {
          assumed.clear();
          for (const key of before) assumed.add(key);
        }
        at += 1;
      }
      if (!found) return false;
    }
    return true;
  };
  const rest = (type: TypeRef, keys: string[]): unknown =>
    Object.fromEntries(Object.entries(type).filter(([key]) => !keys.includes(key)));
  const eqType = (x: TypeRef | undefined, y: TypeRef | undefined): boolean => {
    if (!x || !y) return x === y;
    if (x.kind === 'nullable' && y.kind === 'nullable') return eqType(x.inner, y.inner);
    if (x.kind === 'array' && y.kind === 'array') {
      return JSON.stringify(rest(x, ['items'])) === JSON.stringify(rest(y, ['items'])) && eqType(x.items, y.items);
    }
    if (x.kind === 'map' && y.kind === 'map') return eqType(x.valueType, y.valueType) && eqType(x.keyType, y.keyType);
    if (x.kind === 'union' && y.kind === 'union') {
      return (
        JSON.stringify(rest(x, ['variants', 'discriminator'])) ===
          JSON.stringify(rest(y, ['variants', 'discriminator'])) &&
        eqVariants(x.variants, y.variants) &&
        eqMapping(x.discriminator, y.discriminator)
      );
    }
    if (x.kind === 'model' && y.kind === 'model') return eqModel(x.name, y.name);
    return JSON.stringify(x) === JSON.stringify(y);
  };
  const eqModel = (na: string, nb: string): boolean => {
    const key = `${na}\n${nb}`;
    if (assumed.has(key)) return true;
    assumed.add(key);
    const ma = modelsA.get(na);
    const mb = modelsB.get(nb);
    if (!ma || !mb) return ma === mb;
    const { name: _a, fields: fieldsA, bases: basesA, variants: variantsA, discriminator: mappingA, ...restA } = ma;
    const { name: _b, fields: fieldsB, bases: basesB, variants: variantsB, discriminator: mappingB, ...restB } = mb;
    const fa = fieldsA.filter((f) => !omit.includes(f.name));
    const fb = fieldsB.filter((f) => !omit.includes(f.name));
    if (JSON.stringify(restA) !== JSON.stringify(restB) || fa.length !== fb.length) return false;
    for (let i = 0; i < fa.length; i++) {
      const { type: typeA, inheritedFrom: fromA, ...fieldA } = fa[i];
      const { type: typeB, inheritedFrom: fromB, ...fieldB } = fb[i];
      if (JSON.stringify(fieldA) !== JSON.stringify(fieldB) || !eqType(typeA, typeB) || !eqType(fromA, fromB))
        return false;
    }
    return eqList(basesA, basesB) && eqVariants(variantsA, variantsB) && eqMapping(mappingA, mappingB);
  };
  return a.length === b.length && a.every((x, i) => eqType(x, b[i]));
}

/** `spec` with operation `key` only, and with no other reader: its parameters, its response and its errors read no model. */
function alone(spec: ApiSpec, key: string): ApiSpec {
  return {
    ...spec,
    services: spec.services
      .map((s) => ({
        ...s,
        operations: s.operations
          .filter((o) => keyOf(o) === key)
          .map((o) => ({ ...o, response: STRING, errors: [], pathParams: [], queryParams: [], headerParams: [] })),
      }))
      .filter((s) => s.operations.length > 0),
  };
}

/**
 * The oracle of the follow-up, for each operation of `input` that is kept
 * through its variants: its body on the surface of `input` is its body on
 * the surface of the document with that one operation and no other reader,
 * names aside. With `narrower`, the body can have fewer variants.
 */
function operationsNotAlone(
  input: ApiSpec,
  options: PublicClientOptions = {},
  hints?: Record<string, OperationHint>,
  narrower = false,
): string[] {
  const surface = toPublicClientSurface(input, hints, options);
  const differ: string[] = [];
  for (const kept of allOps(surface.spec)) {
    if (isMarked(opAt(input, keyOf(kept)))) continue;
    const single = toPublicClientSurface(alone(input, keyOf(kept)), hints, options);
    const same = sameBodies(
      bodyRefs(kept),
      byName(surface.spec),
      bodyRefs(allOps(single.spec)[0]),
      byName(single.spec),
      {
        omit: options.omitFields,
        narrower,
      },
    );
    if (!same) differ.push(keyOf(kept));
  }
  return differ;
}

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-f08-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return parseSpec(file);
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const content = (schema: unknown, type = JSON_TYPE) => ({ content: { [type]: { schema } } });
const responses = (schema?: unknown) =>
  schema === undefined ? { 204: { description: 'ok' } } : { 200: { description: 'ok', ...content(schema) } };
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});
const MARK = { 'x-public-client': true };

/** A document with `paths` and `schemas`. */
const document = (openapi: string, paths: unknown, schemas: Record<string, unknown>) => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths,
  components: { schemas },
});

/** `POST /pets` (`createPet`), without the mark: it sends `requestBody`, and returns `response` when there is one. */
const createPetPath = (requestBody: unknown, response?: unknown, extra: Record<string, unknown> = {}) => ({
  post: { operationId: 'createPet', tags: ['Pets'], requestBody, responses: responses(response), ...extra },
});
/** `POST /pets/import` (`importPet`), with the mark. */
const importPetPath = (requestBody: unknown) => ({
  post: { operationId: 'importPet', tags: ['Pets'], ...MARK, requestBody, responses: responses() },
});

/** The schemas of the follow-up: `Dog` carries the mark and has a field `friend: NewPet`. */
const petSchemas = () => ({
  Dog: object({ breed: { type: 'string' }, friend: schemaRef('NewPet') }, MARK),
  Cat: object({ indoor: { type: 'boolean' } }),
  NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
});

// ---------------------------------------------------------------------------
// The documents of the follow-up, through the parser
// ---------------------------------------------------------------------------

// The OpenAPI version changes no result of these tests. They run for one version.
describe.each(['3.1.0'])('#f08: the documents of the follow-up, OpenAPI %s', (openapi) => {
  it('gives a variant that refers to the component a copy, when a response reads the component', async () => {
    const input = await parse(
      document(openapi, { '/pets': createPetPath(content(schemaRef('NewPet')), schemaRef('NewPet')) }, petSchemas()),
    );
    const { spec } = narrow(input);
    // Before the fix: `NewPetPublicClient = Dog`, and `Dog.friend` read `NewPet = Dog | Cat`.
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPetPublicClient (DogPublicClient)`]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { breed, friend: NewPet }",
        "DogPublicClient { breed, friend: NewPetPublicClient }",
        "Cat { indoor }",
        "NewPet = Dog | Cat",
        "NewPetPublicClient = DogPublicClient",
      ]
    `);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['DogPublicClient', 'NewPetPublicClient']);
    // The response reads the models of the document.
    for (const name of ['Dog', 'Cat', 'NewPet']) expect(find(spec, name)).toBe(find(input, name));
    expect(opAt(spec, 'POST /pets').response).toEqual(ref('NewPet'));
  });

  it('gives the same body beside an operation marked as a whole, which keeps every variant', async () => {
    const input = await parse(
      document(
        openapi,
        {
          '/pets': createPetPath(content(schemaRef('NewPet'))),
          '/pets/import': importPetPath(content(schemaRef('NewPet'))),
        },
        petSchemas(),
      ),
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient (DogPublicClient)`,
      `POST /pets/import: ${JSON_TYPE}: NewPet (Dog | Cat)`,
    ]);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['DogPublicClient', 'NewPetPublicClient']);
    expect(bodyReach(spec, 'POST /pets/import')).toEqual(['Cat', 'Dog', 'NewPet']);
    for (const name of ['Dog', 'Cat', 'NewPet']) expect(find(spec, name)).toBe(find(input, name));
  });

  it('changes the models in place when the operation is the only reader', async () => {
    const input = await parse(
      document(openapi, { '/pets': createPetPath(content(schemaRef('NewPet'))) }, petSchemas()),
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPet (Dog)`]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { breed, friend: NewPet }",
        "Cat { indoor }",
        "NewPet = Dog",
      ]
    `);
    // `Dog` names `NewPet`, and `NewPet` has `Dog` only: the same object as in the document.
    expect(find(spec, 'Dog')).toEqual(find(input, 'Dog'));
  });

  it('narrows a form body that is an array of the component too', async () => {
    const schemas = { ...petSchemas(), Dog: object({ breed: { type: 'string' } }, MARK) };
    const body = {
      content: {
        [JSON_TYPE]: { schema: schemaRef('NewPet') },
        [FORM_TYPE]: { schema: { type: 'array', items: schemaRef('NewPet') } },
      },
    };
    const input = await parse(document(openapi, { '/pets': createPetPath(body, schemaRef('NewPet')) }, schemas));
    const { spec } = narrow(input);
    // Before the fix the form body was `NewPet (Dog | Cat)[]`.
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient (Dog); ${FORM_TYPE}: NewPetPublicClient (Dog)[]`,
    ]);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['Dog', 'NewPetPublicClient']);
  });

  it('gives a variant that extends the component a copy that extends the narrowed copy', async () => {
    const schemas = {
      NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')], discriminator: { propertyName: 'kind' } },
      Dog: { allOf: [schemaRef('NewPet'), object({ kind: { type: 'string', enum: ['dog'] } })], ...MARK },
      Cat: { allOf: [schemaRef('NewPet'), object({ kind: { type: 'string', enum: ['cat'] } })] },
    };
    const input = await parse(
      document(openapi, { '/pets': createPetPath(content(schemaRef('NewPet')), schemaRef('NewPet')) }, schemas),
    );
    expect(find(input, 'Dog').bases).toEqual([ref('NewPet')]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPetPublicClient (DogPublicClient)`]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "NewPet = Dog | Cat [dog: Dog, cat: Cat]",
        "NewPetPublicClient = DogPublicClient [dog: DogPublicClient]",
        "Dog { kind: literal } extends NewPet",
        "DogPublicClient { kind: literal } extends NewPetPublicClient",
        "Cat { kind: literal } extends NewPet",
      ]
    `);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['DogPublicClient', 'NewPetPublicClient']);
  });

  it('gives a base that names the component a copy, and each inherited field follows it', async () => {
    const schemas = {
      Animal: object({ friend: schemaRef('NewPet') }),
      NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
      Dog: { allOf: [schemaRef('Animal'), object({ breed: { type: 'string' } })], ...MARK },
      Cat: { allOf: [schemaRef('Animal'), object({ indoor: { type: 'boolean' } })] },
    };
    const input = await parse(
      document(openapi, { '/pets': createPetPath(content(schemaRef('NewPet')), schemaRef('NewPet')) }, schemas),
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPetPublicClient (DogPublicClient)`]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Animal { friend: NewPet }",
        "AnimalPublicClient { friend: NewPetPublicClient }",
        "NewPet = Dog | Cat",
        "NewPetPublicClient = DogPublicClient",
        "Dog { friend: NewPet, breed } extends Animal",
        "DogPublicClient { friend: NewPetPublicClient, breed } extends AnimalPublicClient",
        "Cat { friend: NewPet, indoor } extends Animal",
      ]
    `);
    const inherited = find(spec, 'DogPublicClient').fields.find((f) => f.name === 'friend');
    expect(inherited?.type).toEqual(ref('NewPetPublicClient'));
    expect(inherited?.inheritedFrom).toEqual(ref('AnimalPublicClient'));
    expect(bodyReach(spec, 'POST /pets')).toEqual(['AnimalPublicClient', 'DogPublicClient', 'NewPetPublicClient']);
  });

  it('gives no copy with every variant to a body that sends the public variants only (omitFields)', async () => {
    const grant = (type: string, extra: Record<string, unknown> = {}) =>
      object({ client_secret: { type: 'string' }, grant_type: { type: 'string', enum: [type] } }, extra);
    const schemas = {
      Grant: {
        oneOf: [schemaRef('PasswordGrant'), schemaRef('CodeGrant')],
        discriminator: { propertyName: 'grant_type' },
      },
      CodeGrant: { allOf: [schemaRef('Grant'), grant('code')], ...MARK },
      PasswordGrant: { allOf: [schemaRef('Grant'), grant('password')] },
    };
    const paths = {
      '/token/exchange': {
        post: {
          operationId: 'exchangeToken',
          tags: ['Tokens'],
          requestBody: content(schemaRef('Grant')),
          responses: responses(schemaRef('Grant')),
        },
      },
    };
    const input = await parse(document(openapi, paths, schemas));
    const { spec } = narrow(input, undefined, { omitFields: ['client_secret'] });
    // Before the fix: `CodeGrantPublicClient extends GrantPublicClientAllVariants`, which has
    // `PasswordGrantPublicClient` as a variant.
    expect(bodies(spec)).toEqual([`POST /token/exchange: ${JSON_TYPE}: GrantPublicClient (CodeGrantPublicClient)`]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]",
        "GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]",
        "CodeGrant { client_secret, grant_type: literal } extends Grant",
        "CodeGrantPublicClient { grant_type: literal } extends GrantPublicClient",
        "PasswordGrant { client_secret, grant_type: literal } extends Grant",
      ]
    `);
    expect(bodyReach(spec, 'POST /token/exchange')).toEqual(['CodeGrantPublicClient', 'GrantPublicClient']);
    expect(spec.models.map((m) => m.name).filter((name) => name.endsWith('AllVariants'))).toEqual([]);
  });

  it('gives an emitter the copy of the variant, and no variant without the mark for the narrowed body', async () => {
    const written: string[] = [];
    const emitter: Emitter = {
      language: 'test-lang',
      generateModels: (models) => {
        written.push(...models.map(line));
        return [];
      },
      generateEnums: () => [],
      generateResources: (services) => {
        written.push(...services.flatMap((s) => s.operations).map((o) => `${keyOf(o)}: ${show(o.requestBody, [])}`));
        return [];
      },
      generateClient: () => [],
      generateErrors: () => [],
      generateTests: () => [],
      fileHeader: () => '# generated',
    };
    const doc = document(
      openapi,
      {
        '/pets': createPetPath(content(schemaRef('NewPet'))),
        '/pets/import': importPetPath(content(schemaRef('NewPet'))),
      },
      petSchemas(),
    );
    await generate(await parse(doc), emitter, {
      namespace: 'Pets',
      outputDir: '/nonexistent',
      dryRun: true,
      publicClient: true,
    });
    expect(written.sort()).toMatchInlineSnapshot(`
      [
        "Cat { indoor }",
        "Dog { breed, friend: NewPet }",
        "DogPublicClient { breed, friend: NewPetPublicClient }",
        "NewPet = Dog | Cat",
        "NewPetPublicClient = DogPublicClient",
        "POST /pets/import: NewPet",
        "POST /pets: NewPetPublicClient",
      ]
    `);
  });

  it('gives a member of a body group the type that the field of the copied variant has', async () => {
    const groups = {
      'x-mutually-exclusive-body-groups': {
        pet: { optional: false, variants: { dog: ['breed', 'friend'], cat: ['indoor'] } },
      },
    };
    const input = await parse(
      document(
        openapi,
        {
          '/pets': createPetPath(content({ oneOf: [schemaRef('Dog'), schemaRef('Cat')] }), schemaRef('NewPet'), groups),
        },
        petSchemas(),
      ),
    );
    const members = (spec: ApiSpec): string[] =>
      opAt(spec, 'POST /pets').parameterGroups![0].variants.map(
        (v) => `${v.name}: ${v.parameters.map((p) => `${p.name}: ${show(p.type, [])}`).join(', ')}`,
      );
    // The body is an inline union: it sends no component, so `Dog.friend` and the member read `NewPet` as written.
    expect(members(narrow(input).spec)).toEqual(['dog: breed: string, friend: NewPet']);

    const component = await parse(
      document(
        openapi,
        { '/pets': createPetPath(content(schemaRef('NewPet')), schemaRef('NewPet'), groups) },
        petSchemas(),
      ),
    );
    const { spec } = narrow(component);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPetPublicClient (DogPublicClient)`]);
    expect(members(spec)).toEqual(['dog: breed: string, friend: NewPetPublicClient']);
    // The member has the type of the field of the variant that the body sends.
    const friend = find(spec, 'DogPublicClient').fields.find((f) => f.name === 'friend');
    expect(opAt(spec, 'POST /pets').parameterGroups![0].variants[0].parameters[1].type).toEqual(friend?.type);
  });
});

// ---------------------------------------------------------------------------
// Each place of a deeper reference
// ---------------------------------------------------------------------------

/** A reader of `NewPet` as written, on `createPet`. */
const RETURNS = { response: ref('NewPet') };

describe('#f08: each reference that a narrowed body reaches reads the component with its public variants only', () => {
  it.each<[string, Field, string]>([
    ['the component', field('friend', ref('NewPet')), 'friend: NewPetPublicClient'],
    ['a nullable wrapper', field('friend', nullable(ref('NewPet'))), 'friend: NewPetPublicClient | null'],
    ['an array', field('friends', array(ref('NewPet'))), 'friends: NewPetPublicClient[]'],
    ['a map', field('byName', mapOf(ref('NewPet'))), 'byName: map of NewPetPublicClient'],
    ['an inline union', field('either', inline(ref('NewPet'), STRING)), 'either: inline (NewPetPublicClient | string)'],
    [
      'an array of a nullable inline union',
      field('pack', array(nullable(inline(ref('Pet'), ref('NewPet'))))),
      'pack: inline (Pet | NewPetPublicClient) | null[]',
    ],
  ])('follows a field of a kept variant whose type is %s', (_label, added, expected) => {
    const input = api([svc('Pets', [createPet(RETURNS)])], pets([dogWith(added)]));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (DogPublicClient)']);
    expect(line(find(spec, 'DogPublicClient'))).toBe(`DogPublicClient { kind, secret, ${expected} }`);
    expect(find(spec, 'Dog')).toBe(find(input, 'Dog'));
    expect(bodyReach(spec, 'POST /pets')).not.toContain('Cat');
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('copies each model between the body and the component, and no other model', () => {
    const models = pets([
      dogWith(field('home', ref('Home')), field('vet', ref('Vet'))),
      model('Home', [field('address', ref('Address')), field('pets', array(ref('NewPet')))]),
      model('Address', ['street']),
      model('Vet', ['name']),
    ]);
    const input = api([svc('Pets', [createPet(RETURNS)])], models);
    const { spec } = narrow(input);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, home: Home, vet: Vet }",
        "DogPublicClient { kind, secret, home: HomePublicClient, vet: Vet }",
        "Cat { kind, secret }",
        "NewPet = Dog | Cat [dog: Dog, cat: Cat]",
        "NewPetPublicClient = DogPublicClient [dog: DogPublicClient]",
        "Ball { kind, secret }",
        "Bone { kind, secret }",
        "Toy = Ball | Bone [ball: Ball, bone: Bone]",
        "Pet { id }",
        "Home { address: Address, pets: NewPet[] }",
        "HomePublicClient { address: Address, pets: NewPetPublicClient[] }",
        "Address { street }",
        "Vet { name }",
      ]
    `);
    // `Address` and `Vet` do not reach `NewPet`: the copies refer to the models of the document.
    expect(bodyReach(spec, 'POST /pets')).toEqual([
      'Address',
      'DogPublicClient',
      'HomePublicClient',
      'NewPetPublicClient',
      'Vet',
    ]);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('follows the discriminator mapping of a model that the body reaches', () => {
    const models = pets([
      dogWith(field('tag', ref('Tag'))),
      model('Tag', ['kind'], { discriminator: { property: 'kind', mapping: { pet: 'NewPet', toy: 'Toy' } } }),
    ]);
    const input = api([svc('Pets', [createPet(RETURNS)])], models);
    const { spec } = narrow(input);
    expect(line(find(spec, 'TagPublicClient'))).toBe('TagPublicClient { kind } [pet: NewPetPublicClient, toy: Toy]');
    expect(line(find(spec, 'DogPublicClient'))).toBe('DogPublicClient { kind, secret, tag: TagPublicClient }');
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('does not read a reference from the variant that leaves', () => {
    const models = pets([model('Cat', ['kind', 'secret', field('friend', ref('NewPet'))])]);
    const input = api([svc('Pets', [createPet(RETURNS)])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (Dog)']);
    expect(spec.models.map((m) => m.name)).toEqual([
      'Dog',
      'Cat',
      'NewPet',
      'NewPetPublicClient',
      'Ball',
      'Bone',
      'Toy',
      'Pet',
    ]);
  });

  it('keeps the mapping of each copy on its own variants', () => {
    const { spec } = narrow(api([svc('Pets', [createPet(RETURNS)])]));
    expect(modelLines(spec).filter((text) => text.includes('NewPet') || text.startsWith('Dog'))).toEqual([
      'Dog { kind, secret, friend: NewPet }',
      'DogPublicClient { kind, secret, friend: NewPetPublicClient }',
      'NewPet = Dog | Cat [dog: Dog, cat: Cat]',
      'NewPetPublicClient = DogPublicClient [dog: DogPublicClient]',
    ]);
  });

  it('puts each copy after its model', () => {
    const { spec } = narrow(api([svc('Pets', [createPet(RETURNS)])]));
    expect(spec.models.map((m) => m.name)).toEqual([
      'Dog',
      'DogPublicClient',
      'Cat',
      'NewPet',
      'NewPetPublicClient',
      'Ball',
      'Bone',
      'Toy',
      'Pet',
    ]);
  });

  it('keeps the mark and each other key of a model on its copy', () => {
    const models = pets([{ ...dogWith(field('friend', ref('NewPet'))), description: 'A dog.', deprecated: true }]);
    const { spec } = narrow(api([svc('Pets', [createPet(RETURNS)])], models));
    const copy = find(spec, 'DogPublicClient');
    expect(copy).toEqual({
      ...find(spec, 'Dog'),
      name: 'DogPublicClient',
      fields: [field('kind'), field('secret'), field('friend', ref('NewPetPublicClient'))],
    });
    expect(isMarked(copy)).toBe(true);
  });

  it.each<[string, Partial<Operation>]>([
    ['a response', { response: ref('NewPet') }],
    ['an error response', { errors: [{ statusCode: 400, type: ref('NewPet') }] }],
    ['a query parameter', { queryParams: [{ name: 'like', type: ref('NewPet'), required: false }] }],
    ['a response header', { responseHeaders: [{ name: 'X-Pet', type: ref('NewPet'), required: false }] }],
    ['a response that returns the variant alone', { response: ref('Dog') }],
    ['a response that is an array of the variant', { response: array(ref('Dog')) }],
  ])('gives the same body when the other reader is %s', (_label, reader) => {
    const input = api([svc('Pets', [createPet(reader)])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (DogPublicClient)']);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['DogPublicClient', 'NewPetPublicClient']);
    for (const name of ['Dog', 'Cat', 'NewPet']) expect(find(spec, name)).toBe(find(input, name));
  });

  it('gives the same body when the other reader is an operation marked as a whole, in each order', () => {
    for (const operations of [
      [createPet(), importPet()],
      [importPet(), createPet()],
    ]) {
      const { spec } = narrow(api([svc('Pets', operations)]));
      expect(bodies(spec).sort()).toEqual([
        'POST /pets/import: NewPet (Dog | Cat)',
        'POST /pets: NewPetPublicClient (DogPublicClient)',
      ]);
    }
    const twoServices = narrow(api([svc('Imports', [importPet()]), svc('Pets', [createPet()])]));
    expect(bodies(twoServices.spec)).toEqual([
      'POST /pets/import: NewPet (Dog | Cat)',
      'POST /pets: NewPetPublicClient (DogPublicClient)',
    ]);
  });

  it('copies a variant that only the body of an operation marked as a whole reads as written', () => {
    const input = api([svc('Pets', [createPet(), importPet({ requestBody: ref('Dog') })])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (DogPublicClient)', 'POST /pets/import: Dog']);
    // `importPet` sends `Dog`, and `Dog.friend` is `NewPet` with every variant.
    expect(bodyReach(spec, 'POST /pets/import')).toEqual(['Cat', 'Dog', 'NewPet']);
  });

  it('changes the models in place when no other reader reads them, and an operation that the surface drops is no reader', () => {
    const dropped = op('get', '/admin/pets', { response: ref('NewPet') });
    const input = api([svc('Admin', [dropped]), svc('Pets', [createPet()])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog)']);
    expect(spec.models.map((m) => m.name)).toEqual(input.models.map((m) => m.name));
    expect(find(spec, 'Dog').fields[2].type).toEqual(ref('NewPet'));
  });

  it('makes one copy of each model for two operations that send the same component', () => {
    const second = op('put', '/pets', { requestBody: nullable(ref('NewPet')) });
    const input = api([svc('Pets', [createPet(RETURNS), second])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPetPublicClient (DogPublicClient)',
      'PUT /pets: NewPetPublicClient (DogPublicClient) | null',
    ]);
    expect(spec.models.filter((m) => m.name.endsWith('PublicClient')).map((m) => m.name)).toEqual([
      'DogPublicClient',
      'NewPetPublicClient',
    ]);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('reads a variant of an inline union body through the component that another media type sends', () => {
    const both = createPet({
      ...withBodies([
        [JSON_TYPE, ref('NewPet')],
        [FORM_TYPE, inline(ref('Dog'), ref('Cat'))],
      ]),
      ...RETURNS,
    });
    const input = api([svc('Pets', [both])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient (DogPublicClient); ${FORM_TYPE}: inline (DogPublicClient)`,
    ]);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('reads a body that is not a union through the component that another media type sends', () => {
    const models = pets([model('Holder', [field('pet', ref('NewPet')), field('toys', array(ref('Toy')))])]);
    const both = createPet({
      ...withBodies([
        [JSON_TYPE, ref('NewPet')],
        [FORM_TYPE, ref('Holder')],
      ]),
      ...RETURNS,
    });
    const input = api([svc('Pets', [both, importPet({ requestBody: ref('Holder') })])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient (Dog); ${FORM_TYPE}: HolderPublicClient`,
      'POST /pets/import: Holder',
    ]);
    expect(line(find(spec, 'HolderPublicClient'))).toBe('HolderPublicClient { pet: NewPetPublicClient, toys: Toy[] }');
    expect(line(find(spec, 'Holder'))).toBe('Holder { pet: NewPet, toys: Toy[] }');
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('leaves a body that sends no component as written: an inline union, and a body that is not a union', () => {
    const models = pets([dogWith(field('friend', ref('NewPet'))), model('Holder', [field('pet', ref('NewPet'))])]);
    const inlineOnly = createPet(
      withBodies([
        [JSON_TYPE, inline(ref('Dog'), ref('Cat'))],
        [FORM_TYPE, ref('Holder')],
      ]),
    );
    const input = api([svc('Pets', [inlineOnly])], models);
    const { spec } = narrow(input);
    // No entry refers to `NewPet`, so the run does not narrow it: `Dog.friend` and `Holder.pet` read every variant.
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: inline (Dog); ${FORM_TYPE}: Holder`]);
    expect(spec.models).toEqual(input.models);
    expect(bodyReach(spec, 'POST /pets')).toContain('Cat');
  });
});

// ---------------------------------------------------------------------------
// Two operations that send different components
// ---------------------------------------------------------------------------

describe('#f08: two operations kept through their variants that send different components', () => {
  /** `Dog` has a field `toy: Toy`. `createPet` sends `NewPet`, and `sendToy` sends `Toy`. */
  const toys = (): Model[] => pets([dogWith(field('toy', ref('Toy')))]);

  it('gives each operation the body that it has alone: the first one reads the component of the second one as written', () => {
    const input = api([svc('Pets', [createPet(), sendToy()])], toys());
    const { spec } = narrow(input);
    // Before the fix the run narrowed `Toy` in place, and `Dog.toy` read `Toy (Ball)`.
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog)', 'POST /toys: ToyPublicClient (Ball)']);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, toy: Toy }",
        "Cat { kind, secret }",
        "NewPet = Dog [dog: Dog]",
        "Ball { kind, secret }",
        "Bone { kind, secret }",
        "Toy = Ball | Bone [ball: Ball, bone: Bone]",
        "ToyPublicClient = Ball [ball: Ball]",
        "Pet { id }",
      ]
    `);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['Ball', 'Bone', 'Dog', 'NewPet', 'Toy']);
    expect(bodyReach(spec, 'POST /toys')).toEqual(['Ball', 'ToyPublicClient']);
    expect(operationsNotAlone(input)).toEqual([]);
    // Alone, `createPet` reads `Toy` with every variant, and `sendToy` narrows `Toy` in place.
    expect(bodies(narrow(api([svc('Pets', [createPet()])], toys())).spec)).toEqual(['POST /pets: NewPet (Dog)']);
    expect(bodies(narrow(api([svc('Pets', [sendToy()])], toys())).spec)).toEqual(['POST /toys: Toy (Ball)']);
  });

  it('gives the same in each order of the operations and of the models', () => {
    const forward = narrow(api([svc('Pets', [createPet(), sendToy()])], toys()));
    const backward = narrow(api([svc('Pets', [sendToy(), createPet()])], toys().reverse()));
    const sorted = (spec: ApiSpec): string[] => modelLines(spec).sort();
    expect(sorted(backward.spec)).toEqual(sorted(forward.spec));
    expect(bodies(backward.spec)).toEqual(['POST /toys: ToyPublicClient (Ball)', 'POST /pets: NewPet (Dog)']);
  });

  it('narrows the two components in place when no body reaches the component of the other operation', () => {
    const input = api([svc('Pets', [createPet(), sendToy()])], pets());
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog)', 'POST /toys: Toy (Ball)']);
    expect(spec.models.map((m) => m.name)).toEqual(input.models.map((m) => m.name));
  });

  it('gives an inline union body the component of another operation as written', () => {
    const inlineBody = op('post', '/inline', { requestBody: inline(ref('Dog'), ref('Cat')) });
    const input = api([svc('Pets', [inlineBody, createPet()])]);
    const { spec } = narrow(input);
    // `POST /inline` sends no component. Its variant `Dog` reads `NewPet` with every variant, as it does alone.
    expect(bodies(spec)).toEqual(['POST /inline: inline (Dog)', 'POST /pets: NewPetPublicClient (DogPublicClient)']);
    expect(bodyReach(spec, 'POST /inline')).toEqual(['Cat', 'Dog', 'NewPet']);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['DogPublicClient', 'NewPetPublicClient']);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('narrows a component that is a marked variant of the component of another operation, for its own body only', () => {
    // `Toy` carries the mark and is a variant of `NewPet`. `createPet` keeps `Toy` as one variant, with its two variants.
    const models = pets([union('NewPet', ['Dog', 'Cat', 'Toy']), union('Toy', ['Ball', 'Bone'], PUBLIC)]);
    const input = api([svc('Pets', [createPet(), sendToy()])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog | Toy)', 'POST /toys: ToyPublicClient (Ball)']);
    expect(line(find(spec, 'Toy'))).toBe('Toy = Ball | Bone [ball: Ball, bone: Bone]');
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('gives two operations whose components share a variant the form of that variant that each has alone', () => {
    // `NewPet = Dog | Cat` and `Adoption = Dog | Bird` share `Dog`, and `Dog.friend` is `NewPet`.
    // `createPet` sends `NewPet`: its `Dog.friend` reads `NewPet` with `Dog` only. `POST /shelter` sends
    // `Adoption`, and does not send `NewPet`: its `Dog.friend` reads `NewPet` with every variant.
    const models = [...friends(), model('Bird', ['kind']), union('Adoption', ['Dog', 'Bird'])];
    const shelter = op('post', '/shelter', { requestBody: ref('Adoption') });
    const input = api([svc('Pets', [createPet(), shelter])], models);
    const { spec } = narrow(input);
    // Before the fix the run narrowed the two components in place, and `POST /shelter` read `NewPet (Dog)`.
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (DogPublicClient)', 'POST /shelter: Adoption (Dog)']);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['DogPublicClient', 'NewPetPublicClient']);
    expect(bodyReach(spec, 'POST /shelter')).toEqual(['Adoption', 'Cat', 'Dog', 'NewPet']);
    expect(operationsNotAlone(input)).toEqual([]);
    expect(bodyReach(narrow(alone(input, 'POST /shelter')).spec, 'POST /shelter')).toEqual([
      'Adoption',
      'Cat',
      'Dog',
      'NewPet',
    ]);
  });

  it('gives the two components of one operation their public variants at each reference', () => {
    const input = api([svc('Pets', [adoptPet()])], toys());
    const { spec } = narrow(input);
    // `adoptPet` sends `NewPet` and `Toy`: `Dog.toy` reads `Toy (Ball)`.
    expect(bodies(spec)).toEqual([`POST /adoptions: ${JSON_TYPE}: NewPet (Dog); ${FORM_TYPE}: Toy (Ball)`]);
    expect(bodyReach(spec, 'POST /adoptions')).toEqual(['Ball', 'Dog', 'NewPet', 'Toy']);
  });
});

// ---------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------

/** How the models refer to each other. */
const LINKS: [string, () => Model[]][] = [
  ['no reference', () => pets()],
  ['Dog.friend: NewPet', () => friends()],
  ['Dog.friends: NewPet[] | null', () => pets([dogWith(field('friends', nullable(array(ref('NewPet')))))])],
  ['Dog.byName: map of NewPet', () => pets([dogWith(field('byName', mapOf(ref('NewPet'))))])],
  ['Dog.either: inline (NewPet | string)', () => pets([dogWith(field('either', inline(ref('NewPet'), STRING)))])],
  ['Dog.toy: Toy', () => pets([dogWith(field('toy', ref('Toy')))])],
  [
    'Dog.home: Home, Home.pets: NewPet[]',
    () => pets([dogWith(field('home', ref('Home'))), model('Home', [field('pets', array(ref('NewPet'))), 'secret'])]),
  ],
  [
    'Dog and Cat extend Animal, Animal.friend: NewPet',
    () =>
      pets([
        model('Dog', ['kind', 'secret', field('friend', ref('NewPet'), { inheritedFrom: ref('Animal') })], {
          ...PUBLIC,
          bases: [ref('Animal')],
        }),
        model('Cat', ['kind', 'secret', field('friend', ref('NewPet'), { inheritedFrom: ref('Animal') })], {
          bases: [ref('Animal')],
        }),
        model('Animal', [field('friend', ref('NewPet')), 'secret']),
      ]),
  ],
  [
    'Dog and Cat extend NewPet',
    () =>
      pets([
        model('Dog', ['kind', 'secret'], { ...PUBLIC, bases: [ref('NewPet')] }),
        model('Cat', ['kind', 'secret'], { bases: [ref('NewPet')] }),
      ]),
  ],
  ['Cat.friend: NewPet', () => pets([model('Cat', ['kind', 'secret', field('friend', ref('NewPet'))])])],
  [
    'Dog.tag: Tag, Tag maps to NewPet',
    () =>
      pets([
        dogWith(field('tag', ref('Tag'))),
        model('Tag', ['kind'], { discriminator: { property: 'kind', mapping: { pet: 'NewPet' } } }),
      ]),
  ],
  [
    'Toy is a marked variant of NewPet',
    () => pets([union('NewPet', ['Dog', 'Cat', 'Toy']), union('Toy', ['Ball', 'Bone'], PUBLIC)]),
  ],
  ['Ball.owner: NewPet', () => pets([model('Ball', ['kind', 'secret', field('owner', ref('NewPet'))], PUBLIC)])],
];

/** The operations kept through their variants. */
const SENDERS: [string, () => Operation[]][] = [
  ['NewPet', () => [createPet()]],
  ['NewPet | null', () => [createPet({ requestBody: nullable(ref('NewPet')) })]],
  [
    'NewPet, and a form NewPet[]',
    () => [
      createPet(
        withBodies([
          [JSON_TYPE, ref('NewPet')],
          [FORM_TYPE, array(ref('NewPet'))],
        ]),
      ),
    ],
  ],
  [
    'NewPet, and a form inline (Dog | Cat)',
    () => [
      createPet(
        withBodies([
          [JSON_TYPE, ref('NewPet')],
          [FORM_TYPE, inline(ref('Dog'), ref('Cat'))],
        ]),
      ),
    ],
  ],
  ['inline (Dog | Cat)', () => [createPet({ requestBody: inline(ref('Dog'), ref('Cat')) })]],
  ['NewPet and Toy in one operation', () => [adoptPet()]],
  ['NewPet in one operation, Toy in another', () => [createPet(), sendToy()]],
  ['NewPet in two operations', () => [createPet(), op('put', '/pets', { requestBody: nullable(ref('NewPet')) })]],
  [
    'inline (Dog | Cat) in one operation, NewPet in another',
    () => [op('post', '/inline', { requestBody: inline(ref('Dog'), ref('Cat')) }), createPet()],
  ],
];

/** A reader as written, beside the operations kept through their variants. */
const READERS: [string, (operations: Operation[]) => Operation[]][] = [
  ['no other reader', (operations) => operations],
  [
    'a response that returns NewPet',
    (operations) => [...operations.slice(0, -1), { ...operations[operations.length - 1], response: ref('NewPet') }],
  ],
  ['an operation marked as a whole that sends NewPet', (operations) => [importPet(), ...operations]],
  [
    'an operation marked as a whole that returns Dog[] and Toy',
    (operations) => [
      ...operations,
      op('get', '/pets', { ...PUBLIC, response: array(ref('Dog')), errors: [{ statusCode: 400, type: ref('Toy') }] }),
    ],
  ],
];

const HINTS = (operations: Operation[]): Record<string, OperationHint> =>
  Object.fromEntries(
    operations.map((o) => [
      keyOf(o),
      {
        inferFromClient: ['secret', 'client_id'],
        defaults: { secret: 's', kind: 'x' },
        split: [
          { name: 'with_dog', targetVariant: 'Dog', exposedParams: ['secret', 'kind'] },
          { name: 'with_cat', targetVariant: 'Cat' },
          { name: 'with_ball', targetVariant: 'Ball', optionalParams: ['secret'] },
          { name: 'with_bone', targetVariant: 'Bone' },
        ],
      },
    ]),
  );

describe('#f08: each operation kept through its variants reaches what it reaches as the only kept operation', () => {
  const cases = LINKS.flatMap(([link, models]) =>
    SENDERS.flatMap(([sender, operations]) =>
      READERS.map(
        ([reader, withReader]) =>
          [
            `${link}; the bodies: ${sender}; ${reader}`,
            () => api([svc('Pets', withReader(operations()))], models()),
          ] as const,
      ),
    ),
  );

  it.each(cases)('%s', (_label, build) => {
    for (const options of [{}, OMIT]) {
      const input = build();
      const hints = HINTS(allOps(input));
      const { spec, operationHints } = narrow(input, hints, options);
      const out = byName(spec);

      // 1. The body is the body of the operation alone, names aside.
      expect(operationsNotAlone(input, options, hints)).toEqual([]);

      for (const kept of allOps(spec)) {
        const written = opAt(input, keyOf(kept));
        // 2. Each reader outside the bodies reads the models of the document.
        expect(nonBodyRefs(kept)).toEqual(nonBodyRefs(written));
        for (const name of reach(nonBodyRefs(written), input.models)) expect(out.get(name)).toBe(find(input, name));
        // 3. The body of an operation marked as a whole reads the models of the document.
        if (isMarked(written) && options.omitFields === undefined) {
          expect(bodyRefs(kept)).toEqual(bodyRefs(written));
          for (const name of reach(bodyRefs(written), input.models)) expect(out.get(name)).toBe(find(input, name));
        }
        // 4. Each `split` wrapper of a narrowed operation targets a variant that its body has.
        if (!isMarked(written)) {
          const variants = new Set(
            bodyRefs(kept).flatMap((entry) => {
              const inner = entry.kind === 'nullable' ? entry.inner : entry;
              const list =
                inner.kind === 'union'
                  ? inner.variants
                  : inner.kind === 'model'
                    ? (out.get(inner.name)?.variants ?? [])
                    : [];
              return list.map((v) => show(v, []));
            }),
          );
          for (const wrapper of operationHints?.[keyOf(kept)]?.split ?? [])
            expect(variants).toContain(wrapper.targetVariant);
        }
      }

      // 4b. With `omitFields`, no model that a body names has an omitted field: an entry, a variant, a base.
      if (options.omitFields) {
        for (const kept of allOps(spec)) {
          const named = new Set<string>();
          const visit = (type: TypeRef | undefined): void => {
            if (!type) return;
            if (type.kind === 'nullable') return visit(type.inner);
            if (type.kind === 'union') return type.variants.forEach(visit);
            if (type.kind !== 'model' || named.has(type.name)) return;
            named.add(type.name);
            (out.get(type.name)?.variants ?? []).forEach(visit);
            (out.get(type.name)?.bases ?? []).forEach(visit);
          };
          bodyRefs(kept).forEach(visit);
          for (const name of named) expect(out.get(name)?.fields.map((f) => f.name) ?? []).not.toContain('secret');
        }
        // 4c. A model that is not a union and its narrowed copy have the field together, or not at all,
        // when no reader outside the bodies reads the model.
        const outside = reach(
          allOps(input)
            .filter((o) => opAt(spec, keyOf(o)))
            .flatMap(nonBodyRefs),
          input.models,
        );
        const without = toPublicClientSurface(input, hints, {}).spec;
        const hasSecret = (name: string): boolean => out.get(name)?.fields.some((f) => f.name === 'secret') === true;
        for (const m of input.models) {
          const copy = `${m.name}PublicClient`;
          if (m.variants || outside.has(m.name) || !without.models.some((other) => other.name === copy)) continue;
          expect(`${m.name}: ${hasSecret(copy)}`).toBe(`${m.name}: ${hasSecret(m.name)}`);
        }
      }

      // 5. Each model of the document is there, in order, and each copy comes after the model that it has the name of.
      const names = spec.models.map((m) => m.name);
      const documentNames = new Set(input.models.map((m) => m.name));
      expect(names.filter((name) => documentNames.has(name))).toEqual(input.models.map((m) => m.name));
      names.forEach((name, index) => {
        if (documentNames.has(name)) return;
        const before = names
          .slice(0, index)
          .reverse()
          .find((n) => documentNames.has(n));
        expect(name.startsWith(`${before}PublicClient`)).toBe(true);
      });
      expect(new Set(names).size).toBe(names.length);

      // 6. The other order of the document gives the same models and the same bodies.
      const reversed = narrow(
        {
          ...input,
          services: input.services.map((s) => ({ ...s, operations: [...s.operations].reverse() })),
          models: [...input.models].reverse(),
        },
        hints,
        options,
      );
      expect(modelLines(reversed.spec).sort()).toEqual(modelLines(spec).sort());
      expect(bodies(reversed.spec).sort()).toEqual(bodies(spec).sort());
      expect(reversed.operationHints).toEqual(operationHints);
    }
  });
});

// ---------------------------------------------------------------------------
// omitFields
// ---------------------------------------------------------------------------

describe('#f08: omitFields beside the copies of a narrowed body', () => {
  it('strips the copies of the narrowed body in place', () => {
    const input = api([svc('Pets', [createPet(RETURNS)])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (DogPublicClient)']);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, friend: NewPet }",
        "DogPublicClient { kind, friend: NewPetPublicClient }",
        "Cat { kind, secret }",
        "NewPet = Dog | Cat [dog: Dog, cat: Cat]",
        "NewPetPublicClient = DogPublicClient [dog: DogPublicClient]",
        "Ball { kind, secret }",
        "Bone { kind, secret }",
        "Toy = Ball | Bone [ball: Ball, bone: Bone]",
        "Pet { id }",
      ]
    `);
    for (const name of ['Dog', 'Cat', 'NewPet']) expect(find(spec, name)).toBe(find(input, name));
  });

  it('gives a variant three models when an operation marked as a whole sends the component and a response reads it', () => {
    const input = api([svc('Pets', [createPet(RETURNS), importPet()])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPetPublicClient (DogPublicClient)',
      'POST /pets/import: NewPetPublicClientAllVariants (DogPublicClientAllVariants | CatPublicClient)',
    ]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, friend: NewPet }",
        "DogPublicClientAllVariants { kind, friend: NewPetPublicClientAllVariants }",
        "DogPublicClient { kind, friend: NewPetPublicClient }",
        "Cat { kind, secret }",
        "CatPublicClient { kind }",
        "NewPet = Dog | Cat [dog: Dog, cat: Cat]",
        "NewPetPublicClientAllVariants = DogPublicClientAllVariants | CatPublicClient [dog: DogPublicClientAllVariants, cat: CatPublicClient]",
        "NewPetPublicClient = DogPublicClient [dog: DogPublicClient]",
        "Ball { kind, secret }",
        "Bone { kind, secret }",
        "Toy = Ball | Bone [ball: Ball, bone: Bone]",
        "Pet { id }",
      ]
    `);
    // The narrowed body reaches no variant without the mark, and no model with the field.
    expect(bodyReach(spec, 'POST /pets')).toEqual(['DogPublicClient', 'NewPetPublicClient']);
    for (const name of bodyReach(spec, 'POST /pets'))
      expect(find(spec, name).fields.map((f) => f.name)).not.toContain('secret');
    // Since follow-up G01, the body that sends every variant reaches no model with the field either:
    // `DogPublicClientAllVariants.friend` refers to the copy with every variant, not to `NewPet`.
    expect(bodyReach(spec, 'POST /pets/import')).toEqual([
      'CatPublicClient',
      'DogPublicClientAllVariants',
      'NewPetPublicClientAllVariants',
    ]);
    for (const name of bodyReach(spec, 'POST /pets/import'))
      expect(find(spec, name).fields.map((f) => f.name)).not.toContain('secret');
  });

  it('gives the same names without omitFields, apart from the copies that omitFields adds', () => {
    const input = api([svc('Pets', [createPet(RETURNS), importPet()])]);
    const plain = narrow(input).spec.models.map((m) => m.name);
    const stripped = narrow(input, undefined, OMIT).spec.models.map((m) => m.name);
    expect(stripped.filter((name) => plain.includes(name))).toEqual(plain);
    expect(stripped.filter((name) => !plain.includes(name))).toEqual([
      'DogPublicClientAllVariants',
      'CatPublicClient',
      'NewPetPublicClientAllVariants',
    ]);
  });

  /** The models that still declare `secret`, in order. */
  const withSecret = (spec: ApiSpec): string[] =>
    spec.models.filter((m) => m.fields.some((f) => f.name === 'secret')).map((m) => m.name);
  /** `Dog.home` is `Home`, and `Home` declares `secret` and refers to `NewPet`. */
  const homes = (): Model[] =>
    pets([
      dogWith(field('home', ref('Home'))),
      model('Home', ['secret', field('pets', array(ref('NewPet')))]),
      model('Holder', [field('pet', ref('NewPet')), field('toys', array(ref('Toy')))]),
    ]);

  it('strips the narrowed copy of a model with the model, when another body names the model', () => {
    // `importPet` sends `Home`, so pass 3 strips `Home`. The narrowed body reaches `Home` through
    // `Dog.home`, and reads the copy `HomePublicClient`. Before pass 2 made that copy, the two bodies
    // read one stripped `Home`. The copy must not give `secret` back to the narrowed body.
    const input = api([svc('Pets', [createPet(), importPet({ requestBody: ref('Home') })])], homes());
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (DogPublicClient)', 'POST /pets/import: Home']);
    expect(line(find(spec, 'Home'))).toBe('Home { pets: NewPet[] }');
    expect(line(find(spec, 'HomePublicClient'))).toBe('HomePublicClient { pets: NewPetPublicClient[] }');
    // `Dog` is a variant of the narrowed body through its copy, so the two forms of `Dog` lose the field too.
    // Since follow-up G01, `Cat` loses it too: `importPet` reaches `Cat` through `Home.pets`.
    expect(withSecret(spec)).toEqual(['Ball', 'Bone']);
    for (const name of bodyReach(spec, 'POST /pets')) expect(withSecret(spec)).not.toContain(name);
  });

  it('strips a model with its narrowed copy, when only the narrowed body names it', () => {
    // `importPet` sends `Holder { pet: NewPet }` and reaches `Dog` through that field. The narrowed body
    // has `Dog` as a variant, through the copy `DogPublicClient`. One model `Dog` lost `secret` for the two
    // bodies before; now the two forms lose it.
    const input = api([svc('Pets', [createPet(), importPet({ requestBody: ref('Holder') })])], homes());
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (DogPublicClient)', 'POST /pets/import: Holder']);
    expect(line(find(spec, 'Dog'))).toBe('Dog { kind, home: Home }');
    expect(line(find(spec, 'DogPublicClient'))).toBe('DogPublicClient { kind, home: HomePublicClient }');
    // Since follow-up G01, each model that a body reaches loses the field. `importPet` reaches each
    // model of the document through the fields of `Holder`, and the narrowed body reaches `HomePublicClient`.
    expect(withSecret(spec)).toEqual([]);
  });

  it('keeps the field in the model for a response, and strips the copy that a body names', () => {
    const input = api([svc('Pets', [createPet(RETURNS)])], homes());
    const { spec } = narrow(input, undefined, OMIT);
    // The response reads `Dog` and `Home` with the field. The body names `DogPublicClient`, and reaches
    // `HomePublicClient` through a field. Since follow-up G01, that copy loses the field too.
    expect(withSecret(spec)).toEqual(['Dog', 'Cat', 'Ball', 'Bone', 'Home']);
    expect(line(find(spec, 'DogPublicClient'))).toBe('DogPublicClient { kind, home: HomePublicClient }');
  });

  it('strips the variants of a component that a body reads as written because another operation sends it', () => {
    // `createPet` reads `Dog.toy` as `Toy` with every variant, and `sendToy` sends `ToyPublicClient`.
    // `Toy` and its copy are one body model for pass 3, so each variant of `Toy` loses the field.
    const input = api([svc('Pets', [createPet(), sendToy()])], pets([dogWith(field('toy', ref('Toy')))]));
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog)', 'POST /toys: ToyPublicClient (Ball)']);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['Ball', 'Bone', 'Dog', 'NewPet', 'Toy']);
    expect(withSecret(spec)).toEqual(['Cat']);
  });

  it('strips a component with every variant when a body model names its copy as a variant', () => {
    // `Toy` carries the mark and is a variant of `NewPet`. `adoptPet` sends the two, and `importPet`
    // reads the two through the fields of `Holder`. The narrowed `NewPet` has `ToyPublicClient` as a
    // variant, where it had `Toy` with every variant before. So `Bone` still loses the field.
    const models = pets([
      union('NewPet', ['Dog', 'Cat', 'Toy']),
      union('Toy', ['Ball', 'Bone'], PUBLIC),
      model('Holder', [field('pet', ref('NewPet')), field('toys', array(ref('Toy')))]),
    ]);
    const input = api([svc('Pets', [adoptPet(), importPet({ requestBody: ref('Holder') })])], models);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClient (Dog | ToyPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
      'POST /pets/import: Holder',
    ]);
    // Since follow-up G01, `Cat` loses the field too: `importPet` reaches it through `Holder.pet`.
    expect(withSecret(spec)).toEqual([]);
    // Without that variant, `importPet` still reaches `Toy` with every variant through `Holder.toys`.
    // Before G01, no body model named `Toy` with every variant there, and `Bone` kept the field.
    const plain = pets([model('Holder', [field('pet', ref('NewPet')), field('toys', array(ref('Toy')))])]);
    const apart = narrow(
      api([svc('Pets', [adoptPet(), importPet({ requestBody: ref('Holder') })])], plain),
      undefined,
      OMIT,
    );
    expect(withSecret(apart.spec)).toEqual([]);
  });

  it('follows each copy with the targets of a split hint', () => {
    const input = api([svc('Pets', [createPet(RETURNS), importPet()])]);
    const hints = HINTS(allOps(input));
    const plain = narrow(input, hints);
    expect(plain.operationHints?.['POST /pets'].split?.map((s) => s.targetVariant)).toEqual(['DogPublicClient']);
    expect(plain.operationHints?.['POST /pets/import'].split?.map((s) => s.targetVariant)).toEqual([
      'Dog',
      'Cat',
      'Ball',
      'Bone',
    ]);
    const stripped = narrow(input, hints, OMIT);
    expect(stripped.operationHints?.['POST /pets'].split?.map((s) => s.targetVariant)).toEqual(['DogPublicClient']);
    expect(stripped.operationHints?.['POST /pets/import'].split?.map((s) => s.targetVariant)).toEqual([
      'DogPublicClientAllVariants',
      'CatPublicClient',
      'Ball',
      'Bone',
    ]);
  });
});

// ---------------------------------------------------------------------------
// A name that the document has
// ---------------------------------------------------------------------------

describe('#f08: the copy of a model between the body and the component needs a name that the document does not have', () => {
  it('stops when the document has a model with the name of the copy of a variant', () => {
    const models = [...friends(), model('DogPublicClient', ['taken'])];
    expect(() => toPublicClientSurface(api([svc('Pets', [createPet(RETURNS)])], models), undefined)).toThrow(
      'public-client: Dog reaches a component that one operation sends with its public variants only, and another reader reads Dog as written, and would be copied as DogPublicClient, but a model of that name already exists',
    );
  });

  it('stops when the document has an enum with that name', () => {
    const input = { ...api([svc('Pets', [createPet(RETURNS)])]), enums: [{ name: 'DogPublicClient', values: [] }] };
    expect(() => toPublicClientSurface(input, undefined)).toThrow(
      'public-client: Dog reaches a component that one operation sends with its public variants only, and another reader reads Dog as written, and would be copied as DogPublicClient, but an enum of that name already exists',
    );
  });

  it('does not stop when no other reader reads the variant: the run changes it in place', () => {
    const models = [...friends(), model('DogPublicClient', ['taken'])];
    const { spec } = narrow(api([svc('Pets', [createPet()])], models));
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog)']);
  });

  it('does not stop when the variant does not reach the component: it gets no copy', () => {
    const models = [...pets(), model('DogPublicClient', ['taken'])];
    const { spec } = narrow(api([svc('Pets', [createPet(RETURNS)])], models));
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (Dog)']);
  });

  it('stops on the second name when omitFields needs the copy of the variant as written too', () => {
    const models = [...friends(), model('DogPublicClientAllVariants', ['taken'])];
    const input = api([svc('Pets', [createPet(RETURNS), importPet()])], models);
    expect(bodies(narrow(input).spec)[0]).toBe('POST /pets: NewPetPublicClient (DogPublicClient)');
    expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrow(
      'public-client: Dog is both request and response surface and would be copied as DogPublicClientAllVariants, but a model of that name already exists',
    );
  });
});

// ---------------------------------------------------------------------------
// One model, two forms (the limit until follow-up G06)
// ---------------------------------------------------------------------------

describe('#f08: two operations that need two different forms of one model (the limit until follow-up G06)', () => {
  /** `Dog` has a field `toy: Toy`. `createPet` sends `NewPet`; `adoptPet` sends `NewPet` and `Toy`. */
  const toys = (): Model[] => pets([dogWith(field('toy', ref('Toy')))]);

  it('gives each of the two operations the form that it has alone since follow-up G06: the second form is a further copy', () => {
    const input = api([svc('Pets', [createPet(), adoptPet()])], toys());
    const { spec } = narrow(input);
    // Alone, `createPet` reads `Dog.toy` as `Toy (Ball | Bone)`, and `adoptPet` reads it as `Toy (Ball)`.
    expect(bodyReach(narrow(alone(input, 'POST /pets')).spec, 'POST /pets')).toEqual([
      'Ball',
      'Bone',
      'Dog',
      'NewPet',
      'Toy',
    ]);
    expect(bodyReach(narrow(alone(input, 'POST /adoptions')).spec, 'POST /adoptions')).toEqual([
      'Ball',
      'Dog',
      'NewPet',
      'Toy',
    ]);
    // Until G06, `NewPet` had one narrowed form, and the two read `Toy (Ball)`. Now `NewPet` has two
    // forms: the first one is in place, and the form of `adoptPet` is a further copy.
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['Ball', 'Bone', 'Dog', 'NewPet', 'Toy']);
    expect(operationsNotAlone(input)).toEqual([]);
    expect(operationsNotAlone(input, {}, undefined, true)).toEqual([]);
  });

  it('gives the two forms beside a reader as written, as copies', () => {
    const input = api([svc('Pets', [createPet({ response: ref('NewPet') }), adoptPet()])], toys());
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPetPublicClient (Dog)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, toy: Toy }",
        "DogPublicClient { kind, secret, toy: ToyPublicClient }",
        "Cat { kind, secret }",
        "NewPet = Dog | Cat [dog: Dog, cat: Cat]",
        "NewPetPublicClient = Dog [dog: Dog]",
        "NewPetPublicClientForNewPetAndToy = DogPublicClient [dog: DogPublicClient]",
        "Ball { kind, secret }",
        "Bone { kind, secret }",
        "Toy = Ball | Bone [ball: Ball, bone: Bone]",
        "ToyPublicClient = Ball [ball: Ball]",
        "Pet { id }",
      ]
    `);
    expect(operationsNotAlone(input)).toEqual([]);
    expect(operationsNotAlone(input, {}, undefined, true)).toEqual([]);
  });

  it('gives two operations whose components refer to each other one form each', () => {
    // `Dog.toy` is `Toy`, and `Ball.owner` is `NewPet`. Alone, `createPet` reads `Ball.owner` with
    // `Dog` only and `Dog.toy` with every variant; `sendToy` reads the reverse.
    const models = pets([
      dogWith(field('toy', ref('Toy'))),
      model('Ball', ['kind', 'secret', field('owner', ref('NewPet'))], PUBLIC),
    ]);
    const input = api([svc('Pets', [createPet(), sendToy()])], models);
    const { spec } = narrow(input);
    // No form narrows a part of what the other one narrows, so each form says which one it is.
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPetPublicClientForNewPet (DogPublicClientForNewPet)',
      'POST /toys: ToyPublicClientForToy (BallPublicClientForToy)',
    ]);
    expect(bodyReach(spec, 'POST /pets')).toEqual([
      'BallPublicClientForNewPet',
      'Bone',
      'DogPublicClientForNewPet',
      'NewPetPublicClientForNewPet',
      'ToyPublicClientForNewPet',
    ]);
    expect(bodyReach(spec, 'POST /toys')).toEqual([
      'BallPublicClientForToy',
      'Cat',
      'DogPublicClientForToy',
      'NewPetPublicClientForToy',
      'ToyPublicClientForToy',
    ]);
    expect(operationsNotAlone(input)).toEqual([]);
    expect(operationsNotAlone(input, {}, undefined, true)).toEqual([]);
  });

  it('gives a third operation that reads a model of the two the form that it has alone', () => {
    // `POST /others` sends `NewPet` and `Other`. Alone, it reads `Dog.toy` with every variant of `Toy`,
    // as `createPet` does. So the two share the first form of `NewPet`, and `adoptPet` has the further copy.
    const models = pets([
      dogWith(field('toy', ref('Toy'))),
      model('Bird', ['kind'], PUBLIC),
      model('Fish', ['kind']),
      union('Other', ['Bird', 'Fish']),
    ]);
    const third = op('post', '/others', {
      ...withBodies([
        [JSON_TYPE, ref('NewPet')],
        [FORM_TYPE, ref('Other')],
      ]),
    });
    const input = api([svc('Pets', [createPet(), adoptPet(), third])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)[2]).toBe(`POST /others: ${JSON_TYPE}: NewPet (Dog); ${FORM_TYPE}: Other (Bird)`);
    expect(bodyReach(spec, 'POST /others')).toEqual(['Ball', 'Bird', 'Bone', 'Dog', 'NewPet', 'Other', 'Toy']);
    expect(operationsNotAlone(input)).toEqual([]);
    expect(operationsNotAlone(input, {}, undefined, true)).toEqual([]);
    // The order of the operations does not change that.
    const reversed = narrow(api([svc('Pets', [third, adoptPet(), createPet()])], models));
    expect(modelLines(reversed.spec)).toEqual(modelLines(spec));
  });

  it('gives an operation that reads none of the models that the two change the body that it has alone', () => {
    const models = pets([
      dogWith(field('toy', ref('Toy'))),
      model('Bird', ['kind'], PUBLIC),
      model('Fish', ['kind']),
      union('Other', ['Bird', 'Fish']),
    ]);
    const third = op('post', '/others', { requestBody: ref('Other') });
    const input = api([svc('Pets', [createPet(), adoptPet(), third])], models);
    expect(operationsNotAlone(input)).toEqual([]);
    expect(bodies(narrow(input).spec)[2]).toBe('POST /others: Other (Bird)');
  });

  it('gives the same in each order of the operations and of the models', () => {
    const forward = narrow(api([svc('Pets', [createPet(), adoptPet()])], toys()));
    const backward = narrow(api([svc('Pets', [adoptPet(), createPet()])], toys().reverse()));
    expect(modelLines(backward.spec).sort()).toEqual(modelLines(forward.spec).sort());
    expect(bodies(backward.spec).sort()).toEqual(bodies(forward.spec).sort());
  });
});

// ---------------------------------------------------------------------------
// What does not change
// ---------------------------------------------------------------------------

describe('#f08: what does not change', () => {
  it('copies a component of which each variant carries the mark, and no variant of it', () => {
    // No variant leaves, so the copy has the content of the component, and `Dog.friend` keeps the name `NewPet`.
    const models = pets([dogWith(field('friend', ref('NewPet'))), model('Cat', ['kind', 'secret'], PUBLIC)]);
    const input = api([svc('Pets', [createPet(RETURNS)])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient (Dog | Cat)']);
    expect(spec.models.filter((m) => m.name.endsWith('PublicClient')).map(line)).toEqual([
      'NewPetPublicClient = Dog | Cat [dog: Dog, cat: Cat]',
    ]);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('makes no copy of such a component for a body of another operation that reaches it', () => {
    // `sendToy` reads `Ball.owner: NewPet`. `NewPet` loses no variant, so the two bodies read one model.
    const models = pets([
      model('Cat', ['kind', 'secret'], PUBLIC),
      model('Ball', ['kind', 'secret', field('owner', ref('NewPet'))], PUBLIC),
    ]);
    const input = api([svc('Pets', [createPet(), sendToy()])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog | Cat)', 'POST /toys: Toy (Ball)']);
    expect(spec.models.map((m) => m.name)).toEqual(input.models.map((m) => m.name));
  });

  it('gives the engine the copies and their models, and prunes a variant that no kept operation reaches', () => {
    const { spec } = narrow(api([svc('Pets', [createPet()])]));
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect([...reachable.models].sort()).toEqual(['Dog', 'NewPet']);
    const copied = narrow(api([svc('Pets', [createPet(RETURNS)])]));
    const withCopies = collectReferencedNames(copied.spec.services, copied.spec.models, {
      preserveAllDiscriminated: false,
    });
    expect([...withCopies.models].sort()).toEqual(['Cat', 'Dog', 'DogPublicClient', 'NewPet', 'NewPetPublicClient']);
  });

  it('follows a field in pass 3 since follow-up G01: a model behind a field of a variant loses the omitted field', () => {
    // `POST /inline` sends no component, so it reads `Dog.toy` as `Toy` with every variant, as it does
    // alone (`sendToy` narrows `Toy` for its own body only). It thus reaches `Bone`, and `Cat` through
    // `Bone.owner`. Pass 3 strips each model that a body reaches, so `Cat` loses `secret` too. Before
    // G01, pass 3 did not follow the field `owner`, and `Cat` kept `secret`.
    const models = pets([
      dogWith(field('toy', ref('Toy'))),
      model('Bone', ['kind', 'secret', field('owner', ref('NewPet'))]),
    ]);
    const inlineBody = op('post', '/inline', { requestBody: inline(ref('Dog'), ref('Cat')) });
    const input = api([svc('Pets', [inlineBody, sendToy()])], models);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(['POST /inline: inline (Dog)', 'POST /toys: ToyPublicClient (Ball)']);
    expect(bodyReach(spec, 'POST /inline')).toEqual(['Ball', 'Bone', 'Cat', 'Dog', 'NewPet', 'Toy']);
    expect(spec.models.filter((m) => m.fields.some((f) => f.name === 'secret')).map((m) => m.name)).toEqual([]);
    // The operation alone reaches the same models, and each of them loses the field there too.
    const single = narrow(alone(input, 'POST /inline'), undefined, OMIT);
    expect(bodyReach(single.spec, 'POST /inline')).toEqual(['Ball', 'Bone', 'Cat', 'Dog', 'NewPet', 'Toy']);
    expect(single.spec.models.filter((m) => m.fields.some((f) => f.name === 'secret')).map((m) => m.name)).toEqual([]);
  });

  it('narrows the own fields of a union component with inline variants, and the defaults of a hint, since follow-up G03', async () => {
    // Two findings of the second batch (#820, #822). The body alone has the same values, so the rule
    // of F08 did not reach them. The document with the unmarked variant deleted by hand shows them:
    // `NewPet` has the field `breed` only there. Before G03 the run left `indoor` in the fields of
    // `NewPet` and in the hint.
    const doc = document(
      '3.1.0',
      { '/pets': createPetPath(content(schemaRef('NewPet'))) },
      { NewPet: { oneOf: [object({ breed: { type: 'string' } }, MARK), object({ indoor: { type: 'boolean' } })] } },
    );
    const input = await parse(doc);
    const hints = { 'POST /pets': { defaults: { indoor: true }, inferFromClient: ['indoor'] } };
    const { spec, operationHints } = narrow(input, hints);
    const narrowed = find(spec, 'NewPet');
    expect(narrowed.variants).toHaveLength(1);
    expect(narrowed.fields.map((f) => f.name)).toEqual(['breed']);
    expect(operationHints).toEqual({ 'POST /pets': { defaults: {}, inferFromClient: [] } });
  });
});
