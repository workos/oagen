import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

/**
 * Follow-up of #1073: one edit can point into a declaration that another
 * edit adds or removes. `toy` is a property with a `$ref` to the property
 * `ball` of the closed object `Toys`, and the two come or go together. The
 * report judges one edit in a document that still has the other edit. The
 * declaration must stay there while a schema that the comparison reads
 * points into it: a schema behind a reference, or a child that a parent
 * dispatches to. Each of the two entries then has the class that it has
 * with no other edit.
 */

const string = { type: 'string' };
const integer = { type: 'integer' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const versions = ['3.0.3', '3.1.0'];
const component = (name: string) => '/components/schemas/' + name;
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
  /** The children of `Pet` beside `Cat`, each with its own properties. */
  children?: Record<string, Fields>;
  /** The base of a child that does not extend the parent directly. */
  bases?: Record<string, string>;
  /** The properties of the body beside `pet` and `toys`. */
  body?: Fields;
  /** Put the children before the parent, and the other properties of the body before `pet`. */
  first?: boolean;
  /** The properties of `Toys`. */
  toys?: Fields;
  /** Leave `Toys` open: it has no `additionalProperties: false`. */
  open?: boolean;
  schemas?: Fields;
}

const child = (base: string, name: string, fields: Fields = {}) => ({
  allOf: [
    ref(base),
    { type: 'object', required: ['kind'], properties: { kind: { ...string, enum: [name.toLowerCase()] }, ...fields } },
  ],
});

async function pets(options: Pets = {}) {
  const {
    openapi = '3.1.0',
    place = 'request',
    children = {},
    bases = {},
    body = {},
    toys = { rope: string },
  } = options;
  const declared = Object.fromEntries(
    Object.entries({ Cat: {}, ...children }).map(([name, fields]) => [name, child(bases[name] ?? 'Pet', name, fields)]),
  );
  const pet = {
    Pet: {
      type: 'object',
      required: ['kind', 'name'],
      properties: { kind: string, name: string },
      discriminator: { propertyName: 'kind' },
    },
  };
  const schemas = {
    ...(options.first ? { ...declared, ...pet } : { ...pet, ...declared }),
    Toys: { type: 'object', ...(!options.open && { additionalProperties: false }), properties: toys },
    ...options.schemas,
  };
  const own = { pet: ref('Pet'), toys: ref('Toys') };
  const payload = {
    type: 'object',
    required: ['pet'],
    properties: options.first ? { ...body, ...own } : { ...own, ...body },
  };
  const content = { 'application/json': { schema: payload } };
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
const located = (changes: Changes) =>
  new Set<Entry>(
    changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]),
  );
const together = (...lists: Changes[]) => located(lists.flat());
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
/** The classification of each entry that has one pointer. */
const verdicts = (changes: Changes, pointer: string) =>
  changes
    .filter((change) => (change.newPointer ?? change.oldPointer) === pointer)
    .map((change) => change.classification);
const rule = (pointer: string, kind: string) => ({ operation: 'POST /pets', kind, pointer, reason: 'Accepted.' });
const diff = async (before: Pets, after: Pets) => diffWire(await pets(before), await pets(after), true).changes;

const ball = component('Toys') + '/properties/ball';
const pointer = { $ref: '#' + ball };
const rope = { $ref: '#' + component('Toys') + '/properties/rope' };
const more = { rope: string, ball: string };
const dogToy = component('Dog') + '/allOf/1/properties/toy';

/** A new property of an open object is a break where the client writes,
 * and its removal is a break where the client reads. */
const narrows = (place: Place, forward: boolean) => (written.includes(place) === forward ? 'breaking' : 'additive');
/** A new property of the closed object `Toys` is no break only where the
 * client writes it. Its removal is a break at each place. */
const widens = (place: Place, forward: boolean) => (written.includes(place) && forward ? 'additive' : 'breaking');
const sites = versions.flatMap((openapi) => places.map((place) => [openapi, place] as const));

// ---- The pointer is in a child that the site reaches by dispatch only.

it.each(sites)(
  'keeps a declaration that only a dispatched child points into (OpenAPI %s, %s)',
  async (openapi, place) => {
    const before: Pets = { openapi, place, children: { Dog: {} } };
    const after: Pets = { openapi, place, children: { Dog: { toy: pointer } }, toys: more };
    const forward = await diff(before, after);
    expect(located(forward)).toEqual(
      new Set([added(narrows(place, true), 'properties', dogToy), added(widens(place, true), 'properties', ball)]),
    );
    const reverse = await diff(after, before);
    expect(located(reverse)).toEqual(
      new Set([
        removed(narrows(place, false), 'properties', dogToy),
        removed(widens(place, false), 'properties', ball),
      ]),
    );
    // One twin has the pointer to a declaration of the two documents. The
    // other twin has the new declaration and no pointer.
    const only: Pets = { openapi, place, children: { Dog: { toy: rope } } };
    const plain: Pets = { openapi, place, children: { Dog: {} }, toys: more };
    expect(located(forward)).toEqual(together(await diff(before, only), await diff(before, plain)));
    expect(located(reverse)).toEqual(together(await diff(only, before), await diff(plain, before)));
  },
);

