import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { arraysWithItems } from '../../src/parser/inline-models.js';
import { parseSpec } from '../../src/parser/parse.js';
import { admitsNoItemFrom, extractConstraints, type SchemaObject } from '../../src/parser/schemas.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const array = { type: 'array' };
const head = { prefixItems: [string] };
const pair = { prefixItems: [string, integer] };
const rule = { unevaluatedItems: false };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema.
const then = (schema: object) => ({ then: schema });

function document(schemas: Record<string, unknown>, openapi = '3.1.0') {
  const content = { 'application/json': { schema: ref('Pet') } };
  const post = { operationId: 'createPet', requestBody: { content }, responses: { 201: { description: 'Created' } } };
  return { openapi, info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } }, components: { schemas } };
}

/** The `tags` field of `Pet` as the parser reads it. */
async function field(tags: unknown, schemas: Record<string, unknown> = {}, openapi?: string) {
  const Pet = { type: 'object', properties: { tags } };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
    transformSpec: () => document({ Pet, ...schemas }, openapi),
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

  it('reads a $ref target, and the keywords beside a $ref as the document version reads them', async () => {
    const schemas = { Head: head, One: { maxItems: 1 } };
    const kept = async (tags: object, openapi: string) =>
      (await field({ ...array, ...tags, ...rule }, schemas, openapi))?.constraints?.unevaluatedItems;
    for (const openapi of ['3.1.0', '3.0.3']) {
      expect(await kept({ maxItems: 1, allOf: [ref('Head')] }, openapi)).toBeUndefined();
      expect(await kept({ allOf: [ref('Head'), ref('One')] }, openapi)).toBeUndefined();
      expect(await kept({ allOf: [ref('Head')] }, openapi)).toBe(false);
    }
    const beside = { allOf: [{ ...ref('Head'), maxItems: 1 }] };
    expect(await kept(beside, '3.1.0')).toBeUndefined();
    expect(await kept(beside, '3.0.3')).toBe(false);
  });

  it('answers for one branch by the prefix and the limit around it', () => {
    // One object is a branch in two places. Around the first it leaves a position, around the second none.
    const limited = { maxItems: 1 };
    const bare = { anyOf: [limited] };
    const afterHead = { ...head, anyOf: [limited] };
    const kept = (schema: SchemaObject) => extractConstraints({ ...schema, ...rule })?.unevaluatedItems;
    expect(kept({ oneOf: [bare], anyOf: [afterHead] })).toBeUndefined();
    expect(kept({ oneOf: [afterHead], anyOf: [bare] })).toBeUndefined();
    expect(kept({ anyOf: [afterHead, bare] })).toBe(false);
    expect(kept({ anyOf: [bare, afterHead] })).toBe(false);
  });

  it('does not use a recursive branch to prove its own limit', () => {
    const branch: SchemaObject = {};
    branch.anyOf = [{ maxItems: 0 }, branch];
    expect(extractConstraints({ ...array, anyOf: [branch, { items: integer }], ...rule })).toEqual(rule);
    const schemas = {
      Branch: { anyOf: [{ maxItems: 0 }, ref('Branch')] },
      Loop: { ...head, allOf: [ref('Loop'), { maxItems: 1 }] },
    };
    expect(admitsNoItemFrom({ anyOf: [ref('Branch'), { maxItems: 0 }] }, 0, schemas, 'override')).toBe(false);
    // An allOf that comes back to its schema adds no schema: each one is read one time.
    expect(admitsNoItemFrom({ allOf: [ref('Loop')] }, 1, schemas, 'override')).toBe(true);
  });
});

