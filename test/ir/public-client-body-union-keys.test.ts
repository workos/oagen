import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import type { ApiSpec, Model, Operation, TypeRef, UnionType } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';

/**
 * Follow-up G22 of #815: a `oneOf` request body now has `compositionKind`
 * and the discriminator that the parser finds (see
 * `test/parser/request-body-union-keys.test.ts`). This file pins what the
 * public-client surface does with the two keys:
 *
 * - A narrowed body keeps `compositionKind`. The mapping of its
 *   discriminator has the variants that stay, and no other.
 * - The mapping names the copy of a variant, when the body refers to a copy.
 * - With `omitFields`, a body union does not keep a discriminator on an
 *   omitted field. Before the follow-up such a body had no discriminator
 *   without the `discriminator` keyword, so the name of an omitted field
 *   was not in the body.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g22-surface-'));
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

/**
 * The surface, with two checks that each case must pass: the run does not
 * change its input, and a second run over the result changes nothing.
 */
function narrow(
  input: ApiSpec,
  options: PublicClientOptions = {},
  hints?: Record<string, OperationHint>,
): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  expect(toPublicClientSurface(once.spec, once.operationHints, options)).toEqual(once);
  return once;
}

type Schema = Record<string, unknown>;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str = { type: 'string' };
const MARK = { 'x-public-client': true };
/** A property with one value: `const` in OpenAPI 3.1, an `enum` of one value in 3.0. */
const pinned = (version: Version, value: string): Schema =>
  version === '3.0.3' ? { type: 'string', enum: [value] } : { type: 'string', const: value };
/** An object that has `kind` with one value, `name` and `secret`. */
const animal = (version: Version, kind: string, extra: Schema = {}): Schema => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: pinned(version, kind), name: str, secret: str },
  ...extra,
});
const KEYWORD = { discriminator: { propertyName: 'kind' } };
const MAPPED = {
  discriminator: {
    propertyName: 'kind',
    mapping: { dog: '#/components/schemas/Dog', bird: '#/components/schemas/Bird', cat: '#/components/schemas/Cat' },
  },
};
/** The three components as variants. `Dog` and `Cat` carry the mark, and `Bird` does not. */
const REFS = [ref('Dog'), ref('Bird'), ref('Cat')];

interface DocOptions {
  version: Version;
  /** More keys of the Operation Object of `POST /pets`. */
  operation?: Schema;
}

/** `POST /pets` (`createPet`) with the request body `content`: one schema for each media type. */
function petsDoc(content: Record<string, unknown>, { version, operation }: DocOptions): Schema {
  return {
    openapi: version,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: {
            required: true,
            content: Object.fromEntries(Object.entries(content).map(([type, schema]) => [type, { schema }])),
          },
          responses: { 204: { description: 'ok' } },
          ...operation,
        },
      },
    },
    components: {
      schemas: {
        AnyPet: { oneOf: REFS },
        Bird: animal(version, 'bird'),
        Cat: animal(version, 'cat', MARK),
        Dog: animal(version, 'dog', MARK),
        Pet: { type: 'object', properties: { id: str } },
      },
    },
  };
}

const opOf = (spec: ApiSpec): Operation => {
  const [op] = spec.services.flatMap((s) => s.operations);
  expect(op).toBeDefined();
  return op;
};
const entryOf = (op: Operation, contentType: string): TypeRef | undefined =>
  op.requestBodyContents?.find((c) => c.contentType === contentType)?.type;
const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
const fieldNames = (spec: ApiSpec, name: string): string[] | undefined =>
  modelOf(spec, name)?.fields.map((f) => f.name);
const unwrap = (type: TypeRef | undefined): TypeRef | undefined =>
  type?.kind === 'nullable' ? unwrap(type.inner) : type;
const unionOf = (type: TypeRef | undefined): UnionType | undefined => {
  const inner = unwrap(type);
  return inner?.kind === 'union' ? inner : undefined;
};

/** One line for a type: the names, and each key of a union that an emitter can read. */
function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'model':
      return type.name;
    case 'union': {
      const keys: string[] = [];
      if (type.compositionKind) keys.push(type.compositionKind);
      if (type.discriminator) {
        keys.push(`discriminator ${type.discriminator.property} ${JSON.stringify(type.discriminator.mapping)}`);
      }
      return `union(${type.variants.map(show).join(' | ')}${keys.map((key) => `; ${key}`).join('')})`;
    }
    default:
      return type.kind;
  }
}

