import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { typedBeforeProperties } from '../../src/parser/schemas.js';
import type { SchemaObject } from '../../src/parser/schemas.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up G27 of #815: a schema with `properties` beside a `const`, an
 * `enum` or `items` had two readings. As `requestBody`, and as the body of
 * a success response, it was the object of its `properties`. At each other
 * site it was the literal, the enum or the array: a field, a parameter, a
 * header, a webhook payload, a component, a response body of another media
 * type.
 *
 * Now each site has the reading of a field. The type builder reads a
 * `const`, an `enum` and `items` before `properties`
 * (`classifyInlineSchema`), and each reader of a body asks one test
 * (`typedBeforeProperties`). The oracle of this file is the document by
 * hand: at each site that holds the schema itself, the IR of the document
 * is the IR of the same document without those `properties`.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
type Version = (typeof VERSIONS)[number];
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const CSV_TYPE = 'text/csv';
const XML_TYPE = 'application/xml';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

interface Parsed {
  spec: ApiSpec;
  warnings: string[];
}

/** The IR of `doc` and each warning of the parser. */
async function parse(doc: unknown): Promise<Parsed> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g27-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    return { spec: await parseSpec(file), warnings };
  } finally {
    console.warn = warn;
  }
}

type Schema = Record<string, unknown>;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str = { type: 'string' };
const obj = (properties: Schema, extra: Schema = {}): Schema => ({ type: 'object', properties, ...extra });
const NULL = { type: 'null' };
/** The `properties` of each schema of this file, and the items of each array. */
const NOTE = { note: str };
const LABELLED = obj({ label: str });

const opsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opOf = (spec: ApiSpec, name = 'createThing'): Operation => {
  const op = opsOf(spec).find((o) => o.name === name);
  expect(op, name).toBeDefined();
  return op!;
};
const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
const fieldOf = (spec: ApiSpec, model: string, field: string): TypeRef | undefined =>
  modelOf(spec, model)?.fields.find((f) => f.name === field)?.type;
const requestEntry = (op: Operation, contentType: string): TypeRef | undefined =>
  op.requestBodyContents?.find((c) => c.contentType === contentType)?.type;
const responseEntry = (op: Operation, contentType: string): TypeRef | undefined =>
  op.responseContents?.find((c) => c.contentType === contentType)?.type;

/** One line for a type, with the names of its models and enums. */
function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'union': {
      const keys = [type.variants.map(show).join(' | '), ...(type.compositionKind ? [type.compositionKind] : [])];
      return `union(${keys.join('; ')})`;
    }
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return `literal ${JSON.stringify(type.value)}`;
    case 'primitive':
      return type.format ? `${type.type}:${type.format}` : type.type;
    default:
      return (type as TypeRef).kind;
  }
}

/**
 * One line for a type with no name in it: a model is the list of its
 * fields, and an enum is the list of its values. So the types of two sites
 * are equal when the two sites read one schema in one way.
 */
function shape(type: TypeRef | undefined, spec: ApiSpec, seen: readonly string[] = []): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'nullable':
      return `nullable<${shape(type.inner, spec, seen)}>`;
    case 'array':
      return `${shape(type.items, spec, seen)}[]`;
    case 'map':
      return `map<${shape(type.valueType, spec, seen)}>`;
    case 'union': {
      const keys = [
        type.variants.map((v) => shape(v, spec, seen)).join(' | '),
        ...(type.compositionKind ? [type.compositionKind] : []),
      ];
      return `union(${keys.join('; ')})`;
    }
    case 'model': {
      const model = modelOf(spec, type.name);
      if (!model) return `(no model ${type.name})`;
      if (model.name === 'Pet' || model.name === 'Owner') return model.name;
      if (seen.includes(model.name)) return '(cycle)';
      const fields = model.fields.map(
        (f) => `${f.name}${f.required ? '' : '?'}: ${shape(f.type, spec, [...seen, model.name])}`,
      );
      return `{ ${fields.join(', ')} }`;
    }
    case 'enum': {
      const found = spec.enums.find((e) => e.name === type.name);
      return found ? `enum[${found.values.map((v) => JSON.stringify(v.value)).join(', ')}]` : `(no enum ${type.name})`;
    }
    case 'literal':
      return `literal ${JSON.stringify(type.value)}`;
    case 'primitive':
      return type.format ? `${type.type}:${type.format}` : type.type;
    default:
      return (type as TypeRef).kind;
  }
}

/** Each reference of the IR to a model or an enum that the IR does not have. */
function dangling(spec: ApiSpec): string[] {
  const models = new Set(spec.models.map((m) => m.name));
  const enums = new Set(spec.enums.map((e) => e.name));
  const missing = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record.kind === 'model' && typeof record.name === 'string' && !models.has(record.name)) {
      missing.add(`model ${record.name}`);
    }
    if (record.kind === 'enum' && typeof record.name === 'string' && !enums.has(record.name)) {
      missing.add(`enum ${record.name}`);
    }
    Object.values(record).forEach(walk);
  };
  walk({ services: spec.services, models: spec.models, webhooks: spec.webhooks });
  return [...missing];
}

const info = { title: 'Things', version: '1.0.0' };
const content = (entries: Record<string, unknown>): Schema => ({
  content: Object.fromEntries(Object.entries(entries).map(([type, schema]) => [type, { schema }])),
});
const COMPONENTS: Schema = { Pet: obj({ id: str }), Owner: obj({ name: str }) };

/** A document with the paths `paths`, the components `Pet` and `Owner`, and `schemas`. */
const docOf = (version: Version, paths: Schema, schemas: Schema = {}, more: Schema = {}): Schema => ({
  openapi: version,
  info,
  paths,
  ...more,
  components: { schemas: { ...COMPONENTS, ...schemas }, ...(more.components as Schema | undefined) },
});
/** `POST /things`, the operation `createThing`. */
const post = (extra: Schema): Schema => ({
  '/things': {
    post: { operationId: 'createThing', tags: ['Things'], responses: { 204: { description: 'ok' } }, ...extra },
  },
});
const ok = (entries: Record<string, unknown>, status = '200'): Schema => ({
  responses: { [status]: { description: 'ok', ...content(entries) } },
});

/** A site: a document with `schema` at one place, and the type that the parser gives the place. */
interface Site {
  name: string;
  /** The versions that have the site. A webhook is in OpenAPI 3.1 only. */
  only?: Version;
  doc: (version: Version, schema: unknown) => Schema;
  read: (spec: ApiSpec) => TypeRef | undefined;
}

