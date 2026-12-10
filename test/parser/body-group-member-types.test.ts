import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import type { ParseOptions } from '../../src/parser/parse.js';
import { extractOperations } from '../../src/parser/operations.js';
import type { ApiSpec, Field, Operation, Parameter, TypeRef } from '../../src/ir/types.js';
import { walkTypeRef } from '../../src/ir/types.js';

/**
 * G28 (follow-up of #822): the type of a member of a group of
 * `x-mutually-exclusive-body-groups`.
 *
 * The parser typed each member from the schema a second time, and only from
 * the `properties` of a `oneOf` branch:
 *
 * 1. In a body with inline object variants, a member with an inline enum had
 *    the type `enum Size`, and the spec had no enum `Size`: the field of the
 *    variant model is `CreatePetRequestSize`. A member that is an inline
 *    object named a model `Owner` that the spec did not hold.
 * 2. A member that a variant has through `allOf` had the type `string`, with
 *    a warning. Each member of an `anyOf` body had the type `string`.
 *
 * Now a member has the type and the doc text of the field of the model that
 * declares it (`declaredBodyField`): the same `TypeRef`.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`, with each warning of the parser. */
async function parse(doc: unknown, options?: ParseOptions): Promise<{ spec: ApiSpec; warnings: string[] }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g28-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warnings: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(String(args[0]));
  });
  try {
    return { spec: await parseSpec(file, options), warnings };
  } finally {
    warn.mockRestore();
  }
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});

/** The value of `x-mutually-exclusive-body-groups`: for each group, the members of each of its variants. */
type Groups = Record<string, Record<string, string[]>>;
const extension = (groups: Groups) => ({
  'x-mutually-exclusive-body-groups': Object.fromEntries(
    Object.entries(groups).map(([name, variants]) => [name, { optional: false, variants }]),
  ),
});

interface PetsDoc {
  openapi: string;
  /** The schema of the JSON body of `POST /pets`, or the schema of each media type. */
  schema?: unknown;
  content?: Record<string, unknown>;
  groups: Groups;
  schemas?: Record<string, unknown>;
  /** More keys of the Operation Object of `POST /pets`, and more paths. */
  operation?: Record<string, unknown>;
  paths?: Record<string, unknown>;
}

/** A document with `POST /pets` (`createPet`). */
function petsDoc({ openapi, schema, content, groups, schemas = {}, operation = {}, paths = {} }: PetsDoc) {
  const media = content ?? { [JSON_TYPE]: schema };
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          ...extension(groups),
          requestBody: {
            content: Object.fromEntries(Object.entries(media).map(([mediaType, s]) => [mediaType, { schema: s }])),
          },
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
      },
      ...paths,
    },
    components: { schemas },
  };
}

const opNamed = (spec: ApiSpec, name = 'createPet'): Operation =>
  spec.services.flatMap((s) => s.operations).find((o) => o.name === name)!;

const showType = (t: TypeRef): string => {
  switch (t.kind) {
    case 'primitive':
      return t.type;
    case 'enum':
      return `enum ${t.name}`;
    case 'model':
      return t.name;
    case 'nullable':
      return `${showType(t.inner)}?`;
    case 'array':
      return `${showType(t.items)}[]`;
    case 'union':
      return `(${t.variants.map(showType).join(' | ')})`;
    case 'literal':
      return JSON.stringify(t.value);
    case 'map':
      return `map<${showType(t.valueType)}>`;
  }
};

/** One line for each group: its wrapper name, and each variant with its members and their types. */
const showGroups = (o: Operation): string[] =>
  (o.parameterGroups ?? []).map((group) => {
    const variants = group.variants.map(
      (variant) => `${variant.name} { ${variant.parameters.map((p) => `${p.name}: ${showType(p.type)}`).join(', ')} }`,
    );
    return `${group.name} (${group.wrapperName}): ${variants.join(' | ')}`;
  });

const fieldOf = (spec: ApiSpec, model: string, name: string): Field | undefined =>
  spec.models.find((m) => m.name === model)?.fields.find((f) => f.name === name);

/** The member `name` of the first group of `createPet` that has one. */
const memberOf = (spec: ApiSpec, name: string, operation = 'createPet'): Parameter =>
  (opNamed(spec, operation).parameterGroups ?? [])
    .flatMap((g) => g.variants)
    .flatMap((v) => v.parameters)
    .find((p) => p.name === name)!;

/** Each type that a member of a group names and that the spec does not hold (decision 3 of G28). */
function typesThatTheSpecDoesNotHold(spec: ApiSpec): string[] {
  const models = new Set(spec.models.map((m) => m.name));
  const enums = new Set(spec.enums.map((e) => e.name));
  const missing: string[] = [];
  for (const op of spec.services.flatMap((s) => s.operations)) {
    for (const group of op.parameterGroups ?? []) {
      for (const variant of group.variants) {
        for (const member of variant.parameters) {
          walkTypeRef(member.type, {
            model: (r) => void (models.has(r.name) || missing.push(`${op.name}.${member.name}: model ${r.name}`)),
            enum: (r) => void (enums.has(r.name) || missing.push(`${op.name}.${member.name}: enum ${r.name}`)),
          });
        }
      }
    }
  }
  return missing;
}

/** The warnings about a group, and about a reference that names no model. */
const groupWarnings = (warnings: string[]): string[] =>
  warnings.filter((w) => w.includes('x-mutually-exclusive-body-groups') || w.includes('Unresolved model reference'));

/**
 * The checks that each case must pass: each member has the type and the doc
 * text of the field of `owners[member]` (a `TypeRef` with the same content), a member
 * with the owner `null` is a `string`, and no group names a type that the
 * spec does not hold.
 */
function expectMembersOfFields(spec: ApiSpec, owners: Record<string, string | null>, operation = 'createPet'): void {
  const members = (opNamed(spec, operation).parameterGroups ?? [])
    .flatMap((g) => g.variants)
    .flatMap((v) => v.parameters);
  expect([...new Set(members.map((m) => m.name))].sort()).toEqual(Object.keys(owners).sort());
  for (const member of members) {
    const owner = owners[member.name];
    if (owner === null) {
      expect({ name: member.name, type: member.type, description: member.description }).toEqual({
        name: member.name,
        type: { kind: 'primitive', type: 'string' },
        description: undefined,
      });
      continue;
    }
    const field = fieldOf(spec, owner, member.name);
    expect(field, `${owner}.${member.name}`).toBeDefined();
    expect(member.type, `${owner}.${member.name}`).toEqual(field!.type);
    expect(member.description, `${owner}.${member.name}`).toBe(field!.description);
    expect(member.required).toBe(false);
  }
  expect(typesThatTheSpecDoesNotHold(spec)).toEqual([]);
}