/** Each string in a value: each name that an emitter can read from a type. */
const stringsOf = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(stringsOf) : [];
};

/** Each target of the mapping of a body union is the model of a variant of that union, and a model of the spec. */
function expectTrueMapping(spec: ApiSpec, type: TypeRef | undefined): void {
  const union = unionOf(type);
  expect(union?.discriminator).toBeDefined();
  const variants = union!.variants.map((variant) => {
    const inner = unwrap(variant);
    return inner?.kind === 'model' ? inner.name : undefined;
  });
  expect(Object.values(union!.discriminator!.mapping)).toEqual(variants);
  for (const name of variants) expect(modelOf(spec, name!), name).toBeDefined();
}

/** The inline variants of a body: three objects, with the mark on `dog` and on `cat`. */
const inlineVariants = (version: Version): Schema[] => [
  animal(version, 'dog', MARK),
  animal(version, 'bird'),
  animal(version, 'cat', MARK),
];

// ---------------------------------------------------------------------------
// A narrowed body
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g22: the surface of a `oneOf` body, OpenAPI %s', (version) => {
  const KEPT = 'union(Dog | Cat; oneOf; discriminator kind {"dog":"Dog","cat":"Cat"})';

  it.each([
    ['without the keyword', { oneOf: REFS }],
    ['under the keyword', { oneOf: REFS, ...KEYWORD }],
    ['with a `mapping`', { oneOf: REFS, ...MAPPED }],
  ])('keeps `compositionKind` and the entries of the variants that stay, %s', async (_label, schema) => {
    const input = await parse(petsDoc({ [JSON_TYPE]: schema }, { version }));
    // The body of the document has an entry for each of the three variants.
    expect(show(opOf(input).requestBody)).toBe(
      'union(Dog | Bird | Cat; oneOf; discriminator kind {"dog":"Dog","bird":"Bird","cat":"Cat"})',
    );
    const surface = narrow(input);
    // Before the fix: `union(Dog | Cat)` without the keyword, and `discriminator kind {}` under it.
    expect(show(opOf(surface.spec).requestBody)).toBe(KEPT);
    expect(opOf(surface.spec).requestBody).toEqual({
      kind: 'union',
      variants: [
        { kind: 'model', name: 'Dog' },
        { kind: 'model', name: 'Cat' },
      ],
      compositionKind: 'oneOf',
      discriminator: { property: 'kind', mapping: { dog: 'Dog', cat: 'Cat' } },
    });
  });

  it('keeps the two keys of a nullable body below the `nullable` wrapper', async () => {
    const schema = version === '3.0.3' ? { oneOf: REFS, nullable: true } : { oneOf: [...REFS, { type: 'null' }] };
    const surface = narrow(await parse(petsDoc({ [JSON_TYPE]: schema }, { version })));
    expect(show(opOf(surface.spec).requestBody)).toBe(`nullable<${KEPT}>`);
  });

  it('keeps the entries of the inline variants that stay, by the names of their models', async () => {
    const surface = narrow(await parse(petsDoc({ [JSON_TYPE]: { oneOf: inlineVariants(version) } }, { version })));
    const body = opOf(surface.spec).requestBody;
    expectTrueMapping(surface.spec, body);
    expect(unionOf(body)?.compositionKind).toBe('oneOf');
    expect(Object.keys(unionOf(body)!.discriminator!.mapping)).toEqual(['dog', 'cat']);
    if (version === '3.1.0') {
      expect(show(body)).toBe(
        'union(DogCreatePetRequest | CatCreatePetRequest; oneOf; ' +
          'discriminator kind {"dog":"DogCreatePetRequest","cat":"CatCreatePetRequest"})',
      );
    }
  });

  it('keeps one entry when one variant stays', async () => {
    const schema = { oneOf: [ref('Dog'), ref('Bird')] };
    const surface = narrow(await parse(petsDoc({ [JSON_TYPE]: schema }, { version })));
    expect(show(opOf(surface.spec).requestBody)).toBe('union(Dog; oneOf; discriminator kind {"dog":"Dog"})');
  });

  it('narrows the two keys in each media type', async () => {
    const content = { [JSON_TYPE]: { oneOf: inlineVariants(version) }, [FORM_TYPE]: { oneOf: REFS } };
    const surface = narrow(await parse(petsDoc(content, { version })));
    const op = opOf(surface.spec);
    expect(entryOf(op, JSON_TYPE)).toBe(op.requestBody);
    expectTrueMapping(surface.spec, op.requestBody);
    expect(show(entryOf(op, FORM_TYPE))).toBe(KEPT);
  });

  it('gives the surface of the document without the media type that the run drops', async () => {
    // Only the form body has a public variant, so the run drops the JSON body.
    const content = { [JSON_TYPE]: { oneOf: [ref('Pet'), ref('Bird')] }, [FORM_TYPE]: { oneOf: REFS, ...KEYWORD } };
    const { [JSON_TYPE]: _json, ...formOnly } = content;
    for (const options of [{}, { omitFields: ['secret'] }, { omitFields: ['kind'] }]) {
      const surface = narrow(await parse(petsDoc(content, { version })), options);
      expect(opOf(surface.spec).requestBodyContentTypes).toEqual([FORM_TYPE]);
      expect(surface).toEqual(narrow(await parse(petsDoc(formOnly, { version })), options));
    }
    const surface = narrow(await parse(petsDoc(content, { version })));
    expect(show(opOf(surface.spec).requestBody)).toBe(KEPT);
  });

  it('keeps the union of an operation that carries the mark as the document writes it', async () => {
    const input = await parse(petsDoc({ [JSON_TYPE]: { oneOf: REFS } }, { version, operation: MARK }));
    const surface = narrow(input);
    expect(opOf(surface.spec).requestBody).toEqual(opOf(input).requestBody);
    expect(show(opOf(surface.spec).requestBody)).toBe(
      'union(Dog | Bird | Cat; oneOf; discriminator kind {"dog":"Dog","bird":"Bird","cat":"Cat"})',
    );
  });

  it('names the copy of a variant in the mapping', async () => {
    // A response reads `Dog`, so `omitFields` gives the body a copy of `Dog` without `secret`.
    const operation = { responses: { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: ref('Dog') } } } } };
    const input = await parse(petsDoc({ [JSON_TYPE]: { oneOf: REFS } }, { version, operation }));
    const surface = narrow(input, { omitFields: ['secret'] });
    const body = opOf(surface.spec).requestBody;
    expect(show(body)).toBe(
      'union(DogPublicClient | Cat; oneOf; discriminator kind {"dog":"DogPublicClient","cat":"Cat"})',
    );
    expectTrueMapping(surface.spec, body);
    expect(fieldNames(surface.spec, 'DogPublicClient')).toEqual(['kind', 'name']);
    expect(fieldNames(surface.spec, 'Dog')).toEqual(['kind', 'name', 'secret']);
  });

  it('keeps the mapping true to the variants with `split`, `defaults` and `inferFromClient` hints', async () => {
    const hints: Record<string, OperationHint> = {
      'POST /pets': {
        split: [
          { name: 'createDog', targetVariant: 'Dog', exposedParams: ['name'] },
          { name: 'createBird', targetVariant: 'Bird', exposedParams: ['name'] },
        ],
        defaults: { kind: 'dog' },
        inferFromClient: ['name'],
      },
    };
    const input = await parse(petsDoc({ [JSON_TYPE]: { oneOf: REFS } }, { version }));
    for (const options of [{}, { omitFields: ['secret'] }]) {
      const surface = narrow(input, options, hints);
      expect(show(opOf(surface.spec).requestBody)).toBe(KEPT);
      expect(surface.operationHints?.['POST /pets']?.split?.map((wrapper) => wrapper.targetVariant)).toEqual(['Dog']);
    }
  });
});

