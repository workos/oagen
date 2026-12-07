import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { isPublicClient } from '../../src/ir/public-client.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up G23 of #815 and #820: the parser folds a `oneOf` request body of
 * inline objects under a `discriminator` into one object, when each variant
 * pins the property (`flattenDiscriminatedUnionBody`). The one object has
 * no place for `x-public-client: true` of one variant. So the mark was not
 * in the IR, and the public-client surface could not read it.
 *
 * Now a variant that carries the mark stops the fold. The body is the union
 * that the same `oneOf` is without the keyword, with the discriminator of
 * the keyword. Each variant is a model, and the model of a marked variant
 * has the mark. The oracle of this file: the IR of a marked body under the
 * keyword is the IR of the same body without the keyword.
 *
 * A body of which no variant carries the mark folds as before. The tests of
 * `#g23: a body without a marked variant` pass before the follow-up too.
 *
 * `test/ir/public-client-marked-variant-fold.test.ts` has the surface.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const CSV_TYPE = 'text/csv';
const XML_TYPE = 'application/xml';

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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g23-'));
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
const MARK = { 'x-public-client': true };
/** A property with one value: `const` in OpenAPI 3.1, an `enum` of one value in 3.0. */
const pinned = (version: Version, value: string): Schema =>
  version === '3.0.3' ? { type: 'string', enum: [value] } : { type: 'string', const: value };
/** A variant of the token body: it pins `grant_type`, and it has a field of its own and `client_secret`. */
const grant = (version: Version, type: string, extra: Schema = {}): Schema => ({
  type: 'object',
  required: ['grant_type'],
  properties: { grant_type: pinned(version, type), [type]: str, client_secret: str },
  ...extra,
});
const KEYWORD = { discriminator: { propertyName: 'grant_type' } };
/**
 * The body of the follow-up: a `oneOf` of two inline objects under the
 * keyword. `marks` gives the extensions of each variant.
 */
const tokenBody = (version: Version, marks: [Schema, Schema], extra: Schema = KEYWORD): Schema => ({
  oneOf: [grant(version, 'password', marks[0]), grant(version, 'code', marks[1])],
  ...extra,
});

const operation = (operationId: string | null, content: Record<string, unknown>, extra: Schema = {}): Schema => ({
  ...(operationId === null ? {} : { operationId }),
  tags: ['Auth'],
  requestBody: {
    required: true,
    content: Object.fromEntries(Object.entries(content).map(([type, schema]) => [type, { schema }])),
  },
  responses: { 204: { description: 'ok' } },
  ...extra,
});

interface DocOptions {
  version: Version;
  /** `null`: no `operationId`, so the names come from the path. */
  operationId?: string | null;
  paths?: Schema;
  requestBodies?: Schema;
}

/** `POST /token` with the request body `content`: one schema for each media type. */
function tokenDoc(content: Record<string, unknown>, options: DocOptions): Schema {
  const { version, operationId = 'createToken', paths, requestBodies } = options;
  return {
    openapi: version,
    info: { title: 'Auth', version: '1.0.0' },
    paths: { '/token': { post: operation(operationId, content) }, ...paths },
    components: {
      schemas: { Session: { type: 'object', properties: { id: str } } },
      ...(requestBodies ? { requestBodies } : {}),
    },
  };
}

const opsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opOf = (spec: ApiSpec, name = 'createToken'): Operation => {
  const op = opsOf(spec).find((o) => o.name === name);
  expect(op, name).toBeDefined();
  return op!;
};
/** The type of the media type `contentType` in `requestBodyContents`. */
const entryOf = (op: Operation, contentType: string): TypeRef | undefined =>
  op.requestBodyContents?.find((c) => c.contentType === contentType)?.type;
const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);

/** One line for a type: the names, and each key of a union that an emitter can read. */
function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return JSON.stringify(type.value);
    case 'primitive':
      return type.type;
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

/** One line for each model and each enum: the fields with their types, and the mark. */
function models(spec: ApiSpec, skip: readonly string[] = ['Session']): string[] {
  return [
    ...spec.models
      .filter((m) => !skip.includes(m.name))
      .map((m) => {
        const fields = m.fields.map((f) => `${f.name}${f.required ? '' : '?'}: ${show(f.type)}`).join(', ');
        return `${m.name}${isPublicClient(m) ? ' (marked)' : ''} { ${fields} }`;
      }),
    ...spec.enums.map((e) => `enum ${e.name} [${e.values.map((v) => v.value).join(', ')}]`),
  ];
}

