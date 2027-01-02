import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Constraints, Field, TypeRef } from '../../src/ir/types.js';
import { parseSpec } from '../../src/parser/parse.js';
import { extractConstraints, type SchemaObject } from '../../src/parser/schemas.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const array = { type: 'array' };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema.
const conditional = { if: { minItems: 1 }, then: { maxItems: 2 } };

/** The lower bounds and the upper bounds that the branches of a union can agree on. */
const LOWER = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'] as const;
const UPPER = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'] as const;
const BOUNDS = [...LOWER, ...UPPER];
const isLower = (key: string) => (LOWER as readonly string[]).includes(key);

describe('the limits that each branch of a union that types nothing writes (#1067)', () => {
  describe.each(['anyOf', 'oneOf'] as const)('%s', (union) => {
    it.each(BOUNDS)('carries the loosest %s of the branches', (key) => {
      const loosest = isLower(key) ? 2 : 5;
      expect(extractConstraints({ [union]: [{ [key]: 2 }, { [key]: 5, title: 'Other' }] })).toEqual({ [key]: loosest });
      expect(extractConstraints({ [union]: [{ [key]: 5 }, { [key]: 2 }] })).toEqual({ [key]: loosest });
      // Three branches, with the loosest value in the second one and in the third one.
      expect(extractConstraints({ [union]: [{ [key]: 3 }, { [key]: loosest }, { [key]: 4 }] })).toEqual({
        [key]: loosest,
      });
      expect(extractConstraints({ [union]: [{ [key]: 3 }, { [key]: 4 }, { [key]: loosest }] })).toEqual({
        [key]: loosest,
      });
      // The same value in each branch is the value of the schema.
      expect(extractConstraints({ [union]: [{ [key]: 3 }, { [key]: 3, description: 'Three.' }] })).toEqual({
        [key]: 3,
      });
    });

    it.each(BOUNDS)('carries no %s that one branch does not write', (key) => {
      for (const open of [{ title: 'Open' }, {}, { description: 'Any value.' }, { [key]: '2' }, { [key]: null }]) {
        expect(extractConstraints({ [union]: [{ [key]: 2 }, open] })).toBeUndefined();
        expect(extractConstraints({ [union]: [open, { [key]: 2 }] })).toBeUndefined();
        expect(extractConstraints({ [union]: [{ [key]: 2 }, { [key]: 5 }, open] })).toBeUndefined();
      }
    });

    it('carries a pattern and a multipleOf where each branch writes the same value', () => {
      expect(extractConstraints({ [union]: [{ pattern: '^a' }, { pattern: '^a', title: 'Other' }] })).toEqual({
        pattern: '^a',
      });
      expect(extractConstraints({ [union]: [{ pattern: '^a' }, { pattern: 'b$' }] })).toBeUndefined();
      expect(extractConstraints({ [union]: [{ pattern: '^a' }, { title: 'Open' }] })).toBeUndefined();
      expect(extractConstraints({ [union]: [{ multipleOf: 4 }, { multipleOf: 4 }, { multipleOf: 4 }] })).toEqual({
        multipleOf: 4,
      });
      expect(extractConstraints({ [union]: [{ multipleOf: 4 }, { multipleOf: 6 }] })).toBeUndefined();
      expect(extractConstraints({ [union]: [{ multipleOf: 4 }, { multipleOf: 4 }, {}] })).toBeUndefined();
    });

    it('carries uniqueItems where each branch writes true', () => {
      expect(extractConstraints({ [union]: [{ uniqueItems: true }, { uniqueItems: true, title: 'Set' }] })).toEqual({
        uniqueItems: true,
      });
      expect(extractConstraints({ [union]: [{ uniqueItems: true }, { uniqueItems: false }] })).toBeUndefined();
      expect(extractConstraints({ [union]: [{ uniqueItems: true }, { maxItems: 3 }] })).toBeUndefined();
    });

    it('carries only the keywords that each branch writes', () => {
      expect(extractConstraints({ [union]: [{ maxItems: 3, minItems: 1 }, { maxItems: 5 }] })).toEqual({ maxItems: 5 });
      expect(
        extractConstraints({
          [union]: [
            { minLength: 2, maxLength: 8, pattern: '^a' },
            { minLength: 1, maxLength: 9, pattern: '^a' },
          ],
        }),
      ).toEqual({ minLength: 1, maxLength: 9, pattern: '^a' });
      // The branches have no keyword in common.
      expect(extractConstraints({ [union]: [{ maxItems: 0 }, { minItems: 2 }] })).toBeUndefined();
      expect(extractConstraints({ [union]: [{ maxLength: 3 }, { pattern: '^a' }] })).toBeUndefined();
      // An inclusive bound and an exclusive bound are two keywords.
      expect(extractConstraints({ [union]: [{ minimum: 5 }, { exclusiveMinimum: 3 }] })).toBeUndefined();
      expect(extractConstraints({ [union]: [{ minimum: 5 }, { minimum: 2, exclusiveMinimum: 4 }] })).toEqual({
        minimum: 2,
      });
    });

    // A bound on the matches of `contains` counts the matches of the `contains` of its own branch.
    // A rule that is a schema is compared as a whole, so two branches cannot give a loosest one.
    it.each<[string, SchemaObject]>([
      ['minContains', { contains: string, minContains: 2 }],
      ['maxContains', { contains: string, maxContains: 2 }],
      ['contains', { contains: string }],
      ['not', { not: { const: 'x' } }],
      ['if and then', conditional],
      ['propertyNames', { propertyNames: { pattern: '^a' } }],
      ['dependentRequired', { dependentRequired: { a: ['b'] } }],
      ['dependentSchemas', { dependentSchemas: { a: { required: ['b'] } } }],
      ['contentEncoding', { contentEncoding: 'base64' }],
      ['contentMediaType', { contentMediaType: 'image/png' }],
      ['unevaluatedItems', { unevaluatedItems: false }],
      ['unevaluatedProperties', { unevaluatedProperties: false }],
    ])('carries no %s, also where each branch writes the same one', (_name, branch) => {
      expect(extractConstraints({ [union]: [branch, { ...branch, title: 'Other' }] })).toBeUndefined();
      // A bound beside it in each branch is carried alone.
      expect(
        extractConstraints({
          [union]: [
            { ...branch, maxItems: 1 },
            { ...branch, maxItems: 3 },
          ],
        }),
      ).toEqual({
        maxItems: 3,
      });
    });

    it('conjoins the limits of the union with the own limits and with the limits of an allOf member', () => {
      const limited = { [union]: [{ maxItems: 3 }, { maxItems: 5 }] };
      // The stricter bound stays, as for two levels of one schema.
      expect(extractConstraints({ ...limited, maxItems: 1 })).toEqual({ maxItems: 1 });
      expect(extractConstraints({ ...limited, maxItems: 9 })).toEqual({ maxItems: 5 });
      expect(extractConstraints({ ...limited, minItems: 1 })).toEqual({ minItems: 1, maxItems: 5 });
      expect(extractConstraints({ ...limited, allOf: [{ maxItems: 4 }] })).toEqual({ maxItems: 4 });
      // The union of an allOf member limits the schema too.
      expect(extractConstraints({ minItems: 1, allOf: [limited, { title: 'Tags' }] })).toEqual({
        minItems: 1,
        maxItems: 5,
      });
      // An own pattern stays where the branches agree on another one.
      expect(extractConstraints({ pattern: '^a', [union]: [{ pattern: 'b$' }, { pattern: 'b$' }] })).toEqual({
        pattern: '^a',
      });
    });

    it('reads an OpenAPI 3.0 exclusive bound of a branch as the bound that it makes exclusive', () => {
      const exclusive = (minimum: number) => ({ minimum, exclusiveMinimum: true });
      expect(extractConstraints({ [union]: [exclusive(1), exclusive(3)] })).toEqual({ exclusiveMinimum: 1 });
      // One branch has an inclusive bound and the other an exclusive one: two keywords.
      expect(extractConstraints({ [union]: [exclusive(1), { minimum: 3 }] })).toBeUndefined();
      expect(extractConstraints({ [union]: [{ maximum: 9, exclusiveMaximum: true }, { maximum: 4 }] })).toBeUndefined();
    });

    it('drops an unevaluatedItems rule exactly where the branches give maxItems: 0', () => {
      // The walk that finds the positions of the rule and the reader of the limits are one reading.
      const options = [
        { maxItems: 0 },
        { maxItems: 1 },
        { maxItems: 0, title: 'None' },
        { maxItems: '0' },
        { title: 'Open' },
      ];
      for (const count of [2, 3]) {
        for (const variants of tuples(options as SchemaObject[], count)) {
          const limits = extractConstraints({ [union]: variants, unevaluatedItems: false });
          expect(limits?.unevaluatedItems === undefined, JSON.stringify(variants)).toBe(limits?.maxItems === 0);
        }
      }
    });

    it('reads no limit from a union that types the schema, or that has a branch that is no schema', () => {
      // Each variant of a union that types the schema has its own limits.
      for (const typing of [
        { ...array, maxItems: 5 },
        { ...ref('Tags'), maxItems: 5 },
        { items: string, maxItems: 5 },
        { const: 'x', maxItems: 5 },
        { enum: ['x'], maxItems: 5 },
        { properties: { a: string }, maxItems: 5 },
        { allOf: [{ maxItems: 5 }], maxItems: 5 },
        { anyOf: [{ maxItems: 5 }, { maxItems: 5 }], maxItems: 5 },
      ]) {
        expect(extractConstraints({ [union]: [{ maxItems: 3 }, typing] })).toBeUndefined();
        expect(extractConstraints({ [union]: [typing, { maxItems: 3 }, { maxItems: 4 }] })).toBeUndefined();
      }
      for (const branch of [true, false, 1, 0, 'x', '', [], [{ maxItems: 3 }]]) {
        const variants = [{ maxItems: 3 }, branch, { maxItems: 4 }] as SchemaObject[];
        expect(extractConstraints({ [union]: variants })).toBeUndefined();
      }
      // A schema that is a branch of its own union: that branch writes a union, which types.
      const loop: SchemaObject = { maxItems: 2 };
      loop[union] = [loop, { maxItems: 3 }];
      expect(extractConstraints(loop)).toEqual({ maxItems: 2 });
    });

    it('reads a union of no branch and a union of one branch as before', () => {
      expect(extractConstraints({ [union]: [] })).toBeUndefined();
      expect(extractConstraints({ maxItems: 2, [union]: [] })).toEqual({ maxItems: 2 });
      // A union of one branch is that branch.
      expect(extractConstraints({ [union]: [{ maxItems: 3 }] })).toEqual({ maxItems: 3 });
      expect(extractConstraints({ [union]: [{ maxItems: 3 }, { type: 'null' }] })).toEqual({ maxItems: 3 });
    });
  });

  it('reads each of the two unions of one schema', () => {
    const schema = { oneOf: [{ maxItems: 3 }, { maxItems: 4 }], anyOf: [{ maxItems: 1 }, { maxItems: 2 }] };
    expect(extractConstraints(schema)).toEqual({ maxItems: 2 });
    expect(extractConstraints({ oneOf: [{ minItems: 1 }, { minItems: 2 }], anyOf: schema.anyOf })).toEqual({
      minItems: 1,
      maxItems: 2,
    });
    // One union types the schema: the other one still limits it.
    const typed = { oneOf: [{ ...array, maxItems: 3 }, string], anyOf: schema.anyOf };
    expect(extractConstraints(typed)).toEqual({ maxItems: 2 });
  });
});

