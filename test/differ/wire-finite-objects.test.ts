import { it, expect } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const tagged = (kind: string) => ({ required: ['kind'], properties: { kind: { const: kind } } });
const cat = { kind: 'cat' };

it.each([{ enum: [cat] }, { const: cat }])('uses required keys for finite object choices %j', (choice) => {
  const feline = { ...tagged('cat'), ...choice };
  const union = { oneOf: [feline, tagged('dog')] };
  expect(schemaVerdict({}, union, {}, feline, 'response')).toBe('additive');
  expect(schemaVerdict({}, feline, {}, union, 'request')).toBe('additive');
});

it.each([null, [], 'cat'])('allows overlap on non-object values such as %j', (value) => {
  const feline = { ...tagged('cat'), enum: [cat, value] };
  const union = { oneOf: [feline, tagged('dog')] };
  expect(schemaVerdict({}, union, {}, feline, 'response')).toBe('breaking');
});
