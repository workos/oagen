import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

/**
 * Issue #1069: a schema moves into `allOf: [<schema>]`, or a type list
 * becomes `anyOf`, and the real edit is inside the part that moves. The
 * report lists that edit at its own pointer, and no entry for the move.
 */

type Schema = Record<string, unknown>;
type Site = 'request' | 'response' | 'webhook' | 'content parameter' | 'query parameter' | 'response header';
type Entry = [classification: string, keyword: string, oldPointer?: string, newPointer?: string];

const string = { type: 'string' };
const nil = { type: 'null' };
const id = (limits: Schema = {}) => ({ ...string, ...limits });
const owner = (limits: Schema = {}, more: Schema = {}) => ({
  type: 'object',
  required: ['id'],
  properties: { id: id(limits) },
  ...more,
});
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const versions = ['3.0.3', '3.1.0'];
const json = '/content/application~1json/schema';
const component = '/components/schemas/';

/** Each site, the pointer of its schema, and its change kind. A sender
 * site breaks when the schema accepts less. A receiver site breaks when
 * the schema permits more. */
const sites: Record<Site, { root: string; kind: string; operation: string; sender: boolean }> = {
  request: {
    root: '/paths/~1pets/post/requestBody' + json,
    kind: 'request-body-changed',
    operation: 'POST /pets',
    sender: true,
  },
  response: {
    root: '/paths/~1pets/get/responses/200' + json,
    kind: 'response-body-changed',
    operation: 'GET /pets',
    sender: false,
  },
  webhook: {
    root: '/webhooks/petCreated/post/requestBody' + json,
    kind: 'request-body-changed',
    operation: 'webhook petCreated POST',
    sender: false,
  },
  'content parameter': {
    root: '/paths/~1pets/get/parameters/0' + json,
    kind: 'parameter-changed',
    operation: 'GET /pets',
    sender: true,
  },
  'query parameter': {
    root: '/paths/~1pets/get/parameters/0/schema',
    kind: 'parameter-changed',
    operation: 'GET /pets',
    sender: true,
  },
  'response header': {
    root: '/paths/~1pets/get/responses/200/headers/X-Owner' + json,
    kind: 'response-header-changed',
    operation: 'GET /pets',
    sender: false,
  },
};