describe('the length limit of an array (#1067)', () => {
  const schemas = { One: { maxItems: 1 }, Title: { title: 'Tags' } };
  const none = (schema: SchemaObject, from: number, siblings: 'override' | 'ignore' = 'override') =>
    admitsNoItemFrom(schema, from, schemas, siblings);

  it('is the lowest maxItems among the schema, its allOf members and their $ref targets', () => {
    expect(none({ maxItems: 1 }, 1)).toBe(true);
    expect(none({ maxItems: 1 }, 0)).toBe(false);
    expect(none({ maxItems: 5, allOf: [{ maxItems: 1 }] }, 1)).toBe(true);
    expect(none({ allOf: [ref('One')] }, 1)).toBe(true);
    expect(none({ allOf: [{ allOf: [ref('One')] }] }, 1)).toBe(true);
    expect(none({}, 1)).toBe(false);
  });

  it('is the highest limit among the branches of a union', () => {
    expect(none({ anyOf: [{ maxItems: 1 }, { maxItems: 0 }] }, 1)).toBe(true);
    expect(none({ anyOf: [{ maxItems: 1 }, { maxItems: 2 }] }, 1)).toBe(false);
    expect(none({ oneOf: [{ maxItems: 1 }, { items: string }] }, 1)).toBe(false);
    // A branch that matches no array admits no item.
    expect(none({ anyOf: [{ maxItems: 1 }, { type: 'string' }] }, 1)).toBe(true);
    expect(none({ maxItems: 1, anyOf: [{ items: string }, { minItems: 0 }] }, 1)).toBe(true);
  });

  it('does not change with the keywords that evaluate a position', () => {
    expect(none({ items: string }, 0)).toBe(false);
    expect(none({ contains: true }, 0)).toBe(false);
    expect(none({ unevaluatedItems: false, allOf: [{ unevaluatedItems: false }] }, 0)).toBe(false);
    expect(none({ maxItems: 1, contains: integer, allOf: [{ items: integer }, pair] }, 1)).toBe(true);
    // The position is the one that the caller gives. A prefix does not move it.
    expect(none({ maxItems: 2, allOf: [pair] }, 1)).toBe(false);
  });

  it('reads the keywords beside a $ref as the document version reads them', () => {
    const beside = { allOf: [{ ...ref('Title'), maxItems: 1 }] };
    expect(none(beside, 1, 'override')).toBe(true);
    expect(none(beside, 1, 'ignore')).toBe(false);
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

  it('reads a written items that types no item as no items', async () => {
    const limited = { ...array, ...head, maxItems: 1 };
    const plain = await field(limited);
    for (const items of [{}, true, { description: 'More tags.' }]) {
      expect(await field({ ...limited, items })).toEqual(plain);
      expect(await field({ ...limited, items, ...rule })).toEqual(plain);
    }
  });

  it('leaves a tail that types its items as written, for the tuple and for a $ref to the items', async () => {
    const Tags = { ...array, ...head, maxItems: 1, items: integer, contains: string, minContains: 0 };
    const tags = await field(ref('Tags'), { Tags });
    expect(tags?.type).toMatchObject({ kind: 'array', items: { kind: 'primitive', type: 'integer' } });
    expect(tags?.type).not.toHaveProperty('closed');
    const tail = await field({ $ref: '#/components/schemas/Tags/items' }, { Tags });
    expect(tail?.type).toEqual({ kind: 'primitive', type: 'integer' });
    // An object in the tail keeps its model, and the tuple refers to it.
    const typed = await field({
      ...array,
      ...head,
      maxItems: 1,
      items: { type: 'object', properties: { id: string } },
    });
    expect(typed?.type).toMatchObject({ kind: 'array', items: { kind: 'model' } });
  });

  it.each<[string, object]>([
    ['maxItems in an allOf member', { ...array, ...head, allOf: [{ maxItems: 1 }] }],
    ['maxItems in a $ref target', { ...array, ...head, allOf: [ref('One')] }],
    ['maxItems in each branch', { ...array, ...head, anyOf: [{ maxItems: 1 }, { maxItems: 0 }] }],
    ['maxItems below the prefix length', { ...array, ...head, maxItems: 0 }],
    ['a type list', { type: ['array', 'null'], ...head, maxItems: 1 }],
    ['a contains beside the limit', { ...array, ...head, maxItems: 1, contains: integer, minContains: 0 }],
    ['an if beside the limit', { ...array, ...head, maxItems: 1, if: { minItems: 1 }, ...then({ items: integer }) }],
  ])('reads %s as the closed tuple', async (_name, tags) => {
    const schemas = { One: { maxItems: 1 } };
    const plain = await field(tags, schemas);
    const type = plain?.type.kind === 'nullable' ? plain.type.inner : plain?.type;
    expect(type).toMatchObject(closed);
    expect(await field({ ...tags, ...rule }, schemas)).toEqual(plain);
    expect(await field({ ...tags, items: false }, schemas)).toEqual(plain);
  });

  it('closes the tuple beside an allOf member with a longer prefix', async () => {
    const tags = { ...array, ...head, maxItems: 1, allOf: [pair] };
    const plain = await field(tags);
    expect(plain?.type).toMatchObject({ kind: 'array', closed: true });
    expect(await field({ ...tags, ...rule })).toEqual(plain);
    expect(await field({ ...tags, items: false })).toEqual(plain);
  });

  it('gives one reading beside an allOf member with items', async () => {
    // The reader takes the items of the member for the tail, as it does for a written items: false.
    const tags = { ...array, ...head, maxItems: 1, allOf: [{ items: integer }] };
    const plain = await field(tags);
    for (const tail of [rule, { items: false }, { items: {} }, { unevaluatedItems: string }]) {
      expect(await field({ ...tags, ...tail })).toEqual(plain);
    }
  });

  it.each<[string, object]>([
    ['maxItems above the prefix length', { ...array, ...head, maxItems: 2 }],
    ['no maxItems', { ...array, ...head }],
    ['one branch with no limit', { ...array, ...head, anyOf: [{ maxItems: 1 }, { minItems: 0 }] }],
    ['a written items and maxItems above the prefix length', { ...array, ...head, maxItems: 2, items: integer }],
    [
      'a longer prefix in an allOf member and maxItems above the own prefix',
      { ...array, ...head, maxItems: 2, allOf: [pair] },
    ],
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

  it('writes no tail for a rule with no position, and none over a written items', () => {
    const doc = document({
      Limited: { ...array, ...head, maxItems: 1 },
      Ruled: { ...array, ...head, maxItems: 1, ...rule },
      Typed: { ...array, ...head, maxItems: 1, items: integer },
      Empty: { ...array, maxItems: 0, ...rule },
      EmptyTyped: { ...array, maxItems: 0, unevaluatedItems: string },
      Open: { ...array, maxItems: 1, unevaluatedItems: string },
    });
    const before = structuredClone(doc);
    const copy = arraysWithItems(doc) as typeof doc;
    expect(doc).toEqual(before);
    const read = copy.components.schemas as Record<string, { items: unknown }>;
    // A rule with no position gives no tail. The reader of the type closes the tuple by its limit.
    expect(read.Limited.items).toEqual({});
    expect(read.Ruled.items).toEqual({});
    expect(read.Typed.items).toEqual(integer);
    expect(read.Empty.items).toEqual({});
    expect(read.EmptyTyped.items).toEqual({});
    // A rule with a position is the tail.
    expect(read.Open.items).toEqual(string);
    // A second run finds nothing to write.
    expect(arraysWithItems(copy)).toBe(copy);
    const written = document({ Limited: { ...array, ...head, maxItems: 1, items: integer } });
    expect(arraysWithItems(written)).toBe(written);
  });

  it('reads the keywords beside a $ref as the document version reads them', () => {
    const doc = document({
      Title: { title: 'Tags' },
      Tags: { ...array, allOf: [{ ...ref('Title'), maxItems: 0 }], unevaluatedItems: string },
    });
    const tags = (copy: unknown) =>
      (copy as { components: { schemas: { Tags: { items?: unknown } } } }).components.schemas.Tags;
    expect(tags(arraysWithItems(doc, 'override')).items).toEqual({});
    expect(tags(arraysWithItems(doc, 'ignore')).items).toEqual(string);
  });
});
