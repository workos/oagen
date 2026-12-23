import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const fields = {
  type: 'object',
  required: ['name'],
  properties: { name: string },
  patternProperties: { '^x-': integer },
};

it('recognizes equivalent typed object catch-alls with the same exceptions', () => {
  const doc = { openapi: '3.1.0', components: { schemas: { Value: string } } };
  const local = { ...fields, additionalProperties: string };
  for (const rule of [string, { $ref: '#/components/schemas/Value' }]) {
    const inherited = { ...fields, unevaluatedProperties: rule };
    for (const side of ['request', 'response'] as const) {
      expect(schemaVerdict(doc, local, doc, inherited, side)).toBeUndefined();
      expect(schemaVerdict(doc, inherited, doc, local, side)).toBeUndefined();
    }
  }
});

it('compares restrictions on the extra property values in the correct direction', () => {
  const broad = { ...fields, additionalProperties: string };
  const narrow = { ...fields, unevaluatedProperties: { ...string, minLength: 1 } };
  expect(schemaVerdict({}, broad, {}, narrow, 'request')).toBe('breaking');
  expect(schemaVerdict({}, narrow, {}, broad, 'request')).toBe('additive');
  expect(schemaVerdict({}, broad, {}, narrow, 'response')).toBe('additive');
});

it('keeps an additionalProperties rule local when another member evaluates keys', () => {
  const shared = { type: 'object', allOf: [{ properties: { age: integer } }] };
  const local = { ...shared, additionalProperties: string };
  const inherited = { ...shared, unevaluatedProperties: string };
  expect(schemaVerdict({}, inherited, {}, local, 'request')).toBe('breaking');
  expect(schemaVerdict({}, local, {}, inherited, 'request')).toBe('additive');
});
