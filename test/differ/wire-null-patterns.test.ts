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

it.each([{ const: '' }, { enum: ['', 'other'] }, { type: 'string', maxLength: 0 }])(
  'checks the empty spelling of null against a receiver that excludes %j',
  (not) => {
    const nullable = query({ type: ['string', 'null'], not });
    const string = query({ type: 'string', not });
    expect(parameterVerdict({}, nullable, {}, string, 'request')).toBe('breaking');
    expect(parameterVerdict({}, string, {}, nullable, 'request')).toBe('additive');
    expect(parameterVerdict({}, nullable, {}, nullable, 'request')).toBeUndefined();
  },
);

it('keeps null and empty string distinct while applying not to an enum', () => {
  const nullable = query({ type: ['string', 'null'], enum: ['yes', null], not: { const: '' } });
  const string = query({ type: 'string', enum: ['yes', ''], not: { const: '' } });
  expect(parameterVerdict({}, nullable, {}, string, 'request')).toBe('breaking');
  expect(parameterVerdict({}, string, {}, nullable, 'request')).toBe('additive');
});

it('checks both decodings of an empty value when only null is forbidden', () => {
  const before = query({ type: 'string', const: '' });
  const after = query({ type: ['string', 'null'], not: { const: null } });
  expect(parameterVerdict({}, before, {}, after, 'request')).toBe('additive');
});

it('keeps a negated empty-string pattern separate from a permitted null', () => {
  const not = { type: 'string', pattern: '^$' };
  const before = query({ type: ['string', 'null'], not });
  const after = query({ type: 'string', not });
  expect(parameterVerdict({}, before, {}, after, 'request')).toBe('breaking');
});
