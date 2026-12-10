import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { extractOperations } from '../../src/parser/operations.js';
import { settleBodyGroupMembers } from '../../src/parser/body-group-members.js';
import { expandDocUrls } from '../../src/utils/expand-doc-urls.js';
import type { ApiSpec, Model, Operation, Parameter, ParameterGroup, Service, TypeRef } from '../../src/ir/types.js';

/**
 * G29 (follow-up of #822 and #826): the parser writes `ParameterGroup.kind`
 * in each group that it makes.
 *
 * `Operation.parameterGroups` holds the groups of two extensions in one
 * list: `x-mutually-exclusive-parameter-groups`, whose members are
 * parameters of the operation, and `x-mutually-exclusive-body-groups`, whose
 * members name fields of the request body. Before, only the objects told
 * the two apart, and an IR that went through JSON lost that.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const PARAMETER_GROUPS = 'x-mutually-exclusive-parameter-groups';
const BODY_GROUPS = 'x-mutually-exclusive-body-groups';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`, with each warning of the parser. */
async function parse(doc: unknown): Promise<{ spec: ApiSpec; warnings: string[] }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g29-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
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
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });

const SCHEMAS = {
  Dog: object({ breed: { type: 'string', description: 'The breed of the dog.' }, name: { type: 'string' } }),
  Cat: object({ indoor: { type: 'boolean' }, name: { type: 'string' } }),
};

/** The parameters of `POST /pets/{id}`: one or more in each location. */
const PARAMETERS = [
  { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
  { name: 'q', in: 'query', schema: { type: 'string' } },
  { name: 'breed', in: 'query', schema: { type: 'integer' }, description: 'A number.' },
  { name: 'indoor', in: 'query', schema: { type: 'integer' } },
  { name: 'X-Token', in: 'header', schema: { type: 'string' } },
  { name: 'session', in: 'cookie', schema: { type: 'string' } },
];

/** The value of one of the two extensions: for each group, the members of each of its variants. */
type Groups = Record<string, Record<string, string[]>>;
const groupsOf = (groups: Groups) =>
  Object.fromEntries(Object.entries(groups).map(([name, variants]) => [name, { optional: false, variants }]));

interface PetsDoc {
  openapi: string;
  parameterGroups?: Groups;
  bodyGroups?: Groups;
  /** The Request Body Object of `POST /pets/{id}`. The default is a JSON body `oneOf: [Dog, Cat]`. */
  requestBody?: unknown;
  /** More keys of the Operation Object, of the Path Item, of `paths` and of `components`. */
  operation?: Record<string, unknown>;
  pathItem?: Record<string, unknown>;
  paths?: Record<string, unknown>;
  components?: Record<string, unknown>;
}

const jsonBody = (schema: unknown) => ({ content: { [JSON_TYPE]: { schema } } });

/** A document with `POST /pets/{id}` (`createPet`). */
function petsDoc({
  openapi,
  parameterGroups,
  bodyGroups,
  requestBody,
  operation,
  pathItem,
  paths,
  components,
}: PetsDoc) {
  const body = requestBody === undefined ? jsonBody({ oneOf: [ref('Dog'), ref('Cat')] }) : requestBody;
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets/{id}': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          parameters: PARAMETERS,
          ...(parameterGroups ? { [PARAMETER_GROUPS]: groupsOf(parameterGroups) } : {}),
          ...(bodyGroups ? { [BODY_GROUPS]: groupsOf(bodyGroups) } : {}),
          ...(body === null ? {} : { requestBody: body }),
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
        ...pathItem,
      },
      ...paths,
    },
    components: { schemas: SCHEMAS, ...components },
  };
}

const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opNamed = (spec: ApiSpec, name = 'createPet'): Operation => {
  const found = allOps(spec).find((o) => o.name === name);
  if (!found) throw new Error(`no operation ${name}`);
  return found;
};

function showType(type: TypeRef): string {
  if (type.kind === 'primitive') return type.type;
  if (type.kind === 'model') return type.name;
  return type.kind;
}

