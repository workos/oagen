import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { resolveCommand } from '../../src/cli/resolve.js';
import { collectReferencedNames } from '../../src/engine/generate-files.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, HttpMethod, Model, Operation, Service, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * Issue #810: an operation without `x-public-client` is kept when its `oneOf`
 * body has a marked variant. Before the fix only the body that `requestBody`
 * was read from decided that, so a public variant written only in another
 * media type dropped the operation. Now each media type follows one rule:
 * a union keeps its marked variants, a union left with none is dropped, and
 * a body that is not a union stays. When the dropped media type is the one
 * `requestBody` was read from, `requestBody` is read from the ones that stay.
 * The surface is the surface of the document without the dropped media types.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const MULTIPART_TYPE = 'multipart/form-data';
const XML_TYPE = 'application/xml';
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-public-client-810-'));
  dirs.push(dir);
  const file = path.join(dir, 'repro.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await parseSpec(await writeDoc(doc));
  } finally {
    warn.mockRestore();
  }
}

/**
 * The surface, with two checks every case must pass: the input is not
 * touched, and a second run over the result, with the same options, does not
 * stop and changes nothing.
 */
function narrow(
  input: ApiSpec,
  hints?: Record<string, OperationHint>,
  options: PublicClientOptions = {},
): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  const twice = toPublicClientSurface(once.spec, once.operationHints, options);
  expect(twice).toEqual(once);
  return once;
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const oneOf = (...names: string[]) => ({ oneOf: names.map(schemaRef) });
const okResponse = (schema: unknown) => ({ 200: { description: 'ok', content: { [JSON_TYPE]: { schema } } } });
const animal = (kind: string, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string', enum: [kind] }, name: { type: 'string' }, [SECRET]: { type: 'string' } },
  ...extra,
});
const MARK = { 'x-public-client': true };

/** `schema` under a `nullable` wrapper, as each version writes one. */
const nullableOf = (schema: unknown, openapi: string) =>
  openapi === '3.0.3' ? { nullable: true, allOf: [schema] } : { oneOf: [schema, { type: 'null' }] };

/** A media type that declares no schema. */
const NO_SCHEMA = Symbol('no schema');
type Content = Record<string, unknown>;

interface PetsDoc {
  openapi: string;
  /** The media types of the body of `POST /pets`, in document order: a schema, or `NO_SCHEMA`. */
  content: Content;
  /** The component that `POST /pets` returns. */
  returns?: string;
  /** More keys of the Request Body Object and of the Operation Object of `POST /pets`. */
  requestBody?: Record<string, unknown>;
  operation?: Record<string, unknown>;
  /** More paths and more components. */
  paths?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
}

/**
 * A document with one operation, `POST /pets` (`createPet`), that carries no mark. `Dog` and
 * `Puppy` carry `x-public-client: true`; `Cat` and `Bird` do not. Each of the four declares
 * `secret`. `DogOrBird` has a marked variant, `CatOrBird` has none, `DogOrPuppy` has only marked
 * variants, and `Nothing` is an empty `oneOf`.
 */
function petsDoc(doc: PetsDoc) {
  const content = Object.fromEntries(
    Object.entries(doc.content).map(([mediaType, schema]) => [mediaType, schema === NO_SCHEMA ? {} : { schema }]),
  );
  return {
    openapi: doc.openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          ...(Object.keys(content).length > 0 ? { requestBody: { content, ...doc.requestBody } } : {}),
          responses: okResponse(schemaRef(doc.returns ?? 'Result')),
          ...doc.operation,
        },
      },
      ...doc.paths,
    },
    components: {
      schemas: {
        Bird: animal('bird'),
        Cat: animal('cat'),
        Dog: animal('dog', MARK),
        Puppy: animal('puppy', MARK),
        CatOrBird: oneOf('Cat', 'Bird'),
        DogOrBird: oneOf('Dog', 'Bird'),
        DogOrPuppy: oneOf('Dog', 'Puppy'),
        Nothing: { oneOf: [] },
        Pet: { type: 'object', properties: { id: { type: 'string' }, [SECRET]: { type: 'string' } } },
        Result: { type: 'object', properties: { ok: { type: 'boolean' } } },
        ...doc.schemas,
      },
    },
  };
}

/** `content` without the media types `dropped`: the document with those media types deleted by hand. */
const without = (content: Content, dropped: readonly string[]): Content =>
  Object.fromEntries(Object.entries(content).filter(([mediaType]) => !dropped.includes(mediaType)));

/** An operation that carries the mark itself and sends `component` as JSON. */
const markedSender = (component: string) => ({
  '/pets/import': {
    post: {
      operationId: 'importPet',
      tags: ['Pets'],
      ...MARK,
      requestBody: { content: { [JSON_TYPE]: { schema: schemaRef(component) } } },
      responses: okResponse(schemaRef('Result')),
    },
  },
});

/** An operation without the mark that sends `component` as JSON. */
const draftSender = (component: string) => ({
  '/pets/drafts': {
    post: {
      operationId: 'draftPet',
      tags: ['Pets'],
      requestBody: { content: { [JSON_TYPE]: { schema: schemaRef(component) } } },
      responses: okResponse(schemaRef('Result')),
    },
  },
});

function show(type: TypeRef | undefined, models: Model[]): string {
  if (!type) return '(none)';
  if (type.kind === 'nullable') return `${show(type.inner, models)} | null`;
  if (type.kind === 'array') return `${show(type.items, models)}[]`;
  if (type.kind === 'union') return `inline (${type.variants.map((v) => show(v, [])).join(' | ')})`;
  if (type.kind === 'model') {
    const variants = models.find((m) => m.name === type.name)?.variants;
    return variants ? `${type.name} (${variants.map((v) => show(v, [])).join(' | ')})` : type.name;
  }
  if (type.kind === 'primitive') return type.format ? `${type.type}:${type.format}` : type.type;
  return type.kind;
}

const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const keyOf = (o: Operation): string => `${o.httpMethod.toUpperCase()} ${o.path}`;
const opAt = (spec: ApiSpec, key = 'POST /pets'): Operation => {
  const found = allOps(spec).find((o) => keyOf(o) === key);
  if (!found) throw new Error(`no operation ${key}`);
  return found;
};
const find = (spec: ApiSpec, name: string): Model => {
  const found = spec.models.find((m) => m.name === name);
  if (!found) throw new Error(`no model ${name}`);
  return found;
};
const names = (spec: ApiSpec): string[] => spec.models.map((m) => m.name);

/** One line per kept operation, as the script of the issue prints it: each media type with the variants of its union. */
const bodies = (spec: ApiSpec): string[] =>
  allOps(spec).map((o) => {
    const entries = (o.requestBodyContents ?? []).map((c) => `${c.contentType}: ${show(c.type, spec.models)}`);
    return `${keyOf(o)}: ${entries.length > 0 ? entries.join('; ') : show(o.requestBody, spec.models)}`;
  });

/**
 * Which media type `requestBody` is read from: its essence and its encoding. Checks on the way
 * that the three fields are set together, and that `requestBody` shares the TypeRef of its entry.
 */
function primary(o: Operation): string {
  if (o.requestBody === undefined) {
    expect(o.requestBodyEncoding).toBeUndefined();
    expect(o.requestBodyContentType).toBeUndefined();
    return '(none)';
  }
  expect(o.requestBodyContents?.filter((c) => c.type === o.requestBody)).toHaveLength(1);
  return `${o.requestBodyContentType} (${o.requestBodyEncoding})`;
}

/** The media types an operation lists; the two lists of the IR must agree. */
function mediaTypes(o: Operation): string[] {
  expect(o.requestBodyContents?.map((c) => c.contentType)).toEqual(o.requestBodyContentTypes);
  return o.requestBodyContentTypes ?? [];
}

// ---------------------------------------------------------------------------
// The documents of the issue
// ---------------------------------------------------------------------------

