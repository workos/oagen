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
 * Follow-up G23 of #815 and #820: a `oneOf` request body of inline objects
 * under a `discriminator` was one object in the IR, so no model had the
 * mark of a variant. The public-client surface kept no operation through
 * such a body. Beside a body that kept the operation, the one object stayed
 * with the fields of each variant.
 *
 * Now a variant that carries `x-public-client: true` stops the fold (see
 * `test/parser/request-body-marked-variant-fold.test.ts`). This file pins
 * what the surface does with such a body:
 *
 * - A marked variant keeps the operation, and the body has the marked
 *   variants only, in each media type.
 * - The oracle: the surface is the surface of the document by hand, with
 *   the unmarked variants deleted. Only the names of the inline models can
 *   differ: the parser names an inline variant from its place among the
 *   variants.
 * - `omitFields` holds for the variants that stay.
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
const SECRET = 'client_secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g23-surface-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const file = await writeDoc(doc);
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
/** A variant of the token body: it pins `grant_type`, and it has a field of its own and `client_secret`. */
const grant = (version: Version, type: string, extra: Schema = {}): Schema => ({
  type: 'object',
  required: ['grant_type'],
  properties: { grant_type: pinned(version, type), [type]: str, [SECRET]: str },
  ...extra,
});
const KEYWORD = { discriminator: { propertyName: 'grant_type' } };
const GRANTS = ['password', 'code', 'refresh'] as const;
/**
 * A `oneOf` of three inline objects under the keyword: `password`, `code`
 * and `refresh`. `marked` names the variants that carry the mark.
 */
const tokenBody = (version: Version, marked: readonly string[], extra: Schema = KEYWORD): Schema => ({
  oneOf: GRANTS.map((type) => grant(version, type, marked.includes(type) ? MARK : {})),
  ...extra,
});
/** The body by hand: the variants without the mark deleted. */
const byHand = (body: Schema): Schema => ({
  ...body,
  oneOf: (body.oneOf as Schema[]).filter((variant) => variant['x-public-client'] === true),
});

interface DocOptions {
  version: Version;
  /** More keys of the Operation Object of `POST /token`. */
  operation?: Schema;
  /** More components. */
  schemas?: Schema;
}

/** `POST /token` (`createToken`) with the request body `content`: one schema for each media type. */
function tokenDoc(content: Record<string, unknown>, { version, operation, schemas }: DocOptions): Schema {
  return {
    openapi: version,
    info: { title: 'Auth', version: '1.0.0' },
    paths: {
      '/token': {
        post: {
          operationId: 'createToken',
          tags: ['Auth'],
          requestBody: {
            required: true,
            content: Object.fromEntries(Object.entries(content).map(([type, schema]) => [type, { schema }])),
          },
          responses: { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: ref('Session') } } } },
          ...operation,
        },
      },
    },
    components: {
      schemas: {
        // `AnyDevice` has no marked variant, and `AnyGrant` has one: `CodeGrant`.
        AnyDevice: { oneOf: [ref('Phone'), ref('Tablet')] },
        AnyGrant: { oneOf: [ref('PasswordGrant'), ref('CodeGrant')] },
        CodeGrant: grant(version, 'code', MARK),
        PasswordGrant: grant(version, 'password'),
        Phone: grant(version, 'phone'),
        Session: { type: 'object', properties: { id: str } },
        Tablet: grant(version, 'tablet'),
        ...schemas,
      },
    },
  };
}

const COMPONENTS = ['AnyDevice', 'AnyGrant', 'CodeGrant', 'PasswordGrant', 'Phone', 'Session', 'Tablet'];

const opsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opOf = (spec: ApiSpec): Operation => {
  const [op] = opsOf(spec);
  expect(op).toBeDefined();
  return op;
};
const entryOf = (op: Operation, contentType: string): TypeRef | undefined =>
  op.requestBodyContents?.find((c) => c.contentType === contentType)?.type;
