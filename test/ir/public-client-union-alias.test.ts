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
 * Follow-up G04 of PR #820 (follow-up F12 of #814, issue #810): a request body that refers to an
 * alias of a union component was not read as a union.
 *
 * An alias is a component that is only a `$ref` to another component (`Alias: { $ref: U }`), or
 * an `allOf` of that one `$ref`. The parser gives the alias a model of its own, with `U` as its
 * base and with no `variants`. The run asked each body for a `union` type or for a model with
 * `variants`, so a marked variant of `U` kept nothing through the alias. Beside a body that
 * kept the operation, the alias stayed with a discriminator mapping that named each variant.
 *
 * Now a body that reaches a union component through one or more aliases is the body of that
 * union. These tests pin:
 *
 * - The oracle: the alias document gives what the direct document gives. The direct document
 *   is the same document with each reference of a request body to the alias written to the
 *   union component.
 * - The alias on the surface is the alias that the parser gives for the document without the
 *   unmarked variants.
 * - The models that are not an alias stay as they were.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const MARK = { 'x-public-client': true };
const NULL = { type: 'null' };
const STRING = { type: 'string' };

type Doc = Record<string, unknown>;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-g04-'));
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
 * The surface, with two checks that every case must pass: the input is not touched, and a
 * second run over the result, with the same options, changes nothing.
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

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const oneOf = (...variants: (string | Doc)[]) => ({
  oneOf: variants.map((v) => (typeof v === 'string' ? schemaRef(v) : v)),
});
const object = (properties: Doc, extra: Doc = {}) => ({ type: 'object', properties, ...extra });
const okResponse = (schema: unknown, extra: Doc = {}) => ({
  200: { description: 'ok', content: { [JSON_TYPE]: { schema } }, ...extra },
});
const bodyOf = (content: Doc) => ({
  content: Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }])),
});
/** An object that pins `kind` to one value, so the parser finds a discriminator for a union of such objects. */
const animal = (kind: string, extra: Doc = {}, more: Doc = {}) => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string', enum: [kind] }, name: STRING, [SECRET]: STRING, ...more },
  ...extra,
});

interface PetsDoc {
  openapi: string;
  /** The schema of each media type of the body of `POST /pets`, in document order. */
  content: Doc;
  /** More keys of the Operation Object of `POST /pets`. */
  operation?: Doc;
  /** More paths and more components. */
  paths?: Doc;
  schemas?: Doc;
}

/**
 * A document with one operation, `POST /pets` (`createPet`), that carries no mark. `Dog` and
 * `Puppy` carry `x-public-client: true`; `Cat` and `Bird` do not. `U` is `oneOf [Dog, Cat]`,
 * and `Other` is `oneOf [Puppy, Bird]`.
 */
function petsDoc(doc: PetsDoc): Doc {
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
        U: oneOf('Dog', 'Cat'),
        Other: oneOf('Puppy', 'Bird'),
        ...doc.schemas,
      },
    },
  };
}

/** An operation that sends `schema` as JSON, with more keys of the Operation Object. */
const sender = (operationId: string, schema: unknown, extra: Doc = {}) => ({
  post: {
    operationId,
    tags: ['Pets'],
    requestBody: bodyOf({ [JSON_TYPE]: schema }),
    responses: okResponse(schemaRef('Result')),
    ...extra,
  },
});

/**
 * The direct document of `doc`: each reference of a request body to an alias is written to the
 * component that the alias leads to. `aliases` gives that component for each alias. The alias
 * components stay in the document, so the two documents have the same models.
 */
function direct(doc: Doc, aliases: Record<string, string> = { Alias: 'U' }): Doc {
  const copy = structuredClone(doc) as { paths: Record<string, Record<string, { requestBody?: unknown }>> };
  const rewrite = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (!node || typeof node !== 'object') return node;
    const record = node as Doc;
    const target = Object.entries(aliases).find(([alias]) => record.$ref === schemaRef(alias).$ref);
    if (target) return { ...record, ...schemaRef(target[1]) };
    return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, rewrite(value)]));
  };
  for (const item of Object.values(copy.paths)) {
    for (const operation of Object.values(item)) {
      if (operation.requestBody) operation.requestBody = rewrite(operation.requestBody);
    }
  }
  return copy as unknown as Doc;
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
const unwrap = (type: TypeRef): TypeRef => (type.kind === 'nullable' ? unwrap(type.inner) : type);
/** The name without the suffix of a copy. */
const written = (name: string): string => name.replace(/PublicClient(AllVariants)?$/, '');

/** The union component at the end of the bases of model `name`: the test reads the chain from the structure only. */
function componentOf(spec: ApiSpec, name: string): Model | undefined {
  const read = new Set<string>();
  let model = spec.models.find((m) => m.name === name);
  while (model && !model.variants) {
    const base = model.bases?.length === 1 ? unwrap(model.bases[0]) : undefined;
    if (!base || base.kind !== 'model' || read.has(model.name)) return undefined;
    read.add(model.name);
    model = spec.models.find((m) => m.name === base.name);
  }
  return model;
}

function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner)} | null`;
  if (type.kind === 'array') return `${show(type.items)}[]`;
  if (type.kind === 'union') return `(${type.variants.map(show).join(' | ')})`;
  if (type.kind === 'model' || type.kind === 'enum') return type.name;
  if (type.kind === 'primitive') return type.type;
  return type.kind;
}

/** One line for a model: its fields, its variants, its bases and its mapping. `*` marks a model with the mark. */
function modelLine(model: Model): string {
  const parts = [`${model.name}${isPublicClient(model) ? '*' : ''} {${model.fields.map((f) => f.name).join(', ')}}`];
  if (model.variants) parts.push(`variants (${model.variants.map(show).join(' | ')})`);
  if (model.bases) parts.push(`bases (${model.bases.map(show).join(', ')})`);
  if (model.discriminator) {
    const entries = Object.entries(model.discriminator.mapping).map(([value, name]) => `${value}: ${name}`);
    parts.push(`mapping {${entries.join(', ')}}`);
  }
  return parts.join(' ');
}

/** One line per kept operation: each media type with the type of its body. */
const bodies = (spec: ApiSpec): string[] =>
  allOps(spec).map((o) => {
    const entries = (o.requestBodyContents ?? []).map((c) => `${c.contentType}: ${show(c.type)}`);
    return `${keyOf(o)}: ${entries.join('; ')}`;
  });

/** The body of each kept operation by media type, with the media type that `requestBody` is read from. The order of the document is not a part of it. */
const bodiesByMediaType = (spec: ApiSpec): Record<string, unknown> =>
  Object.fromEntries(
    allOps(spec).map((o) => [
      keyOf(o),
      {
        requestBody: `${o.requestBodyContentType}: ${show(o.requestBody)}`,
        ...Object.fromEntries((o.requestBodyContents ?? []).map((c) => [c.contentType, show(c.type)])),
      },
    ]),
  );
const modelsByName = (spec: ApiSpec): Record<string, Model> => Object.fromEntries(spec.models.map((m) => [m.name, m]));

/** The surface as text: the bodies, then each model that the run changed or made. */
function changes(input: ApiSpec, surface: PublicClientSurface): string[] {
  const before = new Map(input.models.map((m) => [m.name, m]));
  const lines = bodies(surface.spec);
  for (const model of surface.spec.models) {
    const old = before.get(model.name);
    if (!old) lines.push(`new: ${modelLine(model)}`);
    else if (JSON.stringify(old) !== JSON.stringify(model))
      lines.push(`was: ${modelLine(old)}`, `now: ${modelLine(model)}`);
  }
  return lines;
}

/**
 * One body entry as the values that it admits: an alias is read as its union component, and
 * the name of the component, of the alias and of a copy is not a part of the text.
 */
function admits(spec: ApiSpec, type: TypeRef | undefined): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${admits(spec, type.inner)} | null`;
  if (type.kind === 'array') return `${admits(spec, type.items)}[]`;
  const variantsOf = (kind: string | undefined, variants: TypeRef[], mapping?: Record<string, string>): string => {
    const names = variants.map((v) => (v.kind === 'model' ? written(v.name) : show(v)));
    const entries = Object.entries(mapping ?? {}).map(([value, name]) => `${value}: ${written(name)}`);
    return `${kind}(${names.join(' | ')}) {${entries.join(', ')}}`;
  };
  if (type.kind === 'union') return variantsOf(type.compositionKind, type.variants, type.discriminator?.mapping);
  if (type.kind !== 'model') return show(type);
  const component = componentOf(spec, type.name);
  if (!component) return type.name;
  return variantsOf(component.compositionKind, component.variants ?? [], component.discriminator?.mapping);
}