/** The document of the issue: only `Dog` carries the mark, and each body is an inline `oneOf`. */
function issueDoc(openapi: string, jsonVariants: string[], formVariants: string[]) {
  const kindObject = (kind: string, extra: Record<string, unknown> = {}) => ({
    type: 'object',
    required: ['kind'],
    properties: { kind: { type: 'string', enum: [kind] }, name: { type: 'string' } },
    ...extra,
  });
  return {
    openapi,
    info: { title: 'Repro', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          requestBody: {
            content: {
              [JSON_TYPE]: { schema: oneOf(...jsonVariants) },
              [FORM_TYPE]: { schema: oneOf(...formVariants) },
            },
          },
          responses: okResponse(schemaRef('Pet')),
        },
      },
    },
    components: {
      schemas: {
        Bird: kindObject('bird'),
        Cat: kindObject('cat'),
        Dog: kindObject('dog', MARK),
        Pet: { type: 'object', properties: { id: { type: 'string' } } },
      },
    },
  };
}

/** What a public-client run gives an emitter: each model, and each operation with the body `requestBody` is. */
async function writtenBy(input: ApiSpec): Promise<string[]> {
  const written: string[] = [];
  const emitter: Emitter = {
    language: 'test-lang',
    generateModels: (models) => {
      written.push(...models.map((m) => `model ${m.name}`));
      return [];
    },
    generateEnums: () => [],
    generateResources: (services) => {
      written.push(
        ...services
          .flatMap((s) => s.operations)
          .map((o) => `${keyOf(o)}: ${o.requestBodyContentType}: ${show(o.requestBody, [])}`),
      );
      return [];
    },
    generateClient: () => [],
    generateErrors: () => [],
    generateTests: () => [],
    fileHeader: () => '# generated',
  };
  await generate(input, emitter, { namespace: 'Pets', outputDir: '/nonexistent', dryRun: true, publicClient: true });
  return written.sort();
}

describe.each(ONE_VERSION)('#810: the documents of the issue, OpenAPI %s', (openapi) => {
  const onlyFormIsPublic = () => issueDoc(openapi, ['Cat', 'Bird'], ['Dog', 'Bird']);
  const onlyJsonIsPublic = () => issueDoc(openapi, ['Dog', 'Bird'], ['Cat', 'Bird']);

  it('keeps POST /pets with the form body when only the form body has a marked variant', async () => {
    const input = await parse(onlyFormIsPublic());
    // The parser reads `requestBody` from the JSON media type.
    expect(primary(opAt(input))).toBe(`${JSON_TYPE} (json)`);
    const { spec } = narrow(input);
    // Before the fix: "kept operations: 0".
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: inline (Dog)`]);
    const kept = opAt(spec);
    expect(primary(kept)).toBe(`${FORM_TYPE} (form-urlencoded)`);
    expect(mediaTypes(kept)).toEqual([FORM_TYPE]);
    expect(show(kept.requestBody, spec.models)).toBe('inline (Dog)');
    expect(kept.requestBodyRequired).toBe(false);
    expect(spec.services.map((s) => s.name)).toEqual(['Pets']);
  });

  it('keeps POST /pets with the JSON body when the two bodies are exchanged, as before', async () => {
    const { spec } = narrow(await parse(onlyJsonIsPublic()));
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: inline (Dog)`]);
    expect(primary(opAt(spec))).toBe(`${JSON_TYPE} (json)`);
    expect(mediaTypes(opAt(spec))).toEqual([JSON_TYPE]);
  });

  it('gives the same surface for an IR that was written to JSON and read again', async () => {
    // The entry `requestBody` was read from no longer shares its TypeRef with `requestBodyContents`.
    const input = await parse(onlyFormIsPublic());
    const copy = JSON.parse(JSON.stringify(input)) as ApiSpec;
    expect(opAt(copy).requestBodyContents?.some((c) => c.type === opAt(copy).requestBody)).toBe(false);
    expect(narrow(copy)).toEqual(JSON.parse(JSON.stringify(narrow(input))));
    expect(primary(opAt(narrow(copy).spec))).toBe(`${FORM_TYPE} (form-urlencoded)`);
  });

  it('lists the operation in `oagen resolve --public-client`', async () => {
    const file = await writeDoc(onlyFormIsPublic());
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await resolveCommand({ spec: file, format: 'json', publicClient: true });
      const rows = JSON.parse(String(log.mock.calls[0][0])) as { method: string; path: string }[];
      // Before the fix the table had no row, and the CLI exited 0.
      expect(rows.map((row) => `${row.method} ${row.path}`)).toEqual(['POST /pets']);
    } finally {
      log.mockRestore();
    }
  });

  it('gives an emitter the operation with the form body, and no model of the JSON body', async () => {
    // Before the fix a public-client run of this document wrote no operation and no model.
    expect(await writtenBy(await parse(onlyFormIsPublic()))).toEqual([
      `POST /pets: ${FORM_TYPE}: inline (Dog)`,
      'model Dog',
      'model Pet',
    ]);
  });

  it('gives the surface of the document without the JSON media type, apart from two keys of the inline union', async () => {
    const doc = onlyFormIsPublic();
    const { [JSON_TYPE]: _json, ...formOnly } = doc.paths['/pets'].post.requestBody.content;
    const byHand = structuredClone(doc) as { paths: { '/pets': { post: { requestBody: { content: unknown } } } } };
    byHand.paths['/pets'].post.requestBody.content = formOnly;
    const surface = narrow(await parse(doc));
    const expected = narrow(await parse(byHand));
    // The parser gives an inline `oneOf` one type, as `requestBody` and outside it (follow-up F04
    // of this issue). Before, the form body had a composition kind and a discriminator that the
    // parser found, and the same schema had neither as `requestBody`. Now the two have the
    // two keys (follow-up G22), and the mapping of the narrowed union has the variant that stays.
    const narrowed = {
      kind: 'union',
      variants: [{ kind: 'model', name: 'Dog' }],
      compositionKind: 'oneOf',
      discriminator: { property: 'kind', mapping: { dog: 'Dog' } },
    };
    const formBody = opAt(surface.spec).requestBody;
    expect(formBody).toEqual(narrowed);
    expect(opAt(expected.spec).requestBody).toEqual(narrowed);
    // Nothing else differs.
    const plain = (s: PublicClientSurface): unknown =>
      JSON.parse(
        JSON.stringify(s, (_key, value: unknown) => {
          if (value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'union') {
            const { compositionKind: _kind, discriminator: _discriminator, ...rest } = value as Record<string, unknown>;
            return rest;
          }
          return value;
        }),
      );
    expect(plain(surface)).toEqual(plain(expected));
    expect(JSON.stringify(plain(surface))).toBe(JSON.stringify(plain(expected)));
  });
});

// ---------------------------------------------------------------------------
// The oracle: the surface of the document without the dropped media types
// ---------------------------------------------------------------------------

interface OracleCase {
  name: string;
  /** The media types as written. A function gets the version, for a `nullable` wrapper. */
  content: Content | ((openapi: string) => Content);
  /** The media types that the run must drop. */
  dropped: string[];
  /** What `requestBody` must be read from after the run. */
  primary: string;
  doc?: Omit<PetsDoc, 'openapi' | 'content'>;
  hints?: Record<string, OperationHint>;
  options?: PublicClientOptions;
}

const SPLIT_HINTS: Record<string, OperationHint> = {
  'POST /pets': {
    split: [
      { name: 'create_dog', targetVariant: 'Dog', defaults: { [SECRET]: 's' }, exposedParams: ['name', SECRET] },
      { name: 'create_cat', targetVariant: 'Cat' },
      { name: 'create_bird', targetVariant: 'Bird', optionalParams: [SECRET] },
      { name: 'create_puppy', targetVariant: 'Puppy', inferFromClient: [SECRET, 'client_id'] },
    ],
    defaults: { [SECRET]: 'x', kind: 'dog' },
    inferFromClient: [SECRET, 'client_id'],
  },
};

