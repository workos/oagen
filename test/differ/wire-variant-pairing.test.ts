import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Source } from '../../src/differ/schema-pointers.js';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { retainedMembers } from '../../src/differ/wire-details.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Schema = Record<string, unknown>;
type Place = 'request' | 'response' | 'parameter' | 'webhook';
type Entry = [string, string | undefined, string | undefined, string | undefined];

const string = { type: 'string' };
const component = (name: string) => ({ $ref: '#/components/schemas/' + name });
const roots: Record<Place, string> = {
  request: '/paths/~1pets/post/requestBody/content/application~1json/schema',
  response: '/paths/~1pets/post/responses/200/content/application~1json/schema',
  parameter: '/paths/~1pets/post/parameters/0/content/application~1json/schema',
  webhook: '/webhooks/petAdded/post/requestBody/content/application~1json/schema',
};
const request = roots.request;

/** Put one schema at one site of a document. */
function document(schema: Schema, place: Place = 'request', openapi = '3.1.0', schemas?: Record<string, Schema>) {
  const content = { 'application/json': { schema } };
  const body = { requestBody: { required: true, content } };
  const ok = { 200: { description: 'OK', ...(place === 'response' && { content }) } };
  const post = {
    operationId: place === 'webhook' ? 'petAdded' : 'createPet',
    ...(place === 'parameter' && { parameters: [{ name: 'filter', in: 'query', content }] }),
    ...((place === 'request' || place === 'webhook') && body),
    responses: ok,
  };
  return {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: place === 'webhook' ? {} : { '/pets': { post } },
    ...(place === 'webhook' && { webhooks: { petAdded: { post } } }),
    ...(schemas && { components: { schemas } }),
  };
}

async function load(doc: Schema) {
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

async function changes(before: Schema, after: Schema) {
  return diffWire(await load(before), await load(after), true).changes;
}

const located = (found: Awaited<ReturnType<typeof changes>>): Entry[] =>
  found
    .filter((change) => change.classification !== 'documentation')
    .map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);

/** Give the entries of the compatibility check, old to new. */
async function entries(before: Schema, after: Schema) {
  return located(await changes(before, after));
}

const versions = ['3.1.0', '3.0.3'];
const pin = (value: string, openapi: string) => (openapi === '3.1.0' ? { const: value } : { ...string, enum: [value] });

/** A closed object with the required constant `kind`. */
const tagged = (kind: string, fields: Schema = {}, openapi = '3.1.0') => ({
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'name'],
  properties: { kind: pin(kind, openapi), name: string, ...fields },
});

/** A closed object with one required property and no tag. */
const plain = (name: string, maxLength: number, extra: Schema = {}) => ({
  type: 'object',
  additionalProperties: false,
  required: [name],
  properties: { [name]: { ...string, maxLength } },
  ...extra,
});

const collar = { collar: string };

