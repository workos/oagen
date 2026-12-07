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
 * Issue #807: an operation that carries `x-public-client: true` keeps its
 * body as written. Before the fix, a union component that such an operation
 * sent lost its unmarked variants when another operation, kept through its
 * marked variants, sent the same component: the narrower changed the
 * component in place unless a response read it. Now the body of an operation
 * marked as a whole is a reader as a response is: the component keeps every
 * variant for it, and the narrowed bodies refer to `<Name>PublicClient`.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const SUFFIX = 'PublicClient';
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';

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

function field(name: string, type: TypeRef = { kind: 'primitive', type: 'string' }): Field {
  return { name, type, required: false };
}

function model(name: string, fields: (string | Field)[], extra: Partial<Model> = {}): Model {
  return { name, fields: fields.map((f) => (typeof f === 'string' ? field(f) : f)), ...extra } as Model;
}

function ref(name: string): TypeRef {
  return { kind: 'model', name };
}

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

/** `Dog` carries the mark; `Cat` does not. */
const pets = (): Model[] => [
  model('Cat', ['kind', 'name', 'secret']),
  model('Dog', ['kind', 'name', 'secret'], PUBLIC),
  union('NewPet', ['Dog', 'Cat']),
  model('Pet', ['id']),
];

/** The operation marked as a whole. */
const createPet = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/pets', { ...PUBLIC, requestBody: ref('NewPet'), response: ref('Pet'), ...extra });

/** The operation kept through `Dog`. */
const draftPet = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/pets/drafts', { requestBody: ref('NewPet'), response: ref('Pet'), ...extra });

function api(services: Service[], models: Model[] = pets()): ApiSpec {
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

/** `models` with each model of `changes` in the place of the one of that name, and the new ones at the end. */
function withModels(changes: Model[], models: Model[] = pets()): Model[] {
  const byName = new Map(changes.map((m) => [m.name, m]));
  const names = new Set(models.map((m) => m.name));
  return [...models.map((m) => byName.get(m.name) ?? m), ...changes.filter((m) => !names.has(m.name))];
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
  if (type.kind === 'union') return `inline (${type.variants.map((v) => show(v, [])).join(' | ')})`;
  if (type.kind === 'model') {
    const variants = models.find((m) => m.name === type.name)?.variants;
    return variants ? `${type.name} (${variants.map((v) => show(v, [])).join(' | ')})` : type.name;
  }
  return type.kind;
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

/** One line per model, in order: its fields, its variants and its mapping. */
function modelLines(spec: ApiSpec): string[] {
  return spec.models.map((m) => {
    const fields = m.fields.length > 0 ? ` { ${m.fields.map((f) => f.name).join(', ')} }` : '';
    const variants = m.variants ? ` = ${m.variants.map((v) => show(v, [])).join(' | ')}` : '';
    const bases = m.bases ? ` extends ${m.bases.map((b) => show(b, [])).join(', ')}` : '';
    const mapping = m.discriminator
      ? ` [${Object.entries(m.discriminator.mapping)
          .map(([value, name]) => `${value}: ${name}`)
          .join(', ')}]`
      : '';
    return `${m.name}${fields}${variants}${bases}${mapping}`;
  });
}

function find(spec: ApiSpec, name: string): Model {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
}

function bodyRefs(o: Operation): TypeRef[] {
  return [...(o.requestBody ? [o.requestBody] : []), ...(o.requestBodyContents ?? []).map((c) => c.type)];
}

/** The models `roots` reach through fields, variants, bases and discriminator mappings. Written apart from the code under test. */
function reach(roots: TypeRef[], models: Model[]): Set<string> {
  const byName = new Map(models.map((m) => [m.name, m]));
  const seen = new Set<string>();
  const stack: string[] = [];
  const push = (type: TypeRef): void => walkTypeRef(type, { model: (r) => stack.push(r.name) });
  roots.forEach(push);
  while (stack.length > 0) {
    const name = stack.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const m = byName.get(name);
    if (!m) continue;
    [...collectModelTypeRefs(m), ...(m.bases ?? [])].forEach(push);
    stack.push(...Object.values(m.discriminator?.mapping ?? {}));
  }
  return seen;
}

const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const marked = (o: Operation): boolean => o.extensions?.['x-public-client'] === true;
const withoutSuffix = (text: string): string => text.split(SUFFIX).join('');

/** `spec` with `key` as its only operation. */
function only(spec: ApiSpec, key: string): ApiSpec {
  return {
    ...spec,
    services: spec.services
      .map((s) => ({ ...s, operations: s.operations.filter((o) => keyOf(o) === key) }))
      .filter((s) => s.operations.length > 0),
  };
}

// ---------------------------------------------------------------------------
// The issue's documents
// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-807-'));
  dirs.push(dir);
  const file = path.join(dir, 'repro.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return parseSpec(file);
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: unknown) => ({ content: { [JSON_TYPE]: { schema } } });
const okResponse = (schema: unknown) => ({ 200: { description: 'ok', ...jsonContent(schema) } });
const kindObject = (kind: string, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string', enum: [kind] }, name: { type: 'string' } },
  ...extra,
});

/** The document of the issue: `createPet` is marked, `draftPet` is kept through `Dog`, and both send `NewPet`. */
function issueDoc(openapi: string, createPetReturns = 'Pet') {
  return {
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          'x-public-client': true,
          requestBody: jsonContent(schemaRef('NewPet')),
          responses: okResponse(schemaRef(createPetReturns)),
        },
      },
      '/pets/drafts': {
        post: {
          operationId: 'draftPet',
          tags: ['Pets'],
          requestBody: jsonContent(schemaRef('NewPet')),
          responses: okResponse(schemaRef('Pet')),
        },
      },
    } as Record<string, unknown>,
    components: {
      schemas: {
        Cat: kindObject('cat'),
        Dog: kindObject('dog', { 'x-public-client': true }),
        NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
        Pet: { type: 'object', properties: { id: { type: 'string' } } },
      } as Record<string, unknown>,
    },
  };
}

const reversed = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).reverse());

