import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { parseSpec } from '../../src/parser/parse.js';
import { settleBases } from '../../src/parser/settle-bases.js';
import { markComponentModelRef } from '../../src/parser/schemas.js';
import { diffSpecs } from '../../src/differ/diff.js';
import type { ApiSpec, Field, Model, ModelRef, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #793. `settleBases` keeps a base only where each field of the
 * model's own fits the field of the base, under each of the three ways an
 * emitter can write a named union. One of those ways writes a union from
 * its `fields`. A `oneOf` / `anyOf` component around one `$ref` has no
 * fields, so that reading wrote a model of no fields for it, and a field
 * typed by such a component fit no base. The type-list spelling of the
 * same component is a model with the fields of the component it wraps, so
 * its field fit. `PetOutput` kept `Pet` for one spelling and not for the
 * other.
 *
 * Where a union of one variant types a field of the model's own, it now
 * fits where it fit before, and also where the model its variant names
 * fits. Where it types the base's field, each reading stays as it was.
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-793-'));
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
const all = (...members: unknown[]) => ({ allOf: members });
const obj = (properties: Doc, required: string[] = [], more: Doc = {}): Doc => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  ...more,
});

const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];
const SPELLINGS = ['union', 'list'] as const;
type Spelling = (typeof SPELLINGS)[number];

const document = (openapi: Version, schemas: Doc, root = 'PetOutput') => ({
  openapi,
  info: { title: 'Repro', version: '1.0.0' },
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        responses: { '200': { description: 'OK', content: { 'application/json': { schema: ref(root) } } } },
      },
    },
  },
  components: { schemas },
});

/** `X, or null` as a component: the union spelling and the type-list spelling of each OAS version. */
const nullable = (openapi: Version, spelling: Spelling, x: unknown, beside: Doc = {}): Doc =>
  spelling === 'union'
    ? openapi === '3.0.3'
      ? { ...beside, oneOf: [x], nullable: true }
      : { ...beside, anyOf: [x, nul] }
    : openapi === '3.0.3'
      ? { ...beside, type: 'object', nullable: true, allOf: [x] }
      : { ...beside, type: ['object', 'null'], allOf: [x] };
/** `X` alone as a component: the union of one variant with no `null`, and the object that composes `X`. */
const alone = (spelling: Spelling, x: unknown, keyword: 'oneOf' | 'anyOf' = 'oneOf'): Doc =>
  spelling === 'union' ? { [keyword]: [x] } : { type: 'object', allOf: [x] };

/** The issue's `Tag { label?, color }`, and `TagOutput`, which composes it and requires `label`. */
const Tag = obj({ label: string, color: string }, ['color']);
const tags: Doc = {
  Tag,
  TagOutput: all(ref('Tag'), { required: ['label'] }),
  TagFinal: all(ref('TagOutput'), { properties: { final: { type: 'boolean' } } }),
  Colorless: obj({ label: string }),
  Recolored: obj({ label: string, color: { type: 'integer' } }, ['color']),
  Other: obj({ other: string }),
};

/** Where the model declares the property again. */
const FORMS = {
  'a second member': (base: string, schema: unknown, name = 'tag') =>
    all(ref(base), { properties: { [name]: schema } }),
  'beside the allOf': (base: string, schema: unknown, name = 'tag') => ({
    ...all(ref(base)),
    properties: { [name]: schema },
  }),
  'a third member': (base: string, schema: unknown, name = 'tag') =>
    all(ref(base), { properties: { extra: string } }, { properties: { [name]: schema } }),
  twice: (base: string, schema: unknown, name = 'tag') =>
    all(ref(base), { properties: { [name]: schema } }, { properties: { [name]: schema } }),
  'a member before the base': (base: string, schema: unknown, name = 'tag') =>
    all({ properties: { [name]: schema } }, ref(base)),
} as const;
type Form = keyof typeof FORMS;
const forms = Object.keys(FORMS) as Form[];

const typeOf = (type: TypeRef | undefined): string => {
  if (!type) return 'none';
  switch (type.kind) {
    case 'nullable':
      return `${typeOf(type.inner)} | null`;
    case 'array':
      return `${typeOf(type.items)}[]`;
    case 'map':
      return `map<${typeOf(type.valueType)}>`;
    case 'union':
      return `(${type.variants.map(typeOf).join(' | ')})`;
    case 'primitive':
      return type.type;
    case 'literal':
      return JSON.stringify(type.value);
    case 'enum':
    case 'model':
      return type.name;
  }
};
const fieldLine = (field: Field): string =>
  `${field.name}${field.required ? '' : '?'}: ${typeOf(field.type)}${field.inheritedFrom ? ` (from ${typeOf(field.inheritedFrom)})` : ''}`;
const modelLine = (model: Model): string =>
  `${model.name} bases [${(model.bases ?? []).map(typeOf).join(', ')}] { ${model.fields.map(fieldLine).join(', ')} }`;
/** One line for each named model: its `bases`, and its fields with their `inheritedFrom`. */
const lines = (spec: ApiSpec, names: readonly string[]): string[] =>
  spec.models.filter((model) => names.includes(model.name)).map(modelLine);
const basesOf = (spec: ApiSpec, name = 'PetOutput'): string =>
  `[${(spec.models.find((model) => model.name === name)?.bases ?? []).map(typeOf).join(', ')}]`;

// ---------------------------------------------------------------------------
// The issue
// ---------------------------------------------------------------------------