const ORACLE_CASES: OracleCase[] = [
  {
    name: 'the JSON body has no marked variant, and the form body has one',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
  },
  {
    name: 'the same, with the form body first in the document',
    content: { [FORM_TYPE]: schemaRef('DogOrBird'), [JSON_TYPE]: schemaRef('CatOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
  },
  {
    name: 'the two bodies exchanged: the form body is dropped',
    content: { [JSON_TYPE]: schemaRef('DogOrBird'), [FORM_TYPE]: schemaRef('CatOrBird') },
    dropped: [FORM_TYPE],
    primary: `${JSON_TYPE} (json)`,
  },
  {
    name: 'each body under a nullable wrapper',
    content: (openapi) => ({
      [JSON_TYPE]: nullableOf(schemaRef('CatOrBird'), openapi),
      [FORM_TYPE]: nullableOf(schemaRef('DogOrBird'), openapi),
    }),
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
  },
  {
    // #g25: the name of this row was 'the JSON body is an empty oneOf', and the run dropped the
    // JSON media type: a component with an empty `oneOf` was a union with no variant. It is
    // `unknown` now, so it is not a union. The JSON body stays, and `requestBody` is read from it.
    name: 'the JSON body is an empty oneOf, which is not a union: it stays',
    content: { [JSON_TYPE]: schemaRef('Nothing'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [],
    primary: `${JSON_TYPE} (json)`,
  },
  {
    name: 'each variant of the form body carries the mark',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrPuppy') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
  },
  {
    name: 'the marked variant is the last one, and the component has a discriminator with a mapping',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('BirdOrDog') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: {
      schemas: {
        BirdOrDog: {
          ...oneOf('Bird', 'Dog'),
          discriminator: {
            propertyName: 'kind',
            mapping: { bird: '#/components/schemas/Bird', dog: '#/components/schemas/Dog' },
          },
        },
      },
    },
  },
  {
    name: 'the two bodies refer to one component',
    content: {
      [JSON_TYPE]: schemaRef('DogOrBird'),
      [FORM_TYPE]: schemaRef('DogOrBird'),
      [XML_TYPE]: schemaRef('CatOrBird'),
    },
    dropped: [XML_TYPE],
    primary: `${JSON_TYPE} (json)`,
  },
  {
    name: 'a +json body is read before a form body',
    content: {
      [JSON_TYPE]: schemaRef('CatOrBird'),
      [FORM_TYPE]: schemaRef('DogOrBird'),
      'application/vnd.pet+json': schemaRef('DogOrPuppy'),
    },
    dropped: [JSON_TYPE],
    primary: 'application/vnd.pet+json (json)',
  },
  {
    name: 'a multipart body that is not a union is read before the form body that keeps the operation',
    content: {
      [JSON_TYPE]: schemaRef('CatOrBird'),
      [FORM_TYPE]: schemaRef('DogOrBird'),
      [MULTIPART_TYPE]: schemaRef('Pet'),
    },
    dropped: [JSON_TYPE],
    primary: `${MULTIPART_TYPE} (form-data)`,
  },
  {
    name: 'a form body is read before a binary body and a text body',
    content: {
      'text/plain': NO_SCHEMA,
      'application/octet-stream': NO_SCHEMA,
      [JSON_TYPE]: schemaRef('CatOrBird'),
      [FORM_TYPE]: schemaRef('DogOrBird'),
    },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
  },
  {
    name: 'a binary body without a schema is read when the public variant is in a media type the parser does not read',
    content: {
      [JSON_TYPE]: schemaRef('CatOrBird'),
      [XML_TYPE]: schemaRef('DogOrBird'),
      'application/octet-stream': NO_SCHEMA,
    },
    dropped: [JSON_TYPE],
    primary: 'application/octet-stream (binary)',
  },
  {
    name: 'a text body with a public variant',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), 'text/plain': schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: 'text/plain (text)',
  },
  {
    name: 'the public variant is only in a media type the parser does not read',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [XML_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: '(none)',
  },
  {
    name: 'a JSON media type without a schema is not read, in the document or after the run',
    content: {
      [JSON_TYPE]: schemaRef('CatOrBird'),
      'application/vnd.pet+json': NO_SCHEMA,
      [FORM_TYPE]: schemaRef('DogOrBird'),
    },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
  },
  {
    name: 'the media type is written with parameters and in another case',
    content: {
      'Application/JSON; charset=utf-8': schemaRef('CatOrBird'),
      'Application/X-WWW-Form-Urlencoded; charset=utf-8': schemaRef('DogOrBird'),
    },
    dropped: ['Application/JSON; charset=utf-8'],
    primary: `${FORM_TYPE} (form-urlencoded)`,
  },
  {
    name: 'two JSON media types: the second one in the document is read when the first is dropped',
    content: {
      [JSON_TYPE]: schemaRef('CatOrBird'),
      'application/json; version=2': schemaRef('DogOrBird'),
      [FORM_TYPE]: schemaRef('DogOrPuppy'),
    },
    dropped: [JSON_TYPE],
    primary: `${JSON_TYPE} (json)`,
  },
  {
    // #g25: the name of this row was 'two media types are dropped, and the third keeps the
    // operation', and the run dropped the multipart media type too. Its body is a component with
    // an empty `oneOf`, which is `unknown` now and not a union: it stays. The row of two dropped
    // media types is in `test/ir/public-client-empty-composition.test.ts`, with a union that has
    // variants.
    name: 'one media type is dropped, an empty oneOf stays, and the third keeps the operation',
    content: {
      [JSON_TYPE]: schemaRef('CatOrBird'),
      [MULTIPART_TYPE]: schemaRef('Nothing'),
      [FORM_TYPE]: schemaRef('DogOrBird'),
    },
    dropped: [JSON_TYPE],
    primary: `${MULTIPART_TYPE} (form-data)`,
  },
  {
    name: 'a JSON body that is not a union stays, and stays the body `requestBody` is read from',
    content: {
      [JSON_TYPE]: schemaRef('Pet'),
      [MULTIPART_TYPE]: schemaRef('CatOrBird'),
      [FORM_TYPE]: schemaRef('DogOrBird'),
    },
    dropped: [MULTIPART_TYPE],
    primary: `${JSON_TYPE} (json)`,
  },
  {
    name: 'a response returns the component of the dropped body',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { returns: 'CatOrBird' },
  },
  {
    name: 'a response returns the component of the body that stays',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { returns: 'DogOrBird' },
  },
  {
    name: 'an operation marked as a whole sends the component of the dropped body',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { paths: markedSender('CatOrBird') },
  },
  {
    name: 'an operation marked as a whole sends the component of the body that stays',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { paths: markedSender('DogOrBird') },
  },
  {
    name: 'a second operation without the mark sends the component of the body that stays',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { paths: draftSender('DogOrBird'), returns: 'DogOrBird' },
  },
  {
    name: 'a field of the kept variant refers to the component of the dropped body',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: {
      schemas: {
        Dog: animal('dog', {
          ...MARK,
          properties: { kind: { type: 'string', enum: ['dog'] }, friend: schemaRef('CatOrBird') },
        }),
      },
    },
  },
  {
    name: 'omitFields, with the field on the variant of the body that stays',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    options: OMIT,
  },
  {
    name: 'omitFields, and a response returns the variant',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { returns: 'Dog' },
    options: OMIT,
  },
  {
    name: 'omitFields, and a response returns the component of the dropped body',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { returns: 'CatOrBird' },
    options: OMIT,
  },
  {
    name: 'omitFields, and the component of the body that stays needs its two copies',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { paths: markedSender('DogOrBird'), returns: 'DogOrBird' },
    options: OMIT,
  },
  {
    name: 'omitFields, and the component of the dropped body is sent and returned by a marked operation',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { paths: markedSender('CatOrBird'), returns: 'CatOrBird' },
    options: OMIT,
  },
  {
    name: 'hints with split, defaults and inferFromClient',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    hints: SPLIT_HINTS,
  },
  {
    name: 'the same hints with omitFields, and a response returns the variant',
    content: { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrPuppy') },
    dropped: [JSON_TYPE],
    primary: `${FORM_TYPE} (form-urlencoded)`,
    doc: { returns: 'Dog' },
    hints: SPLIT_HINTS,
    options: OMIT,
  },
];

describe.each(VERSIONS)(
  '#810: the surface is the surface of the document without the dropped media types, OpenAPI %s',
  (openapi) => {
    it.each(ORACLE_CASES)('$name', async ({ content, dropped, primary: expected, doc, hints, options }) => {
      const written = typeof content === 'function' ? content(openapi) : content;
      const surface = narrow(await parse(petsDoc({ openapi, content: written, ...doc })), hints, options);
      const byHand = narrow(
        await parse(petsDoc({ openapi, content: without(written, dropped), ...doc })),
        hints,
        options,
      );
      const kept = opAt(surface.spec);
      expect(mediaTypes(kept)).toEqual(Object.keys(without(written, dropped)));
      expect(primary(kept)).toBe(expected);
      // The whole result: the operations, the models in order, and the hints.
      expect(surface).toEqual(byHand);
      expect(JSON.stringify(surface)).toBe(JSON.stringify(byHand));
    });
  },
);

// ---------------------------------------------------------------------------
// One rule for each entry, wherever it stands
// ---------------------------------------------------------------------------

/** How a media type is written in the table: the letter, and the schema. */
const CELLS: Record<string, unknown> = {
  marked: schemaRef('DogOrBird'),
  unmarked: schemaRef('CatOrBird'),
  'all marked': schemaRef('DogOrPuppy'),
  'not a union': schemaRef('Pet'),
  absent: undefined,
};

describe('#810: one rule for each media type, wherever it stands', () => {
  const cellNames = Object.keys(CELLS);
  const pairs = cellNames.flatMap((json) => cellNames.map((form) => [json, form] as const));

  /** The surface of the document that writes `json` as JSON and `form` as the form body. */
  async function cell(openapi: string, json: string, form: string, formFirst = false): Promise<ApiSpec> {
    const entries: [string, unknown][] = [];
    if (CELLS[json] !== undefined) entries.push([JSON_TYPE, CELLS[json]]);
    if (CELLS[form] !== undefined) entries.push([FORM_TYPE, CELLS[form]]);
    if (formFirst) entries.reverse();
    return narrow(await parse(petsDoc({ openapi, content: Object.fromEntries(entries) }))).spec;
  }

  /** One line for a cell: the body `requestBody` is read from, then each media type that stays, JSON first. */
  function line(spec: ApiSpec): string {
    if (allOps(spec).length === 0) return 'not on the surface';
    const kept = opAt(spec);
    const entries = [JSON_TYPE, FORM_TYPE].flatMap((mediaType) => {
      const entry = kept.requestBodyContents?.find((c) => c.contentType === mediaType);
      return entry ? [`${mediaType === JSON_TYPE ? 'JSON' : 'form'} ${show(entry.type, spec.models)}`] : [];
    });
    return `requestBody: ${kept.requestBodyContentType === JSON_TYPE ? 'JSON' : 'form'}; ${entries.join('; ')}`;
  }

  it('gives each cell of the table: the JSON body down, the form body across', async () => {
    const table: Record<string, string> = {};
    for (const [json, form] of pairs) {
      const lines = new Set<string>();
      for (const openapi of VERSIONS) {
        for (const formFirst of [false, true]) lines.add(line(await cell(openapi, json, form, formFirst)));
      }
      // The two versions and the two document orders give one line.
      expect([...lines]).toHaveLength(1);
      table[`JSON ${json}, form ${form}`] = [...lines][0];
    }
    expect(table).toMatchInlineSnapshot(`
      {
        "JSON absent, form absent": "not on the surface",
        "JSON absent, form all marked": "requestBody: form; form DogOrPuppy (Dog | Puppy)",
        "JSON absent, form marked": "requestBody: form; form DogOrBird (Dog)",
        "JSON absent, form not a union": "not on the surface",
        "JSON absent, form unmarked": "not on the surface",
        "JSON all marked, form absent": "requestBody: JSON; JSON DogOrPuppy (Dog | Puppy)",
        "JSON all marked, form all marked": "requestBody: JSON; JSON DogOrPuppy (Dog | Puppy); form DogOrPuppy (Dog | Puppy)",
        "JSON all marked, form marked": "requestBody: JSON; JSON DogOrPuppy (Dog | Puppy); form DogOrBird (Dog)",
        "JSON all marked, form not a union": "requestBody: JSON; JSON DogOrPuppy (Dog | Puppy); form Pet",
        "JSON all marked, form unmarked": "requestBody: JSON; JSON DogOrPuppy (Dog | Puppy)",
        "JSON marked, form absent": "requestBody: JSON; JSON DogOrBird (Dog)",
        "JSON marked, form all marked": "requestBody: JSON; JSON DogOrBird (Dog); form DogOrPuppy (Dog | Puppy)",
        "JSON marked, form marked": "requestBody: JSON; JSON DogOrBird (Dog); form DogOrBird (Dog)",
        "JSON marked, form not a union": "requestBody: JSON; JSON DogOrBird (Dog); form Pet",
        "JSON marked, form unmarked": "requestBody: JSON; JSON DogOrBird (Dog)",
        "JSON not a union, form absent": "not on the surface",
        "JSON not a union, form all marked": "requestBody: JSON; JSON Pet; form DogOrPuppy (Dog | Puppy)",
        "JSON not a union, form marked": "requestBody: JSON; JSON Pet; form DogOrBird (Dog)",
        "JSON not a union, form not a union": "not on the surface",
        "JSON not a union, form unmarked": "not on the surface",
        "JSON unmarked, form absent": "not on the surface",
        "JSON unmarked, form all marked": "requestBody: form; form DogOrPuppy (Dog | Puppy)",
        "JSON unmarked, form marked": "requestBody: form; form DogOrBird (Dog)",
        "JSON unmarked, form not a union": "not on the surface",
        "JSON unmarked, form unmarked": "not on the surface",
      }
    `);
  });

  it('gives a media type the same result as JSON and as the form body', async () => {
    /** What happens to each of the two bodies of a cell: its type on the surface, or `dropped`. */
    const fates = async (json: string, form: string): Promise<{ json: string; form: string; kept: boolean }> => {
      const spec = await cell('3.1.0', json, form);
      const kept = allOps(spec).length > 0;
      const fate = (mediaType: string, written: boolean): string => {
        if (!written) return 'absent';
        if (!kept) return 'dropped';
        const entry = opAt(spec).requestBodyContents?.find((c) => c.contentType === mediaType);
        return entry ? show(entry.type, spec.models) : 'dropped';
      };
      return {
        json: fate(JSON_TYPE, CELLS[json] !== undefined),
        form: fate(FORM_TYPE, CELLS[form] !== undefined),
        kept,
      };
    };
    for (const [a, b] of pairs) {
      const written = await fates(a, b);
      const exchanged = await fates(b, a);
      expect({ pair: [a, b], ...written }).toEqual({
        pair: [a, b],
        json: exchanged.form,
        form: exchanged.json,
        kept: exchanged.kept,
      });
    }
  });

  it('reads `requestBody` from the JSON body while it stays, and from the form body when it is dropped', async () => {
    for (const [json, form] of pairs) {
      const spec = await cell('3.1.0', json, form);
      if (allOps(spec).length === 0) continue;
      const kept = opAt(spec);
      const jsonStays = mediaTypes(kept).includes(JSON_TYPE);
      expect([json, form, primary(kept)]).toEqual([
        json,
        form,
        jsonStays ? `${JSON_TYPE} (json)` : `${FORM_TYPE} (form-urlencoded)`,
      ]);
    }
  });

  it('keeps an operation exactly when a union of one of its media types has a marked variant', async () => {
    const keeps = (name: string): boolean => name === 'marked' || name === 'all marked';
    for (const [json, form] of pairs) {
      const spec = await cell('3.0.3', json, form);
      expect([json, form, allOps(spec).length]).toEqual([json, form, keeps(json) || keeps(form) ? 1 : 0]);
    }
  });
});

// ---------------------------------------------------------------------------
// A dropped media type leaves nothing
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#810: a dropped media type leaves nothing on the surface, OpenAPI %s', (openapi) => {
  const jsonDropped = { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') };
  const formDropped = { [JSON_TYPE]: schemaRef('DogOrBird'), [FORM_TYPE]: schemaRef('CatOrBird') };

  it.each([
    ['the body `requestBody` was read from', jsonDropped],
    ['another media type', formDropped],
  ])('does not narrow the component of a dropped body: %s', async (_name, content) => {
    const { spec } = narrow(await parse(petsDoc({ openapi, content })));
    // Before the fix, for the second row: `CatOrBird` had no variant, since the run narrowed the
    // component of the form body before it dropped the entry.
    expect(show(schemaRefType('CatOrBird'), spec.models)).toBe('CatOrBird (Cat | Bird)');
    expect(show(schemaRefType('DogOrBird'), spec.models)).toBe('DogOrBird (Dog)');
    expect(names(spec)).toEqual(names(await parse(petsDoc({ openapi, content }))));
  });

  it.each([
    ['the body `requestBody` was read from', jsonDropped],
    ['another media type', formDropped],
  ])('makes no copy when a response returns the component of a dropped body: %s', async (_name, content) => {
    const { spec } = narrow(await parse(petsDoc({ openapi, content, returns: 'CatOrBird' })));
    // Before the fix, for the second row: a copy `CatOrBirdPublicClient` with no variant.
    expect(names(spec).filter((name) => name.includes('PublicClient'))).toEqual([]);
    expect(show(opAt(spec).response, spec.models)).toBe('CatOrBird (Cat | Bird)');
  });

  it.each([
    ['the body `requestBody` was read from', jsonDropped],
    ['another media type', formDropped],
  ])('does not stop on the name of a copy that it does not make: %s', async (_name, content) => {
    const doc = petsDoc({
      openapi,
      content,
      returns: 'CatOrBird',
      schemas: { CatOrBirdPublicClient: { type: 'object', properties: { taken: { type: 'boolean' } } } },
    });
    // Before the fix, for the second row: "CatOrBird is sent with its public variants only by one
    // operation and read with every variant by another reader, and would be copied as
    // CatOrBirdPublicClient, but a model of that name already exists".
    const { spec } = narrow(await parse(doc));
    expect(find(spec, 'CatOrBirdPublicClient').fields.map((f) => f.name)).toEqual(['taken']);
    expect(mediaTypes(opAt(spec))).toHaveLength(1);
  });

  it('gives a field of the kept variant the component of the dropped body as written', async () => {
    const schemas = {
      Dog: animal('dog', {
        ...MARK,
        properties: { kind: { type: 'string', enum: ['dog'] }, friend: schemaRef('CatOrBird') },
      }),
    };
    for (const content of [jsonDropped, formDropped]) {
      const { spec } = narrow(await parse(petsDoc({ openapi, content, schemas })));
      const friend = find(spec, 'Dog').fields.find((f) => f.name === 'friend');
      expect(show(friend?.type, spec.models)).toBe('CatOrBird (Cat | Bird)');
    }
  });

  it('prunes the models of the dropped body from a public-client run', async () => {
    const { spec } = narrow(await parse(petsDoc({ openapi, content: jsonDropped })));
    const reachable = collectReferencedNames(spec.services, spec.models, { preserveAllDiscriminated: false });
    expect([...reachable.models].sort()).toEqual(['Dog', 'DogOrBird', 'Result']);
  });
});

const schemaRefType = (name: string): TypeRef => ({ kind: 'model', name });

// ---------------------------------------------------------------------------
// The rules of #807 and #808 for a body that stays beside a dropped one
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#810: the copies of a component, beside a dropped media type, OpenAPI %s', (openapi) => {
  const content = { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') };
  const surfaceOf = async (
    doc: Omit<PetsDoc, 'openapi' | 'content'>,
    options: PublicClientOptions = {},
  ): Promise<ApiSpec> => narrow(await parse(petsDoc({ openapi, content, ...doc })), undefined, options).spec;
  const copies = (spec: ApiSpec): string[] => names(spec).filter((name) => name.includes('PublicClient'));

  it('narrows the component of the form body in place when only that body reads it', async () => {
    const spec = await surfaceOf({});
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: DogOrBird (Dog)`]);
    expect(find(spec, 'DogOrBird').discriminator?.mapping).toEqual({ dog: 'Dog' });
    expect(copies(spec)).toEqual([]);
  });

  it('copies it when a response returns it (#807)', async () => {
    const spec = await surfaceOf({ returns: 'DogOrBird' });
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: DogOrBirdPublicClient (Dog)`]);
    expect(show(opAt(spec).response, spec.models)).toBe('DogOrBird (Dog | Bird)');
    expect(copies(spec)).toEqual(['DogOrBirdPublicClient']);
  });

  it('copies it when an operation marked as a whole sends it (#807)', async () => {
    const spec = await surfaceOf({ paths: markedSender('DogOrBird') });
    expect(bodies(spec)).toEqual([
      `POST /pets: ${FORM_TYPE}: DogOrBirdPublicClient (Dog)`,
      `POST /pets/import: ${JSON_TYPE}: DogOrBird (Dog | Bird)`,
    ]);
  });

  it('keeps every variant of the dropped component for an operation marked as a whole', async () => {
    const spec = await surfaceOf({ paths: markedSender('CatOrBird') });
    expect(bodies(spec)).toEqual([
      `POST /pets: ${FORM_TYPE}: DogOrBird (Dog)`,
      `POST /pets/import: ${JSON_TYPE}: CatOrBird (Cat | Bird)`,
    ]);
    expect(copies(spec)).toEqual([]);
  });

  it('strips the field in place when no response reads the variant', async () => {
    const spec = await surfaceOf({}, OMIT);
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: DogOrBird (Dog)`]);
    expect(find(spec, 'Dog').fields.map((f) => f.name)).toEqual(['kind', 'name']);
    // The variants of the dropped body are not request models: they keep the field.
    expect(find(spec, 'Cat').fields.map((f) => f.name)).toEqual(['kind', 'name', SECRET]);
    expect(copies(spec)).toEqual([]);
  });

  it('gives the two copies their two names (#808)', async () => {
    const spec = await surfaceOf({ paths: markedSender('DogOrBird'), returns: 'DogOrBird' }, OMIT);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${FORM_TYPE}: DogOrBirdPublicClient (DogPublicClient)`,
      `POST /pets/import: ${JSON_TYPE}: DogOrBirdPublicClientAllVariants (DogPublicClient | BirdPublicClient)`,
    ]);
    expect(show(opAt(spec).response, spec.models)).toBe('DogOrBird (Dog | Bird)');
  });

  it('gives the stripped copy of the dropped component the first name: the run made no narrowed copy of it', async () => {
    const spec = await surfaceOf({ paths: markedSender('CatOrBird'), returns: 'CatOrBird' }, OMIT);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${FORM_TYPE}: DogOrBird (Dog)`,
      `POST /pets/import: ${JSON_TYPE}: CatOrBirdPublicClient (CatPublicClient | BirdPublicClient)`,
    ]);
    expect(copies(spec)).not.toContain('CatOrBirdPublicClientAllVariants');
  });

  it('stops when the operation that enters the surface needs a copy name that the document has', async () => {
    // On the base the operation was not on the surface, so the run needed no copy.
    const doc = petsDoc({
      openapi,
      content,
      returns: 'DogOrBird',
      schemas: { DogOrBirdPublicClient: { type: 'object', properties: { taken: { type: 'boolean' } } } },
    });
    const input = await parse(doc);
    expect(() => toPublicClientSurface(input, undefined)).toThrow(
      'public-client: DogOrBird is sent with its public variants only by one operation and read with every variant ' +
        'by another reader, and would be copied as DogOrBirdPublicClient, but a model of that name already exists',
    );
    // The same document with the two schemas exchanged stops in the same way, as before.
    const exchanged = await parse({
      ...doc,
      paths: petsDoc({
        openapi,
        content: { [JSON_TYPE]: schemaRef('DogOrBird'), [FORM_TYPE]: schemaRef('CatOrBird') },
        returns: 'DogOrBird',
      }).paths,
    });
    expect(() => toPublicClientSurface(exchanged, undefined)).toThrow(/would be copied as DogOrBirdPublicClient/);
    // With omitFields the same holds for the copy of a variant that a response returns.
    const stripped = await parse(
      petsDoc({
        openapi,
        content,
        returns: 'Dog',
        schemas: { DogPublicClient: { type: 'object', properties: { taken: { type: 'boolean' } } } },
      }),
    );
    expect(narrow(stripped).spec.models.map((m) => m.name)).toContain('DogPublicClient');
    expect(() => toPublicClientSurface(stripped, undefined, OMIT)).toThrow(
      'public-client: Dog is both request and response surface and would be copied as DogPublicClient, ' +
        'but a model of that name already exists',
    );
  });

  it('stops when an enum of the document has the name of the second copy, as the document without the JSON media type does', async () => {
    // The enum is a component that `createPet` reads as a query parameter. A marked operation sends
    // `component`, and `createPet` returns it.
    const doc = (written: Content, component: string) =>
      petsDoc({
        openapi,
        content: written,
        returns: component,
        paths: markedSender(component),
        operation: {
          parameters: [{ name: 'mode', in: 'query', schema: schemaRef(`${component}PublicClientAllVariants`) }],
        },
        schemas: { [`${component}PublicClientAllVariants`]: { type: 'string', enum: ['a', 'b'] } },
      });
    const message =
      'public-client: DogOrBird is both request and response surface and would be copied as ' +
      'DogOrBirdPublicClientAllVariants, but an enum of that name already exists';
    // The form body stays and sends the narrowed copy of `DogOrBird`, so the stripped copy needs
    // the second name. On the base the operation was not on the surface, and the run did not stop.
    const input = await parse(doc(content, 'DogOrBird'));
    expect(input.enums.map((e) => e.name)).toEqual(['DogOrBirdPublicClientAllVariants']);
    expect(() => toPublicClientSurface(input, undefined, OMIT)).toThrow(message);
    const byHand = await parse(doc(without(content, [JSON_TYPE]), 'DogOrBird'));
    expect(() => toPublicClientSurface(byHand, undefined, OMIT)).toThrow(message);
    // Without omitFields the surface needs the narrowed copy only, and the run does not stop.
    expect(bodies(narrow(input).spec)).toEqual([
      `POST /pets: ${FORM_TYPE}: DogOrBirdPublicClient (Dog)`,
      `POST /pets/import: ${JSON_TYPE}: DogOrBird (Dog | Bird)`,
    ]);
    // The component of the dropped body has no narrowed copy, so its stripped copy needs the first
    // name, and an enum with the second name does not stop the run.
    const dropped = narrow(await parse(doc(content, 'CatOrBird')), undefined, OMIT).spec;
    expect(bodies(dropped)).toEqual([
      `POST /pets: ${FORM_TYPE}: DogOrBird (Dog)`,
      `POST /pets/import: ${JSON_TYPE}: CatOrBirdPublicClient (CatPublicClient | BirdPublicClient)`,
    ]);
    expect(dropped.enums.map((e) => e.name)).toEqual(['CatOrBirdPublicClientAllVariants']);
  });

  it('makes the operation that enters the surface a reader: a component it returns is copied for another narrowed body', async () => {
    // `draftPet` sends `DogOrPuppy` and was the only kept operation. `createPet` enters the surface
    // through its form body and returns `DogOrPuppy`, so the body of `draftPet` now refers to the copy.
    const spec = await surfaceOf({ paths: draftSender('DogOrPuppy'), returns: 'DogOrPuppy' });
    expect(bodies(spec)).toEqual([
      `POST /pets: ${FORM_TYPE}: DogOrBird (Dog)`,
      `POST /pets/drafts: ${JSON_TYPE}: DogOrPuppyPublicClient (Dog | Puppy)`,
    ]);
    expect(show(opAt(spec).response, spec.models)).toBe('DogOrPuppy (Dog | Puppy)');
  });
  it('copies a body model of another operation that the operation that enters returns, with omitFields', async () => {
    // `draftPet` sends `DogOrPuppy`. Alone on the surface, its variants lose the field in place.
    // `createPet` enters the surface and returns `Dog`, so `Dog` keeps the field for that response,
    // and the two bodies refer to the copy.
    const spec = await surfaceOf({ paths: draftSender('DogOrPuppy'), returns: 'Dog' }, OMIT);
    expect(bodies(spec)).toEqual([
      `POST /pets: ${FORM_TYPE}: DogOrBird (DogPublicClient)`,
      `POST /pets/drafts: ${JSON_TYPE}: DogOrPuppy (DogPublicClient | Puppy)`,
    ]);
    expect(find(spec, 'Dog').fields.map((f) => f.name)).toEqual(['kind', 'name', SECRET]);
    expect(find(spec, 'DogPublicClient').fields.map((f) => f.name)).toEqual(['kind', 'name']);
    expect(find(spec, 'Puppy').fields.map((f) => f.name)).toEqual(['kind', 'name']);
  });
});

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#810: the hints of an operation kept through another media type, OpenAPI %s', (openapi) => {
  const content = { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrPuppy') };

  it('keeps the wrappers that target a marked variant of the body that stays', async () => {
    const { operationHints } = narrow(await parse(petsDoc({ openapi, content })), SPLIT_HINTS);
    // Before the fix the operation was not on the surface, and its hint stayed as written.
    expect(operationHints?.['POST /pets']).toEqual({
      split: [
        { name: 'create_dog', targetVariant: 'Dog', defaults: { [SECRET]: 's' }, exposedParams: ['name', SECRET] },
        { name: 'create_puppy', targetVariant: 'Puppy', inferFromClient: [SECRET, 'client_id'] },
      ],
      defaults: { [SECRET]: 'x', kind: 'dog' },
      inferFromClient: [SECRET, 'client_id'],
    });
  });

  it('removes the omitted fields from the hint, and points each target at the copy of its variant', async () => {
    const input = await parse(petsDoc({ openapi, content, returns: 'Dog' }));
    const { spec, operationHints } = narrow(input, SPLIT_HINTS, OMIT);
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: DogOrPuppy (DogPublicClient | Puppy)`]);
    expect(operationHints?.['POST /pets']).toEqual({
      split: [
        { name: 'create_dog', targetVariant: 'DogPublicClient', defaults: {}, exposedParams: ['name'] },
        { name: 'create_puppy', targetVariant: 'Puppy', inferFromClient: ['client_id'] },
      ],
      defaults: { kind: 'dog' },
      inferFromClient: ['client_id'],
    });
    // Each wrapper targets a variant that the body has.
    const variants = find(spec, 'DogOrPuppy').variants?.map((v) => show(v, []));
    expect(operationHints?.['POST /pets']?.split?.every((s) => variants?.includes(s.targetVariant))).toBe(true);
  });

  it('keeps the wrappers of each media type that stays', async () => {
    const both = { [JSON_TYPE]: schemaRef('DogOrBird'), [FORM_TYPE]: oneOf('Puppy', 'Cat') };
    const { spec, operationHints } = narrow(await parse(petsDoc({ openapi, content: both })), SPLIT_HINTS);
    expect(bodies(spec)).toEqual([`POST /pets: ${JSON_TYPE}: DogOrBird (Dog); ${FORM_TYPE}: inline (Puppy)`]);
    expect(operationHints?.['POST /pets']?.split?.map((s) => s.name)).toEqual(['create_dog', 'create_puppy']);
  });
});