it('lets an approval of the pointer pass the new declaration in a request', async () => {
  const changes = await diff({ children: { Dog: {} } }, { children: { Dog: { toy: pointer } }, toys: more });
  expect(reviewWireChanges(changes, [rule(dogToy, 'request-body-changed')])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
    unapprovedBreaking: 0,
  });
});

const holders: [string, string, (toy: unknown) => Pets, Pets][] = [
  [
    'a pointer two levels into the declaration',
    component('Toys') + '/properties/box/properties/ball',
    (toy) => ({
      children: {
        Dog: toy ? { toy: { $ref: '#' + component('Toys') + '/properties/box/properties/ball' } } : {},
      },
    }),
    {},
  ],
  [
    'a child of the child',
    ball,
    (toy) => ({ children: { Dog: {}, Puppy: toy ? { toy } : {} }, bases: { Puppy: 'Dog' } }),
    {},
  ],
  ['two children', ball, (toy) => ({ children: { Dog: toy ? { toy } : {}, Fox: toy ? { toy } : {} } }), {}],
  ['the children before the parent', ball, (toy) => ({ first: true, children: { Dog: toy ? { toy } : {} } }), {}],
];

it.each(holders.flatMap(([name, at, form]) => sides.map((place) => [name, place, at, form] as const)))(
  'keeps the declaration for %s (%s)',
  async (name, place, at, form) => {
    const box = (inner: Fields) => ({ type: 'object', additionalProperties: false, properties: inner });
    const deep = name.startsWith('a pointer two levels');
    const before: Pets = {
      place,
      ...form(undefined),
      ...(deep && { toys: { rope: string, box: box({ lid: string }) } }),
    };
    const after: Pets = {
      place,
      ...form(pointer),
      toys: deep ? { rope: string, box: box({ lid: string, ball: string }) } : more,
    };
    for (const forward of [true, false]) {
      const changes = forward ? await diff(before, after) : await diff(after, before);
      expect(verdicts(changes, at)).toEqual([widens(place, forward)]);
      const others = changes.filter((change) => (change.newPointer ?? change.oldPointer) !== at);
      expect(others.length).toBeGreaterThan(0);
      expect(new Set(others.map((change) => change.classification))).toEqual(new Set([narrows(place, forward)]));
    }
  },
);

