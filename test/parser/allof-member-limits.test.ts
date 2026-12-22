import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { settleBases } from '../../src/parser/settle-bases.js';
import { parseSpec } from '../../src/parser/parse.js';
import { clearSchemaNameTransform, extractSchemas } from '../../src/parser/schemas.js';

const ref = (key: string) => ({ $ref: '#/components/schemas/' + key });
const string = { type: 'string' };
const named = { type: 'object', properties: { name: string }, required: ['name'] };
const fields = { type: 'object', properties: { nickname: string, tag: string } };
const pet = (key: string) => ({ allOf: [ref(key), fields] });

afterEach(() => clearSchemaNameTransform());

async function parse(base: string, site: 'request' | 'response', extra: Record<string, unknown> = {}) {
  const schemas = {
    Named: named,
    Limited: { ...named, maxProperties: 2 },
    Pet: pet(base),
    ...extra,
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

it('includes limits beside the reference in a nullable base', async () => {
  const model = async (maxProperties: number) =>
    parse('Alias', 'request', {
      Alias: { anyOf: [{ ...ref('Named'), maxProperties }, { type: 'null' }] },
      Named: { ...named, maxProperties: 5 },
    });
  const before = await model(2);
  const after = await model(1);
  expect(diffSpecs(before, after).changes).toContainEqual(
    expect.objectContaining({
      name: 'Pet',
      kind: 'model-modified',
      classification: 'breaking',
      oldConstraints: { maxProperties: 2 },
      newConstraints: { maxProperties: 1 },
    }),
  );
});

it.each([
  ['Limited', true],
  ['Named', false],
] as const)('only keeps the base when the field composed from %s meets its limits', async (base, kept) => {
  const spec = await parse(base, 'response', {
    Named: { type: 'object', properties: { a: string } },
    Limited: { type: 'object', properties: { a: string }, minProperties: 2 },
    Parent: { type: 'object', properties: { name: string, tag: ref('Limited') } },
    Copy: { type: ['object', 'null'], allOf: [ref(base)] },
    Pet: { allOf: [ref('Parent'), { properties: { tag: ref('Copy') } }] },
  });
  const child = spec.models.find((m) => m.name === 'Pet')!;
  // Without this substitution the parser builds a new type conjoining both
  // declarations. Compare the copy alone to isolate the inherited limit.
  child.fields.find((f) => f.name === 'tag')!.type = { kind: 'model', name: 'Copy' };
  settleBases(spec.models);
  expect(child.bases ?? []).toEqual(kept ? [{ kind: 'model', name: 'Parent' }] : []);
});

it.each([
  ['3.0.3', { minProperties: 1 }],
  ['3.1.0', { minProperties: 1, maxProperties: 2 }],
] as const)('reads nested constraints beside an allOf reference according to OpenAPI %s', (openapi, expected) => {
  const schemas = {
    Named: { ...named, minProperties: 1 },
    Limited: { ...named, maxProperties: 2 },
    Pet: { allOf: [{ ...ref('Named'), allOf: [ref('Limited')] }, fields] },
  };
  const { models } = extractSchemas(schemas, { document: { openapi, components: { schemas } } });
  expect(models.find((m) => m.name === 'Pet')?.constraints).toEqual(expected);
});

it('keeps a referenced base’s property scope when rebuilding an inline success response', async () => {
  const content = { 'application/json': { schema: pet('Named') } };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post: { operationId: 'createPet', responses: { '201': { description: 'ok', content } } } } },
    components: { schemas: { Named: { ...named, unevaluatedProperties: false } } },
  };
  const spec = await parseSpec(join(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  const response = spec.models.find((model) => model.name === 'CreatePetResponse');
  expect(response?.constraints).toEqual({
    unevaluatedProperties: false,
    unevaluatedPropertiesScope: { names: ['name'] },
  });
});
