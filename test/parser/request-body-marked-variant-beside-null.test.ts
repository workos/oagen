import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { isPublicClient } from '../../src/ir/public-client.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up G05 of #820: a request body that is one variant beside `null`.
 *
 * The parser reads a nullable wrapper around one variant as that variant
 * under a nullable wrapper: `oneOf: [{ $ref: Dog }, { type: 'null' }]` was
 * `nullable<Dog>`, which is no union. The same body without the `null` is a
 * union of one variant. The public-client surface keeps an operation
 * through the variant models of a union body that carry `x-public-client:
 * true`, so the mark on `Dog` kept the operation without the `null` only.
 *
 * Now a variant with the mark stops the collapse of the wrapper. The oracle
 * of this file: the IR of the document with `null` is the IR of the same
 * document without `null`, with a nullable wrapper around the body. A
 * wrapper around a variant without the mark is typed as before, so a
 * document with no mark gives the IR that it gave.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
const KEYWORDS = ['oneOf', 'anyOf'] as const;
type Keyword = (typeof KEYWORDS)[number];
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const POSITIONS = [
  ['the JSON body', JSON_TYPE],
  ['the form body', FORM_TYPE],
] as const;
const MARK = { 'x-public-client': true };
const NULL = { type: 'null' };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

interface Parsed {
  spec: ApiSpec;
  warnings: string[];
}

/** The IR of `doc` and each warning of the parser. */
async function parse(doc: unknown): Promise<Parsed> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g05-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    return { spec: await parseSpec(file), warnings };
  } finally {
    console.warn = warn;
  }
}

type Schema = Record<string, unknown>;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str = { type: 'string' };
const obj = (properties: Schema, extra: Schema = {}): Schema => ({ type: 'object', properties, ...extra });
/** An object that pins `kind` to one value. */
const animal = (kind: string, extra: Schema = {}): Schema =>
  obj({ kind: { type: 'string', enum: [kind] }, name: str }, { required: ['kind'], ...extra });

/**
 * The components of each document. `Dog`, `Terrier`, `Hound`, `Spaniel`,
 * `Puppy` and `AnyMarked` carry the mark. `Cat`, `Bird`, `Kitten` and
 * `NewPet` do not.
 */
const components = (openapi: string, extra: Schema = {}): Schema => ({
  Bird: animal('bird'),
  Cat: animal('cat'),
  Dog: animal('dog', MARK),
  // A model with a base. The mark is on the component itself.
  Terrier: { allOf: [ref('Cat'), obj({ toy: str })], ...MARK },
  // The mark is in a member of the `allOf` that only annotates the component.
  Hound: { allOf: [ref('Cat'), obj({ scent: str }), MARK] },
  // An alias of a model, with the mark beside the reference.
  Spaniel: { ...ref('Cat'), ...MARK },
  // A component that admits `null` itself.
  Puppy:
    openapi === '3.0.3'
      ? { ...animal('puppy', MARK), nullable: true }
      : { ...animal('puppy', MARK), type: ['object', 'null'] },
  // A model that extends a marked model has no mark of its own.
  Kitten: { allOf: [ref('Dog'), obj({ toy: str })] },
  NewPet: { oneOf: [ref('Dog'), ref('Cat')] },
  AnyMarked: { oneOf: [ref('Cat'), ref('Bird')], ...MARK },
  PetInput: ref('NewPet'),
  Size: { type: 'string', enum: ['small', 'large'] },
  Tags: { type: 'array', items: str },
  Result: obj({ ok: { type: 'boolean' } }),
  ...extra,
});

/** A document with `POST /pets`, which sends `schema` as `mediaType`, and a result model beside it when the body is the form body. */
function petsDoc(openapi: string, mediaType: string, schema: Schema, extra: Schema = {}): Schema {
  const content: Schema = mediaType === JSON_TYPE ? {} : { [JSON_TYPE]: { schema: ref('Result') } };
  content[mediaType] = { schema };
  return {
    openapi,
    info: { title: 'G05', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: { content },
          responses: { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: ref('Result') } } } },
        },
      },
    },
    components: { schemas: components(openapi, extra) },
  };
}

const opOf = (spec: ApiSpec): Operation => spec.services[0].operations[0];
const entryOf = (spec: ApiSpec, mediaType: string): TypeRef | undefined =>
  opOf(spec).requestBodyContents?.find((c) => c.contentType === mediaType)?.type;
const findModel = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);

