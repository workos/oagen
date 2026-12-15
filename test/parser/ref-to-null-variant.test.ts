import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec, type ParseOptions } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import type { ApiSpec, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #917: a `oneOf`/`anyOf` variant that is a `$ref` to a component
 * that admits `null` alone (`Nothing: { type: 'null' }`) was a variant of
 * its own, typed `nullable<Nothing>`. The same schema written in its place
 * is the `null` variant, which makes the union nullable. So `age: { oneOf:
 * [{ $ref: Nothing }, { type: 'integer' }] }` was `union(nullable<Nothing> |
 * integer)`, where `{ type: 'null' }` gives `nullable<integer>`. `oagen
 * diff` between the two spellings exited 2.
 *
 * The oracle of this file: a document that writes the `$ref` gives the IR
 * and the warnings of the document that writes the schema of the component
 * in place of the `$ref`, at each site that holds a union. The two
 * documents both declare the component.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];
type Schema = Record<string, unknown>;
/** The `null` variant of a union: a `$ref`, or the schema of the component written in its place. */
type Variant = () => Schema;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-917-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

interface Parsed {
  spec: ApiSpec;
  warnings: string[];
}

/** The IR of `doc` and each warning of the parser. */
async function parse(doc: unknown, options?: ParseOptions): Promise<Parsed> {
  const file = await writeDoc(doc);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const spec = await parseSpec(file, options);
    return { spec, warnings: warn.mock.calls.map((args) => args.map(String).join(' ')) };
  } finally {
    warn.mockRestore();
  }
}

/** The exit code of `oagen diff --old <first> --new <second>`. */
async function diffExit(first: unknown, second: unknown): Promise<number> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const files = { old: await writeDoc(first, 'old.json'), new: await writeDoc(second, 'new.json') };
    const error = (await diffCommand(files).catch((e: unknown) => e)) as { exitCode: number };
    return error.exitCode;
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
}

/** The two documents give one IR and the same warnings, and `diffSpecs` reports nothing in the two directions. */
function expectSameReading(actual: Parsed, expected: Parsed, label: string): void {
  expect(actual, label).toEqual(expected);
  expect(JSON.stringify(actual.spec) === JSON.stringify(expected.spec), label).toBe(true);
  expect(diffSpecs(actual.spec, expected.spec).changes, label).toEqual([]);
  expect(diffSpecs(expected.spec, actual.spec).changes, label).toEqual([]);
}

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str: Schema = { type: 'string' };
const int: Schema = { type: 'integer' };
const bool: Schema = { type: 'boolean' };
const obj = (properties: Schema, required?: string[]): Schema => ({
  type: 'object',
  properties,
  ...(required ? { required } : {}),
});
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const body = (schema: unknown) => ({ required: true, ...json(schema) });
const ok = (schema: unknown) => ({ '200': { description: 'OK', ...json(schema) } });
/** An object with a `kind` of one value. */
const pinned = (kind: string, extra: string): Schema =>
  obj({ kind: { type: 'string', enum: [kind] }, [extra]: str }, ['kind']);

/** Each spelling of a schema that admits `null` alone, as the schema of the component `Nothing`. */
const NOTHINGS: Array<[string, Schema]> = [
  ["type: 'null'", { type: 'null' }],
  ["type: ['null']", { type: ['null'] }],
  ['const: null', { const: null }],
  ['enum: [null]', { enum: [null] }],
  ['type: null, with text', { type: 'null', title: 'Nothing', description: 'No value.' }],
];

/** The two spellings of the variant: the `$ref` to `Nothing`, and the schema of `Nothing` in its place. */
const spellings = (nothing: Schema): { ref: Variant; inline: Variant } => ({
  ref: () => ref('Nothing'),
  inline: () => ({ ...nothing }),
});

/** The components that a site can name, beside `Nothing`. */
const TARGETS: Schema = {
  Kind: { type: 'string', enum: ['cat', 'dog'] },
  Owner: obj({ id: str }),
  Dog: pinned('dog', 'bark'),
  Cat: pinned('cat', 'purr'),
};

/** The parts of a document that a site adds to `GET /pets/{petId}` (`getPet`), which returns `Pet`. */
interface Parts {
  /** Properties of `Pet`. */
  pet?: Schema;
  schemas?: Schema;
  parameters?: unknown[];
  /** Headers of the `200` response of `getPet`. */
  headers?: Schema;
  paths?: Schema;
  webhooks?: Schema;
}

