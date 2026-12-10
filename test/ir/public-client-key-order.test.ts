import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { OPERATION_KEY_ORDER, inOperationKeyOrder } from '../../src/ir/operation-key-order.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up G08 (of #816): the public-client surface reads
 * `requestBodyDescription` again when it drops the media type that
 * `requestBody` was read from. When the operation of the document had no
 * such key, the run added it as the last key of the operation. The parser
 * writes that key before `requestBodyContentTypes`. The values were equal,
 * and the JSON text was not.
 *
 * Now the run writes each operation that it makes in the key order of the
 * parser (`inOperationKeyOrder`). The oracle: the JSON text of the surface
 * is the JSON text of the surface of the document without the dropped media
 * types.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const PLUS_JSON_TYPE = 'application/vnd.pet+json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const MULTIPART_TYPE = 'multipart/form-data';
const TEXT_TYPE = 'text/plain';
const XML_TYPE = 'application/xml';
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g08-key-order-'));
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

const text = (value: unknown): string => JSON.stringify(value);
const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);

/**
 * The surface, with the checks that each case must pass:
 *
 * - the run does not change its input, also not the order of a key;
 * - each operation of the result has its keys in the order of the parser;
 * - a second run over the result changes nothing, also not the JSON text.
 */
function narrow(
  input: ApiSpec,
  hints?: Record<string, OperationHint>,
  options: PublicClientOptions = {},
): PublicClientSurface {
  const before = text({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect(text({ input, hints })).toBe(before);
  for (const op of allOps(once.spec)) expect(inOperationKeyOrder(op)).toBe(op);
  const twice = toPublicClientSurface(once.spec, once.operationHints, options);
  expect(twice).toEqual(once);
  expect(text(twice)).toBe(text(once));
  return once;
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const MARK = { 'x-public-client': true };

/** An object schema with `kind`, `name`, `secret`, and the properties of `more`. */
const animal = (kind: string, more: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  required: ['kind'],
  properties: {
    kind: { type: 'string', enum: [kind] },
    name: { type: 'string' },
    [SECRET]: { type: 'string' },
    ...more,
  },
  ...extra,
});

/** A `oneOf` of components, with a description when `words` is given. */
const union = (variants: string[], words?: string) => ({
  ...(words !== undefined && { description: words }),
  oneOf: variants.map(schemaRef),
});
/** A body that the run drops: no variant carries the mark. */
const cats = (words?: string) => union(['Cat', 'Bird'], words);
/** A body that the run keeps and narrows to `Dog`. */
const dogs = (words?: string) => union(['Dog', 'Bird'], words);
/** `schema` under a `nullable` wrapper, as each version writes one. */
const nullableOf = (schema: unknown, openapi: string) =>
  openapi === '3.0.3' ? { nullable: true, allOf: [schema] } : { oneOf: [schema, { type: 'null' }] };

/** One Media Type Object for each key, in document order. */
type Content = Record<string, Record<string, unknown>>;

interface PetsDoc {
  openapi: string;
  content: Content;
  /** More keys of the Request Body Object, and of the Operation Object, of `POST /pets`. */
  requestBody?: Record<string, unknown>;
  operation?: Record<string, unknown>;
  /** The component that `POST /pets` returns. Without it, the response has no body. */
  returns?: string;
  /** More paths, and components that replace those below. */
  paths?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
}

/**
 * A document with one operation, `POST /pets` (`createPet`), that carries no mark. Only `Dog`
 * carries `x-public-client: true`. Each of `Dog`, `Cat` and `Bird` declares `secret`. `Cat` and
 * `Bird` declare `indoor`, and `Dog` does not.
 */
function petsDoc({ openapi, content, requestBody, operation, returns, paths, schemas }: PetsDoc) {
  const responses = returns
    ? { 200: { description: 'The pet.', content: { [JSON_TYPE]: { schema: schemaRef(returns) } } } }
    : { 204: { description: 'Done' } };
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: { ...requestBody, content },
          responses,
          ...operation,
        },
      },
      ...paths,
    },
    components: {
      schemas: {
        Bird: animal('bird', { indoor: { type: 'boolean' } }),
        Cat: animal('cat', { indoor: { type: 'boolean' } }),
        Dog: animal('dog', {}, MARK),
        CatOrBird: cats(),
        DogOrBird: dogs(),
        Pet: { type: 'object', properties: { id: { type: 'string' } } },
        ...schemas,
      },
    },
  };
}

