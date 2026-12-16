import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { bodyReadsAsArray } from '../../src/parser/responses.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up G26 of #815: the items of an inline array response body had
 * two kinds of name. The parser read the body of a 2xx response from one
 * media type (the pick), and named its items `<Op>Item`. It typed each
 * other response body as a field: the body of another media type, of a
 * `default` response, of a range, of an error, and of a 3xx response. The
 * items of such an array had the name of the body:
 * `<Op><MediaType>Response`, `<Op>DefaultResponse`, `<Op>Error404`. A
 * component response had `CardItem` at a `200` and `CardResponse` at a
 * `404`: two models for one body.
 *
 * Now the function that types a success body types each response body
 * that it reads as an array (`bodyReadsAsArray`). The rule of this file:
 * the items have the name of the body, with `Item` in the place of a last
 * `Response`. The oracle: a body in another place has the type of the same
 * schema as the pick, with the stem of that place in each name.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
type Version = (typeof VERSIONS)[number];
const JSON_TYPE = 'application/json';
const NDJSON_TYPE = 'application/x-ndjson';
const YAML_TYPE = 'application/yaml';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

interface Parsed {
  spec: ApiSpec;
  warnings: string[];
}

/** The IR of `doc` and each warning of the parser. */
async function parse(doc: unknown, options: Parameters<typeof parseSpec>[1] = {}): Promise<Parsed> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g26-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    return { spec: await parseSpec(file, options), warnings };
  } finally {
    console.warn = warn;
  }
}

type Schema = Record<string, unknown>;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str: Schema = { type: 'string' };
/** An object with a string property for each name of `fields`. */
const obj = (...fields: string[]): Schema => ({
  type: 'object',
  properties: Object.fromEntries(fields.map((field) => [field, str])),
});
const arr = (items: unknown, extra: Schema = {}): Schema => ({ type: 'array', items, ...extra });
/** A schema that admits `null` only: `type: 'null'` in OpenAPI 3.1, an `enum` of `null` in 3.0. */
const nullSchema = (version: Version): Schema =>
  version === '3.0.3' ? { enum: [null], nullable: true } : { type: 'null' };
/** A property with one value: `const` in OpenAPI 3.1, an `enum` of one value in 3.0. */
const pinned = (version: Version, value: string): Schema =>
  version === '3.0.3' ? { type: 'string', enum: [value] } : { const: value };
const letters: Schema = { type: 'string', enum: ['a', 'b'] };
const Pet = obj('id');

/** A Response Object with a schema for each media type of `schemas`. */
const body = (schemas: Record<string, unknown>): Schema => ({
  description: 'ok',
  content: Object.fromEntries(Object.entries(schemas).map(([type, schema]) => [type, { schema }])),
});
/** A Path Item with one `GET` operation. */
const get = (operationId: string | undefined, responses: Schema, extra: Schema = {}): Schema => ({
  get: { ...(operationId && { operationId }), tags: ['Pets'], responses, ...extra },
});
const card = { $ref: '#/components/responses/Card' };

interface Components {
  schemas?: Schema;
  responses?: Schema;
}
const document = (version: Version, paths: Schema, components: Components = {}): Schema => ({
  openapi: version,
  info: { title: 'Pets', version: '1.0.0' },
  paths,
  components: {
    schemas: { Pet, ...components.schemas },
    ...(components.responses && { responses: components.responses }),
  },
});

/** A type in one line: `ListPetsItem[]`, `nullable<union(A | B)[]>`. */
function show(type: TypeRef | undefined): string {
  if (!type) return '(none)';
  switch (type.kind) {
    case 'nullable':
      return `nullable<${show(type.inner)}>`;
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return JSON.stringify(type.value);
    case 'union':
      return `union(${type.variants.map(show).join(' | ')})`;
    default:
      return type.type;
  }
}

const operationOf = (spec: ApiSpec, name: string): Operation => {
  const operation = spec.services.flatMap((service) => service.operations).find((op) => op.name === name);
  if (!operation) throw new Error(`no operation ${name}`);
  return operation;
};
type Contents = Array<{ contentType: string; type?: TypeRef }> | undefined;
/** The type of the entry of `mediaType` among `contents`, in one line. */
const under = (contents: Contents, mediaType: string): string =>
  show(contents?.find((content) => content.contentType === mediaType)?.type);
/** Each model that is not a component of the helpers: its name and its fields. */
const modelsOf = (spec: ApiSpec, components: readonly string[] = ['Pet']): string[] =>
  spec.models
    .filter((model) => !components.includes(model.name))
    .map(
      (model) =>
        `${model.name}${model.deprecated ? ' (deprecated)' : ''} { ${model.fields.map((field) => `${field.name}: ${show(field.type)}`).join(', ')} }`,
    );
const enumsOf = (spec: ApiSpec): string[] =>
  spec.enums.map((entry) => `${entry.name} [${entry.values.map((value) => value.value).join(', ')}]`);

/** Each place of `op` that has a body type, with the type in one line. */
function places(op: Operation): Record<string, string> {
  const out: Record<string, string> = { response: show(op.response) };
  const add = (label: string, contents: Contents) => {
    for (const content of contents ?? []) out[`${label} ${content.contentType}`] = show(content.type);
  };
  add('response', op.responseContents);
  for (const entry of op.successResponses ?? []) {
    out[`${entry.statusCode}`] = show(entry.type);
    add(`${entry.statusCode}`, entry.contents);
  }
  for (const entry of op.errors) {
    out[`${entry.statusCode}`] = show(entry.type);
    add(`${entry.statusCode}`, entry.contents);
  }
  for (const entry of op.rangeResponses ?? []) {
    out[entry.range] = show(entry.type);
    add(entry.range, entry.contents);
  }
  if (op.defaultResponse) {
    out.default = show(op.defaultResponse.type);
    add('default', op.defaultResponse.contents);
  }
  return out;
}

/** `text` with the stem `from` replaced by the stem `to` in each name. */
const restem = (text: string, from: string, to: string): string => text.split(from).join(to);

// ---------------------------------------------------------------------------
// The reported document
// ---------------------------------------------------------------------------