/** The script of the issue, one line per kept operation. */
function issueScript(spec: ApiSpec): string[] {
  return allOps(spec).map(({ httpMethod, path: p, requestBody }) => {
    const name = requestBody?.kind === 'model' ? requestBody.name : '?';
    const variants = spec.models.find((m) => m.name === name)?.variants ?? [];
    return `${httpMethod.toUpperCase()} ${p}: ${name} (${variants.map((v) => show(v, [])).join(' | ')})`;
  });
}

describe.each(['3.0.3', '3.1.0'])('#807: the document of the issue, OpenAPI %s', (openapi) => {
  it('keeps every variant for the marked operation and gives the narrowed one a copy', async () => {
    const { spec } = narrow(await parse(issueDoc(openapi)));
    expect(issueScript(spec)).toEqual([
      'POST /pets: NewPet (Dog | Cat)',
      'POST /pets/drafts: NewPetPublicClient (Dog)',
    ]);
  });

  it('gives the result a response that uses the component gave before', async () => {
    const { spec } = narrow(await parse(issueDoc(openapi, 'NewPet')));
    expect(issueScript(spec)).toEqual([
      'POST /pets: NewPet (Dog | Cat)',
      'POST /pets/drafts: NewPetPublicClient (Dog)',
    ]);
  });

  it('writes the copy after the original, each with the mapping of its own variants', async () => {
    const { spec } = narrow(await parse(issueDoc(openapi)));
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "Cat { kind, name }",
        "Dog { kind, name }",
        "NewPet = Dog | Cat [dog: Dog, cat: Cat]",
        "NewPetPublicClient = Dog [dog: Dog]",
        "Pet { id }",
      ]
    `);
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect([...reachable.models].sort()).toEqual(['Cat', 'Dog', 'NewPet', 'NewPetPublicClient', 'Pet']);
  });

  it('gives the same in every document order', async () => {
    const doc = issueDoc(openapi);
    const pathsSwapped = { ...doc, paths: reversed(doc.paths) };
    expect(issueScript(narrow(await parse(pathsSwapped)).spec)).toEqual([
      'POST /pets/drafts: NewPetPublicClient (Dog)',
      'POST /pets: NewPet (Dog | Cat)',
    ]);
    const componentsSwapped = { ...doc, components: { schemas: reversed(doc.components.schemas) } };
    expect(issueScript(narrow(await parse(componentsSwapped)).spec)).toEqual([
      'POST /pets: NewPet (Dog | Cat)',
      'POST /pets/drafts: NewPetPublicClient (Dog)',
    ]);
    const variantsSwapped = {
      ...doc,
      components: { schemas: { ...doc.components.schemas, NewPet: { oneOf: [schemaRef('Cat'), schemaRef('Dog')] } } },
    };
    expect(issueScript(narrow(await parse(variantsSwapped)).spec)).toEqual([
      'POST /pets: NewPet (Cat | Dog)',
      'POST /pets/drafts: NewPetPublicClient (Dog)',
    ]);
  });

  it('reads the body under a nullable wrapper and in a second media type the same way', async () => {
    const doc = issueDoc(openapi);
    const nullableRef =
      openapi === '3.0.3'
        ? { nullable: true, oneOf: [schemaRef('NewPet')] }
        : { oneOf: [schemaRef('NewPet'), { type: 'null' }] };
    const create = (doc.paths['/pets'] as { post: Record<string, unknown> }).post;
    const nullableBody = {
      ...doc,
      paths: { ...doc.paths, '/pets': { post: { ...create, requestBody: jsonContent(nullableRef) } } },
    };
    expect(bodies(narrow(await parse(nullableBody)).spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPet (Dog | Cat) | null`,
      `POST /pets/drafts: ${JSON_TYPE}: NewPetPublicClient (Dog)`,
    ]);
    const formOnly = {
      ...doc,
      paths: {
        ...doc.paths,
        '/pets': {
          post: {
            ...create,
            requestBody: {
              content: { [JSON_TYPE]: { schema: schemaRef('Pet') }, [FORM_TYPE]: { schema: schemaRef('NewPet') } },
            },
          },
        },
      },
    };
    expect(bodies(narrow(await parse(formOnly)).spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: Pet; ${FORM_TYPE}: NewPet (Dog | Cat)`,
      `POST /pets/drafts: ${JSON_TYPE}: NewPetPublicClient (Dog)`,
    ]);
  });

  it('writes both unions and every variant in a public-client run', async () => {
    const written: string[] = [];
    const emitter: Emitter = {
      language: 'test-lang',
      generateModels: (models) => {
        written.push(
          ...models.map((m) => (m.variants ? `${m.name} = ${m.variants.map((v) => show(v, [])).join(' | ')}` : m.name)),
        );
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
    await generate(await parse(issueDoc(openapi)), emitter, {
      namespace: 'Pets',
      outputDir: '/nonexistent',
      dryRun: true,
      publicClient: true,
    });
    // Before the fix the run wrote `NewPet = Dog` for both operations, and no `Cat`.
    expect(written.sort()).toEqual([
      'Cat',
      'Dog',
      'NewPet = Dog | Cat',
      'NewPetPublicClient = Dog',
      'POST /pets/drafts: NewPetPublicClient',
      'POST /pets: NewPet',
      'Pet',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The readers that keep a component as written
// ---------------------------------------------------------------------------

/** The result of the issue, for a narrowed operation that sends the component as its JSON body. */
const COPIED = 'POST /pets/drafts: NewPetPublicClient (Dog)';
const UNION_MODELS = ['NewPet = Dog | Cat [dog: Dog, cat: Cat]', 'NewPetPublicClient = Dog [dog: Dog]'];
const unionLines = (spec: ApiSpec): string[] => modelLines(spec).filter((line) => line.startsWith('NewPet'));

describe('#807: the body of an operation marked as a whole is read as written', () => {
  it('keeps the component for a body that refers to it', () => {
    const input = api([svc('Pets', [createPet(), draftPet()])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog | Cat)', COPIED]);
    expect(unionLines(spec)).toEqual(UNION_MODELS);
    // The original is the model of the input, and the copy follows it in the list.
    expect(find(spec, 'NewPet')).toBe(find(input, 'NewPet'));
    expect(spec.models.map((m) => m.name)).toEqual(['Cat', 'Dog', 'NewPet', 'NewPetPublicClient', 'Pet']);
  });

  it('keeps it under a nullable wrapper', () => {
    const body: TypeRef = { kind: 'nullable', inner: ref('NewPet') };
    const { spec } = narrow(api([svc('Pets', [createPet({ requestBody: body }), draftPet()])]));
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog | Cat) | null', COPIED]);
    expect(unionLines(spec)).toEqual(UNION_MODELS);
  });

  it('keeps it when only a second media type sends it', () => {
    const create = createPet(
      withBodies([
        [JSON_TYPE, ref('Pet')],
        [FORM_TYPE, ref('NewPet')],
      ]),
    );
    const { spec } = narrow(api([svc('Pets', [create, draftPet()])]));
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: Pet; ${FORM_TYPE}: NewPet (Dog | Cat)`, COPIED]);
    expect(unionLines(spec)).toEqual(UNION_MODELS);
  });

  it('keeps it when no media type is read as the body', () => {
    const create = createPet({
      requestBody: undefined,
      requestBodyContentTypes: ['text/csv'],
      requestBodyContents: [{ contentType: 'text/csv', type: ref('NewPet') }],
    });
    const { spec } = narrow(api([svc('Pets', [create, draftPet()])]));
    expect(bodies(spec)).toEqual(['POST /pets: text/csv: NewPet (Dog | Cat)', COPIED]);
  });

  it.each<[string, TypeRef]>([
    ['a field', ref('NewPet')],
    ['a nullable field', { kind: 'nullable', inner: ref('NewPet') }],
    ['an array field', { kind: 'array', items: ref('NewPet') }],
    ['a map field', { kind: 'map', valueType: ref('NewPet') }],
    ['a field that is an inline union', { kind: 'union', variants: [ref('Pet'), ref('NewPet')] }],
  ])('keeps it when the body is an object with %s of its type', (_label, type) => {
    const models = withModels([model('Holder', [field('pet', type)])]);
    const { spec } = narrow(api([svc('Pets', [createPet({ requestBody: ref('Holder') }), draftPet()])], models));
    expect(bodies(spec)).toEqual(['POST /pets: Holder', COPIED]);
    expect(unionLines(spec)).toEqual(UNION_MODELS);
    expect(find(spec, 'Holder').fields[0].type).toEqual(type);
  });

  it('keeps it when the body reaches it two models deep, through a model that refers to itself', () => {
    const models = withModels([
      model('Outer', [field('holder', ref('Holder')), field('next', ref('Outer'))]),
      model('Holder', [field('pet', ref('NewPet'))]),
    ]);
    const { spec } = narrow(api([svc('Pets', [createPet({ requestBody: ref('Outer') }), draftPet()])], models));
    expect(bodies(spec)).toEqual(['POST /pets: Outer', COPIED]);
    expect(unionLines(spec)).toEqual(UNION_MODELS);
  });

  it('keeps it when the body is an array of it, or an inline union that has it as a variant', () => {
    const array: TypeRef = { kind: 'array', items: ref('NewPet') };
    const asArray = narrow(api([svc('Pets', [createPet({ requestBody: array }), draftPet()])]));
    expect(bodies(asArray.spec)).toEqual(['POST /pets: NewPet (Dog | Cat)[]', COPIED]);
    const inline: TypeRef = { kind: 'union', variants: [ref('NewPet'), ref('Pet')] };
    const asVariant = narrow(api([svc('Pets', [createPet({ requestBody: inline }), draftPet()])]));
    expect(bodies(asVariant.spec)).toEqual(['POST /pets: inline (NewPet | Pet)', COPIED]);
    expect(unionLines(asVariant.spec)).toEqual(UNION_MODELS);
  });

  it('keeps it when the body is a union component that has it as a variant', () => {
    const models = withModels([model('Fish', ['kind']), union('Animal', ['NewPet', 'Fish'])]);
    const { spec } = narrow(api([svc('Pets', [createPet({ requestBody: ref('Animal') }), draftPet()])], models));
    expect(bodies(spec)).toEqual(['POST /pets: Animal (NewPet | Fish)', COPIED]);
    expect(unionLines(spec)).toEqual(UNION_MODELS);
  });

  it('keeps each union component on the way, when a narrowed body sends each of them', () => {
    // `Zoo.animals` is `Animal[]`; `Animal` has the union component `NewPet` as a variant, and the marked `Fish`.
    const models = withModels([
      model('Fish', ['kind'], PUBLIC),
      union('Animal', ['NewPet', 'Fish']),
      model('Zoo', [field('animals', { kind: 'array', items: ref('Animal') })]),
    ]);
    const createAnimal = op('post', '/animals', { requestBody: ref('Animal'), response: ref('Pet') });
    const { spec } = narrow(
      api([svc('Pets', [createPet({ requestBody: ref('Zoo') }), draftPet()]), svc('Animals', [createAnimal])], models),
    );
    expect(bodies(spec)).toEqual(['POST /pets: Zoo', COPIED, 'POST /animals: AnimalPublicClient (Fish)']);
    expect(modelLines(spec).filter((line) => / = /.test(line))).toEqual([
      ...UNION_MODELS,
      'Animal = NewPet | Fish [newpet: NewPet, fish: Fish]',
      'AnimalPublicClient = Fish [fish: Fish]',
    ]);
  });

  it('keeps it when the body extends a model that reaches it, or names it in a discriminator mapping', () => {
    const base = withModels([
      model('Holder', [field('pet', ref('NewPet'))]),
      model('Sub', ['extra'], { bases: [ref('Holder')] }),
    ]);
    const viaBase = narrow(api([svc('Pets', [createPet({ requestBody: ref('Sub') }), draftPet()])], base));
    expect(bodies(viaBase.spec)).toEqual(['POST /pets: Sub', COPIED]);
    expect(unionLines(viaBase.spec)).toEqual(UNION_MODELS);

    const mapping = withModels([
      model('Fish', ['kind']),
      union('Animal', ['Fish'], { discriminator: { property: 'kind', mapping: { fish: 'Fish', pet: 'NewPet' } } }),
    ]);
    const viaMapping = narrow(api([svc('Pets', [createPet({ requestBody: ref('Animal') }), draftPet()])], mapping));
    expect(bodies(viaMapping.spec)).toEqual(['POST /pets: Animal (Fish)', COPIED]);
    expect(unionLines(viaMapping.spec)).toEqual(UNION_MODELS);
  });

  it('keeps it when the body is the marked variant, and that variant refers to the component', () => {
    const models = withModels([model('Dog', ['kind', field('friend', ref('NewPet'))], PUBLIC)]);
    const { spec } = narrow(api([svc('Pets', [createPet({ requestBody: ref('Dog') }), draftPet()])], models));
    // `Dog` reaches `NewPet`, so the narrowed body gets a copy of `Dog` too (follow-up F08).
    expect(bodies(spec)).toEqual(['POST /pets: Dog', 'POST /pets/drafts: NewPetPublicClient (DogPublicClient)']);
    expect(unionLines(spec)).toEqual([
      'NewPet = Dog | Cat [dog: Dog, cat: Cat]',
      'NewPetPublicClient = DogPublicClient [dog: DogPublicClient]',
    ]);
    expect(find(spec, 'Dog')).toBe(models.find((m) => m.name === 'Dog'));
  });

  it('gives the same in both operation orders and across services', () => {
    const expected = ['NewPet = Dog | Cat [dog: Dog, cat: Cat]', 'NewPetPublicClient = Dog [dog: Dog]'];
    const narrowedFirst = narrow(api([svc('Pets', [draftPet(), createPet()])]));
    expect(bodies(narrowedFirst.spec)).toEqual([COPIED, 'POST /pets: NewPet (Dog | Cat)']);
    expect(unionLines(narrowedFirst.spec)).toEqual(expected);
    const twoServices = narrow(api([svc('Pets', [createPet()]), svc('Drafts', [draftPet()])]));
    expect(bodies(twoServices.spec)).toEqual(['POST /pets: NewPet (Dog | Cat)', COPIED]);
    expect(twoServices.spec.services.map((s) => s.name)).toEqual(['Pets', 'Drafts']);
    const twoServicesSwapped = narrow(api([svc('Drafts', [draftPet()]), svc('Pets', [createPet()])]));
    expect(bodies(twoServicesSwapped.spec)).toEqual([COPIED, 'POST /pets: NewPet (Dog | Cat)']);
    expect(unionLines(twoServicesSwapped.spec)).toEqual(expected);
  });

  it('makes one copy that every narrowed body shares', () => {
    const importPet = op('post', '/pets/imports', {
      requestBody: { kind: 'nullable', inner: ref('NewPet') },
      response: ref('Pet'),
    });
    const copyPet = op('put', '/pets/copies', { ...PUBLIC, requestBody: ref('NewPet'), response: ref('Pet') });
    const { spec } = narrow(api([svc('Pets', [draftPet(), createPet(), copyPet]), svc('Imports', [importPet])]));
    expect(bodies(spec)).toEqual([
      COPIED,
      'POST /pets: NewPet (Dog | Cat)',
      'PUT /pets/copies: NewPet (Dog | Cat)',
      'POST /pets/imports: NewPetPublicClient (Dog) | null',
    ]);
    expect(modelLines(spec)).toEqual([
      'Cat { kind, name, secret }',
      'Dog { kind, name, secret }',
      ...UNION_MODELS,
      'Pet { id }',
    ]);
  });

  it('keeps one copy when a response reads the component too', () => {
    const { spec } = narrow(api([svc('Pets', [createPet(), draftPet({ response: ref('NewPet') })])]));
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog | Cat)', COPIED]);
    expect(unionLines(spec)).toEqual(UNION_MODELS);
  });

  it('narrows each media type of the narrowed body, and copies only the component the marked operation sends', () => {
    const models = withModels([
      model('FormCat', ['kind']),
      model('FormDog', ['kind'], PUBLIC),
      union('FormPet', ['FormDog', 'FormCat']),
    ]);
    const draft = draftPet(
      withBodies([
        [JSON_TYPE, ref('NewPet')],
        [FORM_TYPE, ref('FormPet')],
      ]),
    );
    const { spec } = narrow(api([svc('Pets', [createPet({ requestBody: ref('FormPet') }), draft])], models));
    expect(bodies(spec)).toEqual([
      'POST /pets: FormPet (FormDog | FormCat)',
      `POST /pets/drafts: ${JSON_TYPE}: NewPet (Dog); ${FORM_TYPE}: FormPetPublicClient (FormDog)`,
    ]);
    expect(modelLines(spec).filter((line) => / = /.test(line))).toEqual([
      'NewPet = Dog [dog: Dog]',
      'FormPet = FormDog | FormCat [formdog: FormDog, formcat: FormCat]',
      'FormPetPublicClient = FormDog [formdog: FormDog]',
    ]);
    const kept = spec.services[0].operations[1];
    expect(kept.requestBodyContents?.[0].type).toBe(kept.requestBody);
  });

  it('shares the copy between two media types of one narrowed body', () => {
    const draft = draftPet(
      withBodies([
        [JSON_TYPE, ref('NewPet')],
        [FORM_TYPE, { kind: 'nullable', inner: ref('NewPet') }],
      ]),
    );
    const { spec } = narrow(api([svc('Pets', [createPet(), draft])]));
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog | Cat)',
      `POST /pets/drafts: ${JSON_TYPE}: NewPetPublicClient (Dog); ${FORM_TYPE}: NewPetPublicClient (Dog) | null`,
    ]);
    expect(unionLines(spec)).toEqual(UNION_MODELS);
  });

  it('keeps the variants of a component that leaves a media type of the narrowed body with none', () => {
    // Before the fix the marked operation sent `FormPet` with no variant at all.
    const models = withModels([model('Bird', ['kind']), union('FormPet', ['Cat', 'Bird'])]);
    const draft = draftPet({
      ...withBodies([
        [JSON_TYPE, ref('NewPet')],
        [FORM_TYPE, ref('FormPet')],
      ]),
    });
    const { spec } = narrow(api([svc('Pets', [createPet({ requestBody: ref('FormPet') }), draft])], models));
    expect(bodies(spec)).toEqual(['POST /pets: FormPet (Cat | Bird)', `POST /pets/drafts: ${JSON_TYPE}: NewPet (Dog)`]);
    expect(spec.services[0].operations[1].requestBodyContentTypes).toEqual([JSON_TYPE]);
    expect(find(spec, 'FormPet').variants).toEqual([ref('Cat'), ref('Bird')]);
    // The run makes no copy for the dropped media type (#810). Before that fix a copy with no
    // variant and no reader stayed in the models, and the engine pruned it.
    expect(spec.models.some((m) => m.name === 'FormPetPublicClient')).toBe(false);
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect(reachable.models.has('FormPetPublicClient')).toBe(false);
    expect(reachable.models.has('Bird')).toBe(true);
  });

  it('keeps every wrapper of the marked operation, and its body has every target', () => {
    const hints: Record<string, OperationHint> = {
      'POST /pets': {
        split: [
          { name: 'create_dog', targetVariant: 'Dog' },
          { name: 'create_cat', targetVariant: 'Cat' },
        ],
      },
      'POST /pets/drafts': {
        split: [
          { name: 'draft_dog', targetVariant: 'Dog' },
          { name: 'draft_cat', targetVariant: 'Cat' },
        ],
      },
    };
    const { spec, operationHints } = narrow(api([svc('Pets', [createPet(), draftPet()])]), hints);
    expect(operationHints?.['POST /pets']?.split?.map((s) => s.targetVariant)).toEqual(['Dog', 'Cat']);
    expect(operationHints?.['POST /pets/drafts']?.split?.map((s) => s.targetVariant)).toEqual(['Dog']);
    // Before the fix `create_cat` targeted a variant the body no longer had.
    expect(find(spec, 'NewPet').variants).toEqual([ref('Dog'), ref('Cat')]);
    expect(find(spec, 'NewPetPublicClient').variants).toEqual([ref('Dog')]);
  });
});

