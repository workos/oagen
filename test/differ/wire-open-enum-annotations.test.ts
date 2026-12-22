import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const status = { ...string, enum: ['available', 'sold'] };

it.each([
  { description: 'Current status' },
  { title: 'Status' },
  { example: 'sold' },
  { 'x-display': { label: 'Status' } },
])('recognizes an open enum beside %j', (annotation) => {
  const closed = { ...status, ...annotation };
  const open = { anyOf: [status, string], ...annotation };
  for (const side of ['request', 'response'] as const) {
    expect(schemaVerdict({}, closed, {}, open, side)).toBeUndefined();
    expect(schemaVerdict({}, open, {}, closed, side)).toBeUndefined();
  }
});

it('ignores annotations on individual alternatives, including a referenced enum', () => {
  const doc = { components: { schemas: { Status: { ...status, title: 'Status' } } } };
  const open = { anyOf: [{ ...string, example: 'sold' }, { $ref: '#/components/schemas/Status' }] };
  expect(schemaVerdict({}, status, doc, open, 'response')).toBeUndefined();
});

it('keeps explicit members, restrictions and defaults in the comparison', () => {
  const extra = { ...string, enum: [...status.enum, 'new'] };
  const restricted = { allOf: [{ ...string, pattern: '^new' }, { pattern: 'new$' }] };
  expect(schemaVerdict({}, status, {}, { anyOf: [extra, string] }, 'response')).toBe('breaking');
  expect(schemaVerdict({}, status, {}, { anyOf: [status, restricted] }, 'response')).toBe('breaking');
  expect(schemaVerdict({}, { anyOf: [status, string], default: 'sold' }, {}, status, 'request')).toBe('breaking');
});

it.each([{ readOnly: true }, { writeOnly: true }, { default: 'available' }])(
  'preserves shared field keywords when matching an open enum with %j',
  (keyword) => {
    const closed = { ...status, ...keyword };
    const open = { anyOf: [status, string], ...keyword };
    for (const side of ['request', 'response'] as const) {
      expect(schemaVerdict({}, closed, {}, open, side)).toBeUndefined();
      expect(schemaVerdict({}, open, {}, closed, side)).toBeUndefined();
    }
  },
);
