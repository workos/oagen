import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Operation, Parameter } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';

/**
 * Follow-up G02 (of #822 and #826): `publicClientOmitFields` names the
 * fields that a public client never sends. The run removed such a field from
 * the request bodies, the body groups and the hints. A parameter of an
 * operation with that name stayed: `queryParams=[client_secret,code,state]`.
 * An emitter then writes the secret into the URL, a header or a cookie.
 *
 * Now each kept operation loses its query, header and cookie parameters
 * with such a name: from `queryParams`, `bodyOwnedQueryParams`,
 * `headerParams`, `cookieParams` and from each group of
 * `x-mutually-exclusive-parameter-groups`. Two kinds of parameter stay: a
 * path parameter, and a query parameter that `pagination` names.
 *
 * The oracle has two parts. No operation of the surface has a parameter
 * that must leave (a check that is written apart from the code under test).
 * And the surface of a document is the surface of the same document with
 * those parameters deleted by hand.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// The OpenAPI version changes no result of these tests. They run for one version.
const VERSIONS = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const SECRET = 'client_secret';
const CODE = 'code';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const MARK = { 'x-public-client': true };
const TEXT = { type: 'string' };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g02-parameters-'));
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

type Hints = Record<string, OperationHint>;

/**
 * The surface, with three checks that each case must pass: the run does not
 * change its input, a second run over the result changes nothing, and no
 * operation of the result has a parameter that must leave.
 */
function narrow(input: ApiSpec, hints?: Hints, options: PublicClientOptions = {}): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  const twice = toPublicClientSurface(once.spec, once.operationHints, options);
  expect(twice).toEqual(once);
  expect(omittedParameters(once, options.omitFields ?? [])).toEqual([]);
  return once;
}

/** `value` as a reader gets it that wrote it to JSON and read it again: no two places share an object. */
const reread = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const oneOf = (...names: string[]) => ({ oneOf: names.map(schemaRef) });
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});
const parameter = (name: string, location: string, more: Record<string, unknown> = {}) => ({
  name,
  in: location,
  schema: TEXT,
  ...(location === 'path' ? { required: true } : {}),
  ...more,
});
const body = (content: Record<string, unknown>) => ({
  requestBody: {
    content: Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }])),
  },
});
const groupsOf = (variants: Record<string, string[]>, optional = false) => ({
  'x-mutually-exclusive-parameter-groups': { auth: { optional, variants } },
});

/** `PkceGrant` and `SecretGrant` carry `x-public-client: true`. */
const SCHEMAS: Record<string, unknown> = {
  PasswordGrant: object({ email: TEXT, [SECRET]: TEXT }),
  CodeGrant: object({ [CODE]: TEXT, [SECRET]: TEXT }),
  PkceGrant: object({ [CODE]: TEXT, code_verifier: TEXT }, MARK),
  SecretGrant: object({ [CODE]: TEXT, [SECRET]: TEXT }, MARK),
  KeptGrant: oneOf('PkceGrant', 'PasswordGrant'),
  Holder: object({ leaf: schemaRef('Leaf'), note: TEXT }),
  Leaf: object({ id: TEXT, [SECRET]: TEXT, [CODE]: TEXT }),
  GroupBody: object({ client_id: TEXT, [SECRET]: TEXT, state: TEXT, [CODE]: TEXT }),
  Token: object({ access_token: TEXT }),
};