it.each(sides)('keeps the class of one more edit beside the two (%s)', async (place) => {
  const limit = roots[place] + '/properties/note/maxLength';
  const before: Pets = { place, children: { Dog: {} }, body: { note: string } };
  const after: Pets = {
    place,
    children: { Dog: { toy: pointer } },
    toys: more,
    body: { note: { ...string, maxLength: 5 } },
  };
  expect(located(await diff(before, after))).toEqual(
    new Set([
      added(narrows(place, true), 'properties', dogToy),
      added(widens(place, true), 'properties', ball),
      added(narrows(place, true), 'maxLength', limit),
    ]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([
      removed(narrows(place, false), 'properties', dogToy),
      removed(widens(place, false), 'properties', ball),
      removed(narrows(place, false), 'maxLength', limit),
    ]),
  );
});

it.each(sides)('keeps the declaration beside a new spelling that is no change (%s)', async (place) => {
  // `nick` gets another spelling of the same values, and has no entry.
  const before: Pets = { place, children: { Dog: {} }, body: { nick: { type: ['string', 'null'] } } };
  const after: Pets = {
    place,
    children: { Dog: { toy: pointer } },
    toys: more,
    body: { nick: { anyOf: [string, { type: 'null' }] } },
  };
  expect(located(await diff(before, after))).toEqual(
    new Set([added(narrows(place, true), 'properties', dogToy), added(widens(place, true), 'properties', ball)]),
  );
  expect(located(await diff(after, before))).toEqual(
    new Set([removed(narrows(place, false), 'properties', dogToy), removed(widens(place, false), 'properties', ball)]),
  );
});

it('judges the request and the response of one operation each by its own side', async () => {
  const changes = await diff(
    { both: true, children: { Dog: {} } },
    { both: true, children: { Dog: { toy: pointer } }, toys: more },
  );
  const of = (kind: string) => changes.filter((change) => change.kind === kind);
  expect(located(of('request-body-changed'))).toEqual(
    new Set([added('breaking', 'properties', dogToy), added('additive', 'properties', ball)]),
  );
  expect(located(of('response-body-changed'))).toEqual(
    new Set([added('additive', 'properties', dogToy), added('breaking', 'properties', ball)]),
  );
});

it('reads a pointer to a property whose name has a slash', async () => {
  const at = component('Toys') + '/properties/ba~1ll';
  const before: Pets = { children: { Dog: {} } };
  const after: Pets = { children: { Dog: { toy: { $ref: '#' + at } } }, toys: { rope: string, 'ba/ll': string } };
  expect(located(await diff(before, after))).toEqual(
    new Set([added('breaking', 'properties', dogToy), added('additive', 'properties', at)]),
  );
});

// ---- The site reaches the schema with the pointer by a reference.

const references: [string, string, (toy: unknown) => Pets][] = [
  [
    'a dispatched child that a property names too',
    dogToy,
    (toy) => ({ children: { Dog: toy ? { toy } : {} }, body: { dog: ref('Dog') } }),
  ],
  [
    'a plain component',
    component('Owner') + '/properties/toy',
    (toy) => ({
      body: { owner: ref('Owner') },
      schemas: { Owner: { type: 'object', properties: { name: string, ...(toy ? { toy } : {}) } } },
    }),
  ],
  ['the body', roots.request + '/properties/toy', (toy) => ({ body: toy ? { toy } : {} })],
];

it.each(references.flatMap(([name, at, form]) => sides.map((place) => [name, place, at, form] as const)))(
  'takes the edit with the pointer into the check with the break, for %s (%s)',
  async (_name, place, at, form) => {
    // The removal of `ball` is a break, and the removal of the pointer is
    // no break in a request. The pointer keeps `ball` in the document, so
    // the two go out of the document together.
    const toy = at.replace(roots.request, roots[place]);
    const before: Pets = { place, ...form(undefined) };
    const after: Pets = { place, ...form(pointer), toys: more };
    const forward = await diff(before, after);
    expect(located(forward)).toEqual(
      new Set([added(narrows(place, true), 'properties', toy), added(widens(place, true), 'properties', ball)]),
    );
    const reverse = await diff(after, before);
    expect(located(reverse)).toEqual(
      new Set([removed(narrows(place, false), 'properties', toy), removed(widens(place, false), 'properties', ball)]),
    );
    const only: Pets = { place, ...form(rope) };
    const plain: Pets = { place, ...form(undefined), toys: more };
    expect(located(forward)).toEqual(together(await diff(before, only), await diff(before, plain)));
    expect(located(reverse)).toEqual(together(await diff(only, before), await diff(plain, before)));
  },
);

it('lets an approval of the removed declaration pass the removed pointer in a request', async () => {
  const before: Pets = { children: { Dog: { toy: pointer } }, body: { dog: ref('Dog') }, toys: more };
  const after: Pets = { children: { Dog: {} }, body: { dog: ref('Dog') } };
  expect(reviewWireChanges(await diff(before, after), [rule(ball, 'request-body-changed')])).toMatchObject({
    failed: false,
    approvedBreaking: 1,
    unapprovedBreaking: 0,
  });
});

// ---- Near misses: the declaration has a break of its own.

it.each(sides)('keeps a new property of an open object a break in a request (%s)', async (place) => {
  // `Toys` is open, so a declared `ball` refuses each other type.
  const before: Pets = { place, open: true, children: { Dog: {} } };
  const after: Pets = { place, open: true, children: { Dog: { toy: pointer } }, toys: more };
  const plain: Pets = { place, open: true, children: { Dog: {} }, toys: more };
  const forward = await diff(before, after);
  expect(verdicts(forward, ball)).toEqual([narrows(place, true)]);
  expect(verdicts(forward, ball)).toEqual(verdicts(await diff(before, plain), ball));
  const reverse = await diff(after, before);
  expect(verdicts(reverse, ball)).toEqual([narrows(place, false)]);
  expect(verdicts(reverse, ball)).toEqual(verdicts(await diff(plain, before), ball));
});

it.each(sides)('keeps another type of the declaration a break in each direction (%s)', async (place) => {
  const type = ball + '/type';
  const before: Pets = { place, children: { Dog: {} }, toys: more };
  const after: Pets = { place, children: { Dog: { toy: pointer } }, toys: { rope: string, ball: integer } };
  for (const forward of [true, false]) {
    const changes = forward ? await diff(before, after) : await diff(after, before);
    expect(verdicts(changes, type)).toEqual(['breaking']);
    expect(verdicts(changes, dogToy)).toEqual([narrows(place, forward)]);
  }
});

it('keeps the removal of another property of the closed object a break', async () => {
  // `ball` takes the place of `rope`. A request with `rope` is refused.
  const before: Pets = { children: { Dog: {} } };
  const after: Pets = { children: { Dog: { toy: pointer } }, toys: { ball: string } };
  expect(located(await diff(before, after))).toEqual(
    new Set([
      added('breaking', 'properties', dogToy),
      removed('breaking', 'properties', component('Toys') + '/properties/rope'),
      added('additive', 'properties', ball),
    ]),
  );
});
