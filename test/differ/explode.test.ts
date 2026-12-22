import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffWire } from '../../src/differ/wire.js';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { parseSpec } from '../../src/parser/parse.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const array = { type: 'array', items: string };
const object = { type: 'object', properties: { name: string } };

async function endpoint(changed: boolean, openapi: string) {
  const extra = changed ? { explode: true } : {};
  const query = changed ? { explode: false } : {};
  const headers = { 'X-Rate-Limit': { schema: { $ref: '#/components/schemas/Limit' }, ...extra } };
  const post = {
    operationId: 'createPet',
    parameters: [
      { name: 'limit', in: 'query', schema: integer, ...query },
      { name: 'X-Tags', in: 'header', schema: array, ...extra },
    ],
    requestBody: {
      content: {
        'multipart/form-data': { schema: object, encoding: { name: { headers } } },
        'application/x-www-form-urlencoded': { schema: object, encoding: { name: query } },
      },
    },
    responses: { 200: { description: 'OK', headers } },
  };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    components: { schemas: { Limit: integer } },
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

describe('explode on parameters, headers and form parts (#983)', () => {
  it.each(['3.0.3', '3.1.0'])('ignores unchanged serializations in both comparisons for %s', async (version) => {
    const before = await endpoint(false, version);
    const after = await endpoint(true, version);
    expect(diffSpecs(before.spec, after.spec).changes).toEqual([]);
    expect(diffWire(before, after).changes).toEqual([]);
  });

  it.each([
    ['simple', integer, undefined],
    ['simple', array, undefined],
    ['simple', { type: ['array', 'null'], items: string }, undefined],
    ['simple', { anyOf: [array, string] }, undefined],
    ['simple', object, 'breaking'],
    ['simple', { anyOf: [object, string] }, 'breaking'],
    ['label', string, undefined],
    ['label', array, 'breaking'],
    ['matrix', object, 'breaking'],
    ['form', { enum: ['cat', 'dog'] }, undefined],
    ['form', array, 'breaking'],
    ['form', object, 'breaking'],
  ] as const)('checks how %s spells %j', (style, schema, expected) => {
    const before = { style, schema, explode: false };
    expect(parameterVerdict({}, before, {}, { ...before, explode: true }, 'request')).toBe(expected);
  });
});

it.each([
  ['spaceDelimited', array],
  ['pipeDelimited', array],
  ['deepObject', object],
] as const)('reports an explode change on a %s query in both modes', async (style, schema) => {
  async function query(explode: boolean) {
    const parameters = [{ name: 'tags', in: 'query', style, schema, explode }];
    const get = { operationId: 'listPets', parameters, responses: { 200: { description: 'OK' } } };
    const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { get } } };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
    return { doc, spec };
  }
  const before = await query(style === 'deepObject');
  const after = await query(style !== 'deepObject');
  expect(diffSpecs(before.spec, after.spec).changes).toMatchObject([
    { classification: 'breaking', paramChanges: [{ kind: 'param-serialization-changed' }] },
  ]);
  expect(diffWire(before, after).changes).toMatchObject([{ classification: 'breaking' }]);
});
