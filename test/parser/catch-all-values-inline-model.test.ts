import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { extractInlineModelsFromSchemas, type FieldInlineModelGroup } from '../../src/parser/inline-models.js';
import type { SchemaObject } from '../../src/parser/schemas.js';
import { isCatchAllField } from '../../src/ir/body-field.js';
import { assignModelsToServices } from '../../src/ir/types.js';
import { buildDirectionIndex, directionOf } from '../../src/differ/direction.js';
import type { ApiSpec, Model, TypeRef } from '../../src/ir/types.js';

/**
 * The `additionalProperties` schema of a component is the catch-all field
 * of its model. The model reader types the values of that field, and each
 * inline schema among them gets a name (`PaletteAdditionalProperty`). The
 * field pass built the models of the properties only, so the IR named a
 * model that it did not have, and the parser gave the warning `Unresolved
 * model reference` (#863). The field pass now reads the values as it reads
 * the values of a map property.
 */

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

let warn: MockInstance;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});
const warnings = (): string[] => warn.mock.calls.map(([m]) => String(m));

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-catch-all-values-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

type Doc = Record<string, unknown>;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const ok = (schema: unknown) => ({ description: 'OK', content: { 'application/json': { schema } } });
const label = (): Doc => ({ type: 'object', properties: { color: { type: 'string' } } });
const point = (): Doc => ({ type: 'object', properties: { x: { type: 'integer' } } });
const levels = (...values: string[]): Doc => ({ type: 'string', enum: values });
const mapOf = (values: unknown): Doc => ({ type: 'object', additionalProperties: values });

/** A document that returns each component of `schemas` from a `GET` of its own. */
const document = (schemas: Doc, openapi = '3.1.0', paths: Doc = {}): Doc => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    ...Object.fromEntries(
      Object.keys(schemas).map((name) => [
        `/${name.toLowerCase()}`,
        { get: { operationId: `get${name}`, responses: { '200': ok(ref(name)) } } },
      ]),
    ),
    ...paths,
  },
  components: { schemas },
});

const show = (type: TypeRef): string => {
  switch (type.kind) {
    case 'primitive':
      return type.type;
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'nullable':
      return `${show(type.inner)} | null`;
    case 'union':
      return `(${type.variants.map(show).join(' | ')})`;
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return `literal ${JSON.stringify(type.value)}`;
  }
};
const showModel = (model: Model): string =>
  `${model.name} { ${model.fields.map((field) => `${field.name}: ${show(field.type)}`).join(', ')} }`;
/** The models and the enums of the spec, one line for each. */
const summary = (spec: ApiSpec): string[] => [
  ...spec.models.map(showModel),
  ...spec.enums.map((e) => `enum ${e.name}(${e.values.map((v) => v.value).join('|')})`),
];
const model = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
/** The type of the values of the catch-all field of the model `name`. */
const catchAllValues = (spec: ApiSpec, name: string): TypeRef | undefined => {
  const field = model(spec, name)?.fields.find(isCatchAllField);
  return field?.type.kind === 'map' ? field.type.valueType : undefined;
};
/** The type of the values of the map property `property` of the model `name`. */
const mapValues = (spec: ApiSpec, name: string, property: string): TypeRef | undefined => {
  const type = model(spec, name)?.fields.find((field) => field.name === property && !isCatchAllField(field))?.type;
  return type?.kind === 'map' ? type.valueType : undefined;
};
/** Each model but the component `name`, and each enum. */
const others = (spec: ApiSpec, name: string) => ({
  models: spec.models.filter((m) => m.name !== name),
  enums: spec.enums,
});