interface TokenDoc {
  openapi: string;
  /** The keys of the Operation Object of `createToken`. */
  operation: Record<string, unknown>;
  method?: string;
  route?: string;
  /** The keys of the Path Item Object of `createToken`. */
  pathItem?: Record<string, unknown>;
  /** More paths, before and after the path of `createToken`. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
}

/** A document with the operation `createToken`. */
function tokenDoc({
  openapi,
  operation,
  method = 'post',
  route = '/token',
  pathItem,
  before,
  after,
  ...more
}: TokenDoc) {
  return {
    openapi,
    info: { title: 'Tokens', version: '1.0.0' },
    paths: {
      ...before,
      [route]: {
        ...pathItem,
        [method]: {
          operationId: 'createToken',
          tags: ['Tokens'],
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
      },
      ...after,
    },
    components: {
      schemas: { ...SCHEMAS, ...more.schemas },
      ...(more.parameters ? { parameters: more.parameters } : {}),
    },
  };
}

const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const opNamed = (spec: ApiSpec, name = 'createToken'): Operation => {
  const found = allOps(spec).find((o) => o.name === name);
  if (!found) throw new Error(`no operation ${name}`);
  return found;
};
const names = (params: { name: string }[] | undefined): string => (params ?? []).map((p) => p.name).join(',');

/** One line for an operation: each list of parameters, and each group with its wrapper name. */
const lists = (o: Operation): string =>
  `path=[${names(o.pathParams)}] query=[${names(o.queryParams)}] bodyOwned=[${names(o.bodyOwnedQueryParams)}] ` +
  `header=[${names(o.headerParams)}] cookie=[${names(o.cookieParams)}]` +
  (o.parameterGroups
    ? ` groups=[${o.parameterGroups
        .map(
          (g) =>
            `${g.name} (${g.wrapperName}): ${g.variants.map((v) => `${v.name}(${names(v.parameters)})`).join(' | ')}`,
        )
        .join('; ')}]`
    : '');

// ---------------------------------------------------------------------------
// The oracle, written apart from the code under test
// ---------------------------------------------------------------------------

const LISTS = ['queryParams', 'bodyOwnedQueryParams', 'headerParams', 'cookieParams'] as const;

/** Whether parameter `p`, in list `list` of operation `o`, must leave with the names `omit`. */
function mustLeave(o: Operation, list: (typeof LISTS)[number], p: Parameter, omit: readonly string[]): boolean {
  if (!omit.includes(p.name)) return false;
  // The iterator of the operation sends a parameter that `pagination` names.
  return !(list === 'queryParams' && (o.pagination?.param === p.name || o.pagination?.limitParam === p.name));
}

/** Each place of the surface that shows a parameter that must leave: a list, a group, a hint. */
function omittedParameters(surface: PublicClientSurface, omit: readonly string[]): string[] {
  const out: string[] = [];
  for (const o of allOps(surface.spec)) {
    const key = keyOf(o);
    for (const list of LISTS) {
      for (const p of o[list] ?? []) if (mustLeave(o, list, p, omit)) out.push(`${key} ${list} ${p.name}`);
      // The parser writes no empty optional list.
      if (list !== 'queryParams' && list !== 'headerParams' && o[list]?.length === 0) out.push(`${key} ${list} is []`);
    }
    // A member with an omitted name is a parameter that stays: a path parameter, or one of the iterator.
    const stays = new Set<Parameter>([
      ...o.pathParams,
      ...o.queryParams.filter((p) => !mustLeave(o, 'queryParams', p, omit)),
    ]);
    if (o.parameterGroups?.length === 0) out.push(`${key} parameterGroups is []`);
    for (const group of o.parameterGroups ?? []) {
      if (group.variants.length === 0) out.push(`${key} group ${group.name} has no variant`);
      for (const variant of group.variants) {
        if (variant.parameters.length === 0) out.push(`${key} group ${group.name}.${variant.name} has no member`);
        for (const member of variant.parameters) {
          if (omit.includes(member.name) && !stays.has(member)) {
            out.push(`${key} group ${group.name}.${variant.name}.${member.name}`);
          }
        }
      }
    }
    const hint = surface.operationHints?.[key];
    for (const name of hint ? omit : []) {
      if (hint!.defaults && name in hint!.defaults) out.push(`${key} hint defaults.${name}`);
      if (hint!.inferFromClient?.includes(name)) out.push(`${key} hint inferFromClient.${name}`);
      for (const s of hint!.split ?? []) {
        if (s.defaults && name in s.defaults) out.push(`${key} hint split ${s.name} defaults.${name}`);
        for (const list of ['inferFromClient', 'exposedParams', 'optionalParams'] as const) {
          if (s[list]?.includes(name)) out.push(`${key} hint split ${s.name} ${list}.${name}`);
        }
      }
    }
  }
  return out;
}

/** `surface` without the wrapper name of each group. */
function withoutWrapperNames(surface: PublicClientSurface): unknown {
  return {
    ...surface,
    spec: {
      ...surface.spec,
      services: surface.spec.services.map((s) => ({
        ...s,
        operations: s.operations.map((o) =>
          o.parameterGroups
            ? { ...o, parameterGroups: o.parameterGroups.map(({ wrapperName: _wrapper, ...group }) => group) }
            : o,
        ),
      })),
    },
  };
}

/** No wrapper name of the surface has two lists of members. */
function expectOneShapeForEachName(spec: ApiSpec): void {
  const shapes = new Map<string, string>();
  for (const group of allOps(spec).flatMap((o) => o.parameterGroups ?? [])) {
    const shape = JSON.stringify(group.variants.map((v) => [v.name, v.parameters.map((p) => [p.name, p.type])]));
    const key = group.wrapperName ?? group.name;
    expect(shapes.get(key) ?? shape).toBe(shape);
    shapes.set(key, shape);
  }
}

// ---------------------------------------------------------------------------
// The documents of the follow-up
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: the documents of the follow-up, OpenAPI %s', (openapi) => {
  const three = { parameters: [SECRET, CODE, 'state'].map((name) => parameter(name, 'query')) };
  const publicBody = body({ [JSON_TYPE]: oneOf('PkceGrant', 'PasswordGrant') });

  // Each row: the document, the line of the parser, and the line of the surface with
  // `omitFields: ['client_secret']`. Before the fix, rows 1 to 6 gave the first line with the option
  // too. Row 7 gave `bodyOwned=[client_secret]`. The surface without the option has the line of
  // the parser, but for row 1, which has a line of its own: the narrowed body `PkceGrant` gets
  // the parameter `code` (follow-up G30). Before that, row 1 had the line of the parser on the
  // surface, and `query=[code,state] bodyOwned=[]` with the option.
  const ROWS: [string, Omit<TokenDoc, 'openapi'>, string, string, string?][] = [
    [
      '#822, case 5: a query parameter that no body owns, in an operation kept through its variants',
      { operation: { ...three, ...publicBody } },
      'path=[] query=[client_secret,code,state] bodyOwned=[] header=[] cookie=[]',
      'path=[] query=[state] bodyOwned=[code] header=[] cookie=[]',
      'path=[] query=[client_secret,state] bodyOwned=[code] header=[] cookie=[]',
    ],
    [
      '#822, case 6: the same, in an operation that carries the mark and has no body',
      { operation: { ...three, ...MARK } },
      'path=[] query=[client_secret,code,state] bodyOwned=[] header=[] cookie=[]',
      'path=[] query=[code,state] bodyOwned=[] header=[] cookie=[]',
    ],
    [
      'a header parameter and a cookie parameter',
      {
        operation: {
          parameters: [parameter(SECRET, 'header'), parameter(SECRET, 'cookie'), parameter('trace', 'header')],
          ...MARK,
        },
      },
      'path=[] query=[] bodyOwned=[] header=[client_secret,trace] cookie=[client_secret]',
      'path=[] query=[] bodyOwned=[] header=[trace] cookie=[]',
    ],
    [
      'a parameter of the path item, and a $ref to components.parameters',
      {
        operation: { parameters: [{ $ref: '#/components/parameters/Secret' }, parameter('state', 'query')], ...MARK },
        pathItem: { parameters: [parameter(SECRET, 'query'), parameter(CODE, 'query')] },
        parameters: { Secret: parameter(SECRET, 'header') },
      },
      'path=[] query=[client_secret,code,state] bodyOwned=[] header=[client_secret] cookie=[]',
      'path=[] query=[code,state] bodyOwned=[] header=[] cookie=[]',
    ],
    [
      'a member of a group of x-mutually-exclusive-parameter-groups',
      {
        operation: {
          parameters: [SECRET, 'client_id', CODE].map((name) => parameter(name, 'query')),
          ...groupsOf({ key: ['client_id', SECRET], code: [CODE] }),
          ...MARK,
        },
      },
      'path=[] query=[client_secret,client_id,code] bodyOwned=[] header=[] cookie=[] groups=[auth (auth): key(client_id,client_secret) | code(code)]',
      'path=[] query=[client_id,code] bodyOwned=[] header=[] cookie=[] groups=[auth (auth): key(client_id) | code(code)]',
    ],
    [
      'a required query parameter',
      {
        operation: { parameters: [parameter(SECRET, 'query', { required: true }), parameter(CODE, 'query')], ...MARK },
      },
      'path=[] query=[client_secret,code] bodyOwned=[] header=[] cookie=[]',
      'path=[] query=[code] bodyOwned=[] header=[] cookie=[]',
    ],
    [
      'the body owns the query parameter: each variant declares the field',
      { operation: { ...three, ...body({ [JSON_TYPE]: oneOf('PasswordGrant', 'CodeGrant') }), ...MARK } },
      'path=[] query=[code,state] bodyOwned=[client_secret] header=[] cookie=[]',
      'path=[] query=[code,state] bodyOwned=[] header=[] cookie=[]',
    ],
  ];

  it.each(ROWS)('removes %s', async (_name, doc, written, omitted, surface = written) => {
    const input = await parse(tokenDoc({ openapi, ...doc }));
    // Without the option, the lists are the lists of the parser, or those of the narrowed body.
    expect(lists(opNamed(input))).toBe(written);
    expect(lists(opNamed(narrow(input).spec))).toBe(surface);
    expect(lists(opNamed(narrow(input, undefined, OMIT).spec))).toBe(omitted);
    // A name that no parameter has changes nothing.
    expect(lists(opNamed(narrow(input, undefined, { omitFields: ['nobody'] }).spec))).toBe(surface);
  });

  it('gives one run and two runs the same lists for the document of #826', async () => {
    // The JSON body has no marked variant, and each of its variants declares `client_secret`. So
    // the parser gives the query parameter to the body. The form body keeps `PkceGrant`, which has
    // no such field.
    const input = await parse(
      tokenDoc({
        openapi,
        operation: {
          parameters: [parameter(SECRET, 'query'), parameter('q', 'query')],
          ...body({
            [JSON_TYPE]: oneOf('PasswordGrant', 'CodeGrant'),
            [FORM_TYPE]: oneOf('PkceGrant', 'PasswordGrant'),
          }),
        },
      }),
    );
    expect(lists(opNamed(input))).toBe('path=[] query=[q] bodyOwned=[client_secret] header=[] cookie=[]');
    const one = narrow(input, undefined, OMIT);
    // Before the fix: `query=[q] bodyOwned=[client_secret]`.
    expect(lists(opNamed(one.spec))).toBe('path=[] query=[q] bodyOwned=[] header=[] cookie=[]');
    // A run without the name moves the parameter back to `queryParams` (#822), to its place in
    // the document (follow-up G30). Before that, it went to the end: `query=[q,client_secret]`.
    const first = narrow(input);
    expect(lists(opNamed(first.spec))).toBe('path=[] query=[client_secret,q] bodyOwned=[] header=[] cookie=[]');
    // A later run with the name removes it. Before the fix: `query=[q,client_secret]`.
    const second = narrow(first.spec, first.operationHints, OMIT);
    expect(lists(opNamed(second.spec))).toBe('path=[] query=[q] bodyOwned=[] header=[] cookie=[]');
    expect(second).toEqual(one);
  });

  it('keeps a path parameter with the name: the URL has no value without it', async () => {
    const doc = tokenDoc({
      openapi,
      route: `/token/{${SECRET}}`,
      operation: { parameters: [parameter(SECRET, 'path'), parameter(CODE, 'query')], ...MARK },
    });
    const input = await parse(doc);
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(lists(kept)).toBe('path=[client_secret] query=[code] bodyOwned=[] header=[] cookie=[]');
    // The run does not change the operation: it is the object of the document.
    expect(kept).toBe(opNamed(input));
  });
});

