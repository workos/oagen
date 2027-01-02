import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { reviewWireChanges } from '../../src/differ/wire-approvals.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';

type Schema = Record<string, unknown>;
type Pin = (value: string) => Schema;
/** Build one variant. `added` is true in the document that has `bird`. */
type Form = (name: string, fields: Schema, pin: Pin, added: boolean) => Variant;
interface Variant {
  schema: Schema;
  components?: Record<string, Schema>;
}
interface Options {
  openapi?: string;
  keyword?: 'oneOf' | 'anyOf';
  response?: boolean;
  /** Give `bird` a collar, so its own `properties` equal those of the old `dog`. */
  birdCollar?: boolean;
  /** Keep the collar of `dog` and make it required. */
  requireCollar?: boolean;
  /** Give `bird` the tag of `dog`, and a property of its own. */
  sameTag?: boolean;
}

const string = { type: 'string' };
const component = (name: string) => '#/components/schemas/' + name;
const request = '/paths/~1pets/post/requestBody/content/application~1json/schema';
const reply = '/paths/~1pets/post/responses/200/content/application~1json/schema';

/** A closed object that declares `kind` as a string. The `allOf` members give the tag. */
const closed = (fields: Schema, allOf: Schema[], required = ['name']) => ({
  type: 'object',
  additionalProperties: false,
  required,
  properties: { kind: string, name: string, ...fields },
  allOf,
});

/** Each form declares the required constant `kind` of a variant in another place. */
const forms: Record<string, Form> = {
  own: (name, fields, pin) => ({
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'name'],
      properties: { kind: { ...string, ...pin(name) }, name: string, ...fields },
    },
  }),
  // The shape of the issue.
  member: (name, fields, pin) => ({
    schema: closed(fields, [{ required: ['kind'], properties: { kind: pin(name) } }]),
  }),
  'two members': (name, fields, pin) => ({
    schema: closed(fields, [{ properties: { kind: pin(name) } }, { required: ['kind'] }]),
  }),
  'required on the variant': (name, fields, pin) => ({
    schema: closed(fields, [{ properties: { kind: pin(name) } }], ['kind', 'name']),
  }),
  'constant on the variant': (name, fields, pin) => ({
    schema: {
      ...closed(fields, [{ required: ['kind'] }]),
      properties: { kind: { ...string, ...pin(name) }, name: string, ...fields },
    },
  }),
  'referenced member': (name, fields, pin) => ({
    schema: closed(fields, [{ $ref: component(name + 'Tag') }]),
    components: { [name + 'Tag']: { required: ['kind'], properties: { kind: pin(name) } } },
  }),
  'nested members': (name, fields, pin) => ({
    schema: closed(fields, [{ allOf: [{ required: ['kind'] }, { allOf: [{ properties: { kind: pin(name) } }] }] }]),
  }),
  'referenced constant': (name, fields, pin) => ({
    schema: closed(fields, [{ required: ['kind'], properties: { kind: { $ref: component(name + 'Kind') } } }]),
    components: { [name + 'Kind']: { ...string, ...pin(name) } },
  }),
  'recursive member': (name, fields, pin) => ({
    schema: closed(fields, [{ $ref: component(name + 'Tag') }]),
    components: {
      [name + 'Tag']: {
        required: ['kind'],
        properties: { kind: pin(name) },
        allOf: [{ $ref: component(name + 'Tag') }],
      },
    },
  }),
};

/** The old document has `cat` and `dog`. The new document puts `bird`
 * first and, by default, removes `collar` from `dog`. */