/** `content` without the media types `dropped`: the document with those media types deleted by hand. */
const without = (content: Content, dropped: readonly string[]): Content =>
  Object.fromEntries(Object.entries(content).filter(([mediaType]) => !dropped.includes(mediaType)));

const opAt = (spec: ApiSpec, pathOf = '/pets'): Operation => {
  const found = allOps(spec).find((o) => o.path === pathOf);
  if (!found) throw new Error(`no operation at ${pathOf}`);
  return found;
};
const find = (spec: ApiSpec, name: string): Model => {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
};

/** The keys of a value as its JSON text has them: a key with the value `undefined` is not in that text. */
const textKeys = (value: object): string[] => Object.keys(JSON.parse(text(value)) as object);

/** The keys of the JSON text that `to` has and `from` does not, and the other way. */
function keyChanges(from: Operation, to: Operation): { added: string[]; removed: string[] } {
  const before = textKeys(from);
  const after = textKeys(to);
  return {
    added: after.filter((key) => !before.includes(key)),
    removed: before.filter((key) => !after.includes(key)),
  };
}

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g08: the document of the follow-up, OpenAPI %s', (openapi) => {
  // Only the schema of the form body has a text. The parser reads the JSON
  // body, so the operation of the document has no `requestBodyDescription`.
  const content: Content = {
    [JSON_TYPE]: { schema: cats() },
    [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
  };

  it('puts the key `requestBodyDescription` that the run adds where the parser puts it', async () => {
    const input = await parse(petsDoc({ openapi, content }));
    expect(Object.keys(opAt(input))).not.toContain('requestBodyDescription');

    const surface = narrow(input);
    const kept = opAt(surface.spec);
    const byHand = narrow(await parse(petsDoc({ openapi, content: without(content, [JSON_TYPE]) })));
    expect(kept.requestBodyDescription).toBe('A dog or a bird.');
    expect(keyChanges(opAt(input), kept)).toEqual({ added: ['requestBodyDescription'], removed: [] });

    // Before: "surface: key 29 of 29", "by hand: key 15 of 29".
    const place = (o: Operation) =>
      `key ${Object.keys(o).indexOf('requestBodyDescription') + 1} of ${Object.keys(o).length}`;
    expect(place(kept)).toBe('key 15 of 29');
    expect(place(opAt(byHand.spec))).toBe('key 15 of 29');
    expect(Object.keys(kept)).toEqual(Object.keys(opAt(byHand.spec)));

    // The oracle: one JSON text for the operation, and for the whole result.
    expect(text(kept)).toBe(text(opAt(byHand.spec)));
    expect(text(surface)).toBe(text(byHand));
  });

  it('gives the keys of the JSON text in the order of the parser', async () => {
    const kept = opAt(narrow(await parse(petsDoc({ openapi, content }))).spec);
    expect(textKeys(kept)).toMatchInlineSnapshot(`
      [
        "name",
        "operationId",
        "httpMethod",
        "path",
        "pathParams",
        "queryParams",
        "headerParams",
        "requestBody",
        "requestBodyEncoding",
        "requestBodyContentType",
        "requestBodyRequired",
        "requestBodyDescription",
        "requestBodyContentTypes",
        "requestBodyContents",
        "response",
        "responseDescription",
        "responseStatusCode",
        "errors",
        "injectIdempotencyKey",
        "tags",
      ]
    `);
  });

  it('gives the same JSON text for an IR that was written to JSON and read again', async () => {
    const input = await parse(petsDoc({ openapi, content }));
    const copy = JSON.parse(text(input)) as ApiSpec;
    expect(text(narrow(copy))).toBe(text(narrow(input)));
  });

  it('gives an emitter the operation with the key in that place', async () => {
    const seen: string[][] = [];
    await generate(
      await parse(petsDoc({ openapi, content })),
      {
        language: 'test-lang',
        generateModels: () => [],
        generateEnums: () => [],
        generateResources: (services) => {
          seen.push(...services.flatMap((s) => s.operations).map(textKeys));
          return [];
        },
        generateClient: () => [],
        generateErrors: () => [],
        generateTests: () => [],
        fileHeader: () => '# generated',
      },
      { namespace: 'Pets', outputDir: '/nonexistent', dryRun: true, publicClient: true },
    );
    expect(seen).toHaveLength(1);
    const at = seen[0].indexOf('requestBodyDescription');
    expect(seen[0].slice(at - 1, at + 2)).toEqual([
      'requestBodyRequired',
      'requestBodyDescription',
      'requestBodyContentTypes',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The oracle: the JSON text of the document without the dropped media types
// ---------------------------------------------------------------------------

interface OracleCase {
  name: string;
  /** The media types as written. A function gets the version, for a `nullable` wrapper. */
  content: Content | ((openapi: string) => Content);
  requestBody?: Record<string, unknown>;
  operation?: Record<string, unknown>;
  /** The media types that the run must drop. */
  dropped: string[];
  /** The keys of the JSON text of `POST /pets` that the run adds and removes. */
  added?: string[];
  removed?: string[];
}

const THREE_BODY_FIELDS = ['requestBody', 'requestBodyEncoding', 'requestBodyContentType'];

const ORACLE_CASES: OracleCase[] = [
  {
    name: 'adds the key: only the schema that stays has a text',
    content: { [JSON_TYPE]: { schema: cats() }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    dropped: [JSON_TYPE],
    added: ['requestBodyDescription'],
  },
  {
    name: 'adds the key: the same, with the form body first in the document',
    content: { [FORM_TYPE]: { schema: dogs('A dog or a bird.') }, [JSON_TYPE]: { schema: cats() } },
    dropped: [JSON_TYPE],
    added: ['requestBodyDescription'],
  },
  {
    name: 'adds the key: each body is a $ref, and the text is beside the $ref',
    content: {
      [JSON_TYPE]: { schema: schemaRef('CatOrBird') },
      [FORM_TYPE]: { schema: { ...schemaRef('DogOrBird'), description: 'A dog or a bird.' } },
    },
    dropped: [JSON_TYPE],
    added: ['requestBodyDescription'],
  },
  {
    name: 'adds the key: each body is under a nullable wrapper',
    content: (openapi) => ({
      [JSON_TYPE]: { schema: nullableOf(schemaRef('CatOrBird'), openapi) },
      [FORM_TYPE]: { schema: { description: 'A dog or a bird.', ...nullableOf(schemaRef('DogOrBird'), openapi) } },
    }),
    dropped: [JSON_TYPE],
    added: ['requestBodyDescription'],
  },
  {
    name: 'adds the key: a +json body stays, with a text',
    content: {
      [JSON_TYPE]: { schema: cats() },
      [FORM_TYPE]: { schema: dogs() },
      [PLUS_JSON_TYPE]: { schema: dogs('A dog or a bird, as a pet document.') },
    },
    dropped: [JSON_TYPE],
    added: ['requestBodyDescription'],
  },
  {
    name: 'adds the key: a multipart body that is not a union stays, with a text',
    content: {
      [JSON_TYPE]: { schema: cats() },
      [MULTIPART_TYPE]: { schema: { ...schemaRef('Pet'), description: 'The pet as an upload.' } },
      [FORM_TYPE]: { schema: dogs() },
    },
    dropped: [JSON_TYPE],
    added: ['requestBodyDescription'],
  },
  {
    name: 'adds the key: a text body with a schema stays beside application/xml',
    content: {
      [JSON_TYPE]: { schema: cats() },
      [TEXT_TYPE]: { schema: { type: 'string', description: 'The name of the pet.' } },
      [XML_TYPE]: { schema: dogs('The dog as XML.') },
    },
    dropped: [JSON_TYPE],
    added: ['requestBodyDescription'],
  },
  {
    name: 'adds the key: two media types are dropped, and the third has a text',
    content: {
      [JSON_TYPE]: { schema: cats() },
      [MULTIPART_TYPE]: { schema: cats() },
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
    },
    dropped: [JSON_TYPE, MULTIPART_TYPE],
    added: ['requestBodyDescription'],
  },
  {
    name: 'adds the key, and moves a query parameter that only the dropped body declares',
    content: { [JSON_TYPE]: { schema: cats() }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    operation: { parameters: [{ name: 'indoor', in: 'query', schema: { type: 'boolean' } }] },
    dropped: [JSON_TYPE],
    added: ['requestBodyDescription'],
    // `bodyOwnedQueryParams` is in the operation with the value `undefined`, as the parser writes it.
    removed: ['bodyOwnedQueryParams'],
  },
  {
    name: 'removes the key: only the dropped schema has a text',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [FORM_TYPE]: { schema: dogs() } },
    dropped: [JSON_TYPE],
    removed: ['requestBodyDescription'],
  },
  {
    name: 'sets the key: each schema has a text',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    dropped: [JSON_TYPE],
  },
  {
    name: 'keeps the key: the Request Body Object has the text',
    content: { [JSON_TYPE]: { schema: cats() }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    requestBody: { description: 'The pet to add.' },
    dropped: [JSON_TYPE],
  },
  {
    name: 'has no such key: no schema has a text',
    content: { [JSON_TYPE]: { schema: cats() }, [FORM_TYPE]: { schema: dogs() } },
    dropped: [JSON_TYPE],
  },
  {
    name: 'removes the three fields of the body: the parser reads no media type that stays',
    content: { [JSON_TYPE]: { schema: cats() }, [XML_TYPE]: { schema: dogs('The dog as XML.') } },
    dropped: [JSON_TYPE],
    removed: THREE_BODY_FIELDS,
  },
  {
    name: 'removes the four fields: the parser reads no media type that stays, and the text was that of the schema',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [XML_TYPE]: { schema: dogs('The dog as XML.') } },
    dropped: [JSON_TYPE],
    removed: [...THREE_BODY_FIELDS, 'requestBodyDescription'],
  },
  {
    name: 'removes the three fields, and keeps the text of the Request Body Object',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [XML_TYPE]: { schema: dogs('The dog as XML.') } },
    requestBody: { description: 'The pet to add.' },
    dropped: [JSON_TYPE],
    removed: THREE_BODY_FIELDS,
  },
  {
    name: 'moves no key: the media type of requestBody stays, and the form body is dropped',
    content: { [JSON_TYPE]: { schema: dogs() }, [FORM_TYPE]: { schema: cats('A cat or a bird.') } },
    dropped: [FORM_TYPE],
  },
];

const HINTS: Record<string, OperationHint> = {
  'POST /pets': {
    split: [
      { name: 'create_dog', targetVariant: 'Dog', defaults: { [SECRET]: 's' }, exposedParams: ['name', SECRET] },
      { name: 'create_cat', targetVariant: 'Cat' },
    ],
    defaults: { [SECRET]: 'x', kind: 'dog' },
    inferFromClient: [SECRET, 'client_id'],
  },
};
const RUNS: Array<{ run: string; hints?: Record<string, OperationHint>; options?: PublicClientOptions }> = [
  { run: 'plain' },
  { run: 'with omitFields', options: OMIT },
  { run: 'with hints that carry split, defaults and inferFromClient', hints: HINTS },
  { run: 'with hints and omitFields', hints: HINTS, options: OMIT },
];

describe.each(VERSIONS)(
  '#g08: the JSON text is that of the document without the dropped media types, OpenAPI %s',
  (openapi) => {
    it.each(ORACLE_CASES)('$name', async ({ content, requestBody, operation, dropped, added, removed }) => {
      const written = typeof content === 'function' ? content(openapi) : content;
      const full = await parse(petsDoc({ openapi, content: written, requestBody, operation }));
      const byHand = await parse(petsDoc({ openapi, content: without(written, dropped), requestBody, operation }));
      for (const { run, hints, options } of RUNS) {
        const surface = narrow(full, hints, options);
        const kept = opAt(surface.spec);
        expect(kept.requestBodyContentTypes, run).toEqual(Object.keys(without(written, dropped)));
        expect(keyChanges(opAt(full), kept), run).toEqual({ added: added ?? [], removed: removed ?? [] });
        // The whole result: the operations, the models in order, and the hints.
        const expected = narrow(byHand, hints, options);
        expect(surface, run).toEqual(expected);
        expect(text(surface), run).toBe(text(expected));
        // Each key, also a key with the value `undefined`, apart from the three that the run deletes.
        const deleted = (removed ?? []).filter((key) => THREE_BODY_FIELDS.includes(key));
        const keysByHand = Object.keys(opAt(expected.spec)).filter((key) => !deleted.includes(key));
        expect(Object.keys(kept), run).toEqual(keysByHand);
      }
    });
  },
);

// ---------------------------------------------------------------------------
// The models and the hints
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g08: the keys of a model and of a hint, OpenAPI %s', (openapi) => {
  const content: Content = { [JSON_TYPE]: { schema: schemaRef('DogOrBird') } };
  /** `Dog` of the document, without the property `secret`. */
  const dogWithoutSecret = {
    type: 'object',
    required: ['kind'],
    properties: { kind: { type: 'string', enum: ['dog'] }, name: { type: 'string' } },
    ...MARK,
  };

  it('gives a model that loses a field in place the JSON text of the document without that property', async () => {
    const surface = narrow(await parse(petsDoc({ openapi, content })), undefined, OMIT);
    expect(find(surface.spec, 'Dog').fields.map((f) => f.name)).toEqual(['kind', 'name']);
    const byHand = narrow(await parse(petsDoc({ openapi, content, schemas: { Dog: dogWithoutSecret } })));
    expect(text(surface)).toBe(text(byHand));
  });

  it('gives a copy the keys of its model, in the same order', async () => {
    const surface = narrow(await parse(petsDoc({ openapi, content, returns: 'Dog' })), undefined, OMIT);
    const model = find(surface.spec, 'Dog');
    const copy = find(surface.spec, 'DogPublicClient');
    expect(copy.fields.map((f) => f.name)).toEqual(['kind', 'name']);
    expect(Object.keys(copy)).toEqual(Object.keys(model));
    expect(Object.keys(copy.fields[0])).toEqual(Object.keys(model.fields[0]));
    // The narrowed component keeps its keys too.
    const input = await parse(petsDoc({ openapi, content, returns: 'Dog' }));
    expect(Object.keys(find(surface.spec, 'DogOrBird'))).toEqual(Object.keys(find(input, 'DogOrBird')));
  });

  it('gives a narrowed component with a discriminator its keys in the same order', async () => {
    const schemas = {
      DogOrBird: {
        ...dogs(),
        discriminator: {
          propertyName: 'kind',
          mapping: { dog: '#/components/schemas/Dog', bird: '#/components/schemas/Bird' },
        },
      },
    };
    const input = await parse(petsDoc({ openapi, content, schemas }));
    const surface = narrow(input);
    const narrowed = find(surface.spec, 'DogOrBird');
    expect(narrowed.discriminator?.mapping).toEqual({ dog: 'Dog' });
    expect(Object.keys(narrowed)).toEqual(Object.keys(find(input, 'DogOrBird')));
    expect(Object.keys(narrowed.discriminator!)).toEqual(Object.keys(find(input, 'DogOrBird').discriminator!));
  });

  it('gives a hint the JSON text of the hint written by hand', async () => {
    const { operationHints } = narrow(await parse(petsDoc({ openapi, content })), HINTS, OMIT);
    // By hand: no wrapper of `Cat`, and no `secret` in a list or in `defaults`.
    const byHand: Record<string, OperationHint> = {
      'POST /pets': {
        split: [{ name: 'create_dog', targetVariant: 'Dog', defaults: {}, exposedParams: ['name'] }],
        defaults: { kind: 'dog' },
        inferFromClient: ['client_id'],
      },
    };
    expect(text(operationHints)).toBe(text(byHand));
  });

  it('keeps the keys of a hint in their order when a wrapper follows the copy of its variant', async () => {
    const input = await parse(petsDoc({ openapi, content, returns: 'Dog' }));
    const { operationHints } = narrow(input, HINTS, OMIT);
    const hint = operationHints!['POST /pets'];
    expect(hint.split?.map((s) => s.targetVariant)).toEqual(['DogPublicClient']);
    expect(Object.keys(hint)).toEqual(Object.keys(HINTS['POST /pets']));
    expect(Object.keys(hint.split![0])).toEqual(Object.keys(HINTS['POST /pets'].split![0]));
  });
});

// ---------------------------------------------------------------------------
// What does not move
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g08: what does not move, OpenAPI %s', (openapi) => {
  const twoTexts: Content = {
    [JSON_TYPE]: { schema: cats('A cat or a bird.') },
    [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
  };

  it('keeps an operation that carries the mark itself as the object of the input', async () => {
    const input = await parse(petsDoc({ openapi, content: twoTexts, operation: MARK }));
    const { spec } = narrow(input);
    expect(opAt(spec)).toBe(opAt(input));
  });

  it('keeps each key of an operation in its place when the run adds no key', async () => {
    const content: Content = { [JSON_TYPE]: { schema: dogs() }, [FORM_TYPE]: { schema: cats('A cat or a bird.') } };
    const input = await parse(petsDoc({ openapi, content }));
    const kept = opAt(narrow(input).spec);
    expect(kept).not.toBe(opAt(input));
    // Each key of the parser, also a key with the value `undefined`.
    expect(Object.keys(kept)).toEqual(Object.keys(opAt(input)));
  });

  it('keeps the keys of an operation with a narrowed group and a narrowed body in their order', async () => {
    const operation = {
      'x-mutually-exclusive-body-groups': {
        pet: { optional: false, variants: { dog: ['name'], cat: ['indoor'] } },
      },
    };
    const content: Content = { [JSON_TYPE]: { schema: union(['Dog', 'Cat']) } };
    const input = await parse(petsDoc({ openapi, content, operation }));
    expect(opAt(input).parameterGroups?.[0].variants.map((v) => v.name)).toEqual(['dog', 'cat']);
    const kept = opAt(narrow(input).spec);
    expect(kept.parameterGroups?.[0].variants.map((v) => v.name)).toEqual(['dog']);
    expect(Object.keys(kept)).toEqual(Object.keys(opAt(input)));
    expect(Object.keys(kept.parameterGroups![0])).toEqual(Object.keys(opAt(input).parameterGroups![0]));
  });

  it('keeps the order of the services, of the operations and of the models', async () => {
    const paths = {
      '/pets/import': {
        post: {
          operationId: 'importPet',
          tags: ['Imports'],
          ...MARK,
          requestBody: { content: { [JSON_TYPE]: { schema: schemaRef('CatOrBird') } } },
          responses: { 204: { description: 'Done' } },
        },
      },
    };
    const content: Content = { [JSON_TYPE]: { schema: cats() }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } };
    const input = await parse(petsDoc({ openapi, content, paths }));
    const { spec } = narrow(input);
    expect(spec.services.map((s) => s.name)).toEqual(input.services.map((s) => s.name));
    expect(allOps(spec).map((o) => o.name)).toEqual(allOps(input).map((o) => o.name));
    expect(spec.models.map((m) => m.name)).toEqual(input.models.map((m) => m.name));
    expect(Object.keys(spec)).toEqual(Object.keys(input).filter((key) => key !== 'webhooks'));
  });
});

// ---------------------------------------------------------------------------
// An IR built by hand
// ---------------------------------------------------------------------------

describe('#g08: an IR built by hand', () => {
  const model = (name: string): TypeRef => ({ kind: 'model', name });
  const UNKNOWN: TypeRef = { kind: 'primitive', type: 'unknown' };
  const catOrBird: TypeRef = { kind: 'union', variants: [model('Cat'), model('Bird')] };
  const dogOrBird: TypeRef = { kind: 'union', variants: [model('Dog'), model('Bird')] };
  const object = (name: string, marked = false): Model => ({
    name,
    fields: [],
    ...(marked ? { extensions: { 'x-public-client': true } } : {}),
  });
  const specOf = (operations: Operation[]): ApiSpec => ({
    name: 'Pets',
    version: '1.0.0',
    baseUrl: 'https://api.example.com',
    services: [{ name: 'Pets', operations }],
    models: [object('Bird'), object('Cat'), object('Dog', true)],
    enums: [],
    sdk: defaultSdkBehavior(),
  });

  /** The keys are not in the order of the parser: `errors` and `response` come first. */
  const operation = (more: Partial<Operation>): Operation => ({
    errors: [],
    response: UNKNOWN,
    injectIdempotencyKey: false,
    path: '/pets',
    httpMethod: 'post',
    name: 'createPet',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    ...more,
  });

  it('puts the three fields that the run adds in the place that the parser gives them', () => {
    // `requestBody` is the JSON body, and the operation has no `requestBodyEncoding` and no
    // `requestBodyContentType`. The run drops the JSON body and reads the three from the form body.
    const input = specOf([
      operation({
        requestBody: catOrBird,
        requestBodyContentTypes: [JSON_TYPE, FORM_TYPE],
        requestBodyContents: [
          { contentType: JSON_TYPE, type: catOrBird },
          { contentType: FORM_TYPE, type: dogOrBird, description: 'A dog or a bird.' },
        ],
      }),
    ]);
    const kept = opAt(toPublicClientSurface(input, undefined).spec);
    expect(kept.requestBodyContentType).toBe(FORM_TYPE);
    expect(kept.requestBodyDescription).toBe('A dog or a bird.');
    // Before: the three new keys were the last keys, after `requestBodyContents`.
    expect(Object.keys(kept)).toEqual([
      'name',
      'httpMethod',
      'path',
      'pathParams',
      'queryParams',
      'headerParams',
      'requestBody',
      'requestBodyEncoding',
      'requestBodyContentType',
      'requestBodyDescription',
      'requestBodyContentTypes',
      'requestBodyContents',
      'response',
      'errors',
      'injectIdempotencyKey',
    ]);
    expect(Object.keys(kept)).toEqual(OPERATION_KEY_ORDER.filter((key) => key in kept));
  });

  it('keeps an operation that the run does not change as the object of the input, with its keys as they are', () => {
    const marked = operation({ requestBody: dogOrBird, extensions: { 'x-public-client': true } });
    const before = Object.keys(marked);
    const { spec } = toPublicClientSurface(specOf([marked]), undefined);
    expect(opAt(spec)).toBe(marked);
    expect(Object.keys(opAt(spec))).toEqual(before);
    expect(before.slice(0, 2)).toEqual(['errors', 'response']);
  });

  it('writes an operation that the run makes in the order of the parser, with the same values', () => {
    const written = operation({ requestBody: dogOrBird });
    const { spec } = toPublicClientSurface(specOf([written]), undefined);
    const kept = opAt(spec);
    expect(kept).not.toBe(written);
    expect(kept).toEqual({ ...written, requestBody: { kind: 'union', variants: [model('Dog')] } });
    expect(Object.keys(kept)).toEqual(OPERATION_KEY_ORDER.filter((key) => key in kept));
    // The operation of the input keeps its keys as they are.
    expect(Object.keys(written).slice(0, 2)).toEqual(['errors', 'response']);
  });
});