describe('the issue: an inline object as the values of a catch-all field', () => {
  const schemas = (): Doc => ({
    Palette: mapOf(label()),
    Note: {
      type: 'object',
      properties: { title: { type: 'string' }, tags: mapOf(label()) },
      additionalProperties: label(),
    },
  });

  it('builds the model of the values, with and without `properties` beside them', async () => {
    const spec = await parse(document(schemas()));
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Palette { additionalProperties: map<PaletteAdditionalProperty> }",
        "Note { title: string, tags: map<NoteTags>, additionalProperties: map<NoteAdditionalProperty> }",
        "PaletteAdditionalProperty { color: string }",
        "NoteTags { color: string }",
        "NoteAdditionalProperty { color: string }",
      ]
    `);
    expect(warnings()).toEqual([]);
  });

  it('gives the model each thing that the model of a map property has', async () => {
    const spec = await parse(document(schemas()));
    // The models are equal, name apart: the two are built from the same inline object.
    const { name: _tags, ...tags } = model(spec, 'NoteTags')!;
    const { name: _values, ...values } = model(spec, 'NoteAdditionalProperty')!;
    expect(values).toEqual(tags);
    // Each pass that walks the models from the operations finds the two the same way.
    const services = assignModelsToServices(spec.models, spec.services);
    expect(services.get('NoteAdditionalProperty')).toBe(services.get('NoteTags'));
    expect(services.get('PaletteAdditionalProperty')).toBe(services.get('Palette'));
    const directions = buildDirectionIndex(spec);
    expect(directionOf(directions, 'NoteAdditionalProperty')).toBe(directionOf(directions, 'NoteTags'));
    expect(directionOf(directions, 'PaletteAdditionalProperty')).toBe('response');
  });

  it('builds the models in a direct call of the field pass, and marks the group', () => {
    const groups: FieldInlineModelGroup[] = [];
    const models = extractInlineModelsFromSchemas(schemas() as Record<string, SchemaObject>, groups);
    expect(models.map((m) => m.name)).toEqual(['PaletteAdditionalProperty', 'NoteTags', 'NoteAdditionalProperty']);
    // One group for each field, in field order. The group of the catch-all field has the mark.
    expect(
      groups.map(({ parentName, fieldName, catchAll, models: own }) => [
        parentName,
        fieldName,
        catchAll === true,
        own.map((m) => m.name),
      ]),
    ).toEqual([
      ['Palette', 'additionalProperties', true, ['PaletteAdditionalProperty']],
      ['Note', 'title', false, []],
      ['Note', 'tags', false, ['NoteTags']],
      ['Note', 'additionalProperties', true, ['NoteAdditionalProperty']],
    ]);
  });
});

/** Each shape of the values that names a model or an enum, and some that name none. */
const VALUE_SHAPES: Array<[string, () => unknown]> = [
  ['an inline object', label],
  [
    'an inline object that nests an object, an array of objects and an enum',
    () => ({
      type: 'object',
      properties: { origin: point(), stops: { type: 'array', items: point() }, level: levels('low', 'high') },
    }),
  ],
  ['an array of inline objects', () => ({ type: 'array', items: label() })],
  ['an array of arrays of inline objects', () => ({ type: 'array', items: { type: 'array', items: label() } })],
  ['a `oneOf` of two inline objects', () => ({ oneOf: [label(), point()] })],
  ['an `anyOf` of two inline objects', () => ({ anyOf: [label(), point()] })],
  [
    'a `oneOf` of titled objects that pin one property',
    () => ({
      oneOf: [
        { title: 'Circle', type: 'object', properties: { kind: { const: 'circle' }, radius: { type: 'number' } } },
        { title: 'Square', type: 'object', properties: { kind: { const: 'square' }, side: { type: 'number' } } },
      ],
    }),
  ],
  [
    'a `oneOf` of an object, an array of objects, an enum and a nested union',
    () => ({ oneOf: [label(), { type: 'array', items: point() }, levels('a', 'b'), { anyOf: [point(), label()] }] }),
  ],
  ['a nested map of inline objects', () => mapOf(label())],
  ['a nullable object (type list)', () => ({ ...label(), type: ['object', 'null'] })],
  ['a `oneOf` of an object and `null`', () => ({ oneOf: [label(), { type: 'null' }] })],
  ['an `allOf` merge of a `$ref` and an inline object', () => ({ allOf: [ref('Base'), label()] })],
  ['an `allOf` of one inline object', () => ({ allOf: [label()] })],
  ['an inline enum', () => levels('low', 'high')],
  ['a `oneOf` of string consts', () => ({ oneOf: [{ const: 'low' }, { const: 'high' }] })],
  ['an object that is also a string (type list)', () => ({ ...label(), type: ['object', 'string'] })],
  ['an inline object with a catch-all of its own', () => ({ ...label(), additionalProperties: point() })],
  ['a `$ref` to a model', () => ref('Base')],
  ['an array of a `$ref`', () => ({ type: 'array', items: ref('Base') })],
  ['a string', () => ({ type: 'string' })],
];
const Base = (): Doc => ({ type: 'object', properties: { id: { type: 'string' } } });

/** The names that the types of the spec name and that no model or enum of the spec has. */
function dangling(spec: ApiSpec): string[] {
  const known = new Set([...spec.models, ...spec.enums].map(({ name }) => name));
  const named = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value !== 'object' || value === null) return;
    const node = value as { kind?: unknown; name?: unknown };
    if ((node.kind === 'model' || node.kind === 'enum') && typeof node.name === 'string') named.add(node.name);
    Object.values(value).forEach(visit);
  };
  visit([spec.models, spec.services]);
  return [...named].filter((name) => !known.has(name));
}

describe('the values of a catch-all field are read as the values of a map property are', () => {
  it.each(VALUE_SHAPES)('each name in the type has its model or its enum: %s', async (_label, values) => {
    const spec = await parse(
      document({ Base: Base(), Holder: mapOf(values()), Beside: { ...Base(), additionalProperties: values() } }),
    );
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
    // The same values beside `properties` have the same type and the same models, under the name of that component.
    const renamed = (text: string): string => text.replaceAll('Beside', 'Holder');
    expect(renamed(JSON.stringify(catchAllValues(spec, 'Beside')))).toBe(
      JSON.stringify(catchAllValues(spec, 'Holder')),
    );
    const under = (prefix: string): Model[] =>
      spec.models.filter((m) => m.name.startsWith(`${prefix}AdditionalPropert`));
    expect(renamed(JSON.stringify(under('Beside')))).toBe(JSON.stringify(under('Holder')));
  });

  // The twin of `Holder: { type: object, additionalProperties: V }` is a property that is a map of `V`.
  // The type of the values and the models behind them are equal, when the name prefix is replaced.
  it.each(VALUE_SHAPES)(
    'a map property named `additionalProperties` gives the same type and models: %s',
    async (_label, values) => {
      const holder = await parse(document({ Base: Base(), Holder: mapOf(values()) }));
      const twin = await parse(
        document({ Base: Base(), Twin: { type: 'object', properties: { additionalProperties: mapOf(values()) } } }),
      );
      const ofHolder = (text: string): string => text.replaceAll('Holder', 'Twin');
      expect(ofHolder(JSON.stringify(catchAllValues(holder, 'Holder')))).toBe(
        JSON.stringify(mapValues(twin, 'Twin', 'additionalProperties')),
      );
      expect(ofHolder(JSON.stringify(others(holder, 'Holder')))).toBe(JSON.stringify(others(twin, 'Twin')));
      expect(warnings()).toEqual([]);
    },
  );

  // A model has the singular of the field name and an enum keeps the plural: `HolderAdditionalProperty`,
  // `HolderAdditionalProperties`. So the other property has a name with the two forms also (`extras`). With
  // one form (`extra`), an inline object and an inline enum in one union mint one name, and the enum steps.
  it.each(VALUE_SHAPES)('a map property named `extras` gives the same type and models: %s', async (_label, values) => {
    const holder = await parse(document({ Base: Base(), Holder: mapOf(values()) }));
    const twin = await parse(
      document({ Base: Base(), Other: { type: 'object', properties: { extras: mapOf(values()) } } }),
    );
    const ofHolder = (text: string): string =>
      text.replaceAll('HolderAdditionalProperties', 'OtherExtras').replaceAll('HolderAdditionalProperty', 'OtherExtra');
    expect(ofHolder(JSON.stringify(catchAllValues(holder, 'Holder')))).toBe(
      JSON.stringify(mapValues(twin, 'Other', 'extras')),
    );
    expect(ofHolder(JSON.stringify(others(holder, 'Holder')))).toBe(JSON.stringify(others(twin, 'Other')));
    expect(warnings()).toEqual([]);
  });

  it('names the models from the component and the name of the field', async () => {
    const spec = await parse(
      document({
        Base: Base(),
        Rows: mapOf({ type: 'array', items: label() }),
        Either: mapOf({ oneOf: [label(), point()] }),
        Mixed: mapOf({ oneOf: [label(), { type: 'array', items: point() }, levels('a', 'b')] }),
        Grade: mapOf(levels('low', 'high')),
        Nested: mapOf(mapOf(label())),
        Maybe: mapOf({ ...label(), type: ['object', 'null'] }),
        Merged: mapOf({ allOf: [ref('Base'), label()] }),
      }),
    );
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Base { id: string }",
        "Rows { additionalProperties: map<RowsAdditionalProperty[]> }",
        "Either { additionalProperties: map<(EitherAdditionalProperty | EitherAdditionalPropertyWithX)> }",
        "Mixed { additionalProperties: map<(MixedAdditionalProperty | MixedAdditionalPropertiesItem[] | enum MixedAdditionalProperties)> }",
        "Grade { additionalProperties: map<enum GradeAdditionalProperties> }",
        "Nested { additionalProperties: map<map<NestedAdditionalProperty>> }",
        "Maybe { additionalProperties: map<MaybeAdditionalProperty | null> }",
        "Merged { additionalProperties: map<MergedAdditionalProperty> }",
        "RowsAdditionalProperty { color: string }",
        "EitherAdditionalProperty { color: string }",
        "EitherAdditionalPropertyWithX { x: integer }",
        "MixedAdditionalProperty { color: string }",
        "MixedAdditionalPropertiesItem { x: integer }",
        "NestedAdditionalProperty { color: string }",
        "MaybeAdditionalProperty { color: string }",
        "MergedAdditionalProperty { id: string, color: string }",
        "enum MixedAdditionalProperties(a|b)",
        "enum GradeAdditionalProperties(low|high)",
      ]
    `);
    expect(warnings()).toEqual([]);
  });

  it('reads `nullable: true` on the values in an OAS 3.0 document', async () => {
    const spec = await parse(document({ Maybe: mapOf({ ...label(), nullable: true }) }, '3.0.3'));
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Maybe { additionalProperties: map<MaybeAdditionalProperty | null> }",
        "MaybeAdditionalProperty { color: string }",
      ]
    `);
    expect(warnings()).toEqual([]);
  });
});

describe('the catch-all field of a composed component', () => {
  it.each<[string, Doc]>([
    ['beside an `allOf` of a `$ref`', { allOf: [ref('Base')], additionalProperties: label() }],
    ['beside an annotating `allOf` member', { ...mapOf(label()), allOf: [{ description: 'A card.' }] }],
    ['in the one typing member of an `allOf`', { allOf: [mapOf(label()), { description: 'A card.' }] }],
    ['in an `allOf` inside an `allOf`', { allOf: [{ allOf: [mapOf(label())] }, { description: 'A card.' }] }],
  ])('builds the model of the values: %s', async (_label, Card) => {
    const spec = await parse(document({ Base: Base(), Card }));
    expect(show(catchAllValues(spec, 'Card')!)).toBe('CardAdditionalProperty');
    expect(showModel(model(spec, 'CardAdditionalProperty')!)).toBe('CardAdditionalProperty { color: string }');
    expect(warnings()).toEqual([]);
  });
});

describe('a property of the component that mints the name of the values', () => {
  // The catch-all is no property, so a property with its name is a sibling too.
  it.each<[string, Doc]>([
    ['an object property named `additionalProperties`', { additionalProperties: point() }],
    ['an object property named `additional_property`', { additional_property: point() }],
    ['a map property named `additional_properties`', { additional_properties: mapOf(point()) }],
    ['an array property named `additional_properties`', { additional_properties: { type: 'array', items: point() } }],
  ])('the values step as the values of a map do: %s', async (_label, properties) => {
    const spec = await parse(document({ Note: { type: 'object', properties, additionalProperties: label() } }));
    expect(show(catchAllValues(spec, 'Note')!)).toBe('NoteAdditionalPropertiesValue');
    expect(showModel(model(spec, 'NoteAdditionalPropertiesValue')!)).toBe(
      'NoteAdditionalPropertiesValue { color: string }',
    );
    // The model of the property keeps the name and its own fields.
    expect(showModel(model(spec, 'NoteAdditionalProperty')!)).toBe('NoteAdditionalProperty { x: integer }');
    expect(warnings()).toEqual([]);
  });

  it('keeps one model for each of the two fields named `additionalProperties`', async () => {
    const spec = await parse(
      document({
        Note: { type: 'object', properties: { additionalProperties: point() }, additionalProperties: label() },
      }),
    );
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Note { additionalProperties: NoteAdditionalProperty, additionalProperties: map<NoteAdditionalPropertiesValue> }",
        "NoteAdditionalProperty { x: integer }",
        "NoteAdditionalPropertiesValue { color: string }",
      ]
    `);
  });

  it.each<[string, Doc]>([
    ['named `additionalProperties`', { additionalProperties: label() }],
    ['named `additional_property`', { additional_property: label() }],
  ])('an object property of the identical shape shares its model: %s', async (_label, properties) => {
    const spec = await parse(document({ Note: { type: 'object', properties, additionalProperties: label() } }));
    expect(show(catchAllValues(spec, 'Note')!)).toBe('NoteAdditionalProperty');
    expect(spec.models.map((m) => m.name)).toEqual(['Note', 'NoteAdditionalProperty']);
    expect(warnings()).toEqual([]);
  });

  it('an inline enum steps off the enum of a property', async () => {
    const spec = await parse(
      document({
        Note: {
          type: 'object',
          properties: { additional_properties: levels('a', 'b') },
          additionalProperties: levels('low', 'high'),
        },
      }),
    );
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Note { additional_properties: enum NoteAdditionalProperties, additionalProperties: map<enum NoteAdditionalPropertiesValue> }",
        "enum NoteAdditionalProperties(a|b)",
        "enum NoteAdditionalPropertiesValue(low|high)",
      ]
    `);
    expect(warnings()).toEqual([]);
  });

  it('a variant of a union in the values does not take the name of the model of a property', async () => {
    const spec = await parse(
      document({
        Note: {
          type: 'object',
          properties: { additional_property_with_x: label() },
          additionalProperties: { oneOf: [label(), point()] },
        },
      }),
    );
    // Without the property, the second variant is `NoteAdditionalPropertyWithX`.
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Note { additional_property_with_x: NoteAdditionalPropertyWithX, additionalProperties: map<(NoteAdditionalPropertiesValue | NoteAdditionalPropertiesValueWithX)> }",
        "NoteAdditionalPropertyWithX { color: string }",
        "NoteAdditionalPropertiesValue { color: string }",
        "NoteAdditionalPropertiesValueWithX { x: integer }",
      ]
    `);
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('gives the same names as a map property named `additionalProperties` beside the same sibling', async () => {
    const sibling = { additional_property: point() };
    const holder = await parse(
      document({ Holder: { type: 'object', properties: sibling, additionalProperties: label() } }),
    );
    const twin = await parse(
      document({ Twin: { type: 'object', properties: { ...sibling, additionalProperties: mapOf(label()) } } }),
    );
    expect(show(catchAllValues(holder, 'Holder')!)).toBe('HolderAdditionalPropertiesValue');
    expect(JSON.stringify(catchAllValues(holder, 'Holder')).replaceAll('Holder', 'Twin')).toBe(
      JSON.stringify(mapValues(twin, 'Twin', 'additionalProperties')),
    );
    expect(JSON.stringify(others(holder, 'Holder')).replaceAll('Holder', 'Twin')).toBe(
      JSON.stringify(others(twin, 'Twin')),
    );
  });
});

