import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultSdkBehavior, parseSpec } from '../../../src/index.js';
import { typescriptEmitter } from '../../../examples/reference-emitter/src/index.js';
import { toTsType } from '../../../examples/reference-emitter/src/type-mapper.js';
import type { EmitterContext } from '../../../src/engine/types.js';
import type { ApiSpec, Operation, TypeRef } from '../../../src/ir/types.js';

/**
 * #916. The type mapper of the reference emitter wrote an array as the text
 * of its items, then `[]`. It writes a union and a nullable type as their
 * members with ` | ` between them. Because of this, an array of nullable
 * pets was `Pet | null[]`: a pet, or an array of `null`. Now the mapper puts
 * the items in parentheses when their text is a union: `(Pet | null)[]`.
 */

type Version = '3.0.3' | '3.1.0';
type Schema = Record<string, unknown>;

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const pet: Schema = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };
const cat: Schema = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
const json = (schema: Schema) => ({ '200': { description: 'OK', content: { 'application/json': { schema } } } });

/** An array of pets that can be `null`, as each OpenAPI version writes it. */
const petsOrNull = (version: Version): Schema => ({
  type: 'array',
  items: version === '3.1.0' ? { anyOf: [ref('Pet'), { type: 'null' }] } : { oneOf: [ref('Pet')], nullable: true },
});
const petsOrCats: Schema = { type: 'array', items: { oneOf: [ref('Pet'), ref('Cat')] } };

/** The document of the issue, and a model `Shelter` with a field of each array type. */
const documentOf = (version: Version) => ({
  openapi: version,
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets': { get: { operationId: 'listPets', responses: json(petsOrNull(version)) } },
    '/animals': { get: { operationId: 'listAnimals', responses: json(petsOrCats) } },
    '/shelter': { get: { operationId: 'getShelter', responses: json(ref('Shelter')) } },
  },
  components: {
    schemas: {
      Pet: pet,
      Cat: cat,
      Shelter: { type: 'object', properties: { pets: petsOrNull(version), animals: petsOrCats } },
    },
  },
});

const root = mkdtempSync(join(tmpdir(), 'oagen-reference-array-of-union-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function parse(version: Version): Promise<ApiSpec> {
  const specPath = join(root, `${version}.json`);
  writeFileSync(specPath, JSON.stringify(documentOf(version)));
  return parseSpec(specPath);
}

const contextOf = (spec: ApiSpec): EmitterContext => ({ namespace: 'pets', namespacePascal: 'Pets', spec });

/** The lines of `content` that contain `marker`, without their indent. */
const linesWith = (content: string, marker: string): string[] =>
  content
    .split('\n')
    .filter((line) => line.includes(marker))
    .map((line) => line.trim());

const petType: TypeRef = { kind: 'model', name: 'Pet' };
const catType: TypeRef = { kind: 'model', name: 'Cat' };
const array = (items: TypeRef): TypeRef => ({ kind: 'array', items });
const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });
const union = (...variants: TypeRef[]): TypeRef => ({ kind: 'union', variants });
const map = (valueType: TypeRef): TypeRef => ({ kind: 'map', valueType });

describe('#916 reference emitter: an array of a union or of a nullable type', () => {
  it.each(['3.1.0', '3.0.3'] as const)(
    'puts the items in parentheses in the method and the model, OpenAPI %s',
    async (version) => {
      const spec = await parse(version);
      const ctx = contextOf(spec);
      const resources = typescriptEmitter
        .generateResources(spec.services, ctx)
        .map((file) => file.content)
        .join('\n');
      const models = typescriptEmitter.generateModels(spec.models, ctx)[0].content;
      expect([...linesWith(resources, 'Promise<'), ...linesWith(models, '[]')]).toEqual([
        'async listPets(): Promise<(Pet | null)[]> {',
        'async listAnimals(): Promise<(Pet | Cat)[]> {',
        'async getShelter(): Promise<Shelter> {',
        'pets?: (Pet | null)[];',
        'animals?: (Pet | Cat)[];',
      ]);
    },
  );

  it('puts the items in parentheses in a parameter and in a request body', () => {
    const idOrName = union({ kind: 'primitive', type: 'integer' }, { kind: 'primitive', type: 'string' });
    const operation: Operation = {
      name: 'replacePets',
      httpMethod: 'put',
      path: '/pets/{keys}',
      pathParams: [{ name: 'keys', type: array(idOrName), required: true }],
      queryParams: [{ name: 'tags', type: array(idOrName), required: false }],
      headerParams: [],
      requestBody: array(nullable(petType)),
      response: array(nullable(petType)),
      errors: [],
      injectIdempotencyKey: false,
    };
    const spec: ApiSpec = {
      name: 'Pets',
      version: '1.0.0',
      baseUrl: 'https://api.example.com',
      services: [{ name: 'Pets', operations: [operation] }],
      models: [],
      enums: [],
      sdk: defaultSdkBehavior(),
    };
    const content = typescriptEmitter.generateResources(spec.services, contextOf(spec))[0].content;
    expect(linesWith(content, 'Promise<')).toEqual([
      'async replacePets(keys: (number | string)[], body: (Pet | null)[], options?: { tags?: (number | string)[] }): Promise<(Pet | null)[]> {',
    ]);
  });

  it.each<[string, TypeRef]>([
    // The items are a union: the text has parentheses.
    ['(Pet | null)[]', array(nullable(petType))],
    ['(Pet | Cat)[]', array(union(petType, catType))],
    ['(Pet | Cat)[][]', array(array(union(petType, catType)))],
    ['(Pet[] | null)[]', array(nullable(array(petType)))],
    // The items are no union: the text has no parentheses, as before.
    ['Pet[]', array(petType)],
    ['Pet[][]', array(array(petType))],
    ['Record<string, Pet | Cat>[]', array(map(union(petType, catType)))],
    // No array holds the union: the text is as before.
    ['Pet[] | null', nullable(array(petType))],
    ['string | Pet[]', union({ kind: 'primitive', type: 'string' }, array(petType))],
    ['Record<string, Pet | null>', map(nullable(petType))],
  ])('writes %s', (text, type) => {
    expect(toTsType(type)).toBe(text);
  });
});