describe('#g26: the items of an inline array response body have one name rule', () => {
  describe.each(ONE_VERSION)('OpenAPI %s', (version) => {
    it('names the items of each media type from the name of its body', async () => {
      const list = arr(obj('name'));
      const { spec, warnings } = await parse(
        document(version, { '/pets': get('listPets', { 200: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }) }) }),
      );
      const op = operationOf(spec, 'listPets');
      // Before the fix, the third line was `application/x-ndjson: ListPetsApplicationXNdjsonResponse[]`.
      expect(
        [
          `response: ${show(op.response)}`,
          `${JSON_TYPE}: ${under(op.responseContents, JSON_TYPE)}`,
          `${NDJSON_TYPE}: ${under(op.responseContents, NDJSON_TYPE)}`,
          `models: ${modelsOf(spec).join(', ')}`,
        ].join('\n'),
      ).toMatchInlineSnapshot(`
        "response: ListPetsItem[]
        application/json: ListPetsItem[]
        application/x-ndjson: ListPetsApplicationXNdjsonItem[]
        models: ListPetsItem { name: string }, ListPetsApplicationXNdjsonItem { name: string }"
      `);
      expect(warnings).toEqual([]);
    });

    it('gives the same names when the JSON media type is not the first', async () => {
      const list = arr(obj('name'));
      const { spec } = await parse(
        document(version, { '/pets': get('listPets', { 200: body({ [NDJSON_TYPE]: list, [JSON_TYPE]: list }) }) }),
      );
      const op = operationOf(spec, 'listPets');
      expect(show(op.response)).toBe('ListPetsItem[]');
      expect(under(op.responseContents, NDJSON_TYPE)).toBe('ListPetsApplicationXNdjsonItem[]');
    });

    it('names the items in each place of a response by the one rule', async () => {
      const list = arr(obj('name'));
      const two = body({ [JSON_TYPE]: list, [YAML_TYPE]: list });
      const { spec, warnings } = await parse(
        document(version, {
          '/pets': get('listPets', { 200: two, 202: two, 302: two, '3XX': two, 404: two, '5XX': two, default: two }),
        }),
        // The error bodies keep the names of the parser. See `collapses the error bodies as before`.
        { collapseErrorBodies: false },
      );
      expect(places(operationOf(spec, 'listPets'))).toEqual({
        response: 'ListPetsItem[]',
        'response application/json': 'ListPetsItem[]',
        'response application/yaml': 'ListPetsApplicationYamlItem[]',
        200: 'ListPetsItem[]',
        '200 application/json': 'ListPetsItem[]',
        '200 application/yaml': 'ListPetsApplicationYamlItem[]',
        // The items of a later 2xx have no status code in their name, in the pick and in each other media type.
        202: 'ListPetsItem[]',
        '202 application/json': 'ListPetsItem[]',
        '202 application/yaml': 'ListPetsApplicationYamlItem[]',
        // No media type of a 3xx is the pick.
        302: 'unknown',
        '302 application/json': 'ListPetsApplicationJsonItem[]',
        '302 application/yaml': 'ListPetsApplicationYamlItem[]',
        '3XX': 'ListPetsRedirectItem[]',
        '3XX application/json': 'ListPetsRedirectItem[]',
        '3XX application/yaml': 'ListPetsRedirectApplicationYamlItem[]',
        404: 'ListPetsError404Item[]',
        '404 application/json': 'ListPetsError404Item[]',
        '404 application/yaml': 'ListPetsError404ApplicationYamlItem[]',
        '5XX': 'ListPetsError5XxItem[]',
        '5XX application/json': 'ListPetsError5XxItem[]',
        '5XX application/yaml': 'ListPetsError5XxApplicationYamlItem[]',
        default: 'ListPetsDefaultItem[]',
        'default application/json': 'ListPetsDefaultItem[]',
        'default application/yaml': 'ListPetsDefaultApplicationYamlItem[]',
      });
      // No name of an item says `Response`.
      expect(spec.models.map((model) => model.name).filter((name) => name.includes('Response'))).toEqual([]);
      expect(warnings).toEqual([]);
    });

    it('collapses the error bodies as before', async () => {
      const list = arr(obj('name'));
      const { spec } = await parse(
        document(version, {
          '/pets': get('listPets', {
            200: body({ [JSON_TYPE]: ref('Pet') }),
            404: body({ [JSON_TYPE]: list, [YAML_TYPE]: list }),
            409: body({ [JSON_TYPE]: list }),
          }),
        }),
      );
      const op = operationOf(spec, 'listPets');
      // The collapse names a model from its shape, not from the name that the parser gives it.
      expect(places(op)).toMatchObject({
        404: 'OptionalErrorBodyWithNameWithoutMessage[]',
        '404 application/yaml': 'OptionalErrorBodyWithNameWithoutMessage[]',
        409: 'OptionalErrorBodyWithNameWithoutMessage[]',
      });
      expect(modelsOf(spec)).toEqual(['OptionalErrorBodyWithNameWithoutMessage { name: string }']);
    });
  });
});

// ---------------------------------------------------------------------------
// The oracle: a body in another place has the type of the pick, with the stem of the place
// ---------------------------------------------------------------------------

interface Spelling {
  label: string;
  /** The versions that can write the spelling; each version when absent. */
  versions?: readonly Version[];
  schema: (version: Version) => Schema;
}

/** Each kind of item that mints a name, or none. */
const ITEMS: Spelling[] = [
  { label: 'an object', schema: () => obj('name') },
  {
    label: 'an object with a nested object',
    schema: () => ({ type: 'object', properties: { owner: obj('id'), name: str } }),
  },
  { label: 'an object with an enum field', schema: () => ({ type: 'object', properties: { size: letters } }) },
  { label: 'an inline enum', schema: () => letters },
  { label: 'a `$ref`', schema: () => ref('Pet') },
  { label: 'a string', schema: () => str },
  { label: 'a `oneOf` of two objects', schema: () => ({ oneOf: [obj('a'), obj('b')] }) },
  { label: 'an `anyOf` of two objects', schema: () => ({ anyOf: [obj('a'), obj('b')] }) },
  {
    label: 'a `oneOf` of two objects that pin `kind`',
    schema: (version) => ({
      oneOf: ['dog', 'bird'].map((kind) => ({
        type: 'object',
        required: ['kind'],
        properties: { kind: pinned(version, kind), name: str },
      })),
    }),
  },
  { label: 'a `oneOf` of an object and a `$ref`', schema: () => ({ oneOf: [obj('a'), ref('Pet')] }) },
  {
    label: 'a nullable object',
    schema: (version) =>
      version === '3.0.3'
        ? { type: 'object', nullable: true, properties: { name: str } }
        : { type: ['object', 'null'], properties: { name: str } },
  },
  { label: 'a `oneOf` of an object and `null`', schema: (version) => ({ oneOf: [obj('name'), nullSchema(version)] }) },
  { label: 'an array of objects', schema: () => arr(obj('name')) },
  { label: 'a map of objects', schema: () => ({ type: 'object', additionalProperties: obj('value') }) },
  { label: 'an `allOf` of a `$ref` and an object', schema: () => ({ allOf: [ref('Pet'), obj('extra')] }) },
  { label: '`properties` beside a `oneOf`', schema: () => ({ properties: { id: str }, oneOf: [obj('a'), obj('b')] }) },
];

