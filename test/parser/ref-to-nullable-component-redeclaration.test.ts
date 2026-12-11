import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { diffCommand } from '../../src/cli/diff.js';
import {
  clearSchemaNameTransform,
  extractSchemas,
  namedArraySchemaOf,
  type SchemaObject,
} from '../../src/parser/schemas.js';
import { combineDeclarations, extendsComponent, readInlineAllOf } from '../../src/parser/inline-models.js';
import type { ApiSpec, Field, Model, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #768: two `allOf` members that declare one property are conjoined
 * (#653), a nullable `oneOf`/`anyOf` wrapper among them as the declaration
 * it wraps (#743). A `$ref` to a component that is such a wrapper was not:
 * the walks that ask what a component is made of followed a `$ref` and an
 * `allOf` and no union, so the reference described no object, the pair
 * kept the first, and `PetOutput.tag` was typed by how the component
 * spelled its `null` — `NullableTagOutput | null` over the type-list
 * spelling, the first declaration's `Tag | null` over the union. A `$ref`
 * to an array component kept the first the same way. The walks follow a
 * nullable wrapper to the one variant it wraps now, and the two-arrays
 * step the `$ref` to the array it names.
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

async function writeDoc(doc: unknown, name = 'spec.json'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-768-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

type Doc = Record<string, unknown>;
const ref = (name: string, beside: Doc = {}) => ({ $ref: `#/components/schemas/${name}`, ...beside });
const pointer = (to: string) => ({ $ref: `#/components/schemas/${to}` });
const string = { type: 'string' };
const nul = { type: 'null' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const all = (...members: unknown[]) => ({ allOf: members });
const arr = (items: unknown, more: Doc = {}): Doc => ({ type: 'array', items, ...more });

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];

/** The issue's `Tag { label?, color }`, `TagOutput`, which composes it and requires `label`, and one more level. */
const Tag = { type: 'object', properties: { label: string, color: string }, required: ['color'] };
const TagOutput = all(ref('Tag'), { required: ['label'] });
const TagFinal = all(ref('TagOutput'), { properties: { final: { type: 'boolean' } } });
const Other = { type: 'object', properties: { other: string } };
const tags = { Tag, TagOutput, TagFinal, Other };

const get = (route: string, operationId: string, schema: unknown) => ({
  [route]: { get: { operationId, responses: { '200': { description: 'OK', ...json(schema) } } } },
});
const document = (openapi: Version, paths: Doc, schemas: Doc, more: Doc = {}) => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths,
  components: { schemas },
  ...more,
});

type Narrowing = (base: string, tag: unknown) => unknown;
const narrowedAfter: Narrowing = (base, tag) => all(ref(base), { properties: { tag } });
const narrowedBefore: Narrowing = (base, tag) => all({ properties: { tag } }, ref(base));
const narrowedTyped: Narrowing = (base, tag) => all(ref(base), { type: 'object', properties: { tag } });
const narrowedBeside: Narrowing = (base, tag) => ({ ...all(ref(base)), properties: { tag } });

/** The issue's documents: `Pet.tag` declared `first`, and `PetOutput`, which composes `Pet`, redeclaring it `second` (and then each of `more`). */
const redeclared = (
  openapi: Version,
  first: unknown,
  second: unknown,
  { narrowing = narrowedAfter, schemas = tags as Doc, more = [] as unknown[], componentsLast = false } = {},
) => {
  const own = {
    Pet: { type: 'object', properties: { name: string, tag: first } },
    PetOutput:
      more.length === 0
        ? narrowing('Pet', second)
        : all(ref('Pet'), { properties: { tag: second } }, ...more.map((tag) => ({ properties: { tag } }))),
  };
  return document(
    openapi,
    get('/pets', 'listPets', ref('PetOutput')),
    componentsLast ? { ...own, ...schemas } : { ...schemas, ...own },
  );
};
/** The issue's `*-direct.json`: `PetOutput` declaring `tag` once itself, beside the `Pet` it no longer composes (whose `tag` is `pet`). */
const direct = (openapi: Version, tag: unknown, { pet = ref('Tag') as unknown, schemas = tags as Doc } = {}) =>
  document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
    ...schemas,
    Pet: { type: 'object', properties: { name: string, tag: pet } },
    PetOutput: { type: 'object', properties: { name: string, tag } },
  });

/** "`name`, or `null`", written in place: the union spelling of the version, and the type-list spelling. */
const anyOfNull = (name: string) => ({ anyOf: [ref(name), nul] });
const flagged = (name: string) => ({ oneOf: [ref(name)], nullable: true });
const union = (openapi: Version, name: string) => (openapi === '3.0.3' ? flagged(name) : anyOfNull(name));
const listOf = (openapi: Version, members: unknown[], beside: Doc = {}): Doc =>
  openapi === '3.0.3'
    ? { ...beside, type: 'object', nullable: true, allOf: members }
    : { ...beside, type: ['object', 'null'], allOf: members };
const list = (openapi: Version, name: string) => listOf(openapi, [ref(name)]);

/**
 * The two nullable components of a document, `N` over `TagOutput` and `NT`
 * over `Tag`, in each spelling: the `oneOf`/`anyOf` wrapper the issue
 * writes, and the type list, which always conjoined.
 */
const SPELLINGS = ['union', 'list'] as const;
type Spelling = (typeof SPELLINGS)[number];
const components = (openapi: Version, spelling: Spelling): Doc =>
  spelling === 'union'
    ? { ...tags, N: union(openapi, 'TagOutput'), NT: union(openapi, 'Tag') }
    : { ...tags, N: list(openapi, 'TagOutput'), NT: list(openapi, 'Tag') };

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
const carried = (field: Field | undefined, withOrigin: boolean): string => {
  if (!field) return '';
  const { description, deprecated, readOnly, writeOnly, constraints, extensions, inheritedFrom } = field;
  const words = Object.entries({ description, deprecated, readOnly, writeOnly, constraints, extensions })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  if (withOrigin && inheritedFrom) words.push(`from=${typeOf(inheritedFrom)}`);
  return words.length > 0 ? ` <${words.join(' ')}>` : '';
};
const fieldsOf = (model: Model | undefined, withOrigin = false): string =>
  model
    ? model.fields
        .map((f) => `${f.name}${f.required ? '' : '?'}: ${typeOf(f.type)}${carried(f, withOrigin)}`)
        .join(', ')
    : 'none';
/** The issue's script: the fields of `PetOutput`. */
const script = (spec: ApiSpec): string => fieldsOf(modelOf(spec, 'PetOutput'));
/**
 * `PetOutput.tag`: its type, what the field carries, and each model minted
 * under `PetOutput` with its fields. What the two spellings of a component
 * must agree on: no `bases` and no `inheritedFrom`, which name the
 * component's own model, and that model differs between the spellings.
 */
