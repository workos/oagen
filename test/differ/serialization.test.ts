import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSpec } from '../../src/parser/parse.js';
import { expandDocUrls } from '../../src/utils/expand-doc-urls.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire } from '../../src/differ/wire.js';

type Options = Record<string, unknown>;
const string = { type: 'string' };
const array = { type: 'array', items: string };

async function endpoint(options: Options, extra: Options = {}) {
  const operation = { operationId: 'getPet', responses: { 200: { description: 'OK' } }, ...options };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets/{pet}': { get: operation } },
    ...extra,
  };
  return parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
}
const path = { in: 'path', name: 'pet', required: true, schema: string };
const query = (options: Options) =>
  endpoint({ parameters: [path, { name: 'tag', in: 'query', schema: array, ...options }] });
const header = (options: Options) =>
  endpoint({ parameters: [path], responses: { 200: { description: 'OK', headers: { 'X-Result': options } } } });
const form = (options?: Options, media = 'multipart/form-data', extra: Options = {}) =>
  endpoint(
    {
      parameters: [path],
      requestBody: {
        content: {
          [media]: {
            schema: { type: 'object', properties: { meta: { type: 'object', properties: { id: string } } } },
            ...(options && { encoding: { meta: options } }),
          },
        },
      },
    },
    extra,
  );