/** The sites that hold the schema itself. The first is the field: its reading is the reading of each other site. */
const SITES: Site[] = [
  {
    name: 'a field',
    doc: (v, s) => docOf(v, {}, { Holder: obj({ body: s }) }),
    read: (spec) => fieldOf(spec, 'Holder', 'body'),
  },
  {
    name: 'a request body',
    doc: (v, s) => docOf(v, post({ requestBody: content({ [JSON_TYPE]: s }) })),
    read: (spec) => opOf(spec).requestBody,
  },
  {
    name: 'a form request body',
    doc: (v, s) => docOf(v, post({ requestBody: content({ [FORM_TYPE]: s }) })),
    read: (spec) => opOf(spec).requestBody,
  },
  {
    name: 'a request body outside the pick',
    doc: (v, s) => docOf(v, post({ requestBody: content({ [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: s }) })),
    read: (spec) => requestEntry(opOf(spec), CSV_TYPE),
  },
  {
    name: 'a request body under a media type that the parser does not read',
    doc: (v, s) => docOf(v, post({ requestBody: content({ [XML_TYPE]: s }) })),
    read: (spec) => requestEntry(opOf(spec), XML_TYPE),
  },
  {
    name: 'a request body of `components/requestBodies`',
    doc: (v, s) =>
      docOf(
        v,
        post({ requestBody: { $ref: '#/components/requestBodies/Shared' } }),
        {},
        { components: { requestBodies: { Shared: content({ [JSON_TYPE]: s }) } } },
      ),
    read: (spec) => opOf(spec).requestBody,
  },
  {
    name: 'a response',
    doc: (v, s) => docOf(v, post(ok({ [JSON_TYPE]: s }))),
    read: (spec) => opOf(spec).response,
  },
  {
    name: 'a second success response',
    doc: (v, s) =>
      docOf(
        v,
        post({
          responses: {
            200: { description: 'ok', ...content({ [JSON_TYPE]: ref('Pet') }) },
            201: { description: 'made', ...content({ [JSON_TYPE]: s }) },
          },
        }),
      ),
    read: (spec) => opOf(spec).successResponses?.find((r) => r.statusCode === 201)?.type,
  },
  {
    name: 'a response outside the pick',
    doc: (v, s) => docOf(v, post(ok({ [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: s }))),
    read: (spec) => responseEntry(opOf(spec), CSV_TYPE),
  },
  {
    name: 'a response of `components/responses`',
    doc: (v, s) =>
      docOf(
        v,
        post({ responses: { 200: { $ref: '#/components/responses/Shared' } } }),
        {},
        { components: { responses: { Shared: { description: 'ok', ...content({ [JSON_TYPE]: s }) } } } },
      ),
    read: (spec) => opOf(spec).response,
  },
  {
    name: 'an error response',
    doc: (v, s) => docOf(v, post(ok({ [JSON_TYPE]: s }, '404'))),
    read: (spec) => opOf(spec).errors[0]?.type,
  },
  {
    name: 'the `default` response',
    doc: (v, s) => docOf(v, post(ok({ [JSON_TYPE]: s }, 'default'))),
    read: (spec) => opOf(spec).defaultResponse?.type,
  },
  {
    name: 'a query parameter',
    doc: (v, s) => docOf(v, post({ parameters: [{ name: 'filter', in: 'query', schema: s }] })),
    read: (spec) => opOf(spec).queryParams[0]?.type,
  },
  {
    name: 'a header parameter',
    doc: (v, s) => docOf(v, post({ parameters: [{ name: 'X-Mode', in: 'header', schema: s }] })),
    read: (spec) => opOf(spec).headerParams[0]?.type,
  },
  {
    name: 'a callback payload',
    doc: (v, s) =>
      docOf(
        v,
        post({
          callbacks: {
            made: { '{$request.body#/url}': { post: { requestBody: content({ [JSON_TYPE]: s }), responses: {} } } },
          },
        }),
      ),
    read: (spec) => opOf(spec).callbacks?.[0]?.requestBody,
  },
  {
    name: 'a webhook payload',
    only: '3.1.0',
    doc: (v, s) =>
      docOf(
        v,
        {},
        {},
        { webhooks: { thingMade: { post: { requestBody: content({ [JSON_TYPE]: s }), responses: {} } } } },
      ),
    read: (spec) => spec.webhooks?.[0]?.requestBody,
  },
];
const sitesOf = (version: Version): Site[] => SITES.filter((site) => !site.only || site.only === version);
const siteOf = (name: string): Site => SITES.find((site) => site.name === name)!;
/** The sites whose reading this follow-up changes. */
const BODY_SITES = [
  'a request body',
  'a form request body',
  'a request body outside the pick',
  'a request body under a media type that the parser does not read',
  'a request body of `components/requestBodies`',
  'a response',
  'a second success response',
  'a response of `components/responses`',
];

/**
 * A schema of the follow-up: `properties` beside a keyword that the type
 * builder reads first. `byHand` is the same schema without those
 * `properties`. `reading` is the shape of each site.
 */
interface Case {
  name: string;
  schema: Schema;
  byHand: Schema;
  reading: string;
}
const ENUM = 'enum["x", "y"]';
const ARRAY = '{ label?: string }[]';
const CASES: Case[] = [
  // The three rows of the follow-up.
  { name: 'an `enum`', schema: { properties: NOTE, enum: ['x', 'y'] }, byHand: { enum: ['x', 'y'] }, reading: ENUM },
  { name: 'a `const`', schema: { properties: NOTE, const: 'x' }, byHand: { const: 'x' }, reading: 'literal "x"' },
  { name: '`items`', schema: { properties: NOTE, items: LABELLED }, byHand: { items: LABELLED }, reading: ARRAY },
  // Other values of the three keywords.
  {
    name: '`items` that are a `$ref`',
    schema: { properties: NOTE, items: ref('Pet') },
    byHand: { items: ref('Pet') },
    reading: 'Pet[]',
  },
  {
    name: '`items` that are a string',
    schema: { properties: NOTE, items: str },
    byHand: { items: str },
    reading: 'string[]',
  },
  {
    name: '`items: {}`',
    schema: { properties: NOTE, items: {} },
    byHand: { items: {} },
    reading: 'unknown[]',
  },
  {
    name: 'an `enum` of one value',
    schema: { properties: NOTE, enum: ['x'] },
    byHand: { enum: ['x'] },
    reading: 'literal "x"',
  },
  {
    name: 'an `enum` of numbers',
    schema: { properties: NOTE, enum: [1, 2] },
    byHand: { enum: [1, 2] },
    reading: 'enum[1, 2]',
  },
  {
    name: 'an `enum` with `null`',
    schema: { properties: NOTE, enum: ['x', 'y', null] },
    byHand: { enum: ['x', 'y', null] },
    reading: `nullable<${ENUM}>`,
  },
  {
    name: 'an `enum` of no value',
    schema: { properties: NOTE, enum: [] },
    byHand: { enum: [] },
    reading: 'enum[]',
  },
  {
    name: 'a `const` that is a number',
    schema: { properties: NOTE, const: 1 },
    byHand: { const: 1 },
    reading: 'literal 1',
  },
  {
    name: 'a `const` that is `false`',
    schema: { properties: NOTE, const: false },
    byHand: { const: false },
    reading: 'literal false',
  },
  {
    name: 'a `const` that is `null`',
    schema: { properties: NOTE, const: null },
    byHand: { const: null },
    reading: 'nullable<unknown>',
  },
  {
    name: 'a `const` that is an object',
    schema: { properties: NOTE, const: { note: 'a' } },
    byHand: { const: { note: 'a' } },
    reading: 'map<unknown>',
  },
  // More than one of the three keywords: the first of `const`, `enum`, `items`.
  {
    name: 'a `const` and an `enum`',
    schema: { properties: NOTE, const: 'x', enum: ['x', 'y'] },
    byHand: { const: 'x', enum: ['x', 'y'] },
    reading: 'literal "x"',
  },
  {
    name: 'an `enum` and `items`',
    schema: { properties: NOTE, enum: ['x', 'y'], items: LABELLED },
    byHand: { enum: ['x', 'y'], items: LABELLED },
    reading: ENUM,
  },
  // Other keywords beside the two.
  {
    name: 'an `enum` and `required`',
    schema: { properties: NOTE, required: ['note'], enum: ['x', 'y'] },
    byHand: { required: ['note'], enum: ['x', 'y'] },
    reading: ENUM,
  },
  {
    name: 'an `enum` and `additionalProperties`',
    schema: { properties: NOTE, additionalProperties: str, enum: ['x', 'y'] },
    byHand: { additionalProperties: str, enum: ['x', 'y'] },
    reading: ENUM,
  },
  {
    name: '`items` and `additionalProperties`',
    schema: { properties: NOTE, additionalProperties: str, items: LABELLED },
    byHand: { additionalProperties: str, items: LABELLED },
    reading: ARRAY,
  },
  {
    name: 'an `enum`, with a `description` and a `title`',
    schema: { properties: NOTE, enum: ['x', 'y'], description: 'The body.', title: 'Body' },
    byHand: { enum: ['x', 'y'], description: 'The body.', title: 'Body' },
    reading: ENUM,
  },
  {
    name: '`items`, with limits',
    schema: { properties: NOTE, items: LABELLED, minItems: 1, maxItems: 3, minProperties: 1 },
    byHand: { items: LABELLED, minItems: 1, maxItems: 3, minProperties: 1 },
    reading: ARRAY,
  },
  {
    name: 'an `enum` and `x-public-client: true`',
    schema: { properties: NOTE, enum: ['x', 'y'], 'x-public-client': true },
    byHand: { enum: ['x', 'y'], 'x-public-client': true },
    reading: ENUM,
  },
  {
    name: 'an `enum` and OAS 3.0 `nullable: true` with no `type`',
    schema: { properties: NOTE, enum: ['x', 'y'], nullable: true },
    byHand: { enum: ['x', 'y'], nullable: true },
    reading: ENUM,
  },
  {
    name: 'an `enum`, and an `allOf` of limits',
    schema: { properties: NOTE, enum: ['x', 'y'], allOf: [{ minProperties: 1 }] },
    byHand: { enum: ['x', 'y'], allOf: [{ minProperties: 1 }] },
    reading: ENUM,
  },
  {
    name: '`items`, and an `anyOf` of limits',
    schema: { properties: NOTE, items: LABELLED, anyOf: [{ required: ['note'] }] },
    byHand: { items: LABELLED, anyOf: [{ required: ['note'] }] },
    reading: ARRAY,
  },
  // `properties` that mint a model, and `properties` with no property.
  {
    name: 'an `enum`, and a property that is an inline object',
    schema: { properties: { inner: obj({ deep: str }) }, enum: ['x', 'y'] },
    byHand: { enum: ['x', 'y'] },
    reading: ENUM,
  },
  {
    name: '`items`, and a property that is an inline object',
    schema: { properties: { inner: obj({ deep: str }) }, items: LABELLED },
    byHand: { items: LABELLED },
    reading: ARRAY,
  },
  {
    name: 'an `enum`, and `properties: {}`',
    schema: { properties: {}, enum: ['x', 'y'] },
    byHand: { enum: ['x', 'y'] },
    reading: ENUM,
  },
  {
    name: '`items`, and `properties: {}`',
    schema: { properties: {}, items: LABELLED },
    byHand: { items: LABELLED },
    reading: ARRAY,
  },
  // With a `type`.
  {
    name: 'an `enum` and `type: object`',
    schema: { type: 'object', properties: NOTE, enum: ['x', 'y'] },
    byHand: { type: 'object', enum: ['x', 'y'] },
    reading: ENUM,
  },
  {
    name: 'a `const` and `type: object`',
    schema: { type: 'object', properties: NOTE, const: 'x' },
    byHand: { type: 'object', const: 'x' },
    reading: 'literal "x"',
  },
  {
    name: 'an `enum`, `type: object` and OAS 3.0 `nullable: true`',
    schema: { type: 'object', nullable: true, properties: NOTE, enum: ['x', 'y'] },
    byHand: { type: 'object', nullable: true, enum: ['x', 'y'] },
    reading: `nullable<${ENUM}>`,
  },
  // Under a wrapper that the type builder removes first.
  {
    name: 'an `enum`, in a `oneOf` beside a `null` variant',
    schema: { oneOf: [{ properties: NOTE, enum: ['x', 'y'] }, NULL] },
    byHand: { oneOf: [{ enum: ['x', 'y'] }, NULL] },
    reading: `nullable<${ENUM}>`,
  },
  {
    name: 'a `const`, in a `oneOf` beside a `null` variant',
    schema: { oneOf: [{ properties: NOTE, const: 'x' }, NULL] },
    byHand: { oneOf: [{ const: 'x' }, NULL] },
    reading: 'nullable<literal "x">',
  },
  {
    name: '`items`, in an `anyOf` beside a `null` variant',
    schema: { anyOf: [{ properties: NOTE, items: LABELLED }, NULL] },
    byHand: { anyOf: [{ items: LABELLED }, NULL] },
    reading: `nullable<${ARRAY}>`,
  },
  {
    name: '`items`, in a `oneOf` beside a `null` variant',
    schema: { oneOf: [{ properties: NOTE, items: LABELLED }, NULL] },
    byHand: { oneOf: [{ items: LABELLED }, NULL] },
    reading: `nullable<${ARRAY}>`,
  },
  {
    name: 'an `enum`, in a `oneOf` of one variant beside OAS 3.0 `nullable: true`',
    schema: { oneOf: [{ properties: NOTE, enum: ['x', 'y'] }], nullable: true },
    byHand: { oneOf: [{ enum: ['x', 'y'] }], nullable: true },
    reading: `nullable<${ENUM}>`,
  },
  {
    name: 'an `enum` and `type: object`, in a `oneOf` beside a `null` variant',
    schema: { oneOf: [{ type: 'object', properties: NOTE, enum: ['x', 'y'] }, NULL] },
    byHand: { oneOf: [{ type: 'object', enum: ['x', 'y'] }, NULL] },
    reading: `nullable<${ENUM}>`,
  },
  {
    name: 'an `enum`, in an `allOf` of one member',
    schema: { allOf: [{ properties: NOTE, enum: ['x', 'y'] }] },
    byHand: { allOf: [{ enum: ['x', 'y'] }] },
    reading: ENUM,
  },
  {
    name: '`items`, in an `allOf` of one member',
    schema: { allOf: [{ properties: NOTE, items: LABELLED }] },
    byHand: { allOf: [{ items: LABELLED }] },
    reading: ARRAY,
  },
  {
    name: '`items`, in a `oneOf` beside a `null` variant, in an `allOf` of one member',
    schema: { allOf: [{ oneOf: [{ properties: NOTE, items: LABELLED }, NULL] }] },
    byHand: { allOf: [{ oneOf: [{ items: LABELLED }, NULL] }] },
    reading: `nullable<${ARRAY}>`,
  },
];
/** The cases that OpenAPI 3.0 can write: no `null` type, no `const`. */
const casesOf = (version: Version): Case[] =>
  version === '3.1.0'
    ? CASES
    : CASES.filter(
        (c) => !JSON.stringify(c.schema).includes('"null"') && !JSON.stringify(c.schema).includes('"const"'),
      );

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g27: the document of the follow-up, OpenAPI %s', (version) => {
  /** One schema as the request body, the response, a field, a parameter and a component of one document. */
  const document = (schema: Schema): Schema =>
    docOf(
      version,
      post({
        parameters: [{ name: 'filter', in: 'query', schema }],
        requestBody: content({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }),
        responses: { 200: { description: 'ok', ...content({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }) } },
      }),
      { Thing: schema, Holder: obj({ body: schema, thing: ref('Thing') }) },
    );
  const lines = ({ spec, warnings }: Parsed): string[] => {
    const op = opOf(spec);
    return [
      `requestBody              : ${show(op.requestBody)}`,
      `request body, text/csv   : ${show(requestEntry(op, CSV_TYPE))}`,
      `response                 : ${show(op.response)}`,
      `response, text/csv       : ${shape(responseEntry(op, CSV_TYPE), spec)}`,
      `field                    : ${show(fieldOf(spec, 'Holder', 'body'))}`,
      `component                : ${show(fieldOf(spec, 'Holder', 'thing'))}`,
      `query parameter          : ${show(op.queryParams[0]?.type)}`,
      `models with the field note: ${
        spec.models
          .filter((m) => m.fields.some((f) => f.name === 'note'))
          .map((m) => m.name)
          .join(', ') || '(none)'
      }`,
      ...warnings.map((w) => `warning: ${w}`),
    ];
  };

  it('reads `properties` beside an `enum` as the enum at each site', async () => {
    // Before the fix: `requestBody` and the request body under `text/csv` were the models
    // `CreateThingRequest` and `CreateThingTextCsvRequest`, and `response` was the model
    // `CreateThingResponse`, each with the field `note`. Each other line was the enum.
    expect(lines(await parse(document({ properties: NOTE, enum: ['x', 'y'] })))).toMatchInlineSnapshot(`
      [
        "requestBody              : enum CreateThingRequest",
        "request body, text/csv   : enum CreateThingTextCsvRequest",
        "response                 : enum CreateThingResponse",
        "response, text/csv       : enum["x", "y"]",
        "field                    : enum HolderBody",
        "component                : enum Thing",
        "query parameter          : enum ThingsFilter",
        "models with the field note: (none)",
      ]
    `);
  });

  it('reads `properties` beside `items` as the array at each site', async () => {
    // Before the fix: the same three lines were the models with the field `note`.
    expect(lines(await parse(document({ properties: NOTE, items: LABELLED })))).toMatchInlineSnapshot(`
      [
        "requestBody              : CreateThingRequest[]",
        "request body, text/csv   : CreateThingTextCsvRequest[]",
        "response                 : CreateThingItem[]",
        "response, text/csv       : { label?: string }[]",
        "field                    : HolderBody[]",
        "component                : ThingItem[]",
        "query parameter          : ThingsFilter[]",
        "models with the field note: (none)",
      ]
    `);
  });

  it.runIf(version === '3.1.0')('reads `properties` beside a `const` as the literal at each site', async () => {
    expect(lines(await parse(document({ properties: NOTE, const: 'x' })))).toMatchInlineSnapshot(`
      [
        "requestBody              : literal "x"",
        "request body, text/csv   : literal "x"",
        "response                 : literal "x"",
        "response, text/csv       : literal "x"",
        "field                    : literal "x"",
        "component                : literal "x"",
        "query parameter          : literal "x"",
        "models with the field note: (none)",
      ]
    `);
  });

  it('gives the document the IR of the document without the `properties`', async () => {
    for (const [schema, byHand] of [
      [{ properties: NOTE, enum: ['x', 'y'] }, { enum: ['x', 'y'] }],
      [{ properties: NOTE, items: LABELLED }, { items: LABELLED }],
    ]) {
      expect(await parse(document(schema))).toEqual(await parse(document(byHand)));
    }
  });
});

