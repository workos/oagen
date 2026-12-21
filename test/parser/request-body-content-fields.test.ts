import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import type { ApiSpec, Callback, Operation, RequestBodyContent, TypeRef, Webhook } from '../../src/ir/types.js';

/**
 * Follow-up F10 (of #814): an entry of `requestBodyContents` had a media
 * type and a type, and nothing else. The doc text of a request body was on
 * the operation only, read from the media type that `requestBody` comes
 * from. And an entry without a schema had the type `unknown`, as an entry
 * whose schema says nothing (`{}`).
 *
 * Each entry now has two more optional fields:
 *
 * - `description`: the value that `requestBodyDescription` has for a
 *   document that declares this media type alone.
 * - `untypedSchema`: `true` when the entry declares a schema and its type is
 *   `unknown`.
 *
 * An entry of a body without text, with a schema that gives a type, has the
 * two keys of before.
 */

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
const CSV_TYPE = 'text/csv';
const RANGE_TYPE = 'application/*+json';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-f10-parser-'));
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

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const DONE = { 204: { description: 'Done' } };
const PET = {
  type: 'object',
  description: 'A pet in the shelter.',
  properties: {
    name: { type: 'string' },
    // Properties that a body can point at (`#/components/schemas/Pet/properties/<name>`).
    anything: {},
    described: { description: 'Any value of a pet.' },
    owner: { type: 'object', properties: { id: { type: 'string' } } },
  },
};
/** A component whose schema says nothing. */
const ANYTHING = {};

/** One Media Type Object for each key. */
type Content = Record<string, Record<string, unknown>>;

interface Doc {
  openapi: string;
  /** The Request Body Object of `POST /pets`, or a `$ref` to one. */
  requestBody: unknown;
  webhooks?: Record<string, unknown>;
  callbacks?: Record<string, unknown>;
  requestBodies?: Record<string, unknown>;
  pathItems?: Record<string, unknown>;
}

function document({ openapi, requestBody, webhooks, callbacks, requestBodies, pathItems }: Doc) {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody,
          responses: DONE,
          ...(callbacks && { callbacks }),
        },
      },
    },
    ...(webhooks && { webhooks }),
    components: {
      schemas: { Pet: PET, Anything: ANYTHING },
      ...(requestBodies && { requestBodies }),
      ...(pathItems && { pathItems }),
    },
  };
}

const operationOf = (spec: ApiSpec): Operation => spec.services[0].operations[0];
const entriesOf = (node: Operation | Webhook | Callback): RequestBodyContent[] => node.requestBodyContents ?? [];
/** `media type → description`, with `undefined` for an entry that has no `description` key. */
const texts = (node: Operation | Webhook | Callback): Record<string, string | undefined> =>
  Object.fromEntries(entriesOf(node).map((entry) => [entry.contentType, entry.description]));
/** The media types whose entry has `untypedSchema`. Checks on the way that the flag is `true` or absent. */
function untyped(node: Operation | Webhook | Callback): string[] {
  for (const entry of entriesOf(node)) {
    if ('untypedSchema' in entry) expect(entry.untypedSchema).toBe(true);
  }
  return entriesOf(node)
    .filter((entry) => entry.untypedSchema)
    .map((entry) => entry.contentType);
}
/** The `requestBodyDescription` of the document that declares `mediaType` alone, with the same Request Body Object. */
async function textAlone(openapi: string, requestBody: { content: Content }, mediaType: string) {
  const alone = { ...requestBody, content: { [mediaType]: requestBody.content[mediaType] } };
  return operationOf(await parse(document({ openapi, requestBody: alone }))).requestBodyDescription;
}

const UNKNOWN = { kind: 'primitive', type: 'unknown' } as const;

