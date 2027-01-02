import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Schema = Record<string, unknown>;
const doc: Schema = { openapi: '3.1.0' };
const boolean = { type: 'boolean' };
const words = { type: 'string', enum: ['false', 'true'] };
const integer = { type: 'integer' };
const string = { type: 'string' };
const list = (items: unknown, rest: Schema = {}): Schema => ({ type: 'array', items, ...rest });
const fields = (properties: Schema, rest: Schema = {}): Schema => ({ type: 'object', properties, ...rest });
const map = (values: unknown): Schema => ({ type: 'object', additionalProperties: values });

const noChange = [undefined, undefined];
const breaking = ['breaking', 'breaking'];

/** Give the verdict of a request parameter in the two directions. */
function verdicts(parameter: Schema, before: unknown, after: unknown, oldDoc = doc, newDoc = doc) {
  const [a, b] = [before, after].map((schema) => ({ ...parameter, schema }));
  return [parameterVerdict(oldDoc, a, newDoc, b, 'request'), parameterVerdict(newDoc, b, oldDoc, a, 'request')];
}

// A style writes the value at each of these positions as text.
const members: [string, (value: unknown) => Schema][] = [
  ['items', (value) => list(value)],
  ['prefixItems', (value) => ({ type: 'array', prefixItems: [value] })],
  ['items after a tuple', (value) => ({ type: 'array', prefixItems: [integer], items: value })],
  ['unevaluatedItems', (value) => ({ type: 'array', unevaluatedItems: value })],
  ['properties', (value) => fields({ tame: value })],
  ['a required property', (value) => fields({ tame: value }, { required: ['tame'] })],
  ['additionalProperties', (value) => map(value)],
  ['patternProperties', (value) => ({ type: 'object', patternProperties: { '^x-': value } })],
  ['unevaluatedProperties', (value) => ({ type: 'object', unevaluatedProperties: value })],
  ['items in an allOf member', (value) => ({ allOf: [list(value), { minItems: 1 }] })],
  ['items of a oneOf variant', (value) => ({ oneOf: [list(value), integer] })],
  ['an allOf member of items', (value) => list({ allOf: [value, { description: 'A flag' }] })],
  ['a oneOf variant of items', (value) => list({ oneOf: [value, { type: 'object' }] })],
  ['properties of a nullable object', (value) => ({ type: ['object', 'null'], properties: { tame: value } })],
];

// OpenAPI defines no text for a value at each of these positions.
const nested: [string, (value: unknown) => Schema][] = [
  ['items of items', (value) => list(list(value))],
  ['properties of items', (value) => list(fields({ tame: value }))],
  ['additionalProperties of items', (value) => list(map(value))],
  ['items of properties', (value) => fields({ tags: list(value) })],
  ['properties of properties', (value) => fields({ owner: fields({ tame: value }) })],
  ['items of additionalProperties', (value) => map(list(value))],
  ['items of a oneOf variant of items', (value) => list({ oneOf: [list(value), integer] })],
];

const parameters: [string, Schema][] = [
  ['query', { in: 'query' }],
  ['query (form, explode false)', { in: 'query', style: 'form', explode: false }],
  ['query (spaceDelimited)', { in: 'query', style: 'spaceDelimited', explode: false }],
  ['query (pipeDelimited)', { in: 'query', style: 'pipeDelimited', explode: false }],
  ['query (deepObject)', { in: 'query', style: 'deepObject', explode: true }],
  ['header', { in: 'header' }],
  ['header (explode true)', { in: 'header', explode: true }],
  ['cookie', { in: 'cookie' }],
  ['required query', { in: 'query', required: true }],
  ['path', { in: 'path', required: true }],
  ['path (label)', { in: 'path', required: true, style: 'label' }],
  ['path (matrix, explode true)', { in: 'path', required: true, style: 'matrix', explode: true }],
];