async function pets(form: string | Form, added: boolean, options: Options = {}) {
  const { openapi = '3.1.0', keyword = 'oneOf', response, birdCollar, requireCollar, sameTag } = options;
  const pin: Pin = (value) => (openapi === '3.1.0' ? { const: value } : { enum: [value] });
  const build = typeof form === 'function' ? form : forms[form];
  const variants = (added ? ['bird', 'cat', 'dog'] : ['cat', 'dog']).map((name) => {
    const collar = name === 'bird' ? birdCollar : name === 'cat' || !added || requireCollar;
    const fields = { ...(collar && { collar: string }), ...(sameTag && name === 'bird' && { wings: string }) };
    const variant = build(name, fields, sameTag && name === 'bird' ? () => pin('dog') : pin, added);
    if (added && requireCollar && name === 'dog') (variant.schema.required as string[]).push('collar');
    return variant;
  });
  const schemas = Object.assign({}, ...variants.map((variant) => variant.components));
  const content = { 'application/json': { schema: { [keyword]: variants.map((variant) => variant.schema) } } };
  const post = {
    operationId: 'createPet',
    ...(!response && { requestBody: { required: true, content } }),
    responses: { 200: { description: 'OK', ...(response && { content }) } },
  };
  const doc = {
    openapi,
    info: { title: 'Pets', version: '1' },
    paths: { '/pets': { post } },
    ...(Object.keys(schemas).length > 0 && { components: { schemas } }),
  };
  const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), { transformSpec: () => doc });
  return { doc, spec };
}

const located = (changes: ReturnType<typeof diffWire>['changes']) =>
  changes.map((change) => [change.classification, change.keyword, change.oldPointer, change.newPointer]);

async function report(form: string | Form, options?: Options, reverse = false) {
  const before = await pets(form, false, options);
  const after = await pets(form, true, options);
  return reverse ? diffWire(after, before, true).changes : diffWire(before, after, true).changes;
}

const versions = ['3.1.0', '3.0.3'];
const others = Object.keys(forms).filter((form) => form !== 'own');
const rule = (pointer: string) => ({
  operation: 'POST /pets',
  kind: 'request-body-changed',
  pointer,
  reason: 'Dogs no longer wear collars.',
});