describe('serialization changes (#940)', () => {
  it('compares effective parameter defaults', async () => {
    const old = await query({});
    expect(diffSpecs(old, await query({ style: 'form', explode: true, allowReserved: false })).changes).toEqual([]);
    for (const change of [{ style: 'pipeDelimited', explode: false }, { explode: false }, { allowReserved: true }]) {
      expect(diffSpecs(old, await query(change)).changes).toContainEqual(
        expect.objectContaining({
          kind: 'operation-modified',
          classification: 'breaking',
          paramChanges: expect.arrayContaining([
            expect.objectContaining({
              kind: 'param-serialization-changed',
              paramName: 'tag',
              paramLocation: 'query',
              classification: 'breaking',
            }),
          ]),
        }),
      );
    }
  });
  it('checks path serialization', async () => {
    const old = await endpoint({ parameters: [path] });
    const after = await endpoint({ parameters: [{ ...path, style: 'label' }] });
    expect(diffSpecs(old, after).summary.breaking).toBe(1);
  });
  it('recognizes header content and style changes', async () => {
    const old = await header({ schema: string });
    expect(diffSpecs(old, await header({ schema: string, style: 'simple', explode: false })).changes).toEqual([]);
    for (const change of [
      { schema: string, style: 'label' },
      { schema: string, explode: true },
      { content: { 'text/plain': { schema: string } } },
    ]) {
      expect(diffSpecs(old, await header(change)).summary.breaking).toBe(1);
    }
  });
  it('compares a part’s media type and headers', async () => {
    const old = await form({ contentType: 'application/json' });
    const xml = await form({ contentType: 'application/xml' });
    const checksum = await form({
      contentType: 'application/json',
      headers: { 'X-Checksum': { required: true, schema: string } },
    });
    expect(diffSpecs(old, xml).summary.breaking).toBe(1);
    expect(diffSpecs(old, checksum).changes).toMatchObject([
      {
        kind: 'operation-modified',
        classification: 'breaking',
        requestBodyContentTypesChanged: true,
        requestBodyContentTypeChange: {
          encodingChanges: [
            {
              mediaType: 'multipart/form-data',
              property: 'meta',
              headerName: 'X-Checksum',
              details: 'required header added',
              classification: 'breaking',
            },
          ],
        },
      },
    ]);
    expect(diffSpecs(await form(), old).changes).toEqual([]);
  });
  it('compares URL-encoded part styles and explode', async () => {
    const media = 'application/x-www-form-urlencoded';
    const old = await form({}, media);
    expect(diffSpecs(old, await form({ style: 'form', explode: true }, media)).changes).toEqual([]);
    expect(diffSpecs(old, await form({ style: 'deepObject' }, media)).summary.breaking).toBe(1);
    expect(diffSpecs(old, await form({ explode: false }, media)).summary.breaking).toBe(1);
  });

  it('applies the encoding rules of each OpenAPI version', async () => {
    const version = { openapi: '3.0.3' };
    const before = await form({}, 'multipart/form-data', version);
    expect(diffSpecs(before, await form({ style: 'deepObject' }, 'multipart/form-data', version)).changes).toEqual([]);
    expect(diffSpecs(await form({}), await form({ style: 'deepObject' })).summary.breaking).toBe(1);
    const explicit = await form({ style: 'form', contentType: 'application/xml' });
    expect(diffSpecs(await form({ style: 'form' }), explicit).changes).toEqual([]);
    const url = 'application/x-www-form-urlencoded';
    expect(
      diffSpecs(await form({}, url, version), await form({ style: 'deepObject' }, url, version)).summary.breaking,
    ).toBe(1);
    expect(diffSpecs(await form({}, url), await form({ allowReserved: true }, url)).summary.breaking).toBe(1);
  });

  it('uses effective form settings in wire mode', async () => {
    const wire = async (options: Options) => {
      const content = {
        'application/x-www-form-urlencoded': {
          schema: { type: 'object', properties: { tags: array } },
          encoding: { tags: options },
        },
      };
      const operation = { requestBody: { content }, responses: { 204: { description: 'OK' } } };
      const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { post: operation } } };
      return { doc, spec: await endpoint({}, doc) };
    };
    const before = await wire({});
    expect(diffWire(before, await wire({ style: 'form', explode: true })).changes).toEqual([]);
    expect(diffWire(before, await wire({ explode: false })).changes).toMatchObject([
      { kind: 'request-body-changed', classification: 'breaking' },
    ]);
  });

  it('derives explode from the declared style and ignores style beside content', async () => {
    const pipe = await query({ style: 'pipeDelimited' });
    expect(diffSpecs(pipe, await query({ style: 'pipeDelimited', explode: false })).changes).toEqual([]);
    expect(diffSpecs(await query({}), pipe).changes).toMatchObject([
      {
        paramChanges: [{ details: 'style form → pipeDelimited; explode true → false' }],
      },
    ]);
    const content = { 'text/plain': { schema: string } };
    const old = await header({ content });
    expect(diffSpecs(old, await header({ content, explode: true })).changes).toEqual([]);
    expect(diffSpecs(old, await header({ schema: string })).changes).toMatchObject([
      {
        responseHeaderChanges: [
          {
            kind: 'header-serialization-changed',
            headerName: 'X-Result',
            statusCode: 200,
            oldContentType: 'text/plain',
            newContentType: null,
            classification: 'breaking',
          },
        ],
      },
    ]);
  });

  it('reads cookie and header defaults and only honors allowReserved in the query', async () => {
    const params = (cookie: Options, header: Options) =>
      endpoint({
        parameters: [
          path,
          { in: 'cookie', name: 'tag', schema: array, ...cookie },
          { in: 'header', name: 'X-Tag', schema: array, ...header },
        ],
      });
    const old = await params({}, {});
    expect(
      diffSpecs(
        old,
        await params({ style: 'form', explode: true, allowReserved: true }, { style: 'simple', explode: false }),
      ).changes,
    ).toEqual([]);
    expect(diffSpecs(old, await params({ explode: false }, { explode: true })).changes).toMatchObject([
      {
        paramChanges: [
          { paramLocation: 'header', details: 'explode false → true' },
          { paramLocation: 'cookie', details: 'explode true → false' },
        ],
      },
    ]);
  });

  it('checks webhook parameters and alternate form representations on the receiver', async () => {
    const hook = (allowReserved: boolean, explode: boolean) =>
      endpoint(
        {},
        {
          paths: {},
          webhooks: {
            petSaved: {
              post: {
                parameters: [{ in: 'query', name: 'tag', schema: array, allowReserved }],
                requestBody: {
                  content: {
                    'application/json': { schema: string },
                    'application/x-www-form-urlencoded': {
                      schema: { type: 'object', properties: { tags: array } },
                      encoding: { tags: { explode } },
                    },
                  },
                },
                responses: { 204: { description: 'OK' } },
              },
            },
          },
        },
      );
    const old = await hook(false, true);
    expect(diffSpecs(old, await hook(true, true)).changes).toMatchObject([
      {
        kind: 'webhook-modified',
        classification: 'breaking',
        paramChanges: [
          {
            kind: 'param-serialization-changed',
            paramName: 'tag',
            paramLocation: 'query',
            classification: 'breaking',
            details: 'allowReserved false → true',
          },
        ],
      },
    ]);
    expect(diffSpecs(old, await hook(false, false)).changes).toMatchObject([
      {
        kind: 'webhook-modified',
        classification: 'breaking',
        requestBodyChanged: true,
        requestBodyContentTypeChange: { encodingChanges: [{ property: 'tags', details: 'explode true → false' }] },
      },
    ]);
  });

  it('compares resolved multipart headers and ignores spelling, documentation and Content-Type', async () => {
    const declared = (required: boolean, schema = string) =>
      form(
        {
          headers: { 'X-Check': { $ref: '#/components/headers/Check' } },
        },
        'multipart/form-data',
        { components: { headers: { Check: { schema, required } } } },
      );
    const optional = await declared(false);
    const inline = await form({
      headers: {
        'x-check': { schema: string, description: 'Details' },
        'CONTENT-TYPE': { schema: string, required: true },
      },
    });
    expect(diffSpecs(optional, inline).changes).toEqual([]);
    expect(diffSpecs(await form(), optional).summary.additive).toBe(1);
    const required = await declared(true);
    expect(diffSpecs(optional, required).summary.breaking).toBe(1);
    expect(diffSpecs(required, optional).summary.additive).toBe(1);
    expect(diffSpecs(required, await declared(true, { type: 'integer' })).summary.breaking).toBe(1);
    expect(diffSpecs(await form(), expandDocUrls(required, 'https://example.com')).summary.breaking).toBe(1);
  });
});