// ---------------------------------------------------------------------------
// One reading at each site
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g27: one reading at each site, OpenAPI %s', (version) => {
  it.each(casesOf(version))('reads `properties` beside $name as a field reads them', async ({ schema, reading }) => {
    // On the base, each site of `BODY_SITES` gave the object of the `properties`.
    for (const site of sitesOf(version)) {
      const { spec } = await parse(site.doc(version, schema));
      expect(shape(site.read(spec), spec), site.name).toBe(reading);
      expect(dangling(spec), site.name).toEqual([]);
    }
  });

  it.each(casesOf(version))('gives $name the IR of the document by hand', async ({ schema, byHand }) => {
    // The whole result: each model, each enum, each name and each warning.
    for (const site of sitesOf(version)) {
      const written = await parse(site.doc(version, schema));
      const hand = await parse(site.doc(version, byHand));
      expect(written, site.name).toEqual(hand);
    }
  });

  it('reads no property of such a body: no model has the field `note`', async () => {
    for (const name of BODY_SITES) {
      for (const schema of [
        { properties: NOTE, enum: ['x', 'y'] },
        { properties: NOTE, items: LABELLED },
      ]) {
        const { spec } = await parse(siteOf(name).doc(version, schema));
        expect(
          spec.models.flatMap((m) => m.fields.map((f) => f.name)),
          name,
        ).not.toContain('note');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// A component, and a field under a nullable wrapper
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g27: a component and a field, OpenAPI %s', (version) => {
  it('keeps a component with the three keywords as the enum, the literal or the array', async () => {
    // A `$ref` to such a component had the reading of a field before the fix too.
    const component = async (schema: Schema): Promise<string[]> => {
      const { spec } = await parse(
        docOf(
          version,
          post({ requestBody: content({ [JSON_TYPE]: ref('Thing') }), ...ok({ [JSON_TYPE]: ref('Thing') }) }),
          { Thing: schema, Holder: obj({ body: ref('Thing') }) },
        ),
      );
      const op = opOf(spec);
      return [show(fieldOf(spec, 'Holder', 'body')), show(op.requestBody), show(op.response)];
    };
    expect(await component({ properties: NOTE, enum: ['x', 'y'] })).toEqual(['enum Thing', 'enum Thing', 'enum Thing']);
    expect(await component({ properties: NOTE, items: LABELLED })).toEqual([
      'ThingItem[]',
      'ThingItem[]',
      'ThingItem[]',
    ]);
    if (version === '3.1.0') {
      expect(await component({ properties: NOTE, const: 'x' })).toEqual(['literal "x"', 'literal "x"', 'literal "x"']);
    }
  });

  it.runIf(version === '3.1.0')(
    'builds no model of the `properties` for a field that is `items` in a `oneOf` beside a `null` variant',
    async () => {
      // The type of the field was the array before the fix too. But the component pass built a
      // model of the `properties` under the name of the items (`HolderBody { note }`). Then the
      // items were `HolderBody2`, and the parser gave a warning.
      const { spec, warnings } = await parse(
        docOf(version, {}, { Holder: obj({ body: { oneOf: [{ properties: NOTE, items: LABELLED }, NULL] } }) }),
      );
      expect(show(fieldOf(spec, 'Holder', 'body'))).toBe('nullable<HolderBody[]>');
      expect(spec.models.map((m) => `${m.name} { ${m.fields.map((f) => f.name).join(', ')} }`)).toEqual([
        'Pet { id }',
        'Owner { name }',
        'Holder { body }',
        'HolderBody { label }',
      ]);
      expect(warnings).toEqual([]);
    },
  );
});

// ---------------------------------------------------------------------------
// The names
// ---------------------------------------------------------------------------

describe('#g27: the names of the enum and of the items', () => {
  const at = async (name: string, schema: Schema): Promise<string> => {
    const site = siteOf(name);
    const { spec } = await parse(site.doc('3.1.0', schema));
    return show(site.read(spec));
  };

  it('names the enum of a body as the enum of the same body without `properties`', async () => {
    const schema = { properties: NOTE, enum: ['x', 'y'] };
    expect(await at('a request body', schema)).toBe('enum CreateThingRequest');
    expect(await at('a request body outside the pick', schema)).toBe('enum CreateThingTextCsvRequest');
    expect(await at('a request body under a media type that the parser does not read', schema)).toBe(
      'enum CreateThingApplicationXmlRequest',
    );
    expect(await at('a response', schema)).toBe('enum CreateThingResponse');
    expect(await at('a response of `components/responses`', schema)).toBe('enum SharedResponse');
  });

  it('names the items of a body as the items of the same body without `properties`', async () => {
    const schema = { properties: NOTE, items: LABELLED };
    expect(await at('a request body', schema)).toBe('CreateThingRequest[]');
    expect(await at('a request body outside the pick', schema)).toBe('CreateThingTextCsvRequest[]');
    // The items of an array response have the name of the body with `Item` for `Response`.
    expect(await at('a response', schema)).toBe('CreateThingItem[]');
    expect(await at('a response of `components/responses`', schema)).toBe('SharedItem[]');
  });

  it('keeps the limits and the text of the body on its type', async () => {
    const { spec } = await parse(
      siteOf('a request body').doc('3.1.0', { properties: NOTE, items: LABELLED, minItems: 1, description: 'Rows.' }),
    );
    expect(opOf(spec).requestBody).toEqual({
      kind: 'array',
      items: { kind: 'model', name: 'CreateThingRequest' },
      constraints: { minItems: 1 },
    });
    expect(opOf(spec).requestBodyDescription).toBe('Rows.');
    const listed = await parse(
      siteOf('a request body').doc('3.1.0', { properties: NOTE, enum: ['x', 'y'], description: 'A letter.' }),
    );
    expect(listed.spec.enums).toMatchObject([{ name: 'CreateThingRequest', description: 'A letter.' }]);
  });
});

// ---------------------------------------------------------------------------
// A list envelope and a single-resource wrapper
// ---------------------------------------------------------------------------

describe.each(VERSIONS)(
  '#g27: a response that is an envelope or a wrapper by its `properties`, OpenAPI %s',
  (version) => {
    const ENVELOPE = { data: { type: 'array', items: ref('Pet') }, list_metadata: obj({ after: str }) };
    const tag = version === '3.1.0' ? { type: 'string', const: 'thing' } : { type: 'string', enum: ['thing'] };
    const RESOURCE = obj({ object: tag, note: str });
    /** `GET /things` with a parameter that pages, so that the parser unwraps a list envelope. */
    const listed = (schema: Schema): Schema =>
      docOf(version, {
        '/things': {
          get: {
            operationId: 'listThings',
            tags: ['Things'],
            parameters: [{ name: 'after', in: 'query', schema: str }],
            responses: { 200: { description: 'ok', ...content({ [JSON_TYPE]: schema }) } },
          },
        },
      });
    const response = async (schema: Schema): Promise<string> => {
      const { spec } = await parse(listed(schema));
      expect(dangling(spec)).toEqual([]);
      return shape(opOf(spec, 'listThings').response, spec);
    };
    const field = async (schema: Schema): Promise<string> => {
      const { spec } = await parse(docOf(version, {}, { Holder: obj({ body: schema }) }));
      return shape(fieldOf(spec, 'Holder', 'body'), spec);
    };

    it('does not unwrap a list envelope that an `enum` or `items` types', async () => {
      // On the base each of these responses was `Pet[]`, the list of `data`.
      const rows: Array<[Schema, string]> = [
        [{ properties: ENVELOPE, enum: ['x', 'y'] }, ENUM],
        [{ properties: ENVELOPE, items: str }, 'string[]'],
        [{ type: 'object', properties: ENVELOPE, enum: ['x', 'y'] }, ENUM],
        [{ allOf: [{ properties: ENVELOPE, enum: ['x', 'y'] }] }, ENUM],
        [{ allOf: [{ properties: ENVELOPE, items: str }] }, 'string[]'],
      ];
      for (const [schema, reading] of rows) {
        expect(await response(schema), JSON.stringify(schema)).toBe(reading);
        expect(await field(schema), JSON.stringify(schema)).toBe(reading);
      }
    });

    it('gives such a response the IR of the document by hand', async () => {
      expect(await parse(listed({ properties: ENVELOPE, enum: ['x', 'y'] }))).toEqual(
        await parse(listed({ enum: ['x', 'y'] })),
      );
      expect(await parse(listed({ properties: ENVELOPE, items: str }))).toEqual(await parse(listed({ items: str })));
    });

    it('unwraps a list envelope as before', async () => {
      expect(await response({ type: 'object', properties: ENVELOPE })).toBe('Pet[]');
      expect(await response({ properties: ENVELOPE })).toBe('Pet[]');
      // `items` beside `type: object` type nothing, on a field too.
      expect(await response({ type: 'object', properties: ENVELOPE, items: str })).toBe('Pet[]');
      // An `allOf` that types the schema comes before an `enum`. A field is the object too.
      expect(await response({ allOf: [{ properties: ENVELOPE }], enum: ['x', 'y'] })).toBe('Pet[]');
      // Two members: the parser merges their `properties`, with `items` beside them or not.
      expect(
        await response({
          allOf: [
            { properties: { data: ENVELOPE.data }, items: str },
            { properties: { list_metadata: ENVELOPE.list_metadata } },
          ],
        }),
      ).toBe('Pet[]');
    });

    it('does not unwrap a single-resource wrapper that an `enum` types', async () => {
      // On the base the response was the resource: the model with `object` and `note`.
      const wrapper = { type: 'object', properties: { thing: RESOURCE }, enum: ['x', 'y'] };
      expect(await response(wrapper)).toBe(ENUM);
      expect(await field(wrapper)).toBe(ENUM);
    });

    it('does not unwrap a wrapper around a resource that an `enum` types', async () => {
      // The type builder reads the property `thing` as the enum. On the base the response was the
      // model of the `properties` of `thing`.
      const typed = { ...RESOURCE, enum: ['x', 'y'] };
      const wrapper = obj({ thing: typed });
      expect(await response(wrapper)).toBe(`{ thing?: ${ENUM} }`);
      expect(await field(wrapper)).toBe(`{ thing?: ${ENUM} }`);
      if (version === '3.1.0') {
        const nullable = obj({ thing: { oneOf: [typed, NULL] } });
        expect(await response(nullable)).toBe(`{ thing?: nullable<${ENUM}> }`);
        expect(await field(nullable)).toBe(`{ thing?: nullable<${ENUM}> }`);
      }
    });

    it('unwraps a single-resource wrapper as before', async () => {
      const resource = `{ object?: literal "thing", note?: string }`;
      expect(await response(obj({ thing: RESOURCE }))).toBe(resource);
      // `items` beside `type: object` type nothing.
      expect(await response(obj({ thing: { ...RESOURCE, items: str } }))).toBe(resource);
      // A variant of a union is an inline object by its `properties` (see "left as it is").
      expect(await response(obj({ thing: { oneOf: [{ ...RESOURCE, enum: ['x', 'y'] }] } }))).toBe(resource);
    });
  },
);

// ---------------------------------------------------------------------------
// The query parameters that a body owns
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g27: the query parameters that a request body owns, OpenAPI %s', (version) => {
  /** `createThing` with the query parameters `note` and `label`, and the request body `schema`. */
  const owned = async (schema: Schema, schemas: Schema = {}): Promise<{ query: string[]; body: string[] }> => {
    const { spec } = await parse(
      docOf(
        version,
        post({
          parameters: [
            { name: 'note', in: 'query', schema: str },
            { name: 'label', in: 'query', schema: str },
          ],
          requestBody: content({ [JSON_TYPE]: schema }),
        }),
        schemas,
      ),
    );
    const op = opOf(spec);
    return { query: op.queryParams.map((p) => p.name), body: (op.bodyOwnedQueryParams ?? []).map((p) => p.name) };
  };

  it('keeps a query parameter that has the name of a property of an enum body or of an array body', async () => {
    // Such a body has no field, so the query string is the only place of the value. On the base
    // the body was the object, and `note` was in `bodyOwnedQueryParams`.
    const both = { query: ['note', 'label'], body: [] };
    expect(await owned({ properties: NOTE, enum: ['x', 'y'] })).toEqual(both);
    expect(await owned({ properties: NOTE, items: LABELLED })).toEqual(both);
    expect(await owned({ type: 'object', properties: NOTE, enum: ['x', 'y'] })).toEqual(both);
    expect(await owned({ allOf: [{ properties: NOTE, enum: ['x', 'y'] }] })).toEqual(both);
    if (version === '3.1.0') {
      expect(await owned({ properties: NOTE, const: 'x' })).toEqual(both);
      expect(await owned({ oneOf: [{ properties: NOTE, enum: ['x', 'y'] }, NULL] })).toEqual(both);
    }
  });

  it('reads a component that the body refers to in the same way', async () => {
    // The body was the enum `Thing` on the base too, and `note` was in `bodyOwnedQueryParams`.
    expect(await owned(ref('Thing'), { Thing: { properties: NOTE, enum: ['x', 'y'] } })).toEqual({
      query: ['note', 'label'],
      body: [],
    });
    expect(await owned(ref('Things'), { Things: { type: 'array', properties: NOTE, items: LABELLED } })).toEqual({
      query: ['note', 'label'],
      body: [],
    });
  });

  it('reads the component through each wrapper that the type builder removes, and as a variant', async () => {
    // Each of these bodies has no field `note` in the IR, on the base too.
    const schemas = { Thing: { properties: NOTE, enum: ['x', 'y'] }, Alias: ref('Thing'), Plain: obj(NOTE) };
    const both = { query: ['note', 'label'], body: [] };
    expect(await owned(ref('Alias'), schemas)).toEqual(both);
    expect(await owned({ allOf: [ref('Thing')] }, schemas)).toEqual(both);
    expect(await owned({ allOf: [ref('Thing'), { description: 'Text.' }] }, schemas)).toEqual(both);
    // A variant that is the enum `Thing` has no field, so no name is in each variant.
    expect(await owned({ oneOf: [ref('Thing'), ref('Plain')] }, schemas)).toEqual(both);
    expect(await owned({ anyOf: [ref('Thing'), obj({ note: str, label: str })] }, schemas)).toEqual(both);
    if (version === '3.1.0') {
      expect(await owned({ oneOf: [ref('Thing'), NULL] }, schemas)).toEqual(both);
      expect(await owned({ anyOf: [{ allOf: [ref('Thing')] }, NULL] }, schemas)).toEqual(both);
    } else {
      expect(await owned({ oneOf: [ref('Thing')], nullable: true }, schemas)).toEqual(both);
    }
    // A member of a merged `allOf` gives its `properties` to the model, a `$ref` member too.
    expect(await owned({ allOf: [ref('Thing'), LABELLED] }, schemas)).toEqual({ query: [], body: ['note', 'label'] });
    expect(await owned({ allOf: [ref('Pet'), ref('Thing')] }, schemas)).toEqual({ query: ['label'], body: ['note'] });
  });

  it('gives the body each name that it owned before', async () => {
    const noteOwned = { query: ['label'], body: ['note'] };
    expect(await owned({ properties: NOTE })).toEqual(noteOwned);
    expect(await owned(obj(NOTE))).toEqual(noteOwned);
    // `items` beside `type: object` type nothing: the body is the object.
    expect(await owned({ type: 'object', properties: NOTE, items: LABELLED })).toEqual(noteOwned);
    // A variant of a union and a member of a merged `allOf` are objects by their `properties`.
    expect(await owned({ oneOf: [{ properties: NOTE, enum: ['x', 'y'] }, obj({ note: str, label: str })] })).toEqual(
      noteOwned,
    );
    expect(await owned({ allOf: [ref('Pet'), { properties: NOTE, enum: ['x', 'y'] }] })).toEqual(noteOwned);
    expect(await owned({ allOf: [ref('Pet'), { properties: NOTE, items: LABELLED }] })).toEqual(noteOwned);
  });
});