// ---------------------------------------------------------------------------
// What must not change
// ---------------------------------------------------------------------------

describe('#807: a component only narrowed bodies read is narrowed in place, as before', () => {
  it('narrows in place when no operation marked as a whole sends the component', () => {
    const input = api([svc('Pets', [draftPet()])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets/drafts: NewPet (Dog)']);
    expect(spec.models.map((m) => m.name)).toEqual(['Cat', 'Dog', 'NewPet', 'Pet']);
  });

  it('narrows in place when the marked operation has no body, or another body', () => {
    const listPets = op('get', '/pets', { ...PUBLIC, response: ref('Pet') });
    const noBody = narrow(api([svc('Pets', [listPets, draftPet()])]));
    expect(bodies(noBody.spec)).toEqual(['GET /pets: (none)', 'POST /pets/drafts: NewPet (Dog)']);
    const otherBody = narrow(api([svc('Pets', [createPet({ requestBody: ref('Pet') }), draftPet()])]));
    expect(bodies(otherBody.spec)).toEqual(['POST /pets: Pet', 'POST /pets/drafts: NewPet (Dog)']);
    expect(otherBody.spec.models.some((m) => m.name.endsWith(SUFFIX))).toBe(false);
  });

  it('shares the in-place component between two narrowed bodies', () => {
    const importPet = op('post', '/pets/imports', { requestBody: ref('NewPet'), response: ref('Pet') });
    const { spec } = narrow(api([svc('Pets', [draftPet(), importPet])]));
    expect(bodies(spec)).toEqual(['POST /pets/drafts: NewPet (Dog)', 'POST /pets/imports: NewPet (Dog)']);
    expect(spec.models.some((m) => m.name.endsWith(SUFFIX))).toBe(false);
  });

  it('does not read an operation the surface drops', () => {
    const models = withModels([model('Holder', [field('pet', ref('NewPet'))]), union('Others', ['Cat', 'NewPet'])]);
    // None of the three has a marked variant in its body: a response, a field and a nested variant reach `NewPet`.
    const dropped = [
      op('post', '/admin/pets', { requestBody: ref('Cat'), response: ref('NewPet') }),
      op('post', '/admin/holders', { requestBody: ref('Holder'), response: ref('Holder') }),
      op('post', '/admin/others', { requestBody: ref('Others'), response: ref('Pet') }),
    ];
    const withDropped = narrow(api([svc('Admin', dropped), svc('Pets', [draftPet()])], models));
    const without = narrow(api([svc('Pets', [draftPet()])], models));
    expect(withDropped).toEqual(without);
    expect(bodies(withDropped.spec)).toEqual(['POST /pets/drafts: NewPet (Dog)']);

    // Beside a marked sender the dropped operation changes nothing either.
    const withMarked = narrow(api([svc('Admin', dropped), svc('Pets', [createPet(), draftPet()])], models));
    expect(withMarked).toEqual(narrow(api([svc('Pets', [createPet(), draftPet()])], models)));
  });

  it('leaves inline unions alone: each operation narrows or keeps its own', () => {
    const inline = (): TypeRef => ({ kind: 'union', variants: [ref('Dog'), ref('Cat')] });
    const markedInline = createPet({ requestBody: inline() });
    const input = api([svc('Pets', [markedInline, draftPet({ requestBody: inline() })])]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual(['POST /pets: inline (Dog | Cat)', 'POST /pets/drafts: inline (Dog)']);
    expect(spec.services[0].operations[0]).toBe(markedInline);
    expect(spec.models).toEqual(input.models);

    // A marked operation with an inline union does not read the component the narrowed one sends.
    const mixed = narrow(api([svc('Pets', [createPet({ requestBody: inline() }), draftPet()])]));
    expect(bodies(mixed.spec)).toEqual(['POST /pets: inline (Dog | Cat)', 'POST /pets/drafts: NewPet (Dog)']);
    // A narrowed operation with an inline union does not change the component the marked one sends.
    const mixedOther = narrow(api([svc('Pets', [createPet(), draftPet({ requestBody: inline() })])]));
    expect(bodies(mixedOther.spec)).toEqual(['POST /pets: NewPet (Dog | Cat)', 'POST /pets/drafts: inline (Dog)']);
    expect(mixedOther.spec.models).toEqual(pets());
  });

  it('keeps a marked operation alone as it is written', () => {
    const input = api([svc('Pets', [createPet()])]);
    const { spec } = narrow(input);
    expect(spec.services).toEqual(input.services);
    expect(spec.models).toEqual(input.models);
  });
});

// ---------------------------------------------------------------------------
// A kept variant that refers to the component again
// ---------------------------------------------------------------------------

describe('#807: a kept variant that has a field of the component type', () => {
  const selfModels = (): Model[] => withModels([model('Dog', ['kind', field('friend', ref('NewPet'))], PUBLIC)]);

  it('reads the narrowed component when only narrowed bodies send it', () => {
    const { spec } = narrow(api([svc('Pets', [draftPet()])], selfModels()));
    expect(bodies(spec)).toEqual(['POST /pets/drafts: NewPet (Dog)']);
    expect(modelLines(spec)).toEqual([
      'Cat { kind, name, secret }',
      'Dog { kind, friend }',
      'NewPet = Dog [dog: Dog]',
      'Pet { id }',
    ]);
    expect(find(spec, 'Dog').fields[1].type).toEqual(ref('NewPet'));
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect(reachable.models.has('Cat')).toBe(false);
  });

  it('gets a copy that refers to the narrowed copy beside a marked sender, and ends', () => {
    const { spec } = narrow(api([svc('Pets', [createPet(), draftPet()])], selfModels()));
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog | Cat)',
      'POST /pets/drafts: NewPetPublicClient (DogPublicClient)',
    ]);
    expect(modelLines(spec)).toEqual([
      'Cat { kind, name, secret }',
      'Dog { kind, friend }',
      'DogPublicClient { kind, friend }',
      'NewPet = Dog | Cat [dog: Dog, cat: Cat]',
      'NewPetPublicClient = DogPublicClient [dog: DogPublicClient]',
      'Pet { id }',
    ]);
    // The marked body reads `Dog`, whose field names `NewPet` with every variant. The narrowed body
    // reads the copy of `Dog`, whose field names the narrowed copy (follow-up F08).
    expect(find(spec, 'Dog').fields[1].type).toEqual(ref('NewPet'));
    expect(find(spec, 'DogPublicClient').fields[1].type).toEqual(ref('NewPetPublicClient'));
  });

  it('ends on two union components that have each other as a variant', () => {
    const models = withModels([
      model('Wolf', ['kind'], PUBLIC),
      union('NewPet', ['Dog', 'Cat', 'Pack']),
      union('Pack', ['NewPet', 'Wolf']),
    ]);
    const alone = narrow(api([svc('Pets', [draftPet()])], models));
    expect(bodies(alone.spec)).toEqual(['POST /pets/drafts: NewPet (Dog)']);
    const { spec } = narrow(api([svc('Pets', [createPet(), draftPet()])], models));
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog | Cat | Pack)', COPIED]);
    expect(find(spec, 'Pack').variants).toEqual([ref('NewPet'), ref('Wolf')]);
  });
});

