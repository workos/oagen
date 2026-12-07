import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { resolveCommand } from '../../src/cli/resolve.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import type {
  ApiSpec,
  Enum,
  Field,
  HttpMethod,
  Model,
  Operation,
  Parameter,
  Service,
  TypeRef,
} from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up G07 of #819 and #826: two gaps in the stops for a copy name.
 *
 * 1. A reference used the name that a copy needs, and the document had no
 *    model and no enum of that name: a discriminator mapping with a schema
 *    name that the document does not have, for example. The run made the
 *    copy, and the reference then read the copy. A second run with the same
 *    options made a copy of that copy (`NewPetPublicClientPublicClient`).
 * 2. The stop on a type of the document gave the name of the type only. The
 *    parser derives the name of an inline schema (`AppPublicClient` for the
 *    property `public_client` of `App`), and such a name is not a key of
 *    the document.
 *
 * Now a copy name must be free in the document: no model has it, no enum
 * has it, and no reference uses it. The message gives the first place of
 * the document that refers to the name.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const JSON_TYPE = 'application/json';
const STRING: TypeRef = { kind: 'primitive', type: 'string' };

const NONE: PublicClientOptions = {};
const SECRET: PublicClientOptions = { omitFields: ['secret'] };
const OPTIONS: [string, PublicClientOptions][] = [
  ['no omitFields', NONE],
  ['omitFields: secret', SECRET],
];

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

const param = (name: string, type: TypeRef): Parameter => ({ name, type, required: false });
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const enumRef = (name: string): TypeRef => ({ kind: 'enum', name });
const array = (items: TypeRef): TypeRef => ({ kind: 'array', items });
const map = (valueType: TypeRef): TypeRef => ({ kind: 'map', valueType });
const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });
const inline = (variants: TypeRef[], mapping?: Record<string, string>): TypeRef => ({
  kind: 'union',
  variants,
  ...(mapping ? { discriminator: { property: 'kind', mapping } } : {}),
});

/** A `oneOf` component over `variants`, with the mapping the parser writes for it. */
function union(name: string, variants: string[]): Model {
  return model(name, [], {
    variants: variants.map(ref),
    compositionKind: 'oneOf',
    discriminator: { property: 'kind', mapping: Object.fromEntries(variants.map((v) => [v.toLowerCase(), v])) },
  });
}

function svc(name: string, ops: Operation[]): Service {
  return { name, operations: ops };
}

function api(operations: Operation[], models: Model[], enums: Enum[] = []): ApiSpec {
  return {
    name: 'Pets',
    version: '1.0.0',
    baseUrl: 'https://api.test.com',
    services: [svc('Pets', operations)],
    models,
    enums,
    sdk: defaultSdkBehavior(),
  };
}

/**
 * `NewPet = Dog | Cat`, and only `Dog` carries the mark. Each of the two
 * declares `secret`. `Holder` declares `secret` too, and no operation reads
 * `Apart`. `dog` gives `Dog` more fields.
 */
function pets(dog: Field[] = []): Model[] {
  return [
    model('Dog', ['kind', 'secret', ...dog], PUBLIC),
    model('Cat', ['kind', 'secret']),
    union('NewPet', ['Dog', 'Cat']),
    model('Holder', ['secret', field('pet', ref('NewPet'))]),
    model('Apart', ['id']),
  ];
}

/** Marked as a whole: it sends `NewPet` with every variant. */
const importPet = (): Operation => op('post', '/pets/import', { ...PUBLIC, requestBody: ref('NewPet') });
/** Kept through `Dog`: it sends `NewPet` narrowed, and returns `NewPet`. */
const createPet = (): Operation => op('post', '/pets', { requestBody: ref('NewPet'), response: ref('NewPet') });
/** Marked as a whole: it sends `Holder` and returns `Holder`. */
const createHolder = (): Operation =>
  op('post', '/holders', { ...PUBLIC, requestBody: ref('Holder'), response: ref('Holder') });

/**
 * Each shape of the grid, with the copies that it needs.
 *
 * - `the follow-up`: `NewPetPublicClient`. With `omitFields`:
 *   `DogPublicClient`, `CatPublicClient` and `NewPetPublicClientAllVariants`.
 * - `a deeper reference`: `Dog` has a field of type `NewPet`, so the run
 *   also needs `DogPublicClient` without `omitFields`, and
 *   `DogPublicClientAllVariants` with it.
 * - `a marked sender only`: no copy. With `omitFields`: `HolderPublicClient`,
 *   and a copy of each model that `Holder` reaches through its field `pet`
 *   (#831): `NewPetPublicClient`, `DogPublicClient` and `CatPublicClient`.
 * - `a narrowed sender only`: no copy at all.
 */
const SHAPES: [string, () => ApiSpec][] = [
  ['the follow-up', () => api([importPet(), createPet()], pets())],
  ['a deeper reference', () => api([importPet(), createPet()], pets([field('friend', ref('NewPet'))]))],
  ['a marked sender only', () => api([createHolder()], pets())],
  [
    'a narrowed sender only',
    () => api([op('post', '/pets', { requestBody: ref('NewPet') })], pets([field('friend', ref('NewPet'))])),
  ],
];

