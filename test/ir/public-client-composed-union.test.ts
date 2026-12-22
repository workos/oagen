import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { isPublicClient, toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { ownFieldsOf, unionBehind, unionComponentOf } from '../../src/ir/union-component.js';
import { resolveCommand } from '../../src/cli/resolve.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';

/**
 * Follow-up G33 of PR #820 (follow-up F12 of #814, issue #810) and of PR #837 (follow-up G04): a
 * union that the parser reads as an object model was never narrowed.
 *
 * A component can compose a union with other members: `allOf: [{ $ref: Base }, { oneOf: [...] }]`,
 * `properties` beside the `oneOf`, a `oneOf` beside an `allOf`. The parser gives an object model
 * for it. When the parser finds a discriminator mapping for the union, the model has that
 * mapping and no `variants`: the mapping alone names the variants. The run asked each body for a
 * `union` type, for a model with `variants`, or for an alias of one. So a marked variant kept
 * nothing through such a body, and beside a body that kept the operation the mapping still named
 * the unmarked variants.
 *
 * Now the run reads two more models as a union:
 *
 * - an object model with a discriminator mapping: its variants are the models that the mapping
 *   names;
 * - a model that leads to a union through its bases, with a property or a base of its own.
 *
 * These tests pin:
 *
 * - The oracle: the body on the surface is the body that the parser gives for the document by
 *   hand, which is the same document with the unmarked variants deleted from the union.
 * - The models that the IR does not link to their variants stay as they were.
 * - A variant that extends its own union is one variant, and not the union.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
type Keyword = 'oneOf' | 'anyOf';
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-g33-'));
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
const union = (keyword: Keyword, ...variants: (string | Doc)[]) => ({
  [keyword]: variants.map((v) => (typeof v === 'string' ? schemaRef(v) : v)),
});
const oneOf = (...variants: (string | Doc)[]) => union('oneOf', ...variants);
const object = (properties: Doc, extra: Doc = {}) => ({ type: 'object', properties, ...extra });
const okResponse = (schema: unknown, extra: Doc = {}) => ({
  200: { description: 'ok', content: { [JSON_TYPE]: { schema } }, ...extra },
});
const bodyOf = (content: Doc) => ({
  content: Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }])),
});
/** An object that pins `kind` to one value, so the parser finds a discriminator mapping for a union of such objects. */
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
 * A document with one operation, `POST /pets` (`createPet`), that carries no mark. `Dog`, `Puppy`
 * and `Code` carry `x-public-client: true`; `Cat`, `Bird` and `Password` do not. The four
 * animals pin `kind`, so the parser finds a mapping for a union of them. `Password` and `Code`
 * pin nothing, so the parser finds none for `oneOf [Password, Code]`. `Other` is
 * `oneOf [Puppy, Bird]`.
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
        Cat: animal('cat', {}, { indoor: { type: 'boolean' } }),
        Dog: animal('dog', MARK, { breed: STRING }),
        Puppy: animal('puppy', MARK),
        Password: object({ password: STRING, client_id: STRING }),
        Code: object({ code: STRING, client_id: STRING }, MARK),
        Base: object({ id: STRING }),
        Result: object({ ok: { type: 'boolean' } }),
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

const reversed = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).reverse());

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

const groupsOf = (op: Operation): string[] =>
  (op.parameterGroups ?? []).flatMap((g) =>
    g.variants.map((v) => `${g.name}.${v.name}: ${v.parameters.map((p) => `${p.name}: ${show(p.type)}`).join(', ')}`),
  );
const params = (op: Operation): string =>
  `query [${op.queryParams.map((p) => p.name).join(', ')}] owned by the body [${(op.bodyOwnedQueryParams ?? []).map((p) => p.name).join(', ')}]`;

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
// The spellings and the unions
// ---------------------------------------------------------------------------

/** How component `W` composes the union schema `u`. Some spellings need a second component. */
const SPELLINGS: Record<string, (u: Doc) => Doc> = {
  'an allOf of a base and the union': (u) => ({ W: { allOf: [schemaRef('Base'), u] } }),
  'an allOf of the union and a base': (u) => ({ W: { allOf: [u, schemaRef('Base')] } }),
  'an allOf of the union and an object': (u) => ({ W: { allOf: [u, object({ extra: STRING })] } }),
  'an allOf of the union only': (u) => ({ W: { allOf: [u] } }),
  'properties beside the keyword': (u) => ({ W: { ...object({ extra: STRING }), ...u } }),
  'the keyword beside an allOf': (u) => ({ W: { ...u, allOf: [schemaRef('Base')] } }),
  'an allOf of a union component and an object': (u) => ({
    U: u,
    W: { allOf: [schemaRef('U'), object({ extra: STRING })] },
  }),
  'an allOf of a union component, with properties beside it': (u) => ({
    U: u,
    W: { allOf: [schemaRef('U')], properties: { extra: STRING } },
  }),
  'an allOf of a base and a union component': (u) => ({ U: u, W: { allOf: [schemaRef('Base'), schemaRef('U')] } }),
  'an alias of a component that composes the union': (u) => ({
    Composed: { allOf: [schemaRef('Base'), u] },
    W: schemaRef('Composed'),
  }),
  'a component that extends a component that composes the union': (u) => ({
    Composed: { allOf: [schemaRef('Base'), u] },
    W: { allOf: [schemaRef('Composed'), object({ more: STRING })] },
  }),
};
/** The spellings in which the union is a component of its own: `W` leads to it through `Model.bases`. */
const WITH_UNION_COMPONENT = Object.keys(SPELLINGS).filter((name) => name.includes('a union component'));
/** The spellings in which `W` or `Composed` writes the union itself. */
const WITH_INLINE_UNION = Object.keys(SPELLINGS).filter((name) => !WITH_UNION_COMPONENT.includes(name));

const mappingOf = (targets: Record<string, string>) =>
  Object.fromEntries(Object.entries(targets).map(([value, name]) => [value, schemaRef(name).$ref]));
/** An inline variant that pins `kind`. */
const pinned = (kind: string, more: Doc, extra: Doc = {}) =>
  object({ kind: { type: 'string', enum: [kind] }, ...more }, { required: ['kind'], ...extra });

interface UnionRow {
  name: string;
  /** The union as the document writes it, and by hand: the unmarked variants deleted. */
  full: (openapi: string) => Doc;
  byHand: (openapi: string) => Doc;
  /** The mapping that the model of the body has after the run. */
  mapping: Record<string, string>;
}

/** The unions for which the parser finds a discriminator mapping. `W` names the model of an inline variant. */
const MAPPED_UNIONS: UnionRow[] = [
  { name: 'a oneOf', full: () => oneOf('Dog', 'Cat'), byHand: () => oneOf('Dog'), mapping: { dog: 'Dog' } },
  {
    name: 'an anyOf',
    full: () => union('anyOf', 'Dog', 'Cat'),
    byHand: () => union('anyOf', 'Dog'),
    mapping: { dog: 'Dog' },
  },
  {
    name: 'three variants, two with the mark',
    full: () => oneOf('Dog', 'Cat', 'Puppy'),
    byHand: () => oneOf('Dog', 'Puppy'),
    mapping: { dog: 'Dog', puppy: 'Puppy' },
  },
  {
    name: 'each variant with the mark',
    full: () => oneOf('Dog', 'Puppy'),
    byHand: () => oneOf('Dog', 'Puppy'),
    mapping: { dog: 'Dog', puppy: 'Puppy' },
  },
  {
    name: 'a discriminator keyword without a mapping',
    full: () => ({ ...oneOf('Dog', 'Cat'), discriminator: { propertyName: 'kind' } }),
    byHand: () => ({ ...oneOf('Dog'), discriminator: { propertyName: 'kind' } }),
    mapping: { dog: 'Dog' },
  },
  {
    // The mapping has two entries for `Dog`, and one for a model that is no variant.
    name: 'a discriminator keyword with a mapping',
    full: () => ({
      ...oneOf('Dog', 'Cat'),
      discriminator: {
        propertyName: 'name',
        mapping: mappingOf({ dog: 'Dog', hound: 'Dog', cat: 'Cat', bird: 'Bird' }),
      },
    }),
    byHand: () => ({
      ...oneOf('Dog'),
      discriminator: { propertyName: 'name', mapping: mappingOf({ dog: 'Dog', hound: 'Dog' }) },
    }),
    mapping: { dog: 'Dog', hound: 'Dog' },
  },
];