// ---------------------------------------------------------------------------
// Two oracles over every document above
// ---------------------------------------------------------------------------

const holderModels = (): Model[] => withModels([model('Holder', [field('pet', ref('NewPet'))])]);
const formModels = (): Model[] =>
  withModels([
    model('FormCat', ['kind']),
    model('FormDog', ['kind'], PUBLIC),
    union('FormPet', ['FormDog', 'FormCat']),
  ]);
const twoBodies = (): Partial<Operation> =>
  withBodies([
    [JSON_TYPE, ref('NewPet')],
    [FORM_TYPE, ref('FormPet')],
  ]);
/** A name, a document, and whether `omitFields` gives a surface for it. */
const documents: [string, ApiSpec, boolean?][] = [
  ['the issue', api([svc('Pets', [createPet(), draftPet()])])],
  ['narrowed first', api([svc('Pets', [draftPet(), createPet()])])],
  ['two services', api([svc('Drafts', [draftPet()]), svc('Pets', [createPet()])])],
  // With `omitFields` this one stops on the copy name: that is issue #808.
  ['a response reads it too', api([svc('Pets', [createPet({ response: ref('NewPet') }), draftPet()])]), false],
  [
    'nullable',
    api([svc('Pets', [createPet({ requestBody: { kind: 'nullable', inner: ref('NewPet') } }), draftPet()])]),
  ],
  [
    'second media type only',
    api([
      svc('Pets', [
        createPet(
          withBodies([
            [JSON_TYPE, ref('Pet')],
            [FORM_TYPE, ref('NewPet')],
          ]),
        ),
        draftPet(),
      ]),
    ]),
  ],
  ['a field', api([svc('Pets', [createPet({ requestBody: ref('Holder') }), draftPet()])], holderModels())],
  [
    'two components, the marked one sends both',
    api([svc('Pets', [createPet(twoBodies()), draftPet(twoBodies())])], formModels()),
  ],
  [
    'two components, the marked one sends the form one',
    api([svc('Pets', [createPet({ requestBody: ref('FormPet') }), draftPet(twoBodies())])], formModels()),
  ],
  [
    'a kept variant refers to the component',
    api(
      [svc('Pets', [createPet(), draftPet()])],
      withModels([model('Dog', ['kind', 'secret', field('friend', ref('NewPet'))], PUBLIC)]),
    ),
  ],
  [
    'two narrowed, two marked',
    api([
      svc('Pets', [
        draftPet(),
        createPet(),
        op('put', '/pets/copies', { ...PUBLIC, requestBody: ref('NewPet'), response: ref('Pet') }),
      ]),
      svc('Imports', [op('post', '/pets/imports', { requestBody: ref('NewPet'), response: ref('Pet') })]),
    ]),
  ],
  ['only narrowed', api([svc('Pets', [draftPet()])])],
  [
    'inline',
    api([
      svc('Pets', [
        createPet({ requestBody: { kind: 'union', variants: [ref('Dog'), ref('Cat')] } }),
        draftPet({ requestBody: { kind: 'union', variants: [ref('Dog'), ref('Cat')] } }),
      ]),
    ]),
  ],
];