// ---------------------------------------------------------------------------
// A body that no media type is read from
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#810: a body that the parser reads from no media type, OpenAPI %s', (openapi) => {
  it('keeps the operation through a marked variant of a media type that the parser does not read', async () => {
    const input = await parse(petsDoc({ openapi, content: { [XML_TYPE]: schemaRef('DogOrBird') } }));
    expect(opAt(input).requestBody).toBeUndefined();
    const { spec } = narrow(input);
    // Before the fix the operation was not on the surface.
    expect(bodies(spec)).toEqual([`POST /pets: ${XML_TYPE}: DogOrBird (Dog)`]);
    expect(primary(opAt(spec))).toBe('(none)');
    expect(mediaTypes(opAt(spec))).toEqual([XML_TYPE]);
  });

  it('has no `requestBody` when the run drops the only media type that the parser reads', async () => {
    const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [XML_TYPE]: oneOf('Dog', 'Bird') };
    const input = await parse(petsDoc({ openapi, content }));
    expect(primary(opAt(input))).toBe(`${JSON_TYPE} (json)`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { spec } = narrow(input);
      expect(bodies(spec)).toEqual([`POST /pets: ${XML_TYPE}: inline (Dog)`]);
      expect(primary(opAt(spec))).toBe('(none)');
      // The parser warns about a body that it reads from no media type. The run prints nothing.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('points a body that is in `requestBodyContents` only at the copy of its variant', async () => {
    const input = await parse(petsDoc({ openapi, content: { [XML_TYPE]: schemaRef('DogOrBird') }, returns: 'Dog' }));
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([`POST /pets: ${XML_TYPE}: DogOrBird (DogPublicClient)`]);
    expect(find(spec, 'DogPublicClient').fields.map((f) => f.name)).toEqual(['kind', 'name']);
    expect(find(spec, 'Dog').fields.map((f) => f.name)).toEqual(['kind', 'name', SECRET]);
  });

  it('points such a body of an operation marked as a whole at the copy of its model', async () => {
    // Before the fix the copy was made, and the body still referred to `Pet` with the field.
    const input = await parse(
      petsDoc({ openapi, content: { [XML_TYPE]: schemaRef('Pet') }, returns: 'Pet', operation: MARK }),
    );
    const { spec } = narrow(input, undefined, OMIT);
    expect(bodies(spec)).toEqual([`POST /pets: ${XML_TYPE}: PetPublicClient`]);
    expect(find(spec, 'PetPublicClient').fields.map((f) => f.name)).toEqual(['id']);
    expect(show(opAt(spec).response, spec.models)).toBe('Pet');
  });
});

