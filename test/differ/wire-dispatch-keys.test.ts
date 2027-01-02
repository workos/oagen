import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

/**
 * Follow-up of #1073: the two documents can give one declaration two keys.
 * `Pet` dispatches to its `allOf` children. A child can get a new key, and
 * the parent can get a new key. A value that goes from one document to the
 * other then names a key that the other document does not have. The key is
 * an alias there, so each edit beside it keeps its own classification.
 */

const string = { type: 'string' };
const integer = { type: 'integer' };
const limited = { type: 'string', maxLength: 5 };
/** A JSON Pointer token in a URI fragment. */
const ref = (name: string) => ({ $ref: '#/components/schemas/' + encodeURIComponent(name).replaceAll('~', '~0') });
const versions = ['3.0.3', '3.1.0'];
const component = (name: string) => '/components/schemas/' + name.replaceAll('~', '~0').replaceAll('/', '~1');
const bird = component('Bird');
const cat = component('Cat');
const feline = component('Feline');
const wings = { wings: string };
const schema = '/content/application~1json/schema';
/** The pointer of the body schema at each place. */
const roots = {
  request: '/paths/~1pets/post/requestBody' + schema,
  parameter: '/paths/~1pets/post/parameters/0' + schema,
  response: '/paths/~1pets/post/responses/200' + schema,
  webhook: '/webhooks/petAdded/post/requestBody' + schema,
  callback: '/paths/~1pets/post/callbacks/onEvent/{$request.query.url}/post/requestBody' + schema,
};
type Place = keyof typeof roots;
const places = Object.keys(roots) as Place[];
/** The client writes a request and a parameter. It reads the other places. */
const written: Place[] = ['request', 'parameter'];
const sides: Place[] = ['request', 'response'];

type Fields = Record<string, unknown>;

interface Pets {
  openapi?: string;
  /** Where the body is. */
  place?: Place;
  /** Use the body as the request body and as the response body of one operation. */
  both?: boolean;
  /** The component key of the parent. */
  parent?: string;
  /** The mapping of the parent: a component key for each value. */
  mapping?: Record<string, string>;
  /** The properties of the parent beside `kind` and `name`. */
  pet?: Fields;
  /** The component key of the child with the kind `cat`. Null gives no such child. */
  catKey?: string | null;
  /** The properties of that child beside `kind`. */
  cat?: Fields;
  /** The other children, each with its own properties. */
  children?: Record<string, Fields>;
  /** The base of a child that does not extend the parent directly. */
  bases?: Record<string, string>;
  /** One more base of a child, beside the parent. */
  mixins?: Record<string, string>;
  /** The properties of the body beside `pet`. */
  body?: Fields;
  /** Where the body has the parent: in array items, or behind the component `Body`. */
  wrap?: 'array' | 'component';
  /** Put the children before the parent, and the other properties of the body before `pet`. */
  first?: boolean;
  /** Other components. A key of the parent or of a child replaces that component. */
  schemas?: Fields;
}

const child = (bases: string[], kind: string, fields: Fields = {}) => ({
  allOf: [
    ...bases.map(ref),
    { type: 'object', required: ['kind'], properties: { kind: { ...string, enum: [kind] }, ...fields } },
  ],
});

async function pets(options: Pets = {}) {
  const { openapi = '3.1.0', place = 'request', parent = 'Pet', children = {}, bases = {}, body = {}, wrap } = options;
  const { catKey = 'Cat', mixins = {} } = options;
  const discriminator = {
    propertyName: 'kind',
    ...(options.mapping && {
      mapping: Object.fromEntries(Object.entries(options.mapping).map(([value, name]) => [value, ref(name).$ref])),
    }),
  };
  const declared = {
    ...(catKey !== null && { [catKey]: child([parent], 'cat', options.cat) }),
    ...Object.fromEntries(
      Object.entries(children).map(([name, fields]) => [
        name,
        child([bases[name] ?? parent, ...(mixins[name] ? [mixins[name]] : [])], name.toLowerCase(), fields),
      ]),
    ),
  };
  const pet = {
    [parent]: {
      type: 'object',
      required: ['kind', 'name'],
      properties: { kind: string, name: string, ...options.pet },
      discriminator,
    },
  };
  const schemas: Fields = {
    ...(options.first ? { ...declared, ...pet } : { ...pet, ...declared }),
    ...options.schemas,
  };
  const use = wrap === 'array' ? { type: 'array', items: ref(parent) } : ref(parent);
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
    responses: { 200: { ...ok, ...((place === 'response' || options.both) && { content }) } },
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
type Entry = (string | undefined)[];
const entries = (changes: Changes): Entry[] =>
  changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);