describe('a union list that keeps its length', () => {
  const sites = (['request', 'response', 'parameter', 'webhook'] as const).flatMap((place) =>
    versions
      .filter((openapi) => place !== 'webhook' || openapi === '3.1.0')
      .map((openapi) => [place, openapi] as const),
  );

  it.each(sites)('pairs the variants of a list that turns (%s, OpenAPI %s)', async (place, openapi) => {
    const cat = tagged('cat', collar, openapi);
    const before = document({ oneOf: [cat, tagged('dog', collar, openapi)] }, place, openapi);
    const after = document({ oneOf: [tagged('dog', {}, openapi), cat] }, place, openapi);
    const pointer = roots[place] + '/oneOf/1/properties/collar';
    // The API sends a response and a webhook payload. A new property of a
    // closed object is a break there, and it is additive in a request.
    const sent = place === 'response' || place === 'webhook';
    expect(await entries(before, after)).toEqual([['breaking', 'properties', pointer, undefined]]);
    expect(await entries(after, before)).toEqual([[sent ? 'breaking' : 'additive', 'properties', undefined, pointer]]);
  });

  it('gives the entry of the same edit with no new order', async () => {
    const cat = tagged('cat', collar);
    const before = document({ oneOf: [cat, tagged('dog', collar)] });
    const pointer = request + '/oneOf/1/properties/collar';
    for (const members of [
      [cat, tagged('dog')],
      [tagged('dog'), cat],
    ]) {
      expect(await entries(before, document({ oneOf: members }))).toEqual([
        ['breaking', 'properties', pointer, undefined],
      ]);
    }
  });

  it('lets a rule approve the edit of a variant in a list that turns', async () => {
    const cat = tagged('cat', collar);
    const found = await changes(
      document({ oneOf: [cat, tagged('dog', collar)] }),
      document({ oneOf: [tagged('dog'), cat] }),
    );
    const rule = {
      operation: 'POST /pets',
      kind: 'request-body-changed',
      pointer: request + '/oneOf/1/properties/collar',
      reason: 'Dogs no longer wear collars.',
    };
    expect(reviewWireChanges(found, [rule])).toMatchObject({ failed: false, approvedBreaking: 1 });
  });

  it.each(['anyOf', 'oneOf'] as const)('pairs the variants of %s at each depth', async (keyword) => {
    const cat = tagged('cat', collar);
    const wrap = (members: Schema[]) => ({
      type: 'object',
      required: ['pet'],
      properties: { pet: { [keyword]: members } },
    });
    const nested = (members: Schema[]) => ({ [keyword]: [string, wrap(members)] });
    const turned = (members: Schema[]) => ({ [keyword]: [wrap(members), string] });
    const inner = `/properties/pet/${keyword}/1/properties/collar`;
    expect(await entries(document(wrap([cat, tagged('dog', collar)])), document(wrap([tagged('dog'), cat])))).toEqual([
      ['breaking', 'properties', request + inner, undefined],
    ]);
    // The outer list and the inner list turn.
    expect(
      await entries(document(nested([cat, tagged('dog', collar)])), document(turned([tagged('dog'), cat]))),
    ).toEqual([['breaking', 'properties', `${request}/${keyword}/1${inner}`, undefined]]);
    // A union in a member of allOf, and in the items of an array.
    for (const [holder, path] of [
      [(members: Schema[]) => ({ allOf: [{ [keyword]: members }] }), '/allOf/0'],
      [(members: Schema[]) => ({ type: 'array', items: { [keyword]: members } }), '/items'],
    ] as const) {
      expect(
        await entries(document(holder([cat, tagged('dog', collar)])), document(holder([tagged('dog'), cat]))),
      ).toEqual([['breaking', 'properties', `${request}${path}/${keyword}/1/properties/collar`, undefined]]);
    }
  });

  it.each(versions)('pairs referenced variants of a list that turns (OpenAPI %s)', async (openapi) => {
    const cat = tagged('cat', collar, openapi);
    const before = { Cat: cat, Dog: tagged('dog', collar, openapi) };
    const pointer = '/components/schemas/Dog/properties/collar';
    const old = document({ oneOf: [component('Cat'), component('Dog')] }, 'request', openapi, before);
    // The component keeps its key, or it gets a new key.
    for (const key of ['Dog', 'Hound']) {
      const after = { Cat: cat, [key]: tagged('dog', {}, openapi) };
      const next = document({ oneOf: [component(key), component('Cat')] }, 'request', openapi, after);
      expect(await entries(old, next)).toEqual([['breaking', 'properties', pointer, undefined]]);
      expect(await entries(next, old)).toEqual([['additive', 'properties', undefined, pointer]]);
    }
    // One variant is a reference and the other variant is inline.
    const mixed = document({ oneOf: [component('Cat'), tagged('dog', collar, openapi)] }, 'request', openapi, {
      Cat: cat,
    });
    const turned = document({ oneOf: [tagged('dog', {}, openapi), component('Cat')] }, 'request', openapi, {
      Cat: cat,
    });
    expect(await entries(mixed, turned)).toEqual([
      ['breaking', 'properties', request + '/oneOf/1/properties/collar', undefined],
    ]);
  });

  it('pairs the variants beside a discriminator with a mapping', async () => {
    const discriminator = {
      propertyName: 'kind',
      mapping: { cat: '#/components/schemas/Cat', dog: '#/components/schemas/Dog' },
    };
    const cat = tagged('cat', collar);
    const union = (members: Schema[]) => ({ oneOf: members, discriminator });
    const old = document(union([component('Cat'), component('Dog')]), 'request', '3.1.0', {
      Cat: cat,
      Dog: tagged('dog', collar),
    });
    const next = document(union([component('Dog'), component('Cat')]), 'request', '3.1.0', {
      Cat: cat,
      Dog: tagged('dog'),
    });
    expect(await entries(old, next)).toEqual([
      ['breaking', 'properties', '/components/schemas/Dog/properties/collar', undefined],
    ]);
  });

  it('gives no entry to a list that only turns', async () => {
    const members = [tagged('cat', collar), tagged('dog', collar), tagged('bird', { wings: string })];
    const turned = [members[2], members[0], members[1]];
    for (const keyword of ['oneOf', 'anyOf']) {
      for (const place of ['request', 'response'] as const) {
        const found = await changes(document({ [keyword]: members }, place), document({ [keyword]: turned }, place));
        expect(found).toEqual([]);
      }
    }
  });

  it('pairs three variants that turn', async () => {
    const cat = tagged('cat', collar);
    const bird = tagged('bird', { wings: string });
    const before = document({ oneOf: [cat, tagged('dog', collar), bird] });
    const after = document({ oneOf: [bird, cat, tagged('dog')] });
    const pointer = request + '/oneOf/1/properties/collar';
    expect(await entries(before, after)).toEqual([['breaking', 'properties', pointer, undefined]]);
    expect(await entries(after, before)).toEqual([['additive', 'properties', undefined, pointer]]);
  });

  it('pairs the variant that stays when another variant takes the place of one', async () => {
    const before = document({ oneOf: [tagged('cat', collar), tagged('dog', collar)] });
    const bird = tagged('bird', { wings: string });
    const at = (pointer: string) => request + '/oneOf/' + pointer;
    // `dog` goes and `bird` comes. `cat` loses `collar`. The new `bird` is
    // the first variant, or the second one.
    for (const [members, slot] of [
      [[bird, tagged('cat')], 0],
      [[tagged('cat'), bird], 1],
    ] as const) {
      expect(await entries(before, document({ oneOf: [...members] }))).toEqual([
        ['breaking', 'properties', at('0/properties/collar'), undefined],
        ['breaking', 'const', at('1/properties/kind/const'), at(slot + '/properties/kind/const')],
        ['breaking', 'properties', at('1/properties/collar'), undefined],
        ['additive', 'properties', undefined, at(slot + '/properties/wings')],
      ]);
    }
  });

  it('pairs by tag when two tags change places', async () => {
    // Each variant keeps its constant and gets the other property. The
    // request `{"kind":"cat","claws":"x"}` is not accepted any more.
    const before = document({ oneOf: [tagged('cat', { claws: string }), tagged('dog', { leash: string })] });
    const after = document({ oneOf: [tagged('dog', { claws: string }), tagged('cat', { leash: string })] });
    const at = (variant: number, name: string) => `${request}/oneOf/${variant}/properties/${name}`;
    expect(await entries(before, after)).toEqual([
      ['breaking', 'properties', at(0, 'claws'), undefined],
      ['additive', 'properties', undefined, at(1, 'leash')],
      ['breaking', 'properties', at(1, 'leash'), undefined],
      ['additive', 'properties', undefined, at(0, 'claws')],
    ]);
  });

  it('keeps the entry of a constant that changes in place', async () => {
    const cat = tagged('cat', collar);
    const pointer = request + '/oneOf/1/properties/kind/const';
    expect(
      await entries(
        document({ oneOf: [cat, tagged('dog', collar)] }),
        document({ oneOf: [cat, tagged('hound', collar)] }),
      ),
    ).toEqual([['breaking', 'const', pointer, pointer]]);
  });

  it('keeps the positions of a tuple and of allOf', async () => {
    const cat = tagged('cat', collar);
    const dog = tagged('dog', collar);
    const slot = (index: number) => `${request}/prefixItems/${index}/properties/kind/const`;
    expect(
      await entries(
        document({ type: 'array', prefixItems: [cat, dog] }),
        document({ type: 'array', prefixItems: [dog, cat] }),
      ),
    ).toEqual([
      ['breaking', 'const', slot(0), slot(0)],
      ['breaking', 'const', slot(1), slot(1)],
    ]);
    const name = (maxLength: number) => ({ properties: { name: { ...string, maxLength } } });
    const kind = { required: ['kind'], properties: { kind: { const: 'cat' } } };
    expect(
      await entries(
        document({ type: 'object', allOf: [kind, name(5)] }),
        document({ type: 'object', allOf: [name(3), kind] }),
      ),
    ).toEqual([
      ['breaking', 'properties', undefined, request + '/allOf/0/properties/name'],
      ['additive', 'properties', request + '/allOf/1/properties/name', undefined],
    ]);
  });

  it('pairs a variant that is `true` or `false` only with an equal variant', async () => {
    const at = (variant: number) => `${request}/oneOf/${variant}/properties/a/maxLength`;
    const list = request + '/oneOf';
    // In place, each slot keeps its own entry.
    expect(
      await entries(document({ oneOf: [plain('a', 5), false] }), document({ oneOf: [plain('a', 3), true] })),
    ).toEqual([
      ['breaking', 'maxLength', at(0), at(0)],
      ['breaking', 'oneOf', list + '/1', list + '/1'],
    ]);
    // The object changes its place. `false` to `true` is then an edit of the list.
    expect(
      await entries(document({ oneOf: [false, plain('a', 5)] }), document({ oneOf: [plain('a', 3), true] })),
    ).toEqual([
      ['breaking', 'maxLength', at(1), at(0)],
      ['breaking', 'oneOf', list, list],
    ]);
    // An equal `false` is a pair, so the list has no edit.
    expect(
      await entries(document({ anyOf: [false, plain('a', 5)] }), document({ anyOf: [plain('a', 3), false] })),
    ).toEqual([['breaking', 'maxLength', at(1).replace('oneOf', 'anyOf'), at(0).replace('oneOf', 'anyOf')]]);
  });
});

