import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Operation } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';

/**
 * G30 (follow-up of #822): an operation without `x-public-client` is kept
 * through the marked variants of its body, and the run narrows the body to
 * those variants. The parser reads the query parameters that the body owns
 * from that body. After #822 the run moved such a parameter in one
 * direction only, and to the end of `queryParams`:
 *
 * 1. A query parameter that only the narrowed body owns stayed in
 *    `queryParams`. Example: the body `oneOf [Dog, Cat]`, only `Dog`
 *    declares `breed`, and only `Dog` stays.
 * 2. A parameter that went back to `queryParams` went to the end. The two
 *    lists did not hold the place of a parameter in the document.
 *
 * Now the run moves a parameter in the two directions, when the answer of
 * the models for its name changes with the narrow step, and each parameter
 * that moves gets its place in the document (`Operation.queryParamOrder`).
 *
 * The oracle: `createPet` on the surface of a document has the two lists
 * and the key that the parser gives for the same document with the unmarked
 * variants deleted by hand from the body. The block `left as it is` pins
 * the documents where the oracle does not hold.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const MULTIPART_TYPE = 'multipart/form-data';
const XML_TYPE = 'application/xml';
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const MARK = { 'x-public-client': true };
const STRING = { type: 'string' };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g30-lists-'));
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

type Hints = Record<string, OperationHint> | undefined;

/**
 * The surface, with two checks that each case must pass: the run does not
 * change its input, and a second run over the result changes nothing.
 */
function narrow(input: ApiSpec, hints?: Hints, options: PublicClientOptions = {}): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  expect(toPublicClientSurface(once.spec, once.operationHints, options)).toEqual(once);
  return once;
}

const reread = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const oneOf = (...names: string[]) => ({ oneOf: names.map(ref) });
const object = (names: string[], extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: Object.fromEntries(names.map((n) => [n, STRING])),
  ...extra,
});

/** The components of each document. `Dog`, `Puppy`, `Stray` and `NewUser` carry `x-public-client: true`. */
const SCHEMAS: Record<string, unknown> = {
  Dog: object(['kind', 'breed', 'name', SECRET], MARK),
  Puppy: object(['kind', 'breed', 'age', 'name', SECRET], MARK),
  Stray: object(['breed'], MARK),
  Cat: object(['kind', 'indoor', 'name', SECRET]),
  Bird: object(['kind', 'indoor', 'wingspan', SECRET]),
  Pet: object(['id', 'name']),
  // One model in the IR, with the fields of each branch of the `oneOf`.
  NewUser: { ...MARK, allOf: [ref('Pet'), { oneOf: [object(['password']), object(['hash'])] }] },
};

type Content = Record<string, unknown>;

interface PetsDoc {
  openapi: string;
  /** The schema of each media type of the body of `createPet`, in document order. */
  content: Content;
  /** The query parameters of `createPet`, in document order. */
  params: string[];
  method?: string;
  /** More keys of the Operation Object, more paths, and more components. */
  operation?: Record<string, unknown>;
  paths?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
}

/** A document with one operation, `POST /pets` (`createPet`), that carries no mark. */
function petsDoc({ openapi, content, params, method = 'post', operation, paths, schemas }: PetsDoc) {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        [method]: {
          operationId: 'createPet',
          tags: ['Pets'],
          parameters: params.map((name) => ({ name, in: 'query', schema: STRING })),
          requestBody: {
            content: Object.fromEntries(Object.entries(content).map(([type, schema]) => [type, { schema }])),
          },
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
      },
      ...paths,
    },
    components: { schemas: { ...SCHEMAS, ...schemas } },
  };
}

const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opNamed = (spec: ApiSpec, name = 'createPet'): Operation => {
  const found = allOps(spec).find((o) => o.name === name);
  if (!found) throw new Error(`no operation ${name}`);
  return found;
};
const names = (params: { name: string }[] | undefined): string[] => (params ?? []).map((p) => p.name);

/** The two lists and the key of an operation, as names. */
const lists = (o: Operation) => ({
  query: names(o.queryParams),
  bodyOwned: names(o.bodyOwnedQueryParams),
  order: o.queryParamOrder,
});

/** The keys of the operation from `pathParams` to `headerParams`, as its JSON text has them. */
const keysAround = (o: Operation): string[] => {
  const keys = Object.keys(reread(o));
  return keys.slice(keys.indexOf('pathParams'), keys.indexOf('headerParams') + 1);
};

/**
 * `createPet` on the surface of `doc`, with the oracle: it has the two
 * lists, the key and the key places that the parser gives for `byHand`, and
 * the run moves no parameter in `byHand`.
 */
async function expectByHand(doc: PetsDoc, byHand: PetsDoc, hints?: Hints, options?: PublicClientOptions) {
  const input = await parse(petsDoc(doc));
  const kept = opNamed(narrow(input, hints, options).spec);
  const hand = await parse(petsDoc(byHand));
  expect(lists(kept)).toEqual(lists(opNamed(hand)));
  expect(keysAround(kept)).toEqual(keysAround(opNamed(hand)));
  expect(lists(opNamed(narrow(hand, hints, options).spec))).toEqual(lists(opNamed(hand)));
  // Each parameter is the object of the document, in its list.
  const objects = new Set([...opNamed(input).queryParams, ...(opNamed(input).bodyOwnedQueryParams ?? [])]);
  for (const param of [...kept.queryParams, ...(kept.bodyOwnedQueryParams ?? [])]) {
    expect(objects.has(param)).toBe(true);
  }
  return { input, kept };
}

