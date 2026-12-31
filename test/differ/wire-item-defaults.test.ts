import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Schema = Record<string, unknown>;
const doc = { openapi: '3.1.0' };
const integer = { type: 'integer' };
const size = (value?: string): Schema => ({ type: 'string', ...(value && { default: value }) });
const list = (items: unknown, rest: Schema = {}): Schema => ({ type: 'array', items, ...rest });
const map = (values: unknown): Schema => ({ type: 'object', additionalProperties: values });
const fields = (properties: Schema, required: string[] = []): Schema => ({ type: 'object', required, properties });
const tuple = (prefixItems: unknown[], rest: Schema = {}): Schema => ({ type: 'array', prefixItems, ...rest });

/** Give the verdict of a request in the two directions. */
function request(before: unknown, after: unknown, oldDoc: Schema = doc, newDoc: Schema = doc) {
  return [
    schemaVerdict(oldDoc, before, newDoc, after, 'request'),
    schemaVerdict(newDoc, after, oldDoc, before, 'request'),
  ];
}
const noChange = [undefined, undefined];
const breaking = ['breaking', 'breaking'];

// A caller cannot omit the value at each of these positions.
const positions: [string, (value: Schema) => Schema][] = [
  ['items', (value) => list(value)],
  ['additionalProperties', (value) => map(value)],
  ['patternProperties', (value) => ({ type: 'object', patternProperties: { '^x-': value } })],
  ['patternProperties of a closed object', (value) => ({ ...map(false), patternProperties: { '^x-': value } })],
  ['unevaluatedItems', (value) => ({ type: 'array', unevaluatedItems: value })],
  ['unevaluatedItems after a tuple', (value) => tuple([integer], { unevaluatedItems: value })],
  ['items after a tuple', (value) => tuple([integer], { items: value })],
  ['unevaluatedProperties', (value) => ({ type: 'object', unevaluatedProperties: value })],
  [
    'unevaluatedProperties beside properties',
    (value) => ({ ...fields({ id: integer }), unevaluatedProperties: value }),
  ],
  [
    'unevaluatedProperties beside allOf',
    (value) => ({ allOf: [fields({ id: integer })], unevaluatedProperties: value }),
  ],
  ['a tuple slot that minItems requires', (value) => tuple([value], { minItems: 1 })],
  ['items of items', (value) => list(list(value))],
  ['additionalProperties of items', (value) => list(map(value))],
  ['items of additionalProperties', (value) => map(list(value))],
  ['items in an allOf member', (value) => ({ allOf: [list(value), { minItems: 1 }] })],
  ['an allOf member of items', (value) => list({ allOf: [value, { minLength: 1 }] })],
  ['items of a oneOf variant', (value) => ({ oneOf: [list(value), integer] })],
  ['items of a nullable array', (value) => ({ type: ['array', 'null'], items: value })],
];

