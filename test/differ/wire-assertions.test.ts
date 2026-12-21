import { describe, expect, it } from 'vitest';
import { extractConstraints } from '../../src/parser/schemas.js';
import { constraintsShift } from '../../src/differ/constraints.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const number = { type: 'number' };
const integer = { type: 'integer' };
const boolean = { type: 'boolean' };
const typed = { properties: { count: integer } };
const object = { type: 'object' };
// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema.
const condition = (test: unknown, rule: unknown) => ({ if: test, then: rule });

describe('wire checks on combined assertions', () => {
  it.each([
    [{ multipleOf: 2 }, { multipleOf: 3 }],
    [{ dependentRequired: { id: ['x'] } }, { dependentRequired: { id: ['y'] } }],
    [{ patternProperties: { '^x': integer } }, { patternProperties: { '^y': string } }],
    [{ prefixItems: [{ minLength: 4 }] }, { prefixItems: [string] }],
    [{ prefixItems: [{ maxLength: 4 }] }, { items: string }],
    [{ oneOf: [string, integer] }, { oneOf: [string, boolean] }],
    [{ anyOf: [string, integer] }, { anyOf: [string, boolean] }],
    [{ oneOf: [string, integer] }, { anyOf: [string, boolean] }],
  ])('retains %j beside %j regardless of allOf order', (limit, other) => {
    const both = { allOf: [limit, other] };
    const reversed = { allOf: [other, limit] };
    expect(schemaVerdict({}, both, {}, other, 'response')).toBe('breaking');
    expect(schemaVerdict({}, both, {}, other, 'request')).toBe('additive');
    expect(schemaVerdict({}, other, {}, reversed, 'request')).toBe('breaking');
    expect(schemaVerdict({}, both, {}, reversed, 'request')).toBeUndefined();
  });

  it('recognizes equivalent combined integer divisors', () => {
    const both = { allOf: [{ multipleOf: 2 }, { multipleOf: 3 }] };
    expect(schemaVerdict({}, both, {}, { multipleOf: 6 }, 'request')).toBeUndefined();
  });

  it('detects new overlap in oneOf and allows disjoint alternatives', () => {
    const initial = { oneOf: [string, number] };
    const overlap = { oneOf: [string, number, integer] };
    expect(schemaVerdict({}, initial, {}, overlap, 'request')).toBe('breaking');
    expect(schemaVerdict({}, overlap, {}, initial, 'response')).toBe('breaking');
    expect(schemaVerdict({}, overlap, {}, overlap, 'request')).toBeUndefined();
    expect(schemaVerdict({}, overlap, {}, { oneOf: [integer, number, string] }, 'request')).toBeUndefined();
    expect(schemaVerdict({}, initial, {}, { oneOf: [boolean, string, number] }, 'request')).toBe('additive');
    expect(schemaVerdict({}, { anyOf: initial.oneOf }, {}, { anyOf: overlap.oneOf }, 'request')).not.toBe('breaking');
    expect(schemaVerdict({}, initial, {}, { oneOf: [string, number, string] }, 'request')).toBe('breaking');
  });

  it('checks newly named properties against the old catch-all schema', () => {
    const next = { ...object, ...typed };
    expect(schemaVerdict({}, object, {}, next, 'request')).toBe('breaking');
    expect(schemaVerdict({}, object, {}, next, 'reply')).toBe('breaking');
    for (const [additionalProperties, verdict] of [
      [false, 'additive'],
      [string, 'breaking'],
      [integer, 'additive'],
      [true, 'breaking'],
    ] as const) {
      expect(
        schemaVerdict({}, { ...object, additionalProperties }, {}, { ...next, additionalProperties }, 'request'),
      ).toBe(verdict);
    }
    expect(schemaVerdict({}, object, {}, { ...object, properties: { count: {} } }, 'request')).toBe('additive');
  });

  it.each([
    [condition(true, typed), condition(true, {})],
    [
      { if: false, else: typed },
      { if: false, else: {} },
    ],
    [condition({ required: ['id'] }, typed), condition({ required: ['id'] }, {})],
    [
      { if: { required: ['id'] }, else: typed },
      { if: { required: ['id'] }, else: {} },
    ],
    [{ dependentSchemas: { id: typed } }, {}],
  ])('keeps names evaluated by %j under unevaluatedProperties', (a, b) => {
    const closed = { ...object, properties: { id: string }, unevaluatedProperties: false };
    const old = { ...closed, ...a };
    const next = { ...closed, ...b };
    expect(schemaVerdict({}, old, {}, next, 'request')).toBe('breaking');
    expect(schemaVerdict({}, next, {}, old, 'response')).toBe('breaking');
  });
});