// ---------------------------------------------------------------------------
// description
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#f10: the description of each request body media type, OpenAPI %s', (openapi) => {
  const twoTexts: Content = {
    [JSON_TYPE]: { schema: { description: 'A cat or a bird.', oneOf: [schemaRef('Pet'), { type: 'string' }] } },
    [FORM_TYPE]: { schema: { description: 'A dog or a bird.', oneOf: [schemaRef('Pet'), { type: 'integer' }] } },
  };

  it('gives each entry the text of its own schema when the Request Body Object has no description', async () => {
    const op = operationOf(await parse(document({ openapi, requestBody: { content: twoTexts } })));
    expect(texts(op)).toEqual({ [JSON_TYPE]: 'A cat or a bird.', [FORM_TYPE]: 'A dog or a bird.' });
    // The entry that `requestBody` is read from has the text of the operation.
    expect(op.requestBodyDescription).toBe('A cat or a bird.');
    expect(entriesOf(op)[0].type).toBe(op.requestBody);
  });

  it('gives each entry the text of the Request Body Object when it has one', async () => {
    const requestBody = { description: 'The pet to add.', content: twoTexts };
    const op = operationOf(await parse(document({ openapi, requestBody })));
    expect(texts(op)).toEqual({ [JSON_TYPE]: 'The pet to add.', [FORM_TYPE]: 'The pet to add.' });
    expect(op.requestBodyDescription).toBe('The pet to add.');
  });

  it('reads the text of a schema when the description of the Request Body Object has only white space', async () => {
    const requestBody = { description: ' \n ', content: twoTexts };
    const op = operationOf(await parse(document({ openapi, requestBody })));
    expect(texts(op)).toEqual({ [JSON_TYPE]: 'A cat or a bird.', [FORM_TYPE]: 'A dog or a bird.' });
  });

  it('keeps the order and the text of each entry when the media types change places', async () => {
    const content = { [FORM_TYPE]: twoTexts[FORM_TYPE], [JSON_TYPE]: twoTexts[JSON_TYPE] };
    const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
    expect(entriesOf(op).map((entry) => [entry.contentType, entry.description])).toEqual([
      [FORM_TYPE, 'A dog or a bird.'],
      [JSON_TYPE, 'A cat or a bird.'],
    ]);
    expect(op.requestBodyDescription).toBe('A cat or a bird.');
  });

  // Each schema below is under its own media type in one body. The parser reads each of these
  // media types as `requestBody` when the body declares it alone.
  const readShapes: Array<{ name: string; mediaType: string; schema: unknown; text: string | undefined }> = [
    {
      name: 'a description beside a $ref',
      mediaType: JSON_TYPE,
      schema: { ...schemaRef('Pet'), description: 'The pet (JSON).' },
      text: 'The pet (JSON).',
    },
    {
      name: 'a bare $ref: the text of the component stays on its model',
      mediaType: PLUS_JSON_TYPE,
      schema: schemaRef('Pet'),
      text: undefined,
    },
    {
      name: 'a nullable wrapper: the text of the wrapper',
      mediaType: MULTIPART_TYPE,
      schema: { description: 'A pet or nothing.', oneOf: [schemaRef('Pet'), { type: 'null' }] },
      text: 'A pet or nothing.',
    },
    {
      name: 'an allOf with one member: the text of the member',
      mediaType: FORM_TYPE,
      schema: {
        allOf: [{ type: 'object', description: 'The fields of a pet.', properties: { name: { type: 'string' } } }],
      },
      text: 'The fields of a pet.',
    },
    {
      name: 'a binary body with a schema',
      mediaType: OCTET_TYPE,
      schema: { type: 'string', format: 'binary', description: 'The picture of the pet.' },
      text: 'The picture of the pet.',
    },
    {
      name: 'a text body with a schema',
      mediaType: TEXT_TYPE,
      schema: { type: 'string', description: 'The name of the pet.' },
      text: 'The name of the pet.',
    },
  ];
  const readContent: Content = Object.fromEntries(readShapes.map(({ mediaType, schema }) => [mediaType, { schema }]));

  it('reads the text of each schema by the rule of requestBodyDescription', async () => {
    const op = operationOf(await parse(document({ openapi, requestBody: { content: readContent } })));
    expect(texts(op)).toEqual(Object.fromEntries(readShapes.map(({ mediaType, text }) => [mediaType, text])));
  });

  it.each(readShapes)('gives the entry of $name the text of the document that declares it alone', async (shape) => {
    for (const own of [{}, { description: 'The pet to add.' }]) {
      const requestBody = { ...own, content: readContent };
      const op = operationOf(await parse(document({ openapi, requestBody })));
      const entry = entriesOf(op).find((e) => e.contentType === shape.mediaType)!;
      expect(entry.description).toBe(await textAlone(openapi, requestBody, shape.mediaType));
      expect(entry.description).toBe('description' in own ? own.description : shape.text);
    }
  });

  // The parser does not read these media types as `requestBody`, so it does not read the text of
  // their schema. `requestBodyDescription` of a body with only such a media type is the text of
  // the Request Body Object.
  const unread: Content = {
    [XML_TYPE]: { schema: { type: 'string', description: 'The pet as XML.' } },
    [CSV_TYPE]: { schema: { type: 'string', description: 'The pet as a row.' } },
    [RANGE_TYPE]: { schema: { type: 'string', description: 'The pet as some JSON.' } },
    [PLUS_JSON_TYPE]: {},
  };

  it('gives an entry that the parser does not read the text of the Request Body Object only', async () => {
    const none = operationOf(await parse(document({ openapi, requestBody: { content: unread } })));
    expect(none.requestBody).toBeUndefined();
    expect(none.requestBodyDescription).toBeUndefined();
    for (const entry of entriesOf(none)) expect(Object.keys(entry)).toEqual(['contentType', 'type']);

    const requestBody = { description: 'The pet to add.', content: unread };
    const own = operationOf(await parse(document({ openapi, requestBody })));
    expect(own.requestBodyDescription).toBe('The pet to add.');
    expect(Object.values(texts(own))).toEqual(Array(4).fill('The pet to add.'));
    for (const mediaType of Object.keys(unread)) {
      expect(await textAlone(openapi, { content: unread }, mediaType)).toBeUndefined();
      expect(await textAlone(openapi, requestBody, mediaType)).toBe('The pet to add.');
    }
  });

  it('gives such an entry no text beside an entry that the parser reads', async () => {
    const content = { [JSON_TYPE]: twoTexts[JSON_TYPE], ...unread };
    const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
    expect(op.requestBodyDescription).toBe('A cat or a bird.');
    expect(texts(op)).toEqual({
      [JSON_TYPE]: 'A cat or a bird.',
      [XML_TYPE]: undefined,
      [CSV_TYPE]: undefined,
      [RANGE_TYPE]: undefined,
      [PLUS_JSON_TYPE]: undefined,
    });
  });

  it('gives a binary or text entry without a schema the text of the Request Body Object only', async () => {
    const content = { [OCTET_TYPE]: {}, [TEXT_TYPE]: {} };
    const none = operationOf(await parse(document({ openapi, requestBody: { content } })));
    expect(texts(none)).toEqual({ [OCTET_TYPE]: undefined, [TEXT_TYPE]: undefined });
    const own = operationOf(await parse(document({ openapi, requestBody: { description: 'The file.', content } })));
    expect(texts(own)).toEqual({ [OCTET_TYPE]: 'The file.', [TEXT_TYPE]: 'The file.' });
  });

  it('keeps the two keys of before on each entry of a body without text', async () => {
    const content = {
      [JSON_TYPE]: { schema: schemaRef('Pet') },
      [FORM_TYPE]: { schema: { type: 'object', properties: { name: { type: 'string' } } } },
      [CSV_TYPE]: { schema: { type: 'string' } },
      [OCTET_TYPE]: {},
      [XML_TYPE]: {},
    };
    const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
    expect(entriesOf(op)).toEqual([
      { contentType: JSON_TYPE, type: { kind: 'model', name: 'Pet' } },
      { contentType: FORM_TYPE, type: { kind: 'model', name: 'CreatePetApplicationXWwwFormUrlencodedRequest' } },
      { contentType: CSV_TYPE, type: { kind: 'primitive', type: 'string' } },
      { contentType: OCTET_TYPE, type: { kind: 'primitive', type: 'string', format: 'binary' } },
      { contentType: XML_TYPE, type: UNKNOWN },
    ]);
    for (const entry of entriesOf(op)) expect(Object.keys(entry)).toEqual(['contentType', 'type']);
  });

  it('gives the entries of a body under components/requestBodies the text of that body', async () => {
    const requestBodies = {
      PetBody: {
        description: 'The shared body.',
        content: {
          [JSON_TYPE]: { schema: schemaRef('Pet') },
          [CSV_TYPE]: { schema: { type: 'string', description: 'Rows.' } },
        },
      },
    };
    const requestBody = { $ref: '#/components/requestBodies/PetBody', description: 'Beside the reference.' };
    const op = operationOf(await parse(document({ openapi, requestBody, requestBodies })));
    // A description beside a Reference Object wins in OAS 3.1 and is ignored in OAS 3.0.
    const expected = openapi === '3.1.0' ? 'Beside the reference.' : 'The shared body.';
    expect(op.requestBodyDescription).toBe(expected);
    expect(texts(op)).toEqual({ [JSON_TYPE]: expected, [CSV_TYPE]: expected });
  });

  it('gives each entry of a callback payload the same two fields', async () => {
    const callbacks = {
      onAdopted: {
        '{$request.body#/url}': {
          post: {
            requestBody: {
              content: {
                [JSON_TYPE]: {
                  schema: { type: 'object', description: 'The adoption.', properties: { id: { type: 'string' } } },
                },
                [PLUS_JSON_TYPE]: { schema: {} },
                [TEXT_TYPE]: { schema: { type: 'string', description: 'The adoption as text.' } },
                [XML_TYPE]: { schema: { type: 'string', description: 'The adoption as XML.' } },
              },
            },
            responses: { 200: { description: 'ok' } },
          },
        },
      },
    };
    const requestBody = { content: { [JSON_TYPE]: { schema: schemaRef('Pet') } } };
    const callback = operationOf(await parse(document({ openapi, requestBody, callbacks }))).callbacks![0];
    expect(callback.requestBodyDescription).toBe('The adoption.');
    expect(texts(callback)).toEqual({
      [JSON_TYPE]: 'The adoption.',
      [PLUS_JSON_TYPE]: undefined,
      [TEXT_TYPE]: 'The adoption as text.',
      [XML_TYPE]: undefined,
    });
    expect(untyped(callback)).toEqual([PLUS_JSON_TYPE]);
    expect(entriesOf(callback)[0].type).toBe(callback.requestBody);
  });
});