describe('a component that has the name of the model of the values', () => {
  it('keeps its name, and the values take a numbered name, when the shapes are different', async () => {
    const spec = await parse(document({ Palette: mapOf(label()), PaletteAdditionalProperty: point() }));
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Palette { additionalProperties: map<PaletteAdditionalProperty2> }",
        "PaletteAdditionalProperty { x: integer }",
        "PaletteAdditionalProperty2 { color: string }",
      ]
    `);
    expect(warnings()).toMatchInlineSnapshot(`
      [
        "[oagen] Renamed inline model "PaletteAdditionalProperty" → "PaletteAdditionalProperty2": its shape differs from component schema "PaletteAdditionalProperty"",
      ]
    `);
  });

  it('is the type of the values when it admits their shape', async () => {
    const spec = await parse(document({ Palette: mapOf(label()), PaletteAdditionalProperty: label() }));
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Palette { additionalProperties: map<PaletteAdditionalProperty> }",
        "PaletteAdditionalProperty { color: string }",
      ]
    `);
    expect(warnings()).toEqual([]);
  });
});

describe('a field of another component that mints the name of the values', () => {
  // The values of `Holder` and the values of the map `HolderAdditional.properties` both mint
  // `HolderAdditionalProperty`. The schema pass lifts neither, so no model owns the name.
  const HolderAdditional = { type: 'object', properties: { properties: mapOf(point()) } };
  const wide = { type: 'object', properties: { color: { type: 'string' }, tone: { type: 'string' } } };

  it.each<[string, Doc]>([
    ['the component with the catch-all is first', { Holder: mapOf(label()), HolderAdditional }],
    ['the component with the catch-all is last', { HolderAdditional, Holder: mapOf(label()) }],
    ['the values have more fields', { Holder: mapOf(wide), HolderAdditional }],
  ])('the model of that field keeps the name, as before the values had a model: %s', async (_label, schemas) => {
    const spec = await parse(document(schemas));
    expect(showModel(model(spec, 'HolderAdditional')!)).toBe(
      'HolderAdditional { properties: map<HolderAdditionalProperty> }',
    );
    expect(showModel(model(spec, 'HolderAdditionalProperty')!)).toBe('HolderAdditionalProperty { x: integer }');
    // The values keep the type that they had, and the parser now reports the two definitions.
    expect(show(catchAllValues(spec, 'Holder')!)).toBe('HolderAdditionalProperty');
    expect(warnings()).toEqual([
      expect.stringMatching(
        /^\[oagen\] Warning: Inline model "HolderAdditionalProperty" has more than one definition .* keeping the one that is not the values of a catch-all field$/,
      ),
    ]);
  });

  it('a model that the schema pass lifts keeps the name, and the values take a numbered name', async () => {
    const spec = await parse(
      document({
        Holder: mapOf(label()),
        HolderAdditional: { type: 'object', properties: { property: point() } },
      }),
    );
    expect(summary(spec)).toMatchInlineSnapshot(`
      [
        "Holder { additionalProperties: map<HolderAdditionalProperty2> }",
        "HolderAdditional { property: HolderAdditionalProperty }",
        "HolderAdditionalProperty { x: integer }",
        "HolderAdditionalProperty2 { color: string }",
      ]
    `);
    expect(warnings()).toMatchInlineSnapshot(`
      [
        "[oagen] Renamed inline model "HolderAdditionalProperty" → "HolderAdditionalProperty2": its shape differs from component schema "HolderAdditionalProperty"",
      ]
    `);
  });
});

