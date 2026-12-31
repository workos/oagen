import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

/**
 * Issue #1071: `Pet` dispatches to its `allOf` children. A new child has its
 * own entry, which is additive in a request. A reference to the child from
 * another edit of the same body must not change that entry.
 */

const string = { type: 'string' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const versions = ['3.0.3', '3.1.0'];
const sides = ['request', 'response'] as const;
const request = '/paths/~1pets/post/requestBody/content/application~1json/schema';
const response = '/paths/~1pets/post/responses/200/content/application~1json/schema';
const component = (name: string) => '/components/schemas/' + name;
const bird = component('Bird');
const wings = { wings: string };

type Fields = Record<string, unknown>;

interface Pets {
  openapi?: string;
  /** Where the body is. A webhook has it as its payload. */
  place?: 'request' | 'response' | 'webhook' | 'parameter';
  /** The key of the parent. */
  parent?: string;
  /** The properties of the parent beside `kind` and `name`. */
  pet?: Fields;
  /** Give the parent a mapping key for each child. */
  mapping?: boolean;
  /** The children beside `Cat`, each with its own properties. */
  children?: Record<string, Fields>;
  /** The properties of `Cat` beside `kind`. */
  cat?: Fields;
  /** The base of a child that does not extend the parent directly. */
  bases?: Record<string, string>;
  /** The properties of the body beside `pet`. */
  body?: Fields;
  /** Put the other properties of the body before `pet`. */
  first?: boolean;
  /** Declare the schema of the body as the component `Body`. */
  component?: boolean;
  schemas?: Fields;
  paths?: Fields;
}

async function pets(options: Pets = {}) {
  const { openapi = '3.1.0', place = 'request', parent = 'Pet', children = {}, bases = {}, body = {} } = options;
  const child = (name: string, fields: Fields = {}) => ({
    allOf: [
      ref(bases[name] ?? parent),
      {
        type: 'object',
        required: ['kind'],
        properties: { kind: { ...string, enum: [name.toLowerCase()] }, ...fields },
      },
    ],
  });
  const names = ['Cat', ...Object.keys(children)];
  const mapping = Object.fromEntries(names.map((name) => [name.toLowerCase(), ref(name).$ref]));
  const schemas = {
    [parent]: {
      type: 'object',
      required: ['kind', 'name'],
      properties: { kind: string, name: string, ...options.pet },
      discriminator: { propertyName: 'kind', ...(options.mapping && { mapping }) },
    },
    Cat: child('Cat', options.cat),
    ...Object.fromEntries(Object.entries(children).map(([name, fields]) => [name, child(name, fields)])),
    ...options.schemas,
  };
  const pet = { pet: ref(parent) };
  const declared = {
    type: 'object',
    required: ['pet'],
    properties: options.first ? { ...body, ...pet } : { ...pet, ...body },
  };
  if (options.component) Object.assign(schemas, { Body: declared });
  const schema = options.component ? ref('Body') : declared;
  const content = { 'application/json': { schema } };
  const post = {
    operationId: place === 'webhook' ? 'petAdded' : 'createPet',
    ...((place === 'request' || place === 'webhook') && { requestBody: { required: true, content } }),
    ...(place === 'parameter' && { parameters: [{ name: 'filter', in: 'query', content }] }),
    responses: { 200: { description: 'OK', ...(place === 'response' && { content }) } },
  };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { ...(place !== 'webhook' && { '/pets': { post } }), ...options.paths },
    ...(place === 'webhook' && { webhooks: { petAdded: { post } } }),
    components: { schemas },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

type Changes = ReturnType<typeof diffWire>['changes'];
const located = (changes: Changes) =>
  new Set(changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]));
const added = (classification: string, keyword: string, pointer: string) => [
  classification,
  keyword,
  undefined,
  pointer,
];
const removed = (classification: string, keyword: string, pointer: string) => [
  classification,
  keyword,
  pointer,
  undefined,
];
const rule = (pointer: string, kind = 'request-body-changed') => ({
  operation: 'POST /pets',
  kind,
  pointer,
  reason: 'Accepted.',
});

it.each(versions.flatMap((openapi) => [false, true].map((first) => [openapi, first] as const)))(
  'keeps a new child additive beside a new property that refers to it (#1071, OpenAPI %s, friend first %s)',
  async (openapi, first) => {
    const friend = request + '/properties/friend';
    const before = await pets({ openapi });
    const after = await pets({ openapi, first, children: { Bird: wings }, body: { friend: ref('Bird') } });
    const changes = diffWire(before, after, true).changes;
    expect(located(changes)).toEqual(
      new Set([added('additive', 'schemas', bird), added('breaking', 'properties', friend)]),
    );
    expect(reviewWireChanges(changes, [rule(friend)])).toMatchObject({
      failed: false,
      approvedBreaking: 1,
      unapprovedBreaking: 0,
    });
    // A request can no longer send the child. The property is no longer a limit.
    const reverse = diffWire(after, before, true).changes;
    expect(located(reverse)).toEqual(
      new Set([removed('breaking', 'schemas', bird), removed('additive', 'properties', friend)]),
    );
    expect(reviewWireChanges(reverse, [rule(bird)])).toMatchObject({ failed: false, approvedBreaking: 1 });
  },
);

