import { describe, expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const model = (schema: unknown) => ({ type: 'object', properties: { name: schema } });
const before = { components: { schemas: { Pet: model(string) } } };
const after = { components: { schemas: { Animal: model(string) } } };

describe('wire schema comparison', () => {
  it('keeps a string response default additive in the SDK and leaves response annotations out of wire validation', () => {
    const withDefault = model({ ...string, default: 'Rex' });
    expect(schemaVerdict({}, model(string), {}, withDefault, 'string-response')).toBe('additive');
    expect(schemaVerdict({}, withDefault, {}, model(string), 'response')).toBeUndefined();
    expect(schemaVerdict({}, model(string), {}, withDefault, 'request')).toBe('breaking');
  });

  it('allows a writer to keep sending optional fields the receiver stops reading', () => {
    const other = { type: 'object' };
    expect(schemaVerdict({}, model(string), {}, other, 'request')).toBe('additive');
    expect(schemaVerdict({}, model(string), {}, { ...other, additionalProperties: false }, 'request')).toBe('breaking');
    expect(schemaVerdict({}, model(string), {}, other, 'response')).toBe('breaking');
  });

  it('follows escaped pointers and reads the siblings of a schema reference in OpenAPI 3.1', () => {
    const schema = { $ref: '#/components/schemas/A~1B' };
    const withSibling = { ...schema, properties: { id: string } };
    const doc = { components: { schemas: { 'A/B': model(string) } } };
    const old = { ...doc, openapi: '3.0.3' };
    const next = { ...doc, openapi: '3.1.0' };
    expect(schemaVerdict(old, schema, old, withSibling, 'response')).toBeUndefined();
    expect(schemaVerdict(next, schema, next, withSibling, 'response')).toBe('additive');
    expect(schemaVerdict(next, withSibling, next, schema, 'response')).toBe('breaking');
  });

  it('compares referenced models by the values they admit', () => {
    expect(schemaVerdict(before, ref('Pet'), after, ref('Animal'), 'response')).toBeUndefined();
    expect(schemaVerdict(before, ref('Pet'), {}, model(string), 'request')).toBeUndefined();
    expect(schemaVerdict(before, ref('Pet'), {}, model(integer), 'response')).toBe('breaking');
  });
  it('compares the shared children of a deep schema without expanding every path', () => {
    const tree = () => {
      const schemas: Record<string, unknown> = { Node0: string };
      for (let i = 1; i <= 32; i++) {
        const child = 'Node' + (i - 1);
        schemas['Node' + i] = { type: 'object', properties: { left: ref(child), right: ref(child) } };
      }
      return { components: { schemas } };
    };
    expect(schemaVerdict(tree(), ref('Node32'), tree(), ref('Node32'), 'string-response')).toBeUndefined();
  });

  it('visits the fields beside a cycle', () => {
    const doc = (schema: unknown) => ({
      components: { schemas: { Tree: { type: 'object', properties: { child: ref('Tree'), label: schema } } } },
    });
    expect(schemaVerdict(doc(string), ref('Tree'), doc(integer), ref('Tree'), 'response')).toBe('breaking');
  });
  it('compares serialized parameters independently of JSON types', () => {
    const boolean = { type: 'boolean' };
    const words = { type: 'string', enum: ['false', 'true'] };
    expect(schemaVerdict({}, boolean, {}, words, 'request', true)).toBeUndefined();
    expect(schemaVerdict({}, boolean, {}, words, 'request')).toBe('breaking');
  });
  it.each([
    { type: 'integer', enum: [1, 2] },
    { type: 'number', enum: [0.5, 2] },
    { type: 'number', const: 0.5 },
    { type: ['integer', 'null'], enum: [1, null] },
  ])('keeps parameter types consistent for %j', (schema) => {
    const broad = { type: schema.type };
    expect(schemaVerdict({}, schema, {}, schema, 'request', true)).toBeUndefined();
    expect(schemaVerdict({}, schema, {}, broad, 'request', true)).toBe('additive');
    expect(schemaVerdict({}, broad, {}, schema, 'request', true)).toBe('breaking');
  });

  it('compares the canonical text of finite numeric parameters independently of JSON', () => {
    const number = { type: 'number', const: 0.5 };
    const text = { type: 'string', enum: ['0.5'] };
    const whole = { type: 'integer', enum: [1] };
    expect(schemaVerdict({}, number, {}, text, 'request', true)).toBeUndefined();
    expect(schemaVerdict({}, text, {}, number, 'request', true)).toBeUndefined();
    expect(schemaVerdict({}, number, {}, text, 'request')).toBe('breaking');
    expect(schemaVerdict({}, number, {}, whole, 'request', true)).toBe('breaking');
    expect(schemaVerdict({}, number, {}, integer, 'request', true)).toBe('breaking');
    expect(schemaVerdict({}, { type: 'integer', enum: [1, 2] }, {}, whole, 'request', true)).toBe('breaking');
  });

  it('equates a singleton enum and a const', () => {
    expect(
      schemaVerdict({}, { ...string, const: 'cat' }, {}, { ...string, enum: ['cat'] }, 'response'),
    ).toBeUndefined();
  });
  it('distinguishes opening an enum from declaring a new member', () => {
    const kind = { ...string, enum: ['cat', 'dog'] };
    const doc = { components: { schemas: { Kind: kind } } };
    expect(
      schemaVerdict(doc, model(ref('Kind')), doc, model({ anyOf: [ref('Kind'), string] }), 'response'),
    ).toBeUndefined();
    expect(schemaVerdict(doc, kind, doc, { ...string, enum: ['cat', 'dog', 'fish'] }, 'response')).toBe('breaking');
  });
  it.each([
    [string, { ...string, format: 'email' }],
    [
      { ...string, maxLength: 10 },
      { ...string, maxLength: 3 },
    ],
    [model(string), { ...model(string), additionalProperties: false }],
    [{ type: 'object' }, { type: 'object', patternProperties: { '^x-': string }, additionalProperties: false }],
    [{ oneOf: [string, integer] }, { oneOf: [string] }],
    [model(string), { ...model(string), required: ['name'] }],
  ])('rejects a narrower request and a wider response %j → %j', (wide, narrow) => {
    expect(schemaVerdict({}, wide, {}, narrow, 'request')).toBe('breaking');
    expect(schemaVerdict({}, wide, {}, narrow, 'response')).toBe('additive');
    expect(schemaVerdict({}, narrow, {}, wide, 'response')).toBe('breaking');
    expect(schemaVerdict({}, narrow, {}, wide, 'request')).toBe('additive');
  });
});

describe('combined response declarations (#950)', () => {
  const response = (a: unknown, b: unknown) => schemaVerdict({}, a, {}, b, 'string-response');
  it('compares nested allOf members together with the wrapper', () => {
    expect(response(string, { allOf: [string] })).toBeUndefined();
    expect(response(model(string), { allOf: [{ type: 'object' }, { properties: { name: string } }] })).toBeUndefined();
    expect(
      response({ ...string, maxLength: 4 }, { allOf: [{ ...string, maxLength: 4 }, { maxLength: 5 }] }),
    ).toBeUndefined();
  });
  it('retains limits beside a union even when the other side has one type', () => {
    const limited = { anyOf: [string, integer], minLength: 5 };
    expect(response(limited, { ...string, minLength: 1 })).toBe('breaking');
    expect(response(limited, { ...string, minLength: 7 })).toBe('additive');
  });
  it('checks untyped enum and constant values against the receiving type', () => {
    expect(response(string, { const: 42 })).toBe('breaking');
    expect(response(string, { enum: ['x', 42] })).toBe('breaking');
    expect(response(string, { const: 'x' })).toBe('additive');
    expect(response({ type: 'number' }, { enum: [2, 3] })).toBe('additive');
  });
});

describe('intersecting declarations (#950)', () => {
  it('keeps the intersection of enum and const limits across all members', () => {
    const wide = { ...string, enum: ['a', 'b'] };
    for (const limit of [{ enum: ['a'] }, { const: 'a' }]) {
      for (const allOf of [
        [limit, wide],
        [wide, limit],
      ]) {
        const narrow = { type: 'string', allOf };
        expect(schemaVerdict({}, narrow, {}, wide, 'string-response')).toBe('breaking');
        expect(schemaVerdict({}, wide, {}, narrow, 'string-response')).toBe('additive');
        expect(schemaVerdict({}, narrow, {}, { const: 'a' }, 'string-response')).toBeUndefined();
      }
    }
  });
  it('terminates even when two declarations refer to the same recursive field', () => {
    const tree = (item: unknown) => ({
      components: {
        schemas: {
          Node: {
            type: 'object',
            allOf: [
              { properties: { next: ref('Node') } },
              {
                properties: {
                  next: { ...ref('Node'), description: 'link' },
                  id: item,
                },
              },
            ],
          },
        },
      },
    });
    expect(schemaVerdict(tree(string), ref('Node'), tree(string), ref('Node'), 'response')).toBeUndefined();
    expect(schemaVerdict(tree(string), ref('Node'), tree(integer), ref('Node'), 'response')).toBe('breaking');
  });
});

describe('repeated patterns on a union (#947)', () => {
  it.each(['anyOf', 'oneOf'])('keeps all assertions on each %s branch', (keyword) => {
    const union = (pattern: string) => ({
      allOf: [{ [keyword]: [string, integer] }, { pattern: '^a' }, { pattern }],
    });
    for (const side of ['request', 'reply', 'response'] as const) {
      expect(schemaVerdict({}, union('^ab'), {}, union('^ac'), side)).toBe('breaking');
      expect(schemaVerdict({}, union('^ab'), {}, union('^ab'), side)).toBeUndefined();
    }
  });
});