/**
 * The names of the two variant models of `tokenBody`, under the body name
 * `stem` (`CreateToken`, `CreateTokenTextCsv`). OpenAPI 3.1 names a variant
 * from its `const`. OpenAPI 3.0 names it from its content: the first
 * variant has the name of the body.
 */
const variantNames = (version: Version, stem = 'CreateToken'): [string, string] =>
  version === '3.1.0' ? [`Password${stem}Request`, `Code${stem}Request`] : [`${stem}Request`, `${stem}RequestWithCode`];

/** The union of `tokenBody` under the body name `stem`: each variant, the keyword, and the mapping of the keyword. */
const unionText = (version: Version, stem = 'CreateToken'): string => {
  const [password, code] = variantNames(version, stem);
  return `union(${password} | ${code}; oneOf; discriminator grant_type {"password":"${password}","code":"${code}"})`;
};

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: a marked variant stops the fold of a oneOf request body, OpenAPI %s', (version) => {
  const [password, code] = variantNames(version);

  it('keeps the union when a variant carries x-public-client: true', async () => {
    const { spec, warnings } = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, [{}, MARK]) }, { version }));
    const op = opOf(spec);
    // Before: `CreateTokenRequest`, one model with the fields of the two variants.
    expect(show(op.requestBody)).toBe(unionText(version));
    expect(entryOf(op, JSON_TYPE)).toBe(op.requestBody);
    expect(models(spec)).toEqual([
      `${password} { grant_type: "password", password?: string, client_secret?: string }`,
      `${code} (marked) { grant_type: "code", code?: string, client_secret?: string }`,
    ]);
    // The mark is on the model of the variant, where the public-client surface reads it.
    expect(modelOf(spec, code)?.extensions).toEqual({ 'x-public-client': true });
    expect(modelOf(spec, password)?.extensions).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('gives the IR of the same body without the keyword', async () => {
    // The oracle: with a mark, the keyword adds nothing but its discriminator, and the
    // discriminator that the parser finds without the keyword is on the same property.
    const marked: [Schema, Schema][] = [
      [MARK, {}],
      [{}, MARK],
      [MARK, MARK],
    ];
    for (const marks of marked) {
      const withKeyword = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marks) }, { version }));
      const without = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marks, {}) }, { version }));
      expect(withKeyword).toEqual(without);
    }
  });

  it.each([
    ['the first variant', [MARK, {}]],
    ['the second variant', [{}, MARK]],
    ['each variant', [MARK, MARK]],
  ] as [string, [Schema, Schema]][])('keeps the union with the mark on %s', async (_label, marks) => {
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marks) }, { version }));
    expect(show(opOf(spec).requestBody)).toBe(unionText(version));
    expect([password, code].map((name) => isPublicClient(modelOf(spec, name)))).toEqual(
      marks.map((mark) => mark === MARK),
    );
  });

  it('keeps the union of one variant that carries the mark', async () => {
    const one = { oneOf: [grant(version, 'code', MARK)], ...KEYWORD };
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: one }, { version }));
    // The first variant without a `const` has the name of the body.
    const name = version === '3.1.0' ? 'CodeCreateTokenRequest' : 'CreateTokenRequest';
    expect(show(opOf(spec).requestBody)).toBe(`union(${name}; oneOf; discriminator grant_type {"code":"${name}"})`);
    expect(models(spec)).toEqual([`${name} (marked) { grant_type: "code", code?: string, client_secret?: string }`]);
  });

  it('keeps the mapping that the document writes', async () => {
    const mapped = {
      discriminator: {
        propertyName: 'grant_type',
        mapping: { password: '#/components/schemas/Session', code: 'code_dto' },
      },
    };
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, [{}, MARK], mapped) }, { version }));
    expect(show(opOf(spec).requestBody)).toBe(
      `union(${password} | ${code}; oneOf; discriminator grant_type {"password":"Session","code":"code_dto"})`,
    );
  });

  it('gives each variant the properties that the document writes beside the oneOf', async () => {
    const beside = { required: ['client_id'], properties: { client_id: str }, ...tokenBody(version, [{}, MARK]) };
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: beside }, { version }));
    expect(show(opOf(spec).requestBody)).toBe(unionText(version));
    expect(models(spec)).toEqual([
      `${password} { client_id: string, grant_type: "password", password?: string, client_secret?: string }`,
      `${code} (marked) { client_id: string, grant_type: "code", code?: string, client_secret?: string }`,
    ]);
  });

  it('gives the union the limits of the oneOf, and each variant its own text', async () => {
    const described = {
      description: 'A grant.',
      maxProperties: 5,
      oneOf: [
        grant(version, 'password', { description: 'With a password.' }),
        grant(version, 'code', { description: 'With a code.', ...MARK }),
      ],
      ...KEYWORD,
    };
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: described }, { version }));
    const op = opOf(spec);
    expect(op.requestBody).toMatchObject({ kind: 'union', constraints: { maxProperties: 5 } });
    expect(op.requestBodyDescription).toBe('A grant.');
    expect([password, code].map((name) => modelOf(spec, name)?.description)).toEqual([
      'With a password.',
      'With a code.',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Each media type
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: the marked body in each media type, OpenAPI %s', (version) => {
  const body = (): Schema => tokenBody(version, [{}, MARK]);

  it.each([
    ['the JSON body', JSON_TYPE],
    ['the form body', FORM_TYPE],
  ])('keeps the union as %s', async (_label, type) => {
    const { spec } = await parse(tokenDoc({ [type]: body() }, { version }));
    const op = opOf(spec);
    expect(op.requestBodyContentType).toBe(type);
    expect(show(op.requestBody)).toBe(unionText(version));
    expect(entryOf(op, type)).toBe(op.requestBody);
  });

  it('keeps the union in a media type that requestBody is not read from', async () => {
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: ref('Session'), [CSV_TYPE]: body() }, { version }));
    const op = opOf(spec);
    expect(show(op.requestBody)).toBe('Session');
    // Before: `CreateTokenTextCsvRequest`, one model.
    expect(show(entryOf(op, CSV_TYPE))).toBe(unionText(version, 'CreateTokenTextCsv'));
    const [, code] = variantNames(version, 'CreateTokenTextCsv');
    expect(isPublicClient(modelOf(spec, code))).toBe(true);
  });

  it('keeps the union in a body that the parser does not read as requestBody', async () => {
    const { spec } = await parse(tokenDoc({ [XML_TYPE]: body() }, { version }));
    const op = opOf(spec);
    expect(op.requestBody).toBeUndefined();
    expect(show(entryOf(op, XML_TYPE))).toBe(unionText(version, 'CreateTokenApplicationXml'));
  });

  it.each([
    ['JSON first', [JSON_TYPE, FORM_TYPE]],
    ['the form first', [FORM_TYPE, JSON_TYPE]],
  ])('keeps the union in each of two media types, %s', async (_label, order) => {
    const { spec } = await parse(tokenDoc(Object.fromEntries(order.map((type) => [type, body()])), { version }));
    const op = opOf(spec);
    // The parser reads `requestBody` from the JSON body in each order.
    expect(op.requestBodyContentType).toBe(JSON_TYPE);
    expect(show(entryOf(op, JSON_TYPE))).toBe(unionText(version));
    expect(show(entryOf(op, FORM_TYPE))).toBe(unionText(version, 'CreateTokenApplicationXWwwFormUrlencoded'));
  });

  it('folds the media type without a mark, and keeps the union of the media type with a mark', async () => {
    // The type of a schema comes from that schema only (#815), not from the other media types.
    const content = { [JSON_TYPE]: tokenBody(version, [{}, {}]), [FORM_TYPE]: body() };
    const { spec } = await parse(tokenDoc(content, { version }));
    const op = opOf(spec);
    expect(show(entryOf(op, JSON_TYPE))).toBe('CreateTokenRequest');
    expect(show(entryOf(op, FORM_TYPE))).toBe(unionText(version, 'CreateTokenApplicationXWwwFormUrlencoded'));
  });

  it('names the variants from the path without an operationId', async () => {
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: body() }, { version, operationId: null }));
    const [op] = opsOf(spec);
    const names = version === '3.1.0' ? ['PasswordTokenPostRequest', 'CodeTokenPostRequest'] : undefined;
    const union = op.requestBody;
    expect(union?.kind).toBe('union');
    if (names && union?.kind === 'union') expect(union.variants.map(show)).toEqual(names);
    expect(
      union?.kind === 'union' && union.variants.map((v) => v.kind === 'model' && isPublicClient(modelOf(spec, v.name))),
    ).toEqual([false, true]);
  });

  it('keeps the union for each operation that reads one components/requestBodies entry', async () => {
    const shared = { requestBody: { $ref: '#/components/requestBodies/Grant' } };
    const doc = tokenDoc(
      {},
      {
        version,
        paths: {
          '/token': { post: { ...operation('createToken', {}), ...shared } },
          '/token/refresh': { post: { ...operation('refreshToken', {}), ...shared } },
        },
        requestBodies: { Grant: { content: { [JSON_TYPE]: { schema: body() } } } },
      },
    );
    const { spec } = await parse(doc);
    expect(show(opOf(spec, 'createToken').requestBody)).toBe(unionText(version));
    expect(show(opOf(spec, 'refreshToken').requestBody)).toBe(unionText(version, 'RefreshToken'));
  });
});