/** Each model that the request bodies of `op` reach: through a field, a variant, a base and a mapping. */
function reachedBy(spec: ApiSpec, op: Operation): Model[] {
  const byName = new Map(spec.models.map((m) => [m.name, m]));
  const reached = new Map<string, Model>();
  const visitType = (type: TypeRef | undefined): void => {
    if (!type) return;
    if (type.kind === 'model') visit(type.name);
    else if (type.kind === 'nullable') visitType(type.inner);
    else if (type.kind === 'array') visitType(type.items);
    else if (type.kind === 'map') visitType(type.valueType);
    else if (type.kind === 'union') {
      type.variants.forEach(visitType);
      Object.values(type.discriminator?.mapping ?? {}).forEach(visit);
    }
  };
  const visit = (name: string): void => {
    const model = byName.get(name);
    if (!model || reached.has(name)) return;
    reached.set(name, model);
    model.fields.forEach((f) => visitType(f.type));
    (model.variants ?? []).forEach(visitType);
    (model.bases ?? []).forEach(visitType);
    Object.values(model.discriminator?.mapping ?? {}).forEach(visit);
  };
  (op.requestBodyContents ?? []).forEach((c) => visitType(c.type));
  return [...reached.values()];
}

/**
 * The oracle of the follow-up. `alias` is the surface of a document, and `plain` is the surface
 * of its direct document:
 *
 * - The two keep the same operations, and each operation is the same outside its body.
 * - Each media type admits the same values (`admits`).
 * - The hints are the same. A `split` wrapper can name a copy.
 * - Each model that is not an alias, and not a copy that only one of the two needs, is the same.
 *
 * `own` holds the aliases, and the models that refer to an alias in the document: those models
 * follow the alias, so they can differ from the direct document. `addsNull` says that the alias
 * is nullable itself: its body then admits `null` too, and the direct document does not.
 */
function expectAsDirect(
  alias: PublicClientSurface,
  plain: PublicClientSurface,
  own: string[] = ['Alias'],
  addsNull = false,
): void {
  const less = (text: string): string => (addsNull ? text.replace(/ \| null$/, '') : text);
  const outsideBody = (o: Operation) => {
    const { requestBody: _body, requestBodyContents: _contents, ...rest } = o;
    return rest;
  };
  expect(allOps(alias.spec).map(outsideBody)).toEqual(allOps(plain.spec).map(outsideBody));
  for (const op of allOps(alias.spec)) {
    const other = opAt(plain.spec, keyOf(op));
    const mediaTypes = (o: Operation) => (o.requestBodyContents ?? []).map((c) => c.contentType);
    expect(mediaTypes(op)).toEqual(mediaTypes(other));
    expect((op.requestBodyContents ?? []).map((c) => less(admits(alias.spec, c.type)))).toEqual(
      (other.requestBodyContents ?? []).map((c) => admits(plain.spec, c.type)),
    );
    expect(less(admits(alias.spec, op.requestBody))).toBe(admits(plain.spec, other.requestBody));
  }
  const targets = (surface: PublicClientSurface) =>
    JSON.parse(
      JSON.stringify(surface.operationHints ?? {}, (key, value) => (key === 'targetVariant' ? written(value) : value)),
    );
  expect(targets(alias)).toEqual(targets(plain));
  const others = (spec: ApiSpec) =>
    new Map(spec.models.filter((m) => !own.includes(written(m.name))).map((m) => [m.name, m]));
  const a = others(alias.spec);
  const b = others(plain.spec);
  for (const [name, model] of a) if (b.has(name)) expect(model).toEqual(b.get(name));
}

/** What a public-client run gives an emitter: each model, and each operation with the body that `requestBody` is. */
async function writtenBy(input: ApiSpec, options: { publicClientOmitFields?: string[] } = {}): Promise<string[]> {
  const lines: string[] = [];
  const emitter: Emitter = {
    language: 'test-lang',
    generateModels: (models) => {
      lines.push(...models.map((m) => `model ${modelLine(m)}`));
      return [];
    },
    generateEnums: () => [],
    generateResources: (services) => {
      lines.push(
        ...services
          .flatMap((s) => s.operations)
          .map((o) => `${keyOf(o)}: ${o.requestBodyContentType}: ${show(o.requestBody)}`),
      );
      return [];
    },
    generateClient: () => [],
    generateErrors: () => [],
    generateTests: () => [],
    fileHeader: () => '# generated',
  };
  await generate(input, emitter, {
    namespace: 'Pets',
    outputDir: '/nonexistent',
    dryRun: true,
    publicClient: true,
    ...options,
  });
  return lines.sort();
}

// ---------------------------------------------------------------------------
// The documents of the follow-up
// ---------------------------------------------------------------------------

/** Each way to write a component `name` that is an alias of component `target`. */
const SPELLINGS: Record<string, (target: string, openapi: string) => Doc> = {
  'a $ref': (target) => schemaRef(target),
  'an allOf of one $ref': (target) => ({ allOf: [schemaRef(target)] }),
  'a $ref with text beside it': (target) => ({ ...schemaRef(target), description: 'An alias.' }),
  'an allOf with text, a flag, a limit and an x- key beside it': (target) => ({
    allOf: [schemaRef(target)],
    description: 'An alias.',
    deprecated: true,
    minProperties: 1,
    'x-note': 1,
  }),
  'an allOf with a member that has text only': (target) => ({
    allOf: [schemaRef(target), { description: 'An alias.' }],
  }),
  'nullable beside the reference': (target, openapi) =>
    openapi === '3.0.3'
      ? { allOf: [schemaRef(target)], nullable: true }
      : { type: ['object', 'null'], allOf: [schemaRef(target)] },
  'nullable: true beside a $ref': (target) => ({ ...schemaRef(target), nullable: true }),
};

