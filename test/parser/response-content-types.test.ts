import { describe, it, expect, vi, afterEach } from 'vitest';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseSpec } from '../../src/parser/parse.js';
import { extractOperations } from '../../src/parser/operations.js';
import { collectInlineEnumsFromOperations } from '../../src/parser/collect-inline-enums.js';
import { validateModelRefs } from '../../src/parser/normalize-model-refs.js';
import { diffSpecs } from '../../src/differ/diff.js';
import {
  collectAlternateResponseContents,
  collectResponseBodyTypes,
  collectModelRefs,
  collectEnumRefs,
  collectOperationTypeRefs,
  assignModelsToServices,
} from '../../src/ir/types.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';
import type { ApiSpec, Enum, Model, Operation, ResponseContent, Service, TypeRef } from '../../src/ir/types.js';
// These tests pin the per-operation error body naming (`<Op>Error<code>`) that
// the collapse pass folds onto shared models by default
// (src/parser/collapse-error-bodies.ts); they parse with
// `collapseErrorBodies: false` to keep exercising it.

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(__dirname, '../fixtures/response-content-types.yml');

/** Parse an inline OpenAPI document through the whole pipeline (models, enums, ref validation). */
async function parseDocument(document: Record<string, unknown>): Promise<ApiSpec> {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-response-content-types-'));
  try {
    const file = join(dir, 'spec.json');
    writeFileSync(file, JSON.stringify(document));
    return await parseSpec(file, { collapseErrorBodies: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** An OpenAPI 3.1 document with the given paths and component schemas. */
function document(paths: Record<string, unknown>, schemas: Record<string, unknown> = {}): Record<string, unknown> {
  return { openapi: '3.1.0', info: { title: 'Test', version: '1' }, paths, components: { schemas } };
}

/** A GET operation whose 200 declares the given content map (and headers, when given). */
function getWith(
  operationId: string,
  content: Record<string, unknown>,
  responses: Record<string, unknown> = {},
  headers?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    get: {
      operationId,
      responses: { '200': { description: 'ok', ...(headers && { headers }), content }, ...responses },
    },
  };
}

const str = { type: 'string' };
const obj = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});
/** A title-mapped variant: a title and the `kind` const every variant pins (`titleMappedDiscriminatorProperty`). */
const titled = (title: string, kind: string, properties: Record<string, unknown>) => ({
  title,
  type: 'object',
  properties: { kind: { const: kind }, ...properties },
});
/** A title-mapped `oneOf` of `Circle` and `Square`, with the given extra `Circle` properties. */
const shapes = (circle: Record<string, unknown>, square: Record<string, unknown> = { side: str }) => ({
  oneOf: [titled('Circle', 'circle', circle), titled('Square', 'square', square)],
});

/** Extract the only operation declared in an inline paths object. */
function singleOperation(paths: Record<string, unknown>): { operation: Operation; inlineModels: Model[] } {
  const { services, inlineModels } = extractOperations(paths as never);
  const operations = services.flatMap((s) => s.operations);
  expect(operations).toHaveLength(1);
  return { operation: operations[0], inlineModels };
}

/** A GET /things operation whose 200 declares the given content map. */
function getWithContent(content: Record<string, unknown>) {
  return { '/things': { get: { operationId: 'listThings', responses: { '200': { description: 'ok', content } } } } };
}

function findOp(spec: ApiSpec, name: string): Operation {
  const op = spec.services.flatMap((s) => s.operations).find((o) => o.name === name);
  if (!op) throw new Error(`no operation named ${name}`);
  return op;
}

function fieldsOf(spec: ApiSpec, modelName: string): string[] | undefined {
  return spec.models.find((m) => m.name === modelName)?.fields.map((f) => f.name);
}

function typeOf(op: Operation, contentType: string): TypeRef | undefined {
  return op.responseContents?.find((c) => c.contentType === contentType)?.type;
}

function unresolvedWarnings(warn: { mock: { calls: unknown[][] } }): string[] {
  return warn.mock.calls.map((call) => String(call[0])).filter((m) => m.includes('Unresolved'));
}

const op = (over: Partial<Operation>): Operation => ({
  name: 'get',
  httpMethod: 'get',
  path: '/things',
  pathParams: [],
  queryParams: [],
  headerParams: [],
  response: { kind: 'primitive', type: 'unknown' },
  errors: [],
  injectIdempotencyKey: false,
  ...over,
});

describe('response content types', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('through parseSpec (issue #211 repro)', () => {
    it('keeps every media type of the card beside the unchanged fixed-order pick', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const card = findOp(spec, 'renderPetCard');

      // The fixed-order pick is untouched: the PDF still wins and reads as binary.
      expect(card.response).toEqual({ kind: 'primitive', type: 'string', format: 'binary' });
      expect(card.successResponses).toBeUndefined();
      expect(card.responseContentTypes).toEqual(['text/html', 'application/pdf']);
      expect(card.responseContents).toMatchInlineSnapshot(`
        [
          {
            "contentType": "text/html",
            "type": {
              "kind": "primitive",
              "type": "string",
            },
          },
          {
            "contentType": "application/pdf",
            "type": {
              "format": "binary",
              "kind": "primitive",
              "type": "string",
            },
          },
        ]
      `);
    });

    it('shares the primary entry with `response`, and the operation lists with the primary success entry', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const report = findOp(spec, 'getReport');
      expect(report.responseContents?.[0].contentType).toBe('application/json');
      expect(report.responseContents?.[0].type).toBe(report.response);

      const job = findOp(spec, 'startJob');
      const primary = job.successResponses![0];
      expect(primary.statusCode).toBe(200);
      expect(job.response).toBe(primary.type);
      expect(job.responseContentTypes).toBe(primary.contentTypes);
      expect(job.responseContents).toBe(primary.contents);
      expect(primary.contents![0].type).toBe(primary.type);
      // Each alternate 2xx entry shares its own type with its own entry.
      for (const entry of job.successResponses!) expect(entry.contents![0].type).toBe(entry.type);
    });

    it('keeps media types verbatim — parameters, vendor suffixes and wildcards — in document order', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      expect(findOp(spec, 'getReport').responseContentTypes).toEqual([
        'application/json',
        'application/vnd.api+json',
        'application/json; charset=utf-8',
      ]);
      expect(findOp(spec, 'downloadExport').responseContentTypes).toEqual(['application/zip', '*/*', 'application/*']);
    });

    it('types a secondary media type the way the fixed-order pick would had it been declared alone', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const exports = findOp(spec, 'downloadExport');
      // Outside the fixed order the schema decides, and no schema is unknown.
      expect(typeOf(exports, '*/*')).toEqual({ kind: 'primitive', type: 'string', format: 'binary' });
      expect(typeOf(exports, 'application/*')).toEqual({ kind: 'primitive', type: 'unknown' });
      const avatar = findOp(spec, 'getPetAvatar');
      expect(typeOf(avatar, 'image/png')).toEqual({ kind: 'primitive', type: 'unknown' });
      expect(typeOf(avatar, 'image/webp')).toEqual({ kind: 'primitive', type: 'string', format: 'binary' });
      // A text type is a string whatever its schema says, exactly as when it is primary.
      expect(typeOf(findOp(spec, 'getStatus'), 'text/plain')).toEqual({ kind: 'primitive', type: 'string' });
      // A parameterized JSON type referencing a component is that component.
      expect(typeOf(findOp(spec, 'getReport'), 'application/json; charset=utf-8')).toEqual({
        kind: 'model',
        name: 'Report',
      });
    });

    it('materializes an inline body under a secondary media type as a model named after it, nested objects included', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });

      expect(findOp(spec, 'getReport').responseContents?.[1]).toEqual({
        contentType: 'application/vnd.api+json',
        type: { kind: 'model', name: 'GetReportApplicationVndApiJsonResponse' },
      });
      expect(fieldsOf(spec, 'GetReportApplicationVndApiJsonResponse')).toEqual(['data', 'links']);
      expect(fieldsOf(spec, 'GetReportApplicationVndApiJsonResponseLink')).toEqual(['self']);
      // An error body is named for its role. The +json body is the error's
      // `type` (#235), named `<Op>Error<code>` like an inline application/json
      // body and materialized under that name (#236), not under the media
      // type's; only a secondary body is named after its media type.
      expect(findOp(spec, 'renderPetCard').errors[1].type).toEqual({ kind: 'model', name: 'RenderPetCardError500' });
      expect(fieldsOf(spec, 'RenderPetCardError500')).toEqual(['title', 'detail']);
      expect(fieldsOf(spec, 'RenderPetCardError500ApplicationProblemJson')).toBeUndefined();
      expect(fieldsOf(spec, 'RenderPetCardError500ApplicationYaml')).toEqual(['message']);
      // Without an operationId the path names it, as it names the primary body.
      expect(findOp(spec, 'getPetAvatar').responseContents?.[3].type).toEqual({
        kind: 'model',
        name: 'PetsByPetIdAvatarGetApplicationVndPetJsonResponse',
      });
      expect(fieldsOf(spec, 'PetsByPetIdAvatarGetApplicationVndPetJsonResponse')).toEqual(['url', 'width']);
      expect(unresolvedWarnings(warn)).toEqual([]);
    });

    it('resolves every model and enum reachable only through a content entry', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const modelNames = new Set(spec.models.map((m) => m.name));
      const enumNames = new Set(spec.enums.map((e) => e.name));
      const walked: string[] = [];
      for (const operation of spec.services.flatMap((s) => s.operations)) {
        for (const content of collectAlternateResponseContents(operation)) {
          walked.push(`${operation.name} ${content.contentType}`);
          for (const name of collectModelRefs(content.type)) {
            expect(modelNames, `${operation.name} ${content.contentType} → model ${name}`).toContain(name);
          }
          for (const name of collectEnumRefs(content.type)) {
            expect(enumNames, `${operation.name} ${content.contentType} → enum ${name}`).toContain(name);
          }
        }
      }
      expect(walked).toMatchInlineSnapshot(`
        [
          "renderPetCard text/html",
          "renderPetCard text/html",
          "renderPetCard application/yaml",
          "getPetAvatar image/png",
          "getPetAvatar image/webp",
          "getPetAvatar application/vnd.pet+json",
          "getReport application/vnd.api+json",
          "getReport application/json; charset=utf-8",
          "getReport text/plain",
          "downloadExport */*",
          "downloadExport application/*",
          "getStatus application/vnd.status+json",
          "getStatus text/plain",
          "startJob application/x-ndjson",
          "startJob application/x-ndjson",
          "startJob application/x-ndjson",
          "getLegacy text/html",
          "getCard application/vnd.card+json",
        ]
      `);
    });

    it('names an inline shape on a later status code for that code, identical to the 200 or not (#538)', async () => {
      // The 201's body is the 200's shape and the 202's another: each is
      // named for its status code, so neither follows the 200's model.
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const job = findOp(spec, 'startJob');
      const ndjson = (code: number) => job.successResponses!.find((r) => r.statusCode === code)!.contents![1].type;
      expect(ndjson(200)).toEqual({ kind: 'model', name: 'StartJobApplicationXNdjsonResponse' });
      expect(ndjson(201)).toEqual({ kind: 'model', name: 'StartJobApplicationXNdjsonResponse201' });
      expect(ndjson(202)).toEqual({ kind: 'model', name: 'StartJobApplicationXNdjsonResponse202' });
      expect(fieldsOf(spec, 'StartJobApplicationXNdjsonResponse')).toEqual(['id', 'state']);
      expect(fieldsOf(spec, 'StartJobApplicationXNdjsonResponse201')).toEqual(['id', 'state']);
      expect(fieldsOf(spec, 'StartJobApplicationXNdjsonResponse202')).toEqual(['id', 'state', 'eta']);
      expect(spec.models.filter((m) => m.name.startsWith('StartJobApplicationXNdjson'))).toHaveLength(3);
    });

    it('steps around a component schema that already owns the derived name with a different shape', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      expect(findOp(spec, 'getCard').responseContents?.[1].type).toEqual({
        kind: 'model',
        name: 'GetCardApplicationVndCardJsonResponse200',
      });
      expect(fieldsOf(spec, 'GetCardApplicationVndCardJsonResponse')).toEqual(['back']);
      expect(fieldsOf(spec, 'GetCardApplicationVndCardJsonResponse200')).toEqual(['front']);
    });

    it('promotes an inline enum under a secondary media type to spec.enums', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      expect(findOp(spec, 'getStatus').responseContents?.[1].type).toMatchObject({
        kind: 'enum',
        name: 'GetStatusApplicationVndStatusJsonResponse',
      });
      const promoted = spec.enums.find((e) => e.name === 'GetStatusApplicationVndStatusJsonResponse');
      expect(promoted?.values.map((v) => v.value)).toEqual(['ok', 'degraded', 'down']);
    });

    it('leaves a response that declares no media type without the fields', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const health = findOp(spec, 'getHealth');
      expect(Object.keys(health)).not.toContain('responseContentTypes');
      expect(Object.keys(health)).not.toContain('responseContents');
      expect(health.successResponses?.map((r) => r.statusCode)).toEqual([200, 204]);
      for (const entry of health.successResponses!) {
        // 200 with `content: {}` and a bodiless 204 alike.
        expect(Object.keys(entry)).not.toContain('contentTypes');
        expect(Object.keys(entry)).not.toContain('contents');
      }
      expect(collectAlternateResponseContents(health)).toEqual([]);
    });

    it("types a redirect's body without reading it into the redirect's unknown type", async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const legacy = findOp(spec, 'getLegacy');
      expect(legacy.response).toEqual({ kind: 'primitive', type: 'unknown' });
      expect(legacy.responseContentTypes).toEqual(['text/html']);
      expect(legacy.responseContents).toEqual([
        { contentType: 'text/html', type: { kind: 'primitive', type: 'string' } },
      ]);
      // Not read from any media type, so the entry is reachable only through itself.
      expect(collectAlternateResponseContents(legacy)).toEqual(legacy.responseContents);
    });

    it('keeps error media types, sharing the application/json entry with `type`', async () => {
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const [notFound, problem] = findOp(spec, 'renderPetCard').errors;

      expect(notFound.statusCode).toBe(404);
      expect(notFound.type).toEqual({ kind: 'model', name: 'Error' });
      expect(notFound.contentTypes).toEqual(['application/json', 'text/html']);
      expect(notFound.contents?.[0].type).toBe(notFound.type);
      expect(notFound.contents?.[1]).toEqual({ contentType: 'text/html', type: { kind: 'primitive', type: 'string' } });

      // No application/json: `type` is read from the +json entry (#235), named
      // like an inline application/json body (`<Op>Error<code>`, #236), and
      // that entry shares it. The lists stay, since `application/problem+json`
      // is not the plain `application/json` a reader would otherwise assume.
      expect(problem.statusCode).toBe(500);
      expect(problem.type).toEqual({ kind: 'model', name: 'RenderPetCardError500' });
      expect(problem.contentTypes).toEqual(['application/problem+json', 'application/yaml']);
      expect(problem.contents).toEqual([
        { contentType: 'application/problem+json', type: problem.type },
        { contentType: 'application/yaml', type: { kind: 'model', name: 'RenderPetCardError500ApplicationYaml' } },
      ]);
      expect(problem.contents?.[0].type).toBe(problem.type);
    });

    it('materializes an inline application/json error body under `<Op>Error<code>`, shared with its content entry, with no warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const spec = await parseSpec(FIXTURE, { collapseErrorBodies: false });
      const report = findOp(spec, 'getReport');
      const [invalid] = report.errors;

      // The operation-qualified name (#236), never the unqualified `Error<code>` nothing created.
      expect(invalid.statusCode).toBe(422);
      expect(invalid.type).toEqual({ kind: 'model', name: 'GetReportError422' });
      expect(fieldsOf(spec, 'GetReportError422')).toEqual(['message']);
      expect(invalid.contents?.[0].type).toBe(invalid.type);
      expect(invalid.contents?.[1]).toEqual({ contentType: 'text/plain', type: { kind: 'primitive', type: 'string' } });
      expect(spec.models.map((m) => m.name)).not.toContain('Error422');
      // The media type's own name (`GetReportError422ApplicationJson`) is for a secondary body, never the JSON body `type` is read from.
      expect(spec.models.some((m) => m.name.startsWith('GetReport') && m.name.endsWith('Error'))).toBe(false);
      // The shared entry is reached through `errors[].type`, never through the
      // content walk, so it raises no unresolved-reference warning either.
      expect(collectAlternateResponseContents(report).map((c) => c.contentType)).toEqual([
        'application/vnd.api+json',
        'application/json; charset=utf-8',
        'text/plain',
      ]);
      expect(unresolvedWarnings(warn)).toEqual([]);
    });
  });

  describe('through extractOperations', () => {
    /** A GET /things operation whose 400 declares the given content map (or none). */
    function getWithErrorContent(content?: Record<string, unknown>) {
      return {
        '/things': {
          get: {
            operationId: 'listThings',
            responses: {
              '200': { description: 'ok', content: { 'application/json': { schema: { type: 'string' } } } },
              '400': { description: 'bad', ...(content && { content }) },
            },
          },
        },
      };
    }

    it('keeps an error that declares only application/json with a schema in exactly its old shape', () => {
      const { operation } = singleOperation(
        getWithErrorContent({ 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }),
      );
      expect(operation.errors).toEqual([
        { statusCode: 400, type: { kind: 'model', name: 'Error' }, description: 'bad' },
      ]);
      expect(Object.keys(operation.errors[0])).toEqual(['statusCode', 'type', 'description']);
    });

    it('keeps an error with no content, or an empty content map, without the lists', () => {
      const bare = [{ statusCode: 400, type: undefined, description: 'bad' }];
      expect(singleOperation(getWithErrorContent()).operation.errors).toEqual(bare);
      expect(singleOperation(getWithErrorContent({})).operation.errors).toEqual(bare);
    });

    it('keeps the lists on an error whose application/json body has no schema, since `type` says nothing', () => {
      const { operation } = singleOperation(getWithErrorContent({ 'application/json': {} }));
      expect(operation.errors).toEqual([
        {
          statusCode: 400,
          type: undefined,
          description: 'bad',
          contentTypes: ['application/json'],
          contents: [{ contentType: 'application/json', type: { kind: 'primitive', type: 'unknown' } }],
        },
      ]);
    });

    it('keeps the lists on an error that declares a media type beside application/json, sharing the JSON entry', () => {
      const { operation } = singleOperation(
        getWithErrorContent({
          'application/json': { schema: { $ref: '#/components/schemas/Error' } },
          'text/html': { schema: { type: 'string' } },
        }),
      );
      const [error] = operation.errors;
      expect(error.contentTypes).toEqual(['application/json', 'text/html']);
      expect(error.contents?.[0].type).toBe(error.type);
      expect(error.contents?.[1]).toEqual({ contentType: 'text/html', type: { kind: 'primitive', type: 'string' } });
    });

    it('lets a typed media type win over a schema-less application/json, which reads as unknown', () => {
      const { operation } = singleOperation(
        getWithContent({ 'application/json': {}, 'text/html': { schema: { type: 'string' } } }),
      );
      expect(operation.response).toEqual({ kind: 'primitive', type: 'string' });
      expect(operation.responseContents).toEqual([
        { contentType: 'application/json', type: { kind: 'primitive', type: 'unknown' } },
        { contentType: 'text/html', type: { kind: 'primitive', type: 'string' } },
      ]);
      expect(operation.responseContents?.[1].type).toBe(operation.response);
    });

    it('gives two parameterizations of one media type distinct models', () => {
      const { operation, inlineModels } = singleOperation(
        getWithContent({
          'application/json': { schema: { $ref: '#/components/schemas/Thing' } },
          'application/vnd.thing+json; version=1': {
            schema: { type: 'object', properties: { a: { type: 'string' } } },
          },
          'application/vnd.thing+json; version=2': {
            schema: { type: 'object', properties: { b: { type: 'string' } } },
          },
        }),
      );
      expect(operation.responseContents?.map((c) => c.type)).toEqual([
        { kind: 'model', name: 'Thing' },
        { kind: 'model', name: 'ListThingsApplicationVndThingJsonVersion1Response' },
        { kind: 'model', name: 'ListThingsApplicationVndThingJsonVersion2Response' },
      ]);
      expect(inlineModels.map((m) => [m.name, m.fields.map((f) => f.name)])).toEqual([
        ['ListThingsApplicationVndThingJsonVersion1Response', ['a']],
        ['ListThingsApplicationVndThingJsonVersion2Response', ['b']],
      ]);
    });

    it('reads a wildcard segment as Any when naming', () => {
      const { operation } = singleOperation(
        getWithContent({
          'application/json': { schema: { $ref: '#/components/schemas/Thing' } },
          'application/*': { schema: { type: 'object', properties: { blob: { type: 'string' } } } },
        }),
      );
      expect(operation.responseContents?.[1].type).toEqual({ kind: 'model', name: 'ListThingsApplicationAnyResponse' });
    });

    it("falls back to Content for a media type the caser reduces to nothing, so it cannot take the primary body's name", () => {
      const { operation, inlineModels } = singleOperation(
        getWithContent({
          'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } },
          '/': { schema: { type: 'object', properties: { raw: { type: 'string' } } } },
        }),
      );
      expect(operation.response).toEqual({ kind: 'model', name: 'ListThingsResponse' });
      expect(operation.responseContents?.[1].type).toEqual({ kind: 'model', name: 'ListThingsContentResponse' });
      expect(inlineModels.map((m) => [m.name, m.fields.map((f) => f.name)])).toEqual([
        ['ListThingsResponse', ['id']],
        ['ListThingsContentResponse', ['raw']],
      ]);
    });

    // The items of the array have the name of the body with `Item` in the place of `Response`, as the
    // items of `response` have. The union has the names that `schemaToTypeRef` gives.
    it('types an inline array and union under a secondary media type as schemaToTypeRef names them', () => {
      const { operation, inlineModels } = singleOperation(
        getWithContent({
          'application/json': { schema: { $ref: '#/components/schemas/Thing' } },
          'application/vnd.list+json': {
            schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
          },
          'application/vnd.either+json': {
            schema: {
              oneOf: [
                { type: 'object', properties: { a: { type: 'string' } } },
                { type: 'object', properties: { b: { type: 'string' } } },
              ],
            },
          },
        }),
      );
      expect(operation.responseContents?.slice(1)).toMatchInlineSnapshot(`
        [
          {
            "contentType": "application/vnd.list+json",
            "type": {
              "items": {
                "kind": "model",
                "name": "ListThingsApplicationVndListJsonItem",
              },
              "kind": "array",
            },
          },
          {
            "contentType": "application/vnd.either+json",
            "type": {
              "compositionKind": "oneOf",
              "kind": "union",
              "variants": [
                {
                  "kind": "model",
                  "name": "ListThingsApplicationVndEitherJsonResponse",
                },
                {
                  "kind": "model",
                  "name": "ListThingsApplicationVndEitherJsonResponseWithB",
                },
              ],
            },
          },
        ]
      `);
      expect(inlineModels.map((m) => [m.name, m.fields.map((f) => f.name)])).toMatchInlineSnapshot(`
        [
          [
            "ListThingsApplicationVndListJsonItem",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndEitherJsonResponse",
            [
              "a",
            ],
          ],
          [
            "ListThingsApplicationVndEitherJsonResponseWithB",
            [
              "b",
            ],
          ],
        ]
      `);
    });
  });

  describe('collectAlternateResponseContents', () => {
    const string: TypeRef = { kind: 'primitive', type: 'string' };

    it('yields each list once and skips the entry that shares the response type', () => {
      const primaryType: TypeRef = { kind: 'model', name: 'Thing' };
      const html: ResponseContent = { contentType: 'text/html', type: string };
      const primary: ResponseContent[] = [{ contentType: 'application/json', type: primaryType }, html];
      const createdType: TypeRef = { kind: 'model', name: 'Thing' }; // equal to primaryType, but another object
      const createdXml: ResponseContent = { contentType: 'application/xml', type: string };
      const redirectHtml: ResponseContent = { contentType: 'text/html', type: string };
      const errorType: TypeRef = { kind: 'model', name: 'Error' };
      const errorText: ResponseContent = { contentType: 'text/plain', type: string };
      const operation = op({
        response: primaryType,
        responseContentTypes: ['application/json', 'text/html'],
        responseContents: primary,
        successResponses: [
          { statusCode: 200, type: primaryType, contentTypes: ['application/json', 'text/html'], contents: primary },
          {
            statusCode: 201,
            type: createdType,
            contentTypes: ['application/json', 'application/xml'],
            contents: [{ contentType: 'application/json', type: createdType }, createdXml],
          },
          // Not read from any media type: every entry is reachable only through itself.
          {
            statusCode: 302,
            type: { kind: 'primitive', type: 'unknown' },
            contentTypes: ['text/html'],
            contents: [redirectHtml],
          },
        ],
        errors: [
          {
            statusCode: 404,
            type: errorType,
            contentTypes: ['application/json', 'text/plain'],
            contents: [{ contentType: 'application/json', type: errorType }, errorText],
          },
        ],
      });

      const result = collectAlternateResponseContents(operation);
      expect(result).toHaveLength(4);
      expect(result[0]).toBe(html);
      expect(result[1]).toBe(createdXml);
      expect(result[2]).toBe(redirectHtml);
      expect(result[3]).toBe(errorText);
    });

    it('yields nothing for an operation without content', () => {
      expect(collectAlternateResponseContents(op({}))).toEqual([]);
      expect(
        collectAlternateResponseContents(
          op({ successResponses: [{ statusCode: 204, type: { kind: 'primitive', type: 'unknown' } }] }),
        ),
      ).toEqual([]);
    });
  });

  describe('validateModelRefs', () => {
    it('warns about a model reachable only through a content entry that nothing defines, naming the media type', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const response: TypeRef = { kind: 'primitive', type: 'string' };
      const spec: ApiSpec = {
        name: 'Test',
        version: '1.0.0',
        baseUrl: '',
        services: [
          {
            name: 'Things',
            operations: [
              op({
                response,
                responseContentTypes: ['text/html', 'application/vnd.x+json'],
                responseContents: [
                  { contentType: 'text/html', type: response },
                  { contentType: 'application/vnd.x+json', type: { kind: 'model', name: 'Missing' } },
                ],
                errors: [
                  {
                    statusCode: 500,
                    contentTypes: ['application/problem+json'],
                    contents: [
                      {
                        contentType: 'application/problem+json',
                        type: { kind: 'array', items: { kind: 'model', name: 'AlsoMissing' } },
                      },
                    ],
                  },
                ],
              }),
            ],
          },
        ],
        models: [],
        enums: [],
        sdk: defaultSdkBehavior(),
      };

      validateModelRefs(spec);

      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        '[oagen] Warning: Unresolved model reference "Missing" (context: Things.get.contents.application/vnd.x+json)',
        '[oagen] Warning: Unresolved model reference "AlsoMissing" (context: Things.get.contents.application/problem+json)',
      ]);
    });
  });

  describe('collectInlineEnumsFromOperations', () => {
    it('promotes an inline enum reachable only through a content entry and keeps a clashing value set apart', () => {
      const first: TypeRef = { kind: 'enum', name: 'Mode', values: ['a', 'b'] };
      const second: TypeRef = { kind: 'enum', name: 'Mode', values: ['c'] };
      const content = (type: TypeRef): Partial<Operation> => ({
        responseContentTypes: ['application/json', 'application/vnd.x+json'],
        responseContents: [
          { contentType: 'application/json', type: { kind: 'primitive', type: 'unknown' } },
          { contentType: 'application/vnd.x+json', type },
        ],
      });
      const services: Service[] = [
        {
          name: 'Things',
          operations: [op({ name: 'one', ...content(first) }), op({ name: 'two', ...content(second) })],
        },
      ];
      const enums: Enum[] = [];

      // Built by hand, with no component response, so no site is shared.
      collectInlineEnumsFromOperations(services, enums, new Set());

      expect(enums.map((e) => [e.name, e.values.map((v) => v.value)])).toEqual([
        ['Mode', ['a', 'b']],
        ['Mode2', ['c']],
      ]);
      // The ref itself is renamed, so the IR keeps pointing at the enum that was promoted.
      expect(second.name).toBe('Mode2');
    });
  });

  describe('array and map variants of a union body (Greptile)', () => {
    const union = {
      oneOf: [
        { type: 'array', items: obj({ id: str }) },
        { type: 'object', additionalProperties: obj({ n: str }) },
        str,
      ],
    };

    it("materializes the inline items and values a secondary body's union variants reference", async () => {
      const spec = await parseDocument(
        document({
          '/things': getWith('listThings', {
            'application/json': { schema: str },
            'application/vnd.x+json': { schema: union },
          }),
        }),
      );
      const op = spec.services[0].operations[0];
      const vnd = op.responseContents?.find((c) => c.contentType === 'application/vnd.x+json')?.type;
      expect(vnd?.kind).toBe('union');
      const names = spec.models.map((m) => m.name);
      for (const name of collectModelRefs(vnd!)) expect(names).toContain(name);
    });

    it('keeps an object variant apart from an array variant of the same union (Greptile)', async () => {
      const spec = await parseDocument(
        document({
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: {
                content: {
                  'application/json': {
                    schema: obj({ f: { oneOf: [obj({ a: str }), { type: 'array', items: obj({ b: str, c: str }) }] } }),
                  },
                },
              },
              responses: { '204': { description: 'ok' } },
            },
          },
        }),
      );
      const fields = (name: string) => spec.models.find((m) => m.name === name)?.fields.map((f) => f.name);
      const field = spec.models.find((m) => m.name === 'CreateThingRequest')?.fields.find((f) => f.name === 'f');
      expect(field?.type).toEqual({
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [
          { kind: 'model', name: 'CreateThingRequestF' },
          { kind: 'array', items: { kind: 'model', name: 'CreateThingRequestFItem' } },
        ],
      });
      expect(fields('CreateThingRequestF')).toEqual(['a']);
      expect(fields('CreateThingRequestFItem')).toEqual(['b', 'c']);
    });

    it("steps the array variant's items past an object variant's child of the same name, in a body and in a secondary response (Greptile)", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // `item` under the object variant `…F` is `…FItem`, the very name the
      // array variant's items would take under `f_item`; the items step to
      // `f_array_item` on both sides of the parser, so neither definition
      // overwrites the other — and a secondary body, whose models all commit
      // under one registry, no longer fails the parse on the second.
      const f = { oneOf: [obj({ item: obj({ a: str }) }), { type: 'array', items: obj({ b: str, c: str }) }] };
      const spec = await parseDocument(
        document({
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: { content: { 'application/json': { schema: obj({ f }) } } },
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': { schema: str },
                    'application/vnd.thing+json': { schema: obj({ f }) },
                  },
                },
              },
            },
          },
        }),
      );
      const fields = (name: string) => spec.models.find((m) => m.name === name)?.fields.map((f) => f.name);
      for (const root of ['CreateThingRequest', 'CreateThingApplicationVndThingJsonResponse']) {
        const field = spec.models.find((m) => m.name === root)?.fields.find((f) => f.name === 'f');
        expect(field?.type).toEqual({
          kind: 'union',
          compositionKind: 'oneOf',
          variants: [
            { kind: 'model', name: `${root}F` },
            { kind: 'array', items: { kind: 'model', name: `${root}FArrayItem` } },
          ],
        });
        expect(fields(`${root}F`)).toEqual(['item']);
        expect(fields(`${root}FItem`)).toEqual(['a']);
        expect(fields(`${root}FArrayItem`)).toEqual(['b', 'c']);
      }
      expect(warn.mock.calls).toEqual([]);
    });

    it('steps the array variant past a real sibling named like its context, and reads a nullable wrapper through (Greptile)', async () => {
      const spec = await parseDocument(
        document({
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: {
                content: {
                  'application/json': {
                    schema: obj({
                      f: { oneOf: [{ type: 'array', items: obj({ b: str, c: str }) }, str] },
                      f_item: obj({ x: str }),
                      g: { oneOf: [{ oneOf: [{ type: 'array', items: obj({ id: str }) }, { type: 'null' }] }, str] },
                    }),
                  },
                },
              },
              responses: { '204': { description: 'ok' } },
            },
          },
        }),
      );
      const body = spec.models.find((m) => m.name === 'CreateThingRequest');
      const fields = (name: string) => spec.models.find((m) => m.name === name)?.fields.map((f) => f.name);
      const names = spec.models.map((m) => m.name);
      // The sibling keeps its own model; the array variant's items step on.
      expect(body?.fields.find((f) => f.name === 'f_item')?.type).toEqual({
        kind: 'model',
        name: 'CreateThingRequestFItem',
      });
      expect(fields('CreateThingRequestFItem')).toEqual(['x']);
      expect(body?.fields.find((f) => f.name === 'f')?.type).toMatchObject({
        variants: [
          { kind: 'array', items: { kind: 'model', name: 'CreateThingRequestFArrayItem' } },
          { kind: 'primitive' },
        ],
      });
      expect(fields('CreateThingRequestFArrayItem')).toEqual(['b', 'c']);
      // A nullable wrapper around the array variant is read through on both sides.
      const g = body?.fields.find((f) => f.name === 'g')?.type;
      for (const name of collectModelRefs(g!)) expect(names).toContain(name);
      expect(g).toMatchObject({
        variants: [
          { kind: 'nullable', inner: { kind: 'array', items: { kind: 'model', name: 'CreateThingRequestGItem' } } },
          { kind: 'primitive' },
        ],
      });
    });

    it('gives two collection variants of one union models of their own', async () => {
      const spec = await parseDocument(
        document({
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: {
                content: {
                  'application/json': {
                    schema: obj({
                      f: {
                        oneOf: [
                          { type: 'array', items: obj({ id: str }) },
                          { type: 'array', items: obj({ n: str }) },
                          { type: 'object', additionalProperties: obj({ v: str }) },
                        ],
                      },
                    }),
                  },
                },
              },
              responses: { '204': { description: 'ok' } },
            },
          },
        }),
      );
      const fields = (name: string) => spec.models.find((m) => m.name === name)?.fields.map((f) => f.name);
      const f = spec.models.find((m) => m.name === 'CreateThingRequest')?.fields.find((x) => x.name === 'f')?.type;
      expect(f).toMatchObject({
        variants: [
          { kind: 'array', items: { kind: 'model', name: 'CreateThingRequestFItem' } },
          { kind: 'array', items: { kind: 'model', name: 'CreateThingRequestFArrayItem' } },
          { kind: 'map', valueType: { kind: 'model', name: 'CreateThingRequestFValue' } },
        ],
      });
      expect(fields('CreateThingRequestFItem')).toEqual(['id']);
      expect(fields('CreateThingRequestFArrayItem')).toEqual(['n']);
      expect(fields('CreateThingRequestFValue')).toEqual(['v']);
    });

    it('does the same for a request-body field, which dangled the same way before', async () => {
      const spec = await parseDocument(
        document({
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: { content: { 'application/json': { schema: obj({ f: union }) } } },
              responses: { '204': { description: 'ok' } },
            },
          },
        }),
      );
      const field = spec.models.find((m) => m.name === 'CreateThingRequest')?.fields.find((f) => f.name === 'f');
      const names = spec.models.map((m) => m.name);
      for (const name of collectModelRefs(field!.type)) expect(names).toContain(name);
    });
  });

  describe('naming against every other model', () => {
    const fieldNames = (spec: ApiSpec, name: string) =>
      spec.models.find((m) => m.name === name)?.fields.map((f) => f.name);
    const vendor = (schema: unknown) => ({
      'application/json': { schema: str },
      'application/vnd.shape+json': { schema },
    });

    it(
      'terminates when a title-mapped variant collides with a differently shaped component, qualifying the variant',
      { timeout: 5000 },
      async () => {
        const spec = await parseDocument(
          document(
            { '/shapes': getWith('listShapes', vendor(shapes({ radius: str }))) },
            { Circle: obj({ diameter: str }) },
          ),
        );
        expect(findOp(spec, 'listShapes').responseContents?.[1].type).toMatchInlineSnapshot(`
          {
            "compositionKind": "oneOf",
            "discriminator": {
              "mapping": {
                "circle": "CircleListShapesApplicationVndShapeJsonResponse",
                "square": "Square",
              },
              "property": "kind",
            },
            "kind": "union",
            "variants": [
              {
                "kind": "model",
                "name": "CircleListShapesApplicationVndShapeJsonResponse",
              },
              {
                "kind": "model",
                "name": "Square",
              },
            ],
          }
        `);
        expect(spec.models.filter((m) => m.name === 'Circle')).toHaveLength(1);
        expect(fieldNames(spec, 'Circle')).toEqual(['diameter']);
        expect(fieldNames(spec, 'CircleListShapesApplicationVndShapeJsonResponse')).toEqual(['kind', 'radius']);
        expect(fieldNames(spec, 'Square')).toEqual(['kind', 'side']);
      },
    );

    it(
      "qualifies a variant whose title another operation's primary body uses for a different shape, and shares it for the same shape",
      { timeout: 5000 },
      async () => {
        const spec = await parseDocument(
          document({
            '/a': getWith('getA', { 'application/json': { schema: shapes({ radius: str }) } }),
            '/b': getWith('getB', vendor(shapes({ diameter: str }))),
            '/c': getWith('getC', vendor(shapes({ radius: str }))),
          }),
        );
        expect(spec.models.filter((m) => m.name === 'Circle')).toHaveLength(1);
        expect(fieldNames(spec, 'Circle')).toEqual(['kind', 'radius']);
        expect(findOp(spec, 'getB').responseContents?.[1].type).toMatchObject({
          kind: 'union',
          variants: [
            { kind: 'model', name: 'CircleGetBApplicationVndShapeJsonResponse' },
            { kind: 'model', name: 'Square' },
          ],
        });
        expect(fieldNames(spec, 'CircleGetBApplicationVndShapeJsonResponse')).toEqual(['kind', 'diameter']);
        // The identical shape shares the primary body's model instead.
        expect(findOp(spec, 'getC').responseContents?.[1].type).toMatchObject({
          kind: 'union',
          variants: [
            { kind: 'model', name: 'Circle' },
            { kind: 'model', name: 'Square' },
          ],
        });
        expect(spec.models.filter((m) => m.name.startsWith('CircleGetC'))).toHaveLength(0);
        expect(spec.models.filter((m) => m.name === 'Square')).toHaveLength(1);
      },
    );

    it("keeps a primary body's titled variant when the vendor alternative of the same operation gives the title another shape", async () => {
      const spec = await parseDocument(
        document({
          '/shapes': getWith('listShapes', {
            'application/json': { schema: shapes({ radius: str }) },
            'application/vnd.shape+json': { schema: shapes({ diameter: str }) },
          }),
        }),
      );
      expect(spec.models.filter((m) => m.name === 'Circle')).toHaveLength(1);
      expect(fieldNames(spec, 'Circle')).toEqual(['kind', 'radius']);
      expect(fieldNames(spec, 'CircleListShapesApplicationVndShapeJsonResponse')).toEqual(['kind', 'diameter']);
      expect(findOp(spec, 'listShapes').response).toMatchObject({
        kind: 'union',
        variants: [
          { kind: 'model', name: 'Circle' },
          { kind: 'model', name: 'Square' },
        ],
      });
    });

    it("steps around another operation's primary response model whose name the derived name would take", async () => {
      const spec = await parseDocument(
        document({
          '/a': getWith('getAApplicationVndXJson', { 'application/json': { schema: obj({ primary: str }) } }),
          '/b': getWith('getA', {
            'application/json': { schema: str },
            'application/vnd.x+json': { schema: obj({ secondary: str }) },
          }),
        }),
      );
      expect(fieldNames(spec, 'GetAApplicationVndXJsonResponse')).toEqual(['primary']);
      expect(findOp(spec, 'getA').responseContents?.[1].type).toEqual({
        kind: 'model',
        name: 'GetAApplicationVndXJsonResponse200',
      });
      expect(fieldNames(spec, 'GetAApplicationVndXJsonResponse200')).toEqual(['secondary']);
    });

    it(
      'renames a nested title-mapped variant under the body, rather than looping, when it cannot leave a taken name',
      { timeout: 5000 },
      async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const spec = await parseDocument(
          document(
            { '/shapes': getWith('listShapes', vendor(obj({ shape: shapes({ radius: str }) }))) },
            { Circle: obj({ diameter: str }) },
          ),
        );
        // No reservation reaches a variant nested below the top level, so the
        // body keeps its plain name and the variant is renamed under it, with
        // the union's reference and discriminator mapping rewritten to match
        // — as a header's or a fallback body's is. The component is untouched.
        expect(fieldNames(spec, 'Circle')).toEqual(['diameter']);
        const body = findOp(spec, 'listShapes').responseContents?.[1].type;
        expect(body).toEqual({ kind: 'model', name: 'ListShapesApplicationVndShapeJsonResponse' });
        const shape = spec.models
          .find((m) => m.name === 'ListShapesApplicationVndShapeJsonResponse')
          ?.fields.find((f) => f.name === 'shape')?.type;
        expect(shape).toMatchObject({
          kind: 'union',
          variants: [
            { kind: 'model', name: 'ListShapesApplicationVndShapeJsonResponseCircle' },
            { kind: 'model', name: 'Square' },
          ],
          discriminator: {
            property: 'kind',
            mapping: { circle: 'ListShapesApplicationVndShapeJsonResponseCircle', square: 'Square' },
          },
        });
        expect(fieldNames(spec, 'ListShapesApplicationVndShapeJsonResponseCircle')).toEqual(['kind', 'radius']);
        expect(spec.models.filter((m) => m.name === 'Circle')).toHaveLength(1);
        expect(warn.mock.calls).toEqual([]);
      },
    );

    // The items of an array body are `…Item`. Each other form has the name of the body.
    it('types every array, map, nullable and composition form schemaToTypeRef accepts, materializing each inline object', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const item = obj({ id: str });
      const spec = await parseDocument(
        document(
          {
            '/things': getWith('listThings', {
              'application/json': { schema: { $ref: '#/components/schemas/Thing' } },
              'application/vnd.items-no-type+json': { schema: { items: item } },
              'application/vnd.nullable-array+json': { schema: { type: ['array', 'null'], items: item } },
              'application/vnd.nullable-flag-array+json': { schema: { type: 'array', nullable: true, items: item } },
              'application/vnd.map+json': { schema: { type: 'object', additionalProperties: item } },
              'application/vnd.nullable-map+json': { schema: { type: ['object', 'null'], additionalProperties: item } },
              'application/vnd.map-no-type+json': { schema: { additionalProperties: item } },
              'application/vnd.nullable-object+json': { schema: { type: ['object', 'null'], properties: { id: str } } },
              'application/vnd.oneof-null+json': { schema: { oneOf: [item, { type: 'null' }] } },
              'application/vnd.allof-single+json': { schema: { allOf: [item] } },
              'application/vnd.allof-augmented+json': {
                schema: { allOf: [{ $ref: '#/components/schemas/Thing' }, obj({ extra: str })] },
              },
              'application/vnd.anyof-objects+json': { schema: { anyOf: [obj({ a: str }), obj({ b: str })] } },
              'application/vnd.nested+json': {
                schema: obj({
                  owner: obj({ name: str }),
                  tags: { items: obj({ label: str }) },
                  attrs: { type: 'object', additionalProperties: obj({ value: str }) },
                }),
              },
            }),
          },
          { Thing: obj({ id: str }) },
        ),
      );
      const op = findOp(spec, 'listThings');
      const modelNames = new Set(spec.models.map((m) => m.name));
      for (const content of collectAlternateResponseContents(op)) {
        for (const name of collectModelRefs(content.type)) {
          expect(modelNames, `${content.contentType} → ${name}`).toContain(name);
        }
      }
      // validateModelRefs walks every model's fields too, so a nested dangling ref would show here.
      expect(unresolvedWarnings(warn)).toEqual([]);
      expect(op.responseContents?.slice(1).map((c) => [c.contentType, c.type])).toMatchInlineSnapshot(`
        [
          [
            "application/vnd.items-no-type+json",
            {
              "items": {
                "kind": "model",
                "name": "ListThingsApplicationVndItemsNoTypeJsonItem",
              },
              "kind": "array",
            },
          ],
          [
            "application/vnd.nullable-array+json",
            {
              "inner": {
                "items": {
                  "kind": "model",
                  "name": "ListThingsApplicationVndNullableArrayJsonItem",
                },
                "kind": "array",
              },
              "kind": "nullable",
            },
          ],
          [
            "application/vnd.nullable-flag-array+json",
            {
              "inner": {
                "items": {
                  "kind": "model",
                  "name": "ListThingsApplicationVndNullableFlagArrayJsonItem",
                },
                "kind": "array",
              },
              "kind": "nullable",
            },
          ],
          [
            "application/vnd.map+json",
            {
              "kind": "map",
              "valueType": {
                "kind": "model",
                "name": "ListThingsApplicationVndMapJsonResponse",
              },
            },
          ],
          [
            "application/vnd.nullable-map+json",
            {
              "inner": {
                "kind": "map",
                "valueType": {
                  "kind": "model",
                  "name": "ListThingsApplicationVndNullableMapJsonResponse",
                },
              },
              "kind": "nullable",
            },
          ],
          [
            "application/vnd.map-no-type+json",
            {
              "kind": "primitive",
              "type": "unknown",
            },
          ],
          [
            "application/vnd.nullable-object+json",
            {
              "inner": {
                "kind": "model",
                "name": "ListThingsApplicationVndNullableObjectJsonResponse",
              },
              "kind": "nullable",
            },
          ],
          [
            "application/vnd.oneof-null+json",
            {
              "inner": {
                "kind": "model",
                "name": "ListThingsApplicationVndOneofNullJsonResponse",
              },
              "kind": "nullable",
            },
          ],
          [
            "application/vnd.allof-single+json",
            {
              "kind": "model",
              "name": "ListThingsApplicationVndAllofSingleJsonResponse",
            },
          ],
          [
            "application/vnd.allof-augmented+json",
            {
              "kind": "model",
              "name": "ListThingsApplicationVndAllofAugmentedJsonResponse",
            },
          ],
          [
            "application/vnd.anyof-objects+json",
            {
              "compositionKind": "anyOf",
              "kind": "union",
              "variants": [
                {
                  "kind": "model",
                  "name": "ListThingsApplicationVndAnyofObjectsJsonResponse",
                },
                {
                  "kind": "model",
                  "name": "ListThingsApplicationVndAnyofObjectsJsonResponseWithB",
                },
              ],
            },
          ],
          [
            "application/vnd.nested+json",
            {
              "kind": "model",
              "name": "ListThingsApplicationVndNestedJsonResponse",
            },
          ],
        ]
      `);
      expect(
        spec.models.filter((m) => m.name.startsWith('ListThings')).map((m) => [m.name, m.fields.map((f) => f.name)]),
      ).toMatchInlineSnapshot(`
        [
          [
            "ListThingsApplicationVndItemsNoTypeJsonItem",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndNullableArrayJsonItem",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndNullableFlagArrayJsonItem",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndMapJsonResponse",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndNullableMapJsonResponse",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndNullableObjectJsonResponse",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndOneofNullJsonResponse",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndAllofSingleJsonResponse",
            [
              "id",
            ],
          ],
          [
            "ListThingsApplicationVndAllofAugmentedJsonResponse",
            [
              "id",
              "extra",
            ],
          ],
          [
            "ListThingsApplicationVndAnyofObjectsJsonResponse",
            [
              "a",
            ],
          ],
          [
            "ListThingsApplicationVndAnyofObjectsJsonResponseWithB",
            [
              "b",
            ],
          ],
          [
            "ListThingsApplicationVndNestedJsonResponse",
            [
              "owner",
              "tags",
              "attrs",
            ],
          ],
          [
            "ListThingsApplicationVndNestedJsonResponseOwner",
            [
              "name",
            ],
          ],
          [
            "ListThingsApplicationVndNestedJsonResponseTags",
            [
              "label",
            ],
          ],
          [
            "ListThingsApplicationVndNestedJsonResponseAttr",
            [
              "value",
            ],
          ],
        ]
      `);
    });

    it('renames a nested enum of a secondary body whose name a component enum owns with other values', async () => {
      const spec = await parseDocument(
        document(
          {
            '/reports': getWith('getReport', {
              'application/json': { schema: { $ref: '#/components/schemas/Report' } },
              'application/vnd.api+json': {
                schema: obj({
                  status: { type: 'string', enum: ['x', 'y'] },
                  meta: obj({ level: { type: 'string', enum: ['low', 'high'] } }),
                }),
              },
            }),
          },
          {
            Report: obj({ id: str }),
            GetReportApplicationVndApiJsonResponseStatus: { type: 'string', enum: ['a', 'b'] },
            GetReportApplicationVndApiJsonResponseMetaLevel: { type: 'string', enum: ['one', 'two'] },
          },
        ),
      );
      const fieldType = (model: string, field: string) =>
        spec.models.find((m) => m.name === model)?.fields.find((f) => f.name === field)?.type;
      const values = (name: string) => spec.enums.find((e) => e.name === name)?.values.map((v) => v.value);
      expect(fieldType('GetReportApplicationVndApiJsonResponse', 'status')).toMatchObject({
        kind: 'enum',
        name: 'GetReportApplicationVndApiJsonResponseStatus2',
      });
      expect(fieldType('GetReportApplicationVndApiJsonResponseMeta', 'level')).toMatchObject({
        kind: 'enum',
        name: 'GetReportApplicationVndApiJsonResponseMetaLevel2',
      });
      // The component enums keep their values; the body's get their own names.
      expect(values('GetReportApplicationVndApiJsonResponseStatus')).toEqual(['a', 'b']);
      expect(values('GetReportApplicationVndApiJsonResponseStatus2')).toEqual(['x', 'y']);
      expect(values('GetReportApplicationVndApiJsonResponseMetaLevel')).toEqual(['one', 'two']);
      expect(values('GetReportApplicationVndApiJsonResponseMetaLevel2')).toEqual(['low', 'high']);
    });

    it('renames a nested enum of the primary application/json body the same way (Greptile)', async () => {
      const spec = await parseDocument(
        document(
          {
            '/reports': getWith('getReport', {
              'application/json': { schema: obj({ status: { type: 'string', enum: ['open', 'closed'] } }) },
            }),
          },
          { GetReportResponseStatus: { type: 'string', enum: ['x', 'y'] } },
        ),
      );
      const field = spec.models.find((m) => m.name === 'GetReportResponse')?.fields.find((f) => f.name === 'status');
      expect(field?.type).toMatchObject({ kind: 'enum', name: 'GetReportResponseStatus2' });
      const values = (name: string) => spec.enums.find((e) => e.name === name)?.values.map((v) => v.value);
      expect(values('GetReportResponseStatus')).toEqual(['x', 'y']);
      expect(values('GetReportResponseStatus2')).toEqual(['open', 'closed']);
    });

    it("renames a nested enum of a header's model the same way", async () => {
      // A singular service name, so the component's name survives cleanSchemaName
      // unchanged and genuinely collides with the header model's field enum.
      const spec = await parseDocument(
        document(
          {
            '/inventory': getWith(
              'getInventory',
              { 'application/json': { schema: str } },
              {},
              { 'X-Meta': { schema: obj({ policy: { type: 'string', enum: ['fast', 'slow'] } }) } },
            ),
          },
          { InventoryXMetaPolicy: { type: 'string', enum: ['retry', 'stop'] } },
        ),
      );
      const meta = spec.models.find((m) => m.name === 'InventoryXMeta');
      expect(meta?.fields[0].type).toMatchObject({ kind: 'enum', name: 'InventoryXMetaPolicy2' });
      expect(spec.enums.find((e) => e.name === 'InventoryXMetaPolicy')?.values.map((v) => v.value)).toEqual([
        'retry',
        'stop',
      ]);
      expect(spec.enums.find((e) => e.name === 'InventoryXMetaPolicy2')?.values.map((v) => v.value)).toEqual([
        'fast',
        'slow',
      ]);
    });

    it('keeps separate models for bodies whose fields differ only in their limits', () => {
      const body = (minLength: number) => obj({ name: { type: 'string', minLength } });
      const { operation, inlineModels } = singleOperation({
        '/things': {
          get: {
            operationId: 'listThings',
            responses: {
              '200': { description: 'ok', content: vendor(body(1)) },
              '201': { description: 'ok', content: vendor(body(5)) },
            },
          },
        },
      });
      expect(operation.successResponses!.map((r) => r.contents![1].type)).toEqual([
        { kind: 'model', name: 'ListThingsApplicationVndShapeJsonResponse' },
        { kind: 'model', name: 'ListThingsApplicationVndShapeJsonResponse201' },
      ]);
      expect(inlineModels.map((m) => [m.name, m.fields[0].constraints])).toEqual([
        ['ListThingsApplicationVndShapeJsonResponse', { minLength: 1 }],
        ['ListThingsApplicationVndShapeJsonResponse201', { minLength: 5 }],
      ]);
    });

    it('keeps separate models for bodies that differ only in their own limits', () => {
      const body = (minProperties: number) => obj({ name: str }, { minProperties });
      const { operation, inlineModels } = singleOperation({
        '/things': {
          get: {
            operationId: 'listThings',
            responses: {
              '200': { description: 'ok', content: vendor(body(1)) },
              '201': { description: 'ok', content: vendor(body(2)) },
            },
          },
        },
      });
      expect(operation.successResponses!.map((r) => r.contents![1].type)).toEqual([
        { kind: 'model', name: 'ListThingsApplicationVndShapeJsonResponse' },
        { kind: 'model', name: 'ListThingsApplicationVndShapeJsonResponse201' },
      ]);
      expect(inlineModels.map((m) => [m.name, m.constraints])).toEqual([
        ['ListThingsApplicationVndShapeJsonResponse', { minProperties: 1 }],
        ['ListThingsApplicationVndShapeJsonResponse201', { minProperties: 2 }],
      ]);
    });

    it('keeps separate header models for headers that differ only in their limits', () => {
      const meta = (maxLength: number) => ({ schema: obj({ etag: { type: 'string', maxLength } }) });
      const { operation, inlineModels } = singleOperation({
        '/documents': {
          get: {
            operationId: 'listDocuments',
            responses: {
              '200': { description: 'ok', headers: { 'X-Meta': meta(10) } },
              '429': { description: 'throttled', headers: { 'X-Meta': meta(20) } },
            },
          },
        },
      });
      expect(operation.responseHeaders?.[0].type).toEqual({ kind: 'model', name: 'DocumentsXMeta' });
      expect(operation.errors[0].headers?.[0].type).toEqual({ kind: 'model', name: 'DocumentsXMeta429' });
      expect(inlineModels.map((m) => [m.name, m.fields[0].constraints])).toEqual([
        ['DocumentsXMeta', { maxLength: 10 }],
        ['DocumentsXMeta429', { maxLength: 20 }],
      ]);
    });

    it('shares one model between later bodies whose shapes differ only in documentation', () => {
      // The 201 is named for itself whatever the 200 declares (#538); the
      // 202, differing from it only in a description, shares its model.
      const body = (description: string) => obj({ name: { type: 'string', description } });
      const { operation, inlineModels } = singleOperation({
        '/things': {
          get: {
            operationId: 'listThings',
            responses: {
              '200': { description: 'ok', content: vendor(body('The name.')) },
              '201': { description: 'ok', content: vendor(body('Its name.')) },
              '202': { description: 'ok', content: vendor(body('A name.')) },
            },
          },
        },
      });
      expect(operation.successResponses!.map((r) => r.contents![1].type)).toEqual([
        { kind: 'model', name: 'ListThingsApplicationVndShapeJsonResponse' },
        { kind: 'model', name: 'ListThingsApplicationVndShapeJsonResponse201' },
        { kind: 'model', name: 'ListThingsApplicationVndShapeJsonResponse201' },
      ]);
      expect(inlineModels.map((m) => m.name)).toEqual([
        'ListThingsApplicationVndShapeJsonResponse',
        'ListThingsApplicationVndShapeJsonResponse201',
      ]);
    });
  });

  describe('one precedence for an ambiguous schema', () => {
    /** Each form carries two keywords that could type it; `classifyInlineSchema` picks one for every site. */
    const ambiguous = {
      itemsOneOf: { items: obj({ id: str }), oneOf: [obj({ a: str }), obj({ b: str })] },
      itemsProperties: { items: obj({ id: str }), properties: { name: str } },
      propertiesAdditional: { type: 'object', properties: { name: str }, additionalProperties: obj({ value: str }) },
      oneOfProperties: { properties: { name: str }, oneOf: [obj({ a: str }), obj({ b: str })] },
      allOfOneOf: { allOf: [obj({ base: str })], oneOf: [obj({ a: str }), obj({ b: str })] },
    };

    it('types and materializes each form the same way under a secondary media type and as a component field', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const spec = await parseDocument(
        document(
          {
            '/things': getWith('listThings', {
              'application/json': { schema: { $ref: '#/components/schemas/Thing' } },
              'application/vnd.items-oneof+json': { schema: ambiguous.itemsOneOf },
              'application/vnd.items-properties+json': { schema: ambiguous.itemsProperties },
              'application/vnd.properties-additional+json': { schema: ambiguous.propertiesAdditional },
              'application/vnd.oneof-properties+json': { schema: ambiguous.oneOfProperties },
              'application/vnd.allof-oneof+json': { schema: ambiguous.allOfOneOf },
            }),
          },
          // `Puzzle`, not `Ambiguous`: cleanSchemaName would singularize the latter.
          { Thing: obj({ id: str }), Puzzle: obj(ambiguous) },
        ),
      );
      const op = findOp(spec, 'listThings');
      const modelNames = new Set(spec.models.map((m) => m.name));
      for (const content of collectAlternateResponseContents(op)) {
        for (const name of collectModelRefs(content.type)) {
          expect(modelNames, `${content.contentType} → ${name}`).toContain(name);
        }
      }
      const puzzle = spec.models.find((m) => m.name === 'Puzzle');
      expect(puzzle).toBeDefined();
      for (const field of puzzle?.fields ?? []) {
        for (const name of collectModelRefs(field.type))
          expect(modelNames, `Puzzle.${field.name} → ${name}`).toContain(name);
      }
      expect(unresolvedWarnings(warn)).toEqual([]);
      // No two extractors may mint one name for different shapes.
      expect(warn.mock.calls.map((call) => String(call[0])).filter((m) => m.includes('Two inline models'))).toEqual([]);

      // `oneOf` wins over `items`: the union's variants are the models, and
      // no item model takes the first variant's name.
      expect(typeOf(op, 'application/vnd.items-oneof+json')).toMatchObject({
        kind: 'union',
        variants: [
          { kind: 'model', name: 'ListThingsApplicationVndItemsOneofJsonResponse' },
          { kind: 'model', name: 'ListThingsApplicationVndItemsOneofJsonResponseWithB' },
        ],
      });
      expect(fieldsOf(spec, 'ListThingsApplicationVndItemsOneofJsonResponse')).toEqual(['a']);
      expect(fieldsOf(spec, 'ListThingsApplicationVndItemsOneofJsonResponseWithB')).toEqual(['b']);
      // `items` wins over `properties`. #g27: `bodyReadsAsArray` has that reading too, so the
      // items have the name rule of #839, `Item` for the last `Response`. Before, the items had
      // the name of the body, `ListThingsApplicationVndItemsPropertiesJsonResponse`.
      expect(typeOf(op, 'application/vnd.items-properties+json')).toEqual({
        kind: 'array',
        items: { kind: 'model', name: 'ListThingsApplicationVndItemsPropertiesJsonItem' },
      });
      expect(fieldsOf(spec, 'ListThingsApplicationVndItemsPropertiesJsonItem')).toEqual(['id']);
      // `properties` wins over `additionalProperties`.
      expect(typeOf(op, 'application/vnd.properties-additional+json')).toEqual({
        kind: 'model',
        name: 'ListThingsApplicationVndPropertiesAdditionalJsonResponse',
      });
      expect(fieldsOf(spec, 'ListThingsApplicationVndPropertiesAdditionalJsonResponse')).toContain('name');
      // `oneOf` wins over `properties` for the type, and the properties are
      // carried into each inline object variant (#282: `foldSiblingProperties`).
      expect(typeOf(op, 'application/vnd.oneof-properties+json')).toMatchObject({ kind: 'union' });
      expect(fieldsOf(spec, 'ListThingsApplicationVndOneofPropertiesJsonResponse')).toEqual(['name', 'a']);
      expect(fieldsOf(spec, 'ListThingsApplicationVndOneofPropertiesJsonResponseWithB')).toEqual(['name', 'b']);
      // `allOf` and `oneOf` together: the `allOf` types the schema, with the
      // union as one more member, so the variants' fields are flattened in (#398).
      expect(typeOf(op, 'application/vnd.allof-oneof+json')).toEqual({
        kind: 'model',
        name: 'ListThingsApplicationVndAllofOneofJsonResponse',
      });
      expect(fieldsOf(spec, 'ListThingsApplicationVndAllofOneofJsonResponse')).toEqual(['base', 'a', 'b']);

      // The same forms as fields of a component model, through the component
      // and general extractors — which must agree with each other too.
      const fieldType = (name: string) => puzzle?.fields.find((f) => f.name === name)?.type;
      expect(fieldType('itemsOneOf')).toMatchObject({
        kind: 'union',
        variants: [
          { kind: 'model', name: 'PuzzleItemsOneOf' },
          { kind: 'model', name: 'PuzzleItemsOneOfWithB' },
        ],
      });
      expect(fieldsOf(spec, 'PuzzleItemsOneOf')).toEqual(['a']);
      expect(fieldType('itemsProperties')).toEqual({
        kind: 'array',
        items: { kind: 'model', name: 'PuzzleItemsProperty' },
      });
      expect(fieldsOf(spec, 'PuzzleItemsProperty')).toEqual(['id']);
      expect(fieldType('propertiesAdditional')).toEqual({ kind: 'model', name: 'PuzzlePropertiesAdditional' });
      expect(fieldType('oneOfProperties')).toMatchObject({ kind: 'union' });
      expect(fieldsOf(spec, 'PuzzleOneOfProperty')).toEqual(['name', 'a']);
      expect(fieldsOf(spec, 'PuzzleOneOfPropertyWithB')).toEqual(['name', 'b']);
      expect(fieldType('allOfOneOf')).toEqual({ kind: 'model', name: 'PuzzleAllOfOneOf' });
      expect(fieldsOf(spec, 'PuzzleAllOfOneOf')).toEqual(['base', 'a', 'b']);
    });
  });

  describe('media type essence', () => {
    it('types a secondary media type by its essence — parameters stripped, case folded — and keeps the key as written', () => {
      const { operation, inlineModels } = singleOperation(
        getWithContent({
          'application/json': { schema: str },
          'application/pdf; version=1.7': {},
          'TEXT/PLAIN; charset=utf-8': { schema: obj({ ignored: str }) },
          'Application/JSON': { schema: { $ref: '#/components/schemas/Thing' } },
          'image/PNG': { schema: { type: 'string', format: 'binary' } },
        }),
      );
      expect(operation.responseContentTypes).toEqual([
        'application/json',
        'application/pdf; version=1.7',
        'TEXT/PLAIN; charset=utf-8',
        'Application/JSON',
        'image/PNG',
      ]);
      expect(operation.responseContents?.slice(1).map((c) => c.type)).toEqual([
        { kind: 'primitive', type: 'string', format: 'binary' },
        { kind: 'primitive', type: 'string' },
        { kind: 'model', name: 'Thing' },
        { kind: 'primitive', type: 'string', format: 'binary' },
      ]);
      // The text body's object schema is not read, so no model is minted for it.
      expect(inlineModels).toEqual([]);
    });
  });

  describe('allOf members that only add limits', () => {
    /** The reviewer's schema: an object whose `allOf` carries nothing but limits. */
    const constraintOnly = obj({ id: str }, { allOf: [{ minProperties: 1 }, { maxProperties: 3 }] });
    const refPlusLimits = { allOf: [{ $ref: '#/components/schemas/Thing' }, { minProperties: 1 }] };
    const propsPlusLimits = { allOf: [obj({ a: str }), { minProperties: 1 }] };

    it('types such a schema from its own keywords, carrying the conjoined limits, wherever it appears', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const spec = await parseDocument(
        document(
          {
            '/things': getWith('listThings', {
              'application/json': { schema: { $ref: '#/components/schemas/Thing' } },
              'application/vnd.limits+json': { schema: constraintOnly },
              'application/vnd.ref-limits+json': { schema: refPlusLimits },
              'application/vnd.props-limits+json': { schema: propsPlusLimits },
            }),
          },
          {
            Thing: obj({ id: str }),
            Limited: obj({
              constraintOnly,
              lone: obj({ id: str }, { allOf: [{ minProperties: 1 }] }),
              typedMember: obj({ id: str }, { allOf: [{ type: 'object' }, { minProperties: 1 }] }),
              nested: obj({ constraintOnly }),
              list: { type: 'array', items: constraintOnly },
              referenced: refPlusLimits,
              merged: propsPlusLimits,
              text: { type: 'string', allOf: [{ minLength: 1 }, { maxLength: 5 }] },
            }),
          },
        ),
      );
      const model = (name: string) => spec.models.find((m) => m.name === name);
      const op = findOp(spec, 'listThings');

      // Under a secondary media type.
      expect(typeOf(op, 'application/vnd.limits+json')).toEqual({
        kind: 'model',
        name: 'ListThingsApplicationVndLimitsJsonResponse',
      });
      expect(model('ListThingsApplicationVndLimitsJsonResponse')).toMatchObject({
        fields: [{ name: 'id' }],
        constraints: { minProperties: 1, maxProperties: 3 },
      });
      expect(typeOf(op, 'application/vnd.ref-limits+json')).toEqual({ kind: 'model', name: 'Thing' });
      expect(typeOf(op, 'application/vnd.props-limits+json')).toEqual({
        kind: 'model',
        name: 'ListThingsApplicationVndPropsLimitsJsonResponse',
      });
      expect(model('ListThingsApplicationVndPropsLimitsJsonResponse')).toMatchObject({ fields: [{ name: 'a' }] });

      // As component fields, nested, and as array items.
      const limited = model('Limited');
      const field = (name: string) => limited?.fields.find((f) => f.name === name);
      expect(field('constraintOnly')).toMatchObject({
        type: { kind: 'model', name: 'LimitedConstraintOnly' },
        constraints: { minProperties: 1, maxProperties: 3 },
      });
      expect(model('LimitedConstraintOnly')).toMatchObject({
        fields: [{ name: 'id' }],
        constraints: { minProperties: 1, maxProperties: 3 },
      });
      // A lone limits-only member types nothing on its own, so the schema's
      // properties do (main unwrapped it into `unknown`).
      expect(field('lone')).toMatchObject({
        type: { kind: 'model', name: 'LimitedLone' },
        constraints: { minProperties: 1 },
      });
      expect(model('LimitedLone')).toMatchObject({ fields: [{ name: 'id' }] });
      // A bare `type: 'object'` member adds no structure either.
      expect(field('typedMember')).toMatchObject({ type: { kind: 'model', name: 'LimitedTypedMember' } });
      expect(model('LimitedNestedConstraintOnly')).toMatchObject({
        fields: [{ name: 'id' }],
        constraints: { minProperties: 1, maxProperties: 3 },
      });
      expect(field('list')).toMatchObject({ type: { kind: 'array', items: { kind: 'model', name: 'LimitedList' } } });
      expect(model('LimitedList')).toMatchObject({
        fields: [{ name: 'id' }],
        constraints: { minProperties: 1, maxProperties: 3 },
      });
      // A `$ref` member or a member with properties still types the allOf.
      expect(field('referenced')).toMatchObject({
        type: { kind: 'model', name: 'Thing' },
        constraints: { minProperties: 1 },
      });
      expect(field('merged')).toMatchObject({ type: { kind: 'model', name: 'LimitedMerged' } });
      expect(model('LimitedMerged')).toMatchObject({ fields: [{ name: 'a' }] });
      expect(field('text')).toMatchObject({
        type: { kind: 'primitive', type: 'string' },
        constraints: { minLength: 1, maxLength: 5 },
      });

      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages.filter((m) => m.includes('Unknown schema shape'))).toEqual([]);
      expect(messages.filter((m) => m.includes('Unresolved'))).toEqual([]);
    });
  });
});