const modelOf = (spec: ApiSpec, name: string): Model => {
  const model = spec.models.find((m) => m.name === name);
  expect(model, name).toBeDefined();
  return model!;
};
const unwrap = (type: TypeRef | undefined): TypeRef | undefined =>
  type?.kind === 'nullable' ? unwrap(type.inner) : type;
const unionOf = (type: TypeRef | undefined): UnionType | undefined => {
  const inner = unwrap(type);
  return inner?.kind === 'union' ? inner : undefined;
};
/** The models of the variants of a body union. */
const variantsOf = (spec: ApiSpec, type: TypeRef | undefined): Model[] =>
  (unionOf(type)?.variants ?? []).map((v) => modelOf(spec, v.kind === 'model' ? v.name : ''));
/** The value that a variant model pins on `grant_type`. */
const grantOf = (model: Model): unknown => {
  const type = model.fields.find((f) => f.name === 'grant_type')?.type;
  return type?.kind === 'literal' ? type.value : undefined;
};
/** For each media type of the operation: the values that the variants of its union pin, or the name of its model. */
const bodies = (spec: ApiSpec): Record<string, unknown> =>
  Object.fromEntries(
    (opOf(spec).requestBodyContents ?? []).map((c) => [
      c.contentType,
      unionOf(c.type) ? variantsOf(spec, c.type).map(grantOf) : c.type.kind === 'model' ? c.type.name : c.type.kind,
    ]),
  );

/**
 * A surface without the names of its inline models: each such name is the
 * number of the place where the operations reach the model first. The
 * models that no operation reaches are left out, as the engine prunes them.
 * A component keeps its name. Two surfaces that differ only in the names of
 * inline models give the same value.
 */
function shapeOf(surface: PublicClientSurface): unknown {
  const models = new Map(surface.spec.models.map((m) => [m.name, m]));
  const ids = new Map<string, string>();
  const queue: string[] = [];
  const idOf = (name: string): string => {
    let id = ids.get(name);
    if (id === undefined) {
      id = COMPONENTS.includes(name) ? name : `#${ids.size + 1}`;
      ids.set(name, id);
      queue.push(name);
    }
    return id;
  };
  const rename = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => rename(item));
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    if (record.kind === 'model' && typeof record.name === 'string') return { ...record, name: idOf(record.name) };
    return Object.fromEntries(
      Object.entries(record).map(([k, v]) => {
        if (k === 'mapping' && key === 'discriminator') {
          return [k, Object.fromEntries(Object.entries(v as Record<string, string>).map(([a, b]) => [a, idOf(b)]))];
        }
        return [k, k === 'targetVariant' && typeof v === 'string' ? idOf(v) : rename(v, k)];
      }),
    );
  };
  const services = rename(surface.spec.services);
  const hints = rename(surface.operationHints);
  const reached: unknown[] = [];
  while (queue.length > 0) {
    const name = queue.shift()!;
    const model = models.get(name);
    if (model) reached.push({ ...(rename({ ...model, name: undefined }) as object), name: ids.get(name) });
  }
  return JSON.parse(JSON.stringify({ services, hints, models: reached }));
}

/** No model that a body of the surface reaches has a field named `name`, and no body union has a discriminator on it. */
function expectNotSent(spec: ApiSpec, name: string): void {
  const models = new Map(spec.models.map((m) => [m.name, m]));
  const seen = new Set<string>();
  const walk = (type: TypeRef | undefined): void => {
    const inner = unwrap(type);
    if (inner?.kind === 'union') {
      expect(inner.discriminator?.property).not.toBe(name);
      inner.variants.forEach(walk);
    } else if (inner?.kind === 'model' && !seen.has(inner.name)) {
      seen.add(inner.name);
      const model = models.get(inner.name);
      expect(model?.fields.map((f) => f.name)).not.toContain(name);
      [...(model?.variants ?? []), ...(model?.bases ?? [])].forEach(walk);
    }
  };
  for (const op of opsOf(spec)) for (const content of op.requestBodyContents ?? []) walk(content.type);
}

