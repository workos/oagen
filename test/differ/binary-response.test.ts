import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { contentVerdict } from '../../src/differ/wire-content.js';
import { isRawBytesMediaType } from '../../src/ir/media-type.js';
import {
  BINARY_RESPONSE_MEDIA_TYPES,
  TEXT_RESPONSE_MEDIA_TYPES,
  responseBodyReading,
} from '../../src/parser/body-media-types.js';
import { parseSpec } from '../../src/parser/parse.js';

const dir = mkdtempSync(join(tmpdir(), 'oagen-binary-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const binary = { type: 'string', format: 'binary' };
let serial = 0;

async function response(media: string, schema: unknown, openapi = '3.1.0') {
  const content = { [media]: { schema } };
  const responses = { 200: { description: 'File', content } };
  const doc = {
    openapi,
    info: { title: 'Files', version: '1' },
    paths: { '/file': { get: { operationId: 'getFile', responses } } },
    components: { schemas: { File: binary } },
  };
  const path = join(dir, `${serial++}.json`);
  writeFileSync(path, JSON.stringify(doc));
  return { content, doc, spec: await parseSpec(path) };
}

type Response = Awaited<ReturnType<typeof response>>;

function compare(a: Response, b: Response) {
  return {
    sdk: diffSpecs(a.spec, b.spec).changes.map((change) => change.classification),
    wire: contentVerdict(a.doc, a.content, b.doc, b.content, 'response'),
  };
}

describe.each(['application/octet-stream', 'Application/PDF; version=1.7'])(
  'binary responses under %s (#980)',
  (media) => {
    it('accepts equivalent declarations across OpenAPI versions in either direction', async () => {
      const before = await response(media, binary, '3.0.3');
      for (const schema of [
        undefined,
        {},
        { description: 'The file', contentMediaType: 'image/jpeg' },
        { type: 'string', contentMediaType: 'image/png' },
        { $ref: '#/components/schemas/File' },
      ]) {
        const after = await response(media, schema);
        expect(compare(before, after)).toEqual({ sdk: [], wire: undefined });
        expect(compare(after, before)).toEqual({ sdk: [], wire: undefined });
      }
    });

    it('still checks the transfer encoding and string constraints', async () => {
      const plain = await response(media, undefined);
      const encoded = await response(media, { type: 'string', contentEncoding: 'base64' });
      const short = await response(media, { ...binary, maxLength: 32 });
      const breaking = { sdk: ['breaking'], wire: 'breaking' };
      expect(compare(plain, encoded)).toEqual(breaking);
      expect(compare(encoded, plain)).toEqual(breaking);
      expect(compare(short, plain)).toEqual(breaking);
      expect(compare(plain, short)).toEqual({ sdk: ['additive'], wire: 'additive' });
    });
  },
);

it('keeps a non-binary response schema significant', async () => {
  const file = await response('text/plain', binary);
  const plain = await response('text/plain', undefined);
  expect(compare(file, plain)).toEqual({ sdk: ['breaking'], wire: 'breaking' });
});

it.each([undefined, 'binary'])('ignores contentMediaType with unchanged format %s', async (format) => {
  const file = (contentMediaType: string) =>
    response('application/octet-stream', { type: 'string', format, contentMediaType });
  const png = await file('image/png');
  const jpeg = await file('image/jpeg');
  expect(compare(png, jpeg)).toEqual({ sdk: [], wire: undefined });
  expect(compare(jpeg, png)).toEqual({ sdk: [], wire: undefined });
});

it.each(['byte', 'base64'])('detects a change to OpenAPI 3.0 format %s in either direction', async (format) => {
  const file = (schema: unknown) => response('application/octet-stream', schema, '3.0.3');
  const raw = await file(binary);
  const encoded = await file({ type: 'string', format });
  expect(compare(raw, encoded)).toEqual({ sdk: ['breaking'], wire: 'breaking' });
  expect(compare(encoded, raw)).toEqual({ sdk: ['breaking'], wire: 'breaking' });
});

it.each(['request', 'response', 'payload', 'reply'] as const)('recognizes an omitted binary %s schema', (side) => {
  for (const media of ['application/octet-stream', 'image/png']) {
    const file = { [media]: { schema: binary } };
    const plain = { [media]: {} };
    expect(contentVerdict({}, file, {}, plain, side)).toBeUndefined();
    expect(contentVerdict({}, plain, {}, file, side)).toBeUndefined();
  }
});

it('matches the same base64 transfer encoding across versions', async () => {
  const old = await response('application/octet-stream', { type: 'string', format: 'byte' }, '3.0.3');
  const next = await response('application/octet-stream', { type: 'string', contentEncoding: 'base64' });
  expect(compare(old, next)).toEqual({ sdk: [], wire: undefined });
  expect(compare(next, old)).toEqual({ sdk: [], wire: undefined });
});

// #1063: the body of each concrete media type that is not structured is raw bytes.
const fileRef = { $ref: '#/components/schemas/File' };
const files = { openapi: '3.1.0', components: { schemas: { File: binary } } };
const sides = ['request', 'response', 'payload', 'reply'] as const;

describe.each([
  'application/zip',
  'application/gzip',
  'audio/mpeg',
  'image/tiff',
  'video/mp4',
  'Application/Zip; x=1',
  'application/zip; charset=utf-8',
  'application/cbor',
])('raw bytes under %s (#1063)', (media) => {
  // Each entry declares the same bytes.
  const same = [
    {},
    { schema: {} },
    { schema: binary },
    { schema: fileRef },
    { schema: { allOf: [fileRef] } },
    { schema: { contentMediaType: 'application/zip' } },
    { schema: { type: 'string', contentMediaType: 'image/png' } },
    { schema: { description: 'The archive' } },
  ];
  const verdict = (a: object, b: object, side: (typeof sides)[number]) =>
    contentVerdict(files, { [media]: a }, files, { [media]: b }, side);

  it.each(sides)('reads each declaration of a %s as the same body', (side) => {
    for (const a of same) for (const b of same) expect(verdict(a, b, side)).toBeUndefined();
  });

  it.each(sides)('keeps contentEncoding breaking on a %s in the two directions', (side) => {
    const encoded = { schema: { type: 'string', contentEncoding: 'base64' } };
    for (const plain of same) {
      expect(verdict(plain, encoded, side)).toBe('breaking');
      expect(verdict(encoded, plain, side)).toBe('breaking');
    }
  });

  it('keeps a limit on the bytes', () => {
    const short = { schema: { ...binary, maxLength: 32 } };
    for (const plain of same) {
      expect(verdict(plain, short, 'response')).toBe('additive');
      expect(verdict(short, plain, 'response')).toBe('breaking');
      expect(verdict(plain, short, 'request')).toBe('breaking');
      expect(verdict(short, plain, 'request')).toBe('additive');
    }
  });

  it.each(['byte', 'base64'])('reads the OpenAPI 3.0 format %s as an encoding', (format) => {
    const legacy = { ...files, openapi: '3.0.3' };
    const raw = { [media]: { schema: binary } };
    const encoded = { [media]: { schema: { type: 'string', format } } };
    expect(contentVerdict(legacy, raw, legacy, encoded, 'response')).toBe('breaking');
    expect(contentVerdict(legacy, encoded, legacy, raw, 'response')).toBe('breaking');
    const next = { [media]: { schema: { type: 'string', contentEncoding: 'base64' } } };
    expect(contentVerdict(legacy, encoded, files, next, 'response')).toBeUndefined();
    expect(contentVerdict(files, next, legacy, encoded, 'response')).toBeUndefined();
    // Without a schema, the body is raw bytes in the two versions.
    expect(contentVerdict(legacy, raw, legacy, { [media]: {} }, 'response')).toBeUndefined();
    expect(contentVerdict(legacy, { [media]: {} }, files, raw, 'request')).toBeUndefined();
  });
});

it.each([
  'application/json',
  'application/vnd.api+json',
  'application/xml',
  'image/svg+xml',
  'Image/SVG+XML; charset=utf-8',
  'text/plain',
  'text/csv; charset=utf-8',
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'multipart/mixed',
  'application/yaml',
  'application/vnd.oai.openapi+yaml',
  'application/x-ndjson',
  'application/json-seq',
  'image/*',
  'application/*',
  '*/*',
  'application/*+json',
  'zip',
])('compares the declared schemas under %s (#1063)', (media) => {
  const file = { [media]: { schema: binary } };
  const plain = { [media]: {} };
  const typed = { [media]: { schema: { ...binary, contentMediaType: 'application/zip' } } };
  expect(contentVerdict(files, file, files, plain, 'response')).toBe('breaking');
  expect(contentVerdict(files, plain, files, file, 'response')).toBe('additive');
  expect(contentVerdict(files, file, files, plain, 'request')).toBe('additive');
  expect(contentVerdict(files, plain, files, file, 'request')).toBe('breaking');
  expect(contentVerdict(files, file, files, typed, 'response')).toBe('additive');
  expect(contentVerdict(files, typed, files, file, 'response')).toBe('breaking');
});

it('reads as raw bytes each media type that the parser types as a binary string (#1063)', () => {
  for (const media of [...BINARY_RESPONSE_MEDIA_TYPES, ...TEXT_RESPONSE_MEDIA_TYPES]) {
    const binaryReading = responseBodyReading(media) === 'binary';
    expect([media, isRawBytesMediaType(media)]).toEqual([media, binaryReading]);
    const verdict = contentVerdict(files, { [media]: { schema: binary } }, files, { [media]: {} }, 'response');
    expect([media, verdict]).toEqual([media, binaryReading ? undefined : 'breaking']);
  }
});

describe('a concrete media type beside a range (#1063)', () => {
  const zip = 'application/zip';
  it.each(['*/*', 'application/*'])('normalizes the concrete type and keeps the schema of %s', (range) => {
    const both = { [zip]: { schema: binary }, [range]: { schema: binary } };
    const reordered = { [range]: { schema: binary }, [zip]: { schema: binary } };
    const withoutZipSchema = { [zip]: {}, [range]: { schema: binary } };
    const withoutRangeSchema = { [zip]: { schema: binary }, [range]: {} };
    for (const before of [both, reordered]) {
      expect(contentVerdict(files, before, files, withoutZipSchema, 'response')).toBeUndefined();
      expect(contentVerdict(files, withoutZipSchema, files, before, 'response')).toBeUndefined();
      expect(contentVerdict(files, before, files, withoutRangeSchema, 'response')).toBe('breaking');
      expect(contentVerdict(files, withoutRangeSchema, files, before, 'response')).toBe('additive');
      expect(contentVerdict(files, before, files, withoutRangeSchema, 'request')).toBe('additive');
      expect(contentVerdict(files, withoutRangeSchema, files, before, 'request')).toBe('breaking');
    }
  });

  it('reads a concrete type that leaves a range by its own media type', () => {
    const range = { 'image/*': { schema: binary } };
    const tiff = { 'image/*': { schema: binary }, 'image/tiff': {} };
    const svg = { 'image/*': { schema: binary }, 'image/svg+xml': {} };
    // A TIFF body is the bytes that the range already declared.
    expect(contentVerdict(files, range, files, tiff, 'response')).toBe('additive');
    expect(contentVerdict(files, tiff, files, range, 'response')).toBe('additive');
    // An SVG body is XML, and its omitted schema permits each value.
    expect(contentVerdict(files, range, files, svg, 'response')).toBe('breaking');
    expect(contentVerdict(files, svg, files, range, 'response')).toBe('additive');
  });
});

describe.each(['application/cbor', 'application/zip', 'application/octet-stream'])(
  'a schema that is not a byte string under %s (#1063)',
  (media) => {
    const pet = '#/components/schemas/Pet';
    const pets = (bark: object) => ({
      openapi: '3.1.0',
      components: {
        schemas: {
          Pet: {
            type: 'object',
            required: ['kind'],
            properties: { kind: { type: 'string' } },
            discriminator: { propertyName: 'kind' },
          },
          Dog: { allOf: [{ $ref: pet }, { type: 'object', required: ['bark'], properties: { bark } }] },
        },
      },
    });
    const content = (type: string) => ({ [type]: { schema: { $ref: pet } } });

    it.each(['response', 'request'] as const)('keeps the children of a discriminator on a %s', (side) => {
      const before = pets({ type: 'string' });
      const after = pets({ type: 'integer' });
      expect(contentVerdict(before, content(media), after, content(media), side)).toBe('breaking');
      expect(contentVerdict(before, content(media), before, content(media), side)).toBeUndefined();
      // The declared comparison under JSON gives the same verdict.
      const json = 'application/json';
      expect(contentVerdict(before, content(media), after, content(media), side)).toBe(
        contentVerdict(before, content(json), after, content(json), side),
      );
    });

    it('reads an omitted schema as a byte string, which is not an object', () => {
      const doc = pets({ type: 'string' });
      for (const side of ['response', 'request'] as const) {
        expect(contentVerdict(doc, content(media), doc, { [media]: {} }, side)).toBe('breaking');
        expect(contentVerdict(doc, { [media]: {} }, doc, content(media), side)).toBe('breaking');
      }
    });
  },
);

it('applies the same rule to the replies of a webhook in the SDK report (#1063)', async () => {
  let count = 0;
  const hook = async (media: string, schema?: object) => {
    const content = { [media]: schema ? { schema } : {} };
    const post = {
      operationId: 'archived',
      requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
      responses: { 200: { description: 'OK', content } },
    };
    const doc = {
      openapi: '3.1.0',
      info: { title: 'Files', version: '1' },
      paths: {},
      webhooks: { archived: { post } },
    };
    const path = join(dir, `hook-${count++}.json`);
    writeFileSync(path, JSON.stringify(doc));
    return parseSpec(path);
  };
  for (const media of ['application/zip', 'application/octet-stream']) {
    const file = await hook(media, binary);
    const plain = await hook(media);
    expect(diffSpecs(file, plain).changes).toEqual([]);
    expect(diffSpecs(plain, file).changes).toEqual([]);
  }
  const text = [await hook('text/plain', binary), await hook('text/plain')];
  expect(diffSpecs(text[0], text[1]).changes.map((change) => change.classification)).toEqual(['additive']);
  expect(diffSpecs(text[1], text[0]).changes.map((change) => change.classification)).toEqual(['breaking']);
});