describe.each(VERSIONS)('#g04: the documents of the follow-up, OpenAPI %s', (openapi) => {
  it('the two documents of the candidate: a marked variant of U keeps POST /pets through the alias', async () => {
    for (const alias of [schemaRef('U'), { allOf: [schemaRef('U')] }]) {
      const input = await parse(
        petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Alias') }, schemas: { Alias: alias } }),
      );
      // The parser gives the alias a model of its own: no variants, and `U` as its one base.
      expect(modelLine(find(input, 'Alias'))).toBe('Alias {} bases (U) mapping {dog: Dog, cat: Cat}');
      expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
        [
          "POST /pets: application/json: Alias",
          "was: U {} variants (Dog | Cat) mapping {dog: Dog, cat: Cat}",
          "now: U {} variants (Dog) mapping {dog: Dog}",
          "was: Alias {} bases (U) mapping {dog: Dog, cat: Cat}",
          "now: Alias {} bases (U) mapping {dog: Dog}",
        ]
      `);
    }
  });

  it('beside a form body that sends U, the alias reads Dog only too', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('Alias'), [FORM_TYPE]: schemaRef('U') },
        schemas: { Alias: { allOf: [schemaRef('U')] } },
      }),
    );
    // Before: the alias stayed with `mapping {dog: Dog, cat: Cat}`, so the body reached `Cat`.
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Alias; application/x-www-form-urlencoded: U",
        "was: U {} variants (Dog | Cat) mapping {dog: Dog, cat: Cat}",
        "now: U {} variants (Dog) mapping {dog: Dog}",
        "was: Alias {} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: Alias {} bases (U) mapping {dog: Dog}",
      ]
    `);
  });

  it.each(Object.keys(SPELLINGS))(
    'each way to write the alias gives the surface of the direct document: %s',
    async (spelling) => {
      const doc = petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('Alias') },
        schemas: { Alias: SPELLINGS[spelling]('U', openapi) },
      });
      const input = await parse(doc);
      const surface = narrow(input);
      // A `null` that the alias adds stays on the body.
      const nullable = spelling === 'nullable beside the reference' && openapi === '3.1.0';
      expectAsDirect(surface, narrow(await parse(direct(doc))), ['Alias'], nullable);
      // The alias keeps what the document writes beside the reference, and loses the mapping entry of `Cat`.
      expect(find(surface.spec, 'Alias')).toEqual({
        ...find(input, 'Alias'),
        discriminator: { property: 'kind', mapping: { dog: 'Dog' } },
      });
      expect(modelLine(find(surface.spec, 'U'))).toBe('U {} variants (Dog) mapping {dog: Dog}');
      expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: ${nullable ? 'Alias | null' : 'Alias'}`]);
    },
  );

  it('an alias of an alias is the union component at the end', async () => {
    const doc = petsDoc({
      openapi,
      content: { [JSON_TYPE]: schemaRef('Outermost') },
      schemas: {
        Outermost: schemaRef('Middle'),
        Middle: { allOf: [schemaRef('Alias')], description: 'In the middle.' },
        Alias: schemaRef('U'),
      },
    });
    const input = await parse(doc);
    const surface = narrow(input);
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Outermost",
        "was: U {} variants (Dog | Cat) mapping {dog: Dog, cat: Cat}",
        "now: U {} variants (Dog) mapping {dog: Dog}",
        "was: Middle {} bases (Alias) mapping {dog: Dog, cat: Cat}",
        "now: Middle {} bases (Alias) mapping {dog: Dog}",
        "was: Alias {} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: Alias {} bases (U) mapping {dog: Dog}",
      ]
    `);
    const aliases = { Outermost: 'U', Middle: 'U', Alias: 'U' };
    expectAsDirect(surface, narrow(await parse(direct(doc, aliases))), Object.keys(aliases));
  });

  it('the body under a nullable wrapper: one alias beside null', async () => {
    // The parser reads this schema as the alias under a `nullable` wrapper.
    const schema = openapi === '3.0.3' ? { ...oneOf('Alias'), nullable: true } : oneOf('Alias', NULL);
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: schema }, schemas: { Alias: schemaRef('U') } }),
    );
    expect(show(opAt(input).requestBody)).toBe('Alias | null');
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Alias | null",
        "was: U {} variants (Dog | Cat) mapping {dog: Dog, cat: Cat}",
        "now: U {} variants (Dog) mapping {dog: Dog}",
        "was: Alias {} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: Alias {} bases (U) mapping {dog: Dog}",
      ]
    `);
  });

  it('`oagen resolve --public-client` lists the operation', async () => {
    const file = await writeDoc(
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Alias') }, schemas: { Alias: schemaRef('U') } }),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await resolveCommand({ spec: file, format: 'json', publicClient: true });
      const rows = JSON.parse(String(log.mock.calls[0][0])) as { method: string; path: string }[];
      expect(rows.map((row) => `${row.method} ${row.path}`)).toEqual(['POST /pets']);
    } finally {
      log.mockRestore();
    }
  });

  it('an emitter gets the operation, the alias and Dog, and no model of the variant that left', async () => {
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Alias') }, schemas: { Alias: schemaRef('U') } }),
    );
    expect(await writtenBy(input)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Alias",
        "model Alias {} bases (U) mapping {dog: Dog}",
        "model Dog* {kind, name, secret}",
        "model Result {ok}",
        "model U {} variants (Dog) mapping {dog: Dog}",
      ]
    `);
    // With `publicClientOmitFields`, no model that the emitter gets for the body has the field.
    expect(await writtenBy(input, { publicClientOmitFields: [SECRET] })).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Alias",
        "model Alias {} bases (U) mapping {dog: Dog}",
        "model Dog* {kind, name}",
        "model Result {ok}",
        "model U {} variants (Dog) mapping {dog: Dog}",
      ]
    `);
  });
});

// ---------------------------------------------------------------------------
// Each union component
// ---------------------------------------------------------------------------

interface UnionRow {
  name: string;
  /** The component `U` and the components of its variants. */
  schemas: (openapi: string) => Doc;
  /** The alias and `U` on the surface, when the body is the alias and no other reader reads the two. */
  surface: string[];
  /** The document without the unmarked variants of `U`, when a variant leaves. */
  byHand?: (openapi: string) => Doc;
}

const plain = (field: string, extra: Doc = {}) => object({ [field]: STRING, name: STRING, [SECRET]: STRING }, extra);
const MAPPING = {
  propertyName: 'name',
  mapping: {
    dog: schemaRef('Dog').$ref,
    hound: schemaRef('Dog').$ref,
    cat: schemaRef('Cat').$ref,
    bird: schemaRef('Bird').$ref,
  },
};

const UNION_ROWS: UnionRow[] = [
  {
    name: 'a oneOf of variants that pin one property',
    schemas: () => ({ U: oneOf('Dog', 'Cat') }),
    byHand: () => ({ U: oneOf('Dog') }),
    surface: ['Alias {} bases (U) mapping {dog: Dog}', 'U {} variants (Dog) mapping {dog: Dog}'],
  },
  {
    name: 'an anyOf',
    schemas: () => ({ U: { anyOf: [schemaRef('Dog'), schemaRef('Cat')] } }),
    byHand: () => ({ U: { anyOf: [schemaRef('Dog')] } }),
    surface: ['Alias {} bases (U) mapping {dog: Dog}', 'U {} variants (Dog)'],
  },
  {
    // The mapping of the document has two values for `Dog`, and one for `Bird`, which is no variant.
    name: 'a discriminator with a mapping',
    schemas: () => ({ U: { ...oneOf('Dog', 'Cat'), discriminator: MAPPING } }),
    byHand: () => ({
      U: {
        ...oneOf('Dog'),
        discriminator: { propertyName: 'name', mapping: { dog: MAPPING.mapping.dog, hound: MAPPING.mapping.hound } },
      },
    }),
    surface: [
      'Alias {} bases (U) mapping {dog: Dog, hound: Dog}',
      'U {} variants (Dog) mapping {dog: Dog, hound: Dog}',
    ],
  },
  {
    // No property tells the variants apart, so the parser gives the alias the properties of each variant.
    name: 'variants without a discriminator',
    schemas: () => ({ A: plain('a', MARK), B: plain('b'), U: oneOf('A', 'B') }),
    byHand: () => ({ A: plain('a', MARK), B: plain('b'), U: oneOf('A') }),
    surface: ['Alias {a, name, secret} bases (U)', 'U {} variants (A)'],
  },
  {
    name: 'inline variants',
    schemas: () => ({ U: oneOf(object({ password: STRING }), object({ code: STRING }, MARK)) }),
    // Since follow-up G03 the component loses the field of the variant that left, as the alias does.
    surface: ['Alias {code} bases (U)', 'U {code} variants (UWithCode)'],
  },
  {
    name: 'a nullable union',
    schemas: (openapi) => ({
      U: openapi === '3.0.3' ? { ...oneOf('Dog', 'Cat'), nullable: true } : oneOf('Dog', 'Cat', NULL),
    }),
    surface: ['Alias {} bases (U) mapping {dog: Dog}', 'U {} variants (Dog) mapping {dog: Dog}'],
  },
  {
    name: 'a union of which each variant carries the mark',
    schemas: () => ({ U: oneOf('Dog', 'Puppy') }),
    surface: [
      'Alias {} bases (U) mapping {dog: Dog, puppy: Puppy}',
      'U {} variants (Dog | Puppy) mapping {dog: Dog, puppy: Puppy}',
    ],
  },
];

describe.each(VERSIONS)('#g04: each union component behind the alias, OpenAPI %s', (openapi) => {
  const docOf = (row: UnionRow, content: Doc, more: Partial<PetsDoc> = {}) =>
    petsDoc({
      openapi,
      content,
      ...more,
      schemas: { ...row.schemas(openapi), Alias: schemaRef('U'), ...more.schemas },
    });

  it.each(UNION_ROWS)('$name: the alias and the component lose the same variants', async (row) => {
    for (const mediaType of [JSON_TYPE, FORM_TYPE]) {
      const doc = docOf(row, { [mediaType]: schemaRef('Alias') });
      const input = await parse(doc);
      const surface = narrow(input);
      expect([find(surface.spec, 'Alias'), find(surface.spec, 'U')].map(modelLine)).toEqual(row.surface);
      expect(allOps(surface.spec).map(keyOf)).toEqual(['POST /pets']);
      expectAsDirect(surface, narrow(await parse(direct(doc))));
      // No body reaches a variant without the mark.
      const unmarked = (find(input, 'U').variants ?? []).filter(
        (v) => v.kind === 'model' && !isPublicClient(find(input, v.name)),
      );
      const reached = reachedBy(surface.spec, opAt(surface.spec)).map((m) => m.name);
      for (const variant of unmarked) expect(reached).not.toContain(show(variant));
    }
  });

  it.each(UNION_ROWS.filter((row) => row.byHand))(
    '$name: the alias is the alias that the parser gives for the document without the unmarked variants',
    async (row) => {
      const input = await parse(docOf(row, { [JSON_TYPE]: schemaRef('Alias') }));
      const byHand = await parse(docOf(row, { [JSON_TYPE]: schemaRef('Alias') }, { schemas: row.byHand!(openapi) }));
      const { spec } = narrow(input);
      expect(find(spec, 'Alias')).toEqual(find(byHand, 'Alias'));
      expect(opAt(spec)).toEqual(opAt(byHand));
      // The component has the variants of the document by hand. Its discriminator is the one of
      // the full document, less the entries that left: the parser finds none for one variant.
      expect(find(spec, 'U').variants).toEqual(find(byHand, 'U').variants);
      // The document by hand has no variant to remove.
      const again = narrow(byHand).spec;
      expect(again.models).toEqual(byHand.models);
      expect(again.services).toEqual(byHand.services);
    },
  );

  it.each(UNION_ROWS)('$name: with omitFields, no model that the body reaches has the field', async (row) => {
    const hints: Record<string, OperationHint> = {
      'POST /pets': { defaults: { [SECRET]: 's', name: 'n' }, inferFromClient: [SECRET, 'name'] },
    };
    for (const responses of [okResponse(schemaRef('Result')), okResponse(schemaRef('Alias'))]) {
      const doc = docOf(row, { [JSON_TYPE]: schemaRef('Alias') }, { operation: { responses } });
      const input = await parse(doc);
      const surface = narrow(input, hints, OMIT);
      const holders = reachedBy(surface.spec, opAt(surface.spec)).filter((m) =>
        m.fields.some((f) => f.name === SECRET),
      );
      expect(holders.map((m) => m.name)).toEqual([]);
      expect(surface.operationHints).toEqual({ 'POST /pets': { defaults: { name: 'n' }, inferFromClient: ['name'] } });
      expectAsDirect(surface, narrow(await parse(direct(doc)), hints, OMIT));
      // #826: a run without the name, and then a run with the name, give what one run gives.
      const first = toPublicClientSurface(input, hints, {});
      expect(toPublicClientSurface(first.spec, first.operationHints, OMIT)).toEqual(surface);
    }
  });

  it('a union with no marked variant keeps no operation, and its alias body is dropped beside a body that keeps one', async () => {
    const row: UnionRow = { name: '', schemas: () => ({ U: oneOf('Cat', 'Bird') }), surface: [] };
    expect(narrow(await parse(docOf(row, { [JSON_TYPE]: schemaRef('Alias') }))).spec.services).toEqual([]);
    const doc = docOf(row, { [JSON_TYPE]: schemaRef('Alias'), [FORM_TYPE]: schemaRef('Other') });
    const input = await parse(doc);
    const surface = narrow(input);
    // Before: the alias body stayed as written. It is a union with no public variant, as `$ref: U` is.
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/x-www-form-urlencoded: Other",
        "was: Other {} variants (Puppy | Bird) mapping {puppy: Puppy, bird: Bird}",
        "now: Other {} variants (Puppy) mapping {puppy: Puppy}",
      ]
    `);
    expectAsDirect(surface, narrow(await parse(direct(doc))));
  });
});