// ---------------------------------------------------------------------------
// The documents of the follow-up
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g33: the documents of the follow-up, OpenAPI %s', (openapi) => {
  const composed = { W: { allOf: [schemaRef('Base'), oneOf('Dog', 'Cat')] } };

  it('an allOf of a base and a union: the marked variant keeps POST /pets', async () => {
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: composed }));
    // The parser gives an object model: no variants, and the mapping alone names them.
    expect(modelLine(find(input, 'W'))).toBe('W {id} bases (Base) mapping {dog: Dog, cat: Cat}');
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "was: W {id} bases (Base) mapping {dog: Dog, cat: Cat}",
        "now: W {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
  });

  it('beside a form body that keeps the operation, the mapping names the marked variant only', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Other') },
        schemas: composed,
      }),
    );
    // Before: `W` stayed with `mapping {dog: Dog, cat: Cat}`, so the body reached `Cat`.
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W; application/x-www-form-urlencoded: Other",
        "was: Other {} variants (Puppy | Bird) mapping {puppy: Puppy, bird: Bird}",
        "now: Other {} variants (Puppy) mapping {puppy: Puppy}",
        "was: W {id} bases (Base) mapping {dog: Dog, cat: Cat}",
        "now: W {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
  });

  it('properties beside the oneOf of a component', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('P'), [FORM_TYPE]: schemaRef('Other') },
        schemas: { P: { ...object({ extra: STRING }), ...oneOf('Dog', 'Cat') } },
      }),
    );
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: P; application/x-www-form-urlencoded: Other",
        "was: Other {} variants (Puppy | Bird) mapping {puppy: Puppy, bird: Bird}",
        "now: Other {} variants (Puppy) mapping {puppy: Puppy}",
        "was: P {extra} mapping {dog: Dog, cat: Cat}",
        "now: P {extra} mapping {dog: Dog}",
      ]
    `);
  });

  it('a body of which no variant carries the mark keeps no operation, and is dropped beside a body that keeps one', async () => {
    const schemas = { W: { allOf: [schemaRef('Base'), oneOf('Cat', 'Bird')] } };
    const alone = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas }));
    expect(narrow(alone).spec.services).toEqual([]);
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Other') }, schemas }),
    );
    const surface = narrow(input);
    // Before: the JSON body stayed as written. `requestBody` is now read from the form body.
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/x-www-form-urlencoded: Other",
        "was: Other {} variants (Puppy | Bird) mapping {puppy: Puppy, bird: Bird}",
        "now: Other {} variants (Puppy) mapping {puppy: Puppy}",
      ]
    `);
    expect(opAt(surface.spec).requestBodyContentType).toBe(FORM_TYPE);
    // The run does not narrow the model of a body that it drops.
    expect(find(surface.spec, 'W')).toEqual(find(input, 'W'));
  });

  it('a body of which each variant carries the mark stays as written', async () => {
    const schemas = { W: { allOf: [schemaRef('Base'), oneOf('Dog', 'Puppy')] } };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas }));
    const surface = narrow(input);
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: W`]);
    expect(surface.spec.models).toEqual(input.models);
  });

  it('the body under a nullable wrapper', async () => {
    const schema = openapi === '3.0.3' ? { ...oneOf('W'), nullable: true } : oneOf('W', NULL);
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schema }, schemas: composed }));
    expect(show(opAt(input).requestBody)).toBe('W | null');
    const surface = narrow(input);
    expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: W | null`]);
    expect(modelLine(find(surface.spec, 'W'))).toBe('W {id} bases (Base) mapping {dog: Dog}');
  });

  it('`oagen resolve --public-client` lists the operation', async () => {
    const file = await writeDoc(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: composed }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await resolveCommand({ spec: file, format: 'json', publicClient: true });
      const rows = JSON.parse(String(log.mock.calls[0][0])) as { method: string; path: string }[];
      expect(rows.map((row) => `${row.method} ${row.path}`)).toEqual(['POST /pets']);
    } finally {
      log.mockRestore();
    }
  });

  it('an emitter gets the operation, the model and Dog, and no model of the variant that left', async () => {
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: composed }));
    expect(await writtenBy(input)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "model Base {id}",
        "model Dog* {kind, name, secret, breed}",
        "model Result {ok}",
        "model W {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
    // With `publicClientOmitFields`, no model that the emitter gets for the body has the field.
    expect(await writtenBy(input, { publicClientOmitFields: [SECRET] })).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "model Base {id}",
        "model Dog* {kind, name, breed}",
        "model Result {ok}",
        "model W {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
  });
});

// ---------------------------------------------------------------------------
// The oracle: the document by hand
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g33: the body of the surface is the body of the document by hand, OpenAPI %s', (openapi) => {
  /** The models of `spec` that the body `W` is made of: `W`, and the component that it leads to. */
  const bodyModels = (spec: ApiSpec): Model[] =>
    ['W', 'U', 'Composed'].flatMap((name) => spec.models.filter((m) => m.name === name));

  describe.each(Object.keys(SPELLINGS))('%s', (spelling) => {
    it.each(MAPPED_UNIONS)('$name', async (row) => {
      const docOf = (u: Doc, content: Doc) => petsDoc({ openapi, content, schemas: SPELLINGS[spelling](u) });
      for (const beside of [{}, { [FORM_TYPE]: schemaRef('Other') }]) {
        const content = { [JSON_TYPE]: schemaRef('W'), ...beside };
        const input = await parse(docOf(row.full(openapi), content));
        const byHand = await parse(docOf(row.byHand(openapi), content));
        const { spec } = narrow(input);
        // The marked variants keep the operation, and the body keeps its reference.
        expect(show(opAt(spec).requestBody)).toBe('W');
        expect(opAt(spec)).toEqual(opAt(narrow(byHand).spec));
        // The models of the body are those of the document by hand: fields, bases and mapping.
        for (const model of bodyModels(spec)) {
          const hand = find(byHand, model.name);
          // The parser finds no mapping for a union component with one variant. The run keeps
          // the entries of the full mapping that name a variant that stays (#820).
          if (model.variants)
            expect({ ...model, discriminator: undefined }).toEqual({ ...hand, discriminator: undefined });
          else expect(model).toEqual(hand);
        }
        // The model that has the mapping names the marked variants only.
        const mapped = bodyModels(spec).filter((m) => m.discriminator && !m.variants);
        expect(mapped.length).toBeGreaterThan(0);
        for (const model of mapped) expect(model.discriminator?.mapping).toEqual(row.mapping);
        // No other model changes, but `Other` beside it.
        const narrowed = new Set(['W', 'U', 'Composed', 'Other']);
        expect(spec.models.filter((m) => !narrowed.has(m.name))).toEqual(
          input.models.filter((m) => !narrowed.has(m.name)),
        );
        // The body reaches no variant without the mark, and the document by hand has no variant to remove.
        const reached = reachedBy(spec, opAt(spec)).map((m) => m.name);
        expect(reached).not.toContain('Cat');
        expect(reached).not.toContain('Bird');
        expect(narrow(byHand).spec.models.filter((m) => m.name !== 'Other')).toEqual(
          byHand.models.filter((m) => m.name !== 'Other'),
        );
      }
    });
  });

  it.each(WITH_INLINE_UNION)('inline variants that pin a property, %s', async (spelling) => {
    const full = oneOf(pinned('pw', { password: STRING }), pinned('code', { code: STRING }, MARK));
    const hand = oneOf(pinned('code', { code: STRING }, MARK));
    const docOf = (u: Doc) =>
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: SPELLINGS[spelling](u) });
    const input = await parse(docOf(full));
    const byHand = await parse(docOf(hand));
    const { spec } = narrow(input);
    // The parser gives each inline variant a model, and the model of the marked variant has the mark.
    for (const model of bodyModels(spec)) expect(model).toEqual(find(byHand, model.name));
    const mapped = bodyModels(spec).find((m) => m.discriminator)!;
    const [target] = Object.values(mapped.discriminator!.mapping);
    expect(Object.keys(mapped.discriminator!.mapping)).toEqual(['code']);
    expect(isPublicClient(find(spec, target))).toBe(true);
  });

  it('an alias of a union of inline variants that pin a property is a union through its own mapping', async () => {
    // The parser gives this alias no base. It gives the alias a mapping, and a model for each variant.
    const docOf = (u: Doc) =>
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: { U: u, W: schemaRef('U') } });
    const input = await parse(docOf(oneOf(pinned('pw', { password: STRING }), pinned('code', { code: STRING }, MARK))));
    const byHand = await parse(docOf(oneOf(pinned('code', { code: STRING }, MARK))));
    const alias = find(input, 'W');
    expect(alias.bases).toBeUndefined();
    expect(Object.keys(alias.discriminator?.mapping ?? {})).toEqual(['pw', 'code']);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: W`]);
    expect(Object.keys(find(spec, 'W').discriminator?.mapping ?? {})).toEqual(['code']);
    expect(find(spec, 'W')).toEqual(find(byHand, 'W'));
  });

  it('a component that extends the model keeps a property with the name of a property of the variant that left', async () => {
    // `Cat` declares `indoor`, and `W` declares it too. `Composed` has the mapping, so no model has a field of a variant.
    const docOf = (u: Doc) =>
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('W') },
        schemas: {
          Composed: { allOf: [schemaRef('Base'), u] },
          W: { allOf: [schemaRef('Composed'), object({ indoor: { type: 'boolean' } })] },
        },
      });
    const input = await parse(docOf(oneOf('Dog', 'Cat')));
    const byHand = await parse(docOf(oneOf('Dog')));
    const { spec } = narrow(input);
    expect(find(spec, 'W').fields.map((f) => f.name)).toContain('indoor');
    expect(find(spec, 'W')).toEqual(find(byHand, 'W'));
    expect(find(spec, 'Composed')).toEqual(find(byHand, 'Composed'));
  });

  it('a nullable union: the mapping of the surface, where the parser reads one variant beside null as that variant', async () => {
    const nullable = (...variants: string[]) =>
      openapi === '3.0.3' ? { ...oneOf(...variants), nullable: true } : oneOf(...variants, NULL);
    const docOf = (u: Doc) =>
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: { W: { allOf: [schemaRef('Base'), u] } } });
    const input = await parse(docOf(nullable('Dog', 'Cat')));
    const { spec } = narrow(input);
    expect(modelLine(find(spec, 'W'))).toBe('W {id} bases (Base) mapping {dog: Dog}');
    // By hand, the union is one variant beside `null`, and the parser gives `W` that variant as a base.
    const byHand = await parse(docOf(nullable('Dog')));
    expect(modelLine(find(byHand, 'W'))).toMatchInlineSnapshot(`"W {id, kind, name, secret, breed} bases (Base, Dog)"`);
  });
});

// ---------------------------------------------------------------------------
// A union component among the bases, without a discriminator mapping
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g33: a model that adds to a union component without a mapping, OpenAPI %s', (openapi) => {
  const U = { U: oneOf('Password', 'Code') };

  it.each(WITH_UNION_COMPONENT)('%s: the fields of the variant that left leave', async (spelling) => {
    const docOf = (u: Doc) =>
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: SPELLINGS[spelling](u) });
    const input = await parse(docOf(oneOf('Password', 'Code')));
    const byHand = await parse(docOf(oneOf('Code')));
    // The parser gives `W` the properties of each variant as optional fields, and `U` as a base.
    const full = find(input, 'W');
    expect(full.discriminator).toBeUndefined();
    expect(full.fields.map((f) => f.name)).toEqual(expect.arrayContaining(['password', 'client_id', 'code']));
    const { spec } = narrow(input);
    expect(show(opAt(spec).requestBody)).toBe('W');
    expect(modelLine(find(spec, 'U'))).toBe('U {} variants (Code)');
    // `W` is the model of the document by hand: the same fields, in the same order (follow-up G03).
    const narrowed = find(spec, 'W');
    expect(narrowed.fields.map((f) => f.name)).not.toContain('password');
    expect(narrowed).toEqual(find(byHand, 'W'));
  });

  it('a chain: a component that extends an alias of the union component', async () => {
    const schemas = { ...U, Alias: schemaRef('U'), W: { allOf: [schemaRef('Alias'), object({ more: STRING })] } };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas }));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "was: U {} variants (Password | Code)",
        "now: U {} variants (Code)",
        "was: Alias {password, client_id, code} bases (U)",
        "now: Alias {code, client_id} bases (U)",
        "was: W {password, client_id, code, more} bases (Alias)",
        "now: W {code, client_id, more} bases (Alias)",
      ]
    `);
  });

  it('a property that the component declares, with the name of a property of the variant that left, leaves too', async () => {
    // The IR does not tell the two declarations of `password` apart. This is the limit of the docs page.
    const schemas = { ...U, W: { allOf: [schemaRef('U'), object({ password: STRING, extra: STRING })] } };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas }));
    const { spec } = narrow(input);
    expect(
      find(spec, 'W')
        .fields.map((f) => f.name)
        .sort(),
    ).toEqual(['client_id', 'code', 'extra']);
  });

  it('with a mapping, a property that the component declares again stays', async () => {
    // `Cat` declares `indoor`, and `W` declares it too. `W` has the mapping, so it has no field of a variant.
    const schemas = { U: oneOf('Dog', 'Cat'), W: { allOf: [schemaRef('U'), object({ indoor: { type: 'boolean' } })] } };
    const docOf = (more: Doc) =>
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: { ...schemas, ...more } });
    const input = await parse(docOf({}));
    const byHand = await parse(docOf({ U: oneOf('Dog') }));
    const { spec } = narrow(input);
    expect(modelLine(find(spec, 'W'))).toBe('W {indoor} bases (U) mapping {dog: Dog}');
    expect(find(spec, 'W')).toEqual(find(byHand, 'W'));
  });
});

