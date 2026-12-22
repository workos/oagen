import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const tuple = { type: 'array', prefixItems: [string] };

async function parse(tags: unknown, side: 'request' | 'response' = 'request', named = false) {
  const pet = {
    type: 'object',
    properties: { name: string, tags: named ? { $ref: '#/components/schemas/Tags' } : tags },
    required: ['name'],
  };
  const content = { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } };
  const post = {
    operationId: 'createPet',
    ...(side === 'request' && { requestBody: { content } }),
    responses: { '201': { description: 'ok', ...(side === 'response' && { content }) } },
  };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas: { Pet: pet, ...(named && { Tags: tags }) } },
  };
  const dir = await mkdtemp(join(tmpdir(), 'oagen-988-'));
  try {
    const file = join(dir, 'spec.json');
    await writeFile(file, JSON.stringify(doc));
    return await parseSpec(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it.each(['request', 'response'] as const)('reads unevaluatedItems as the %s tuple tail (#988)', async (side) => {
  const open = await parse(tuple, side);
  const closed = await parse({ ...tuple, unevaluatedItems: false }, side);
  const classification = side === 'request' ? 'breaking' : 'additive';
  expect(diffSpecs(open, closed).changes).toMatchObject([
    { classification, fieldChanges: [{ kind: 'field-type-changed', fieldName: 'tags', classification }] },
  ]);
  expect(diffSpecs(closed, open).summary.breaking).toBe(side === 'response' ? 1 : 0);
  for (const tail of [false, integer, { type: 'object', properties: { id: string } }]) {
    const ordinary = await parse({ ...tuple, items: tail }, side);
    const fallback = await parse({ ...tuple, unevaluatedItems: tail }, side);
    expect(diffSpecs(ordinary, fallback).changes).toEqual([]);
    expect(diffSpecs(fallback, ordinary).changes).toEqual([]);
  }
});

it('leaves an explicit items declaration in charge of the whole tail', async () => {
  for (const items of [false, true, {}, integer]) {
    const before = await parse({ ...tuple, items });
    const after = await parse({ ...tuple, items, unevaluatedItems: false });
    expect(diffSpecs(before, after).changes).toEqual([]);
  }
});

it.each([{ type: 'array' }, { ...tuple, contains: integer }, { allOf: [tuple] }])(
  'keeps a rule that cannot be represented as a tuple tail on %j',
  async (schema) => {
    const before = await parse(schema);
    const after = await parse({ ...schema, unevaluatedItems: false });
    expect(diffSpecs(before, after).changes).toMatchObject([
      {
        classification: 'breaking',
        fieldChanges: [{ kind: 'field-constraints-changed', newConstraints: { unevaluatedItems: false } }],
      },
    ]);
  },
);

it('retains an array component when contains can evaluate some positions', async () => {
  const schema = { type: 'array', contains: integer };
  const before = await parse(schema, 'request', true);
  const after = await parse({ ...schema, unevaluatedItems: false }, 'request', true);
  expect(after.models.find((m) => m.name === 'Pet')?.fields.find((f) => f.name === 'tags')?.type).toMatchObject({
    kind: 'array',
  });
  expect(diffSpecs(before, after).summary.breaking).toBe(1);
});

it.each(['request', 'response'] as const)(
  'keeps positions evaluated by contains distinct from its minimum on a %s',
  async (side) => {
    const array = { type: 'array', minContains: 0, unevaluatedItems: false };
    const integers = await parse({ ...array, contains: integer }, side);
    const empty = await parse({ ...array, contains: false }, side);
    const [before, after] = side === 'request' ? [integers, empty] : [empty, integers];
    expect(diffSpecs(before, after).summary.breaking).toBe(1);
    expect(diffSpecs(after, before).summary.breaking).toBe(0);
  },
);

it('ignores an outer tail rule when an allOf member already evaluates every item', async () => {
  for (const items of [string, {}, true, false]) {
    const array = { type: 'array', allOf: [{ items }] };
    const before = await parse(array);
    const after = await parse({ ...array, unevaluatedItems: false });
    expect(diffSpecs(before, after).changes).toEqual([]);
    expect(diffSpecs(after, before).changes).toEqual([]);
  }
});

it('distinguishes an explicit empty items schema from a synthesized one', async () => {
  for (const child of [{ ...tuple, items: {} }, tuple]) {
    const array = { type: 'array', allOf: [child] };
    const before = await parse(array);
    const after = await parse({ ...array, unevaluatedItems: false });
    expect(diffSpecs(before, after).summary.breaking).toBe('items' in child ? 0 : 1);
  }
});