// ---------------------------------------------------------------------------
// The oracle: the alias document gives what the direct document gives
// ---------------------------------------------------------------------------

interface OracleRow {
  name: string;
  content: Doc;
  operation?: Doc;
  paths?: Doc;
  schemas?: Doc;
  /** A reference from `Dog` to this schema. */
  friend?: Doc;
  /** The models that refer to the alias in the document, and so follow it. */
  followers?: string[];
}

const ORACLE_ROWS: OracleRow[] = [
  { name: 'the JSON body', content: { [JSON_TYPE]: schemaRef('Alias') } },
  { name: 'the form body', content: { [FORM_TYPE]: schemaRef('Alias') } },
  {
    name: 'the alias in two media types',
    content: { [JSON_TYPE]: schemaRef('Alias'), [FORM_TYPE]: schemaRef('Alias') },
  },
  {
    name: 'the alias as JSON, the component as a form',
    content: { [JSON_TYPE]: schemaRef('Alias'), [FORM_TYPE]: schemaRef('U') },
  },
  {
    name: 'the component as JSON, the alias as a form',
    content: { [JSON_TYPE]: schemaRef('U'), [FORM_TYPE]: schemaRef('Alias') },
  },
  {
    name: 'the alias beside another union component',
    content: { [JSON_TYPE]: schemaRef('Alias'), [FORM_TYPE]: schemaRef('Other') },
  },
  {
    name: 'the alias beside a body that is not a union',
    content: { [JSON_TYPE]: schemaRef('Alias'), [FORM_TYPE]: schemaRef('Result') },
  },
  {
    name: 'an array of the alias beside the component',
    content: { [JSON_TYPE]: { type: 'array', items: schemaRef('Alias') }, [FORM_TYPE]: schemaRef('U') },
  },
  {
    name: 'a response that reads the component',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    operation: { responses: okResponse(schemaRef('U')) },
  },
  {
    name: 'a response that reads the alias',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    operation: { responses: okResponse(schemaRef('Alias')) },
  },
  {
    name: 'an error response that reads the alias',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    operation: {
      responses: {
        ...okResponse(schemaRef('Result')),
        400: { description: 'bad', content: { [JSON_TYPE]: { schema: schemaRef('Alias') } } },
      },
    },
  },
  {
    name: 'a parameter that reads the alias',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    operation: { parameters: [{ name: 'filter', in: 'query', schema: schemaRef('Alias') }] },
  },
  {
    name: 'a response header that reads the alias',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    operation: { responses: okResponse(schemaRef('Result'), { headers: { 'X-Pet': { schema: schemaRef('Alias') } } }) },
  },
  {
    name: 'a field of a returned model',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    operation: { responses: okResponse(schemaRef('Holder')) },
    schemas: { Holder: object({ pet: schemaRef('Alias') }) },
  },
  {
    name: 'a variant of a returned model',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    operation: { responses: okResponse(schemaRef('Outer')) },
    schemas: { Outer: oneOf('Alias', 'Bird') },
  },
  {
    name: 'a base of a returned model',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    operation: { responses: okResponse(schemaRef('Extended')) },
    schemas: { Extended: { allOf: [schemaRef('Alias'), object({ extra: STRING })] } },
  },
  {
    name: 'a second operation that carries the mark and sends the alias',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    paths: { '/pets/import': sender('importPet', schemaRef('Alias'), MARK) },
  },
  {
    name: 'a second operation that carries the mark and sends the component',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    paths: { '/pets/import': sender('importPet', schemaRef('U'), MARK) },
  },
  {
    name: 'a second operation kept through its variants that sends the component',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    paths: { '/pets/drafts': sender('draftPet', schemaRef('U')) },
  },
  {
    name: 'a second operation kept through its variants that sends the alias',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    paths: { '/pets/drafts': sender('draftPet', schemaRef('Alias')) },
  },
  {
    name: 'an operation that the surface drops and that returns the alias',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    paths: { '/pets/list': sender('listPets', schemaRef('Result'), { responses: okResponse(schemaRef('Alias')) }) },
  },
  {
    name: 'a field of the marked variant that refers to the alias',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    friend: schemaRef('Alias'),
    followers: ['Dog'],
  },
  {
    name: 'that field, and a response that reads the component',
    content: { [JSON_TYPE]: schemaRef('Alias') },
    friend: schemaRef('Alias'),
    followers: ['Dog'],
    operation: { responses: okResponse(schemaRef('U')) },
  },
];

