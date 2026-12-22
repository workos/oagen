import { expect, it } from 'vitest';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const query = (schema: unknown) => ({ in: 'query', schema });

it.each([
  [
    { type: 'boolean', default: false },
    { type: 'string', enum: ['false', 'true'], default: 'false' },
  ],
  [
    { type: ['string', 'null'], enum: [null, 'yes'], default: null },
    { type: 'string', enum: ['', 'yes'], default: '' },
  ],
  [
    { type: 'integer', enum: [1, 2], default: 1 },
    { type: 'string', enum: ['1', '2'], default: '1' },
  ],
] as const)('compares the HTTP spelling of the parameter default in %j', (a, b) => {
  expect(parameterVerdict({}, query(a), {}, query(b), 'request')).toBeUndefined();
  expect(parameterVerdict({}, query(b), {}, query(a), 'request')).toBeUndefined();
  expect(parameterVerdict({}, query(a), {}, query({ ...b, default: b.enum[1] }), 'request')).toBe('breaking');
  expect(parameterVerdict({}, query(a), {}, query({ ...b, default: undefined }), 'request')).toBe('breaking');
});

it('preserves JSON types for content parameters, objects, arrays and request bodies', () => {
  const json = (schema: unknown) => ({ in: 'query', content: { 'application/json': { schema } } });
  const a = { default: false };
  const b = { default: 'false' };
  expect(parameterVerdict({}, json(a), {}, json(b), 'request')).toBe('breaking');
  expect(schemaVerdict({}, a, {}, b, 'request')).toBe('breaking');
  for (const [before, after] of [
    [[1], ['1']],
    [{ a: 1 }, { a: '1' }],
    [null, 'null'],
  ]) {
    expect(parameterVerdict({}, query({ default: before }), {}, query({ default: after }), 'request')).toBe('breaking');
  }
});
