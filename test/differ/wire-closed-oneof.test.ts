import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const pet = (key: string) => ({
  type: 'object',
  properties: { kind: string, [key]: string },
  required: ['kind', key],
  additionalProperties: false,
});
const cat = pet('meow');
const dog = pet('bark');
const bird = pet('song');
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });

it.each([true, false])('separates closed oneOf members with an open tag (discriminator %s)', (dispatch) => {
  const doc = { components: { schemas: { Cat: cat, Dog: dog, Bird: bird } } };
  const pets = (...names: string[]) => ({
    oneOf: names.map(ref),
    ...(dispatch && {
      discriminator: {
        propertyName: 'kind',
        mapping: Object.fromEntries(names.map((name) => [name.toLowerCase(), ref(name).$ref])),
      },
    }),
  });
  const fewer = pets('Cat', 'Dog');
  const more = pets('Cat', 'Dog', 'Bird');
  expect(schemaVerdict(doc, more, doc, fewer, 'response')).toBe('additive');
  expect(schemaVerdict(doc, fewer, doc, more, 'request')).toBe('additive');
  expect(schemaVerdict(doc, fewer, doc, more, 'response')).toBe('breaking');
  expect(schemaVerdict(doc, more, doc, fewer, 'request')).toBe('breaking');
});

it('needs only one member to forbid a required key of the other', () => {
  const openDog = { ...dog, additionalProperties: true };
  const either = { oneOf: [cat, openDog] };
  for (const member of [cat, openDog]) {
    expect(schemaVerdict({}, { oneOf: [member] }, {}, either, 'request')).toBe('additive');
  }
});

it.each([
  { additionalProperties: true },
  { patternProperties: { '^.*': string } },
  { patternProperties: { '^[a-z]+$': string } },
  { required: ['kind'] },
  { nullable: true },
])('keeps possible overlaps breaking for %j', (change) => {
  const first = { ...cat, ...change };
  const second = { ...dog, ...change };
  expect(schemaVerdict({}, { oneOf: [first] }, {}, { oneOf: [first, second] }, 'request')).toBe('breaking');
});