const reversed = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).reverse());

/** `doc` with its paths, its components and the media types of each body in the other order. */
function swapped(doc: Doc): Doc {
  const copy = structuredClone(doc) as {
    paths: Record<string, Record<string, { requestBody?: { content: Doc } }>>;
    components: { schemas: Doc };
  };
  for (const item of Object.values(copy.paths)) {
    for (const operation of Object.values(item)) {
      if (operation.requestBody) operation.requestBody.content = reversed(operation.requestBody.content);
    }
  }
  copy.paths = reversed(copy.paths);
  copy.components.schemas = reversed(copy.components.schemas);
  return copy as unknown as Doc;
}

const splitFor = (name: string, targetVariant: string) => ({
  name,
  targetVariant,
  defaults: { [SECRET]: 'x', name: 'n' },
  inferFromClient: [SECRET, 'name'],
  exposedParams: ['name', SECRET],
  optionalParams: [SECRET],
});
const HINT: OperationHint = {
  split: [splitFor('create_dog', 'Dog'), splitFor('create_cat', 'Cat')],
  defaults: { [SECRET]: 's', name: 'n' },
  inferFromClient: [SECRET],
};
const HINTS: Record<string, OperationHint> = {
  'POST /pets': HINT,
  'POST /pets/drafts': HINT,
  'POST /pets/import': HINT,
};

