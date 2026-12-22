import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire } from '../../src/differ/wire.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const type = { type: 'string' };
const parent = { type: 'object', properties: { kind: type, name: type }, required: ['kind', 'name'] };
const child = (name: string) => ({
  allOf: [ref('Pet'), { type: 'object', properties: { [name]: type }, required: [name] }],
});

async function pets(
  side: 'request' | 'response',
  names: string[],
  mapping?: Record<string, string>,
  openapi = '3.1.0',
) {
  const schemas = {
    Pet: { ...parent, discriminator: { propertyName: 'kind', ...(mapping && { mapping }) } },
    ...Object.fromEntries(names.map((name) => [name, child(name === 'Dog' ? 'bark' : 'meow')])),
    Other: { ...parent },
  };
  const content = { 'application/json': { schema: ref('Pet') } };
  const post = {
    operationId: 'createPet',
    ...(side === 'request' && { requestBody: { content } }),
    responses: { 201: { description: 'Created', ...(side === 'response' && { content }) } },
  };
  const doc = { openapi, info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } }, components: { schemas } };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
    transformSpec: () => doc,
    schemaNameTransform: (clean, key) => (key === 'pet_cat' ? 'Kitten' : clean),
  });
  return { doc, spec };
}

it('keeps the parent fields, completes partial mappings and preserves raw tags (#991)', async () => {
  const { spec } = await pets('request', ['pet_cat', 'Dog'], { dog: 'Dog', puppy: ref('Dog').$ref });
  const model = spec.models.find((m) => m.name === 'Pet')!;
  expect(model.fields.map((f) => f.name)).toEqual(['kind', 'name']);
  expect(model.variants).toBeUndefined();
  expect(model.discriminator).toEqual({ property: 'kind', mapping: { pet_cat: 'Kitten', dog: 'Dog', puppy: 'Dog' } });
  expect(spec.models.find((m) => m.name === 'Dog')?.discriminator).toBeUndefined();
});

describe.each(['request', 'response'] as const)('parent dispatch on a %s', (side) => {
  it.each(['3.0.3', '3.1.0'])('reports a changed explicit value and an implicit rename under %s', async (openapi) => {
    const a = await pets(side, ['Cat', 'Dog'], { cat: ref('Cat').$ref }, openapi);
    const b = await pets(side, ['Cat', 'Dog'], { kitty: ref('Cat').$ref }, openapi);
    const initial = await pets(side, ['Cat', 'Dog'], undefined, openapi);
    const renamed = await pets(side, ['Feline', 'Dog'], undefined, openapi);
    for (const [before, after] of [
      [a, b],
      [initial, renamed],
    ]) {
      expect(diffSpecs(before.spec, after.spec).changes).toContainEqual(
        expect.objectContaining({ name: 'Pet', kind: 'model-modified', classification: 'breaking' }),
      );
      expect(diffWire(before, after).changes).toMatchObject([
        { kind: side + '-body-changed', classification: 'breaking' },
      ]);
    }
  });
  it.each([{ existing: [] }, { existing: ['Dog'] }])(
    'checks additions and removals by direction with $existing',
    async ({ existing }) => {
      const a = await pets(side, existing);
      const b = await pets(side, [...existing, 'Cat']);
      for (const [before, after, classification] of [
        [a, b, side === 'request' ? 'additive' : 'breaking'],
        [b, a, side === 'request' ? 'breaking' : 'additive'],
      ] as const) {
        const sdk = diffSpecs(before.spec, after.spec);
        expect(sdk.changes).toContainEqual(
          expect.objectContaining({
            name: 'Pet',
            kind: 'model-modified',
            classification,
            variantChanges: [expect.objectContaining({ kind: 'discriminator-changed', classification })],
          }),
        );
        expect(diffWire(before, after).changes).toMatchObject([{ kind: side + '-body-changed', classification }]);
      }
    },
  );
  it('does not require disjoint children or let sibling order change dispatch', async () => {
    const a = await pets(side, ['Cat', 'Feline']);
    const b = await pets(side, ['Feline', 'Cat']);
    expect(diffSpecs(a.spec, b.spec).changes).toEqual([]);
    expect(diffWire(a, b).changes).toEqual([]);
    expect(schemaVerdict(a.doc, ref('Cat'), b.doc, ref('Cat'), side)).toBeUndefined();
  });
});

it('follows a mapping alias and compares the selected child, including recursive fields', () => {
  const before = {
    ...parent,
    discriminator: { propertyName: 'kind', mapping: { kitten: 'Alias' } },
  };
  const doc = (base: object, sound: object) => ({
    openapi: '3.1.0',
    components: {
      schemas: {
        Pet: base,
        Alias: ref('Cat'),
        Cat: { allOf: [ref('Pet'), { properties: { sound, friend: ref('Pet') } }] },
      },
    },
  });
  const old = doc(before, type);
  const after = doc({ ...before, discriminator: { propertyName: 'kind', mapping: { kitten: 'Cat' } } }, type);
  const changed = doc(before, { type: 'number' });
  expect(schemaVerdict(old, ref('Pet'), after, ref('Pet'), 'request')).toBeUndefined();
  expect(schemaVerdict(old, ref('Pet'), changed, ref('Pet'), 'request')).toBe('breaking');
});
