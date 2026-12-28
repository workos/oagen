import { describe, expect, it } from 'vitest';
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

// A variant without `type: 'object'` asserts nothing about other values.
const untyped = (name: string, closure = 'unevaluatedProperties') => ({
  properties: { kind: string, [name]: string },
  required: ['kind', name],
  [closure]: false,
});
const refs = (...names: string[]) => names.map((name) => ({ $ref: '#/components/schemas/' + name }));
const mapping = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name.toLowerCase(), '#/components/schemas/' + name]));

function expectSeparate(doc: Record<string, unknown>, before: object, after: object) {
  expect(schemaVerdict(doc, before, doc, after, 'request')).toBe('additive');
  expect(schemaVerdict(doc, after, doc, before, 'response')).toBe('additive');
  expect(schemaVerdict(doc, after, doc, before, 'request')).toBe('breaking');
  expect(schemaVerdict(doc, before, doc, after, 'response')).toBe('breaking');
}

function expectOverlap(doc: Record<string, unknown>, before: object, after: object) {
  expect(schemaVerdict(doc, before, doc, after, 'request')).toBe('breaking');
  expect(schemaVerdict(doc, after, doc, before, 'response')).toBe('breaking');
}

describe.each(['3.0.3', '3.1.0'])('variants without a type on OAS %s', (openapi) => {
  const schemas = { Cat: untyped('meow'), Dog: untyped('bark'), Bird: untyped('song') };

  it('separates variants closed with unevaluatedProperties behind a discriminator', () => {
    const doc = { openapi, components: { schemas } };
    const pets = (...names: string[]) => ({
      oneOf: refs(...names),
      discriminator: { propertyName: 'kind', mapping: mapping(...names) },
    });
    expectSeparate(doc, pets('Cat', 'Dog'), pets('Cat', 'Dog', 'Bird'));
  });

  it('separates them without a discriminator', () => {
    const doc = { openapi, components: { schemas } };
    expectSeparate(doc, { oneOf: refs('Cat', 'Dog') }, { oneOf: refs('Cat', 'Dog', 'Bird') });
  });

  it('separates inline variants', () => {
    const { Cat, Dog, Bird } = schemas;
    expectSeparate({ openapi }, { oneOf: [Cat, Dog] }, { oneOf: [Cat, Dog, Bird] });
  });

  it('gives the same result as additionalProperties', () => {
    const closed = {
      Cat: untyped('meow', 'additionalProperties'),
      Dog: untyped('bark', 'additionalProperties'),
      Bird: untyped('song', 'additionalProperties'),
    };
    const doc = { openapi, components: { schemas: closed } };
    expectSeparate(doc, { oneOf: refs('Cat', 'Dog') }, { oneOf: refs('Cat', 'Dog', 'Bird') });
  });

  it('separates a mix of the two closures', () => {
    const doc = { openapi, components: { schemas: { ...schemas, Cat: untyped('meow', 'additionalProperties') } } };
    expectSeparate(doc, { oneOf: refs('Cat', 'Dog') }, { oneOf: refs('Cat', 'Dog', 'Bird') });
  });

  it('separates variants that declare their properties in an allOf member', () => {
    const member = (name: string) => ({
      allOf: [{ properties: { kind: string, [name]: string }, required: ['kind', name] }],
      unevaluatedProperties: false,
    });
    const doc = {
      openapi,
      components: { schemas: { Cat: member('meow'), Dog: member('bark'), Bird: member('song') } },
    };
    expectSeparate(doc, { oneOf: refs('Cat', 'Dog') }, { oneOf: refs('Cat', 'Dog', 'Bird') });
  });

  it('separates property names that need a pointer escape', () => {
    const doc = {
      openapi,
      components: { schemas: { Cat: untyped('me~ow'), Dog: untyped('ba/rk'), Bird: untyped('so~/ng') } },
    };
    expectSeparate(doc, { oneOf: refs('Cat', 'Dog') }, { oneOf: refs('Cat', 'Dog', 'Bird') });
  });

  it('keeps an overlap when a conditional declares the keys of the other variants', () => {
    const others = { properties: { meow: string, bark: string, song: string } };
    // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema.
    const open = (name: string) => ({ ...untyped(name), if: { required: ['kind'] }, then: others });
    const doc = { openapi, components: { schemas: { Cat: open('meow'), Dog: open('bark'), Bird: open('song') } } };
    expectOverlap(doc, { oneOf: refs('Cat', 'Dog') }, { oneOf: refs('Cat', 'Dog', 'Bird') });
  });

  it('keeps an overlap when unevaluatedProperties is a schema', () => {
    const open = (name: string) => ({ ...untyped(name), unevaluatedProperties: string });
    const doc = { openapi, components: { schemas: { Cat: open('meow'), Dog: open('bark'), Bird: open('song') } } };
    expectOverlap(doc, { oneOf: refs('Cat', 'Dog') }, { oneOf: refs('Cat', 'Dog', 'Bird') });
  });

  it('keeps an overlap when a variant has an assertion for another type', () => {
    const limited = (name: string) => ({ ...untyped(name), minLength: 1 });
    const doc = {
      openapi,
      components: { schemas: { Cat: limited('meow'), Dog: limited('bark'), Bird: limited('song') } },
    };
    expectOverlap(doc, { oneOf: refs('Cat', 'Dog') }, { oneOf: refs('Cat', 'Dog', 'Bird') });
  });
});

it('reads keywords beside a reference only on OAS 3.1', () => {
  const Base = { properties: { kind: string }, required: ['kind'] };
  const child = (name: string) => ({
    $ref: '#/components/schemas/Base',
    properties: { [name]: string },
    required: [name],
    unevaluatedProperties: false,
  });
  const schemas = { Base, Cat: child('meow'), Dog: child('bark'), Bird: child('song') };
  const before = { oneOf: refs('Cat', 'Dog') };
  const after = { oneOf: refs('Cat', 'Dog', 'Bird') };
  expectSeparate({ openapi: '3.1.0', components: { schemas } }, before, after);
  expectOverlap({ openapi: '3.0.3', components: { schemas } }, before, after);
});
