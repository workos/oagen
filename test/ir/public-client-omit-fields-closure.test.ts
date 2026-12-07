import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { collectReferencedNames } from '../../src/engine/generate-files.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Field, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up G01 of #824: `publicClientOmitFields` did not follow a field.
 * Pass 3 removed the omitted fields from the models that a request body
 * names: an entry, a variant, a base. A model behind a field kept them: the
 * type of a field, the items of an array, the values of a map. So a request
 * body of the surface reached a model with a field that a public client
 * must never send.
 *
 * Now no model that a request body of the surface reaches has an omitted
 * field. A model that a response also reads keeps its fields there, and the
 * bodies read a copy without them.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const SECRET = 'secret';
const NOTE = 'note';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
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

/**
 * The surface, with two checks every case must pass: the input is not
 * touched, and a second run over the result changes nothing.
 */
function narrow(
  input: ApiSpec,
  hints?: Record<string, OperationHint>,
  options: PublicClientOptions = OMIT,
): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  const twice = toPublicClientSurface(once.spec, once.operationHints, options);
  expect(twice).toEqual(once);
  return once;
}

function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner)} | null`;
  if (type.kind === 'array') return `${show(type.items)}[]`;
  if (type.kind === 'map') return `map of ${show(type.valueType)}`;
  if (type.kind === 'union') return `inline (${type.variants.map(show).join(' | ')})`;
  if (type.kind === 'model') return type.name;
  return type.kind === 'primitive' ? type.type : type.kind;
}

const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opAt = (spec: ApiSpec, key: string): Operation => {
  const found = allOps(spec).find((o) => keyOf(o) === key);
  if (!found) throw new Error(`no operation ${key}`);
  return found;
};
const byName = (spec: ApiSpec): Map<string, Model> => new Map(spec.models.map((m) => [m.name, m]));

/** One line per kept operation: each body entry. */
function bodies(spec: ApiSpec): string[] {
  return allOps(spec).map((o) => {
    const entries = o.requestBodyContents
      ? o.requestBodyContents.map((c) => `${c.contentType}: ${show(c.type)}`).join('; ')
      : show(o.requestBody);
    return `${keyOf(o)}: ${entries}`;
  });
}

/** One line for a model: its fields with their types, its variants, its bases and its mapping. */
function line(m: Model): string {
  const fields =
    m.fields.length > 0
      ? ` { ${m.fields.map((f) => (f.type.kind === 'primitive' ? f.name : `${f.name}: ${show(f.type)}`)).join(', ')} }`
      : '';
  const variants = m.variants ? ` = ${m.variants.map(show).join(' | ')}` : '';
  const bases = m.bases ? ` extends ${m.bases.map(show).join(', ')}` : '';
  const mapping = m.discriminator
    ? ` [${Object.entries(m.discriminator.mapping)
        .map(([value, name]) => `${value}: ${name}`)
        .join(', ')}]`
    : '';
  return `${m.name}${fields}${variants}${bases}${mapping}`;
}

const modelLines = (spec: ApiSpec): string[] => spec.models.map(line);

function find(spec: ApiSpec, name: string): Model {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
}

/** The models that still declare `name`, in order. */
const declaring = (spec: ApiSpec, name = SECRET): string[] =>
  spec.models.filter((m) => m.fields.some((f) => f.name === name)).map((m) => m.name);

function bodyRefs(o: Operation): TypeRef[] {
  return [...(o.requestBody ? [o.requestBody] : []), ...(o.requestBodyContents ?? []).map((c) => c.type)];
}

/** Each type that an operation names outside its request bodies. */
function nonBodyRefs(o: Operation): TypeRef[] {
  return [
    ...[...o.pathParams, ...o.queryParams, ...o.headerParams, ...(o.cookieParams ?? [])].map((p) => p.type),
    o.response,
    ...o.errors.flatMap((e) => (e.type ? [e.type] : [])),
  ];
}

// The oracle. Each function is written apart from the code under test.

/** Each model name in a type, at each depth of a wrapper. */
function namesIn(type: TypeRef | undefined, out: string[] = []): string[] {
  if (!type) return out;
  if (type.kind === 'model') out.push(type.name);
  else if (type.kind === 'nullable') namesIn(type.inner, out);
  else if (type.kind === 'array') namesIn(type.items, out);
  else if (type.kind === 'map') {
    namesIn(type.valueType, out);
    namesIn(type.keyType, out);
  } else if (type.kind === 'union') for (const v of type.variants) namesIn(v, out);
  return out;
}

/** The models that `roots` reach: through a field, a variant, a base and a discriminator mapping, to each depth. */
function reach(roots: TypeRef[], models: Model[]): Set<string> {
  const lookup = new Map(models.map((m) => [m.name, m]));
  const seen = new Set<string>();
  const stack = roots.flatMap((r) => namesIn(r));
  while (stack.length > 0) {
    const name = stack.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const m = lookup.get(name);
    if (!m) continue;
    for (const f of m.fields) namesIn(f.type, stack);
    for (const v of m.variants ?? []) namesIn(v, stack);
    for (const b of m.bases ?? []) namesIn(b, stack);
    stack.push(...Object.values(m.discriminator?.mapping ?? {}));
  }
  return seen;
}

/** The models that the request bodies of operation `key` reach, in `spec`. */
const bodyReach = (spec: ApiSpec, key: string): string[] => [...reach(bodyRefs(opAt(spec, key)), spec.models)].sort();

/**
 * The oracle of the follow-up: `<operation>: <Model>.<field>` for each
 * omitted field that a request body of the surface reaches, in each media
 * type. The list must be empty.
 */
function omittedInBodies(spec: ApiSpec, omit: string[]): string[] {
  const models = byName(spec);
  return allOps(spec).flatMap((o) =>
    [...reach(bodyRefs(o), spec.models)].flatMap((name) =>
      (models.get(name)?.fields ?? [])
        .filter((f) => omit.includes(f.name))
        .map((f) => `${keyOf(o)}: ${name}.${f.name}`),
    ),
  );
}

/** The parameters that an operation lists in a location. A member of a body group is not one of them. */
function listedParameters(o: Operation): Set<unknown> {
  return new Set([
    ...o.pathParams,
    ...o.queryParams,
    ...(o.bodyOwnedQueryParams ?? []),
    ...o.headerParams,
    ...(o.cookieParams ?? []),
  ]);
}

/**
 * The same oracle for the members of the body groups: a member is a field
 * of the body. The list has `<operation>: <group>.<variant>.<member>` for
 * each member with an omitted name, and one more entry for each omitted
 * field that the type of a member reaches. The list must be empty.
 */
function omittedInGroups(spec: ApiSpec, omit: string[]): string[] {
  const models = byName(spec);
  return allOps(spec).flatMap((o) => {
    const parameters = listedParameters(o);
    return (o.parameterGroups ?? []).flatMap((group) =>
      group.variants.flatMap((variant) =>
        variant.parameters
          .filter((member) => !parameters.has(member))
          .flatMap((member) => {
            const where = `${keyOf(o)}: ${group.name}.${variant.name}.${member.name}`;
            const reached = [...reach([member.type], spec.models)].flatMap((name) =>
              (models.get(name)?.fields ?? [])
                .filter((f) => omit.includes(f.name))
                .map((f) => `${where}: ${name}.${f.name}`),
            );
            return omit.includes(member.name) ? [where, ...reached] : reached;
          }),
      ),
    );
  });
}

/**
 * The members of the body groups that do not have the type of a field of
 * the body. A member names a field of the body: a field of the model of the
 * body, or of a variant of the union that the body is. The list must be
 * empty.
 */
function membersNotOfTheBody(spec: ApiSpec): string[] {
  const models = byName(spec);
  const direct = (type: TypeRef | undefined): Model[] => {
    if (!type) return [];
    if (type.kind === 'nullable') return direct(type.inner);
    if (type.kind === 'union') return type.variants.flatMap(direct);
    if (type.kind !== 'model') return [];
    const found = models.get(type.name);
    if (!found) return [];
    return found.variants ? found.variants.flatMap(direct) : [found];
  };
  return allOps(spec).flatMap((o) => {
    const parameters = listedParameters(o);
    const bodyModels = direct(o.requestBody);
    return (o.parameterGroups ?? []).flatMap((group) =>
      group.variants.flatMap((variant) =>
        variant.parameters
          .filter((member) => !parameters.has(member))
          .flatMap((member) => {
            const types = bodyModels.flatMap((m) => m.fields.filter((f) => f.name === member.name).map((f) => f.type));
            const same = types.some((type) => JSON.stringify(type) === JSON.stringify(member.type));
            return types.length > 0 && !same
              ? [`${keyOf(o)}: ${group.name}.${variant.name}.${member.name}: ${show(member.type)}`]
              : [];
          }),
      ),
    );
  });
}

/**
 * Whether two lists of body entries are the same, names aside and the
 * fields of `omit` aside: each reference leads to the same thing in the
 * two. A pair of models that is under comparison is taken as equal when the
 * walk meets it again, so a model that refers to itself ends.
 */
function sameBodies(
  a: TypeRef[],
  modelsA: Map<string, Model>,
  b: TypeRef[],
  modelsB: Map<string, Model>,
  omit: string[],
): boolean {
  const assumed = new Set<string>();
  const eqList = (xs: TypeRef[] | undefined, ys: TypeRef[] | undefined): boolean => {
    if (!xs || !ys) return xs === ys;
    return xs.length === ys.length && xs.every((x, i) => eqType(x, ys[i]));
  };
  const eqMapping = (da: Record<string, string> | undefined, db: Record<string, string> | undefined): boolean => {
    const ea = Object.entries(da ?? {});
    const eb = Object.entries(db ?? {});
    return ea.length === eb.length && ea.every(([value, name], i) => value === eb[i][0] && eqModel(name, eb[i][1]));
  };
  const eqType = (x: TypeRef | undefined, y: TypeRef | undefined): boolean => {
    if (!x || !y) return x === y;
    if (x.kind === 'model' && y.kind === 'model') return eqModel(x.name, y.name);
    if (x.kind === 'nullable' && y.kind === 'nullable') return eqType(x.inner, y.inner);
    if (x.kind === 'array' && y.kind === 'array') return eqType(x.items, y.items);
    if (x.kind === 'map' && y.kind === 'map') return eqType(x.valueType, y.valueType) && eqType(x.keyType, y.keyType);
    if (x.kind === 'union' && y.kind === 'union') {
      return eqList(x.variants, y.variants) && eqMapping(x.discriminator?.mapping, y.discriminator?.mapping);
    }
    return JSON.stringify(x) === JSON.stringify(y);
  };
  const eqModel = (na: string, nb: string): boolean => {
    const key = `${na}\n${nb}`;
    if (assumed.has(key)) return true;
    assumed.add(key);
    const ma = modelsA.get(na);
    const mb = modelsB.get(nb);
    if (!ma || !mb) return ma === mb;
    const fa = ma.fields.filter((f) => !omit.includes(f.name));
    const fb = mb.fields.filter((f) => !omit.includes(f.name));
    if (fa.length !== fb.length) return false;
    for (let i = 0; i < fa.length; i++) {
      const { type: typeA, inheritedFrom: fromA, ...restA } = fa[i];
      const { type: typeB, inheritedFrom: fromB, ...restB } = fb[i];
      if (JSON.stringify(restA) !== JSON.stringify(restB) || !eqType(typeA, typeB) || !eqType(fromA, fromB))
        return false;
    }
    return (
      JSON.stringify(ma.extensions) === JSON.stringify(mb.extensions) &&
      eqList(ma.bases, mb.bases) &&
      eqList(ma.variants, mb.variants) &&
      ma.discriminator?.property === mb.discriminator?.property &&
      eqMapping(ma.discriminator?.mapping, mb.discriminator?.mapping)
    );
  };
  return a.length === b.length && a.every((x, i) => eqType(x, b[i]));
}

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-g01-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await parseSpec(file);
  } finally {
    warn.mockRestore();
  }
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
const text = { type: 'string' };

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
const importPetPath = (requestBody: unknown, response?: unknown, extra: Record<string, unknown> = {}) => ({
  post: { operationId: 'importPet', tags: ['Pets'], ...MARK, requestBody, responses: responses(response), ...extra },
});

// ---------------------------------------------------------------------------
// The documents of the follow-up, through the parser
// ---------------------------------------------------------------------------

describe.each(['3.0.3', '3.1.0'])('#g01: the documents of the follow-up, OpenAPI %s', (openapi) => {
  /** `Dog` carries the mark and has a field `friend: NewPet`. Each variant declares `secret`. */
  const friendSchemas = () => ({
    Dog: object({ breed: text, secret: text, friend: schemaRef('NewPet') }, MARK),
    Cat: object({ indoor: { type: 'boolean' }, secret: text }),
    NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
  });

  it('strips a model behind a field of a body model', async () => {
    // The smallest document. `importPet` carries the mark and sends `Holder`, and `Holder.pet` is `Pet`.
    const input = await parse(
      document(
        openapi,
        { '/pets/import': importPetPath(content(schemaRef('Holder'))) },
        { Holder: object({ pet: schemaRef('Pet') }), Pet: object({ name: text, secret: text }) },
      ),
    );
    // Before the fix: `Pet { name, secret }`.
    const { spec } = narrow(input);
    expect(modelLines(spec)).toEqual(['Holder { pet: Pet }', 'Pet { name }']);
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
    // Without the option the models are those of the document.
    expect(modelLines(narrow(input, undefined, {}).spec)).toEqual(['Holder { pet: Pet }', 'Pet { name, secret }']);
  });

  it('copies that model when a response reads it too, and the field of the body model follows the copy', async () => {
    const input = await parse(
      document(
        openapi,
        { '/pets/import': importPetPath(content(schemaRef('Holder')), schemaRef('Pet')) },
        { Holder: object({ pet: schemaRef('Pet') }), Pet: object({ name: text, secret: text }) },
      ),
    );
    // Before the fix: no copy, and the body read `Pet` with `secret` through `Holder.pet`.
    const { spec } = narrow(input);
    expect(modelLines(spec)).toEqual([
      'Holder { pet: PetPublicClient }',
      'Pet { name, secret }',
      'PetPublicClient { name }',
    ]);
    expect(bodies(spec)).toEqual([`POST /pets/import: ${JSON_TYPE}: Holder`]);
    // The response reads the model of the document.
    expect(opAt(spec, 'POST /pets/import').response).toEqual(ref('Pet'));
    expect(find(spec, 'Pet')).toBe(find(input, 'Pet'));
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  it('strips each schema below a property of the body: an inline object, array items, map values, an allOf base', async () => {
    // The parser gives a model to an inline object. So the property of the body is a field with the type
    // of that model, and the run did not read it.
    const credentials = object({ client_id: text, secret: text });
    const input = await parse(
      document(
        openapi,
        { '/pets/import': importPetPath(content(schemaRef('Holder'))) },
        {
          Holder: object({
            name: text,
            credentials,
            fallbacks: { type: 'array', items: credentials },
            byTenant: { type: 'object', additionalProperties: schemaRef('Tenant') },
            device: schemaRef('Device'),
          }),
          Tenant: object({ id: text, secret: text }),
          Device: { allOf: [schemaRef('Base'), object({ code: text })] },
          Base: object({ secret: text, issued: text }),
        },
      ),
    );
    expect(declaring(narrow(input, undefined, {}).spec)).toEqual([
      'Tenant',
      'Device',
      'Base',
      'HolderCredential',
      'HolderFallback',
    ]);
    // Before the fix: each of the five models kept `secret`.
    const { spec } = narrow(input);
    expect(modelLines(spec)).toEqual([
      'Holder { name, credentials: HolderCredential, fallbacks: HolderFallback[], byTenant: map of Tenant, device: Device }',
      'Tenant { id }',
      'Device { issued, code } extends Base',
      'Base { issued }',
      'HolderCredential { client_id }',
      'HolderFallback { client_id }',
    ]);
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  it('gives the copy with every variant a field that refers to the copy with every variant (candidate 2 of #824)', async () => {
    // `createPet` is kept through `Dog`, sends `NewPet` and returns it. `importPet` carries the mark and sends `NewPet`.
    const input = await parse(
      document(
        openapi,
        {
          '/pets': createPetPath(content(schemaRef('NewPet')), schemaRef('NewPet')),
          '/pets/import': importPetPath(content(schemaRef('NewPet'))),
        },
        friendSchemas(),
      ),
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient`,
      `POST /pets/import: ${JSON_TYPE}: NewPetPublicClientAllVariants`,
    ]);
    // Before the fix: `DogPublicClientAllVariants { breed, friend: NewPet }`, and `NewPet` reads `Dog` and
    // `Cat` with `secret`.
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Dog { breed, secret, friend: NewPet }",
        "DogPublicClientAllVariants { breed, friend: NewPetPublicClientAllVariants }",
        "DogPublicClient { breed, friend: NewPetPublicClient }",
        "Cat { indoor, secret }",
        "CatPublicClient { indoor }",
        "NewPet = Dog | Cat",
        "NewPetPublicClientAllVariants = DogPublicClientAllVariants | CatPublicClient",
        "NewPetPublicClient = DogPublicClient",
      ]
    `);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['DogPublicClient', 'NewPetPublicClient']);
    expect(bodyReach(spec, 'POST /pets/import')).toEqual([
      'CatPublicClient',
      'DogPublicClientAllVariants',
      'NewPetPublicClientAllVariants',
    ]);
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
    for (const name of ['Dog', 'Cat', 'NewPet']) expect(find(spec, name)).toBe(find(input, name));
  });

  it('strips a model that a body reaches through a field of a model in a field (candidate 3 of #824)', async () => {
    // `POST /inline` sends an inline union `(Dog | Cat)`, and is kept through `Dog`. `Dog.toy` is `Toy`,
    // and `Bone.owner` is `NewPet`. So the body reaches `Cat` again, through `Bone.owner`.
    const input = await parse(
      document(
        openapi,
        {
          '/inline': {
            post: {
              operationId: 'inlinePet',
              tags: ['Pets'],
              requestBody: content({ oneOf: [schemaRef('Dog'), schemaRef('Cat')] }),
              responses: responses(),
            },
          },
        },
        {
          Dog: object({ breed: text, secret: text, toy: schemaRef('Toy') }, MARK),
          Cat: object({ indoor: { type: 'boolean' }, secret: text }),
          NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
          Ball: object({ size: text, secret: text }, MARK),
          Bone: object({ secret: text, owner: schemaRef('NewPet') }),
          Toy: { oneOf: [schemaRef('Ball'), schemaRef('Bone')] },
        },
      ),
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /inline: ${JSON_TYPE}: inline (Dog)`]);
    expect(bodyReach(spec, 'POST /inline')).toEqual(['Ball', 'Bone', 'Cat', 'Dog', 'NewPet', 'Toy']);
    // Before the fix: `Cat`, `Ball` and `Bone` kept `secret`.
    expect(declaring(spec)).toEqual([]);
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  it('gives a member of a body group the type of the field of the stripped model', async () => {
    const groups = {
      'x-mutually-exclusive-body-groups': {
        pet: { optional: false, variants: { dog: ['breed', 'home'], cat: ['indoor'] } },
      },
    };
    const body = content({ oneOf: [schemaRef('Dog'), schemaRef('Cat')] });
    const schemas = {
      Dog: object({ breed: text, secret: text, home: schemaRef('Home') }, MARK),
      Cat: object({ indoor: { type: 'boolean' }, secret: text }),
      Home: object({ address: text, secret: text }),
    };
    const members = (spec: ApiSpec, key: string): string[] =>
      (opAt(spec, key).parameterGroups ?? []).map(
        (g) =>
          `${g.name} (${g.wrapperName}): ${g.variants
            .map((v) => `${v.name} { ${v.parameters.map((p) => `${p.name}: ${show(p.type)}`).join(', ')} }`)
            .join(' | ')}`,
      );
    // `createPet` returns `Home`, so the bodies read the copy `HomePublicClient`.
    const input = await parse(
      document(
        openapi,
        {
          '/pets': createPetPath(body, schemaRef('Home'), groups),
          '/pets/import': importPetPath(body, undefined, groups),
        },
        schemas,
      ),
    );
    const { spec } = narrow(input);
    expect(line(find(spec, 'Dog'))).toBe('Dog { breed, home: HomePublicClient }');
    // Before the fix: `home: Home` in the model and in the two groups, and `Home` has `secret`.
    expect(members(spec, 'POST /pets')).toEqual(['pet (createPet_pet): dog { breed: string, home: HomePublicClient }']);
    expect(members(spec, 'POST /pets/import')).toEqual([
      'pet (pet): dog { breed: string, home: HomePublicClient } | cat { indoor: boolean }',
    ]);
    // The member has the type of the field of the model that the body sends.
    const home = find(spec, 'Dog').fields.find((f) => f.name === 'home');
    expect(opAt(spec, 'POST /pets').parameterGroups![0].variants[0].parameters[1].type).toEqual(home?.type);
    // Without a response that reads `Home`, the model changes in place and the member keeps its type.
    const inPlace = await parse(
      document(
        openapi,
        { '/pets': createPetPath(body, undefined, groups), '/pets/import': importPetPath(body, undefined, groups) },
        schemas,
      ),
    );
    const plain = narrow(inPlace);
    expect(line(find(plain.spec, 'Home'))).toBe('Home { address }');
    expect(members(plain.spec, 'POST /pets')).toEqual(['pet (createPet_pet): dog { breed: string, home: Home }']);
    // The group of the operation with the mark keeps its wrapper name, as without the option.
    expect(members(narrow(inPlace, undefined, {}).spec, 'POST /pets/import')).toEqual(
      members(plain.spec, 'POST /pets/import'),
    );
  });

  it('gives an emitter no model with the field for a request body', async () => {
    const written: string[] = [];
    const emitter: Emitter = {
      language: 'test-lang',
      generateModels: (models) => {
        written.push(...models.map(line));
        return [];
      },
      generateEnums: () => [],
      generateResources: (services) => {
        written.push(...services.flatMap((s) => s.operations).map((o) => `${keyOf(o)}: ${show(o.requestBody)}`));
        return [];
      },
      generateClient: () => [],
      generateErrors: () => [],
      generateTests: () => [],
      fileHeader: () => '# generated',
    };
    const doc = document(
      openapi,
      { '/pets/import': importPetPath(content(schemaRef('Holder')), schemaRef('Pet')) },
      { Holder: object({ pet: schemaRef('Pet') }), Pet: object({ name: text, secret: text }) },
    );
    await generate(await parse(doc), emitter, {
      namespace: 'Pets',
      outputDir: '/nonexistent',
      dryRun: true,
      publicClient: true,
      publicClientOmitFields: [SECRET],
    });
    expect(written.sort()).toEqual([
      'Holder { pet: PetPublicClient }',
      'POST /pets/import: Holder',
      'Pet { name, secret }',
      'PetPublicClient { name }',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The members of a body group
// ---------------------------------------------------------------------------

describe.each(['3.0.3', '3.1.0'])(
  '#g01: a member of a body group is a field of the stripped body, OpenAPI %s',
  (openapi) => {
    // A member has the type of the field that it names. `Dog.owner` and `Cat.owner` are inline objects, so
    // the parser gives each a model (`DogOwner`, `CatOwner`), and each of those declares `secret`.
    const owner = object({ id: text, secret: text });
    const schemas = {
      Dog: object({ breed: text, secret: text, owner }, MARK),
      Cat: object({ indoor: { type: 'boolean' }, secret: text, owner }),
      NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
      AnyPet: { anyOf: [schemaRef('Dog'), schemaRef('Cat')] },
    };
    const groups = {
      'x-mutually-exclusive-body-groups': {
        pet: {
          optional: false,
          variants: { dog: ['breed', 'owner'], cat: ['indoor', 'owner'], both: ['owner', 'secret'] },
        },
      },
    };
    const BODIES: [string, unknown][] = [
      ['a oneOf of two components', { oneOf: [schemaRef('Dog'), schemaRef('Cat')] }],
      ['a oneOf component', schemaRef('NewPet')],
      ['an anyOf of two components', { anyOf: [schemaRef('Dog'), schemaRef('Cat')] }],
      ['an anyOf component', schemaRef('AnyPet')],
      ['a oneOf of two inline objects', { oneOf: [schemas.Dog, schemas.Cat] }],
      ['one model', schemaRef('Dog')],
    ];
    const READERS: [string, unknown][] = [
      ['no response reads a model', undefined],
      ['createPet returns Dog', schemaRef('Dog')],
      ['createPet returns the union component', schemaRef('NewPet')],
    ];
    const cases = BODIES.flatMap(([body, schema]) =>
      READERS.flatMap(([reader, response]) =>
        [false, true].map(
          (marked) =>
            [
              `the body is ${body}; ${reader}; ${marked ? 'with' : 'without'} importPet`,
              schema,
              response,
              marked,
            ] as const,
        ),
      ),
    );

    const members = (spec: ApiSpec, key: string): string[] =>
      (opAt(spec, key).parameterGroups ?? []).map(
        (g) =>
          `${g.name} (${g.wrapperName}): ${g.variants
            .map((v) => `${v.name} { ${v.parameters.map((p) => `${p.name}: ${show(p.type)}`).join(', ')} }`)
            .join(' | ')}`,
      );

    it.each(cases)('%s', async (_label, schema, response, marked) => {
      const input = await parse(
        document(
          openapi,
          {
            '/pets': createPetPath(content(schema), response, groups),
            ...(marked ? { '/pets/import': importPetPath(content(schema), undefined, groups) } : {}),
          },
          schemas,
        ),
      );
      // Without the option, each member has the type of the field that it names.
      const plain = narrow(input, undefined, {});
      expect(membersNotOfTheBody(plain.spec)).toEqual([]);
      for (const omit of [[SECRET], [SECRET, 'id']]) {
        const once = narrow(input, undefined, { omitFields: omit });
        // No body and no member of a body group reaches an omitted field, and no member has an omitted name.
        expect(omittedInBodies(once.spec, omit)).toEqual([]);
        expect(omittedInGroups(once.spec, omit)).toEqual([]);
        // Each member has the type of the field of the stripped body: the copy, when the run made one.
        expect(membersNotOfTheBody(once.spec)).toEqual([]);
        // The run of #826: no option, then the option, gives the result of one run.
        expect(toPublicClientSurface(plain.spec, plain.operationHints, { omitFields: omit })).toEqual(once);
      }
    });

    it('gives a member the copy of the inline object of its field, when a response reads the variant', async () => {
      const body = content({ oneOf: [schemaRef('Dog'), schemaRef('Cat')] });
      const input = await parse(
        document(
          openapi,
          {
            '/pets': createPetPath(body, schemaRef('Dog'), groups),
            '/pets/import': importPetPath(body, undefined, groups),
          },
          schemas,
        ),
      );
      // Without the option: `owner: DogOwner`, and `DogOwner` has `secret`.
      expect(members(narrow(input, undefined, {}).spec, 'POST /pets')).toEqual([
        'pet (createPet_pet): dog { breed: string, owner: DogOwner } | both { owner: DogOwner, secret: string }',
      ]);
      const { spec } = narrow(input);
      // The response reads `Dog` and `DogOwner`, so the bodies read the copies.
      expect(modelLines(spec).filter((text) => /^(Dog|Cat)/.test(text))).toEqual([
        'Dog { breed, secret, owner: DogOwner }',
        'DogPublicClient { breed, owner: DogOwnerPublicClient }',
        'Cat { indoor, owner: CatOwner }',
        'CatOwner { id }',
        'DogOwner { id, secret }',
        'DogOwnerPublicClient { id }',
      ]);
      expect(members(spec, 'POST /pets')).toEqual([
        'pet (createPet_pet): dog { breed: string, owner: DogOwnerPublicClient } | both { owner: DogOwnerPublicClient }',
      ]);
      // `importPet` reads the member from the last variant that declares it: `Cat.owner`, in place.
      expect(members(spec, 'POST /pets/import')).toEqual([
        'pet (pet): dog { breed: string, owner: CatOwner } | cat { indoor: boolean, owner: CatOwner } | both { owner: CatOwner }',
      ]);
    });
  },
);

// ---------------------------------------------------------------------------
// Each way to reach a model
// ---------------------------------------------------------------------------

/** Marked as a whole: it sends `body` with every variant. */
const importPet = (body: TypeRef = ref('Holder'), extra: Partial<Operation> = {}): Operation =>
  op('post', '/pets/import', { ...PUBLIC, requestBody: body, ...extra });
/** `Leaf` declares the omitted field. */
const leaf = (): Model => model('Leaf', ['id', SECRET]);

describe('#g01: each way that a request body reaches a model', () => {
  /** `Holder` with one field, and the models between that field and `Leaf`. */
  const FIELDS: [string, Field, Model[], string][] = [
    ['a field', field('leaf', ref('Leaf')), [], 'leaf: Leaf'],
    ['a nullable field', field('leaf', nullable(ref('Leaf'))), [], 'leaf: Leaf | null'],
    ['the items of an array', field('leaves', array(ref('Leaf'))), [], 'leaves: Leaf[]'],
    ['the values of a map', field('byId', mapOf(ref('Leaf'))), [], 'byId: map of Leaf'],
    ['an inline union', field('either', inline(ref('Leaf'), STRING)), [], 'either: inline (Leaf | string)'],
    [
      'an array of a nullable inline union',
      field('pack', array(nullable(inline(ref('Other'), ref('Leaf'))))),
      [model('Other', ['id'])],
      'pack: inline (Other | Leaf) | null[]',
    ],
    ['a map of arrays', field('groups', mapOf(array(ref('Leaf')))), [], 'groups: map of Leaf[]'],
  ];

  it.each(FIELDS)('strips a model that a body reaches through %s, in place', (_label, added, more, shown) => {
    const input = api([svc('Pets', [importPet()])], [model('Holder', ['id', added]), leaf(), ...more]);
    const { spec } = narrow(input);
    expect(line(find(spec, 'Holder'))).toBe(`Holder { id, ${shown} }`);
    expect(line(find(spec, 'Leaf'))).toBe('Leaf { id }');
    expect(spec.models.map((m) => m.name)).toEqual(input.models.map((m) => m.name));
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  it.each(FIELDS)('copies that model when a response reads it: through %s', (_label, added, more, shown) => {
    const input = api(
      [svc('Pets', [importPet(ref('Holder'), { response: ref('Leaf') })])],
      [model('Holder', ['id', added]), leaf(), ...more],
    );
    const { spec } = narrow(input);
    expect(line(find(spec, 'Holder'))).toBe(`Holder { id, ${shown.replace('Leaf', 'LeafPublicClient')} }`);
    expect(line(find(spec, 'LeafPublicClient'))).toBe('LeafPublicClient { id }');
    expect(find(spec, 'Leaf')).toBe(find(input, 'Leaf'));
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  /** A model between `Holder.mid` and `Leaf`. */
  const DEEPER: [string, Model[], string[]][] = [
    [
      'a field of a model in a field, three times',
      [model('Mid', [field('next', ref('Low'))]), model('Low', [field('last', ref('Leaf'))])],
      ['Mid { next: Low }', 'Low { last: Leaf }'],
    ],
    [
      'a variant of a union component in a field',
      [union('Mid', ['Leaf', 'Other']), model('Other', ['id'])],
      ['Mid = Leaf | Other [leaf: Leaf, other: Other]', 'Other { id }'],
    ],
    [
      'a base of a model in a field',
      [model('Mid', ['id', field(SECRET, STRING, { inheritedFrom: ref('Leaf') })], { bases: [ref('Leaf')] })],
      ['Mid { id } extends Leaf'],
    ],
    [
      'the discriminator mapping of a model in a field',
      [model('Mid', ['kind'], { discriminator: { property: 'kind', mapping: { leaf: 'Leaf' } } })],
      ['Mid { kind } [leaf: Leaf]'],
    ],
    [
      'a model that refers to itself',
      [model('Mid', [SECRET, field('next', ref('Mid')), field('leaf', ref('Leaf'))])],
      ['Mid { next: Mid, leaf: Leaf }'],
    ],
  ];

  it.each(DEEPER)('strips a model that a body reaches through %s', (_label, between, lines) => {
    const models = [model('Holder', [field('mid', ref('Mid'))]), ...between, leaf()];
    const input = api([svc('Pets', [importPet()])], models);
    const { spec } = narrow(input);
    expect(modelLines(spec)).toEqual(['Holder { mid: Mid }', ...lines, 'Leaf { id }']);
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  it.each(DEEPER)('copies each model on the way when a response reads them: through %s', (_label, between) => {
    const models = [model('Holder', [field('mid', ref('Mid'))]), ...between, leaf()];
    const input = api([svc('Pets', [importPet(ref('Holder'), { response: ref('Mid') })])], models);
    const { spec } = narrow(input);
    // `Holder` changes in place, and refers to the copy.
    expect(line(find(spec, 'Holder'))).toBe('Holder { mid: MidPublicClient }');
    // Each model that the response reads is the model of the document.
    for (const name of reach([ref('Mid')], input.models)) expect(find(spec, name)).toBe(find(input, name));
    // The body reaches copies only, and each copy is the model without the field.
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
    const plain = narrow(input, undefined, {}).spec;
    expect(
      sameBodies(
        bodyRefs(opAt(spec, 'POST /pets/import')),
        byName(spec),
        bodyRefs(opAt(plain, 'POST /pets/import')),
        byName(plain),
        [SECRET],
      ),
    ).toBe(true);
    // A model on the way that reaches no omitted field has no copy.
    expect(spec.models.map((m) => m.name).filter((name) => name === 'OtherPublicClient')).toEqual([]);
  });

  /** The body itself, with the entry that the surface must have when a response reads `Leaf`. */
  const BODIES: [string, TypeRef, string][] = [
    ['an array', array(ref('Leaf')), 'LeafPublicClient[]'],
    ['a nullable array', nullable(array(ref('Leaf'))), 'LeafPublicClient[] | null'],
    ['a map', mapOf(ref('Leaf')), 'map of LeafPublicClient'],
    ['an array of an inline union', array(inline(ref('Leaf'), STRING)), 'inline (LeafPublicClient | string)[]'],
    [
      'an inline union with an array variant',
      inline(array(ref('Leaf')), STRING),
      'inline (LeafPublicClient[] | string)',
    ],
  ];

  it.each(BODIES)('strips the model of a body that is %s', (_label, body, shown) => {
    const inPlace = narrow(api([svc('Pets', [importPet(body)])], [leaf()]));
    expect(modelLines(inPlace.spec)).toEqual(['Leaf { id }']);
    // Before the fix, the run did not read such a body, and made no copy for it.
    const copied = narrow(api([svc('Pets', [importPet(body, { response: ref('Leaf') })])], [leaf()]));
    expect(bodies(copied.spec)).toEqual([`POST /pets/import: ${shown}`]);
    expect(modelLines(copied.spec)).toEqual(['Leaf { id, secret }', 'LeafPublicClient { id }']);
  });

  it('strips the models of each media type', () => {
    // The JSON body reaches `Leaf` through a field, and the form body through the items of an array.
    const models = [model('Holder', [field('leaf', ref('Leaf'))]), leaf(), model('Twig', [SECRET, 'id'])];
    const body = withBodies([
      [JSON_TYPE, ref('Holder')],
      [FORM_TYPE, array(ref('Twig'))],
    ]);
    const input = api(
      [svc('Pets', [op('post', '/pets/import', { ...PUBLIC, ...body, response: ref('Twig') })])],
      models,
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets/import: ${JSON_TYPE}: Holder; ${FORM_TYPE}: TwigPublicClient[]`]);
    expect(modelLines(spec)).toEqual([
      'Holder { leaf: Leaf }',
      'Leaf { id }',
      'Twig { secret, id }',
      'TwigPublicClient { id }',
    ]);
    // `requestBody` still shares the type of the entry that it was read from.
    const kept = opAt(spec, 'POST /pets/import');
    expect(kept.requestBody).toBe(kept.requestBodyContents![0].type);
  });

  it('follows a field of a variant that an operation kept through its variants sends', () => {
    // `createPet` is kept through `Dog`. `Dog.home` is `Home`, and `Cat.vet` is `Vet`.
    const models = [
      model('Dog', ['kind', SECRET, field('home', ref('Home'))], PUBLIC),
      model('Cat', ['kind', SECRET, field('vet', ref('Vet'))]),
      union('NewPet', ['Dog', 'Cat']),
      model('Home', ['address', SECRET]),
      model('Vet', ['name', SECRET]),
    ];
    const input = api([svc('Pets', [op('post', '/pets', { requestBody: ref('NewPet') })])], models);
    const { spec } = narrow(input);
    expect(bodyReach(spec, 'POST /pets')).toEqual(['Dog', 'Home', 'NewPet']);
    // The body does not reach the variant that left, or the model behind its field: the two keep the field.
    expect(declaring(spec)).toEqual(['Cat', 'Vet']);
  });
});

// ---------------------------------------------------------------------------
// Each reader as written
// ---------------------------------------------------------------------------

describe('#g01: a model that another place reads keeps its fields there', () => {
  const models = (): Model[] => [
    model('Holder', [field('leaf', ref('Leaf'))]),
    leaf(),
    model('Wrap', [field('leaf', ref('Leaf'))]),
  ];

  const READERS: [string, Partial<Operation>][] = [
    ['a response', { response: ref('Leaf') }],
    ['an error response', { errors: [{ statusCode: 400, type: ref('Leaf') }] }],
    ['a query parameter', { queryParams: [{ name: 'like', type: ref('Leaf'), required: false }] }],
    ['a response header', { responseHeaders: [{ name: 'X-Leaf', type: ref('Leaf'), required: false }] }],
    ['a field of a model that a response reads', { response: ref('Wrap') }],
    ['an array that a response returns', { response: array(ref('Leaf')) }],
  ];

  it.each(READERS)('copies the model when %s of the same operation reads it', (_label, reader) => {
    const input = api([svc('Pets', [importPet(ref('Holder'), reader)])], models());
    const { spec } = narrow(input);
    expect(line(find(spec, 'Holder'))).toBe('Holder { leaf: LeafPublicClient }');
    expect(find(spec, 'Leaf')).toBe(find(input, 'Leaf'));
    expect(find(spec, 'Wrap')).toBe(find(input, 'Wrap'));
    expect(declaring(spec)).toEqual(['Leaf']);
    // The reader keeps its reference.
    const kept = opAt(spec, 'POST /pets/import');
    expect(nonBodyRefs(kept)).toEqual(nonBodyRefs(opAt(input, 'POST /pets/import')));
    expect(kept.responseHeaders).toEqual(opAt(input, 'POST /pets/import').responseHeaders);
  });

  it('copies the model when another kept operation returns it, in each order of the operations', () => {
    const getLeaf = op('get', '/leaves', { ...PUBLIC, response: ref('Leaf') });
    const forward = narrow(api([svc('Pets', [importPet(), getLeaf])], models()));
    const backward = narrow(api([svc('Pets', [getLeaf, importPet()])], models().reverse()));
    expect(modelLines(forward.spec)).toEqual([
      'Holder { leaf: LeafPublicClient }',
      'Leaf { id, secret }',
      'LeafPublicClient { id }',
      'Wrap { leaf: Leaf }',
    ]);
    expect(modelLines(backward.spec).sort()).toEqual(modelLines(forward.spec).sort());
  });

  it('changes the model in place when only an operation that the surface drops reads it', () => {
    const dropped = op('get', '/admin/leaves', { response: ref('Leaf') });
    const { spec } = narrow(api([svc('Pets', [importPet(), dropped])], models()));
    expect(allOps(spec).map(keyOf)).toEqual(['POST /pets/import']);
    expect(modelLines(spec)).toEqual(['Holder { leaf: Leaf }', 'Leaf { id }', 'Wrap { leaf: Leaf }']);
  });

  it('does not change a model that no request body reaches', () => {
    // `Wrap` and `Lone` declare the field or refer to `Leaf`, and no body reaches them.
    const input = api([svc('Pets', [importPet()])], [...models(), model('Lone', [SECRET, field('leaf', ref('Leaf'))])]);
    const { spec } = narrow(input);
    expect(find(spec, 'Wrap')).toBe(find(input, 'Wrap'));
    expect(find(spec, 'Lone')).toBe(find(input, 'Lone'));
  });

  it('keeps the type of a parameter as written: a parameter is not a request body', () => {
    // The query parameter reads `Leaf` with its fields. A parameter with an omitted name is follow-up G02.
    const reader = { queryParams: [{ name: 'like', type: ref('Leaf'), required: false }] };
    const { spec } = narrow(api([svc('Pets', [importPet(ref('Holder'), reader)])], models()));
    expect(opAt(spec, 'POST /pets/import').queryParams).toEqual(reader.queryParams);
    expect(line(find(spec, 'Leaf'))).toBe('Leaf { id, secret }');
  });
});

// ---------------------------------------------------------------------------
// The copies of pass 2 and the names
// ---------------------------------------------------------------------------

/** `NewPet = Dog | Cat`, and `Dog` carries the mark. `changes` replaces a model of that name, and adds each other model. */
function pets(changes: Model[] = []): Model[] {
  const models = [
    model('Dog', ['kind', SECRET, NOTE], PUBLIC),
    model('Cat', ['kind', SECRET, NOTE]),
    union('NewPet', ['Dog', 'Cat']),
    model('Ball', ['kind', SECRET, NOTE], PUBLIC),
    model('Bone', ['kind', SECRET, NOTE]),
    union('Toy', ['Ball', 'Bone']),
    model('Holder', [SECRET, field('pet', ref('NewPet')), field('toys', array(ref('Toy')))]),
    model('Token', ['access_token']),
  ];
  const replaced = new Map(changes.map((m) => [m.name, m]));
  const names = new Set(models.map((m) => m.name));
  return [...models.map((m) => replaced.get(m.name) ?? m), ...changes.filter((m) => !names.has(m.name))];
}
const dogWith = (...fields: Field[]): Model => model('Dog', ['kind', SECRET, NOTE, ...fields], PUBLIC);
/** Kept through `Dog`: it sends `NewPet`. */
const createPet = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/pets', { requestBody: ref('NewPet'), ...extra });
/** Kept through `Ball`: it sends `Toy`. */
const sendToy = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/toys', { requestBody: ref('Toy'), ...extra });

describe('#g01: the copies of a narrowed body and the names', () => {
  it('gives a variant three models, and each field of a copy refers to a copy without the field', () => {
    // `Dog.friend` is `NewPet`. `createPet` sends `NewPet` narrowed and returns it; `importPet` sends every variant.
    const input = api(
      [svc('Pets', [createPet({ response: ref('NewPet') }), importPet(ref('NewPet'))])],
      pets([dogWith(field('friend', ref('NewPet')))]),
    );
    const { spec } = narrow(input);
    expect(modelLines(spec).filter((text) => /^(Dog|Cat|NewPet)/.test(text))).toEqual([
      'Dog { kind, secret, note, friend: NewPet }',
      'DogPublicClientAllVariants { kind, note, friend: NewPetPublicClientAllVariants }',
      'DogPublicClient { kind, note, friend: NewPetPublicClient }',
      'Cat { kind, secret, note }',
      'CatPublicClient { kind, note }',
      'NewPet = Dog | Cat [dog: Dog, cat: Cat]',
      'NewPetPublicClientAllVariants = DogPublicClientAllVariants | CatPublicClient [dog: DogPublicClientAllVariants, cat: CatPublicClient]',
      'NewPetPublicClient = DogPublicClient [dog: DogPublicClient]',
    ]);
    // The names are those of the run without the option, and the copies that the option adds.
    const plain = narrow(input, undefined, {}).spec.models.map((m) => m.name);
    const names = spec.models.map((m) => m.name);
    expect(names.filter((name) => plain.includes(name))).toEqual(plain);
    expect(names.filter((name) => !plain.includes(name))).toEqual([
      'DogPublicClientAllVariants',
      'CatPublicClient',
      'NewPetPublicClientAllVariants',
    ]);
  });

  it('gives a model behind a field of a narrowed copy the second name, when it has a narrowed copy too', () => {
    // `Dog.home` is `Home`, and `Home.pets` is `NewPet[]`. The narrowed body reads `HomePublicClient`.
    // `importPet` sends `Holder` and reaches `Home` as written, and a response reads `Home`.
    const models = pets([
      dogWith(field('home', ref('Home'))),
      model('Home', [SECRET, field('pets', array(ref('NewPet')))]),
    ]);
    const input = api([svc('Pets', [createPet({ response: ref('Home') }), importPet()])], models);
    const { spec } = narrow(input);
    expect(modelLines(spec).filter((text) => /^(Home|Holder|Dog)/.test(text))).toEqual([
      'Dog { kind, secret, note, home: Home }',
      'DogPublicClientAllVariants { kind, note, home: HomePublicClientAllVariants }',
      'DogPublicClient { kind, note, home: HomePublicClient }',
      'Holder { pet: NewPetPublicClientAllVariants, toys: Toy[] }',
      'Home { secret, pets: NewPet[] }',
      'HomePublicClientAllVariants { pets: NewPetPublicClientAllVariants[] }',
      'HomePublicClient { pets: NewPetPublicClient[] }',
    ]);
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  it('reads a model as written through a field of a narrowed copy, and gives that model one copy', () => {
    // The view of `createPet` does not change `Vet`. A response reads `Vet`, so the narrowed copy of
    // `Dog` and the body of `importPet` read one copy of `Vet` without the field.
    const models = pets([
      dogWith(field('friend', ref('NewPet')), field('vet', ref('Vet'))),
      model('Vet', ['name', SECRET]),
    ]);
    const input = api([svc('Pets', [createPet({ response: ref('NewPet') }), importPet(ref('Vet'))])], models);
    const { spec } = narrow(input);
    expect(line(find(spec, 'DogPublicClient'))).toBe(
      'DogPublicClient { kind, note, friend: NewPetPublicClient, vet: VetPublicClient }',
    );
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient', 'POST /pets/import: VetPublicClient']);
    expect(spec.models.map((m) => m.name).filter((name) => name.startsWith('Vet'))).toEqual(['Vet', 'VetPublicClient']);
  });

  it('gives a component of which each variant carries the mark two copies with the same content', () => {
    // No variant leaves, so the narrowed copy has the content of the component, and `Dog.friend` keeps the
    // name `NewPet` (#811). A response reads `NewPet`. So the field then reads the copy with every variant
    // and without the field, and the two copies have the same variants.
    const models = pets([dogWith(field('friend', ref('NewPet'))), model('Cat', ['kind', SECRET, NOTE], PUBLIC)]);
    const input = api([svc('Pets', [createPet({ response: ref('NewPet') })])], models);
    expect(modelLines(narrow(input, undefined, {}).spec).filter((text) => /^(Dog|Cat|NewPet)/.test(text))).toEqual([
      'Dog { kind, secret, note, friend: NewPet }',
      'Cat { kind, secret, note }',
      'NewPet = Dog | Cat [dog: Dog, cat: Cat]',
      'NewPetPublicClient = Dog | Cat [dog: Dog, cat: Cat]',
    ]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPetPublicClient']);
    expect(modelLines(spec).filter((text) => /^(Dog|Cat|NewPet)/.test(text))).toEqual([
      'Dog { kind, secret, note, friend: NewPet }',
      'DogPublicClient { kind, note, friend: NewPetPublicClientAllVariants }',
      'Cat { kind, secret, note }',
      'CatPublicClient { kind, note }',
      'NewPet = Dog | Cat [dog: Dog, cat: Cat]',
      'NewPetPublicClientAllVariants = DogPublicClient | CatPublicClient [dog: DogPublicClient, cat: CatPublicClient]',
      'NewPetPublicClient = DogPublicClient | CatPublicClient [dog: DogPublicClient, cat: CatPublicClient]',
    ]);
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  it('follows the copies with the targets of a split hint', () => {
    const models = pets([model('Holder', [SECRET, field('pet', ref('NewPet'))])]);
    const input = api([svc('Pets', [importPet(ref('Holder'), { response: ref('NewPet') })])], models);
    const hints: Record<string, OperationHint> = {
      'POST /pets/import': {
        inferFromClient: [SECRET, 'client_id'],
        defaults: { [SECRET]: 's', kind: 'x' },
        split: [
          { name: 'with_dog', targetVariant: 'Dog', exposedParams: [SECRET, 'kind'] },
          { name: 'with_cat', targetVariant: 'Cat', optionalParams: [SECRET] },
        ],
      },
    };
    const { operationHints } = narrow(input, hints);
    expect(operationHints).toEqual({
      'POST /pets/import': {
        inferFromClient: ['client_id'],
        defaults: { kind: 'x' },
        split: [
          { name: 'with_dog', targetVariant: 'DogPublicClient', exposedParams: ['kind'] },
          { name: 'with_cat', targetVariant: 'CatPublicClient', optionalParams: [] },
        ],
      },
    });
  });

  it('stops when the document has a model or an enum with the name of a copy that a field needs', () => {
    const models = [model('Holder', [field('leaf', ref('Leaf'))]), leaf()];
    const reader = { response: ref('Leaf') };
    const taken = api(
      [svc('Pets', [importPet(ref('Holder'), reader)])],
      [...models, model('LeafPublicClient', ['taken'])],
    );
    // Before the fix the run made no copy of `Leaf`, and gave a surface.
    expect(() => toPublicClientSurface(taken, undefined, OMIT)).toThrow(
      'public-client: Leaf is both request and response surface and would be copied as LeafPublicClient, but a model of that name already exists',
    );
    const asEnum = {
      ...api([svc('Pets', [importPet(ref('Holder'), reader)])], models),
      enums: [{ name: 'LeafPublicClient', values: [] }],
    };
    expect(() => toPublicClientSurface(asEnum, undefined, OMIT)).toThrow(
      'public-client: Leaf is both request and response surface and would be copied as LeafPublicClient, but an enum of that name already exists',
    );
    // The same documents give a surface without the option, and when no response reads `Leaf`.
    expect(modelLines(narrow(taken, undefined, {}).spec)).toEqual(modelLines(taken));
    const inPlace = api([svc('Pets', [importPet()])], [...models, model('LeafPublicClient', ['taken'])]);
    expect(modelLines(narrow(inPlace).spec)).toEqual([
      'Holder { leaf: Leaf }',
      'Leaf { id }',
      'LeafPublicClient { taken }',
    ]);
  });

  it('gives the engine each copy, and prunes a model that only a body read before', () => {
    const models = [model('Holder', [field('leaf', ref('Leaf'))]), leaf(), model('Lone', [SECRET])];
    const { spec } = narrow(api([svc('Pets', [importPet(ref('Holder'), { response: ref('Leaf') })])], models));
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect([...reachable.models].sort()).toEqual(['Holder', 'Leaf', 'LeafPublicClient']);
  });
});

// ---------------------------------------------------------------------------
// A field that leaves, and what it referred to
// ---------------------------------------------------------------------------

describe('#g01: an omitted field whose type is a model', () => {
  /** `Safe.secret` is `Key`, and `Key` declares `secret` and `note`. Only that field refers to `Key`. */
  const safes = (): Model[] => [
    model('Holder', [field('safe', ref('Safe'))]),
    model('Safe', ['id', field(SECRET, ref('Key'))]),
    model('Key', ['id', SECRET, NOTE]),
  ];

  it('does not read the model behind a field that leaves: the body does not reach it', () => {
    const input = api([svc('Pets', [importPet()])], safes());
    const { spec } = narrow(input);
    expect(modelLines(spec)).toEqual(['Holder { safe: Safe }', 'Safe { id }', 'Key { id, secret, note }']);
    expect(bodyReach(spec, 'POST /pets/import')).toEqual(['Holder', 'Safe']);
    expect(find(spec, 'Key')).toBe(find(input, 'Key'));
    expect(omittedInBodies(spec, [SECRET])).toEqual([]);
  });

  it('makes no copy of that model when a response reads it', () => {
    const input = api([svc('Pets', [importPet(ref('Holder'), { response: ref('Key') })])], safes());
    const { spec } = narrow(input);
    expect(spec.models.map((m) => m.name)).toEqual(['Holder', 'Safe', 'Key']);
    // So a model of the document named `KeyPublicClient` does not stop the run.
    const taken = api(
      [svc('Pets', [importPet(ref('Holder'), { response: ref('Key') })])],
      [...safes(), model('KeyPublicClient', ['taken'])],
    );
    expect(narrow(taken).spec.models.map((m) => m.name)).toEqual(['Holder', 'Safe', 'Key', 'KeyPublicClient']);
  });

  it('strips the model when another field of the body reaches it too', () => {
    const models = [...safes(), model('Ring', [field('key', ref('Key'))])];
    models[0] = model('Holder', [field('safe', ref('Safe')), field('ring', ref('Ring'))]);
    const { spec } = narrow(api([svc('Pets', [importPet()])], models));
    expect(line(find(spec, 'Key'))).toBe('Key { id, note }');
  });

  it('gives two runs the models of one run for each kept operation, when a later run omits the field that reaches a model', () => {
    // Left as it is. The first run omits `note`, reaches `Key` through `Safe.secret`, and strips `Key`.
    // The second run omits `secret`: `Safe.secret` leaves, and no body reaches `Key`. One run with the
    // two names does not reach `Key`, and leaves it as written. So the two results differ in `Key`,
    // which no kept operation reads.
    const input = api([svc('Pets', [importPet()])], safes());
    const first = toPublicClientSurface(input, undefined, { omitFields: [NOTE] });
    expect(line(find(first.spec, 'Key'))).toBe('Key { id, secret }');
    const second = toPublicClientSurface(first.spec, first.operationHints, { omitFields: [SECRET] });
    const one = toPublicClientSurface(input, undefined, { omitFields: [NOTE, SECRET] });
    expect(line(find(second.spec, 'Key'))).toBe('Key { id, secret }');
    expect(line(find(one.spec, 'Key'))).toBe('Key { id, secret, note }');
    // Each other model is the same, and the engine prunes `Key` in the two.
    const withoutKey = (spec: ApiSpec): ApiSpec => ({ ...spec, models: spec.models.filter((m) => m.name !== 'Key') });
    expect(withoutKey(second.spec)).toEqual(withoutKey(one.spec));
    for (const spec of [second.spec, one.spec]) {
      const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
      expect([...reachable.models].sort()).toEqual(['Holder', 'Safe']);
    }
    // The other order of the two runs gives the result of one run.
    const secretFirst = toPublicClientSurface(input, undefined, { omitFields: [SECRET] });
    expect(toPublicClientSurface(secretFirst.spec, secretFirst.operationHints, { omitFields: [NOTE] })).toEqual(one);
  });
});

// ---------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------

/** How the models refer to each other. */
const LINKS: [string, () => Model[]][] = [
  ['no reference', () => pets()],
  ['Dog.friend: NewPet', () => pets([dogWith(field('friend', ref('NewPet')))])],
  ['Dog.friends: NewPet[] | null', () => pets([dogWith(field('friends', nullable(array(ref('NewPet')))))])],
  ['Dog.byName: map of NewPet', () => pets([dogWith(field('byName', mapOf(ref('NewPet'))))])],
  ['Dog.either: inline (NewPet | string)', () => pets([dogWith(field('either', inline(ref('NewPet'), STRING)))])],
  ['Dog.toy: Toy', () => pets([dogWith(field('toy', ref('Toy')))])],
  [
    'Dog.home: Home, Home.pets: NewPet[]',
    () =>
      pets([dogWith(field('home', ref('Home'))), model('Home', [field('pets', array(ref('NewPet'))), SECRET, NOTE])]),
  ],
  [
    'Dog and Cat extend Animal, Animal.friend: NewPet',
    () => {
      const inherited = { inheritedFrom: ref('Animal') };
      const animal = (name: string, extra: Partial<Model> = {}): Model =>
        model(name, ['kind', field(SECRET, STRING, inherited), NOTE, field('friend', ref('NewPet'), inherited)], {
          bases: [ref('Animal')],
          ...extra,
        });
      return pets([animal('Dog', PUBLIC), animal('Cat'), model('Animal', [SECRET, field('friend', ref('NewPet'))])]);
    },
  ],
  [
    'Dog.tag: Tag, and the mapping of Tag names NewPet',
    () =>
      pets([
        dogWith(field('tag', ref('Tag'))),
        model('Tag', ['kind', NOTE], { discriminator: { property: 'kind', mapping: { pet: 'NewPet' } } }),
      ]),
  ],
  [
    'Cat.vet: Vet (the variant that leaves)',
    () => pets([model('Cat', ['kind', SECRET, NOTE, field('vet', ref('Vet'))]), model('Vet', ['name', SECRET, NOTE])]),
  ],
  [
    'Dog.toy: Toy, Bone.owner: NewPet',
    () =>
      pets([dogWith(field('toy', ref('Toy'))), model('Bone', ['kind', SECRET, NOTE, field('owner', ref('NewPet'))])]),
  ],
  [
    'Dog.vet: Vet, Vet.clinic: Clinic, Clinic.vets: Vet[]',
    () =>
      pets([
        dogWith(field('vet', ref('Vet'))),
        model('Vet', ['name', NOTE, field('clinic', nullable(ref('Clinic')))]),
        model('Clinic', [SECRET, field('vets', array(ref('Vet')))]),
      ]),
  ],
];

/** The operations kept through their variants. */
const SENDERS: [string, () => Operation[]][] = [
  ['no operation kept through its variants', () => []],
  ['createPet sends NewPet', () => [createPet()]],
  [
    'createPet sends NewPet as JSON and Holder as a form',
    () => [
      createPet(
        withBodies([
          [JSON_TYPE, ref('NewPet')],
          [FORM_TYPE, ref('Holder')],
        ]),
      ),
    ],
  ],
  ['an inline union (Dog | Cat)', () => [op('post', '/pets', { requestBody: inline(ref('Dog'), ref('Cat')) })]],
  ['createPet sends NewPet, and sendToy sends Toy', () => [createPet(), sendToy()]],
  [
    'createPet sends NewPet as JSON and NewPet[] as a form',
    () => [
      createPet(
        withBodies([
          [JSON_TYPE, ref('NewPet')],
          [FORM_TYPE, array(ref('NewPet'))],
        ]),
      ),
    ],
  ],
];

/** The operation marked as a whole. */
const MARKED: [string, () => Operation[]][] = [
  ['no operation with the mark', () => []],
  ['importPet sends NewPet', () => [importPet(ref('NewPet'))]],
  ['importPet sends Holder', () => [importPet(ref('Holder'))]],
  ['importPet sends Holder[] | null', () => [importPet(nullable(array(ref('Holder'))))]],
  ['importPet sends a map of Dog', () => [importPet(mapOf(ref('Dog')))]],
];

/** A reader outside the bodies, on the last operation with a body or in an operation of its own. */
const READERS: [string, (operations: Operation[]) => Operation[]][] = [
  ['no other reader', (ops) => ops],
  ['a response reads NewPet', (ops) => [...ops.slice(0, -1), { ...ops[ops.length - 1], response: ref('NewPet') }]],
  ['a response reads Holder', (ops) => [...ops.slice(0, -1), { ...ops[ops.length - 1], response: ref('Holder') }]],
  [
    'an error reads Toy, and a query parameter reads Dog',
    (ops) => [
      ...ops.slice(0, -1),
      {
        ...ops[ops.length - 1],
        errors: [{ statusCode: 400, type: ref('Toy') }],
        queryParams: [{ name: 'like', type: ref('Dog'), required: false }],
      },
    ],
  ],
  [
    'an operation that the surface drops returns NewPet',
    (ops) => [...ops, op('get', '/admin/pets', { response: ref('NewPet') })],
  ],
];

const HINTS = (operations: Operation[]): Record<string, OperationHint> =>
  Object.fromEntries(
    operations
      .filter((o) => o.requestBody)
      .map((o) => [
        keyOf(o),
        {
          inferFromClient: [SECRET, 'client_id'],
          defaults: { [SECRET]: 's', kind: 'x' },
          split: [
            { name: 'with_dog', targetVariant: 'Dog', exposedParams: [SECRET, 'kind'] },
            { name: 'with_cat', targetVariant: 'Cat', inferFromClient: [SECRET] },
            { name: 'with_ball', targetVariant: 'Ball', optionalParams: [SECRET] },
            { name: 'with_bone', targetVariant: 'Bone', defaults: { [SECRET]: 's' } },
          ],
        },
      ]),
  );

describe('#g01: no model that a request body of the surface reaches has an omitted field', () => {
  const cases = LINKS.flatMap(([link, models]) =>
    SENDERS.flatMap(([sender, narrowed]) =>
      MARKED.flatMap(([marked, whole]) =>
        READERS.flatMap(([reader, withReader]) => {
          const operations = (): Operation[] => [...whole(), ...narrowed()];
          if (operations().length === 0) return [];
          return [
            [
              `${link}; ${sender}; ${marked}; ${reader}`,
              () => api([svc('Pets', withReader(operations()))], models()),
            ] as const,
          ];
        }),
      ),
    ),
  );

  const surfaceOf = (input: ApiSpec, hints: Record<string, OperationHint> | undefined, runs: string[][]) =>
    runs.reduce<PublicClientSurface>(
      (surface, omitFields) => toPublicClientSurface(surface.spec, surface.operationHints, { omitFields }),
      { spec: input, operationHints: hints },
    );

  it.each(cases)('%s', (_label, build) => {
    const input = build();
    const hints = HINTS(allOps(input));
    const plain = narrow(input, hints, {});
    const plainModels = byName(plain.spec);
    for (const omit of [[SECRET], [SECRET, NOTE]]) {
      const { spec, operationHints } = narrow(input, hints, { omitFields: omit });
      const out = byName(spec);

      // 1. No model that a request body reaches has an omitted field.
      expect(omittedInBodies(spec, omit)).toEqual([]);

      expect(allOps(spec).map(keyOf)).toEqual(allOps(plain.spec).map(keyOf));
      for (const kept of allOps(spec)) {
        const written = opAt(input, keyOf(kept));
        const before = opAt(plain.spec, keyOf(kept));
        // 2. The option removes fields and gives other names, and nothing else, at each depth: each body
        //    is the body of the run without the option, without the omitted fields.
        expect(sameBodies(bodyRefs(kept), out, bodyRefs(before), plainModels, omit)).toBe(true);
        // 3. Each reader outside the bodies reads the models of the document.
        expect(nonBodyRefs(kept)).toEqual(nonBodyRefs(written));
        for (const name of reach(nonBodyRefs(written), input.models)) expect(out.get(name)).toBe(find(input, name));
        // 4. Each `split` wrapper targets the model that the wrapper of the run without the option
        //    targets, or its copy, and that model has no omitted field when a body reaches it.
        const wrappers = operationHints?.[keyOf(kept)]?.split ?? [];
        const wrappersBefore = plain.operationHints?.[keyOf(kept)]?.split ?? [];
        expect(wrappers.map((w) => w.name)).toEqual(wrappersBefore.map((w) => w.name));
        const reached = reach(bodyRefs(kept), spec.models);
        wrappers.forEach((wrapper, index) => {
          expect(wrapper.targetVariant.startsWith(wrappersBefore[index].targetVariant)).toBe(true);
          if (!reached.has(wrapper.targetVariant)) return;
          expect(out.get(wrapper.targetVariant)?.fields.filter((f) => omit.includes(f.name))).toEqual([]);
        });
        // 5. No hint names an omitted field.
        expect(JSON.stringify(operationHints?.[keyOf(kept)] ?? {})).not.toContain(`"${SECRET}"`);
      }

      // 6. A model that no request body reaches does not change.
      const bodyReached = reach(allOps(plain.spec).flatMap(bodyRefs), plain.spec.models);
      for (const m of plain.spec.models) if (!bodyReached.has(m.name)) expect(out.get(m.name)).toEqual(m);

      // 7. Each model of the run without the option is there, in order. Each copy comes after the
      //    model that it has the name of, and no two models have one name.
      const names = spec.models.map((m) => m.name);
      const plainNames = plain.spec.models.map((m) => m.name);
      expect(names.filter((name) => plainModels.has(name))).toEqual(plainNames);
      const documentNames = new Set(input.models.map((m) => m.name));
      names.forEach((name, index) => {
        if (documentNames.has(name)) return;
        const origin = names
          .slice(0, index)
          .reverse()
          .find((n) => documentNames.has(n));
        expect(name.startsWith(`${origin}PublicClient`)).toBe(true);
      });
      expect(new Set(names).size).toBe(names.length);

      // 8. The other order of the document gives the same models, bodies and hints.
      const reversed = narrow(
        {
          ...input,
          services: input.services.map((s) => ({ ...s, operations: [...s.operations].reverse() })),
          models: [...input.models].reverse(),
        },
        hints,
        { omitFields: omit },
      );
      expect(modelLines(reversed.spec).sort()).toEqual(modelLines(spec).sort());
      expect(bodies(reversed.spec).sort()).toEqual(bodies(spec).sort());
      expect(reversed.operationHints).toEqual(operationHints);
    }

    // 9. The runs of #826: the result of the runs is the result of one run with the names of all the runs.
    const one = toPublicClientSurface(input, hints, { omitFields: [SECRET, NOTE] });
    expect(surfaceOf(input, hints, [[], [SECRET, NOTE]])).toEqual(one);
    expect(surfaceOf(input, hints, [[SECRET], [NOTE]])).toEqual(one);
    expect(surfaceOf(input, hints, [[NOTE], [SECRET]])).toEqual(one);
    expect(surfaceOf(input, hints, [[], [SECRET], [NOTE]])).toEqual(one);
    expect(surfaceOf(input, hints, [[SECRET, NOTE], []])).toEqual(one);
  });
});
