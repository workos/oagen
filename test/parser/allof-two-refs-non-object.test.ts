import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { readAllOfReference, readInlineAllOf, splicedAllOfMembers } from '../../src/parser/inline-models.js';
import type { SchemaObject } from '../../src/parser/schemas.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import type { ApiSpec, Model, TypeRef } from '../../src/ir/types.js';

/**
 * workos/oagen#864: an `allOf` of two `$ref`s to components that are no
 * object was a model with no fields. Two `$ref` members that type an
 * `allOf` were a merge, and a merge of components that bring no property
 * builds no field. The same `allOf` with the second member written inline
 * was the type of the first `$ref`. Now a merge that can read no property
 * is the first `$ref`, with each later `$ref` read as the schema that it
 * names (`splicedAllOfMembers`). So the two spellings are one document to
 * each reader.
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-allof-two-refs-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

/** `oagen diff --old <old> --new <new>`: the exit code that it ends with. */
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

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const ok = (schema: unknown, more: Doc = {}) => ({ description: 'OK', ...json(schema), ...more });
const string = { type: 'string' };
const one = (name: string, keyword: 'oneOf' | 'anyOf' = 'oneOf'): Doc => ({ [keyword]: [ref(name)] });

// --------------------------------------------------------------- documents

/** The sites that can hold a schema. A 3.0 document has no `webhooks`. */
const SITES = [
  'field',
  'component',
  'array items',
  'map values',
  'union variant',
  'query parameter',
  'header parameter',
  'request body',
  'response body',
  'response header',
  'webhook payload',
] as const;
type Site = (typeof SITES)[number];
const sitesOf = (openapi: Version): Site[] => SITES.filter((site) => openapi === '3.1.0' || site !== 'webhook payload');

/** `GET /pets/{petId}` (`getPet`) that returns `Pet`, with `schema` at `site`, around `schemas`. */
function document(openapi: Version, site: Site, schema: unknown, schemas: Doc): Doc {
  const components: Doc = { ...schemas };
  const parameters: Doc[] = [{ name: 'petId', in: 'path', required: true, schema: string }];
  const paths: Doc = {};
  const doc: Doc = { openapi, info: { title: 'Pets', version: '1.0.0' } };
  let response: Doc = ok(ref('Pet'));
  let properties: Doc = { name: string };
  const hook = {
    post: { operationId: 'petChanged', requestBody: json(schema), responses: { '200': { description: 'OK' } } },
  };
  switch (site) {
    case 'field':
      properties = { name: schema };
      break;
    case 'component':
      components['Label'] = schema;
      properties = { name: ref('Label') };
      break;
    case 'array items':
      properties = { name: { type: 'array', items: schema } };
      break;
    case 'map values':
      properties = { name: { type: 'object', additionalProperties: schema } };
      break;
    case 'union variant':
      properties = { name: { oneOf: [schema, { type: 'boolean' }] } };
      break;
    case 'query parameter':
      parameters.push({ name: 'q', in: 'query', schema });
      break;
    case 'header parameter':
      parameters.push({ name: 'X-Q', in: 'header', schema });
      break;
    case 'request body':
      paths['/pets'] = {
        post: { operationId: 'createPet', requestBody: json(schema), responses: { '200': ok(ref('Pet')) } },
      };
      break;
    case 'response body':
      paths['/pets'] = { post: { operationId: 'createPet', responses: { '200': ok(schema) } } };
      break;
    case 'response header':
      response = { ...response, headers: { 'X-Next': { schema } } };
      break;
    case 'webhook payload':
      doc['webhooks'] = { petChanged: hook };
      break;
  }
  components['Pet'] = { type: 'object', properties };
  doc['paths'] = {
    '/pets/{petId}': { get: { operationId: 'getPet', parameters, responses: { '200': response } } },
    ...paths,
  };
  doc['components'] = { schemas: components };
  return doc;
}

/** The issue's components: a text that only annotates, and a string with a limit. */
const base: Doc = { Described: { description: 'A short text.' }, Name: { type: 'string', maxLength: 20 } };
const tags: Doc = {
  Tag: { type: 'object', properties: { label: string } },
  Tags: { type: 'array', items: ref('Tag') },
};

// --------------------------------------------------------------- rendering

function show(type: TypeRef | undefined): string {
  if (type === undefined) return '(none)';
  switch (type.kind) {
    case 'primitive':
      return type.format ? `${type.type}(${type.format})` : type.type;
    case 'array':
      return `${show(type.items)}[]`;
    case 'map':
      return `map<${show(type.valueType)}>`;
    case 'nullable':
      return `${show(type.inner)} | null`;
    case 'union':
      return `(${type.variants.map(show).join(' | ')})`;
    case 'model':
      return type.name;
    case 'enum':
      return `enum ${type.name}`;
    case 'literal':
      return `literal ${JSON.stringify(type.value)}`;
  }
}

const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((model) => model.name === name);
const operationOf = (spec: ApiSpec, name: string) =>
  spec.services.flatMap((service) => service.operations).find((operation) => operation.name === name);

/** A type with its limits and its text: `string {"maxLength":20} "A text."`. */
const typed = (holder: { type: TypeRef; constraints?: unknown; description?: string } | undefined): string =>
  holder === undefined
    ? '(none)'
    : `${show(holder.type)}${holder.constraints ? ` ${JSON.stringify(holder.constraints)}` : ''}${
        holder.description ? ` "${holder.description}"` : ''
      }`;

/** What the IR has at `site`. */
function at(spec: ApiSpec, site: Site): string {
  switch (site) {
    case 'field':
    case 'component':
    case 'array items':
    case 'map values':
    case 'union variant':
      return typed(modelOf(spec, 'Pet')?.fields.find((field) => field.name === 'name'));
    case 'query parameter':
      return typed(operationOf(spec, 'getPet')?.queryParams.find((parameter) => parameter.name === 'q'));
    case 'header parameter':
      return typed(operationOf(spec, 'getPet')?.headerParams.find((parameter) => parameter.name === 'X-Q'));
    case 'request body':
      return show(operationOf(spec, 'createPet')?.requestBody);
    case 'response body':
      return show(operationOf(spec, 'createPet')?.response);
    case 'response header':
      return typed((operationOf(spec, 'getPet')?.responseHeaders ?? []).find((header) => header.name === 'X-Next'));
    case 'webhook payload':
      return show(spec.webhooks?.[0]?.requestBody);
  }
}

/** A model in a line: its fields, its variants and its bases. */
const modelLine = (model: Model): string =>
  [
    `${model.name} { ${model.fields.map((field) => `${field.name}: ${show(field.type)}`).join(', ')} }`,
    model.variants ? `of ${model.variants.map(show).join(' | ')}` : '',
    model.bases ? `bases [${model.bases.map(show).join(', ')}]` : '',
  ]
    .filter(Boolean)
    .join(' ');

/** The models and enums of `spec` that `known` does not hold. */
const added = (spec: ApiSpec, known: ApiSpec): string => {
  const names = new Set([...known.models, ...known.enums].map(({ name }) => name));
  const lines = [
    ...spec.models.filter(({ name }) => !names.has(name)).map(modelLine),
    ...spec.enums.filter(({ name }) => !names.has(name)).map(({ name }) => `enum ${name}`),
  ];
  return lines.length > 0 ? ` + ${lines.join('; ')}` : '';
};

/** The two documents are one IR, print the same warnings, and neither differ reports a change. */
async function expectOneIr(first: unknown, second: unknown, label = ''): Promise<ApiSpec> {
  warn.mockClear();
  const a = await parse(first);
  const warnedA = warnings();
  warn.mockClear();
  const b = await parse(second);
  expect(a, label).toEqual(b);
  expect(warnedA, label).toEqual(warnings());
  expect(diffSpecs(a, b).changes, label).toEqual([]);
  expect(diffSpecs(b, a).changes, label).toEqual([]);
  return a;
}

// ------------------------------------------------------------------ kinds

/**
 * Each kind of component, with the component used as the first member and
 * the one used as the second: an object model, a string with a limit, an
 * integer, a string enum, an array of a model, an array without `items`, a
 * map, a named union of models, a named union of primitives, a component
 * that only annotates, a `null` component, a nullable string, and a `$ref`
 * beside a `type` (a string in OAS 3.1, an annotating alias in OAS 3.0).
 */
