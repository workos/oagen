import { expect, it } from 'vitest';
import { parameterVerdict } from '../../src/differ/wire-content.js';

const query = (schema: unknown, required = true) => ({
  in: 'query',
  required,
  content: { 'application/json': { schema } },
});

it('ignores the outer default of a required content parameter, including a reference', () => {
  const before = { type: 'string', default: 'Rex' };
  const after = { type: 'string', default: 'Spot' };
  expect(parameterVerdict({}, query(before), {}, query(after), 'request')).toBeUndefined();
  expect(parameterVerdict({}, query(before, false), {}, query(after, false), 'request')).toBe('breaking');
  const doc = (Name: object) => ({ components: { schemas: { Name } } });
  const ref = query({ $ref: '#/components/schemas/Name' });
  expect(parameterVerdict(doc(before), ref, doc(after), ref, 'request')).toBeUndefined();
  expect(before.default).toBe('Rex');
  expect(after.default).toBe('Spot');
});

it('keeps nested defaults, JSON types and limits significant', () => {
  const nested = (value: unknown) => query({ type: 'object', properties: { enabled: { default: value } } });
  expect(parameterVerdict({}, nested(false), {}, nested('false'), 'request')).toBe('breaking');
  const a = query({ type: 'string', default: 'Rex' });
  expect(parameterVerdict({}, a, {}, query({ type: 'string', default: 'Spot', maxLength: 6 }), 'request')).toBe(
    'breaking',
  );
  expect(
    parameterVerdict(
      {},
      query({ type: 'boolean', default: true }),
      {},
      query({ type: 'string', enum: ['true', 'false'] }),
      'request',
    ),
  ).toBe('breaking');
});

it('ignores a default inherited by required content through allOf only at its root', () => {
  const composed = (value: string) => ({ allOf: [{ type: 'string', default: value }] });
  const before = composed('Rex');
  const after = composed('Spot');
  expect(parameterVerdict({}, query(before), {}, query(after), 'request')).toBeUndefined();
  const nested = (name: object) => query({ type: 'object', properties: { name } });
  expect(parameterVerdict({}, nested(before), {}, nested(after), 'request')).toBe('breaking');
});