describe('a JSON Pointer into the values of a catch-all field', () => {
  it('names the model of the values, and reads a property of that model', async () => {
    const spec = await parse(
      document({ Palette: mapOf(label()) }, '3.1.0', {
        '/value': {
          get: {
            operationId: 'getValue',
            responses: { '200': ok({ $ref: '#/components/schemas/Palette/additionalProperties' }) },
          },
        },
        '/color': {
          get: {
            operationId: 'getColor',
            responses: {
              '200': ok({
                type: 'object',
                properties: { color: { $ref: '#/components/schemas/Palette/additionalProperties/properties/color' } },
              }),
            },
          },
        },
      }),
    );
    const responses = spec.services.flatMap((service) =>
      service.operations.map((op) => `${op.name}: ${show(op.response)}`),
    );
    expect(responses).toMatchInlineSnapshot(`
      [
        "getPalette: Palette",
        "getValue: PaletteAdditionalProperty",
        "getColor: GetColorResponse",
      ]
    `);
    expect(showModel(model(spec, 'GetColorResponse')!)).toBe('GetColorResponse { color: string }');
    expect(warnings()).toEqual([]);
  });
});

describe('a component that builds no model', () => {
  // The keyword `additionalProperties` gives such a component no catch-all field, so the field pass builds nothing for it.
  it.each<[string, Doc]>([
    ['an enum component', { type: 'string', enum: ['a', 'b'], additionalProperties: label() }],
    ['an array component', { type: 'array', items: { type: 'string' }, additionalProperties: label() }],
    ['a primitive component', { type: 'string', additionalProperties: label() }],
  ])('gets no model for the values: %s', async (_label, Thing) => {
    const spec = await parse(document({ Thing, Holder: { type: 'object', properties: { thing: ref('Thing') } } }));
    expect(spec.models.map((m) => m.name)).toEqual(['Holder']);
    expect(extractInlineModelsFromSchemas({ Thing })).toEqual([]);
  });
});

