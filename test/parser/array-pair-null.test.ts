import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { contractChanges, textOnlyExit } from '../differ/without-text.js';
import { diffCommand } from '../../src/cli/diff.js';
import { clearSchemaNameTransform, extractSchemas, type SchemaObject } from '../../src/parser/schemas.js';
import { combineDeclarations } from '../../src/parser/inline-models.js';
import { collectObjectProperties } from '../../src/parser/pagination.js';
import type { ApiSpec, Field, Model, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #770: two `allOf` members that declare one property are conjoined
 * (#653), and the conjunction admits `null` exactly when both declarations
 * do, as JSON Schema applies both: for two objects since #653's review,
 * for two maps since #756. Two arrays admitted it when either declaration
 * did, so a nullable array redeclared as a plain one stayed nullable where
 * the same pair of maps beside it did not. Two arrays now ask what two
 * objects and two maps ask (`schemaAdmitsNull` of each declaration).
 */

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
const warnings = (): string[] => warn.mock.calls.map(([m]) => String(m));

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-770-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

type Doc = Record<string, unknown>;
const ref = (name: string, beside: Doc = {}) => ({ $ref: `#/components/schemas/${name}`, ...beside });
const string = { type: 'string' };
const nul = { type: 'null' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const all = (...members: unknown[]) => ({ allOf: members });
const object = (properties: Doc, beside: Doc = {}) => ({ type: 'object', properties, ...beside });

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];

/** The issue's `Tag { label? }`, and a `TagOutput` that composes it and requires `label`. */
const Tag = object({ label: string });
const TagOutput = all(ref('Tag'), { required: ['label'] });
const tags = { Tag, TagOutput };

const get = (route: string, operationId: string, schema: unknown, more: Doc = {}) => ({
  [route]: { get: { operationId, ...more, responses: { '200': { description: 'OK', ...json(schema) } } } },
});
const document = (openapi: Version, paths: Doc, schemas: Doc, more: Doc = {}) => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths,
  components: { schemas },
  ...more,
});

const array = (items: unknown = ref('Tag'), beside: Doc = {}) => ({ type: 'array', items, ...beside });
const map = (values: unknown = ref('Tag'), beside: Doc = {}) => ({
  type: 'object',
  additionalProperties: values,
  ...beside,
});

/** How a declaration is spelled: plainly, or with the `null` it admits written one way or another. */
type Spelling = (schema: Doc) => unknown;
const typeless: Spelling = ({ type: _type, ...rest }) => rest;
const typeList: Spelling = (schema) => ({ ...schema, type: [schema.type, 'null'] });
const flagged: Spelling = (schema) => ({ ...schema, nullable: true });
/**
 * Every spelling of a declaration that admits `null`, and of one that
 * admits none, in each version's own words: OAS 3.0 has no `null` type, so
 * it writes `nullable: true` beside the `type` or beside a union, or a
 * variant that is the one value (`{ enum: [null] }`).
 */
const ADMITS: Record<Version, Record<string, Spelling>> = {
  '3.1.0': {
    'a type list': typeList,
    'a type list, `null` first': (schema) => ({ ...schema, type: ['null', schema.type] }),
    '`anyOf` with `null`': (schema) => ({ anyOf: [schema, nul] }),
    '`oneOf` with `null`': (schema) => ({ oneOf: [schema, nul] }),
    '`oneOf` with `{ const: null }`': (schema) => ({ oneOf: [schema, { const: null }] }),
    '`oneOf` with `{ enum: [null] }`': (schema) => ({ oneOf: [schema, { enum: [null] }] }),
    'a described `anyOf` with `null`': (schema) => ({ description: 'Or none.', anyOf: [schema, nul] }),
    'a wrapper around a wrapper': (schema) => ({ anyOf: [{ oneOf: [schema, nul] }, nul] }),
    'an `allOf` of the type list': (schema) => all(typeList(schema)),
    'an annotated `allOf` of the type list': (schema) => all(typeList(schema), { description: 'Or none.' }),
    'an `allOf` of the `oneOf`': (schema) => all({ oneOf: [schema, nul] }),
    'a `oneOf` of the `allOf`': (schema) => ({ oneOf: [all(schema), nul] }),
    // The spelling of #282: the array's own keywords beside the union that repeats them.
    '`items` beside a `oneOf` with `null`': (schema) => ({
      ...(typeless(schema) as Doc),
      oneOf: [typeless(schema), nul],
    }),
  },
  '3.0.3': {
    '`nullable: true`': flagged,
    '`oneOf` of one, `nullable: true`': (schema) => ({ oneOf: [schema], nullable: true }),
    '`anyOf` of one, `nullable: true`': (schema) => ({ anyOf: [schema], nullable: true }),
    '`oneOf` with `{ enum: [null] }`': (schema) => ({ oneOf: [schema, { enum: [null] }] }),
    'an `allOf` of `nullable: true`': (schema) => all(flagged(schema)),
    'a `oneOf` of the `allOf`, `nullable: true`': (schema) => ({ oneOf: [all(schema)], nullable: true }),
    '`items` beside a `oneOf` of one, `nullable: true`': (schema) => ({
      ...(typeless(schema) as Doc),
      oneOf: [typeless(schema)],
      nullable: true,
    }),
  },
};
const REJECTS: Record<Version, Record<string, Spelling>> = {
  '3.1.0': {
    plain: (schema) => schema,
    'no `type`': typeless,
    'an `allOf` of one': (schema) => all(schema),
    'a `null` a `not` vetoes': (schema) => all(typeList(schema), { not: nul }),
  },
  '3.0.3': {
    plain: (schema) => schema,
    'no `type`': typeless,
    '`nullable: false`': (schema) => ({ ...schema, nullable: false }),
    'an `allOf` of one': (schema) => all(schema),
    '`nullable: true` and no `type`': (schema) => ({ ...(typeless(schema) as Doc), nullable: true }),
  },
};
/** The one nullable spelling each version is probed with where the spelling is not the point. */
const nullable = (openapi: Version): Spelling => (openapi === '3.0.3' ? flagged : typeList);

/** How `PetOutput` redeclares the `tags` it inherits from `Pet`: the override member after the base, as the issue writes it, or another way. */
type Narrowing = (base: string, value: unknown) => unknown;
const narrowedAfter: Narrowing = (base, value) => all(ref(base), { properties: { tags: value } });
const narrowedBefore: Narrowing = (base, value) => all({ properties: { tags: value } }, ref(base));
const narrowedTyped: Narrowing = (base, value) => all(ref(base), object({ tags: value }));
const narrowedBeside: Narrowing = (base, value) => ({ ...all(ref(base)), properties: { tags: value } });

/** `Pet.tags` declared `first`, and `PetOutput`, which composes `Pet`, redeclaring it `second` (and then each of `more`). */
const redeclared = (
  openapi: Version,
  first: unknown,
  second: unknown,
  { narrowing = narrowedAfter, schemas = tags as Doc, more = [] as unknown[] } = {},
) =>
  document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
    ...schemas,
    Pet: object({ name: string, tags: first }),
    PetOutput:
      more.length === 0
        ? narrowing('Pet', second)
        : all(ref('Pet'), { properties: { tags: second } }, ...more.map((value) => ({ properties: { tags: value } }))),
  });
