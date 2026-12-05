import { describe, it, expect } from 'vitest';
import { expandDocUrls } from '../../src/utils/expand-doc-urls.js';
import type { ApiSpec, Callback, Operation, RequestBodyContent, TypeRef, Webhook } from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up F10 (of #814): each entry of `requestBodyContents` has the doc
 * text of the body in its media type (`RequestBodyContent.description`).
 * The entry that `requestBody` is read from has the text of
 * `requestBodyDescription`. `expandDocUrls` expands the two in the same
 * way, so they stay equal. `generate`, `resolve` and `verify` call it before
 * `toPublicClientSurface`, which reads the text of an entry when it drops a
 * media type.
 */

const BASE = 'https://example.com/docs';
const text = 'The pet. See [pets](/reference/pets).';
const expandedText = 'The pet. See [pets](https://example.com/docs/reference/pets).';
const csvText = 'One row. See (/reference/rows).';
const expandedCsvText = 'One row. See (https://example.com/docs/reference/rows).';

const PET: TypeRef = { kind: 'model', name: 'Pet' };
const STRING: TypeRef = { kind: 'primitive', type: 'string' };
const UNKNOWN: TypeRef = { kind: 'primitive', type: 'unknown' };

const contents = (): RequestBodyContent[] => [
  { contentType: 'application/json', type: PET, description: text },
  { contentType: 'text/csv', type: STRING, description: csvText },
  { contentType: 'application/vnd.pet+json', type: UNKNOWN, untypedSchema: true },
  { contentType: 'application/xml', type: UNKNOWN },
];

const body = () => ({
  requestBody: PET,
  requestBodyEncoding: 'json' as const,
  requestBodyContentType: 'application/json',
  requestBodyDescription: text,
  requestBodyContentTypes: ['application/json', 'text/csv', 'application/vnd.pet+json', 'application/xml'],
  requestBodyContents: contents(),
});

const webhookOf = (name: string, more: Partial<Webhook> = {}): Webhook => ({
  name,
  httpMethod: 'post',
  headerParams: [],
  queryParams: [],
  responses: [{ statusCode: 200 }],
  ...more,
});

function specOf(operation: Partial<Operation>, webhooks?: Webhook[]): ApiSpec {
  const op: Operation = {
    name: 'createPet',
    httpMethod: 'post',
    path: '/pets',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: UNKNOWN,
    errors: [],
    injectIdempotencyKey: false,
    ...operation,
  };
  return {
    name: 'Pets',
    version: '1',
    baseUrl: '',
    services: [{ name: 'Pets', operations: [op] }],
    ...(webhooks && { webhooks }),
    models: [{ name: 'Pet', fields: [] }],
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

const EXPANDED = [
  { contentType: 'application/json', type: PET, description: expandedText },
  { contentType: 'text/csv', type: STRING, description: expandedCsvText },
  { contentType: 'application/vnd.pet+json', type: UNKNOWN, untypedSchema: true },
  { contentType: 'application/xml', type: UNKNOWN },
];

describe('#f10: expandDocUrls and the text of each request body media type', () => {
  it('expands the text of each entry of an operation, as it expands requestBodyDescription', () => {
    const input = specOf(body());
    const before = structuredClone(input);
    const op = expandDocUrls(input, BASE).services[0].operations[0];
    expect(op.requestBodyDescription).toBe(expandedText);
    expect(op.requestBodyContents).toEqual(EXPANDED);
    // The entry of `requestBody` has the text of the operation, before and after.
    expect(op.requestBodyContents?.[0].description).toBe(op.requestBodyDescription);
    // The run does not change its input.
    expect(input).toEqual(before);
  });

  it('keeps each key of an entry as the parser set it: absent stays absent', () => {
    const op = expandDocUrls(specOf(body()), BASE).services[0].operations[0];
    expect(op.requestBodyContents?.map((entry) => Object.keys(entry))).toEqual([
      ['contentType', 'type', 'description'],
      ['contentType', 'type', 'description'],
      ['contentType', 'type', 'untypedSchema'],
      ['contentType', 'type'],
    ]);
    const bare = expandDocUrls(specOf({}), BASE).services[0].operations[0];
    expect('requestBodyContents' in bare).toBe(false);
  });

  it('keeps the TypeRef that the entry of requestBody shares with requestBody', () => {
    const input = specOf(body());
    const shared = input.services[0].operations[0];
    shared.requestBodyContents![0].type = shared.requestBody!;
    const op = expandDocUrls(input, BASE).services[0].operations[0];
    expect(op.requestBodyContents?.[0].type).toBe(op.requestBody);
    expect(op.requestBodyContents?.[1].type).not.toBe(op.requestBody);
  });

  it('expands the text of each entry of a webhook', () => {
    const spec = expandDocUrls(specOf({}, [webhookOf('petAdopted', body())]), BASE);
    expect(spec.webhooks![0].requestBodyDescription).toBe(expandedText);
    expect(spec.webhooks![0].requestBodyContents).toEqual(EXPANDED);
    expect('requestBodyContents' in expandDocUrls(specOf({}, [webhookOf('bare')]), BASE).webhooks![0]).toBe(false);
  });

  it('expands the text of each entry of a callback, of an operation and of a webhook, at each depth', () => {
    const nested: Callback = { ...webhookOf('onNested', body()), expression: '{$request.body#/nested}' };
    const callback: Callback = {
      ...webhookOf('onDone', body()),
      expression: '{$request.body#/url}',
      callbacks: [nested],
    };
    const spec = expandDocUrls(
      specOf({ callbacks: [callback] }, [webhookOf('petAdopted', { callbacks: [callback] })]),
      BASE,
    );
    const ofOperation = spec.services[0].operations[0].callbacks![0];
    const ofWebhook = spec.webhooks![0].callbacks![0];
    for (const node of [ofOperation, ofOperation.callbacks![0], ofWebhook, ofWebhook.callbacks![0]]) {
      expect(node.requestBodyDescription).toBe(expandedText);
      expect(node.requestBodyContents).toEqual(EXPANDED);
    }
  });
});