describe('items and properties of a parameter with schema (#1064)', () => {
  it.each(parameters)('compares a member of a %s parameter by its HTTP spelling', (_, parameter) => {
    for (const [, at] of members) {
      expect(verdicts(parameter, at(boolean), at(words))).toEqual(noChange);
      expect(verdicts(parameter, at(boolean), at(integer))).toEqual(breaking);
    }
  });

  it.each(members)('gives %s the verdict of a scalar parameter', (_, at) => {
    const query = { in: 'query' };
    for (const [before, after, expected] of [
      [boolean, words, noChange],
      [{ const: true }, { const: 'true' }, noChange],
      [{ type: 'integer', enum: [1, 2] }, { type: 'string', enum: ['1', '2'] }, noChange],
      [{ type: 'number', const: 0.5 }, { type: 'string', enum: ['0.5'] }, noChange],
      [{ type: 'integer', enum: [1, 2] }, { type: 'string', enum: ['1'] }, ['breaking', 'additive']],
      [boolean, string, ['additive', 'breaking']],
      [boolean, { type: 'string', enum: ['false', 'true', 'maybe'] }, ['additive', 'breaking']],
      [boolean, { type: 'string', enum: ['true'] }, ['breaking', 'additive']],
      [boolean, integer, breaking],
      [{ type: 'integer', enum: [1, 2] }, string, ['additive', 'breaking']],
      // An open number has no finite set of spellings to compare.
      [integer, string, breaking],
      [integer, { type: 'string', enum: ['1', '2'] }, breaking],
      [integer, { type: 'string', pattern: '^[0-9]+$' }, breaking],
      [{ type: 'integer', enum: [1, 2] }, { type: 'string', pattern: '^[0-9]+$' }, breaking],
    ] as const) {
      expect(verdicts(query, before, after)).toEqual(expected);
      expect(verdicts(query, at(before), at(after))).toEqual(expected);
    }
  });

  it.each(nested)('keeps the JSON types of %s', (_, at) => {
    for (const [, parameter] of parameters) {
      expect(verdicts(parameter, at(boolean), at(words))).toEqual(breaking);
      expect(verdicts(parameter, at(boolean), at(boolean))).toEqual(noChange);
    }
  });

  it('keeps JSON types for a parameter with content and for a request body', () => {
    for (const [, at] of [...members, ...nested]) {
      const [a, b] = [at(boolean), at(words)];
      expect([schemaVerdict(doc, a, doc, b, 'request'), schemaVerdict(doc, b, doc, a, 'request')]).toEqual(breaking);
      for (const location of ['query', 'header', 'cookie']) {
        const content = (schema: unknown) => ({ in: location, content: { 'application/json': { schema } } });
        expect(parameterVerdict(doc, content(a), doc, content(b), 'request')).toBe('breaking');
        expect(parameterVerdict(doc, content(b), doc, content(a), 'request')).toBe('breaking');
      }
    }
  });

  it.each(['3.0.3', '3.1.0'])('reads a reference and a nullable member (OpenAPI %s)', (openapi) => {
    const flag = { $ref: '#/components/schemas/Flag' };
    const components = (schema: unknown) => ({ openapi, components: { schemas: { Flag: schema } } });
    const nullable = (schema: { type: string; enum?: string[] }) => {
      const allowed = schema.enum && { enum: [...schema.enum, null] };
      return openapi === '3.0.3'
        ? { ...schema, nullable: true, ...allowed }
        : { ...schema, type: [schema.type, 'null'], ...allowed };
    };
    for (const [, parameter] of parameters) {
      for (const at of [list, (value: unknown) => fields({ tame: value }), map]) {
        expect(verdicts(parameter, at(flag), at(flag), components(boolean), components(words))).toEqual(noChange);
        expect(verdicts(parameter, at(flag), at(flag), components(boolean), components(integer))).toEqual(breaking);
        const [a, b] = [at(nullable(boolean)), at(nullable(words))];
        expect(verdicts(parameter, a, b, { openapi }, { openapi })).toEqual(noChange);
      }
    }
  });

  it('gives no text to a null item or to a null property value', () => {
    const nullable = { type: ['boolean', 'null'] };
    const empty = { type: 'string', enum: ['false', 'true', ''] };
    const optional = { type: ['string', 'null'] };
    for (const location of ['query', 'header', 'cookie', 'path']) {
      const parameter = { in: location, required: location === 'path' };
      // The style examples give the empty text to a null parameter value only.
      expect(verdicts(parameter, nullable, empty)).toEqual(noChange);
      expect(verdicts(parameter, optional, string)).toEqual(noChange);
      for (const at of [list, (value: unknown) => fields({ tame: value }), map]) {
        expect(verdicts(parameter, at(nullable), at(empty))).toEqual(breaking);
        expect(verdicts(parameter, at(optional), at(string))).toEqual(['breaking', 'additive']);
      }
    }
  });

  it('compares one component at a level with a text and at a level without one', () => {
    const node = { $ref: '#/components/schemas/Node' };
    const components = (leaf: unknown, nodes: unknown = list(node)) => ({
      ...doc,
      components: { schemas: { Node: { anyOf: [leaf, nodes] } } },
    });
    const query = { in: 'query' };
    // The component is the parameter value, then an item, then an item of an item.
    expect(verdicts(query, node, node, components(boolean), components(words))).toEqual(breaking);
    expect(verdicts(query, node, node, components(boolean), components(boolean))).toEqual(noChange);
    // Without the cycle, each use of the leaf has a text.
    expect(verdicts(query, node, node, components(boolean, list(boolean)), components(words, list(words)))).toEqual(
      noChange,
    );
    const tree = (leaf: unknown) => ({
      ...doc,
      components: { schemas: { Node: fields({ tame: leaf, child: node }) } },
    });
    expect(verdicts(query, node, node, tree(boolean), tree(words))).toEqual(breaking);
    expect(verdicts(query, fields({ tame: boolean }), fields({ tame: words }), tree(boolean), tree(words))).toEqual(
      noChange,
    );
  });

  it('reads two variants with the same text as one value', () => {
    const variant = (kind: unknown) => fields({ kind: { const: kind } }, { required: ['kind'] });
    const [before, after] = [variant(1), { oneOf: [variant(1), variant('1')] }];
    // `?kind=1` matches the two variants, so oneOf rejects it.
    expect(parameterVerdict(doc, { in: 'query', schema: before }, doc, { in: 'query', schema: after }, 'request')).toBe(
      'breaking',
    );
    expect(schemaVerdict(doc, before, doc, after, 'request')).toBe('additive');
    // `?filter=1` matches the two constants in the same way.
    const only = (value: unknown) => ({ type: 'array', const: value });
    const [one, two] = [only([1]), { oneOf: [only([1]), only(['1'])] }];
    expect(parameterVerdict(doc, { in: 'query', schema: one }, doc, { in: 'query', schema: two }, 'request')).toBe(
      'breaking',
    );
    expect(schemaVerdict(doc, one, doc, two, 'request')).toBe('additive');
  });

  it.each(['anyOf', 'oneOf'])('keeps a nested %s as one member where the values are text (#1062)', (keyword) => {
    const nestedUnion = { [keyword]: [{ [keyword]: [string, integer] }, boolean] };
    const flat = { [keyword]: [string, integer, boolean] };
    const query = { in: 'query' };
    // The text `1` is a string and an integer in a URL. The comparison of a
    // union is not exact there, so the member stays, as for the parameter value.
    const kept = keyword === 'anyOf' ? ['breaking', 'additive'] : breaking;
    expect(verdicts(query, nestedUnion, flat)).toEqual(kept);
    for (const at of [list, (value: unknown) => fields({ tame: value }), map]) {
      expect(verdicts(query, at(nestedUnion), at(flat))).toEqual(kept);
    }
    // A value below an item or a property value has JSON types, as in a body.
    for (const [, at] of nested) expect(verdicts(query, at(nestedUnion), at(flat))).toEqual(noChange);
    expect([
      schemaVerdict(doc, list(nestedUnion), doc, list(flat), 'request'),
      schemaVerdict(doc, list(flat), doc, list(nestedUnion), 'request'),
    ]).toEqual(noChange);
  });

  it('applies the rule to a response header and to a webhook parameter', () => {
    const header = (schema: unknown) => ({ schema });
    for (const [, at] of members) {
      for (const side of ['response', 'reply', 'payload'] as const) {
        expect(parameterVerdict(doc, header(at(boolean)), doc, header(at(words)), side)).toBeUndefined();
        expect(parameterVerdict(doc, header(at(words)), doc, header(at(boolean)), side)).toBeUndefined();
        expect(parameterVerdict(doc, header(at(boolean)), doc, header(at(integer)), side)).toBe('breaking');
      }
      // `formEncodingChanges` reads a header of a multipart part in this mode.
      expect(schemaVerdict(doc, at(boolean), doc, at(words), 'request', true)).toBeUndefined();
      expect(schemaVerdict(doc, at(words), doc, at(boolean), 'request', true)).toBeUndefined();
    }
  });
});