// ---------------------------------------------------------------------------
// Each location, and each way to declare a parameter
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: where the document declares the parameter, OpenAPI %s', (openapi) => {
  const bystanders = [parameter('state', 'query'), parameter('trace', 'header'), parameter('session', 'cookie')];
  const surfaceOf = async (doc: Omit<TokenDoc, 'openapi'>, options = OMIT) =>
    opNamed(narrow(await parse(tokenDoc({ openapi, ...doc })), undefined, options).spec);

  it('removes the parameter from each location at a time, and keeps each other parameter as its object', async () => {
    const parameters = [
      parameter(SECRET, 'query'),
      parameter(SECRET, 'header'),
      parameter(SECRET, 'cookie'),
      ...bystanders,
    ];
    const input = await parse(tokenDoc({ openapi, operation: { parameters, ...MARK } }));
    const written = opNamed(input);
    expect(lists(written)).toBe(
      'path=[] query=[client_secret,state] bodyOwned=[] header=[client_secret,trace] cookie=[client_secret,session]',
    );
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(lists(kept)).toBe('path=[] query=[state] bodyOwned=[] header=[trace] cookie=[session]');
    expect(kept.queryParams[0]).toBe(written.queryParams[1]);
    expect(kept.headerParams[0]).toBe(written.headerParams[1]);
    expect(kept.cookieParams![0]).toBe(written.cookieParams![1]);
  });

  it('keeps each list that has no such parameter as the list of the document', async () => {
    const input = await parse(
      tokenDoc({ openapi, operation: { parameters: [parameter(SECRET, 'header'), ...bystanders], ...MARK } }),
    );
    const written = opNamed(input);
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(kept.queryParams).toBe(written.queryParams);
    expect(kept.cookieParams).toBe(written.cookieParams);
    expect(kept.pathParams).toBe(written.pathParams);
    expect(names(kept.headerParams)).toBe('trace');
    // Without the option, and with a name that no parameter has, the operation is the object of the document.
    expect(opNamed(narrow(input).spec)).toBe(written);
    expect(opNamed(narrow(input, undefined, { omitFields: ['nobody'] }).spec)).toBe(written);
  });

  it('writes an optional list that loses each parameter as the parser writes it: undefined', async () => {
    const kept = await surfaceOf({ operation: { parameters: [parameter(SECRET, 'cookie')], ...MARK } });
    expect(kept.cookieParams).toBeUndefined();
    expect(kept.queryParams).toEqual([]);
    expect(kept.headerParams).toEqual([]);
    // The parser gives the same for the document without the parameter.
    const byHand = opNamed(await parse(tokenDoc({ openapi, operation: { parameters: [], ...MARK } })));
    expect(kept).toEqual(byHand);
  });

  it.each([
    ['the path item', { pathItem: { parameters: [parameter(SECRET, 'query')] }, operation: MARK }],
    [
      'a $ref of the operation to components.parameters',
      {
        operation: { parameters: [{ $ref: '#/components/parameters/Secret' }], ...MARK },
        parameters: { Secret: parameter(SECRET, 'query') },
      },
    ],
    [
      'a $ref of the path item to components.parameters',
      {
        pathItem: { parameters: [{ $ref: '#/components/parameters/Secret' }] },
        operation: MARK,
        parameters: { Secret: parameter(SECRET, 'header') },
      },
    ],
    [
      'the path item and the operation, which replaces it',
      {
        pathItem: { parameters: [parameter(SECRET, 'query', { description: 'Of the path item.' })] },
        operation: { parameters: [parameter(SECRET, 'query', { description: 'Of the operation.' })], ...MARK },
      },
    ],
  ])('removes a parameter that %s declares', async (_name, doc) => {
    const written = opNamed(await parse(tokenDoc({ openapi, ...doc })));
    expect(names([...written.queryParams, ...written.headerParams])).toBe(SECRET);
    expect(lists(await surfaceOf(doc))).toBe('path=[] query=[] bodyOwned=[] header=[] cookie=[]');
  });

  it('removes a shared parameter from each operation of the surface that refers to it', async () => {
    const shared = { parameters: [{ $ref: '#/components/parameters/Secret' }, parameter('page', 'query')] };
    const info = { '/token/info': { get: { operationId: 'getTokenInfo', tags: ['Tokens'], ...MARK, ...shared } } };
    const doc = { operation: { ...shared, ...MARK }, parameters: { Secret: parameter(SECRET, 'query') } };
    for (const order of [{ before: info }, { after: info }]) {
      const { spec } = narrow(await parse(tokenDoc({ openapi, ...doc, ...order })), undefined, OMIT);
      expect(
        allOps(spec)
          .map((o) => `${o.name}: ${names(o.queryParams)}`)
          .sort(),
      ).toEqual(['createToken: page', 'getTokenInfo: page']);
    }
  });

  it('removes a required parameter, as a required field of a body leaves', async () => {
    const doc = { operation: { parameters: [parameter(SECRET, 'header', { required: true })], ...MARK } };
    expect(opNamed(await parse(tokenDoc({ openapi, ...doc }))).headerParams[0].required).toBe(true);
    expect((await surfaceOf(doc)).headerParams).toEqual([]);
  });

  it('removes the parameter with each type: an inline enum, an array, a $ref to a model', async () => {
    for (const schema of [{ type: 'string', enum: ['a', 'b'] }, { type: 'array', items: TEXT }, schemaRef('Leaf')]) {
      const doc = { operation: { parameters: [{ name: SECRET, in: 'query', schema }, bystanders[0]], ...MARK } };
      expect(names((await surfaceOf(doc)).queryParams)).toBe('state');
    }
  });

  it('compares the name as written, as the name of a field', async () => {
    // A header name has no case in HTTP. The run compares a name of `omitFields` as it compares
    // the name of a field of a body: the header `Client_Secret` is not `client_secret`.
    const doc = {
      operation: { parameters: [parameter('Client_Secret', 'header'), parameter('CLIENT_SECRET', 'query')], ...MARK },
    };
    expect(lists(await surfaceOf(doc))).toBe(
      'path=[] query=[CLIENT_SECRET] bodyOwned=[] header=[Client_Secret] cookie=[]',
    );
    expect(lists(await surfaceOf(doc, { omitFields: ['Client_Secret'] }))).toBe(
      'path=[] query=[CLIENT_SECRET] bodyOwned=[] header=[] cookie=[]',
    );
  });

  it('removes each name of the option', async () => {
    const parameters = [parameter(SECRET, 'query'), parameter(CODE, 'query'), parameter(CODE, 'header'), ...bystanders];
    const doc = { operation: { parameters, ...MARK } };
    expect(lists(await surfaceOf(doc, { omitFields: [SECRET, CODE] }))).toBe(
      'path=[] query=[state] bodyOwned=[] header=[trace] cookie=[session]',
    );
    expect(lists(await surfaceOf(doc, { omitFields: [CODE] }))).toBe(
      'path=[] query=[client_secret,state] bodyOwned=[] header=[trace] cookie=[session]',
    );
  });

  it('removes the parameter of each method: an operation without a body, and a DELETE', async () => {
    for (const method of ['get', 'delete', 'put', 'patch']) {
      const kept = await surfaceOf({ method, operation: { parameters: [parameter(SECRET, 'query')], ...MARK } });
      expect(lists(kept)).toBe('path=[] query=[] bodyOwned=[] header=[] cookie=[]');
    }
  });

  it('does not read an operation that the surface drops', async () => {
    const admin = {
      '/admin': { get: { operationId: 'listAdmin', tags: ['Admin'], parameters: [parameter(SECRET, 'query')] } },
    };
    const input = await parse(tokenDoc({ openapi, operation: MARK, after: admin }));
    const { spec } = narrow(input, undefined, OMIT);
    expect(allOps(spec).map(keyOf)).toEqual(['POST /token']);
    // The run does not change the input, so the dropped operation keeps its parameter there.
    expect(names(opNamed(input, 'listAdmin').queryParams)).toBe(SECRET);
  });
});