// ---------------------------------------------------------------------------
// What is not a mark
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: a body without a marked variant folds as before, OpenAPI %s', (version) => {
  /** The folded body: one model with the fields of each variant, and the enum of the pinned values. */
  const FOLD = [
    'CreateTokenRequest { grant_type: enum CreateTokenRequestGrantType, password?: string, client_secret?: string, code?: string }',
    'enum CreateTokenRequestGrantType [password, code]',
  ];

  it('folds the body of the follow-up without a mark into one object', async () => {
    const { spec, warnings } = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, [{}, {}]) }, { version }));
    expect(show(opOf(spec).requestBody)).toBe('CreateTokenRequest');
    expect(models(spec)).toEqual(FOLD);
    expect(warnings).toEqual([]);
  });

  it.each([
    ['false', false],
    ['the string "true"', 'true'],
    ['1', 1],
    ['null', null],
    ['an object', { public: true }],
  ])('reads x-public-client: %s on a variant as no mark', async (_label, value) => {
    const marks: [Schema, Schema] = [{}, { 'x-public-client': value }];
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marks) }, { version }));
    // Only `true` is the mark, as the public-client surface reads it (`isPublicClient`).
    expect(show(opOf(spec).requestBody)).toBe('CreateTokenRequest');
    expect(models(spec)).toEqual(FOLD);
  });

  it('folds a body with another extension on a variant', async () => {
    const marks: [Schema, Schema] = [{ 'x-internal': true }, { 'x-note': 'n' }];
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marks) }, { version }));
    expect(show(opOf(spec).requestBody)).toBe('CreateTokenRequest');
    expect(models(spec)).toEqual(FOLD);
    // The fold does not keep the extensions of a variant.
    expect(modelOf(spec, 'CreateTokenRequest')?.extensions).toBeUndefined();
  });

  it('folds a body with the key on the oneOf schema, and gives the key to the one model', async () => {
    // The key on the `oneOf` schema is not on a variant. The folded model has it, and a body that
    // is one model keeps no operation on the public-client surface.
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: { ...MARK, ...tokenBody(version, [{}, {}]) } }, { version }));
    expect(show(opOf(spec).requestBody)).toBe('CreateTokenRequest');
    expect(modelOf(spec, 'CreateTokenRequest')?.extensions).toEqual({ 'x-public-client': true });
    expect(models(spec)).toEqual([FOLD[0].replace('CreateTokenRequest {', 'CreateTokenRequest (marked) {'), FOLD[1]]);
  });

  it('folds a body with the key on a property of a variant', async () => {
    const variant = {
      type: 'object',
      required: ['grant_type'],
      properties: {
        grant_type: { ...pinned(version, 'code'), ...MARK },
        code: { ...str, ...MARK },
        client_secret: str,
      },
    };
    const body = { oneOf: [grant(version, 'password'), variant], ...KEYWORD };
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: body }, { version }));
    expect(show(opOf(spec).requestBody)).toBe('CreateTokenRequest');
    expect(models(spec)).toEqual(FOLD);
  });

  it('folds the body in a media type that requestBody is not read from', async () => {
    const content = { [JSON_TYPE]: ref('Session'), [CSV_TYPE]: tokenBody(version, [{}, {}]) };
    const { spec } = await parse(tokenDoc(content, { version }));
    expect(show(entryOf(opOf(spec), CSV_TYPE))).toBe('CreateTokenTextCsvRequest');
  });
});