describe('#f10: the two fields on the payload of a webhook', () => {
  const webhook = (requestBody: unknown) => ({
    petAdopted: { post: { operationId: 'petAdopted', requestBody, responses: { 200: { description: 'ok' } } } },
  });
  const requestBody = { content: { [JSON_TYPE]: { schema: schemaRef('Pet') } } };
  const payload: Content = {
    [JSON_TYPE]: { schema: { type: 'object', description: 'The adoption.', properties: { id: { type: 'string' } } } },
    [PLUS_JSON_TYPE]: { schema: {} },
    [CSV_TYPE]: { schema: { type: 'string', description: 'The adoption as a row.' } },
    [OCTET_TYPE]: {},
    [XML_TYPE]: {},
  };

  it('gives each entry the text that the webhook has when the payload declares that media type alone', async () => {
    const spec = await parse(document({ openapi: '3.1.0', requestBody, webhooks: webhook({ content: payload }) }));
    const hook = spec.webhooks![0];
    expect(hook.requestBodyDescription).toBe('The adoption.');
    expect(texts(hook)).toEqual({
      [JSON_TYPE]: 'The adoption.',
      [PLUS_JSON_TYPE]: undefined,
      [CSV_TYPE]: undefined,
      [OCTET_TYPE]: undefined,
      [XML_TYPE]: undefined,
    });
    for (const mediaType of Object.keys(payload)) {
      const alone = webhook({ content: { [mediaType]: payload[mediaType] } });
      const hookAlone = (await parse(document({ openapi: '3.1.0', requestBody, webhooks: alone }))).webhooks![0];
      expect(texts(hook)[mediaType]).toBe(hookAlone.requestBodyDescription);
      expect(entriesOf(hook).find((e) => e.contentType === mediaType)).toEqual(entriesOf(hookAlone)[0]);
    }
  });

  it('gives each entry the text of the Request Body Object of the webhook when it has one', async () => {
    const described = webhook({ description: 'What the shelter sends.', content: payload });
    const hook = (await parse(document({ openapi: '3.1.0', requestBody, webhooks: described }))).webhooks![0];
    expect(hook.requestBodyDescription).toBe('What the shelter sends.');
    expect(Object.values(texts(hook))).toEqual(Array(5).fill('What the shelter sends.'));
  });

  it('marks the entry whose schema gives no type, and no other entry', async () => {
    const spec = await parse(document({ openapi: '3.1.0', requestBody, webhooks: webhook({ content: payload }) }));
    const hook = spec.webhooks![0];
    expect(untyped(hook)).toEqual([PLUS_JSON_TYPE]);
    expect(entriesOf(hook).map((entry) => Object.keys(entry))).toEqual([
      ['contentType', 'type', 'description'],
      ['contentType', 'type', 'untypedSchema'],
      ['contentType', 'type'],
      ['contentType', 'type'],
      ['contentType', 'type'],
    ]);
  });

  it('marks the entry that the payload is read from when its schema gives no type', async () => {
    const empty = webhook({ content: { [JSON_TYPE]: { schema: {} }, [XML_TYPE]: { schema: {} }, [CSV_TYPE]: {} } });
    const hook = (await parse(document({ openapi: '3.1.0', requestBody, webhooks: empty }))).webhooks![0];
    expect(hook.requestBody).toEqual(UNKNOWN);
    expect(entriesOf(hook)[0].type).toBe(hook.requestBody);
    expect(untyped(hook)).toEqual([JSON_TYPE, XML_TYPE]);
  });

  it('gives the two webhooks of one shared path item the same entries, with each key in its place', async () => {
    // The two keys reach one operation object, so the parser mints the payload one time and
    // gives the second webhook a copy of each entry.
    const shared = {
      operationId: 'petMoved',
      requestBody: { description: 'The move.', content: payload },
      responses: DONE,
    };
    const moved = { $ref: '#/components/pathItems/PetMoved' };
    const webhooks = { petAdopted: moved, petReturned: moved };
    const spec = await parse(
      document({ openapi: '3.1.0', requestBody, webhooks, pathItems: { PetMoved: { post: shared } } }),
    );
    const [first, second] = spec.webhooks!;
    const own = ({ contentType, description, untypedSchema }: RequestBodyContent) => ({
      contentType,
      description,
      untypedSchema,
    });
    expect(entriesOf(second).map(own)).toEqual(entriesOf(first).map(own));
    expect(entriesOf(second)[0]).not.toBe(entriesOf(first)[0]);
    expect(untyped(second)).toEqual([PLUS_JSON_TYPE]);
    expect(Object.values(texts(second))).toEqual(Array(5).fill('The move.'));
    expect(entriesOf(second)[0].type).toBe(second.requestBody);
    for (const hook of [first, second]) {
      expect(entriesOf(hook).map((entry) => Object.keys(entry))).toEqual([
        ['contentType', 'type', 'description'],
        ['contentType', 'type', 'description', 'untypedSchema'],
        ['contentType', 'type', 'description'],
        ['contentType', 'type', 'description'],
        ['contentType', 'type', 'description'],
      ]);
    }
  });
});