// ---------------------------------------------------------------------------
// The parameters that stay
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: a parameter that stays with an omitted name, OpenAPI %s', (openapi) => {
  const route = `/token/{${SECRET}}`;

  it('keeps the path parameter, and removes a query parameter and a header of the same name', async () => {
    const parameters = [parameter(SECRET, 'path'), parameter(SECRET, 'query'), parameter(SECRET, 'header')];
    const input = await parse(tokenDoc({ openapi, route, operation: { parameters, ...MARK } }));
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(lists(kept)).toBe('path=[client_secret] query=[] bodyOwned=[] header=[] cookie=[]');
    expect(kept.pathParams).toBe(opNamed(input).pathParams);
    expect(kept.path).toBe(route);
  });

  it('keeps a path parameter of the path item', async () => {
    const input = await parse(
      tokenDoc({ openapi, route, pathItem: { parameters: [parameter(SECRET, 'path')] }, operation: MARK }),
    );
    expect(names(opNamed(narrow(input, undefined, OMIT).spec).pathParams)).toBe(SECRET);
  });

  it('removes the name from the hint of an operation that keeps the path parameter', async () => {
    const hints: Hints = { [`POST ${route}`]: { defaults: { [SECRET]: 'x' }, inferFromClient: [SECRET] } };
    const input = await parse(
      tokenDoc({ openapi, route, operation: { parameters: [parameter(SECRET, 'path')], ...MARK } }),
    );
    const { spec, operationHints } = narrow(input, hints, OMIT);
    expect(names(opNamed(spec).pathParams)).toBe(SECRET);
    expect(operationHints).toEqual({ [`POST ${route}`]: { defaults: {}, inferFromClient: [] } });
  });

  // A list operation: the parser reads `pagination` from the query parameters, and `response` is
  // the array of the envelope.
  const listDoc = (operation: Record<string, unknown>) => ({
    openapi,
    info: { title: 'Items', version: '1.0.0' },
    paths: {
      '/items': {
        get: {
          operationId: 'listItems',
          tags: ['Items'],
          ...MARK,
          ...operation,
          responses: {
            200: {
              description: 'ok',
              content: {
                [JSON_TYPE]: {
                  schema: object({
                    data: { type: 'array', items: schemaRef('Item') },
                    list_metadata: object({ after: TEXT }),
                  }),
                },
              },
            },
          },
        },
      },
    },
    components: { schemas: { Item: object({ id: TEXT }) } },
  });
  const query = (...list: string[]) => ({ parameters: list.map((name) => parameter(name, 'query')) });
  const pageLine = (o: Operation): string =>
    `query=[${names(o.queryParams)}] header=[${names(o.headerParams)}] pagination=${
      o.pagination ? `${o.pagination.strategy}(${o.pagination.param},${o.pagination.limitParam ?? '-'})` : 'none'
    }`;

  it.each([
    [
      'the cursor',
      query('after', 'before', 'limit', 'order'),
      ['after'],
      'query=[after,before,limit,order] header=[] pagination=cursor(after,-)',
    ],
    [
      'the offset and the page size',
      query('offset', 'limit', 'order'),
      ['offset', 'limit', 'order'],
      'query=[offset,limit] header=[] pagination=offset(offset,limit)',
    ],
    [
      'the page number and the page size',
      query('page', 'per_page'),
      ['page', 'per_page'],
      'query=[page,per_page] header=[] pagination=page(page,per_page)',
    ],
    [
      'the two parameters of x-pagination',
      { ...query('token', 'limit'), 'x-pagination': { strategy: 'cursor', param: 'token', limitParam: 'limit' } },
      ['token', 'limit'],
      'query=[token,limit] header=[] pagination=cursor(token,limit)',
    ],
    [
      'the cursor, and not a header of the same name',
      { parameters: [parameter('after', 'query'), parameter('after', 'header')] },
      ['after'],
      'query=[after] header=[] pagination=cursor(after,-)',
    ],
  ])('keeps a query parameter that pagination names: %s', async (_name, operation, omitFields, expected) => {
    const input = await parse(listDoc(operation));
    const kept = opNamed(narrow(input, undefined, { omitFields }).spec, 'listItems');
    expect(pageLine(kept)).toBe(expected);
    // The parser read `response` for that iterator, and the run does not change the two.
    expect(kept.pagination).toBe(opNamed(input, 'listItems').pagination);
    expect(kept.response).toBe(opNamed(input, 'listItems').response);
  });

  it('removes a query parameter that pagination does not name', async () => {
    // A cursor has no `limitParam`, so `limit`, `before` and `order` leave.
    const input = await parse(listDoc(query('after', 'before', 'limit', 'order')));
    const kept = opNamed(narrow(input, undefined, { omitFields: ['limit', 'before', 'order'] }).spec, 'listItems');
    expect(pageLine(kept)).toBe('query=[after] header=[] pagination=cursor(after,-)');
    // With `strategy: none` the operation has no iterator, and the parameter leaves.
    const plain = await parse(listDoc({ ...query('after', 'limit'), 'x-pagination': { strategy: 'none' } }));
    const none = opNamed(narrow(plain, undefined, { omitFields: ['after'] }).spec, 'listItems');
    expect(pageLine(none)).toBe('query=[limit] header=[] pagination=none');
  });
});