describe('#793 the documents of the issue', () => {
  /** The script of the issue: `NullableTagOutput` and `PetOutput`, with `bases` and fields. */
  const script = (spec: ApiSpec): string[] =>
    spec.models
      .filter(({ name }) => ['NullableTagOutput', 'PetOutput'].includes(name))
      .map(
        ({ bases, fields, name }) =>
          `${name} bases [${(bases ?? []).map(typeOf).join(', ')}] { ${fields
            .map((f) => `${f.name}${f.required ? '' : '?'}: ${typeOf(f.type)}`)
            .join(', ')} }`,
      );
  const issue = (
    openapi: Version,
    spelling: Spelling,
    { baseField = 'nullable', form = 'a second member' as Form } = {},
  ) =>
    document(openapi, {
      Tag,
      TagOutput: tags.TagOutput,
      NullableTagOutput: nullable(openapi, spelling, ref('TagOutput')),
      Pet: obj({ name: string, tag: baseField === 'nullable' ? nullable(openapi, spelling, ref('Tag')) : ref('Tag') }),
      PetOutput: FORMS[form]('Pet', ref('NullableTagOutput')),
    });
  const output = async (options?: { baseField?: string; form?: Form }): Promise<string> => {
    const out: string[] = [];
    for (const openapi of VERSIONS) {
      for (const spelling of SPELLINGS) {
        for (const line of script(await parse(issue(openapi, spelling, options)))) {
          out.push(`${openapi} ${spelling}.json ${line}`);
        }
      }
    }
    return out.join('\n');
  };

  it('keeps `Pet` for `union.json` as for `list.json` (before: `union.json PetOutput bases []`)', async () => {
    expect(await output()).toMatchInlineSnapshot(`
      "3.1.0 union.json NullableTagOutput bases [] {  }
      3.1.0 union.json PetOutput bases [Pet] { name?: string, tag?: NullableTagOutput | null }
      3.1.0 list.json NullableTagOutput bases [TagOutput] { label: string, color: string }
      3.1.0 list.json PetOutput bases [Pet] { name?: string, tag?: NullableTagOutput | null }
      3.0.3 union.json NullableTagOutput bases [] {  }
      3.0.3 union.json PetOutput bases [Pet] { name?: string, tag?: NullableTagOutput | null }
      3.0.3 list.json NullableTagOutput bases [TagOutput] { label: string, color: string }
      3.0.3 list.json PetOutput bases [Pet] { name?: string, tag?: NullableTagOutput | null }"
    `);
  });

  it('keeps `Pet` where `Pet.tag` is a plain `$ref: Tag`', async () => {
    expect(await output({ baseField: 'plain' })).toMatchInlineSnapshot(`
      "3.1.0 union.json NullableTagOutput bases [] {  }
      3.1.0 union.json PetOutput bases [Pet] { name?: string, tag?: NullableTagOutput }
      3.1.0 list.json NullableTagOutput bases [TagOutput] { label: string, color: string }
      3.1.0 list.json PetOutput bases [Pet] { name?: string, tag?: NullableTagOutput }
      3.0.3 union.json NullableTagOutput bases [] {  }
      3.0.3 union.json PetOutput bases [Pet] { name?: string, tag?: NullableTagOutput }
      3.0.3 list.json NullableTagOutput bases [TagOutput] { label: string, color: string }
      3.0.3 list.json PetOutput bases [Pet] { name?: string, tag?: NullableTagOutput }"
    `);
  });

  it('keeps `Pet` where `PetOutput` declares `tag` beside its `allOf`', async () => {
    expect(await output({ form: 'beside the allOf' })).toMatchInlineSnapshot(`
      "3.1.0 union.json NullableTagOutput bases [] {  }
      3.1.0 union.json PetOutput bases [Pet] { tag?: NullableTagOutput | null, name?: string }
      3.1.0 list.json NullableTagOutput bases [TagOutput] { label: string, color: string }
      3.1.0 list.json PetOutput bases [Pet] { tag?: NullableTagOutput | null, name?: string }
      3.0.3 union.json NullableTagOutput bases [] {  }
      3.0.3 union.json PetOutput bases [Pet] { tag?: NullableTagOutput | null, name?: string }
      3.0.3 list.json NullableTagOutput bases [TagOutput] { label: string, color: string }
      3.0.3 list.json PetOutput bases [Pet] { tag?: NullableTagOutput | null, name?: string }"
    `);
  });

  it('`oagen diff` between the two spellings reports the model of the component, and no other model', async () => {
    const [asUnion, asList] = [await parse(issue('3.1.0', 'union')), await parse(issue('3.1.0', 'list'))];
    const changed = (from: ApiSpec, to: ApiSpec): string[] =>
      diffSpecs(from, to).changes.map(
        (change) => `${change.classification} ${change.kind} ${(change as { name?: string }).name ?? ''}`,
      );
    // `bases` and `inheritedFrom` are provenance to the differ. The model of `NullableTagOutput` is as it was.
    expect(changed(asUnion, asList)).toMatchInlineSnapshot(`
      [
        "breaking model-modified NullableTagOutput",
      ]
    `);
    expect(changed(asList, asUnion)).toMatchInlineSnapshot(`
      [
        "breaking model-modified NullableTagOutput",
      ]
    `);
  });
});

// ---------------------------------------------------------------------------
// The oracle: the type-list spelling
// ---------------------------------------------------------------------------

