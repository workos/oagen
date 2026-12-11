import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createConfig, normalizeTypes, Oas3_1Types } from '@redocly/openapi-core';
import { loadAndBundleSpec } from '../../src/parser/refs.js';
import { parseSpec, type OpenApiDocument } from '../../src/parser/parse.js';
import { SpecParseError } from '../../src/errors.js';
import type { ApiSpec, Field, Operation, Parameter } from '../../src/ir/types.js';

/**
 * Issue #865. An `example` is a value, not a Reference Object. The bundle
 * step read a `$ref` that is the value of an `example` as a reference: the
 * IR held the copy of the target, with the keywords beside the `$ref`
 * merged in. A `$ref` there that names nothing failed the parse, and one
 * that names the schema of the `example` gave a value that holds itself.
 *
 * The loader now gives the bundler the setting `resolve.doNotResolveExamples`
 * of `@redocly/openapi-core` (`newBundlerConfig` in `src/parser/refs.ts`).
 * The bundler then does not read the `example` of a Schema Object, a
 * Parameter Object, a Header Object or a Media Type Object, in the document
 * and in each external file. So an `example` stays as the document writes
 * it, as a `default` does.
 */

// The documents of this file are plain JSON values that the tests read by key.
type Doc = Record<string, any>;

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

let warn: MockInstance;
// A parse must not read a URL that a value names. Each request fails the test that makes it.
let fetchSpy: MockInstance<typeof fetch>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('a test reads no URL'));
});
afterEach(() => {
  warn.mockRestore();
  fetchSpy.mockRestore();
});

/** Write the files of one document into a directory of its own. The first file is the document. */
async function write(files: Record<string, unknown>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-865-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return path.join(dir, Object.keys(files)[0]!);
}
const bundledFile = async (file: string): Promise<Doc> => (await loadAndBundleSpec(file)).parsed;

const INFO = { title: 'Repro', version: '1.0.0' };
const WHEN = { format: 'date-time', description: 'When to remind.' };
const OWNER = { type: 'object', properties: { name: { type: 'string' } } };
const THING = { type: 'object', properties: { size: { type: 'integer' } } };
const NOTE_REF = { $ref: '#/components/schemas/Note' };
/** The value of the issue: a `$ref` with a keyword beside it. */
const X = (): Doc => ({ $ref: '#/components/schemas/When', type: 'string' });
const ok = (schema: unknown, more: Doc = {}): Doc => ({
  description: 'OK',
  content: { 'application/json': { schema, ...more } },
});

const fieldOf = (spec: ApiSpec, model: string, name: string): Field | undefined =>
  spec.models.find((candidate) => candidate.name === model)?.fields.find((field) => field.name === name);
const operationsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((service) => service.operations);
const parametersOf = (spec: ApiSpec): Parameter[] =>
  operationsOf(spec).flatMap((operation) => [
    ...operation.pathParams,
    ...operation.queryParams,
    ...operation.headerParams,
    ...(operation.cookieParams ?? []),
  ]);
const parameterOf = (spec: ApiSpec, name: string): Parameter | undefined =>
  parametersOf(spec).find((parameter) => parameter.name === name);

