import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const pet = (kind: string) => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string', enum: [kind] }, name: { type: 'string' } },
});
const cat = pet('cat');
const namedCat = { ...cat, required: ['kind', 'name'] };

it.each([pet('dog'), { type: 'null' }])('separates a nested union from %j on either side', (other) => {
  const doc = (Cat: typeof cat) => ({
    components: {
      schemas: {
        Pet: { oneOf: [ref('Felines'), other] },
        Felines: { oneOf: [ref('Cat')] },
        Cat,
      },
    },
  });
  const all = doc(cat);
  const named = doc(namedCat);
  expect(schemaVerdict(all, ref('Pet'), named, ref('Pet'), 'response')).toBe('additive');
  expect(schemaVerdict(named, ref('Pet'), all, ref('Pet'), 'request')).toBe('additive');
  expect(schemaVerdict(all, ref('Pet'), named, ref('Pet'), 'request')).toBe('breaking');
});

it('checks all pairs of nested alternatives', () => {
  const group = (first: typeof cat, last: typeof cat) => ({
    oneOf: [{ oneOf: [first, pet('lion')] }, { anyOf: [pet('dog'), last] }],
  });
  const compare = (last: typeof cat) => schemaVerdict({}, group(cat, last), {}, group(namedCat, last), 'response');
  expect(compare(pet('bird'))).toBe('additive');
  expect(compare(pet('lion'))).toBe('breaking');
});

it('retains the null alternative when checking a nullable union for overlap', () => {
  const before = { oneOf: [{ oneOf: [cat], nullable: true }] };
  const after = { oneOf: [...before.oneOf, { type: 'null' }] };
  expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
});

it('uses required keys when a oneOf already rejects every non-object', () => {
  const untyped = (kind: string) => ({ required: ['kind'], properties: pet(kind).properties });
  const Cat = untyped('cat');
  const Dog = untyped('dog');
  const all = { components: { schemas: { Cat, Dog } } };
  const named = { components: { schemas: { Cat: { ...Cat, required: ['kind', 'name'] }, Dog } } };
  const pets = { oneOf: [ref('Cat'), ref('Dog')] };
  expect(schemaVerdict(all, pets, named, pets, 'response')).toBe('additive');
  expect(schemaVerdict(named, pets, all, pets, 'request')).toBe('additive');

  // A string can match exactly one original branch in each of these senders.
  for (const oneOf of [[Cat], [Cat, false], [Cat, { ...Dog, minLength: 1 }]]) {
    expect(schemaVerdict({}, { oneOf }, all, pets, 'request')).toBe('breaking');
  }
});

it('ignores annotations on untyped oneOf members when checking overlap', () => {
  const branch = (kind: string) => ({
    description: kind,
    title: kind,
    examples: [{ kind }],
    'x-label': kind,
    properties: pet(kind).properties,
    required: ['kind'],
  });
  const dog = branch('dog');
  const before = { oneOf: [branch('cat'), dog] };
  const after = { oneOf: [{ ...branch('cat'), required: ['kind', 'name'] }, dog] };
  expect(schemaVerdict({}, before, {}, after, 'response')).toBe('additive');
  expect(schemaVerdict({}, after, {}, before, 'request')).toBe('additive');
});