describe('beside default and range responses', () => {
  const fieldNames = (spec: ApiSpec, name: string) =>
    spec.models.find((m) => m.name === name)?.fields.map((f) => f.name);
  const json = (schema: unknown) => ({ 'application/json': { schema } });

  it(
    'names a fallback body and a secondary body of one operation against each other, in document order',
    { timeout: 5000 },
    async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // The vendor body comes first in the document, so its `Circle` keeps the
      // title; the default's differently shaped `Circle` takes its
      // context-qualified name and the identical `Square` is shared.
      const spec = await parseDocument(
        document({
          '/shapes': getWith(
            'listShapes',
            { 'application/json': { schema: str }, 'application/vnd.shape+json': { schema: shapes({ radius: str }) } },
            { default: { description: 'd', content: json(shapes({ diameter: str })) } },
          ),
        }),
      );
      const op = findOp(spec, 'listShapes');

      expect(op.responseContents?.[1].type).toMatchObject({
        kind: 'union',
        variants: [
          { kind: 'model', name: 'Circle' },
          { kind: 'model', name: 'Square' },
        ],
      });
      expect(op.defaultResponse).toMatchObject({
        description: 'd',
        type: {
          kind: 'union',
          variants: [
            { kind: 'model', name: 'CircleListShapesDefaultResponse' },
            { kind: 'model', name: 'Square' },
          ],
        },
      });
      expect(fieldNames(spec, 'Circle')).toEqual(['kind', 'radius']);
      expect(fieldNames(spec, 'CircleListShapesDefaultResponse')).toEqual(['kind', 'diameter']);
      expect(spec.models.filter((m) => m.name === 'Square')).toHaveLength(1);
      expect(spec.models.filter((m) => m.name === 'Circle')).toHaveLength(1);
      expect(warn.mock.calls).toEqual([]);
    },
  );

  it('keeps every media type of a default or range response, typing each beside the JSON body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spec = await parseDocument(
      document(
        {
          '/things': getWith(
            'listThings',
            { 'application/json': { schema: str } },
            {
              default: {
                description: 'd',
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/Problem' } },
                  'application/yaml': { schema: obj({ code: str }) },
                  'text/plain': { schema: str },
                },
              },
              '5XX': {
                description: 'down',
                content: { 'application/problem+json; charset=utf-8': { schema: obj({ title: str }) } },
              },
            },
          ),
        },
        { Problem: obj({ message: str }) },
      ),
    );
    const op = findOp(spec, 'listThings');

    // `type` is the JSON body; its entry shares the object, the YAML body is
    // its own model named after the media type, and text is a string.
    expect(op.defaultResponse).toEqual({
      type: { kind: 'model', name: 'Problem' },
      contentTypes: ['application/json', 'application/yaml', 'text/plain'],
      contents: [
        { contentType: 'application/json', type: { kind: 'model', name: 'Problem' } },
        { contentType: 'application/yaml', type: { kind: 'model', name: 'ListThingsDefaultApplicationYamlResponse' } },
        { contentType: 'text/plain', type: { kind: 'primitive', type: 'string' } },
      ],
      description: 'd',
    });
    expect(op.defaultResponse?.contents?.[0].type).toBe(op.defaultResponse?.type);
    expect(fieldsOf(spec, 'ListThingsDefaultApplicationYamlResponse')).toEqual(['code']);
    // A lone `+json` body, parameters and all, is `type` and the entry it shares.
    expect(op.rangeResponses?.[0]).toEqual({
      range: '5XX',
      type: { kind: 'model', name: 'ListThingsError5Xx' },
      contentTypes: ['application/problem+json; charset=utf-8'],
      contents: [
        {
          contentType: 'application/problem+json; charset=utf-8',
          type: { kind: 'model', name: 'ListThingsError5Xx' },
        },
      ],
      description: 'down',
    });
    expect(op.rangeResponses?.[0].contents?.[0].type).toBe(op.rangeResponses?.[0].type);
    expect(fieldsOf(spec, 'ListThingsError5Xx')).toEqual(['title']);
    // Reached by every walker through `collectResponseBodyTypes`, under its own source.
    expect(collectResponseBodyTypes(op)).toEqual([
      {
        type: { kind: 'model', name: 'ListThingsDefaultApplicationYamlResponse' },
        source: 'defaultResponse.contents.application/yaml',
      },
      { type: { kind: 'primitive', type: 'string' }, source: 'defaultResponse.contents.text/plain' },
      { type: { kind: 'model', name: 'Problem' }, source: 'defaultResponse' },
      { type: { kind: 'model', name: 'ListThingsError5Xx' }, source: 'rangeResponses.5XX' },
    ]);
    expect(assignModelsToServices(spec.models, spec.services).get('ListThingsDefaultApplicationYamlResponse')).toBe(
      'Things',
    );
    expect(warn.mock.calls).toEqual([]);
    op.defaultResponse!.contents![1].type = { kind: 'model', name: 'Missing' };
    validateModelRefs(spec);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Unresolved model reference "Missing" (context: Things.listThings.defaultResponse.contents.application/yaml)',
      ),
    );
    warn.mockRestore();
  });

  it('reaches a model declared only under a fallback body through collectResponseBodyTypes, beside a secondary body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spec = await parseDocument(
      document({
        '/things': getWith(
          'listThings',
          { 'application/json': { schema: str }, 'application/vnd.thing+json': { schema: obj({ id: str }) } },
          {
            '4XX': { description: 'rejected', content: json(obj({ code: str })) },
            default: { description: 'd', content: json(obj({ message: str })) },
          },
        ),
      }),
    );
    const op = findOp(spec, 'listThings');

    expect(collectResponseBodyTypes(op)).toEqual([
      {
        type: { kind: 'model', name: 'ListThingsApplicationVndThingJsonResponse' },
        source: 'contents.application/vnd.thing+json',
      },
      { type: { kind: 'model', name: 'ListThingsDefaultResponse' }, source: 'defaultResponse' },
      { type: { kind: 'model', name: 'ListThingsError4Xx' }, source: 'rangeResponses.4XX' },
    ]);
    for (const name of [
      'ListThingsApplicationVndThingJsonResponse',
      'ListThingsDefaultResponse',
      'ListThingsError4Xx',
    ]) {
      expect(fieldNames(spec, name)).toBeDefined();
      expect(assignModelsToServices(spec.models, spec.services).get(name)).toBe('Things');
    }
    expect(warn.mock.calls).toEqual([]);

    // A fallback ref nothing defines is reported under the source `collectResponseBodyTypes` gives it.
    op.rangeResponses![0].type = { kind: 'model', name: 'Missing' };
    validateModelRefs(spec);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Unresolved model reference "Missing" (context: Things.listThings.rangeResponses.4XX)'),
    );
    warn.mockRestore();
  });
});

