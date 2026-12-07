import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadAndBundleSpec, MAX_ALIAS_COPY_SIZE } from '../../src/parser/refs.js';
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
 * It copies the target of a `$ref` over a `$ref` that is the value of an
 * `example`, or of a key of an `x-` value, and it leaves the `$ref` of a
 * schema as written. So `a: &s { $ref: Owner }` beside `b: { example: *s }`
 * gave the property `a` an inline copy of `Owner`, where the same document
 * with the two values written out gives the reference.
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
      // The bundler copies `Owner` into the `example`, as it does for an `example` with no alias.
      expect(noteOf(await bundled(text)).properties).toEqual({
        a: { $ref: '#/components/schemas/Owner' },
        b: { type: 'object', example: ownerCopy },
      });
      const spec = await parsed(text);
      // Before the change, `a` was a model `NoteA` with the fields of `Owner`.
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Owner' });
      expect(modelNames(spec)).toEqual(['Owner', 'Note']);
    });

    it('gives the same result when the anchor is on the `example` and the alias is the schema', async () => {
      const text = noteDocument(openapi, { b: `{ type: object, example: &s ${OWNER} }`, a: '*s' });
      expect(noteOf(await bundled(text)).properties).toEqual({
        b: { type: 'object', example: ownerCopy },
        a: { $ref: '#/components/schemas/Owner' },
      });
      const spec = await parsed(text);
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Owner' });
      expect(modelNames(spec)).toEqual(['Owner', 'Note']);
    });

    it('reads an external `$ref` as a component in the schema and as its target in the `example`', async () => {
      const aliased = noteDocument(openapi, { a: `&s ${SHAPE}`, b: '{ type: object, example: *s }' });
      const written = noteDocument(openapi, { a: SHAPE, b: `{ type: object, example: ${SHAPE} }` });
      const doc = await bundled(aliased, SHAPES);
      expect(noteOf(doc).properties).toEqual({
        a: { $ref: '#/components/schemas/Thing' },
        b: { type: 'object', example: thingCopy },
      });
      expect(doc).toEqual(await bundled(written, SHAPES));
      const spec = await parsed(aliased, SHAPES);
      expect(fieldType(spec, 'a')).toEqual({ kind: 'model', name: 'Thing' });
      expect(spec).toEqual(await parsed(written, SHAPES));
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
      expect(doc.components.schemas.Thing.properties).toEqual({
        a: { $ref: '#/components/schemas/Owner' },
        b: { type: 'object', example: ownerCopy },
      });
      expect(doc).toEqual(await bundled(text, shapes("{ $ref: '#/Owner' }", "{ $ref: '#/Owner' }")));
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
      // The bundler wrote the `example` and no other place.
      expect(note.properties.a).toEqual({ $ref: '#/components/schemas/Owner' });
      expect(note.properties.b.example).toEqual(ownerCopy);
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
      expect(media.example).toEqual(ownerCopy);
      // The parser tells an Operation Object by identity: two written-out path items give two names.
      expect(modelNames(await parsed(text))).toEqual(['Owner', 'CreatePetRequest']);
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
      // The bundler copies the target of a `$ref` into an `example` and into a key of an `x-` value, and no other place.
      expect(noteOf(fromYaml).properties).toEqual({
        a: sibling,
        b: {
          type: 'object',
          example: { type: 'string', description: 'When to remind.', format: 'date-time' },
          default: sibling,
          'x-note': sibling,
          'x-more': { inner: ownerCopy },
        },
        c: { type: 'object', example: thingCopy, examples: [shape] },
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
        // The loader stops before the fifth copy. 3,000 copies need the time of some hundred such loads.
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

    it('reads an `example` that is a `$ref` to its own schema as before: no alias holds the value', async () => {
      // The bundler copies `Note` into the `example` of `Note`, so the copy holds itself. That is not a YAML alias.
      const doc = await bundled(
        `${header('3.1.0')}${LIST_NOTES}components:\n  schemas:\n    Note: &n\n      type: object\n      example: { $ref: '#/components/schemas/Note' }\n    Other: *n\n`,
      );
      expect(noteOf(doc).example.type).toBe('object');
      expect(noteOf(doc).example.example).toBe(noteOf(doc).example);
      expect(doc.components.schemas.Other).toBe(noteOf(doc));
    });
  });
});
