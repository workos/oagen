import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

it.each(['null', 'integer'])('matches disjoint string and %s alternatives across union keywords', (type) => {
  const alternatives = [{ type: 'string' }, { type }];
  const any = { anyOf: alternatives };
  const one = { oneOf: alternatives };
  for (const side of ['request', 'response'] as const) {
    expect(schemaVerdict({}, any, {}, one, side)).toBeUndefined();
    expect(schemaVerdict({}, one, {}, any, side)).toBeUndefined();
  }
});

it('distinguishes the directions when two branches can accept the same value', () => {
  const alternatives = [{ type: 'number' }, { type: 'integer' }];
  const any = { anyOf: alternatives };
  const one = { oneOf: alternatives };
  expect(schemaVerdict({}, any, {}, one, 'request')).toBe('breaking');
  expect(schemaVerdict({}, one, {}, any, 'request')).toBe('additive');
  expect(schemaVerdict({}, any, {}, one, 'response')).toBe('additive');
  expect(schemaVerdict({}, one, {}, any, 'response')).toBe('breaking');
});

it('keeps a removed branch breaking when switching to anyOf', () => {
  const before = { oneOf: [{ type: 'integer' }, { type: 'null' }] };
  expect(schemaVerdict({}, before, {}, { anyOf: [{ type: 'integer' }] }, 'request')).toBe('breaking');
});