// ---------------------------------------------------------------------------
// The limits in the IR, at each site.
// ---------------------------------------------------------------------------

function document(schemas: Record<string, unknown>, openapi: string, extra: { parameters?: unknown[] } = {}) {
  const content = { 'application/json': { schema: ref('Pet') } };
  const post = {
    operationId: 'createPet',
    ...(extra.parameters && { parameters: extra.parameters }),
    requestBody: { content },
    responses: { 201: { description: 'Created', headers: { 'X-Tags': { schema: ref('Limited') } } } },
  };
  return { openapi, info: { title: 'Pets', version: '1' }, paths: { '/pets': { post } }, components: { schemas } };
}

async function parse(doc: unknown) {
  return parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc as never });
}

/** The limits of a type, below a nullable wrapper. */
function typeLimits(type: TypeRef | undefined): Constraints | undefined {
  if (type?.kind === 'nullable') return typeLimits(type.inner);
  return type && 'constraints' in type ? type.constraints : undefined;
}

describe.each(['3.1.0', '3.0.3'])('a union of limits in a document (OpenAPI %s, #1067)', (openapi) => {
  const union = { anyOf: [{ maxItems: 0 }, { maxItems: 2, title: 'Pair' }] };
  const schemas = (tags: unknown, more: Record<string, unknown> = {}) => ({
    Pet: { type: 'object', properties: { name: string, tags } },
    Limited: { ...array, items: string, ...union },
    ...more,
  });
  const field = async (tags: unknown, more?: Record<string, unknown>): Promise<Field | undefined> => {
    const spec = await parse(document(schemas(tags, more), openapi));
    return spec.models.find((model) => model.name === 'Pet')?.fields.find(({ name }) => name === 'tags');
  };

  it('carries the limit on the field and on its type', async () => {
    const tags = await field({ ...array, ...union });
    expect(tags?.constraints).toEqual({ maxItems: 2 });
    expect(tags?.type).toEqual({
      kind: 'array',
      items: { kind: 'primitive', type: 'unknown' },
      constraints: { maxItems: 2 },
    });
  });

  it('gives one IR for the union and for the limit written on the schema', async () => {
    for (const [limited, written] of [
      [
        { ...array, ...union },
        { ...array, maxItems: 2 },
      ],
      [
        { ...array, items: string, oneOf: [{ minItems: 1 }, { minItems: 1, description: 'One or more.' }] },
        { ...array, items: string, minItems: 1 },
      ],
      [
        {
          ...string,
          anyOf: [
            { maxLength: 8, pattern: '^a' },
            { maxLength: 4, pattern: '^a' },
          ],
        },
        { ...string, maxLength: 8, pattern: '^a' },
      ],
      [
        {
          ...integer,
          oneOf: [
            { minimum: 1, multipleOf: 2 },
            { minimum: 3, multipleOf: 2 },
            { minimum: 2, multipleOf: 2 },
          ],
        },
        { ...integer, minimum: 1, multipleOf: 2 },
      ],
    ]) {
      expect(await parse(document(schemas(limited), openapi))).toEqual(
        await parse(document(schemas(written), openapi)),
      );
    }
  });

  it('carries the limit at each site that has a type', async () => {
    const text = { ...string, anyOf: [{ maxLength: 3 }, { maxLength: 5 }] };
    const parameters = [
      { name: 'filter', in: 'query', schema: text },
      { name: 'X-Filter', in: 'header', schema: text },
    ];
    const Pet = {
      type: 'object',
      properties: {
        items: { ...array, items: text },
        values: { type: 'object', additionalProperties: text },
        limited: ref('Limited'),
        narrowed: { maxItems: 1, allOf: [ref('Limited')] },
      },
      anyOf: [{ minProperties: 1 }, { minProperties: 2, title: 'Two' }],
    };
    const Limited = { ...array, items: string, ...union };
    const spec = await parse(document({ Pet, Limited }, openapi, { parameters }));
    const [createPet] = spec.services.flatMap((service) => service.operations);
    for (const parameter of [...createPet.queryParams, ...createPet.headerParams]) {
      expect(parameter.constraints, parameter.name).toEqual({ maxLength: 5 });
      expect(typeLimits(parameter.type), parameter.name).toEqual({ maxLength: 5 });
    }
    const pet = spec.models.find((model) => model.name === 'Pet');
    const fields = Object.fromEntries((pet?.fields ?? []).map((item) => [item.name, item]));
    const limited = { kind: 'primitive', type: 'string', constraints: { maxLength: 5 } };
    expect(fields.items.type).toEqual({ kind: 'array', items: limited });
    expect(fields.values.type).toEqual({ kind: 'map', valueType: limited });
    // A `$ref` to an array component reads the limits of the component, with the union among them.
    expect(fields.limited.constraints).toEqual({ maxItems: 2 });
    expect(fields.narrowed.constraints).toEqual({ maxItems: 1 });
    // A model reads the union that stands beside its properties.
    expect(pet?.constraints).toEqual({ minProperties: 1 });
    expect(typeLimits(createPet.responseHeaders?.[0]?.type)).toEqual({ maxItems: 2 });
  });

  it('leaves each other union as it was', async () => {
    const plain = await field(array);
    // A branch with no limit admits each array.
    expect(await field({ ...array, anyOf: [{ maxItems: 0 }, { title: 'Open' }] })).toEqual(plain);
    expect(await field({ ...array, anyOf: [{ title: 'One' }, { title: 'Other' }] })).toEqual(plain);
    // The branches agree on no keyword.
    expect(await field({ ...array, oneOf: [{ maxItems: 0 }, { minItems: 2 }] })).toEqual(plain);
    // A union that types the schema keeps the limits on its variants.
    const typed = await field({ ...array, anyOf: [{ items: string }, { maxItems: 0 }] });
    expect(typed?.constraints).toBeUndefined();
    expect(typed?.type).toEqual({
      kind: 'union',
      variants: [
        { kind: 'array', items: { kind: 'primitive', type: 'string' } },
        { kind: 'primitive', type: 'unknown', constraints: { maxItems: 0 } },
      ],
      compositionKind: 'anyOf',
    });
    const named = await field({ ...array, anyOf: [ref('Empty'), { maxItems: 0 }] }, { Empty: { maxItems: 0 } });
    expect(named?.constraints).toBeUndefined();
    expect(named?.type).toMatchObject({ kind: 'union' });
  });

  it('closes a tuple by the limit, and drops a rule that the limit leaves no position', async () => {
    const head = { prefixItems: [string] };
    const closed = {
      kind: 'array',
      prefixItems: [{ kind: 'primitive', type: 'string' }],
      closed: true,
      items: { kind: 'primitive', type: 'unknown' },
      constraints: { maxItems: 1 },
    };
    const tuple = { ...array, ...head, anyOf: [{ maxItems: 1 }, { maxItems: 0 }] };
    expect((await field(tuple))?.type).toEqual(closed);
    expect(await field({ ...tuple, unevaluatedItems: false })).toEqual(await field(tuple));
    // The loosest limit is 2, which leaves the second position to the rule: the rule closes the tuple.
    const ruled = { ...array, ...head, anyOf: [{ maxItems: 1 }, { maxItems: 2 }] };
    expect((await field(ruled))?.type).not.toHaveProperty('closed');
    expect((await field({ ...ruled, unevaluatedItems: false }))?.type).toMatchObject({
      closed: true,
      constraints: { maxItems: 2 },
    });
    const empty = { ...array, anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'None' }] };
    expect(await field({ ...empty, unevaluatedItems: false })).toEqual(await field(empty));
    expect((await field(empty))?.constraints).toEqual({ maxItems: 0 });
  });
});

