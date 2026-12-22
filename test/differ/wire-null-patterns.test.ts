import { expect, it } from 'vitest';
import { parameterVerdict } from '../../src/differ/wire-content.js';

const query = (schema: object) => ({ in: 'query', schema });
const pattern = '^[a-z]+$';
const before = query({ type: ['string', 'null'], enum: ['yes', null], pattern });

it('does not assume that a null spelling satisfied a string pattern', () => {
  const after = query({ type: 'string', enum: ['yes', ''], pattern });
  expect(parameterVerdict({}, before, {}, after, 'request')).toBe('breaking');
  expect(parameterVerdict({}, after, {}, before, 'request')).toBe('additive');
  const noNull = query({ type: ['string', 'null'], enum: ['yes', ''], pattern });
  expect(parameterVerdict({}, before, {}, noNull, 'request')).toBe('breaking');
});

it('credits the pattern on strings when the receiver also allows null', () => {
  expect(parameterVerdict({}, before, {}, before, 'request')).toBeUndefined();
  const after = query({ type: ['string', 'null'], enum: ['yes', 'no', null], pattern });
  expect(parameterVerdict({}, before, {}, after, 'request')).toBe('additive');
});
