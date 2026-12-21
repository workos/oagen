import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire } from '../../src/differ/wire.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const variant = { type: 'object', properties: { kind: { type: 'string' } }, required: ['kind'] };

interface Options {
  mapping?: Record<string, string>;
  keyword?: 'oneOf' | 'anyOf';
  plain?: boolean;
  pin?: object;
  inline?: boolean;
  named?: boolean;
  transform?: (name: string, key?: string) => string;
}

async function pets(side: 'request' | 'response', name: string, options: Options = {}) {
  const { mapping, pin, inline, named, transform } = options;
  const first = pin ? { ...variant, properties: { kind: pin } } : variant;
  const union = {
    [options.keyword ?? 'oneOf']: [inline ? { ...first, title: name } : ref(name), ref('Dog')],
    ...(options.plain ? {} : { discriminator: { propertyName: 'kind', ...(mapping ? { mapping } : {}) } }),
  };
  const schema = named ? ref('Pet') : union;
  const content = { 'application/json': { schema } };
  // Leave Cat declared to isolate the operation verdict from the SDK
  // break that removing the component would report in its own right.
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          ...(side === 'request' ? { requestBody: { content } } : {}),
          responses: { 201: { description: 'Created', ...(side === 'response' ? { content } : {}) } },
        },
      },
    },
    components: {
      schemas: { Cat: first, Dog: variant, ...(inline ? {} : { [name]: first }), ...(named ? { Pet: union } : {}) },
    },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
    transformSpec: () => doc,
    schemaNameTransform: transform,
  });
  return { doc, spec };
}

describe.each(['request', 'response'] as const)('implicit values in a %s (#949)', (side) => {
  it('breaks when a shape-equivalent component has a different implicit value', async () => {
    const old = await pets(side, 'Cat');
    const after = await pets(side, 'Feline');
    expect(diffSpecs(old.spec, after.spec).changes).toContainEqual(
      expect.objectContaining({ kind: 'operation-modified', classification: 'breaking' }),
    );
    expect(diffWire(old, after).summary.breaking).toBe(1);
  });

  it('applies the same rule to an anyOf without inventing a discriminator', async () => {
    const keyword = 'anyOf';
    const old = await pets(side, 'Cat', { keyword });
    const after = await pets(side, 'Feline', { keyword });
    expect(diffSpecs(old.spec, after.spec).summary.breaking).toBe(1);
    expect(diffWire(old, after).summary.breaking).toBe(1);

    const plainOld = await pets(side, 'Cat', { keyword, plain: true });
    const plainAfter = await pets(side, 'Feline', { keyword, plain: true });
    expect(diffSpecs(plainOld.spec, plainAfter.spec).summary.breaking).toBe(0);
    expect(diffWire(plainOld, plainAfter).changes).toEqual([]);
  });

  it('keeps the old value through a partial explicit mapping', async () => {
    const old = await pets(side, 'Cat');
    const after = await pets(side, 'Feline', { mapping: { Cat: ref('Feline').$ref } });
    expect(diffWire(old, after).changes).toEqual([]);
    expect(diffSpecs(old.spec, after.spec).summary.breaking).toBe(0);
  });

  it('uses the original key even when both variants get the same SDK name', async () => {
    const transform = (name: string, key?: string) => (key?.startsWith('pet_') ? 'Kitten' : name);
    const old = await pets(side, 'pet_cat', { transform });
    const renamed = await pets(side, 'pet_feline', { transform });
    const mapped = await pets(side, 'pet_feline', { transform, mapping: { pet_cat: 'pet_feline' } });
    expect(diffSpecs(old.spec, renamed.spec).summary.breaking).toBe(1);
    expect(diffSpecs(old.spec, mapped.spec).changes).toEqual([]);
    expect(diffWire(old, mapped).changes).toEqual([]);
  });

  it('honors an explicit value without adding the new component name as an alias', async () => {
    const old = await pets(side, 'Cat', { mapping: { kitten: 'Cat' } });
    const kept = await pets(side, 'Feline', { mapping: { kitten: ref('Feline').$ref } });
    const lost = await pets(side, 'Feline', { mapping: { kitty: ref('Feline').$ref } });
    expect(diffSpecs(old.spec, kept.spec).summary.breaking).toBe(0);
    expect(diffWire(old, kept).changes).toEqual([]);
    expect(diffSpecs(old.spec, lost.spec).summary.breaking).toBe(1);
    expect(diffWire(old, lost).summary.breaking).toBe(1);
  });

  it('uses a pinned value even beside an unpinned sibling', async () => {
    const pin = { type: 'string', const: 'kitten' };
    const old = await pets(side, 'Cat', { pin });
    const after = await pets(side, 'Feline', { pin });
    expect(diffSpecs(old.spec, after.spec).summary.breaking).toBe(0);
    expect(diffWire(old, after).changes).toEqual([]);
  });

  it('keeps a pinned value when a component is inlined', async () => {
    const pin = { type: 'string', enum: ['kitten'] };
    const old = await pets(side, 'Cat', { pin });
    const after = await pets(side, 'Feline', { pin, inline: true });
    expect(diffSpecs(old.spec, after.spec).summary.breaking).toBe(0);
    expect(diffWire(old, after).summary.breaking).toBe(0);
  });

  it('does not use the title of an inline variant as a wire value', async () => {
    const old = await pets(side, 'Kitten', { inline: true });
    const after = await pets(side, 'Feline', { inline: true });
    expect(diffSpecs(old.spec, after.spec).changes).not.toContainEqual(
      expect.objectContaining({ kind: 'operation-modified', classification: 'breaking' }),
    );
    expect(diffWire(old, after).summary).toEqual({ breaking: 0, additive: 0, documentation: 1 });
  });

  it('compares all explicit aliases in the direction of the message', async () => {
    const old = await pets(side, 'Cat');
    const after = await pets(side, 'Cat', { mapping: { Cat: 'Cat', kitten: 'Cat' } });
    expect(diffWire(old, after).summary).toMatchObject(side === 'request' ? { additive: 1 } : { breaking: 1 });
    expect(diffWire(after, old).summary).toMatchObject(side === 'request' ? { breaking: 1 } : { additive: 1 });
  });
});

it('identifies a named union’s variants by their component keys under a name transform', async () => {
  const options = { named: true, transform: (name: string) => 'Sdk' + name };
  const old = await pets('response', 'pet_cat', options);
  const after = await pets('response', 'pet_feline', options);
  expect(diffSpecs(old.spec, after.spec).changes).toContainEqual(
    expect.objectContaining({
      kind: 'model-modified',
      classification: 'breaking',
      variantChanges: [
        expect.objectContaining({ kind: 'variant-added', discriminator: { property: 'kind', value: 'pet_feline' } }),
        expect.objectContaining({ kind: 'variant-removed', discriminator: { property: 'kind', value: 'pet_cat' } }),
      ],
    }),
  );
  expect(diffWire(old, after).summary.breaking).toBe(1);
});
