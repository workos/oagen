import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const properties = { x: string };
const y = { '^y': { type: 'integer' } };

it.each([false, { type: 'integer' }])('exempts a named property from its own catch-all %j', (additionalProperties) => {
  const local = { properties, patternProperties: y, additionalProperties };
  const exact = { '^x$': string };
  const before = { type: 'object', ...local, patternProperties: { ...exact, ...y } };
  const after = { type: 'object', allOf: [{ patternProperties: exact }, local] };
  expect(schemaVerdict({}, before, {}, after, 'request')).toBeUndefined();
  expect(schemaVerdict({}, after, {}, before, 'request')).toBeUndefined();
  expect(schemaVerdict({}, before, {}, after, 'response')).toBeUndefined();
  expect(schemaVerdict({}, after, {}, before, 'response')).toBeUndefined();
});

it('checks other names covered by a prefix even when one is exempt', () => {
  const local = { properties, patternProperties: y, additionalProperties: false };
  const prefix = { '^x': string };
  const before = { type: 'object', ...local, patternProperties: { ...prefix, ...y } };
  const after = { type: 'object', allOf: [{ patternProperties: prefix }, local] };
  expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
});