describe('defaults of request array items and map values (#1066)', () => {
  it.each(positions)('reports no change for a default on %s', (_, at) => {
    for (const [before, after] of [
      [size('small'), size('large')],
      [size(), size('large')],
      [{ oneOf: [size('small'), integer] }, { oneOf: [size('large'), integer] }],
      [{ anyOf: [size('small'), integer] }, { anyOf: [size('large'), integer] }],
    ]) {
      const [a, b] = [at(before), at(after)];
      expect(request(a, b)).toEqual(noChange);
      expect(request(fields({ tags: a }, ['tags']), fields({ tags: b }, ['tags']))).toEqual(noChange);
      expect(request(fields({ tags: a }), fields({ tags: b }))).toEqual(noChange);
    }
  });

  it.each(positions)('keeps the default of an optional field below %s', (_, at) => {
    const [a, b] = [at(fields({ size: size('small') })), at(fields({ size: size('large') }))];
    expect(request(a, b)).toEqual(breaking);
    const required = (value: string) => at(fields({ size: size(value) }, ['size']));
    expect(request(required('small'), required('large'))).toEqual(noChange);
    const variant = (value: string) => at({ oneOf: [fields({ size: size(value) }), integer] });
    expect(request(variant('small'), variant('large'))).toEqual(breaking);
  });

  it('keeps the default of an array or a map that a caller can omit', () => {
    for (const value of [list(size()), map(size())]) {
      const optional = (preset: unknown) => fields({ tags: { ...value, default: preset } });
      expect(request(optional(['a']), optional(['b']))).toEqual(breaking);
      // The same array or map is a value that the caller sends when it is an item.
      const item = (preset: unknown) => list({ ...value, default: preset });
      expect(request(item(['a']), item(['b']))).toEqual(noChange);
    }
  });

  it('compares one component as an item and as an optional field separately', () => {
    const ref = { $ref: '#/components/schemas/Size' };
    const components = (value: string) => ({ ...doc, components: { schemas: { Size: size(value) } } });
    const [before, after] = [components('small'), components('large')];
    for (const tags of [list(ref), map(ref)]) {
      expect(request(fields({ tags }), fields({ tags }), before, after)).toEqual(noChange);
      for (const body of [fields({ tags, size: ref }), fields({ size: ref, tags })]) {
        expect(request(body, body, before, after)).toEqual(breaking);
      }
    }
  });

  it('follows a recursive component through its items', () => {
    const node = { $ref: '#/components/schemas/Node' };
    const components = (sizes: string, name?: string) => ({
      ...doc,
      components: { schemas: { Node: fields({ name: size(name), children: list(node), sizes: list(size(sizes)) }) } },
    });
    expect(request(node, node, components('small'), components('large'))).toEqual(noChange);
    expect(request(node, node, components('small', 'a'), components('small', 'b'))).toEqual(breaking);
  });

  it('reads a tuple slot as a field that minItems can require', () => {
    const slot = (value: string, minItems?: number, at = 0) =>
      tuple(at ? [integer, size(value)] : [size(value)], minItems === undefined ? {} : { minItems });
    // An array shorter than the tuple leaves the slot empty.
    expect(request(slot('small'), slot('large'))).toEqual(breaking);
    expect(request(slot('small', 1, 1), slot('large', 1, 1))).toEqual(breaking);
    expect(request(slot('small', 1), slot('large'))).toEqual(breaking);
    expect(request(slot('small', 1), slot('large', 1))).toEqual(noChange);
    expect(request(slot('small', 2, 1), slot('large', 2, 1))).toEqual(noChange);
    // The limit of a sibling allOf member applies to the same array.
    const sibling = (value: string) => ({ allOf: [slot(value), { minItems: 1 }] });
    expect(request(sibling('small'), sibling('large'))).toEqual(noChange);
    // A slot that becomes a list item is required in the two versions.
    const listed = list(size('large'), { minItems: 1 });
    expect(request(tuple([size('small')], { minItems: 1, items: size() }), listed)).toEqual(noChange);
  });

  it('applies the rule to each parameter location and to parameter content', () => {
    const components = (value: string) => ({ ...doc, components: { schemas: { Size: size(value) } } });
    const [before, after] = [components('small'), components('large')];
    const verdicts = (parameter: Schema) => [
      parameterVerdict(before, parameter, after, parameter, 'request'),
      parameterVerdict(after, parameter, before, parameter, 'request'),
    ];
    const ref = { $ref: '#/components/schemas/Size' };
    for (const schema of [list(ref), map(ref), list({ oneOf: [ref, integer] })]) {
      for (const value of [{ schema }, { content: { 'application/json': { schema } } }]) {
        for (const location of ['query', 'header', 'cookie']) {
          expect(verdicts({ ...value, in: location })).toEqual(noChange);
          expect(verdicts({ ...value, in: location, required: true })).toEqual(noChange);
        }
        expect(verdicts({ ...value, in: 'path', required: true })).toEqual(noChange);
      }
    }
    // The caller can omit an optional parameter and an optional field of an item.
    expect(verdicts({ in: 'query', schema: ref })).toEqual(breaking);
    expect(verdicts({ in: 'query', required: true, schema: list(fields({ size: ref })) })).toEqual(breaking);
  });

  it('ignores the default of a field that both versions require, named or not', () => {
    const named = { ...fields({ tags: size('small') }, ['tags']), additionalProperties: size('small') };
    const unnamed = { type: 'object', required: ['tags'], additionalProperties: size('large') };
    expect(request(named, unnamed)).toEqual(['additive', 'additive']);
  });

  it('leaves the other sides of the wire as they were', () => {
    for (const at of [list, map]) {
      const [a, b] = [fields({ tags: at(size('small')) }), fields({ tags: at(size('large')) })];
      // The API sends these values. Its defaults are documentation.
      expect(schemaVerdict(doc, a, doc, b, 'response')).toBeUndefined();
      expect(schemaVerdict(doc, a, doc, b, 'payload')).toBeUndefined();
      // A reply reports each changed default as additive, also for a required field.
      expect(schemaVerdict(doc, a, doc, b, 'reply')).toBe('additive');
      const required = (value: string) => fields({ tags: size(value) }, ['tags']);
      expect(schemaVerdict(doc, required('small'), doc, required('large'), 'reply')).toBe('additive');
    }
  });
});

