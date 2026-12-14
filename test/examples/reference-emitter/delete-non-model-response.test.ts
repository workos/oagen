import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSpec, planOperation } from '../../../src/index.js';
import { typescriptEmitter } from '../../../examples/reference-emitter/src/index.js';
import type { EmitterContext } from '../../../src/engine/types.js';
import type { ApiSpec, Operation } from '../../../src/ir/types.js';

/**
 * #898. The reference emitter gives a DELETE method the `void` type when
 * `planOperation(op).isModelResponse` is `false`. That value is `false` for
 * an operation that declares no response body. It is also `false` for a
 * response body that is no model: a string, an enum, a map. The GET method
 * with the same response has the type of that body.
 *
 * Two pages state this rule: the generator guide of the `generate-emitter`
 * skill (`skills/generate-emitter/references/generator-guide.md`) and the
 * emitter contract (`docs/architecture/emitter-contract.md`, "OperationPlan").
 * This file pins the output that those sentences describe. If a value here
 * changes, change those sentences in the same commit.
 */

type Version = '3.0.3' | '3.1.0';
type Schema = Record<string, unknown>;
type Responses = Record<string, unknown>;

const pet: Schema = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };
const cat: Schema = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
const status: Schema = { type: 'string', enum: ['deleted', 'scheduled'] };
/** A component that admits `null`, as each OpenAPI version writes it. */
const maybePet = (version: Version): Schema =>
  version === '3.1.0' ? { ...pet, type: ['object', 'null'] } : { ...pet, nullable: true };
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: Schema) => ({ description: 'OK', content: { 'application/json': { schema } } });
const noContent = { description: 'No Content' };
const petId = [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }];

/** `schema` or `null`, as each OpenAPI version writes it. */
function nullable(version: Version, schema: Schema): Schema {
  if (version === '3.1.0') return { oneOf: [schema, { type: 'null' }] };
  return '$ref' in schema ? { nullable: true, allOf: [schema] } : { ...schema, nullable: true };
}

interface Row {
  /** The operations of the row are `get<name>` and `delete<name>`. */
  name: string;
  /** The responses of the DELETE operation. */
  responses: (version: Version) => Responses;
  /** The responses of the GET operation. Without it, the GET operation has the responses of the DELETE operation. */
  getResponses?: Responses;
  /** `true` when the primary response of the DELETE operation declares a media type. */
  mediaType: boolean;
  /** `true` when the two OpenAPI versions write the row differently. */
  versioned?: boolean;
}

/** A row whose two operations answer `200` with one JSON schema. */
const body = (name: string, schema: Schema): Row => ({
  name,
  responses: () => ({ '200': json(schema) }),
  mediaType: true,
});
/** The same, for a schema that each OpenAPI version writes differently. */
const versionedBody = (name: string, schema: (version: Version) => Schema): Row => ({
  name,
  responses: (version) => ({ '200': json(schema(version)) }),
  mediaType: true,
  versioned: true,
});
const statusGet: Responses = { '200': json(ref('Status')) };

