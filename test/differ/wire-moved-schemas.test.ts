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
])('keeps the allOf entry beside a union branch with the same keyword (%i, %i)', async (member, branch) => {
  // The member and the branch are in two lists of one declaration, and
  // only the values of allOf members apply together. The union moves, and
  // the member keeps its entry, whichever limit is the stricter one.
  const old = await load({ tag: string });
  const next = await load({ tag: { allOf: [id({ maxLength: member })], anyOf: [id({ maxLength: branch })] } });
  expect(located(old, next)).toEqual([
    ['breaking', 'maxLength', undefined, properties + '/tag/anyOf/0/maxLength'],
    ['breaking', 'allOf', undefined, properties + '/tag/allOf/0'],
  ]);
});

it.each([
  [5, 9],
  [9, 5],
])('keeps the entries of a union when two branches give one keyword (%i, %i)', async (first, second) => {
  // Each branch has its own limit, and one value of the declaration cannot
  // stand for the two. The entries are the same in each order.
  const old = await load({ tag: string });
  const next = await load({ tag: { anyOf: [id({ maxLength: first }), id({ maxLength: second })] } });
  expect(located(old, next)).toEqual([
    ['additive', 'type', properties + '/tag/type', undefined],
    ['breaking', 'anyOf', undefined, properties + '/tag/anyOf'],
  ]);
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