// ---------------------------------------------------------------------------
// untypedSchema
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f10: untypedSchema of each request body media type, OpenAPI %s', (openapi) => {
  const ALL = [
    JSON_TYPE,
    PLUS_JSON_TYPE,
    MULTIPART_TYPE,
    FORM_TYPE,
    OCTET_TYPE,
    TEXT_TYPE,
    XML_TYPE,
    CSV_TYPE,
    RANGE_TYPE,
  ];
  const each = (media: Record<string, unknown>): Content =>
    Object.fromEntries(ALL.map((mediaType) => [mediaType, media]));

  it('marks each entry whose schema says nothing, under each media type', async () => {
    const op = operationOf(await parse(document({ openapi, requestBody: { content: each({ schema: {} }) } })));
    expect(untyped(op)).toEqual(ALL);
    for (const entry of entriesOf(op)) expect(entry.type).toEqual(UNKNOWN);
    // The parser reads the JSON entry: it declares a schema.
    expect(op.requestBody).toEqual(UNKNOWN);
    expect(op.requestBodyEncoding).toBe('json');
    expect(entriesOf(op)[0].type).toBe(op.requestBody);
  });

  it('does not mark an entry without a schema', async () => {
    const op = operationOf(await parse(document({ openapi, requestBody: { content: each({}) } })));
    expect(untyped(op)).toEqual([]);
    for (const entry of entriesOf(op)) expect(Object.keys(entry)).toEqual(['contentType', 'type']);
    // No JSON entry and no form entry declares a schema, so the parser reads the binary entry.
    expect(op.requestBodyEncoding).toBe('binary');
    expect(entriesOf(op).map((entry) => (entry.type.kind === 'primitive' ? entry.type.type : entry.type.kind))).toEqual(
      ['unknown', 'unknown', 'unknown', 'unknown', 'string', 'string', 'unknown', 'unknown', 'unknown'],
    );
  });

  it('does not mark an entry whose schema gives a type', async () => {
    const content = {
      [JSON_TYPE]: { schema: schemaRef('Pet') },
      [PLUS_JSON_TYPE]: { schema: { type: 'object', properties: { name: { type: 'string' } } } },
      [MULTIPART_TYPE]: { schema: { oneOf: [schemaRef('Pet'), { type: 'string' }] } },
      [FORM_TYPE]: { schema: { oneOf: [] } },
      [OCTET_TYPE]: { schema: { type: 'string', format: 'binary' } },
      [TEXT_TYPE]: { schema: { type: 'string' } },
      [XML_TYPE]: { schema: { type: 'array', items: {} } },
      [CSV_TYPE]: { schema: { type: 'object', additionalProperties: true } },
    };
    const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
    // #g25: an empty `oneOf` gives no type. The form entry is `unknown` now, so it has the mark.
    // Before, it was a union of no variant.
    expect(untyped(op)).toEqual([FORM_TYPE]);
    for (const entry of entriesOf(op)) {
      if (entry.contentType === FORM_TYPE) expect(entry.type).toEqual(UNKNOWN);
      else expect(entry.type).not.toEqual(UNKNOWN);
    }
  });

  // Each of these is under a `+json` media type of its own, beside a typed JSON body. So each is
  // an entry that the parser types after the operations (a deferred site).
  const shapes: Array<{ name: string; schema: unknown; marked: boolean; expected?: TypeRef }> = [
    { name: 'the schema {}', schema: {}, marked: true },
    { name: 'a schema with a description only', schema: { description: 'Any value.' }, marked: true },
    { name: 'a schema with a type that the parser does not know', schema: { type: 'frob' }, marked: true },
    {
      name: 'a schema with `not` only',
      schema: { not: { type: 'string' } },
      marked: true,
      expected: { ...UNKNOWN, constraints: { not: { type: 'string' } } },
    },
    { name: 'the boolean schema true', schema: true, marked: true },
    { name: 'the boolean schema false: the parser reads it as no schema', schema: false, marked: false },
    { name: 'the schema null: the parser reads it as no schema', schema: null, marked: false },
  ];

  it.each(shapes)('reads $name outside the entry of requestBody', async ({ schema, marked, expected = UNKNOWN }) => {
    const content = { [JSON_TYPE]: { schema: schemaRef('Pet') }, [PLUS_JSON_TYPE]: { schema } };
    const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
    expect(entriesOf(op)[1].type).toEqual(expected);
    expect(untyped(op)).toEqual(marked ? [PLUS_JSON_TYPE] : []);
  });

  it.each(shapes)(
    'reads $name as the only media type: the flag says if the parser reads the entry',
    async ({ schema, marked, expected = UNKNOWN }) => {
      const content = { [PLUS_JSON_TYPE]: { schema } };
      const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
      expect(untyped(op)).toEqual(marked ? [PLUS_JSON_TYPE] : []);
      // A JSON entry is `requestBody` when it declares a schema, and only then.
      expect(op.requestBody).toEqual(marked ? expected : undefined);
      expect(op.requestBodyEncoding).toBe(marked ? 'json' : undefined);
    },
  );

  it('gives the flag to the text of a schema that says nothing more', async () => {
    const content = {
      [JSON_TYPE]: { schema: schemaRef('Pet') },
      [PLUS_JSON_TYPE]: { schema: { description: 'Any JSON value.' } },
      [TEXT_TYPE]: { schema: { description: 'Any text.' } },
    };
    const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
    expect(entriesOf(op)).toEqual([
      { contentType: JSON_TYPE, type: { kind: 'model', name: 'Pet' } },
      { contentType: PLUS_JSON_TYPE, type: UNKNOWN, description: 'Any JSON value.', untypedSchema: true },
      { contentType: TEXT_TYPE, type: UNKNOWN, description: 'Any text.', untypedSchema: true },
    ]);
    expect(entriesOf(op).map((entry) => Object.keys(entry))).toEqual([
      ['contentType', 'type'],
      ['contentType', 'type', 'description', 'untypedSchema'],
      ['contentType', 'type', 'description', 'untypedSchema'],
    ]);
  });

  it('gives two operations with one body under components/requestBodies the same entries', async () => {
    const requestBodies = {
      PetBody: {
        content: { [JSON_TYPE]: { schema: schemaRef('Pet') }, [PLUS_JSON_TYPE]: { schema: {} }, [XML_TYPE]: {} },
      },
    };
    const body = { $ref: '#/components/requestBodies/PetBody' };
    const doc = document({ openapi, requestBody: body, requestBodies });
    Object.assign(doc.paths, {
      '/pets/{id}': { put: { operationId: 'replacePet', tags: ['Pets'], requestBody: body, responses: DONE } },
    });
    const [create, replace] = (await parse(doc)).services[0].operations;
    expect(untyped(create)).toEqual([PLUS_JSON_TYPE]);
    expect(entriesOf(replace)).toEqual(entriesOf(create));
    expect(entriesOf(replace)[1]).not.toBe(entriesOf(create)[1]);
  });
});