// ---------------------------------------------------------------------------
// The two rows of the follow-up
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g30: the two rows of the follow-up, OpenAPI %s', (openapi) => {
  it('moves a parameter to `bodyOwnedQueryParams` when only the variant that stays declares it', async () => {
    // `Dog` and `Cat` declare `name`. Only `Dog` declares `breed`, and only `Dog` stays.
    const params = ['q', 'breed', 'indoor', 'name'];
    const written = { openapi, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') }, params };
    const { input, kept } = await expectByHand(written, { ...written, content: { [JSON_TYPE]: oneOf('Dog') } });
    expect(lists(opNamed(input))).toEqual({
      query: ['q', 'breed', 'indoor'],
      bodyOwned: ['name'],
      order: ['q', 'breed', 'indoor', 'name'],
    });
    // Before, `breed` stayed in `queryParams`, and an SDK sent it in the URL and in the body.
    expect(lists(kept)).toEqual({
      query: ['q', 'indoor'],
      bodyOwned: ['breed', 'name'],
      order: ['q', 'breed', 'indoor', 'name'],
    });
    expect(kept.bodyOwnedQueryParams![0]).toBe(opNamed(input).queryParams[1]);
  });

  it('puts a parameter that goes back to `queryParams` at its place in the document', async () => {
    // `Cat` and `Bird` declare `indoor`, and `Dog` does not. The run drops the JSON body.
    const params = ['q', 'indoor', 'name', 'z'];
    const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Puppy') };
    const { input, kept } = await expectByHand(
      { openapi, content, params },
      { openapi, content: { [FORM_TYPE]: oneOf('Dog', 'Puppy') }, params },
    );
    expect(lists(opNamed(input))).toEqual({
      query: ['q', 'name', 'z'],
      bodyOwned: ['indoor'],
      order: ['q', 'indoor', 'name', 'z'],
    });
    // `indoor` goes back before `name`, and `name` goes to the body: `Dog` and `Puppy` declare
    // it, and `Bird` of the JSON body does not. Before, the lists were `[q, name, z, indoor]` and `[]`.
    expect(lists(kept)).toEqual({
      query: ['q', 'indoor', 'z'],
      bodyOwned: ['name'],
      order: ['q', 'indoor', 'name', 'z'],
    });
    expect(kept.queryParams[1]).toBe(opNamed(input).bodyOwnedQueryParams![0]);
    expect(kept.bodyOwnedQueryParams![0]).toBe(opNamed(input).queryParams[1]);
  });

  it('removes the key with the last parameter of a list, and writes it with the first one', async () => {
    // The last parameter of the body goes back: one list, and no key.
    const back = await expectByHand(
      {
        openapi,
        content: { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Stray', 'Bird') },
        params: ['q', 'indoor'],
      },
      { openapi, content: { [FORM_TYPE]: oneOf('Stray') }, params: ['q', 'indoor'] },
    );
    expect(lists(opNamed(back.input))).toEqual({ query: ['q'], bodyOwned: ['indoor'], order: ['q', 'indoor'] });
    expect(lists(back.kept)).toEqual({ query: ['q', 'indoor'], bodyOwned: [], order: undefined });
    expect('queryParamOrder' in back.kept).toBe(false);
    expect(back.kept.bodyOwnedQueryParams).toBeUndefined();
    // The body gets its first parameter: two lists, and the key.
    const first = await expectByHand(
      { openapi, content: { [JSON_TYPE]: oneOf('Stray', 'Cat') }, params: ['q', 'breed', 'z'] },
      { openapi, content: { [JSON_TYPE]: oneOf('Stray') }, params: ['q', 'breed', 'z'] },
    );
    expect(lists(opNamed(first.input))).toEqual({ query: ['q', 'breed', 'z'], bodyOwned: [], order: undefined });
    expect(lists(first.kept)).toEqual({ query: ['q', 'z'], bodyOwned: ['breed'], order: ['q', 'breed', 'z'] });
    // The body gets each query parameter: one list, and no key.
    const each = await expectByHand(
      { openapi, content: { [JSON_TYPE]: oneOf('Stray', 'Cat') }, params: ['breed'] },
      { openapi, content: { [JSON_TYPE]: oneOf('Stray') }, params: ['breed'] },
    );
    expect(lists(each.kept)).toEqual({ query: [], bodyOwned: ['breed'], order: undefined });
  });
});