// ---------------------------------------------------------------------------
// The models that the IR does not link to their variants
// ---------------------------------------------------------------------------

interface LeftRow {
  name: string;
  /** The schema of the JSON body, and more components. */
  schema: Doc;
  schemas?: Doc;
  /** The model of the body as the parser gives it. */
  model: string;
}

/** Each of these bodies keeps no operation, and stays as written beside a body that keeps one. */
const LEFT_ROWS: LeftRow[] = [
  {
    // The parser finds no mapping, and gives `W` the properties of each variant as optional fields.
    name: 'an allOf of a base and a union without a mapping',
    schema: schemaRef('W'),
    schemas: { W: { allOf: [schemaRef('Base'), oneOf('Password', 'Code')] } },
    model: 'W {id, password, client_id, code} bases (Base)',
  },
  {
    name: 'properties beside a union without a mapping',
    schema: schemaRef('W'),
    schemas: { W: { ...object({ extra: STRING }), ...oneOf('Password', 'Code') } },
    model: 'W {extra, password, client_id, code}',
  },
  {
    // An inline variant of such a union gets no model, so no model has its mark.
    name: 'an allOf of a base and a union of inline variants without a mapping',
    schema: schemaRef('W'),
    schemas: { W: { allOf: [schemaRef('Base'), oneOf(object({ password: STRING }), object({ code: STRING }, MARK))] } },
    model: 'W {id, password, code} bases (Base)',
  },
  {
    // A string variant stops the mapping.
    name: 'an allOf of a base and a union with a string variant',
    schema: schemaRef('W'),
    schemas: { W: { allOf: [schemaRef('Base'), oneOf('Dog', STRING)] } },
    model: 'W {id, kind, name, secret, breed} bases (Base)',
  },
  {
    // Written in the media type itself, the parser gives one object with the fields of each variant.
    name: 'an allOf of a base and a union, written in the media type',
    schema: { allOf: [schemaRef('Base'), oneOf('Dog', 'Cat')] },
    model: 'CreatePetRequest {id, kind, name, secret, breed, indoor} bases (Base)',
  },
  {
    name: 'a component with a discriminator mapping and no union keyword',
    schema: schemaRef('W'),
    schemas: {
      W: {
        ...object({ type: STRING }, { required: ['type'] }),
        discriminator: { propertyName: 'type', mapping: mappingOf({ hound: 'Hound', tabby: 'Tabby' }) },
      },
      Hound: { allOf: [schemaRef('W'), object({ bark: { type: 'boolean' } })], ...MARK },
      Tabby: { allOf: [schemaRef('W'), object({ purr: { type: 'boolean' } })] },
    },
    model: 'W {type} mapping {hound: Hound, tabby: Tabby}',
  },
  {
    name: 'an allOf of two union components',
    schema: schemaRef('W'),
    schemas: { U: oneOf('Dog', 'Cat'), W: { allOf: [schemaRef('U'), schemaRef('Other')] } },
    model: 'W {} bases (U, Other) mapping {puppy: Puppy, bird: Bird}',
  },
  {
    // The parser removes the base of this alias, and gives it the properties of each variant.
    name: 'an alias without a base, of a union without a mapping',
    schema: schemaRef('W'),
    schemas: {
      A: object({ a: STRING, id: STRING }, { required: ['id'], ...MARK }),
      B: object({ b: STRING, id: STRING }, { required: ['id'] }),
      N: oneOf('A', 'B'),
      W: schemaRef('N'),
    },
    model: 'W {a, id, b}',
  },
];