describe('structured values of a parameter with schema (#1064, #1036)', () => {
  const optional = ['query', 'header', 'cookie'].map((location) => ({ in: location }));
  const preset = (value: unknown, rest: Schema = {}) => ({ ...rest, default: value });

  it.each([
    [[1], ['1']],
    [
      [false, 1.5],
      ['false', '1.5'],
    ],
    [{ age: 1 }, { age: '1' }],
    [
      { tame: true, age: 1 },
      { age: '1', tame: 'true' },
    ],
  ])('compares the default %j by the spelling of its members', (before, after) => {
    for (const parameter of optional) {
      for (const style of [undefined, 'form', 'pipeDelimited', 'spaceDelimited', 'deepObject']) {
        const styled = { ...parameter, ...(style && parameter.in === 'query' ? { style } : {}) };
        expect(verdicts(styled, preset(before), preset(after))).toEqual(noChange);
      }
    }
    const content = (schema: unknown) => ({ in: 'query', content: { 'application/json': { schema } } });
    expect(parameterVerdict(doc, content(preset(before)), doc, content(preset(after)), 'request')).toBe('breaking');
    const body = (value: unknown) => fields({ filter: preset(value) });
    expect(schemaVerdict(doc, body(before), doc, body(after), 'request')).toBe('breaking');
  });

  it.each([
    [[1], ['2']],
    [[1], [1, 1]],
    [{ age: 1 }, { age: '2' }],
    [{ age: 1 }, { years: 1 }],
    // OpenAPI defines no text for a value below an item or a property value.
    [[[1]], [['1']]],
    [{ owner: { age: 1 } }, { owner: { age: '1' } }],
    [[{ age: 1 }], [{ age: '1' }]],
    // No style gives a text to a null item or to a null property value.
    [[null], ['']],
    [{ age: null }, { age: '' }],
    [[null], ['null']],
  ])('keeps a change of the default %j to %j', (before, after) => {
    for (const parameter of optional) expect(verdicts(parameter, preset(before), preset(after))).toEqual(breaking);
  });

  it('compares the default of a property by its spelling, and no deeper', () => {
    const age = (value: unknown) => fields({ age: preset(value, integer) });
    const tags = (value: unknown) => fields({ tags: preset(value, { type: 'array' }) });
    for (const parameter of optional) {
      expect(verdicts(parameter, age(1), age('1'))).toEqual(noChange);
      expect(verdicts(parameter, age(1), age('2'))).toEqual(breaking);
      expect(verdicts(parameter, age(null), age(''))).toEqual(breaking);
      expect(verdicts(parameter, tags([1]), tags(['1']))).toEqual(breaking);
      // A rewrite of the type changes the default of a property too.
      const flag = (schema: Schema, value: unknown) => fields({ tame: preset(value, schema) });
      expect(verdicts(parameter, flag(boolean, false), flag(words, 'false'))).toEqual(noChange);
      expect(verdicts(parameter, flag(boolean, false), flag(words, 'true'))).toEqual(breaking);
    }
    expect(schemaVerdict(doc, age(1), doc, age('1'), 'request')).toBe('breaking');
  });

  it('compares a structured enum or const by the spelling of its members', () => {
    const query = { in: 'query' };
    for (const key of ['enum', 'const']) {
      const allowed = (value: unknown) => ({ type: 'array', [key]: key === 'enum' ? [value] : value });
      expect(verdicts(query, allowed([true, 1]), allowed(['true', '1']))).toEqual(noChange);
      expect(verdicts(query, allowed([true, 1]), allowed(['true', '2']))).toEqual(breaking);
      expect(verdicts(query, allowed([[1]]), allowed([['1']]))).toEqual(breaking);
      expect(verdicts(query, allowed([null]), allowed(['']))).toEqual(breaking);
      expect(schemaVerdict(doc, allowed([true, 1]), doc, allowed(['true', '1']), 'request')).toBe('breaking');
      const shape = (value: unknown) => ({ type: 'object', [key]: key === 'enum' ? [value] : value });
      expect(verdicts(query, shape({ tame: true }), shape({ tame: 'true' }))).toEqual(noChange);
      expect(verdicts(query, list(allowed([1])), list(allowed(['1'])))).toEqual(breaking);
    }
  });
});

