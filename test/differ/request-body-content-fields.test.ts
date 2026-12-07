import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffOperations } from '../../src/differ/operations.js';
import { diffWebhooks } from '../../src/differ/webhooks.js';
import { diffSpecs } from '../../src/differ/diff.js';
import type { ApiSpec, Operation, RequestBodyContent, TypeRef, Webhook } from '../../src/ir/types.js';

/**
 * Follow-up F10 (of #814): an entry of `requestBodyContents` has two more
 * fields, `description` and `untypedSchema`. The differ does not read them:
 *
 * - `description` is documentation, as `requestBodyDescription` is (#316).
 *   A change of the text is not a change of the report.
 * - `untypedSchema` says why the type of an entry is `unknown`. When the
 *   flag moves the media type that `requestBody` is read from, the report
 *   has that change through the fields of before (`requestBodyChanged`,
 *   `requestBodyEncodingChanged`). When it does not, the type is `unknown`
 *   in the two specs, and a caller sends the same bytes.
 */

const UNKNOWN: TypeRef = { kind: 'primitive', type: 'unknown' };
const PET: TypeRef = { kind: 'model', name: 'Pet' };
const JSON_TYPE = 'application/json';
const PLUS_JSON_TYPE = 'application/vnd.pet+json';
const XML_TYPE = 'application/xml';

const jsonEntry: RequestBodyContent = { contentType: JSON_TYPE, type: PET };

function operation(others: RequestBodyContent[], first: Partial<RequestBodyContent> = {}): Operation {
  const contents = [{ ...jsonEntry, ...first }, ...others];
  return {
    name: 'createPet',
    httpMethod: 'post',
    path: '/pets',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    requestBody: PET,
    requestBodyEncoding: 'json',
    requestBodyContentType: JSON_TYPE,
    requestBodyRequired: true,
    requestBodyContentTypes: contents.map((c) => c.contentType),
    requestBodyContents: contents,
    response: UNKNOWN,
    errors: [],
    injectIdempotencyKey: false,
  };
}

function webhook(others: RequestBodyContent[], first: Partial<RequestBodyContent> = {}): Webhook {
  const contents = [{ ...jsonEntry, ...first }, ...others];
  return {
    name: 'petAdopted',
    httpMethod: 'post',
    headerParams: [],
    queryParams: [],
    requestBody: PET,
    requestBodyEncoding: 'json',
    requestBodyContentType: JSON_TYPE,
    requestBodyContentTypes: contents.map((c) => c.contentType),
    requestBodyContents: contents,
    responses: [{ statusCode: 200 }],
  };
}