// ---------------------------------------------------------------------------
// A body group
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g27: a body group (`x-mutually-exclusive-body-groups`), OpenAPI %s', (version) => {
  /** `createThing` with the group `who`: the variant `first` has the member `a`, and `second` has `b`. */
  const grouped = async (schema: Schema): Promise<{ body: string; members: string[]; warnings: string[] }> => {
    const { spec, warnings } = await parse(
      docOf(
        version,
        post({
          'x-mutually-exclusive-body-groups': {
            who: { optional: false, variants: { first: ['a'], second: ['b'] } },
          },
          requestBody: content({ [JSON_TYPE]: schema }),
        }),
      ),
    );
    const op = opOf(spec);
    const members = (op.parameterGroups ?? []).flatMap((group) =>
      group.variants.flatMap((variant) => variant.parameters.map((p) => `${p.name}: ${shape(p.type, spec)}`)),
    );
    return { body: shape(op.requestBody, spec), members, warnings };
  };

  it('gives a member the type of a field that an `enum` or `items` types', async () => {
    // The member has the type of the field, which is the reading of the type builder.
    expect(await grouped(obj({ a: { properties: NOTE, enum: ['x', 'y'] }, b: str }))).toEqual({
      body: `{ a?: ${ENUM}, b?: string }`,
      members: [`a: ${ENUM}`, 'b: string'],
      warnings: [],
    });
    expect(await grouped(obj({ a: { properties: NOTE, items: LABELLED }, b: str }))).toMatchObject({
      members: [`a: ${ARRAY}`, 'b: string'],
      warnings: [],
    });
  });

  it('finds no field for a member when an `enum` or `items` types the body', async () => {
    // Such a body has no field, so each member is a string, and the parser says so. On the base
    // the body was the model of `a` and `b`, and the members had the types of those fields.
    for (const [schema, body] of [
      [{ properties: { a: str, b: str }, enum: ['x', 'y'] }, ENUM],
      [{ properties: { a: str, b: str }, items: str }, 'string[]'],
    ] as const) {
      const read = await grouped(schema);
      expect(read.body).toBe(body);
      expect(read.members).toEqual(['a: string', 'b: string']);
      expect(read.warnings).toHaveLength(2);
      expect(read.warnings[0]).toContain(
        'references "a" in createThing, but the request body has no field of that name',
      );
      expect(read.warnings[1]).toContain(
        'references "b" in createThing, but the request body has no field of that name',
      );
    }
  });
});