/** Each way to write the array itself, around the items `items`. */
const WRAPPERS: Array<{
  label: string;
  versions?: readonly Version[];
  wrap: (items: Schema, version: Version) => Schema;
}> = [
  { label: '`type: array`', wrap: (items) => arr(items) },
  { label: '`items` with no `type`', wrap: (items) => ({ items }) },
  {
    label: 'a nullable array',
    wrap: (items, version) =>
      version === '3.0.3' ? { type: 'array', nullable: true, items } : { type: ['array', 'null'], items },
  },
  {
    label: '`oneOf` of the array and `null`',
    wrap: (items, version) => ({ oneOf: [arr(items), nullSchema(version)] }),
  },
  {
    label: '`anyOf` of the array and `null`',
    wrap: (items, version) => ({ anyOf: [arr(items), nullSchema(version)] }),
  },
  { label: '`allOf` of the array', wrap: (items) => ({ allOf: [arr(items)] }) },
  { label: '`allOf` of the array, with text', wrap: (items) => ({ description: 'The list.', allOf: [arr(items)] }) },
  { label: '`allOf` of an `allOf` of the array', wrap: (items) => ({ allOf: [{ allOf: [arr(items)] }] }) },
  {
    label: 'an array with limits and text',
    wrap: (items) =>
      arr(items, { minItems: 1, maxItems: 9, uniqueItems: true, description: 'The list.', deprecated: true }),
  },
  { label: "`type: ['array']`", versions: ['3.1.0'], wrap: (items) => ({ type: ['array'], items }) },
];

const SPELLINGS: Spelling[] = [
  ...ITEMS.map(({ label, schema }) => ({
    label: `\`type: array\` of ${label}`,
    schema: (version: Version) => arr(schema(version)),
  })),
  ...WRAPPERS.slice(1).flatMap(({ label, versions, wrap }) =>
    [ITEMS[0], ITEMS[1], ITEMS[3], ITEMS[4], ITEMS[6], ITEMS[10], ITEMS[12]].map((item) => ({
      label: `${label} of ${item.label}`,
      versions,
      schema: (version: Version) => wrap(item.schema(version), version),
    })),
  ),
];

/** The body of `response` when `schema` is the only media type of the `200` of `listPets`: the type and what it mints. */
async function asThePick(version: Version, schema: Schema) {
  const { spec, warnings } = await parse(
    document(version, { '/pets': get('listPets', { 200: body({ [JSON_TYPE]: schema }) }) }),
  );
  return { type: show(operationOf(spec, 'listPets').response), models: modelsOf(spec), enums: enumsOf(spec), warnings };
}

/** `pick`, as a body of the stem `stem` must be. */
const restemmed = (pick: Awaited<ReturnType<typeof asThePick>>, stem: string) => ({
  type: restem(pick.type, 'ListPets', stem),
  models: pick.models.map((model) => restem(model, 'ListPets', stem)),
  enums: pick.enums.map((entry) => restem(entry, 'ListPets', stem)),
  warnings: pick.warnings.map((warning) => restem(warning, 'ListPets', stem)),
});

describe('#g26: an array body in another place has the type of the pick, with the stem of the place', () => {
  const rows = VERSIONS.flatMap((version) =>
    SPELLINGS.filter((spelling) => !spelling.versions || spelling.versions.includes(version)).map((spelling) => ({
      version,
      ...spelling,
    })),
  );

  it.each(rows)('another media type, OpenAPI $version: $label', async ({ version, schema }) => {
    const s = schema(version);
    const pick = await asThePick(version, s);
    // The parser reads the body as an array: the type of the pick is an array.
    expect(pick.type).toMatch(/\[\]>?$/);
    for (const content of [
      { [JSON_TYPE]: ref('Pet'), [NDJSON_TYPE]: s },
      { [NDJSON_TYPE]: s, [JSON_TYPE]: ref('Pet') },
    ]) {
      const { spec, warnings } = await parse(document(version, { '/pets': get('listPets', { 200: body(content) }) }));
      expect({
        type: under(operationOf(spec, 'listPets').responseContents, NDJSON_TYPE),
        models: modelsOf(spec),
        enums: enumsOf(spec),
        warnings,
      }).toEqual(restemmed(pick, 'ListPetsApplicationXNdjson'));
    }
  });

  it.each(rows)('`default`, a range, an error and a 3xx, OpenAPI $version: $label', async ({ version, schema }) => {
    const s = schema(version);
    const pick = await asThePick(version, s);
    const at = async (key: string, mediaType = JSON_TYPE) => {
      const { spec, warnings } = await parse(
        document(version, {
          '/pets': get('listPets', { 200: body({ [JSON_TYPE]: ref('Pet') }), [key]: body({ [mediaType]: s }) }),
        }),
        { collapseErrorBodies: false },
      );
      const types = places(operationOf(spec, 'listPets'));
      // An error with a JSON body alone has no `contents`: its `type` is that body.
      const type = types[`${key} ${mediaType}`] ?? types[key];
      return { type, models: modelsOf(spec), enums: enumsOf(spec), warnings };
    };
    expect(await at('default')).toEqual(restemmed(pick, 'ListPetsDefault'));
    expect(await at('2XX')).toEqual(restemmed(pick, 'ListPetsSuccess'));
    expect(await at('404')).toEqual(restemmed(pick, 'ListPetsError404'));
    expect(await at('4XX')).toEqual(restemmed(pick, 'ListPetsError4Xx'));
    expect(await at('302')).toEqual(restemmed(pick, 'ListPetsApplicationJson'));
    expect(await at('default', YAML_TYPE)).toEqual(restemmed(pick, 'ListPetsDefaultApplicationYaml'));
    expect(await at('404', YAML_TYPE)).toEqual(restemmed(pick, 'ListPetsError404ApplicationYaml'));
  });

  it.each(rows)('a component response at each key, OpenAPI $version: $label', async ({ version, schema }) => {
    const s = schema(version);
    const pick = await asThePick(version, s);
    const paths = {
      '/a': get('getA', { 200: card }),
      '/b': get('getB', { 200: body({ [JSON_TYPE]: ref('Pet') }), 404: card, default: card, '3XX': card }),
    };
    for (const ordered of [paths, Object.fromEntries(Object.entries(paths).reverse())]) {
      const { spec, warnings } = await parse(
        document(version, ordered, { responses: { Card: body({ [JSON_TYPE]: s, [NDJSON_TYPE]: s }) } }),
        { collapseErrorBodies: false },
      );
      const a = places(operationOf(spec, 'getA'));
      const b = places(operationOf(spec, 'getB'));
      const json = restemmed(pick, 'Card');
      const ndjson = restemmed(pick, 'CardApplicationXNdjson');
      // One type for the body of the component, at each key and in each operation.
      expect([a.response, b['404'], b.default, b['3XX']]).toEqual(Array(4).fill(json.type));
      expect([
        a[`response ${NDJSON_TYPE}`],
        b[`404 ${NDJSON_TYPE}`],
        b[`default ${NDJSON_TYPE}`],
        b[`3XX ${NDJSON_TYPE}`],
      ]).toEqual(Array(4).fill(ndjson.type));
      // One model of each item: no model has two names.
      expect([...modelsOf(spec)].sort()).toEqual([...new Set([...json.models, ...ndjson.models])].sort());
      expect([...enumsOf(spec)].sort()).toEqual([...new Set([...json.enums, ...ndjson.enums])].sort());
      expect(warnings).toEqual(json.warnings);
    }
  });
});

