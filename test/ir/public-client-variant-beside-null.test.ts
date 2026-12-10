import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { isPublicClient, toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { resolveCommand } from '../../src/cli/resolve.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';

/**
 * Follow-up G05 of PR #820: one marked variant beside `null`.
 *
 * A request body can be one variant or `null`: `oneOf: [{ $ref: Dog }, { type: 'null' }]`. The
 * parser read that schema as `Dog | null`, which is no union, so the mark on `Dog` kept no
 * operation. The same body without the `null` is a union of one variant, and its mark keeps the
 * operation.
 *
 * Now `null` is not a variant. The parser keeps the union of one variant under a nullable
 * wrapper when the model of the variant carries the mark. The oracle of this file: a document
 * with `null` is kept or dropped as the same document without `null`, and its surface is the
 * surface of that document with a nullable wrapper around the body.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const KEYWORDS = ['oneOf', 'anyOf'] as const;
type Keyword = (typeof KEYWORDS)[number];

const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const POSITIONS = [
  ['the JSON body', JSON_TYPE, FORM_TYPE],
  ['the form body', FORM_TYPE, JSON_TYPE],
] as const;
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const MARK = { 'x-public-client': true };
const NULL = { type: 'null' };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-g05-'));
  dirs.push(dir);
  const file = path.join(dir, 'repro.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await parseSpec(await writeDoc(doc));
  } finally {
    warn.mockRestore();
  }
}

/**
 * The surface, with two checks every case must pass: the input is not touched, and a second run
 * over the result, with the same options, changes nothing.
 */
function narrow(
  input: ApiSpec,
  hints?: Record<string, OperationHint>,
  options: PublicClientOptions = {},
): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  expect(toPublicClientSurface(once.spec, once.operationHints, options)).toEqual(once);
  return once;
}

type Schema = Record<string, unknown>;
const schemaRef = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
/** A union schema: each variant is the name of a component, or a schema. */
const union = (keyword: Keyword, ...variants: (string | Schema)[]): Schema => ({
  [keyword]: variants.map((v) => (typeof v === 'string' ? schemaRef(v) : v)),
});
const object = (properties: Schema, extra: Schema = {}): Schema => ({ type: 'object', properties, ...extra });
const STRING = { type: 'string' };
const okResponse = (schema: unknown, extra: Schema = {}) => ({
  200: { description: 'ok', content: { [JSON_TYPE]: { schema } }, ...extra },
});
const bodyOf = (content: Record<string, unknown>) => ({
  content: Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }])),
});
/** An object that pins `kind` to one value. */
const animal = (kind: string, extra: Schema = {}): Schema => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string', enum: [kind] }, name: STRING, [SECRET]: STRING },
  ...extra,
});

interface PetsDoc {
  openapi: string;
  /** The schema of each media type of the body of `POST /pets`, in document order. */
  content: Record<string, unknown>;
  /** More keys of the Operation Object of `POST /pets`. */
  operation?: Schema;
  /** More paths and more components. */
  paths?: Record<string, unknown>;
  schemas?: Schema;
}

/**
 * A document with one operation, `POST /pets` (`createPet`), that carries no mark. `Dog`,
 * `Puppy`, `Terrier` and `AnyMarked` carry `x-public-client: true`. `Cat`, `Bird`, `NewPet`,
 * `PetInput` and `Other` do not.
 */
function petsDoc(doc: PetsDoc) {
  return {
    openapi: doc.openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: bodyOf(doc.content),
          responses: okResponse(schemaRef('Result')),
          ...doc.operation,
        },
      },
      ...doc.paths,
    },
    components: {
      schemas: {
        Bird: animal('bird'),
        Cat: animal('cat'),
        Dog: animal('dog', MARK),
        Puppy: animal('puppy', MARK),
        // A model with a base, and the mark on the component itself.
        Terrier: { allOf: [schemaRef('Cat'), object({ toy: STRING })], ...MARK },
        NewPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')] },
        PetInput: schemaRef('NewPet'),
        AnyMarked: { oneOf: [schemaRef('Cat'), schemaRef('Bird')], ...MARK },
        // The body of the other media type, which keeps `POST /pets` in some documents.
        Other: { oneOf: [schemaRef('Puppy'), schemaRef('Bird')] },
        Result: object({ ok: { type: 'boolean' } }),
        ...doc.schemas,
      },
    },
  };
}

