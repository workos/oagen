import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const root = '/paths/~1pets/post/requestBody/content/application~1json/schema';

async function request(added: boolean, components: boolean, openapi: string) {
  const names = added ? ['bird', 'cat', 'dog'] : ['cat', 'dog'];
  const ref = (name: string) => '#/components/schemas/' + name;
  const variant = (name: string) => ({
    type: 'object',
    additionalProperties: false,
    required: ['version', 'kind'],
    properties: {
      version: { ...string, enum: ['v1'] },
      kind: openapi === '3.1.0' ? { const: name } : { ...string, enum: [name] },
      name: string,
      ...(!added || name !== 'dog' ? { collar: string } : {}),
    },
  });
  const mapping = Object.fromEntries(names.map((name) => [name, ref(name)]));
  const schemas = Object.fromEntries(names.map((name) => [name, variant(name)]));
  const schema = {
    oneOf: names.map((name) => (components ? { $ref: ref(name) } : variant(name))),
    ...(components && { discriminator: { propertyName: 'kind', mapping } }),
  };
  const requestBody = { content: { 'application/json': { schema } } };
  const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'OK' } } };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    ...(components && { components: { schemas } }),
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it.each([
  [false, '3.1.0'],
  [false, '3.0.3'],
  [true, '3.1.0'],
  [true, '3.0.3'],
] as const)('pairs a changed variant after an insertion (#1030, components %s, %s)', async (components, version) => {
  const before = await request(false, components, version);
  const after = await request(true, components, version);
  const changes = diffWire(before, after, true).changes;
  const pointer = (components ? '/components/schemas/dog' : root + '/oneOf/1') + '/properties/collar';
  expect(changes).toContainEqual(
    expect.objectContaining({ keyword: 'properties', oldPointer: pointer, classification: 'breaking' }),
  );
  expect(changes).toContainEqual(expect.objectContaining({ keyword: 'oneOf', classification: 'additive' }));
  const rule = {
    operation: 'POST /pets',
    kind: 'request-body-changed',
    pointer,
    reason: 'Dogs no longer wear collars.',
  };
  expect(reviewWireChanges(changes, [rule])).toMatchObject({ failed: false, approvedBreaking: 1 });
  const reverse = diffWire(after, before, true).changes;
  expect(reverse).toContainEqual(
    expect.objectContaining({ keyword: 'properties', newPointer: pointer, classification: 'additive' }),
  );
  expect(reverse).toContainEqual(expect.objectContaining({ keyword: 'oneOf', classification: 'breaking' }));
});

it.each([false, true])('resolves a nested variant pointer (existing owner %s)', async (existing) => {
  const before = await request(false, true, '3.1.0');
  const after = await request(true, true, '3.1.0');
  if (existing) Object.assign(before.doc.components!.schemas, { New: { type: 'object', properties: {} } });
  const original = structuredClone(before.doc);
  const schemas = after.doc.components!.schemas;
  const union = after.doc.paths['/pets'].post.requestBody.content['application/json'].schema;
  const ref = '#/components/schemas/New/properties/bird';
  Object.assign(schemas, { New: { type: 'object', properties: { bird: schemas.bird } } });
  delete schemas.bird;
  union.oneOf[0] = { $ref: ref };
  union.discriminator!.mapping.bird = ref;
  const changes = diffWire(before, after, true).changes;
  expect(changes).toContainEqual(expect.objectContaining({ keyword: 'oneOf', classification: 'additive' }));
  expect(before.doc).toEqual(original);
  expect(changes.filter(({ classification }) => classification === 'breaking')).toMatchObject([
    { oldPointer: '/components/schemas/dog/properties/collar' },
  ]);
});

interface Zoo {
  /** Add the bird variant, which points into the Zoo component. */
  bird?: boolean;
  /** Keep the collar of the dog variant. */
  collar?: boolean;
  /** Declare `zoo` in the body: 'first' puts it before `pet`. */
  zoo?: boolean | 'first';
  response?: boolean;
  /** Limit the `name` of the body, which is additive for a response. */
  limit?: boolean;
}

/** A body whose union gets a variant that points into `Zoo`, a component
 * that the same body can also use as a property. */