describe('multipart object serialization in SDK and wire comparisons', () => {
  async function multipart(encoding: Options) {
    const schema = { type: 'object', properties: { meta: { type: 'object', properties: { id: string } } } };
    const content = { 'multipart/form-data': { schema, encoding: { meta: encoding } } };
    const post = { requestBody: { content }, responses: { 204: { description: 'OK' } } };
    const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } } };
    return { doc, spec: await endpoint({}, doc) };
  }

  it('distinguishes a JSON part from query-style fields even with the default style', async () => {
    const json = await multipart({ contentType: 'application/json' });
    const fields = await multipart({ style: 'form' });
    for (const [before, after] of [
      [json, fields],
      [fields, json],
    ]) {
      expect(diffSpecs(before.spec, after.spec).summary.breaking).toBe(1);
      expect(diffWire(before, after).summary.breaking).toBe(1);
    }
    const same = await multipart({ explode: true, allowReserved: false });
    expect(diffSpecs(fields.spec, same.spec).changes).toEqual([]);
    expect(diffWire(fields, same).changes).toEqual([]);
  });

  it.each([undefined, 'application/json', 'application/xml'])(
    'compares a multipart header as strings only for schema serialization (content %s)',
    async (mediaType) => {
      const withHeader = (schema: Options) =>
        multipart({ headers: { 'X-Check': mediaType ? { content: { [mediaType]: { schema } } } : { schema } } });
      const flag = await withHeader({ type: 'boolean' });
      const choices = await withHeader({ type: 'string', enum: ['true', 'false'] });
      for (const [old, next] of [
        [flag, choices],
        [choices, flag],
      ]) {
        expect(diffSpecs(old.spec, next.spec).summary.breaking).toBe(mediaType ? 1 : 0);
        expect(diffWire(old, next).summary.breaking).toBe(mediaType ? 1 : 0);
      }
    },
  );

  it('accepts unchanged multipart integer headers and detects removed enum values', async () => {
    const byCode = (codes: number[]) =>
      multipart({ headers: { 'X-Code': { schema: { type: 'integer', enum: codes } } } });
    const old = await byCode([1, 2]);
    const same = await byCode([2, 1]);
    const next = await byCode([1]);
    expect(diffSpecs(old.spec, same.spec).changes).toEqual([]);
    expect(diffWire(old, same).changes).toEqual([]);
    expect(diffSpecs(old.spec, next.spec).summary.breaking).toBe(1);
    expect(diffWire(old, next).summary.breaking).toBe(1);
    expect(diffSpecs(next.spec, old.spec).summary.additive).toBe(1);
    expect(diffWire(next, old).summary.additive).toBe(1);
  });

  it.each([
    ['application/json', 'application/json, application/xml'],
    ['application/json, application/xml', 'application/*'],
    ['application/*', '*/*'],
    ['application/json; profile="a,b"', 'application/json'],
  ])('allows callers to send %s when the server accepts %s', async (from, to) => {
    const old = await multipart({ contentType: from });
    const next = await multipart({ contentType: to });
    expect(diffSpecs(old.spec, next.spec).summary.additive).toBe(1);
    expect(diffWire(old, next).summary.additive).toBe(1);
    expect(diffSpecs(next.spec, old.spec).summary.breaking).toBe(1);
    expect(diffWire(next, old).summary.breaking).toBe(1);
  });

  it('ignores redundant ranges and preserves quoted commas in multipart media parameters', async () => {
    const old = await multipart({ contentType: 'application/*' });
    const same = await multipart({ contentType: 'APPLICATION/json, application/*, application/xml' });
    expect(diffSpecs(old.spec, same.spec).changes).toEqual([]);
    expect(diffWire(old, same).changes).toEqual([]);
    const profile = await multipart({ contentType: 'application/json; profile="a,b"' });
    const other = await multipart({ contentType: 'application/json; profile="a,c"' });
    expect(diffWire(profile, other).summary.breaking).toBe(1);
  });

  it('reverses multipart format coverage for webhook receivers', async () => {
    const hook = async (contentType: string) => {
      const { doc } = await multipart({ contentType });
      const webhook = { ...doc, paths: {}, webhooks: { notice: doc.paths['/pets'] } };
      return { doc: webhook, spec: await endpoint({}, webhook) };
    };
    const old = await hook('application/json');
    const next = await hook('application/*');
    expect(diffSpecs(old.spec, next.spec).summary.breaking).toBe(1);
    expect(diffWire(old, next).summary.breaking).toBe(1);
    expect(diffSpecs(next.spec, old.spec).summary.additive).toBe(1);
    expect(diffWire(next, old).summary.additive).toBe(1);
  });

  it.each([undefined, 'text/plain'])(
    'uses each document for multipart defaults with new encoding %s',
    async (contentType) => {
      const upload = async (binary: boolean, explicit?: string) => {
        const schema = {
          type: 'object',
          properties: { file: { type: 'string', ...(binary && { format: 'binary' }) } },
        };
        const part = { schema, ...(explicit && { encoding: { file: { contentType: explicit } } }) };
        const post = {
          requestBody: { content: { 'multipart/form-data': part } },
          responses: { 204: { description: 'OK' } },
        };
        const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } } };
        return { doc, spec: expandDocUrls(await endpoint({}, doc), 'https://example.com') };
      };
      const old = await upload(true);
      const next = await upload(false, contentType);
      expect(diffWire(old, next).summary.breaking).toBe(1);
      expect(diffSpecs(old.spec, next.spec).changes).toContainEqual(
        expect.objectContaining({
          requestBodyContentTypeChange: expect.objectContaining({
            encodingChanges: [
              expect.objectContaining({
                property: 'file',
                details: 'content type application/octet-stream → text/plain',
                classification: 'breaking',
              }),
            ],
          }),
        }),
      );
      const same = await upload(true, 'application/octet-stream');
      expect(diffWire(old, same).changes).toEqual([]);
      expect(diffSpecs(old.spec, same.spec).changes).toEqual([]);
    },
  );

  it('uses request field visibility for a webhook multipart header', async () => {
    const hook = async (visibility: Options) => {
      const schema = { type: 'object', properties: { id: { type: 'string', ...visibility } }, required: ['id'] };
      const { doc } = await multipart({ headers: { 'X-Meta': { content: { 'application/json': { schema } } } } });
      const webhook = { ...doc, paths: {}, webhooks: { notice: doc.paths['/pets'] } };
      return { doc: webhook, spec: await endpoint({}, webhook) };
    };
    const old = await hook({});
    const hidden = await hook({ readOnly: true });
    const visible = await hook({ writeOnly: true });
    expect(diffWire(old, hidden).summary.breaking).toBe(1);
    expect(diffSpecs(old.spec, hidden.spec).summary.breaking).toBe(1);
    expect(diffWire(old, visible).changes).toEqual([]);
    expect(diffSpecs(old.spec, visible.spec).changes).toEqual([]);
  });

  it.each([true, false])('checks only request-visible multipart defaults (readOnly %s)', async (readOnly) => {
    const upload = async (binary: boolean) => {
      const file = { type: 'string', readOnly, writeOnly: !readOnly, ...(binary && { format: 'binary' }) };
      const schema = { type: 'object', properties: { file: { $ref: '#/components/schemas/File' } } };
      const content = { 'multipart/form-data': { schema } };
      const post = { requestBody: { content }, responses: { 204: { description: 'OK' } } };
      const doc = {
        openapi: '3.1.0',
        info: { title: 'Pets', version: '1' },
        paths: { '/pets': { post } },
        components: { schemas: { File: file } },
      };
      return { doc, spec: await endpoint({}, doc) };
    };
    const old = await upload(true);
    const next = await upload(false);
    if (readOnly) expect(diffWire(old, next).changes).toEqual([]);
    else expect(diffWire(old, next).summary.breaking).toBe(1);
  });

  it('checks a header schema even when its media type has no SDK decoder', async () => {
    const xml = (maxLength: number) =>
      multipart({
        headers: { 'X-Check': { content: { 'application/xml': { schema: { type: 'string', maxLength } } } } },
      });
    const old = await xml(10);
    const next = await xml(5);
    expect(diffSpecs(old.spec, next.spec).changes).toMatchObject([
      {
        classification: 'breaking',
        requestBodyContentTypeChange: {
          encodingChanges: [{ headerName: 'X-Check', details: 'header schema changed' }],
        },
      },
    ]);
    expect(diffWire(old, next).summary.breaking).toBe(1);
    expect(diffSpecs(next.spec, old.spec).summary.additive).toBe(1);
    expect(diffWire(next, old).summary.additive).toBe(1);
  });
});