// ---------------------------------------------------------------------------
// A discriminator on an omitted field
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g22: a body union and `omitFields`, OpenAPI %s', (version) => {
  const omitKind = { omitFields: ['kind'] };

  it.each([
    ['without the keyword', { oneOf: REFS }],
    ['under the keyword', { oneOf: REFS, ...KEYWORD }],
    ['with a `mapping`', { oneOf: REFS, ...MAPPED }],
  ])('does not keep a discriminator on an omitted field, %s', async (_label, schema) => {
    const input = await parse(petsDoc({ [JSON_TYPE]: schema }, { version }));
    const surface = narrow(input, omitKind);
    const op = opOf(surface.spec);
    // The variants that stay do not have `kind`, and the body does not name it.
    expect(show(op.requestBody)).toBe('union(Dog | Cat; oneOf)');
    expect(fieldNames(surface.spec, 'Dog')).toEqual(['name', 'secret']);
    expect(fieldNames(surface.spec, 'Cat')).toEqual(['name', 'secret']);
    expect(stringsOf(op.requestBody)).not.toContain('kind');
    expect(stringsOf(op.requestBodyContents)).not.toContain('kind');
  });

  it('does not keep it in each media type, below a `nullable` wrapper, and for inline variants', async () => {
    const nullable = version === '3.0.3' ? { oneOf: REFS, nullable: true } : { oneOf: [...REFS, { type: 'null' }] };
    const content = { [JSON_TYPE]: { oneOf: inlineVariants(version) }, [FORM_TYPE]: nullable };
    const surface = narrow(await parse(petsDoc(content, { version })), omitKind);
    const op = opOf(surface.spec);
    expect(unionOf(op.requestBody)).toMatchObject({ compositionKind: 'oneOf' });
    expect(unionOf(op.requestBody)?.variants).toHaveLength(2);
    expect(unionOf(op.requestBody)).not.toHaveProperty('discriminator');
    expect(entryOf(op, JSON_TYPE)).toBe(op.requestBody);
    expect(show(entryOf(op, FORM_TYPE))).toBe('nullable<union(Dog | Cat; oneOf)>');
  });

  it('does not keep it in the body of an operation that carries the mark', async () => {
    const input = await parse(petsDoc({ [JSON_TYPE]: { oneOf: REFS } }, { version, operation: MARK }));
    expect(show(opOf(narrow(input, omitKind).spec).requestBody)).toBe('union(Dog | Bird | Cat; oneOf)');
  });

  it('keeps a discriminator on a field that the run does not omit', async () => {
    const input = await parse(petsDoc({ [JSON_TYPE]: { oneOf: REFS } }, { version }));
    for (const options of [{ omitFields: ['secret'] }, { omitFields: ['name', 'secret'] }]) {
      expect(show(opOf(narrow(input, options).spec).requestBody)).toBe(
        'union(Dog | Cat; oneOf; discriminator kind {"dog":"Dog","cat":"Cat"})',
      );
    }
  });

  it('keeps an entry whose value is the name of an omitted field', async () => {
    // A key of a mapping is a value of the discriminator property, not the name of a field.
    const grant = (value: string, field: string, extra: Schema = {}): Schema => ({
      type: 'object',
      properties: { grant_type: pinned(version, value), [field]: str, scope: str },
      ...extra,
    });
    const schema = { oneOf: [grant('password', 'password', MARK), grant('code', 'code', MARK)] };
    const surface = narrow(await parse(petsDoc({ [JSON_TYPE]: schema }, { version })), { omitFields: ['password'] });
    const body = unionOf(opOf(surface.spec).requestBody)!;
    expectTrueMapping(surface.spec, body);
    expect(body.discriminator?.property).toBe('grant_type');
    expect(Object.keys(body.discriminator!.mapping)).toEqual(['password', 'code']);
    expect(fieldNames(surface.spec, body.discriminator!.mapping.password)).toEqual(['grant_type', 'scope']);
  });

  it('gives the result of one run when a later run has the name', async () => {
    const input = await parse(
      petsDoc({ [JSON_TYPE]: { oneOf: REFS }, [FORM_TYPE]: { oneOf: REFS, ...KEYWORD } }, { version }),
    );
    const first = narrow(input);
    expect(show(opOf(first.spec).requestBody)).toContain('discriminator kind');
    const later = narrow(first.spec, omitKind, first.operationHints);
    expect(later).toEqual(narrow(input, omitKind));
    expect(show(opOf(later.spec).requestBody)).toBe('union(Dog | Cat; oneOf)');
  });

  it('removes the discriminator of a `oneOf` component too, since follow-up G03', async () => {
    // The run narrows the component and strips its variants. Before G03 the component kept its
    // discriminator on the omitted field. Now it follows the rule of a union that a body writes
    // inline. Without the option the discriminator stays, with the entries of the variants that stay.
    const input = await parse(petsDoc({ [JSON_TYPE]: ref('AnyPet') }, { version }));
    const surface = narrow(input, omitKind);
    expect(show(opOf(surface.spec).requestBody)).toBe('AnyPet');
    expect(modelOf(surface.spec, 'AnyPet')).not.toHaveProperty('discriminator');
    expect(modelOf(surface.spec, 'AnyPet')?.variants).toHaveLength(2);
    expect(fieldNames(surface.spec, 'Dog')).toEqual(['name', 'secret']);
    expect(modelOf(narrow(input).spec, 'AnyPet')?.discriminator).toEqual({
      property: 'kind',
      mapping: { dog: 'Dog', cat: 'Cat' },
    });
  });
});
