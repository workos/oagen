import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { contentVerdict } from '../../src/differ/wire-content.js';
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