const located = (changes: Changes) => new Set(entries(changes));
/** The entries with the key of the parent of the old document in each pointer. */
const keyed = (changes: Changes, other: string) =>
  new Set(entries(changes).map((entry) => entry.map((part) => part?.replace(component(other), component('Pet')))));
const added = (classification: string, keyword: string, pointer: string): Entry => [
  classification,
  keyword,
  undefined,
  pointer,
];
const removed = (classification: string, keyword: string, pointer: string): Entry => [
  classification,
  keyword,
  pointer,
  undefined,
];
const moved = (classification: string, keyword: string, from: string, to = from): Entry => [
  classification,
  keyword,
  from,
  to,
];
/** The classification of each entry with one keyword. */
const verdicts = (changes: Changes, keyword: string) =>
  changes.filter((change) => change.keyword === keyword).map((change) => change.classification);
const rule = (pointer: string, kind: string) => ({ operation: 'POST /pets', kind, pointer, reason: 'Accepted.' });
const diff = async (before: Pets, after: Pets) => diffWire(await pets(before), await pets(after), true).changes;

/** A new limit, and a new property of an open object, is a break where the
 * client writes. Its removal is a break where the client reads. */
const narrows = (place: Place, forward: boolean) => (written.includes(place) === forward ? 'breaking' : 'additive');
/** A new child is no break where the client writes, and its removal is no
 * break where the client reads. */
const widens = (place: Place, forward: boolean) => (written.includes(place) === forward ? 'additive' : 'breaking');
const sites = versions.flatMap((openapi) => places.map((place) => [openapi, place] as const));

// ---- A child with a new key. Its key is its value, so the entry is a break.

it.each(sites)(
  'keeps the class of an edit beside a child with a new key that a property refers to (OpenAPI %s, %s)',
  async (openapi, place) => {
    const site: Pets = { openapi, place };
    const before: Pets = { ...site, body: { note: string, friend: ref('Cat') } };
    const after: Pets = { ...site, catKey: 'Feline', body: { note: limited, friend: ref('Feline') } };
    const limit = roots[place] + '/properties/note/maxLength';
    const forward = await diff(before, after);
    expect(located(forward)).toEqual(
      new Set([moved('breaking', 'schemas', cat, feline), added(narrows(place, true), 'maxLength', limit)]),
    );
    const reverse = await diff(after, before);
    expect(located(reverse)).toEqual(
      new Set([moved('breaking', 'schemas', feline, cat), removed(narrows(place, false), 'maxLength', limit)]),
    );
    // The twin has no reference to the child, and the same entries.
    const twin: [Pets, Pets] = [
      { ...site, body: { note: string } },
      { ...site, catKey: 'Feline', body: { note: limited } },
    ];
    expect(located(forward)).toEqual(located(await diff(twin[0], twin[1])));
    expect(located(reverse)).toEqual(located(await diff(twin[1], twin[0])));
  },
);

it('lets an approval of the new key pass an edit that is no break', async () => {
  // The limit goes away in a request, and a response gets it.
  const before: Pets = { body: { note: string, friend: ref('Cat') } };
  const after: Pets = { catKey: 'Feline', body: { note: limited, friend: ref('Feline') } };
  expect(reviewWireChanges(await diff(after, before), [rule(cat, 'request-body-changed')])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
    unapprovedBreaking: 0,
  });
  const returned = await diff({ place: 'response', ...before }, { place: 'response', ...after });
  expect(reviewWireChanges(returned, [rule(feline, 'response-body-changed')])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
    unapprovedBreaking: 0,
  });
});

const references: [string, (key: string) => Pets][] = [
  ['an old child', (key) => ({ children: { Dog: { buddy: ref(key) } } })],
  ['array items', (key) => ({ body: { friends: { type: 'array', items: ref(key) } } })],
  ['a union member', (key) => ({ body: { friend: { oneOf: [ref(key), integer] } } })],
  ['a nested property', (key) => ({ body: { owner: { type: 'object', properties: { friend: ref(key) } } } })],
  ['a property before `pet`', (key) => ({ first: true, body: { friend: ref(key) } })],
  ['a body behind a component', (key) => ({ wrap: 'component', body: { friend: ref(key) } })],
  ['a body with the parent in array items', (key) => ({ wrap: 'array', body: { friend: ref(key) } })],
];