function documentOf(version: Version, nothing: Schema, parts: Parts): Schema {
  return {
    openapi: version,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: str }, ...(parts.parameters ?? [])],
          responses: {
            '200': { description: 'OK', ...(parts.headers ? { headers: parts.headers } : {}), ...json(ref('Pet')) },
          },
        },
      },
      ...parts.paths,
    },
    ...(parts.webhooks ? { webhooks: parts.webhooks } : {}),
    components: { schemas: { ...TARGETS, Nothing: nothing, ...parts.schemas, Pet: obj({ id: str, ...parts.pet }) } },
  };
}

/** `POST /pets` (`createPet`). */
const post = (operation: Schema): Parts => ({
  paths: { '/pets': { post: { operationId: 'createPet', responses: ok(ref('Pet')), ...operation } } },
});

/** Each site that can hold a union with the variant. */
const SITES: Record<string, (x: Variant) => Parts> = {
  'a field, `oneOf`': (x) => ({ pet: { f: { oneOf: [x(), int] } } }),
  'a field, `anyOf`, the variant last': (x) => ({ pet: { f: { anyOf: [str, x()] } } }),
  'a field, one variant': (x) => ({ pet: { f: { oneOf: [x()] } } }),
  'a field, a nullable wrapper around a model': (x) => ({ pet: { f: { oneOf: [ref('Owner'), x()] } } }),
  'a field, a nullable wrapper around an enum': (x) => ({ pet: { f: { anyOf: [ref('Kind'), x()] } } }),
  'a field, under the `discriminator` keyword': (x) => ({
    pet: { f: { oneOf: [ref('Dog'), ref('Cat'), x()], discriminator: { propertyName: 'kind' } } },
  }),
  'a field, beside string consts': (x) => ({ pet: { f: { oneOf: [{ const: 'a' }, { const: 'b' }, x()] } } }),
  'a field, a variant of a nested union': (x) => ({ pet: { f: { oneOf: [{ anyOf: [x(), int] }, bool] } } }),
  'a field, a union member of an `allOf`': (x) => ({
    pet: { f: { allOf: [ref('Owner'), { oneOf: [ref('Dog'), x()] }] } },
  }),
  'the items of an array': (x) => ({ pet: { f: { type: 'array', items: { oneOf: [ref('Owner'), x()] } } } }),
  'the values of a map': (x) => ({ pet: { f: { type: 'object', additionalProperties: { anyOf: [x(), int] } } } }),
  'a union component': (x) => ({ schemas: { Age: { oneOf: [x(), int] } }, pet: { f: ref('Age') } }),
  'a component, a nullable wrapper around a model': (x) => ({
    schemas: { MaybeOwner: { oneOf: [ref('Owner'), x()] } },
    pet: { f: ref('MaybeOwner') },
  }),
  'a component, beside string consts': (x) => ({
    schemas: { Mood: { oneOf: [{ const: 'a' }, { const: 'b' }, x()] } },
    pet: { f: ref('Mood') },
  }),
  'a pointer to the variant': (x) => ({
    pet: { f: { oneOf: [x(), int] }, g: { $ref: '#/components/schemas/Pet/properties/f/oneOf/0' } },
  }),
  'a query parameter': (x) => ({ parameters: [{ name: 'q', in: 'query', schema: { oneOf: [x(), int] } }] }),
  'a response header': (x) => ({ headers: { 'X-Age': { schema: { anyOf: [x(), int] } } } }),
  'a request body, models': (x) => post({ requestBody: body({ oneOf: [ref('Dog'), ref('Cat'), x()] }) }),
  'a request body, a nullable wrapper': (x) => post({ requestBody: body({ oneOf: [ref('Owner'), x()] }) }),
  'a request body, a field': (x) => post({ requestBody: body(obj({ age: { oneOf: [x(), int] } })) }),
  'a response': (x) => post({ responses: ok({ oneOf: [x(), int] }) }),
  'a response, models': (x) => post({ responses: ok({ anyOf: [ref('Dog'), ref('Cat'), x()] }) }),
  'a webhook payload': (x) => ({
    webhooks: {
      petChanged: {
        post: {
          operationId: 'petChanged',
          requestBody: body({ oneOf: [ref('Dog'), ref('Cat'), x()] }),
          responses: { '200': { description: 'OK' } },
        },
      },
    },
  }),
};