describe('#865 an `example` written as a `$ref`', () => {
  // ---------------------------------------------------------------------------
  // The documents of the issue
  // ---------------------------------------------------------------------------

  describe('the documents of the issue', () => {
    /** `repro.json` of the issue. */
    const issueDocument = (openapi: Version): Doc => ({
      openapi,
      info: INFO,
      paths: {
        '/notes': {
          get: {
            operationId: 'listNotes',
            parameters: [{ name: 'shape', in: 'query', schema: { type: 'object' }, example: X() }],
            responses: { '200': ok(NOTE_REF) },
          },
        },
      },
      components: {
        schemas: {
          When: WHEN,
          Note: { type: 'object', properties: { shape: { type: 'object', default: X(), example: X() } } },
        },
      },
    });
    /** What the script of the issue prints. */
    const issueLine = (spec: ApiSpec) => ({
      default: fieldOf(spec, 'Note', 'shape')?.default,
      example: fieldOf(spec, 'Note', 'shape')?.example,
      parameterExample: parameterOf(spec, 'shape')?.example,
    });

    it.each(VERSIONS)('keeps each `example` as written, as the `default` is (OAS %s)', async (openapi) => {
      const spec = await parseSpec(await write({ 'repro.json': issueDocument(openapi) }));
      // Before: `example` and `parameterExample` were `{ type: 'string', format: 'date-time', description: 'When to remind.' }`.
      expect(issueLine(spec)).toEqual({ default: X(), example: X(), parameterExample: X() });
    });

    it('prints the output that the issue expects', async () => {
      const spec = await parseSpec(await write({ 'repro.json': issueDocument('3.1.0') }));
      expect(issueLine(spec)).toMatchInlineSnapshot(`
        {
          "default": {
            "$ref": "#/components/schemas/When",
            "type": "string",
          },
          "example": {
            "$ref": "#/components/schemas/When",
            "type": "string",
          },
          "parameterExample": {
            "$ref": "#/components/schemas/When",
            "type": "string",
          },
        }
      `);
    });

    it.each(VERSIONS)('leaves the document of the file as it is (OAS %s)', async (openapi) => {
      const file = await write({ 'repro.json': issueDocument(openapi) });
      expect(await bundledFile(file)).toEqual(issueDocument(openapi));
    });

    it.each(VERSIONS)(
      'gives the IR of the same document from a `transformSpec` hook, which the bundle step does not read (OAS %s)',
      async (openapi) => {
        const file = await write({ 'repro.json': issueDocument(openapi) });
        const fromFile = await parseSpec(file);
        const fromHook = await parseSpec(file, { transformSpec: () => issueDocument(openapi) as OpenApiDocument });
        expect(JSON.stringify(fromFile)).toBe(JSON.stringify(fromHook));
      },
    );

    it.each(VERSIONS)('gives each parse of one process the same result (OAS %s)', async (openapi) => {
      // The loader builds the config of the bundler one time, and each later parse gets that config.
      const file = await write({ 'repro.json': issueDocument(openapi) });
      const first = await parseSpec(file);
      const second = await parseSpec(file);
      const together = await Promise.all([parseSpec(file), parseSpec(file), parseSpec(file)]);
      for (const spec of [first, second, ...together]) {
        expect(issueLine(spec)).toEqual({ default: X(), example: X(), parameterExample: X() });
        expect(JSON.stringify(spec)).toBe(JSON.stringify(first));
      }
    });

    // The YAML document of the issue: `remindAt` is the anchor, and the `example` of `shape` is the alias.
    const yaml = (openapi: Version, remindAt: string, shape: string): string =>
      [
        `openapi: ${openapi}`,
        'info: { title: Repro, version: 1.0.0 }',
        'paths:',
        '  /notes:',
        '    get:',
        '      operationId: listNotes',
        '      responses:',
        "        '200':",
        '          description: OK',
        '          content:',
        "            application/json: { schema: { $ref: '#/components/schemas/Note' } }",
        'components:',
        '  schemas:',
        '    When: { format: date-time, description: When to remind. }',
        '    Note:',
        '      type: object',
        '      properties:',
        `        remindAt: ${remindAt}`,
        `        shape: ${shape}`,
        '',
      ].join('\n');
    const STAMP = "{ $ref: '#/components/schemas/When', type: string }";

    it.each(VERSIONS)(
      'reads a schema the same with and without an `example` that is an alias of it (OAS %s)',
      async (openapi) => {
        const alias = await parseSpec(
          await write({ 'alias.yaml': yaml(openapi, `&stamp ${STAMP}`, '{ type: object, example: *stamp }') }),
        );
        const written = await parseSpec(
          await write({ 'written.yaml': yaml(openapi, STAMP, `{ type: object, example: ${STAMP} }`) }),
        );
        const without = await parseSpec(await write({ 'without.yaml': yaml(openapi, STAMP, '{ type: object }') }));
        // A Reference Object of OAS 3.0 ignores the `type` beside its `$ref`, and one of OAS 3.1 reads it.
        const remindAt =
          openapi === '3.0.3'
            ? { kind: 'primitive', type: 'unknown' }
            : { kind: 'primitive', type: 'string', format: 'date-time' };
        for (const spec of [alias, written, without]) {
          expect(fieldOf(spec, 'Note', 'remindAt')?.type).toEqual(remindAt);
        }
        expect(fieldOf(alias, 'Note', 'shape')?.example).toEqual(X());
        expect(fieldOf(without, 'Note', 'shape')?.example).toBeUndefined();
        expect(JSON.stringify(alias)).toBe(JSON.stringify(written));
      },
    );
  });

  // ---------------------------------------------------------------------------
  // Each place of an `example`, and each kind of `$ref`
  // ---------------------------------------------------------------------------

  describe('each place that holds a value', () => {
    /** The other file beside each document. A `$ref` in an `example` must not bring it in. */
    const OTHER = { Thing: THING, type: 'string', title: 'The other file' };
    /** Each kind of value with a key `$ref`. */
    const KINDS: Array<[string, unknown]> = [
      ['a schema of the document', { $ref: '#/components/schemas/When' }],
      ['a schema of the document, with a keyword beside the `$ref`', X()],
      ['a file', { $ref: './other.json' }],
      ['a place in a file', { $ref: './other.json#/Thing' }],
      ['a file that is not there', { $ref: './no-such-file.json' }],
      ['a text that is no pointer', { $ref: 'abc' }],
      ['a URL', { $ref: 'https://example.com/pet.json' }],
      ['a number', { $ref: 42 }],
      ['`null`', { $ref: null }],
      ['an empty text', { $ref: '' }],
      ['the document', { $ref: '#' }],
      ['a pointer that names nothing', { $ref: '#/components/schemas/Missing' }],
      ['the schema that holds the value', { $ref: '#/components/schemas/Note' }],
      ['a `$ref` below a key', { inner: { $ref: '#/components/schemas/When' }, list: [{ $ref: './other.json' }] }],
      ['a `$ref` to a URL below a key', { inner: { $ref: 'https://example.com/pet.json' } }],
      ['a `$ref` to no file in a list', [{ $ref: './no-such-file.json' }]],
    ];

    /**
     * A place that holds a value. `parts` gives the schema of `Note.shape`,
     * more fields of the operation and more components, for a value at the
     * place. `at` is the value in the document, and `ir` is the value in the
     * IR, where the IR holds the place.
     */
    interface Place {
      name: string;
      parts: (x: unknown) => { shape?: Doc; operation?: Doc; components?: Doc };
      at: (doc: Doc) => unknown;
      ir?: (spec: ApiSpec) => unknown;
    }
    const shapeOf = (doc: Doc): Doc => doc.components.schemas.Note.properties.shape;
    const getOf = (doc: Doc): Doc => doc.paths['/notes'].get;
    const inShape = (
      name: string,
      shape: (x: unknown) => Doc,
      at: (shape: Doc) => unknown,
      ir?: (field: Field | undefined) => unknown,
    ): Place => ({
      name,
      parts: (x) => ({ shape: shape(x) }),
      at: (doc) => at(shapeOf(doc)),
      ...(ir ? { ir: (spec: ApiSpec) => ir(fieldOf(spec, 'Note', 'shape')) } : {}),
    });
    const parameter = (
      name: string,
      q: (x: unknown) => Doc,
      at: (q: Doc) => unknown,
      ir: (q: Parameter | undefined) => unknown,
    ): Place => ({
      name,
      parts: (x) => ({ operation: { parameters: [{ name: 'q', in: 'query', ...q(x) }] } }),
      at: (doc) => at(getOf(doc).parameters[0]),
      ir: (spec) => ir(parameterOf(spec, 'q')),
    });
    /** The places that are an `example`. Before #865, the bundler read a `$ref` there as a reference. */
    const EXAMPLES: Place[] = [
      inShape(
        'the `example` of a schema',
        (x) => ({ type: 'object', example: x }),
        (shape) => shape.example,
        (field) => field?.example,
      ),
      inShape(
        'the `example` of the `items` of a schema',
        (x) => ({ type: 'array', items: { type: 'object', example: x } }),
        (shape) => shape.items.example,
      ),
      parameter(
        'the `example` of a parameter',
        (x) => ({ schema: { type: 'object' }, example: x }),
        (q) => q.example,
        (q) => q?.example,
      ),
      parameter(
        'the `example` of the schema of a parameter',
        (x) => ({ schema: { type: 'object', example: x } }),
        (q) => q.schema.example,
        (q) => q?.example,
      ),
      parameter(
        'the `example` of the media type of a parameter',
        (x) => ({ content: { 'application/json': { schema: { type: 'object' }, example: x } } }),
        (q) => q.content['application/json'].example,
        (q) => q?.example,
      ),
      {
        name: 'the `example` of a parameter component',
        parts: (x) => ({
          operation: { parameters: [{ $ref: '#/components/parameters/Q' }] },
          components: { parameters: { Q: { name: 'q', in: 'query', schema: { type: 'object' }, example: x } } },
        }),
        at: (doc) => doc.components.parameters.Q.example,
        ir: (spec) => parameterOf(spec, 'q')?.example,
      },
      {
        name: 'the `example` of the media type of a request body',
        parts: (x) => ({
          operation: { requestBody: { content: { 'application/json': { schema: { type: 'object' }, example: x } } } },
        }),
        at: (doc) => getOf(doc).requestBody.content['application/json'].example,
      },
      {
        name: 'the `example` of the media type of a response',
        parts: (x) => ({ operation: { responses: { '200': ok(NOTE_REF, { example: x }) } } }),
        at: (doc) => getOf(doc).responses['200'].content['application/json'].example,
      },
      {
        name: 'the `example` of a response header',
        parts: (x) => ({
          operation: {
            responses: {
              '200': { ...ok(NOTE_REF), headers: { 'X-Shape': { schema: { type: 'object' }, example: x } } },
            },
          },
        }),
        at: (doc) => getOf(doc).responses['200'].headers['X-Shape'].example,
      },
      {
        name: 'the `example` of a header component',
        parts: (x) => ({
          operation: {
            responses: {
              '200': { ...ok(NOTE_REF), headers: { 'X-Shape': { $ref: '#/components/headers/Shape' } } },
            },
          },
          components: { headers: { Shape: { schema: { type: 'object' }, example: x } } },
        }),
        at: (doc) => doc.components.headers.Shape.example,
      },
    ];
    /** The places that hold a value and are no `example`. The bundler did not read them before #865. */
    const OTHERS: Place[] = [
      inShape(
        'the `default` of a schema',
        (x) => ({ type: 'object', default: x }),
        (shape) => shape.default,
        (field) => field?.default,
      ),
      inShape(
        'the `const` of a schema',
        (x) => ({ const: x }),
        (shape) => shape.const,
      ),
      inShape(
        'a member of the `enum` of a schema',
        (x) => ({ enum: [x] }),
        (shape) => shape.enum[0],
      ),
      inShape(
        'an entry of the `examples` of a schema',
        (x) => ({ type: 'object', examples: [x] }),
        (shape) => shape.examples[0],
        (field) => field?.examples?.[0],
      ),
      parameter(
        'the `value` of an Example Object of a parameter',
        (x) => ({ schema: { type: 'object' }, examples: { one: { value: x } } }),
        (q) => q.examples.one.value,
        (q) => q?.examples?.[0],
      ),
      {
        name: 'the `value` of an Example Object of a media type',
        parts: (x) => ({ operation: { responses: { '200': ok(NOTE_REF, { examples: { one: { value: x } } }) } } }),
        at: (doc) => getOf(doc).responses['200'].content['application/json'].examples.one.value,
      },
      {
        name: 'the `value` of an example component',
        parts: (x) => ({
          operation: {
            parameters: [
              {
                name: 'q',
                in: 'query',
                schema: { type: 'object' },
                examples: { one: { $ref: '#/components/examples/One' } },
              },
            ],
          },
          components: { examples: { One: { value: x } } },
        }),
        at: (doc) => doc.components.examples.One.value,
        ir: (spec) => parameterOf(spec, 'q')?.examples?.[0],
      },
    ];

    const documentWith = (openapi: Version, place: Place, x: unknown): Doc => {
      const { shape = { type: 'object' }, operation = {}, components = {} } = place.parts(x);
      return {
        openapi,
        info: INFO,
        paths: { '/notes': { get: { operationId: 'listNotes', responses: { '200': ok(NOTE_REF) }, ...operation } } },
        components: { ...components, schemas: { When: WHEN, Note: { type: 'object', properties: { shape } } } },
      };
    };

    describe.each(VERSIONS)('OAS %s', (openapi) => {
      it.each([...EXAMPLES, ...OTHERS].map((place) => [place.name, place] as const))(
        'keeps %s as written, whatever its `$ref` names',
        async (_name, place) => {
          for (const [kind, x] of KINDS) {
            const document = documentWith(openapi, place, x);
            const file = await write({ 'spec.json': document, 'other.json': OTHER });
            const doc = await bundledFile(file);
            expect(place.at(doc), kind).toEqual(x);
            // The bundler wrote in no place: the document is the document of the file.
            expect(doc, kind).toEqual(document);
            const spec = await parseSpec(file);
            if (place.ir) expect(place.ir(spec), kind).toEqual(x);
            // No value of the IR holds itself.
            expect(() => JSON.stringify(spec), kind).not.toThrow();
          }
          // The loader read no URL that a value names.
          expect(fetchSpy).not.toHaveBeenCalled();
        },
      );

      it.each(EXAMPLES.map((place) => [place.name, place] as const))(
        'gives a file with a `$ref` in %s the IR of the same document from a `transformSpec` hook',
        async (_name, place) => {
          // The bundle step does not read the document that a hook returns. Before #865, the file gave the copy
          // of the target at the place, and the hook document gave the `$ref`.
          for (const x of [X(), { $ref: '#/components/schemas/When' }]) {
            const file = await write({ 'spec.json': documentWith(openapi, place, x) });
            const fromFile = await parseSpec(file);
            const fromHook = await parseSpec(file, {
              transformSpec: () => documentWith(openapi, place, x) as OpenApiDocument,
            });
            expect(JSON.stringify(fromFile)).toBe(JSON.stringify(fromHook));
          }
        },
      );

      it.each(EXAMPLES.map((place) => [place.name, place] as const))(
        'reads a YAML alias of a schema in %s as the written-out document and as a shared object of a hook',
        async (_name, place) => {
          // `Note.stamp` is a schema, and the value at the place is the same object: an alias in the YAML file,
          // and one object in the document that a hook returns.
          const stamped = (shared: boolean): Doc => {
            const stamp = X();
            const document = documentWith(openapi, place, shared ? stamp : X());
            document.components.schemas.Note.properties = {
              stamp,
              ...document.components.schemas.Note.properties,
            };
            return document;
          };
          // `JSON.stringify` writes the shared object two times, so the YAML text needs the alias by hand.
          const written = stamped(false);
          const text = JSON.stringify(written);
          const value = JSON.stringify(X());
          const first = text.indexOf(value);
          const aliasText = `${text.slice(0, first)}&stamp ${value}${text.slice(first + value.length).replace(value, '*stamp')}`;
          expect(aliasText).toContain('*stamp');
          const fromAlias = await parseSpec(await write({ 'alias.yaml': aliasText }));
          const fromWritten = await parseSpec(await write({ 'written.yaml': text }));
          const file = await write({ 'spec.json': written });
          const fromSharedHook = await parseSpec(file, { transformSpec: () => stamped(true) as OpenApiDocument });
          const fromWrittenHook = await parseSpec(file, { transformSpec: () => stamped(false) as OpenApiDocument });
          expect(place.at(await bundledFile(await write({ 'alias.yaml': aliasText })))).toEqual(X());
          for (const spec of [fromAlias, fromSharedHook, fromWrittenHook]) {
            expect(JSON.stringify(spec)).toBe(JSON.stringify(fromWritten));
          }
        },
      );
    });
  });

  // ---------------------------------------------------------------------------
  // The role of the place, not the name of the key
  // ---------------------------------------------------------------------------

  describe('a key with the name of an example field that is no `example`', () => {
    /** The file beside each document: a schema, a header and an Example Object. */
    const SHAPES = {
      Thing: THING,
      Header: { schema: { type: 'string' }, description: 'A header of the file.' },
      Sample: { value: { size: 1 } },
    };
    const EXTERNAL_THING = { $ref: './shapes.json#/Thing' };
    const BUNDLED_THING = { $ref: '#/components/schemas/Thing' };
    /**
     * A place that holds a Reference Object under the key. `document`
     * gives the document for a key and for the Reference Object at the
     * place. `at` is the place in the bundled document, and `bundled` is
     * what the bundler makes of the `$ref` to the file there.
     */
    interface Row {
      name: string;
      ref: Doc;
      document: (key: string, held: Doc) => Doc;
      at: (doc: Doc, key: string) => unknown;
      bundled: Doc;
    }
    const base = (operation: Doc = {}, components: Doc = {}, note: Doc = { type: 'object' }): Doc => ({
      openapi: '3.1.0',
      info: INFO,
      paths: { '/notes': { get: { operationId: 'listNotes', responses: { '200': ok(NOTE_REF) }, ...operation } } },
      components: { ...components, schemas: { When: WHEN, Note: note, ...components.schemas } },
    });
    const ROWS: Row[] = [
      {
        name: 'a property',
        ref: EXTERNAL_THING,
        document: (key, held) => base({}, {}, { type: 'object', properties: { [key]: held } }),
        at: (doc, key) => doc.components.schemas.Note.properties[key],
        bundled: BUNDLED_THING,
      },
      {
        name: 'a property of an inline request body',
        ref: EXTERNAL_THING,
        document: (key, held) =>
          base({
            requestBody: {
              content: { 'application/json': { schema: { type: 'object', properties: { [key]: held } } } },
            },
          }),
        at: (doc, key) => doc.paths['/notes'].get.requestBody.content['application/json'].schema.properties[key],
        bundled: BUNDLED_THING,
      },
      {
        name: 'a schema component',
        ref: EXTERNAL_THING,
        document: (key, held) =>
          base(
            {},
            { schemas: { [key]: held } },
            { type: 'object', properties: { a: { $ref: `#/components/schemas/${key}` } } },
          ),
        at: (doc, key) => doc.components.schemas[key],
        bundled: BUNDLED_THING,
      },
      {
        name: 'a key of `patternProperties`',
        ref: EXTERNAL_THING,
        document: (key, held) => base({}, {}, { type: 'object', patternProperties: { [key]: held } }),
        at: (doc, key) => doc.components.schemas.Note.patternProperties[key],
        bundled: BUNDLED_THING,
      },
      {
        name: 'a response header',
        ref: { $ref: './shapes.json#/Header' },
        document: (key, held) => base({ responses: { '200': { ...ok(NOTE_REF), headers: { [key]: held } } } }),
        at: (doc, key) => doc.paths['/notes'].get.responses['200'].headers[key],
        bundled: { $ref: '#/components/headers/Header' },
      },
      {
        name: 'the schema of a response header',
        ref: EXTERNAL_THING,
        document: (key, held) =>
          base({ responses: { '200': { ...ok(NOTE_REF), headers: { [key]: { schema: held } } } } }),
        at: (doc, key) => doc.paths['/notes'].get.responses['200'].headers[key].schema,
        bundled: BUNDLED_THING,
      },
      {
        name: 'the schema of a header component',
        ref: EXTERNAL_THING,
        document: (key, held) =>
          base(
            {
              responses: {
                '200': { ...ok(NOTE_REF), headers: { 'X-One': { $ref: `#/components/headers/${key}` } } },
              },
            },
            { headers: { [key]: { schema: held } } },
          ),
        at: (doc, key) => doc.components.headers[key].schema,
        bundled: BUNDLED_THING,
      },
      {
        name: 'the schema of a parameter component',
        ref: EXTERNAL_THING,
        document: (key, held) =>
          base(
            { parameters: [{ $ref: `#/components/parameters/${key}` }] },
            { parameters: { [key]: { name: key, in: 'query', schema: held } } },
          ),
        at: (doc, key) => doc.components.parameters[key].schema,
        bundled: BUNDLED_THING,
      },
      {
        name: 'the schema of a media type',
        ref: EXTERNAL_THING,
        document: (key, held) => base({ requestBody: { content: { [key]: { schema: held } } } }),
        at: (doc, key) => doc.paths['/notes'].get.requestBody.content[key].schema,
        bundled: BUNDLED_THING,
      },
      {
        name: 'an entry of an `examples` map that is a Reference Object',
        ref: { $ref: './shapes.json#/Sample' },
        document: (key, held) => base({ responses: { '200': ok(NOTE_REF, { examples: { [key]: held } }) } }),
        at: (doc, key) => doc.paths['/notes'].get.responses['200'].content['application/json'].examples[key],
        bundled: { $ref: '#/components/examples/Sample' },
      },
    ];
    const NAMES = ['example', 'examples', 'value'];
    const CASES = ROWS.flatMap((row) => NAMES.map((key) => [row.name, key, row] as const));

    it.each(CASES)('reads %s with the name `%s` as a Reference Object', async (_name, key, row) => {
      const doc = await bundledFile(await write({ 'spec.json': row.document(key, row.ref), 'shapes.json': SHAPES }));
      // The bundler brings the target into the document, as it does under each other name.
      expect(row.at(doc, key)).toEqual(row.bundled);
      const other = await bundledFile(
        await write({ 'spec.json': row.document('other', row.ref), 'shapes.json': SHAPES }),
      );
      expect(row.at(other, 'other')).toEqual(row.bundled);
    });

    it.each(CASES)(
      'fails the parse for %s with the name `%s` and a `$ref` that names nothing',
      async (_name, key, row) => {
        const file = await write({
          'spec.json': row.document(key, { $ref: './no-such-file.json' }),
          'shapes.json': SHAPES,
        });
        for (const run of [() => loadAndBundleSpec(file), () => parseSpec(file)]) {
          const error = await run().then(
            () => undefined,
            (thrown: unknown) => thrown,
          );
          expect(error).toBeInstanceOf(SpecParseError);
          expect((error as Error).message).toContain("Can't resolve $ref");
        }
      },
    );

    it.each(NAMES)('types a property with the name `%s` by the model that its `$ref` names', async (key) => {
      const spec = await parseSpec(
        await write({
          'spec.json': base(
            {},
            { schemas: { Owner: OWNER } },
            { type: 'object', properties: { [key]: { $ref: '#/components/schemas/Owner' } } },
          ),
        }),
      );
      expect(fieldOf(spec, 'Note', key)?.type).toEqual({ kind: 'model', name: 'Owner' });
      expect(spec.models.map((model) => model.name)).toEqual(['Note', 'Owner']);
    });

    it.each(NAMES)('keeps a key `%s` inside a `default`, a `const` and an `enum` member as written', async (key) => {
      const held = { [key]: { $ref: './no-such-file.json' } };
      const document = base(
        {},
        {},
        {
          type: 'object',
          default: held,
          properties: { a: { const: held }, b: { enum: [held] }, c: { type: 'object', default: held } },
        },
      );
      expect(await bundledFile(await write({ 'spec.json': document }))).toEqual(document);
    });

    it.each(NAMES)('copies the target into a key `%s` of an `x-` value, as before', async (key) => {
      // An extension can hold a Reference Object for the tool of a vendor. The bundler reads a key of an `x-`
      // value as it did, under each name.
      const document = base({}, {}, { type: 'object', 'x-note': { [key]: X(), other: X() } });
      const note = (await bundledFile(await write({ 'spec.json': document }))).components.schemas.Note;
      const copy = { type: 'string', ...WHEN };
      expect(note['x-note']).toEqual({ [key]: copy, other: copy });
    });
  });

  // ---------------------------------------------------------------------------
  // An `example` in an external file
  // ---------------------------------------------------------------------------

  describe('an `example` in a file that a `$ref` of the document names', () => {
    /** A schema file, a parameter file and a path item file. Each holds `x` in its `example` places. */
    const files = (openapi: Version, x: unknown): Record<string, unknown> => ({
      'spec.json': {
        openapi,
        info: INFO,
        paths: {
          '/notes': {
            get: {
              operationId: 'listNotes',
              parameters: [{ $ref: './parameter.json#/Q' }],
              responses: { '200': ok({ $ref: './schemas.json#/Thing' }) },
            },
          },
          '/things': { $ref: './item.json#/Item' },
        },
        components: { schemas: { When: WHEN } },
      },
      'schemas.json': {
        Owner: OWNER,
        Thing: {
          type: 'object',
          example: x,
          default: x,
          properties: { part: { type: 'object', example: x }, owner: { $ref: '#/Owner' } },
        },
      },
      'parameter.json': {
        Q: { name: 'q', in: 'query', schema: { type: 'object', example: x }, example: x },
      },
      'item.json': {
        Item: {
          post: {
            operationId: 'createThing',
            parameters: [{ name: 'p', in: 'query', schema: { type: 'object' }, example: x }],
            requestBody: { content: { 'application/json': { schema: { type: 'object', example: x }, example: x } } },
            responses: {
              '200': {
                description: 'OK',
                headers: { 'X-One': { schema: { type: 'object' }, example: x } },
                content: { 'application/json': { schema: { type: 'object' }, example: x } },
              },
            },
          },
        },
      },
      'other.json': { Thing: THING },
    });
    /** Each `example` of the three files, and the `default` of the schema file, in the bundled document. */
    const places = (doc: Doc): Record<string, unknown> => {
      const thing = doc.components.schemas.Thing;
      const q = doc.components.parameters.Q;
      const post = doc.paths['/things'].post;
      return {
        'schema file: example of Thing': thing.example,
        'schema file: default of Thing': thing.default,
        'schema file: example of a property': thing.properties.part.example,
        'parameter file: example': q.example,
        'parameter file: example of the schema': q.schema.example,
        'path item file: example of a parameter': post.parameters[0].example,
        'path item file: example of the request media type': post.requestBody.content['application/json'].example,
        'path item file: example of the request schema': post.requestBody.content['application/json'].schema.example,
        'path item file: example of the response media type': post.responses['200'].content['application/json'].example,
        'path item file: example of a response header': post.responses['200'].headers['X-One'].example,
      };
    };
    const IN_FILE: Array<[string, unknown]> = [
      ['a place of the same file', { $ref: '#/Owner' }],
      ['a place of the same file, with a keyword beside the `$ref`', { $ref: '#/Owner', type: 'object' }],
      ['a place of another file', { $ref: './other.json#/Thing' }],
      ['a place of the document', { $ref: './spec.json#/components/schemas/When' }],
      ['a pointer that names nothing', { $ref: '#/Missing' }],
      ['a file that is not there', { $ref: './no-such-file.json' }],
      ['a URL', { $ref: 'https://example.com/pet.json' }],
    ];

    describe.each(VERSIONS)('OAS %s', (openapi) => {
      it.each(IN_FILE)('keeps each `example` as the file writes it: a `$ref` to %s', async (_name, x) => {
        const file = await write(files(openapi, x));
        const doc = await bundledFile(file);
        // Before #865, each `example` held the copy of the target, and the `default` held the text of the file.
        for (const [place, held] of Object.entries(places(doc))) expect(held, place).toEqual(x);
        // A schema of the file is a Reference Object: the bundler brings its target into the document.
        expect(doc.components.schemas.Thing.properties.owner).toEqual({ $ref: '#/components/schemas/Owner' });
        expect(Object.keys(doc.components.schemas)).toEqual(['When', 'Owner', 'Thing']);
        const spec = await parseSpec(file);
        expect(fieldOf(spec, 'Thing', 'part')?.example).toEqual(x);
        expect(fieldOf(spec, 'Thing', 'owner')?.type).toEqual({ kind: 'model', name: 'Owner' });
        expect(parameterOf(spec, 'q')?.example).toEqual(x);
        expect(parameterOf(spec, 'p')?.example).toEqual(x);
        expect(() => JSON.stringify(spec)).not.toThrow();
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    });
  });

  // ---------------------------------------------------------------------------
  // The places beside an `example`
  // ---------------------------------------------------------------------------

  describe('the places beside an `example`', () => {
    it('reads each place of one document: an `example` as written, and a key of an `x-` value as before', async () => {
      const spec = await parseSpec(
        await write({
          'neighbors.json': {
            openapi: '3.1.0',
            info: INFO,
            paths: {
              '/notes': {
                get: {
                  operationId: 'listNotes',
                  'x-sample': X(),
                  'x-nested': { inner: X() },
                  parameters: [
                    { name: 'many', in: 'query', schema: { type: 'object' }, examples: { one: { value: X() } } },
                    {
                      name: 'viaComponent',
                      in: 'query',
                      schema: { type: 'object' },
                      examples: { one: { $ref: '#/components/examples/One' } },
                    },
                    { name: 'inSchema', in: 'query', schema: { type: 'object', default: X(), example: X() } },
                    { name: 'X-Shape', in: 'header', schema: { type: 'object' }, example: X() },
                    {
                      name: 'viaContent',
                      in: 'query',
                      content: { 'application/json': { schema: { type: 'object' }, example: X() } },
                    },
                  ],
                  responses: { '200': ok(NOTE_REF) },
                },
              },
            },
            components: {
              examples: { One: { value: X() } },
              schemas: {
                When: WHEN,
                Stamp: { type: 'object', example: X() },
                Note: {
                  type: 'object',
                  'x-sample': X(),
                  properties: {
                    listed: { type: 'object', examples: [X()] },
                    nested: { type: 'object', example: { inner: X(), list: [X()] } },
                    ext: { type: 'object', 'x-sample': X() },
                    extNested: { type: 'object', 'x-nested': { inner: X() } },
                    stamp: { $ref: '#/components/schemas/Stamp' },
                  },
                },
              },
            },
          },
        }),
      );
      const note = spec.models.find((model) => model.name === 'Note');
      const [operation] = operationsOf(spec);
      expect({
        note: note?.extensions,
        fields: Object.fromEntries(
          (note?.fields ?? []).map(({ name, example, examples, extensions }) => [
            name,
            { example, examples, extensions },
          ]),
        ),
        operation: operation?.extensions,
        parameters: Object.fromEntries(
          parametersOf(spec).map(({ name, example, examples, default: fallback }) => [
            name,
            { example, examples, default: fallback },
          ]),
        ),
      }).toMatchInlineSnapshot(`
        {
          "fields": {
            "ext": {
              "example": undefined,
              "examples": undefined,
              "extensions": {
                "x-sample": {
                  "$ref": "#/components/schemas/When",
                  "type": "string",
                },
              },
            },
            "extNested": {
              "example": undefined,
              "examples": undefined,
              "extensions": {
                "x-nested": {
                  "inner": {
                    "description": "When to remind.",
                    "format": "date-time",
                    "type": "string",
                  },
                },
              },
            },
            "listed": {
              "example": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
              "examples": [
                {
                  "$ref": "#/components/schemas/When",
                  "type": "string",
                },
              ],
              "extensions": undefined,
            },
            "nested": {
              "example": {
                "inner": {
                  "$ref": "#/components/schemas/When",
                  "type": "string",
                },
                "list": [
                  {
                    "$ref": "#/components/schemas/When",
                    "type": "string",
                  },
                ],
              },
              "examples": undefined,
              "extensions": undefined,
            },
            "stamp": {
              "example": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
              "examples": undefined,
              "extensions": undefined,
            },
          },
          "note": {
            "x-sample": {
              "$ref": "#/components/schemas/When",
              "type": "string",
            },
          },
          "operation": {
            "x-nested": {
              "inner": {
                "description": "When to remind.",
                "format": "date-time",
                "type": "string",
              },
            },
            "x-sample": {
              "$ref": "#/components/schemas/When",
              "type": "string",
            },
          },
          "parameters": {
            "X-Shape": {
              "default": undefined,
              "example": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
              "examples": undefined,
            },
            "inSchema": {
              "default": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
              "example": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
              "examples": undefined,
            },
            "many": {
              "default": undefined,
              "example": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
              "examples": [
                {
                  "$ref": "#/components/schemas/When",
                  "type": "string",
                },
              ],
            },
            "viaComponent": {
              "default": undefined,
              "example": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
              "examples": [
                {
                  "$ref": "#/components/schemas/When",
                  "type": "string",
                },
              ],
            },
            "viaContent": {
              "default": undefined,
              "example": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
              "examples": undefined,
            },
          },
        }
      `);
    });
  });

  // ---------------------------------------------------------------------------
  // The setting of the bundler
  // ---------------------------------------------------------------------------

  describe('the setting of `@redocly/openapi-core` that the loader uses', () => {
    // The tests above fail when a later version of the package does not apply the setting. These two say which
    // part changed: the field of the config, or the fields that the type tree marks as an `example`.
    type Types = Record<string, { properties?: Record<string, unknown> }>;
    /** The fields of `types` that `test` is true for, as `Type.field`. */
    const fieldsOf = (types: Types, test: (field: Doc) => boolean): string[] =>
      Object.entries(types)
        .flatMap(([name, type]) =>
          Object.entries(type.properties ?? {})
            .filter(([, field]) => typeof field === 'object' && field !== null && test(field as Doc))
            .map(([key]) => `${name}.${key}`),
        )
        .sort();
    const EXAMPLE_FIELDS = ['Header.example', 'MediaType.example', 'Parameter.example', 'Schema.example'];

    it('marks the `example` of a schema, a parameter, a header and a media type in its type tree', () => {
      expect(fieldsOf(Oas3_1Types, (field) => field.isExample === true)).toEqual(EXAMPLE_FIELDS);
    });

    it('does not resolve those fields when the config has `resolve.doNotResolveExamples`', async () => {
      const unresolved = async (raw: Parameters<typeof createConfig>[0]): Promise<string[]> => {
        const config = await createConfig(raw);
        const types = normalizeTypes(config.extendTypes(Oas3_1Types, 'oas3_1'), config);
        return fieldsOf(types, (field) => field.resolvable === false);
      };
      // The `value` of an Example Object is a field that the bundler never resolves.
      expect(await unresolved({})).toEqual(['Example.value']);
      expect(await unresolved({ resolve: { doNotResolveExamples: true } })).toEqual([
        'Example.value',
        ...EXAMPLE_FIELDS,
      ]);
      expect((await createConfig({ resolve: { doNotResolveExamples: true } })).doNotResolveExamples).toBe(true);
      expect((await createConfig({})).doNotResolveExamples).toBe(false);
    });
  });
});