it.each(references.flatMap(([name, form]) => sides.map((place) => [name, place, form] as const)))(
  'follows a reference to the new key from %s (%s)',
  async (_name, place, form) => {
    const use = (key: string, note: Fields): Pets => {
      const options = form(key);
      return { place, ...options, body: { note, ...options.body } };
    };
    const before = use('Cat', string);
    const after: Pets = { ...use('Feline', limited), catKey: 'Feline' };
    for (const forward of [true, false]) {
      const changes = forward ? await diff(before, after) : await diff(after, before);
      expect(verdicts(changes, 'schemas')).toEqual(['breaking']);
      expect(verdicts(changes, 'maxLength')).toEqual([narrows(place, forward)]);
      expect(changes).toHaveLength(2);
    }
  },
);

it.each(sides)('follows each of two children with a new key (%s)', async (place) => {
  const before: Pets = { place, children: { Dog: {} }, body: { note: string, friend: ref('Cat'), buddy: ref('Dog') } };
  // `Canine` has the kind of `Dog`: only its key is new.
  const canine = child(['Pet'], 'dog');
  const after: Pets = {
    place,
    catKey: 'Feline',
    schemas: { Canine: canine },
    body: { note: limited, friend: ref('Feline'), buddy: ref('Canine') },
  };
  const limit = roots[place] + '/properties/note/maxLength';
  expect(located(await diff(before, after))).toEqual(
    new Set([
      moved('breaking', 'schemas', cat, feline),
      moved('breaking', 'schemas', component('Dog'), component('Canine')),
      added(narrows(place, true), 'maxLength', limit),
    ]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([
      moved('breaking', 'schemas', feline, cat),
      moved('breaking', 'schemas', component('Canine'), component('Dog')),
      removed(narrows(place, false), 'maxLength', limit),
    ]),
  );
});

it('judges the request and the response of one operation each by its own side', async () => {
  const before: Pets = { both: true, body: { note: string, friend: ref('Cat') } };
  const after: Pets = { both: true, catKey: 'Feline', body: { note: limited, friend: ref('Feline') } };
  const changes = await diff(before, after);
  const of = (kind: string) => changes.filter((change) => change.kind === kind);
  expect(verdicts(of('request-body-changed'), 'maxLength')).toEqual(['breaking']);
  expect(verdicts(of('response-body-changed'), 'maxLength')).toEqual(['additive']);
  expect(verdicts(changes, 'schemas')).toEqual(['breaking', 'breaking']);
});

// ---- A mapping key that keeps the value of the child.

const mappings: [string, Pets, Pets][] = [
  ['a mapping key that follows the child', { mapping: { cat: 'Cat' } }, { mapping: { cat: 'Feline' } }],
  ['a new mapping key with the old component key as its value', {}, { mapping: { Cat: 'Feline' } }],
];

it.each(mappings.flatMap(([name, old, next]) => sides.map((place) => [name, place, old, next] as const)))(
  'gives no entry to a new key of a child with %s (%s)',
  async (_name, place, old, next) => {
    // The child keeps its value, so its new key changes no value. The
    // reference does not change that. The twin has no reference.
    const before: Pets = { place, ...old, body: { note: string, friend: ref('Cat') } };
    const after: Pets = { place, ...next, catKey: 'Feline', body: { note: limited, friend: ref('Feline') } };
    const twin: [Pets, Pets] = [
      { place, ...old, body: { note: string } },
      { place, ...next, catKey: 'Feline', body: { note: limited } },
    ];
    const limit = roots[place] + '/properties/note/maxLength';
    const forward = await diff(before, after);
    expect(located(forward)).toEqual(new Set([added(narrows(place, true), 'maxLength', limit)]));
    expect(located(forward)).toEqual(located(await diff(twin[0], twin[1])));
    const reverse = await diff(after, before);
    expect(located(reverse)).toEqual(new Set([removed(narrows(place, false), 'maxLength', limit)]));
    expect(located(reverse)).toEqual(located(await diff(twin[1], twin[0])));
    // With no other edit, the two documents are the same on the wire.
    const only: [Pets, Pets] = [
      { ...before, body: { friend: ref('Cat') } },
      { ...after, body: { friend: ref('Feline') } },
    ];
    expect(await diff(only[0], only[1])).toEqual([]);
    expect(await diff(only[1], only[0])).toEqual([]);
  },
);

it.each(sides)('keeps two breaking entries for a new key beside another value of the child (%s)', async (place) => {
  // The mapping gives the child the value `kitty`. The new key alone is
  // judged as before: the key of the old mapping then names no schema.
  const before: Pets = { place, mapping: { cat: 'Cat' }, body: { note: string, friend: ref('Cat') } };
  const after: Pets = {
    place,
    catKey: 'Feline',
    mapping: { kitty: 'Feline' },
    body: { note: limited, friend: ref('Feline') },
  };
  const key = component('Pet') + '/discriminator';
  const limit = roots[place] + '/properties/note/maxLength';
  expect(located(await diff(before, after))).toEqual(
    new Set([
      moved('breaking', 'schemas', cat, feline),
      moved('breaking', 'discriminator', key),
      added(narrows(place, true), 'maxLength', limit),
    ]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([
      moved('breaking', 'schemas', feline, cat),
      moved('breaking', 'discriminator', key),
      removed(narrows(place, false), 'maxLength', limit),
    ]),
  );
});

it.each(sides)('keeps a break of the other edit beside a child with a new key (%s)', async (place) => {
  // The type of `note` changes, which is a break in each direction.
  const before: Pets = { place, body: { note: string, friend: ref('Cat') } };
  const after: Pets = { place, catKey: 'Feline', body: { note: integer, friend: ref('Feline') } };
  const type = roots[place] + '/properties/note/type';
  expect(located(await diff(before, after))).toEqual(
    new Set([moved('breaking', 'schemas', cat, feline), moved('breaking', 'type', type)]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([moved('breaking', 'schemas', feline, cat), moved('breaking', 'type', type)]),
  );
});

it.each(sides)('reads a child with another kind as another child (%s)', async (place) => {
  // `Feline` has the kind `feline`, so it is no `Cat` with a new key. The
  // old child goes and the new child comes, and each entry is a break.
  const before: Pets = { place, body: { note: string, friend: ref('Cat') } };
  const after: Pets = {
    place,
    catKey: null,
    children: { Feline: {} },
    body: { note: limited, friend: ref('Feline') },
  };
  for (const changes of [await diff(before, after), await diff(after, before)]) {
    expect(verdicts(changes, 'schemas')).toEqual(['breaking', 'breaking']);
    expect(verdicts(changes, 'enum')).toEqual(['breaking']);
  }
});

// ---- A parent with a new key. The key of a parent is not on the wire.

const friend: Pets = { children: { Bird: wings }, body: { friend: ref('Bird') } };

it.each(sites)(
  'judges a new child and a reference to it beside a new key of the parent (OpenAPI %s, %s)',
  async (openapi, place) => {
    const before: Pets = { openapi, place };
    const after: Pets = { openapi, place, parent: 'Animal', ...friend };
    const property = roots[place] + '/properties/friend';
    const forward = await diff(before, after);
    expect(located(forward)).toEqual(
      new Set([added(widens(place, true), 'schemas', bird), added(narrows(place, true), 'properties', property)]),
    );
    const reverse = await diff(after, before);
    expect(located(reverse)).toEqual(
      new Set([removed(widens(place, false), 'schemas', bird), removed(narrows(place, false), 'properties', property)]),
    );
    // The twin keeps the key of the parent, and has the same entries.
    const twin: Pets = { openapi, place, ...friend };
    expect(located(forward)).toEqual(located(await diff(before, twin)));
    expect(located(reverse)).toEqual(located(await diff(twin, before)));
  },
);

it('lets an approval of the reference pass the new child of a parent with a new key', async () => {
  const property = '/properties/friend';
  const sent = await diff({}, { parent: 'Animal', ...friend });
  expect(reviewWireChanges(sent, [rule(roots.request + property, 'request-body-changed')])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
    unapprovedBreaking: 0,
  });
  const returned = await diff({ place: 'response', parent: 'Animal', ...friend }, { place: 'response' });
  expect(reviewWireChanges(returned, [rule(roots.response + property, 'response-body-changed')])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
    unapprovedBreaking: 0,
  });
});

/** The old document, and the new document for one key of the parent. */
const parents: [string, Pets, (parent: string) => Pets][] = [
  ['one more edit', { body: { note: string } }, () => ({ ...friend, body: { note: limited, friend: ref('Bird') } })],
  [
    'a mapping key for the new child',
    { mapping: { cat: 'Cat' } },
    () => ({ ...friend, mapping: { cat: 'Cat', bird: 'Bird' } }),
  ],
  [
    'a second new child that extends the first',
    {},
    () => ({ children: { Bird: wings, Chick: {} }, bases: { Chick: 'Bird' }, body: { friend: ref('Chick') } }),
  ],
  ['an edit in the parent', { pet: { age: string } }, () => ({ ...friend, pet: { age: limited } })],
  ['a break in the parent', { pet: { age: string } }, () => ({ ...friend, pet: { age: integer } })],
  [
    'a new child with two bases',
    { schemas: { Mixin: { type: 'object', properties: { tag: string } } } },
    () => ({
      ...friend,
      mixins: { Bird: 'Mixin' },
      schemas: { Mixin: { type: 'object', properties: { tag: string } } },
    }),
  ],
  [
    'a new child with an alias of the parent as its base',
    {},
    (parent) => ({ ...friend, bases: { Bird: 'Creature' }, schemas: { Creature: ref(parent) } }),
  ],
  ['a new child in the place of the old child', {}, () => ({ ...friend, catKey: null })],
  [
    'a new property that refers to the parent',
    { body: { note: string } },
    (parent) => ({ body: { note: limited, other: ref(parent) } }),
  ],
  [
    'other properties of the parent and another child',
    {},
    (parent) => ({
      catKey: null,
      schemas: {
        [parent]: {
          type: 'object',
          required: ['kind'],
          properties: { kind: string, wheels: integer },
          discriminator: { propertyName: 'kind' },
        },
        Car: child([parent], 'car'),
      },
    }),
  ],
  ['the children before the parent', { first: true }, () => ({ ...friend, first: true })],
  ['a body behind a component', { wrap: 'component' }, () => ({ ...friend, wrap: 'component' })],
  ['the parent in array items', { wrap: 'array' }, () => ({ ...friend, wrap: 'array' })],
];

it.each(parents.flatMap(([name, old, next]) => sides.map((place) => [name, place, old, next] as const)))(
  'gives a parent with a new key the entries of a parent that keeps its key, with %s (%s)',
  async (_name, place, old, next) => {
    const before: Pets = { place, ...old };
    const after: Pets = { place, ...next('Animal'), parent: 'Animal' };
    const twin: Pets = { place, ...next('Pet') };
    const forward = await diff(before, after);
    const reverse = await diff(after, before);
    expect(keyed(forward, 'Animal')).toEqual(keyed(await diff(before, twin), 'Animal'));
    expect(keyed(reverse, 'Animal')).toEqual(keyed(await diff(twin, before), 'Animal'));
    // The site is not one list of breaks: an edit is no break in one direction.
    const classes = [...forward, ...reverse].map((change) => change.classification);
    expect(new Set(classes)).toEqual(new Set(['additive', 'breaking']));
  },
);

it.each(sides)('keeps each edit of the parent in its own direction (%s)', async (place) => {
  const before: Pets = { place, pet: { age: string } };
  const after: Pets = { place, parent: 'Animal', ...friend, pet: { age: limited } };
  const limit = '/properties/age/maxLength';
  const property = roots[place] + '/properties/friend';
  expect(located(await diff(before, after))).toEqual(
    new Set([
      added(narrows(place, true), 'maxLength', component('Animal') + limit),
      added(widens(place, true), 'schemas', bird),
      added(narrows(place, true), 'properties', property),
    ]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([
      removed(narrows(place, false), 'maxLength', component('Animal') + limit),
      removed(widens(place, false), 'schemas', bird),
      removed(narrows(place, false), 'properties', property),
    ]),
  );
});

// ---- Keys that need an escape in a reference, and the old key in the new document.

it('writes the alias of a key with a slash, a tilde, a space and a percent sign', async () => {
  const [old, next] = ['Big/Cat', 'Fe~line 100%'];
  const before: Pets = { catKey: old, body: { note: string, friend: ref(old) } };
  const after: Pets = { catKey: next, body: { note: limited, friend: ref(next) } };
  const limit = roots.request + '/properties/note/maxLength';
  expect(located(await diff(after, before))).toEqual(
    new Set([moved('breaking', 'schemas', component(next), component(old)), removed('additive', 'maxLength', limit)]),
  );
  const parent = await diff({ parent: 'Pe/t' }, { parent: 'An~imal 50%', ...friend });
  expect(located(parent)).toEqual(
    new Set([
      added('additive', 'schemas', bird),
      added('breaking', 'properties', roots.request + '/properties/friend'),
    ]),
  );
});

const kept: [string, unknown][] = [
  ['true', true],
  ['false', false],
  ['an empty schema', {}],
  ['another schema', string],
  ['a reference to a child', ref('Cat')],
];

it.each(kept)('gives a report when the new document keeps the old key of the parent as %s', async (_name, value) => {
  // The two documents then have the key `Pet`, so it is no second key of
  // one declaration. The site stays a break in each direction.
  const after: Pets = { parent: 'Animal', ...friend, schemas: { Pet: value } };
  for (const changes of [await diff({}, after), await diff(after, {})]) {
    expect(changes.map((change) => change.keyword).sort()).toEqual(['properties', 'schemas']);
    expect(verdicts(changes, 'schemas')).toContain('breaking');
  }
});
