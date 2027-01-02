import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { constraintsShift, constraintsTightened } from '../../src/differ/constraints.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { parameterVerdict } from '../../src/differ/wire-content.js';
import { schemaVerdict } from '../../src/differ/wire-schema.js';
import { diffWire } from '../../src/differ/wire.js';
import { parseSpec } from '../../src/parser/parse.js';
import { extractConstraints } from '../../src/parser/schemas.js';

type Schema = Record<string, unknown>;
const doc = { openapi: '3.1.0' };
const integer = { type: 'integer' };
const size = (value?: string, rest: Schema = {}): Schema => ({
  type: 'string',
  ...(value && { default: value }),
  ...rest,
});
const list = (rest: Schema = {}): Schema => ({ type: 'array', ...rest });
const fields = (properties: Schema, rest: Schema = {}): Schema => ({ type: 'object', properties, ...rest });
const when = (rest: Schema): Schema => ({ if: { required: ['kind'] }, ...rest });
// An `unevaluatedProperties` rule in its own `allOf` member sees no name of the other member.
const alone = (rule: unknown, properties: Schema = { name: size() }): Schema => ({
  type: 'object',
  allOf: [{ properties }, { unevaluatedProperties: rule }],
});

/** Give the verdict of a request in the two directions. */
function request(before: unknown, after: unknown, oldDoc: Schema = doc, newDoc: Schema = doc) {
  return [
    schemaVerdict(oldDoc, before, newDoc, after, 'request'),
    schemaVerdict(newDoc, after, oldDoc, before, 'request'),
  ];
}
const noChange = [undefined, undefined];
const breaking = ['breaking', 'breaking'];

// A rule at each of these places only tests a value.
const tests: [string, (value: Schema) => Schema][] = [
  ['contains', (value) => list({ contains: value })],
  ['propertyNames', (value) => ({ type: 'object', propertyNames: value })],
  ['not', (value) => ({ type: 'string', not: value })],
  ['if', (value) => ({ type: 'string', if: value, ...thenRule({ minLength: 1 }) })],
  ['contains of items', (value) => list({ items: list({ contains: value }) })],
  ['contains of a oneOf variant', (value) => ({ oneOf: [list({ contains: value }), integer] })],
  ['contains in an allOf member', (value) => ({ allOf: [list({ contains: value }), { minItems: 1 }] })],
  ['contains of contains', (value) => list({ contains: list({ contains: value }) })],
  ['not of not', (value) => ({ type: 'string', not: { not: value } })],
  ['contains below then', (value) => fields({ tags: list() }, when(thenRule(fields({ tags: { contains: value } }))))],
  ['not below else', (value) => fields({ tags: size() }, when({ else: fields({ tags: { not: value } }) }))],
  [
    'propertyNames below dependentSchemas',
    (value) => fields({ kind: size() }, { dependentSchemas: { kind: { propertyNames: value } } }),
  ],
  ['contains below an unevaluated value', (value) => alone(list({ contains: value }))],
];

// A rule at each of these places reads a value that is present.
const values: [string, (value: Schema) => Schema][] = [
  ['unevaluatedProperties in its own allOf member', (value) => alone(value)],
  ['a oneOf variant of that rule', (value) => alone({ oneOf: [value, integer] })],
  ['an anyOf variant of that rule', (value) => alone({ anyOf: [value, integer] })],
  ['an allOf member of that rule', (value) => alone({ allOf: [value, { minLength: 1 }] })],
  ['items of that rule', (value) => alone(list({ items: value }))],
  ['additionalProperties of that rule', (value) => alone({ type: 'object', additionalProperties: value })],
  ['items below then', (value) => fields({ tags: list() }, when(thenRule(fields({ tags: { items: value } }))))],
  [
    'additionalProperties below dependentSchemas',
    (value) => fields({ kind: size() }, { dependentSchemas: { kind: { additionalProperties: value } } }),
  ],
  ['patternProperties below else', (value) => fields({}, when({ else: { patternProperties: { '^x-': value } } }))],
];

function thenRule(value: unknown): Schema {
  // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's then keyword holds a schema, never a function.
  return { then: value };
}