describe('#g26: each media type follows the pick through the status codes', () => {
  const A = obj('name');
  const B = obj('id');
  const cases: Array<{ label: string; codes: Array<[string, Schema]> }> = [
    {
      label: 'one shape at 200 and at 202',
      codes: [
        ['200', A],
        ['202', A],
      ],
    },
    {
      label: 'two shapes at 200 and at 202',
      codes: [
        ['200', A],
        ['202', B],
      ],
    },
    {
      label: 'one shape at 200 and 201, another at 202',
      codes: [
        ['200', A],
        ['201', A],
        ['202', B],
      ],
    },
    {
      label: 'three shapes',
      codes: [
        ['200', A],
        ['201', B],
        ['202', obj('code')],
      ],
    },
    {
      label: 'a deprecated copy at 202',
      codes: [
        ['200', A],
        ['202', { ...A, deprecated: true }],
      ],
    },
    {
      label: 'a deprecated copy at 200',
      codes: [
        ['200', { ...A, deprecated: true }],
        ['202', A],
      ],
    },
    {
      label: 'two deprecated copies',
      codes: [
        ['200', { ...A, deprecated: true }],
        ['202', { ...A, deprecated: true }],
      ],
    },
    {
      label: 'items with a nested object, one shape',
      codes: [
        ['200', { type: 'object', properties: { owner: A } }],
        ['202', { type: 'object', properties: { owner: A } }],
      ],
    },
    {
      label: 'an enum, one list of members',
      codes: [
        ['200', letters],
        ['202', letters],
      ],
    },
  ];

  describe.each(ONE_VERSION)('OpenAPI %s', (version) => {
    it.each(cases)('$label', async ({ codes }) => {
      const responses = Object.fromEntries(
        codes.map(([code, items]) => [code, body({ [JSON_TYPE]: arr(items), [YAML_TYPE]: arr(items) })]),
      );
      const { spec, warnings } = await parse(document(version, { '/pets': get('listPets', responses) }));
      const types = places(operationOf(spec, 'listPets'));
      for (const [code] of codes) {
        expect(types[`${code} ${YAML_TYPE}`], code).toBe(restem(types[code], 'ListPets', 'ListPetsApplicationYaml'));
      }
      // Each model of the JSON bodies has one model of the YAML bodies, with the flag that it has.
      const all = modelsOf(spec);
      const json = all.filter((model) => !model.includes('ApplicationYaml'));
      expect(all.filter((model) => model.includes('ApplicationYaml'))).toEqual(
        json.map((model) => restem(model, 'ListPets', 'ListPetsApplicationYaml')),
      );
      expect(warnings).toEqual([]);
    });

    it('gives the items of a later 2xx no status code, beside the 200 or alone', async () => {
      const yaml = async (responses: Schema) => {
        const { spec } = await parse(document(version, { '/pets': get('listPets', responses) }));
        return places(operationOf(spec, 'listPets'))[`202 ${YAML_TYPE}`];
      };
      const plain = body({ [JSON_TYPE]: ref('Pet') });
      const later = body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: arr(B) });
      // Before: `ListPetsApplicationYamlResponse202[]` in the two documents (#538 names a later body for its code).
      // The items of the JSON body of a later 2xx have no status code, and each media type follows them.
      expect(await yaml({ 200: plain, 202: later })).toBe('ListPetsApplicationYamlItem[]');
      expect(await yaml({ 200: body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: arr(A) }), 202: later })).toBe(
        'ListPetsApplicationYamlResponseItem[]',
      );
    });

    it('shares one model between the 200, a later 2xx and a 3xx, and steps for another shape', async () => {
      const { spec } = await parse(
        document(version, {
          '/pets': get('listPets', {
            200: body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: arr(A) }),
            201: body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: arr(A) }),
            202: body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: arr(B) }),
            302: body({ [YAML_TYPE]: arr(A) }),
          }),
        }),
      );
      const types = places(operationOf(spec, 'listPets'));
      expect([
        types[`200 ${YAML_TYPE}`],
        types[`201 ${YAML_TYPE}`],
        types[`202 ${YAML_TYPE}`],
        types[`302 ${YAML_TYPE}`],
      ]).toEqual([
        'ListPetsApplicationYamlItem[]',
        'ListPetsApplicationYamlItem[]',
        // The second candidate of the items of a success body: `ListPetsResponseItem` for the pick.
        'ListPetsApplicationYamlResponseItem[]',
        'ListPetsApplicationYamlItem[]',
      ]);
      expect(modelsOf(spec)).toEqual([
        'ListPetsApplicationYamlItem { name: string }',
        'ListPetsApplicationYamlResponseItem { id: string }',
      ]);
    });

    it('reads the two paths alike when two paths `$ref` one Path Item', async () => {
      const flagged = { ...A, deprecated: true };
      const { spec } = await parse(
        document(version, {
          '/a': get('listPets', {
            200: body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: arr(A) }),
            202: body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: arr(flagged) }),
          }),
          '/b': { $ref: '#/paths/~1a' },
        }),
      );
      const operations = spec.services.flatMap((service) => service.operations);
      expect(operations).toHaveLength(2);
      for (const op of operations) {
        const types = places(op);
        expect([types[`200 ${YAML_TYPE}`], types[`202 ${YAML_TYPE}`]]).toEqual([
          'ListPetsApplicationYamlItem[]',
          'ListPetsApplicationYamlItem[]',
        ]);
      }
      // One live model: the copy of the 202 folds, as the items of `response` fold.
      expect(modelsOf(spec)).toEqual(['ListPetsApplicationYamlItem { name: string }']);
    });

    it('does not share the items with the object body of another entry, and leaves it its name', async () => {
      const { spec } = await parse(
        document(version, {
          '/pets': get('listPets', {
            200: body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: arr(A) }),
            201: body({ [JSON_TYPE]: ref('Pet'), [YAML_TYPE]: A }),
            302: body({ [YAML_TYPE]: A }),
          }),
        }),
      );
      const types = places(operationOf(spec, 'listPets'));
      // Before, the 302 body was the model of the items: `ListPetsApplicationYamlResponse`, one model for the two.
      expect([types[`200 ${YAML_TYPE}`], types[`201 ${YAML_TYPE}`], types[`302 ${YAML_TYPE}`]]).toEqual([
        'ListPetsApplicationYamlItem[]',
        'ListPetsApplicationYamlResponse201',
        'ListPetsApplicationYamlResponse',
      ]);
    });
  });
});

// ---------------------------------------------------------------------------
// A component response
// ---------------------------------------------------------------------------

