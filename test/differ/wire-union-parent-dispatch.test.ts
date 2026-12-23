import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const ref = { $ref: '#/components/schemas/Pet' };
const schema = { anyOf: [ref, { type: 'integer' }] };

function document(color: string) {
  const Pet = {
    type: ['object', 'null'],
    required: ['kind'],
    properties: { kind: { type: 'string' } },
    discriminator: { propertyName: 'kind' },
  };
  const Cat = { allOf: [ref, { properties: { color: { type: color } } }] };
  return { openapi: '3.1.0', components: { schemas: { Pet, Cat } } };
}

it('retains discriminator dispatch when splitting a nullable parent inside a union', () => {
  for (const side of ['request', 'response'] as const) {
    expect(schemaVerdict(document('string'), schema, document('string'), schema, side)).toBeUndefined();
    expect(schemaVerdict(document('string'), schema, document('integer'), schema, side)).toBe('breaking');
  }
});
