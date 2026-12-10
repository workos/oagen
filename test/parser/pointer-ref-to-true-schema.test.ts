import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec, type OpenApiDocument } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import { componentSchemaOf, type SchemaObject } from '../../src/parser/schemas.js';
import {
  LANDS_ON_TRUE,
  pointerModelIdentity,
  pointerReadThrough,
  pointerSteps,
  pointerTypesAsArray,
  pointerTypesAsModel,
  pointerTypesAsUnknown,
} from '../../src/parser/schema-pointers.js';
import { schemaAtPointer, schemaRefTarget, schemaRefValue } from '../../src/parser/schema-refs.js';
import type { ApiSpec, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #788: a JSON Pointer `$ref` to a schema written `true`
 * (`#/components/schemas/Widget/properties/extra` over `extra: true`).
 * Before, the parser read it as a pointer that leads nowhere.
 * `schemaAtPointer` gave no schema for a boolean. The settle of the site
 * then reported `Unresolved schema $ref … no schema at that pointer`. Each
 * reader that follows a `$ref` read the pointer as a `$ref` that it could
 * not follow: `{ allOf: [{ type: 'string' }, <pointer>] }` was `unknown`.
 * `true` written there, and a `$ref` to a component `Any: true`, are
 * `string`.
 *
 * `true` is a schema: it admits every instance. The one walk that every
 * reader of a schema `$ref` uses (`schemaAtPointer`) now gives `true` for
 * a pointer that lands on `true`. It gives the same answer for a `$ref`
 * that names a component written `true`. Thus the parser reads the pointer
 * as it reads `{ $ref: '#/components/schemas/Any' }` over `Any: true`, at
 * every site: the same IR, no warning, and `oagen diff` between the two
 * spellings reports nothing. That twin is the oracle of each table below.
 *
 * The parser reads `false` as before: a property written `false` is no
 * field, and a pointer to it names no schema. It reads a value that is no
 * schema as before too.
 */

/** One directory for every document this file writes, each under a name of its own. */
let root: string | undefined;
let documents = 0;
afterAll(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
}, 60_000);

let warn: MockInstance;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

type Doc = Record<string, unknown>;

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  root ??= await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-788-'));
  const file = path.join(root, `${documents++}-${name}`);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** What a document parses to, with the warnings the parse printed. */
interface Reading {
  spec: ApiSpec;
  warnings: string[];
}
async function read(doc: unknown): Promise<Reading> {
  const before = warn.mock.calls.length;
  const spec = await parseSpec(await writeDoc(doc));
  return { spec, warnings: warn.mock.calls.slice(before).map(([message]) => String(message)) };
}
/**
 * Reads `doc` without the bundler. The bundler rejects a `$ref` that it
 * cannot resolve: a pointer that continues below `true`, a pointer that
 * leads back to itself. `transformSpec` writes the document, as a hook
 * does.
 */
async function readUnbundled(doc: Doc): Promise<Reading> {
  const before = warn.mock.calls.length;
  const stub = await writeDoc({ openapi: doc['openapi'], info: doc['info'], paths: {} });
  const spec = await parseSpec(stub, { transformSpec: (): OpenApiDocument => structuredClone(doc) });
  return { spec, warnings: warn.mock.calls.slice(before).map(([message]) => String(message)) };
}

/** `oagen diff --old <old> --new <new>`: the exit code it ends with. */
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

/**
 * The oracle: `first` and `second` are one document for the parser. They
 * parse to one IR and print the same warnings, and `diffSpecs` reports no
 * change between them in the two directions.
 */
async function expectTwins(first: unknown, second: unknown, label = ''): Promise<Reading> {
  const [one, other] = [await read(first), await read(second)];
  expect(one.spec, label).toEqual(other.spec);
  expect(one.warnings, label).toEqual(other.warnings);
  expect(diffSpecs(one.spec, other.spec).changes, label).toEqual([]);
  expect(diffSpecs(other.spec, one.spec).changes, label).toEqual([]);
  return one;
}

/** `value` where a schema goes, as a document may write it. */
const written = (value: unknown): SchemaObject => value as SchemaObject;

const P = '#/components/schemas/';
const ref = (name: string) => ({ $ref: `${P}${name}` });
/** A JSON Pointer `$ref` deeper into a component. */
const at = (pointer: string) => ({ $ref: `${P}${pointer}` });
/** The twin of every pointer here: a `$ref` to the component `Any: true`. */
const ANY = ref('Any');
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const string = { type: 'string' };
const info = { title: 'Repro', version: '1.0.0' };