// ---------------------------------------------------------------------------
// The limits are never tighter than the schema.
// ---------------------------------------------------------------------------

/** The patterns of the matrix, as tests with no regular expression. */
const PATTERNS: Record<string, (text: string) => boolean> = {
  '^a': (text) => text.startsWith('a'),
  b$: (text) => text.endsWith('b'),
};

/**
 * Whether `value` is valid for `schema`, for the keywords of the matrix: the bounds, `pattern`,
 * `multipleOf`, `uniqueItems`, `anyOf` and `oneOf`. Each other keyword admits each value. A
 * validator by hand, so that the test does not ask the parser what a union admits.
 */
function accepts(schema: Record<string, unknown>, value: unknown): boolean {
  const list = (key: string) => (schema[key] as Record<string, unknown>[] | undefined) ?? [];
  const number = (key: string) => schema[key] as number | undefined;
  const matches = (branches: Record<string, unknown>[]) => branches.filter((branch) => accepts(branch, value)).length;
  if (schema.anyOf !== undefined && matches(list('anyOf')) === 0) return false;
  if (schema.oneOf !== undefined && matches(list('oneOf')) !== 1) return false;
  const within = (size: number, min: string, max: string) =>
    size >= (number(min) ?? -Infinity) && size <= (number(max) ?? Infinity);
  if (typeof value === 'number') {
    if (!within(value, 'minimum', 'maximum')) return false;
    if (value <= (number('exclusiveMinimum') ?? -Infinity) || value >= (number('exclusiveMaximum') ?? Infinity)) {
      return false;
    }
    const step = number('multipleOf');
    return step === undefined || value % step === 0;
  }
  if (typeof value === 'string') {
    const pattern = schema.pattern as string | undefined;
    return within(value.length, 'minLength', 'maxLength') && (pattern === undefined || PATTERNS[pattern]!(value));
  }
  if (Array.isArray(value)) {
    if (schema.uniqueItems === true && new Set(value).size !== value.length) return false;
    return within(value.length, 'minItems', 'maxItems');
  }
  if (typeof value === 'object' && value !== null)
    return within(Object.keys(value).length, 'minProperties', 'maxProperties');
  return true;
}