// ---------------------------------------------------------------------------
// Groups of parameters
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: a group of x-mutually-exclusive-parameter-groups, OpenAPI %s', (openapi) => {
  const query = [SECRET, 'client_id', CODE, 'state'].map((name) => parameter(name, 'query'));
  const grouped = (variants: Record<string, string[]>, more: Record<string, unknown> = {}) => ({
    operation: { parameters: query, ...groupsOf(variants), ...MARK, ...more },
  });
  const groupLine = (o: Operation): string => lists(o).split(' groups=')[1] ?? '(no group)';

  it.each([
    [
      'a member beside other members: the variant stays',
      { key: ['client_id', SECRET], open: ['state'] },
      '[auth (auth): key(client_id) | open(state)]',
    ],
    [
      'the one member of a variant: the variant leaves',
      { key: [SECRET], open: ['state'] },
      '[auth (auth): open(state)]',
    ],
    ['the one member of the one variant: the group leaves', { key: [SECRET] }, '(no group)'],
    [
      'a member of two variants',
      { key: ['client_id', SECRET], both: [SECRET, CODE] },
      '[auth (auth): key(client_id) | both(code)]',
    ],
  ])('removes %s', async (_name, variants, expected) => {
    const input = await parse(tokenDoc({ openapi, ...grouped(variants) }));
    // Without the option the groups are the object of the document.
    expect(opNamed(narrow(input).spec).parameterGroups).toBe(opNamed(input).parameterGroups);
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(groupLine(kept)).toBe(expected);
    if (expected === '(no group)') expect(kept.parameterGroups).toBeUndefined();
    // Each member that stays is the parameter of the operation, as in the document.
    for (const member of (kept.parameterGroups ?? []).flatMap((g) => g.variants).flatMap((v) => v.parameters)) {
      expect(kept.queryParams).toContain(member);
    }
  });

  it('keeps a group without such a member as the object of the document', async () => {
    const input = await parse(tokenDoc({ openapi, ...grouped({ id: ['client_id'], open: ['state'] }) }));
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(kept.parameterGroups).toBe(opNamed(input).parameterGroups);
    expect(names(kept.queryParams)).toBe('client_id,code,state');
  });

  it('removes the member in an operation kept through its variants too', async () => {
    const operation = {
      parameters: query,
      ...groupsOf({ key: ['client_id', SECRET], open: ['state'] }),
      ...body({ [JSON_TYPE]: schemaRef('KeptGrant') }),
    };
    const input = await parse(tokenDoc({ openapi, operation }));
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    // The narrowed body `PkceGrant` gets the parameter `code` (follow-up G30). Before that, the
    // line was `query=[client_id,code,state] bodyOwned=[]`.
    expect(lists(kept)).toBe(
      'path=[] query=[client_id,state] bodyOwned=[code] header=[] cookie=[] groups=[auth (auth): key(client_id) | open(state)]',
    );
  });

  it('keeps a member that is a path parameter', async () => {
    const route = `/token/{${SECRET}}`;
    const parameters = [parameter(SECRET, 'path'), parameter('client_id', 'query'), parameter(CODE, 'query')];
    const operation = { parameters, ...groupsOf({ key: ['client_id', SECRET], code: [CODE] }), ...MARK };
    const input = await parse(tokenDoc({ openapi, route, operation }));
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(kept.parameterGroups).toBe(opNamed(input).parameterGroups);
    expect(kept.parameterGroups![0].variants[0].parameters[1]).toBe(kept.pathParams[0]);
    // The other name of the option removes its member, and the path parameter stays.
    const both = opNamed(narrow(input, undefined, { omitFields: [SECRET, CODE] }).spec);
    expect(groupLine(both)).toBe('[auth (auth): key(client_id,client_secret)]');
  });

  // An operation with a body group `auth` that has the members of the group of parameters. The
  // parser gives the two groups one wrapper name.
  const importToken = (variants: Record<string, string[]>) => ({
    '/token/import': {
      post: {
        operationId: 'importToken',
        tags: ['Tokens'],
        ...MARK,
        'x-mutually-exclusive-body-groups': { auth: { optional: false, variants } },
        ...body({ [JSON_TYPE]: schemaRef('GroupBody') }),
        responses: { 204: { description: 'Done' } },
      },
    },
  });
  const wrapperLines = (spec: ApiSpec): Record<string, string> =>
    Object.fromEntries(allOps(spec).map((o) => [o.name, groupLine(o)]));

  it('keeps one wrapper name for a group of parameters and a body group that lose the same member', async () => {
    const variants = { key: ['client_id', SECRET], open: ['state'] };
    const input = await parse(tokenDoc({ openapi, ...grouped(variants), after: importToken(variants) }));
    expect(wrapperLines(input)).toEqual({
      createToken: '[auth (auth): key(client_id,client_secret) | open(state)]',
      importToken: '[auth (auth): key(client_id,client_secret) | open(state)]',
    });
    const { spec } = narrow(input, undefined, OMIT);
    expect(wrapperLines(spec)).toEqual({
      createToken: '[auth (auth): key(client_id) | open(state)]',
      importToken: '[auth (auth): key(client_id) | open(state)]',
    });
    expectOneShapeForEachName(spec);
  });

  it('gives the body group a name of its own when the group of parameters keeps the member: a path parameter', async () => {
    const route = `/token/{${SECRET}}`;
    const parameters = [parameter(SECRET, 'path'), parameter('client_id', 'query'), parameter('state', 'query')];
    const variants = { key: ['client_id', SECRET], open: ['state'] };
    const operation = { parameters, ...groupsOf(variants), ...MARK };
    const input = await parse(tokenDoc({ openapi, route, operation, after: importToken(variants) }));
    expect(allOps(input).map((o) => o.parameterGroups![0].wrapperName)).toEqual(['auth', 'auth']);
    const { spec } = narrow(input, undefined, OMIT);
    expect(wrapperLines(spec)).toEqual({
      createToken: '[auth (auth): key(client_id,client_secret) | open(state)]',
      importToken: '[auth (importToken_auth): key(client_id) | open(state)]',
    });
    expect(opNamed(spec).parameterGroups).toBe(opNamed(input).parameterGroups);
    expectOneShapeForEachName(spec);
  });

  it('gives each group a name of its own when the two lose other members', async () => {
    // The group of parameters keeps the path parameter and loses `code`. The body group loses the two.
    const route = `/token/{${SECRET}}`;
    const parameters = [parameter(SECRET, 'path'), parameter('client_id', 'query'), parameter(CODE, 'query')];
    const variants = { key: ['client_id', SECRET], both: [SECRET, CODE] };
    const operation = { parameters, ...groupsOf(variants), ...MARK };
    const input = await parse(tokenDoc({ openapi, route, operation, after: importToken(variants) }));
    const { spec } = narrow(input, undefined, { omitFields: [SECRET, CODE] });
    expect(wrapperLines(spec)).toEqual({
      createToken: '[auth (createToken_auth): key(client_id,client_secret) | both(client_secret)]',
      importToken: '[auth (importToken_auth): key(client_id)]',
    });
    expectOneShapeForEachName(spec);
  });

  it('removes the member from an IR that does not share the parameter objects', async () => {
    // An IR that was written to JSON has a copy of the parameter in the group. The group says
    // that its members are parameters (`ParameterGroup.kind`, #838), and the member leaves with
    // the parameter of its name.
    const input = await parse(tokenDoc({ openapi, ...grouped({ key: ['client_id', SECRET], open: ['state'] }) }));
    const kept = opNamed(toPublicClientSurface(reread(input), undefined, OMIT).spec);
    expect(groupLine(kept)).toBe('[auth (auth): key(client_id) | open(state)]');
    expect(names(kept.queryParams)).toBe('client_id,code,state');
  });

  // A path parameter and a query parameter can have one name. The parser gives a member of a
  // group the last parameter of its name, in the order path, query, header, cookie.
  const route = `/token/{${SECRET}}`;
  const others = [parameter('client_id', 'query'), parameter('state', 'query')];
  const variants = { key: ['client_id', SECRET], open: ['state'] };
  it.each([
    [
      'a query parameter: the member leaves',
      { operation: { parameters: [parameter(SECRET, 'query'), ...others], ...groupsOf(variants), ...MARK } },
      '[auth (auth): key(client_id) | open(state)]',
    ],
    [
      'a path parameter: the member stays',
      { route, operation: { parameters: [parameter(SECRET, 'path'), ...others], ...groupsOf(variants), ...MARK } },
      '[auth (auth): key(client_id,client_secret) | open(state)]',
    ],
    [
      'a path parameter and a header of one name: the member is the header, and leaves',
      {
        route,
        operation: {
          parameters: [parameter(SECRET, 'header'), parameter(SECRET, 'path'), ...others],
          ...groupsOf(variants),
          ...MARK,
        },
      },
      '[auth (auth): key(client_id) | open(state)]',
    ],
    [
      'the same in an operation kept through its variants',
      {
        route,
        operation: {
          parameters: [parameter(SECRET, 'header'), parameter(SECRET, 'path'), ...others],
          ...groupsOf(variants),
          ...body({ [JSON_TYPE]: schemaRef('KeptGrant') }),
        },
      },
      '[auth (auth): key(client_id) | open(state)]',
    ],
  ])('gives an IR from JSON the groups of the IR of the parser: %s', async (_name, doc, expected) => {
    const input = await parse(tokenDoc({ openapi, ...doc }));
    const shared = narrow(input, undefined, OMIT);
    expect(groupLine(opNamed(shared.spec))).toBe(expected);
    // The IR went through JSON: no member is the object of a parameter.
    const fromJson = toPublicClientSurface(reread(input), undefined, OMIT);
    expect(reread(fromJson)).toEqual(reread(shared));
    // The surface went through JSON: a second run changes nothing.
    const again = toPublicClientSurface(reread(shared).spec, undefined, OMIT);
    expect(reread(again)).toEqual(reread(shared));
  });
});

// ---------------------------------------------------------------------------
// The query parameters that a body owns
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: a query parameter that a body owns, OpenAPI %s', (openapi) => {
  const three = { parameters: [SECRET, CODE, 'state'].map((name) => parameter(name, 'query')) };

  it.each([
    [
      'an operation that carries the mark',
      { ...MARK, ...body({ [JSON_TYPE]: oneOf('PasswordGrant', 'CodeGrant') }) },
      'code,state',
    ],
    ['an operation kept through its variants', body({ [JSON_TYPE]: oneOf('SecretGrant', 'CodeGrant') }), 'state'],
  ])('removes it from bodyOwnedQueryParams: %s', async (_name, operation, query) => {
    const input = await parse(tokenDoc({ openapi, operation: { ...three, ...operation } }));
    expect(names(opNamed(input).bodyOwnedQueryParams)).toContain(SECRET);
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(names(kept.queryParams)).toBe(query);
    expect(names(kept.bodyOwnedQueryParams)).not.toContain(SECRET);
    // Each other parameter that the body owns stays there.
    expect(names(kept.bodyOwnedQueryParams)).toBe(
      names(opNamed(input).bodyOwnedQueryParams!.filter((p) => p.name !== SECRET)),
    );
  });

  it('removes a parameter that a dropped media type owned, and moves each other one back', async () => {
    // `PasswordGrant` and `CodeGrant` declare `client_secret`, and the two declare no common other
    // field. The form body keeps `PkceGrant`.
    const schemas = {
      EmailGrant: object({ email: TEXT, [SECRET]: TEXT, state: TEXT }),
      StateGrant: object({ [SECRET]: TEXT, state: TEXT }),
    };
    const content = {
      [JSON_TYPE]: oneOf('EmailGrant', 'StateGrant'),
      [FORM_TYPE]: oneOf('PkceGrant', 'PasswordGrant'),
    };
    const input = await parse(tokenDoc({ openapi, operation: { ...three, ...body(content) }, schemas }));
    expect(lists(opNamed(input))).toBe('path=[] query=[code] bodyOwned=[client_secret,state] header=[] cookie=[]');
    // Each parameter that goes back has its place in the document, and the form body `PkceGrant`
    // gets the parameter `code` (follow-up G30). Before that, the two lines were
    // `query=[code,client_secret,state] bodyOwned=[]` and `query=[code,state] bodyOwned=[]`.
    expect(lists(opNamed(narrow(input).spec))).toBe(
      'path=[] query=[client_secret,state] bodyOwned=[code] header=[] cookie=[]',
    );
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(lists(kept)).toBe('path=[] query=[state] bodyOwned=[code] header=[] cookie=[]');
    expect(names(kept.bodyOwnedQueryParams)).not.toContain(SECRET);
  });
});

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: the hints of an operation that loses a parameter, OpenAPI %s', (openapi) => {
  it('has the name in no hint: defaults, inferFromClient, and each list of a split wrapper', async () => {
    const hints: Hints = {
      'POST /token': {
        defaults: { [SECRET]: 'x', state: 's' },
        inferFromClient: [SECRET, 'client_id'],
        split: [
          {
            name: 'pkce',
            targetVariant: 'PkceGrant',
            exposedParams: [SECRET, CODE],
            optionalParams: [SECRET],
            defaults: { [SECRET]: 'y', grant_type: 'pkce' },
            inferFromClient: [SECRET, 'client_id'],
          },
        ],
      },
    };
    const operation = {
      parameters: [parameter(SECRET, 'query'), parameter('state', 'query')],
      ...body({ [JSON_TYPE]: schemaRef('KeptGrant') }),
    };
    const { spec, operationHints } = narrow(await parse(tokenDoc({ openapi, operation })), hints, OMIT);
    expect(names(opNamed(spec).queryParams)).toBe('state');
    expect(operationHints).toEqual({
      'POST /token': {
        defaults: { state: 's' },
        inferFromClient: ['client_id'],
        split: [
          {
            name: 'pkce',
            targetVariant: 'PkceGrant',
            exposedParams: [CODE],
            optionalParams: [],
            defaults: { grant_type: 'pkce' },
            inferFromClient: ['client_id'],
          },
        ],
      },
    });
  });
});