/** The same API with `PetOutput` declaring its properties itself, beside the `Pet` it no longer composes, whose own `tags` is `pet`. */
const direct = (openapi: Version, pet: unknown, value: unknown, schemas: Doc = tags) =>
  document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
    ...schemas,
    Pet: object({ name: string, tags: pet }),
    PetOutput: object({ name: string, tags: value }),
  });

/** A type as the issue's script prints it: `Tag[]`, `Record<string, Tag>`, with `| null` where nullable. */
const typeOf = (type: TypeRef | undefined): string => {
  if (!type) return 'none';
  switch (type.kind) {
    case 'nullable':
      return `${typeOf(type.inner)} | null`;
    case 'array':
      return type.items.kind === 'nullable' ? `(${typeOf(type.items)})[]` : `${typeOf(type.items)}[]`;
    case 'map':
      return `Record<string, ${typeOf(type.valueType)}>`;
    case 'union':
      return `(${type.variants.map(typeOf).join(' | ')})`;
    case 'primitive':
      return type.type;
    case 'literal':
      return JSON.stringify(type.value);
    default:
      return type.name;
  }
};
const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
const fieldOf = (spec: ApiSpec, model: string, field: string): Field | undefined =>
  modelOf(spec, model)?.fields.find((f) => f.name === field);
/** `PetOutput.tags`, as the issue's script prints its type. */
const tagsOf = (spec: ApiSpec): string => typeOf(fieldOf(spec, 'PetOutput', 'tags')?.type);
const tagsType = async (doc: unknown): Promise<string> => tagsOf(await parse(doc));
/** Every field named `tags` the document's models carry, the bases' own apart (`Pet`, `PetMid`, `Tagged`, `PetMeta`): `Model.tags: type`. */
const everyTags = (spec: ApiSpec): string[] =>
  spec.models
    .filter((m) => !['Pet', 'PetMid', 'Tagged', 'PetMeta'].includes(m.name))
    .flatMap((m) => m.fields.filter((f) => f.name === 'tags').map((f) => `${m.name}.tags: ${typeOf(f.type)}`));
/** The bases a model keeps, and the model each inherited field comes from. */
const lineage = (spec: ApiSpec, name = 'PetOutput'): string => {
  const model = modelOf(spec, name);
  const bases = (model?.bases ?? []).map((base) => typeOf(base)).join(', ');
  const inherited = (model?.fields ?? [])
    .filter((f) => f.inheritedFrom)
    .map((f) => `${f.name} from ${typeOf(f.inheritedFrom)}`)
    .join(', ');
  return `bases [${bases}]${inherited ? `; ${inherited}` : ''}`;
};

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

/** Read `run` with `schemas` as the document's components, as the parser reads a schema while it extracts them. */
const within = <T>(schemas: Doc, run: () => T): T => {
  const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    extractSchemas(schemas as Record<string, SchemaObject>);
    return run();
  } finally {
    clearSchemaNameTransform();
    quiet.mockRestore();
  }
};
const at = (name: string): SchemaObject => ({ $ref: `#/components/schemas/${name}` });
const arrayOf = (items: unknown = at('Tag'), beside: Doc = {}): SchemaObject => array(items, beside) as SchemaObject;

