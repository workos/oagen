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

    it.each(['response', 'request'] as const)(
      'keeps the children of a discriminator beside a null member on a %s',
      (side) => {
        // A parent is not a byte string, so its null member stays.
        const nullable = { [media]: { schema: { oneOf: [{ $ref: pet }, { type: 'null' }] } } };
        const before = pets({ type: 'string' });
        const after = pets({ type: 'integer' });
        expect(contentVerdict(before, nullable, after, nullable, side)).toBe('breaking');
        expect(contentVerdict(before, nullable, before, nullable, side)).toBeUndefined();
        expect(contentVerdict(before, content(media), after, nullable, side)).toBe('breaking');
        expect(contentVerdict(before, nullable, after, content(media), side)).toBe('breaking');
      },
    );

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

// Follow-up of #1077: `null` cannot travel as raw bytes, so the null marker
// of a byte string says nothing.
const nothing = { type: 'null' };
const nullFile = { ...binary, nullable: true };
const markedDoc = (openapi: string) => ({
  openapi,
  components: { schemas: { File: binary, NullFile: nullFile, Nothing: nothing, Item: item } },
});
// Each entry declares the bytes with a null marker.
const marked = [
  { schema: nullFile },
  { schema: { type: ['string', 'null'], format: 'binary' } },
  { schema: { type: ['null', 'string'] } },
  { schema: { type: 'string', nullable: true } },
  { schema: { nullable: true } },
  { schema: { format: 'binary', nullable: true } },
  { schema: { $ref: '#/components/schemas/NullFile' } },
  { schema: { allOf: [fileRef], nullable: true } },
  { schema: { oneOf: [binary, nothing] } },
  { schema: { anyOf: [nothing, fileRef] } },
  { schema: { oneOf: [binary, { const: null }] } },
  { schema: { oneOf: [binary, { enum: [null] }] } },
  { schema: { oneOf: [binary, { $ref: '#/components/schemas/Nothing' }] } },
  { schema: { oneOf: [binary, nothing, nothing] } },
  { schema: { oneOf: [binary], nullable: true } },
  { schema: { oneOf: [{ oneOf: [binary, nothing] }] } },
  { schema: { oneOf: [{ type: ['string', 'null'], format: 'binary' }, nothing] } },
  { schema: { oneOf: [{}, nothing] } },
];
// Each entry declares the bytes without a marker.
const unmarked = [
  {},
  { schema: {} },
  { schema: binary },
  { schema: { type: 'string' } },
  { schema: fileRef },
  { schema: { contentMediaType: 'application/zip' } },
  { schema: { oneOf: [binary] } },
];
const bytes = [...unmarked, ...marked];