const addOp = (spec: ApiSpec, operation: Operation): ApiSpec => ({
  ...spec,
  services: [svc('Pets', [...spec.services[0].operations, operation])],
});
/** `spec` with its first operation changed. That operation carries the mark, or it is the one narrowed sender. */
const changeFirstOp = (spec: ApiSpec, change: (o: Operation) => Operation): ApiSpec => {
  const [first, ...rest] = spec.services[0].operations;
  return { ...spec, services: [svc('Pets', [change(first), ...rest])] };
};
const changeModel = (spec: ApiSpec, name: string, change: (m: Model) => Model): ApiSpec => ({
  ...spec,
  models: spec.models.map((m) => (m.name === name ? change(m) : m)),
});
const addField = (spec: ApiSpec, name: string, type: TypeRef, extra: Partial<Field> = {}): ApiSpec =>
  changeModel(spec, name, (m) => ({ ...m, fields: [...m.fields, field('ghost', type, extra)] }));
/** A marked `GET /ghost`. */
const ghostOp = (extra: Partial<Operation>): Operation => op('get', '/ghost', { ...PUBLIC, ...extra });

/**
 * Each place of a reference: what it is, how a message names it, and the
 * document with a reference to the name `n` in that place.
 */
const PLACES: [string, string, (spec: ApiSpec, n: string) => ApiSpec][] = [
  ['the response of a kept operation', 'a response of GET /ghost', (s, n) => addOp(s, ghostOp({ response: ref(n) }))],
  [
    'the response of a kept operation, in an array of a map of a nullable',
    'a response of GET /ghost',
    (s, n) => addOp(s, ghostOp({ response: array(map(nullable(ref(n)))) })),
  ],
  [
    'the response of a kept operation, as an enum',
    'a response of GET /ghost',
    (s, n) => addOp(s, ghostOp({ response: enumRef(n) })),
  ],
  [
    'the mapping of an inline union in a response',
    'a response of GET /ghost',
    (s, n) => addOp(s, ghostOp({ response: inline([ref('Dog'), ref('Cat')], { dog: 'Dog', ghost: n }) })),
  ],
  [
    'a second success response',
    'a response of GET /ghost',
    (s, n) => addOp(s, ghostOp({ successResponses: [{ statusCode: 201, type: ref(n) }] })),
  ],
  [
    'an error response',
    'a response of GET /ghost',
    (s, n) => addOp(s, ghostOp({ errors: [{ statusCode: 404, type: ref(n) }] })),
  ],
  [
    'the default response',
    'a response of GET /ghost',
    (s, n) => addOp(s, ghostOp({ defaultResponse: { type: ref(n) } })),
  ],
  [
    'a response header',
    'a response of GET /ghost',
    (s, n) => addOp(s, ghostOp({ responseHeaders: [{ name: 'X-Ghost', type: ref(n), required: false }] })),
  ],
  [
    'the iterator',
    'a response of GET /ghost',
    (s, n) => addOp(s, ghostOp({ pagination: { strategy: 'cursor', param: 'after', itemType: ref(n) } })),
  ],
  [
    'a query parameter',
    'the parameter ghost of GET /ghost',
    (s, n) => addOp(s, ghostOp({ queryParams: [param('ghost', ref(n))] })),
  ],
  [
    'a header parameter',
    'the parameter X-Ghost of GET /ghost',
    (s, n) => addOp(s, ghostOp({ headerParams: [param('X-Ghost', enumRef(n))] })),
  ],
  [
    'a cookie parameter',
    'the parameter ghost of GET /ghost',
    (s, n) => addOp(s, ghostOp({ cookieParams: [param('ghost', ref(n))] })),
  ],
  [
    'the payload of a callback',
    'a callback of GET /ghost',
    (s, n) =>
      addOp(
        s,
        ghostOp({
          callbacks: [
            {
              name: 'done',
              expression: '{$request.query.url}',
              httpMethod: 'post',
              headerParams: [],
              queryParams: [],
              requestBody: ref(n),
              responses: [],
            },
          ],
        }),
      ),
  ],
  [
    'the request body of an operation marked as a whole',
    'the request body of PUT /ghost',
    (s, n) => addOp(s, op('put', '/ghost', { ...PUBLIC, requestBody: ref(n) })),
  ],
  [
    'a variant of an inline union that an operation marked as a whole sends',
    'the request body of PUT /ghost',
    (s, n) => addOp(s, op('put', '/ghost', { ...PUBLIC, requestBody: inline([ref('Cat'), ref(n)]) })),
  ],
  [
    'a second media type of the first operation',
    'the request body of FIRST',
    (s, n) =>
      changeFirstOp(s, (o) => ({
        ...o,
        requestBodyContentType: JSON_TYPE,
        requestBodyContentTypes: [JSON_TYPE, 'text/ghost'],
        requestBodyContents: [
          { contentType: JSON_TYPE, type: o.requestBody! },
          { contentType: 'text/ghost', type: ref(n) },
        ],
      })),
  ],
  [
    'a member of a body group of the first operation',
    'the parameter group target of FIRST',
    (s, n) =>
      changeFirstOp(s, (o) => ({
        ...o,
        parameterGroups: [
          { name: 'target', optional: true, variants: [{ name: 'ghost', parameters: [param('ghost', ref(n))] }] },
        ],
      })),
  ],
  [
    'the response of an operation that the surface drops',
    'a response of GET /admin',
    (s, n) => addOp(s, op('get', '/admin', { response: ref(n) })),
  ],
  [
    'the request body of an operation that the surface drops',
    'the request body of POST /admin',
    (s, n) => addOp(s, op('post', '/admin', { requestBody: inline([ref('Cat'), ref(n)]) })),
  ],
  [
    'the payload of a webhook',
    'the webhook petAdopted',
    (s, n) => ({
      ...s,
      webhooks: [
        {
          name: 'petAdopted',
          httpMethod: 'post',
          headerParams: [],
          queryParams: [],
          requestBody: ref(n),
          responses: [],
        },
      ],
    }),
  ],
  ['a field of a variant', 'the field ghost of Cat', (s, n) => addField(s, 'Cat', ref(n))],
  [
    'a field, in an array of a map of a nullable',
    'the field ghost of Cat',
    (s, n) => addField(s, 'Cat', array(map(nullable(ref(n))))),
  ],
  ['a field, as an enum', 'the field ghost of Cat', (s, n) => addField(s, 'Cat', enumRef(n))],
  [
    'a field, as a variant of an inline union',
    'the field ghost of Cat',
    (s, n) => addField(s, 'Cat', inline([STRING, ref(n)])),
  ],
  [
    'a field, in the mapping of an inline union',
    'the field ghost of Cat',
    (s, n) => addField(s, 'Cat', inline([ref('Dog'), ref('Cat')], { dog: 'Dog', ghost: n })),
  ],
  [
    '`inheritedFrom` of a field',
    'the field ghost of Cat',
    (s, n) => addField(s, 'Cat', STRING, { inheritedFrom: ref(n) }),
  ],
  ['a field of the variant with the mark', 'the field ghost of Dog', (s, n) => addField(s, 'Dog', ref(n))],
  ['a field of a model that no operation reads', 'the field ghost of Apart', (s, n) => addField(s, 'Apart', ref(n))],
  [
    'a variant of a union component',
    'a variant of NewPet',
    (s, n) => changeModel(s, 'NewPet', (m) => ({ ...m, variants: [...m.variants!, ref(n)] })),
  ],
  ['a base of a model', 'a base of Cat', (s, n) => changeModel(s, 'Cat', (m) => ({ ...m, bases: [ref(n)] }))],
  [
    'the discriminator mapping of a union component',
    'the discriminator mapping of NewPet',
    (s, n) =>
      changeModel(s, 'NewPet', (m) => ({
        ...m,
        discriminator: { ...m.discriminator!, mapping: { ...m.discriminator!.mapping, ghost: n } },
      })),
  ],
  [
    'the default of a type parameter',
    'a type parameter of Holder',
    (s, n) => changeModel(s, 'Holder', (m) => ({ ...m, typeParams: [{ name: 'T', default: ref(n) }] })),
  ],
];

