import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Field, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up F09 of #813: a run over a narrowed surface, with other options
 * than the run that made the surface. A run without `omitFields` makes the
 * narrowed copies (`GrantPublicClient`, `DogPublicClient`). A second run
 * with `omitFields` read each of those copies as a model of the document.
 * It stopped on the name of the copy, or it left an omitted field in a copy
 * that one run with the option strips.
 *
 * Now pass 3 reads the narrowed copies from the models. So the result of
 * the runs is the result of one run with the options of all the runs:
 * `narrow(narrow(x, {}), { omitFields })` is `narrow(x, { omitFields })`.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const STRING: TypeRef = { kind: 'primitive', type: 'string' };

/** The options of a run: no option, one omitted name, another one, and the two. */
const NONE: PublicClientOptions = {};
const SECRET: PublicClientOptions = { omitFields: ['secret'] };
const NOTE: PublicClientOptions = { omitFields: ['note'] };
const BOTH: PublicClientOptions = { omitFields: ['secret', 'note'] };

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

/** The fields of each object model: `secret` and `note` are the two names that a run can omit. */
const OWN = ['kind', 'secret', 'note'];

/**
 * `NewPet = Dog | Cat` and `Toy = Ball | Bone`. `Dog` and `Ball` carry the
 * mark. `changes` replaces a model of that name, and adds each other model.
 */
function pets(changes: Model[] = []): Model[] {
  const models = [
    model('Dog', OWN, PUBLIC),
    model('Cat', OWN),
    union('NewPet', ['Dog', 'Cat']),
    model('Ball', OWN, PUBLIC),
    model('Bone', OWN),
    union('Toy', ['Ball', 'Bone']),
    model('Holder', ['secret', field('pet', ref('NewPet')), field('toys', array(ref('Toy')))]),
    model('Pet', ['id']),
  ];
  const byName = new Map(changes.map((m) => [m.name, m]));
  const names = new Set(models.map((m) => m.name));
  return [...models.map((m) => byName.get(m.name) ?? m), ...changes.filter((m) => !names.has(m.name))];
}

/** `Dog` with one more field. */
const dogWith = (...fields: Field[]): Model => model('Dog', [...OWN, ...fields], PUBLIC);
/** `Dog` has a field `friend: NewPet`: the narrowed body gets a copy of `Dog` beside another reader. */
const friends = (): Model[] => pets([dogWith(field('friend', ref('NewPet')))]);

/** Kept through `Dog`: it sends `NewPet`. */
const createPet = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/pets', { requestBody: ref('NewPet'), ...extra });
/** Kept through `Ball`: it sends `Toy`. */
const sendToy = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/toys', { requestBody: ref('Toy'), ...extra });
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

/** The document of the follow-up as IR: `importPet` sends `NewPet`, and `createPet` sends it narrowed and returns it. */
const followUp = (models: Model[] = pets()): ApiSpec =>
  api([svc('Pets', [importPet(), createPet({ response: ref('NewPet') })])], models);