describe('identical inline bodies on two status codes (issue #280)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const silence = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
  const warnings = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.map((call) => String(call[0]));

  /** Every model reference resolves, and no model other than a component is left with nothing referencing it. */
  function expectSound(spec: ApiSpec, componentNames: string[]): void {
    const names = new Set(spec.models.map((m) => m.name));
    const refs: TypeRef[] = [];
    for (const op of spec.services.flatMap((s) => s.operations)) {
      refs.push(op.response);
      if (op.requestBody) refs.push(op.requestBody);
      for (const r of op.successResponses ?? []) refs.push(r.type);
      for (const e of op.errors) if (e.type) refs.push(e.type);
      for (const { type } of collectResponseBodyTypes(op)) refs.push(type);
      for (const r of [...(op.successResponses ?? []), ...op.errors])
        for (const h of r.headers ?? []) refs.push(h.type);
      for (const h of op.responseHeaders ?? []) refs.push(h.type);
    }
    for (const model of spec.models) for (const field of model.fields) refs.push(field.type);
    const referenced = new Set(refs.flatMap((ref) => collectModelRefs(ref)));
    expect([...referenced].filter((name) => !names.has(name))).toEqual([]);
    const orphaned = spec.models.map((m) => m.name).filter((n) => !componentNames.includes(n) && !referenced.has(n));
    expect(orphaned).toEqual([]);
  }

  const modelsOf = (spec: ApiSpec) =>
    spec.models.map(({ fields, name }) => `${name} { ${fields.map((f) => f.name).join(', ')} }`);
  const name = (type: TypeRef) => (type.kind === 'model' ? type.name : type.kind);
  const successOf = (op: Operation) =>
    op.successResponses!.map(
      ({ contents, statusCode }) =>
        `${statusCode}: ${contents!.map(({ contentType, type }) => `${contentType} → ${name(type)}`).join(', ')}`,
    );
  const createPet = (responses: Record<string, unknown>, operation: Record<string, unknown> = {}) => ({
    '/pets': { post: { operationId: 'createPet', ...operation, responses } },
  });
  /** A cursor parameter, so a list envelope is unwrapped for the iterator it drives (#309). */
  const afterParam = { parameters: [{ name: 'after', in: 'query', schema: { type: 'string' } }] };
  /**
   * A response with `{ id }` under application/json and the given schema under the vendor media type.
   * The JSON body of every status code after the primary is `CreatePetResponse201`: a later status code
   * names its body for itself, and an identical later body shares that one's (#435).
   */
  const withVendor = (vendor: unknown, description = 'ok') => ({
    description,
    content: { 'application/json': { schema: obj({ id: str }) }, 'application/vnd.pet+json': { schema: vendor } },
  });
  const PLAIN = 'CreatePetApplicationVndPetJsonResponse';

  it('names the 201 body for itself beside the `…Response200` the 200 took when a component owns the plain name (the issue repro, #538)', async () => {
    // The 200's body steps to `…Response200` past the component; the 201's,
    // the same shape, is `…Response201` whatever the 200 took (#538; it
    // shared `…Response200`).
    const warn = silence();
    const spec = await parseDocument(
      document(createPet({ '200': withVendor(obj({ name: str })), '201': withVendor(obj({ name: str }), 'created') }), {
        [PLAIN]: obj({ other: str }),
      }),
    );

    expect(modelsOf(spec)).toEqual([
      `${PLAIN} { other }`,
      'CreatePetResponse { id }',
      'CreatePetResponse201 { id }',
      `${PLAIN}200 { name }`,
      `${PLAIN}201 { name }`,
    ]);
    expect(successOf(findOp(spec, 'createPet'))).toEqual([
      `200: application/json → CreatePetResponse, application/vnd.pet+json → ${PLAIN}200`,
      `201: application/json → CreatePetResponse201, application/vnd.pet+json → ${PLAIN}201`,
    ]);
    expectSound(spec, [PLAIN]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves the plain name to the 200 and names the 201 body for itself when nothing owns it (#538)', async () => {
    const spec = await parseDocument(
      document(createPet({ '200': withVendor(obj({ name: str })), '201': withVendor(obj({ name: str }), 'created') })),
    );

    expect(modelsOf(spec)).toEqual([
      'CreatePetResponse { id }',
      'CreatePetResponse201 { id }',
      `${PLAIN} { name }`,
      `${PLAIN}201 { name }`,
    ]);
    expect(successOf(findOp(spec, 'createPet'))).toEqual([
      `200: application/json → CreatePetResponse, application/vnd.pet+json → ${PLAIN}`,
      `201: application/json → CreatePetResponse201, application/vnd.pet+json → ${PLAIN}201`,
    ]);
    expectSound(spec, []);
  });

  it('moves the nested models with the 201 body, named from its status code (#538)', async () => {
    const nested = obj({ owner: obj({ id: str }) });
    const spec = await parseDocument(
      document(createPet({ '200': withVendor(nested), '201': withVendor(nested, 'created') }), {
        [PLAIN]: obj({ other: str }),
      }),
    );

    expect(modelsOf(spec)).toEqual([
      `${PLAIN} { other }`,
      'CreatePetResponse { id }',
      'CreatePetResponse201 { id }',
      `${PLAIN}200 { owner }`,
      `${PLAIN}200Owner { id }`,
      `${PLAIN}201 { owner }`,
      `${PLAIN}201Owner { id }`,
    ]);
    expect(successOf(findOp(spec, 'createPet')).map((line) => line.split(' → ').pop())).toEqual([
      `${PLAIN}200`,
      `${PLAIN}201`,
    ]);
    expectSound(spec, [PLAIN]);
  });

  it('gives each later shape its own status code, which a later identical shape then shares (#538)', async () => {
    // The 201, the 200's shape, is still `…Response201`; the 203 is the
    // 202's shape and shares `…Response202`.
    const spec = await parseDocument(
      document(
        createPet({
          '200': withVendor(obj({ name: str })),
          '201': withVendor(obj({ name: str }), 'created'),
          '202': withVendor(obj({ name: str, eta: str }), 'accepted'),
          '203': withVendor(obj({ name: str, eta: str }), 'non-authoritative'),
        }),
        { [PLAIN]: obj({ other: str }) },
      ),
    );

    expect(modelsOf(spec)).toEqual([
      `${PLAIN} { other }`,
      'CreatePetResponse { id }',
      'CreatePetResponse201 { id }',
      `${PLAIN}200 { name }`,
      `${PLAIN}201 { name }`,
      `${PLAIN}202 { name, eta }`,
    ]);
    expect(successOf(findOp(spec, 'createPet')).map((line) => line.split(' → ').pop())).toEqual([
      `${PLAIN}200`,
      `${PLAIN}201`,
      `${PLAIN}202`,
      `${PLAIN}202`,
    ]);
    expectSound(spec, [PLAIN]);
  });

  it('keeps a different shape on the 201 apart when its vendor body differs only in a nested object', async () => {
    const spec = await parseDocument(
      document(
        createPet({
          '200': withVendor(obj({ owner: obj({ id: str }) })),
          '201': withVendor(obj({ owner: obj({ name: str }) }), 'created'),
        }),
        { [PLAIN]: obj({ other: str }) },
      ),
    );

    expect(modelsOf(spec)).toEqual([
      `${PLAIN} { other }`,
      'CreatePetResponse { id }',
      'CreatePetResponse201 { id }',
      `${PLAIN}200 { owner }`,
      `${PLAIN}200Owner { id }`,
      `${PLAIN}201 { owner }`,
      `${PLAIN}201Owner { name }`,
    ]);
    expectSound(spec, [PLAIN]);
  });

  it('shares a body whose nested titled variant was renamed under its root, the 202 replaying the 201 rename (Greptile)', async () => {
    // A component `Circle` of another shape owns the title; the 200's body
    // renames its nested `Circle` to `…ResponseCircle` (no stem reaches a
    // variant below the top level), and the 201's, named for itself
    // (#538), renames its own to `…Response201Circle`. The identical 202
    // body replays the 201's rename before comparing, so it shares every
    // model of the 201's rather than settling on `…Response202` with a
    // `…Response202Circle` of its own.
    const warn = silence();
    const withShape = obj({ shape: shapes({ radius: str }) });
    const spec = await parseDocument(
      document(
        createPet({
          '200': withVendor(withShape),
          '201': withVendor(withShape, 'created'),
          '202': withVendor(withShape, 'accepted'),
        }),
        { Circle: obj({ other: str }) },
      ),
    );

    // Two copies, not three: the 202 replays the 201's rename and shares.
    expect(modelsOf(spec).sort()).toEqual([
      'Circle { other }',
      `${PLAIN} { shape }`,
      `${PLAIN}201 { shape }`,
      `${PLAIN}201Circle { kind, radius }`,
      `${PLAIN}Circle { kind, radius }`,
      'CreatePetResponse { id }',
      'CreatePetResponse201 { id }',
      'Square { kind, side }',
    ]);
    expect(successOf(findOp(spec, 'createPet')).map((line) => line.split(' → ').pop())).toEqual([
      PLAIN,
      `${PLAIN}201`,
      `${PLAIN}201`,
    ]);
    for (const [root, circle] of [
      [PLAIN, `${PLAIN}Circle`],
      [`${PLAIN}201`, `${PLAIN}201Circle`],
    ]) {
      expect(spec.models.find((m) => m.name === root)?.fields[0].type, root).toMatchObject({
        kind: 'union',
        variants: [
          { kind: 'model', name: circle },
          { kind: 'model', name: 'Square' },
        ],
      });
    }
    expectSound(spec, ['Circle']);
    expect(warn).not.toHaveBeenCalled();
  });

  describe("a later body that cannot take an earlier site's rename (Greptile round 2)", () => {
    it("parses when the 201's inline Circle matches component model Circle and the body also $refs it", async () => {
      // The 200's inline `Circle` differs from the component, so its rename
      // (`Circle` → `…ResponseCircle`) is recorded. Replaying it on the 201
      // would rewrite the 201's `$ref` to the component too, so it is skipped:
      // the 201's inline `Circle` shares the component, and its root — of
      // another shape than the 200's — takes its own status code.
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': withVendor(obj({ shape: shapes({ diameter: str }) })),
            '201': withVendor(
              obj({ shape: shapes({ radius: str }), original: { $ref: '#/components/schemas/Circle' } }),
              'created',
            ),
          }),
          { Circle: titled('Circle', 'circle', { radius: str }) },
        ),
      );

      expect(modelsOf(spec).sort()).toEqual([
        'Circle { kind, radius }',
        `${PLAIN} { shape }`,
        `${PLAIN}201 { shape, original }`,
        `${PLAIN}Circle { kind, diameter }`,
        'CreatePetResponse { id }',
        'CreatePetResponse201 { id }',
        'Square { kind, side }',
      ]);
      const later = spec.models.find((m) => m.name === `${PLAIN}201`)!;
      expect(later.fields.map((f) => f.type)).toMatchObject([
        {
          kind: 'union',
          variants: [
            { kind: 'model', name: 'Circle' },
            { kind: 'model', name: 'Square' },
          ],
        },
        { kind: 'model', name: 'Circle' },
      ]);
      expect(successOf(findOp(spec, 'createPet')).map((line) => line.split(' → ').pop())).toEqual([
        PLAIN,
        `${PLAIN}201`,
      ]);
      expectSound(spec, ['Circle']);
      expect(warn).not.toHaveBeenCalled();
    });

    it('renames and shares past a $ref to component enum Circle, which no model rename can reach', async () => {
      // `Circle` is an enum component: the inline titled `Circle` clashes with
      // the reserved enum name and is renamed under the root; the `$ref` beside
      // it is typed as an enum reference, which the rename never touches, so
      // neither the 200's rename, nor the 201's own under `…Response201`
      // (#538), nor the 202's replay of the 201's is blocked.
      const warn = silence();
      const withRef = obj({ shape: shapes({ diameter: str }), kind_ref: { $ref: '#/components/schemas/Circle' } });
      const spec = await parseDocument(
        document(
          createPet({
            '200': withVendor(withRef),
            '201': withVendor(withRef, 'created'),
            '202': withVendor(withRef, 'accepted'),
          }),
          { Circle: { type: 'string', enum: ['a', 'b'] } },
        ),
      );

      expect(spec.enums.map((e) => e.name)).toEqual(['Circle']);
      expect(modelsOf(spec).sort()).toEqual([
        `${PLAIN} { shape, kind_ref }`,
        `${PLAIN}201 { shape, kind_ref }`,
        `${PLAIN}201Circle { kind, diameter }`,
        `${PLAIN}Circle { kind, diameter }`,
        'CreatePetResponse { id }',
        'CreatePetResponse201 { id }',
        'Square { kind, side }',
      ]);
      for (const [root, circle] of [
        [PLAIN, `${PLAIN}Circle`],
        [`${PLAIN}201`, `${PLAIN}201Circle`],
      ]) {
        expect(
          spec.models.find((m) => m.name === root)?.fields.map((f) => f.type),
          root,
        ).toMatchObject([
          {
            kind: 'union',
            variants: [
              { kind: 'model', name: circle },
              { kind: 'model', name: 'Square' },
            ],
          },
          { kind: 'enum', name: 'Circle' },
        ]);
      }
      expect(successOf(findOp(spec, 'createPet')).map((line) => line.split(' → ').pop())).toEqual([
        PLAIN,
        `${PLAIN}201`,
        `${PLAIN}201`,
      ]);
      expectSound(spec, []);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('what the author checked (review on d40a45e)', () => {
    it('keeps a deprecated 201 body apart from the identical live 200 body', async () => {
      const spec = await parseDocument(
        document(
          createPet({
            '200': withVendor(obj({ name: str })),
            '201': withVendor(obj({ name: str }, { deprecated: true }), 'created'),
          }),
        ),
      );

      expect(spec.models.map((m) => `${m.name}${m.deprecated ? ' (deprecated)' : ''}`)).toEqual([
        'CreatePetResponse',
        'CreatePetResponse201',
        PLAIN,
        `${PLAIN}201 (deprecated)`,
      ]);
      expect(successOf(findOp(spec, 'createPet')).map((line) => line.split(' → ').pop())).toEqual([
        PLAIN,
        `${PLAIN}201`,
      ]);
      expectSound(spec, []);
    });

    it('names identical secondary error bodies on a 404 and a 409 per status code, stepping past a component by `Body`', async () => {
      // workos/oagen#304: a secondary error body is `<Op>Error<code><MediaType>`,
      // its status code always in the name, so the 404's and the 409's are
      // two models as their JSON bodies are — the 409 never shares the
      // 404's — and a taken name steps by `Body` as `<Op>Error<code>` does.
      const ERROR = 'CreatePetError404ApplicationVndPetJson';
      const errorResponse = (description: string) => ({
        description,
        content: {
          'application/json': { schema: obj({ code: str }) },
          'application/vnd.pet+json': { schema: obj({ reason: str }) },
        },
      });
      const spec = await parseDocument(
        document(
          createPet({
            '200': { description: 'ok', content: { 'application/json': { schema: obj({ id: str }) } } },
            '404': errorResponse('missing'),
            '409': errorResponse('taken'),
          }),
          { [ERROR]: obj({ other: str }) },
        ),
      );

      expect(modelsOf(spec)).toEqual([
        `${ERROR} { other }`,
        'CreatePetResponse { id }',
        'CreatePetError404 { code }',
        `${ERROR}Body { reason }`,
        'CreatePetError409 { code }',
        'CreatePetError409ApplicationVndPetJson { reason }',
      ]);
      expect(
        findOp(spec, 'createPet').errors.map(
          ({ statusCode, contents }) =>
            `${statusCode}: ${contents!.map(({ contentType, type }) => `${contentType} → ${name(type)}`).join(', ')}`,
        ),
      ).toEqual([
        `404: application/json → CreatePetError404, application/vnd.pet+json → ${ERROR}Body`,
        '409: application/json → CreatePetError409, application/vnd.pet+json → CreatePetError409ApplicationVndPetJson',
      ]);
      expectSound(spec, [ERROR]);
    });
  });

  describe('beside the parameter-based names of side-by-side spellings (#330 round 2)', () => {
    // A secondary body's bare name comes from its media type's essence, plus
    // its own parameters only when another key of that essence sits beside
    // it (`mediaTypeNameFragment`). The sibling record is keyed by that bare
    // name, so which keys share across status codes follows from which keys
    // derive one name.
    const YAML = 'CreatePetApplicationYamlResponse';
    const YAML_CHARSET = 'CreatePetApplicationYamlCharsetResponse';
    /** `{ id }` under application/json, which a 201 names `CreatePetResponse201` (#435), beside the given keys. */
    const withYaml = (keys: Record<string, unknown>, description = 'ok') => ({
      description,
      content: { 'application/json': { schema: obj({ id: str }) }, ...keys },
    });
    const yamlEntries = (op: Operation) =>
      op.successResponses!.map(
        ({ contents, statusCode }) =>
          `${statusCode}: ${contents!
            .filter((c) => c.contentType !== 'application/json')
            .map(({ contentType, type }) => `${contentType} → ${name(type)}`)
            .join(', ')}`,
      );

    it('shares across later status codes under a key respelled without parameters, since both derive one bare name', async () => {
      // `application/yaml; charset=utf-8` is the only YAML key of the 200, so
      // its parameters are not in the name; the 201's `application/yaml`
      // derives the same `…ApplicationYamlResponse`, which a component owns
      // with another shape — the 200 steps to `…Response200` and the 201,
      // named for itself (#538), to `…Response201`, which the 202's
      // `application/yaml; charset=utf-8` — the same bare name again —
      // shares.
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': withYaml({ 'application/yaml; charset=utf-8': { schema: obj({ name: str }) } }),
            '201': withYaml({ 'application/yaml': { schema: obj({ name: str }) } }, 'created'),
            '202': withYaml({ 'application/yaml; charset=utf-8': { schema: obj({ name: str }) } }, 'accepted'),
          }),
          { [YAML]: obj({ other: str }) },
        ),
      );

      expect(modelsOf(spec)).toEqual([
        `${YAML} { other }`,
        'CreatePetResponse { id }',
        'CreatePetResponse201 { id }',
        `${YAML}200 { name }`,
        `${YAML}201 { name }`,
      ]);
      expect(yamlEntries(findOp(spec, 'createPet'))).toEqual([
        `200: application/yaml; charset=utf-8 → ${YAML}200`,
        `201: application/yaml → ${YAML}201`,
        `202: application/yaml; charset=utf-8 → ${YAML}201`,
      ]);
      expectSound(spec, [YAML]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('shares one model between two keys of one response that differ only in case and shape alike', async () => {
      const spec = await parseDocument(
        document(
          createPet({
            '200': withYaml({
              'application/yaml': { schema: obj({ name: str }) },
              'Application/YAML': { schema: obj({ name: str }) },
            }),
          }),
        ),
      );

      expect(modelsOf(spec)).toEqual(['CreatePetResponse { id }', `${YAML} { name }`]);
      expect(
        findOp(spec, 'createPet')
          .responseContents!.slice(1)
          .map((c) => name(c.type)),
      ).toEqual([YAML, YAML]);
      expectSound(spec, []);
    });

    it('never shares between two spellings told apart by their parameters, but shares each across later status codes', async () => {
      // Side by side, `application/yaml` and `application/yaml; charset=utf-8`
      // derive two names, so their identical bodies are two models on the 200;
      // the 201 declares the same two keys, each named for the 201 (#538),
      // and the 202 the same two again, each sharing the 201's model of its
      // own name — four models in all, not six.
      const warn = silence();
      const keys = () => ({
        'application/yaml': { schema: obj({ name: str }) },
        'application/yaml; charset=utf-8': { schema: obj({ name: str }) },
      });
      const spec = await parseDocument(
        document(
          createPet({
            '200': withYaml(keys()),
            '201': withYaml(keys(), 'created'),
            '202': withYaml(keys(), 'accepted'),
          }),
        ),
      );

      expect(modelsOf(spec)).toEqual([
        'CreatePetResponse { id }',
        'CreatePetResponse201 { id }',
        `${YAML} { name }`,
        `${YAML_CHARSET} { name }`,
        `${YAML}201 { name }`,
        `${YAML_CHARSET}201 { name }`,
      ]);
      expect(yamlEntries(findOp(spec, 'createPet'))).toEqual([
        `200: application/yaml → ${YAML}, application/yaml; charset=utf-8 → ${YAML_CHARSET}`,
        `201: application/yaml → ${YAML}201, application/yaml; charset=utf-8 → ${YAML_CHARSET}201`,
        `202: application/yaml → ${YAML}201, application/yaml; charset=utf-8 → ${YAML_CHARSET}201`,
      ]);
      expectSound(spec, []);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('a replaced application/json body', () => {
    const json = (schema: unknown, description = 'ok') => ({
      description,
      content: { 'application/json': { schema } },
    });

    it('steps a 201 body of another shape to its status code, its nested models with it (the issue repro, #309)', async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({ '200': json(obj({ id: str })), '201': json(obj({ owner: obj({ id: str }) }), 'created') }),
        ),
      );

      // The 201 declared `{ owner }`, not `{ id }`: it keeps that shape under
      // `CreatePetResponse201`, with `CreatePetResponse201Owner` moved with it,
      // instead of resolving to the 200's model.
      expect(modelsOf(spec)).toEqual([
        'CreatePetResponse { id }',
        'CreatePetResponse201 { owner }',
        'CreatePetResponse201Owner { id }',
      ]);
      expect(findOp(spec, 'createPet').successResponses!.map((r) => name(r.type))).toEqual([
        'CreatePetResponse',
        'CreatePetResponse201',
      ]);
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });

    it('steps a 201 body whose nested model differs from the one the primary holds under that name (#309)', async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ owner: obj({ id: str }) })),
            '201': json(obj({ owner: obj({ name: str }) }), 'created'),
          }),
        ),
      );

      // Both roots read `owner` as `CreatePetResponseOwner`, so the roots alone
      // would share; the 201's `owner` differs, so the whole 201 body steps —
      // root and nested model together — and each status code keeps its shape.
      expect(modelsOf(spec)).toEqual([
        'CreatePetResponse { owner }',
        'CreatePetResponseOwner { id }',
        'CreatePetResponse201 { owner }',
        'CreatePetResponse201Owner { name }',
      ]);
      expect(findOp(spec, 'createPet').successResponses!.map((r) => name(r.type))).toEqual([
        'CreatePetResponse',
        'CreatePetResponse201',
      ]);
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });

    /** Every `discriminator.mapping` target, on a union type anywhere in the operations or on a model, is one of that union's variants. */
    function expectMappingsConsistent(spec: ApiSpec): void {
      const unions: Array<{ variants: TypeRef[]; mapping?: Record<string, string> }> = [];
      const visit = (ref: TypeRef): void => {
        if (ref.kind === 'union') {
          unions.push({ variants: ref.variants, mapping: ref.discriminator?.mapping });
          for (const variant of ref.variants) visit(variant);
        } else if (ref.kind === 'array') visit(ref.items);
        else if (ref.kind === 'nullable') visit(ref.inner);
        else if (ref.kind === 'map') visit(ref.valueType);
      };
      for (const op of spec.services.flatMap((s) => s.operations))
        for (const ref of collectOperationTypeRefs(op)) visit(ref);
      for (const model of spec.models) {
        for (const field of model.fields) visit(field.type);
        if (model.variants) unions.push({ variants: model.variants, mapping: model.discriminator?.mapping });
      }
      expect(unions.length).toBeGreaterThan(0);
      for (const { variants, mapping } of unions) {
        if (!mapping) continue;
        const variantNames = new Set(variants.flatMap((variant) => collectModelRefs(variant)));
        for (const [value, target] of Object.entries(mapping)) {
          expect(variantNames.has(target), `mapping ${value} → ${target} names no variant`).toBe(true);
        }
      }
    }

    it("steps a 201 discriminated union with its mapping, so each entry follows its variant (Greptile's case, #309)", async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ id: str })),
            '201': json(
              {
                oneOf: [
                  obj({ kind: { type: 'string', const: 'a' }, x: str }),
                  obj({ kind: { type: 'string', const: 'b' }, y: str }),
                ],
              },
              'created',
            ),
          }),
        ),
      );

      // The first variant took the bare `CreatePetResponse` with another shape
      // than the 200's `{ id }`; it steps to the status code, the const-named
      // second variant (`B` + the context) moves with it, and the mapping
      // follows each variant instead of still naming the 200's model under `a`.
      expect(findOp(spec, 'createPet').successResponses![1].type).toEqual({
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [
          { kind: 'model', name: 'CreatePetResponse201' },
          { kind: 'model', name: 'BCreatePetResponse201' },
        ],
        discriminator: { property: 'kind', mapping: { a: 'CreatePetResponse201', b: 'BCreatePetResponse201' } },
      });
      expect(modelsOf(spec)).toEqual([
        'CreatePetResponse { id }',
        'CreatePetResponse201 { kind, x }',
        'BCreatePetResponse201 { kind, y }',
      ]);
      expect(warnings(warn)).toEqual([]);
      expectMappingsConsistent(spec);
      expectSound(spec, []);
    });

    it('steps a nested discriminated union under the 201 body, mapping included (#309)', async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ id: str })),
            '201': json(
              obj({
                owner: obj({ id: str }),
                shape: {
                  oneOf: [
                    obj({ kind: { type: 'string', const: 'circle' }, radius: str }),
                    obj({ kind: { type: 'string', const: 'square' }, side: str }),
                  ],
                },
              }),
              'created',
            ),
          }),
        ),
      );

      expect(findOp(spec, 'createPet').successResponses![1].type).toEqual({
        kind: 'model',
        name: 'CreatePetResponse201',
      });
      const root = spec.models.find((m) => m.name === 'CreatePetResponse201')!;
      expect(root.fields.find((f) => f.name === 'shape')?.type).toEqual({
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [
          { kind: 'model', name: 'CreatePetResponse201Shape' },
          { kind: 'model', name: 'SquareCreatePetResponse201Shape' },
        ],
        discriminator: {
          property: 'kind',
          mapping: { circle: 'CreatePetResponse201Shape', square: 'SquareCreatePetResponse201Shape' },
        },
      });
      expect(modelsOf(spec)).toEqual([
        'CreatePetResponse { id }',
        'CreatePetResponse201 { owner, shape }',
        'CreatePetResponse201Owner { id }',
        'CreatePetResponse201Shape { kind, radius }',
        'SquareCreatePetResponse201Shape { kind, side }',
      ]);
      expect(warnings(warn)).toEqual([]);
      expectMappingsConsistent(spec);
      expectSound(spec, []);
    });

    describe('an explicit $ref to a same-named component stays as written when the body steps (Greptile, merge round 1)', () => {
      // The stepping repoints only references the body itself minted, by
      // identity (`isComponentModelRef`), never a `$ref` that happens to name
      // the component the inline model clashes with.
      const component = { CreatePetResponseOwner: obj({ id: str }) };
      const componentRef = { $ref: '#/components/schemas/CreatePetResponseOwner' };
      const fieldTypes = (spec: ApiSpec, model: string) =>
        Object.fromEntries(spec.models.find((m) => m.name === model)!.fields.map((f) => [f.name, name(f.type)]));

      it("Greptile's case: the 201 body's `original` keeps naming the component while its `owner` moves", async () => {
        const warn = silence();
        const spec = await parseDocument(
          document(
            createPet({
              '200': json(obj({ owner: obj({ id: str }) })),
              '201': json(obj({ owner: obj({ name: str }), original: componentRef }), 'created'),
            }),
            component,
          ),
        );

        expect(findOp(spec, 'createPet').successResponses!.map((r) => name(r.type))).toEqual([
          'CreatePetResponse',
          'CreatePetResponse201',
        ]);
        // The 200's inline `owner: { id }` is the component's shape and folds onto it.
        expect(fieldTypes(spec, 'CreatePetResponse')).toEqual({ owner: 'CreatePetResponseOwner' });
        expect(fieldTypes(spec, 'CreatePetResponse201')).toEqual({
          owner: 'CreatePetResponse201Owner',
          original: 'CreatePetResponseOwner',
        });
        expect(fieldTypes(spec, 'CreatePetResponseOwner')).toEqual({ id: 'primitive' });
        expect(fieldTypes(spec, 'CreatePetResponse201Owner')).toEqual({ name: 'primitive' });
        expect(warnings(warn)).toEqual([]);
        expectSound(spec, ['CreatePetResponseOwner']);
      });

      it('the mirror: the 200 body references the component and the 201 steps past it', async () => {
        const warn = silence();
        const spec = await parseDocument(
          document(
            createPet({
              '200': json(obj({ owner: obj({ id: str }), original: componentRef })),
              '201': json(obj({ owner: obj({ name: str }) }), 'created'),
            }),
            component,
          ),
        );

        expect(findOp(spec, 'createPet').successResponses!.map((r) => name(r.type))).toEqual([
          'CreatePetResponse',
          'CreatePetResponse201',
        ]);
        expect(fieldTypes(spec, 'CreatePetResponse')).toEqual({
          owner: 'CreatePetResponseOwner',
          original: 'CreatePetResponseOwner',
        });
        expect(fieldTypes(spec, 'CreatePetResponse201')).toEqual({ owner: 'CreatePetResponse201Owner' });
        expect(fieldTypes(spec, 'CreatePetResponseOwner')).toEqual({ id: 'primitive' });
        expect(fieldTypes(spec, 'CreatePetResponse201Owner')).toEqual({ name: 'primitive' });
        expect(warnings(warn)).toEqual([]);
        expectSound(spec, ['CreatePetResponseOwner']);
      });

      it('a stepped body whose only reference to that name is the $ref keeps it', async () => {
        const warn = silence();
        const spec = await parseDocument(
          document(
            createPet({
              '200': json(obj({ owner: obj({ id: str }) })),
              '201': json(obj({ owner: componentRef, extra: str }), 'created'),
            }),
            component,
          ),
        );

        expect(findOp(spec, 'createPet').successResponses!.map((r) => name(r.type))).toEqual([
          'CreatePetResponse',
          'CreatePetResponse201',
        ]);
        expect(fieldTypes(spec, 'CreatePetResponse201')).toEqual({
          owner: 'CreatePetResponseOwner',
          extra: 'primitive',
        });
        expect(fieldTypes(spec, 'CreatePetResponseOwner')).toEqual({ id: 'primitive' });
        expect(spec.models.map((m) => m.name).sort()).toEqual(
          ['CreatePetResponse', 'CreatePetResponse201', 'CreatePetResponseOwner'].sort(),
        );
        expect(warnings(warn)).toEqual([]);
        expectSound(spec, ['CreatePetResponseOwner']);
      });
    });

    it('moves a nested model the primary holds alike with the stepped body, so it never follows the primary (#309, #435)', async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ owner: obj({ id: str }) })),
            '201': json(obj({ owner: obj({ id: str }), extra: str }), 'created'),
          }),
        ),
      );

      // The 201's `owner` is the shape the 200 holds under
      // `CreatePetResponseOwner`, but it moves with its root, as the root
      // does whatever the 200 declares: shared, it would move off that name
      // the day the 200's `owner` changed (#435; #309 shared it).
      expect(modelsOf(spec)).toEqual([
        'CreatePetResponse { owner }',
        'CreatePetResponseOwner { id }',
        'CreatePetResponse201 { owner, extra }',
        'CreatePetResponse201Owner { id }',
      ]);
      expect(findOp(spec, 'createPet').successResponses!.map((r) => name(r.type))).toEqual([
        'CreatePetResponse',
        'CreatePetResponse201',
      ]);
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });

    it('keeps what a later status code still reaches under a name of its own, beside the replaced copy', async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ id: str })),
            '201': json(
              {
                oneOf: [obj({ owner: obj({ id: str }) }), obj({ tags: { type: 'array', items: obj({ label: str }) } })],
              },
              'created',
            ),
          }),
        ),
      );

      // The first variant takes the bare `CreatePetResponse` with another shape than the 200's, so the
      // whole 201 body steps to its status code (#309): both variants, the `owner` and the item model under
      // `tags` move together, and the union references the moved names.
      expect(modelsOf(spec)).toEqual([
        'CreatePetResponse { id }',
        'CreatePetResponse201 { owner }',
        'CreatePetResponse201Owner { id }',
        'CreatePetResponse201WithTags { tags }',
        'CreatePetResponse201WithTagsTags { label }',
      ]);
      expect(findOp(spec, 'createPet').successResponses![1].type).toEqual({
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [
          { kind: 'model', name: 'CreatePetResponse201' },
          { kind: 'model', name: 'CreatePetResponse201WithTags' },
        ],
      });
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });

    it("drops a later status code's list-envelope companions, which only the primary's paging fields read", async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet(
            {
              '200': json(obj({ id: str })),
              '201': json(
                obj({
                  data: { type: 'array', items: obj({ id: str }) },
                  list_metadata: obj({ before: str, after: str }),
                }),
                'created',
              ),
            },
            afterParam,
          ),
        ),
      );

      const op = findOp(spec, 'createPet');
      expect(op.response).toEqual({ kind: 'model', name: 'CreatePetResponse' });
      expect(op.successResponses![1].type).toEqual({ kind: 'array', items: { kind: 'model', name: 'CreatePetItem' } });
      expect(modelsOf(spec)).toEqual(['CreatePetResponse { id }', 'CreatePetItem { id }']);
      expect(warn).not.toHaveBeenCalled();
      expectSound(spec, []);
    });
  });

  describe("a later status code's body named for itself, whatever the 200 declares (issue #435)", () => {
    const json = (schema: unknown, description = 'ok') => ({
      description,
      content: { 'application/json': { schema } },
    });
    const enumOf = (...values: string[]) => ({ type: 'string', enum: values });
    const successNames = (spec: ApiSpec) =>
      findOp(spec, 'createPet').successResponses!.map((r) => `${r.statusCode}: ${name(r.type)}`);
    /** Each model's fields with the name of the model or enum each is typed by. */
    const typesOf = (spec: ApiSpec) =>
      spec.models.map(
        ({ fields, name: model }) =>
          `${model} { ${fields.map((f) => `${f.name}: ${f.type.kind === 'model' || f.type.kind === 'enum' ? f.type.name : f.type.kind}`).join(', ')} }`,
      );
    const enumsOf = (spec: ApiSpec) =>
      spec.enums.map(({ name: enumName, values }) => `${enumName} [${values.map((v) => v.value).join(', ')}]`);

    it('the issue repro (case 1): a field added to a 201 that matched the 200 is an additive change to its own model', async () => {
      const warn = silence();
      const before = await parseDocument(
        document(createPet({ '200': json(obj({ id: str })), '201': json(obj({ id: str }), 'created') })),
      );
      const after = await parseDocument(
        document(createPet({ '200': json(obj({ id: str })), '201': json(obj({ id: str, tag: str }), 'created') })),
      );

      // The 201 starts out with a model of its own, although it matches the
      // 200's, so the field lands on that model instead of moving the 201
      // off `CreatePetResponse`.
      expect(successNames(before)).toEqual(['200: CreatePetResponse', '201: CreatePetResponse201']);
      expect(modelsOf(before)).toEqual(['CreatePetResponse { id }', 'CreatePetResponse201 { id }']);
      expect(successNames(after)).toEqual(['200: CreatePetResponse', '201: CreatePetResponse201']);
      expect(modelsOf(after)).toEqual(['CreatePetResponse { id }', 'CreatePetResponse201 { id, tag }']);
      const diff = diffSpecs(before, after);
      expect(diff.changes).toEqual([
        expect.objectContaining({ kind: 'model-modified', name: 'CreatePetResponse201', classification: 'additive' }),
      ]);
      expect(diff.summary.breaking).toBe(0);
      expect(warnings(warn)).toEqual([]);
      expectSound(before, []);
      expectSound(after, []);
    });

    it('a field added to the 200 instead leaves the 201 where it was', async () => {
      const before = await parseDocument(
        document(createPet({ '200': json(obj({ id: str })), '201': json(obj({ id: str }), 'created') })),
      );
      const after = await parseDocument(
        document(createPet({ '200': json(obj({ id: str, tag: str })), '201': json(obj({ id: str }), 'created') })),
      );

      expect(successNames(after)).toEqual(['200: CreatePetResponse', '201: CreatePetResponse201']);
      expect(diffSpecs(before, after).changes).toEqual([
        expect.objectContaining({ kind: 'model-modified', name: 'CreatePetResponse', classification: 'additive' }),
      ]);
    });

    it('the issue repro (case 2): a 201 and a 202 that declare one body share `CreatePetResponse201`', async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ id: str })),
            '201': json(obj({ tag: str }), 'created'),
            '202': json(obj({ tag: str }), 'accepted'),
          }),
        ),
      );

      expect(successNames(spec)).toEqual([
        '200: CreatePetResponse',
        '201: CreatePetResponse201',
        '202: CreatePetResponse201',
      ]);
      expect(modelsOf(spec)).toEqual(['CreatePetResponse { id }', 'CreatePetResponse201 { tag }']);
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });

    it('shares a whole body, nested models and enums included, and only a whole body', async () => {
      const warn = silence();
      const body = obj({ owner: obj({ id: str, role: enumOf('a', 'b') }), tag: str });
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ id: str })),
            '201': json(body, 'created'),
            '202': json(body, 'accepted'),
            // The same `owner` beside another field: a body of its own, `owner` and all.
            '203': json(obj({ owner: obj({ id: str, role: enumOf('a', 'b') }), eta: str }), 'non-authoritative'),
          }),
        ),
      );

      expect(successNames(spec)).toEqual([
        '200: CreatePetResponse',
        '201: CreatePetResponse201',
        '202: CreatePetResponse201',
        '203: CreatePetResponse203',
      ]);
      expect(typesOf(spec)).toEqual([
        'CreatePetResponse { id: primitive }',
        'CreatePetResponse201 { owner: CreatePetResponse201Owner, tag: primitive }',
        'CreatePetResponse201Owner { id: primitive, role: CreatePetResponse201OwnerRole }',
        'CreatePetResponse203 { owner: CreatePetResponse203Owner, eta: primitive }',
        'CreatePetResponse203Owner { id: primitive, role: CreatePetResponse203OwnerRole }',
      ]);
      expect(enumsOf(spec)).toEqual(['CreatePetResponse201OwnerRole [a, b]', 'CreatePetResponse203OwnerRole [a, b]']);
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });

    it('the issue repro (case 3): an inline enum moves with the body, `CreatePetResponse201Status` whatever the 200 declares', async () => {
      const warn = silence();
      const created = json(obj({ status: enumOf('c', 'd'), tag: str }), 'created');
      const before = await parseDocument(document(createPet({ '200': json(obj({ id: str })), '201': created })));
      const after = await parseDocument(
        document(createPet({ '200': json(obj({ id: str, status: enumOf('a', 'b') })), '201': created })),
      );
      // The 200 declaring the 201's very enum does not pull the 201's back either.
      const same = await parseDocument(
        document(createPet({ '200': json(obj({ id: str, status: enumOf('c', 'd') })), '201': created })),
      );

      expect(typesOf(before)).toEqual([
        'CreatePetResponse { id: primitive }',
        'CreatePetResponse201 { status: CreatePetResponse201Status, tag: primitive }',
      ]);
      expect(enumsOf(before)).toEqual(['CreatePetResponse201Status [c, d]']);
      expect(typesOf(after)).toEqual([
        'CreatePetResponse { id: primitive, status: CreatePetResponseStatus }',
        'CreatePetResponse201 { status: CreatePetResponse201Status, tag: primitive }',
      ]);
      expect(enumsOf(after)).toEqual(['CreatePetResponseStatus [a, b]', 'CreatePetResponse201Status [c, d]']);
      expect(typesOf(same)[1]).toBe('CreatePetResponse201 { status: CreatePetResponse201Status, tag: primitive }');
      expect(enumsOf(same)).toEqual(['CreatePetResponseStatus [c, d]', 'CreatePetResponse201Status [c, d]']);

      // The 201 did not change, so nothing of it is reported.
      const diff = diffSpecs(before, after);
      expect(diff.summary.breaking).toBe(0);
      expect(diff.changes.map((change) => ('name' in change ? change.name : change.kind))).toEqual([
        'CreatePetResponse',
        'CreatePetResponseStatus',
      ]);
      expect(warnings(warn)).toEqual([]);
      for (const spec of [before, after, same]) expectSound(spec, []);
    });

    it('moves an enum nested in a moved model with it: `CreatePetResponse201OwnerRole`', async () => {
      const created = json(obj({ owner: obj({ role: enumOf('c', 'd') }), tag: str }), 'created');
      const before = await parseDocument(document(createPet({ '200': json(obj({ id: str })), '201': created })));
      const after = await parseDocument(
        document(createPet({ '200': json(obj({ id: str, owner: obj({ role: enumOf('a', 'b') }) })), '201': created })),
      );

      expect(typesOf(after)).toEqual([
        'CreatePetResponse { id: primitive, owner: CreatePetResponseOwner }',
        'CreatePetResponseOwner { role: CreatePetResponseOwnerRole }',
        'CreatePetResponse201 { owner: CreatePetResponse201Owner, tag: primitive }',
        'CreatePetResponse201Owner { role: CreatePetResponse201OwnerRole }',
      ]);
      expect(enumsOf(after)).toEqual(['CreatePetResponseOwnerRole [a, b]', 'CreatePetResponse201OwnerRole [c, d]']);
      expect(diffSpecs(before, after).summary.breaking).toBe(0);
      expectSound(after, []);
    });

    it('shares a body declared with its fields in another order, or other docs, as one shape (Greptile)', async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ id: str })),
            '201': json(obj({ a: str, b: { type: 'integer' } }), 'created'),
            '202': json(obj({ b: { type: 'integer', description: 'The b.' }, a: str }), 'accepted'),
          }),
        ),
      );

      expect(successNames(spec)).toEqual([
        '200: CreatePetResponse',
        '201: CreatePetResponse201',
        '202: CreatePetResponse201',
      ]);
      expect(modelsOf(spec)).toEqual(['CreatePetResponse { id }', 'CreatePetResponse201 { a, b }']);
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });

    it('keeps apart two bodies whose variants differ only in their titles, since a title names a model', async () => {
      const warn = silence();
      const withShape = (title: string) =>
        obj({ shape: { oneOf: [titled(title, 'round', { r: str }), titled('Square', 'square', { side: str })] } });
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ id: str })),
            '201': json(withShape('Circle'), 'created'),
            '202': json(withShape('Disk'), 'accepted'),
          }),
        ),
      );

      expect(successNames(spec)).toEqual([
        '200: CreatePetResponse',
        '201: CreatePetResponse201',
        '202: CreatePetResponse202',
      ]);
      expect(typesOf(spec)).toEqual(
        expect.arrayContaining([
          'CreatePetResponse201 { shape: union }',
          'CreatePetResponse202 { shape: union }',
          'Circle { kind: literal, r: primitive }',
          'Disk { kind: literal, r: primitive }',
        ]),
      );
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });

    it('leaves a `$ref` to a component enum named like the context as written', async () => {
      const warn = silence();
      const spec = await parseDocument(
        document(
          createPet({
            '200': json(obj({ id: str })),
            '201': json(obj({ status: { $ref: '#/components/schemas/CreatePetResponseStatus' }, tag: str }), 'created'),
          }),
          { CreatePetResponseStatus: enumOf('x', 'y') },
        ),
      );

      expect(typesOf(spec)).toEqual([
        'CreatePetResponse { id: primitive }',
        'CreatePetResponse201 { status: CreatePetResponseStatus, tag: primitive }',
      ]);
      expect(enumsOf(spec)).toEqual(['CreatePetResponseStatus [x, y]']);
      expect(warnings(warn)).toEqual([]);
      expectSound(spec, []);
    });
  });
});
