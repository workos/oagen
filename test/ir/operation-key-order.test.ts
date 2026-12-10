import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { OPERATION_KEY_ORDER, inOperationKeyOrder } from '../../src/ir/operation-key-order.js';
import type { ApiSpec, Operation } from '../../src/ir/types.js';

/**
 * Follow-up G08: one list gives the order of the keys of an operation
 * (`OPERATION_KEY_ORDER`). The parser builds each operation through
 * `inOperationKeyOrder`, and the public-client surface writes each operation
 * that it makes through the same function. So a key that the run adds has
 * the place that the parser gives it.
 */

// The OpenAPI version changes no result of these tests. They run for one version.
const VERSIONS = ['3.1.0'] as const;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-operation-key-order-'));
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
const JSON_TYPE = 'application/json';

/**
 * A document whose one operation, `POST /pets/{id}`, makes the parser write
 * each key of an `Operation`. Twenty keys are in each operation, with a
 * value or with `undefined`. The comments name the nineteen other keys.
 */
function fullDoc(openapi: string) {
  return {
    openapi,
    info: { title: 'Key order', version: '1.0.0' },
    servers: [{ url: 'https://api.example.com' }],
    paths: {
      '/pets/{id}': {
        post: {
          operationId: 'updatePet', // operationId
          summary: 'Update a pet.', // summary
          description: 'Updates the pet with the id.',
          externalDocs: { url: 'https://example.com/docs/pets' }, // externalDocs
          servers: [{ url: 'https://pets.example.com' }], // servers
          tags: ['Pets'], // tags
          deprecated: true,
          security: [{ key: [] }],
          'x-audience': 'partners', // extensions
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer' } },
            { name: 'name', in: 'query', schema: { type: 'string' } },
            { name: 'X-Trace', in: 'header', schema: { type: 'string' } },
            { name: 'session', in: 'cookie', schema: { type: 'string' } },
          ],
          // requestBodyContentType, requestBodyRequired, requestBodyDescription,
          // requestBodyContentTypes, requestBodyContents
          requestBody: {
            description: 'The new values of the pet.',
            required: true,
            content: { [JSON_TYPE]: { schema: schemaRef('PetUpdate') } },
          },
          responses: {
            // responseHeaders, responseContentTypes, responseContents,
            // responseDescription, responseStatusCode
            200: {
              description: 'The pet.',
              headers: { 'X-Rate-Limit': { schema: { type: 'integer' } } },
              content: { [JSON_TYPE]: { schema: schemaRef('Pet') } },
            },
            202: { description: 'The update waits.' },
            404: { description: 'No pet has that id.' },
            '5XX': { description: 'A server error.' }, // rangeResponses
            default: { description: 'Another error.' }, // defaultResponse
          },
          // callbacks
          callbacks: {
            petUpdated: {
              '{$request.body#/callbackUrl}': {
                post: {
                  requestBody: { content: { [JSON_TYPE]: { schema: schemaRef('Pet') } } },
                  responses: { 204: { description: 'Acknowledged.' } },
                },
              },
            },
          },
        },
      },
      // An operation with the keys that each operation has, and no other.
      '/health': { get: { responses: {} } },
    },
    components: {
      securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } },
      schemas: {
        Pet: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
        PetUpdate: { type: 'object', properties: { name: { type: 'string' }, callbackUrl: { type: 'string' } } },
      },
    },
  };
}

const operations = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const operationAt = (spec: ApiSpec, pathOf: string): Operation => {
  const found = operations(spec).find((o) => o.path === pathOf);
  if (!found) throw new Error(`no operation at ${pathOf}`);
  return found;
};

/** An operation with the given keys, in the given order. The values are not those of a real operation. */
const withKeys = (keys: Record<string, unknown>): Operation => keys as unknown as Operation;

describe('#g08: the list of the keys of an operation', () => {
  it('has `requestBodyDescription` between `requestBodyRequired` and `requestBodyContentTypes`', () => {
    const at = OPERATION_KEY_ORDER.indexOf('requestBodyDescription');
    expect(OPERATION_KEY_ORDER.slice(at - 1, at + 2)).toEqual([
      'requestBodyRequired',
      'requestBodyDescription',
      'requestBodyContentTypes',
    ]);
  });

  it('has `callbacks` last: the parser adds that key after it builds the operation', () => {
    expect(OPERATION_KEY_ORDER.at(-1)).toBe('callbacks');
  });
});