/** Each way to take `count` values from `values`, with repeats. */
function tuples<T>(values: readonly T[], count: number): T[][] {
  if (count === 0) return [[]];
  return tuples(values, count - 1).flatMap((rest) => values.map((value) => [...rest, value]));
}

describe('the limits of a union are never tighter than the union (#1067)', () => {
  const numbers = [-1, 0, 1, 2, 3, 4, 5, 6, 2.5];
  const texts = ['', 'a', 'b', 'ab', 'ba', 'aab', 'abab'];
  const lists = [[], [1], [1, 1], [1, 2], [1, 2, 3], [1, 2, 2, 1]];
  const objects = [{}, { a: 1 }, { a: 1, b: 2 }, { a: 1, b: 2, c: 3 }];
  const samples: unknown[] = [numbers, texts, lists, objects, [null, true]].flat();
  // One keyword with a value, or no keyword (a branch that admits each value).
  const branchesOf = (key: string, values: readonly unknown[]): Record<string, unknown>[] => [
    ...values.map((value) => ({ [key]: value })),
    { title: 'Open' },
  ];
  const choices: [string, Record<string, unknown>[]][] = [
    ...BOUNDS.map((key): [string, Record<string, unknown>[]] => [key, branchesOf(key, [0, 1, 3])]),
    ['pattern', branchesOf('pattern', ['^a', 'b$'])],
    ['multipleOf', branchesOf('multipleOf', [2, 3])],
    ['uniqueItems', branchesOf('uniqueItems', [true, false])],
  ];

  it.each(choices)('for each union of two or three branches that write %s', (key, branches) => {
    let unions = 0;
    let carried = 0;
    let accepted = 0;
    for (const count of [2, 3]) {
      for (const variants of tuples(branches, count)) {
        for (const union of ['anyOf', 'oneOf']) {
          // With an own limit of the same keyword beside the union, and without one.
          for (const own of [{}, branches[0]!]) {
            const schema = { ...own, [union]: variants };
            const limits = extractConstraints(schema as SchemaObject) ?? {};
            unions++;
            // The hand rule: a bound is the loosest one, and each other keyword is the one value.
            const written = variants.map((variant) => variant[key]);
            const agreed = written.every((value) => value !== undefined)
              ? isLower(key)
                ? Math.min(...(written as number[]))
                : (UPPER as readonly string[]).includes(key)
                  ? Math.max(...(written as number[]))
                  : written.every((value) => value === written[0]) && written[0] !== false
                    ? written[0]
                    : undefined
              : undefined;
            if (agreed !== undefined) carried++;
            if (Object.keys(own).length === 0)
              expect(limits, JSON.stringify(schema)).toEqual(agreed === undefined ? {} : { [key]: agreed });
            for (const value of samples) {
              if (!accepts(schema, value)) continue;
              accepted++;
              expect(
                accepts(limits as Record<string, unknown>, value),
                `${JSON.stringify(schema)} admits ${JSON.stringify(value)}`,
              ).toBe(true);
            }
          }
        }
      }
    }
    // Each list of two and of three branches, for the two unions, with an own limit and without one.
    expect(unions).toBe((branches.length ** 2 + branches.length ** 3) * 4);
    expect(carried).toBeGreaterThan(0);
    expect(accepted).toBeGreaterThan(unions);
  });

  it('for two keywords in each branch', () => {
    const pairs = tuples([0, 2], 2).map(([minItems, maxItems]) => ({ minItems, maxItems }));
    for (const variants of tuples([...pairs, { maxItems: 1 }, { minItems: 1 }, {}], 2)) {
      for (const union of ['anyOf', 'oneOf']) {
        const schema = { [union]: variants };
        const limits = (extractConstraints(schema as SchemaObject) ?? {}) as Record<string, unknown>;
        for (const value of samples) {
          if (accepts(schema, value)) expect(accepts(limits, value), JSON.stringify([schema, value])).toBe(true);
        }
      }
    }
  });
});
