import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire } from '../../src/differ/wire.js';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
async function pets(value?: string) {
  const field = value === undefined ? string : { ...string, default: value };
  const schema = { type: 'object', properties: { name: field }, required: ['name'] };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: {
      '/pets/{petId}': {
        put: {
          operationId: 'updatePet',
          parameters: [{ name: 'petId', in: 'path', required: true, schema: field }],
          requestBody: { content: { 'application/json': { schema } } },
          responses: { 204: { description: 'OK' } },
        },
      },
    },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it.each([
  [undefined, 'Rex'],
  ['Rex', undefined],
  ['Rex', 'Spot'],
])('reports required defaults %j → %j only as additive SDK changes', async (a, b) => {
  const before = await pets(a);
  const after = await pets(b);
  const sdk = diffSpecs(before.spec, after.spec);
  expect(sdk.summary.breaking).toBe(0);
  expect(sdk.behaviorChanges).toEqual([]);
  expect(sdk.changes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        fieldChanges: [expect.objectContaining({ kind: 'field-default-changed', classification: 'additive' })],
      }),
      expect.objectContaining({
        paramChanges: [expect.objectContaining({ kind: 'param-default-changed', classification: 'additive' })],
      }),
    ]),
  );
  expect(diffWire(before, after).changes).toEqual([]);
});

it('still checks optional uses of the same component, including nested fields', () => {
  const ref = { $ref: '#/components/schemas/Name' };
  const doc = (field: object) => ({ components: { schemas: { Name: field } } });
  const before = doc(string);
  const after = doc({ ...string, default: 'Rex' });
  const body = (properties: object) => ({ type: 'object', required: ['name'], properties });
  const required = body({ name: ref });
  expect(schemaVerdict(before, required, after, required, 'request')).toBeUndefined();
  for (const schema of [
    body({ name: ref, alias: ref }),
    body({ name: { type: 'object', properties: { alias: ref } } }),
  ]) {
    expect(schemaVerdict(before, schema, after, schema, 'request')).toBe('breaking');
  }
});

it('distinguishes required from optional query parameters with the same schema', () => {
  const query = (required: boolean, schema: object) => ({ in: 'query', required, schema });
  const after = { ...string, default: 'Rex' };
  expect(parameterVerdict({}, query(true, string), {}, query(true, after), 'request')).toBeUndefined();
  expect(parameterVerdict({}, query(false, string), {}, query(false, after), 'request')).toBe('breaking');
  expect(parameterVerdict({}, query(false, string), {}, query(true, after), 'request')).toBe('breaking');
});