/** How a message names `place` in `spec`: `FIRST` is the first operation of the document. */
function placeIn(spec: ApiSpec, place: string): string {
  const [first] = spec.services[0].operations;
  return place.replace('FIRST', `${first.httpMethod.toUpperCase()} ${first.path}`);
}

/** Each name of a reference: the name of each copy that a shape can need, and names that no copy has. */
const NAMES = [
  'NewPetPublicClient',
  'NewPetPublicClientAllVariants',
  'DogPublicClient',
  'DogPublicClientAllVariants',
  'CatPublicClient',
  'CatPublicClientAllVariants',
  'HolderPublicClient',
  'HolderPublicClientAllVariants',
  'ApartPublicClient',
  'NewPetPublicClientPublicClient',
  'Ghost',
];

/** A name that no copy has, and that no part of a document of this file uses. */
const ELSEWHERE = 'Elsewhere';

const names = (spec: ApiSpec): string[] => spec.models.map((m) => m.name);

type Outcome = { surface: PublicClientSurface } | { error: string };

type Hints = Record<string, OperationHint>;

function run(input: ApiSpec, options: PublicClientOptions, hints?: Hints): Outcome {
  try {
    return { surface: toPublicClientSurface(input, hints, options) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/** The text of the stop of a run over `input`. The run must stop. */
function stopOf(input: ApiSpec, options: PublicClientOptions = NONE, hints?: Hints): string {
  const outcome = run(input, options, hints);
  if ('surface' in outcome) throw new Error(`the run gives a surface: ${names(outcome.surface.spec).join(', ')}`);
  return outcome.error;
}

/**
 * The surface, with two checks every case must pass: the input is not
 * touched, and a second run over the result, with the same options, does not
 * stop and changes nothing.
 */
function narrow(input: ApiSpec, options: PublicClientOptions = NONE, hints?: Hints): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  expect(toPublicClientSurface(once.spec, once.operationHints, options)).toEqual(once);
  return once;
}

/** `surface`, a result for a document with a reference to `ELSEWHERE`, with that reference on `name`. */
function withReferenceOn(surface: PublicClientSurface, name: string): PublicClientSurface {
  return JSON.parse(JSON.stringify(surface).replaceAll(JSON.stringify(ELSEWHERE), JSON.stringify(name)));
}

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-copy-name-stops-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const content = (schema: unknown) => ({ content: { [JSON_TYPE]: { schema } } });
const responses = (schema?: unknown) =>
  schema === undefined ? { 204: { description: 'ok' } } : { 200: { description: 'ok', ...content(schema) } };
const TEXT = { type: 'string' };
const MARK = { 'x-public-client': true };
const ENUM_SCHEMA = { type: 'string', enum: ['a', 'b'] };
const petSchema = (kind: string, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string', enum: [kind] }, secret: TEXT },
  ...extra,
});

/**
 * The document of the follow-up, as OpenAPI. `importPet` carries the mark
 * and sends `NewPet`. `createPet` is kept through `Dog`: it sends `NewPet`
 * and returns `NewPet`. `newPet` gives the component more keywords,
 * `schemas` adds components, and `paths` adds paths.
 */
function petDocument(
  openapi: string,
  newPet: Record<string, unknown> = {},
  schemas: Record<string, unknown> = {},
  paths: Record<string, unknown> = {},
) {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets/import': {
        post: {
          operationId: 'importPet',
          tags: ['Pets'],
          ...MARK,
          requestBody: content(schemaRef('NewPet')),
          responses: responses(),
        },
      },
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: content(schemaRef('NewPet')),
          responses: responses(schemaRef('NewPet')),
        },
      },
      ...paths,
    },
    components: {
      schemas: {
        Dog: petSchema('dog', MARK),
        Cat: petSchema('cat'),
        NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')], ...newPet },
        ...schemas,
      },
    },
  };
}