function show(type: TypeRef | undefined, models: Model[]): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner, models)} | null`;
  if (type.kind === 'array') return `${show(type.items, models)}[]`;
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

const modelLines = (spec: ApiSpec): string[] => spec.models.map(line);
const names = (spec: ApiSpec): string[] => spec.models.map((m) => m.name);
const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);

function find(spec: ApiSpec, name: string): Model {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
}

/** The surface with the model `name` replaced by `change(model)`. */
function withModel(surface: PublicClientSurface, name: string, change: (m: Model) => Model): ApiSpec {
  return { ...surface.spec, models: surface.spec.models.map((m) => (m.name === name ? change(m) : m)) };
}

type Outcome = { surface: PublicClientSurface } | { error: string };

/**
 * One run for each set of options of `steps`: the first one over `input`,
 * and each other one over the result of the run before it. The result is
 * the last surface, or the text of the run that stops.
 */
function runs(input: ApiSpec, hints: Record<string, OperationHint> | undefined, steps: PublicClientOptions[]): Outcome {
  let surface: PublicClientSurface = { spec: input, operationHints: hints };
  for (const options of steps) {
    try {
      surface = toPublicClientSurface(surface.spec, surface.operationHints, options);
    } catch (error) {
      return { error: (error as Error).message };
    }
  }
  return { surface };
}

/** The runs of `steps`, which must not stop. */
function surfaceOf(
  input: ApiSpec,
  steps: PublicClientOptions[],
  hints?: Record<string, OperationHint>,
): PublicClientSurface {
  const outcome = runs(input, hints, steps);
  if ('error' in outcome) throw new Error(outcome.error);
  return outcome.surface;
}

/**
 * Each sequence of runs, with the options of the one run that it must
 * equal: the options of all its runs together.
 */
const SEQUENCES: [string, PublicClientOptions[], PublicClientOptions][] = [
  ['no omitFields, then secret', [NONE, SECRET], SECRET],
  ['no omitFields, then note', [NONE, NOTE], NOTE],
  ['no omitFields, then secret and note', [NONE, BOTH], BOTH],
  ['secret, then no omitFields', [SECRET, NONE], SECRET],
  ['secret, then note', [SECRET, NOTE], BOTH],
  ['note, then secret', [NOTE, SECRET], BOTH],
  ['no omitFields, then secret, then note', [NONE, SECRET, NOTE], BOTH],
  ['no omitFields, then secret, then no omitFields', [NONE, SECRET, NONE], SECRET],
  ['secret, two times', [SECRET, SECRET], SECRET],
  ['no omitFields, two times', [NONE, NONE], NONE],
];

/**
 * The oracle of the follow-up, for one document. Each sequence of runs
 * gives the result of one run with the options of all its runs: the spec,
 * the models in order and the hints. When that one run stops, the sequence
 * stops with the same text. The result of a sequence also has no field that
 * the result of the one run does not have (stated apart from the equality,
 * for the reader). The input does not change.
 */
function expectTheRunsToEqualOneRun(input: ApiSpec, hints?: Record<string, OperationHint>): void {
  const before = structuredClone({ input, hints });
  for (const [label, steps, together] of SEQUENCES) {
    const one = runs(input, hints, [together]);
    const several = runs(input, hints, steps);
    if ('error' in one) {
      expect(`${label}: ${'error' in several ? several.error : 'a surface'}`).toBe(`${label}: ${one.error}`);
      continue;
    }
    if ('error' in several) throw new Error(`${label}: ${several.error}`);
    const fieldsOf = (surface: PublicClientSurface): string[] =>
      surface.spec.models.flatMap((m) => m.fields.map((f) => `${m.name}.${f.name}`));
    const hidden = new Set(fieldsOf(one.surface));
    expect(`${label}: ${fieldsOf(several.surface).filter((name) => !hidden.has(name))}`).toBe(`${label}: `);
    expect(several.surface, label).toEqual(one.surface);
  }
  expect({ input, hints }).toEqual(before);
}

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-f09-'));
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
const TEXT = { type: 'string' };
/** A variant: it declares `kind`, `secret` and `note`. */
const pet = (properties: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  object({ kind: TEXT, secret: TEXT, note: TEXT, ...properties }, extra);

const document = (openapi: string, paths: unknown, schemas: Record<string, unknown>) => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths,
  components: { schemas },
});

/** A `POST` without the mark, unless `extra` has it: it sends `schema`, and returns `response` when there is one. */
const post = (operationId: string, schema: unknown, response?: unknown, extra: Record<string, unknown> = {}) => ({
  post: { operationId, tags: ['Pets'], requestBody: content(schema), responses: responses(response), ...extra },
});

/** `NewPet = oneOf [Dog, Cat]`, and only `Dog` carries the mark. `dog` gives `Dog` more properties. */
const petSchemas = (dog: Record<string, unknown> = {}) => ({
  Dog: pet(dog, MARK),
  Cat: pet(),
  NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
});

/**
 * The document of the follow-up, as OpenAPI. `importPet` carries the mark
 * and sends `NewPet`. `createPet` is kept through `Dog`: it sends `NewPet`
 * and returns `NewPet`.
 */
const followUpDocument = (openapi: string) =>
  document(
    openapi,
    {
      '/pets/import': post('importPet', schemaRef('NewPet'), undefined, MARK),
      '/pets': post('createPet', schemaRef('NewPet'), schemaRef('NewPet')),
    },
    petSchemas(),
  );

/** What a public-client run of `generate` gives an emitter: each model, and each operation with its body. */
async function writtenBy(input: ApiSpec, omitFields: string[]): Promise<string[]> {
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
  await generate(input, emitter, {
    namespace: 'Pets',
    outputDir: '/nonexistent',
    dryRun: true,
    publicClient: true,
    publicClientOmitFields: omitFields,
  });
  return written.sort();
}

// ---------------------------------------------------------------------------
// The document of the follow-up, through the parser
// ---------------------------------------------------------------------------

// The OpenAPI version changes no result of these tests. They run for one version.
describe.each(['3.1.0'])('#f09: the document of the follow-up, OpenAPI %s', (openapi) => {
  it('gives the surface of one run with omitFields when a run without omitFields comes first', async () => {
    // Before the fix: `Error: public-client: NewPet is both request and response surface and would be
    // copied as NewPetPublicClient, but a model of that name already exists`.
    const input = await parse(followUpDocument(openapi));
    const first = surfaceOf(input, [NONE]);
    expect(names(first.spec)).toEqual(['Dog', 'Cat', 'NewPet', 'NewPetPublicClient']);
    const second = surfaceOf(first.spec, [SECRET], first.operationHints);
    expect(second).toEqual(surfaceOf(input, [SECRET]));
    expect(bodies(second.spec)).toEqual([
      `POST /pets/import: ${JSON_TYPE}: NewPetPublicClientAllVariants (DogPublicClient | CatPublicClient)`,
      `POST /pets: ${JSON_TYPE}: NewPetPublicClient (DogPublicClient)`,
    ]);
    expect(modelLines(second.spec)).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, note }",
        "DogPublicClient { kind, note }",
        "Cat { kind, secret, note }",
        "CatPublicClient { kind, note }",
        "NewPet = Dog | Cat",
        "NewPetPublicClientAllVariants = DogPublicClient | CatPublicClient",
        "NewPetPublicClient = DogPublicClient",
      ]
    `);
    // The response of `createPet` reads the models of the document.
    for (const name of ['Dog', 'Cat', 'NewPet']) expect(find(second.spec, name)).toBe(find(input, name));
  });

  it('gives the result of one run for each sequence of runs', async () => {
    expectTheRunsToEqualOneRun(await parse(followUpDocument(openapi)));
  });

  it('writes the same SDK when generate gets a narrowed spec and publicClientOmitFields', async () => {
    // A caller of the `generate` API narrows the spec, and then gives the result to `generate` with
    // `publicClient: true` and `publicClientOmitFields`. Before the fix, that call stopped.
    const input = await parse(followUpDocument(openapi));
    const narrowed = toPublicClientSurface(input, undefined);
    const written = await writtenBy(narrowed.spec, ['secret']);
    expect(written).toEqual(await writtenBy(input, ['secret']));
    expect(written).toMatchInlineSnapshot(`
      [
        "Cat { kind, secret, note }",
        "CatPublicClient { kind, note }",
        "Dog { kind, secret, note }",
        "DogPublicClient { kind, note }",
        "NewPet = Dog | Cat",
        "NewPetPublicClient = DogPublicClient",
        "NewPetPublicClientAllVariants = DogPublicClient | CatPublicClient",
        "POST /pets/import: NewPetPublicClientAllVariants",
        "POST /pets: NewPetPublicClient",
      ]
    `);
  });

  // Each kind of copy that a run without `omitFields` makes, and the two controls.
  const kinds: [string, () => unknown][] = [
    [
      'the copy of a component that a body sends, beside a response (NewPetPublicClient)',
      () => document(openapi, { '/pets': post('createPet', schemaRef('NewPet'), schemaRef('NewPet')) }, petSchemas()),
    ],
    [
      'the copy of a variant that refers to the component (DogPublicClient)',
      () =>
        document(
          openapi,
          {
            '/pets': post('createPet', schemaRef('NewPet'), schemaRef('NewPet')),
            '/pets/import': post('importPet', schemaRef('NewPet'), undefined, MARK),
          },
          petSchemas({ friend: schemaRef('NewPet') }),
        ),
    ],
    [
      'the copy of a base that refers to the component (AnimalPublicClient)',
      () =>
        document(
          openapi,
          { '/pets': post('createPet', schemaRef('NewPet'), schemaRef('NewPet')) },
          {
            Animal: object({ secret: TEXT, note: TEXT, friend: schemaRef('NewPet') }),
            Dog: { allOf: [schemaRef('Animal'), object({ kind: TEXT })], ...MARK },
            Cat: { allOf: [schemaRef('Animal'), object({ kind: TEXT })] },
            NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
          },
        ),
    ],
    [
      'the copy of a model in a field, which a marked body names (HomePublicClient)',
      () =>
        document(
          openapi,
          {
            '/pets': post('createPet', schemaRef('NewPet')),
            '/homes': post('importHome', schemaRef('Home'), undefined, MARK),
          },
          {
            ...petSchemas({ home: schemaRef('Home') }),
            Home: object({ secret: TEXT, note: TEXT, pets: { type: 'array', items: schemaRef('NewPet') } }),
          },
        ),
    ],
    [
      'the copy of a component of which each variant carries the mark (NewPetPublicClient with the content of NewPet)',
      () =>
        document(
          openapi,
          {
            '/pets': post('createPet', schemaRef('NewPet'), schemaRef('NewPet')),
            '/pets/import': post('importPet', schemaRef('NewPet'), undefined, MARK),
          },
          { ...petSchemas(), Cat: pet({}, MARK) },
        ),
    ],
    [
      'the copy of a component that the body of another narrowed operation reads as written (ToyPublicClient)',
      () =>
        document(
          openapi,
          { '/pets': post('createPet', schemaRef('NewPet')), '/toys': post('sendToy', schemaRef('Toy')) },
          {
            ...petSchemas({ toy: schemaRef('Toy') }),
            Ball: pet({}, MARK),
            Bone: pet(),
            Toy: { oneOf: [schemaRef('Ball'), schemaRef('Bone')] },
          },
        ),
    ],
    [
      'each variant is an allOf of the component (the copy of a variant extends the copy of the component)',
      () =>
        document(
          openapi,
          { '/pets': post('createPet', schemaRef('NewPet'), schemaRef('NewPet')) },
          {
            Dog: { allOf: [schemaRef('NewPet'), pet()], ...MARK },
            Cat: { allOf: [schemaRef('NewPet'), pet()] },
            NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
          },
        ),
    ],
    [
      'control: no other reader, so the first run changes the models in place',
      () =>
        document(
          openapi,
          { '/pets': post('createPet', schemaRef('NewPet')) },
          petSchemas({ friend: schemaRef('NewPet') }),
        ),
    ],
    [
      'control: an operation marked as a whole only, so the first run makes no copy',
      () =>
        document(
          openapi,
          { '/pets/import': post('importPet', schemaRef('NewPet'), schemaRef('NewPet'), MARK) },
          petSchemas(),
        ),
    ],
  ];

  it.each(kinds)('gives the result of one run for each sequence of runs: %s', async (_label, build) => {
    expectTheRunsToEqualOneRun(await parse(build()));
  });
});

// ---------------------------------------------------------------------------
// No copy keeps an omitted field
// ---------------------------------------------------------------------------

describe('#f09: a later run strips each copy that an earlier run made', () => {
  it('strips a model and its narrowed copy together, when a marked body names the model', () => {
    // `importHome` carries the mark and sends `Home`. The narrowed body of `createPet` reaches
    // `HomePublicClient` through a field of `Dog`. Before the fix, the second run stripped `Home`
    // and left `secret` in `HomePublicClient` and in `Dog`. It did not stop.
    const home = model('Home', ['secret', field('pets', array(ref('NewPet')))]);
    const input = api(
      [svc('Pets', [createPet(), op('post', '/homes', { ...PUBLIC, requestBody: ref('Home') })])],
      pets([dogWith(field('home', ref('Home'))), home]),
    );
    const first = surfaceOf(input, [NONE]);
    expect(modelLines(first.spec).filter((text) => /^(Home|Dog)/.test(text))).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, note, home: Home }",
        "DogPublicClient { kind, secret, note, home: HomePublicClient }",
        "Home { secret, pets: NewPet[] }",
        "HomePublicClient { secret, pets: NewPetPublicClient[] }",
      ]
    `);
    const second = surfaceOf(first.spec, [SECRET], first.operationHints);
    expect(modelLines(second.spec).filter((text) => /^(Home|Dog)/.test(text))).toMatchInlineSnapshot(`
      [
        "Dog { kind, note, home: Home }",
        "DogPublicClient { kind, note, home: HomePublicClient }",
        "Home { pets: NewPet[] }",
        "HomePublicClient { pets: NewPetPublicClient[] }",
      ]
    `);
    expect(second).toEqual(surfaceOf(input, [SECRET]));
  });

  it('strips a variant of a component that a narrowed body reads as written', () => {
    // `createPet` reads `Toy` with every variant through `Dog.toy`, and `sendToy` sends
    // `ToyPublicClient`. One run strips `Bone` for the body of `createPet`. Before the fix, the
    // second run left `secret` in `Bone`.
    const input = api([svc('Pets', [createPet(), sendToy()])], pets([dogWith(field('toy', ref('Toy')))]));
    const first = surfaceOf(input, [NONE]);
    expect(names(first.spec)).toContain('ToyPublicClient');
    const second = surfaceOf(first.spec, [SECRET], first.operationHints);
    expect(modelLines(second.spec).filter((text) => /^(Toy|Ball|Bone)/.test(text))).toMatchInlineSnapshot(`
      [
        "Ball { kind, note }",
        "Bone { kind, note }",
        "Toy = Ball | Bone [ball: Ball, bone: Bone]",
        "ToyPublicClient = Ball [ball: Ball]",
      ]
    `);
    expect(second).toEqual(surfaceOf(input, [SECRET]));
  });

  it('gives a variant its three models: the model, the copy with every variant and the narrowed copy', () => {
    // `Dog.friend` is `NewPet`. `importPet` sends `NewPet`, and `createPet` sends it narrowed and
    // returns it. Before the fix, the second run stopped on `DogPublicClient`.
    const input = followUp(friends());
    const first = surfaceOf(input, [NONE]);
    expect(names(first.spec).filter((name) => /^(Dog|NewPet)/.test(name))).toEqual([
      'Dog',
      'DogPublicClient',
      'NewPet',
      'NewPetPublicClient',
    ]);
    const second = surfaceOf(first.spec, [SECRET], first.operationHints);
    expect(modelLines(second.spec).filter((text) => /^(Dog|Cat|NewPet)/.test(text))).toMatchInlineSnapshot(`
      [
        "Dog { kind, secret, note, friend: NewPet }",
        "DogPublicClientAllVariants { kind, note, friend: NewPetPublicClientAllVariants }",
        "DogPublicClient { kind, note, friend: NewPetPublicClient }",
        "Cat { kind, secret, note }",
        "CatPublicClient { kind, note }",
        "NewPet = Dog | Cat [dog: Dog, cat: Cat]",
        "NewPetPublicClientAllVariants = DogPublicClientAllVariants | CatPublicClient [dog: DogPublicClientAllVariants, cat: CatPublicClient]",
        "NewPetPublicClient = DogPublicClient [dog: DogPublicClient]",
      ]
    `);
    expect(second).toEqual(surfaceOf(input, [SECRET]));
  });

  it('follows the copies with the targets of a split hint, in each run', () => {
    const input = followUp(friends());
    const hints: Record<string, OperationHint> = Object.fromEntries(
      allOps(input).map((o) => [
        keyOf(o),
        {
          inferFromClient: ['secret', 'client_id'],
          defaults: { secret: 's', note: 'n', kind: 'x' },
          split: [
            { name: 'with_dog', targetVariant: 'Dog', exposedParams: ['secret', 'note', 'kind'] },
            { name: 'with_cat', targetVariant: 'Cat', optionalParams: ['secret'] },
          ],
        },
      ]),
    );
    const first = surfaceOf(input, [NONE], hints);
    const second = surfaceOf(first.spec, [SECRET], first.operationHints);
    expect(second.operationHints).toEqual(surfaceOf(input, [SECRET], hints).operationHints);
    expect(second.operationHints).toMatchInlineSnapshot(`
      {
        "POST /pets": {
          "defaults": {
            "kind": "x",
            "note": "n",
          },
          "inferFromClient": [
            "client_id",
          ],
          "split": [
            {
              "exposedParams": [
                "note",
                "kind",
              ],
              "name": "with_dog",
              "targetVariant": "DogPublicClient",
            },
          ],
        },
        "POST /pets/import": {
          "defaults": {
            "kind": "x",
            "note": "n",
          },
          "inferFromClient": [
            "client_id",
          ],
          "split": [
            {
              "exposedParams": [
                "note",
                "kind",
              ],
              "name": "with_dog",
              "targetVariant": "DogPublicClientAllVariants",
            },
            {
              "name": "with_cat",
              "optionalParams": [],
              "targetVariant": "CatPublicClient",
            },
          ],
        },
      }
    `);
    expectTheRunsToEqualOneRun(input, hints);
  });
});