describe('#f10: the differ does not read the two new fields of an entry', () => {
  const xml = (more: Partial<RequestBodyContent> = {}): RequestBodyContent => ({
    contentType: XML_TYPE,
    type: UNKNOWN,
    ...more,
  });

  it('ignores a text that changes, appears or disappears on an entry of an operation', () => {
    const none = operation([xml()]);
    const first = operation([xml({ description: 'The pet as XML.' })], { description: 'The pet.' });
    const second = operation([xml({ description: 'The pet, as XML.' })], { description: 'The pet to add.' });
    expect(diffOperations('Pets', [first], [second])).toEqual([]);
    expect(diffOperations('Pets', [none], [first])).toEqual([]);
    expect(diffOperations('Pets', [first], [none])).toEqual([]);
  });

  it('ignores a text that changes, appears or disappears on an entry of a webhook', () => {
    const none = webhook([xml()]);
    const first = webhook([xml({ description: 'The adoption as XML.' })], { description: 'The adoption.' });
    const second = webhook([xml({ description: 'The adoption, as XML.' })], { description: 'An adoption.' });
    expect(diffWebhooks([first], [second])).toEqual([]);
    expect(diffWebhooks([none], [first])).toEqual([]);
    expect(diffWebhooks([first], [none])).toEqual([]);
  });

  it('ignores a flag that appears or disappears on an entry that is not the entry of requestBody', () => {
    const without = operation([xml()]);
    const withFlag = operation([xml({ untypedSchema: true })]);
    expect(diffOperations('Pets', [without], [withFlag])).toEqual([]);
    expect(diffOperations('Pets', [withFlag], [without])).toEqual([]);
    expect(diffWebhooks([webhook([xml()])], [webhook([xml({ untypedSchema: true })])])).toEqual([]);
    expect(diffWebhooks([webhook([xml({ untypedSchema: true })])], [webhook([xml()])])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Through the parser
// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-f10-differ-'));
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

const document = (openapi: string, requestBody: unknown) => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets': {
      post: { operationId: 'createPet', tags: ['Pets'], requestBody, responses: { 204: { description: 'Done' } } },
    },
  },
  components: { schemas: { Pet: { type: 'object', properties: { name: { type: 'string' } } } } },
});
const petRef = { $ref: '#/components/schemas/Pet' };
const NOTHING = { added: 0, removed: 0, modified: 0, breaking: 0, additive: 0, behaviorChanges: 0 };

describe.each(['3.0.3', '3.1.0'])('#f10: oagen diff and the two new fields, OpenAPI %s', (openapi) => {
  const diff = async (before: unknown, after: unknown) =>
    diffSpecs(await parse(document(openapi, before)), await parse(document(openapi, after)));

  it('reports nothing when only the text of a schema changes, in the entry of requestBody and in another entry', async () => {
    const body = (json: string, csv: string) => ({
      content: {
        [JSON_TYPE]: { schema: { ...petRef, description: json } },
        'text/plain': { schema: { type: 'string', description: csv } },
      },
    });
    const before = body('The pet.', 'The name of the pet.');
    const after = body('The pet to add.', 'The name of the pet to add.');
    // The texts are in the two IRs, and they differ.
    const entries = (await parse(document(openapi, after))).services[0].operations[0].requestBodyContents;
    expect(entries?.map((entry) => entry.description)).toEqual(['The pet to add.', 'The name of the pet to add.']);
    const report = await diff(before, after);
    expect(report.changes).toEqual([]);
    expect(report.summary).toEqual(NOTHING);
  });

  it('reports nothing when the text of the Request Body Object changes: each entry has that text', async () => {
    const body = (description?: string) => ({
      ...(description !== undefined && { description }),
      content: { [JSON_TYPE]: { schema: petRef }, [XML_TYPE]: { schema: { type: 'string' } } },
    });
    for (const [before, after] of [
      ['The pet.', 'The pet to add.'],
      [undefined, 'The pet to add.'],
      ['The pet.', undefined],
    ]) {
      const report = await diff(body(before), body(after));
      expect(report.changes).toEqual([]);
      expect(report.summary).toEqual(NOTHING);
    }
  });

  it('reports nothing when an entry outside requestBody gets a schema that says nothing, or loses it', async () => {
    const body = (media: Record<string, unknown>) => ({
      content: { [JSON_TYPE]: { schema: petRef }, [PLUS_JSON_TYPE]: media, [XML_TYPE]: media },
    });
    const flags = (await parse(document(openapi, body({ schema: {} })))).services[0].operations[0].requestBodyContents;
    expect(flags?.map((entry) => entry.untypedSchema)).toEqual([undefined, true, true]);
    for (const [before, after] of [
      [{}, { schema: {} }],
      [{ schema: {} }, {}],
    ]) {
      const report = await diff(body(before), body(after));
      expect(report.changes).toEqual([]);
      expect(report.summary).toEqual(NOTHING);
    }
  });

  it('reports the body that the parser starts to read when a JSON entry gets a schema that says nothing', async () => {
    // Without a schema the parser does not read the JSON entry, and the operation has no
    // `requestBody`. With the schema `{}` it reads it. The report has this change through
    // `requestBodyChanged`, as before this follow-up.
    const body = (media: Record<string, unknown>) => ({
      content: { [JSON_TYPE]: media, [XML_TYPE]: { schema: petRef } },
    });
    const report = await diff(body({}), body({ schema: {} }));
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).toMatchObject({ kind: 'operation-modified', requestBodyChanged: true });
    const back = await diff(body({ schema: {} }), body({}));
    expect(back.changes).toHaveLength(1);
    expect(back.changes[0]).toMatchObject({ kind: 'operation-modified', requestBodyChanged: true });
  });

  it('reports the encoding that changes when a +json entry with a schema that says nothing comes before a form body', async () => {
    const body = (media: Record<string, unknown>) => ({
      content: { [PLUS_JSON_TYPE]: media, 'application/x-www-form-urlencoded': { schema: petRef } },
    });
    const report = await diff(body({}), body({ schema: {} }));
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0]).toMatchObject({
      kind: 'operation-modified',
      requestBodyChanged: true,
      requestBodyEncodingChanged: true,
    });
  });
});
