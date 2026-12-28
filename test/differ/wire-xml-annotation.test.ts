import { expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

it('ignores xml annotations when proving an untyped oneOf only accepts objects', () => {
  const pet = (kind: string) => ({
    required: ['kind'],
    properties: { kind: { type: 'string', enum: [kind] }, name: { type: 'string' } },
    xml: { name: kind },
  });
  const cat = pet('cat');
  const dog = pet('dog');
  const before = { oneOf: [cat, dog] };
  const after = { oneOf: [{ ...cat, required: ['kind', 'name'] }, dog] };
  expect(schemaVerdict({}, before, {}, after, 'response')).toBe('additive');
  expect(schemaVerdict({}, after, {}, before, 'request')).toBe('additive');
  expect(schemaVerdict({}, before, {}, after, 'request')).toBe('breaking');
});

// The edit of the issue: `name` becomes required in the first variant.
function requireName(extra: (kind: string) => object, both = true) {
  const pet = (kind: string, rules: object) => ({
    required: ['kind'],
    properties: { kind: { type: 'string', enum: [kind] }, name: { type: 'string' } },
    ...rules,
  });
  const cat = pet('cat', extra('cat'));
  const dog = pet('dog', both ? extra('dog') : {});
  return { before: { oneOf: [cat, dog] }, after: { oneOf: [{ ...cat, required: ['kind', 'name'] }, dog] } };
}

const identifiers: Record<string, (kind: string) => unknown> = {
  $anchor: (kind) => kind,
  $defs: () => ({ Name: { type: 'string' } }),
  $id: (kind) => 'https://example.com/' + kind,
  $schema: () => 'https://json-schema.org/draft/2020-12/schema',
};
const doc = { openapi: '3.1.0' };

function expectNarrowing(before: object, after: object) {
  expect(schemaVerdict(doc, before, doc, after, 'response')).toBe('additive');
  expect(schemaVerdict(doc, after, doc, before, 'request')).toBe('additive');
  expect(schemaVerdict(doc, before, doc, after, 'request')).toBe('breaking');
  expect(schemaVerdict(doc, after, doc, before, 'response')).toBe('breaking');
}

it.each(Object.keys(identifiers))('ignores %s when proving an untyped oneOf only accepts objects', (keyword) => {
  const { before, after } = requireName((kind) => ({ [keyword]: identifiers[keyword](kind) }));
  expectNarrowing(before, after);
});

it.each(Object.keys(identifiers))('ignores %s on only one variant', (keyword) => {
  const { before, after } = requireName((kind) => ({ [keyword]: identifiers[keyword](kind) }), false);
  expectNarrowing(before, after);
});

it('ignores the identifier keywords together with xml', () => {
  const { before, after } = requireName((kind) => ({
    xml: { name: kind },
    ...Object.fromEntries(Object.entries(identifiers).map(([keyword, value]) => [keyword, value(kind)])),
  }));
  expectNarrowing(before, after);
});

it.each([{ minLength: 1 }, { format: 'uuid' }])('keeps the result when the variants assert %j', (rule) => {
  const { before, after } = requireName(() => rule);
  expect(schemaVerdict(doc, before, doc, after, 'response')).toBe('breaking');
  expect(schemaVerdict(doc, after, doc, before, 'request')).toBe('breaking');
});
