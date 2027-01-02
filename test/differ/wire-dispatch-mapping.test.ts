import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

/**
 * Follow-up of #1073: `Pet` dispatches to its `allOf` children, and its
 * `mapping` gives a child its value. A mapping key and the child that it
 * names are one change. The `discriminator` entry of a key that comes or
 * goes with its child has the verdict of the two together, also beside
 * another break of the same body.
 */

const string = { type: 'string' };
const integer = { type: 'integer' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const versions = ['3.0.3', '3.1.0'];
const component = (name: string) => '/components/schemas/' + name;
const key = component('Pet') + '/discriminator';
const bird = component('Bird');
const wings = { wings: string };
const schema = '/content/application~1json/schema';
/** The pointer of the body schema at each place. */
const roots = {
  request: '/paths/~1pets/post/requestBody' + schema,
  parameter: '/paths/~1pets/post/parameters/0' + schema,
  response: '/paths/~1pets/post/responses/200' + schema,
  error: '/paths/~1pets/post/responses/404' + schema,
  webhook: '/webhooks/petAdded/post/requestBody' + schema,
  callback: '/paths/~1pets/post/callbacks/onEvent/{$request.query.url}/post/requestBody' + schema,
};
type Place = keyof typeof roots;
/** The client writes a request and a parameter. It reads the other places. */
const written: Place[] = ['request', 'parameter'];
const received: Place[] = ['response', 'error', 'webhook', 'callback'];
const sides: Place[] = ['request', 'response'];

type Fields = Record<string, unknown>;

interface Pets {
  openapi?: string;
  /** Where the body is. */
  place?: Place;
  /** Use the body as the request body and as the response body of one operation. */
  both?: boolean;
  /** The mapping of the parent: a component key for each value. */
  mapping?: Record<string, string>;
  /** Write each mapping target as a bare component key. */
  bare?: boolean;
  /** The name of the discriminator property. */
  property?: string;
  /** The complete `discriminator` of the parent, in place of the three options above. */
  discriminator?: unknown;
  /** The children beside `Cat`, each with its own properties. */
  children?: Record<string, Fields>;
  /** The base of a child that does not extend the parent directly. */
  bases?: Record<string, string>;
  /** The properties of the parent beside `kind` and `name`. */
  pet?: Fields;
  /** The properties of `Cat` beside `kind`. */
  cat?: Fields;
  /** The component key of `Cat`, when it is another key. Its `kind` stays `cat`. */
  catKey?: string;
  /** The properties of the body beside `pet`. */
  body?: Fields;
  /** Where the body has the parent: in array items, one property deeper, or behind the component `Body`. */
  wrap?: 'array' | 'deep' | 'component';
  /** Put the children before the parent, and the other properties of the body before `pet`. */
  first?: boolean;
  schemas?: Fields;
}

const child = (base: string, name: string, fields: Fields = {}, kind = name.toLowerCase()) => ({
  allOf: [
    ref(base),
    { type: 'object', required: ['kind'], properties: { kind: { ...string, enum: [kind] }, ...fields } },
  ],
});
const parent = (discriminator: unknown, fields: Fields = {}) => ({
  type: 'object',
  required: ['kind', 'name'],
  properties: { kind: string, name: string, ...fields },
  discriminator,
});
const targets = (mapping: Record<string, string>, bare = false) =>
  Object.fromEntries(Object.entries(mapping).map(([value, name]) => [value, bare ? name : ref(name).$ref]));

async function pets(options: Pets = {}) {
  const { openapi = '3.1.0', place = 'request', children = {}, bases = {}, body = {}, wrap } = options;
  const discriminator =
    'discriminator' in options
      ? options.discriminator
      : {
          propertyName: options.property ?? 'kind',
          ...(options.mapping && { mapping: targets(options.mapping, options.bare) }),
        };
  const declared = {
    [options.catKey ?? 'Cat']: child('Pet', 'Cat', options.cat),
    ...Object.fromEntries(
      Object.entries(children).map(([name, fields]) => [name, child(bases[name] ?? 'Pet', name, fields)]),
    ),
  };
  const pet = { Pet: parent(discriminator, options.pet) };
  const schemas: Fields = {
    ...(options.first ? { ...declared, ...pet } : { ...pet, ...declared }),
    ...options.schemas,
  };
  const use =
    wrap === 'array'
      ? { type: 'array', items: ref('Pet') }
      : wrap === 'deep'
        ? { type: 'object', properties: { inner: ref('Pet') } }
        : ref('Pet');
  const payload = {
    type: 'object',
    required: ['pet'],
    properties: options.first ? { ...body, pet: use } : { pet: use, ...body },
  };
  if (wrap === 'component') schemas.Body = payload;
  const content = { 'application/json': { schema: wrap === 'component' ? ref('Body') : payload } };
  const ok = { description: 'OK' };
  const receiver = { requestBody: { required: true, content }, responses: { 200: ok } };
  const post = {
    operationId: 'createPet',
    ...((place === 'request' || options.both) && { requestBody: { required: true, content } }),
    ...(place === 'parameter' && { parameters: [{ name: 'filter', in: 'query', content }] }),
    ...(place === 'callback' && { callbacks: { onEvent: { '{$request.query.url}': { post: receiver } } } }),
    responses: {
      200: { ...ok, ...((place === 'response' || options.both) && { content }) },
      ...(place === 'error' && { 404: { description: 'Not found', content } }),
    },
  };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: place === 'webhook' ? {} : { '/pets': { post } },
    ...(place === 'webhook' && { webhooks: { petAdded: { post: { operationId: 'petAdded', ...receiver } } } }),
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
const changed = (classification: string, keyword: string, pointer: string) => [
  classification,
  keyword,
  pointer,
  pointer,
];
/** The classification of each entry with one keyword, at one pointer when given. */
const verdicts = (changes: Changes, keyword: string, pointer?: string) =>
  changes
    .filter(
      (change) => change.keyword === keyword && (!pointer || (change.newPointer ?? change.oldPointer) === pointer),
    )
    .map((change) => change.classification);
const rule = (pointer: string, kind: string) => ({ operation: 'POST /pets', kind, pointer, reason: 'Accepted.' });
const diff = async (before: Pets, after: Pets) => diffWire(await pets(before), await pets(after), true).changes;

/** The old document maps `cat`. The new document adds `Bird` with its key, and `note` gets another type. */
const old: Pets = { mapping: { cat: 'Cat' }, body: { note: string } };
const next: Pets = { mapping: { cat: 'Cat', bird: 'Bird' }, children: { Bird: wings }, body: { note: integer } };
const soft = (place: Place, forward: boolean) => (written.includes(place) === forward ? 'additive' : 'breaking');

it.each(versions.flatMap((openapi) => written.map((place) => [openapi, place] as const)))(
  'judges a new mapping key together with its new child where the client writes (OpenAPI %s, %s)',
  async (openapi, place) => {
    const note = roots[place] + '/properties/note/type';
    expect(located(await diff({ openapi, place, ...old }, { openapi, place, ...next }))).toEqual(
      new Set([
        changed('additive', 'discriminator', key),
        added('additive', 'schemas', bird),
        changed('breaking', 'type', note),
      ]),
    );
    // The client can no longer send the child, and its key goes with it.
    expect(located(await diff({ openapi, place, ...next }, { openapi, place, ...old }))).toEqual(
      new Set([
        changed('breaking', 'discriminator', key),
        removed('breaking', 'schemas', bird),
        changed('breaking', 'type', note),
      ]),
    );
  },
);

it.each(versions.flatMap((openapi) => received.map((place) => [openapi, place] as const)))(
  'judges a removed mapping key together with its removed child where the client reads (OpenAPI %s, %s)',
  async (openapi, place) => {
    const note = roots[place] + '/properties/note/type';
    expect(located(await diff({ openapi, place, ...next }, { openapi, place, ...old }))).toEqual(
      new Set([
        changed('additive', 'discriminator', key),
        removed('additive', 'schemas', bird),
        changed('breaking', 'type', note),
      ]),
    );
    // A reader does not know the new child or the value of its key.
    expect(located(await diff({ openapi, place, ...old }, { openapi, place, ...next }))).toEqual(
      new Set([
        changed('breaking', 'discriminator', key),
        added('breaking', 'schemas', bird),
        changed('breaking', 'type', note),
      ]),
    );
  },
);

it.each(versions)('lets an approval of the other break pass the key and the child (OpenAPI %s)', async (openapi) => {
  const sent = await diff({ openapi, ...old }, { openapi, ...next });
  const note = '/properties/note/type';
  expect(reviewWireChanges(sent, [rule(roots.request + note, 'request-body-changed')])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
    unapprovedBreaking: 0,
  });
  const returned = await diff({ openapi, place: 'response', ...next }, { openapi, place: 'response', ...old });
  expect(reviewWireChanges(returned, [rule(roots.response + note, 'response-body-changed')])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
    unapprovedBreaking: 0,
  });
});

