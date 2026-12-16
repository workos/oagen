import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AliasForms, loadAndBundleSpec, MAX_ALIAS_COPY_SIZE } from '../../src/parser/refs.js';
import { parseSpec } from '../../src/parser/parse.js';
import { SpecParseError } from '../../src/errors.js';
import type { ApiSpec } from '../../src/ir/types.js';

describe('loadAndBundleSpec', () => {
  it('throws when file does not exist', async () => {
    await expect(loadAndBundleSpec('/nonexistent/spec.yml')).rejects.toThrow();
  });

  it('throws for invalid YAML content', async () => {
    // Create a temp file with invalid content
    const { writeFileSync, mkdirSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const os = await import('node:os');

    const tmpDir = join(os.tmpdir(), `oagen-refs-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    const specPath = join(tmpDir, 'bad.yml');
    writeFileSync(specPath, ': : : invalid yaml [[[');

    try {
      await expect(loadAndBundleSpec(specPath)).rejects.toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

/**
 * Follow-up of #803. The YAML parser gives one object for an anchor and for
 * each alias of it, and the bundler writes into the objects that it reads.
 * It copies the target of a `$ref` over a `$ref` that is the value of a key
 * of an `x-` value, and it leaves the `$ref` of a schema as written. So
 * `a: &s { $ref: Owner }` beside `b: { x-note: { inner: *s } }` gave the
 * property `a` an inline copy of `Owner`, where the same document with the
 * two values written out gives the reference.
 *
 * Until #865, the bundler did the same for a `$ref` that is the value of an
 * `example`. It does not read an `example` now, so an `example` stays as
 * written. Each test that used an `example` as the place where the bundler
 * writes has a twin with a key of an `x-` value.
 */
describe('loadAndBundleSpec: a YAML alias', () => {
  const VERSIONS = ['3.1.0', '3.0.3'] as const;
  type Version = (typeof VERSIONS)[number];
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

  /** Write `text` as the document, with each of `files` beside it. */
  async function write(text: string, files: Record<string, string> = {}, name = 'spec.yaml'): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-refs-alias-'));
    dirs.push(dir);
    for (const [file, body] of Object.entries(files)) await fs.writeFile(path.join(dir, file), body);
    const file = path.join(dir, name);
    await fs.writeFile(file, text);
    return file;
  }
  const bundled = async (text: string, files?: Record<string, string>): Promise<Doc> =>
    (await loadAndBundleSpec(await write(text, files))).parsed;
  const parsed = async (text: string, files?: Record<string, string>): Promise<ApiSpec> =>
    parseSpec(await write(text, files));
  /** The error of `run`, which must stop. */
  const errorOf = async (run: () => Promise<unknown>): Promise<Error> => {
    const error = await run().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  };

  const SIBLING = "{ $ref: '#/components/schemas/When', type: string }";
  const OWNER = "{ $ref: '#/components/schemas/Owner' }";
  const SHAPE = "{ $ref: './shapes.yaml#/Thing' }";
  const SHAPES = { 'shapes.yaml': 'Thing:\n  type: object\n  properties:\n    size: { type: integer }\n' };
  /** `Owner` and `Thing` as the bundler copies them into the place of a `$ref`. */
  const ownerCopy = { type: 'object', properties: { name: { type: 'string' } } };
  const thingCopy = { type: 'object', properties: { size: { type: 'integer' } } };

  const header = (openapi: Version): string => `openapi: ${openapi}\ninfo: { title: Notes, version: 1.0.0 }\n`;
  const LIST_NOTES = [
    'paths:',
    '  /notes:',
    '    get:',
    '      operationId: listNotes',
    '      responses:',
    "        '200':",
    '          description: OK',
    '          content:',
    "            application/json: { schema: { $ref: '#/components/schemas/Note' } }",
    '',
  ].join('\n');
  /** The components `When`, `Owner` and `Note`. `properties` is the text of each property of `Note`, in order. */
  const components = (properties: Record<string, string>, more = ''): string =>
    [
      'components:',
      '  schemas:',
      '    When: { description: When to remind., format: date-time }',
      '    Owner: { type: object, properties: { name: { type: string } } }',
      '    Note:',
      '      type: object',
      '      properties:',
      ...Object.entries(properties).map(([name, text]) => `        ${name}: ${text}`),
      more,
    ].join('\n');
  /** A document whose `Note` has the given properties, and nothing else that an alias can reach. */
  const noteDocument = (openapi: Version, properties: Record<string, string>, more = ''): string =>
    `${header(openapi)}${LIST_NOTES}${components(properties, more)}`;
  const noteOf = (doc: Doc): Doc => doc.components.schemas.Note;
  const fieldType = (spec: ApiSpec, name: string): unknown =>
    spec.models.find((model) => model.name === 'Note')?.fields.find((field) => field.name === name)?.type;
  const modelNames = (spec: ApiSpec): string[] => spec.models.map((model) => model.name);

  /**
   * A place that holds data: the document, given the text of the property
   * schema `a` and the text of the value at the place, and where the value
   * stands in the bundled document. `a` is first in the text, so an anchor
   * on `a` is before the alias.
   */
  interface Place {
    document: (openapi: Version, a: string, held: string) => string;
    at: (doc: Doc) => unknown;
  }
  const inSchema = (b: (held: string) => string, at: (b: Doc) => unknown): Place => ({
    document: (openapi, a, held) => noteDocument(openapi, { a, b: b(held) }),
    at: (doc) => at(noteOf(doc).properties.b),
  });
  const inOperation = (operation: (held: string) => string[], at: (get: Doc) => unknown): Place => ({
    document: (openapi, a, held) =>
      [
        `${header(openapi)}${components({ a })}`,
        'paths:',
        '  /notes:',
        '    get:',
        '      operationId: listNotes',
        ...operation(held).map((line) => `      ${line}`),
        '',
      ].join('\n'),
    at: (doc) => at(doc.paths['/notes'].get),
  });
  const OK_RESPONSE = [
    'responses:',
    "  '200':",
    '    description: OK',
    '    content:',
    "      application/json: { schema: { $ref: '#/components/schemas/Note' } }",
  ];
  const mediaType = (rest: string): string[] => [
    'responses:',
    "  '200':",
    '    description: OK',
    '    content:',
    `      application/json: { schema: { $ref: '#/components/schemas/Note' }, ${rest} }`,
  ];
  const PLACES: Array<[string, Place]> = [
    [
      '`example` of a schema',
      inSchema(
        (held) => `{ type: object, example: ${held} }`,
        (b) => b.example,
      ),
    ],
    [
      '`examples` of a schema',
      inSchema(
        (held) => `{ type: object, examples: [${held}] }`,
        (b) => b.examples[0],
      ),
    ],
    [
      '`default` of a schema',
      inSchema(
        (held) => `{ type: object, default: ${held} }`,
        (b) => b.default,
      ),
    ],
    [
      '`const` of a schema',
      inSchema(
        (held) => `{ const: ${held} }`,
        (b) => b.const,
      ),
    ],
    [
      '`enum` of a schema',
      inSchema(
        (held) => `{ enum: [${held}] }`,
        (b) => b.enum[0],
      ),
    ],
    [
      '`x-` value of a schema',
      inSchema(
        (held) => `{ type: object, x-note: ${held} }`,
        (b) => b['x-note'],
      ),
    ],
    [
      'key of an `x-` value of a schema',
      inSchema(
        (held) => `{ type: object, x-note: { inner: ${held} } }`,
        (b) => b['x-note'].inner,
      ),
    ],
    [
      '`example` of a parameter',
      inOperation(
        (held) => [
          'parameters:',
          `  - { name: q, in: query, schema: { type: object }, example: ${held} }`,
          ...OK_RESPONSE,
        ],
        (get) => get.parameters[0].example,
      ),
    ],
    [
      '`examples.*.value` of a parameter',
      inOperation(
        (held) => [
          'parameters:',
          `  - { name: q, in: query, schema: { type: object }, examples: { one: { value: ${held} } } }`,
          ...OK_RESPONSE,
        ],
        (get) => get.parameters[0].examples.one.value,
      ),
    ],
    [
      '`example` of a media type',
      inOperation(
        (held) => mediaType(`example: ${held}`),
        (get) => get.responses['200'].content['application/json'].example,
      ),
    ],
    [
      '`examples.*.value` of a media type',
      inOperation(
        (held) => mediaType(`examples: { one: { value: ${held} } }`),
        (get) => get.responses['200'].content['application/json'].examples.one.value,
      ),
    ],
    // The bundler does not read an `example` since #865. A key of an `x-` value is the place of a parameter and
    // of a media type where it still writes.
    [
      'key of an `x-` value of a parameter',
      inOperation(
        (held) => [
          'parameters:',
          `  - { name: q, in: query, schema: { type: object }, x-note: { inner: ${held} } }`,
          ...OK_RESPONSE,
        ],
        (get) => get.parameters[0]['x-note'].inner,
      ),
    ],
    [
      'key of an `x-` value of a media type',
      inOperation(
        (held) => mediaType(`x-note: { inner: ${held} }`),
        (get) => get.responses['200'].content['application/json']['x-note'].inner,
      ),
    ],
  ];

  /**
   * Greptile on #871. One value stands in a place where the bundler writes it one way, and its aliases stand in
   * places where the bundler writes them another way. The aliases are equal to each other and differ from the
   * anchor. They were one object before the write-out, and the parser tells an Operation Object by identity.
   */
  interface Group {
    name: string;
    /** The OAS versions that have the places. */
    versions: readonly Version[];
    value: string;
    /** The document, given the text at the place of the anchor and the text at each later place. */
    document: (openapi: Version, anchor: string, later: string) => string;
    anchor: (doc: Doc) => unknown;
    later: (doc: Doc) => unknown[];
    /** The models, with one name for the body of the one Operation. */
    models: string[];
  }
  const BODY_REF_OPERATION =
    "{ operationId: createPet, requestBody: { $ref: '#/components/requestBodies/NewPet' }, responses: { '201': { description: Created } } }";
  const externalOperation = (operationId: string): string =>
    `{ operationId: ${operationId}, requestBody: { content: { application/json: { schema: { type: object, properties: { thing: ${SHAPE} } } } } }, responses: { '201': { description: Created } } }`;
  /** The request body `NewPet` and the schema `Owner`. `example` is the text of an `example` of `Owner`. */
  const petComponents = (example?: string): string =>
    [
      'components:',
      '  requestBodies:',
      '    NewPet:',
      '      content:',
      '        application/json:',
      '          schema: { type: object, properties: { name: { type: string } } }',
      '  schemas:',
      `    Owner: { type: object, properties: { name: { type: string } }${example === undefined ? '' : `, example: ${example}`} }`,
      '',
    ].join('\n');
  const twoPaths = (doc: Doc): unknown[] => [doc.paths['/pets'].post, doc.paths['/animals'].post];
  const GROUPS: Group[] = [
    {
      name: 'an Operation that is an `x-` value, and its aliases under two paths',
      versions: VERSIONS,
      // The bundler copies the request body into the `x-` value, and it keeps the `$ref` under each path.
      value: BODY_REF_OPERATION,
      document: (openapi, anchor, later) =>
        `${header(openapi)}x-create: ${anchor}\npaths:\n  /pets: { post: ${later} }\n  /animals: { post: ${later} }\n${petComponents()}`,
      anchor: (doc) => doc['x-create'],
      later: twoPaths,
      models: ['Owner', 'CreatePetRequest'],
    },
    {
      name: 'an Operation that is an `x-` value, and its aliases under three paths',
      versions: VERSIONS,
      value: BODY_REF_OPERATION,
      document: (openapi, anchor, later) =>
        `${header(openapi)}x-create: ${anchor}\npaths:\n  /pets: { post: ${later} }\n  /animals: { post: ${later} }\n  /birds: { post: ${later} }\n${petComponents()}`,
      anchor: (doc) => doc['x-create'],
      later: (doc) => [...twoPaths(doc), doc.paths['/birds'].post],
      models: ['Owner', 'CreatePetRequest'],
    },
    {
      name: 'an Operation in a key of an `x-` value, and its aliases under two paths',
      versions: VERSIONS,
      // The bundler writes the component name of the external `$ref` under each path, and not in the `x-` value.
      value: externalOperation('createPet'),
      document: (openapi, anchor, later) =>
        `${header(openapi)}x-operations: { create: ${anchor} }\npaths:\n  /pets: { post: ${later} }\n  /animals: { post: ${later} }\n${petComponents()}`,
      anchor: (doc) => doc['x-operations'].create,
      later: twoPaths,
      models: ['Owner', 'Thing', 'CreatePetRequest'],
    },
    {
      name: 'an Operation in an `example`, and its aliases under two paths',
      versions: VERSIONS,
      value: externalOperation('createPet'),
      document: (openapi, anchor, later) =>
        `${header(openapi)}${petComponents(anchor)}paths:\n  /pets: { post: ${later} }\n  /animals: { post: ${later} }\n`,
      anchor: (doc) => doc.components.schemas.Owner.example,
      later: twoPaths,
      models: ['Owner', 'Thing', 'CreatePetRequest'],
    },
    {
      name: 'a Path Item in a key of an `x-` value, and its aliases under two paths',
      versions: VERSIONS,
      value: `{ post: ${externalOperation('createPet')} }`,
      document: (openapi, anchor, later) =>
        `${header(openapi)}x-items: { pets: ${anchor} }\npaths:\n  /pets: ${later}\n  /animals: ${later}\n${petComponents()}`,
      anchor: (doc) => doc['x-items'].pets,
      later: (doc) => [doc.paths['/pets'], doc.paths['/animals']],
      models: ['Owner', 'Thing', 'CreatePetRequest'],
    },
    {
      name: 'a Path Item in a key of an `x-` value, and its aliases under two `webhooks` keys',
      versions: ['3.1.0'],
      value: `{ post: ${externalOperation('onPet')} }`,
      document: (openapi, anchor, later) =>
        `${header(openapi)}x-items: { pets: ${anchor} }\npaths: {}\nwebhooks:\n  petAdopted: ${later}\n  petReturned: ${later}\n${petComponents()}`,
      anchor: (doc) => doc['x-items'].pets,
      later: (doc) => [doc.webhooks.petAdopted, doc.webhooks.petReturned],
      models: ['Owner', 'Thing', 'OnPetPayload'],
    },
    {
      name: 'a Path Item in a key of an `x-` value, and its aliases as a webhook and as a callback',
      versions: ['3.1.0'],
      value: `{ post: ${externalOperation('onPetAdopted')} }`,
      document: (openapi, anchor, later) =>
        [
          `${header(openapi)}x-items: { pets: ${anchor} }`,
          'webhooks:',
          `  petAdopted: ${later}`,
          'paths:',
          '  /pets:',
          '    post:',
          '      operationId: createPet',
          "      responses: { '201': { description: Created } }",
          '      callbacks:',
          '        petAdopted:',
          `          '{$request.body#/callbackUrl}': ${later}`,
          petComponents(),
        ].join('\n'),
      anchor: (doc) => doc['x-items'].pets,
      later: (doc) => [
        doc.webhooks.petAdopted,
        doc.paths['/pets'].post.callbacks.petAdopted['{$request.body#/callbackUrl}'],
      ],
      models: ['Owner', 'Thing', 'OnPetAdoptedPayload'],
    },
  ];

  describe.each(VERSIONS)('OAS %s', (openapi) => {
    it.each(PLACES)(
      'reads a property schema and the %s that is an alias of it as the written-out document reads them',
      async (_name, place) => {
        for (const [text, asWritten] of [
          [SIBLING, { $ref: '#/components/schemas/When', type: 'string' }],
          [OWNER, { $ref: '#/components/schemas/Owner' }],
        ] as const) {
          const aliased = place.document(openapi, `&s ${text}`, '*s');
          const written = place.document(openapi, text, text);
          const doc = await bundled(aliased);
          const writtenDoc = await bundled(written);
          expect(noteOf(doc).properties.a, text).toEqual(asWritten);
          expect(place.at(doc), text).toEqual(place.at(writtenDoc));
          expect(doc, text).toEqual(writtenDoc);
          expect(await parsed(aliased), text).toEqual(await parsed(written));
        }
      },
    );

    it('keeps the `$ref` of a property schema when an `example` is an alias of the schema', async () => {
      const text = noteDocument(openapi, { a: `&s ${OWNER}`, b: '{ type: object, example: *s }' });
      // The bundler does not read an `example` (#865). Before, it copied `Owner` into the `example`.
      const properties = noteOf(await bundled(text)).properties;
      expect(properties).toEqual({
        a: { $ref: '#/components/schemas/Owner' },
        b: { type: 'object', example: { $ref: '#/components/schemas/Owner' } },
      });
      // The bundler wrote in no place, so the alias is the one value of its anchor again.
      expect(properties.b.example).toBe(properties.a);
      const spec = await parsed(text);
      // Before the change, `a` was a model `NoteA` with the fields of `Owner`.
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Owner' });
      expect(modelNames(spec)).toEqual(['Owner', 'Note']);
    });

    it('keeps the `$ref` of a property schema when a key of an `x-` value is an alias of the schema', async () => {
      const text = noteDocument(openapi, { a: `&s ${OWNER}`, b: '{ type: object, x-note: { inner: *s } }' });
      // The bundler copies `Owner` into the key of the `x-` value, as it does there with no alias.
      expect(noteOf(await bundled(text)).properties).toEqual({
        a: { $ref: '#/components/schemas/Owner' },
        b: { type: 'object', 'x-note': { inner: ownerCopy } },
      });
      const spec = await parsed(text);
      // Without a value of its own for each place, `a` is a model `NoteA` with the fields of `Owner`.
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Owner' });
      expect(modelNames(spec)).toEqual(['Owner', 'Note']);
    });

    it('gives the same result when the anchor is on the `example` and the alias is the schema', async () => {
      const text = noteDocument(openapi, { b: `{ type: object, example: &s ${OWNER} }`, a: '*s' });
      expect(noteOf(await bundled(text)).properties).toEqual({
        b: { type: 'object', example: { $ref: '#/components/schemas/Owner' } },
        a: { $ref: '#/components/schemas/Owner' },
      });
      const spec = await parsed(text);
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Owner' });
      expect(modelNames(spec)).toEqual(['Owner', 'Note']);
    });

    it('gives the same result when the anchor is on the key of the `x-` value and the alias is the schema', async () => {
      const text = noteDocument(openapi, { b: `{ type: object, x-note: { inner: &s ${OWNER} } }`, a: '*s' });
      expect(noteOf(await bundled(text)).properties).toEqual({
        b: { type: 'object', 'x-note': { inner: ownerCopy } },
        a: { $ref: '#/components/schemas/Owner' },
      });
      const spec = await parsed(text);
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Owner' });
      expect(modelNames(spec)).toEqual(['Owner', 'Note']);
    });

    it('reads an external `$ref` as a component in the schema and as written in the `example`', async () => {
      const aliased = noteDocument(openapi, { a: `&s ${SHAPE}`, b: '{ type: object, example: *s }' });
      const written = noteDocument(openapi, { a: SHAPE, b: `{ type: object, example: ${SHAPE} }` });
      const doc = await bundled(aliased, SHAPES);
      // Before #865, the `example` held the copy of `Thing`.
      expect(noteOf(doc).properties).toEqual({
        a: { $ref: '#/components/schemas/Thing' },
        b: { type: 'object', example: { $ref: './shapes.yaml#/Thing' } },
      });
      expect(doc).toEqual(await bundled(written, SHAPES));
      const spec = await parsed(aliased, SHAPES);
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Thing' });
      expect(spec).toEqual(await parsed(written, SHAPES));
    });

    it('reads an external `$ref` as a component in the schema and as its target in a key of an `x-` value', async () => {
      const aliased = noteDocument(openapi, { a: `&s ${SHAPE}`, b: '{ type: object, x-note: { inner: *s } }' });
      const written = noteDocument(openapi, { a: SHAPE, b: `{ type: object, x-note: { inner: ${SHAPE} } }` });
      const doc = await bundled(aliased, SHAPES);
      expect(noteOf(doc).properties).toEqual({
        a: { $ref: '#/components/schemas/Thing' },
        b: { type: 'object', 'x-note': { inner: thingCopy } },
      });
      expect(doc).toEqual(await bundled(written, SHAPES));
      const spec = await parsed(aliased, SHAPES);
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Thing' });
      expect(spec).toEqual(await parsed(written, SHAPES));
    });

    /** A document whose `Note` is `Thing` of the file `shapes.yaml`, and that file with the text of `a` and of `b`. */
    const EXTERNAL_NOTE = `${header(openapi)}${LIST_NOTES}components:\n  schemas:\n    Note: { $ref: './shapes.yaml#/Thing' }\n`;
    const externalShapes = (a: string, b: string): Record<string, string> => ({
      'shapes.yaml': [
        'Owner: { type: object, properties: { name: { type: string } } }',
        'Thing:',
        '  type: object',
        '  properties:',
        `    a: ${a}`,
        `    b: ${b}`,
        '',
      ].join('\n'),
    });

    it('reads an alias in an external file as the written-out file', async () => {
      const text = `${header(openapi)}${LIST_NOTES}components:\n  schemas:\n    Note: { $ref: './shapes.yaml#/Thing' }\n`;
      const shapes = (a: string, held: string): Record<string, string> => ({
        'shapes.yaml': [
          'Owner: { type: object, properties: { name: { type: string } } }',
          'Thing:',
          '  type: object',
          '  properties:',
          `    a: ${a}`,
          `    b: { type: object, example: ${held} }`,
          '',
        ].join('\n'),
      });
      const doc = await bundled(text, shapes("&s { $ref: '#/Owner' }", '*s'));
      // The `example` holds the text of the external file (#865). Before, it held the copy of `Owner`.
      expect(doc.components.schemas.Thing.properties).toEqual({
        a: { $ref: '#/components/schemas/Owner' },
        b: { type: 'object', example: { $ref: '#/Owner' } },
      });
      expect(doc).toEqual(await bundled(text, shapes("{ $ref: '#/Owner' }", "{ $ref: '#/Owner' }")));
    });

    it('reads an alias in a key of an `x-` value of an external file as the written-out file', async () => {
      const shapes = (a: string, held: string): Record<string, string> =>
        externalShapes(a, `{ type: object, x-note: { inner: ${held} } }`);
      const doc = await bundled(EXTERNAL_NOTE, shapes("&s { $ref: '#/Owner' }", '*s'));
      expect(doc.components.schemas.Thing.properties).toEqual({
        a: { $ref: '#/components/schemas/Owner' },
        b: { type: 'object', 'x-note': { inner: ownerCopy } },
      });
      expect(doc).toEqual(await bundled(EXTERNAL_NOTE, shapes("{ $ref: '#/Owner' }", "{ $ref: '#/Owner' }")));
    });

    it('keeps the `$ref`s of a `properties` map when an `x-` value is an alias of the map', async () => {
      // The `$ref` stands one level below the alias. The bundler copies the target into a key of an `x-` value.
      // The map holds two aliases of its own: each of them is a place in the schema and a place in the `x-` value.
      const text = [
        `${header(openapi)}${LIST_NOTES}components:`,
        '  schemas:',
        '    Owner: { type: object, properties: { name: { type: string } } }',
        '    Note:',
        '      type: object',
        '      properties: &p',
        `        a: &r ${OWNER}`,
        '        again: *r',
        '        n: &n { type: string }',
        '        m: *n',
        '      x-note: *p',
        '',
      ].join('\n');
      const note = noteOf(await bundled(text));
      expect(note.properties).toEqual({
        a: { $ref: '#/components/schemas/Owner' },
        again: { $ref: '#/components/schemas/Owner' },
        n: { type: 'string' },
        m: { type: 'string' },
      });
      expect(note['x-note']).toEqual({ a: ownerCopy, again: ownerCopy, n: { type: 'string' }, m: { type: 'string' } });
      // The values that the bundler did not write stay one object, as the alias made them.
      expect(note.properties.again).toBe(note.properties.a);
      expect(note.properties.m).toBe(note.properties.n);
      expect(note['x-note'].n).toBe(note.properties.n);
      expect(note['x-note'].m).toBe(note.properties.n);
      // The two copies of the `$ref` below the `x-` value are equal, and they differ from the `$ref`: one object.
      expect(note['x-note'].again).toBe(note['x-note'].a);
      const spec = await parsed(text);
      expect(fieldType(spec, 'again')).toEqual({ kind: 'model', name: 'Owner' });
      expect(modelNames(spec)).toEqual(['Owner', 'Note']);
    });

    it('keeps an alias as one object where the bundler writes the same in each place', async () => {
      const note = noteOf(
        await bundled(
          noteDocument(openapi, {
            a: `&s ${OWNER}`,
            b: '{ type: object, example: *s, default: *s }',
            c: '*s',
            d: '&inline { type: object, properties: { x: { type: string } } }',
            e: '*inline',
          }),
        ),
      );
      expect(note.properties.c).toBe(note.properties.a);
      expect(note.properties.b.default).toBe(note.properties.a);
      expect(note.properties.e).toBe(note.properties.d);
      // The bundler wrote in no place: it does not read an `example` (#865). Before, the `example` held the copy
      // of `Owner`.
      expect(note.properties.a).toEqual({ $ref: '#/components/schemas/Owner' });
      expect(note.properties.b.example).toBe(note.properties.a);
    });

    it('keeps an alias as one object where the bundler writes the same in each place, beside a key of an `x-` value', async () => {
      const note = noteOf(
        await bundled(
          noteDocument(openapi, {
            a: `&s ${OWNER}`,
            b: '{ type: object, x-note: { inner: *s }, default: *s }',
            c: '*s',
            d: '&inline { type: object, properties: { x: { type: string } } }',
            e: '*inline',
          }),
        ),
      );
      expect(note.properties.c).toBe(note.properties.a);
      expect(note.properties.b.default).toBe(note.properties.a);
      expect(note.properties.e).toBe(note.properties.d);
      // The bundler wrote the key of the `x-` value and no other place.
      expect(note.properties.a).toEqual({ $ref: '#/components/schemas/Owner' });
      expect(note.properties.b['x-note'].inner).toEqual(ownerCopy);
    });

    it('keeps a `!!binary` value and a `!!set` value that an alias names as one value', async () => {
      // The YAML parser gives a `Uint8Array` and a `Set`. Neither is a list or a map, so neither is copied.
      const note = noteOf(
        await bundled(
          noteDocument(
            openapi,
            { a: `&s ${OWNER}`, b: '{ type: object, example: *s }' },
            [
              '      x-bytes: &bytes !!binary aGVsbG8=',
              '      x-names: &names !!set { a, b }',
              '      x-again: { bytes: *bytes, names: *names }',
            ].join('\n'),
          ),
        ),
      );
      expect(note['x-bytes']).toBeInstanceOf(Uint8Array);
      expect(note['x-again'].bytes).toBe(note['x-bytes']);
      expect(note['x-names']).toEqual(new Set(['a', 'b']));
      expect(note['x-again'].names).toBe(note['x-names']);
    });

    it('keeps a key `__proto__` of a map as a key of the copy', async () => {
      // The YAML parser gives the map a key `__proto__` of its own. A copy that sets the key sets its prototype.
      const text = noteDocument(openapi, {
        a: `&s { type: object, properties: { __proto__: ${OWNER}, name: { type: string } } }`,
        b: '{ type: object, example: *s, x-note: *s }',
      });
      const held = noteOf(await bundled(text)).properties;
      for (const value of [held.a, held.b.example, held.b['x-note']]) {
        expect(Object.keys(value.properties)).toEqual(['__proto__', 'name']);
        expect(Object.getPrototypeOf(value.properties)).toBe(Object.prototype);
        expect(Object.getOwnPropertyDescriptor(value.properties, '__proto__')?.value).toEqual({
          $ref: '#/components/schemas/Owner',
        });
      }
    });

    it('keeps one Path Item that an alias puts under two paths as one object, with one name for its body', async () => {
      const text = [
        `${header(openapi)}paths:`,
        '  /pets: &item',
        '    post:',
        '      operationId: createPet',
        '      requestBody:',
        '        content:',
        '          application/json:',
        `            schema: { type: object, properties: { owner: ${OWNER} } }`,
        `            example: ${OWNER}`,
        "      responses: { '204': { description: Created } }",
        '  /animals: *item',
        'components:',
        '  schemas:',
        '    Owner: { type: object, properties: { name: { type: string } } }',
        '',
      ].join('\n');
      const doc = await bundled(text);
      expect(doc.paths['/animals']).toBe(doc.paths['/pets']);
      const media = doc.paths['/pets'].post.requestBody.content['application/json'];
      expect(media.schema.properties.owner).toEqual({ $ref: '#/components/schemas/Owner' });
      // The `example` is as written (#865). Before, it held the copy of `Owner`.
      expect(media.example).toEqual({ $ref: '#/components/schemas/Owner' });
      // The parser tells an Operation Object by identity: two written-out path items give two names.
      expect(modelNames(await parsed(text))).toEqual(['Owner', 'CreatePetRequest']);
    });

    it('keeps one Path Item under two paths as one object where the bundler writes a key of an `x-` value in it', async () => {
      const text = [
        `${header(openapi)}paths:`,
        '  /pets: &item',
        '    post:',
        '      operationId: createPet',
        '      requestBody:',
        '        content:',
        '          application/json:',
        `            schema: { type: object, properties: { owner: ${OWNER} } }`,
        `            x-sample: { inner: ${OWNER} }`,
        "      responses: { '204': { description: Created } }",
        '  /animals: *item',
        'components:',
        '  schemas:',
        '    Owner: { type: object, properties: { name: { type: string } } }',
        '',
      ].join('\n');
      const doc = await bundled(text);
      // The bundler writes the copy of `Owner` in the Path Item and in the copy of the Path Item: the two are equal.
      expect(doc.paths['/animals']).toBe(doc.paths['/pets']);
      const media = doc.paths['/pets'].post.requestBody.content['application/json'];
      expect(media.schema.properties.owner).toEqual({ $ref: '#/components/schemas/Owner' });
      expect(media['x-sample'].inner).toEqual(ownerCopy);
      expect(modelNames(await parsed(text))).toEqual(['Owner', 'CreatePetRequest']);
    });

    it.each(GROUPS.filter((group) => group.versions.includes(openapi)).map((group) => [group.name, group] as const))(
      'keeps as one object the equal copies that differ from the anchor: %s',
      async (_name, group) => {
        const aliased = group.document(openapi, `&v ${group.value}`, '*v');
        const doc = await bundled(aliased, SHAPES);
        const later = group.later(doc);
        for (const place of later) expect(place).toBe(later[0]);
        // The anchor holds what the bundler gave its place, which is not what it gave the aliases.
        expect(group.anchor(doc)).not.toEqual(later[0]);
        expect(doc).toEqual(await bundled(group.document(openapi, group.value, group.value), SHAPES));
        // Before the change, each alias was an Operation Object of its own, and each body had a name of its own.
        expect(modelNames(await parsed(aliased, SHAPES))).toEqual(group.models);
      },
    );

    it('gives the `x-` value the copy of the request body, and each path the `$ref`', async () => {
      const group = GROUPS[0]!;
      const doc = await bundled(group.document(openapi, `&v ${group.value}`, '*v'));
      const body = {
        content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } } },
      };
      expect(doc['x-create'].requestBody).toEqual(body);
      expect(doc.paths['/pets'].post.requestBody).toEqual({ $ref: '#/components/requestBodies/NewPet' });
      expect(doc.paths['/animals'].post).toBe(doc.paths['/pets'].post);
      // The values that the bundler wrote in no place are one object in each place, as the alias made them.
      expect(doc['x-create'].responses).toBe(doc.paths['/pets'].post.responses);
    });

    it('keeps the copies of one object apart where the bundler wrote each of them differently', async () => {
      // One `properties` map in four places. The bundler writes a component name into the `$ref` of a schema, it
      // copies the target into a key of an `x-` value, and it does not read a `default`.
      const text = [
        `${header(openapi)}${LIST_NOTES}components:`,
        '  schemas:',
        '    Note:',
        '      type: object',
        `      properties: &p { thing: ${SHAPE} }`,
        '      default: *p',
        '      x-note: *p',
        '    Other:',
        '      type: object',
        '      properties: *p',
        '      default: *p',
        '',
      ].join('\n');
      const doc = await bundled(text, SHAPES);
      const [note, other] = [noteOf(doc), doc.components.schemas.Other];
      expect(note.properties).toEqual({ thing: { $ref: '#/components/schemas/Thing' } });
      expect(note.default).toEqual({ thing: { $ref: './shapes.yaml#/Thing' } });
      expect(note['x-note']).toEqual({ thing: thingCopy });
      // A copy that is equal to its object is that object. Two equal copies that differ from it are one object.
      expect(other.properties).toBe(note.properties);
      expect(other.default).toBe(note.default);
      expect(note.default).not.toBe(note.properties);
      expect(note['x-note']).not.toBe(note.default);
      const written = text.replace('&p ', '').replaceAll('*p', `{ thing: ${SHAPE} }`);
      expect(doc).toEqual(await bundled(written, SHAPES));
    });

    it('keeps two copies apart that differ in the text of a `$ref`, and a list apart from its copy', async () => {
      // The anchor of the `$ref` is in a key of an `x-` value, where the bundler copies the target in. Its aliases
      // are two schemas, where the bundler writes the name of a component, and a `default`, which it does not read.
      const properties = (r: string, list: string, again: string): Record<string, string> => ({
        a: r,
        b: `{ type: object, default: ${r} }`,
        c: r,
        d: `{ oneOf: ${list}, default: ${again} }`,
      });
      const LIST = `[${SHAPE}, { type: string }]`;
      const document = (anchor: string, more: Record<string, string>): string =>
        `${header(openapi)}x-shape: { inner: ${anchor} }\n${LIST_NOTES}${components(more)}`;
      const doc = await bundled(document(`&r ${SHAPE}`, properties('*r', `&l ${LIST}`, '*l')), SHAPES);
      const held = noteOf(doc).properties;
      expect(doc['x-shape'].inner).toEqual(thingCopy);
      expect(held.a).toEqual({ $ref: '#/components/schemas/Thing' });
      expect(held.b.default).toEqual({ $ref: './shapes.yaml#/Thing' });
      expect(held.c).toBe(held.a);
      expect(held.d.oneOf).toEqual([{ $ref: '#/components/schemas/Thing' }, { type: 'string' }]);
      expect(held.d.default).toEqual([{ $ref: './shapes.yaml#/Thing' }, { type: 'string' }]);
      // The second entry of the list is equal in the two places: one object.
      expect(held.d.default[1]).toBe(held.d.oneOf[1]);
      expect(doc).toEqual(await bundled(document(SHAPE, properties(SHAPE, LIST, LIST)), SHAPES));
    });

    it('makes one object of a copy and its object when the bundled document holds the copy first', async () => {
      // The anchor is in `First` of the external file, and the document names `Second` before `First`. So the
      // bundler puts `Second`, with the copy, before `First` in `components.schemas`. The object holds an alias of
      // its own, and the walk must restore the object before it compares the copy with it.
      const doc = await bundled(
        noteDocument(openapi, {
          second: "{ $ref: './shapes.yaml#/Second' }",
          first: "{ $ref: './shapes.yaml#/First' }",
        }),
        {
          'shapes.yaml': [
            'First:',
            '  type: object',
            '  properties:',
            '    x: &x { type: object, properties: { n: &n { type: string }, m: *n } }',
            'Second:',
            '  type: object',
            '  properties:',
            '    y: *x',
            '',
          ].join('\n'),
        },
      );
      const schemas = doc.components.schemas;
      expect(Object.keys(schemas).filter((key) => key === 'First' || key === 'Second')).toEqual(['Second', 'First']);
      expect(schemas.Second.properties.y).toBe(schemas.First.properties.x);
      expect(schemas.First.properties.x.properties.m).toBe(schemas.First.properties.x.properties.n);
    });

    it('reads a document with no alias as before, from a YAML file and from a JSON file', async () => {
      const yaml = noteDocument(openapi, {
        a: SIBLING,
        b: `{ type: object, example: ${SIBLING}, default: ${SIBLING}, x-note: ${SIBLING}, x-more: { inner: ${OWNER} } }`,
        c: `{ type: object, example: ${SHAPE}, examples: [${SHAPE}] }`,
      });
      const sibling = { $ref: '#/components/schemas/When', type: 'string' };
      const shape = { $ref: './shapes.yaml#/Thing' };
      const json = JSON.stringify({
        openapi,
        info: { title: 'Notes', version: '1.0.0' },
        paths: {
          '/notes': {
            get: {
              operationId: 'listNotes',
              responses: {
                '200': {
                  description: 'OK',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/Note' } } },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            When: { description: 'When to remind.', format: 'date-time' },
            Owner: ownerCopy,
            Note: {
              type: 'object',
              properties: {
                a: sibling,
                b: {
                  type: 'object',
                  example: sibling,
                  default: sibling,
                  'x-note': sibling,
                  'x-more': { inner: { $ref: '#/components/schemas/Owner' } },
                },
                c: { type: 'object', example: shape, examples: [shape] },
              },
            },
          },
        },
      });
      const fromYaml = await bundled(yaml, SHAPES);
      const fromJson = (await loadAndBundleSpec(await write(json, SHAPES, 'spec.json'))).parsed as Doc;
      // The bundler copies the target of a `$ref` into a key of an `x-` value, and no other place. Before #865, it
      // did the same for the two `example` values: they held the copy of `When` and the copy of `Thing`.
      expect(noteOf(fromYaml).properties).toEqual({
        a: sibling,
        b: {
          type: 'object',
          example: sibling,
          default: sibling,
          'x-note': sibling,
          'x-more': { inner: ownerCopy },
        },
        c: { type: 'object', example: shape, examples: [shape] },
      });
      expect(fromJson).toEqual(fromYaml);
    });

    it('reads a key of an `x-` value with no alias as before, from a YAML file and from a JSON file', async () => {
      // The twin of the test above for the two values that the bundler still writes: a `$ref` with a keyword
      // beside it, and a `$ref` to an external file.
      const yaml = noteDocument(openapi, {
        b: `{ type: object, x-more: { inner: ${SIBLING} } }`,
        c: `{ type: object, x-more: { inner: ${SHAPE} }, default: ${SHAPE} }`,
      });
      const properties = {
        b: { type: 'object', 'x-more': { inner: { $ref: '#/components/schemas/When', type: 'string' } } },
        c: {
          type: 'object',
          'x-more': { inner: { $ref: './shapes.yaml#/Thing' } },
          default: { $ref: './shapes.yaml#/Thing' },
        },
      };
      const json = JSON.stringify({
        openapi,
        info: { title: 'Notes', version: '1.0.0' },
        paths: {
          '/notes': {
            get: {
              operationId: 'listNotes',
              responses: {
                '200': {
                  description: 'OK',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/Note' } } },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            When: { description: 'When to remind.', format: 'date-time' },
            Owner: ownerCopy,
            Note: { type: 'object', properties },
          },
        },
      });
      const fromYaml = await bundled(yaml, SHAPES);
      const fromJson = (await loadAndBundleSpec(await write(json, SHAPES, 'spec.json'))).parsed as Doc;
      expect(noteOf(fromYaml).properties).toEqual({
        b: {
          type: 'object',
          'x-more': { inner: { type: 'string', description: 'When to remind.', format: 'date-time' } },
        },
        c: { type: 'object', 'x-more': { inner: thingCopy }, default: { $ref: './shapes.yaml#/Thing' } },
      });
      expect(fromJson).toEqual(fromYaml);
    });
  });

  describe('aliases whose copies are larger than the limit', () => {
    // The size of a copy is 1 for the list or the map, and 1 for each entry or field (`MAX_ALIAS_COPY_SIZE`). Each
    // value here is in a `default`, which the bundler does not walk: before the loader wrote the aliases out, it
    // read each of these files in less than 1 s.
    const LIMIT = MAX_ALIAS_COPY_SIZE.toLocaleString('en-US');
    const TIMEOUT = 120_000;
    const SIZE = 1000;
    const many = (count: number, item: string): string => Array.from({ length: count }, () => item).join(', ');
    /**
     * One list of `SIZE - 1` numbers and `aliases` aliases of it: copies with a size of `aliases * SIZE`. `more`
     * is the text of more keys of the same map.
     */
    const numbers = (aliases: number, more: string[] = []): string[] => [
      `value: &v [${many(SIZE - 1, '0')}]`,
      `again: [${many(aliases, '*v')}]`,
      ...more,
    ];
    /** An alias of a list of 995 numbers (a size of 996) and an alias of a map of 3 fields (a size of 4). */
    const LAST_THOUSAND = [
      `short: &s [${many(SIZE - 5, '0')}]`,
      'more: *s',
      'fields: &f { a: 0, b: 0, c: 0 }',
      'also: *f',
    ];
    /** An alias of an empty map: a size of 1. */
    const ONE_MORE = ['one: &o {}', 'last: *o'];
    const noteWith = (lines: string[], more: string[] = []): string =>
      [
        `${header('3.1.0')}${LIST_NOTES}components:`,
        '  schemas:',
        '    Note:',
        '      type: object',
        '      default:',
        ...lines.map((line) => `        ${line}`),
        ...more.map((line) => `    ${line}`),
        '',
      ].join('\n');
    const messageFor = (file: string): string =>
      `the YAML aliases of the document write out to more than ${LIMIT} list entries and map fields. The loader stopped in "${file}".`;
    const HINT =
      'Hint: Use fewer aliases of a large value, or of a value that holds aliases. Each alias is a copy of the value and of each list and map below it.';

    it(
      'loads a document whose copies have the size of the limit, and stops on a size of one more',
      async () => {
        // The entries of each list, the fields of the map, and each list and map count: the size is
        // `aliases * 1,000 + 996 + 4`, which is the limit.
        const aliases = MAX_ALIAS_COPY_SIZE / SIZE - 1;
        expect(Number.isInteger(aliases)).toBe(true);
        const held = noteOf(await bundled(noteWith(numbers(aliases, LAST_THOUSAND)))).default;
        expect(held.again).toHaveLength(aliases);
        // The bundler wrote nothing here, so each alias is the one value again.
        expect(held.again[0]).toBe(held.value);
        expect(held.again[aliases - 1]).toBe(held.value);
        expect(held.more).toBe(held.short);
        expect(held.also).toBe(held.fields);

        const file = await write(noteWith(numbers(aliases, [...LAST_THOUSAND, ...ONE_MORE])));
        const error = await errorOf(() => loadAndBundleSpec(file));
        expect(error).toBeInstanceOf(SpecParseError);
        expect(error.message).toBe(`Failed to parse spec: ${messageFor(file)}\n${HINT}`);
      },
      TIMEOUT,
    );

    it(
      'does not copy a `!!binary` value: its aliases add nothing to the size of the copies',
      async () => {
        // 6,000 aliases of 1,000 bytes. A copy of the bytes for each alias has a size of 6,006,000.
        const bytes = Buffer.alloc(SIZE, 7).toString('base64');
        const held = noteOf(
          await bundled(noteWith([`value: &v !!binary ${bytes}`, `again: [${many(6000, '*v')}]`])),
        ).default;
        expect(held.value).toBeInstanceOf(Uint8Array);
        expect(held.value).toHaveLength(SIZE);
        expect(held.again).toHaveLength(6000);
        expect(held.again[5999]).toBe(held.value);
      },
      TIMEOUT,
    );

    it(
      'stops on a list of 1,000,000 numbers with 3,000 aliases before it makes the copies',
      async () => {
        // The copies have a size of 3,000,003,000, which is about 24 GB of list entries, in 3,000 lists. A limit
        // on the number of copied lists and maps does not see them (Greptile on #871).
        const list = `value: &v [${many(1_000_000, '0')}]`;
        const timed = async (aliases: number): Promise<{ file: string; error?: Error; ms: number }> => {
          const file = await write(noteWith([list, `again: [${many(aliases, '*v')}]`]));
          const started = performance.now();
          const error = await loadAndBundleSpec(file).then(
            () => undefined,
            (thrown: unknown) => thrown as Error,
          );
          return { file, error, ms: performance.now() - started };
        };
        // The same list with one alias loads. The time of that load is the measure of the machine.
        const reference = await timed(1);
        expect(reference.error).toBeUndefined();
        const stopped = await timed(3000);
        expect(stopped.error).toBeInstanceOf(SpecParseError);
        expect(stopped.error?.message).toBe(`Failed to parse spec: ${messageFor(stopped.file)}\n${HINT}`);
        // The loader stops before the copy that passes the limit. 3,000 copies need the time of some hundred
        // such loads.
        expect(stopped.ms).toBeLessThan(10 * reference.ms + 10_000);
      },
      TIMEOUT,
    );

    it(
      'stops on a small file with 10 levels of 10 aliases',
      async () => {
        // The copies have a size of 46,913,580,120.
        const levels = ['l0: &l0 { name: leaf, size: 1 }'];
        for (let level = 1; level <= 10; level++) levels.push(`l${level}: &l${level} [${many(10, `*l${level - 1}`)}]`);
        const text = noteWith(levels);
        expect(text.length).toBeLessThan(1200);
        const file = await write(text);
        const error = await errorOf(() => parseSpec(file));
        expect(error).toBeInstanceOf(SpecParseError);
        expect(error.message).toBe(`Failed to parse spec: ${messageFor(file)}\n${HINT}`);
      },
      TIMEOUT,
    );

    it(
      'counts the copies of the document and of each external file together',
      async () => {
        // The copies of each file alone are below the limit. The two together have a size of one more.
        const half = MAX_ALIAS_COPY_SIZE / SIZE / 2;
        expect(Number.isInteger(half)).toBe(true);
        const file = await write(noteWith(numbers(half), ["Thing: { $ref: './shapes.yaml#/Thing' }"]), {
          'shapes.yaml': [
            'Thing:',
            '  type: object',
            '  default:',
            ...numbers(half, ONE_MORE).map((line) => `    ${line}`),
            '',
          ].join('\n'),
        });
        const error = await errorOf(() => loadAndBundleSpec(file));
        expect(error).toBeInstanceOf(SpecParseError);
        expect(error.message).toContain(
          `Can't resolve $ref: ${messageFor(`file://${path.join(path.dirname(file), 'shapes.yaml')}`)}`,
        );
      },
      TIMEOUT,
    );
  });

  describe('what the loader holds for the copies (the third P1 of Greptile on #871)', () => {
    // The loader finds the equal copies of one object by the form of each copy. A form with the text of the keys
    // and of the scalars held one more copy of a long string for each map that an alias put the string in.
    const TIMEOUT = 120_000;
    const LONG = 'a'.repeat(1_000_000);
    const megabytes = (): number => process.resourceUsage().maxRSS / 1024;
    const noteLines = (lines: string[]): string =>
      [
        `${header('3.1.0')}${LIST_NOTES}components:`,
        '  schemas:',
        '    Owner: { type: object, properties: { name: { type: string } } }',
        '    Note:',
        '      type: object',
        ...lines.map((line) => `      ${line}`),
        '',
      ].join('\n');

    it('gives a list or a map a form that holds no text of the document', () => {
      const forms = new AliasForms();
      // One number for the key, and the same number for the same string under it.
      expect(forms.formOf({ [LONG]: LONG, n: 1 })).toBe('{0:0,1:2}');
      expect(forms.formOf([LONG, 'n', LONG])).toBe('[0,1,0]');
      const other = new AliasForms();
      for (let index = 0; index < 2000; index++)
        expect(other.formOf({ description: LONG, n: index }).length).toBeLessThan(20);
    });

    it('gives one number to one scalar, and two numbers to two scalars that only look the same', () => {
      const forms = new AliasForms();
      const formOf = (value: unknown): string => forms.formOf([value]);
      for (const [one, another] of [
        [0, -0],
        [1, '1'],
        [null, 'null'],
        [true, 'true'],
        [undefined, 'undefined'],
        [0, false],
        ['', null],
      ]) {
        expect(formOf(one)).toBe(formOf(one));
        expect(formOf(another)).toBe(formOf(another));
        expect(formOf(one), `${String(one)} and ${typeof another} ${String(another)}`).not.toBe(formOf(another));
      }
      expect(formOf(Number.NaN)).toBe(formOf(Number.NaN));
      expect(formOf(-0)).toBe(formOf(-0));
      // A key and a scalar with the same text are one string, and their places in a form differ.
      expect(forms.formOf({ a: 'b' })).not.toBe(forms.formOf({ b: 'a' }));
    });

    it('gives one number to one object, and gives each form the order of its entries', () => {
      const forms = new AliasForms();
      const [one, equal] = [{ type: 'string' }, { type: 'string' }];
      expect(forms.formOf([one])).toBe(forms.formOf([one]));
      expect(forms.formOf([one])).not.toBe(forms.formOf([equal]));
      expect(forms.formOf({ a: one, b: 1 })).not.toBe(forms.formOf({ b: 1, a: one }));
      expect(forms.formOf([1, 2])).not.toBe(forms.formOf([2, 1]));
      expect(forms.formOf([1, 2])).not.toBe(forms.formOf({ 0: 1, 1: 2 }));
      expect(forms.formOf([])).not.toBe(forms.formOf({}));
    });

    it.each([
      ['the value of a key', (index: number): string => `description: *text, n: ${index}`, 'description'],
      ['the name of a key', (index: number): string => `? *text : ${index}`, LONG],
    ])(
      'keeps no copy of a string of 1,000,000 characters for each of 2,000 maps: the string is %s',
      async (_name, fields, key) => {
        // The bundler copies `Owner` into each map below the `x-` value, and it does not read the `default`. So
        // each copy of a map differs from its map, and the loader makes a form for each of them.
        const loaded = async (count: number): Promise<{ note: Doc; ms: number }> => {
          const maps = Array.from(
            { length: count },
            (_unused, index) => `  m${index}: { $ref: '#/components/schemas/Owner', ${fields(index)} }`,
          );
          const file = await write(noteLines([`x-text: &text ${LONG}`, 'default: &data', ...maps, 'x-note: *data']));
          const started = performance.now();
          const { parsed } = await loadAndBundleSpec(file);
          return { note: noteOf(parsed), ms: performance.now() - started };
        };
        // The same file with 2 maps is the measure of the machine.
        const reference = await loaded(2);
        const before = megabytes();
        const { note, ms } = await loaded(2000);
        // With the text in each form, the 2,000 forms held 2,000 MB and the load took some hundred times as long.
        // The file has 1 MB. The peak of the process is one number for the two files of this test, so the time
        // is the measure for the second one.
        expect(megabytes() - before).toBeLessThan(500);
        expect(ms).toBeLessThan(10 * reference.ms + 5000);
        expect(Object.keys(note['x-note'])).toHaveLength(2000);
        expect(note.default.m1999.$ref).toBe('#/components/schemas/Owner');
        expect(Object.keys(note['x-note'].m1999)).toEqual([key, ...(key === LONG ? [] : ['n']), 'type', 'properties']);
        expect(note['x-note'].m1999[key]).toBe(key === LONG ? 1999 : LONG);
        expect(note['x-note'].m1999.properties).toEqual({ name: { type: 'string' } });
      },
      TIMEOUT,
    );

    it(
      'loads a chain of aliases that nests 12,000 lists',
      async () => {
        // The YAML parser stops a text that nests more than 100 levels, and an alias adds the levels of its value.
        // A walk that calls itself for each level fills the stack below about 5,000 levels.
        const [LISTS, LINKS] = [80, 150];
        const nest = (core: string): string => `${'['.repeat(LISTS)}${core}${']'.repeat(LISTS)}`;
        const links = [`c0: &c0 ${nest('1')}`];
        for (let link = 1; link < LINKS; link++) links.push(`c${link}: &c${link} ${nest(`*c${link - 1}`)}`);
        const held = noteOf(await bundled(noteLines(['default:', ...links.map((line) => `  ${line}`)]))).default;
        let [deepest, depth] = [held[`c${LINKS - 1}`], 0];
        while (Array.isArray(deepest)) [deepest, depth] = [deepest[0], depth + 1];
        expect(depth).toBe(LISTS * LINKS);
        // The bundler wrote nothing here, so each alias is the one value of its anchor again.
        let innermost = held.c1;
        for (let level = 1; level < LISTS; level++) innermost = innermost[0];
        expect(innermost[0]).toBe(held.c0);
      },
      TIMEOUT,
    );

    it('shows the first and the last tokens of a long pointer in the message', async () => {
      const LISTS = 40;
      const file = await write(noteLines([`default: &a ${'['.repeat(LISTS)}*a${']'.repeat(LISTS)}`]));
      const error = await errorOf(() => loadAndBundleSpec(file));
      expect(error).toBeInstanceOf(SpecParseError);
      // 44 tokens: the first 12, a mark for those that the message leaves out, and the last 12.
      const zeros = (count: number): string => Array.from({ length: count }, () => '0').join('/');
      expect(error.message).toBe(
        [
          `Failed to parse spec: the YAML alias at "#/components/schemas/Note/default/${zeros(8)}/…/${zeros(12)}" in "${file}" names the value at "#/components/schemas/Note/default", which holds the alias. A value that holds itself has no JSON form.`,
          'Hint: Write the value out in the place of the alias. An OpenAPI document is a tree of values.',
        ].join('\n'),
      );
    });

    it('shows the start of a long key in the message for a value that holds itself', async () => {
      // An alias can put one long key in each map around a place, so the message does not hold the text of a key.
      const file = await write(
        noteLines(['default:', `  ? &text ${LONG}`, '  : &a { self: *a, again: { ? *text : *a } }']),
      );
      const error = await errorOf(() => loadAndBundleSpec(file));
      expect(error).toBeInstanceOf(SpecParseError);
      const short = `${'a'.repeat(48)}…`;
      expect(error.message).toBe(
        [
          `Failed to parse spec: the YAML alias at "#/components/schemas/Note/default/${short}/self" in "${file}" names the value at "#/components/schemas/Note/default/${short}", which holds the alias. A value that holds itself has no JSON form.`,
          'Hint: Write the value out in the place of the alias. An OpenAPI document is a tree of values.',
        ].join('\n'),
      );
    });

    /** A chain of schemas: `link` gives each schema but the last one a `$ref` to the next one, and the last one holds an alias. */
    const chain = (levels: number, link: (next: string) => string): string => {
      const schemas = Array.from({ length: levels }, (_unused, index) =>
        index === levels - 1
          ? `    S${index}: { type: object, properties: { a: &s { type: string }, b: *s } }`
          : `    S${index}: { type: object, ${link(`{ $ref: '#/components/schemas/S${index + 1}' }`)} }`,
      );
      return `${header('3.1.0')}${LIST_NOTES}components:\n  schemas:\n    Note: { type: object }\n${schemas.join('\n')}\n`;
    };

    it(
      'keeps a chain of 32,000 `$ref`s in `example` values as written',
      async () => {
        // Each `example` is a `$ref` to the next schema. Before #865, the bundler put each schema into the
        // `example` of the schema before it: 32,000 levels. It does not read an `example` now, so the bundled
        // document has the levels of the file. An alias makes the loader restore the document after the bundle.
        const LEVELS = 32_000;
        const doc = await bundled(chain(LEVELS, (next) => `example: ${next}`));
        const schemas = doc.components.schemas;
        for (let index = 0; index < LEVELS - 1; index++) {
          expect(schemas[`S${index}`]).toEqual({
            type: 'object',
            example: { $ref: `#/components/schemas/S${index + 1}` },
          });
        }
        const last = schemas[`S${LEVELS - 1}`];
        expect(last.properties.b).toBe(last.properties.a);
      },
      TIMEOUT,
    );

    it(
      'restores a document that the bundler nests deeper than a walk that calls itself can read',
      async () => {
        // A key of an `x-` value of each schema is a `$ref` to the next schema, so the bundler puts each schema
        // into the `x-` value of the schema before it: two levels for each schema. An alias makes the loader
        // restore the document after the bundle.
        const LEVELS = 32_000;
        const doc = await bundled(chain(LEVELS, (next) => `x-next: { s: ${next} }`));
        let held = doc.components.schemas.S0;
        let levels = 0;
        while (held['x-next'] !== undefined) [held, levels] = [held['x-next'].s, levels + 1];
        expect(levels).toBe(LEVELS - 1);
        expect(held.properties.b).toBe(held.properties.a);
      },
      TIMEOUT,
    );
  });

  describe('a value that holds itself', () => {
    const selfHolding = (schemas: string[]): string =>
      [`${header('3.1.0')}${LIST_NOTES}components:`, '  schemas:', ...schemas.map((line) => `    ${line}`), ''].join(
        '\n',
      );
    const LIST = '&a [*a]';
    const MAP = '&a { self: *a }';
    /** The component `Note` with one more keyword, and with one property `tags`. */
    const component = (keyword: string): string[] => ['Note:', '  type: object', `  ${keyword}`];
    const property = (tags: string): string[] => ['Note:', '  type: object', '  properties:', `    tags: ${tags}`];
    const TAGS = 'Note/properties/tags';
    // Each row: the schemas, the place of the alias, and the place of the value that holds it.
    const ROWS: Array<[string, string[], string, string]> = [
      // On the base, these loaded, and `parseSpec` gave an IR without the value.
      ['a list in the `example` of a component', component(`example: ${LIST}`), 'Note/example/0', 'Note/example'],
      ['a list in the `default` of a component', component(`default: ${LIST}`), 'Note/default/0', 'Note/default'],
      ['a map in the `default` of a component', component(`default: ${MAP}`), 'Note/default/self', 'Note/default'],
      ['a list in the `const` of a property', property(`{ const: ${LIST} }`), `${TAGS}/const/0`, `${TAGS}/const`],
      ['a map in the `const` of a property', property(`{ const: ${MAP} }`), `${TAGS}/const/self`, `${TAGS}/const`],
      ['a list in the `enum` of a property', property(`{ enum: ${LIST} }`), `${TAGS}/enum/0`, `${TAGS}/enum`],
      // On the base, these loaded, and the IR held the value: `JSON.stringify` of the IR stopped on it.
      [
        'a list in the `example` of a property',
        property(`{ type: array, example: ${LIST} }`),
        `${TAGS}/example/0`,
        `${TAGS}/example`,
      ],
      [
        'a list in the `examples` of a property',
        property(`{ type: array, examples: ${LIST} }`),
        `${TAGS}/examples/0`,
        `${TAGS}/examples`,
      ],
      // On the base, these loaded, and the parser followed the value until the stack overflowed.
      [
        'a list in the `default` of a property',
        property(`{ type: array, default: ${LIST} }`),
        `${TAGS}/default/0`,
        `${TAGS}/default`,
      ],
      [
        'a map in the `default` of a property',
        property(`{ type: array, default: ${MAP} }`),
        `${TAGS}/default/self`,
        `${TAGS}/default`,
      ],
      // On the base, the bundler followed these until the stack overflowed.
      ['a map in the `example` of a component', component(`example: ${MAP}`), 'Note/example/self', 'Note/example'],
      [
        'a map in the `example` of a property',
        property(`{ type: array, example: ${MAP} }`),
        `${TAGS}/example/self`,
        `${TAGS}/example`,
      ],
      ['a map in an `x-` value', component(`x-loop: ${MAP}`), 'Note/x-loop/self', 'Note/x-loop'],
      [
        'a schema that is its own property',
        ['Note: &a', '  type: object', '  properties:', '    self: *a'],
        'Note/properties/self',
        'Note',
      ],
      [
        'a schema that is a member of its own `allOf`',
        ['Note: &a', '  type: object', '  allOf: [*a]'],
        'Note/allOf/0',
        'Note',
      ],
    ];

    it.each(ROWS)('stops on %s and names the place of the alias', async (_name, schemas, alias, holder) => {
      const file = await write(selfHolding(schemas));
      // An OpenAPI document is a JSON value, and a value that holds itself has no JSON form.
      for (const run of [() => loadAndBundleSpec(file), () => parseSpec(file)]) {
        const error = await errorOf(run);
        expect(error).toBeInstanceOf(SpecParseError);
        expect(error.message).toBe(
          [
            `Failed to parse spec: the YAML alias at "#/components/schemas/${alias}" in "${file}" names the value at "#/components/schemas/${holder}", which holds the alias. A value that holds itself has no JSON form.`,
            'Hint: Write the value out in the place of the alias. An OpenAPI document is a tree of values.',
          ].join('\n'),
        );
      }
    });

    it('stops on a value that holds itself in an external file', async () => {
      const file = await write(
        `${header('3.1.0')}${LIST_NOTES}components:\n  schemas:\n    Note: { $ref: './shapes.yaml#/Thing' }\n`,
        { 'shapes.yaml': 'Thing:\n  type: object\n  example: &a { self: *a }\n' },
      );
      const error = await errorOf(() => loadAndBundleSpec(file));
      expect(error).toBeInstanceOf(SpecParseError);
      expect(error.message).toContain(
        `Can't resolve $ref: the YAML alias at "#/Thing/example/self" in "file://${path.join(path.dirname(file), 'shapes.yaml')}" names the value at "#/Thing/example", which holds the alias.`,
      );
    });

    /** `Note` with one more keyword, and `Other` as an alias of `Note`. */
    const noteAndAlias = (keyword: string): string =>
      `${header('3.1.0')}${LIST_NOTES}components:\n  schemas:\n    Note: &n\n      type: object\n      ${keyword}\n    Other: *n\n`;

    it('ends on an `example` that is a `$ref` to the alias of its own schema', async () => {
      // Before #865, the bundler copied `Other`, which is the copy of `Note`, into the `example` of each, and the
      // `example` of the copy then held itself. The bundler does not read an `example` now: each `example` is
      // the `$ref` as written, and no value holds itself.
      const doc = await bundled(noteAndAlias("example: { $ref: '#/components/schemas/Other' }"));
      for (const schema of [noteOf(doc), doc.components.schemas.Other]) {
        expect(schema).toEqual({ type: 'object', example: { $ref: '#/components/schemas/Other' } });
      }
      expect(doc.components.schemas.Other).toBe(noteOf(doc));
      expect(() => JSON.stringify(doc)).not.toThrow();
    });

    it('ends on a key of an `x-` value that is a `$ref` to the alias of its own schema', async () => {
      // Since `@redocly/openapi-core` 2.88.0, the bundler keeps the `$ref` in the key of `Other` as written, because
      // `Other` holds that `$ref`. It copies `Other` into the key of `Note`, and the copy has the `x-` value of
      // `Other`. No value holds itself. Before 2.88.0, the bundler copied `Other` into the key of each, and the key
      // of the copy then held itself.
      const doc = await bundled(noteAndAlias("x-loop: { self: { $ref: '#/components/schemas/Other' } }"));
      const other = doc.components.schemas.Other;
      expect(other).toEqual({ type: 'object', 'x-loop': { self: { $ref: '#/components/schemas/Other' } } });
      expect(noteOf(doc)).toEqual({ type: 'object', 'x-loop': { self: other } });
      expect(noteOf(doc)['x-loop'].self['x-loop']).toBe(other['x-loop']);
      expect(() => JSON.stringify(doc)).not.toThrow();
    });

    it('ends on a key of an `x-` value that is a `$ref` to its own Path Item in an external file', async () => {
      // No component holds a Path Item of an external file, so the bundler copies the Path Item into the key of
      // its `x-` value. The key of the copy then holds itself, and the walk that makes one object of the equal
      // copies must end on it. The bundler of `@redocly/openapi-core` 2.88.0 still makes this value.
      const doc = await bundled(
        `${header('3.1.0')}paths:\n  /notes: &p { $ref: './paths.yaml#/notes' }\n  /memos: *p\n`,
        {
          'paths.yaml': [
            'notes:',
            '  get:',
            '    operationId: listNotes',
            "    responses: { '200': { description: OK } }",
            "  x-loop: { self: { $ref: '#/notes' } }",
            '',
          ].join('\n'),
        },
      );
      const notes = doc.paths['/notes'];
      let held = notes;
      for (let depth = 0; depth < 6; depth++) {
        expect(Object.keys(held)).toEqual(['get', 'x-loop']);
        held = held['x-loop'].self;
      }
      const copy = notes['x-loop'].self;
      expect(copy['x-loop'].self).toBe(copy);
      expect(doc.paths['/memos']).toBe(notes);
    });

    it('reads an `example` that is a `$ref` to its own schema as written: no value holds itself', async () => {
      // Before #865, the bundler copied `Note` into the `example` of `Note`, so the copy held itself.
      const doc = await bundled(noteAndAlias("example: { $ref: '#/components/schemas/Note' }"));
      expect(noteOf(doc)).toEqual({ type: 'object', example: { $ref: '#/components/schemas/Note' } });
      expect(doc.components.schemas.Other).toBe(noteOf(doc));
      expect(() => JSON.stringify(doc)).not.toThrow();
    });

    it('reads a key of an `x-` value that is a `$ref` to its own schema as the bundler writes it: no value holds itself', async () => {
      // Since `@redocly/openapi-core` 2.88.0, the bundler keeps the `$ref` in the key of `Note` as written, because
      // `Note` holds that `$ref`. It copies `Note` into the key of `Other`, and the copy has the `x-` value of
      // `Note`. Before 2.88.0, the bundler copied `Note` into the key of the `x-` value of `Note`, so the copy held
      // itself. That was not a YAML alias.
      const doc = await bundled(noteAndAlias("x-loop: { self: { $ref: '#/components/schemas/Note' } }"));
      const note = noteOf(doc);
      const other = doc.components.schemas.Other;
      expect(note).toEqual({ type: 'object', 'x-loop': { self: { $ref: '#/components/schemas/Note' } } });
      expect(other).toEqual({ type: 'object', 'x-loop': { self: note } });
      expect(other['x-loop'].self['x-loop']).toBe(note['x-loop']);
      expect(other).not.toBe(note);
      expect(() => JSON.stringify(doc)).not.toThrow();
    });
  });
});

