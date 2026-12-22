import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { parseSpec } from '../../src/parser/parse.js';
import { clearSchemaNameTransform, extractSchemas } from '../../src/parser/schemas.js';

const ref = (key: string) => ({ $ref: '#/components/schemas/' + key });
const string = { type: 'string' };
const named = { type: 'object', properties: { name: string }, required: ['name'] };
const fields = { type: 'object', properties: { nickname: string, tag: string } };
const pet = (key: string) => ({ allOf: [ref(key), fields] });

afterEach(() => clearSchemaNameTransform());

async function parse(base: string, site: 'request' | 'response') {
  const schemas = {
    Named: named,
    Limited: { ...named, maxProperties: 2 },
    Pet: pet(base),
    Owner: { type: 'object', properties: { a: ref('Named'), b: ref('Limited') } },
  };
  const json = (key: string) => ({ content: { 'application/json': { schema: ref(key) } } });
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          ...(site === 'request' && { requestBody: json('Pet') }),
          responses: { '201': { description: 'ok', ...(site === 'response' && json('Pet')) } },
        },
      },
      '/owners': { get: { operationId: 'listOwners', responses: { '200': { description: 'ok', ...json('Owner') } } } },
    },
    components: { schemas },
  };
  const dir = await mkdtemp(join(tmpdir(), 'oagen-990-'));
  try {
    const file = join(dir, 'spec.json');
    await writeFile(file, JSON.stringify(doc));
    return await parseSpec(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it.each(['request', 'response'] as const)('compares a changed allOf base on a %s model (#990)', async (side) => {
  const before = await parse('Named', side);
  const after = await parse('Limited', side);
  expect(diffSpecs(before, after).changes).toMatchObject([
    {
      name: 'Pet',
      kind: 'model-modified',
      classification: side === 'request' ? 'breaking' : 'additive',
      constraintsChanged: true,
      newConstraints: { maxProperties: 2 },
    },
  ]);
});

it('follows shared and recursive bases once, retaining the scope of a rule on the base', () => {
  const { models } = extractSchemas({
    Named: { ...named, unevaluatedProperties: false, dependentRequired: { name: ['tag'] } },
    A: { allOf: [ref('Named'), ref('B')], minProperties: 2 },
    B: { allOf: [ref('A'), ref('Named')], minProperties: 1 },
    Pet: { ...pet('B'), dependentRequired: { name: ['nickname'] } },
  });
  expect(models.find((m) => m.name === 'Pet')?.constraints).toEqual({
    minProperties: 2,
    dependentRequired: { name: ['nickname', 'tag'] },
    unevaluatedProperties: false,
    unevaluatedPropertiesScope: { names: ['name'] },
  });
});
