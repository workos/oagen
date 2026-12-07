import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { extractOperations } from '../../src/parser/operations.js';
import { parseCommand } from '../../src/cli/parse.js';
import { expandDocUrls } from '../../src/utils/expand-doc-urls.js';
import { CATCH_ALL_FIELD_DESCRIPTION, isCatchAllField } from '../../src/ir/body-field.js';
import { bodyOwnedQueryParamNames, documentQueryParams } from '../../src/ir/body-owned-query-params.js';
import type { ApiSpec, Operation } from '../../src/ir/types.js';

/**
 * G30 (follow-up of #822): the parser writes `Operation.queryParamOrder`, the
 * names of the query parameters of an operation in the order of the
 * document. `queryParams` and `bodyOwnedQueryParams` are two lists, and
 * before this key no place said where a parameter of one list is among the
 * parameters of the other. The public-client surface needs that place when
 * a narrowed body gets or loses a query parameter.
 *
 * The parser does not change which list a parameter is in. It reads the
 * schema of the body for that, as before. The last block compares that
 * reader with the reader of the models that the public-client surface asks
 * (`bodyOwnedQueryParamNames`).
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const XML_TYPE = 'application/xml';
const STRING = { type: 'string' };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function specFile(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g30-order-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** The IR of `doc`, with each warning of the parser. */
async function parse(doc: unknown): Promise<{ spec: ApiSpec; warnings: string[] }> {
  const file = await specFile(doc);
  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(String(args[0]));
  });
  try {
    return { spec: await parseSpec(file), warnings };
  } finally {
    warn.mockRestore();
  }
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const object = (names: string[], extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: Object.fromEntries(names.map((n) => [n, STRING])),
  ...extra,
});
const query = (name: string, more: Record<string, unknown> = {}) => ({ name, in: 'query', schema: STRING, ...more });

const SCHEMAS: Record<string, unknown> = {
  Dog: object(['name', 'breed']),
  Cat: object(['name', 'indoor']),
  Pet: object(['id']),
};

interface PetsDoc {
  openapi: string;
  /** The parameters of the operation: a name is a query parameter of that name. */
  parameters: (string | Record<string, unknown>)[];
  /** The schema of the JSON body, or the `content` map of the body. No body when absent. */
  body?: unknown;
  content?: Record<string, unknown>;
  method?: string;
  /** More keys of the Operation Object, of the Path Item and of `components`. */
  operation?: Record<string, unknown>;
  pathItem?: Record<string, unknown>;
  components?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
}

/** A document with one operation at `/pets/{id}` (`createPet`). */
function petsDoc({
  openapi,
  parameters,
  body,
  content,
  method = 'post',
  operation,
  pathItem,
  components,
  schemas,
}: PetsDoc) {
  const media = content ?? (body === undefined ? undefined : { [JSON_TYPE]: body });
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: STRING }],
        ...pathItem,
        [method]: {
          operationId: 'createPet',
          tags: ['Pets'],
          parameters: parameters.map((p) => (typeof p === 'string' ? query(p) : p)),
          ...(media
            ? {
                requestBody: {
                  content: Object.fromEntries(Object.entries(media).map(([type, schema]) => [type, { schema }])),
                },
              }
            : {}),
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
      },
    },
    components: { schemas: { ...SCHEMAS, ...schemas }, ...components },
  };
}

const opOf = (spec: ApiSpec): Operation => {
  const found = spec.services.flatMap((s) => s.operations).find((o) => o.name === 'createPet');
  if (!found) throw new Error('no operation createPet');
  return found;
};
const names = (params: { name: string }[] | undefined): string[] => (params ?? []).map((p) => p.name);

/** The two lists and the key of an operation, as names. */
const lists = (o: Operation) => ({
  query: names(o.queryParams),
  bodyOwned: names(o.bodyOwnedQueryParams),
  order: o.queryParamOrder,
});

/** The keys of the operation from `pathParams` to `headerParams`, as its JSON text has them. */
const keysAround = (o: Operation): string[] => {
  const keys = Object.keys(JSON.parse(JSON.stringify(o)) as object);
  return keys.slice(keys.indexOf('pathParams'), keys.indexOf('headerParams') + 1);
};

