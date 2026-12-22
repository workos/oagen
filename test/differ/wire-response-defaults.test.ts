import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

const service = async (field: object, ref = false, shared = false) => {
  const pet = {
    type: 'object',
    properties: { status: { type: 'string', ...field } },
    required: shared ? [] : ['status'],
  };
  const schema = ref ? { $ref: '#/components/schemas/Pet' } : pet;
  const content = { 'application/json': { schema } };
  const doc = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          ...(shared && { requestBody: { content } }),
          responses: { 200: { description: 'OK', content } },
        },
      },
    },
    ...(ref && { components: { schemas: { Pet: pet } } }),
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
};

it.each([false, true])('treats edits to a response default as documentation (component %s)', async (ref) => {
  const before = await service({ default: 'available' }, ref);
  const after = await service({ default: 'pending' }, ref);
  const absent = await service({}, ref);
  for (const [a, b] of [
    [before, after],
    [absent, before],
    [before, absent],
  ]) {
    const diff = diffWire(a, b);
    expect(diff.summary).toEqual({ breaking: 0, additive: 0, documentation: 1 });
    expect(diff.changes).toEqual([
      { kind: 'documentation-changed', operation: 'POST /pets', classification: 'documentation' },
    ]);
  }
});

it('keeps a real schema change alongside the default change', async () => {
  const before = await service({ default: 'available', maxLength: 10 });
  const after = await service({ default: 'pending', maxLength: 20 });
  expect(diffWire(before, after).summary).toEqual({ breaking: 1, additive: 0, documentation: 1 });
  expect(diffWire(after, before).summary).toEqual({ breaking: 0, additive: 1, documentation: 1 });
});

it('records both uses of a component shared by a request and response', async () => {
  const before = await service({ default: 'available' }, true, true);
  const after = await service({ default: 'pending' }, true, true);
  expect(diffWire(before, after).summary).toEqual({ breaking: 1, additive: 0, documentation: 1 });
});

it('recognizes an open response enum even if the documented default changed', () => {
  const status = { type: 'string', enum: ['available', 'pending'] };
  const closed = { ...status, default: 'available' };
  const open = { anyOf: [status, { type: 'string' }], default: 'pending' };
  expect(schemaVerdict({}, closed, {}, open, 'response')).toBeUndefined();
  expect(schemaVerdict({}, closed, {}, open, 'request')).toBe('breaking');
});