// ---------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------

/** How the models refer to each other. */
const LINKS: [string, () => Model[]][] = [
  ['no model refers to a component', () => pets()],
  ['Dog.friend: NewPet', friends],
  ['Dog.friends: NewPet[] | null', () => pets([dogWith(field('friends', nullable(array(ref('NewPet')))))])],
  ['Dog.toy: Toy', () => pets([dogWith(field('toy', ref('Toy')))])],
  [
    'Dog.home: Home, and Home.pets: NewPet[]',
    () =>
      pets([
        dogWith(field('home', ref('Home'))),
        model('Home', ['secret', 'note', field('pets', array(ref('NewPet')))]),
      ]),
  ],
  [
    'Dog and Cat extend Animal, and Animal.friend: NewPet',
    () => {
      const inherited = [
        field('secret', STRING, { inheritedFrom: ref('Animal') }),
        field('friend', ref('NewPet'), { inheritedFrom: ref('Animal') }),
      ];
      return pets([
        model('Dog', ['kind', 'note', ...inherited], { ...PUBLIC, bases: [ref('Animal')] }),
        model('Cat', ['kind', 'note', ...inherited], { bases: [ref('Animal')] }),
        model('Animal', ['secret', field('friend', ref('NewPet'))]),
      ]);
    },
  ],
  [
    'Dog and Cat extend NewPet',
    () =>
      pets([model('Dog', OWN, { ...PUBLIC, bases: [ref('NewPet')] }), model('Cat', OWN, { bases: [ref('NewPet')] })]),
  ],
  [
    'Dog.tag: Tag, and the mapping of Tag names NewPet',
    () =>
      pets([
        dogWith(field('tag', ref('Tag'))),
        model('Tag', ['kind', 'secret'], { discriminator: { property: 'kind', mapping: { pet: 'NewPet' } } }),
      ]),
  ],
  [
    'each variant of NewPet carries the mark',
    () => pets([dogWith(field('friend', ref('NewPet'))), model('Cat', OWN, PUBLIC)]),
  ],
  [
    'Dog.toy: Toy, and Ball.owner: NewPet (two operations can need two forms of one model)',
    () => pets([dogWith(field('toy', ref('Toy'))), model('Ball', [...OWN, field('owner', ref('NewPet'))], PUBLIC)]),
  ],
];