it.each(versions)('gives the child the entry that it has without the reference (OpenAPI %s)', async (openapi) => {
  const friend = request + '/properties/friend';
  const before = await pets({ openapi });
  const alone = diffWire(before, await pets({ openapi, children: { Bird: wings } }), true).changes;
  expect(located(alone)).toEqual(new Set([added('additive', 'schemas', bird)]));
  const sibling = await pets({ openapi, children: { Bird: wings }, body: { friend: ref('Cat') } });
  const changes = diffWire(before, sibling, true).changes;
  expect(located(changes)).toEqual(
    new Set([added('additive', 'schemas', bird), added('breaking', 'properties', friend)]),
  );
  expect(reviewWireChanges(changes, [rule(friend)])).toMatchObject({ failed: false, approvedBreaking: 1 });
});

it.each(versions.flatMap((openapi) => [false, true].map((first) => [openapi, first] as const)))(
  'keeps a removed child additive in a response beside a removed property (OpenAPI %s, friend first %s)',
  async (openapi, first) => {
    const friend = response + '/properties/friend';
    const kind = 'response-body-changed';
    const before = await pets({
      openapi,
      first,
      place: 'response',
      children: { Bird: wings },
      body: { friend: ref('Bird') },
    });
    const after = await pets({ openapi, place: 'response' });
    const changes = diffWire(before, after, true).changes;
    expect(located(changes)).toEqual(
      new Set([removed('additive', 'schemas', bird), removed('breaking', 'properties', friend)]),
    );
    expect(reviewWireChanges(changes, [rule(friend, kind)])).toMatchObject({
      failed: false,
      approvedBreaking: 1,
      unapprovedBreaking: 0,
    });
    // A reader does not know the new child. The new property is no break.
    const reverse = diffWire(after, before, true).changes;
    expect(located(reverse)).toEqual(
      new Set([added('breaking', 'schemas', bird), added('additive', 'properties', friend)]),
    );
    expect(reviewWireChanges(reverse, [rule(bird, kind)])).toMatchObject({ failed: false, approvedBreaking: 1 });
  },
);

const shapes: [string, string, (openapi: string) => Pick<Pets, 'body' | 'schemas'>][] = [
  ['array items', 'friends', () => ({ body: { friends: { type: 'array', items: ref('Bird') } } })],
  ['a oneOf member', 'friend', () => ({ body: { friend: { oneOf: [ref('Bird'), { type: 'integer' }] } } })],
  ['an anyOf member', 'friend', () => ({ body: { friend: { anyOf: [ref('Bird'), ref('Cat')] } } })],
  ['an allOf member', 'friend', () => ({ body: { friend: { allOf: [ref('Bird')] } } })],
  ['map values', 'friends', () => ({ body: { friends: { type: 'object', additionalProperties: ref('Bird') } } })],
  ['a nested property', 'owner', () => ({ body: { owner: { type: 'object', properties: { friend: ref('Bird') } } } })],
  [
    'a pointer into the child',
    'feature',
    () => ({ body: { feature: { $ref: '#/components/schemas/Bird/allOf/1/properties/wings' } } }),
  ],
  [
    'a new component',
    'nest',
    () => ({ body: { nest: ref('Nest') }, schemas: { Nest: { type: 'object', properties: { owner: ref('Bird') } } } }),
  ],
  [
    'a reference with a sibling keyword',
    'friend',
    (openapi) => ({ body: { friend: { ...ref('Bird'), ...(openapi === '3.1.0' && { description: 'A bird.' }) } } }),
  ],
];

it.each(versions.flatMap((openapi) => shapes.map((shape) => [openapi, ...shape] as const)))(
  'reads a reference to the new child (OpenAPI %s, through %s)',
  async (openapi, _, name, shape) => {
    const before = await pets({ openapi });
    const after = await pets({ openapi, children: { Bird: wings }, ...shape(openapi) });
    const changes = diffWire(before, after, true).changes;
    const property = request + '/properties/' + name;
    expect(located(changes)).toEqual(
      new Set([added('additive', 'schemas', bird), added('breaking', 'properties', property)]),
    );
    expect(reviewWireChanges(changes, [rule(property)])).toMatchObject({ failed: false, approvedBreaking: 1 });
    // The mirror case: a response loses the child and the property.
    const old = await pets({ openapi, place: 'response', children: { Bird: wings }, ...shape(openapi) });
    const next = await pets({ openapi, place: 'response' });
    expect(located(diffWire(old, next, true).changes)).toEqual(
      new Set([
        removed('additive', 'schemas', bird),
        removed('breaking', 'properties', response + '/properties/' + name),
      ]),
    );
  },
);

