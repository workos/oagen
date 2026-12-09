import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSpec, planOperation } from '../../../src/index.js';
import { typescriptEmitter } from '../../../examples/reference-emitter/src/index.js';
import type { EmitterContext } from '../../../src/engine/types.js';

/**
 * `planOperation` gives a DELETE operation the model of the response body
 * that it declares, with `isModelResponse: true`. The emitter contract says
 * that an emitter must test `isModelResponse` before it writes a method that
 * returns nothing for a DELETE operation. The reference emitter is the
 * example that a new emitter starts from, so it does that test.
 */

const pet = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };
const cat = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
const json = (schema: unknown) => ({ description: 'OK', content: { 'application/json': { schema } } });
const petId = [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }];
const deleteOperation = (operationId: string, responses: unknown) => ({
  delete: { operationId, tags: ['Pets'], parameters: petId, responses },
});

const document = {
  openapi: '3.1.0',
  info: { title: 'Pets', version: '1.0.0' },
  tags: [{ name: 'Pets' }],
  paths: {
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        tags: ['Pets'],
        parameters: petId,
        responses: { '200': json({ $ref: '#/components/schemas/Pet' }) },
      },
      ...deleteOperation('deletePet', { '200': json({ $ref: '#/components/schemas/Pet' }) }),
    },
    '/no-content/{petId}': deleteOperation('deleteNoContent', { '204': { description: 'No Content' } }),
    '/accepted/{petId}': deleteOperation('deleteAccepted', { '202': json({ $ref: '#/components/schemas/Pet' }) }),
    '/array/{petId}': deleteOperation('deleteArray', {
      '200': json({ type: 'array', items: { $ref: '#/components/schemas/Pet' } }),
    }),
    '/union/{petId}': deleteOperation('deleteUnion', {
      '200': json({ oneOf: [{ $ref: '#/components/schemas/Pet' }, { $ref: '#/components/schemas/Cat' }] }),
    }),
    '/inline/{petId}': deleteOperation('deleteInline', {
      '200': json({ type: 'object', required: ['deleted'], properties: { deleted: { type: 'boolean' } } }),
    }),
    '/component/{petId}': deleteOperation('deleteComponent', { '200': { $ref: '#/components/responses/Deleted' } }),
  },
  components: {
    schemas: { Pet: pet, Cat: cat },
    responses: { Deleted: json({ $ref: '#/components/schemas/Pet' }) },
  },
};

const root = mkdtempSync(join(tmpdir(), 'oagen-reference-delete-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The return type of each method that the reference emitter writes, by the name of its operation. */
async function returnTypes(): Promise<Record<string, string>> {
  const specPath = join(root, 'pets.json');
  writeFileSync(specPath, JSON.stringify(document));
  const spec = await parseSpec(specPath);
  const ctx: EmitterContext = { namespace: 'pets', namespacePascal: 'Pets', spec };
  const source = typescriptEmitter
    .generateResources(spec.services, ctx)
    .map((file) => file.content)
    .join('\n');
  const types: Record<string, string> = {};
  for (const [, name, type] of source.matchAll(/^\s*(?:async )?(\w+)\([^)]*\): Promise<(.+)> \{$/gm)) {
    types[name] = type;
  }
  return types;
}

describe('reference emitter: the return type of a DELETE method', () => {
  it('is the response body that the operation declares', async () => {
    const types = await returnTypes();
    expect(types.deletePet).toBe('Pet');
    // The same type as a GET operation with the same response.
    expect(types.deletePet).toBe(types.getPet);
  });

  it('is void for an operation that declares no response body', async () => {
    expect((await returnTypes()).deleteNoContent).toBe('void');
  });

  it.each([
    ['a 202 response', 'deleteAccepted', 'Pet'],
    ['an array of a model', 'deleteArray', 'Pet[]'],
    ['a union of models', 'deleteUnion', 'Pet | Cat'],
    ['an inline object', 'deleteInline', 'DeleteInlineResponse'],
    ['an entry of components/responses', 'deleteComponent', 'Pet'],
  ])('is the declared body for %s', async (_shape, operation, expected) => {
    expect((await returnTypes())[operation]).toBe(expected);
  });

  it('agrees with isModelResponse of the plan for each DELETE operation', async () => {
    const specPath = join(root, 'pets.json');
    writeFileSync(specPath, JSON.stringify(document));
    const spec = await parseSpec(specPath);
    const types = await returnTypes();
    const deletes = spec.services.flatMap((service) => service.operations).filter((op) => op.httpMethod === 'delete');
    expect(deletes).toHaveLength(7);
    for (const op of deletes) {
      expect(types[op.name] === 'void', op.name).toBe(!planOperation(op).isModelResponse);
    }
  });
});
