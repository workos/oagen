import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

function media(field: object) {
  const properties = { status: { type: 'string', ...field } };
  return { schema: { type: 'object', properties } };
}

async function pets(content: object) {
  const get = { operationId: 'listPets', responses: { 200: { description: 'OK', content } } };
  const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { get } } };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

const json = 'application/json';
const charset = 'application/json; charset=utf-8';
const pointer = (key: string, keyword: string) =>
  '/paths/~1pets/get/responses/200/content/' + key.replace('/', '~1') + '/schema/properties/status/' + keyword;

it.each([charset, 'Application/JSON'])('pairs response annotations across %s (#1028)', async (key) => {
  for (const keyword of ['default', 'description']) {
    const before = await pets({ [json]: media({ [keyword]: 'available' }) });
    const after = await pets({ [key]: media({ [keyword]: 'sold' }) });
    const report = diffWire(before, after, true);
    expect(report.summary).toEqual({ breaking: 0, additive: 0, documentation: 1 });
    expect(report.changes).toMatchObject([
      { keyword, oldPointer: pointer(json, keyword), newPointer: pointer(key, keyword) },
    ]);
    expect(diffWire(after, before, true).changes).toMatchObject([
      { keyword, oldPointer: pointer(key, keyword), newPointer: pointer(json, keyword) },
    ]);
    expect(diffWire(before, await pets({ [key]: media({ [keyword]: 'available' }) }), true).changes).toEqual([]);
  }
});

it('keeps exact matches ahead of charset fallbacks and ignores unrelated media types', async () => {
  const first = media({ default: 'available' });
  const second = media({ default: 'sold' });
  const before = await pets({ [json]: first, [charset]: second });
  const reordered = await pets({ [charset]: second, [json]: first });
  expect(diffWire(before, reordered, true).changes).toEqual([]);
  const other = await pets({ 'text/plain': media({ default: 'unrelated' }) });
  expect(diffWire(before, other, true).summary.documentation).toBe(0);
});

it('follows the effective wildcard representation for an inherited default', async () => {
  const before = await pets({ 'application/*': media({ default: 'available' }) });
  const after = await pets({ [json]: media({ default: 'sold' }) });
  expect(diffWire(before, after, true).changes).toContainEqual(
    expect.objectContaining({
      keyword: 'default',
      oldPointer: pointer('application/*', 'default'),
      newPointer: pointer(json, 'default'),
    }),
  );
});
