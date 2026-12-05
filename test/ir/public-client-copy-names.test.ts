import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import {
  PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX,
  PUBLIC_CLIENT_COPY_SUFFIX,
  toPublicClientSurface,
} from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { resolveCommand } from '../../src/cli/resolve.js';
import { collectReferencedNames } from '../../src/engine/generate-files.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import { collectModelTypeRefs, collectOperationTypeRefs, walkTypeRef } from '../../src/ir/types.js';
import type { ApiSpec, Field, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Issue #808: one union component can need two request-only copies in one
 * run. The narrowed copy has the marked variants only, for the bodies kept
 * through their variants. The stripped copy has every variant and loses the
 * omitted fields, for the body of an operation marked as a whole, when a
 * response also reads the component. Before the fix each of the two passes
 * named its copy `<Name>PublicClient`, and the second one stopped the run on
 * the copy of the first. Now the narrowed copy keeps `<Name>PublicClient`,
 * and the stripped copy is `<Name>PublicClientAllVariants` when the surface
 * needs the two.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const SECRET = 'client_secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';

function op(httpMethod: HttpMethod, p: string, extra: Partial<Operation> = {}): Operation {
  return {
    name: '',
    httpMethod,
    path: p,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
    ...extra,
  };
}

function field(name: string, type: TypeRef = { kind: 'primitive', type: 'string' }): Field {
  return { name, type, required: false };
}

function model(name: string, fields: (string | Field)[], extra: Partial<Model> = {}): Model {
  return { name, fields: fields.map((f) => (typeof f === 'string' ? field(f) : f)), ...extra } as Model;
}

function ref(name: string): TypeRef {
  return { kind: 'model', name };
}

const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });

/** A `oneOf` component over `variants`, with the mapping the parser writes for it. */
function union(name: string, variants: string[], extra: Partial<Model> = {}): Model {
  return model(name, [], {
    variants: variants.map(ref),
    compositionKind: 'oneOf',
    discriminator: {
      property: 'grant_type',
      mapping: Object.fromEntries(variants.map((v) => [(v.replace('Grant', '') || v).toLowerCase(), v])),
    },
    ...extra,
  });
}

function svc(name: string, ops: Operation[]): Service {
  return { name, operations: ops };
}

/** An operation with one entry per media type; the first is the one `requestBody` is read from. */
function withBodies(entries: [string, TypeRef][]): Partial<Operation> {
  return {
    requestBody: entries[0][1],
    requestBodyContentType: entries[0][0],
    requestBodyContentTypes: entries.map(([contentType]) => contentType),
    requestBodyContents: entries.map(([contentType, type]) => ({ contentType, type })),
  };
}

/** `CodeGrant` carries the mark; `PasswordGrant` does not. Each declares `client_secret`. */
const grants = (): Model[] => [
  model('CodeGrant', [SECRET, 'grant_type'], PUBLIC),
  model('PasswordGrant', [SECRET, 'grant_type']),
  union('Grant', ['PasswordGrant', 'CodeGrant']),
  model('Token', ['access_token']),
];

/** The operation marked as a whole: it sends `Grant` with every variant. */
const createToken = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/token', { ...PUBLIC, requestBody: ref('Grant'), response: ref('Token'), ...extra });

/** The operation kept through `CodeGrant`: it sends `Grant` narrowed, and returns `Grant`. */
const exchangeToken = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/token/exchange', { requestBody: ref('Grant'), response: ref('Grant'), ...extra });