/** One line for each group: its name, its kind, its wrapper name, and each variant with its members. */
const showGroups = (o: Operation): string[] =>
  (o.parameterGroups ?? []).map((group) => {
    const variants = group.variants.map(
      (variant) => `${variant.name} { ${variant.parameters.map((p) => `${p.name}: ${showType(p.type)}`).join(', ')} }`,
    );
    return `${group.name} <${group.kind}> (${group.wrapperName}): ${variants.join(' | ')}`;
  });

/** Each parameter that the operation lists in a location. */
const listed = (o: Operation): Parameter[] => [
  ...o.pathParams,
  ...o.queryParams,
  ...(o.bodyOwnedQueryParams ?? []),
  ...o.headerParams,
  ...(o.cookieParams ?? []),
];

const members = (group: ParameterGroup): Parameter[] => group.variants.flatMap((v) => v.parameters);

// ---------------------------------------------------------------------------
// The two kinds
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g29: the parser writes the kind of each group, OpenAPI %s', (openapi) => {
  it('gives a group of parameters the kind `parameter`, in each location', async () => {
    const { spec } = await parse(
      petsDoc({
        openapi,
        parameterGroups: {
          by_place: { path: ['id'], query: ['q'], header: ['X-Token'], cookie: ['session'] },
          by_text: { text: ['q', 'breed'] },
        },
      }),
    );
    const op = opNamed(spec);
    expect(showGroups(op)).toEqual([
      'by_place <parameter> (by_place): path { id: string } | query { q: string } | header { X-Token: string } | cookie { session: string }',
      'by_text <parameter> (by_text): text { q: string, breed: integer }',
    ]);
    // Each member is the object that a parameter array of the operation holds.
    for (const group of op.parameterGroups!) {
      for (const member of members(group)) expect(listed(op)).toContain(member);
    }
  });

  it.each([
    [
      'a oneOf of $ref',
      jsonBody({ oneOf: [ref('Dog'), ref('Cat')] }),
      'dog { breed: string } | cat { indoor: boolean }',
    ],
    [
      'an anyOf of $ref',
      jsonBody({ anyOf: [ref('Dog'), ref('Cat')] }),
      'dog { breed: string } | cat { indoor: boolean }',
    ],
    ['a $ref to a union component', jsonBody(ref('Pet')), 'dog { breed: string } | cat { indoor: boolean }'],
    [
      'a oneOf of inline objects',
      jsonBody({ oneOf: [object({ breed: { type: 'string' } }), object({ indoor: { type: 'boolean' } })] }),
      'dog { breed: string } | cat { indoor: boolean }',
    ],
    ['one object', jsonBody(ref('Dog')), 'dog { breed: string } | cat { indoor: string }'],
    [
      'a form body',
      { content: { 'application/x-www-form-urlencoded': { schema: { oneOf: [ref('Dog'), ref('Cat')] } } } },
      'dog { breed: string } | cat { indoor: boolean }',
    ],
    [
      'a body of a media type that the parser does not read',
      { content: { 'application/xml': { schema: { oneOf: [ref('Dog'), ref('Cat')] } } } },
      'dog { breed: string } | cat { indoor: string }',
    ],
    ['no request body', null, 'dog { breed: string } | cat { indoor: string }'],
  ])('gives a body group the kind `body`: %s', async (_name, requestBody, variants) => {
    const { spec } = await parse(
      petsDoc({
        openapi,
        bodyGroups: { pet: { dog: ['breed'], cat: ['indoor'] } },
        requestBody,
        components: { schemas: { ...SCHEMAS, Pet: { oneOf: [ref('Dog'), ref('Cat')] } } },
      }),
    );
    const op = opNamed(spec);
    expect(showGroups(op)).toEqual([`pet <body> (pet): ${variants}`]);
    // No member is an object of a parameter array: the query parameters `breed` and `indoor` stay.
    for (const member of members(op.parameterGroups![0])) expect(listed(op)).not.toContain(member);
    expect(listed(op).map((p) => `${p.name}: ${showType(p.type)}`)).toEqual(
      expect.arrayContaining(['breed: integer', 'indoor: integer']),
    );
  });

  it('tells a body group from a group of parameters with the same name and the same member names', async () => {
    const groups: Groups = { pet: { dog: ['breed'], cat: ['indoor'] } };
    const { spec } = await parse(petsDoc({ openapi, parameterGroups: groups, bodyGroups: groups }));
    const op = opNamed(spec);
    // The groups of parameters come first. The names of the members do not tell the two apart.
    expect(showGroups(op)).toEqual([
      'pet <parameter> (post_Pets_createPet_pet): dog { breed: integer } | cat { indoor: integer }',
      'pet <body> (post_Pets_createPet_pet_2): dog { breed: string } | cat { indoor: boolean }',
    ]);
    const [parameters, body] = op.parameterGroups!;
    expect(members(parameters).every((member) => listed(op).includes(member))).toBe(true);
    expect(members(body).some((member) => listed(op).includes(member))).toBe(false);
  });

  it('writes the key after `name`, in a group of each kind', async () => {
    const { spec } = await parse(
      petsDoc({ openapi, parameterGroups: { lookup: { by_q: ['q'] } }, bodyGroups: { pet: { dog: ['breed'] } } }),
    );
    // The groups as JSON has them: a key without a value is not in the snapshot.
    expect(JSON.parse(JSON.stringify(opNamed(spec).parameterGroups))).toMatchInlineSnapshot(`
      [
        {
          "kind": "parameter",
          "name": "lookup",
          "optional": false,
          "variants": [
            {
              "name": "by_q",
              "parameters": [
                {
                  "name": "q",
                  "required": false,
                  "type": {
                    "kind": "primitive",
                    "type": "string",
                  },
                },
              ],
            },
          ],
          "wrapperName": "lookup",
        },
        {
          "kind": "body",
          "name": "pet",
          "optional": false,
          "variants": [
            {
              "name": "dog",
              "parameters": [
                {
                  "description": "The breed of the dog.",
                  "name": "breed",
                  "required": false,
                  "type": {
                    "kind": "primitive",
                    "type": "string",
                  },
                },
              ],
            },
          ],
          "wrapperName": "pet",
        },
      ]
    `);
    expect(opNamed(spec).parameterGroups!.map((group) => Object.keys(group))).toEqual([
      ['name', 'kind', 'optional', 'variants', 'wrapperName'],
      ['name', 'kind', 'optional', 'variants', 'wrapperName'],
    ]);
  });

  it('gives the kind to a group of parameters of the Path Item and of `components/parameters`', async () => {
    const { spec } = await parse(
      petsDoc({
        openapi,
        parameterGroups: { lookup: { by_tenant: ['tenant'], by_page: ['page'] } },
        operation: {
          parameters: [...PARAMETERS, { $ref: '#/components/parameters/Page' }],
        },
        pathItem: { parameters: [{ name: 'tenant', in: 'query', schema: { type: 'string' } }] },
        components: {
          schemas: SCHEMAS,
          parameters: { Page: { name: 'page', in: 'query', schema: { type: 'integer' } } },
        },
      }),
    );
    expect(showGroups(opNamed(spec))).toEqual([
      'lookup <parameter> (lookup): by_tenant { tenant: string } | by_page { page: integer }',
    ]);
  });

  it('keeps the kind of a group that loses a variant for a header that OpenAPI says to ignore', async () => {
    const { spec, warnings } = await parse(
      petsDoc({
        openapi,
        parameterGroups: { lookup: { by_accept: ['Accept'], by_q: ['q'] } },
        operation: { parameters: [...PARAMETERS, { name: 'Accept', in: 'header', schema: { type: 'string' } }] },
      }),
    );
    expect(showGroups(opNamed(spec))).toEqual(['lookup <parameter> (lookup): by_q { q: string }']);
    expect(warnings.filter((w) => w.includes('Dropping the variant'))).toHaveLength(1);
  });

  it('gives each operation of the document its kinds, and no key to an operation without a group', async () => {
    const { spec } = await parse(
      petsDoc({
        openapi,
        bodyGroups: { pet: { dog: ['breed'] } },
        paths: {
          '/pets': {
            get: {
              operationId: 'listPets',
              tags: ['Pets'],
              parameters: [
                { name: 'before', in: 'query', schema: { type: 'string' } },
                { name: 'after', in: 'query', schema: { type: 'string' } },
              ],
              [PARAMETER_GROUPS]: groupsOf({ cursor: { before: ['before'], after: ['after'] } }),
              responses: { 204: { description: 'Done' } },
            },
            delete: { operationId: 'deletePets', tags: ['Pets'], responses: { 204: { description: 'Done' } } },
          },
        },
      }),
    );
    expect(showGroups(opNamed(spec))).toEqual(['pet <body> (pet): dog { breed: string }']);
    expect(showGroups(opNamed(spec, 'listPets'))).toEqual([
      'cursor <parameter> (cursor): before { before: string } | after { after: string }',
    ]);
    expect(opNamed(spec, 'deletePets').parameterGroups).toBeUndefined();
  });

  it('gives the kinds when the operation reader runs alone', () => {
    const doc = petsDoc({
      openapi,
      parameterGroups: { lookup: { by_q: ['q'] } },
      bodyGroups: { pet: { dog: ['breed'], cat: ['indoor'] } },
    });
    const { services } = extractOperations(
      doc.paths as never,
      undefined,
      doc.components.schemas as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      openapi,
    );
    expect(services[0].operations[0].parameterGroups!.map((group) => `${group.name}: ${group.kind}`)).toEqual([
      'lookup: parameter',
      'pet: body',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The key in an IR that changes hands
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g29: the kind stays with the group, OpenAPI %s', (openapi) => {
  const GROUPS: PetsDoc = {
    openapi,
    parameterGroups: { lookup: { by_q: ['q'], by_breed: ['breed'] } },
    bodyGroups: { pet: { dog: ['breed'], cat: ['indoor'] } },
  };
  const kinds = (spec: ApiSpec): string[] =>
    allOps(spec).flatMap((o) => (o.parameterGroups ?? []).map((group) => `${group.name}: ${group.kind}`));

  it('says the same after a trip through JSON, which the objects do not', async () => {
    const { spec } = await parse(petsDoc(GROUPS));
    const read = JSON.parse(JSON.stringify(spec)) as ApiSpec;
    expect(kinds(read)).toEqual(['lookup: parameter', 'pet: body']);
    expect(read).toEqual(JSON.parse(JSON.stringify(spec)));
    // After the trip no member of the group of parameters is an object of a parameter array.
    const op = opNamed(read);
    expect(members(op.parameterGroups![0]).some((member) => listed(op).includes(member))).toBe(false);
    expect(members(opNamed(spec).parameterGroups![0]).every((member) => listed(opNamed(spec)).includes(member))).toBe(
      true,
    );
  });

  it('stays in the result of `expandDocUrls`, which keeps the shared objects too', async () => {
    const { spec } = await parse(petsDoc(GROUPS));
    const expanded = expandDocUrls(spec, 'https://example.com/docs');
    expect(kinds(expanded)).toEqual(['lookup: parameter', 'pet: body']);
    const op = opNamed(expanded);
    expect(members(op.parameterGroups![0]).every((member) => listed(op).includes(member))).toBe(true);
    expect(members(op.parameterGroups![1]).some((member) => listed(op).includes(member))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The parser reads the key
// ---------------------------------------------------------------------------

describe('#g29: the parser types the members of a group with the kind `body` only', () => {
  const string: TypeRef = { kind: 'primitive', type: 'string' };
  const integer: TypeRef = { kind: 'primitive', type: 'integer' };
  const member = (name: string): Parameter => ({ name, type: string, required: false });
  const DOG: Model = { name: 'Dog', fields: [{ name: 'legs', type: integer, required: false, description: 'Four.' }] };

  function service(group: ParameterGroup): Service {
    return {
      name: 'Pets',
      operations: [
        {
          name: 'createPet',
          httpMethod: 'post',
          path: '/pets',
          pathParams: [],
          queryParams: [],
          headerParams: [],
          requestBody: { kind: 'model', name: 'Dog' },
          response: { kind: 'primitive', type: 'unknown' },
          errors: [],
          injectIdempotencyKey: false,
          parameterGroups: [group],
        },
      ],
    };
  }
  const group = (kind: ParameterGroup['kind'] | undefined, names: string[]): ParameterGroup => ({
    name: 'pet',
    ...(kind === undefined ? {} : { kind }),
    optional: false,
    variants: [{ name: 'dog', parameters: names.map(member) }],
  });
  const settle = (services: Service[]): string[] => {
    const warnings: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(String(args[0]));
    });
    try {
      settleBodyGroupMembers(services, [DOG], { report: true });
    } finally {
      warn.mockRestore();
    }
    return warnings;
  };
  const typesOf = (s: Service): string[] =>
    members(s.operations[0].parameterGroups![0]).map((p) => `${p.name}: ${showType(p.type)}`);

  it('gives a member of a group with the kind `body` the type and the doc text of the field', () => {
    const pets = service(group('body', ['legs']));
    expect(settle([pets])).toEqual([]);
    expect(typesOf(pets)).toEqual(['legs: integer']);
    expect(members(pets.operations[0].parameterGroups![0])[0].description).toBe('Four.');
  });

  it('names the operation by its method and its path in the warning, when the group has no label', () => {
    // The operation reader records a label for each body group that it builds. This group has none.
    const pets = service(group('body', ['wings']));
    expect(settle([pets])).toEqual([
      '[oagen] Warning: x-mutually-exclusive-body-groups.pet.variants.dog references "wings" in POST /pets, ' +
        'but the request body has no field of that name. Falling back to type: string.',
    ]);
    expect(typesOf(pets)).toEqual(['wings: string']);
  });

  it.each([['parameter' as const], [undefined]])('does not read a member of a group with the kind %s', (kind) => {
    // `legs` is a field of the body with the type `integer`. The member is not a field of the body.
    const pets = service(group(kind, ['legs', 'wings']));
    expect(settle([pets])).toEqual([]);
    expect(typesOf(pets)).toEqual(['legs: string', 'wings: string']);
  });

  it.each(ONE_VERSION)(
    'keeps the type of a parameter that has the name of a field of the body, OpenAPI %s',
    async (openapi) => {
      // The query parameter `breed` is an integer, and the field `breed` of `Dog` is a string.
      const { spec, warnings } = await parse(
        petsDoc({ openapi, parameterGroups: { lookup: { by_breed: ['breed'], by_q: ['q'] } } }),
      );
      expect(showGroups(opNamed(spec))).toEqual([
        'lookup <parameter> (lookup): by_breed { breed: integer } | by_q { q: string }',
      ]);
      expect(members(opNamed(spec).parameterGroups![0])[0].description).toBe('A number.');
      expect(warnings.filter((w) => w.includes('mutually-exclusive'))).toEqual([]);
    },
  );

  it.each(ONE_VERSION)(
    'names the operation by its `operationId` in the warning of the parser, OpenAPI %s',
    async (openapi) => {
      const { warnings } = await parse(petsDoc({ openapi, bodyGroups: { pet: { bird: ['wings'] } } }));
      expect(warnings.filter((w) => w.includes('mutually-exclusive'))).toEqual([
        '[oagen] Warning: x-mutually-exclusive-body-groups.pet.variants.bird references "wings" in createPet, ' +
          'but the request body has no field of that name. Falling back to type: string.',
      ]);
    },
  );
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g29: left as it is, OpenAPI %s', (openapi) => {
  it('gives one wrapper name to a group of parameters and a body group with the same members', async () => {
    // The pass that names the wrappers compares the members, and not the kind of the group.
    const { spec } = await parse(
      petsDoc({
        openapi,
        parameterGroups: { pet: { dog: ['q'] } },
        bodyGroups: { pet: { dog: ['q'] } },
        requestBody: jsonBody(object({ q: { type: 'string' } })),
      }),
    );
    expect(showGroups(opNamed(spec))).toEqual([
      'pet <parameter> (pet): dog { q: string }',
      'pet <body> (pet): dog { q: string }',
    ]);
  });
});