describe.each(ONE_VERSION)('#g33: a model that the IR does not link to its variants stays, OpenAPI %s', (openapi) => {
  it.each(LEFT_ROWS)('not a union: $name', async (row) => {
    const alone = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: row.schema }, schemas: row.schemas }));
    const body = opAt(alone).requestBody!;
    expect(body.kind).toBe('model');
    expect(modelLine(find(alone, show(body)))).toBe(row.model);
    expect(narrow(alone).spec.services).toEqual([]);
    // Beside a body that keeps the operation, this body stays as written, and no model but `Other` changes.
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: row.schema, [FORM_TYPE]: schemaRef('Other') },
        schemas: row.schemas,
      }),
    );
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: ${show(body)}; ${FORM_TYPE}: Other`]);
    const lessOther = (models: Model[]) => models.filter((m) => m.name !== 'Other');
    expect(lessOther(spec.models)).toEqual(lessOther(input.models));
  });

  it('a component that composes two unions: the run reads the union of the mapping, and the fields of the other union stay', async () => {
    const schemas = { W: { allOf: [oneOf('Password', 'Code'), oneOf('Dog', 'Cat')] } };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas }));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "was: W {password, client_id, code} mapping {dog: Dog, cat: Cat}",
        "now: W {password, client_id, code} mapping {dog: Dog}",
      ]
    `);
    // The marks of the other union do not count: the IR does not name its variants.
    const unmarked = {
      NoMark: object({ token: STRING }),
      W: { allOf: [oneOf('Password', 'NoMark'), oneOf('Dog', 'Cat')] },
    };
    const other = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas: unmarked }));
    const { spec } = narrow(other);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: W`]);
    expect(modelLine(find(spec, 'W'))).toBe('W {password, client_id, token} mapping {dog: Dog}');
  });
});

// ---------------------------------------------------------------------------
// A variant that extends its own union
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g33: a variant that extends its own union is one variant, OpenAPI %s', (openapi) => {
  const mapping = {
    discriminator: { propertyName: 'petType', mapping: mappingOf({ hound: 'Hound', tabby: 'Tabby' }) },
  };
  /** `Pet` with the two models that its mapping names. Each of them extends `Pet`. Only `mark` carries the mark. */
  const family = (pet: Doc, mark: 'Hound' | 'Tabby') => ({
    Pet: pet,
    Hound: { allOf: [schemaRef('Pet'), object({ bark: STRING })], ...(mark === 'Hound' ? MARK : {}) },
    Tabby: { allOf: [schemaRef('Pet'), object({ purr: STRING })], ...(mark === 'Tabby' ? MARK : {}) },
  });
  const PETS: Record<string, Doc> = {
    'a union component': { ...oneOf('Hound', 'Tabby'), ...mapping },
    'properties beside the keyword': {
      ...object({ petType: STRING }, { required: ['petType'] }),
      ...oneOf('Hound', 'Tabby'),
      ...mapping,
    },
  };

  describe.each(Object.keys(PETS))('Pet is %s', (pet) => {
    it('the body Hound is not the union: the mark of Tabby does not keep the operation', async () => {
      const schemas = family(PETS[pet], 'Tabby');
      const alone = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Hound') }, schemas }));
      // The parser gives `Hound` the base `Pet` and a copy of the mapping.
      expect(find(alone, 'Hound').bases).toEqual([{ kind: 'model', name: 'Pet' }]);
      expect(find(alone, 'Hound').discriminator?.mapping).toEqual({ hound: 'Hound', tabby: 'Tabby' });
      expect(narrow(alone).spec.services).toEqual([]);
      // Beside a body that keeps the operation, the body `Hound` stays with its own field.
      const input = await parse(
        petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Hound'), [FORM_TYPE]: schemaRef('Other') }, schemas }),
      );
      const { spec } = narrow(input);
      expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: Hound; ${FORM_TYPE}: Other`]);
      expect(find(spec, 'Hound')).toEqual(find(input, 'Hound'));
      expect(find(spec, 'Pet')).toEqual(find(input, 'Pet'));
    });

    it('the body Hound with the mark on Hound is a marked model, and not a union', async () => {
      const schemas = family(PETS[pet], 'Hound');
      const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Hound') }, schemas }));
      expect(narrow(input).spec.services).toEqual([]);
    });

    it('the body Pet is the union: Tabby stays, and its copy of the mapping loses Hound', async () => {
      const schemas = family(PETS[pet], 'Tabby');
      const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Pet') }, schemas }));
      const surface = narrow(input);
      expect(bodies(surface.spec)).toEqual([`POST /pets: ${JSON_TYPE}: Pet`]);
      expect(find(surface.spec, 'Pet').discriminator?.mapping).toEqual({ tabby: 'Tabby' });
      expect(find(surface.spec, 'Tabby').discriminator?.mapping).toEqual({ tabby: 'Tabby' });
      expect(find(surface.spec, 'Tabby').fields).toEqual(find(input, 'Tabby').fields);
      expect(reachedBy(surface.spec, opAt(surface.spec)).map((m) => m.name)).not.toContain('Hound');
    });

    it('a model that extends the variant Hound is not the union', async () => {
      const schemas = { ...family(PETS[pet], 'Tabby'), Big: { allOf: [schemaRef('Hound'), object({ size: STRING })] } };
      const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Big') }, schemas }));
      expect(narrow(input).spec.services).toEqual([]);
    });

    it.each([
      ['Pet', 'Hound'],
      ['Hound', 'Pet'],
    ])('a model with the bases %s and %s extends the variant Hound, in each order of its bases', async (...bases) => {
      // The union is a base of `Both` too. The body sends a `Hound`, so the mark of `Tabby` does not keep
      // the operation. Before, the walk kept the first path only: with `Pet` first, `Both` was the union.
      const schemas = { ...family(PETS[pet], 'Tabby'), Both: { allOf: bases.map((name) => schemaRef(name)) } };
      const alone = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Both') }, schemas }));
      expect(find(alone, 'Both').bases).toEqual(bases.map((name) => ({ kind: 'model', name })));
      expect(narrow(alone).spec.services).toEqual([]);
      // Beside a body that keeps the operation, the body `Both` stays as written.
      const input = await parse(
        petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Both'), [FORM_TYPE]: schemaRef('Other') }, schemas }),
      );
      const { spec } = narrow(input);
      expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: Both; ${FORM_TYPE}: Other`]);
      for (const name of ['Both', 'Hound', 'Pet']) expect(find(spec, name)).toEqual(find(input, name));
    });
  });

  it('without a mapping, the IR does not tell such a variant from an alias: the body is read as the union (#837)', async () => {
    // `Pet` has no discriminator. The parser gives `Hound` and `Tabby` the properties of each variant, as it
    // gives an alias of `Pet`. So the run reads the body `Hound` as `Pet`, as #837 does for an alias that its
    // union names. This is a limit of the pull request.
    const schemas = {
      Pet: oneOf('Hound', 'Tabby'),
      Hound: { allOf: [schemaRef('Pet'), object({ bark: STRING })] },
      Tabby: { allOf: [schemaRef('Pet'), object({ purr: STRING })], ...MARK },
    };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Hound') }, schemas }));
    expect(modelLine(find(input, 'Hound'))).toBe('Hound {purr, bark} bases (Pet)');
    expect(modelLine(find(input, 'Tabby'))).toBe('Tabby* {purr, bark} bases (Pet)');
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: Hound`]);
    expect(modelLine(find(spec, 'Pet'))).toBe('Pet {} variants (Tabby)');
  });

  it('a model whose own mapping names the model itself is not a union', async () => {
    // The variants only pin the property. The parser removes the base of `Hound`, and `Hound` keeps the mapping.
    const pin = (value: string, extra: Doc = {}) => ({
      allOf: [schemaRef('Pet'), object({ petType: { type: 'string', enum: [value] } })],
      ...extra,
    });
    const schemas = { Pet: PETS['a union component'], Hound: pin('hound'), Tabby: pin('tabby', MARK) };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Hound') }, schemas }));
    const hound = find(input, 'Hound');
    if (!hound.bases) expect(hound.discriminator?.mapping).toEqual({ hound: 'Hound', tabby: 'Tabby' });
    expect(narrow(input).spec.services).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// More than one reader
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g33: the model has more than one reader, OpenAPI %s', (openapi) => {
  const composed = { W: { allOf: [schemaRef('Base'), oneOf('Dog', 'Cat')] } };
  const extended = { U: oneOf('Dog', 'Cat'), W: { allOf: [schemaRef('U'), object({ extra: STRING })] } };
  const docOf = (more: Partial<PetsDoc>, schemas: Doc = composed, content: Doc = { [JSON_TYPE]: schemaRef('W') }) =>
    petsDoc({ openapi, content, ...more, schemas: { ...schemas, ...more.schemas } });

  it('a response that reads the model: the body reads the copy WPublicClient', async () => {
    const input = await parse(docOf({ operation: { responses: okResponse(schemaRef('W')) } }));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: WPublicClient",
        "new: WPublicClient {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
  });

  it.each([
    [
      'an error response',
      {
        responses: {
          ...okResponse(schemaRef('Result')),
          400: { description: 'bad', content: { [JSON_TYPE]: { schema: schemaRef('W') } } },
        },
      },
    ],
    ['a parameter', { parameters: [{ name: 'filter', in: 'query', schema: schemaRef('W') }] }],
    [
      'a response header',
      { responses: okResponse(schemaRef('Result'), { headers: { 'X-Pet': { schema: schemaRef('W') } } }) },
    ],
  ])('%s that reads the model gives the same copy', async (_name, operation) => {
    const input = await parse(docOf({ operation }));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: WPublicClient`]);
    expect(find(spec, 'W')).toEqual(find(input, 'W'));
    expect(modelLine(find(spec, 'WPublicClient'))).toBe('WPublicClient {id} bases (Base) mapping {dog: Dog}');
  });

  it('a field, a variant and a base of a returned model', async () => {
    const readers: Record<string, Doc> = {
      Holder: object({ pet: schemaRef('W') }),
      Outer: oneOf('W', 'Bird'),
      Ext: { allOf: [schemaRef('W'), object({ extra2: STRING })] },
    };
    for (const [name, schema] of Object.entries(readers)) {
      const input = await parse(
        docOf({ operation: { responses: okResponse(schemaRef(name)) }, schemas: { [name]: schema } }),
      );
      const { spec } = narrow(input);
      expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: WPublicClient`]);
      expect(find(spec, 'W')).toEqual(find(input, 'W'));
      expect(find(spec, name)).toEqual(find(input, name));
      expect(find(spec, 'WPublicClient').discriminator?.mapping).toEqual({ dog: 'Dog' });
    }
  });

  it('an operation with the mark sends the model with each variant', async () => {
    const input = await parse(docOf({ paths: { '/pets/import': sender('importPet', schemaRef('W'), MARK) } }));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: WPublicClient",
        "POST /pets/import: application/json: W",
        "new: WPublicClient {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
  });

  it('a second operation kept through its variants shares the narrowed model', async () => {
    const input = await parse(docOf({ paths: { '/pets/drafts': sender('draftPet', schemaRef('W')) } }));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "POST /pets/drafts: application/json: W",
        "was: W {id} bases (Base) mapping {dog: Dog, cat: Cat}",
        "now: W {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
  });

  it('an operation that the surface drops does not keep the model as written', async () => {
    const paths = { '/pets/list': sender('listPets', schemaRef('Result'), { responses: okResponse(schemaRef('W')) }) };
    const input = await parse(docOf({ paths }));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "was: W {id} bases (Base) mapping {dog: Dog, cat: Cat}",
        "now: W {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
  });

  it('a model that adds to a union component: a response that reads the component', async () => {
    const input = await parse(docOf({ operation: { responses: okResponse(schemaRef('U')) } }, extended));
    // `U` stays for the response. `W` changes in place and refers to the copy of `U`.
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "new: UPublicClient {} variants (Dog) mapping {dog: Dog}",
        "was: W {extra} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: W {extra} bases (UPublicClient) mapping {dog: Dog}",
      ]
    `);
  });

  it('a model that adds to a union component: a response that reads the model', async () => {
    const input = await parse(docOf({ operation: { responses: okResponse(schemaRef('W')) } }, extended));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: WPublicClient",
        "new: UPublicClient {} variants (Dog) mapping {dog: Dog}",
        "new: WPublicClient {extra} bases (UPublicClient) mapping {dog: Dog}",
      ]
    `);
  });

  it('the model in one media type and its union component in the other', async () => {
    const content = { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('U') };
    const input = await parse(docOf({}, extended, content));
    expect(changes(input, narrow(input))).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W; application/x-www-form-urlencoded: U",
        "was: U {} variants (Dog | Cat) mapping {dog: Dog, cat: Cat}",
        "now: U {} variants (Dog) mapping {dog: Dog}",
        "was: W {extra} bases (U) mapping {dog: Dog, cat: Cat}",
        "now: W {extra} bases (U) mapping {dog: Dog}",
      ]
    `);
    const swapped = await parse(docOf({}, extended, reversed(content)));
    expect(narrow(swapped).spec.models).toEqual(narrow(input).spec.models);
  });

  it('stops when a copy needs a name that a model of the document has', async () => {
    const taken = { WPublicClient: object({ x: STRING }) };
    const input = await parse(docOf({ operation: { responses: okResponse(schemaRef('W')) }, schemas: taken }));
    expect(() => toPublicClientSurface(input, undefined)).toThrow(
      'public-client: W is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as WPublicClient, but a model of that name already exists',
    );
    // Without the second reader the model changes in place, and the run needs no copy.
    const alone = await parse(docOf({ schemas: taken }));
    expect(bodies(narrow(alone).spec)).toEqual([`POST /pets: ${JSON_TYPE}: W`]);
  });

  it('the order of the document does not change the result', async () => {
    const doc = docOf({
      operation: { responses: okResponse(schemaRef('W')) },
      paths: { '/pets/import': sender('importPet', schemaRef('W'), MARK) },
    }) as { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
    const swapped = {
      ...doc,
      paths: reversed(doc.paths),
      components: { schemas: reversed(doc.components.schemas) },
    };
    const a = narrow(await parse(doc));
    const b = narrow(await parse(swapped));
    const byName = (spec: ApiSpec) => Object.fromEntries(spec.models.map((m) => [m.name, m]));
    expect(byName(b.spec)).toEqual(byName(a.spec));
    expect(bodies(b.spec).sort()).toEqual(bodies(a.spec).sort());
  });
});

// ---------------------------------------------------------------------------
// A deeper reference
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g33: a deeper reference to the model, OpenAPI %s', (openapi) => {
  const composed = { W: { allOf: [schemaRef('Base'), oneOf('Dog', 'Cat')] } };

  it('a field of a variant that refers to the model reads the public variants only', async () => {
    const schemas = { ...composed, Dog: animal('dog', MARK, { friend: schemaRef('W') }) };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas }));
    const { spec } = narrow(input);
    expect(
      reachedBy(spec, opAt(spec))
        .map((m) => m.name)
        .sort(),
    ).toEqual(['Base', 'Dog', 'W']);
    expect(find(spec, 'W').discriminator?.mapping).toEqual({ dog: 'Dog' });
  });

  it('an array of the model beside a body that sends the model', async () => {
    const content = { [JSON_TYPE]: { type: 'array', items: schemaRef('W') }, [FORM_TYPE]: schemaRef('W') };
    const input = await parse(petsDoc({ openapi, content, schemas: composed }));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: W[]; ${FORM_TYPE}: W`]);
    expect(find(spec, 'W').discriminator?.mapping).toEqual({ dog: 'Dog' });
  });

  it('an array of the model alone is not a union, as an array of a union component is not', async () => {
    const content = { [JSON_TYPE]: { type: 'array', items: schemaRef('W') } };
    const input = await parse(petsDoc({ openapi, content, schemas: composed }));
    expect(narrow(input).spec.services).toEqual([]);
  });

  it('the model as a variant of a body: the mark is read from the model, and not from its variants', async () => {
    const unmarked = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('W', 'Bird') }, schemas: composed }));
    expect(narrow(unmarked).spec.services).toEqual([]);
    const schemas = { W: { ...composed.W, ...MARK } };
    const marked = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('W', 'Bird') }, schemas }));
    const { spec } = narrow(marked);
    // The variant stays as written, with each entry of its mapping.
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: (W)`]);
    expect(find(spec, 'W')).toEqual(find(marked, 'W'));
  });

  it('a field of a second body that refers to the model, when the first body sends it', async () => {
    const schemas = { ...composed, Holder: object({ pet: schemaRef('W') }) };
    const content = { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Holder') };
    const input = await parse(petsDoc({ openapi, content, schemas }));
    const { spec } = narrow(input);
    expect(reachedBy(spec, opAt(spec)).map((m) => m.name)).not.toContain('Cat');
  });
});

// ---------------------------------------------------------------------------
// Fields that a public client never sends
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g33: with omitFields, OpenAPI %s', (openapi) => {
  const composed = {
    Base: object({ id: STRING, [SECRET]: STRING }),
    W: { allOf: [schemaRef('Base'), oneOf('Dog', 'Cat')] },
  };
  const docOf = (
    more: Partial<PetsDoc> = {},
    schemas: Doc = composed,
    content: Doc = { [JSON_TYPE]: schemaRef('W') },
  ) => petsDoc({ openapi, content, ...more, schemas: { ...schemas, ...more.schemas } });
  const holders = (surface: PublicClientSurface, key = 'POST /pets') =>
    reachedBy(surface.spec, opAt(surface.spec, key))
      .filter((m) => m.fields.some((f) => f.name === SECRET))
      .map((m) => m.name);
  const hints: Record<string, OperationHint> = {
    'POST /pets': {
      split: [
        { name: 'create_dog', targetVariant: 'Dog', defaults: { [SECRET]: 'x' }, inferFromClient: [SECRET, 'name'] },
        { name: 'create_cat', targetVariant: 'Cat' },
      ],
      defaults: { [SECRET]: 's', name: 'n' },
      inferFromClient: [SECRET, 'name'],
    },
  };

  it('the model, its base and the variant that stays lose the field', async () => {
    const input = await parse(docOf());
    const surface = narrow(input, hints, OMIT);
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "was: Dog* {kind, name, secret, breed}",
        "now: Dog* {kind, name, breed}",
        "was: Base {id, secret}",
        "now: Base {id}",
        "was: W {id, secret} bases (Base) mapping {dog: Dog, cat: Cat}",
        "now: W {id} bases (Base) mapping {dog: Dog}",
      ]
    `);
    expect(holders(surface)).toEqual([]);
    expect(surface.operationHints).toMatchInlineSnapshot(`
      {
        "POST /pets": {
          "defaults": {
            "name": "n",
          },
          "inferFromClient": [
            "name",
          ],
          "split": [
            {
              "defaults": {},
              "inferFromClient": [
                "name",
              ],
              "name": "create_dog",
              "targetVariant": "Dog",
            },
          ],
        },
      }
    `);
  });

  it('a response that reads the variant: the mapping of the model follows the copy of the variant', async () => {
    const input = await parse(docOf({ operation: { responses: okResponse(schemaRef('Dog')) } }));
    const surface = narrow(input, hints, OMIT);
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "new: DogPublicClient* {kind, name, breed}",
        "was: Base {id, secret}",
        "now: Base {id}",
        "was: W {id, secret} bases (Base) mapping {dog: Dog, cat: Cat}",
        "now: W {id} bases (Base) mapping {dog: DogPublicClient}",
      ]
    `);
    expect(holders(surface)).toEqual([]);
    expect(surface.operationHints?.['POST /pets'].split?.map((s) => s.targetVariant)).toEqual(['DogPublicClient']);
  });

  it('a response that reads the variant, and no other model of the body has the field: the mapping still follows the copy', async () => {
    // `Base` has no omitted field here, so only the copy of `Dog` makes `W` change.
    const schemas = { Base: object({ id: STRING }) };
    const input = await parse(docOf({ operation: { responses: okResponse(schemaRef('Dog')) }, schemas }));
    const surface = narrow(input, undefined, OMIT);
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: W",
        "new: DogPublicClient* {kind, name, breed}",
        "was: W {id} bases (Base) mapping {dog: Dog, cat: Cat}",
        "now: W {id} bases (Base) mapping {dog: DogPublicClient}",
      ]
    `);
    expect(holders(surface)).toEqual([]);
  });

  it('the model as a marked variant of a body: the models that its mapping names lose the field', async () => {
    const schemas = { Base: object({ id: STRING }), W: { allOf: [schemaRef('Base'), oneOf('Dog', 'Cat')], ...MARK } };
    const input = await parse(docOf({ schemas }, {}, { [JSON_TYPE]: oneOf('W', 'Bird') }));
    const surface = narrow(input, undefined, OMIT);
    // The variant stays with each entry of its mapping, and a body can send each of those models.
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: (W)",
        "was: Cat {kind, name, secret, indoor}",
        "now: Cat {kind, name, indoor}",
        "was: Dog* {kind, name, secret, breed}",
        "now: Dog* {kind, name, breed}",
      ]
    `);
    expect(holders(surface)).toEqual([]);
  });

  it('a discriminator on an omitted field: the model keeps its mapping, which alone names its variants', async () => {
    // Follow-up G03 removes the discriminator of a union component, and of an inline union, on an
    // omitted field. A model without `variants` keeps it: without the mapping, a later run reads
    // no variant of the body.
    const options: PublicClientOptions = { omitFields: ['kind'] };
    const input = await parse(docOf());
    const surface = narrow(input, undefined, options);
    expect(modelLine(find(surface.spec, 'W'))).toBe('W {id, secret} bases (Base) mapping {dog: Dog}');
    expect(find(surface.spec, 'W').discriminator?.property).toBe('kind');
    expect(find(surface.spec, 'Dog').fields.map((f) => f.name)).toEqual(['name', 'secret', 'breed']);
    const first = toPublicClientSurface(input, undefined, {});
    expect(toPublicClientSurface(first.spec, first.operationHints, options)).toEqual(surface);
    // The same union as a component loses the discriminator, and keeps its `variants`.
    const direct = await parse(docOf({ schemas: { W: oneOf('Dog', 'Cat') } }));
    const component = find(narrow(direct, undefined, options).spec, 'W');
    expect(component.discriminator).toBeUndefined();
    expect(component.variants).toEqual([{ kind: 'model', name: 'Dog' }]);
  });

  it('a response that reads the model: the narrowed copy and its variant lose the field', async () => {
    const input = await parse(docOf({ operation: { responses: okResponse(schemaRef('W')) } }));
    const surface = narrow(input, hints, OMIT);
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: WPublicClient",
        "new: DogPublicClient* {kind, name, breed}",
        "new: BasePublicClient {id}",
        "new: WPublicClient {id} bases (BasePublicClient) mapping {dog: DogPublicClient}",
      ]
    `);
    expect(holders(surface)).toEqual([]);
  });

  it('an operation with the mark sends the model, and a response reads it: three models', async () => {
    const input = await parse(
      docOf({
        operation: { responses: okResponse(schemaRef('W')) },
        paths: { '/pets/import': sender('importPet', schemaRef('W'), MARK) },
      }),
    );
    const surface = narrow(input, undefined, OMIT);
    expect(changes(input, surface)).toMatchInlineSnapshot(`
      [
        "POST /pets: application/json: WPublicClient",
        "POST /pets/import: application/json: WPublicClientAllVariants",
        "new: CatPublicClient {kind, name, indoor}",
        "new: DogPublicClient* {kind, name, breed}",
        "new: BasePublicClient {id}",
        "new: WPublicClientAllVariants {id} bases (BasePublicClient) mapping {dog: DogPublicClient, cat: CatPublicClient}",
        "new: WPublicClient {id} bases (BasePublicClient) mapping {dog: DogPublicClient}",
      ]
    `);
    expect(holders(surface)).toEqual([]);
    expect(holders(surface, 'POST /pets/import')).toEqual([]);
  });

  it('a run without the name, and then a run with the name, give what one run gives (#826)', async () => {
    for (const operation of [
      {},
      { responses: okResponse(schemaRef('W')) },
      { responses: okResponse(schemaRef('Dog')) },
    ]) {
      const input = await parse(docOf({ operation }));
      const first = toPublicClientSurface(input, hints, {});
      expect(toPublicClientSurface(first.spec, first.operationHints, OMIT)).toEqual(narrow(input, hints, OMIT));
    }
  });

  it('a model that adds to a union component: each model of the body loses the field', async () => {
    const schemas = {
      U: oneOf('Dog', 'Cat'),
      W: { allOf: [schemaRef('U'), object({ extra: STRING, [SECRET]: STRING })] },
    };
    for (const operation of [
      {},
      { responses: okResponse(schemaRef('U')) },
      { responses: okResponse(schemaRef('W')) },
    ]) {
      const input = await parse(docOf({ operation }, schemas));
      const surface = narrow(input, hints, OMIT);
      expect(holders(surface)).toEqual([]);
      const first = toPublicClientSurface(input, hints, {});
      expect(toPublicClientSurface(first.spec, first.operationHints, OMIT)).toEqual(surface);
    }
  });
});

