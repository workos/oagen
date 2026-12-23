import { expect, it } from 'vitest';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const size = { $ref: '#/components/schemas/Size' };
const doc = (value: string) => ({ components: { schemas: { Size: { type: 'string', default: value } } } });
const before = doc('small');
const after = doc('large');

it.each(['oneOf', 'anyOf'])('ignores defaults in %s branches of supplied request values', (keyword) => {
  const schema = { [keyword]: [size, { type: 'integer' }] };
  for (const value of [{ schema }, { content: { 'application/json': { schema } } }]) {
    const query = { ...value, in: 'query' };
    const required = { ...query, required: true };
    const path = { ...value, in: 'path' };
    expect(parameterVerdict(before, required, after, required, 'request')).toBeUndefined();
    expect(parameterVerdict(before, path, after, path, 'request')).toBeUndefined();
    expect(parameterVerdict(before, query, after, query, 'request')).toBe('breaking');
  }
  const body = { type: 'object', required: ['size'], properties: { size: schema } };
  expect(schemaVerdict(before, body, after, body, 'request')).toBeUndefined();
  const optional = { ...body, properties: { size: schema, other: schema } };
  expect(schemaVerdict(before, optional, after, optional, 'request')).toBe('breaking');
});

it('propagates through nested unions but keeps defaults on optional fields', () => {
  const query = (member: unknown) => ({
    in: 'query',
    required: true,
    schema: { anyOf: [{ oneOf: [member, { type: 'integer' }] }, { type: 'null' }] },
  });
  expect(parameterVerdict(before, query(size), after, query(size), 'request')).toBeUndefined();
  const nested = query({ type: 'object', properties: { size } });
  expect(parameterVerdict(before, nested, after, nested, 'request')).toBe('breaking');
});