// ---------------------------------------------------------------------------
// The oracle: the lists of the document changed by hand
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g30: the two lists are those of the document changed by hand, OpenAPI %s', (openapi) => {
  const nullable = (schema: unknown) =>
    openapi === '3.0.3' ? { oneOf: [schema], nullable: true } : { oneOf: [schema, { type: 'null' }] };
  const mapping = (...models: string[]) => ({
    propertyName: 'kind',
    mapping: Object.fromEntries(models.map((m) => [m.toLowerCase(), `#/components/schemas/${m}`])),
  });
  const dogInline = object(['breed', 'name', SECRET], MARK);
  const schemas = {
    DogOrCat: oneOf('Dog', 'Cat'),
    DogOnly: oneOf('Dog'),
    DogOrCatAlias: ref('DogOrCat'),
    DogOnlyAlias: ref('DogOnly'),
    NewPet: { oneOf: [object(['breed', 'name'], MARK), object(['indoor', 'name']), object(['breed', 'age'], MARK)] },
    NewPetOnly: { oneOf: [object(['breed', 'name'], MARK), object(['breed', 'age'], MARK)] },
    // The mark is on the union component, so the run keeps it as one variant, with each of its variants.
    CatOrPuppy: { ...oneOf('Cat', 'Puppy'), ...MARK },
  };
  /** Each query parameter of these cases, in an order that puts each body field between two others. */
  const PARAMS = ['z', SECRET, 'indoor', 'q', 'breed', 'id', 'name', 'kind', 'age'];

  /** Each way to write the body, and the same body with the unmarked variants deleted by hand. */
  const CASES: [string, Content, Content][] = [
    ['an inline oneOf', { [JSON_TYPE]: oneOf('Dog', 'Cat') }, { [JSON_TYPE]: oneOf('Dog') }],
    ['a $ref to a oneOf component', { [JSON_TYPE]: ref('DogOrCat') }, { [JSON_TYPE]: ref('DogOnly') }],
    ['a nullable wrapper', { [JSON_TYPE]: nullable(ref('DogOrCat')) }, { [JSON_TYPE]: nullable(ref('DogOnly')) }],
    ['an alias of a oneOf component', { [JSON_TYPE]: ref('DogOrCatAlias') }, { [JSON_TYPE]: ref('DogOnlyAlias') }],
    ['an anyOf', { [JSON_TYPE]: { anyOf: [ref('Dog'), ref('Cat')] } }, { [JSON_TYPE]: { anyOf: [ref('Dog')] } }],
    [
      'a discriminator with a mapping',
      { [JSON_TYPE]: { ...oneOf('Dog', 'Cat'), discriminator: mapping('Dog', 'Cat') } },
      { [JSON_TYPE]: { ...oneOf('Dog'), discriminator: mapping('Dog') } },
    ],
    [
      'a discriminator without a mapping',
      { [JSON_TYPE]: { ...oneOf('Dog', 'Cat'), discriminator: { propertyName: 'kind' } } },
      { [JSON_TYPE]: { ...oneOf('Dog'), discriminator: { propertyName: 'kind' } } },
    ],
    [
      'three variants, two with the mark',
      { [JSON_TYPE]: oneOf('Dog', 'Cat', 'Puppy') },
      { [JSON_TYPE]: oneOf('Dog', 'Puppy') },
    ],
    ['each variant with the mark', { [JSON_TYPE]: oneOf('Dog', 'Puppy') }, { [JSON_TYPE]: oneOf('Dog', 'Puppy') }],
    [
      'inline object variants',
      { [JSON_TYPE]: { oneOf: [dogInline, object(['indoor', 'name'])] } },
      { [JSON_TYPE]: { oneOf: [dogInline] } },
    ],
    [
      'properties beside a oneOf of inline objects',
      { [JSON_TYPE]: { type: 'object', properties: { id: STRING }, oneOf: [dogInline, object(['indoor', 'name'])] } },
      { [JSON_TYPE]: { type: 'object', properties: { id: STRING }, oneOf: [dogInline] } },
    ],
    ['a union component with inline variants', { [JSON_TYPE]: ref('NewPet') }, { [JSON_TYPE]: ref('NewPetOnly') }],
    [
      'a variant that is a union component',
      { [JSON_TYPE]: oneOf('CatOrPuppy', 'Bird') },
      { [JSON_TYPE]: oneOf('CatOrPuppy') },
    ],
    [
      'the run drops the JSON body, and the form body stays',
      { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') },
      { [FORM_TYPE]: oneOf('Dog') },
    ],
    [
      'the form body first, and the run drops the JSON body',
      { [FORM_TYPE]: oneOf('Dog', 'Bird'), [JSON_TYPE]: oneOf('Cat', 'Bird') },
      { [FORM_TYPE]: oneOf('Dog') },
    ],
    [
      'the JSON body and the form body stay',
      { [JSON_TYPE]: oneOf('Dog', 'Cat'), [FORM_TYPE]: oneOf('Stray', 'Bird') },
      { [JSON_TYPE]: oneOf('Dog'), [FORM_TYPE]: oneOf('Stray') },
    ],
    [
      'one component in two media types',
      { [JSON_TYPE]: ref('DogOrCat'), [FORM_TYPE]: ref('DogOrCat') },
      { [JSON_TYPE]: ref('DogOnly'), [FORM_TYPE]: ref('DogOnly') },
    ],
    [
      'the run drops the JSON body, and the parser then reads a multipart body that is one model',
      { [JSON_TYPE]: oneOf('Cat', 'Bird'), [MULTIPART_TYPE]: ref('Pet'), [FORM_TYPE]: oneOf('Dog', 'Cat') },
      { [MULTIPART_TYPE]: ref('Pet'), [FORM_TYPE]: oneOf('Dog') },
    ],
    [
      'the run drops the JSON body, and the parser reads no media type that stays',
      { [JSON_TYPE]: oneOf('Cat', 'Bird'), [XML_TYPE]: oneOf('Dog', 'Cat') },
      { [XML_TYPE]: oneOf('Dog') },
    ],
  ];

  it.each(CASES)('%s', async (_name, content, byHand) => {
    for (const params of [PARAMS, [...PARAMS].reverse()]) {
      await expectByHand({ openapi, content, params, schemas }, { openapi, content: byHand, params, schemas });
    }
  });

  it.each(CASES)('with hints that carry split, defaults and inferFromClient: %s', async (_name, content, byHand) => {
    const hints: Hints = {
      'POST /pets': {
        split: [
          { name: 'createDog', targetVariant: 'Dog', exposedParams: ['breed', 'name'], defaults: { kind: 'dog' } },
        ],
        defaults: { name: 'x' },
        inferFromClient: ['breed'],
      },
    };
    await expectByHand(
      { openapi, content, params: PARAMS, schemas },
      { openapi, content: byHand, params: PARAMS, schemas },
      hints,
    );
  });

  it('gives these lists for the cases', async () => {
    const got: Record<string, string> = {};
    for (const [name, content] of CASES) {
      const input = await parse(petsDoc({ openapi, content, params: PARAMS, schemas }));
      const show = (o: Operation) => `[${names(o.queryParams)}] [${names(o.bodyOwnedQueryParams)}]`;
      got[name] = `${show(opNamed(input))} -> ${show(opNamed(narrow(input).spec))}`;
    }
    expect(got).toMatchInlineSnapshot(`
      {
        "a $ref to a oneOf component": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "a discriminator with a mapping": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "a discriminator without a mapping": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "a nullable wrapper": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "a union component with inline variants": "[z,secret,indoor,q,breed,id,name,kind,age] [] -> [z,secret,indoor,q,id,name,kind,age] [breed]",
        "a variant that is a union component": "[z,indoor,q,breed,id,name,age] [secret,kind] -> [z,indoor,q,breed,id,age] [secret,name,kind]",
        "an alias of a oneOf component": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "an anyOf": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "an inline oneOf": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "each variant with the mark": "[z,indoor,q,id,age] [secret,breed,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "inline object variants": "[z,secret,indoor,q,breed,id,kind,age] [name] -> [z,indoor,q,id,kind,age] [secret,breed,name]",
        "one component in two media types": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "properties beside a oneOf of inline objects": "[z,secret,indoor,q,breed,kind,age] [id,name] -> [z,indoor,q,kind,age] [secret,breed,id,name]",
        "the JSON body and the form body stay": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "the form body first, and the run drops the JSON body": "[z,q,breed,id,name,age] [secret,indoor,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "the run drops the JSON body, and the form body stays": "[z,q,breed,id,name,age] [secret,indoor,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
        "the run drops the JSON body, and the parser reads no media type that stays": "[z,q,breed,id,name,age] [secret,indoor,kind] -> [z,secret,indoor,q,breed,id,name,kind,age] []",
        "the run drops the JSON body, and the parser then reads a multipart body that is one model": "[z,q,breed,id,name,age] [secret,indoor,kind] -> [z,secret,indoor,q,breed,kind,age] [id,name]",
        "three variants, two with the mark": "[z,indoor,q,breed,id,age] [secret,name,kind] -> [z,indoor,q,id,age] [secret,breed,name,kind]",
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// What does not move
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g30: what the run does not move, OpenAPI %s', (openapi) => {
  const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };
  const params = ['q', 'breed', 'indoor', 'name'];

  it('keeps the two lists and their objects when the narrow step changes no answer', async () => {
    // Each variant carries the mark, so the body stays as written.
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog', 'Puppy') }, params }));
    const kept = opNamed(narrow(input).spec);
    expect(lists(kept)).toEqual({ query: ['q', 'indoor'], bodyOwned: ['breed', 'name'], order: params });
    expect(kept.queryParams).toBe(opNamed(input).queryParams);
    expect(kept.bodyOwnedQueryParams).toBe(opNamed(input).bodyOwnedQueryParams);
    expect(kept.queryParamOrder).toBe(opNamed(input).queryParamOrder);
  });

  it('keeps the two lists of an operation that carries the mark itself', async () => {
    const input = await parse(petsDoc({ openapi, content, params, operation: MARK }));
    const kept = opNamed(narrow(input).spec);
    expect(lists(kept)).toEqual({ query: ['q', 'breed', 'indoor'], bodyOwned: ['name'], order: params });
    expect(kept.queryParams).toBe(opNamed(input).queryParams);
    expect(kept.bodyOwnedQueryParams).toBe(opNamed(input).bodyOwnedQueryParams);
  });

  it('keeps each query parameter of a `DELETE` in `queryParams`', async () => {
    // The parser gives the body of a `DELETE` no query parameter, and the run gives it none.
    const input = await parse(petsDoc({ openapi, content, params, method: 'delete' }));
    expect(lists(opNamed(input))).toEqual({ query: params, bodyOwned: [], order: undefined });
    const kept = opNamed(narrow(input).spec);
    expect(kept.requestBody).toMatchObject({ kind: 'union', variants: [{ kind: 'model', name: 'Dog' }] });
    expect(kept.queryParams).toBe(opNamed(input).queryParams);
    expect(kept.bodyOwnedQueryParams).toBeUndefined();
  });

  it('keeps a parameter of a group of parameters in `queryParams`', async () => {
    // The group names the parameter `breed`, so the parser keeps it a parameter for the document
    // by hand too. The member of the body group `pet` is the field `breed`, and not that parameter.
    const operation = {
      'x-mutually-exclusive-parameter-groups': {
        lookup: { optional: true, variants: { by_breed: ['breed'], by_q: ['q'] } },
      },
      'x-mutually-exclusive-body-groups': { pet: { optional: true, variants: { dog: ['breed'], cat: ['indoor'] } } },
    };
    const { input, kept } = await expectByHand(
      { openapi, content, params, operation },
      { openapi, content: { [JSON_TYPE]: oneOf('Dog') }, params, operation },
    );
    expect(lists(kept)).toEqual({ query: ['q', 'breed', 'indoor'], bodyOwned: ['name'], order: params });
    expect(kept.queryParams).toBe(opNamed(input).queryParams);
    // The same surface for an IR that went through JSON: `ParameterGroup.kind` says which group names parameters.
    expect(lists(opNamed(narrow(reread(input)).spec))).toEqual(lists(kept));
    // Without the group of parameters, `breed` goes to the body.
    const { 'x-mutually-exclusive-parameter-groups': _groups, ...bodyGroups } = operation;
    const free = await expectByHand(
      { openapi, content, params, operation: bodyGroups },
      { openapi, content: { [JSON_TYPE]: oneOf('Dog') }, params, operation: bodyGroups },
    );
    expect(lists(free.kept)).toEqual({ query: ['q', 'indoor'], bodyOwned: ['breed', 'name'], order: params });
  });

  it('keeps a parameter in `queryParams` while a model with the fields of each branch is the body', async () => {
    // `NewUser` holds `password` of one branch of its `oneOf`, so the parser leaves the parameter
    // `password` in the query. The form body is narrowed, and the JSON body stays the body that
    // `requestBody` is read from. The answer of the models for `password` is the same before
    // and after, so the parameter stays where the parser put it.
    const written = { [JSON_TYPE]: ref('NewUser'), [FORM_TYPE]: oneOf('Dog', 'Cat') };
    const { input, kept } = await expectByHand(
      { openapi, content: written, params: ['password', 'name', 'q'] },
      {
        openapi,
        content: { [JSON_TYPE]: ref('NewUser'), [FORM_TYPE]: oneOf('Dog') },
        params: ['password', 'name', 'q'],
      },
    );
    expect(lists(kept)).toEqual({ query: ['password', 'q'], bodyOwned: ['name'], order: ['password', 'name', 'q'] });
    expect(kept.queryParams).toBe(opNamed(input).queryParams);
  });

  it('keeps a parameter that the iterator sends in `queryParams`', async () => {
    // `Tail` declares `after` and `limit`, and `Cat` does not. The parser reads the pagination
    // from the query parameters of the document: the cursor `after`. The run does not read the
    // pagination again, and an emitter sends `after` in the URL of each page. So `after` stays
    // a query parameter, and `tag` goes to the body.
    const page = {
      type: 'object',
      properties: { data: { type: 'array', items: ref('Pet') }, list_metadata: object(['after', 'before']) },
    };
    const schemas = { Tail: object(['after', 'limit', 'tag'], MARK) };
    const operation = { responses: { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: page } } } } };
    const cursor = ['after', 'tag', 'q'];
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Tail', 'Cat') }, params: cursor, operation, schemas }),
    );
    expect(opNamed(input).pagination).toMatchObject({ strategy: 'cursor', param: 'after' });
    const kept = opNamed(narrow(input).spec);
    expect(kept.pagination).toBe(opNamed(input).pagination);
    expect(lists(kept)).toEqual({ query: ['after', 'q'], bodyOwned: ['tag'], order: cursor });
    // The same for the two parameters of an offset iterator.
    const offset = ['offset', 'limit', 'tag'];
    const paged = { Tail: object(['offset', 'limit', 'tag'], MARK) };
    const withOffset = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Tail', 'Cat') }, params: offset, operation, schemas: paged }),
    );
    expect(opNamed(withOffset).pagination).toMatchObject({ strategy: 'offset', param: 'offset', limitParam: 'limit' });
    expect(lists(opNamed(narrow(withOffset).spec))).toEqual({
      query: ['offset', 'limit'],
      bodyOwned: ['tag'],
      order: offset,
    });
    // Without an iterator, `limit` is a parameter as each other, and goes to the body.
    const plain = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Tail', 'Cat') }, params: ['limit', 'tag'], schemas }),
    );
    expect(opNamed(plain).pagination).toBeUndefined();
    expect(lists(opNamed(narrow(plain).spec))).toEqual({ query: [], bodyOwned: ['limit', 'tag'], order: undefined });
  });

  it('keeps the lists of an operation that it does not narrow, beside one that it narrows', async () => {
    const marked = {
      '/imports': {
        post: {
          operationId: 'importPet',
          tags: ['Pets'],
          ...MARK,
          parameters: params.map((name) => ({ name, in: 'query', schema: STRING })),
          requestBody: { content: { [JSON_TYPE]: { schema: oneOf('Dog', 'Cat') } } },
          responses: { 204: { description: 'Done' } },
        },
      },
    };
    const input = await parse(petsDoc({ openapi, content, params, paths: marked }));
    const { spec } = narrow(input);
    expect(lists(opNamed(spec, 'importPet'))).toEqual({
      query: ['q', 'breed', 'indoor'],
      bodyOwned: ['name'],
      order: params,
    });
    expect(opNamed(spec, 'importPet').queryParams).toBe(opNamed(input, 'importPet').queryParams);
    expect(lists(opNamed(spec))).toEqual({ query: ['q', 'indoor'], bodyOwned: ['breed', 'name'], order: params });
  });
});

// ---------------------------------------------------------------------------
// A query parameter named `additionalProperties`
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g30: a query parameter named additionalProperties, OpenAPI %s', (openapi) => {
  const NAME = 'additionalProperties';
  const params = [NAME, 'q'];
  const map = { type: 'object', additionalProperties: STRING };
  /** A model with a property named `additionalProperties` that is a map, and one with the keyword. */
  const property = { type: 'object', properties: { [NAME]: map, q: STRING } };
  const keyword = { type: 'object', properties: { breed: STRING }, additionalProperties: { type: 'integer' } };
  const plain = object(['breed']);
  const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') };
  const byHand = { [FORM_TYPE]: oneOf('Dog') };

  it('goes back to `queryParams` when the body that leaves declares a property of that name', async () => {
    // The property is a map, as the field of the keyword is. It is still a field of the body,
    // so the answer of the models changes when the run drops the JSON body.
    const schemas = { Cat: property, Bird: property, Dog: { ...plain, ...MARK } };
    const { input, kept } = await expectByHand(
      { openapi, content, params, schemas },
      { openapi, content: byHand, params, schemas },
    );
    expect(lists(opNamed(input))).toEqual({ query: [], bodyOwned: [NAME, 'q'], order: undefined });
    expect(lists(kept)).toEqual({ query: [NAME, 'q'], bodyOwned: [], order: undefined });
  });

  it('goes to the body when the body that stays declares a property of that name', async () => {
    const schemas = { Cat: plain, Bird: plain, Dog: { ...property, ...MARK } };
    const { input, kept } = await expectByHand(
      { openapi, content, params, schemas },
      { openapi, content: byHand, params, schemas },
    );
    expect(lists(opNamed(input))).toEqual({ query: [NAME, 'q'], bodyOwned: [], order: undefined });
    expect(lists(kept)).toEqual({ query: [], bodyOwned: [NAME, 'q'], order: undefined });
  });

  it('stays in `queryParams` when the body that stays has the keyword only', async () => {
    // The field of the keyword takes the keys that no named field has. It is not a property
    // named `additionalProperties`, so the body does not own the parameter.
    const schemas = { Cat: plain, Bird: plain, Dog: { ...keyword, ...MARK } };
    const { input, kept } = await expectByHand(
      { openapi, content, params, schemas },
      { openapi, content: byHand, params, schemas },
    );
    expect(lists(kept)).toEqual({ query: [NAME, 'q'], bodyOwned: [], order: undefined });
    expect(kept.queryParams).toBe(opNamed(input).queryParams);
  });

  it('goes back when the body that leaves has the property and the keyword, and the body that stays the keyword', async () => {
    const both = { ...property, additionalProperties: { type: 'integer' } };
    const schemas = { Cat: both, Bird: both, Dog: { ...keyword, ...MARK } };
    const { input, kept } = await expectByHand(
      { openapi, content, params, schemas },
      { openapi, content: byHand, params, schemas },
    );
    expect(lists(opNamed(input))).toEqual({ query: [], bodyOwned: [NAME, 'q'], order: undefined });
    expect(lists(kept)).toEqual({ query: [NAME, 'q'], bodyOwned: [], order: undefined });
  });
});

// ---------------------------------------------------------------------------
// publicClientOmitFields
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g30: a name of publicClientOmitFields, OpenAPI %s', (openapi) => {
  // `Cat` and `Bird` declare `secret` and `indoor`. `Stray` carries the mark and declares neither.
  const dropped = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Stray', 'Bird') };

  it('does not go back to `queryParams`: it leaves the operation, and each other parameter goes back to its place', async () => {
    const params = ['q', SECRET, 'indoor', 'z'];
    const input = await parse(petsDoc({ openapi, content: dropped, params }));
    expect(lists(opNamed(input))).toEqual({ query: ['q', 'z'], bodyOwned: [SECRET, 'indoor'], order: params });
    // Without `omitFields` the two parameters go back, each to its place.
    expect(lists(opNamed(narrow(input).spec))).toEqual({ query: params, bodyOwned: [], order: undefined });
    // With it, pass 2 does not move `secret` into the URL list, and pass 3 removes it from the
    // operation (follow-up G02). So the body owns no parameter, and the key leaves too.
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(lists(kept)).toEqual({ query: ['q', 'indoor', 'z'], bodyOwned: [], order: undefined });
    expect('queryParamOrder' in kept).toBe(false);
  });

  it('leaves the operation when the narrowed body gets it, and the key loses its name', async () => {
    // Only `Dog` declares `breed`, so the narrowed body gets the parameter `breed`. With
    // `omitFields: ['breed']`, pass 3 removes the field of the body model and the parameter.
    const params = ['q', 'breed', 'name'];
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') }, params }));
    expect(lists(opNamed(narrow(input).spec))).toEqual({ query: ['q'], bodyOwned: ['breed', 'name'], order: params });
    const { spec } = narrow(input, undefined, { omitFields: ['breed'] });
    expect(lists(opNamed(spec))).toEqual({ query: ['q'], bodyOwned: ['name'], order: ['q', 'name'] });
    expect(spec.models.find((m) => m.name === 'Dog')?.fields.map((f) => f.name)).not.toContain('breed');
  });

  it('takes the name of each parameter that leaves out of the key, and removes the key with a list', async () => {
    // `Dog` and `Cat` declare `secret` and `name`, and no model declares `token`.
    const params = ['token', 'q', SECRET, 'name'];
    const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };
    for (const operation of [{}, MARK]) {
      const input = await parse(petsDoc({ openapi, content, params, operation }));
      expect(lists(opNamed(input))).toEqual({ query: ['token', 'q'], bodyOwned: [SECRET, 'name'], order: params });
      const surface = (omitFields: string[]) => opNamed(narrow(input, undefined, { omitFields }).spec);
      // A parameter of the body leaves.
      expect(lists(surface([SECRET]))).toEqual({
        query: ['token', 'q'],
        bodyOwned: ['name'],
        order: ['token', 'q', 'name'],
      });
      // A parameter of the URL leaves.
      expect(lists(surface(['token']))).toEqual({
        query: ['q'],
        bodyOwned: [SECRET, 'name'],
        order: ['q', SECRET, 'name'],
      });
      // The key is at its place in the JSON text.
      expect(keysAround(surface(['token']))).toEqual([
        'pathParams',
        'queryParams',
        'bodyOwnedQueryParams',
        'queryParamOrder',
        'headerParams',
      ]);
      // Each parameter of one list leaves: the other list holds the order alone, and the key leaves.
      const noBody = surface([SECRET, 'name']);
      expect(lists(noBody)).toEqual({ query: ['token', 'q'], bodyOwned: [], order: undefined });
      expect('queryParamOrder' in noBody).toBe(false);
      const noQuery = surface(['token', 'q']);
      expect(lists(noQuery)).toEqual({ query: [], bodyOwned: [SECRET, 'name'], order: undefined });
      expect('queryParamOrder' in noQuery).toBe(false);
      // The same for the surface of an IR that went through JSON.
      expect(lists(opNamed(toPublicClientSurface(reread(input), undefined, { omitFields: ['token'] }).spec))).toEqual(
        lists(surface(['token'])),
      );
    }
  });

  it('is in no list of the surface, and not in the key', async () => {
    const documents: PetsDoc[] = [
      { openapi, content: dropped, params: [SECRET, 'indoor', 'breed', 'q'] },
      { openapi, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') }, params: [SECRET, 'breed', 'indoor', 'name', 'q'] },
      {
        openapi,
        content: { [JSON_TYPE]: oneOf('Cat', 'Bird'), [XML_TYPE]: oneOf('Dog', 'Cat') },
        params: [SECRET, 'indoor', 'q'],
      },
      { openapi, content: { [JSON_TYPE]: oneOf('NewUser', 'Cat') }, params: ['password', 'hash', 'name', SECRET] },
      { openapi, content: dropped, params: [SECRET, 'indoor', 'breed'], operation: MARK },
    ];
    let checked = 0;
    for (const written of documents) {
      const input = await parse(petsDoc(written));
      for (const omitted of written.params) {
        for (const hints of [
          undefined,
          { 'POST /pets': { inferFromClient: [omitted], defaults: { [omitted]: 'x' } } },
        ]) {
          const kept = opNamed(narrow(input, hints, { omitFields: [omitted] }).spec);
          expect(names(kept.queryParams)).not.toContain(omitted);
          expect(names(kept.bodyOwnedQueryParams)).not.toContain(omitted);
          expect(kept.queryParamOrder ?? []).not.toContain(omitted);
          // The key holds only the names of the parameters of the two lists.
          expect([...(kept.queryParamOrder ?? [])].sort()).toEqual(
            kept.queryParamOrder ? [...names(kept.queryParams), ...names(kept.bodyOwnedQueryParams)].sort() : [],
          );
          // The lists are those of the run without the option, without that one parameter.
          const plain = opNamed(narrow(input, hints).spec);
          expect(names(kept.queryParams)).toEqual(names(plain.queryParams).filter((name) => name !== omitted));
          expect(names(kept.bodyOwnedQueryParams)).toEqual(
            names(plain.bodyOwnedQueryParams).filter((name) => name !== omitted),
          );
          checked += 1;
        }
      }
    }
    expect(checked).toBe(38);
  });

  it('gives the result of one run for a later run without the name, also through JSON', async () => {
    // Pass 3 of the first run removes the field `secret` of the body models, and the parameter
    // `secret`. That is not a change of the later run, so the later run moves no parameter.
    const params = ['q', SECRET, 'breed', 'indoor'];
    for (const content of [dropped, { [JSON_TYPE]: oneOf('Dog', 'Cat') }]) {
      const input = await parse(petsDoc({ openapi, content, params }));
      const first = narrow(input, undefined, OMIT);
      expect(names(opNamed(first.spec).bodyOwnedQueryParams)).not.toContain(SECRET);
      expect(toPublicClientSurface(first.spec, first.operationHints, {})).toEqual(first);
      expect(reread(toPublicClientSurface(reread(first.spec), first.operationHints, {}))).toEqual(reread(first));
    }
  });

  it('keeps a parameter of the iterator with an omitted name in `queryParams`, and in the key', async () => {
    // `Tail` declares `after` and `tag`. The cursor `after` stays a query parameter in pass 2
    // (this follow-up) and in pass 3 (follow-up G02): the iterator sends it.
    const page = {
      type: 'object',
      properties: { data: { type: 'array', items: ref('Pet') }, list_metadata: object(['after', 'before']) },
    };
    const schemas = { Tail: object(['after', 'tag', 'name'], MARK) };
    const operation = { responses: { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: page } } } } };
    const params = ['after', 'tag', 'name'];
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Tail', 'Cat') }, params, operation, schemas }),
    );
    expect(lists(opNamed(input))).toEqual({ query: ['after', 'tag'], bodyOwned: ['name'], order: params });
    const kept = opNamed(narrow(input, undefined, { omitFields: ['after'] }).spec);
    expect(kept.pagination?.param).toBe('after');
    expect(lists(kept)).toEqual({ query: ['after'], bodyOwned: ['tag', 'name'], order: params });
  });
});

// ---------------------------------------------------------------------------
// An IR from JSON, an IR without the key, and an emitter
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g30: an IR from JSON, and an IR without the key, OpenAPI %s', (openapi) => {
  const params = ['z', 'breed', 'indoor', 'q', 'name'];
  const dropped = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Puppy') };

  it('gives the same surface for an IR that was written to JSON and read again', async () => {
    for (const content of [dropped, { [JSON_TYPE]: oneOf('Dog', 'Cat') }]) {
      const input = await parse(petsDoc({ openapi, content, params }));
      for (const options of [{}, OMIT]) {
        expect(reread(narrow(reread(input), undefined, options))).toEqual(reread(narrow(input, undefined, options)));
      }
    }
  });

  it('moves the same parameters in an IR without the key, and puts them after the others', async () => {
    // An IR of an older version of the parser has no `queryParamOrder`. The order is then
    // `queryParams` and after it `bodyOwnedQueryParams`.
    const input = await parse(petsDoc({ openapi, content: dropped, params }));
    expect(lists(opNamed(input))).toEqual({ query: ['z', 'breed', 'q', 'name'], bodyOwned: ['indoor'], order: params });
    expect(lists(opNamed(narrow(input).spec))).toEqual({
      query: ['z', 'indoor', 'q'],
      bodyOwned: ['breed', 'name'],
      order: params,
    });
    const older = reread(input);
    for (const op of allOps(older)) delete op.queryParamOrder;
    // `indoor` goes back to the end of `queryParams`, as before this key.
    expect(lists(opNamed(narrow(older).spec))).toEqual({
      query: ['z', 'q', 'indoor'],
      bodyOwned: ['breed', 'name'],
      order: ['z', 'breed', 'q', 'name', 'indoor'],
    });
  });

  it('reads a body whose model the models do not hold as a body without a field', async () => {
    // An IR by hand: the run drops the JSON body, the parser then reads the multipart body `Pet`,
    // and the models do not hold `Pet`. Such a body owns no parameter, as before: each parameter
    // of the dropped body goes back to `queryParams`.
    const content = {
      [JSON_TYPE]: oneOf('Cat', 'Bird'),
      [MULTIPART_TYPE]: ref('Pet'),
      [FORM_TYPE]: oneOf('Dog', 'Cat'),
    };
    const input = await parse(petsDoc({ openapi, content, params: ['q', 'indoor', 'name', 'kind'] }));
    expect(lists(opNamed(input))).toEqual({
      query: ['q', 'name'],
      bodyOwned: ['indoor', 'kind'],
      order: ['q', 'indoor', 'name', 'kind'],
    });
    expect(lists(opNamed(narrow(input).spec))).toEqual({
      query: ['q', 'indoor', 'kind'],
      bodyOwned: ['name'],
      order: ['q', 'indoor', 'name', 'kind'],
    });
    const broken: ApiSpec = { ...input, models: input.models.filter((m) => m.name !== 'Pet') };
    const kept = opNamed(toPublicClientSurface(broken, undefined, {}).spec);
    expect(kept.requestBody).toEqual({ kind: 'model', name: 'Pet' });
    expect(lists(kept)).toEqual({ query: ['q', 'indoor', 'name', 'kind'], bodyOwned: [], order: undefined });
  });

  it('gives an emitter the two lists and the key of the surface', async () => {
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') }, params }));
    const got: ReturnType<typeof lists>[] = [];
    const emitter: Emitter = {
      language: 'test-lang',
      generateModels: () => [],
      generateEnums: () => [],
      generateResources: (services) => {
        got.push(...services.flatMap((s) => s.operations).map(lists));
        return [];
      },
      generateClient: () => [],
      generateErrors: () => [],
      generateTests: () => [],
      fileHeader: () => '# generated',
    };
    await generate(input, emitter, { namespace: 'Pets', outputDir: '/nonexistent', dryRun: true, publicClient: true });
    expect(got).toEqual([{ query: ['z', 'indoor', 'q'], bodyOwned: ['breed', 'name'], order: params }]);
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g30: left as it is, OpenAPI %s', (openapi) => {
  /** `createPet` on the surface of `doc`, and as the parser gives it for `byHand`. */
  async function both(doc: PetsDoc, byHand: PetsDoc) {
    const input = await parse(petsDoc(doc));
    return {
      parser: lists(opNamed(input)),
      surface: lists(opNamed(narrow(input).spec)),
      byHand: lists(opNamed(await parse(petsDoc(byHand)))),
    };
  }

  it('moves a parameter of one branch to the body when the narrow step leaves a model with the fields of each branch', async () => {
    // `NewUser: { allOf: [Pet, { oneOf: [{ password }, { hash }] }] }` is one model in the IR,
    // with the fields `password` and `hash`. The models do not tell a field of one branch from
    // a field of each value. The body of the document has a value without `password` (`Cat`),
    // and the narrowed body is `NewUser` alone. So the answer of the models changes, and the
    // run moves the two parameters. The parser reads the schema of the document by hand, and
    // leaves the two in the query. An exact answer needs a mark in the IR on a field that only
    // some values of a model have.
    const params = ['password', 'q', 'hash', 'name'];
    const narrowed = await both(
      { openapi, content: { [JSON_TYPE]: oneOf('NewUser', 'Cat') }, params },
      { openapi, content: { [JSON_TYPE]: oneOf('NewUser') }, params },
    );
    expect(narrowed.parser).toEqual({ query: ['password', 'q', 'hash'], bodyOwned: ['name'], order: params });
    expect(narrowed.surface).toEqual({ query: ['q'], bodyOwned: ['password', 'hash', 'name'], order: params });
    expect(narrowed.byHand).toEqual({ query: ['password', 'q', 'hash'], bodyOwned: ['name'], order: params });
    // The same when the run drops the JSON body and the parser then reads such a model.
    const dropped = await both(
      {
        openapi,
        content: {
          [JSON_TYPE]: oneOf('Cat', 'Bird'),
          [MULTIPART_TYPE]: ref('NewUser'),
          [FORM_TYPE]: oneOf('Dog', 'Cat'),
        },
        params,
      },
      { openapi, content: { [MULTIPART_TYPE]: ref('NewUser'), [FORM_TYPE]: oneOf('Dog') }, params },
    );
    expect(dropped.parser).toEqual({ query: params, bodyOwned: [], order: undefined });
    expect(dropped.surface).toEqual({ query: ['q'], bodyOwned: ['password', 'hash', 'name'], order: params });
    expect(dropped.byHand).toEqual({ query: ['password', 'q', 'hash'], bodyOwned: ['name'], order: params });
  });

  it('moves a parameter to the body for a model that dispatches with a mapping for a part of its variants', async () => {
    // `Shape` dispatches on `kind`, and its `mapping` names two of its three variants. The IR
    // holds the two only, and each of them has the field `tag`. So the models say that each
    // value of `Shape` has `tag`, and the third variant does not have it. The parser reads the
    // schema, and leaves `tag` in the query for the document by hand.
    const pin = (value: string) => (openapi === '3.0.3' ? { type: 'string', enum: [value] } : { const: value });
    const kind = (value: string, ...fields: string[]) => ({
      type: 'object',
      properties: { kind: pin(value), ...Object.fromEntries(fields.map((f) => [f, STRING])) },
      required: ['kind'],
    });
    // Since follow-up G33 the run reads `Shape` as the union of the models of its mapping. The two
    // carry the mark, so `Shape` loses no variant and stays the body, as this test needs.
    const schemas = {
      KindA: { ...kind('a', 'tag'), ...MARK },
      KindB: { ...kind('b', 'tag'), ...MARK },
      KindC: kind('c'),
      Shape: {
        allOf: [
          ref('Pet'),
          {
            oneOf: [ref('KindA'), ref('KindB'), ref('KindC')],
            discriminator: {
              propertyName: 'kind',
              mapping: { a: '#/components/schemas/KindA', b: '#/components/schemas/KindB' },
            },
          },
        ],
      },
    };
    const params = ['tag', 'kind', 'q'];
    const got = await both(
      {
        openapi,
        content: {
          [JSON_TYPE]: oneOf('Cat', 'Bird'),
          [MULTIPART_TYPE]: ref('Shape'),
          [FORM_TYPE]: oneOf('Dog', 'Cat'),
        },
        params,
        schemas,
      },
      { openapi, content: { [MULTIPART_TYPE]: ref('Shape'), [FORM_TYPE]: oneOf('Dog') }, params, schemas },
    );
    expect(got.parser).toEqual({ query: ['tag', 'q'], bodyOwned: ['kind'], order: params });
    expect(got.surface).toEqual({ query: ['q'], bodyOwned: ['tag', 'kind'], order: params });
    expect(got.byHand).toEqual({ query: ['tag', 'q'], bodyOwned: ['kind'], order: params });
  });

  it('does not read the pagination again for the narrowed body', async () => {
    // For the document by hand the body owns `after`, so the parser finds no iterator, and the
    // response stays the list envelope. The run keeps the pagination and the response of the
    // document, and keeps `after` in `queryParams` for that iterator.
    const page = {
      type: 'object',
      properties: { data: { type: 'array', items: ref('Pet') }, list_metadata: object(['after', 'before']) },
    };
    const schemas = { Tail: object(['after', 'tag'], MARK) };
    const operation = { responses: { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: page } } } } };
    const params = ['after', 'tag'];
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Tail', 'Cat') }, params, operation, schemas }),
    );
    const kept = opNamed(narrow(input).spec);
    const byHand = opNamed(
      await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Tail') }, params, operation, schemas })),
    );
    expect(lists(kept)).toEqual({ query: ['after'], bodyOwned: ['tag'], order: params });
    expect(kept.pagination?.param).toBe('after');
    expect(kept.response).toEqual({ kind: 'array', items: { kind: 'model', name: 'Pet' } });
    expect(lists(byHand)).toEqual({ query: [], bodyOwned: ['after', 'tag'], order: undefined });
    expect(byHand.pagination).toBeUndefined();
    expect(byHand.response.kind).toBe('model');
  });

  it('does not move a parameter for a property that no model of the body holds', async () => {
    // `d` is beside a `oneOf` of `$ref`s in an inline body. The parser reads it from the schema,
    // and no model of the body has a field `d`. So the models give the same answer for `d`
    // before and after the narrow step, and the parameter stays in its list.
    const beside = (...variants: string[]) => ({ type: 'object', properties: { d: STRING }, ...oneOf(...variants) });
    const params = ['q', 'd', 'breed'];
    // The run drops the JSON body. The form body that stays declares `d`: by hand, the body owns it.
    const gets = await both(
      { openapi, content: { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: beside('Dog', 'Bird') }, params },
      { openapi, content: { [FORM_TYPE]: beside('Dog') }, params },
    );
    expect(gets.parser).toEqual({ query: params, bodyOwned: [], order: undefined });
    expect(gets.surface).toEqual({ query: ['q', 'd'], bodyOwned: ['breed'], order: params });
    expect(gets.byHand).toEqual({ query: ['q'], bodyOwned: ['d', 'breed'], order: params });
    // The run drops the JSON body that declares `d`. The form body that stays does not: by hand, `d` is in the query.
    const loses = await both(
      { openapi, content: { [JSON_TYPE]: beside('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') }, params },
      { openapi, content: { [FORM_TYPE]: oneOf('Dog') }, params },
    );
    expect(loses.parser).toEqual({ query: ['q', 'breed'], bodyOwned: ['d'], order: params });
    expect(loses.surface).toEqual({ query: ['q'], bodyOwned: ['d', 'breed'], order: params });
    expect(loses.byHand).toEqual({ query: ['q', 'd'], bodyOwned: ['breed'], order: params });
    // In one media type the oracle holds: the property is beside the `oneOf` before and after.
    const same = await both(
      { openapi, content: { [JSON_TYPE]: beside('Dog', 'Cat') }, params },
      { openapi, content: { [JSON_TYPE]: beside('Dog') }, params },
    );
    expect(same.surface).toEqual({ query: ['q'], bodyOwned: ['d', 'breed'], order: params });
    expect(same.byHand).toEqual(same.surface);
  });

  it('does not move a parameter for a property that a variant declares as `false`', async () => {
    // `Never` declares `name: false`: no value has it, and the model has no field `name`. The
    // parser reads the property name from the schema, so by hand the body owns `name`.
    const schemas = { Never: { type: 'object', properties: { breed: STRING, name: false }, ...MARK } };
    const params = ['name', 'breed'];
    const got = await both(
      { openapi, content: { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Never', 'Bird') }, params, schemas },
      { openapi, content: { [FORM_TYPE]: oneOf('Never') }, params, schemas },
    );
    expect(got.parser).toEqual({ query: params, bodyOwned: [], order: undefined });
    expect(got.surface).toEqual({ query: ['name'], bodyOwned: ['breed'], order: params });
    expect(got.byHand).toEqual({ query: [], bodyOwned: ['name', 'breed'], order: undefined });
  });
});