describe('#g26: a component response has one model of its items at each key', () => {
  describe.each(ONE_VERSION)('OpenAPI %s', (version) => {
    const list = arr(obj('name'));
    const responses = { Card: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }) };
    const a = { '/a': get('getA', { 200: card }) };
    const b = { '/b': get('getB', { 404: card, default: card }) };

    it.each([
      ['the 200 first', { ...a, ...b }],
      ['the 404 first', { ...b, ...a }],
    ])('%s', async (_label, paths) => {
      const { spec, warnings } = await parse(document(version, paths, { responses }));
      // Before: `CardItem[]` at the 200 and `CardResponse[]` at the 404 and at `default`, with two models.
      expect(places(operationOf(spec, 'getA'))).toEqual({
        response: 'CardItem[]',
        'response application/json': 'CardItem[]',
        'response application/x-ndjson': 'CardApplicationXNdjsonItem[]',
      });
      expect(places(operationOf(spec, 'getB'))).toEqual({
        response: 'unknown',
        404: 'CardItem[]',
        '404 application/json': 'CardItem[]',
        '404 application/x-ndjson': 'CardApplicationXNdjsonItem[]',
        default: 'CardItem[]',
        'default application/json': 'CardItem[]',
        'default application/x-ndjson': 'CardApplicationXNdjsonItem[]',
      });
      expect([...modelsOf(spec)].sort()).toEqual([
        'CardApplicationXNdjsonItem { name: string }',
        'CardItem { name: string }',
      ]);
      expect(warnings).toEqual([]);
    });

    it('has the item model when no operation returns the component at a 2xx', async () => {
      const { spec } = await parse(document(version, { '/b': get('getB', { 404: card, '5XX': card }) }, { responses }));
      expect(places(operationOf(spec, 'getB'))).toMatchObject({ 404: 'CardItem[]', '5XX': 'CardItem[]' });
      expect([...modelsOf(spec)].sort()).toEqual([
        'CardApplicationXNdjsonItem { name: string }',
        'CardItem { name: string }',
      ]);
    });

    it('follows the name of the component beside a schema `CardItem` of another shape', async () => {
      const { spec } = await parse(
        document(version, { ...a, ...b }, { responses, schemas: { CardItem: obj('other') } }),
      );
      // The name of the body steps to `CardResponse2` (as before), and each key follows it.
      expect(places(operationOf(spec, 'getA')).response).toBe('CardResponse2Item[]');
      expect(places(operationOf(spec, 'getB'))).toMatchObject({
        404: 'CardResponse2Item[]',
        '404 application/x-ndjson': 'CardResponse2ApplicationXNdjsonItem[]',
        default: 'CardResponse2Item[]',
      });
      expect(modelsOf(spec, ['Pet', 'CardItem'])).toEqual([
        'CardResponse2Item { name: string }',
        'CardResponse2ApplicationXNdjsonItem { name: string }',
      ]);
    });

    it('keeps the items of the component apart from the items of an operation with one shape', async () => {
      const { spec } = await parse(
        document(
          version,
          {
            '/pets': get('listPets', {
              200: body({ [JSON_TYPE]: list }),
              404: card,
              default: body({ [JSON_TYPE]: list }),
            }),
          },
          { responses },
        ),
      );
      expect(places(operationOf(spec, 'listPets'))).toMatchObject({
        response: 'ListPetsItem[]',
        404: 'CardItem[]',
        default: 'ListPetsDefaultItem[]',
      });
    });
  });
});

// ---------------------------------------------------------------------------
// A name that another model has
// ---------------------------------------------------------------------------

describe('#g26: the items step around a name that another shape has, as the items of the pick step', () => {
  const list = arr(obj('name'));
  const two = { '/pets': get('listPets', { 200: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }) }) };
  const ndjson = (spec: ApiSpec) => under(operationOf(spec, 'listPets').responseContents, NDJSON_TYPE);

  describe.each(ONE_VERSION)('OpenAPI %s', (version) => {
    it('steps to `…ResponseItem`, then to a number, beside components of another shape', async () => {
      const first = await parse(
        document(version, two, {
          schemas: { ListPetsItem: obj('other'), ListPetsApplicationXNdjsonItem: obj('other') },
        }),
      );
      // The pick and the other media type step in the same way.
      expect(show(operationOf(first.spec, 'listPets').response)).toBe('ListPetsResponseItem[]');
      expect(ndjson(first.spec)).toBe('ListPetsApplicationXNdjsonResponseItem[]');
      const second = await parse(
        document(version, two, {
          schemas: {
            ListPetsItem: obj('other'),
            ListPetsResponseItem: obj('other'),
            ListPetsApplicationXNdjsonItem: obj('other'),
            ListPetsApplicationXNdjsonResponseItem: obj('other'),
          },
        }),
      );
      expect(show(operationOf(second.spec, 'listPets').response)).toBe('ListPetsItem2[]');
      expect(ndjson(second.spec)).toBe('ListPetsApplicationXNdjsonItem2[]');
    });

    it('shares a component that has the shape of the items', async () => {
      const { spec } = await parse(
        document(version, two, { schemas: { ListPetsItem: obj('name'), ListPetsApplicationXNdjsonItem: obj('name') } }),
      );
      expect(show(operationOf(spec, 'listPets').response)).toBe('ListPetsItem[]');
      expect(ndjson(spec)).toBe('ListPetsApplicationXNdjsonItem[]');
      expect(modelsOf(spec, ['Pet', 'ListPetsItem', 'ListPetsApplicationXNdjsonItem'])).toEqual([]);
    });

    it('does not step for a component that has the name of the body', async () => {
      const { spec } = await parse(
        document(version, two, { schemas: { ListPetsApplicationXNdjsonResponse: obj('other') } }),
      );
      // Before: `ListPetsApplicationXNdjsonResponse200[]`.
      expect(ndjson(spec)).toBe('ListPetsApplicationXNdjsonItem[]');
    });

    it('steps to the model beside an enum component of the item name', async () => {
      const { spec } = await parse(
        document(version, two, { schemas: { ListPetsApplicationXNdjsonItem: { type: 'string', enum: ['x', 'y'] } } }),
      );
      expect(ndjson(spec)).toBe('ListPetsApplicationXNdjsonResponseItem[]');
    });

    it.each([
      ['in the order of the document', false],
      ['in the other order', true],
    ])('steps beside an operation whose own items have the name, %s', async (_label, reversed) => {
      const paths = {
        ...two,
        '/other': get('listPetsApplicationXNdjson', { 200: body({ [JSON_TYPE]: arr(obj('z')) }) }),
      };
      const { spec, warnings } = await parse(
        document(version, reversed ? Object.fromEntries(Object.entries(paths).reverse()) : paths),
      );
      // The operation that has the name as the name of its own items keeps it.
      expect(show(operationOf(spec, 'listPetsApplicationXNdjson').response)).toBe('ListPetsApplicationXNdjsonItem[]');
      expect(ndjson(spec)).toBe('ListPetsApplicationXNdjsonResponseItem[]');
      expect([...modelsOf(spec)].sort()).toEqual([
        'ListPetsApplicationXNdjsonItem { z: string }',
        'ListPetsApplicationXNdjsonResponseItem { name: string }',
        'ListPetsItem { name: string }',
      ]);
      expect(warnings).toEqual([]);
    });

    it('gives two operations their own items', async () => {
      const { spec } = await parse(
        document(version, {
          '/pets': get('listPets', { 200: body({ [JSON_TYPE]: ref('Pet'), [NDJSON_TYPE]: list }) }),
          '/cats': get('listCats', { 200: body({ [JSON_TYPE]: ref('Pet'), [NDJSON_TYPE]: list }) }),
        }),
      );
      expect(modelsOf(spec)).toEqual([
        'ListPetsApplicationXNdjsonItem { name: string }',
        'ListCatsApplicationXNdjsonItem { name: string }',
      ]);
    });

    it('names the items from the path when the operation has no operationId', async () => {
      const { spec } = await parse(
        document(version, {
          '/pets': get(undefined, {
            200: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }),
            default: body({ [JSON_TYPE]: list }),
          }),
        }),
      );
      const op = spec.services[0].operations[0];
      expect(places(op)).toMatchObject({
        response: 'PetsGetItem[]',
        'response application/x-ndjson': 'PetsGetApplicationXNdjsonItem[]',
        default: 'PetsGetDefaultItem[]',
      });
    });

    it('names the items of two spellings of one media type apart', async () => {
      const { spec } = await parse(
        document(version, {
          '/pets': get('listPets', {
            200: body({
              [JSON_TYPE]: ref('Pet'),
              'application/yaml': list,
              'application/yaml; version=2': arr(obj('id')),
            }),
          }),
        }),
      );
      const contents = operationOf(spec, 'listPets').responseContents;
      expect(under(contents, 'application/yaml')).toBe('ListPetsApplicationYamlItem[]');
      expect(under(contents, 'application/yaml; version=2')).toBe('ListPetsApplicationYamlVersion2Item[]');
    });
  });
});