/** The operations kept through their variants. */
const NARROWED: [string, () => Operation[]][] = [
  ['NewPet', () => [createPet()]],
  ['NewPet | null', () => [createPet({ requestBody: nullable(ref('NewPet')) })]],
  [
    'NewPet, and NewPet[] as a form',
    () => [
      createPet(
        withBodies([
          [JSON_TYPE, ref('NewPet')],
          [FORM_TYPE, array(ref('NewPet'))],
        ]),
      ),
    ],
  ],
  ['an inline union (Dog | Cat)', () => [createPet({ requestBody: inline(ref('Dog'), ref('Cat')) })]],
  ['NewPet; Toy', () => [createPet(), sendToy()]],
  [
    'NewPet; NewPet, and Toy as a form',
    () => [
      createPet(),
      op('post', '/adoptions', {
        ...withBodies([
          [JSON_TYPE, ref('NewPet')],
          [FORM_TYPE, ref('Toy')],
        ]),
      }),
    ],
  ],
];

/** An operation marked as a whole. */
const MARKED: [string, () => Operation[]][] = [
  ['no operation marked as a whole', () => []],
  ['a marked sender of NewPet', () => [importPet()]],
  ['a marked sender of Dog', () => [importPet({ requestBody: ref('Dog') })]],
  ['a marked sender of Holder', () => [importPet({ requestBody: ref('Holder') })]],
];

