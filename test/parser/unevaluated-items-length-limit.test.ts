import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { arraysWithItems } from '../../src/parser/inline-models.js';
import { parseSpec } from '../../src/parser/parse.js';
import { evaluatesEachItem, extractConstraints, type SchemaObject } from '../../src/parser/schemas.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const array = { type: 'array' };
const head = { prefixItems: [string] };
const pair = { prefixItems: [string, integer] };
const rule = { unevaluatedItems: false };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function document(schemas: Record<string, unknown>, openapi = '3.1.0') {
  const content = { 'application/json': { schema: ref('Pet') } };
  const post = { operationId: 'createPet', requestBody: { content }, responses: { 201: { description: 'Created' } } };
  return { openapi, info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } }, components: { schemas } };
}

/** The `tags` field of `Pet` as the parser reads it. */
async function field(tags: unknown, schemas: Record<string, unknown> = {}) {
  const Pet = { type: 'object', properties: { tags } };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
    transformSpec: () => document({ Pet, ...schemas }),
  });
  return spec.models.find((model) => model.name === 'Pet')?.fields.find(({ name }) => name === 'tags');
}

describe('an unevaluatedItems rule with no position to check (#1067)', () => {
  it.each<[string, SchemaObject, unknown]>([
    ['maxItems: 0', { ...array, maxItems: 0 }, { maxItems: 0 }],
    ['maxItems at the prefix length', { ...head, maxItems: 1 }, { maxItems: 1 }],
    ['maxItems below the prefix length', { ...pair, maxItems: 1 }, { maxItems: 1 }],
    ['maxItems in an allOf member', { ...head, allOf: [{ maxItems: 1 }] }, { maxItems: 1 }],
    ['the lowest maxItems of two', { ...head, maxItems: 5, allOf: [{ maxItems: 1 }] }, { maxItems: 1 }],
    ['a contains beside the limit', { ...head, contains: integer, maxItems: 1 }, { contains: integer, maxItems: 1 }],
    ['a branch with maxItems: 0', { oneOf: [{ items: string }, { maxItems: 0 }] }, undefined],
    ['the limit beside the branches', { maxItems: 1, anyOf: [head, { items: string }] }, { maxItems: 1 }],
    ['the prefix beside the branches', { ...head, anyOf: [{ maxItems: 1 }, { maxItems: 0 }] }, undefined],
  ])('drops the rule for %s', (_name, schema, limits) => {
    expect(extractConstraints({ ...schema, ...rule })).toEqual(limits);
    expect(extractConstraints(schema)).toEqual(limits);
  });

  it.each<[string, SchemaObject, object]>([
    ['maxItems: 1 with no prefix', { ...array, maxItems: 1 }, {}],
    ['maxItems above the prefix length', { ...head, maxItems: 2 }, { prefixLength: 1 }],
    ['a branch that leaves a position', { ...head, anyOf: [{ maxItems: 1 }, { maxItems: 2 }] }, { prefixLength: 1 }],
    ['a contains beside maxItems: 1', { contains: integer, maxItems: 1 }, { contains: [integer] }],
    ['maxItems of an item', { prefixItems: [{ maxItems: 0 }] }, { prefixLength: 1 }],
  ])('keeps the rule for %s', (_name, schema, scope) => {
    const limits = extractConstraints({ ...schema, ...rule });
    expect(limits).toMatchObject(rule);
    expect(limits?.unevaluatedItemsScope ?? {}).toEqual(scope);
  });

  it('reads a $ref target, and the keywords beside a $ref as the document version reads them', () => {
    const schemas = { Head: head, One: { maxItems: 1 } };
    for (const siblings of ['override', 'ignore'] as const) {
      expect(evaluatesEachItem({ ...head, allOf: [ref('One')] }, schemas, siblings)).toBe(true);
      expect(evaluatesEachItem({ maxItems: 1, allOf: [ref('Head')] }, schemas, siblings)).toBe(true);
      expect(evaluatesEachItem({ allOf: [ref('Head'), ref('One')] }, schemas, siblings)).toBe(true);
      expect(evaluatesEachItem({ allOf: [ref('Head')] }, schemas, siblings)).toBe(false);
    }
    const beside = { allOf: [{ ...ref('Head'), maxItems: 1 }] };
    expect(evaluatesEachItem(beside, schemas, 'override')).toBe(true);
    expect(evaluatesEachItem(beside, schemas, 'ignore')).toBe(false);
  });

  it('answers for one branch by the prefix and the limit around it', () => {
    // One object is a branch in two places. Around the first it leaves a position, around the second none.
    const limited = { maxItems: 1 };
    const bare = { anyOf: [limited] };
    const afterHead = { ...head, anyOf: [limited] };
    expect(evaluatesEachItem({ oneOf: [bare], anyOf: [afterHead] }, undefined, 'override')).toBe(true);
    expect(evaluatesEachItem({ oneOf: [afterHead], anyOf: [bare] }, undefined, 'override')).toBe(true);
    expect(evaluatesEachItem({ anyOf: [afterHead, bare] }, undefined, 'override')).toBe(false);
    expect(evaluatesEachItem({ anyOf: [bare, afterHead] }, undefined, 'override')).toBe(false);
  });

  it('does not use a recursive branch to prove its own limit', () => {
    const branch: SchemaObject = {};
    branch.anyOf = [{ maxItems: 0 }, branch];
    expect(extractConstraints({ ...array, anyOf: [branch, { items: integer }], ...rule })).toEqual(rule);
    const schemas = {
      Branch: { anyOf: [{ maxItems: 0 }, ref('Branch')] },
      Loop: { ...head, allOf: [ref('Loop'), { maxItems: 1 }] },
    };
    expect(evaluatesEachItem({ anyOf: [ref('Branch'), { items: integer }] }, schemas, 'override')).toBe(false);
    // An allOf that comes back to its schema adds no schema: each one is read one time.
    expect(evaluatesEachItem({ allOf: [ref('Loop')] }, schemas, 'override')).toBe(true);
  });
});

