import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { unionVariantsOf } from '../../src/ir/union-component.js';
import { expandDocUrls } from '../../src/utils/expand-doc-urls.js';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire } from '../../src/differ/wire.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const type = { type: 'string' };
const parent = { type: 'object', properties: { kind: type, name: type }, required: ['kind', 'name'] };
const child = (name: string, base = 'Pet') => ({
  allOf: [ref(base), { type: 'object', properties: { [name]: type }, required: [name] }],
});

async function pets(
  side: 'request' | 'response',
  names: string[],
  mapping?: Record<string, string>,
  openapi = '3.1.0',
  alias?: 'body' | 'base',
) {
  const schemas = {
    Pet: { ...parent, discriminator: { propertyName: 'kind', ...(mapping && { mapping }) } },
    ...Object.fromEntries(
      names.map((name) => [name, child(name === 'Dog' ? 'bark' : 'meow', alias === 'base' ? 'Alias' : 'Pet')]),
    ),
    ...(alias && { Alias: { ...ref('PetAlias'), description: 'Pets' }, PetAlias: ref('Pet') }),
    Other: { ...parent },
  };
  const content = { 'application/json': { schema: ref(alias === 'body' ? 'Alias' : 'Pet') } };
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
  expect(unionVariantsOf(structuredClone(model))).toBeUndefined();
  expect(model.discriminator).toEqual({
    allOfParent: true,
    property: 'kind',
    mapping: { pet_cat: 'Kitten', dog: 'Dog', puppy: 'Dog' },
  });
  expect(spec.models.find((m) => m.name === 'Dog')?.discriminator).toBeUndefined();
});

