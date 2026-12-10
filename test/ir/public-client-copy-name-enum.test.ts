import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import type { ParseOptions } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { resolveCommand } from '../../src/cli/resolve.js';
import { verifyCommand } from '../../src/cli/verify.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Enum, Field, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Follow-up of #813 (issue #808): a request-only copy took the name of an
 * enum of the document. The run refused a copy name that a model of the
 * document has. For an enum it refused the second name only
 * (`<Name>PublicClientAllVariants`). Thus a document with an enum named
 * `GrantPublicClient` gave a surface with a model and an enum of that one
 * name, and an emitter that writes the two into one namespace wrote one
 * file over the other.
 *
 * Now each copy name goes through one check against the types of the
 * document: the models and the enums.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PUBLIC = { extensions: { 'x-public-client': true } };
const SECRET = 'client_secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const JSON_TYPE = 'application/json';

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

/** `CodeGrant` carries the mark; `PasswordGrant` does not. Each declares `client_secret`. */
const grants = (): Model[] => [
  model('CodeGrant', [SECRET, 'grant_type'], PUBLIC),
  model('PasswordGrant', [SECRET, 'grant_type']),
  union('Grant', ['PasswordGrant', 'CodeGrant']),
  model('Token', ['access_token']),
];

/** The same, but a base of the two variants declares `client_secret`. */
const grantsWithBase = (): Model[] => {
  const inherited = { ...field(SECRET), inheritedFrom: ref('Credentials') };
  return [
    model('Credentials', [SECRET]),
    model('CodeGrant', [inherited, 'grant_type'], { ...PUBLIC, bases: [ref('Credentials')] }),
    model('PasswordGrant', [inherited, 'grant_type'], { bases: [ref('Credentials')] }),
    union('Grant', ['PasswordGrant', 'CodeGrant']),
    model('Token', ['access_token']),
  ];
};

/** The operation marked as a whole: it sends `Grant` with every variant. */
const createToken = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/token', { ...PUBLIC, requestBody: ref('Grant'), response: ref('Token'), ...extra });

/** The operation kept through `CodeGrant`: it sends `Grant` narrowed, and returns `Grant`. */
const exchangeToken = (extra: Partial<Operation> = {}): Operation =>
  op('post', '/token/exchange', { requestBody: ref('Grant'), response: ref('Grant'), ...extra });

function api(services: Service[], models: Model[] = grants(), enums: Enum[] = []): ApiSpec {
  return {
    name: 'Tokens',
    version: '1.0.0',
    baseUrl: 'https://api.test.com',
    services,
    models,
    enums,
    sdk: defaultSdkBehavior(),
  };
}

/** An enum of the document. */
const enumNamed = (name: string): Enum => ({ name, values: [{ name: 'A', value: 'a' }] });

/** The document of #808, as IR. */
const issue = (models: Model[] = grants(), enums: Enum[] = []): ApiSpec =>
  api([svc('Tokens', [createToken(), exchangeToken()])], models, enums);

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

const names = (spec: ApiSpec): string[] => spec.models.map((m) => m.name);
const enumNames = (spec: ApiSpec): string[] => spec.enums.map((e) => e.name);
/** The names that a model and an enum of `spec` both have. */
const sharedNames = (spec: ApiSpec): string[] => names(spec).filter((name) => enumNames(spec).includes(name));
/** The models that the run added to `input`: the copies. */
const copiesOf = (input: ApiSpec, surface: PublicClientSurface): string[] =>
  names(surface.spec).filter((name) => !names(input).includes(name));

