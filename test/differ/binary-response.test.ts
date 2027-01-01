import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { contentVerdict } from '../../src/differ/wire-content.js';
import { isBytesOnlyMediaType, isRawBytesMediaType } from '../../src/ir/media-type.js';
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
  'application/x-amz-json-1.1',
  'Application/X-Amz-Json-1.0; charset=utf-8',
  'application/x-json',
  'application/ndjson',
  'application/csp-report',
  'application/vnd.yaml',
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

    it('reads an omitted schema as a byte string only where the media type can name only bytes', () => {
      const doc = pets({ type: 'string' });
      const verdict = (a: object, b: object, side: 'response' | 'request') => contentVerdict(doc, a, doc, b, side);
      const none = { [media]: {} };
      if (isBytesOnlyMediaType(media)) {
        // A byte string is not an object.
        for (const side of ['response', 'request'] as const) {
          expect(verdict(content(media), none, side)).toBe('breaking');
          expect(verdict(none, content(media), side)).toBe('breaking');
        }
      } else {
        // The object schema says that the body is parsed, so the omitted
        // schema permits each value (#1077).
        expect(verdict(content(media), none, 'response')).toBe('breaking');
        expect(verdict(none, content(media), 'response')).toBe('additive');
        expect(verdict(content(media), none, 'request')).toBe('additive');
        expect(verdict(none, content(media), 'request')).toBe('breaking');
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

// Regressions of #1077: a union with one member, and a media type that
// names a parsed format.
const versions = ['3.0.3', '3.1.0'] as const;
const directions = ['response', 'request'] as const;
const versioned = (openapi: string) => ({ ...files, openapi });

describe.each([
  'application/zip',
  'audio/mpeg',
  'application/cbor',
  'application/octet-stream',
  'application/pdf',
  'image/png',
  'image/tiff',
])('a union with one member under %s (#1077)', (media) => {
  const verdict = (a: object, b: object, side: (typeof sides)[number], openapi = '3.1.0') =>
    contentVerdict(versioned(openapi), { [media]: a }, versioned(openapi), { [media]: b }, side);
  // Each entry accepts the values of the binary string.
  const wrapped = [
    { schema: { oneOf: [binary] } },
    { schema: { anyOf: [binary] } },
    { schema: { oneOf: [fileRef] } },
    { schema: { oneOf: [{ format: 'binary' }] } },
    { schema: { oneOf: [{ anyOf: [binary] }] } },
    { schema: { type: 'string', oneOf: [{ format: 'binary' }] } },
    { schema: { oneOf: [binary], description: 'The archive' } },
  ];
  const plain = [
    {},
    { schema: {} },
    { schema: binary },
    { schema: { type: 'string' } },
    { schema: { contentMediaType: 'application/zip' } },
  ];

  describe.each(versions)('OpenAPI %s', (openapi) => {
    it.each(sides)('reads the union on a %s as its member, in the two directions', (side) => {
      for (const union of wrapped) {
        for (const other of [...plain, ...wrapped]) {
          expect(verdict(union, other, side, openapi)).toBeUndefined();
          expect(verdict(other, union, side, openapi)).toBeUndefined();
        }
      }
    });

    it.each(sides)('keeps contentEncoding in the member of a %s breaking in the two directions', (side) => {
      const encoded = { schema: { oneOf: [{ type: 'string', contentEncoding: 'base64' }] } };
      for (const other of [...plain, ...wrapped]) {
        expect(verdict(encoded, other, side, openapi)).toBe('breaking');
        expect(verdict(other, encoded, side, openapi)).toBe('breaking');
      }
      // The union and its member are the same declaration.
      expect(
        verdict(encoded, { schema: { type: 'string', contentEncoding: 'base64' } }, side, openapi),
      ).toBeUndefined();
    });
  });

  it('does not read a union with two members as one byte string', () => {
    const two = { schema: { oneOf: [binary, { type: 'string', contentEncoding: 'base64' }] } };
    expect(verdict(two, {}, 'response')).toBe('breaking');
    expect(verdict({}, two, 'response')).toBe('additive');
    expect(verdict(two, {}, 'request')).toBe('additive');
    expect(verdict({}, two, 'request')).toBe('breaking');
  });

  it('stops at a union that refers to itself', () => {
    const loop = {
      openapi: '3.1.0',
      components: { schemas: { Loop: { oneOf: [{ $ref: '#/components/schemas/Loop' }] } } },
    };
    const body = { [media]: { schema: { $ref: '#/components/schemas/Loop' } } };
    expect(contentVerdict(loop, body, loop, body, 'response')).toBeUndefined();
    expect(contentVerdict(loop, body, loop, { [media]: {} }, 'response')).toBeUndefined();
  });
});

it.each(['application/json', 'image/*', 'text/plain'])(
  'keeps the declared comparison of a union with one member under %s (#1077)',
  (media) => {
    const union = { [media]: { schema: { oneOf: [binary] } } };
    const verdict = (a: object, b: object, side: (typeof directions)[number]) =>
      contentVerdict(files, a, files, b, side);
    for (const side of directions) {
      expect(verdict(union, { [media]: { schema: binary } }, side)).toBeUndefined();
      expect(verdict({ [media]: { schema: binary } }, union, side)).toBeUndefined();
    }
    expect(verdict(union, { [media]: {} }, 'response')).toBe('breaking');
    expect(verdict({ [media]: {} }, union, 'response')).toBe('additive');
    expect(verdict(union, { [media]: {} }, 'request')).toBe('additive');
    expect(verdict({ [media]: {} }, union, 'request')).toBe('breaking');
  },
);

// A schema that says that the body is a parsed value.
const item = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };
const itemRef = { $ref: '#/components/schemas/Item' };
const parsed: Array<[string, unknown]> = [
  ['an object', item],
  ['a reference to an object', itemRef],
  ['an array', { type: 'array', items: { type: 'string' } }],
  ['an integer', { type: 'integer' }],
  ['a number', { type: 'number' }],
  ['a boolean', { type: 'boolean' }],
  ['an object or null', { type: ['object', 'null'] }],
  ['an untyped schema with properties', { properties: { id: { type: 'string' } } }],
  ['an untyped schema with items', { items: { type: 'string' } }],
  ['an untyped schema with a minimum', { minimum: 0 }],
  ['an untyped list of numbers', { enum: [1, 2] }],
  ['a union with one object member', { oneOf: [item] }],
  ['a union of objects', { oneOf: [itemRef, { type: 'array', items: {} }] }],
  ['a union of an object and a binary string', { anyOf: [item, binary] }],
];
const parsedDoc = (openapi: string) => ({ openapi, components: { schemas: { File: binary, Item: item } } });

describe.each([
  'application/cbor',
  'application/msgpack',
  'application/x-protobuf',
  'application/zip',
  'application/gzip',
  'audio/mpeg',
  'video/mp4',
  'font/woff2',
])('a parsed value under %s (#1077)', (media) => {
  const json = 'application/json';
  const verdict = (type: string, a: unknown, b: unknown, side: (typeof sides)[number], openapi: string) =>
    contentVerdict(parsedDoc(openapi), { [type]: a }, parsedDoc(openapi), { [type]: b }, side);

  describe.each(versions)('OpenAPI %s', (openapi) => {
    it.each(parsed)('reads an omitted schema beside %s as each value', (_, schema) => {
      for (const none of [{}, { schema: {} }]) {
        // A first schema for a body that had none.
        expect(verdict(media, none, { schema }, 'response', openapi)).toBe('additive');
        expect(verdict(media, { schema }, none, 'response', openapi)).toBe('breaking');
        expect(verdict(media, none, { schema }, 'payload', openapi)).toBe('additive');
        expect(verdict(media, { schema }, none, 'payload', openapi)).toBe('breaking');
        expect(verdict(media, none, { schema }, 'request', openapi)).toBe('breaking');
        expect(verdict(media, { schema }, none, 'request', openapi)).toBe('additive');
        expect(verdict(media, none, { schema }, 'reply', openapi)).toBe('breaking');
        expect(verdict(media, { schema }, none, 'reply', openapi)).toBe('additive');
      }
    });

    it.each(parsed)('compares %s as declared, as under JSON', (_, schema) => {
      const others = [
        {},
        { schema: {} },
        { schema: binary },
        { schema: { type: 'string' } },
        { schema: { maxLength: 5 } },
      ];
      for (const other of others) {
        for (const side of sides) {
          expect(verdict(media, other, { schema }, side, openapi)).toBe(
            verdict(json, other, { schema }, side, openapi),
          );
          expect(verdict(media, { schema }, other, side, openapi)).toBe(
            verdict(json, { schema }, other, side, openapi),
          );
        }
      }
    });

    it('keeps the raw bytes reading while no version declares a parsed value', () => {
      const bytes = [{}, { schema: {} }, { schema: binary }, { schema: { type: 'string' } }, { schema: fileRef }];
      for (const a of bytes)
        for (const b of bytes) for (const side of sides) expect(verdict(media, a, b, side, openapi)).toBeUndefined();
    });
  });
});

describe.each(['application/octet-stream', 'application/pdf', 'image/png', 'image/tiff'])(
  'a media type that can name only bytes: %s (#1077)',
  (media) => {
    it.each(versions)('reads an omitted schema beside an object as a byte string (%s)', (openapi) => {
      for (const none of [{}, { schema: {} }]) {
        for (const schema of [item, itemRef, { oneOf: [item] }, { type: 'array', items: {} }, { type: 'integer' }]) {
          for (const side of sides) {
            const doc = parsedDoc(openapi);
            expect(contentVerdict(doc, { [media]: none }, doc, { [media]: { schema } }, side)).toBe('breaking');
            expect(contentVerdict(doc, { [media]: { schema } }, doc, { [media]: none }, side)).toBe('breaking');
          }
        }
      }
    });
  },
);

it('gives one answer for a media type that can name only bytes and for the differ (#1077)', () => {
  const doc = parsedDoc('3.1.0');
  const types = [
    'application/octet-stream',
    'application/pdf',
    'image/png',
    'image/tiff',
    'application/zip',
    'application/cbor',
    'audio/mpeg',
  ];
  for (const media of types) {
    const added = contentVerdict(doc, { [media]: {} }, doc, { [media]: { schema: item } }, 'response');
    expect([media, added]).toEqual([media, isBytesOnlyMediaType(media) ? 'breaking' : 'additive']);
  }
});