// ---------------------------------------------------------------------------
// What the parser reads from the body: body groups and query parameters
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g33: the body groups and the query parameters of the body, OpenAPI %s', (openapi) => {
  const operation = {
    'x-mutually-exclusive-body-groups': {
      pet: { optional: false, variants: { dog: ['breed'], cat: ['indoor'], both: ['name'], base: ['id'] } },
    },
    parameters: [
      { name: 'id', in: 'query', schema: STRING },
      { name: 'name', in: 'query', schema: STRING },
      { name: 'breed', in: 'query', schema: STRING },
    ],
  };
  const composed = { W: { allOf: [schemaRef('Base'), oneOf('Dog', 'Cat')] } };

  it('a group keeps the members that the narrowed body can send: of the variant that stays, and of the model', async () => {
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, operation, schemas: composed }),
    );
    expect(groupsOf(opAt(input))).toEqual([
      'pet.dog: breed: string',
      'pet.cat: indoor: boolean',
      'pet.both: name: string',
      'pet.base: id: string',
    ]);
    expect(params(opAt(input))).toBe('query [breed] owned by the body [id, name]');
    const { spec } = narrow(input);
    // `indoor` is a field of `Cat` only. `id` is a field of `Base`, which each value of the body has.
    expect(groupsOf(opAt(spec))).toEqual(['pet.dog: breed: string', 'pet.both: name: string', 'pet.base: id: string']);
    // Each value of the narrowed body has `breed`, so the body owns that parameter now (#840).
    expect(params(opAt(spec))).toBe('query [] owned by the body [id, name, breed]');
    // The parser gives those lists for the document by hand.
    const byHand = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('W') },
        operation,
        schemas: { W: { allOf: [schemaRef('Base'), oneOf('Dog')] } },
      }),
    );
    expect(params(opAt(byHand))).toBe('query [] owned by the body [id, name, breed]');
  });

  it('gives the groups of the document by hand', async () => {
    const docOf = (u: Doc) =>
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('W') },
        operation,
        schemas: { W: { allOf: [schemaRef('Base'), u] } },
      });
    const { spec } = narrow(await parse(docOf(oneOf('Dog', 'Cat'))));
    const byHand = narrow(await parse(docOf(oneOf('Dog')))).spec;
    expect(opAt(spec).parameterGroups).toEqual(opAt(byHand).parameterGroups);
  });

  it('beside a body that keeps the operation, a group member of a variant stays', async () => {
    // Before: the run read `W` by its own fields, so `breed` left the group with the JSON body as written.
    const content = { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Other') };
    const input = await parse(petsDoc({ openapi, content, operation, schemas: composed }));
    const { spec } = narrow(input);
    expect(groupsOf(opAt(spec))).toEqual(['pet.dog: breed: string', 'pet.both: name: string', 'pet.base: id: string']);
  });

  it('a query parameter that the model owns itself goes back to the URL when the run drops the body', async () => {
    // `W` declares `indoor` itself, and `Cat` declares a property of that name too. No variant carries the mark.
    const indoor = { parameters: [{ name: 'indoor', in: 'query', schema: STRING }] };
    const schemas = { W: { ...object({ indoor: { type: 'boolean' } }), ...oneOf('Cat', 'Bird') } };
    const content = { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Other') };
    const input = await parse(petsDoc({ openapi, content, operation: indoor, schemas }));
    expect(modelLine(find(input, 'W'))).toBe('W {indoor} mapping {cat: Cat, bird: Bird}');
    expect(params(opAt(input))).toBe('query [] owned by the body [indoor]');
    const { spec } = narrow(input);
    // The form body `Other (Puppy)` has no field `indoor`, so the value goes in the URL again.
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: Other`]);
    expect(params(opAt(spec))).toBe('query [indoor] owned by the body []');
  });

  it('a query parameter that the model owns itself stays with the narrowed body', async () => {
    // `Cat` leaves, and `W` keeps the property that it declares itself.
    const indoor = { parameters: [{ name: 'indoor', in: 'query', schema: STRING }] };
    const schemas = { W: { ...object({ indoor: { type: 'boolean' } }), ...oneOf('Dog', 'Cat') } };
    for (const beside of [{}, { [FORM_TYPE]: schemaRef('Other') }]) {
      const content = { [JSON_TYPE]: schemaRef('W'), ...beside };
      const input = await parse(petsDoc({ openapi, content, operation: indoor, schemas }));
      expect(params(opAt(input))).toBe('query [] owned by the body [indoor]');
      const { spec } = narrow(input);
      expect(modelLine(find(spec, 'W'))).toBe('W {indoor} mapping {dog: Dog}');
      expect(params(opAt(spec))).toBe('query [] owned by the body [indoor]');
    }
  });

  it('a model without a mapping: a query parameter that the model owns itself is never lost', async () => {
    // `W` declares `password` and `extra` itself. `Password` declares a property `password` too.
    const operation = {
      parameters: [
        { name: 'password', in: 'query', schema: STRING },
        { name: 'extra', in: 'query', schema: STRING },
      ],
    };
    const docOf = (u: Doc) =>
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Other') },
        operation,
        schemas: {
          NoMark: object({ token: STRING }),
          U: u,
          W: { allOf: [schemaRef('U'), object({ password: STRING, extra: STRING })] },
        },
      });
    // No variant carries the mark: the run drops the JSON body, and the two values go in the URL again.
    const dropped = await parse(docOf(oneOf('Password', 'NoMark')));
    expect(find(dropped, 'W').bases).toEqual([{ kind: 'model', name: 'U' }]);
    expect(params(opAt(dropped))).toBe('query [] owned by the body [password, extra]');
    expect(params(opAt(narrow(dropped).spec))).toBe('query [password, extra] owned by the body []');
    // `Password` leaves. The IR does not tell the two declarations of `password` apart, so `W` loses the
    // field, and the value goes in the URL again. `extra` stays with the body.
    const narrowed = await parse(docOf(oneOf('Password', 'Code')));
    const { spec } = narrow(narrowed);
    expect(
      find(spec, 'W')
        .fields.map((f) => f.name)
        .sort(),
    ).toEqual(['client_id', 'code', 'extra']);
    expect(params(opAt(spec))).toBe('query [password] owned by the body [extra]');
  });

  it('a query parameter that the dropped body owned goes back to the URL', async () => {
    const schemas = { W: { allOf: [schemaRef('Base'), oneOf('Cat', 'Bird')] } };
    const content = { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Other') };
    const input = await parse(petsDoc({ openapi, content, operation: { parameters: operation.parameters }, schemas }));
    expect(params(opAt(input))).toBe('query [breed] owned by the body [id, name]');
    const { spec } = narrow(input);
    // The form body `Other (Puppy)` has `name`, and no `id`. A parameter that moves gets its place in the document (#840).
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: Other`]);
    expect(params(opAt(spec))).toBe('query [id, breed] owned by the body [name]');
  });

  it('a query parameter with an omitted name never goes back to the URL (#840, #841)', async () => {
    // `W` declares `token` itself, and the body owns the query parameter `token`. No variant carries the mark.
    const token = { parameters: [{ name: 'token', in: 'query', schema: STRING }] };
    const schemas = { W: { ...object({ token: STRING }), ...oneOf('Cat', 'Bird') } };
    const content = { [JSON_TYPE]: schemaRef('W'), [FORM_TYPE]: schemaRef('Other') };
    const input = await parse(petsDoc({ openapi, content, operation: token, schemas }));
    expect(params(opAt(input))).toBe('query [] owned by the body [token]');
    // Without the option, the value goes in the URL again: the form body has no field `token`.
    expect(params(opAt(narrow(input).spec))).toBe('query [token] owned by the body []');
    // With the option, the parameter does not go back, and pass 3 removes it from the operation.
    const omitted = narrow(input, undefined, { omitFields: ['token'] });
    expect(params(opAt(omitted.spec))).toBe('query [] owned by the body []');
    const first = toPublicClientSurface(input, undefined, {});
    expect(params(opAt(first.spec))).toBe('query [token] owned by the body []');
  });
});

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g33: the hints of the operation, OpenAPI %s', (openapi) => {
  it('a split wrapper stays when it targets a marked model of the mapping', async () => {
    const schemas = { W: { allOf: [schemaRef('Base'), oneOf('Dog', 'Cat', 'Puppy')] } };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('W') }, schemas }));
    const hints: Record<string, OperationHint> = {
      'POST /pets': {
        split: ['Dog', 'Cat', 'Puppy'].map((targetVariant) => ({ name: `create_${targetVariant}`, targetVariant })),
        defaults: { name: 'n' },
        inferFromClient: ['name'],
      },
    };
    const surface = narrow(input, hints);
    expect(surface.operationHints).toEqual({
      'POST /pets': {
        split: [
          { name: 'create_Dog', targetVariant: 'Dog' },
          { name: 'create_Puppy', targetVariant: 'Puppy' },
        ],
        defaults: { name: 'n' },
        inferFromClient: ['name'],
      },
    });
  });
});