describe('equivalent wire declarations', () => {
  it('keeps response annotations out of exclusive overlap checks', () => {
    const before = { oneOf: [number, integer] };
    const after = { oneOf: [{ ...number, default: 0.5 }, integer] };
    expect(schemaVerdict({}, before, {}, after, 'response')).toBe('additive');
    expect(schemaVerdict({}, after, {}, before, 'response')).toBe('additive');
    expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
  });

  it.each(['^x-', '^x-id$', 'id$', '^x-.*$'])('checks an optional property against pattern %s', (pattern) => {
    const base = { ...object, patternProperties: { [pattern]: string } };
    const withField = { ...base, properties: { 'x-id': string } };
    expect(schemaVerdict({}, base, {}, withField, 'request')).toBeUndefined();
    expect(schemaVerdict({}, withField, {}, base, 'request')).toBeUndefined();
    expect(schemaVerdict({}, base, {}, { ...base, properties: { 'x-id': integer } }, 'request')).toBe('breaking');
    expect(schemaVerdict({}, base, {}, { ...base, properties: { other: string } }, 'request')).toBe('breaking');
  });

  it('applies pattern rules even when other keys are forbidden', () => {
    const base = { ...object, patternProperties: { '^x-': string }, additionalProperties: false };
    const withField = { ...base, properties: { 'x-id': integer } };
    expect(schemaVerdict({}, base, {}, withField, 'request')).toBe('breaking');
  });

  it('keeps conditional scopes attached to their triggers when allOf changes order', () => {
    const x = condition({ required: ['a'] }, { properties: { x: string } });
    const y = condition({ required: ['b'] }, { properties: { y: integer } });
    const before = { ...object, allOf: [x, y], unevaluatedProperties: false };
    const after = { ...before, allOf: [y, x] };
    expect(
      constraintsShift({ constraints: extractConstraints(before) }, { constraints: extractConstraints(after) }),
    ).toBeUndefined();
    expect(schemaVerdict({}, before, {}, after, 'request')).toBeUndefined();
    expect(schemaVerdict({}, before, {}, after, 'response')).toBeUndefined();
  });
});

describe('properties evaluated before unevaluatedProperties', () => {
  it.each([
    condition(true, typed),
    condition({}, typed),
    { if: false, else: typed },
    { allOf: [condition(true, typed)] },
    { dependentSchemas: { count: typed } },
  ])('recognizes a redundant top-level property beside %j', (rules) => {
    const evaluated = { ...object, ...rules, unevaluatedProperties: false };
    const both = { ...evaluated, ...typed };
    expect(schemaVerdict({}, both, {}, evaluated, 'request')).toBeUndefined();
    expect(schemaVerdict({}, evaluated, {}, both, 'request')).toBeUndefined();
    expect(schemaVerdict({}, both, {}, { ...object, unevaluatedProperties: false }, 'request')).toBe('breaking');
  });

  it('does not exempt a field when the condition can fail', () => {
    const guarded = { ...object, ...condition({ required: ['id'] }, typed), unevaluatedProperties: false };
    expect(schemaVerdict({}, { ...guarded, ...typed }, {}, guarded, 'request')).toBe('breaking');
  });
});

describe('required dependency triggers across allOf', () => {
  const required = { required: ['id'] };
  const dependent = { dependentSchemas: { id: typed } };
  const base = { ...object, properties: { id: string }, unevaluatedProperties: false };
  const old = { ...base, ...dependent, ...required };
  const doc = { openapi: '3.1.0', components: { schemas: { Required: required } } };
  it.each([
    { ...dependent, allOf: [required] },
    { ...dependent, allOf: [{ $ref: '#/components/schemas/Required' }] },
    { ...required, allOf: [dependent] },
    { allOf: [required, dependent] },
    { allOf: [dependent, required] },
  ])('sees the same required property in %j', (members) => {
    const next = { ...base, ...members };
    expect(schemaVerdict(doc, old, doc, next, 'request')).toBeUndefined();
    expect(schemaVerdict(doc, next, doc, old, 'request')).toBeUndefined();
  });
  it('keeps untriggered dependent names separate', () => {
    const next = { ...base, ...dependent, allOf: [{ required: ['other'] }] };
    expect(schemaVerdict(doc, old, doc, next, 'request')).toBe('breaking');
  });
});

