import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const scalar = { type: 'string' };
const number = { type: 'integer' };
const list = { type: 'array', items: scalar };
const object = { type: 'object', properties: { name: scalar } };

async function endpoint(choice: object, changed: boolean) {
  const schema = ref('Choice');
  const get = {
    operationId: 'getPets',
    parameters: [{ name: 'choice', in: 'query', schema, explode: !changed }],
    responses: { 200: { description: 'OK', headers: { 'X-Choice': { schema, explode: changed } } } },
  };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { get } },
    components: { schemas: { Choice: choice, Scalar: { anyOf: [scalar, number] } } },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it.each([
  [{ anyOf: [scalar, number] }, 0],
  [{ oneOf: [ref('Scalar'), { type: 'boolean' }] }, 0],
  [{ anyOf: [scalar, list] }, 1],
  [{ anyOf: [scalar, object] }, 2],
] as const)('follows named alternatives in %j for parameters and response headers', async (choice, count) => {
  const before = await endpoint(choice, false);
  const after = await endpoint(choice, true);
  const sdk = diffSpecs(before.spec, after.spec);
  expect(diffWire(before, after).summary.breaking).toBe(count);
  if (!count) expect(sdk.changes).toEqual([]);
  else
    expect(sdk.changes).toMatchObject([
      {
        classification: 'breaking',
        paramChanges: [{ kind: 'param-serialization-changed' }],
        ...(count === 2 && { responseHeaderChanges: [{ kind: 'header-serialization-changed' }] }),
      },
    ]);
});
