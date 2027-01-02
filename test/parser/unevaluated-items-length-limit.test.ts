import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { idleLengthLimits } from '../../src/ir/declared-schema.js';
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
    ['maxItems: 0 with no type', { maxItems: 0 }, { maxItems: 0 }],
    ['maxItems: 0 in an allOf member', { allOf: [{ maxItems: 0 }] }, { maxItems: 0 }],
    ['the lowest maxItems of two', { maxItems: 5, allOf: [{ maxItems: 0 }] }, { maxItems: 0 }],
    ['a contains beside maxItems: 0', { contains: integer, maxItems: 0 }, { contains: integer, maxItems: 0 }],
    ['maxItems: 0 beside the branches', { maxItems: 0, anyOf: [{ minItems: 0 }, { title: 'Tags' }] }, { maxItems: 0 }],
    // The constraints carry the limit that each branch of a union that types nothing writes.
    [
      'maxItems: 0 in each branch of a union that types nothing',
      { anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'Tags' }] },
      { maxItems: 0 },
    ],
    [
      'a branch with maxItems: 0 in a union that types the schema',
      { oneOf: [{ items: string }, { maxItems: 0 }] },
      undefined,
    ],
  ])('drops the rule for %s', (_name, schema, limits) => {
    expect(extractConstraints({ ...schema, ...rule })).toEqual(limits);
    expect(extractConstraints(schema)).toEqual(limits);
  });

  it.each<[string, SchemaObject, object]>([
    ['maxItems: 1 with no prefix', { ...array, maxItems: 1 }, {}],
    ['maxItems above the prefix length', { ...head, maxItems: 2 }, { prefixLength: 1 }],
    ['a contains beside maxItems: 1', { contains: integer, maxItems: 1 }, { contains: [integer] }],
    ['maxItems of an item', { prefixItems: [{ maxItems: 0 }] }, { prefixLength: 1 }],
  ])('keeps the rule for %s', (_name, schema, scope) => {
    const limits = extractConstraints({ ...schema, ...rule });
    expect(limits).toMatchObject(rule);
    expect(limits?.unevaluatedItemsScope ?? {}).toEqual(scope);
  });

  // The rule goes only for a limit that the IR carries. Else an edit that brings the limit or the
  // prefix together with the rule gives the IR that the document had before.
  it.each<[string, SchemaObject, object]>([
    ['a prefix that no array type carries', { ...head, maxItems: 1 }, { prefixLength: 1 }],
    ['a prefix in an allOf member', { maxItems: 1, allOf: [head] }, { prefixLength: 1 }],
    ['a limit in one branch of a union that types nothing', { anyOf: [{ maxItems: 0 }, { title: 'Tags' }] }, {}],
    [
      'branch limits that leave a position, in a union that types nothing',
      { anyOf: [{ maxItems: 0 }, { maxItems: 1 }] },
      {},
    ],
    ['prefixes in a union that types nothing', { maxItems: 1, anyOf: [head, { prefixItems: [integer] }] }, {}],
    ['a branch prefix under the limit of the schema', { maxItems: 1, anyOf: [head, { items: string }] }, {}],
    [
      'a branch limit over the prefix of the schema',
      { ...head, anyOf: [{ maxItems: 1 }, { items: string }] },
      { prefixLength: 1 },
    ],
  ])('keeps the rule beside %s', (_name, schema, scope) => {
    const limits = extractConstraints({ ...schema, ...rule });
    expect(limits).toMatchObject(rule);
    expect(limits?.unevaluatedItemsScope ?? {}).toEqual(scope);
  });

  it('reads a $ref target, and the keywords beside a $ref as the document version reads them', async () => {
    const schemas = { Empty: { maxItems: 0 }, Title: { title: 'Tags' } };
    const kept = async (tags: object, openapi: string) =>
      (await field({ ...array, ...tags, ...rule }, schemas, openapi))?.constraints?.unevaluatedItems;
    for (const openapi of ['3.1.0', '3.0.3']) {
      expect(await kept({ allOf: [ref('Empty')] }, openapi)).toBeUndefined();
      expect(await kept({ allOf: [ref('Title'), ref('Empty')] }, openapi)).toBeUndefined();
      expect(await kept({ allOf: [ref('Title')] }, openapi)).toBe(false);
    }
    const beside = { allOf: [{ ...ref('Title'), maxItems: 0 }] };
    expect(await kept(beside, '3.1.0')).toBeUndefined();
    expect(await kept(beside, '3.0.3')).toBe(false);
  });

  it('reads the keywords beside the $ref of the schema that writes the rule, also in OAS 3.0', async () => {
    // The rule is one of those keywords, so the limit beside it counts where the rule does.
    const schemas = { Title: { title: 'Tags' } };
    const tags = { ...ref('Title'), ...array, maxItems: 0 };
    for (const openapi of ['3.1.0', '3.0.3']) {
      const plain = await field(tags, schemas, openapi);
      expect(await field({ ...tags, ...rule }, schemas, openapi)).toEqual(plain);
    }
  });

  it('answers for one branch by whether the IR carries its limit', () => {
    // One object is a branch of a union that types the schema and of a union that types nothing.
    const empty = { maxItems: 0 };
    const other = { maxItems: 0 };
    const open = { minItems: 0 };
    const kept = (schema: SchemaObject) => extractConstraints({ ...schema, ...rule })?.unevaluatedItems;
    // A union that types nothing: the IR carries the limit that each branch writes, and no other.
    expect(kept({ anyOf: [empty, other] })).toBeUndefined();
    expect(kept({ anyOf: [empty, open] })).toBe(false);
    expect(kept({ oneOf: [empty, { items: string }] })).toBeUndefined();
    expect(kept({ oneOf: [empty, other], anyOf: [empty, { items: string }] })).toBeUndefined();
    expect(kept({ oneOf: [empty, other, array], anyOf: [empty, other] })).toBeUndefined();
    expect(kept({ oneOf: [empty, other, array], anyOf: [empty, open] })).toBe(false);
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
      { ...limited, unevaluatedItems: true },
      { ...limited, items: false },
    ]) {
      expect(await field(tags)).toEqual(plain);
    }
    // A rule that is a schema types the tail, as the same schema in items does.
    const typed = await field({ ...limited, unevaluatedItems: integer });
    expect(typed?.type).toMatchObject({ kind: 'array', items: { kind: 'primitive', type: 'integer' } });
    expect(typed?.type).not.toHaveProperty('closed');
    expect(typed).toEqual(await field({ ...limited, items: integer }));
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

  it('keeps the tuple of a rule closed where two branches of a model declare it with two limits', async () => {
    // The readers settle the two declarations to one shape, which holds no maxItems. The closed tail
    // of the rule is in the document, so the shape is closed as it is without the limits.
    const tags = (maxItems: number) => ({ properties: { tags: { ...array, ...head, maxItems, ...rule } } });
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
      transformSpec: () => document({ Pet: { type: 'object', anyOf: [tags(0), tags(1)] } }),
    });
    const fields = spec.models.flatMap((model) => model.fields.filter(({ name }) => name === 'tags'));
    expect(fields.length).toBeGreaterThan(1);
    for (const field of fields) expect(field.type).toMatchObject(closed);
  });

  it('keeps the rule on a schema with a prefix that a union types', async () => {
    // The readers type the schema by its union and not as a tuple, so the IR carries no prefix to close.
    const tags = {
      ...array,
      ...head,
      contains: integer,
      oneOf: [
        { ...array, maxItems: 1 },
        { maxItems: 1, title: 'Tags' },
      ],
    };
    const plain = await field(tags);
    expect(plain?.type.kind).toBe('union');
    expect((await field({ ...tags, ...rule }))?.constraints).toMatchObject(rule);
  });

  it('reads an array with no prefix as one without the rule', async () => {
    const empty = { ...array, maxItems: 0 };
    const plain = await field(empty);
    expect(plain?.type).toMatchObject({ kind: 'array', items: { kind: 'primitive', type: 'unknown' } });
    expect(plain?.type).not.toHaveProperty('closed');
    expect(plain?.constraints).toEqual({ maxItems: 0 });
    expect(await field({ ...empty, ...rule })).toEqual(plain);
    // A rule that is a schema types the items, as the same schema in items does.
    const typed = await field({ ...empty, unevaluatedItems: string });
    expect(typed?.type).toMatchObject({ kind: 'array', items: { kind: 'primitive', type: 'string' } });
    expect(typed?.constraints).toEqual({ maxItems: 0 });
    expect(typed).toEqual(await field({ ...empty, items: string }));
  });

  it('types a branch with a prefix and no tail as the closed tuple', () => {
    const doc = document({
      Tags: {
        ...array,
        anyOf: [
          { items: string },
          { ...head, maxItems: 1 },
          { ...head, maxItems: 1, items: false },
          { ...head, items: false },
          { ...head, maxItems: 2 },
          { ...pair },
          { ...head, maxItems: 1, items: integer },
        ],
      },
      Untyped: { anyOf: [{ items: string }, { ...head, maxItems: 1 }] },
      Nullable: { type: ['array', 'null'], anyOf: [{ items: string }, { ...head, maxItems: 1 }] },
    });
    const copy = arraysWithItems(doc) as typeof doc;
    const read = copy.components.schemas as Record<string, { anyOf: object[] }>;
    expect(read.Tags.anyOf.slice(1, 4)).toEqual([
      { ...array, ...head, maxItems: 1, items: false },
      { ...array, ...head, maxItems: 1, items: false },
      { ...array, ...head, items: false },
    ]);
    // A branch with a tail stays as written, and so does a branch of a schema that can be no array.
    expect(read.Tags.anyOf.slice(4)).toEqual([
      { ...head, maxItems: 2 },
      pair,
      { ...head, maxItems: 1, items: integer },
    ]);
    expect(read.Untyped.anyOf[1]).toEqual({ ...head, maxItems: 1 });
    expect(read.Nullable.anyOf[1]).toEqual({ ...head, maxItems: 1 });
  });

  it('reads a limited tuple branch as one variant, with items: false, items: {} or no items', async () => {
    const tags = (branch: object) => ({ ...array, anyOf: [{ items: integer }, branch] });
    const plain = await field(tags({ ...head, maxItems: 1 }));
    expect(plain?.type).toMatchObject({ kind: 'union', variants: [{ kind: 'array' }, closed] });
    for (const tail of [{ items: false }, { items: {} }, { items: true }]) {
      expect(await field(tags({ ...head, maxItems: 1, ...tail }))).toEqual(plain);
      expect(await field({ ...tags({ ...head, maxItems: 1, ...tail }), ...rule })).toEqual(plain);
    }
    expect(await field({ ...tags({ ...head, maxItems: 1 }), ...rule })).toEqual(plain);
  });

  it('writes no tail for a rule with no position, and none over a written items', () => {
    const doc = document({
      Limited: { ...array, ...head, maxItems: 1 },
      Ruled: { ...array, ...head, maxItems: 1, ...rule },
      RuledTyped: { ...array, ...head, maxItems: 1, unevaluatedItems: integer },
      Typed: { ...array, ...head, maxItems: 1, items: integer },
      Empty: { ...array, maxItems: 0, ...rule },
      EmptyTyped: { ...array, maxItems: 0, unevaluatedItems: string },
      Open: { ...array, maxItems: 1, unevaluatedItems: string },
    });
    const before = structuredClone(doc);
    const copy = arraysWithItems(doc) as typeof doc;
    expect(doc).toEqual(before);
    const read = copy.components.schemas as Record<string, { items: unknown }>;
    // The reader of the type closes a tuple by its limit. A false rule is the closed tail, as without the limit.
    expect(read.Limited.items).toEqual({});
    expect(read.Ruled.items).toBe(false);
    // A false rule with no position, on an array with no prefix, gives no tail.
    expect(read.Empty.items).toEqual({});
    // A rule that is a schema is the tail, with a position to check or without one.
    expect(read.RuledTyped.items).toEqual(integer);
    expect(read.EmptyTyped.items).toEqual(string);
    expect(read.Open.items).toEqual(string);
    // A written items stays.
    expect(read.Typed.items).toEqual(integer);
    // A second run finds nothing to write.
    expect(arraysWithItems(copy)).toBe(copy);
    const written = document({ Limited: { ...array, ...head, maxItems: 1, items: integer } });
    expect(arraysWithItems(written)).toBe(written);
  });

  it('reads the keywords beside a $ref as the document version reads them', () => {
    const doc = document({
      Title: { title: 'Tags' },
      Tags: { ...array, allOf: [{ ...ref('Title'), maxItems: 0 }], ...rule },
    });
    const tags = (copy: unknown) =>
      (copy as { components: { schemas: { Tags: { items?: unknown } } } }).components.schemas.Tags;
    // In OAS 3.1 the limit counts, so the false rule has no position and the array gets no tail.
    expect(tags(arraysWithItems(doc, 'override')).items).toEqual({});
    // In OAS 3.0 the limit has no effect, so the rule stays for the Constraints.
    expect(tags(arraysWithItems(doc, 'ignore'))).not.toHaveProperty('items');
  });

  it('closes no tuple by a maxItems beside a $ref in an OpenAPI 3.0 document', async () => {
    const schemas = { Head: head, One: { maxItems: 1 }, Title: { title: 'Tags' } };
    const beside = { ...array, ...head, allOf: [{ ...ref('Head'), maxItems: 1 }] };
    const type = async (tags: object, openapi: string) => {
      const read = (await field(tags, schemas, openapi))?.type;
      return read?.kind === 'nullable' ? read.inner : read;
    };
    // The reader of the type gets the members read in place, where the limit stands with no $ref.
    expect(await type(beside, '3.1.0')).toMatchObject(closed);
    expect(await type(beside, '3.0.3')).toMatchObject({ kind: 'array', prefixItems: closed.prefixItems });
    expect(await type(beside, '3.0.3')).not.toHaveProperty('closed');
    expect(await type({ ...beside, nullable: true }, '3.0.3')).not.toHaveProperty('closed');
    // The lowest limit that has an effect is 2, which leaves a position after the prefix.
    const two = { ...array, ...head, allOf: [{ ...ref('Title'), maxItems: 1 }, { maxItems: 2 }] };
    expect(await type(two, '3.0.3')).not.toHaveProperty('closed');
    expect(await type(two, '3.1.0')).toMatchObject(closed);
    // A limit in the $ref target, or in a member with no $ref, has its effect in the two versions.
    for (const openapi of ['3.0.3', '3.1.0']) {
      expect(await type({ ...array, ...head, allOf: [ref('One')] }, openapi)).toMatchObject(closed);
      expect(await type({ ...array, ...head, allOf: [{ maxItems: 1 }] }, openapi)).toMatchObject(closed);
      expect(
        await type({ ...array, ...head, allOf: [{ ...ref('Title'), maxItems: 2 }, { maxItems: 1 }] }, openapi),
      ).toMatchObject(closed);
    }
    // With the rule, the tuple of the 3.0 document is closed by the rule and not by the limit.
    expect(await type({ ...beside, ...rule }, '3.0.3')).toMatchObject(closed);
  });

  it('records a maxItems that has no effect, for the SDK diff', async () => {
    const schemas = { Empty: { maxItems: 0 }, Title: { title: 'Tags' } };
    const idle = async (tags: object, openapi: string) => {
      const limits = (await field(tags, schemas, openapi))?.constraints;
      expect(limits).toMatchObject({ maxItems: 0 });
      return idleLengthLimits.has(limits!);
    };
    const beside = { ...array, allOf: [{ ...ref('Title'), maxItems: 0 }] };
    expect(await idle(beside, '3.0.3')).toBe(true);
    expect(await idle(beside, '3.1.0')).toBe(false);
    for (const openapi of ['3.0.3', '3.1.0']) {
      expect(await idle({ ...array, maxItems: 0 }, openapi)).toBe(false);
      expect(await idle({ ...array, allOf: [{ maxItems: 0 }] }, openapi)).toBe(false);
      expect(await idle({ ...array, allOf: [ref('Empty')] }, openapi)).toBe(false);
      // A second limit with an effect keeps each array as short.
      expect(await idle({ ...array, maxItems: 0, allOf: [{ ...ref('Title'), maxItems: 0 }] }, openapi)).toBe(false);
    }
    // The record is no part of the IR: the constraints are the same in the two versions.
    const read = async (openapi: string) => (await field(beside, schemas, openapi))?.constraints;
    expect(await read('3.0.3')).toEqual(await read('3.1.0'));
  });
});