// ---------------------------------------------------------------------------
// Bodies that did not fold before
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: a body that was a union before, OpenAPI %s', (version) => {
  it('keeps the union of a body without the keyword, with and without a mark', async () => {
    for (const marks of [
      [{}, {}],
      [{}, MARK],
    ] as [Schema, Schema][]) {
      const { spec } = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marks, {}) }, { version }));
      expect(show(opOf(spec).requestBody)).toBe(unionText(version));
    }
  });

  it('keeps the nullable union of a body with a null variant, with and without a mark', async () => {
    for (const marks of [
      [{}, {}],
      [{}, MARK],
    ] as [Schema, Schema][]) {
      const body = tokenBody(version, marks);
      const nullable =
        version === '3.0.3'
          ? { ...body, nullable: true }
          : { ...body, oneOf: [...(body.oneOf as Schema[]), { type: 'null' }] };
      const { spec } = await parse(tokenDoc({ [JSON_TYPE]: nullable }, { version }));
      expect(show(opOf(spec).requestBody)).toBe(`nullable<${unionText(version)}>`);
    }
  });

  it('keeps the union of an anyOf body under the keyword, with and without a mark', async () => {
    // The parser does not fold an `anyOf`.
    for (const marks of [
      [{}, {}],
      [{}, MARK],
    ] as [Schema, Schema][]) {
      const { oneOf, ...keyword } = tokenBody(version, marks);
      const { spec } = await parse(tokenDoc({ [JSON_TYPE]: { anyOf: oneOf, ...keyword } }, { version }));
      expect(opOf(spec).requestBody).toMatchObject({ kind: 'union', compositionKind: 'anyOf' });
      const union = opOf(spec).requestBody;
      expect(union?.kind === 'union' && union.variants).toHaveLength(2);
    }
  });

  it('keeps the union of a body with a $ref variant', async () => {
    const body = { oneOf: [ref('Session'), grant(version, 'code', MARK)], ...KEYWORD };
    const { spec } = await parse(tokenDoc({ [JSON_TYPE]: body }, { version }));
    // `Session` pins no value, so the keyword gives no mapping entry.
    const name = version === '3.1.0' ? 'CodeCreateTokenRequest' : 'CreateTokenRequest';
    expect(show(opOf(spec).requestBody)).toBe(`union(Session | ${name}; oneOf; discriminator grant_type {})`);
  });
});