it.each(versions)('reads the references of a dispatched child (OpenAPI %s)', async (openapi) => {
  // Only `Bird` refers to `Owl`, and the body reaches `Bird` only through `Pet`.
  const friend = request + '/properties/friend';
  const children = { Bird: { ...wings, mate: ref('Owl') }, Owl: {} };
  const before = await pets({ openapi });
  const after = await pets({ openapi, children, body: { friend: ref('Cat') } });
  const changes = diffWire(before, after, true).changes;
  expect(located(changes)).toEqual(
    new Set([
      added('additive', 'schemas', bird),
      added('additive', 'schemas', component('Owl')),
      added('breaking', 'properties', friend),
    ]),
  );
  expect(reviewWireChanges(changes, [rule(friend)])).toMatchObject({ failed: false, approvedBreaking: 1 });
  const old = await pets({ openapi, place: 'response', children, body: { friend: ref('Cat') } });
  const next = await pets({ openapi, place: 'response' });
  expect(located(diffWire(old, next, true).changes)).toEqual(
    new Set([
      removed('additive', 'schemas', bird),
      removed('additive', 'schemas', component('Owl')),
      removed('breaking', 'properties', response + '/properties/friend'),
    ]),
  );
});

it.each(versions)('keeps a new child that is the base of a second new child (OpenAPI %s)', async (openapi) => {
  // `friend` refers to `Owl`, and `Owl` refers to `Bird` as its base.
  const friend = request + '/properties/friend';
  const after = await pets({
    openapi,
    children: { Bird: wings, Owl: {} },
    bases: { Owl: 'Bird' },
    body: { friend: ref('Owl') },
  });
  const changes = diffWire(await pets({ openapi }), after, true).changes;
  expect(located(changes)).toEqual(
    new Set([
      added('additive', 'schemas', bird),
      added('additive', 'schemas', component('Owl')),
      added('breaking', 'properties', friend),
    ]),
  );
  expect(reviewWireChanges(changes, [rule(friend)])).toMatchObject({ failed: false, approvedBreaking: 1 });
});

it.each(versions.flatMap((openapi) => [false, true].map((friend) => [openapi, friend] as const)))(
  'reads a new reference in a child that was there (OpenAPI %s, reference to that child %s)',
  async (openapi, friend) => {
    // Without `friend`, the body reaches `Cat` only through `Pet`.
    const rival = component('Cat') + '/allOf/1/properties/rival';
    const body = friend ? { friend: ref('Cat') } : {};
    const before = await pets({ openapi, body });
    const after = await pets({ openapi, body, children: { Bird: wings }, cat: { rival: ref('Bird') } });
    const changes = diffWire(before, after, true).changes;
    expect(located(changes)).toEqual(
      new Set([added('additive', 'schemas', bird), added('breaking', 'properties', rival)]),
    );
    expect(reviewWireChanges(changes, [rule(rival)])).toMatchObject({ failed: false, approvedBreaking: 1 });
  },
);

it.each(versions)('reads a new reference in the parent and in a body component (OpenAPI %s)', async (openapi) => {
  const best = component('Pet') + '/properties/best';
  const inherited = await pets({ openapi, children: { Bird: wings }, pet: { best: ref('Bird') } });
  expect(located(diffWire(await pets({ openapi }), inherited, true).changes)).toEqual(
    new Set([added('additive', 'schemas', bird), added('breaking', 'properties', best)]),
  );
  const friend = component('Body') + '/properties/friend';
  const before = await pets({ openapi, component: true });
  const after = await pets({ openapi, component: true, children: { Bird: wings }, body: { friend: ref('Bird') } });
  const changes = diffWire(before, after, true).changes;
  expect(located(changes)).toEqual(
    new Set([added('additive', 'schemas', bird), added('breaking', 'properties', friend)]),
  );
  expect(reviewWireChanges(changes, [rule(friend)])).toMatchObject({ failed: false, approvedBreaking: 1 });
});

it.each(versions)('does not count a reference from another operation (OpenAPI %s)', async (openapi) => {
  const birds = (properties: object) => ({
    '/birds': {
      post: {
        operationId: 'createBird',
        requestBody: { content: { 'application/json': { schema: { type: 'object', properties } } } },
        responses: { 204: { description: 'OK' } },
      },
    },
  });
  const before = await pets({ openapi, paths: birds({}) });
  const after = await pets({ openapi, children: { Bird: wings }, paths: birds({ bird: ref('Bird') }) });
  const changes = diffWire(before, after, true).changes;
  expect(located(changes.filter((change) => change.operation === 'POST /pets'))).toEqual(
    new Set([added('additive', 'schemas', bird)]),
  );
  expect(changes.filter((change) => change.operation === 'POST /birds')).toMatchObject([
    { classification: 'breaking', keyword: 'properties' },
  ]);
});