/** What a public-client run gives an emitter: each model, and each operation with the variants of its body. */
async function writtenBy(input: ApiSpec): Promise<string[]> {
  const written: string[] = [];
  const emitter: Emitter = {
    language: 'test-lang',
    generateModels: (models) => {
      written.push(...models.map((m) => `model ${m.name} { ${m.fields.map((f) => f.name).join(', ')} }`));
      return [];
    },
    generateEnums: (enums) => {
      written.push(...enums.map((e) => `enum ${e.name}`));
      return [];
    },
    generateResources: (services) => {
      for (const op of services.flatMap((s) => s.operations)) {
        const variants = unionOf(op.requestBody)?.variants.map((v) => (v.kind === 'model' ? v.name : v.kind));
        written.push(`POST ${op.path}: ${op.requestBodyContentType}: ${variants?.join(' | ')}`);
      }
      return [];
    },
    generateClient: () => [],
    generateErrors: () => [],
    generateTests: () => [],
    fileHeader: () => '# generated',
  };
  await generate(input, emitter, { namespace: 'Auth', outputDir: '/nonexistent', dryRun: true, publicClient: true });
  return written.sort();
}

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: the surface of a oneOf body under a discriminator, OpenAPI %s', (version) => {
  /** The name of the model of the `code` variant under the body name `stem`. */
  const codeName = (stem = 'CreateToken'): string =>
    version === '3.1.0' ? `Code${stem}Request` : `${stem}RequestWithCode`;

  it('keeps the operation through the marked variant, and the body has that variant only', async () => {
    const input = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, ['code']) }, { version }));
    const { spec } = narrow(input);
    // Before: no operation. The body was one model, and no model had the mark.
    const op = opOf(spec);
    expect(op.requestBody).toEqual({
      kind: 'union',
      variants: [{ kind: 'model', name: codeName() }],
      compositionKind: 'oneOf',
      discriminator: { property: 'grant_type', mapping: { code: codeName() } },
    });
    expect(entryOf(op, JSON_TYPE)).toBe(op.requestBody);
    expect(modelOf(spec, codeName()).fields.map((f) => f.name)).toEqual(['grant_type', 'code', SECRET]);
  });

  it('gives the surface of the same document without the keyword', async () => {
    for (const marked of [['code'], ['password'], ['password', 'refresh'], [...GRANTS]]) {
      const withKeyword = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marked) }, { version }));
      const without = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, marked, {}) }, { version }));
      expect(narrow(withKeyword)).toEqual(narrow(without));
      expect(narrow(withKeyword, OMIT)).toEqual(narrow(without, OMIT));
    }
  });

  it('keeps each variant of a body with the mark on each variant', async () => {
    const input = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, GRANTS) }, { version }));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual({ [JSON_TYPE]: ['password', 'code', 'refresh'] });
    expect(opOf(spec).requestBody).toEqual(opOf(input).requestBody);
  });

  it('keeps no operation through a body without a marked variant', async () => {
    // Such a body is one object, as before. It has no variant.
    const input = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, []) }, { version }));
    expect(opOf(input).requestBody).toEqual({ kind: 'model', name: 'CreateTokenRequest' });
    expect(narrow(input).spec.services).toEqual([]);
  });

  it('lists the operation in `oagen resolve --public-client`', async () => {
    const file = await writeDoc(tokenDoc({ [JSON_TYPE]: tokenBody(version, ['code']) }, { version }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await resolveCommand({ spec: file, format: 'json', publicClient: true });
      const rows = JSON.parse(String(log.mock.calls[0][0])) as { method: string; path: string }[];
      // Before: no row.
      expect(rows.map((row) => `${row.method} ${row.path}`)).toEqual(['POST /token']);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('gives an emitter the operation with the marked variant, and no model of a dropped variant', async () => {
    const input = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, ['code']) }, { version }));
    expect(await writtenBy(input)).toEqual([
      `POST /token: ${JSON_TYPE}: ${codeName()}`,
      `model ${codeName()} { grant_type, code, ${SECRET} }`,
      'model Session { id }',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The example of `docs/advanced/public-client.md`
// ---------------------------------------------------------------------------

describe('#g23: the example of the docs page, with a discriminator', () => {
  /** The document of "An inline `oneOf` with a `discriminator`". `mark` is the extension of the second variant. */
  const docsExample = (mark: Schema, keyword: Schema = { discriminator: { propertyName: 'grant_type' } }): Schema => ({
    openapi: '3.1.0',
    info: { title: 'Auth', version: '1.0.0' },
    paths: {
      '/auth/token': {
        post: {
          operationId: 'createToken',
          requestBody: {
            content: {
              [JSON_TYPE]: {
                schema: {
                  oneOf: [
                    { type: 'object', properties: { grant_type: { const: 'password' } } },
                    { type: 'object', ...mark, properties: { grant_type: { const: 'authorization_code' } } },
                  ],
                  ...keyword,
                },
              },
            },
          },
          responses: { 204: { description: 'ok' } },
        },
      },
    },
  });
  const names = (type: TypeRef | undefined): string[] | undefined =>
    unionOf(type)?.variants.map((v) => (v.kind === 'model' ? v.name : v.kind));

  it('gives the rows of the table of the docs page', async () => {
    const marked = await parse(docsExample(MARK));
    expect(names(opOf(marked).requestBody)).toEqual([
      'PasswordCreateTokenRequest',
      'AuthorizationCodeCreateTokenRequest',
    ]);
    expect(names(opOf(narrow(marked).spec).requestBody)).toEqual(['AuthorizationCodeCreateTokenRequest']);
    expect(unionOf(opOf(narrow(marked).spec).requestBody)?.discriminator).toEqual({
      property: 'grant_type',
      mapping: { authorization_code: 'AuthorizationCodeCreateTokenRequest' },
    });
    const unmarked = await parse(docsExample({}));
    expect(opOf(unmarked).requestBody).toEqual({ kind: 'model', name: 'CreateTokenRequest' });
    expect(modelOf(unmarked, 'CreateTokenRequest').fields.map((f) => f.name)).toEqual(['grant_type']);
    expect(narrow(unmarked).spec.services).toEqual([]);
  });

  it('gives the surface of the first example of the page, which has no discriminator', async () => {
    expect(narrow(await parse(docsExample(MARK)))).toEqual(narrow(await parse(docsExample(MARK, {}))));
  });
});

// ---------------------------------------------------------------------------
// The oracle: the document by hand
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: the surface is the surface of the document by hand, OpenAPI %s', (version) => {
  const MARKS: string[][] = [
    ['code'],
    ['password'],
    ['refresh'],
    ['password', 'refresh'],
    ['code', 'refresh'],
    [...GRANTS],
  ];
  /** Each layout: the media types of the body, in document order. `B` is the body of the follow-up. */
  const LAYOUTS: [string, (B: Schema) => Record<string, unknown>][] = [
    ['the JSON body', (B) => ({ [JSON_TYPE]: B })],
    ['the form body', (B) => ({ [FORM_TYPE]: B })],
    ['a body that the parser does not read as requestBody', (B) => ({ [XML_TYPE]: B })],
    ['the JSON body and the form body', (B) => ({ [JSON_TYPE]: B, [FORM_TYPE]: B })],
    ['the form body and the JSON body', (B) => ({ [FORM_TYPE]: B, [JSON_TYPE]: B })],
    ['a media type outside the pick, beside a JSON model', (B) => ({ [JSON_TYPE]: ref('Session'), [CSV_TYPE]: B })],
    ['a media type outside the pick, before a JSON model', (B) => ({ [CSV_TYPE]: B, [JSON_TYPE]: ref('Session') })],
    ['beside a JSON component with a marked variant', (B) => ({ [JSON_TYPE]: ref('AnyGrant'), [FORM_TYPE]: B })],
    ['beside a JSON component without a marked variant', (B) => ({ [JSON_TYPE]: ref('AnyDevice'), [FORM_TYPE]: B })],
  ];

  it.each(LAYOUTS)('as %s', async (_label, layout) => {
    for (const marked of MARKS) {
      const body = tokenBody(version, marked);
      const input = await parse(tokenDoc(layout(body), { version }));
      const hand = await parse(tokenDoc(layout(byHand(body)), { version }));
      for (const options of [{}, OMIT, { omitFields: ['grant_type'] }]) {
        const surface = narrow(input, options);
        expect(opsOf(surface.spec)).toHaveLength(1);
        expect(shapeOf(surface)).toEqual(shapeOf(narrow(hand, options)));
      }
      // Each variant of each body of the surface carries the mark, and pins a marked value.
      const { spec } = narrow(input);
      for (const content of opOf(spec).requestBodyContents ?? []) {
        if (!unionOf(content.type)) continue;
        const variants = variantsOf(spec, content.type);
        expect(variants.every((model) => isPublicClient(model))).toBe(true);
        if (content.type.kind === 'union')
          expect(variants.map(grantOf)).toEqual(GRANTS.filter((g) => marked.includes(g)));
      }
    }
  });

  it.runIf(version === '3.1.0')(
    'gives the names of the document by hand too, where a variant has the name of its const',
    async () => {
      // OpenAPI 3.1 names a variant from its `const`, so the name does not come from the place
      // of the variant. The services are then equal with their names.
      for (const marked of MARKS) {
        const body = tokenBody(version, marked);
        const input = await parse(tokenDoc({ [JSON_TYPE]: body, [FORM_TYPE]: body }, { version }));
        const hand = await parse(tokenDoc({ [JSON_TYPE]: byHand(body), [FORM_TYPE]: byHand(body) }, { version }));
        const surface = narrow(input).spec;
        expect(opsOf(surface)).toHaveLength(1);
        expect(surface.services).toEqual(narrow(hand).spec.services);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// More than one media type
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: the marked body beside another media type, OpenAPI %s', (version) => {
  it('narrows each media type by its own marks', async () => {
    const content = { [JSON_TYPE]: tokenBody(version, ['code']), [FORM_TYPE]: tokenBody(version, ['code', 'refresh']) };
    const { spec } = narrow(await parse(tokenDoc(content, { version })));
    expect(bodies(spec)).toEqual({ [JSON_TYPE]: ['code'], [FORM_TYPE]: ['code', 'refresh'] });
    expect(opOf(spec).requestBodyContentType).toBe(JSON_TYPE);
  });

  it('drops a component body without a marked variant, and reads requestBody from the marked body', async () => {
    const content = { [JSON_TYPE]: ref('AnyDevice'), [FORM_TYPE]: tokenBody(version, ['code']) };
    const { spec } = narrow(await parse(tokenDoc(content, { version })));
    const op = opOf(spec);
    expect(bodies(spec)).toEqual({ [FORM_TYPE]: ['code'] });
    expect(op.requestBodyContentType).toBe(FORM_TYPE);
    expect(op.requestBody).toBe(entryOf(op, FORM_TYPE));
  });

  it('keeps a body that is not a union beside the marked body', async () => {
    const content = { [JSON_TYPE]: ref('Session'), [FORM_TYPE]: tokenBody(version, ['code']) };
    const { spec } = narrow(await parse(tokenDoc(content, { version })));
    expect(bodies(spec)).toEqual({ [JSON_TYPE]: 'Session', [FORM_TYPE]: ['code'] });
  });
});

// ---------------------------------------------------------------------------
// `omitFields`, a marked operation, hints and groups
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: omitFields, hints and groups of the marked body, OpenAPI %s', (version) => {
  const [passwordName, codeName] =
    version === '3.1.0'
      ? ['PasswordCreateTokenRequest', 'CodeCreateTokenRequest']
      : ['CreateTokenRequest', 'CreateTokenRequestWithCode'];

  it('removes an omitted field from each variant that stays', async () => {
    const input = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, ['code', 'refresh']) }, { version }));
    const { spec } = narrow(input, OMIT);
    expect(bodies(spec)).toEqual({ [JSON_TYPE]: ['code', 'refresh'] });
    expect(variantsOf(spec, opOf(spec).requestBody).map((m) => m.fields.map((f) => f.name))).toEqual([
      ['grant_type', 'code'],
      ['grant_type', 'refresh'],
    ]);
    expectNotSent(spec, SECRET);
  });

  it('removes an omitted field in each media type', async () => {
    const body = tokenBody(version, ['code']);
    const content = { [JSON_TYPE]: body, [FORM_TYPE]: body, [XML_TYPE]: body };
    const { spec } = narrow(await parse(tokenDoc(content, { version })), OMIT);
    expect(bodies(spec)).toEqual({ [JSON_TYPE]: ['code'], [FORM_TYPE]: ['code'], [XML_TYPE]: ['code'] });
    expectNotSent(spec, SECRET);
  });

  it('gives the body no discriminator on an omitted field', async () => {
    const input = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, ['code']) }, { version }));
    const { spec } = narrow(input, { omitFields: ['grant_type'] });
    expect(opOf(spec).requestBody).toEqual({
      kind: 'union',
      variants: [{ kind: 'model', name: codeName }],
      compositionKind: 'oneOf',
    });
    expect(modelOf(spec, codeName).fields.map((f) => f.name)).toEqual(['code', SECRET]);
    expectNotSent(spec, 'grant_type');
  });

  it('keeps the body as written, with each variant, for an operation that carries the mark', async () => {
    const doc = tokenDoc({ [JSON_TYPE]: tokenBody(version, ['code']) }, { version, operation: MARK });
    const input = await parse(doc);
    const { spec } = narrow(input);
    expect(opOf(spec).requestBody).toEqual(opOf(input).requestBody);
    expect(bodies(spec)).toEqual({ [JSON_TYPE]: ['password', 'code', 'refresh'] });
    // With `omitFields`, each variant of that body loses the field.
    const omitted = narrow(input, OMIT).spec;
    expect(bodies(omitted)).toEqual({ [JSON_TYPE]: ['password', 'code', 'refresh'] });
    expectNotSent(omitted, SECRET);
  });

  it('keeps the split wrappers that target a marked variant', async () => {
    const hints: Record<string, OperationHint> = {
      'POST /token': {
        split: [
          { name: 'createTokenWithPassword', targetVariant: passwordName, exposedParams: ['password', SECRET] },
          { name: 'createTokenWithCode', targetVariant: codeName, exposedParams: ['code', SECRET] },
        ],
        defaults: { [SECRET]: 'from the client' },
        inferFromClient: [SECRET],
      },
    };
    const input = await parse(tokenDoc({ [JSON_TYPE]: tokenBody(version, ['code']) }, { version }));
    expect(narrow(input, {}, hints).operationHints).toEqual({
      'POST /token': {
        split: [{ name: 'createTokenWithCode', targetVariant: codeName, exposedParams: ['code', SECRET] }],
        defaults: { [SECRET]: 'from the client' },
        inferFromClient: [SECRET],
      },
    });
    expect(narrow(input, OMIT, hints).operationHints).toEqual({
      'POST /token': {
        split: [{ name: 'createTokenWithCode', targetVariant: codeName, exposedParams: ['code'] }],
        defaults: {},
        inferFromClient: [],
      },
    });
  });

  it('keeps the variants of a body group that the marked variants can send', async () => {
    const groups = {
      'x-mutually-exclusive-body-groups': {
        credential: { optional: false, variants: { byPassword: ['password'], byCode: ['code'] } },
      },
    };
    const doc = tokenDoc({ [JSON_TYPE]: tokenBody(version, ['code']) }, { version, operation: groups });
    const input = await parse(doc);
    const names = (spec: ApiSpec): string[] | undefined =>
      opOf(spec).parameterGroups?.flatMap((g) =>
        g.variants.map((v) => `${g.name}.${v.name}: ${v.parameters.map((p) => p.name)}`),
      );
    expect(names(input)).toEqual(['credential.byPassword: password', 'credential.byCode: code']);
    expect(names(narrow(input).spec)).toEqual(['credential.byCode: code']);
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g23: left as it is, OpenAPI %s', (version) => {
  it('keeps a folded body without a marked variant as written, beside a body that keeps the operation', async () => {
    // The JSON body has no marked variant, so it is one object: the IR of before the follow-up.
    // The surface reads an object as a body that is not a union, and such a body stays.
    const content = { [JSON_TYPE]: tokenBody(version, []), [FORM_TYPE]: tokenBody(version, ['code']) };
    const input = await parse(tokenDoc(content, { version }));
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual({ [JSON_TYPE]: 'CreateTokenRequest', [FORM_TYPE]: ['code'] });
    expect(entryOf(opOf(spec), JSON_TYPE)).toEqual(entryOf(opOf(input), JSON_TYPE));
    expect(modelOf(spec, 'CreateTokenRequest').fields.map((f) => f.name)).toEqual([
      'grant_type',
      'password',
      SECRET,
      'code',
      'refresh',
    ]);
    // `omitFields` holds for that object too.
    const omitted = narrow(input, OMIT).spec;
    expect(modelOf(omitted, 'CreateTokenRequest').fields.map((f) => f.name)).toEqual([
      'grant_type',
      'password',
      'code',
      'refresh',
    ]);
    expectNotSent(omitted, SECRET);
  });

  it('drops that body when one of its variants is a $ref to a component: the body is then a union', async () => {
    // The way to drop a media type of which a public client can send no variant.
    const unmarked = { oneOf: [ref('PasswordGrant'), grant(version, 'refresh')], ...KEYWORD };
    const content = { [JSON_TYPE]: unmarked, [FORM_TYPE]: tokenBody(version, ['code']) };
    const input = await parse(tokenDoc(content, { version }));
    expect(unionOf(entryOf(opOf(input), JSON_TYPE))?.variants).toHaveLength(2);
    const { spec } = narrow(input);
    expect(bodies(spec)).toEqual({ [FORM_TYPE]: ['code'] });
    expect(opOf(spec).requestBodyContentType).toBe(FORM_TYPE);
  });

  it('keeps the mapping of the full body when two variants pin one value: no entry', async () => {
    // The parser derives no mapping when two variants pin one value, and a narrowed union keeps
    // the entries of the full union (`narrowUnion`). The document by hand has one variant, so
    // its mapping has one entry. The same holds for each union body, a `oneOf` component too.
    const twice = {
      oneOf: [grant(version, 'code', MARK), { ...grant(version, 'code'), required: ['grant_type', 'code'] }],
      ...KEYWORD,
    };
    const input = await parse(tokenDoc({ [JSON_TYPE]: twice }, { version }));
    expect(unionOf(opOf(input).requestBody)?.discriminator).toEqual({ property: 'grant_type', mapping: {} });
    const narrowed = unionOf(opOf(narrow(input).spec).requestBody);
    expect(narrowed?.variants).toHaveLength(1);
    expect(narrowed?.discriminator).toEqual({ property: 'grant_type', mapping: {} });
    const hand = unionOf(
      opOf(narrow(await parse(tokenDoc({ [JSON_TYPE]: byHand(twice) }, { version }))).spec).requestBody,
    );
    expect(Object.keys(hand?.discriminator?.mapping ?? {})).toEqual(['code']);
  });

  it('moves a query parameter that only the narrowed body owns to bodyOwnedQueryParams', async () => {
    // Since follow-up G30 the run moves such a parameter to `bodyOwnedQueryParams`
    // (`followBodyOwnedQueryParams`), as the parser does for the document by hand. Before, it
    // stayed in `queryParams`: `{ query: ['code'], owned: [SECRET] }`.
    const operation = {
      parameters: [
        { name: 'code', in: 'query', schema: str },
        { name: SECRET, in: 'query', schema: str },
      ],
    };
    const body = tokenBody(version, ['code']);
    const lists = (spec: ApiSpec): Record<string, string[]> => ({
      query: opOf(spec).queryParams.map((p) => p.name),
      owned: (opOf(spec).bodyOwnedQueryParams ?? []).map((p) => p.name),
    });
    const input = await parse(tokenDoc({ [JSON_TYPE]: body }, { version, operation }));
    // Each variant has `client_secret`, and only the `code` variant has `code`.
    expect(lists(input)).toEqual({ query: ['code'], owned: [SECRET] });
    expect(lists(narrow(input).spec)).toEqual({ query: [], owned: ['code', SECRET] });
    const hand = await parse(tokenDoc({ [JSON_TYPE]: byHand(body) }, { version, operation }));
    expect(lists(narrow(hand).spec)).toEqual({ query: [], owned: ['code', SECRET] });
    expect(lists(narrow(input).spec)).toEqual(lists(hand));
  });

  it.each([
    ['under the keyword', KEYWORD],
    ['without the keyword', {}],
  ])(
    'reads an inline variant with the name and the fields of a component as that component, %s',
    async (_label, keyword) => {
      // The parser makes one model of an inline schema and a component that have one name and
      // one shape, and an extension is no part of the shape ("Not shape" in
      // `docs/architecture/ir-types.md`). The model has the keys of the component. So the mark of
      // the component counts, and the mark of the variant does not. That rule is not the fold:
      // the body without the keyword gives the same result, before the follow-up too.
      const [passwordName, codeName] =
        version === '3.1.0'
          ? ['PasswordCreateTokenRequest', 'CodeCreateTokenRequest']
          : ['CreateTokenRequest', 'CreateTokenRequestWithCode'];
      const body = { oneOf: [grant(version, 'password'), grant(version, 'code', MARK)], ...keyword };
      // A component with the name and the fields of the marked variant, and without the mark.
      const unmarked = { [codeName]: grant(version, 'code') };
      const lost = await parse(tokenDoc({ [JSON_TYPE]: body }, { version, schemas: unmarked }));
      expect(variantsOf(lost, opOf(lost).requestBody).map((m) => [m.name, isPublicClient(m)])).toEqual([
        [passwordName, false],
        [codeName, false],
      ]);
      expect(narrow(lost).spec.services).toEqual([]);
      // A component with the name and the fields of the other variant, and with the mark.
      const marked = { [passwordName]: grant(version, 'password', MARK) };
      const gained = await parse(tokenDoc({ [JSON_TYPE]: body }, { version, schemas: marked }));
      expect(variantsOf(gained, opOf(gained).requestBody).map((m) => [m.name, isPublicClient(m)])).toEqual([
        [passwordName, true],
        [codeName, true],
      ]);
      expect(bodies(narrow(gained).spec)).toEqual({ [JSON_TYPE]: ['password', 'code'] });
      // A component with that name and other fields is another model: the variant has a name of
      // its own, and its own mark.
      const other = { [codeName]: { type: 'object', properties: { other: str } } };
      const apart = narrow(await parse(tokenDoc({ [JSON_TYPE]: body }, { version, schemas: other }))).spec;
      expect(bodies(apart)).toEqual({ [JSON_TYPE]: ['code'] });
      expect(variantsOf(apart, opOf(apart).requestBody).map((m) => m.name)).not.toContain(codeName);
    },
  );

  it('keeps the folded body of an operation that carries the mark, when no variant carries it', async () => {
    const doc = tokenDoc({ [JSON_TYPE]: tokenBody(version, []) }, { version, operation: MARK });
    const input = await parse(doc);
    const { spec } = narrow(input);
    expect(opOf(spec).requestBody).toEqual({ kind: 'model', name: 'CreateTokenRequest' });
    expect(modelOf(spec, 'CreateTokenRequest')).toEqual(modelOf(input, 'CreateTokenRequest'));
  });
});
