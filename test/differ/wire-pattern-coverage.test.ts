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

// Only the other member's pattern is unreadable here. Its literal prefix
// or suffix can show that the pattern beside the catch-all covers it.
it.each([
  ['^x-[0-9]+$', '^x-'],
  ['^x-.+', '^x-'],
  ['^.+-id$', '-id$'],
  ['^[a-z]+$', '^.*$'],
  ['^x-[0-9]+$', '^x'],
  ['^x-[0-9]+$', 'x-'],
  ['^x-(?=[0-9])', '^x-'],
  ['^.+-id$', 'id$'],
  ['^.+-id$', '-i'],
  ['^[a-z]+-id$', '-id$'],
  ['^x-[0-9]+$', '^x-.*$'],
  ['^[a-z]+-id$', '^.*-id$'],
  ['^x-.+$', '^.*$'],
  ['^x-[0-9]{2,4}?[a-z_-]*$', '^.*$'],
])('reads the literal ends of %s to show that %s covers it', (pattern, local) => {
  const { together, split } = rules(pattern, local);
  for (const side of ['request', 'response'] as const) {
    expect(schemaVerdict({}, together, {}, split, side)).toBeUndefined();
    expect(schemaVerdict({}, split, {}, together, side)).toBeUndefined();
  }
});

it.each([
  // A quantifier can remove the last literal of the prefix.
  ['^x-?[0-9]+$', '^x-'],
  ['^x-*[0-9]$', '^x-'],
  ['^x-{0,1}[0-9]$', '^x-'],
  ['^x\u{1F600}?[0-9]$', '^x\u{1F600}'],
  ['^(x-)?[0-9]+$', '^x-'],
  // An alternative does not have the anchor of the other alternative.
  ['^x-a|b$', '^x-'],
  ['^a|b-id$', '-id$'],
  // The literal end is shorter than the local literal, or has no anchor.
  ['^x-[0-9]+$', '^x-id'],
  ['^x-[0-9]+$', '^x-$'],
  ['x-[0-9]+$', '^x-'],
  ['^.+-id', '-id$'],
  // An escape can use the characters after the backslash.
  ['^.+\\did$', 'did$'],
  ['^.+\\u0041id$', '0041id$'],
  ['^.+-id\\$', '-id$'],
  // A name with a line terminator can match these, but not `^.*$`.
  ['^[^x]+$', '^.*$'],
  ['^[a-z]+', '^.*$'],
  ['^\\s+$', '^.*$'],
  ['^[a-z]+(-id)*$', '^.*$'],
])('keeps the catch-all when the literal ends of %s do not show that %s covers it', (pattern, local) => {
  const { together, split } = rules(pattern, local);
  expect(schemaVerdict({}, together, {}, split, 'request')).toBe('breaking');
  expect(schemaVerdict({}, split, {}, together, 'request')).toBe('additive');
  expect(schemaVerdict({}, together, {}, split, 'response')).toBe('additive');
  expect(schemaVerdict({}, split, {}, together, 'response')).toBe('breaking');
});
