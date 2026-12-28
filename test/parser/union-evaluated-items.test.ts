import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import { extractConstraints, type SchemaObject } from '../../src/parser/schemas.js';

const strings = { items: { type: 'string' } };
const integers = { items: { type: 'integer' } };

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
      components: { schemas: { Pet, Tags: { type: 'array', ...strings } } },
    }),
  });
}

it.each(['oneOf', 'anyOf'])('ignores a tail rule when every %s branch evaluates all items (#1024)', async (keyword) => {
  for (const branches of [
    [strings, integers],
    [strings, { type: 'null' }],
    [{ $ref: '#/components/schemas/Tags' }, { allOf: [{ anyOf: [strings, integers] }] }],
    [{ type: 'array', items: {} }, integers],
  ]) {
    const tags = { type: 'array', [keyword]: branches };
    for (const side of ['request', 'response'] as const) {
      const before = await parse(tags, side);
      const after = await parse({ ...tags, unevaluatedItems: false }, side);
      expect(diffSpecs(before, after).changes).toEqual([]);
      expect(diffSpecs(after, before).changes).toEqual([]);
    }
  }
});

it.each(['oneOf', 'anyOf'])('keeps a tail rule when one %s branch leaves items unevaluated', async (keyword) => {
  const tags = { type: 'array', [keyword]: [strings, { type: 'array' }] };
  const before = await parse(tags, 'request');
  const after = await parse({ ...tags, unevaluatedItems: false }, 'request');
  expect(diffSpecs(before, after).summary.breaking).toBe(1);
  expect(diffSpecs(after, before).summary.breaking).toBe(0);
});

it('does not use a recursive branch to prove its own coverage', () => {
  const branch: SchemaObject = {};
  branch.anyOf = [strings, branch];
  expect(extractConstraints({ type: 'array', anyOf: [branch, integers], unevaluatedItems: false })).toEqual({
    unevaluatedItems: false,
  });
});

it.each(['oneOf', 'anyOf'])(
  'ignores a tail rule when the enum or const of a %s branch holds no array',
  async (keyword) => {
    const array = { type: 'array', ...strings };
    for (const other of [{ enum: [null] }, { const: null }, { enum: ['a', 1, null] }, { const: { a: 1 } }]) {
      const tags = { [keyword]: [array, other] };
      for (const side of ['request', 'response'] as const) {
        const before = await parse(tags, side);
        const after = await parse({ ...tags, unevaluatedItems: false }, side);
        expect(diffSpecs(before, after).changes).toEqual([]);
        expect(diffSpecs(after, before).changes).toEqual([]);
      }
    }
  },
);

it.each(['oneOf', 'anyOf'])(
  'keeps a tail rule when the enum or const of a %s branch holds an array',
  async (keyword) => {
    const array = { type: 'array', ...strings };
    for (const other of [{ enum: [null, ['a', 1]] }, { const: ['a', 1] }]) {
      const tags = { [keyword]: [array, other] };
      const before = await parse(tags, 'request');
      const after = await parse({ ...tags, unevaluatedItems: false }, 'request');
      expect(diffSpecs(before, after).summary.breaking).toBe(1);
      expect(diffSpecs(after, before).summary.breaking).toBe(0);
    }
  },
);