// ---------------------------------------------------------------------------
// An array of an inline enum
// ---------------------------------------------------------------------------

describe('#g26: an array of an inline enum', () => {
  const enums = arr(letters);

  describe.each(ONE_VERSION)('OpenAPI %s', (version) => {
    it('names the enum as the model of an item', async () => {
      const { spec } = await parse(
        document(version, {
          '/pets': get('listPets', {
            200: body({ [JSON_TYPE]: enums, [NDJSON_TYPE]: enums }),
            404: body({ [JSON_TYPE]: enums }),
            default: body({ [JSON_TYPE]: enums }),
          }),
        }),
      );
      expect(places(operationOf(spec, 'listPets'))).toMatchObject({
        response: 'enum ListPetsItem[]',
        'response application/x-ndjson': 'enum ListPetsApplicationXNdjsonItem[]',
        404: 'enum ListPetsError404Item[]',
        default: 'enum ListPetsDefaultItem[]',
      });
      expect([...enumsOf(spec)].sort()).toEqual([
        'ListPetsApplicationXNdjsonItem [a, b]',
        'ListPetsDefaultItem [a, b]',
        'ListPetsError404Item [a, b]',
        'ListPetsItem [a, b]',
      ]);
    });

    it('has one enum for a component response at each key', async () => {
      const { spec } = await parse(
        document(
          version,
          { '/a': get('getA', { 200: card }), '/b': get('getB', { 404: card, default: card }) },
          { responses: { Card: body({ [JSON_TYPE]: enums, [NDJSON_TYPE]: enums }) } },
        ),
      );
      // Before: `CardItem`, `CardResponse` and `CardApplicationXNdjsonResponse`.
      expect([...enumsOf(spec)].sort()).toEqual(['CardApplicationXNdjsonItem [a, b]', 'CardItem [a, b]']);
    });

    it('steps as the enum of the pick steps beside a component of the name', async () => {
      const other = { type: 'string', enum: ['x', 'y'] };
      const { spec } = await parse(
        document(
          version,
          { '/pets': get('listPets', { 200: body({ [JSON_TYPE]: enums, [NDJSON_TYPE]: enums }) }) },
          { schemas: { ListPetsItem: other, ListPetsApplicationXNdjsonItem: other } },
        ),
      );
      expect(places(operationOf(spec, 'listPets'))).toMatchObject({
        response: 'enum ListPetsItem2[]',
        'response application/x-ndjson': 'enum ListPetsApplicationXNdjsonItem2[]',
      });
    });

    it('shares a component enum of the name and the same members', async () => {
      const { spec } = await parse(
        document(
          version,
          { '/pets': get('listPets', { 200: body({ [JSON_TYPE]: ref('Pet'), [NDJSON_TYPE]: enums }) }) },
          { schemas: { ListPetsApplicationXNdjsonItem: { type: 'string', enum: ['b', 'a'] } } },
        ),
      );
      expect(under(operationOf(spec, 'listPets').responseContents, NDJSON_TYPE)).toBe(
        'enum ListPetsApplicationXNdjsonItem[]',
      );
      expect(enumsOf(spec)).toEqual(['ListPetsApplicationXNdjsonItem [b, a]']);
    });

    it('steps the enum of an error body by `Body` beside a component enum of the item name', async () => {
      const { spec } = await parse(
        document(
          version,
          {
            '/pets': get('getPet', {
              200: body({ [JSON_TYPE]: ref('Pet') }),
              404: body({ [JSON_TYPE]: arr({ type: 'string', enum: ['gone', 'missing'] }) }),
            }),
          },
          { schemas: { GetPetError404Item: { type: 'string', enum: ['old', 'new'] } } },
        ),
      );
      // As `GetPetError404Body` for an enum body beside a component `GetPetError404`.
      expect(show(operationOf(spec, 'getPet').errors[0].type)).toBe('enum GetPetError404ItemBody[]');
      expect(enumsOf(spec)).toEqual(['GetPetError404Item [old, new]', 'GetPetError404ItemBody [gone, missing]']);
    });
  });
});

// ---------------------------------------------------------------------------
// What does not change
// ---------------------------------------------------------------------------

