import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up G25 of #815 and #820, on the public-client surface. The parser
 * reads an empty `oneOf`, `anyOf` or `allOf` as `unknown`, inline and as a
 * component. Before, a `$ref` to a component with an empty `oneOf` or
 * `anyOf` was a union of no variant, and an inline empty `oneOf` body was
 * one too. The surface read each as a union with no marked variant, and
 * dropped its media type beside a body that kept the operation.
 *
 * Now such a body is not a union. It keeps no operation, and it stays as
 * written in an operation that another media type keeps, as each body that
 * is not a union does. The oracle of this file: the surface of a document
 * with an empty list is the surface of the same document with `{}` in the
 * place of the schema.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];
const KEYWORDS = ['oneOf', 'anyOf', 'allOf'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const MULTIPART_TYPE = 'multipart/form-data';
const MARK = { 'x-public-client': true };
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are the subject of `test/parser/empty-composition-keywords.test.ts`. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g25-surface-'));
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

/** The surface of `spec`. A second run with the same options must give the same result. */
function narrow(spec: ApiSpec, options?: PublicClientOptions): PublicClientSurface {
  const before = JSON.stringify(spec);
  const surface = toPublicClientSurface(spec, undefined, options);
  expect(JSON.stringify(spec)).toBe(before);
  expect(toPublicClientSurface(surface.spec, surface.operationHints, options)).toEqual(surface);
  return surface;
}

type Schema = Record<string, unknown>;
const schemaRef = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const STRING = { type: 'string' };
const animal = (version: Version, kind: string, extra: Schema = {}): Schema => ({
  type: 'object',
  required: ['kind'],
  properties: {
    kind: version === '3.0.3' ? { type: 'string', enum: [kind] } : { type: 'string', const: kind },
    name: STRING,
    [SECRET]: STRING,
  },
  ...extra,
});
const oneOf = (...names: string[]): Schema => ({ oneOf: names.map(schemaRef) });

interface Doc {
  openapi: Version;
  content: Record<string, unknown>;
  schemas?: Schema;
  operation?: Schema;
}

/** `POST /pets` with one schema for each media type of `content`. */
function petsDoc({ openapi, content, schemas, operation }: Doc): Schema {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: {
            content: Object.fromEntries(Object.entries(content).map(([type, schema]) => [type, { schema }])),
          },
          responses: { 204: { description: 'ok' } },
          ...operation,
        },
      },
    },
    components: {
      schemas: {
        Bird: animal(openapi, 'bird'),
        Cat: animal(openapi, 'cat'),
        Dog: animal(openapi, 'dog', MARK),
        BirdOrCat: oneOf('Bird', 'Cat'),
        CatOrBird: oneOf('Cat', 'Bird'),
        DogOrBird: oneOf('Dog', 'Bird'),
        ...schemas,
      },
    },
  };
}

