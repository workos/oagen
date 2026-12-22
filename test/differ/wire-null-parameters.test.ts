import { expect, it } from 'vitest';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const nil = { type: 'null' };
const query = (schema: unknown) => ({ in: 'query', schema });
const nullable = { type: ['string', 'null'] };

it.each([nullable, { ...string, nullable: true }, { anyOf: [string, nil] }])(
  'compares null in %j by its empty parameter spelling',
  (schema) => {
    for (const location of ['query', 'header', 'path', 'cookie']) {
      const param = (value: unknown) => ({ in: location, schema: value });
      expect(parameterVerdict({}, param(schema), {}, param(string), 'request')).toBeUndefined();
      expect(parameterVerdict({}, param(string), {}, param(schema), 'request')).toBeUndefined();
    }
  },
);

it.each([
  [nil, { ...string, const: '' }],
  [
    { ...nullable, enum: ['yes', null] },
    { ...string, enum: ['yes', ''] },
  ],
  [
    { type: ['integer', 'null'], enum: [1, null] },
    { ...string, enum: ['1', ''] },
  ],
])('checks equivalent finite spellings for %j', (before, after) => {
  expect(parameterVerdict({}, query(before), {}, query(after), 'request')).toBeUndefined();
  expect(parameterVerdict({}, query(after), {}, query(before), 'request')).toBeUndefined();
});

it.each([
  [{ type: ['integer', 'null'] }, { type: 'integer' }],
  [
    { ...nullable, minLength: 1 },
    { ...string, minLength: 1 },
  ],
  [
    { ...nullable, pattern: '^x' },
    { ...string, pattern: '^x' },
  ],
  [
    { ...nullable, enum: ['yes', null] },
    { ...string, enum: ['yes'] },
  ],
  [nil, { ...string, enum: ['null'] }],
])('retains a break when %j can no longer send the empty value', (before, after) => {
  expect(parameterVerdict({}, query(before), {}, query(after), 'request')).toBe('breaking');
});

it('keeps JSON null distinct in bodies, content parameters and nested properties', () => {
  const content = (schema: unknown) => ({ in: 'query', content: { 'application/json': { schema } } });
  const nested = (schema: unknown) => query({ type: 'object', properties: { name: schema } });
  expect(parameterVerdict({}, content(nullable), {}, content(string), 'request')).toBe('breaking');
  expect(parameterVerdict({}, nested(nullable), {}, nested(string), 'request')).toBe('breaking');
  expect(schemaVerdict({}, nullable, {}, string, 'request')).toBe('breaking');
});

it('does not assume a null spelling for styles without a primitive expansion', () => {
  const structured = (schema: unknown) => ({ ...query(schema), style: 'pipeDelimited' });
  expect(parameterVerdict({}, structured(nullable), {}, structured(string), 'request')).toBe('breaking');
});