describe('variants with no tag', () => {
  const at = (variant: number, name: string, keyword = 'oneOf') =>
    `${request}/${keyword}/${variant}/properties/${name}/maxLength`;
  const list = request + '/oneOf';

  it('pairs by the required names and the property names', async () => {
    const before = document({ oneOf: [plain('a', 5), plain('b', 5)] });
    const after = document({ oneOf: [plain('b', 9), plain('a', 3)] });
    expect(await entries(before, after)).toEqual([
      ['breaking', 'maxLength', at(0, 'a'), at(1, 'a')],
      ['additive', 'maxLength', at(1, 'b'), at(0, 'b')],
    ]);
    expect(await entries(after, before)).toEqual([
      ['breaking', 'maxLength', at(0, 'b'), at(1, 'b')],
      ['additive', 'maxLength', at(1, 'a'), at(0, 'a')],
    ]);
    // One edit: the other variant is equal.
    expect(await entries(before, document({ oneOf: [plain('b', 9), plain('a', 5)] }))).toEqual([
      ['additive', 'maxLength', at(1, 'b'), at(0, 'b')],
    ]);
  });

  it('gives the entries of the same edits with no new order', async () => {
    const before = document({ oneOf: [plain('a', 5), plain('b', 5), plain('c', 5)] });
    expect(await entries(before, document({ oneOf: [plain('a', 3), plain('b', 4), plain('c', 9)] }))).toEqual([
      ['breaking', 'maxLength', at(0, 'a'), at(0, 'a')],
      ['breaking', 'maxLength', at(1, 'b'), at(1, 'b')],
      ['additive', 'maxLength', at(2, 'c'), at(2, 'c')],
    ]);
    // The first variant stays in place and the other two change places.
    expect(await entries(before, document({ oneOf: [plain('a', 3), plain('c', 9), plain('b', 4)] }))).toEqual([
      ['breaking', 'maxLength', at(0, 'a'), at(0, 'a')],
      ['breaking', 'maxLength', at(1, 'b'), at(2, 'b')],
      ['additive', 'maxLength', at(2, 'c'), at(1, 'c')],
    ]);
  });

  it.each(['response', 'parameter', 'webhook'] as const)('pairs by the names at each site (%s)', async (place) => {
    const before = document({ oneOf: [plain('a', 5), plain('b', 5)] }, place);
    const after = document({ oneOf: [plain('b', 9), plain('a', 3)] }, place);
    const pointer = (variant: number, name: string) => at(variant, name).replace(request, roots[place]);
    // A longer text is a break for a reader, and a shorter text is a break for a writer.
    const sent = place !== 'parameter';
    expect(await entries(before, after)).toEqual([
      [sent ? 'additive' : 'breaking', 'maxLength', pointer(0, 'a'), pointer(1, 'a')],
      [sent ? 'breaking' : 'additive', 'maxLength', pointer(1, 'b'), pointer(0, 'b')],
    ]);
  });

  it('reads the names as sets', async () => {
    const pair = (name: string, other: string, maxLength: number, required: string[]) => ({
      ...plain(name, maxLength),
      required,
      properties: { [name]: { ...string, maxLength }, [other]: string },
    });
    const before = document({ oneOf: [pair('a', 'x', 5, ['a', 'x']), pair('b', 'y', 5, ['b', 'y'])] });
    const after = document({ oneOf: [pair('b', 'y', 9, ['y', 'b']), pair('a', 'x', 3, ['x', 'a'])] });
    expect(await entries(before, after)).toEqual([
      ['breaking', 'maxLength', at(0, 'a'), at(1, 'a')],
      ['additive', 'maxLength', at(1, 'b'), at(0, 'b')],
    ]);
  });

  it('pairs the variants of a list that grows', async () => {
    const before = document({ oneOf: [plain('a', 5), plain('b', 5)] });
    const after = document({ oneOf: [plain('c', 5), plain('b', 9), plain('a', 3)] });
    expect(await entries(before, after)).toEqual([
      ['breaking', 'maxLength', at(0, 'a'), at(2, 'a')],
      ['additive', 'maxLength', at(1, 'b'), at(1, 'b')],
      ['additive', 'oneOf', list, list],
    ]);
    expect(await entries(after, before)).toEqual([
      ['breaking', 'maxLength', at(1, 'b'), at(1, 'b')],
      ['additive', 'maxLength', at(2, 'a'), at(0, 'a')],
      ['breaking', 'oneOf', list, list],
    ]);
  });

  it('pairs referenced variants with no tag', async () => {
    const union = (...names: string[]) => ({ oneOf: names.map(component) });
    const before = document(union('A', 'B'), 'request', '3.1.0', { A: plain('a', 5), B: plain('b', 5) });
    const pointer = (name: string) => `/components/schemas/${name}/properties/${name.toLowerCase()}/maxLength`;
    const edits: Entry[] = [
      ['breaking', 'maxLength', pointer('A'), pointer('A')],
      ['additive', 'maxLength', pointer('B'), pointer('B')],
    ];
    const after = { A: plain('a', 3), B: plain('b', 9) };
    expect(await entries(before, document(union('B', 'A'), 'request', '3.1.0', after))).toEqual(edits);
    expect(
      await entries(before, document(union('C', 'B', 'A'), 'request', '3.1.0', { ...after, C: plain('c', 5) })),
    ).toEqual([...edits, ['additive', 'oneOf', list, list]]);
  });

  // A pattern keeps the values of two variants apart, and it is not a tag.
  const item = (prefix: string, maxLength: number, extra: Schema = {}) => ({
    ...extra,
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: { id: { ...string, pattern: '^' + prefix, maxLength } },
  });

  it('pairs by the title when the names are the same', async () => {
    const titled = (title: string, maxLength: number) => item(title.toLowerCase(), maxLength, { title });
    const before = document({ oneOf: [titled('A', 5), titled('B', 7)] });
    const twin = await entries(before, document({ oneOf: [titled('A', 3), titled('B', 9)] }));
    expect(twin).toEqual([
      ['breaking', 'maxLength', at(0, 'id'), at(0, 'id')],
      ['breaking', 'maxLength', at(1, 'id'), at(1, 'id')],
    ]);
    expect(await entries(before, document({ oneOf: [titled('B', 9), titled('A', 3)] }))).toEqual([
      ['breaking', 'maxLength', at(0, 'id'), at(1, 'id')],
      ['breaking', 'maxLength', at(1, 'id'), at(0, 'id')],
    ]);
    expect(await entries(before, document({ oneOf: [titled('C', 4), titled('B', 9), titled('A', 3)] }))).toEqual([
      ['breaking', 'maxLength', at(0, 'id'), at(2, 'id')],
      ['breaking', 'maxLength', at(1, 'id'), at(1, 'id')],
      ['breaking', 'oneOf', list, list],
    ]);
  });

  it('pairs by an equal allOf', async () => {
    // Each variant is open, and only its allOf stays the same.
    const open = (kind: string, fields: Schema) => ({
      type: 'object',
      properties: fields,
      allOf: [{ required: ['id'], properties: { id: { pattern: '^' + kind } } }],
    });
    const short = { ...string, maxLength: 3 };
    const before = document({ oneOf: [open('cat', { collar: string }), open('dog', { leash: string })] });
    const after = document({ oneOf: [open('dog', { chain: short }), open('cat', { bell: short })] });
    const field = (variant: number, name: string) => `${request}/oneOf/${variant}/properties/${name}`;
    expect((await entries(before, after)).map(([, ...entry]) => entry)).toEqual([
      ['properties', field(0, 'collar'), undefined],
      ['properties', undefined, field(1, 'bell')],
      ['properties', field(1, 'leash'), undefined],
      ['properties', undefined, field(0, 'chain')],
    ]);
  });

  it('pairs by the type', async () => {
    const text = (maxLength: number, type: unknown = 'string') => ({ type, maxLength });
    const count = (maximum: number) => ({ type: 'integer', maximum });
    const limit = (variant: number, keyword: string) => `${request}/oneOf/${variant}/${keyword}`;
    const before = document({ oneOf: [text(5), count(5)] });
    expect(await entries(before, document({ oneOf: [count(9), text(3)] }))).toEqual([
      ['breaking', 'maxLength', limit(0, 'maxLength'), limit(1, 'maxLength')],
      ['additive', 'maximum', limit(1, 'maximum'), limit(0, 'maximum')],
    ]);
    expect(await entries(before, document({ oneOf: [{ type: 'boolean' }, count(9), text(3)] }))).toEqual([
      ['breaking', 'maxLength', limit(0, 'maxLength'), limit(2, 'maxLength')],
      ['additive', 'maximum', limit(1, 'maximum'), limit(1, 'maximum')],
      ['additive', 'oneOf', list, list],
    ]);
    // The order of a type list is not a part of the key.
    expect(
      await entries(
        document({ oneOf: [text(5, ['string', 'null']), count(5)] }),
        document({ oneOf: [count(9), text(3, ['null', 'string'])] }),
      ),
    ).toEqual([
      ['breaking', 'maxLength', limit(0, 'maxLength'), limit(1, 'maxLength')],
      ['additive', 'maximum', limit(1, 'maximum'), limit(0, 'maximum')],
    ]);
  });

  it('uses the keys in one order: title, allOf, names, type', async () => {
    // The titles change places and the names stay. The title pairs first.
    const titled = (name: string, maxLength: number, title: string) => plain(name, maxLength, { title });
    const crossed = await entries(
      document({ oneOf: [titled('a', 5, 'A'), titled('b', 5, 'B')] }),
      document({ oneOf: [titled('a', 3, 'B'), titled('b', 9, 'A')] }),
    );
    expect(crossed).toContainEqual(['breaking', 'properties', `${request}/oneOf/0/properties/a`, undefined]);
    expect(crossed).toContainEqual(['breaking', 'properties', undefined, `${request}/oneOf/1/properties/b`]);
    // The names pair before the type.
    const text = (maxLength: number) => ({ ...string, maxLength });
    expect(
      await entries(document({ oneOf: [plain('a', 5), text(5)] }), document({ oneOf: [text(3), plain('a', 3)] })),
    ).toEqual([
      ['breaking', 'maxLength', at(0, 'a'), at(1, 'a')],
      ['breaking', 'maxLength', `${request}/oneOf/1/maxLength`, `${request}/oneOf/0/maxLength`],
    ]);
  });

  it.each([
    ['title', (prefix: string, maxLength: number) => item(prefix, maxLength, { title: 'Item' })],
    ['names', (prefix: string, maxLength: number) => item(prefix, maxLength)],
    ['allOf', (prefix: string, maxLength: number) => ({ ...item(prefix, maxLength), allOf: [{ minProperties: 1 }] })],
  ] as const)('pairs in document order when two variants have the %s', async (_, build) => {
    // No key tells the two variants apart. Each slot keeps its own edits.
    const found = await entries(
      document({ oneOf: [build('a', 5), build('b', 7)] }),
      document({ oneOf: [build('b', 9), build('a', 3)] }),
    );
    expect(found.map(([, ...entry]) => entry)).toEqual([
      ['pattern', `${request}/oneOf/0/properties/id/pattern`, `${request}/oneOf/0/properties/id/pattern`],
      ['maxLength', at(0, 'id'), at(0, 'id')],
      ['pattern', `${request}/oneOf/1/properties/id/pattern`, `${request}/oneOf/1/properties/id/pattern`],
      ['maxLength', at(1, 'id'), at(1, 'id')],
    ]);
  });

  it('pairs in document order when two variants have the type', async () => {
    const found = await entries(
      document({
        oneOf: [
          { ...string, maxLength: 5 },
          { ...string, pattern: '^a' },
        ],
      }),
      document({
        oneOf: [
          { ...string, pattern: '^b' },
          { ...string, maxLength: 3 },
        ],
      }),
    );
    expect(found.map(([, ...entry]) => entry)).toEqual([
      ['maxLength', `${request}/oneOf/0/maxLength`, undefined],
      ['pattern', undefined, `${request}/oneOf/0/pattern`],
      ['pattern', `${request}/oneOf/1/pattern`, undefined],
      ['maxLength', undefined, `${request}/oneOf/1/maxLength`],
    ]);
  });

  it('pairs in document order when no variant has a counterpart', async () => {
    const found = await entries(
      document({ oneOf: [plain('a', 5), plain('b', 5)] }),
      document({ oneOf: [plain('c', 5), plain('d', 5)] }),
    );
    // Two lists that differ always have entries, and the site verdict stays.
    expect(found.filter(([classification]) => classification === 'breaking')).toHaveLength(4);
    expect(found).toContainEqual(['breaking', 'properties', `${request}/oneOf/0/properties/a`, undefined]);
    expect(found).toContainEqual(['additive', 'properties', undefined, `${request}/oneOf/1/properties/d`]);
  });

  it('does not take a constant of two variants as a tag, and pairs by the names', async () => {
    const dog = (name: string, maxLength: number) => tagged('dog', { [name]: { ...string, maxLength } });
    expect(
      await entries(
        document({ oneOf: [dog('collar', 5), dog('leash', 5)] }),
        document({ oneOf: [dog('leash', 9), dog('collar', 3)] }),
      ),
    ).toEqual([
      ['breaking', 'maxLength', at(0, 'collar'), at(1, 'collar')],
      ['breaking', 'maxLength', at(1, 'leash'), at(0, 'leash')],
    ]);
  });
});