// ---------------------------------------------------------------------------
// `oagen diff`
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: what oagen diff reports for the mark, OpenAPI %s', (version) => {
  const parsed = async (marks: [Schema, Schema], extra?: Schema): Promise<ApiSpec> =>
    (await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marks, extra) }, { version }))).spec;

  it('reports the body as changed when a variant of a folded body gets the mark', async () => {
    const changes = diffSpecs(await parsed([{}, {}]), await parsed([{}, MARK])).changes;
    expect(changes.find((c) => c.kind === 'operation-modified')).toMatchObject({
      classification: 'breaking',
      requestBodyChanged: true,
    });
    expect(changes.filter((c) => c.kind === 'enum-removed')).toHaveLength(1);
  });

  it('reports no change of the body when a marked body gets the keyword, or a second mark', async () => {
    const marked = await parsed([{}, MARK]);
    expect(diffSpecs(await parsed([{}, MARK], {}), marked).changes).toEqual([]);
    // A second mark is a new extension of one variant model. The body does not change.
    const [password] = variantNames(version);
    expect(diffSpecs(marked, await parsed([MARK, MARK])).changes).toEqual([
      expect.objectContaining({
        kind: 'model-modified',
        classification: 'additive',
        name: password,
        extensionsChanged: true,
        fieldChanges: [],
      }),
    ]);
  });
});
