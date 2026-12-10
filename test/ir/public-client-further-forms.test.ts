import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { collectReferencedNames } from '../../src/engine/generate-files.js';
import { hintableModels } from '../../src/engine/prepare-generation.js';
import { collectModelTypeRefs, collectOperationTypeRefs, walkTypeRef } from '../../src/ir/types.js';
import type { ApiSpec, Field, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up G06 of #824: a model had one narrowed form, because it had one
 * copy name. Two operations kept through their variants can need two
 * different forms of one model. The run then read the models of the two
 * together, and a body had fewer variants than its operation has alone.
 *
 * Now each form of a model is a model of its own. The first form is the
 * form of #824: in place, or `<Name>PublicClient`. It is the form that
 * narrows a part of what each other form narrows. Each further form is a
 * copy named `<Name>PublicClientFor<A>And<B>`: `<A>` and `<B>` are the
 * components that the form reads with their public variants only. So each
 * body is the body that its operation has alone.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const MULTIPART_TYPE = 'multipart/form-data';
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

/** `Dog` with more fields. */
const dogWith = (...fields: Field[]): Model => model('Dog', ['kind', 'secret', ...fields], PUBLIC);
/** `Ball` with more fields. */
const ballWith = (...fields: Field[]): Model => model('Ball', ['kind', 'secret', ...fields], PUBLIC);
/** `Dog` has a field `toy: Toy`: the document of the follow-up. */
const toys = (): Model[] => pets([dogWith(field('toy', ref('Toy')))]);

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

function api(services: Service[], models: Model[] = toys()): ApiSpec {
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

/** One line for a model: its fields with their types, its variants and its bases. */
function line(m: Model): string {
  const fields =
    m.fields.length > 0
      ? ` { ${m.fields.map((f) => (f.type.kind === 'primitive' ? f.name : `${f.name}: ${show(f.type, [])}`)).join(', ')} }`
      : '';
  const variants = m.variants ? ` = ${m.variants.map((v) => show(v, [])).join(' | ')}` : '';
  const bases = m.bases ? ` extends ${m.bases.map((b) => show(b, [])).join(', ')}` : '';
  return `${m.name}${fields}${variants}${bases}`;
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
/** The names of the further copies of a surface, in order. */
const furtherNames = (spec: ApiSpec): string[] =>
  spec.models.map((m) => m.name).filter((name) => name.includes('PublicClientFor'));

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
 * it again, so a model that refers to itself ends. `omit` names the fields
 * that the comparison does not read. Written apart from the code under
 * test.
 */
function sameBodies(
  a: TypeRef[],
  modelsA: Map<string, Model>,
  b: TypeRef[],
  modelsB: Map<string, Model>,
  omit: string[] = [],
): boolean {
  const assumed = new Set<string>();
  type Mapping = { property: string; mapping?: Record<string, string> } | undefined;
  const eqMapping = (da: Mapping, db: Mapping): boolean => {
    if (!da || !db) return da === db;
    if (da.property !== db.property) return false;
    const ea = Object.entries(da.mapping ?? {});
    const eb = Object.entries(db.mapping ?? {});
    return ea.length === eb.length && ea.every(([value, name], i) => value === eb[i][0] && eqModel(name, eb[i][1]));
  };
  const eqList = (xs: TypeRef[] | undefined, ys: TypeRef[] | undefined): boolean => {
    if (!xs || !ys) return xs === ys;
    return xs.length === ys.length && xs.every((x, i) => eqType(x, ys[i]));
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
        eqList(x.variants, y.variants) &&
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
    return eqList(basesA, basesB) && eqList(variantsA, variantsB) && eqMapping(mappingA, mappingB);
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
 * names aside. The result holds each operation of which the body differs.
 */
function operationsNotAlone(
  input: ApiSpec,
  options: PublicClientOptions = {},
  hints?: Record<string, OperationHint>,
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
      options.omitFields,
    );
    if (!same) differ.push(keyOf(kept));
  }
  return differ;
}

/**
 * Whether two operations kept through their variants need two different
 * forms of one model of `input`. It is read from the surface of each
 * operation alone, where each form is in place and has the name of its
 * model:
 *
 * - two operations change one model, each in another way; or
 * - one operation sends a union component that loses no variant, and
 *   another operation changes that component. The first one then reads
 *   the component as written: the model, or a copy with its content.
 *
 * A surface has a further copy only for such a document. Written apart
 * from the code under test.
 */
function needsTwoForms(input: ApiSpec): boolean {
  const written = byName(input);
  const singles = allOps(input)
    .filter((o) => !isMarked(o))
    .flatMap((o) => {
      const surface = toPublicClientSurface(alone(input, keyOf(o)), undefined);
      const kept = allOps(surface.spec)[0];
      if (!kept) return [];
      const sent = bodyRefs(kept).flatMap((entry) => {
        const inner = entry.kind === 'nullable' ? entry.inner : entry;
        return inner.kind === 'model' && written.get(inner.name)?.variants ? [inner.name] : [];
      });
      return [{ models: byName(surface.spec), reached: reach(bodyRefs(kept), surface.spec.models), sent }];
    });
  const one = (name: string): TypeRef[] => [ref(name)];
  for (const a of singles) {
    for (const b of singles) {
      if (a === b) continue;
      for (const name of a.reached) {
        if (!b.reached.has(name) || !written.has(name)) continue;
        const changedA = !sameBodies(one(name), a.models, one(name), written);
        const changedB = !sameBodies(one(name), b.models, one(name), written);
        if (changedA && changedB && !sameBodies(one(name), a.models, one(name), b.models)) return true;
        if (!changedA && changedB && a.sent.includes(name)) return true;
      }
    }
  }
  return false;
}

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-g06-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return parseSpec(file);
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});
const MARK = { 'x-public-client': true };

/** A `POST` without the mark. It sends `schemas`, one for each media type, and returns `response` when there is one. */
const post = (
  operationId: string,
  schemas: Record<string, unknown>,
  response?: unknown,
  extra: Record<string, unknown> = {},
) => ({
  post: {
    operationId,
    tags: ['Pets'],
    requestBody: {
      content: Object.fromEntries(Object.entries(schemas).map(([type, schema]) => [type, { schema }])),
    },
    responses:
      response === undefined
        ? { 204: { description: 'ok' } }
        : { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: response } } } },
    ...extra,
  },
});

/**
 * The document of the follow-up. `createPet` sends `NewPet`. `adoptPet`
 * sends `NewPet` as JSON and `Toy` as a form. `Dog` has a field `toy: Toy`.
 */
const followUpDocument = (openapi: string, response?: unknown, extra: Record<string, unknown> = {}) => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets': post('createPet', { [JSON_TYPE]: schemaRef('NewPet') }, response, extra),
    '/adoptions': post(
      'adoptPet',
      { [JSON_TYPE]: schemaRef('NewPet'), [FORM_TYPE]: schemaRef('Toy') },
      undefined,
      extra,
    ),
  },
  components: {
    schemas: {
      Dog: object({ breed: { type: 'string' }, toy: schemaRef('Toy') }, MARK),
      Cat: object({ indoor: { type: 'boolean' } }),
      NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
      Ball: object({ size: { type: 'integer' } }, MARK),
      Bone: object({ length: { type: 'integer' } }),
      Toy: { oneOf: [schemaRef('Ball'), schemaRef('Bone')] },
    },
  },
});

// ---------------------------------------------------------------------------
// The documents of the follow-up, through the parser
// ---------------------------------------------------------------------------