describe('values that the field pass cannot read as written', () => {
  // No reader went below the values before, so a keyword there that a reader cannot read did not stop
  // the parse. Such values keep that reading: the parser types them, builds no model and reports the name.
  it.each<[string, Doc]>([
    ['an `enum` that is no list, on a property', { kind: { type: 'string', enum: 'cat' } }],
    [
      'a discriminator mapping to a number, on a property',
      { shape: { oneOf: [label(), point()], discriminator: { propertyName: 'kind', mapping: { a: 5 } } } },
    ],
  ])('keep the reading that they had: %s', async (_label, properties) => {
    const values = { type: 'object', properties };
    const spec = await parse(
      document({
        Palette: mapOf(values),
        Note: { type: 'object', properties: { title: { type: 'string' } }, additionalProperties: values },
      }),
    );
    expect(summary(spec)).toEqual([
      'Palette { additionalProperties: map<PaletteAdditionalProperty> }',
      'Note { title: string, additionalProperties: map<NoteAdditionalProperty> }',
    ]);
    expect(warnings()).toEqual([
      '[oagen] Warning: Unresolved model reference "PaletteAdditionalProperty" (context: Palette.additionalProperties)',
      '[oagen] Warning: Unresolved model reference "NoteAdditionalProperty" (context: Note.additionalProperties)',
    ]);
  });
});