function kinds(openapi: Version): Record<string, [[string, Doc], [string, Doc]]> {
  const nullable = (schema: Doc): Doc =>
    openapi === '3.1.0' ? { ...schema, type: [schema['type'], 'null'] } : { ...schema, nullable: true };
  return {
    object: [
      ['Owner', { type: 'object', properties: { name: string } }],
      ['Tag', { type: 'object', properties: { label: string } }],
    ],
    string: [
      ['Name', { type: 'string', maxLength: 20 }],
      ['Text', { type: 'string', minLength: 2 }],
    ],
    integer: [
      ['Count', { type: 'integer' }],
      ['Whole', { type: 'integer', minimum: 0 }],
    ],
    enum: [
      ['Kind', { type: 'string', enum: ['cat', 'dog'] }],
      ['Size', { type: 'string', enum: ['large', 'small'] }],
    ],
    arrayOfModel: [
      ['Items', { type: 'array', items: ref('Item') }],
      ['Few', { type: 'array', items: ref('Item'), maxItems: 3 }],
    ],
    arrayNoItems: [
      ['Typed', { type: 'array' }],
      ['Short', { type: 'array', maxItems: 5 }],
    ],
    map: [
      ['Dict', { type: 'object', additionalProperties: string }],
      ['Tally', { type: 'object', additionalProperties: { type: 'integer' } }],
    ],
    unionOfModels: [
      ['Either', { oneOf: [ref('Item'), ref('Other')] }],
      ['Any', { anyOf: [ref('Item'), ref('Other')] }],
    ],
    unionOfPrimitives: [
      ['Scalar', { oneOf: [string, { type: 'integer' }] }],
      ['Flagged', { oneOf: [string, { type: 'boolean' }] }],
    ],
    annotates: [
      ['Described', { description: 'A short text.' }],
      ['Limits', { maxLength: 5 }],
    ],
    null: [
      ['Nothing', { type: 'null' }],
      ['Nil', { type: 'null', description: 'No value.' }],
    ],
    nullableString: [
      ['Maybe', nullable({ type: 'string' })],
      ['Perhaps', nullable({ type: 'string', maxLength: 9 })],
    ],
    refBesideType: [
      ['Sibling', { ...ref('Described'), type: 'string' }],
      ['Cousin', { ...ref('Described'), type: 'string', maxLength: 7 }],
    ],
  };
}

/** Each component of `kinds`, and the models that the unions and the arrays name. */
function kindComponents(openapi: Version): Doc {
  const out: Doc = {
    Item: { type: 'object', properties: { id: string } },
    Other: { type: 'object', properties: { code: { type: 'integer' } } },
  };
  for (const [[first, a], [second, b]] of Object.values(kinds(openapi))) {
    out[first] = a;
    out[second] = b;
  }
  return out;
}

