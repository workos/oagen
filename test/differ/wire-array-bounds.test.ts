import { describe, expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const array = { type: 'array' };
const tuple = { ...array, prefixItems: [string] };
const closed = { ...tuple, unevaluatedItems: false };

describe('bounds in OpenAPI 3.0 allOf members', () => {
  const doc = { openapi: '3.0.3' };
  it.each([
    [{ minimum: 0, exclusiveMinimum: true }, { minimum: 5 }, { minimum: 5, exclusiveMinimum: true }],
    [{ maximum: 9, exclusiveMaximum: true }, { maximum: 5 }, { maximum: 5, exclusiveMaximum: true }],
  ])('keeps the exclusive flag tied to %j', (loose, inclusive, exclusive) => {
    for (const allOf of [
      [loose, inclusive],
      [inclusive, loose],
    ]) {
      const before = { type: 'number', allOf };
      expect(schemaVerdict(doc, before, doc, { type: 'number', ...inclusive }, 'request')).toBeUndefined();
      expect(schemaVerdict(doc, before, doc, { type: 'number', ...exclusive }, 'request')).toBe('breaking');
      expect(schemaVerdict(doc, { type: 'number', ...exclusive }, doc, before, 'response')).toBe('breaking');
    }
  });

  it('retains the stronger exclusive rule when a weaker member sets false', () => {
    const strict = { minimum: 5, exclusiveMinimum: true };
    const allOf = [strict, { minimum: 0, exclusiveMinimum: false }];
    expect(schemaVerdict(doc, { allOf }, doc, strict, 'request')).toBeUndefined();
    expect(schemaVerdict(doc, { minimum: 5 }, doc, { allOf }, 'request')).toBe('breaking');
  });
});

describe('unevaluatedItems coverage on the wire', () => {
  it('checks a closed or typed tail in each direction', () => {
    const typed = { ...tuple, unevaluatedItems: integer };
    expect(schemaVerdict({}, tuple, {}, closed, 'request')).toBe('breaking');
    expect(schemaVerdict({}, closed, {}, tuple, 'response')).toBe('breaking');
    expect(schemaVerdict({}, closed, {}, tuple, 'request')).toBe('additive');
    expect(schemaVerdict({}, tuple, {}, typed, 'request')).toBe('breaking');
    expect(schemaVerdict({}, typed, {}, { ...tuple, items: integer }, 'request')).toBeUndefined();
    expect(schemaVerdict({}, closed, {}, { ...tuple, items: false }, 'request')).toBeUndefined();
  });

  it('uses explicit items, including true, before the fallback', () => {
    for (const items of [integer, true, false]) {
      expect(schemaVerdict({}, { ...tuple, items }, {}, { ...closed, items }, 'request')).toBeUndefined();
      const viaMember = { ...tuple, allOf: [{ items }], unevaluatedItems: false };
      expect(schemaVerdict({}, { ...tuple, allOf: [{ items }] }, {}, viaMember, 'request')).toBeUndefined();
    }
  });

  it('exempts child positions but never those supplied by siblings', () => {
    const outer = { ...array, allOf: [tuple], unevaluatedItems: false };
    expect(schemaVerdict({}, outer, {}, closed, 'request')).toBeUndefined();
    for (const allOf of [
      [tuple, { unevaluatedItems: false }],
      [{ unevaluatedItems: false }, tuple],
    ]) {
      expect(schemaVerdict({}, closed, {}, { ...array, allOf }, 'request')).toBe('breaking');
    }
    const longer = { ...array, prefixItems: [string, integer], items: false };
    expect(schemaVerdict({}, longer, {}, { ...longer, allOf: [closed] }, 'request')).toBe('breaking');
  });

  it('follows a tuple reference from a sibling rule and a typed tail reference', () => {
    const doc = { openapi: '3.1.0', components: { schemas: { Head: tuple, Tail: integer } } };
    const viaRef = { $ref: '#/components/schemas/Head', unevaluatedItems: { $ref: '#/components/schemas/Tail' } };
    expect(schemaVerdict(doc, viaRef, doc, { ...tuple, items: integer }, 'request')).toBeUndefined();
    expect(schemaVerdict(doc, tuple, doc, viaRef, 'request')).toBe('breaking');
  });

  it('allows the selected union member to evaluate its own prefix', () => {
    const other = { ...array, prefixItems: [integer, string] };
    const before = { anyOf: [tuple, other], unevaluatedItems: false };
    const after = {
      anyOf: [
        { ...tuple, items: false },
        { ...other, items: false },
      ],
    };
    expect(schemaVerdict({}, before, {}, after, 'request')).toBeUndefined();
    expect(schemaVerdict({}, before, {}, { anyOf: [tuple, other] }, 'response')).toBe('breaking');
  });

  it('leaves positions matched by contains available', () => {
    const hasStrings = { ...array, contains: string };
    expect(
      schemaVerdict({}, { ...hasStrings, items: string }, {}, { ...hasStrings, unevaluatedItems: false }, 'request'),
    ).toBeUndefined();
    expect(schemaVerdict({}, hasStrings, {}, { ...hasStrings, unevaluatedItems: false }, 'request')).toBe('breaking');
  });
});