it.each(sides)('gives the key the entry that it has with no other edit (%s)', async (place) => {
  const before: Pets = { place, mapping: old.mapping };
  const after: Pets = { place, mapping: next.mapping, children: next.children };
  expect(located(await diff(before, after))).toEqual(
    new Set([changed(soft(place, true), 'discriminator', key), added(soft(place, true), 'schemas', bird)]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([changed(soft(place, false), 'discriminator', key), removed(soft(place, false), 'schemas', bird)]),
  );
});

it.each(
  versions.flatMap((openapi) =>
    sides.flatMap((place) => [false, true].map((first) => [openapi, place, first] as const)),
  ),
)(
  'keeps the key with a child that a break refers to (OpenAPI %s, %s, friend first %s)',
  async (openapi, place, first) => {
    // The break brings the child into the document that does not have it.
    const friend = roots[place] + '/properties/friend';
    const before: Pets = { openapi, place, first, mapping: old.mapping };
    const after: Pets = { ...before, mapping: next.mapping, children: next.children, body: { friend: ref('Bird') } };
    // A new optional property is a break in a request, and its removal is a break in a response.
    const breaks = (forward: boolean) => ((place === 'request') === forward ? 'breaking' : 'additive');
    expect(located(await diff(before, after))).toEqual(
      new Set([
        changed(soft(place, true), 'discriminator', key),
        added(soft(place, true), 'schemas', bird),
        added(breaks(true), 'properties', friend),
      ]),
    );
    expect(located(await diff(after, before))).toEqual(
      new Set([
        changed(soft(place, false), 'discriminator', key),
        removed(soft(place, false), 'schemas', bird),
        removed(breaks(false), 'properties', friend),
      ]),
    );
  },
);

it.each(sides)('keeps the key with its child beside a reference and a second break (%s)', async (place) => {
  const root = roots[place] + '/properties/';
  const after: Pets = { place, ...next, body: { ...next.body, friend: ref('Bird') } };
  const forward = place === 'request';
  const changes = forward ? await diff({ place, ...old }, after) : await diff(after, { place, ...old });
  const entry = forward ? added : removed;
  expect(located(changes)).toEqual(
    new Set([
      changed('additive', 'discriminator', key),
      entry('additive', 'schemas', bird),
      changed('breaking', 'type', root + 'note/type'),
      entry('breaking', 'properties', root + 'friend'),
    ]),
  );
});

const nearMisses: [string, Pets, Pets][] = [
  [
    'another value for an old child',
    { mapping: { cat: 'Cat' } },
    { mapping: { kitty: 'Cat', bird: 'Bird' }, children: { Bird: wings } },
  ],
  [
    'a first mapping that gives an old child another value',
    {},
    { mapping: { cat: 'Cat', bird: 'Bird' }, children: { Bird: wings } },
  ],
  [
    'an old key that now selects the new child',
    { mapping: { cat: 'Cat' } },
    { mapping: { cat: 'Bird' }, children: { Bird: wings } },
  ],
  [
    'a key for an old child that had no key',
    { mapping: { cat: 'Cat' }, children: { Dog: {} } },
    { mapping: { cat: 'Cat', dog: 'Dog', bird: 'Bird' }, children: { Dog: {}, Bird: wings } },
  ],
  [
    'a key and its child that go beside a key and its child that come',
    { mapping: { cat: 'Cat', dog: 'Dog' }, children: { Dog: {} } },
    { mapping: { cat: 'Cat', bird: 'Bird' }, children: { Bird: wings } },
  ],
  [
    'another discriminator property',
    { mapping: { cat: 'Cat' } },
    { mapping: { cat: 'Cat', bird: 'Bird' }, children: { Bird: wings }, property: 'name' },
  ],
];

it.each(nearMisses.flatMap(([name, before, after]) => sides.map((place) => [name, place, before, after] as const)))(
  'keeps the discriminator entry breaking for %s (%s)',
  async (_name, place, before, after) => {
    // The group of the key and the child is a break too, so nothing gets softer.
    const from: Pets = { place, ...before, body: { note: string } };
    const to: Pets = { place, ...after, body: { note: integer } };
    const forward = await diff(from, to);
    expect(verdicts(forward, 'discriminator')).toEqual(['breaking']);
    expect(verdicts(forward, 'schemas', bird)).toEqual([soft(place, true)]);
    const reverse = await diff(to, from);
    expect(verdicts(reverse, 'discriminator')).toEqual(['breaking']);
    expect(verdicts(reverse, 'schemas', bird)).toEqual([soft(place, false)]);
  },
);

it.each(sides)('judges a second key for an old child alone (%s)', async (place) => {
  // No child comes or goes, so the `discriminator` edit has no group.
  const dogs: Pets = { place, children: { Dog: {} } };
  const before: Pets = { ...dogs, mapping: { cat: 'Cat', dog: 'Dog' }, body: { note: string } };
  const after: Pets = { ...dogs, mapping: { cat: 'Cat', dog: 'Dog', hound: 'Dog' }, body: { note: integer } };
  const note = roots[place] + '/properties/note/type';
  expect(located(await diff(before, after))).toEqual(
    new Set([changed(soft(place, true), 'discriminator', key), changed('breaking', 'type', note)]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([changed(soft(place, false), 'discriminator', key), changed('breaking', 'type', note)]),
  );
});

it.each(sides)('gives no entry to a key that is equal to the component key of its child (%s)', async (place) => {
  // `Bird` has the value `Bird` without the key, so the key changes nothing.
  const before: Pets = { place, body: { note: string } };
  const after: Pets = { place, mapping: { Bird: 'Bird' }, children: { Bird: wings }, body: { note: integer } };
  const note = roots[place] + '/properties/note/type';
  expect(located(await diff(before, after))).toEqual(
    new Set([added(soft(place, true), 'schemas', bird), changed('breaking', 'type', note)]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([removed(soft(place, false), 'schemas', bird), changed('breaking', 'type', note)]),
  );
});

it.each(sides)('leaves a key that goes to a renamed child with no entry (%s)', async (place) => {
  // The explicit key keeps the value `cat`, so the new component key is no change.
  const before: Pets = { place, mapping: { cat: 'Cat' }, body: { note: string } };
  const after: Pets = { place, mapping: { cat: 'Feline' }, catKey: 'Feline', body: { note: integer } };
  const entries = new Set([changed('breaking', 'type', roots[place] + '/properties/note/type')]);
  expect(located(await diff(before, after))).toEqual(entries);
  expect(located(await diff(after, before))).toEqual(entries);
});

const dogs = { Dog: {} };
const groups: [string, Pets, Pets][] = [
  [
    'two children with a key each',
    { mapping: { cat: 'Cat' } },
    { mapping: { cat: 'Cat', bird: 'Bird', fish: 'Fish' }, children: { Bird: wings, Fish: {} } },
  ],
  [
    'two children and a key for one of them',
    { mapping: { cat: 'Cat' } },
    { mapping: { cat: 'Cat', bird: 'Bird' }, children: { Bird: wings, Fish: {} } },
  ],
  [
    'a bare component key as the target',
    { mapping: { cat: 'Cat' }, bare: true },
    { mapping: { cat: 'Cat', bird: 'Bird' }, bare: true, children: { Bird: wings } },
  ],
  [
    'a child of an old child',
    { mapping: { cat: 'Cat' } },
    { mapping: { cat: 'Cat', kitten: 'Kitten' }, children: { Kitten: {} }, bases: { Kitten: 'Cat' } },
  ],
  [
    'a second key for an old child beside it',
    { mapping: { cat: 'Cat', dog: 'Dog' }, children: dogs },
    { mapping: { cat: 'Cat', dog: 'Dog', hound: 'Dog', bird: 'Bird' }, children: { ...dogs, Bird: wings } },
  ],
  [
    'a child that refers to a new component',
    { mapping: { cat: 'Cat' } },
    {
      mapping: { cat: 'Cat', bird: 'Bird' },
      children: { Bird: { wing: ref('Wing') } },
      schemas: { Wing: { type: 'object', properties: { span: integer } } },
    },
  ],
  [
    'the parent in array items',
    { mapping: { cat: 'Cat' }, wrap: 'array' },
    { mapping: { cat: 'Cat', bird: 'Bird' }, wrap: 'array', children: { Bird: wings } },
  ],
  [
    'the parent one property deeper',
    { mapping: { cat: 'Cat' }, wrap: 'deep' },
    { mapping: { cat: 'Cat', bird: 'Bird' }, wrap: 'deep', children: { Bird: wings } },
  ],
  [
    'a body behind a component',
    { mapping: { cat: 'Cat' }, wrap: 'component' },
    { mapping: { cat: 'Cat', bird: 'Bird' }, wrap: 'component', children: { Bird: wings } },
  ],
  [
    'the children before the parent',
    { mapping: { cat: 'Cat' }, first: true },
    { mapping: { cat: 'Cat', bird: 'Bird' }, first: true, children: { Bird: wings } },
  ],
];

it.each(groups.flatMap(([name, before, after]) => sides.map((place) => [name, place, before, after] as const)))(
  'judges the key with its child for %s (%s)',
  async (_name, place, before, after) => {
    const from: Pets = { place, ...before, body: { note: string } };
    const to: Pets = { place, ...after, body: { note: integer } };
    for (const forward of [true, false]) {
      const changes = forward ? await diff(from, to) : await diff(to, from);
      expect(verdicts(changes, 'discriminator')).toEqual([soft(place, forward)]);
      expect(new Set(verdicts(changes, 'schemas'))).toEqual(new Set([soft(place, forward)]));
      expect(verdicts(changes, 'type')).toEqual(['breaking']);
    }
  },
);

const others: [string, Pets, Pets, string, string][] = [
  [
    'in the parent',
    { pet: { age: string } },
    { pet: { age: integer } },
    'type',
    component('Pet') + '/properties/age/type',
  ],
  [
    'in an old child',
    { cat: { age: string } },
    { cat: { age: integer } },
    'type',
    component('Cat') + '/allOf/1/properties/age/type',
  ],
];

it.each(others.flatMap(([name, ...rest]) => sides.map((place) => [name, place, ...rest] as const)))(
  'judges the key with its child beside a break %s (%s)',
  async (_name, place, before, after, keyword, pointer) => {
    const from: Pets = { place, mapping: old.mapping, ...before };
    const to: Pets = { place, mapping: next.mapping, children: next.children, ...after };
    expect(located(await diff(from, to))).toEqual(
      new Set([
        changed(soft(place, true), 'discriminator', key),
        added(soft(place, true), 'schemas', bird),
        changed('breaking', keyword, pointer),
      ]),
    );
    expect(located(await diff(to, from))).toEqual(
      new Set([
        changed(soft(place, false), 'discriminator', key),
        removed(soft(place, false), 'schemas', bird),
        changed('breaking', keyword, pointer),
      ]),
    );
  },
);

it.each(sides)('keeps the key with a child that an old child refers to (%s)', async (place) => {
  const prey = component('Cat') + '/allOf/1/properties/prey';
  const before: Pets = { place, mapping: old.mapping };
  const after: Pets = { place, mapping: next.mapping, children: next.children, cat: { prey: ref('Bird') } };
  const breaks = (forward: boolean) => ((place === 'request') === forward ? 'breaking' : 'additive');
  expect(located(await diff(before, after))).toEqual(
    new Set([
      changed(soft(place, true), 'discriminator', key),
      added(soft(place, true), 'schemas', bird),
      added(breaks(true), 'properties', prey),
    ]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([
      changed(soft(place, false), 'discriminator', key),
      removed(soft(place, false), 'schemas', bird),
      removed(breaks(false), 'properties', prey),
    ]),
  );
});

it('judges each parent of one body with its own children', async () => {
  const toys = (mapping: Record<string, string>, names: string[]) => ({
    body: { toy: ref('Toy') },
    schemas: {
      Toy: parent({ propertyName: 'kind', mapping: targets(mapping) }),
      ...Object.fromEntries(names.map((name) => [name, child('Toy', name)])),
    },
  });
  const merge = (first: Pets, second: Pets): Pets => ({ ...first, ...second, body: { ...first.body, ...second.body } });
  const before = merge(old, toys({ ball: 'Ball' }, ['Ball']));
  const note = roots.request + '/properties/note/type';
  const toy = component('Toy') + '/discriminator';
  const both = await diff(before, merge(next, toys({ ball: 'Ball', rope: 'Rope' }, ['Ball', 'Rope'])));
  expect(located(both)).toEqual(
    new Set([
      changed('additive', 'discriminator', key),
      added('additive', 'schemas', bird),
      changed('additive', 'discriminator', toy),
      added('additive', 'schemas', component('Rope')),
      changed('breaking', 'type', note),
    ]),
  );
  // `Ball` gets another value. That entry stays a break beside the key of `Bird`.
  const one = await diff(before, merge(next, toys({ sphere: 'Ball' }, ['Ball'])));
  expect(located(one)).toEqual(
    new Set([
      changed('additive', 'discriminator', key),
      added('additive', 'schemas', bird),
      changed('breaking', 'discriminator', toy),
      changed('breaking', 'type', note),
    ]),
  );
});

it('judges the request and the response of one operation each by its own side', async () => {
  const changes = await diff({ both: true, ...old }, { both: true, ...next });
  const of = (kind: string) => changes.filter((change) => change.kind === kind);
  expect(located(of('request-body-changed'))).toEqual(
    new Set([
      changed('additive', 'discriminator', key),
      added('additive', 'schemas', bird),
      changed('breaking', 'type', roots.request + '/properties/note/type'),
    ]),
  );
  expect(located(of('response-body-changed'))).toEqual(
    new Set([
      changed('breaking', 'discriminator', key),
      added('breaking', 'schemas', bird),
      changed('breaking', 'type', roots.response + '/properties/note/type'),
    ]),
  );
});

// The rule reads `discriminator.mapping` and its keys. Each kind of value
// there must give a report, with the same entries as before the rule.
const kinds: [string, unknown][] = [
  ['true', true],
  ['false', false],
  ['null', null],
  ['a number', 3],
  ['a string', 'Bird'],
  ['an array', [ref('Bird').$ref]],
  ['an empty object', {}],
  ['a reference', ref('Bird')],
  ['a reference to the parent', ref('Pet')],
];

it.each(kinds)('reads a mapping target that is %s', async (_name, target) => {
  const mapping = { cat: ref('Cat').$ref, bird: target };
  const after: Pets = { ...next, discriminator: { propertyName: 'kind', mapping } };
  // Only a string selects a schema. Another value gives the child no key.
  const forward = await diff(old, after);
  expect(verdicts(forward, 'discriminator')).toEqual(typeof target === 'string' ? ['additive'] : []);
  expect(verdicts(forward, 'schemas', bird)).toEqual(['additive']);
  const reverse = await diff(after, old);
  expect(verdicts(reverse, 'discriminator')).toEqual(typeof target === 'string' ? ['breaking'] : []);
  expect(verdicts(reverse, 'schemas', bird)).toEqual(['breaking']);
});

// The parser gives no document for a mapping that is an array, and the
// bundler gives none for a discriminator that is null.
it.each(kinds.filter(([name]) => name !== 'an array'))('reads a mapping that is %s', async (_name, mapping) => {
  // The key `cat` goes away, so `Cat` gets another value in each direction.
  const after: Pets = { ...next, discriminator: { propertyName: 'kind', mapping } };
  const forward = await diff(old, after);
  expect(verdicts(forward, 'discriminator')).toEqual(['breaking']);
  expect(verdicts(forward, 'schemas', bird)).toEqual(['additive']);
  const reverse = await diff(after, old);
  expect(verdicts(reverse, 'discriminator')).toEqual(['breaking']);
  expect(verdicts(reverse, 'schemas', bird)).toEqual(['breaking']);
});

it.each(kinds.filter(([name]) => name !== 'null'))('reads a discriminator that is %s', async (_name, discriminator) => {
  // The new document has no parent then, so no child has an entry.
  const after: Pets = { ...next, discriminator };
  for (const changes of [await diff(old, after), await diff(after, old)]) {
    expect(verdicts(changes, 'discriminator')).toEqual(['breaking']);
    expect(verdicts(changes, 'schemas')).toEqual([]);
  }
});

it('reads a mapping key with the name of an object member', async () => {
  // `JSON.parse` gives `__proto__` as an own key, as a document file does.
  const names = ['cat', '__proto__', 'constructor'].map((name, i) => `"${name}":"${ref(i ? 'Bird' : 'Cat').$ref}"`);
  const after: Pets = { ...next, discriminator: { propertyName: 'kind', mapping: JSON.parse(`{${names.join()}}`) } };
  expect(located(await diff(old, after))).toEqual(
    new Set([
      changed('additive', 'discriminator', key),
      added('additive', 'schemas', bird),
      changed('breaking', 'type', roots.request + '/properties/note/type'),
    ]),
  );
});