function show(type: TypeRef | undefined, models: Model[]): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner, models)} | null`;
  if (type.kind === 'model') {
    const variants = models.find((m) => m.name === type.name)?.variants;
    return variants ? `${type.name} (${variants.map((v) => show(v, [])).join(' | ')})` : type.name;
  }
  return type.kind;
}

/** One line per kept operation: the body that `requestBody` is, with the variants its union has. */
const bodies = (spec: ApiSpec): string[] =>
  spec.services
    .flatMap((s) => s.operations)
    .map((o) => `${o.httpMethod.toUpperCase()} ${o.path}: ${show(o.requestBody, spec.models)}`);

/** `spec` with the services, the operations, the models and the enums in the other order. */
function reversedDocument(spec: ApiSpec): ApiSpec {
  return {
    ...spec,
    services: [...spec.services].reverse().map((s) => ({ ...s, operations: [...s.operations].reverse() })),
    models: [...spec.models].reverse(),
    enums: [...spec.enums].reverse(),
  };
}

/** The end of the message of a run that stops on the enum named `name`. */
const onEnum = (name: string): string => `would be copied as ${name}, but an enum of that name already exists`;

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-copy-name-enum-'));
  dirs.push(dir);
  const file = path.join(dir, 'repro.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

const parse = async (doc: unknown, options?: ParseOptions): Promise<ApiSpec> => parseSpec(await writeDoc(doc), options);

/** A `schemaNameTransform` that gives the schema named `from` the name `to`. */
const renamed = (from: string, to: string): ParseOptions => ({
  schemaNameTransform: (name) => (name === from ? to : name),
});

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: unknown) => ({ content: { [JSON_TYPE]: { schema } } });
const okResponse = (schema: unknown) => ({ 200: { description: 'ok', ...jsonContent(schema) } });
const grantSchema = (type: string, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  required: [SECRET, 'grant_type'],
  properties: { [SECRET]: { type: 'string' }, grant_type: { type: 'string', enum: [type] } },
  ...extra,
});
const ENUM_SCHEMA = { type: 'string', enum: ['a', 'b'] };

/**
 * Which operations send `Grant`:
 *
 * - `both`: the two operations of #808. `createToken` carries the mark and returns `Token`;
 *   `exchangeToken` is kept through `CodeGrant` and returns `Grant`.
 * - `narrowed`: `exchangeToken` only.
 * - `marked`: `createToken` only, and it returns `Grant`.
 * - `in place`: `exchangeToken` only, and it returns `Token`. No reader reads `Grant` as written.
 */
type Senders = 'both' | 'narrowed' | 'marked' | 'in place';

/**
 * How a kept operation reads the enum, so that the surface keeps it: a field of the `Token`
 * response (a marked `getToken` returns `Token`), or a query parameter of each sender.
 */
type Reader = 'response' | 'parameter';

/** The document of #808 with one more component: an enum named `enumName`, which a kept operation reads. */
function enumDoc(openapi: string, enumName: string, senders: Senders = 'both', reader: Reader = 'response') {
  const parameters = reader === 'parameter' ? [{ name: 'mode', in: 'query', schema: schemaRef(enumName) }] : [];
  const createToken = {
    operationId: 'createToken',
    tags: ['Tokens'],
    'x-public-client': true,
    parameters,
    requestBody: jsonContent(schemaRef('Grant')),
    responses: okResponse(schemaRef(senders === 'marked' ? 'Grant' : 'Token')),
  };
  const exchangeToken = {
    operationId: 'exchangeToken',
    tags: ['Tokens'],
    parameters,
    requestBody: jsonContent(schemaRef('Grant')),
    responses: okResponse(schemaRef(senders === 'in place' ? 'Token' : 'Grant')),
  };
  const getToken = {
    operationId: 'getToken',
    tags: ['Tokens'],
    'x-public-client': true,
    responses: okResponse(schemaRef('Token')),
  };
  return {
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      ...(senders === 'both' || senders === 'marked' ? { '/token': { post: createToken } } : {}),
      ...(senders === 'marked' ? {} : { '/token/exchange': { post: exchangeToken } }),
      '/token/info': { get: getToken },
    },
    components: {
      schemas: {
        CodeGrant: grantSchema('code', { 'x-public-client': true }),
        PasswordGrant: grantSchema('password'),
        Grant: { oneOf: [schemaRef('PasswordGrant'), schemaRef('CodeGrant')] },
        Token: {
          type: 'object',
          properties: {
            access_token: { type: 'string' },
            ...(reader === 'response' ? { mode: schemaRef(enumName) } : {}),
          },
        },
        [enumName]: ENUM_SCHEMA,
      },
    },
  };
}

const reversedRecord = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).reverse());

/** A document of `enumDoc` with the paths, the components and the variants of `Grant` in the other order. */
function swappedDoc(doc: ReturnType<typeof enumDoc>) {
  const { Grant, ...schemas } = doc.components.schemas;
  return {
    ...doc,
    paths: reversedRecord(doc.paths),
    components: { schemas: reversedRecord({ ...schemas, Grant: { oneOf: [...Grant.oneOf].reverse() } }) },
  };
}

/**
 * A document in which the parser gives the name of a copy to an inline enum. `App.public_client`
 * is an inline enum, and the parser names it `AppPublicClient`. `App` declares `client_secret`,
 * and the one operation carries the mark, sends `App` and returns it.
 */
function appDoc(openapi: string) {
  return {
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/apps': {
        post: {
          operationId: 'createApp',
          tags: ['Apps'],
          'x-public-client': true,
          requestBody: jsonContent(schemaRef('App')),
          responses: okResponse(schemaRef('App')),
        },
      },
    },
    components: {
      schemas: {
        App: {
          type: 'object',
          properties: {
            [SECRET]: { type: 'string' },
            public_client: { type: 'string', enum: ['native', 'browser'] },
          },
        },
      },
    },
  };
}

/**
 * Each copy name that an enum component can have: the copy, the name of the enum, the senders
 * of the document, the options, and the message of the run.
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
    'the narrowed copy, with omitFields',
    'GrantPublicClient',
    'narrowed',
    OMIT,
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
    'the stripped copy of a variant without the mark',
    'PasswordGrantPublicClient',
    'marked',
    OMIT,
    'public-client: PasswordGrant is both request and response surface and would be copied as PasswordGrantPublicClient, but an enum of that name already exists',
  ],
  [
    'the stripped copy with every variant',
    'GrantPublicClientAllVariants',
    'both',
    OMIT,
    'public-client: Grant is both request and response surface and would be copied as GrantPublicClientAllVariants, but an enum of that name already exists',
  ],
];

/**
 * Each document in which an enum component has a name of the form `<Name>PublicClient` or
 * `<Name>PublicClientAllVariants`, and the run makes no copy of that name: the name of the enum,
 * the senders, the options, and the bodies of the surface.
 */
const NO_COPY: [string, string, Senders, PublicClientOptions, string[]][] = [
  [
    'narrows `Grant` in place',
    'GrantPublicClient',
    'in place',
    {},
    ['POST /token/exchange: Grant (CodeGrant)', 'GET /token/info: (none)'],
  ],
  [
    'narrows `Grant` in place and strips it in place',
    'GrantPublicClient',
    'in place',
    OMIT,
    ['POST /token/exchange: Grant (CodeGrant)', 'GET /token/info: (none)'],
  ],
  [
    'keeps the body of a marked operation as written',
    'GrantPublicClient',
    'marked',
    {},
    ['POST /token: Grant (PasswordGrant | CodeGrant)', 'GET /token/info: (none)'],
  ],
  [
    'needs the first name only',
    'GrantPublicClientAllVariants',
    'both',
    {},
    [
      'POST /token: Grant (PasswordGrant | CodeGrant)',
      'POST /token/exchange: GrantPublicClient (CodeGrant)',
      'GET /token/info: (none)',
    ],
  ],
  [
    'copies the variants and `Grant`, and not `Token`',
    'TokenPublicClient',
    'both',
    OMIT,
    [
      'POST /token: GrantPublicClientAllVariants (PasswordGrantPublicClient | CodeGrantPublicClient)',
      'POST /token/exchange: GrantPublicClient (CodeGrantPublicClient)',
      'GET /token/info: (none)',
    ],
  ],
];

/**
 * Each way to write an enum that the parser names `GrantPublicClient`: the key of the component,
 * and the schema for OAS 3.0 and for OAS 3.1.
 */
const ENUM_SPELLINGS: [string, string, (openapi: string) => unknown][] = [
  ['the key `grant_public_client`', 'grant_public_client', () => ENUM_SCHEMA],
  ['the key `grantPublicClient`', 'grantPublicClient', () => ENUM_SCHEMA],
  ['the key `Grant.PublicClient`', 'Grant.PublicClient', () => ENUM_SCHEMA],
  ['an integer enum', 'GrantPublicClient', () => ({ type: 'integer', enum: [1, 2] })],
  [
    'a nullable enum',
    'GrantPublicClient',
    (openapi) =>
      openapi.startsWith('3.0') ? { ...ENUM_SCHEMA, nullable: true } : { oneOf: [ENUM_SCHEMA, { type: 'null' }] },
  ],
  [
    'an enum of one value, or a `oneOf` of `const` schemas',
    'GrantPublicClient',
    (openapi) =>
      openapi.startsWith('3.0') ? { type: 'string', enum: ['a'] } : { oneOf: [{ const: 'a' }, { const: 'b' }] },
  ],
];

/**
 * Each component with the key `GrantPublicClient`, or a key near it, that gives no type of that
 * name in the IR: the components of the document beside the grants, and the key that the `mode`
 * parameter refers to.
 */
const NOT_A_TYPE: [string, Record<string, unknown>, string][] = [
  ['a string component', { GrantPublicClient: { type: 'string' } }, 'GrantPublicClient'],
  ['an array component', { GrantPublicClient: { type: 'array', items: { type: 'string' } } }, 'GrantPublicClient'],
  ['an alias of an enum component', { GrantPublicClient: schemaRef('Mode'), Mode: ENUM_SCHEMA }, 'GrantPublicClient'],
  ['an enum with the name `GrantPublicclient`', { GrantPublicclient: ENUM_SCHEMA }, 'GrantPublicclient'],
];

/** The document with one narrowed operation that returns `Grant`, `components`, and a `mode` parameter of the component `key`. */
function spelledDoc(openapi: string, components: Record<string, unknown>, key: string) {
  const doc = enumDoc(openapi, 'GrantMode', 'narrowed', 'parameter');
  const exchange = doc.paths['/token/exchange']!.post;
  const { GrantMode: _mode, ...schemas } = doc.components.schemas;
  return {
    ...doc,
    paths: {
      '/token/exchange': { post: { ...exchange, parameters: [{ name: 'mode', in: 'query', schema: schemaRef(key) }] } },
    },
    components: { schemas: { ...schemas, ...components } },
  };
}

/** An emitter that writes each model and each enum as `types/<Name>.txt`: one namespace for the two kinds. */
const oneNamespace: Emitter = {
  language: 'test-lang',
  generateModels: (models) => models.map((m) => ({ path: `types/${m.name}.txt`, content: 'model' })),
  generateEnums: (enums) => enums.map((e) => ({ path: `types/${e.name}.txt`, content: 'enum' })),
  generateResources: () => [],
  generateClient: () => [],
  generateErrors: () => [],
  generateTests: () => [],
  fileHeader: () => '# generated',
};

/** The paths that a public-client run gives for the types of `input`. */
async function typePaths(input: ApiSpec, options: PublicClientOptions): Promise<string[]> {
  const files = await generate(input, oneNamespace, {
    namespace: 'Tokens',
    outputDir: '/nonexistent',
    dryRun: true,
    publicClient: true,
    publicClientOmitFields: options.omitFields,
  });
  return files.map((f) => f.path).filter((p) => p.startsWith('types/'));
}

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(['3.0.3', '3.1.0'])(
  'follow-up of #813: an enum of the document has the name of a copy, OpenAPI %s',
  (openapi) => {
    it('stops on the document of #808 when a response reads an enum named `GrantPublicClient`', async () => {
      const input = await parse(enumDoc(openapi, 'GrantPublicClient'));
      expect(enumNames(input)).toEqual(['GrantPublicClient']);
      // Before the fix the surface had a model and an enum named `GrantPublicClient`.
      const text =
        'public-client: Grant is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as GrantPublicClient, but an enum of that name already exists';
      expect(() => toPublicClientSurface(input, undefined)).toThrow(text);
      expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrow(text);
    });

    it.each(ENUM_CLASHES)(
      'stops when an enum component has the name of %s',
      async (_label, enumName, senders, options, message) => {
        for (const reader of ['response', 'parameter'] as const) {
          const input = await parse(enumDoc(openapi, enumName, senders, reader));
          expect(enumNames(input)).toEqual([enumName]);
          expect(() => toPublicClientSurface(input, undefined, options)).toThrow(message);
          // The order of the paths, the components and the variants does not change the stop.
          const swapped = await parse(swappedDoc(enumDoc(openapi, enumName, senders, reader)));
          expect(() => toPublicClientSurface(swapped, undefined, options)).toThrow(message);
          // The same document with the enum under a name that no copy needs gives a surface. The
          // run makes a copy with the name that the enum had, and the enum stays as it is.
          const free = await parse(enumDoc(openapi, 'GrantMode', senders, reader));
          const surface = narrow(free, undefined, options);
          expect(copiesOf(free, surface)).toContain(enumName);
          expect(surface.spec.enums).toBe(free.enums);
          expect(sharedNames(surface.spec)).toEqual([]);
        }
      },
    );

    it.each(NO_COPY)(
      'gives the surface, as before, when the run %s',
      async (_label, enumName, senders, options, expected) => {
        // The enum has a name that a copy of a model of the document can have, and no copy of
        // this run needs that name.
        const input = await parse(enumDoc(openapi, enumName, senders));
        expect(enumNames(input)).toEqual([enumName]);
        const surface = narrow(input, undefined, options);
        expect(bodies(surface.spec)).toEqual(expected);
        expect(copiesOf(input, surface)).not.toContain(enumName);
        expect(surface.spec.enums).toBe(input.enums);
        expect(sharedNames(surface.spec)).toEqual([]);
        // The surface is the surface of the same document with the enum under another name.
        const free = narrow(await parse(enumDoc(openapi, 'GrantMode', senders)), undefined, options);
        expect(bodies(surface.spec)).toEqual(bodies(free.spec));
        expect(names(surface.spec)).toEqual(names(free.spec));
      },
    );

    it('stops when the parser gives the name of the copy to an inline enum of a field', async () => {
      const input = await parse(appDoc(openapi));
      expect(enumNames(input)).toEqual(['AppPublicClient']);
      expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrow(
        'public-client: App is both request and response surface and would be copied as AppPublicClient, but an enum of that name already exists',
      );
      // Without omitFields the run makes no copy of `App`.
      const { spec } = narrow(input);
      expect(names(spec)).toEqual(['App']);
      expect(spec.enums).toBe(input.enums);
    });

    it('stops when the parser gives the name of the copy to an inline enum of a parameter', async () => {
      // The tag is `Grant`, and the query parameter `public_client` is an inline enum. The parser
      // names it from the service and the parameter: `GrantPublicClient`.
      const doc = enumDoc(openapi, 'GrantMode', 'narrowed', 'parameter');
      const exchange = doc.paths['/token/exchange']!.post;
      const input = await parse({
        ...doc,
        paths: {
          '/token/exchange': {
            post: {
              ...exchange,
              tags: ['Grant'],
              parameters: [{ name: 'public_client', in: 'query', schema: ENUM_SCHEMA }],
            },
          },
        },
      });
      expect(enumNames(input)).toContain('GrantPublicClient');
      expect(() => toPublicClientSurface(input, undefined)).toThrow(onEnum('GrantPublicClient'));
    });

    it.each(ENUM_SPELLINGS)('stops on %s that the parser names `GrantPublicClient`', async (_label, key, schema) => {
      const input = await parse(spelledDoc(openapi, { [key]: schema(openapi) }, key));
      expect(enumNames(input)).toEqual(['GrantPublicClient']);
      expect(() => toPublicClientSurface(input, undefined)).toThrow(onEnum('GrantPublicClient'));
    });

    it.each(NOT_A_TYPE)(
      'gives the surface, as before, for %s: the IR has no type named `GrantPublicClient`',
      async (_label, components, key) => {
        const input = await parse(spelledDoc(openapi, components, key));
        expect([...names(input), ...enumNames(input)]).not.toContain('GrantPublicClient');
        const surface = narrow(input);
        expect(copiesOf(input, surface)).toEqual(['GrantPublicClient']);
        expect(surface.spec.enums).toBe(input.enums);
        expect(sharedNames(surface.spec)).toEqual([]);
      },
    );

    it('gives a surface when `schemaNameTransform` gives the enum another name', async () => {
      // An enum component.
      const component = await parse(
        enumDoc(openapi, 'GrantPublicClient'),
        renamed('GrantPublicClient', 'GrantClientKind'),
      );
      expect(enumNames(component)).toEqual(['GrantClientKind']);
      for (const options of [{}, OMIT]) {
        const surface = narrow(component, undefined, options);
        expect(copiesOf(component, surface)).toContain('GrantPublicClient');
        expect(sharedNames(surface.spec)).toEqual([]);
      }
      // An inline enum. Another name for the component does not help: the name of the enum follows it.
      const inline = await parse(appDoc(openapi), renamed('AppPublicClient', 'AppClientKind'));
      expect(enumNames(inline)).toEqual(['AppClientKind']);
      expect(names(narrow(inline, undefined, OMIT).spec)).toEqual(['App', 'AppPublicClient']);
      const moved = await parse(appDoc(openapi), renamed('App', 'Application'));
      expect(() => toPublicClientSurface(moved, undefined, OMIT)).toThrow(onEnum('ApplicationPublicClient'));
    });

    it('stops `oagen resolve --public-client` with the same message', async () => {
      const file = await writeDoc(enumDoc(openapi, 'GrantPublicClient'));
      const run = (publicClientOmitFields?: string[]) =>
        resolveCommand({ spec: file, format: 'json', publicClient: true, publicClientOmitFields });
      await expect(run()).rejects.toThrow(onEnum('GrantPublicClient'));
      await expect(run([SECRET])).rejects.toThrow(onEnum('GrantPublicClient'));
    });

    it('stops `oagen verify --public-client` with the same message, before its first step', async () => {
      // `verify` narrows the spec with the same call, before it reads the SDK in `--output`.
      const file = await writeDoc(enumDoc(openapi, 'GrantPublicClient'));
      const run = (publicClientOmitFields?: string[]) =>
        verifyCommand({
          spec: file,
          lang: 'test-lang',
          output: path.dirname(file),
          publicClient: true,
          publicClientOmitFields,
        });
      await expect(run()).rejects.toThrow(onEnum('GrantPublicClient'));
      await expect(run([SECRET])).rejects.toThrow(onEnum('GrantPublicClient'));
    });

    it('stops a public-client run of `generate`, and gives each type one path when the enum has another name', async () => {
      // Before the fix the emitter got the model `GrantPublicClient` and the enum `GrantPublicClient`,
      // and returned `types/GrantPublicClient.txt` twice.
      const input = await parse(enumDoc(openapi, 'GrantPublicClient'));
      await expect(typePaths(input, {})).rejects.toThrow(onEnum('GrantPublicClient'));
      await expect(typePaths(input, OMIT)).rejects.toThrow(onEnum('GrantPublicClient'));
      const free = await parse(enumDoc(openapi, 'GrantMode'));
      for (const options of [{}, OMIT]) {
        const paths = await typePaths(free, options);
        expect(paths).toContain('types/GrantPublicClient.txt');
        expect(paths).toContain('types/GrantMode.txt');
        expect(new Set(paths).size).toBe(paths.length);
      }
    });
  },
);

// ---------------------------------------------------------------------------
// One check for each copy name
// ---------------------------------------------------------------------------

describe('follow-up of #813: one check serves each copy name', () => {
  const HINTS: Record<string, OperationHint> = Object.fromEntries(
    ['POST /token', 'POST /token/exchange'].map((key) => [
      key,
      {
        inferFromClient: [SECRET, 'client_id'],
        defaults: { [SECRET]: 's', grant_type: 'x' },
        split: [
          { name: 'with_password', targetVariant: 'PasswordGrant', exposedParams: [SECRET, 'grant_type'] },
          { name: 'with_code', targetVariant: 'CodeGrant', inferFromClient: [SECRET], optionalParams: [SECRET] },
        ],
      },
    ]),
  );

  /** The operations of a document: each way that the two senders can send `Grant`, and who reads it. */
  const SENDERS: [string, () => Operation[]][] = [
    ['the two operations of #808', () => [createToken(), exchangeToken()]],
    ['the two operations, and each returns Grant', () => [createToken({ response: ref('Grant') }), exchangeToken()]],
    [
      'the two operations, and no response reads Grant',
      () => [createToken(), exchangeToken({ response: ref('Token') })],
    ],
    ['one narrowed operation that returns Grant', () => [exchangeToken()]],
    ['one narrowed operation that returns Token', () => [exchangeToken({ response: ref('Token') })]],
    ['one narrowed operation that returns CodeGrant', () => [exchangeToken({ response: ref('CodeGrant') })]],
    ['one marked operation that returns Grant', () => [createToken({ response: ref('Grant') })]],
    ['one marked operation that returns Token', () => [createToken()]],
    [
      'one narrowed operation under a nullable wrapper, and an error returns Grant',
      () => [
        exchangeToken({
          requestBody: { kind: 'nullable', inner: ref('Grant') },
          response: ref('Token'),
          errors: [{ statusCode: 400, type: ref('Grant') }],
        }),
      ],
    ],
  ];
  const MODELS: [string, () => Model[]][] = [
    ['each variant declares the field', grants],
    ['a base of the variants declares the field', grantsWithBase],
  ];
  const OPTIONS: [string, PublicClientOptions][] = [
    ['no omitFields', {}],
    ['omitFields', OMIT],
  ];
  /** Each name that a copy of a model of the documents can have, and two names that no copy has. */
  const ENUM_NAMES = [
    ...['Grant', 'CodeGrant', 'PasswordGrant', 'Credentials', 'Token'].flatMap((name) => [
      `${name}PublicClient`,
      `${name}PublicClientAllVariants`,
    ]),
    'GrantMode',
    'Grant',
  ];

  it('stops exactly when a copy of the run needs the name of the enum, and changes nothing else', () => {
    // The oracle: the run of the document without the enum says which copies the run needs.
    // With an enum of one of those names the run stops on that name. With an enum of each other
    // name the run gives the surface of the document without the enum, and the enum beside it.
    const stops: string[] = [];
    let stopped = 0;
    let surfaces = 0;
    for (const [sendersLabel, senders] of SENDERS) {
      for (const [modelsLabel, models] of MODELS) {
        for (const [optionsLabel, options] of OPTIONS) {
          const plainInput = api([svc('Tokens', senders())], models());
          const plain = narrow(plainInput, HINTS, options);
          const copies = copiesOf(plainInput, plain);
          const stopsHere: string[] = [];
          for (const enumName of ENUM_NAMES) {
            const enums = [enumNamed(enumName)];
            const input = api([svc('Tokens', senders())], models(), enums);
            if (copies.includes(enumName)) {
              expect(() => toPublicClientSurface(input, HINTS, options)).toThrow(onEnum(enumName));
              expect(() => toPublicClientSurface(reversedDocument(input), HINTS, options)).toThrow(onEnum(enumName));
              stopsHere.push(enumName);
              continue;
            }
            const surface = narrow(input, HINTS, options);
            expect(surface).toEqual({ ...plain, spec: { ...plain.spec, enums } });
            expect(surface.spec.enums).toBe(enums);
            surfaces += 1;
          }
          // Each copy of the run is one of the names of the list, so each one is tried.
          expect([...copies].sort()).toEqual([...stopsHere].sort());
          stopped += stopsHere.length;
          stops.push(`${sendersLabel}; ${modelsLabel}; ${optionsLabel}: ${stopsHere.join(', ') || '(none)'}`);
        }
      }
    }
    expect(stopped + surfaces).toBe(SENDERS.length * MODELS.length * OPTIONS.length * ENUM_NAMES.length);
    expect(stops).toMatchInlineSnapshot(`
      [
        "the two operations of #808; each variant declares the field; no omitFields: GrantPublicClient",
        "the two operations of #808; each variant declares the field; omitFields: GrantPublicClient, GrantPublicClientAllVariants, CodeGrantPublicClient, PasswordGrantPublicClient",
        "the two operations of #808; a base of the variants declares the field; no omitFields: GrantPublicClient",
        "the two operations of #808; a base of the variants declares the field; omitFields: GrantPublicClient, GrantPublicClientAllVariants, CodeGrantPublicClient, PasswordGrantPublicClient, CredentialsPublicClient",
        "the two operations, and each returns Grant; each variant declares the field; no omitFields: GrantPublicClient",
        "the two operations, and each returns Grant; each variant declares the field; omitFields: GrantPublicClient, GrantPublicClientAllVariants, CodeGrantPublicClient, PasswordGrantPublicClient",
        "the two operations, and each returns Grant; a base of the variants declares the field; no omitFields: GrantPublicClient",
        "the two operations, and each returns Grant; a base of the variants declares the field; omitFields: GrantPublicClient, GrantPublicClientAllVariants, CodeGrantPublicClient, PasswordGrantPublicClient, CredentialsPublicClient",
        "the two operations, and no response reads Grant; each variant declares the field; no omitFields: GrantPublicClient",
        "the two operations, and no response reads Grant; each variant declares the field; omitFields: GrantPublicClient",
        "the two operations, and no response reads Grant; a base of the variants declares the field; no omitFields: GrantPublicClient",
        "the two operations, and no response reads Grant; a base of the variants declares the field; omitFields: GrantPublicClient",
        "one narrowed operation that returns Grant; each variant declares the field; no omitFields: GrantPublicClient",
        "one narrowed operation that returns Grant; each variant declares the field; omitFields: GrantPublicClient, CodeGrantPublicClient",
        "one narrowed operation that returns Grant; a base of the variants declares the field; no omitFields: GrantPublicClient",
        "one narrowed operation that returns Grant; a base of the variants declares the field; omitFields: GrantPublicClient, CodeGrantPublicClient, CredentialsPublicClient",
        "one narrowed operation that returns Token; each variant declares the field; no omitFields: (none)",
        "one narrowed operation that returns Token; each variant declares the field; omitFields: (none)",
        "one narrowed operation that returns Token; a base of the variants declares the field; no omitFields: (none)",
        "one narrowed operation that returns Token; a base of the variants declares the field; omitFields: (none)",
        "one narrowed operation that returns CodeGrant; each variant declares the field; no omitFields: (none)",
        "one narrowed operation that returns CodeGrant; each variant declares the field; omitFields: CodeGrantPublicClient",
        "one narrowed operation that returns CodeGrant; a base of the variants declares the field; no omitFields: (none)",
        "one narrowed operation that returns CodeGrant; a base of the variants declares the field; omitFields: CodeGrantPublicClient, CredentialsPublicClient",
        "one marked operation that returns Grant; each variant declares the field; no omitFields: (none)",
        "one marked operation that returns Grant; each variant declares the field; omitFields: GrantPublicClient, CodeGrantPublicClient, PasswordGrantPublicClient",
        "one marked operation that returns Grant; a base of the variants declares the field; no omitFields: (none)",
        "one marked operation that returns Grant; a base of the variants declares the field; omitFields: GrantPublicClient, CodeGrantPublicClient, PasswordGrantPublicClient, CredentialsPublicClient",
        "one marked operation that returns Token; each variant declares the field; no omitFields: (none)",
        "one marked operation that returns Token; each variant declares the field; omitFields: (none)",
        "one marked operation that returns Token; a base of the variants declares the field; no omitFields: (none)",
        "one marked operation that returns Token; a base of the variants declares the field; omitFields: (none)",
        "one narrowed operation under a nullable wrapper, and an error returns Grant; each variant declares the field; no omitFields: GrantPublicClient",
        "one narrowed operation under a nullable wrapper, and an error returns Grant; each variant declares the field; omitFields: GrantPublicClient, CodeGrantPublicClient",
        "one narrowed operation under a nullable wrapper, and an error returns Grant; a base of the variants declares the field; no omitFields: GrantPublicClient",
        "one narrowed operation under a nullable wrapper, and an error returns Grant; a base of the variants declares the field; omitFields: GrantPublicClient, CodeGrantPublicClient, CredentialsPublicClient",
      ]
    `);
  });

  it('names the model when a model and an enum of the document both have the name of a copy', () => {
    // Two components whose keys give one name are a model and an enum of that name. The message is
    // the message of the run without the enum.
    const models = [...grants(), model('GrantPublicClient', ['taken'])];
    const text =
      'public-client: Grant is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as GrantPublicClient, but a model of that name already exists';
    expect(() => toPublicClientSurface(issue(models), undefined)).toThrow(text);
    expect(() => toPublicClientSurface(issue(models, [enumNamed('GrantPublicClient')]), undefined)).toThrow(text);
    // When no copy needs that name, the run leaves the model and the enum of the document as they are.
    const enums = [enumNamed('GrantPublicClient')];
    const inPlace = api([svc('Tokens', [exchangeToken({ response: ref('Token') })])], models, enums);
    const { spec } = narrow(inPlace);
    expect(bodies(spec)).toEqual(['POST /token/exchange: Grant (CodeGrant)']);
    expect(spec.models.find((m) => m.name === 'GrantPublicClient')).toBe(models[models.length - 1]);
    expect(spec.enums).toBe(enums);
  });

  it('stops on the first name that the run needs', () => {
    // Pass 2 asks for `GrantPublicClient` before pass 3 asks for `CodeGrantPublicClient`. Before the
    // fix this run stopped on the model `CodeGrantPublicClient`.
    const models = [...grants(), model('CodeGrantPublicClient', ['taken'])];
    expect(() =>
      toPublicClientSurface(issue(models, [enumNamed('GrantPublicClient')]), undefined, OMIT),
    ).toThrowErrorMatchingInlineSnapshot(
      `[Error: public-client: Grant is sent with its public variants only by one operation and read with every variant by another reader, and would be copied as GrantPublicClient, but an enum of that name already exists]`,
    );
  });

  it('stops on an enum that no kept operation reads, as it does on such a model', async () => {
    // Only `GET /admin/modes` reads the enum, and the surface drops that operation.
    const documentWith = (enumName: string): ApiSpec =>
      api(
        [
          svc('Tokens', [exchangeToken()]),
          svc('Admin', [op('get', '/admin/modes', { response: { kind: 'enum', name: enumName } })]),
        ],
        grants(),
        [enumNamed(enumName)],
      );
    expect(() => toPublicClientSurface(documentWith('GrantPublicClient'), undefined)).toThrow(
      onEnum('GrantPublicClient'),
    );
    // A model that only the dropped operation reads stops the run in the same way.
    const withModel = api(
      [
        svc('Tokens', [exchangeToken()]),
        svc('Admin', [op('get', '/admin/modes', { response: ref('GrantPublicClient') })]),
      ],
      [...grants(), model('GrantPublicClient', ['taken'])],
    );
    expect(() => toPublicClientSurface(withModel, undefined)).toThrow(
      'would be copied as GrantPublicClient, but a model of that name already exists',
    );
    // The run leaves the enums of the document in place: the surface holds each of them. The
    // engine gives the emitter the enums that a kept operation reads, and no other, in the list
    // of `generateEnums` and in the spec of `generateClient`. Before, `generateClient` got the
    // list of the surface as it is: `['GrantMode']`.
    const free = documentWith('GrantMode');
    expect(narrow(free).spec.enums).toBe(free.enums);
    const seen: Record<string, string[]> = {};
    await generate(
      free,
      {
        ...oneNamespace,
        generateEnums: (enums) => ((seen.generateEnums = enums.map((e) => e.name)), []),
        generateClient: (spec) => ((seen.generateClient = spec.enums.map((e) => e.name)), []),
      },
      { namespace: 'Tokens', outputDir: '/nonexistent', dryRun: true, publicClient: true },
    );
    expect(seen).toEqual({ generateEnums: [], generateClient: [] });
  });

  it('stops on an enum with the name of the copy of a base', () => {
    const input = issue(grantsWithBase(), [enumNamed('CredentialsPublicClient')]);
    expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrowErrorMatchingInlineSnapshot(
      `[Error: public-client: Credentials is both request and response surface and would be copied as CredentialsPublicClient, but an enum of that name already exists]`,
    );
    // Without omitFields the run makes no copy of the base.
    expect(bodies(narrow(input).spec)).toEqual([
      'POST /token: Grant (PasswordGrant | CodeGrant)',
      'POST /token/exchange: GrantPublicClient (CodeGrant)',
    ]);
  });

  it('gives one result in three runs when the document has enums that no copy needs', () => {
    // The second run reads the copies of the first run as models of the document. It makes no
    // copy, so it asks for no name, and the enums of the document do not stop it.
    const enums = [enumNamed('GrantMode'), enumNamed('TokenPublicClient')];
    const once = narrow(issue(grants(), enums), undefined, OMIT);
    const thrice = toPublicClientSurface(
      toPublicClientSurface(once.spec, once.operationHints, OMIT).spec,
      once.operationHints,
      OMIT,
    );
    expect(thrice).toEqual(once);
    expect(once.spec.enums).toBe(enums);
    expect(sharedNames(once.spec)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// What must not change
// ---------------------------------------------------------------------------

describe('follow-up of #813: left as it is', () => {
  it('does not stop on a service or a parameter group with the name of a copy', () => {
    // These names are not type names of the document. A model of the document can have the name of
    // a service or of a parameter group, so a copy can have it too.
    const queryParams = [{ name: 'mode', type: { kind: 'primitive', type: 'string' } as TypeRef, required: false }];
    const exchange = exchangeToken({
      queryParams,
      parameterGroups: [
        {
          name: 'GrantPublicClient',
          wrapperName: 'GrantPublicClient',
          optional: true,
          variants: [{ name: 'by_mode', parameters: queryParams }],
        },
      ],
    });
    const { spec } = narrow(api([svc('GrantPublicClient', [exchange])]));
    expect(spec.services.map((s) => s.name)).toEqual(['GrantPublicClient']);
    expect(bodies(spec)).toEqual(['POST /token/exchange: GrantPublicClient (CodeGrant)']);
    // The models are the models of the same document with other names for the two.
    const plain = narrow(api([svc('Tokens', [exchangeToken({ queryParams })])]));
    expect(spec.models).toEqual(plain.spec.models);
  });

  // The OpenAPI version changes no result of these tests. They run for one version.
  it.each(['3.1.0'])(
    'does not stop on a tag or a parameter group that has the name of a copy, OpenAPI %s',
    async (openapi) => {
      /** The document with one narrowed operation, in a service named `name`, with a parameter group named `name`. */
      const named = (name: string) => {
        const doc = enumDoc(openapi, 'GrantMode', 'narrowed', 'parameter');
        const exchange = doc.paths['/token/exchange']!.post;
        const groups = { [name]: { optional: true, variants: { by_mode: ['mode'] } } };
        return {
          ...doc,
          paths: {
            '/token/exchange': {
              post: { ...exchange, tags: [name], 'x-mutually-exclusive-parameter-groups': groups },
            },
          },
        };
      };
      const groupNames = (spec: ApiSpec): (string | undefined)[] =>
        spec.services.flatMap((s) => s.operations.flatMap((o) => (o.parameterGroups ?? []).map((g) => g.wrapperName)));

      const input = await parse(named('GrantPublicClient'));
      expect(input.services.map((s) => s.name)).toEqual(['GrantPublicClient']);
      expect(groupNames(input)).toEqual(['GrantPublicClient']);
      const { spec } = narrow(input);
      expect(copiesOf(input, { spec })).toEqual(['GrantPublicClient']);
      expect(spec.services.map((s) => s.name)).toEqual(['GrantPublicClient']);
      expect(groupNames(spec)).toEqual(['GrantPublicClient']);

      // The parser does not keep the name of a model apart from the two: a model of the document
      // can have the name of its service and of a parameter group.
      const own = await parse(named('Grant'));
      expect(own.services.map((s) => s.name)).toEqual(['Grant']);
      expect(groupNames(own)).toEqual(['Grant']);
      expect(names(own)).toContain('Grant');
    },
  );
});
