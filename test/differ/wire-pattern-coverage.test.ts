import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };

function rules(pattern: string, other: string) {
  const first = { patternProperties: { [pattern]: string } };
  const last = { patternProperties: { [other]: string }, additionalProperties: false };
  const together = {
    type: 'object',
    patternProperties: { ...first.patternProperties, ...last.patternProperties },
    additionalProperties: false,
  };
  const split = { type: 'object', allOf: [first, last] };
  return { together, split };
}

it.each([
  ['^[a-z]+$', '^y-'],
  ['^x\\.', '^y-'],
  ['^x-', '^[yz]-'],
  ['^x-', '^[xy]-special'],
  ['^x-', '^[xy]-$'],
])('checks the catch-all outside possible overlap between %s and %s', (pattern, local) => {
  const { together, split } = rules(pattern, local);
  expect(schemaVerdict({}, together, {}, split, 'request')).toBe('breaking');
  expect(schemaVerdict({}, split, {}, together, 'request')).toBe('additive');
  expect(schemaVerdict({}, together, {}, split, 'response')).toBe('additive');
  expect(schemaVerdict({}, split, {}, together, 'response')).toBe('breaking');
});

it.each([
  ['^x-id', '^[xy]-[it]'],
  ['^x-id', '^x-[it]d'],
  ['^[a-z]+$', '^.*'],
])('recognizes when %s is covered by %s', (pattern, local) => {
  const { together, split } = rules(pattern, local);
  expect(schemaVerdict({}, together, {}, split, 'request')).toBeUndefined();
  expect(schemaVerdict({}, split, {}, together, 'request')).toBeUndefined();
});
