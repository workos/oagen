import { describe, expect, it } from 'vitest';
import { schemaVerdict } from '../../src/differ/wire-schema.js';

const string = { type: 'string' };
const integer = { type: 'integer' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const model = (schema: unknown) => ({ type: 'object', properties: { name: schema } });
const before = { components: { schemas: { Pet: model(string) } } };
const after = { components: { schemas: { Animal: model(string) } } };

describe('wire schema comparison', () => {
  it('keeps a response default additive while a request may rely on it', () => {
    const withDefault = model({ ...string, default: 'Rex' });
    expect(schemaVerdict({}, model(string), {}, withDefault, 'string-response')).toBe('additive');
    expect(schemaVerdict({}, withDefault, {}, model(string), 'response')).toBe('additive');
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