describe.each([
  'application/zip',
  'audio/mpeg',
  'application/cbor',
  'application/octet-stream',
  'application/pdf',
  'image/png',
])('the null marker under %s (follow-up of #1077)', (media) => {
  const verdict = (a: object, b: object, side: (typeof sides)[number], openapi = '3.1.0') =>
    contentVerdict(markedDoc(openapi), { [media]: a }, markedDoc(openapi), { [media]: b }, side);

  describe.each(versions)('OpenAPI %s', (openapi) => {
    it.each(sides)('reads the marker on a %s as no change, in the two directions', (side) => {
      for (const body of marked) {
        for (const other of marked) expect(verdict(body, other, side, openapi)).toBeUndefined();
        for (const other of unmarked) {
          expect(verdict(body, other, side, openapi)).toBeUndefined();
          expect(verdict(other, body, side, openapi)).toBeUndefined();
        }
      }
    });
  });

  it.each(sides)('keeps contentEncoding beside the marker breaking on a %s', (side) => {
    const encoded = { type: 'string', contentEncoding: 'base64' };
    for (const schema of [
      { ...encoded, type: ['string', 'null'] },
      { ...encoded, nullable: true },
      { oneOf: [encoded, nothing] },
    ]) {
      for (const other of bytes) {
        expect(verdict({ schema }, other, side)).toBe('breaking');
        expect(verdict(other, { schema }, side)).toBe('breaking');
      }
      // The marker is no change beside the same encoding.
      expect(verdict({ schema }, { schema: encoded }, side)).toBeUndefined();
      expect(verdict({ schema: encoded }, { schema }, side)).toBeUndefined();
    }
  });

  it.each(['byte', 'base64'])('keeps the OpenAPI 3.0 format %s beside the marker an encoding', (format) => {
    const encoded = { type: 'string', format };
    for (const side of sides) {
      for (const other of bytes) {
        expect(verdict({ schema: { ...encoded, nullable: true } }, other, side, '3.0.3')).toBe('breaking');
        expect(verdict(other, { schema: { ...encoded, nullable: true } }, side, '3.0.3')).toBe('breaking');
      }
      expect(verdict({ schema: encoded }, { schema: { ...encoded, nullable: true } }, side, '3.0.3')).toBeUndefined();
      expect(verdict({ schema: { ...encoded, nullable: true } }, { schema: encoded }, side, '3.0.3')).toBeUndefined();
    }
  });

  it('keeps a limit beside the marker', () => {
    const short = { ...binary, maxLength: 32 };
    for (const schema of [
      { ...short, type: ['string', 'null'] },
      { ...short, nullable: true },
      { oneOf: [short, nothing] },
      { nullable: true, maxLength: 32 },
    ]) {
      for (const other of bytes) {
        expect(verdict(other, { schema }, 'response')).toBe('additive');
        expect(verdict({ schema }, other, 'response')).toBe('breaking');
        expect(verdict(other, { schema }, 'request')).toBe('breaking');
        expect(verdict({ schema }, other, 'request')).toBe('additive');
      }
      expect(verdict({ schema }, { schema: short }, 'response')).toBeUndefined();
      expect(verdict({ schema: short }, { schema }, 'request')).toBeUndefined();
    }
  });

  // The marked byte string is the same body as the byte string. Thus the
  // two give one result against a third declaration.
  it.each(sides)('compares each declaration of the bytes on a %s with a schema that accepts only null', (side) => {
    for (const schema of [
      nothing,
      { type: ['null'] },
      { const: null },
      { enum: [null] },
      { $ref: '#/components/schemas/Nothing' },
      { oneOf: [nothing] },
      { oneOf: [nothing, nothing] },
      { anyOf: [false, nothing] },
      { type: ['string', 'null'], const: null },
      { type: ['string', 'null'], enum: [null] },
    ]) {
      for (const other of bytes) {
        expect(verdict(other, { schema }, side)).toBe('breaking');
        expect(verdict({ schema }, other, side)).toBe('breaking');
      }
    }
  });

  it('stops at a union with a null member that refers to itself', () => {
    const self = { $ref: '#/components/schemas/Loop' };
    for (const loop of [
      { oneOf: [self, nothing] },
      { anyOf: [nothing, self], nullable: true },
      { oneOf: [binary, { oneOf: [self, nothing] }] },
      { oneOf: [{ allOf: [self] }, nothing] },
    ]) {
      const doc = { openapi: '3.1.0', components: { schemas: { Loop: loop } } };
      const run = (a: object, b: object, side: (typeof sides)[number]) =>
        contentVerdict(doc, { [media]: a }, doc, { [media]: b }, side);
      for (const side of sides) {
        expect(run({ schema: self }, { schema: self }, side)).toBeUndefined();
        // The marker of the other version does not change the result.
        for (const other of marked.slice(0, 4)) {
          expect(run({ schema: self }, other, side)).toBe(run({ schema: self }, {}, side));
          expect(run(other, { schema: self }, side)).toBe(run({}, { schema: self }, side));
        }
      }
    }
  });

  it('reads a list of strings with null as the list of those strings', () => {
    const list = { schema: { enum: ['a', null] } };
    const typed = { schema: { type: ['string', 'null'], enum: ['a', null] } };
    const flagged = { schema: { type: 'string', nullable: true, enum: ['a', null] } };
    const plain = [{ schema: { enum: ['a'] } }, { schema: { type: 'string', enum: ['a'] } }];
    for (const body of [list, typed, flagged]) {
      for (const other of [
        ...plain,
        list,
        typed,
        flagged,
        { schema: { type: 'string', nullable: true, enum: ['a'] } },
      ]) {
        for (const side of sides) {
          expect(verdict(body, other, side)).toBeUndefined();
          expect(verdict(other, body, side)).toBeUndefined();
        }
      }
      // A new value of the list stays a change.
      const more = { schema: { type: 'string', enum: ['a', 'b'] } };
      expect(verdict(body, more, 'response')).toBe('breaking');
      expect(verdict(more, body, 'response')).toBe('additive');
    }
    // A list with a number is not a list of byte strings.
    expect(verdict({ schema: { enum: [1] } }, { schema: { enum: [1, null] } }, 'response')).toBe('breaking');
    expect(verdict({ schema: { enum: [1, null] } }, { schema: { enum: [1] } }, 'response')).toBe('additive');
  });

  it('reads an omitted schema with a marker beside an object as an omitted schema', () => {
    for (const schema of [{ nullable: true }, { oneOf: [{}, nothing] }, { anyOf: [nothing, {}] }]) {
      for (const side of directions) {
        for (const none of [{}, { schema: {} }]) {
          expect(verdict({ schema }, { schema: item }, side)).toBe(verdict(none, { schema: item }, side));
          expect(verdict({ schema: item }, { schema }, side)).toBe(verdict({ schema: item }, none, side));
        }
      }
      // A byte string is not an object, where the media type can name only
      // bytes. Another raw bytes media type compares the declared schemas.
      const only = isBytesOnlyMediaType(media);
      expect(verdict({ schema }, { schema: item }, 'response')).toBe(only ? 'breaking' : 'additive');
      expect(verdict({ schema: item }, { schema }, 'response')).toBe('breaking');
      expect(verdict({ schema }, { schema: item }, 'request')).toBe('breaking');
      expect(verdict({ schema: item }, { schema }, 'request')).toBe(only ? 'breaking' : 'additive');
    }
  });

  it.each(directions)('keeps the marker of a declaration that is not a byte string on a %s', (side) => {
    const [added, removed] = side === 'response' ? ['breaking', 'additive'] : ['additive', 'breaking'];
    const field = (name: object) => ({ type: 'object', required: ['name'], properties: { name } });
    const pairs: Array<[object, object, string?]> = [
      [{ type: 'object' }, { type: ['object', 'null'] }],
      [item, { ...item, nullable: true }, '3.0.3'],
      [itemRef, { oneOf: [itemRef, nothing] }],
      [{ type: 'integer' }, { type: ['integer', 'null'] }],
      [field({ type: 'string' }), field({ type: ['string', 'null'] })],
      [field(binary), field({ ...binary, nullable: true }), '3.0.3'],
    ];
    for (const [plain, nullable, openapi] of pairs) {
      expect(verdict({ schema: plain }, { schema: nullable }, side, openapi)).toBe(added);
      expect(verdict({ schema: nullable }, { schema: plain }, side, openapi)).toBe(removed);
    }
  });

  it('keeps a union with a null member and two other members as written', () => {
    const two = [binary, { type: 'string', maxLength: 5 }];
    const plain = { schema: { anyOf: two } };
    const nullable = { schema: { anyOf: [...two, nothing] } };
    expect(verdict(plain, nullable, 'response')).toBe('breaking');
    expect(verdict(nullable, plain, 'response')).toBe('additive');
    expect(verdict(plain, nullable, 'request')).toBe('additive');
    expect(verdict(nullable, plain, 'request')).toBe('breaking');
  });
});

