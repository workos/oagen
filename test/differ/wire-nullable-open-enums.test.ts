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