describe('#770 two array declarations of one property admit `null` exactly when both do', () => {
  it('the issue’s documents, and its script’s output', async () => {
    /** The issue's two properties, each spelled one way: a map beside the array, the neighbor #756 fixed. */
    const both = (spelling: Spelling) => ({ labels: spelling(map()), tags: spelling(array()) });
    const repro = (openapi: Version, first: Spelling, second: Spelling) =>
      document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
        Tag,
        Pet: object(both(first)),
        PetOutput: all(ref('Pet'), { properties: both(second) }),
      });
    /** "`direct.json` is the same API with `PetOutput` declaring both properties itself, as plain". */
    const once = (openapi: Version, first: Spelling, own: Spelling = (schema) => schema) =>
      document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
        Tag,
        Pet: object(both(first)),
        PetOutput: object(both(own)),
      });
    const plain: Spelling = (schema) => schema;
    const anyOfNull = ADMITS['3.1.0']['`anyOf` with `null`']!;
    const oneOfNull = ADMITS['3.1.0']['`oneOf` with `null`']!;
    const files: Record<string, unknown> = {
      'repro.json': repro('3.1.0', typeList, plain),
      'direct.json': once('3.1.0', typeList),
      'oas30.json': repro('3.0.3', flagged, plain),
      'anyof.json': repro('3.1.0', anyOfNull, plain),
      'oneof.json': repro('3.1.0', oneOfNull, plain),
      'second.json': repro('3.1.0', plain, typeList),
      'oas30-second.json': repro('3.0.3', plain, flagged),
      // A neighbor: the second declaration writes no `type` (`{ additionalProperties }`, `{ items }`).
      'typeless-second.json': repro('3.1.0', typeList, typeless),
      'both-nullable.json': repro('3.1.0', typeList, typeList),
      'neither.json': repro('3.1.0', plain, plain),
    };
    const lines: string[] = [];
    for (const [name, doc] of Object.entries(files)) {
      const { fields } = modelOf(await parse(doc), 'PetOutput')!;
      lines.push(`${name} ${fields.map(({ name: field, type }) => `${field}: ${typeOf(type)}`).join(', ')}`);
    }
    // `tags` was `Tag[] | null` in every document but `direct.json` and `neither.json`.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "repro.json labels: Record<string, Tag>, tags: Tag[]
      direct.json labels: Record<string, Tag>, tags: Tag[]
      oas30.json labels: Record<string, Tag>, tags: Tag[]
      anyof.json labels: Record<string, Tag>, tags: Tag[]
      oneof.json labels: Record<string, Tag>, tags: Tag[]
      second.json labels: Record<string, Tag>, tags: Tag[]
      oas30-second.json labels: Record<string, Tag>, tags: Tag[]
      typeless-second.json labels: Record<string, Tag> | null, tags: Tag[]
      both-nullable.json labels: Record<string, Tag> | null, tags: Tag[] | null
      neither.json labels: Record<string, Tag>, tags: Tag[]"
    `);

    // `oagen diff --old repro.json --new direct.json` exited 2 with a breaking `field-type-changed`
    // on `tags`, and so did the reverse. It reports nothing now, for every spelling and either order.
    await expectNoDiff(files['repro.json'], files['direct.json'], 'repro.json');
    await expectNoDiff(files['oas30.json'], once('3.0.3', flagged), 'oas30.json');
    await expectNoDiff(files['anyof.json'], once('3.1.0', anyOfNull), 'anyof.json');
    await expectNoDiff(files['oneof.json'], once('3.1.0', oneOfNull), 'oneof.json');
    await expectNoDiff(files['second.json'], once('3.1.0', plain), 'second.json');
    await expectNoDiff(files['oas30-second.json'], once('3.0.3', plain), 'oas30-second.json');
    // Two nullable declarations are the nullable property declared once, as they were.
    await expectNoDiff(files['both-nullable.json'], once('3.1.0', typeList, typeList), 'both-nullable.json');
    expect(warnings()).toEqual([]);
  });

  describe.each(VERSIONS)('OpenAPI %s', (openapi) => {
    const admits = ADMITS[openapi];
    const rejects = REJECTS[openapi];
    const n = nullable(openapi);

    it('however each declaration writes its `null`, the spellings mixed between the two, in either order', async () => {
      // Each spelling alone is the array it says it is.
      for (const [name, spelling] of Object.entries(admits)) {
        expect(await tagsType(direct(openapi, array(), spelling(array()))), name).toBe('Tag[] | null');
      }
      for (const [name, spelling] of Object.entries(rejects)) {
        expect(await tagsType(direct(openapi, array(), spelling(array()))), name).toBe('Tag[]');
      }
      // And the pair admits `null` exactly when both do: every ordered pair of the spellings.
      const spellings = [
        ...Object.entries(admits).map(([name, spelling]) => [name, spelling, true] as const),
        ...Object.entries(rejects).map(([name, spelling]) => [name, spelling, false] as const),
      ];
      let pairs = 0;
      for (const [a, first, firstAdmits] of spellings) {
        for (const [b, second, secondAdmits] of spellings) {
          const expected = firstAdmits && secondAdmits ? 'Tag[] | null' : 'Tag[]';
          expect(await tagsType(redeclared(openapi, first(array()), second(array()))), `${a} then ${b}`).toBe(expected);
          pairs++;
        }
      }
      expect(pairs).toBe(spellings.length ** 2);
    });

    it('is the document that declares the property once, to `oagen diff`', async () => {
      for (const [name, spelling] of Object.entries(admits)) {
        const [plain, wrapped] = [array(), spelling(array())];
        // One declaration admits `null`: the plain array declared once.
        await expectNoDiff(redeclared(openapi, wrapped, plain), direct(openapi, wrapped, plain), `${name} first`);
        await expectNoDiff(redeclared(openapi, plain, wrapped), direct(openapi, plain, plain), `${name} second`);
        // Both do: the nullable array declared once.
        await expectNoDiff(
          redeclared(openapi, wrapped, wrapped),
          direct(openapi, wrapped, n(array())),
          `${name} twice`,
        );
      }
    });

    it('wherever the property is redeclared', async () => {
      const inline = (first: unknown, second: unknown) =>
        all(object({ name: string, tags: first }), { properties: { tags: second } });
      const sites: Record<string, (first: unknown, second: unknown) => unknown> = {
        'the override member after the base': (a, b) => redeclared(openapi, a, b),
        'the override member before the base': (a, b) => redeclared(openapi, b, a, { narrowing: narrowedBefore }),
        'the override member typed `object`': (a, b) => redeclared(openapi, a, b, { narrowing: narrowedTyped }),
        '`properties` beside the `allOf`': (a, b) => redeclared(openapi, a, b, { narrowing: narrowedBeside }),
        'two bases': (a, b) =>
          document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
            ...tags,
            Pet: object({ name: string, tags: a }),
            Tagged: object({ tags: b }),
            PetOutput: all(ref('Pet'), ref('Tagged')),
          }),
        'a chain of three components': (a, b) =>
          document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
            ...tags,
            Pet: object({ name: string, tags: a }),
            PetMid: all(ref('Pet'), { properties: { age: { type: 'integer' } } }),
            PetOutput: all(ref('PetMid'), { properties: { tags: b } }),
          }),
        'two inline members of a component': (a, b) =>
          document(openapi, get('/pets', 'listPets', ref('PetOutput')), { ...tags, PetOutput: inline(a, b) }),
        'an inline `allOf` on a response body': (a, b) => document(openapi, get('/pets', 'getPet', inline(a, b)), tags),
        'an inline `allOf` on a request body': (a, b) =>
          document(
            openapi,
            {
              '/pets': {
                post: {
                  operationId: 'createPet',
                  requestBody: json(inline(a, b)),
                  responses: { '204': { description: 'No content' } },
                },
              },
            },
            tags,
          ),
        'an inline `allOf` on a query parameter': (a, b) =>
          document(
            openapi,
            get('/pets', 'listPets', ref('Tag'), {
              parameters: [{ name: 'filter', in: 'query', schema: inline(a, b) }],
            }),
            tags,
          ),
        'an inline `allOf` on a response header': (a, b) =>
          document(
            openapi,
            {
              '/pets': {
                get: {
                  operationId: 'listPets',
                  responses: {
                    '200': { description: 'OK', ...json(ref('Tag')), headers: { 'X-Meta': { schema: inline(a, b) } } },
                  },
                },
              },
            },
            tags,
          ),
        'an inline `allOf` on a component’s field': (a, b) =>
          document(openapi, get('/pets', 'listPets', ref('Holder')), {
            ...tags,
            Holder: object({ pet: inline(a, b) }),
          }),
        'an inline `allOf` in array `items`': (a, b) =>
          document(openapi, get('/pets', 'listPets', ref('Holder')), {
            ...tags,
            Holder: object({ pets: { type: 'array', items: inline(a, b) } }),
          }),
        'an inline `allOf` in map values': (a, b) =>
          document(openapi, get('/pets', 'listPets', ref('Holder')), {
            ...tags,
            Holder: object({ pets: { type: 'object', additionalProperties: inline(a, b) } }),
          }),
        'a webhook payload': (a, b) =>
          document(openapi, {}, tags, {
            webhooks: {
              petChanged: {
                post: {
                  operationId: 'petChanged',
                  requestBody: json(inline(a, b)),
                  responses: { '200': { description: 'OK' } },
                },
              },
            },
          }),
        'a property of an inline object two members declare': (a, b) =>
          document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
            ...tags,
            Pet: object({ meta: object({ tags: a }) }),
            PetOutput: all(ref('Pet'), { properties: { meta: object({ tags: b }) } }),
          }),
      };
      const combinations: Array<[string, unknown, unknown, string]> = [
        ['first only', n(array()), array(), 'Tag[]'],
        ['second only', array(), n(array()), 'Tag[]'],
        ['both', n(array()), n(array()), 'Tag[] | null'],
        ['neither', array(), array(), 'Tag[]'],
      ];
      const models: string[] = [];
      for (const [site, build] of Object.entries(sites)) {
        for (const [which, first, second, expected] of combinations) {
          const found = everyTags(await parse(build(first, second)));
          expect(found, `${site}, ${which}`).toHaveLength(1);
          expect(found[0]!.split('.tags: ')[1], `${site}, ${which}`).toBe(expected);
          if (which === 'first only') models.push(`${site}: ${found[0]}`);
        }
      }
      expect(models.join('\n')).toMatchInlineSnapshot(`
        "the override member after the base: PetOutput.tags: Tag[]
        the override member before the base: PetOutput.tags: Tag[]
        the override member typed \`object\`: PetOutput.tags: Tag[]
        \`properties\` beside the \`allOf\`: PetOutput.tags: Tag[]
        two bases: PetOutput.tags: Tag[]
        a chain of three components: PetOutput.tags: Tag[]
        two inline members of a component: PetOutput.tags: Tag[]
        an inline \`allOf\` on a response body: GetPetResponse.tags: Tag[]
        an inline \`allOf\` on a request body: CreatePetRequest.tags: Tag[]
        an inline \`allOf\` on a query parameter: PetsFilter.tags: Tag[]
        an inline \`allOf\` on a response header: PetsXMeta.tags: Tag[]
        an inline \`allOf\` on a component’s field: HolderPet.tags: Tag[]
        an inline \`allOf\` in array \`items\`: HolderPets.tags: Tag[]
        an inline \`allOf\` in map values: HolderPets.tags: Tag[]
        a webhook payload: PetChangedPayload.tags: Tag[]
        a property of an inline object two members declare: PetOutputMeta.tags: Tag[]"
      `);
      // The items of an array, and the values of a map, two members declare conjoin by the same rule.
      const nested: Array<[string, (value: unknown) => unknown, (type: string) => string]> = [
        ['array items', (value) => ({ type: 'array', items: value }), (type) => `${type}[]`],
        [
          'map values',
          (value) => ({ type: 'object', additionalProperties: value }),
          (type) => `Record<string, ${type}>`,
        ],
      ];
      for (const [label, wrap, print] of nested) {
        for (const [which, first, second, expected] of combinations) {
          const inner = expected === 'Tag[] | null' && label === 'array items' ? '(Tag[] | null)' : expected;
          expect(await tagsType(redeclared(openapi, wrap(first), wrap(second))), `${label}, ${which}`).toBe(
            print(inner),
          );
        }
      }
    });

    it('with three declarations, in every order', async () => {
      const three = (first: unknown, second: unknown, third: unknown): Promise<string> =>
        tagsType(redeclared(openapi, first, second, { more: [third] }));
      const orders = <T>([a, b, c]: readonly [T, T, T]): T[][] => [
        [a, b, c],
        [a, c, b],
        [b, a, c],
        [b, c, a],
        [c, a, b],
        [c, b, a],
      ];
      const other = Object.values(admits)[1]!;
      const [plain, limits, text] = [array(), { type: 'array', minItems: 1 }, { description: 'The tags.' }];
      const sets: Array<[string, readonly [unknown, unknown, unknown], string]> = [
        ['two nullable and one not', [n(array()), other(array()), plain], 'Tag[]'],
        ['one nullable and two not', [n(array()), plain, limits], 'Tag[]'],
        ['three nullable', [n(array()), other(array()), n(array(ref('Tag'), { minItems: 1 }))], 'Tag[] | null'],
        // A member that only documents the property has no say: the two others settle it.
        ['a nullable, a plain and an annotation', [n(array()), plain, text], 'Tag[]'],
        ['two nullable and an annotation', [n(array()), other(array()), text], 'Tag[] | null'],
      ];
      for (const [label, set, expected] of sets) {
        for (const [first, second, third] of orders(set)) {
          expect(await three(first, second, third), label).toBe(expected);
        }
      }
    });

    it('with the components and the paths in either order', async () => {
      const schemas: Array<[string, unknown]> = [
        ['Tag', Tag],
        ['Pet', object({ name: string, tags: n(array()) })],
        ['PetOutput', all(ref('Pet'), { properties: { tags: array() } })],
      ];
      const paths: Array<[string, unknown]> = [
        ['/pets', get('/pets', 'listPets', ref('PetOutput'))['/pets']],
        ['/pet', get('/pet', 'getPet', ref('Pet'))['/pet']],
      ];
      for (const components of [schemas, [...schemas].reverse()]) {
        for (const routes of [paths, [...paths].reverse()]) {
          const spec = await parse(document(openapi, Object.fromEntries(routes), Object.fromEntries(components)));
          expect(tagsOf(spec)).toBe('Tag[]');
          expect(typeOf(fieldOf(spec, 'Pet', 'tags')?.type)).toBe('Tag[] | null');
        }
      }
    });
  });

  it('whatever the items are, and whichever declaration writes them', async () => {
    const enumOf = { type: 'string', enum: ['cat', 'dog'] };
    const shapes: Array<[string, Doc, Doc, Doc?]> = [
      ['items a `$ref`', array(), array()],
      ['items narrowed, `Tag` then `TagOutput`', array(ref('Tag')), array(ref('TagOutput'))],
      ['items a primitive', array(string), array(string)],
      ['items two inline objects', array(object({ a: string })), array(object({ b: string }))],
      ['items an enum', array(enumOf), array(enumOf)],
      ['items a nested array', array(array()), array(array())],
      ['`items` on the first only', array(), { type: 'array' }],
      ['`items` on the second only', { type: 'array' }, array()],
      ['limits alone on the second', array(), { type: 'array', minItems: 1 }],
      ['`items: {}` on the first', array({}), array()],
      ['no `items` on either', { type: 'array' }, { type: 'array' }],
    ];
    const lines: string[] = [];
    for (const [label, a, b] of shapes) {
      const row: string[] = [];
      for (const [first, second] of [
        [typeList(a), b],
        [a, typeList(b)],
        [typeList(a), typeList(b)],
        [a, b],
      ]) {
        row.push(await tagsType(redeclared('3.1.0', first, second)));
      }
      lines.push(`${label}: ${row.join(' / ')}`);
    }
    // Each line: the first nullable / the second nullable / both / neither.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "items a \`$ref\`: Tag[] / Tag[] / Tag[] | null / Tag[]
      items narrowed, \`Tag\` then \`TagOutput\`: TagOutput[] / TagOutput[] / TagOutput[] | null / TagOutput[]
      items a primitive: string[] / string[] / string[] | null / string[]
      items two inline objects: PetOutputTags[] / PetOutputTags[] / PetOutputTags[] | null / PetOutputTags[]
      items an enum: PetOutputTags[] / PetOutputTags[] / PetOutputTags[] | null / PetOutputTags[]
      items a nested array: Tag[][] / Tag[][] / Tag[][] | null / Tag[][]
      \`items\` on the first only: Tag[] / Tag[] / Tag[] | null / Tag[]
      \`items\` on the second only: Tag[] / Tag[] / Tag[] | null / Tag[]
      limits alone on the second: Tag[] / Tag[] / Tag[] | null / Tag[]
      \`items: {}\` on the first: Tag[] / Tag[] / Tag[] | null / Tag[]
      no \`items\` on either: unknown[] / unknown[] / unknown[] | null / unknown[]"
    `);
  });

  it('a declaration that writes typed `items` and no `type` is the array it is alone, and admits no `null`', async () => {
    // `{ items: { $ref } }` is typed as an array wherever it is written, and as one that admits no `null`,
    // so beside a nullable array it rejects the `null`, in either order: what the same declaration
    // of an object does (`{ properties }`, an object that admits none). The map spelling is the one
    // that differs, and not by this rule: `{ additionalProperties }` with no `type` is typed
    // `unknown` alone, no map, so its pair is not conjoined and keeps the first as written (#756).
    const kinds: Record<string, Doc> = { array: array(), object: object({ a: string }), map: map() };
    const lines: string[] = [];
    for (const [kind, schema] of Object.entries(kinds)) {
      const bare = typeless(schema);
      const alone = await tagsType(direct('3.1.0', schema, bare));
      const after = await tagsType(redeclared('3.1.0', typeList(schema), bare));
      const before = await tagsType(redeclared('3.1.0', bare, typeList(schema)));
      const wrapped = await tagsType(redeclared('3.1.0', typeList(schema), { anyOf: [bare, nul] }));
      lines.push(`${kind}: alone ${alone}; after a nullable ${after}; before one ${before}; nullable too ${wrapped}`);
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "array: alone Tag[]; after a nullable Tag[]; before one Tag[]; nullable too Tag[] | null
      object: alone PetOutputTags; after a nullable PetOutputTags; before one PetOutputTags; nullable too PetOutputTags | null
      map: alone unknown; after a nullable Record<string, Tag> | null; before one unknown; nullable too Record<string, Tag> | null"
    `);
    // A declaration that declares no type at all only annotates the array, and leaves it its `null`.
    for (const annotation of [{ description: 'The tags.' }, { minItems: 1 }, { items: { description: 'A tag.' } }]) {
      expect(await tagsType(redeclared('3.1.0', typeList(array()), annotation))).toBe('Tag[] | null');
      expect(await tagsType(redeclared('3.1.0', annotation, typeList(array())))).toBe('Tag[] | null');
    }
  });
});

describe('#770 what follows from the type: `bases` and `inheritedFrom`', () => {
  it('a model keeps the base its array now fits, and loses none it fitted', async () => {
    const lines: string[] = [];
    const line = async (label: string, doc: unknown) => {
      const spec = await parse(doc);
      lines.push(`${label}: ${tagsOf(spec)}; ${lineage(spec)}`);
    };
    const [plain, wrapped] = [array(), typeList(array())];
    // The base's array is nullable, the override plain: `Tag[]` fits `Tag[] | null`, as it did.
    await line('nullable in the base, plain in the override', redeclared('3.1.0', wrapped, plain));
    // The base's array is plain, the override nullable: the field was `Tag[] | null`, which fits no
    // `Tag[]`, so `PetOutput` had lost `Pet`. It is `Tag[]` now, and `Pet` is its base.
    await line('plain in the base, nullable in the override', redeclared('3.1.0', plain, wrapped));
    await line('nullable in both', redeclared('3.1.0', wrapped, wrapped));
    await line('plain in both', redeclared('3.1.0', plain, plain));
    // Two bases, one nullable: the field fits both now, where it fitted the nullable one alone.
    await line(
      'two bases, the first nullable',
      document('3.1.0', get('/pets', 'listPets', ref('PetOutput')), {
        ...tags,
        Pet: object({ name: string, tags: wrapped }),
        Tagged: object({ tags: plain }),
        PetOutput: all(ref('Pet'), ref('Tagged')),
      }),
    );
    // An array narrowed in its element fits no base (#681), and items that lose their `null` are
    // narrowed: `(Tag[] | null)[]` redeclared with plain items is `Tag[][]`, the model's own.
    await line(
      'nullable items in the base, plain items in the override',
      redeclared('3.1.0', array(typeList(array())), array(array())),
    );
    await line(
      'plain items in the base, nullable items in the override',
      redeclared('3.1.0', array(array()), array(typeList(array()))),
    );
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "nullable in the base, plain in the override: Tag[]; bases [Pet]; name from Pet
      plain in the base, nullable in the override: Tag[]; bases [Pet]; name from Pet
      nullable in both: Tag[] | null; bases [Pet]; name from Pet
      plain in both: Tag[]; bases [Pet]; name from Pet
      two bases, the first nullable: Tag[]; bases [Pet, Tagged]; name from Pet
      nullable items in the base, plain items in the override: Tag[][]; bases []
      plain items in the base, nullable items in the override: Tag[][]; bases [Pet]; name from Pet"
    `);
  });
});