/** A mapping that names `Dog`, `Cat`, and the schema name `ghost`, which the document does not have. */
const mappingWith = (ghost: string) => ({
  discriminator: { propertyName: 'kind', mapping: { dog: 'Dog', cat: 'Cat', ghost } },
});

/** A document in which a marked operation sends `App` and returns it. `App` declares `secret` and the property `public_client`. */
function appDocument(openapi: string, publicClient: unknown) {
  return {
    openapi,
    info: { title: 'Apps', version: '1.0.0' },
    paths: {
      '/apps': {
        post: {
          operationId: 'createApp',
          tags: ['Apps'],
          ...MARK,
          requestBody: content(schemaRef('App')),
          responses: responses(schemaRef('App')),
        },
      },
    },
    components: {
      schemas: { App: { type: 'object', properties: { secret: TEXT, public_client: publicClient } } },
    },
  };
}

/** An emitter that writes each model and each enum as `types/<Name>.txt`. */
const oneNamespace: Emitter = {
  language: 'test-lang',
  generateModels: (models) => models.map((m) => ({ path: `types/${m.name}.txt`, content: 'model' })),
  generateEnums: (enums) => enums.map((e) => ({ path: `types/${e.name}.txt`, content: 'enum' })),
  generateResources: () => [],
  generateClient: () => [],
  generateErrors: () => [],
  generateTests: () => [],
  fileHeader: () => '# generated',
};

const SENT =
  'is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as';
const BOTH_SURFACES = 'is both request and response surface and would be copied as';
/** The end of the message of a stop on a reference in `place` to a name that no type has. */
const onReference = (place: string): string =>
  `but ${place} refers to that name, and no model and no enum of the document has it`;

// ---------------------------------------------------------------------------
// A reference to a name that the document does not have
// ---------------------------------------------------------------------------