// ---------------------------------------------------------------------------
// A body whose type is not known when the entry is built
// ---------------------------------------------------------------------------

/**
 * A `$ref` that is a pointer into a component (`#/components/schemas/Pet/properties/anything`)
 * is a pending reference until `resolveSchemaPointers` settles it, after each operation, webhook
 * and callback is read. The review of this follow-up found that the flag was decided before that
 * pass: a body written as a pointer to `{}` had the type `unknown` and no flag.
 */
describe.each(VERSIONS)(
  '#f10: untypedSchema of a body written as a pointer into a component, OpenAPI %s',
  (openapi) => {
    const pointer = (property: string) => ({ schema: { $ref: `#/components/schemas/Pet/properties/${property}` } });
    const ANY = pointer('anything');

    it('marks the entry of requestBody when the pointer names a schema that says nothing', async () => {
      const op = operationOf(await parse(document({ openapi, requestBody: { content: { [JSON_TYPE]: ANY } } })));
      // The parser reads the entry: it declares a schema.
      expect(op.requestBody).toEqual(UNKNOWN);
      expect(op.requestBodyEncoding).toBe('json');
      expect(entriesOf(op)).toEqual([{ contentType: JSON_TYPE, type: UNKNOWN, untypedSchema: true }]);
      expect(entriesOf(op)[0].type).toBe(op.requestBody);
    });

    it('marks each entry outside requestBody by the type that its pointer settles to', async () => {
      const content = {
        [JSON_TYPE]: { schema: schemaRef('Pet') },
        'application/a+json': ANY,
        'application/b+json': pointer('name'),
        'application/c+json': pointer('described'),
        'application/d+json': pointer('owner'),
        'application/e+json': { schema: { ...ANY.schema, description: 'Beside the pointer.' } },
        [FORM_TYPE]: ANY,
        [XML_TYPE]: ANY,
        [TEXT_TYPE]: ANY,
      };
      const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
      expect(entriesOf(op)).toEqual([
        { contentType: JSON_TYPE, type: { kind: 'model', name: 'Pet' } },
        { contentType: 'application/a+json', type: UNKNOWN, untypedSchema: true },
        { contentType: 'application/b+json', type: { kind: 'primitive', type: 'string' } },
        { contentType: 'application/c+json', type: UNKNOWN, untypedSchema: true },
        { contentType: 'application/d+json', type: { kind: 'model', name: 'PetOwner' } },
        { contentType: 'application/e+json', type: UNKNOWN, description: 'Beside the pointer.', untypedSchema: true },
        { contentType: FORM_TYPE, type: UNKNOWN, untypedSchema: true },
        { contentType: XML_TYPE, type: UNKNOWN, untypedSchema: true },
        { contentType: TEXT_TYPE, type: UNKNOWN, untypedSchema: true },
      ]);
      expect(untyped(op)).toEqual([
        'application/a+json',
        'application/c+json',
        'application/e+json',
        FORM_TYPE,
        XML_TYPE,
        TEXT_TYPE,
      ]);
    });

    it('marks an entry whose pointer names no schema: the entry declares a schema, and the parser reads it', async () => {
      for (const target of ['#/components/schemas/Pet/properties', '#/info/title']) {
        const content = { [PLUS_JSON_TYPE]: { schema: { $ref: target } }, [FORM_TYPE]: { schema: schemaRef('Pet') } };
        const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
        expect(entriesOf(op)[0], target).toEqual({ contentType: PLUS_JSON_TYPE, type: UNKNOWN, untypedSchema: true });
        expect(op.requestBodyContentType, target).toBe(PLUS_JSON_TYPE);
        expect(entriesOf(op)[0].type, target).toBe(op.requestBody);
      }
    });

    it('reads the pointer under a wrapper by the type that the wrapper settles to', async () => {
      const nullable =
        openapi === '3.0.3' ? { nullable: true, allOf: [ANY.schema] } : { oneOf: [ANY.schema, { type: 'null' }] };
      const content = {
        [JSON_TYPE]: { schema: schemaRef('Pet') },
        'application/a+json': { schema: nullable },
        'application/b+json': { schema: { allOf: [ANY.schema] } },
        'application/c+json': { schema: { type: 'array', items: ANY.schema } },
      };
      const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
      const [, wrapped, member, items] = entriesOf(op);
      // OAS 3.1: `oneOf: [pointer, null]` is `nullable<unknown>`, a type that says that the entry
      // declares a schema. OAS 3.0: `nullable: true` beside the `allOf` leaves the type `unknown`.
      expect(wrapped).toEqual(
        openapi === '3.0.3'
          ? { contentType: 'application/a+json', type: UNKNOWN, untypedSchema: true }
          : { contentType: 'application/a+json', type: { kind: 'nullable', inner: UNKNOWN } },
      );
      expect(member).toEqual({ contentType: 'application/b+json', type: UNKNOWN, untypedSchema: true });
      expect(items).toEqual({ contentType: 'application/c+json', type: { kind: 'array', items: UNKNOWN } });
    });

    it('marks a $ref to a component that says nothing as it marks the schema {}', async () => {
      const content = {
        [PLUS_JSON_TYPE]: { schema: schemaRef('Anything') },
        [XML_TYPE]: { schema: schemaRef('Anything') },
      };
      const op = operationOf(await parse(document({ openapi, requestBody: { content } })));
      // The parser reads the `+json` entry: it declares a schema.
      expect(op.requestBody).toEqual(UNKNOWN);
      expect(op.requestBodyEncoding).toBe('json');
      expect(entriesOf(op)).toEqual([
        { contentType: PLUS_JSON_TYPE, type: UNKNOWN, untypedSchema: true },
        { contentType: XML_TYPE, type: UNKNOWN, untypedSchema: true },
      ]);
    });

    it('marks the entries of a callback payload written as a pointer', async () => {
      const callbacks = {
        onAdopted: {
          '{$request.body#/url}': {
            post: {
              requestBody: { content: { [JSON_TYPE]: ANY, [PLUS_JSON_TYPE]: pointer('name'), [XML_TYPE]: ANY } },
              responses: { 200: { description: 'ok' } },
            },
          },
        },
      };
      const requestBody = { content: { [JSON_TYPE]: { schema: schemaRef('Pet') } } };
      const callback = operationOf(await parse(document({ openapi, requestBody, callbacks }))).callbacks![0];
      expect(callback.requestBody).toEqual(UNKNOWN);
      expect(entriesOf(callback)).toEqual([
        { contentType: JSON_TYPE, type: UNKNOWN, untypedSchema: true },
        { contentType: PLUS_JSON_TYPE, type: { kind: 'primitive', type: 'string' } },
        { contentType: XML_TYPE, type: UNKNOWN, untypedSchema: true },
      ]);
      expect(entriesOf(callback)[0].type).toBe(callback.requestBody);
    });

    it('marks the entries of a webhook payload written as a pointer, for each webhook of one path item', async () => {
      if (openapi === '3.0.3') return; // `webhooks` and `components/pathItems` are OpenAPI 3.1
      const moved = {
        post: {
          operationId: 'petMoved',
          requestBody: { content: { [JSON_TYPE]: ANY, [CSV_TYPE]: pointer('name'), [XML_TYPE]: ANY } },
          responses: DONE,
        },
      };
      const item = { $ref: '#/components/pathItems/PetMoved' };
      const requestBody = { content: { [JSON_TYPE]: { schema: schemaRef('Pet') } } };
      const spec = await parse(
        document({
          openapi,
          requestBody,
          webhooks: { petAdopted: item, petReturned: item },
          pathItems: { PetMoved: moved },
        }),
      );
      expect(spec.webhooks).toHaveLength(2);
      for (const hook of spec.webhooks!) {
        expect(hook.requestBody).toEqual(UNKNOWN);
        expect(entriesOf(hook)).toEqual([
          { contentType: JSON_TYPE, type: UNKNOWN, untypedSchema: true },
          { contentType: CSV_TYPE, type: { kind: 'primitive', type: 'string' } },
          { contentType: XML_TYPE, type: UNKNOWN, untypedSchema: true },
        ]);
        expect(entriesOf(hook)[0].type).toBe(hook.requestBody);
      }
    });
  },
);