describe('#770 a list envelope’s `data`', () => {
  const pet = object({ name: string });
  const note = object({ text: string });
  const metadata = { list_metadata: object({ after: string }) };
  const after = { parameters: [{ name: 'after', in: 'query', schema: string }] };
  const wrapper = (items?: unknown) => ({ oneOf: [{ type: 'array', ...(items !== undefined && { items }) }, nul] });
  const plain = (items?: unknown, beside: Doc = {}) => ({
    type: 'array',
    ...(items !== undefined && { items }),
    ...beside,
  });
  const envelope = (first: unknown, second: unknown) =>
    all(object({ data: first, ...metadata }), object({ data: second }));
  /** The operation as a list: its response, and the pagination the envelope gave it. */
  const listed = async (body: unknown, schemas: Doc = {}): Promise<string> => {
    const spec = await parse(document('3.1.0', get('/pets', 'listPets', body, after), schemas));
    const [operation] = spec.services.flatMap((service) => service.operations);
    const { pagination } = operation!;
    const companions = (pagination?.envelopeFields ?? []).map((f) => `${f.name}: ${typeOf(f.type)}`).join(', ');
    const item = modelOf(spec, typeOf(pagination?.itemType));
    return [
      typeOf(operation!.response),
      `dataPath ${pagination?.dataPath}`,
      `items ${typeOf(pagination?.itemType)} { ${item?.fields.map((f) => f.name).join(', ')} }`,
      `beside ${companions}`,
      `${pagination?.strategy} by ${pagination?.param}`,
    ].join('; ');
  };

  it('is the list it was, without the `null` only one declaration admits', async () => {
    const rows: Array<[string, unknown]> = [
      // The rows `inline-array-items.test.ts` and `parse-pagination-envelope.test.ts` pin (#282, #395).
      ['nullable first', envelope(wrapper({}), plain(pet))],
      ['nullable last', envelope(plain(pet), wrapper({}))],
      ['nullable last, narrowed', envelope(plain(pet), wrapper(note))],
      ['limits only', envelope(wrapper(pet), plain(undefined, { minItems: 1 }))],
      ['typed limits only', envelope(plain(pet), { type: ['array', 'null'], minItems: 1 })],
      [
        'an `allOf` of the nullable array, then limits',
        envelope(all(typeList(plain(pet))), plain(undefined, { minItems: 1 })),
      ],
      [
        'limits, then an `allOf` of the nullable array',
        envelope(plain(undefined, { minItems: 1 }), all(typeList(plain(pet)))),
      ],
      // Controls: both declarations admit `null`, and neither.
      ['both nullable', envelope(wrapper({}), wrapper(pet))],
      ['both nullable, limits only', envelope(wrapper(pet), { type: ['array', 'null'], minItems: 1 })],
      ['neither nullable', envelope(plain({}), plain(pet))],
    ];
    const lines: string[] = [];
    for (const [label, body] of rows) lines.push(`${label}: ${await listed(body)}`);
    // Only the `| null` of the response moves: the envelope is recognized, paged on `data` and
    // unwrapped to the same items, with the same companion, in every row.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "nullable first: ListPetsItem[]; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after
      nullable last: ListPetsItem[]; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after
      nullable last, narrowed: ListPetsItem[]; dataPath data; items ListPetsItem { name, text }; beside list_metadata: ListMetadata; cursor by after
      limits only: ListPetsItem[]; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after
      typed limits only: ListPetsItem[]; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after
      an \`allOf\` of the nullable array, then limits: ListPetsItem[]; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after
      limits, then an \`allOf\` of the nullable array: ListPetsItem[]; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after
      both nullable: ListPetsItem[] | null; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after
      both nullable, limits only: ListPetsItem[] | null; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after
      neither nullable: ListPetsItem[]; dataPath data; items ListPetsItem { name }; beside list_metadata: ListMetadata; cursor by after"
    `);
  });

  it('declared by a component and redeclared by the component that extends it', async () => {
    const page = (data: unknown) => ({
      Pet: pet,
      Page: object({ data: typeList(plain({})), ...metadata }),
      PetList: all(ref('Page'), { properties: { data } }),
    });
    const fields = async (data: unknown): Promise<string> => {
      const spec = await parse(document('3.1.0', get('/pets', 'listPets', ref('PetList'), after), page(data)));
      return `${typeOf(fieldOf(spec, 'PetList', 'data')?.type)}; ${lineage(spec, 'PetList')}`;
    };
    expect(await fields(plain(ref('Pet')))).toMatchInlineSnapshot(`"Pet[]; bases []"`);
    expect(await fields(typeList(plain(ref('Pet'))))).toMatchInlineSnapshot(`"Pet[] | null; bases []"`);
  });

  it('the pagination walk reads the same conjunction', () => {
    within({ Pet: pet }, () => {
      const read = (first: SchemaObject, second: SchemaObject): unknown =>
        collectObjectProperties(
          { allOf: [{ properties: { data: first } }, { properties: { data: second } }] },
          {
            Pet: pet as SchemaObject,
          },
        ).properties.data;
      const [bare, wrapped] = [arrayOf(at('Pet')), typeList(arrayOf(at('Pet'))) as SchemaObject];
      expect(read(wrapped, bare)).toEqual({ type: 'array', items: at('Pet') });
      expect(read(bare, wrapped)).toEqual({ type: 'array', items: at('Pet') });
      expect(read(wrapped, typeList(arrayOf(at('Pet'))) as SchemaObject)).toEqual({
        type: ['array', 'null'],
        items: at('Pet'),
      });
    });
  });
});