// ---------------------------------------------------------------------------
// The public-client surface
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g27: the public-client surface, OpenAPI %s', (version) => {
  const marked = (schema: Schema): Schema =>
    docOf(
      version,
      post({
        'x-public-client': true,
        requestBody: content({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }),
        responses: { 200: { description: 'ok', ...content({ [JSON_TYPE]: schema }) } },
      }),
    );

  it('keeps the enum body and the array body of a marked operation, in each run', async () => {
    for (const schema of [
      { properties: NOTE, enum: ['x', 'y'] },
      { properties: NOTE, items: LABELLED },
    ]) {
      const { spec } = await parse(marked(schema));
      for (const options of [{}, { omitFields: ['note'] }, { omitFields: ['label'] }]) {
        const once = toPublicClientSurface(spec, undefined, options);
        const twice = toPublicClientSurface(once.spec, once.operationHints, options);
        expect(twice).toEqual(once);
        expect(dangling(once.spec)).toEqual([]);
        const hand = await parse(marked(schema.enum ? { enum: schema.enum } : { items: LABELLED }));
        expect(once).toEqual(toPublicClientSurface(hand.spec, undefined, options));
      }
    }
  });
});

// ---------------------------------------------------------------------------
// oagen diff
// ---------------------------------------------------------------------------