// ---------------------------------------------------------------------------
// An IR that the parser does not give
// ---------------------------------------------------------------------------

describe('#g33: an IR built by hand', () => {
  const ref = (name: string): TypeRef => ({ kind: 'model', name });
  const model = (name: string, more: Partial<Model> = {}): Model => ({ name, fields: [], ...more });
  const field = (name: string, more: Partial<Model['fields'][number]> = {}) => ({
    name,
    type: { kind: 'primitive', type: 'string' } as TypeRef,
    required: false,
    ...more,
  });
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
  const dog = model('Dog', { extensions: MARK, fields: [field('bark')] });
  const cat = model('Cat', { fields: [field('purr')] });
  const mapping = (entries: Record<string, string>) => ({ discriminator: { property: 'kind', mapping: entries } });

  it('a model with an empty mapping, and a model with a mapping to a model that the IR does not have, keep nothing', () => {
    const empty = specWith([dog, cat, model('W', mapping({}))], ref('W'));
    expect(narrow(empty).spec.services).toEqual([]);
    const missing = specWith([dog, cat, model('W', mapping({ a: 'Missing' }))], ref('W'));
    expect(narrow(missing).spec.services).toEqual([]);
  });

  it('a mapping with one model under two values gives one variant, and each entry of that model stays', () => {
    const spec = specWith([dog, cat, model('W', mapping({ dog: 'Dog', hound: 'Dog', cat: 'Cat' }))], ref('W'));
    const surface = narrow(spec);
    expect(modelLine(find(surface.spec, 'W'))).toBe('W {} mapping {dog: Dog, hound: Dog}');
  });

  it('a model whose mapping names the model itself is no union, and the walk ends', () => {
    const self = specWith([dog, cat, model('W', mapping({ w: 'W', dog: 'Dog' }))], ref('W'));
    expect(narrow(self).spec.services).toEqual([]);
  });

  it('a mapping of a base that names a model which leads back to the base ends', () => {
    // `W` names `Dog`, and `Dog` extends `W`. The body `W` is the union, and `Dog` is one variant.
    const heir = model('Dog', { extensions: MARK, bases: [ref('W')], fields: [field('bark')] });
    const spec = specWith([heir, cat, model('W', mapping({ dog: 'Dog', cat: 'Cat' }))], ref('W'));
    const surface = narrow(spec);
    expect(modelLine(find(surface.spec, 'W'))).toBe('W {} mapping {dog: Dog}');
    expect(
      narrow(specWith([heir, cat, model('W', mapping({ dog: 'Dog', cat: 'Cat' }))], ref('Dog'))).spec.services,
    ).toEqual([]);
  });

  it('bases that name each other are no union: the walk ends', () => {
    const spec = specWith(
      [
        dog,
        cat,
        model('A', { bases: [ref('B'), ref('C')] }),
        model('B', { bases: [ref('A')] }),
        model('C', { bases: [ref('A')] }),
      ],
      ref('A'),
    );
    expect(narrow(spec).spec.services).toEqual([]);
  });

  it('two bases that lead to one union are one union, and two bases that lead to two unions are none', () => {
    const u = model('U', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
    const v = model('V', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
    const one = specWith(
      [
        dog,
        cat,
        u,
        model('A', { bases: [ref('U')] }),
        model('B', { bases: [ref('U')] }),
        model('W', { bases: [ref('A'), ref('B')] }),
      ],
      ref('W'),
    );
    expect(find(narrow(one).spec, 'U').variants).toEqual([ref('Dog')]);
    const two = specWith([dog, cat, u, v, model('W', { bases: [ref('U'), ref('V')] })], ref('W'));
    expect(narrow(two).spec.services).toEqual([]);
  });

  it('two bases that reach one union: the result holds the models of each path, in each order of the bases', () => {
    // `Pet` names `Hound` and `Tabby`. `Hound` extends `Pet`, and `W` has the bases `Pet` and `Hound`.
    const pet = model('Pet', {
      variants: [ref('Hound'), ref('Tabby')],
      compositionKind: 'oneOf',
      ...mapping({ hound: 'Hound', tabby: 'Tabby' }),
    });
    const hound = model('Hound', { bases: [ref('Pet')], fields: [field('bark')] });
    const tabby = model('Tabby', { extensions: MARK, bases: [ref('Pet')], fields: [field('purr')] });
    for (const bases of [
      [ref('Pet'), ref('Hound')],
      [ref('Hound'), ref('Pet')],
    ]) {
      const w = model('W', { bases });
      const models = new Map([pet, hound, tabby, w].map((m) => [m.name, m]));
      expect(unionBehind('W', models)?.union).toBe(pet);
      expect(unionBehind('W', models)?.aliases).toEqual([w, hound]);
      // The mapping of `Pet` names `Hound`, so the body `W` is one variant, and the mark of `Tabby` keeps nothing.
      expect(unionComponentOf('W', models)).toBeUndefined();
      expect(narrow(specWith([pet, hound, tabby, w], ref('W'))).spec.services).toEqual([]);
    }
  });

  it('a model that two paths share is read on each path', () => {
    // `A` and `B` extend `C`, and `C` extends `U`. Each of them has a copy of the mapping of `U`.
    const copy = mapping({ dog: 'Dog', cat: 'Cat' });
    const u = model('U', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf', ...copy });
    const c = model('C', { bases: [ref('U')], ...copy });
    const a = model('A', { bases: [ref('C')], ...copy });
    const b = model('B', { bases: [ref('C')], fields: [field('extra')], ...copy });
    for (const bases of [
      [ref('A'), ref('B')],
      [ref('B'), ref('A')],
    ]) {
      const w = model('W', { bases, ...copy });
      const models = new Map([dog, cat, u, c, a, b, w].map((m) => [m.name, m]));
      const component = unionComponentOf('W', models);
      expect(component?.union).toBe(u);
      expect(new Set(component?.aliases)).toEqual(new Set([w, a, b, c]));
      // `B` adds `extra`. It is a field of the body, also when `B` is the second base.
      expect(component && ownFieldsOf(component, models).map((f) => f.name)).toEqual(['extra']);
      const surface = narrow(specWith([dog, cat, u, c, a, b, w], ref('W')));
      expect(modelLine(find(surface.spec, 'U'))).toBe('U {} variants (Dog) mapping {dog: Dog}');
      for (const name of ['W', 'A', 'B', 'C']) {
        expect(find(surface.spec, name).discriminator?.mapping).toEqual({ dog: 'Dog' });
      }
    }
  });

  it('a chain in which each model extends the two models before it is read one time for each model', () => {
    // `M1` extends `U`, and each next model extends the two models before it. The chain has more than a
    // million paths from `M30` to `U`. The walk reads each model one time, so the run does not stall.
    const u = model('U', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
    const chain = [model('M1', { bases: [ref('U')] }), model('M2', { bases: [ref('M1'), ref('U')] })];
    for (let i = 3; i <= 30; i++) chain.push(model(`M${i}`, { bases: [ref(`M${i - 1}`), ref(`M${i - 2}`)] }));
    let reads = 0;
    class Counted extends Map<string, Model> {
      override get(key: string): Model | undefined {
        reads += 1;
        return super.get(key);
      }
    }
    const models = new Counted([dog, cat, u, ...chain].map((m) => [m.name, m]));
    const found = unionBehind('M30', models);
    expect(found?.union).toBe(u);
    expect(found?.aliases).toEqual([...chain].reverse());
    // The walk reads the model that the caller names, and each base of each model: 60 reads here.
    // A walk that reads a model again on each path reads more than a million.
    expect(reads).toBeLessThanOrEqual(4 * chain.length);
    const surface = narrow(specWith([dog, cat, u, ...chain], ref('M30')));
    expect(modelLine(find(surface.spec, 'U'))).toBe('U {} variants (Dog)');
  });

  it('a chain of bases that comes back to itself gives the same models in each order of the bases', () => {
    // `A` extends `B` and `U`, and `B` extends `A`. Each of the three models leads to `U`.
    const u = model('U', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
    const a = model('A', { bases: [ref('B'), ref('U')] });
    const b = model('B', { bases: [ref('A')] });
    for (const bases of [
      [ref('A'), ref('B')],
      [ref('B'), ref('A')],
    ]) {
      const w = model('W', { bases });
      const models = new Map([dog, cat, u, a, b, w].map((m) => [m.name, m]));
      const found = unionBehind('W', models);
      expect(found?.union).toBe(u);
      expect(new Set(found?.aliases)).toEqual(new Set([w, a, b]));
      expect(found?.aliases[0]).toBe(w);
      expect(new Set(unionBehind('B', models)?.aliases)).toEqual(new Set([b, a]));
    }
    // Two models with a mapping that extend each other lead to no union, and the walk ends.
    const copy = mapping({ dog: 'Dog', cat: 'Cat' });
    const loop = new Map(
      [model('A', { bases: [ref('B')], ...copy }), model('B', { bases: [ref('A')], ...copy })].map((m) => [m.name, m]),
    );
    expect(unionBehind('A', loop)).toBeUndefined();
    expect(unionBehind('B', loop)).toBeUndefined();
    // A model that names itself as a base is a union by its own mapping.
    const self = model('Self', { bases: [ref('Self')], ...copy });
    expect(unionBehind('Self', new Map([[self.name, self]]))?.union).toBe(self);
  });

  it('a base that composes two unions gives no union to the model above it, in each order of the bases', () => {
    const u = model('U', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
    const v = model('V', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
    const x = model('X', { bases: [ref('U'), ref('V')] });
    for (const bases of [
      [ref('X'), ref('U')],
      [ref('U'), ref('X')],
    ]) {
      const w = model('W', { bases });
      const models = new Map([dog, cat, u, v, x, w].map((m) => [m.name, m]));
      expect(unionBehind('X', models)).toBeUndefined();
      expect(unionBehind('W', models)).toBeUndefined();
      expect(narrow(specWith([dog, cat, u, v, x, w], ref('W'))).spec.services).toEqual([]);
    }
  });

  it('a base that leads to a union comes before the mapping of the model itself', () => {
    const u = model('U', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
    const w = model('W', { bases: [ref('U')], fields: [field('extra')], ...mapping({ dog: 'Dog', cat: 'Cat' }) });
    const surface = narrow(specWith([dog, cat, u, w], ref('W')));
    expect(modelLine(find(surface.spec, 'U'))).toBe('U {} variants (Dog)');
    expect(modelLine(find(surface.spec, 'W'))).toBe('W {extra} bases (U) mapping {dog: Dog}');
  });

  it('a field with inheritedFrom stays, and so does a field that no variant declares', () => {
    const u = model('U', { variants: [ref('Dog'), ref('Cat')], compositionKind: 'oneOf' });
    const base = model('Base', { fields: [field('purr')] });
    const w = model('W', {
      bases: [ref('Base'), ref('U')],
      fields: [field('purr', { inheritedFrom: ref('Base') as never }), field('bark'), field('extra')],
    });
    const surface = narrow(specWith([dog, cat, u, base, w], ref('W')));
    // `purr` is the declaration of `Base`, though `Cat` declares a field of that name too.
    expect(modelLine(find(surface.spec, 'W'))).toBe('W {purr, bark, extra} bases (Base, U)');
    const flat = model('W', { bases: [ref('U')], fields: [field('purr'), field('bark'), field('extra')] });
    expect(modelLine(find(narrow(specWith([dog, cat, u, flat], ref('W'))).spec, 'W'))).toBe(
      'W {bark, extra} bases (U)',
    );
  });
});
