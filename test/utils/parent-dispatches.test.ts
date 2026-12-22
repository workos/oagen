import { expect, it } from 'vitest';
import { parentDispatches } from '../../src/utils/discriminator.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const propertyName = 'kind';

it('deduplicates descendants reached by two paths and stops at inheritance cycles', () => {
  const Pet = { discriminator: { propertyName }, allOf: [ref('Kitten')] };
  const schemas = {
    Kitten: { allOf: [ref('Cat'), ref('YoungPet')] },
    Cat: { allOf: [ref('Pet')] },
    YoungPet: { allOf: [ref('Pet')] },
    Pet,
  };
  const index = parentDispatches(schemas, true);
  expect(Object.fromEntries(index.get(Pet)!.mapping)).toEqual({ Kitten: 'Kitten', Cat: 'Cat', YoungPet: 'YoungPet' });
});

it('keeps a composed parent’s explicit targets separate from a nested union', () => {
  const discriminator = { propertyName, mapping: { fish: 'Fish' } };
  const Pet = { discriminator, allOf: [ref('Base')] };
  const Union = { discriminator, allOf: [ref('Choice')] };
  const schemas = {
    Pet,
    Union,
    Base: { type: 'object', properties: { kind: { type: 'string' } } },
    Fish: { type: 'object' },
    Choice: { oneOf: [ref('Fish'), ref('Base')] },
  };
  const index = parentDispatches(schemas, true);
  expect(Object.fromEntries(index.get(Pet)!.mapping)).toEqual({ fish: 'Fish' });
  expect(index.has(Union)).toBe(false);
});