describe('defaults inside a rule (#1066)', () => {
  it.each([...tests, ...values])('reports no change for a default on %s', (_, at) => {
    for (const [before, after] of [
      [size('small'), size('large')],
      [size(), size('large')],
      [{ default: 'small' }, { default: 'large' }],
    ]) {
      const [a, b] = [at(before), at(after)];
      expect(request(a, b)).toEqual(noChange);
      expect(request(fields({ tags: a }), fields({ tags: b }))).toEqual(noChange);
      expect(request(fields({ tags: a }, { required: ['tags'] }), fields({ tags: b }, { required: ['tags'] }))).toEqual(
        noChange,
      );
      for (const side of ['response', 'payload', 'reply'] as const) {
        expect(schemaVerdict(doc, a, doc, b, side)).toBeUndefined();
        expect(schemaVerdict(doc, b, doc, a, side)).toBeUndefined();
      }
    }
  });

  it.each(tests)('reports no change for the default of an optional field below %s', (_, at) => {
    const [a, b] = [at(fields({ size: size('small') })), at(fields({ size: size('large') }))];
    expect(request(a, b)).toEqual(noChange);
    const slot = (value: string) => at(list({ prefixItems: [size(value)] }));
    expect(request(slot('small'), slot('large'))).toEqual(noChange);
  });

  it.each(values)('keeps the default of an optional field below %s', (_, at) => {
    const [a, b] = [at(fields({ size: size('small') })), at(fields({ size: size('large') }))];
    expect(request(a, b)).toEqual(breaking);
    const slot = (value: string) => at(list({ prefixItems: [size(value)] }));
    expect(request(slot('small'), slot('large'))).toEqual(breaking);
  });

  it.each(tests)('keeps another edit beside a default on %s', (_, at) => {
    expect(request(at(size('small')), at(size('large', { maxLength: 5 })))).toEqual(breaking);
    expect(request(at(size('small')), at({ ...integer, default: 'small' }))).toEqual(breaking);
  });

  it('reads a rule that has only a default as the rule that accepts each value', () => {
    const only = { default: 'small' };
    for (const empty of [{}, true]) {
      expect(request(list({ contains: empty }), list({ contains: only }))).toEqual(noChange);
      expect(request(alone(empty), alone(only))).toEqual(noChange);
    }
    expect(request(alone(size()), alone(only))).toEqual(['additive', 'breaking']);
    expect(request({ type: 'string', not: only }, { type: 'string', not: {} })).toEqual(noChange);
    // One level down, the schema stays an object, as `{}` is with no default.
    expect(request(list({ contains: list({ items: {} }) }), list({ contains: list({ items: only }) }))).toEqual(
      noChange,
    );
    expect(request(alone(list({ items: {} })), alone(list({ items: only })))).toEqual(noChange);
    const [written, rewritten] = [list({ contains: list({ items: true }) }), list({ contains: list({ items: {} }) })];
    expect(request(written, list({ contains: list({ items: only }) }))).toEqual(request(written, rewritten));
  });

  it('compares the match counts of a contains rule that changes only its default', () => {
    const matcher = (value: string, rest: Schema = {}) => list({ contains: size(value), ...rest });
    expect(request(matcher('small'), matcher('large', { minContains: 2 }))).toEqual(['breaking', 'additive']);
    expect(request(matcher('small', { maxContains: 3 }), matcher('large', { maxContains: 4 }))).toEqual([
      'additive',
      'breaking',
    ]);
  });

  it('keeps the default of a rule that reads the value of its parent', () => {
    for (const rule of [
      (value: Schema) => when(thenRule(value)),
      (value: Schema) => when({ else: value }),
      (value: Schema) => ({ dependentSchemas: { kind: value } }),
    ]) {
      // The parent can be a field that the caller omits.
      expect(request(fields({}, rule({ default: 'small' })), fields({}, rule({ default: 'large' })))).toEqual(breaking);
      const field = (value: string) => fields({}, rule(fields({ size: size(value) })));
      expect(request(field('small'), field('large'))).toEqual(breaking);
      const variant = (value: string) => fields({}, rule({ oneOf: [size(value), integer] }));
      expect(request(variant('small'), variant('large'))).toEqual(breaking);
    }
  });

  it('reads a contains beside an unevaluatedItems rule as an item schema at each depth', () => {
    const closed = (value: Schema) => list({ contains: value, unevaluatedItems: false });
    const places: ((value: Schema) => Schema)[] = [
      (value) => closed(value),
      (value) => fields({ tags: list() }, when(thenRule(fields({ tags: closed(value) })))),
      (value) => fields({ kind: size() }, { dependentSchemas: { kind: fields({ tags: closed(value) }) } }),
      (value) => alone(closed(value)),
      (value) =>
        fields({}, when(thenRule(fields({ tags: list({ allOf: [{ contains: value }], unevaluatedItems: false }) })))),
      // The `then` rule holds the `contains`, and its parent holds the `unevaluatedItems` rule.
      (value) => list({ unevaluatedItems: false, if: { minItems: 1 }, ...thenRule({ contains: value }) }),
    ];
    for (const at of places) {
      // The item is present, so its own default does not apply.
      expect(request(at(size('small')), at(size('large')))).toEqual(noChange);
      // An item can omit an optional field.
      expect(request(at(fields({ size: size('small') })), at(fields({ size: size('large') })))).toEqual(breaking);
    }
    // Below a test, the rule is a part of the test.
    const negated = (value: string) => list({ not: closed(fields({ size: size(value) })) });
    expect(request(negated('small'), negated('large'))).toEqual(noChange);
  });

  it('compares one component as a rule and as an optional field separately', () => {
    const ref = { $ref: '#/components/schemas/Size' };
    const components = (value: string) => ({ ...doc, components: { schemas: { Size: size(value) } } });
    const [before, after] = [components('small'), components('large')];
    for (const [, at] of [...tests, ...values]) {
      // The second rule has a keyword beside the reference, which OpenAPI 3.1 reads.
      for (const rule of [ref, { ...ref, minLength: 1 }, { allOf: [ref] }]) {
        expect(request(at(rule), at(rule), before, after)).toEqual(noChange);
      }
      const body = fields({ tags: at(ref), size: ref });
      expect(request(body, body, before, after)).toEqual(breaking);
    }
    // A field of a test is a tested value. A field of a value that is present can be absent.
    const field = fields({ size: ref });
    for (const [, at] of tests) expect(request(at(field), at(field), before, after)).toEqual(noChange);
    for (const [, at] of values) expect(request(at(field), at(field), before, after)).toEqual(breaking);
  });

  it('reads the default beside a reference as the default of the rule (OpenAPI 3.1)', () => {
    const ref = { $ref: '#/components/schemas/Size' };
    const components = { ...doc, components: { schemas: { Size: size('medium') } } };
    for (const [, at] of [...tests, ...values]) {
      const rule = (value: string) => at({ ...ref, default: value });
      expect(request(rule('small'), rule('large'), components, components)).toEqual(noChange);
      // A reference with no other keyword beside it is its target.
      expect(request(at(ref), rule('large'), components, components)).toEqual(noChange);
      const described = { ...ref, description: 'A size.' };
      expect(request(at(described), at({ ...described, default: 'large' }), components, components)).toEqual(noChange);
    }
    // The same for a target that has a reference inside, and for a target that names itself.
    const box = { $ref: '#/components/schemas/Box' };
    const node = { $ref: '#/components/schemas/Node' };
    const nested = {
      ...doc,
      components: {
        schemas: { Size: size('medium'), Box: fields({ size: ref, box }), Node: list({ contains: node }) },
      },
    };
    for (const [, at] of tests) {
      for (const target of [box, node]) {
        expect(request(at(target), at({ ...target, default: 'large' }), nested, nested)).toEqual(noChange);
        expect(request(at(target), at({ ...target, default: 'large', maxProperties: 1 }), nested, nested)).not.toEqual(
          noChange,
        );
      }
    }
  });

  it('follows a component that names itself inside its own rule', () => {
    const node = { $ref: '#/components/schemas/Node' };
    const components = (value: string) => ({
      ...doc,
      components: { schemas: { Node: list({ contains: node, default: [value] }) } },
    });
    const [before, after] = [components('small'), components('large')];
    expect(request(list({ items: node }), list({ items: node }), before, after)).toEqual(noChange);
    expect(request(fields({ tree: node }), fields({ tree: node }), before, after)).toEqual(breaking);
  });

  it('reads a condition with a changed default as the same condition for the names that it evaluates', () => {
    const closed = (value: string) =>
      fields(
        { kind: size() },
        {
          if: fields({ kind: { const: 'a', default: value } }),
          ...thenRule(fields({ size: size() })),
          unevaluatedProperties: false,
        },
      );
    expect(request(closed('small'), closed('large'))).toEqual(noChange);
    expect(schemaVerdict(doc, closed('small'), doc, closed('large'), 'response')).toBeUndefined();
    expect(
      constraintsShift(
        { constraints: extractConstraints(closed('small')) },
        { constraints: extractConstraints(closed('large')) },
      ),
    ).toBeUndefined();
    // Another condition evaluates other objects.
    const other = { ...closed('small'), if: fields({ kind: { const: 'b', default: 'small' } }) };
    expect(request(closed('small'), other)).toEqual(breaking);
  });

  it('applies the rule to each parameter location and to parameter content', () => {
    const verdicts = (before: Schema, after: Schema) => [
      parameterVerdict(doc, before, doc, after, 'request'),
      parameterVerdict(doc, after, doc, before, 'request'),
    ];
    for (const schema of [
      (value: string) => list({ contains: size(value) }),
      (value: string) => ({ type: 'object', propertyNames: size(value) }),
      (value: string) => ({ type: 'string', not: { const: 'x', default: value } }),
    ]) {
      for (const value of [
        (preset: string) => ({ schema: schema(preset) }),
        (preset: string) => ({ content: { 'application/json': { schema: schema(preset) } } }),
      ]) {
        for (const location of ['query', 'header', 'cookie']) {
          const parameter = (preset: string, required = false) => ({ ...value(preset), in: location, required });
          expect(verdicts(parameter('small'), parameter('large'))).toEqual(noChange);
          expect(verdicts(parameter('small', true), parameter('large', true))).toEqual(noChange);
        }
        const path = (preset: string) => ({ ...value(preset), in: 'path', required: true });
        expect(verdicts(path('small'), path('large'))).toEqual(noChange);
      }
    }
  });

  it('reads the rule the same way in an OpenAPI 3.0 document', () => {
    const old = { openapi: '3.0.3', components: { schemas: { Size: size('small') } } };
    const next = { openapi: '3.0.3', components: { schemas: { Size: size('large') } } };
    const ref = { $ref: '#/components/schemas/Size' };
    for (const rule of [
      { type: 'string', not: ref },
      { type: 'string', not: { allOf: [ref] } },
      list({ contains: ref }),
    ]) {
      expect(request(rule, rule, old, next)).toEqual(noChange);
      expect(request(fields({ tags: rule, size: ref }), fields({ tags: rule, size: ref }), old, next)).toEqual(
        breaking,
      );
    }
  });
});