// ---------------------------------------------------------------------------
// IR that the parser does not write
// ---------------------------------------------------------------------------

function op(httpMethod: HttpMethod, p: string, extra: Partial<Operation> = {}): Operation {
  return {
    name: '',
    httpMethod,
    path: p,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
    ...extra,
  };
}

const ref = (name: string): TypeRef => ({ kind: 'model', name });
const union = (...variants: string[]): TypeRef => ({ kind: 'union', variants: variants.map(ref) });
const model = (name: string, extra: Partial<Model> = {}): Model => ({ name, fields: [], ...extra });

function api(operation: Operation, models: Model[] = []): ApiSpec {
  const service: Service = { name: 'Pets', operations: [operation] };
  return {
    name: 'Pets',
    version: '1.0.0',
    baseUrl: 'https://api.test.com',
    services: [service],
    models: [model('Dog', { extensions: { 'x-public-client': true } }), model('Cat'), model('Bird'), ...models],
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

describe('#810: an operation built by hand', () => {
  it('reads `requestBody` again when its entry is not shared with `requestBodyContents`', () => {
    const form = union('Dog', 'Bird');
    const input = api(
      op('post', '/pets', {
        requestBody: union('Cat', 'Bird'),
        requestBodyContentTypes: [JSON_TYPE, FORM_TYPE],
        requestBodyContents: [
          { contentType: JSON_TYPE, type: union('Cat', 'Bird') },
          { contentType: FORM_TYPE, type: form },
        ],
      }),
    );
    const kept = opAt(narrow(input).spec);
    expect(mediaTypes(kept)).toEqual([FORM_TYPE]);
    expect(primary(kept)).toBe(`${FORM_TYPE} (form-urlencoded)`);
    expect(kept.requestBody).toEqual(union('Dog'));
  });

  it('keeps a body that has no `requestBodyContents`, as before', () => {
    const kept = opAt(narrow(api(op('post', '/pets', { requestBody: union('Dog', 'Bird') }))).spec);
    expect(kept.requestBody).toEqual(union('Dog'));
    expect(kept.requestBodyContents).toBeUndefined();
  });

  it('keeps the two lists of media types aligned when the first entry is dropped', () => {
    const json = union('Cat', 'Bird');
    const xml = union('Dog', 'Cat');
    const input = api(
      op('post', '/pets', {
        requestBody: json,
        requestBodyEncoding: 'json',
        requestBodyContentType: JSON_TYPE,
        requestBodyContentTypes: [JSON_TYPE, 'text/csv', XML_TYPE],
        requestBodyContents: [
          { contentType: JSON_TYPE, type: json },
          { contentType: 'text/csv', type: union('Bird') },
          { contentType: XML_TYPE, type: xml },
        ],
      }),
    );
    const kept = opAt(narrow(input).spec);
    expect(mediaTypes(kept)).toEqual([XML_TYPE]);
    expect(kept.requestBodyContents?.[0].type).toEqual(union('Dog'));
    expect(primary(kept)).toBe('(none)');
  });

  it('drops an entry that refers to a union component without a variant, wherever it stands', () => {
    const empty = model('Nothing', { variants: [], compositionKind: 'oneOf' });
    for (const [first, second] of [
      [JSON_TYPE, FORM_TYPE],
      [FORM_TYPE, JSON_TYPE],
    ]) {
      const nothing = ref('Nothing');
      const pets = union('Dog', 'Bird');
      const entries = [
        { contentType: first, type: nothing },
        { contentType: second, type: pets },
      ];
      const forJson = first === JSON_TYPE ? nothing : pets;
      const input = api(
        op('post', '/pets', {
          requestBody: forJson,
          requestBodyEncoding: 'json',
          requestBodyContentType: JSON_TYPE,
          requestBodyContentTypes: [first, second],
          requestBodyContents: entries,
        }),
        [empty],
      );
      const { spec } = narrow(input);
      expect(mediaTypes(opAt(spec))).toEqual([second]);
      expect(find(spec, 'Nothing')).toEqual(empty);
    }
  });
});

// ---------------------------------------------------------------------------
// What does not change
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#810: what does not change, OpenAPI %s', (openapi) => {
  it('does not keep an operation with no marked variant in any media type', async () => {
    for (const content of [
      { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('CatOrBird') },
      { [JSON_TYPE]: schemaRef('Pet'), [FORM_TYPE]: schemaRef('CatOrBird') },
      { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('Pet') },
      { [JSON_TYPE]: schemaRef('Nothing') },
      { [JSON_TYPE]: { type: 'array', items: schemaRef('DogOrBird') } },
      { [XML_TYPE]: schemaRef('CatOrBird') },
      {},
    ]) {
      const { spec } = narrow(await parse(petsDoc({ openapi, content })));
      expect(spec.services).toEqual([]);
    }
  });

  it('keeps every media type of an operation marked as a whole, as written', async () => {
    const content = { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird'), [XML_TYPE]: NO_SCHEMA };
    const input = await parse(petsDoc({ openapi, content, operation: MARK }));
    const { spec } = narrow(input);
    expect(opAt(spec)).toBe(opAt(input));
    expect(spec.models).toEqual(input.models);
  });

  it('keeps `requestBody` where it is when its media type stays', async () => {
    const content = {
      [FORM_TYPE]: schemaRef('DogOrBird'),
      [JSON_TYPE]: schemaRef('DogOrPuppy'),
      [XML_TYPE]: schemaRef('CatOrBird'),
    };
    const input = await parse(petsDoc({ openapi, content, requestBody: { required: true, description: 'The pet.' } }));
    const { spec } = narrow(input);
    const kept = opAt(spec);
    expect(primary(kept)).toBe(`${JSON_TYPE} (json)`);
    expect(mediaTypes(kept)).toEqual([FORM_TYPE, JSON_TYPE]);
    expect(kept.requestBodyRequired).toBe(true);
    expect(kept.requestBodyDescription).toBe('The pet.');
  });

  it('leaves a body that is not a union as written beside a narrowed body, in either place', async () => {
    const beside = async (content: Content): Promise<string[]> =>
      bodies(narrow(await parse(petsDoc({ openapi, content }))).spec);
    expect(await beside({ [JSON_TYPE]: schemaRef('DogOrBird'), [FORM_TYPE]: schemaRef('Pet') })).toEqual([
      `POST /pets: ${JSON_TYPE}: DogOrBird (Dog); ${FORM_TYPE}: Pet`,
    ]);
    // Before the fix this operation was not on the surface.
    expect(await beside({ [JSON_TYPE]: schemaRef('Pet'), [FORM_TYPE]: schemaRef('DogOrBird') })).toEqual([
      `POST /pets: ${JSON_TYPE}: Pet; ${FORM_TYPE}: DogOrBird (Dog)`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#810: left as it is, OpenAPI %s', (openapi) => {
  const content = {
    [JSON_TYPE]: { description: 'A cat or a bird.', ...oneOf('Cat', 'Bird') },
    [FORM_TYPE]: { description: 'A dog or a bird.', ...oneOf('Dog', 'Bird') },
  };

  it('reads the doc text of the schema that stays when the body has no description of its own', async () => {
    // Follow-up F10: each entry of `requestBodyContents` holds the doc text of its media type
    // (`RequestBodyContent.description`), so the text follows `requestBody`. Before, the
    // operation kept "A cat or a bird.", the text of the dropped schema. The document without
    // the JSON media type gives "A dog or a bird.".
    const { spec } = narrow(await parse(petsDoc({ openapi, content })));
    expect(opAt(spec).requestBodyDescription).toBe('A dog or a bird.');
    const byHand = narrow(await parse(petsDoc({ openapi, content: without(content, [JSON_TYPE]) })));
    expect(opAt(byHand.spec).requestBodyDescription).toBe('A dog or a bird.');
    // The description of the Request Body Object itself is the same in the two.
    const own = { requestBody: { description: 'The pet to add.' } };
    const withOwn = narrow(await parse(petsDoc({ openapi, content, ...own })));
    expect(opAt(withOwn.spec).requestBodyDescription).toBe('The pet to add.');
  });

  it('moves a query parameter that only the dropped body declares back to `queryParams`', async () => {
    // `Cat` and `Bird` declare `indoor`; `Dog` does not. The parser reads the body-owned names from
    // the schema that `requestBody` is read from, so the document without the JSON media type has
    // `indoor` in `queryParams`. Follow-up F11: the run reads the names again from the body that
    // stays. Before, `indoor` stayed in `bodyOwnedQueryParams`, and `queryParams` was empty.
    const indoor = { type: 'object', properties: { kind: { type: 'string' }, indoor: { type: 'boolean' } } };
    const doc = (written: Content) =>
      petsDoc({
        openapi,
        content: written,
        operation: { parameters: [{ name: 'indoor', in: 'query', schema: { type: 'boolean' } }] },
        schemas: { Cat: indoor, Bird: indoor },
      });
    const refs = { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') };
    const kept = opAt(narrow(await parse(doc(refs))).spec);
    expect(kept.bodyOwnedQueryParams).toBeUndefined();
    expect(kept.queryParams.map((p) => p.name)).toEqual(['indoor']);
    const byHand = opAt(narrow(await parse(doc(without(refs, [JSON_TYPE])))).spec);
    expect(byHand.queryParams.map((p) => p.name)).toEqual(['indoor']);
  });

  it('keeps the names that the parser gives the inline variants of a media type outside `requestBody`', async () => {
    // The parser names an inline schema of the form body after the media type when another media
    // type is `requestBody`. The document without the JSON media type names the same variant
    // `CreatePetRequest`.
    const inline = (kind: string, extra: Record<string, unknown> = {}) => ({
      type: 'object',
      properties: { kind: { type: 'string', enum: [kind] } },
      ...extra,
    });
    const written = {
      [JSON_TYPE]: oneOf('Cat', 'Bird'),
      [FORM_TYPE]: { oneOf: [inline('dog', MARK), inline('bird')] },
    };
    const { spec } = narrow(await parse(petsDoc({ openapi, content: written })));
    expect(bodies(spec)).toEqual([`POST /pets: ${FORM_TYPE}: inline (CreatePetApplicationXWwwFormUrlencodedRequest)`]);
    expect(primary(opAt(spec))).toBe(`${FORM_TYPE} (form-urlencoded)`);
    const byHand = narrow(await parse(petsDoc({ openapi, content: without(written, [JSON_TYPE]) })));
    expect(bodies(byHand.spec)).toEqual([`POST /pets: ${FORM_TYPE}: inline (CreatePetRequest)`]);
  });

  it('removes the variant of a parameter group that needs a field of the dropped body', async () => {
    // `x-mutually-exclusive-body-groups` is typed from the schema that `requestBody` is read from:
    // `indoor` is a boolean of `Cat`. The document without the JSON media type finds no `indoor`
    // in the form body, and the parser types it as a string, with a warning. Follow-up F11: the
    // body that stays has no field `indoor`, so the variant `cat` of the group leaves, and the
    // group with it. Before, the member stayed a boolean on the surface of the document, and a
    // string on the surface of the document without the JSON media type.
    const doc = (written: Content) =>
      petsDoc({
        openapi,
        content: written,
        operation: {
          'x-mutually-exclusive-body-groups': { pet: { optional: false, variants: { cat: ['indoor'] } } },
        },
        schemas: { Cat: { type: 'object', properties: { indoor: { type: 'boolean' } } } },
      });
    const refs = { [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: schemaRef('DogOrBird') };
    const typeOfIndoor = (o: Operation): string => show(o.parameterGroups?.[0].variants[0].parameters[0].type, []);
    expect(opAt(narrow(await parse(doc(refs))).spec).parameterGroups).toBeUndefined();
    const byHand = await parse(doc(without(refs, [JSON_TYPE])));
    expect(typeOfIndoor(opAt(byHand))).toBe('string');
    expect(opAt(narrow(byHand).spec).parameterGroups).toBeUndefined();
  });

  it('reads a JSON entry whose schema says nothing as `requestBody`, and not a JSON entry without a schema', async () => {
    const written = (plusJson: unknown): Content => ({
      [JSON_TYPE]: schemaRef('CatOrBird'),
      'application/vnd.pet+json': plusJson,
      [FORM_TYPE]: schemaRef('DogOrBird'),
    });
    // Without a schema the parser does not read the entry either: the run agrees with it.
    const none = opAt(narrow(await parse(petsDoc({ openapi, content: written(NO_SCHEMA) }))).spec);
    expect(primary(none)).toBe(`${FORM_TYPE} (form-urlencoded)`);
    // With a schema that says nothing, the parser reads it in the document without the JSON media
    // type. Follow-up F10: the entry says that it declares a schema
    // (`RequestBodyContent.untypedSchema`), so the run reads it too. Before, the two entries had
    // one type and no flag in the IR, and the run read the form body.
    const empty = opAt(narrow(await parse(petsDoc({ openapi, content: written({}) }))).spec);
    expect(primary(empty)).toBe('application/vnd.pet+json (json)');
    expect(mediaTypes(empty)).toEqual(['application/vnd.pet+json', FORM_TYPE]);
    const byHand = opAt(narrow(await parse(petsDoc({ openapi, content: without(written({}), [JSON_TYPE]) }))).spec);
    expect(primary(byHand)).toBe('application/vnd.pet+json (json)');
  });
});
