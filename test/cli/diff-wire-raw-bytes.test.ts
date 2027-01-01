import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diffCommand } from '../../src/cli/diff.js';

/**
 * #1063: `oagen diff` reads an omitted schema, a binary string and a
 * `contentMediaType` as the same body under each concrete media type that
 * is not structured. A media range and a structured media type keep the
 * comparison of the declared schemas.
 */

type Doc = Record<string, unknown>;
const binary = { type: 'string', format: 'binary' };
const petId = { name: 'petId', in: 'path', required: true, schema: { type: 'string' } };
const ok = { 200: { description: 'OK' } };
const path = '/pets/{petId}/archive';

/** `content` as an entry declares it: a schema, or no schema at all. */
const entry = (schema?: unknown) => (schema === undefined ? {} : { schema });
const download = (media: string, schema?: unknown): Doc => ({
  paths: {
    [path]: {
      get: {
        operationId: 'getPetArchive',
        parameters: [petId],
        responses: { 200: { description: 'OK', content: { [media]: entry(schema) } } },
      },
    },
  },
});
const upload = (media: string, schema?: unknown): Doc => ({
  paths: {
    [path]: {
      put: {
        operationId: 'putPetArchive',
        parameters: [petId],
        requestBody: { required: true, content: { [media]: entry(schema) } },
        responses: ok,
      },
    },
  },
});
const event = (media: string, schema?: unknown): Doc => ({
  paths: {},
  webhooks: {
    archived: {
      post: {
        operationId: 'petArchived',
        requestBody: { required: true, content: { [media]: entry(schema) } },
        responses: ok,
      },
    },
  },
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oagen-1063-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function diff(old: Doc, next: Doc, code: number, openapi = '3.1.0') {
  function file(name: string, contents: Doc) {
    const target = join(dir, name + '.json');
    writeFileSync(target, JSON.stringify({ openapi, info: { title: 'Pets', version: '1' }, ...contents }));
    return target;
  }
  const log = vi.mocked(console.log);
  log.mockClear();
  await expect(diffCommand({ old: file('old', old), new: file('new', next), wire: true })).rejects.toMatchObject({
    exitCode: code,
  });
  expect(log).toHaveBeenCalledOnce();
  return JSON.parse(log.mock.calls[0][0]).changes as Array<Record<string, unknown>>;
}

const raw = [
  'application/zip',
  'application/gzip',
  'audio/mpeg',
  'image/tiff',
  'video/mp4',
  'application/octet-stream',
];

describe.each(raw)('oagen diff under %s (#1063)', (media) => {
  it.each(['3.0.3', '3.1.0'])('reads an omitted response schema as raw bytes (%s)', async (openapi) => {
    expect(await diff(download(media, binary), download(media), 0, openapi)).toEqual([]);
    expect(await diff(download(media), download(media, binary), 0, openapi)).toEqual([]);
  });

  it('reads an omitted request schema and an omitted payload schema as raw bytes', async () => {
    for (const body of [upload, event]) {
      expect(await diff(body(media, binary), body(media), 0)).toEqual([]);
      expect(await diff(body(media), body(media, binary), 0)).toEqual([]);
    }
  });

  it('ignores a contentMediaType on the schema', async () => {
    const typed = { ...binary, contentMediaType: 'application/zip' };
    for (const body of [download, upload, event]) {
      expect(await diff(body(media, binary), body(media, typed), 0)).toEqual([]);
      expect(await diff(body(media, typed), body(media, binary), 0)).toEqual([]);
      expect(await diff(body(media, typed), body(media, { ...typed, contentMediaType: 'image/png' }), 0)).toEqual([]);
    }
  });

  it('keeps contentEncoding breaking in the two directions', async () => {
    const encoded = { type: 'string', contentEncoding: 'base64' };
    const pointer = `/paths/~1pets~1{petId}~1archive/get/responses/200/content/${media.replace('/', '~1')}/schema/contentEncoding`;
    expect(await diff(download(media, binary), download(media, encoded), 2)).toMatchObject([
      { kind: 'response-body-changed', classification: 'breaking', keyword: 'contentEncoding', newPointer: pointer },
    ]);
    expect(await diff(download(media, encoded), download(media, binary), 2)).toMatchObject([
      { kind: 'response-body-changed', classification: 'breaking', keyword: 'contentEncoding', oldPointer: pointer },
    ]);
    expect(await diff(download(media), download(media, encoded), 2)).toHaveLength(1);
    expect(await diff(download(media, encoded), download(media), 2)).toHaveLength(1);
  });
});

it('gives the same answer for another spelling of the media type (#1063)', async () => {
  for (const media of ['Application/Zip; x=1', 'application/zip; charset=utf-8']) {
    expect(await diff(download(media, binary), download(media), 0)).toEqual([]);
    expect(await diff(download(media), download(media, binary), 0)).toEqual([]);
  }
  // A new spelling of the key and an omitted schema are still the same body.
  expect(await diff(download('application/zip', binary), download('Application/Zip; charset=utf-8'), 0)).toEqual([]);
});

describe.each(['image/*', 'application/*', '*/*', 'application/json', 'application/vnd.api+json', 'text/plain'])(
  'oagen diff under %s (#1063)',
  (media) => {
    const pointer = (method: string, site: string) =>
      `/paths/~1pets~1{petId}~1archive/${method}/${site}/content/${media.replace('/', '~1')}/schema`;

    it('compares the declared schemas of a response', async () => {
      const at = pointer('get', 'responses/200');
      expect(await diff(download(media, binary), download(media), 2)).toMatchObject([
        { kind: 'response-body-changed', classification: 'breaking', keyword: 'schema', oldPointer: at },
      ]);
      expect(await diff(download(media), download(media, binary), 1)).toMatchObject([
        { kind: 'response-body-changed', classification: 'additive', keyword: 'schema', newPointer: at },
      ]);
    });

    it('compares the declared schemas of a request body', async () => {
      const at = pointer('put', 'requestBody');
      expect(await diff(upload(media, binary), upload(media), 1)).toMatchObject([
        { kind: 'request-body-changed', classification: 'additive', keyword: 'schema', oldPointer: at },
      ]);
      expect(await diff(upload(media), upload(media, binary), 2)).toMatchObject([
        { kind: 'request-body-changed', classification: 'breaking', keyword: 'schema', newPointer: at },
      ]);
    });

    it('compares a contentMediaType', async () => {
      const typed = { ...binary, contentMediaType: 'application/zip' };
      const at = pointer('get', 'responses/200') + '/contentMediaType';
      expect(await diff(download(media, binary), download(media, typed), 1)).toMatchObject([
        { classification: 'additive', keyword: 'contentMediaType', newPointer: at },
      ]);
      expect(await diff(download(media, typed), download(media, binary), 2)).toMatchObject([
        { classification: 'breaking', keyword: 'contentMediaType', oldPointer: at },
      ]);
    });
  },
);

it('normalizes a concrete media type beside a range and locates the change on the range (#1063)', async () => {
  const response = (zip: unknown, range: unknown): Doc => ({
    paths: {
      [path]: {
        get: {
          operationId: 'getPetArchive',
          parameters: [petId],
          responses: { 200: { description: 'OK', content: { 'application/zip': entry(zip), '*/*': entry(range) } } },
        },
      },
    },
  });
  expect(await diff(response(binary, binary), response(undefined, binary), 0)).toEqual([]);
  expect(await diff(response(undefined, binary), response(binary, binary), 0)).toEqual([]);
  const changes = await diff(response(binary, binary), response(undefined, undefined), 2);
  expect(changes).toMatchObject([
    {
      kind: 'response-body-changed',
      classification: 'breaking',
      keyword: 'schema',
      oldPointer: '/paths/~1pets~1{petId}~1archive/get/responses/200/content/*~1*/schema',
    },
  ]);
  expect(await diff(response(undefined, undefined), response(binary, binary), 1)).toHaveLength(1);
});

// Regressions of #1077, as the command reports them.
const item = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };

describe.each(['3.0.3', '3.1.0'])('oagen diff after #1077 (%s)', (openapi) => {
  it.each(['oneOf', 'anyOf'])('reads a %s with one member as that member', async (keyword) => {
    const union = { [keyword]: [binary] };
    for (const media of ['application/zip', 'application/octet-stream']) {
      for (const body of [download, upload]) {
        expect(await diff(body(media, union), body(media, binary), 0, openapi)).toEqual([]);
        expect(await diff(body(media, binary), body(media, union), 0, openapi)).toEqual([]);
        expect(await diff(body(media, union), body(media), 0, openapi)).toEqual([]);
        expect(await diff(body(media), body(media, union), 0, openapi)).toEqual([]);
      }
    }
  });

  it('keeps contentEncoding in the one member breaking in the two directions', async () => {
    const encoded = { oneOf: [{ type: 'string', contentEncoding: 'base64' }] };
    const media = 'application/zip';
    for (const body of [download, upload]) {
      expect(await diff(body(media, encoded), body(media), 2, openapi)).toMatchObject([
        { classification: 'breaking', keyword: 'schema' },
      ]);
      expect(await diff(body(media), body(media, encoded), 2, openapi)).toMatchObject([
        { classification: 'breaking', keyword: 'schema' },
      ]);
    }
  });

  it.each([
    'application/x-amz-json-1.1',
    'application/x-amz-json-1.0',
    'application/csp-report',
    'application/ndjson',
    'application/cbor',
    'application/msgpack',
    'application/x-protobuf',
    'application/zip',
    'application/json',
  ])('reports a first schema under %s as additive for a response and breaking for a request', async (media) => {
    const at = (method: string, site: string) =>
      `/paths/~1pets~1{petId}~1archive/${method}/${site}/content/${media.replace('/', '~1')}/schema`;
    expect(await diff(download(media), download(media, item), 1, openapi)).toMatchObject([
      {
        kind: 'response-body-changed',
        classification: 'additive',
        keyword: 'schema',
        newPointer: at('get', 'responses/200'),
      },
    ]);
    expect(await diff(download(media, item), download(media), 2, openapi)).toMatchObject([
      {
        kind: 'response-body-changed',
        classification: 'breaking',
        keyword: 'schema',
        oldPointer: at('get', 'responses/200'),
      },
    ]);
    expect(await diff(upload(media), upload(media, item), 2, openapi)).toMatchObject([
      {
        kind: 'request-body-changed',
        classification: 'breaking',
        keyword: 'schema',
        newPointer: at('put', 'requestBody'),
      },
    ]);
    expect(await diff(upload(media, item), upload(media), 1, openapi)).toMatchObject([
      {
        kind: 'request-body-changed',
        classification: 'additive',
        keyword: 'schema',
        oldPointer: at('put', 'requestBody'),
      },
    ]);
    // A webhook payload is read, as a response is.
    await diff(event(media), event(media, item), 1, openapi);
    await diff(event(media, item), event(media), 2, openapi);
  });

  it.each(['application/octet-stream', 'application/pdf', 'image/png'])(
    'keeps a first object schema under %s breaking in the two directions',
    async (media) => {
      for (const body of [download, upload]) {
        await diff(body(media), body(media, item), 2, openapi);
        await diff(body(media, item), body(media), 2, openapi);
      }
    },
  );

  it('compares a JSON media type without the +json suffix as declared', async () => {
    const media = 'application/x-amz-json-1.1';
    const text = { type: 'string' };
    // Under JSON, a binary format and a contentMediaType are part of the schema.
    await diff(download(media, text), download(media, binary), 1, openapi);
    await diff(download(media, binary), download(media, text), 2, openapi);
    await diff(download(media, binary), download(media), 2, openapi);
    await diff(download(media), download(media, binary), 1, openapi);
    if (openapi === '3.1.0') {
      await diff(download(media, text), download(media, { ...text, contentMediaType: 'image/png' }), 1, openapi);
      await diff(download(media, { ...text, contentMediaType: 'image/png' }), download(media, text), 2, openapi);
    }
  });
});
