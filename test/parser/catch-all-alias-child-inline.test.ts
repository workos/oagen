import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { CATCH_ALL_FIELD_DESCRIPTION, isCatchAllField } from '../../src/ir/body-field.js';
import { componentCatchAll, type SchemaObject } from '../../src/parser/schemas.js';
import type { ApiSpec, Field, Model, TypeRef } from '../../src/ir/types.js';

/**
 * #918: only the model of a component that writes `additionalProperties`
 * had the catch-all field. The same object written inline at a property,
 * an alias of the component (`{ $ref: Owner }`) and a component that is an
 * `allOf` of it alone (`{ allOf: [{ $ref: Owner }] }`) had each named
 * field of `Owner`, and no catch-all field. So a generated SDK lost the
 * other keys there. `oagen diff` between the component and its inline
 * spelling also reported a breaking removal, where it reports a rename
 * without the keyword.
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-918-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

type Doc = Record<string, unknown>;
const ref = (name: string): Doc => ({ $ref: `#/components/schemas/${name}` });
const string: Doc = { type: 'string' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const label = (): Doc => ({ type: 'object', properties: { color: string } });
/** The `Owner` of the issue: one named field, and other keys whose values are `values`. */
const owner = (values: unknown = string): Doc => ({
  type: 'object',
  properties: { name: string },
  required: ['name'],
  additionalProperties: values,
});

