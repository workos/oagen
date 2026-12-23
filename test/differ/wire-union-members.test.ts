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