describe('independent allOf declarations', () => {
  it('intersects type lists in either order', () => {
    const a = { type: ['string', 'integer'] };
    const b = { type: ['string', 'boolean'] };
    for (const allOf of [
      [a, b],
      [b, a],
    ]) {
      expect(schemaVerdict({}, { allOf }, {}, string, 'response')).toBeUndefined();
      expect(schemaVerdict({}, { allOf }, {}, b, 'response')).toBe('breaking');
      expect(schemaVerdict({}, { allOf }, {}, b, 'request')).toBe('additive');
      expect(schemaVerdict({}, b, {}, { allOf }, 'request')).toBe('breaking');
    }
  });

  it('intersects numeric subtypes, null and disjoint declarations', () => {
    const a = { type: ['number', 'boolean', 'null'] };
    const b = { type: ['integer', 'string', 'null'] };
    expect(schemaVerdict({}, { allOf: [a, b] }, {}, { type: ['null', 'integer'] }, 'request')).toBeUndefined();
    expect(schemaVerdict({}, { allOf: [integer, number] }, {}, integer, 'request')).toBeUndefined();
    expect(
      schemaVerdict({}, { allOf: [{ ...string, nullable: true }, string] }, {}, string, 'request'),
    ).toBeUndefined();
    const empty = { allOf: [integer, string] };
    expect(schemaVerdict({}, string, {}, empty, 'request')).toBe('breaking');
    expect(schemaVerdict({}, empty, {}, false, 'request')).toBeUndefined();
  });

  it.each([false, string])('applies a sibling catch-all %j to the named field', (additionalProperties) => {
    const together = { ...object, ...typed, additionalProperties };
    for (const apart of [
      { ...object, ...typed, allOf: [{ additionalProperties }] },
      { ...object, allOf: [{ additionalProperties }, typed] },
      { ...object, allOf: [typed, { additionalProperties }] },
    ]) {
      expect(schemaVerdict({}, together, {}, apart, 'request')).toBe('breaking');
      expect(schemaVerdict({}, apart, {}, together, 'request')).toBe('additive');
      expect(schemaVerdict({}, apart, {}, together, 'response')).toBe('breaking');
    }
  });

  it('respects properties and patterns local to each catch-all', () => {
    const catchAll = { patternProperties: { '^c': integer }, additionalProperties: false };
    const together = { ...object, ...typed, ...catchAll };
    const apart = { ...object, ...typed, allOf: [catchAll] };
    expect(schemaVerdict({}, together, {}, apart, 'request')).toBeUndefined();
    const closed = { ...object, allOf: [catchAll, { additionalProperties: false }, typed] };
    expect(schemaVerdict({}, together, {}, closed, 'request')).toBe('breaking');
    expect(schemaVerdict({}, together, {}, { ...object, allOf: [together] }, 'request')).toBeUndefined();
  });
});

describe('wire assertions constrained by siblings', () => {
  it('keeps only enum values allowed by every declared type', () => {
    const mixed = { type: ['string', 'boolean'], enum: ['ok', true] };
    const limited = { allOf: [mixed, string] };
    expect(schemaVerdict({}, limited, {}, { const: 'ok' }, 'request')).toBeUndefined();
    expect(schemaVerdict({}, { allOf: [{ const: false }, string] }, {}, false, 'request')).toBeUndefined();
  });

  it('keeps an independent catch-all for keys declared only by pattern', () => {
    const patterned = { patternProperties: { '^x-': string } };
    const together = { ...object, ...patterned, additionalProperties: false };
    const apart = { ...object, allOf: [patterned, { additionalProperties: false }] };
    expect(schemaVerdict({}, together, {}, apart, 'request')).toBe('breaking');
    expect(schemaVerdict({}, apart, {}, together, 'request')).toBe('additive');
  });
});