describe.each(ONE_VERSION)('#g04: the alias document gives what the direct document gives, OpenAPI %s', (openapi) => {
  const docOf = (row: OracleRow, alias: Doc): Doc =>
    petsDoc({
      openapi,
      content: row.content,
      operation: row.operation,
      paths: row.paths,
      schemas: {
        ...(row.friend ? { Dog: animal('dog', MARK, { friend: row.friend }) } : {}),
        Alias: alias,
        ...row.schemas,
      },
    });

  describe.each([
    ['a $ref', (target: string) => schemaRef(target)],
    ['an allOf', (target: string) => ({ allOf: [schemaRef(target)], description: 'An alias.' })],
  ] as const)('the alias is %s', (_spelling, aliasOf) => {
    describe.each([
      ['without omitFields, without hints', undefined, {}],
      ['with omitFields', undefined, OMIT],
      ['with hints', HINTS, {}],
      ['with omitFields and hints', HINTS, OMIT],
    ] as const)('%s', (_run, hints, options) => {
      it.each(ORACLE_ROWS)('$name', async (row) => {
        const doc = docOf(row, aliasOf('U'));
        const own = ['Alias', ...(row.followers ?? [])];
        const surface = narrow(await parse(doc), hints, options);
        expectAsDirect(surface, narrow(await parse(direct(doc)), hints, options), own);
        // The order of the document does not change the surface.
        const other = narrow(await parse(swapped(doc)), hints, options);
        expect(bodiesByMediaType(other.spec)).toEqual(bodiesByMediaType(surface.spec));
        expect(modelsByName(other.spec)).toEqual(modelsByName(surface.spec));
        expect(other.operationHints).toEqual(surface.operationHints);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// The copies: a reader that reads the alias or the component as written
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g04: the alias and each other reader, OpenAPI %s', (openapi) => {
  const aliasDoc = (more: Partial<PetsDoc> = {}) =>
    petsDoc({
      openapi,
      content: { [JSON_TYPE]: schemaRef('Alias') },
      ...more,
      schemas: { Alias: schemaRef('U'), ...more.schemas },
    });

  it('a response that reads the component: the component gets a copy, and the alias refers to it', async () => {
    const input = await parse(aliasDoc({ operation: { responses: okResponse(schemaRef('U')) } }));
    // No other reader reads the alias, so it changes in place and keeps its name.
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Alias",
        "new: UPublicClient {} variants (Dog) mapping {dog: Dog}",
        "was: Alias {} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: Alias {} bases (UPublicClient) mapping {dog: Dog}",
      ]
    `);
  });

  it('a response that reads the alias: the alias and the component get a copy', async () => {
    const input = await parse(aliasDoc({ operation: { responses: okResponse(schemaRef('Alias')) } }));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: AliasPublicClient",
        "new: UPublicClient {} variants (Dog) mapping {dog: Dog}",
        "new: AliasPublicClient {} bases (UPublicClient) mapping {dog: Dog}",
      ]
    `);
  });

  it('an operation that carries the mark sends the alias with each variant', async () => {
    const input = await parse(aliasDoc({ paths: { '/pets/import': sender('importPet', schemaRef('Alias'), MARK) } }));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: AliasPublicClient",
        "POST /pets/import: application/json: Alias",
        "new: UPublicClient {} variants (Dog) mapping {dog: Dog}",
        "new: AliasPublicClient {} bases (UPublicClient) mapping {dog: Dog}",
      ]
    `);
  });

  it('with omitFields, the alias has three models as the component has: as written, each variant, the public variants', async () => {
    const input = await parse(
      aliasDoc({
        operation: { responses: okResponse(schemaRef('Alias')) },
        paths: { '/pets/import': sender('importPet', schemaRef('Alias'), MARK) },
      }),
    );
    const surface = narrow(input, undefined, OMIT);
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: AliasPublicClient",
        "POST /pets/import: application/json: AliasPublicClientAllVariants",
        "new: CatPublicClient {kind, name}",
        "new: DogPublicClient* {kind, name}",
        "new: UPublicClientAllVariants {} variants (DogPublicClient | CatPublicClient) mapping {dog: DogPublicClient, cat: CatPublicClient}",
        "new: UPublicClient {} variants (DogPublicClient) mapping {dog: DogPublicClient}",
        "new: AliasPublicClientAllVariants {} bases (UPublicClientAllVariants) mapping {dog: DogPublicClient, cat: CatPublicClient}",
        "new: AliasPublicClient {} bases (UPublicClient) mapping {dog: DogPublicClient}",
      ]
    `);
    // The response reads the alias as written, with `secret`. No body reaches a model with `secret`.
    for (const op of allOps(surface.spec)) {
      expect(reachedBy(surface.spec, op).filter((m) => m.fields.some((f) => f.name === SECRET))).toEqual([]);
    }
    expect(find(surface.spec, 'Dog').fields.map((f) => f.name)).toContain(SECRET);
  });

  it('a `split` hint targets the copy of the variant that the alias body reads', async () => {
    const input = await parse(aliasDoc({ operation: { responses: okResponse(schemaRef('Alias')) } }));
    const { operationHints } = narrow(input, { 'POST /pets': HINT }, OMIT);
    expect(operationHints).toMatchInlineSnapshot(`
      {
        "POST /pets": {
          "defaults": {
            "name": "n",
          },
          "inferFromClient": [],
          "split": [
            {
              "defaults": {
                "name": "n",
              },
              "exposedParams": [
                "name",
              ],
              "inferFromClient": [
                "name",
              ],
              "name": "create_dog",
              "optionalParams": [],
              "targetVariant": "DogPublicClient",
            },
          ],
        },
      }
    `);
  });

  it('a component of which each variant carries the mark: the alias body changes no model, and a second run does not stop', async () => {
    const schemas = { U: oneOf('Dog', 'Puppy') };
    const doc = aliasDoc({ operation: { responses: okResponse(schemaRef('U')) }, schemas });
    const input = await parse(doc);
    const surface = narrow(input);
    expect(surface.spec.models).toEqual(input.models);
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: Alias`]);
    // The direct document gets the copy of #811, with the content of the component. An alias
    // entry gets none: the alias and the component have the content that the body sends.
    const plainSurface = narrow(await parse(direct(doc)));
    expect(bodies(plainSurface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: UPublicClient`]);
    expect(find(plainSurface.spec, 'UPublicClient')).toEqual({ ...find(input, 'U'), name: 'UPublicClient' });
    expectAsDirect(surface, plainSurface);
  });

  it('one view for an entry that names the component and an entry that names its alias, when each variant carries the mark', async () => {
    const input = await parse(
      aliasDoc({
        content: { [JSON_TYPE]: schemaRef('U'), [FORM_TYPE]: schemaRef('Alias') },
        operation: { responses: okResponse(schemaRef('U')) },
        schemas: { U: oneOf('Dog', 'Puppy') },
      }),
    );
    // The entry that names the component follows the copy of #811. The alias keeps its name and its base.
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: UPublicClient; application/x-www-form-urlencoded: Alias",
        "new: UPublicClient {} variants (Dog | Puppy) mapping {dog: Dog, puppy: Puppy}",
      ]
    `);
  });

  it('stops when a copy needs a name that a model of the document has', async () => {
    const taken = object({ taken: STRING });
    const forAlias = await parse(
      aliasDoc({ operation: { responses: okResponse(schemaRef('Alias')) }, schemas: { AliasPublicClient: taken } }),
    );
    expect(() => toPublicClientSurface(forAlias, undefined)).toThrow(
      'public-client: Alias reaches a component that one operation sends with its public variants only, and another reader reads Alias as written, and would be copied as AliasPublicClient, but a model of that name already exists',
    );
    const forComponent = await parse(
      aliasDoc({ operation: { responses: okResponse(schemaRef('U')) }, schemas: { UPublicClient: taken } }),
    );
    expect(() => toPublicClientSurface(forComponent, undefined)).toThrow(
      'public-client: U is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as UPublicClient, but a model of that name already exists',
    );
    // The direct document stops in the same way. Without another reader, no copy needs the name.
    const inPlace = await parse(aliasDoc({ schemas: { AliasPublicClient: taken } }));
    expect(bodies(narrow(inPlace).spec)).toEqual([`POST /pets: ${JSON_TYPE}: Alias`]);
  });
});

// ---------------------------------------------------------------------------
// A deeper reference to the alias, and the alias as a variant
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g04: the alias at a deeper reference and as a variant, OpenAPI %s', (openapi) => {
  it('a field of a variant that refers to the alias reads the public variants only, when the body sends the component', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('U') },
        schemas: { Dog: animal('dog', MARK, { friend: schemaRef('Alias') }), Alias: schemaRef('U') },
      }),
    );
    // Before: the alias kept `cat: Cat` in its mapping, so the body reached `Cat` through `Dog.friend`.
    const surface = narrow(input);
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: U",
        "was: U {} variants (Dog | Cat) mapping {dog: Dog, cat: Cat}",
        "now: U {} variants (Dog) mapping {dog: Dog}",
        "was: Alias {} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: Alias {} bases (U) mapping {dog: Dog}",
      ]
    `);
    expect(reachedBy(surface.spec, opAt(surface.spec)).map((m) => m.name)).not.toContain('Cat');
  });

  it('an array of the alias beside a form body that sends the component', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: { type: 'array', items: schemaRef('Alias') }, [FORM_TYPE]: schemaRef('U') },
        schemas: { Alias: schemaRef('U') },
      }),
    );
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Alias[]; application/x-www-form-urlencoded: U",
        "was: U {} variants (Dog | Cat) mapping {dog: Dog, cat: Cat}",
        "now: U {} variants (Dog) mapping {dog: Dog}",
        "was: Alias {} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: Alias {} bases (U) mapping {dog: Dog}",
      ]
    `);
  });

  it('a variant that is an alias with the mark stays as written: the run does not read the marks of its variants', async () => {
    for (const body of [schemaRef('Outer'), oneOf('Alias', 'Bird')]) {
      const input = await parse(
        petsDoc({
          openapi,
          content: { [JSON_TYPE]: body },
          schemas: { Alias: { ...schemaRef('U'), ...MARK }, Outer: oneOf('Alias', 'Bird') },
        }),
      );
      const { spec } = narrow(input);
      expect(allOps(spec).map(keyOf)).toEqual(['POST /pets']);
      expect(find(spec, 'Alias')).toEqual(find(input, 'Alias'));
      expect(find(spec, 'U')).toEqual(find(input, 'U'));
    }
  });

  it('the mark is read from the model that the variant names: an alias does not get the mark of its component', async () => {
    const schemas = { U: { ...oneOf('Cat', 'Bird'), ...MARK }, Alias: schemaRef('U') };
    // The alias as a variant: `Alias` has no mark. To keep the variant, write the mark on the alias.
    const asVariant = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Alias', 'Bird') }, schemas }));
    expect(narrow(asVariant).spec.services).toEqual([]);
    // The component as a variant, with the mark on it, stays (#820).
    const asComponent = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('U', 'Bird') }, schemas }));
    expect(bodies(narrow(asComponent).spec)).toEqual([`POST /pets: ${JSON_TYPE}: (U)`]);
    // The alias as the body: the marks of the variants count, and no variant of `U` has one.
    const asBody = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Alias') }, schemas }));
    expect(narrow(asBody).spec.services).toEqual([]);
    const marked = { U: oneOf('Cat', 'Bird'), Alias: { ...schemaRef('U'), ...MARK } };
    const markedBody = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Alias') }, schemas: marked }));
    expect(narrow(markedBody).spec.services).toEqual([]);
  });

  it('a variant that is an alias with the mark, and the component in the other media type', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('Outer'), [FORM_TYPE]: schemaRef('U') },
        schemas: { Alias: { ...schemaRef('U'), ...MARK }, Outer: oneOf('Alias', 'Bird') },
      }),
    );
    // The form body sends `U`, so each reference of the operation to `U` reads `Dog` only: the alias too.
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Outer; application/x-www-form-urlencoded: U",
        "was: U {} variants (Dog | Cat) mapping {dog: Dog, cat: Cat}",
        "now: U {} variants (Dog) mapping {dog: Dog}",
        "was: Alias* {} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: Alias* {} bases (U) mapping {dog: Dog}",
        "was: Outer {} variants (Alias | Bird)",
        "now: Outer {} variants (Alias)",
      ]
    `);
  });

  it('a union that names its own alias as a variant ends', async () => {
    const schemas = { Loop: oneOf('Dog', 'W'), W: schemaRef('Loop') };
    const asAlias = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas }));
    expect(find(asAlias, 'W').bases).toEqual([{ kind: 'model', name: 'Loop' }]);
    expect(changes(asAlias, narrow(asAlias))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "was: Loop {} variants (Dog | W)",
        "now: Loop {} variants (Dog)",
      ]
    `);
    const asUnion = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Loop') }, schemas }));
    expect(changes(asUnion, narrow(asUnion))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: Loop",
        "was: Loop {} variants (Dog | W)",
        "now: Loop {} variants (Dog)",
      ]
    `);
    // With the mark on the alias, each variant stays.
    const marked = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('W') },
        schemas: { ...schemas, W: { ...schemaRef('Loop'), ...MARK } },
      }),
    );
    const surface = narrow(marked);
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: W`]);
    expect(surface.spec.models).toEqual(marked.models);
  });
});

// ---------------------------------------------------------------------------
// What the parser reads from the body: body groups and query parameters
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g04: the body groups and the query parameters of an alias body, OpenAPI %s', (openapi) => {
  const GROUPS = {
    'x-mutually-exclusive-body-groups': { pet: { optional: false, variants: { dog: ['breed'], cat: ['indoor'] } } },
    parameters: [
      { name: 'name', in: 'query', schema: STRING },
      { name: 'breed', in: 'query', schema: STRING },
    ],
  };
  const pet = (kind: string, field: Doc, extra: Doc = {}) =>
    object({ kind: { type: 'string', enum: [kind] }, name: STRING, ...field }, { required: ['kind'], ...extra });
  const schemas = {
    Hound: pet('hound', { breed: STRING }, MARK),
    Tabby: pet('tabby', { indoor: { type: 'boolean' } }),
    G: oneOf('Hound', 'Tabby'),
    Alias: schemaRef('G'),
  };
  const groupsOf = (o: Operation): string[] =>
    (o.parameterGroups ?? []).flatMap((g) =>
      g.variants.map((v) => `${g.name}.${v.name}: ${v.parameters.map((p) => `${p.name}: ${show(p.type)}`).join(', ')}`),
    );
  const params = (o: Operation): string =>
    `query [${o.queryParams.map((p) => p.name).join(', ')}] owned by the body [${(o.bodyOwnedQueryParams ?? []).map((p) => p.name).join(', ')}]`;

  it('the groups follow the narrowed body, as they do for the component', async () => {
    const doc = petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Alias') }, operation: GROUPS, schemas });
    const input = await parse(doc);
    expect(groupsOf(opAt(input))).toEqual(['pet.dog: breed: string', 'pet.cat: indoor: boolean']);
    const surface = narrow(input);
    expect(groupsOf(opAt(surface.spec))).toEqual(['pet.dog: breed: string']);
    // Since follow-up G30 the narrowed body gets the parameter `breed`: only `Dog` declares it.
    // Before, it stayed in `queryParams`: `query [breed] owned by the body [name]`.
    expect(params(opAt(surface.spec))).toBe('query [] owned by the body [name, breed]');
    expectAsDirect(surface, narrow(await parse(direct(doc, { Alias: 'G' }))));
  });

  it('the parser types the members of a body group of an alias body as it does for the component (#827)', async () => {
    // `declaredBodyField` reads the alias by the variants of its component (`unionComponentOf`).
    // Without that, each member of an alias body has the type `string`, with a warning.
    const typed = { ...schemas, Hound: pet('hound', { breed: { type: 'integer' } }, MARK) };
    const doc = petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Alias') }, operation: GROUPS, schemas: typed });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const input = await parseSpec(await writeDoc(doc));
      const plainInput = await parseSpec(await writeDoc(direct(doc, { Alias: 'G' })));
      expect(groupsOf(opAt(input))).toEqual(['pet.dog: breed: integer', 'pet.cat: indoor: boolean']);
      expect(opAt(input).parameterGroups).toEqual(opAt(plainInput).parameterGroups);
      const aboutGroups = warn.mock.calls
        .flat()
        .filter((line) => String(line).includes('x-mutually-exclusive-body-groups'));
      expect(aboutGroups).toEqual([]);
      // The surface keeps the member with the type of the variant that stays, as for the component.
      const surface = narrow(input);
      expect(groupsOf(opAt(surface.spec))).toEqual(['pet.dog: breed: integer']);
      expectAsDirect(surface, narrow(plainInput));
    } finally {
      warn.mockRestore();
    }
  });

  it('a variant that is an alias with the mark has the fields of each variant of its component', async () => {
    // Before: the run read the alias by its own fields, and it has none. The group then left.
    const asAlias = petsDoc({
      openapi,
      content: { [JSON_TYPE]: oneOf('Alias', 'Bird') },
      operation: GROUPS,
      schemas: { ...schemas, Alias: { ...schemaRef('G'), ...MARK } },
    });
    const asComponent = petsDoc({
      openapi,
      content: { [JSON_TYPE]: oneOf('G', 'Bird') },
      operation: GROUPS,
      schemas: { ...schemas, G: { ...oneOf('Hound', 'Tabby'), ...MARK } },
    });
    for (const doc of [asAlias, asComponent]) {
      const { spec } = narrow(await parse(doc));
      expect(groupsOf(opAt(spec))).toEqual(['pet.dog: breed: string', 'pet.cat: indoor: boolean']);
      expect(params(opAt(spec))).toBe('query [breed] owned by the body [name]');
    }
  });

  it('a query parameter that a dropped JSON body owned stays with a form body that is the alias', async () => {
    const operation = {
      parameters: [
        { name: 'name', in: 'query', schema: STRING },
        { name: 'kind', in: 'query', schema: STRING },
      ],
    };
    const doc = petsDoc({
      openapi,
      content: { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: schemaRef('Alias') },
      operation,
      schemas: { Alias: schemaRef('U') },
    });
    const input = await parse(doc);
    expect(params(opAt(input))).toBe('query [] owned by the body [name, kind]');
    const surface = narrow(input);
    // Each variant of the alias body has the two fields, so no parameter goes back to the URL.
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${FORM_TYPE}: Alias`]);
    expect(params(opAt(surface.spec))).toBe('query [] owned by the body [name, kind]');
    expectAsDirect(surface, narrow(await parse(direct(doc))));
  });
});

