import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec, type OpenApiDocument } from '../../src/parser/parse.js';
import { arraysWithItems, refSiblingsAsAllOf } from '../../src/parser/inline-models.js';
import { readSchemaSites } from '../../src/parser/schema-sites.js';
import type { ApiSpec, Operation, Parameter, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #872. In an OAS 3.1 document, `refSiblingsAsAllOf` writes `{ $ref:
 * When, type: 'string' }` as `{ type: 'string', allOf: [{ $ref: When }] }`
 * on a copy of the document. A YAML alias or a `transformSpec` hook can put
 * the Media Type Object of a body in a second place, as data: the `example`
 * of a parameter, an extension of an operation. Before, that place held the
 * rewritten schema of the body, because an object outside the schemas had
 * one copy.
 *
 * The walk over the schema sites now reports each object with fixed fields
 * that it reads, with the keys through which it reads the object
 * (`readSchemaSites`). Under each other key, such an object holds data, and
 * the copy keeps data as the document writes it (`copyOfDocument`).
 */

// The documents of this file are plain JSON values that the tests read and change by key.
type Doc = Record<string, any>;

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

async function writeFile(name: string, text: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-872-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, text);
  return file;
}

const WHEN = '#/components/schemas/When';
/** The schema of the issue as the document writes it, and as the pass writes it where a reader reads it. */
const asWritten = { $ref: WHEN, type: 'string' };
const asAllOf = { type: 'string', allOf: [{ $ref: WHEN }] };
const sibling = (): Doc => ({ ...asWritten });
const string = (): Doc => ({ type: 'string' });
const object = (property: string): Doc => ({ type: 'object', properties: { [property]: string() } });

const rewritten = <T>(doc: T): T => refSiblingsAsAllOf(doc, 'override');
/** The same document with each place written out: no two places hold one object. */
const unshared = <T>(doc: T): T => JSON.parse(JSON.stringify(doc)) as T;

const show = (type: TypeRef | undefined): string => {
  if (!type) return 'none';
  if (type.kind === 'primitive') return `${type.type}${type.format ? `(${type.format})` : ''}`;
  return type.kind;
};
const operationsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((service) => service.operations);
const operationOf = (spec: ApiSpec, operationId: string): Operation | undefined =>
  operationsOf(spec).find((operation) => operation.operationId === operationId);
const parametersOf = (operation: Operation | undefined): Parameter[] =>
  operation
    ? [...operation.pathParams, ...operation.queryParams, ...operation.headerParams, ...(operation.cookieParams ?? [])]
    : [];
const parameterOf = (spec: ApiSpec, operationId: string, name: string): Parameter | undefined =>
  parametersOf(operationOf(spec, operationId)).find((parameter) => parameter.name === name);

// ---------------------------------------------------------------------------
// The documents of the issue
// ---------------------------------------------------------------------------

const MEDIA = "{ schema: { $ref: '#/components/schemas/When', type: string } }";
/** The document of the issue. `anchor` is the Media Type Object of the body, and `alias` is each second place. */
const issueYaml = (openapi: string, anchor: string, alias: string): string =>
  [
    `openapi: ${openapi}`,
    'info: { title: Repro, version: 1.0.0 }',
    'components:',
    '  schemas:',
    '    When: { format: date-time, description: When to remind. }',
    'paths:',
    '  /notes:',
    '    post:',
    '      operationId: createNote',
    '      requestBody:',
    '        content:',
    `          application/json: ${anchor}`,
    '      parameters:',
    '        - name: q',
    '          in: query',
    '          schema: { type: string }',
    `          example: ${alias}`,
    `          examples: { one: { value: ${alias} } }`,
    '      responses:',
    "        '204': { description: No Content }",
    '',
  ].join('\n');
const reproYaml = (openapi: string): string => issueYaml(openapi, `&note ${MEDIA}`, '*note');
const writtenYaml = (openapi: string): string => issueYaml(openapi, MEDIA, MEDIA);
/** What the script of the issue prints. */
const issueLine = (spec: ApiSpec) => {
  const operation = operationOf(spec, 'createNote');
  const parameter = operation?.queryParams[0];
  return { body: show(operation?.requestBody), example: parameter?.example, examples: parameter?.examples };
};

describe('#872 an `example` that is a YAML alias of the Media Type Object of a body', () => {
  describe('the documents of the issue', () => {
    it('gives `repro.yaml` the IR of `written.yaml` (OAS 3.1.0)', async () => {
      const repro = await parseSpec(await writeFile('repro.yaml', reproYaml('3.1.0')));
      const written = await parseSpec(await writeFile('written.yaml', writtenYaml('3.1.0')));
      // Before: `example` was `{ schema: { type: 'string', allOf: [{ $ref: When }] } }`, and so was the `examples` value.
      expect(issueLine(repro)).toMatchInlineSnapshot(`
        {
          "body": "string(date-time)",
          "example": {
            "schema": {
              "$ref": "#/components/schemas/When",
              "type": "string",
            },
          },
          "examples": [
            {
              "schema": {
                "$ref": "#/components/schemas/When",
                "type": "string",
              },
            },
          ],
        }
      `);
      expect(JSON.stringify(repro)).toBe(JSON.stringify(written));
    });

    it('changes nothing in an OAS 3.0.3 document, where the pass does not run', async () => {
      const repro = await parseSpec(await writeFile('repro.yaml', reproYaml('3.0.3')));
      const written = await parseSpec(await writeFile('written.yaml', writtenYaml('3.0.3')));
      expect(issueLine(repro)).toEqual({
        body: 'unknown',
        example: { schema: asWritten },
        examples: [{ schema: asWritten }],
      });
      expect(JSON.stringify(repro)).toBe(JSON.stringify(written));
    });

    it.each(['3.1.0', '3.0.3'])(
      'gives the same IR where a `transformSpec` hook puts the Media Type Object in the two places, with no alias (OAS %s)',
      async (openapi) => {
        const file = await writeFile('written.yaml', writtenYaml(openapi));
        const written = await parseSpec(file);
        const hooked = await parseSpec(file, {
          transformSpec: (document) => {
            const operation = (document as Doc).paths['/notes'].post;
            const shared = operation.requestBody.content['application/json'];
            operation.parameters[0].example = shared;
            operation.parameters[0].examples.one.value = shared;
            return document;
          },
        });
        expect(issueLine(hooked)).toEqual(issueLine(written));
        expect(JSON.stringify(hooked)).toBe(JSON.stringify(written));
      },
    );
  });

  // ---------------------------------------------------------------------------
  // Each place that holds data, with each object that the walk reads
  // ---------------------------------------------------------------------------

  /**
   * `POST /notes` (`createNote`) holds the schemas that the pass rewrites: a
   * parameter, the request body, a response header and a field of the
   * response. `PUT /things` (`updateThing`), a webhook and a callback hold
   * the places of the tests, and no such schema.
   */
  const document = (openapi = '3.1.0'): Doc => ({
    openapi,
    info: { title: 'Notes', version: '1.0.0' },
    components: {
      schemas: { When: { format: 'date-time', description: 'When to remind.' }, Stamp: sibling() },
      examples: { Sample: { value: 'sample' } },
      parameters: {
        Limit: { name: 'limit', in: 'query', schema: string() },
        Unused: { name: 'unused', in: 'query', schema: string() },
      },
      headers: { Trace: { schema: string() }, Stamp: { schema: sibling() } },
      requestBodies: { Thing: { content: { 'application/json': { schema: object('id') } } } },
      responses: {
        Gone: { description: 'Gone', content: { 'application/json': { schema: object('code') } } },
        // No operation returns this response. The operation pass reads its body to reserve the names of its models.
        Unreturned: { description: 'None', content: { 'application/json': { schema: object('none') } } },
      },
      securitySchemes: {
        oauth: {
          type: 'oauth2',
          flows: { implicit: { authorizationUrl: 'https://example.com/authorize', scopes: {} } },
        },
      },
    },
    security: [{ oauth: [] }],
    paths: {
      '/notes': {
        parameters: [{ name: 'ofNotes', in: 'query', schema: sibling() }],
        post: {
          operationId: 'createNote',
          parameters: [
            { name: 'at', in: 'query', schema: sibling() },
            { name: 'byContent', in: 'query', content: { 'application/json': { schema: sibling() } } },
          ],
          requestBody: { content: { 'application/json': { schema: sibling() } } },
          responses: {
            '200': {
              description: 'OK',
              headers: { 'X-When': { schema: sibling() }, 'X-Stamp': { $ref: '#/components/headers/Stamp' } },
              content: { 'application/json': { schema: { type: 'object', properties: { at: sibling() } } } },
            },
          },
          callbacks: {
            onNote: {
              '{$request.body#/url}': {
                post: {
                  requestBody: { content: { 'application/json': { schema: sibling() } } },
                  responses: { '200': { description: 'OK' } },
                },
              },
            },
          },
        },
      },
      '/things': {
        parameters: [{ name: 'ofPathItem', in: 'query', schema: string() }],
        put: {
          operationId: 'updateThing',
          parameters: [
            { name: 'withSchema', in: 'query', schema: string() },
            { name: 'noSchema', in: 'query' },
            { name: 'viaContent', in: 'query', content: { 'application/json': { schema: string() } } },
            { $ref: '#/components/parameters/Limit' },
            {
              name: 'byRef',
              in: 'query',
              schema: string(),
              examples: { one: { $ref: '#/components/examples/Sample' } },
            },
            { name: 'X-Trace', in: 'header', schema: string() },
            { name: 'session', in: 'cookie', schema: string() },
            // The readers type nothing from the next two parameters.
            { name: 'Authorization', in: 'header', schema: string() },
            { name: 'Idempotency-Key', in: 'header', schema: string() },
          ],
          requestBody: { $ref: '#/components/requestBodies/Thing' },
          responses: {
            '200': {
              description: 'OK',
              headers: {
                'X-Trace': { $ref: '#/components/headers/Trace' },
                'X-Count': { schema: { type: 'integer' } },
              },
              content: {
                'application/json': { schema: object('name') },
                'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
              },
            },
            // The text beside the `$ref` gives the reader a copy of the Response Object.
            '410': { $ref: '#/components/responses/Gone', description: 'Gone for good.' },
            '103': { description: 'Early Hints', content: { 'application/json': { schema: string() } } },
          },
          callbacks: {
            onDone: {
              '{$request.body#/url}': {
                post: {
                  parameters: [{ name: 'ofCallback', in: 'query', schema: string() }],
                  requestBody: { content: { 'application/json': { schema: object('done') } } },
                  responses: { '200': { description: 'OK' } },
                },
              },
            },
          },
        },
      },
    },
    webhooks: {
      thingUpdated: {
        post: {
          operationId: 'thingUpdated',
          parameters: [{ name: 'ofWebhook', in: 'query', schema: string() }],
          requestBody: { content: { 'application/json': { schema: object('thing') } } },
          responses: { '200': { description: 'OK', content: { 'application/json': { schema: string() } } } },
        },
      },
      noteSent: {
        post: {
          operationId: 'noteSent',
          requestBody: { content: { 'application/json': { schema: sibling() } } },
          responses: { '200': { description: 'OK' } },
        },
      },
    },
  });

  const note = (doc: Doc): Doc => doc.paths['/notes'].post;
  const thing = (doc: Doc): Doc => doc.paths['/things'].put;
  const hook = (doc: Doc): Doc => doc.webhooks.thingUpdated.post;
  const callback = (doc: Doc): Doc => thing(doc).callbacks.onDone['{$request.body#/url}'].post;
  const parameter = (doc: Doc, name: string): Doc => thing(doc).parameters.find((entry: Doc) => entry.name === name);
  /** The Example Object `one` of the `examples` map of `holder`. The first call makes it. */
  const one = (holder: Doc): Doc => ((holder.examples ??= {}).one ??= {});

  /** An object that the walk reads, or a part of one: the value that a test puts in a second place. */
  const VALUES: ReadonlyArray<readonly [label: string, of: (doc: Doc) => object]> = [
    ['the Media Type Object of a request body', (doc) => note(doc).requestBody.content['application/json']],
    ['the Media Type Object of a response', (doc) => note(doc).responses['200'].content['application/json']],
    ['a Parameter Object', (doc) => note(doc).parameters[0]],
    ['the Media Type Object that types a parameter', (doc) => note(doc).parameters[1].content['application/json']],
    ['a Parameter Object of a path item', (doc) => doc.paths['/notes'].parameters[0]],
    ['a Header Object', (doc) => note(doc).responses['200'].headers['X-When']],
    ['a header component', (doc) => doc.components.headers.Stamp],
    [
      'the Media Type Object of the body of a callback',
      (doc) => note(doc).callbacks.onNote['{$request.body#/url}'].post.requestBody.content['application/json'],
    ],
    [
      'the Media Type Object of the body of a webhook',
      (doc) => doc.webhooks.noteSent.post.requestBody.content['application/json'],
    ],
    ['the `content` map of a request body', (doc) => note(doc).requestBody.content],
    ['the `headers` map of a response', (doc) => note(doc).responses['200'].headers],
    ['a `parameters` list', (doc) => note(doc).parameters],
    ['a Request Body Object', (doc) => note(doc).requestBody],
    ['a Response Object', (doc) => note(doc).responses['200']],
    ['an Operation Object', (doc) => note(doc)],
    ['a Path Item Object', (doc) => doc.paths['/notes']],
    ['the `components` object', (doc) => doc.components],
    ['the map of the component schemas', (doc) => doc.components.schemas],
    // A control: a schema in a second place was data before too.
    ['the schema of a request body', (doc) => note(doc).requestBody.content['application/json'].schema],
  ];

  interface Place {
    label: string;
    /** The object and the key of the place. */
    at: (doc: Doc) => readonly [holder: Doc, key: string];
    /** What the IR holds for the place, where a reader puts the value of the place in the IR. */
    ir?: (spec: ApiSpec) => unknown;
    /** What `ir` gives for the value `written` of the place. The default is the value. */
    as?: (written: unknown) => unknown;
  }
  const listed = (written: unknown): unknown => [written];
  const example = (label: string, name: string, of: (doc: Doc) => Doc, operationId = 'updateThing'): Place[] => [
    {
      label: `the \`example\` of ${label}`,
      at: (doc) => [of(doc), 'example'],
      ir: (spec) => parameterOf(spec, operationId, name)?.example,
    },
    {
      label: `an \`examples\` value of ${label}`,
      at: (doc) => [one(of(doc)), 'value'],
      ir: (spec) => parameterOf(spec, operationId, name)?.examples,
      as: listed,
    },
  ];
  const extensions = (spec: ApiSpec): unknown => operationOf(spec, 'updateThing')?.extensions;
  /** Each place where an object with fixed fields that the walk reads holds data. */
  const PLACES: Place[] = [
    ...example('a parameter with a schema', 'withSchema', (doc) => parameter(doc, 'withSchema')),
    ...example('a parameter with no schema', 'noSchema', (doc) => parameter(doc, 'noSchema')),
    ...example('a parameter typed by `content`', 'viaContent', (doc) => parameter(doc, 'viaContent')),
    ...example(
      'the Media Type Object that types a parameter',
      'viaContent',
      (doc) => parameter(doc, 'viaContent').content['application/json'],
    ),
    ...example('a parameter component', 'limit', (doc) => doc.components.parameters.Limit),
    ...example('a header parameter', 'X-Trace', (doc) => parameter(doc, 'X-Trace')),
    ...example('a cookie parameter', 'session', (doc) => parameter(doc, 'session')),
    ...example('a parameter of the path item', 'ofPathItem', (doc) => doc.paths['/things'].parameters[0]),
    {
      label: 'the `example` of a parameter of a webhook',
      at: (doc) => [hook(doc).parameters[0], 'example'],
      ir: (spec) => spec.webhooks?.find(({ name }) => name === 'thingUpdated')?.queryParams[0]?.example,
    },
    {
      label: 'the `example` of a parameter of a callback',
      at: (doc) => [callback(doc).parameters[0], 'example'],
      ir: (spec) => operationOf(spec, 'updateThing')?.callbacks?.[0]?.queryParams[0]?.example,
    },
    {
      label: 'the value of a `components.examples` entry that an `examples` map names by `$ref`',
      at: (doc) => [doc.components.examples.Sample, 'value'],
      ir: (spec) => parameterOf(spec, 'updateThing', 'byRef')?.examples,
      as: listed,
    },
    {
      label: 'a key inside the `example` of a parameter',
      at: (doc) => [(parameter(doc, 'withSchema').example ??= { list: [] }), 'inner'],
      ir: (spec) => (parameterOf(spec, 'updateThing', 'withSchema')?.example as Doc | undefined)?.inner,
    },
    {
      label: 'a list inside the `example` of a parameter',
      at: (doc) => [(parameter(doc, 'withSchema').example ??= { list: [] }).list, '0'],
      ir: (spec) => (parameterOf(spec, 'updateThing', 'withSchema')?.example as Doc | undefined)?.list[0],
    },
    // The readers type nothing from these parameters, and the walk reports each entry of the list.
    { label: 'the `example` of an `Authorization` header', at: (doc) => [parameter(doc, 'Authorization'), 'example'] },
    {
      label: 'the `example` of an `Idempotency-Key` header',
      at: (doc) => [parameter(doc, 'Idempotency-Key'), 'example'],
    },
    { label: 'an extension of a parameter', at: (doc) => [parameter(doc, 'withSchema'), 'x-data'] },
    {
      label: 'an extension of an operation',
      at: (doc) => [thing(doc), 'x-data'],
      ir: (spec) => (extensions(spec) as Doc | undefined)?.['x-data'],
    },
    {
      label: 'a list in an extension of an operation',
      at: (doc) => [(thing(doc)['x-list'] ??= []), '0'],
      ir: (spec) => (extensions(spec) as Doc | undefined)?.['x-list'][0],
    },
    { label: 'the `externalDocs` of an operation', at: (doc) => [thing(doc), 'externalDocs'] },
    { label: 'an extension of an operation of a webhook', at: (doc) => [hook(doc), 'x-data'] },
    { label: 'an extension of an operation of a callback', at: (doc) => [callback(doc), 'x-data'] },
    { label: 'an extension of a path item', at: (doc) => [doc.paths['/things'], 'x-data'] },
    { label: 'an extension of the document', at: (doc) => [doc, 'x-data'] },
    { label: 'an extension of `info`', at: (doc) => [doc.info, 'x-data'] },
    { label: 'an extension of the `components` object', at: (doc) => [doc.components, 'x-data'] },
    {
      label: 'the `flows` of a security scheme',
      at: (doc) => [doc.components.securitySchemes.oauth, 'flows'],
      ir: (spec) => (spec.auth?.[0] as Doc | undefined)?.flows,
    },
    {
      label: 'the `example` of the Media Type Object of a request body',
      at: (doc) => [doc.components.requestBodies.Thing.content['application/json'], 'example'],
    },
    {
      label: 'an `examples` value of the Media Type Object of a request body',
      at: (doc) => [one(doc.components.requestBodies.Thing.content['application/json']), 'value'],
    },
    {
      label: 'the `encoding` of the Media Type Object of a request body',
      at: (doc) => [doc.components.requestBodies.Thing.content['application/json'], 'encoding'],
    },
    { label: 'an extension of a request body component', at: (doc) => [doc.components.requestBodies.Thing, 'x-data'] },
    {
      label: 'the `example` of the Media Type Object of a response',
      at: (doc) => [thing(doc).responses['200'].content['application/json'], 'example'],
    },
    { label: 'an extension of a response', at: (doc) => [thing(doc).responses['200'], 'x-data'] },
    { label: 'the `links` of a response', at: (doc) => [thing(doc).responses['200'], 'links'] },
    {
      label: 'an extension of a response component that a `$ref` with a `description` names',
      at: (doc) => [doc.components.responses.Gone, 'x-data'],
    },
    {
      label: 'the `example` of the Media Type Object of a response component',
      at: (doc) => [doc.components.responses.Gone.content['application/json'], 'example'],
    },
    {
      label: 'the `example` of the Media Type Object of a response component that no operation returns',
      at: (doc) => [doc.components.responses.Unreturned.content['application/json'], 'example'],
    },
    {
      label: 'the `example` of a response header',
      at: (doc) => [thing(doc).responses['200'].headers['X-Count'], 'example'],
    },
    { label: 'the `example` of a header component', at: (doc) => [doc.components.headers.Trace, 'example'] },
    {
      label: 'the `example` of the Media Type Object of the body of a webhook',
      at: (doc) => [hook(doc).requestBody.content['application/json'], 'example'],
    },
    // Controls: data of a schema was data before too.
    {
      label: 'the `default` of a schema',
      at: (doc) => [doc.components.requestBodies.Thing.content['application/json'].schema.properties.id, 'default'],
      ir: (spec) =>
        spec.models.flatMap((model) => model.fields).find((field) => field.name === 'id' && 'default' in field)
          ?.default,
    },
    {
      label: 'an extension of a schema',
      at: (doc) => [doc.components.requestBodies.Thing.content['application/json'].schema.properties.id, 'x-data'],
    },
  ];

  /** Whether `value` is `target` or holds it. The documents of this file hold no value that holds itself. */
  const holds = (value: unknown, target: object): boolean =>
    value === target ||
    (typeof value === 'object' && value !== null && Object.values(value).some((entry) => holds(entry, target)));
  /** The places that can hold a value with no cycle: a value that holds the object of the place has no written-out form. */
  const placesFor = (of: (doc: Doc) => object): Place[] =>
    PLACES.filter(({ at }) => {
      const doc = document();
      return !holds(of(doc), at(doc)[0]);
    });

  describe('the pass gives a document that shares an object the text of the same document with each place written out', () => {
    it('covers each place with each value that makes no cycle', () => {
      expect({
        places: PLACES.length,
        ...Object.fromEntries(VALUES.map(([label, of]) => [label, placesFor(of).length])),
      }).toMatchInlineSnapshot(`
        {
          "a Header Object": 49,
          "a Parameter Object": 49,
          "a Parameter Object of a path item": 49,
          "a Path Item Object": 49,
          "a Request Body Object": 49,
          "a Response Object": 49,
          "a \`parameters\` list": 49,
          "a header component": 49,
          "an Operation Object": 49,
          "places": 49,
          "the Media Type Object of a request body": 49,
          "the Media Type Object of a response": 49,
          "the Media Type Object of the body of a callback": 49,
          "the Media Type Object of the body of a webhook": 49,
          "the Media Type Object that types a parameter": 49,
          "the \`components\` object": 34,
          "the \`content\` map of a request body": 49,
          "the \`headers\` map of a response": 49,
          "the map of the component schemas": 49,
          "the schema of a request body": 49,
        }
      `);
    });

    describe.each(VALUES)('%s, as data in a second place', (_label, of) => {
      it.each(placesFor(of))('$label', ({ at }) => {
        const doc = document();
        const [holder, key] = at(doc);
        holder[key] = of(doc);
        const before = unshared(doc);
        const out = rewritten(doc);
        // The pass rewrites the schemas that the readers read, as in the document that shares no object.
        expect(note(out).requestBody.content['application/json'].schema).toEqual(asAllOf);
        expect(out).toEqual(rewritten(before));
        // The place holds the text of the document. Before, it held the `allOf` of each schema that a reader reads.
        const [copy, copyKey] = at(out);
        expect(copy[copyKey]).toEqual(at(unshared(before))[0][key]);
        // Each place that the walk reads in the copy holds the `allOf`: a second run finds no `$ref` to rewrite.
        expect(rewritten(out)).toBe(out);
        expect(doc).toEqual(before);
      });
    });

    it('reads a frozen document that shares an object', () => {
      const freeze = (value: unknown): void => {
        if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
        Object.freeze(value);
        for (const entry of Object.values(value)) freeze(entry);
      };
      const doc = document();
      const media = note(doc).requestBody.content['application/json'];
      parameter(doc, 'withSchema').example = media;
      thing(doc)['x-data'] = [media];
      freeze(doc);
      const out = rewritten(doc);
      expect(out).toEqual(rewritten(unshared(doc)));
      expect(parameter(out, 'withSchema').example).toEqual({ schema: asWritten });
      expect(thing(out)['x-data']).toEqual([{ schema: asWritten }]);
      expect(note(out).requestBody.content['application/json'].schema).toEqual(asAllOf);
    });

    it('keeps one copy for the data places that share an object, and a second copy for the place that a reader reads', () => {
      const doc = document();
      const media = note(doc).requestBody.content['application/json'];
      parameter(doc, 'withSchema').example = media;
      parameter(doc, 'noSchema').example = media;
      thing(doc)['x-data'] = media;
      const out = rewritten(doc);
      const read = note(out).requestBody.content['application/json'];
      const data = parameter(out, 'withSchema').example;
      expect(data).not.toBe(read);
      expect(parameter(out, 'noSchema').example).toBe(data);
      expect(thing(out)['x-data']).toBe(data);
      expect(data).toEqual({ schema: asWritten });
      expect(read).toEqual({ schema: asAllOf });
    });
  });

  // ---------------------------------------------------------------------------
  // The IR
  // ---------------------------------------------------------------------------

  describe('the IR of a document that shares an object is the IR of the same document with each place written out', () => {
    let file: string;
    beforeAll(async () => {
      file = await writeFile('spec.json', JSON.stringify(document()));
    });
    /** The IR of `doc`, which a `transformSpec` hook returns: the loader does not read it, so it shares what the test shares. */
    const parse = (doc: Doc): Promise<ApiSpec> => parseSpec(file, { transformSpec: () => doc as OpenApiDocument });

    /** The values that a reader can find in the IR: an object with a schema that the pass rewrites. */
    const READ_VALUES = VALUES.filter(([label]) =>
      ['the Media Type Object of a request body', 'a Parameter Object', 'a Header Object'].includes(label),
    );
    describe.each(READ_VALUES)('%s, as data in a second place', (_label, of) => {
      it.each(placesFor(of))('$label', async ({ at, ir, as = (written: unknown) => written }) => {
        const doc = document();
        const [holder, key] = at(doc);
        holder[key] = of(doc);
        const written = unshared(doc);
        const shared = await parse(doc);
        const apart = await parse(written);
        expect(JSON.stringify(shared)).toBe(JSON.stringify(apart));
        // The body of `createNote` is read with the `allOf`, and no text of the rewrite is in the IR.
        expect(show(operationOf(shared, 'createNote')?.requestBody)).toBe('string(date-time)');
        expect(JSON.stringify(shared)).not.toContain('allOf');
        // The reader puts the value of the place in the IR as the document writes it.
        if (ir) expect(ir(shared)).toEqual(as(at(written)[0][key]));
      });
    });

    it('gives each place that a reader reads into the IR', () => {
      // The count of the places for which the test above compares the value in the IR too.
      expect(PLACES.filter(({ ir }) => ir !== undefined).map(({ label }) => label)).toMatchInlineSnapshot(`
        [
          "the \`example\` of a parameter with a schema",
          "an \`examples\` value of a parameter with a schema",
          "the \`example\` of a parameter with no schema",
          "an \`examples\` value of a parameter with no schema",
          "the \`example\` of a parameter typed by \`content\`",
          "an \`examples\` value of a parameter typed by \`content\`",
          "the \`example\` of the Media Type Object that types a parameter",
          "an \`examples\` value of the Media Type Object that types a parameter",
          "the \`example\` of a parameter component",
          "an \`examples\` value of a parameter component",
          "the \`example\` of a header parameter",
          "an \`examples\` value of a header parameter",
          "the \`example\` of a cookie parameter",
          "an \`examples\` value of a cookie parameter",
          "the \`example\` of a parameter of the path item",
          "an \`examples\` value of a parameter of the path item",
          "the \`example\` of a parameter of a webhook",
          "the \`example\` of a parameter of a callback",
          "the value of a \`components.examples\` entry that an \`examples\` map names by \`$ref\`",
          "a key inside the \`example\` of a parameter",
          "a list inside the \`example\` of a parameter",
          "an extension of an operation",
          "a list in an extension of an operation",
          "the \`flows\` of a security scheme",
          "the \`default\` of a schema",
        ]
      `);
    });
  });

  // ---------------------------------------------------------------------------
  // A name in a map is no fixed field
  // ---------------------------------------------------------------------------

  describe('a key of a map is a name, also when it is the name of a fixed field', () => {
    /** `createNote` with headers, a parameter component, a media type and a webhook that have such names. */
    const named = (): Doc => {
      const doc = document();
      note(doc).responses['200'].headers = {
        example: { schema: sibling() },
        examples: { schema: sibling() },
        'x-when': { schema: sibling() },
      };
      doc.components.parameters.example = { name: 'example', in: 'query', schema: sibling() };
      note(doc).parameters.push({ $ref: '#/components/parameters/example' });
      note(doc).requestBody.content.example = { schema: sibling() };
      doc.webhooks['x-hook'] = {
        post: {
          requestBody: { content: { 'application/json': { schema: object('at') } } },
          parameters: [{ name: 'examples', in: 'query', schema: sibling() }],
          responses: { '200': { description: 'OK' } },
        },
      };
      return doc;
    };

    it('rewrites the schema of a header, a parameter component, a media type and a webhook parameter that have such names', () => {
      const out = rewritten(named());
      const { headers } = note(out).responses['200'];
      expect(headers.example.schema).toEqual(asAllOf);
      expect(headers.examples.schema).toEqual(asAllOf);
      expect(headers['x-when'].schema).toEqual(asAllOf);
      expect(out.components.parameters.example.schema).toEqual(asAllOf);
      expect(note(out).requestBody.content.example.schema).toEqual(asAllOf);
      expect(out.webhooks['x-hook'].post.parameters[0].schema).toEqual(asAllOf);
      expect(rewritten(out)).toBe(out);
    });

    it('types the headers and the parameter from the schema that the pass rewrites', async () => {
      const file = await writeFile('spec.json', JSON.stringify(named()));
      const spec = await parseSpec(file);
      const operation = operationOf(spec, 'createNote');
      expect((operation?.responseHeaders ?? []).map(({ name, type }) => `${name}: ${show(type)}`)).toEqual([
        'example: string(date-time)',
        'examples: string(date-time)',
        'x-when: string(date-time)',
      ]);
      expect(show(parameterOf(spec, 'createNote', 'example')?.type)).toBe('string(date-time)');
      const received = spec.webhooks?.find(({ name }) => name === 'x-hook');
      expect(show(received?.queryParams[0]?.type)).toBe('string(date-time)');
    });
  });

  // ---------------------------------------------------------------------------
  // What the walk reports
  // ---------------------------------------------------------------------------

  describe('`readSchemaSites` reports each object with fixed fields that it reads', () => {
    /** The JSON Pointer of each object of `doc`. */
    const pointers = (doc: Doc): Map<object, string> => {
      const found = new Map<object, string>();
      const visit = (value: unknown, pointer: string): void => {
        if (typeof value !== 'object' || value === null || found.has(value)) return;
        found.set(value, pointer);
        for (const [key, entry] of Object.entries(value)) visit(entry, `${pointer}/${key.replaceAll('/', '~1')}`);
      };
      visit(doc, '#');
      return found;
    };
    const reportsOf = (doc: Doc): string[] => {
      const where = pointers(doc);
      const reports = new Map<string, Set<string>>();
      readSchemaSites(
        doc,
        () => {},
        (reported, keys) => {
          // Each reported object is an object of the document, and no copy of one.
          const pointer = where.get(reported);
          expect(pointer, JSON.stringify(reported)).toBeDefined();
          const known = reports.get(pointer!) ?? new Set<string>();
          for (const key of keys) known.add(key);
          reports.set(pointer!, known);
        },
      );
      return [...reports].map(([pointer, keys]) => `${pointer}: ${[...keys].join(', ')}`).sort();
    };

    it('gives the document, the `components` object, each Path Item, Operation, Request Body, Response, Parameter, Header and Media Type Object, and no map or list', () => {
      expect(reportsOf(document())).toMatchInlineSnapshot(`
        [
          "#/components/headers/Stamp: schema, content",
          "#/components/headers/Trace: schema, content",
          "#/components/parameters/Limit: schema, content",
          "#/components/requestBodies/Thing/content/application~1json: schema",
          "#/components/requestBodies/Thing: content",
          "#/components/responses/Gone/content/application~1json: schema",
          "#/components/responses/Gone: content, headers",
          "#/components: schemas, pathItems, parameters, requestBodies, headers, callbacks, responses",
          "#/paths/~1notes/parameters/0: schema, content",
          "#/paths/~1notes/post/callbacks/onNote/{$request.body#~1url}/post/requestBody/content/application~1json: schema",
          "#/paths/~1notes/post/callbacks/onNote/{$request.body#~1url}/post/requestBody: content",
          "#/paths/~1notes/post/callbacks/onNote/{$request.body#~1url}/post: parameters, requestBody, callbacks, responses",
          "#/paths/~1notes/post/callbacks/onNote/{$request.body#~1url}: parameters, get, post, put, patch, delete, head, options, trace",
          "#/paths/~1notes/post/parameters/0: schema, content",
          "#/paths/~1notes/post/parameters/1/content/application~1json: schema",
          "#/paths/~1notes/post/parameters/1: schema, content",
          "#/paths/~1notes/post/requestBody/content/application~1json: schema",
          "#/paths/~1notes/post/requestBody: content",
          "#/paths/~1notes/post/responses/200/content/application~1json: schema",
          "#/paths/~1notes/post/responses/200/headers/X-When: schema, content",
          "#/paths/~1notes/post/responses/200: content, headers",
          "#/paths/~1notes/post: parameters, requestBody, callbacks, responses",
          "#/paths/~1notes: parameters, get, post, put, patch, delete, head, options, trace",
          "#/paths/~1things/parameters/0: schema, content",
          "#/paths/~1things/put/callbacks/onDone/{$request.body#~1url}/post/parameters/0: schema, content",
          "#/paths/~1things/put/callbacks/onDone/{$request.body#~1url}/post/requestBody/content/application~1json: schema",
          "#/paths/~1things/put/callbacks/onDone/{$request.body#~1url}/post/requestBody: content",
          "#/paths/~1things/put/callbacks/onDone/{$request.body#~1url}/post: parameters, requestBody, callbacks, responses",
          "#/paths/~1things/put/callbacks/onDone/{$request.body#~1url}: parameters, get, post, put, patch, delete, head, options, trace",
          "#/paths/~1things/put/parameters/0: schema, content",
          "#/paths/~1things/put/parameters/1: schema, content",
          "#/paths/~1things/put/parameters/2/content/application~1json: schema",
          "#/paths/~1things/put/parameters/2: schema, content",
          "#/paths/~1things/put/parameters/4: schema, content",
          "#/paths/~1things/put/parameters/5: schema, content",
          "#/paths/~1things/put/parameters/6: schema, content",
          "#/paths/~1things/put/parameters/7: schema, content",
          "#/paths/~1things/put/parameters/8: schema, content",
          "#/paths/~1things/put/responses/200/content/application~1json: schema",
          "#/paths/~1things/put/responses/200/headers/X-Count: schema, content",
          "#/paths/~1things/put/responses/200: content, headers",
          "#/paths/~1things/put: parameters, requestBody, callbacks, responses",
          "#/paths/~1things: parameters, get, post, put, patch, delete, head, options, trace",
          "#/webhooks/noteSent/post/requestBody/content/application~1json: schema",
          "#/webhooks/noteSent/post/requestBody: content",
          "#/webhooks/noteSent/post: parameters, requestBody, callbacks, responses",
          "#/webhooks/noteSent: parameters, get, post, put, patch, delete, head, options, trace",
          "#/webhooks/thingUpdated/post/parameters/0: schema, content",
          "#/webhooks/thingUpdated/post/requestBody/content/application~1json: schema",
          "#/webhooks/thingUpdated/post/requestBody: content",
          "#/webhooks/thingUpdated/post: parameters, requestBody, callbacks, responses",
          "#/webhooks/thingUpdated: parameters, get, post, put, patch, delete, head, options, trace",
          "#: paths, webhooks, components",
        ]
      `);
    });

    it('gives the Response Object of the document where a `description` stands beside the `$ref`', () => {
      const doc = document();
      const reported = new Set<object>();
      readSchemaSites(
        doc,
        () => {},
        (object) => reported.add(object),
      );
      expect(reported.has(doc.components.responses.Gone)).toBe(true);
      expect(reported.has(thing(doc).responses['410'])).toBe(false);
    });

    it('gives the same schemas, directions and holders with and without the report', () => {
      const visits = (report: boolean): unknown[] => {
        const doc = document();
        const where = pointers(doc);
        const seen: unknown[] = [];
        readSchemaSites(
          doc,
          (schema, direction, holder) => seen.push([where.get(schema), direction, where.get(holder)]),
          report ? () => {} : undefined,
        );
        return seen;
      };
      expect(visits(true)).toEqual(visits(false));
      expect(visits(true).length).toBeGreaterThan(10);
    });

    it('keeps the keys of each kind for one object that the walk reads as two kinds of object', () => {
      // `shared` is the response of `getA`, and then the request body of `postB`. The walk reads a response
      // through `content` and `headers`, and a request body through `content` only.
      const header = { schema: sibling() };
      const shared = {
        description: 'OK',
        content: { 'application/json': { schema: string() } },
        headers: { 'X-When': header },
      };
      const doc: Doc = {
        openapi: '3.1.0',
        info: { title: 'Notes', version: '1.0.0' },
        components: { schemas: { When: { format: 'date-time' } } },
        paths: {
          '/a': { get: { operationId: 'getA', responses: { '200': shared }, 'x-data': header } },
          '/b': {
            post: { operationId: 'postB', requestBody: shared, responses: { '204': { description: 'No Content' } } },
          },
        },
      };
      const reported: string[][] = [];
      readSchemaSites(
        doc,
        () => {},
        (object, keys) => {
          if (object === shared) reported.push([...keys]);
        },
      );
      expect(reported).toEqual([['content', 'headers'], ['content']]);
      const out = rewritten(doc);
      // The header of the response holds the `allOf`, and the extension holds the header as written. With the keys
      // of the last report only, `headers` was data, and the two places shared the copy that the walk rewrites.
      expect(out.paths['/a'].get.responses['200'].headers['X-When'].schema).toEqual(asAllOf);
      expect(out.paths['/a'].get['x-data']).toEqual({ schema: asWritten });
      expect(rewritten(out)).toBe(out);
    });
  });

  // ---------------------------------------------------------------------------
  // What stays shared
  // ---------------------------------------------------------------------------

  describe('a place that the walk steps over, or a place of an object that the walk does not read', () => {
    // The copy knows a place by its object and its key, and not by the path to the object. A map that the walk
    // reads holds each entry outside the schemas, also an entry that the walk steps over. `docs/architecture/ir-types.md`
    // states the case.
    const STEPPED_OVER: Place[] = [
      { label: 'an `x-` key of `paths`', at: (doc) => [doc.paths, 'x-data'] },
      {
        label: 'the `example` of the Media Type Object of a `103` response',
        at: (doc) => [thing(doc).responses['103'].content['application/json'], 'example'],
      },
      {
        label: 'the `example` of a component that nothing references',
        at: (doc) => [doc.components.parameters.Unused, 'example'],
      },
      {
        label: 'the `example` of a media type that the reader types with no schema',
        at: (doc) => [thing(doc).responses['200'].content['application/octet-stream'], 'example'],
      },
      {
        label: 'the `example` of the Media Type Object of the response of a webhook',
        at: (doc) => [hook(doc).responses['200'].content['application/json'], 'example'],
      },
      { label: 'an `x-` key of a Callback Object', at: (doc) => [thing(doc).callbacks.onDone, 'x-data'] },
    ];
    let file: string;
    beforeAll(async () => {
      file = await writeFile('spec.json', JSON.stringify(document()));
    });

    it.each(STEPPED_OVER)('$label: no reader puts the value in the IR', async ({ at }) => {
      const doc = document();
      const [holder, key] = at(doc);
      holder[key] = note(doc).requestBody.content['application/json'];
      const written = unshared(doc);
      const shared = await parseSpec(file, { transformSpec: () => doc as OpenApiDocument });
      const apart = await parseSpec(file, { transformSpec: () => written as OpenApiDocument });
      expect(JSON.stringify(shared)).toBe(JSON.stringify(apart));
      expect(JSON.stringify(shared)).not.toContain('allOf');
      expect(show(operationOf(shared, 'createNote')?.requestBody)).toBe('string(date-time)');
    });

    it.each(STEPPED_OVER)('$label: the copy holds the rewritten schema of the body there', ({ at }) => {
      const doc = document();
      const [holder, key] = at(doc);
      holder[key] = note(doc).requestBody.content['application/json'];
      const before = unshared(doc);
      const out = rewritten(doc);
      const [copy, copyKey] = at(out);
      // The place and the body share one copy. With a copy that knows the path, the place holds `asWritten`.
      expect(copy[copyKey]).toBe(note(out).requestBody.content['application/json']);
      expect(copy[copyKey]).toEqual({ schema: asAllOf });
      expect(rewritten(out)).toBe(out);
      expect(doc).toEqual(before);
    });
  });

  // ---------------------------------------------------------------------------
  // The second pass makes the same copy
  // ---------------------------------------------------------------------------

  describe('the pass that gives an array its `items` makes the same copy (`arraysWithItems`, #866)', () => {
    // That pass writes `items: {}` on a copy of the document, in each OAS version. It makes the copy as
    // `refSiblingsAsAllOf` does (`copyOfDocument`), so the same places hold data.
    const bare = { type: 'array' };
    /** `createNote` sends an array without `items`, and its Media Type Object stands in two data places too. */
    const shared = (openapi: string): Doc => {
      const doc = document(openapi);
      const media = note(doc).requestBody.content['application/json'];
      media.schema = { ...bare };
      parameter(doc, 'withSchema').example = media;
      thing(doc)['x-data'] = [media];
      return doc;
    };

    it.each(['3.1.0', '3.0.3'])(
      'keeps the `example` of a parameter and an extension of an operation as written (OAS %s)',
      (openapi) => {
        const doc = shared(openapi);
        const before = unshared(doc);
        const out = arraysWithItems(doc);
        expect(note(out).requestBody.content['application/json'].schema).toEqual({ type: 'array', items: {} });
        // Before, each of the two places held `{ schema: { type: 'array', items: {} } }`.
        expect(parameter(out, 'withSchema').example).toEqual({ schema: bare });
        expect(thing(out)['x-data']).toEqual([{ schema: bare }]);
        expect(out).toEqual(arraysWithItems(before));
        expect(arraysWithItems(out)).toBe(out);
        expect(doc).toEqual(before);
      },
    );

    it.each(['3.1.0', '3.0.3'])(
      'gives the IR of the same document with each place written out (OAS %s)',
      async (openapi) => {
        const file = await writeFile('spec.json', JSON.stringify(document(openapi)));
        const doc = shared(openapi);
        const written = unshared(doc);
        const together = await parseSpec(file, { transformSpec: () => doc as OpenApiDocument });
        const apart = await parseSpec(file, { transformSpec: () => written as OpenApiDocument });
        expect(JSON.stringify(together)).toBe(JSON.stringify(apart));
        expect(parameterOf(together, 'updateThing', 'withSchema')?.example).toEqual({ schema: bare });
        expect(operationOf(together, 'updateThing')?.extensions).toEqual({ 'x-data': [{ schema: bare }] });
      },
    );
  });
});
