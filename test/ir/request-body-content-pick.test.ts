import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { pickRequestBodyContent, requestBodyContentHasSchema } from '../../src/ir/media-type.js';
import type { ApiSpec, Operation, RequestBodyContent, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up F10 (of #814): the pick of the media type that `requestBody` is
 * read from, over the entries of the IR (`pickRequestBodyContent`). It must
 * be the pick that the parser makes for the document that declares only
 * those media types. The parser reads a JSON entry or a form entry only when
 * it declares a schema. Before, an entry of the IR did not say that: an entry
 * without a schema and an entry whose schema says nothing (`{}`) had the type
 * `unknown`. Now the second one has `untypedSchema`.
 */

const UNKNOWN: TypeRef = { kind: 'primitive', type: 'unknown' };
const PET: TypeRef = { kind: 'model', name: 'Pet' };
const entry = (contentType: string, type: TypeRef, more: Partial<RequestBodyContent> = {}): RequestBodyContent => ({
  contentType,
  type,
  ...more,
});

describe('#f10: requestBodyContentHasSchema', () => {
  it('reads a type other than unknown as a schema', () => {
    expect(requestBodyContentHasSchema(entry('application/json', PET))).toBe(true);
    expect(requestBodyContentHasSchema(entry('application/json', { kind: 'union', variants: [] }))).toBe(true);
    expect(requestBodyContentHasSchema(entry('application/json', { kind: 'nullable', inner: UNKNOWN }))).toBe(true);
    expect(requestBodyContentHasSchema(entry('application/json', { kind: 'primitive', type: 'string' }))).toBe(true);
  });

  it('reads the type unknown as no schema, and as a schema with the flag', () => {
    expect(requestBodyContentHasSchema(entry('application/json', UNKNOWN))).toBe(false);
    expect(requestBodyContentHasSchema(entry('application/json', UNKNOWN, { untypedSchema: true }))).toBe(true);
    expect(requestBodyContentHasSchema(entry('application/json', UNKNOWN, { description: 'Any value.' }))).toBe(false);
  });
});

describe('#f10: pickRequestBodyContent', () => {
  it('reads a JSON entry or a form entry only with a schema, and a binary or text entry with or without one', () => {
    const jsonWithout = entry('application/json', UNKNOWN);
    const form = entry('application/x-www-form-urlencoded', PET);
    const binary = entry('application/octet-stream', { kind: 'primitive', type: 'string', format: 'binary' });
    expect(pickRequestBodyContent([jsonWithout, form, binary])).toEqual({
      entry: form,
      essence: 'application/x-www-form-urlencoded',
      encoding: 'form-urlencoded',
    });
    expect(pickRequestBodyContent([jsonWithout, binary])?.entry).toBe(binary);
    expect(pickRequestBodyContent([jsonWithout])).toBeUndefined();
    expect(pickRequestBodyContent([])).toBeUndefined();
  });

  it('reads a JSON entry whose schema says nothing: the entry says that it declares a schema', () => {
    const jsonEmpty = entry('application/vnd.pet+json; charset=utf-8', UNKNOWN, { untypedSchema: true });
    const form = entry('application/x-www-form-urlencoded', PET);
    const picked = pickRequestBodyContent([form, jsonEmpty]);
    expect(picked).toEqual({ entry: jsonEmpty, essence: 'application/vnd.pet+json', encoding: 'json' });
    expect(picked?.entry).toBe(jsonEmpty);
  });

  it('reads an IR without the flag as before: the type unknown is an entry without a schema', () => {
    const json = entry('application/json', UNKNOWN);
    const multipart = entry('multipart/form-data', UNKNOWN);
    const form = entry('application/x-www-form-urlencoded', PET);
    expect(pickRequestBodyContent([json, multipart, form])?.entry).toBe(form);
  });

  it('does not read a media type that the parser does not read, with the flag or without it', () => {
    const contents = [
      entry('application/xml', UNKNOWN, { untypedSchema: true }),
      entry('text/csv', PET),
      entry('application/*+json', UNKNOWN, { untypedSchema: true }),
    ];
    expect(pickRequestBodyContent(contents)).toBeUndefined();
  });

  it('keeps the order of the parser: JSON, a +json type, multipart, form, binary, text, and document order in one tier', () => {
    const tiers = [
      entry('text/plain', UNKNOWN, { untypedSchema: true }),
      entry('application/octet-stream', UNKNOWN, { untypedSchema: true }),
      entry('application/x-www-form-urlencoded', UNKNOWN, { untypedSchema: true }),
      entry('multipart/form-data', UNKNOWN, { untypedSchema: true }),
      entry('application/b+json', UNKNOWN, { untypedSchema: true }),
      entry('application/a+json', UNKNOWN, { untypedSchema: true }),
      entry('APPLICATION/JSON; charset=utf-8', UNKNOWN, { untypedSchema: true }),
    ];
    const order: string[] = [];
    for (let rest = tiers; rest.length > 0;) {
      const picked = pickRequestBodyContent(rest)!;
      order.push(`${picked.entry.contentType} (${picked.encoding})`);
      rest = rest.filter((content) => content !== picked.entry);
    }
    expect(order).toEqual([
      'APPLICATION/JSON; charset=utf-8 (json)',
      'application/b+json (json)',
      'application/a+json (json)',
      'multipart/form-data (form-data)',
      'application/x-www-form-urlencoded (form-urlencoded)',
      'application/octet-stream (binary)',
      'text/plain (text)',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The oracle: the pick over a part of the entries of the IR is the pick of the parser for the
// document that declares only those media types.
// ---------------------------------------------------------------------------

let dir: Promise<string> | undefined;
afterAll(async () => {
  if (dir) await fs.rm(await dir, { recursive: true, force: true });
});

const parsed = new Map<string, Promise<ApiSpec>>();
/** The IR of `doc`, parsed one time for each document. The warnings of the parser are not a subject of these tests. */
function parse(doc: unknown): Promise<ApiSpec> {
  const text = JSON.stringify(doc);
  let result = parsed.get(text);
  if (!result) {
    const index = parsed.size;
    result = (async () => {
      dir ??= fs.mkdtemp(path.join(os.tmpdir(), 'oagen-f10-pick-'));
      const file = path.join(await dir, `spec-${index}.json`);
      await fs.writeFile(file, text);
      return parseSpec(file);
    })();
    parsed.set(text, result);
  }
  return result;
}

const MEDIA_TYPES = [
  'application/json',
  'application/vnd.pet+json',
  'multipart/form-data',
  'application/x-www-form-urlencoded',
  'application/octet-stream',
  'text/plain',
  'application/xml',
];
/** A Media Type Object of each kind. Each schema with a text has a text of its own. */
const KINDS: Record<string, (mediaType: string) => Record<string, unknown>> = {
  'no schema': () => ({}),
  'the schema {}': () => ({ schema: {} }),
  'a schema with a text only': (mediaType) => ({ schema: { description: `Any value as ${mediaType}.` } }),
  'a typed schema with a text': (mediaType) => ({ schema: { type: 'string', description: `A pet as ${mediaType}.` } }),
  'a $ref': () => ({ schema: { $ref: '#/components/schemas/Pet' } }),
};
/**
 * Schemas whose type is not in the schema of the entry. A pointer into a component is a pending
 * reference until the parser settles it, after it reads each operation. The review of this
 * follow-up found that a pointer to `{}` got no flag, and the pick did not read its entry.
 */
const REFERENCE_KINDS: Record<string, (mediaType: string) => Record<string, unknown>> = {
  'a pointer to a property that says nothing': () => ({
    schema: { $ref: '#/components/schemas/Pet/properties/anything' },
  }),
  'a pointer to a property with a type': () => ({ schema: { $ref: '#/components/schemas/Pet/properties/name' } }),
  'a pointer with a text beside it': (mediaType) => ({
    schema: { $ref: '#/components/schemas/Pet/properties/anything', description: `Any value as ${mediaType}.` },
  }),
  'a $ref to a component that says nothing': () => ({ schema: { $ref: '#/components/schemas/Anything' } }),
};
const BASE_KINDS = Object.keys(KINDS);
Object.assign(KINDS, REFERENCE_KINDS);
const OWN: Array<Record<string, unknown>> = [{}, { description: 'The pet to add.' }];

type Declared = Array<[mediaType: string, kind: string]>;
const document = (openapi: string, own: Record<string, unknown>, declared: Declared) => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets': {
      post: {
        operationId: 'createPet',
        tags: ['Pets'],
        requestBody: {
          ...own,
          content: Object.fromEntries(declared.map(([mediaType, kind]) => [mediaType, KINDS[kind](mediaType)])),
        },
        responses: { 204: { description: 'Done' } },
      },
    },
  },
  components: {
    schemas: { Pet: { type: 'object', properties: { name: { type: 'string' }, anything: {} } }, Anything: {} },
  },
});
const operationOf = (spec: ApiSpec): Operation => spec.services[0].operations[0];

/** The four fields that the parser reads from the media types of a body. */
const fieldsOf = (op: Operation) => ({
  requestBody: op.requestBody,
  requestBodyEncoding: op.requestBodyEncoding,
  requestBodyContentType: op.requestBodyContentType,
  requestBodyDescription: op.requestBodyDescription,
});
/** The same four fields, from a pick over entries of the IR. */
function fieldsFrom(contents: RequestBodyContent[]) {
  const picked = pickRequestBodyContent(contents);
  return {
    requestBody: picked?.entry.type,
    requestBodyEncoding: picked?.encoding,
    requestBodyContentType: picked?.essence,
    // With no pick, each entry has the text of the Request Body Object only.
    requestBodyDescription: (picked?.entry ?? contents[0])?.description,
  };
}

/** Checks one document: the pick over all its entries, and the pick over each one of them alone. */
async function check(
  openapi: string,
  own: Record<string, unknown>,
  declared: Declared,
  parts: Declared[],
): Promise<void> {
  const label = `${JSON.stringify(own)} ${declared.map((d) => d.join(': ')).join(' + ')}`;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const op = operationOf(await parse(document(openapi, own, declared)));
    const contents = op.requestBodyContents ?? [];
    // The pick over all the entries is the entry of `requestBody`.
    const picked = pickRequestBodyContent(contents);
    expect(picked?.entry, label).toBe(contents.find((content) => content.type === op.requestBody));
    expect(fieldsFrom(contents), label).toEqual(fieldsOf(op));
    for (const part of parts) {
      const byHand = operationOf(await parse(document(openapi, own, part)));
      const kept = contents.filter((content) => part.some(([mediaType]) => mediaType === content.contentType));
      expect(kept, `${label}: the entries of ${part.map((d) => d[0]).join(', ')}`).toEqual(byHand.requestBodyContents);
      expect(fieldsFrom(kept), `${label}: the pick over ${part.map((d) => d[0]).join(', ')}`).toEqual(fieldsOf(byHand));
    }
  } finally {
    warn.mockRestore();
  }
}

describe.each(['3.0.3', '3.1.0'])(
  '#f10: the pick over entries of the IR is the pick of the parser, OpenAPI %s',
  (openapi) => {
    const kinds = BASE_KINDS;

    it.each(MEDIA_TYPES)('for each pair of media types that has %s first', async (first) => {
      for (const own of OWN) {
        for (const second of MEDIA_TYPES) {
          if (second === first) continue;
          for (const a of kinds) {
            for (const b of kinds) {
              const declared: Declared = [
                [first, a],
                [second, b],
              ];
              await check(openapi, own, declared, [[declared[0]], [declared[1]]]);
            }
          }
        }
      }
    });

    it.each(Object.keys(REFERENCE_KINDS))(
      'for %s under each media type, before and after another entry',
      async (reference) => {
        const others = ['no schema', 'a typed schema with a text', reference];
        const beside = ['application/json', 'application/x-www-form-urlencoded', 'application/xml'];
        for (const own of OWN) {
          for (const first of MEDIA_TYPES) {
            for (const second of beside) {
              if (second === first) continue;
              for (const other of others) {
                const declared: Declared = [
                  [first, reference],
                  [second, other],
                ];
                await check(openapi, own, declared, [[declared[0]], [declared[1]]]);
                const exchanged: Declared = [declared[1], declared[0]];
                if (other !== reference) await check(openapi, own, exchanged, [[exchanged[0]], [exchanged[1]]]);
              }
            }
          }
        }
      },
    );

    it('for three media types: each one alone, and each two of them', async () => {
      const triples: Declared[] = [
        [
          ['application/json', 'a $ref'],
          ['application/vnd.pet+json', 'the schema {}'],
          ['application/x-www-form-urlencoded', 'a typed schema with a text'],
        ],
        [
          ['application/x-www-form-urlencoded', 'a typed schema with a text'],
          ['application/vnd.pet+json', 'a schema with a text only'],
          ['application/json', 'no schema'],
        ],
        [
          ['application/xml', 'a typed schema with a text'],
          ['text/plain', 'no schema'],
          ['application/octet-stream', 'the schema {}'],
        ],
        [
          ['application/json', 'no schema'],
          ['multipart/form-data', 'no schema'],
          ['application/xml', 'the schema {}'],
        ],
        [
          ['application/json', 'a $ref'],
          ['application/vnd.pet+json', 'a pointer to a property that says nothing'],
          ['application/x-www-form-urlencoded', 'a typed schema with a text'],
        ],
        [
          ['application/x-www-form-urlencoded', 'a pointer to a property that says nothing'],
          ['multipart/form-data', 'a $ref to a component that says nothing'],
          ['application/json', 'a pointer to a property with a type'],
        ],
      ];
      for (const own of OWN) {
        for (const [a, b, c] of triples) {
          await check(openapi, own, [a, b, c], [[a], [b], [c], [a, b], [a, c], [b, c]]);
        }
      }
    });
  },
);