const getPet = {
  '/pets/{petId}': {
    get: {
      operationId: 'getPet',
      parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
      responses: { '200': { description: 'OK', ...json(ref('Pet')) } },
    },
  },
};
const document = (schemas: Doc, openapi = '3.1.0', paths: Doc = getPet): Doc => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths,
  components: { schemas },
});
const pet: Doc = { type: 'object', properties: { id: string } };
/** A `GET` that returns a list envelope of `Pet` with the companion `metadata`. `after` is the cursor of the list. */
const list = (operationId: string, metadata: Doc) => ({
  get: {
    operationId,
    parameters: [{ name: 'after', in: 'query', schema: string }],
    responses: {
      '200': {
        description: 'OK',
        ...json({
          type: 'object',
          properties: {
            object: { type: 'string', const: 'list' },
            data: { type: 'array', items: ref('Pet') },
            list_metadata: metadata,
          },
        }),
      },
    },
  },
});
/** The components of the issue: `Owner`, its alias, its `allOf` child, and `Pet`, which also writes `Owner` inline. */
const issueSchemas = (component: Doc = owner()): Doc => ({
  Owner: component,
  OwnerAlias: ref('Owner'),
  OwnerChild: { allOf: [ref('Owner')] },
  Pet: {
    type: 'object',
    properties: { alias: ref('OwnerAlias'), child: ref('OwnerChild'), inline: component, owner: ref('Owner') },
  },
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
const summary = (spec: ApiSpec): string[] => spec.models.map(showModel);
const model = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
/** The catch-all field that the parser gives a model, with values of the type `valueType`. */
const catchAll = (valueType: TypeRef): Field => ({
  name: 'additionalProperties',
  type: { kind: 'map', valueType },
  required: false,
  description: 'Additional properties not captured by named fields',
});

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

describe.each(['3.0.3', '3.1.0'])('the documents of the issue (OAS %s)', (openapi) => {
  it('gives the inline object, the alias and the `allOf` child the catch-all field of `Owner`', async () => {
    const spec = await parse(document(issueSchemas(), openapi));
    expect(summary(spec)).toEqual([
      'Owner { name: string, additionalProperties: map<string> }',
      'OwnerAlias { name: string, additionalProperties: map<string> }',
      'OwnerChild { name: string, additionalProperties: map<string> }',
      'Pet { alias: OwnerAlias, child: OwnerChild, inline: PetInline, owner: Owner }',
      'PetInline { name: string, additionalProperties: map<string> }',
    ]);
    for (const name of ['Owner', 'OwnerAlias', 'OwnerChild', 'PetInline']) {
      expect(model(spec, name)!.fields.find(isCatchAllField)).toEqual(catchAll({ kind: 'primitive', type: 'string' }));
    }
    expect(warnings()).toEqual([]);
  });

  it('reports the rename only between the component and its inline spelling, as without the keyword', async () => {
    const pair = async (component: Doc) => ({
      named: await parse(
        document({ Owner: component, Pet: { type: 'object', properties: { owner: ref('Owner') } } }, openapi),
      ),
      inline: await parse(document({ Pet: { type: 'object', properties: { owner: component } } }, openapi)),
    });
    const withKeyword = await pair(owner());
    const { additionalProperties: _values, ...plain } = owner();
    const withoutKeyword = await pair(plain);
    for (const [from, to] of [
      ['named', 'inline'],
      ['inline', 'named'],
    ] as const) {
      const report = diffSpecs(withKeyword[from], withKeyword[to]);
      expect(report).toEqual(diffSpecs(withoutKeyword[from], withoutKeyword[to]));
      // One `model-renamed`, and `Pet.owner` an additive `field-type-changed`: no `model-removed` and no `model-added`.
      expect(report.changes.map((change) => change.kind)).toEqual(['model-renamed', 'model-modified']);
      expect(report.changes[1]).toMatchObject({
        fieldChanges: [{ kind: 'field-type-changed', fieldName: 'owner', classification: 'additive' }],
      });
    }
  });
});

describe('a component that is read as the component it names', () => {
  it('gives the alias and the `allOf` child of a map-only component its catch-all field', async () => {
    const spec = await parse(
      document({
        Palette: { type: 'object', additionalProperties: string },
        PaletteAlias: ref('Palette'),
        PaletteChild: { allOf: [ref('Palette')] },
        Pet: { type: 'object', properties: { alias: ref('PaletteAlias'), child: ref('PaletteChild') } },
      }),
    );
    for (const name of ['Palette', 'PaletteAlias', 'PaletteChild']) {
      expect(model(spec, name)?.fields).toEqual([catchAll({ kind: 'primitive', type: 'string' })]);
    }
    expect(warnings()).toEqual([]);
  });

  it.each<[string, Doc]>([
    ['an alias of the alias', ref('OwnerAlias')],
    ['an alias of the `allOf` child', ref('OwnerChild')],
    ['an `allOf` child of the alias', { allOf: [ref('OwnerAlias')] }],
    ['an `allOf` child beside an annotating member', { allOf: [ref('Owner'), { description: 'An owner.' }] }],
    ['an `allOf` child inside an `allOf`', { allOf: [{ allOf: [ref('Owner')] }] }],
    ['an `allOf` child of an annotated `allOf` child', { allOf: [ref('Annotated')] }],
  ])('takes the catch-all field with the fields: %s', async (_label, Holder) => {
    const spec = await parse(
      document({
        ...issueSchemas(),
        Annotated: { allOf: [ref('Owner'), { description: 'An owner.' }] },
        Holder,
        Pet: { type: 'object', properties: { holder: ref('Holder') } },
      }),
    );
    expect(showModel(model(spec, 'Holder')!)).toBe('Holder { name: string, additionalProperties: map<string> }');
    expect(model(spec, 'Holder')!.fields.at(-1)).toEqual(catchAll({ kind: 'primitive', type: 'string' }));
    expect(warnings()).toEqual([]);
  });

  it('types the values under the name of each model, and builds each model that they name', async () => {
    const spec = await parse(document(issueSchemas(owner(label()))));
    expect(summary(spec)).toEqual([
      'Owner { name: string, additionalProperties: map<OwnerAdditionalProperty> }',
      'OwnerAlias { name: string, additionalProperties: map<OwnerAliasAdditionalProperty> }',
      'OwnerChild { name: string, additionalProperties: map<OwnerChildAdditionalProperty> }',
      'Pet { alias: OwnerAlias, child: OwnerChild, inline: PetInline, owner: Owner }',
      'PetInline { name: string, additionalProperties: map<PetInlineAdditionalProperty> }',
      'OwnerAdditionalProperty { color: string }',
      'OwnerAliasAdditionalProperty { color: string }',
      'OwnerChildAdditionalProperty { color: string }',
      'PetInlineAdditionalProperty { color: string }',
    ]);
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it.each([
    ['`true`', true],
    ['`{}`', {}],
    ['`false`', false],
  ])('gives no catch-all field when `additionalProperties` says nothing of the values: %s', async (_label, values) => {
    const spec = await parse(document(issueSchemas(owner(values))));
    for (const name of ['Owner', 'OwnerAlias', 'OwnerChild', 'PetInline']) {
      expect(showModel(model(spec, name)!)).toBe(`${name} { name: string }`);
    }
  });

  // Before #931 this test expected no catch-all field on the merge.
  it.each<[string, Doc]>([
    ['an object member', { allOf: [ref('Owner'), { type: 'object', properties: { extra: { type: 'integer' } } }] }],
    ['properties beside the `allOf`', { allOf: [ref('Owner')], properties: { extra: { type: 'integer' } } }],
  ])('gives the merge the catch-all field of `Owner` (#931): %s', async (_label, Merged) => {
    const spec = await parse(
      document({ Owner: owner(), Merged, Pet: { type: 'object', properties: { merged: ref('Merged') } } }),
    );
    const { fields } = model(spec, 'Merged')!;
    expect(fields.map((field) => field.name).sort()).toEqual(['additionalProperties', 'extra', 'name']);
    expect(fields.at(-1)).toEqual(catchAll({ kind: 'primitive', type: 'string' }));
  });

  // The bundler rejects such a document. So the test calls `componentCatchAll` directly.
  it.each<[string, Record<string, SchemaObject>]>([
    ['a chain that comes back to its start', { A: ref('B'), B: ref('A') }],
    ['a chain that names no component', { A: ref('Missing') }],
  ])('ends at a chain of aliases that gives no values: %s', (_label, schemas) => {
    expect(componentCatchAll('A', schemas.A!, schemas, new Map())).toBeUndefined();
  });
});

describe('an inline object that builds a model', () => {
  it.each<[string, Doc]>([
    ['an inline object in an inline object', { type: 'object', properties: { nested: owner(label()) } }],
    ['an inline object in an array', { type: 'array', items: owner(label()) }],
    ['the inline object variant of a union', { oneOf: [owner(label()), { type: 'integer' }] }],
    ['an `allOf` of one inline object', { allOf: [owner(label())] }],
  ])('has the catch-all field, and each model that the values name: %s', async (_label, inline) => {
    const spec = await parse(document({ Pet: { type: 'object', properties: { inline } } }));
    const holders = spec.models.filter((m) => m.fields.some((field) => field.name === 'name'));
    expect(holders.length).toBe(1);
    expect(holders[0]!.fields.at(-1)).toEqual(
      catchAll({ kind: 'model', name: `${holders[0]!.name}AdditionalProperty` }),
    );
    expect(showModel(model(spec, `${holders[0]!.name}AdditionalProperty`)!)).toBe(
      `${holders[0]!.name}AdditionalProperty { color: string }`,
    );
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it.each<[string, Doc]>([
    ['beside an object that writes no values', { type: 'object', properties: { tag: string } }],
    [
      'beside an object whose values are `true`',
      { type: 'object', properties: { tag: string }, additionalProperties: true },
    ],
  ])('keeps the values that one of two declarations writes, in either order: %s', async (_label, other) => {
    for (const declarations of [
      [owner(), other],
      [other, owner()],
    ]) {
      const spec = await parse(
        document({ Pet: { allOf: declarations.map((declaration) => ({ properties: { owner: declaration } })) } }),
      );
      expect(model(spec, 'PetOwner')!.fields.at(-1)).toEqual(catchAll({ kind: 'primitive', type: 'string' }));
    }
  });

  it('has the catch-all field as a request body and as a response body', async () => {
    const spec = await parse(
      document({}, '3.1.0', {
        '/pets': {
          post: {
            operationId: 'createPet',
            requestBody: json(owner(label())),
            responses: { '200': { description: 'OK', ...json(owner(label())) } },
          },
        },
      }),
    );
    expect(summary(spec)).toEqual([
      'CreatePetResponse { name: string, additionalProperties: map<CreatePetResponseAdditionalProperty> }',
      'CreatePetResponseAdditionalProperty { color: string }',
      'CreatePetRequest { name: string, additionalProperties: map<CreatePetRequestAdditionalProperty> }',
      'CreatePetRequestAdditionalProperty { color: string }',
    ]);
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });
});

describe.each(['3.0.3', '3.1.0'])('a property named `additionalProperties` beside the keyword (OAS %s)', (openapi) => {
  /** An object with a property named `additionalProperties`, and the keyword. Its model has the two fields. */
  const twoFields = (more: Doc = {}): Doc => ({
    type: 'object',
    properties: { additionalProperties: { type: 'integer' } },
    additionalProperties: string,
    ...more,
  });

  it('builds one model for the inline object, with the two fields of the component', async () => {
    const inline = await parse(document({ Pet: { type: 'object', properties: { owner: twoFields() } } }, openapi));
    // Before, the two copies of `PetOwner` were not one shape: a second model `PetOwner2`, and a warning.
    expect(summary(inline)).toEqual([
      'Pet { owner: PetOwner }',
      'PetOwner { additionalProperties: integer, additionalProperties: map<string> }',
    ]);
    expect(warnings()).toEqual([]);
    const named = await parse(
      document({ Owner: twoFields(), Pet: { type: 'object', properties: { owner: ref('Owner') } } }, openapi),
    );
    expect(model(inline, 'PetOwner')!.fields).toEqual(model(named, 'Owner')!.fields);
  });

  it('folds a deprecated copy onto a live component of its shape, and names no looser field', async () => {
    const required = { required: ['additionalProperties'] };
    const spec = await parse(
      document(
        {
          PetOwner: twoFields(required),
          Pet: { type: 'object', properties: { owner: twoFields({ ...required, deprecated: true }) } },
        },
        openapi,
      ),
    );
    expect(summary(spec)).toEqual([
      'PetOwner { additionalProperties: integer, additionalProperties: map<string> }',
      'Pet { owner: PetOwner }',
    ]);
    // Before, the warning compared the property with the catch-all field: `does not require "additionalProperties"`.
    expect(warnings()).toEqual([
      '[oagen] Warning: Inline model "PetOwner" is declared both deprecated and live with the same shape — keeping the live definition under the shared name',
    ]);
  });

  it('gives the property the text of the live copy when a deprecated copy built the model', async () => {
    // The constant `object` gives the two bodies of the operation one name, `Pet`.
    const body = (text: string, more: Doc = {}): Doc => ({
      type: 'object',
      properties: {
        object: { type: 'string', const: 'pet' },
        additionalProperties: { type: 'object', additionalProperties: { type: 'integer' }, description: text },
      },
      required: ['object'],
      additionalProperties: string,
      ...more,
    });
    const spec = await parse(
      document({}, openapi, {
        '/pets': {
          get: {
            operationId: 'getPet',
            responses: {
              '200': { description: 'OK', ...json(body('The old text.', { deprecated: true })) },
              '202': { description: 'OK', ...json(body('The live text.')) },
            },
          },
        },
      }),
    );
    expect(summary(spec)).toEqual([
      'Pet { object: literal "pet", additionalProperties: map<integer>, additionalProperties: map<string> }',
    ]);
    // Before, the property took the text of the catch-all field, and the model had two catch-all fields.
    expect(model(spec, 'Pet')!.fields.map((field) => field.description)).toEqual([
      undefined,
      'The live text.',
      CATCH_ALL_FIELD_DESCRIPTION,
    ]);
    expect(model(spec, 'Pet')!.fields.filter(isCatchAllField)).toHaveLength(1);
  });

  it('gives two list envelopes one model for the companion', async () => {
    const paths = { '/pets': list('listPets', twoFields()), '/cats': list('listCats', twoFields()) };
    const spec = await parse(document({ Pet: pet }, openapi, paths));
    // Before, each operation had a companion model of its own: `ListPetsListMetadata` and `ListCatsListMetadata`.
    expect(summary(spec)).toEqual([
      'Pet { id: string }',
      'ListMetadata { additionalProperties: integer, additionalProperties: map<string> }',
    ]);
    expect(warnings()).toEqual([]);
  });

  it('folds a deprecated companion onto a live component, and names only the property as looser', async () => {
    const companion = twoFields({ required: ['additionalProperties'], deprecated: true });
    const schemas = { Pet: pet, ListMetadata: twoFields() };
    const spec = await parse(document(schemas, openapi, { '/pets': list('listPets', companion) }));
    expect(summary(spec)).toEqual([
      'Pet { id: string }',
      'ListMetadata { additionalProperties: integer, additionalProperties: map<string> }',
    ]);
    // Before, the companion was not one shape with the component, and kept a model of its own.
    expect(warnings()).toEqual([
      '[oagen] Warning: Inline model "ListMetadata" is declared both deprecated and live, with a looser live definition that does not require "additionalProperties" — keeping the live definition under the shared name',
    ]);
  });
});

describe('a property named `additionalProperties`, and the catch-all field of another object', () => {
  /** An object with a property named `additionalProperties` that is a map of strings: one key. */
  const withProperty: Doc = {
    type: 'object',
    properties: { name: string, additionalProperties: { type: 'object', additionalProperties: string } },
  };
  /** An object with the keyword: its catch-all field has the name and the type of the property of `withProperty`. */
  const withKeyword: Doc = { type: 'object', properties: { name: string }, additionalProperties: string };
  const flags = (spec: ApiSpec, name: string): boolean[] => model(spec, name)!.fields.map(isCatchAllField);
  const createPet = {
    '/pets': {
      post: { operationId: 'createPet', requestBody: json(ref('Pet')), responses: { '204': { description: 'OK' } } },
    },
  };

  // Before, the inline object took the model of the component, and lost its catch-all field or its property.
  describe.each([
    ['a response', getPet],
    ['a request body', createPet],
  ])('in %s', (_site, paths) => {
    it.each([
      ['the component has the property, and the inline object has the keyword', withProperty, withKeyword],
      ['the component has the keyword, and the inline object has the property', withKeyword, withProperty],
    ])('gives the inline object a model of its own: %s', async (_label, component, inline) => {
      const schemas = { PetOwner: component, Pet: { type: 'object', properties: { owner: inline } } };
      const spec = await parse(document(schemas, '3.1.0', paths));
      expect(summary(spec)).toEqual([
        'PetOwner { name: string, additionalProperties: map<string> }',
        'Pet { owner: PetOwner2 }',
        'PetOwner2 { name: string, additionalProperties: map<string> }',
      ]);
      expect(flags(spec, 'PetOwner')).toEqual([false, component === withKeyword]);
      expect(flags(spec, 'PetOwner2')).toEqual([false, inline === withKeyword]);
      expect(warnings()).toEqual([
        '[oagen] Renamed inline model "PetOwner" → "PetOwner2": its shape differs from component schema "PetOwner"',
      ]);
    });
  });

  it('warns when two operations give the two objects one name', async () => {
    // The constant `object` gives the two bodies one name, `Pet`.
    const named = (body: Doc): Doc => ({
      ...body,
      properties: { object: { type: 'string', const: 'pet' }, ...(body.properties as Doc) },
      required: ['object'],
    });
    const get = (operationId: string, body: Doc) => ({
      get: { operationId, responses: { '200': { description: 'OK', ...json(named(body)) } } },
    });
    const paths = { '/pets': get('getPet', withProperty), '/cats': get('getCat', withKeyword) };
    const spec = await parse(document({}, '3.1.0', paths));
    expect(summary(spec)).toEqual(['Pet { object: literal "pet", name: string, additionalProperties: map<string> }']);
    expect(flags(spec, 'Pet')).toEqual([false, false, false]);
    // Before, the parser kept the first definition and gave no warning.
    expect(warnings()).toEqual([
      '[oagen] Warning: Inline model "Pet" has more than one definition with different fields or field types (3 vs 3) — keeping the first definition',
    ]);
  });

  it('gives the bare name of a list envelope companion to the shape that the most operations have', async () => {
    const paths = {
      '/pets': list('listPets', withProperty),
      '/cats': list('listCats', withKeyword),
      '/dogs': list('listDogs', withKeyword),
    };
    const spec = await parse(document({ Pet: pet }, '3.1.0', paths));
    // Before, the three operations had one companion model, `ListMetadata`, with the property of `listPets`.
    expect(summary(spec)).toEqual([
      'Pet { id: string }',
      'ListPetsListMetadata { name: string, additionalProperties: map<string> }',
      'ListMetadata { name: string, additionalProperties: map<string> }',
    ]);
    expect(flags(spec, 'ListPetsListMetadata')).toEqual([false, false]);
    expect(flags(spec, 'ListMetadata')).toEqual([false, true]);
  });
});