function api(services: Service[], models: Model[] = grants()): ApiSpec {
  return {
    name: 'Tokens',
    version: '1.0.0',
    baseUrl: 'https://api.test.com',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

/** The document of the issue, as IR. */
const issue = (models: Model[] = grants()): ApiSpec => api([svc('Tokens', [createToken(), exchangeToken()])], models);

/** `models` with each model of `changes` in the place of the one of that name, and the new ones at the end. */
function withModels(changes: Model[], models: Model[] = grants()): Model[] {
  const byName = new Map(changes.map((m) => [m.name, m]));
  const names = new Set(models.map((m) => m.name));
  return [...models.map((m) => byName.get(m.name) ?? m), ...changes.filter((m) => !names.has(m.name))];
}

/**
 * The surface, with two checks every case must pass: the input is not
 * touched, and a second run over the result, with the same options, does not
 * stop and changes nothing.
 */
function narrow(
  input: ApiSpec,
  hints?: Record<string, OperationHint>,
  options: PublicClientOptions = {},
): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  const twice = toPublicClientSurface(once.spec, once.operationHints, options);
  expect(twice).toEqual(once);
  return once;
}

function show(type: TypeRef | undefined, models: Model[]): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner, models)} | null`;
  if (type.kind === 'array') return `${show(type.items, models)}[]`;
  if (type.kind === 'union') return `inline (${type.variants.map((v) => show(v, [])).join(' | ')})`;
  if (type.kind === 'model') {
    const variants = models.find((m) => m.name === type.name)?.variants;
    return variants ? `${type.name} (${variants.map((v) => show(v, [])).join(' | ')})` : type.name;
  }
  return type.kind;
}

/** One line per kept operation: each body entry with the variants its union has. */
function bodies(spec: ApiSpec): string[] {
  return spec.services
    .flatMap((s) => s.operations)
    .map((o) => {
      const entries = o.requestBodyContents
        ? o.requestBodyContents.map((c) => `${c.contentType}: ${show(c.type, spec.models)}`).join('; ')
        : show(o.requestBody, spec.models);
      return `${o.httpMethod.toUpperCase()} ${o.path}: ${entries}`;
    });
}

/** The script of the issue, one line per kept operation: the body that `requestBody` is, with its variants. */
const primaryBodies = (spec: ApiSpec): string[] =>
  allOps(spec).map((o) => `${keyOf(o)}: ${show(o.requestBody, spec.models)}`);

/** One line per model: its fields, its variants, its bases and its mapping. */
function modelLine(m: Model): string {
  const fields = m.fields.length > 0 ? ` { ${m.fields.map((f) => f.name).join(', ')} }` : '';
  const variants = m.variants ? ` = ${m.variants.map((v) => show(v, [])).join(' | ')}` : '';
  const bases = m.bases ? ` extends ${m.bases.map((b) => show(b, [])).join(', ')}` : '';
  const mapping = m.discriminator
    ? ` [${Object.entries(m.discriminator.mapping)
        .map(([value, name]) => `${value}: ${name}`)
        .join(', ')}]`
    : '';
  return `${m.name}${fields}${variants}${bases}${mapping}`;
}

const modelLines = (spec: ApiSpec): string[] => spec.models.map(modelLine);
const names = (spec: ApiSpec): string[] => spec.models.map((m) => m.name);
/** The lines of `Grant` and of each copy of it. */
const grantLines = (spec: ApiSpec): string[] =>
  modelLines(spec).filter((line) => /^Grant\w*( \{[^}]*\})? = /.test(line));

function find(spec: ApiSpec, name: string): Model {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
}

const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const bodyRefs = (o: Operation): TypeRef[] => [
  ...(o.requestBody ? [o.requestBody] : []),
  ...(o.requestBodyContents ?? []).map((c) => c.type),
];

/** `o` without its request body: what every other reader of the operation gets. */
function withoutBody(o: Operation): Partial<Operation> {
  const {
    requestBody: _body,
    requestBodyContents: _contents,
    requestBodyContentType: _type,
    requestBodyContentTypes: _types,
    ...rest
  } = o;
  return rest;
}

/** `spec` with `key` as its only operation. */
function only(spec: ApiSpec, key: string): ApiSpec {
  return {
    ...spec,
    services: spec.services
      .map((s) => ({ ...s, operations: s.operations.filter((o) => keyOf(o) === key) }))
      .filter((s) => s.operations.length > 0),
  };
}

/** `spec` with the services, the operations and the models in the other order. */
function reversedDocument(spec: ApiSpec): ApiSpec {
  return {
    ...spec,
    services: [...spec.services].reverse().map((s) => ({ ...s, operations: [...s.operations].reverse() })),
    models: [...spec.models].reverse(),
  };
}

/** A surface with its lists in one order, to compare two document orders. */
function sorted(surface: PublicClientSurface) {
  return {
    operations: allOps(surface.spec).sort((a, b) => keyOf(a).localeCompare(keyOf(b))),
    models: [...surface.spec.models].sort((a, b) => a.name.localeCompare(b.name)),
    hints: surface.operationHints,
  };
}

/** The models `roots` reach through fields, variants, bases and discriminator mappings. Written apart from the code under test. */
function reach(roots: TypeRef[], models: Model[]): Set<string> {
  const byName = new Map(models.map((m) => [m.name, m]));
  const seen = new Set<string>();
  const stack: string[] = [];
  const push = (type: TypeRef): void => walkTypeRef(type, { model: (r) => stack.push(r.name) });
  roots.forEach(push);
  while (stack.length > 0) {
    const name = stack.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const m = byName.get(name);
    if (!m) continue;
    [...collectModelTypeRefs(m), ...(m.bases ?? [])].forEach(push);
    stack.push(...Object.values(m.discriminator?.mapping ?? {}));
  }
  return seen;
}

/**
 * The models that the two passes read as the body of `o`: each model that an
 * entry names through a `nullable` wrapper or an inline union, and
 * transitively the variants and the bases of those. Written apart from the
 * code under test.
 */
function bodyChain(o: Operation, models: Model[]): Model[] {
  const byName = new Map(models.map((m) => [m.name, m]));
  const chain = new Map<string, Model>();
  const visit = (type: TypeRef): void => {
    if (type.kind === 'nullable') return visit(type.inner);
    if (type.kind === 'union') return type.variants.forEach(visit);
    if (type.kind !== 'model' || chain.has(type.name)) return;
    const m = byName.get(type.name);
    if (!m) return;
    chain.set(type.name, m);
    [...(m.variants ?? []), ...(m.bases ?? [])].forEach(visit);
  };
  bodyRefs(o).forEach(visit);
  return [...chain.values()];
}

/**
 * A body entry with every model name removed: the fields, the variants, the
 * bases and the discriminator of each model that the two passes read, in
 * order. Two bodies with the same shape are the same body, the names of the
 * copies aside. A field type keeps its name: no pass changes one.
 */
function shapeOf(type: TypeRef, models: Model[], seen: string[] = []): unknown {
  const byName = new Map(models.map((m) => [m.name, m]));
  const modelShape = (name: string, path: string[]): unknown => {
    const at = path.indexOf(name);
    if (at !== -1) return { cycle: path.length - at };
    const m = byName.get(name);
    if (!m) return { missing: name };
    const next = [...path, name];
    const { name: _name, fields, bases, variants, discriminator, ...rest } = m;
    return {
      ...rest,
      fields: fields.map(({ inheritedFrom, ...f }) => ({ ...f, inherited: inheritedFrom !== undefined })),
      bases: bases?.map((b) => typeShape(b, next)),
      variants: variants?.map((v) => typeShape(v, next)),
      discriminator: discriminator && {
        property: discriminator.property,
        mapping: Object.entries(discriminator.mapping).map(([value, n]) => [value, modelShape(n, next)]),
      },
    };
  };
  const typeShape = (t: TypeRef, path: string[]): unknown => {
    if (t.kind === 'nullable') return { nullable: typeShape(t.inner, path) };
    if (t.kind === 'model') return modelShape(t.name, path);
    if (t.kind === 'union') {
      return {
        union: t.variants.map((v) => typeShape(v, path)),
        discriminator: t.discriminator && {
          property: t.discriminator.property,
          mapping: Object.entries(t.discriminator.mapping ?? {}).map(([value, n]) => [value, modelShape(n, path)]),
        },
      };
    }
    return t;
  };
  return typeShape(type, seen);
}

/** `shape` (see `shapeOf`) without the fields named `omitted`, at every depth. */
function withoutFields(shape: unknown, omitted: string[]): unknown {
  if (Array.isArray(shape)) return shape.map((entry) => withoutFields(entry, omitted));
  if (shape === null || typeof shape !== 'object') return shape;
  return Object.fromEntries(
    Object.entries(shape).map(([key, value]) => [
      key,
      key === 'fields' ? (value as Field[]).filter((f) => !omitted.includes(f.name)) : withoutFields(value, omitted),
    ]),
  );
}

// ---------------------------------------------------------------------------
// The issue's document
// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-808-'));
  dirs.push(dir);
  const file = path.join(dir, 'repro.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: unknown) => ({ content: { [JSON_TYPE]: { schema } } });
const okResponse = (schema: unknown) => ({ 200: { description: 'ok', ...jsonContent(schema) } });
const grantSchema = (type: string, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  required: [SECRET, 'grant_type'],
  properties: { [SECRET]: { type: 'string' }, grant_type: { type: 'string', enum: [type] } },
  ...extra,
});

/** The document of the issue: `createToken` is marked, `exchangeToken` is kept through `CodeGrant` and returns `Grant`. */
function issueDoc(openapi: string) {
  return {
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/token': {
        post: {
          operationId: 'createToken',
          tags: ['Tokens'],
          'x-public-client': true,
          requestBody: jsonContent(schemaRef('Grant')),
          responses: okResponse(schemaRef('Token')),
        },
      },
      '/token/exchange': {
        post: {
          operationId: 'exchangeToken',
          tags: ['Tokens'],
          requestBody: jsonContent(schemaRef('Grant')),
          responses: okResponse(schemaRef('Grant')),
        },
      },
    } as Record<string, unknown>,
    components: {
      schemas: {
        CodeGrant: grantSchema('code', { 'x-public-client': true }),
        PasswordGrant: grantSchema('password'),
        Grant: { oneOf: [schemaRef('PasswordGrant'), schemaRef('CodeGrant')] },
        Token: { type: 'object', properties: { access_token: { type: 'string' } } },
      } as Record<string, unknown>,
    },
  };
}

/** What a public-client run with `publicClientOmitFields: ['client_secret']` gives an emitter: each model, and each operation with its body. */
async function writtenBy(input: ApiSpec): Promise<string[]> {
  const written: string[] = [];
  const emitter: Emitter = {
    language: 'test-lang',
    generateModels: (models) => {
      written.push(...models.map(modelLine));
      return [];
    },
    generateEnums: () => [],
    generateResources: (services) => {
      written.push(...services.flatMap((s) => s.operations).map((o) => `${keyOf(o)}: ${show(o.requestBody, [])}`));
      return [];
    },
    generateClient: () => [],
    generateErrors: () => [],
    generateTests: () => [],
    fileHeader: () => '# generated',
  };
  await generate(input, emitter, {
    namespace: 'Tokens',
    outputDir: '/nonexistent',
    dryRun: true,
    publicClient: true,
    publicClientOmitFields: [SECRET],
  });
  return written.sort();
}

const reversed = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).reverse());

/** The name of the second copy of `Grant`, for a document that already has a type of that name. */
const ENUM_NAME = `Grant${PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX}`;

type Senders = 'narrowed' | 'marked' | 'both';

/**
 * The document of the issue with an enum component named `enumName`, which each kept operation
 * reads as a query parameter: an emitter would get the enum and a copy of that name. `senders`
 * says which of the two operations the document has; `createToken` then returns `Grant` too.
 */
function enumDoc(openapi: string, enumName: string, senders: Senders) {
  const doc = issueDoc(openapi);
  const parameters = [{ name: 'mode', in: 'query', schema: schemaRef(enumName) }];
  const create = (doc.paths['/token'] as { post: Record<string, unknown> }).post;
  const exchange = (doc.paths['/token/exchange'] as { post: Record<string, unknown> }).post;
  return {
    ...doc,
    paths: {
      ...(senders === 'narrowed'
        ? {}
        : { '/token': { post: { ...create, parameters, responses: okResponse(schemaRef('Grant')) } } }),
      ...(senders === 'marked' ? {} : { '/token/exchange': { post: { ...exchange, parameters } } }),
    },
    components: { schemas: { ...doc.components.schemas, [enumName]: { type: 'string', enum: ['fast', 'slow'] } } },
  };
}

/**
 * Each copy name that an enum of the document can have: the copy, the name of the enum, the
 * operations of the document, the options, and the message of the run.
 */
const ENUM_CLASHES: [string, string, Senders, PublicClientOptions, string][] = [
  [
    'the narrowed copy',
    'GrantPublicClient',
    'narrowed',
    {},
    'public-client: Grant is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as GrantPublicClient, but an enum of that name already exists',
  ],
  [
    'the stripped copy',
    'GrantPublicClient',
    'marked',
    OMIT,
    'public-client: Grant is both request and response surface and would be copied as GrantPublicClient, but an enum of that name already exists',
  ],
  [
    'the stripped copy of a variant',
    'CodeGrantPublicClient',
    'narrowed',
    OMIT,
    'public-client: CodeGrant is both request and response surface and would be copied as CodeGrantPublicClient, but an enum of that name already exists',
  ],
  [
    'the stripped copy with every variant',
    ENUM_NAME,
    'both',
    OMIT,
    'public-client: Grant is both request and response surface and would be copied as GrantPublicClientAllVariants, but an enum of that name already exists',
  ],
];

/** What the issue asks for: each operation sends a union of its own name, without `client_secret`. */
const EXPECTED_BODIES = [
  'POST /token: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrantPublicClient)',
  'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
];

describe.each(['3.0.3', '3.1.0'])('#808: the document of the issue, OpenAPI %s', (openapi) => {
  it('gives each operation a union of its own name when a field is omitted', async () => {
    // Before the fix: `Error: public-client: Grant is both request and response surface and would be
    // copied as GrantPublicClient, but a model of that name already exists`.
    const { spec } = narrow(await parse(issueDoc(openapi)), undefined, OMIT);
    expect(primaryBodies(spec)).toEqual(EXPECTED_BODIES);
    expect(names(spec)).toEqual([
      'CodeGrant',
      'CodeGrantPublicClient',
      'PasswordGrant',
      'PasswordGrantPublicClient',
      'Grant',
      'GrantPublicClientAllVariants',
      'GrantPublicClient',
      'Token',
    ]);
    // The response of `POST /token/exchange` still reads `Grant`, with every variant and every field.
    expect(allOps(spec)[1].response).toEqual(ref('Grant'));
  });

  it('writes three forms of the component, and one stripped model for each variant', async () => {
    const input = await parse(issueDoc(openapi));
    const { spec } = narrow(input, undefined, OMIT);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "CodeGrant { client_secret, grant_type }",
        "CodeGrantPublicClient { grant_type }",
        "PasswordGrant { client_secret, grant_type }",
        "PasswordGrantPublicClient { grant_type }",
        "Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]",
        "GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient]",
        "GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]",
        "Token { access_token }",
      ]
    `);
    // The models that the response reads are the models of the input.
    for (const name of ['Grant', 'PasswordGrant', 'CodeGrant']) expect(find(spec, name)).toBe(find(input, name));
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect([...reachable.models].sort()).toEqual([...names(spec)].sort());
  });

  it('lists both operations without omitFields, as before', async () => {
    const { spec } = narrow(await parse(issueDoc(openapi)));
    expect(primaryBodies(spec)).toEqual([
      'POST /token: Grant (PasswordGrant | CodeGrant)',
      'POST /token/exchange: GrantPublicClient (CodeGrant)',
    ]);
    expect(names(spec)).toEqual(['CodeGrant', 'PasswordGrant', 'Grant', 'GrantPublicClient', 'Token']);
  });

  it('gives the same names in every document order', async () => {
    const doc = issueDoc(openapi);
    const pathsSwapped = { ...doc, paths: reversed(doc.paths) };
    expect(primaryBodies(narrow(await parse(pathsSwapped), undefined, OMIT).spec)).toEqual(
      [...EXPECTED_BODIES].reverse(),
    );
    const componentsSwapped = { ...doc, components: { schemas: reversed(doc.components.schemas) } };
    const swapped = narrow(await parse(componentsSwapped), undefined, OMIT).spec;
    expect(primaryBodies(swapped)).toEqual(EXPECTED_BODIES);
    expect(names(swapped)).toEqual([
      'Token',
      'Grant',
      'GrantPublicClientAllVariants',
      'GrantPublicClient',
      'PasswordGrant',
      'PasswordGrantPublicClient',
      'CodeGrant',
      'CodeGrantPublicClient',
    ]);
    const variantsSwapped = {
      ...doc,
      components: {
        schemas: { ...doc.components.schemas, Grant: { oneOf: [schemaRef('CodeGrant'), schemaRef('PasswordGrant')] } },
      },
    };
    expect(primaryBodies(narrow(await parse(variantsSwapped), undefined, OMIT).spec)).toEqual([
      'POST /token: GrantPublicClientAllVariants (CodeGrantPublicClient | PasswordGrantPublicClient)',
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
    ]);
  });

  it('reads the two bodies under a nullable wrapper and in a second media type the same way', async () => {
    const doc = issueDoc(openapi);
    const nullableRef =
      openapi === '3.0.3'
        ? { nullable: true, oneOf: [schemaRef('Grant')] }
        : { oneOf: [schemaRef('Grant'), { type: 'null' }] };
    const create = (doc.paths['/token'] as { post: Record<string, unknown> }).post;
    const exchange = (doc.paths['/token/exchange'] as { post: Record<string, unknown> }).post;
    const wrapped = {
      ...doc,
      paths: {
        '/token': { post: { ...create, requestBody: jsonContent(nullableRef) } },
        '/token/exchange': {
          post: {
            ...exchange,
            requestBody: {
              content: { [JSON_TYPE]: { schema: nullableRef }, [FORM_TYPE]: { schema: schemaRef('Grant') } },
            },
          },
        },
      },
    };
    expect(bodies(narrow(await parse(wrapped), undefined, OMIT).spec)).toEqual([
      `POST /token: ${JSON_TYPE}: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrantPublicClient) | null`,
      `POST /token/exchange: ${JSON_TYPE}: GrantPublicClient (CodeGrantPublicClient) | null; ${FORM_TYPE}: GrantPublicClient (CodeGrantPublicClient)`,
    ]);
  });

  it('keeps a mapping that the document writes on each copy', async () => {
    const doc = issueDoc(openapi);
    const mapped = {
      ...doc,
      components: {
        schemas: {
          ...doc.components.schemas,
          Grant: {
            oneOf: [schemaRef('PasswordGrant'), schemaRef('CodeGrant')],
            discriminator: {
              propertyName: 'grant_type',
              mapping: {
                password: '#/components/schemas/PasswordGrant',
                code: '#/components/schemas/CodeGrant',
                authorization_code: '#/components/schemas/CodeGrant',
              },
            },
          },
        },
      },
    };
    const { spec } = narrow(await parse(mapped), undefined, OMIT);
    expect(primaryBodies(spec)).toEqual(EXPECTED_BODIES);
    expect(grantLines(spec)).toMatchInlineSnapshot(`
      [
        "Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant, authorization_code: CodeGrant]",
        "GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient, authorization_code: CodeGrantPublicClient]",
        "GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient, authorization_code: CodeGrantPublicClient]",
      ]
    `);
  });

  it.each(ENUM_CLASHES)(
    'stops when an enum component of the document has the name of %s',
    async (_label, enumName, senders, options, message) => {
      const input = await parse(enumDoc(openapi, enumName, senders));
      expect(input.enums.map((e) => e.name)).toEqual([enumName]);
      expect(() => toPublicClientSurface(input, undefined, options)).toThrow(message);
      // The same document with the enum under a name that no copy needs gives a surface, and the
      // enum stays as it is. A second run over that surface changes nothing (`narrow`).
      const free = await parse(enumDoc(openapi, 'GrantMode', senders));
      const { spec } = narrow(free, undefined, options);
      expect(spec.enums).toEqual(free.enums);
      expect(names(spec).filter((name) => spec.enums.some((e) => e.name === name))).toEqual([]);
    },
  );

  it('resolves both operations through `oagen resolve --public-client`', async () => {
    const file = await writeDoc(issueDoc(openapi));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // Before the fix the command stopped with the error above, and the CLI exited 1.
      await resolveCommand({ spec: file, format: 'json', publicClient: true, publicClientOmitFields: [SECRET] });
      const rows = JSON.parse(String(log.mock.calls[0][0])) as { method: string; path: string }[];
      expect(rows.map((row) => `${row.method} ${row.path}`)).toEqual(['POST /token', 'POST /token/exchange']);
    } finally {
      log.mockRestore();
    }
  });

  it('writes the three unions and the stripped variants in a public-client run', async () => {
    const written = await writtenBy(await parse(issueDoc(openapi)));
    expect(written).toMatchInlineSnapshot(`
      [
        "CodeGrant { client_secret, grant_type }",
        "CodeGrantPublicClient { grant_type }",
        "Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]",
        "GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]",
        "GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient]",
        "POST /token/exchange: GrantPublicClient",
        "POST /token: GrantPublicClientAllVariants",
        "PasswordGrant { client_secret, grant_type }",
        "PasswordGrantPublicClient { grant_type }",
        "Token { access_token }",
      ]
    `);
  });

  it('writes the same when the run starts from the narrowed surface, as the retry of `oagen verify` does', async () => {
    // `verify --public-client` narrows the spec, and its retry regenerates from that surface with
    // `--public-client` again. The second narrowing finds the three forms and must not copy again.
    const input = await parse(issueDoc(openapi));
    const narrowed = toPublicClientSurface(input, undefined, OMIT);
    expect(await writtenBy(narrowed.spec)).toEqual(await writtenBy(input));
  });
});

// ---------------------------------------------------------------------------
// The names
// ---------------------------------------------------------------------------

describe('#808: one name for each kind of copy', () => {
  it('names the suffixes', () => {
    expect(PUBLIC_CLIENT_COPY_SUFFIX).toBe('PublicClient');
    expect(PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX).toBe('PublicClientAllVariants');
  });

  it('gives the stripped copy the second name when a body sends the narrowed copy too', () => {
    const input = issue();
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(EXPECTED_BODIES);
    expect(modelLines(spec)).toEqual([
      'CodeGrant { client_secret, grant_type }',
      'CodeGrantPublicClient { grant_type }',
      'PasswordGrant { client_secret, grant_type }',
      'PasswordGrantPublicClient { grant_type }',
      'Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]',
      'GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient]',
      'GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]',
      'Token { access_token }',
    ]);
    // The response reads the models of the input.
    for (const name of ['Grant', 'PasswordGrant', 'CodeGrant']) expect(find(spec, name)).toBe(find(input, name));
  });

  it('keeps the name of the narrowed copy when omitFields enters the config', () => {
    const without = narrow(issue()).spec;
    const withOmit = narrow(issue(), undefined, OMIT).spec;
    expect(allOps(without)[1].requestBody).toEqual(ref('GrantPublicClient'));
    expect(allOps(withOmit)[1].requestBody).toEqual(ref('GrantPublicClient'));
    // The body of the marked operation is the component as written until a field is omitted.
    expect(allOps(without)[0].requestBody).toEqual(ref('Grant'));
    expect(allOps(withOmit)[0].requestBody).toEqual(ref('GrantPublicClientAllVariants'));
  });

  it('strips a variant that the two copies share once, and each copy refers to that one model', () => {
    const { spec } = narrow(issue(), undefined, OMIT);
    expect(find(spec, 'GrantPublicClientAllVariants').variants).toEqual([
      ref('PasswordGrantPublicClient'),
      ref('CodeGrantPublicClient'),
    ]);
    expect(find(spec, 'GrantPublicClient').variants).toEqual([ref('CodeGrantPublicClient')]);
    expect(names(spec).filter((name) => name.startsWith('CodeGrant'))).toEqual(['CodeGrant', 'CodeGrantPublicClient']);
    // The copy of a marked variant keeps the mark: a second run keeps the operation through it.
    expect(find(spec, 'CodeGrantPublicClient').extensions).toEqual(PUBLIC.extensions);
  });

  it('gives the same names in both operation orders, in two services, and for the reversed document', () => {
    const expected = narrow(issue(), undefined, OMIT);
    const narrowedFirst = narrow(api([svc('Tokens', [exchangeToken(), createToken()])]), undefined, OMIT);
    expect(bodies(narrowedFirst.spec)).toEqual([...EXPECTED_BODIES].reverse());
    expect(narrowedFirst.spec.models).toEqual(expected.spec.models);
    const twoServices = narrow(
      api([svc('Exchange', [exchangeToken()]), svc('Tokens', [createToken()])]),
      undefined,
      OMIT,
    );
    expect(bodies(twoServices.spec)).toEqual([...EXPECTED_BODIES].reverse());
    expect(twoServices.spec.models).toEqual(expected.spec.models);
    expect(sorted(narrow(reversedDocument(issue()), undefined, OMIT))).toEqual(sorted(expected));
  });

  it('makes one model of each form for two marked senders and two narrowed senders', () => {
    const input = api([
      svc('Tokens', [
        exchangeToken(),
        createToken(),
        op('put', '/token', { ...PUBLIC, requestBody: nullable(ref('Grant')), response: ref('Token') }),
      ]),
      svc('Refresh', [op('post', '/token/refresh', { requestBody: nullable(ref('Grant')), response: ref('Token') })]),
    ]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
      'POST /token: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrantPublicClient)',
      'PUT /token: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrantPublicClient) | null',
      'POST /token/refresh: GrantPublicClient (CodeGrantPublicClient) | null',
    ]);
    expect(names(spec)).toEqual(names(narrow(issue(), undefined, OMIT).spec));
  });
});

// ---------------------------------------------------------------------------
// Where the omitted field is
// ---------------------------------------------------------------------------

describe('#808: the place of the omitted field', () => {
  it('strips a field that a base of the variants declares, and each `inheritedFrom` follows the copy of the base', () => {
    const inherited = { ...field(SECRET), inheritedFrom: ref('Credentials') };
    const models = withModels([
      model('Credentials', [SECRET]),
      model('CodeGrant', [inherited, 'grant_type'], { bases: [ref('Credentials')], ...PUBLIC }),
      model('PasswordGrant', [inherited, { ...field('scope'), inheritedFrom: ref('Credentials') }, 'grant_type'], {
        bases: [ref('Credentials')],
      }),
    ]);
    const input = issue(models);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(EXPECTED_BODIES);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "CodeGrant { client_secret, grant_type } extends Credentials",
        "CodeGrantPublicClient { grant_type } extends CredentialsPublicClient",
        "PasswordGrant { client_secret, scope, grant_type } extends Credentials",
        "PasswordGrantPublicClient { scope, grant_type } extends CredentialsPublicClient",
        "Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]",
        "GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient]",
        "GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]",
        "Token { access_token }",
        "Credentials { client_secret }",
        "CredentialsPublicClient",
      ]
    `);
    expect(find(spec, 'PasswordGrantPublicClient').fields[0].inheritedFrom).toEqual(ref('CredentialsPublicClient'));
    expect(find(spec, 'Credentials')).toBe(find(input, 'Credentials'));
  });

  it('strips a field that the union component itself declares, from each copy', () => {
    const models = withModels([
      model('CodeGrant', ['grant_type'], PUBLIC),
      model('PasswordGrant', ['grant_type']),
      union('Grant', ['PasswordGrant', 'CodeGrant'], { fields: [field(SECRET), field('note')] }),
    ]);
    const input = issue(models);
    // Before the fix this stopped too, although no variant declares the field.
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: GrantPublicClientAllVariants (PasswordGrant | CodeGrant)',
      'POST /token/exchange: GrantPublicClient (CodeGrant)',
    ]);
    expect(grantLines(spec)).toEqual([
      'Grant { client_secret, note } = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]',
      'GrantPublicClientAllVariants { note } = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]',
      'GrantPublicClient { note } = CodeGrant [code: CodeGrant]',
    ]);
    expect(names(spec)).toEqual([
      'CodeGrant',
      'PasswordGrant',
      'Grant',
      'GrantPublicClientAllVariants',
      'GrantPublicClient',
      'Token',
    ]);
  });

  it.each<[string, string[], string[]]>([
    [
      'the unmarked variant only',
      ['grant_type'],
      [
        'POST /token: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrant)',
        'POST /token/exchange: GrantPublicClient (CodeGrant)',
      ],
    ],
    [
      'the marked variant only',
      [SECRET, 'grant_type'],
      [
        'POST /token: GrantPublicClientAllVariants (PasswordGrant | CodeGrantPublicClient)',
        'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
      ],
    ],
  ])('names the copies the same when %s declares the field', (label, codeFields, expected) => {
    const passwordFields = label.startsWith('the unmarked') ? [SECRET, 'grant_type'] : ['grant_type'];
    const models = withModels([model('CodeGrant', codeFields, PUBLIC), model('PasswordGrant', passwordFields)]);
    const { spec } = narrow(issue(models), undefined, OMIT);
    expect(bodies(spec)).toEqual(expected);
  });

  it('makes no stripped copy when no body model declares the field', () => {
    const models = withModels([model('CodeGrant', ['grant_type'], PUBLIC), model('PasswordGrant', ['grant_type'])]);
    const withOmit = narrow(issue(models), undefined, OMIT);
    expect(withOmit).toEqual(narrow(issue(models)));
    expect(bodies(withOmit.spec)).toEqual([
      'POST /token: Grant (PasswordGrant | CodeGrant)',
      'POST /token/exchange: GrantPublicClient (CodeGrant)',
    ]);
  });

  it('keeps the mapping of each copy on its own variants, and makes none for a component without one', () => {
    const { spec } = narrow(issue(), undefined, OMIT);
    expect(find(spec, 'Grant').discriminator?.mapping).toEqual({ password: 'PasswordGrant', code: 'CodeGrant' });
    expect(find(spec, 'GrantPublicClientAllVariants').discriminator?.mapping).toEqual({
      password: 'PasswordGrantPublicClient',
      code: 'CodeGrantPublicClient',
    });
    expect(find(spec, 'GrantPublicClient').discriminator?.mapping).toEqual({ code: 'CodeGrantPublicClient' });

    const plain = withModels([union('Grant', ['PasswordGrant', 'CodeGrant'], { discriminator: undefined })]);
    const without = narrow(issue(plain), undefined, OMIT).spec;
    expect(bodies(without)).toEqual(EXPECTED_BODIES);
    for (const name of ['Grant', 'GrantPublicClientAllVariants', 'GrantPublicClient']) {
      expect(find(without, name).discriminator).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// How the two senders write the body
// ---------------------------------------------------------------------------

describe('#808: every way the two senders can send the component', () => {
  it('follows a nullable wrapper on each body', () => {
    const input = api([
      svc('Tokens', [
        createToken({ requestBody: nullable(ref('Grant')) }),
        exchangeToken({ requestBody: nullable(ref('Grant')) }),
      ]),
    ]);
    expect(bodies(narrow(input, undefined, OMIT).spec)).toEqual(EXPECTED_BODIES.map((line) => `${line} | null`));
  });

  it('follows the component in one media type of the marked operation and in another of the narrowed one', () => {
    const create = createToken(
      withBodies([
        [JSON_TYPE, ref('Token')],
        [FORM_TYPE, ref('Grant')],
      ]),
    );
    const exchange = exchangeToken(
      withBodies([
        [JSON_TYPE, ref('Grant')],
        [FORM_TYPE, nullable(ref('Grant'))],
      ]),
    );
    const { spec } = narrow(api([svc('Tokens', [create, exchange])]), undefined, OMIT);
    expect(bodies(spec)).toEqual([
      `POST /token: ${JSON_TYPE}: Token; ${FORM_TYPE}: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrantPublicClient)`,
      `POST /token/exchange: ${JSON_TYPE}: GrantPublicClient (CodeGrantPublicClient); ${FORM_TYPE}: GrantPublicClient (CodeGrantPublicClient) | null`,
    ]);
    // The entry that `requestBody` was read from still shares its type with it.
    const kept = allOps(spec)[1];
    expect(kept.requestBodyContents?.[0].type).toBe(kept.requestBody);
    expect(names(spec)).toEqual(names(narrow(issue(), undefined, OMIT).spec));
  });

  it('gives the name of the stripped copy to a component that an inline union of a marked body has as a variant', () => {
    const inline: TypeRef = { kind: 'union', variants: [ref('Grant'), ref('Token')] };
    const input = api([svc('Tokens', [createToken({ requestBody: inline }), exchangeToken()])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: inline (GrantPublicClientAllVariants | Token)',
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
    ]);
    expect(grantLines(spec)).toEqual(grantLines(narrow(issue(), undefined, OMIT).spec));
  });

  it('gives each of two nested union components its two copies', () => {
    // `AnyGrant` has the union component `Grant` as a variant. One narrowed operation sends each.
    const models = withModels([
      model('DeviceGrant', [SECRET, 'grant_type'], PUBLIC),
      union('AnyGrant', ['Grant', 'DeviceGrant']),
    ]);
    const input = api(
      [
        svc('Tokens', [
          createToken({ requestBody: ref('AnyGrant') }),
          exchangeToken(),
          op('post', '/token/device', { requestBody: ref('AnyGrant'), response: ref('AnyGrant') }),
        ]),
      ],
      models,
    );
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: AnyGrantPublicClientAllVariants (GrantPublicClientAllVariants | DeviceGrantPublicClient)',
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
      'POST /token/device: AnyGrantPublicClient (DeviceGrantPublicClient)',
    ]);
    expect(modelLines(spec).filter((line) => / = /.test(line))).toMatchInlineSnapshot(`
      [
        "Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]",
        "GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient]",
        "GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]",
        "AnyGrant = Grant | DeviceGrant [grant: Grant, device: DeviceGrant]",
        "AnyGrantPublicClientAllVariants = GrantPublicClientAllVariants | DeviceGrantPublicClient [grant: GrantPublicClientAllVariants, device: DeviceGrantPublicClient]",
        "AnyGrantPublicClient = DeviceGrantPublicClient [device: DeviceGrantPublicClient]",
      ]
    `);
  });

  it('strips the narrowed copy only, when the marked body reaches the component through a field', () => {
    // `omitFields` reads the models that a body names, not the ones that a field reaches. So the
    // marked operation needs no stripped copy of `Grant`, and the narrowed copy is the only copy.
    const models = withModels([model('Holder', [SECRET, field('grant', ref('Grant'))])]);
    const input = api([svc('Tokens', [createToken({ requestBody: ref('Holder') }), exchangeToken()])], models);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: Holder',
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
    ]);
    expect(modelLines(spec)).toEqual([
      'CodeGrant { client_secret, grant_type }',
      'CodeGrantPublicClient { grant_type }',
      'PasswordGrant { client_secret, grant_type }',
      'Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]',
      'GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]',
      'Token { access_token }',
      'Holder { grant }',
    ]);
  });
});