describe('a rule that reads JSON values beside a parameter member (#1064)', () => {
  const query = { in: 'query' };
  const flag = { const: true };
  const tame = (value: unknown, rest: Schema = {}) => fields({ tame: value }, rest);
  // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema.
  const when = (test: unknown, rule: unknown): Schema => ({ if: test, then: rule });

  it.each([
    ['contains', { contains: flag }],
    ['not', { not: { contains: flag } }],
    ['if', when({ minItems: 2 }, { contains: flag })],
    ['a const that is an array', { const: [true] }],
    ['an enum of arrays', { enum: [[true], [false]] }],
    ['contains in an allOf member', { allOf: [{ contains: flag }] }],
    ['two contains rules', { allOf: [{ contains: flag }, { contains: { const: false } }] }],
  ])('keeps the JSON types of the items beside %s', (_, rule) => {
    // The rule matches the boolean `true`, and not the string 'true'.
    expect(verdicts(query, list(boolean, rule), list(words, rule))).toEqual(breaking);
    expect(verdicts(query, list(boolean, rule), list(boolean, structuredClone(rule)))).toEqual(noChange);
    const union = (items: unknown) => ({ anyOf: [list(items)], ...rule });
    expect(verdicts(query, union(boolean), union(words))).toEqual(breaking);
  });

  it.each([
    ['not', { not: tame(flag, { required: ['tame'] }) }],
    ['if', when(tame(flag, { required: ['tame'] }), { required: ['name'] })],
    ['dependentSchemas', { dependentSchemas: { tame: { required: ['name'] } } }],
    ['a const that is an object', { const: { tame: true } }],
  ])('keeps the JSON types of the properties beside %s', (_, rule) => {
    for (const parameter of [query, { in: 'query', style: 'deepObject', explode: true }, { in: 'header' }]) {
      expect(verdicts(parameter, tame(boolean, rule), tame(words, rule))).toEqual(breaking);
      expect(verdicts(parameter, tame(boolean, rule), tame(boolean, structuredClone(rule)))).toEqual(noChange);
    }
  });

  it('reads the members as text beside a rule that does not read their values', () => {
    for (const rule of [{ minItems: 1 }, { maxItems: 3 }, { uniqueItems: true }]) {
      expect(verdicts(query, list(boolean, rule), list(words, rule))).toEqual(noChange);
    }
    for (const rule of [
      { required: ['tame'] },
      { minProperties: 1 },
      { propertyNames: { maxLength: 9 } },
      { dependentRequired: { tame: ['name'] } },
    ]) {
      expect(verdicts(query, tame(boolean, rule), tame(words, rule))).toEqual(noChange);
    }
  });

  it('keeps the JSON types of a member that has its own if, or a not with no finite answer', () => {
    const conditional = when(flag, false);
    const odd = { not: { multipleOf: 2 } };
    const [ones, digits] = [
      { type: 'integer', enum: [1, 2] },
      { type: 'string', enum: ['1', '2'] },
    ];
    for (const at of [list, (value: unknown) => tame(value), map]) {
      expect(verdicts(query, at({ ...boolean, ...conditional }), at({ ...words, ...conditional }))).toEqual(breaking);
      expect(verdicts(query, at({ ...ones, ...odd }), at({ ...digits, ...odd }))).toEqual(breaking);
      expect(verdicts(query, at({ ...boolean, ...conditional }), at({ ...boolean, ...conditional }))).toEqual(noChange);
      const twice = (value: Schema) => at({ allOf: [{ ...value, not: flag }, { not: { type: 'null' } }] });
      expect(verdicts(query, twice(boolean), twice(words))).toEqual(breaking);
      // The comparison applies a `not` that has a constant to the JSON values, then it reads the text.
      expect(verdicts(query, at({ ...boolean, not: flag }), at({ ...words, not: flag }))).toEqual([
        'additive',
        'breaking',
      ]);
    }
  });
});