it.each(versions)('judges a webhook payload and a parameter the same way (OpenAPI %s)', async (openapi) => {
  const change = { children: { Bird: wings }, body: { friend: ref('Bird') } };
  // A receiver reads the payload, so the mirror case is the removal.
  const payload = '/webhooks/petAdded/post/requestBody/content/application~1json/schema/properties/friend';
  const sent = diffWire(
    await pets({ openapi, place: 'webhook', ...change }),
    await pets({ openapi, place: 'webhook' }),
    true,
  );
  expect(located(sent.changes)).toEqual(
    new Set([removed('additive', 'schemas', bird), removed('breaking', 'properties', payload)]),
  );
  const filter = '/paths/~1pets/post/parameters/0/content/application~1json/schema/properties/friend';
  const query = diffWire(
    await pets({ openapi, place: 'parameter' }),
    await pets({ openapi, place: 'parameter', ...change }),
    true,
  );
  expect(query.changes).toMatchObject([{ kind: 'parameter-changed' }, { kind: 'parameter-changed' }]);
  expect(located(query.changes)).toEqual(
    new Set([added('additive', 'schemas', bird), added('breaking', 'properties', filter)]),
  );
});

it.each(sides.flatMap((place) => [false, true].map((first) => [place, first] as const)))(
  'removes the child in a group of edits, beside an equivalent rewrite (%s, friend first %s)',
  async (place, first) => {
    // The new spelling of `nick` is no change. The other edits must give
    // the site verdict without it, with the child removed and not kept.
    const root = place === 'request' ? request : response;
    const before = await pets({ place, body: { nick: { type: ['string', 'null'] } } });
    const after = await pets({
      place,
      first,
      children: { Bird: wings },
      body: { friend: ref('Bird'), nick: { anyOf: [string, { type: 'null' }] } },
    });
    const breaks = place === 'request' ? 'properties' : 'schemas';
    const verdict = (keyword: string) => (keyword === breaks ? 'breaking' : 'additive');
    expect(located(diffWire(before, after, true).changes)).toEqual(
      new Set([
        added(verdict('schemas'), 'schemas', bird),
        added(verdict('properties'), 'properties', root + '/properties/friend'),
      ]),
    );
  },
);

it.each(versions)('keeps the child additive when the parent has a mapping (OpenAPI %s)', async (openapi) => {
  // The new mapping key is a different edit, with its own entry.
  const before = await pets({ openapi, mapping: true });
  const after = await pets({ openapi, mapping: true, children: { Bird: wings }, body: { friend: ref('Bird') } });
  const changes = diffWire(before, after, true).changes;
  expect(changes.map((change) => change.keyword).sort()).toEqual(['discriminator', 'properties', 'schemas']);
  expect(changes).toContainEqual(
    expect.objectContaining({ classification: 'additive', keyword: 'schemas', newPointer: bird }),
  );
});

it.each(sides)('keeps the entry of a child that no document can judge alone (%s)', async (place) => {
  // The parent has a new key, so the old document cannot hold the new child.
  const before = await pets({ place });
  const after = await pets({ place, parent: 'Animal', children: { Bird: wings }, body: { friend: ref('Bird') } });
  const root = place === 'request' ? request : response;
  const changes = diffWire(before, after, true).changes;
  expect(changes).toContainEqual(expect.objectContaining({ keyword: 'schemas', newPointer: bird }));
  expect(changes).toContainEqual(
    expect.objectContaining({ keyword: 'properties', newPointer: root + '/properties/friend' }),
  );
});

it('keeps the result for a declaration that only a dispatched child points into', async () => {
  // `Toys` is no child of `Pet`. A group of edits removes its property.
  const toys = (ball: boolean) => ({
    Toys: { type: 'object', additionalProperties: false, properties: { rope: string, ...(ball && { ball: string }) } },
  });
  const toy = { $ref: '#/components/schemas/Toys/properties/ball' };
  const before = await pets({ children: { Dog: { toy } }, body: { toys: ref('Toys') }, schemas: toys(true) });
  const after = await pets({ children: { Dog: {} }, body: { toys: ref('Toys') }, schemas: toys(false) });
  expect(located(diffWire(before, after, true).changes)).toEqual(
    new Set([
      removed('additive', 'properties', component('Dog') + '/allOf/1/properties/toy'),
      removed('breaking', 'properties', component('Toys') + '/properties/ball'),
    ]),
  );
});
