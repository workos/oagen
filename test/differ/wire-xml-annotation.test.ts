import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

it('ignores xml annotations when proving an untyped oneOf only accepts objects', () => {
  const pet = (kind: string) => ({
    required: ['kind'],
    properties: { kind: { type: 'string', enum: [kind] }, name: { type: 'string' } },
    xml: { name: kind },
  });
  const cat = pet('cat');
  const dog = pet('dog');
  const before = { oneOf: [cat, dog] };
  const after = { oneOf: [{ ...cat, required: ['kind', 'name'] }, dog] };
  expect(schemaVerdict({}, before, {}, after, 'response')).toBe('additive');
  expect(schemaVerdict({}, after, {}, before, 'request')).toBe('additive');
  expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
});