// ---------------------------------------------------------------------------
// One narrowed operation that reaches the component as written again
// ---------------------------------------------------------------------------

/** Each variant extends the union component itself. */
const extendingModels = (): Model[] =>
  withModels([
    model('CodeGrant', [SECRET, 'grant_type'], { bases: [ref('Grant')], ...PUBLIC }),
    model('PasswordGrant', [SECRET, 'grant_type'], { bases: [ref('Grant')] }),
  ]);

/** `Grant` has the marked union component `Group` as a variant, and `Group` has `Grant` as a variant. */
const mutualModels = (): Model[] =>
  withModels([
    model('DeviceGrant', [SECRET, 'grant_type'], PUBLIC),
    union('Grant', ['PasswordGrant', 'CodeGrant', 'Group']),
    union('Group', ['Grant', 'DeviceGrant'], PUBLIC),
  ]);

describe('#808: one narrowed operation needs the two copies when its body reaches the component again', () => {
  it('gives the two copies when a variant extends the component', () => {
    // No operation is marked as a whole. The narrowed body is `GrantPublicClient (CodeGrant)`, and
    // `CodeGrant` extends `Grant`: omitFields reads the base as written, and the response reads it too.
    // Before the fix this document stopped as the document of the issue did.
    const input = api([svc('Tokens', [exchangeToken()])], extendingModels());
    expect(bodies(narrow(input).spec)).toEqual(['POST /token/exchange: GrantPublicClient (CodeGrant)']);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(['POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)']);
    expect(modelLines(spec)).toMatchInlineSnapshot(`
      [
        "CodeGrant { client_secret, grant_type } extends Grant",
        "CodeGrantPublicClient { grant_type } extends GrantPublicClientAllVariants",
        "PasswordGrant { client_secret, grant_type } extends Grant",
        "PasswordGrantPublicClient { grant_type } extends GrantPublicClientAllVariants",
        "Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]",
        "GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient]",
        "GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]",
        "Token { access_token }",
      ]
    `);
  });

  it.each(['3.0.3', '3.1.0'])(
    'gives the two copies for a document in which each variant is an `allOf` of the component, OpenAPI %s',
    async (openapi) => {
      // The parser reads `allOf: [{ $ref: Grant }, ...]` on a variant of `Grant` as a model that extends `Grant`.
      const doc = issueDoc(openapi);
      const { '/token/exchange': exchange } = doc.paths;
      const polymorphic = {
        ...doc,
        paths: { '/token/exchange': exchange },
        components: {
          schemas: {
            ...doc.components.schemas,
            Grant: {
              oneOf: [schemaRef('PasswordGrant'), schemaRef('CodeGrant')],
              discriminator: { propertyName: 'grant_type' },
            },
            CodeGrant: { allOf: [schemaRef('Grant'), grantSchema('code')], 'x-public-client': true },
            PasswordGrant: { allOf: [schemaRef('Grant'), grantSchema('password')] },
          },
        },
      };
      const input = await parse(polymorphic);
      expect(find(input, 'CodeGrant').bases).toEqual([ref('Grant')]);
      // Before the fix: `Error: public-client: Grant is both request and response surface and would be
      // copied as GrantPublicClient, but a model of that name already exists`, with one kept operation.
      const { spec } = narrow(input, undefined, OMIT);
      expect(primaryBodies(spec)).toEqual(['POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)']);
      expect(modelLines(spec)).toMatchInlineSnapshot(`
        [
          "CodeGrant { client_secret, grant_type } extends Grant",
          "CodeGrantPublicClient { grant_type } extends GrantPublicClientAllVariants",
          "PasswordGrant { client_secret, grant_type } extends Grant",
          "PasswordGrantPublicClient { grant_type } extends GrantPublicClientAllVariants",
          "Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]",
          "GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient]",
          "GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]",
          "Token { access_token }",
        ]
      `);
    },
  );

  it('gives the two copies when two union components have each other as a variant', () => {
    const input = api([svc('Tokens', [exchangeToken()])], mutualModels());
    expect(bodies(narrow(input).spec)).toEqual(['POST /token/exchange: GrantPublicClient (CodeGrant | Group)']);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient | GroupPublicClient)',
    ]);
    expect(modelLines(spec).filter((line) => / = /.test(line))).toMatchInlineSnapshot(`
      [
        "Grant = PasswordGrant | CodeGrant | Group [password: PasswordGrant, code: CodeGrant, group: Group]",
        "GrantPublicClientAllVariants = PasswordGrantPublicClient | CodeGrantPublicClient | GroupPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient, group: GroupPublicClient]",
        "GrantPublicClient = CodeGrantPublicClient | GroupPublicClient [code: CodeGrantPublicClient, group: GroupPublicClient]",
        "Group = Grant | DeviceGrant [grant: Grant, device: DeviceGrant]",
        "GroupPublicClient = GrantPublicClientAllVariants | DeviceGrantPublicClient [grant: GrantPublicClientAllVariants, device: DeviceGrantPublicClient]",
      ]
    `);
  });
});

