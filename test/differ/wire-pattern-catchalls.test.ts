import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const integer = { type: 'integer' };

function schemas(first: string, other: string, additionalProperties: unknown) {
  const left = { patternProperties: { [first]: string } };
  const right = { patternProperties: { [other]: integer }, additionalProperties };
  const together = {
    type: 'object',
    patternProperties: { ...left.patternProperties, ...right.patternProperties },
    additionalProperties,
  };
  const apart = { type: 'object', allOf: [left, right] };
  return { together, apart };
}

it.each([
  ['^x-', '^y-', false],
  ['^x-', '^y-', integer],
  ['^x-.*$', '^y-.*$', { minLength: 1 }],
  ['-x$', '-y$', false],
  ['^x$', '^xy', false],
] as const)('applies a sibling catch-all across disjoint patterns %s and %s', (first, other, rule) => {
  const { together, apart } = schemas(first, other, rule);
  for (const split of [apart, { ...apart, allOf: [...apart.allOf].reverse() }]) {
    expect(schemaVerdict({}, together, {}, split, 'request')).toBe('breaking');
    expect(schemaVerdict({}, split, {}, together, 'request')).toBe('additive');
    expect(schemaVerdict({}, together, {}, split, 'response')).toBe('additive');
    expect(schemaVerdict({}, split, {}, together, 'response')).toBe('breaking');
  }
});

it.each(['^x', '^.*', 'x-', '^[xy]-'])('keeps keys covered by the local pattern %s', (other) => {
  const { together, apart } = schemas('^x-', other, false);
  expect(schemaVerdict({}, together, {}, apart, 'request')).toBeUndefined();
  expect(schemaVerdict({}, apart, {}, together, 'request')).toBeUndefined();
});

it('preserves a compatible typed catch-all', () => {
  const { together, apart } = schemas('^x-', '^y-', string);
  expect(schemaVerdict({}, together, {}, apart, 'request')).toBeUndefined();
});

it.each([
  ['^x', '^x-'],
  ['^x', '^xy$'],
  ['^x-', '-y$'],
  ['x$', '-x$'],
  ['^x', '^x$'],
])('applies a catch-all to the part of %s outside %s', (first, other) => {
  const left = { patternProperties: { [first]: string } };
  const right = { patternProperties: { [other]: string }, additionalProperties: false };
  const together = {
    type: 'object',
    patternProperties: { ...left.patternProperties, ...right.patternProperties },
    additionalProperties: false,
  };
  const apart = { type: 'object', allOf: [left, right] };
  expect(schemaVerdict({}, together, {}, apart, 'request')).toBe('breaking');
  expect(schemaVerdict({}, apart, {}, together, 'request')).toBe('additive');
  expect(schemaVerdict({}, together, {}, apart, 'response')).toBe('additive');
  expect(schemaVerdict({}, apart, {}, together, 'response')).toBe('breaking');
});

it('still compares the shared portion of two overlapping patterns', () => {
  const split = (rule: unknown) => ({
    type: 'object',
    allOf: [{ patternProperties: { '^x': rule } }, { patternProperties: { '^x-': {} }, additionalProperties: false }],
  });
  expect(schemaVerdict({}, split(string), {}, split(integer), 'request')).toBe('breaking');
});