it.each([
  'application/json',
  'application/x-amz-json-1.1',
  'text/plain',
  'image/svg+xml',
  'image/*',
  'application/*',
  '*/*',
])('keeps the null marker significant under %s (follow-up of #1077)', (media) => {
  const verdict = (a: object, b: object, side: (typeof directions)[number]) =>
    contentVerdict(markedDoc('3.1.0'), { [media]: a }, markedDoc('3.1.0'), { [media]: b }, side);
  const plain = { schema: binary };
  for (const schema of [nullFile, { type: ['string', 'null'], format: 'binary' }, { oneOf: [binary, nothing] }]) {
    expect(verdict(plain, { schema }, 'response')).toBe('breaking');
    expect(verdict({ schema }, plain, 'response')).toBe('additive');
    expect(verdict(plain, { schema }, 'request')).toBe('additive');
    expect(verdict({ schema }, plain, 'request')).toBe('breaking');
  }
});

it.each(['application/octet-stream', 'application/pdf'])(
  'reads the null marker as no change in the SDK report of a response under %s (follow-up of #1077)',
  async (media) => {
    const plain = await response(media, binary);
    const cases: Array<[unknown, string]> = [
      [nullFile, '3.0.3'],
      [{ type: ['string', 'null'], format: 'binary' }, '3.1.0'],
      [{ oneOf: [binary, nothing] }, '3.1.0'],
    ];
    for (const [schema, openapi] of cases) {
      const nullable = await response(media, schema, openapi);
      expect(compare(plain, nullable)).toEqual({ sdk: [], wire: undefined });
      expect(compare(nullable, plain)).toEqual({ sdk: [], wire: undefined });
    }
  },
);
