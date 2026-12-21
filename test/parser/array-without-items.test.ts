import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec, type ParseOptions } from '../../src/parser/parse.js';
import { arraysWithItems } from '../../src/parser/inline-models.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { contractChanges, textOnlyExit } from '../differ/without-text.js';
import { diffCommand } from '../../src/cli/diff.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * workos/oagen#866: an array schema that declares no `items` is an array of
 * any value, which is what `items: {}` says. `{ type: 'array' }` was
 * `unknown` with a warning where it was written, and a model without fields
 * as a component, with each `$ref` to it that model. `parseSpec` now writes
 * `items: {}` into each such schema before a reader runs
 * (`arraysWithItems`), so the two spellings are one document to each reader.
 */

type Doc = Record<string, unknown>;
type Version = (typeof VERSIONS)[number];
const VERSIONS = ['3.1.0', '3.0.3'] as const;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});
const warnings = (): string[] => warn.mock.calls.map(([message]) => String(message));

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-array-without-items-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown, options?: ParseOptions): Promise<ApiSpec> => parseSpec(await writeDoc(doc), options);

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const ok = (schema: unknown, more: Doc = {}) => ({ description: 'OK', ...json(schema), ...more });
const string = { type: 'string' };
const integer = { type: 'integer' };

/** `GET /pets/{petId}` (`getPet`) that returns `Pet`, around `schemas`. */
const petDocument = (openapi: Version, schemas: Doc, more: Doc = {}): Doc => ({
  openapi,
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
        responses: { '200': ok(ref('Pet')) },
      },
    },
  },
  components: { schemas },
  ...more,
});

// ---------------------------------------------------------------- the twin

const ONE_SCHEMA = ['items', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else'];
const SCHEMA_MAPS = ['properties', 'patternProperties'];
const SCHEMA_LISTS = ['allOf', 'oneOf', 'anyOf', 'prefixItems'];
const isObject = (value: unknown): value is Doc => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `schema` with `items: {}` in each schema under it whose `type` names `array` and that holds no `items`. */
function schemaWithItems(schema: unknown): unknown {
  if (!isObject(schema)) return schema;
  const out: Doc = {};
  for (const [key, value] of Object.entries(schema)) {
    if (ONE_SCHEMA.includes(key)) out[key] = schemaWithItems(value);
    else if (SCHEMA_MAPS.includes(key) && isObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, held]) => [name, schemaWithItems(held)]));
    } else if (SCHEMA_LISTS.includes(key) && Array.isArray(value)) out[key] = value.map(schemaWithItems);
    else out[key] = value;
  }
  const type = out['type'];
  const named = type === 'array' || (Array.isArray(type) && type.includes('array'));
  if (named && out['items'] === undefined) out['items'] = {};
  return out;
}

/**
 * The twin of a document: the same document with `items: {}` written by
 * hand. It is made with no code of the parser: each value under a key
 * `schema`, and each entry of `components.schemas`, goes through
 * `schemaWithItems`.
 */
function withItems(node: unknown, key = ''): unknown {
  if (Array.isArray(node)) return node.map((entry) => withItems(entry));
  if (!isObject(node)) return node;
  if (key === 'schema') return schemaWithItems(node);
  const out: Doc = {};
  for (const [name, value] of Object.entries(node)) {
    if (name === 'schemas' && key === 'components' && isObject(value)) {
      out[name] = Object.fromEntries(Object.entries(value).map(([n, schema]) => [n, schemaWithItems(schema)]));
    } else out[name] = withItems(value, name);
  }
  return out;
}

// --------------------------------------------------------------- rendering

const modelsOf = (spec: ApiSpec): Map<string, Model> => new Map(spec.models.map((model) => [model.name, model]));

function show(type: TypeRef | undefined, spec: ApiSpec, depth = 0): string {
  if (type === undefined) return '(none)';
  switch (type.kind) {
    case 'primitive':
      return type.format ? `${type.type}(${type.format})` : type.type;
    case 'array':
      return `${show(type.items, spec, depth)}[]`;
    case 'map':
      return `map<${show(type.valueType, spec, depth)}>`;
    case 'nullable':
      return `${show(type.inner, spec, depth)} | null`;
    case 'union':
      return `(${type.variants.map((variant) => show(variant, spec, depth)).join(' | ')})`;
    case 'model': {
      const model = modelsOf(spec).get(type.name);
      if (!model) return `${type.name} (NO SUCH MODEL)`;
      if (depth > 0) return type.name;
      const fields = model.fields.map((f) => `${f.name}: ${show(f.type, spec, depth + 1)}`).join(', ');
      const variants = model.variants ? ` of ${model.variants.map((v) => show(v, spec, depth + 1)).join(' | ')}` : '';
      return `${type.name} { ${fields} }${variants}`;
    }
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return JSON.stringify(type.value);
    default:
      return JSON.stringify(type);
  }
}

const limitsOf = (holder: { constraints?: unknown } | undefined): string =>
  holder?.constraints ? ` ${JSON.stringify(holder.constraints)}` : '';
const operationsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((service) => service.operations);
const operationOf = (spec: ApiSpec, id: string): Operation => {
  const found = operationsOf(spec).find((operation) => operation.operationId === id);
  if (!found) throw new Error(`no operation ${id}`);
  return found;
};
const fieldOf = (spec: ApiSpec, name: string, model = 'Pet') =>
  spec.models.find((m) => m.name === model)?.fields.find((f) => f.name === name);
const parameterOf = (spec: ApiSpec, id: string, name: string) => {
  const operation = operationOf(spec, id);
  return [...operation.pathParams, ...operation.queryParams, ...operation.headerParams].find((p) => p.name === name);
};
const typed = (spec: ApiSpec, holder: { type: TypeRef; constraints?: unknown } | undefined): string =>
  holder ? `${show(holder.type, spec)}${limitsOf(holder)}` : '(nothing there)';