describe('a tuple whose length limit leaves no position after the prefix (#1067)', () => {
  const closed = { kind: 'array', closed: true, prefixItems: [{ kind: 'primitive', type: 'string' }] };

  it('reads as the closed tuple, with an unevaluatedItems rule or without one', async () => {
    const limited = { ...array, ...head, maxItems: 1 };
    const plain = await field(limited);
    expect(plain?.type).toMatchObject(closed);
    expect(plain?.constraints).toEqual({ maxItems: 1 });
    for (const tags of [
      { ...limited, ...rule },
      { ...limited, unevaluatedItems: integer },
      { ...limited, unevaluatedItems: true },
      { ...limited, items: false },
    ]) {
      expect(await field(tags)).toEqual(plain);
    }
  });

  it('reads no written items where no position is left for them', async () => {
    const limited = { ...array, ...head, maxItems: 1 };
    const plain = await field(limited);
    for (const items of [
      {},
      true,
      { description: 'More tags.' },
      integer,
      { type: 'object', properties: { id: string } },
    ]) {
      expect(await field({ ...limited, items })).toEqual(plain);
      expect(await field({ ...limited, items, ...rule })).toEqual(plain);
    }
    // An item of the tail that is an object gets no model: no value can be one.
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
      transformSpec: () =>
        document({
          Pet: {
            type: 'object',
            properties: { tags: { ...limited, items: { type: 'object', properties: { id: string } } } },
          },
        }),
    });
    expect(spec.models.map((model) => model.name)).toEqual(['Pet']);
  });

  it.each<[string, object]>([
    ['maxItems in an allOf member', { ...array, ...head, allOf: [{ maxItems: 1 }] }],
    ['maxItems in a $ref target', { ...array, ...head, allOf: [ref('One')] }],
    ['maxItems in each branch', { ...array, ...head, anyOf: [{ maxItems: 1 }, { maxItems: 0 }] }],
    ['maxItems below the prefix length', { ...array, ...head, maxItems: 0 }],
    ['a type list', { type: ['array', 'null'], ...head, maxItems: 1 }],
  ])('reads %s as the closed tuple', async (_name, tags) => {
    const schemas = { One: { maxItems: 1 } };
    const plain = await field(tags, schemas);
    const type = plain?.type.kind === 'nullable' ? plain.type.inner : plain?.type;
    expect(type).toMatchObject(closed);
    expect(await field({ ...tags, ...rule }, schemas)).toEqual(plain);
  });

  it.each<[string, object]>([
    ['maxItems above the prefix length', { ...array, ...head, maxItems: 2 }],
    ['no maxItems', { ...array, ...head }],
    ['one branch with no limit', { ...array, ...head, anyOf: [{ maxItems: 1 }, { minItems: 0 }] }],
    ['a written items and maxItems above the prefix length', { ...array, ...head, maxItems: 2, items: integer }],
    ['a longer prefix in an allOf member', { ...array, ...head, maxItems: 1, allOf: [pair] }],
    ['items in an allOf member', { ...array, ...head, maxItems: 1, allOf: [{ items: integer }] }],
  ])('leaves the tail of a tuple with %s as written', async (_name, tags) => {
    expect((await field(tags))?.type).not.toHaveProperty('closed');
  });

  it('reads an array with no prefix as one without the rule', async () => {
    const empty = { ...array, maxItems: 0 };
    const plain = await field(empty);
    expect(plain?.type).toMatchObject({ kind: 'array', items: { kind: 'primitive', type: 'unknown' } });
    expect(plain?.type).not.toHaveProperty('closed');
    expect(plain?.constraints).toEqual({ maxItems: 0 });
    expect(await field({ ...empty, ...rule })).toEqual(plain);
    expect(await field({ ...empty, unevaluatedItems: string })).toEqual(plain);
  });

  it('writes the tail in the copy and not in the document of the caller', () => {
    const doc = document({
      Limited: { ...array, ...head, maxItems: 1 },
      Ruled: { ...array, ...head, maxItems: 1, ...rule },
      Typed: { ...array, ...head, maxItems: 1, items: integer },
      Open: { ...array, ...head, maxItems: 2 },
      Empty: { ...array, maxItems: 0, ...rule },
    });
    const before = structuredClone(doc);
    const copy = arraysWithItems(doc) as typeof doc;
    expect(doc).toEqual(before);
    const { Limited, Ruled, Typed, Open, Empty } = copy.components.schemas as Record<string, { items: unknown }>;
    expect([Limited.items, Ruled.items, Typed.items, Open.items, Empty.items]).toEqual([false, false, false, {}, {}]);
    // A second run finds nothing to write.
    expect(arraysWithItems(copy)).toBe(copy);
  });

  it('is the document itself where the only limited tuple writes items: false', () => {
    const doc = document({ Limited: { ...array, ...head, maxItems: 1, items: false } });
    expect(arraysWithItems(doc)).toBe(doc);
    const typed = document({ Limited: { ...array, ...head, maxItems: 1, items: integer } });
    expect(arraysWithItems(typed)).not.toBe(typed);
    const open = document({ Limited: { ...array, ...head, maxItems: 2, items: integer } });
    expect(arraysWithItems(open)).toBe(open);
  });

  it('reads the keywords beside a $ref as the document version reads them', () => {
    const tags = { ...array, ...head, allOf: [{ ...ref('Title'), maxItems: 1 }] };
    const doc = document({ Title: { title: 'Tags' }, Tags: tags });
    const items = (copy: unknown) =>
      (copy as { components: { schemas: { Tags: { items: unknown } } } }).components.schemas.Tags.items;
    expect(items(arraysWithItems(doc, 'override'))).toBe(false);
    expect(items(arraysWithItems(doc, 'ignore'))).toEqual({});
  });
});