describe('#793 the union spelling keeps each base that the type-list spelling keeps', () => {
  /** What the base declares for `tag`. */
  const baseFields: Record<string, (openapi: Version) => unknown> = {
    '$ref Tag': () => ref('Tag'),
    'a nullable union of Tag': (openapi) => nullable(openapi, 'union', ref('Tag')),
    'a type-list nullable of Tag': (openapi) => nullable(openapi, 'list', ref('Tag')),
  };
  /** What the nullable component `N` is around, with the components on the way. */
  const wraps: Record<string, (openapi: Version, spelling: Spelling) => Doc> = {
    "the base field's component (Tag)": (openapi, spelling) => ({ N: nullable(openapi, spelling, ref('Tag')) }),
    'a component that extends it (TagOutput)': (openapi, spelling) => ({
      N: nullable(openapi, spelling, ref('TagOutput')),
    }),
    'a component that lacks a required field (Colorless)': (openapi, spelling) => ({
      N: nullable(openapi, spelling, ref('Colorless')),
    }),
    'a component that retypes a field (Recolored)': (openapi, spelling) => ({
      N: nullable(openapi, spelling, ref('Recolored')),
    }),
    'an inline allOf of Tag that requires label': (openapi, spelling) => ({
      N: nullable(openapi, spelling, all(ref('Tag'), { required: ['label'] })),
    }),
    'a union of one variant with no null (One: oneOf [TagOutput])': (openapi, spelling) => ({
      N: nullable(openapi, spelling, ref('One')),
      One: alone(spelling, ref('TagOutput')),
    }),
    'a chain of two nullable unions': (openapi, spelling) => ({
      N: nullable(openapi, spelling, ref('N1')),
      N1: nullable(openapi, spelling, ref('TagOutput')),
    }),
  };
  /** How many levels of bases there are, and which of them declares `tag`. */
  const levels: Record<string, (tag: unknown, required: boolean, own: (base: string) => Doc) => Doc> = {
    'one level': (tag, required, own) => ({
      Pet: obj({ name: string, tag }, required ? ['tag'] : []),
      PetOutput: own('Pet'),
    }),
    'two levels, the nearer base says nothing about tag': (tag, required, own) => ({
      Pet: obj({ name: string, tag }, required ? ['tag'] : []),
      Mid: all(ref('Pet'), { properties: { mid: string } }),
      PetOutput: own('Mid'),
    }),
    'two levels, the farther base declares tag': (tag, required, own) => ({
      Animal: obj({ tag }, required ? ['tag'] : []),
      Pet: all(ref('Animal'), { properties: { name: string } }),
      PetOutput: own('Pet'),
    }),
  };
  /** The models that own the field, or lend it: never the nullable components themselves, nor a model minted for the field. */
  const OWNERS = ['Animal', 'Pet', 'Mid', 'PetOutput'];

  interface Pair {
    id: string;
    union: ApiSpec;
    list: ApiSpec;
  }
  const pairs = async (openapi: Version, level: string, formsRead: readonly Form[]): Promise<Pair[]> => {
    const out: Pair[] = [];
    for (const [field, baseField] of Object.entries(baseFields)) {
      for (const required of [false, true]) {
        for (const form of formsRead) {
          for (const [wrapped, components] of Object.entries(wraps)) {
            const build = (spelling: Spelling) =>
              document(openapi, {
                ...tags,
                ...components(openapi, spelling),
                ...levels[level]!(baseField(openapi), required, (base) => FORMS[form](base, ref('N'))),
              });
            out.push({
              id: `${field} | ${required ? 'required' : 'optional'} | ${form} | ${wrapped}`,
              union: await parse(build('union')),
              list: await parse(build('list')),
            });
          }
        }
      }
    }
    return out;
  };
  const tagOf = (spec: ApiSpec) =>
    typeOf(spec.models.find((m) => m.name === 'PetOutput')?.fields.find((f) => f.name === 'tag')?.type);
  /**
   * The pairs by what the two spellings give. `sameField` is false where the two type the field apart
   * (#784: a union of one variant with no `null` is not conjoined), which leaves no base to compare.
   */
  const sort = (found: Pair[]) => {
    const equal: string[] = [];
    const unionLacksBase: string[] = [];
    const other: string[] = [];
    const typedApart: string[] = [];
    let kept = 0;
    for (const { id, union, list } of found) {
      if (tagOf(union) !== tagOf(list)) {
        typedApart.push(id);
        continue;
      }
      const [u, l] = [lines(union, OWNERS).join('\n'), lines(list, OWNERS).join('\n')];
      if (u === l) {
        equal.push(id);
        if (basesOf(union) !== '[]') kept++;
      } else if (basesOf(union) === '[]' && basesOf(list) !== '[]') unionLacksBase.push(id);
      else other.push(id);
    }
    return { equal, unionLacksBase, other, typedApart, kept };
  };
  /** A chain of two nullable unions under a field that rejects `null`: the one class the two spellings still differ in. */
  const chainOverNonNull = (id: string) => id.startsWith('$ref Tag |') && id.endsWith('a chain of two nullable unions');

  for (const openapi of VERSIONS) {
    it(`gives each owner the same \`bases\` and \`inheritedFrom\` in both spellings, one level of bases, ${openapi}`, async () => {
      const { equal, unionLacksBase, other, typedApart, kept } = sort(await pairs(openapi, 'one level', forms));
      expect(other).toEqual([]);
      // The union of the chain admits `null` through its own variant (`type N = N1 | null`), and the
      // field of the base does not: `tsc` rejects the base (see the `tsc` table below).
      expect(unionLacksBase.every(chainOverNonNull)).toBe(true);
      expect({
        pairs: equal.length + unionLacksBase.length + typedApart.length,
        equal: equal.length,
        'equal, with a base kept': kept,
        'the chain under a field that rejects null': unionLacksBase.length,
        'typed apart by #784 (no base to compare)': typedApart.length,
      }).toMatchInlineSnapshot(`
        {
          "equal": 178,
          "equal, with a base kept": 166,
          "pairs": 210,
          "the chain under a field that rejects null": 10,
          "typed apart by #784 (no base to compare)": 22,
        }
      `);
    });

    it(`gives the same with two levels of bases, ${openapi}`, async () => {
      for (const level of [
        'two levels, the nearer base says nothing about tag',
        'two levels, the farther base declares tag',
      ]) {
        const { equal, unionLacksBase, other, kept } = sort(
          await pairs(openapi, level, ['a second member', 'beside the allOf']),
        );
        expect(other).toEqual([]);
        expect(unionLacksBase.every(chainOverNonNull)).toBe(true);
        expect(equal.length).toBeGreaterThan(50);
        expect(kept).toBeGreaterThan(20);
      }
    });
  }

  it('gives one answer in both spellings where the wrapped component is no `Tag`', async () => {
    const rows: string[] = [];
    for (const wrapped of [
      'a component that lacks a required field (Colorless)',
      'a component that retypes a field (Recolored)',
    ]) {
      for (const form of ['a second member', 'beside the allOf'] as const) {
        for (const spelling of SPELLINGS) {
          const spec = await parse(
            document('3.1.0', {
              ...tags,
              ...wraps[wrapped]!('3.1.0', spelling),
              Pet: obj({ name: string, tag: nullable('3.1.0', 'union', ref('Tag')) }),
              PetOutput: FORMS[form]('Pet', ref('N')),
            }),
          );
          rows.push(`${wrapped}, ${form}, ${spelling}: ${lines(spec, ['PetOutput']).join('; ')}`);
        }
      }
    }
    // The two declarations are conjoined into a model of the field's own (#768), in both spellings.
    // `Pet` stays where that model fits `Tag`, and goes where it does not: `color` an integer, which
    // the declaration beside the `allOf` writes first.
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "a component that lacks a required field (Colorless), a second member, union: PetOutput bases [Pet] { name?: string (from Pet), tag?: PetOutputTag | null }
      a component that lacks a required field (Colorless), a second member, list: PetOutput bases [Pet] { name?: string (from Pet), tag?: PetOutputTag | null }
      a component that lacks a required field (Colorless), beside the allOf, union: PetOutput bases [Pet] { tag?: PetOutputTag | null, name?: string (from Pet) }
      a component that lacks a required field (Colorless), beside the allOf, list: PetOutput bases [Pet] { tag?: PetOutputTag | null, name?: string (from Pet) }
      a component that retypes a field (Recolored), a second member, union: PetOutput bases [Pet] { name?: string (from Pet), tag?: PetOutputTag | null }
      a component that retypes a field (Recolored), a second member, list: PetOutput bases [Pet] { name?: string (from Pet), tag?: PetOutputTag | null }
      a component that retypes a field (Recolored), beside the allOf, union: PetOutput bases [] { tag?: PetOutputTag | null, name?: string }
      a component that retypes a field (Recolored), beside the allOf, list: PetOutput bases [] { tag?: PetOutputTag | null, name?: string }"
    `);
  });

  it('reads a chain of unions of one variant, and a union around an inline `allOf`', async () => {
    const rows: string[] = [];
    const cases: Record<string, (spelling: Spelling) => Doc> = {
      'N around One (oneOf [TagOutput]), beside': (spelling) => ({
        N: nullable('3.1.0', spelling, ref('One')),
        One: alone(spelling, ref('TagOutput')),
        Pet: obj({ name: string, tag: nullable('3.1.0', 'union', ref('Tag')) }),
        PetOutput: FORMS['beside the allOf']('Pet', ref('N')),
      }),
      'N around N1 around TagOutput, a second member, under a nullable field': (spelling) => ({
        N: nullable('3.1.0', spelling, ref('N1')),
        N1: nullable('3.1.0', spelling, ref('TagOutput')),
        Pet: obj({ name: string, tag: nullable('3.1.0', 'union', ref('Tag')) }),
        PetOutput: FORMS['a second member']('Pet', ref('N')),
      }),
      'N around N1 around TagOutput, a second member, under `$ref: Tag`': (spelling) => ({
        N: nullable('3.1.0', spelling, ref('N1')),
        N1: nullable('3.1.0', spelling, ref('TagOutput')),
        Pet: obj({ name: string, tag: ref('Tag') }),
        PetOutput: FORMS['a second member']('Pet', ref('N')),
      }),
      'N around an inline allOf [Tag, { required: [label] }] (`inline-variant.json`)': (spelling) => ({
        N: nullable('3.1.0', spelling, all(ref('Tag'), { required: ['label'] })),
        Pet: obj({ name: string, tag: nullable('3.1.0', 'union', ref('Tag')) }),
        PetOutput: FORMS['a second member']('Pet', ref('N')),
      }),
    };
    for (const [label, schemas] of Object.entries(cases)) {
      for (const spelling of SPELLINGS) {
        const spec = await parse(document('3.1.0', { ...tags, ...schemas(spelling) }));
        rows.push(`${label}, ${spelling}: ${lines(spec, ['PetOutput']).join('; ')}`);
      }
    }
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "N around One (oneOf [TagOutput]), beside, union: PetOutput bases [Pet] { tag?: N | null, name?: string (from Pet) }
      N around One (oneOf [TagOutput]), beside, list: PetOutput bases [Pet] { tag?: N | null, name?: string (from Pet) }
      N around N1 around TagOutput, a second member, under a nullable field, union: PetOutput bases [Pet] { name?: string (from Pet), tag?: N | null }
      N around N1 around TagOutput, a second member, under a nullable field, list: PetOutput bases [Pet] { name?: string (from Pet), tag?: N | null }
      N around N1 around TagOutput, a second member, under \`$ref: Tag\`, union: PetOutput bases [] { name?: string, tag?: N }
      N around N1 around TagOutput, a second member, under \`$ref: Tag\`, list: PetOutput bases [Pet] { name?: string (from Pet), tag?: N }
      N around an inline allOf [Tag, { required: [label] }] (\`inline-variant.json\`), union: PetOutput bases [Pet] { name?: string (from Pet), tag?: N | null }
      N around an inline allOf [Tag, { required: [label] }] (\`inline-variant.json\`), list: PetOutput bases [Pet] { name?: string (from Pet), tag?: N | null }"
    `);
  });
});

// ---------------------------------------------------------------------------
// A union of one variant with no `null`, and a variant that names no model
// ---------------------------------------------------------------------------