// ---------------------------------------------------------------------------
// Other readers of the component
// ---------------------------------------------------------------------------

describe('#808: every reader outside the bodies that makes the two copies necessary', () => {
  const token = { response: ref('Token') };

  it.each<[string, Partial<Operation>, Model[]]>([
    ['a response of the marked operation', { response: ref('Grant') }, []],
    ['an error response', { errors: [{ statusCode: 400, type: ref('Grant') }] }, []],
    ['a query parameter', { queryParams: [{ name: 'like', type: ref('Grant'), required: false }] }, []],
    ['a response header', { responseHeaders: [{ name: 'X-Grant', type: ref('Grant'), required: false }] }, []],
    ['a response that is an array of the component', { response: { kind: 'array', items: ref('Grant') } }, []],
    ['a field of a response model', { response: ref('Holder') }, [model('Holder', [field('grant', ref('Grant'))])]],
    [
      'a variant of a response union',
      { response: ref('Result') },
      [union('Result', ['Grant', 'Token'], { discriminator: undefined })],
    ],
    ['a base of a response model', { response: ref('Sub') }, [model('Sub', ['id'], { bases: [ref('Grant')] })]],
    [
      'the discriminator mapping of a response union',
      { response: ref('Result') },
      [
        union('Result', ['Token'], {
          discriminator: { property: 'kind', mapping: { token: 'Token', grant: 'Grant' } },
        }),
      ],
    ],
  ])('makes the two copies when %s reads the component', (_label, reader, extra) => {
    const input = api(
      [svc('Tokens', [createToken(reader), exchangeToken(token)])],
      extra.length > 0 ? withModels(extra) : grants(),
    );
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual(EXPECTED_BODIES);
    expect(grantLines(spec)).toEqual(grantLines(narrow(issue(), undefined, OMIT).spec));
    expect(find(spec, 'Grant')).toBe(find(input, 'Grant'));
  });

  it('makes the two copies when a third operation, marked as a whole, returns the component', () => {
    const listGrants = op('get', '/grants', { ...PUBLIC, response: ref('Grant') });
    const input = api([svc('Tokens', [createToken(), exchangeToken(token), listGrants])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([...EXPECTED_BODIES, 'GET /grants: (none)']);
  });

  it('strips in place when the reader is an operation that the surface drops', () => {
    const dropped = op('get', '/admin/grants', { response: ref('Grant') });
    const input = api([svc('Admin', [dropped]), svc('Tokens', [createToken(), exchangeToken(token)])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: Grant (PasswordGrant | CodeGrant)',
      'POST /token/exchange: GrantPublicClient (CodeGrant)',
    ]);
    expect(modelLines(spec)).toEqual([
      'CodeGrant { grant_type }',
      'PasswordGrant { grant_type }',
      'Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]',
      'GrantPublicClient = CodeGrant [code: CodeGrant]',
      'Token { access_token }',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

describe('#808: split hints follow the stripped variants on the two operations', () => {
  const hints = (): Record<string, OperationHint> => ({
    'POST /token': {
      inferFromClient: [SECRET, 'client_id'],
      split: [
        { name: 'create_with_password', targetVariant: 'PasswordGrant', exposedParams: [SECRET, 'grant_type'] },
        { name: 'create_with_code', targetVariant: 'CodeGrant', defaults: { [SECRET]: 's', grant_type: 'code' } },
      ],
    },
    'POST /token/exchange': {
      defaults: { [SECRET]: 's' },
      split: [
        { name: 'exchange_password', targetVariant: 'PasswordGrant' },
        { name: 'exchange_code', targetVariant: 'CodeGrant', inferFromClient: [SECRET], optionalParams: [SECRET] },
      ],
    },
  });

  it('targets the one stripped model of each variant, and each target is a variant of the body', () => {
    const { spec, operationHints } = narrow(issue(), hints(), OMIT);
    expect(operationHints).toEqual({
      'POST /token': {
        inferFromClient: ['client_id'],
        split: [
          { name: 'create_with_password', targetVariant: 'PasswordGrantPublicClient', exposedParams: ['grant_type'] },
          { name: 'create_with_code', targetVariant: 'CodeGrantPublicClient', defaults: { grant_type: 'code' } },
        ],
      },
      'POST /token/exchange': {
        defaults: {},
        split: [
          { name: 'exchange_code', targetVariant: 'CodeGrantPublicClient', inferFromClient: [], optionalParams: [] },
        ],
      },
    });
    for (const kept of allOps(spec)) {
      const body = kept.requestBody as { name: string };
      const variants = find(spec, body.name).variants?.map((v) => show(v, []));
      for (const wrapper of operationHints?.[keyOf(kept)]?.split ?? [])
        expect(variants).toContain(wrapper.targetVariant);
    }
  });

  it('keeps the targets as written without omitFields', () => {
    const { operationHints } = narrow(issue(), hints());
    expect(operationHints?.['POST /token']?.split?.map((s) => s.targetVariant)).toEqual(['PasswordGrant', 'CodeGrant']);
    expect(operationHints?.['POST /token/exchange']?.split?.map((s) => s.targetVariant)).toEqual(['CodeGrant']);
  });
});

// ---------------------------------------------------------------------------
// A name that the document has
// ---------------------------------------------------------------------------

describe('#808: a document that already has a model with the name of a copy', () => {
  it('stops when the document has the name of the stripped copy, and names both models', () => {
    const input = issue(withModels([model('GrantPublicClientAllVariants', ['taken'])]));
    expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrowErrorMatchingInlineSnapshot(
      `[Error: public-client: Grant is both request and response surface and would be copied as GrantPublicClientAllVariants, but a model of that name already exists]`,
    );
    // The narrowed copy is the only copy without omitFields, so that run does not stop.
    const { spec } = narrow(input);
    expect(bodies(spec)[1]).toBe('POST /token/exchange: GrantPublicClient (CodeGrant)');
    expect(find(spec, 'GrantPublicClientAllVariants')).toBe(find(input, 'GrantPublicClientAllVariants'));
  });

  /** An enum of the document. */
  const enumNamed = (name: string) => ({ name, values: [{ name: 'FAST', value: 'fast' }] });
  /** The operations of a document that has the narrowed sender, the marked sender, or the two. */
  const sendersOf = (senders: Senders): Operation[] =>
    senders === 'narrowed'
      ? [exchangeToken()]
      : senders === 'marked'
        ? [createToken({ response: ref('Grant') })]
        : [createToken({ response: ref('Grant') }), exchangeToken()];

  it.each(ENUM_CLASHES)(
    'stops when the document has an enum with the name of %s, and names the enum',
    (_label, enumName, senders, options, message) => {
      // An emitter can write models and enums into one namespace: a copy must not take the name of an enum.
      const input: ApiSpec = { ...api([svc('Tokens', sendersOf(senders))]), enums: [enumNamed(enumName)] };
      expect(() => toPublicClientSurface(input, undefined, options)).toThrow(message);
    },
  );

  it('stops on an enum with the name of the copy of a base', () => {
    const input: ApiSpec = { ...issue(baseModels()), enums: [enumNamed('CredentialsPublicClient')] };
    expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrowErrorMatchingInlineSnapshot(
      `[Error: public-client: Credentials is both request and response surface and would be copied as CredentialsPublicClient, but an enum of that name already exists]`,
    );
  });

  it('names the model when a model and an enum of the document both have the name of a copy', () => {
    const input: ApiSpec = {
      ...issue(withModels([model('GrantPublicClient', ['taken'])])),
      enums: [enumNamed('GrantPublicClient')],
    };
    expect(() => toPublicClientSurface(input, undefined)).toThrow('but a model of that name already exists');
  });

  it('does not stop on an enum with a name that no copy of the run needs, and a second run changes nothing', () => {
    // `GrantPublicClientAllVariants` is the name of a copy only when a body sends the narrowed copy and
    // a field is omitted. `TokenPublicClient` and `GrantMode` are the name of no copy here.
    const enums = [enumNamed(ENUM_NAME), enumNamed('TokenPublicClient'), enumNamed('GrantMode')];
    const withoutOmit = narrow({ ...issue(), enums });
    expect(bodies(withoutOmit.spec)[1]).toBe('POST /token/exchange: GrantPublicClient (CodeGrant)');
    expect(withoutOmit.spec.enums).toBe(enums);
    const marked: ApiSpec = { ...api([svc('Tokens', sendersOf('marked'))]), enums };
    const { spec } = narrow(marked, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: GrantPublicClient (PasswordGrantPublicClient | CodeGrantPublicClient)',
    ]);
    expect(spec.enums).toBe(enums);
    // The surface of the issue with enums that no copy needs: three runs give one result.
    const free = [enumNamed('TokenPublicClient'), enumNamed('GrantMode')];
    const once = narrow({ ...issue(), enums: free }, undefined, OMIT);
    expect(bodies(once.spec)).toEqual(EXPECTED_BODIES);
    const thrice = toPublicClientSurface(
      toPublicClientSurface(once.spec, once.operationHints, OMIT).spec,
      once.operationHints,
      OMIT,
    );
    expect(thrice).toEqual(once);
    expect(new Set([...names(once.spec), ...free.map((e) => e.name)]).size).toBe(once.spec.models.length + free.length);
  });

  it('stops when the document has the name of the narrowed copy, with and without omitFields', () => {
    const input = issue(withModels([model('GrantPublicClient', ['taken'])]));
    const text =
      'public-client: Grant is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as GrantPublicClient, but a model of that name already exists';
    expect(() => toPublicClientSurface(input, undefined)).toThrow(text);
    expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrow(text);
  });

  it('stops on the first name, as before, when no narrowed body sends the component', () => {
    const marked = (models: Model[]): ApiSpec =>
      api([svc('Tokens', [createToken({ response: ref('Grant') })])], models);
    expect(() =>
      toPublicClientSurface(marked(withModels([model('GrantPublicClient', ['taken'])])), undefined, OMIT),
    ).toThrowErrorMatchingInlineSnapshot(
      `[Error: public-client: Grant is both request and response surface and would be copied as GrantPublicClient, but a model of that name already exists]`,
    );
    // The second name is not needed there: a model of that name in the document changes nothing.
    const input = marked(withModels([model('GrantPublicClientAllVariants', ['taken'])]));
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: GrantPublicClient (PasswordGrantPublicClient | CodeGrantPublicClient)',
    ]);
    expect(find(spec, 'GrantPublicClientAllVariants')).toBe(find(input, 'GrantPublicClientAllVariants'));
  });

  it('stops when the document has the name of the stripped copy of a variant', () => {
    const input = issue(withModels([model('CodeGrantPublicClient', ['taken'])]));
    expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrow(
      'public-client: CodeGrant is both request and response surface and would be copied as CodeGrantPublicClient, but a model of that name already exists',
    );
  });

  it('does not take a copy of an earlier run for a model that needs a copy again', () => {
    // The surface holds the three forms. A second run, and a third, make no copy and do not stop.
    const once = toPublicClientSurface(issue(), undefined, OMIT);
    const twice = toPublicClientSurface(once.spec, once.operationHints, OMIT);
    const thrice = toPublicClientSurface(twice.spec, twice.operationHints, OMIT);
    expect(twice).toEqual(once);
    expect(thrice).toEqual(once);
    expect(names(thrice.spec)).toEqual(names(once.spec));
  });
});

// ---------------------------------------------------------------------------
// What must not change
// ---------------------------------------------------------------------------

describe('#808: a component that needs one copy keeps the name `<Name>PublicClient`', () => {
  const token = { response: ref('Token') };

  it('names the stripped copy `<Name>PublicClient` when only an operation marked as a whole sends the component', () => {
    const input = api([svc('Tokens', [createToken({ response: ref('Grant') })])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: GrantPublicClient (PasswordGrantPublicClient | CodeGrantPublicClient)',
    ]);
    expect(grantLines(spec)).toEqual([
      'Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]',
      'GrantPublicClient = PasswordGrantPublicClient | CodeGrantPublicClient [password: PasswordGrantPublicClient, code: CodeGrantPublicClient]',
    ]);
  });

  it('names the stripped copy `<Name>PublicClient` for a component that has no marked variant', () => {
    const models = withModels([model('CodeGrant', [SECRET, 'grant_type'])]);
    const input = api([svc('Tokens', [createToken({ response: ref('Grant') })])], models);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: GrantPublicClient (PasswordGrantPublicClient | CodeGrantPublicClient)',
    ]);
    expect(names(spec).some((name) => name.endsWith(PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX))).toBe(false);
  });

  it('names the narrowed copy `<Name>PublicClient` when only a narrowed body sends the component', () => {
    const { spec } = narrow(api([svc('Tokens', [exchangeToken()])]), undefined, OMIT);
    expect(bodies(spec)).toEqual(['POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)']);
    expect(grantLines(spec)).toEqual([
      'Grant = PasswordGrant | CodeGrant [password: PasswordGrant, code: CodeGrant]',
      'GrantPublicClient = CodeGrantPublicClient [code: CodeGrantPublicClient]',
    ]);
  });

  it('makes no stripped copy of the component when no response reads it', () => {
    const { spec } = narrow(api([svc('Tokens', [createToken(), exchangeToken(token)])]), undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: Grant (PasswordGrant | CodeGrant)',
      'POST /token/exchange: GrantPublicClient (CodeGrant)',
    ]);
    expect(names(spec)).toEqual(['CodeGrant', 'PasswordGrant', 'Grant', 'GrantPublicClient', 'Token']);
  });

  it('copies only the variant when a response returns that variant alone', () => {
    const input = api([svc('Tokens', [createToken(), exchangeToken({ response: ref('CodeGrant') })])]);
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: Grant (PasswordGrant | CodeGrantPublicClient)',
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
    ]);
    expect(names(spec)).toEqual([
      'CodeGrant',
      'CodeGrantPublicClient',
      'PasswordGrant',
      'Grant',
      'GrantPublicClient',
      'Token',
    ]);
  });

  it('makes one copy when one of the two senders writes its union inline', () => {
    const inline = (): TypeRef => ({ kind: 'union', variants: [ref('PasswordGrant'), ref('CodeGrant')] });
    // The marked operation writes the union inline: the narrowed copy is the only copy of `Grant`.
    const markedInline = narrow(
      api([svc('Tokens', [createToken({ requestBody: inline() }), exchangeToken()])]),
      undefined,
      OMIT,
    );
    expect(bodies(markedInline.spec)).toEqual([
      'POST /token: inline (PasswordGrantPublicClient | CodeGrantPublicClient)',
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
    ]);
    // The narrowed operation writes the union inline: the stripped copy is the only copy of `Grant`.
    const narrowedInline = narrow(
      api([svc('Tokens', [createToken(), exchangeToken({ requestBody: inline() })])]),
      undefined,
      OMIT,
    );
    expect(bodies(narrowedInline.spec)).toEqual([
      'POST /token: GrantPublicClient (PasswordGrantPublicClient | CodeGrantPublicClient)',
      'POST /token/exchange: inline (CodeGrantPublicClient)',
    ]);
    for (const { spec } of [markedInline, narrowedInline]) {
      expect(names(spec).some((name) => name.endsWith(PUBLIC_CLIENT_ALL_VARIANTS_COPY_SUFFIX))).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Oracles over every document above
// ---------------------------------------------------------------------------

const baseModels = (): Model[] => {
  const inherited = { ...field(SECRET), inheritedFrom: ref('Credentials') };
  return withModels([
    model('Credentials', [SECRET, 'client_id']),
    model('CodeGrant', [inherited, 'grant_type'], { bases: [ref('Credentials')], ...PUBLIC }),
    model('PasswordGrant', [inherited, 'grant_type'], { bases: [ref('Credentials')] }),
    model('Account', ['id'], { bases: [ref('Credentials')] }),
  ]);
};
const nestedModels = (): Model[] =>
  withModels([model('DeviceGrant', [SECRET, 'grant_type'], PUBLIC), union('AnyGrant', ['Grant', 'DeviceGrant'])]);
const formModels = (): Model[] =>
  withModels([
    model('FormCode', [SECRET, 'grant_type']),
    model('FormPassword', [SECRET, 'grant_type']),
    union('FormGrant', ['FormPassword', 'FormCode']),
  ]);
const inlineGrant = (): TypeRef => ({ kind: 'union', variants: [ref('PasswordGrant'), ref('CodeGrant')] });
const tokenResponse = { response: ref('Token') };

const documents: [string, ApiSpec][] = [
  ['the issue', issue()],
  ['narrowed first', api([svc('Tokens', [exchangeToken(), createToken()])])],
  ['two services', api([svc('Exchange', [exchangeToken()]), svc('Tokens', [createToken()])])],
  [
    'nullable bodies',
    api([
      svc('Tokens', [
        createToken({ requestBody: nullable(ref('Grant')) }),
        exchangeToken({ requestBody: nullable(ref('Grant')) }),
      ]),
    ]),
  ],
  [
    'a second media type',
    api([
      svc('Tokens', [
        createToken(
          withBodies([
            [JSON_TYPE, ref('Token')],
            [FORM_TYPE, ref('Grant')],
          ]),
        ),
        exchangeToken(
          withBodies([
            [JSON_TYPE, ref('Grant')],
            [FORM_TYPE, nullable(ref('Grant'))],
          ]),
        ),
      ]),
    ]),
  ],
  ['the field on a base', issue(baseModels())],
  [
    'the field on a base that a response model extends too',
    api([svc('Tokens', [createToken({ response: ref('Account') }), exchangeToken()])], baseModels()),
  ],
  [
    'the field on the component',
    issue(withModels([union('Grant', ['PasswordGrant', 'CodeGrant'], { fields: [field(SECRET), field('note')] })])),
  ],
  ['each variant carries the mark', issue(withModels([model('PasswordGrant', [SECRET, 'grant_type'], PUBLIC)]))],
  [
    'two marked senders, two narrowed senders',
    api([
      svc('Tokens', [
        exchangeToken(),
        createToken(),
        op('put', '/token', { ...PUBLIC, requestBody: nullable(ref('Grant')), response: ref('Token') }),
      ]),
      svc('Refresh', [op('post', '/token/refresh', { requestBody: ref('Grant'), response: ref('Token') })]),
    ]),
  ],
  [
    'nested union components',
    api(
      [
        svc('Tokens', [
          createToken({ requestBody: ref('AnyGrant') }),
          exchangeToken(),
          op('post', '/token/device', { requestBody: ref('AnyGrant'), response: ref('AnyGrant') }),
        ]),
      ],
      nestedModels(),
    ),
  ],
  [
    'a response returns the marked variant alone',
    api([svc('Tokens', [createToken(), exchangeToken({ response: ref('CodeGrant') })])]),
  ],
  [
    'a response returns the unmarked variant alone',
    api([svc('Tokens', [createToken({ response: ref('PasswordGrant') }), exchangeToken(tokenResponse)])]),
  ],
  [
    'an error response reads the component',
    api([
      svc('Tokens', [createToken({ errors: [{ statusCode: 400, type: ref('Grant') }] }), exchangeToken(tokenResponse)]),
    ]),
  ],
  ['no response reads the component', api([svc('Tokens', [createToken(), exchangeToken(tokenResponse)])])],
  ['no marked sender', api([svc('Tokens', [exchangeToken()])])],
  ['no narrowed sender', api([svc('Tokens', [createToken({ response: ref('Grant') })])])],
  [
    'the marked sender writes the union inline',
    api([svc('Tokens', [createToken({ requestBody: inlineGrant() }), exchangeToken()])]),
  ],
  [
    'the narrowed sender writes the union inline',
    api([svc('Tokens', [createToken(), exchangeToken({ requestBody: inlineGrant() })])]),
  ],
  ['a variant extends the component', issue(extendingModels())],
  ['two union components have each other as a variant', issue(mutualModels())],
  [
    'a media type of the narrowed body keeps no variant',
    api(
      [
        svc('Tokens', [
          createToken({ requestBody: ref('FormGrant'), response: ref('FormGrant') }),
          exchangeToken(
            withBodies([
              [JSON_TYPE, ref('Grant')],
              [FORM_TYPE, ref('FormGrant')],
            ]),
          ),
        ]),
      ],
      formModels(),
    ),
  ],
];

const splitHints = (input: ApiSpec): Record<string, OperationHint> =>
  Object.fromEntries(
    allOps(input).map((o) => [
      keyOf(o),
      {
        inferFromClient: [SECRET],
        defaults: { [SECRET]: 's', grant_type: 'x' },
        split: [
          { name: 'with_password', targetVariant: 'PasswordGrant', exposedParams: [SECRET] },
          { name: 'with_code', targetVariant: 'CodeGrant', optionalParams: [SECRET] },
        ],
      },
    ]),
  );

describe.each<[string, PublicClientOptions]>([
  ['without omitFields', {}],
  ["with omitFields: ['client_secret']", OMIT],
])('#808: what each operation gets, for every document, %s', (_label, options) => {
  it.each(documents)('%s: each operation sends the body that it sends alone, the names aside', (_name, input) => {
    const hints = splitHints(input);
    const { spec, operationHints } = narrow(input, hints, options);
    for (const kept of allOps(spec)) {
      const key = keyOf(kept);
      const alone = narrow(only(input, key), hints, options);
      const aloneOp = allOps(alone.spec)[0];
      expect(bodyRefs(kept).map((entry) => shapeOf(entry, spec.models))).toEqual(
        bodyRefs(aloneOp).map((entry) => shapeOf(entry, alone.spec.models)),
      );
      expect(kept.requestBodyContentTypes).toEqual(aloneOp.requestBodyContentTypes);
      // The hint is the hint of the operation alone, the names of the targets aside.
      const withoutTargets = (hint?: OperationHint) => hint?.split?.map(({ targetVariant: _target, ...rest }) => rest);
      expect(withoutTargets(operationHints?.[key])).toEqual(withoutTargets(alone.operationHints?.[key]));
      expect({ ...operationHints?.[key], split: undefined }).toEqual({
        ...alone.operationHints?.[key],
        split: undefined,
      });
    }
  });

  it.each(documents)('%s: omitFields removes fields and changes names, and nothing else', (_name, input) => {
    const hints = splitHints(input);
    const { spec } = narrow(input, hints, options);
    const plain = narrow(input, hints).spec;
    const omitted = options.omitFields ?? [];
    for (const kept of allOps(spec)) {
      const plainOp = allOps(plain).find((o) => keyOf(o) === keyOf(kept))!;
      expect(bodyRefs(kept).map((entry) => shapeOf(entry, spec.models))).toEqual(
        bodyRefs(plainOp).map((entry) => withoutFields(shapeOf(entry, plain.models), omitted)),
      );
    }
  });

  it.each(documents)('%s: each reader outside the bodies reads the models of the input', (_name, input) => {
    const { spec } = narrow(input, undefined, options);
    for (const kept of allOps(spec)) {
      const original = allOps(input).find((o) => keyOf(o) === keyOf(kept))!;
      const { requestBody: _body, requestBodyContents: _contents, ...rest } = original;
      expect(withoutBody(kept)).toEqual(withoutBody(original));
      for (const name of reach(collectOperationTypeRefs(rest as Operation), input.models)) {
        expect(find(spec, name)).toBe(find(input, name));
      }
    }
  });

  it.each(documents)('%s: no body model keeps an omitted field, and each name is one model', (_name, input) => {
    const { spec } = narrow(input, undefined, options);
    expect(new Set(names(spec)).size).toBe(spec.models.length);
    for (const kept of allOps(spec)) {
      for (const m of bodyChain(kept, spec.models)) {
        expect(m.fields.filter((f) => options.omitFields?.includes(f.name))).toEqual([]);
      }
    }
  });

  it.each(documents)('%s: the reversed document gives the same names', (_name, input) => {
    const hints = splitHints(input);
    expect(sorted(narrow(reversedDocument(input), hints, options))).toEqual(sorted(narrow(input, hints, options)));
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe('#808: a narrowed copy that no body sends', () => {
  // The form body of the narrowed operation has no marked variant, so the run drops that entry.
  // Pass 2 made the narrowed copy of `FormGrant` for it: a model with no variant and no reader.
  const dropped = (exchangeBodies: [string, TypeRef][]): ApiSpec =>
    api(
      [
        svc('Tokens', [
          createToken({ requestBody: ref('FormGrant'), response: ref('FormGrant') }),
          exchangeToken({ ...withBodies(exchangeBodies), response: ref('Token') }),
        ]),
      ],
      formModels(),
    );
  const written = (): ApiSpec =>
    dropped([
      [JSON_TYPE, ref('Grant')],
      [FORM_TYPE, ref('FormGrant')],
    ]);
  /** The same document with the dropped media type deleted by hand. */
  const byHand = (): ApiSpec => dropped([[JSON_TYPE, ref('Grant')]]);

  it('gives its name to the stripped copy: the surface needs one copy of the component', () => {
    // Before the fix the run stopped on the name of the copy that no body sends.
    const { spec } = narrow(written(), undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: FormGrantPublicClient (FormPasswordPublicClient | FormCodePublicClient)',
      `POST /token/exchange: ${JSON_TYPE}: Grant (CodeGrant)`,
    ]);
    expect(names(spec).filter((name) => name.startsWith('FormGrant'))).toEqual(['FormGrant', 'FormGrantPublicClient']);
    // The surface is the surface of the document without that media type.
    expect(narrow(written(), undefined, OMIT)).toEqual(narrow(byHand(), undefined, OMIT));
  });

  it('stays in the models when no stripped copy takes its name, as before', () => {
    const without = narrow(written()).spec;
    expect(bodies(without)).toEqual([
      'POST /token: FormGrant (FormPassword | FormCode)',
      `POST /token/exchange: ${JSON_TYPE}: Grant (CodeGrant)`,
    ]);
    expect(find(without, 'FormGrantPublicClient').variants).toEqual([]);
    // No response reads `FormGrant` here, so omitFields strips it in place and needs no copy.
    const noReader = api(
      [
        svc('Tokens', [
          createToken({ requestBody: ref('FormGrant') }),
          exchangeToken({
            ...withBodies([
              [JSON_TYPE, ref('Grant')],
              [FORM_TYPE, ref('FormGrant')],
            ]),
            response: ref('Token'),
          }),
        ]),
      ],
      formModels(),
    );
    const { spec } = narrow(noReader, undefined, OMIT);
    expect(bodies(spec)[0]).toBe('POST /token: FormGrant (FormPassword | FormCode)');
    expect(find(spec, 'FormGrantPublicClient').variants).toEqual([]);
    // The engine prunes it: no operation reaches it.
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect(reachable.models.has('FormGrantPublicClient')).toBe(false);
  });
});

describe('#808: left as it is', () => {
  it('keeps two models for a component of which each variant carries the mark', () => {
    // The two copies have the same variants. They stay two models: a second run reads the body of
    // the marked operation as written, and must not narrow or copy it again.
    const models = withModels([model('PasswordGrant', [SECRET, 'grant_type'], PUBLIC)]);
    const { spec } = narrow(issue(models), undefined, OMIT);
    expect(bodies(spec)).toEqual([
      'POST /token: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrantPublicClient)',
      'POST /token/exchange: GrantPublicClient (PasswordGrantPublicClient | CodeGrantPublicClient)',
    ]);
  });

  it('stops, as before, when a surface narrowed without omitFields is narrowed again with it', () => {
    // The stability of the result is for the same options. The first run made `GrantPublicClient`;
    // for the second run it is a model of the document, and the name is the one the stripped copy needs.
    const once = toPublicClientSurface(issue(), undefined);
    expect(() => toPublicClientSurface(once.spec, once.operationHints, OMIT)).toThrow(
      'public-client: Grant is both request and response surface and would be copied as GrantPublicClient, but a model of that name already exists',
    );
  });
});