/** A response body that is no model. */
const noModelRows: Row[] = [
  // The four bodies of the issue.
  body('Enum', ref('Status')),
  body('String', { type: 'string' }),
  body('ArrayOfStrings', { type: 'array', items: { type: 'string' } }),
  body('MapOfStrings', { type: 'object', additionalProperties: { type: 'string' } }),
  // Their neighbors.
  body('InlineEnum', status),
  body('Integer', { type: 'integer' }),
  body('Number', { type: 'number' }),
  body('Boolean', { type: 'boolean' }),
  versionedBody('Constant', (version) =>
    version === '3.1.0' ? { const: 'deleted' } : { type: 'string', enum: ['deleted'] },
  ),
  body('ArrayOfEnums', { type: 'array', items: ref('Status') }),
  body('ArrayOfModelArrays', { type: 'array', items: { type: 'array', items: ref('Pet') } }),
  body('ArrayOfModelMaps', { type: 'array', items: { type: 'object', additionalProperties: ref('Pet') } }),
  body('MapOfModels', { type: 'object', additionalProperties: ref('Pet') }),
  body('UnionWithoutModel', { oneOf: [{ type: 'string' }, { type: 'integer' }] }),
  body('UnionWithModelArray', { oneOf: [{ type: 'string' }, { type: 'array', items: ref('Pet') }] }),
  versionedBody('NullableString', (version) => nullable(version, { type: 'string' })),
  versionedBody('NullableEnum', (version) => nullable(version, ref('Status'))),
  body('SchemaWithNoType', {}),
  body('ObjectWithNoProperty', { type: 'object' }),
  {
    name: 'TextPlainString',
    responses: () => ({ '200': { description: 'OK', content: { 'text/plain': { schema: { type: 'string' } } } } }),
    mediaType: true,
  },
  {
    name: 'EnumOfComponentsResponses',
    responses: () => ({ '200': { $ref: '#/components/responses/Status' } }),
    mediaType: true,
  },
];

/** A response body that is a model, or that holds one where `planOperation` reads it. */
const modelRows: Row[] = [
  body('Model', ref('Pet')),
  versionedBody('NullableModel', (version) => nullable(version, ref('Pet'))),
  // A `$ref` to a component that admits `null`. The two versions write that component differently.
  versionedBody('ModelThatAdmitsNull', () => ref('MaybePet')),
  body('InlineObject', { type: 'object', required: ['deleted'], properties: { deleted: { type: 'boolean' } } }),
  body('AllOf', { allOf: [ref('Pet'), { type: 'object', properties: { deletedAt: { type: 'string' } } }] }),
  body('ArrayOfModels', { type: 'array', items: ref('Pet') }),
  versionedBody('ArrayOfNullableModels', (version) => ({ type: 'array', items: nullable(version, ref('Pet')) })),
  versionedBody('NullableArrayOfModels', (version) => nullable(version, { type: 'array', items: ref('Pet') })),
  body('UnionOfModels', { oneOf: [ref('Pet'), ref('Cat')] }),
  body('UnionOfStringAndModel', { oneOf: [{ type: 'string' }, ref('Pet')] }),
  body('UnionOfEnumAndModel', { anyOf: [ref('Status'), ref('Pet')] }),
  { name: 'Accepted', responses: () => ({ '202': json(ref('Pet')) }), mediaType: true },
  { name: 'ModelAndNoContent', responses: () => ({ '200': json(ref('Pet')), '204': noContent }), mediaType: true },
];

/** A DELETE operation whose primary response declares no body, and its neighbors. */
const noBodyRows: Row[] = [
  { name: 'NoContent', responses: () => ({ '204': noContent }), getResponses: statusGet, mediaType: false },
  {
    name: 'OkWithNoContent',
    responses: () => ({ '200': { description: 'OK' } }),
    getResponses: statusGet,
    mediaType: false,
  },
  {
    name: 'OkWithEmptyContent',
    responses: () => ({ '200': { description: 'OK', content: {} } }),
    getResponses: statusGet,
    mediaType: false,
  },
  // The primary response is the `200`. The `202` declares a media type with a schema that has no type.
  {
    name: 'OkAndUntypedAccepted',
    responses: () => ({ '200': { description: 'OK' }, '202': json({}) }),
    mediaType: false,
  },
  // An operation with no explicit 2xx response has no primary response.
  { name: 'RangeModel', responses: () => ({ '2XX': json(ref('Pet')) }), mediaType: false },
  { name: 'DefaultModel', responses: () => ({ default: json(ref('Pet')) }), mediaType: false },
  // The primary response is the one with a body.
  { name: 'EnumAndNoContent', responses: () => ({ '200': json(ref('Status')), '204': noContent }), mediaType: true },
  {
    name: 'NoContentAndAcceptedEnum',
    responses: () => ({ '204': noContent, '202': json(ref('Status')) }),
    mediaType: true,
  },
];