describe('defaults inside a rule in the SDK report (#1066)', () => {
  const shift = (before: Schema, after: Schema) =>
    constraintsShift({ constraints: extractConstraints(before) }, { constraints: extractConstraints(after) });

  it.each([
    ['contains', (value: Schema) => list({ contains: value })],
    ['propertyNames', (value: Schema) => ({ type: 'object', propertyNames: value })],
    ['not', (value: Schema) => ({ type: 'string', not: value })],
    ['if', (value: Schema) => ({ type: 'string', if: value, ...thenRule({ minLength: 1 }) })],
    ['unevaluatedProperties', (value: Schema) => ({ type: 'object', unevaluatedProperties: value })],
    ['unevaluatedProperties in its own allOf member', (value: Schema) => alone(value)],
    [
      'unevaluatedItems',
      (value: Schema) => list({ prefixItems: [integer], contains: { type: 'boolean' }, unevaluatedItems: value }),
    ],
    ['a contains that exempts items', (value: Schema) => list({ contains: value, unevaluatedItems: false })],
    [
      'a rule of a second allOf member',
      (value: Schema) => ({ allOf: [list({ contains: integer }), { contains: value }] }),
    ],
  ] as const)('has no entry for a default on %s', (_, at) => {
    expect(shift(at(size('small')), at(size('large')))).toBeUndefined();
    expect(shift(at(size()), at(size('large')))).toBeUndefined();
    expect(shift(at({ oneOf: [size('small'), integer] }), at({ oneOf: [size('large'), integer] }))).toBeUndefined();
  });

  it('has no entry for a rule that gets a default as its only keyword', () => {
    const only = { default: 'small' };
    expect(shift(list({ contains: true }), list({ contains: only }))).toBeUndefined();
    expect(shift({ type: 'object', propertyNames: true }, { type: 'object', propertyNames: only })).toBeUndefined();
    expect(shift(list({ contains: list({ items: {} }) }), list({ contains: list({ items: only }) }))).toBeUndefined();
  });

  it('prints the rule as the document wrote it beside another edit', () => {
    const matcher = (value: Schema) => list({ contains: value });
    expect(shift(matcher(size('small')), matcher({ ...integer, default: 'large' }))).toEqual({
      oldConstraints: { contains: size('small') },
      newConstraints: { contains: { ...integer, default: 'large' } },
      details: 'contains {"default":"small","type":"string"} → {"default":"large","type":"integer"}',
      tightened: true,
      widensResponse: true,
    });
    // A default is not in the text of the keyword that changed beside it.
    expect(shift(matcher(size('small')), { ...matcher(size('large')), minContains: 2 })).toMatchObject({
      details: 'minContains <unset> → 2',
      tightened: true,
    });
  });

  it('keeps the default of an optional field of an unevaluated value, and of a then rule', () => {
    const value = (preset: string) => ({ type: 'object', unevaluatedProperties: fields({ size: size(preset) }) });
    expect(shift(value('small'), value('large'))).toMatchObject({ tightened: true, widensResponse: true });
    const branch = (preset: string) => ({ type: 'object', ...when(thenRule(fields({ size: size(preset) }))) });
    expect(shift(branch('small'), branch('large'))).toMatchObject({ tightened: true, widensResponse: true });
  });

  it('judges the limits in the two directions without the defaults of a test', () => {
    const cats = (value: string, rest: Schema = {}) => ({ contains: size(value), ...rest });
    expect(constraintsTightened(cats('small'), cats('large'))).toBe(false);
    expect(constraintsTightened(cats('small', { minContains: 2 }), cats('large', { minContains: 1 }))).toBe(false);
    expect(constraintsTightened(cats('small', { minContains: 1 }), cats('large', { minContains: 2 }))).toBe(true);
    expect(constraintsTightened({ not: size('small') }, { not: size('large') })).toBe(false);
    expect(constraintsTightened({ propertyNames: size('small') }, { propertyNames: size('large') })).toBe(false);
    expect(constraintsTightened({ unevaluatedProperties: size('small') }, { unevaluatedProperties: size() })).toBe(
      false,
    );
  });
});