// The two variants of most documents. Each declares `size` with an inline enum of its own.
const DOG = {
  breed: { type: 'string', description: 'The breed of the dog.' },
  size: { type: 'string', enum: ['s', 'l'], description: 'The size of the dog.' },
};
const CAT = {
  indoor: { type: 'boolean' },
  size: { type: 'string', enum: ['xs', 'xl'], description: 'The size of the cat.' },
};
const PET_GROUPS: Groups = { pet: { dog: ['breed', 'size'], cat: ['indoor'] } };

// ---------------------------------------------------------------------------
// The documents of the follow-up
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g28: the documents of the follow-up, OpenAPI %s', (openapi) => {
  it('gives a member of an inline variant the enum of the field, not an enum that the spec does not hold', async () => {
    const groups: Groups = { pet: { dog: ['breed', 'size'], cat: ['indoor', 'size'] } };
    const { spec, warnings } = await parse(petsDoc({ openapi, schema: { oneOf: [object(DOG), object(CAT)] }, groups }));
    // On the base: `size: enum Size` in the two variants, and the spec has no enum `Size`.
    expect(showGroups(opNamed(spec))).toEqual([
      'pet (pet): dog { breed: string, size: enum CreatePetRequestWithIndoorSize } | cat { indoor: boolean, size: enum CreatePetRequestWithIndoorSize }',
    ]);
    expect(spec.enums.map((e) => `${e.name}(${e.values.map((v) => v.value)})`)).toEqual([
      'CreatePetRequestSize(s,l)',
      'CreatePetRequestWithIndoorSize(xs,xl)',
    ]);
    expect(memberOf(spec, 'size').type).toEqual({
      kind: 'enum',
      name: 'CreatePetRequestWithIndoorSize',
      values: ['xs', 'xl'],
    });
    expectMembersOfFields(spec, {
      breed: 'CreatePetRequest',
      size: 'CreatePetRequestWithIndoor',
      indoor: 'CreatePetRequestWithIndoor',
    });
    expect(groupWarnings(warnings)).toEqual([]);
  });

  const THROUGH_ALL_OF = {
    Animal: object({ legs: { type: 'integer' } }),
    Hound: { allOf: [ref('Animal'), object({ breed: { type: 'string' } })] },
    Cat: object({ indoor: { type: 'boolean' } }),
  };
  const HOUND_GROUPS: Groups = { pet: { hound: ['legs', 'breed'], cat: ['indoor'] } };

  it('gives a member that a variant has through allOf the type of the field, without a warning', async () => {
    const { spec, warnings } = await parse(
      petsDoc({
        openapi,
        schema: { oneOf: [ref('Hound'), ref('Cat')] },
        groups: HOUND_GROUPS,
        schemas: THROUGH_ALL_OF,
      }),
    );
    // On the base: `hound { legs: string, breed: string }`, with two warnings.
    expect(showGroups(opNamed(spec))).toEqual([
      'pet (pet): hound { legs: integer, breed: string } | cat { indoor: boolean }',
    ]);
    expectMembersOfFields(spec, { legs: 'Hound', breed: 'Hound', indoor: 'Cat' });
    expect(groupWarnings(warnings)).toEqual([]);
  });

  it('gives each member of an anyOf body the type of the field, without a warning', async () => {
    const { spec, warnings } = await parse(
      petsDoc({
        openapi,
        schema: { anyOf: [ref('Hound'), ref('Cat')] },
        groups: HOUND_GROUPS,
        schemas: THROUGH_ALL_OF,
      }),
    );
    // On the base: each member is a `string`, with three warnings.
    expect(showGroups(opNamed(spec))).toEqual([
      'pet (pet): hound { legs: integer, breed: string } | cat { indoor: boolean }',
    ]);
    expectMembersOfFields(spec, { legs: 'Hound', breed: 'Hound', indoor: 'Cat' });
    expect(groupWarnings(warnings)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Each way to write the body
// ---------------------------------------------------------------------------

interface BodyCase {
  name: string;
  schema: (openapi: string) => unknown;
  schemas?: Record<string, unknown>;
  groups?: Groups;
  /** The model that declares each member. */
  owners: Record<string, string | null>;
}

const REF_SCHEMAS = { Dog: object(DOG), Cat: object(CAT) };
const BODY_CASES: BodyCase[] = [
  {
    name: 'a oneOf of $ref: the last variant that declares the member',
    schema: () => ({ oneOf: [ref('Dog'), ref('Cat')] }),
    schemas: REF_SCHEMAS,
    groups: { pet: { dog: ['breed', 'size'], cat: ['indoor'] } },
    owners: { breed: 'Dog', size: 'Cat', indoor: 'Cat' },
  },
  {
    name: 'the same with the variants in the other order',
    schema: () => ({ oneOf: [ref('Cat'), ref('Dog')] }),
    schemas: REF_SCHEMAS,
    owners: { breed: 'Dog', size: 'Dog', indoor: 'Cat' },
  },
  {
    name: 'a oneOf of inline objects',
    schema: () => ({ oneOf: [object(DOG), object(CAT)] }),
    owners: { breed: 'CreatePetRequest', size: 'CreatePetRequestWithIndoor', indoor: 'CreatePetRequestWithIndoor' },
  },
  {
    name: 'an anyOf of $ref',
    schema: () => ({ anyOf: [ref('Dog'), ref('Cat')] }),
    schemas: REF_SCHEMAS,
    owners: { breed: 'Dog', size: 'Cat', indoor: 'Cat' },
  },
  {
    name: 'an anyOf of inline objects',
    schema: () => ({ anyOf: [object(DOG), object(CAT)] }),
    owners: { breed: 'CreatePetRequest', size: 'CreatePetRequestWithIndoor', indoor: 'CreatePetRequestWithIndoor' },
  },
  {
    name: 'a $ref to a oneOf component of $ref',
    schema: () => ref('NewPet'),
    schemas: { ...REF_SCHEMAS, NewPet: { oneOf: [ref('Dog'), ref('Cat')] } },
    owners: { breed: 'Dog', size: 'Cat', indoor: 'Cat' },
  },
  {
    name: 'a $ref to an anyOf component of $ref',
    schema: () => ref('NewPet'),
    schemas: { ...REF_SCHEMAS, NewPet: { anyOf: [ref('Dog'), ref('Cat')] } },
    owners: { breed: 'Dog', size: 'Cat', indoor: 'Cat' },
  },
  {
    // The component has the properties of each inline variant as its own fields.
    name: 'a $ref to a oneOf component of inline objects: the field of the component',
    schema: () => ref('NewPet'),
    schemas: { NewPet: { oneOf: [object(DOG), object(CAT)] } },
    owners: { breed: 'NewPet', size: 'NewPet', indoor: 'NewPet' },
  },
  {
    name: 'a $ref to an anyOf component of inline objects: the field of the component',
    schema: () => ref('NewPet'),
    schemas: { NewPet: { anyOf: [object(DOG), object(CAT)] } },
    owners: { breed: 'NewPet', size: 'NewPet', indoor: 'NewPet' },
  },
  {
    // The body that the WorkOS spec writes for a group: one model with the fields of each branch.
    name: 'an allOf with a oneOf member of inline objects: the field of the one model',
    schema: () => ({ allOf: [object({ name: { type: 'string' } }), { oneOf: [object(DOG), object(CAT)] }] }),
    groups: { pet: { dog: ['breed', 'size'], cat: ['indoor'], named: ['name'] } },
    owners: {
      breed: 'CreatePetRequest',
      size: 'CreatePetRequest',
      indoor: 'CreatePetRequest',
      name: 'CreatePetRequest',
    },
  },
  {
    name: 'a $ref to a component that is an allOf with a oneOf member',
    schema: () => ref('NewPet'),
    schemas: { NewPet: { allOf: [object({ name: { type: 'string' } }), { oneOf: [object(DOG), object(CAT)] }] } },
    groups: { pet: { dog: ['breed', 'size'], cat: ['indoor'], named: ['name'] } },
    owners: { breed: 'NewPet', size: 'NewPet', indoor: 'NewPet', name: 'NewPet' },
  },
  {
    name: 'an allOf with an anyOf member of $ref',
    schema: () => ({ allOf: [object({ name: { type: 'string' } }), { anyOf: [ref('Dog'), ref('Cat')] }] }),
    schemas: REF_SCHEMAS,
    owners: { breed: 'CreatePetRequest', size: 'CreatePetRequest', indoor: 'CreatePetRequest' },
  },
  {
    name: 'one inline object',
    schema: () => object({ ...DOG, indoor: { type: 'boolean' } }),
    owners: { breed: 'CreatePetRequest', size: 'CreatePetRequest', indoor: 'CreatePetRequest' },
  },
  {
    name: 'a $ref to one object component',
    schema: () => ref('NewPet'),
    schemas: { NewPet: object({ ...DOG, indoor: { type: 'boolean' } }) },
    owners: { breed: 'NewPet', size: 'NewPet', indoor: 'NewPet' },
  },
  {
    name: 'a oneOf under a nullable wrapper',
    schema: (openapi) =>
      openapi === '3.0.3'
        ? { nullable: true, allOf: [{ oneOf: [ref('Dog'), ref('Cat')] }] }
        : { oneOf: [{ oneOf: [ref('Dog'), ref('Cat')] }, { type: 'null' }] },
    schemas: REF_SCHEMAS,
    owners: { breed: 'Dog', size: 'Cat', indoor: 'Cat' },
  },
  {
    name: 'a oneOf with a discriminator and a mapping',
    schema: () => ({
      oneOf: [ref('Dog'), ref('Cat')],
      discriminator: {
        propertyName: 'kind',
        mapping: { dog: '#/components/schemas/Dog', cat: '#/components/schemas/Cat' },
      },
    }),
    schemas: {
      Dog: object({ kind: { type: 'string', enum: ['dog'] }, ...DOG }, { required: ['kind'] }),
      Cat: object({ kind: { type: 'string', enum: ['cat'] }, ...CAT }, { required: ['kind'] }),
    },
    groups: { pet: { dog: ['breed', 'size'], cat: ['indoor'], kind: ['kind'] } },
    owners: { breed: 'Dog', size: 'Cat', indoor: 'Cat', kind: 'Cat' },
  },
  {
    name: 'a variant that is a oneOf itself: its variants are read at its place',
    schema: () => ({ oneOf: [ref('Cat'), { oneOf: [ref('Dog'), ref('Bird')] }] }),
    schemas: { ...REF_SCHEMAS, Bird: object({ wings: { type: 'integer' } }) },
    groups: { pet: { dog: ['breed', 'size'], cat: ['indoor'], bird: ['wings'] } },
    owners: { breed: 'Dog', size: 'Dog', indoor: 'Cat', wings: 'Bird' },
  },
  {
    name: 'a variant that is a union component',
    schema: () => ({ oneOf: [ref('Cat'), ref('Other')] }),
    schemas: {
      ...REF_SCHEMAS,
      Bird: object({ wings: { type: 'integer' } }),
      Other: { oneOf: [ref('Dog'), ref('Bird')] },
    },
    groups: { pet: { dog: ['breed', 'size'], cat: ['indoor'], bird: ['wings'] } },
    owners: { breed: 'Dog', size: 'Dog', indoor: 'Cat', wings: 'Bird' },
  },
  {
    name: 'properties beside a oneOf of inline objects: each variant has them',
    schema: () => ({ type: 'object', properties: { name: { type: 'string' } }, oneOf: [object(DOG), object(CAT)] }),
    groups: { pet: { dog: ['breed', 'size'], cat: ['indoor'], named: ['name'] } },
    owners: {
      breed: 'CreatePetRequest',
      size: 'CreatePetRequestWithIndoor',
      indoor: 'CreatePetRequestWithIndoor',
      name: 'CreatePetRequestWithIndoor',
    },
  },
  {
    // `NewPet` has the properties of its inline variant as its own fields. `Cat` is a `$ref`
    // variant: the component does not have its fields, and they are read from the variant.
    name: 'a union component with an inline variant and a $ref variant: the field of the component, then the variants',
    schema: () => ref('NewPet'),
    schemas: { Cat: object(CAT), NewPet: { oneOf: [object(DOG), ref('Cat')] } },
    owners: { breed: 'NewPet', size: 'NewPet', indoor: 'Cat' },
  },
  {
    name: 'a union component that names itself',
    schema: () => ref('Loop'),
    schemas: { ...REF_SCHEMAS, Loop: { oneOf: [ref('Dog'), ref('Loop'), ref('Cat')] } },
    owners: { breed: 'Dog', size: 'Cat', indoor: 'Cat' },
  },
  {
    name: 'a member that no variant declares: a string',
    schema: () => ({ oneOf: [ref('Dog'), ref('Cat')] }),
    schemas: REF_SCHEMAS,
    groups: { pet: { dog: ['breed', 'ghost'], cat: ['indoor'] } },
    owners: { breed: 'Dog', ghost: null, indoor: 'Cat' },
  },
  {
    name: 'a body that is an array of a oneOf: an array has no field',
    schema: () => ({ type: 'array', items: { oneOf: [ref('Dog'), ref('Cat')] } }),
    schemas: REF_SCHEMAS,
    owners: { breed: null, size: null, indoor: null },
  },
];

describe.each(VERSIONS)(
  '#g28: a member has the type of the field of the model that declares it, OpenAPI %s',
  (openapi) => {
    it.each(BODY_CASES)('$name', async ({ schema, schemas, groups = PET_GROUPS, owners }) => {
      const { spec, warnings } = await parse(petsDoc({ openapi, schema: schema(openapi), schemas, groups }));
      expectMembersOfFields(spec, owners);
      // One warning for each member without a field, and no other warning about a group.
      const noField = Object.keys(owners).filter((name) => owners[name] === null);
      expect(groupWarnings(warnings)).toHaveLength(noField.length);
      for (const name of noField) {
        expect(groupWarnings(warnings).filter((w) => w.includes(`references "${name}" in createPet`))).toHaveLength(1);
      }
    });

    it('gives each case these groups', async () => {
      const lines: Record<string, string[]> = {};
      for (const { name, schema, schemas, groups = PET_GROUPS } of BODY_CASES) {
        lines[name] = showGroups(
          opNamed((await parse(petsDoc({ openapi, schema: schema(openapi), schemas, groups }))).spec),
        );
      }
      expect(lines).toMatchInlineSnapshot(`
        {
          "a $ref to a component that is an allOf with a oneOf member": [
            "pet (pet): dog { breed: string, size: (enum NewPetSize | enum NewPetSizeVariant2) } | cat { indoor: boolean } | named { name: string }",
          ],
          "a $ref to a oneOf component of $ref": [
            "pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean }",
          ],
          "a $ref to a oneOf component of inline objects: the field of the component": [
            "pet (pet): dog { breed: string, size: (enum NewPetSize | enum NewPetSizeVariant2) } | cat { indoor: boolean }",
          ],
          "a $ref to an anyOf component of $ref": [
            "pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean }",
          ],
          "a $ref to an anyOf component of inline objects: the field of the component": [
            "pet (pet): dog { breed: string, size: (enum NewPetSize | enum NewPetSizeVariant2) } | cat { indoor: boolean }",
          ],
          "a $ref to one object component": [
            "pet (pet): dog { breed: string, size: enum NewPetSize } | cat { indoor: boolean }",
          ],
          "a body that is an array of a oneOf: an array has no field": [
            "pet (pet): dog { breed: string, size: string } | cat { indoor: string }",
          ],
          "a member that no variant declares: a string": [
            "pet (pet): dog { breed: string, ghost: string } | cat { indoor: boolean }",
          ],
          "a oneOf of $ref: the last variant that declares the member": [
            "pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean }",
          ],
          "a oneOf of inline objects": [
            "pet (pet): dog { breed: string, size: enum CreatePetRequestWithIndoorSize } | cat { indoor: boolean }",
          ],
          "a oneOf under a nullable wrapper": [
            "pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean }",
          ],
          "a oneOf with a discriminator and a mapping": [
            "pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean } | kind { kind: "cat" }",
          ],
          "a union component that names itself": [
            "pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean }",
          ],
          "a union component with an inline variant and a $ref variant: the field of the component, then the variants": [
            "pet (pet): dog { breed: string, size: enum NewPetSize } | cat { indoor: boolean }",
          ],
          "a variant that is a oneOf itself: its variants are read at its place": [
            "pet (pet): dog { breed: string, size: enum DogSize } | cat { indoor: boolean } | bird { wings: integer }",
          ],
          "a variant that is a union component": [
            "pet (pet): dog { breed: string, size: enum DogSize } | cat { indoor: boolean } | bird { wings: integer }",
          ],
          "an allOf with a oneOf member of inline objects: the field of the one model": [
            "pet (pet): dog { breed: string, size: (enum CreatePetRequestSize | enum CreatePetRequestSizeVariant2) } | cat { indoor: boolean } | named { name: string }",
          ],
          "an allOf with an anyOf member of $ref": [
            "pet (pet): dog { breed: string, size: (enum CreatePetRequestSize | enum CreatePetRequestSizeVariant2) } | cat { indoor: boolean }",
          ],
          "an anyOf of $ref": [
            "pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean }",
          ],
          "an anyOf of inline objects": [
            "pet (pet): dog { breed: string, size: enum CreatePetRequestWithIndoorSize } | cat { indoor: boolean }",
          ],
          "one inline object": [
            "pet (pet): dog { breed: string, size: enum CreatePetRequestSize } | cat { indoor: boolean }",
          ],
          "properties beside a oneOf of inline objects: each variant has them": [
            "pet (pet): dog { breed: string, size: enum CreatePetRequestWithIndoorSize } | cat { indoor: boolean } | named { name: string }",
          ],
          "the same with the variants in the other order": [
            "pet (pet): dog { breed: string, size: enum DogSize } | cat { indoor: boolean }",
          ],
        }
      `);
    });
  },
);

describe.each(ONE_VERSION)('#g28: a body behind a reference, and a name transform, OpenAPI %s', (openapi) => {
  it('reads the fields of a body that is a $ref to components/requestBodies', async () => {
    const doc = petsDoc({
      openapi,
      groups: PET_GROUPS,
      schemas: REF_SCHEMAS,
      operation: { requestBody: { $ref: '#/components/requestBodies/NewPet' } },
    });
    const components = {
      ...doc.components,
      requestBodies: { NewPet: { content: { [JSON_TYPE]: { schema: { anyOf: [ref('Dog'), ref('Cat')] } } } } },
    };
    const { spec, warnings } = await parse({ ...doc, components });
    expect(showGroups(opNamed(spec))).toEqual([
      'pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean }',
    ]);
    expectMembersOfFields(spec, { breed: 'Dog', size: 'Cat', indoor: 'Cat' });
    expect(groupWarnings(warnings)).toEqual([]);
  });

  it('gives a member the names that schemaNameTransform gives the models', async () => {
    const schemas = {
      Dog: object({ ...DOG, owner: object({ id: { type: 'string' } }) }),
      Cat: object(CAT),
    };
    const groups: Groups = { pet: { dog: ['breed', 'size', 'owner'], cat: ['indoor'] } };
    const { spec, warnings } = await parse(
      petsDoc({ openapi, schema: { anyOf: [ref('Dog'), ref('Cat')] }, groups, schemas }),
      { schemaNameTransform: (name) => `Api${name}` },
    );
    // The transform names each model, and the model and the enum of an inline field after it.
    // The members have those names, because they have the types of the fields.
    expect(spec.models.map((m) => m.name).sort()).toEqual(['ApiCat', 'ApiDog', 'ApiDogOwner']);
    expectMembersOfFields(spec, { breed: 'ApiDog', size: 'ApiCat', owner: 'ApiDog', indoor: 'ApiCat' });
    expect(showType(memberOf(spec, 'owner').type)).toBe('ApiDogOwner');
    expect(groupWarnings(warnings)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Each type that a group names is in the spec
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g28: each type that a group names is in the spec, OpenAPI %s', (openapi) => {
  const CAT_ONLY = object({ indoor: { type: 'boolean' } });

  it('gives a member that is an inline object the model of the field', async () => {
    const schema = {
      oneOf: [
        object({ owner: object({ id: { type: 'string' } }) }),
        object({ shelter: object({ city: { type: 'string' } }) }),
      ],
    };
    const groups: Groups = { pet: { owned: ['owner'], sheltered: ['shelter'] } };
    const { spec, warnings } = await parse(petsDoc({ openapi, schema, groups }));
    // On the base: `owner: Owner` and `shelter: Shelter`, with a warning for each
    // (`Unresolved model reference "Owner"`). The spec has no such model.
    expect(showGroups(opNamed(spec))).toEqual([
      'pet (pet): owned { owner: CreatePetRequestOwner } | sheltered { shelter: CreatePetRequestWithShelterShelter }',
    ]);
    expectMembersOfFields(spec, { owner: 'CreatePetRequest', shelter: 'CreatePetRequestWithShelter' });
    expect(groupWarnings(warnings)).toEqual([]);
  });

  it('gives a member that is an array of an inline enum the enum of the field', async () => {
    const schema = {
      oneOf: [object({ sizes: { type: 'array', items: { type: 'string', enum: ['s', 'l'] } } }), CAT_ONLY],
    };
    const { spec } = await parse(petsDoc({ openapi, schema, groups: { pet: { dog: ['sizes'], cat: ['indoor'] } } }));
    // On the base: `sizes: enum Sizes[]`.
    expect(showGroups(opNamed(spec))).toEqual([
      'pet (pet): dog { sizes: enum CreatePetRequestSizes[] } | cat { indoor: boolean }',
    ]);
    expectMembersOfFields(spec, { sizes: 'CreatePetRequest', indoor: 'CreatePetRequestWithIndoor' });
  });

  it('gives a member the name that a later pass gives the enum of its field', async () => {
    // The component model `CreatePetRequestSize` has the name that the inline enum of the field
    // `size` takes first. The enum collector then names the enum `CreatePetRequestSize2`.
    const schemas = { CreatePetRequestSize: object({ x: { type: 'string' } }) };
    const { spec } = await parse(
      petsDoc({ openapi, schema: { oneOf: [object(DOG), CAT_ONLY] }, groups: PET_GROUPS, schemas }),
    );
    expect(spec.enums.map((e) => e.name)).toEqual(['CreatePetRequestSize2']);
    expect(memberOf(spec, 'size').type).toEqual({ kind: 'enum', name: 'CreatePetRequestSize2', values: ['s', 'l'] });
    expectMembersOfFields(spec, {
      breed: 'CreatePetRequest',
      size: 'CreatePetRequest',
      indoor: 'CreatePetRequestWithIndoor',
    });
  });

  it('does not give a member a component that has the name of the property', async () => {
    // On the base the member `size` was `enum Size`, and the member `owner` was the model
    // `Owner`: the names of two components that the body does not refer to.
    const schemas = {
      Size: { type: 'string', enum: ['one', 'two'] },
      Owner: object({ other: { type: 'boolean' } }),
    };
    const schema = { oneOf: [object({ ...DOG, owner: object({ id: { type: 'string' } }) }), CAT_ONLY] };
    const groups: Groups = { pet: { dog: ['breed', 'size', 'owner'], cat: ['indoor'] } };
    const { spec } = await parse(petsDoc({ openapi, schema, groups, schemas }));
    expect(showGroups(opNamed(spec))).toEqual([
      'pet (pet): dog { breed: string, size: enum CreatePetRequestSize, owner: CreatePetRequestOwner } | cat { indoor: boolean }',
    ]);
    expect(memberOf(spec, 'size').type).toEqual({ kind: 'enum', name: 'CreatePetRequestSize', values: ['s', 'l'] });
    expectMembersOfFields(spec, {
      breed: 'CreatePetRequest',
      size: 'CreatePetRequest',
      owner: 'CreatePetRequest',
      indoor: 'CreatePetRequestWithIndoor',
    });
  });

  it('gives a member of a body that a merge pass folds onto a component the field of that component', async () => {
    // The inline body has the name and the shape of the component `CreatePetRequest`: one model.
    const shape = object({ breed: { type: 'string' }, size: { type: 'string', enum: ['s', 'l'] } });
    const { spec, warnings } = await parse(
      petsDoc({
        openapi,
        schema: shape,
        groups: { pet: { dog: ['breed', 'size'] } },
        schemas: { CreatePetRequest: shape },
      }),
    );
    expect(spec.models.map((m) => m.name)).toEqual(['CreatePetRequest']);
    expectMembersOfFields(spec, { breed: 'CreatePetRequest', size: 'CreatePetRequest' });
    expect(groupWarnings(warnings)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Wrapper names
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g28: a wrapper name follows the types of the fields, OpenAPI %s', (openapi) => {
  const CAT_ONLY = object({ indoor: { type: 'boolean' } });
  const dogWith = (values: string[]) => object({ breed: { type: 'string' }, size: { type: 'string', enum: values } });
  /** `createPet` and `updatePet`, each with the group `pet` and with its own inline body. */
  const twoOperations = (create: unknown, update: unknown, groups: Groups) =>
    petsDoc({
      openapi,
      schema: create,
      groups,
      paths: {
        '/pets/{id}': {
          put: {
            operationId: 'updatePet',
            tags: ['Pets'],
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            ...extension(groups),
            requestBody: { content: { [JSON_TYPE]: { schema: update } } },
            responses: { 204: { description: 'Done' } },
          },
        },
      },
    });
  const wrapperNames = (spec: ApiSpec) =>
    ['createPet', 'updatePet'].map((name) => opNamed(spec, name).parameterGroups![0].wrapperName);

  it('keeps one wrapper name for two operations whose inline enums have the same values', async () => {
    const body = { oneOf: [dogWith(['s', 'l']), CAT_ONLY] };
    const { spec } = await parse(twoOperations(body, body, PET_GROUPS));
    expect(wrapperNames(spec)).toEqual(['pet', 'pet']);
    expect(showType(memberOf(spec, 'size', 'createPet').type)).toBe('enum CreatePetRequestSize');
    expect(showType(memberOf(spec, 'size', 'updatePet').type)).toBe('enum UpdatePetRequestSize');
    expect(typesThatTheSpecDoesNotHold(spec)).toEqual([]);
  });

  it('gives two operations a wrapper name each when their inline enums have other values', async () => {
    // On the base the two members were `enum Size`, an enum that the spec does not hold. The
    // parser compares such an enum by its name, so the two groups had one wrapper name, `pet`,
    // for two types.
    const { spec } = await parse(
      twoOperations(
        { oneOf: [dogWith(['s', 'l']), CAT_ONLY] },
        { oneOf: [dogWith(['xs', 'xl']), CAT_ONLY] },
        PET_GROUPS,
      ),
    );
    expect(wrapperNames(spec)).toEqual(['createPet_pet', 'updatePet_pet']);
    expect(typesThatTheSpecDoesNotHold(spec)).toEqual([]);
  });

  it('gives two operations a wrapper name each when their inline objects have other fields', async () => {
    // On the base the two members were the model `Owner`, which the spec does not hold: one
    // wrapper name for two types.
    const groups: Groups = { pet: { dog: ['owner'], cat: ['indoor'] } };
    const { spec, warnings } = await parse(
      twoOperations(
        { oneOf: [object({ owner: object({ id: { type: 'string' } }) }), CAT_ONLY] },
        { oneOf: [object({ owner: object({ phone: { type: 'integer' } }) }), CAT_ONLY] },
        groups,
      ),
    );
    expect(wrapperNames(spec)).toEqual(['createPet_pet', 'updatePet_pet']);
    expect(showType(memberOf(spec, 'owner', 'createPet').type)).toBe('CreatePetRequestOwner');
    expect(showType(memberOf(spec, 'owner', 'updatePet').type)).toBe('UpdatePetRequestOwner');
    expect(groupWarnings(warnings)).toEqual([]);
  });

  it('still gives two groups that share a wrapper name one nullability for a member', async () => {
    // This rule of `assignParameterGroupWrapperNames` does not change: `note` is nullable in
    // `createPet` only, so the member is not nullable in the two. The field stays nullable.
    const note = (nullable: boolean) =>
      object({
        note: !nullable
          ? { type: 'string' }
          : openapi === '3.0.3'
            ? { type: 'string', nullable: true }
            : { type: ['string', 'null'] },
      });
    const groups: Groups = { pet: { dog: ['note'], cat: ['indoor'] } };
    const { spec } = await parse(
      twoOperations({ oneOf: [note(true), CAT_ONLY] }, { oneOf: [note(false), CAT_ONLY] }, groups),
    );
    expect(wrapperNames(spec)).toEqual(['pet', 'pet']);
    expect(showType(memberOf(spec, 'note', 'createPet').type)).toBe('string');
    expect(showType(memberOf(spec, 'note', 'updatePet').type)).toBe('string');
    expect(showType(fieldOf(spec, 'CreatePetRequest', 'note')!.type)).toBe('string?');
    // Alone, the member has the type of its field, with the wrapper.
    const alone = await parse(petsDoc({ openapi, schema: { oneOf: [note(true), CAT_ONLY] }, groups }));
    expectMembersOfFields(alone.spec, { note: 'CreatePetRequest', indoor: 'CreatePetRequestWithIndoor' });
    expect(showType(memberOf(alone.spec, 'note').type)).toBe('string?');
  });
});

// ---------------------------------------------------------------------------
// The body that `requestBody` is read from
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g28: the body is the body that requestBody is read from, OpenAPI %s', (openapi) => {
  const JSON_BODY = { oneOf: [object(DOG), object(CAT)] };
  const FORM_BODY = {
    oneOf: [object({ breed: { type: 'integer' }, size: { type: 'boolean' } }), object({ indoor: { type: 'string' } })],
  };

  it('reads the fields of the JSON body beside a form body, in each order of the document', async () => {
    for (const content of [
      { [JSON_TYPE]: JSON_BODY, [FORM_TYPE]: FORM_BODY },
      { [FORM_TYPE]: FORM_BODY, [JSON_TYPE]: JSON_BODY },
    ]) {
      const { spec, warnings } = await parse(petsDoc({ openapi, content, groups: PET_GROUPS }));
      expect(showGroups(opNamed(spec))).toEqual([
        'pet (pet): dog { breed: string, size: enum CreatePetRequestWithIndoorSize } | cat { indoor: boolean }',
      ]);
      expectMembersOfFields(spec, {
        breed: 'CreatePetRequest',
        size: 'CreatePetRequestWithIndoor',
        indoor: 'CreatePetRequestWithIndoor',
      });
      expect(groupWarnings(warnings)).toEqual([]);
    }
  });

  it.each([FORM_TYPE, 'multipart/form-data', 'application/json; charset=utf-8', 'application/vnd.api+json'])(
    'reads the fields of a body under %s',
    async (mediaType) => {
      const { spec, warnings } = await parse(
        petsDoc({ openapi, content: { [mediaType]: FORM_BODY }, groups: PET_GROUPS }),
      );
      expect(showGroups(opNamed(spec))).toEqual([
        'pet (pet): dog { breed: integer, size: boolean } | cat { indoor: string }',
      ]);
      expectMembersOfFields(spec, {
        breed: 'CreatePetRequest',
        size: 'CreatePetRequest',
        indoor: 'CreatePetRequestWithIndoor',
      });
      expect(groupWarnings(warnings)).toEqual([]);
    },
  );

  it('gives each member a string, with a warning, when the parser reads no media type of the body', async () => {
    const { spec, warnings } = await parse(
      petsDoc({ openapi, content: { 'application/xml': JSON_BODY }, groups: PET_GROUPS }),
    );
    expect(opNamed(spec).requestBody).toBeUndefined();
    expectMembersOfFields(spec, { breed: null, size: null, indoor: null });
    expect(groupWarnings(warnings)).toEqual([
      '[oagen] Warning: x-mutually-exclusive-body-groups.pet.variants.dog references "breed" in createPet, but the request body has no field of that name. Falling back to type: string.',
      '[oagen] Warning: x-mutually-exclusive-body-groups.pet.variants.dog references "size" in createPet, but the request body has no field of that name. Falling back to type: string.',
      '[oagen] Warning: x-mutually-exclusive-body-groups.pet.variants.cat references "indoor" in createPet, but the request body has no field of that name. Falling back to type: string.',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The doc text and the limits of a member
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g28: the doc text and the limits of a member, OpenAPI %s', (openapi) => {
  const CAT_ONLY = object({ indoor: { type: 'boolean' } });

  it('gives a member the doc text of the field', async () => {
    const schemas = {
      Id: { type: 'string', description: 'An id.' },
      Owner: object({ n: { type: 'string' } }, { description: 'An owner.' }),
      Dog: object({
        id: ref('Id'),
        owner: { ...ref('Owner'), description: 'The owner of the dog.' },
        plain: { type: 'string', description: 'Plain text.' },
        bare: { type: 'string' },
      }),
      Cat: CAT_ONLY,
    };
    const groups: Groups = { pet: { dog: ['id', 'owner', 'plain', 'bare'], cat: ['indoor'] } };
    const { spec } = await parse(petsDoc({ openapi, schema: { oneOf: [ref('Dog'), ref('Cat')] }, groups, schemas }));
    expectMembersOfFields(spec, { id: 'Dog', owner: 'Dog', plain: 'Dog', bare: 'Dog', indoor: 'Cat' });
    // A field that is a `$ref` to a primitive component has the text of the component. On the
    // base the member read the property schema only, and had no text.
    expect(memberOf(spec, 'id').description).toBe('An id.');
    expect(memberOf(spec, 'plain').description).toBe('Plain text.');
    expect(memberOf(spec, 'bare').description).toBeUndefined();
    expect(memberOf(spec, 'owner').description).toBe(fieldOf(spec, 'Dog', 'owner')!.description);
  });

  it.each(['oneOf', 'anyOf'])(
    'gives a member whose field is a pointer into a component its limits: %s',
    async (keyword) => {
      const schemas = { Owner: object({ code: { type: 'string', maxLength: 4 } }) };
      const dog = object({
        code: { $ref: '#/components/schemas/Owner/properties/code' },
        name: { type: 'string', maxLength: 8 },
      });
      const groups: Groups = { pet: { dog: ['code', 'name'], cat: ['indoor'] } };
      const { spec, warnings } = await parse(
        petsDoc({ openapi, schema: { [keyword]: [dog, CAT_ONLY] }, groups, schemas }),
      );
      expectMembersOfFields(spec, {
        code: 'CreatePetRequest',
        name: 'CreatePetRequest',
        indoor: 'CreatePetRequestWithIndoor',
      });
      // As before for `oneOf`: the pass that settles the pointer gives the member the limits of
      // the type. On the base an `anyOf` body gave the member a `string` without limits.
      expect(memberOf(spec, 'code')).toEqual({
        name: 'code',
        type: { kind: 'primitive', type: 'string', constraints: { maxLength: 4 } },
        required: false,
        description: undefined,
        constraints: { maxLength: 4 },
      });
      // A member whose field is not a pointer has the limits in its type only, as before.
      expect(memberOf(spec, 'name')).toEqual({
        name: 'name',
        type: { kind: 'primitive', type: 'string', constraints: { maxLength: 8 } },
        required: false,
        description: undefined,
      });
      expect(warnings).toEqual([]);
    },
  );
});

// ---------------------------------------------------------------------------
// What does not change
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g28: what does not change, OpenAPI %s', (openapi) => {
  // The body that the WorkOS spec writes for a group. Each member is in one branch.
  const CREATE_USER = {
    allOf: [
      object({ email: { type: 'string' } }, { required: ['email'] }),
      {
        oneOf: [
          object({}),
          object({ password: { type: 'string' } }, { required: ['password'] }),
          object(
            {
              password_hash: { type: 'string' },
              password_hash_type: { type: 'string', enum: ['bcrypt', 'ssha256'] },
              salt: object({ at: { type: 'string' } }),
            },
            { required: ['password_hash', 'password_hash_type'] },
          ),
        ],
      },
    ],
  };
  const PASSWORD_GROUPS: Groups = {
    password: { plaintext: ['password'], hashed: ['password_hash', 'password_hash_type', 'salt'] },
  };

  it('keeps the types of the body that the WorkOS spec writes: a component with a oneOf member in an allOf', async () => {
    // The base named the inline enum and the inline object from the component
    // (`CreateUserPasswordHashType`, `CreateUserSalt`), and those are the names of the field.
    const { spec, warnings } = await parse(
      petsDoc({ openapi, schema: ref('CreateUser'), groups: PASSWORD_GROUPS, schemas: { CreateUser: CREATE_USER } }),
    );
    expect(showGroups(opNamed(spec))).toEqual([
      'password (password): plaintext { password: string } | hashed { password_hash: string, password_hash_type: enum CreateUserPasswordHashType, salt: CreateUserSalt }',
    ]);
    expectMembersOfFields(spec, {
      password: 'CreateUser',
      password_hash: 'CreateUser',
      password_hash_type: 'CreateUser',
      salt: 'CreateUser',
    });
    expect(groupWarnings(warnings)).toEqual([]);
  });

  it('gives the same body written inline the types of its model, where the base had no name for them', async () => {
    // On the base: `password_hash_type: enum PasswordHashType` and `salt: Salt`, with a warning
    // (`Unresolved model reference "Salt"`). The spec holds neither.
    const { spec, warnings } = await parse(petsDoc({ openapi, schema: CREATE_USER, groups: PASSWORD_GROUPS }));
    expect(showGroups(opNamed(spec))).toEqual([
      'password (password): plaintext { password: string } | hashed { password_hash: string, password_hash_type: enum CreatePetRequestPasswordHashType, salt: CreatePetRequestSalt }',
    ]);
    expectMembersOfFields(spec, {
      password: 'CreatePetRequest',
      password_hash: 'CreatePetRequest',
      password_hash_type: 'CreatePetRequest',
      salt: 'CreatePetRequest',
    });
    expect(groupWarnings(warnings)).toEqual([]);
  });

  it('keeps a group of parameters: its members are the parameter objects of the operation', async () => {
    const operation = {
      parameters: ['q', 'tag', 'breed'].map((name) => ({ name, in: 'query', schema: { type: 'string' } })),
      'x-mutually-exclusive-parameter-groups': {
        lookup: { optional: true, variants: { by_q: ['q'], by_tag: ['tag'] } },
      },
    };
    const { spec } = await parse(
      petsDoc({
        openapi,
        schema: { oneOf: [ref('Dog'), ref('Cat')] },
        groups: PET_GROUPS,
        schemas: REF_SCHEMAS,
        operation,
      }),
    );
    const op = opNamed(spec);
    expect(showGroups(op)).toEqual([
      'lookup (lookup): by_q { q: string } | by_tag { tag: string }',
      'pet (pet): dog { breed: string, size: enum CatSize } | cat { indoor: boolean }',
    ]);
    const [lookup, pet] = op.parameterGroups!;
    expect(lookup.variants[0].parameters[0]).toBe(op.queryParams.find((p) => p.name === 'q'));
    expect(lookup.variants[1].parameters[0]).toBe(op.queryParams.find((p) => p.name === 'tag'));
    // The member `breed` of the body group is not the query parameter `breed`.
    expect(op.queryParams.map((p) => p.name)).toEqual(['q', 'tag', 'breed']);
    expect(pet.variants[0].parameters[0]).not.toBe(op.queryParams.find((p) => p.name === 'breed'));
    expect(pet.variants[0].parameters[0].type).toEqual(fieldOf(spec, 'Dog', 'breed')!.type);
  });

  it('keeps optionalFields, the order of the members, and the error for a variant without a member', async () => {
    const doc = (variants: Record<string, unknown>, optionalFields?: Record<string, string[]>) => ({
      ...petsDoc({ openapi, schema: { oneOf: [ref('Dog'), ref('Cat')] }, groups: {}, schemas: REF_SCHEMAS }),
      paths: {
        '/pets': {
          post: {
            operationId: 'createPet',
            tags: ['Pets'],
            'x-mutually-exclusive-body-groups': { pet: { optional: true, variants, optionalFields } },
            requestBody: { content: { [JSON_TYPE]: { schema: { oneOf: [ref('Dog'), ref('Cat')] } } } },
            responses: { 204: { description: 'Done' } },
          },
        },
      },
    });
    const { spec } = await parse(doc({ dog: ['size', 'breed'], cat: ['indoor'] }, { dog: ['breed', 'ghost'] }));
    expect(opNamed(spec).parameterGroups).toEqual([
      {
        name: 'pet',
        kind: 'body',
        optional: true,
        wrapperName: 'pet',
        variants: [
          {
            name: 'dog',
            parameters: [
              {
                name: 'size',
                type: fieldOf(spec, 'Cat', 'size')!.type,
                required: false,
                description: 'The size of the cat.',
              },
              {
                name: 'breed',
                type: { kind: 'primitive', type: 'string' },
                required: false,
                description: 'The breed of the dog.',
              },
            ],
            optionalParameters: ['breed'],
          },
          {
            name: 'cat',
            parameters: [{ name: 'indoor', type: { kind: 'primitive', type: 'boolean' }, required: false }],
          },
        ],
      },
    ]);
    await expect(parse(doc({ dog: [] }))).rejects.toThrow(
      'Malformed x-mutually-exclusive-body-groups.pet.variants.dog in createPet: expected a non-empty array of parameter names.',
    );
  });

  it('types the members when the operation reader runs alone, and prints the warning in parseSpec only', async () => {
    const paths = petsDoc({
      openapi,
      schema: { anyOf: [object(DOG), object(CAT)] },
      groups: { pet: { dog: ['breed', 'size', 'ghost'], cat: ['indoor'] } },
    }).paths;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { services, inlineModels } = extractOperations(paths as never);
      const members = services[0].operations[0].parameterGroups![0].variants.flatMap((v) => v.parameters);
      const field = (model: string, name: string) =>
        inlineModels.find((m) => m.name === model)!.fields.find((f) => f.name === name)!;
      expect(members.map((m) => `${m.name}: ${showType(m.type)}`)).toEqual([
        'breed: string',
        'size: enum CreatePetRequestWithIndoorSize',
        'ghost: string',
        'indoor: boolean',
      ]);
      expect(members[1].type).toEqual(field('CreatePetRequestWithIndoor', 'size').type);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    const { warnings } = await parse({ openapi, info: { title: 'Pets', version: '1.0.0' }, paths });
    expect(groupWarnings(warnings)).toEqual([
      '[oagen] Warning: x-mutually-exclusive-body-groups.pet.variants.dog references "ghost" in createPet, but the request body has no field of that name. Falling back to type: string.',
    ]);
  });
});