describe('a variant with its constant only in an allOf member (#1070)', () => {
  // The closed object does not declare `kind`, so the variant accepts no
  // value and has no tag. Its allOf is a stable key.
  const variant = (kind: string, fields: Schema = {}, openapi = '3.1.0') => ({
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: { name: string, ...fields },
    allOf: [{ required: ['kind'], properties: { kind: pin(kind, openapi) } }],
  });

  it.each(versions)('pairs the variant by its allOf in a list that grows (OpenAPI %s)', async (openapi) => {
    const cat = variant('cat', collar, openapi);
    const before = document({ oneOf: [cat, variant('dog', collar, openapi)] }, 'request', openapi);
    const after = document(
      { oneOf: [variant('bird', {}, openapi), cat, variant('dog', {}, openapi)] },
      'request',
      openapi,
    );
    const pointer = request + '/oneOf/1/properties/collar';
    const found = await changes(before, after);
    // The comparison reads a break in each edit of a variant that accepts no value.
    expect(located(found)).toEqual([
      ['breaking', 'properties', pointer, undefined],
      ['breaking', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
    expect(located(await changes(after, before))).toEqual([
      ['breaking', 'properties', undefined, pointer],
      ['breaking', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
    const rule = { operation: 'POST /pets', kind: 'request-body-changed', pointer, reason: 'Accepted.' };
    expect(reviewWireChanges(found, [rule])).toMatchObject({ approvedBreaking: 1, unapprovedBreaking: 1 });
  });

  it('pairs the variant by its allOf in a list that turns', async () => {
    const before = document({ oneOf: [variant('cat', collar), variant('dog', collar)] });
    const after = document({ oneOf: [variant('dog'), variant('cat', { claws: string })] });
    const field = (index: number, name: string) => `${request}/oneOf/${index}/properties/${name}`;
    expect((await entries(before, after)).map(([, ...entry]) => entry)).toEqual([
      ['properties', field(0, 'collar'), undefined],
      ['properties', undefined, field(1, 'claws')],
      ['properties', field(1, 'collar'), undefined],
    ]);
  });

  it('pairs in document order when two new variants have the allOf', async () => {
    // The new first variant has the allOf of `dog`, so the allOf is not a key.
    const cat = variant('cat', collar);
    const before = document({ oneOf: [cat, variant('dog', collar)] });
    const after = document({ oneOf: [variant('dog', { wings: string }), cat, variant('dog')] });
    expect((await entries(before, after)).map(([, ...entry]) => entry)).toEqual([
      ['properties', request + '/oneOf/1/properties/collar', undefined],
      ['properties', undefined, request + '/oneOf/0/properties/wings'],
      ['oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
  });
});

describe('retainedMembers', () => {
  const lists = (before: unknown[], after: unknown[], schemas: Record<string, unknown> = {}) => {
    const old = new Source({ components: { schemas }, before });
    const next = new Source({ components: { schemas }, after });
    return [old.at('before')!, next.at('after')!] as const;
  };
  const pairs = (before: unknown[], after: unknown[], positional = false) =>
    retainedMembers(...lists(before, after), positional);

  it('gives the pairs in the order of the old list', () => {
    const [a, b, c] = [plain('a', 5), plain('b', 5), plain('c', 5)];
    expect(pairs([a, b, c], [c, a, b])).toEqual([
      [0, 1],
      [1, 2],
      [2, 0],
    ]);
    expect(pairs([a, b], [plain('c', 5), plain('b', 9), plain('a', 3)])).toEqual([
      [0, 2],
      [1, 1],
    ]);
    expect(pairs([], [a])).toEqual([]);
    expect(pairs([a], [])).toEqual([]);
  });

  it('pairs the slots of a tuple by position', () => {
    const [a, b] = [plain('a', 5), plain('b', 5)];
    expect(pairs([a, b], [b, a, true], true)).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it('pairs a key only when one variant of each list has it', () => {
    const titled = (title: string, maxLength: number) => ({ title, ...string, maxLength });
    // The old list has the title two times.
    expect(
      pairs([titled('A', 1), titled('A', 2), titled('B', 3)], [titled('B', 4), titled('A', 5), titled('A', 6)]),
    ).toEqual([
      [0, 1],
      [1, 2],
      [2, 0],
    ]);
    // The new list has the type two times. The document order pairs the rest.
    expect(
      pairs(
        [{ type: 'string', maxLength: 1 }],
        [{ type: 'integer' }, { type: 'string' }, { type: 'string', maxLength: 2 }],
      ),
    ).toEqual([[0, 0]]);
    // An equal variant is not a candidate for a key any more.
    expect(
      pairs(
        [{ type: 'string' }, { type: 'string', maxLength: 1 }],
        [{ type: 'integer' }, { type: 'string', maxLength: 2 }, { type: 'string' }],
      ),
    ).toEqual([
      [0, 2],
      [1, 1],
    ]);
  });

  it('gives no pair to a variant that is not an object, unless it is equal', () => {
    expect(pairs([true, false], [false, true])).toEqual([
      [0, 1],
      [1, 0],
    ]);
    expect(pairs([false, plain('a', 5)], [plain('a', 3), true])).toEqual([[1, 0]]);
    expect(pairs([false], [{}])).toEqual([]);
  });

  const self = { $ref: '#/components/schemas/Self' };
  const kinds: [string, unknown][] = [
    ['true', true],
    ['false', false],
    ['null', null],
    ['a number', 7],
    ['a string', 'x'],
    ['an array', []],
    ['an object', {}],
    ['a reference', { $ref: '#/components/schemas/Other' }],
    ['a reference to the schema itself', self],
  ];

  it.each(kinds)('reads %s at each position of a variant', (_, value) => {
    const schemas = { Other: string, Self: { oneOf: [self, plain('a', 5)] } };
    const check = (before: unknown[], after: unknown[]) => {
      for (const [old, next] of [lists(before, after, schemas), lists(after, before, schemas)]) {
        const found = retainedMembers(old, next);
        // Each member has one pair at most.
        expect(new Set(found.map(([i]) => i)).size).toBe(found.length);
        expect(new Set(found.map(([, j]) => j)).size).toBe(found.length);
        for (const [i, j] of found) expect(old.at(i) && next.at(j)).toBeTruthy();
      }
    };
    const members = [plain('a', 5), plain('b', 5)];
    check(members, [value, plain('a', 3)]);
    check([value, plain('b', 5)], [plain('b', 9), value, plain('a', 3)]);
    for (const keyword of ['title', 'allOf', 'required', 'properties', 'type', '$ref']) {
      const odd = { ...plain('b', 9), [keyword]: value };
      check(members, [odd, plain('a', 3)]);
      check([odd, plain('a', 5)], [plain('a', 3), odd, { ...odd, maxProperties: 1 }]);
    }
  });
});

describe('a new order of the variants (random lists)', () => {
  /** A small generator with a seed, so a failure names its list. */
  function generator(seed: number) {
    let state = seed;
    return (limit: number) => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (((t ^ (t >>> 14)) >>> 0) % limit) as number;
    };
  }

  /** Build a variant with a key that no other variant of the list has:
   * a title, the required names, or a type. Each variant has one limit. */
  function variant(kind: number, index: number, limit: number): Schema {
    if (kind === 0)
      return {
        ...plain('id', limit),
        title: 'T' + index,
        properties: { id: { ...string, pattern: '^t' + index, maxLength: limit } },
      };
    if (kind === 1) return plain('p' + index, limit);
    if (kind === 2) return { ...string, maxLength: limit };
    if (kind === 3) return { type: 'integer', maximum: limit };
    return { type: 'array', items: string, maxItems: limit };
  }

  /** Put the index of the unchanged list back in a pointer of the list that has a new order. */
  const restore = (pointer: string | undefined, root: string, order: number[]) =>
    pointer?.startsWith(root + '/')
      ? pointer.replace(root + '/', '').replace(/^\d+/, (index) => root + '/' + order[Number(index)])
      : pointer;

  it.each(Array.from({ length: 24 }, (_, seed) => seed + 1))(
    'changes only the index in the pointers (seed %i)',
    async (seed) => {
      const next = generator(seed);
      const keyword = next(2) ? 'oneOf' : 'anyOf';
      const place = (['request', 'response'] as const)[next(2)];
      const size = 2 + next(4);
      // Titles and names can repeat as a kind. Each scalar type is in the list one time at most.
      const scalars = [2, 3, 4];
      const kinds = Array.from({ length: size }, () => {
        const kind = next(5);
        if (kind < 2) return kind;
        return scalars.includes(kind) ? scalars.splice(scalars.indexOf(kind), 1)[0] : next(2);
      });
      const before = kinds.map((kind, index) => variant(kind, index, 5));
      // No edit, one edit, or an edit in each variant.
      const edits = [0, 1, size][next(3)];
      const first = next(size);
      const after = kinds.map((kind, index) => {
        const edited = edits === size || (edits === 1 && index === first);
        return variant(kind, index, edited ? (next(2) ? 3 : 9) : 5);
      });
      // `order[j]` is the index in `after` of the variant at `j` of the list with a new order.
      const order = Array.from({ length: size }, (_, index) => index);
      for (let i = size - 1; i > 0; i--) {
        const j = next(i + 1);
        [order[i], order[j]] = [order[j], order[i]];
      }
      if (order.every((index, j) => index === j)) order.reverse();
      const turned = order.map((index) => after[index]);
      const root = `${roots[place]}/${keyword}`;
      const context = JSON.stringify({ keyword, place, before, after, order });

      const old = document({ [keyword]: before }, place);
      const same = await entries(old, document({ [keyword]: after }, place));
      const moved = await entries(old, document({ [keyword]: turned }, place));
      expect(
        moved.map(([classification, name, from, to]) => [classification, name, from, restore(to, root, order)]),
        context,
      ).toEqual(same);
      if (!edits) expect(moved, context).toEqual([]);
      if (edits === 1) expect(moved, context).toHaveLength(1);

      // The other direction: the OLD list has the new order.
      const back = await entries(document({ [keyword]: after }, place), old);
      const movedBack = await entries(document({ [keyword]: turned }, place), old);
      const restored = movedBack.map(([classification, name, from, to]) => [
        classification,
        name,
        restore(from, root, order),
        to,
      ]);
      // The walk follows the order of the old list, so only the order of the entries can differ.
      const sorted = (list: unknown[]) => list.map((entry) => JSON.stringify(entry)).sort();
      expect(sorted(restored), context).toEqual(sorted(back));
    },
  );
});