// ---------------------------------------------------------------------------
// The models that are not an alias
// ---------------------------------------------------------------------------

interface NotAliasRow {
  name: string;
  /** The component `W` that the body refers to, and more components. */
  schemas: Doc;
  /** `W` as the parser gives it. */
  model: string;
  /** The body that refers to `W`, when it is not `W` alone. */
  body?: string;
}

/**
 * A component that adds a property or a second base to the union component. The parser gives
 * `W` the component among its bases, so the run reads the body as that union (follow-up G33):
 * these three rows were `not a union` rows. `surface` is `W` after the run.
 */
const EXTENDS_ROWS: (NotAliasRow & { surface: string })[] = [
  {
    name: 'an allOf of the component and an object',
    schemas: { W: { allOf: [schemaRef('U'), object({ extra: STRING })] } },
    model: 'W {extra} bases (U) mapping {dog: Dog, cat: Cat}',
    surface: 'W {extra} bases (U) mapping {dog: Dog}',
  },
  {
    name: 'an allOf of the component with properties beside it',
    schemas: { W: { allOf: [schemaRef('U')], properties: { extra: STRING } } },
    model: 'W {extra} bases (U) mapping {dog: Dog, cat: Cat}',
    surface: 'W {extra} bases (U) mapping {dog: Dog}',
  },
  {
    name: 'an allOf of a base and the component',
    schemas: { Base: object({ id: STRING }), W: { allOf: [schemaRef('Base'), schemaRef('U')] } },
    model: 'W {id} bases (Base, U) mapping {dog: Dog, cat: Cat}',
    surface: 'W {id} bases (Base, U) mapping {dog: Dog}',
  },
];