async function zoo(openapi: string, { bird, collar = true, zoo = true, response, limit }: Zoo = {}) {
  const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
  const variant = (name: string, withCollar = true) => ({
    type: 'object',
    additionalProperties: false,
    required: ['kind'],
    properties: {
      kind: openapi === '3.1.0' ? { const: name } : { ...string, enum: [name] },
      ...(withCollar && { collar: string }),
    },
  });
  const pointer = { $ref: '#/components/schemas/Zoo/properties/bird' };
  const pet = { oneOf: [...(bird ? [pointer] : []), ref('cat'), ref('dog')] };
  const name = { ...string, ...(limit && { maxLength: 5 }) };
  const properties = zoo === 'first' ? { zoo: ref('Zoo'), pet, name } : { pet, ...(zoo && { zoo: ref('Zoo') }), name };
  const schema = { type: 'object', required: ['pet'], properties };
  const content = { 'application/json': { schema } };
  const schemas = {
    cat: variant('cat'),
    dog: variant('dog', collar),
    Zoo: { type: 'object', additionalProperties: false, properties: { ...(bird && { bird: variant('bird') }) } },
  };
  const post = {
    operationId: 'createPet',
    ...(!response && { requestBody: { content } }),
    responses: { 200: { description: 'OK', ...(response && { content }) } },
  };
  const doc = { openapi, info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } }, components: { schemas } };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

const collar = '/components/schemas/dog/properties/collar';
const birdProperty = '/components/schemas/Zoo/properties/bird';
const located = (changes: ReturnType<typeof diffWire>['changes']) =>
  changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);

it.each([
  ['3.0.3', true],
  ['3.1.0', true],
  ['3.0.3', 'first'],
  ['3.1.0', 'first'],
] as const)('keeps a declaration that a new variant points into (OpenAPI %s, zoo %s)', async (openapi, place) => {
  const before = await zoo(openapi, { zoo: place });
  const after = await zoo(openapi, { zoo: place, bird: true, collar: false });
  const changes = diffWire(before, after, true).changes;
  expect(new Set(located(changes))).toEqual(
    new Set([
      ['breaking', 'properties', collar, undefined],
      ['additive', 'oneOf', root + '/properties/pet/oneOf', root + '/properties/pet/oneOf'],
      ['additive', 'properties', undefined, birdProperty],
    ]),
  );
  const rule = { operation: 'POST /pets', kind: 'request-body-changed', pointer: collar, reason: 'No collars.' };
  expect(reviewWireChanges(changes, [rule])).toMatchObject({ failed: false, approvedBreaking: 1 });
  // The removal of a variant and of a property of a closed object breaks a request.
  expect(new Set(located(diffWire(after, before, true).changes))).toEqual(
    new Set([
      ['additive', 'properties', undefined, collar],
      ['breaking', 'oneOf', root + '/properties/pet/oneOf', root + '/properties/pet/oneOf'],
      ['breaking', 'properties', birdProperty, undefined],
    ]),
  );
});

it.each(['3.0.3', '3.1.0'])('keeps the results of the smaller changes (OpenAPI %s)', async (openapi) => {
  const before = await zoo(openapi);
  const added = diffWire(before, await zoo(openapi, { bird: true }), true).changes;
  expect(located(added)).toEqual([
    ['additive', 'oneOf', root + '/properties/pet/oneOf', root + '/properties/pet/oneOf'],
    ['additive', 'properties', undefined, birdProperty],
  ]);
  const apart = diffWire(
    await zoo(openapi, { zoo: false }),
    await zoo(openapi, { zoo: false, bird: true, collar: false }),
    true,
  );
  expect(located(apart.changes)).toEqual([
    ['breaking', 'properties', collar, undefined],
    ['additive', 'oneOf', root + '/properties/pet/oneOf', root + '/properties/pet/oneOf'],
  ]);
});

it.each([true, 'first'] as const)(
  'reverts the declaration with its variant for the remaining edits (zoo %s)',
  async (place) => {
    // A response that returns the new variant breaks a reader. The limit
    // on `name` does not, and it must stay additive beside the breaks.
    const before = await zoo('3.1.0', { zoo: place, response: true });
    const after = await zoo('3.1.0', { zoo: place, response: true, bird: true, limit: true });
    const body = '/paths/~1pets/post/responses/200/content/application~1json/schema';
    expect(new Set(located(diffWire(before, after, true).changes))).toEqual(
      new Set([
        ['breaking', 'oneOf', body + '/properties/pet/oneOf', body + '/properties/pet/oneOf'],
        ['breaking', 'properties', undefined, birdProperty],
        ['additive', 'maxLength', undefined, body + '/properties/name/maxLength'],
      ]),
    );
  },
);
