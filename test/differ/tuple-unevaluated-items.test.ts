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