describe('#793 a union of one variant with no `null`, which a model does not tell from the nullable one', () => {
  it('keeps the base that the object composing the same component keeps', async () => {
    const rows: string[] = [];
    for (const keyword of ['oneOf', 'anyOf'] as const) {
      for (const wrapped of ['Tag', 'TagOutput', 'TagFinal', 'Colorless', 'Recolored']) {
        for (const form of ['beside the allOf', 'a member before the base'] as const) {
          const read = async (spelling: Spelling) =>
            lines(
              await parse(
                document('3.1.0', {
                  ...tags,
                  N: alone(spelling, ref(wrapped), keyword),
                  Pet: obj({ name: string, tag: ref('Tag') }),
                  PetOutput: FORMS[form]('Pet', ref('N')),
                }),
              ),
              ['PetOutput'],
            ).join('; ');
          const [union, list] = [await read('union'), await read('list')];
          rows.push(`${keyword} [${wrapped}], ${form}: ${union}${union === list ? '' : `\n    the object: ${list}`}`);
        }
      }
    }
    // Where the component fits `Tag`, both spellings keep `Pet`. Where it does not, the union keeps
    // its declaration as it is, and the object is conjoined with the declaration of the base (#768).
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "oneOf [Tag], beside the allOf: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      oneOf [Tag], a member before the base: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      oneOf [TagOutput], beside the allOf: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      oneOf [TagOutput], a member before the base: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      oneOf [TagFinal], beside the allOf: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      oneOf [TagFinal], a member before the base: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      oneOf [Colorless], beside the allOf: PetOutput bases [] { tag?: N, name?: string }
          the object: PetOutput bases [Pet] { tag?: PetOutputTag, name?: string (from Pet) }
      oneOf [Colorless], a member before the base: PetOutput bases [] { tag?: N, name?: string }
          the object: PetOutput bases [Pet] { tag?: PetOutputTag, name?: string (from Pet) }
      oneOf [Recolored], beside the allOf: PetOutput bases [] { tag?: N, name?: string }
          the object: PetOutput bases [] { tag?: PetOutputTag, name?: string }
      oneOf [Recolored], a member before the base: PetOutput bases [] { tag?: N, name?: string }
          the object: PetOutput bases [] { tag?: PetOutputTag, name?: string }
      anyOf [Tag], beside the allOf: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      anyOf [Tag], a member before the base: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      anyOf [TagOutput], beside the allOf: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      anyOf [TagOutput], a member before the base: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      anyOf [TagFinal], beside the allOf: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      anyOf [TagFinal], a member before the base: PetOutput bases [Pet] { tag?: N, name?: string (from Pet) }
      anyOf [Colorless], beside the allOf: PetOutput bases [] { tag?: N, name?: string }
          the object: PetOutput bases [Pet] { tag?: PetOutputTag, name?: string (from Pet) }
      anyOf [Colorless], a member before the base: PetOutput bases [] { tag?: N, name?: string }
          the object: PetOutput bases [Pet] { tag?: PetOutputTag, name?: string (from Pet) }
      anyOf [Recolored], beside the allOf: PetOutput bases [] { tag?: N, name?: string }
          the object: PetOutput bases [] { tag?: PetOutputTag, name?: string }
      anyOf [Recolored], a member before the base: PetOutput bases [] { tag?: N, name?: string }
          the object: PetOutput bases [] { tag?: PetOutputTag, name?: string }"
    `);
  });

  it('keeps the first declaration where the union comes second, as before (#784)', async () => {
    const spec = await parse(
      document('3.1.0', {
        ...tags,
        N: { oneOf: [ref('TagOutput')] },
        Pet: obj({ name: string, tag: ref('Tag') }),
        PetOutput: FORMS['a second member']('Pet', ref('N')),
      }),
    );
    expect(lines(spec, ['PetOutput'])).toMatchInlineSnapshot(`
      [
        "PetOutput bases [Pet] { name?: string (from Pet), tag?: Tag (from Pet) }",
      ]
    `);
  });
});

describe('#793 a union of one variant that names no model', () => {
  it('fits as its variant under each reading', async () => {
    const cases: Record<string, [Version, unknown, unknown]> = {
      'oneOf [string] over a string': ['3.1.0', { oneOf: [string] }, string],
      'oneOf [string] over an integer': ['3.1.0', { oneOf: [string] }, { type: 'integer' }],
      'oneOf [string, maxLength 5] over a string': ['3.1.0', { oneOf: [{ type: 'string', maxLength: 5 }] }, string],
      'oneOf [string] over a string with maxLength 5': ['3.1.0', { oneOf: [string] }, { type: 'string', maxLength: 5 }],
      'oneOf [Tag[]] over Tag[]': [
        '3.1.0',
        { oneOf: [{ type: 'array', items: ref('Tag') }] },
        { type: 'array', items: ref('Tag') },
      ],
      'anyOf [map of string, null] over a nullable map of string': [
        '3.1.0',
        { anyOf: [{ type: 'object', additionalProperties: string }, nul] },
        { type: ['object', 'null'], additionalProperties: string },
      ],
      'oneOf [map of string], nullable (3.0.3) over a nullable map of string': [
        '3.0.3',
        { oneOf: [{ type: 'object', additionalProperties: string }], nullable: true },
        { type: 'object', nullable: true, additionalProperties: string },
      ],
      'oneOf [$ref Kind] over $ref Kind': ['3.1.0', { oneOf: [ref('Kind')] }, ref('Kind')],
      'oneOf [$ref Kind] over a string': ['3.1.0', { oneOf: [ref('Kind')] }, string],
      'anyOf [oneOf [TagOutput, Other], null] over anyOf [Tag, Other, null]': [
        '3.1.0',
        { anyOf: [{ oneOf: [ref('TagOutput'), ref('Other')] }, nul] },
        { anyOf: [ref('Tag'), ref('Other'), nul] },
      ],
    };
    const rows: string[] = [];
    for (const [label, [openapi, X, baseField]] of Object.entries(cases)) {
      const spec = await parse(
        document(openapi, {
          ...tags,
          Kind: { type: 'string', enum: ['a', 'b'] },
          X,
          Pet: obj({ name: string, tag: baseField }),
          PetOutput: FORMS['beside the allOf']('Pet', ref('X')),
        }),
      );
      rows.push(`${label}: ${lines(spec, ['PetOutput']).join('; ')}`);
    }
    // Before: `bases []` in each row. The parser writes the limit of the one variant on the model of
    // the union too (row 3), and a union with limits of its own and no model to read is read as itself
    // alone, as before.
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "oneOf [string] over a string: PetOutput bases [Pet] { tag?: X, name?: string (from Pet) }
      oneOf [string] over an integer: PetOutput bases [] { tag?: X, name?: string }
      oneOf [string, maxLength 5] over a string: PetOutput bases [] { tag?: X, name?: string }
      oneOf [string] over a string with maxLength 5: PetOutput bases [] { tag?: X, name?: string }
      oneOf [Tag[]] over Tag[]: PetOutput bases [Pet] { tag?: X, name?: string (from Pet) }
      anyOf [map of string, null] over a nullable map of string: PetOutput bases [Pet] { tag?: X | null, name?: string (from Pet) }
      oneOf [map of string], nullable (3.0.3) over a nullable map of string: PetOutput bases [Pet] { tag?: X | null, name?: string (from Pet) }
      oneOf [$ref Kind] over $ref Kind: PetOutput bases [Pet] { tag?: X, name?: string (from Pet) }
      oneOf [$ref Kind] over a string: PetOutput bases [Pet] { tag?: X, name?: string (from Pet) }
      anyOf [oneOf [TagOutput, Other], null] over anyOf [Tag, Other, null]: PetOutput bases [Pet] { tag?: X | null, name?: string (from Pet) }"
    `);
  });

  it('leaves a union of two or more variants as each reading reads it', async () => {
    const Either = { oneOf: [ref('TagOutput'), ref('TagFinal')] };
    const cases: Record<string, [unknown, unknown, unknown]> = {
      '$ref Either (TagOutput | TagFinal) over $ref Tag': [ref('Either'), ref('Tag'), undefined],
      'anyOf [$ref Either, null] over a nullable union of Tag': [
        ref('X'),
        { anyOf: [ref('Tag'), nul] },
        { anyOf: [ref('Either'), nul] },
      ],
      'oneOf [$ref Either] over $ref Tag': [ref('X'), ref('Tag'), { oneOf: [ref('Either')] }],
    };
    const rows: string[] = [];
    for (const [label, [own, baseField, X]] of Object.entries(cases)) {
      const spec = await parse(
        document('3.1.0', {
          ...tags,
          Either,
          ...(X ? { X } : {}),
          Pet: obj({ name: string, tag: baseField }),
          PetOutput: FORMS['beside the allOf']('Pet', own),
        }),
      );
      rows.push(`${label}: ${lines(spec, ['PetOutput']).join('; ')}`);
    }
    // Each `Either` is a `Tag`, and the reading from `fields` writes `Either` as a model of no fields.
    // That reading stays for a union of several variants, alone or under a union of one variant.
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "$ref Either (TagOutput | TagFinal) over $ref Tag: PetOutput bases [] { tag?: Either, name?: string }
      anyOf [$ref Either, null] over a nullable union of Tag: PetOutput bases [] { tag?: X | null, name?: string }
      oneOf [$ref Either] over $ref Tag: PetOutput bases [] { tag?: X, name?: string }"
    `);
  });
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

describe('#793 limits: the union is read under the limits it writes itself, as its type-list spelling', () => {
  const Limited = obj({ a: string }, [], { minProperties: 2 });
  const limited: Doc = { Limited, LimitedOutput: all(ref('Limited'), { required: ['a'] }) };
  const cases: Record<string, (spelling: Spelling) => { schemas: Doc; base: unknown; own: unknown }> = {
    'on the union (minProperties: 1) around TagOutput, over $ref Tag': (spelling) => ({
      schemas: { N: nullable('3.1.0', spelling, ref('TagOutput'), { minProperties: 1 }) },
      base: ref('Tag'),
      own: ref('N'),
    }),
    'on the union, over a nullable union of Tag': (spelling) => ({
      schemas: { N: nullable('3.1.0', spelling, ref('TagOutput'), { minProperties: 1 }) },
      base: nullable('3.1.0', 'union', ref('Tag')),
      own: ref('N'),
    }),
    "on the base field's component (Limited), the union around a component that composes it": (spelling) => ({
      schemas: { ...limited, N: nullable('3.1.0', spelling, ref('LimitedOutput')) },
      base: ref('Limited'),
      own: ref('N'),
    }),
    "on the base field's component (Limited), the union around that component": (spelling) => ({
      schemas: { ...limited, N: nullable('3.1.0', spelling, ref('Limited')) },
      base: ref('Limited'),
      own: ref('N'),
    }),
    'on both: the union writes minProperties: 2 around a component that composes Limited': (spelling) => ({
      schemas: { ...limited, N: nullable('3.1.0', spelling, ref('LimitedOutput'), { minProperties: 2 }) },
      base: ref('Limited'),
      own: ref('N'),
    }),
    'on both, the union (minProperties: 1) looser than the field of the base (2)': (spelling) => ({
      schemas: { ...limited, N: nullable('3.1.0', spelling, ref('LimitedOutput'), { minProperties: 1 }) },
      base: ref('Limited'),
      own: ref('N'),
    }),
    'on the union, the union on the side of the base (Pet.tag: $ref N, declared again as $ref Tag)': (spelling) => ({
      schemas: { N: nullable('3.1.0', spelling, ref('TagOutput'), { minProperties: 1 }) },
      base: ref('N'),
      own: ref('Tag'),
    }),
    'on the wrapped component, the union on the side of the base (Pet.tag: $ref N around Limited, declared again as $ref LimitedOutput)':
      (spelling) => ({
        schemas: { ...limited, N: nullable('3.1.0', spelling, ref('Limited')) },
        base: ref('N'),
        own: ref('LimitedOutput'),
      }),
  };

  it('gives the two spellings the same bases, but for a union that types the field of the base', async () => {
    const rows: string[] = [];
    for (const [label, build] of Object.entries(cases)) {
      const read = async (spelling: Spelling) => {
        const { schemas, base, own } = build(spelling);
        const spec = await parse(
          document('3.1.0', {
            ...tags,
            ...schemas,
            Pet: obj({ name: string, tag: base }),
            PetOutput: FORMS['a second member']('Pet', own),
          }),
        );
        return `PetOutput bases ${basesOf(spec)}`;
      };
      rows.push(`${label}: union ${await read('union')}, list ${await read('list')}`);
    }
    // The last row is as before. A model that composes a component carries none of its limits, so
    // the type-list model has none to ask for, and the union is read through `Limited`, which has one.
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "on the union (minProperties: 1) around TagOutput, over $ref Tag: union PetOutput bases [Pet], list PetOutput bases [Pet]
      on the union, over a nullable union of Tag: union PetOutput bases [Pet], list PetOutput bases [Pet]
      on the base field's component (Limited), the union around a component that composes it: union PetOutput bases [], list PetOutput bases []
      on the base field's component (Limited), the union around that component: union PetOutput bases [], list PetOutput bases []
      on both: the union writes minProperties: 2 around a component that composes Limited: union PetOutput bases [Pet], list PetOutput bases [Pet]
      on both, the union (minProperties: 1) looser than the field of the base (2): union PetOutput bases [], list PetOutput bases []
      on the union, the union on the side of the base (Pet.tag: $ref N, declared again as $ref Tag): union PetOutput bases [Pet], list PetOutput bases [Pet]
      on the wrapped component, the union on the side of the base (Pet.tag: $ref N around Limited, declared again as $ref LimitedOutput): union PetOutput bases [], list PetOutput bases [Pet]"
    `);
  });
});

