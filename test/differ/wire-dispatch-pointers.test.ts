import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });

async function pets(colors: string[], bark = 'string', bird = false, explicit = false, body = 'Pet') {
  const child = (properties: object) => ({ allOf: [ref('Pet'), { type: 'object', properties }] });
  const discriminator = { propertyName: 'kind', ...(explicit && { mapping: { cat: 'Cat', dog: ref('Dog').$ref } }) };
  const schemas = {
    Pet: { type: 'object', required: ['kind'], properties: { kind: string }, discriminator },
    Cat: child({ color: { ...string, enum: colors } }),
    Dog: child({ bark: { type: bark } }),
    ...(bird && { Bird: child({ song: string }) }),
  };
  const content = { 'application/json': { schema: ref(body) } };
  const get = { operationId: 'listPets', responses: { 200: { description: 'OK', content } } };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { get } },
    components: { schemas },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

const color = '/components/schemas/Cat/allOf/1/properties/color/enum';
const bark = '/components/schemas/Dog/allOf/1/properties/bark/type';
const rule = {
  operation: 'GET /pets',
  kind: 'response-body-changed',
  pointer: color,
  reason: 'Readers accept new colors.',
};

it.each([false, true])('locates individual changes in dispatched children (#1032, explicit %s)', async (explicit) => {
  const old = await pets(['black'], 'string', false, explicit);
  const next = await pets(['black', 'white'], 'string', false, explicit);
  const both = await pets(['black', 'white'], 'integer', false, explicit);
  const changes = diffWire(old, next, true).changes;
  expect(changes).toMatchObject([{ keyword: 'enum', oldPointer: color, newPointer: color }]);
  expect(reviewWireChanges(changes, [rule]).failed).toBe(false);
  expect(reviewWireChanges(diffWire(old, both, true).changes, [rule])).toMatchObject({
    failed: true,
    approvedBreaking: 1,
    unapprovedBreaking: 1,
    changes: [
      { keyword: 'enum', newPointer: color, approval: { index: 0 } },
      { keyword: 'type', newPointer: bark, approval: null },
    ],
  });
});

it('locates additions and removals of implicit children even alongside a sibling edit', async () => {
  const old = await pets(['black']);
  const next = await pets(['black', 'white'], 'string', true);
  const bird = '/components/schemas/Bird';
  const changes = diffWire(old, next, true).changes;
  expect(changes).toContainEqual(expect.objectContaining({ newPointer: bird, classification: 'breaking' }));
  expect(reviewWireChanges(changes, [rule])).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 1 });
  expect(diffWire(next, old, true).changes).toContainEqual(
    expect.objectContaining({ oldPointer: bird, classification: 'additive' }),
  );
});

it('does not dispatch through the inherited base when returning a named child directly', async () => {
  const old = await pets(['black'], 'string', false, false, 'Cat');
  const next = await pets(['black', 'white'], 'integer', false, false, 'Cat');
  expect(diffWire(old, next, true).changes).toMatchObject([{ keyword: 'enum', newPointer: color }]);
});

it('keeps a new property that refers to a new child apart from the membership edit', async () => {
  // The response refers to the child directly, and the parent dispatches to it.
  // The revert of the identified breaks removes the child as before.
  const home = async (bird: boolean) => {
    const base = await pets(['black'], 'string', bird);
    const properties = { pet: ref('Pet'), ...(bird && { best: ref('Bird') }) };
    Object.assign(base.doc.components.schemas, { Home: { type: 'object', properties } });
    base.doc.paths['/pets'].get.responses[200].content['application/json'].schema = ref('Home');
    return base;
  };
  const changes = diffWire(await home(false), await home(true), true).changes;
  expect(changes.map((change) => [change.classification, change.keyword, change.newPointer])).toEqual([
    ['breaking', 'schemas', '/components/schemas/Bird'],
    ['additive', 'properties', '/components/schemas/Home/properties/best'],
  ]);
  const child = { ...rule, pointer: '/components/schemas/Bird' };
  expect(reviewWireChanges(changes, [child])).toMatchObject({ failed: false, approvedBreaking: 1 });
});
