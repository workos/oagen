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
import type { ApiSpec, Model, Operation, TypeRef, UnionType } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';

/**
 * Follow-up F12 of PR #814 (issue #810): `toPublicClientSurface` does not read the keyword of a
 * union body. An `anyOf` body keeps an operation through its marked variants and is narrowed to
 * them, as a `oneOf` body is. The docs named `oneOf` only, and no test had an `anyOf` body.
 *
 * These tests pin three things:
 *
 * - A document with `anyOf` gives the surface of the same document with `oneOf`.
 * - The narrowed `anyOf` body is the full body less its unmarked variants. It stays an `anyOf`,
 *   so it permits no value that the full body refuses.
 * - Which bodies the parser reads as a union. The run reads the marks of a union only: a body
 *   that is not a union keeps no operation, and stays as written beside a body that keeps one.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const KEYWORDS = ['oneOf', 'anyOf'] as const;
type Keyword = (typeof KEYWORDS)[number];
const otherKeyword = (keyword: Keyword): Keyword => (keyword === 'oneOf' ? 'anyOf' : 'oneOf');

const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const MARK = { 'x-public-client': true };
const NULL = { type: 'null' };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-f12-'));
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

/** A copy of `value` in which each union written with `from` is written with `to`. */
function withKeyword<T>(value: T, from: Keyword, to: Keyword): T {
  // `structuredClone` keeps the TypeRef that `requestBody` shares with its media-type entry.
  const copy = structuredClone(value);
  const seen = new Set<object>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    const record = node as Record<string, unknown>;
    if (record.compositionKind === from) record.compositionKind = to;
    for (const child of Object.values(record)) visit(child);
  };
  visit(copy);
  return copy;
}