/** An operation that sends `schema` as JSON, with more keys of the Operation Object. */
const sender = (operationId: string, schema: unknown, extra: Schema = {}) => ({
  post: {
    operationId,
    tags: ['Pets'],
    requestBody: bodyOf({ [JSON_TYPE]: schema }),
    responses: okResponse(schemaRef('Result')),
    ...extra,
  },
});

function show(type: TypeRef | undefined, models: Model[]): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner, models)} | null`;
  if (type.kind === 'array') return `${show(type.items, models)}[]`;
  if (type.kind === 'union') return `inline (${type.variants.map((v) => show(v, [])).join(' | ')})`;
  if (type.kind === 'model') {
    const variants = models.find((m) => m.name === type.name)?.variants;
    return variants ? `${type.name} (${variants.map((v) => show(v, [])).join(' | ')})` : type.name;
  }
  if (type.kind === 'enum') return `enum ${type.name}`;
  if (type.kind === 'primitive') return type.type;
  return type.kind;
}

const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const opAt = (spec: ApiSpec, key = 'POST /pets'): Operation => {
  const found = allOps(spec).find((o) => keyOf(o) === key);
  if (!found) throw new Error(`no operation ${key}`);
  return found;
};
const find = (spec: ApiSpec, name: string): Model => {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
};
const fieldNames = (spec: ApiSpec, name: string): string[] => find(spec, name).fields.map((f) => f.name);
/** The type of one media type of an operation. */
const entryOf = (o: Operation, mediaType: string): TypeRef | undefined =>
  o.requestBodyContents?.find((c) => c.contentType === mediaType)?.type;

/** One line per kept operation: each media type with the variants of its union. */
const bodies = (spec: ApiSpec): string[] =>
  allOps(spec).map((o) => {
    const entries = (o.requestBodyContents ?? []).map((c) => `${c.contentType}: ${show(c.type, spec.models)}`);
    return `${keyOf(o)}: ${entries.length > 0 ? entries.join('; ') : show(o.requestBody, spec.models)}`;
  });

/**
 * `surface` with a nullable wrapper around each body of `POST /pets` that `other`, the surface
 * of the document with `null`, has under a wrapper. So the two surfaces can differ in the
 * wrapper only.
 */
function withWrappers(surface: PublicClientSurface, other: PublicClientSurface): PublicClientSurface {
  const copy = structuredClone(surface);
  const op = allOps(copy.spec).find((o) => keyOf(o) === 'POST /pets');
  const wrapped = allOps(other.spec).find((o) => keyOf(o) === 'POST /pets');
  if (!op || !wrapped) return copy;
  for (const content of op.requestBodyContents ?? []) {
    const type = entryOf(wrapped, content.contentType);
    if (type?.kind !== 'nullable' || content.type.kind === 'nullable') continue;
    content.type = { kind: 'nullable', inner: content.type };
    if (op.requestBodyContentType === content.contentType) op.requestBody = content.type;
  }
  return copy;
}

/** What a public-client run gives an emitter: each model, and each operation with the body `requestBody` is. */
async function writtenBy(input: ApiSpec): Promise<string[]> {
  const written: string[] = [];
  const emitter: Emitter = {
    language: 'test-lang',
    generateModels: (models) => {
      written.push(...models.map((m) => `model ${m.name}`));
      return [];
    },
    generateEnums: () => [],
    generateResources: (services) => {
      written.push(
        ...services
          .flatMap((s) => s.operations)
          .map((o) => `${keyOf(o)}: ${o.requestBodyContentType}: ${show(o.requestBody, [])}`),
      );
      return [];
    },
    generateClient: () => [],
    generateErrors: () => [],
    generateTests: () => [],
    fileHeader: () => '# generated',
  };
  await generate(input, emitter, { namespace: 'Pets', outputDir: '/nonexistent', dryRun: true, publicClient: true });
  return written.sort();
}

/** Each way to write `null` beside the variants of a union: the body with it, for each keyword. */
const NULLS: [string, (keyword: Keyword, ...variants: (string | Schema)[]) => Schema][] = [
  ['a null variant', (k, ...v) => union(k, ...v, NULL)],
  ['a null variant before the variant', (k, ...v) => union(k, NULL, ...v)],
  ['enum: [null]', (k, ...v) => union(k, ...v, { enum: [null] })],
  ['nullable: true', (k, ...v) => ({ ...union(k, ...v), nullable: true })],
];

// ---------------------------------------------------------------------------
// The documents of the candidate
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g05: the documents of the candidate, OpenAPI %s', (openapi) => {
  /** One variant or `null`, as each version writes it. */
  const dogOrNull = (keyword: Keyword): Schema =>
    openapi === '3.0.3' ? { ...union(keyword, 'Dog'), nullable: true } : union(keyword, 'Dog', NULL);

  it.each(KEYWORDS)('%s: the mark on Dog keeps POST /pets, with Dog or null', async (k) => {
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: dogOrNull(k) } }));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: inline (Dog) | null`]);
    // The body has each variant with the mark, so the run changes no body and no model.
    expect(opAt(spec)).toEqual(opAt(input));
    expect(spec.models).toEqual(input.models);
  });

  it.each(KEYWORDS)('%s: the same document without null gives the same body, without the wrapper', async (k) => {
    const withNull = narrow(await parse(petsDoc({ openapi, content: { [JSON_TYPE]: dogOrNull(k) } })));
    const without = narrow(await parse(petsDoc({ openapi, content: { [JSON_TYPE]: union(k, 'Dog') } })));
    expect(bodies(without.spec)).toEqual([`POST /pets: ${JSON_TYPE}: inline (Dog)`]);
    expect(withNull).toEqual(withWrappers(without, withNull));
  });

  it.each(KEYWORDS)('%s: one inline object with the mark beside null keeps the operation', async (k) => {
    const variant = object({ code: STRING }, MARK);
    const nullable = openapi === '3.0.3' ? { ...union(k, variant), nullable: true } : union(k, variant, NULL);
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: nullable } }));
    const { spec } = narrow(input);
    expect(allOps(spec).map(keyOf)).toEqual(['POST /pets']);
    const body = opAt(spec).requestBody;
    expect(body?.kind === 'nullable' && body.inner.kind === 'union' && body.inner.variants).toHaveLength(1);
    const without = narrow(await parse(petsDoc({ openapi, content: { [JSON_TYPE]: union(k, variant) } })));
    expect(allOps(without.spec).map(keyOf)).toEqual(['POST /pets']);
  });

  it.each(KEYWORDS)('%s: `oagen resolve --public-client` lists the operation', async (k) => {
    const file = await writeDoc(petsDoc({ openapi, content: { [JSON_TYPE]: dogOrNull(k) } }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await resolveCommand({ spec: file, format: 'json', publicClient: true });
      const rows = JSON.parse(String(log.mock.calls[0][0])) as { method: string; path: string }[];
      expect(rows.map((row) => `${row.method} ${row.path}`)).toEqual(['POST /pets']);
    } finally {
      log.mockRestore();
    }
  });

  it.each(KEYWORDS)('%s: an emitter gets the operation with Dog or null, and the model Dog', async (k) => {
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: dogOrNull(k) } }));
    expect(await writtenBy(input)).toEqual([
      `POST /pets: ${JSON_TYPE}: inline (Dog) | null`,
      'model Dog',
      'model Result',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The oracle: the surface of the document without `null`, with a nullable wrapper
// ---------------------------------------------------------------------------

interface VariantRow {
  name: string;
  variant: string | Schema;
  /** The body of the surface without `null`. Absent when the parser names the model of the variant from the body. */
  shown?: string;
}

/** A variant of which the model carries the mark. */
const MARKED: VariantRow[] = [
  { name: 'a $ref to a marked component', variant: 'Dog', shown: 'inline (Dog)' },
  { name: 'an allOf of one $ref to a marked component', variant: { allOf: [schemaRef('Dog')] }, shown: 'inline (Dog)' },
  { name: 'a marked component with a base', variant: 'Terrier', shown: 'inline (Terrier)' },
  { name: 'a marked union component', variant: 'AnyMarked', shown: 'inline (AnyMarked)' },
  { name: 'an inline object with the mark', variant: object({ code: STRING, [SECRET]: STRING }, MARK) },
];

const HINTS = (target: string): Record<string, OperationHint> => ({
  'POST /pets': {
    split: [
      { name: 'create_one', targetVariant: target, defaults: { [SECRET]: 'x' }, inferFromClient: [SECRET, 'name'] },
      { name: 'create_cat', targetVariant: 'Cat', exposedParams: ['name', SECRET], optionalParams: [SECRET] },
    ],
    defaults: { [SECRET]: 's', name: 'n' },
    inferFromClient: [SECRET],
  },
});

describe.each(ONE_VERSION)(
  '#g05: a document with null gives the surface of the document without null, OpenAPI %s',
  (openapi) => {
    describe.each(POSITIONS)('as %s', (_position, at, besideAt) => {
      describe.each(KEYWORDS)('with %s', (k) => {
        describe.each(NULLS)('%s', (_spelling, nullable) => {
          it.each(MARKED)('$name', async (row) => {
            // The other media type has an object, so only this body can keep the operation.
            const docOf = (schema: Schema, beside: Schema = schemaRef('Result')) =>
              petsDoc({ openapi, content: { [at]: schema, [besideAt]: beside } });
            const withNull = await parse(docOf(nullable(k, row.variant)));
            const without = await parse(docOf(union(k, row.variant)));
            const target = typeof row.variant === 'string' ? row.variant : 'Dog';
            for (const hints of [undefined, HINTS(target)]) {
              for (const options of [{}, OMIT]) {
                const expected = narrow(without, hints, options);
                const surface = narrow(withNull, hints, options);
                expect(allOps(expected.spec).map(keyOf)).toEqual(['POST /pets']);
                expect(surface).toEqual(withWrappers(expected, surface));
                const body = entryOf(opAt(surface.spec), at);
                expect(body?.kind).toBe('nullable');
                if (row.shown) expect(show(body, surface.spec.models)).toBe(`${row.shown} | null`);
              }
            }
            // Beside a body that keeps the operation too, each body is narrowed by its own marks.
            const both = narrow(await parse(docOf(nullable(k, row.variant), schemaRef('Other'))));
            const bothWithout = narrow(await parse(docOf(union(k, row.variant), schemaRef('Other'))));
            expect(both).toEqual(withWrappers(bothWithout, both));
            expect(show(entryOf(opAt(both.spec), besideAt), both.spec.models)).toBe('Other (Puppy)');
          });
        });
      });
    });
  },
);

// ---------------------------------------------------------------------------
// The neighbors: what the run keeps, and what does not change
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g05: the neighbors of one marked variant beside null, OpenAPI %s', (openapi) => {
  describe.each(POSITIONS)('as %s', (_position, at, besideAt) => {
    describe.each(KEYWORDS)('with %s', (k) => {
      /** `POST /pets` with `schema` at `at`, and `beside` (when given) as the other media type. */
      const docOf = (schema: Schema, beside?: Schema, extra: Partial<PetsDoc> = {}) =>
        petsDoc({ openapi, content: { [at]: schema, ...(beside ? { [besideAt]: beside } : {}) }, ...extra });

      it.each(NULLS)(
        'one variant without the mark beside null (%s) keeps no operation, as before',
        async (_s, nullable) => {
          const alone = await parse(docOf(nullable(k, 'Cat')));
          // The parser reads the wrapper as the model under a wrapper, which is no union.
          expect(entryOf(opAt(alone), at)).toEqual({ kind: 'nullable', inner: { kind: 'model', name: 'Cat' } });
          expect(narrow(alone).spec.services).toEqual([]);
          expect(narrow(await parse(docOf(union(k, 'Cat')))).spec.services).toEqual([]);
          // Beside a body that keeps the operation, a body that is no union stays as written.
          const input = await parse(docOf(nullable(k, 'Cat'), schemaRef('Other')));
          const { spec } = narrow(input);
          expect(entryOf(opAt(spec), at)).toEqual(entryOf(opAt(input), at));
          expect(show(entryOf(opAt(spec), besideAt), spec.models)).toBe('Other (Puppy)');
        },
      );

      it.each(NULLS)('two variants beside null (%s) keep the marked variant, as before', async (_s, nullable) => {
        const input = await parse(docOf(nullable(k, 'Dog', 'Cat')));
        const { spec } = narrow(input);
        expect(bodies(spec)).toEqual([`POST /pets: ${at}: inline (Dog) | null`]);
        const marked = await parse(docOf(nullable(k, 'Dog', 'Puppy')));
        expect(bodies(narrow(marked).spec)).toEqual([`POST /pets: ${at}: inline (Dog | Puppy) | null`]);
        expect(narrow(await parse(docOf(nullable(k, 'Cat', 'Bird')))).spec.services).toEqual([]);
      });

      it.each(NULLS)(
        'a union component beside null (%s) is that component under a wrapper, as before',
        async (_s, nullable) => {
          const input = await parse(docOf(nullable(k, 'NewPet')));
          expect(entryOf(opAt(input), at)).toEqual({ kind: 'nullable', inner: { kind: 'model', name: 'NewPet' } });
          const { spec } = narrow(input);
          expect(bodies(spec)).toEqual([`POST /pets: ${at}: NewPet (Dog) | null`]);
          // An alias of the component is the component too (#837).
          const alias = await parse(docOf(nullable(k, 'PetInput')));
          expect(entryOf(opAt(alias), at)).toEqual({ kind: 'nullable', inner: { kind: 'model', name: 'PetInput' } });
          const narrowed = narrow(alias).spec;
          expect(bodies(narrowed)).toEqual([`POST /pets: ${at}: PetInput | null`]);
          expect(show({ kind: 'model', name: 'NewPet' }, narrowed.models)).toBe('NewPet (Dog)');
          // Without `null`, the component is the one variant of a union, and it carries no mark.
          // The run does not read the variants of a variant, so that body keeps nothing, as before.
          for (const name of ['NewPet', 'PetInput']) {
            expect(narrow(await parse(docOf(union(k, name)))).spec.services).toEqual([]);
          }
        },
      );

      it.each(NULLS)(
        'a union component with the mark beside null (%s) stays with each of its variants',
        async (_s, nullable) => {
          const input = await parse(docOf(nullable(k, 'AnyMarked')));
          const { spec } = narrow(input);
          // The mark on the component makes all of it public, as it does without `null`.
          expect(bodies(spec)).toEqual([`POST /pets: ${at}: inline (AnyMarked) | null`]);
          expect(find(spec, 'AnyMarked')).toEqual(find(input, 'AnyMarked'));
          const without = narrow(await parse(docOf(union(k, 'AnyMarked')))).spec;
          expect(bodies(without)).toEqual([`POST /pets: ${at}: inline (AnyMarked)`]);
        },
      );

      it.each(NULLS)(
        'a marked union component with a marked variant, or a marked alias, beside null (%s) stays as written',
        async (_s, nullable) => {
          // Before, the body was the component under a wrapper, and the run removed `Cat` from it.
          const schemas = {
            MarkedPet: { oneOf: [schemaRef('Dog'), schemaRef('Cat')], ...MARK },
            MarkedInput: { ...schemaRef('NewPet'), ...MARK },
          };
          for (const name of ['MarkedPet', 'MarkedInput']) {
            const input = await parse(docOf(nullable(k, name), undefined, { schemas }));
            const surface = narrow(input);
            expect(bodies(surface.spec)).toEqual([`POST /pets: ${at}: inline (${name}) | null`]);
            expect(surface.spec.models).toEqual(input.models);
            const without = narrow(await parse(docOf(union(k, name), undefined, { schemas })));
            expect(surface).toEqual(withWrappers(without, surface));
            // With `omitFields`, each variant that the body reaches loses the field.
            const omitted = narrow(input, undefined, OMIT).spec;
            expect(fieldNames(omitted, 'Dog')).toEqual(['kind', 'name']);
            expect(fieldNames(omitted, 'Cat')).toEqual(['kind', 'name']);
          }
        },
      );

      it('the mark beside the keyword of a oneOf around one inline object keeps the operation with null, as before', async () => {
        // The parser built this union before. The model of the variant takes the `x-*` keys of the
        // wrapper there, and not without `null`.
        const variant = object({ a: STRING });
        const withNull = await parse(docOf({ ...union('oneOf', variant, NULL), ...MARK }));
        expect(allOps(narrow(withNull).spec).map(keyOf)).toEqual(['POST /pets']);
        const without = await parse(docOf({ ...union('oneOf', variant), ...MARK }));
        expect(narrow(without).spec.services).toEqual([]);
      });

      it.each(NULLS)(
        'a pointer to a marked model of a field beside null (%s) keeps the operation, as without null',
        async (_s, nullable) => {
          const schemas = {
            Holder: object({ pet: object({ a: STRING, [SECRET]: STRING }, MARK), plain: object({ b: STRING }) }),
          };
          const pointer = (name: string): Schema => ({ $ref: `#/components/schemas/Holder/properties/${name}` });
          const withNull = await parse(docOf(nullable(k, pointer('pet')), undefined, { schemas }));
          const without = await parse(docOf(union(k, pointer('pet')), undefined, { schemas }));
          for (const options of [{}, OMIT]) {
            const surface = narrow(withNull, undefined, options);
            expect(bodies(surface.spec)).toEqual([`POST /pets: ${at}: inline (HolderPet) | null`]);
            expect(surface).toEqual(withWrappers(narrow(without, undefined, options), surface));
          }
          // A pointer to a model without the mark keeps nothing, with `null` and without it.
          for (const schema of [nullable(k, pointer('plain')), union(k, pointer('plain'))]) {
            expect(narrow(await parse(docOf(schema, undefined, { schemas }))).spec.services).toEqual([]);
          }
        },
      );

      it('a body with no oneOf and no anyOf keeps no operation: a marked model that is the whole body', async () => {
        const nullableObject =
          openapi === '3.0.3'
            ? { ...object({ a: STRING }, MARK), nullable: true }
            : { ...object({ a: STRING }, MARK), type: ['object', 'null'] };
        for (const schema of [schemaRef('Dog'), { allOf: [schemaRef('Dog')] }, nullableObject]) {
          const alone = await parse(docOf(schema));
          expect(narrow(alone).spec.services).toEqual([]);
          const input = await parse(docOf(schema, schemaRef('Other')));
          const { spec } = narrow(input);
          expect(entryOf(opAt(spec), at)).toEqual(entryOf(opAt(input), at));
        }
      });

      it('the mark beside the $ref, or on the union, is not the mark of the variant', async () => {
        const rows: Schema[] = [
          union(k, { ...schemaRef('Cat'), ...MARK }, NULL),
          union(k, { allOf: [schemaRef('Cat')], ...MARK }, NULL),
          { ...union(k, 'Cat', NULL), ...MARK },
        ];
        for (const schema of rows) expect(narrow(await parse(docOf(schema))).spec.services).toEqual([]);
        // Without `null` those bodies keep no operation either.
        const plain: Schema[] = [
          union(k, { ...schemaRef('Cat'), ...MARK }),
          union(k, { allOf: [schemaRef('Cat')], ...MARK }),
          { ...union(k, 'Cat'), ...MARK },
        ];
        for (const schema of plain) expect(narrow(await parse(docOf(schema))).spec.services).toEqual([]);
      });

      it('as a component: one $ref variant beside null keeps the operation, as before', async () => {
        for (const [, nullable] of NULLS) {
          const input = await parse(docOf(schemaRef('One'), undefined, { schemas: { One: nullable(k, 'Dog') } }));
          expect(bodies(narrow(input).spec)).toEqual([`POST /pets: ${at}: One (Dog) | null`]);
        }
      });

      it('as a component: one inline object beside null is an object model, with null and without', async () => {
        const variant = object({ a: STRING }, MARK);
        for (const schema of [union(k, variant, NULL), union(k, variant)]) {
          const input = await parse(docOf(schemaRef('One'), undefined, { schemas: { One: schema } }));
          expect(find(input, 'One').variants).toBeUndefined();
          expect(narrow(input).spec.services).toEqual([]);
        }
      });

      it('a response that reads Dog: with omitFields the body refers to the copy of Dog', async () => {
        const extra = { operation: { responses: okResponse(schemaRef('Dog')) } };
        const input = await parse(docOf(union(k, 'Dog', NULL), undefined, extra));
        const plain = narrow(input);
        expect(bodies(plain.spec)).toEqual([`POST /pets: ${at}: inline (Dog) | null`]);
        const { spec } = narrow(input, undefined, OMIT);
        expect(bodies(spec)).toEqual([`POST /pets: ${at}: inline (DogPublicClient) | null`]);
        expect(fieldNames(spec, 'DogPublicClient')).toEqual(['kind', 'name']);
        expect(fieldNames(spec, 'Dog')).toEqual(['kind', 'name', SECRET]);
        const without = narrow(await parse(docOf(union(k, 'Dog'), undefined, extra)), undefined, OMIT);
        expect({ spec, operationHints: undefined }).toEqual(withWrappers(without, { spec, operationHints: undefined }));
      });

      it('with omitFields the variant loses the field, and the hints lose the name', async () => {
        const input = await parse(docOf(union(k, 'Dog', NULL)));
        const { spec, operationHints } = narrow(input, HINTS('Dog'), OMIT);
        expect(fieldNames(spec, 'Dog')).toEqual(['kind', 'name']);
        // The wrapper that targets `Cat` goes: `Cat` is no variant of the body.
        expect(operationHints?.['POST /pets']).toEqual({
          split: [{ name: 'create_one', targetVariant: 'Dog', defaults: {}, inferFromClient: ['name'] }],
          defaults: { name: 'n' },
          inferFromClient: [],
        });
      });

      it('an operation with the mark sends the same body as written', async () => {
        const body = union(k, 'Dog', NULL);
        const input = await parse(
          docOf(body, undefined, { paths: { '/pets/import': sender('importPet', body, MARK) } }),
        );
        const { spec } = narrow(input);
        expect(bodies(spec)).toEqual([
          `POST /pets: ${at}: inline (Dog) | null`,
          `POST /pets/import: ${JSON_TYPE}: inline (Dog) | null`,
        ]);
        expect(spec.models).toEqual(input.models);
      });

      it('a second operation that sends NewPet is narrowed by its own marks', async () => {
        const paths = { '/pets/drafts': sender('draftPet', schemaRef('NewPet')) };
        const input = await parse(docOf(union(k, 'Dog', NULL), undefined, { paths }));
        const { spec } = narrow(input);
        expect(bodies(spec)).toEqual([
          `POST /pets: ${at}: inline (Dog) | null`,
          `POST /pets/drafts: ${JSON_TYPE}: NewPet (Dog)`,
        ]);
      });

      it('an operation that sends an object stays dropped', async () => {
        const paths = { '/pets/list': sender('listPets', schemaRef('Result')) };
        const input = await parse(docOf(union(k, 'Dog', NULL), undefined, { paths }));
        expect(allOps(narrow(input).spec).map(keyOf)).toEqual(['POST /pets']);
      });

      it('the marked variant is public: its model carries the mark on the surface', async () => {
        const { spec } = narrow(await parse(docOf(union(k, 'Dog', NULL))));
        const body = entryOf(opAt(spec), at);
        const variants = body?.kind === 'nullable' && body.inner.kind === 'union' ? body.inner.variants : [];
        expect(variants.map((v) => v.kind === 'model' && isPublicClient(find(spec, v.name)))).toEqual([true]);
      });
    });
  });

  it('a body with a discriminator, one inline object with the mark, and null: kept, as without null', async () => {
    // Two rules of the parser meet here: a marked variant stops the fold of a discriminated
    // `oneOf` into one object (#846), and it keeps the union beside `null`.
    const pinned = (extra: Schema) =>
      object({ kind: { type: 'string', enum: ['dog'] }, name: STRING }, { required: ['kind'], ...extra });
    const discriminator = { propertyName: 'kind' };
    for (const k of KEYWORDS) {
      const docOf = (variants: Schema[]) =>
        petsDoc({ openapi, content: { [JSON_TYPE]: { ...union(k, ...variants), discriminator } } });
      const withNull = narrow(await parse(docOf([pinned(MARK), NULL])));
      const without = narrow(await parse(docOf([pinned(MARK)])));
      expect(allOps(without.spec).map(keyOf)).toEqual(['POST /pets']);
      expect(withNull).toEqual(withWrappers(without, withNull));
      const body = opAt(withNull.spec).requestBody;
      expect(body?.kind === 'nullable' && body.inner.kind === 'union' && body.inner.variants).toHaveLength(1);
      // Without the mark, no model of a variant carries it, and the two documents keep nothing.
      expect(narrow(await parse(docOf([pinned({}), NULL]))).spec.services).toEqual([]);
      expect(narrow(await parse(docOf([pinned({})]))).spec.services).toEqual([]);
    }
  });

  it('the body groups and the query parameters follow the body, as without null', async () => {
    const operation = {
      parameters: [{ name: 'name', in: 'query', schema: STRING }],
      'x-mutually-exclusive-body-groups': {
        pet: { optional: false, variants: { byName: ['name'], bySecret: [SECRET] } },
      },
    };
    for (const k of KEYWORDS) {
      const withNull = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: union(k, 'Dog', NULL) }, operation }));
      const without = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: union(k, 'Dog') }, operation }));
      for (const options of [{}, OMIT]) {
        const surface = narrow(withNull, undefined, options);
        expect(surface).toEqual(withWrappers(narrow(without, undefined, options), surface));
      }
      const group = opAt(narrow(withNull).spec).parameterGroups?.[0];
      expect(group?.variants.map((v) => v.name)).toEqual(['byName', 'bySecret']);
      const omitted = opAt(narrow(withNull, undefined, OMIT).spec).parameterGroups?.[0];
      expect(omitted?.variants.map((v) => v.name)).toEqual(['byName']);
    }
  });

  it.runIf(openapi === '3.1.0')(
    'null in a type list beside the keyword was a union before, and stays one',
    async () => {
      for (const k of KEYWORDS) {
        const schema = { type: ['object', 'null'], ...union(k, 'Dog') };
        const { spec } = narrow(await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schema } })));
        expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: inline (Dog) | null`]);
      }
    },
  );
});