/** A reader outside the bodies, on the last operation kept through its variants. */
const READERS: [string, Partial<Operation>][] = [
  ['no reader outside the bodies', {}],
  ['a response reads NewPet', { response: ref('NewPet') }],
  ['a response reads Dog', { response: ref('Dog') }],
  ['an error reads Toy', { errors: [{ statusCode: 400, type: ref('Toy') }] }],
];

describe('#f09: the result of the runs is the result of one run with the options of all the runs', () => {
  const cases = LINKS.flatMap(([link, models]) =>
    NARROWED.flatMap(([narrowed, narrowedOps]) =>
      MARKED.flatMap(([marked, markedOps]) =>
        READERS.map(([reader, change]) => {
          const build = (): ApiSpec => {
            const kept = narrowedOps();
            Object.assign(kept[kept.length - 1], change);
            return api([svc('Pets', [...markedOps(), ...kept])], models());
          };
          return [`${link}; the bodies: ${narrowed}; ${marked}; ${reader}`, build] as const;
        }),
      ),
    ),
  );

  it.each(cases)('%s', (_label, build) => {
    expectTheRunsToEqualOneRun(build());
    // The same with hints that carry `split`, `defaults` and `inferFromClient`.
    const input = build();
    const hints: Record<string, OperationHint> = Object.fromEntries(
      allOps(input).map((o) => [
        keyOf(o),
        {
          inferFromClient: ['secret', 'client_id'],
          defaults: { secret: 's', note: 'n', kind: 'x' },
          split: [
            { name: 'with_dog', targetVariant: 'Dog', exposedParams: ['secret', 'kind'] },
            { name: 'with_cat', targetVariant: 'Cat', inferFromClient: ['note'], optionalParams: ['secret'] },
            { name: 'with_ball', targetVariant: 'Ball', defaults: { secret: 's', note: 'n' } },
            { name: 'with_bone', targetVariant: 'Bone' },
          ],
        },
      ]),
    );
    expectTheRunsToEqualOneRun(input, hints);
  });

  it('gives the same in the other order of the document', () => {
    const input = followUp(friends());
    const reversed: ApiSpec = {
      ...input,
      services: input.services.map((s) => ({ ...s, operations: [...s.operations].reverse() })),
      models: [...input.models].reverse(),
    };
    expectTheRunsToEqualOneRun(reversed);
    const sorted = (surface: PublicClientSurface): string[] => [...modelLines(surface.spec)].sort();
    expect(sorted(surfaceOf(reversed, [NONE, SECRET]))).toEqual(sorted(surfaceOf(input, [NONE, SECRET])));
  });

  it('gives the same when the surface goes through JSON between the two runs', () => {
    // A caller can write the surface to a file and read it again. The run reads the copies by their
    // content, so the objects do not have to be those of the first run.
    for (const [, build] of cases.slice(0, 96)) {
      const input = build();
      const first = surfaceOf(input, [NONE]);
      const read = JSON.parse(JSON.stringify(first)) as PublicClientSurface;
      const second = toPublicClientSurface(read.spec, read.operationHints, SECRET);
      expect(JSON.parse(JSON.stringify(second))).toEqual(JSON.parse(JSON.stringify(surfaceOf(input, [SECRET]))));
    }
  });
});