const root = '/paths/~1pets/post/requestBody/content/application~1json/schema';

describe.each(['3.0.3', '3.1.0'])('located entries for item defaults (%s, #1066)', (openapi) => {
  async function load(paths: Schema) {
    const document = { openapi, info: { title: 'Pets', version: '1' }, paths };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
      transformSpec: () => document,
    });
    return { doc: document, spec };
  }
  const ok = { 204: { description: 'OK' } };
  const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
  const post = (schema: unknown) =>
    load({ '/pets': { post: { operationId: 'createPet', requestBody: json(schema), responses: ok } } });
  const get = (parameter: Schema) =>
    load({
      '/pets': { get: { operationId: 'listPets', parameters: [{ name: 'tags', ...parameter }], responses: ok } },
    });
  async function changes(before: ReturnType<typeof load>, after: ReturnType<typeof load>) {
    const [old, next] = [await before, await after];
    return [diffWire(old, next, true).changes, diffWire(next, old, true).changes];
  }

  it('lists no entry for the cases of the issue', async () => {
    for (const at of [list, map]) {
      for (const required of [['tags'], []]) {
        const body = (value: string) => post(fields({ tags: at(size(value)) }, required));
        expect(await changes(body('small'), body('large'))).toEqual([[], []]);
      }
    }
    for (const required of [true, false]) {
      const query = (value: string) => get({ in: 'query', required, schema: list(size(value)) });
      expect(await changes(query('small'), query('large'))).toEqual([[], []]);
    }
  });

  it('lists only the other edit beside a changed item default', async () => {
    const body = (value: string, name: Schema) => post(fields({ tags: list(size(value)), name }, ['tags']));
    const [forward, reverse] = await changes(body('small', size()), body('large', { ...size(), maxLength: 5 }));
    const entry = { kind: 'request-body-changed', operation: 'POST /pets', keyword: 'maxLength' };
    const pointer = root + '/properties/name/maxLength';
    expect(forward).toEqual([{ ...entry, classification: 'breaking', newPointer: pointer }]);
    expect(reverse).toEqual([{ ...entry, classification: 'additive', oldPointer: pointer }]);
  });

  it('locates the default of an optional field inside an item', async () => {
    const body = (value: string) => post(fields({ tags: list(fields({ size: size(value) })) }, ['tags']));
    const pointer = root + '/properties/tags/items/properties/size/default';
    const entry = {
      kind: 'request-body-changed',
      operation: 'POST /pets',
      classification: 'breaking',
      keyword: 'default',
      oldPointer: pointer,
      newPointer: pointer,
    };
    expect(await changes(body('small'), body('large'))).toEqual([[entry], [entry]]);
  });

  it('keeps an item default of a response as documentation', async () => {
    const read = (value: string) =>
      load({
        '/pets': {
          get: {
            operationId: 'listPets',
            responses: { 200: { description: 'OK', ...json(fields({ tags: list(size(value)) })) } },
          },
        },
      });
    const pointer = '/paths/~1pets/get/responses/200/content/application~1json/schema/properties/tags/items/default';
    const entry = {
      kind: 'documentation-changed',
      operation: 'GET /pets',
      classification: 'documentation',
      keyword: 'default',
      oldPointer: pointer,
      newPointer: pointer,
    };
    expect(await changes(read('small'), read('large'))).toEqual([[entry], [entry]]);
  });
});
