import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { expandDocUrls } from '../../src/utils/expand-doc-urls.js';
import type { ApiSpec, Operation, RequestBodyContent, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up F10 (of #814): the public-client surface drops a media type whose
 * `oneOf` body has no marked variant. When that media type is the one that
 * `requestBody` was read from, the run reads `requestBody` from the media
 * types that stay. Two things were not those of the document without the
 * dropped media type:
 *
 * 1. `requestBodyDescription` stayed the text of the dropped schema. An entry
 *    of `requestBodyContents` had no text, so the run had nothing to move.
 * 2. The run read an entry of type `unknown` as an entry without a schema. So
 *    it did not read a JSON entry whose schema says nothing (`{}`), and the
 *    parser reads that entry.
 *
 * Each entry now has `description` and `untypedSchema`, and the run reads
 * the two. The oracle: `requestBody`, `requestBodyEncoding`,
 * `requestBodyContentType` and `requestBodyDescription` are those of the
 * document without the dropped media types, and so is the whole surface.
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
const OCTET_TYPE = 'application/octet-stream';
const TEXT_TYPE = 'text/plain';
const XML_TYPE = 'application/xml';
const SECRET = 'secret';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-f10-surface-'));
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

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const MARK = { 'x-public-client': true };
const animal = (kind: string, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string', enum: [kind] }, name: { type: 'string' }, [SECRET]: { type: 'string' } },
  ...extra,
});

/** A `oneOf` of components, with a description when `text` is given. */
const union = (variants: string[], text?: string) => ({
  ...(text !== undefined && { description: text }),
  oneOf: variants.map(schemaRef),
});
/** A body that the run drops: no variant carries the mark. */
const cats = (text?: string) => union(['Cat', 'Bird'], text);
/** A body that the run keeps and narrows to `Dog`. */
const dogs = (text?: string) => union(['Dog', 'Bird'], text);

/** One Media Type Object for each key, in document order. */
type Content = Record<string, Record<string, unknown>>;

interface PetsDoc {
  openapi: string;
  content: Content;
  /** More keys of the Request Body Object, and of the Operation Object, of `POST /pets`. */
  requestBody?: Record<string, unknown>;
  operation?: Record<string, unknown>;
}

/**
 * A document with one operation, `POST /pets` (`createPet`), that carries no mark. Only `Dog`
 * carries `x-public-client: true`. Each of `Dog`, `Cat` and `Bird` declares `secret`.
 */
function petsDoc({ openapi, content, requestBody, operation }: PetsDoc) {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: { ...requestBody, content },
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
      },
    },
    components: {
      schemas: {
        Bird: animal('bird'),
        Cat: animal('cat'),
        Dog: animal('dog', MARK),
        CatOrBird: cats(),
        DogOrBird: dogs(),
        // `anything` says nothing. A body can point at it: `#/components/schemas/Pet/properties/anything`.
        Pet: { type: 'object', properties: { id: { type: 'string' }, anything: {} } },
        Anything: {},
      },
    },
  };
}

/** `content` without the media types `dropped`: the document with those media types deleted by hand. */
const without = (content: Content, dropped: readonly string[]): Content =>
  Object.fromEntries(Object.entries(content).filter(([mediaType]) => !dropped.includes(mediaType)));

const opOf = (spec: ApiSpec): Operation => {
  const found = spec.services.flatMap((service) => service.operations).find((o) => o.path === '/pets');
  if (!found) throw new Error('POST /pets is not on the surface');
  return found;
};