// ---------------------------------------------------------------------------
// A model of the document with the name of a copy
// ---------------------------------------------------------------------------

describe('#f09: a model with the name of a copy that is not the copy of an earlier run', () => {
  const STOP =
    'public-client: NewPet is both request and response surface and would be copied as NewPetPublicClient, but a model of that name already exists';

  // The model `NewPetPublicClient` is in the place of the copy, and the narrowed body sends it.
  const changes: [string, (m: Model) => Model][] = [
    ['one more field', (m) => ({ ...m, fields: [...m.fields, field('taken')] })],
    ['one more variant', (m) => ({ ...m, variants: [...m.variants!, ref('Ball')] })],
    ['another description', (m) => ({ ...m, description: 'A model of the user.' })],
    ['a variant that is not a variant of the component', (m) => ({ ...m, variants: [ref('Ball')] })],
    ['no mapping', ({ discriminator: _discriminator, ...m }) => m as Model],
  ];

  it.each(changes)('stops with the same text when the model has other content: %s', (_label, change) => {
    const first = surfaceOf(followUp(), [NONE]);
    const input = withModel(first, 'NewPetPublicClient', change);
    expect(() => toPublicClientSurface(input, first.operationHints, SECRET)).toThrow(STOP);
    // A run without `omitFields` needs no copy, and does not stop.
    expect(names(surfaceOf(input, [NONE]).spec)).toEqual(names(first.spec));
  });

  it('stops with the same text when the model of that name has the content of a model of the user', () => {
    // The document has its own model `NewPetPublicClient`. A run marked as a whole needs that name.
    const input = api(
      [svc('Pets', [importPet({ response: ref('NewPet') })])],
      pets([model('NewPetPublicClient', ['taken'])]),
    );
    expect(() => toPublicClientSurface(input, undefined, SECRET)).toThrow(STOP);
  });

  it('stops when a reader as written reads the model: a response, or the body of a marked operation', () => {
    const first = surfaceOf(followUp(), [NONE]);
    const read = (extra: Partial<Operation>): ApiSpec => ({
      ...first.spec,
      services: [svc('Pets', [...allOps(first.spec), op('get', '/copies', { ...PUBLIC, ...extra })])],
    });
    expect(() => toPublicClientSurface(read({ response: ref('NewPetPublicClient') }), undefined, SECRET)).toThrow(STOP);
    expect(() => toPublicClientSurface(read({ requestBody: ref('NewPetPublicClient') }), undefined, SECRET)).toThrow(
      STOP,
    );
  });

  it('stops when no body kept through its variants reaches the model', () => {
    // The surface without `createPet`: `NewPetPublicClient` has no reader.
    const first = surfaceOf(followUp(), [NONE]);
    const input: ApiSpec = {
      ...first.spec,
      services: [svc('Pets', [importPet({ response: ref('NewPet') })])],
    };
    expect(() => toPublicClientSurface(input, undefined, SECRET)).toThrow(STOP);
  });

  it('stops, as one run does, when the document has a model or an enum with the second name', () => {
    const text =
      'public-client: NewPet is both request and response surface and would be copied as NewPetPublicClientAllVariants, but';
    const withModelOfThatName = followUp(pets([model('NewPetPublicClientAllVariants', ['taken'])]));
    expect(() => toPublicClientSurface(withModelOfThatName, undefined, SECRET)).toThrow(
      `${text} a model of that name already exists`,
    );
    expectTheRunsToEqualOneRun(withModelOfThatName);
    const withEnum: ApiSpec = { ...followUp(), enums: [{ name: 'NewPetPublicClientAllVariants', values: [] }] };
    expect(() => toPublicClientSurface(withEnum, undefined, SECRET)).toThrow(
      `${text} an enum of that name already exists`,
    );
    expectTheRunsToEqualOneRun(withEnum);
  });

  it('reads a document that is written as the surface of a run as that surface', () => {
    // The run has only the models to read. A document with a model `NewPetPublicClient` that is
    // `NewPet` with its marked variants only, and that only a narrowed body sends, is such a surface.
    const copy = union('NewPetPublicClient', ['Dog']);
    const byHand = api(
      [svc('Pets', [importPet(), createPet({ requestBody: ref('NewPetPublicClient'), response: ref('NewPet') })])],
      [...pets().slice(0, 3), copy, ...pets().slice(3)],
    );
    expect(surfaceOf(byHand, [SECRET])).toEqual(surfaceOf(followUp(), [SECRET]));
  });

  it('reads a model whose name ends with the suffix as each other model, when no model has the shorter name', () => {
    // `PublicClient` is the name of a model, and `SessionPublicClient` has no model `Session` beside it.
    const input = api(
      [svc('Pets', [importPet({ response: ref('NewPet') }), createPet({ requestBody: ref('SessionPublicClient') })])],
      pets([model('PublicClient', OWN, PUBLIC), union('SessionPublicClient', ['PublicClient', 'Cat'])]),
    );
    expectTheRunsToEqualOneRun(input);
    expect(names(surfaceOf(input, [NONE, SECRET]).spec)).toMatchInlineSnapshot(`
      [
        "Dog",
        "DogPublicClient",
        "Cat",
        "CatPublicClient",
        "NewPet",
        "NewPetPublicClient",
        "Ball",
        "Bone",
        "Toy",
        "Holder",
        "Pet",
        "PublicClient",
        "SessionPublicClient",
      ]
    `);
  });
});