describe.each(VERSIONS)('#g08: the parser writes an operation in the order of the list, OpenAPI %s', (openapi) => {
  it('writes each key of the list, in that order, and no other key', async () => {
    // This test fails when the parser writes a key that the list does not
    // have, when it writes a key in another place, and when the document
    // above does not make the parser write a key of the list.
    const operation = operationAt(await parse(fullDoc(openapi)), '/pets/{id}');
    expect(Object.keys(operation)).toEqual([...OPERATION_KEY_ORDER]);
  });

  it('gives each key of the full operation a value, apart from the keys that this document leaves empty', async () => {
    const operation = operationAt(await parse(fullDoc(openapi)), '/pets/{id}') as unknown as Record<string, unknown>;
    const empty = Object.keys(operation).filter((key) => operation[key] === undefined);
    expect(empty).toEqual(['pagination', 'async', 'parameterGroups']);
  });

  it('writes the keys of an operation that declares nothing in the same order', async () => {
    const operation = operationAt(await parse(fullDoc(openapi)), '/health');
    const keys = Object.keys(operation);
    expect(keys).toEqual(OPERATION_KEY_ORDER.filter((key) => keys.includes(key)));
    expect(keys).toMatchInlineSnapshot(`
      [
        "name",
        "description",
        "httpMethod",
        "path",
        "pathParams",
        "queryParams",
        "bodyOwnedQueryParams",
        "headerParams",
        "cookieParams",
        "requestBody",
        "requestBodyEncoding",
        "response",
        "successResponses",
        "errors",
        "pagination",
        "injectIdempotencyKey",
        "deprecated",
        "async",
        "security",
        "parameterGroups",
      ]
    `);
  });

  it('gives an operation that `inOperationKeyOrder` does not change', async () => {
    for (const operation of operations(await parse(fullDoc(openapi)))) {
      expect(inOperationKeyOrder(operation)).toBe(operation);
    }
  });
});

describe('#g08: inOperationKeyOrder', () => {
  it('returns an operation that has its keys in order as the same object', () => {
    const operation = withKeys({ name: 'createPet', httpMethod: 'post', path: '/pets', requestBody: undefined });
    expect(inOperationKeyOrder(operation)).toBe(operation);
  });

  it('moves a key that is the last one to its place', () => {
    const written = withKeys({
      name: 'createPet',
      httpMethod: 'post',
      path: '/pets',
      requestBodyRequired: false,
      requestBodyContentTypes: ['application/x-www-form-urlencoded'],
      response: { kind: 'primitive', type: 'unknown' },
      errors: [],
    });
    // What a pass of the public-client run does: a copy, then the new key.
    const next: Operation = { ...written, requestBodyDescription: 'A dog or a bird.' };
    expect(Object.keys(next).at(-1)).toBe('requestBodyDescription');
    const ordered = inOperationKeyOrder(next);
    expect(Object.keys(ordered)).toEqual([
      'name',
      'httpMethod',
      'path',
      'requestBodyRequired',
      'requestBodyDescription',
      'requestBodyContentTypes',
      'response',
      'errors',
    ]);
    // The values do not change, and the argument is not touched.
    expect(ordered).toEqual(next);
    expect(ordered.errors).toBe(next.errors);
    expect(Object.keys(next).at(-1)).toBe('requestBodyDescription');
  });

  it('puts each key in its place when more than one is not in order', () => {
    const ordered = inOperationKeyOrder(
      withKeys({ tags: ['Pets'], errors: [], requestBodyContentType: 'application/json', path: '/pets', name: 'a' }),
    );
    expect(Object.keys(ordered)).toEqual(['name', 'path', 'requestBodyContentType', 'errors', 'tags']);
  });

  it('keeps a key with the value `undefined` as a key', () => {
    const ordered = inOperationKeyOrder(withKeys({ path: '/pets', requestBody: undefined, name: 'a' }));
    expect(Object.keys(ordered)).toEqual(['name', 'path', 'requestBody']);
    expect('requestBody' in ordered).toBe(true);
  });

  it('keeps a key that the list does not have behind the key that it follows', () => {
    const ordered = inOperationKeyOrder(
      withKeys({ first: 1, name: 'a', path: '/pets', afterPath: 2, alsoAfterPath: 3, errors: [], httpMethod: 'post' }),
    );
    expect(Object.keys(ordered)).toEqual([
      'first',
      'name',
      'httpMethod',
      'path',
      'afterPath',
      'alsoAfterPath',
      'errors',
    ]);
  });

  it('does not count a key that the list does not have as a key out of order', () => {
    const operation = withKeys({ name: 'a', zebra: 1, path: '/pets', apple: 2 });
    expect(inOperationKeyOrder(operation)).toBe(operation);
  });

  it('gives the same order when it gets its own result', () => {
    const once = inOperationKeyOrder(withKeys({ errors: [], extra: 1, name: 'a', path: '/pets' }));
    expect(inOperationKeyOrder(once)).toBe(once);
  });
});