describe('#g07: a reference uses the name of a copy, and no type of the document has that name', () => {
  it('stops on the document of the follow-up, with each set of options', () => {
    // A response refers to `NewPetPublicClient`, and the document has no such model. Before the
    // fix the run made the copy `NewPetPublicClient`, and the response then read the copy. A
    // second run without `omitFields` made `NewPetPublicClientPublicClient`.
    const ghost = op('get', '/ghost', { ...PUBLIC, response: ref('NewPetPublicClient') });
    const input = api([importPet(), createPet(), ghost], pets());
    const text = `public-client: NewPet ${SENT} NewPetPublicClient, ${onReference('a response of GET /ghost')}`;
    expect(text).toBe(
      'public-client: NewPet is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as NewPetPublicClient, but a response of GET /ghost refers to that name, and no model and no enum of the document has it',
    );
    for (const [, options] of OPTIONS) expect(stopOf(input, options)).toBe(text);
    // The document without that operation gives the surface, as before.
    expect(names(narrow(api([importPet(), createPet()], pets())).spec)).toEqual([
      'Dog',
      'Cat',
      'NewPet',
      'NewPetPublicClient',
      'Holder',
      'Apart',
    ]);
  });

  it.each(PLACES)('stops when the name is in %s: the message gives `%s`', (_label, place, put) => {
    const input = put(SHAPES[0][1](), 'NewPetPublicClient');
    const text = `public-client: NewPet ${SENT} NewPetPublicClient, ${onReference(placeIn(input, place))}`;
    for (const [, options] of OPTIONS) expect(stopOf(input, options)).toBe(text);
  });

  it('stops for each kind of copy name', () => {
    const friends = SHAPES[1][1];
    const inResponse = (shape: () => ApiSpec, n: string): ApiSpec => PLACES[0][2](shape(), n);
    const end = onReference('a response of GET /ghost');
    // The copy of a model that reaches the component that a narrowed body sends.
    expect(stopOf(inResponse(friends, 'DogPublicClient'))).toBe(
      `public-client: Dog reaches a component that one operation sends with its public variants only, and another reader reads Dog as written, and would be copied as DogPublicClient, ${end}`,
    );
    // The copy without the omitted fields, with the first name.
    expect(stopOf(inResponse(SHAPES[0][1], 'CatPublicClient'), SECRET)).toBe(
      `public-client: Cat ${BOTH_SURFACES} CatPublicClient, ${end}`,
    );
    expect(stopOf(inResponse(SHAPES[2][1], 'HolderPublicClient'), SECRET)).toBe(
      `public-client: Holder ${BOTH_SURFACES} HolderPublicClient, ${end}`,
    );
    // The copy without the omitted fields, with the second name: the models hold the narrowed copy.
    expect(stopOf(inResponse(SHAPES[0][1], 'NewPetPublicClientAllVariants'), SECRET)).toBe(
      `public-client: NewPet ${BOTH_SURFACES} NewPetPublicClientAllVariants, ${end}`,
    );
    expect(stopOf(inResponse(friends, 'DogPublicClientAllVariants'), SECRET)).toBe(
      `public-client: Dog ${BOTH_SURFACES} DogPublicClientAllVariants, ${end}`,
    );
    // Without `omitFields` the run needs none of the three names of pass 3, and gives the surface.
    for (const name of ['CatPublicClient', 'NewPetPublicClientAllVariants']) {
      expect(names(narrow(inResponse(SHAPES[0][1], name)).spec)).not.toContain(name);
    }
    expect(names(narrow(inResponse(SHAPES[2][1], 'HolderPublicClient')).spec)).not.toContain('HolderPublicClient');
  });

  // The oracle. The same document with the reference on a name that no copy has (`Elsewhere`)
  // gives a surface, and that surface says which copies the run needs. The run must stop exactly
  // when it needs a copy with the name of the reference. In each other case the reference changes
  // nothing: the surface is the surface of that other document, the name of the reference aside.
  // So no model of a result has the name of a reference, and a second run changes nothing.
  it('stops exactly when a copy needs the name of the reference, for each shape, name, place and set of options', () => {
    const counts: Record<string, { stops: number; surfaces: number }> = {};
    for (const [shapeLabel, shape] of SHAPES) {
      const count = (counts[shapeLabel] = { stops: 0, surfaces: 0 });
      for (const [label, place, put] of PLACES) {
        for (const name of NAMES) {
          for (const [optionLabel, options] of OPTIONS) {
            const where = `${shapeLabel}: ${name} in ${label}, ${optionLabel}`;
            const input = put(shape(), name);
            const elsewhere = narrow(put(shape(), ELSEWHERE), options);
            const outcome = run(input, options);
            if (names(elsewhere.spec).includes(name)) {
              const end = `would be copied as ${name}, ${onReference(placeIn(input, place))}`;
              expect('error' in outcome ? outcome.error.slice(-end.length) : 'a surface', where).toBe(end);
              count.stops++;
            } else {
              const expected = withReferenceOn(elsewhere, name);
              expect(names(expected.spec), where).not.toContain(name);
              expect('surface' in outcome ? outcome.surface : outcome.error, where).toEqual(expected);
              // One run and two runs agree, and the input is as it was.
              expect(narrow(input, options), where).toEqual(expected);
              count.surfaces++;
            }
          }
        }
      }
    }
    expect(counts).toMatchInlineSnapshot(`
      {
        "a deeper reference": {
          "stops": 224,
          "surfaces": 480,
        },
        "a marked sender only": {
          "stops": 128,
          "surfaces": 576,
        },
        "a narrowed sender only": {
          "stops": 4,
          "surfaces": 700,
        },
        "the follow-up": {
          "stops": 160,
          "surfaces": 544,
        },
      }
    `);
  });

  it('stops the same with operation hints, and leaves the hints as they are', () => {
    // Each operation has a hint with `split`, `defaults` and `inferFromClient`.
    const hintsOf = (spec: ApiSpec): Hints =>
      Object.fromEntries(
        spec.services[0].operations.map((o) => [
          `${o.httpMethod.toUpperCase()} ${o.path}`,
          {
            inferFromClient: ['secret', 'client_id'],
            defaults: { secret: 's', kind: 'x' },
            split: [
              { name: 'with_dog', targetVariant: 'Dog', exposedParams: ['secret', 'kind'] },
              { name: 'with_cat', targetVariant: 'Cat', optionalParams: ['secret'] },
            ],
          },
        ]),
      );
    const inResponse = PLACES[0][2];
    const taken = inResponse(SHAPES[1][1](), 'DogPublicClient');
    const hints = hintsOf(taken);
    const before = structuredClone(hints);
    for (const [, options] of OPTIONS) expect(stopOf(taken, options, hints)).toBe(stopOf(taken, options));
    expect(hints).toEqual(before);
    // A reference with a name that no copy needs changes no hint.
    const free = inResponse(SHAPES[1][1](), 'Ghost');
    const without = SHAPES[1][1]();
    for (const [, options] of OPTIONS) {
      const { operationHints } = narrow(free, options, hintsOf(free));
      const { 'GET /ghost': _ghost, ...rest } = operationHints!;
      expect(rest).toEqual(narrow(without, options, hintsOf(without)).operationHints);
    }
  });

  it('reads the document in the other order to the same stop', () => {
    // The services, the operations and the models in the other order: the run stops on the same
    // name. The place is the first one in the order of the document.
    const input = PLACES[0][2](SHAPES[1][1](), 'DogPublicClient');
    const reversed: ApiSpec = {
      ...input,
      services: [svc('Pets', [...input.services[0].operations].reverse())],
      models: [...input.models].reverse(),
    };
    const end = `would be copied as DogPublicClient, ${onReference('a response of GET /ghost')}`;
    expect(stopOf(input)).toContain(end);
    expect(stopOf(reversed)).toContain(end);
  });

  it('stops on the document of #831, in which a field of one variant refers to the copy of the other variant', () => {
    // `Cat` has a field of type `DogPublicClient`, and the document has no such model. `Dog` has
    // a field of type `NewPet`, so the run needs the copy `DogPublicClient`. Before, the run made
    // that copy, and the field of `Cat` then read it. With `omitFields` a second run made one more
    // copy (#831, `Left as is`). Now the first run stops, so no later run gets such a surface.
    const input = addField(SHAPES[1][1](), 'Cat', ref('DogPublicClient'));
    const text =
      'public-client: Dog reaches a component that one operation sends with its public variants only, and another reader reads Dog as written, and would be copied as DogPublicClient, but the field ghost of Cat refers to that name, and no model and no enum of the document has it';
    for (const [, options] of OPTIONS) expect(stopOf(input, options)).toBe(text);
    // The same field on a name that no copy has gives a surface, and a second run changes nothing.
    for (const [, options] of OPTIONS) {
      const surface = narrow(addField(SHAPES[1][1](), 'Cat', ref('Ghost')), options);
      expect(names(surface.spec)).toContain('DogPublicClient');
    }
  });

  it('does not change the input', () => {
    const input = PLACES[0][2](SHAPES[0][1](), 'NewPetPublicClient');
    const before = structuredClone(input);
    expect(() => toPublicClientSurface(input, undefined)).toThrow();
    expect(input).toEqual(before);
  });
});