const VERSIONS = ['3.1.0', '3.0.3'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
type Version = (typeof VERSIONS)[number];

// ---------------------------------------------------------------------------
// Rendering

const show = (type: TypeRef | undefined): string => {
  if (type === undefined) return 'none';
  switch (type.kind) {
    case 'primitive':
      return type.type;
    case 'array':
      return `${show(type.items)}[]`;
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return JSON.stringify(type.value);
    case 'union':
      return `(${type.variants.map(show).join(' | ')})`;
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'map':
      return `map<${show(type.valueType)}>`;
  }
};

/** The `getNote` operation as most documents here write it. A rendering leaves it out, because it adds nothing. */
const PLAIN_OPERATION = 'getNote(path noteId: string) -> Note';

/** One line for a parsed document: its models with their fields, then its operations and webhooks. */
function render(spec: ApiSpec, hide: (name: string) => boolean = () => false): string {
  const models = spec.models
    .filter((model) => !hide(model.name))
    .map((model) => {
      const fields = model.fields.map((field) => `${field.name}${field.required ? '' : '?'}: ${show(field.type)}`);
      const union = model.variants ? ` = ${model.compositionKind}(${model.variants.map(show).join(' | ')})` : '';
      const mapping = model.discriminator ? ` by ${JSON.stringify(model.discriminator.mapping)}` : '';
      return `${model.name} { ${fields.join(', ')} }${union}${mapping}`;
    });
  const operations = spec.services
    .flatMap((service) => service.operations)
    .map((op) => {
      const params = [
        ...op.pathParams.map((p) => `path ${p.name}: ${show(p.type)}`),
        ...op.queryParams.map((p) => `query ${p.name}: ${show(p.type)}`),
        ...op.headerParams.map((p) => `header ${p.name}: ${show(p.type)}`),
        ...(op.cookieParams ?? []).map((p) => `cookie ${p.name}: ${show(p.type)}`),
      ];
      const body = op.requestBody ? ` body ${show(op.requestBody)}` : '';
      const headers = op.responseHeaders?.length
        ? ` headers[${op.responseHeaders.map((h) => `${h.name}: ${show(h.type)}`).join(', ')}]`
        : '';
      const errors = op.errors.length ? ` errors[${op.errors.map((e) => `${e.statusCode}: ${show(e.type)}`)}]` : '';
      const page = op.pagination ? ` paged ${op.pagination.strategy} of ${show(op.pagination.itemType)}` : '';
      const callbacks = (op.callbacks ?? []).map((callback) => ` callback body ${show(callback.requestBody)}`).join('');
      return `${op.name}(${params.join(', ')})${body} -> ${show(op.response)}${headers}${errors}${page}${callbacks}`;
    })
    .filter((line) => line !== PLAIN_OPERATION);
  const webhooks = (spec.webhooks ?? []).map((hook) => `webhook ${hook.name} body ${show(hook.requestBody)}`);
  return [...models, ...operations, ...webhooks].join('; ');
}

/** A reading on one line: the document, then each warning without its prefix. */
const line = ({ spec, warnings }: Reading, hide?: (name: string) => boolean): string =>
  [render(spec, hide), ...warnings.map((warning) => `!! ${warning.replace('[oagen] Warning: ', '')}`)].join(' ');

// ---------------------------------------------------------------------------
// Documents

const noteResponse = { '200': { description: 'OK', ...json(ref('Note')) } };
const pathParameters = [{ name: 'noteId', in: 'path', required: true, schema: string }];
/** `GET /notes/{noteId}` (`getNote`) returning `Note`, as the issue writes it. */
const getNote = (more: Doc = {}): Doc => ({
  '/notes/{noteId}': { get: { operationId: 'getNote', parameters: pathParameters, responses: noteResponse, ...more } },
});
interface Parts {
  schemas: Doc;
  paths?: Doc;
  webhooks?: Doc;
}
const document = (openapi: Version, { schemas, paths, webhooks }: Parts): Doc => ({
  openapi,
  info,
  paths: paths ?? getNote(),
  ...(webhooks ? { webhooks } : {}),
  components: { schemas: { Any: true, Never: false, ...schemas } },
});
const object = (properties: Doc, more: Doc = {}) => ({ type: 'object', properties, ...more });
/** `Note` with `name` and the given properties. */
const note = (properties: Doc, more: Doc = {}): Doc => ({ Note: object({ name: string, ...properties }, more) });
/** The models that the tables leave out of a rendering: the target of the pointer, and the models built below it. */
const TARGETS = (name: string): boolean =>
  ['Widget', 'Base', 'BoxV2', 'PetOwner', 'Elsewhere', 'Second'].includes(name) || name.startsWith('Target');
const hiding =
  (...names: string[]) =>
  (name: string): boolean =>
    TARGETS(name) || names.includes(name);

// ---------------------------------------------------------------------------

describe.each(VERSIONS)("#788 the issue's documents, OpenAPI %s", (openapi) => {
  const Widget = object({ extra: true });
  const pointer = at('Widget/properties/extra');
  const issue = (body: unknown, items: unknown, widget: Doc = { Widget }): Doc =>
    document(openapi, { schemas: { ...widget, Note: object({ body, tags: { type: 'array', items } }) } });

  it('types the site `unknown`, as before, and prints nothing', async () => {
    const reading = await read(issue(pointer, pointer));
    expect(render(reading.spec, TARGETS)).toBe('Note { body?: unknown, tags?: unknown[] }');
    // On main: `Unresolved schema $ref "#/components/schemas/Widget/properties/extra" in Note.body: no schema at
    // that pointer — typing the site as unknown`, and the same for `Note.tags`.
    expect(reading.warnings).toEqual([]);
  });

  it("reads a pointer with `~1` and `~0` to a property `'~any': true` of a component `'Box/v2'` alike", async () => {
    const escaped = at('Box~1v2/properties/~0any');
    const reading = await read(issue(escaped, escaped, { 'Box/v2': object({ '~any': true }) }));
    expect(render(reading.spec, TARGETS)).toBe('Note { body?: unknown, tags?: unknown[] }');
    expect(reading.warnings).toEqual([]);
  });

  it('is one document with `true` written there, and with a `$ref` to `Any: true`: `oagen diff` exits 0', async () => {
    for (const [label, twin] of [
      ['`true` written there', issue(true, true)],
      ['a `$ref` to `Any: true`', issue(ANY, ANY)],
    ] as const) {
      const reading = await expectTwins(issue(pointer, pointer), twin, label);
      expect(reading.warnings, label).toEqual([]);
      expect(await diffExit(issue(pointer, pointer), twin), label).toBe(0);
      expect(await diffExit(twin, issue(pointer, pointer)), label).toBe(0);
    }
  });

  it('prints nothing for `additionalProperties` written as the pointer with a keyword beside it', async () => {
    // The last document of the issue. In an OAS 3.1 document, the keyword beside the `$ref` keeps it a reference
    // (#777): a schema with a keyword. The model thus has its catch-all field, typed from the pointer. An OAS 3.0
    // document reads nothing beside a `$ref`. There, the pointer is the `true` that it names, and gives no field.
    const described = (additionalProperties: unknown): Doc =>
      document(openapi, { schemas: { Widget, Note: object({ name: string }, { additionalProperties }) } });
    const reading = await expectTwins(
      described({ ...pointer, description: 'Extra keys.' }),
      described({ ...ANY, description: 'Extra keys.' }),
    );
    expect(render(reading.spec, TARGETS)).toBe(
      openapi === '3.1.0' ? 'Note { name?: string, additionalProperties?: map<unknown> }' : 'Note { name?: string }',
    );
    expect(reading.warnings).toEqual([]);
    // The pointer with nothing beside it is the `true` that it names, in the two versions (#777).
    const bare = await expectTwins(described(pointer), described(true));
    expect(render(bare.spec, TARGETS)).toBe('Note { name?: string }');
    expect(bare.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Every step a pointer can end with on `true`

/** The components that hold `landing`, and the pointer that names it. */
interface Step {
  schemas: (landing: unknown) => Doc;
  pointer: string;
}
const withId = (more: Doc = {}) => object({ id: string }, more);
/** `{ [name]: value }`, for a keyword an object literal is not to spell (`then`). */
const keyword = (name: string, value: unknown): Doc => ({ [name]: value });
/** Pointers that end at a place where a schema stands. Each resolves when `true` is written there. */
const STEPS: Record<string, Step> = {
  'properties/extra': {
    schemas: (L) => ({ Target: object({ id: string, extra: L }) }),
    pointer: 'Target/properties/extra',
  },
  'properties/extra (required)': {
    schemas: (L) => ({ Target: object({ id: string, extra: L }, { required: ['extra'] }) }),
    pointer: 'Target/properties/extra',
  },
  items: { schemas: (L) => ({ Target: { type: 'array', items: L } }), pointer: 'Target/items' },
  'items (no type)': { schemas: (L) => ({ Target: { items: L } }), pointer: 'Target/items' },
  'prefixItems/0': {
    schemas: (L) => ({ Target: { type: 'array', prefixItems: [L, string] } }),
    pointer: 'Target/prefixItems/0',
  },
  'allOf/0 (beside an object member)': {
    schemas: (L) => ({ Target: { allOf: [L, withId()] } }),
    pointer: 'Target/allOf/0',
  },
  'allOf/1 (beside a string member)': {
    schemas: (L) => ({ Target: { allOf: [string, L] } }),
    pointer: 'Target/allOf/1',
  },
  'allOf/1 (after a `$ref` member)': {
    schemas: (L) => ({ Base: withId(), Target: { allOf: [ref('Base'), L] } }),
    pointer: 'Target/allOf/1',
  },
  'oneOf/0': { schemas: (L) => ({ Target: { oneOf: [L, string] } }), pointer: 'Target/oneOf/0' },
  'oneOf/0 (of a field)': {
    schemas: (L) => ({ Target: object({ choice: { oneOf: [L, string] } }) }),
    pointer: 'Target/properties/choice/oneOf/0',
  },
  'anyOf/1': { schemas: (L) => ({ Target: { anyOf: [string, L] } }), pointer: 'Target/anyOf/1' },
  not: { schemas: (L) => ({ Target: withId({ not: L }) }), pointer: 'Target/not' },
  'additionalProperties (a map)': {
    schemas: (L) => ({ Target: { type: 'object', additionalProperties: L } }),
    pointer: 'Target/additionalProperties',
  },
  'additionalProperties (beside properties)': {
    schemas: (L) => ({ Target: withId({ additionalProperties: L }) }),
    pointer: 'Target/additionalProperties',
  },
  'additionalProperties (beside a pattern)': {
    schemas: (L) => ({ Target: { type: 'object', patternProperties: { '^x-': string }, additionalProperties: L } }),
    pointer: 'Target/additionalProperties',
  },
  "additionalProperties (a field's map)": {
    schemas: (L) => ({ Target: object({ labels: { type: 'object', additionalProperties: L } }) }),
    pointer: 'Target/properties/labels/additionalProperties',
  },
  'patternProperties/^x- (a map)': {
    schemas: (L) => ({ Target: { type: 'object', patternProperties: { '^x-': L } } }),
    pointer: 'Target/patternProperties/^x-',
  },
  'patternProperties/^x- (beside properties)': {
    schemas: (L) => ({ Target: withId({ patternProperties: { '^x-': L } }) }),
    pointer: 'Target/patternProperties/^x-',
  },
  'patternProperties/^n- (the second pattern)': {
    schemas: (L) => ({ Target: { type: 'object', patternProperties: { '^x-': string, '^n-': L } } }),
    pointer: 'Target/patternProperties/^n-',
  },
  unevaluatedProperties: {
    schemas: (L) => ({ Target: withId({ unevaluatedProperties: L }) }),
    pointer: 'Target/unevaluatedProperties',
  },
  unevaluatedItems: {
    schemas: (L) => ({ Target: { type: 'array', items: string, unevaluatedItems: L } }),
    pointer: 'Target/unevaluatedItems',
  },
  additionalItems: {
    schemas: (L) => ({ Target: { type: 'array', items: string, additionalItems: L } }),
    pointer: 'Target/additionalItems',
  },
  contains: { schemas: (L) => ({ Target: { type: 'array', items: string, contains: L } }), pointer: 'Target/contains' },
  propertyNames: { schemas: (L) => ({ Target: withId({ propertyNames: L }) }), pointer: 'Target/propertyNames' },
  if: { schemas: (L) => ({ Target: withId({ if: L }) }), pointer: 'Target/if' },
  'then (after an `if`)': {
    schemas: (L) => ({ Target: withId({ if: {}, ...keyword('then', L) }) }),
    pointer: 'Target/then',
  },
  else: { schemas: (L) => ({ Target: withId({ if: {}, else: L }) }), pointer: 'Target/else' },
  'dependentSchemas/id': {
    schemas: (L) => ({ Target: withId({ dependentSchemas: { id: L } }) }),
    pointer: 'Target/dependentSchemas/id',
  },
  '$defs/x': { schemas: (L) => ({ Target: withId({ $defs: { x: L } }) }), pointer: 'Target/$defs/x' },
  'definitions/x': { schemas: (L) => ({ Target: withId({ definitions: { x: L } }) }), pointer: 'Target/definitions/x' },
  // Deeper pointers.
  'properties/inner/properties/extra': {
    schemas: (L) => ({ Target: object({ inner: object({ extra: L }) }) }),
    pointer: 'Target/properties/inner/properties/extra',
  },
  'properties/list/items': {
    schemas: (L) => ({ Target: object({ list: { type: 'array', items: L } }) }),
    pointer: 'Target/properties/list/items',
  },
  'items/properties/extra': {
    schemas: (L) => ({ Target: { type: 'array', items: object({ extra: L }) } }),
    pointer: 'Target/items/properties/extra',
  },
  'allOf/1/properties/extra': {
    schemas: (L) => ({ Base: withId(), Target: { allOf: [ref('Base'), object({ extra: L })] } }),
    pointer: 'Target/allOf/1/properties/extra',
  },
  // Through a step where the settle types nothing, or that it refuses. The schema that the `$ref` names is the same.
  'not/properties/extra': {
    schemas: (L) => ({ Target: withId({ not: object({ extra: L }) }) }),
    pointer: 'Target/not/properties/extra',
  },
  '$defs/x/properties/extra': {
    schemas: (L) => ({ Target: withId({ $defs: { x: object({ extra: L }) } }) }),
    pointer: 'Target/$defs/x/properties/extra',
  },
  'prefixItems/0/properties/extra': {
    schemas: (L) => ({ Target: { type: 'array', prefixItems: [object({ extra: L })] } }),
    pointer: 'Target/prefixItems/0/properties/extra',
  },
  'oneOf/1/properties/extra (through the `null` variant)': {
    schemas: (L) => ({ Target: { oneOf: [string, { type: 'null', properties: { extra: L } }] } }),
    pointer: 'Target/oneOf/1/properties/extra',
  },
  'patternProperties/^x-/properties/extra (a pattern beside properties)': {
    schemas: (L) => ({ Target: withId({ patternProperties: { '^x-': object({ extra: L }) } }) }),
    pointer: 'Target/patternProperties/^x-/properties/extra',
  },
  // Through a schema for which the IR has no fields or items.
  'properties/extra (of a string component)': {
    schemas: (L) => ({ Target: { type: 'string', properties: { extra: L } } }),
    pointer: 'Target/properties/extra',
  },
  'properties/extra (of an enum component)': {
    schemas: (L) => ({ Target: { type: 'string', enum: ['a', 'b'], properties: { extra: L } } }),
    pointer: 'Target/properties/extra',
  },
  'items (of an object component)': { schemas: (L) => ({ Target: withId({ items: L }) }), pointer: 'Target/items' },
  // A property with the name of a keyword is a place where a schema stands.
  'properties/properties': {
    schemas: (L) => ({ Target: object({ properties: L }) }),
    pointer: 'Target/properties/properties',
  },
  'properties/items': { schemas: (L) => ({ Target: object({ items: L }) }), pointer: 'Target/properties/items' },
  'properties/not': { schemas: (L) => ({ Target: object({ not: L }) }), pointer: 'Target/properties/not' },
  'properties/additionalProperties': {
    schemas: (L) => ({ Target: object({ additionalProperties: L }) }),
    pointer: 'Target/properties/additionalProperties',
  },
  'properties/default': { schemas: (L) => ({ Target: object({ default: L }) }), pointer: 'Target/properties/default' },
  'properties/required': {
    schemas: (L) => ({ Target: object({ required: L }) }),
    pointer: 'Target/properties/required',
  },
  '$defs/properties': {
    schemas: (L) => ({ Target: withId({ $defs: { properties: L } }) }),
    pointer: 'Target/$defs/properties',
  },
  // Escaped names.
  'properties/~0any of Box~1v2': {
    schemas: (L) => ({ 'Box/v2': object({ '~any': L }) }),
    pointer: 'Box~1v2/properties/~0any',
  },
  'properties/a%20b of Pet%20Owner': {
    schemas: (L) => ({ 'Pet Owner': object({ 'a b': L }) }),
    pointer: 'Pet%20Owner/properties/a%20b',
  },
  'properties/ (the empty name)': { schemas: (L) => ({ Target: object({ '': L }) }), pointer: 'Target/properties/' },
  'properties/a~1b~0c': { schemas: (L) => ({ Target: object({ 'a/b~c': L }) }), pointer: 'Target/properties/a~1b~0c' },
  'properties/~01 (the name `~1`)': {
    schemas: (L) => ({ Target: object({ '~1': L }) }),
    pointer: 'Target/properties/~01',
  },
};

/** Pointers that name no place where a schema stands, although `true` is written there. Each keeps its report. */
const NO_SCHEMA_POSITIONS: Record<string, Step> = {
  // The value of a keyword.
  nullable: { schemas: (L) => ({ Target: withId({ nullable: L }) }), pointer: 'Target/nullable' },
  deprecated: { schemas: (L) => ({ Target: withId({ deprecated: L }) }), pointer: 'Target/deprecated' },
  readOnly: { schemas: (L) => ({ Target: withId({ readOnly: L }) }), pointer: 'Target/readOnly' },
  uniqueItems: {
    schemas: (L) => ({ Target: { type: 'array', items: string, uniqueItems: L } }),
    pointer: 'Target/uniqueItems',
  },
  const: { schemas: (L) => ({ Target: { const: L } }), pointer: 'Target/const' },
  'enum/0': { schemas: (L) => ({ Target: { enum: [L] } }), pointer: 'Target/enum/0' },
  default: { schemas: (L) => ({ Target: withId({ default: L }) }), pointer: 'Target/default' },
  example: { schemas: (L) => ({ Target: withId({ example: L }) }), pointer: 'Target/example' },
  'x-flag': { schemas: (L) => ({ Target: withId({ 'x-flag': L }) }), pointer: 'Target/x-flag' },
  // A path through data: the tokens have the spelling of keywords, but the value that holds them is no schema.
  'default/properties/extra': {
    schemas: (L) => ({ Target: withId({ default: { properties: { extra: L } } }) }),
    pointer: 'Target/default/properties/extra',
  },
  'example/items': {
    schemas: (L) => ({ Target: { type: 'array', items: string, example: { items: L } } }),
    pointer: 'Target/example/items',
  },
  'examples/0/items': {
    schemas: (L) => ({ Target: { type: 'array', items: string, examples: [{ items: L }] } }),
    pointer: 'Target/examples/0/items',
  },
  'const/properties/extra': {
    schemas: (L) => ({ Target: { const: { properties: { extra: L } } } }),
    pointer: 'Target/const/properties/extra',
  },
  'enum/0/properties/extra': {
    schemas: (L) => ({ Target: { enum: [{ properties: { extra: L } }] } }),
    pointer: 'Target/enum/0/properties/extra',
  },
  'x-ext/properties/extra': {
    schemas: (L) => ({ Target: withId({ 'x-ext': { properties: { extra: L } } }) }),
    pointer: 'Target/x-ext/properties/extra',
  },
  'properties/extra/default': {
    schemas: (L) => ({ Target: object({ extra: { type: 'boolean', default: L } }) }),
    pointer: 'Target/properties/extra/default',
  },
};

/** `site` as `Note.body`, as the items of `Note.tags`, and as the response body of a second operation. */
const threeSites = (openapi: Version, step: Step, landing: unknown, site: unknown): Doc =>
  document(openapi, {
    schemas: { ...step.schemas(landing), Note: object({ body: site, tags: { type: 'array', items: site } }) },
    paths: {
      ...getNote(),
      '/things': { get: { operationId: 'getThing', responses: { '200': { description: 'OK', ...json(site) } } } },
    },
  });
const THREE_SITES = 'Note { body?: unknown, tags?: unknown[] }; getThing() -> unknown';

describe.each(ONE_VERSION)('#788 every step a pointer ends on `true` with, OpenAPI %s', (openapi) => {
  it('resolves at each: `unknown` at a property, array items and a body, nothing printed, one document with its twin', async () => {
    for (const [name, step] of Object.entries(STEPS)) {
      const reading = await expectTwins(
        threeSites(openapi, step, true, at(step.pointer)),
        threeSites(openapi, step, true, ANY),
        name,
      );
      expect(render(reading.spec, TARGETS), name).toBe(THREE_SITES);
      expect(reading.warnings, name).toEqual([]);
    }
  }, 120_000);

  it("keeps the report for a `true` that is no schema: a keyword's value, or a path through data", async () => {
    const lines: string[] = [];
    for (const [name, step] of Object.entries(NO_SCHEMA_POSITIONS)) {
      const reading = await read(threeSites(openapi, step, true, at(step.pointer)));
      expect(render(reading.spec, TARGETS), name).toBe(THREE_SITES);
      expect(reading.warnings, name).toHaveLength(3);
      for (const warning of reading.warnings) {
        expect(warning, name).toContain(`Unresolved schema $ref "${P}${step.pointer}"`);
        expect(warning, name).toContain('no schema at that pointer — typing the site as unknown');
      }
      lines.push(name);
    }
    expect(lines).toHaveLength(Object.keys(NO_SCHEMA_POSITIONS).length);
  }, 120_000);

  it('keeps `false` as it was: no field for a property, `unknown` with the report anywhere else', async () => {
    const step = STEPS['properties/extra']!;
    const reading = await read(threeSites(openapi, step, false, at(step.pointer)));
    // A property written as a `$ref` that leads to `false` declares no property (#746). Thus `body` is no field,
    // with nothing to report. The parser reads array items and a body for a type.
    expect(line(reading, TARGETS)).toMatchInlineSnapshot(
      `"Note { tags?: unknown[] }; getThing() -> unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Note.tags: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Things.getThing.response: no schema at that pointer — typing the site as unknown"`,
    );
    // At the other steps, the parser reports the pointer as on main, at each site that it reads for a type.
    for (const name of [
      'items',
      'not',
      'additionalProperties (a map)',
      'allOf/1 (beside a string member)',
      'oneOf/0',
      '$defs/x',
    ]) {
      const other = await read(threeSites(openapi, STEPS[name]!, false, at(STEPS[name]!.pointer)));
      const reported = other.warnings.filter((warning) =>
        warning.includes(`Unresolved schema $ref "${P}${STEPS[name]!.pointer}"`),
      );
      expect(reported.length, name).toBeGreaterThanOrEqual(2);
      expect(render(other.spec, TARGETS), name).toContain('getThing() -> unknown');
    }
  }, 120_000);

  it('keeps the report for a pointer to a value that is no schema', async () => {
    const step = STEPS['properties/extra']!;
    const lines: string[] = [];
    for (const [name, landing] of [
      ['null', null],
      ['a number', 1.5],
      ['a string', 'x'],
      ['a list', []],
    ] as const) {
      const reading = await read(threeSites(openapi, step, landing, at(step.pointer)));
      lines.push(`${name}: ${line(reading, TARGETS)}`);
      expect(reading.warnings.length, name).toBeGreaterThan(0);
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "null: Note { tags?: unknown[] }; getThing() -> unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Note.tags: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Things.getThing.response: no schema at that pointer — typing the site as unknown
      a number: Note { body?: unknown, tags?: unknown[] }; getThing() -> unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Note.body: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Note.tags: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Things.getThing.response: no schema at that pointer — typing the site as unknown
      a string: Note { body?: unknown, tags?: unknown[] }; getThing() -> unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Note.body: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Note.tags: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Things.getThing.response: no schema at that pointer — typing the site as unknown
      a list: Note { body?: unknown, tags?: unknown[] }; getThing() -> unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Note.body: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Note.tags: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Target/properties/extra" in Things.getThing.response: no schema at that pointer — typing the site as unknown"
    `);
  }, 120_000);

  it('keeps the report for a pointer to a keyword that holds no schema (`required`, `type`)', async () => {
    const reading = await read(
      document(openapi, {
        schemas: {
          Widget: object({ extra: true }, { required: ['extra'] }),
          Note: object({ body: at('Widget/required'), tags: { type: 'array', items: at('Widget/type') } }),
        },
      }),
    );
    expect(line(reading, TARGETS)).toMatchInlineSnapshot(
      `"Note { body?: unknown, tags?: unknown[] } !! Unresolved schema $ref "#/components/schemas/Widget/required" in Note.body: no schema at that pointer — typing the site as unknown !! Unresolved schema $ref "#/components/schemas/Widget/type" in Note.tags: no schema at that pointer — typing the site as unknown"`,
    );
  });

  it('names nothing with a pointer that goes on below `true`, which the bundler rejects', async () => {
    const below = document(openapi, {
      schemas: {
        Widget: object({ extra: true }),
        Note: object({ body: at('Widget/properties/extra/properties/deep') }),
      },
    });
    await expect(read(below)).rejects.toThrow("Can't resolve $ref");
    // `transformSpec` gets it to the parser, which reports it as before.
    expect(line(await readUnbundled(below), TARGETS)).toMatchInlineSnapshot(
      `"Note { body?: unknown } !! Unresolved schema $ref "#/components/schemas/Widget/properties/extra/properties/deep" in Note.body: no schema at that pointer — typing the site as unknown"`,
    );
  });

  it('ends a chain of pointers that leads back to itself, with the report it had', async () => {
    // A pointer to a property that is a pointer back. The bundler rejects it, so `transformSpec` writes it.
    // Each reader that follows a `$ref` follows an `allOf` member that is such a pointer, and each reader
    // stops.
    const cycle = document(openapi, {
      schemas: {
        Left: object({ over: at('Right/properties/back'), open: true }),
        Right: object({ back: at('Left/properties/over') }),
        Note: object({
          body: at('Left/properties/over'),
          typed: { allOf: [string, at('Left/properties/over')] },
          fine: { allOf: [string, at('Left/properties/open')] },
        }),
      },
    });
    const reading = await readUnbundled(cycle);
    expect(render(reading.spec, hiding('Left', 'Right'))).toMatchInlineSnapshot(
      `"Note { body?: unknown, typed?: unknown, fine?: string }"`,
    );
    expect(reading.warnings.every((warning) => warning.includes('Circular schema $ref chain'))).toBe(true);
    expect(reading.warnings.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// The #767 tie: `additionalProperties` written as a `$ref`

describe.each(ONE_VERSION)(
  '#788 a pointer that ends at an `additionalProperties` that names `true`, OpenAPI %s',
  (openapi) => {
    /** The spellings of `true` an `additionalProperties` can be written with (#767), and the components each needs. */
    const spellings: ReadonlyArray<readonly [string, unknown, Doc]> = [
      ['`true`', true, {}],
      ['a `$ref` to `Any: true`', ANY, {}],
      ['a `$ref` to an alias of it', ref('AnyAlias'), { AnyAlias: ANY }],
      ['a JSON Pointer to another `true`', at('Elsewhere/properties/open'), { Elsewhere: object({ open: true }) }],
    ];
    const holders = [
      'additionalProperties (a map)',
      'additionalProperties (beside properties)',
      'additionalProperties (beside a pattern)',
    ];

    it('ends on `true` for each spelling, as it does for `true` written there (#767): `unknown`, nothing printed', async () => {
      for (const holder of holders) {
        const step = STEPS[holder]!;
        for (const [label, landing, schemas] of spellings) {
          const build = (site: unknown): Doc => {
            const doc = threeSites(openapi, step, landing, site);
            const components = doc['components'] as { schemas: Doc };
            return { ...doc, components: { schemas: { ...components.schemas, ...schemas } } };
          };
          const reading = await expectTwins(build(at(step.pointer)), build(ANY), `${holder}: ${label}`);
          expect(render(reading.spec, TARGETS), `${holder}: ${label}`).toBe(THREE_SITES);
          expect(reading.warnings, `${holder}: ${label}`).toEqual([]);
        }
      }
    }, 120_000);

    it('keeps what a `$ref` to `false`, to `{}` and to a number end on', async () => {
      const lines: string[] = [];
      for (const holder of holders) {
        const step = STEPS[holder]!;
        for (const [label, landing, schemas] of [
          ['`false`', false, {}],
          ['a `$ref` to `false`', ref('Never'), {}],
          ['a `$ref` to `{}`', ref('Empty'), { Empty: {} }],
          ['a `$ref` to `1.5`', ref('Number'), { Number: 1.5 }],
        ] as const) {
          const doc = threeSites(openapi, step, landing, at(step.pointer));
          const components = doc['components'] as { schemas: Doc };
          const reading = await read({ ...doc, components: { schemas: { ...components.schemas, ...schemas } } });
          const said = [...new Set(reading.warnings.map((warning) => warning.split(': ').slice(2).join(': ')))];
          lines.push(`${holder}, ${label}: ${said.join(' && ') || '(no warning)'}`);
        }
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "additionalProperties (a map), \`false\`: no schema at that pointer — typing the site as unknown
      additionalProperties (a map), a \`$ref\` to \`false\`: model "Target" is no map to read "additionalProperties" from — typing the site as unknown
      additionalProperties (a map), a \`$ref\` to \`{}\`: model "Target" is no map to read "additionalProperties" from — typing the site as unknown
      additionalProperties (a map), a \`$ref\` to \`1.5\`: no schema at that pointer — typing the site as unknown
      additionalProperties (beside properties), \`false\`: no schema at that pointer — typing the site as unknown
      additionalProperties (beside properties), a \`$ref\` to \`false\`: no schema at that pointer — typing the site as unknown
      additionalProperties (beside properties), a \`$ref\` to \`{}\`: the values are typed from another schema than "additionalProperties" — typing the site as unknown
      additionalProperties (beside properties), a \`$ref\` to \`1.5\`: no schema at that pointer — typing the site as unknown
      additionalProperties (beside a pattern), \`false\`: no schema at that pointer — typing the site as unknown
      additionalProperties (beside a pattern), a \`$ref\` to \`false\`: no schema at that pointer — typing the site as unknown
      additionalProperties (beside a pattern), a \`$ref\` to \`{}\`: model "Target" is no map to read "additionalProperties" from — typing the site as unknown
      additionalProperties (beside a pattern), a \`$ref\` to \`1.5\`: no schema at that pointer — typing the site as unknown"
    `);
    }, 120_000);
  },
);

// ---------------------------------------------------------------------------
// Every site the `$ref` can stand at

/** The document's parts for the schema `S` written at the site; `undefined` where the version has no such site. */
type Site = (S: unknown, openapi: Version) => Parts | undefined;
const besideRef = (S: unknown, more: Doc): Doc => ({ ...(S as Doc), ...more });
const kind = (value: string) => object({ kind: { type: 'string', enum: [value] } }, { required: ['kind'] });
const nullableString = (openapi: Version) =>
  openapi === '3.0.3' ? { type: 'string', nullable: true } : { type: ['string', 'null'] };
const SITES: Record<string, Site> = {
  'a property': (S) => ({ schemas: note({ body: S }) }),
  'a required property': (S) => ({ schemas: note({ body: S }, { required: ['body'] }) }),
  'a property, a description beside the `$ref`': (S) => ({
    schemas: note({ body: besideRef(S, { description: 'A body.' }) }),
  }),
  'a property, `maxLength` beside the `$ref`': (S) => ({ schemas: note({ body: besideRef(S, { maxLength: 3 }) }) }),
  'a property, a `type` beside the `$ref`': (S) => ({ schemas: note({ body: besideRef(S, { type: 'string' }) }) }),
  'array items': (S) => ({ schemas: note({ tags: { type: 'array', items: S } }) }),
  "an array component's items": (S) => ({
    schemas: { ...note({ list: ref('List') }), List: { type: 'array', items: S } },
  }),
  'a `prefixItems` entry': (S) => ({ schemas: note({ pair: { type: 'array', prefixItems: [S, string] } }) }),
  'map values': (S) => ({ schemas: note({ labels: { type: 'object', additionalProperties: S } }) }),
  'map values beside a pattern': (S) => ({
    schemas: note({ labels: { type: 'object', patternProperties: { '^x-': string }, additionalProperties: S } }),
  }),
  'map values, a description beside the `$ref`': (S) => ({
    schemas: note({ labels: { type: 'object', additionalProperties: besideRef(S, { description: 'Extra keys.' }) } }),
  }),
  "a map component's values": (S) => ({
    schemas: { ...note({ dict: ref('Dict') }), Dict: { type: 'object', additionalProperties: S } },
  }),
  '`additionalProperties` beside properties': (S) => ({ schemas: note({}, { additionalProperties: S }) }),
  '`additionalProperties` beside properties, a description beside the `$ref`': (S) => ({
    schemas: note({}, { additionalProperties: besideRef(S, { description: 'Extra keys.' }) }),
  }),
  'a `patternProperties` value': (S) => ({
    schemas: note({ labels: { type: 'object', patternProperties: { '^x-': S } } }),
  }),
  'a request body': (S) => ({
    schemas: note({}),
    paths: {
      '/notes': {
        post: { operationId: 'createNote', requestBody: { required: true, ...json(S) }, responses: noteResponse },
      },
    },
  }),
  "a property of a request body's inline object": (S) => ({
    schemas: note({}),
    paths: {
      '/notes': {
        post: {
          operationId: 'createNote',
          requestBody: { required: true, ...json(object({ body: S })) },
          responses: noteResponse,
        },
      },
    },
  }),
  'a response body': (S) => ({
    schemas: note({}),
    paths: {
      '/notes/{noteId}': {
        get: {
          operationId: 'getNote',
          parameters: pathParameters,
          responses: { '200': { description: 'OK', ...json(S) } },
        },
      },
    },
  }),
  'a `200` body beside a typed `201`': (S) => ({
    schemas: note({}),
    paths: {
      '/notes': {
        post: {
          operationId: 'createNote',
          responses: {
            '200': { description: 'OK', ...json(S) },
            '201': { description: 'Created', ...json(ref('Note')) },
          },
        },
      },
    },
  }),
  'a `404` body': (S) => ({
    schemas: note({}),
    paths: getNote({ responses: { ...noteResponse, '404': { description: 'Not found', ...json(S) } } }),
  }),
  'a `default` response body': (S) => ({
    schemas: note({}),
    paths: getNote({ responses: { ...noteResponse, default: { description: 'Other', ...json(S) } } }),
  }),
  "a list envelope's `data`": (S) => ({
    schemas: note({}),
    paths: {
      '/notes': {
        get: {
          operationId: 'listNotes',
          parameters: [{ name: 'after', in: 'query', schema: string }],
          responses: {
            '200': { description: 'OK', ...json(object({ data: S, list_metadata: object({ after: string }) })) },
          },
        },
      },
    },
  }),
  'a query parameter': (S) => ({
    schemas: note({}),
    paths: getNote({ parameters: [...pathParameters, { name: 'filter', in: 'query', schema: S }] }),
  }),
  'a header parameter': (S) => ({
    schemas: note({}),
    paths: getNote({ parameters: [...pathParameters, { name: 'X-Filter', in: 'header', schema: S }] }),
  }),
  'a cookie parameter': (S) => ({
    schemas: note({}),
    paths: getNote({ parameters: [...pathParameters, { name: 'session', in: 'cookie', schema: S }] }),
  }),
  'a path parameter': (S) => ({
    schemas: note({}),
    paths: {
      '/notes/{noteId}': {
        get: {
          operationId: 'getNote',
          parameters: [{ name: 'noteId', in: 'path', required: true, schema: S }],
          responses: noteResponse,
        },
      },
    },
  }),
  "a parameter's `content` schema": (S) => ({
    schemas: note({}),
    paths: getNote({
      parameters: [...pathParameters, { name: 'filter', in: 'query', content: { 'application/json': { schema: S } } }],
    }),
  }),
  'a response header': (S) => ({
    schemas: note({}),
    paths: getNote({
      responses: { '200': { description: 'OK', headers: { 'X-Meta': { schema: S } }, ...json(ref('Note')) } },
    }),
  }),
  'a webhook payload': (S, openapi) =>
    openapi === '3.0.3'
      ? undefined
      : {
          schemas: note({}),
          webhooks: { 'note.created': { post: { requestBody: json(S), responses: { '200': { description: 'OK' } } } } },
        },
  'a callback payload': (S) => ({
    schemas: note({}),
    paths: getNote({
      callbacks: {
        onDone: {
          '{$request.query.url}': { post: { requestBody: json(S), responses: { '200': { description: 'OK' } } } },
        },
      },
    }),
  }),
  // An `allOf` member.
  'an `allOf` member, alone': (S) => ({ schemas: note({ member: { allOf: [S] } }) }),
  'an `allOf` member beside an annotation': (S) => ({
    schemas: note({ member: { allOf: [S, { description: 'Own text.' }] } }),
  }),
  'an `allOf` member after a string member': (S) => ({ schemas: note({ typed: { allOf: [string, S] } }) }),
  'an `allOf` member before a string member': (S) => ({ schemas: note({ typed: { allOf: [S, string] } }) }),
  'an `allOf` member beside a nullable string member': (S, openapi) => ({
    schemas: note({ maybe: { allOf: [nullableString(openapi), S] } }),
  }),
  'an `allOf` member beside a nullable string member and a `not` that vetoes `null`': (S, openapi) => ({
    schemas: note({ veto: { allOf: [nullableString(openapi), S, { not: { type: 'null' } }] } }),
  }),
  'an `allOf` member beside an enum member': (S) => ({
    schemas: note({ kind: { allOf: [{ type: 'string', enum: ['a', 'b'] }, S] } }),
  }),
  'an `allOf` member beside an array member': (S) => ({
    schemas: note({ list: { allOf: [{ type: 'array', items: string }, S] } }),
  }),
  'an `allOf` member beside a `oneOf` member': (S) => ({
    schemas: note({ either: { allOf: [{ oneOf: [string, { type: 'integer' }] }, S] } }),
  }),
  'an `allOf` member beside an inline object member': (S) => ({
    schemas: note({ merged: { allOf: [object({ a: string }), S] } }),
  }),
  'an `allOf` member beside a `$ref` to a model': (S) => ({
    schemas: { ...note({ merged: { allOf: [ref('Base'), S] } }), Base: withId() },
  }),
  'an `allOf` member beside a `$ref` to a string component': (S) => ({
    schemas: { ...note({ typed: { allOf: [ref('Text'), S] } }), Text: string },
  }),
  'an `allOf` member beside a `$ref` to a nullable model': (S, openapi) => ({
    schemas: {
      ...note({ maybe: { allOf: [ref('Maybe'), S] } }),
      Maybe:
        openapi === '3.0.3' ? withId({ nullable: true }) : { type: ['object', 'null'], properties: { id: string } },
    },
  }),
  'an `allOf` of the `$ref` twice': (S) => ({ schemas: note({ twice: { allOf: [S, S] } }) }),
  'a member of an `allOf` nested in an `allOf`': (S) => ({
    schemas: note({ nested: { allOf: [{ allOf: [S] }, string] } }),
  }),
  'a `type` beside an `allOf` of the `$ref`': (S) => ({ schemas: note({ typed: { type: 'string', allOf: [S] } }) }),
  'OAS 3.0 `nullable: true` beside an `allOf` of the `$ref`': (S) => ({
    schemas: note({ maybe: { nullable: true, allOf: [S] } }),
  }),
  'an `allOf` member of array items': (S) => ({
    schemas: note({ tags: { type: 'array', items: { allOf: [string, S] } } }),
  }),
  'an `allOf` member of a request body': (S) => ({
    schemas: note({}),
    paths: {
      '/notes': {
        post: {
          operationId: 'createNote',
          requestBody: { required: true, ...json({ allOf: [string, S] }) },
          responses: noteResponse,
        },
      },
    },
  }),
  'an `allOf` member of a response body, beside a `$ref` to a model': (S) => ({
    schemas: note({}),
    paths: {
      '/notes/{noteId}': {
        get: {
          operationId: 'getNote',
          parameters: pathParameters,
          responses: { '200': { description: 'OK', ...json({ allOf: [ref('Note'), S] }) } },
        },
      },
    },
  }),
  'an `allOf` member of a query parameter': (S) => ({
    schemas: note({}),
    paths: getNote({
      parameters: [...pathParameters, { name: 'filter', in: 'query', schema: { allOf: [string, S] } }],
    }),
  }),
  "a component's `allOf` member, after a `$ref` to a model": (S) => ({
    schemas: { Base: withId(), Note: { allOf: [ref('Base'), S] } },
  }),
  'a component that is an `allOf` of a string and the `$ref`': (S) => ({
    schemas: { ...note({ code: ref('Code') }), Code: { allOf: [string, S] } },
  }),
  // A union variant.
  'a `oneOf` variant': (S) => ({ schemas: note({ variant: { oneOf: [S, string] } }) }),
  'an `anyOf` variant': (S) => ({ schemas: note({ variant: { anyOf: [string, S] } }) }),
  'the one variant beside `null`': (S) => ({ schemas: note({ maybe: { oneOf: [S, { type: 'null' }] } }) }),
  "a named union's variant": (S) => ({
    schemas: { ...note({ choice: ref('Choice') }), Choice: { oneOf: [S, ref('Other')] }, Other: withId() },
  }),
  'a variant of a union with a `discriminator` and no `mapping`': (S) => ({
    schemas: {
      ...note({ pet: ref('Pet') }),
      Cat: kind('cat'),
      Pet: { oneOf: [ref('Cat'), S], discriminator: { propertyName: 'kind' } },
    },
  }),
  "an allOf+oneOf dispatcher's variant": (S) => ({
    schemas: {
      ...note({ pet: ref('Pet') }),
      Base: withId(),
      Cat: kind('cat'),
      Pet: { allOf: [ref('Base'), { oneOf: [ref('Cat'), S] }] },
    },
  }),
  // Several declarations of one property.
  'a property a base declares as the `$ref`, declared `true` by a second member': (S) => ({
    schemas: { Base: object({ body: S }), Note: { allOf: [ref('Base'), object({ body: true })] } },
  }),
  'a property a base declares as a string, declared as the `$ref` by a second member': (S) => ({
    schemas: { Base: object({ body: string }), Note: { allOf: [ref('Base'), object({ body: S })] } },
  }),
  'a property redeclared as the `$ref` beside an `allOf` whose base declares a string': (S) => ({
    schemas: { Base: object({ body: string }), Note: { allOf: [ref('Base')], properties: { body: S } } },
  }),
  'one property in two variants, as the `$ref` and as `true`': (S) => ({
    schemas: note({ either: { oneOf: [object({ body: S }), object({ body: true, other: string })] } }),
  }),
  'one property in two variants of a flattened union, as the `$ref` and as `true`': (S) => ({
    schemas: {
      Base: withId(),
      Note: { allOf: [ref('Base'), { oneOf: [object({ a: S, b: string }), object({ a: true })] }] },
    },
  }),
  'one property in two variants of a flattened union, as the `$ref` and as a pointer to a second `true`': (S) => ({
    schemas: {
      Base: withId(),
      Second: object({ open: true }),
      Note: {
        allOf: [ref('Base'), { oneOf: [object({ a: S, b: string }), object({ a: at('Second/properties/open') })] }],
      },
    },
  }),
  'two maps declared for one property, the `$ref` as the values of the first': (S) => ({
    schemas: {
      Base: object({ tags: { type: 'object', additionalProperties: S } }),
      Note: { allOf: [ref('Base'), object({ tags: { type: 'object', additionalProperties: string } })] },
    },
  }),
  not: (S) => ({ schemas: note({ body: { type: 'string', not: S } }) }),
};

/** `site` holding `S` in a document whose `Target.extra` is `landing`. */
function atSite(openapi: Version, site: Site, S: unknown, landing: unknown = true): Doc | undefined {
  const parts = site(S, openapi);
  return (
    parts &&
    document(openapi, { ...parts, schemas: { Target: object({ id: string, extra: landing }), ...parts.schemas } })
  );
}

/**
 * Every site read with the pointer to `Target.extra`, written `true`,
 * against its twin: one IR, the same warnings, no change either way. One
 * line per site, for the table.
 */
async function siteTable(openapi: Version): Promise<string> {
  const pointer = at('Target/properties/extra');
  const lines: string[] = [];
  for (const [name, site] of Object.entries(SITES)) {
    const [byPointer, twin] = [atSite(openapi, site, pointer), atSite(openapi, site, ANY)];
    if (!byPointer || !twin) continue;
    const reading = await expectTwins(byPointer, twin, name);
    // No site reports the pointer. The warnings that stay are about the site, and the twin prints them too.
    for (const warning of reading.warnings) expect(warning, name).not.toContain('Unresolved schema $ref');
    lines.push(`${name}\n  ${line(reading, TARGETS)}`);
  }
  return lines.join('\n');
}

describe('#788 every site a pointer to `true` stands at: read as a `$ref` to `Any: true` is read there', () => {
  it('OpenAPI 3.1.0', async () => {
    // workos/oagen#790 moved two rows, for the pointer and for its twin `$ref: Any` alike (each row is still
    // one IR with the twin): `a type beside the $ref` and `a type beside an allOf of the $ref` were `unknown`,
    // the reference to what says nothing of an instance, and are the `string` the `type` says.
    expect(await siteTable('3.1.0')).toMatchInlineSnapshot(`
      "a property
        Note { name?: string, body?: unknown }
      a required property
        Note { name?: string, body: unknown }
      a property, a description beside the \`$ref\`
        Note { name?: string, body?: unknown }
      a property, \`maxLength\` beside the \`$ref\`
        Note { name?: string, body?: unknown }
      a property, a \`type\` beside the \`$ref\`
        Note { name?: string, body?: string }
      array items
        Note { name?: string, tags?: unknown[] }
      an array component's items
        Note { name?: string, list?: unknown[] }
      a \`prefixItems\` entry
        Note { name?: string, pair?: unknown } !! Unknown schema shape treated as unknown (context: pair)
      map values
        Note { name?: string, labels?: map<unknown> }
      map values beside a pattern
        Note { name?: string, labels?: map<string> }
      map values, a description beside the \`$ref\`
        Note { name?: string, labels?: map<unknown> }
      a map component's values
        Note { name?: string, dict?: Dict }; Dict {  }
      \`additionalProperties\` beside properties
        Note { name?: string }
      \`additionalProperties\` beside properties, a description beside the \`$ref\`
        Note { name?: string, additionalProperties?: map<unknown> }
      a \`patternProperties\` value
        Note { name?: string, labels?: map<unknown> }
      a request body
        Note { name?: string }; createNote() body unknown -> Note
      a property of a request body's inline object
        Note { name?: string }; CreateNoteRequest { body?: unknown }; createNote() body CreateNoteRequest -> Note
      a response body
        Note { name?: string }; getNote(path noteId: string) -> unknown
      a \`200\` body beside a typed \`201\`
        Note { name?: string }; createNote() -> Note
      a \`404\` body
        Note { name?: string }; getNote(path noteId: string) -> Note errors[404: unknown]
      a \`default\` response body
        Note { name?: string }
      a list envelope's \`data\`
        Note { name?: string }; ListNotesResponse { data?: unknown, list_metadata?: ListNotesResponseListMetadata }; ListNotesResponseListMetadata { after?: string }; listNotes(query after: string) -> ListNotesResponse paged cursor of ListNotesResponse
      a query parameter
        Note { name?: string }; getNote(path noteId: string, query filter: unknown) -> Note
      a header parameter
        Note { name?: string }; getNote(path noteId: string, header X-Filter: unknown) -> Note
      a cookie parameter
        Note { name?: string }; getNote(path noteId: string, cookie session: unknown) -> Note
      a path parameter
        Note { name?: string }; getNote(path noteId: unknown) -> Note
      a parameter's \`content\` schema
        Note { name?: string }; getNote(path noteId: string, query filter: unknown) -> Note
      a response header
        Note { name?: string }; getNote(path noteId: string) -> Note headers[X-Meta: unknown]
      a webhook payload
        Note { name?: string }; webhook note.created body unknown
      a callback payload
        Note { name?: string }; getNote(path noteId: string) -> Note callback body unknown
      an \`allOf\` member, alone
        Note { name?: string, member?: unknown }
      an \`allOf\` member beside an annotation
        Note { name?: string, member?: unknown }
      an \`allOf\` member after a string member
        Note { name?: string, typed?: string }
      an \`allOf\` member before a string member
        Note { name?: string, typed?: string }
      an \`allOf\` member beside a nullable string member
        Note { name?: string, maybe?: nullable<string> }
      an \`allOf\` member beside a nullable string member and a \`not\` that vetoes \`null\`
        Note { name?: string, veto?: string }
      an \`allOf\` member beside an enum member
        Note { name?: string, kind?: enum NoteKind }
      an \`allOf\` member beside an array member
        Note { name?: string, list?: string[] }
      an \`allOf\` member beside a \`oneOf\` member
        Note { name?: string, either?: (string | integer) }
      an \`allOf\` member beside an inline object member
        Note { name?: string, merged?: NoteMerged }; NoteMerged { a?: string }
      an \`allOf\` member beside a \`$ref\` to a model
        Note { name?: string, merged?: Base }
      an \`allOf\` member beside a \`$ref\` to a string component
        Note { name?: string, typed?: string }
      an \`allOf\` member beside a \`$ref\` to a nullable model
        Note { name?: string, maybe?: nullable<Maybe> }; Maybe { id?: string }
      an \`allOf\` of the \`$ref\` twice
        Note { name?: string, twice?: NoteTwice }; NoteTwice {  }
      a member of an \`allOf\` nested in an \`allOf\`
        Note { name?: string, nested?: string }
      a \`type\` beside an \`allOf\` of the \`$ref\`
        Note { name?: string, typed?: string }
      OAS 3.0 \`nullable: true\` beside an \`allOf\` of the \`$ref\`
        Note { name?: string, maybe?: unknown }
      an \`allOf\` member of array items
        Note { name?: string, tags?: string[] }
      an \`allOf\` member of a request body
        Note { name?: string }; createNote() body string -> Note
      an \`allOf\` member of a response body, beside a \`$ref\` to a model
        Note { name?: string }
      an \`allOf\` member of a query parameter
        Note { name?: string }; getNote(path noteId: string, query filter: string) -> Note
      a component's \`allOf\` member, after a \`$ref\` to a model
        Note { id?: string }
      a component that is an \`allOf\` of a string and the \`$ref\`
        Note { name?: string, code?: string }
      a \`oneOf\` variant
        Note { name?: string, variant?: (unknown | string) }
      an \`anyOf\` variant
        Note { name?: string, variant?: (string | unknown) }
      the one variant beside \`null\`
        Note { name?: string, maybe?: nullable<unknown> }
      a named union's variant
        Note { name?: string, choice?: Choice }; Choice {  } = oneOf(unknown | Other); Other { id?: string }
      a variant of a union with a \`discriminator\` and no \`mapping\`
        Note { name?: string, pet?: Pet }; Cat { kind: "cat" }; Pet {  } = oneOf(Cat | unknown) by {}
      an allOf+oneOf dispatcher's variant
        Note { name?: string, pet?: Pet }; Cat { kind: "cat" }; Pet { id?: string, kind?: "cat" }
      a property a base declares as the \`$ref\`, declared \`true\` by a second member
        Note { body?: unknown }
      a property a base declares as a string, declared as the \`$ref\` by a second member
        Note { body?: string }
      a property redeclared as the \`$ref\` beside an \`allOf\` whose base declares a string
        Note { body?: unknown }
      one property in two variants, as the \`$ref\` and as \`true\`
        Note { name?: string, either?: (NoteEither | NoteEitherWithOther) }; NoteEither { body?: unknown }; NoteEitherWithOther { body?: unknown, other?: string }
      one property in two variants of a flattened union, as the \`$ref\` and as \`true\`
        Note { id?: string, a?: unknown, b?: string }
      one property in two variants of a flattened union, as the \`$ref\` and as a pointer to a second \`true\`
        Note { id?: string, a?: unknown, b?: string }
      two maps declared for one property, the \`$ref\` as the values of the first
        Note { tags?: map<string> }
      not
        Note { name?: string, body?: string }"
    `);
  }, 120_000);

  it('OpenAPI 3.0.3', async () => {
    // workos/oagen#790 moved one row, for the pointer and for its twin alike: `a type beside an allOf of the
    // $ref` was `unknown` and is `string`. Beside the `$ref` itself nothing is read in an OAS 3.0 document.
    expect(await siteTable('3.0.3')).toMatchInlineSnapshot(`
      "a property
        Note { name?: string, body?: unknown }
      a required property
        Note { name?: string, body: unknown }
      a property, a description beside the \`$ref\`
        Note { name?: string, body?: unknown }
      a property, \`maxLength\` beside the \`$ref\`
        Note { name?: string, body?: unknown }
      a property, a \`type\` beside the \`$ref\`
        Note { name?: string, body?: unknown }
      array items
        Note { name?: string, tags?: unknown[] }
      an array component's items
        Note { name?: string, list?: unknown[] }
      a \`prefixItems\` entry
        Note { name?: string, pair?: unknown } !! Unknown schema shape treated as unknown (context: pair)
      map values
        Note { name?: string, labels?: map<unknown> }
      map values beside a pattern
        Note { name?: string, labels?: map<string> }
      map values, a description beside the \`$ref\`
        Note { name?: string, labels?: map<unknown> }
      a map component's values
        Note { name?: string, dict?: Dict }; Dict {  }
      \`additionalProperties\` beside properties
        Note { name?: string }
      \`additionalProperties\` beside properties, a description beside the \`$ref\`
        Note { name?: string }
      a \`patternProperties\` value
        Note { name?: string, labels?: map<unknown> }
      a request body
        Note { name?: string }; createNote() body unknown -> Note
      a property of a request body's inline object
        Note { name?: string }; CreateNoteRequest { body?: unknown }; createNote() body CreateNoteRequest -> Note
      a response body
        Note { name?: string }; getNote(path noteId: string) -> unknown
      a \`200\` body beside a typed \`201\`
        Note { name?: string }; createNote() -> Note
      a \`404\` body
        Note { name?: string }; getNote(path noteId: string) -> Note errors[404: unknown]
      a \`default\` response body
        Note { name?: string }
      a list envelope's \`data\`
        Note { name?: string }; ListNotesResponse { data?: unknown, list_metadata?: ListNotesResponseListMetadata }; ListNotesResponseListMetadata { after?: string }; listNotes(query after: string) -> ListNotesResponse paged cursor of ListNotesResponse
      a query parameter
        Note { name?: string }; getNote(path noteId: string, query filter: unknown) -> Note
      a header parameter
        Note { name?: string }; getNote(path noteId: string, header X-Filter: unknown) -> Note
      a cookie parameter
        Note { name?: string }; getNote(path noteId: string, cookie session: unknown) -> Note
      a path parameter
        Note { name?: string }; getNote(path noteId: unknown) -> Note
      a parameter's \`content\` schema
        Note { name?: string }; getNote(path noteId: string, query filter: unknown) -> Note
      a response header
        Note { name?: string }; getNote(path noteId: string) -> Note headers[X-Meta: unknown]
      a callback payload
        Note { name?: string }; getNote(path noteId: string) -> Note callback body unknown
      an \`allOf\` member, alone
        Note { name?: string, member?: unknown }
      an \`allOf\` member beside an annotation
        Note { name?: string, member?: unknown }
      an \`allOf\` member after a string member
        Note { name?: string, typed?: string }
      an \`allOf\` member before a string member
        Note { name?: string, typed?: string }
      an \`allOf\` member beside a nullable string member
        Note { name?: string, maybe?: nullable<string> }
      an \`allOf\` member beside a nullable string member and a \`not\` that vetoes \`null\`
        Note { name?: string, veto?: string }
      an \`allOf\` member beside an enum member
        Note { name?: string, kind?: enum NoteKind }
      an \`allOf\` member beside an array member
        Note { name?: string, list?: string[] }
      an \`allOf\` member beside a \`oneOf\` member
        Note { name?: string, either?: (string | integer) }
      an \`allOf\` member beside an inline object member
        Note { name?: string, merged?: NoteMerged }; NoteMerged { a?: string }
      an \`allOf\` member beside a \`$ref\` to a model
        Note { name?: string, merged?: Base }
      an \`allOf\` member beside a \`$ref\` to a string component
        Note { name?: string, typed?: string }
      an \`allOf\` member beside a \`$ref\` to a nullable model
        Note { name?: string, maybe?: nullable<Maybe> }; Maybe { id?: string }
      an \`allOf\` of the \`$ref\` twice
        Note { name?: string, twice?: NoteTwice }; NoteTwice {  }
      a member of an \`allOf\` nested in an \`allOf\`
        Note { name?: string, nested?: string }
      a \`type\` beside an \`allOf\` of the \`$ref\`
        Note { name?: string, typed?: string }
      OAS 3.0 \`nullable: true\` beside an \`allOf\` of the \`$ref\`
        Note { name?: string, maybe?: unknown }
      an \`allOf\` member of array items
        Note { name?: string, tags?: string[] }
      an \`allOf\` member of a request body
        Note { name?: string }; createNote() body string -> Note
      an \`allOf\` member of a response body, beside a \`$ref\` to a model
        Note { name?: string }
      an \`allOf\` member of a query parameter
        Note { name?: string }; getNote(path noteId: string, query filter: string) -> Note
      a component's \`allOf\` member, after a \`$ref\` to a model
        Note { id?: string }
      a component that is an \`allOf\` of a string and the \`$ref\`
        Note { name?: string, code?: string }
      a \`oneOf\` variant
        Note { name?: string, variant?: (unknown | string) }
      an \`anyOf\` variant
        Note { name?: string, variant?: (string | unknown) }
      the one variant beside \`null\`
        Note { name?: string, maybe?: nullable<unknown> }
      a named union's variant
        Note { name?: string, choice?: Choice }; Choice {  } = oneOf(unknown | Other); Other { id?: string }
      a variant of a union with a \`discriminator\` and no \`mapping\`
        Note { name?: string, pet?: Pet }; Cat { kind: "cat" }; Pet {  } = oneOf(Cat | unknown) by {}
      an allOf+oneOf dispatcher's variant
        Note { name?: string, pet?: Pet }; Cat { kind: "cat" }; Pet { id?: string, kind?: "cat" }
      a property a base declares as the \`$ref\`, declared \`true\` by a second member
        Note { body?: unknown }
      a property a base declares as a string, declared as the \`$ref\` by a second member
        Note { body?: string }
      a property redeclared as the \`$ref\` beside an \`allOf\` whose base declares a string
        Note { body?: unknown }
      one property in two variants, as the \`$ref\` and as \`true\`
        Note { name?: string, either?: (NoteEither | NoteEitherWithOther) }; NoteEither { body?: unknown }; NoteEitherWithOther { body?: unknown, other?: string }
      one property in two variants of a flattened union, as the \`$ref\` and as \`true\`
        Note { id?: string, a?: unknown, b?: string }
      one property in two variants of a flattened union, as the \`$ref\` and as a pointer to a second \`true\`
        Note { id?: string, a?: unknown, b?: string }
      two maps declared for one property, the \`$ref\` as the values of the first
        Note { tags?: map<string> }
      not
        Note { name?: string, body?: string }"
    `);
  }, 120_000);
});

describe.each(VERSIONS)('#788 every site a pointer to `true` stands at, OpenAPI %s', (openapi) => {
  const pointer = at('Target/properties/extra');
  const build = (site: Site, S: unknown, landing: unknown = true): Doc | undefined => atSite(openapi, site, S, landing);

  it('reads it there as a pointer to `{}` is read, where that one is typed', async () => {
    // `true` and `{}` are one schema. The walk through the IR types a pointer to `{}`. The two thus agree at
    // each place where that walk types the pointer: here, a property of a model.
    for (const [name, site] of Object.entries(SITES)) {
      const [overTrue, overEmpty] = [build(site, pointer), build(site, pointer, {})];
      if (!overTrue || !overEmpty) continue;
      const [one, other] = [await read(overTrue), await read(overEmpty)];
      // `true` beside a pattern gives the values of the map to the pattern. `{}` types them `unknown` (#767).
      if (name === 'map values beside a pattern') continue;
      expect(one.spec, name).toEqual(other.spec);
      expect(one.warnings, name).toEqual(other.warnings);
    }
  }, 120_000);

  it('chooses the primary response and reads a union variant ahead of the IR as for an untyped schema', async () => {
    // The decisions made before the settle read the landing of the pointer from the document
    // (`pointerLanding`). They find no Schema Object: `unknown`, and no model. A `200` body written as the
    // pointer loses to a typed `201`. A variant written as the pointer has no name, so the union derives no mapping.
    const primary = await read(build(SITES['a `200` body beside a typed `201`']!, pointer)!);
    expect(render(primary.spec, TARGETS)).toBe('Note { name?: string }; createNote() -> Note');
    const union = await read(build(SITES['a variant of a union with a `discriminator` and no `mapping`']!, pointer)!);
    expect(union.spec.models.find((model) => model.name === 'Pet')!.discriminator).toEqual({
      property: 'kind',
      mapping: {},
    });
  });
});

// ---------------------------------------------------------------------------
// What moved

describe.each(VERSIONS)('#788 the sites where a pointer to `true` was read otherwise, OpenAPI %s', (openapi) => {
  const pointer = at('Target/properties/extra');
  const parse = async (name: string, S: unknown): Promise<Reading> => read(atSite(openapi, SITES[name]!, S)!);

  it('types an `allOf` beside a typing member from that member, as `true` there does', async () => {
    // On main, the member was a `$ref` that no reader could follow. Beside an inline typing member, the parser
    // read the `allOf` as that reference: `unknown`, with `Unresolved schema $ref … no schema at that pointer`.
    // Beside a `$ref` to a component, it merged the `allOf` into a model of its own: `NoteMerged { id?: string }`
    // (a copy of `Base`), `NoteMaybe { id?: string }` for the nullable one, `NoteTyped {  }` beside the string
    // component, and `GetNoteResponse { name?: string }` for the body. A component written so was a model with
    // no fields, `Code {  }`. `true` says nothing of the instance, so the parser reads the `allOf` as the other member.
    // A property that two variants of a flattened union declared so was `(unknown | unknown)`, with the warning:
    // the parser now reads each declaration as `true`, and the two are one.
    const lines: string[] = [];
    for (const name of [
      'an `allOf` member after a string member',
      'an `allOf` member before a string member',
      'an `allOf` member beside a nullable string member',
      'an `allOf` member beside a nullable string member and a `not` that vetoes `null`',
      'an `allOf` member beside an enum member',
      'an `allOf` member beside an array member',
      'an `allOf` member beside a `oneOf` member',
      'an `allOf` member beside a `$ref` to a model',
      'an `allOf` member beside a `$ref` to a string component',
      'an `allOf` member beside a `$ref` to a nullable model',
      'a member of an `allOf` nested in an `allOf`',
      'an `allOf` member of array items',
      'an `allOf` member of a request body',
      'an `allOf` member of a response body, beside a `$ref` to a model',
      'an `allOf` member of a query parameter',
      'a component that is an `allOf` of a string and the `$ref`',
      'one property in two variants of a flattened union, as the `$ref` and as `true`',
      'one property in two variants of a flattened union, as the `$ref` and as a pointer to a second `true`',
    ]) {
      const [byPointer, inline] = [await parse(name, pointer), await parse(name, true)];
      expect(byPointer.spec, name).toEqual(inline.spec);
      expect(byPointer.warnings, name).toEqual([]);
      lines.push(`${name}\n  ${line(byPointer, TARGETS)}`);
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "an \`allOf\` member after a string member
        Note { name?: string, typed?: string }
      an \`allOf\` member before a string member
        Note { name?: string, typed?: string }
      an \`allOf\` member beside a nullable string member
        Note { name?: string, maybe?: nullable<string> }
      an \`allOf\` member beside a nullable string member and a \`not\` that vetoes \`null\`
        Note { name?: string, veto?: string }
      an \`allOf\` member beside an enum member
        Note { name?: string, kind?: enum NoteKind }
      an \`allOf\` member beside an array member
        Note { name?: string, list?: string[] }
      an \`allOf\` member beside a \`oneOf\` member
        Note { name?: string, either?: (string | integer) }
      an \`allOf\` member beside a \`$ref\` to a model
        Note { name?: string, merged?: Base }
      an \`allOf\` member beside a \`$ref\` to a string component
        Note { name?: string, typed?: string }
      an \`allOf\` member beside a \`$ref\` to a nullable model
        Note { name?: string, maybe?: nullable<Maybe> }; Maybe { id?: string }
      a member of an \`allOf\` nested in an \`allOf\`
        Note { name?: string, nested?: string }
      an \`allOf\` member of array items
        Note { name?: string, tags?: string[] }
      an \`allOf\` member of a request body
        Note { name?: string }; createNote() body string -> Note
      an \`allOf\` member of a response body, beside a \`$ref\` to a model
        Note { name?: string }
      an \`allOf\` member of a query parameter
        Note { name?: string }; getNote(path noteId: string, query filter: string) -> Note
      a component that is an \`allOf\` of a string and the \`$ref\`
        Note { name?: string, code?: string }
      one property in two variants of a flattened union, as the \`$ref\` and as \`true\`
        Note { id?: string, a?: unknown, b?: string }
      one property in two variants of a flattened union, as the \`$ref\` and as a pointer to a second \`true\`
        Note { id?: string, a?: unknown, b?: string }"
    `);
  }, 120_000);
});

describe.each(VERSIONS)('#788 what a keyword beside the pointer gives, OpenAPI %s', (openapi) => {
  it('gives a component the description written beside the pointer in its `allOf`, as beside a `$ref` to `Any`', async () => {
    // On main, the member was a `$ref` that the reader of the members could not follow, and the model took no
    // description from it. A member written `{ $ref: Any, description }` gave the description.
    const described = (member: Doc): Doc =>
      document(openapi, {
        schemas: {
          Target: object({ id: string, extra: true }),
          Base: withId(),
          Note: { allOf: [ref('Base'), object({ r: string }), { ...member, description: 'Text.' }] },
        },
      });
    const reading = await expectTwins(described(at('Target/properties/extra')), described(ANY));
    expect(reading.spec.models.find((model) => model.name === 'Note')!.description).toBe('Text.');
    expect(render(reading.spec, TARGETS)).toBe('Note { id?: string, r?: string }');
    expect(reading.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// What is left as it was

describe.each(ONE_VERSION)('#788 what stays as it was, OpenAPI %s', (openapi) => {
  const pointer = at('Target/properties/extra');
  const alias = (landing: unknown, whole: unknown): Doc =>
    document(openapi, {
      schemas: { Target: object({ id: string, extra: landing }), Whole: whole, ...note({ body: ref('Whole') }) },
    });

  it('builds a model with no fields for a component written as the pointer alone, as for a pointer to `{}` or a string', async () => {
    // The parser does not read a component written as a JSON Pointer and nothing else as an alias of the schema
    // where the pointer lands (`componentEntries` follows a `$ref` by its key). The component is a model of its
    // own, with the fields that the schema declares. `Whole` is thus a model with no fields here. An alias of
    // `Any` is `unknown` and builds no model. This reading is the same for each landing, and is not from this issue.
    const lines: string[] = [];
    for (const [label, landing] of [
      ['`true`', true],
      ['`{}`', {}],
      ['a string', string],
    ] as const) {
      for (const [spelling, whole] of [
        ['the pointer', pointer],
        ['an `allOf` of the pointer alone', { allOf: [pointer] }],
      ] as const) {
        lines.push(`${label}, ${spelling}: ${line(await read(alias(landing, whole)), TARGETS)}`);
      }
    }
    lines.push(`\`true\`, a \`$ref\` to \`Any\`: ${line(await read(alias(true, ANY)), TARGETS)}`);
    // On main, the first line printed this warning too: `Component schema "Whole" is a $ref that resolves to no
    // component (…) — reading it as a model with no fields`. The parser now follows the pointer, to `true`.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "\`true\`, the pointer: Whole {  }; Note { name?: string, body?: Whole }
      \`true\`, an \`allOf\` of the pointer alone: Whole {  }; Note { name?: string, body?: Whole }
      \`{}\`, the pointer: Whole {  }; Note { name?: string, body?: Whole }
      \`{}\`, an \`allOf\` of the pointer alone: Whole {  }; Note { name?: string, body?: Whole }
      a string, the pointer: Whole {  }; Note { name?: string, body?: Whole }
      a string, an \`allOf\` of the pointer alone: Whole {  }; Note { name?: string, body?: Whole }
      \`true\`, a \`$ref\` to \`Any\`: Note { name?: string, body?: unknown }"
    `);
  });

  it('leaves a discriminator mapping entry that names the pointer as written, and reports nothing', async () => {
    // A mapping entry names a model. An entry that names a pointer to `true` settles to no model, and the parser
    // keeps it as written, as it keeps an entry that names a pointer to a string. On main, the parser reported
    // it too: `Unresolved schema $ref … no schema at that pointer — leaving the entry as written`.
    const mapped = (target: string): Doc =>
      document(openapi, {
        schemas: {
          Target: object({ id: string, extra: true }),
          Cat: kind('cat'),
          Dog: kind('dog'),
          Pet: {
            oneOf: [ref('Cat'), ref('Dog')],
            discriminator: { propertyName: 'kind', mapping: { cat: `${P}Cat`, dog: target } },
          },
          ...note({ pet: ref('Pet') }),
        },
      });
    const reading = await read(mapped(`${P}Target/properties/extra`));
    expect(line(reading, hiding('Cat', 'Dog', 'Note'))).toMatchInlineSnapshot(
      `"Pet {  } = oneOf(Cat | Dog) by {"cat":"Cat","dog":"#/components/schemas/Target/properties/extra"}"`,
    );
    const toString = await read(mapped(`${P}Target/properties/id`));
    expect(toString.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The walk, and its readers

describe('#788 the one walk that says where a pointer lands', () => {
  const schemas: Record<string, SchemaObject> = {
    Any: written(true),
    Never: written(false),
    AnyAlias: ref('Any'),
    Holder: written({
      type: 'object',
      nullable: true,
      'x-flag': true,
      default: { properties: { open: true } },
      required: ['open'],
      properties: {
        open: true,
        closed: false,
        nothing: null,
        count: 1.5,
        text: string,
        properties: true,
        list: { type: 'array', items: true, uniqueItems: true },
        choice: { oneOf: [true, string] },
        both: { allOf: [string, true] },
        via: at('Holder/properties/open'),
        flag: { type: 'boolean', const: true, enum: [true], default: true, example: true },
      },
      not: true,
      $defs: { open: true },
      additionalProperties: ref('Any'),
    }),
    Dict: written({ type: 'object', additionalProperties: true }),
    DictAlias: written({ type: 'object', additionalProperties: ref('AnyAlias') }),
    DictPointer: written({ type: 'object', additionalProperties: at('Holder/properties/open') }),
    DictDescribed: written({ type: 'object', additionalProperties: { ...ref('Any'), description: 'Extra keys.' } }),
    DictClosed: written({ type: 'object', additionalProperties: ref('Never') }),
  };
  const holder = schemas['Holder']!;
  const TRUE = written(true);
  /** Each path from `Holder` that lands on a schema written `true`. */
  const toTrue: string[][] = [
    ['properties', 'open'],
    ['properties', 'properties'],
    ['properties', 'list', 'items'],
    ['properties', 'choice', 'oneOf', '0'],
    ['properties', 'both', 'allOf', '1'],
    ['not'],
    ['$defs', 'open'],
  ];
  /** Each path that lands on no schema: `false`, a value that is none, a keyword's value, data, below a boolean. */
  const toNone: string[][] = [
    ['properties', 'closed'],
    ['properties', 'nothing'],
    ['properties', 'count'],
    ['properties', 'missing'],
    ['nullable'],
    ['x-flag'],
    ['required'],
    ['required', '0'],
    ['default', 'properties', 'open'],
    ['properties', 'list', 'uniqueItems'],
    ['properties', 'flag', 'const'],
    ['properties', 'flag', 'enum', '0'],
    ['properties', 'flag', 'default'],
    ['properties', 'flag', 'example'],
    ['properties', 'open', 'properties', 'deep'],
    ['properties', 'closed', 'properties', 'deep'],
    ['properties'],
    ['properties', 'choice', 'oneOf'],
    ['properties', 'choice', 'oneOf', '-'],
    ['properties', 'choice', 'oneOf', '00'],
  ];
  const pointerTo = (tokens: string[]): string =>
    `${P}Holder/${tokens.map((token) => encodeURIComponent(token).split('~').join('~0')).join('/')}`;

  it('answers `true` for a pointer to a schema written `true`, as for a `$ref` to a component written `true`', () => {
    for (const tokens of toTrue) {
      expect(schemaAtPointer(holder, tokens), tokens.join('/')).toBe(true);
      expect(schemaRefTarget(pointerTo(tokens), schemas), tokens.join('/')).toBe(true);
      expect(componentSchemaOf(pointerTo(tokens), schemas), tokens.join('/')).toBe(true);
      // The value that the document wrote there is the same `true`. The readers of a property schema ask for it.
      expect(schemaRefValue(pointerTo(tokens), schemas), tokens.join('/')).toBe(true);
    }
    expect(schemaRefTarget(`${P}Any`, schemas)).toBe(true);
    // A pointer to a `$ref` lands on that `$ref`, and the reader follows it in its turn.
    expect(schemaAtPointer(holder, ['properties', 'via'])).toBe(schemas['Holder']!.properties!['via']);
    expect(schemaAtPointer(holder, ['additionalProperties'])).toEqual(ref('Any'));
  });

  it('answers none for `false`, for what is no schema, and for a `true` no schema stands at', () => {
    for (const tokens of toNone) {
      expect(schemaAtPointer(holder, tokens), tokens.join('/')).toBeUndefined();
      expect(schemaRefTarget(pointerTo(tokens), schemas), tokens.join('/')).toBeUndefined();
    }
    // The answer for a component written `false` is as before. A pointer into a boolean component names nothing.
    expect(schemaRefTarget(`${P}Never`, schemas)).toBe(false);
    expect(schemaRefTarget(`${P}Any/properties/x`, schemas)).toBeUndefined();
    expect(schemaAtPointer(TRUE, ['properties', 'x'])).toBeUndefined();
    expect(schemaAtPointer(TRUE, [])).toBe(true);
  });

  it('answers the settle `LANDS_ON_TRUE` for it, and no step', () => {
    for (const tokens of toTrue) expect(pointerSteps(holder, tokens, schemas), tokens.join('/')).toBe(LANDS_ON_TRUE);
    expect(LANDS_ON_TRUE).toEqual({ landsOn: true });
    // A step leads to a Schema Object: no step of a walk holds a boolean.
    for (const tokens of [
      ['properties', 'text'],
      ['properties', 'list'],
      ['properties', 'via'],
      ['properties', 'both', 'allOf', '0'],
    ]) {
      const steps = pointerSteps(holder, tokens, schemas);
      expect(Array.isArray(steps), tokens.join('/')).toBe(true);
      for (const step of steps as { next: unknown }[]) expect(typeof step.next, tokens.join('/')).toBe('object');
    }
    // An `additionalProperties` that names `true` through a `$ref` is the `true` that it names (#767), for a
    // pointer that ends there.
    expect(pointerSteps(holder, ['additionalProperties'], schemas)).toBe(LANDS_ON_TRUE);
    for (const name of ['Dict', 'DictAlias', 'DictPointer']) {
      expect(pointerSteps(schemas[name]!, ['additionalProperties'], schemas), name).toBe(LANDS_ON_TRUE);
    }
    // A keyword beside the `$ref` keeps it a reference: a schema with a keyword (an OAS 3.1 reading).
    expect(pointerSteps(schemas['DictDescribed']!, ['additionalProperties'], schemas)).toHaveLength(1);
    // A `$ref` to `false` in a map with no pattern is the value schema, as before (#746).
    expect(pointerSteps(schemas['DictClosed']!, ['additionalProperties'], schemas)).toHaveLength(1);
    // A property with the name `additionalProperties` is not that keyword.
    const named = written({ type: 'object', properties: { additionalProperties: ref('Any') } });
    expect(pointerSteps(named, ['properties', 'additionalProperties'], schemas)).toHaveLength(1);
  });

  it('answers the settle the problem it did for everything else', () => {
    for (const tokens of toNone) {
      const steps = pointerSteps(holder, tokens, schemas);
      expect('problem' in steps, tokens.join('/')).toBe(true);
    }
    expect(pointerSteps(holder, ['properties', 'closed'], schemas)).toEqual({ problem: 'no schema at that pointer' });
    expect(pointerSteps(holder, ['properties', 'open', 'properties', 'deep'], schemas)).toEqual({
      problem: 'no schema at that pointer',
    });
    expect(pointerSteps(schemas['Dict']!, ['additionalProperties', 'properties', 'deep'], schemas)).toEqual({
      problem: 'no schema at that pointer',
    });
    expect(pointerSteps(TRUE, ['properties', 'x'], schemas)).toEqual({ problem: 'no schema at that pointer' });
    expect(pointerSteps(holder, [], schemas)).toEqual([]);
  });

  it('gives the readers ahead of the IR no Schema Object to ask: `unknown`, no array, no model, read through as `true`', () => {
    for (const tokens of toTrue) {
      const pointer = pointerTo(tokens);
      expect(pointerTypesAsUnknown(pointer, schemas), pointer).toBe(true);
      expect(pointerTypesAsArray(pointer, schemas), pointer).toBe(false);
      expect(pointerTypesAsModel(pointer, schemas), pointer).toBe(false);
      expect(pointerModelIdentity(pointer, schemas), pointer).toBeUndefined();
      // The reader that types the landing in the place of the pointer gets the `true`, as for a `$ref` to `Any`.
      expect(pointerReadThrough(pointer, schemas), pointer).toBe(true);
    }
    expect(pointerReadThrough(pointerTo(['properties', 'closed']), schemas)).toBeUndefined();
    expect(pointerReadThrough(pointerTo(['nullable']), schemas)).toBeUndefined();
    // The same answers as for a pointer where the settle types nothing, and not those for a typed schema.
    expect(pointerTypesAsUnknown(pointerTo(['properties', 'closed']), schemas)).toBe(true);
    expect(pointerTypesAsUnknown(pointerTo(['properties', 'text']), schemas)).toBe(false);
    expect(pointerTypesAsArray(pointerTo(['properties', 'list']), schemas)).toBe(true);
  });
});