describe('#770 pairs the fix does not move', () => {
  it('two maps, two objects, and an array beside another kind of declaration', async () => {
    const rows: Array<[string, unknown, unknown, Doc?]> = [
      ['two maps', typeList(map()), map()],
      ['two inline objects', typeList(object({ a: string })), object({ b: string })],
      ['two `$ref`s to an object component', { anyOf: [ref('Tag'), nul] }, ref('Tag')],
      ['an array beside a map', typeList(array()), map()],
      ['an array beside a string', typeList(array()), string],
      ['an array beside a union of one variant, which is no wrapper', typeList(array()), { oneOf: [array()] }],
      ['an array beside a union of two arrays and `null`', typeList(array()), { oneOf: [array(), array(string), nul] }],
      [
        'an array beside a type list naming another type',
        typeList(array()),
        { type: ['array', 'string'], items: ref('Tag') },
      ],
      // #768: a `$ref` to an array component is conjoined as the array it names, so these three pairs
      // admit `null` only when both declarations do, as two arrays written in place. (They kept the first
      // as written, its `null` included: `Tag[] | null / Tag[]`.)
      ['an array beside a `$ref` to an array component', typeList(array()), ref('Tags'), { Tags: array() }],
      [
        'a `$ref` to a nullable array component beside an array',
        ref('MaybeTags'),
        array(),
        { MaybeTags: typeList(array()) },
      ],
      [
        'two `$ref`s to array components',
        ref('MaybeTags'),
        ref('Tags'),
        { MaybeTags: typeList(array()), Tags: array() },
      ],
    ];
    const lines: string[] = [];
    for (const [label, first, second, more] of rows) {
      const schemas = { ...tags, ...more };
      const forth = await tagsType(redeclared('3.1.0', first, second, { schemas }));
      const back = await tagsType(redeclared('3.1.0', second, first, { schemas }));
      lines.push(`${label}: ${forth} / ${back}`);
    }
    // Each line: the nullable declaration first / second. All as on the base, but the last three (#768).
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "two maps: Record<string, Tag> / Record<string, Tag>
      two inline objects: PetOutputTags / PetOutputTags
      two \`$ref\`s to an object component: Tag / Tag
      an array beside a map: Tag[] | null / Record<string, Tag>
      an array beside a string: Tag[] | null / string
      an array beside a union of one variant, which is no wrapper: Tag[] | null / (Tag[])
      an array beside a union of two arrays and \`null\`: Tag[] | null / (Tag[] | string[]) | null
      an array beside a type list naming another type: Tag[] | null / (Tag[] | string)
      an array beside a \`$ref\` to an array component: Tag[] / Tag[]
      a \`$ref\` to a nullable array component beside an array: Tag[] / Tag[]
      two \`$ref\`s to array components: Tag[] / Tag[]"
    `);
  });

  it('a single declaration, and a nullable array declared once', async () => {
    const inherited = (value: unknown) =>
      document('3.1.0', get('/pets', 'listPets', ref('PetOutput')), {
        ...tags,
        Pet: object({ name: string, tags: value }),
        PetOutput: all(ref('Pet'), { properties: { age: { type: 'integer' } } }),
      });
    for (const [openapi, spellings] of Object.entries(ADMITS) as Array<[Version, Record<string, Spelling>]>) {
      for (const [name, spelling] of Object.entries(spellings)) {
        const spec = await parse({ ...inherited(spelling(array())), openapi });
        expect(tagsOf(spec), name).toBe('Tag[] | null');
        expect(lineage(spec), name).toBe('bases [Pet]; name from Pet, tags from Pet');
      }
    }
    expect(tagsOf(await parse(inherited(array())))).toBe('Tag[]');
  });

  it('the step’s two other differences from two maps: the later limit, and a wrapper’s variant text', async () => {
    // Left as they are (#756 lists them under "The two-arrays step"): two arrays take the later
    // declaration's limit where two maps keep the stricter of both, and read the text of a nullable
    // union's variant where two maps read the wrapper's own. Only the `null` of the pair changed.
    const carried = (spec: ApiSpec): string => {
      const field = fieldOf(spec, 'PetOutput', 'tags');
      const type = field?.type.kind === 'nullable' ? field.type.inner : field?.type;
      const limits = type && 'constraints' in type ? JSON.stringify(type.constraints) : undefined;
      return `${typeOf(field?.type)}${limits ? ` ${limits}` : ''}${field?.description ? ` "${field.description}"` : ''}`;
    };
    const described = (schema: Doc) => ({
      description: 'Wrapper.',
      anyOf: [{ ...schema, description: 'Variant.' }, nul],
    });
    const rows: Array<[string, unknown, unknown]> = [
      ['arrays, `minItems: 3` then `1`', array(ref('Tag'), { minItems: 3 }), array(ref('Tag'), { minItems: 1 })],
      ['arrays, `minItems: 1` then `3`', array(ref('Tag'), { minItems: 1 }), array(ref('Tag'), { minItems: 3 })],
      [
        'maps, `minProperties: 3` then `1`',
        map(ref('Tag'), { minProperties: 3 }),
        map(ref('Tag'), { minProperties: 1 }),
      ],
      ['arrays, plain then a described wrapper', array(), described(array())],
      ['arrays, a described wrapper then plain', described(array()), array()],
      ['arrays, two described wrappers', described(array()), described(array())],
      ['maps, plain then a described wrapper', map(), described(map())],
      ['maps, two described wrappers', described(map()), described(map())],
    ];
    const lines: string[] = [];
    for (const [label, first, second] of rows)
      lines.push(`${label}: ${carried(await parse(redeclared('3.1.0', first, second)))}`);
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "arrays, \`minItems: 3\` then \`1\`: Tag[] {"minItems":1}
      arrays, \`minItems: 1\` then \`3\`: Tag[] {"minItems":3}
      maps, \`minProperties: 3\` then \`1\`: Record<string, Tag> {"minProperties":3}
      arrays, plain then a described wrapper: Tag[] "Variant."
      arrays, a described wrapper then plain: Tag[] "Variant."
      arrays, two described wrappers: Tag[] | null "Variant."
      maps, plain then a described wrapper: Record<string, Tag> "Wrapper."
      maps, two described wrappers: Record<string, Tag> | null "Wrapper.""
    `);
  });

  it('a declaration the predicate reads apart from the type builder rejects `null`, as in a pair of objects', async () => {
    // `schemaAdmitsNull` reads a `type` that names no `null` as rejecting it, whatever the schema
    // composes, and `nullable` only when it is `true`. The type builder reads the first of these two
    // declarations the same way when it stands alone (#785: it typed it nullable there, so the four
    // cells of its array and its object differed, and `oagen diff` between the first two exited 2),
    // and still types the second nullable alone, by its flag; in a pair that one rejects `null`, for
    // two arrays as for two objects. Two maps keep the first declaration itself where the second adds
    // nothing to it, so the second spelling's answer turns on the member order (as before; not this
    // issue's).
    const odd: Record<string, Spelling> = {
      'a `type` beside an `allOf` of the type list': (schema) => ({ type: schema.type, ...all(typeList(schema)) }),
      '`nullable: "yes"`': (schema) => ({ ...schema, nullable: 'yes' }),
    };
    const kinds: Record<string, Doc> = { array: array(), object: object({ a: string }), map: map() };
    const lines: string[] = [];
    for (const [name, spelling] of Object.entries(odd)) {
      for (const [kind, schema] of Object.entries(kinds)) {
        const [declared, other] = [spelling(schema), typeList(schema)];
        const cells = [
          await tagsType(direct('3.1.0', schema, declared)),
          await tagsType(redeclared('3.1.0', declared, spelling(schema))),
          await tagsType(redeclared('3.1.0', declared, other)),
          await tagsType(redeclared('3.1.0', other, declared)),
        ];
        lines.push(`${name}, ${kind}: ${cells.join(' / ')}`);
      }
    }
    // Each line: alone / twice / before a nullable declaration / after one.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a \`type\` beside an \`allOf\` of the type list, array: Tag[] / Tag[] / Tag[] / Tag[]
      a \`type\` beside an \`allOf\` of the type list, object: PetOutputTags / PetOutputTags / PetOutputTags / PetOutputTags
      a \`type\` beside an \`allOf\` of the type list, map: Record<string, Tag> / Record<string, Tag> / Record<string, Tag> / Record<string, Tag>
      \`nullable: "yes"\`, array: Tag[] | null / Tag[] / Tag[] / Tag[]
      \`nullable: "yes"\`, object: PetOutputTags | null / PetOutputTags / PetOutputTags / PetOutputTags
      \`nullable: "yes"\`, map: Record<string, Tag> | null / Record<string, Tag> | null / Record<string, Tag> | null / Record<string, Tag>"
    `);
  });
});

