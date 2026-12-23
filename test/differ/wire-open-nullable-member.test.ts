import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const nil = { type: 'null' };
const size = { ...string, enum: ['small', 'large'] };
const nullable = { type: ['string', 'null'], enum: [...size.enum, null] };
const doc = { openapi: '3.1.0', components: { schemas: { Size: nullable } } };

it('recognizes the original nullable enum beside a string and null', () => {
  for (const member of [nullable, { $ref: '#/components/schemas/Size' }]) {
    const open = { anyOf: [member, string, nil] };
    for (const closed of [nullable, { anyOf: [size, nil] }, { oneOf: [nil, size] }]) {
      for (const side of ['response', 'request'] as const) {
        expect(schemaVerdict(doc, closed, doc, open, side)).toBeUndefined();
        expect(schemaVerdict(doc, open, doc, closed, side)).toBeUndefined();
      }
    }
  }
});

it('retains changes to documented values and allowed types', () => {
  const extra = { ...nullable, enum: [...nullable.enum, 'medium'] };
  const open = { anyOf: [nullable, string, nil] };
  expect(schemaVerdict(doc, size, doc, open, 'response')).toBe('breaking');
  for (const anyOf of [
    [extra, string, nil],
    [nullable, string, { type: 'integer' }],
  ]) {
    expect(schemaVerdict(doc, nullable, doc, { anyOf }, 'response')).toBe('breaking');
  }
});

it('allows the original enum to be the only source of null in the open union', () => {
  const open = { anyOf: [nullable, string] };
  expect(schemaVerdict(doc, nullable, doc, open, 'response')).toBeUndefined();
  expect(schemaVerdict(doc, size, doc, open, 'response')).toBe('breaking');
});