describe('#g26: what does not change', () => {
  describe.each(ONE_VERSION)('OpenAPI %s', (version) => {
    it('keeps the items of the pick, alone and beside another media type', async () => {
      const list = arr({ type: 'object', properties: { owner: obj('id') } });
      for (const content of [
        { [JSON_TYPE]: list },
        { [NDJSON_TYPE]: list },
        { [JSON_TYPE]: list, [NDJSON_TYPE]: ref('Pet') },
      ]) {
        const { spec } = await parse(document(version, { '/pets': get('listPets', { 200: body(content) }) }));
        expect(show(operationOf(spec, 'listPets').response)).toBe('ListPetsItem[]');
        expect(modelsOf(spec)).toEqual([
          'ListPetsItem { owner: ListPetsItemOwner }',
          'ListPetsItemOwner { id: string }',
        ]);
      }
    });

    it('keeps the two names of an array request body: the items have the name of the body', async () => {
      const list = arr(obj('name'));
      const { spec } = await parse(
        document(version, {
          '/pets': {
            post: {
              operationId: 'createPets',
              tags: ['Pets'],
              requestBody: { content: { [JSON_TYPE]: { schema: list }, [YAML_TYPE]: { schema: list } } },
              responses: { 204: { description: 'ok' } },
            },
          },
        }),
      );
      const op = operationOf(spec, 'createPets');
      expect(show(op.requestBody)).toBe('CreatePetsRequest[]');
      expect(under(op.requestBodyContents, YAML_TYPE)).toBe('CreatePetsApplicationYamlRequest[]');
    });

    it('keeps the body of another media type that is not an array', async () => {
      const cases: Array<[Schema, string]> = [
        [obj('name'), 'ListPetsApplicationXNdjsonResponse'],
        [{ type: 'object', properties: { pets: arr(obj('name')) } }, 'ListPetsApplicationXNdjsonResponse'],
        [{ type: 'object', additionalProperties: obj('name') }, 'map<ListPetsApplicationXNdjsonResponse>'],
        [
          { oneOf: [obj('a'), obj('b')] },
          'union(ListPetsApplicationXNdjsonResponse | ListPetsApplicationXNdjsonResponseWithB)',
        ],
        [letters, 'enum ListPetsApplicationXNdjsonResponse'],
        [arr(ref('Pet')), 'Pet[]'],
        [arr(str), 'string[]'],
        [ref('Pet'), 'Pet'],
      ];
      for (const [schema, expected] of cases) {
        const { spec } = await parse(
          document(version, {
            '/pets': get('listPets', { 200: body({ [JSON_TYPE]: ref('Pet'), [NDJSON_TYPE]: schema }) }),
          }),
        );
        expect(under(operationOf(spec, 'listPets').responseContents, NDJSON_TYPE)).toBe(expected);
      }
    });

    it('keeps a list envelope in another media type as the model of the body', async () => {
      const envelope = { type: 'object', properties: { data: arr(obj('name')), has_more: { type: 'boolean' } } };
      const { spec } = await parse(
        document(version, {
          '/pets': get(
            'listPets',
            { 200: body({ [JSON_TYPE]: envelope, [NDJSON_TYPE]: envelope }) },
            { parameters: [{ name: 'after', in: 'query', schema: str }] },
          ),
        }),
      );
      const op = operationOf(spec, 'listPets');
      expect(show(op.response)).toBe('ListPetsItem[]');
      // The envelope is a list in the pick only. The `data` field of the model names its own items.
      expect(under(op.responseContents, NDJSON_TYPE)).toBe('ListPetsApplicationXNdjsonResponse');
      expect(modelsOf(spec)).toContain('ListPetsApplicationXNdjsonResponseData { name: string }');
    });

    it('keeps the type of an array whose items mint no name', async () => {
      const list = arr(ref('Pet'), { minItems: 1, uniqueItems: true, description: 'The list.' });
      const { spec } = await parse(
        document(version, {
          '/pets': get('listPets', {
            200: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }),
            default: body({ [JSON_TYPE]: list }),
          }),
        }),
      );
      const op = operationOf(spec, 'listPets');
      const expected = {
        kind: 'array',
        items: { kind: 'model', name: 'Pet' },
        constraints: { minItems: 1, uniqueItems: true },
      };
      expect(op.response).toEqual(expected);
      expect(op.responseContents?.[1].type).toEqual(expected);
      expect(op.defaultResponse?.type).toEqual(expected);
    });
  });

  it('keeps the payload of a webhook: the items have the name of the payload', async () => {
    const list = arr(obj('name'));
    const { spec } = await parse({
      ...document('3.1.0', {}),
      webhooks: {
        petAdopted: {
          post: {
            requestBody: { content: { [JSON_TYPE]: { schema: list }, [NDJSON_TYPE]: { schema: list } } },
            responses: { 200: { description: 'ok' } },
          },
        },
      },
    });
    expect(modelsOf(spec)).toEqual([
      'PetAdoptedPayload { name: string }',
      'PetAdoptedApplicationXNdjsonPayload { name: string }',
    ]);
  });

  it('keeps a response header and a parameter that are arrays', async () => {
    const list = arr(obj('name'));
    const { spec } = await parse(
      document('3.1.0', {
        '/pets': get(
          'listPets',
          {
            200: {
              description: 'ok',
              headers: { 'X-Meta': { schema: list } },
              content: { [JSON_TYPE]: { schema: ref('Pet') } },
            },
          },
          { parameters: [{ name: 'filter', in: 'query', schema: list }] },
        ),
      }),
    );
    expect(modelsOf(spec)).toEqual(['PetsXMeta { name: string }', 'PetsFilter { name: string }']);
  });
});

// ---------------------------------------------------------------------------
// The test that decides
// ---------------------------------------------------------------------------

