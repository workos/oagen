import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

async function service(field: unknown, ref = false) {
  const Pet = { type: 'object', properties: { default: field } };
  const schema = ref ? { $ref: '#/components/schemas/Pet' } : Pet;
  const response = { description: 'Fallback', content: { 'application/json': { schema } } };
  const get = { operationId: 'getPet', responses: { default: response } };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { get } },
    ...(ref && { components: { schemas: { Pet } } }),
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

it.each([false, true])('checks each response allOf member before merging (component %s)', async (ref) => {
  const field = (value: string) => ({ allOf: [{ type: 'string', default: value }, { default: 'last' }] });
  const before = await service(field('first'), ref);
  const after = await service(field('changed'), ref);
  expect(diffWire(before, after).summary).toEqual({ breaking: 0, additive: 0, documentation: 1 });
});

it('does not read a fallback response or a property named default as an annotation', async () => {
  const before = await service({ type: 'string', maxLength: 10 });
  const after = await service({ type: 'string', maxLength: 20 });
  expect(diffWire(before, after).summary).toEqual({ breaking: 1, additive: 0, documentation: 0 });
});

it('does not mistake enum data for a response default', async () => {
  const before = await service({ enum: [{ default: 'old' }] });
  const after = await service({ enum: [{ default: 'new' }] });
  expect(diffWire(before, after).summary.documentation).toBe(0);
});

it.each([false, true])('reports defaults on added or removed allOf members (component %s)', async (ref) => {
  const base = { type: 'string' };
  const before = await service({ allOf: [base] }, ref);
  const after = await service({ allOf: [base, { default: 'x' }] }, ref);
  const summary = { breaking: 0, additive: 0, documentation: 1 };
  expect(diffWire(before, after).summary).toEqual(summary);
  expect(diffWire(after, before).summary).toEqual(summary);
});

it('finds a nested default when the whole allOf is added', async () => {
  const before = await service({ type: 'string' });
  const after = await service({ type: 'string', allOf: [{ allOf: [{ default: 'x' }] }] });
  expect(diffWire(before, after).summary).toEqual({ breaking: 0, additive: 0, documentation: 1 });
});

it('pairs response headers case-insensitively when comparing documented defaults', async () => {
  const api = async (name: string, value: string) => {
    const headers = { [name]: { schema: { type: 'string', default: value } } };
    const get = { operationId: 'getPet', responses: { 200: { description: 'OK', headers } } };
    const doc = { openapi: '3.1.0', info: { title: 'Pets', version: '1' }, paths: { '/pets': { get } } };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
    return { doc, spec };
  };
  const before = await api('X-Id', 'old');
  expect(diffWire(before, await api('x-id', 'old')).changes).toEqual([]);
  expect(diffWire(before, await api('x-id', 'new')).changes).toMatchObject([
    { kind: 'documentation-changed', classification: 'documentation' },
  ]);
});