describe.each(['request', 'response'] as const)('parent dispatch on a %s', (side) => {
  it.each(['body', 'base'] as const)('follows an annotated alias at the %s', async (alias) => {
    const before = await pets(side, ['Cat', 'Dog'], { cat: ref('Cat').$ref }, '3.1.0', alias);
    const after = await pets(side, ['Cat', 'Dog'], { kitty: ref('Cat').$ref }, '3.1.0', alias);
    expect(before.spec.models.find((m) => m.name === 'Pet')?.discriminator?.mapping).toEqual({
      cat: 'Cat',
      Dog: 'Dog',
    });
    expect(diffSpecs(before.spec, after.spec).changes).toContainEqual(
      expect.objectContaining({ name: 'Pet', kind: 'model-modified', classification: 'breaking' }),
    );
    expect(diffWire(before, after).changes).toMatchObject([
      { kind: side + '-body-changed', classification: 'breaking' },
    ]);
  });
  it('reads the direction through an alias chain when a child is added or removed', async () => {
    const fewer = await pets(side, ['Dog'], undefined, '3.1.0', 'body');
    const more = await pets(side, ['Cat', 'Dog'], undefined, '3.1.0', 'body');
    const [before, after] = side === 'request' ? [fewer, more] : [more, fewer];
    expect(diffSpecs(before.spec, after.spec).changes).toContainEqual(
      expect.objectContaining({ name: 'Pet', kind: 'model-modified', classification: 'additive' }),
    );
    const url = 'https://example.com/docs';
    expect(diffSpecs(expandDocUrls(before.spec, url), expandDocUrls(after.spec, url)).changes).toEqual(
      diffSpecs(before.spec, after.spec).changes,
    );
    expect(diffWire(before, after).changes).toMatchObject([
      { kind: side + '-body-changed', classification: 'additive' },
    ]);
  });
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

it('recognizes a named child through a nested allOf wrapper', () => {
  const doc = (tag: string) => ({
    components: {
      schemas: {
        Pet: { ...parent, discriminator: { propertyName: 'kind', mapping: { [tag]: 'Cat' } } },
        Cat: { allOf: [{ allOf: [ref('Pet')] }, { properties: { sound: type } }] },
      },
    },
  });
  expect(schemaVerdict(doc('cat'), ref('Pet'), doc('kitty'), ref('Pet'), 'request')).toBe('breaking');
});

async function hierarchy(side: 'request' | 'response', openapi: string, descendant?: string, explicitTag?: string) {
  const mapping = explicitTag ? { cat: 'Cat', [explicitTag]: ref('Fish').$ref } : undefined;
  const schemas = {
    ...(descendant && { [descendant]: child('tiny', 'CatAlias') }),
    CatAlias: ref('Cat'),
    Cat: child('meow'),
    Dog: child('bark'),
    Fish: { type: 'object', properties: { kind: type, fins: type } },
    Pet: { ...parent, discriminator: { propertyName: 'kind', ...(mapping && { mapping }) } },
  };
  const content = { 'application/json': { schema: ref('Pet') } };
  const post = {
    operationId: 'createPet',
    ...(side === 'request' && { requestBody: { content } }),
    responses: { 201: { description: 'Created', ...(side === 'response' && { content }) } },
  };
  const doc = { openapi, info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } }, components: { schemas } };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

describe.each(['request', 'response'] as const)('descendant and explicit mappings on a %s', (side) => {
  it.each(['3.0.3', '3.1.0'])('compares all levels of the hierarchy under %s', async (openapi) => {
    const base = await hierarchy(side, openapi);
    const kitten = await hierarchy(side, openapi, 'Kitten');
    const cub = await hierarchy(side, openapi, 'Cub');
    const fish = await hierarchy(side, openapi, 'Kitten', 'fish');
    const trout = await hierarchy(side, openapi, 'Kitten', 'trout');
    expect(fish.spec.models.find((model) => model.name === 'Pet')?.discriminator?.mapping).toEqual({
      cat: 'Cat',
      Dog: 'Dog',
      Kitten: 'Kitten',
      fish: 'Fish',
    });
    for (const [before, after, classification] of [
      [base, kitten, side === 'request' ? 'additive' : 'breaking'],
      [kitten, base, side === 'request' ? 'breaking' : 'additive'],
      [kitten, cub, 'breaking'],
      [fish, trout, 'breaking'],
    ] as const) {
      expect(diffSpecs(before.spec, after.spec).changes).toContainEqual(
        expect.objectContaining({
          name: 'Pet',
          kind: 'model-modified',
          classification,
          variantChanges: [expect.objectContaining({ kind: 'discriminator-changed', classification })],
        }),
      );
      expect(diffWire(before, after, true).changes).toMatchObject([{ kind: side + '-body-changed', classification }]);
    }
  });
});

it.each(['3.0.3', '3.1.0'])('keeps an inherited discriminator field before the first child in %s', async (openapi) => {
  async function endpoint(withChild: boolean) {
    const schemas = {
      Base: parent,
      BaseAlias: ref('Base'),
      Pet: { allOf: [ref('BaseAlias')], discriminator: { propertyName: 'kind' } },
      ...(withChild && { Cat: child('meow') }),
    };
    const requestBody = { content: { 'application/json': { schema: ref('Pet') } } };
    const post = { operationId: 'createPet', requestBody, responses: { 204: { description: 'OK' } } };
    const doc = {
      openapi,
      info: { title: 'Pets', version: '1' },
      paths: { '/pets': { post } },
      components: { schemas },
    };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
    return { doc, spec };
  }
  const before = await endpoint(false);
  const after = await endpoint(true);
  expect(before.spec.models.find((model) => model.name === 'Pet')?.discriminator?.mapping).toEqual({});
  expect(diffSpecs(before.spec, after.spec).changes).toContainEqual(
    expect.objectContaining({
      name: 'Pet',
      classification: 'additive',
      variantChanges: [expect.objectContaining({ kind: 'discriminator-changed', classification: 'additive' })],
    }),
  );
  expect(diffWire(before, after, true).changes).toMatchObject([
    { kind: 'request-body-changed', classification: 'additive' },
  ]);
});

it.each(['3.0.3', '3.1.0'])('follows wrapped parents without dispatching a named child in %s', (openapi) => {
  const doc = (value: string) => ({
    openapi,
    components: {
      schemas: {
        Pet: { ...parent, discriminator: { propertyName: 'kind', mapping: { [value]: 'Cat' } } },
        Alias: ref('Pet'),
        Cat: child('meow'),
      },
    },
  });
  const before = doc('cat');
  const after = doc('kitty');
  for (const schema of [{ allOf: [ref('Pet')] }, { allOf: [{ allOf: [ref('Alias')] }, { maxProperties: 8 }] }]) {
    expect(schemaVerdict(before, schema, after, schema, 'request')).toBe('breaking');
    expect(schemaVerdict(before, schema, after, schema, 'response')).toBe('breaking');
  }
  expect(
    schemaVerdict(before, before.components.schemas.Cat, after, after.components.schemas.Cat, 'request'),
  ).toBeUndefined();
  for (const schema of [ref('Cat'), { allOf: [ref('Cat')] }]) {
    expect(schemaVerdict(before, schema, after, schema, 'request')).toBeUndefined();
  }
});

it.each(['kind', 'size'])('matches multiple wrapped parents independently of order with second field %s', (second) => {
  function doc(firstTag = 'cat', secondTag = 'small') {
    const base = (propertyName: string, tag: string, name: string) => ({
      type: 'object',
      properties: { [propertyName]: type },
      discriminator: { propertyName, mapping: { [tag]: name } },
    });
    return {
      openapi: '3.1.0',
      components: {
        schemas: {
          Pet: base('kind', firstTag, 'Cat'),
          Cat: child('meow'),
          Size: base(second, secondTag, 'Small'),
          Small: child('height', 'Size'),
        },
      },
    };
  }
  const before = { allOf: [ref('Pet'), ref('Size')] };
  const reordered = { allOf: [ref('Size'), ref('Pet')] };
  for (const side of ['request', 'response'] as const) {
    expect(schemaVerdict(doc(), before, doc(), reordered, side)).toBeUndefined();
    for (const next of [doc('kitty'), doc('cat', 'tiny')]) {
      expect(schemaVerdict(doc(), before, next, before, side)).toBe('breaking');
      expect(schemaVerdict(doc(), before, next, reordered, side)).toBe('breaking');
    }
  }
});

it('reserves a distinct compatible table for each parent sharing the same tag field', () => {
  function doc(left: string[], right: string[]) {
    const base = (tags: string[]) => ({
      ...parent,
      discriminator: { propertyName: 'kind', mapping: Object.fromEntries(tags.map((tag) => [tag, 'Target'])) },
    });
    return { openapi: '3.1.0', components: { schemas: { Left: base(left), Right: base(right), Target: parent } } };
  }
  const pair = { allOf: [ref('Left'), ref('Right')] };
  const reversed = { allOf: [ref('Right'), ref('Left')] };
  const overlap = doc(['a'], ['a', 'b']);
  expect(schemaVerdict(overlap, pair, overlap, reversed, 'request')).toBeUndefined();
  expect(schemaVerdict(doc(['a'], ['a']), pair, doc(['a'], ['b']), pair, 'request')).toBe('breaking');
});

it('ignores redundant dispatch requirements while preserving changes to distinct targets', () => {
  function doc(other = type) {
    const base = (target: string) => ({
      ...parent,
      discriminator: { propertyName: 'kind', mapping: { a: target } },
    });
    return {
      openapi: '3.1.0',
      components: {
        schemas: {
          Left: base('Target'),
          Right: base('Target'),
          Copy: base('Other'),
          Target: { type: 'object', properties: { name: type } },
          Other: { type: 'object', properties: { name: other } },
        },
      },
    };
  }
  const single = { allOf: [ref('Left')] };
  const copy = { allOf: [ref('Left'), ref('Copy')] };
  for (const side of ['request', 'response'] as const) {
    for (const double of [copy, { allOf: [ref('Right'), ref('Left')] }]) {
      expect(schemaVerdict(doc(), single, doc(), double, side)).toBeUndefined();
      expect(schemaVerdict(doc(), double, doc(), single, side)).toBeUndefined();
    }
    expect(schemaVerdict(doc(), single, doc({ type: 'integer' }), copy, side)).toBe('breaking');
  }
});