function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner)} | null`;
  if (type.kind === 'union') return `(${type.variants.map(show).join(' | ')})`;
  if (type.kind === 'model') return type.name;
  if (type.kind === 'primitive') return type.format ? `${type.type}:${type.format}` : type.type;
  return type.kind;
}

/** The four fields that the parser reads from the media types of a body, on one line each. */
function fields(o: Operation): Record<string, string | undefined> {
  // `requestBody` shares the TypeRef of its entry, and the three other fields are set with it.
  if (o.requestBody !== undefined) {
    expect(o.requestBodyContents?.filter((c) => c.type === o.requestBody)).toHaveLength(1);
    expect(o.requestBodyEncoding).toBeDefined();
    expect(o.requestBodyContentType).toBeDefined();
  } else {
    expect(o.requestBodyEncoding).toBeUndefined();
    expect(o.requestBodyContentType).toBeUndefined();
  }
  expect(o.requestBodyContents?.map((c) => c.contentType)).toEqual(o.requestBodyContentTypes);
  return {
    requestBody: show(o.requestBody),
    requestBodyEncoding: o.requestBodyEncoding,
    requestBodyContentType: o.requestBodyContentType,
    requestBodyDescription: o.requestBodyDescription,
  };
}

// ---------------------------------------------------------------------------
// The documents of the follow-up
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f10: the documents of the follow-up, OpenAPI %s', (openapi) => {
  const twoTexts: Content = {
    [JSON_TYPE]: { schema: cats('A cat or a bird.') },
    [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
  };

  it('gives the operation the doc text of the media type that stays', async () => {
    const input = await parse(petsDoc({ openapi, content: twoTexts }));
    // The parser reads the JSON body, and its text.
    expect(fields(opOf(input))).toEqual({
      requestBody: '(Cat | Bird)',
      requestBodyEncoding: 'json',
      requestBodyContentType: JSON_TYPE,
      requestBodyDescription: 'A cat or a bird.',
    });
    const surface = narrow(input);
    // Before: `requestBodyDescription` was "A cat or a bird.", the text of the dropped schema.
    expect(fields(opOf(surface.spec))).toEqual({
      requestBody: '(Dog)',
      requestBodyEncoding: 'form-urlencoded',
      requestBodyContentType: FORM_TYPE,
      requestBodyDescription: 'A dog or a bird.',
    });
    expect(opOf(surface.spec).requestBodyContents).toEqual([
      {
        contentType: FORM_TYPE,
        // The union has the two keys of a `oneOf` body (follow-up G22).
        type: {
          kind: 'union',
          variants: [{ kind: 'model', name: 'Dog' }],
          compositionKind: 'oneOf',
          discriminator: { property: 'kind', mapping: { dog: 'Dog' } },
        },
        description: 'A dog or a bird.',
      },
    ]);
    expect(surface).toEqual(narrow(await parse(petsDoc({ openapi, content: without(twoTexts, [JSON_TYPE]) }))));
    expect(JSON.stringify(surface)).toBe(
      JSON.stringify(narrow(await parse(petsDoc({ openapi, content: without(twoTexts, [JSON_TYPE]) })))),
    );
  });

  it('keeps the doc text of the Request Body Object', async () => {
    const requestBody = { description: 'The pet to add.' };
    const surface = narrow(await parse(petsDoc({ openapi, content: twoTexts, requestBody })));
    expect(fields(opOf(surface.spec)).requestBodyDescription).toBe('The pet to add.');
    expect(surface).toEqual(
      narrow(await parse(petsDoc({ openapi, content: without(twoTexts, [JSON_TYPE]), requestBody }))),
    );
    expect(JSON.stringify(surface)).toBe(
      JSON.stringify(narrow(await parse(petsDoc({ openapi, content: without(twoTexts, [JSON_TYPE]), requestBody })))),
    );
  });

  const beside = (plusJson: Record<string, unknown>): Content => ({
    [JSON_TYPE]: { schema: schemaRef('CatOrBird') },
    [PLUS_JSON_TYPE]: plusJson,
    [FORM_TYPE]: { schema: schemaRef('DogOrBird') },
  });

  it('reads a +json entry whose schema says nothing as requestBody, as the parser does', async () => {
    const content = beside({ schema: {} });
    const surface = narrow(await parse(petsDoc({ openapi, content })));
    // Before: `requestBody` was the form body. The entry of type `unknown` did not say that it
    // declares a schema.
    expect(fields(opOf(surface.spec))).toEqual({
      requestBody: 'unknown',
      requestBodyEncoding: 'json',
      requestBodyContentType: PLUS_JSON_TYPE,
      requestBodyDescription: undefined,
    });
    expect(opOf(surface.spec).requestBodyContents).toEqual([
      { contentType: PLUS_JSON_TYPE, type: { kind: 'primitive', type: 'unknown' }, untypedSchema: true },
      { contentType: FORM_TYPE, type: { kind: 'model', name: 'DogOrBird' } },
    ]);
    expect(surface).toEqual(narrow(await parse(petsDoc({ openapi, content: without(content, [JSON_TYPE]) }))));
    expect(JSON.stringify(surface)).toBe(
      JSON.stringify(narrow(await parse(petsDoc({ openapi, content: without(content, [JSON_TYPE]) })))),
    );
  });

  it('does not read a +json entry without a schema, as the parser does not', async () => {
    const content = beside({});
    const surface = narrow(await parse(petsDoc({ openapi, content })));
    expect(fields(opOf(surface.spec))).toEqual({
      requestBody: 'DogOrBird',
      requestBodyEncoding: 'form-urlencoded',
      requestBodyContentType: FORM_TYPE,
      requestBodyDescription: undefined,
    });
    expect(opOf(surface.spec).requestBodyContents?.[0]).toEqual({
      contentType: PLUS_JSON_TYPE,
      type: { kind: 'primitive', type: 'unknown' },
    });
    expect(surface).toEqual(narrow(await parse(petsDoc({ openapi, content: without(content, [JSON_TYPE]) }))));
    expect(JSON.stringify(surface)).toBe(
      JSON.stringify(narrow(await parse(petsDoc({ openapi, content: without(content, [JSON_TYPE]) })))),
    );
  });
});

// ---------------------------------------------------------------------------
// The oracle: the surface of the document without the dropped media types
// ---------------------------------------------------------------------------

interface OracleCase {
  name: string;
  content: Content;
  requestBody?: Record<string, unknown>;
  /** The media types that the run must drop. */
  dropped: string[];
  /** The four fields of `POST /pets` on the surface. */
  expected: Record<string, string | undefined>;
}

const FORM_DOG = { requestBody: '(Dog)', requestBodyEncoding: 'form-urlencoded', requestBodyContentType: FORM_TYPE };

const ORACLE_CASES: OracleCase[] = [
  {
    name: 'each schema has a text: the text of the form body',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'A dog or a bird.' },
  },
  {
    name: 'the same, with the form body first in the document',
    content: { [FORM_TYPE]: { schema: dogs('A dog or a bird.') }, [JSON_TYPE]: { schema: cats('A cat or a bird.') } },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'A dog or a bird.' },
  },
  {
    name: 'the Request Body Object has a text: it stays',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    requestBody: { description: 'The pet to add.' },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'The pet to add.' },
  },
  {
    name: 'the Request Body Object has the text of the dropped schema: it stays',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    requestBody: { description: 'A cat or a bird.' },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'A cat or a bird.' },
  },
  {
    name: 'the description of the Request Body Object has only white space: the text of the form body',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    requestBody: { description: '   ' },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'A dog or a bird.' },
  },
  {
    name: 'the two schemas have one text',
    content: { [JSON_TYPE]: { schema: cats('A pet.') }, [FORM_TYPE]: { schema: dogs('A pet.') } },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'A pet.' },
  },
  {
    name: 'the schema that stays has no text: the operation has none',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [FORM_TYPE]: { schema: dogs() } },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: undefined },
  },
  {
    name: 'the schema that stays is a $ref to a component: the text of the component stays on its model',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [FORM_TYPE]: { schema: schemaRef('DogOrBird') } },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBody: 'DogOrBird', requestBodyDescription: undefined },
  },
  {
    name: 'the schema that stays is a $ref with a description beside it',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [FORM_TYPE]: { schema: { ...schemaRef('DogOrBird'), description: 'The dog form.' } },
    },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBody: 'DogOrBird', requestBodyDescription: 'The dog form.' },
  },
  {
    name: 'only the schema that stays has a text: the operation gets it',
    content: { [JSON_TYPE]: { schema: cats() }, [FORM_TYPE]: { schema: dogs('A dog or a bird.') } },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'A dog or a bird.' },
  },
  {
    name: 'the form body is the dropped one: nothing moves',
    content: { [JSON_TYPE]: { schema: dogs('A dog or a bird.') }, [FORM_TYPE]: { schema: cats('A cat or a bird.') } },
    dropped: [FORM_TYPE],
    expected: {
      requestBody: '(Dog)',
      requestBodyEncoding: 'json',
      requestBodyContentType: JSON_TYPE,
      requestBodyDescription: 'A dog or a bird.',
    },
  },
  {
    name: 'three media types: the parser reads multipart before the form body',
    content: {
      [FORM_TYPE]: { schema: dogs('The dog form.') },
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [MULTIPART_TYPE]: { schema: dogs('The dog upload.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: '(Dog)',
      requestBodyEncoding: 'form-data',
      requestBodyContentType: MULTIPART_TYPE,
      requestBodyDescription: 'The dog upload.',
    },
  },
  {
    name: 'two media types are dropped, and the last one stays',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [MULTIPART_TYPE]: { schema: cats('The cat upload.') },
      [FORM_TYPE]: { schema: dogs('The dog form.') },
    },
    dropped: [JSON_TYPE, MULTIPART_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'The dog form.' },
  },
  {
    name: 'two spellings of application/json: the second one stays',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      'Application/JSON; charset=utf-8': { schema: dogs('A dog or a bird.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: '(Dog)',
      requestBodyEncoding: 'json',
      requestBodyContentType: JSON_TYPE,
      requestBodyDescription: 'A dog or a bird.',
    },
  },
  {
    name: 'a +json entry with the schema {}: the parser reads it before the form body',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [PLUS_JSON_TYPE]: { schema: {} },
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'unknown',
      requestBodyEncoding: 'json',
      requestBodyContentType: PLUS_JSON_TYPE,
      requestBodyDescription: undefined,
    },
  },
  {
    name: 'a +json entry whose schema has a text only: that text',
    content: {
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
      [PLUS_JSON_TYPE]: { schema: { description: 'Any JSON value.' } },
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'unknown',
      requestBodyEncoding: 'json',
      requestBodyContentType: PLUS_JSON_TYPE,
      requestBodyDescription: 'Any JSON value.',
    },
  },
  {
    // The review of this follow-up: the type of a pointer is not known when the parser reads the
    // operation, and the entry got no flag. The run then read the form body.
    name: 'a +json entry written as a pointer to a property that says nothing: the parser reads it',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [PLUS_JSON_TYPE]: { schema: schemaRef('Pet/properties/anything') },
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'unknown',
      requestBodyEncoding: 'json',
      requestBodyContentType: PLUS_JSON_TYPE,
      requestBodyDescription: undefined,
    },
  },
  {
    name: 'a +json entry written as a pointer to a property with a type',
    content: {
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
      [PLUS_JSON_TYPE]: { schema: { ...schemaRef('Pet/properties/id'), description: 'The id of the pet.' } },
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'string',
      requestBodyEncoding: 'json',
      requestBodyContentType: PLUS_JSON_TYPE,
      requestBodyDescription: 'The id of the pet.',
    },
  },
  {
    name: 'a multipart entry written as a $ref to a component that says nothing',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
      [MULTIPART_TYPE]: { schema: schemaRef('Anything') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'unknown',
      requestBodyEncoding: 'form-data',
      requestBodyContentType: MULTIPART_TYPE,
      requestBodyDescription: undefined,
    },
  },
  {
    name: 'a +json entry and a multipart entry without a schema: the form body',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [PLUS_JSON_TYPE]: {},
      [MULTIPART_TYPE]: {},
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
    },
    dropped: [JSON_TYPE],
    expected: { ...FORM_DOG, requestBodyDescription: 'A dog or a bird.' },
  },
  {
    name: 'a multipart entry with the schema {} beside a form entry with the schema {}',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [FORM_TYPE]: { schema: {} },
      [MULTIPART_TYPE]: { schema: {} },
      [XML_TYPE]: { schema: dogs('The dog as XML.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'unknown',
      requestBodyEncoding: 'form-data',
      requestBodyContentType: MULTIPART_TYPE,
      requestBodyDescription: undefined,
    },
  },
  {
    name: 'only application/xml stays: the parser reads no media type, and the operation has no text',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [XML_TYPE]: { schema: dogs('The dog as XML.') } },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: '(none)',
      requestBodyEncoding: undefined,
      requestBodyContentType: undefined,
      requestBodyDescription: undefined,
    },
  },
  {
    name: 'only application/xml stays, and the Request Body Object has a text: it stays',
    content: { [JSON_TYPE]: { schema: cats('A cat or a bird.') }, [XML_TYPE]: { schema: dogs('The dog as XML.') } },
    requestBody: { description: 'The pet to add.' },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: '(none)',
      requestBodyEncoding: undefined,
      requestBodyContentType: undefined,
      requestBodyDescription: 'The pet to add.',
    },
  },
  {
    name: 'application/xml and a JSON entry without a schema stay: the parser reads no media type',
    content: {
      [XML_TYPE]: { schema: dogs('The dog as XML.') },
      [PLUS_JSON_TYPE]: {},
      [JSON_TYPE]: { schema: cats('The dog as XML.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: '(none)',
      requestBodyEncoding: undefined,
      requestBodyContentType: undefined,
      requestBodyDescription: undefined,
    },
  },
  {
    name: 'a binary entry without a schema stays beside application/xml: the parser reads it',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [XML_TYPE]: { schema: dogs('The dog as XML.') },
      [OCTET_TYPE]: {},
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'string:binary',
      requestBodyEncoding: 'binary',
      requestBodyContentType: OCTET_TYPE,
      requestBodyDescription: undefined,
    },
  },
  {
    name: 'a text entry with a schema stays beside application/xml: its text',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [TEXT_TYPE]: { schema: { type: 'string', description: 'The name of the pet.' } },
      [XML_TYPE]: { schema: dogs('The dog as XML.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'string',
      requestBodyEncoding: 'text',
      requestBodyContentType: TEXT_TYPE,
      requestBodyDescription: 'The name of the pet.',
    },
  },
  {
    name: 'a body that is not a union stays beside the narrowed one: the parser reads it, with its text',
    content: {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [MULTIPART_TYPE]: { schema: { ...schemaRef('Pet'), description: 'The pet as an upload.' } },
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
    },
    dropped: [JSON_TYPE],
    expected: {
      requestBody: 'Pet',
      requestBodyEncoding: 'form-data',
      requestBodyContentType: MULTIPART_TYPE,
      requestBodyDescription: 'The pet as an upload.',
    },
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
  { run: 'with omitFields', options: { omitFields: [SECRET] } },
  { run: 'with hints that carry split, defaults and inferFromClient', hints: HINTS },
  { run: 'with hints and omitFields', hints: HINTS, options: { omitFields: [SECRET] } },
];

describe.each(VERSIONS)(
  '#f10: the four fields are those of the document without the dropped media types, OpenAPI %s',
  (openapi) => {
    it.each(ORACLE_CASES)('$name', async ({ content, requestBody, dropped, expected }) => {
      const full = await parse(petsDoc({ openapi, content, requestBody }));
      const byHand = await parse(petsDoc({ openapi, content: without(content, dropped), requestBody }));
      for (const { run, hints, options } of RUNS) {
        const surface = narrow(full, hints, options);
        const kept = opOf(surface.spec);
        expect(kept.requestBodyContentTypes, run).toEqual(Object.keys(without(content, dropped)));
        // The copy that `omitFields` makes of a model has another name. The type of the body
        // is not a subject here, so the name of the copy reads as the name of the model.
        const read = fields(kept);
        expect({ ...read, requestBody: read.requestBody?.replaceAll('PublicClient', '') }, run).toEqual(expected);
        // The whole result: the operations, the models in order, and the hints.
        expect(surface, run).toEqual(narrow(byHand, hints, options));
        expect(JSON.stringify(surface), run).toBe(JSON.stringify(narrow(byHand, hints, options)));
      }
    });
  },
);

// ---------------------------------------------------------------------------
// What does not move
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f10: what does not move, OpenAPI %s', (openapi) => {
  it('keeps the text while the media type of requestBody stays', async () => {
    const content: Content = {
      [XML_TYPE]: { schema: cats('The cat as XML.') },
      [JSON_TYPE]: { schema: dogs('A dog or a bird.') },
      [FORM_TYPE]: { schema: dogs('The dog form.') },
    };
    const input = await parse(petsDoc({ openapi, content }));
    const kept = opOf(narrow(input).spec);
    expect(kept.requestBodyContentTypes).toEqual([JSON_TYPE, FORM_TYPE]);
    expect(fields(kept).requestBodyDescription).toBe('A dog or a bird.');
    expect(kept.requestBodyContents?.map((c) => c.description)).toEqual(['A dog or a bird.', 'The dog form.']);
  });

  it('keeps an operation that carries the mark itself as written, with each entry', async () => {
    const content: Content = {
      [JSON_TYPE]: { schema: cats('A cat or a bird.') },
      [PLUS_JSON_TYPE]: { schema: {} },
      [FORM_TYPE]: { schema: dogs('A dog or a bird.') },
    };
    const input = await parse(petsDoc({ openapi, content, operation: MARK }));
    const { spec } = narrow(input);
    expect(opOf(spec)).toBe(opOf(input));
    expect(opOf(spec).requestBodyDescription).toBe('A cat or a bird.');
  });

  it('keeps an operation of which the parser reads no media type without the three fields', async () => {
    const content: Content = { [XML_TYPE]: { schema: dogs('The dog as XML.') }, 'text/csv': { schema: cats('Rows.') } };
    const requestBody = { description: 'The pet to add.' };
    const kept = opOf(narrow(await parse(petsDoc({ openapi, content, requestBody }))).spec);
    expect(fields(kept)).toEqual({
      requestBody: '(none)',
      requestBodyEncoding: undefined,
      requestBodyContentType: undefined,
      requestBodyDescription: 'The pet to add.',
    });
    expect(kept.requestBodyContentTypes).toEqual([XML_TYPE]);
  });

  it('expands the text of an entry as it expands the text of the operation, so the two stay equal', async () => {
    // `generate`, `resolve` and `verify` expand relative doc links before the run.
    const content: Content = {
      [JSON_TYPE]: { schema: cats('A cat or a bird. See [cats](/reference/cats).') },
      [FORM_TYPE]: { schema: dogs('A dog or a bird. See [dogs](/reference/dogs).') },
    };
    const expanded = async (written: Content) =>
      narrow(expandDocUrls(await parse(petsDoc({ openapi, content: written })), 'https://example.com/docs'));
    const surface = await expanded(content);
    expect(opOf(surface.spec).requestBodyDescription).toBe(
      'A dog or a bird. See [dogs](https://example.com/docs/reference/dogs).',
    );
    expect(surface).toEqual(await expanded(without(content, [JSON_TYPE])));
    expect(JSON.stringify(surface)).toBe(JSON.stringify(await expanded(without(content, [JSON_TYPE]))));
  });
});

// ---------------------------------------------------------------------------
// An IR built by hand
// ---------------------------------------------------------------------------

describe('#f10: an IR built by hand', () => {
  const model = (name: string): TypeRef => ({ kind: 'model', name });
  const UNKNOWN: TypeRef = { kind: 'primitive', type: 'unknown' };
  const catOrBird: TypeRef = { kind: 'union', variants: [model('Cat'), model('Bird')] };
  const dogOrBird: TypeRef = { kind: 'union', variants: [model('Dog'), model('Bird')] };

  /** `POST /pets` with the JSON body `catOrBird` as `requestBody`, and `others` after it. */
  function specOf(first: Partial<RequestBodyContent>, others: RequestBodyContent[], text?: string): ApiSpec {
    const contents: RequestBodyContent[] = [{ contentType: JSON_TYPE, type: catOrBird, ...first }, ...others];
    const operation: Operation = {
      name: 'createPet',
      httpMethod: 'post',
      path: '/pets',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      requestBody: catOrBird,
      requestBodyEncoding: 'json',
      requestBodyContentType: JSON_TYPE,
      requestBodyRequired: false,
      ...(text !== undefined && { requestBodyDescription: text }),
      requestBodyContentTypes: contents.map((c) => c.contentType),
      requestBodyContents: contents,
      response: UNKNOWN,
      errors: [],
      injectIdempotencyKey: false,
    };
    const fieldsOf = (kind: string) => [
      { name: 'kind', type: { kind: 'literal', value: kind } as TypeRef, required: true },
    ];
    return {
      name: 'Pets',
      version: '1',
      baseUrl: '',
      services: [{ name: 'Pets', operations: [operation] }],
      models: [
        { name: 'Bird', fields: fieldsOf('bird') },
        { name: 'Cat', fields: fieldsOf('cat') },
        { name: 'Dog', fields: fieldsOf('dog'), extensions: { 'x-public-client': true } },
      ],
      enums: [],
      sdk: defaultSdkBehavior(),
    };
  }

  it('keeps the text of the operation when no entry has a text: the IR does not say where the text comes from', () => {
    const input = specOf({}, [{ contentType: FORM_TYPE, type: dogOrBird }], 'A cat or a bird.');
    const kept = opOf(narrow(input).spec);
    expect(fields(kept)).toEqual({ ...FORM_DOG, requestBodyDescription: 'A cat or a bird.' });
  });

  it('keeps the text of the operation when it is not the text of the dropped entry', () => {
    const others = [{ contentType: FORM_TYPE, type: dogOrBird, description: 'A dog or a bird.' }];
    const input = specOf({ description: 'A cat or a bird.' }, others, 'The pet to add.');
    expect(fields(opOf(narrow(input).spec)).requestBodyDescription).toBe('The pet to add.');
  });

  it('moves the text when the operation has the text of the dropped entry', () => {
    const others = [{ contentType: FORM_TYPE, type: dogOrBird, description: 'A dog or a bird.' }];
    const input = specOf({ description: 'A cat or a bird.' }, others, 'A cat or a bird.');
    expect(fields(opOf(narrow(input).spec))).toEqual({ ...FORM_DOG, requestBodyDescription: 'A dog or a bird.' });
    const noText = specOf(
      { description: 'A cat or a bird.' },
      [{ contentType: FORM_TYPE, type: dogOrBird }],
      'A cat or a bird.',
    );
    const kept = opOf(narrow(noText).spec);
    expect(fields(kept)).toEqual({ ...FORM_DOG, requestBodyDescription: undefined });
    expect('requestBodyDescription' in kept).toBe(false);
  });

  it('gives the operation the text of the entry that stays when the two had no text', () => {
    const input = specOf({}, [{ contentType: FORM_TYPE, type: dogOrBird, description: 'A dog or a bird.' }]);
    expect(fields(opOf(narrow(input).spec))).toEqual({ ...FORM_DOG, requestBodyDescription: 'A dog or a bird.' });
  });

  it('reads an entry of type unknown without the flag as an entry without a schema', () => {
    const others = [
      { contentType: PLUS_JSON_TYPE, type: UNKNOWN },
      { contentType: FORM_TYPE, type: dogOrBird },
    ];
    const kept = opOf(narrow(specOf({}, others)).spec);
    expect(fields(kept)).toEqual({ ...FORM_DOG, requestBodyDescription: undefined });
    expect(kept.requestBodyContentTypes).toEqual([PLUS_JSON_TYPE, FORM_TYPE]);
  });

  it('reads an entry of type unknown with the flag as an entry with a schema', () => {
    const others: RequestBodyContent[] = [
      { contentType: PLUS_JSON_TYPE, type: UNKNOWN, untypedSchema: true },
      { contentType: FORM_TYPE, type: dogOrBird },
    ];
    const kept = opOf(narrow(specOf({}, others)).spec);
    expect(fields(kept)).toEqual({
      requestBody: 'unknown',
      requestBodyEncoding: 'json',
      requestBodyContentType: PLUS_JSON_TYPE,
      requestBodyDescription: undefined,
    });
    // The entry keeps its flag on the surface, so a second run reads it in the same way.
    expect(kept.requestBodyContents?.[0]).toEqual(others[0]);
  });
});