// ---------------------------------------------------------------------------
// The key
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g30: the parser writes the order of the query parameters, OpenAPI %s', (openapi) => {
  it('writes `queryParamOrder` when each of the two lists has a parameter', async () => {
    // `Dog` declares `name` and `breed`, so the body owns those two parameters.
    const { spec } = await parse(petsDoc({ openapi, parameters: ['q', 'name', 'z', 'breed'], body: ref('Dog') }));
    expect(lists(opOf(spec))).toEqual({
      query: ['q', 'z'],
      bodyOwned: ['name', 'breed'],
      order: ['q', 'name', 'z', 'breed'],
    });
    // The other order of the document gives the other key.
    const other = await parse(petsDoc({ openapi, parameters: ['breed', 'z', 'name', 'q'], body: ref('Dog') }));
    expect(lists(opOf(other.spec))).toEqual({
      query: ['z', 'q'],
      bodyOwned: ['breed', 'name'],
      order: ['breed', 'z', 'name', 'q'],
    });
  });

  it('gives the parameters of the two lists in the order of the document', async () => {
    const { spec } = await parse(petsDoc({ openapi, parameters: ['q', 'name', 'z', 'breed'], body: ref('Dog') }));
    const op = opOf(spec);
    expect(names(documentQueryParams(op))).toEqual(['q', 'name', 'z', 'breed']);
    // Each parameter is the object of its list.
    expect(documentQueryParams(op)[0]).toBe(op.queryParams[0]);
    expect(documentQueryParams(op)[1]).toBe(op.bodyOwnedQueryParams![0]);
  });

  it.each<[string, Partial<PetsDoc>, { query: string[]; bodyOwned: string[] }]>([
    ['the body owns no parameter', { parameters: ['q', 'z'], body: ref('Dog') }, { query: ['q', 'z'], bodyOwned: [] }],
    [
      'the body owns each query parameter',
      { parameters: ['breed', 'name'], body: ref('Dog') },
      { query: [], bodyOwned: ['breed', 'name'] },
    ],
    ['the operation has no query parameter', { parameters: [], body: ref('Dog') }, { query: [], bodyOwned: [] }],
    ['the operation has no body', { parameters: ['q', 'name'] }, { query: ['q', 'name'], bodyOwned: [] }],
    [
      'the parser reads no media type of the body',
      { parameters: ['q', 'name'], content: { [XML_TYPE]: ref('Dog') } },
      { query: ['q', 'name'], bodyOwned: [] },
    ],
    [
      'the method is `GET`',
      { parameters: ['q', 'name'], body: ref('Dog'), method: 'get' },
      { query: ['q', 'name'], bodyOwned: [] },
    ],
    [
      'the method is `DELETE`',
      { parameters: ['q', 'name'], body: ref('Dog'), method: 'delete' },
      { query: ['q', 'name'], bodyOwned: [] },
    ],
  ])('writes no key when %s', async (_name, doc, expected) => {
    const { spec } = await parse(petsDoc({ openapi, parameters: [], ...doc }));
    const op = opOf(spec);
    expect(lists(op)).toEqual({ ...expected, order: undefined });
    expect('queryParamOrder' in op).toBe(false);
    // One list alone holds the order of the document.
    expect(names(documentQueryParams(op))).toEqual([...expected.query, ...expected.bodyOwned]);
  });

  it('writes the key for the body that `requestBody` is read from', async () => {
    // The parser reads the JSON body `Dog`, also when the form body `Cat` is first.
    const content = { [FORM_TYPE]: ref('Cat'), [JSON_TYPE]: ref('Dog') };
    const { spec } = await parse(petsDoc({ openapi, parameters: ['indoor', 'q', 'breed'], content }));
    expect(lists(opOf(spec))).toEqual({
      query: ['indoor', 'q'],
      bodyOwned: ['breed'],
      order: ['indoor', 'q', 'breed'],
    });
  });

  it.each(['put', 'patch'])('writes the key on a %s too', async (method) => {
    const { spec } = await parse(petsDoc({ openapi, parameters: ['q', 'name'], body: ref('Dog'), method }));
    expect(lists(opOf(spec))).toEqual({ query: ['q'], bodyOwned: ['name'], order: ['q', 'name'] });
  });

  it('reads the order from the Path Item and from the operation, as it reads the parameters', async () => {
    const { spec } = await parse(
      petsDoc({
        openapi,
        pathItem: {
          parameters: [
            query('name'),
            { name: 'id', in: 'path', required: true, schema: STRING },
            query('q'),
            { name: 'breed', in: 'header', schema: STRING },
          ],
        },
        parameters: [
          'z',
          // Replaces the parameter of the Path Item, at the place of that parameter.
          query('q', { description: 'The query.' }),
          { $ref: '#/components/parameters/Breed' },
          // A parameter of another location with the name of a query parameter.
          { name: 'name', in: 'cookie', schema: STRING },
          { name: 'z', in: 'header', schema: STRING },
        ],
        body: ref('Dog'),
        components: { parameters: { Breed: query('breed') } },
      }),
    );
    const op = opOf(spec);
    expect(lists(op)).toEqual({ query: ['q', 'z'], bodyOwned: ['name', 'breed'], order: ['name', 'q', 'z', 'breed'] });
    expect(op.queryParams[0].description).toBe('The query.');
    // The key holds the query parameters only, each one time.
    expect(names(op.headerParams)).toEqual(['breed', 'z']);
    expect(names(op.cookieParams)).toEqual(['name']);
  });

  it('holds the name of a parameter that a group of parameters keeps in the query', async () => {
    // `Dog` declares `name`, and the group names the parameter `name`. So it stays a parameter.
    const { spec } = await parse(
      petsDoc({
        openapi,
        parameters: ['q', 'name', 'breed'],
        body: ref('Dog'),
        operation: {
          'x-mutually-exclusive-parameter-groups': {
            lookup: { optional: true, variants: { by_name: ['name'], by_q: ['q'] } },
          },
        },
      }),
    );
    expect(lists(opOf(spec))).toEqual({ query: ['q', 'name'], bodyOwned: ['breed'], order: ['q', 'name', 'breed'] });
  });

  it('puts the key after `bodyOwnedQueryParams`, in the IR and in its JSON text', async () => {
    const { spec } = await parse(petsDoc({ openapi, parameters: ['q', 'name'], body: ref('Dog') }));
    expect(keysAround(opOf(spec))).toEqual([
      'pathParams',
      'queryParams',
      'bodyOwnedQueryParams',
      'queryParamOrder',
      'headerParams',
    ]);
    const none = await parse(petsDoc({ openapi, parameters: ['q'], body: ref('Dog') }));
    expect(keysAround(opOf(none.spec))).toEqual(['pathParams', 'queryParams', 'headerParams']);
  });

  it('prints the key in `oagen parse`, and keeps it in the result of `expandDocUrls`', async () => {
    const doc = petsDoc({ openapi, parameters: ['q', 'name', 'z', 'breed'], body: ref('Dog') });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let printed: ApiSpec;
    try {
      await parseCommand({ spec: await specFile(doc) });
      printed = JSON.parse(String(log.mock.calls[0]![0])) as ApiSpec;
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
    expect(lists(opOf(printed))).toEqual({
      query: ['q', 'z'],
      bodyOwned: ['name', 'breed'],
      order: ['q', 'name', 'z', 'breed'],
    });
    const { spec } = await parse(doc);
    expect(printed).toEqual(JSON.parse(JSON.stringify(spec)));
    expect(lists(opOf(expandDocUrls(spec, 'https://example.com/docs')))).toEqual(lists(opOf(spec)));
  });

  it('writes the key when the operation reader runs alone', () => {
    const doc = petsDoc({ openapi, parameters: ['q', 'name', 'z', 'breed'], body: object(['name', 'breed']) });
    const { services } = extractOperations(doc.paths as never);
    expect(lists(services[0].operations[0])).toEqual({
      query: ['q', 'z'],
      bodyOwned: ['name', 'breed'],
      order: ['q', 'name', 'z', 'breed'],
    });
  });

  it('adds no warning, and changes no other key of the IR', async () => {
    const doc = petsDoc({ openapi, parameters: ['q', 'name', 'z', 'breed'], body: ref('Dog') });
    const { spec, warnings } = await parse(doc);
    expect(warnings).toEqual([]);
    const { queryParamOrder, ...rest } = opOf(spec);
    expect(queryParamOrder).toEqual(['q', 'name', 'z', 'breed']);
    // The same body with one query parameter in each of two documents: no key, and each other
    // key of the operation has the value that it has with the key.
    const ownedOnly = await parse(petsDoc({ openapi, parameters: ['name', 'breed'], body: ref('Dog') }));
    const { queryParams: _query, bodyOwnedQueryParams: _owned, ...common } = rest;
    const { queryParams: _otherQuery, bodyOwnedQueryParams: otherOwned, ...other } = opOf(ownedOnly.spec);
    expect(other).toEqual(common);
    expect(otherOwned).toEqual(rest.bodyOwnedQueryParams);
  });
});