describe('named exceptions to a closed object', () => {
  it.each(['^x$', '^x', 'x$'])('checks the matching %s assertion separately from the catch-all', (pattern) => {
    const closed = { ...object, properties: { x: string }, additionalProperties: false };
    const before = { ...closed, allOf: [{ patternProperties: { [pattern]: string } }] };
    const after = { ...closed, allOf: [{ patternProperties: { [pattern]: integer } }] };
    expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
    expect(schemaVerdict({}, after, {}, before, 'request')).toBe('additive');
    expect(schemaVerdict({}, after, {}, before, 'response')).toBe('breaking');
  });

  it('checks all overlapping patterns and leaves unrelated names alone', () => {
    const closed = { ...object, properties: { x: string }, additionalProperties: false };
    const before = { ...closed, allOf: [{ patternProperties: { '^x': string, x$: string } }] };
    const after = { ...closed, allOf: [{ patternProperties: { '^x': string, x$: { minLength: 3 } } }] };
    expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
    const unrelated = { ...closed, properties: { y: string } };
    expect(schemaVerdict({}, { ...before, ...unrelated }, {}, { ...after, ...unrelated }, 'request')).toBeUndefined();
  });

  it('terminates when patterns and named fields both refer to a recursive model', () => {
    const ref = { $ref: '#/components/schemas/Node' };
    const Node = {
      ...object,
      properties: { child: ref },
      additionalProperties: false,
      allOf: [{ patternProperties: { '^child$': { ...ref } } }],
    };
    const doc = { components: { schemas: { Node } } };
    expect(schemaVerdict(doc, ref, structuredClone(doc), ref, 'request')).toBeUndefined();
  });
});

it('uses the same JSON default equality for wire requests and responses', () => {
  const before = { ...object, default: { a: 1, sizes: [-0] } };
  const after = { ...object, default: { sizes: [0], a: 1 } };
  expect(schemaVerdict({}, before, {}, after, 'request')).toBeUndefined();
  expect(schemaVerdict({}, before, {}, after, 'response')).toBeUndefined();
  expect(schemaVerdict({}, before, {}, { ...after, default: null }, 'request')).toBe('breaking');
});

describe('oneOf validation beside discriminator dispatch', () => {
  const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
  const pet = (kind: object) => ({ ...object, required: ['kind'], properties: { kind } });
  const tagged = (...names: string[]) => ({
    oneOf: names.map(ref),
    discriminator: { propertyName: 'kind' },
  });

  it('rejects an overlapping variant even when all previous tags are present', () => {
    const doc = { components: { schemas: { Cat: pet(string), Bird: pet(string) } } };
    const old = tagged('Cat');
    const after = tagged('Cat', 'Bird');
    expect(schemaVerdict(doc, old, doc, after, 'request')).toBe('breaking');
    expect(schemaVerdict(doc, after, doc, old, 'response')).toBe('breaking');
    expect(schemaVerdict(doc, after, doc, tagged('Bird', 'Cat'), 'request')).toBeUndefined();
    const any = (schema: typeof old) => ({ anyOf: schema.oneOf, discriminator: schema.discriminator });
    expect(schemaVerdict(doc, any(old), doc, any(after), 'request')).toBe('additive');
  });

  it('distinguishes pinned branches and ignores extra names for a single branch', () => {
    const doc = { components: { schemas: { Cat: pet({ const: 'cat' }), Bird: pet({ const: 'bird' }) } } };
    const old = tagged('Cat');
    const after = tagged('Cat', 'Bird');
    expect(schemaVerdict(doc, old, doc, after, 'request')).toBe('additive');
    const aliases = { ...old, discriminator: { propertyName: 'kind', mapping: { cat: 'Cat', kitten: 'Cat' } } };
    expect(schemaVerdict(doc, old, doc, aliases, 'request')).toBe('additive');
    expect(schemaVerdict(doc, aliases, doc, aliases, 'request')).toBeUndefined();
    const loose = { components: { schemas: { ...doc.components.schemas, Bird: pet(string) } } };
    expect(schemaVerdict(doc, after, loose, after, 'request')).toBe('breaking');
  });
});