describe('two values with one text in a parameter member (#1064)', () => {
  const unique = (items: unknown, rest: Schema = {}): Schema => ({ type: 'array', uniqueItems: true, items, ...rest });
  const both = { enum: [1, '1'] };
  const narrower = ['breaking', 'additive'];
  const wider = ['additive', 'breaking'];
  const senders = [{ in: 'query' }, { in: 'query', style: 'form', explode: false }, { in: 'header' }];
  /** Give the verdict of a value that the API sends, in the two directions. */
  const sent = (before: unknown, after: unknown, version: Schema) =>
    (['response', 'payload'] as const).flatMap((side) => [
      parameterVerdict(version, { schema: before }, version, { schema: after }, side),
      parameterVerdict(version, { schema: after }, version, { schema: before }, side),
    ]);

  describe.each(['3.0.3', '3.1.0'])('uniqueItems (OpenAPI %s)', (openapi) => {
    const version = { openapi };

    it.each([
      ['an integer and its text', both, { enum: ['1'] }],
      ['a boolean and its text', { enum: [true, 'true'] }, { enum: ['true'] }],
      ['an integer that stays', both, { enum: [1] }],
      ['two union members', { anyOf: [{ enum: [1] }, { enum: ['1'] }] }, { enum: ['1'] }],
    ])('keeps the JSON types of the items for %s', (_, before, after) => {
      // The old schema accepts `[1, "1"]`, which is `1,1` on the wire. The
      // new schema refuses two equal items.
      for (const parameter of senders) {
        expect(verdicts(parameter, unique(before), unique(after), version, version)).toEqual(narrower);
        const member = { allOf: [{ uniqueItems: true }] };
        expect(verdicts(parameter, list(before, member), list(after, member), version, version)).toEqual(narrower);
      }
      // A response header and a webhook parameter have the API as the sender.
      expect(sent(unique(before), unique(after), version)).toEqual([...wider, ...wider]);
      const code = { $ref: '#/components/schemas/Code' };
      const components = (schema: unknown) => ({ openapi, components: { schemas: { Code: schema } } });
      expect(verdicts({ in: 'query' }, unique(code), unique(code), components(before), components(after))).toEqual(
        narrower,
      );
    });

    it('keeps the text comparison when the sender has one text for each value', () => {
      for (const parameter of senders) {
        const digits = [
          { type: 'integer', enum: [1, 2] },
          { type: 'string', enum: ['1', '2'] },
        ];
        expect(verdicts(parameter, unique(digits[0]), unique(digits[1]), version, version)).toEqual(noChange);
        expect(verdicts(parameter, unique(boolean), unique(words), version, version)).toEqual(noChange);
        // A receiver that holds a value and its text accepts each text one time.
        const mixed = { anyOf: [string, integer] };
        expect(verdicts(parameter, unique(boolean), unique(mixed), version, version)).toEqual(wider);
        // Without `uniqueItems`, the two values are one text.
        expect(verdicts(parameter, list(both), list({ enum: ['1'] }), version, version)).toEqual(noChange);
        expect(verdicts(parameter, unique(both), list({ enum: ['1'] }), version, version)).toEqual(wider);
        expect(verdicts(parameter, list(both), unique(both), version, version)).toEqual(narrower);
      }
    });

    it('keeps JSON types for a parameter with content and for a request body', () => {
      const [before, after] = [unique(both), unique({ enum: ['1'] })];
      const content = (schema: unknown) => ({ in: 'query', content: { 'application/json': { schema } } });
      expect([
        parameterVerdict(version, content(before), version, content(after), 'request'),
        parameterVerdict(version, content(after), version, content(before), 'request'),
        schemaVerdict(version, before, version, after, 'request'),
        schemaVerdict(version, after, version, before, 'request'),
      ]).toEqual([...narrower, ...narrower]);
    });
  });

  it('reads the positions of a tuple together', () => {
    const tuple = (...prefixItems: unknown[]): Schema => ({
      type: 'array',
      uniqueItems: true,
      prefixItems,
      items: false,
    });
    for (const parameter of senders) {
      // The first position holds `1` and the second position holds `"1"`.
      const [one, text] = [{ const: 1 }, { const: '1' }];
      expect(verdicts(parameter, tuple(one, both), tuple(one, one))).toEqual(narrower);
      expect(verdicts(parameter, tuple(one, text), tuple(text, text))).toEqual(narrower);
      expect(verdicts(parameter, tuple(one, { const: 2 }), tuple(text, { const: '2' }))).toEqual(noChange);
      // The two values with one text are in one position, so one array holds one of them.
      expect(verdicts(parameter, tuple(both, { const: 2 }), tuple(text, { const: 2 }))).toEqual(noChange);
      expect(verdicts(parameter, tuple(both), tuple(text))).toEqual(noChange);
    }
  });

  it('reads an array with one item as an array with no second value', () => {
    for (const parameter of senders) {
      const one = { maxItems: 1 };
      expect(verdicts(parameter, unique(both, one), unique({ enum: ['1'] }, one))).toEqual(noChange);
      expect(verdicts(parameter, unique(both, one), unique({ enum: [1] }, one))).toEqual(noChange);
      // Two items can be `1` and `"1"`.
      const two = { maxItems: 2 };
      expect(verdicts(parameter, unique(both, two), unique({ enum: ['1'] }, two))).toEqual(narrower);
      // One item of the tuple and one item after it.
      const after = (items: unknown) => ({ ...unique(items, two), prefixItems: [{ const: 1 }] });
      expect(verdicts(parameter, after(both), after({ enum: [1] }))).toEqual(narrower);
    }
  });

  it('gives the verdict of main where the sender has a value and its text', () => {
    const tuple = (...prefixItems: unknown[]): Schema => ({
      type: 'array',
      uniqueItems: true,
      prefixItems,
      items: false,
    });
    const query = { in: 'query' };
    // The verdict of main; the texts would permit additive. The JSON
    // comparison does not test the string `"1"` against `maxLength`.
    const short = { type: ['integer', 'string'], maxLength: 1 };
    expect(verdicts(query, unique(both), unique(short))).toEqual(breaking);
    // The verdict of main; the texts would permit additive. The new schema
    // accepts `[1, "1"]`, but the JSON comparison reads each position alone.
    expect(verdicts(query, tuple(both, both), tuple(both, string))).toEqual(breaking);
  });

  it('reads a type list with boolean as the texts true and false beside the other types', () => {
    const flags = { type: ['boolean', 'integer'] };
    const open = { type: ['string', 'integer'] };
    const tame = (value: unknown) => fields({ tame: value });
    for (const parameter of senders) {
      for (const at of [list, tame, map]) {
        const pair = (before: unknown, after: unknown) => verdicts(parameter, at(before), at(after));
        // The text `abc` is in the new list only.
        expect(pair(flags, open)).toEqual(wider);
        expect(pair(flags, { anyOf: [string, integer] })).toEqual(wider);
        expect(pair({ type: ['boolean', 'integer', 'null'] }, { type: ['string', 'integer', 'null'] })).toEqual(wider);
        expect(pair(flags, { type: ['boolean', 'number'] })).toEqual(wider);
        // The list is the same as its `anyOf` spelling.
        expect(pair(flags, { anyOf: [boolean, integer] })).toEqual(noChange);
        expect(pair(flags, { anyOf: [words, integer] })).toEqual(noChange);
        expect(pair(boolean, flags)).toEqual(wider);
        expect(pair(integer, flags)).toEqual(wider);
        expect(pair({ ...flags, minimum: 2 }, flags)).toEqual(wider);
        // A string rule does not apply to a boolean or to an integer.
        expect(pair(flags, { ...flags, maxLength: 1 })).toEqual(noChange);
        // `true` and `false` are strings too.
        expect(pair({ type: ['boolean', 'string'] }, string)).toEqual(noChange);
        // Each text of a finite sender needs one type of the list.
        expect(pair({ enum: [true, 1] }, flags)).toEqual(wider);
        expect(pair({ enum: [1, '1'] }, flags)).toEqual(wider);
        expect(pair({ type: 'string', enum: ['true'] }, flags)).toEqual(wider);
        expect(pair({ type: 'string', enum: ['abc'] }, flags)).toEqual(breaking);
      }
    }
    // A response header and a webhook parameter have the API as the sender.
    expect(sent(list(flags), list(open), doc)).toEqual([...narrower, ...narrower]);
    expect(sent(tame(flags), tame(open), doc)).toEqual([...narrower, ...narrower]);
    const flag = { $ref: '#/components/schemas/Flag' };
    const components = (schema: unknown) => ({ ...doc, components: { schemas: { Flag: schema } } });
    expect(verdicts({ in: 'query' }, list(flag), list(flag), components(flags), components(open))).toEqual(wider);
    // A parameter with content and a request body keep their JSON types.
    const content = (schema: unknown) => ({ in: 'query', content: { 'application/json': { schema } } });
    expect(parameterVerdict(doc, content(list(flags)), doc, content(list(open)), 'request')).toBe('breaking');
    expect(schemaVerdict(doc, list(flags), doc, list(open), 'request')).toBe('breaking');
  });
});