// The OpenAPI version changes no result of these tests. They run for one version.
describe.each(['3.1.0'])('#g06: the document of the follow-up, OpenAPI %s', (openapi) => {
  it('gives each of the two operations the body that it has alone', async () => {
    const input = await parse(followUpDocument(openapi));
    const { spec } = narrow(input);
    // Before the fix the two read the models together: `POST /pets` had `NewPet (Dog)` with `Dog.toy: Toy (Ball)`.
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPet (Dog)`,
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { breed, toy: Toy }",
        "DogPublicClient { breed, toy: ToyPublicClient }",
        "Cat { indoor }",
        "NewPet = Dog",
        "NewPetPublicClientForNewPetAndToy = DogPublicClient",
        "Ball { size }",
        "Bone { length }",
        "Toy = Ball | Bone",
        "ToyPublicClient = Ball",
      ]
    `);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['Ball', 'Bone', 'Dog', 'NewPet', 'Toy']);
    expect(bodyReach(spec, 'POST /adoptions')).toEqual([
      'Ball',
      'DogPublicClient',
      'NewPetPublicClientForNewPetAndToy',
      'ToyPublicClient',
    ]);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('gives the two forms as copies when a response reads the component', async () => {
    const input = await parse(followUpDocument(openapi, schemaRef('NewPet')));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient (Dog)`,
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { breed, toy: Toy }",
        "DogPublicClient { breed, toy: ToyPublicClient }",
        "Cat { indoor }",
        "NewPet = Dog | Cat",
        "NewPetPublicClient = Dog",
        "NewPetPublicClientForNewPetAndToy = DogPublicClient",
        "Ball { size }",
        "Bone { length }",
        "Toy = Ball | Bone",
        "ToyPublicClient = Ball",
      ]
    `);
    // The response reads the models of the document.
    for (const name of ['Dog', 'Cat', 'NewPet', 'Ball', 'Bone', 'Toy'])
      expect(find(spec, name)).toBe(find(input, name));
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('gives a member of a body group the type of the field of the form that its operation reads', async () => {
    const groups = {
      'x-mutually-exclusive-body-groups': {
        pet: { optional: false, variants: { dog: ['breed', 'toy'], cat: ['indoor'] } },
      },
    };
    const input = await parse(followUpDocument(openapi, undefined, groups));
    const { spec } = narrow(input);
    const members = (key: string): string[] =>
      opAt(spec, key).parameterGroups![0].variants.map(
        (v) => `${v.name}: ${v.parameters.map((p) => `${p.name}: ${show(p.type, [])}`).join(', ')}`,
      );
    // `createPet` reads `Dog.toy` with every variant of `Toy`, and `adoptPet` reads it with `Ball` only.
    expect(members('POST /pets')).toEqual(['dog: breed: string, toy: Toy']);
    expect(members('POST /adoptions')).toEqual(['dog: breed: string, toy: ToyPublicClient']);
    const toy = (name: string): TypeRef | undefined => find(spec, name).fields.find((f) => f.name === 'toy')?.type;
    expect(opAt(spec, 'POST /pets').parameterGroups![0].variants[0].parameters[1].type).toEqual(toy('Dog'));
    expect(opAt(spec, 'POST /adoptions').parameterGroups![0].variants[0].parameters[1].type).toEqual(
      toy('DogPublicClient'),
    );
  });
});

// ---------------------------------------------------------------------------
// Two forms of one model
// ---------------------------------------------------------------------------

describe('#g06: two operations that need two forms of one model each get the body that they have alone', () => {
  it('keeps the first form in place, and gives the operation that sends more components a further copy', () => {
    const input = api([svc('Pets', [createPet(), adoptPet()])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, toy: Toy }",
        "DogPublicClient { kind, secret, toy: ToyPublicClient }",
        "Cat { kind, secret }",
        "NewPet = Dog",
        "NewPetPublicClientForNewPetAndToy = DogPublicClient",
        "Ball { kind, secret }",
        "Bone { kind, secret }",
        "Toy = Ball | Bone",
        "ToyPublicClient = Ball",
        "Pet { id }",
      ]
    `);
    // Each operation reaches what it reaches alone: `createPet` reads `Dog.toy` with every variant of `Toy`.
    expect(bodyReach(spec, 'POST /pets')).toEqual(['Ball', 'Bone', 'Dog', 'NewPet', 'Toy']);
    expect(bodyReach(narrow(alone(input, 'POST /pets')).spec, 'POST /pets')).toEqual([
      'Ball',
      'Bone',
      'Dog',
      'NewPet',
      'Toy',
    ]);
    expect(bodyReach(spec, 'POST /adoptions')).toEqual([
      'Ball',
      'DogPublicClient',
      'NewPetPublicClientForNewPetAndToy',
      'ToyPublicClient',
    ]);
    expect(bodyReach(narrow(alone(input, 'POST /adoptions')).spec, 'POST /adoptions')).toEqual([
      'Ball',
      'Dog',
      'NewPet',
      'Toy',
    ]);
    expect(needsTwoForms(input)).toBe(true);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('gives the two forms as copies beside a reader as written', () => {
    const input = api([svc('Pets', [createPet({ response: ref('NewPet') }), adoptPet()])]);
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
        "NewPet = Dog | Cat",
        "NewPetPublicClient = Dog",
        "NewPetPublicClientForNewPetAndToy = DogPublicClient",
        "Ball { kind, secret }",
        "Bone { kind, secret }",
        "Toy = Ball | Bone",
        "ToyPublicClient = Ball",
        "Pet { id }",
      ]
    `);
    for (const name of ['Dog', 'Cat', 'NewPet', 'Ball', 'Bone', 'Toy'])
      expect(find(spec, name)).toBe(find(input, name));
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('gives the same forms beside an operation marked as a whole, which keeps every variant', () => {
    const input = api([svc('Pets', [importPet(), createPet(), adoptPet()])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      'POST /pets/import: NewPet (Dog | Cat)',
      'POST /pets: NewPetPublicClient (Dog)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    expect(bodyReach(spec, 'POST /pets/import')).toEqual(['Ball', 'Bone', 'Cat', 'Dog', 'NewPet', 'Toy']);
    for (const name of ['Dog', 'Cat', 'NewPet', 'Ball', 'Bone', 'Toy'])
      expect(find(spec, name)).toBe(find(input, name));
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('gives two operations whose components refer to each other one form each, and no form the plain name', () => {
    // `Dog.toy` is `Toy`, and `Ball.owner` is `NewPet`. Alone, `createPet` reads `Ball.owner` with `Dog`
    // only and `Dog.toy` with every variant, and `sendToy` reads the reverse. Each model that the two
    // reach has two forms, one for `NewPet` and one for `Toy`. No form narrows a part of what the other
    // one narrows, so no form is the first form: each form is a copy, and the models stay as written.
    const models = pets([dogWith(field('toy', ref('Toy'))), ballWith(field('owner', ref('NewPet')))]);
    const input = api([svc('Pets', [createPet(), sendToy()])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPetPublicClientForNewPet (DogPublicClientForNewPet)',
      'POST /toys: ToyPublicClientForToy (BallPublicClientForToy)',
    ]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, toy: Toy }",
        "DogPublicClientForNewPet { kind, secret, toy: ToyPublicClientForNewPet }",
        "DogPublicClientForToy { kind, secret, toy: ToyPublicClientForToy }",
        "Cat { kind, secret }",
        "NewPet = Dog | Cat",
        "NewPetPublicClientForNewPet = DogPublicClientForNewPet",
        "NewPetPublicClientForToy = DogPublicClientForToy | Cat",
        "Ball { kind, secret, owner: NewPet }",
        "BallPublicClientForNewPet { kind, secret, owner: NewPetPublicClientForNewPet }",
        "BallPublicClientForToy { kind, secret, owner: NewPetPublicClientForToy }",
        "Bone { kind, secret }",
        "Toy = Ball | Bone",
        "ToyPublicClientForNewPet = BallPublicClientForNewPet | Bone",
        "ToyPublicClientForToy = BallPublicClientForToy",
        "Pet { id }",
      ]
    `);
    for (const m of input.models) expect(find(spec, m.name)).toBe(m);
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
  });

  it('gives a third operation the form that it has alone, in each order of the operations', () => {
    // `POST /others` sends `NewPet` and `Other`. It reads `Dog.toy` with every variant of `Toy`, as
    // `createPet` does, so the two share the first form of `NewPet`.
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
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
      `POST /others: ${JSON_TYPE}: NewPet (Dog); ${FORM_TYPE}: Other (Bird)`,
    ]);
    expect(bodyReach(spec, 'POST /others')).toEqual(['Ball', 'Bird', 'Bone', 'Dog', 'NewPet', 'Other', 'Toy']);
    expect(operationsNotAlone(input)).toEqual([]);
    const reversed = narrow(api([svc('Pets', [third, adoptPet(), createPet()])], models));
    expect(modelLines(reversed.spec)).toEqual(modelLines(spec));
  });

  it('gives one model a copy for each further form, in the order of the forms', () => {
    // `Dog` has a field `toy: Toy` and a field `other: Other`. Four operations send `NewPet`: alone, with
    // `Toy`, with `Other`, and with the two. So `NewPet` has four forms, and `Dog` has three forms and
    // the body of `createPet`, which reads `Dog` as written.
    const models = pets([
      dogWith(field('toy', ref('Toy')), field('other', ref('Other'))),
      model('Bird', ['kind'], PUBLIC),
      model('Fish', ['kind']),
      union('Other', ['Bird', 'Fish']),
    ]);
    const sends = (p: string, ...components: [string, string][]): Operation =>
      op('post', p, withBodies(components.map(([type, name]) => [type, ref(name)])));
    const input = api(
      [
        svc('Pets', [
          sends('/all', [JSON_TYPE, 'NewPet'], [FORM_TYPE, 'Toy'], [MULTIPART_TYPE, 'Other']),
          sends('/others', [JSON_TYPE, 'NewPet'], [FORM_TYPE, 'Other']),
          adoptPet(),
          createPet(),
        ]),
      ],
      models,
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      `POST /all: ${JSON_TYPE}: NewPetPublicClientForNewPetAndOtherAndToy (DogPublicClientForOtherAndToy); ${FORM_TYPE}: ToyPublicClient (Ball); ${MULTIPART_TYPE}: OtherPublicClient (Bird)`,
      `POST /others: ${JSON_TYPE}: NewPetPublicClientForNewPetAndOther (DogPublicClientForOther); ${FORM_TYPE}: OtherPublicClient (Bird)`,
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClientForToy); ${FORM_TYPE}: ToyPublicClient (Ball)`,
      'POST /pets: NewPet (Dog)',
    ]);
    // The form of `createPet` narrows `NewPet` only, and each other form of `NewPet` narrows `NewPet` too:
    // it is the first form, in place. The forms of `Dog` for `Other` and for `Toy` have no such form.
    // The copies of a model come in one order: fewer components first, and then the order of the names.
    expect(
      spec.models.map((m) => m.name).filter((name) => name.startsWith('NewPet') || name.startsWith('Dog')),
    ).toEqual([
      'Dog',
      'DogPublicClientForOther',
      'DogPublicClientForToy',
      'DogPublicClientForOtherAndToy',
      'NewPet',
      'NewPetPublicClientForNewPetAndOther',
      'NewPetPublicClientForNewPetAndToy',
      'NewPetPublicClientForNewPetAndOtherAndToy',
    ]);
    expect(line(find(spec, 'Dog'))).toBe('Dog { kind, secret, toy: Toy, other: Other }');
    expect(line(find(spec, 'DogPublicClientForOther'))).toBe(
      'DogPublicClientForOther { kind, secret, toy: Toy, other: OtherPublicClient }',
    );
    expect(line(find(spec, 'DogPublicClientForToy'))).toBe(
      'DogPublicClientForToy { kind, secret, toy: ToyPublicClient, other: Other }',
    );
    expect(line(find(spec, 'DogPublicClientForOtherAndToy'))).toBe(
      'DogPublicClientForOtherAndToy { kind, secret, toy: ToyPublicClient, other: OtherPublicClient }',
    );
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('gives each form a name with its components when no form narrows a part of what each other form narrows', () => {
    // `Den` has a field of each component. `createPet` reads `Den` with `NewPet (Dog)`, and `sendToy`
    // reads it with `Toy (Ball)`. The name `DenPublicClient` for one of the two would come from the
    // order of two names, so each of the two forms says which one it is. A response reads `Den`.
    const models = pets([
      dogWith(field('home', ref('Den'))),
      ballWith(field('home', ref('Den'))),
      model('Den', [field('pet', ref('NewPet')), field('toy', ref('Toy'))]),
    ]);
    const input = api([svc('Pets', [createPet({ response: ref('Den') }), sendToy()])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPetPublicClientForNewPet (DogPublicClientForNewPet)',
      'POST /toys: ToyPublicClientForToy (BallPublicClientForToy)',
    ]);
    expect(spec.models.filter((m) => m.name.startsWith('Den')).map(line)).toEqual([
      'Den { pet: NewPet, toy: Toy }',
      'DenPublicClientForNewPet { pet: NewPetPublicClientForNewPet, toy: ToyPublicClientForNewPet }',
      'DenPublicClientForToy { pet: NewPetPublicClientForToy, toy: ToyPublicClientForToy }',
    ]);
    // In the form for `NewPet`, `Toy` has every variant, and its variant `Ball` reads the narrowed `Den`.
    expect(line(find(spec, 'ToyPublicClientForNewPet'))).toBe(
      'ToyPublicClientForNewPet = BallPublicClientForNewPet | Bone',
    );
    expect(line(find(spec, 'NewPetPublicClientForToy'))).toBe('NewPetPublicClientForToy = DogPublicClientForToy | Cat');
    // No model has the plain name of a copy, and the response reads the models of the document.
    expect(spec.models.filter((m) => m.name.endsWith('PublicClient'))).toEqual([]);
    for (const m of input.models) expect(find(spec, m.name)).toBe(m);
    expect(operationsNotAlone(input)).toEqual([]);
    // The same names in the other order of the document.
    const reversed = narrow(
      api([svc('Pets', [sendToy(), createPet({ response: ref('Den') })])], [...models].reverse()),
    );
    expect(modelLines(reversed.spec).sort()).toEqual(modelLines(spec).sort());
  });

  it('does not change an operation that reads none of those models', () => {
    const models = pets([
      dogWith(field('toy', ref('Toy'))),
      model('Bird', ['kind'], PUBLIC),
      model('Fish', ['kind']),
      union('Other', ['Bird', 'Fish']),
    ]);
    const third = op('post', '/others', { requestBody: ref('Other') });
    const input = api([svc('Pets', [createPet(), adoptPet(), third])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)[2]).toBe('POST /others: Other (Bird)');
    expect(spec.models.filter((m) => m.name.startsWith('Other')).map((m) => m.name)).toEqual(['Other']);
    expect(operationsNotAlone(input)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A component that loses no variant
// ---------------------------------------------------------------------------

describe('#g06: a component that loses no variant, beside an operation that changes it', () => {
  /** `A = X`, and `X` carries the mark. `X.b` is `B = W | Z`, and `W.a` is `A`. Only `W` carries the mark. */
  const rings = (): Model[] => [
    model('X', [field('b', ref('B'))], PUBLIC),
    union('A', ['X']),
    model('W', [field('a', ref('A'))], PUBLIC),
    model('Z', ['kind']),
    union('B', ['W', 'Z']),
  ];
  const sendA = (extra: Partial<Operation> = {}): Operation => op('post', '/a', { requestBody: ref('A'), ...extra });
  const sendB = (): Operation => op('post', '/b', { requestBody: ref('B') });

  it('reads the component as written for the operation that sends it, and copies it for the other one', () => {
    // `POST /a` sends `A`, which loses no variant: it reads `X.b` with every variant of `B`. `POST /b`
    // sends `B` with `W` only, and reaches `A` through `W.a`. Before the fix the two read `B (W)`.
    const input = api([svc('Rings', [sendA(), sendB()])], rings());
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /a: A (X)', 'POST /b: BPublicClient (WPublicClient)']);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "X { b: B }",
        "XPublicClient { b: BPublicClient }",
        "A = X",
        "APublicClient = XPublicClient",
        "W { a: A }",
        "WPublicClient { a: APublicClient }",
        "Z { kind }",
        "B = W | Z",
        "BPublicClient = WPublicClient",
      ]
    `);
    for (const name of ['X', 'A', 'W', 'Z', 'B']) expect(find(spec, name)).toBe(find(input, name));
    expect(bodyReach(spec, 'POST /a')).toEqual(['A', 'B', 'W', 'X', 'Z']);
    expect(furtherNames(spec)).toEqual([]);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('keeps the copy with the content of the component as the first form, beside a reader as written', () => {
    // A response reads `A`, so `POST /a` sends a copy with the content of `A` (#811). That copy is
    // the first form, and the form of `POST /b` is a further copy.
    const input = api([svc('Rings', [sendA({ response: ref('A') }), sendB()])], rings());
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /a: APublicClient (X)', 'POST /b: BPublicClient (WPublicClient)']);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "X { b: B }",
        "XPublicClient { b: BPublicClient }",
        "A = X",
        "APublicClient = X",
        "APublicClientForB = XPublicClient",
        "W { a: A }",
        "WPublicClient { a: APublicClientForB }",
        "Z { kind }",
        "B = W | Z",
        "BPublicClient = WPublicClient",
      ]
    `);
    expect(needsTwoForms(input)).toBe(true);
    expect(operationsNotAlone(input)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The name of a further form
// ---------------------------------------------------------------------------

describe('#g06: the name of a further form', () => {
  it('does not come from the order of the operations, of the services or of the models', () => {
    const forward = narrow(api([svc('Pets', [createPet(), adoptPet()])]));
    const backward = narrow(api([svc('Adoptions', [adoptPet()]), svc('Pets', [createPet()])], toys().reverse()));
    expect(modelLines(backward.spec).sort()).toEqual(modelLines(forward.spec).sort());
    expect(bodies(backward.spec).sort()).toEqual(bodies(forward.spec).sort());
    expect(furtherNames(backward.spec)).toEqual(['NewPetPublicClientForNewPetAndToy']);
  });

  it('puts each further copy after the first form of its model', () => {
    const { spec } = narrow(api([svc('Pets', [createPet({ response: ref('NewPet') }), adoptPet()])]));
    expect(spec.models.map((m) => m.name)).toEqual([
      'Dog',
      'DogPublicClient',
      'Cat',
      'NewPet',
      'NewPetPublicClient',
      'NewPetPublicClientForNewPetAndToy',
      'Ball',
      'Bone',
      'Toy',
      'ToyPublicClient',
      'Pet',
    ]);
  });

  it('keeps the mark and each other key of a model on its further copy', () => {
    const models = pets([
      dogWith(field('toy', ref('Toy'))),
      { ...union('NewPet', ['Dog', 'Cat']), description: 'A pet.', deprecated: true },
    ]);
    const { spec } = narrow(api([svc('Pets', [createPet({ response: ref('NewPet') }), adoptPet()])], models));
    expect(find(spec, 'NewPetPublicClientForNewPetAndToy')).toEqual({
      ...find(spec, 'NewPet'),
      name: 'NewPetPublicClientForNewPetAndToy',
      variants: [ref('DogPublicClient')],
      discriminator: { property: 'kind', mapping: { dog: 'DogPublicClient' } },
    });
    expect(isMarked(find(spec, 'DogPublicClient'))).toBe(true);
  });

  it('stops when the document has a model with the name of a further copy', () => {
    const models = [...toys(), model('NewPetPublicClientForNewPetAndToy', ['taken'])];
    expect(() => toPublicClientSurface(api([svc('Pets', [createPet(), adoptPet()])], models), undefined)).toThrow(
      'public-client: NewPet has a further form for the narrowed bodies, which reads NewPet and Toy with the public variants only, and would be copied as NewPetPublicClientForNewPetAndToy, but a model of that name already exists',
    );
  });

  it('stops when the document has an enum with that name', () => {
    const input = {
      ...api([svc('Pets', [createPet(), adoptPet()])]),
      enums: [{ name: 'NewPetPublicClientForNewPetAndToy', values: [] }],
    };
    expect(() => toPublicClientSurface(input, undefined)).toThrow(
      'public-client: NewPet has a further form for the narrowed bodies, which reads NewPet and Toy with the public variants only, and would be copied as NewPetPublicClientForNewPetAndToy, but an enum of that name already exists',
    );
  });

  it('does not stop on that name when each model has one form: the run makes no further copy', () => {
    const models = [...toys(), model('NewPetPublicClientForNewPetAndToy', ['taken'])];
    for (const operations of [[createPet()], [adoptPet()], [createPet(), sendToy()]]) {
      const { spec } = narrow(api([svc('Pets', operations)], models));
      expect(furtherNames(spec)).toEqual(['NewPetPublicClientForNewPetAndToy']);
      expect(find(spec, 'NewPetPublicClientForNewPetAndToy')).toBe(models[models.length - 1]);
    }
  });

  it('stops when two further copies of one run get one name', () => {
    // `Den` reaches the components `Cat`, `Dog` and `CatAndDog`. One operation sends `CatAndDog`, and one
    // sends `Cat` and `Dog`. The two forms of a model that reaches `Den` are for `CatAndDog` and for
    // `Cat` and `Dog`: one name.
    const names = ['Cat', 'Dog', 'CatAndDog'];
    const component = (name: string): Model[] => [
      model(`${name}Yes`, [field('home', ref('Den'))], PUBLIC),
      model(`${name}No`, ['kind']),
      union(name, [`${name}Yes`, `${name}No`]),
    ];
    const models = [
      ...names.flatMap(component),
      model(
        'Den',
        names.map((name) => field(name.toLowerCase(), ref(name))),
      ),
    ];
    const sends = (p: string, ...sent: string[]): Operation =>
      op(
        'post',
        p,
        withBodies(sent.map((name, index): [string, TypeRef] => [index === 0 ? JSON_TYPE : FORM_TYPE, ref(name)])),
      );
    // Each of the two operations alone gives a surface.
    for (const operation of [sends('/one', 'CatAndDog'), sends('/both', 'Cat', 'Dog')]) {
      expect(furtherNames(narrow(api([svc('Dens', [operation])], models)).spec)).toEqual([]);
    }
    // `CatYes` is the first model of the document that reaches `Den`, so the run stops on its copy.
    const two = [sends('/one', 'CatAndDog'), sends('/both', 'Cat', 'Dog')];
    expect(() => toPublicClientSurface(api([svc('Dens', two)], models), undefined)).toThrow(
      'public-client: CatYes has a further form for the narrowed bodies, which reads Cat and Dog with the public variants only, and would be copied as CatYesPublicClientForCatAndDog, but another copy of this run already has that name',
    );
  });
});

// ---------------------------------------------------------------------------
// omitFields
// ---------------------------------------------------------------------------

describe('#g06: omitFields beside the further forms', () => {
  /** The models that still declare `secret`, in order. */
  const withSecret = (spec: ApiSpec): string[] =>
    spec.models.filter((m) => m.fields.some((f) => f.name === 'secret')).map((m) => m.name);

  it('strips each form in place when only the narrowed bodies read the models', () => {
    const input = api([svc('Pets', [createPet(), adoptPet()])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    // `createPet` reaches `Bone` now, as it does alone, so `Bone` loses the field too. No body reaches `Cat`.
    expect(withSecret(spec)).toEqual(['Cat']);
    expect(operationsNotAlone(input, OMIT)).toEqual([]);
  });

  it('gives the copy without the omitted fields the second name beside the forms of the narrowed bodies', () => {
    const input = api([svc('Pets', [createPet({ response: ref('NewPet') }), adoptPet()])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPetPublicClient (DogPublicClientAllVariants)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (BallPublicClient)`,
    ]);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, toy: Toy }",
        "DogPublicClientAllVariants { kind, toy: ToyPublicClientAllVariants }",
        "DogPublicClient { kind, toy: ToyPublicClient }",
        "Cat { kind, secret }",
        "NewPet = Dog | Cat",
        "NewPetPublicClient = DogPublicClientAllVariants",
        "NewPetPublicClientForNewPetAndToy = DogPublicClient",
        "Ball { kind, secret }",
        "BallPublicClient { kind }",
        "Bone { kind, secret }",
        "BonePublicClient { kind }",
        "Toy = Ball | Bone",
        "ToyPublicClientAllVariants = BallPublicClient | BonePublicClient",
        "ToyPublicClient = BallPublicClient",
        "Pet { id }",
      ]
    `);
    // No model that a request body reaches has the field, and the response keeps it.
    for (const key of ['POST /pets', 'POST /adoptions']) {
      for (const name of bodyReach(spec, key)) expect(withSecret(spec)).not.toContain(name);
    }
    expect(withSecret(spec)).toEqual(['Dog', 'Cat', 'Ball', 'Bone']);
    expect(operationsNotAlone(input, OMIT)).toEqual([]);
  });

  it('gives the copy without the omitted fields the second name when a model has further copies only', () => {
    // `Den` has a form for `NewPet` and a form for `Toy`, and no first form. A response reads `Den`, and an
    // operation marked as a whole sends it. So pass 3 needs a copy of `Den` as written. The models hold
    // narrowed copies of `Den`, so that copy has the second name, and `DenPublicClient` is no model.
    const models = pets([
      dogWith(field('home', ref('Den'))),
      ballWith(field('home', ref('Den'))),
      model('Den', ['secret', field('pet', ref('NewPet')), field('toy', ref('Toy'))]),
    ]);
    const input = api(
      [svc('Pets', [createPet({ response: ref('Den') }), sendToy(), importPet({ requestBody: ref('Den') })])],
      models,
    );
    const { spec } = narrow(input, undefined, OMIT);
    expect(spec.models.filter((m) => m.name.startsWith('Den')).map(line)).toEqual([
      'Den { secret, pet: NewPet, toy: Toy }',
      'DenPublicClientAllVariants { pet: NewPetPublicClientAllVariants, toy: ToyPublicClientAllVariants }',
      'DenPublicClientForNewPet { pet: NewPetPublicClientForNewPet, toy: ToyPublicClientForNewPet }',
      'DenPublicClientForToy { pet: NewPetPublicClientForToy, toy: ToyPublicClientForToy }',
    ]);
    expect(opAt(spec, 'POST /pets/import').requestBody).toEqual(ref('DenPublicClientAllVariants'));
    for (const key of ['POST /pets', 'POST /toys', 'POST /pets/import']) {
      for (const name of bodyReach(spec, key)) expect(withSecret(spec)).not.toContain(name);
    }
    expect(operationsNotAlone(input, OMIT)).toEqual([]);
  });

  it('finds a further copy whose last component has a name that ends with the copy suffix', () => {
    // The two components are `NewPetPublicClient` and `ToyPublicClient`: names of the document. The
    // further copies of `Den` are then `DenPublicClientForNewPetPublicClient` and
    // `DenPublicClientForToyPublicClient`, which end with the suffix of a plain copy. Pass 3 must still
    // read them as narrowed copies of `Den`, and give the copy of `Den` as written the second name.
    const models = [
      dogWith(field('home', ref('Den'))),
      model('Cat', ['kind', 'secret']),
      union('NewPetPublicClient', ['Dog', 'Cat']),
      ballWith(field('home', ref('Den'))),
      model('Bone', ['kind', 'secret']),
      union('ToyPublicClient', ['Ball', 'Bone']),
      model('Den', ['secret', field('pet', ref('NewPetPublicClient')), field('toy', ref('ToyPublicClient'))]),
    ];
    const operations = (): Operation[] => [
      createPet({ requestBody: ref('NewPetPublicClient'), response: ref('Den') }),
      sendToy({ requestBody: ref('ToyPublicClient') }),
      importPet({ requestBody: ref('Den') }),
    ];
    const input = api([svc('Pets', operations())], models);
    const { spec } = narrow(input, undefined, OMIT);
    expect(spec.models.filter((m) => m.name.startsWith('Den')).map((m) => m.name)).toEqual([
      'Den',
      'DenPublicClientAllVariants',
      'DenPublicClientForNewPetPublicClient',
      'DenPublicClientForToyPublicClient',
    ]);
    expect(opAt(spec, 'POST /pets/import').requestBody).toEqual(ref('DenPublicClientAllVariants'));
    expect(operationsNotAlone(input, OMIT)).toEqual([]);
    // The run does not need the name `DenPublicClient`, so a model of the document can have it.
    const taken = api([svc('Pets', operations())], [...models, model('DenPublicClient', ['taken'])]);
    const withTaken = narrow(taken, undefined, OMIT);
    expect(find(withTaken.spec, 'DenPublicClient')).toBe(taken.models[taken.models.length - 1]);
    expect(withTaken.spec.models.map((m) => m.name)).toContain('DenPublicClientAllVariants');
    // A later run with the option over the surface of a run without it gives the same result.
    const first = narrow(input);
    expect(toPublicClientSurface(first.spec, first.operationHints, OMIT)).toEqual(narrow(input, undefined, OMIT));
  });

  it('finds such a copy when it refers to itself, and a model of the document has its name without the suffix', () => {
    // `Den` has a field `self: Den`, so each copy of `Den` refers to itself. The document also has the
    // models `DenPublicClientForNewPet` and `DenPublicClientForToy`, which are no copies. The name
    // `DenPublicClientForNewPetPublicClient` then has two readings: the plain copy of that model, and
    // the further copy of `Den`. The reference of the copy to itself must be read as a reference to
    // `Den`, or pass 3 does not find the narrowed copies of `Den` and asks for the name `DenPublicClient`.
    const models = [
      dogWith(field('home', ref('Den'))),
      model('Cat', ['kind', 'secret']),
      union('NewPetPublicClient', ['Dog', 'Cat']),
      ballWith(field('home', ref('Den'))),
      model('Bone', ['kind', 'secret']),
      union('ToyPublicClient', ['Ball', 'Bone']),
      model('Den', [
        'secret',
        field('self', ref('Den')),
        field('pet', ref('NewPetPublicClient')),
        field('toy', ref('ToyPublicClient')),
      ]),
      model('DenPublicClientForNewPet', ['taken']),
      model('DenPublicClientForToy', ['taken']),
      model('DenPublicClient', ['taken']),
    ];
    const input = api(
      [
        svc('Pets', [
          createPet({ requestBody: ref('NewPetPublicClient'), response: ref('Den') }),
          sendToy({ requestBody: ref('ToyPublicClient') }),
          importPet({ requestBody: ref('Den') }),
        ]),
      ],
      models,
    );
    const { spec } = narrow(input, undefined, OMIT);
    expect(spec.models.filter((m) => m.name.startsWith('Den')).map(line)).toEqual([
      'Den { secret, self: Den, pet: NewPetPublicClient, toy: ToyPublicClient }',
      'DenPublicClientAllVariants { self: DenPublicClientAllVariants, pet: NewPetPublicClientPublicClientAllVariants, toy: ToyPublicClientPublicClientAllVariants }',
      'DenPublicClientForNewPetPublicClient { self: DenPublicClientForNewPetPublicClient, pet: NewPetPublicClientPublicClientForNewPetPublicClient, toy: ToyPublicClientPublicClientForNewPetPublicClient }',
      'DenPublicClientForToyPublicClient { self: DenPublicClientForToyPublicClient, pet: NewPetPublicClientPublicClientForToyPublicClient, toy: ToyPublicClientPublicClientForToyPublicClient }',
      'DenPublicClientForNewPet { taken }',
      'DenPublicClientForToy { taken }',
      'DenPublicClient { taken }',
    ]);
    // The three models of the document with those names are the objects of the document.
    for (const name of ['DenPublicClientForNewPet', 'DenPublicClientForToy', 'DenPublicClient'])
      expect(find(spec, name)).toBe(find(input, name));
    expect(operationsNotAlone(input, OMIT)).toEqual([]);
    const first = narrow(input);
    expect(toPublicClientSurface(first.spec, first.operationHints, OMIT)).toEqual({ spec, operationHints: undefined });
  });

  it('reads a reference to a further copy as a reference to its model, so pass 3 gives no name two times', () => {
    // `adoptPet` has a third media type that sends `Holder { secret, pet: NewPet }`. Its copy
    // `HolderPublicClient` refers to the further copy of `NewPet`. A response reads `Holder`, and an
    // operation marked as a whole sends it. So pass 3 needs a copy of `Holder` as written, and that
    // copy must get the second name: `HolderPublicClient` is the copy of the narrowed body.
    const models = pets([dogWith(field('toy', ref('Toy'))), model('Holder', ['secret', field('pet', ref('NewPet'))])]);
    const adoptWithHolder = adoptPet(
      withBodies([
        [JSON_TYPE, ref('NewPet')],
        [FORM_TYPE, ref('Toy')],
        [MULTIPART_TYPE, ref('Holder')],
      ]),
    );
    const input = api(
      [
        svc('Pets', [
          createPet({ response: ref('Holder') }),
          adoptWithHolder,
          importPet({ requestBody: ref('Holder') }),
        ]),
      ],
      models,
    );
    expect(line(find(narrow(input).spec, 'HolderPublicClient'))).toBe(
      'HolderPublicClient { secret, pet: NewPetPublicClientForNewPetAndToy }',
    );
    const { spec } = narrow(input, undefined, OMIT);
    expect(spec.models.filter((m) => m.name.startsWith('Holder')).map(line)).toEqual([
      'Holder { secret, pet: NewPet }',
      'HolderPublicClientAllVariants { pet: NewPetPublicClientAllVariants }',
      'HolderPublicClient { pet: NewPetPublicClientForNewPetAndToy }',
    ]);
    expect(new Set(spec.models.map((m) => m.name)).size).toBe(spec.models.length);
    expect(opAt(spec, 'POST /pets/import').requestBody).toEqual(ref('HolderPublicClientAllVariants'));
  });

  it('gives the result of one run when a second run adds omitFields to a surface with further copies', () => {
    for (const operations of [
      [createPet(), adoptPet()],
      [createPet({ response: ref('NewPet') }), adoptPet()],
      [importPet(), createPet({ response: ref('Dog') }), adoptPet()],
    ]) {
      const input = api([svc('Pets', operations)]);
      const first = narrow(input);
      expect(furtherNames(first.spec)).toEqual(['NewPetPublicClientForNewPetAndToy']);
      const second = toPublicClientSurface(first.spec, first.operationHints, OMIT);
      expect(second).toEqual(narrow(input, undefined, OMIT));
    }
  });
});

// ---------------------------------------------------------------------------
// The hints, the engine and the model hints
// ---------------------------------------------------------------------------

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

describe('#g06: what reads the forms', () => {
  it('gives each split wrapper the variant of the form that its operation sends', () => {
    const input = api([svc('Pets', [createPet({ response: ref('NewPet') }), adoptPet()])]);
    const { operationHints } = narrow(input, HINTS(allOps(input)));
    const targets = (key: string): string[] => (operationHints?.[key].split ?? []).map((s) => s.targetVariant);
    // `createPet` sends `Dog` as written, and `adoptPet` sends the copy of `Dog` that reads `Toy (Ball)`.
    expect(targets('POST /pets')).toEqual(['Dog']);
    expect(targets('POST /adoptions')).toEqual(['DogPublicClient', 'Ball']);
  });

  it('gives the engine each further copy, and lets a modelHints key name it', () => {
    const input = api([svc('Pets', [createPet({ response: ref('NewPet') }), adoptPet()])]);
    const { spec } = narrow(input);
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect([...reachable.models].sort()).toEqual([
      'Ball',
      'Bone',
      'Cat',
      'Dog',
      'DogPublicClient',
      'NewPet',
      'NewPetPublicClient',
      'NewPetPublicClientForNewPetAndToy',
      'Toy',
      'ToyPublicClient',
    ]);
    // A further copy is a model that only the surface holds, as each other copy is.
    expect(hintableModels(input, spec).map((m) => m.name)).toContain('NewPetPublicClientForNewPetAndToy');
    expect(hintableModels(input, narrow(alone(input, 'POST /pets')).spec).map((m) => m.name)).not.toContain(
      'NewPetPublicClientForNewPetAndToy',
    );
  });
});

// ---------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------

/** How the models refer to each other. In each row but the first, two operations can need two forms of one model. */
const LINKS: [string, () => Model[]][] = [
  ['no reference', () => pets()],
  ['Dog.toy: Toy', () => toys()],
  ['Dog.friend: NewPet, Dog.toy: Toy', () => pets([dogWith(field('friend', ref('NewPet')), field('toy', ref('Toy')))])],
  [
    'Dog.toy: Toy, Ball.owner: NewPet',
    () => pets([dogWith(field('toy', ref('Toy'))), ballWith(field('owner', ref('NewPet')))]),
  ],
  [
    'Dog.toy: Toy, Bone.owner: NewPet',
    () => pets([dogWith(field('toy', ref('Toy'))), model('Bone', ['kind', 'secret', field('owner', ref('NewPet'))])]),
  ],
  [
    'Dog.home: Den, Ball.home: Den, Den has NewPet and Toy',
    () =>
      pets([
        dogWith(field('home', ref('Den'))),
        ballWith(field('home', ref('Den'))),
        model('Den', ['secret', field('pet', ref('NewPet')), field('toys', array(ref('Toy')))]),
      ]),
  ],
  [
    'Dog and Cat extend Animal, Animal.toy: Toy',
    () =>
      pets([
        model('Dog', ['kind', 'secret', field('toy', ref('Toy'), { inheritedFrom: ref('Animal') })], {
          ...PUBLIC,
          bases: [ref('Animal')],
        }),
        model('Cat', ['kind', 'secret', field('toy', ref('Toy'), { inheritedFrom: ref('Animal') })], {
          bases: [ref('Animal')],
        }),
        model('Animal', [field('toy', ref('Toy')), 'secret']),
      ]),
  ],
  [
    'Toy is a marked variant of NewPet, and Ball.owner is NewPet',
    () =>
      pets([
        union('NewPet', ['Dog', 'Cat', 'Toy']),
        union('Toy', ['Ball', 'Bone'], PUBLIC),
        ballWith(field('owner', ref('NewPet'))),
      ]),
  ],
  [
    'each variant of NewPet carries the mark, Dog.toy: Toy, Ball.owner: NewPet',
    () =>
      pets([
        dogWith(field('toy', ref('Toy'))),
        model('Cat', ['kind', 'secret'], PUBLIC),
        ballWith(field('owner', ref('NewPet'))),
      ]),
  ],
];

/** The operations kept through their variants. */
const SENDERS: [string, () => Operation[]][] = [
  ['NewPet in one operation, NewPet and Toy in another', () => [createPet(), adoptPet()]],
  ['NewPet in one operation, Toy in another', () => [createPet(), sendToy()]],
  ['NewPet, Toy, and NewPet and Toy, in three operations', () => [createPet(), sendToy(), adoptPet()]],
  [
    'inline (Dog | Cat) in one operation, NewPet and Toy in another',
    () => [op('post', '/inline', { requestBody: inline(ref('Dog'), ref('Cat')) }), adoptPet()],
  ],
  [
    'NewPet and a form Toy[] in one operation, Toy in another',
    () => [
      createPet(
        withBodies([
          [JSON_TYPE, ref('NewPet')],
          [FORM_TYPE, array(ref('Toy'))],
        ]),
      ),
      sendToy(),
    ],
  ],
];

/** A reader as written, beside the operations kept through their variants. */
const READERS: [string, (operations: Operation[]) => Operation[]][] = [
  ['no other reader', (operations) => operations],
  [
    'a response that returns NewPet',
    (operations) => [...operations.slice(0, -1), { ...operations[operations.length - 1], response: ref('NewPet') }],
  ],
  [
    'a response that returns Dog, and an error that returns Toy',
    (operations) => [
      { ...operations[0], response: ref('Dog'), errors: [{ statusCode: 400, type: ref('Toy') }] },
      ...operations.slice(1),
    ],
  ],
  ['an operation marked as a whole that sends NewPet', (operations) => [importPet(), ...operations]],
  [
    'an operation marked as a whole that sends Toy[]',
    (operations) => [...operations, importPet({ requestBody: array(ref('Toy')) })],
  ],
];

describe('#g06: each operation kept through its variants has the body that it has alone, also beside another form of a model', () => {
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

  it('has rows with two forms of one model, and rows with one form of each model', () => {
    const counts = cases.map(([, build]) => needsTwoForms(build()));
    expect(counts.filter((two) => two).length).toBeGreaterThan(50);
    expect(counts.filter((two) => !two).length).toBeGreaterThan(50);
  });

  it.each(cases)('%s', (_label, build) => {
    for (const options of [{}, OMIT]) {
      const input = build();
      const hints = HINTS(allOps(input));
      const { spec, operationHints } = narrow(input, hints, options);
      const out = byName(spec);

      // 1. The body is the body of the operation alone, names aside.
      expect(operationsNotAlone(input, options, hints)).toEqual([]);

      // 2. A further copy is there only when two operations need two forms of one model.
      if (!needsTwoForms(input)) expect(furtherNames(spec)).toEqual([]);

      for (const kept of allOps(spec)) {
        const written = opAt(input, keyOf(kept));
        // 3. Each reader outside the bodies reads the models of the document.
        expect(nonBodyRefs(kept)).toEqual(nonBodyRefs(written));
        for (const name of reach(nonBodyRefs(written), input.models)) expect(out.get(name)).toBe(find(input, name));
        // 4. The body of an operation marked as a whole reads the models of the document.
        if (isMarked(written) && options.omitFields === undefined) {
          expect(bodyRefs(kept)).toEqual(bodyRefs(written));
          for (const name of reach(bodyRefs(written), input.models)) expect(out.get(name)).toBe(find(input, name));
        }
        // 5. Each `split` wrapper of a narrowed operation targets a variant that its body has.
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
        // 6. With `omitFields`, no model that a request body reaches has an omitted field.
        if (options.omitFields) {
          for (const name of reach(bodyRefs(kept), spec.models))
            expect(out.get(name)?.fields.map((f) => f.name) ?? []).not.toContain('secret');
        }
      }

      // 7. `omitFields` removes fields and changes names, and nothing else.
      if (options.omitFields) {
        const plain = toPublicClientSurface(input, hints, {});
        for (const kept of allOps(spec)) {
          const same = sameBodies(
            bodyRefs(kept),
            out,
            bodyRefs(opAt(plain.spec, keyOf(kept))),
            byName(plain.spec),
            options.omitFields,
          );
          expect(`${keyOf(kept)}: ${same}`).toBe(`${keyOf(kept)}: true`);
        }
        // A later run with the option gives the result of one run.
        expect(toPublicClientSurface(plain.spec, plain.operationHints, options)).toEqual({ spec, operationHints });
      }

      // 8. Each model of the document is there, in order. Each copy comes after the model that it has the name of,
      // and no two models have one name.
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

      // 9. The other order of the document gives the same models, the same bodies and the same hints.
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
// What does not change
// ---------------------------------------------------------------------------

describe('#g06: a document in which each model has one form keeps the names of the copies', () => {
  it('gives two operations that send different components the copy of #824, and no further copy', () => {
    const input = api([svc('Pets', [createPet(), sendToy()])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog)', 'POST /toys: ToyPublicClient (Ball)']);
    expect(needsTwoForms(input)).toBe(false);
    expect(furtherNames(spec)).toEqual([]);
  });

  it('gives one operation that sends the two components the models in place', () => {
    const input = api([svc('Pets', [adoptPet()])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /adoptions: ${JSON_TYPE}: NewPet (Dog); ${FORM_TYPE}: Toy (Ball)`]);
    expect(spec.models.map((m) => m.name)).toEqual(input.models.map((m) => m.name));
  });

  it('gives two operations that send the same components one form', () => {
    const second = op('put', '/adoptions', {
      ...withBodies([
        [JSON_TYPE, ref('Toy')],
        [FORM_TYPE, ref('NewPet')],
      ]),
      response: ref('NewPet'),
    });
    const input = api([svc('Pets', [adoptPet(), second])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClient (DogPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
      `PUT /adoptions: ${JSON_TYPE}: ToyPublicClient (Ball); ${FORM_TYPE}: NewPetPublicClient (DogPublicClient)`,
    ]);
    expect(furtherNames(spec)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The other kinds of union, and what reads a body after the narrow step
// ---------------------------------------------------------------------------

describe('#g06: the forms of a model beside an alias, a composed union and the readers of a body', () => {
  it('names a further copy by its union components, and not by an alias that changes with one', () => {
    // `PetAlias` is an alias of `NewPet` (#837), and `Dog.buddy` is `PetAlias`. A body that sends `NewPet`
    // reads the alias with `Dog` only, so the key of each form of `Dog` holds the alias too. The name of
    // a further copy gives the components that the body sends: `NewPet` and `Toy`.
    const models = pets([
      dogWith(field('buddy', ref('PetAlias')), field('toy', ref('Toy'))),
      model('PetAlias', [], {
        bases: [ref('NewPet')],
        discriminator: { property: 'kind', mapping: { dog: 'Dog', cat: 'Cat' } },
      }),
    ]);
    const input = api([svc('Pets', [createPet(), adoptPet()])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (DogPublicClientForNewPetAndToy); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    expect(furtherNames(spec)).toEqual([
      'DogPublicClientForNewPetAndToy',
      'NewPetPublicClientForNewPetAndToy',
      'PetAliasPublicClientForNewPetAndToy',
    ]);
    // The alias loses the entry of `Cat` in each of its two forms, and each form leads to its own `NewPet`.
    expect(find(spec, 'PetAlias').discriminator?.mapping).toEqual({ dog: 'Dog' });
    expect(find(spec, 'PetAliasPublicClientForNewPetAndToy').discriminator?.mapping).toEqual({
      dog: 'DogPublicClientForNewPetAndToy',
    });
    expect(find(spec, 'PetAliasPublicClientForNewPetAndToy').bases).toEqual([ref('NewPetPublicClientForNewPetAndToy')]);
    expect(operationsNotAlone(input)).toEqual([]);
    // The other order of the document gives the same names.
    const reversed = narrow(api([svc('Pets', [adoptPet(), createPet()])], [...models].reverse()));
    expect(modelLines(reversed.spec).sort()).toEqual(modelLines(spec).sort());
    // With `omitFields`, a later run gives the result of one run: pass 3 reads each of those names.
    const first = narrow(input);
    expect(toPublicClientSurface(first.spec, first.operationHints, OMIT)).toEqual(narrow(input, undefined, OMIT));
  });

  /** `PetInput` composes a union with a base (#854): an object model with a mapping and no `variants`. */
  const composed = (): Model[] =>
    pets([
      dogWith(field('toy', ref('Toy'))),
      model('Base', ['name']),
      model('PetInput', ['name'], {
        bases: [ref('Base')],
        discriminator: { property: 'kind', mapping: { dog: 'Dog', cat: 'Cat' } },
      }),
    ]);
  const sendInput = (extra: Partial<Operation> = {}): Operation =>
    op('post', '/inputs', { requestBody: ref('PetInput'), ...extra });
  const sendInputAndToy = (): Operation =>
    op(
      'post',
      '/inputs/toys',
      withBodies([
        [JSON_TYPE, ref('PetInput')],
        [FORM_TYPE, ref('Toy')],
      ]),
    );
  const mappingOf = (spec: ApiSpec, name: string): Record<string, string> | undefined =>
    find(spec, name).discriminator?.mapping;

  it('gives a model that has its variants in its mapping only one form for each body, with its own name', () => {
    const input = api([svc('Pets', [sendInput(), sendInputAndToy()])], composed());
    const { spec } = narrow(input);
    // `POST /inputs` reads `Dog.toy` with every variant of `Toy`, and `POST /inputs/toys` with `Ball` only.
    expect(mappingOf(spec, 'PetInput')).toEqual({ dog: 'Dog' });
    expect(mappingOf(spec, 'PetInputPublicClientForPetInputAndToy')).toEqual({ dog: 'DogPublicClient' });
    expect(opAt(spec, 'POST /inputs').requestBody).toEqual(ref('PetInput'));
    expect(opAt(spec, 'POST /inputs/toys').requestBody).toEqual(ref('PetInputPublicClientForPetInputAndToy'));
    expect(line(find(spec, 'DogPublicClient'))).toBe('DogPublicClient { kind, secret, toy: ToyPublicClient }');
    expect(bodyReach(spec, 'POST /inputs')).toEqual(['Ball', 'Base', 'Bone', 'Dog', 'PetInput', 'Toy']);
    expect(operationsNotAlone(input)).toEqual([]);
  });

  it('reads the name of a further copy of such a model in pass 3', () => {
    // A response reads `PetInput`, and an operation marked as a whole sends it. The copy of `PetInput` as
    // written gets the second name, in one run and in a later run over the surface of a run without the option.
    const input = api(
      [
        svc('Pets', [
          sendInput({ response: ref('PetInput') }),
          sendInputAndToy(),
          importPet({ requestBody: ref('PetInput') }),
        ]),
      ],
      composed(),
    );
    const { spec } = narrow(input, undefined, OMIT);
    expect(spec.models.filter((m) => m.name.startsWith('PetInput')).map((m) => m.name)).toEqual([
      'PetInput',
      'PetInputPublicClientAllVariants',
      'PetInputPublicClient',
      'PetInputPublicClientForPetInputAndToy',
    ]);
    expect(new Set(spec.models.map((m) => m.name)).size).toBe(spec.models.length);
    const first = narrow(input);
    expect(toPublicClientSurface(first.spec, first.operationHints, OMIT)).toEqual({ spec, operationHints: undefined });
  });

  it('gives each operation the query parameters that the body of its own form owns', () => {
    // `Toy` carries the mark and is a variant of `NewPet`. `Dog` and `Ball` declare `size`, and `Bone`
    // does not. `createPet` sends `NewPet` with `Dog` and `Toy (Ball | Bone)`: not each value has `size`.
    // `adoptPet` sends `NewPet` with `Dog` and `Toy (Ball)`: each value has `size`, so its body owns the
    // query parameter `size` (#840). Until G06 the two read `Toy (Ball)`, and the two bodies owned it.
    const size = (): Operation['queryParams'] => [{ name: 'size', type: STRING, required: false }];
    const models = pets([
      dogWith(field('size')),
      ballWith(field('size')),
      union('NewPet', ['Dog', 'Cat', 'Toy']),
      union('Toy', ['Ball', 'Bone'], PUBLIC),
    ]);
    const input = api([svc('Pets', [createPet({ queryParams: size() }), adoptPet({ queryParams: size() })])], models);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog | Toy)',
      `POST /adoptions: ${JSON_TYPE}: NewPetPublicClientForNewPetAndToy (Dog | ToyPublicClient); ${FORM_TYPE}: ToyPublicClient (Ball)`,
    ]);
    const lists = (key: string): string =>
      `query: ${opAt(spec, key)
        .queryParams.map((p) => p.name)
        .join(', ')}; owned: ${(opAt(spec, key).bodyOwnedQueryParams ?? []).map((p) => p.name).join(', ')}`;
    expect(lists('POST /pets')).toBe('query: size; owned: ');
    expect(lists('POST /adoptions')).toBe('query: ; owned: size');
    // Each operation has the two lists that it has as the only kept operation of the document.
    for (const operation of [createPet({ queryParams: size() }), adoptPet({ queryParams: size() })]) {
      const single = narrow(api([svc('Pets', [operation])], models)).spec;
      const key = keyOf(operation);
      expect(opAt(spec, key).queryParams).toEqual(opAt(single, key).queryParams);
      expect(opAt(spec, key).bodyOwnedQueryParams).toEqual(opAt(single, key).bodyOwnedQueryParams);
    }
  });

  it('stops when a reference of the document uses the name of a further copy', () => {
    // No model and no enum has the name, and a response refers to it (#834). A copy of that name is then
    // the model that the response reads.
    const dangling = op('get', '/ghost', { ...PUBLIC, response: ref('NewPetPublicClientForNewPetAndToy') });
    const input = api([svc('Pets', [createPet(), adoptPet(), dangling])]);
    expect(() => toPublicClientSurface(input, undefined)).toThrow(
      'public-client: NewPet has a further form for the narrowed bodies, which reads NewPet and Toy with the public variants only, and would be copied as NewPetPublicClientForNewPetAndToy, but a response of GET /ghost refers to that name, and no model and no enum of the document has it',
    );
  });
});
