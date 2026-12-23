import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const nil = { type: 'null' };
const integer = { type: 'integer' };

it.each(['oneOf', 'anyOf'])('splits a type list inside %s while keeping its constraints', (keyword) => {
  const value = { type: ['string', 'null'], minLength: 1 };
  const doc = { components: { schemas: { Value: value } } };
  const split = { [keyword]: [{ type: 'string', minLength: 1 }, nil, integer] };
  for (const member of [value, { $ref: '#/components/schemas/Value' }]) {
    const grouped = { [keyword]: [member, integer] };
    for (const side of ['request', 'response'] as const) {
      expect(schemaVerdict(doc, grouped, doc, split, side)).toBeUndefined();
      expect(schemaVerdict(doc, split, doc, grouped, side)).toBeUndefined();
    }
    const tighter = { [keyword]: [{ type: 'string', minLength: 2 }, nil, integer] };
    expect(schemaVerdict(doc, grouped, doc, tighter, 'request')).toBe('breaking');
  }
});

it('still checks exclusive overlap between split types', () => {
  const before = { oneOf: [{ type: ['number', 'integer'] }, nil] };
  const after = { oneOf: [{ type: 'number' }, integer, nil] };
  expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
});