/** One object schema with the given properties, at one site. */
async function load(properties: Schema, site: Site = 'request', openapi = '3.1.0', schemas?: Schema) {
  const schema = { type: 'object', required: Object.keys(properties).slice(0, 1), properties };
  const content = { 'application/json': { schema } };
  const ok = { description: 'OK' };
  const body = { requestBody: { required: true, content }, responses: { 204: ok } };
  const operations: Record<Site, object> = {
    request: { post: { operationId: 'createPet', ...body } },
    response: { get: { operationId: 'getPet', responses: { 200: { ...ok, content } } } },
    webhook: {},
    'content parameter': {
      get: { operationId: 'listPets', parameters: [{ name: 'filter', in: 'query', content }], responses: { 204: ok } },
    },
    'query parameter': {
      get: {
        operationId: 'listPets',
        parameters: [{ name: 'filter', in: 'query', style: 'deepObject', explode: true, schema }],
        responses: { 204: ok },
      },
    },
    'response header': {
      get: { operationId: 'getPet', responses: { 200: { ...ok, headers: { 'X-Owner': { content } } } } },
    },
  };
  const doc = {
    openapi: site === 'webhook' ? '3.1.0' : openapi,
    info: { title: 'Pets', version: '1' },
    paths: site === 'webhook' ? {} : { '/pets': operations[site] },
    ...(site === 'webhook' && { webhooks: { petCreated: { post: { operationId: 'petCreated', ...body } } } }),
    ...(schemas && { components: { schemas } }),
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

type Spec = Awaited<ReturnType<typeof load>>;
const located = (old: Spec, next: Spec): Entry[] =>
  diffWire(old, next, true).changes.map((change) => [
    change.classification,
    change.keyword!,
    change.oldPointer,
    change.newPointer,
  ]);
const properties = sites.request.root + '/properties';
const rule = (pointer: string, site: Site = 'request') => ({
  operation: sites[site].operation,
  kind: sites[site].kind,
  pointer,
  ...(site.endsWith('parameter') && { parameter: 'query:filter' }),
  ...(site === 'response header' && { status: '200', header: 'x-owner' }),
  reason: 'Accepted.',
});
/** The entries of the opposite direction: the pointers change sides, and
 * an edit that broke the site is now additive. */
const mirror = (entries: Entry[]): Entry[] =>
  entries.map(([classification, keyword, oldPointer, newPointer]) => [
    classification === 'breaking' ? 'additive' : 'breaking',
    keyword,
    newPointer,
    oldPointer,
  ]);

it.each(versions)('lists the limit inside a schema that moves into allOf (#1069, OpenAPI %s)', async (openapi) => {
  // The documents of the issue.
  const old = await load({ owner: owner() }, 'request', openapi);
  const next = await load({ owner: { allOf: [owner({ maxLength: 9 })] } }, 'request', openapi);
  const limit = properties + '/owner/allOf/0/properties/id/maxLength';
  const changes = diffWire(old, next, true).changes;
  expect(changes).toEqual([
    {
      kind: 'request-body-changed',
      operation: 'POST /pets',
      classification: 'breaking',
      keyword: 'maxLength',
      newPointer: limit,
    },
  ]);
  expect(reviewWireChanges(changes, [rule(limit)])).toMatchObject({ failed: false, approvedBreaking: 1 });
  // A rule for the member no longer matches an entry.
  expect(reviewWireChanges(changes, [rule(properties + '/owner/allOf/0')])).toMatchObject({ failed: true });
  expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
  // The move alone stays no change.
  expect(located(old, await load({ owner: { allOf: [owner()] } }, 'request', openapi))).toEqual([]);
});

it.each([
  ['anyOf', 0, [id({ maxLength: 9 }), nil]],
  ['anyOf', 1, [nil, id({ maxLength: 9 })]],
  ['oneOf', 0, [id({ maxLength: 9 }), nil]],
] as const)(
  'lists the limit inside a type list that becomes %s (#1069, branch %i)',
  async (keyword, index, branches) => {
    const old = await load({ nick: { type: ['string', 'null'] } });
    const next = await load({ nick: { [keyword]: branches } });
    const limit = `${properties}/nick/${keyword}/${index}/maxLength`;
    const changes = diffWire(old, next, true).changes;
    expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
    expect(reviewWireChanges(changes, [rule(limit)])).toMatchObject({ failed: false, approvedBreaking: 1 });
    expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
  },
);

it('lists the limit inside a nullable type that becomes anyOf (OpenAPI 3.0.3)', async () => {
  const old = await load({ nick: { ...string, nullable: true } }, 'request', '3.0.3');
  const next = await load({ nick: { anyOf: [id({ maxLength: 9 })], nullable: true } }, 'request', '3.0.3');
  const limit = properties + '/nick/anyOf/0/maxLength';
  expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
  expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
  // A nullable object that moves into allOf keeps `nullable` at the declaration.
  const wrapped = { nullable: true, allOf: [owner({ maxLength: 9 })] };
  expect(
    located(
      await load({ owner: owner({}, { nullable: true }) }, 'request', '3.0.3'),
      await load({ owner: wrapped }, 'request', '3.0.3'),
    ),
  ).toEqual([['breaking', 'maxLength', undefined, properties + '/owner/allOf/0/properties/id/maxLength']]);
});

it.each(Object.keys(sites) as Site[])('lists the limit inside the moved schema of a %s', async (site) => {
  const { root, sender } = sites[site];
  const old = await load({ owner: owner() }, site);
  const next = await load({ owner: { allOf: [owner({ maxLength: 9 })] } }, site);
  const limit = root + '/properties/owner/allOf/0/properties/id/maxLength';
  // A new limit breaks a sender. Its removal breaks a receiver.
  const [added, removed] = sender ? ['breaking', 'additive'] : ['additive', 'breaking'];
  expect(located(old, next)).toEqual([[added, 'maxLength', undefined, limit]]);
  expect(located(next, old)).toEqual([[removed, 'maxLength', limit, undefined]]);
  const [before, after] = sender ? [old, next] : [next, old];
  const changes = diffWire(before, after, true).changes;
  expect(reviewWireChanges(changes, [rule(limit, site)])).toMatchObject({ failed: false, approvedBreaking: 1 });
  // The same holds for a type list that becomes anyOf.
  const list = await load({ nick: { type: ['string', 'null'] } }, site);
  const union = await load({ nick: { anyOf: [id({ maxLength: 9 }), nil] } }, site);
  const branch = root + '/properties/nick/anyOf/0/maxLength';
  expect(located(list, union)).toEqual([[added, 'maxLength', undefined, branch]]);
  expect(located(union, list)).toEqual([[removed, 'maxLength', branch, undefined]]);
});

const inside = '/owner/allOf/0';
const moved: [name: string, before: Schema, after: Schema, entries: Entry[]][] = [
  [
    'three new limits',
    { owner: owner() },
    { owner: { allOf: [owner({ maxLength: 9, minLength: 1, pattern: '^a' })] } },
    [
      ['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength'],
      ['breaking', 'minLength', undefined, inside + '/properties/id/minLength'],
      ['breaking', 'pattern', undefined, inside + '/properties/id/pattern'],
    ],
  ],
  [
    'a limit that changes',
    { owner: owner({ maxLength: 20 }) },
    { owner: { allOf: [owner({ maxLength: 9 })] } },
    [['breaking', 'maxLength', '/owner/properties/id/maxLength', inside + '/properties/id/maxLength']],
  ],
  [
    'a limit that the move removes',
    { owner: owner({ maxLength: 9 }) },
    { owner: { allOf: [owner()] } },
    [['additive', 'maxLength', '/owner/properties/id/maxLength', undefined]],
  ],
  [
    'a new required property',
    { owner: owner() },
    { owner: { allOf: [{ type: 'object', required: ['id', 'name'], properties: { id: string, name: string } }] } },
    [
      ['breaking', 'required', undefined, inside + '/required/1'],
      ['breaking', 'properties', undefined, inside + '/properties/name'],
    ],
  ],
  [
    'a new keyword of the member',
    { owner: owner() },
    { owner: { allOf: [owner({}, { maxProperties: 3 })] } },
    [['breaking', 'maxProperties', undefined, inside + '/maxProperties']],
  ],
  [
    'a keyword that does not move',
    { owner: owner() },
    { owner: { allOf: [{ type: 'object', properties: { id: id({ maxLength: 9 }) } }] } },
    [
      ['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength'],
      ['additive', 'required', '/owner/required/0', undefined],
    ],
  ],
  [
    'a new keyword beside the list',
    { owner: owner() },
    { owner: { allOf: [owner({ maxLength: 9 })], maxProperties: 3 } },
    [
      ['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength'],
      ['breaking', 'maxProperties', undefined, '/owner/maxProperties'],
    ],
  ],
  [
    'an edit of a sibling property',
    { owner: owner(), tag: string },
    { owner: { allOf: [owner({ maxLength: 9 })] }, tag: id({ maxLength: 9 }) },
    [
      ['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength'],
      ['breaking', 'maxLength', undefined, '/tag/maxLength'],
    ],
  ],
  [
    'a second moved property',
    { owner: owner(), keeper: owner() },
    { owner: { allOf: [owner({ maxLength: 9 })] }, keeper: { allOf: [owner({ minLength: 1 })] } },
    [
      ['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength'],
      ['breaking', 'minLength', undefined, '/keeper/allOf/0/properties/id/minLength'],
    ],
  ],
  [
    'a move into a member of a member',
    { owner: owner() },
    { owner: { allOf: [{ allOf: [owner({ maxLength: 9 })] }] } },
    [['breaking', 'maxLength', undefined, inside + '/allOf/0/properties/id/maxLength']],
  ],
  [
    'a second move inside the member',
    { owner: owner() },
    { owner: { allOf: [{ type: 'object', required: ['id'], properties: { id: { allOf: [id({ maxLength: 9 })] } } }] } },
    [['breaking', 'maxLength', undefined, inside + '/properties/id/allOf/0/maxLength']],
  ],
  [
    'a move out of allOf inside the member',
    { owner: { type: 'object', required: ['id'], properties: { id: { allOf: [string] } } } },
    { owner: { allOf: [owner({ maxLength: 9 })] } },
    [['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength']],
  ],
  [
    'keywords that move into two members',
    { owner: owner() },
    { owner: { type: 'object', allOf: [{ properties: { id: id({ maxLength: 9 }) } }, { required: ['id'] }] } },
    [['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength']],
  ],
  [
    'keywords that move into two members in the other order',
    { owner: owner() },
    { owner: { allOf: [{ required: ['id'] }, { properties: { id: id({ maxLength: 9 }) } }], type: 'object' } },
    [['breaking', 'maxLength', undefined, '/owner/allOf/1/properties/id/maxLength']],
  ],
  [
    'a new member of a list that the old document has',
    { owner: { allOf: [{ required: ['id'] }], type: 'object', properties: { id: string } } },
    { owner: { allOf: [{ required: ['id'] }, { type: 'object', properties: { id: id({ maxLength: 9 }) } }] } },
    [['breaking', 'maxLength', undefined, '/owner/allOf/1/properties/id/maxLength']],
  ],
  [
    'a move into the one branch of oneOf',
    { owner: owner() },
    { owner: { oneOf: [owner({ maxLength: 9 })] } },
    [['breaking', 'maxLength', undefined, '/owner/oneOf/0/properties/id/maxLength']],
  ],
  [
    'a move into allOf inside the one branch of oneOf',
    { owner: owner() },
    { owner: { oneOf: [{ allOf: [owner({ maxLength: 9 })] }] } },
    [['breaking', 'maxLength', undefined, '/owner/oneOf/0/allOf/0/properties/id/maxLength']],
  ],
  [
    'a union that moves into allOf',
    { owner: { oneOf: [owner(), string] } },
    { owner: { allOf: [{ oneOf: [owner({ maxLength: 9 }), string] }] } },
    [['breaking', 'maxLength', undefined, inside + '/oneOf/0/properties/id/maxLength']],
  ],
  [
    'the items of an array',
    { owners: { type: 'array', items: owner() } },
    { owners: { type: 'array', items: { allOf: [owner({ maxLength: 9 })] } } },
    [['breaking', 'maxLength', undefined, '/owners/items/allOf/0/properties/id/maxLength']],
  ],
  [
    'a second member with a new keyword',
    { owner: owner() },
    { owner: { allOf: [owner({ maxLength: 9 }), { maxProperties: 3 }] } },
    [
      ['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength'],
      ['breaking', 'maxProperties', undefined, '/owner/allOf/1/maxProperties'],
    ],
  ],
  [
    'two members with their own limits',
    { owner: owner() },
    { owner: { allOf: [owner({ maxLength: 9 }), owner({ maxLength: 5 })] } },
    [
      ['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength'],
      ['breaking', 'maxLength', undefined, '/owner/allOf/1/properties/id/maxLength'],
    ],
  ],
  [
    'a rewrite that is no change inside the member',
    { owner: owner({ enum: ['a'] }) },
    { owner: { allOf: [owner({ const: 'a', maxLength: 9 })] } },
    [['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength']],
  ],
  [
    // The limit of the declaration stays, and the member repeats a wider one.
    'a keyword that the declaration keeps and the member has too',
    { owner: owner({}, { maxProperties: 5 }) },
    { owner: { maxProperties: 5, allOf: [owner({ maxLength: 9 }, { maxProperties: 9 })] } },
    [['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength']],
  ],
  [
    'a keyword that the declaration keeps and a member of the member has too',
    { owner: owner({}, { maxProperties: 5 }) },
    { owner: { maxProperties: 5, allOf: [{ allOf: [owner({ maxLength: 9 }, { maxProperties: 9 })] }] } },
    [['breaking', 'maxLength', undefined, inside + '/allOf/0/properties/id/maxLength']],
  ],
  [
    'keywords that move into an allOf list and an anyOf list',
    { owner: owner() },
    { owner: { allOf: [owner({ maxLength: 9 })], anyOf: [{ required: ['id'] }] } },
    [['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength']],
  ],
  [
    'a closed object',
    { owner: owner({}, { additionalProperties: false }) },
    { owner: { allOf: [owner({ maxLength: 9 }, { additionalProperties: false })] } },
    [['breaking', 'maxLength', undefined, inside + '/properties/id/maxLength']],
  ],
  [
    'the schema of the other properties',
    { owner: { type: 'object', additionalProperties: string } },
    { owner: { allOf: [{ type: 'object', additionalProperties: id({ maxLength: 9 }) }] } },
    [['breaking', 'maxLength', undefined, inside + '/additionalProperties/maxLength']],
  ],
];

it.each(moved)('lists only the edits inside a moved schema: %s', async (_, before, after, expected) => {
  for (const openapi of versions) {
    const old = await load(before, 'request', openapi);
    const next = await load(after, 'request', openapi);
    const entries = expected.map(([classification, keyword, oldPointer, newPointer]): Entry => [
      classification,
      keyword,
      oldPointer && properties + oldPointer,
      newPointer && properties + newPointer,
    ]);
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(mirror(entries));
    // One rule for each break approves the change, in each direction.
    for (const [from, to, list] of [
      [old, next, entries],
      [next, old, mirror(entries)],
    ] as const) {
      const breaks = list.filter(([classification]) => classification === 'breaking');
      const rules = breaks.map(([, , oldPointer, newPointer]) => rule((newPointer ?? oldPointer)!));
      expect(reviewWireChanges(diffWire(from, to, true).changes, rules)).toMatchObject({
        failed: false,
        approvedBreaking: breaks.length,
      });
    }
  }
});

it.each([
  ['an allOf member in the branch', { anyOf: [{ allOf: [id({ maxLength: 9 })] }, nil] }, '/anyOf/0/allOf/0'],
  [
    'two allOf members in the branch',
    { anyOf: [{ allOf: [{ allOf: [id({ maxLength: 9 })] }] }, nil] },
    '/anyOf/0/allOf/0/allOf/0',
  ],
  ['a union in an allOf member', { allOf: [{ anyOf: [id({ maxLength: 9 }), nil] }] }, '/allOf/0/anyOf/0'],
  ['a union in the branch', { anyOf: [{ oneOf: [id({ maxLength: 9 })] }, nil] }, '/anyOf/0/oneOf/0'],
] as [string, Schema, string][])(
  'lists the limit inside a type list that becomes a union with %s',
  async (_, union, branch) => {
    const old = await load({ nick: { type: ['string', 'null'] } });
    const next = await load({ nick: union });
    const limit = properties + '/nick' + branch + '/maxLength';
    const changes = diffWire(old, next, true).changes;
    expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
    expect(reviewWireChanges(changes, [rule(limit)])).toMatchObject({ failed: false, approvedBreaking: 1 });
    expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
  },
);

it.each([
  ['a constant', { const: null }],
  ['an enum of one value', { enum: [null] }],
])('lists the limit inside a type list that becomes a union with null as %s', async (_, none) => {
  // This branch takes no keyword of the declaration. The check of the move
  // tells that the union still accepts `null`.
  const old = await load({ nick: { type: ['string', 'null'] } });
  const next = await load({ nick: { anyOf: [id({ maxLength: 9 }), none] } });
  const limit = properties + '/nick/anyOf/0/maxLength';
  expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
  expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
});

it('lists the limit inside a nullable object that becomes a union', async () => {
  const old = await load({ owner: owner({}, { type: ['object', 'null'] }) });
  const inline = await load({ owner: { anyOf: [owner({ maxLength: 9 }), nil] } });
  const limit = properties + '/owner/anyOf/0/properties/id/maxLength';
  expect(located(old, inline)).toEqual([['breaking', 'maxLength', undefined, limit]]);
  expect(located(inline, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
  // The object branch is a new component.
  const named = await load({ owner: { oneOf: [ref('Owner'), nil] } }, 'request', '3.1.0', {
    Owner: owner({ maxLength: 9 }),
  });
  const shared = component + 'Owner/properties/id/maxLength';
  expect(located(old, named)).toEqual([['breaking', 'maxLength', undefined, shared]]);
  expect(located(named, old)).toEqual([['additive', 'maxLength', shared, undefined]]);
});

it('lists the limit of a branch that is a reference', async () => {
  const old = await load({ nick: { type: ['string', 'null'] } });
  for (const [name, limit] of [
    [id({ maxLength: 9 }), component + 'Name/maxLength'],
    [{ allOf: [id({ maxLength: 9 })] }, component + 'Name/allOf/0/maxLength'],
  ] as const) {
    const next = await load({ nick: { anyOf: [ref('Name'), nil] } }, 'request', '3.1.0', { Name: name });
    expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
    expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
  }
});

it('lists the type that an allOf member takes from a type list', async () => {
  // The member no longer accepts `null`. That is an edit inside the move.
  const old = await load({ nick: { type: ['string', 'null'] } });
  const next = await load({ nick: { allOf: [id({ maxLength: 9 })] } });
  const entries: Entry[] = [
    ['breaking', 'type', properties + '/nick/type', properties + '/nick/allOf/0/type'],
    ['breaking', 'maxLength', undefined, properties + '/nick/allOf/0/maxLength'],
  ];
  expect(located(old, next)).toEqual(entries);
  expect(located(next, old)).toEqual(mirror(entries));
});

/** Each order of a list. */
function orders<T>(items: T[]): T[][] {
  if (items.length < 2) return [items];
  return items.flatMap((item, i) => orders(items.filter((_, at) => at !== i)).map((rest) => [item, ...rest]));
}

const field = (name: string, limits: Schema) => ({ type: 'object', properties: { id: string, [name]: id(limits) } });
it.each([
  ['two limits', string, [id({ maxLength: 5 }), id({ maxLength: 9 })], 'maxLength', '/maxLength'],
  [
    'three limits',
    string,
    [id({ maxLength: 5 }), id({ maxLength: 9 }), id({ maxLength: 7 })],
    'maxLength',
    '/maxLength',
  ],
  ['two lower limits', string, [id({ minLength: 3 }), id({ minLength: 1 })], 'minLength', '/minLength'],
  ['two patterns', string, [id({ pattern: '^a' }), id({ pattern: 'b$' })], 'pattern', '/pattern'],
  ['two lists of values', string, [id({ enum: ['a'] }), id({ enum: ['a', 'b'] })], 'enum', '/enum'],
  [
    'two limits in place of one',
    id({ maxLength: 20 }),
    [id({ maxLength: 5 }), id({ maxLength: 9 })],
    'maxLength',
    '/maxLength',
  ],
  [
    'two limits of a property',
    owner(),
    [owner({ maxLength: 5 }), owner({ maxLength: 9 })],
    'maxLength',
    '/properties/id/maxLength',
  ],
  [
    'two schemas of a new property',
    { type: 'object', properties: { id: string } },
    [field('name', { maxLength: 5 }), field('name', { maxLength: 9 })],
    'properties',
    '/properties/name',
  ],
  // A key of a property map is a name, also when it is the name of a keyword.
  [
    'two schemas of a new property with the name "properties"',
    { type: 'object', properties: { id: string } },
    [field('properties', { minLength: 1 }), field('properties', { maxLength: 9 })],
    'properties',
    '/properties/properties',
  ],
  [
    'two schemas of a new property with the name "allOf"',
    { type: 'object', properties: { id: string } },
    [field('allOf', { minLength: 1 }), field('allOf', { maxLength: 9 })],
    'properties',
    '/properties/allOf',
  ],
  [
    'two schemas of a new pattern property',
    { type: 'object' },
    [
      { type: 'object', patternProperties: { '^x-': id({ minLength: 1 }) } },
      { type: 'object', patternProperties: { '^x-': id({ maxLength: 9 }) } },
    ],
    'patternProperties',
    '/patternProperties/^x-',
  ],
] as [string, Schema, Schema[], string, string][])(
  'lists the edit of each allOf member in each order of the members: %s',
  async (_, plain, members, keyword, path) => {
    // The members give one keyword of the moved declaration. Each value
    // applies, so the order of the members must not change the entries.
    const old = await load({ tag: plain });
    // Only one row has the keyword in the old declaration too.
    const before = path === '/' + keyword && keyword in plain ? properties + '/tag' + path : undefined;
    for (const list of orders(members)) {
      const next = await load({ tag: { allOf: list } });
      const entries = list.map((_, i): Entry => ['breaking', keyword, before, `${properties}/tag/allOf/${i}${path}`]);
      expect(located(old, next)).toEqual(entries);
      expect(located(next, old)).toEqual(mirror(entries));
      const rules = entries.map(([, , oldPointer, newPointer]) => ({
        ...rule(newPointer!),
        oldPointer: oldPointer ?? null,
      }));
      expect(reviewWireChanges(diffWire(old, next, true).changes, rules)).toMatchObject({
        failed: false,
        approvedBreaking: list.length,
      });
    }
  },
);

it.each([
  [5, 9],
  [9, 5],
])('judges the other edits of the site the same in each order of the members (%i, %i)', async (first, second) => {
  const members = [id({ maxLength: first }), id({ maxLength: second })];
  const limit = (i: number) => `${properties}/tag/allOf/${i}/maxLength`;
  // A longer `other` is additive beside the two breaks.
  const loose = `${properties}/other/maxLength`;
  expect(
    located(
      await load({ tag: string, other: id({ maxLength: 3 }) }),
      await load({ tag: { allOf: members }, other: id({ maxLength: 9 }) }),
    ),
  ).toEqual([
    ['breaking', 'maxLength', undefined, limit(0)],
    ['breaking', 'maxLength', undefined, limit(1)],
    ['additive', 'maxLength', loose, loose],
  ]);
  // The limit 7 becomes 5 and 9. The 5 is the break, and the new spelling
  // of `status` is no change beside it.
  const old = await load({ tag: id({ maxLength: 7 }), status: id({ enum: ['sold'] }) });
  const next = await load({ tag: { allOf: members }, status: id({ const: 'sold' }) });
  expect(located(old, next)).toEqual(
    [first, second].map((value, i) => [
      value === 5 ? 'breaking' : 'additive',
      'maxLength',
      properties + '/tag/maxLength',
      limit(i),
    ]),
  );
});

it.each([
  [5, 9],
  [9, 5],
])('lists the limit of a member and the limit of its own member (%i, %i)', async (outer, inner) => {
  const old = await load({ tag: string });
  const next = await load({ tag: { allOf: [{ maxLength: outer, allOf: [id({ maxLength: inner })] }] } });
  const entries: Entry[] = [
    ['breaking', 'maxLength', undefined, properties + '/tag/allOf/0/allOf/0/maxLength'],
    ['breaking', 'maxLength', undefined, properties + '/tag/allOf/0/maxLength'],
  ];
  expect(located(old, next)).toEqual(entries);
  expect(located(next, old)).toEqual(mirror(entries).reverse());
});

it.each([
  [5, 9],
  [9, 5],
])(
  'lists the limit of an allOf member beside a union branch with the same keyword (%i, %i)',
  async (member, branch) => {
    // The member and the branch are in two lists of one declaration. The old
    // declaration has one place for the limit, and the new document has a
    // place in the member and a place in the branch. Each limit has its
    // entry, whichever limit is the stricter one.
    const old = await load({ tag: string });
    const next = await load({ tag: { allOf: [id({ maxLength: member })], anyOf: [id({ maxLength: branch })] } });
    expect(located(old, next)).toEqual([
      ['breaking', 'maxLength', undefined, properties + '/tag/anyOf/0/maxLength'],
      ['breaking', 'maxLength', undefined, properties + '/tag/allOf/0/maxLength'],
    ]);
    expect(located(next, old)).toEqual([
      ['additive', 'maxLength', properties + '/tag/allOf/0/maxLength', undefined],
      ['additive', 'maxLength', properties + '/tag/anyOf/0/maxLength', undefined],
    ]);
    // The two lists in the two documents give the same entries.
    const lists = await load({ tag: { allOf: [string], anyOf: [string] } });
    expect(located(lists, next).map(([, , , pointer]) => pointer)).toEqual([
      properties + '/tag/allOf/0/maxLength',
      properties + '/tag/anyOf/0/maxLength',
    ]);
  },
);

it.each([
  [5, 9],
  [9, 5],
])('lists the limit of each branch when two branches give one keyword (%i, %i)', async (first, second) => {
  // Each branch has its own limit. The old declaration has one place for
  // the limit, and the new document has a place in each branch. The
  // entries are the same in each order.
  const old = await load({ tag: string });
  const next = await load({ tag: { anyOf: [id({ maxLength: first }), id({ maxLength: second })] } });
  const entries: Entry[] = [0, 1].map((i) => [
    'breaking',
    'maxLength',
    undefined,
    `${properties}/tag/anyOf/${i}/maxLength`,
  ]);
  expect(located(old, next)).toEqual(entries);
  expect(located(next, old)).toEqual(mirror(entries));
  // The same limit in the two branches is one limit of the declaration.
  const same = await load({ tag: { anyOf: [id({ maxLength: 9 }), id({ maxLength: 9 })] } });
  expect(located(old, same)).toEqual([
    ['breaking', 'maxLength', undefined, properties + '/tag/anyOf/0/maxLength'],
    ['breaking', 'maxLength', undefined, properties + '/tag/anyOf/1/maxLength'],
  ]);
});

it('lists the limits of several types of a type list that becomes anyOf', async () => {
  const old = await load({ nick: { type: ['string', 'integer', 'null'], minLength: 1 } });
  const branches = [id({ minLength: 1, maxLength: 9 }), { type: 'integer', maximum: 5 }, nil];
  const next = await load({ nick: { anyOf: branches } });
  const entries: Entry[] = [
    ['breaking', 'maxLength', undefined, properties + '/nick/anyOf/0/maxLength'],
    ['breaking', 'maximum', undefined, properties + '/nick/anyOf/1/maximum'],
  ];
  expect(located(old, next)).toEqual(entries);
  expect(located(next, old)).toEqual(mirror(entries));
});

it.each(versions)('reads a moved schema through its references (OpenAPI %s)', async (openapi) => {
  const limit = component + 'Owner/properties/id/maxLength';
  const edited = { Owner: owner({ maxLength: 9 }) };
  // The reference moves into allOf, and the component gets the limit.
  expect(
    located(
      await load({ owner: ref('Owner') }, 'request', openapi, { Owner: owner() }),
      await load({ owner: { allOf: [ref('Owner')] } }, 'request', openapi, edited),
    ),
  ).toEqual([['breaking', 'maxLength', undefined, limit]]);
  // The schema moves into a new component, directly or behind an alias.
  const inline = await load({ owner: owner() }, 'request', openapi);
  for (const schemas of [edited, { Alias: ref('Owner'), ...edited }]) {
    const next = await load(
      { owner: { allOf: [ref('Alias' in schemas ? 'Alias' : 'Owner')] } },
      'request',
      openapi,
      schemas,
    );
    expect(located(inline, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
    expect(located(next, inline)).toEqual([['additive', 'maxLength', limit, undefined]]);
  }
  // The component itself moves into allOf.
  expect(
    located(
      await load({ owner: ref('Owner') }, 'request', openapi, { Owner: owner() }),
      await load({ owner: ref('Owner') }, 'request', openapi, { Owner: { allOf: [owner({ maxLength: 9 })] } }),
    ),
  ).toEqual([['breaking', 'maxLength', undefined, component + 'Owner/allOf/0/properties/id/maxLength']]);
});

it('lists an edit of a component that only the moved schema refers to', async () => {
  const holder = { type: 'object', properties: { id: ref('Id') } };
  const limit = component + 'Id/maxLength';
  // Two properties move, and the component of their `id` gets the limit.
  const old = await load({ owner: holder, keeper: holder }, 'request', '3.1.0', { Id: string });
  const next = await load({ owner: { allOf: [holder] }, keeper: { allOf: [holder] } }, 'request', '3.1.0', {
    Id: id({ maxLength: 9 }),
  });
  const changes = diffWire(old, next, true).changes;
  expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
  expect(reviewWireChanges(changes, [rule(limit)])).toMatchObject({ failed: false, approvedBreaking: 1 });
  expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
});

it('lists a new property that refers to a new component inside a moved schema', async () => {
  const pet = { type: 'object', properties: { name: string } };
  const member = { type: 'object', required: ['id'], properties: { id: string, pet: ref('Pet') } };
  const old = await load({ owner: owner() });
  const next = await load({ owner: { allOf: [member] } }, 'request', '3.1.0', { Pet: pet });
  const added = properties + '/owner/allOf/0/properties/pet';
  expect(located(old, next)).toEqual([['breaking', 'properties', undefined, added]]);
  expect(located(next, old)).toEqual([['additive', 'properties', added, undefined]]);
});

it('ends for a recursive component that moves into allOf', async () => {
  const node = (limits: Schema = {}) => ({ type: 'object', properties: { id: id(limits), next: ref('Node') } });
  const old = await load({ node: ref('Node') }, 'request', '3.1.0', { Node: node() });
  const next = await load({ node: ref('Node') }, 'request', '3.1.0', { Node: { allOf: [node({ maxLength: 9 })] } });
  const limit = component + 'Node/allOf/0/properties/id/maxLength';
  expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
  expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
});

/** One entry for a keyword that only the old document has, or only the new one. */
const removed = (classification: string, keyword: string, pointer: string): Entry => [
  classification,
  keyword,
  properties + pointer,
  undefined,
];
const added = (classification: string, keyword: string, pointer: string): Entry => [
  classification,
  keyword,
  undefined,
  properties + pointer,
];

it.each([
  [
    // `additionalProperties` does not read the properties of an allOf member.
    'a closed list',
    { owner: owner() },
    { owner: { allOf: [owner({ maxLength: 9 })], additionalProperties: false } },
    [
      removed('additive', 'type', '/owner/type'),
      removed('additive', 'required', '/owner/required/0'),
      removed('breaking', 'properties', '/owner/properties/id'),
      added('breaking', 'allOf', '/owner/allOf/0'),
      added('breaking', 'additionalProperties', '/owner/additionalProperties'),
    ],
    [
      removed('additive', 'allOf', '/owner/allOf/0'),
      removed('additive', 'additionalProperties', '/owner/additionalProperties'),
      added('additive', 'type', '/owner/type'),
      added('additive', 'required', '/owner/required/0'),
      added('additive', 'properties', '/owner/properties/id'),
    ],
  ],
  [
    'a union with a new null branch',
    { owner: owner() },
    { owner: { anyOf: [owner({ maxLength: 9 }), nil] } },
    [
      removed('additive', 'type', '/owner/type'),
      removed('additive', 'required', '/owner/required/0'),
      removed('additive', 'properties', '/owner/properties/id'),
      added('breaking', 'anyOf', '/owner/anyOf'),
    ],
    [
      removed('additive', 'anyOf', '/owner/anyOf'),
      added('breaking', 'type', '/owner/type'),
      added('breaking', 'required', '/owner/required/0'),
      added('breaking', 'properties', '/owner/properties/id'),
    ],
  ],
  [
    'a union without one type of the list',
    { nick: { type: ['string', 'null'] } },
    { nick: { anyOf: [id({ maxLength: 9 })] } },
    [removed('additive', 'type', '/nick/type'), added('breaking', 'anyOf', '/nick/anyOf')],
    [removed('additive', 'anyOf', '/nick/anyOf'), added('additive', 'type', '/nick/type')],
  ],
  [
    'a union with one more type',
    { nick: { type: ['string', 'null'] } },
    { nick: { anyOf: [id({ maxLength: 9 }), nil, { type: 'integer' }] } },
    [removed('additive', 'type', '/nick/type'), added('breaking', 'anyOf', '/nick/anyOf')],
    [removed('additive', 'anyOf', '/nick/anyOf'), added('breaking', 'type', '/nick/type')],
  ],
  [
    // The new `const` hides the lost `null` in the new document only.
    'a union without one type of the list, beside a new constant',
    { nick: { type: ['string', 'null'] } },
    { nick: { anyOf: [string], const: 'x' } },
    [
      removed('additive', 'type', '/nick/type'),
      added('breaking', 'anyOf', '/nick/anyOf'),
      added('breaking', 'const', '/nick/const'),
    ],
    [
      removed('additive', 'anyOf', '/nick/anyOf'),
      removed('additive', 'const', '/nick/const'),
      added('additive', 'type', '/nick/type'),
    ],
  ],
] as [string, Schema, Schema, Entry[], Entry[]][])(
  'keeps the entries of a move that is a change itself: %s',
  async (_, before, after, entries, back) => {
    const old = await load(before);
    const next = await load(after);
    const changes = diffWire(old, next, true).changes;
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(back);
    // The limit has no entry of its own, so its rule approves nothing.
    const member = Object.keys(after)[0] === 'owner' ? '/owner/allOf/0/properties/id' : '/nick/anyOf/0';
    expect(reviewWireChanges(changes, [rule(properties + member + '/maxLength')])).toMatchObject({
      failed: true,
      approvedBreaking: 0,
    });
    const breaks = entries.filter(([classification]) => classification === 'breaking');
    const rules = breaks.map(([, , oldPointer, newPointer]) => rule((newPointer ?? oldPointer)!));
    expect(reviewWireChanges(changes, rules)).toMatchObject({ failed: false, approvedBreaking: breaks.length });
  },
);

it('keeps the entries of a move inside a member that is a change itself', async () => {
  // The schema moves into allOf, and that move is no change. Inside the
  // member, the union with a new null branch is a change.
  const old = await load({ owner: owner() });
  const next = await load({ owner: { allOf: [{ anyOf: [owner({ maxLength: 9 }), nil] }] } });
  expect(located(old, next)).toEqual([
    removed('additive', 'type', '/owner/type'),
    removed('additive', 'required', '/owner/required/0'),
    removed('additive', 'properties', '/owner/properties/id'),
    added('breaking', 'anyOf', '/owner/allOf/0/anyOf'),
  ]);
  // Two properties of the member move again. Only one of those moves is no change.
  const pair = (first: Schema, second: Schema) => ({ type: 'object', properties: { first, second } });
  const before = await load({ owner: pair(string, string) });
  const after = await load({
    owner: { allOf: [pair({ allOf: [id({ maxLength: 9 })] }, { anyOf: [id({ maxLength: 9 }), nil] })] },
  });
  const member = '/owner/allOf/0/properties';
  expect(located(before, after)).toEqual([
    added('breaking', 'maxLength', member + '/first/allOf/0/maxLength'),
    removed('additive', 'type', '/owner/properties/second/type'),
    added('breaking', 'anyOf', member + '/second/anyOf'),
  ]);
});

it('keeps the entry of a new member that takes no keyword of the declaration', async () => {
  const member: Entry = ['breaking', 'allOf', undefined, properties + '/tag/allOf/0'];
  const next = await load({ tag: { ...string, allOf: [{ maxLength: 9 }] } });
  expect(located(await load({ tag: string }), next)).toEqual([member]);
  // A description is no keyword of the wire. Its move does not change the entry.
  const described = await load({ tag: { ...string, description: 'A tag.' } });
  const moved = await load({ tag: { ...string, allOf: [{ description: 'A tag.', maxLength: 9 }] } });
  expect(located(described, moved)).toEqual([
    member,
    ['documentation', 'description', properties + '/tag/description', undefined],
  ]);
});

it('lists a member that changes beside a new member with the moved keywords', async () => {
  const old = await load({ owner: { allOf: [true], ...owner() } });
  const next = await load({ owner: { allOf: [{ maxProperties: 3 }, owner({ maxLength: 9 })] } });
  const first = properties + '/owner/allOf/0';
  const entries: Entry[] = [
    ['breaking', 'allOf', first, first],
    ['breaking', 'maxLength', undefined, properties + '/owner/allOf/1/properties/id/maxLength'],
  ];
  expect(located(old, next)).toEqual(entries);
  expect(located(next, old)).toEqual(mirror(entries));
});

it.each(Object.keys(sites) as Site[])('gives the %s the same verdict as before', async (site) => {
  // The verdict of the site comes from the comparison, not from the entries.
  const cases: [Schema, Schema][] = [
    [{ owner: owner() }, { owner: { allOf: [owner({ maxLength: 9 })] } }],
    [{ owner: owner({ maxLength: 9 }) }, { owner: { allOf: [owner({ maxLength: 20 })] } }],
    [{ nick: { type: ['string', 'null'] } }, { nick: { anyOf: [id({ maxLength: 9 }), nil] } }],
    [{ owner: owner() }, { owner: { allOf: [owner({ maxLength: 9 })], additionalProperties: false } }],
  ];
  for (const [before, after] of cases) {
    for (const [first, second] of [
      [before, after],
      [after, before],
    ]) {
      const old = await load(first, site);
      const next = await load(second, site);
      const verdict = diffWire(old, next).changes.map((change) => change.classification);
      expect(verdict).toHaveLength(1);
      const entries = diffWire(old, next, true).changes.map((change) => change.classification);
      // A break of the site has a breaking entry, and no other site has one.
      expect(entries.includes('breaking')).toBe(verdict[0] === 'breaking');
      expect(entries.length).toBeGreaterThan(0);
    }
  }
});

/**
 * Follow-up of #1083. A declaration has one place for a keyword. Two
 * branches of a new union give the old declaration two values, and two
 * schemas that move into one component give the new declaration two old
 * values. Each edit is then applied in the document that has its own
 * place for it.
 */

const strings = (...limits: number[]) => limits.map((maxLength) => id({ maxLength }));
const person = (limits: Schema = {}, more: Schema = {}) => ({
  type: 'object',
  properties: { id: id(limits) },
  ...more,
});
const wrap = { allOf: [ref('Person')] };
const shared = component + 'Person/properties/id/maxLength';
const use = (name: string, root = properties) => `${root}/${name}/properties/id/maxLength`;

it.each(Object.keys(sites) as Site[])('lists the limit of each branch of a new union of a %s', async (site) => {
  const { root, sender } = sites[site];
  const old = await load({ code: string }, site);
  for (const limits of [
    [5, 9],
    [9, 5],
  ]) {
    const next = await load({ code: { anyOf: strings(...limits) } }, site);
    const entries: Entry[] = [0, 1].map((i) => [
      sender ? 'breaking' : 'additive',
      'maxLength',
      undefined,
      `${root}/properties/code/anyOf/${i}/maxLength`,
    ]);
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(mirror(entries));
    // Each limit is a break of its own, so each one needs its rule.
    const [before, after] = sender ? [old, next] : [next, old];
    const changes = diffWire(before, after, true).changes;
    const rules = entries.map(([, , , pointer]) => rule(pointer!, site));
    expect(reviewWireChanges(changes, rules)).toMatchObject({ failed: false, approvedBreaking: 2 });
    expect(reviewWireChanges(changes, rules.slice(1))).toMatchObject({ failed: true, approvedBreaking: 1 });
  }
});

const code = '/code';
const branches: [name: string, before: Schema, after: Schema, entries: Entry[]][] = [
  [
    'three branches',
    { code: string },
    { code: { anyOf: strings(5, 9, 7) } },
    [0, 1, 2].map((i) => ['breaking', 'maxLength', undefined, `${code}/anyOf/${i}/maxLength`]),
  ],
  [
    'a limit of the declaration and a null branch',
    { code: { type: ['string', 'null'], maxLength: 20 } },
    { code: { anyOf: [...strings(5, 9), nil] } },
    [0, 1].map((i) => ['breaking', 'maxLength', code + '/maxLength', `${code}/anyOf/${i}/maxLength`]),
  ],
  [
    'a branch that is an allOf list',
    { code: string },
    { code: { anyOf: [{ allOf: strings(5) }, ...strings(9)] } },
    [
      ['breaking', 'maxLength', undefined, code + '/anyOf/0/allOf/0/maxLength'],
      ['breaking', 'maxLength', undefined, code + '/anyOf/1/maxLength'],
    ],
  ],
  [
    'a union one level deeper',
    { pet: { type: 'object', properties: { code: string } } },
    { pet: { type: 'object', properties: { code: { anyOf: strings(5, 9) } } } },
    [0, 1].map((i) => ['breaking', 'maxLength', undefined, `/pet/properties/code/anyOf/${i}/maxLength`]),
  ],
  [
    'the items of an array',
    { codes: { type: 'array', items: string } },
    { codes: { type: 'array', items: { anyOf: strings(5, 9) } } },
    [0, 1].map((i) => ['breaking', 'maxLength', undefined, `/codes/items/anyOf/${i}/maxLength`]),
  ],
  [
    // The usual form of a real document: the variants of an object.
    'two variants with their own constant',
    { pet: { type: 'object', required: ['kind'], properties: { kind: string } } },
    {
      pet: {
        anyOf: ['cat', 'dog'].map((kind) => ({
          type: 'object',
          required: ['kind'],
          properties: { kind: id({ enum: [kind] }) },
        })),
      },
    },
    [0, 1].map((i) => ['breaking', 'enum', undefined, `/pet/anyOf/${i}/properties/kind/enum`]),
  ],
  [
    'two variants that require their own property',
    { pet: { type: 'object', properties: { cat: string, dog: string } } },
    {
      pet: {
        anyOf: ['cat', 'dog'].map((name) => ({
          type: 'object',
          required: [name],
          properties: { cat: string, dog: string },
        })),
      },
    },
    [0, 1].map((i) => ['breaking', 'required', undefined, `/pet/anyOf/${i}/required/0`]),
  ],
  [
    // The limit 9 is the only one with an effect, and the longer `other` breaks a sender.
    'limits in the two directions beside a break',
    { code: id({ maxLength: 7 }), other: string },
    { code: { anyOf: strings(9, 5) }, other: id({ maxLength: 3 }) },
    [
      ['additive', 'maxLength', code + '/maxLength', code + '/anyOf/0/maxLength'],
      ['breaking', 'maxLength', undefined, '/other/maxLength'],
    ],
  ],
  [
    'limits in the two directions beside a break, in the other order',
    { code: id({ maxLength: 7 }), other: string },
    { code: { anyOf: strings(5, 9) }, other: id({ maxLength: 3 }) },
    [
      ['additive', 'maxLength', code + '/maxLength', code + '/anyOf/1/maxLength'],
      ['breaking', 'maxLength', undefined, '/other/maxLength'],
    ],
  ],
  [
    'an additive edit beside the two limits',
    { code: string, other: id({ maxLength: 3 }) },
    { code: { anyOf: strings(9, 5) }, other: id({ maxLength: 9 }) },
    [
      ['breaking', 'maxLength', undefined, code + '/anyOf/0/maxLength'],
      ['breaking', 'maxLength', undefined, code + '/anyOf/1/maxLength'],
      ['additive', 'maxLength', '/other/maxLength', '/other/maxLength'],
    ],
  ],
];

it.each(branches)('lists the edit of each branch of a new union: %s', async (_, before, after, expected) => {
  for (const openapi of versions) {
    // OpenAPI 3.0.3 has no type list.
    if (openapi === '3.0.3' && JSON.stringify(before).includes('["string","null"]')) continue;
    const old = await load(before, 'request', openapi);
    const next = await load(after, 'request', openapi);
    const entries = expected.map(([classification, keyword, oldPointer, newPointer]): Entry => [
      classification,
      keyword,
      oldPointer && properties + oldPointer,
      newPointer && properties + newPointer,
    ]);
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(mirror(entries));
    // One rule for each break approves the change. The old pointer tells
    // two entries with one new pointer apart.
    for (const [from, to, list] of [
      [old, next, entries],
      [next, old, mirror(entries)],
    ] as const) {
      const breaks = list.filter(([classification]) => classification === 'breaking');
      const rules = breaks.map(([, , oldPointer, newPointer]) => ({
        ...rule((newPointer ?? oldPointer)!),
        oldPointer: oldPointer ?? null,
      }));
      expect(reviewWireChanges(diffWire(from, to, true).changes, rules)).toMatchObject({
        failed: false,
        approvedBreaking: breaks.length,
      });
    }
  }
});

it('lists only the limits with an effect when a receiver gets a wider union', async () => {
  // A response: the limits 9 and 8 permit more than 7. The limit 5 has no effect beside them.
  const old = await load({ code: id({ maxLength: 7 }) }, 'response');
  const from = sites.response.root + '/properties/code';
  for (const limits of [
    [5, 9, 8],
    [9, 5, 8],
    [8, 9, 5],
  ]) {
    const next = await load({ code: { anyOf: strings(...limits) } }, 'response');
    const entries = limits.flatMap((limit, i): Entry[] =>
      limit > 7 ? [['breaking', 'maxLength', from + '/maxLength', `${from}/anyOf/${i}/maxLength`]] : [],
    );
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(mirror(entries));
  }
});

it('judges a rewrite beside the two limits the same in each order of the branches', async () => {
  // The new spelling of `status` is no change beside the limits.
  const old = await load({ tag: id({ maxLength: 7 }), status: id({ enum: ['sold'] }) });
  for (const limits of [
    [5, 9],
    [9, 5],
  ]) {
    const next = await load({ tag: { anyOf: strings(...limits) }, status: id({ const: 'sold' }) });
    const wider = `${properties}/tag/anyOf/${limits.indexOf(9)}/maxLength`;
    expect(located(old, next)).toEqual([['additive', 'maxLength', properties + '/tag/maxLength', wider]]);
    expect(located(next, old)).toEqual([['breaking', 'maxLength', wider, properties + '/tag/maxLength']]);
  }
});

it('lists the limit of each branch that is a reference, in each order', async () => {
  const schemas = { Short: id({ maxLength: 5 }), Long: id({ maxLength: 9 }) };
  for (const names of [
    ['Short', 'Long'],
    ['Long', 'Short'],
  ]) {
    // The branches of a union.
    const old = await load({ code: string });
    const next = await load({ code: { anyOf: names.map(ref) } }, 'request', '3.1.0', schemas);
    const entries = names.map((name): Entry => ['breaking', 'maxLength', undefined, `${component}${name}/maxLength`]);
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(mirror(entries));
    // The members of an allOf list: the two limits apply together.
    const limited = await load({ code: id({ maxLength: 7 }) });
    const members = await load({ code: { allOf: names.map(ref) } }, 'request', '3.1.0', schemas);
    expect(located(limited, members)).toEqual(
      names.map((name) => [
        name === 'Short' ? 'breaking' : 'additive',
        'maxLength',
        properties + '/code/maxLength',
        `${component}${name}/maxLength`,
      ]),
    );
  }
});

it.each([
  [
    'a union with one more type',
    { nick: { type: ['string', 'null'] } },
    { nick: { anyOf: [...strings(5, 9), nil, { type: 'integer' }] } },
    [removed('additive', 'type', '/nick/type'), added('breaking', 'anyOf', '/nick/anyOf')],
    [removed('additive', 'anyOf', '/nick/anyOf'), added('breaking', 'type', '/nick/type')],
  ],
  [
    'a union with a new null branch',
    { nick: string },
    { nick: { anyOf: [...strings(5, 9), nil] } },
    [removed('additive', 'type', '/nick/type'), added('breaking', 'anyOf', '/nick/anyOf')],
    [removed('additive', 'anyOf', '/nick/anyOf'), added('breaking', 'type', '/nick/type')],
  ],
  [
    'a union without one type of the list',
    { nick: { type: ['string', 'null'], maxLength: 3 } },
    { nick: { anyOf: strings(5, 9) } },
    [
      removed('additive', 'type', '/nick/type'),
      removed('additive', 'maxLength', '/nick/maxLength'),
      added('breaking', 'anyOf', '/nick/anyOf'),
    ],
    [
      removed('additive', 'anyOf', '/nick/anyOf'),
      added('breaking', 'type', '/nick/type'),
      added('breaking', 'maxLength', '/nick/maxLength'),
    ],
  ],
  [
    // A value that the two branches accept is no value of `oneOf`.
    'a oneOf list with branches that accept the same values',
    { nick: id({ maxLength: 3 }) },
    { nick: { oneOf: strings(5, 9) } },
    [
      removed('additive', 'type', '/nick/type'),
      removed('additive', 'maxLength', '/nick/maxLength'),
      added('breaking', 'oneOf', '/nick/oneOf'),
    ],
    [
      removed('additive', 'oneOf', '/nick/oneOf'),
      added('breaking', 'type', '/nick/type'),
      added('breaking', 'maxLength', '/nick/maxLength'),
    ],
  ],
] as [string, Schema, Schema, Entry[], Entry[]][])(
  'keeps the entries of a union that changes the values beside two limits: %s',
  async (_, before, after, entries, back) => {
    const old = await load(before);
    const next = await load(after);
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(back);
    // No limit has an entry of its own, so its rule approves nothing.
    const changes = diffWire(old, next, true).changes;
    const list = Object.keys(after.nick as Schema)[0];
    expect(reviewWireChanges(changes, [rule(`${properties}/nick/${list}/0/maxLength`)])).toMatchObject({
      failed: true,
      approvedBreaking: 0,
    });
  },
);

it('lists the removal of nullable beside the limits of a new union (OpenAPI 3.0.3)', async () => {
  // `nullable` is a keyword of its own, so its removal is the break. The
  // wider limits are additive, as they are when the union does not move.
  const next = await load({ code: { anyOf: strings(5, 9) } }, 'request', '3.0.3');
  const gone: Entry = ['breaking', 'nullable', properties + '/code/nullable', undefined];
  const limit = (i: number, from = '/code/maxLength'): Entry => [
    'additive',
    'maxLength',
    properties + from,
    `${properties}/code/anyOf/${i}/maxLength`,
  ];
  const plain = await load({ code: id({ nullable: true, maxLength: 3 }) }, 'request', '3.0.3');
  expect(located(plain, next)).toEqual([limit(0), limit(1), gone]);
  expect(located(next, plain)).toEqual(mirror([limit(0), limit(1), gone]));
  const union = await load({ code: { anyOf: strings(3, 3), nullable: true } }, 'request', '3.0.3');
  expect(located(union, next)).toEqual([
    limit(0, '/code/anyOf/0/maxLength'),
    limit(1, '/code/anyOf/1/maxLength'),
    gone,
  ]);
});

it.each(versions)('lists each schema that moves into one shared component (OpenAPI %s)', async (openapi) => {
  const schemas = { Person: person({ maxLength: 9 }) };
  for (const [first, second] of [
    [12, 15],
    [15, 12],
  ]) {
    const old = await load(
      { owner: person({ maxLength: first }), keeper: person({ maxLength: second }) },
      'request',
      openapi,
    );
    const entries: Entry[] = ['owner', 'keeper'].map((name) => ['breaking', 'maxLength', use(name), shared]);
    // The reference is in a list, or it takes the place of the schema.
    for (const moved of [wrap, { anyOf: [ref('Person')] }, { oneOf: [ref('Person')] }, ref('Person')]) {
      const next = await load({ owner: moved, keeper: moved }, 'request', openapi, schemas);
      expect(located(old, next)).toEqual(entries);
      expect(located(next, old)).toEqual(mirror(entries));
      // The entries have one new pointer. A rule names the old pointer.
      const changes = diffWire(old, next, true).changes;
      const rules = entries.map(([, , oldPointer]) => ({ ...rule(shared), oldPointer }));
      expect(reviewWireChanges(changes, rules)).toMatchObject({ failed: false, approvedBreaking: 2 });
      expect(reviewWireChanges(changes, [rule(shared)])).toMatchObject({ failed: true, approvedBreaking: 0 });
    }
  }
});

it.each(['request', 'response', 'webhook', 'content parameter'] as Site[])(
  'lists each schema of a %s that moves into one shared component',
  async (site) => {
    const { root, sender } = sites[site];
    const old = await load({ owner: person({ maxLength: 12 }), keeper: person({ maxLength: 15 }) }, site);
    const next = await load({ owner: wrap, keeper: wrap }, site, '3.1.0', { Person: person({ maxLength: 9 }) });
    const entries: Entry[] = ['owner', 'keeper'].map((name) => [
      sender ? 'breaking' : 'additive',
      'maxLength',
      use(name, root + '/properties'),
      shared,
    ]);
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(mirror(entries));
  },
);

it.each([
  ['the limit of the component', [9, 15], ['keeper']],
  ['a limit in each direction', [5, 15], ['owner', 'keeper']],
  ['three schemas', [5, 15, 12], ['owner', 'keeper', 'vet']],
  ['three schemas in the other order', [5, 12, 15], ['owner', 'keeper', 'vet']],
] as [string, number[], string[]][])(
  'judges each schema that moves into one shared component alone: %s',
  async (_, limits, edited) => {
    const names = ['owner', 'keeper', 'vet'].slice(0, limits.length);
    const old = await load(Object.fromEntries(names.map((name, i) => [name, person({ maxLength: limits[i] })])));
    const entries = edited.map((name): Entry => [
      limits[names.indexOf(name)] > 9 ? 'breaking' : 'additive',
      'maxLength',
      use(name),
      shared,
    ]);
    // A reference in a list and a reference alone give the same entries.
    for (const moved of [wrap, ref('Person')]) {
      const next = await load(Object.fromEntries(names.map((name) => [name, moved])), 'request', '3.1.0', {
        Person: person({ maxLength: 9 }),
      });
      expect(located(old, next)).toEqual(entries);
      expect(located(next, old)).toEqual(mirror(entries));
    }
  },
);

it('lists a rule of the shared component once, and the limit of each schema', async () => {
  // The limits get wider, and the component requires `id`.
  const old = await load({ owner: person({ maxLength: 5 }), keeper: person({ maxLength: 7 }) });
  const entries: Entry[] = [
    ['additive', 'maxLength', use('owner'), shared],
    ['breaking', 'required', undefined, component + 'Person/required/0'],
    ['additive', 'maxLength', use('keeper'), shared],
  ];
  for (const moved of [wrap, ref('Person')]) {
    const next = await load({ owner: moved, keeper: moved }, 'request', '3.1.0', {
      Person: person({ maxLength: 9 }, { required: ['id'] }),
    });
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(mirror(entries));
    const changes = diffWire(old, next, true).changes;
    expect(reviewWireChanges(changes, [rule(component + 'Person/required/0')])).toMatchObject({
      failed: false,
      approvedBreaking: 1,
    });
  }
  // Each schema has its own list of required names.
  const fields = { id: string, name: string };
  const before = await load({
    owner: { type: 'object', required: ['id'], properties: fields },
    keeper: { type: 'object', properties: fields },
  });
  const after = await load({ owner: wrap, keeper: wrap }, 'request', '3.1.0', {
    Person: { type: 'object', required: ['id', 'name'], properties: fields },
  });
  const names: Entry[] = [
    ['breaking', 'required', undefined, component + 'Person/required/1'],
    ['breaking', 'required', undefined, component + 'Person/required/0'],
  ];
  expect(located(before, after)).toEqual(names);
  expect(located(after, before)).toEqual(mirror(names));
});

it('reads a shared component behind its references', async () => {
  const entries: Entry[] = [
    ['breaking', 'maxLength', component + 'Id/maxLength', shared],
    ['breaking', 'maxLength', use('keeper'), shared],
  ];
  // The `id` of one schema is a reference in the old document.
  const old = await load(
    { owner: { type: 'object', properties: { id: ref('Id') } }, keeper: person({ maxLength: 15 }) },
    'request',
    '3.1.0',
    { Id: id({ maxLength: 12 }) },
  );
  const next = await load({ owner: wrap, keeper: wrap }, 'request', '3.1.0', {
    Id: id({ maxLength: 12 }),
    Person: person({ maxLength: 9 }),
  });
  expect(located(old, next)).toEqual(entries);
  expect(located(next, old)).toEqual(mirror(entries));
  // The two schemas are in a component, and the shared component is behind an alias.
  const pet = (owner: Schema, keeper: Schema) => ({ type: 'object', properties: { owner, keeper } });
  const inner = component + 'Pet/properties';
  const before = await load({ pet: ref('Pet') }, 'request', '3.1.0', {
    Pet: pet(person({ maxLength: 12 }), person({ maxLength: 15 })),
  });
  const after = await load({ pet: ref('Pet') }, 'request', '3.1.0', {
    Pet: pet({ allOf: [ref('Alias')] }, wrap),
    Alias: ref('Person'),
    Person: person({ maxLength: 9 }),
  });
  const nested: Entry[] = ['owner', 'keeper'].map((name) => ['breaking', 'maxLength', use(name, inner), shared]);
  expect(located(before, after)).toEqual(nested);
  expect(located(after, before)).toEqual(mirror(nested));
});

it('ends for a recursive component that two schemas move into', async () => {
  const node = (maxLength: number) => ({ type: 'object', properties: { id: id({ maxLength }), next: ref('Node') } });
  const inside = component + 'Node/properties/id/maxLength';
  const old = await load({ a: node(12), b: node(15) }, 'request', '3.1.0', { Node: node(20) });
  const next = await load({ a: { allOf: [ref('Node')] }, b: { anyOf: [ref('Node')] } }, 'request', '3.1.0', {
    Node: node(9),
  });
  const entries: Entry[] = [
    ['breaking', 'maxLength', use('a'), inside],
    ['breaking', 'maxLength', inside, inside],
    ['breaking', 'maxLength', use('b'), inside],
  ];
  expect(located(old, next)).toEqual(entries);
  expect(located(next, old)).toEqual(mirror(entries));
  // The component itself becomes a union with two limits.
  const union = await load({ a: ref('Node') }, 'request', '3.1.0', { Node: { anyOf: [node(5), node(9)] } });
  const plain = await load({ a: ref('Node') }, 'request', '3.1.0', { Node: node(20) });
  const branches: Entry[] = [0, 1].map((i) => [
    'breaking',
    'maxLength',
    inside,
    `${component}Node/anyOf/${i}/properties/id/maxLength`,
  ]);
  expect(located(plain, union)).toEqual(branches);
  expect(located(union, plain)).toEqual(mirror(branches));
});

it('keeps the entries of a move when a second rule is beside the shared component', async () => {
  // `additionalProperties` does not read the properties of an allOf member.
  const old = await load({ owner: person({ maxLength: 5 }), keeper: person({ maxLength: 7 }) });
  const next = await load({ owner: wrap, keeper: { ...wrap, additionalProperties: false } }, 'request', '3.1.0', {
    Person: person({ maxLength: 9 }),
  });
  expect(located(old, next)).toEqual([
    ['additive', 'maxLength', use('owner'), shared],
    removed('additive', 'type', '/keeper/type'),
    removed('breaking', 'properties', '/keeper/properties/id'),
    added('breaking', 'allOf', '/keeper/allOf/0'),
    added('breaking', 'additionalProperties', '/keeper/additionalProperties'),
  ]);
  expect(located(next, old)).toEqual([
    ['breaking', 'maxLength', shared, use('owner')],
    removed('breaking', 'allOf', '/keeper/allOf/0'),
    removed('additive', 'additionalProperties', '/keeper/additionalProperties'),
    added('breaking', 'type', '/keeper/type'),
    added('breaking', 'properties', '/keeper/properties/id'),
  ]);
});

it('keeps the move of two schemas into a component that is a union with two limits', async () => {
  // The old documents and the new document have no place for each value:
  // two branches give the limit, and two schemas pair with each branch.
  const old = await load({ a: id({ maxLength: 12 }), b: id({ maxLength: 15 }) });
  const next = await load({ a: { allOf: [ref('Code')] }, b: { allOf: [ref('Code')] } }, 'request', '3.1.0', {
    Code: { anyOf: strings(5, 9) },
  });
  expect(located(old, next)).toEqual([
    removed('additive', 'type', '/a/type'),
    removed('additive', 'maxLength', '/a/maxLength'),
    ['breaking', 'anyOf', undefined, component + 'Code/anyOf'],
    removed('additive', 'type', '/b/type'),
    removed('additive', 'maxLength', '/b/maxLength'),
  ]);
});

it('lists the two limits and the two schemas of one site', async () => {
  const old = await load({ code: string, owner: person({ maxLength: 12 }), keeper: person({ maxLength: 15 }) });
  const next = await load({ code: { anyOf: strings(5, 9) }, owner: wrap, keeper: wrap }, 'request', '3.1.0', {
    Person: person({ maxLength: 9 }),
  });
  const entries: Entry[] = [
    ['breaking', 'maxLength', undefined, properties + '/code/anyOf/0/maxLength'],
    ['breaking', 'maxLength', undefined, properties + '/code/anyOf/1/maxLength'],
    ['breaking', 'maxLength', use('owner'), shared],
    ['breaking', 'maxLength', use('keeper'), shared],
  ];
  expect(located(old, next)).toEqual(entries);
  expect(located(next, old)).toEqual(mirror(entries));
});

/** The branches of a union divide the values of an `enum`. */
const word = { type: 'string', const: 'a' };
const number = { type: 'integer', const: 1 };
const edited = { ...word, maxLength: 0 };
const values = { type: ['string', 'integer'], enum: ['a', 1] };

it.each([
  ['two constants', values, [edited, number], 0],
  ['two constants in the other order', values, [number, edited], 1],
  ['no type at the declaration', { enum: ['a', 1] }, [edited, number], 0],
  ['a branch for null', { type: ['string', 'null'], enum: ['a', null] }, [edited, nil], 0],
  ['a constant for null', { type: ['string', 'null'], enum: ['a', null] }, [edited, { const: null }], 0],
] as [string, Schema, Schema[], number][])(
  'lists the limit of a branch that takes a value of an enum: %s',
  async (_, before, members, index) => {
    const old = await load({ nick: before });
    for (const keyword of ['anyOf', 'oneOf']) {
      const next = await load({ nick: { [keyword]: members } });
      const limit = `${properties}/nick/${keyword}/${index}/maxLength`;
      const changes = diffWire(old, next, true).changes;
      expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
      expect(reviewWireChanges(changes, [rule(limit)])).toMatchObject({ failed: false, approvedBreaking: 1 });
      expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
    }
    // The division alone is no change.
    const moved = members.map((member) => (member === edited ? word : member));
    expect(located(old, await load({ nick: { anyOf: moved } }))).toEqual([]);
  },
);

it('lists the limit of a branch that takes a value of an enum (OpenAPI 3.0.3)', async () => {
  const old = await load({ nick: { enum: ['a', 1] } }, 'request', '3.0.3');
  const members = [
    { type: 'string', enum: ['a'], maxLength: 0 },
    { type: 'integer', enum: [1] },
  ];
  const next = await load({ nick: { anyOf: members } }, 'request', '3.0.3');
  const limit = properties + '/nick/anyOf/0/maxLength';
  expect(located(old, next)).toEqual([['breaking', 'maxLength', undefined, limit]]);
  expect(located(next, old)).toEqual([['additive', 'maxLength', limit, undefined]]);
});

it.each(['response', 'webhook', 'content parameter'] as Site[])(
  'lists the limit of a branch that takes a value of an enum of a %s',
  async (site) => {
    const { root, sender } = sites[site];
    const old = await load({ nick: values }, site);
    const next = await load({ nick: { anyOf: [edited, number] } }, site);
    const limit = root + '/properties/nick/anyOf/0/maxLength';
    const entries: Entry[] = [[sender ? 'breaking' : 'additive', 'maxLength', undefined, limit]];
    expect(located(old, next)).toEqual(entries);
    expect(located(next, old)).toEqual(mirror(entries));
  },
);

it.each([
  [
    'a value that no branch takes',
    { enum: ['a', 1, true] },
    [{ ...word, maxLength: 5 }, number],
    [removed('additive', 'enum', '/nick/enum'), added('breaking', 'anyOf', '/nick/anyOf')],
  ],
  [
    'a branch with a value of its own',
    { enum: ['a', 1] },
    [word, { type: 'integer', const: 2 }],
    [removed('additive', 'enum', '/nick/enum'), added('breaking', 'anyOf', '/nick/anyOf')],
  ],
  [
    // The two branches take the same part of the values.
    'two branches with the same value',
    id({ enum: ['a', 'b'] }),
    [id({ enum: ['a'] }), id({ enum: ['a'] })],
    [removed('additive', 'enum', '/nick/enum'), added('breaking', 'anyOf', '/nick/anyOf')],
  ],
] as [string, Schema, Schema[], Entry[]][])(
  'keeps the entries of a union that does not take each value of an enum: %s',
  async (_, before, members, entries) => {
    const old = await load({ nick: before });
    const next = await load({ nick: { anyOf: members } });
    expect(located(old, next)).toEqual(entries);
    expect(diffWire(old, next).changes.map((change) => change.classification)).toEqual(['breaking']);
  },
);

it('lists the values of the one branch of a union as an edit of that branch', async () => {
  // One branch divides nothing: it is the declaration.
  const old = await load({ nick: id({ enum: ['a', 'b'] }) });
  const narrower = await load({ nick: { anyOf: [id({ enum: ['a'] })] } });
  expect(located(old, narrower)).toEqual([
    ['breaking', 'enum', properties + '/nick/enum', properties + '/nick/anyOf/0/enum'],
  ]);
  const constant = await load({ nick: { anyOf: [id({ const: 'a' })] } });
  expect(located(old, constant)).toEqual([
    ['breaking', 'const', undefined, properties + '/nick/anyOf/0/const'],
    ['additive', 'enum', properties + '/nick/enum', undefined],
  ]);
});

it('gives a report for each kind of member and of value in a new union', async () => {
  const old = await load({ n: string }, 'request', '3.1.0', { Self: { anyOf: [ref('Self'), string] } });
  for (const member of [
    true,
    false,
    {},
    ref('Self'),
    { const: null },
    { enum: [] },
    { enum: [[], {}] },
    { const: {} },
  ]) {
    const next = await load({ n: { anyOf: [member, ...strings(5, 9)] } }, 'request', '3.1.0', {
      Self: { anyOf: [ref('Self'), string] },
    });
    for (const [from, to] of [
      [old, next],
      [next, old],
    ]) {
      const verdict = diffWire(from, to).changes.map((change) => change.classification);
      const entries = diffWire(from, to, true).changes.map((change) => change.classification);
      expect(entries.includes('breaking')).toBe(verdict.includes('breaking'));
      expect(entries.length > 0).toBe(verdict.length > 0);
    }
  }
});

/**
 * Follow-up of #1083. A move that is a change stays at its declaration, with
 * the edits inside its members. An edit in a component that a reference of
 * the moved schema names is no part of the move: the component did not
 * move. The edits of a move that stays are one change.
 */

const holder = { type: 'object', properties: { pet: ref('Pet') } };
const pet = (limits: Schema = {}) => ({ type: 'object', properties: { name: id(limits) } });
const plain = { type: 'object', properties: { id: string } };
const nameLimit = component + 'Pet/properties/name/maxLength';
/** The entries of a schema that moves into a union with one more branch, and back. */
const intoUnion = (root: string, classes: string[], field = 'pet', list = 'anyOf'): Entry[] => [
  [classes[0], 'type', root + '/owner/type', undefined],
  [classes[1], 'properties', `${root}/owner/properties/${field}`, undefined],
  [classes[2], list, undefined, `${root}/owner/${list}`],
];
const outOfUnion = (root: string, classes: string[], field = 'pet', list = 'anyOf'): Entry[] => [
  [classes[0], list, `${root}/owner/${list}`, undefined],
  [classes[1], 'type', undefined, root + '/owner/type'],
  [classes[2], 'properties', undefined, `${root}/owner/properties/${field}`],
];
const additive = ['additive', 'additive', 'additive'];

it.each(Object.keys(sites) as Site[])(
  'lists the edit of a component behind a move that is a change of a %s',
  async (site) => {
    const { root, sender } = sites[site];
    const fields = root + '/properties';
    const old = await load({ owner: holder }, site, '3.1.0', { Pet: pet() });
    const next = await load({ owner: { anyOf: [holder, string] } }, site, '3.1.0', { Pet: pet({ maxLength: 9 }) });
    // A new branch is additive for a sender and a break for a receiver. A
    // new limit is a break for a sender and additive for a receiver.
    expect(located(old, next)).toEqual(
      sender
        ? [...intoUnion(fields, additive), ['breaking', 'maxLength', undefined, nameLimit]]
        : [...intoUnion(fields, ['breaking', 'breaking', 'additive']), ['additive', 'maxLength', undefined, nameLimit]],
    );
    expect(located(next, old)).toEqual(
      sender
        ? [...outOfUnion(fields, ['additive', 'breaking', 'breaking']), ['additive', 'maxLength', nameLimit, undefined]]
        : [...outOfUnion(fields, additive), ['breaking', 'maxLength', nameLimit, undefined]],
    );
    // The limit is the only break in one direction, so its rule approves the site.
    const [before, after] = sender ? [old, next] : [next, old];
    expect(reviewWireChanges(diffWire(before, after, true).changes, [rule(nameLimit, site)])).toMatchObject({
      failed: false,
      approvedBreaking: 1,
    });
    // The move alone and the edit alone give the same entries.
    const moved = await load({ owner: { anyOf: [holder, string] } }, site, '3.1.0', { Pet: pet() });
    expect(located(old, moved)).toEqual(intoUnion(fields, sender ? additive : ['breaking', 'breaking', 'additive']));
    const edited = await load({ owner: holder }, site, '3.1.0', { Pet: pet({ maxLength: 9 }) });
    expect(located(old, edited)).toEqual([[sender ? 'breaking' : 'additive', 'maxLength', undefined, nameLimit]]);
  },
);

const behindMove: [name: string, before: Schema, after: Schema, was: Schema, now: Schema, entries: Entry[]][] = [
  [
    'a oneOf list',
    { owner: holder },
    { owner: { oneOf: [holder, string] } },
    { Pet: pet() },
    { Pet: pet({ maxLength: 9 }) },
    [...intoUnion(properties, additive, 'pet', 'oneOf'), ['breaking', 'maxLength', undefined, nameLimit]],
  ],
  [
    'a null branch',
    { owner: holder },
    { owner: { anyOf: [holder, nil] } },
    { Pet: pet() },
    { Pet: pet({ maxLength: 9 }) },
    [...intoUnion(properties, additive), ['breaking', 'maxLength', undefined, nameLimit]],
  ],
  [
    'a component behind two references',
    { owner: holder },
    { owner: { anyOf: [holder, string] } },
    { Pet: { type: 'object', properties: { tag: ref('Tag') } }, Tag: string },
    { Pet: { type: 'object', properties: { tag: ref('Tag') } }, Tag: id({ maxLength: 9 }) },
    [...intoUnion(properties, additive), ['breaking', 'maxLength', undefined, component + 'Tag/maxLength']],
  ],
  [
    'a recursive component',
    { owner: { type: 'object', properties: { pet: ref('Node') } } },
    { owner: { anyOf: [{ type: 'object', properties: { pet: ref('Node') } }, string] } },
    { Node: { type: 'object', properties: { name: string, next: ref('Node') } } },
    { Node: { type: 'object', properties: { name: id({ maxLength: 9 }), next: ref('Node') } } },
    [
      ...intoUnion(properties, additive),
      ['breaking', 'maxLength', undefined, component + 'Node/properties/name/maxLength'],
    ],
  ],
  [
    // The component moves into allOf, and that move is no change.
    'a component that moves too',
    { owner: holder },
    { owner: { anyOf: [holder, string] } },
    { Pet: pet() },
    { Pet: { allOf: [pet({ maxLength: 9 })] } },
    [
      ...intoUnion(properties, additive),
      ['breaking', 'maxLength', undefined, component + 'Pet/allOf/0/properties/name/maxLength'],
    ],
  ],
  [
    'a second move inside the member',
    { owner: { type: 'object', properties: { inner: holder } } },
    { owner: { anyOf: [{ type: 'object', properties: { inner: { allOf: [holder] } } }, string] } },
    { Pet: pet() },
    { Pet: pet({ maxLength: 9 }) },
    [...intoUnion(properties, additive, 'inner'), ['breaking', 'maxLength', undefined, nameLimit]],
  ],
  [
    'two moves that are a change',
    { owner: holder, keeper: holder },
    { owner: { anyOf: [holder, string] }, keeper: { anyOf: [holder, { type: 'integer' }] } },
    { Pet: pet() },
    { Pet: pet({ maxLength: 9 }) },
    [
      ...intoUnion(properties, additive),
      ['breaking', 'maxLength', undefined, nameLimit],
      ...intoUnion(properties, additive).map(
        (entry) => entry.map((part) => part?.replace('/owner/', '/keeper/')) as Entry,
      ),
    ],
  ],
];

it.each(behindMove)(
  'lists the edit of a component behind a move that is a change: %s',
  async (_, before, after, was, now, entries) => {
    for (const openapi of versions) {
      // OpenAPI 3.0.3 has no type `null`.
      if (openapi === '3.0.3' && JSON.stringify(after).includes('"null"')) continue;
      const old = await load(before, 'request', openapi, was);
      const next = await load(after, 'request', openapi, now);
      const changes = diffWire(old, next, true).changes;
      expect(located(old, next)).toEqual(entries);
      // The rule for the limit approves the site: the move is additive.
      const limit = entries.find(([, keyword]) => keyword === 'maxLength')![3]!;
      expect(reviewWireChanges(changes, [rule(limit)])).toMatchObject({ failed: false, approvedBreaking: 1 });
      // The removal of the branch is the break in the other direction.
      const back = located(next, old);
      expect(back.filter(([classification]) => classification === 'breaking').map(([, keyword]) => keyword)).toEqual(
        entries.flatMap(([, keyword]) => (keyword === 'type' || keyword === 'properties' ? [keyword] : [])),
      );
      expect(back).toContainEqual(['additive', 'maxLength', limit, undefined]);
    }
  },
);

it('lists the edit of a component once behind two moves, in each order of the moves', async () => {
  // `owner` moves into a union with a new branch. `keeper` moves into
  // allOf, which is no change. The two reach one component.
  const schemas = { Pet: pet({ maxLength: 9 }) };
  const moves = { owner: { anyOf: [holder, string] }, keeper: { allOf: [holder] } };
  for (const names of [
    ['owner', 'keeper'],
    ['keeper', 'owner'],
  ] as const) {
    const old = await load(Object.fromEntries(names.map((name) => [name, holder])), 'request', '3.1.0', {
      Pet: pet(),
    });
    const next = await load(Object.fromEntries(names.map((name) => [name, moves[name]])), 'request', '3.1.0', schemas);
    const limit: Entry = ['breaking', 'maxLength', undefined, nameLimit];
    const union = intoUnion(properties, additive);
    expect(located(old, next)).toEqual(names[0] === 'owner' ? [...union, limit] : [limit, ...union]);
    expect(reviewWireChanges(diffWire(old, next, true).changes, [rule(nameLimit)])).toMatchObject({
      failed: false,
      approvedBreaking: 1,
    });
  }
});

it('lists the edit of a component behind a move that closes the object', async () => {
  // `additionalProperties` does not read the properties of an allOf member,
  // so the move is a break. The rule for the limit does not approve it.
  const old = await load({ owner: holder }, 'request', '3.1.0', { Pet: pet() });
  const closed = { owner: { allOf: [holder], additionalProperties: false } };
  const next = await load(closed, 'request', '3.1.0', { Pet: pet({ maxLength: 9 }) });
  const move: Entry[] = [
    removed('additive', 'type', '/owner/type'),
    removed('breaking', 'properties', '/owner/properties/pet'),
    added('breaking', 'allOf', '/owner/allOf/0'),
  ];
  const rest = added('breaking', 'additionalProperties', '/owner/additionalProperties');
  expect(located(old, next)).toEqual([...move, ['breaking', 'maxLength', undefined, nameLimit], rest]);
  expect(reviewWireChanges(diffWire(old, next, true).changes, [rule(nameLimit)])).toMatchObject({
    failed: true,
    approvedBreaking: 1,
  });
  // The move alone has the same entries.
  expect(located(old, await load(closed, 'request', '3.1.0', { Pet: pet() }))).toEqual([...move, rest]);
  // A wider limit of the component is an additive entry beside the move.
  const narrow = await load({ owner: holder }, 'request', '3.1.0', { Pet: pet({ maxLength: 5 }) });
  expect(located(narrow, next)).toEqual([...move, ['additive', 'maxLength', nameLimit, nameLimit], rest]);
});

it.each(Object.keys(sites) as Site[])(
  'judges the edits of a move that stays as one change beside a break of a %s',
  async (site) => {
    const { root, sender } = sites[site];
    const fields = root + '/properties';
    const limit = fields + '/other/maxLength';
    const old = await load({ owner: plain, other: string }, site);
    const next = await load({ owner: { anyOf: [plain, string] }, other: id({ maxLength: 3 }) }, site);
    // The new branch is no break for a sender. The removal of the branch
    // is no break for a receiver. The limit of `other` is the break.
    expect(located(old, next)).toEqual(
      sender
        ? [...intoUnion(fields, additive, 'id'), ['breaking', 'maxLength', undefined, limit]]
        : [
            ...intoUnion(fields, ['breaking', 'breaking', 'additive'], 'id'),
            ['additive', 'maxLength', undefined, limit],
          ],
    );
    expect(located(next, old)).toEqual(
      sender
        ? [
            ...outOfUnion(fields, ['additive', 'breaking', 'breaking'], 'id'),
            ['additive', 'maxLength', limit, undefined],
          ]
        : [...outOfUnion(fields, additive, 'id'), ['breaking', 'maxLength', limit, undefined]],
    );
    const [before, after] = sender ? [old, next] : [next, old];
    expect(reviewWireChanges(diffWire(before, after, true).changes, [rule(limit, site)])).toMatchObject({
      failed: false,
      approvedBreaking: 1,
    });
  },
);

it.each([
  [
    'a oneOf list',
    { owner: plain },
    { owner: { oneOf: [plain, string] } },
    intoUnion(properties, additive, 'id', 'oneOf'),
  ],
  [
    'a scalar with a null branch',
    { owner: string },
    { owner: { anyOf: [string, nil] } },
    [removed('additive', 'type', '/owner/type'), added('additive', 'anyOf', '/owner/anyOf')],
  ],
  [
    // The limit inside the member gets wider, so the move is additive.
    'a wider limit inside the member',
    { owner: { type: 'object', properties: { id: id({ maxLength: 3 }) } } },
    { owner: { anyOf: [{ type: 'object', properties: { id: id({ maxLength: 9 }) } }, string] } },
    intoUnion(properties, additive, 'id'),
  ],
] as [string, Schema, Schema, Entry[]][])(
  'judges the edits of a move that stays as one change beside a break: %s',
  async (_, before, after, entries) => {
    const limit = properties + '/other/maxLength';
    const old = await load({ ...before, other: string });
    const next = await load({ ...after, other: id({ maxLength: 3 }) });
    expect(located(old, next)).toEqual([...entries, ['breaking', 'maxLength', undefined, limit]]);
    expect(reviewWireChanges(diffWire(old, next, true).changes, [rule(limit)])).toMatchObject({
      failed: false,
      approvedBreaking: 1,
    });
  },
);

it.each([
  [
    'a branch that the new document removes',
    { owner: { anyOf: [plain, string] } },
    { owner: plain },
    outOfUnion(properties, ['additive', 'breaking', 'breaking'], 'id'),
  ],
  [
    // The limit is inside the member, so it has no entry of its own.
    'a new limit inside the member',
    { owner: plain },
    { owner: { anyOf: [{ type: 'object', properties: { id: id({ maxLength: 9 }) } }, string] } },
    intoUnion(properties, ['additive', 'additive', 'breaking'], 'id'),
  ],
  [
    'a closed allOf list',
    { owner: plain },
    { owner: { allOf: [plain], additionalProperties: false } },
    [
      removed('additive', 'type', '/owner/type'),
      removed('breaking', 'properties', '/owner/properties/id'),
      added('breaking', 'allOf', '/owner/allOf/0'),
      added('breaking', 'additionalProperties', '/owner/additionalProperties'),
    ],
  ],
] as [string, Schema, Schema, Entry[]][])(
  'keeps the breaking entries of a move that is the break beside a second break: %s',
  async (_, before, after, entries) => {
    const limit = properties + '/other/maxLength';
    const old = await load({ ...before, other: string });
    const next = await load({ ...after, other: id({ maxLength: 3 }) });
    expect(located(old, next)).toEqual([...entries, ['breaking', 'maxLength', undefined, limit]]);
    // The rule for the limit does not approve the move.
    expect(reviewWireChanges(diffWire(old, next, true).changes, [rule(limit)])).toMatchObject({
      failed: true,
      approvedBreaking: 1,
    });
    // The move alone has the same entries.
    expect(located(await load(before), await load(after))).toEqual(entries);
  },
);

it('keeps the verdict of each edit of a move that has no verdict together', async () => {
  // An open list of values becomes a closed list, and the limit goes. The
  // site reads that as a break. The edits of the move together are no
  // change with the limit, and no change without it. `enum` alone is the
  // break, and it stays the only breaking entry.
  const closed = id({ enum: ['available', 'sold'] });
  const old = await load({ status: { anyOf: [closed, string], maxLength: 5 } });
  const next = await load({ status: closed });
  expect(located(old, next)).toEqual([
    ['additive', 'maxLength', properties + '/status/maxLength', undefined],
    ['breaking', 'enum', undefined, properties + '/status/enum'],
  ]);
});

it('keeps an edit inside a move that is a change in the move', async () => {
  // The schema moves into a new component. The two documents do not have
  // that declaration at one pointer, so its limit is inside the move.
  const inline = await load({ owner: { type: 'object', properties: { name: string } } });
  const named = await load({ owner: { anyOf: [ref('Person'), string] } }, 'request', '3.1.0', {
    Person: pet({ maxLength: 9 }),
  });
  expect(located(inline, named)).toEqual(intoUnion(properties, ['additive', 'additive', 'breaking'], 'name'));
  // The component has a new name in the new document.
  const old = await load({ owner: holder }, 'request', '3.1.0', { Pet: pet() });
  const other = { type: 'object', properties: { pet: ref('Animal') } };
  const next = await load({ owner: { anyOf: [other, string] } }, 'request', '3.1.0', {
    Animal: pet({ maxLength: 9 }),
  });
  expect(located(old, next)).toEqual(intoUnion(properties, ['additive', 'breaking', 'breaking']));
});

it('judges two moves of one declaration that share an edit as one change', async () => {
  // OpenAPI 3.0: the `type` of the `allOf` member hides the `null` of the
  // flag. The `type` comes out of the union and out of the `allOf` member,
  // so the two moves share the new `type`. The two moves together are the
  // break: the schema accepts `null` without them. The union with the new
  // `type` is no break, but that part does not have the `type` to itself.
  // Thus the entry of the union stays breaking, as it is alone.
  const flagged = { anyOf: [string, { type: 'integer' }], nullable: true, allOf: [string] };
  const direct = { ...string, nullable: true };
  const response = sites.response.root + '/properties/note';
  expect(
    located(await load({ note: flagged }, 'response', '3.0.3'), await load({ note: direct }, 'response', '3.0.3')),
  ).toEqual([
    ['breaking', 'anyOf', response + '/anyOf', undefined],
    ['breaking', 'allOf', response + '/allOf/0', undefined],
    ['additive', 'type', undefined, response + '/type'],
  ]);
  // A request refuses `null` with the two lists.
  expect(
    located(await load({ note: direct }, 'request', '3.0.3'), await load({ note: flagged }, 'request', '3.0.3')),
  ).toEqual([
    ['additive', 'type', properties + '/note/type', undefined],
    ['breaking', 'anyOf', undefined, properties + '/note/anyOf'],
    ['breaking', 'allOf', undefined, properties + '/note/allOf/0'],
  ]);
});

it('judges the move of one union branch as one change beside a break of the list', async () => {
  const integer = { type: 'integer' };
  const boolean = { type: 'boolean' };
  const nested = { anyOf: [string, integer] };
  // The first branch was a union of two types and is now one type. That is
  // one change, and a receiver accepts it. The union alone goes away, and
  // the branch then permits each value. The new array member is the break.
  const response = sites.response.root + '/properties/label/anyOf';
  const members = [id({ maxLength: 9 }), integer, { type: 'array', items: string }, boolean];
  expect(
    located(
      await load({ label: { anyOf: [nested, boolean] } }, 'response'),
      await load({ label: { anyOf: members } }, 'response'),
    ),
  ).toEqual([
    ['additive', 'anyOf', response + '/0/anyOf', undefined],
    ['additive', 'type', undefined, response + '/0/type'],
    ['additive', 'maxLength', undefined, response + '/0/maxLength'],
    ['breaking', 'anyOf', response, response],
  ]);
  // The first slot of a tuple becomes a union that accepts more. The
  // second slot is the break.
  const slots = properties + '/pair/prefixItems';
  expect(
    located(
      await load({ pair: { type: 'array', prefixItems: [id({ maxLength: 9 }), integer, boolean] } }),
      await load({ pair: { type: 'array', prefixItems: [nested, boolean] } }),
    ),
  ).toEqual([
    ['additive', 'type', slots + '/0/type', undefined],
    ['additive', 'maxLength', slots + '/0/maxLength', undefined],
    ['additive', 'anyOf', undefined, slots + '/0/anyOf'],
    ['breaking', 'type', slots + '/1/type', slots + '/1/type'],
    ['additive', 'prefixItems', slots, slots],
  ]);
  // Two branches change. The second branch becomes a union that accepts
  // more. The first branch alone loses `integer`, so its entries stay.
  const request = properties + '/label/anyOf';
  expect(
    located(
      await load({ label: { anyOf: [nested, boolean] } }),
      await load({ label: { anyOf: [id({ maxLength: 9 }), { anyOf: [integer, boolean] }] } }),
    ),
  ).toEqual([
    ['additive', 'anyOf', request + '/0/anyOf', undefined],
    ['breaking', 'type', undefined, request + '/0/type'],
    ['breaking', 'maxLength', undefined, request + '/0/maxLength'],
    ['additive', 'type', request + '/1/type', undefined],
    ['additive', 'anyOf', undefined, request + '/1/anyOf'],
  ]);
});
