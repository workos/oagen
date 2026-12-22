import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { diffSpecs } from '../../src/differ/diff.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { expandDocUrls } from '../../src/utils/expand-doc-urls.js';
import { parseSpec } from '../../src/parser/parse.js';

const local = { additionalProperties: false };
const inherited = { unevaluatedProperties: false };
const fields = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] };
const ref = { $ref: '#/components/schemas/Pet' };

async function parse(schema: object, side: 'request' | 'response', inline = false) {
  const content = { 'application/json': { schema: inline ? schema : ref } };
  const post = {
    operationId: 'createPet',
    ...(side === 'request' && { requestBody: { content } }),
    responses: { '201': { description: 'Created', ...(side === 'response' && { content }) } },
  };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    ...(!inline && { components: { schemas: { Pet: schema } } }),
  };
  const dir = await mkdtemp(join(tmpdir(), 'oagen-987-'));
  try {
    const file = join(dir, 'spec.json');
    await writeFile(file, JSON.stringify(doc));
    return await parseSpec(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('preserves model and field closures when expanding documentation URLs', async () => {
  const read = async (closure: object) =>
    expandDocUrls(
      await parse(
        { ...fields, properties: { name: { type: 'string' }, child: { ...fields, ...closure } }, ...closure },
        'request',
      ),
      'https://example.com/docs',
    );
  const [before, after] = await Promise.all([read(local), read(inherited)]);
  expect(diffSpecs(before, after).changes).toEqual([]);
  expect(diffSpecs(after, before).changes).toEqual([]);
});

it.each(['request', 'response'] as const)('compares equivalent %s closures both ways (#987)', async (side) => {
  for (const inline of [false, true]) {
    const declarations = [
      { ...fields, ...local },
      { ...fields, ...inherited },
      { ...fields, ...inherited, ...local },
    ];
    const specs = await Promise.all(declarations.map((schema) => parse(schema, side, inline)));
    for (const [i, before] of declarations.entries()) {
      for (const [j, after] of declarations.entries()) {
        expect(schemaVerdict({}, before, {}, after, side)).toBeUndefined();
        expect(diffSpecs(specs[i], specs[j]).changes).toEqual([]);
      }
    }
  }
});

it('keeps named and patterned exceptions local to their declaration', async () => {
  const patterns = { patternProperties: { '^x-': { type: 'integer' } } };
  const together = { ...fields, ...patterns };
  expect(schemaVerdict({}, { ...together, ...local }, {}, { ...together, ...inherited }, 'request')).toBeUndefined();
  for (const child of [fields, patterns]) {
    const narrow = { type: 'object', allOf: [child], ...local };
    const wide = { type: 'object', allOf: [child], ...inherited };
    expect(schemaVerdict({}, wide, {}, narrow, 'request')).toBe('breaking');
    expect(schemaVerdict({}, narrow, {}, wide, 'request')).toBe('additive');
    expect(diffSpecs(await parse(wide, 'request'), await parse(narrow, 'request')).summary.breaking).toBeGreaterThan(0);
  }
});

it('preserves a real closing change when additionalProperties evaluates everything', async () => {
  const wide = { ...fields, ...inherited, additionalProperties: true };
  const narrow = { ...fields, ...inherited };
  expect(schemaVerdict({}, wide, {}, narrow, 'request')).toBe('breaking');
  expect(diffSpecs(await parse(wide, 'request'), await parse(narrow, 'request')).summary.breaking).toBeGreaterThan(0);
});

it('compares closures referenced through a component or an allOf member', async () => {
  const doc = { openapi: '3.1.0', components: { schemas: { Never: false } } };
  const reference = { $ref: '#/components/schemas/Never' };
  const before = { ...fields, additionalProperties: reference };
  const after = { ...fields, unevaluatedProperties: reference };
  expect(schemaVerdict(doc, before, doc, after, 'request')).toBeUndefined();
  const a = { allOf: [{ ...fields, ...local }, { maxProperties: 2 }] };
  const b = { allOf: [{ ...fields, ...inherited }, { maxProperties: 2 }] };
  expect(schemaVerdict({}, a, {}, b, 'request')).toBeUndefined();
  expect(diffSpecs(await parse(a, 'request'), await parse(b, 'request')).changes).toEqual([]);
});

it('follows the same root aliases for local and inherited object closures', async () => {
  const alias = (closure: object) => {
    const schemas = { Pet: { ...fields, ...closure }, Alias: ref, Copy: { $ref: '#/components/schemas/Alias' } };
    const schema = { $ref: '#/components/schemas/Copy' };
    const requestBody = { content: { 'application/json': { schema } } };
    const post = { operationId: 'createPet', requestBody, responses: { '201': { description: 'Created' } } };
    return parseSpec(join(import.meta.dirname, '../fixtures/minimal.yml'), {
      transformSpec: () => ({
        openapi: '3.1.0',
        info: { title: 'Pets', version: '1' },
        paths: { '/pets': { post } },
        components: { schemas },
      }),
    });
  };
  const [before, after, open] = await Promise.all([alias(local), alias(inherited), alias({})]);
  expect(diffSpecs(before, after).changes).toEqual([]);
  expect(diffSpecs(after, before).changes).toEqual([]);
  expect(diffSpecs(open, after).summary.breaking).toBeGreaterThan(0);
});
