import { describe, it, expect, afterAll, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { diffSpecs } from '../../src/differ/diff.js';
import { contractChanges, textOnlyExit } from '../differ/without-text.js';
import { diffCommand } from '../../src/cli/diff.js';
import {
  allOfVetoesNull,
  clearSchemaNameTransform,
  declaresNull,
  extractSchemas,
  nullVote,
  pinnedDeclarationAdmitsNull,
  schemaAdmitsNull,
  schemaToTypeRef,
  type SchemaObject,
} from '../../src/parser/schemas.js';
import type { ApiSpec, Field, Model, Operation, TypeRef } from '../../src/ir/types.js';

/**
 * Issue #785: an `allOf` read as one of its members took that member's
 * `null` whatever the schema wrote beside it, where the vote that settles
 * a pair of declarations (`schemaAdmitsNull`) reads a `type` that names no
 * `null` as rejecting it. So `{ type: 'array', allOf: [{ type: ['array',
 * 'null'], items }] }` was `Tag[] | null` declared once and `Tag[]`
 * declared by two `allOf` members, and `oagen diff` between the two exited
 * 2. The type builder now asks the schema's own word by the helper the
 * vote asks (`rejectsNullItself`): `null` fails the `type`, as JSON Schema
 * reads it.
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-785-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}
const parse = async (doc: unknown): Promise<ApiSpec> => parseSpec(await writeDoc(doc));

type Doc = Record<string, unknown>;
const VERSIONS = ['3.1.0', '3.0.3'] as const;
type Version = (typeof VERSIONS)[number];

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const string = { type: 'string' };
const json = (schema: unknown) => ({ content: { 'application/json': { schema } } });
const ok = (schema: unknown) => ({ '200': { description: 'OK', ...json(schema) } });
const info = { title: 'Repro', version: '1.0.0' };
const notNull = { not: { type: 'null' } };

/** `schema` admitting `null` by its own `type`, as the version spells it. */
const nullableOf = (openapi: Version, schema: Doc): Doc =>
  openapi === '3.0.3' ? { ...schema, nullable: true } : { ...schema, type: [schema.type, 'null'] };

/** A kind of schema: its plain inline spelling, the `type` it names, and the component that is its nullable form. */
interface Kind {
  name: string;
  type: string;
  plain: Doc;
  component: string;
  /** Another type name, for a type list that names no `null`. */
  other: string;
}
const KINDS: Kind[] = [
  { name: 'array', type: 'array', plain: { type: 'array', items: ref('Tag') }, component: 'Tags', other: 'string' },
  {
    name: 'object',
    type: 'object',
    plain: { type: 'object', properties: { label: string } },
    component: 'Owner',
    other: 'string',
  },
  {
    name: 'map',
    type: 'object',
    plain: { type: 'object', additionalProperties: ref('Tag') },
    component: 'Labels',
    other: 'string',
  },
  {
    name: 'string',
    type: 'string',
    plain: { type: 'string', format: 'date-time' },
    component: 'Stamp',
    other: 'integer',
  },
  {
    name: 'enum',
    type: 'string',
    plain: { type: 'string', enum: ['cat', 'dog'] },
    component: 'Kind',
    other: 'integer',
  },
  {
    name: 'integer',
    type: 'integer',
    plain: { type: 'integer', minimum: 1 },
    component: 'Count',
    other: 'string',
  },
];
const kindOf = (name: string): Kind => KINDS.find((kind) => kind.name === name)!;
/** The inline nullable spelling of a kind; a nullable enum names `null` in its list too. */
const nullableKind = (openapi: Version, kind: Kind): Doc => {
  const schema = nullableOf(openapi, kind.plain);
  return kind.name === 'enum' ? { ...schema, enum: [...(kind.plain.enum as unknown[]), null] } : schema;
};

/** Every component the documents name: each kind's nullable form, an alias of it in both spellings, and the two components that say nothing of what an instance is. */
const components = (openapi: Version): Doc => {
  const schemas: Doc = {
    Tag: { type: 'object', properties: { label: string } },
    Described: { description: 'Any.' },
    NotNull: notNull,
  };
  for (const kind of KINDS) {
    schemas[kind.component] =
      kind.name === 'object'
        ? nullableOf(openapi, { type: 'object', properties: { name: string } })
        : nullableKind(openapi, kind);
    schemas[`${kind.component}Alias`] = ref(kind.component);
    schemas[`${kind.component}Wrapped`] = { allOf: [ref(kind.component)] };
  }
  return schemas;
};

/**
 * The issue's document: `GET /pets/{petId}` returning `PetOutput`, `Pet`
 * declaring `tags` as `first`, and `PetOutput: { allOf: [{ $ref: Pet }, {
 * properties: { nickname } }] }`, whose second member declares `tags` as
 * `second` beside `nickname` when one is given.
 */
const pets = (openapi: Version, first: unknown, second?: unknown) => ({
  openapi,
  info,
  paths: {
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: string }],
        responses: ok(ref('PetOutput')),
      },
    },
  },
  components: {
    schemas: {
      ...components(openapi),
      Pet: { type: 'object', properties: { name: string, tags: first } },
      PetOutput: {
        allOf: [ref('Pet'), { properties: { nickname: string, ...(second === undefined ? {} : { tags: second }) } }],
      },
    },
  },
});
/** One model whose two `allOf` members declare `tags`, so that nothing but the member order differs between two documents. */
const holder = (openapi: Version, first: unknown, second?: unknown) => ({
  openapi,
  info,
  paths: { '/holders': { get: { operationId: 'getHolder', responses: ok(ref('Holder')) } } },
  components: {
    schemas: {
      ...components(openapi),
      Holder: {
        allOf: [
          { type: 'object', properties: { tags: first } },
          ...(second === undefined ? [] : [{ type: 'object', properties: { tags: second } }]),
        ],
      },
    },
  },
});

/** A type as the issue's script prints it, a map and a union written out: `Tag[] | null`, `Record<string, Tag>`. */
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
      return type.format ? `${type.type}(${type.format})` : type.type;
    case 'literal':
      return JSON.stringify(type.value);
    default:
      return type.name;
  }
};
const modelOf = (spec: ApiSpec, name: string): Model | undefined => spec.models.find((m) => m.name === name);
const fieldOf = (spec: ApiSpec, model: string, field: string): Field | undefined =>
  modelOf(spec, model)?.fields.find((f) => f.name === field);
const tagsOf = (spec: ApiSpec, model = 'PetOutput'): string => typeOf(fieldOf(spec, model, 'tags')?.type);
/** The issue's script's line for one document: `Pet.tags: …, PetOutput.tags: …`. */
const line = (spec: ApiSpec): string =>
  ['Pet', 'PetOutput'].map((name) => `${name}.tags: ${tagsOf(spec, name)}`).join(', ');
const operationOf = (spec: ApiSpec, name: string): Operation | undefined =>
  spec.services.flatMap((service) => service.operations).find((operation) => operation.name === name);

/**
 * `model` without the base each field is taken from (`Field.inheritedFrom`).
 * An array or an inline object a later member redeclares as it is, is the
 * model's own field, where a map or a string redeclared so stays its
 * base's: as before, for a plain declaration too, and nothing `oagen diff`
 * reports.
 */
const withoutProvenance = (model: Model | undefined) =>
  model && { ...model, fields: model.fields.map(({ inheritedFrom: _base, ...field }) => field) };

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

/**
 * Whether `null` is an instance of `schema`, as JSON Schema applies its
 * keywords (OAS 3.1) and as the OAS 3.0.3 Schema Object does: `nullable:
 * true` adds `null` to the `type` written in the same Schema Object, and
 * nothing beside a `$ref` is read. The oracle the declaration alone is
 * checked against.
 */
const nullIsValid = (openapi: Version, schema: unknown, schemas: Doc): boolean => {
  if (typeof schema !== 'object' || schema === null) return schema !== false;
  const s = schema as Doc;
  if (typeof s.$ref === 'string') return nullIsValid(openapi, schemas[s.$ref.split('/').pop()!], schemas);
  if (s.type !== undefined) {
    const names = Array.isArray(s.type) ? s.type : [s.type];
    if (!names.includes('null') && !(openapi === '3.0.3' && s.nullable === true)) return false;
  }
  if (Array.isArray(s.enum) && !s.enum.includes(null)) return false;
  if (Array.isArray(s.allOf) && !s.allOf.every((member) => nullIsValid(openapi, member, schemas))) return false;
  if (Array.isArray(s.anyOf)) {
    // OAS 3.0.3: `nullable: true` beside a union stands for the `null` variant the document cannot write.
    const flagged = openapi === '3.0.3' && s.nullable === true;
    if (!flagged && !s.anyOf.some((variant) => nullIsValid(openapi, variant, schemas))) return false;
  }
  return s.not === undefined || !nullIsValid(openapi, s.not, schemas);
};

/** The member an `allOf` is read as, in each of its spellings; `reference` says it is a `$ref`, which stays the reference beside a member that names a `type`. */
interface Member {
  name: string;
  build: (openapi: Version, kind: Kind) => Doc;
  reference?: boolean;
}
const MEMBERS: Member[] = [
  { name: 'an inline nullable schema', build: (openapi, kind) => nullableKind(openapi, kind) },
  { name: 'a `$ref` to a nullable component', build: (_openapi, kind) => ref(kind.component), reference: true },
  { name: 'a `$ref` to an alias of it', build: (_openapi, kind) => ref(`${kind.component}Alias`), reference: true },
  {
    name: 'a `$ref` to an `allOf` alias of it',
    build: (_openapi, kind) => ref(`${kind.component}Wrapped`),
    reference: true,
  },
  {
    name: 'a nullable union',
    build: (openapi, kind) =>
      openapi === '3.0.3' ? { anyOf: [kind.plain], nullable: true } : { anyOf: [kind.plain, { type: 'null' }] },
  },
  {
    name: 'a member with a `type` beside an `allOf` of its own',
    build: (openapi, kind) => ({ type: kind.type, allOf: [nullableKind(openapi, kind)] }),
  },
  { name: 'a member that is an `allOf` alone', build: (openapi, kind) => ({ allOf: [nullableKind(openapi, kind)] }) },
];
const memberOf = (name: string): Member => MEMBERS.find((member) => member.name === name)!;

/** What a declaration writes beside the member; `undefined` where the form is not the version's, or needs a `$ref` member. */
type Beside = (openapi: Version, kind: Kind, member: Doc, reference: boolean) => Doc | undefined;
const BESIDES: Record<string, Beside> = {
  'a `type`': (_openapi, kind, member) => ({ type: kind.type, allOf: [member] }),
  'a type list without `null`': (openapi, kind, member) =>
    openapi === '3.1.0' ? { type: [kind.type, kind.other], allOf: [member] } : undefined,
  'a `type`, `nullable: false`': (_openapi, kind, member) => ({ type: kind.type, nullable: false, allOf: [member] }),
  'a `type` and a `description` member': (_openapi, kind, member) => ({
    type: kind.type,
    allOf: [member, { description: 'Text.' }],
  }),
  'a `type` and a `description` member first': (_openapi, kind, member) => ({
    type: kind.type,
    allOf: [{ description: 'Text.' }, member],
  }),
  'a `type` and a `$ref` to `Described`': (_openapi, kind, member) => ({
    type: kind.type,
    allOf: [member, ref('Described')],
  }),
  'a `type` and a `not` beside': (_openapi, kind, member) => ({ type: kind.type, ...notNull, allOf: [member] }),
  'a member that names the `type`': (_openapi, kind, member, reference) =>
    reference ? { allOf: [member, { type: kind.type }] } : undefined,
  'a member that names the `type`, first': (_openapi, kind, member, reference) =>
    reference ? { allOf: [{ type: kind.type }, member] } : undefined,
  'a wrapper around a member that names the `type`': (_openapi, kind, member, reference) =>
    reference ? { allOf: [member, { allOf: [{ type: kind.type }] }] } : undefined,
  'a wrapper typed so around the member, beside a `description`': (_openapi, kind, member) => ({
    allOf: [{ type: kind.type, allOf: [member] }, { description: 'Text.' }],
  }),
  // What stays as it was.
  'no `type`': (_openapi, _kind, member) => ({ allOf: [member] }),
  'a type list with `null`': (openapi, kind, member) =>
    openapi === '3.1.0' ? { type: [kind.type, 'null'], allOf: [member] } : undefined,
  'a `type`, `nullable: true`': (openapi, kind, member) =>
    openapi === '3.0.3' ? { type: kind.type, nullable: true, allOf: [member] } : undefined,
  '`nullable: true` and no `type`': (openapi, _kind, member) =>
    openapi === '3.0.3' ? { nullable: true, allOf: [member] } : undefined,
  'a member that names the `type` and `null`': (openapi, kind, member, reference) =>
    reference && openapi === '3.1.0' ? { allOf: [member, { type: [kind.type, 'null'] }] } : undefined,
  'a `not` beside': (_openapi, _kind, member) => ({ ...notNull, allOf: [member] }),
  'a `not` member': (_openapi, _kind, member) => ({ allOf: [member, notNull] }),
  'a `$ref` to `NotNull`': (_openapi, _kind, member) => ({ allOf: [member, ref('NotNull')] }),
};
/** The forms that write `null` in the schema's own `type`: the nullable wrapper around what the `allOf` describes, whatever the member admits. */
const OWN_WORD = ['a type list with `null`', 'a `type`, `nullable: true`'];

/**
 * The first part of the tests of #785: the declarations, and each reading of
 * an `allOf` of a nullable member. `type-beside-allof-nullable-member.allof.test.ts`
 * runs it. One file was one of the two slowest files of the suite, and a shard
 * of CI cannot divide a file.
 */