describe('#g27: what oagen diff reports', () => {
  it('reports no change between the document and the document by hand', async () => {
    // On the base the differ reported a change of the request body and of the response.
    for (const [schema, byHand] of [
      [{ properties: NOTE, enum: ['x', 'y'] }, { enum: ['x', 'y'] }],
      [{ properties: NOTE, items: LABELLED }, { items: LABELLED }],
    ]) {
      const doc = (s: Schema): Schema =>
        docOf('3.1.0', post({ requestBody: content({ [JSON_TYPE]: s }), ...ok({ [JSON_TYPE]: s }) }));
      const written = await parse(doc(schema));
      const hand = await parse(doc(byHand));
      expect(diffSpecs(hand.spec, written.spec).changes).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------

describe('#g27: typedBeforeProperties', () => {
  const s = (schema: Schema): SchemaObject => schema as SchemaObject;

  it('holds for a schema that a `const`, an `enum` or `items` types', () => {
    expect(typedBeforeProperties(s({ properties: NOTE, enum: ['x', 'y'] }))).toBe(true);
    expect(typedBeforeProperties(s({ properties: NOTE, const: 'x' }))).toBe(true);
    expect(typedBeforeProperties(s({ properties: NOTE, const: null }))).toBe(true);
    expect(typedBeforeProperties(s({ properties: NOTE, items: str }))).toBe(true);
    expect(typedBeforeProperties(s({ type: 'array', properties: NOTE, items: str }))).toBe(true);
    expect(typedBeforeProperties(s({ type: 'object', properties: NOTE, enum: ['x', 'y'] }))).toBe(true);
    expect(typedBeforeProperties(s({ properties: {}, enum: [] }))).toBe(true);
    // With no `properties` the answer is the same: the test is about the keyword that types.
    expect(typedBeforeProperties(s({ enum: ['x', 'y'] }))).toBe(true);
    expect(typedBeforeProperties(s({ items: str }))).toBe(true);
  });

  it('looks through a nullable wrapper and through an `allOf` of one member', () => {
    const typed = { properties: NOTE, enum: ['x', 'y'] };
    expect(typedBeforeProperties(s({ oneOf: [typed, NULL] }))).toBe(true);
    expect(typedBeforeProperties(s({ anyOf: [typed, NULL] }))).toBe(true);
    expect(typedBeforeProperties(s({ oneOf: [typed], nullable: true }))).toBe(true);
    expect(typedBeforeProperties(s({ type: ['object', 'null'], properties: NOTE, enum: ['x', 'y'] }))).toBe(true);
    expect(typedBeforeProperties(s({ type: 'object', nullable: true, properties: NOTE, enum: ['x', 'y'] }))).toBe(true);
    expect(typedBeforeProperties(s({ allOf: [typed] }))).toBe(true);
    expect(typedBeforeProperties(s({ allOf: [{ oneOf: [typed, NULL] }] }))).toBe(true);
  });

  it('does not hold for a schema that `properties`, a composition or a `$ref` types', () => {
    expect(typedBeforeProperties(s({ properties: NOTE }))).toBe(false);
    expect(typedBeforeProperties(s(obj(NOTE)))).toBe(false);
    expect(typedBeforeProperties(s({}))).toBe(false);
    expect(typedBeforeProperties(s(str))).toBe(false);
    // `items` beside a `type` that is not `array` type nothing.
    expect(typedBeforeProperties(s({ type: 'object', properties: NOTE, items: str }))).toBe(false);
    expect(typedBeforeProperties(s({ type: 'string', items: str }))).toBe(false);
    expect(typedBeforeProperties(s({ properties: NOTE, items: false }))).toBe(false);
    // A composition that types the schema comes first.
    expect(typedBeforeProperties(s({ properties: NOTE, enum: ['x', 'y'], oneOf: [ref('Pet'), ref('Owner')] }))).toBe(
      false,
    );
    expect(typedBeforeProperties(s({ enum: ['x', 'y'], allOf: [ref('Pet')] }))).toBe(false);
    expect(typedBeforeProperties(s({ ...ref('Pet'), properties: NOTE, enum: ['x', 'y'] }))).toBe(false);
    // A variant of a union and a member of a merged `allOf` are not the schema.
    expect(typedBeforeProperties(s({ oneOf: [{ properties: NOTE, enum: ['x', 'y'] }, ref('Pet')] }))).toBe(false);
    expect(typedBeforeProperties(s({ oneOf: [{ properties: NOTE, enum: ['x', 'y'] }] }))).toBe(false);
    expect(typedBeforeProperties(s({ allOf: [{ properties: NOTE, enum: ['x', 'y'] }, ref('Pet')] }))).toBe(false);
    expect(
      typedBeforeProperties(s({ allOf: [{ properties: NOTE, enum: ['x', 'y'] }, { description: 'Text.' }] })),
    ).toBe(false);
    // An `enum` that is not a list is a mistake of the document: it types nothing.
    expect(typedBeforeProperties(s({ properties: NOTE, enum: 'x' }))).toBe(false);
    // A JSON Schema boolean has no keyword.
    expect(typedBeforeProperties(true as unknown as SchemaObject)).toBe(false);
    expect(typedBeforeProperties(false as unknown as SchemaObject)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// What does not change
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g27: what does not change, OpenAPI %s', (version) => {
  const at = async (name: string, schema: unknown): Promise<string> => {
    const site = siteOf(name);
    const { spec } = await parse(site.doc(version, schema));
    expect(dangling(spec), name).toEqual([]);
    return shape(site.read(spec), spec);
  };
  const BODIES = ['a request body', 'a request body outside the pick', 'a response', 'a field'];

  it('keeps a body that only `properties` type', async () => {
    for (const name of BODIES) {
      expect(await at(name, { properties: NOTE }), name).toBe('{ note?: string }');
      expect(await at(name, obj(NOTE)), name).toBe('{ note?: string }');
      expect(await at(name, { properties: NOTE, required: ['note'] }), name).toBe('{ note: string }');
      // `items` beside `type: object` type nothing.
      expect(await at(name, { type: 'object', properties: NOTE, items: LABELLED }), name).toBe('{ note?: string }');
      // Nor does `items: false`, or `prefixItems`.
      expect(await at(name, { properties: NOTE, items: false }), name).toBe('{ note?: string }');
      expect(await at(name, { properties: NOTE, prefixItems: [str] }), name).toBe('{ note?: string }');
    }
  });

  it('keeps a body that a `type` other than `object` types', async () => {
    for (const name of BODIES) {
      expect(await at(name, { type: 'array', properties: NOTE, items: LABELLED }), name).toBe(ARRAY);
      expect(await at(name, { type: 'string', properties: NOTE, enum: ['x', 'y'] }), name).toBe(ENUM);
      expect(await at(name, { type: 'string', properties: NOTE }), name).toBe('string');
    }
  });

  it('keeps a body that a composition types', async () => {
    for (const name of BODIES) {
      // The union comes before the `enum`. A `$ref` variant does not take the `properties`.
      expect(await at(name, { properties: NOTE, enum: ['x', 'y'], oneOf: [ref('Pet'), ref('Owner')] }), name).toBe(
        'union(Pet | Owner; oneOf)',
      );
      // The `allOf` comes before the `enum`, and it gets the `properties`.
      expect(await at(name, { properties: NOTE, enum: ['x', 'y'], allOf: [ref('Pet')] }), name).toBe(
        '{ note?: string, id?: string }',
      );
      // A `$ref` comes before each other keyword.
      expect(await at(name, { ...ref('Pet'), properties: NOTE, enum: ['x', 'y'] }), name).toBe('Pet');
    }
  });

  it('keeps a body with one of the three keywords and no `properties`', async () => {
    for (const name of BODIES) {
      expect(await at(name, { enum: ['x', 'y'] }), name).toBe(ENUM);
      expect(await at(name, { items: LABELLED }), name).toBe(ARRAY);
      expect(await at(name, { type: 'object', enum: ['x', 'y'] }), name).toBe(ENUM);
    }
  });

  it('keeps a JSON Schema boolean and an empty schema', async () => {
    for (const name of BODIES) {
      expect(await at(name, true), name).toBe('unknown');
      expect(await at(name, {}), name).toBe('unknown');
    }
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g27: left as it is, OpenAPI %s', (version) => {
  const at = async (name: string, schema: unknown): Promise<string> => {
    const site = siteOf(name);
    const { spec } = await parse(site.doc(version, schema));
    return shape(site.read(spec), spec);
  };

  it('reads a variant of a union as an inline object by its `properties`, at each site', async () => {
    // The type builder names each variant with `properties` as an inline object before it reads
    // the keywords of the variant. A field, a request body and a response agree, so this
    // follow-up does not change the reading.
    const variant = { properties: NOTE, enum: ['x', 'y'] };
    for (const name of ['a field', 'a request body', 'a request body outside the pick', 'a response']) {
      expect(await at(name, { oneOf: [variant, ref('Pet')] }), name).toBe('union({ note?: string } | Pet; oneOf)');
      expect(await at(name, { oneOf: [{ properties: NOTE, items: LABELLED }, ref('Pet')] }), name).toBe(
        'union({ note?: string } | Pet; oneOf)',
      );
      // A union of one variant is a union, not a wrapper.
      expect(await at(name, { oneOf: [variant] }), name).toBe('union({ note?: string }; oneOf)');
    }
  });

  it('merges the `properties` of a member of an `allOf` beside a `$ref`, at each site', async () => {
    for (const name of ['a field', 'a request body', 'a response']) {
      expect(await at(name, { allOf: [ref('Pet'), { properties: NOTE, enum: ['x', 'y'] }] }), name).toBe(
        '{ id?: string, note?: string }',
      );
    }
  });

  it('merges an `allOf` of a member with `properties` and a member with a `description`, at each site', async () => {
    // A member that declares `properties` makes the `allOf` a merge when a second member is
    // beside it. So the model has the `properties`, and the `enum` of the member is not read.
    // Without the `properties` the same `allOf` is the enum.
    for (const name of ['a field', 'a request body', 'a request body outside the pick', 'a response']) {
      expect(await at(name, { allOf: [{ properties: NOTE, enum: ['x', 'y'] }, { description: 'Text.' }] }), name).toBe(
        '{ note?: string }',
      );
      expect(await at(name, { allOf: [{ enum: ['x', 'y'] }, { description: 'Text.' }] }), name).toBe(ENUM);
    }
  });

  it.runIf(version === '3.1.0')(
    'reads `properties: {}` beside an `allOf`, in a `oneOf` beside a `null` variant, as an object in a request body',
    async () => {
      // A field and a response are the nullable reference. This is the fold of `properties` into
      // a composition, not the three keywords of this follow-up.
      const schema = { oneOf: [{ properties: {}, allOf: [ref('Pet')] }, NULL] };
      expect(await at('a request body', schema)).toBe('nullable<union({  }; oneOf)>');
      expect(await at('a field', schema)).toBe('nullable<Pet>');
      expect(await at('a response', schema)).toBe('nullable<Pet>');
    },
  );

  it('keeps a body with an `enum` that is not a list as the model of its `properties`', async () => {
    // `enum: 'x'` is a mistake of the document. The type builder stops the parse on it at each
    // site that it types, on the base too. A body with `properties` beside it parsed before the
    // fix, so it parses now, with the same type.
    const schema = { properties: NOTE, enum: 'x' };
    for (const name of ['a request body', 'a request body outside the pick', 'a response']) {
      expect(await at(name, schema), name).toBe('{ note?: string }');
    }
    await expect(parse(siteOf('a field').doc(version, schema))).rejects.toThrow(TypeError);
  });

  it('reads a component in another way than a field for three schemas, with `properties` or without', async () => {
    // The cause is not `properties`: the two columns are the same without them.
    const both = async (schema: Schema): Promise<[string, string]> => {
      const { spec } = await parse(
        docOf(version, {}, { Thing: schema, Holder: obj({ field: schema, component: ref('Thing') }) }),
      );
      return [shape(fieldOf(spec, 'Holder', 'field'), spec), shape(fieldOf(spec, 'Holder', 'component'), spec)];
    };
    for (const properties of [{ properties: NOTE }, {}]) {
      expect(await both({ ...properties, enum: ['x'] })).toEqual(['literal "x"', 'enum["x"]']);
      expect(await both({ ...properties, enum: ['x', 'y'], nullable: true })).toEqual([ENUM, `nullable<${ENUM}>`]);
      if (version === '3.1.0') {
        expect(await both({ ...properties, const: 'x', enum: ['x', 'y'] })).toEqual(['literal "x"', ENUM]);
      }
    }
  });

  it('mints the model of an inline object among the `properties` of an enum component', async () => {
    // No type refers to `ThingInner`. A field, a request body and a response with the same schema
    // mint no model.
    const schema = { properties: { inner: obj({ deep: str }) }, enum: ['x', 'y'] };
    const { spec } = await parse(docOf(version, {}, { Thing: schema, Holder: obj({ body: ref('Thing') }) }));
    expect(spec.models.map((m) => m.name)).toEqual(['Pet', 'Owner', 'Holder', 'ThingInner']);
    for (const name of ['a field', 'a request body', 'a response']) {
      const site = siteOf(name);
      const parsed = await parse(site.doc(version, schema));
      expect(
        parsed.spec.models.map((m) => m.name).filter((model) => model.endsWith('Inner')),
        name,
      ).toEqual([]);
    }
  });

  it('gives a string body with `properties` the query parameter that has the name of a property', async () => {
    // The `type` types this body, not one of the three keywords. The body is a string and has no
    // field, and `note` is in `bodyOwnedQueryParams`, on the base too.
    const { spec } = await parse(
      docOf(
        version,
        post({
          parameters: [{ name: 'note', in: 'query', schema: str }],
          requestBody: content({ [JSON_TYPE]: { type: 'string', properties: NOTE } }),
        }),
      ),
    );
    expect(show(opOf(spec).requestBody)).toBe('string');
    expect(opOf(spec).queryParams.map((p) => p.name)).toEqual([]);
    expect((opOf(spec).bodyOwnedQueryParams ?? []).map((p) => p.name)).toEqual(['note']);
  });
});