const rows: Row[] = [...noModelRows, ...modelRows, ...noBodyRows];

function documentOf(version: Version, documentRows: Row[]): unknown {
  const paths: Record<string, unknown> = {};
  for (const row of documentRows) {
    const responses = row.responses(version);
    paths[`/${row.name}/{petId}`] = {
      get: {
        operationId: `get${row.name}`,
        tags: ['Pets'],
        parameters: petId,
        responses: row.getResponses ?? responses,
      },
      delete: { operationId: `delete${row.name}`, tags: ['Pets'], parameters: petId, responses },
    };
  }
  return {
    openapi: version,
    info: { title: 'Pets', version: '1.0.0' },
    tags: [{ name: 'Pets' }],
    paths,
    components: {
      schemas: { Pet: pet, Cat: cat, Status: status, MaybePet: maybePet(version) },
      responses: { Status: json(ref('Status')) },
    },
  };
}

const root = mkdtempSync(join(tmpdir(), 'oagen-reference-delete-no-model-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function parse(name: string, document: unknown): Promise<ApiSpec> {
  const specPath = join(root, name);
  writeFileSync(specPath, JSON.stringify(document));
  return parseSpec(specPath);
}

const operationsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((service) => service.operations);

/** The source of each resource file that the reference emitter writes for `spec`. */
function resourceSource(spec: ApiSpec): string {
  const ctx: EmitterContext = { namespace: 'pets', namespacePascal: 'Pets', spec };
  return typescriptEmitter
    .generateResources(spec.services, ctx)
    .map((file) => file.content)
    .join('\n');
}

/** The return type of each method that the reference emitter writes, by the name of its operation. */
function returnTypes(spec: ApiSpec): Record<string, string> {
  const types: Record<string, string> = {};
  for (const [, name, type] of resourceSource(spec).matchAll(/^\s*(?:async )?(\w+)\([^)]*\): Promise<(.+)> \{$/gm)) {
    types[name] = type;
  }
  return types;
}

/** What the plan and the reference emitter give for one row. */
interface Result {
  row: Row;
  operation: Operation;
  /** The return type of the GET method, without `Promise<>`. */
  getType: string;
  /** The return type of the DELETE method, without `Promise<>`. */
  deleteType: string;
  isModelResponse: boolean;
  responseModelName: string | null;
}

async function resultsOf(version: Version, documentRows: Row[]): Promise<Result[]> {
  const spec = await parse(`rows-${version}.json`, documentOf(version, documentRows));
  const types = returnTypes(spec);
  const byName = new Map(operationsOf(spec).map((operation) => [operation.name, operation]));
  return documentRows.map((row) => {
    const operation = byName.get(`delete${row.name}`);
    if (!operation) throw new Error(`The document has no operation delete${row.name}.`);
    const { isModelResponse, responseModelName } = planOperation(operation);
    return {
      row,
      operation,
      getType: types[`get${row.name}`],
      deleteType: types[`delete${row.name}`],
      isModelResponse,
      responseModelName,
    };
  });
}

/** One line for each row: the two return types, and the two values of the plan for the DELETE operation. */
const table = (results: Result[]): string =>
  results
    .map(
      ({ row, getType, deleteType, isModelResponse, responseModelName }) =>
        `${row.name}: GET Promise<${getType}> | DELETE Promise<${deleteType}> | isModelResponse ${isModelResponse} | responseModelName ${responseModelName}`,
    )
    .join('\n');

describe('reference emitter: the document of #898', () => {
  it('gives the GET method the enum and the DELETE method void', async () => {
    const spec = await parse('issue.json', {
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1.0.0' },
      paths: {
        '/pets/{petId}': {
          get: { operationId: 'getPet', parameters: petId, responses: { '200': json(ref('Status')) } },
          delete: { operationId: 'deletePet', parameters: petId, responses: { '200': json(ref('Status')) } },
        },
      },
      components: { schemas: { Status: status } },
    });
    // The script of the issue, line for line.
    const plans = operationsOf(spec).map((op) => {
      const { isModelResponse, responseModelName } = planOperation(op);
      return `${op.name}: ${JSON.stringify({ isModelResponse, responseModelName })}`;
    });
    const signatures = resourceSource(spec)
      .split('\n')
      .filter((line) => line.includes('Promise<'))
      .map((line) => line.trim());
    expect([...plans, ...signatures].join('\n')).toMatchInlineSnapshot(`
      "getPet: {"isModelResponse":false,"responseModelName":null}
      deletePet: {"isModelResponse":false,"responseModelName":null}
      async getPet(petId: string): Promise<Status> {
      async deletePet(petId: string): Promise<void> {"
    `);
  });
});

describe('reference emitter: a DELETE method whose response body is no model', () => {
  let results: Result[];
  beforeAll(async () => {
    results = await resultsOf('3.1.0', rows);
  });
  const resultOf = (name: string): Result => results.find((result) => result.row.name === name)!;

  it.each([
    ['an enum', 'Enum', 'Status'],
    ['a string', 'String', 'string'],
    ['an array of strings', 'ArrayOfStrings', 'string[]'],
    ['a map of strings', 'MapOfStrings', 'Record<string, string>'],
  ])('is void for %s, and the GET method has the type of the body', (_body, name, bodyType) => {
    const result = resultOf(name);
    expect(result.deleteType).toBe('void');
    expect(result.getType).toBe(bodyType);
    expect(result.isModelResponse).toBe(false);
    // The operation declares that body: the IR has its type and its media type.
    expect(result.operation.response.kind).not.toBe('model');
    expect(result.operation.responseContentTypes).toEqual(['application/json']);
  });

  it('is void for an operation that declares no response body', () => {
    expect(resultOf('NoContent').deleteType).toBe('void');
    expect(resultOf('NoContent').operation.responseContentTypes).toBeUndefined();
  });

  it('is the model for a response body that is a model', () => {
    expect(resultOf('Model').deleteType).toBe('Pet');
    expect(resultOf('Model').getType).toBe('Pet');
  });

  // The row `ArrayOfNullableModels` has the text that the type mapper of the
  // reference emitter writes for an array of a nullable type: `Pet | null[]`,
  // without parentheses. That text is not the subject of this file.
  it('has the types of this table for each row', () => {
    expect(table(results)).toMatchInlineSnapshot(`
      "Enum: GET Promise<Status> | DELETE Promise<void> | isModelResponse false | responseModelName null
      String: GET Promise<string> | DELETE Promise<void> | isModelResponse false | responseModelName null
      ArrayOfStrings: GET Promise<string[]> | DELETE Promise<void> | isModelResponse false | responseModelName null
      MapOfStrings: GET Promise<Record<string, string>> | DELETE Promise<void> | isModelResponse false | responseModelName null
      InlineEnum: GET Promise<GetInlineEnumResponse> | DELETE Promise<void> | isModelResponse false | responseModelName null
      Integer: GET Promise<number> | DELETE Promise<void> | isModelResponse false | responseModelName null
      Number: GET Promise<number> | DELETE Promise<void> | isModelResponse false | responseModelName null
      Boolean: GET Promise<boolean> | DELETE Promise<void> | isModelResponse false | responseModelName null
      Constant: GET Promise<"deleted"> | DELETE Promise<void> | isModelResponse false | responseModelName null
      ArrayOfEnums: GET Promise<Status[]> | DELETE Promise<void> | isModelResponse false | responseModelName null
      ArrayOfModelArrays: GET Promise<Pet[][]> | DELETE Promise<void> | isModelResponse false | responseModelName null
      ArrayOfModelMaps: GET Promise<Record<string, Pet>[]> | DELETE Promise<void> | isModelResponse false | responseModelName null
      MapOfModels: GET Promise<Record<string, Pet>> | DELETE Promise<void> | isModelResponse false | responseModelName null
      UnionWithoutModel: GET Promise<string | number> | DELETE Promise<void> | isModelResponse false | responseModelName null
      UnionWithModelArray: GET Promise<string | Pet[]> | DELETE Promise<void> | isModelResponse false | responseModelName null
      NullableString: GET Promise<string | null> | DELETE Promise<void> | isModelResponse false | responseModelName null
      NullableEnum: GET Promise<Status | null> | DELETE Promise<void> | isModelResponse false | responseModelName null
      SchemaWithNoType: GET Promise<unknown> | DELETE Promise<void> | isModelResponse false | responseModelName null
      ObjectWithNoProperty: GET Promise<Record<string, unknown>> | DELETE Promise<void> | isModelResponse false | responseModelName null
      TextPlainString: GET Promise<string> | DELETE Promise<void> | isModelResponse false | responseModelName null
      EnumOfComponentsResponses: GET Promise<Status> | DELETE Promise<void> | isModelResponse false | responseModelName null
      Model: GET Promise<Pet> | DELETE Promise<Pet> | isModelResponse true | responseModelName Pet
      NullableModel: GET Promise<Pet | null> | DELETE Promise<Pet | null> | isModelResponse true | responseModelName Pet
      ModelThatAdmitsNull: GET Promise<MaybePet | null> | DELETE Promise<MaybePet | null> | isModelResponse true | responseModelName MaybePet
      InlineObject: GET Promise<GetInlineObjectResponse> | DELETE Promise<DeleteInlineObjectResponse> | isModelResponse true | responseModelName DeleteInlineObjectResponse
      AllOf: GET Promise<GetAllOfResponse> | DELETE Promise<DeleteAllOfResponse> | isModelResponse true | responseModelName DeleteAllOfResponse
      ArrayOfModels: GET Promise<Pet[]> | DELETE Promise<Pet[]> | isModelResponse true | responseModelName Pet
      ArrayOfNullableModels: GET Promise<Pet | null[]> | DELETE Promise<Pet | null[]> | isModelResponse true | responseModelName Pet
      NullableArrayOfModels: GET Promise<Pet[] | null> | DELETE Promise<Pet[] | null> | isModelResponse true | responseModelName Pet
      UnionOfModels: GET Promise<Pet | Cat> | DELETE Promise<Pet | Cat> | isModelResponse true | responseModelName Pet
      UnionOfStringAndModel: GET Promise<string | Pet> | DELETE Promise<string | Pet> | isModelResponse true | responseModelName Pet
      UnionOfEnumAndModel: GET Promise<Status | Pet> | DELETE Promise<Status | Pet> | isModelResponse true | responseModelName Pet
      Accepted: GET Promise<Pet> | DELETE Promise<Pet> | isModelResponse true | responseModelName Pet
      ModelAndNoContent: GET Promise<Pet> | DELETE Promise<Pet> | isModelResponse true | responseModelName Pet
      NoContent: GET Promise<Status> | DELETE Promise<void> | isModelResponse false | responseModelName null
      OkWithNoContent: GET Promise<Status> | DELETE Promise<void> | isModelResponse false | responseModelName null
      OkWithEmptyContent: GET Promise<Status> | DELETE Promise<void> | isModelResponse false | responseModelName null
      OkAndUntypedAccepted: GET Promise<unknown> | DELETE Promise<void> | isModelResponse false | responseModelName null
      RangeModel: GET Promise<unknown> | DELETE Promise<void> | isModelResponse false | responseModelName null
      DefaultModel: GET Promise<unknown> | DELETE Promise<void> | isModelResponse false | responseModelName null
      EnumAndNoContent: GET Promise<Status> | DELETE Promise<void> | isModelResponse false | responseModelName null
      NoContentAndAcceptedEnum: GET Promise<Status> | DELETE Promise<void> | isModelResponse false | responseModelName null"
    `);
  });

  it('is void when, and only when, isModelResponse of the plan is false', () => {
    expect(results).toHaveLength(rows.length);
    for (const result of results) {
      expect(result.deleteType === 'void', result.row.name).toBe(!result.isModelResponse);
    }
    // The two groups have rows. A row that leaves its group fails here.
    expect(noModelRows.map((row) => resultOf(row.name).isModelResponse)).toEqual(noModelRows.map(() => false));
    expect(modelRows.map((row) => resultOf(row.name).isModelResponse)).toEqual(modelRows.map(() => true));
  });

  it('has a plan that the HTTP method does not change', () => {
    for (const { operation, isModelResponse, responseModelName, row } of results) {
      const asGet = planOperation({ ...operation, httpMethod: 'get' });
      expect(asGet.isModelResponse, row.name).toBe(isModelResponse);
      expect(asGet.responseModelName, row.name).toBe(responseModelName);
    }
  });

  // The emitter contract says: `isModelResponse: false` does not tell whether
  // the primary response declares a body, and `op.responseContentTypes` does.
  it('has responseContentTypes when, and only when, the primary response declares a media type', () => {
    for (const { operation, row } of results) {
      expect(operation.responseContentTypes !== undefined, row.name).toBe(row.mediaType);
    }
    const withoutModel = results.filter((result) => !result.isModelResponse);
    const declared = withoutModel.filter((result) => result.row.mediaType).map((result) => result.row.name);
    const notDeclared = withoutModel.filter((result) => !result.row.mediaType).map((result) => result.row.name);
    // `isModelResponse` is `false` in the two groups.
    expect(declared).toEqual([...noModelRows.map((row) => row.name), 'EnumAndNoContent', 'NoContentAndAcceptedEnum']);
    expect(notDeclared).toEqual([
      'NoContent',
      'OkWithNoContent',
      'OkWithEmptyContent',
      'OkAndUntypedAccepted',
      'RangeModel',
      'DefaultModel',
    ]);
  });
});

// The rows that the two OpenAPI versions write differently: `null` beside a
// type, and a constant. Each other row is the same document for 3.0.3.
// In 3.0.3, `nullable: true` beside an `allOf` with no `type` adds no `null`.
// Thus `NullableEnum`, `NullableModel` and `ArrayOfNullableModels` have no
// `null` here, and `ModelThatAdmitsNull` has one.
describe('reference emitter: a DELETE method whose response body is no model, OpenAPI 3.0.3', () => {
  it('has the types of this table for each row that 3.0.3 writes differently', async () => {
    const versioned = rows.filter((row) => row.versioned);
    const results = await resultsOf('3.0.3', versioned);
    expect(table(results)).toMatchInlineSnapshot(`
      "Constant: GET Promise<"deleted"> | DELETE Promise<void> | isModelResponse false | responseModelName null
      NullableString: GET Promise<string | null> | DELETE Promise<void> | isModelResponse false | responseModelName null
      NullableEnum: GET Promise<Status> | DELETE Promise<void> | isModelResponse false | responseModelName null
      NullableModel: GET Promise<Pet> | DELETE Promise<Pet> | isModelResponse true | responseModelName Pet
      ModelThatAdmitsNull: GET Promise<MaybePet | null> | DELETE Promise<MaybePet | null> | isModelResponse true | responseModelName MaybePet
      ArrayOfNullableModels: GET Promise<Pet[]> | DELETE Promise<Pet[]> | isModelResponse true | responseModelName Pet
      NullableArrayOfModels: GET Promise<Pet[] | null> | DELETE Promise<Pet[] | null> | isModelResponse true | responseModelName Pet"
    `);
    for (const result of results) {
      expect(result.deleteType === 'void', result.row.name).toBe(!result.isModelResponse);
    }
  });
});