describe.each(['3.0.3', '3.1.0'])(
  '#g07: a discriminator mapping names a schema that the document does not have, OpenAPI %s',
  (openapi) => {
    const text = (place: string): string => `public-client: NewPet ${SENT} NewPetPublicClient, ${onReference(place)}`;

    it('stops when the mapping of the component that the body sends names the copy', async () => {
      // Before the fix one run gave `NewPet` and `NewPetPublicClient`, and a second run added
      // `NewPetPublicClientPublicClient`.
      const input = await parse(petDocument(openapi, mappingWith('NewPetPublicClient')));
      expect(names(input)).toEqual(['Dog', 'Cat', 'NewPet']);
      expect(input.models[2].discriminator?.mapping).toEqual({
        dog: 'Dog',
        cat: 'Cat',
        ghost: 'NewPetPublicClient',
      });
      for (const [, options] of OPTIONS) {
        expect(stopOf(input, options)).toBe(text('the discriminator mapping of NewPet'));
      }
    });

    it('stops when the mapping of another component names the copy', async () => {
      const other = { Other: { oneOf: [schemaRef('Dog'), schemaRef('Cat')], ...mappingWith('NewPetPublicClient') } };
      const input = await parse(petDocument(openapi, {}, other));
      for (const [, options] of OPTIONS) {
        expect(stopOf(input, options)).toBe(text('the discriminator mapping of Other'));
      }
    });

    it('stops when the mapping of an inline union of a response names the copy', async () => {
      // Before the fix the result was stable, and the mapping of the response named the copy.
      const getOther = {
        get: {
          operationId: 'getOther',
          tags: ['Pets'],
          ...MARK,
          responses: responses({
            oneOf: [schemaRef('Dog'), schemaRef('Cat')],
            ...mappingWith('NewPetPublicClient'),
          }),
        },
      };
      const input = await parse(petDocument(openapi, {}, {}, { '/other': getOther }));
      for (const [, options] of OPTIONS) expect(stopOf(input, options)).toBe(text('a response of GET /other'));
    });

    it('gives the surface, as before, when the mapping names a schema that no copy has the name of', async () => {
      const input = await parse(petDocument(openapi, mappingWith('Ghost')));
      expect(names(narrow(input).spec)).toEqual(['Dog', 'Cat', 'NewPet', 'NewPetPublicClient']);
      expect(names(narrow(input, SECRET).spec)).toEqual([
        'Dog',
        'DogPublicClient',
        'Cat',
        'CatPublicClient',
        'NewPet',
        'NewPetPublicClientAllVariants',
        'NewPetPublicClient',
      ]);
    });

    it('stops on the second name of a copy only when the run needs that name', async () => {
      // The second name is free without `omitFields`, and taken with it.
      const second = await parse(petDocument(openapi, mappingWith('NewPetPublicClientAllVariants')));
      expect(names(narrow(second).spec)).toEqual(['Dog', 'Cat', 'NewPet', 'NewPetPublicClient']);
      expect(stopOf(second, SECRET)).toBe(
        `public-client: NewPet ${BOTH_SURFACES} NewPetPublicClientAllVariants, ${onReference('the discriminator mapping of NewPet')}`,
      );
    });

    it('stops `oagen resolve --public-client` and `generate` with the same message', async () => {
      const doc = petDocument(openapi, mappingWith('NewPetPublicClient'));
      const file = await writeDoc(doc);
      await expect(resolveCommand({ spec: file, format: 'json', publicClient: true })).rejects.toThrow(
        text('the discriminator mapping of NewPet'),
      );
      await expect(
        generate(await parse(doc), oneNamespace, {
          namespace: 'Pets',
          outputDir: '/nonexistent',
          dryRun: true,
          publicClient: true,
        }),
      ).rejects.toThrow(text('the discriminator mapping of NewPet'));
    });
  },
);

// ---------------------------------------------------------------------------
// The place of a type that has the name
// ---------------------------------------------------------------------------