// ---------------------------------------------------------------------------
// The reader of the schema and the reader of the models
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g30: the reader of the models beside the reader of the schema, OpenAPI %s', (openapi) => {
  /** Each name that a schema of these tests declares, as the query parameters of the operation. */
  const CANDIDATES = ['a', 'b', 'c', 'd', 'kind', 'base', 'additionalProperties', 'q'];
  const pin = (value: string) => (openapi === '3.0.3' ? { type: 'string', enum: [value] } : { const: value });
  const nullable = (schema: unknown) =>
    openapi === '3.0.3' ? { oneOf: [schema], nullable: true } : { oneOf: [schema, { type: 'null' }] };
  const KINDS = { a: '#/components/schemas/KindA', b: '#/components/schemas/KindB' };
  const schemas: Record<string, unknown> = {
    Base: object(['base']),
    A: object(['a', 'c']),
    B: object(['b', 'c']),
    KindA: { type: 'object', properties: { kind: pin('a'), a: STRING, c: STRING }, required: ['kind'] },
    KindB: { type: 'object', properties: { kind: pin('b'), b: STRING, c: STRING }, required: ['kind'] },
    AllOfRefs: { allOf: [ref('Base'), ref('A')] },
    AllOfInline: { allOf: [ref('Base'), object(['a'])] },
    Alias: ref('A'),
    AOrB: { oneOf: [ref('A'), ref('B')] },
    AnyAOrB: { anyOf: [ref('A'), ref('B')] },
    Inline: { oneOf: [object(['a', 'c']), object(['b', 'c'])] },
    Mixed: { oneOf: [object(['a', 'c']), ref('B')] },
    UnionAlias: ref('AOrB'),
    UnionAliasAlias: ref('UnionAlias'),
    UnionAllOf: { allOf: [ref('AOrB')] },
    KindsAlias: ref('Kinds'),
    Nested: { oneOf: [ref('AOrB'), ref('A')] },
    Self: { oneOf: [ref('Self'), ref('A')] },
    OnlyA: { oneOf: [ref('A')] },
    Kinds: { oneOf: [ref('KindA'), ref('KindB')], discriminator: { propertyName: 'kind', mapping: KINDS } },
    Shape: {
      allOf: [
        ref('Base'),
        {
          oneOf: [
            { type: 'object', properties: { kind: pin('a'), a: STRING, c: STRING }, required: ['kind'] },
            { type: 'object', properties: { kind: pin('b'), b: STRING, c: STRING }, required: ['kind'] },
          ],
        },
      ],
    },
    KindD: { type: 'object', properties: { kind: pin('d'), d: STRING }, required: ['kind'] },
    PartShape: {
      allOf: [
        ref('Base'),
        { oneOf: [ref('KindA'), ref('KindB'), ref('KindD')], discriminator: { propertyName: 'kind', mapping: KINDS } },
      ],
    },
    Extra: { ...object(['a']), additionalProperties: { type: 'integer' } },
    Merged: { allOf: [ref('Base'), { oneOf: [object(['a', 'c']), object(['b', 'c'])] }] },
    MergedAny: { allOf: [ref('Base'), { anyOf: [object(['a', 'c']), object(['b', 'c'])] }] },
    MergedRefs: { allOf: [ref('Base'), ref('AOrB')] },
    Beside: { type: 'object', properties: { d: STRING }, oneOf: [ref('A'), ref('B')] },
    OverMerged: { allOf: [ref('Merged'), object(['d'])] },
    Never: { type: 'object', properties: { a: STRING, c: false } },
  };

  /** The names that the two readers give to the body, for the body `body`. */
  async function readers(body: unknown) {
    const { spec, warnings } = await parse(petsDoc({ openapi, parameters: CANDIDATES, body, schemas }));
    const op = opOf(spec);
    const byModels = bodyOwnedQueryParamNames(op, new Map(spec.models.map((m) => [m.name, m])));
    return {
      schema: names(op.bodyOwnedQueryParams),
      models: CANDIDATES.filter((name) => byModels.has(name)),
      warnings,
    };
  }

  // A body that is a model with properties of its own, or a union of such models.
  it.each<[string, unknown, string[]]>([
    ['an inline object', object(['a', 'c']), ['a', 'c']],
    ['a $ref to an object', ref('A'), ['a', 'c']],
    ['an alias of an object', ref('Alias'), ['a', 'c']],
    ['an allOf of two $ref', ref('AllOfRefs'), ['a', 'c', 'base']],
    ['an allOf of a $ref and an inline object', ref('AllOfInline'), ['a', 'base']],
    ['an inline allOf', { allOf: [ref('Base'), object(['a'])] }, ['a', 'base']],
    ['an inline oneOf of $ref', { oneOf: [ref('A'), ref('B')] }, ['c']],
    ['an inline anyOf of $ref', { anyOf: [ref('A'), ref('B')] }, ['c']],
    ['an inline oneOf of inline objects', { oneOf: [object(['a', 'c']), object(['b', 'c'])] }, ['c']],
    ['an inline anyOf of inline objects', { anyOf: [object(['a', 'c']), object(['b', 'c'])] }, ['c']],
    ['an inline oneOf of one $ref', { oneOf: [ref('A')] }, ['a', 'c']],
    ['a oneOf component of $ref', ref('AOrB'), ['c']],
    ['an anyOf component of $ref', ref('AnyAOrB'), ['c']],
    ['a oneOf component of inline objects', ref('Inline'), ['c']],
    ['a oneOf component of an inline object and a $ref', ref('Mixed'), ['c']],
    ['a oneOf component of one $ref', ref('OnlyA'), ['a', 'c']],
    ['an alias of a union component', ref('UnionAlias'), ['c']],
    ['an alias of an alias of a union component', ref('UnionAliasAlias'), ['c']],
    ['an allOf of one $ref to a union component', ref('UnionAllOf'), ['c']],
    ['an alias of a union with a discriminator and a mapping', ref('KindsAlias'), ['c', 'kind']],
    ['a union component as a variant of a union component', ref('Nested'), ['c']],
    ['a union component as a variant of an inline union', { oneOf: [ref('AOrB'), ref('Base')] }, []],
    ['a union component that names itself', ref('Self'), []],
    ['a union with a discriminator and a mapping', ref('Kinds'), ['c', 'kind']],
    ['a model that dispatches on a discriminator', ref('Shape'), ['c', 'kind', 'base']],
    ['a nullable wrapper around an object', nullable(ref('A')), ['a', 'c']],
    ['a nullable wrapper around a union component', nullable(ref('AOrB')), ['c']],
    ['a union with a variant that is not an object', { oneOf: [ref('A'), STRING] }, []],
    ['a model with additionalProperties', ref('Extra'), ['a']],
    ['an array', { type: 'array', items: ref('A') }, []],
    ['a string', STRING, []],
  ])('gives the names of the parser for %s', async (_name, body, expected) => {
    const { schema, models } = await readers(body);
    expect(schema).toEqual(expected);
    expect(models).toEqual(expected);
  });

  // The models do not tell a field of one branch from a field of each value.
  it.each<[string, unknown, string[], string[]]>([
    ['an allOf with a oneOf member of inline objects', ref('Merged'), ['c', 'base'], ['a', 'b', 'c', 'base']],
    ['an allOf with an anyOf member of inline objects', ref('MergedAny'), ['c', 'base'], ['a', 'b', 'c', 'base']],
    ['an allOf with a member that is a union component', ref('MergedRefs'), ['c', 'base'], ['a', 'b', 'c', 'base']],
    [
      'the same allOf written inline',
      { allOf: [ref('Base'), { oneOf: [object(['a', 'c']), object(['b', 'c'])] }] },
      ['c', 'base'],
      ['a', 'b', 'c', 'base'],
    ],
    ['a component with properties beside a oneOf', ref('Beside'), ['c', 'd'], ['a', 'b', 'c', 'd']],
    ['an allOf over such a model', ref('OverMerged'), ['c', 'd', 'base'], ['a', 'b', 'c', 'd', 'base']],
    // The model dispatches to the two variants of the `mapping`, and no key of the IR holds the third one.
    [
      'a model that dispatches with a mapping for a part of its variants',
      ref('PartShape'),
      ['kind', 'base'],
      ['c', 'kind', 'base'],
    ],
  ])('gives more names than the parser for %s', async (_name, body, bySchema, byModels) => {
    const { schema, models } = await readers(body);
    expect(schema).toEqual(bySchema);
    expect(models).toEqual(byModels);
  });

  it('tells the field of the keyword `additionalProperties` from a property of that name', async () => {
    // The parser gives the field of the keyword a doc text of its own, and the reader of the
    // models reads that field as no named field (`isCatchAllField`). A property named
    // `additionalProperties` is a field as each other, also when it is a map.
    const map = { type: 'object', additionalProperties: STRING };
    const more = {
      Keyword: { ...object(['a']), additionalProperties: STRING },
      Property: { type: 'object', properties: { a: STRING, additionalProperties: map } },
      Both: { type: 'object', properties: { a: STRING, additionalProperties: map }, additionalProperties: STRING },
    };
    const { spec } = await parse(petsDoc({ openapi, parameters: CANDIDATES, body: ref('Keyword'), schemas: more }));
    const catchAlls = (name: string) => spec.models.find((m) => m.name === name)!.fields.map(isCatchAllField);
    expect(catchAlls('Keyword')).toEqual([false, true]);
    expect(catchAlls('Property')).toEqual([false, false]);
    expect(catchAlls('Both')).toEqual([false, false, true]);
    expect(spec.models.find((m) => m.name === 'Keyword')!.fields[1].description).toBe(CATCH_ALL_FIELD_DESCRIPTION);
    for (const [body, expected] of [
      ['Keyword', ['a']],
      ['Property', ['a', 'additionalProperties']],
      ['Both', ['a', 'additionalProperties']],
    ] as const) {
      const parsed = await parse(petsDoc({ openapi, parameters: CANDIDATES, body: ref(body), schemas: more }));
      const op = opOf(parsed.spec);
      const byModels = bodyOwnedQueryParamNames(op, new Map(parsed.spec.models.map((m) => [m.name, m])));
      expect(names(op.bodyOwnedQueryParams)).toEqual(expected);
      expect(CANDIDATES.filter((name) => byModels.has(name))).toEqual(expected);
    }
  });

  it('gives fewer names than the parser for a property that no model of the body holds', async () => {
    // `d` is beside a `oneOf` of `$ref`s in an inline body. The parser says that the variants do
    // not carry it, and types the body as the union of `A` and `B`: no model has a field `d`.
    const beside = await readers({ type: 'object', properties: { d: STRING }, oneOf: [ref('A'), ref('B')] });
    expect(beside.schema).toEqual(['c', 'd']);
    expect(beside.models).toEqual(['c']);
    expect(beside.warnings.filter((w) => w.includes('`properties` beside `oneOf`'))).toHaveLength(1);
    // `Never` declares `c` as `false`: no value has it, and the model has no field `c`.
    const never = await readers({ oneOf: [ref('Never'), ref('A')] });
    expect(never.schema).toEqual(['a', 'c']);
    expect(never.models).toEqual(['a']);
  });
});