const NOT_ALIAS_ROWS: NotAliasRow[] = [
  {
    name: 'an alias of an object component',
    schemas: { W: schemaRef('Dog') },
    model: 'W {kind, name, secret} bases (Dog)',
  },
  {
    name: 'an allOf of two union components',
    schemas: { W: { allOf: [schemaRef('U'), schemaRef('Other')] } },
    model: 'W {} bases (U, Other) mapping {puppy: Puppy, bird: Bird}',
  },
  {
    // The parser gives no base for a union component with no variant.
    // #g25: this row had `Nothing: { oneOf: [] }`. An empty `oneOf` is `unknown` now and no union,
    // so its alias is `unknown` too and is no model (`#g25: an alias of a component with an empty
    // list` in `public-client-empty-composition.test.ts`). A `oneOf` of one `null` variant is a
    // union with no variant, as before. Each `$ref` to it can be `null`.
    name: 'an alias of a union component with no variant',
    schemas: { Nothing: { oneOf: [{ type: 'null' }] }, W: schemaRef('Nothing') },
    model: 'W {}',
    body: 'W | null',
  },
  {
    // The limit: `kind` is required in `Dog` and optional in the alias, so the parser removes the base.
    name: 'an alias to which the parser gives no base: a variant requires a property, and the union has a string variant',
    schemas: { S: oneOf(STRING, 'Dog'), W: schemaRef('S') },
    model: 'W {kind, name, secret}',
  },
  {
    // The limit: the two variants require `id`, and no property tells them apart.
    name: 'an alias to which the parser gives no base: two variants require one property',
    schemas: {
      A: object({ a: STRING, id: STRING }, { required: ['id'], ...MARK }),
      B: object({ b: STRING, id: STRING }, { required: ['id'] }),
      N: oneOf('A', 'B'),
      W: schemaRef('N'),
    },
    model: 'W {a, id, b}',
  },
  {
    // The limit: the `discriminator` keyword has no `mapping`, and no variant pins the property.
    name: 'an alias to which the parser gives no base: a discriminator keyword without a mapping, and a required property',
    schemas: {
      A: object({ type: STRING, a: STRING }, { required: ['type'], ...MARK }),
      B: object({ type: STRING, b: STRING }, { required: ['type'] }),
      K: { ...oneOf('A', 'B'), discriminator: { propertyName: 'type' } },
      W: schemaRef('K'),
    },
    model: 'W {type, a, b}',
  },
];

describe.each(VERSIONS)('#g04: a model that is not an alias of a union component stays, OpenAPI %s', (openapi) => {
  it.each(NOT_ALIAS_ROWS)('not a union: $name', async (row) => {
    const alone = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: row.schemas }));
    expect(modelLine(find(alone, 'W'))).toBe(row.model);
    expect(narrow(alone).spec.services).toEqual([]);
    // Beside a body that keeps the operation, this body stays as written, and no model but `Other` changes.
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Other') },
        schemas: row.schemas,
      }),
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: ${row.body ?? 'W'}; ${FORM_TYPE}: Other`]);
    const lessOther = (models: Model[]) => models.filter((m) => m.name !== 'Other');
    expect(lessOther(spec.models)).toEqual(lessOther(input.models));
    expect(modelLine(find(spec, 'Other'))).toBe('Other {} variants (Puppy) mapping {puppy: Puppy}');
  });

  it.each(EXTENDS_ROWS)('a union: $name', async (row) => {
    // The marked variant of `U` keeps the operation, alone and beside a body with another component.
    for (const beside of [{}, { [FORM_TYPE]: schemaRef('Other') }]) {
      const input = await parse(
        petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W'), ...beside }, schemas: row.schemas }),
      );
      expect(modelLine(find(input, 'W'))).toBe(row.model);
      const { spec } = narrow(input);
      expect(show(opAt(spec).requestBody)).toBe('W');
      // `W` and its component lose the unmarked variant. `W` keeps what it adds to the union.
      expect(modelLine(find(spec, 'W'))).toBe(row.surface);
      expect(modelLine(find(spec, 'U'))).toBe('U {} variants (Dog) mapping {dog: Dog}');
      const narrowed = new Set(['W', 'U', 'Other']);
      expect(spec.models.filter((m) => !narrowed.has(m.name))).toEqual(
        input.models.filter((m) => !narrowed.has(m.name)),
      );
    }
  });

  it('an alias of a type list of OAS 3.1 is a union of the alias and the other type: the mark of the component is not on the alias', async () => {
    if (openapi !== '3.1.0') return;
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('W') },
        schemas: { L: { type: ['object', 'string'], properties: { a: STRING }, ...MARK }, W: schemaRef('L') },
      }),
    );
    expect(show(opAt(input).requestBody)).toBe('(W | string)');
    expect(narrow(input).spec.services).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// An IR that the parser does not give
// ---------------------------------------------------------------------------

describe('#g04: an IR built by hand', () => {
  const ref = (name: string): TypeRef => ({ kind: 'model', name });
  const model = (name: string, more: Partial<Model> = {}): Model => ({ name, fields: [], ...more });
  const specWith = (models: Model[], body: TypeRef): ApiSpec =>
    ({
      name: 'Hand',
      version: '1.0.0',
      baseUrl: '',
      services: [
        {
          name: 'Pets',
          operations: [
            {
              name: 'createPet',
              httpMethod: 'post',
              path: '/pets',
              pathParams: [],
              queryParams: [],
              headerParams: [],
              requestBody: body,
              requestBodyContents: [{ contentType: JSON_TYPE, type: body }],
              response: { kind: 'primitive', type: 'unknown' },
              errors: [],
              injectIdempotencyKey: false,
            },
          ],
        },
      ],
      models,
      enums: [],
    }) as unknown as ApiSpec;
  const dog = model('Dog', { extensions: MARK });
  const cat = model('Cat');
  const union = model('U', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });

  it('aliases that name each other are no union: the walk ends', () => {
    const spec = specWith([dog, cat, model('A', { bases: [ref('B')] }), model('B', { bases: [ref('A')] })], ref('A'));
    expect(narrow(spec).spec.services).toEqual([]);
    const self = specWith([dog, cat, model('A', { bases: [ref('A')] })], ref('A'));
    expect(narrow(self).spec.services).toEqual([]);
  });

  it('an alias of a model that the IR does not have is no union', () => {
    const spec = specWith([dog, cat, model('A', { bases: [ref('Missing')] })], ref('A'));
    expect(narrow(spec).spec.services).toEqual([]);
  });

  it('an alias under a nullable base, and a chain of five aliases, are read to the component', () => {
    const chain = ['A1', 'A2', 'A3', 'A4', 'A5'].map((name, index, names) =>
      model(name, {
        bases: [index === names.length - 1 ? { kind: 'nullable', inner: ref('U') } : ref(names[index + 1])],
      }),
    );
    const spec = specWith([dog, cat, union, ...chain], ref('A1'));
    const surface = narrow(spec);
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: A1`]);
    expect(find(surface.spec, 'U').variants).toEqual([ref('Dog')]);
  });

  it('a model with a field of its own leads to the union too, and so does a model with a field of a variant (#g33)', () => {
    const field = (name: string) => ({ name, type: { kind: 'primitive', type: 'string' } as TypeRef, required: false });
    const barking = model('Dog', { extensions: MARK, fields: [field('bark')] });
    const own = specWith([barking, cat, union, model('A', { bases: [ref('U')], fields: [field('extra')] })], ref('A'));
    // Follow-up G33: `A` adds `extra` to the union. The body is the union, and `A` keeps the field.
    const kept = narrow(own);
    expect(bodies(kept.spec)).toEqual([`POST /pets: ${JSON_TYPE}: A`]);
    expect(modelLine(find(kept.spec, 'A'))).toBe('A {extra} bases (U)');
    expect(find(kept.spec, 'U').variants).toEqual([ref('Dog')]);
    const flat = specWith(
      [
        barking,
        model('Cat', { fields: [field('purr')] }),
        union,
        model('A', { bases: [ref('U')], fields: [field('bark'), field('purr')] }),
      ],
      ref('A'),
    );
    const surface = narrow(flat);
    // The field of the variant that left leaves the alias.
    expect(modelLine(find(surface.spec, 'A'))).toBe('A {bark} bases (U)');
  });

  it('an alias with a mapping entry that its component does not have keeps that entry', () => {
    const alias = model('A', {
      bases: [ref('U')],
      discriminator: { property: 'kind', mapping: { dog: 'Dog', cat: 'Cat', other: 'Else' } },
    });
    const spec = specWith([dog, cat, model('Else'), union, alias], ref('A'));
    const surface = narrow(spec);
    // The alias loses what the component loses: the entry of `Cat`.
    expect(modelLine(find(surface.spec, 'A'))).toBe('A {} bases (U) mapping {dog: Dog, other: Else}');
  });
});