/**
 * The loader builds the config of the bundler one time, and each parse gets
 * that config. A config is for one working directory, and the loader keeps
 * it only when it has no plugin of a project. A project with a plugin file
 * gets a config for each parse, as each parse did before.
 */
describe('loadAndBundleSpec: the config of the bundler', () => {
  type Core = typeof import('@redocly/openapi-core');

  const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
  const SPECS = ['minimal.yml', 'petstore.yml', 'servers-default-root.json'].map((name) => path.join(FIXTURES, name));
  const SPEC = SPECS[0]!;
  /** A directory with the file `@theme/plugin.js`, which Redocly loads as the plugin `project`. */
  const PROJECT = path.join(FIXTURES, 'redocly-project');

  /**
   * The loader as a new process has it: it holds no config. Its calls into
   * `@redocly/openapi-core` go through spies, and the functions of the
   * package do the work. `replaced` holds the exports of the package that
   * a test replaces.
   */
  async function newLoader(replaced: Partial<Record<keyof Core, unknown>> = {}) {
    const core = await vi.importActual<Core>('@redocly/openapi-core');
    const spies = {
      makeDocumentFromString: vi.fn(core.makeDocumentFromString),
      createConfig: vi.fn(core.createConfig),
      bundleDocument: vi.fn(core.bundleDocument),
    };
    vi.resetModules();
    vi.doMock('@redocly/openapi-core', () => ({ ...core, ...spies, ...replaced }));
    const { loadAndBundleSpec: load } = await import('../../src/parser/refs.js');
    /** The config that each bundle got, in the order of the bundles. */
    const configs = () => spies.bundleDocument.mock.calls.map(([options]) => options.config);
    /** The ids of the plugins of each of the `configs`. The built-in plugin of Redocly has the id `''`. */
    const plugins = () => configs().map((config) => config.plugins.map((plugin) => plugin.id));
    return { core, load, configs, plugins, ...spies };
  }

  /**
   * Puts the process in `directory`, as the loader and Redocly see it: the
   * two read `process.cwd()`. A test in a worker thread cannot call
   * `process.chdir`.
   */
  function workIn(directory: string): void {
    cwd ??= vi.spyOn(process, 'cwd');
    cwd.mockReturnValue(directory);
  }
  /** The spy of `workIn`, while a test has one. */
  let cwd: MockInstance<typeof process.cwd> | undefined;

  afterEach(() => {
    cwd?.mockRestore();
    cwd = undefined;
    vi.doUnmock('@redocly/openapi-core');
    vi.resetModules();
  });

  /** How a test waits for the parses to read their files. A file read can be slow when the machine is busy. */
  const WAIT = { interval: 1, timeout: 10_000 };

  /** A build of the config that waits for `end`, and then does `then`. */
  function heldBuild<Result>(then: () => Promise<Result>): { build: () => Promise<Result>; end: () => void } {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    return { build: () => ended.then(then), end };
  }

  it('builds one config for many parses', async () => {
    const { load, configs, createConfig } = await newLoader();
    const first = await Promise.all(SPECS.map((spec) => load(spec)));
    for (let round = 0; round < 6; round++) {
      for (const [index, spec] of SPECS.entries()) expect(await load(spec)).toEqual(first[index]);
    }
    expect(createConfig).toHaveBeenCalledTimes(1);
    expect(configs()).toHaveLength(7 * SPECS.length);
    expect(new Set(configs()).size).toBe(1);
  });

  it('builds one config for the parses that start during the build', async () => {
    const { core, load, makeDocumentFromString, createConfig } = await newLoader();
    const held = heldBuild(() => core.createConfig({}));
    createConfig.mockImplementationOnce(held.build);
    const parses = Array.from({ length: 8 }, () => load(SPEC));
    // A parse makes its document and then asks for the config, with no wait between the two.
    await vi.waitFor(() => expect(makeDocumentFromString).toHaveBeenCalledTimes(8), WAIT);
    expect(createConfig).toHaveBeenCalledTimes(1);
    held.end();
    const results = await Promise.all(parses);
    for (const result of results) expect(result).toEqual(results[0]);
    expect(createConfig).toHaveBeenCalledTimes(1);
  });

  it('does not keep a build that failed', async () => {
    const { load, configs, makeDocumentFromString, createConfig } = await newLoader();
    const held = heldBuild(() => Promise.reject(new Error('no config')));
    createConfig.mockImplementationOnce(held.build);
    // One parse starts the build, and one waits for it.
    const parses = [load(SPEC), load(SPEC)].map((parse) => parse.catch((error: unknown) => error));
    await vi.waitFor(() => expect(makeDocumentFromString).toHaveBeenCalledTimes(2), WAIT);
    expect(createConfig).toHaveBeenCalledTimes(1);
    held.end();
    // The parse that started the build fails with it. The other parse builds a config of its own, as before.
    const results = await Promise.all(parses);
    expect(results.filter((result) => result instanceof Error)).toEqual([new Error('no config')]);
    expect(results.filter((result) => !(result instanceof Error))).toEqual([
      expect.objectContaining({ specPath: SPEC }),
    ]);
    expect(createConfig).toHaveBeenCalledTimes(2);
    // The next parse builds the config again, and the parse after it gets that config.
    expect((await load(SPEC)).specPath).toBe(SPEC);
    expect((await load(SPEC)).specPath).toBe(SPEC);
    expect(createConfig).toHaveBeenCalledTimes(3);
    expect(new Set(configs()).size).toBe(2);
  });

  it('parses in a new working directory as a new process does', async () => {
    const { load, plugins, createConfig } = await newLoader();
    const start = process.cwd();
    const parsed = await load(SPEC);
    /** Two parses in `directory`, with the number of configs that the loader builds for them. */
    const parseTwiceIn = async (directory: string): Promise<number> => {
      const before = createConfig.mock.calls.length;
      workIn(directory);
      expect(await load(SPEC)).toEqual(parsed);
      expect(await load(SPEC)).toEqual(parsed);
      return createConfig.mock.calls.length - before;
    };
    // The first parse built the config for the directory of the start.
    expect(await parseTwiceIn(start)).toBe(0);
    // Redocly loads the plugin of a project for each config, so each parse there gets a config of its own.
    expect(await parseTwiceIn(PROJECT)).toBe(2);
    // A directory with no plugin file gets one config, and so does the first directory after it.
    expect(await parseTwiceIn(FIXTURES)).toBe(1);
    expect(await parseTwiceIn(start)).toBe(1);
    expect(plugins()).toEqual([[''], [''], [''], ['project', ''], ['project', ''], [''], [''], [''], ['']]);
  });

  it('looks for each plugin file before each parse in one working directory', async () => {
    const { core, load, plugins, createConfig } = await newLoader();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-refs-plugin-'));
    try {
      await fs.mkdir(path.join(directory, '@theme'));
      workIn(directory);
      // The loader keeps a config for the directory.
      await load(SPEC);
      for (const file of core.DEFAULT_PROJECT_PLUGIN_PATHS) {
        // The file comes into the directory of the kept config. Each parse gets a config with the plugin.
        const plugin = `() => ({ id: '${path.basename(file)}' })`;
        const source = file.endsWith('.mjs') ? `export default ${plugin};\n` : `module.exports = ${plugin};\n`;
        await fs.writeFile(path.join(directory, file), source);
        await load(SPEC);
        await load(SPEC);
        // The file goes. The parse gets the kept config again.
        await fs.rm(path.join(directory, file));
        await load(SPEC);
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
    /** What three parses get: two with the plugin file `id` in the directory, and one after the file went. */
    const around = (id: string) => [[id, ''], [id, ''], ['']];
    expect(plugins()).toEqual([[''], ...around('plugin.js'), ...around('plugin.cjs'), ...around('plugin.mjs')]);
    expect(createConfig).toHaveBeenCalledTimes(7);
  });

  it('does not keep a config that has the plugin of another working directory', async () => {
    const { core, load, configs, plugins, makeDocumentFromString, createConfig } = await newLoader();
    const held = heldBuild(() => core.createConfig({}));
    createConfig.mockImplementationOnce(held.build);
    // Two parses start in a directory with no plugin file. One starts the build, and one waits for it.
    workIn(FIXTURES);
    const parses = [load(SPEC), load(SPEC)];
    await vi.waitFor(() => expect(makeDocumentFromString).toHaveBeenCalledTimes(2), WAIT);
    expect(createConfig).toHaveBeenCalledTimes(1);
    // The directory changes before Redocly reads it in the build, as a `process.chdir` of the main thread
    // does for a parse in a worker thread. Redocly finds the plugin of the project.
    workIn(PROJECT);
    held.end();
    await Promise.all(parses);
    // The parse that started the build has the config of that build. The other parse built a config of its own,
    // as each parse did before.
    expect(createConfig).toHaveBeenCalledTimes(2);
    // The process is in the first directory again and stays there. The parses there get no plugin.
    workIn(FIXTURES);
    await load(SPEC);
    await load(SPEC);
    expect(createConfig).toHaveBeenCalledTimes(3);
    expect(plugins()).toEqual([['project', ''], ['project', ''], [''], ['']]);
    expect(new Set(configs()).size).toBe(3);
  });

  it.each([
    ['no list of plugin files', undefined],
    ['a set in place of the list of plugin files', new Set(['@theme/plugin.js'])],
    ['a list that holds a value that is not a string', ['@theme/plugin.js', 1]],
  ])('builds a config for each parse when Redocly gives %s', async (_name, exported) => {
    const { load, configs, createConfig } = await newLoader({ DEFAULT_PROJECT_PLUGIN_PATHS: exported });
    await load(SPEC);
    await load(SPEC);
    expect(createConfig).toHaveBeenCalledTimes(2);
    expect(new Set(configs()).size).toBe(2);
  });

  it('builds a config for each parse when a config has no list of plugins', async () => {
    const { core, load, configs, createConfig, bundleDocument } = await newLoader();
    type Config = Awaited<ReturnType<Core['createConfig']>>;
    // A stand-in for the config of a Redocly version with no `plugins` field. The bundle gets the true config.
    const trueConfigOf = new Map<unknown, Config>();
    createConfig.mockImplementation(async () => {
      const standIn = {} as Config;
      trueConfigOf.set(standIn, await core.createConfig({}));
      return standIn;
    });
    bundleDocument.mockImplementation((options) =>
      core.bundleDocument({ ...options, config: trueConfigOf.get(options.config)! }),
    );
    await load(SPEC);
    await load(SPEC);
    await load(SPEC);
    expect(createConfig).toHaveBeenCalledTimes(3);
    expect(new Set(configs()).size).toBe(3);
  });

  /** What the loader gives Redocly for each config: the bundler does not read an `example` (#865). */
  const SETTINGS = { resolve: { doNotResolveExamples: true } };

  it('gives the one config the setting for an `example`, and each parse of the process gets it', async () => {
    const { load, configs, createConfig } = await newLoader();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-refs-setting-'));
    try {
      const file = path.join(directory, 'spec.json');
      const example = { $ref: '#/components/schemas/When', type: 'string' };
      await fs.writeFile(
        file,
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Notes', version: '1.0.0' },
          paths: {},
          components: { schemas: { When: { format: 'date-time' }, Note: { type: 'object', example } } },
        }),
      );
      // The second parse and the third parse get the config that the first parse built.
      for (let parse = 0; parse < 3; parse++) {
        const { parsed } = await load(file);
        const { components } = parsed as { components: { schemas: { Note: { example: unknown } } } };
        expect(components.schemas.Note.example, `parse ${parse}`).toEqual(example);
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
    expect(createConfig.mock.calls).toEqual([[SETTINGS]]);
    expect(new Set(configs()).size).toBe(1);
    expect(configs().map((config) => config.doNotResolveExamples)).toEqual([true, true, true]);
  });

  it('gives each config that it builds the setting for an `example`', async () => {
    const { load, configs, makeDocumentFromString, createConfig } = await newLoader();
    // A project with a plugin file: each parse builds a config.
    workIn(PROJECT);
    await load(SPEC);
    await load(SPEC);
    // A directory with no plugin file. One parse starts a build that fails, and one parse waits for it: that
    // parse builds a config of its own. The next parse builds the config that the loader keeps.
    workIn(FIXTURES);
    const held = heldBuild(() => Promise.reject(new Error('no config')));
    createConfig.mockImplementationOnce(held.build);
    const parses = [load(SPEC), load(SPEC)].map((parse) => parse.catch((error: unknown) => error));
    await vi.waitFor(() => expect(makeDocumentFromString).toHaveBeenCalledTimes(4), WAIT);
    held.end();
    await Promise.all(parses);
    await load(SPEC);
    expect(createConfig.mock.calls).toEqual([[SETTINGS], [SETTINGS], [SETTINGS], [SETTINGS], [SETTINGS]]);
    // Four bundles: the parse whose build failed made none.
    expect(configs().map((config) => config.doNotResolveExamples)).toEqual([true, true, true, true]);
  });
});