/**
 * The surface, with three checks every case must pass:
 *
 * - the input is not touched;
 * - a second run over the result, with the same options, changes nothing;
 * - the run does not read the keyword: the surface of the IR with each `oneOf` written as
 *   `anyOf` (and the reverse) is the surface with the same exchange.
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
  for (const from of KEYWORDS) {
    const to = otherKeyword(from);
    expect(toPublicClientSurface(withKeyword(input, from, to), hints, options)).toEqual(withKeyword(once, from, to));
  }
  return once;
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
/** A union schema: each variant is the name of a component, or a schema. */
const union = (keyword: Keyword, ...variants: (string | Record<string, unknown>)[]) => ({
  [keyword]: variants.map((v) => (typeof v === 'string' ? schemaRef(v) : v)),
});
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});
const STRING = { type: 'string' };
const okResponse = (schema: unknown, extra: Record<string, unknown> = {}) => ({
  200: { description: 'ok', content: { [JSON_TYPE]: { schema } }, ...extra },
});
const bodyOf = (content: Record<string, unknown>) => ({
  content: Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }])),
});
/** An object that pins `kind` to one value. */
const animal = (kind: string, extra: Record<string, unknown> = {}) => ({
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
  operation?: Record<string, unknown>;
  /** More paths and more components. */
  paths?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
}

/**
 * A document with one operation, `POST /pets` (`createPet`), that carries no mark. `Dog` and
 * `Puppy` carry `x-public-client: true`; `Cat` and `Bird` do not.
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
        Result: object({ ok: { type: 'boolean' } }),
        ...doc.schemas,
      },
    },
  };
}

/** An operation that sends `schema` as JSON, with more keys of the Operation Object. */
const sender = (operationId: string, schema: unknown, extra: Record<string, unknown> = {}) => ({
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

/** The TypeRef of a `$ref` to component `name`. */
const modelRef = (name: string): TypeRef => ({ kind: 'model', name });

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
/** The type of one media type of an operation. */
const entryOf = (o: Operation, mediaType: string): TypeRef | undefined =>
  o.requestBodyContents?.find((c) => c.contentType === mediaType)?.type;

/** One line per kept operation: each media type with the variants of its union. */
const bodies = (spec: ApiSpec): string[] =>
  allOps(spec).map((o) => {
    const entries = (o.requestBodyContents ?? []).map((c) => `${c.contentType}: ${show(c.type, spec.models)}`);
    return `${keyOf(o)}: ${entries.length > 0 ? entries.join('; ') : show(o.requestBody, spec.models)}`;
  });

/** A union component: a model with `variants`. */
type NamedUnion = Model & { variants: TypeRef[] };

/** The union that a body is: written inline, or the union component it refers to, under a `nullable` wrapper or not. */
function unionOf(type: TypeRef | undefined, spec: ApiSpec): UnionType | NamedUnion | undefined {
  const inner = type?.kind === 'nullable' ? type.inner : type;
  if (inner?.kind === 'union') return inner;
  if (inner?.kind === 'model') {
    const model = spec.models.find((m) => m.name === inner.name);
    if (model?.variants) return model as NamedUnion;
  }
  return undefined;
}

/**
 * Checks each request body of the surface `after` against the same body of the full IR `before`,
 * for a run without `omitFields`:
 *
 * - The body of an operation that carries the mark itself is the body as written.
 * - A body that is not a union is the body as written.
 * - A union is the full union less its unmarked variants, and nothing else changes: the keyword,
 *   the limits written beside it and the `nullable` wrapper stay, and the mapping keeps the
 *   entries that name a variant that stays. A copy differs in its name too.
 * - A union component has the properties of its inline variants as `fields`. Since follow-up G03
 *   it keeps the fields that a variant that stays declares, and it loses each other field of a
 *   variant.
 *
 * Thus each variant of a body of the surface is a marked variant of the full body.
 */
function expectOnlyUnmarkedVariantsRemoved(before: ApiSpec, after: ApiSpec): void {
  const marked = new Set(before.models.filter((m) => isPublicClient(m)).map((m) => m.name));
  const isMarked = (v: TypeRef): boolean => v.kind === 'model' && marked.has(v.name);
  for (const kept of allOps(after)) {
    const full = opAt(before, keyOf(kept));
    for (const content of kept.requestBodyContents ?? []) {
      const written = entryOf(full, content.contentType);
      const fullUnion = unionOf(written, before);
      if (isPublicClient(full) || !fullUnion) {
        expect(content.type).toEqual(written);
        if (fullUnion && 'name' in fullUnion) expect(find(after, fullUnion.name)).toEqual(fullUnion);
        continue;
      }
      expect(content.type.kind).toBe(written?.kind);
      const narrowed = unionOf(content.type, after);
      const variants = fullUnion.variants.filter(isMarked);
      expect(variants.length).toBeGreaterThan(0);
      const stays = new Set(variants.map((v) => (v.kind === 'model' ? v.name : '')));
      const expected: Record<string, unknown> = { ...fullUnion, variants };
      if (fullUnion.discriminator) {
        const mapping = Object.entries(fullUnion.discriminator.mapping).filter(([, name]) => stays.has(name));
        expected.discriminator = { ...fullUnion.discriminator, mapping: Object.fromEntries(mapping) };
      }
      if ('fields' in fullUnion) {
        const declaredBy = (refs: TypeRef[]): Set<string> =>
          new Set(refs.flatMap((v) => (v.kind === 'model' ? find(before, v.name).fields.map((f) => f.name) : [])));
        const [now, was] = [declaredBy(variants), declaredBy(fullUnion.variants)];
        expected.fields = fullUnion.fields.filter((f) => now.has(f.name) || !was.has(f.name));
      }
      if (narrowed && 'name' in narrowed) expected.name = narrowed.name;
      expect(narrowed).toEqual(expected);
    }
  }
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

// ---------------------------------------------------------------------------
// The documents of #807, #808 and #810, with each keyword
// ---------------------------------------------------------------------------

/** A union of `variants` under a `nullable` wrapper, as each version writes one. */
const nullableUnion = (keyword: Keyword, openapi: string, ...variants: string[]) =>
  openapi === '3.0.3' ? { ...union(keyword, ...variants), nullable: true } : union(keyword, ...variants, NULL);

describe.each(VERSIONS)('#f12: the documents of #807, #808 and #810 with each keyword, OpenAPI %s', (openapi) => {
  /** The document of #807: `createPet` carries the mark, `draftPet` does not, and the two send `NewPet`. */
  const doc807 = (keyword: Keyword) =>
    petsDoc({
      openapi,
      content: { [JSON_TYPE]: schemaRef('NewPet') },
      operation: MARK,
      paths: { '/pets/drafts': sender('draftPet', schemaRef('NewPet')) },
      schemas: { NewPet: union(keyword, 'Dog', 'Cat') },
    });

  /** The document of #810: each media type has an inline union, and only `Dog` carries the mark. */
  const doc810 = (keyword: Keyword, jsonVariants: string[], formVariants: string[]) =>
    petsDoc({
      openapi,
      content: { [JSON_TYPE]: union(keyword, ...jsonVariants), [FORM_TYPE]: union(keyword, ...formVariants) },
    });

  it.each(KEYWORDS)('#807 with %s: the marked operation sends every variant, the other a copy with Dog', async (k) => {
    const input = await parse(doc807(k));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${JSON_TYPE}: NewPet (Dog | Cat)`,
      `POST /pets/drafts: ${JSON_TYPE}: NewPetPublicClient (Dog)`,
    ]);
    // The copy has the keyword of the component.
    expect(find(spec, 'NewPet').compositionKind).toBe(k);
    expect(find(spec, 'NewPetPublicClient').compositionKind).toBe(k);
    expectOnlyUnmarkedVariantsRemoved(input, spec);
  });

  it.each(KEYWORDS)('#808 with %s: omitFields gives the component three models', async (k) => {
    const grant = (type: string, extra: Record<string, unknown> = {}) => ({
      type: 'object',
      required: ['client_secret', 'grant_type'],
      properties: { client_secret: STRING, grant_type: { type: 'string', enum: [type] } },
      ...extra,
    });
    const input = await parse({
      openapi,
      info: { title: 'Repro', version: '1.0.0' },
      paths: {
        '/token': sender('createToken', schemaRef('Grant'), MARK),
        '/token/exchange': sender('exchangeToken', schemaRef('Grant'), { responses: okResponse(schemaRef('Grant')) }),
      },
      components: {
        schemas: {
          CodeGrant: grant('code', MARK),
          PasswordGrant: grant('password'),
          Grant: union(k, 'PasswordGrant', 'CodeGrant'),
          Result: object({ ok: { type: 'boolean' } }),
        },
      },
    });
    const { spec } = narrow(input, undefined, { omitFields: ['client_secret'] });
    expect(bodies(spec)).toEqual([
      `POST /token: ${JSON_TYPE}: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrantPublicClient)`,
      `POST /token/exchange: ${JSON_TYPE}: GrantPublicClient (CodeGrantPublicClient)`,
    ]);
    expect(show(opAt(spec, 'POST /token/exchange').response, spec.models)).toBe('Grant (PasswordGrant | CodeGrant)');
    for (const name of ['Grant', 'GrantPublicClientAllVariants', 'GrantPublicClient']) {
      expect(find(spec, name).compositionKind).toBe(k);
    }
    expect(find(spec, 'CodeGrant').fields.map((f) => f.name)).toContain('client_secret');
    expect(find(spec, 'CodeGrantPublicClient').fields.map((f) => f.name)).toEqual(['grant_type']);
  });

  it.each(KEYWORDS)('#810 with %s: a marked variant in the form body only keeps the operation', async (k) => {
    const input = await parse(doc810(k, ['Cat', 'Bird'], ['Dog', 'Bird']));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: inline (Dog)`]);
    const kept = opAt(spec);
    expect(kept.requestBodyContentType).toBe(FORM_TYPE);
    expect(kept.requestBodyEncoding).toBe('form-urlencoded');
    expect(kept.requestBodyContentTypes).toEqual([FORM_TYPE]);
    expect(kept.requestBody).toBe(entryOf(kept, FORM_TYPE));
    expectOnlyUnmarkedVariantsRemoved(input, spec);
  });

  it.each(KEYWORDS)('#810 with %s: a marked variant in the JSON body only keeps the operation', async (k) => {
    const input = await parse(doc810(k, ['Dog', 'Bird'], ['Cat', 'Bird']));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: inline (Dog)`]);
    expect(opAt(spec).requestBodyContentType).toBe(JSON_TYPE);
    expectOnlyUnmarkedVariantsRemoved(input, spec);
  });

  it.each(KEYWORDS)('%s: each way to write the body keeps POST /pets with Dog only', async (k) => {
    const schemas = { NewPet: union(k, 'Dog', 'Cat') };
    const written: [string, Record<string, unknown>, string][] = [
      ['a $ref to a component', { [JSON_TYPE]: schemaRef('NewPet') }, `${JSON_TYPE}: NewPet (Dog)`],
      ['inline', { [JSON_TYPE]: union(k, 'Dog', 'Cat') }, `${JSON_TYPE}: inline (Dog)`],
      [
        'a component under a nullable wrapper',
        { [JSON_TYPE]: nullableUnion(k, openapi, 'NewPet') },
        `${JSON_TYPE}: NewPet (Dog) | null`,
      ],
      [
        'inline under a nullable wrapper',
        { [JSON_TYPE]: nullableUnion(k, openapi, 'Dog', 'Cat') },
        `${JSON_TYPE}: inline (Dog) | null`,
      ],
      [
        'one component in two media types',
        { [JSON_TYPE]: schemaRef('NewPet'), [FORM_TYPE]: schemaRef('NewPet') },
        `${JSON_TYPE}: NewPet (Dog); ${FORM_TYPE}: NewPet (Dog)`,
      ],
    ];
    for (const [label, content, expected] of written) {
      const input = await parse(petsDoc({ openapi, content, schemas }));
      const { spec } = narrow(input);
      expect([label, bodies(spec)]).toEqual([label, [`POST /pets: ${expected}`]]);
      expectOnlyUnmarkedVariantsRemoved(input, spec);
    }
  });

  it.each(KEYWORDS)('%s: a returned model that has the component as its base reads every variant', async (k) => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('NewPet') },
        operation: { responses: okResponse(schemaRef('Alias')) },
        schemas: { NewPet: union(k, 'Dog', 'Cat'), Alias: { allOf: [schemaRef('NewPet')] } },
      }),
    );
    expect(find(input, 'Alias').bases).toEqual([{ kind: 'model', name: 'NewPet' }]);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: NewPetPublicClient (Dog)`]);
    expect(find(spec, 'NewPet')).toEqual(find(input, 'NewPet'));
    expectOnlyUnmarkedVariantsRemoved(input, spec);
  });

  it.each(KEYWORDS)('%s: stops when the copy needs a name that a model of the document has', async (k) => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('NewPet') },
        operation: { responses: okResponse(schemaRef('NewPet')) },
        schemas: { NewPet: union(k, 'Dog', 'Cat'), NewPetPublicClient: object({ taken: STRING }) },
      }),
    );
    expect(() => toPublicClientSurface(input, undefined)).toThrow(
      'public-client: NewPet is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as NewPetPublicClient, but a model of that name already exists',
    );
  });

  it.each(KEYWORDS)('%s: a body with no marked variant keeps no operation', async (k) => {
    const { spec } = narrow(await parse(petsDoc({ openapi, content: { [JSON_TYPE]: union(k, 'Cat', 'Bird') } })));
    expect(spec.services).toEqual([]);
  });

  it.each(KEYWORDS)('%s: `oagen resolve --public-client` lists the operation', async (k) => {
    const file = await writeDoc(doc810(k, ['Cat', 'Bird'], ['Dog', 'Bird']));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await resolveCommand({ spec: file, format: 'json', publicClient: true });
      const rows = JSON.parse(String(log.mock.calls[0][0])) as { method: string; path: string }[];
      expect(rows.map((row) => `${row.method} ${row.path}`)).toEqual(['POST /pets']);
    } finally {
      log.mockRestore();
    }
  });

  it.each(KEYWORDS)('%s: an emitter gets the operation with Dog, and no model of a dropped variant', async (k) => {
    expect(await writtenBy(await parse(doc810(k, ['Cat', 'Bird'], ['Dog', 'Bird'])))).toEqual([
      `POST /pets: ${FORM_TYPE}: inline (Dog)`,
      'model Dog',
      'model Result',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The oracle: a document with `anyOf` gives the surface of the document with `oneOf`
// ---------------------------------------------------------------------------

interface OracleRow {
  name: string;
  paths: (keyword: Keyword) => Record<string, unknown>;
  schemas?: (keyword: Keyword) => Record<string, unknown>;
  /** The bodies of the surface, for the document as written, without `omitFields` and without hints. */
  bodies?: string[];
}

/** A variant that pins no property, so the parser finds no discriminator for either keyword. */
const plainVariant = (field: string, extra: Record<string, unknown> = {}) =>
  object({ [field]: STRING, name: STRING, [SECRET]: STRING }, { required: [field], ...extra });

/**
 * The components of an oracle document. `Dog` and `Puppy` carry the mark. `U` and `V` have one
 * marked variant each, `None` has none, and `All` has only marked variants.
 */
const oracleSchemas = (keyword: Keyword) => ({
  Bird: plainVariant('wings'),
  Cat: plainVariant('whiskers'),
  Dog: plainVariant('bark', MARK),
  Puppy: plainVariant('toy', MARK),
  Result: object({ ok: { type: 'boolean' } }),
  U: union(keyword, 'Dog', 'Cat'),
  V: union(keyword, 'Dog', 'Bird'),
  None: union(keyword, 'Cat', 'Bird'),
  All: union(keyword, 'Dog', 'Puppy'),
});

const create = (content: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  post: {
    operationId: 'createPet',
    tags: ['Pets'],
    requestBody: bodyOf(content),
    responses: okResponse(schemaRef('Result')),
    ...extra,
  },
});
const mapped = (keyword: Keyword, variants: string[], mapping: Record<string, string>) => ({
  ...union(keyword, ...variants),
  discriminator: {
    propertyName: 'name',
    mapping: Object.fromEntries(Object.entries(mapping).map(([value, name]) => [value, schemaRef(name).$ref])),
  },
});
const JSON_U = { [JSON_TYPE]: schemaRef('U') };
const COPY = [`POST /pets: ${JSON_TYPE}: UPublicClient (Dog)`];

const ORACLE_ROWS: OracleRow[] = [
  {
    name: 'a $ref to a component',
    paths: () => ({ '/pets': create(JSON_U) }),
    bodies: [`POST /pets: ${JSON_TYPE}: U (Dog)`],
  },
  {
    name: 'inline',
    paths: (k) => ({ '/pets': create({ [JSON_TYPE]: union(k, 'Dog', 'Cat') }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: inline (Dog)`],
  },
  {
    name: 'inline, with nullable: true',
    paths: (k) => ({ '/pets': create({ [JSON_TYPE]: { ...union(k, 'Dog', 'Cat'), nullable: true } }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: inline (Dog) | null`],
  },
  {
    name: 'inline, with a null variant',
    paths: (k) => ({ '/pets': create({ [JSON_TYPE]: union(k, 'Dog', 'Cat', NULL) }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: inline (Dog) | null`],
  },
  {
    name: 'a component beside a null variant',
    paths: (k) => ({ '/pets': create({ [JSON_TYPE]: union(k, 'U', NULL) }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: U (Dog) | null`],
  },
  {
    name: 'every variant marked',
    paths: () => ({ '/pets': create({ [JSON_TYPE]: schemaRef('All') }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: All (Dog | Puppy)`],
  },
  {
    name: 'no variant marked',
    paths: () => ({ '/pets': create({ [JSON_TYPE]: schemaRef('None') }) }),
    bodies: [],
  },
  {
    name: 'two marked variants and one unmarked',
    paths: (k) => ({ '/pets': create({ [JSON_TYPE]: union(k, 'Dog', 'Cat', 'Puppy') }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: inline (Dog | Puppy)`],
  },
  {
    name: 'a discriminator with a mapping',
    paths: () => ({ '/pets': create({ [JSON_TYPE]: schemaRef('Mapped') }) }),
    schemas: (k) => ({ Mapped: mapped(k, ['Dog', 'Cat'], { dog: 'Dog', hound: 'Dog', cat: 'Cat' }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: Mapped (Dog)`],
  },
  {
    name: 'one component in two media types',
    paths: () => ({ '/pets': create({ ...JSON_U, [FORM_TYPE]: schemaRef('U') }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: U (Dog); ${FORM_TYPE}: U (Dog)`],
  },
  {
    name: 'a marked component in each media type',
    paths: () => ({ '/pets': create({ ...JSON_U, [FORM_TYPE]: schemaRef('V') }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: U (Dog); ${FORM_TYPE}: V (Dog)`],
  },
  {
    name: 'no marked variant in the JSON body, one in the form body',
    paths: () => ({ '/pets': create({ [JSON_TYPE]: schemaRef('None'), [FORM_TYPE]: schemaRef('V') }) }),
    bodies: [`POST /pets: ${FORM_TYPE}: V (Dog)`],
  },
  {
    name: 'one marked variant in the JSON body, none in the form body',
    paths: () => ({ '/pets': create({ ...JSON_U, [FORM_TYPE]: schemaRef('None') }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: U (Dog)`],
  },
  {
    name: 'inline in each media type, a marked variant in the form body only',
    paths: (k) => ({
      '/pets': create({ [JSON_TYPE]: union(k, 'Cat', 'Bird'), [FORM_TYPE]: union(k, 'Dog', 'Bird') }),
    }),
    bodies: [`POST /pets: ${FORM_TYPE}: inline (Dog)`],
  },
  {
    name: 'a JSON body that is not a union beside a form body with a marked variant',
    paths: () => ({ '/pets': create({ [JSON_TYPE]: schemaRef('Result'), [FORM_TYPE]: schemaRef('U') }) }),
    bodies: [`POST /pets: ${JSON_TYPE}: Result; ${FORM_TYPE}: U (Dog)`],
  },
  {
    name: 'the response returns the component',
    paths: () => ({ '/pets': create(JSON_U, { responses: okResponse(schemaRef('U')) }) }),
    bodies: COPY,
  },
  {
    name: 'an error response returns the component',
    paths: () => ({
      '/pets': create(JSON_U, {
        responses: {
          ...okResponse(schemaRef('Result')),
          422: { description: 'no', content: { [JSON_TYPE]: { schema: schemaRef('U') } } },
        },
      }),
    }),
    bodies: COPY,
  },
  {
    name: 'a parameter has the type of the component',
    paths: () => ({
      '/pets': create(JSON_U, {
        parameters: [{ name: 'like', in: 'query', content: { [JSON_TYPE]: { schema: schemaRef('U') } } }],
      }),
    }),
    bodies: COPY,
  },
  {
    name: 'a response header has the type of the component',
    paths: () => ({
      '/pets': create(JSON_U, {
        responses: okResponse(schemaRef('Result'), {
          headers: { 'X-Pet': { content: { [JSON_TYPE]: { schema: schemaRef('U') } } } },
        }),
      }),
    }),
    bodies: COPY,
  },
  {
    name: 'a field of a returned model has the type of the component',
    paths: () => ({ '/pets': create(JSON_U, { responses: okResponse(schemaRef('Holder')) }) }),
    schemas: () => ({ Holder: object({ pet: schemaRef('U') }) }),
    bodies: COPY,
  },
  {
    name: 'a variant of a returned union is the component',
    paths: () => ({ '/pets': create(JSON_U, { responses: okResponse(schemaRef('Outer')) }) }),
    schemas: (k) => ({ Outer: union(k, 'U', 'Bird') }),
    bodies: COPY,
  },
  {
    name: 'the mapping of a returned union names the component',
    paths: () => ({ '/pets': create(JSON_U, { responses: okResponse(schemaRef('Named')) }) }),
    schemas: (k) => ({ Named: mapped(k, ['Bird', 'Cat'], { bird: 'Bird', cat: 'Cat', any: 'U' }) }),
    bodies: COPY,
  },
  {
    name: 'an operation marked as a whole sends the component',
    paths: () => ({ '/pets': create(JSON_U), '/pets/all': sender('createAnyPet', schemaRef('U'), MARK) }),
    bodies: [...COPY, `POST /pets/all: ${JSON_TYPE}: U (Dog | Cat)`],
  },
  {
    name: 'a second operation kept through its variants sends the component',
    paths: () => ({ '/pets': create(JSON_U), '/pets/drafts': sender('draftPet', schemaRef('U')) }),
    bodies: [`POST /pets: ${JSON_TYPE}: U (Dog)`, `POST /pets/drafts: ${JSON_TYPE}: U (Dog)`],
  },
  {
    name: 'an operation that the surface drops returns the component',
    paths: () => ({
      '/pets': create(JSON_U),
      '/pets/one': { get: { operationId: 'getPet', tags: ['Pets'], responses: okResponse(schemaRef('U')) } },
    }),
    bodies: [`POST /pets: ${JSON_TYPE}: U (Dog)`],
  },
  {
    name: 'an operation marked as a whole sends the component, and the other operation returns it',
    paths: () => ({
      '/pets': create(JSON_U, { responses: okResponse(schemaRef('U')) }),
      '/pets/all': sender('createAnyPet', schemaRef('U'), MARK),
    }),
    bodies: [...COPY, `POST /pets/all: ${JSON_TYPE}: U (Dog | Cat)`],
  },
  {
    name: 'the omitted field is on a base of the marked variant',
    paths: () => ({
      '/pets': create({ [JSON_TYPE]: schemaRef('Based') }, { responses: okResponse(schemaRef('Based')) }),
    }),
    schemas: (k) => ({
      Credentials: object({ [SECRET]: STRING }),
      Hound: { allOf: [schemaRef('Credentials'), object({ bark: STRING })], ...MARK },
      Based: union(k, 'Hound', 'Cat'),
    }),
    bodies: [`POST /pets: ${JSON_TYPE}: BasedPublicClient (Hound)`],
  },
  {
    name: 'a component that has itself as a variant',
    paths: () => ({ '/pets': create({ [JSON_TYPE]: schemaRef('Tree') }) }),
    schemas: (k) => ({ Tree: union(k, 'Dog', 'Tree', 'Bird') }),
    bodies: [`POST /pets: ${JSON_TYPE}: Tree (Dog)`],
  },
  {
    // The names of the inline variants come from the parser, so this row pins no body.
    name: 'the variants are inline objects of the component, and each declares the omitted field',
    paths: () => ({ '/pets': create({ [JSON_TYPE]: schemaRef('Own') }) }),
    schemas: (k) => ({
      Own: union(k, object({ [SECRET]: STRING, password: STRING }), object({ [SECRET]: STRING, code: STRING }, MARK)),
    }),
  },
];

const ORACLE_HINTS: Record<string, OperationHint> = {
  'POST /pets': {
    split: [
      { name: 'create_dog', targetVariant: 'Dog', defaults: { [SECRET]: 's' }, exposedParams: ['name', SECRET] },
      { name: 'create_cat', targetVariant: 'Cat', optionalParams: [SECRET] },
      { name: 'create_puppy', targetVariant: 'Puppy', inferFromClient: [SECRET, 'client_id'] },
    ],
    defaults: { [SECRET]: 'x', name: 'rex' },
    inferFromClient: [SECRET, 'client_id'],
  },
};

/** The document with its paths, its components, its media types and the variants of each union in the other order. */
function reversed(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item) => reversed(item));
    return key === 'oneOf' || key === 'anyOf' ? items.reverse() : items;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => [k, reversed(v, k)] as const);
    return Object.fromEntries(key === 'paths' || key === 'schemas' || key === 'content' ? entries.reverse() : entries);
  }
  return value;
}

/** `value` without the keyword of each union: the one key that the parser reads from the keyword in these documents. */
const lessKeyword = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (key, v: unknown) => (key === 'compositionKind' ? undefined : v));

describe.each(ONE_VERSION)(
  '#f12: a document with anyOf gives the surface of the document with oneOf, OpenAPI %s',
  (openapi) => {
    const docOf = (row: OracleRow, keyword: Keyword) => ({
      openapi,
      info: { title: 'Repro', version: '1.0.0' },
      paths: row.paths(keyword),
      components: { schemas: { ...oracleSchemas(keyword), ...row.schemas?.(keyword) } },
    });

    it.each(ORACLE_ROWS)('$name', async (row) => {
      for (const order of ['as written', 'reversed'] as const) {
        const irOf = async (keyword: Keyword): Promise<ApiSpec> =>
          parse(order === 'reversed' ? reversed(docOf(row, keyword)) : docOf(row, keyword));
        const withOneOf = await irOf('oneOf');
        const withAnyOf = await irOf('anyOf');
        // The parser reads the two documents the same way, apart from the keyword.
        expect(new Set(JSON.stringify(withAnyOf).match(/"compositionKind":"\w+"/g))).toEqual(
          new Set(['"compositionKind":"anyOf"']),
        );
        expect(lessKeyword(withAnyOf)).toEqual(lessKeyword(withOneOf));
        for (const options of [{}, OMIT]) {
          for (const hints of [undefined, ORACLE_HINTS]) {
            const label = `${order}, ${JSON.stringify(options)}, ${hints ? 'hints' : 'no hints'}`;
            const surface = narrow(withAnyOf, hints, options);
            expect([label, lessKeyword(surface)]).toEqual([label, lessKeyword(narrow(withOneOf, hints, options))]);
            // The run adds no keyword and changes none.
            expect(withKeyword(surface, 'oneOf', 'anyOf')).toEqual(surface);
            if (options === OMIT) continue;
            expectOnlyUnmarkedVariantsRemoved(withAnyOf, surface.spec);
            if (order === 'as written' && !hints && row.bodies) expect(bodies(surface.spec)).toEqual(row.bodies);
          }
        }
      }
    });
  },
);

// ---------------------------------------------------------------------------
// A value of an `anyOf` body can match more than one variant
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)(
  '#f12: a narrowed anyOf body permits no value that the full body refuses, OpenAPI %s',
  (openapi) => {
    it('stays an anyOf of the marked variants, so a value can still match two of them', async () => {
      const input = await parse(
        petsDoc({
          openapi,
          content: { [JSON_TYPE]: schemaRef('Pets') },
          schemas: { Pets: union('anyOf', 'Dog', 'Cat', 'Puppy') },
        }),
      );
      const { spec } = narrow(input);
      // A value that is a dog and a puppy at a time matches the full body, and the narrowed body.
      expect(find(spec, 'Pets')).toEqual({
        ...find(input, 'Pets'),
        variants: [
          { kind: 'model', name: 'Dog' },
          { kind: 'model', name: 'Puppy' },
        ],
      });
      expect(find(spec, 'Pets').compositionKind).toBe('anyOf');
    });

    it('is the full body when every variant carries the mark', async () => {
      const input = await parse(
        petsDoc({
          openapi,
          content: { [JSON_TYPE]: schemaRef('Pets') },
          schemas: { Pets: union('anyOf', 'Dog', 'Puppy') },
        }),
      );
      const { spec } = narrow(input);
      expect(opAt(spec).requestBody).toEqual(opAt(input).requestBody);
      expect(find(spec, 'Pets')).toEqual(find(input, 'Pets'));
    });

    it.each(KEYWORDS)('%s: keeps the limits and the text written beside the keyword', async (k) => {
      const limited = { ...union(k, 'Dog', 'Cat'), minProperties: 1, description: 'A pet.', 'x-internal': true };
      const input = await parse(
        petsDoc({
          openapi,
          content: { [JSON_TYPE]: schemaRef('Limited'), [FORM_TYPE]: { ...union(k, 'Dog', 'Bird'), minProperties: 2 } },
          schemas: { Limited: limited },
        }),
      );
      const { spec } = narrow(input);
      const component = find(spec, 'Limited');
      expect(component.constraints).toEqual({ minProperties: 1 });
      expect(component.description).toBe('A pet.');
      expect(component.extensions).toEqual({ 'x-internal': true });
      expect(unionOf(entryOf(opAt(spec), FORM_TYPE), spec)?.constraints).toEqual({ minProperties: 2 });
      expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: Limited (Dog); ${FORM_TYPE}: inline (Dog)`]);
      expectOnlyUnmarkedVariantsRemoved(input, spec);
    });

    it.each(KEYWORDS)(
      '%s: narrows the merged fields of a union component with its variants, since follow-up G03',
      async (k) => {
        // The parser gives a union component the properties of its inline variants as optional fields,
        // for an emitter that does not read `variants`. Before G03 the run narrowed `variants` and not
        // `fields`. Now a field that only a variant that left declares leaves too.
        const own = union(k, object({ password: STRING }), object({ code: STRING }, MARK));
        const input = await parse(
          petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Own') }, schemas: { Own: own } }),
        );
        expect(find(input, 'Own').fields.map((f) => f.name)).toEqual(['password', 'code']);
        const { spec } = narrow(input);
        expect(find(spec, 'Own').variants).toHaveLength(1);
        expect(find(spec, 'Own').fields).toEqual([find(input, 'Own').fields[1]]);
        expectOnlyUnmarkedVariantsRemoved(input, spec);
      },
    );

    it.each(KEYWORDS)('%s: keeps one of two inline variants of one shape: the one with the mark', async (k) => {
      for (const markedAt of [0, 1]) {
        const variants = [0, 1].map((at) => object({ a: STRING }, at === markedAt ? MARK : {}));
        const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: union(k, ...variants) } }));
        // The parser gives each inline variant its own model, and only one carries the mark.
        const full = unionOf(opAt(input).requestBody, input);
        expect(full?.variants.map((v) => v.kind === 'model' && isPublicClient(find(input, v.name)))).toEqual(
          [0, 1].map((at) => at === markedAt),
        );
        const { spec } = narrow(input);
        expect(unionOf(opAt(spec).requestBody, spec)?.variants).toEqual([full?.variants[markedAt]]);
        expectOnlyUnmarkedVariantsRemoved(input, spec);
      }
    });

    it.each(KEYWORDS)(
      '%s: a mark on an inline variant of one body does not keep another body of that shape',
      async (k) => {
        const input = await parse(
          petsDoc({
            openapi,
            content: { [JSON_TYPE]: union(k, object({ a: STRING }, MARK), 'Cat') },
            paths: { '/pets/drafts': sender('draftPet', union(k, object({ a: STRING }), 'Bird')) },
          }),
        );
        const { spec } = narrow(input);
        expect(allOps(spec).map(keyOf)).toEqual(['POST /pets']);
        expect(unionOf(opAt(spec).requestBody, spec)?.variants).toHaveLength(1);
        expectOnlyUnmarkedVariantsRemoved(input, spec);
      },
    );
  },
);

// ---------------------------------------------------------------------------
// The bodies that the parser reads as a union
// ---------------------------------------------------------------------------

interface ShapeRow {
  name: string;
  /** The schema of the body of `POST /pets` that the row is about. Each row is the JSON body one time, and the form body one time. */
  schema: (keyword: Keyword) => unknown;
  schemas?: (keyword: Keyword) => Record<string, unknown>;
  /** That body after the run. Absent when the parser names a model of the body from its place. */
  shown?: string;
}

/** The body of the other media type, which keeps `POST /pets` in the second document of a row. No row refers to this component. */
const OTHER = (keyword: Keyword) => ({ Other: union(keyword, 'Puppy', 'Bird') });

const UNION_ROWS: ShapeRow[] = [
  { name: 'one $ref variant, inline', schema: (k) => union(k, 'Dog'), shown: 'inline (Dog)' },
  {
    name: 'one $ref variant, as a component',
    schema: () => schemaRef('One'),
    schemas: (k) => ({ One: union(k, 'Dog') }),
    shown: 'One (Dog)',
  },
  // One marked variant beside `null`, written in the media type itself, is a union of that variant
  // under a wrapper (follow-up G05): these two rows were `not a union` rows, with `Dog | null`.
  {
    name: 'one $ref variant beside a null variant',
    schema: (k) => union(k, 'Dog', NULL),
    shown: 'inline (Dog) | null',
  },
  {
    name: 'one $ref variant with nullable: true',
    schema: (k) => ({ ...union(k, 'Dog'), nullable: true }),
    shown: 'inline (Dog) | null',
  },
  {
    name: 'one $ref variant beside a null variant, as a component',
    schema: () => schemaRef('One'),
    schemas: (k) => ({ One: union(k, 'Dog', NULL) }),
    shown: 'One (Dog) | null',
  },
  {
    name: 'one $ref variant with nullable: true, as a component',
    schema: () => schemaRef('One'),
    schemas: (k) => ({ One: { ...union(k, 'Dog'), nullable: true } }),
    shown: 'One (Dog) | null',
  },
  {
    name: 'a null variant beside two variants',
    schema: (k) => union(k, 'Dog', 'Cat', NULL),
    shown: 'inline (Dog) | null',
  },
  {
    name: 'nullable: true beside the keyword',
    schema: (k) => ({ ...union(k, 'Dog', 'Cat'), nullable: true }),
    shown: 'inline (Dog) | null',
  },
  {
    name: 'a null variant in a component',
    schema: () => schemaRef('U'),
    schemas: (k) => ({ U: union(k, 'Dog', 'Cat', NULL) }),
    shown: 'U (Dog) | null',
  },
  {
    name: 'nullable: true on a component',
    schema: () => schemaRef('U'),
    schemas: (k) => ({ U: { ...union(k, 'Dog', 'Cat'), nullable: true } }),
    shown: 'U (Dog) | null',
  },
  {
    name: 'a oneOf of the component and null',
    schema: () => union('oneOf', 'U', NULL),
    schemas: (k) => ({ U: union(k, 'Dog', 'Cat') }),
    shown: 'U (Dog) | null',
  },
  {
    name: 'an anyOf of the component and null',
    schema: () => union('anyOf', 'U', NULL),
    schemas: (k) => ({ U: union(k, 'Dog', 'Cat') }),
    shown: 'U (Dog) | null',
  },
  {
    name: 'an allOf of one member around the inline union',
    schema: (k) => ({ allOf: [union(k, 'Dog', 'Cat')] }),
    shown: 'inline (Dog)',
  },
  {
    name: 'an allOf of one member around the $ref',
    schema: () => ({ allOf: [schemaRef('U')] }),
    schemas: (k) => ({ U: union(k, 'Dog', 'Cat') }),
    shown: 'U (Dog)',
  },
  {
    // The parser reads the `$ref` and not the keyword beside it (#815).
    name: 'a $ref to a union component, with the keyword beside it',
    schema: (k) => ({ ...schemaRef('U'), ...union(k, 'Puppy', 'Bird') }),
    schemas: (k) => ({ U: union(k, 'Dog', 'Cat') }),
    shown: 'U (Dog)',
  },
  {
    name: 'a discriminator without a mapping, in a component',
    schema: () => schemaRef('Sorted'),
    schemas: (k) => ({ Sorted: { ...union(k, 'Dog', 'Cat'), discriminator: { propertyName: 'kind' } } }),
    shown: 'Sorted (Dog)',
  },
  {
    name: 'a discriminator without a mapping, inline',
    schema: (k) => ({ ...union(k, 'Dog', 'Cat'), discriminator: { propertyName: 'kind' } }),
    shown: 'inline (Dog)',
  },
  { name: 'a string variant beside the marked variant', schema: (k) => union(k, STRING, 'Dog'), shown: 'inline (Dog)' },
  {
    name: 'a variant that is an allOf of one marked component',
    schema: (k) => union(k, { allOf: [schemaRef('Dog')] }, 'Bird'),
    shown: 'inline (Dog)',
  },
  {
    // The mark on `Inner` makes all of `Inner` public: the run does not read the variants of a variant.
    name: 'a variant that is a union component with the mark',
    schema: (k) => union(k, 'Inner', 'Bird'),
    schemas: (k) => ({ Inner: { ...union(k, 'Cat', 'Bird'), ...MARK } }),
    shown: 'inline (Inner)',
  },
  {
    name: 'a component of the other keyword as a variant, beside a marked variant',
    schema: () => schemaRef('Outer'),
    schemas: (k) => ({ Outer: union(otherKeyword(k), 'Inner', 'Dog'), Inner: union(k, 'Dog', 'Cat') }),
    shown: 'Outer (Dog)',
  },
];

/**
 * An alias of a union component. The parser gives the alias a model of its own, with the
 * component as its base. The run reads the body as the union (follow-up G04): these two rows
 * were `not a union` rows.
 */
const ALIAS_ROWS: ShapeRow[] = [
  {
    name: 'a component that is a $ref to a union component',
    schema: () => schemaRef('Alias'),
    schemas: (k) => ({ Alias: schemaRef('U'), U: union(k, 'Dog', 'Cat') }),
    shown: 'Alias',
  },
  {
    name: 'a component that is an allOf of one union component',
    schema: () => schemaRef('Alias'),
    schemas: (k) => ({ Alias: { allOf: [schemaRef('U')] }, U: union(k, 'Dog', 'Cat') }),
    shown: 'Alias',
  },
];

/**
 * A component that composes a union with a base or with properties. The parser gives an object
 * model with a discriminator mapping and with no `variants`: the mapping alone names the
 * variants. The run reads the body as the union of those models (follow-up G33): these five rows
 * were `not a union` rows.
 */
const COMPOSED_ROWS: ShapeRow[] = [
  {
    name: 'an allOf of a base and a union, as a component',
    schema: () => schemaRef('Composed'),
    schemas: (k) => ({
      Base: object({ id: STRING }),
      Composed: { allOf: [schemaRef('Base'), union(k, 'Dog', 'Cat')] },
    }),
    shown: 'Composed',
  },
  {
    name: 'an allOf of a union and an object, as a component',
    schema: () => schemaRef('Composed'),
    schemas: (k) => ({ Composed: { allOf: [union(k, 'Dog', 'Cat'), object({ extra: STRING })] } }),
    shown: 'Composed',
  },
  {
    name: 'an allOf of one inline union, as a component',
    schema: () => schemaRef('Composed'),
    schemas: (k) => ({ Composed: { allOf: [union(k, 'Dog', 'Cat')] } }),
    shown: 'Composed',
  },
  {
    name: 'properties beside the keyword, in a component',
    schema: () => schemaRef('Both'),
    schemas: (k) => ({ Both: { ...object({ extra: STRING }), ...union(k, 'Dog', 'Cat') } }),
    shown: 'Both',
  },
  {
    // The parser composes the two unions, and the model has the mapping of the `anyOf`: `dog` and `bird`.
    name: 'oneOf and anyOf in one component',
    schema: () => schemaRef('Both'),
    schemas: () => ({ Both: { ...union('oneOf', 'Dog', 'Cat'), ...union('anyOf', 'Dog', 'Bird') } }),
    shown: 'Both',
  },
];

/** A body that is not a union: it keeps no operation, and stays as written beside a body that keeps one. */
const NOT_A_UNION_ROWS: ShapeRow[] = [
  // Without the mark on the variant, the parser reads the wrapper as the model under a wrapper (follow-up G05).
  {
    name: 'one $ref variant without the mark beside a null variant',
    schema: (k) => union(k, 'Cat', NULL),
    shown: 'Cat | null',
  },
  {
    name: 'one $ref variant without the mark, with nullable: true',
    schema: (k) => ({ ...union(k, 'Cat'), nullable: true }),
    shown: 'Cat | null',
  },
  {
    // The parser reads the `$ref` and not the keyword beside it (#815).
    name: 'the keyword beside a $ref to an object',
    schema: (k) => ({ ...schemaRef('Result'), ...union(k, 'Dog', 'Cat') }),
    shown: 'Result',
  },
  { name: 'a $ref to a marked model', schema: () => schemaRef('Dog'), shown: 'Dog' },
  {
    // #g25: this row was in the table of the unions with no marked variant, with the name 'no
    // variant'. A component with an empty `oneOf` or `anyOf` was a union of no variant. It is
    // `unknown` now, so it is not a union: the run does not drop its media type.
    name: 'a $ref to a component with no variant',
    schema: () => schemaRef('Nothing'),
    schemas: (k) => ({ Nothing: union(k) }),
    shown: 'unknown',
  },
  { name: 'an allOf of one marked model', schema: () => ({ allOf: [schemaRef('Dog')] }), shown: 'Dog' },
  { name: 'an inline object with the mark', schema: () => object({ a: STRING }, MARK) },
  {
    // Written in the media type itself, the parser gives one object with the fields of each variant.
    name: 'an allOf of a base and a union, inline',
    schema: (k) => ({ allOf: [schemaRef('Base'), union(k, 'Dog', 'Cat')] }),
    schemas: () => ({ Base: object({ id: STRING }) }),
  },
  {
    name: 'a component with a discriminator mapping and no union keyword',
    schema: () => schemaRef('Animal'),
    schemas: () => ({
      Animal: {
        ...object({ type: STRING }, { required: ['type'] }),
        discriminator: {
          propertyName: 'type',
          mapping: { hound: schemaRef('Hound').$ref, tabby: schemaRef('Tabby').$ref },
        },
      },
      Hound: { allOf: [schemaRef('Animal'), object({ bark: { type: 'boolean' } })], ...MARK },
      Tabby: { allOf: [schemaRef('Animal'), object({ purr: { type: 'boolean' } })] },
    }),
    shown: 'Animal',
  },
  {
    name: 'an array of a union component',
    schema: () => ({ type: 'array', items: schemaRef('U') }),
    schemas: (k) => ({ U: union(k, 'Dog', 'Cat') }),
    shown: 'U (Dog | Cat)[]',
  },
  {
    // Each variant is a string const, so the parser reads an enum.
    name: 'const variants, one with the mark',
    schema: (k) => union(k, { type: 'string', enum: ['a'], ...MARK }, { type: 'string', enum: ['b'] }),
  },
];

/** A union in which no variant has a model with the mark: it keeps no operation, and is dropped beside a body that keeps one. */
const UNMARKED_UNION_ROWS: ShapeRow[] = [
  { name: 'no marked variant', schema: (k) => union(k, 'Cat', 'Bird') },
  { name: 'an inline union of the same keyword as a variant', schema: (k) => union(k, union(k, 'Dog', 'Cat'), 'Bird') },
  {
    name: 'an inline union of the other keyword as a variant',
    schema: (k) => union(k, union(otherKeyword(k), 'Dog', 'Cat'), 'Bird'),
  },
  {
    name: 'a union component with a marked variant as a variant',
    schema: (k) => union(k, 'Inner', 'Bird'),
    schemas: (k) => ({ Inner: union(k, 'Dog', 'Cat') }),
  },
  {
    name: 'the mark on an allOf around the $ref of an unmarked component',
    schema: (k) => union(k, { allOf: [schemaRef('Cat')], ...MARK }, 'Bird'),
  },
  {
    name: 'the mark beside the $ref of an unmarked component',
    schema: (k) => union(k, { ...schemaRef('Cat'), ...MARK }, 'Bird'),
  },
  {
    name: 'an inline variant that extends a marked component',
    schema: (k) => union(k, { allOf: [schemaRef('Dog'), object({ toy: STRING })] }, 'Bird'),
  },
  {
    name: 'a variant component that extends a marked component',
    schema: (k) => union(k, 'Terrier', 'Bird'),
    schemas: () => ({ Terrier: { allOf: [schemaRef('Dog'), object({ toy: STRING })] } }),
  },
  {
    name: 'the mark on the union component, not on a variant',
    schema: () => schemaRef('Marked'),
    schemas: (k) => ({ Marked: { ...union(k, 'Cat', 'Bird'), ...MARK } }),
  },
  { name: 'the mark on the inline union, not on a variant', schema: (k) => ({ ...union(k, 'Cat', 'Bird'), ...MARK }) },
];

const POSITIONS = [
  ['the JSON body', JSON_TYPE, FORM_TYPE],
  ['the form body', FORM_TYPE, JSON_TYPE],
] as const;

describe.each(VERSIONS)('#f12: the bodies that the parser reads as a union, OpenAPI %s', (openapi) => {
  describe.each(POSITIONS)('as %s', (_position, at, besideAt) => {
    /** `POST /pets` with the schema of the row at `at`, and `beside` (when given) as the other media type. */
    const docOf = (row: ShapeRow, keyword: Keyword, beside?: unknown) =>
      petsDoc({
        openapi,
        content: { [at]: row.schema(keyword), ...(beside === undefined ? {} : { [besideAt]: beside }) },
        schemas: { ...OTHER(keyword), ...row.schemas?.(keyword) },
      });
    const lessOther = (spec: ApiSpec): Model[] => spec.models.filter((m) => m.name !== 'Other');

    describe.each(KEYWORDS)('with %s', (k) => {
      it.each(UNION_ROWS)('a union: $name', async (row) => {
        const input = await parse(docOf(row, k));
        const full = unionOf(entryOf(opAt(input), at), input);
        expect(full).toBeDefined();
        const { spec } = narrow(input);
        expect(show(entryOf(opAt(spec), at), spec.models)).toBe(row.shown);
        expectOnlyUnmarkedVariantsRemoved(input, spec);
        // No model changes but the union component that the body is.
        const component = full && 'name' in full ? full.name : undefined;
        expect(spec.models.filter((m) => m.name !== component)).toEqual(
          input.models.filter((m) => m.name !== component),
        );
      });

      it('a union: the other keyword in the other media type', async () => {
        const row: ShapeRow = { name: '', schema: (keyword) => union(keyword, 'Dog', 'Cat') };
        const input = await parse(docOf(row, k, union(otherKeyword(k), 'Dog', 'Bird')));
        const { spec } = narrow(input);
        expect(show(entryOf(opAt(spec), at), spec.models)).toBe('inline (Dog)');
        expect(show(entryOf(opAt(spec), besideAt), spec.models)).toBe('inline (Dog)');
        expectOnlyUnmarkedVariantsRemoved(input, spec);
      });

      it.each(NOT_A_UNION_ROWS)('not a union: $name', async (row) => {
        const alone = await parse(docOf(row, k));
        expect(unionOf(entryOf(opAt(alone), at), alone)).toBeUndefined();
        expect(narrow(alone).spec.services).toEqual([]);
        // Beside a body that keeps the operation, this body stays as written.
        const input = await parse(docOf(row, k, schemaRef('Other')));
        const { spec } = narrow(input);
        expect(entryOf(opAt(spec), at)).toEqual(entryOf(opAt(input), at));
        expect(show(entryOf(opAt(spec), besideAt), spec.models)).toBe('Other (Puppy)');
        if (row.shown) expect(show(entryOf(opAt(spec), at), spec.models)).toBe(row.shown);
        expect(lessOther(spec)).toEqual(lessOther(input));
      });

      it.each(ALIAS_ROWS)('a union: $name', async (row) => {
        // The marked variant of `U` keeps the operation, alone and beside a body with another component.
        for (const beside of [undefined, schemaRef('Other')]) {
          const input = await parse(docOf(row, k, beside));
          // The body names the alias, which has no variants of its own.
          expect(unionOf(entryOf(opAt(input), at), input)).toBeUndefined();
          const { spec } = narrow(input);
          expect(entryOf(opAt(spec), at)).toEqual(entryOf(opAt(input), at));
          expect(show(entryOf(opAt(spec), at), spec.models)).toBe(row.shown);
          if (beside) expect(show(entryOf(opAt(spec), besideAt), spec.models)).toBe('Other (Puppy)');
          // The component and its alias lose the unmarked variant. No other model changes.
          expect(show(modelRef('U'), spec.models)).toBe('U (Dog)');
          expect(find(spec, 'Alias')).toEqual({
            ...find(input, 'Alias'),
            discriminator: { property: 'kind', mapping: { dog: 'Dog' } },
          });
          const narrowed = new Set(beside ? ['Alias', 'U', 'Other'] : ['Alias', 'U']);
          expect(spec.models.filter((m) => !narrowed.has(m.name))).toEqual(
            input.models.filter((m) => !narrowed.has(m.name)),
          );
        }
      });

      it.each(COMPOSED_ROWS)('a union: $name', async (row) => {
        // The marked variant keeps the operation, alone and beside a body with another component.
        for (const beside of [undefined, schemaRef('Other')]) {
          const input = await parse(docOf(row, k, beside));
          // The body names an object model, which has no variants of its own: its mapping names them.
          expect(unionOf(entryOf(opAt(input), at), input)).toBeUndefined();
          const composed = find(input, row.shown!);
          expect(composed.variants).toBeUndefined();
          expect(Object.values(composed.discriminator?.mapping ?? {})).toContain('Dog');
          const { spec } = narrow(input);
          expect(entryOf(opAt(spec), at)).toEqual(entryOf(opAt(input), at));
          expect(show(entryOf(opAt(spec), at), spec.models)).toBe(row.shown);
          if (beside) expect(show(entryOf(opAt(spec), besideAt), spec.models)).toBe('Other (Puppy)');
          // The mapping of the model names the marked variant only. No other model changes.
          expect(find(spec, row.shown!)).toEqual({
            ...composed,
            discriminator: { property: 'kind', mapping: { dog: 'Dog' } },
          });
          const narrowed = new Set(beside ? [row.shown, 'Other'] : [row.shown]);
          expect(spec.models.filter((m) => !narrowed.has(m.name))).toEqual(
            input.models.filter((m) => !narrowed.has(m.name)),
          );
        }
      });

      it.each(UNMARKED_UNION_ROWS)('a union with no marked variant: $name', async (row) => {
        const alone = await parse(docOf(row, k));
        expect(unionOf(entryOf(opAt(alone), at), alone)).toBeDefined();
        expect(narrow(alone).spec.services).toEqual([]);
        // Beside a body that keeps the operation, this body is dropped.
        const input = await parse(docOf(row, k, schemaRef('Other')));
        const { spec } = narrow(input);
        expect(bodies(spec)).toEqual([`POST /pets: ${besideAt}: Other (Puppy)`]);
        expect(lessOther(spec)).toEqual(lessOther(input));
      });

      it('narrows the mapping of a discriminator to the variants that stay', async () => {
        const input = await parse(
          petsDoc({
            openapi,
            content: { [at]: schemaRef('Mapped'), [besideAt]: mapped(k, ['Dog', 'Cat'], { dog: 'Dog', cat: 'Cat' }) },
            schemas: { Mapped: mapped(k, ['Dog', 'Cat'], { dog: 'Dog', hound: 'Dog', cat: 'Cat', bird: 'Bird' }) },
          }),
        );
        // The parser keeps an entry that names a model outside the variants.
        expect(find(input, 'Mapped').discriminator?.mapping).toEqual({
          dog: 'Dog',
          hound: 'Dog',
          cat: 'Cat',
          bird: 'Bird',
        });
        const { spec } = narrow(input);
        // Each value that names `Dog` stays. The entry for `Bird` goes: `Bird` is no variant of the body.
        expect(find(spec, 'Mapped').discriminator).toEqual({ property: 'name', mapping: { dog: 'Dog', hound: 'Dog' } });
        expect(unionOf(entryOf(opAt(spec), besideAt), spec)?.discriminator).toEqual({
          property: 'name',
          mapping: { dog: 'Dog' },
        });
      });

      it('reads the mark of an inline object variant from that variant', async () => {
        const grant = (type: string, extra: Record<string, unknown> = {}) =>
          object({ grant_type: { type: 'string', enum: [type] } }, extra);
        // The document of `docs/advanced/public-client.md`, with each keyword.
        const row: ShapeRow = {
          name: '',
          schema: (keyword) => union(keyword, grant('password'), grant('authorization_code', MARK)),
        };
        const input = await parse(docOf(row, k));
        const { spec } = narrow(input);
        const variants = unionOf(entryOf(opAt(spec), at), spec)?.variants ?? [];
        expect(variants).toHaveLength(1);
        expect(variants[0].kind === 'model' && isPublicClient(find(spec, variants[0].name))).toBe(true);
        expectOnlyUnmarkedVariantsRemoved(input, spec);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// A `type` list of OAS 3.1
// ---------------------------------------------------------------------------

describe('#f12: a type list of OAS 3.1', () => {
  const openapi = '3.1.0';

  it.each(KEYWORDS)('reads null in the list of a %s component as a nullable wrapper', async (k) => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('Listed') },
        schemas: { Listed: { type: ['object', 'null'], ...union(k, 'Dog', 'Cat') } },
      }),
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: Listed (Dog) | null`]);
    expectOnlyUnmarkedVariantsRemoved(input, spec);
  });

  describe.each(POSITIONS)('as %s', (_position, at) => {
    it.each(KEYWORDS)('reads null in the list beside an inline %s as a nullable wrapper', async (k) => {
      const schema = { type: ['object', 'null'], ...union(k, 'Dog', 'Cat') };
      const input = await parse(petsDoc({ openapi, content: { [at]: schema } }));
      const { spec } = narrow(input);
      expect(bodies(spec)).toEqual([`POST /pets: ${at}: inline (Dog) | null`]);
      expectOnlyUnmarkedVariantsRemoved(input, spec);
    });
  });

  it('keeps the object type of a list of two types: the model of that type carries the mark of the schema', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('Either') },
        schemas: { Either: { type: ['object', 'string'], properties: { a: STRING }, ...MARK } },
      }),
    );
    expect(show(opAt(input).requestBody, input.models)).toBe('inline (Either | string)');
    const { spec } = narrow(input);
    // The string type has no model, so it carries no mark and goes.
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: inline (Either)`]);
    expectOnlyUnmarkedVariantsRemoved(input, spec);
  });

  it('keeps the object type of an inline list of two types too', async () => {
    const schema = { type: ['object', 'string'], properties: { a: STRING }, ...MARK };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schema } }));
    const full = unionOf(opAt(input).requestBody, input);
    expect(full?.variants.map((v) => v.kind)).toEqual(['model', 'primitive']);
    const { spec } = narrow(input);
    const variants = unionOf(opAt(spec).requestBody, spec)?.variants ?? [];
    expect(variants).toEqual([full?.variants[0]]);
    expect(variants[0].kind === 'model' && isPublicClient(find(spec, variants[0].name))).toBe(true);
    expectOnlyUnmarkedVariantsRemoved(input, spec);
  });

  it('keeps no operation through a list without an object type', async () => {
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: { type: ['string', 'integer'], ...MARK } } }));
    expect(show(opAt(input).requestBody, input.models)).toBe('inline (string | integer)');
    expect(narrow(input).spec.services).toEqual([]);
  });

  it('does not read a nullable object with the mark as a union', async () => {
    const schema = { type: ['object', 'null'], properties: { a: STRING }, ...MARK };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schema } }));
    expect(opAt(input).requestBody?.kind).toBe('nullable');
    expect(unionOf(opAt(input).requestBody, input)).toBeUndefined();
    expect(narrow(input).spec.services).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Two bodies that the parser reads in one way for `oneOf` and in another way for `anyOf`
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f12: the bodies that the parser reads by the keyword, OpenAPI %s', (openapi) => {
  const grant = (type: string, extra: Record<string, unknown> = {}) =>
    object({ grant_type: { type: 'string', enum: [type] }, [type]: STRING }, { required: ['grant_type'], ...extra });
  /** A union of inline objects under a `discriminator` keyword. Each variant pins the property. */
  const discriminated = (keyword: Keyword, publicGrant: Record<string, unknown>) => ({
    ...union(keyword, grant('password'), grant('code', publicGrant)),
    discriminator: { propertyName: 'grant_type' },
  });

  // The parser gives a request body schema one type in each media type (#815), so each reading
  // holds for the JSON body and for the form body.
  describe.each(POSITIONS)('as %s', (_position, at, besideAt) => {
    it('reads a oneOf of inline objects under a discriminator keyword as one object only without a marked variant (#g23)', async () => {
      // Without a mark the parser folds the variants into one model. Such a body keeps no operation.
      const folded = await parse(petsDoc({ openapi, content: { [at]: discriminated('oneOf', {}) } }));
      const body = entryOf(opAt(folded), at);
      expect(body?.kind).toBe('model');
      expect(unionOf(body, folded)).toBeUndefined();
      expect(narrow(folded).spec.services).toEqual([]);
      // A variant with the mark stops the fold (#g23), so the model of that variant has the mark.
      // Before, this body was the one model too, and it kept no operation.
      const input = await parse(petsDoc({ openapi, content: { [at]: discriminated('oneOf', MARK) } }));
      expect(unionOf(entryOf(opAt(input), at), input)?.variants).toHaveLength(2);
      const { spec } = narrow(input);
      const narrowed = unionOf(entryOf(opAt(spec), at), spec);
      expect(narrowed?.variants).toHaveLength(1);
      expect(Object.keys(narrowed?.discriminator?.mapping ?? {})).toEqual(['code']);
      expectOnlyUnmarkedVariantsRemoved(input, spec);
    });

    it('keeps the marked variant of that oneOf body beside a body that keeps the operation, and the folded body as written (#g23)', async () => {
      const beside = (publicGrant: Record<string, unknown>) =>
        petsDoc({
          openapi,
          content: { [at]: discriminated('oneOf', publicGrant), [besideAt]: schemaRef('Other') },
          schemas: OTHER('oneOf'),
        });
      // A body with a marked variant is a union (#g23): it has the marked variant only. Before,
      // it was the folded model as written, with the fields of each variant.
      const input = await parse(beside(MARK));
      const { spec } = narrow(input);
      const narrowed = unionOf(entryOf(opAt(spec), at), spec);
      expect(narrowed?.variants).toHaveLength(1);
      const [kept] = narrowed?.variants ?? [];
      expect(kept.kind === 'model' && find(spec, kept.name).fields.map((f) => f.name)).toEqual(['grant_type', 'code']);
      expect(show(entryOf(opAt(spec), besideAt), spec.models)).toBe('Other (Puppy)');
      expectOnlyUnmarkedVariantsRemoved(input, spec);
      // A body without a marked variant folds. It is one model, not a union, so it stays as written.
      const unmarked = await parse(beside({}));
      const surface = narrow(unmarked).spec;
      const folded = entryOf(opAt(surface), at);
      expect(folded).toEqual(entryOf(opAt(unmarked), at));
      expect(folded?.kind === 'model' && find(surface, folded.name).fields.map((f) => f.name)).toEqual([
        'grant_type',
        'password',
        'code',
      ]);
      expect(show(entryOf(opAt(surface), besideAt), surface.models)).toBe('Other (Puppy)');
    });

    it('reads the same body with anyOf as a union: it keeps the operation with the marked variant', async () => {
      const input = await parse(petsDoc({ openapi, content: { [at]: discriminated('anyOf', MARK) } }));
      const { spec } = narrow(input);
      const narrowed = unionOf(entryOf(opAt(spec), at), spec);
      expect(narrowed?.variants).toHaveLength(1);
      expect(Object.keys(narrowed?.discriminator?.mapping ?? {})).toEqual(['code']);
      expectOnlyUnmarkedVariantsRemoved(input, spec);
      // Without a marked variant, that media type is dropped beside a body that keeps the operation.
      const beside = await parse(
        petsDoc({
          openapi,
          content: { [at]: discriminated('anyOf', {}), [besideAt]: schemaRef('Other') },
          schemas: OTHER('anyOf'),
        }),
      );
      expect(bodies(narrow(beside).spec)).toEqual([`POST /pets: ${besideAt}: Other (Puppy)`]);
    });

    // Follow-up G05: with the mark, `anyOf` gives the union too. This test was `reads one inline
    // object beside null as a union for oneOf, and as a nullable model for anyOf`.
    it('reads one inline object with the mark beside null as a union, for oneOf and for anyOf', async () => {
      const schema = (keyword: Keyword, extra: Record<string, unknown> = MARK) =>
        union(keyword, object({ a: STRING }, extra), NULL);
      const withOneOf = await parse(petsDoc({ openapi, content: { [at]: schema('oneOf') } }));
      expect(entryOf(opAt(withOneOf), at)?.kind).toBe('nullable');
      expect(unionOf(entryOf(opAt(withOneOf), at), withOneOf)?.variants).toHaveLength(1);
      expect(allOps(narrow(withOneOf).spec).map(keyOf)).toEqual(['POST /pets']);
      const withAnyOf = await parse(petsDoc({ openapi, content: { [at]: schema('anyOf') } }));
      expect(entryOf(opAt(withAnyOf), at)?.kind).toBe('nullable');
      expect(unionOf(entryOf(opAt(withAnyOf), at), withAnyOf)?.variants).toHaveLength(1);
      expect(allOps(narrow(withAnyOf).spec).map(keyOf)).toEqual(['POST /pets']);
      // Without the mark, the parser reads the `anyOf` as before: a nullable model, and no union.
      const unmarked = await parse(petsDoc({ openapi, content: { [at]: schema('anyOf', {}) } }));
      expect(entryOf(opAt(unmarked), at)?.kind).toBe('nullable');
      expect(unionOf(entryOf(opAt(unmarked), at), unmarked)).toBeUndefined();
      expect(narrow(unmarked).spec.services).toEqual([]);
    });
  });
});
