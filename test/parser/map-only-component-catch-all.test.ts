import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import type { ApiSpec, Field, TypeRef } from '../../src/ir/types.js';

/**
 * A component that declares no `properties` but an `additionalProperties`
 * object schema — a map of named values, such as the keys of a key context
 * keyed by key ID — is a model, and a `$ref` to it a reference to that model
 * (`mapSchemaOf`: a `$ref` is not looked through). `extractModel` gave only
 * a component with `properties` the catch-all `additionalProperties` field,
 * so such a model had no fields at all, and an emitter wrote an empty class
 * that dropped every value. The catch-all field is now the whole model of a
 * component that declares no `properties`, as it is the last field beside
 * the properties a component declares.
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-map-only-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

type Doc = Record<string, unknown>;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const string = { type: 'string' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });

// The OpenAPI version changes no result of these tests. They run for one version.
const VERSIONS = ['3.1.0'] as const;
type Version = (typeof VERSIONS)[number];

const Key = { type: 'object', properties: { id: string, ready: { type: 'boolean' } }, required: ['id'] };

/** `GET /keys` answering `response`, with `Pet.keys` typed by `field`, over the `schemas`. */
const document = (
  openapi: Version,
  schemas: Doc,
  response: unknown = ref('KeyMap'),
  field: unknown = ref('KeyMap'),
) => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    '/keys': { get: { operationId: 'listKeys', responses: { '200': { description: 'OK', ...json(response) } } } },
  },
  components: { schemas: { Key, Pet: { type: 'object', properties: { keys: field } }, ...schemas } },
});

const modelRef = (name: string): TypeRef => ({ kind: 'model', name });
const mapOf = (valueType: TypeRef): TypeRef => ({ kind: 'map', valueType });
/** The catch-all field `extractModel` pushes, typed by `valueType`. */
const catchAll = (valueType: TypeRef): Field => ({
  name: 'additionalProperties',
  type: mapOf(valueType),
  required: false,
  description: 'Additional properties not captured by named fields',
});

const model = (spec: ApiSpec, name: string) => spec.models.find((m) => m.name === name);
const response = (spec: ApiSpec) => spec.services[0]!.operations[0]!.response;
const petKeys = (spec: ApiSpec) => model(spec, 'Pet')!.fields.find((f) => f.name === 'keys')!.type;

describe.each(VERSIONS)(
  'a component that declares no properties but an additionalProperties schema (OAS %s)',
  (openapi) => {
    /** The spellings of a map-only component whose values are `Key`. */
    const spellings: Array<[string, Doc]> = [
      ['`type: object` beside it', { type: 'object', additionalProperties: ref('Key') }],
      ['no `type`', { additionalProperties: ref('Key') }],
      ['a description beside it', { type: 'object', description: 'Keys by id.', additionalProperties: ref('Key') }],
      // Composed spellings: the keys beside an `allOf` member that only annotates, and inside one.
      [
        'an annotating `allOf` member beside it',
        { type: 'object', additionalProperties: ref('Key'), allOf: [{ description: 'Keys by id.' }] },
      ],
      [
        'wrapped in an `allOf` beside an annotating member',
        { allOf: [{ type: 'object', additionalProperties: ref('Key') }, { description: 'Keys by id.' }] },
      ],
      [
        'wrapped in an `allOf` inside an `allOf`, beside an annotating member',
        {
          allOf: [{ allOf: [{ type: 'object', additionalProperties: ref('Key') }] }, { description: 'Keys by id.' }],
        },
      ],
    ];

    it.each(spellings)('is the model of its catch-all field: %s', async (_label, KeyMap) => {
      const spec = await parse(document(openapi, { KeyMap }));
      expect(model(spec, 'KeyMap')?.fields).toEqual([catchAll(modelRef('Key'))]);
      // A `$ref` to the component stays a reference to the model, from a response and from a field alike.
      expect(response(spec)).toEqual(modelRef('KeyMap'));
      expect(petKeys(spec)).toEqual(modelRef('KeyMap'));
      expect(warnings()).toEqual([]);
    });

    it.each(spellings.slice(2))('keeps the description the component writes: %s', async (_label, KeyMap) => {
      const spec = await parse(document(openapi, { KeyMap }));
      expect(model(spec, 'KeyMap')?.description).toBe('Keys by id.');
    });

    it('types the values as the schema written there: a primitive, an array of a reference', async () => {
      const spec = await parse(
        document(openapi, {
          KeyMap: spellings[0]![1],
          LabelMap: { type: 'object', additionalProperties: string },
          RingMap: { type: 'object', additionalProperties: { type: 'array', items: ref('Key') } },
        }),
      );
      expect(model(spec, 'LabelMap')?.fields).toEqual([catchAll({ kind: 'primitive', type: 'string' })]);
      expect(model(spec, 'RingMap')?.fields).toEqual([catchAll({ kind: 'array', items: modelRef('Key') })]);
    });

    it('is the same model whether `type: object` is written or not, and `oagen diff` between the two reports nothing', async () => {
      const typed = await parse(document(openapi, { KeyMap: spellings[0]![1] }));
      const untyped = await parse(document(openapi, { KeyMap: spellings[1]![1] }));
      expect(untyped.models).toEqual(typed.models);
      expect(diffSpecs(typed, untyped).changes).toEqual([]);
      expect(diffSpecs(untyped, typed).changes).toEqual([]);
    });

    it.each([
      ['`true`', true],
      ['`{}`', {}],
      ['`false`', false],
    ])('still has no fields when `additionalProperties` says nothing of the values: %s', async (_label, value) => {
      const spec = await parse(document(openapi, { KeyMap: { type: 'object', additionalProperties: value } }));
      expect(model(spec, 'KeyMap')?.fields).toEqual([]);
      expect(response(spec)).toEqual(modelRef('KeyMap'));
    });

    it('stands beside the catch-all a component with `properties` always had', async () => {
      const spec = await parse(
        document(openapi, {
          KeyMap: { type: 'object', additionalProperties: ref('Key') },
          Mixed: { type: 'object', properties: { name: string }, additionalProperties: ref('Key') },
        }),
      );
      expect(model(spec, 'Mixed')?.fields.map((f) => f.name)).toEqual(['name', 'additionalProperties']);
      expect(model(spec, 'Mixed')?.fields[1]).toEqual(catchAll(modelRef('Key')));
      expect(model(spec, 'KeyMap')?.fields).toEqual([catchAll(modelRef('Key'))]);
    });

    it('answers a JSON Pointer to its `additionalProperties` with the values, as a model with `properties` does', async () => {
      const spec = await parse(
        document(
          openapi,
          { KeyMap: { type: 'object', additionalProperties: ref('Key') } },
          { $ref: '#/components/schemas/KeyMap/additionalProperties' },
        ),
      );
      expect(response(spec)).toEqual(modelRef('Key'));
      expect(warnings()).toEqual([]);
    });
  },
);
