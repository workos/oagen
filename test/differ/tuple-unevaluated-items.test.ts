import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const tuple = { type: 'array', prefixItems: [string] };
const closed = { ...tuple, unevaluatedItems: false };

async function parse(tags: unknown, side: 'request' | 'response') {
  const content = { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } };
  const post = {
    operationId: 'createPet',
    ...(side === 'request' && { requestBody: { content } }),
    responses: { 201: { description: 'Created', ...(side === 'response' && { content }) } },
  };
  const Pet = { type: 'object', properties: { tags } };
  return parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
    transformSpec: () => ({
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1' },
      paths: { '/pets': { post } },
      components: { schemas: { Pet, Label: { title: 'Labels' } } },
    }),
  });
}

it.each(['request', 'response'] as const)('keeps an annotated %s tuple closed (#1025)', async (side) => {
  const annotated = await parse({ ...closed, allOf: [{ title: 'Labels' }] }, side);
  for (const tags of [
    closed,
    { ...tuple, items: false },
    { ...closed, allOf: [{ $ref: '#/components/schemas/Label' }] },
  ]) {
    const other = await parse(tags, side);
    expect(diffSpecs(other, annotated).changes).toEqual([]);
    expect(diffSpecs(annotated, other).changes).toEqual([]);
  }
});

it.each(['request', 'response'] as const)(
  'classifies a wider %s tuple by the extra positions it admits',
  async (side) => {
    const short = await parse(closed, side);
    for (const tags of [
      { ...closed, contains: integer, minContains: 0 },
      { ...closed, allOf: [{ prefixItems: [string, integer] }] },
    ]) {
      const wide = await parse(tags, side);
      const [before, after] = side === 'request' ? [short, wide] : [wide, short];
      expect(diffSpecs(before, after).changes).toMatchObject([{ classification: 'additive' }]);
      expect(diffSpecs(after, before).changes).toMatchObject([{ classification: 'breaking' }]);
    }
  },
);

it('still reports an independent limit on a closed tuple', async () => {
  const before = await parse(closed, 'request');
  const after = await parse({ ...closed, allOf: [{ minItems: 1 }] }, 'request');
  expect(diffSpecs(before, after).changes).toMatchObject([
    {
      fieldChanges: [
        { kind: 'field-constraints-changed', classification: 'breaking', newConstraints: { minItems: 1 } },
      ],
    },
  ]);
});

it('preserves the tuple when an annotation repeats the array type', async () => {
  const before = await parse(closed, 'request');
  const after = await parse({ ...closed, allOf: [{ type: 'array', title: 'Labels' }] }, 'request');
  expect(diffSpecs(before, after).changes).toEqual([]);
  expect(diffSpecs(after, before).changes).toEqual([]);
});

it.each(['request', 'response'] as const)(
  'keeps a %s tuple closed beside union branches that evaluate no later item',
  async (side) => {
    for (const tags of [
      { ...closed, anyOf: [{ maxItems: 5 }, { minItems: 0 }] },
      { ...closed, anyOf: [{ contains: false, minContains: 0 }, { prefixItems: [string] }] },
    ]) {
      const united = await parse(tags, side);
      for (const plain of [closed, { ...tuple, items: false }]) {
        const other = await parse(plain, side);
        expect(diffSpecs(other, united).changes).toEqual([]);
        expect(diffSpecs(united, other).changes).toEqual([]);
      }
    }
  },
);

it.each(['request', 'response'] as const)(
  'reports only the keywords of a %s conditional or contains that evaluates no item',
  async (side) => {
    const plain = await parse(closed, side);
    for (const keywords of [
      // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema.
      { if: { minItems: 1 }, then: { title: 'Labels' } },
      { contains: false, minContains: 0 },
    ]) {
      const extended = await parse({ ...closed, ...keywords }, side);
      const change = { kind: 'field-constraints-changed', fieldName: 'tags', classification: 'additive' };
      expect(diffSpecs(plain, extended).changes).toMatchObject([
        { classification: 'additive', fieldChanges: [{ ...change, newConstraints: keywords }] },
      ]);
      expect(diffSpecs(extended, plain).changes).toMatchObject([
        { classification: 'additive', fieldChanges: [{ ...change, oldConstraints: keywords }] },
      ]);
    }
  },
);

it.each(['request', 'response'] as const)(
  'keeps a wider %s tuple open when a branch can evaluate a later item',
  async (side) => {
    const short = await parse(closed, side);
    for (const tags of [
      { ...closed, anyOf: [{ prefixItems: [string, integer] }, { maxItems: 1 }] },
      { ...closed, oneOf: [{ contains: integer }, { maxItems: 1 }] },
      { ...closed, if: { items: string } },
    ]) {
      const wide = await parse(tags, side);
      const [before, after] = side === 'request' ? [short, wide] : [wide, short];
      expect(diffSpecs(before, after).changes).toMatchObject([{ classification: 'additive' }]);
      expect(diffSpecs(after, before).changes).toMatchObject([{ classification: 'breaking' }]);
    }
  },
);

it('reads then and else only beside an if', async () => {
  const plain = await parse(closed, 'request');
  // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema.
  for (const keywords of [{ then: { items: integer } }, { else: { prefixItems: [string, integer] } }]) {
    const extended = await parse({ ...closed, ...keywords }, 'request');
    expect(diffSpecs(plain, extended).summary.breaking).toBe(0);
    expect(diffSpecs(extended, plain).summary.breaking).toBe(0);
  }
});