describe('#g26: bodyReadsAsArray', () => {
  const item = obj('name');
  it.each<[string, Schema, boolean]>([
    ['`type: array` with `items`', arr(item), true],
    ['`items` with no `type`', { items: item }, true],
    ["`type: ['array', 'null']`", { type: ['array', 'null'], items: item }, true],
    ["`type: ['array']`", { type: ['array'], items: item }, true],
    ['`nullable: true`', { type: 'array', nullable: true, items: item }, true],
    ['`oneOf` of the array and `null`', { oneOf: [arr(item), { type: 'null' }] }, true],
    ['`allOf` of the array', { allOf: [arr(item)] }, true],
    ['`allOf` of an `allOf` of the array', { allOf: [{ allOf: [arr(item)] }] }, true],
    ['an array of strings', arr(str), true],
    ['an array of a `$ref`', arr(ref('Pet')), true],
    ['a `$ref`', ref('Pets'), false],
    ['an object', item, false],
    ['an object with an array field', { type: 'object', properties: { pets: arr(item) } }, false],
    ['a list envelope', { type: 'object', properties: { data: arr(item), has_more: { type: 'boolean' } } }, false],
    ['a map', { type: 'object', additionalProperties: item }, false],
    ['a `oneOf` of two arrays', { oneOf: [arr(item), arr(str)] }, false],
    ['an array with no `items`', { type: 'array' }, false],
    ["`type: ['array', 'string']`", { type: ['array', 'string'], items: item }, false],
    // #g27: `items` come before `properties`, here as on a field. Before, this row was `false`.
    ['`items` beside `properties`, with no `type`', { items: item, properties: { note: str } }, true],
    ['an `allOf` of two members', { allOf: [arr(item), { minItems: 1 }, obj('id')] }, false],
    ['a string', str, false],
    ['an empty schema', {}, false],
  ])('%s', (_label, schema, expected) => {
    expect(bodyReadsAsArray(schema, { Pet, Pets: arr(item) })).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// The public-client surface
// ---------------------------------------------------------------------------

describe('#g26: the public-client surface', () => {
  it.each(ONE_VERSION)('follows the names, hides what it hides, and is stable, OpenAPI %s', async (version) => {
    const list = arr(obj('name', 'client_secret'));
    const { spec } = await parse(
      document(version, {
        '/token': {
          post: {
            operationId: 'createToken',
            tags: ['Pets'],
            'x-public-client': true,
            requestBody: { content: { [JSON_TYPE]: { schema: obj('code', 'client_secret') } } },
            responses: {
              200: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }),
              default: body({ [JSON_TYPE]: list }),
            },
          },
        },
        '/pets': get('listPets', { 200: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }) }),
      }),
    );
    const options = { omitFields: ['client_secret'] };
    const surface = toPublicClientSurface(spec, undefined, options);
    const op = operationOf(surface.spec, 'createToken');
    expect(places(op)).toMatchObject({
      response: 'CreateTokenItem[]',
      'response application/x-ndjson': 'CreateTokenApplicationXNdjsonItem[]',
      default: 'CreateTokenDefaultItem[]',
    });
    const fields = (model: Model | undefined) => model?.fields.map((field) => field.name);
    const model = (name: string) => surface.spec.models.find((entry) => entry.name === name);
    // The request body loses the field. A response model keeps it, as the model of the pick does.
    expect(fields(model('CreateTokenRequest'))).toEqual(['code']);
    expect(fields(model('CreateTokenItem'))).toEqual(fields(model('CreateTokenApplicationXNdjsonItem')));
    expect(fields(model('CreateTokenItem'))).toEqual(fields(model('CreateTokenDefaultItem')));
    expect(surface.spec.services.flatMap((service) => service.operations).map((entry) => entry.name)).toEqual([
      'createToken',
    ]);
    // A second run changes nothing.
    expect(toPublicClientSurface(surface.spec, surface.operationHints, options)).toEqual(surface);
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe('#g26: left as it is', () => {
  it('names the items of a type list of several types from the body, in the pick and in another media type', async () => {
    const list = { type: ['array', 'string'], items: obj('name') };
    const { spec } = await parse(
      document('3.1.0', { '/pets': get('listPets', { 200: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }) }) }),
    );
    const op = operationOf(spec, 'listPets');
    // The parser reads a union of the types, not an array body. The two places have one rule.
    expect(show(op.response)).toBe('union(ListPetsResponse[] | string)');
    expect(under(op.responseContents, NDJSON_TYPE)).toBe('union(ListPetsApplicationXNdjsonResponse[] | string)');
  });

  // This row changed in #g27. #839 left `items` beside `properties` with no `type` as an object in
  // the pick, and an array in another media type. Now the pick has the reading of a field too: the
  // array. So the items have the one name rule of this file in the two places.
  it.each(ONE_VERSION)(
    'reads `items` beside `properties` with no `type` as an array in the pick and in another media type (#g27), OpenAPI %s',
    async (version) => {
      const both = { items: obj('i'), properties: { note: str } };
      const { spec } = await parse(
        document(version, { '/pets': get('listPets', { 200: body({ [JSON_TYPE]: both, [NDJSON_TYPE]: both }) }) }),
      );
      const op = operationOf(spec, 'listPets');
      expect(show(op.response)).toBe('ListPetsItem[]');
      expect(under(op.responseContents, NDJSON_TYPE)).toBe('ListPetsApplicationXNdjsonItem[]');
    },
  );

  // This row changed in #919. #g26 left the field `unknown`, with a warning. Now `parseSpec` writes the
  // list as `type: 'array'` (`typeListsOfOneType`), so the field is the array of `type: 'array'` too.
  it("reads `type: ['array']` as an array in each response body and on a field (#919)", async () => {
    const single = { type: ['array'], items: obj('name') };
    const { spec, warnings } = await parse(
      document(
        '3.1.0',
        {
          '/pets': get('listPets', {
            200: body({ [JSON_TYPE]: single, [NDJSON_TYPE]: single }),
            default: body({ [JSON_TYPE]: single }),
          }),
        },
        { schemas: { Holder: { type: 'object', properties: { body: single } } } },
      ),
    );
    // Before, only `response` was the array. The other two were `unknown`, each with the warning of the field.
    expect(places(operationOf(spec, 'listPets'))).toMatchObject({
      response: 'ListPetsItem[]',
      'response application/x-ndjson': 'ListPetsApplicationXNdjsonItem[]',
      default: 'ListPetsDefaultItem[]',
    });
    expect(show(spec.models.find((model) => model.name === 'Holder')?.fields[0].type)).toBe('HolderBody[]');
    expect(warnings).toEqual([]);
  });

  it.each(ONE_VERSION)('steps the enum of a later 2xx by number in another media type, OpenAPI %s', async (version) => {
    const other = { type: 'string', enum: ['c', 'd'] };
    const { spec } = await parse(
      document(version, {
        '/pets': get('listPets', {
          200: body({ [JSON_TYPE]: arr(letters), [YAML_TYPE]: arr(letters) }),
          202: body({ [JSON_TYPE]: arr(other), [YAML_TYPE]: arr(other) }),
        }),
      }),
    );
    // An enum has no model to step. The enum collector gives the number, as it does for an enum body of that
    // media type. For the pick it gives the status code.
    expect(places(operationOf(spec, 'listPets'))).toMatchObject({
      200: 'enum ListPetsItem[]',
      '200 application/yaml': 'enum ListPetsApplicationYamlItem[]',
      202: 'enum ListPetsItem202[]',
      '202 application/yaml': 'enum ListPetsApplicationYamlItem2[]',
    });
  });

  it('cleans `ListItem` out of the names below the items of the pick only', async () => {
    const list = arr({ type: 'object', properties: { owner: obj('id') } });
    const { spec } = await parse(
      document('3.1.0', {
        '/pets': get('getList', {
          200: body({ [JSON_TYPE]: list, [NDJSON_TYPE]: list }),
          default: body({ [JSON_TYPE]: list }),
        }),
      }),
    );
    // The stem of the operation ends in `List`, so the items of the pick are `GetListItem`. The parser cleans
    // `ListItem` out of a parent name (`stripListItemMarkers`), on the base too. The items of the other bodies
    // have no such word in their name.
    expect(modelsOf(spec)).toEqual([
      'GetListItem { owner: GetOwner }',
      'GetOwner { id: string }',
      'GetListApplicationXNdjsonItem { owner: GetListApplicationXNdjsonItemOwner }',
      'GetListApplicationXNdjsonItemOwner { id: string }',
      'GetListDefaultItem { owner: GetListDefaultItemOwner }',
      'GetListDefaultItemOwner { id: string }',
    ]);
  });

  it('lets the enum of an array keep a name that the items of another operation have', async () => {
    const { spec, warnings } = await parse(
      document('3.1.0', {
        '/pets': get('listPets', { 200: body({ [JSON_TYPE]: ref('Pet'), [NDJSON_TYPE]: arr(letters) }) }),
        '/other': get('listPetsApplicationXNdjson', { 200: body({ [JSON_TYPE]: arr(obj('z')) }) }),
      }),
    );
    // An enum keeps a name that a model has too, and the model moves. An enum body did this before, with the name of the body.
    expect(under(operationOf(spec, 'listPets').responseContents, NDJSON_TYPE)).toBe(
      'enum ListPetsApplicationXNdjsonItem[]',
    );
    expect(show(operationOf(spec, 'listPetsApplicationXNdjson').response)).toBe('ListPetsApplicationXNdjsonItem2[]');
    expect(warnings).toEqual([
      '[oagen] Renamed inline model "ListPetsApplicationXNdjsonItem" → "ListPetsApplicationXNdjsonItem2": enum "ListPetsApplicationXNdjsonItem" owns the name',
    ]);
  });
});