describe('a type list with number beside integer in a parameter member (#1064)', () => {
  const senders = [{ in: 'query' }, { in: 'query', style: 'pipeDelimited', explode: false }, { in: 'header' }];
  const wide = { type: ['boolean', 'number', 'integer'] };
  const narrow = { type: ['boolean', 'number'] };
  const tame = (value: unknown) => fields({ tame: value });

  it('ends, and reads number as a type that includes integer', () => {
    // The `number` part of a list with `number` and `integer` is that list
    // again. The comparison must not divide such a list with no end.
    for (const parameter of senders) {
      for (const at of [list, tame, map]) {
        const pair = (before: unknown, after: unknown) => verdicts(parameter, at(before), at(after));
        expect(pair(wide, narrow)).toEqual(noChange);
        expect(pair({ ...wide, type: [...wide.type, 'null'] }, { ...narrow, type: [...narrow.type, 'null'] })).toEqual(
          noChange,
        );
        expect(pair({ type: ['number', 'integer'] }, wide)).toEqual(['additive', 'breaking']);
        expect(pair({ type: ['number', 'integer'] }, narrow)).toEqual(['additive', 'breaking']);
        expect(pair({ type: ['boolean', 'integer'] }, wide)).toEqual(['additive', 'breaking']);
        expect(pair(wide, { type: ['boolean', 'number', 'integer', 'string'] })).toEqual(['additive', 'breaking']);
      }
    }
    // A response header and a webhook parameter have the API as the sender.
    for (const side of ['response', 'payload'] as const) {
      expect(parameterVerdict(doc, { schema: list(wide) }, doc, { schema: list(narrow) }, side)).toBeUndefined();
      expect(parameterVerdict(doc, { schema: tame(narrow) }, doc, { schema: tame(wide) }, side)).toBeUndefined();
    }
  });
});