const tagLine = (spec: ApiSpec): string => {
  const field = fieldOf(spec, 'PetOutput', 'tag');
  const minted = spec.models.filter((m) => m.name.startsWith('PetOutput') && m.name !== 'PetOutput');
  return [
    `${typeOf(field?.type)}${field?.required ? ' (required)' : ''}${carried(field, false)}`,
    ...minted.map((m) => `${m.name} { ${fieldsOf(m)} }`),
  ].join('; ');
};
/** The same with `inheritedFrom` on every field, and `bases` on `PetOutput` and on what is minted under it. */
const originsLine = (spec: ApiSpec): string => {
  const owner = modelOf(spec, 'PetOutput');
  const field = fieldOf(spec, 'PetOutput', 'tag');
  const bases = (model: Model | undefined) => `[${(model?.bases ?? []).map(typeOf).join(', ')}]`;
  const minted = spec.models.filter((m) => m.name.startsWith('PetOutput') && m.name !== 'PetOutput');
  return [
    `${typeOf(field?.type)}${carried(field, true)}, PetOutput bases ${bases(owner)}`,
    ...minted.map((m) => `${m.name} bases ${bases(m)} { ${fieldsOf(m, true)} }`),
  ].join('; ');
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
/** `diffSpecs` reports nothing between the two documents, in either direction, and `oagen diff` exits 0. */
async function expectNoDiff(first: unknown, second: unknown, label = ''): Promise<void> {
  const [a, b] = [await parse(first), await parse(second)];
  expect(diffSpecs(a, b).changes, label).toEqual([]);
  expect(diffSpecs(b, a).changes, label).toEqual([]);
  expect(await diffExit(first, second), label).toBe(0);
  expect(await diffExit(second, first), label).toBe(0);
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

/** The other declaration of the property. */
const partnersOf = (openapi: Version): Record<string, unknown> => ({
  'an inline nullable union of Tag (the issue)': union(openapi, 'Tag'),
  'the type list of Tag': list(openapi, 'Tag'),
  '$ref Tag': ref('Tag'),
  '$ref TagOutput': ref('TagOutput'),
  '$ref TagFinal': ref('TagFinal'),
  'an inline nullable union of TagFinal': union(openapi, 'TagFinal'),
  '$ref Other': ref('Other'),
  'an inline nullable union of Other': union(openapi, 'Other'),
  'the same $ref': ref('N'),
  'a $ref to the other nullable component, over Tag': ref('NT'),
  'an inline object': { type: 'object', properties: { extra: string } },
  'an allOf of one': all(ref('TagOutput')),
  'an allOf with a required list': { ...all(ref('Tag')), required: ['label'] },
  'a union of two variants': { anyOf: [ref('TagOutput'), ref('Other')] },
  'an array written in place': arr(ref('Tag')),
  'a string': string,
  'a description alone': { description: 'The tag.' },
});
const CORE = [
  'an inline nullable union of Tag (the issue)',
  '$ref Tag',
  '$ref TagFinal',
  '$ref Other',
  'a $ref to the other nullable component, over Tag',
  'an inline object',
];

describe('#768 a property redeclared as a `$ref` to a nullable union component', () => {
  /** The issue's `union.json` and `list.json`, in the version's spellings, and each with `PetOutput` declaring `tag` once. */
  const issue = (openapi: Version) => ({
    'union.json': redeclared(openapi, union(openapi, 'Tag'), ref('N'), { schemas: components(openapi, 'union') }),
    'list.json': redeclared(openapi, list(openapi, 'Tag'), ref('N'), { schemas: components(openapi, 'list') }),
    'union-direct.json': direct(openapi, ref('N'), {
      pet: union(openapi, 'Tag'),
      schemas: components(openapi, 'union'),
    }),
    'list-direct.json': direct(openapi, ref('N'), { pet: list(openapi, 'Tag'), schemas: components(openapi, 'list') }),
  });

  describe.each(VERSIONS)('OpenAPI %s', (openapi) => {
    it('the issue’s documents, and its script’s output', async () => {
      const lines: string[] = [];
      for (const [name, doc] of Object.entries(issue(openapi))) lines.push(`${name} ${script(await parse(doc))}`);
      // `union.json` was `name?: string, tag?: Tag | null`.
      expect(lines.join('\n')).toBe(
        [
          'union.json name?: string, tag?: N | null',
          'list.json name?: string, tag?: N | null',
          'union-direct.json name?: string, tag?: N | null',
          'list-direct.json name?: string, tag?: N | null',
        ].join('\n'),
      );
      // No copy of `TagOutput` is minted for the field.
      const spec = await parse(issue(openapi)['union.json']);
      expect(spec.models.map((m) => m.name)).toEqual([
        'Tag',
        'TagOutput',
        'TagFinal',
        'Other',
        'N',
        'Nt',
        'Pet',
        'PetOutput',
      ]);
    });

    it('is the document that declares the property once, to `oagen diff`', async () => {
      // `oagen diff --old union.json --new union-direct.json` exited 2 in both directions, with a
      // breaking `field-type-changed` on `tag`.
      const docs = issue(openapi);
      await expectNoDiff(docs['union.json'], docs['union-direct.json']);
      await expectNoDiff(docs['list.json'], docs['list-direct.json']);
    });

    it('beside every kind of declaration, in either member order: what the type-list spelling gives', async () => {
      const rows: string[] = [];
      for (const [label, partner] of Object.entries(partnersOf(openapi))) {
        for (const order of ['first', 'second'] as const) {
          const read = async (spelling: Spelling) => {
            const [a, b] = order === 'first' ? [partner, ref('N')] : [ref('N'), partner];
            return tagLine(await parse(redeclared(openapi, a, b, { schemas: components(openapi, spelling) })));
          };
          const [asUnion, asList] = [await read('union'), await read('list')];
          expect(asUnion, `${label}, declared ${order}`).toBe(asList);
          rows.push(`${label}, declared ${order}: ${asUnion}`);
        }
      }
      if (openapi === '3.1.0')
        expect(rows.join('\n')).toMatchInlineSnapshot(`
        "an inline nullable union of Tag (the issue), declared first: N | null
        an inline nullable union of Tag (the issue), declared second: N | null
        the type list of Tag, declared first: N | null
        the type list of Tag, declared second: N | null
        $ref Tag, declared first: N
        $ref Tag, declared second: N
        $ref TagOutput, declared first: N
        $ref TagOutput, declared second: N
        $ref TagFinal, declared first: PetOutputTag; PetOutputTag { label: string, color: string, final?: boolean }
        $ref TagFinal, declared second: PetOutputTag; PetOutputTag { label: string, color: string, final?: boolean }
        an inline nullable union of TagFinal, declared first: PetOutputTag | null; PetOutputTag { label: string, color: string, final?: boolean }
        an inline nullable union of TagFinal, declared second: PetOutputTag | null; PetOutputTag { label: string, color: string, final?: boolean }
        $ref Other, declared first: PetOutputTag; PetOutputTag { other?: string, label: string, color: string }
        $ref Other, declared second: PetOutputTag; PetOutputTag { label: string, color: string, other?: string }
        an inline nullable union of Other, declared first: PetOutputTag | null; PetOutputTag { other?: string, label: string, color: string }
        an inline nullable union of Other, declared second: PetOutputTag | null; PetOutputTag { label: string, color: string, other?: string }
        the same $ref, declared first: N | null
        the same $ref, declared second: N | null
        a $ref to the other nullable component, over Tag, declared first: PetOutputTag | null; PetOutputTag { label: string, color: string }
        a $ref to the other nullable component, over Tag, declared second: PetOutputTag | null; PetOutputTag { label: string, color: string }
        an inline object, declared first: PetOutputTag; PetOutputTag { extra?: string, label: string, color: string }
        an inline object, declared second: PetOutputTag; PetOutputTag { label: string, color: string, extra?: string }
        an allOf of one, declared first: N
        an allOf of one, declared second: N
        an allOf with a required list, declared first: PetOutputTag; PetOutputTag { label: string, color: string }
        an allOf with a required list, declared second: PetOutputTag; PetOutputTag { label: string, color: string }
        a union of two variants, declared first: (TagOutput | Other)
        a union of two variants, declared second: N | null
        an array written in place, declared first: Tag[]
        an array written in place, declared second: N | null
        a string, declared first: string
        a string, declared second: N | null
        a description alone, declared first: N | null <description="The tag.">
        a description alone, declared second: N | null <description="The tag.">"
      `);
    });
  });

  describe('whatever the wrapper’s spelling, and whatever it wraps', () => {
    const keywords = { description: 'A tag, or none.', readOnly: true, minProperties: 1, 'x-audience': 'internal' };
    type Spell = (x: unknown) => { u: Doc; t: Doc };
    const spellings: Record<Version, Record<string, Spell>> = {
      '3.1.0': {
        '`anyOf` with `{ type: null }`': (x) => ({ u: { anyOf: [x, nul] }, t: listOf('3.1.0', [x]) }),
        '`oneOf` with `{ type: null }`': (x) => ({ u: { oneOf: [x, nul] }, t: listOf('3.1.0', [x]) }),
        '`null` first': (x) => ({ u: { anyOf: [nul, x] }, t: listOf('3.1.0', [x]) }),
        '`{ const: null }`': (x) => ({ u: { anyOf: [x, { const: null }] }, t: listOf('3.1.0', [x]) }),
        '`{ enum: [null] }`': (x) => ({ u: { oneOf: [x, { enum: [null] }] }, t: listOf('3.1.0', [x]) }),
        "`{ type: ['null'] }`": (x) => ({ u: { anyOf: [x, { type: ['null'] }] }, t: listOf('3.1.0', [x]) }),
        'two `null` variants': (x) => ({ u: { oneOf: [nul, x, { const: null }] }, t: listOf('3.1.0', [x]) }),
        'a wrapper around a wrapper': (x) => ({
          u: { anyOf: [{ oneOf: [x, nul] }, nul] },
          t: listOf('3.1.0', [listOf('3.1.0', [x])]),
        }),
        'text, a flag and a limit on the component': (x) => ({
          u: { ...keywords, anyOf: [x, nul] },
          t: listOf('3.1.0', [x], keywords),
        }),
        'a nullable `type` beside the union': (x) => ({
          u: { type: ['object', 'null'], anyOf: [x, nul] },
          t: listOf('3.1.0', [x]),
        }),
        'an `allOf` that only annotates beside the union': (x) => ({
          u: { allOf: [{ description: 'In a member.' }], anyOf: [x, nul] },
          t: listOf('3.1.0', [{ description: 'In a member.' }, x]),
        }),
      },
      '3.0.3': {
        '`oneOf` of one, `nullable: true`': (x) => ({ u: { oneOf: [x], nullable: true }, t: listOf('3.0.3', [x]) }),
        '`anyOf` of one, `nullable: true`': (x) => ({ u: { anyOf: [x], nullable: true }, t: listOf('3.0.3', [x]) }),
        '`{ enum: [null] }`': (x) => ({ u: { anyOf: [x, { enum: [null] }] }, t: listOf('3.0.3', [x]) }),
        'text, a flag and a limit on the component': (x) => ({
          u: { ...keywords, oneOf: [x], nullable: true },
          t: listOf('3.0.3', [x], keywords),
        }),
      },
    };
    const wrapped: Record<string, (name: string) => unknown> = {
      'a `$ref`': (name) => ref(name),
      'an `allOf` of one `$ref`': (name) => all(ref(name)),
      'an inline object': (name) => ({
        type: 'object',
        properties: { label: string, color: string, [name === 'Tag' ? 'wide' : 'narrow']: string },
        required: name === 'Tag' ? ['color'] : ['color', 'label'],
      }),
    };
    const cases = VERSIONS.flatMap((openapi) =>
      Object.keys(spellings[openapi]).map((spelling) => [openapi, spelling] as const),
    );
    it.each(cases)('OpenAPI %s, %s', async (openapi, spelling) => {
      const spell = spellings[openapi][spelling]!;
      const partners = partnersOf(openapi);
      for (const [what, wraps] of Object.entries(wrapped)) {
        const [n, nt] = [spell(wraps('TagOutput')), spell(wraps('Tag'))];
        for (const label of CORE) {
          for (const order of ['first', 'second'] as const) {
            const [a, b] = order === 'first' ? [partners[label], ref('N')] : [ref('N'), partners[label]];
            const read = async (schemas: Doc) => tagLine(await parse(redeclared(openapi, a, b, { schemas })));
            const asUnion = await read({ ...tags, N: n.u, NT: nt.u });
            const where = `around ${what}, beside ${label}, declared ${order}`;
            expect(asUnion, where).toBe(await read({ ...tags, N: n.t, NT: nt.t }));
            // The issue's pair is the reference to the component, whatever its spelling: what is written
            // on the component stays on its model.
            if (label === CORE[0] && what === 'a `$ref`') expect(asUnion, where).toBe('N | null');
          }
        }
      }
    });
  });

  it('however the declaration reaches the component: an alias, a JSON Pointer, a component composed of it', async () => {
    type Reach = (N: unknown, NT: unknown) => { declaration: unknown; schemas: Doc };
    const reaches: Record<string, Reach> = {
      'a `$ref` to an alias': (N, NT) => ({ declaration: ref('NAlias'), schemas: { N, NT, NAlias: ref('N') } }),
      'a `$ref` to an alias of an alias': (N, NT) => ({
        declaration: ref('NAliasAlias'),
        schemas: { N, NT, NAlias: ref('N'), NAliasAlias: ref('NAlias', { description: 'An alias.' }) },
      }),
      'a `$ref` to an `allOf` alias': (N, NT) => ({
        declaration: ref('NAlias'),
        schemas: { N, NT, NAlias: all(ref('N')) },
      }),
      'a JSON Pointer to a property written so': (N, NT) => ({
        declaration: pointer('Holder/properties/maybe'),
        schemas: { NT, Holder: { type: 'object', properties: { maybe: N } } },
      }),
      'a `$ref` to a component composed of it': (N, NT) => ({
        declaration: ref('Composed'),
        schemas: { N, NT, Composed: all(ref('N'), { description: 'Composed.' }) },
      }),
      'a `$ref` to a component that writes it as an `allOf` member': (N, NT) => ({
        declaration: ref('Composed'),
        schemas: { NT, Composed: all(N, { required: ['color'] }) },
      }),
    };
    const issueRows: string[] = [];
    for (const openapi of VERSIONS) {
      const partners = partnersOf(openapi);
      for (const [how, reach] of Object.entries(reaches)) {
        for (const label of CORE) {
          for (const order of ['first', 'second'] as const) {
            const read = async (spelling: Spelling) => {
              const { N, NT } = components(openapi, spelling);
              const { declaration, schemas } = reach(N, NT);
              const [a, b] = order === 'first' ? [partners[label], declaration] : [declaration, partners[label]];
              return tagLine(await parse(redeclared(openapi, a, b, { schemas: { ...tags, ...schemas } })));
            };
            const asUnion = await read('union');
            expect(asUnion, `${openapi}, ${how}, beside ${label}, declared ${order}`).toBe(await read('list'));
            if (openapi === '3.1.0' && label === CORE[0] && order === 'first') issueRows.push(`${how}: ${asUnion}`);
          }
        }
      }
    }
    // Each was `Tag | null`.
    expect(issueRows.join('\n')).toMatchInlineSnapshot(`
      "a \`$ref\` to an alias: NAlias | null
      a \`$ref\` to an alias of an alias: NAliasAlias | null
      a \`$ref\` to an \`allOf\` alias: NAlias | null
      a JSON Pointer to a property written so: TagOutput | null
      a \`$ref\` to a component composed of it: Composed | null
      a \`$ref\` to a component that writes it as an \`allOf\` member: Composed | null"
    `);
  });

  it('through an alias or a JSON Pointer, is the document that declares the property once, to `oagen diff`', async () => {
    for (const openapi of VERSIONS) {
      const { N, NT } = components(openapi, 'union');
      const reached: Record<string, { declaration: unknown; schemas: Doc }> = {
        'an alias': { declaration: ref('NAlias'), schemas: { ...tags, N, NT, NAlias: ref('N') } },
        'an `allOf` alias': { declaration: ref('NAlias'), schemas: { ...tags, N, NT, NAlias: all(ref('N')) } },
        'a JSON Pointer': {
          declaration: pointer('Holder/properties/maybe'),
          schemas: { ...tags, NT, Holder: { type: 'object', properties: { maybe: N } } },
        },
      };
      for (const [label, { declaration, schemas }] of Object.entries(reached)) {
        const first = union(openapi, 'Tag');
        await expectNoDiff(
          redeclared(openapi, first, declaration, { schemas }),
          direct(openapi, declaration, { pet: first, schemas }),
          `${openapi}, ${label}`,
        );
      }
    }
  });

  it('wherever the redeclaration stands, whatever the order of the components, and with three declarations', async () => {
    for (const openapi of VERSIONS) {
      const partners = partnersOf(openapi);
      const read = async (spelling: Spelling, build: (schemas: Doc) => unknown) =>
        tagLine(await parse(build(components(openapi, spelling))));
      const same = async (label: string, build: (schemas: Doc) => unknown): Promise<string> => {
        const asUnion = await read('union', build);
        expect(asUnion, `${openapi}, ${label}`).toBe(await read('list', build));
        return asUnion;
      };
      for (const [name, narrowing] of Object.entries({
        narrowedAfter,
        narrowedBefore,
        narrowedTyped,
        narrowedBeside,
      })) {
        // One answer, whichever member stands first.
        const issue = await same(name, (schemas) =>
          redeclared(openapi, partners[CORE[0]!], ref('N'), { schemas, narrowing }),
        );
        expect(issue, `${openapi}, ${name}`).toBe('N | null');
        for (const label of CORE) {
          await same(`${name}, ${label}`, (schemas) =>
            redeclared(openapi, partners[label], ref('N'), { schemas, narrowing }),
          );
          await same(`${name}, ${label}, the $ref first`, (schemas) =>
            redeclared(openapi, ref('N'), partners[label], { schemas, narrowing }),
          );
        }
      }
      expect(
        await same('components after the models', (schemas) =>
          redeclared(openapi, partners[CORE[0]!], ref('N'), { schemas, componentsLast: true }),
        ),
      ).toBe('N | null');
      // Three declarations, the `$ref` first, second and third among them.
      const three = (first: unknown, second: unknown, third: unknown) =>
        same('three declarations', (schemas) => redeclared(openapi, first, second, { schemas, more: [third] }));
      const maybe = partners[CORE[0]!];
      expect(await three(maybe, ref('N'), { description: 'Third.' })).toBe('N | null <description="Third.">');
      expect(await three({ description: 'First.' }, maybe, ref('N'))).toBe('N | null <description="First.">');
      expect(await three(ref('N'), maybe, list(openapi, 'Tag'))).toBe('N | null');
      // One declaration that rejects `null`, wherever it stands, and the field admits none.
      expect(await three(maybe, ref('N'), ref('Tag'))).toBe('N');
      expect(await three(ref('Tag'), maybe, ref('N'))).toBe('N');
      expect(await three(ref('N'), ref('Tag'), maybe)).toBe('N');
      // A third that neither component already is makes the model of all three.
      expect(await three(maybe, ref('N'), ref('Other'))).toBe(
        'PetOutputTag; PetOutputTag { label: string, color: string, other?: string }',
      );
    }
  });

  it.each(VERSIONS)('at every site a property is redeclared (OpenAPI %s)', async (openapi) => {
    type Site = (openapi: Version, schemas: Doc, first: unknown, second: unknown) => unknown;
    const pair = (first: unknown, second: unknown) =>
      all({ type: 'object', properties: { name: string, tag: first } }, { properties: { tag: second } });
    const sites: Record<string, Site> = {
      'a component that extends another twice removed': (openapi, schemas, first, second) =>
        document(openapi, get('/pets', 'listPets', ref('PetOutput')), {
          ...schemas,
          Pet: { type: 'object', properties: { name: string, tag: first } },
          Mid: all(ref('Pet'), { properties: { mid: string } }),
          PetOutput: all(ref('Mid'), { properties: { tag: second } }),
        }),
      'an inline `allOf` on a response body': (openapi, schemas, first, second) =>
        document(openapi, get('/pets', 'listPets', pair(first, second)), schemas),
      'an inline `allOf` on a request body': (openapi, schemas, first, second) =>
        document(
          openapi,
          {
            '/pets': {
              post: {
                operationId: 'createPet',
                requestBody: json(pair(first, second)),
                responses: { '204': { description: 'Done' } },
              },
            },
          },
          schemas,
        ),
      'an inline `allOf` on a property': (openapi, schemas, first, second) =>
        document(openapi, get('/pets', 'listPets', ref('Holder')), {
          ...schemas,
          Holder: { type: 'object', properties: { pet: pair(first, second) } },
        }),
      'array items two members declare': (openapi, schemas, first, second) =>
        redeclared(openapi, arr(first), arr(second), { schemas }),
      'map values two members declare': (openapi, schemas, first, second) =>
        redeclared(
          openapi,
          { type: 'object', additionalProperties: first },
          { type: 'object', additionalProperties: second },
          { schemas },
        ),
      'a property two inline objects nest': (openapi, schemas, first, second) =>
        redeclared(
          openapi,
          { type: 'object', properties: { inner: first } },
          { type: 'object', properties: { inner: second } },
          { schemas },
        ),
    };
    /** Every model but the nullable components themselves, and each operation's types. */
    const whole = (spec: ApiSpec): string =>
      [
        ...spec.models.filter((m) => !['N', 'Nt'].includes(m.name)).map((m) => `${m.name} { ${fieldsOf(m)} }`),
        ...spec.services.flatMap((service) =>
          service.operations.map(
            (op) => `${op.name}: ${op.requestBody ? `${typeOf(op.requestBody)} -> ` : ''}${typeOf(op.response)}`,
          ),
        ),
      ].join('\n');
    const issueRows: string[] = [];
    const partners = partnersOf(openapi);
    for (const [site, build] of Object.entries(sites)) {
      for (const label of CORE) {
        for (const order of ['first', 'second'] as const) {
          const [a, b] = order === 'first' ? [partners[label], ref('N')] : [ref('N'), partners[label]];
          const read = async (spelling: Spelling) => await parse(build(openapi, components(openapi, spelling), a, b));
          const [asUnion, asList] = [await read('union'), await read('list')];
          expect(whole(asUnion), `${site}, beside ${label}, declared ${order}`).toBe(whole(asList));
          if (label === CORE[0] && order === 'first') {
            const typed = whole(asUnion)
              .split('\n')
              .filter((line) => / N \| null|\(N \| null\)|<N \| null>/.test(line));
            issueRows.push(`${site}: ${typed.join(' / ')}`);
          }
        }
      }
    }
    // The line of each document that names the component: each named `Tag | null` in its place.
    expect(issueRows.join('\n')).toMatchInlineSnapshot(`
      "a component that extends another twice removed: PetOutput { name?: string, tag?: N | null, mid?: string }
      an inline \`allOf\` on a response body: ListPetsResponse { name?: string, tag?: N | null }
      an inline \`allOf\` on a request body: CreatePetRequest { name?: string, tag?: N | null }
      an inline \`allOf\` on a property: HolderPet { name?: string, tag?: N | null }
      array items two members declare: PetOutput { name?: string, tag?: (N | null)[] }
      map values two members declare: PetOutput { name?: string, tag?: Record<string, N | null> }
      a property two inline objects nest: PetOutputTag { inner?: N | null }"
    `);
  });

  it('a webhook payload that redeclares it', async () => {
    const payload = (schemas: Doc) =>
      document('3.1.0', {}, schemas, {
        webhooks: {
          petChanged: {
            post: {
              operationId: 'petChanged',
              requestBody: json(
                all(
                  { type: 'object', properties: { name: string, tag: anyOfNull('Tag') } },
                  { properties: { tag: ref('N') } },
                ),
              ),
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      });
    const fields = async (spelling: Spelling) => {
      const spec = await parse(payload(components('3.1.0', spelling)));
      const model = spec.models.find((m) => m.fields.some((f) => f.name === 'tag'));
      return `${model?.name} { ${fieldsOf(model)} }`;
    };
    expect(await fields('union')).toBe(await fields('list'));
    expect(await fields('union')).toMatchInlineSnapshot(`"PetChangedPayload { name?: string, tag?: N | null }"`);
  });
});

describe('#768 `bases` and `inheritedFrom`: what the component’s own model leaves different between its spellings', () => {
  // The model of `N` is not this fix's: spelled as a union it has no fields and no `bases` (the
  // reference to it carries the `null`), spelled as a type list it is `TagOutput`'s fields with `bases:
  // [TagOutput]`. What follows from the model differs with it, and is pinned here as it is. The first
  // row was `PetOutput bases []`: #793 reads the union through its variant where it types a field of
  // the model's own, so the base stays as it does over the type list.
  it('a field typed by the union component keeps the base its type-list spelling keeps (#793), and a minted model names what the wrapper wraps', async () => {
    const rows: Array<[string, unknown, unknown]> = [
      ['the issue', anyOfNull('Tag'), ref('N')],
      ['the `$ref` first', ref('N'), anyOfNull('Tag')],
      ['beside `$ref` Other', ref('Other'), ref('N')],
      ['two `$ref`s to nullable components', ref('NT'), ref('N')],
      ['beside an inline object', { type: 'object', properties: { extra: string } }, ref('N')],
    ];
    const lines: string[] = [];
    for (const [label, first, second] of rows) {
      for (const spelling of SPELLINGS) {
        const spec = await parse(redeclared('3.1.0', first, second, { schemas: components('3.1.0', spelling) }));
        lines.push(`${label}, ${spelling}: ${originsLine(spec)}`);
      }
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "the issue, union: N | null, PetOutput bases [Pet]
      the issue, list: N | null, PetOutput bases [Pet]
      the \`$ref\` first, union: N | null, PetOutput bases [Pet]
      the \`$ref\` first, list: N | null, PetOutput bases [Pet]
      beside \`$ref\` Other, union: PetOutputTag, PetOutput bases [Pet]; PetOutputTag bases [Other, TagOutput] { other?: string <from=Other>, label: string <from=TagOutput>, color: string <from=TagOutput> }
      beside \`$ref\` Other, list: PetOutputTag, PetOutput bases [Pet]; PetOutputTag bases [Other, N] { other?: string <from=Other>, label: string <from=N>, color: string <from=N> }
      two \`$ref\`s to nullable components, union: PetOutputTag | null, PetOutput bases [Pet]; PetOutputTag bases [Tag, TagOutput] { label: string, color: string <from=Tag> }
      two \`$ref\`s to nullable components, list: PetOutputTag | null, PetOutput bases [Pet]; PetOutputTag bases [Nt, N] { label: string, color: string <from=Nt> }
      beside an inline object, union: PetOutputTag, PetOutput bases [Pet]; PetOutputTag bases [TagOutput] { extra?: string, label: string <from=TagOutput>, color: string <from=TagOutput> }
      beside an inline object, list: PetOutputTag, PetOutput bases [Pet]; PetOutputTag bases [N] { extra?: string, label: string <from=N>, color: string <from=N> }"
    `);
  });

  it('`oagen diff` between the two spellings reports the component’s own model, and nothing for the field', async () => {
    const docs = (spelling: Spelling) =>
      redeclared('3.1.0', spelling === 'union' ? anyOfNull('Tag') : list('3.1.0', 'Tag'), ref('N'), {
        schemas: components('3.1.0', spelling),
      });
    const [asUnion, asList] = [await parse(docs('union')), await parse(docs('list'))];
    const changed = (from: ApiSpec, to: ApiSpec): string[] =>
      diffSpecs(from, to).changes.map((change) => (change as { name?: string; modelName?: string }).name ?? '');
    // As between the two documents that declare the property once: `N` and `Nt` themselves.
    expect(changed(asUnion, asList)).toEqual(['N', 'Nt']);
    expect(changed(asList, asUnion)).toEqual(['N', 'Nt']);
  });
});

describe('#768 a component the walks do not follow, and a pair that does not move', () => {
  /** Components that are no nullable wrapper around an object, or that the readers read otherwise. */
  const still: Record<string, unknown> = {
    'a union of two object variants and `null`': { anyOf: [ref('TagOutput'), ref('Other'), nul] },
    'a union of two object variants': { oneOf: [ref('TagOutput'), ref('Other')] },
    'a union of one variant and no `null`': { anyOf: [ref('TagOutput')] },
    'a primitive and `null`': { anyOf: [string, nul] },
    'an enum and `null`': { anyOf: [{ type: 'string', enum: ['a', 'b'] }, nul] },
    'a `$ref` to an enum component and `null`': { anyOf: [ref('Kind'), nul] },
    'a union of string consts and `null`': { oneOf: [{ const: 'a' }, { const: 'b' }, nul] },
    'a map': { type: 'object', additionalProperties: ref('TagOutput') },
    'a nullable map': { type: ['object', 'null'], additionalProperties: ref('TagOutput') },
    'an enum': { type: 'string', enum: ['a', 'b'] },
    'a primitive': string,
    'a type list of several names beside the union': {
      type: ['object', 'string', 'null'],
      anyOf: [ref('TagOutput'), nul],
    },
    '`true`': true,
    '`{}`': {},
  };
  const schemasOf = (N: unknown): Doc => ({ ...tags, Kind: { type: 'string', enum: ['a', 'b'] }, N });

  it('keeps the first declaration, the field the base’s, in either member order', async () => {
    const lines: string[] = [];
    for (const [label, component] of Object.entries(still)) {
      const schemas = schemasOf(component);
      const forth = await parse(redeclared('3.1.0', anyOfNull('Tag'), ref('N'), { schemas }));
      const back = await parse(redeclared('3.1.0', ref('N'), ref('Tag'), { schemas }));
      for (const spec of [forth, back]) expect(fieldOf(spec, 'PetOutput', 'tag')?.inheritedFrom, label).toBeDefined();
      lines.push(`${label}: ${tagLine(forth)} / ${tagLine(back)}`);
    }
    // All as before: the first declaration, whatever the second.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a union of two object variants and \`null\`: Tag | null / N | null
      a union of two object variants: Tag | null / N
      a union of one variant and no \`null\`: Tag | null / N
      a primitive and \`null\`: Tag | null / string | null
      an enum and \`null\`: Tag | null / N | null
      a \`$ref\` to an enum component and \`null\`: Tag | null / Kind | null
      a union of string consts and \`null\`: Tag | null / N | null
      a map: Tag | null / N
      a nullable map: Tag | null / N | null
      an enum: Tag | null / N
      a primitive: Tag | null / string
      a type list of several names beside the union: Tag | null / N | null
      \`true\`: Tag | null / unknown
      \`{}\`: Tag | null / unknown"
    `);
  });

  it('is asked of the two walks: `extendsComponent` and the `required` list beside the `$ref`', () => {
    const follows = (N: unknown): { extends: boolean; merges: boolean } =>
      within(schemasOf(N), () => ({
        extends: extendsComponent(at('N'), at('Tag')),
        merges: readInlineAllOf([at('N')], { allOf: [at('N')], required: ['label'] }) === 'merged',
      }));
    for (const [label, component] of Object.entries(still)) {
      // A map is an object whose `required` list a merge adds to, and no component a `Tag` is.
      expect(follows(component), label).toEqual({ extends: false, merges: false });
    }
    for (const openapi of VERSIONS) {
      for (const spelling of SPELLINGS) {
        expect(follows(components(openapi, spelling).N), `${openapi}, ${spelling}`).toEqual({
          extends: true,
          merges: true,
        });
      }
    }
    // A wrapper around a wrapper, an alias, and a wrapper the component writes as a member.
    expect(follows({ anyOf: [{ oneOf: [ref('TagOutput'), nul] }, nul] })).toEqual({ extends: true, merges: true });
    expect(follows(all({ anyOf: [ref('TagOutput'), nul] }, { description: 'A member.' }))).toEqual({
      extends: true,
      merges: true,
    });
    // An `allOf` beside the union that only annotates is part of the wrapper (#613); one that types the
    // schema makes the union a member of it, and the chain is the `allOf`'s.
    expect(follows({ allOf: [{ description: 'Annotated.' }], anyOf: [ref('TagOutput'), nul] })).toEqual({
      extends: true,
      merges: true,
    });
    expect(follows({ allOf: [ref('Other')], anyOf: [ref('TagOutput'), nul] })).toEqual({
      extends: false,
      merges: true,
    });
    // Never the other way round, and no component extends itself through its own wrapper.
    within(schemasOf(anyOfNull('TagOutput')), () => {
      expect(extendsComponent(at('Tag'), at('N'))).toBe(false);
      expect(extendsComponent(at('TagOutput'), at('N'))).toBe(false);
      expect(extendsComponent(at('N'), at('N'))).toBe(false);
      expect(extendsComponent(at('N'), at('TagOutput'))).toBe(true);
      expect(extendsComponent(at('N'), at('Other'))).toBe(false);
    });
  });

  it('ends on a wrapper that wraps itself, and on two that wrap each other', async () => {
    const loops: Record<string, Doc> = {
      'a wrapper around itself': { N: { anyOf: [ref('N'), nul] } },
      'two wrappers around each other': { N: { anyOf: [ref('M'), nul] }, M: { oneOf: [ref('N'), nul] } },
      'a wrapper around a component that composes it': {
        N: { anyOf: [ref('M'), nul] },
        M: all(ref('N'), { properties: { m: string } }),
      },
    };
    const lines: string[] = [];
    for (const [label, more] of Object.entries(loops)) {
      const schemas = { ...tags, ...more };
      within(schemas, () => {
        expect(extendsComponent(at('N'), at('Tag')), label).toBe(false);
        expect(extendsComponent(at('N'), at('N')), label).toBe(false);
      });
      const spec = await parse(redeclared('3.1.0', anyOfNull('Tag'), ref('N'), { schemas }));
      lines.push(`${label}: ${tagLine(spec)}`);
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a wrapper around itself: Tag | null
      two wrappers around each other: Tag | null
      a wrapper around a component that composes it: PetOutputTag | null; PetOutputTag { label?: string, color: string, m?: string }"
    `);
  });
});

describe('#768 components that reach what they wrap many ways are read once', () => {
  // A property redeclared as a `$ref` to the top of such a tower is conjoined now, so the step asks
  // what the `$ref` admits (`admittedTypeNames`) where it never did. That reading keeps its answer per
  // schema: it read the bottom twice per level, which the type-list spelling of the same tower, always
  // conjoined, did not come back from at forty levels.
  it.each(SPELLINGS)('a tower in which each component names the one before twice (%s)', async (spelling) => {
    const schemas: Doc = { T0: Tag };
    for (let k = 1; k <= 40; k++) {
      const twice = [ref(`T${k - 1}`), ref(`T${k - 1}`)];
      schemas[`T${k}`] = spelling === 'union' ? { anyOf: [all(...twice), nul] } : listOf('3.1.0', twice);
    }
    const narrowed = await parse(redeclared('3.1.0', anyOfNull('T0'), ref('T40'), { schemas }));
    expect(tagLine(narrowed)).toBe('T40 | null');
    const byHand = await parse(direct('3.1.0', all(ref('T0'), ref('T40')), { pet: ref('T0'), schemas }));
    expect(tagLine(byHand)).toBe('T40');
  });

  it.each(SPELLINGS)('reads the bottom of the tower as often at forty levels as at four (%s)', (spelling) => {
    // The bound is work, not time: how often the bottom component's `type` is read while the pair is
    // conjoined. Read once per path to it, that is 2^4 times at four levels, 2^16 at sixteen, and 2^40
    // at forty, which no machine comes back from.
    const reads = (height: number): number => {
      let count = 0;
      const bottom = Object.defineProperty({ properties: { label: string } }, 'type', {
        enumerable: true,
        get: () => {
          count++;
          return 'object';
        },
      });
      const schemas: Doc = { T0: bottom };
      for (let k = 1; k <= height; k++) {
        const twice = [ref(`T${k - 1}`), ref(`T${k - 1}`)];
        schemas[`T${k}`] = spelling === 'union' ? { anyOf: [all(...twice), nul] } : listOf('3.1.0', twice);
      }
      return within(schemas, () => {
        // Counted from here: what the extraction of the components read is not the pair's.
        count = 0;
        expect(combineDeclarations(anyOfNull('T0') as SchemaObject, at(`T${height}`))).toEqual({
          allOf: [at('T0'), at(`T${height}`)],
          type: ['object', 'null'],
        });
        return count;
      });
    };
    const low = reads(4);
    expect(low).toBeGreaterThan(0);
    // Asked first, so a reading that forgets its answer fails here, at 65,536 reads, not at a timeout.
    expect(reads(16)).toBeLessThanOrEqual(low * 4);
    expect(reads(40)).toBeLessThanOrEqual(low * 10);
  });

  it.each(SPELLINGS)('a chain of wrappers, and a lattice of diamonds (%s)', async (spelling) => {
    const wrap = (...members: unknown[]) =>
      spelling === 'union' ? { anyOf: [all(...members), nul] } : listOf('3.1.0', members);
    const chain: Doc = { T0: Tag };
    for (let k = 1; k <= 60; k++) chain[`T${k}`] = wrap(ref(`T${k - 1}`));
    expect(tagLine(await parse(redeclared('3.1.0', anyOfNull('T0'), ref('T60'), { schemas: chain })))).toBe(
      'T60 | null',
    );
    const lattice: Doc = { T0: Tag, U0: Tag };
    for (let k = 1; k <= 25; k++) {
      lattice[`T${k}`] = wrap(ref(`T${k - 1}`), ref(`U${k - 1}`));
      lattice[`U${k}`] = wrap(ref(`T${k - 1}`), ref(`U${k - 1}`));
    }
    expect(tagLine(await parse(redeclared('3.1.0', anyOfNull('T0'), ref('T25'), { schemas: lattice })))).toBe(
      'T25 | null',
    );
  });
});

describe('#768 an inline `allOf` that names a nullable union component, written by hand', () => {
  // The readers type the conjunction of two declarations as they type the same `allOf` written by hand,
  // so what they learn the hand-written `allOf` shows too: a `$ref` to a component the nullable union
  // component wraps, or that it extends, adds nothing beside the `$ref` to the union, and a `required`
  // list adds to the object the union wraps — as each did over the type-list spelling.
  const shapes = (openapi: Version): Record<string, unknown> => ({
    '`$ref` N': ref('N'),
    'allOf [N]': all(ref('N')),
    'allOf [Tag, N]': all(ref('Tag'), ref('N')),
    'allOf [N, Tag]': all(ref('N'), ref('Tag')),
    'object, allOf [Tag, N]': { type: 'object', ...all(ref('Tag'), ref('N')) },
    'nullable, allOf [Tag, N]': listOf(openapi, [ref('Tag'), ref('N')]),
    'nullable, allOf [TagOutput, N]': listOf(openapi, [ref('TagOutput'), ref('N')]),
    'nullable, allOf [TagFinal, N]': listOf(openapi, [ref('TagFinal'), ref('N')]),
    'nullable, allOf [NT, N]': listOf(openapi, [ref('NT'), ref('N')]),
    'nullable, allOf [Other, N]': listOf(openapi, [ref('Other'), ref('N')]),
    'allOf [N, N]': all(ref('N'), ref('N')),
    'allOf [N, an inline object]': all(ref('N'), { properties: { extra: string } }),
    'allOf [N], required [label]': { ...all(ref('N')), required: ['label'] },
    'allOf [N, { required: [color] }]': all(ref('N'), { required: ['color'] }),
    'allOf [{ oneOf: [N] }], required [label]': { ...all({ oneOf: [ref('N')] }), required: ['label'] },
    'allOf [N, { description }]': all(ref('N'), { description: 'Described.' }),
    'allOf [N, { minProperties: 1 }]': all(ref('N'), { minProperties: 1 }),
    'allOf [N, { not: null }]': all(ref('N'), { not: nul }),
    'allOf [Tag, N, { not: null }]': all(ref('Tag'), ref('N'), { not: nul }),
    'a union of [allOf [Tag, N], Other]': { oneOf: [all(ref('Tag'), ref('N')), ref('Other')] },
  });

  it('is typed as over the type-list spelling of the component, on a property', async () => {
    const lines: string[] = [];
    for (const openapi of VERSIONS) {
      for (const [shape, tag] of Object.entries(shapes(openapi))) {
        const read = async (spelling: Spelling) =>
          tagLine(await parse(direct(openapi, tag, { schemas: components(openapi, spelling) })));
        const asUnion = await read('union');
        expect(asUnion, `${openapi}, ${shape}`).toBe(await read('list'));
        if (openapi === '3.1.0') lines.push(`${shape}: ${asUnion}`);
      }
    }
    // Before, over the union spelling: `allOf [Tag, N]` and its three spellings below it were
    // `PetOutputTag { label: string, color: string }`, a copy of `TagOutput`, as were `[TagOutput, N]` and
    // `[N, N]`; the two `required` rows and the union of one were `N | null`, the list dropped; `[Tag,
    // N, { not }]` was `PetOutputTag`. The rest read as they did.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "\`$ref\` N: N | null
      allOf [N]: N | null
      allOf [Tag, N]: N
      allOf [N, Tag]: N
      object, allOf [Tag, N]: N
      nullable, allOf [Tag, N]: N | null
      nullable, allOf [TagOutput, N]: N | null
      nullable, allOf [TagFinal, N]: PetOutputTag | null; PetOutputTag { label: string, color: string, final?: boolean }
      nullable, allOf [NT, N]: PetOutputTag | null; PetOutputTag { label: string, color: string }
      nullable, allOf [Other, N]: PetOutputTag | null; PetOutputTag { other?: string, label: string, color: string }
      allOf [N, N]: N | null
      allOf [N, an inline object]: PetOutputTag; PetOutputTag { label: string, color: string, extra?: string }
      allOf [N], required [label]: PetOutputTag | null; PetOutputTag { label: string, color: string }
      allOf [N, { required: [color] }]: PetOutputTag | null; PetOutputTag { label: string, color: string }
      allOf [{ oneOf: [N] }], required [label]: PetOutputTag; PetOutputTag { label: string, color?: string }
      allOf [N, { description }]: N | null <description="Described.">
      allOf [N, { minProperties: 1 }]: N | null <constraints={"minProperties":1}>
      allOf [N, { not: null }]: N
      allOf [Tag, N, { not: null }]: N
      a union of [allOf [Tag, N], Other]: (N | Other)"
    `);
  });

  it.each(VERSIONS)(
    'wherever it is written: array items, map values, a body, a component (OpenAPI %s)',
    async (openapi) => {
      type Site = (openapi: Version, schemas: Doc, schema: unknown) => unknown;
      const sites: Record<string, Site> = {
        'array items': (openapi, schemas, schema) => direct(openapi, arr(schema), { schemas }),
        'map values': (openapi, schemas, schema) =>
          direct(openapi, { type: 'object', additionalProperties: schema }, { schemas }),
        'a response body': (openapi, schemas, schema) => document(openapi, get('/pets', 'listPets', schema), schemas),
        'a request body': (openapi, schemas, schema) =>
          document(
            openapi,
            {
              '/pets': {
                post: {
                  operationId: 'createPet',
                  requestBody: json(schema),
                  responses: { '204': { description: 'Done' } },
                },
              },
            },
            schemas,
          ),
        'a component': (openapi, schemas, schema) =>
          document(openapi, get('/pets', 'listPets', ref('Made')), { ...schemas, Made: schema }),
        'a component that extends it': (openapi, schemas, schema) =>
          document(openapi, get('/pets', 'listPets', ref('Sub')), {
            ...schemas,
            Made: schema,
            Sub: all(ref('Made'), { properties: { sub: string } }),
          }),
      };
      const whole = (spec: ApiSpec): string =>
        [
          ...spec.models.filter((m) => !['N', 'Nt'].includes(m.name)).map((m) => `${m.name} { ${fieldsOf(m)} }`),
          ...spec.services.flatMap((service) =>
            service.operations.map(
              (op) => `${op.name}: ${op.requestBody ? `${typeOf(op.requestBody)} -> ` : ''}${typeOf(op.response)}`,
            ),
          ),
        ].join('\n');
      for (const [shape, schema] of Object.entries(shapes(openapi))) {
        for (const [site, build] of Object.entries(sites)) {
          const read = async (spelling: Spelling) =>
            whole(await parse(build(openapi, components(openapi, spelling), schema)));
          expect(await read('union'), `${shape}, ${site}`).toBe(await read('list'));
        }
      }
      // A response body written `allOf: [Tag, N]` is the reference, and the `required` list a model.
      const body = async (schema: unknown) => {
        const spec = await parse(document(openapi, get('/pets', 'listPets', schema), components(openapi, 'union')));
        return whole(spec).split('\n').slice(4).join(' / ');
      };
      expect(await body(all(ref('Tag'), ref('N')))).toMatchInlineSnapshot(`"listPets: N"`);
      expect(await body({ ...all(ref('N')), required: ['label'] })).toMatchInlineSnapshot(
        `"ListPetsResponse { label: string, color: string } / listPets: ListPetsResponse | null"`,
      );
    },
  );

  it('a component composed of the `$ref` keeps the model it was, every `$ref` among its `bases`', async () => {
    // A component's own `allOf` composes its model and is read as it was (#733): no member is left out.
    const spec = await parse(
      document('3.1.0', get('/pets', 'listPets', ref('Made')), {
        ...components('3.1.0', 'union'),
        Made: all(ref('Tag'), ref('N')),
      }),
    );
    const made = modelOf(spec, 'Made');
    expect(`${fieldsOf(made)}; bases [${(made?.bases ?? []).map(typeOf).join(', ')}]`).toMatchInlineSnapshot(
      `"label: string, color: string; bases [Tag, TagOutput]"`,
    );
  });
});

describe('#768 a property redeclared as a `$ref` to an array component', () => {
  const TagOutputList = arr(ref('TagOutput'));
  const lists = { ...tags, TagOutputList, TagList: arr(ref('Tag')) };

  it('the issue’s documents: the array the `$ref` names, as the `$ref` alone and as the array written in its place', async () => {
    const docs: Record<string, unknown> = {
      'array.json': redeclared('3.1.0', arr(ref('Tag')), ref('TagOutputList'), { schemas: lists }),
      'array-direct.json': direct('3.1.0', ref('TagOutputList'), { pet: arr(ref('Tag')), schemas: lists }),
      'array-inline.json': redeclared('3.1.0', arr(ref('Tag')), arr(ref('TagOutput')), { schemas: lists }),
    };
    const lines: string[] = [];
    for (const [name, doc] of Object.entries(docs)) lines.push(`${name} ${script(await parse(doc))}`);
    // `array.json` was `name?: string, tag?: Tag[]`.
    expect(lines.join('\n')).toBe(
      [
        'array.json name?: string, tag?: TagOutput[]',
        'array-direct.json name?: string, tag?: TagOutput[]',
        'array-inline.json name?: string, tag?: TagOutput[]',
      ].join('\n'),
    );
    // `oagen diff` between `array.json` and `array-direct.json` exited 2 in both directions.
    await expectNoDiff(docs['array.json'], docs['array-direct.json']);
    await expectNoDiff(docs['array.json'], docs['array-inline.json']);
    for (const openapi of VERSIONS) {
      const narrowed = redeclared(openapi, arr(ref('Tag')), ref('TagOutputList'), { schemas: lists });
      await expectNoDiff(narrowed, direct(openapi, ref('TagOutputList'), { pet: arr(ref('Tag')), schemas: lists }));
    }
  });

  /** Each array component, how the declaration names it, and the same array written in the `$ref`'s place. */
  const named: Record<string, { L: Doc; more?: Doc; declaration?: unknown; inPlace?: unknown }> = {
    'items a `$ref`': { L: arr(ref('TagOutput')) },
    'items a primitive': { L: arr(string) },
    'items an inline object': { L: arr({ type: 'object', properties: { id: string } }) },
    'nullable by a type list': { L: { type: ['array', 'null'], items: ref('TagOutput') } },
    'nullable by `anyOf`': { L: { anyOf: [arr(ref('TagOutput')), nul] } },
    'with `minItems` and a `description`': { L: arr(ref('TagOutput'), { minItems: 2, description: 'The list.' }) },
    'with keywords beside the `$ref`': {
      L: arr(ref('TagOutput'), { minItems: 2, description: 'The list.' }),
      declaration: ref('L', { description: 'Beside.', maxItems: 9, deprecated: true }),
      inPlace: arr(ref('TagOutput'), { minItems: 2, description: 'Beside.', maxItems: 9, deprecated: true }),
    },
    'through an alias': { L: arr(ref('TagOutput')), more: { LAlias: ref('L') }, declaration: ref('LAlias') },
    'through an `allOf` alias': {
      L: arr(ref('TagOutput')),
      more: { LAlias: all(ref('L')) },
      declaration: ref('LAlias'),
    },
    'through a nullable alias': {
      L: arr(ref('TagOutput')),
      more: { LAlias: { anyOf: [ref('L'), nul] } },
      declaration: ref('LAlias'),
      inPlace: { anyOf: [arr(ref('TagOutput')), nul] },
    },
    'through a JSON Pointer': {
      L: arr(ref('TagOutput')),
      more: { Holder: { type: 'object', properties: { list: arr(ref('TagOutput')) } } },
      declaration: pointer('Holder/properties/list'),
    },
    'under a nullable union written on the property': {
      L: arr(ref('TagOutput')),
      declaration: { anyOf: [ref('L'), nul] },
      inPlace: { anyOf: [arr(ref('TagOutput')), nul] },
    },
    'under an `allOf` of one written on the property': {
      L: arr(ref('TagOutput')),
      declaration: all(ref('L')),
      inPlace: all(arr(ref('TagOutput'))),
    },
  };
  const partners: Record<string, unknown> = {
    'an array of Tag': arr(ref('Tag')),
    'a nullable array of Tag': { type: ['array', 'null'], items: ref('Tag') },
    'an array of Tag with `minItems: 1` and a `description`': arr(ref('Tag'), { minItems: 1, description: 'Partner.' }),
    'an array of strings': arr(string),
    'an array of inline objects': arr({ type: 'object', properties: { extra: string } }),
    'an array with no `items`': { type: 'array' },
    'a `$ref` to another array component, of Tag': ref('L2'),
  };

  it('is conjoined as the array written in its place, beside every array, in either member order', async () => {
    const lines: string[] = [];
    for (const [label, { L, more = {}, declaration = ref('L'), inPlace }] of Object.entries(named)) {
      const schemas = { ...tags, L, L2: arr(ref('Tag')), ...more };
      for (const [name, partner] of Object.entries(partners)) {
        const written = name.startsWith('a `$ref` to another') ? arr(ref('Tag')) : partner;
        const read = async (first: unknown, second: unknown) =>
          tagLine(await parse(redeclared('3.1.0', first, second, { schemas })));
        const forth = await read(partner, declaration);
        const back = await read(declaration, partner);
        expect(forth, `${label}, after ${name}`).toBe(await read(written, inPlace ?? L));
        expect(back, `${label}, before ${name}`).toBe(await read(inPlace ?? L, written));
        if (name === 'an array of Tag' || name === 'a nullable array of Tag')
          lines.push(`${label}, ${name}: ${forth} / ${back}`);
      }
    }
    // Each line: the array declared first / the `$ref` declared first. Before, each kept the first: `Tag[]`
    // or `Tag[] | null` with the array first, and what the `$ref` alone is with the `$ref` first.
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "items a \`$ref\`, an array of Tag: TagOutput[] / TagOutput[]
      items a \`$ref\`, a nullable array of Tag: TagOutput[] / TagOutput[]
      items a primitive, an array of Tag: Tag[] / string[]
      items a primitive, a nullable array of Tag: Tag[] / string[]
      items an inline object, an array of Tag: PetOutputTag[]; PetOutputTag { label?: string, color: string, id?: string } / PetOutputTag[]; PetOutputTag { id?: string, label?: string, color: string }
      items an inline object, a nullable array of Tag: PetOutputTag[]; PetOutputTag { label?: string, color: string, id?: string } / PetOutputTag[]; PetOutputTag { id?: string, label?: string, color: string }
      nullable by a type list, an array of Tag: TagOutput[] / TagOutput[]
      nullable by a type list, a nullable array of Tag: TagOutput[] | null / TagOutput[] | null
      nullable by \`anyOf\`, an array of Tag: TagOutput[] / TagOutput[]
      nullable by \`anyOf\`, a nullable array of Tag: TagOutput[] | null / TagOutput[] | null
      with \`minItems\` and a \`description\`, an array of Tag: TagOutput[] <description="The list." constraints={"minItems":2}> / TagOutput[] <description="The list." constraints={"minItems":2}>
      with \`minItems\` and a \`description\`, a nullable array of Tag: TagOutput[] <description="The list." constraints={"minItems":2}> / TagOutput[] <description="The list." constraints={"minItems":2}>
      with keywords beside the \`$ref\`, an array of Tag: TagOutput[] <description="Beside." deprecated=true constraints={"minItems":2,"maxItems":9}> / TagOutput[] <description="Beside." deprecated=true constraints={"minItems":2,"maxItems":9}>
      with keywords beside the \`$ref\`, a nullable array of Tag: TagOutput[] <description="Beside." deprecated=true constraints={"minItems":2,"maxItems":9}> / TagOutput[] <description="Beside." deprecated=true constraints={"minItems":2,"maxItems":9}>
      through an alias, an array of Tag: TagOutput[] / TagOutput[]
      through an alias, a nullable array of Tag: TagOutput[] / TagOutput[]
      through an \`allOf\` alias, an array of Tag: TagOutput[] / TagOutput[]
      through an \`allOf\` alias, a nullable array of Tag: TagOutput[] / TagOutput[]
      through a nullable alias, an array of Tag: TagOutput[] / TagOutput[]
      through a nullable alias, a nullable array of Tag: TagOutput[] | null / TagOutput[] | null
      through a JSON Pointer, an array of Tag: TagOutput[] / TagOutput[]
      through a JSON Pointer, a nullable array of Tag: TagOutput[] / TagOutput[]
      under a nullable union written on the property, an array of Tag: TagOutput[] / TagOutput[]
      under a nullable union written on the property, a nullable array of Tag: TagOutput[] | null / TagOutput[] | null
      under an \`allOf\` of one written on the property, an array of Tag: TagOutput[] / TagOutput[]
      under an \`allOf\` of one written on the property, a nullable array of Tag: TagOutput[] / TagOutput[]"
    `);
  });

  it('carries the component’s own text and limits as the array written in its place does, the later’s over the earlier’s', async () => {
    const schemas = { ...tags, L: arr(ref('TagOutput'), { minItems: 2, description: 'The list.' }) };
    const partner = arr(ref('Tag'), { minItems: 1, description: 'Partner.', maxItems: 5 });
    const read = async (first: unknown, second: unknown) =>
      tagLine(await parse(redeclared('3.1.0', first, second, { schemas })));
    expect(await read(partner, ref('L'))).toMatchInlineSnapshot(
      `"TagOutput[] <description="The list." constraints={"minItems":2,"maxItems":5}>"`,
    );
    expect(await read(ref('L'), partner)).toMatchInlineSnapshot(
      `"TagOutput[] <description="Partner." constraints={"minItems":1,"maxItems":5}>"`,
    );
    // What the declaration writes beside its `$ref` is its own, over the component's.
    const beside = ref('L', { description: 'Every tag.', maxItems: 9 });
    expect(await read(arr(ref('Tag')), beside)).toMatchInlineSnapshot(
      `"TagOutput[] <description="Every tag." constraints={"minItems":2,"maxItems":9}>"`,
    );
    expect(await read(arr(ref('Tag')), beside)).toBe(tagLine(await parse(direct('3.1.0', beside, { schemas }))));
  });

  it('admits `null` exactly when both declarations do (#770), however each names or writes its array', async () => {
    const schemas = {
      ...tags,
      L: arr(ref('TagOutput')),
      MaybeL: { type: ['array', 'null'], items: ref('TagOutput') },
      MaybeLUnion: { anyOf: [ref('L'), nul] },
    };
    const declarations: Record<string, [unknown, boolean]> = {
      'a plain array': [arr(ref('Tag')), false],
      'a nullable array': [{ type: ['array', 'null'], items: ref('Tag') }, true],
      'a `$ref` to an array component': [ref('L'), false],
      'a `$ref` to a nullable array component': [ref('MaybeL'), true],
      'a `$ref` to a nullable alias of one': [ref('MaybeLUnion'), true],
      'a nullable union around the `$ref`': [{ anyOf: [ref('L'), nul] }, true],
    };
    for (const [a, [first, firstNull]] of Object.entries(declarations)) {
      for (const [b, [second, secondNull]] of Object.entries(declarations)) {
        const spec = await parse(redeclared('3.1.0', first, second, { schemas }));
        const nullable = fieldOf(spec, 'PetOutput', 'tag')?.type.kind === 'nullable';
        expect(nullable, `${a}, then ${b}`).toBe(firstNull && secondNull);
      }
    }
  });

  it('keeps the first where two declarations name one array, the field still the base’s', async () => {
    const schemas = {
      ...tags,
      L: arr({ type: 'object', properties: { id: string } }),
      LAlias: ref('L'),
      MaybeL: { anyOf: [ref('L'), nul] },
    };
    const rows: Array<[string, unknown, unknown]> = [
      ['the same `$ref` twice', ref('L'), ref('L')],
      ['the `$ref` and an alias of it', ref('L'), ref('LAlias')],
      ['an alias and the `$ref`', ref('LAlias'), ref('L')],
      ['a nullable union around the `$ref`, twice', { anyOf: [ref('L'), nul] }, { anyOf: [ref('L'), nul] }],
      ['the `$ref`, then a nullable alias of it', ref('L'), ref('MaybeL')],
      // The first admits a `null` the second rejects: the conjunction says so, and is the model's own.
      ['a nullable alias of it, then the `$ref`', ref('MaybeL'), ref('L')],
    ];
    const lines: string[] = [];
    for (const [label, first, second] of rows) {
      const spec = await parse(redeclared('3.1.0', first, second, { schemas }));
      lines.push(`${label}: ${originsLine(spec)}`);
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "the same \`$ref\` twice: LItem[] <from=Pet>, PetOutput bases [Pet]
      the \`$ref\` and an alias of it: LItem[] <from=Pet>, PetOutput bases [Pet]
      an alias and the \`$ref\`: LItem[] <from=Pet>, PetOutput bases [Pet]
      a nullable union around the \`$ref\`, twice: LItem[] | null <from=Pet>, PetOutput bases [Pet]
      the \`$ref\`, then a nullable alias of it: LItem[] <from=Pet>, PetOutput bases [Pet]
      a nullable alias of it, then the \`$ref\`: PetOutputTag[], PetOutput bases [Pet]; PetOutputTag bases [] { id?: string }"
    `);
  });

  it('follows no `$ref` to what is no array component, and conjoins no array with what is none', async () => {
    const notArrays: Record<string, unknown> = {
      'a type list naming `array` and `string`': { type: ['array', 'string'], items: ref('TagOutput') },
      'a map': { type: 'object', additionalProperties: ref('TagOutput') },
      'an enum': { type: 'string', enum: ['a'] },
      'an object': { type: 'object', properties: { id: string } },
    };
    const lines: string[] = [];
    for (const [label, L] of Object.entries(notArrays)) {
      const schemas = { ...tags, L };
      const forth = await parse(redeclared('3.1.0', arr(ref('Tag')), ref('L'), { schemas }));
      const back = await parse(redeclared('3.1.0', ref('L'), arr(ref('Tag')), { schemas }));
      for (const spec of [forth, back]) expect(fieldOf(spec, 'PetOutput', 'tag')?.inheritedFrom, label).toBeDefined();
      lines.push(`${label}: ${tagLine(forth)} / ${tagLine(back)}`);
    }
    // workos/oagen#866: 'an array that declares no `items`' was a row of the list above, `Tag[] / L`, with `L`
    // a fieldless model. It is an array component now, as `{ type: 'array', items: {} }` is, so the `$ref` to
    // it is followed and the pair is conjoined as two arrays are.
    for (const [label, L] of Object.entries({
      'an array that declares no `items`': { type: 'array' },
      'an array that declares `items: {}`': { type: 'array', items: {} },
    })) {
      const bare = { ...tags, L };
      const forth = await parse(redeclared('3.1.0', arr(ref('Tag')), ref('L'), { schemas: bare }));
      const back = await parse(redeclared('3.1.0', ref('L'), arr(ref('Tag')), { schemas: bare }));
      lines.push(`${label}: ${originsLine(forth)} / ${originsLine(back)}`);
    }
    // A `$ref` to an array component beside what is no array keeps the first too.
    const schemas = { ...tags, L: arr(ref('TagOutput')) };
    for (const [label, other] of Object.entries({
      '`$ref` Tag': ref('Tag'),
      'a string': string,
      'a map': { type: 'object', additionalProperties: string },
    })) {
      const forth = await parse(redeclared('3.1.0', other, ref('L'), { schemas }));
      const back = await parse(redeclared('3.1.0', ref('L'), other, { schemas }));
      lines.push(`an array component beside ${label}: ${tagLine(forth)} / ${tagLine(back)}`);
    }
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a type list naming \`array\` and \`string\`: Tag[] / (TagOutput[] | string)
      a map: Tag[] / L
      an enum: Tag[] / L
      an object: Tag[] / L
      an array that declares no \`items\`: Tag[], PetOutput bases [Pet] / Tag[], PetOutput bases []
      an array that declares \`items: {}\`: Tag[], PetOutput bases [Pet] / Tag[], PetOutput bases []
      an array component beside \`$ref\` Tag: Tag / TagOutput[]
      an array component beside a string: string / TagOutput[]
      an array component beside a map: Record<string, string> / TagOutput[]"
    `);
  });

  describe('an array that comes back to itself under its own items', () => {
    // Greptile, #784 review: the `$ref` was followed whatever its array held, so two `$ref`s to arrays
    // that each hold themselves conjoined their items without end (`Maximum call stack size exceeded`),
    // where the pair kept the first. Such an array has no end to write in the `$ref`'s place, and names
    // no array to conjoin.
    const obj = (properties: Doc) => ({ type: 'object', properties });
    const loops: Doc = {
      ...tags,
      L1: arr(ref('L1')),
      L2: arr(ref('L2')),
      M1: arr(ref('M2')),
      M2: arr(ref('M1')),
      Hop: arr(arr(ref('Hop'))),
      MaybeLoop: { type: ['array', 'null'], items: ref('MaybeLoop') },
      WrappedLoop: { anyOf: [arr(ref('WrappedLoop')), nul] },
      AliasLoop: arr(ref('AliasOfLoop')),
      AliasOfLoop: ref('AliasLoop'),
      Tree: arr(obj({ children: ref('Tree'), name: string })),
      Forest: arr(obj({ children: ref('Forest'), label: string })),
      Mapped: arr({ type: 'object', additionalProperties: ref('Mapped') }),
      Mapped2: arr({ type: 'object', additionalProperties: ref('Mapped2') }),
      Deep: arr(obj({ kids: arr(ref('Deep')), a: string })),
      Deep2: arr(obj({ kids: arr(ref('Deep2')), b: string })),
      Cross: arr(obj({ children: ref('Cross2'), a: string })),
      Cross2: arr(obj({ children: ref('Cross'), b: string })),
      // Arrays that end, around ones that do not.
      Into: arr(ref('L1')),
      Into2: arr(ref('L2')),
      Outer: arr(obj({ trees: ref('Tree'), o: string })),
      Outer2: arr(obj({ trees: ref('Forest'), p: string })),
      // An array of a model that leads back to the array is no loop here: a `$ref` to a model is never opened.
      Teams: arr(ref('Team')),
      Team: obj({ id: string, owner: obj({ teams: ref('Teams') }) }),
    };
    const read = async (first: unknown, second: unknown): Promise<string> =>
      originsLine(await parse(redeclared('3.1.0', first, second, { schemas: loops })));

    it('keeps the first, the field still the base’s, whatever the other array is', async () => {
      const pairs: Array<[string, unknown, unknown]> = [
        ['two arrays of themselves (Greptile)', ref('L1'), ref('L2')],
        ['two arrays of each other', ref('M1'), ref('M2')],
        ['an array of itself, and of arrays of itself written in place', ref('L1'), ref('Hop')],
        ['two nullable arrays of themselves', ref('MaybeLoop'), ref('WrappedLoop')],
        ['an array of an alias of itself', ref('AliasLoop'), ref('L1')],
        ['an array of itself, and an array that ends', ref('L1'), arr(arr(ref('Tag')))],
        ['two that hold themselves in a property of their items', ref('Tree'), ref('Forest')],
        ['one such, and an array of objects that ends', ref('Tree'), arr(obj({ extra: string }))],
        ['two that hold themselves in the values of a map', ref('Mapped'), ref('Mapped2')],
        ['two that hold themselves in an array a property writes', ref('Deep'), ref('Deep2')],
        ['two that each hold the other', ref('Cross'), ref('Cross2')],
      ];
      const lines: string[] = [];
      for (const [label, first, second] of pairs) {
        const [forth, back] = [await read(first, second), await read(second, first)];
        for (const line of [forth, back]) expect(line, label).toContain('<from=Pet>');
        lines.push(`${label}: ${forth} / ${back}`);
      }
      // Each line: declared in the order named / in the other. All as before.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
        "two arrays of themselves (Greptile): unknown[] <from=Pet>, PetOutput bases [Pet] / unknown[] <from=Pet>, PetOutput bases [Pet]
        two arrays of each other: unknown[][] <from=Pet>, PetOutput bases [Pet] / unknown[][] <from=Pet>, PetOutput bases [Pet]
        an array of itself, and of arrays of itself written in place: unknown[] <from=Pet>, PetOutput bases [Pet] / unknown[][] <from=Pet>, PetOutput bases [Pet]
        two nullable arrays of themselves: unknown[] | null <from=Pet>, PetOutput bases [Pet] / unknown[] | null <from=Pet>, PetOutput bases [Pet]
        an array of an alias of itself: unknown[] <from=Pet>, PetOutput bases [Pet] / unknown[] <from=Pet>, PetOutput bases [Pet]
        an array of itself, and an array that ends: unknown[] <from=Pet>, PetOutput bases [Pet] / Tag[][] <from=Pet>, PetOutput bases [Pet]
        two that hold themselves in a property of their items: TreeItem[] <from=Pet>, PetOutput bases [Pet] / ForestItem[] <from=Pet>, PetOutput bases [Pet]
        one such, and an array of objects that ends: TreeItem[] <from=Pet>, PetOutput bases [Pet] / PetOutputTag[] <from=Pet>, PetOutput bases [Pet]; PetOutputTag bases [] { extra?: string }
        two that hold themselves in the values of a map: Record<string, unknown>[] <from=Pet>, PetOutput bases [Pet] / Record<string, unknown>[] <from=Pet>, PetOutput bases [Pet]
        two that hold themselves in an array a property writes: DeepItem[] <from=Pet>, PetOutput bases [Pet] / Deep2Item[] <from=Pet>, PetOutput bases [Pet]
        two that each hold the other: CrossItem[] <from=Pet>, PetOutput bases [Pet] / Cross2Item[] <from=Pet>, PetOutput bases [Pet]"
      `);
    });

    it('is conjoined around: an array that ends, whose items hold one that does not', async () => {
      const inPlace = async (first: unknown, second: unknown): Promise<string> =>
        tagLine(await parse(redeclared('3.1.0', first, second, { schemas: loops })));
      // As the same arrays written in place: the pair inside keeps the first.
      expect(await inPlace(ref('Into'), ref('Into2'))).toBe(await inPlace(loops.Into, loops.Into2));
      expect(await inPlace(ref('Outer'), ref('Outer2'))).toBe(await inPlace(loops.Outer, loops.Outer2));
      expect(await inPlace(ref('Outer'), ref('Outer2'))).toMatchInlineSnapshot(
        `"PetOutputTag[]; PetOutputTag { trees?: TreeItem[], o?: string, p?: string }"`,
      );
      // And an array of a model that leads back to it conjoins as any other.
      expect(await inPlace(arr(obj({ id: string, extra: string })), ref('Teams'))).toMatchInlineSnapshot(
        `"PetOutputTag[]; PetOutputTag { id?: string, extra?: string, owner?: TeamOwner }"`,
      );
    });

    it('`namedArraySchemaOf` names none of them', () => {
      within(loops, () => {
        for (const name of [
          'L1',
          'M1',
          'M2',
          'Hop',
          'MaybeLoop',
          'WrappedLoop',
          'AliasLoop',
          'Tree',
          'Mapped',
          'Deep',
          'Cross',
        ]) {
          expect(namedArraySchemaOf(at(name)), name).toBeUndefined();
          expect(namedArraySchemaOf({ anyOf: [at(name), nul] } as SchemaObject), name).toBeUndefined();
        }
        for (const name of ['Into', 'Outer', 'Teams']) expect(namedArraySchemaOf(at(name)), name).toBeDefined();
      });
    });
  });

  it('`namedArraySchemaOf`: the array a `$ref` leads to, read from the document alone', () => {
    const schemas: Doc = {
      ...tags,
      L: arr(ref('Tag')),
      LAlias: ref('L'),
      LAliasAlias: all(ref('LAlias')),
      MaybeL: { type: ['array', 'null'], items: ref('Tag') },
      Holder: { type: 'object', properties: { list: arr(string) } },
      Empty: { type: 'array' },
      Multi: { type: ['array', 'string'], items: string },
      LoopA: ref('LoopB'),
      LoopB: ref('LoopA'),
      Anything: true,
    };
    const names = (declaration: unknown): unknown => namedArraySchemaOf(declaration as SchemaObject)?.items;
    const outside = names(at('L'));
    within(schemas, () => {
      for (const declaration of [
        at('L'),
        at('LAlias'),
        at('LAliasAlias'),
        at('MaybeL'),
        { anyOf: [at('L'), nul] },
        all(at('L')),
      ]) {
        expect(names(declaration), JSON.stringify(declaration)).toEqual(ref('Tag'));
      }
      expect(names(pointer('Holder/properties/list'))).toEqual(string);
      // An array written in place is `arraySchemaOf`'s; a `$ref` that leads to no array names none.
      for (const declaration of [
        arr(ref('Tag')),
        at('Tag'),
        at('Empty'),
        at('Multi'),
        at('LoopA'),
        at('Anything'),
        at('Missing'),
        { $ref: 5 },
        true,
        {},
      ]) {
        expect(names(declaration), JSON.stringify(declaration)).toBeUndefined();
      }
    });
    // Outside a parse there is no document to read.
    expect(outside).toBeUndefined();
  });
});

describe('#768 `combineDeclarations`: the conjunction it writes', () => {
  const schemas: Doc = {
    ...tags,
    N: anyOfNull('TagOutput'),
    NT: anyOfNull('Tag'),
    L: arr(ref('TagOutput'), { minItems: 2 }),
  };

  it('holds the `$ref` to the nullable union component as a part, typed nullable exactly when both admit `null`', () => {
    within(schemas, () => {
      expect(combineDeclarations(anyOfNull('Tag'), at('N'))).toEqual({
        allOf: [at('Tag'), at('N')],
        type: ['object', 'null'],
      });
      expect(combineDeclarations(at('Tag'), at('N'))).toEqual({ allOf: [at('Tag'), at('N')], type: 'object' });
      expect(combineDeclarations(at('N'), at('Other'))).toEqual({ allOf: [at('N'), at('Other')], type: 'object' });
      expect(combineDeclarations(at('NT'), at('N'))).toEqual({ allOf: [at('NT'), at('N')], type: ['object', 'null'] });
      // What is written beside the `$ref` rides on the conjunction, as any declaration's keywords do.
      const beside = { ...at('N'), description: 'Beside.', minProperties: 1 } as SchemaObject;
      expect(combineDeclarations(at('Tag'), beside)).toEqual({
        description: 'Beside.',
        minProperties: 1,
        allOf: [at('Tag'), beside],
        type: 'object',
      });
    });
  });

  it('is the array the `$ref` names, its items combined with the other’s', () => {
    within(schemas, () => {
      expect(combineDeclarations(arr(at('Tag')), at('L'))).toEqual({
        type: 'array',
        minItems: 2,
        items: { allOf: [at('Tag'), at('TagOutput')], type: 'object' },
      });
      expect(combineDeclarations(at('L'), { type: ['array', 'null'], items: at('Tag') } as SchemaObject)).toEqual({
        type: 'array',
        minItems: 2,
        items: { allOf: [at('TagOutput'), at('Tag')], type: 'object' },
      });
    });
  });

  it('returns the first declaration itself where the second adds nothing to it', () => {
    within(schemas, () => {
      const [n, l] = [at('N'), at('L')];
      expect(combineDeclarations(n, at('N'))).toBe(n);
      expect(combineDeclarations(l, at('L'))).toBe(l);
      // And the same object for the same two declarations, however often they are combined.
      const [first, second] = [anyOfNull('Tag') as SchemaObject, at('N')];
      expect(combineDeclarations(first, second)).toBe(combineDeclarations(first, second));
    });
  });
});

describe('#768 a document that parsed still parses', () => {
  /** Declarations that describe an object, or are an array, and hold a value the readers of a conjunction cannot read. */
  const unreadable: ReadonlyArray<readonly [string, unknown]> = [
    ['a `required` that is a number', { ...all(ref('Other')), required: 5 }],
    ['a member’s `required` that is `true`', all(ref('Other'), { required: true })],
    ['an `enum` that is a string', { ...all(ref('Other')), enum: 'x' }],
    ['a `not` that is `null`', { ...all(ref('Other')), not: null }],
    ['a `discriminator` that is a number', { ...all(ref('Other')), discriminator: 5 }],
  ];
  const schemas: Doc = {
    ...tags,
    N: anyOfNull('TagOutput'),
    L: arr(ref('TagOutput')),
    L2: arr(ref('Tag')),
    LoopA: all(ref('LoopB'), { properties: { a: string } }),
    LoopB: all(ref('LoopA'), { properties: { b: string } }),
    Anything: true,
  };
  const tagOf = async (first: unknown, second: unknown, ...more: unknown[]): Promise<string> => {
    const spec = await parse(redeclared('3.1.0', first, second, { schemas, more })).catch((error: Error) => error);
    return spec instanceof Error ? `fails: ${spec.message}` : typeOf(fieldOf(spec, 'PetOutput', 'tag')?.type);
  };

  it('with a declaration no reader could read beside the `$ref`: the pair keeps the first, as it did', async () => {
    // Beside a `$ref` that described no object, nothing in the other declaration was read to conjoin it.
    for (const [label, declaration] of unreadable) {
      expect(await tagOf(ref('N'), declaration), `${label}, declared second`).toBe('N | null');
      expect(await tagOf(declaration, ref('N')), `${label}, declared first`).toBe('Other');
    }
    // And beside a `$ref` to an array component, in the items of the array that was dropped unread.
    for (const [label, declaration] of unreadable) {
      expect(await tagOf(ref('L'), arr(declaration)), `${label}, in the items declared second`).toBe('TagOutput[]');
      expect(await tagOf(ref('L'), { type: 'array', items: null }), label).toBe('TagOutput[]');
    }
  });

  it('with such a declaration after a pair that conjoins now: it is left unread, the conjunction standing', async () => {
    // Where the first of three stood as written — a wrapper, or the `$ref` itself — nothing after it was
    // read to conjoin it — nor, after a `$ref` to an array component, in the array a later member
    // declares. A conjunction stands there now, and meets a later declaration only where a reader can
    // read it. (Each parsed, as `Tag | null`, `N | null`, `N | null` and `TagOutput[]`.)
    for (const [label, declaration] of unreadable) {
      expect(await tagOf(anyOfNull('Tag'), ref('N'), declaration), label).toBe('N | null');
      expect(await tagOf(ref('N'), anyOfNull('Tag'), declaration), label).toBe('N | null');
      // Through the copy a typeless declaration annotates.
      expect(await tagOf(ref('N'), anyOfNull('Tag'), { description: 'Annotated.' }, declaration), label).toBe(
        'N | null',
      );
      expect(await tagOf(ref('L'), ref('L2'), arr(declaration)), label).toBe('TagOutput[]');
    }
    // A later declaration a reader can read is combined as ever.
    expect(await tagOf(anyOfNull('Tag'), ref('N'), ref('TagFinal'))).toBe('PetOutputTag');
    expect(await tagOf(ref('L'), ref('L2'), arr(ref('TagFinal')))).toBe('TagFinal[]');
  });

  describe('with any value where the component a `$ref` names is written, or inside it', () => {
    const kinds: ReadonlyArray<readonly [string, unknown]> = [
      ['true', true],
      ['false', false],
      ['null', null],
      ['a number', 5],
      ['a string', 'text'],
      ['an empty list', []],
      ['a list of `null`', [null]],
      ['{}', {}],
      ['a `$ref` that is a number', { $ref: 5 }],
      ['a `$ref` to nothing', ref('Missing')],
      ['a component that composes itself', ref('LoopA')],
      ['a `$ref` to a boolean schema', ref('Anything')],
    ];
    const positions: ReadonlyArray<readonly [string, (value: unknown) => Doc]> = [
      ['the component', (value) => ({ N: value })],
      ['the union', (value) => ({ N: { anyOf: value } })],
      ['the variant', (value) => ({ N: { anyOf: [value, nul] } })],
      ['the `null` variant', (value) => ({ N: { anyOf: [ref('TagOutput'), value] } })],
      ['the `allOf` beside the union', (value) => ({ N: { allOf: value, anyOf: [ref('TagOutput'), nul] } })],
      ['a member beside the union', (value) => ({ N: { allOf: [value], anyOf: [ref('TagOutput'), nul] } })],
      ['a member of the variant’s `allOf`', (value) => ({ N: { anyOf: [all(ref('TagOutput'), value), nul] } })],
      ['the variant’s `properties`', (value) => ({ N: { anyOf: [{ type: 'object', properties: value }, nul] } })],
      ['`type` beside the union', (value) => ({ N: { type: value, anyOf: [ref('TagOutput'), nul] } })],
      ['`required` beside the union', (value) => ({ N: { required: value, anyOf: [ref('TagOutput'), nul] } })],
      ['the component the wrapper wraps', (value) => ({ N: { anyOf: [ref('Wrapped'), nul] }, Wrapped: value })],
      ['the array component', (value) => ({ L: value })],
      ['the array component’s `items`', (value) => ({ L: { type: 'array', items: value } })],
      ['an `allOf` beside its `items`', (value) => ({ L: { type: 'array', items: ref('TagOutput'), allOf: value } })],
    ];
    /** One line per outcome at each position: `PetOutput.tag` with the `$ref` declared second / first. */
    const outcomesAt = async (
      among: ReadonlyArray<readonly [string, (value: unknown) => Doc]>,
      pairs: ReadonlyArray<readonly [unknown, unknown]>,
    ): Promise<string> => {
      const lines: string[] = [];
      for (const [position, at_] of among) {
        const outcomes = new Map<string, string[]>();
        for (const [kind, value] of kinds) {
          const made = { ...schemas, ...at_(value) };
          const read: string[] = [];
          for (const [first, second] of pairs) {
            const spec = await parse(redeclared('3.1.0', first, second, { schemas: made })).catch(
              (error: Error) => error,
            );
            read.push(spec instanceof Error ? 'fails' : typeOf(fieldOf(spec, 'PetOutput', 'tag')?.type));
          }
          const outcome = read.join(' / ');
          outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), kind]);
        }
        lines.push(`${position}:`, ...[...outcomes].map(([outcome, among_]) => `  ${outcome}: ${among_.join(', ')}`));
      }
      return lines.join('\n');
    };
    // `fails / fails` is a document that failed before too. Every other row parsed with the first
    // declaration kept, and parses now: conjoined where the component is a wrapper around an object, or
    // an array, that a reader can read at every depth, else the first, as it was.
    it('a nullable union component', async () => {
      const read = await outcomesAt(positions.slice(0, 11), [
        [anyOfNull('Tag'), ref('N')],
        [ref('N'), ref('Tag')],
      ]);
      expect(read).toMatchInlineSnapshot(`
      "the component:
        Tag | null / unknown: true, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to a boolean schema
        Tag | null / Tag: false
        fails / fails: null, a \`$ref\` to nothing
        Tag | null / N: a \`$ref\` that is a number
        PetOutputTag / PetOutputTag: a component that composes itself
      the union:
        fails / fails: true, false, a number, a string, a list of \`null\`, {}, a \`$ref\` that is a number, a \`$ref\` to nothing, a component that composes itself, a \`$ref\` to a boolean schema
        Tag | null / N: null
        Tag | null / unknown: an empty list
      the variant:
        Tag | null / unknown | null: true, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to a boolean schema
        Tag | null / N | null: false, a \`$ref\` that is a number
        fails / fails: null, a \`$ref\` to nothing
        PetOutputTag | null / PetOutputTag: a component that composes itself
      the \`null\` variant:
        Tag | null / N: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to a boolean schema
        fails / fails: null, a \`$ref\` to nothing
      the \`allOf\` beside the union:
        fails / fails: true, false, null, a number, a string, a list of \`null\`, {}, a \`$ref\` that is a number, a \`$ref\` to nothing, a component that composes itself, a \`$ref\` to a boolean schema
        N | null / N: an empty list
      a member beside the union:
        N | null / N: true, false, a number, a string, an empty list, a list of \`null\`, {}
        fails / fails: null, a \`$ref\` to nothing
        Tag | null / N: a \`$ref\` that is a number
        PetOutputTag / PetOutputTag: a component that composes itself
        Tag | null / N | null: a \`$ref\` to a boolean schema
      a member of the variant’s \`allOf\`:
        N | null / N: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to a boolean schema
        fails / fails: null, a \`$ref\` to nothing
      the variant’s \`properties\`:
        Tag | null / N | null: true, false, a number, a string, an empty list, a list of \`null\`, {}
        fails / fails: null, a \`$ref\` to nothing
        PetOutputTag | null / PetOutputTag: a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to a boolean schema
      \`type\` beside the union:
        PetOutputTag | null / PetOutputTag: true, false, null, a number, a string, a list of \`null\`, {}, a \`$ref\` that is a number, a component that composes itself, a \`$ref\` to a boolean schema
        Tag | null / N | null: an empty list
        fails / fails: a \`$ref\` to nothing
      \`required\` beside the union:
        fails / fails: true, false, a number, {}, a \`$ref\` that is a number, a \`$ref\` to nothing, a component that composes itself, a \`$ref\` to a boolean schema
        Tag | null / N | null: null, a string
        N | null / N: an empty list, a list of \`null\`
      the component the wrapper wraps:
        Tag | null / unknown | null: true, false, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to a boolean schema
        fails / fails: null, a \`$ref\` to nothing
        Tag | null / N | null: a \`$ref\` that is a number
        PetOutputTag | null / PetOutputTag: a component that composes itself"
    `);
    });

    it('an array component', async () => {
      const read = await outcomesAt(positions.slice(11), [
        [arr(ref('Tag')), ref('L')],
        [ref('L'), arr(ref('Tag'))],
      ]);
      expect(read).toMatchInlineSnapshot(`
      "the array component:
        Tag[] / unknown: true, a number, a string, an empty list, a list of \`null\`, {}, a \`$ref\` to a boolean schema
        Tag[] / Tag[]: false
        fails / fails: null, a \`$ref\` to nothing
        Tag[] / L: a \`$ref\` that is a number, a component that composes itself
      the array component’s \`items\`:
        Tag[] / Tag[]: true, a number, a string, an empty list, a list of \`null\`, {}
        unknown / Tag[]: false
        Tag[] / unknown: null
        Tag[] / unknown[]: a \`$ref\` that is a number, a \`$ref\` to a boolean schema
        fails / fails: a \`$ref\` to nothing
        PetOutputTag[] / PetOutputTag[]: a component that composes itself
      an \`allOf\` beside its \`items\`:
        fails / fails: true, false, null, a number, a string, a list of \`null\`, {}, a \`$ref\` that is a number, a \`$ref\` to nothing, a component that composes itself, a \`$ref\` to a boolean schema
        TagOutput[] / TagOutput[]: an empty list"
    `);
    });
  });
});
