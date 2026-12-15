import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec, type ParseOptions } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import type { ApiSpec, Field, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #919: in OAS 3.1, `type: ['array']` names the one type that `type:
 * 'array'` names. A property written with the list and `items` was
 * `unknown`, with a warning, where `type: 'array'` gives `string[]`. The
 * same list in a response body was an array. `type: ['object']` was
 * `unknown` at each site, where `type: 'object'` gives a map. `oagen diff`
 * between the two spellings exited 2.
 *
 * The oracle of this file: a document that writes a list of one type that
 * is not `null` gives the IR and the warnings of the document that writes
 * that type as a string, at each site.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Schema = Record<string, unknown>;

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-919-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

interface Parsed {
  spec: ApiSpec;
  warnings: string[];
}

/** The IR of `doc` and each warning of the parser. */
async function parse(doc: unknown, options?: ParseOptions): Promise<Parsed> {
  const file = await writeDoc(doc);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const spec = await parseSpec(file, options);
    return { spec, warnings: warn.mock.calls.map((args) => args.map(String).join(' ')) };
  } finally {
    warn.mockRestore();
  }
}

/** The exit code of `oagen diff --old <first> --new <second>`. */
async function diffExit(first: unknown, second: unknown): Promise<number> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const files = { old: await writeDoc(first, 'old.json'), new: await writeDoc(second, 'new.json') };
    const error = (await diffCommand(files).catch((e: unknown) => e)) as { exitCode: number };
    return error.exitCode;
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
}

/** The two documents give one IR and the same warnings, and `diffSpecs` reports nothing in the two directions. */
function expectSameReading(actual: Parsed, expected: Parsed, label: string): void {
  expect(actual, label).toEqual(expected);
  expect(JSON.stringify(actual.spec) === JSON.stringify(expected.spec), label).toBe(true);
  expect(diffSpecs(actual.spec, expected.spec).changes, label).toEqual([]);
  expect(diffSpecs(expected.spec, actual.spec).changes, label).toEqual([]);
}

/** A type as one line: `string[]`, `map<string>`, `nullable<Pet>`, `union(string | integer)`. */
function show(type: TypeRef | undefined): string {
  if (!type) return '<none>';
  switch (type.kind) {
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'union':
      return `union(${type.variants.map(show).join(' | ')})`;
    case 'literal':
      return JSON.stringify(type.value);
    case 'primitive':
      return type.type;
    default:
      return type.name;
  }
}

function fieldOf(spec: ApiSpec, model: string, field: string): Field {
  const found = spec.models.find((m) => m.name === model)?.fields.find((f) => f.name === field);
  if (!found) throw new Error(`no field ${model}.${field}`);
  return found;
}

function operationOf(spec: ApiSpec, name: string) {
  const found = spec.services.flatMap((s) => s.operations).find((op) => op.name === name);
  if (!found) throw new Error(`no operation ${name}`);
  return found;
}

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str: Schema = { type: 'string' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const ok = (schema: unknown) => ({ '200': { description: 'OK', ...json(schema) } });

// ---------------------------------------------------------------------------
// The documents of the issue
// ---------------------------------------------------------------------------

/** `GET /pets/{petId}` returns `Pet`, whose `tags` is `tags`, and `GET /tags` returns `tags`. */
const issueDocument = (tags: Schema): Schema => ({
  openapi: '3.1.0',
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: str }],
        responses: ok(ref('Pet')),
      },
    },
    '/tags': { get: { operationId: 'listTags', responses: ok(tags) } },
  },
  components: { schemas: { Pet: { type: 'object', properties: { tags } } } },
});

describe('#919 the documents of the issue', () => {
  const string = issueDocument({ type: 'array', items: str });
  const list = issueDocument({ type: ['array'], items: str });

  it('reads `type: [array]` with `items` as `type: array`, at the property and in the body, with no warning', async () => {
    const lines: string[] = [];
    for (const doc of [string, list]) {
      const { spec, warnings } = await parse(doc);
      expect(warnings).toEqual([]);
      lines.push(
        `Pet.tags: ${show(fieldOf(spec, 'Pet', 'tags').type)}; listTags: ${show(operationOf(spec, 'listTags').response)}`,
      );
    }
    expect(lines).toEqual(['Pet.tags: string[]; listTags: string[]', 'Pet.tags: string[]; listTags: string[]']);
    expectSameReading(await parse(list), await parse(string), 'the issue');
  });

  it('exits 0 for `oagen diff` between the two spellings, in the two directions', async () => {
    expect(await diffExit(string, list)).toBe(0);
    expect(await diffExit(list, string)).toBe(0);
  });

  it('reads `Tags: { type: [array] }` without `items` as an array of any value', async () => {
    // Since #910 this was `unknown`, with two warnings. `type: 'array'` gives `unknown[]` since #866.
    const doc = (type: unknown): Schema => ({
      ...issueDocument(ref('Tags')),
      components: { schemas: { Pet: { type: 'object', properties: { tags: ref('Tags') } }, Tags: { type } } },
    });
    const { spec, warnings } = await parse(doc(['array']));
    expect(warnings).toEqual([]);
    expect(show(fieldOf(spec, 'Pet', 'tags').type)).toBe('unknown[]');
    expect(show(operationOf(spec, 'listTags').response)).toBe('unknown[]');
    expectSameReading(await parse(doc(['array'])), await parse(doc('array')), 'Tags');
  });
});

// ---------------------------------------------------------------------------
// Each site, for each type
// ---------------------------------------------------------------------------

/** A document where `x` stands at each site that a schema can stand at. */
const siteDocument = (x: Schema): Schema => ({
  openapi: '3.1.0',
  info: { title: 'Pets', version: '1.0.0' },
  paths: {
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        parameters: [
          { name: 'petId', in: 'path', required: true, schema: str },
          { name: 'q', in: 'query', schema: x },
          { name: 'X-Filter', in: 'header', schema: x },
        ],
        responses: { '200': { description: 'OK', headers: { 'X-Tags': { schema: x } }, ...json(ref('Pet')) } },
      },
    },
    '/tags': {
      get: { operationId: 'listTags', responses: ok(x) },
      post: {
        operationId: 'createTags',
        requestBody: { required: true, ...json(x) },
        responses: { '201': { description: 'Created', ...json(ref('Tags')) } },
      },
    },
  },
  webhooks: {
    tagged: { post: { requestBody: json(x), responses: { '200': { description: 'OK' } } } },
  },
  components: {
    schemas: {
      Strings: { type: 'array', items: str },
      Tags: x,
      Pet: {
        type: 'object',
        properties: {
          tags: x,
          named: ref('Tags'),
          list: { type: 'array', items: x },
          values: { type: 'object', additionalProperties: x },
          maybe: { anyOf: [x, { type: 'null' }] },
          either: { oneOf: [x, { type: 'integer' }] },
          all: { allOf: [x] },
          inline: { type: 'object', properties: { tags: x } },
        },
      },
    },
  },
});

/** Each schema as `[label, type, the other keywords]`. */
const SHAPES: Array<[string, string, Schema]> = [
  ['an array with `items`', 'array', { items: str }],
  ['an array without `items`', 'array', {}],
  ['an array of objects', 'array', { items: { type: 'object', properties: { name: str } } }],
  ['an array with limits and text', 'array', { items: str, minItems: 1, description: 'The tags.' }],
  ['an object with `properties`', 'object', { properties: { name: str }, required: ['name'] }],
  ['an object without `properties`', 'object', {}],
  ['a map', 'object', { additionalProperties: str }],
  ['an object with `properties` and a map', 'object', { properties: { name: str }, additionalProperties: str }],
  ['a string with a format', 'string', { format: 'date-time' }],
  ['an enum', 'string', { enum: ['cat', 'dog'] }],
  ['an integer with limits', 'integer', { minimum: 1 }],
  ['a number', 'number', {}],
  ['a boolean', 'boolean', {}],
  ['a `$ref` with the type beside it', 'array', ref('Strings')],
];

describe('#919 a list of one type is that type, at each site', () => {
  it.each(SHAPES)('%s', async (label, type, rest) => {
    const list = await parse(siteDocument({ type: [type], ...rest }));
    const string = await parse(siteDocument({ type, ...rest }));
    expect(list.warnings, label).toEqual([]);
    expectSameReading(list, string, label);
  });

  it('types each site of `type: [array]` with `items` as `string[]`', async () => {
    const { spec } = await parse(siteDocument({ type: ['array'], items: str }));
    const pet = Object.fromEntries(
      spec.models.find((m) => m.name === 'Pet')!.fields.map((f) => [f.name, show(f.type)]),
    );
    expect(pet).toEqual({
      tags: 'string[]',
      named: 'string[]',
      list: 'string[][]',
      values: 'map<string[]>',
      maybe: 'nullable<string[]>',
      either: 'union(string[] | integer)',
      all: 'string[]',
      inline: 'PetInline',
    });
    const getPet = operationOf(spec, 'getPet');
    expect(show(fieldOf(spec, 'PetInline', 'tags').type)).toBe('string[]');
    expect(show(getPet.queryParams.find((p) => p.name === 'q')?.type)).toBe('string[]');
    expect(show(getPet.headerParams.find((p) => p.name === 'X-Filter')?.type)).toBe('string[]');
    expect(show(getPet.responseHeaders?.find((h) => h.name === 'X-Tags')?.type)).toBe('string[]');
    expect(show(operationOf(spec, 'listTags').response)).toBe('string[]');
    expect(show(operationOf(spec, 'createTags').requestBody)).toBe('string[]');
    expect(show(operationOf(spec, 'createTags').response)).toBe('string[]');
    expect(spec.webhooks?.map((webhook) => show(webhook.requestBody))).toEqual(['string[]']);
  });

  it('types `type: [object]` in place as a map, and as a component the model it builds', async () => {
    const { spec } = await parse(siteDocument({ type: ['object'] }));
    expect(show(fieldOf(spec, 'Pet', 'tags').type)).toBe('map<unknown>');
    // A component `{ type: 'object' }` builds a model with no fields, and a `$ref` to it is that model.
    expect(show(fieldOf(spec, 'Pet', 'named').type)).toBe('Tags');
    expect(show(operationOf(spec, 'listTags').response)).toBe('map<unknown>');
    expect(show(operationOf(spec, 'createTags').requestBody)).toBe('map<unknown>');
  });
});

// ---------------------------------------------------------------------------
// What stays as it was
// ---------------------------------------------------------------------------

describe('#919 what stays as it was', () => {
  it('reads a list with `null` or with several types as before', async () => {
    const doc = siteDocument(str);
    const properties = {
      nullableArray: { type: ['array', 'null'], items: str },
      nullFirst: { type: ['null', 'array'], items: str },
      nullableObject: { type: ['object', 'null'] },
      several: { type: ['string', 'integer'] },
      severalAndNull: { type: ['string', 'integer', 'null'] },
      nullAlone: { type: ['null'] },
      empty: { type: [] },
    };
    (doc.components as { schemas: Schema }).schemas.Extra = { type: 'object', properties };
    (doc.paths as Schema)['/extra'] = { get: { operationId: 'getExtra', responses: ok(ref('Extra')) } };
    const { spec } = await parse(doc);
    expect(
      Object.fromEntries(Object.keys(properties).map((name) => [name, show(fieldOf(spec, 'Extra', name).type)])),
    ).toEqual({
      nullableArray: 'nullable<string[]>',
      nullFirst: 'nullable<string[]>',
      nullableObject: 'nullable<map<unknown>>',
      several: 'union(string | integer)',
      severalAndNull: 'nullable<union(string | integer)>',
      nullAlone: 'nullable<unknown>',
      empty: 'nullable<unknown>',
    });
  });

  it('keeps a list in data as the document writes it', async () => {
    const data = { type: ['array'], items: str };
    const doc = siteDocument({
      type: ['array'],
      items: str,
      default: data,
      example: data,
      examples: [data],
      'x-shape': data,
    });
    const { spec } = await parse(doc);
    const tags = fieldOf(spec, 'Pet', 'tags');
    expect(show(tags.type)).toBe('string[]');
    expect(tags.default).toEqual(data);
    expect(tags.example).toEqual(data);
    expect(tags.examples).toEqual([data]);
    expect(tags.extensions).toEqual({ 'x-shape': data });
  });

  it('never writes to the document that a `transformSpec` hook returns', async () => {
    const doc = issueDocument({ type: ['array'], items: str });
    const own = structuredClone(doc);
    const { spec } = await parse(doc, { transformSpec: () => own });
    expect(show(fieldOf(spec, 'Pet', 'tags').type)).toBe('string[]');
    expect(own).toEqual(doc);
  });
});
