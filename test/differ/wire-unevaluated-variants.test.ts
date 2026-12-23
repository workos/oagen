import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const pet = (name: string) => ({
  type: 'object',
  properties: { kind: string, [name]: string },
  required: ['kind', name],
  unevaluatedProperties: false,
});
const Cat = pet('meow');
const Dog = pet('bark');
const Bird = pet('song');

it('separates variants that forbid each other’s required properties with unevaluatedProperties', () => {
  const doc = { openapi: '3.1.0', components: { schemas: { Cat, Dog, Bird } } };
  const pets = (...names: string[]) => ({
    oneOf: names.map((name) => ({ $ref: '#/components/schemas/' + name })),
    discriminator: { propertyName: 'kind' },
  });
  const before = pets('Cat', 'Dog');
  const after = pets('Cat', 'Dog', 'Bird');
  expect(schemaVerdict(doc, before, doc, after, 'request')).toBe('additive');
  expect(schemaVerdict(doc, after, doc, before, 'response')).toBe('additive');
  expect(schemaVerdict(doc, before, doc, after, 'response')).toBe('breaking');
});

it.each([
  { patternProperties: { '^[a-z]+$': string } },
  { additionalProperties: true },
  { dependentSchemas: { kind: { additionalProperties: true } } },
  { if: { required: ['tail'] }, else: { additionalProperties: true } },
])('keeps overlaps possible when other rules can evaluate the required keys: %j', (rules) => {
  const cat = { ...Cat, ...rules };
  const dog = { ...Dog, ...rules };
  expect(schemaVerdict({}, { oneOf: [cat] }, {}, { oneOf: [cat, dog] }, 'request')).toBe('breaking');
});