/** One line for a type: `Dog`, `(Dog)` for a union, `| null` for a nullable wrapper. */
function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner)} | null`;
  if (type.kind === 'array') return `${show(type.items)}[]`;
  if (type.kind === 'union') return `(${type.variants.map(show).join(' | ')})`;
  if (type.kind === 'model' || type.kind === 'enum') return type.name;
  if (type.kind === 'primitive') return type.type;
  return type.kind;
}

/** `spec` with a nullable wrapper around the body of `mediaType`. */
function withNullableBody(spec: ApiSpec, mediaType: string): ApiSpec {
  const copy = structuredClone(spec);
  const op = opOf(copy);
  for (const content of op.requestBodyContents ?? []) {
    if (content.contentType !== mediaType) continue;
    content.type = { kind: 'nullable', inner: content.type };
    if (op.requestBodyContentType === mediaType) op.requestBody = content.type;
  }
  return copy;
}

/** The union keyword `keyword` around `variants`. */
const union = (keyword: Keyword, ...variants: Schema[]): Schema => ({ [keyword]: variants });

/** Each way to write `null` beside the one variant of a union that has no `type`. */
const NULLS: [string, (keyword: Keyword, variant: Schema) => Schema][] = [
  ['a null variant', (k, v) => union(k, v, NULL)],
  ['a null variant before the variant', (k, v) => union(k, NULL, v)],
  ['enum: [null]', (k, v) => union(k, v, { enum: [null] })],
  ['const: null', (k, v) => union(k, v, { const: null })],
  ['two null variants', (k, v) => union(k, NULL, v, { enum: [null] })],
  ['nullable: true', (k, v) => ({ ...union(k, v), nullable: true })],
  ['nullable: true and a null variant', (k, v) => ({ ...union(k, v, NULL), nullable: true })],
];

interface VariantRow {
  name: string;
  variant: Schema;
  /** The body without `null`, as one line. Absent when the parser names the model of the variant from the body. */
  shown?: string;
}

/** A variant of which the model carries the mark. */
const MARKED: VariantRow[] = [
  { name: 'a $ref to a marked component', variant: ref('Dog'), shown: '(Dog)' },
  { name: 'a $ref with text beside it', variant: { ...ref('Dog'), description: 'A dog.' }, shown: '(Dog)' },
  { name: 'an allOf of one $ref', variant: { allOf: [ref('Dog')] }, shown: '(Dog)' },
  { name: 'a marked component with a base', variant: ref('Terrier'), shown: '(Terrier)' },
  { name: 'a component with the mark in a member that annotates it', variant: ref('Hound'), shown: '(Hound)' },
  { name: 'a marked alias of a model', variant: ref('Spaniel'), shown: '(Spaniel)' },
  { name: 'a marked component that admits null', variant: ref('Puppy'), shown: '(Puppy | null)' },
  { name: 'a marked union component', variant: ref('AnyMarked'), shown: '(AnyMarked)' },
  {
    name: 'an allOf that is merged into a model, with the mark',
    variant: { allOf: [ref('Cat'), obj({ toy: str })], ...MARK },
  },
];

/** A variant of which the model carries no mark. `shown` is the body with `null`, as before. */
const UNMARKED: Required<VariantRow>[] = [
  { name: 'a $ref to a component without the mark', variant: ref('Cat'), shown: 'Cat | null' },
  { name: 'the mark beside the $ref', variant: { ...ref('Cat'), ...MARK }, shown: 'Cat | null' },
  { name: 'the mark on an allOf around the $ref', variant: { allOf: [ref('Cat')], ...MARK }, shown: 'Cat | null' },
  { name: 'a component that extends a marked component', variant: ref('Kitten'), shown: 'Kitten | null' },
  { name: 'a union component without the mark', variant: ref('NewPet'), shown: 'NewPet | null' },
  { name: 'an alias of a union component', variant: ref('PetInput'), shown: 'PetInput | null' },
];

/** A variant that is no model: the wrapper is `nullable<T>`, with a mark or without one. */
const NO_MODEL: Required<VariantRow>[] = [
  { name: 'a $ref to an enum', variant: ref('Size'), shown: 'Size | null' },
  { name: 'a $ref to an array component', variant: ref('Tags'), shown: 'string[] | null' },
  { name: 'an array of a marked component', variant: { type: 'array', items: ref('Dog') }, shown: 'Dog[] | null' },
  { name: 'a string with the mark', variant: { ...str, ...MARK }, shown: 'string | null' },
  {
    name: 'an inline union of two components',
    variant: union('oneOf', ref('Dog'), ref('Cat')),
    shown: '(Dog | Cat) | null',
  },
];

// ---------------------------------------------------------------------------
// A variant with the mark
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g05: one variant with the mark beside null, OpenAPI %s', (openapi) => {
  describe.each(POSITIONS)('as %s', (_position, at) => {
    describe.each(KEYWORDS)('with %s', (keyword) => {
      describe.each(NULLS)('%s', (_spelling, nullable) => {
        it.each(MARKED)('$name: the IR is the IR without null, with a nullable wrapper', async (row) => {
          const withNull = await parse(petsDoc(openapi, at, nullable(keyword, row.variant)));
          const without = await parse(petsDoc(openapi, at, union(keyword, row.variant)));
          // The body without `null` is a union of one model, and that model carries the mark.
          const plain = entryOf(without.spec, at);
          expect(plain?.kind).toBe('union');
          const variants = plain?.kind === 'union' ? plain.variants : [];
          expect(variants).toHaveLength(1);
          const model = variants[0].kind === 'nullable' ? variants[0].inner : variants[0];
          expect(model.kind === 'model' && isPublicClient(findModel(without.spec, model.name))).toBe(true);
          if (row.shown) expect(show(plain)).toBe(row.shown);
          // The body with `null` is that body under one wrapper. No other part of the IR differs.
          expect(withNull.spec).toEqual(withNullableBody(without.spec, at));
          expect(entryOf(withNull.spec, at)).toEqual({ kind: 'nullable', inner: plain });
          expect(withNull.warnings).toEqual(without.warnings);
        });
      });

      it('an inline object with the mark: a union of one variant under a wrapper', async () => {
        const variant = obj({ a: str }, MARK);
        const withNull = await parse(petsDoc(openapi, at, union(keyword, variant, NULL)));
        const without = await parse(petsDoc(openapi, at, union(keyword, variant)));
        const body = entryOf(withNull.spec, at);
        expect(body?.kind === 'nullable' && body.inner.kind === 'union' && body.inner.variants).toHaveLength(1);
        // The model of the variant has the name that it has without `null`, and it carries the mark.
        expect(show(body)).toBe(`${show(entryOf(without.spec, at))} | null`);
        const name = body?.kind === 'nullable' && body.inner.kind === 'union' ? show(body.inner.variants[0]) : '';
        expect(isPublicClient(findModel(withNull.spec, name))).toBe(true);
        expect(withNull.warnings).toEqual(without.warnings);
      });
    });

    it('an anyOf around one inline object: the IR is the IR without null, with a nullable wrapper', async () => {
      // A `oneOf` around one inline object was a union before, and its model has the text and the limits of the wrapper.
      for (const [, nullable] of NULLS) {
        const variant = obj({ a: str }, MARK);
        const withNull = await parse(petsDoc(openapi, at, nullable('anyOf', variant)));
        const without = await parse(petsDoc(openapi, at, union('anyOf', variant)));
        expect(withNull.spec).toEqual(withNullableBody(without.spec, at));
      }
    });

    it('the mark beside the keyword is not the mark of the variant: the wrapper is typed as before', async () => {
      // The body without `null` is a union of one model, and that model has no mark.
      for (const variant of [ref('Cat'), obj({ a: str })]) {
        const without = await parse(petsDoc(openapi, at, { ...union('anyOf', variant), ...MARK }));
        const plain = entryOf(without.spec, at);
        const name = plain?.kind === 'union' ? show(plain.variants[0]) : '';
        expect(isPublicClient(findModel(without.spec, name))).toBe(false);
        const withNull = await parse(petsDoc(openapi, at, { ...union('anyOf', variant, NULL), ...MARK }));
        const body = entryOf(withNull.spec, at);
        expect(body?.kind === 'nullable' && body.inner.kind).toBe('model');
      }
    });

    it('an allOf that only annotates the schema, beside the keyword: the IR is the IR without null, with a wrapper', async () => {
      const members: Schema[][] = [[{ description: 'A pet, or nothing.' }], [{ minProperties: 1 }], []];
      for (const keyword of KEYWORDS) {
        for (const allOf of members) {
          const withNull = await parse(petsDoc(openapi, at, { allOf, ...union(keyword, ref('Dog'), NULL) }));
          const without = await parse(petsDoc(openapi, at, { allOf, ...union(keyword, ref('Dog')) }));
          expect(show(entryOf(without.spec, at))).toBe('(Dog)');
          expect(withNull.spec).toEqual(withNullableBody(without.spec, at));
        }
        // An `allOf` that types the schema is no wrapper: the body is one model, with `null` and without.
        const typed = { allOf: [ref('Cat')], ...union(keyword, ref('Dog'), NULL) };
        const body = entryOf((await parse(petsDoc(openapi, at, typed))).spec, at);
        expect(body?.kind).toBe('model');
      }
    });

    it.runIf(openapi === '3.1.0')(
      'a type list with null beside the keyword and a null variant give one wrapper',
      async () => {
        for (const keyword of KEYWORDS) {
          const schema = { type: ['object', 'null'], ...union(keyword, ref('Dog'), NULL) };
          const { spec } = await parse(petsDoc(openapi, at, schema));
          expect(show(entryOf(spec, at))).toBe('(Dog) | null');
        }
      },
    );
  });

  it('gives requestBody the type of its media type entry', async () => {
    for (const keyword of KEYWORDS) {
      const { spec } = await parse(petsDoc(openapi, JSON_TYPE, union(keyword, ref('Dog'), NULL)));
      expect(opOf(spec).requestBody).toEqual(entryOf(spec, JSON_TYPE));
      expect(show(opOf(spec).requestBody)).toBe('(Dog) | null');
      expect(opOf(spec).requestBodyContentType).toBe(JSON_TYPE);
    }
  });

  it('reads the two media types of one body each by its own variant', async () => {
    const doc = petsDoc(openapi, JSON_TYPE, union('oneOf', ref('Dog'), NULL));
    const content = (doc.paths as any)['/pets'].post.requestBody.content;
    content[FORM_TYPE] = { schema: union('anyOf', ref('Cat'), NULL) };
    const { spec } = await parse(doc);
    expect(show(entryOf(spec, JSON_TYPE))).toBe('(Dog) | null');
    expect(show(entryOf(spec, FORM_TYPE))).toBe('Cat | null');
  });
});

// ---------------------------------------------------------------------------
// A variant that is a pointer deeper into a component
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g05: one variant that is a pointer deeper into a component, OpenAPI %s', (openapi) => {
  /** `Holder` has a field for each kind of schema that a pointer can name. */
  const holder = {
    Holder: obj({
      pet: obj({ a: str }, MARK),
      plain: obj({ b: str }),
      dog: ref('Dog'),
      cat: ref('Cat'),
      maybe:
        openapi === '3.0.3'
          ? { ...obj({ c: str }, MARK), nullable: true }
          : { ...obj({ c: str }, MARK), type: ['object', 'null'] },
      pets: { type: 'array', items: obj({ d: str }, MARK) },
      name: str,
    }),
  };
  const pointer = (path: string): Schema => ({ $ref: `#/components/schemas/Holder/properties/${path}` });

  describe.each(POSITIONS)('as %s', (_position, at) => {
    describe.each(KEYWORDS)('with %s', (keyword) => {
      // The parser knows the model of such a pointer only when each model is built
      // (`resolveSchemaPointers`), so it reads the mark then (`keepMarkedPointerVariants`).
      it.each([
        ['an inline object with the mark', 'pet', '(HolderPet)'],
        ['a $ref to a marked component', 'dog', '(Dog)'],
        ['an inline object with the mark that admits null', 'maybe', '(HolderMaybe | null)'],
        ['the items of an array, with the mark', 'pets/items', '(HolderPets)'],
      ])('a pointer to %s: the IR is the IR without null, with a nullable wrapper', async (_name, path, shown) => {
        for (const [, nullable] of NULLS) {
          const withNull = await parse(petsDoc(openapi, at, nullable(keyword, pointer(path)), holder));
          const without = await parse(petsDoc(openapi, at, union(keyword, pointer(path)), holder));
          const plain = entryOf(without.spec, at);
          expect(show(plain)).toBe(shown);
          expect(withNull.spec).toEqual(withNullableBody(without.spec, at));
          expect(withNull.warnings).toEqual(without.warnings);
          // The one variant is a model of the IR, and that model carries the mark.
          const variant = plain?.kind === 'union' ? plain.variants[0] : undefined;
          const model = variant?.kind === 'nullable' ? variant.inner : variant;
          expect(model?.kind === 'model' && isPublicClient(findModel(withNull.spec, model.name))).toBe(true);
        }
      });

      it.each([
        ['an inline object without the mark', 'plain', 'HolderPlain | null'],
        ['a $ref to a component without the mark', 'cat', 'Cat | null'],
        ['a string', 'name', 'string | null'],
      ])('a pointer to %s: the wrapper is typed as before', async (_name, path, shown) => {
        for (const [, nullable] of NULLS) {
          const { spec } = await parse(petsDoc(openapi, at, nullable(keyword, pointer(path)), holder));
          expect(show(entryOf(spec, at))).toBe(shown);
        }
      });

      it('a pointer under a nullable wrapper of its own, or under an allOf: the IR is the IR without null, with a wrapper', async () => {
        const variants: Schema[] = [union(keyword, pointer('pet'), NULL), { allOf: [pointer('pet')] }];
        for (const variant of variants) {
          const withNull = await parse(petsDoc(openapi, at, union(keyword, variant, NULL), holder));
          const without = await parse(petsDoc(openapi, at, union(keyword, variant), holder));
          expect(show(entryOf(without.spec, at))).toMatch(/^\(HolderPet( \| null)?\)$/);
          expect(withNull.spec).toEqual(withNullableBody(without.spec, at));
        }
      });

      it('a pointer beside a discriminator keyword: the wrapper is typed as before', async () => {
        // A mapping entry of such a union is settled with the union, which the parser does not build here.
        const schema = { ...union(keyword, pointer('pet'), NULL), discriminator: { propertyName: 'a' } };
        const { spec } = await parse(petsDoc(openapi, at, schema, holder));
        expect(show(entryOf(spec, at))).toBe('HolderPet | null');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// A variant without the mark, and a variant that is no model
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g05: a wrapper that the parser types as before, OpenAPI %s', (openapi) => {
  describe.each(POSITIONS)('as %s', (_position, at) => {
    describe.each(KEYWORDS)('with %s', (keyword) => {
      it.each(UNMARKED)('without the mark: $name', async (row) => {
        for (const [, nullable] of NULLS) {
          const { spec } = await parse(petsDoc(openapi, at, nullable(keyword, row.variant)));
          const body = entryOf(spec, at);
          expect(show(body)).toBe(row.shown);
          // The body is the reference under a wrapper, and no union.
          expect(body).toEqual({ kind: 'nullable', inner: { kind: 'model', name: row.shown.replace(' | null', '') } });
        }
      });

      it.each(NO_MODEL)('no model: $name', async (row) => {
        for (const [, nullable] of NULLS) {
          const { spec } = await parse(petsDoc(openapi, at, nullable(keyword, row.variant)));
          expect(show(entryOf(spec, at))).toBe(row.shown);
        }
      });

      it.each([false, 'true', 1, null])('x-public-client: %j is not the mark', async (value) => {
        const schemas = { Shadow: animal('shadow', { 'x-public-client': value }) };
        const inline = obj({ a: str }, { 'x-public-client': value });
        for (const [, nullable] of NULLS) {
          const byRef = await parse(petsDoc(openapi, at, nullable(keyword, ref('Shadow')), schemas));
          expect(entryOf(byRef.spec, at)).toEqual({ kind: 'nullable', inner: { kind: 'model', name: 'Shadow' } });
          if (keyword === 'oneOf') continue;
          // An `anyOf` around one inline object without the mark is that model under a wrapper.
          const written = await parse(petsDoc(openapi, at, nullable(keyword, inline)));
          const body = entryOf(written.spec, at);
          expect(body?.kind === 'nullable' && body.inner.kind).toBe('model');
        }
      });

      it('an inline object without the mark: a union for oneOf, and the model for anyOf', async () => {
        const { spec } = await parse(petsDoc(openapi, at, union(keyword, obj({ a: str }), NULL)));
        const body = entryOf(spec, at);
        expect(body?.kind === 'nullable' && body.inner.kind).toBe(keyword === 'oneOf' ? 'union' : 'model');
      });

      it('two variants beside null: a union under a wrapper, with the mark or without it', async () => {
        for (const [, nullable] of NULLS) {
          const first = nullable(keyword, ref('Dog'));
          const schema = { ...first, [keyword]: [...(first[keyword] as Schema[]), ref('Cat')] };
          const { spec } = await parse(petsDoc(openapi, at, schema));
          expect(show(entryOf(spec, at))).toBe('(Dog | Cat) | null');
        }
      });

      it('one variant and no null: a union of one variant, with the mark or without it', async () => {
        for (const name of ['Dog', 'Cat']) {
          const { spec } = await parse(petsDoc(openapi, at, union(keyword, ref(name))));
          expect(show(entryOf(spec, at))).toBe(`(${name})`);
        }
      });
    });

    it('a body with no oneOf and no anyOf is the model, with the mark or without it', async () => {
      const rows: [Schema, string][] = [
        [ref('Dog'), 'Dog'],
        [{ allOf: [ref('Dog')] }, 'Dog'],
        [ref('Puppy'), 'Puppy | null'],
        [
          openapi === '3.0.3'
            ? { ...obj({ a: str }, MARK), nullable: true }
            : { ...obj({ a: str }, MARK), type: ['object', 'null'] },
          '',
        ],
      ];
      for (const [schema, shown] of rows) {
        const { spec } = await parse(petsDoc(openapi, at, schema));
        const body = entryOf(spec, at);
        if (shown) expect(show(body)).toBe(shown);
        // The last row is an inline object that admits `null`: a model under a wrapper.
        else expect(body?.kind === 'nullable' && body.inner.kind).toBe('model');
      }
    });
  });

  it('a document with no mark: each wrapper is the reference under a wrapper', async () => {
    // The documents of this file with the mark removed from each component.
    const unmark = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.filter((v) => v !== MARK).map(unmark);
      if (!value || typeof value !== 'object') return value;
      const entries = Object.entries(value).filter(([key]) => key !== 'x-public-client');
      return Object.fromEntries(entries.map(([key, v]) => [key, unmark(v)]));
    };
    for (const keyword of KEYWORDS) {
      for (const row of MARKED.filter((r) => r.shown)) {
        const doc = unmark(petsDoc(openapi, JSON_TYPE, union(keyword, row.variant, NULL)));
        const { spec } = await parse(doc);
        const body = entryOf(spec, JSON_TYPE);
        expect(body?.kind === 'nullable' && body.inner.kind, row.name).toBe('model');
      }
    }
  });

  it('reads the mark from the model that the IR has, when two keys give one model name', async () => {
    // `Note` and `note` resolve to one name, and the parser keeps the first definition.
    for (const keyword of KEYWORDS) {
      const unmarkedFirst = { Note: obj({ a: str }), note: obj({ b: str }, MARK) };
      const first = await parse(petsDoc(openapi, JSON_TYPE, union(keyword, ref('note'), NULL), unmarkedFirst));
      expect(isPublicClient(findModel(first.spec, 'Note'))).toBe(false);
      expect(entryOf(first.spec, JSON_TYPE)).toEqual({ kind: 'nullable', inner: { kind: 'model', name: 'Note' } });
      const markedFirst = { Note: obj({ a: str }, MARK), note: obj({ b: str }) };
      const second = await parse(petsDoc(openapi, JSON_TYPE, union(keyword, ref('note'), NULL), markedFirst));
      expect(isPublicClient(findModel(second.spec, 'Note'))).toBe(true);
      expect(show(entryOf(second.spec, JSON_TYPE))).toBe('(Note) | null');
    }
  });

  it.runIf(openapi === '3.1.0')('types the payload of a webhook as before', async () => {
    const wrapper = union('oneOf', ref('Dog'), NULL);
    const doc = petsDoc(openapi, JSON_TYPE, wrapper);
    doc.webhooks = {
      petAdded: {
        post: {
          operationId: 'petAdded',
          requestBody: { content: { [JSON_TYPE]: { schema: wrapper } } },
          responses: { 200: { description: 'ok' } },
        },
      },
    };
    const { spec } = await parse(doc);
    expect(spec.webhooks?.[0].requestBody).toEqual({ kind: 'nullable', inner: { kind: 'model', name: 'Dog' } });
  });

  it('types the same schema in a field, a parameter and a response as before', async () => {
    const wrapper = union('oneOf', ref('Dog'), NULL);
    const doc = petsDoc(openapi, JSON_TYPE, wrapper, { Holder: obj({ pet: wrapper }) });
    const post = (doc.paths as any)['/pets'].post;
    post.parameters = [{ name: 'pet', in: 'query', schema: wrapper }];
    post.responses[200].content[JSON_TYPE].schema = wrapper;
    const { spec } = await parse(doc);
    const expected: TypeRef = { kind: 'nullable', inner: { kind: 'model', name: 'Dog' } };
    expect(findModel(spec, 'Holder')?.fields[0].type).toEqual(expected);
    expect(opOf(spec).queryParams[0].type).toEqual(expected);
    expect(opOf(spec).response).toEqual(expected);
    // Only the request body is the union: the surface reads the variants of a request body.
    expect(show(opOf(spec).requestBody)).toBe('(Dog) | null');
  });
});