// ---------------------------------------------------------------------------
// The side of the base
// ---------------------------------------------------------------------------

describe('#793 where the union types the field of the base, each reading stays as it was', () => {
  /** The partner declaration of `PetOutput`, over `Pet.tag: { $ref: N }`. */
  const partners: Record<string, unknown> = {
    '$ref Tag': ref('Tag'),
    '$ref TagOutput': ref('TagOutput'),
    '$ref TagFinal': ref('TagFinal'),
    'a nullable union of TagFinal': { anyOf: [ref('TagFinal'), nul] },
    '$ref Other': ref('Other'),
    'an inline object': obj({ extra: string }),
    'the same $ref': ref('N'),
  };

  it('gives what `main` gave for each row of the issue with the union on the other side', async () => {
    const rows: string[] = [];
    for (const around of ['Tag', 'TagOutput']) {
      for (const [partner, declaration] of Object.entries(partners)) {
        for (const form of ['a second member', 'beside the allOf'] as const) {
          const read = async (spelling: Spelling) =>
            basesOf(
              await parse(
                document('3.1.0', {
                  ...tags,
                  N: nullable('3.1.0', spelling, ref(around)),
                  Pet: obj({ name: string, tag: ref('N') }),
                  PetOutput: FORMS[form]('Pet', declaration),
                }),
              ),
            );
          rows.push(
            `N around ${around}, ${partner}, ${form}: union ${await read('union')}, list ${await read('list')}`,
          );
        }
      }
    }
    // Each line is the output of `main` (926d5ce0).
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "N around Tag, $ref Tag, a second member: union [Pet], list [Pet]
      N around Tag, $ref Tag, beside the allOf: union [Pet], list [Pet]
      N around Tag, $ref TagOutput, a second member: union [Pet], list [Pet]
      N around Tag, $ref TagOutput, beside the allOf: union [Pet], list [Pet]
      N around Tag, $ref TagFinal, a second member: union [Pet], list [Pet]
      N around Tag, $ref TagFinal, beside the allOf: union [Pet], list [Pet]
      N around Tag, a nullable union of TagFinal, a second member: union [Pet], list [Pet]
      N around Tag, a nullable union of TagFinal, beside the allOf: union [Pet], list [Pet]
      N around Tag, $ref Other, a second member: union [Pet], list [Pet]
      N around Tag, $ref Other, beside the allOf: union [Pet], list [Pet]
      N around Tag, an inline object, a second member: union [Pet], list [Pet]
      N around Tag, an inline object, beside the allOf: union [Pet], list [Pet]
      N around Tag, the same $ref, a second member: union [Pet], list [Pet]
      N around Tag, the same $ref, beside the allOf: union [Pet], list [Pet]
      N around TagOutput, $ref Tag, a second member: union [Pet], list [Pet]
      N around TagOutput, $ref Tag, beside the allOf: union [Pet], list [Pet]
      N around TagOutput, $ref TagOutput, a second member: union [Pet], list [Pet]
      N around TagOutput, $ref TagOutput, beside the allOf: union [Pet], list [Pet]
      N around TagOutput, $ref TagFinal, a second member: union [Pet], list [Pet]
      N around TagOutput, $ref TagFinal, beside the allOf: union [Pet], list [Pet]
      N around TagOutput, a nullable union of TagFinal, a second member: union [Pet], list [Pet]
      N around TagOutput, a nullable union of TagFinal, beside the allOf: union [Pet], list [Pet]
      N around TagOutput, $ref Other, a second member: union [Pet], list [Pet]
      N around TagOutput, $ref Other, beside the allOf: union [Pet], list [Pet]
      N around TagOutput, an inline object, a second member: union [Pet], list [Pet]
      N around TagOutput, an inline object, beside the allOf: union [Pet], list [Pet]
      N around TagOutput, the same $ref, a second member: union [Pet], list [Pet]
      N around TagOutput, the same $ref, beside the allOf: union [Pet], list [Pet]"
    `);
  });

  const animals: Doc = {
    Animal: obj({ id: string }, ['id']),
    Cat: all(ref('Animal'), { properties: { meow: string } }),
    Dog: all(ref('Animal'), { properties: { bark: string } }),
    CatOrDog: { oneOf: [ref('Cat'), ref('Dog')] },
    Owner: obj({ pet: ref('Animal') }),
    Keeper: { ...all(ref('Owner')), properties: { pet: ref('CatOrDog') } },
  };
  const corner = (openapi: Version, spelling: Spelling, form: Form = 'beside the allOf') =>
    document(openapi, {
      ...animals,
      MaybeOwner: nullable(openapi, spelling, ref('Owner')),
      Pet: obj({ name: string, owner: ref('MaybeOwner') }),
      PetOutput: FORMS[form]('Pet', ref('Keeper'), 'owner'),
    });

  it('keeps the base that `main` keeps where the model of its own fits the variant as a union of several is read', async () => {
    const rows: string[] = [];
    for (const openapi of VERSIONS) {
      for (const spelling of SPELLINGS) {
        const spec = await parse(corner(openapi, spelling));
        rows.push(`${openapi} ${spelling}: ${lines(spec, ['PetOutput', 'PetOutputOwner']).join('; ')}`);
      }
    }
    // `Pet.owner: MaybeOwner` (around `Owner { pet: Animal }`), `PetOutput.owner` a `Keeper { pet: CatOrDog }`.
    // The union spelling keeps `Pet`, as on `main`: the reading from `fields` writes `MaybeOwner` as a
    // model of no fields, which each model fits. The type-list model has `pet: Animal`, and the same
    // reading writes `CatOrDog` as a model of no fields, which is no `Animal`. `tsc` accepts both.
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "3.1.0 union: PetOutput bases [Pet] { owner?: PetOutputOwner, name?: string (from Pet) }; PetOutputOwner bases [Keeper] { pet?: CatOrDog (from Keeper) }
      3.1.0 list: PetOutput bases [] { owner?: PetOutputOwner, name?: string }; PetOutputOwner bases [Keeper] { pet?: CatOrDog (from Keeper) }
      3.0.3 union: PetOutput bases [Pet] { owner?: PetOutputOwner, name?: string (from Pet) }; PetOutputOwner bases [Keeper] { pet?: CatOrDog (from Keeper) }
      3.0.3 list: PetOutput bases [] { owner?: PetOutputOwner, name?: string }; PetOutputOwner bases [Keeper] { pet?: CatOrDog (from Keeper) }"
    `);
  });

  it('reads one union on both sides in one document', async () => {
    // `N` types `Pet.a` and `Pet.c` (the side of the base), and `PetOutput.b` (the model's own).
    const both = (spelling: Spelling) =>
      document('3.1.0', {
        ...tags,
        N: nullable('3.1.0', spelling, ref('TagOutput')),
        Pet: obj({ a: ref('N'), b: nullable('3.1.0', 'union', ref('Tag')), c: ref('N') }),
        PetOutput: all(ref('Pet'), { properties: { a: ref('TagFinal'), b: ref('N') }, required: ['c'] }),
      });
    const rows: string[] = [];
    for (const spelling of SPELLINGS)
      rows.push(`${spelling}: ${lines(await parse(both(spelling)), ['PetOutput']).join('; ')}`);
    // Before: `union: PetOutput bases []`, for the field `b` alone.
    expect(rows.join('\n')).toMatchInlineSnapshot(`
      "union: PetOutput bases [Pet] { a?: PetOutputA, b?: N | null, c: N | null }
      list: PetOutput bases [Pet] { a?: PetOutputA, b?: N | null, c: N | null }"
    `);
  });
});