describe('an enum or a const of the array or of the object itself (#1064)', () => {
  const senders = [{ in: 'query' }, { in: 'query', style: 'form', explode: false }, { in: 'header' }];
  const narrower = ['breaking', 'additive'];
  const wider = ['additive', 'breaking'];

  describe.each(['enum', 'const'])('a value of %s beside uniqueItems', (key) => {
    // An `enum` holds one more array, which stays a value in each case.
    const only = (value: unknown[], rest: Schema = {}): Schema => ({
      type: 'array',
      uniqueItems: true,
      [key]: key === 'enum' ? [value, [2]] : value,
      ...rest,
    });

    it('drops an array with two equal items on each side', () => {
      for (const parameter of senders) {
        // `[1, "1"]` is the text `1,1`. `["1", "1"]` has the same text, but it is no value.
        expect(verdicts(parameter, only([1, '1']), only(['1', '1']))).toEqual(narrower);
        expect(verdicts(parameter, only([true, 'true']), only(['true', 'true']))).toEqual(narrower);
        expect(verdicts(parameter, only(['1', 1]), only([1, 1]))).toEqual(narrower);
        // The two arrays are values, and they have one text.
        expect(verdicts(parameter, only([1, '1']), only(['1', 1]))).toEqual(noChange);
        expect(verdicts(parameter, only([1, 2]), only(['1', '2']))).toEqual(noChange);
        // No array of the two is a value.
        expect(verdicts(parameter, only(['1', '1']), only([1, 1]))).toEqual(noChange);
      }
      // A response header and a webhook parameter have the API as the sender.
      for (const side of ['response', 'payload'] as const) {
        const [before, after] = [{ schema: only([1, '1']) }, { schema: only(['1', '1']) }];
        expect(parameterVerdict(doc, before, doc, after, side)).toBe('additive');
        expect(parameterVerdict(doc, after, doc, before, side)).toBe('breaking');
      }
    });

    it('drops an array that is too long or too short', () => {
      for (const parameter of senders) {
        const one = { maxItems: 1 };
        expect(verdicts(parameter, only(['1', '1'], one), only([1, '1'], one))).toEqual(noChange);
        expect(verdicts(parameter, only([1, '1'], one), only([3, 4], one))).toEqual(noChange);
        const two = { minItems: 2 };
        expect(verdicts(parameter, only([1, '1'], two), only(['1', '1'], two))).toEqual(narrower);
        expect(verdicts(parameter, only([1], two), only(['3'], two))).toEqual(noChange);
      }
    });

    it('keeps JSON types for a parameter with content and for a request body', () => {
      const [before, after] = [only([1, '1']), only(['1', 1])];
      const content = (schema: unknown) => ({ in: 'query', content: { 'application/json': { schema } } });
      expect(parameterVerdict(doc, content(before), doc, content(after), 'request')).toBe('breaking');
      expect(schemaVerdict(doc, before, doc, after, 'request')).toBe('breaking');
    });
  });

  it.each(['3.0.3', '3.1.0'])('reads uniqueItems beside an enum of arrays (OpenAPI %s)', (openapi) => {
    const version = { openapi };
    const listed = (...values: unknown[]) => ({ type: 'array', uniqueItems: true, enum: values });
    const [before, after] = [listed([1, '1'], [2]), listed(['1', '1'], [2])];
    expect(verdicts({ in: 'query' }, before, after, version, version)).toEqual(narrower);
    expect(verdicts({ in: 'header' }, before, after, version, version)).toEqual(narrower);
    // The rule on the new side only: `["1", "1"]` is a value of the old schema.
    const free = { type: 'array', enum: [['1', '1'], [2]] };
    expect(verdicts({ in: 'query' }, free, after, version, version)).toEqual(narrower);
  });

  it('keeps the JSON types of the values beside a rule for the members', () => {
    const query = { in: 'query' };
    // The verdict of main; the texts would permit additive. `[1, "1"]` is
    // no value of the old schema, because `1` is not a string.
    const words = (...values: unknown[]) => ({ type: 'array', items: string, enum: values });
    expect(verdicts(query, words([1, '1'], ['2']), words(['1', '1'], ['2']))).toEqual(breaking);
    // The verdict of main; the texts would permit additive.
    const named = (value: unknown) => ({ type: 'object', properties: { tame: string }, enum: [value] });
    expect(verdicts(query, named({ tame: 1 }), named({ tame: '1' }))).toEqual(breaking);
    for (const rule of [
      { prefixItems: [integer] },
      { contains: { const: 1 } },
      { not: { contains: { const: '1' } } },
      { unevaluatedItems: integer },
    ]) {
      const listed = (...values: unknown[]) => ({ type: 'array', enum: values, ...rule });
      expect(verdicts(query, listed([1, 1]), listed(['1', 1]))).not.toEqual(noChange);
      expect(verdicts(query, listed([1, 1]), listed([1, 1]))).toEqual(noChange);
    }
    // No rule reads the members: the values compare by their text.
    const free = (...values: unknown[]) => ({ type: 'array', enum: values });
    expect(verdicts(query, free([1, '1'], [2]), free(['1', '1'], ['2']))).toEqual(noChange);
    expect(verdicts(query, free([1, '1']), free(['1', '1'], [2]))).toEqual(wider);
  });
});

