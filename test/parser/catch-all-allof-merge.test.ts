import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffCommand } from '../../src/cli/diff.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { isCatchAllField } from '../../src/ir/body-field.js';
import { componentCatchAll, type SchemaObject } from '../../src/parser/schemas.js';
import type { ApiSpec, Field, Model, TypeRef } from '../../src/ir/types.js';

/**
 * #931: an `allOf` that added properties to `Owner` lost its catch-all
 * field. An SDK lost the extra keys, and `oagen diff` reported a field
 * removal between the object and the same object as an `allOf`.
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

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-931-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

/** `oagen diff --old <old> --new <new>`: the exit code that it ends with. */
async function diffExit(oldDoc: unknown, newDoc: unknown): Promise<number> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const files = { old: await writeDoc(oldDoc, 'old.json'), new: await writeDoc(newDoc, 'new.json') };
    const error = (await diffCommand(files).catch((e: unknown) => e)) as { exitCode: number };
    return error.exitCode;
  } finally {
    log.mockRestore();
  }
}

type Doc = Record<string, unknown>;
const ref = (name: string): Doc => ({ $ref: `#/components/schemas/${name}` });
const string: Doc = { type: 'string' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const label = (): Doc => ({ type: 'object', properties: { color: string } });
/** The `Owner` of the issue has one named field and other keys of type `values`. */
const owner = (values: unknown = string): Doc => ({
  type: 'object',
  properties: { name: string },
  required: ['name'],
  additionalProperties: values,
});

const integer = { type: 'integer' };
const point = (): Doc => ({ type: 'object', properties: { x: integer } });
const extra = { type: 'object', properties: { nickname: string } };
const merge = { allOf: [ref('Owner'), extra] };
const beside = { ...extra, allOf: [ref('Owner')] };
const twoRefs = { allOf: [ref('Owner'), ref('Named')] };
const written = { ...owner(), properties: { name: string, nickname: string } };
const document = (schemas: Doc, openapi = '3.1.0', paths: Doc = {}): Doc => ({
  openapi,
  info: { title: 'Owners', version: '1.0.0' },
  paths,
  components: { schemas },
});
const issueDoc = (OwnerPlus: Doc, openapi = '3.1.0', Owner = owner()): Doc =>
  document({ Owner, Named: extra, OwnerPlus }, openapi, {
    '/owners': {
      get: { operationId: 'getOwner', responses: { '200': { description: 'OK', ...json(ref('OwnerPlus')) } } },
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
const model = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
/** The catch-all field that the parser gives a model, with values of the type `valueType`. */
const catchAll = (valueType: TypeRef): Field => ({
  name: 'additionalProperties',
  type: { kind: 'map', valueType },
  required: false,
  description: 'Additional properties not captured by named fields',
});

/** Names that a type references but no model or enum defines. */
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

const stringField = catchAll({ kind: 'primitive', type: 'string' });
const modelField = (name: string) => catchAll({ kind: 'model', name });
const fieldNames = (m: Model) => m.fields.map(({ name }) => name).sort();
const inline = { allOf: [owner(), extra] };
const spellings: [string, Doc][] = [
  ['merge.json', merge],
  ['beside.json', beside],
  ['two-refs.json', twoRefs],
  ['`Owner` as an inline member', inline],
];

describe.each(['3.0.3', '3.1.0'])('the documents of the issue (OAS %s)', (openapi) => {
  it.each<[string, Doc]>([...spellings, ['written.json', written]])(
    'puts the catch-all field last: %s',
    async (_file, schema) => {
      const spec = await parse(issueDoc(schema, openapi));
      const plus = model(spec, 'OwnerPlus')!;
      expect(showModel(plus)).toBe(
        schema === beside
          ? 'OwnerPlus { nickname: string, name: string, additionalProperties: map<string> }'
          : 'OwnerPlus { name: string, nickname: string, additionalProperties: map<string> }',
      );
      expect(plus.fields.at(-1)).toEqual(stringField);
      expect(plus.fields.filter(isCatchAllField)).toHaveLength(1);
      expect(warnings()).toEqual([]);
    },
  );

  it.each(spellings)('reports no change between written.json and %s in either direction', async (_file, schema) => {
    const plain = issueDoc(written, openapi);
    const composed = issueDoc(schema, openapi);
    const a = await parse(plain);
    const b = await parse(composed);
    expect(diffSpecs(a, b).changes).toEqual([]);
    expect(diffSpecs(b, a).changes).toEqual([]);
    expect(await diffExit(plain, composed)).toBe(0);
    expect(await diffExit(composed, plain)).toBe(0);
  });
});

describe('a component with `allOf`', () => {
  it('keeps `Owner` as a base and names it on the inherited field', async () => {
    const base = { kind: 'model', name: 'Owner' };
    for (const schema of [merge, beside, twoRefs]) {
      const plus = model(await parse(issueDoc(schema)), 'OwnerPlus')!;
      expect(plus.bases).toEqual(schema === twoRefs ? [base, { kind: 'model', name: 'Named' }] : [base]);
      expect(plus.fields.find((field) => field.name === 'name')?.inheritedFrom).toEqual(base);
    }
    expect(model(await parse(issueDoc(written)), 'OwnerPlus')!.bases).toBeUndefined();
  });

  it('names the values after each model and builds both models', async () => {
    const spec = await parse(issueDoc(merge, '3.1.0', owner(label())));
    for (const name of ['Owner', 'OwnerPlus']) {
      expect(model(spec, name)!.fields.at(-1)).toEqual(modelField(`${name}AdditionalProperty`));
      expect(showModel(model(spec, `${name}AdditionalProperty`)!)).toBe(`${name}AdditionalProperty { color: string }`);
    }
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('takes the catch-all field at each step of a chain', async () => {
    const spec = await parse(
      document({
        Owner: owner(),
        Mid: { allOf: [ref('Owner')], properties: { breed: string } },
        Holder: { allOf: [ref('Mid'), { type: 'object', properties: { toy: string } }] },
      }),
    );
    const holder = model(spec, 'Holder')!;
    expect(fieldNames(holder)).toEqual(['additionalProperties', 'breed', 'name', 'toy']);
    expect(holder.fields.at(-1)).toEqual(stringField);
    expect(model(spec, 'Mid')!.fields.at(-1)).toEqual(stringField);
  });

  it.each<[string, Doc, string[]]>([
    [
      'a closed inline wrapper',
      { allOf: [{ allOf: [ref('Owner')], properties: { extra: string } }, extra] },
      ['extra', 'name', 'nickname'],
    ],
    ['a nullable wrapper', { allOf: [{ oneOf: [ref('Owner'), { type: 'null' }] }, extra] }, ['name', 'nickname']],
    ['an alias of a merge', ref('OwnerPlus'), ['name', 'nickname']],
    ['an `allOf` child of a merge', { allOf: [ref('OwnerPlus')] }, ['name', 'nickname']],
    ['a map component', { allOf: [ref('Named'), ref('Dict')] }, ['nickname']],
    ['an inline map', { allOf: [ref('Named'), { type: 'object', additionalProperties: string }] }, ['nickname']],
    [
      'a union beside the `allOf`',
      {
        allOf: [ref('Owner')],
        oneOf: [
          { type: 'object', properties: { a: string } },
          { type: 'object', properties: { b: string } },
        ],
      },
      ['a', 'b', 'name'],
    ],
  ])('takes the catch-all field with the named fields: %s', async (_label, Holder, names) => {
    const spec = await parse(
      document({
        Owner: owner(),
        Named: extra,
        OwnerPlus: merge,
        Dict: { type: 'object', additionalProperties: string },
        Holder,
      }),
    );
    const holder = model(spec, 'Holder')!;
    expect(fieldNames(holder)).toEqual(['additionalProperties', ...names].sort());
    expect(holder.fields.at(-1)).toEqual(stringField);
  });

  it.each([true, {}, false])('has no catch-all field for `additionalProperties: %j`', async (values) => {
    for (const schema of [merge, beside, twoRefs]) {
      const spec = await parse(issueDoc(schema, '3.1.0', owner(values)));
      expect(fieldNames(model(spec, 'OwnerPlus')!)).toEqual(['name', 'nickname']);
    }
  });

  it.each(['oneOf', 'anyOf'])('takes no catch-all field from a `%s` variant', async (axis) => {
    const spec = await parse(
      document({
        Owner: owner(),
        Named: extra,
        Other: { type: 'object', properties: { code: integer } },
        Holder: { allOf: [ref('Named'), { [axis]: [ref('Owner'), ref('Other')] }] },
      }),
    );
    expect(fieldNames(model(spec, 'Holder')!)).toEqual(['code', 'name', 'nickname']);
  });

  it('reports each name when the field pass cannot read the values', async () => {
    const values = { type: 'object', properties: { kind: { type: 'string', enum: 'cat' } } };
    const spec = await parse(issueDoc(merge, '3.1.0', owner(values)));
    expect(model(spec, 'OwnerPlus')!.fields.at(-1)).toEqual(modelField('OwnerPlusAdditionalProperty'));
    expect(model(spec, 'OwnerPlusAdditionalProperty')).toBeUndefined();
    expect(warnings().sort()).toEqual([
      '[oagen] Warning: Unresolved model reference "OwnerAdditionalProperty" (context: Owner.additionalProperties)',
      '[oagen] Warning: Unresolved model reference "OwnerPlusAdditionalProperty" (context: OwnerPlus.additionalProperties)',
    ]);
  });
});

describe('two schemas that declare values', () => {
  const member = (key: string, values: Doc) => ({
    type: 'object',
    properties: { [key]: string },
    additionalProperties: values,
  });
  const both = (a: Doc, b: Doc, order: readonly string[], schemas: Doc = {}) =>
    parse(document({ ...schemas, A: member('a', a), B: member('b', b), Both: { allOf: order.map(ref) } }));

  it.each([undefined, true, {}, false])('keeps the one declaration beside %j in either order', async (values) => {
    const other = { ...extra, additionalProperties: values };
    for (const allOf of [
      [ref('Owner'), other],
      [other, ref('Owner')],
    ]) {
      const spec = await parse(issueDoc({ allOf }));
      expect(model(spec, 'OwnerPlus')!.fields.at(-1)).toEqual(stringField);
    }
  });

  describe.each([
    { order: ['A', 'B'], fields: 'color: string, x: integer', first: 'string' },
    { order: ['B', 'A'], fields: 'x: integer, color: string', first: 'integer' },
  ] as const)('in order $order', ({ order, fields, first }) => {
    it('combines two inline objects in one model', async () => {
      const spec = await both(label(), point(), order);
      expect(model(spec, 'Both')!.fields.at(-1)).toEqual(modelField('BothAdditionalProperty'));
      expect(showModel(model(spec, 'BothAdditionalProperty')!)).toBe(`BothAdditionalProperty { ${fields} }`);
      expect(dangling(spec)).toEqual([]);
      expect(warnings()).toEqual([]);
    });

    it('combines two references as the values of two maps', async () => {
      const spec = await both(ref('Tag'), ref('TagOutput'), order, {
        Tag: { type: 'object', properties: { label: string } },
        TagOutput: { allOf: [ref('Tag'), { type: 'object', required: ['label'] }] },
      });
      expect(model(spec, 'Both')!.fields.at(-1)).toEqual(modelField('TagOutput'));
      expect(dangling(spec)).toEqual([]);
      expect(warnings()).toEqual([]);
    });

    it('keeps the first of two declarations that do not conjoin', async () => {
      const spec = await both(string, integer, order);
      expect(model(spec, 'Both')!.fields.at(-1)).toEqual(catchAll({ kind: 'primitive', type: first }));
    });
  });

  it('keeps the component’s own values when the declarations do not conjoin', async () => {
    const spec = await parse(issueDoc({ allOf: [ref('Owner')], additionalProperties: integer }));
    expect(model(spec, 'OwnerPlus')!.fields.at(-1)).toEqual(catchAll({ kind: 'primitive', type: 'integer' }));
  });

  it('reads the component’s own values first when the declarations conjoin', async () => {
    const spec = await parse(
      document({
        A: member('a', label()),
        Holder: { allOf: [ref('A')], additionalProperties: point() },
      }),
    );
    expect(model(spec, 'Holder')!.fields.at(-1)).toEqual(modelField('HolderAdditionalProperty'));
    expect(showModel(model(spec, 'HolderAdditionalProperty')!)).toBe(
      'HolderAdditionalProperty { x: integer, color: string }',
    );
  });

  it('does not combine a shared value schema with itself', () => {
    const values = label();
    const Both = { allOf: [member('a', values), member('b', values)] };
    expect(componentCatchAll('Both', Both, { Both }, new Map())?.values).toBe(values);
  });

  it('counts a schema only once when both members name it', async () => {
    const spec = await parse(
      document({
        Owner: owner(label()),
        A: { allOf: [ref('Owner')], properties: { a: string } },
        B: { allOf: [ref('Owner')], properties: { b: string } },
        Both: { allOf: [ref('A'), ref('B')] },
      }),
    );
    expect(model(spec, 'Both')!.fields.at(-1)).toEqual(modelField('BothAdditionalProperty'));
    expect(showModel(model(spec, 'BothAdditionalProperty')!)).toBe('BothAdditionalProperty { color: string }');
  });
});

describe('what stays the same', () => {
  it('ends a cycle and reads the next member', () => {
    const A: SchemaObject = { allOf: [ref('B'), extra] };
    const read = (B: SchemaObject) => componentCatchAll('A', A, { A, B }, new Map());
    expect(read({ allOf: [ref('A')] })).toBeUndefined();
    expect(read({ allOf: [ref('A'), owner()] })?.values).toEqual(string);
  });
});

describe('inline allOf merges (#937)', () => {
  it('keeps the named fields and the catch-all on an inline `allOf` merge', async () => {
    const spec = await parse(document({ Owner: owner(), Pet: { type: 'object', properties: { owner: merge } } }));
    expect(showModel(model(spec, 'PetOwner')!)).toBe(
      'PetOwner { name: string, nickname: string, additionalProperties: map<string> }',
    );
  });

  it.each([
    ['property', (value: Doc) => ({ owner: value })],
    ['array items', (value: Doc) => ({ owners: { type: 'array', items: value } })],
    ['map values', (value: Doc) => ({ owners: { type: 'object', additionalProperties: value } })],
  ] as const)('reports only the added component for a merge at %s', async (_site, properties) => {
    const paths = {
      '/owners': {
        get: { operationId: 'getOwner', responses: { '200': { description: 'OK', ...json(ref('OwnerPlus')) } } },
      },
    };
    const doc = (value: Doc, schemas: Doc) =>
      document({ OwnerPlus: { type: 'object', properties: properties(value) }, ...schemas }, '3.1.0', paths);
    const original = doc(written, {});
    const updated = doc(merge, { Owner: owner() });
    const spec = await parse(updated);
    const fields = model(spec, 'OwnerPlusOwner')!.fields;
    expect(fields.map((field) => field.name)).toEqual(['name', 'nickname', 'additionalProperties']);
    expect(fields.at(-1)).toEqual(stringField);
    expect(diffSpecs(await parse(original), spec).changes).toEqual([
      { kind: 'model-added', name: 'Owner', classification: 'additive' },
    ]);
    expect(await diffExit(original, updated)).toBe(1);
  });

  it('builds combined value models under the merge name for a request and its response', async () => {
    const body = json({ allOf: [ref('Owner'), { ...extra, additionalProperties: point() }] });
    const spec = await parse(
      document({ Owner: owner(label()) }, '3.1.0', {
        '/owners': {
          post: {
            operationId: 'createOwner',
            requestBody: body,
            responses: { '201': { description: 'Created', ...body } },
          },
        },
      }),
    );
    for (const name of ['CreateOwnerRequest', 'CreateOwnerResponse']) {
      const values = `${name}AdditionalProperty`;
      expect(model(spec, name)!.fields.at(-1)).toEqual(modelField(values));
      expect(showModel(model(spec, values)!)).toBe(`${values} { color: string, x: integer }`);
    }
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('reserves the names of inherited siblings for the catch-all values', async () => {
    const Owner = { type: 'object', properties: { additional_property: point() }, additionalProperties: label() };
    const spec = await parse(document({ Owner, Pet: { type: 'object', properties: { owner: merge } } }));
    const values = 'PetOwnerAdditionalPropertiesValue';
    expect(model(spec, 'PetOwner')!.fields.at(-1)).toEqual(modelField(values));
    expect(showModel(model(spec, values)!)).toBe(`${values} { color: string }`);
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('distinguishes titles shared by the catch-all values and a nested field of a response', async () => {
    const shape = (length: string) => ({
      oneOf: [
        { title: 'Round', properties: { kind: { const: 'round' }, [length]: integer } },
        { title: 'Square', properties: { kind: { const: 'square' }, side: integer } },
      ],
    });
    const marker = { properties: { shape: shape('radius') } };
    const body = json({ allOf: [ref('Owner'), { properties: { marker } }] });
    const spec = await parse(
      document({ Owner: owner(shape('diameter')) }, '3.1.0', {
        '/owners': { get: { operationId: 'getOwner', responses: { '200': { description: 'OK', ...body } } } },
      }),
    );
    expect(fieldNames(model(spec, 'RoundGetOwnerResponseMarkerShape')!)).toEqual(['kind', 'radius']);
    expect(fieldNames(model(spec, 'RoundGetOwnerResponseAdditionalProperty')!)).toEqual(['diameter', 'kind']);
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('resolves a recursive catch-all value to the merge already being built', async () => {
    const spec = await parse(document({ Owner: owner(merge) }));
    const name = 'OwnerAdditionalProperty';
    expect(model(spec, name)!.fields.at(-1)).toEqual(modelField(name));
    expect(dangling(spec)).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('ignores a catch-all declared only by one union variant', async () => {
    const value = { allOf: [extra, { oneOf: [ref('Owner'), { type: 'object', properties: { id: integer } }] }] };
    const spec = await parse(document({ Owner: owner(), Pet: { type: 'object', properties: { owner: value } } }));
    expect(fieldNames(model(spec, 'PetOwner')!)).toEqual(['id', 'name', 'nickname']);
  });
});