// ---------------------------------------------------------------------------
// `settleBases` itself
// ---------------------------------------------------------------------------

describe('#793 `settleBases`, on models written by hand', () => {
  const str: TypeRef = { kind: 'primitive', type: 'string' };
  const named = (name: string): ModelRef => {
    const reference: ModelRef = { kind: 'model', name };
    markComponentModelRef(reference);
    return reference;
  };
  const orNull = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });
  const field = (name: string, type: TypeRef = str, more: Partial<Field> = {}): Field => ({
    name,
    type,
    required: false,
    ...more,
  });
  const union = (name: string, variants: TypeRef[], more: Partial<Model> = {}): Model => ({
    name,
    fields: [],
    variants,
    compositionKind: 'oneOf',
    ...more,
  });
  /** `Pet { value: theirs }`, and `PetOutput`, on `Pet`, with `value: own` of its own. Returns the bases `PetOutput` ends with. */
  const over = (own: TypeRef, theirs: TypeRef, models: Model[]): string[] => {
    const pet: Model = { name: 'Pet', fields: [field('value', theirs), field('name')] };
    const output: Model = {
      name: 'PetOutput',
      fields: [field('value', own), field('name', str, { inheritedFrom: named('Pet') })],
      bases: [named('Pet')],
    };
    const everything = [...models, pet, output];
    const before = JSON.stringify(
      everything.map(({ fields }) => fields.map(({ inheritedFrom: _from, ...rest }) => rest)),
    );
    settleBases(everything);
    // `fields` stays as it is: only `bases` and `inheritedFrom` change.
    expect(
      JSON.stringify(everything.map(({ fields }) => fields.map(({ inheritedFrom: _from, ...rest }) => rest))),
    ).toBe(before);
    expect(output.fields[1]!.inheritedFrom === undefined).toBe(output.bases === undefined);
    return (output.bases ?? []).map(typeOf);
  };
  const tag = (): Model => ({ name: 'Tag', fields: [field('label'), field('color', str, { required: true })] });
  const tagOutput = (): Model => ({
    name: 'TagOutput',
    fields: [
      field('label', str, { required: true }),
      field('color', str, { required: true, inheritedFrom: named('Tag') }),
    ],
    bases: [named('Tag')],
  });

  it('reads the union of the issue through its variant, with a `null` on the reference or not', () => {
    const models = () => [tag(), tagOutput(), union('N', [named('TagOutput')])];
    expect(over(orNull(named('N')), orNull(named('Tag')), models())).toEqual(['Pet']);
    expect(over(named('N'), named('Tag'), models())).toEqual(['Pet']);
    expect(over(named('N'), orNull(named('Tag')), models())).toEqual(['Pet']);
    // `N | null` admits a `null` that `Tag` does not.
    expect(over(orNull(named('N')), named('Tag'), models())).toEqual([]);
    // The wider component under the narrower field: no fit.
    expect(over(named('W'), named('TagOutput'), [tag(), tagOutput(), union('W', [named('Tag')])])).toEqual([]);
  });

  it('does not read under a variant that is nullable itself', () => {
    // `N: anyOf [oneOf [TagOutput, null], null]`: an emitter writes `type N = TagOutput | null`.
    const models = () => [tag(), tagOutput(), union('N', [orNull(named('TagOutput'))])];
    expect(over(named('N'), named('Tag'), models())).toEqual([]);
    expect(over(named('N'), orNull(named('Tag')), models())).toEqual(['Pet']);
    expect(over(orNull(named('N')), orNull(named('Tag')), models())).toEqual(['Pet']);
    // A chain: `N` around a nullable reference to `N1`, which is around `TagOutput`.
    const chain = () => [tag(), tagOutput(), union('N1', [named('TagOutput')]), union('N', [orNull(named('N1'))])];
    expect(over(named('N'), named('Tag'), chain())).toEqual([]);
    expect(over(orNull(named('N')), orNull(named('Tag')), chain())).toEqual(['Pet']);
    // A chain with no `null` on the way is read to its end.
    const plain = () => [tag(), tagOutput(), union('One', [named('TagOutput')]), union('N', [named('One')])];
    expect(over(named('N'), named('Tag'), plain())).toEqual(['Pet']);
  });

  it('reads the limits that the union writes, and not the limits of its variant', () => {
    const limitedTag = (): Model => ({ ...tag(), constraints: { minProperties: 1 } });
    // The union repeats the limit of the base's component.
    expect(
      over(named('N'), named('Tag'), [
        limitedTag(),
        tagOutput(),
        union('N', [named('TagOutput')], { constraints: { minProperties: 1 } }),
      ]),
    ).toEqual(['Pet']);
    // It does not: the model of the type-list spelling has no limit, and fits no `Tag` with one.
    expect(over(named('N'), named('Tag'), [limitedTag(), tagOutput(), union('N', [named('TagOutput')])])).toEqual([]);
    // A limit of the union alone narrows it.
    expect(
      over(named('N'), named('Tag'), [
        tag(),
        tagOutput(),
        union('N', [named('TagOutput')], { constraints: { minProperties: 1 } }),
      ]),
    ).toEqual(['Pet']);
  });

  // The four tests below pin what each reading accepted before the fix. The fix adds a reading and
  // takes none away: with one of its lines removed, one of these loses the base that the base keeps.
  const dispatcher = (): Model => ({ name: 'D', fields: [], discriminator: { property: 'kind', mapping: { p: 'P' } } });
  const p = (): Model => ({ name: 'P', fields: [field('a', str, { required: true })] });

  it('keeps a union around a dispatcher under a union of the base that names the dispatcher', () => {
    // A dispatcher is read as itself alone. `U: oneOf [D]` under `S: oneOf [D, P]` fit as the union
    // it is in two readings, and as the model of no fields in the third.
    expect(
      over(named('U'), named('S'), [dispatcher(), p(), union('S', [named('D'), named('P')]), union('U', [named('D')])]),
    ).toEqual(['Pet']);
  });

  it('keeps a variant that fits by a limit of its own, which the union does not write', () => {
    const narrow = (): Model => ({ name: 'Narrow', fields: [field('a')], constraints: { minProperties: 2 } });
    const wide = (): Model => ({ name: 'Wide', fields: [field('a')], constraints: { minProperties: 1 } });
    expect(
      over(named('U'), named('S'), [
        narrow(),
        wide(),
        p(),
        union('S', [named('Wide'), named('P')]),
        union('U', [named('Narrow')]),
      ]),
    ).toEqual(['Pet']);
  });

  it('keeps a variant that names no model under a union of the base that one reading writes as a model of no fields', () => {
    expect(over(named('U'), named('S'), [p(), union('S', [named('P'), str]), union('U', [str])])).toEqual(['Pet']);
  });

  it('goes on to the inner type of a base that names no model: a nullable wrapper, an inline union', () => {
    const models = () => [p(), union('S', [named('P'), str]), union('U', [str])];
    expect(over(named('U'), orNull(named('S')), models())).toEqual(['Pet']);
    const inline: TypeRef = { kind: 'union', variants: [named('S'), { kind: 'primitive', type: 'boolean' }] };
    expect(over(named('U'), inline, models())).toEqual(['Pet']);
    expect(over(named('U'), orNull(inline), models())).toEqual(['Pet']);
  });

  it('gives no base for a union that does not fit, whatever its variant is', () => {
    const q = (): Model => ({ name: 'Q', fields: [field('b')] });
    expect(over(named('U'), named('P'), [p(), q(), union('U', [named('Q')])])).toEqual([]);
    expect(over(named('U'), { kind: 'primitive', type: 'integer' }, [union('U', [str])])).toEqual([]);
    expect(over(named('U'), str, [p(), union('U', [named('P')])])).toEqual([]);
    expect(over(named('U'), named('P'), [p(), union('U', [str])])).toEqual([]);
    // A reference to a model that the document does not carry.
    expect(over(named('U'), named('P'), [p(), union('U', [named('Missing')])])).toEqual([]);
    // A union of one variant with fields of its own is read from them, as before.
    expect(over(named('U'), named('P'), [p(), { ...union('U', [named('P')]), fields: [field('a')] }])).toEqual([]);
  });

  it('ends on unions of one variant that name themselves and each other', () => {
    const p = (): Model => ({ name: 'P', fields: [field('a')] });
    expect(over(named('A'), named('P'), [p(), union('A', [named('A')])])).toEqual([]);
    expect(over(named('A'), named('P'), [p(), union('A', [named('B')]), union('B', [named('A')])])).toEqual([]);
    expect(
      over(named('A'), orNull(named('P')), [p(), union('A', [orNull(named('B'))]), union('B', [orNull(named('A'))])]),
    ).toEqual([]);
    // A union around a component that declares a field as that union again.
    const node = (name: string, next: string, more: Partial<Model> = {}): Model => ({
      name,
      fields: [field('next', orNull(named(next))), field('id')],
      ...more,
    });
    const models = [
      node('Node', 'MaybeNode'),
      union('MaybeNode', [named('Node')]),
      {
        ...node('SubNode', 'MaybeSubNode'),
        fields: [field('next', orNull(named('MaybeSubNode'))), field('id', str, { inheritedFrom: named('Node') })],
        bases: [named('Node')],
      },
      union('MaybeSubNode', [named('SubNode')]),
    ];
    settleBases(models);
    expect(models.map((model) => `${model.name} [${(model.bases ?? []).map(typeOf).join(', ')}]`)).toEqual([
      'Node []',
      'MaybeNode []',
      'SubNode [Node]',
      'MaybeSubNode []',
    ]);
  });

  it('reads a union shared by twenty fields, forty levels deep, once for each pair of models', () => {
    // `Own<i>` has twenty fields of the type `MaybeOwn<i + 1>` (a union of one variant around
    // `Own<i + 1>`), over `Base<i>`, whose twenty fields are of the type `MaybeBase<i + 1>` or
    // `Base<i + 1>`. Read path by path, there are 20 ** 40 of them.
    const tower = (baseSide: 'a union' | 'a model', bottomFits: boolean): Model[] => {
      const levels = 40;
      const names = Array.from({ length: 20 }, (_, index) => `f${index}`);
      const models: Model[] = [];
      for (let level = 0; level < levels; level++) {
        const last = level === levels - 1;
        models.push({
          name: `Base${level}`,
          fields: last
            ? [field('leaf', str, { required: true })]
            : names.map((name) =>
                field(name, named(baseSide === 'a union' ? `MaybeBase${level + 1}` : `Base${level + 1}`)),
              ),
        });
        models.push({
          name: `Own${level}`,
          fields: last
            ? [field('leaf', str, { required: bottomFits })]
            : names.map((name) => field(name, named(`MaybeOwn${level + 1}`))),
        });
        models.push(
          union(`MaybeBase${level}`, [named(`Base${level}`)]),
          union(`MaybeOwn${level}`, [named(`Own${level}`)]),
        );
      }
      return models;
    };
    for (const baseSide of ['a union', 'a model'] as const) {
      expect(
        over(named('MaybeOwn0'), named(baseSide === 'a union' ? 'MaybeBase0' : 'Base0'), tower(baseSide, true)),
      ).toEqual(['Pet']);
      // The bottom does not fit: each level is read as a union, and then as the model its variant names.
      expect(
        over(named('MaybeOwn0'), named(baseSide === 'a union' ? 'MaybeBase0' : 'Base0'), tower(baseSide, false)),
      ).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// What `tsc --strict` does with the base
// ---------------------------------------------------------------------------

describe('#793 what `tsc --strict` does with `interface PetOutput extends Pet`', () => {
  const READINGS = ['variants', 'fields', 'fieldsFirst'] as const;
  type Reading = (typeof READINGS)[number];
  const text = (type: TypeRef): string => {
    switch (type.kind) {
      case 'primitive':
        return type.type === 'string'
          ? 'string'
          : type.type === 'boolean'
            ? 'boolean'
            : type.type === 'unknown'
              ? 'unknown'
              : 'number';
      case 'literal':
        return JSON.stringify(type.value);
      case 'enum':
        return (type.values ?? []).map((value) => JSON.stringify(value)).join(' | ') || 'never';
      case 'array':
        return `Array<${text(type.items)}>`;
      case 'map':
        return `Record<string, ${text(type.valueType)}>`;
      case 'nullable':
        return `(${text(type.inner)} | null)`;
      case 'union':
        return `(${type.variants.map(text).join(' | ')})`;
      case 'model':
        return type.name;
    }
  };
  /**
   * The models as an emitter that reads `bases` writes them, a named union in one of the three ways
   * of `FitContext.reading`. `PetOutput` is written on `Pet` whether the parser kept that base or not:
   * the question is what the compiler says about it.
   */
  const emit = (spec: ApiSpec, reading: Reading): string[] =>
    spec.models.map((model) => {
      const alias =
        model.variants && (reading === 'variants' || (reading === 'fieldsFirst' && model.fields.length === 0));
      if (alias) return `type ${model.name} = ${model.variants!.map(text).join(' | ')};`;
      const bases = model.name === 'PetOutput' ? ['Pet'] : (model.bases ?? []).map(typeOf);
      const own = model.fields.filter((f) => !(f.inheritedFrom && bases.includes(typeOf(f.inheritedFrom))));
      const members = own.map((f) => `${f.name}${f.required ? '' : '?'}: ${text(f.type)}`).join('; ');
      return `interface ${model.name}${bases.length ? ` extends ${bases.join(', ')}` : ''} { ${members} }`;
    });

  it('accepts each base that the parser keeps, but for the reading from `fields` of a union of one variant', async () => {
    const Either = { oneOf: [ref('TagOutput'), ref('TagFinal')] };
    const animals: Doc = {
      Animal: obj({ id: string }, ['id']),
      Cat: all(ref('Animal'), { properties: { meow: string } }),
      Dog: all(ref('Animal'), { properties: { bark: string } }),
      CatOrDog: { oneOf: [ref('Cat'), ref('Dog')] },
      Owner: obj({ pet: ref('Animal') }),
      Keeper: { ...all(ref('Owner')), properties: { pet: ref('CatOrDog') } },
    };
    const rows: Record<string, (spelling: Spelling) => Doc> = {
      'the issue': (spelling) => ({
        ...tags,
        N: nullable('3.1.0', spelling, ref('TagOutput')),
        Pet: obj({ name: string, tag: nullable('3.1.0', spelling, ref('Tag')) }),
        PetOutput: FORMS['a second member']('Pet', ref('N')),
      }),
      'a chain of two nullable unions under `$ref: Tag`': (spelling) => ({
        ...tags,
        N: nullable('3.1.0', spelling, ref('N1')),
        N1: nullable('3.1.0', spelling, ref('TagOutput')),
        Pet: obj({ name: string, tag: ref('Tag') }),
        PetOutput: FORMS['a second member']('Pet', ref('N')),
      }),
      'the union on the side of the base (`MaybeOwner`), `Keeper.pet: CatOrDog`': (spelling) => ({
        ...animals,
        MaybeOwner: nullable('3.1.0', spelling, ref('Owner')),
        Pet: obj({ name: string, owner: ref('MaybeOwner') }),
        PetOutput: FORMS['beside the allOf']('Pet', ref('Keeper'), 'owner'),
      }),
      'a union of several variants (`Either`), left as it is': () => ({
        ...tags,
        Either,
        Pet: obj({ name: string, tag: ref('Tag') }),
        PetOutput: FORMS['beside the allOf']('Pet', ref('Either')),
      }),
    };
    // One program for all the rows: a namespace for each row, spelling and reading.
    const source: string[] = [];
    const spaces: { label: string; start: number; end: number }[] = [];
    const kept: Record<string, string> = {};
    for (const [label, schemas] of Object.entries(rows)) {
      for (const spelling of SPELLINGS) {
        const spec = await parse(document('3.1.0', schemas(spelling)));
        kept[`${label}, ${spelling}`] = basesOf(spec);
        for (const reading of READINGS) {
          const start = source.join('\n').length;
          source.push(`namespace R${spaces.length} {`, ...emit(spec, reading).map((line) => `  ${line}`), '}');
          spaces.push({ label: `${label}, ${spelling}, ${reading}`, start, end: source.join('\n').length });
        }
      }
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-793-tsc-'));
    dirs.push(dir);
    const file = path.join(dir, 'check.ts');
    await fs.writeFile(file, `${source.join('\n')}\nexport {};\n`);
    const program = ts.createProgram([file], { strict: true, noEmit: true, skipLibCheck: true });
    const errors = new Map<string, string>();
    for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
      const space = spaces.find(({ start, end }) => diagnostic.start! >= start && diagnostic.start! <= end)!;
      if (!errors.has(space.label)) errors.set(space.label, `TS${diagnostic.code}`);
    }
    const table: string[] = [];
    for (const key of Object.keys(kept)) {
      const answers = READINGS.map((reading) => `${reading} ${errors.get(`${key}, ${reading}`) ?? 'ok'}`).join(', ');
      table.push(`${key}: the parser keeps ${kept[key]}; \`extends Pet\`: ${answers}`);
    }
    expect(table.join('\n')).toMatchInlineSnapshot(`
      "the issue, union: the parser keeps [Pet]; \`extends Pet\`: variants ok, fields TS2430, fieldsFirst ok
      the issue, list: the parser keeps [Pet]; \`extends Pet\`: variants ok, fields ok, fieldsFirst ok
      a chain of two nullable unions under \`$ref: Tag\`, union: the parser keeps []; \`extends Pet\`: variants TS2430, fields TS2430, fieldsFirst TS2430
      a chain of two nullable unions under \`$ref: Tag\`, list: the parser keeps [Pet]; \`extends Pet\`: variants ok, fields ok, fieldsFirst ok
      the union on the side of the base (\`MaybeOwner\`), \`Keeper.pet: CatOrDog\`, union: the parser keeps [Pet]; \`extends Pet\`: variants ok, fields ok, fieldsFirst ok
      the union on the side of the base (\`MaybeOwner\`), \`Keeper.pet: CatOrDog\`, list: the parser keeps []; \`extends Pet\`: variants ok, fields TS2430, fieldsFirst ok
      a union of several variants (\`Either\`), left as it is, union: the parser keeps []; \`extends Pet\`: variants ok, fields TS2430, fieldsFirst ok
      a union of several variants (\`Either\`), left as it is, list: the parser keeps []; \`extends Pet\`: variants ok, fields TS2430, fieldsFirst ok"
    `);
  }, 60_000);
});