// ---------------------------------------------------------------------------
// A parameter that leaves is not a reader of a model
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: the type of a parameter that leaves, OpenAPI %s', (openapi) => {
  const modelLines = (spec: ApiSpec): string[] =>
    spec.models.map(
      (m) =>
        `${m.name}${m.fields.length > 0 ? ` { ${m.fields.map((f) => (f.type.kind === 'model' ? `${f.name}: ${f.type.name}` : f.name)).join(', ')} }` : ''}` +
        `${m.variants ? ` = ${m.variants.map((v) => (v.kind === 'model' ? v.name : v.kind)).join(' | ')}` : ''}`,
    );
  const holder = (name: string) => ({
    operation: {
      parameters: [{ name, in: 'query', schema: schemaRef('Leaf') }],
      ...body({ [JSON_TYPE]: schemaRef('Holder') }),
      ...MARK,
    },
    schemas: { Leaf: object({ id: TEXT, [SECRET]: TEXT }) },
  });
  const only = (spec: ApiSpec, ...wanted: string[]) =>
    modelLines(spec).filter((l) => wanted.some((w) => l.startsWith(w)));

  it('changes a model in place when only a body and that parameter read it', async () => {
    // The parameter `client_secret` has the type `Leaf`, and the body `Holder` reaches `Leaf`. The
    // parameter leaves, so only the body reads `Leaf`: the surface of the document without the parameter.
    const { spec } = narrow(await parse(tokenDoc({ openapi, ...holder(SECRET) })), undefined, OMIT);
    expect(only(spec, 'Holder', 'Leaf')).toEqual(['Holder { leaf: Leaf, note }', 'Leaf { id }']);
    const byHand = tokenDoc({
      openapi,
      ...holder(SECRET),
      operation: { ...body({ [JSON_TYPE]: schemaRef('Holder') }), ...MARK },
    });
    expect(narrow(await parse(byHand), undefined, OMIT)).toEqual({ spec, operationHints: undefined });
  });

  it('copies the model when a parameter that stays reads it: a parameter reads a model as a response does', async () => {
    const input = await parse(tokenDoc({ openapi, ...holder('like') }));
    const { spec } = narrow(input, undefined, OMIT);
    expect(only(spec, 'Holder', 'Leaf')).toEqual([
      'Holder { leaf: LeafPublicClient, note }',
      'Leaf { id, client_secret }',
      'LeafPublicClient { id }',
    ]);
    // The parameter keeps its type, and that type is the model of the document.
    expect(opNamed(spec).queryParams).toBe(opNamed(input).queryParams);
    expect(spec.models.find((m) => m.name === 'Leaf')).toBe(input.models.find((m) => m.name === 'Leaf'));
  });

  it('narrows a oneOf component in place when only its narrowed body and that parameter read it', async () => {
    const doc = (parameters: unknown[]) =>
      tokenDoc({ openapi, operation: { parameters, ...body({ [JSON_TYPE]: schemaRef('KeptGrant') }) } });
    const secret = { name: SECRET, in: 'query', schema: schemaRef('KeptGrant') };
    const { spec } = narrow(await parse(doc([secret])), undefined, OMIT);
    expect(only(spec, 'KeptGrant')).toEqual(['KeptGrant = PkceGrant']);
    expect(narrow(await parse(doc([])), undefined, OMIT).spec).toEqual(spec);
    // Without the option the parameter stays, and reads the component with every variant.
    const plain = narrow(await parse(doc([secret]))).spec;
    expect(only(plain, 'KeptGrant')).toEqual([
      'KeptGrant = PkceGrant | PasswordGrant',
      'KeptGrantPublicClient = PkceGrant',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The oracle: the document with the parameters deleted by hand
// ---------------------------------------------------------------------------

type Kind = 'markedGet' | 'markedBody' | 'markedUnion' | 'kept' | 'keptOwned' | 'keptDropped' | 'markedDelete';
type Decl =
  | 'opQuery'
  | 'opHeader'
  | 'opCookie'
  | 'itemQuery'
  | 'refQuery'
  | 'itemRefHeader'
  | 'override'
  | 'all'
  | 'path'
  | 'pathAndQuery'
  | 'caseHeader';
type GroupKind = 'none' | 'withOther' | 'alone' | 'only' | 'twice';
const KINDS: Kind[] = ['markedGet', 'markedBody', 'markedUnion', 'kept', 'keptOwned', 'keptDropped', 'markedDelete'];
const DECLS: Decl[] = [
  'opQuery',
  'opHeader',
  'opCookie',
  'itemQuery',
  'refQuery',
  'itemRefHeader',
  'override',
  'all',
  'path',
  'pathAndQuery',
  'caseHeader',
];
const GROUP_KINDS: GroupKind[] = ['none', 'withOther', 'alone', 'only', 'twice'];

interface Declared {
  name: string;
  in: string;
  /** Declared on the Path Item Object. */
  item?: boolean;
  /** Declared as a `$ref` to this entry of `components.parameters`. */
  viaRef?: string;
}

/** The declarations of the two names of the option, `client_secret` and `code`. */
function declarations(decl: Decl): Declared[] {
  const code: Declared = { name: CODE, in: 'query' };
  switch (decl) {
    case 'opQuery':
      return [{ name: SECRET, in: 'query' }, code];
    case 'opHeader':
      return [{ name: SECRET, in: 'header' }, code];
    case 'opCookie':
      return [
        { name: SECRET, in: 'cookie' },
        { name: CODE, in: 'cookie' },
      ];
    case 'itemQuery':
      return [
        { name: SECRET, in: 'query', item: true },
        { name: CODE, in: 'query', item: true },
      ];
    case 'refQuery':
      return [{ name: SECRET, in: 'query', viaRef: 'SecretQuery' }, code];
    case 'itemRefHeader':
      return [{ name: SECRET, in: 'header', item: true, viaRef: 'SecretHeader' }, code];
    case 'override':
      return [{ name: SECRET, in: 'query', item: true }, { name: SECRET, in: 'query' }, code];
    case 'all':
      return [
        { name: SECRET, in: 'query' },
        { name: SECRET, in: 'header' },
        { name: SECRET, in: 'cookie' },
        code,
        { name: CODE, in: 'header' },
      ];
    case 'path':
      return [{ name: SECRET, in: 'path' }, code];
    case 'pathAndQuery':
      return [{ name: SECRET, in: 'path' }, { name: SECRET, in: 'query' }, code];
    case 'caseHeader':
      return [{ name: 'Client_Secret', in: 'header' }, code];
  }
}

/** The variants of the group `auth`, as lists of parameter names. */
function groupVariants(group: GroupKind): Record<string, string[]> | undefined {
  switch (group) {
    case 'none':
      return undefined;
    case 'withOther':
      return { key: ['client_id', SECRET], open: ['state'] };
    case 'alone':
      return { key: [SECRET], open: ['state'] };
    case 'only':
      return { key: [SECRET] };
    case 'twice':
      return { key: ['client_id', SECRET], both: [SECRET, CODE] };
  }
}

interface GridRow {
  openapi: string;
  kind: Kind;
  decl: Decl;
  group: GroupKind;
  /** A second operation with a body group `auth` of the same members. */
  bodyGroup: boolean;
}

const hasPathParameter = (row: GridRow): boolean => row.decl === 'path' || row.decl === 'pathAndQuery';
const gridRoute = (row: GridRow): string => (hasPathParameter(row) ? `/token/{${SECRET}}` : '/token');
const gridMethod = (row: GridRow): string =>
  row.kind === 'markedGet' ? 'get' : row.kind === 'markedDelete' ? 'delete' : 'post';

/**
 * The document of a row. `byHand` holds names of the option: each query, header and cookie
 * parameter with such a name is deleted, and its name is deleted from the group of parameters.
 */
function gridDoc(row: GridRow, byHand: string[] = []) {
  const declared = declarations(row.decl);
  // The parser gives a member of a group the last parameter of its name. That one is outside
  // the path when the document declares the name outside the path.
  const leaves = (name: string): boolean =>
    byHand.includes(name) && declared.some((d) => d.name === name && d.in !== 'path');
  const write = (d: Declared): unknown =>
    d.viaRef ? { $ref: `#/components/parameters/${d.viaRef}` } : parameter(d.name, d.in);
  const kept = declared.filter((d) => d.in === 'path' || !byHand.includes(d.name));
  const bystanders = [
    parameter('state', 'query'),
    parameter('trace', 'header'),
    ...(row.group === 'none' ? [] : [parameter('client_id', 'query')]),
  ];
  const variants: Record<string, string[]> = {};
  for (const [name, members] of Object.entries(groupVariants(row.group) ?? {})) {
    const stay = members.filter((m) => !leaves(m));
    if (stay.length > 0) variants[name] = stay;
  }
  const content: Record<string, unknown> =
    row.kind === 'markedBody'
      ? { [JSON_TYPE]: schemaRef('Holder') }
      : row.kind === 'markedUnion'
        ? { [JSON_TYPE]: oneOf('PasswordGrant', 'CodeGrant') }
        : row.kind === 'kept'
          ? { [JSON_TYPE]: schemaRef('KeptGrant') }
          : row.kind === 'keptOwned'
            ? { [JSON_TYPE]: oneOf('SecretGrant', 'CodeGrant') }
            : row.kind === 'keptDropped'
              ? { [JSON_TYPE]: oneOf('PasswordGrant', 'CodeGrant'), [FORM_TYPE]: oneOf('PkceGrant', 'PasswordGrant') }
              : {};
  const itemParameters = kept.filter((d) => d.item).map(write);
  const full = groupVariants(row.group);
  return tokenDoc({
    openapi: row.openapi,
    route: gridRoute(row),
    method: gridMethod(row),
    pathItem: itemParameters.length > 0 ? { parameters: itemParameters } : {},
    operation: {
      ...(row.kind.startsWith('marked') ? MARK : {}),
      parameters: [...kept.filter((d) => !d.item).map(write), ...bystanders],
      ...(Object.keys(variants).length > 0 ? groupsOf(variants, row.group === 'alone') : {}),
      ...(Object.keys(content).length > 0 ? body(content) : {}),
      responses: { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: schemaRef('Token') } } } },
    },
    after:
      row.bodyGroup && full
        ? {
            '/token/import': {
              post: {
                operationId: 'importToken',
                tags: ['Tokens'],
                ...MARK,
                'x-mutually-exclusive-body-groups': { auth: { optional: row.group === 'alone', variants: full } },
                ...body({ [JSON_TYPE]: schemaRef('GroupBody') }),
                responses: { 204: { description: 'Done' } },
              },
            },
          }
        : {},
    parameters: { SecretQuery: parameter(SECRET, 'query'), SecretHeader: parameter(SECRET, 'header') },
  });
}

function gridHints(row: GridRow): Hints {
  const split =
    row.kind === 'kept' || row.kind === 'keptDropped'
      ? [
          {
            name: 'pkce',
            targetVariant: 'PkceGrant',
            exposedParams: [SECRET, CODE],
            optionalParams: [SECRET],
            defaults: { [SECRET]: 'y' },
            inferFromClient: [SECRET],
          },
        ]
      : undefined;
  return {
    [`${gridMethod(row).toUpperCase()} ${gridRoute(row)}`]: {
      defaults: { [SECRET]: 'x', state: 's' },
      inferFromClient: [SECRET, 'client_id'],
      ...(split ? { split } : {}),
    },
  };
}

describe.each(VERSIONS)(
  '#g02: the surface is the surface of the document without the parameters, OpenAPI %s',
  (openapi) => {
    const CASES = KINDS.flatMap((kind) => DECLS.map((decl): [Kind, Decl] => [kind, decl]));
    const OPTIONS: string[][] = [[SECRET], [CODE], [SECRET, CODE]];

    it.each(CASES)(
      '%s, declared as %s: with each group, with and without a body group of the same name',
      async (kind, decl) => {
        let rows = 0;
        for (const group of GROUP_KINDS) {
          // A member of a group is a parameter of the operation: `caseHeader` declares no `client_secret`.
          if (group !== 'none' && decl === 'caseHeader') continue;
          for (const bodyGroup of group === 'none' ? [false] : [false, true]) {
            const row: GridRow = { openapi, kind, decl, group, bodyGroup };
            const where = JSON.stringify(row);
            const input = await parse(gridDoc(row));
            const hints = gridHints(row);
            rows += 1;
            for (const omitFields of OPTIONS) {
              // `narrow` checks that no parameter that must leave is on the surface, in a list, a group or a hint.
              const surface = narrow(input, hints, { omitFields });
              const byHand = narrow(await parse(gridDoc(row, omitFields)), hints, { omitFields });
              // The whole result: the operations, the models in order, and the hints. The parser
              // gives the groups of the document by hand other wrapper names when two groups of one
              // name do not lose the same members there. So the names are compared apart.
              expect(withoutWrapperNames(surface), where).toEqual(withoutWrapperNames(byHand));
              expectOneShapeForEachName(surface.spec);
              // Each parameter of the surface is an object of the document, and the path parameters stay.
              const target = opNamed(surface.spec);
              const written = opNamed(input);
              const declared = LISTS.flatMap((list) => written[list] ?? []);
              for (const p of LISTS.flatMap((list) => target[list] ?? [])) expect(declared, where).toContain(p);
              expect(target.pathParams, where).toBe(written.pathParams);
              // Two runs give the result of one run (#826): a run without the option, then the names.
              const first = narrow(input, hints);
              expect(narrow(first.spec, first.operationHints, { omitFields }), where).toEqual(surface);
              // An IR that went through JSON gives the same surface (#838): no object is shared there.
              const fromJson = toPublicClientSurface(reread(input), reread(hints), { omitFields });
              expect(reread(fromJson), where).toEqual(reread(surface));
            }
            // The runs of #826 with one name in each run.
            const both = narrow(input, hints, { omitFields: [SECRET, CODE] });
            for (const [one, two] of [
              [SECRET, CODE],
              [CODE, SECRET],
            ]) {
              const first = narrow(input, hints, { omitFields: [one] });
              const second = narrow(first.spec, first.operationHints, { omitFields: [two] });
              // One kind of row gives another wrapper name (see `left as it is`): the group keeps the
              // path parameter `client_secret` and loses `code`, and the body group loses the two.
              if (decl === 'path' && group === 'twice' && bodyGroup)
                expect(withoutWrapperNames(second), where).toEqual(withoutWrapperNames(both));
              else expect(second, where).toEqual(both);
              expectOneShapeForEachName(second.spec);
            }
          }
        }
        expect(rows).toBeGreaterThan(0);
      },
    );
  },
);

// ---------------------------------------------------------------------------
// What an emitter gets
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: generate with publicClient and publicClientOmitFields, OpenAPI %s', (openapi) => {
  it('gives an emitter no parameter with an omitted name, and prunes the type that only that parameter reads', async () => {
    const parameters = [
      { name: SECRET, in: 'query', schema: { type: 'string', enum: ['a', 'b'] } },
      { name: SECRET, in: 'header', schema: schemaRef('Leaf') },
      parameter(SECRET, 'cookie'),
      parameter('client_id', 'query'),
      parameter(CODE, 'query'),
    ];
    const operation = { parameters, ...groupsOf({ key: ['client_id', SECRET], code: [CODE] }), ...MARK };
    const input = await parse(tokenDoc({ openapi, method: 'get', operation }));
    const run = async (publicClientOmitFields?: string[]) => {
      const got: { lines: string[]; models: string[]; enums: string[] } = { lines: [], models: [], enums: [] };
      const emitter: Emitter = {
        language: 'test-lang',
        generateModels: (models) => {
          got.models.push(...models.map((m) => m.name));
          return [];
        },
        generateEnums: (enums) => {
          got.enums.push(...enums.map((e) => e.name));
          return [];
        },
        generateResources: (services) => {
          got.lines.push(...services.flatMap((s) => s.operations).map(lists));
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
        publicClientOmitFields,
      });
      return got;
    };
    // Without the option the emitter gets each parameter, the enum of the query parameter and `Leaf`.
    const plain = await run();
    expect(plain.lines).toEqual([
      'path=[] query=[client_secret,client_id,code] bodyOwned=[] header=[client_secret] cookie=[client_secret] groups=[auth (auth): key(client_id,client_secret) | code(code)]',
    ]);
    expect(plain.models).toEqual(['Leaf']);
    expect(plain.enums).toHaveLength(1);
    // Before the fix the emitter got the same with the option.
    const omitted = await run([SECRET]);
    expect(omitted.lines).toEqual([
      'path=[] query=[client_id,code] bodyOwned=[] header=[] cookie=[] groups=[auth (auth): key(client_id) | code(code)]',
    ]);
    expect(omitted.models).toEqual([]);
    expect(omitted.enums).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g02: left as it is, OpenAPI %s', (openapi) => {
  it('gives two runs another model name than one run, when a parameter with a name of the later run reads the model', async () => {
    // The parameter `client_secret` has the type `Leaf`. A run with `code` reads the parameter as
    // a reader of `Leaf`, so the body gets a copy. A later run with `client_secret` removes the
    // parameter, and the copy stays. One run with the two names reads no such reader.
    const input = await parse(
      tokenDoc({
        openapi,
        operation: {
          parameters: [{ name: SECRET, in: 'query', schema: schemaRef('Leaf') }],
          ...body({ [JSON_TYPE]: schemaRef('Holder') }),
          ...MARK,
        },
      }),
    );
    const fields = (spec: ApiSpec, name: string) => spec.models.find((m) => m.name === name)?.fields.map((f) => f.name);
    const leafOf = (spec: ApiSpec) => spec.models.find((m) => m.name === 'Holder')!.fields[0].type;
    const one = narrow(input, undefined, { omitFields: [SECRET, CODE] });
    expect(leafOf(one.spec)).toEqual({ kind: 'model', name: 'Leaf' });
    expect(fields(one.spec, 'Leaf')).toEqual(['id']);
    const first = narrow(input, undefined, { omitFields: [CODE] });
    expect(leafOf(first.spec)).toEqual({ kind: 'model', name: 'LeafPublicClient' });
    const second = narrow(first.spec, first.operationHints, { omitFields: [SECRET, CODE] });
    expect(leafOf(second.spec)).toEqual({ kind: 'model', name: 'LeafPublicClient' });
    // The body has the same content in the two results, and no parameter with the name.
    expect(fields(second.spec, 'LeafPublicClient')).toEqual(['id']);
    expect(opNamed(second.spec).queryParams).toEqual([]);
    expect(opNamed(one.spec).queryParams).toEqual([]);
  });

  it('gives two runs another wrapper name than one run, when a group keeps a path parameter with an omitted name', async () => {
    // The group of parameters keeps the path parameter `client_secret` and loses `code`. The body
    // group of the same wrapper name loses the two. One run changes the two groups with other
    // changes, and each gets a name of its own. With one name in each run, the first run changes
    // only the body group, and the group of parameters keeps the name `auth`.
    const route = `/token/{${SECRET}}`;
    const parameters = [parameter(SECRET, 'path'), parameter('client_id', 'query'), parameter(CODE, 'query')];
    const variants = { key: ['client_id', SECRET], both: [SECRET, CODE] };
    const input = await parse(
      tokenDoc({
        openapi,
        route,
        operation: { parameters, ...groupsOf(variants), ...MARK },
        after: {
          '/token/import': {
            post: {
              operationId: 'importToken',
              tags: ['Tokens'],
              ...MARK,
              'x-mutually-exclusive-body-groups': { auth: { optional: false, variants } },
              ...body({ [JSON_TYPE]: schemaRef('GroupBody') }),
              responses: { 204: { description: 'Done' } },
            },
          },
        },
      }),
    );
    const wrappers = (spec: ApiSpec) => allOps(spec).map((o) => o.parameterGroups![0].wrapperName);
    const one = narrow(input, undefined, { omitFields: [SECRET, CODE] });
    expect(wrappers(one.spec)).toEqual(['createToken_auth', 'importToken_auth']);
    const first = narrow(input, undefined, { omitFields: [SECRET] });
    const second = narrow(first.spec, first.operationHints, { omitFields: [CODE] });
    expect(wrappers(second.spec)).toEqual(['auth', 'importToken_auth']);
    // Each name has one list of members in the two results, and nothing else differs.
    expectOneShapeForEachName(one.spec);
    expectOneShapeForEachName(second.spec);
    expect(withoutWrapperNames(second)).toEqual(withoutWrapperNames(one));
  });

  it('reads each member as a field of the body in an IR from JSON without the kind of its groups', async () => {
    // An IR of an older version of the parser has no `ParameterGroup.kind`. After a trip through
    // JSON it shares no object, and the run reads each member as a field of the body (#822, #838).
    // A member with an omitted name leaves by its name there, a path parameter too.
    const route = `/token/{${SECRET}}`;
    const parameters = [parameter(SECRET, 'path'), parameter('client_id', 'query'), parameter('state', 'query')];
    const operation = { parameters, ...groupsOf({ key: ['client_id', SECRET], open: ['state'] }), ...MARK };
    const input = await parse(tokenDoc({ openapi, route, operation }));
    const older = structuredClone(input);
    for (const group of allOps(older).flatMap((o) => o.parameterGroups ?? [])) delete group.kind;
    const line = (spec: ApiSpec) => lists(opNamed(spec)).split(' groups=')[1];
    // With shared objects the member is the path parameter, and stays, with and without the key.
    expect(line(narrow(input, undefined, OMIT).spec)).toBe('[auth (auth): key(client_id,client_secret) | open(state)]');
    expect(line(narrow(older, undefined, OMIT).spec)).toBe('[auth (auth): key(client_id,client_secret) | open(state)]');
    // Without the key and without shared objects, the member leaves. The path parameter stays in `pathParams`.
    const kept = opNamed(toPublicClientSurface(reread(older), undefined, OMIT).spec);
    expect(lists(kept)).toBe(
      'path=[client_secret] query=[client_id,state] bodyOwned=[] header=[] cookie=[] groups=[auth (auth): key(client_id) | open(state)]',
    );
  });

  it('keeps injectIdempotencyKey: the Idempotency-Key header is not a parameter of the IR', async () => {
    const operation = { parameters: [parameter('Idempotency-Key', 'header')], ...MARK };
    const input = await parse(tokenDoc({ openapi, operation }));
    expect(opNamed(input).headerParams).toEqual([]);
    const kept = opNamed(narrow(input, undefined, { omitFields: ['Idempotency-Key'] }).spec);
    expect(kept.injectIdempotencyKey).toBe(true);
    expect(kept).toBe(opNamed(input));
  });

  it('keeps the parameters of a callback: the API sends that request', async () => {
    const callbacks = {
      done: {
        '{$request.query.url}': {
          post: {
            parameters: [parameter(SECRET, 'query'), parameter(SECRET, 'header')],
            responses: { 204: { description: 'Done' } },
          },
        },
      },
    };
    const input = await parse(tokenDoc({ openapi, operation: { callbacks, ...MARK } }));
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(kept.callbacks).toBe(opNamed(input).callbacks);
    expect(names(kept.callbacks![0].queryParams)).toBe(SECRET);
    expect(names(kept.callbacks![0].headerParams)).toBe(SECRET);
  });
});