/** The models and the enums of the document, less `Pet` and the fixed components. */
const namesOf = (spec: ApiSpec): string =>
  [
    ...spec.models.map((model) => `${model.name} { ${model.fields.map((f) => f.name).join(', ')} }`),
    ...spec.enums.map((entry) => `enum ${entry.name}`),
  ]
    .filter((name) => !/^(Pet|Tag) \{/.test(name))
    .join('; ') || '(none)';
/** The type of `Pet.tags`, then the models and the enums beside `Pet`. */
const tagsLine = (spec: ApiSpec): string => `${typed(spec, fieldOf(spec, 'tags'))}; ${namesOf(spec)}`;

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
 * `diffSpecs` reports nothing between the two documents but the text one
 * of them writes, in either direction, and `oagen diff` exits 1 for that
 * text and 0 without it.
 */
async function expectNoDiff(first: unknown, second: unknown, label = ''): Promise<void> {
  const [a, b] = [await parse(first), await parse(second)];
  expect(contractChanges(a, b), label).toEqual([]);
  expect(contractChanges(b, a), label).toEqual([]);
  expect(await diffExit(first, second), label).toBe(textOnlyExit(a, b));
  expect(await diffExit(second, first), label).toBe(textOnlyExit(b, a));
}
/** The document is one IR with its twin, and prints the same warnings. */
async function expectOneIrWithTwin(doc: Doc, label: string): Promise<ApiSpec> {
  warn.mockClear();
  const spec = await parse(doc);
  const printed = warnings();
  warn.mockClear();
  expect(await parse(withItems(doc)), label).toEqual(spec);
  expect(warnings(), label).toEqual(printed);
  return spec;
}

// ---------------------------------------------------- the documents of #866

const Labels = { description: 'Labels.' };
const pet = (tags: unknown): Doc => ({ type: 'object', properties: { tags } });
/** The files of the issue: `Pet.tags` is the schema in place, or a `$ref` to `Tags`. */
const issueDocuments = (openapi: Version): Record<string, Doc> => {
  const named = (Tags: Doc) => petDocument(openapi, { Labels, Tags, Pet: pet(ref('Tags')) });
  return {
    'inline.json': petDocument(openapi, { Labels, Pet: pet({ type: 'array' }) }),
    'type.json': named({ type: 'array' }),
    'nullable.json': named(openapi === '3.1.0' ? { type: ['array', 'null'] } : { type: 'array', nullable: true }),
    'all-of.json': named({ type: 'array', allOf: [ref('Labels')] }),
    'all-of-only.json': named({ allOf: [ref('Labels'), { type: 'array' }] }),
    'sibling.json': named({ ...ref('Labels'), type: 'array' }),
    'items.json': named({ type: 'array', items: {} }),
    'max-items.json': named({ type: 'array', maxItems: 3 }),
    'one-of.json': named(
      openapi === '3.1.0'
        ? { oneOf: [{ type: 'array' }, { type: 'null' }] }
        : { oneOf: [{ type: 'array' }], nullable: true },
    ),
    'inline-items.json': petDocument(openapi, { Labels, Pet: pet({ type: 'array', items: {} }) }),
  };
};

describe('#866 an array schema that declares no `items` is an array of any value', () => {
  describe('the documents of the issue', () => {
    it('are `unknown[]` in each file, with no `Tags` model and no warning (OpenAPI 3.1.0)', async () => {
      const lines: string[] = [];
      for (const [file, doc] of Object.entries(issueDocuments('3.1.0'))) {
        lines.push(`${file} tags: ${tagsLine(await expectOneIrWithTwin(doc, file))}`);
      }
      expect(warnings()).toEqual([]);
      // Before: `inline.json` was `unknown` with a warning, `items.json` and `inline-items.json` were
      // `unknown[]`, and each other file was the model `Tags` (`Tags | null` in `nullable.json` and
      // `one-of.json`) beside `Tags {  }`.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "inline.json tags: unknown[]; (none)
        type.json tags: unknown[]; (none)
        nullable.json tags: unknown[] | null; (none)
        all-of.json tags: unknown[]; (none)
        all-of-only.json tags: unknown[]; (none)
        sibling.json tags: unknown[]; (none)
        items.json tags: unknown[]; (none)
        max-items.json tags: unknown[] {"maxItems":3}; (none)
        one-of.json tags: unknown[] | null; (none)
        inline-items.json tags: unknown[]; (none)"
      `);
    });

    it('are the same on OpenAPI 3.0.3, where nothing beside a `$ref` is read', async () => {
      const lines: string[] = [];
      for (const [file, doc] of Object.entries(issueDocuments('3.0.3'))) {
        lines.push(`${file} tags: ${tagsLine(await expectOneIrWithTwin(doc, file))}`);
      }
      expect(warnings()).toEqual([]);
      // `sibling.json` is the `$ref` to `Labels` on OAS 3.0: the `type` beside a Reference Object is not
      // read (workos/oagen#790), so there is no array to give `items` to. It was `unknown` before too.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "inline.json tags: unknown[]; (none)
        type.json tags: unknown[]; (none)
        nullable.json tags: unknown[] | null; (none)
        all-of.json tags: unknown[]; (none)
        all-of-only.json tags: unknown[]; (none)
        sibling.json tags: unknown; (none)
        items.json tags: unknown[]; (none)
        max-items.json tags: unknown[] {"maxItems":3}; (none)
        one-of.json tags: unknown[] | null; (none)
        inline-items.json tags: unknown[]; (none)"
      `);
    });

    it.each(VERSIONS)('give `oagen diff` nothing to report between two spellings, OpenAPI %s', async (openapi) => {
      const documents = issueDocuments(openapi);
      const plain = ['inline.json', 'type.json', 'all-of.json', 'all-of-only.json', 'items.json', 'inline-items.json'];
      // On OAS 3.1 the `type` beside the `$ref` is read, and `sibling.json` is one more spelling.
      if (openapi === '3.1.0') plain.push('sibling.json');
      for (const file of plain.slice(1)) await expectNoDiff(documents[plain[0]!], documents[file], file);
      await expectNoDiff(documents['nullable.json'], documents['one-of.json'], 'the two nullable spellings');
      // The `null` that `nullable.json` writes is a difference in the document, and the diff reports it alone.
      const report = diffSpecs(await parse(documents['type.json']), await parse(documents['nullable.json']));
      expect(JSON.stringify(report.changes)).toContain('field-type-changed');
      expect(JSON.stringify(report.changes)).not.toContain('model-removed');
    });
  });

  // ------------------------------------------------------------- each site

  interface Placed {
    pet?: Doc;
    parameters?: Doc[];
    getPetResponse?: Doc;
    paths?: Doc;
    components?: Doc;
    webhooks?: Doc;
    read: (spec: ApiSpec) => string;
  }
  const object = (properties: Doc): Doc => ({ type: 'object', properties: { name: string, ...properties } });
  const paged = (spec: ApiSpec): string => {
    const operation = operationOf(spec, 'listTags');
    const { pagination } = operation;
    const list = pagination
      ? `, a ${pagination.strategy} list of ${show(pagination.itemType, spec)} at ${pagination.dataPath ?? '(no path)'}`
      : '';
    return `${show(operation.response, spec)}${list}`;
  };
  /** Each place that holds a schema `x`, and the type the IR has there. */
  const SITES: Record<string, (x: unknown) => Placed> = {
    'a field': (x) => ({ pet: object({ tags: x }), read: (spec) => typed(spec, fieldOf(spec, 'tags')) }),
    'the items of an array': (x) => ({
      pet: object({ nested: { type: 'array', items: x } }),
      read: (spec) => typed(spec, fieldOf(spec, 'nested')),
    }),
    'the values of a map': (x) => ({
      pet: object({ byKey: { type: 'object', additionalProperties: x } }),
      read: (spec) => typed(spec, fieldOf(spec, 'byKey')),
    }),
    'the values of a pattern': (x) => ({
      pet: object({ byPattern: { type: 'object', patternProperties: { '^x-': x } } }),
      read: (spec) => typed(spec, fieldOf(spec, 'byPattern')),
    }),
    'a variant of a union': (x) => ({
      pet: object({ either: { oneOf: [x, integer] } }),
      read: (spec) => typed(spec, fieldOf(spec, 'either')),
    }),
    'under a nullable wrapper': (x) => ({
      pet: object({ tags: { anyOf: [x, { type: 'null' }] } }),
      read: (spec) => typed(spec, fieldOf(spec, 'tags')),
    }),
    'the one member of an `allOf`': (x) => ({
      pet: object({ tags: { allOf: [x] } }),
      read: (spec) => typed(spec, fieldOf(spec, 'tags')),
    }),
    'a member of an `allOf` beside text': (x) => ({
      pet: object({ tags: { allOf: [x, { description: 'The tags.' }] } }),
      read: (spec) => typed(spec, fieldOf(spec, 'tags')),
    }),
    'a property of an `allOf` member': (x) => ({
      pet: { allOf: [object({ tags: x }), { type: 'object', properties: { age: integer } }] },
      read: (spec) => typed(spec, fieldOf(spec, 'tags')),
    }),
    'a property that two members declare': (x) => ({
      pet: {
        allOf: [
          { type: 'object', properties: { tags: x } },
          { type: 'object', properties: { tags: { description: 'The tags.' } } },
        ],
      },
      read: (spec) => typed(spec, fieldOf(spec, 'tags')),
    }),
    'a query parameter': (x) => ({
      parameters: [{ name: 'q', in: 'query', schema: x }],
      read: (spec) => typed(spec, parameterOf(spec, 'getPet', 'q')),
    }),
    'a header parameter': (x) => ({
      parameters: [{ name: 'X-Tags', in: 'header', schema: x }],
      read: (spec) => typed(spec, parameterOf(spec, 'getPet', 'X-Tags')),
    }),
    'the `content` of a parameter': (x) => ({
      parameters: [{ name: 'q', in: 'query', ...json(x) }],
      read: (spec) => typed(spec, parameterOf(spec, 'getPet', 'q')),
    }),
    'a `components/parameters` entry': (x) => ({
      parameters: [{ $ref: '#/components/parameters/Q' }],
      components: { parameters: { Q: { name: 'q', in: 'query', schema: x } } },
      read: (spec) => typed(spec, parameterOf(spec, 'getPet', 'q')),
    }),
    'a request body': (x) => ({
      paths: {
        '/tags': { post: { operationId: 'createTags', requestBody: json(x), responses: { '200': ok(ref('Pet')) } } },
      },
      read: (spec) => show(operationOf(spec, 'createTags').requestBody, spec),
    }),
    'a response body': (x) => ({
      paths: { '/tags': { get: { operationId: 'listTags', responses: { '200': ok(x) } } } },
      read: paged,
    }),
    'a `components/responses` entry': (x) => ({
      paths: {
        '/tags': {
          get: { operationId: 'listTags', responses: { '200': { $ref: '#/components/responses/TagsResponse' } } },
        },
      },
      components: { responses: { TagsResponse: ok(x) } },
      read: paged,
    }),
    'a response header': (x) => ({
      getPetResponse: ok(ref('Pet'), { headers: { 'X-Tags': { schema: x } } }),
      read: (spec) =>
        typed(
          spec,
          (operationOf(spec, 'getPet').responseHeaders ?? []).find((header) => header.name === 'X-Tags'),
        ),
    }),
    'the `data` of a list envelope': (x) => ({
      paths: {
        '/tags': {
          get: {
            operationId: 'listTags',
            parameters: [
              { name: 'after', in: 'query', schema: string },
              { name: 'limit', in: 'query', schema: integer },
            ],
            responses: {
              '200': ok({
                type: 'object',
                properties: { data: x, list_metadata: { type: 'object', properties: { after: string } } },
                required: ['data', 'list_metadata'],
              }),
            },
          },
        },
      },
      read: paged,
    }),
    'a webhook payload': (x) => ({
      webhooks: {
        tagsChanged: {
          post: { operationId: 'tagsChanged', requestBody: json(x), responses: { '200': { description: 'OK' } } },
        },
      },
      read: (spec) => show((spec.webhooks ?? [])[0]?.requestBody, spec),
    }),
    'a callback payload': (x) => ({
      paths: {
        '/tags': {
          post: {
            operationId: 'createTags',
            requestBody: json({ type: 'object', properties: { url: string } }),
            responses: { '200': ok(ref('Pet')) },
            callbacks: {
              onTags: {
                '{$request.body#/url}': {
                  post: { operationId: 'onTags', requestBody: json(x), responses: { '200': { description: 'OK' } } },
                },
              },
            },
          },
        },
      },
      read: (spec) => show((operationOf(spec, 'createTags').callbacks ?? [])[0]?.requestBody, spec),
    }),
  };

  const Tag = { type: 'object', properties: { label: string } };
  const TagList = { type: 'array', items: ref('Tag') };
  const FIXED: Doc = {
    Labels,
    Tag,
    TagList,
    TagListAlias: ref('TagList'),
    NullableTagList: { type: 'array', nullable: true, items: ref('Tag') },
  };
  type Form = 'in place' | 'a component, declared first' | 'a component, declared last';
  const FORMS: Form[] = ['in place', 'a component, declared first', 'a component, declared last'];
  /** The document with `schema` at the site, in place or as a `$ref` to the component `Tags`. */
  function siteDocument(openapi: Version, schema: Doc, form: Form, site: (x: unknown) => Placed, more: Doc = {}) {
    const placed = site(form === 'in place' ? schema : ref('Tags'));
    const tags = form === 'in place' ? {} : { Tags: schema };
    const others = { ...FIXED, ...more };
    const Pet = placed.pet ?? object({});
    const schemas = form === 'a component, declared last' ? { Pet, ...others, ...tags } : { ...tags, ...others, Pet };
    const document: Doc = {
      openapi,
      info: { title: 'Sites', version: '1.0.0' },
      paths: {
        '/pets/{petId}': {
          get: {
            operationId: 'getPet',
            parameters: [{ name: 'petId', in: 'path', required: true, schema: string }, ...(placed.parameters ?? [])],
            responses: { '200': placed.getPetResponse ?? ok(ref('Pet')) },
          },
        },
        ...placed.paths,
      },
      ...(placed.webhooks ? { webhooks: placed.webhooks } : {}),
      components: { ...placed.components, schemas },
    };
    return { document, read: placed.read };
  }

  describe('at each site that holds a schema', () => {
    it.each(VERSIONS)('is `unknown[]` in place and as a `$ref`, one IR with its twin, OpenAPI %s', async (openapi) => {
      const lines: string[] = [];
      for (const [name, site] of Object.entries(SITES)) {
        const read = new Set<string>();
        for (const form of FORMS) {
          const { document, read: at } = siteDocument(openapi, { type: 'array' }, form, site);
          const spec = await expectOneIrWithTwin(document, `${name}, ${form}`);
          expect(
            spec.models.map((model) => model.name),
            `${name}, ${form}`,
          ).not.toContain('Tags');
          read.add(at(spec));
        }
        lines.push(`${name}: ${[...read].join(' / ')}`);
      }
      expect(warnings()).toEqual([]);
      // One type for each site: the three forms agree. Before, in place was `unknown` with a warning (and
      // the `data` of a list envelope `string[]`, the default item type), and the `$ref` was the model `Tags`.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a field: unknown[]
        the items of an array: unknown[][]
        the values of a map: map<unknown[]>
        the values of a pattern: map<unknown[]>
        a variant of a union: (unknown[] | integer)
        under a nullable wrapper: unknown[] | null
        the one member of an \`allOf\`: unknown[]
        a member of an \`allOf\` beside text: unknown[]
        a property of an \`allOf\` member: unknown[]
        a property that two members declare: unknown[]
        a query parameter: unknown[]
        a header parameter: unknown[]
        the \`content\` of a parameter: unknown[]
        a \`components/parameters\` entry: unknown[]
        a request body: unknown[]
        a response body: unknown[]
        a \`components/responses\` entry: unknown[]
        a response header: unknown[]
        the \`data\` of a list envelope: unknown[], a cursor list of unknown at data
        a webhook payload: unknown[]
        a callback payload: unknown[]"
      `);
    });
  });

  // ------------------------------------------------------- other spellings

  /** A table: each schema as the component `Tags` and in place, `Pet.tags` then the models. */
  async function table(openapi: Version, rows: Record<string, Doc>, more: Doc = {}): Promise<string> {
    const lines: string[] = [];
    for (const [label, schema] of Object.entries(rows)) {
      const cells: string[] = [];
      for (const form of ['a component, declared first', 'in place'] as const) {
        const { document } = siteDocument(openapi, schema, form, SITES['a field']!, more);
        warn.mockClear();
        const spec = await expectOneIrWithTwin(document, `${label}, ${form}`);
        cells.push(`${tagsLine(spec)}${warnings().length > 0 ? ` !! ${warnings().length} warning(s)` : ''}`);
      }
      lines.push(
        cells[0] === cells[1]
          ? `${label}: ${cells[0]}`
          : `${label}:\n  a component: ${cells[0]}\n  in place: ${cells[1]}`,
      );
    }
    return lines.join('\n');
  }

  describe('in each other spelling of an array that declares no `items`', () => {
    it('reads the `type` in a list, beside limits and text, and in a composition', async () => {
      expect(
        await table('3.1.0', {
          "type: ['array', 'string']": { type: ['array', 'string'] },
          "type: ['string', 'array', 'null']": { type: ['string', 'array', 'null'] },
          "type: ['array', 'integer', 'boolean']": { type: ['array', 'integer', 'boolean'] },
          "type: ['array', 'object']": { type: ['array', 'object'] },
          "type: ['array', 'object'] with properties": { type: ['array', 'object'], properties: { a: string } },
          prefixItems: { type: 'array', prefixItems: [string, integer] },
          contains: { type: 'array', contains: string },
          uniqueItems: { type: 'array', uniqueItems: true },
          'minItems and maxItems': { type: 'array', minItems: 1, maxItems: 3 },
          'a description': { type: 'array', description: 'The tags.' },
          'a `not`': { type: 'array', not: { type: 'null' } },
          'an `allOf` of limits beside the type': { type: 'array', allOf: [{ maxItems: 3 }] },
          'the one member of an `allOf`': { allOf: [{ type: 'array' }] },
          'an `allOf` of the type and limits': { allOf: [{ type: 'array' }, { maxItems: 3 }] },
          'an `allOf` in an `allOf`': { allOf: [{ allOf: [{ type: 'array' }] }] },
          'an `anyOf` with a string': { anyOf: [{ type: 'array' }, string] },
          'an `anyOf` of `null` and the type': { anyOf: [{ type: 'null' }, { type: 'array' }] },
          'an array of such an array': { type: 'array', items: { type: 'array' } },
          'a map of such an array': { type: 'object', additionalProperties: { type: 'array' } },
        }),
      ).toMatchInlineSnapshot(`
        "type: ['array', 'string']: (unknown[] | string); (none)
        type: ['string', 'array', 'null']: (string | unknown[]) | null; (none)
        type: ['array', 'integer', 'boolean']: (unknown[] | integer | boolean); (none)
        type: ['array', 'object']:
          a component: (unknown[] | Tags {  }); Tags {  }
          in place: (unknown[] | map<unknown>); (none)
        type: ['array', 'object'] with properties:
          a component: (unknown[] | Tags { a: string }); Tags { a }
          in place: (unknown[] | PetTags { a: string }); PetTags { a }
        prefixItems: unknown[]; (none)
        contains: unknown[] {"contains":{"type":"string"}}; (none)
        uniqueItems: unknown[] {"uniqueItems":true}; (none)
        minItems and maxItems: unknown[] {"minItems":1,"maxItems":3}; (none)
        a description: unknown[]; (none)
        a \`not\`: unknown[] {"not":{"type":"null"}}; (none)
        an \`allOf\` of limits beside the type: unknown[] {"maxItems":3}; (none)
        the one member of an \`allOf\`: unknown[]; (none)
        an \`allOf\` of the type and limits: unknown[] {"maxItems":3}; (none)
        an \`allOf\` in an \`allOf\`: unknown[]; (none)
        an \`anyOf\` with a string:
          a component: Tags {  } of unknown[] | string; Tags {  }
          in place: (unknown[] | string); (none)
        an \`anyOf\` of \`null\` and the type: unknown[] | null; (none)
        an array of such an array: unknown[][]; (none)
        a map of such an array:
          a component: Tags { additionalProperties: map<unknown[]> }; Tags { additionalProperties }
          in place: map<unknown[]>; (none)"
      `);
    });

    it('builds no model from a keyword for an object beside `type: array`', async () => {
      // JSON Schema applies `properties` to an object only, and the `type` admits none. Before, the
      // component was the model of those properties, and the same schema in place was `unknown`.
      expect(
        await table('3.1.0', {
          properties: { type: 'array', properties: { a: string } },
          'properties and required': { type: 'array', properties: { a: string }, required: ['a'] },
          additionalProperties: { type: 'array', additionalProperties: string },
          patternProperties: { type: 'array', patternProperties: { '^x-': string } },
        }),
      ).toMatchInlineSnapshot(`
        "properties: unknown[]; (none)
        properties and required: unknown[]; (none)
        additionalProperties: unknown[]; (none)
        patternProperties: unknown[]; (none)"
      `);
    });

    it('reads a list of one entry as the type (workos/oagen#919): `[array]` is an array, with `items` or without', async () => {
      // `parseSpec` writes `type: ['array']` as `type: 'array'` (`typeListsOfOneType`). Before #919 the
      // readers did not read the list, and each row was `unknown`, with two warnings as a component and one
      // in place. The component built a fieldless model before #910.
      expect(
        await table('3.1.0', {
          "type: ['array']": { type: ['array'] },
          "type: ['array'] with `items: {}`": { type: ['array'], items: {} },
          "type: ['array'] with `items` of strings": { type: ['array'], items: string },
        }),
      ).toMatchInlineSnapshot(`
        "type: ['array']: unknown[]; (none)
        type: ['array'] with \`items: {}\`: unknown[]; (none)
        type: ['array'] with \`items\` of strings: string[]; (none)"
      `);
    });
  });

  describe('where the items come from another place', () => {
    // No typed item becomes `unknown`: the readers read a composition that types the schema before its
    // `items`, so the `items: {}` beside it hides nothing. Each row is the type it was before.
    const rows: Record<string, Doc> = {
      'an `allOf` of `items` beside the type': { type: 'array', allOf: [{ items: string }] },
      'an `allOf` of a `$ref` to an array component': { type: 'array', allOf: [ref('TagList')] },
      'the same through two `$ref`s': { type: 'array', allOf: [ref('TagListAlias')] },
      'an `allOf` of that `$ref` and limits': { type: 'array', allOf: [ref('TagList'), { maxItems: 3 }] },
      'a `oneOf` of two `items`': { type: 'array', oneOf: [{ items: string }, { items: integer }] },
      'an `anyOf` of two `items`': { type: 'array', anyOf: [{ items: string }, { items: integer }] },
      'a `$ref` to an array component beside the type': { ...ref('TagList'), type: 'array' },
      'a nullable type, an `allOf` of the `$ref`': { type: 'array', nullable: true, allOf: [ref('TagList')] },
      'an `allOf` of a `$ref` to a nullable array': { type: 'array', allOf: [ref('NullableTagList')] },
      'an `allOf` of a typed array beside the type': { type: 'array', allOf: [{ type: 'array', items: string }] },
      'an `allOf` in an `allOf` of `items`': { type: 'array', allOf: [{ allOf: [{ items: string }] }] },
      'a type list with `string`, an `allOf` of `items`': { type: ['array', 'string'], allOf: [{ items: string }] },
      'an `allOf` of an annotating `$ref` and `items`': { type: 'array', allOf: [ref('Labels'), { items: string }] },
      'an `allOf` of the type and a `$ref`': { allOf: [{ type: 'array' }, ref('TagList')] },
      'an `allOf` of a `$ref` and the type with limits': { allOf: [ref('TagList'), { type: 'array', maxItems: 3 }] },
    };

    it.each(VERSIONS)('keeps the items that a composition brings, OpenAPI %s', async (openapi) => {
      const read = await table(openapi, rows);
      expect(read).not.toContain('unknown');
      expect(warnings()).toEqual([]);
      if (openapi === '3.1.0') {
        expect(read).toMatchInlineSnapshot(`
          "an \`allOf\` of \`items\` beside the type: string[]; (none)
          an \`allOf\` of a \`$ref\` to an array component: Tag { label: string }[]; (none)
          the same through two \`$ref\`s: Tag { label: string }[]; (none)
          an \`allOf\` of that \`$ref\` and limits: Tag { label: string }[] {"maxItems":3}; (none)
          a \`oneOf\` of two \`items\`:
            a component: Tags {  } of string[] | integer[]; Tags {  }
            in place: (string[] | integer[]); (none)
          an \`anyOf\` of two \`items\`:
            a component: Tags {  } of string[] | integer[]; Tags {  }
            in place: (string[] | integer[]); (none)
          a \`$ref\` to an array component beside the type: Tag { label: string }[]; (none)
          a nullable type, an \`allOf\` of the \`$ref\`: Tag { label: string }[] | null; (none)
          an \`allOf\` of a \`$ref\` to a nullable array: Tag { label: string }[]; (none)
          an \`allOf\` of a typed array beside the type: string[]; (none)
          an \`allOf\` in an \`allOf\` of \`items\`: string[]; (none)
          a type list with \`string\`, an \`allOf\` of \`items\`: (string[] | string); (none)
          an \`allOf\` of an annotating \`$ref\` and \`items\`: string[]; (none)
          an \`allOf\` of the type and a \`$ref\`: Tag { label: string }[]; (none)
          an \`allOf\` of a \`$ref\` and the type with limits: Tag { label: string }[] {"maxItems":3}; (none)"
        `);
      } else {
        // On OAS 3.0 nothing beside a `$ref` is read, so that row keeps the `null` of nothing: the same type.
        expect(read).toBe(await table('3.1.0', rows));
      }
    });

    it('keeps them in a type list with `null` and in a `oneOf` with `null` (OpenAPI 3.1.0)', async () => {
      expect(
        await table('3.1.0', {
          "type: ['array', 'null'], an `allOf` of the `$ref`": { type: ['array', 'null'], allOf: [ref('TagList')] },
          'a `oneOf` of the `$ref` and `null` beside the type': {
            type: 'array',
            oneOf: [ref('TagList'), { type: 'null' }],
          },
        }),
      ).toMatchInlineSnapshot(`
        "type: ['array', 'null'], an \`allOf\` of the \`$ref\`: Tag { label: string }[] | null; (none)
        a \`oneOf\` of the \`$ref\` and \`null\` beside the type: Tag { label: string }[] | null; (none)"
      `);
    });

    it('conjoins the `items` of a second declaration of the property', async () => {
      const twice = (first: Doc, second: Doc) =>
        petDocument('3.1.0', {
          Pet: {
            allOf: [
              { type: 'object', properties: { tags: first } },
              { type: 'object', properties: { tags: second } },
            ],
          },
        });
      const lines: string[] = [];
      for (const [label, first, second] of [
        ['the type, then `items`', { type: 'array' }, { items: string }],
        ['`items`, then the type', { items: string }, { type: 'array' }],
        ['the type, then a typed array', { type: 'array' }, { type: 'array', items: string }],
        ['the type twice', { type: 'array' }, { type: 'array' }],
        ['the type, then limits', { type: 'array' }, { maxItems: 2 }],
      ] as const) {
        lines.push(`${label}: ${tagsLine(await expectOneIrWithTwin(twice(first, second), label))}`);
      }
      expect(warnings()).toEqual([]);
      // The last two rows were `unknown` with a warning.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "the type, then \`items\`: string[]; (none)
        \`items\`, then the type: string[]; (none)
        the type, then a typed array: string[]; (none)
        the type twice: unknown[]; (none)
        the type, then limits: unknown[] {"maxItems":2}; (none)"
      `);
    });
  });

  describe('what is left as it was', () => {
    it('does not read as an array a schema with no `type`, an `items` that is `false`, or a `$ref`', async () => {
      // Each is one IR with its twin, since the twin writes nothing into them either.
      expect(
        await table(
          '3.1.0',
          {
            '`prefixItems` with no `type`': { prefixItems: [string, integer] },
            '`contains` with no `type`': { contains: string },
            '`maxItems` with no `type`': { maxItems: 3 },
            '`uniqueItems` with no `type`': { uniqueItems: true },
            '`items: false`': { type: 'array', items: false },
            '`items: true`': { type: 'array', items: true },
            'a `$ref` to a model beside the type': { ...ref('Tag'), type: 'array' },
          },
          {},
        ),
      ).toMatchInlineSnapshot(`
        "\`prefixItems\` with no \`type\`: unknown; (none)
        \`contains\` with no \`type\`: unknown {"contains":{"type":"string"}}; (none)
        \`maxItems\` with no \`type\`: unknown {"maxItems":3}; (none)
        \`uniqueItems\` with no \`type\`: unknown {"uniqueItems":true}; (none)
        \`items: false\`:
          a component: unknown; (none) !! 2 warning(s)
          in place: unknown; (none) !! 1 warning(s)
        \`items: true\`: unknown[]; (none)
        a \`$ref\` to a model beside the type:
          a component: Tags { label: string }; Tags { label }
          in place: Tag { label: string }; (none)"
      `);
    });

    it('reads two `$ref` members to arrays as the first array (workos/oagen#864), and two members written inline as before', async () => {
      // Two members written inline are read as neither (#555): that reading does not change. Two `$ref`
      // members to array components are the first `$ref`, as the same `allOf` with the second array
      // written inline is. (Each was a model with no fields, `Tags {  }` and `PetTags {  }`, before #864.)
      const more = { Bare: { type: 'array' }, Typed: { type: 'array', description: 'Any.' } };
      expect(
        await table(
          '3.1.0',
          {
            'an `allOf` of the type and `items`': { allOf: [{ type: 'array' }, { items: string }] },
            'an `allOf` of the type twice': { allOf: [{ type: 'array' }, { type: 'array' }] },
            'an `allOf` of two `$ref`s, one to an array without `items`': { allOf: [ref('TagList'), ref('Typed')] },
            'an `allOf` of two `$ref`s to arrays without `items`': { allOf: [ref('Bare'), ref('Typed')] },
          },
          more,
        ),
      ).toMatchInlineSnapshot(`
        "an \`allOf\` of the type and \`items\`:
          a component: Tags {  }; Tags {  }
          in place: unknown; (none) !! 1 warning(s)
        an \`allOf\` of the type twice:
          a component: Tags {  }; Tags {  }
          in place: unknown; (none) !! 1 warning(s)
        an \`allOf\` of two \`$ref\`s, one to an array without \`items\`: Tag { label: string }[]; (none)
        an \`allOf\` of two \`$ref\`s to arrays without \`items\`: unknown[]; (none)"
      `);
    });
  });

  // ------------------------------------------------------------ the differ

  describe('to `oagen diff`', () => {
    it('admits no value of an enum beside it, as an array with `items` admits none', async () => {
      // A value added to an enum that a response returns is breaking, but where the union beside the enum
      // admits it. `unknown` admits each value, and `{ type: 'array' }` was `unknown`: the union was open.
      const body = (values: string[], array: Doc) =>
        petDocument('3.1.0', {
          Pet: { type: 'object', properties: { tags: { anyOf: [{ type: 'string', enum: values }, array] } } },
        });
      for (const array of [{ type: 'array' }, { type: 'array', items: {} }, { type: 'array', items: string }]) {
        expect(await diffExit(body(['a', 'b'], array), body(['a', 'b', 'c'], array)), JSON.stringify(array)).toBe(2);
      }
      // Beside a schema that is `unknown`, the same change is additive.
      expect(await diffExit(body(['a', 'b'], {}), body(['a', 'b', 'c'], {}))).toBe(1);
    });
  });

  // ------------------------------------------------------- data is no schema

  describe('a value that is data', () => {
    const bare = () => ({ type: 'array' });
    /** A document that holds `{ type: 'array' }` as data in each place the IR carries. */
    const dataDocument = (): Doc =>
      petDocument(
        '3.1.0',
        {
          Pet: {
            type: 'object',
            'x-shape': bare(),
            properties: {
              tags: { type: 'array', default: [bare()], example: bare(), examples: [bare()], 'x-shape': bare() },
              kind: { const: bare() },
              choice: { enum: [bare(), 'a'] },
              note: { type: 'string', default: bare(), example: bare() },
            },
          },
        },
        {
          paths: {
            '/pets/{petId}': {
              get: {
                operationId: 'getPet',
                'x-shape': bare(),
                parameters: [
                  { name: 'petId', in: 'path', required: true, schema: string },
                  { name: 'q', in: 'query', schema: { ...string, default: bare() }, example: bare() },
                ],
                responses: {
                  '200': {
                    description: 'OK',
                    content: {
                      'application/json': {
                        schema: ref('Pet'),
                        example: bare(),
                        examples: { one: { value: bare() } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      );

    it('reaches the IR as written: a `default`, an `example`, a `const`, an `enum` member and an `x-` value', async () => {
      const spec = await parse(dataDocument());
      const text = JSON.stringify(spec);
      // The one array schema of the document, `Pet.tags`, is `unknown[]`. No `items` is written into data.
      expect(show(fieldOf(spec, 'tags')?.type, spec)).toBe('unknown[]');
      expect(text).not.toContain('"items":{}');
      const tags = fieldOf(spec, 'tags');
      expect(tags?.default).toEqual([{ type: 'array' }]);
      expect(tags?.example).toEqual({ type: 'array' });
      expect(fieldOf(spec, 'note')?.default).toEqual({ type: 'array' });
      const q = parameterOf(spec, 'getPet', 'q');
      expect([q?.default, q?.example]).toEqual([{ type: 'array' }, { type: 'array' }]);
      // The IR is the one of the same document with `items: {}` in `tags`, which holds each value as
      // written too. The count is the number of places of the IR that hold `{ type: 'array' }`.
      const written = (text.match(/\{"type":"array"\}/g) ?? []).length;
      expect(written).toMatchInlineSnapshot(`10`);
      const twin = JSON.stringify(await parse(withItems(dataDocument())));
      expect(twin).toBe(text);
    });

    it('stays as written where one object is a schema in one place and data in another', async () => {
      // A YAML alias or a `transformSpec` hook can make one object stand in the two places. The schema gets
      // the `items`. The data does not, and neither does the object of the caller.
      const shared = bare();
      const transformSpec = (document: Doc): Doc => {
        const schemas = (document['components'] as { schemas: Record<string, Doc> }).schemas;
        schemas['Pet'] = {
          type: 'object',
          'x-shape': shared,
          properties: { tags: shared, note: { type: 'string', default: shared, example: shared } },
        };
        return document;
      };
      const spec = await parse(petDocument('3.1.0', { Pet: {} }), { transformSpec } as ParseOptions);
      expect(show(fieldOf(spec, 'tags')?.type, spec)).toBe('unknown[]');
      expect(fieldOf(spec, 'note')?.default).toEqual({ type: 'array' });
      expect(fieldOf(spec, 'note')?.example).toEqual({ type: 'array' });
      expect(JSON.stringify(spec)).not.toContain('"items":{}');
      expect(shared).toEqual({ type: 'array' });
    });
  });

  // ------------------------------------------------- the document handed in

  describe('the document handed in', () => {
    const deepFreeze = <T>(value: T): T => {
      if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const held of Object.values(value)) deepFreeze(held);
      }
      return value;
    };

    it('is never written to: the document `parseSpec` loads, and the one a `transformSpec` hook returns', async () => {
      const doc = issueDocuments('3.1.0')['type.json']!;
      // The document that `parseSpec` loads from the file: the hook sees it, and keeps a copy to compare.
      let loaded: unknown;
      let before: unknown;
      const spy = (document: Doc): Doc => {
        loaded = document;
        before = structuredClone(document);
        return document;
      };
      const spec = await parse(doc, { transformSpec: spy } as ParseOptions);
      expect(tagsLine(spec)).toBe('unknown[]; (none)');
      expect(loaded).toEqual(before);
      // A document of the caller, which no step can write to.
      const own = deepFreeze(structuredClone(doc));
      const again = await parse(doc, { transformSpec: () => own } as ParseOptions);
      expect(again).toEqual(spec);
      expect(own).toEqual(doc);
    });

    it('is returned itself where each array declares `items`', () => {
      for (const doc of [
        issueDocuments('3.1.0')['items.json']!,
        issueDocuments('3.0.3')['inline-items.json']!,
        petDocument('3.1.0', { Pet: pet({ type: 'array', items: false }) }),
        petDocument('3.1.0', { Pet: pet({ prefixItems: [string] }) }),
        petDocument('3.1.0', {}),
      ]) {
        expect(arraysWithItems(doc)).toBe(doc);
      }
      // What is no document is returned as it is too.
      for (const value of [undefined, null, 'text', 5, []]) expect(arraysWithItems(value)).toBe(value);
    });

    it('is copied where an array declares none, and each `items` written is an object of its own', () => {
      const doc = deepFreeze(
        petDocument('3.1.0', {
          Tags: { type: 'array' },
          Names: { type: ['array', 'null'] },
          Pet: pet({ type: 'array', items: { type: 'array' } }),
        }),
      );
      const copy = arraysWithItems(doc);
      expect(copy).not.toBe(doc);
      const schemas = (copy as { components: { schemas: Record<string, { items: Doc }> } }).components.schemas;
      expect(copy).toEqual(withItems(doc));
      expect(schemas['Tags']!.items).toEqual({});
      expect(schemas['Tags']!.items).not.toBe(schemas['Names']!.items);
      // A second run finds nothing to write.
      expect(arraysWithItems(copy)).toBe(copy);
    });

    it.each([
      ['a string that is no `array`', 'arrray', false],
      ['the list `[array]`', ['array'], true],
      ['a list that holds `array` and a number', ['array', 5], true],
      ['a list in a list', [['array']], false],
      ['`true`', true, false],
      ['`null`', null, false],
      ['a number', 5, false],
      ['an object', { type: 'array' }, false],
    ])('reads a `type` that is %s without a failure', (_label, type, written) => {
      const copy = arraysWithItems(petDocument('3.1.0', { Pet: pet({ type }) }));
      const tags = (copy as { components: { schemas: { Pet: { properties: { tags: Doc } } } } }).components.schemas.Pet
        .properties.tags;
      expect('items' in tags).toBe(written);
    });

    it.each([
      ['`false`', false, false],
      ['`true`', true, false],
      ['`null`', null, false],
      ['`0`', 0, false],
      ['an empty string', '', false],
      ['a list', [], false],
      ['an object', {}, false],
      ['`undefined`', undefined, true],
    ])('writes no `items` over one that is %s', (_label, items, written) => {
      const tags = { type: 'array', items };
      const copy = arraysWithItems(petDocument('3.1.0', { Pet: pet(tags) }));
      const read = (copy as { components: { schemas: { Pet: { properties: { tags: Doc } } } } }).components.schemas.Pet
        .properties.tags;
      expect(read['items']).toEqual(written ? {} : items);
    });

    it.each([
      ['a string', '#/components/schemas/Labels', false],
      ['a number', 5, false],
      ['`true`', true, false],
      ['an object', {}, false],
      ['an empty string', '', true],
      ['`null`', null, true],
      ['`false`', false, true],
      ['`0`', 0, true],
    ])('writes beside a `$ref` that is %s only where the readers read no reference', (_label, $ref, written) => {
      // `classifyInlineSchema` reads a `$ref` that is not falsy as a reference, and nothing beside it.
      const copy = arraysWithItems(petDocument('3.1.0', { Labels, Pet: pet({ $ref, type: 'array' }) }));
      const read = (copy as { components: { schemas: { Pet: { properties: { tags: Doc } } } } }).components.schemas.Pet
        .properties.tags;
      expect('items' in read).toBe(written);
    });
  });
});
