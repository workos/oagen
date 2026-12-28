import { describe, expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const fields = {
  type: 'object',
  required: ['name'],
  properties: { name: string },
  patternProperties: { '^x-': integer },
};

it('recognizes equivalent typed object catch-alls with the same exceptions', () => {
  const doc = { openapi: '3.1.0', components: { schemas: { Value: string } } };
  const local = { ...fields, additionalProperties: string };
  for (const rule of [string, { $ref: '#/components/schemas/Value' }]) {
    const inherited = { ...fields, unevaluatedProperties: rule };
    for (const side of ['request', 'response'] as const) {
      expect(schemaVerdict(doc, local, doc, inherited, side)).toBeUndefined();
      expect(schemaVerdict(doc, inherited, doc, local, side)).toBeUndefined();
    }
  }
});

it('compares restrictions on the extra property values in the correct direction', () => {
  const broad = { ...fields, additionalProperties: string };
  const narrow = { ...fields, unevaluatedProperties: { ...string, minLength: 1 } };
  expect(schemaVerdict({}, broad, {}, narrow, 'request')).toBe('breaking');
  expect(schemaVerdict({}, narrow, {}, broad, 'request')).toBe('additive');
  expect(schemaVerdict({}, broad, {}, narrow, 'response')).toBe('additive');
});

it('keeps an additionalProperties rule local when another member evaluates keys', () => {
  const shared = { type: 'object', allOf: [{ properties: { age: integer } }] };
  const local = { ...shared, additionalProperties: string };
  const inherited = { ...shared, unevaluatedProperties: string };
  expect(schemaVerdict({}, inherited, {}, local, 'request')).toBe('breaking');
  expect(schemaVerdict({}, local, {}, inherited, 'request')).toBe('additive');
});

// Only one side declares a pattern entry here. On the other side, the keys
// of that pattern fall under the catch-all.
const beside = (rule: string, patterns?: object, value: unknown = string) => ({
  type: 'object',
  ...(patterns ? { patternProperties: patterns } : {}),
  [rule]: value,
});
const sides = ['request', 'response'] as const;

describe.each(['unevaluatedProperties', 'additionalProperties'])('a pattern entry beside a typed %s', (rule) => {
  it('reports a removed or an added entry of another type as a break', () => {
    // `{ "x-id": 1 }` is valid only with the entry, and `{ "x-id": "a" }` only without it.
    const withEntry = beside(rule, { '^x-': integer });
    const without = beside(rule);
    for (const side of sides) {
      expect(schemaVerdict({}, withEntry, {}, without, side)).toBe('breaking');
      expect(schemaVerdict({}, without, {}, withEntry, side)).toBe('breaking');
    }
  });

  it('reports a changed type of the entry as a break', () => {
    const before = beside(rule, { '^x-': integer });
    const after = beside(rule, { '^x-': string });
    for (const side of sides) {
      expect(schemaVerdict({}, before, {}, after, side)).toBe('breaking');
      expect(schemaVerdict({}, after, {}, before, side)).toBe('breaking');
    }
  });

  it.each([
    ['one of two entries', { '^x-': integer, '^y-': integer }, { '^y-': integer }, string],
    ['an entry beside a closed object', { '^x-': integer }, undefined, false],
    ['an entry with an unreadable pattern', { '^x-[0-9]+$': integer }, undefined, string],
    ['an entry for one exact name', { '^name$': integer }, undefined, string],
  ])('reports the removal of %s as a break for the sender of its keys', (_name, before, after, value) => {
    const withEntry = beside(rule, before, value);
    const without = beside(rule, after, value);
    expect(schemaVerdict({}, withEntry, {}, without, 'request')).toBe('breaking');
    expect(schemaVerdict({}, without, {}, withEntry, 'response')).toBe('breaking');
  });

  it.each([
    ['a wider type', integer, { type: 'number' }],
    ['a looser limit', { ...string, minLength: 1 }, string],
  ])('reports no break when the catch-all accepts the removed entry with %s', (_name, entry, value) => {
    const withEntry = beside(rule, { '^x-': entry }, value);
    const without = beside(rule, undefined, value);
    expect(schemaVerdict({}, withEntry, {}, without, 'request')).toBe('additive');
    expect(schemaVerdict({}, without, {}, withEntry, 'response')).toBe('additive');
    // The other direction narrows the values of those keys.
    expect(schemaVerdict({}, without, {}, withEntry, 'request')).toBe('breaking');
    expect(schemaVerdict({}, withEntry, {}, without, 'response')).toBe('breaking');
  });

  it('reports no break when the removed entry has the type of the catch-all', () => {
    const withEntry = beside(rule, { '^x-': string });
    const without = beside(rule);
    expect(schemaVerdict({}, withEntry, {}, without, 'request')).not.toBe('breaking');
    expect(schemaVerdict({}, without, {}, withEntry, 'response')).not.toBe('breaking');
  });

  it('reports no break when a pattern that stays covers the removed entry', () => {
    const withEntry = beside(rule, { '^x-id': integer, '^x-': integer });
    const without = beside(rule, { '^x-': integer });
    expect(schemaVerdict({}, withEntry, {}, without, 'request')).not.toBe('breaking');
    expect(schemaVerdict({}, without, {}, withEntry, 'response')).not.toBe('breaking');
  });

  it('reports no break when a named field replaces an entry for its exact name', () => {
    const withEntry = beside(rule, { '^name$': string }, integer);
    const named = { ...beside(rule, undefined, integer), properties: { name: string } };
    expect(schemaVerdict({}, withEntry, {}, named, 'request')).not.toBe('breaking');
  });
});

it.each([
  ['additionalProperties', 'unevaluatedProperties'],
  ['unevaluatedProperties', 'additionalProperties'],
])('reports a removed entry as a break when %s becomes %s in the same edit', (from, to) => {
  const before = beside(from, { '^x-': integer });
  const after = beside(to);
  for (const side of sides) {
    expect(schemaVerdict({}, before, {}, after, side)).toBe('breaking');
    expect(schemaVerdict({}, after, {}, before, side)).toBe('breaking');
  }
});

it('keeps the direction for a pattern entry removed from an open object', () => {
  const withEntry = { type: 'object', patternProperties: { '^x-': integer } };
  const without = { type: 'object' };
  expect(schemaVerdict({}, withEntry, {}, without, 'request')).toBe('additive');
  expect(schemaVerdict({}, without, {}, withEntry, 'request')).toBe('breaking');
  expect(schemaVerdict({}, withEntry, {}, without, 'response')).toBe('breaking');
  expect(schemaVerdict({}, without, {}, withEntry, 'response')).toBe('additive');
});

// A value schema that refers to its own component. The comparison of a
// one-sided pattern entry must come back to a pair that is already active.
const node = { $ref: '#/components/schemas/Node' };
const withNode = (openapi: string, Node: object, others: object = {}) => ({
  openapi,
  components: { schemas: { Node, ...others } },
});

function expectWiderRequest(before: Record<string, unknown>, after: Record<string, unknown>, body: object = node) {
  expect(schemaVerdict(before, body, after, body, 'request')).toBe('additive');
  expect(schemaVerdict(after, body, before, body, 'request')).toBe('breaking');
  expect(schemaVerdict(before, body, after, body, 'response')).toBe('breaking');
  expect(schemaVerdict(after, body, before, body, 'response')).toBe('additive');
}

describe.each(['3.0.3', '3.1.0'])('a recursive pattern entry on OAS %s', (openapi) => {
  it.each([
    ['additionalProperties', 'additionalProperties'],
    ['unevaluatedProperties', 'unevaluatedProperties'],
    ['additionalProperties', 'unevaluatedProperties'],
  ])('ends when the entry beside a closed %s becomes a recursive %s', (closed, open) => {
    const before = withNode(openapi, { type: 'object', patternProperties: { '^x-': node }, [closed]: false });
    const after = withNode(openapi, { type: 'object', [open]: node });
    expectWiderRequest(before, after);
  });

  it('ends for two components that refer to each other', () => {
    const a = { $ref: '#/components/schemas/A' };
    const b = { $ref: '#/components/schemas/B' };
    const schemas = (A: object, B: object) => ({ openapi, components: { schemas: { A, B } } });
    const before = schemas(
      { type: 'object', patternProperties: { '^x-': b }, additionalProperties: false },
      { type: 'object', patternProperties: { '^y-': a }, additionalProperties: false },
    );
    const after = schemas({ type: 'object', additionalProperties: b }, { type: 'object', additionalProperties: a });
    expectWiderRequest(before, after, a);
  });

  it('ends for a nullable wrapper around the recursive value', () => {
    const value = openapi.startsWith('3.1') ? { anyOf: [node, { type: 'null' }] } : { allOf: [node], nullable: true };
    const before = withNode(openapi, {
      type: 'object',
      patternProperties: { '^x-': value },
      additionalProperties: false,
    });
    const after = withNode(openapi, { type: 'object', additionalProperties: value });
    expectWiderRequest(before, after);
  });

  it('ends when an allOf member has the rule', () => {
    const before = withNode(openapi, {
      type: 'object',
      allOf: [{ type: 'object', patternProperties: { '^x-': node }, additionalProperties: false }],
    });
    const after = withNode(openapi, { type: 'object', allOf: [{ type: 'object', additionalProperties: node }] });
    expectWiderRequest(before, after);
  });

  it('ends beside a named recursive field', () => {
    const fields = { type: 'object', properties: { child: node } };
    const before = withNode(openapi, { ...fields, patternProperties: { '^x-': node }, additionalProperties: false });
    const after = withNode(openapi, { ...fields, additionalProperties: node });
    expectWiderRequest(before, after);
  });

  it('ends when a recursive entry goes away beside a recursive catch-all', () => {
    const before = withNode(openapi, {
      type: 'object',
      patternProperties: { '^x-': node },
      additionalProperties: node,
    });
    const after = withNode(openapi, { type: 'object', additionalProperties: node });
    expect(schemaVerdict(before, node, after, node, 'request')).not.toBe('breaking');
    expect(schemaVerdict(after, node, before, node, 'response')).not.toBe('breaking');
  });

  it('reports no change for a recursive entry that stays on the two sides', () => {
    const entry = { type: 'object', patternProperties: { '^x-': node } };
    const before = withNode(openapi, { ...entry, additionalProperties: false });
    const after = withNode(openapi, { ...entry, unevaluatedProperties: false });
    for (const side of sides) {
      expect(schemaVerdict(before, node, after, node, side)).toBeUndefined();
      expect(schemaVerdict(after, node, before, node, side)).toBeUndefined();
    }
  });

  it.each([
    ['a recursive entry beside a string catch-all', { '^x-': node }, string],
    ['an integer entry beside a recursive catch-all', { '^x-': integer }, node],
  ])('reports the removal of %s as a break for the sender of its keys', (_name, patterns, value) => {
    const before = withNode(openapi, { type: 'object', patternProperties: patterns, additionalProperties: value });
    const after = withNode(openapi, { type: 'object', additionalProperties: value });
    expect(schemaVerdict(before, node, after, node, 'request')).toBe('breaking');
    expect(schemaVerdict(after, node, before, node, 'response')).toBe('breaking');
  });
});