describe.each(['3.0.3', '3.1.0'])(
  '#g07: the stop on a type gives the place that refers to it, OpenAPI %s',
  (openapi) => {
    it('names the property of an inline enum that the parser named', async () => {
      // `AppPublicClient` is not a key of the document. Before the fix the message ended with
      // "an enum of that name already exists".
      const input = await parse(appDocument(openapi, ENUM_SCHEMA));
      expect(names(input)).toEqual(['App']);
      expect(input.enums.map((e) => e.name)).toEqual(['AppPublicClient']);
      expect(stopOf(input, SECRET)).toBe(
        'public-client: App is both request and response surface and would be copied as AppPublicClient, but an enum of that name already exists: the field public_client of App refers to it',
      );
      // Without `omitFields` the run makes no copy of `App`.
      expect(names(narrow(input).spec)).toEqual(['App']);
    });

    it('names the property of an inline object that the parser named', async () => {
      const input = await parse(appDocument(openapi, { type: 'object', properties: { id: TEXT } }));
      expect(names(input)).toEqual(['App', 'AppPublicClient']);
      expect(stopOf(input, SECRET)).toBe(
        `public-client: App ${BOTH_SURFACES} AppPublicClient, but a model of that name already exists: the field public_client of App refers to it`,
      );
    });

    it('names the property when the inline enum is the items of an array', async () => {
      const input = await parse(appDocument(openapi, { type: 'array', items: ENUM_SCHEMA }));
      expect(input.enums.map((e) => e.name)).toEqual(['AppPublicClient']);
      expect(stopOf(input, SECRET)).toBe(
        `public-client: App ${BOTH_SURFACES} AppPublicClient, but an enum of that name already exists: the field public_client of App refers to it`,
      );
    });

    it('names the parameter of an inline enum that the parser named from the tag', async () => {
      // The tag is `NewPet`, and the query parameter `public_client` is an inline enum:
      // `NewPetPublicClient`. The operation is one that the surface drops.
      const listAdmin = {
        get: {
          operationId: 'listAdmin',
          tags: ['NewPet'],
          parameters: [{ name: 'public_client', in: 'query', schema: ENUM_SCHEMA }],
          responses: responses(),
        },
      };
      const input = await parse(petDocument(openapi, {}, {}, { '/admin': listAdmin }));
      expect(input.enums.map((e) => e.name)).toContain('NewPetPublicClient');
      expect(stopOf(input)).toBe(
        `public-client: NewPet ${SENT} NewPetPublicClient, but an enum of that name already exists: the parameter public_client of GET /admin refers to it`,
      );
    });

    it('names the first place of the document for a component: a model before an operation', async () => {
      const schemas = {
        NewPetPublicClient: ENUM_SCHEMA,
        Token: { type: 'object', properties: { mode: schemaRef('NewPetPublicClient') } },
      };
      const getToken = {
        get: {
          operationId: 'getToken',
          tags: ['Pets'],
          ...MARK,
          parameters: [{ name: 'mode', in: 'query', schema: schemaRef('NewPetPublicClient') }],
          responses: responses(schemaRef('Token')),
        },
      };
      const input = await parse(petDocument(openapi, {}, schemas, { '/token': getToken }));
      expect(stopOf(input)).toBe(
        `public-client: NewPet ${SENT} NewPetPublicClient, but an enum of that name already exists: the field mode of Token refers to it`,
      );
      // Without the model, the parameter is the first place.
      const { Token: _token, ...enumOnly } = schemas;
      const parameterOnly = await parse(
        petDocument(openapi, {}, enumOnly, { '/token': { get: { ...getToken.get, responses: responses() } } }),
      );
      expect(stopOf(parameterOnly)).toBe(
        `public-client: NewPet ${SENT} NewPetPublicClient, but an enum of that name already exists: the parameter mode of GET /token refers to it`,
      );
    });

    it('gives no place for a component that no place refers to', async () => {
      const text = (kind: string): string =>
        `public-client: NewPet ${SENT} NewPetPublicClient, but ${kind} of that name already exists`;
      const anEnum = await parse(petDocument(openapi, {}, { NewPetPublicClient: ENUM_SCHEMA }));
      expect(stopOf(anEnum)).toBe(text('an enum'));
      const aModel = await parse(
        petDocument(openapi, {}, { NewPetPublicClient: { type: 'object', properties: { id: TEXT } } }),
      );
      expect(stopOf(aModel)).toBe(text('a model'));
      // A model that refers only to itself: that reference does not say where the name comes from.
      const itself = { type: 'object', properties: { next: schemaRef('NewPetPublicClient') } };
      const onlyItself = await parse(petDocument(openapi, {}, { NewPetPublicClient: itself }));
      expect(stopOf(onlyItself)).toBe(text('a model'));
    });
  },
);

