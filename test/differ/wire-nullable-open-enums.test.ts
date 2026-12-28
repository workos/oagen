import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const nil = { type: 'null' };
const size = { ...string, enum: ['small', 'large'] };
const ref = { $ref: '#/components/schemas/Size' };
const doc = { openapi: '3.1.0', components: { schemas: { Size: size } } };

it.each([{ anyOf: [ref, nil] }, { oneOf: [nil, ref] }, { type: ['null', 'string'], enum: [...size.enum, null] }])(
  'recognizes the same nullable members when opening %j',
  (closed) => {
    for (const member of [ref, size]) {
      const open = { anyOf: [string, nil, member] };
      for (const side of ['request', 'response'] as const) {
        expect(schemaVerdict(doc, closed, doc, open, side)).toBeUndefined();
        expect(schemaVerdict(doc, open, doc, closed, side)).toBeUndefined();
      }
    }
  },
);

it('keeps the 3.0 nullable flag when opening an allOf reference', () => {
  const legacy = { ...doc, openapi: '3.0.3' };
  const closed = { allOf: [ref], nullable: true };
  const open = { anyOf: [ref, string], nullable: true };
  for (const side of ['request', 'response'] as const) {
    expect(schemaVerdict(legacy, closed, legacy, open, side)).toBeUndefined();
  }
});

it('preserves real changes to the values or nullability', () => {
  const closed = { anyOf: [size, nil] };
  const open = { anyOf: [size, string, nil] };
  const extra = { anyOf: [{ ...string, enum: [...size.enum, 'medium'] }, string, nil] };
  expect(schemaVerdict(doc, closed, doc, extra, 'response')).toBe('breaking');
  expect(schemaVerdict(doc, size, doc, open, 'response')).toBe('breaking');
  expect(schemaVerdict(doc, closed, doc, { anyOf: [size, string] }, 'request')).toBe('breaking');
  expect(schemaVerdict(doc, { type: ['string', 'null'], enum: size.enum }, doc, open, 'response')).toBe('breaking');
});

it('does not move an assertion excluding null off the type list', () => {
  const closed = { type: ['string', 'null'], enum: [...size.enum, null], not: nil };
  const open = { anyOf: [{ ...size, not: nil }, { ...string, not: nil }, nil] };
  expect(schemaVerdict(doc, closed, doc, open, 'response')).toBe('breaking');
});

// The open string can carry null itself. No separate null branch is necessary.
const openNull = { type: ['string', 'null'] };

it.each([{ anyOf: [ref, nil] }, { oneOf: [nil, ref] }, { type: ['null', 'string'], enum: [...size.enum, null] }])(
  'recognizes null on the open string when opening %j',
  (closed) => {
    for (const member of [ref, size]) {
      for (const anyOf of [
        [member, openNull],
        [{ type: ['null', 'string'], description: 'Another size' }, member],
        [member, openNull, nil],
      ]) {
        for (const side of ['request', 'response'] as const) {
          expect(schemaVerdict(doc, closed, doc, { anyOf }, side)).toBeUndefined();
          expect(schemaVerdict(doc, { anyOf }, doc, closed, side)).toBeUndefined();
        }
      }
    }
  },
);

it.each([
  { allOf: [ref], nullable: true },
  { anyOf: [ref], nullable: true },
  { oneOf: [ref], nullable: true },
  { ...size, nullable: true },
])('recognizes the 3.0 nullable flag on the open string when opening %j', (closed) => {
  const legacy = { ...doc, openapi: '3.0.3' };
  for (const open of [
    { anyOf: [ref, { ...string, nullable: true }] },
    { anyOf: [{ ...string, nullable: true }, size] },
    { anyOf: [ref, { ...string, nullable: true }], nullable: true },
  ]) {
    for (const side of ['request', 'response'] as const) {
      expect(schemaVerdict(legacy, closed, legacy, open, side)).toBeUndefined();
      expect(schemaVerdict(legacy, open, legacy, closed, side)).toBeUndefined();
    }
  }
});

it('reads null on the open string in array items and in a required query parameter', () => {
  const closed = { anyOf: [ref, nil] };
  const open = { anyOf: [ref, openNull] };
  const list = (items: object) => ({ type: 'array', items });
  for (const side of ['request', 'response'] as const) {
    expect(schemaVerdict(doc, list(closed), doc, list(open), side)).toBeUndefined();
    expect(schemaVerdict(doc, list(open), doc, list(closed), side)).toBeUndefined();
  }
  expect(schemaVerdict(doc, closed, doc, open, 'request', { required: true })).toBeUndefined();
  expect(schemaVerdict(doc, open, doc, closed, 'request', { required: true })).toBeUndefined();
});

it('keeps null on the open string as a change when the closed side has no null', () => {
  const open = { anyOf: [size, openNull] };
  for (const closed of [size, ref, { anyOf: [size] }, { type: ['string', 'null'], enum: size.enum }]) {
    expect(schemaVerdict(doc, closed, doc, open, 'response')).toBe('breaking');
    expect(schemaVerdict(doc, closed, doc, open, 'request')).toBe('additive');
  }
});

it('keeps real changes beside a nullable open string', () => {
  const closed = { anyOf: [size, nil] };
  for (const anyOf of [
    [{ ...string, enum: [...size.enum, 'medium'] }, openNull],
    [{ ...string, enum: ['small'] }, openNull],
    [size, { type: ['integer', 'null'] }],
    [size, { type: ['string', 'null', 'integer'] }],
    [size, { ...openNull, maxLength: 5 }],
  ]) {
    expect(schemaVerdict(doc, closed, doc, { anyOf }, 'response')).toBe('breaking');
    expect(schemaVerdict(doc, { anyOf }, doc, closed, 'request')).toBe('breaking');
  }
  // A member of the enum matches the two branches of a oneOf.
  expect(schemaVerdict(doc, closed, doc, { oneOf: [size, openNull] }, 'response')).toBe('breaking');
  expect(schemaVerdict(doc, closed, doc, { oneOf: [size, openNull] }, 'request')).toBe('breaking');
});
