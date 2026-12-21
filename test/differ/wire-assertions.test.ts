import { describe, expect, it } from 'vitest';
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