describe.each(['3.0.3', '3.1.0'])('reports for a default inside a rule (%s, #1066)', (openapi) => {
  async function load(paths: Schema, rest: Schema = {}) {
    const document = { openapi, info: { title: 'Pets', version: '1' }, paths, ...rest };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
      transformSpec: () => document,
    });
    return { doc: document, spec };
  }
  const ok = { 204: { description: 'OK' } };
  const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
  const pet = { $ref: '#/components/schemas/Pet' };
  const components = (schema: unknown) => ({ components: { schemas: { Pet: schema } } });
  const post = (schema: unknown) =>
    load(
      { '/pets': { post: { operationId: 'createPet', requestBody: { required: true, ...json(pet) }, responses: ok } } },
      components(schema),
    );
  const read = (schema: unknown) =>
    load(
      { '/pets': { get: { operationId: 'listPets', responses: { 200: { description: 'OK', ...json(pet) } } } } },
      components(schema),
    );
  const get = (parameter: Schema) =>
    load({
      '/pets': { get: { operationId: 'listPets', parameters: [{ name: 'tags', ...parameter }], responses: ok } },
    });
  async function changes(before: ReturnType<typeof load>, after: ReturnType<typeof load>) {
    const [old, next] = [await before, await after];
    return {
      wire: [diffWire(old, next, true).changes, diffWire(next, old, true).changes],
      sdk: [diffSpecs(old.spec, next.spec).changes, diffSpecs(next.spec, old.spec).changes],
    };
  }
  const none = { wire: [[], []], sdk: [[], []] };
  const excluded = (value: string) => ({ type: 'string', not: { enum: ['x'], default: value } });

  it('has no entry for a request in the two reports', async () => {
    const body = (value: string) => post(fields({ tag: excluded(value) }));
    expect(await changes(body('small'), body('large'))).toEqual(none);
    for (const required of [true, false]) {
      const query = (value: string) => get({ in: 'query', required, schema: excluded(value) });
      expect(await changes(query('small'), query('large'))).toEqual(none);
    }
  });

  it('counts the edit as documentation on a response, with no entry in the SDK report', async () => {
    const body = (value: string) => read(fields({ tag: excluded(value) }));
    const pointer = '/components/schemas/Pet/properties/tag/not/default';
    const entry = {
      kind: 'documentation-changed',
      operation: 'GET /pets',
      classification: 'documentation',
      keyword: 'default',
      oldPointer: pointer,
      newPointer: pointer,
    };
    expect(await changes(body('small'), body('large'))).toEqual({ wire: [[entry], [entry]], sdk: [[], []] });
  });

  it('lists only the other edit beside a changed default', async () => {
    const body = (value: string, name: Schema) => post(fields({ tag: excluded(value), name }));
    const { wire } = await changes(body('small', size()), body('large', size(undefined, { maxLength: 5 })));
    const entry = { kind: 'request-body-changed', operation: 'POST /pets', keyword: 'maxLength' };
    const pointer = '/components/schemas/Pet/properties/name/maxLength';
    expect(wire).toEqual([
      [{ ...entry, classification: 'breaking', newPointer: pointer }],
      [{ ...entry, classification: 'additive', oldPointer: pointer }],
    ]);
  });
});