export function allOfSuite(): void {
  describe('#785 a `type` beside an `allOf` of a nullable member rejects `null`, declared once as declared twice', () => {
    const items = ref('Tag');
    const label = { label: string };
    /** The issue's `tags`, in each of the three spellings it names. */
    const declarations = {
      array: (openapi: Version) => ({ type: 'array', allOf: [nullableOf(openapi, { type: 'array', items })] }) as Doc,
      object: (openapi: Version) =>
        ({ type: 'object', allOf: [nullableOf(openapi, { type: 'object', properties: label })] }) as Doc,
      reference: () => ({ type: 'object', allOf: [ref('Owner')] }) as Doc,
    };

    it('the issue’s documents, and its script’s output', async () => {
      const lines: string[] = [];
      for (const [name, declared] of Object.entries(declarations)) {
        for (const openapi of VERSIONS) {
          const once = pets(openapi, declared(openapi));
          const twice = pets(openapi, declared(openapi), declared(openapi));
          lines.push(`${name}, ${openapi}, once.json ${line(await parse(once))}`);
          lines.push(`${name}, ${openapi}, twice.json ${line(await parse(twice))}`);
          // "`once.json` and `twice.json` then agree, and the diff between them reports nothing".
          await expectNoDiff(once, twice, `${name}, ${openapi}`);
        }
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "array, 3.1.0, once.json Pet.tags: Tag[], PetOutput.tags: Tag[]
      array, 3.1.0, twice.json Pet.tags: Tag[], PetOutput.tags: Tag[]
      array, 3.0.3, once.json Pet.tags: Tag[], PetOutput.tags: Tag[]
      array, 3.0.3, twice.json Pet.tags: Tag[], PetOutput.tags: Tag[]
      object, 3.1.0, once.json Pet.tags: PetTags, PetOutput.tags: PetOutputTags
      object, 3.1.0, twice.json Pet.tags: PetTags, PetOutput.tags: PetOutputTags
      object, 3.0.3, once.json Pet.tags: PetTags, PetOutput.tags: PetOutputTags
      object, 3.0.3, twice.json Pet.tags: PetTags, PetOutput.tags: PetOutputTags
      reference, 3.1.0, once.json Pet.tags: Owner, PetOutput.tags: Owner
      reference, 3.1.0, twice.json Pet.tags: Owner, PetOutput.tags: Owner
      reference, 3.0.3, once.json Pet.tags: Owner, PetOutput.tags: Owner
      reference, 3.0.3, twice.json Pet.tags: Owner, PetOutput.tags: Owner"
    `);
    });

    it('gives one `PetOutput` for both documents, whichever way the `null` is spelled', async () => {
      for (const [name, declared] of Object.entries(declarations)) {
        for (const openapi of VERSIONS) {
          const once = await parse(pets(openapi, declared(openapi)));
          const twice = await parse(pets(openapi, declared(openapi), declared(openapi)));
          expect(withoutProvenance(modelOf(twice, 'PetOutput')), `${name}, ${openapi}`).toEqual(
            withoutProvenance(modelOf(once, 'PetOutput')),
          );
          expect(fieldOf(once, 'PetOutput', 'tags')?.type.kind, `${name}, ${openapi}`).not.toBe('nullable');
        }
      }
    });

    it('types the declaration alone as the IR node the plain declaration is', async () => {
      const spec = await parse(pets('3.1.0', declarations.array('3.1.0')));
      expect(fieldOf(spec, 'Pet', 'tags')?.type).toEqual({ kind: 'array', items: { kind: 'model', name: 'Tag' } });
      const owner = await parse(pets('3.1.0', declarations.reference()));
      expect(fieldOf(owner, 'Pet', 'tags')?.type).toEqual({ kind: 'model', name: 'Owner' });
      // The component keeps its own `null`: a plain `$ref` to it is nullable still.
      const plain = await parse(pets('3.1.0', ref('Owner')));
      expect(fieldOf(plain, 'Pet', 'tags')?.type).toEqual({
        kind: 'nullable',
        inner: { kind: 'model', name: 'Owner' },
      });
    });
  });

  describe('#785 the declaration alone is what JSON Schema says of `null`, for every kind and every member', () => {
    describe.each(VERSIONS)('OpenAPI %s', (openapi) => {
      it.each(KINDS.map((kind) => kind.name))('%s: alone, and declared twice', async (name) => {
        const kind = kindOf(name);
        const schemas = { ...components(openapi) };
        for (const member of MEMBERS) {
          const built = member.build(openapi, kind);
          for (const [form, beside] of Object.entries(BESIDES)) {
            const declared = beside(openapi, kind, built, member.reference === true);
            if (declared === undefined) continue;
            const label = `${member.name}, ${form}`;
            const [once, twice] = [
              await parse(pets(openapi, declared)),
              await parse(pets(openapi, declared, declared)),
            ];
            const alone = fieldOf(once, 'PetOutput', 'tags')!.type;
            // The oracle: `null` is in the type exactly when it is an instance of the schema. A `type` of
            // the schema's own that names `null` is the one reading that differs, and is not this issue's.
            const says = nullIsValid(openapi, declared, schemas);
            if (!OWN_WORD.includes(form)) expect(alone.kind === 'nullable', label).toBe(says);
            // The two spellings of one schema: declared once, and by two `allOf` members.
            expect(tagsOf(twice), label).toBe(tagsOf(once));
            // A `description` member is the field's text when it is declared once only, so the text is put aside.
            expect(contractChanges(once, twice), label).toEqual([]);
            expect(contractChanges(twice, once), label).toEqual([]);
          }
        }
      });
    });

    it('the `type` beside the `allOf` takes the `null` away and nothing else', async () => {
      for (const openapi of VERSIONS) {
        for (const kind of KINDS) {
          for (const member of MEMBERS) {
            const built = member.build(openapi, kind);
            const label = `${openapi}, ${kind.name}, ${member.name}`;
            const without = await parse(pets(openapi, { allOf: [built] }));
            const beside = await parse(pets(openapi, { type: kind.type, allOf: [built] }));
            const type = fieldOf(without, 'PetOutput', 'tags')!.type;
            // The one member that rejects `null` itself, by the same rule a level down.
            const rejects = member.name === 'a member with a `type` beside an `allOf` of its own';
            expect(type.kind === 'nullable', label).toBe(!rejects);
            expect(fieldOf(beside, 'PetOutput', 'tags')!.type, label).toEqual(
              type.kind === 'nullable' ? type.inner : type,
            );
          }
        }
      }
    });
  });

  describe('#785 the four cells: alone, twice, before a nullable declaration, after one', () => {
    /** A declaration of the kind that rejects `null`, in the spelling this issue is about and in two spellings that were read so before. */
    const REJECTING: Record<string, (kind: Kind, member: Doc) => Doc> = {
      'a `type` beside the `allOf`': (kind, member) => ({ type: kind.type, allOf: [member] }),
      'a `not` member': (_kind, member) => ({ allOf: [member, notNull] }),
      'a `not` beside the `allOf`': (_kind, member) => ({ ...notNull, allOf: [member] }),
    };
    /** `PetOutput.tags` in the four documents of the pinned table, for `declared` beside the plain nullable declaration `nullable`. */
    const fourCells = async (openapi: Version, declared: Doc, nullable: Doc): Promise<string[]> => [
      tagsOf(await parse(pets(openapi, declared))),
      tagsOf(await parse(pets(openapi, declared, declared))),
      tagsOf(await parse(pets(openapi, declared, nullable))),
      tagsOf(await parse(pets(openapi, nullable, declared))),
    ];
    /** The kinds, with the member each is declared through, whose pairs the parser conjoins. */
    const conjoined: Array<[string, string]> = [
      ['array', 'an inline nullable schema'],
      ['array', 'a `$ref` to a nullable component'],
      ['object', 'an inline nullable schema'],
      ['object', 'a `$ref` to a nullable component'],
      ['map', 'an inline nullable schema'],
    ];
    /** The kinds whose pair keeps its first declaration whole, as before: nothing of the second is read. */
    const kept: Array<[string, string]> = [
      ['map', 'a `$ref` to a nullable component'],
      ['string', 'an inline nullable schema'],
      ['string', 'a `$ref` to a nullable component'],
      ['enum', 'an inline nullable schema'],
      ['enum', 'a `$ref` to a nullable component'],
      ['integer', 'an inline nullable schema'],
      ['integer', 'a `$ref` to a nullable component'],
    ];
    const table = async (openapi: Version, rows: Array<[string, string]>, spelling: string): Promise<string> => {
      const lines: string[] = [];
      for (const [kindName, memberName] of rows) {
        const kind = kindOf(kindName);
        const member = memberOf(memberName).build(openapi, kind);
        const cells = await fourCells(openapi, REJECTING[spelling]!(kind, member), member);
        lines.push(`${kindName}, ${memberName}: ${cells.join(' / ')}`);
      }
      return lines.join('\n');
    };

    it('agree for the kinds whose pairs are conjoined: an array, an inline object, an inline map, a `$ref` to an object component (OpenAPI 3.1.0)', async () => {
      // Each line: alone / twice / before a nullable declaration / after one.
      expect(await table('3.1.0', conjoined, 'a `type` beside the `allOf`')).toMatchInlineSnapshot(`
      "array, an inline nullable schema: Tag[] / Tag[] / Tag[] / Tag[]
      array, a \`$ref\` to a nullable component: Tag[] / Tag[] / Tag[] / Tag[]
      object, an inline nullable schema: PetOutputTags / PetOutputTags / PetOutputTags / PetOutputTags
      object, a \`$ref\` to a nullable component: Owner / Owner / Owner / Owner
      map, an inline nullable schema: Record<string, Tag> / Record<string, Tag> / Record<string, Tag> / Record<string, Tag>"
    `);
    });

    it('agree for the same kinds in an OpenAPI 3.0.3 document (`nullable: true` on the member)', async () => {
      expect(await table('3.0.3', conjoined, 'a `type` beside the `allOf`')).toMatchInlineSnapshot(`
      "array, an inline nullable schema: Tag[] / Tag[] / Tag[] / Tag[]
      array, a \`$ref\` to a nullable component: Tag[] / Tag[] / Tag[] / Tag[]
      object, an inline nullable schema: PetOutputTags / PetOutputTags / PetOutputTags / PetOutputTags
      object, a \`$ref\` to a nullable component: Owner / Owner / Owner / Owner
      map, an inline nullable schema: Record<string, Tag> / Record<string, Tag> / Record<string, Tag> / Record<string, Tag>"
    `);
    });

    it.each(VERSIONS)(
      'are one type whichever of the two members comes first, and `oagen diff` reports nothing (%s)',
      async (openapi) => {
        for (const [kindName, memberName] of conjoined) {
          const kind = kindOf(kindName);
          const member = memberOf(memberName).build(openapi, kind);
          const declared = { type: kind.type, allOf: [member] };
          const label = `${kindName}, ${memberName}`;
          // One model, two members that declare the property: nothing but their order differs.
          const [first, second] = [holder(openapi, declared, member), holder(openapi, member, declared)];
          await expectNoDiff(first, second, label);
          const alone = tagsOf(await parse(holder(openapi, declared)), 'Holder');
          expect(alone.endsWith('| null'), label).toBe(false);
          for (const doc of [first, second, holder(openapi, declared, declared)]) {
            expect(tagsOf(await parse(doc), 'Holder'), label).toBe(alone);
          }
        }
      },
    );

    it('follow the first declaration for a kind whose pair is not conjoined, as every declaration that rejects `null` did before', async () => {
      // A property a later member redeclares is typed by its first declaration that declares a type, and
      // the later one adds to it only where the two are conjoined. A string, an integer, an enum and a
      // `$ref` to a map component are not: "after a nullable declaration" is that nullable declaration.
      // The `type` spelling now gives the row the `not` spellings gave, and give still.
      const lines: string[] = [];
      for (const spelling of Object.keys(REJECTING)) lines.push(`${spelling}\n${await table('3.1.0', kept, spelling)}`);
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a \`type\` beside the \`allOf\`
      map, a \`$ref\` to a nullable component: Label / Label / Label / Label | null
      string, an inline nullable schema: string(date-time) / string(date-time) / string(date-time) / string(date-time) | null
      string, a \`$ref\` to a nullable component: string(date-time) / string(date-time) / string(date-time) / string(date-time) | null
      enum, an inline nullable schema: PetOutputTags / PetOutputTags / PetOutputTags / PetOutputTags | null
      enum, a \`$ref\` to a nullable component: Kind / Kind / Kind / Kind | null
      integer, an inline nullable schema: integer / integer / integer / integer | null
      integer, a \`$ref\` to a nullable component: integer / integer / integer / integer | null
      a \`not\` member
      map, a \`$ref\` to a nullable component: Label / Label / Label / Label | null
      string, an inline nullable schema: string(date-time) / string(date-time) / string(date-time) / string(date-time) | null
      string, a \`$ref\` to a nullable component: string(date-time) / string(date-time) / string(date-time) / string(date-time) | null
      enum, an inline nullable schema: PetOutputTags / PetOutputTags / PetOutputTags / PetOutputTags | null
      enum, a \`$ref\` to a nullable component: Kind / Kind / Kind / Kind | null
      integer, an inline nullable schema: integer / integer / integer / integer | null
      integer, a \`$ref\` to a nullable component: integer / integer / integer / integer | null
      a \`not\` beside the \`allOf\`
      map, a \`$ref\` to a nullable component: Label / Label / Label / Label | null
      string, an inline nullable schema: string(date-time) / string(date-time) / string(date-time) / string(date-time) | null
      string, a \`$ref\` to a nullable component: string(date-time) / string(date-time) / string(date-time) / string(date-time) | null
      enum, an inline nullable schema: PetOutputTags / PetOutputTags / PetOutputTags / PetOutputTags | null
      enum, a \`$ref\` to a nullable component: Kind / Kind / Kind / Kind | null
      integer, an inline nullable schema: integer / integer / integer / integer | null
      integer, a \`$ref\` to a nullable component: integer / integer / integer / integer | null"
    `);
    });

    it('follow the first declaration for a plain declaration of those kinds too', async () => {
      const lines: string[] = [];
      for (const name of ['string', 'enum', 'integer']) {
        const kind = kindOf(name);
        const cells = await fourCells('3.1.0', kind.plain, nullableKind('3.1.0', kind));
        lines.push(`${name}, the plain declaration: ${cells.join(' / ')}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "string, the plain declaration: string(date-time) / string(date-time) / string(date-time) / string(date-time) | null
      enum, the plain declaration: PetOutputTags / PetOutputTags / PetOutputTags / PetOutputTags | null
      integer, the plain declaration: integer / integer / integer / integer | null"
    `);
    });
  });

  describe('#785 the reading is the same at every site a schema is written at', () => {
    /** A document with `Holder.value`, more components and more paths. */
    const site = (openapi: Version, value: unknown, schemas: Doc = {}, paths: Doc = {}) => ({
      openapi,
      info,
      paths: { '/holders': { get: { operationId: 'getHolder', responses: ok(ref('Holder')) } }, ...paths },
      components: {
        schemas: { ...components(openapi), ...schemas, Holder: { type: 'object', properties: { value } } },
      },
    });
    const valueOf = (spec: ApiSpec): string => typeOf(fieldOf(spec, 'Holder', 'value')?.type);
    const things = (operation: Doc) => ({ '/things': { get: { operationId: 'listThings', ...operation } } });
    const envelope = (data: unknown) => ({
      type: 'object',
      properties: { data, list_metadata: { type: 'object', properties: { after: string } } },
    });
    const after = [{ name: 'after', in: 'query', schema: string }];
    /** `declared` written at each site, and what the IR types there. */
    const SITES: Record<string, (openapi: Version, declared: Doc) => Promise<string>> = {
      'a field': async (openapi, declared) => valueOf(await parse(site(openapi, declared))),
      'a component': async (openapi, declared) =>
        valueOf(await parse(site(openapi, ref('Declared'), { Declared: declared }))),
      'an alias of the component': async (openapi, declared) =>
        valueOf(await parse(site(openapi, ref('Alias'), { Declared: declared, Alias: ref('Declared') }))),
      'array items': async (openapi, declared) =>
        valueOf(await parse(site(openapi, { type: 'array', items: declared }))),
      'map values': async (openapi, declared) =>
        valueOf(await parse(site(openapi, { type: 'object', additionalProperties: declared }))),
      'a union variant': async (openapi, declared) =>
        valueOf(await parse(site(openapi, { oneOf: [declared, { type: 'boolean' }] }))),
      'a request body': async (openapi, declared) => {
        const paths = {
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: json(declared),
              responses: { '204': { description: 'OK' } },
            },
          },
        };
        return typeOf(operationOf(await parse(site(openapi, string, {}, paths)), 'createThing')?.requestBody);
      },
      'a response body': async (openapi, declared) =>
        typeOf(
          operationOf(await parse(site(openapi, string, {}, things({ responses: ok(declared) }))), 'listThings')
            ?.response,
        ),
      'an error body': async (openapi, declared) => {
        const responses = { ...ok(string), '404': { description: 'No', ...json(declared) } };
        return typeOf(
          operationOf(await parse(site(openapi, string, {}, things({ responses }))), 'listThings')?.errors[0]?.type,
        );
      },
      'a query parameter': async (openapi, declared) => {
        const parameters = [{ name: 'filter', in: 'query', schema: declared }];
        const spec = await parse(site(openapi, string, {}, things({ parameters, responses: ok(string) })));
        return typeOf(operationOf(spec, 'listThings')?.queryParams[0]?.type);
      },
      'a response header': async (openapi, declared) => {
        const responses = {
          '200': { description: 'OK', headers: { 'X-Value': { schema: declared } }, ...json(string) },
        };
        const spec = await parse(site(openapi, string, {}, things({ responses })));
        return typeOf(operationOf(spec, 'listThings')?.responseHeaders?.[0]?.type);
      },
      "a list envelope's items": async (openapi, declared) => {
        const responses = ok(envelope({ type: 'array', items: declared }));
        const operation = operationOf(
          await parse(site(openapi, string, {}, things({ parameters: after, responses }))),
          'listThings',
        );
        return `${typeOf(operation?.response)}, item ${typeOf(operation?.pagination?.itemType)}`;
      },
    };
    const sitesTable = async (openapi: Version, rows: Array<[string, string]>): Promise<string> => {
      const lines: string[] = [];
      for (const [kindName, memberName] of rows) {
        const kind = kindOf(kindName);
        const member = memberOf(memberName).build(openapi, kind);
        const cells: string[] = [];
        for (const [name, read] of Object.entries(SITES)) {
          const [beside, without] = [
            await read(openapi, { type: kind.type, allOf: [member] }),
            await read(openapi, { allOf: [member] }),
          ];
          // The site reads the `null` the member admits, and none beside the `type`.
          expect(without.includes('| null'), `${kindName}, ${memberName}, ${name}`).toBe(true);
          expect(beside.includes('null'), `${kindName}, ${memberName}, ${name}`).toBe(false);
          cells.push(`${name}: ${beside} (no \`type\`: ${without})`);
        }
        lines.push(`${kindName}, ${memberName}\n    ${cells.join('\n    ')}`);
      }
      return lines.join('\n');
    };
    const rows: Array<[string, string]> = [
      ['array', 'an inline nullable schema'],
      ['object', 'a `$ref` to a nullable component'],
      ['string', 'a nullable union'],
    ];

    it('a field, a component and its alias, items, values, a variant, a body, a parameter, a header, a list’s items', async () => {
      expect(await sitesTable('3.1.0', rows)).toMatchInlineSnapshot(`
      "array, an inline nullable schema
          a field: Tag[] (no \`type\`: Tag[] | null)
          a component: Tag[] (no \`type\`: Tag[] | null)
          an alias of the component: Tag[] (no \`type\`: Tag[] | null)
          array items: Tag[][] (no \`type\`: (Tag[] | null)[])
          map values: Record<string, Tag[]> (no \`type\`: Record<string, Tag[] | null>)
          a union variant: (Tag[] | boolean) (no \`type\`: (Tag[] | null | boolean))
          a request body: Tag[] (no \`type\`: Tag[] | null)
          a response body: Tag[] (no \`type\`: Tag[] | null)
          an error body: Tag[] (no \`type\`: Tag[] | null)
          a query parameter: Tag[] (no \`type\`: Tag[] | null)
          a response header: Tag[] (no \`type\`: Tag[] | null)
          a list envelope's items: Tag[][], item Tag[] (no \`type\`: (Tag[] | null)[], item Tag[] | null)
      object, a \`$ref\` to a nullable component
          a field: Owner (no \`type\`: Owner | null)
          a component: Declared (no \`type\`: Declared | null)
          an alias of the component: Alias (no \`type\`: Alias | null)
          array items: Owner[] (no \`type\`: (Owner | null)[])
          map values: Record<string, Owner> (no \`type\`: Record<string, Owner | null>)
          a union variant: (Owner | boolean) (no \`type\`: (Owner | null | boolean))
          a request body: Owner (no \`type\`: Owner | null)
          a response body: Owner (no \`type\`: Owner | null)
          an error body: Owner (no \`type\`: Owner | null)
          a query parameter: Owner (no \`type\`: Owner | null)
          a response header: Owner (no \`type\`: Owner | null)
          a list envelope's items: Owner[], item Owner (no \`type\`: (Owner | null)[], item Owner | null)
      string, a nullable union
          a field: string(date-time) (no \`type\`: string(date-time) | null)
          a component: string(date-time) (no \`type\`: string(date-time) | null)
          an alias of the component: string(date-time) (no \`type\`: string(date-time) | null)
          array items: string(date-time)[] (no \`type\`: (string(date-time) | null)[])
          map values: Record<string, string(date-time)> (no \`type\`: Record<string, string(date-time) | null>)
          a union variant: (string(date-time) | boolean) (no \`type\`: (string(date-time) | null | boolean))
          a request body: string(date-time) (no \`type\`: string(date-time) | null)
          a response body: string(date-time) (no \`type\`: string(date-time) | null)
          an error body: string(date-time) (no \`type\`: string(date-time) | null)
          a query parameter: string(date-time) (no \`type\`: string(date-time) | null)
          a response header: string(date-time) (no \`type\`: string(date-time) | null)
          a list envelope's items: string(date-time)[], item string(date-time) (no \`type\`: (string(date-time) | null)[], item string(date-time) | null)"
    `);
    });

    it('in an OpenAPI 3.0.3 document alike', async () => {
      expect(await sitesTable('3.0.3', rows)).toBe(await sitesTable('3.1.0', rows));
    });

    it.each(VERSIONS)('for every kind and member at a field, a component and a response body (%s)', async (openapi) => {
      for (const kind of KINDS) {
        for (const member of MEMBERS) {
          const declared = { type: kind.type, allOf: [member.build(openapi, kind)] };
          for (const name of [
            'a field',
            'a component',
            'an alias of the component',
            'a response body',
            'a query parameter',
          ]) {
            expect(await SITES[name]!(openapi, declared), `${kind.name}, ${member.name}, ${name}`).not.toContain(
              'null',
            );
          }
        }
      }
    });

    it.each(VERSIONS)(
      'a list envelope’s `data`: the body and the item type, with the same pagination (%s)',
      async (openapi) => {
        const tags = nullableOf(openapi, { type: 'array', items: ref('Tag') });
        const read = async (data: unknown) => {
          const responses = ok(envelope(data));
          const operation = operationOf(
            await parse(site(openapi, string, {}, things({ parameters: after, responses }))),
            'listThings',
          );
          return { response: typeOf(operation?.response), pagination: operation?.pagination };
        };
        const [beside, plain, member] = [
          await read({ type: 'array', allOf: [tags] }),
          await read({ type: 'array', items: ref('Tag') }),
          await read({ allOf: [tags] }),
        ];
        // The declaration is the plain array to the pagination walk too: one item type, one data path.
        expect(beside).toEqual(plain);
        expect(beside.pagination?.itemType).toEqual({ kind: 'model', name: 'Tag' });
        expect(member.pagination?.itemType).toEqual({ kind: 'model', name: 'Tag' });
      },
    );
  });

  describe('#785 the `type` written as one more member is the `type` written beside the `allOf`', () => {
    /** `Pet.tags` declared as each of `rows`, with the four cells of each beside a plain `$ref` to the component. */
    const table = async (openapi: Version, rows: Array<[string, Doc, Doc]>): Promise<string> => {
      const lines: string[] = [];
      for (const [label, declared, nullable] of rows) {
        const cells = [
          tagsOf(await parse(pets(openapi, declared))),
          tagsOf(await parse(pets(openapi, declared, declared))),
          tagsOf(await parse(pets(openapi, declared, nullable))),
          tagsOf(await parse(pets(openapi, nullable, declared))),
        ];
        lines.push(`${label}: ${cells.join(' / ')}`);
      }
      return lines.join('\n');
    };
    const rows: Array<[string, Doc, Doc]> = [
      ['`type: array` beside a `$ref` to a nullable array', { type: 'array', allOf: [ref('Tags')] }, ref('Tags')],
      ['a member `{ type: array }` beside it', { allOf: [ref('Tags'), { type: 'array' }] }, ref('Tags')],
      ['that member first', { allOf: [{ type: 'array' }, ref('Tags')] }, ref('Tags')],
      ['that member with a limit', { allOf: [ref('Tags'), { type: 'array', minItems: 1 }] }, ref('Tags')],
      ['that member in a wrapper', { allOf: [ref('Tags'), { allOf: [{ type: 'array' }] }] }, ref('Tags')],
      [
        'that member around annotations',
        { allOf: [ref('Tags'), { type: 'array', allOf: [{ description: 'Text.' }] }] },
        ref('Tags'),
      ],
    ];

    it('for a `$ref` to a nullable array component: the same four cells', async () => {
      // Each line: alone / twice / before a plain `$ref` / after one. Every cell was `Tag[] | null` but the
      // last, which was `Tag[]`: the pair asked `schemaAdmitsNull`, and the type builder no `type`.
      expect(await table('3.1.0', rows)).toMatchInlineSnapshot(`
      "\`type: array\` beside a \`$ref\` to a nullable array: Tag[] / Tag[] / Tag[] / Tag[]
      a member \`{ type: array }\` beside it: Tag[] / Tag[] / Tag[] / Tag[]
      that member first: Tag[] / Tag[] / Tag[] / Tag[]
      that member with a limit: Tag[] / Tag[] / Tag[] / Tag[]
      that member in a wrapper: Tag[] / Tag[] / Tag[] / Tag[]
      that member around annotations: Tag[] / Tag[] / Tag[] / Tag[]"
    `);
      expect(await table('3.0.3', rows)).toBe(await table('3.1.0', rows));
    });

    it('and `oagen diff` between the two spellings reports nothing', async () => {
      // Beside a `$ref` to an object or a map component, `{ type: 'object' }` is an inline object member
      // and the `allOf` a merge, which admitted no `null` before either.
      for (const openapi of VERSIONS) {
        for (const name of ['array', 'string', 'enum', 'integer']) {
          const kind = kindOf(name);
          const member = ref(kind.component);
          await expectNoDiff(
            pets(openapi, { type: kind.type, allOf: [member] }),
            pets(openapi, { allOf: [member, { type: kind.type }] }),
            `${openapi}, ${name}`,
          );
        }
        const merged = await parse(pets(openapi, { allOf: [ref('Owner'), { type: 'object' }] }));
        expect(fieldOf(merged, 'Pet', 'tags')?.type).toEqual({ kind: 'model', name: 'PetTags' });
      }
    });

    it('a member that names `null` in its `type` rejects nothing, and neither does a `type` list that names it', async () => {
      const lines: string[] = [];
      for (const [label, declared] of [
        ['a member `{ type: [array, null] }`', { allOf: [ref('Tags'), { type: ['array', 'null'] }] }],
        ['a member `{ type: null }`', { allOf: [ref('Tags'), { type: 'null' }] }],
        ['`type: null` beside the `allOf`', { type: 'null', allOf: [ref('Tags')] }],
        [
          'a member that names `null` and writes a `not`',
          { allOf: [ref('Tags'), { type: ['array', 'null'], ...notNull }] },
        ],
      ] as const) {
        lines.push(`${label}: ${tagsOf(await parse(pets('3.1.0', declared)))}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a member \`{ type: [array, null] }\`: Tag[] | null
      a member \`{ type: null }\`: Tag[] | null
      \`type: null\` beside the \`allOf\`: Tag[] | null
      a member that names \`null\` and writes a \`not\`: Tag[] | null"
    `);
    });

    it('reads the `type` of a wrapper the readers splice open around the `$ref`', async () => {
      // The wrapper is spliced open where another member declares a type, and its `type` goes with it.
      // `null` fails it all the same, as the vote reads it from the members as written.
      const wrapper = { type: 'object', allOf: [ref('Owner')] };
      const lines: string[] = [];
      for (const [label, declared] of [
        ['the wrapper alone', { allOf: [wrapper] }],
        ['beside a `description`', { allOf: [wrapper, { description: 'Text.' }] }],
        ['beside `{ type: [object, null] }`', { allOf: [wrapper, { type: ['object', 'null'] }] }],
        ['that member first', { allOf: [{ type: ['object', 'null'] }, wrapper] }],
        ['under a second wrapper', { allOf: [{ allOf: [wrapper] }, { type: ['object', 'null'] }] }],
        ['a wrapper with no `type`', { allOf: [{ allOf: [ref('Owner')] }, { type: ['object', 'null'] }] }],
        ['a wrapper typed `[object, null]`', { allOf: [{ type: ['object', 'null'], allOf: [ref('Owner')] }] }],
      ] as const) {
        const [once, twice] = [await parse(pets('3.1.0', declared)), await parse(pets('3.1.0', declared, declared))];
        expect(tagsOf(twice), label).toBe(tagsOf(once));
        lines.push(`${label}: ${tagsOf(once)}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "the wrapper alone: Owner
      beside a \`description\`: Owner
      beside \`{ type: [object, null] }\`: Owner
      that member first: Owner
      under a second wrapper: Owner
      a wrapper with no \`type\`: Owner | null
      a wrapper typed \`[object, null]\`: Owner | null"
    `);
    });
  });

  describe('#785 a member that is a JSON Pointer `$ref`', () => {
    /** `Holder.name` admits `null`; `Pet.tags` is declared around a pointer to it. */
    const document = (openapi: Version, tags: unknown) => ({
      openapi,
      info,
      paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
      components: {
        schemas: {
          Holder: {
            type: 'object',
            properties: {
              name: nullableOf(openapi, { type: 'string' }),
              owner: nullableOf(openapi, { type: 'object', properties: { id: string } }),
            },
          },
          Pet: { type: 'object', properties: { tags } },
        },
      },
    });
    const pointer = (property: string) => ({ $ref: `#/components/schemas/Holder/properties/${property}` });

    it.each(VERSIONS)('is settled without the `null` the `type` rejects (%s)', async (openapi) => {
      // The reference has no type until the pointers are settled: the rejection is kept with it.
      const read = async (tags: unknown) => typeOf(fieldOf(await parse(document(openapi, tags)), 'Pet', 'tags')?.type);
      expect(await read({ allOf: [pointer('name')] })).toBe('string | null');
      expect(await read({ type: 'string', allOf: [pointer('name')] })).toBe('string');
      expect(await read({ allOf: [pointer('name'), { type: 'string' }] })).toBe('string');
      expect(await read({ allOf: [pointer('name'), notNull] })).toBe('string');
      expect(await read({ allOf: [pointer('owner')] })).toBe('HolderOwner | null');
      expect(await read({ type: 'object', allOf: [pointer('owner')] })).toBe('HolderOwner');
      expect(await read(nullableOf(openapi, { type: 'string', allOf: [pointer('name')] }))).toBe('string | null');
    });
  });

  describe('#785 what stays as it was', () => {
    const items = ref('Tag');
    const nullableArray = { type: ['array', 'null'], items };

    it('the controls: no `type`, a `type` that names `null`, a plain member', async () => {
      const lines: string[] = [];
      for (const [label, declared] of [
        ['no `type` beside the `allOf`', { allOf: [nullableArray] }],
        ['a type list naming `null` beside a nullable member', { type: ['array', 'null'], allOf: [nullableArray] }],
        ['a plain `type` beside a plain member', { type: 'array', allOf: [{ type: 'array', items }] }],
        ['a type list naming `null`, no `allOf`', nullableArray],
        // The converse: the schema's own word, whatever the member admits. JSON Schema applies the member
        // too, and `null` fails it; the parser reads a nullable `type` beside an `allOf` as the nullable
        // wrapper around what the `allOf` describes.
        [
          'a type list naming `null` beside a plain member',
          { type: ['array', 'null'], allOf: [{ type: 'array', items }] },
        ],
        ['a `not` beside the `allOf`', { ...notNull, allOf: [nullableArray] }],
        ['two members beside the `type`: a merge', { type: 'object', allOf: [ref('Owner'), ref('Labels')] }],
      ] as const) {
        const [once, twice] = [await parse(pets('3.1.0', declared)), await parse(pets('3.1.0', declared, declared))];
        lines.push(`${label}: ${tagsOf(once)} / ${tagsOf(twice)}`);
      }
      // Each line: alone / twice.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "no \`type\` beside the \`allOf\`: Tag[] | null / Tag[] | null
      a type list naming \`null\` beside a nullable member: Tag[] | null / Tag[] | null
      a plain \`type\` beside a plain member: Tag[] / Tag[]
      a type list naming \`null\`, no \`allOf\`: Tag[] | null / Tag[] | null
      a type list naming \`null\` beside a plain member: Tag[] | null / Tag[] | null
      a \`not\` beside the \`allOf\`: Tag[] / Tag[]
      two members beside the \`type\`: a merge: PetOutputTags / PetOutputTags"
    `);
    });

    it('OAS 3.0.3: `nullable: true` beside the `type` admits `null`, on the member alone it does not', async () => {
      const flagged = { type: 'array', nullable: true, items };
      const lines: string[] = [];
      for (const [label, declared] of [
        ['the flag on the member alone', { type: 'array', allOf: [flagged] }],
        [
          'the flag beside the `type`, a plain member',
          { type: 'array', nullable: true, allOf: [{ type: 'array', items }] },
        ],
        ['the flag on both', { type: 'array', nullable: true, allOf: [flagged] }],
        ['`nullable: false` beside the `type`', { type: 'array', nullable: false, allOf: [flagged] }],
        ['the flag with no `type` beside it', { nullable: true, allOf: [{ type: 'array', items }] }],
        ['the flag with no `type`, a nullable member', { nullable: true, allOf: [flagged] }],
      ] as const) {
        lines.push(`${label}: ${tagsOf(await parse(pets('3.0.3', declared)))}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "the flag on the member alone: Tag[]
      the flag beside the \`type\`, a plain member: Tag[] | null
      the flag on both: Tag[] | null
      \`nullable: false\` beside the \`type\`: Tag[]
      the flag with no \`type\` beside it: Tag[]
      the flag with no \`type\`, a nullable member: Tag[] | null"
    `);
    });

    it('a `nullable` that is not `true`: the type builder reads the flag, the predicates do not', async () => {
      // Not this issue's: the declaration alone is nullable by the flag, and a pair reads none.
      const lines: string[] = [];
      for (const [label, declared, nullable] of [
        ['an array', { type: 'array', nullable: 'yes', allOf: [nullableArray] }, nullableArray],
        ['a `$ref` to a nullable object', { type: 'object', nullable: 'yes', allOf: [ref('Owner')] }, ref('Owner')],
      ] as const) {
        const cells = [
          tagsOf(await parse(pets('3.1.0', declared))),
          tagsOf(await parse(pets('3.1.0', declared, declared))),
          tagsOf(await parse(pets('3.1.0', declared, nullable))),
          tagsOf(await parse(pets('3.1.0', nullable, declared))),
        ];
        lines.push(`${label}: ${cells.join(' / ')}`);
      }
      // Each line: alone / twice / before a nullable declaration / after one.
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "an array: Tag[] | null / Tag[] / Tag[] / Tag[]
      a \`$ref\` to a nullable object: Owner | null / Owner | null / Owner | null / Owner"
    `);
    });

    it('a member that says what an instance is with no `type` leaves the reference its `null`', async () => {
      // Only a `type` and a `not` are asked. JSON Schema admits `null` beside `items` and beside
      // `additionalProperties`, and rejects it beside an `enum:` list that leaves it out; the type builder
      // reads none of these where the `allOf` is read as its `$ref`.
      const lines: string[] = [];
      for (const [label, declared] of [
        ['`{ items }` beside a `$ref` to a nullable array', { allOf: [ref('Tags'), { items }] }],
        [
          '`{ additionalProperties }` beside a `$ref` to a nullable map',
          { allOf: [ref('Labels'), { additionalProperties: string }] },
        ],
        ['`{ enum: [cat] }` beside a `$ref` to a nullable enum', { allOf: [ref('Kind'), { enum: ['cat'] }] }],
        ['`{ minItems: 1 }` beside a `$ref` to a nullable array', { allOf: [ref('Tags'), { minItems: 1 }] }],
      ] as const) {
        lines.push(`${label}: ${tagsOf(await parse(pets('3.1.0', declared)))}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "\`{ items }\` beside a \`$ref\` to a nullable array: Tag[] | null
      \`{ additionalProperties }\` beside a \`$ref\` to a nullable map: Label | null
      \`{ enum: [cat] }\` beside a \`$ref\` to a nullable enum: Kind | null
      \`{ minItems: 1 }\` beside a \`$ref\` to a nullable array: Tag[] | null"
    `);
    });

    it('a `type` beside a nullable `oneOf`/`anyOf` wrapper keeps the wrapper’s `null`: the union’s own variant', async () => {
      // JSON Schema rejects `null` here too. The wrapper's `null` variant is the schema's own word to the
      // type builder and to the vote alike, so the declaration reads the same once and twice; inside an
      // `allOf` member the same union is the member's, and the `type` beside the `allOf` rejects its `null`.
      const union = { anyOf: [{ type: 'array', items }, { type: 'null' }] };
      const beside = { type: 'array', ...union };
      const inMember = { type: 'array', allOf: [union] };
      const cells = async (declared: Doc) =>
        [await parse(pets('3.1.0', declared)), await parse(pets('3.1.0', declared, declared))].map((spec) =>
          tagsOf(spec),
        );
      expect(await cells(beside)).toEqual(['Tag[] | null', 'Tag[] | null']);
      expect(await cells(inMember)).toEqual(['Tag[]', 'Tag[]']);
      // The two spellings agreed before (both nullable alone), and `oagen diff` between them now reports the `null`.
      expect(await diffExit(pets('3.1.0', beside), pets('3.1.0', inMember))).toBe(2);
      expect(await diffExit(pets('3.1.0', inMember), pets('3.1.0', beside))).toBe(2);
    });

    it('a `not` still takes the `null` away, with or without the `type` (#716)', async () => {
      for (const openapi of VERSIONS) {
        for (const kind of KINDS) {
          const member = ref(kind.component);
          const bare = tagsOf(await parse(pets(openapi, { allOf: [member, notNull] })));
          expect(bare, kind.name).not.toContain('null');
          for (const declared of [
            { type: kind.type, allOf: [member, notNull] },
            { type: kind.type, ...notNull, allOf: [member] },
            { ...notNull, allOf: [member] },
            { allOf: [member, ref('NotNull')] },
          ]) {
            expect(tagsOf(await parse(pets(openapi, declared))), kind.name).toBe(bare);
          }
        }
      }
    });
  });

  describe('#785 a type list beside the `allOf` that names no `null` rejects it, as one `type` does', () => {
    const items = ref('Tag');
    const nullableArray = { type: ['array', 'null'], items };

    it('for each per-type copy of the list', async () => {
      const lines: string[] = [];
      for (const [label, declared] of [
        ['`[array, string]` beside a nullable array', { type: ['array', 'string'], allOf: [nullableArray] }],
        ['`[array, string]` beside a `$ref` to one', { type: ['array', 'string'], allOf: [ref('Tags')] }],
        ['`[array, object]` beside a nullable array', { type: ['array', 'object'], allOf: [nullableArray] }],
        [
          '`[string, integer]` beside a nullable string',
          { type: ['string', 'integer'], allOf: [{ type: ['string', 'null'] }] },
        ],
        [
          '`[string, integer]` beside a nullable union',
          { type: ['string', 'integer'], allOf: [{ anyOf: [string, { type: 'null' }] }] },
        ],
        // A list that names `null` is the schema's own word, and the union is nullable once.
        [
          '`[array, string, null]` beside a nullable array',
          { type: ['array', 'string', 'null'], allOf: [nullableArray] },
        ],
        [
          '`[string, integer, null]` beside a nullable string',
          { type: ['string', 'integer', 'null'], allOf: [{ type: ['string', 'null'] }] },
        ],
        [
          '`[array, string]`, `nullable: true`, beside a nullable array',
          { type: ['array', 'string'], nullable: true, allOf: [nullableArray] },
        ],
      ] as const) {
        const [once, twice] = [await parse(pets('3.1.0', declared)), await parse(pets('3.1.0', declared, declared))];
        expect(tagsOf(twice), label).toBe(tagsOf(once));
        expect(diffSpecs(once, twice).changes, label).toEqual([]);
        lines.push(`${label}: ${tagsOf(once)}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "\`[array, string]\` beside a nullable array: Tag[]
      \`[array, string]\` beside a \`$ref\` to one: Tag[]
      \`[array, object]\` beside a nullable array: Tag[]
      \`[string, integer]\` beside a nullable string: string
      \`[string, integer]\` beside a nullable union: string
      \`[array, string, null]\` beside a nullable array: Tag[] | null
      \`[string, integer, null]\` beside a nullable string: string | null
      \`[array, string]\`, \`nullable: true\`, beside a nullable array: Tag[] | null"
    `);
    });
  });

  describe('#785 the readers of an `allOf`’s `null` give one answer', () => {
    const Owner = { type: ['object', 'null'], properties: { name: string } };
    const schemas: Doc = {
      Owner,
      Tag: { type: ['object', 'null'], properties: { label: string } },
      Tags: { type: ['array', 'null'], items: string },
      Kind: { type: ['string', 'null'], enum: ['cat', 'dog', null] },
      NotNull: notNull,
      Described: { description: 'Any.' },
    };
    const at = (name: string): SchemaObject => ref(name) as SchemaObject;
    const nullableString: SchemaObject = { type: ['string', 'null'] };

    it('`allOfVetoesNull`: a `type` that names no `null` rejects it, beside the `allOf`, in a member, on a wrapper', () => {
      within(schemas, () => {
        const rejecting: SchemaObject[] = [
          { type: 'object', allOf: [at('Owner')] },
          { type: 'string', allOf: [nullableString] },
          { type: ['string', 'integer'], allOf: [nullableString] },
          { type: 'string', nullable: false, allOf: [nullableString] },
          { type: 'object', allOf: [at('Owner'), { description: 'Text.' }] },
          { type: 'object', allOf: [at('Owner'), at('Described')] },
          { allOf: [at('Tags'), { type: 'array' }] },
          { allOf: [{ type: 'array' }, at('Tags')] },
          { allOf: [at('Tags'), { allOf: [{ type: 'array' }] }] },
          { allOf: [at('Tags'), { type: 'array', allOf: [{ description: 'Text.' }] }] },
          { allOf: [at('Owner'), { type: 'string' }] },
          { allOf: [{ type: 'object', allOf: [at('Owner')] }, { type: ['object', 'null'] }] },
          { allOf: [{ allOf: [{ type: 'object', allOf: [at('Owner')] }] }, { type: ['object', 'null'] }] },
          // A `type` that is no type name is a `type` that names no `null`, as the vote reads it.
          { type: 5 as unknown as string, allOf: [nullableString] },
          { type: [] as string[], allOf: [nullableString] },
        ];
        const keeping: SchemaObject[] = [
          { allOf: [at('Owner')] },
          { allOf: [nullableString] },
          { allOf: [at('Owner'), { description: 'Text.' }] },
          // A `type` that names `null` is the schema's nullable wrapper, and no rejection.
          { type: ['object', 'null'], allOf: [at('Owner')] },
          { type: 'object', nullable: true, allOf: [at('Owner')] },
          { type: 'null', allOf: [at('Owner')] },
          { allOf: [at('Tags'), { type: ['array', 'null'] }] },
          { allOf: [at('Tags'), { type: 'null' }] },
          { allOf: [at('Tags'), { type: 'array', nullable: true }] },
          // `nullable: true` with no `type` declares nothing.
          { nullable: true, allOf: [at('Owner')] },
          // The member the `allOf` is read as is not asked, whatever its own `type` says.
          { allOf: [{ type: 'object', allOf: [at('Owner')] }] },
          { allOf: [{ allOf: [at('Owner')] }, { type: ['object', 'null'] }] },
          // A member that says what an instance is with no `type` is not asked.
          { allOf: [at('Tags'), { items: string }] },
          { allOf: [at('Kind'), { enum: ['cat'] }] },
        ];
        expect(rejecting.filter((schema) => !allOfVetoesNull(schema))).toEqual([]);
        expect(keeping.filter((schema) => allOfVetoesNull(schema))).toEqual([]);
        // The `not` is read as before beside a `type` that names `null`: the wrapper's `null` stands (#726).
        expect(allOfVetoesNull({ type: ['object', 'null'], allOf: [at('Owner')], ...notNull } as SchemaObject)).toBe(
          true,
        );
        expect(declaresNull({ type: ['object', 'null'], allOf: [at('Owner')], ...notNull } as SchemaObject)).toBe(true);
      });
    });

    it('the type builder, `declaresNull` and `schemaAdmitsNull` agree on a declaration written inline', () => {
      within(schemas, () => {
        const inline: SchemaObject = { type: ['array', 'null'], items: string };
        const union: SchemaObject = { anyOf: [{ type: 'array', items: string }, { type: 'null' }] };
        const rows: Array<[SchemaObject, boolean]> = [
          [{ allOf: [inline] }, true],
          [{ type: 'array', allOf: [inline] }, false],
          [{ type: ['array', 'string'], allOf: [inline] }, false],
          [{ type: ['array', 'null'], allOf: [inline] }, true],
          [{ type: 'array', nullable: true, allOf: [{ type: 'array', items: string }] }, true],
          [{ type: 'array', nullable: false, allOf: [inline] }, false],
          [{ type: 'array', allOf: [union] }, false],
          [{ allOf: [union] }, true],
          [{ type: 'array', allOf: [{ type: 'array', allOf: [inline] }] }, false],
          [{ allOf: [{ type: 'array', allOf: [inline] }] }, false],
          [{ allOf: [inline, { description: 'Text.' }], type: 'array' }, false],
          [{ allOf: [inline], ...notNull } as SchemaObject, false],
        ];
        for (const [schema, admits] of rows) {
          const label = JSON.stringify(schema);
          expect(schemaToTypeRef(schema, 'tags', 'Holder').kind === 'nullable', label).toBe(admits);
          expect(declaresNull(schema), label).toBe(admits);
          expect(schemaAdmitsNull(schema), label).toBe(admits);
        }
      });
    });

    it('a `$ref` member: the type builder and the vote agree, and `declaresNull` leaves the `$ref` to its component', () => {
      within(schemas, () => {
        const rows: Array<[SchemaObject, boolean]> = [
          [{ allOf: [at('Owner')] }, true],
          [{ type: 'object', allOf: [at('Owner')] }, false],
          [{ type: ['object', 'null'], allOf: [at('Owner')] }, true],
          [{ allOf: [at('Tags'), { type: 'array' }] }, false],
          [{ allOf: [at('Tags'), { type: ['array', 'null'] }] }, true],
          [{ allOf: [at('Owner'), at('NotNull')] }, false],
        ];
        for (const [schema, admits] of rows) {
          const label = JSON.stringify(schema);
          expect(schemaToTypeRef(schema, 'tags', 'Holder').kind === 'nullable', label).toBe(admits);
          expect(schemaAdmitsNull(schema), label).toBe(admits);
          expect(nullVote(schema), label).toBe(admits ? 'admits' : 'rejects');
        }
        // The reference carries its component's `null` (`componentTypeRef`), so `declaresNull` is asked
        // of the schema's own word alone: a nullable `type` beside the `allOf`.
        expect(declaresNull({ allOf: [at('Owner')] })).toBe(false);
        expect(declaresNull({ type: 'object', allOf: [at('Owner')] })).toBe(false);
        expect(declaresNull({ type: ['object', 'null'], allOf: [at('Owner')] })).toBe(true);
      });
    });

    it('an enum component read through a `type` beside its `allOf` admits no `null`, and keeps its members', async () => {
      const document = (openapi: Version, Kind: unknown) => ({
        openapi,
        info,
        paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
        components: { schemas: { Kind, Pet: { type: 'object', properties: { kind: ref('Kind'), inline: Kind } } } },
      });
      for (const openapi of VERSIONS) {
        const member = nullableOf(openapi, { type: 'string', enum: ['cat', 'dog', null] });
        const typed = await parse(document(openapi, { type: 'string', allOf: [member] }));
        const bare = await parse(document(openapi, { allOf: [member] }));
        expect(typeOf(fieldOf(typed, 'Pet', 'kind')?.type), openapi).toBe('Kind');
        expect(typeOf(fieldOf(typed, 'Pet', 'inline')?.type), openapi).toBe('PetInline');
        expect(typeOf(fieldOf(bare, 'Pet', 'kind')?.type), openapi).toBe('Kind | null');
        expect(typeOf(fieldOf(bare, 'Pet', 'inline')?.type), openapi).toBe('PetInline | null');
        // The enum's members are the ones it has without the `type`.
        expect(typed.enums.find((e) => e.name === 'Kind')?.values).toEqual(
          bare.enums.find((e) => e.name === 'Kind')?.values,
        );
      }
    });
  });

  describe('#785 the values a declaration pins admit no `null` beside a `type` that names none', () => {
    const schemas: Doc = {
      CatKind: { type: ['string', 'null'], enum: ['cat', null] },
      TypedCat: { type: 'string', allOf: [ref('CatKind')] },
    };
    const at = (name: string): SchemaObject => ref(name) as SchemaObject;
    const inline: SchemaObject = { type: ['string', 'null'], enum: ['cat', null] };

    it('`pinnedDeclarationAdmitsNull`: the walk counts no `null` under such an `allOf`', () => {
      within(schemas, () => {
        const admits = (declaration: SchemaObject) =>
          pinnedDeclarationAdmitsNull(declaration, schemas as Record<string, SchemaObject>);
        expect(admits(at('CatKind'))).toBe(true);
        expect(admits({ allOf: [at('CatKind')] })).toBe(true);
        expect(admits({ type: 'string', allOf: [at('CatKind')] })).toBe(false);
        expect(admits({ type: 'string', allOf: [inline] })).toBe(false);
        expect(admits({ allOf: [at('CatKind'), { type: 'string' }] })).toBe(false);
        expect(admits({ allOf: [{ type: 'string', allOf: [at('CatKind')] }] })).toBe(false);
        expect(admits(at('TypedCat'))).toBe(false);
        // A `type` that names `null` is the schema's own word, and a nullable wrapper around the `allOf` too.
        expect(admits({ type: ['string', 'null'], allOf: [at('CatKind')] })).toBe(true);
        expect(admits({ oneOf: [{ type: 'string', allOf: [at('CatKind')] }, { type: 'null' }] })).toBe(true);
      });
    });

    it('the discriminator a request body folds to admits `null` exactly when a variant’s declaration does', async () => {
      const variant = (kind: unknown, extra: string) => ({
        type: 'object',
        required: ['kind'],
        properties: { kind, [extra]: string },
      });
      const folded = async (kind: unknown): Promise<string> => {
        const spec = await parse({
          openapi: '3.1.0',
          info,
          paths: {
            '/pets': {
              post: {
                operationId: 'createPet',
                requestBody: json({
                  oneOf: [variant(kind, 'meow'), variant({ const: 'dog' }, 'bark')],
                  discriminator: { propertyName: 'kind' },
                }),
                responses: { '204': { description: 'OK' } },
              },
            },
          },
          components: { schemas },
        });
        return typeOf(fieldOf(spec, 'CreatePetRequest', 'kind')?.type);
      };
      expect(await folded(ref('CatKind'))).toBe('CreatePetRequestKind | null');
      expect(await folded({ allOf: [ref('CatKind')] })).toBe('CreatePetRequestKind | null');
      expect(await folded({ type: 'string', allOf: [ref('CatKind')] })).toBe('CreatePetRequestKind');
      expect(await folded({ allOf: [ref('CatKind'), { type: 'string' }] })).toBe('CreatePetRequestKind');
      expect(await folded(ref('TypedCat'))).toBe('CreatePetRequestKind');
      expect(await folded({ type: ['string', 'null'], allOf: [ref('CatKind')] })).toBe('CreatePetRequestKind | null');
    });

    it('a variant’s declaration is the narrower one beside an own declaration that admits no `null`', async () => {
      // The values the variant's `kind` pins are compared with the string the schema declares beside the union
      // (`referencedPinnedValues`): with a `null` among them the variant's declaration is no narrower.
      const variant = (kind: unknown, extra: string) => ({
        type: 'object',
        required: ['kind'],
        properties: { kind, [extra]: string },
      });
      const shape = async (kind: unknown): Promise<string> => {
        const owner = {
          properties: { kind: string },
          oneOf: [variant(kind, 'meow'), variant({ const: 'dog' }, 'bark')],
        };
        const spec = await parse({
          openapi: '3.1.0',
          info,
          paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
          components: { schemas: { ...schemas, Pet: { type: 'object', properties: { owner } } } },
        });
        return typeOf(fieldOf(spec, 'PetOwner', 'kind')?.type);
      };
      expect(await shape(ref('CatKind'))).toBe('string');
      expect(await shape({ allOf: [ref('CatKind'), notNull] })).toBe('CatKind');
      expect(await shape({ type: 'string', allOf: [ref('CatKind')] })).toBe('CatKind');
      expect(await shape({ allOf: [ref('CatKind'), { type: 'string' }] })).toBe('CatKind');
    });
  });

  describe('#785 a pair of declarations: a `$ref` to a nullable object component beside a declaration that rejects `null`', () => {
    /** The declarations that admit `null` through the `$ref`, and the ones that name the same component and reject it. */
    const admitting: Array<[string, Doc]> = [
      ['`{ $ref: Owner }`', ref('Owner')],
      ['an `allOf` of the `$ref`', { allOf: [ref('Owner')] }],
      ['the `allOf` beside a `description` member', { allOf: [ref('Owner'), { description: 'Text.' }] }],
      ['the `allOf` with a `description` beside it', { description: 'Text.', allOf: [ref('Owner')] }],
      ['a nullable `type` beside the `allOf`', { type: ['object', 'null'], allOf: [ref('Owner')] }],
      ['a nullable union of the `$ref`', { anyOf: [ref('Owner'), { type: 'null' }] }],
    ];
    const rejecting: Array<[string, Doc]> = [
      ['`type: object` beside the `allOf`', { type: 'object', allOf: [ref('Owner')] }],
      ['the same beside a `description` member', { type: 'object', allOf: [ref('Owner'), { description: 'Text.' }] }],
      ['a `not` member', { allOf: [ref('Owner'), notNull] }],
    ];

    it('is the declaration that rejects it, whichever member comes first', async () => {
      // The pair was the first declaration as written where the second added nothing to it, so a `$ref`
      // declared first kept its `null`: the first was asked through `declaresNull`, which follows no `$ref`.
      for (const [rejectingName, second] of rejecting) {
        for (const [admittingName, first] of admitting) {
          const label = `${admittingName}, then ${rejectingName}`;
          const [forward, backward] = [holder('3.1.0', first, second), holder('3.1.0', second, first)];
          expect(tagsOf(await parse(forward), 'Holder'), label).toBe('Owner');
          expect(tagsOf(await parse(backward), 'Holder'), label).toBe('Owner');
          expect(contractChanges(await parse(forward), await parse(backward)), label).toEqual([]);
        }
      }
      await expectNoDiff(
        holder('3.1.0', ref('Owner'), rejecting[0]![1]),
        holder('3.1.0', rejecting[0]![1], ref('Owner')),
      );
      await expectNoDiff(
        holder('3.0.3', ref('Owner'), rejecting[0]![1]),
        holder('3.0.3', rejecting[0]![1], ref('Owner')),
      );
    });

    it('stays nullable where both declarations admit `null`, and the field stays its base’s where nothing is added', async () => {
      for (const [name, first] of admitting) {
        const spec = await parse(holder('3.1.0', ref('Owner'), first));
        expect(tagsOf(spec, 'Holder'), name).toBe('Owner | null');
      }
      // `Pet.tags` redeclared by `PetOutput` as it is: the field is `Pet`'s still.
      const same = await parse(pets('3.1.0', ref('Owner'), ref('Owner')));
      expect(fieldOf(same, 'PetOutput', 'tags')).toMatchObject({
        type: { kind: 'nullable', inner: { kind: 'model', name: 'Owner' } },
        inheritedFrom: { kind: 'model', name: 'Pet' },
      });
    });

    it('is no longer the base’s field where the redeclaration takes the `null` away, as for an array', async () => {
      // `Pet.tags` is `Owner | null` and `PetOutput.tags` is `Owner`: the type is not the base's, so the
      // field is `PetOutput`'s own, as a nullable array redeclared without its `null` already was.
      const object = await parse(pets('3.1.0', ref('Owner'), { type: 'object', allOf: [ref('Owner')] }));
      const array = await parse(pets('3.1.0', ref('Tags'), { type: 'array', allOf: [ref('Tags')] }));
      for (const [spec, type] of [
        [object, 'Owner'],
        [array, 'Tag[]'],
      ] as const) {
        expect(tagsOf(spec, 'Pet')).toBe(`${type} | null`);
        expect(tagsOf(spec)).toBe(type);
        expect(fieldOf(spec, 'PetOutput', 'tags')?.inheritedFrom).toBeUndefined();
        expect(modelOf(spec, 'PetOutput')?.bases).toEqual([{ kind: 'model', name: 'Pet' }]);
      }
    });

    it('a `not` written beside the `allOf` of the second declaration is not read by the pair, as before', async () => {
      // A wrapper that writes a `not` is no bare `allOf`, so the pair keeps its first declaration as
      // written, in either order. Not this issue's: the same on the base.
      const vetoed = { allOf: [ref('Owner')], ...notNull };
      expect(tagsOf(await parse(holder('3.1.0', ref('Owner'), vetoed)), 'Holder')).toBe('Owner | null');
      expect(tagsOf(await parse(holder('3.1.0', vetoed, ref('Owner'))), 'Holder')).toBe('Owner');
    });
  });

  describe('#785 every document that parsed before parses still', () => {
    const items = ref('Tag');
    const nullableArray = { type: ['array', 'null'], items };
    /** Values a document may write where a `type`, a member or a component goes. */
    const VALUES: Array<[string, unknown]> = [
      ['true', true],
      ['false', false],
      ['null', null],
      ['a number', 5],
      ['an unknown name', 'arrray'],
      ['an empty list', []],
      ['a list of a number', [5]],
      ['a list of `null`', [null]],
      ['{}', {}],
    ];
    /** Where the change reads a value it did not read before: `[place, the declaration around the value]`. */
    const PLACES: Record<string, (value: unknown) => Doc> = {
      'the `type` beside the `allOf`': (value) => ({ type: value, allOf: [nullableArray] }),
      'the `type` beside a `$ref` member': (value) => ({ type: value, allOf: [ref('Tags')] }),
      'the `type` of another member': (value) => ({ allOf: [ref('Tags'), { type: value }] }),
      'the `type` of a wrapper around the `$ref`': (value) => ({
        allOf: [{ type: value, allOf: [ref('Tags')] }, { description: 'Text.' }],
      }),
      'the `nullable` beside the `type`': (value) => ({ type: 'array', nullable: value, allOf: [nullableArray] }),
      'the `allOf` beside the `type`': (value) => ({ type: 'array', allOf: value }),
      'a member beside the nullable one': (value) => ({ type: 'array', allOf: [nullableArray, value] }),
      'the one member': (value) => ({ type: 'array', allOf: [value] }),
      'the `allOf` of a wrapper around the `$ref`': (value) => ({
        allOf: [{ type: 'object', allOf: value }, ref('Tags')],
      }),
      'the `type` of the second declaration of a pair': (value) => ({ type: value, allOf: [ref('Owner')] }),
    };

    it('with any value where the change reads one', async () => {
      const lines: string[] = [];
      for (const [place, around] of Object.entries(PLACES)) {
        const read = new Map<string, string[]>();
        for (const [label, value] of VALUES) {
          const declared = around(value);
          const document =
            place === 'the `type` of the second declaration of a pair'
              ? pets('3.1.0', ref('Owner'), declared)
              : pets('3.1.0', declared);
          let outcome: string;
          try {
            outcome = tagsOf(await parse(document));
          } catch {
            // A document that failed before too: the base and the branch are compared row by row.
            outcome = 'fails';
          }
          read.set(outcome, [...(read.get(outcome) ?? []), label]);
        }
        lines.push(
          `${place}:\n${[...read].map(([outcome, labels]) => `    ${outcome}: ${labels.join(', ')}`).join('\n')}`,
        );
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "the \`type\` beside the \`allOf\`:
          Tag[]: true, false, null, a number, an unknown name, a list of a number, a list of \`null\`, {}
          unknown | null: an empty list
      the \`type\` beside a \`$ref\` member:
          Tag[]: true, false, null, a number, an unknown name, a list of a number, a list of \`null\`, {}
          unknown | null: an empty list
      the \`type\` of another member:
          Tag[]: true, false, null, a number, an unknown name, an empty list, a list of a number, a list of \`null\`, {}
      the \`type\` of a wrapper around the \`$ref\`:
          Tag[]: true, false, null, a number, an unknown name, a list of a number, a list of \`null\`, {}
          unknown | null: an empty list
      the \`nullable\` beside the \`type\`:
          Tag[] | null: true, a number, an unknown name, an empty list, a list of a number, a list of \`null\`, {}
          Tag[]: false, null
      the \`allOf\` beside the \`type\`:
          fails: true, false, null, a number, an unknown name, a list of \`null\`, {}
          unknown[]: an empty list, a list of a number
      a member beside the nullable one:
          Tag[]: true, false, a number, an unknown name, an empty list, a list of a number, a list of \`null\`, {}
          fails: null
      the one member:
          unknown[]: true, false, a number, an unknown name, an empty list, a list of a number, a list of \`null\`, {}
          fails: null
      the \`allOf\` of a wrapper around the \`$ref\`:
          fails: true, false, null, a number, an unknown name, a list of \`null\`, {}
          PetOutputTags: an empty list, a list of a number
      the \`type\` of the second declaration of a pair:
          Owner | null: true, false, null, a number, an unknown name, an empty list, a list of a number, a list of \`null\`, {}"
    `);
    });

    it('a component that composes itself beside a `type`, outright and through another', async () => {
      const spec = await parse({
        openapi: '3.1.0',
        info,
        paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
        components: {
          schemas: {
            Loop: { type: 'object', allOf: [ref('Loop')] },
            Mutual: { type: 'object', allOf: [ref('Other')] },
            Other: { allOf: [ref('Mutual')] },
            Pet: {
              type: 'object',
              properties: {
                loop: { type: 'object', allOf: [ref('Loop')] },
                mutual: { type: 'object', allOf: [ref('Mutual')] },
                beside: { allOf: [ref('Loop'), { type: 'object', allOf: [ref('Loop')] }] },
              },
            },
          },
        },
      });
      expect(Object.fromEntries(modelOf(spec, 'Pet')!.fields.map((f) => [f.name, typeOf(f.type)])))
        .toMatchInlineSnapshot(`
      {
        "beside": "PetBeside",
        "loop": "Loop",
        "mutual": "Mutual",
      }
    `);
    });

    it('a wrapper the readers splice open around a `$ref` that reaches the wrapper’s own component again', async () => {
      // The walk that finds the wrapper around the `$ref` follows no `$ref`, so a component that composes
      // itself, outright or through another, ends it. The three rows of such components parsed before
      // and have the type they had: such a component admits no `null` through the loop.
      const beside = { type: ['object', 'null'] };
      const wrapped = (name: string) => ({ allOf: [{ type: 'object', allOf: [ref(name)] }, beside] });
      const spec = await parse({
        openapi: '3.1.0',
        info,
        paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
        components: {
          schemas: {
            Owner: { type: ['object', 'null'], properties: { name: string } },
            Loop: { type: 'object', allOf: [ref('Loop')] },
            Chain: { type: 'object', allOf: [ref('Chain'), ref('Owner')] },
            First: { allOf: [ref('Second')] },
            Second: { type: 'object', allOf: [ref('First')] },
            Pet: {
              type: 'object',
              properties: {
                loop: wrapped('Loop'),
                chain: wrapped('Chain'),
                mutual: wrapped('First'),
                // The control: the same wrapper around a nullable component that reaches nothing again.
                owner: wrapped('Owner'),
                bare: { allOf: [ref('Owner'), beside] },
              },
            },
          },
        },
      });
      expect(Object.fromEntries(modelOf(spec, 'Pet')!.fields.map((f) => [f.name, typeOf(f.type)])))
        .toMatchInlineSnapshot(`
      {
        "bare": "Owner | null",
        "chain": "Chain",
        "loop": "Loop",
        "mutual": "First",
        "owner": "Owner",
      }
    `);
    });
  });
}

/**
 * The second part of the tests of #785: the keywords beside a `$ref`, from the
 * reviews of #798 and their follow-up.
 * `type-beside-allof-nullable-member.beside-ref.test.ts` runs it.
 */
export function besideRefSuite(): void {
  describe('#785 review: in an OAS 3.1 document the keywords beside a `$ref` reject `null` as beside `allOf: [{ $ref }]`', () => {
    /** MichaelDeBoey's document (#798 review): `Pet.owner` and `Pet.tags` over two components that admit `null`. */
    const reviewed = (openapi: Version, owner: unknown, tags: unknown, more: Doc = {}) => ({
      openapi,
      info,
      paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
      components: {
        schemas: {
          NullableOwner: nullableOf(openapi, { type: 'object', properties: { name: string } }),
          NullableTags: nullableOf(openapi, { type: 'array', items: string }),
          ...more,
          Pet: { type: 'object', properties: { owner, tags } },
        },
      },
    });
    const besideAllOf = (openapi: Version) =>
      reviewed(
        openapi,
        { type: 'object', allOf: [ref('NullableOwner')] },
        { type: 'array', allOf: [ref('NullableTags')] },
      );
    const besideRef = (openapi: Version) =>
      reviewed(openapi, { ...ref('NullableOwner'), type: 'object' }, { ...ref('NullableTags'), type: 'array' });
    const plainRef = (openapi: Version) => reviewed(openapi, ref('NullableOwner'), ref('NullableTags'));
    const pet = (spec: ApiSpec): string =>
      ['owner', 'tags'].map((name) => `${name}: ${typeOf(fieldOf(spec, 'Pet', name)?.type)}`).join(', ');

    it('the review’s rows: one type for the two spellings on 3.1.0, and `oagen diff` between them exits 0', async () => {
      expect(pet(await parse(besideAllOf('3.1.0')))).toBe('owner: NullableOwner, tags: string[]');
      expect(pet(await parse(besideRef('3.1.0')))).toBe('owner: NullableOwner, tags: string[]');
      expect(pet(await parse(plainRef('3.1.0')))).toBe('owner: NullableOwner | null, tags: string[] | null');
      await expectNoDiff(besideAllOf('3.1.0'), besideRef('3.1.0'));
      expect(await parse(besideRef('3.1.0'))).toEqual(await parse(besideAllOf('3.1.0')));
    });

    it('on 3.0.3 nothing beside a Reference Object is read: the `$ref` keeps the `null` of its component, as before', async () => {
      expect(pet(await parse(besideAllOf('3.0.3')))).toBe('owner: NullableOwner, tags: string[]');
      expect(pet(await parse(besideRef('3.0.3')))).toBe('owner: NullableOwner | null, tags: string[] | null');
      // The `type` beside the `$ref` changes nothing there: the document is the one with the plain `$ref`.
      await expectNoDiff(besideRef('3.0.3'), plainRef('3.0.3'));
      expect(await parse(besideRef('3.0.3'))).toEqual(await parse(plainRef('3.0.3')));
    });

    it('the review’s component alias: `Typed: { $ref: PetOwner, type: object }` read by `{ $ref: Typed }`', async () => {
      const aliased = (openapi: Version, Typed: unknown) =>
        reviewed(openapi, ref('Typed'), ref('NullableTags'), { Typed });
      const owner = async (document: unknown) => typeOf(fieldOf(await parse(document), 'Pet', 'owner')?.type);
      const [sibling, composed] = [
        { ...ref('NullableOwner'), type: 'object' },
        { type: 'object', allOf: [ref('NullableOwner')] },
      ];
      expect(await owner(aliased('3.1.0', sibling))).toBe('Typed');
      expect(await owner(aliased('3.1.0', composed))).toBe('Typed');
      await expectNoDiff(aliased('3.1.0', sibling), aliased('3.1.0', composed));
      // An alias of the alias reads the same word; a plain alias keeps the `null`.
      const chain = reviewed('3.1.0', ref('Alias'), ref('NullableTags'), { Typed: sibling, Alias: ref('Typed') });
      expect(await owner(chain)).toBe('Alias');
      expect(await owner(aliased('3.1.0', ref('NullableOwner')))).toBe('Typed | null');
      expect(await owner(aliased('3.0.3', sibling))).toBe('Typed | null');
      expect(await owner(aliased('3.0.3', composed))).toBe('Typed');
    });

    /** A document with `Holder.value`, more components and more paths, to read a declaration at each site. */
    const site = (openapi: Version, value: unknown, schemas: Doc = {}, paths: Doc = {}) => ({
      openapi,
      info,
      paths: { '/holders': { get: { operationId: 'getHolder', responses: ok(ref('Holder')) } }, ...paths },
      components: {
        schemas: { ...components(openapi), ...schemas, Holder: { type: 'object', properties: { value } } },
      },
    });
    const valueOf = (spec: ApiSpec): string => typeOf(fieldOf(spec, 'Holder', 'value')?.type);
    const things = (operation: Doc) => ({ '/things': { get: { operationId: 'listThings', ...operation } } });
    const SITES: Record<string, (openapi: Version, declared: Doc) => Promise<string>> = {
      'a field': async (openapi, declared) => valueOf(await parse(site(openapi, declared))),
      'a component': async (openapi, declared) =>
        valueOf(await parse(site(openapi, ref('Declared'), { Declared: declared }))),
      'array items': async (openapi, declared) =>
        valueOf(await parse(site(openapi, { type: 'array', items: declared }))),
      'map values': async (openapi, declared) =>
        valueOf(await parse(site(openapi, { type: 'object', additionalProperties: declared }))),
      'a union variant': async (openapi, declared) =>
        valueOf(await parse(site(openapi, { oneOf: [declared, { type: 'boolean' }] }))),
      'a request body': async (openapi, declared) => {
        const paths = {
          '/things': {
            post: {
              operationId: 'createThing',
              requestBody: json(declared),
              responses: { '204': { description: 'OK' } },
            },
          },
        };
        return typeOf(operationOf(await parse(site(openapi, string, {}, paths)), 'createThing')?.requestBody);
      },
      'a response body': async (openapi, declared) =>
        typeOf(
          operationOf(await parse(site(openapi, string, {}, things({ responses: ok(declared) }))), 'listThings')
            ?.response,
        ),
      'a query parameter': async (openapi, declared) => {
        const parameters = [{ name: 'filter', in: 'query', schema: declared }];
        const spec = await parse(site(openapi, string, {}, things({ parameters, responses: ok(string) })));
        return typeOf(operationOf(spec, 'listThings')?.queryParams[0]?.type);
      },
      'a response header': async (openapi, declared) => {
        const responses = {
          '200': { description: 'OK', headers: { 'X-Value': { schema: declared } }, ...json(string) },
        };
        const spec = await parse(site(openapi, string, {}, things({ responses })));
        return typeOf(operationOf(spec, 'listThings')?.responseHeaders?.[0]?.type);
      },
    };
    /** The keywords written with the reference, as the schema's own keywords. */
    const KEYWORDS: Record<string, (openapi: Version, kind: Kind) => Doc | undefined> = {
      'a `type`': (_openapi, kind) => ({ type: kind.type }),
      'a `type` and a `description`': (_openapi, kind) => ({ type: kind.type, description: 'Text.' }),
      'a type list without `null`': (openapi, kind) =>
        openapi === '3.1.0' ? { type: [kind.type, kind.other] } : undefined,
      'a `type`, `nullable: false`': (_openapi, kind) => ({ type: kind.type, nullable: false }),
      // The keywords that reject nothing: the reference keeps the `null` of its component in both spellings.
      'a type list with `null`': (openapi, kind) => (openapi === '3.1.0' ? { type: [kind.type, 'null'] } : undefined),
      'a `type`, `nullable: true`': (_openapi, kind) => ({ type: kind.type, nullable: true }),
      'a `description`': () => ({ description: 'Text.' }),
      nothing: () => ({}),
    };
    const REFERENCES: Record<string, (kind: Kind) => Doc> = {
      'a nullable component': (kind) => ref(kind.component),
      'an alias of it': (kind) => ref(`${kind.component}Alias`),
      'an `allOf` alias of it': (kind) => ref(`${kind.component}Wrapped`),
    };

    describe.each(KINDS.map((kind) => kind.name))('the twin oracle, %s', (name) => {
      const kind = kindOf(name);

      it('3.1.0: the twin is typed as the `allOf` spelling at every site, and the two documents do not differ', async () => {
        for (const [referenceName, reference] of Object.entries(REFERENCES)) {
          for (const [keywords, own] of Object.entries(KEYWORDS)) {
            const beside = own('3.1.0', kind);
            if (beside === undefined) continue;
            const [composed, twin] = [
              { ...beside, allOf: [reference(kind)] },
              { ...reference(kind), ...beside },
            ];
            const label = `${referenceName}, ${keywords}`;
            for (const [siteName, read] of Object.entries(SITES)) {
              expect(await read('3.1.0', twin), `${label}, ${siteName}`).toBe(await read('3.1.0', composed));
            }
            const [a, b] = [await parse(pets('3.1.0', composed)), await parse(pets('3.1.0', twin))];
            expect(diffSpecs(a, b).changes, label).toEqual([]);
            expect(diffSpecs(b, a).changes, label).toEqual([]);
          }
        }
      });

      it('3.1.0: the four cells of the twin are the four cells of the `allOf` spelling', async () => {
        for (const [referenceName, reference] of Object.entries(REFERENCES)) {
          const r = reference(kind);
          const cells = async (declared: Doc) => [
            tagsOf(await parse(pets('3.1.0', declared))),
            tagsOf(await parse(pets('3.1.0', declared, declared))),
            tagsOf(await parse(pets('3.1.0', declared, r))),
            tagsOf(await parse(pets('3.1.0', r, declared))),
          ];
          const twin = await cells({ ...r, type: kind.type });
          expect(twin, referenceName).toEqual(await cells({ type: kind.type, allOf: [r] }));
          expect(twin[0], referenceName).not.toContain('null');
        }
      });

      it('3.0.3: the twin is the plain `$ref` at every site, whatever is written beside it', async () => {
        for (const [referenceName, reference] of Object.entries(REFERENCES)) {
          for (const [keywords, own] of Object.entries(KEYWORDS)) {
            const beside = own('3.0.3', kind);
            if (beside === undefined) continue;
            const twin = { ...reference(kind), ...beside };
            for (const [siteName, read] of Object.entries(SITES)) {
              expect(await read('3.0.3', twin), `${referenceName}, ${keywords}, ${siteName}`).toBe(
                await read('3.0.3', reference(kind)),
              );
            }
          }
        }
      });
    });

    it('a pointer `$ref` with a `type` beside it is settled without the `null` on 3.1.0', async () => {
      const pointer = { $ref: '#/components/schemas/Source/properties/name' };
      const document = (openapi: Version, value: unknown) =>
        site(openapi, value, {
          Source: { type: 'object', properties: { name: nullableOf(openapi, { type: 'string' }) } },
        });
      const read = async (openapi: Version, value: unknown) => valueOf(await parse(document(openapi, value)));
      expect(await read('3.1.0', pointer)).toBe('string | null');
      expect(await read('3.1.0', { ...pointer, type: 'string' })).toBe('string');
      expect(await read('3.1.0', { type: 'string', allOf: [pointer] })).toBe('string');
      expect(await read('3.0.3', { ...pointer, type: 'string' })).toBe('string | null');
    });

    it('the members of an `allOf` beside the `$ref` are read as the other members of the `allOf` spelling', async () => {
      // `{ $ref: Tags, allOf: [{ type: 'array' }] }` and `{ allOf: [{ $ref: Tags }, { type: 'array' }] }` agreed
      // before this issue (both nullable), and the second lost its `null` with the `type` written as a member.
      const lines: string[] = [];
      for (const [label, twin, composed] of [
        [
          'a member `{ type: array }`',
          { ...ref('Tags'), allOf: [{ type: 'array' }] },
          { allOf: [ref('Tags'), { type: 'array' }] },
        ],
        [
          'that member in a wrapper',
          { ...ref('Tags'), allOf: [{ allOf: [{ type: 'array' }] }] },
          { allOf: [ref('Tags'), { allOf: [{ type: 'array' }] }] },
        ],
        ['a `not` member', { ...ref('Tags'), allOf: [notNull] }, { allOf: [ref('Tags'), notNull] }],
        [
          'a `description` member',
          { ...ref('Tags'), allOf: [{ description: 'Text.' }] },
          { allOf: [ref('Tags'), { description: 'Text.' }] },
        ],
        [
          'a member that names `null`',
          { ...ref('Tags'), allOf: [{ type: ['array', 'null'] }] },
          { allOf: [ref('Tags'), { type: ['array', 'null'] }] },
        ],
      ] as const) {
        const [b, a] = [tagsOf(await parse(pets('3.1.0', twin))), tagsOf(await parse(pets('3.1.0', composed)))];
        expect(b, label).toBe(a);
        lines.push(`${label}: ${b}; on 3.0.3 ${tagsOf(await parse(pets('3.0.3', twin)))}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a member \`{ type: array }\`: Tag[]; on 3.0.3 Tag[] | null
      that member in a wrapper: Tag[]; on 3.0.3 Tag[] | null
      a \`not\` member: Tag[]; on 3.0.3 Tag[] | null
      a \`description\` member: Tag[] | null; on 3.0.3 Tag[] | null
      a member that names \`null\`: Tag[] | null; on 3.0.3 Tag[] | null"
    `);
    });

    it('asks the keywords beside each `$ref` that the walk over the members follows (Greptile, #798)', async () => {
      // Greptile on 70dfc214: `{ $ref: NonNullTags }` over `NonNullTags: { $ref: Tags, type: 'array' }` rejected
      // `null`, and `{ $ref: Tags, allOf: [{ $ref: NonNullTags }] }` kept it. The walk over the members followed
      // each `$ref` and read nothing beside it.
      const written = {
        sibling: { ...ref('Tags'), type: 'array' },
        composed: { type: 'array', allOf: [ref('Tags')] },
      };
      const read = async (openapi: Version, value: unknown, NonNullTags: unknown) =>
        valueOf(
          await parse(
            site(openapi, value, { NonNullTags, Mid: ref('NonNullTags'), Wrapped: { allOf: [ref('NonNullTags')] } }),
          ),
        );
      const lines: string[] = [];
      for (const [label, value] of [
        ['a `$ref` to the component', ref('NonNullTags')],
        ['the review’s row, a member beside a `$ref`', { ...ref('Tags'), allOf: [ref('NonNullTags')] }],
        ['through an alias of the component', { ...ref('Tags'), allOf: [ref('Mid')] }],
        ['through an `allOf` alias of the component', { ...ref('Tags'), allOf: [ref('Wrapped')] }],
        ['in a wrapper beside the `$ref`', { ...ref('Tags'), allOf: [{ allOf: [ref('NonNullTags')] }] }],
        ['a member of an `allOf` read as its one member', { allOf: [ref('NonNullTags'), { description: 'Text.' }] }],
        ['under a nullable `type`', { type: ['array', 'null'], allOf: [ref('NonNullTags')] }],
      ] as const) {
        const [b, a] = [await read('3.1.0', value, written.sibling), await read('3.1.0', value, written.composed)];
        expect(b, label).toBe(a);
        lines.push(`${label}: ${b}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a \`$ref\` to the component: Tag[]
      the review’s row, a member beside a \`$ref\`: Tag[]
      through an alias of the component: Tag[]
      through an \`allOf\` alias of the component: Tag[]
      in a wrapper beside the \`$ref\`: Tag[]
      a member of an \`allOf\` read as its one member: Tag[]
      under a nullable \`type\`: Tag[] | null"
    `);
      // On 3.0.3 the component is the plain `$ref`, whatever is written beside it.
      expect(await read('3.0.3', { ...ref('Tags'), allOf: [ref('NonNullTags')] }, written.sibling)).toBe(
        'Tag[] | null',
      );
      expect(await read('3.0.3', ref('NonNullTags'), written.sibling)).toBe('Tag[] | null');
    });

    it('asks a `$ref` member that only annotates for the keywords beside it, as the vote does', async () => {
      // The readers read a `$ref` to a schema that only annotates as the keywords in its place (#731), without
      // the `type` beside the `$ref`. So `{ allOf: [{ $ref: Tags }, { $ref: Described, type: 'array' }] }` kept
      // the `null` that the vote rejects, and that the `allOf` spelling of the member takes away.
      const lines: string[] = [];
      for (const [label, twin, composed] of [
        [
          'a `type` beside the `$ref` of the member',
          { allOf: [ref('Tags'), { ...ref('Described'), type: 'array' }] },
          { allOf: [ref('Tags'), { type: 'array', allOf: [ref('Described')] }] },
        ],
        [
          'that member in a wrapper',
          { allOf: [ref('Tags'), { allOf: [{ ...ref('Described'), type: 'array' }] }] },
          { allOf: [ref('Tags'), { allOf: [{ type: 'array', allOf: [ref('Described')] }] }] },
        ],
        [
          'that member beside a `$ref`',
          { ...ref('Tags'), allOf: [{ ...ref('Described'), type: 'array' }] },
          { ...ref('Tags'), allOf: [{ type: 'array', allOf: [ref('Described')] }] },
        ],
        [
          'a member of an `allOf` beside the `$ref` of the member',
          { allOf: [ref('Tags'), { ...ref('Described'), allOf: [{ type: 'array' }] }] },
          { allOf: [ref('Tags'), { allOf: [ref('Described'), { type: 'array' }] }] },
        ],
        [
          'a `not` member there',
          { allOf: [ref('Tags'), { ...ref('Described'), allOf: [notNull] }] },
          { allOf: [ref('Tags'), { allOf: [ref('Described'), notNull] }] },
        ],
        [
          'a type list that names `null` beside the `$ref` of the member',
          { allOf: [ref('Tags'), { ...ref('Described'), type: ['array', 'null'] }] },
          { allOf: [ref('Tags'), { type: ['array', 'null'], allOf: [ref('Described')] }] },
        ],
        [
          'a `description` beside the `$ref` of the member',
          { allOf: [ref('Tags'), { ...ref('Described'), description: 'Text.' }] },
          { allOf: [ref('Tags'), { description: 'Text.', allOf: [ref('Described')] }] },
        ],
      ] as const) {
        const [b, a] = [tagsOf(await parse(pets('3.1.0', twin))), tagsOf(await parse(pets('3.1.0', composed)))];
        expect(b, label).toBe(a);
        // Declared by two members, the pair is settled by the vote: the same type as the declaration alone.
        expect(tagsOf(await parse(pets('3.1.0', twin, twin))), `${label}, twice`).toBe(b);
        lines.push(`${label}: ${b}; on 3.0.3 ${tagsOf(await parse(pets('3.0.3', twin)))}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a \`type\` beside the \`$ref\` of the member: Tag[]; on 3.0.3 Tag[] | null
      that member in a wrapper: Tag[]; on 3.0.3 Tag[] | null
      that member beside a \`$ref\`: Tag[]; on 3.0.3 Tag[] | null
      a member of an \`allOf\` beside the \`$ref\` of the member: Tag[]; on 3.0.3 Tag[] | null
      a \`not\` member there: Tag[]; on 3.0.3 Tag[] | null
      a type list that names \`null\` beside the \`$ref\` of the member: Tag[] | null; on 3.0.3 Tag[] | null
      a \`description\` beside the \`$ref\` of the member: Tag[] | null; on 3.0.3 Tag[] | null"
    `);
      // A component written that way, named by a member. On OAS 3.0.3 the walk follows the `$ref` to it, and
      // the component is the plain `$ref`: the `null` stays.
      const named = (openapi: Version, Typed: unknown = { ...ref('Described'), type: 'array' }) =>
        site(openapi, { allOf: [ref('Tags'), ref('Typed')] }, { Typed });
      expect(valueOf(await parse(named('3.0.3')))).toBe('Tag[] | null');
      // On OAS 3.1 the component is the schema its `allOf` spelling is (workos/oagen#790: a component written
      // `{ $ref: Described, type: 'array' }` is `{ type: 'array', allOf: [{ $ref: Described }] }`), and that
      // schema says what an instance is. The `null` is still rejected. Two `$ref` members to array components
      // bring no property to a merge, so the `allOf` is the first `$ref` with the second component read in
      // its place (workos/oagen#864). It is `Tag[]`, as the member written inline, above, is. (Before #864
      // each row below was the model `HolderValue {  }` of a merge of two `$ref`s. Before #790 the first row
      // was `Tag[]` too: the component said nothing of what an instance is.)
      const description = (spec: ApiSpec) => fieldOf(spec, 'Holder', 'value')?.description;
      /** The IR with no text on `Holder.value`. */
      const withoutText = (spec: ApiSpec): ApiSpec => ({
        ...spec,
        models: spec.models.map((model) =>
          model.name === 'Holder'
            ? { ...model, fields: model.fields.map((field) => ({ ...field, description: undefined })) }
            : model,
        ),
      });
      const sibling = await parse(named('3.1.0'));
      expect(valueOf(sibling)).toBe('Tag[]');
      expect(description(sibling)).toBeUndefined();
      expect(sibling.models.map(({ name }) => name)).not.toContain('HolderValue');
      // The `$ref` spelling and the `allOf` spelling of the component are one IR, text included.
      expect(await parse(named('3.1.0', { type: 'array', allOf: [ref('Described')] }))).toEqual(sibling);
      // A component that writes its text itself: the same type and the same models. Its text documents the
      // field, as the text of the same member written inline does. Follow-up, pinned as it is: the text
      // under the `allOf` of a typed member beside a `$ref` is not read (the two rows above have none).
      const plain = await parse(named('3.1.0', { type: 'array', description: 'Any.' }));
      expect(valueOf(plain)).toBe('Tag[]');
      expect(description(plain)).toBe('Any.');
      expect(withoutText(plain)).toEqual(withoutText(sibling));
      const inline = (member: Doc) => parse(site('3.1.0', { allOf: [ref('Tags'), member] }, { Typed: member }));
      expect(plain).toEqual(await inline({ type: 'array', description: 'Any.' }));
      expect(await parse(named('3.1.0', { type: 'array', allOf: [ref('Described')] }))).toEqual(
        await inline({ type: 'array', allOf: [ref('Described')] }),
      );
      expect(valueOf(await parse(named('3.1.0', { type: 'array' })))).toBe('Tag[]');
      for (const twin of [{ type: 'array', allOf: [ref('Described')] }, { type: 'array' }]) {
        // On OAS 3.0.3 the two twins are the array too: only the `$ref` spelling parts there, where the
        // keywords beside a Reference Object are ignored.
        expect(valueOf(await parse(named('3.0.3', twin))), JSON.stringify(twin)).toBe('Tag[]');
      }
      // Left as is: a `not` written directly beside a `$ref` is not read, on a member either (#716).
      const besideMember = { allOf: [ref('Tags'), { ...ref('Described'), not: { type: 'null' } }] };
      expect(tagsOf(await parse(pets('3.1.0', besideMember)))).toBe('Tag[] | null');
    });

    it('ends on components that name each other through the members beside their `$ref`', async () => {
      const rings = {
        RingA: { ...ref('Tags'), allOf: [ref('RingB')] },
        RingB: { ...ref('Tags'), allOf: [ref('RingA')] },
        RingC: { ...ref('Tags'), allOf: [ref('RingD')] },
        RingD: { ...ref('Tags'), type: 'array', allOf: [ref('RingC')] },
      };
      const read = async (openapi: Version, value: unknown) => valueOf(await parse(site(openapi, value, rings)));
      expect(await read('3.1.0', ref('RingA'))).toBe('Tag[] | null');
      expect(await read('3.1.0', ref('RingC'))).toBe('Tag[]');
      expect(await read('3.1.0', { ...ref('Tags'), allOf: [ref('RingC')] })).toBe('Tag[]');
      expect(await read('3.1.0', { ...ref('Tags'), allOf: [ref('RingA')] })).toBe('Tag[] | null');
      expect(await read('3.0.3', ref('RingC'))).toBe('Tag[] | null');
      expect(await read('3.0.3', { ...ref('Tags'), allOf: [ref('RingC')] })).toBe('Tag[] | null');
    });

    it('the vote, a pair and the pinned values read the same word', () => {
      // Outside a parse the keywords beside a `$ref` are read as in an OAS 3.1 document.
      const schemas: Doc = {
        Owner: { type: ['object', 'null'], properties: { name: string } },
        Plain: { type: 'object', properties: { id: string } },
        CatKind: { type: ['string', 'null'], enum: ['cat', null] },
      };
      const at = (name: string, beside: Doc = {}): SchemaObject => ({ ...ref(name), ...beside }) as SchemaObject;
      within(schemas, () => {
        expect(nullVote(at('Owner'))).toBe('admits');
        expect(nullVote(at('Owner', { type: 'object' }))).toBe('rejects');
        expect(nullVote(at('Owner', { type: ['object', 'string'] }))).toBe('rejects');
        expect(nullVote(at('Owner', { allOf: [{ type: 'object' }] }))).toBe('rejects');
        expect(schemaAdmitsNull(at('Owner', { type: ['object', 'null'] }))).toBe(true);
        expect(schemaAdmitsNull(at('Owner', { type: 'object', nullable: true }))).toBe(true);
        expect(schemaAdmitsNull(at('Owner', { description: 'Text.' }))).toBe(true);
        // A `type` that names `null` adds none: the reference admits what its component admits (#646).
        expect(schemaAdmitsNull(at('Plain', { type: ['object', 'null'] }))).toBe(false);
        expect(schemaToTypeRef(at('Plain', { type: ['object', 'null'] }), 'tags', 'Holder')).toEqual({
          kind: 'model',
          name: 'Plain',
        });
        // A member of a merge votes as the `allOf` spelling of it does.
        const merge = (member: SchemaObject): SchemaObject => ({
          allOf: [at('Owner'), { type: ['object', 'null'], properties: { a: string } }, member],
        });
        expect(schemaAdmitsNull(merge(at('Owner')))).toBe(true);
        expect(schemaAdmitsNull(merge(at('Owner', { type: 'object' })))).toBe(false);
        expect(schemaAdmitsNull(merge({ type: 'object', allOf: [at('Owner')] }))).toBe(false);
        const admits = (declaration: SchemaObject) =>
          pinnedDeclarationAdmitsNull(declaration, schemas as Record<string, SchemaObject>);
        expect(admits(at('CatKind'))).toBe(true);
        expect(admits(at('CatKind', { type: 'string' }))).toBe(false);
        expect(admits(at('CatKind', { type: ['string', 'null'] }))).toBe(true);
      });
    });

    it('what stays as it was beside a `$ref`', async () => {
      const lines: string[] = [];
      for (const [label, declared] of [
        // A `not` written beside the `$ref` vetoes nothing, as before (#716); beside the `allOf` it does.
        ['a `not` beside the `$ref`', { ...ref('Owner'), ...notNull }],
        ['a `not` beside the `allOf`', { ...notNull, allOf: [ref('Owner')] }],
        // A `type` that names `null` rejects nothing, and adds no `null` to a component that admits none.
        ['a type list with `null` beside the `$ref`', { ...ref('Owner'), type: ['object', 'null'] }],
        ['the same beside a `$ref` to a component that admits none', { ...ref('Tag'), type: ['object', 'null'] }],
        ['the `allOf` spelling of that', { type: ['object', 'null'], allOf: [ref('Tag')] }],
        // A `nullable` that is not `true`: the type builder takes it for the flag, in both spellings.
        ['`nullable: "yes"` beside the `$ref` and a `type`', { ...ref('Owner'), type: 'object', nullable: 'yes' }],
        [
          '`nullable: "yes"` beside the `allOf` and a `type`',
          { type: 'object', nullable: 'yes', allOf: [ref('Owner')] },
        ],
        // A keyword that is no `type`: nothing is read for `null`.
        ['an `enum:` list without `null` beside a `$ref` to a nullable enum', { ...ref('Kind'), enum: ['cat'] }],
      ] as const) {
        lines.push(`${label}: ${tagsOf(await parse(pets('3.1.0', declared)))}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "a \`not\` beside the \`$ref\`: Owner | null
      a \`not\` beside the \`allOf\`: Owner
      a type list with \`null\` beside the \`$ref\`: Owner | null
      the same beside a \`$ref\` to a component that admits none: Tag
      the \`allOf\` spelling of that: Tag | null
      \`nullable: "yes"\` beside the \`$ref\` and a \`type\`: Owner | null
      \`nullable: "yes"\` beside the \`allOf\` and a \`type\`: Owner | null
      an \`enum:\` list without \`null\` beside a \`$ref\` to a nullable enum: Kind | null"
    `);
    });

    it('left as is: a pointer with a `type` that names `null`, under a nullable wrapper, is nullable twice in the `$ref` spelling', async () => {
      // Before this issue both spellings gave `nullable<nullable<string>>` here: a pointer `$ref` under a
      // nullable wrapper is settled to its own `nullable` inside the wrapper. The `allOf` spelling is now
      // nullable once (the `type` inside the wrapper rejects the pointer's own `null`), and the `$ref`
      // spelling keeps the doubled wrapper. The two admit the same values; the cure is in the pointer settle.
      const pointer = { $ref: '#/components/schemas/Source/properties/name' };
      const Source = { type: 'object', properties: { name: { type: ['string', 'null'] } } };
      const wrapped = (declared: unknown) => site('3.1.0', { oneOf: [declared, { type: 'null' }] }, { Source });
      const type = async (declared: unknown) => fieldOf(await parse(wrapped(declared)), 'Holder', 'value')?.type;
      const once = { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } };
      expect(await type({ type: ['string', 'null'], allOf: [pointer] })).toEqual(once);
      expect(await type({ ...pointer, type: ['string', 'null'] })).toEqual({ kind: 'nullable', inner: once });
      expect(await type(pointer)).toEqual({ kind: 'nullable', inner: once });
    });

    it('left as is: a `type` that is no type name, declared after a plain `$ref`', async () => {
      // `{ type: 5, allOf: [{ $ref: Owner }] }` is not conjoined with the `$ref` declared before it, so the
      // pair is that `$ref` (`Owner | null`, as before). `{ $ref: Owner, type: 5 }` describes the object its
      // `$ref` names, so the pair is conjoined, and the `type` rejects `null`. Before, both were `Owner | null`.
      const after = async (declared: unknown) => tagsOf(await parse(pets('3.1.0', ref('Owner'), declared)));
      expect(await after({ type: 5, allOf: [ref('Owner')] })).toBe('Owner | null');
      expect(await after({ ...ref('Owner'), type: 5 })).toBe('Owner');
      // Declared alone, the two agree.
      expect(tagsOf(await parse(pets('3.1.0', { type: 5, allOf: [ref('Owner')] })))).toBe('Owner');
      expect(tagsOf(await parse(pets('3.1.0', { ...ref('Owner'), type: 5 })))).toBe('Owner');
    });

    it('every document that parsed before parses still: any value beside a `$ref`', async () => {
      const values: unknown[] = [
        true,
        false,
        null,
        5,
        'x',
        [],
        [5],
        [null],
        {},
        { allOf: 'x' },
        { not: 5 },
        { type: 5 },
      ];
      const places: Record<string, (value: unknown) => Doc> = {
        'the `type` beside the `$ref`': (value) => ({ ...ref('Owner'), type: value }),
        'the `nullable` beside the `$ref` and a `type`': (value) => ({
          ...ref('Owner'),
          type: 'object',
          nullable: value,
        }),
        'the `allOf` beside the `$ref`': (value) => ({ ...ref('Tags'), allOf: value }),
        'a member of the `allOf` beside the `$ref`': (value) => ({ ...ref('Tags'), allOf: [value] }),
        'a member of a wrapper beside the `$ref`': (value) => ({ ...ref('Tags'), allOf: [{ allOf: [value] }] }),
      };
      const lines: string[] = [];
      for (const [place, around] of Object.entries(places)) {
        const read = new Map<string, number>();
        for (const value of values) {
          // `fails` is a document that failed before too (the base and the branch are compared row by row).
          const outcome = await parse(pets('3.1.0', around(value))).then(
            (spec) => tagsOf(spec),
            () => 'fails',
          );
          read.set(outcome, (read.get(outcome) ?? 0) + 1);
        }
        lines.push(`${place}: ${[...read].map(([outcome, count]) => `${outcome} x${count}`).join(', ')}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "the \`type\` beside the \`$ref\`: Owner x12
      the \`nullable\` beside the \`$ref\` and a \`type\`: Owner | null x10, Owner x2
      the \`allOf\` beside the \`$ref\`: fails x9, Tag[] | null x3
      a member of the \`allOf\` beside the \`$ref\`: Tag[] | null x9, fails x2, Tag[] x1
      a member of a wrapper beside the \`$ref\`: Tag[] | null x9, fails x2, Tag[] x1"
    `);
    });
  });

  describe('#785 review: the values an `allOf` pins hold no `null` where the `$ref` it is read as has a `type` beside it (Greptile)', () => {
    /** A nullable enum of one value, and a component that is an `allOf` of a `$ref` to it with a `type` beside the `$ref`. */
    const cats = (openapi: Version): Doc => ({
      CatKind: nullableOf(openapi, { type: 'string', enum: ['cat', null] }),
      WrappedCat: { allOf: [{ ...ref('CatKind'), type: 'string' }] },
    });
    const variant = (kind: unknown, extra: string) => ({
      type: 'object',
      required: ['kind'],
      properties: { kind, [extra]: string },
    });
    /** `Pet.owner`: an own `kind` beside a union of two variants. The first variant declares `kind` as `declared`. */
    const owners = (openapi: Version, own: unknown, declared: unknown) => ({
      openapi,
      info,
      paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
      components: {
        schemas: {
          ...cats(openapi),
          Pet: {
            type: 'object',
            properties: {
              owner: {
                properties: { kind: own },
                oneOf: [variant(declared, 'meow'), variant({ const: 'dog' }, 'bark')],
              },
            },
          },
        },
      },
    });
    const ownerKind = async (document: unknown) => typeOf(fieldOf(await parse(document), 'PetOwner', 'kind')?.type);
    /** The three spellings of one schema: the `type` beside the `allOf`, beside the `$ref`, and beside the `$ref` in an `allOf`. */
    const composed = { type: 'string', allOf: [ref('CatKind')] };
    const twin = { ...ref('CatKind'), type: 'string' };
    const wrapped = { allOf: [twin] };

    it('a variant that declares its property so narrows an own `{ type: string }`, as the two other spellings do', async () => {
      // Greptile on 236f622c: the reader of the pinned values went from the member `{ $ref: CatKind, type: 'string' }`
      // to `CatKind`, and kept the `null` of `CatKind`. With a `null` among its values the variant was no narrower
      // than the own string, and the field was `string`. The type builder typed the same declaration `CatKind`.
      const narrowed = (openapi: Version, declared: unknown) => ownerKind(owners(openapi, string, declared));
      const lines: string[] = [];
      for (const [label, declared] of [
        ['the `type` beside the `allOf`', composed],
        ['the `type` beside the `$ref`', twin],
        ['that `$ref` as the one member of an `allOf`', wrapped],
        ['that member before a `description` member', { allOf: [twin, { description: 'Text.' }] }],
        ['that member after a `description` member', { allOf: [{ description: 'Text.' }, twin] }],
        ['that member in a wrapper', { allOf: [wrapped] }],
        [
          'a member of an `allOf` beside the `$ref` of the member',
          { allOf: [{ ...ref('CatKind'), allOf: [{ type: 'string' }] }] },
        ],
        ['a `$ref` to a component written as that `allOf`', ref('WrappedCat')],
        ['an `allOf` of that `$ref`', { allOf: [ref('WrappedCat')] }],
        // What stays as it was: the declaration admits `null`, so it is no narrower than the own string.
        ['the plain `$ref`', ref('CatKind')],
        ['an `allOf` of the plain `$ref`', { allOf: [ref('CatKind')] }],
        ['a `description` beside the `$ref` of the member', { allOf: [{ ...ref('CatKind'), description: 'Text.' }] }],
        ['a `not` beside the `$ref` of the member', { allOf: [{ ...ref('CatKind'), ...notNull }] }],
        ['a nullable union of the `$ref` and its `type`', { oneOf: [twin, { type: 'null' }] }],
      ] as const) {
        lines.push(`${label}: ${await narrowed('3.1.0', declared)}; on 3.0.3 ${await narrowed('3.0.3', declared)}`);
      }
      expect(lines.join('\n')).toMatchInlineSnapshot(`
      "the \`type\` beside the \`allOf\`: CatKind; on 3.0.3 CatKind
      the \`type\` beside the \`$ref\`: CatKind; on 3.0.3 string
      that \`$ref\` as the one member of an \`allOf\`: CatKind; on 3.0.3 string
      that member before a \`description\` member: CatKind; on 3.0.3 string
      that member after a \`description\` member: CatKind; on 3.0.3 string
      that member in a wrapper: CatKind; on 3.0.3 string
      a member of an \`allOf\` beside the \`$ref\` of the member: CatKind; on 3.0.3 string
      a \`$ref\` to a component written as that \`allOf\`: CatKind; on 3.0.3 string
      an \`allOf\` of that \`$ref\`: CatKind; on 3.0.3 string
      the plain \`$ref\`: string; on 3.0.3 string
      an \`allOf\` of the plain \`$ref\`: string; on 3.0.3 string
      a \`description\` beside the \`$ref\` of the member: string; on 3.0.3 string
      a \`not\` beside the \`$ref\` of the member: string; on 3.0.3 string
      a nullable union of the \`$ref\` and its \`type\`: string; on 3.0.3 string"
    `);
      // A type list beside the `$ref` of the member, an OAS 3.1 spelling: only a list that names no `null` rejects it.
      expect(await narrowed('3.1.0', { allOf: [{ ...ref('CatKind'), type: ['string', 'integer'] }] })).toBe('CatKind');
      expect(await narrowed('3.1.0', { allOf: [{ ...ref('CatKind'), type: ['string', 'null'] }] })).toBe('string');
      // The three spellings are one document to `oagen diff`.
      await expectNoDiff(owners('3.1.0', string, twin), owners('3.1.0', string, wrapped));
      await expectNoDiff(owners('3.1.0', string, composed), owners('3.1.0', string, wrapped));
      // On 3.0.3 the `type` beside the `$ref` is not read: the member is the plain `$ref`.
      await expectNoDiff(owners('3.0.3', string, wrapped), owners('3.0.3', string, { allOf: [ref('CatKind')] }));
    });

    it('an own declaration written so pins no `null` either, and stays over a variant that repeats its value', async () => {
      // The own `kind` pins `cat` alone, the value that the `const` of the variant pins. So the variant is no
      // narrower, and the field stays `CatKind`. With the `null` of `CatKind` among its values, the own declaration
      // gave way to the `const`, and the field was the literal.
      const kept = (openapi: Version, own: unknown) => ownerKind(owners(openapi, own, { const: 'cat' }));
      expect(await kept('3.1.0', composed)).toBe('CatKind');
      expect(await kept('3.1.0', twin)).toBe('CatKind');
      expect(await kept('3.1.0', wrapped)).toBe('CatKind');
      expect(await kept('3.1.0', ref('WrappedCat'))).toBe('CatKind');
      await expectNoDiff(owners('3.1.0', twin, { const: 'cat' }), owners('3.1.0', wrapped, { const: 'cat' }));
      // What stays as it was: an own declaration that admits `null` pins it too, and the `const` is the narrower.
      expect(await kept('3.1.0', ref('CatKind'))).toBe('"cat"');
      expect(await kept('3.1.0', { allOf: [ref('CatKind')] })).toBe('"cat"');
      expect(await kept('3.1.0', { allOf: [{ ...ref('CatKind'), type: ['string', 'null'] }] })).toBe('"cat"');
      expect(await kept('3.0.3', twin)).toBe('"cat"');
      expect(await kept('3.0.3', wrapped)).toBe('"cat"');
    });

    it('the other readers of that `allOf` gave this answer before, and give it still', async () => {
      // The type builder, the walk to the one value a declaration pins, and the fold of a request body.
      const field = async (openapi: Version, kind: unknown) => {
        const spec = await parse({
          openapi,
          info,
          paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
          components: { schemas: { ...cats(openapi), Pet: { type: 'object', properties: { kind } } } },
        });
        return typeOf(fieldOf(spec, 'Pet', 'kind')?.type);
      };
      expect(await field('3.1.0', wrapped)).toBe('CatKind');
      expect(await field('3.1.0', twin)).toBe('CatKind');
      expect(await field('3.1.0', { allOf: [ref('CatKind')] })).toBe('CatKind | null');
      expect(await field('3.0.3', wrapped)).toBe('CatKind | null');

      const schemas = cats('3.1.0');
      within(schemas, () => {
        const admits = (declaration: Doc) =>
          pinnedDeclarationAdmitsNull(declaration as SchemaObject, schemas as Record<string, SchemaObject>);
        expect(admits(wrapped)).toBe(false);
        expect(admits(twin)).toBe(false);
        expect(admits(ref('WrappedCat'))).toBe(false);
        expect(admits({ allOf: [ref('CatKind')] })).toBe(true);
      });

      const folded = async (kind: unknown): Promise<string> => {
        const body = { oneOf: [variant(kind, 'meow'), variant({ const: 'dog' }, 'bark')] };
        const post = {
          operationId: 'createPet',
          requestBody: json({ ...body, discriminator: { propertyName: 'kind' } }),
          responses: { '204': { description: 'OK' } },
        };
        const spec = await parse({
          openapi: '3.1.0',
          info,
          paths: { '/pets': { post } },
          components: { schemas: cats('3.1.0') },
        });
        return typeOf(fieldOf(spec, 'CreatePetRequest', 'kind')?.type);
      };
      expect(await folded(wrapped)).toBe('CreatePetRequestKind');
      expect(await folded(twin)).toBe('CreatePetRequestKind');
      expect(await folded({ allOf: [ref('CatKind')] })).toBe('CreatePetRequestKind | null');
    });
  });

  describe('#785 follow-up: no keyword beside a `$ref` adds a `null`, for the pinned values and for an `allOf` read as that `$ref`', () => {
    /** A `type` that names `null`, as the version spells it: the word that a `$ref` does not take from beside it. */
    const word = (openapi: Version): Doc => nullableOf(openapi, string);
    /**
     * `PlainCat`, `Pets` and `OneCat` admit no `null`, and `NullCat` admits it. `TypedCat` is a `$ref` to `PlainCat`
     * with the word beside it, and `Source.kind` is a property written so.
     */
    const cats = (openapi: Version): Doc => ({
      PlainCat: { type: 'string', enum: ['cat'] },
      Pets: { type: 'string', enum: ['cat', 'lion'] },
      OneCat: { const: 'cat' },
      NullCat: nullableOf(openapi, { type: 'string', enum: ['cat', null] }),
      TypedCat: { ...ref('PlainCat'), ...word(openapi) },
      TypedCatAlias: ref('TypedCat'),
      Source: { type: 'object', properties: { kind: { ...ref('PlainCat'), ...word(openapi) } } },
    });
    const variant = (kind: unknown, extra: string) => ({
      type: 'object',
      required: ['kind'],
      properties: { kind, [extra]: string },
    });
    /** `Pet.owner`: an own `kind` beside a union of two variants. The first variant declares `kind` as `declared`. */
    const owners = (openapi: Version, own: unknown, declared: unknown, more: Doc = {}) => ({
      openapi,
      info,
      paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
      components: {
        schemas: {
          ...cats(openapi),
          ...more,
          Pet: {
            type: 'object',
            properties: {
              owner: {
                properties: { kind: own },
                oneOf: [variant(declared, 'meow'), variant({ const: 'dog' }, 'bark')],
              },
            },
          },
        },
      },
    });
    const ownerKind = async (document: unknown) => typeOf(fieldOf(await parse(document), 'PetOwner', 'kind')?.type);
    /** The declaration alone, as the type builder types it: `Pet.kind`. */
    const field = async (openapi: Version, kind: unknown) => {
      const spec = await parse({
        openapi,
        info,
        paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
        components: { schemas: { ...cats(openapi), Pet: { type: 'object', properties: { kind } } } },
      });
      return typeOf(fieldOf(spec, 'Pet', 'kind')?.type);
    };
    /** A declaration for each version, and its two results on one line. */
    type Declare = (openapi: Version) => unknown;
    const both = async (
      rows: ReadonlyArray<readonly [string, Declare]>,
      read: (openapi: Version, declared: unknown) => Promise<string>,
    ) => {
      const lines: string[] = [];
      for (const [label, declare] of rows) {
        lines.push(
          `${label}: ${await read('3.1.0', declare('3.1.0'))}; on 3.0.3 ${await read('3.0.3', declare('3.0.3'))}`,
        );
      }
      return lines.join('\n');
    };
    /** The spellings of a `$ref` to `PlainCat` with a word for `null` beside it. No reader takes a `null` from them. */
    const twin = (openapi: Version): Doc => ({ ...ref('PlainCat'), ...word(openapi) });
    const BESIDE: ReadonlyArray<readonly [string, Declare]> = [
      ['the plain `$ref`', () => ref('PlainCat')],
      ['a `type` that names `null` beside the `$ref`', twin],
      ['`nullable: true` beside the `$ref`', () => ({ ...ref('PlainCat'), nullable: true })],
      ['a nullable `oneOf` beside the `$ref`', () => ({ ...ref('PlainCat'), oneOf: [string, { type: 'null' }] })],
      ['an `enum` list that names `null` beside the `$ref`', () => ({ ...ref('PlainCat'), enum: ['cat', null] })],
      ['that list and that `type` beside the `$ref`', (openapi) => ({ ...twin(openapi), enum: ['cat', null] })],
      [
        'a `oneOf` of a `const` and `null` beside the `$ref`',
        () => ({ ...ref('PlainCat'), oneOf: [{ const: 'cat' }, { type: 'null' }] }),
      ],
      ['that `type` beside a `$ref` to a `const` component', (openapi) => ({ ...ref('OneCat'), ...word(openapi) })],
      ['a `$ref` to a component written so', () => ref('TypedCat')],
      ['a `$ref` to an alias of that component', () => ref('TypedCatAlias')],
      ['an `allOf` of a `$ref` to that component', () => ({ allOf: [ref('TypedCat')] })],
      ['a JSON pointer to a property written so', () => ({ $ref: '#/components/schemas/Source/properties/kind' })],
      ['that `$ref` as the one member of an `allOf`', (openapi) => ({ allOf: [twin(openapi)] })],
    ];
    /** The declarations that admit `null` by their own word, or by the component that their `$ref` names. Each keeps it. */
    const NULLABLE: ReadonlyArray<readonly [string, Declare]> = [
      ['that `type` beside an `allOf` of the `$ref`', (openapi) => ({ ...word(openapi), allOf: [ref('PlainCat')] })],
      ['a nullable union of the `$ref`', () => ({ oneOf: [ref('PlainCat'), { type: 'null' }] })],
      ['a nullable union of the `$ref` with that `type`', (openapi) => ({ oneOf: [twin(openapi), { type: 'null' }] })],
      ['a `$ref` to a nullable component', () => ref('NullCat')],
      ['that `type` beside a `$ref` to a nullable component', (openapi) => ({ ...ref('NullCat'), ...word(openapi) })],
      ['an inline enum with that `type`', (openapi) => ({ ...word(openapi), enum: ['cat'] })],
    ];

    it('the type builder types each spelling as the plain `$ref`, as before', async () => {
      expect(await both([...BESIDE, ...NULLABLE], field)).toMatchInlineSnapshot(`
      "the plain \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a \`type\` that names \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      \`nullable: true\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a nullable \`oneOf\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      an \`enum\` list that names \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      that list and that \`type\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a \`oneOf\` of a \`const\` and \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      that \`type\` beside a \`$ref\` to a \`const\` component: "cat"; on 3.0.3 "cat"
      a \`$ref\` to a component written so: PlainCat; on 3.0.3 PlainCat
      a \`$ref\` to an alias of that component: PlainCat; on 3.0.3 PlainCat
      an \`allOf\` of a \`$ref\` to that component: PlainCat; on 3.0.3 PlainCat
      a JSON pointer to a property written so: PlainCat; on 3.0.3 PlainCat
      that \`$ref\` as the one member of an \`allOf\`: PlainCat; on 3.0.3 PlainCat
      that \`type\` beside an \`allOf\` of the \`$ref\`: PlainCat | null; on 3.0.3 PlainCat | null
      a nullable union of the \`$ref\`: PlainCat | null; on 3.0.3 PlainCat | null
      a nullable union of the \`$ref\` with that \`type\`: PlainCat | null; on 3.0.3 PlainCat | null
      a \`$ref\` to a nullable component: NullCat | null; on 3.0.3 NullCat | null
      that \`type\` beside a \`$ref\` to a nullable component: NullCat | null; on 3.0.3 NullCat | null
      an inline enum with that \`type\`: "cat" | null; on 3.0.3 "cat" | null"
    `);
    });

    it('a variant that declares its property so narrows an own `{ type: string }`, as the plain `$ref` does', async () => {
      // The reader of the pinned values asked each declaration for its own word for `null` (`isNullableEnumSchema`),
      // and a `type` list that names `null` beside a `$ref` was such a word. With a `null` among its values the variant
      // was no narrower than the own string, and the field was `string`. The type builder typed the declaration
      // `PlainCat`.
      const narrowed = (openapi: Version, declared: unknown) => ownerKind(owners(openapi, string, declared));
      expect(await both(BESIDE, narrowed)).toMatchInlineSnapshot(`
      "the plain \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a \`type\` that names \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      \`nullable: true\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a nullable \`oneOf\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      an \`enum\` list that names \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      that list and that \`type\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a \`oneOf\` of a \`const\` and \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      that \`type\` beside a \`$ref\` to a \`const\` component: "cat"; on 3.0.3 "cat"
      a \`$ref\` to a component written so: PlainCat; on 3.0.3 PlainCat
      a \`$ref\` to an alias of that component: PlainCat; on 3.0.3 PlainCat
      an \`allOf\` of a \`$ref\` to that component: PlainCat; on 3.0.3 PlainCat
      a JSON pointer to a property written so: PlainCat; on 3.0.3 PlainCat
      that \`$ref\` as the one member of an \`allOf\`: PlainCat; on 3.0.3 PlainCat"
    `);
      // What stays as it was: the declaration admits `null`, so it is no narrower than the own string.
      expect(await both(NULLABLE, narrowed)).toMatchInlineSnapshot(`
      "that \`type\` beside an \`allOf\` of the \`$ref\`: string; on 3.0.3 string
      a nullable union of the \`$ref\`: string; on 3.0.3 string
      a nullable union of the \`$ref\` with that \`type\`: string; on 3.0.3 string
      a \`$ref\` to a nullable component: string; on 3.0.3 string
      that \`type\` beside a \`$ref\` to a nullable component: string; on 3.0.3 string
      an inline enum with that \`type\`: string; on 3.0.3 string"
    `);
      // The spelling with the word and the plain `$ref` are one document to `oagen diff`.
      for (const openapi of VERSIONS) {
        await expectNoDiff(owners(openapi, string, twin(openapi)), owners(openapi, string, ref('PlainCat')), openapi);
        await expectNoDiff(owners(openapi, string, ref('TypedCat')), owners(openapi, string, ref('PlainCat')), openapi);
      }
    });

    it('an own declaration written so stays over a variant that repeats its value, as the plain `$ref` does', async () => {
      // The own `kind` pins `cat` alone, the value that the `const` of the variant pins. So the variant is no
      // narrower, and the field stays `PlainCat`. With a `null` among its values, the own declaration gave way to
      // the `const`, and the field was the literal.
      const kept = (openapi: Version, own: unknown) => ownerKind(owners(openapi, own, { const: 'cat' }));
      expect(await both(BESIDE, kept)).toMatchInlineSnapshot(`
      "the plain \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a \`type\` that names \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      \`nullable: true\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a nullable \`oneOf\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      an \`enum\` list that names \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      that list and that \`type\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      a \`oneOf\` of a \`const\` and \`null\` beside the \`$ref\`: PlainCat; on 3.0.3 PlainCat
      that \`type\` beside a \`$ref\` to a \`const\` component: "cat"; on 3.0.3 "cat"
      a \`$ref\` to a component written so: PlainCat; on 3.0.3 PlainCat
      a \`$ref\` to an alias of that component: PlainCat; on 3.0.3 PlainCat
      an \`allOf\` of a \`$ref\` to that component: PlainCat; on 3.0.3 PlainCat
      a JSON pointer to a property written so: PlainCat; on 3.0.3 PlainCat
      that \`$ref\` as the one member of an \`allOf\`: PlainCat; on 3.0.3 PlainCat"
    `);
      // What stays as it was: an own declaration that admits `null` pins it too, and the `const` is the narrower.
      expect(await both(NULLABLE, kept)).toMatchInlineSnapshot(`
      "that \`type\` beside an \`allOf\` of the \`$ref\`: "cat"; on 3.0.3 "cat"
      a nullable union of the \`$ref\`: "cat"; on 3.0.3 "cat"
      a nullable union of the \`$ref\` with that \`type\`: "cat"; on 3.0.3 "cat"
      a \`$ref\` to a nullable component: "cat"; on 3.0.3 "cat"
      that \`type\` beside a \`$ref\` to a nullable component: "cat"; on 3.0.3 "cat"
      an inline enum with that \`type\`: "cat"; on 3.0.3 "cat""
    `);
      for (const openapi of VERSIONS) {
        const cat = { const: 'cat' };
        await expectNoDiff(owners(openapi, twin(openapi), cat), owners(openapi, ref('PlainCat'), cat), openapi);
      }
    });

    it('an own declaration that admits no `null` does not give way to a variant that admits it', async () => {
      // `Pets` pins `cat` and `lion`. The variant pins `cat` and `null`. With the `null` of the word among the own
      // values, the variant was the narrower, and a field that admits `null` replaced one that admits none.
      const nullableCat = (openapi: Version) => ({ ...word(openapi), enum: ['cat'] });
      const kept = (openapi: Version, own: unknown) => ownerKind(owners(openapi, own, nullableCat(openapi)));
      const rows: ReadonlyArray<readonly [string, Declare]> = [
        ['the plain `$ref`', () => ref('Pets')],
        ['a `type` that names `null` beside the `$ref`', (openapi) => ({ ...ref('Pets'), ...word(openapi) })],
        ['`nullable: true` beside the `$ref`', () => ({ ...ref('Pets'), nullable: true })],
        // What stays as it was: the own declaration admits `null`, and the variant is the narrower.
        ['that `type` beside an `allOf` of the `$ref`', (openapi) => ({ ...word(openapi), allOf: [ref('Pets')] })],
      ];
      expect(await both(rows, kept)).toMatchInlineSnapshot(`
      "the plain \`$ref\`: Pets; on 3.0.3 Pets
      a \`type\` that names \`null\` beside the \`$ref\`: Pets; on 3.0.3 Pets
      \`nullable: true\` beside the \`$ref\`: Pets; on 3.0.3 Pets
      that \`type\` beside an \`allOf\` of the \`$ref\`: "cat" | null; on 3.0.3 "cat" | null"
    `);
    });

    it('a `oneOf` of consts beside a `$ref` pins no value: the `$ref` pins the values of its component', async () => {
      // The reader read the union beside the `$ref` as the declaration's own values, `cat` and `lion`. So a variant
      // `const` of `cat` was the narrower. The type builder types the declaration `PlainCat`, which pins `cat` alone.
      const beside = { ...ref('PlainCat'), oneOf: [{ const: 'cat' }, { const: 'lion' }] };
      for (const openapi of VERSIONS) {
        expect(await ownerKind(owners(openapi, beside, { const: 'cat' })), openapi).toBe('PlainCat');
        expect(await ownerKind(owners(openapi, ref('PlainCat'), { const: 'cat' })), openapi).toBe('PlainCat');
      }
    });

    it('the walk to the one value, and the fold of a request body, count no `null` from the `$ref` member of an `allOf`', async () => {
      // `declaresNull` went from the `allOf` to the `$ref` member that it is read as, and took the `type` list
      // beside that `$ref` for a nullable wrapper. So the fold made a discriminator that admits `null` from a
      // variant whose field admits none.
      const folded = async (openapi: Version, kind: unknown): Promise<string> => {
        const body = { oneOf: [variant(kind, 'meow'), variant({ const: 'dog' }, 'bark')] };
        const post = {
          operationId: 'createPet',
          requestBody: json({ ...body, discriminator: { propertyName: 'kind' } }),
          responses: { '204': { description: 'OK' } },
        };
        const spec = await parse({
          openapi,
          info,
          paths: { '/pets': { post } },
          components: { schemas: cats(openapi) },
        });
        return typeOf(fieldOf(spec, 'CreatePetRequest', 'kind')?.type);
      };
      const rows: ReadonlyArray<readonly [string, Declare]> = [
        ['the plain `$ref`', () => ref('PlainCat')],
        ['a `type` that names `null` beside the `$ref`', twin],
        ['that `$ref` as the one member of an `allOf`', (openapi) => ({ allOf: [twin(openapi)] })],
        [
          'that member before a `description` member',
          (openapi) => ({ allOf: [twin(openapi), { description: 'Text.' }] }),
        ],
        ['that member in a wrapper', (openapi) => ({ allOf: [{ allOf: [twin(openapi)] }] })],
        [
          'a nullable `oneOf` beside the `$ref` of the member',
          () => ({ allOf: [{ ...ref('PlainCat'), oneOf: [string, { type: 'null' }] }] }),
        ],
        ['a `$ref` to a component written so', () => ref('TypedCat')],
      ];
      expect(await both([...rows, ...NULLABLE], folded)).toMatchInlineSnapshot(`
      "the plain \`$ref\`: CreatePetRequestKind; on 3.0.3 CreatePetRequestKind
      a \`type\` that names \`null\` beside the \`$ref\`: CreatePetRequestKind; on 3.0.3 CreatePetRequestKind
      that \`$ref\` as the one member of an \`allOf\`: CreatePetRequestKind; on 3.0.3 CreatePetRequestKind
      that member before a \`description\` member: CreatePetRequestKind; on 3.0.3 CreatePetRequestKind
      that member in a wrapper: CreatePetRequestKind; on 3.0.3 CreatePetRequestKind
      a nullable \`oneOf\` beside the \`$ref\` of the member: CreatePetRequestKind; on 3.0.3 CreatePetRequestKind
      a \`$ref\` to a component written so: CreatePetRequestKind; on 3.0.3 CreatePetRequestKind
      that \`type\` beside an \`allOf\` of the \`$ref\`: CreatePetRequestKind | null; on 3.0.3 CreatePetRequestKind | null
      a nullable union of the \`$ref\`: CreatePetRequestKind | null; on 3.0.3 CreatePetRequestKind | null
      a nullable union of the \`$ref\` with that \`type\`: CreatePetRequestKind | null; on 3.0.3 CreatePetRequestKind | null
      a \`$ref\` to a nullable component: CreatePetRequestKind | null; on 3.0.3 CreatePetRequestKind | null
      that \`type\` beside a \`$ref\` to a nullable component: CreatePetRequestKind | null; on 3.0.3 CreatePetRequestKind | null
      an inline enum with that \`type\`: CreatePetRequestKind | null; on 3.0.3 CreatePetRequestKind | null"
    `);

      for (const openapi of VERSIONS) {
        const schemas = cats(openapi);
        within(schemas, () => {
          const admits = (declaration: unknown) =>
            pinnedDeclarationAdmitsNull(declaration as SchemaObject, schemas as Record<string, SchemaObject>);
          expect(admits(twin(openapi)), openapi).toBe(false);
          expect(admits({ allOf: [twin(openapi)] }), openapi).toBe(false);
          expect(admits({ allOf: [{ allOf: [twin(openapi)] }] }), openapi).toBe(false);
          expect(admits(ref('TypedCat')), openapi).toBe(false);
          expect(admits({ ...word(openapi), allOf: [ref('PlainCat')] }), openapi).toBe(true);
          expect(admits({ allOf: [{ ...ref('NullCat'), ...word(openapi) }] }), openapi).toBe(true);
          expect(admits({ oneOf: [twin(openapi), { type: 'null' }] }), openapi).toBe(true);
        });
      }
    });

    describe('an `allOf` read as a `$ref` with that `type` beside it declares no `null`', () => {
      /** Components that admit no `null`, one of each kind, and a nullable object. */
      const plain = (openapi: Version): Doc => ({
        Tag: { type: 'object', properties: { label: string } },
        Owner: { type: 'object', properties: { name: string } },
        Tags: { type: 'array', items: ref('Tag') },
        Labels: { type: 'object', additionalProperties: ref('Tag') },
        Stamp: { type: 'string', format: 'date-time' },
        Kind: { type: 'string', enum: ['cat', 'dog'] },
        Count: { type: 'integer', minimum: 1 },
        OneCat: { const: 'cat' },
        NullOwner: nullableOf(openapi, { type: 'object', properties: { name: string } }),
      });
      const TYPES: Record<string, string> = {
        Owner: 'object',
        Tags: 'array',
        Labels: 'object',
        Stamp: 'string',
        Kind: 'string',
        Count: 'integer',
        OneCat: 'string',
        NullOwner: 'object',
      };
      /** `{ $ref: <name>, type: [<type>, 'null'] }`, as the version spells the word. */
      const typed = (openapi: Version, name: string): Doc => ({
        ...ref(name),
        ...nullableOf(openapi, { type: TYPES[name] }),
      });
      const document = (openapi: Version, body: unknown, more: Doc = {}) => ({
        openapi,
        info,
        paths: { '/things': { get: { operationId: 'getThing', responses: ok(body) } } },
        components: {
          schemas: { ...plain(openapi), ...more, Holder: { type: 'object', properties: { value: body } } },
        },
      });
      /** The schema as a response body, as a field, and as a component that a field names. */
      const sites = async (openapi: Version, schema: unknown): Promise<string> => {
        const spec = await parse(document(openapi, schema));
        const named = await parse(document(openapi, ref('Declared'), { Declared: schema }));
        const alias = await parse(document(openapi, ref('Alias'), { Declared: schema, Alias: ref('Declared') }));
        return [
          `body ${typeOf(operationOf(spec, 'getThing')?.response)}`,
          `field ${typeOf(fieldOf(spec, 'Holder', 'value')?.type)}`,
          `component ${typeOf(fieldOf(named, 'Holder', 'value')?.type)}`,
          `its alias ${typeOf(fieldOf(alias, 'Holder', 'value')?.type)}`,
        ].join(', ');
      };

      it.each(VERSIONS)('OpenAPI %s: a response body and a component are typed as the field is', async (openapi) => {
        // The response path and a component's entry ask `declaresNull`, which read the `type` beside the `$ref`
        // member. So the body was `Owner | null` and a `$ref` to the component `nullable<Declared>`, where the
        // same schema on a field was `Owner`.
        const lines: string[] = [];
        for (const name of ['Owner', 'Tags', 'Labels', 'Stamp', 'Kind', 'Count', 'OneCat']) {
          // The twin spelling, the `$ref` with the word and no `allOf`, gave the type of the field at each site before.
          const twin = await sites(openapi, typed(openapi, name));
          const wrapped = await sites(openapi, { allOf: [typed(openapi, name)] });
          expect(wrapped, name).toBe(twin);
          lines.push(`${name}, the \`$ref\` itself: ${twin}`);
          lines.push(`${name}, the \`$ref\` in an \`allOf\`: ${wrapped}`);
        }
        lines.push(
          `Owner, a description member: ${await sites(openapi, { allOf: [typed(openapi, 'Owner'), { description: 'Text.' }] })}`,
        );
        lines.push(`Owner, in a wrapper: ${await sites(openapi, { allOf: [{ allOf: [typed(openapi, 'Owner')] }] })}`);
        lines.push(
          `Owner, a nullable \`oneOf\` beside the \`$ref\`: ${await sites(openapi, { allOf: [{ ...ref('Owner'), oneOf: [{ type: 'object' }, { type: 'null' }] }] })}`,
        );
        // What stays as it was: the component admits `null`, or the `type` stands beside the `allOf`.
        lines.push(`NullOwner: ${await sites(openapi, { allOf: [typed(openapi, 'NullOwner')] })}`);
        lines.push(
          `Owner, the \`type\` beside the \`allOf\`: ${await sites(openapi, { ...nullableOf(openapi, { type: 'object' }), allOf: [ref('Owner')] })}`,
        );
        lines.push(
          `Owner, a nullable union of the \`allOf\`: ${await sites(openapi, { oneOf: [{ allOf: [typed(openapi, 'Owner')] }, { type: 'null' }] })}`,
        );
        expect(lines.join('\n')).toMatchInlineSnapshot(`
        "Owner, the \`$ref\` itself: body Owner, field Owner, component Declared, its alias Alias
        Owner, the \`$ref\` in an \`allOf\`: body Owner, field Owner, component Declared, its alias Alias
        Tags, the \`$ref\` itself: body Tag[], field Tag[], component Tag[], its alias Tag[]
        Tags, the \`$ref\` in an \`allOf\`: body Tag[], field Tag[], component Tag[], its alias Tag[]
        Labels, the \`$ref\` itself: body Label, field Label, component Declared, its alias Alias
        Labels, the \`$ref\` in an \`allOf\`: body Label, field Label, component Declared, its alias Alias
        Stamp, the \`$ref\` itself: body string(date-time), field string(date-time), component string(date-time), its alias string(date-time)
        Stamp, the \`$ref\` in an \`allOf\`: body string(date-time), field string(date-time), component string(date-time), its alias string(date-time)
        Kind, the \`$ref\` itself: body Kind, field Kind, component Kind, its alias Kind
        Kind, the \`$ref\` in an \`allOf\`: body Kind, field Kind, component Kind, its alias Kind
        Count, the \`$ref\` itself: body integer, field integer, component integer, its alias integer
        Count, the \`$ref\` in an \`allOf\`: body integer, field integer, component integer, its alias integer
        OneCat, the \`$ref\` itself: body "cat", field "cat", component "cat", its alias "cat"
        OneCat, the \`$ref\` in an \`allOf\`: body "cat", field "cat", component "cat", its alias "cat"
        Owner, a description member: body Owner, field Owner, component Declared, its alias Alias
        Owner, in a wrapper: body Owner, field Owner, component Declared, its alias Alias
        Owner, a nullable \`oneOf\` beside the \`$ref\`: body Owner, field Owner, component Declared, its alias Alias
        NullOwner: body NullOwner | null, field NullOwner | null, component Declared | null, its alias Alias | null
        Owner, the \`type\` beside the \`allOf\`: body Owner | null, field Owner | null, component Declared | null, its alias Alias | null
        Owner, a nullable union of the \`allOf\`: body Owner | null, field Owner | null, component Declared | null, its alias Alias | null"
      `);
        // The `allOf` of the `$ref` with the word and the `allOf` of the plain `$ref` are one document to `oagen diff`.
        for (const name of ['Owner', 'Tags', 'Stamp']) {
          await expectNoDiff(
            document(openapi, { allOf: [typed(openapi, name)] }),
            document(openapi, { allOf: [ref(name)] }),
            name,
          );
          await expectNoDiff(
            document(openapi, ref('Declared'), { Declared: { allOf: [typed(openapi, name)] } }),
            document(openapi, ref('Declared'), { Declared: { allOf: [ref(name)] } }),
            name,
          );
        }
      });

      it('`declaresNull` leaves a `$ref` to its component, whatever stands beside it', () => {
        const schemas = plain('3.1.0');
        within(schemas, () => {
          const declares = (schema: Doc) => declaresNull(schema as SchemaObject);
          const beside = typed('3.1.0', 'Owner');
          expect(declares(beside)).toBe(false);
          expect(declares({ ...ref('Owner'), type: 'object', nullable: true })).toBe(false);
          expect(declares({ ...ref('Owner'), oneOf: [{ type: 'object' }, { type: 'null' }] })).toBe(false);
          expect(declares({ allOf: [beside] })).toBe(false);
          expect(declares({ allOf: [beside, { description: 'Text.' }] })).toBe(false);
          expect(declares({ allOf: [{ allOf: [beside] }] })).toBe(false);
          // The component answers for the `$ref`, as before: `declaresNull` does not follow it.
          expect(declares(ref('NullOwner'))).toBe(false);
          expect(declares({ allOf: [typed('3.1.0', 'NullOwner')] })).toBe(false);
          // The word of the schema itself, as before.
          expect(declares({ type: ['object', 'null'], allOf: [ref('Owner')] })).toBe(true);
          expect(declares({ oneOf: [beside, { type: 'null' }] })).toBe(true);
          expect(declares({ allOf: [{ type: ['object', 'null'], allOf: [ref('Owner')] }] })).toBe(true);
          // A `$ref` that is no reference to the type builder (an empty string) is read by its other keywords.
          expect(declares({ $ref: '', type: ['string', 'null'] })).toBe(true);
        });
      });
    });

    it('a component that declares an enum beside a `$ref` is that enum, and keeps its own word for `null`', async () => {
      // `Declared: { $ref: PlainCat, enum: ['cat', null] }` is the enum `Declared`, which admits `null`: the reader of
      // a component reads an `enum` list before the `$ref` (`enumComponentDeclaration`). A `$ref` to it pins `null`
      // too, as before. The same schema on a property is the reference to `PlainCat`, and pins no `null`.
      for (const openapi of VERSIONS) {
        const more = { Declared: { ...ref('PlainCat'), enum: ['cat', null] } };
        const spec = await parse({
          openapi,
          info,
          paths: { '/pets': { get: { operationId: 'listPets', responses: ok(ref('Pet')) } } },
          components: {
            schemas: { ...cats(openapi), ...more, Pet: { type: 'object', properties: { kind: ref('Declared') } } },
          },
        });
        expect(typeOf(fieldOf(spec, 'Pet', 'kind')?.type), openapi).toBe('Declared | null');
        expect(await ownerKind(owners(openapi, string, ref('Declared'), more)), openapi).toBe('string');
        expect(await ownerKind(owners(openapi, ref('Declared'), { const: 'cat' }, more)), openapi).toBe('"cat"');
      }
    });

    it('a `$ref` that is an empty string is no reference, and the readers read its other keywords, as before', async () => {
      // The type builder tests a `$ref` for a truthy value, and so do the two readers. Such a schema keeps its own
      // word for `null`: it pins `cat` and `null`, so it narrows an own string only where that string admits `null`.
      for (const openapi of VERSIONS) {
        const empty = { $ref: '', ...word(openapi), enum: ['cat'] };
        expect(await field(openapi, empty), openapi).toBe('"cat" | null');
        expect(await ownerKind(owners(openapi, string, empty)), openapi).toBe('string');
        expect(await ownerKind(owners(openapi, word(openapi), empty)), openapi).toBe('"cat" | null');
      }
    });

    it('left as is: a word for `null` that no `$ref` stands beside, and the union of the declarations of a property', async () => {
      // The reader of the pinned values takes a `null` from each of these words, and the type builder reads none.
      // So the variant does not narrow the own string. No `$ref` stands beside the word.
      const read = async (openapi: Version, declared: unknown) =>
        `${await field(openapi, declared)} alone, ${await ownerKind(owners(openapi, string, declared))} beside an own string`;
      const rows: ReadonlyArray<readonly [string, Declare]> = [
        ['`nullable: true` beside an `enum` with no `type`', () => ({ enum: ['cat'], nullable: true })],
        ['`nullable: true` beside a `const` with no `type`', () => ({ const: 'cat', nullable: true })],
        ['`nullable: true` beside an `allOf` of the `$ref`', () => ({ nullable: true, allOf: [ref('PlainCat')] })],
        [
          'an `enum` list that names `null` beside that `allOf`',
          () => ({ enum: ['cat', null], allOf: [ref('PlainCat')] }),
        ],
        [
          'a `oneOf` with a `null` variant beside that `allOf`',
          () => ({ oneOf: [{ const: 'cat' }, { type: 'null' }], allOf: [ref('PlainCat')] }),
        ],
      ];
      expect(await both(rows, read)).toMatchInlineSnapshot(`
      "\`nullable: true\` beside an \`enum\` with no \`type\`: "cat" alone, string beside an own string; on 3.0.3 "cat" alone, string beside an own string
      \`nullable: true\` beside a \`const\` with no \`type\`: "cat" alone, string beside an own string; on 3.0.3 "cat" alone, string beside an own string
      \`nullable: true\` beside an \`allOf\` of the \`$ref\`: PlainCat alone, string beside an own string; on 3.0.3 PlainCat alone, string beside an own string
      an \`enum\` list that names \`null\` beside that \`allOf\`: PlainCat alone, string beside an own string; on 3.0.3 PlainCat alone, string beside an own string
      a \`oneOf\` with a \`null\` variant beside that \`allOf\`: PlainCat alone, string beside an own string; on 3.0.3 PlainCat alone, string beside an own string"
    `);
      // A property that only the variants of a union declare is the union of the declarations. That reader
      // (`unionOfDeclarations`) takes the word beside a `$ref`, as before.
      const forked = async (openapi: Version, declared: unknown) => {
        const variants = [{ properties: { value: declared } }, { properties: { value: { type: 'boolean' } } }];
        const spec = await parse({
          openapi,
          info,
          paths: { '/forked': { get: { operationId: 'getForked', responses: ok(ref('Forked')) } } },
          components: { schemas: { ...cats(openapi), Forked: { type: 'object', oneOf: variants } } },
        });
        return typeOf(fieldOf(spec, 'Forked', 'value')?.type);
      };
      const declarations: ReadonlyArray<readonly [string, Declare]> = [
        ['the plain `$ref`', () => ref('PlainCat')],
        ['a `type` that names `null` beside the `$ref`', twin],
      ];
      expect(await both(declarations, forked)).toMatchInlineSnapshot(`
      "the plain \`$ref\`: (PlainCat | boolean); on 3.0.3 (PlainCat | boolean)
      a \`type\` that names \`null\` beside the \`$ref\`: (PlainCat | boolean) | null; on 3.0.3 (PlainCat | boolean) | null"
    `);
    });
  });
}