it.each(others.flatMap((form) => versions.map((openapi) => [form, openapi])))(
  'pairs a variant by a tag in its allOf (#1070, %s, OpenAPI %s)',
  async (form, openapi) => {
    const changes = await report(form, { openapi });
    const collar = request + '/oneOf/1/properties/collar';
    expect(located(changes)).toEqual([
      ['breaking', 'properties', collar, undefined],
      ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
    expect(reviewWireChanges(changes, [rule(collar)])).toMatchObject({ failed: false, approvedBreaking: 1 });
    expect(located(await report(form, { openapi }, true))).toEqual([
      ['additive', 'properties', undefined, collar],
      ['breaking', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
  },
);

it.each(
  (['oneOf', 'anyOf'] as const).flatMap((keyword) =>
    [false, true].flatMap((response) => [false, true].map((reverse) => [keyword, response, reverse] as const)),
  ),
)('gives the entries of a tag on the variant (%s, response %s, reverse %s)', async (keyword, response, reverse) => {
  for (const openapi of versions) {
    const expected = located(await report('own', { openapi, keyword, response }, reverse));
    const body = response ? reply : request;
    expect(expected).toContainEqual(
      expect.arrayContaining(['properties', expect.stringContaining(body + '/' + keyword + '/1/properties/collar')]),
    );
    expect(expected).toHaveLength(2);
    for (const form of others) {
      expect(located(await report(form, { openapi, keyword, response }, reverse))).toEqual(expected);
    }
  }
});

it.each(versions)('pairs by tag before the same properties (OpenAPI %s)', async (openapi) => {
  // Most forms keep the constant out of the `properties` of the variant.
  // Then the new `bird` has the `properties` of the old `dog`, and only
  // the tag tells them apart.
  for (const form of others) {
    const collar = request + '/oneOf/1/properties/collar';
    expect(located(await report(form, { openapi, birdCollar: true }))).toEqual([
      ['breaking', 'properties', collar, undefined],
      ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
    const required = await report(form, { openapi, birdCollar: true, requireCollar: true });
    expect(required).toMatchObject([
      { classification: 'breaking', keyword: 'required' },
      { classification: 'additive', keyword: 'oneOf' },
    ]);
    expect(required[0].newPointer).toContain(request + '/oneOf/2/required/');
    expect(required[0]).not.toHaveProperty('oldPointer');
  }
});

const base = { type: 'object', required: ['name'], properties: { name: string } };

it.each([
  [
    'the second member requires the tag',
    (name: string, fields: Schema, pin: Pin): Variant => ({
      schema: {
        allOf: [
          { $ref: component('Base') },
          { type: 'object', required: ['kind'], properties: { kind: pin(name), ...fields } },
        ],
      },
      components: { Base: base },
    }),
  ],
  [
    'the base requires the tag',
    (name: string, fields: Schema, pin: Pin): Variant => ({
      schema: { allOf: [{ $ref: component('Base') }, { type: 'object', properties: { kind: pin(name), ...fields } }] },
      components: { Base: { ...base, required: ['kind', 'name'], properties: { kind: string, name: string } } },
    }),
  ],
] as const)('pairs variants that extend a shared base (%s)', async (_, form) => {
  for (const openapi of versions) {
    const collar = request + '/oneOf/1/allOf/1/properties/collar';
    // The objects are open, so a request can still send `collar`.
    expect(located(await report(form, { openapi }))).toEqual([
      ['additive', 'properties', collar, undefined],
      ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
    expect(located(await report(form, { openapi, response: true }, true))).toEqual([
      ['additive', 'properties', undefined, collar.replace(request, reply)],
      ['additive', 'oneOf', reply + '/oneOf', reply + '/oneOf'],
    ]);
  }
});

it('pairs closed variants that extend a shared base (OpenAPI 3.1)', async () => {
  const form: Form = (name, fields, pin) => ({
    schema: {
      unevaluatedProperties: false,
      allOf: [
        { $ref: component('Base') },
        { type: 'object', required: ['kind'], properties: { kind: pin(name), ...fields } },
      ],
    },
    components: { Base: base },
  });
  const collar = request + '/oneOf/1/allOf/1/properties/collar';
  const changes = await report(form);
  expect(located(changes)).toEqual([
    ['breaking', 'properties', collar, undefined],
    ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
  ]);
  expect(reviewWireChanges(changes, [rule(collar)])).toMatchObject({ failed: false, approvedBreaking: 1 });
});

it('pairs variants that put the tag beside a reference to a shared base (OpenAPI 3.1)', async () => {
  // Each variant has the same `$ref`. The tag tells the variants apart.
  const form: Form = (name, fields, pin) => ({
    schema: { $ref: component('Base'), required: ['kind'], properties: { kind: pin(name), ...fields } },
    components: { Base: base },
  });
  for (const birdCollar of [false, true]) {
    expect(located(await report(form, { birdCollar }))).toEqual([
      ['additive', 'properties', request + '/oneOf/1/properties/collar', undefined],
      ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
  }
});

it.each(versions)('reads the tag of a referenced variant (OpenAPI %s)', async (openapi) => {
  const collar = '/components/schemas/dog/properties/collar';
  const named =
    (renamed: boolean): Form =>
    (name, fields, pin, added) => {
      // The new document can give the `dog` component another name.
      const key = renamed && added && name === 'dog' ? 'hound' : name;
      return { schema: { $ref: component(key) }, components: { [key]: forms.member(name, fields, pin, added).schema } };
    };
  for (const renamed of [false, true]) {
    const changes = await report(named(renamed), { openapi });
    expect(located(changes)).toEqual([
      ['breaking', 'properties', collar, undefined],
      ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
    expect(reviewWireChanges(changes, [rule(collar)])).toMatchObject({ failed: false, approvedBreaking: 1 });
    expect(located(await report(named(renamed), { openapi }, true))).toEqual([
      ['additive', 'properties', undefined, collar],
      ['breaking', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
  }
});

it('terminates on a variant that its own allOf member refers to', async () => {
  const form: Form = (name, fields, pin) => ({
    schema: { $ref: component(name) },
    components: {
      [name]: closed(fields, [{ $ref: component(name + 'Tag') }]),
      [name + 'Tag']: { required: ['kind'], properties: { kind: pin(name) }, allOf: [{ $ref: component(name) }] },
    },
  });
  expect(located(await report(form))).toEqual([
    ['breaking', 'properties', '/components/schemas/dog/properties/collar', undefined],
    ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
  ]);
});

it.each(versions)('gives no tag to members with different constants (OpenAPI %s)', async (openapi) => {
  // No value is equal to two constants, so the variant has no constant
  // and no tag. The old `dog` and the new `dog` have the same `allOf`,
  // and that key pairs the two.
  const form: Form = (name, fields, pin) => ({
    schema: closed(fields, [
      { required: ['kind'], properties: { kind: pin(name) } },
      { properties: { kind: pin('other-' + name) } },
    ]),
  });
  const collar = request + '/oneOf/1/properties/collar';
  const keyword = openapi === '3.1.0' ? 'const' : 'enum';
  for (const reverse of [false, true]) {
    const changes = await report(form, { openapi }, reverse);
    // The variant accepts no value, and the comparison reads a break in each edit of it.
    expect(located(changes)).toEqual([
      ['breaking', 'properties', ...(reverse ? [undefined, collar] : [collar, undefined])],
      ['breaking', 'oneOf', request + '/oneOf', request + '/oneOf'],
    ]);
    expect(changes.map((change) => change.keyword)).not.toContain(keyword);
  }
});

it.each(versions)('pairs in document order when no tag and no key pairs the variants (OpenAPI %s)', async (openapi) => {
  // No value is equal to two constants, so the variant has no constant.
  // The `allOf` of a variant of the new document has one more keyword, so
  // it is not equal to an old `allOf`. The variants then pair in document
  // order: the old `dog` with `bird`.
  const form: Form = (name, fields, pin, added) => ({
    schema: closed(fields, [
      { required: ['kind'], properties: { kind: pin(name) } },
      { properties: { kind: pin('other-' + name) }, ...(added && { minProperties: 1 }) },
    ]),
  });
  const keyword = openapi === '3.1.0' ? 'const' : 'enum';
  const tag = (variant: number, member: number) =>
    `${request}/oneOf/${variant}/allOf/${member}/properties/kind/${keyword}`;
  for (const reverse of [false, true]) {
    const [first, second] = reverse ? [0, 1] : [1, 0];
    expect(located(await report(form, { openapi }, reverse))).toEqual(
      expect.arrayContaining([
        ['breaking', keyword, tag(first, 0), tag(second, 0)],
        ['breaking', keyword, tag(first, 1), tag(second, 1)],
      ]),
    );
  }
});

it.each(versions)('pairs in document order when two variants have the tag (OpenAPI %s)', async (openapi) => {
  // `bird` and `dog` of the new document have the same constant, so the
  // constant is not a tag. The old `dog` pairs with `bird`, the first one.
  const collar = request + '/oneOf/1/properties/collar';
  const wings = request + '/oneOf/0/properties/wings';
  const union = ['oneOf', request + '/oneOf', request + '/oneOf'];
  const pointers = (changes: ReturnType<typeof diffWire>['changes']) =>
    new Set(changes.map((change) => [change.keyword, change.oldPointer, change.newPointer]));
  // In these forms the `allOf` of a variant names a component of that
  // variant. Then the `allOf` of `bird` is not that of `dog`, and the
  // equal `allOf` pairs the old `dog` with the new `dog`. The property
  // `wings` then belongs to the new variant.
  const ownMember = ['referenced member', 'referenced constant', 'recursive member'];
  for (const form of ['own', ...others]) {
    const paired = ownMember.includes(form);
    expect(pointers(await report(form, { openapi, sameTag: true }))).toEqual(
      new Set([['properties', collar, undefined], ...(paired ? [] : [['properties', undefined, wings]]), union]),
    );
    expect(pointers(await report(form, { openapi, sameTag: true }, true))).toEqual(
      new Set([['properties', undefined, collar], ...(paired ? [] : [['properties', wings, undefined]]), union]),
    );
  }
});

it('does not use a constant that each variant has as a tag', async () => {
  // Each variant requires the same `version`. Only `kind` is a tag.
  const form: Form = (name, fields, pin) => ({
    schema: closed({ version: string, ...fields }, [
      { required: ['version', 'kind'], properties: { version: pin('v1'), kind: pin(name) } },
    ]),
  });
  expect(located(await report(form, { birdCollar: true }))).toEqual([
    ['breaking', 'properties', request + '/oneOf/1/properties/collar', undefined],
    ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
  ]);
});

it('reads a constant that is not a string', async () => {
  const ids: Record<string, number> = { bird: 3, cat: 1, dog: 2 };
  const form: Form = (name, fields) => ({
    schema: {
      ...closed(fields, [{ required: ['kind'], properties: { kind: { const: ids[name] } } }]),
      properties: { kind: { type: 'integer' }, name: string, ...fields },
    },
  });
  expect(located(await report(form, { birdCollar: true }))).toEqual([
    ['breaking', 'properties', request + '/oneOf/1/properties/collar', undefined],
    ['additive', 'oneOf', request + '/oneOf', request + '/oneOf'],
  ]);
});