describe('reports for a default inside a rule of OpenAPI 3.1 (#1066)', () => {
  async function load(schema: unknown, site: 'request' | 'response') {
    const content = { content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } };
    const document = {
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1' },
      paths: {
        '/pets': {
          post: {
            operationId: 'createPet',
            ...(site === 'request' && { requestBody: { required: true, ...content } }),
            responses: { 200: { description: 'OK', ...(site === 'response' && content) } },
          },
        },
      },
      components: { schemas: { Pet: schema } },
    };
    const spec = await parseSpec(resolve(import.meta.dirname, '../fixtures/minimal.yml'), {
      transformSpec: () => document,
    });
    return { doc: document, spec };
  }
  const rules: [string, (value: Schema) => Schema][] = [
    ['contains', (value) => fields({ meta: list({ contains: value }) })],
    ['propertyNames', (value) => fields({ meta: { type: 'object', propertyNames: value } })],
    ['unevaluatedProperties', (value) => fields({ meta: { type: 'object', unevaluatedProperties: value } })],
    ['unevaluatedProperties of the model', (value) => fields({ name: size() }, { unevaluatedProperties: value })],
    ['unevaluatedProperties in its own allOf member', (value) => alone(value)],
  ];

  it.each(rules)('has no SDK entry for a default on %s, on a request and on a response', async (_, at) => {
    for (const site of ['request', 'response'] as const) {
      const [old, next] = [await load(at(size('small')), site), await load(at(size('large')), site)];
      expect(diffSpecs(old.spec, next.spec).changes).toEqual([]);
      expect(diffSpecs(next.spec, old.spec).changes).toEqual([]);
      const wire = [diffWire(old, next, true).changes, diffWire(next, old, true).changes];
      for (const entries of wire) {
        expect(entries.map((entry) => entry.classification)).toEqual(site === 'response' ? ['documentation'] : []);
      }
    }
  });

  it('keeps the SDK entry for another edit of the rule', async () => {
    const at = rules[2][1];
    const [old, next] = [
      await load(at(size('small')), 'request'),
      await load(at({ ...integer, default: 1 }), 'request'),
    ];
    const [change] = diffSpecs(old.spec, next.spec).changes;
    expect(change).toMatchObject({
      kind: 'model-modified',
      classification: 'breaking',
      fieldChanges: [
        {
          kind: 'field-constraints-changed',
          classification: 'breaking',
          details: 'unevaluatedProperties {"default":"small","type":"string"} → {"default":1,"type":"integer"}',
        },
      ],
    });
  });
});