describe('#g07: the place of a type that has the name of a copy', () => {
  const withType = (spec: ApiSpec, kind: 'a model' | 'an enum'): ApiSpec =>
    kind === 'a model'
      ? { ...spec, models: [...spec.models, model('NewPetPublicClient', ['x'])] }
      : { ...spec, enums: [{ name: 'NewPetPublicClient', values: [] }] };

  it.each(PLACES)('gives the place when the type is read from %s: `%s`', (_label, place, put) => {
    for (const kind of ['a model', 'an enum'] as const) {
      const input = withType(put(SHAPES[0][1](), 'NewPetPublicClient'), kind);
      const text = `public-client: NewPet ${SENT} NewPetPublicClient, but ${kind} of that name already exists: ${placeIn(input, place)} refers to it`;
      for (const [, options] of OPTIONS) expect(stopOf(input, options)).toBe(text);
    }
  });

  it('gives the first place in the order of the document: the models, then the operations, then the webhooks', () => {
    const [inResponse, inField, inWebhook] = [
      'the response of a kept operation',
      'a field of a variant',
      'the payload of a webhook',
    ].map((label) => PLACES.find(([l]) => l === label)![2]);
    const end = (place: string): string => `but an enum of that name already exists: ${place} refers to it`;
    const all = withType(
      inWebhook(inResponse(inField(SHAPES[0][1](), 'NewPetPublicClient'), 'NewPetPublicClient'), 'NewPetPublicClient'),
      'an enum',
    );
    expect(stopOf(all)).toContain(end('the field ghost of Cat'));
    const noField = withType(
      inWebhook(inResponse(SHAPES[0][1](), 'NewPetPublicClient'), 'NewPetPublicClient'),
      'an enum',
    );
    expect(stopOf(noField)).toContain(end('a response of GET /ghost'));
    const webhookOnly = withType(inWebhook(SHAPES[0][1](), 'NewPetPublicClient'), 'an enum');
    expect(stopOf(webhookOnly)).toContain(end('the webhook petAdopted'));
    // In one operation: a parameter, then the request body, then a response.
    const one = (extra: Partial<Operation>): ApiSpec =>
      withType(addOp(SHAPES[0][1](), op('put', '/ghost', { ...PUBLIC, ...extra })), 'an enum');
    const type = enumRef('NewPetPublicClient');
    expect(stopOf(one({ queryParams: [param('q', type)], requestBody: type, response: type }))).toContain(
      end('the parameter q of PUT /ghost'),
    );
    expect(stopOf(one({ requestBody: type, response: type }))).toContain(end('the request body of PUT /ghost'));
    expect(stopOf(one({ response: type }))).toContain(end('a response of PUT /ghost'));
  });

  it('names the model when a model and an enum both have the name, with the place', () => {
    const input = PLACES[0][2](SHAPES[0][1](), 'NewPetPublicClient');
    const both: ApiSpec = {
      ...input,
      models: [...input.models, model('NewPetPublicClient', ['x'])],
      enums: [{ name: 'NewPetPublicClient', values: [] }],
    };
    expect(stopOf(both)).toBe(
      `public-client: NewPet ${SENT} NewPetPublicClient, but a model of that name already exists: a response of GET /ghost refers to it`,
    );
  });

  it('gives no place for a type that only refers to itself', () => {
    const input = SHAPES[0][1]();
    const itself = model('NewPetPublicClient', [field('next', ref('NewPetPublicClient'))], {
      variants: [ref('NewPetPublicClient')],
      bases: [ref('NewPetPublicClient')],
      discriminator: { property: 'kind', mapping: { self: 'NewPetPublicClient' } },
    });
    expect(stopOf({ ...input, models: [...input.models, itself] })).toBe(
      `public-client: NewPet ${SENT} NewPetPublicClient, but a model of that name already exists`,
    );
  });
});

// ---------------------------------------------------------------------------
// What stays
// ---------------------------------------------------------------------------

describe('#g07: left as it is', () => {
  it('gives the surface, as before, for a reference to a name that no copy needs', () => {
    // `Ghost` is no name of a copy. `CatPublicClient` is one only with `omitFields`.
    for (const [, , put] of PLACES) {
      for (const name of ['Ghost', 'CatPublicClient', 'NewPetPublicClientPublicClient']) {
        const surface = narrow(put(SHAPES[0][1](), name));
        expect(names(surface.spec)).toEqual(['Dog', 'Cat', 'NewPet', 'NewPetPublicClient', 'Holder', 'Apart']);
      }
    }
  });

  it('does not stop a later run on a reference that an earlier run removed', () => {
    // An operation that the surface drops refers to `NewPetPublicClientAllVariants`. One run with
    // `omitFields` reads the document in full, and stops. A run without `omitFields` needs no
    // such name, and its surface does not have that operation. So a later run with `omitFields`
    // over that surface finds no reference with the name, and gives the three models of `NewPet`.
    const admin = op('get', '/admin', { response: ref('NewPetPublicClientAllVariants') });
    const input = api([importPet(), createPet(), admin], pets());
    expect(stopOf(input, SECRET)).toBe(
      `public-client: NewPet ${BOTH_SURFACES} NewPetPublicClientAllVariants, ${onReference('a response of GET /admin')}`,
    );
    const first = narrow(input);
    expect(first.spec.services[0].operations.map((o) => o.path)).toEqual(['/pets/import', '/pets']);
    const second = toPublicClientSurface(first.spec, first.operationHints, SECRET);
    expect(names(second.spec).filter((name) => name.startsWith('NewPet'))).toEqual([
      'NewPet',
      'NewPetPublicClientAllVariants',
      'NewPetPublicClient',
    ]);
    // That surface is the surface of one run over the document without the operation.
    expect(second).toEqual(narrow(api([importPet(), createPet()], pets()), SECRET));
  });

  it('does not read the target of a `split` wrapper as a reference', () => {
    // A wrapper of the hint of the operation marked as a whole targets `DogPublicClient`, and the
    // body has no such variant. A hint is not part of the IR, and the checks of the hints are
    // apart from this run. The run makes the copy `DogPublicClient`, as before, and the wrapper
    // stays as it is.
    const input = SHAPES[1][1]();
    const hints: Hints = { 'POST /pets/import': { split: [{ name: 'ghost', targetVariant: 'DogPublicClient' }] } };
    const surface = narrow(input, NONE, hints);
    expect(names(surface.spec)).toContain('DogPublicClient');
    expect(surface.operationHints).toEqual(hints);
  });

  it('does not read the name of a service, of a parameter group or of an operation as a reference', () => {
    const input = api(
      [
        importPet(),
        createPet(),
        op('get', '/NewPetPublicClient', {
          ...PUBLIC,
          name: 'NewPetPublicClient',
          parameterGroups: [{ name: 'NewPetPublicClient', optional: true, variants: [] }],
        }),
      ],
      pets(),
    );
    const named: ApiSpec = { ...input, services: [{ ...input.services[0], name: 'NewPetPublicClient' }] };
    expect(names(narrow(named).spec)).toContain('NewPetPublicClient');
  });
});
