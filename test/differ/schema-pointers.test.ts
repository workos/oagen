import { describe, expect, it } from 'vitest';
import { Source, schemaPointers } from '../../src/differ/schema-pointers.js';
import { parseSpec } from '../../src/parser/parse.js';
import { resolve } from 'node:path';

const string = { type: 'string' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });

describe('source pointers for schema declarations (#941)', () => {
  it('escapes each token once and follows component inheritance', () => {
    const doc = { components: { schemas: { 'A/B': object({ 'x~/y': string }), Pet: { allOf: [ref('A~1B')] } } } };
    const root = new Source(doc);
    expect(root.at('components', 'schemas', 'Pet')?.field('x~/y')?.pointer).toBe(
      '/components/schemas/A~1B/properties/x~0~1y',
    );
    expect(root.at('components', 'schemas', 'Pet')?.field('constructor')).toBeUndefined();
  });
  it('stops a cycle without skipping later allOf members', () => {
    const doc = { components: { schemas: { Pet: { allOf: [ref('Pet'), object({ name: string })] } } } };
    const node = new Source(doc).at('components', 'schemas', 'Pet')!;
    expect(node.field('name')?.pointer).toBe('/components/schemas/Pet/allOf/1/properties/name');
    expect(node.field('age')).toBeUndefined();
  });
  it('tracks the final IR names for inline bodies and items without reconstructing their names', async () => {
    const pet = object({ id: string });
    const doc = {
      openapi: '3.1.0',
      info: { title: 'pets', version: '1' },
      paths: {
        '/pets': {
          post: {
            operationId: 'createPet',
            requestBody: { content: { 'application/json': { schema: object({ name: string }) } } },
            responses: {
              '201': {
                description: 'Created',
                content: { 'application/json': { schema: { type: 'array', items: pet } } },
              },
            },
          },
        },
      },
    };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
    const sources = schemaPointers(spec, new Source(doc));
    expect(sources.get('CreatePetRequest')?.field('name')?.pointer).toBe(
      '/paths/~1pets/post/requestBody/content/application~1json/schema/properties/name',
    );
    const model = spec.models.find((m) => m.fields.some((f) => f.name === 'id'))!;
    expect(sources.get(model.name)?.pointer).toBe(
      '/paths/~1pets/post/responses/201/content/application~1json/schema/items',
    );
  });
});
