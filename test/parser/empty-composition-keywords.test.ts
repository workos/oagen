import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { isEmptyComposition } from '../../src/parser/schemas.js';
import type { ApiSpec, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Follow-up G25 of #815 and #820: an empty `oneOf`, `anyOf` or `allOf` had
 * more than one reading. `oneOf: []` as a request body was a union of no
 * variant, with no warning. The same schema as a field, a response, a
 * parameter or a payload was `unknown`, with a warning, and so were `anyOf:
 * []` and `allOf: []` as a body. As a component, `oneOf: []` and `anyOf:
 * []` were a model with no variant, and `allOf: []` was `unknown` with no
 * warning.
 *
 * Now an empty list types nothing at each site (`isEmptyComposition`). The
 * parser reads the schema from its other keywords. A schema that no other
 * keyword types is `unknown`, inline and as a component, and the parser
 * reports the place. The oracle of this file: the IR of a document with an
 * empty list is the IR of the same document without the list.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.1.0', '3.0.3'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
type Version = (typeof VERSIONS)[number];
const KEYWORDS = ['oneOf', 'anyOf', 'allOf'] as const;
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g25-'));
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
/** A property with one value: `const` in OpenAPI 3.1, an `enum` of one value in 3.0. */
const pinned = (version: Version, value: string): Schema =>
  version === '3.0.3' ? { type: 'string', enum: [value] } : { type: 'string', const: value };
const kindObject = (version: Version, kind: string): Schema =>
  obj({ kind: pinned(version, kind), name: str }, { required: ['kind'] });

/** The warning of the type builder for a schema that it does not read, with the name of the place. */
const reported = (place: string): string =>
  `[oagen] Warning: Unknown schema shape treated as unknown (context: ${place})`;

const isReport = (warning: string): boolean => warning.includes('Unknown schema shape treated as unknown');

const opsOf = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opAt = (spec: ApiSpec, pathOf: string): Operation => {
  const op = opsOf(spec).find((o) => o.path === pathOf);
  expect(op, pathOf).toBeDefined();
  return op!;
};
const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
const fieldOf = (spec: ApiSpec, model: string, field: string): TypeRef | undefined =>
  modelOf(spec, model)?.fields.find((f) => f.name === field)?.type;
const entryOf = (op: Operation, contentType: string): TypeRef | undefined =>
  op.requestBodyContents?.find((c) => c.contentType === contentType)?.type;

/** One line for a type, with each key of a union that an emitter reads. */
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
      const keys = [
        type.variants.map(show).join(' | '),
        ...(type.compositionKind ? [type.compositionKind] : []),
        ...(type.discriminator
          ? [`discriminator ${type.discriminator.property} ${JSON.stringify(type.discriminator.mapping)}`]
          : []),
      ];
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

/** One line for a model: its fields, its variants and its bases. */
function showModel(model: Model | undefined): string {
  if (!model) return '(no model)';
  const fields = model.fields.map((f) => `${f.name}${f.required ? '' : '?'}: ${show(f.type)}`).join(', ');
  const variants = model.variants ? ` variants(${model.variants.map(show).join(' | ')})` : '';
  const bases = model.bases?.length ? ` bases(${model.bases.map(show).join(', ')})` : '';
  return `${model.name} { ${fields} }${variants}${bases}`;
}

const info = { title: 'Pets', version: '1.0.0' };
const ok = (schema: unknown) => ({ 200: { description: 'ok', content: { [JSON_TYPE]: { schema } } } });
const body = (content: Record<string, unknown>) => ({
  content: Object.fromEntries(Object.entries(content).map(([type, schema]) => [type, { schema }])),
});
const baseSchemas = (version: Version): Schema => ({
  Cat: kindObject(version, 'cat'),
  Dog: kindObject(version, 'dog'),
  Pet: obj({ id: str }),
});

/** A site: a document with `schema` at one place, the type that the parser gives the place, and the name in the warning. */
interface Site {
  name: string;
  /** The versions that have the site. A webhook is in OpenAPI 3.1 only. */
  only?: Version;
  doc: (version: Version, schema: Schema) => Schema;
  read: (spec: ApiSpec) => TypeRef | undefined;
  /** The type of the place for a schema that is `unknown`. */
  unknown?: string;
  /** The name of the place in each warning of the parser, one entry for each time that the parser reports the place. */
  places: string[];
}

const withPaths = (version: Version, paths: Schema, schemas: Schema = {}): Schema => ({
  openapi: version,
  info,
  paths,
  components: { schemas: { ...baseSchemas(version), ...schemas } },
});

const SITES: Site[] = [
  {
    name: 'a request body',
    doc: (v, s) =>
      withPaths(v, {
        '/pets': { post: { operationId: 'createPet', requestBody: body({ [JSON_TYPE]: s }), responses: {} } },
      }),
    read: (spec) => opAt(spec, '/pets').requestBody,
    places: ['CreatePetRequest'],
  },
  {
    name: 'a request body outside the pick',
    doc: (v, s) =>
      withPaths(v, {
        '/pets': {
          post: {
            operationId: 'createPet',
            requestBody: body({ [JSON_TYPE]: ref('Pet'), [CSV_TYPE]: s }),
            responses: {},
          },
        },
      }),
    read: (spec) => entryOf(opAt(spec, '/pets'), CSV_TYPE),
    places: ['CreatePetTextCsvRequest'],
  },
  {
    name: 'a request body under a media type that the parser does not read',
    doc: (v, s) =>
      withPaths(v, {
        '/pets': { post: { operationId: 'createPet', requestBody: body({ [XML_TYPE]: s }), responses: {} } },
      }),
    read: (spec) => entryOf(opAt(spec, '/pets'), XML_TYPE),
    places: ['CreatePetApplicationXmlRequest'],
  },
  {
    name: 'a field',
    doc: (v, s) => withPaths(v, {}, { Holder: obj({ weird: s }) }),
    read: (spec) => fieldOf(spec, 'Holder', 'weird'),
    places: ['weird'],
  },
  {
    name: 'the items of an array',
    doc: (v, s) => withPaths(v, {}, { Holder: obj({ list: { type: 'array', items: s } }) }),
    read: (spec) => fieldOf(spec, 'Holder', 'list'),
    unknown: 'unknown[]',
    places: ['list'],
  },
  {
    name: 'the values of a map',
    doc: (v, s) => withPaths(v, {}, { Holder: obj({ byKey: { type: 'object', additionalProperties: s } }) }),
    read: (spec) => fieldOf(spec, 'Holder', 'byKey'),
    unknown: 'map<unknown>',
    places: ['byKey'],
  },
  {
    name: 'a response',
    doc: (v, s) => withPaths(v, { '/pets': { get: { operationId: 'listPets', responses: ok(s) } } }),
    read: (spec) => opAt(spec, '/pets').response,
    places: ['ListPetsResponse'],
  },
  {
    name: 'a query parameter',
    doc: (v, s) =>
      withPaths(v, {
        '/pets': {
          get: { operationId: 'listPets', parameters: [{ name: 'filter', in: 'query', schema: s }], responses: {} },
        },
      }),
    read: (spec) => opAt(spec, '/pets').queryParams[0]?.type,
    places: ['filter'],
  },
  {
    name: 'a header parameter',
    doc: (v, s) =>
      withPaths(v, {
        '/pets': {
          get: { operationId: 'listPets', parameters: [{ name: 'X-Mode', in: 'header', schema: s }], responses: {} },
        },
      }),
    read: (spec) => opAt(spec, '/pets').headerParams[0]?.type,
    places: ['x-mode'],
  },
  {
    name: 'an error response',
    doc: (v, s) =>
      withPaths(v, {
        '/pets': {
          get: {
            operationId: 'listPets',
            responses: {
              204: { description: 'ok' },
              404: { description: 'no', content: { [JSON_TYPE]: { schema: s } } },
            },
          },
        },
      }),
    read: (spec) => opAt(spec, '/pets').errors[0]?.type,
    places: ['ListPetsError404'],
  },
  {
    name: 'a response header',
    doc: (v, s) =>
      withPaths(v, {
        '/pets': {
          get: {
            operationId: 'listPets',
            responses: {
              200: {
                description: 'ok',
                headers: { 'X-Rate': { schema: s } },
                content: { [JSON_TYPE]: { schema: ref('Pet') } },
              },
            },
          },
        },
      }),
    read: (spec) => opAt(spec, '/pets').responseHeaders?.[0]?.type,
    places: ['x-rate'],
  },
  {
    name: 'a callback payload',
    doc: (v, s) =>
      withPaths(v, {
        '/pets': {
          post: {
            operationId: 'createPet',
            requestBody: body({ [JSON_TYPE]: ref('Pet') }),
            responses: {},
            callbacks: {
              adopted: { '{$request.body#/url}': { post: { requestBody: body({ [JSON_TYPE]: s }), responses: {} } } },
            },
          },
        },
      }),
    read: (spec) => opAt(spec, '/pets').callbacks?.[0]?.requestBody,
    // As a webhook payload: three readings.
    places: ['payload', 'payload', 'payload'],
  },
  {
    name: 'a webhook payload',
    only: '3.1.0',
    doc: (v, s) => ({
      ...withPaths(v, {}),
      webhooks: { petAdopted: { post: { requestBody: body({ [JSON_TYPE]: s }), responses: {} } } },
    }),
    read: (spec) => spec.webhooks?.[0]?.requestBody,
    // The parser reads a payload three times, and each time reports a shape that it does not read.
    places: ['payload', 'payload', 'payload'],
  },
  {
    name: 'a variant of a union',
    doc: (v, s) => withPaths(v, {}, { Holder: obj({ either: { oneOf: [ref('Dog'), s] } }) }),
    read: (spec) => fieldOf(spec, 'Holder', 'either'),
    unknown: 'union(Dog | unknown; oneOf)',
    places: ['either'],
  },
  {
    name: 'the one member of an `allOf`',
    doc: (v, s) => withPaths(v, {}, { Holder: obj({ wrapped: { allOf: [s] } }) }),
    read: (spec) => fieldOf(spec, 'Holder', 'wrapped'),
    places: ['wrapped'],
  },
];

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

/** One schema at each site of one document, inline and as the component `Nothing`. */
function followUpDoc(version: Version, schema: Schema): Schema {
  return {
    openapi: version,
    info,
    paths: {
      '/inline': {
        post: {
          operationId: 'sendInline',
          parameters: [{ name: 'q', in: 'query', schema }],
          requestBody: body({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }),
          responses: ok(schema),
        },
      },
      '/component': {
        post: {
          operationId: 'sendComponent',
          parameters: [{ name: 'q', in: 'query', schema: ref('Nothing') }],
          requestBody: body({ [JSON_TYPE]: ref('Nothing') }),
          responses: ok(ref('Nothing')),
        },
      },
    },
    components: {
      schemas: {
        Nothing: schema,
        Holder: obj({ inline: schema, component: ref('Nothing') }),
      },
    },
  };
}

/** The output of the script of the follow-up: the type at each site. */
function followUpLines({ spec }: Parsed): string[] {
  const inline = opAt(spec, '/inline');
  const component = opAt(spec, '/component');
  return [
    `request body, inline   : ${show(inline.requestBody)}`,
    `request body, text/csv : ${show(entryOf(inline, CSV_TYPE))}`,
    `request body, component: ${show(component.requestBody)}`,
    `response, inline       : ${show(inline.response)}`,
    `response, component    : ${show(component.response)}`,
    `field, inline          : ${show(fieldOf(spec, 'Holder', 'inline'))}`,
    `field, component       : ${show(fieldOf(spec, 'Holder', 'component'))}`,
    `parameter, inline      : ${show(inline.queryParams[0]?.type)}`,
    `parameter, component   : ${show(component.queryParams[0]?.type)}`,
    `component Nothing      : ${showModel(modelOf(spec, 'Nothing'))}`,
  ];
}

describe.each(ONE_VERSION)('#g25: the document of the follow-up, OpenAPI %s', (openapi) => {
  // Before the fix, for `oneOf: []`:
  //   request body, inline   : union(; oneOf)
  //   request body, text/csv : union(; oneOf)
  //   request body, component: Nothing
  //   response, inline       : unknown
  //   response, component    : Nothing
  //   field, inline          : unknown
  //   field, component       : Nothing
  //   parameter, inline      : unknown
  //   parameter, component   : Nothing
  //   component Nothing      : Nothing {  } variants()
  // For `anyOf: []` the two first lines were `unknown`. For `allOf: []` each line was `unknown`
  // and there was no model, as now, and the component had no warning.
  it.each(KEYWORDS)('gives `%s: []` one reading at each site: `unknown`', async (keyword) => {
    const parsed = await parse(followUpDoc(openapi, { [keyword]: [] }));
    expect(followUpLines(parsed)).toEqual([
      'request body, inline   : unknown',
      'request body, text/csv : unknown',
      'request body, component: unknown',
      'response, inline       : unknown',
      'response, component    : unknown',
      'field, inline          : unknown',
      'field, component       : unknown',
      'parameter, inline      : unknown',
      'parameter, component   : unknown',
      'component Nothing      : (no model)',
    ]);
    expect(parsed.spec.models.map((m) => m.name)).toEqual(['Holder']);
    expect(parsed.spec.enums).toEqual([]);
  });

  it('gives the three keywords one IR and the same warnings', async () => {
    const oneOf = await parse(followUpDoc(openapi, { oneOf: [] }));
    const anyOf = await parse(followUpDoc(openapi, { anyOf: [] }));
    const allOf = await parse(followUpDoc(openapi, { allOf: [] }));
    expect(anyOf.spec).toEqual(oneOf.spec);
    expect(allOf.spec).toEqual(oneOf.spec);
    expect(anyOf.warnings).toEqual(oneOf.warnings);
    expect(allOf.warnings).toEqual(oneOf.warnings);
    // One warning for each inline site, and one for the component, whatever the number of its readers.
    expect([...oneOf.warnings].sort()).toEqual(
      [
        reported('Nothing'),
        reported('inline'),
        reported('q'),
        reported('SendInlineRequest'),
        reported('SendInlineTextCsvRequest'),
        reported('SendInlineResponse'),
      ].sort(),
    );
  });
});

// ---------------------------------------------------------------------------
// One reading at each site
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g25: an empty list at each site, OpenAPI %s', (openapi) => {
  const sites = SITES.filter((site) => !site.only || site.only === openapi);

  describe.each(KEYWORDS)('%s: []', (keyword) => {
    it.each(sites)('is `unknown` as $name, and the warning names the place', async (site) => {
      const { spec, warnings } = await parse(site.doc(openapi, { [keyword]: [] }));
      expect(show(site.read(spec))).toBe(site.unknown ?? 'unknown');
      expect(warnings.filter(isReport)).toEqual(site.places.map(reported));
      // No model and no enum comes from the schema.
      expect(spec.models.map((m) => m.name).filter((name) => !['Cat', 'Dog', 'Pet', 'Holder'].includes(name))).toEqual(
        [],
      );
      expect(spec.enums).toEqual([]);
    });

    it.each(sites)('gives, as $name, the IR of the schema `{}`', async (site) => {
      const written = await parse(site.doc(openapi, { [keyword]: [] }));
      const nothing = await parse(site.doc(openapi, {}));
      expect(written.spec).toEqual(nothing.spec);
    });
  });

  it.each(sites)(
    'gives each empty list, as $name, each warning of a shape that the parser does not read',
    async (site) => {
      // The control: `type: 'weird'` is `unknown` at each site. Its warnings are those of an empty list.
      const control = await parse(site.doc(openapi, { type: 'weird' }));
      expect(show(site.read(control.spec))).toBe(site.unknown ?? 'unknown');
      expect(control.warnings.filter(isReport)).toEqual(site.places.map(reported));
      for (const keyword of KEYWORDS) {
        expect((await parse(site.doc(openapi, { [keyword]: [] }))).warnings, keyword).toEqual(control.warnings);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// A component with an empty list
// ---------------------------------------------------------------------------

/** The component `Nothing` with each reader of a component: a body, a response, a parameter, a field, an alias, a base. */
function componentDoc(version: Version, schema: unknown, key = 'Nothing'): Schema {
  const at = ref(key);
  return withPaths(
    version,
    {
      '/pets': {
        post: {
          operationId: 'createPet',
          parameters: [{ name: 'filter', in: 'query', schema: at }],
          requestBody: body({ [JSON_TYPE]: at, [CSV_TYPE]: at }),
          responses: {
            200: { description: 'ok', headers: { 'X-Rate': { schema: at } }, content: { [JSON_TYPE]: { schema: at } } },
            404: { description: 'no', content: { [JSON_TYPE]: { schema: at } } },
          },
        },
      },
      '/aliases': {
        post: {
          operationId: 'sendAlias',
          requestBody: body({ [JSON_TYPE]: ref('Alias') }),
          responses: ok(ref('Wrapper')),
        },
      },
    },
    {
      [key]: schema,
      Alias: at,
      Wrapper: { allOf: [at] },
      Holder: obj(
        {
          direct: at,
          list: { type: 'array', items: at },
          byKey: { type: 'object', additionalProperties: at },
          either: { oneOf: [ref('Dog'), at] },
          orNull: version === '3.0.3' ? { oneOf: [at], nullable: true } : { oneOf: [at, NULL] },
          alias: ref('Alias'),
          wrapper: ref('Wrapper'),
        },
        { required: ['direct'] },
      ),
      AnyThing: { oneOf: [ref('Dog'), at] },
      Child: { allOf: [at, obj({ extra: str })] },
    },
  );
}

/** The type at each reader of the component, and the models of the document. */
function componentLines({ spec }: Parsed): string[] {
  const op = opAt(spec, '/pets');
  const alias = opAt(spec, '/aliases');
  return [
    `body           : ${show(op.requestBody)}`,
    `body, text/csv : ${show(entryOf(op, CSV_TYPE))}`,
    `response       : ${show(op.response)}`,
    `error response : ${show(op.errors[0]?.type)}`,
    `parameter      : ${show(op.queryParams[0]?.type)}`,
    `response header: ${show(op.responseHeaders?.[0]?.type)}`,
    `field          : ${show(fieldOf(spec, 'Holder', 'direct'))}`,
    `items          : ${show(fieldOf(spec, 'Holder', 'list'))}`,
    `map values     : ${show(fieldOf(spec, 'Holder', 'byKey'))}`,
    `variant        : ${show(fieldOf(spec, 'Holder', 'either'))}`,
    `nullable       : ${show(fieldOf(spec, 'Holder', 'orNull'))}`,
    `$ref alias     : ${show(fieldOf(spec, 'Holder', 'alias'))}, body ${show(alias.requestBody)}`,
    `allOf alias    : ${show(fieldOf(spec, 'Holder', 'wrapper'))}, response ${show(alias.response)}`,
    `union component: ${showModel(modelOf(spec, 'AnyThing'))}`,
    `child          : ${showModel(modelOf(spec, 'Child'))}`,
    `models         : ${spec.models.map((m) => m.name).join(', ')}`,
  ];
}

describe.each(VERSIONS)('#g25: a component with an empty list, OpenAPI %s', (openapi) => {
  const UNKNOWN_AT_EACH_READER = [
    'body           : unknown',
    'body, text/csv : unknown',
    'response       : unknown',
    'error response : unknown',
    'parameter      : unknown',
    'response header: unknown',
    'field          : unknown',
    'items          : unknown[]',
    'map values     : map<unknown>',
    'variant        : union(Dog | unknown; oneOf)',
    'nullable       : nullable<unknown>',
    '$ref alias     : unknown, body unknown',
    'allOf alias    : unknown, response unknown',
    'union component: AnyThing {  } variants(Dog | unknown)',
    'child          : Child { extra?: string }',
    'models         : Cat, Dog, Pet, Holder, AnyThing, Child',
  ];

  // Before the fix, for `oneOf: []` and `anyOf: []`: the model `Nothing {  } variants()`, each
  // reader the model `Nothing` (`nullable<Nothing>`, `Nothing[]`, `union(Dog | Nothing; oneOf)`),
  // the models `Alias` and `Wrapper` with the base `Nothing`, and no warning.
  // For `allOf: []`: these lines, and no warning.
  it.each(KEYWORDS)(
    'reads `%s: []` as no model: each reader is `unknown`, and the parser reports the component one time',
    async (keyword) => {
      const parsed = await parse(componentDoc(openapi, { [keyword]: [] }));
      expect(componentLines(parsed)).toEqual(UNKNOWN_AT_EACH_READER);
      expect(parsed.warnings).toEqual([reported('Nothing')]);
      expect(parsed.spec.enums).toEqual([]);
    },
  );

  it.each(KEYWORDS)('gives `%s: []` the IR of the component `{}`, which has no warning', async (keyword) => {
    const written = await parse(componentDoc(openapi, { [keyword]: [] }));
    const nothing = await parse(componentDoc(openapi, {}));
    expect(written.spec).toEqual(nothing.spec);
    expect(nothing.warnings).toEqual([]);
  });

  it('reads two and three empty lists, and a list beside an annotation, in the same way', async () => {
    const schemas: Schema[] = [
      { oneOf: [], anyOf: [] },
      { oneOf: [], allOf: [] },
      { anyOf: [], allOf: [] },
      { oneOf: [], anyOf: [], allOf: [] },
      { oneOf: [], discriminator: { propertyName: 'kind' } },
      { anyOf: [], discriminator: { propertyName: 'kind', mapping: { dog: '#/components/schemas/Dog' } } },
      { oneOf: [], nullable: true },
      { anyOf: [], nullable: true },
      { allOf: [], nullable: true },
    ];
    for (const schema of schemas) {
      const parsed = await parse(componentDoc(openapi, schema));
      expect(componentLines(parsed), JSON.stringify(schema)).toEqual(UNKNOWN_AT_EACH_READER);
      expect(parsed.warnings, JSON.stringify(schema)).toEqual([reported('Nothing')]);
    }
    // The text of the component is the text of each field that names it, for each keyword.
    for (const keyword of KEYWORDS) {
      const described = await parse(componentDoc(openapi, { [keyword]: [], description: 'Nothing at all.' }));
      expect(componentLines(described), keyword).toEqual(UNKNOWN_AT_EACH_READER);
      expect(modelOf(described.spec, 'Holder')?.fields[0]?.description, keyword).toBe('Nothing at all.');
      expect(described.warnings, keyword).toEqual([reported('Nothing')]);
    }
  });

  it('reports the component by its key, also when no site reads it', async () => {
    for (const keyword of KEYWORDS) {
      const parsed = await parse(withPaths(openapi, {}, { 'nothing.at_all': { [keyword]: [] } }));
      expect(parsed.warnings, keyword).toEqual([reported('nothing.at_all')]);
      expect(parsed.spec.models.map((m) => m.name)).toEqual(['Cat', 'Dog', 'Pet']);
    }
  });

  it('reports a component that is `unknown` through the empty list of its one `allOf` member', async () => {
    // Before, this component was the model `Nothing` with no field.
    for (const keyword of KEYWORDS) {
      const parsed = await parse(componentDoc(openapi, { allOf: [{ [keyword]: [] }] }));
      expect(componentLines(parsed), keyword).toEqual(UNKNOWN_AT_EACH_READER);
      expect(parsed.warnings, keyword).toEqual([reported('Nothing')]);
    }
  });

  it('reports a component that is a nullable wrapper around an empty list, in each spelling of the wrapper', async () => {
    // Greptile, #852 review: the component is `nullable<unknown>`, and it had no warning, where the
    // same schema on a field has one. Before this follow-up it was a model with one `unknown` variant.
    const wrappers = (empty: Schema): Schema[] =>
      openapi === '3.0.3'
        ? [
            { oneOf: [empty], nullable: true },
            { anyOf: [empty], nullable: true },
            { allOf: [{ oneOf: [empty], nullable: true }] },
          ]
        : [{ oneOf: [empty, NULL] }, { anyOf: [NULL, empty] }, { allOf: [{ oneOf: [empty, NULL] }] }];
    for (const keyword of KEYWORDS) {
      for (const wrapper of wrappers({ [keyword]: [] })) {
        const label = JSON.stringify(wrapper);
        const parsed = await parse(componentDoc(openapi, wrapper));
        expect(parsed.warnings, label).toEqual([reported('Nothing')]);
        expect(modelOf(parsed.spec, 'Nothing'), label).toBeUndefined();
        expect(show(fieldOf(parsed.spec, 'Holder', 'direct')), label).toBe('nullable<unknown>');
        expect(show(opAt(parsed.spec, '/pets').requestBody), label).toBe('nullable<unknown>');
        // The same wrapper on a field: the same type, and one warning with the name of the field.
        const inline = await parse(withPaths(openapi, {}, { Holder: obj({ weird: wrapper }) }));
        expect(show(fieldOf(inline.spec, 'Holder', 'weird')), label).toBe('nullable<unknown>');
        expect(inline.warnings, label).toEqual([reported('weird')]);
      }
    }
  });

  it('does not report an alias of a component with an empty list a second time', async () => {
    for (const keyword of KEYWORDS) {
      const parsed = await parse(
        withPaths(
          openapi,
          {},
          {
            Nothing: { [keyword]: [] },
            Alias: ref('Nothing'),
            Wrapper: { allOf: [ref('Nothing')] },
            OrNull: { oneOf: [ref('Nothing')], nullable: true },
            Holder: obj({ a: ref('Alias'), b: ref('Wrapper'), c: ref('OrNull') }),
          },
        ),
      );
      expect(parsed.warnings, keyword).toEqual([reported('Nothing')]);
      expect(showModel(modelOf(parsed.spec, 'Holder')), keyword).toBe(
        'Holder { a?: unknown, b?: unknown, c?: nullable<unknown> }',
      );
    }
  });

  it('gives no warning to a component that declares no type and has no empty list, as before', async () => {
    const onPurpose: unknown[] = [
      {},
      { description: 'Any value.' },
      { allOf: [{ description: 'Free-form metadata.' }] },
      { allOf: [{}] },
      true,
    ];
    for (const schema of onPurpose) {
      const parsed = await parse(componentDoc(openapi, schema));
      expect(componentLines(parsed), JSON.stringify(schema)).toEqual(UNKNOWN_AT_EACH_READER);
      expect(parsed.warnings, JSON.stringify(schema)).toEqual([]);
    }
  });

  it('reads an empty list beside a keyword that types the component as the component without the list', async () => {
    const typed: Schema[] = [
      { type: 'string' },
      { type: 'string', enum: ['a', 'b'] },
      obj({ a: str }),
      { properties: { a: str } },
      { type: 'object' },
      { type: 'object', additionalProperties: str },
      { type: 'array', items: obj({ a: str }) },
      { items: str },
      ref('Dog'),
      { allOf: [ref('Dog')] },
      { allOf: [ref('Dog'), obj({ extra: str })] },
    ];
    for (const schema of typed) {
      const control = await parse(componentDoc(openapi, schema));
      for (const keyword of KEYWORDS) {
        if (keyword in schema) continue;
        const label = `${keyword}: [] beside ${JSON.stringify(schema)}`;
        const written = await parse(componentDoc(openapi, { ...schema, [keyword]: [] }));
        expect(written.spec, label).toEqual(control.spec);
        expect(written.warnings, label).toEqual(control.warnings);
      }
    }
  });

  it('reads an empty `anyOf` beside a nullable `oneOf` wrapper as the wrapper alone, for an alias and a child too', async () => {
    if (openapi === '3.0.3') return;
    // Before, the empty `anyOf` was a second axis of the component (`unionAxesOf`): the models
    // `Alias`, `Wrapper` and `Child` had the bases `Nothing, Dog`, and have `Dog` without the `anyOf`.
    const wrapper = { oneOf: [ref('Dog'), NULL] };
    const written = await parse(componentDoc(openapi, { ...wrapper, anyOf: [] }));
    const control = await parse(componentDoc(openapi, wrapper));
    expect(written.spec).toEqual(control.spec);
    expect(written.warnings).toEqual(control.warnings);
    expect(showModel(modelOf(written.spec, 'Alias'))).toBe('Alias { kind: literal "dog", name?: string } bases(Dog)');
  });

  it('reads an empty list beside a union with variants as that union, apart from an empty `oneOf` beside an `anyOf`', async () => {
    const dogOrCat = [ref('Dog'), ref('Cat')];
    const union = 'Nothing {  } variants(Dog | Cat)';
    const named = async (schema: Schema): Promise<string> =>
      showModel(modelOf((await parse(componentDoc(openapi, schema))).spec, 'Nothing'));
    expect(await named({ oneOf: dogOrCat })).toBe(union);
    expect(await named({ oneOf: dogOrCat, anyOf: [] })).toBe(union);
    expect(await named({ oneOf: dogOrCat, allOf: [] })).toBe(union);
    expect(await named({ anyOf: dogOrCat, allOf: [] })).toBe(union);
    // The parser reads a union by its `oneOf` first. An empty `oneOf` types nothing, and the
    // `anyOf` beside it is not read: `unknown`, as the same schema is inline. Before, the
    // component was a model with no variant.
    const hidden = await parse(componentDoc(openapi, { oneOf: [], anyOf: dogOrCat }));
    expect(componentLines(hidden)).toEqual(UNKNOWN_AT_EACH_READER);
    expect(hidden.warnings).toEqual([reported('Nothing')]);
  });
});

// ---------------------------------------------------------------------------
// The oracle: an empty list beside other keywords
// ---------------------------------------------------------------------------

/** `schema` at each inline site of one document. */
function everySiteDoc(version: Version, schema: Schema): Schema {
  return withPaths(
    version,
    {
      '/pets': {
        post: {
          operationId: 'createPet',
          parameters: [{ name: 'filter', in: 'query', schema }],
          requestBody: body({ [JSON_TYPE]: schema, [CSV_TYPE]: schema }),
          responses: {
            200: { description: 'ok', headers: { 'X-Rate': { schema } }, content: { [JSON_TYPE]: { schema } } },
            404: { description: 'no', content: { [JSON_TYPE]: { schema } } },
          },
        },
      },
      '/form': { post: { operationId: 'sendForm', requestBody: body({ [FORM_TYPE]: schema }), responses: {} } },
    },
    {
      Holder: obj({
        direct: schema,
        list: { type: 'array', items: schema },
        byKey: { type: 'object', additionalProperties: schema },
        either: { oneOf: [ref('Dog'), schema] },
      }),
    },
  );
}

/** Schemas that a keyword types. An empty list beside each must change nothing. */
const TYPED: Record<string, (version: Version) => Schema> = {
  'a string': () => ({ type: 'string' }),
  'an integer with a format': () => ({ type: 'integer', format: 'int64' }),
  'an enum': () => ({ type: 'string', enum: ['a', 'b'] }),
  'an object': () => obj({ a: str, owner: obj({ id: str }) }),
  '`properties` with no `type`': () => ({ properties: { a: str } }),
  'a map': () => ({ type: 'object', additionalProperties: str }),
  'an array of objects': () => ({ type: 'array', items: obj({ a: str }) }),
  '`items` with no `type`': () => ({ items: str }),
  'a `$ref`': () => ref('Dog'),
  'a nullable string': (v) => (v === '3.0.3' ? { type: 'string', nullable: true } : { type: ['string', 'null'] }),
  'an `allOf` of one `$ref`': () => ({ allOf: [ref('Dog')] }),
  'an `allOf` of a `$ref` and an object': () => ({ allOf: [ref('Dog'), obj({ extra: str })] }),
  'a `oneOf` of two `$ref`s': () => ({ oneOf: [ref('Dog'), ref('Cat')] }),
  'a `oneOf` of two inline objects': (v) => ({ oneOf: [kindObject(v, 'dog'), kindObject(v, 'cat')] }),
  'a `oneOf` of two inline objects under a `discriminator`': (v) => ({
    oneOf: [kindObject(v, 'dog'), kindObject(v, 'cat')],
    discriminator: { propertyName: 'kind' },
  }),
  'an `anyOf` of two `$ref`s': () => ({ anyOf: [ref('Dog'), ref('Cat')] }),
};

describe.each(VERSIONS)('#g25: an empty list beside a keyword that types the schema, OpenAPI %s', (openapi) => {
  describe.each(KEYWORDS)('%s: []', (keyword) => {
    const rows = Object.entries(TYPED)
      .map(([name, make]) => ({ name, schema: make(openapi) }))
      // A schema that has the keyword gets no second one. An empty `oneOf` beside an `anyOf` is the exception below.
      .filter(({ schema }) => !(keyword in schema) && !(keyword === 'oneOf' && 'anyOf' in schema));

    it.each(rows)('changes nothing beside $name, at each site', async ({ schema }) => {
      const written = await parse(everySiteDoc(openapi, { ...schema, [keyword]: [] }));
      const control = await parse(everySiteDoc(openapi, schema));
      expect(written.spec).toEqual(control.spec);
      expect(written.warnings).toEqual(control.warnings);
    });
  });

  it('reads an empty `oneOf` beside an `anyOf` with variants as `unknown` at each site', async () => {
    // The parser reads a union by its `oneOf` first, at each site. Before, a field was `unknown`,
    // and a request body was a union of no variant.
    const written = await parse(everySiteDoc(openapi, { oneOf: [], anyOf: [ref('Dog'), ref('Cat')] }));
    const nothing = await parse(everySiteDoc(openapi, {}));
    expect(written.spec).toEqual(nothing.spec);
    expect(show(opAt(written.spec, '/pets').requestBody)).toBe('unknown');
    expect(show(fieldOf(written.spec, 'Holder', 'direct'))).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// What does not change
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g25: left as it is, OpenAPI %s', (openapi) => {
  /** The type of `schema` as a request body, as a field, and as the component `Nothing` with its model. */
  const readings = async (schema: Schema) => {
    const inline = await parse(everySiteDoc(openapi, schema));
    const component = await parse(componentDoc(openapi, schema));
    return {
      body: show(opAt(inline.spec, '/pets').requestBody),
      field: show(fieldOf(inline.spec, 'Holder', 'direct')),
      component: show(fieldOf(component.spec, 'Holder', 'direct')),
      model: showModel(modelOf(component.spec, 'Nothing')),
    };
  };

  it('keeps a `oneOf` that has variants and types nothing: a union as a body and as a component, `unknown` as a field', async () => {
    // Such a `oneOf` is not an empty list. The body and the component do not have the reading of a field.
    expect(await readings({ oneOf: [{}] })).toEqual({
      body: 'union(unknown; oneOf)',
      field: 'unknown',
      component: 'Nothing',
      model: 'Nothing {  } variants(unknown)',
    });
    expect(await readings({ oneOf: [{ description: 'a' }, { description: 'b' }] })).toEqual({
      body: 'union(unknown | unknown; oneOf)',
      field: 'unknown',
      component: 'Nothing',
      model: 'Nothing {  } variants(unknown | unknown)',
    });
    expect(await readings({ anyOf: [{}] })).toEqual({
      body: 'unknown',
      field: 'unknown',
      component: 'Nothing',
      model: 'Nothing {  } variants(unknown)',
    });
  });

  it('keeps a `oneOf` of `null` variants alone a nullable union of no variant, at each site', async () => {
    if (openapi === '3.0.3') return;
    expect(await readings({ oneOf: [NULL] })).toEqual({
      body: 'nullable<union(; oneOf)>',
      field: 'nullable<union(; oneOf)>',
      component: 'nullable<Nothing>',
      model: 'Nothing {  } variants()',
    });
    expect(await readings({ anyOf: [NULL] })).toEqual({
      body: 'nullable<union(; anyOf)>',
      field: 'nullable<union(; anyOf)>',
      component: 'nullable<Nothing>',
      model: 'Nothing {  } variants()',
    });
  });

  it('keeps an empty `oneOf` or `anyOf` in a member of an `allOf` a member that declares a type', async () => {
    // The readers of an `allOf` open a member that is an `allOf` alone (#675), so that member adds
    // nothing. A member with an empty union is a second typing member, as `{ type: 'weird' }` is.
    const typed = { body: 'unknown', field: 'unknown', component: 'Nothing', model: 'Nothing {  }' };
    expect(await readings({ allOf: [{ oneOf: [] }, str] })).toEqual(typed);
    expect(await readings({ allOf: [{ anyOf: [] }, str] })).toEqual(typed);
    expect(await readings({ allOf: [{ type: 'weird' }, str] })).toEqual(typed);
    const opened = { body: 'string', field: 'string', component: 'string', model: '(no model)' };
    expect(await readings({ allOf: [{ allOf: [] }, str] })).toEqual(opened);
    expect(await readings({ allOf: [{}, str] })).toEqual(opened);
  });

  it('keeps an empty `allOf` beside a `oneOf` an `allOf` that only annotates', async () => {
    // Two readings of that shape are not those of the `oneOf` alone, with an empty `allOf` and
    // with `allOf: [{ description }]` (#535, #613): a request body that is a nullable wrapper, and
    // a component beside a union that types nothing.
    if (openapi === '3.1.0') {
      const wrapper = { oneOf: [ref('Dog'), NULL] };
      expect((await readings(wrapper)).body).toBe('nullable<Dog>');
      for (const allOf of [[], [{ description: 'A pet.' }]]) {
        expect(await readings({ ...wrapper, allOf })).toMatchObject({
          body: 'nullable<union(Dog; oneOf)>',
          field: 'nullable<Dog>',
        });
      }
    }
    expect((await readings({ oneOf: [{}] })).model).toBe('Nothing {  } variants(unknown)');
    for (const allOf of [[], [{ description: 'A pet.' }]]) {
      expect((await readings({ oneOf: [{}], allOf })).model).toBe('Nothing {  }');
    }
  });

  it('keeps the catch-all field of a component of which the map values are an empty list', async () => {
    // `additionalProperties: {}` gives no such field. A value schema that the parser does not
    // read gives one, with a warning: an empty list, and `{ type: 'weird' }`.
    const model = 'Nothing { additionalProperties?: map<unknown> }';
    for (const values of [{ oneOf: [] }, { anyOf: [] }, { allOf: [] }, { type: 'weird' }]) {
      expect(await readings({ type: 'object', additionalProperties: values }), JSON.stringify(values)).toEqual({
        body: 'map<unknown>',
        field: 'map<unknown>',
        component: 'Nothing',
        model,
      });
    }
    expect((await readings({ type: 'object', additionalProperties: {} })).model).toBe('Nothing {  }');
  });

  it('keeps a variant that is an empty list a variant of type `unknown`', async () => {
    for (const keyword of KEYWORDS) {
      const empty = { [keyword]: [] };
      expect(await readings({ oneOf: [ref('Dog'), empty] }), keyword).toEqual({
        body: 'union(Dog | unknown; oneOf)',
        field: 'union(Dog | unknown; oneOf)',
        component: 'Nothing',
        model: 'Nothing {  } variants(Dog | unknown)',
      });
    }
  });
});

// ---------------------------------------------------------------------------
// oagen diff, and the predicate
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g25: what oagen diff reports, OpenAPI %s', (openapi) => {
  const changes = async (from: Schema, to: Schema, doc: (v: Version, s: Schema) => Schema) =>
    diffSpecs((await parse(doc(openapi, from))).spec, (await parse(doc(openapi, to))).spec).changes;

  it('reports no change between the three keywords, inline and as a component', async () => {
    for (const doc of [everySiteDoc, componentDoc]) {
      // Before: a change of the request body for `oneOf: []` against each other keyword, inline.
      expect(await changes({ oneOf: [] }, { anyOf: [] }, doc)).toEqual([]);
      expect(await changes({ oneOf: [] }, { allOf: [] }, doc)).toEqual([]);
      expect(await changes({ anyOf: [] }, { allOf: [] }, doc)).toEqual([]);
      // Nor against the schema that says nothing.
      expect(await changes({}, { oneOf: [] }, doc)).toEqual([]);
    }
  });

  it('reports no change when a typed schema gets an empty list', async () => {
    for (const keyword of KEYWORDS) {
      expect(await changes(obj({ a: str }), { ...obj({ a: str }), [keyword]: [] }, everySiteDoc)).toEqual([]);
      expect(await changes(obj({ a: str }), { ...obj({ a: str }), [keyword]: [] }, componentDoc)).toEqual([]);
    }
  });
});

describe('#g25: isEmptyComposition', () => {
  it('holds for a list with no schema, and for no other value', () => {
    expect(isEmptyComposition([])).toBe(true);
    expect(isEmptyComposition(undefined)).toBe(false);
    expect(isEmptyComposition([{}])).toBe(false);
    expect(isEmptyComposition([{ type: 'null' }])).toBe(false);
    // A document can write a value that is no list.
    expect(isEmptyComposition({} as never)).toBe(false);
    expect(isEmptyComposition('' as never)).toBe(false);
    expect(isEmptyComposition(null as never)).toBe(false);
  });
});