describe('located entries of a parameter member (#1064)', () => {
  type Parameter = Schema & { name: string; in: string };
  const filter = (schema: unknown, rest: Schema = {}): Parameter => ({ name: 'filter', in: 'query', schema, ...rest });

  async function load(parameter: Parameter, openapi: string, webhook = false) {
    const operation = { operationId: 'listPets', parameters: [parameter], responses: { 204: { description: 'OK' } } };
    const document = {
      openapi,
      info: { title: 'Pets', version: '1' },
      ...(webhook
        ? { paths: {}, webhooks: { petListed: { post: operation } } }
        : { paths: { '/pets': { get: operation } } }),
    };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
      transformSpec: () => document,
    });
    return { doc: document, spec };
  }

  const fixtures: [string, Parameter, Parameter][] = [
    ['array items', filter(list(boolean)), filter(list(words))],
    ['object properties (form)', filter(fields({ tame: boolean })), filter(fields({ tame: words }))],
    [
      'object properties (deepObject)',
      filter(fields({ tame: boolean }), { style: 'deepObject', explode: true }),
      filter(fields({ tame: words }), { style: 'deepObject', explode: true }),
    ],
    ['header items', filter(list(boolean), { in: 'header' }), filter(list(words), { in: 'header' })],
    ['cookie items', filter(list(boolean), { in: 'cookie' }), filter(list(words), { in: 'cookie' })],
    ['scalar', filter(boolean), filter(words)],
  ];

  describe.each(['3.0.3', '3.1.0'])('OpenAPI %s', (openapi) => {
    it.each(fixtures)('reports no change for %s', async (_, before, after) => {
      const [old, next] = [await load(before, openapi), await load(after, openapi)];
      for (const detailed of [false, true]) {
        expect(diffWire(old, next, detailed).changes).toEqual([]);
        expect(diffWire(next, old, detailed).changes).toEqual([]);
      }
    });

    it('lists only the real edit beside a rewrite of the items', async () => {
      const root = '/paths/~1pets/get/parameters/0/schema';
      const old = await load(filter(list(boolean)), openapi);
      const next = await load(filter(list(words, { maxItems: 2 })), openapi);
      const located = (changes: ReturnType<typeof diffWire>['changes']) =>
        changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);
      expect(located(diffWire(old, next, true).changes)).toEqual([
        ['breaking', 'maxItems', undefined, root + '/maxItems'],
      ]);
      expect(located(diffWire(next, old, true).changes)).toEqual([
        ['additive', 'maxItems', root + '/maxItems', undefined],
      ]);
      const retyped = await load(filter(list(integer)), openapi);
      expect(located(diffWire(old, retyped, true).changes)).toEqual([
        ['breaking', 'type', root + '/items/type', root + '/items/type'],
      ]);
    });
  });

  it('locates the edit of items beside uniqueItems and of a type list', async () => {
    const root = '/paths/~1pets/get/parameters/0/schema';
    const located = (changes: ReturnType<typeof diffWire>['changes']) =>
      changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);
    const unique = (items: unknown) => ({ type: 'array', uniqueItems: true, items });
    for (const location of ['query', 'header']) {
      const old = await load(filter(unique({ enum: [1, '1'] }), { in: location }), '3.1.0');
      const next = await load(filter(unique({ enum: ['1'] }), { in: location }), '3.1.0');
      const values = root + '/items/enum';
      expect(located(diffWire(old, next, true).changes)).toEqual([['breaking', 'enum', values, values]]);
      expect(located(diffWire(next, old, true).changes)).toEqual([['additive', 'enum', values, values]]);
      const listed = (value: unknown) => ({ type: 'array', uniqueItems: true, enum: [value, [2]] });
      const pairs = await load(filter(listed([1, '1']), { in: location }), '3.1.0');
      const equal = await load(filter(listed(['1', '1']), { in: location }), '3.1.0');
      const list_ = root + '/enum';
      expect(located(diffWire(pairs, equal, true).changes)).toEqual([['breaking', 'enum', list_, list_]]);
      expect(located(diffWire(equal, pairs, true).changes)).toEqual([['additive', 'enum', list_, list_]]);
      const flags = await load(filter(list({ type: ['boolean', 'integer'] }), { in: location }), '3.1.0');
      const open = await load(filter(list({ type: ['string', 'integer'] }), { in: location }), '3.1.0');
      const type = root + '/items/type';
      expect(located(diffWire(flags, open, true).changes)).toEqual([['additive', 'type', type, type]]);
      expect(located(diffWire(open, flags, true).changes)).toEqual([['breaking', 'type', type, type]]);
    }
  });

  it('reports no change for a type list with number beside integer', async () => {
    const wide = { type: ['boolean', 'number', 'integer'] };
    const narrow = { type: ['boolean', 'number'] };
    for (const at of [list, (value: unknown) => fields({ tame: value })]) {
      const [old, next] = [await load(filter(at(wide)), '3.1.0'), await load(filter(at(narrow)), '3.1.0')];
      expect(diffWire(old, next, true).changes).toEqual([]);
      expect(diffWire(next, old, true).changes).toEqual([]);
    }
  });

  it('reports no change for a webhook parameter', async () => {
    for (const [, before, after] of fixtures) {
      const [old, next] = [await load(before, '3.1.0', true), await load(after, '3.1.0', true)];
      expect(diffWire(old, next, true).changes).toEqual([]);
      expect(diffWire(next, old, true).changes).toEqual([]);
    }
  });
});