function show(type: TypeRef | undefined, models: Model[]): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner, models)} | null`;
  if (type.kind === 'union') return `inline (${type.variants.map((v) => show(v, [])).join(' | ')})`;
  if (type.kind === 'model') {
    const variants = models.find((m) => m.name === type.name)?.variants;
    return variants ? `${type.name} (${variants.map((v) => show(v, [])).join(' | ')})` : type.name;
  }
  if (type.kind === 'primitive') return type.type;
  return type.kind;
}

const opsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
/** One line for each media type of each operation, and the media type that `requestBody` is read from. */
const bodies = (spec: ApiSpec): string[] =>
  opsOf(spec).map(
    (o) =>
      `${o.httpMethod.toUpperCase()} ${o.path} [${o.requestBodyContentType ?? 'none'}]: ` +
      (o.requestBodyContents ?? []).map((c) => `${c.contentType}: ${show(c.type, spec.models)}`).join('; '),
  );

/** How a document writes the schema: in the media type, or as the component `Nothing` with a `$ref` to it. */
const SPELLINGS = [
  ['inline', (schema: Schema) => ({ body: schema, schemas: {} })],
  ['as a component', (schema: Schema) => ({ body: schemaRef('Nothing'), schemas: { Nothing: schema } })],
] as const;

// ---------------------------------------------------------------------------
// A body that is an empty list
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g25: a request body that is an empty list, OpenAPI %s', (openapi) => {
  describe.each(SPELLINGS)('written %s', (_spelling, write) => {
    describe.each(KEYWORDS)('%s: []', (keyword) => {
      const { body, schemas } = write({ [keyword]: [] });
      const nothing = write({});

      it('is `unknown`, and keeps no operation', async () => {
        const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: body }, schemas }));
        expect(bodies(input)).toEqual([`POST /pets [${JSON_TYPE}]: ${JSON_TYPE}: unknown`]);
        expect(input.models.map((m) => m.name)).not.toContain('Nothing');
        expect(narrow(input).spec.services).toEqual([]);
        expect(narrow(input, OMIT).spec.services).toEqual([]);
      });

      it('stays as written beside a body that keeps the operation, in each order', async () => {
        const first = await parse(
          petsDoc({ openapi, content: { [JSON_TYPE]: body, [FORM_TYPE]: schemaRef('DogOrBird') }, schemas }),
        );
        // Before, the run dropped the JSON media type here, and read `requestBody` from the form body.
        expect(bodies(narrow(first).spec)).toEqual([
          `POST /pets [${JSON_TYPE}]: ${JSON_TYPE}: unknown; ${FORM_TYPE}: DogOrBird (Dog)`,
        ]);
        const second = await parse(
          petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('DogOrBird'), [FORM_TYPE]: body }, schemas }),
        );
        expect(bodies(narrow(second).spec)).toEqual([
          `POST /pets [${JSON_TYPE}]: ${JSON_TYPE}: DogOrBird (Dog); ${FORM_TYPE}: unknown`,
        ]);
      });

      it('gives the surface of the document with `{}` in its place, without and with omitFields', async () => {
        for (const content of [
          { [JSON_TYPE]: body },
          { [JSON_TYPE]: body, [FORM_TYPE]: schemaRef('DogOrBird') },
          { [JSON_TYPE]: schemaRef('DogOrBird'), [FORM_TYPE]: body },
          { [JSON_TYPE]: schemaRef('CatOrBird'), [MULTIPART_TYPE]: body, [FORM_TYPE]: schemaRef('DogOrBird') },
        ]) {
          const swap = (value: unknown) => (value === body ? nothing.body : value);
          const blank = Object.fromEntries(Object.entries(content).map(([type, value]) => [type, swap(value)]));
          const written = await parse(petsDoc({ openapi, content, schemas }));
          const expected = await parse(petsDoc({ openapi, content: blank, schemas: nothing.schemas }));
          expect(written).toEqual(expected);
          expect(narrow(written)).toEqual(narrow(expected));
          expect(narrow(written, OMIT)).toEqual(narrow(expected, OMIT));
        }
      });

      it('stays as written in an operation that carries the mark', async () => {
        const input = await parse(
          petsDoc({
            openapi,
            content: { [JSON_TYPE]: body, [FORM_TYPE]: schemaRef('CatOrBird') },
            schemas,
            operation: MARK,
          }),
        );
        const { spec } = narrow(input);
        expect(bodies(spec)).toEqual(bodies(input));
        expect(bodies(spec)).toEqual([
          `POST /pets [${JSON_TYPE}]: ${JSON_TYPE}: unknown; ${FORM_TYPE}: CatOrBird (Cat | Bird)`,
        ]);
      });
    });
  });

  it('drops two media types that are unions with no marked variant, and keeps the third', async () => {
    // The row of #814 with this name had a component with an empty `oneOf` as the second union.
    // That component is `unknown` now. This row has a union with variants in its place.
    const content = {
      [JSON_TYPE]: schemaRef('CatOrBird'),
      [MULTIPART_TYPE]: schemaRef('BirdOrCat'),
      [FORM_TYPE]: schemaRef('DogOrBird'),
    };
    const surface = narrow(await parse(petsDoc({ openapi, content })));
    expect(bodies(surface.spec)).toEqual([`POST /pets [${FORM_TYPE}]: ${FORM_TYPE}: DogOrBird (Dog)`]);
    // The surface is the surface of the document without the two media types.
    const byHand = narrow(await parse(petsDoc({ openapi, content: { [FORM_TYPE]: schemaRef('DogOrBird') } })));
    expect(surface).toEqual(byHand);
  });

  it('reads a component with an empty list as a variant without a model: the narrowed union drops it', async () => {
    for (const keyword of KEYWORDS) {
      const input = await parse(
        petsDoc({
          openapi,
          content: { [JSON_TYPE]: schemaRef('Wrap') },
          schemas: { Nothing: { [keyword]: [] }, Wrap: oneOf('Dog', 'Nothing', 'Cat') },
        }),
      );
      expect(bodies(input), keyword).toEqual([`POST /pets [${JSON_TYPE}]: ${JSON_TYPE}: Wrap (Dog | unknown | Cat)`]);
      expect(bodies(narrow(input).spec), keyword).toEqual([`POST /pets [${JSON_TYPE}]: ${JSON_TYPE}: Wrap (Dog)`]);
    }
  });
});

describe('#g25: a union that has no variant in the IR is still a union with no marked variant', () => {
  // An empty list is not such a union. A `oneOf` of `null` variants alone is: the parser reads it
  // as a nullable union of no variant, inline and as a component, as before.
  it.each(SPELLINGS)(
    'drops a `oneOf` of one `null` variant, written %s, beside a body that keeps the operation',
    async (_s, write) => {
      const { body, schemas } = write({ oneOf: [{ type: 'null' }] });
      const input = await parse(
        petsDoc({ openapi: '3.1.0', content: { [JSON_TYPE]: body, [FORM_TYPE]: schemaRef('DogOrBird') }, schemas }),
      );
      expect(bodies(narrow(input).spec)).toEqual([`POST /pets [${FORM_TYPE}]: ${FORM_TYPE}: DogOrBird (Dog)`]);
      const alone = await parse(petsDoc({ openapi: '3.1.0', content: { [JSON_TYPE]: body }, schemas }));
      expect(narrow(alone).spec.services).toEqual([]);
    },
  );
});