describe('#770 `combineDeclarations`: the conjunction it writes for two arrays', () => {
  it('is typed `[array, null]` exactly when both declarations admit `null`', () => {
    within(tags, () => {
      const plain = arrayOf();
      const list = typeList(arrayOf()) as SchemaObject;
      const union: SchemaObject = { anyOf: [arrayOf(), nul] };
      const flag = flagged(arrayOf()) as SchemaObject;
      const wrapped: SchemaObject = { allOf: [typeList(arrayOf()) as SchemaObject] };
      const bare: SchemaObject = { items: at('Tag') };
      const admitting = [list, union, flag, wrapped];
      for (const first of admitting) {
        for (const second of admitting) {
          expect(combineDeclarations(first, second)).toEqual({ type: ['array', 'null'], items: at('Tag') });
        }
        for (const second of [plain, bare, { type: 'array' } as SchemaObject]) {
          expect(combineDeclarations(first, second)).toEqual({ type: 'array', items: at('Tag') });
          expect(combineDeclarations(second, first)).toEqual({ type: 'array', items: at('Tag') });
        }
      }
      expect(combineDeclarations(plain, arrayOf())).toEqual({ type: 'array', items: at('Tag') });
      // The same two declarations are one conjunction throughout the document.
      expect(combineDeclarations(list, plain)).toBe(combineDeclarations(list, plain));
    });
  });

  it('whose `type` a third declaration reads as any declaration’s', () => {
    within(tags, () => {
      const plain = arrayOf();
      const list = typeList(arrayOf()) as SchemaObject;
      const union: SchemaObject = { anyOf: [arrayOf(), nul] };
      // Two nullable declarations admit `null`; a third that rejects it takes it away, and one that
      // admits it keeps it.
      const both = combineDeclarations(list, union);
      expect(both.type).toEqual(['array', 'null']);
      expect(combineDeclarations(both, plain).type).toBe('array');
      expect(combineDeclarations(both, typeList(arrayOf()) as SchemaObject).type).toEqual(['array', 'null']);
      // One that rejects it settles the pair, whatever comes after.
      const one = combineDeclarations(list, plain);
      expect(one.type).toBe('array');
      expect(combineDeclarations(one, union).type).toBe('array');
      // A declaration that declares no type annotates the conjunction and leaves its `type` alone.
      expect(combineDeclarations(both, { description: 'The tags.' }).type).toEqual(['array', 'null']);
      expect(combineDeclarations(one, { description: 'The tags.' }).type).toBe('array');
    });
  });
});