describe.each(VERSIONS)('#864 an `allOf` of two `$ref`s to components that are no object (OAS %s)', (openapi) => {
  /** `Pet.name` as `schema`, around the issue's components. */
  const pet = (schema: unknown, more: Doc = {}) => document(openapi, 'field', schema, { ...base, ...more });
  const nameOf = (spec: ApiSpec) => typed(modelOf(spec, 'Pet')?.fields.find((field) => field.name === 'name'));
  const names = (spec: ApiSpec) => [
    ...spec.models.map(({ name }) => name),
    ...spec.enums.map(({ name }) => `enum ${name}`),
  ];

  // -------------------------------------------------------------- the issue

  describe('the issue', () => {
    const both = (second: unknown) => ({ allOf: [ref('Name'), second] });
    /** The spellings of the second member: written inline, and as a `$ref` to each spelling of `Text`. */
    const spellings: Record<string, Doc> = {
      'inline.json': pet(both(string)),
      'ref.json': pet(both(ref('Text')), { Text: string }),
      'sibling.json': pet(both(ref('Text')), { Text: { ...ref('Described'), type: 'string' } }),
      'all-of-text.json': pet(both(ref('Text')), { Text: { type: 'string', allOf: [ref('Described')] } }),
    };

    it('reads each spelling as the string of the first `$ref`, with its `maxLength`, and builds no model', async () => {
      const lines: string[] = [];
      for (const [file, doc] of Object.entries(spellings)) {
        const spec = await parse(doc);
        lines.push(`${file} name: ${nameOf(spec)}; ${names(spec).join(', ')}`);
        expect(modelOf(spec, 'PetName'), file).toBeUndefined();
        expect(warnings(), file).toEqual([]);
      }
      if (openapi === '3.1.0')
        expect(lines.join('\n')).toMatchInlineSnapshot(`
        "inline.json name: string {"maxLength":20}; Pet
        ref.json name: string {"maxLength":20}; Pet
        sibling.json name: string {"maxLength":20}; Pet
        all-of-text.json name: string {"maxLength":20}; Pet"
      `);
      else
        expect(lines.join('\n')).toMatchInlineSnapshot(`
        "inline.json name: string {"maxLength":20}; Pet
        ref.json name: string {"maxLength":20}; Pet
        sibling.json name: string {"maxLength":20} "A short text."; Pet
        all-of-text.json name: string {"maxLength":20}; Pet"
      `);
    });

    it('gives one field for each spelling, and `oagen diff` between any two of them reports no more than the field’s text', async () => {
      // In OAS 3.0 nothing beside a `$ref` is read. So `Text: { $ref: Described, type: 'string' }` is an alias of
      // `Described`, a component that only annotates, and the member is the keywords of `Described` in its
      // place (#731). That spelling gives the field the text of `Described`, which is no claim of the issue.
      const files = Object.keys(spellings);
      const text = (file: string) => (openapi === '3.0.3' && file === 'sibling.json' ? 'A short text.' : undefined);
      const fieldsOf = async (file: string) => modelOf(await parse(spellings[file]), 'Pet')?.fields ?? [];
      for (const from of files) {
        for (const to of files) {
          if (from === to) continue;
          const [a, b] = [await fieldsOf(from), await fieldsOf(to)];
          expect(
            a.map((field) => field.description),
            from,
          ).toEqual([text(from)]);
          expect(
            a.map((field) => ({ ...field, description: undefined })),
            `${from} -> ${to}`,
          ).toEqual(b.map((field) => ({ ...field, description: undefined })));
          // The text of `Described` on the one spelling is all that `oagen diff` can report: exit 1 there, 0 elsewhere.
          expect(await diffExit(spellings[from], spellings[to]), `${from} -> ${to}`).toBe(
            text(from) === text(to) ? 0 : 1,
          );
        }
      }
    });

    it('reads two array components as the array, with the `maxItems` of the second', async () => {
      const few = { type: 'array', items: ref('Tag'), maxItems: 3 };
      const inline = document(openapi, 'field', { allOf: [ref('Tags'), few] }, { ...tags, Few: few });
      const named = document(openapi, 'field', { allOf: [ref('Tags'), ref('Few')] }, { ...tags, Few: few });
      const spec = await expectOneIr(named, inline);
      expect(nameOf(spec)).toBe('Tag[] {"maxItems":3}');
      expect(names(spec)).toEqual(['Tag', 'Pet']);
      expect(await diffExit(inline, named)).toBe(0);
      expect(await diffExit(named, inline)).toBe(0);
    });

    it('conjoins the limits of the two components as the inline member does: the stricter bound stands', async () => {
      const rows: Array<[string, Doc]> = [
        ['a lower bound', { type: 'string', minLength: 2 }],
        ['a stricter upper bound', { type: 'string', maxLength: 3 }],
        ['a weaker upper bound', { type: 'string', maxLength: 50 }],
        ['a pattern and a format', { type: 'string', pattern: '^a', format: 'email' }],
      ];
      const lines: string[] = [];
      for (const [label, text] of rows) {
        const spec = await expectOneIr(
          pet({ allOf: [ref('Name'), ref('Text')] }, { Text: text }),
          pet({ allOf: [ref('Name'), text] }, { Text: text }),
          label,
        );
        lines.push(`${label}: ${nameOf(spec)}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a lower bound: string {"maxLength":20,"minLength":2}
        a stricter upper bound: string {"maxLength":3}
        a weaker upper bound: string {"maxLength":20}
        a pattern and a format: string(email) {"maxLength":20,"pattern":"^a"}"
      `);
    });
  });

  // ---------------------------------------------------------------- sites

  describe('each site that can hold the schema', () => {
    const schemas = { ...base, Text: { type: 'string', minLength: 2 } };
    const text = { type: 'string', minLength: 2 };

    it('reads the `$ref` spelling as the inline spelling, and builds no model at the site', async () => {
      const lines: string[] = [];
      for (const site of sitesOf(openapi)) {
        const plain = await parse(document(openapi, site, string, schemas));
        const spec = await expectOneIr(
          document(openapi, site, { allOf: [ref('Name'), ref('Text')] }, schemas),
          document(openapi, site, { allOf: [ref('Name'), text] }, schemas),
          site,
        );
        expect(warnings(), site).toEqual([]);
        // No model and no enum beside the ones that a plain string at the site gives.
        expect(names(spec), site).toEqual(names(plain));
        lines.push(`${site}: ${at(spec, site)}`);
      }
      if (openapi === '3.1.0')
        expect(lines.join('\n')).toMatchInlineSnapshot(`
        "field: string {"maxLength":20,"minLength":2}
        component: string {"maxLength":20,"minLength":2}
        array items: string[]
        map values: map<string>
        union variant: (string | boolean)
        query parameter: string {"maxLength":20,"minLength":2}
        header parameter: string {"maxLength":20,"minLength":2}
        request body: string
        response body: string
        response header: string
        webhook payload: string"
      `);
      else
        expect(lines.join('\n')).toMatchInlineSnapshot(`
        "field: string {"maxLength":20,"minLength":2}
        component: string {"maxLength":20,"minLength":2}
        array items: string[]
        map values: map<string>
        union variant: (string | boolean)
        query parameter: string {"maxLength":20,"minLength":2}
        header parameter: string {"maxLength":20,"minLength":2}
        request body: string
        response body: string
        response header: string"
      `);
    });

    it('gives `oagen diff` nothing to report between the two spellings at every site in one document', async () => {
      const sites = (second: unknown) => {
        const both = () => ({ allOf: [ref('Name'), second] });
        return {
          openapi,
          info: { title: 'Pets', version: '1.0.0' },
          paths: {
            '/pets/{petId}': {
              get: {
                operationId: 'getPet',
                parameters: [
                  { name: 'petId', in: 'path', required: true, schema: string },
                  { name: 'q', in: 'query', schema: both() },
                  { name: 'X-Q', in: 'header', schema: both() },
                ],
                responses: { '200': ok(ref('Pet'), { headers: { 'X-Next': { schema: both() } } }) },
              },
            },
            '/pets': {
              post: { operationId: 'createPet', requestBody: json(both()), responses: { '200': ok(both()) } },
            },
          },
          components: {
            schemas: {
              ...schemas,
              Label: both(),
              Pet: {
                type: 'object',
                properties: {
                  label: ref('Label'),
                  names: { type: 'array', items: both() },
                  byKey: { type: 'object', additionalProperties: both() },
                  either: { oneOf: [both(), { type: 'integer' }] },
                },
              },
            },
          },
        };
      };
      const spec = await expectOneIr(sites(ref('Text')), sites(text));
      expect(names(spec)).toEqual(['Pet']);
      expect(modelLine(modelOf(spec, 'Pet')!)).toMatchInlineSnapshot(
        `"Pet { label: string, names: string[], byKey: map<string>, either: (string | integer) }"`,
      );
      expect(await diffExit(sites(text), sites(ref('Text')))).toBe(0);
      expect(await diffExit(sites(ref('Text')), sites(text))).toBe(0);
    });
  });

  // ---------------------------------------------------------------- kinds

  describe('each pair of component kinds', () => {
    it('is the same `allOf` with the second member written inline, or a merge that it was before', async () => {
      // For each ordered pair (A, B): `two` is `allOf: [{ $ref: A }, { $ref: B }]`, and `twin` is the same
      // `allOf` with the schema of B written in the place of its `$ref`. The two documents hold the same
      // components. A pair that is not one IR with its twin is listed below with the reason: each is a
      // model, and none of them is a model with no fields beside a twin that is a type, but for two
      // components that only annotate (#715).
      const all = kinds(openapi);
      const schemas = kindComponents(openapi);
      const known = await parse(document(openapi, 'field', string, schemas));
      const counts = { 'one IR with the twin': 0, 'a model, as before': 0 };
      const kept: string[] = [];
      for (const [a, [[first]]] of Object.entries(all)) {
        for (const [b, [, [second, schema]]] of Object.entries(all)) {
          const two = await parse(document(openapi, 'field', { allOf: [ref(first), ref(second)] }, schemas));
          const twin = await parse(document(openapi, 'field', { allOf: [ref(first), schema] }, schemas));
          if (JSON.stringify(two) === JSON.stringify(twin)) {
            counts['one IR with the twin'] += 1;
            continue;
          }
          counts['a model, as before'] += 1;
          // No pair is a model with no fields beside a twin that is a type. The one pair of that kind is
          // two components that only annotate: its twin is `unknown` (#715).
          const fieldless = added(two, known).includes('{  }');
          const twinIsType = added(twin, known) === '' && !nameOf(twin).startsWith('unknown');
          expect(fieldless && twinIsType, `${a} + ${b}`).toBe(false);
          kept.push(`${a} + ${b}: ${nameOf(two)}${added(two, known)} | twin: ${nameOf(twin)}${added(twin, known)}`);
        }
      }
      if (openapi === '3.1.0')
        expect(counts).toMatchInlineSnapshot(`
        {
          "a model, as before": 60,
          "one IR with the twin": 109,
        }
      `);
      else
        expect(counts).toMatchInlineSnapshot(`
        {
          "a model, as before": 64,
          "one IR with the twin": 105,
        }
      `);
      if (openapi === '3.1.0')
        expect(kept.join('\n')).toMatchInlineSnapshot(`
        "object + object: PetName + PetName { name: string, label: string } bases [Owner, Tag] | twin: PetName + PetName { name: string, label: string } bases [Owner]
        object + string: PetName + PetName { name: string } bases [Owner] | twin: Owner {"minLength":2}
        object + integer: PetName + PetName { name: string } bases [Owner] | twin: Owner {"minimum":0}
        object + enum: PetName + PetName { name: string } bases [Owner] | twin: Owner
        object + arrayOfModel: PetName + PetName { name: string } bases [Owner] | twin: Owner {"maxItems":3}
        object + arrayNoItems: PetName + PetName { name: string } bases [Owner] | twin: Owner {"maxItems":5}
        object + map: PetName + PetName { name: string, additionalProperties: map<integer> } bases [Owner, Tally] | twin: PetName + PetName { name: string, additionalProperties: map<integer> } bases [Owner]
        object + unionOfModels: PetName + PetName { name: string, id: string, code: integer } bases [Owner, Any] | twin: PetName + PetName { name: string, id: string, code: integer } bases [Owner]
        object + unionOfPrimitives: PetName + PetName { name: string } bases [Owner, Flagged] | twin: Owner
        object + null: PetName + PetName { name: string } bases [Owner, Nil] | twin: Owner
        object + nullableString: PetName + PetName { name: string } bases [Owner] | twin: Owner {"maxLength":9}
        object + refBesideType: PetName + PetName { name: string } bases [Owner] | twin: Owner {"maxLength":7}
        string + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        string + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        string + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        integer + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        integer + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        integer + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        enum + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        enum + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        enum + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        arrayOfModel + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        arrayOfModel + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        arrayOfModel + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        arrayNoItems + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        arrayNoItems + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        arrayNoItems + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        map + object: PetName + PetName { label: string, additionalProperties: map<string> } bases [Dict, Tag] | twin: PetName + PetName { label: string, additionalProperties: map<string> } bases [Dict]
        map + unionOfModels: PetName + PetName { id: string, code: integer, additionalProperties: map<string> } bases [Dict, Any] | twin: PetName + PetName { id: string, code: integer, additionalProperties: map<string> } bases [Dict]
        unionOfModels + object: PetName + PetName { id: string, code: integer, label: string } bases [Either, Tag] | twin: PetName + PetName { id: string, code: integer, label: string } bases [Either]
        unionOfModels + string: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"minLength":2}
        unionOfModels + integer: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"minimum":0}
        unionOfModels + enum: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either
        unionOfModels + arrayOfModel: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"maxItems":3}
        unionOfModels + arrayNoItems: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"maxItems":5}
        unionOfModels + map: PetName + PetName { id: string, code: integer, additionalProperties: map<integer> } bases [Either, Tally] | twin: PetName + PetName { id: string, code: integer, additionalProperties: map<integer> } bases [Either]
        unionOfModels + unionOfModels: PetName + PetName { id: string, code: integer } bases [Either, Any] | twin: PetName + PetName { id: string, code: integer } bases [Either]
        unionOfModels + unionOfPrimitives: PetName + PetName { id: string, code: integer } bases [Either, Flagged] | twin: Either
        unionOfModels + null: PetName + PetName { id: string, code: integer } bases [Either, Nil] | twin: Either
        unionOfModels + nullableString: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"maxLength":9}
        unionOfModels + refBesideType: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"maxLength":7}
        unionOfPrimitives + object: PetName + PetName { label: string } bases [Scalar, Tag] | twin: PetName + PetName { label: string } bases [Scalar]
        unionOfPrimitives + map: PetName + PetName { additionalProperties: map<integer> } bases [Scalar, Tally] | twin: PetName + PetName { additionalProperties: map<integer> } bases [Scalar]
        unionOfPrimitives + unionOfModels: PetName + PetName { id: string, code: integer } bases [Scalar, Any] | twin: PetName + PetName { id: string, code: integer } bases [Scalar]
        annotates + object: Tag "A short text." | twin: PetName "A short text." + PetName { label: string }
        annotates + enum: enum Size "A short text." | twin: enum PetName "A short text." + enum PetName
        annotates + map: Tally "A short text." | twin: map<integer> "A short text."
        annotates + unionOfModels: Any "A short text." | twin: (Item | Other) "A short text."
        annotates + unionOfPrimitives: Flagged "A short text." | twin: (string | boolean) "A short text."
        annotates + annotates: PetName + PetName {  } | twin: unknown {"maxLength":5}
        annotates + null: Nil | null "A short text." | twin: unknown "A short text."
        null + object: PetName + PetName { label: string } bases [Nothing, Tag] | twin: PetName + PetName { label: string } bases [Nothing]
        null + map: PetName + PetName { additionalProperties: map<integer> } bases [Nothing, Tally] | twin: PetName + PetName { additionalProperties: map<integer> } bases [Nothing]
        null + unionOfModels: PetName + PetName { id: string, code: integer } bases [Nothing, Any] | twin: PetName + PetName { id: string, code: integer } bases [Nothing]
        nullableString + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        nullableString + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        nullableString + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        refBesideType + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        refBesideType + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        refBesideType + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }"
      `);
      else
        expect(kept.join('\n')).toMatchInlineSnapshot(`
        "object + object: PetName + PetName { name: string, label: string } bases [Owner, Tag] | twin: PetName + PetName { name: string, label: string } bases [Owner]
        object + string: PetName + PetName { name: string } bases [Owner] | twin: Owner {"minLength":2}
        object + integer: PetName + PetName { name: string } bases [Owner] | twin: Owner {"minimum":0}
        object + enum: PetName + PetName { name: string } bases [Owner] | twin: Owner
        object + arrayOfModel: PetName + PetName { name: string } bases [Owner] | twin: Owner {"maxItems":3}
        object + arrayNoItems: PetName + PetName { name: string } bases [Owner] | twin: Owner {"maxItems":5}
        object + map: PetName + PetName { name: string, additionalProperties: map<integer> } bases [Owner, Tally] | twin: PetName + PetName { name: string, additionalProperties: map<integer> } bases [Owner]
        object + unionOfModels: PetName + PetName { name: string, id: string, code: integer } bases [Owner, Any] | twin: PetName + PetName { name: string, id: string, code: integer } bases [Owner]
        object + unionOfPrimitives: PetName + PetName { name: string } bases [Owner, Flagged] | twin: Owner
        object + null: PetName + PetName { name: string } bases [Owner, Nil] | twin: Owner
        object + nullableString: PetName + PetName { name: string } bases [Owner] | twin: Owner {"maxLength":9}
        string + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        string + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        string + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        integer + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        integer + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        integer + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        enum + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        enum + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        enum + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        arrayOfModel + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        arrayOfModel + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        arrayOfModel + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        arrayNoItems + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        arrayNoItems + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        arrayNoItems + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        map + object: PetName + PetName { label: string, additionalProperties: map<string> } bases [Dict, Tag] | twin: PetName + PetName { label: string, additionalProperties: map<string> } bases [Dict]
        map + unionOfModels: PetName + PetName { id: string, code: integer, additionalProperties: map<string> } bases [Dict, Any] | twin: PetName + PetName { id: string, code: integer, additionalProperties: map<string> } bases [Dict]
        unionOfModels + object: PetName + PetName { id: string, code: integer, label: string } bases [Either, Tag] | twin: PetName + PetName { id: string, code: integer, label: string } bases [Either]
        unionOfModels + string: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"minLength":2}
        unionOfModels + integer: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"minimum":0}
        unionOfModels + enum: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either
        unionOfModels + arrayOfModel: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"maxItems":3}
        unionOfModels + arrayNoItems: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"maxItems":5}
        unionOfModels + map: PetName + PetName { id: string, code: integer, additionalProperties: map<integer> } bases [Either, Tally] | twin: PetName + PetName { id: string, code: integer, additionalProperties: map<integer> } bases [Either]
        unionOfModels + unionOfModels: PetName + PetName { id: string, code: integer } bases [Either, Any] | twin: PetName + PetName { id: string, code: integer } bases [Either]
        unionOfModels + unionOfPrimitives: PetName + PetName { id: string, code: integer } bases [Either, Flagged] | twin: Either
        unionOfModels + null: PetName + PetName { id: string, code: integer } bases [Either, Nil] | twin: Either
        unionOfModels + nullableString: PetName + PetName { id: string, code: integer } bases [Either] | twin: Either {"maxLength":9}
        unionOfPrimitives + object: PetName + PetName { label: string } bases [Scalar, Tag] | twin: PetName + PetName { label: string } bases [Scalar]
        unionOfPrimitives + map: PetName + PetName { additionalProperties: map<integer> } bases [Scalar, Tally] | twin: PetName + PetName { additionalProperties: map<integer> } bases [Scalar]
        unionOfPrimitives + unionOfModels: PetName + PetName { id: string, code: integer } bases [Scalar, Any] | twin: PetName + PetName { id: string, code: integer } bases [Scalar]
        annotates + object: Tag "A short text." | twin: PetName "A short text." + PetName { label: string }
        annotates + enum: enum Size "A short text." | twin: enum PetName "A short text." + enum PetName
        annotates + map: Tally "A short text." | twin: map<integer> "A short text."
        annotates + unionOfModels: Any "A short text." | twin: (Item | Other) "A short text."
        annotates + unionOfPrimitives: Flagged "A short text." | twin: (string | boolean) "A short text."
        annotates + annotates: PetName + PetName {  } | twin: unknown {"maxLength":5}
        annotates + null: Nil | null "A short text." | twin: unknown "A short text."
        annotates + refBesideType: PetName + PetName {  } | twin: PetName {"maxLength":7} + PetName {  }
        null + object: PetName + PetName { label: string } bases [Nothing, Tag] | twin: PetName + PetName { label: string } bases [Nothing]
        null + map: PetName + PetName { additionalProperties: map<integer> } bases [Nothing, Tally] | twin: PetName + PetName { additionalProperties: map<integer> } bases [Nothing]
        null + unionOfModels: PetName + PetName { id: string, code: integer } bases [Nothing, Any] | twin: PetName + PetName { id: string, code: integer } bases [Nothing]
        nullableString + object: PetName + PetName { label: string } bases [Tag] | twin: PetName + PetName { label: string }
        nullableString + map: PetName + PetName { additionalProperties: map<integer> } bases [Tally] | twin: PetName + PetName { additionalProperties: map<integer> }
        nullableString + unionOfModels: PetName + PetName { id: string, code: integer } bases [Any] | twin: PetName + PetName { id: string, code: integer }
        refBesideType + object: Tag "A short text." | twin: PetName "A short text." + PetName { label: string }
        refBesideType + enum: enum Size "A short text." | twin: enum PetName "A short text." + enum PetName
        refBesideType + map: Tally "A short text." | twin: map<integer> "A short text."
        refBesideType + unionOfModels: Any "A short text." | twin: (Item | Other) "A short text."
        refBesideType + unionOfPrimitives: Flagged "A short text." | twin: (string | boolean) "A short text."
        refBesideType + annotates: PetName + PetName {  } | twin: unknown {"maxLength":5}
        refBesideType + null: Nil | null "A short text." | twin: unknown "A short text."
        refBesideType + refBesideType: PetName + PetName {  } | twin: PetName {"maxLength":7} + PetName {  }"
      `);
    });

    it('reads the first `$ref`, whatever the later ones name', async () => {
      const schemas = kindComponents(openapi);
      const rows: Array<[string, Doc]> = [
        ['two strings', { allOf: [ref('Name'), ref('Text')] }],
        ['two integers', { allOf: [ref('Count'), ref('Whole')] }],
        ['an enum and a string', { allOf: [ref('Kind'), ref('Text')] }],
        ['a string and an enum', { allOf: [ref('Name'), ref('Size')] }],
        ['two enums', { allOf: [ref('Kind'), ref('Size')] }],
        ['a string and an integer', { allOf: [ref('Name'), ref('Whole')] }],
        ['an integer and a string', { allOf: [ref('Count'), ref('Text')] }],
        ['two arrays of a model', { allOf: [ref('Items'), ref('Few')] }],
        ['an array of a model and an array without `items`', { allOf: [ref('Items'), ref('Short')] }],
        ['two arrays without `items`', { allOf: [ref('Typed'), ref('Short')] }],
        ['a map and a string', { allOf: [ref('Dict'), ref('Text')] }],
        ['a union of primitives and a string', { allOf: [ref('Scalar'), ref('Text')] }],
        ['two nullable strings', { allOf: [ref('Maybe'), ref('Perhaps')] }],
        ['a nullable string and a string', { allOf: [ref('Maybe'), ref('Text')] }],
        ['a string and a nullable string', { allOf: [ref('Name'), ref('Perhaps')] }],
        ['one component two times', { allOf: [ref('Name'), ref('Name')] }],
        ['three components', { allOf: [ref('Name'), ref('Text'), ref('Kind')] }],
        ['four components', { allOf: [ref('Name'), ref('Text'), ref('Count'), ref('Whole')] }],
      ];
      const known = await parse(document(openapi, 'field', string, schemas));
      const lines: string[] = [];
      for (const [label, schema] of rows) {
        const spec = await parse(document(openapi, 'field', schema, schemas));
        expect(warnings(), label).toEqual([]);
        expect(names(spec), label).toEqual(names(known));
        lines.push(`${label}: ${nameOf(spec)}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "two strings: string {"maxLength":20,"minLength":2}
        two integers: integer {"minimum":0}
        an enum and a string: enum Kind {"minLength":2}
        a string and an enum: string {"maxLength":20}
        two enums: enum Kind
        a string and an integer: string {"maxLength":20,"minimum":0}
        an integer and a string: integer {"minLength":2}
        two arrays of a model: Item[] {"maxItems":3}
        an array of a model and an array without \`items\`: Item[] {"maxItems":5}
        two arrays without \`items\`: unknown[] {"maxItems":5}
        a map and a string: Dict {"minLength":2}
        a union of primitives and a string: Scalar {"minLength":2}
        two nullable strings: string | null {"maxLength":9}
        a nullable string and a string: string {"minLength":2}
        a string and a nullable string: string {"maxLength":9}
        one component two times: string {"maxLength":20}
        three components: string {"maxLength":20,"minLength":2}
        four components: string {"maxLength":20,"minimum":0,"minLength":2}"
      `);
    });
  });

  // ------------------------------------------------------- other spellings

  describe('the other spellings of the two members', () => {
    const schemas = { ...base, Text: { type: 'string', minLength: 2 }, Count: { type: 'integer' } };
    const expected = 'string {"maxLength":20,"minLength":2}';

    it('reads a `$ref` under a bare `allOf`, a `$ref` beside its keywords and an alias as the `$ref`', async () => {
      const more = { ...schemas, TextAlias: ref('Text'), Wrapped: { allOf: [ref('Text')] } };
      const rows: Array<[string, Doc]> = [
        ['each `$ref` in a bare `allOf`', { allOf: [{ allOf: [ref('Name')] }, { allOf: [ref('Text')] }] }],
        ['the second `$ref` in a bare `allOf`', { allOf: [ref('Name'), { allOf: [ref('Text')] }] }],
        ['an alias of the second component', { allOf: [ref('Name'), ref('TextAlias')] }],
        ['a component that is an `allOf` of the second', { allOf: [ref('Name'), ref('Wrapped')] }],
        ['the members beside a `type`', { type: 'string', allOf: [ref('Name'), ref('Text')] }],
        ['the members beside a `required` list', { allOf: [ref('Name'), ref('Text')], required: ['x'] }],
      ];
      for (const [label, schema] of rows) {
        const spec = await parse(document(openapi, 'field', schema, more));
        expect(nameOf(spec), label).toBe(expected);
        expect(names(spec), label).toEqual(['Pet']);
        expect(warnings(), label).toEqual([]);
      }
    });

    it('gives the field the text and the limits that stand beside the `allOf`, beside a `$ref` and on the second component', async () => {
      const more = { ...schemas, Noted: { type: 'string', description: 'From the component.', minLength: 2 } };
      const rows: Array<[string, Doc, Doc]> = [
        [
          'a `description` member',
          { allOf: [ref('Name'), ref('Text'), { description: 'A member.' }] },
          { allOf: [ref('Name'), schemas.Text, { description: 'A member.' }] },
        ],
        [
          'a `description` beside the `allOf`',
          { description: 'Outer.', allOf: [ref('Name'), ref('Text')] },
          { description: 'Outer.', allOf: [ref('Name'), schemas.Text] },
        ],
        [
          'the text of the second component',
          { allOf: [ref('Name'), ref('Noted')] },
          { allOf: [ref('Name'), more.Noted] },
        ],
        [
          'the text of the second component, and one beside the `allOf`',
          { description: 'Outer.', allOf: [ref('Name'), ref('Noted')] },
          { description: 'Outer.', allOf: [ref('Name'), more.Noted] },
        ],
      ];
      const lines: string[] = [];
      for (const [label, two, twin] of rows) {
        const spec = await expectOneIr(
          document(openapi, 'field', two, more),
          document(openapi, 'field', twin, more),
          label,
        );
        lines.push(`${label}: ${nameOf(spec)}`);
      }
      // Beside a `$ref`, OAS 3.1 reads a limit and a text. Each version is the document's own twin.
      const beside = { allOf: [ref('Name'), { ...ref('Text'), description: 'Beside the `$ref`.', maxLength: 3 }] };
      lines.push(
        `keywords beside the second \`$ref\`: ${nameOf(await parse(document(openapi, 'field', beside, more)))}`,
      );
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a \`description\` member: string {"maxLength":20,"minLength":2} "A member."
        a \`description\` beside the \`allOf\`: string {"maxLength":20,"minLength":2} "Outer."
        the text of the second component: string {"maxLength":20,"minLength":2} "From the component."
        the text of the second component, and one beside the \`allOf\`: string {"maxLength":20,"minLength":2} "Outer."
        keywords beside the second \`$ref\`: string {"maxLength":3,"minLength":2} "Beside the \`$ref\`.""
      `);
    });

    it('reads a union of one `$ref` as that `$ref` (#717), beside a `$ref`, a second union and a member written inline', async () => {
      const rows: Array<[string, Doc, Doc]> = [
        [
          'a union of one beside a `$ref`',
          { allOf: [one('Name'), ref('Text')] },
          { allOf: [ref('Name'), ref('Text')] },
        ],
        [
          'a `$ref` beside a union of one',
          { allOf: [ref('Name'), one('Text', 'anyOf')] },
          { allOf: [ref('Name'), ref('Text')] },
        ],
        ['two unions of one', { allOf: [one('Name'), one('Text', 'anyOf')] }, { allOf: [ref('Name'), ref('Text')] }],
        [
          'a `oneOf` of one beside an `anyOf` of one',
          { ...one('Name'), ...one('Text', 'anyOf') },
          { allOf: [ref('Name'), ref('Text')] },
        ],
        ['a union of one beside an inline string', { allOf: [one('Name'), string] }, { allOf: [ref('Name'), string] }],
        ['an inline string beside a union of one', { allOf: [string, one('Name')] }, { allOf: [string, ref('Name')] }],
        [
          'a union of one beside an inline integer',
          { allOf: [one('Name'), { type: 'integer' }] },
          { allOf: [ref('Name'), { type: 'integer' }] },
        ],
        [
          'a union of one that writes a text',
          { allOf: [{ ...one('Name'), description: 'On the union.' }, ref('Text')] },
          { allOf: [{ description: 'On the union.' }, ref('Name'), ref('Text')] },
        ],
      ];
      const lines: string[] = [];
      for (const [label, union, plain] of rows) {
        for (const site of ['field', 'component'] as const) {
          const spec = await expectOneIr(
            document(openapi, site, union, schemas),
            document(openapi, site, plain, schemas),
            `${label}, ${site}`,
          );
          expect(names(spec), `${label}, ${site}`).toEqual(['Pet']);
          if (site === 'field') lines.push(`${label}: ${nameOf(spec)}`);
        }
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a union of one beside a \`$ref\`: string {"maxLength":20,"minLength":2}
        a \`$ref\` beside a union of one: string {"maxLength":20,"minLength":2}
        two unions of one: string {"maxLength":20,"minLength":2}
        a \`oneOf\` of one beside an \`anyOf\` of one: string {"maxLength":20,"minLength":2}
        a union of one beside an inline string: string {"maxLength":20}
        an inline string beside a union of one: string {"maxLength":20}
        a union of one beside an inline integer: string {"maxLength":20}
        a union of one that writes a text: string {"maxLength":20,"minLength":2} "On the union.""
      `);
    });

    it('reads the limits of the second component where a union is written beside a union or beside the `allOf`', async () => {
      // The schema of the second component stands in the folded `allOf` only, so the limit reader reads the
      // fold for these spellings (`conjoinedSchema`). Each spelling is one IR with the two `$ref` members, at
      // a field and as a component. The first `$ref` names a string component, and then an enum, whose
      // reference carries no limit of a component chain.
      const more = { ...schemas, Kind: { type: 'string', enum: ['cat', 'dog'] } };
      const lines: string[] = [];
      for (const first of ['Name', 'Kind']) {
        const rows: Array<[string, Doc, Doc]> = [
          [
            'a `oneOf` of one beside an `anyOf` of one',
            { ...one(first), ...one('Text', 'anyOf') },
            { allOf: [ref(first), ref('Text')] },
          ],
          [
            'an `anyOf` of one beside the `allOf`',
            { allOf: [ref(first)], ...one('Text', 'anyOf') },
            { allOf: [ref(first), ref('Text')] },
          ],
          [
            'the two unions beside an `allOf` that only annotates',
            { allOf: [{ deprecated: true }], ...one(first), ...one('Text', 'anyOf') },
            { allOf: [{ deprecated: true }, ref(first), ref('Text')] },
          ],
        ];
        for (const [label, union, plain] of rows) {
          for (const site of ['field', 'component'] as const) {
            const spec = await expectOneIr(
              document(openapi, site, union, more),
              document(openapi, site, plain, more),
              `${first}: ${label}, ${site}`,
            );
            lines.push(`${first}: ${label}, ${site}: ${nameOf(spec)}`);
          }
        }
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "Name: a \`oneOf\` of one beside an \`anyOf\` of one, field: string {"maxLength":20,"minLength":2}
        Name: a \`oneOf\` of one beside an \`anyOf\` of one, component: string {"maxLength":20,"minLength":2}
        Name: an \`anyOf\` of one beside the \`allOf\`, field: string {"maxLength":20,"minLength":2}
        Name: an \`anyOf\` of one beside the \`allOf\`, component: string {"maxLength":20,"minLength":2}
        Name: the two unions beside an \`allOf\` that only annotates, field: string {"maxLength":20,"minLength":2}
        Name: the two unions beside an \`allOf\` that only annotates, component: string {"maxLength":20,"minLength":2}
        Kind: a \`oneOf\` of one beside an \`anyOf\` of one, field: enum Kind {"minLength":2}
        Kind: a \`oneOf\` of one beside an \`anyOf\` of one, component: enum Kind {"minLength":2}
        Kind: an \`anyOf\` of one beside the \`allOf\`, field: enum Kind {"minLength":2}
        Kind: an \`anyOf\` of one beside the \`allOf\`, component: enum Kind {"minLength":2}
        Kind: the two unions beside an \`allOf\` that only annotates, field: enum Kind {"minLength":2}
        Kind: the two unions beside an \`allOf\` that only annotates, component: enum Kind {"minLength":2}"
      `);
    });

    it('reads a component that two `$ref`s name in the place of each `$ref`, in the order of the document', async () => {
      // The readers do not keep a keyword from the same member. A `$ref` to a primitive component keeps the
      // `pattern` of the last member, a `$ref` to an enum keeps the `pattern` of the first, and a field takes
      // its text from the first. So each row is one IR with the same members written out in full, in the order
      // of the document. (Greptile, review of #915: a schema stood one time only, at the place where a round
      // of the step first put it. `[Name, Z, Wrapped]` was read as `[Name, Z, A]` and kept the `pattern` of
      // `A`, where `[Name, Z, A, Z]` written inline keeps the `pattern` of `Z`.)
      const A = { type: 'string', pattern: '^a', minLength: 1, description: 'The text of A.' };
      const Z = { type: 'string', pattern: 'z$', maxLength: 9, description: 'The text of Z.' };
      const more = {
        ...base,
        A,
        Z,
        Wrapped: { allOf: [ref('A'), ref('Z')] },
        Twice: { allOf: [ref('Wrapped'), ref('Wrapped')] },
        Deep: { allOf: [ref('Twice'), ref('Twice')] },
        Kind: { type: 'string', enum: ['cat', 'dog'] },
      };
      const rows: Array<[string, Doc[], Doc[]]> = [
        ['A, Z', [ref('A'), ref('Z')], [A, Z]],
        ['Z, A', [ref('Z'), ref('A')], [Z, A]],
        ['Wrapped, A', [ref('Wrapped'), ref('A')], [A, Z, A]],
        ['A, Wrapped', [ref('A'), ref('Wrapped')], [A, A, Z]],
        ['Wrapped, Z', [ref('Wrapped'), ref('Z')], [A, Z, Z]],
        ['Z, Wrapped', [ref('Z'), ref('Wrapped')], [Z, A, Z]],
        ['Twice, A', [ref('Twice'), ref('A')], [A, Z, A, Z, A]],
        ['Z, Twice', [ref('Z'), ref('Twice')], [Z, A, Z, A, Z]],
        ['Z, Deep, A', [ref('Z'), ref('Deep'), ref('A')], [Z, A, Z, A, Z, A, Z, A, Z, A]],
        ['A, Z, A, Z, A', [ref('A'), ref('Z'), ref('A'), ref('Z'), ref('A')], [A, Z, A, Z, A]],
        ['a wrapper written inline, A', [{ allOf: [ref('A'), ref('Z')] }, ref('A')], [A, Z, A]],
        ['a union of one `$ref` to the wrapper, A', [one('Wrapped'), ref('A')], [A, Z, A]],
      ];
      const lines: string[] = [];
      for (const first of ['Name', 'Kind']) {
        for (const [label, later, written] of rows) {
          for (const site of ['field', 'component'] as const) {
            const spec = await expectOneIr(
              document(openapi, site, { allOf: [ref(first), ...later] }, more),
              document(openapi, site, { allOf: [ref(first), ...written.map((member) => ({ ...member }))] }, more),
              `${first}, ${label}, ${site}`,
            );
            if (site === 'field') lines.push(`${first}, ${label}: ${nameOf(spec)}`);
          }
        }
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "Name, A, Z: string {"maxLength":9,"pattern":"z$","minLength":1} "The text of A."
        Name, Z, A: string {"maxLength":9,"minLength":1,"pattern":"^a"} "The text of Z."
        Name, Wrapped, A: string {"maxLength":9,"minLength":1,"pattern":"^a"} "The text of A."
        Name, A, Wrapped: string {"maxLength":9,"pattern":"z$","minLength":1} "The text of A."
        Name, Wrapped, Z: string {"maxLength":9,"pattern":"z$","minLength":1} "The text of A."
        Name, Z, Wrapped: string {"maxLength":9,"pattern":"z$","minLength":1} "The text of Z."
        Name, Twice, A: string {"maxLength":9,"minLength":1,"pattern":"^a"} "The text of A."
        Name, Z, Twice: string {"maxLength":9,"pattern":"z$","minLength":1} "The text of Z."
        Name, Z, Deep, A: string {"maxLength":9,"minLength":1,"pattern":"^a"} "The text of Z."
        Name, A, Z, A, Z, A: string {"maxLength":9,"minLength":1,"pattern":"^a"} "The text of A."
        Name, a wrapper written inline, A: string {"maxLength":9,"minLength":1,"pattern":"^a"} "The text of A."
        Name, a union of one \`$ref\` to the wrapper, A: string {"maxLength":9,"minLength":1,"pattern":"^a"} "The text of A."
        Kind, A, Z: enum Kind {"minLength":1,"pattern":"^a","maxLength":9}
        Kind, Z, A: enum Kind {"maxLength":9,"pattern":"z$","minLength":1}
        Kind, Wrapped, A: enum Kind {"minLength":1,"pattern":"^a","maxLength":9}
        Kind, A, Wrapped: enum Kind {"minLength":1,"pattern":"^a","maxLength":9}
        Kind, Wrapped, Z: enum Kind {"minLength":1,"pattern":"^a","maxLength":9}
        Kind, Z, Wrapped: enum Kind {"maxLength":9,"pattern":"z$","minLength":1}
        Kind, Twice, A: enum Kind {"minLength":1,"pattern":"^a","maxLength":9}
        Kind, Z, Twice: enum Kind {"maxLength":9,"pattern":"z$","minLength":1}
        Kind, Z, Deep, A: enum Kind {"maxLength":9,"pattern":"z$","minLength":1}
        Kind, A, Z, A, Z, A: enum Kind {"minLength":1,"pattern":"^a","maxLength":9}
        Kind, a wrapper written inline, A: enum Kind {"minLength":1,"pattern":"^a","maxLength":9}
        Kind, a union of one \`$ref\` to the wrapper, A: enum Kind {"minLength":1,"pattern":"^a","maxLength":9}"
      `);
    });

    it('leaves the one union of one `$ref` that types an `allOf` the union that it was', async () => {
      // Alone, or beside members that only annotate, the member is the schema (#445, #555): no merge.
      const rows: Array<[string, Doc]> = [
        ['alone', { allOf: [one('Name')] }],
        ['beside a `description`', { allOf: [one('Name'), { description: 'A text.' }] }],
        ['beside a limit', { allOf: [one('Name'), { minLength: 2 }] }],
      ];
      const lines: string[] = [];
      for (const [label, schema] of rows) lines.push(`${label}: ${nameOf(await parse(pet(schema)))}`);
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "alone: (string)
        beside a \`description\`: (string) "A text."
        beside a limit: (string) {"minLength":2}"
      `);
    });
  });

  // ------------------------------------------------------------ left as is

  describe('what is left as it was', () => {
    const schemas: Doc = {
      ...base,
      Text: { type: 'string', minLength: 2 },
      Count: { type: 'integer' },
      Limits: { maxLength: 5 },
      Owner: { type: 'object', properties: { name: string } },
      Tag: { type: 'object', properties: { label: string } },
      Item: { type: 'object', properties: { id: string } },
      Other: { type: 'object', properties: { code: { type: 'integer' } } },
      Either: { oneOf: [ref('Item'), ref('Other')] },
      Empty: { type: 'object' },
    };
    const reading = async (schema: unknown, site: Site = 'field', more: Doc = {}) => {
      const known = await parse(document(openapi, site, string, { ...schemas, ...more }));
      warn.mockClear();
      const spec = await parse(document(openapi, site, schema, { ...schemas, ...more }));
      return `${at(spec, site)}${added(spec, known)}${warnings().length > 0 ? ` !! ${warnings().length} warning(s)` : ''}`;
    };

    it('keeps a merge that reads a property: two objects, an object beside a string, a union of models beside a string', async () => {
      // Follow-up: an object component, or a union of models, beside a `$ref` to a component that is no
      // object is a copy of the fields under a new name, where the second member written inline gives the
      // reference (the twin line of each row).
      const rows: Array<[string, Doc, Doc | undefined]> = [
        ['two objects', { allOf: [ref('Owner'), ref('Tag')] }, undefined],
        ['an object and a string', { allOf: [ref('Owner'), ref('Text')] }, { allOf: [ref('Owner'), schemas['Text']] }],
        ['a string and an object', { allOf: [ref('Name'), ref('Owner')] }, undefined],
        [
          'a union of models and a string',
          { allOf: [ref('Either'), ref('Text')] },
          { allOf: [ref('Either'), schemas['Text']] },
        ],
        ['two strings and an object', { allOf: [ref('Name'), ref('Text'), ref('Owner')] }, undefined],
        [
          'two strings and an inline object',
          { allOf: [ref('Name'), ref('Text'), { type: 'object', properties: { x: string } }] },
          undefined,
        ],
        [
          'two strings beside `properties`',
          { allOf: [ref('Name'), ref('Text')], properties: { x: string } },
          undefined,
        ],
      ];
      const lines: string[] = [];
      for (const [label, schema, twin] of rows) {
        lines.push(`${label}: ${await reading(schema)}`);
        if (twin) lines.push(`  the second member inline: ${await reading(twin)}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "two objects: PetName + PetName { name: string, label: string } bases [Owner, Tag]
        an object and a string: PetName + PetName { name: string } bases [Owner]
          the second member inline: Owner {"minLength":2}
        a string and an object: PetName + PetName { name: string } bases [Owner]
        a union of models and a string: PetName + PetName { id: string, code: integer } bases [Either]
          the second member inline: Either {"minLength":2}
        two strings and an object: PetName + PetName { name: string } bases [Owner]
        two strings and an inline object: PetName + PetName { x: string }
        two strings beside \`properties\`: PetName + PetName { x: string }"
      `);
    });

    it('keeps a model with no fields where the inline member gives one too, or gives no type', async () => {
      // Follow-ups. Two members written inline are read as neither (#555). Two `$ref`s to components that
      // only annotate are a model with no fields (#715), and the twin is `unknown`. A nullable wrapper
      // around a `$ref`, and a union of two `$ref`s, bring no property and are a model with no fields beside
      // an inline member too. An inline object with no property is a model with no fields.
      const nullVariant = openapi === '3.1.0' ? { type: 'null' } : { enum: [null] };
      const rows: Array<[string, Doc]> = [
        ['two members written inline', { allOf: [{ type: 'string', maxLength: 20 }, string] }],
        ['two `$ref`s to annotating components', { allOf: [ref('Described'), ref('Limits')] }],
        ['  the second member inline', { allOf: [ref('Described'), { maxLength: 5 }] }],
        [
          'a nullable wrapper around a `$ref`, beside a `$ref`',
          { allOf: [{ oneOf: [ref('Name'), nullVariant] }, ref('Count')] },
        ],
        ['  the second member inline', { allOf: [{ oneOf: [ref('Name'), nullVariant] }, { type: 'integer' }] }],
        ['a union of two `$ref`s beside a `$ref`', { allOf: [{ oneOf: [ref('Name'), ref('Count')] }, ref('Text')] }],
        ['  the second member inline', { allOf: [{ oneOf: [ref('Name'), ref('Count')] }, schemas['Text'] as Doc] }],
        ['a string and an object with no property', { allOf: [ref('Name'), ref('Empty')] }],
        ['  the second member inline', { allOf: [ref('Name'), { type: 'object' }] }],
        [
          'two strings and an inline object with no property',
          { allOf: [ref('Name'), ref('Text'), { type: 'object' }] },
        ],
      ];
      const lines: string[] = [];
      for (const [label, schema] of rows) lines.push(`${label}: ${await reading(schema)}`);
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "two members written inline: unknown {"maxLength":20} !! 1 warning(s)
        two \`$ref\`s to annotating components: PetName + PetName {  }
          the second member inline: unknown {"maxLength":5}
        a nullable wrapper around a \`$ref\`, beside a \`$ref\`: PetName + PetName {  }
          the second member inline: PetName + PetName {  }
        a union of two \`$ref\`s beside a \`$ref\`: PetName + PetName {  }
          the second member inline: PetName {"minLength":2} + PetName {  }
        a string and an object with no property: PetName + PetName {  } bases [Empty]
          the second member inline: PetName + PetName {  }
        two strings and an inline object with no property: PetName + PetName {  }"
      `);
    });

    it('reads an `allOf` beside a union that types the schema from the folded members, and not from the `allOf` as written', async () => {
      // `{ allOf: [Name, Text], oneOf: [Name, Count] }` is an `allOf` of three members: the union is one of
      // them (`foldSiblingUnions`). A union of two `$ref`s is a member that the step does not read, so the
      // schema stays the model with no fields that it was. The `allOf` as written holds two `$ref`s only: the
      // step does not run on it, and the field carries no limit of `Text`.
      const schema = { allOf: [ref('Name'), ref('Text')], oneOf: [ref('Name'), ref('Count')] };
      const lines = [`a field: ${await reading(schema)}`, `a component: ${await reading(schema, 'component')}`];
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a field: PetName + PetName {  }
        a component: Label + Label {  }"
      `);
      // A union of bare limits beside the `allOf` types nothing and is no member: the step runs.
      const limited = { allOf: [ref('Name'), ref('Text')], anyOf: [{ maxLength: 3 }, { pattern: '^a' }] };
      expect(await reading(limited)).toBe('string {"maxLength":20,"minLength":2}');
    });

    it('keeps the model of a component that writes a map beside its `allOf`, and the model that the component reader builds for the twin', async () => {
      // Follow-up: a component that is an `allOf` of a `$ref` to a map, a union of primitives or an object
      // with no property, and a member that is no object, is a model with no fields. The component reader
      // builds that model for the member written inline too, so the `$ref` spelling is that reading. The
      // model of the map row takes the catch-all field of the map that it is read as, and so `Dict` is its
      // base (#918).
      const more = {
        Dict: { type: 'object', additionalProperties: string },
        Scalar: { oneOf: [string, { type: 'integer' }] },
      };
      const rows: Array<[string, Doc]> = [
        [
          'a typed map beside the `allOf`',
          { allOf: [ref('Name'), ref('Text')], additionalProperties: { type: 'integer' } },
        ],
        [
          '`additionalProperties: true` beside the `allOf`',
          { allOf: [ref('Name'), ref('Text')], additionalProperties: true },
        ],
        ['a map component and a string', { allOf: [ref('Dict'), ref('Text')] }],
        ['  the second member inline', { allOf: [ref('Dict'), schemas['Text'] as Doc] }],
        ['a union of primitives and a string', { allOf: [ref('Scalar'), ref('Text')] }],
        ['  the second member inline', { allOf: [ref('Scalar'), schemas['Text'] as Doc] }],
        ['an object with no property and a string', { allOf: [ref('Empty'), ref('Text')] }],
        ['  the second member inline', { allOf: [ref('Empty'), schemas['Text'] as Doc] }],
      ];
      const lines: string[] = [];
      for (const [label, schema] of rows) {
        lines.push(
          `${label}: a component: ${await reading(schema, 'component', more)}; a field: ${await reading(schema, 'field', more)}`,
        );
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a typed map beside the \`allOf\`: a component: Label + Label { additionalProperties: map<integer> }; a field: PetName + PetName { additionalProperties: map<integer> }
        \`additionalProperties: true\` beside the \`allOf\`: a component: Label + Label {  }; a field: PetName + PetName {  }
        a map component and a string: a component: Label + Label { additionalProperties: map<string> } bases [Dict]; a field: Dict {"minLength":2}
          the second member inline: a component: Label + Label { additionalProperties: map<string> } bases [Dict]; a field: Dict {"minLength":2}
        a union of primitives and a string: a component: Label + Label {  } bases [Scalar]; a field: Scalar {"minLength":2}
          the second member inline: a component: Label + Label {  } bases [Scalar]; a field: Scalar {"minLength":2}
        an object with no property and a string: a component: Label + Label {  } bases [Empty]; a field: Empty {"minLength":2}
          the second member inline: a component: Label + Label {  } bases [Empty]; a field: Empty {"minLength":2}"
      `);
    });
  });

  // ------------------------------------------------------- what is not read

  describe('a `$ref` that the new reading does not follow', () => {
    it('reads the document as before: a `$ref` to nothing, to a boolean, to a schema with a keyword of another kind, and a component that reaches itself', async () => {
      // Each row is the reading of the base. A `$ref` to a boolean says nothing of what an instance is and
      // is read in its place (#731). A document with a `$ref` to nothing, or with `enum: 5` in a component,
      // does not parse. The other rows are the merge that they were: the new step reads no keyword of a
      // schema that the readers cannot read as written, and no schema that reaches itself.
      const text = { type: 'string', minLength: 2 };
      const rows: Array<[string, Doc, Doc]> = [
        ['a `$ref` to nothing, second', { allOf: [ref('Name'), ref('Missing')] }, {}],
        ['a `$ref` to nothing, first', { allOf: [ref('Missing'), ref('Name')] }, {}],
        ['a `$ref` to `true`', { allOf: [ref('Name'), ref('Yes')] }, { Yes: true }],
        ['a `$ref` to `false`', { allOf: [ref('Name'), ref('No')] }, { No: false }],
        ['`enum: 5`, second', { allOf: [ref('Name'), ref('Bad')] }, { Bad: { type: 'string', enum: 5 } }],
        ['`enum: 5`, first', { allOf: [ref('Bad'), ref('Name')] }, { Bad: { type: 'string', enum: 5 } }],
        ['`items: null`, second', { allOf: [ref('Name'), ref('Bad')] }, { Bad: { type: 'array', items: null } }],
        ['`items: null`, first', { allOf: [ref('Bad'), ref('Name')] }, { Bad: { type: 'array', items: null } }],
        [
          'a component that names itself',
          { allOf: [ref('Name'), ref('Self')] },
          { Text: text, Self: { allOf: [ref('Self'), ref('Text')] } },
        ],
        [
          'two components that name each other',
          { allOf: [ref('Name'), ref('RingA')] },
          { Text: text, RingA: { allOf: [ref('RingB'), ref('Name')] }, RingB: { allOf: [ref('RingA'), ref('Text')] } },
        ],
        ['a `$ref` that is a number', { allOf: [ref('Name'), { $ref: 5 }] }, {}],
      ];
      const lines: string[] = [];
      for (const [label, schema, more] of rows) {
        const known = await parse(pet(string, more)).catch(() => undefined);
        warn.mockClear();
        const spec = await parse(pet(schema, more)).catch((error: Error) => error);
        if (spec instanceof Error) lines.push(`${label}: THROWS ${spec.name}`);
        else {
          const count = warnings().length;
          lines.push(
            `${label}: ${nameOf(spec)}${known ? added(spec, known) : ''}${count > 0 ? ` !! ${count} warning(s)` : ''}`,
          );
        }
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "a \`$ref\` to nothing, second: THROWS SpecParseError
        a \`$ref\` to nothing, first: THROWS SpecParseError
        a \`$ref\` to \`true\`: string {"maxLength":20}
        a \`$ref\` to \`false\`: string {"maxLength":20}
        \`enum: 5\`, second: THROWS TypeError
        \`enum: 5\`, first: THROWS TypeError
        \`items: null\`, second: PetName + PetName {  } !! 1 warning(s)
        \`items: null\`, first: PetName + PetName {  } !! 1 warning(s)
        a component that names itself: PetName + PetName {  } bases [Self]
        two components that name each other: PetName + PetName {  } bases [RingA]
        a \`$ref\` that is a number: PetName + PetName {  }"
      `);
    });

    it('leaves the members as written where a `$ref` names a schema that it does not read', () => {
      const text: SchemaObject = { type: 'string', minLength: 2 };
      const rows: Array<[string, Record<string, unknown>, string]> = [
        ['no schema', {}, 'Missing'],
        ['`null`', { Odd: null }, 'Odd'],
        ['`enum: 5`', { Odd: { type: 'string', enum: 5 } }, 'Odd'],
        ['`items: null`', { Odd: { type: 'array', items: null } }, 'Odd'],
        ['`allOf` that is no list', { Odd: { type: 'string', allOf: 'no list' } }, 'Odd'],
        ['a schema that names itself', { Odd: { allOf: [{ $ref: '#/components/schemas/Odd' }, text] } }, 'Odd'],
      ];
      for (const [label, more, named] of rows) {
        const schemas = { Name: { type: 'string', maxLength: 20 }, ...more } as Record<string, SchemaObject>;
        const name: SchemaObject = { $ref: '#/components/schemas/Name' };
        const odd: SchemaObject = { $ref: `#/components/schemas/${named}` };
        for (const members of [
          [name, odd],
          [odd, name],
          [name, { oneOf: [odd] }],
        ] as SchemaObject[][]) {
          const read = splicedAllOfMembers(members, schemas, { allOf: members });
          expect(read.members, `${label}: ${JSON.stringify(members)}`).toBe(members);
          expect(read.spliced, `${label}: ${JSON.stringify(members)}`).toBe(false);
        }
      }
    });

    it('reads a pointer into a component as the schema that it names', async () => {
      const more = { Owner: { type: 'object', properties: { nick: { type: 'string', minLength: 2 } } } };
      const pointer = { $ref: '#/components/schemas/Owner/properties/nick' };
      const spec = await expectOneIr(
        pet({ allOf: [ref('Name'), pointer] }, more),
        pet({ allOf: [ref('Name'), { type: 'string', minLength: 2 }] }, more),
      );
      expect(nameOf(spec)).toBe('string {"maxLength":20,"minLength":2}');
    });
  });

  // ------------------------------------------------------------ the readers

  describe('the one reading of the members', () => {
    const schemas: Record<string, SchemaObject> = {
      Name: { type: 'string', maxLength: 20 },
      Text: { type: 'string', minLength: 2 },
      Owner: { type: 'object', properties: { name: { type: 'string' } } },
    };
    const name: SchemaObject = { $ref: '#/components/schemas/Name' };
    const text: SchemaObject = { $ref: '#/components/schemas/Text' };
    const owner: SchemaObject = { $ref: '#/components/schemas/Owner' };

    it('is `reference` and names the first `$ref`, where it was `merged`', () => {
      const schema: SchemaObject = { allOf: [name, text] };
      expect(readInlineAllOf(schema.allOf!, schema, schemas)).toBe('reference');
      expect(readAllOfReference(schema, schemas)).toEqual({ reading: 'reference', reference: name });
      // The first `$ref` stands as written, and the second is the document's own schema.
      const { members, spliced } = splicedAllOfMembers(schema.allOf!, schemas, schema);
      expect(spliced).toBe(true);
      expect(members[0]).toBe(name);
      expect(members[1]).toBe(schemas['Text']);
    });

    it('gives the same members when it reads its own result', () => {
      const schema: SchemaObject = { allOf: [name, { oneOf: [text] }, { description: 'A text.' }] };
      const first = splicedAllOfMembers(schema.allOf!, schemas, schema);
      const again = splicedAllOfMembers(first.members, schemas, { ...schema, allOf: [...first.members] });
      expect(again.members).toEqual(first.members);
      expect(first.members).toEqual([name, schemas['Text'], { description: 'A text.' }]);
    });

    it('leaves the members of a merge that reads a property as written', () => {
      for (const members of [
        [owner, text],
        [name, owner],
        [name, text, { type: 'object', properties: { x: { type: 'string' } } }],
      ] as SchemaObject[][]) {
        const schema: SchemaObject = { allOf: members };
        const read = splicedAllOfMembers(members, schemas, schema);
        expect(read.members, JSON.stringify(members)).toBe(members);
        expect(read.spliced, JSON.stringify(members)).toBe(false);
        expect(readInlineAllOf(members, schema, schemas), JSON.stringify(members)).toBe('merged');
      }
    });
  });
});