// ---------------------------------------------------------------------------
// What stays
// ---------------------------------------------------------------------------

describe('#f09: left as it is', () => {
  // The OpenAPI version changes no result of these tests. They run for one version.
  it.each(['3.1.0'])(
    'removes a query parameter that an earlier run moved back to queryParams since follow-up G02, OpenAPI %s',
    async (openapi) => {
      // The JSON body `oneOf [Cat, Bird]` has no marked variant, and each of its variants declares
      // `secret`. So the parser gives the query parameter `secret` to the body. The form body keeps
      // `Dog`, which has no such field.
      const input = await parse(
        document(
          openapi,
          {
            '/pets': {
              post: {
                operationId: 'createPet',
                tags: ['Pets'],
                parameters: [
                  { name: 'secret', in: 'query', schema: TEXT },
                  { name: 'q', in: 'query', schema: TEXT },
                ],
                requestBody: {
                  content: {
                    [JSON_TYPE]: { schema: { oneOf: [schemaRef('Cat'), schemaRef('Bird')] } },
                    [FORM_TYPE]: { schema: { oneOf: [schemaRef('Dog'), schemaRef('Bird')] } },
                  },
                },
                responses: responses(),
              },
            },
          },
          {
            Dog: object({ kind: TEXT, breed: TEXT }, MARK),
            Cat: object({ kind: TEXT, secret: TEXT }),
            Bird: object({ kind: TEXT, secret: TEXT }),
          },
        ),
      );
      const lists = (surface: PublicClientSurface): string => {
        const [o] = allOps(surface.spec);
        const namesOf = (params: { name: string }[] | undefined): string => (params ?? []).map((p) => p.name).join(',');
        return `queryParams=[${namesOf(o.queryParams)}] bodyOwnedQueryParams=[${namesOf(o.bodyOwnedQueryParams)}]`;
      };
      // One run with the name: the parameter leaves the operation. Before follow-up G02 it stayed
      // with the body: `queryParams=[q] bodyOwnedQueryParams=[secret]`.
      expect(lists(surfaceOf(input, [SECRET]))).toBe('queryParams=[q] bodyOwnedQueryParams=[]');
      // A run without the name moves it back: the body that stays has no such field. The
      // parameter goes to its place in the document, before `q` (#g30). Before, it went to the end.
      expect(lists(surfaceOf(input, [NONE]))).toBe('queryParams=[secret,q] bodyOwnedQueryParams=[]');
      // A later run with the name removes it from `queryParams`. Before follow-up G02 it stayed
      // there, and an emitter sent it in the URL: `queryParams=[q,secret] bodyOwnedQueryParams=[]`.
      expect(lists(surfaceOf(input, [NONE, SECRET]))).toBe('queryParams=[q] bodyOwnedQueryParams=[]');
      // So the two runs give the result of one run now.
      expect(surfaceOf(input, [NONE, SECRET])).toEqual(surfaceOf(input, [SECRET]));
      // Nothing else differs between the two results.
      const withoutLists = (surface: PublicClientSurface): unknown => ({
        ...surface,
        spec: {
          ...surface.spec,
          services: surface.spec.services.map((s) => ({
            ...s,
            // `queryParamOrder` is the trace of the two lists (#g30): it is there only when each list has a parameter.
            operations: s.operations.map(
              ({ queryParams: _query, bodyOwnedQueryParams: _owned, queryParamOrder: _order, ...rest }) => rest,
            ),
          })),
        },
      });
      expect(withoutLists(surfaceOf(input, [NONE, SECRET]))).toEqual(withoutLists(surfaceOf(input, [SECRET])));
      // The other order gives the result of one run.
      expect(surfaceOf(input, [SECRET, NONE])).toEqual(surfaceOf(input, [SECRET]));
    },
  );

  it('stops in pass 2, as before, when a body sends the component and the document has the name of its copy', () => {
    // No run gives this document: the body still sends `NewPet`, and a model `NewPetPublicClient`
    // with the content of the copy is in the models. Pass 2 needs the name for its own copy.
    const input = followUp([...pets(), union('NewPetPublicClient', ['Dog'])]);
    for (const options of [NONE, SECRET]) {
      expect(() => toPublicClientSurface(input, undefined, options)).toThrow(
        'public-client: NewPet is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as NewPetPublicClient, but a model of that name already exists',
      );
    }
  });

  it('stops when a reference names a model that the document does not have by the name of a copy, since follow-up G07', () => {
    // A response refers to `NewPetPublicClient`, and the document has no such model. Before, the
    // run made the copy of that name, and the response then read the copy. So the run made three
    // models: `NewPetPublicClientAllVariants`, `NewPetPublicClient` and
    // `NewPetPublicClientPublicClient`. A run without `omitFields` made `NewPetPublicClient`, and a
    // second run with the same options added `NewPetPublicClientPublicClient`. Now a copy does not
    // take a name that a reference of the document uses.
    const ghost = op('get', '/ghost', { ...PUBLIC, response: ref('NewPetPublicClient') });
    const input = api([svc('Pets', [importPet(), createPet({ response: ref('NewPet') }), ghost])], pets());
    for (const options of [NONE, SECRET]) {
      expect(() => toPublicClientSurface(input, undefined, options)).toThrow(
        'public-client: NewPet is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as NewPetPublicClient, but a response of GET /ghost refers to that name, and no model and no enum of the document has it',
      );
    }
  });

  it('changes nothing in a second run with the same options, as before', () => {
    for (const options of [NONE, SECRET, BOTH]) {
      const once = surfaceOf(followUp(friends()), [options]);
      expect(surfaceOf(once.spec, [options], once.operationHints)).toEqual(once);
    }
  });
});