describe('#807: what each reader gets, for every document', () => {
  it.each(documents)('%s: the marked operation and every response read the models of the input', (_name, input) => {
    const { spec } = narrow(input);
    for (const o of allOps(input)) {
      const kept = allOps(spec).find((k) => keyOf(k) === keyOf(o));
      if (!kept) continue;
      const { requestBody: _body, requestBodyContents: _contents, ...rest } = o;
      const roots = collectOperationTypeRefs(rest as Operation);
      if (marked(o)) {
        expect(kept).toBe(o);
        roots.push(...bodyRefs(o));
      }
      for (const name of reach(roots, input.models)) {
        expect(find(spec, name)).toBe(find(input, name));
      }
    }
  });

  it.each(documents)(
    '%s: each operation sends what it sends as the only operation of the document',
    (_name, input, omitToo) => {
      for (const options of omitToo === false ? [{}] : [{}, { omitFields: ['secret'] }]) {
        const { spec } = narrow(input, undefined, options);
        for (const kept of allOps(spec)) {
          const alone = narrow(only(input, keyOf(kept)), undefined, options).spec;
          expect(withoutSuffix(bodies(only(spec, keyOf(kept))).join())).toBe(withoutSuffix(bodies(alone).join()));
          expect(kept.requestBodyContentTypes).toEqual(allOps(alone)[0].requestBodyContentTypes);
        }
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Omitted fields on top
// ---------------------------------------------------------------------------

describe('#807: omitFields strips every body, the marked one with all its variants', () => {
  const omit = { omitFields: ['secret'] };

  it('strips the field from each variant in place, and keeps the order of the models', () => {
    const { spec } = narrow(api([svc('Pets', [createPet(), draftPet()])]), undefined, omit);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog | Cat)', COPIED]);
    // Before the fix `Cat` kept `secret`: the marked operation no longer sent it.
    expect(modelLines(spec)).toEqual(['Cat { kind, name }', 'Dog { kind, name }', ...UNION_MODELS, 'Pet { id }']);
  });

  it('points both unions at the copy of a marked variant a response returns', () => {
    const hints: Record<string, OperationHint> = {
      'POST /pets': {
        split: [
          { name: 'create_dog', targetVariant: 'Dog', exposedParams: ['name', 'secret'] },
          { name: 'create_cat', targetVariant: 'Cat', exposedParams: ['name', 'secret'] },
        ],
      },
      'POST /pets/drafts': {
        inferFromClient: ['secret'],
        defaults: { secret: 's', kind: 'dog' },
        split: [
          { name: 'draft_dog', targetVariant: 'Dog', inferFromClient: ['secret'] },
          { name: 'draft_cat', targetVariant: 'Cat' },
        ],
      },
    };
    const input = api([svc('Pets', [createPet({ response: ref('Dog') }), draftPet()])]);
    const { spec, operationHints } = narrow(input, hints, omit);
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (DogPublicClient | Cat)',
      'POST /pets/drafts: NewPetPublicClient (DogPublicClient)',
    ]);
    expect(modelLines(spec)).toEqual([
      'Cat { kind, name }',
      'Dog { kind, name, secret }',
      'DogPublicClient { kind, name }',
      'NewPet = DogPublicClient | Cat [dog: DogPublicClient, cat: Cat]',
      'NewPetPublicClient = DogPublicClient [dog: DogPublicClient]',
      'Pet { id }',
    ]);
    expect(spec.services[0].operations[0].response).toEqual(ref('Dog'));
    expect(operationHints).toEqual({
      'POST /pets': {
        split: [
          { name: 'create_dog', targetVariant: 'DogPublicClient', exposedParams: ['name'] },
          { name: 'create_cat', targetVariant: 'Cat', exposedParams: ['name'] },
        ],
      },
      'POST /pets/drafts': {
        inferFromClient: [],
        defaults: { kind: 'dog' },
        split: [{ name: 'draft_dog', targetVariant: 'DogPublicClient', inferFromClient: [] }],
      },
    });
  });

  it('copies an unmarked variant a response returns, for the marked operation alone', () => {
    const hints: Record<string, OperationHint> = {
      'POST /pets': { split: [{ name: 'create_cat', targetVariant: 'Cat' }] },
    };
    const input = api([svc('Pets', [createPet(), draftPet({ response: ref('Cat') })])]);
    const { spec, operationHints } = narrow(input, hints, omit);
    expect(bodies(spec)).toEqual(['POST /pets: NewPet (Dog | CatPublicClient)', COPIED]);
    expect(modelLines(spec)).toEqual([
      'Cat { kind, name, secret }',
      'CatPublicClient { kind, name }',
      'Dog { kind, name }',
      'NewPet = Dog | CatPublicClient [dog: Dog, cat: CatPublicClient]',
      'NewPetPublicClient = Dog [dog: Dog]',
      'Pet { id }',
    ]);
    expect(operationHints?.['POST /pets']?.split?.[0].targetVariant).toBe('CatPublicClient');
  });

  it('strips a field that a base of the variants declares', () => {
    const inherited = { ...field('secret'), inheritedFrom: ref('Credentials') };
    const models = withModels([
      model('Credentials', ['secret']),
      model('Cat', ['kind', inherited], { bases: [ref('Credentials')] }),
      model('Dog', ['kind', inherited], { bases: [ref('Credentials')], ...PUBLIC }),
    ]);
    const { spec } = narrow(api([svc('Pets', [createPet(), draftPet()])], models), undefined, omit);
    expect(modelLines(spec)).toEqual([
      'Cat { kind } extends Credentials',
      'Dog { kind } extends Credentials',
      ...UNION_MODELS,
      'Pet { id }',
      'Credentials',
    ]);
  });

  it('strips a field that the union component itself declares, from the original and from the copy', () => {
    const models = withModels([union('NewPet', ['Dog', 'Cat'], { fields: [field('secret'), field('note')] })]);
    const { spec } = narrow(api([svc('Pets', [createPet(), draftPet()])], models), undefined, omit);
    expect(unionLines(spec)).toEqual([
      'NewPet { note } = Dog | Cat [dog: Dog, cat: Cat]',
      'NewPetPublicClient { note } = Dog [dog: Dog]',
    ]);
  });

  it('strips the models that a field reaches too, since follow-up G01', () => {
    // `Holder` is the body of the marked operation, and it reaches `Cat` through `Holder.pet`.
    // `Dog` is a body model of the narrowed one. Before G01, `Cat` kept `secret`.
    const models = withModels([model('Holder', ['secret', field('pet', ref('NewPet'))])]);
    const input = api([svc('Pets', [createPet({ requestBody: ref('Holder') }), draftPet()])], models);
    const { spec } = narrow(input, undefined, omit);
    expect(modelLines(spec)).toEqual([
      'Cat { kind, name }',
      'Dog { kind, name }',
      ...UNION_MODELS,
      'Pet { id }',
      'Holder { pet }',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The copy name
// ---------------------------------------------------------------------------

describe('#807: a document that already has a model of the copy name', () => {
  const taken = (): Model[] => withModels([model('NewPetPublicClient', ['taken'])]);

  it('stops when a marked operation and a narrowed one send the component', () => {
    const input = api([svc('Pets', [createPet(), draftPet()])], taken());
    expect(() => toPublicClientSurface(input, undefined)).toThrowErrorMatchingInlineSnapshot(
      `[Error: public-client: NewPet is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as NewPetPublicClient, but a model of that name already exists]`,
    );
  });

  it('stops with the same words when a response reads the component', () => {
    const input = api([svc('Pets', [draftPet({ response: ref('NewPet') })])], taken());
    expect(() => toPublicClientSurface(input, undefined)).toThrow(
      'public-client: NewPet is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as NewPetPublicClient, but a model of that name already exists',
    );
  });

  it('needs no copy, and does not stop, when only narrowed bodies send the component', () => {
    const { spec } = narrow(api([svc('Pets', [draftPet()])], taken()));
    expect(bodies(spec)).toEqual(['POST /pets/drafts: NewPet (Dog)']);
    expect(find(spec, 'NewPetPublicClient').fields.map((f) => f.name)).toEqual(['taken']);
  });

  it('stops when omitFields must copy an unmarked variant that the marked operation sends again', () => {
    const models = withModels([model('CatPublicClient', ['taken'])]);
    const input = api([svc('Pets', [createPet({ response: ref('Cat') }), draftPet()])], models);
    expect(bodies(narrow(input).spec)).toEqual(['POST /pets: NewPet (Dog | Cat)', COPIED]);
    expect(() =>
      toPublicClientSurface(input, undefined, { omitFields: ['secret'] }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[Error: public-client: Cat is both request and response surface and would be copied as CatPublicClient, but a model of that name already exists]`,
    );
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe('#807: left as it is', () => {
  it('copies a component whose variants all carry the mark, as it does for a response', () => {
    const models = withModels([model('Cat', ['kind', 'name', 'secret'], PUBLIC)]);
    const { spec } = narrow(api([svc('Pets', [createPet(), draftPet()])], models));
    expect(bodies(spec)).toEqual([
      'POST /pets: NewPet (Dog | Cat)',
      'POST /pets/drafts: NewPetPublicClient (Dog | Cat)',
    ]);
    const forResponse = narrow(api([svc('Pets', [draftPet({ response: ref('NewPet') })])], models));
    expect(bodies(forResponse.spec)).toEqual(['POST /pets/drafts: NewPetPublicClient (Dog | Cat)']);
  });

  it('follows a deeper reference from a narrowed body since follow-up F08: a form body that is an array of the component names the copy', () => {
    // The form body of the narrowed operation is not a union. It reads `NewPet` as the JSON body of
    // the operation reads it: with `Dog` only. Beside a marked sender, and beside a response that
    // reads `NewPet`, it names the copy. Before F08 it was `NewPet (Dog | Cat)[]` there.
    const draft = (): Operation =>
      draftPet(
        withBodies([
          [JSON_TYPE, ref('NewPet')],
          [FORM_TYPE, { kind: 'array', items: ref('NewPet') }],
        ]),
      );
    const expected = `POST /pets/drafts: ${JSON_TYPE}: NewPetPublicClient (Dog); ${FORM_TYPE}: NewPetPublicClient (Dog)[]`;
    const besideMarked = narrow(api([svc('Pets', [createPet(), draft()])]));
    expect(bodies(besideMarked.spec)).toEqual(['POST /pets: NewPet (Dog | Cat)', expected]);
    const besideResponse = narrow(api([svc('Pets', [{ ...draft(), response: ref('NewPet') }])]));
    expect(bodies(besideResponse.spec)).toEqual([expected]);
    const alone = narrow(api([svc('Pets', [draft()])]));
    expect(bodies(alone.spec)).toEqual([`POST /pets/drafts: ${JSON_TYPE}: NewPet (Dog); ${FORM_TYPE}: NewPet (Dog)[]`]);
  });

  it('follows the mapping of an inline union to a model outside its variants since follow-up G03, for each reader', () => {
    // An entry of the mapping of an inline union is a reference, as an entry of the mapping of a union
    // component is. So a marked body or a response that names `NewPet` only in such a mapping is a
    // reader as written: `NewPet` keeps every variant for it, and the narrowed body gets the copy.
    // Before G03 no walk read those entries, and the run narrowed `NewPet` in place below the mapping.
    const inline: TypeRef = {
      kind: 'union',
      variants: [ref('Pet')],
      discriminator: { property: 'kind', mapping: { pet: 'Pet', other: 'NewPet' } },
    };
    const asBody = narrow(api([svc('Pets', [createPet({ requestBody: inline }), draftPet()])]));
    expect(bodies(asBody.spec)[1]).toBe('POST /pets/drafts: NewPetPublicClient (Dog)');
    expect(bodies(asBody.spec)[0]).toBe('POST /pets: inline (Pet)');
    expect(find(asBody.spec, 'NewPet').variants).toEqual([ref('Dog'), ref('Cat')]);
    const asResponse = narrow(api([svc('Pets', [draftPet({ response: inline })])]));
    expect(bodies(asResponse.spec)).toEqual(['POST /pets/drafts: NewPetPublicClient (Dog)']);
    expect(find(asResponse.spec, 'NewPet').variants).toEqual([ref('Dog'), ref('Cat')]);
  });

  it('reads the narrowed component from a body of a narrowed operation that is not a union', () => {
    const models = withModels([model('Holder', [field('pet', ref('NewPet'))])]);
    const draft = draftPet(
      withBodies([
        [JSON_TYPE, ref('NewPet')],
        [FORM_TYPE, ref('Holder')],
      ]),
    );
    const { spec } = narrow(api([svc('Pets', [draft])], models));
    expect(bodies(spec)).toEqual([`POST /pets/drafts: ${JSON_TYPE}: NewPet (Dog); ${FORM_TYPE}: Holder`]);
    expect(spec.models.some((m) => m.name.endsWith(SUFFIX))).toBe(false);
  });
});