describe('#770 a document that parsed still parses', () => {
  /** A value of every kind a document may write where a schema, or a keyword's value, goes. */
  const kinds: ReadonlyArray<readonly [string, unknown]> = [
    ['true', true],
    ['false', false],
    ['null', null],
    ['a number', 5],
    ['a string', 'text'],
    ['an empty list', []],
    ['a list of `null`', [null]],
    ['{}', {}],
    ['`{ type: "null" }`', nul],
    ['a `$ref` to nothing', ref('Missing')],
    ['a `$ref` that is a number', { $ref: 5 }],
    ['a component that composes itself', ref('Self')],
    ['a `$ref` to `false`', ref('Never')],
    ['a `$ref` to `true`', ref('Anything')],
  ];
  const schemas = { ...tags, Self: all(ref('Self')), Never: false, Anything: true };
  /** Each position the two readers of a declaration's `null` read, in a declaration that may be an array. */
  const positions: ReadonlyArray<readonly [string, (value: unknown) => unknown]> = [
    ['the declaration', (value) => value],
    ['`items`', (value) => ({ type: 'array', items: value })],
    ['`type`', (value) => ({ type: value, items: ref('Tag') })],
    ['a member of the `type` list', (value) => ({ type: ['array', value], items: ref('Tag') })],
    ['`nullable`', (value) => ({ ...array(), nullable: value })],
    ['an `allOf` beside the array', (value) => ({ ...array(), allOf: value })],
    ['a member of an `allOf` beside the array', (value) => ({ ...array(), allOf: [value] })],
    ['a member of an `allOf` beside `items`', (value) => ({ items: ref('Tag'), allOf: [value] })],
    ['a member beside the nullable array in an `allOf`', (value) => all(typeList(array()), value)],
    ['a union beside the array', (value) => ({ ...array(), oneOf: value })],
    ['a variant beside `items`', (value) => ({ items: ref('Tag'), oneOf: [value, nul] })],
    ['the `null` variant of a wrapper', (value) => ({ anyOf: [array(), value] })],
    ['the variant of a wrapper', (value) => ({ anyOf: [value, nul] })],
    ['`not` beside the nullable array', (value) => ({ ...(typeList(array()) as Doc), not: value })],
    ['`not` beside `items`', (value) => ({ items: ref('Tag'), not: value })],
    ['`enum` beside the array', (value) => ({ ...array(), enum: value })],
    ['`const` beside `items`', (value) => ({ items: ref('Tag'), const: value })],
  ];

  it('with any value where either declaration is read for its `null`', async () => {
    const lines: string[] = [];
    for (const [position, at_] of positions) {
      /** The kinds of value by what `PetOutput.tags` is with one there: after a plain array / after a nullable one / before a nullable one. */
      const outcomes = new Map<string, string[]>();
      for (const [kind, value] of kinds) {
        const read: string[] = [];
        for (const [first, second] of [
          [array(), at_(value)],
          [typeList(array()), at_(value)],
          [at_(value), typeList(array())],
        ]) {
          const spec = await parse(redeclared('3.1.0', first, second, { schemas })).catch((error: Error) => error);
          read.push(spec instanceof Error ? 'fails' : tagsOf(spec));
        }
        const outcome = read.join(' / ');
        outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), kind]);
      }
      lines.push(`${position}:`, ...[...outcomes].map(([outcome, among]) => `  ${outcome}: ${among.join(', ')}`));
    }
    // `fails` is a document that failed before too. Every other row parsed before and parses now,
    // and differs from before only where it is `Tag[]` and was `Tag[] | null`: two arrays of which
    // one admits `null`.
    // #769: a `$ref` to `true` or `false` written as a member beside the nullable array in an `allOf`
    // (`allOf: [array, { $ref: Anything }]`) is the boolean written in its place, since the array member
    // says what an instance is; at that one position the two stood on the `unknown` row, the reference
    // the `allOf` was read as, and stand on the row of `true` and `false` now.
    // #790: the same at the two positions where the array, or its `items`, stands beside the `allOf`
    // (`{ type: 'array', items, allOf: [{ $ref: Anything }] }`): a keyword beside the `allOf` says what an
    // instance is as a member does, and the two moved from the `unknown` row to the row of the booleans.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "the declaration:
        Tag[] / Tag[] | null / Tag[] | null: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`false\`
        Tag[] / Tag[] | null / unknown: \`{ type: "null" }\`, a \`$ref\` that is a number, a \`$ref\` to \`true\`
        fails / fails / fails: a \`$ref\` to nothing
        Tag[] / Tag[] | null / Self: a component that composes itself
      \`items\`:
        Tag[] / Tag[] / Tag[]: true, null, a number, a string, an empty list, a list of \`null\`, {}
        unknown / unknown / Tag[]: false
        Tag[] / Tag[] / unknown[]: \`{ type: "null" }\`, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: a \`$ref\` to nothing
        Tag[] / Tag[] / Self[]: a component that composes itself
      \`type\`:
        Tag[] / Tag[] | null / unknown: true, a number, a string, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`true\`
        Tag[] / Tag[] / Tag[]: false, null, a list of \`null\`, a \`$ref\` to \`false\`
        Tag[] / Tag[] | null / unknown | null: an empty list
        fails / fails / fails: a \`$ref\` to nothing
      a member of the \`type\` list:
        Tag[] / Tag[] | null / (Tag[] | unknown): true, false, null, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        Tag[] / Tag[] | null / (Tag[] | unknown | null): an empty list
      \`nullable\`:
        Tag[] / Tag[] | null / Tag[] | null: true
        Tag[] / Tag[] / Tag[]: false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
      an \`allOf\` beside the array:
        fails / fails / fails: true, false, null, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        Tag[] / Tag[] / Tag[]: an empty list
      a member of an \`allOf\` beside the array:
        Tag[] / Tag[] / Tag[]: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: null, a \`$ref\` to nothing
        Tag[] / Tag[] | null / unknown: \`{ type: "null" }\`, a \`$ref\` that is a number
        Tag[] / Tag[] | null / Self: a component that composes itself
      a member of an \`allOf\` beside \`items\`:
        Tag[] / Tag[] / Tag[]: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: null, a \`$ref\` to nothing
        Tag[] / Tag[] | null / unknown: \`{ type: "null" }\`, a \`$ref\` that is a number
        Tag[] / Tag[] | null / Self: a component that composes itself
      a member beside the nullable array in an \`allOf\`:
        Tag[] / Tag[] | null / Tag[] | null: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: null, a \`$ref\` to nothing
        Tag[] / Tag[] | null / unknown: \`{ type: "null" }\`, a \`$ref\` that is a number
        Tag[] / Tag[] | null / Self: a component that composes itself
      a union beside the array:
        fails / fails / fails: true, false, a number, a string, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        Tag[] / Tag[] / Tag[]: null, an empty list
      a variant beside \`items\`:
        Tag[] / Tag[] | null / unknown | null: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: null, a \`$ref\` to nothing
        Tag[] / Tag[] | null / () | null: \`{ type: "null" }\`
        Tag[] / Tag[] | null / Self | null: a component that composes itself
      the \`null\` variant of a wrapper:
        Tag[] / Tag[] | null / (Tag[] | unknown): true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: null, a \`$ref\` to nothing
        Tag[] / Tag[] | null / Tag[] | null: \`{ type: "null" }\`
        Tag[] / Tag[] | null / (Tag[] | Self): a component that composes itself
      the variant of a wrapper:
        Tag[] / Tag[] | null / unknown | null: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` that is a number, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: null, a \`$ref\` to nothing
        Tag[] / Tag[] | null / () | null: \`{ type: "null" }\`
        Tag[] / Tag[] | null / Self | null: a component that composes itself
      \`not\` beside the nullable array:
        Tag[] / Tag[] | null / Tag[] | null: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: a \`$ref\` to nothing
      \`not\` beside \`items\`:
        Tag[] / Tag[] / Tag[]: true, false, null, a number, a string, an empty list, a list of \`null\`, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`
        fails / fails / fails: a \`$ref\` to nothing
      \`enum\` beside the array:
        Tag[] / Tag[] | null / fails: true, a number, a string, {}, \`{ type: "null" }\`, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`true\`
        fails / fails / fails: false, null, a \`$ref\` to nothing, a \`$ref\` to \`false\`
        Tag[] / Tag[] | null / PetOutputTags: an empty list
        Tag[] / Tag[] | null / unknown | null: a list of \`null\`
      \`const\` beside \`items\`:
        Tag[] / Tag[] | null / true: true
        Tag[] / Tag[] | null / false: false
        Tag[] / Tag[] | null / unknown | null: null
        Tag[] / Tag[] | null / 5: a number
        Tag[] / Tag[] | null / "text": a string
        Tag[] / Tag[] | null / unknown[]: an empty list, a list of \`null\`
        Tag[] / Tag[] | null / Record<string, unknown>: {}, \`{ type: "null" }\`, a \`$ref\` to nothing, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to \`false\`, a \`$ref\` to \`true\`"
    `);
  });
});