/** A type, in full. */
function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'primitive':
      return type.type;
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'union':
      return `union(${type.variants.map(show).join(' | ')})`;
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return JSON.stringify(type.value);
    default:
      return JSON.stringify(type);
  }
}

const fieldOf = (spec: ApiSpec, model: string, field: string): TypeRef | undefined =>
  spec.models.find((m) => m.name === model)?.fields.find((f) => f.name === field)?.type;

// ---------------------------------------------------------------------------
// The documents of the issue
// ---------------------------------------------------------------------------

/** The document of the issue: `Pet.age` is `oneOf: [X, integer]`, and `Pet.size` is `anyOf: [string, X]`. */
const issueDocument = (version: Version, nothing: Schema, x: Variant): Schema =>
  documentOf(version, nothing, { pet: { age: { oneOf: [x(), int] }, size: { anyOf: [str, x()] } } });

describe('#917: the documents of the issue', () => {
  it('reads the `$ref` to each spelling of `Nothing` as the `null` variant (OAS 3.1.0)', async () => {
    const lines: string[] = [];
    for (const [label, nothing] of NOTHINGS) {
      const { spec } = await parse(issueDocument('3.1.0', nothing, spellings(nothing).ref));
      lines.push(`${label}: age: ${show(fieldOf(spec, 'Pet', 'age'))}, size: ${show(fieldOf(spec, 'Pet', 'size'))}`);
    }
    // Before, each line was `age: union(nullable<Nothing> | integer), size: union(string | nullable<Nothing>)`.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "type: 'null': age: nullable<integer>, size: nullable<string>
      type: ['null']: age: nullable<integer>, size: nullable<string>
      const: null: age: nullable<integer>, size: nullable<string>
      enum: [null]: age: nullable<integer>, size: nullable<string>
      type: null, with text: age: nullable<integer>, size: nullable<string>"
    `);
  });

  for (const version of VERSIONS) {
    it(`gives one IR for the two documents, and \`oagen diff\` reports nothing (OAS ${version})`, async () => {
      for (const [label, nothing] of NOTHINGS) {
        const { ref: byRef, inline } = spellings(nothing);
        const referenced = issueDocument(version, nothing, byRef);
        const written = issueDocument(version, nothing, inline);
        expectSameReading(await parse(referenced), await parse(written), label);
        // Before, the two commands exited 2, with a breaking `field-type-changed` on `Pet.age` and `Pet.size`.
        expect(await diffExit(written, referenced), label).toBe(0);
        expect(await diffExit(referenced, written), label).toBe(0);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Each site
// ---------------------------------------------------------------------------

describe('#917: each site reads the `$ref` as the schema written in its place', () => {
  for (const version of VERSIONS) {
    describe(`OAS ${version}`, () => {
      for (const [site, parts] of Object.entries(SITES)) {
        it(site, async () => {
          for (const [label, nothing] of NOTHINGS) {
            const { ref: byRef, inline } = spellings(nothing);
            const written = await parse(documentOf(version, nothing, parts(inline)));
            expectSameReading(await parse(documentOf(version, nothing, parts(byRef))), written, label);
          }
        });
      }
    });
  }

  it('gives these types (OAS 3.1.0)', async () => {
    const lines: string[] = [];
    for (const site of [
      'a field, `oneOf`',
      'a field, a nullable wrapper around a model',
      'a field, under the `discriminator` keyword',
      'a field, beside string consts',
      'the items of an array',
      'a query parameter',
      'a response header',
    ]) {
      const { spec } = await parse(
        documentOf(
          '3.1.0',
          { type: 'null' },
          SITES[site]!(() => ref('Nothing')),
        ),
      );
      const operation = spec.services.flatMap((service) => service.operations).find((op) => op.name === 'getPet');
      const types = [
        fieldOf(spec, 'Pet', 'f'),
        operation?.queryParams.find((p) => p.name === 'q')?.type,
        operation?.responseHeaders?.find((h) => h.name === 'X-Age')?.type,
      ].filter((type) => type !== undefined);
      lines.push(`${site}: ${types.map(show).join(', ')}`);
    }
    for (const site of ['a request body, models', 'a request body, a nullable wrapper', 'a response']) {
      const { spec } = await parse(
        documentOf(
          '3.1.0',
          { type: 'null' },
          SITES[site]!(() => ref('Nothing')),
        ),
      );
      const operation = spec.services.flatMap((service) => service.operations).find((op) => op.name === 'createPet');
      const type = operation?.requestBody ?? operation?.response;
      lines.push(`${site}: ${show(type)}`);
    }
    // Before, each union kept `nullable<Nothing>` as a variant: `a field, \`oneOf\`: union(nullable<Nothing> | integer)`.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a field, \`oneOf\`: nullable<integer>
      a field, a nullable wrapper around a model: nullable<Owner>
      a field, under the \`discriminator\` keyword: nullable<union(Dog | Cat)>
      a field, beside string consts: nullable<enum PetF>
      the items of an array: nullable<Owner>[]
      a query parameter: nullable<integer>
      a response header: nullable<integer>
      a request body, models: nullable<union(Dog | Cat)>
      a request body, a nullable wrapper: nullable<Owner>
      a response: nullable<integer>"
    `);
  });
});

// ---------------------------------------------------------------------------
// A chain of `$ref`s
// ---------------------------------------------------------------------------

describe('#917: a chain of `$ref`s to `Nothing`', () => {
  const field = (x: Variant): Parts => ({
    schemas: { Nil: ref('Nothing'), Void: ref('Nil'), Holder: obj({ none: { type: 'null' } }) },
    pet: { f: { oneOf: [x(), int] } },
  });

  for (const version of VERSIONS) {
    it(`reads an alias of \`Nothing\`, and a pointer to a \`null\` schema, as the \`null\` variant (OAS ${version})`, async () => {
      const written = await parse(
        documentOf(
          version,
          { type: 'null' },
          field(() => ({ type: 'null' })),
        ),
      );
      for (const target of [
        ref('Nil'),
        ref('Void'),
        { $ref: '#/components/schemas/Holder/properties/none' },
        { ...ref('Nil'), description: 'No value.' },
      ]) {
        const referenced = await parse(
          documentOf(
            version,
            { type: 'null' },
            field(() => ({ ...target })),
          ),
        );
        expectSameReading(referenced, written, JSON.stringify(target));
      }
      expect(show(fieldOf(written.spec, 'Pet', 'f'))).toBe('nullable<integer>');
    });
  }

  it('ends a chain of `$ref`s that leads back to itself, and leaves the variant as it was', async () => {
    // The bundler rejects such a chain before the parser runs. A `transformSpec` hook can write it.
    const doc = documentOf(
      '3.1.0',
      { type: 'null' },
      {
        schemas: { Loop: { type: 'object' }, Loop2: { type: 'object' } },
        pet: { f: { oneOf: [ref('Loop'), int] }, g: { anyOf: [ref('Loop2'), ref('Nothing')] } },
      },
    );
    const { spec } = await parse(doc, {
      transformSpec: (document) => {
        const { schemas } = document.components as { schemas: Record<string, unknown> };
        Object.assign(schemas, { Loop: ref('Loop2'), Loop2: ref('Loop') });
        return document;
      },
    });
    // `f` is as before. Before, `g` was `union(Loop2 | nullable<Nothing>)`.
    expect(`f: ${show(fieldOf(spec, 'Pet', 'f'))}, g: ${show(fieldOf(spec, 'Pet', 'g'))}`).toBe(
      'f: union(Loop | integer), g: nullable<Loop2>',
    );
  });
});

// ---------------------------------------------------------------------------
// What stays
// ---------------------------------------------------------------------------

describe('#917: the limits of the rule', () => {
  const fieldsOf = async (pet: Schema, schemas: Schema = {}): Promise<string> => {
    const { spec } = await parse(documentOf('3.1.0', { type: 'null' }, { pet, schemas }));
    return Object.keys(pet)
      .map((name) => `${name}: ${show(fieldOf(spec, 'Pet', name))}`)
      .join(', ');
  };

  it('keeps a `$ref` to a component that admits `null` beside another type as a variant', async () => {
    // As before #917.
    expect(
      await fieldsOf(
        { f: { oneOf: [ref('MaybeName'), int] }, g: { oneOf: [ref('MaybeOwner'), int] } },
        {
          MaybeName: { type: ['string', 'null'] },
          MaybeOwner: { type: ['object', 'null'], properties: { id: str } },
        },
      ),
    ).toMatchInlineSnapshot(`"f: union(nullable<string> | integer), g: union(nullable<MaybeOwner> | integer)"`);
  });

  it('keeps `type: null` beside a `$ref` to a component that admits no `null` as the reference (#873)', async () => {
    expect(
      await fieldsOf({
        f: { oneOf: [{ ...ref('Kind'), type: 'null' }, int] },
        g: { anyOf: [{ ...ref('Kind'), type: ['null'] }, int] },
      }),
    ).toBe('f: union(enum Kind | integer), g: union(enum Kind | integer)');
  });

  it('keeps a `$ref` to `Nothing` that is no variant of a union as the reference', async () => {
    // As before #917.
    expect(
      await fieldsOf({
        f: ref('Nothing'),
        g: { allOf: [ref('Nothing')] },
        h: { type: 'array', items: ref('Nothing') },
      }),
    ).toMatchInlineSnapshot(`"f: nullable<Nothing>, g: nullable<Nothing>, h: nullable<Nothing>[]"`);
  });

  it('keeps a `$ref` with a keyword beside it that rejects `null` as the reference, in OAS 3.1 (#785)', async () => {
    // JSON Schema 2020-12 applies a `type` beside a `$ref` with it. A `type` that names no `null`
    // rejects the `null` of `Nothing`, at each `$ref` of a chain. The parser reads the `$ref` as
    // the reference without its `null`, as before #917. An `allOf` beside the `$ref` stays as
    // before too. An OAS 3.0 document ignores the keywords beside a `$ref`.
    const pet = {
      f: { anyOf: [{ ...ref('Nothing'), type: 'string' }, int] },
      g: { oneOf: [ref('NotNull'), int] },
      h: { oneOf: [{ ...ref('Nothing'), allOf: [str] }, int] },
      k: { oneOf: [{ ...ref('Nothing'), type: ['null'] }, int] },
    };
    const schemas = { NotNull: { ...ref('Nothing'), type: ['string'] } };
    const lines = async (version: Version): Promise<string> => {
      const { spec } = await parse(documentOf(version, { type: 'null' }, { pet, schemas }));
      return Object.keys(pet)
        .map((name) => `${name}: ${show(fieldOf(spec, 'Pet', name))}`)
        .join(', ');
    };
    // `f`, `g` and `h` are as before #917. A `type` that names `null` rejects nothing: before, `k`
    // was `union(nullable<Nothing> | integer)`.
    expect(await lines('3.1.0')).toBe(
      'f: union(Nothing | integer), g: union(NotNull | integer), h: union(Nothing | integer), k: nullable<integer>',
    );
    expect(await lines('3.0.3')).toBe(
      'f: nullable<integer>, g: nullable<integer>, h: nullable<integer>, k: nullable<integer>',
    );
  });

  it('keeps a list that a `oneOf` shares with an `allOf` as written in the `allOf`', async () => {
    // A YAML alias or a `transformSpec` hook can write one list in two places.
    const doc = documentOf(
      '3.1.0',
      { type: 'null' },
      {
        pet: { f: { oneOf: [ref('Nothing')] }, g: { allOf: [ref('Nothing')] } },
      },
    );
    const share = (document: Schema): Schema => {
      const { Pet } = (document.components as { schemas: Record<string, { properties: Record<string, Schema> }> })
        .schemas;
      Pet!.properties.g!.allOf = Pet!.properties.f!.oneOf;
      return document;
    };
    const shared = await parse(doc, { transformSpec: share });
    expect(shared).toEqual(await parse(doc));
    expect(show(fieldOf(shared.spec, 'Pet', 'g'))).toBe('nullable<Nothing>');
  });

  it('never writes to the document that a `transformSpec` hook returns', async () => {
    const doc = issueDocument('3.1.0', { type: 'null' }, () => ref('Nothing'));
    const own = structuredClone(doc);
    const { spec } = await parse(doc, { transformSpec: () => own });
    expect(show(fieldOf(spec, 'Pet', 'age'))).toBe('nullable<integer>');
    expect(own).toEqual(doc);
  });
});
