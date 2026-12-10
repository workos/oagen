import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import { walkTypeRef } from '../../src/ir/types.js';
import type { ApiSpec, Operation, ParameterGroup, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';

/**
 * Follow-up F11 (of #814): an operation without `x-public-client` is kept
 * through the marked variants of its `oneOf` body, and the run narrows the
 * body to those variants. The parser reads two more properties of the
 * operation from that body, and the run left them as the parser wrote them:
 *
 * 1. `parameterGroups`: the groups of `x-mutually-exclusive-body-groups`
 *    kept the members and the types of the variants that left.
 * 2. `bodyOwnedQueryParams`: a query parameter that a dropped body owned
 *    stayed there, and was in no list that an emitter sends.
 *
 * Now the two follow the narrowed body. A member of a body group stays only
 * when the body that `requestBody` is read from has a field of its name. A
 * query parameter goes back to `queryParams` when that body has no field of
 * its name.
 *
 * The oracle for the groups has two parts. The surface of a document has
 * the groups that the surface of the same document has when the unmarked
 * variants are deleted by hand from the body. And those groups are the
 * groups that the parser gives when the variants of a group that the body
 * cannot send are deleted by hand from the extension too.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const MULTIPART_TYPE = 'multipart/form-data';
const XML_TYPE = 'application/xml';
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const MARK = { 'x-public-client': true };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-f11-groups-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await parseSpec(file);
  } finally {
    warn.mockRestore();
  }
}

/**
 * The surface, with two checks that each case must pass: the run does not
 * change its input, and a second run over the result changes nothing.
 */
function narrow(
  input: ApiSpec,
  hints?: Record<string, OperationHint>,
  options: PublicClientOptions = {},
): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  const twice = toPublicClientSurface(once.spec, once.operationHints, options);
  expect(twice).toEqual(once);
  return once;
}

const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const oneOf = (...names: string[]) => ({ oneOf: names.map(schemaRef) });
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});

/** `schema` under a `nullable` wrapper, as each version writes one. */
const nullableOf = (schema: unknown, openapi: string) =>
  openapi === '3.0.3' ? { nullable: true, allOf: [schema] } : { oneOf: [schema, { type: 'null' }] };

/** The value of `x-mutually-exclusive-body-groups`: for each group, the members of each of its variants. */
type Groups = Record<
  string,
  { optional?: boolean; variants: Record<string, string[]>; optionalFields?: Record<string, string[]> }
>;
const extension = (groups: Groups | undefined) =>
  groups === undefined
    ? {}
    : {
        'x-mutually-exclusive-body-groups': Object.fromEntries(
          Object.entries(groups).map(([name, group]) => [name, { optional: false, ...group }]),
        ),
      };

/** The components of each document. `Dog` and `Puppy` carry `x-public-client: true`; `Cat` and `Bird` do not. */
const SCHEMAS: Record<string, unknown> = {
  Dog: object(
    {
      kind: { type: 'string', enum: ['dog'] },
      breed: { type: 'string', description: 'The breed of the dog.' },
      size: { type: 'string', enum: ['s', 'l'], description: 'The size of the dog.' },
      name: { type: 'string', description: 'The name of the dog.' },
      owner: object({ id: { type: 'string' } }),
      [SECRET]: { type: 'string' },
    },
    MARK,
  ),
  Puppy: object(
    {
      kind: { type: 'string', enum: ['puppy'] },
      breed: { type: 'string' },
      age: { type: 'integer' },
      name: { type: 'string', description: 'The name of the puppy.' },
      [SECRET]: { type: 'string' },
    },
    MARK,
  ),
  Cat: object({
    kind: { type: 'string', enum: ['cat'] },
    indoor: { type: 'boolean', description: 'An indoor cat.' },
    size: { type: 'integer' },
    name: { type: 'string', description: 'The name of the cat.' },
    owner: object({ phone: { type: 'string' } }),
    coat: { type: 'string', enum: ['short', 'long'] },
    [SECRET]: { type: 'string' },
  }),
  Bird: object({
    kind: { type: 'string', enum: ['bird'] },
    wingspan: { type: 'number' },
    indoor: { type: 'boolean' },
    name: { type: 'string' },
    [SECRET]: { type: 'string' },
  }),
  Pet: object({ id: { type: 'string' }, name: { type: 'string' } }),
};

interface PetsDoc {
  openapi: string;
  /** The schema of each media type of the body of `POST /pets`, in document order. */
  content: Record<string, unknown>;
  groups?: Groups;
  /** More keys of the Operation Object of `POST /pets`, more paths, and more components. */
  operation?: Record<string, unknown>;
  paths?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
  method?: string;
}

/** A document with one operation, `POST /pets` (`createPet`), that carries no mark. */
function petsDoc({ openapi, content, groups, operation, paths, schemas, method = 'post' }: PetsDoc) {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        [method]: {
          operationId: 'createPet',
          tags: ['Pets'],
          ...extension(groups),
          requestBody: {
            content: Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }])),
          },
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
      },
      ...paths,
    },
    components: { schemas: { ...SCHEMAS, ...schemas } },
  };
}

/** One more operation, with a JSON body. `mark` puts `x-public-client: true` on the operation itself. */
const sender = (
  route: string,
  operationId: string,
  schema: unknown,
  groups: Groups | undefined,
  mark = false,
  more: Record<string, unknown> = {},
) => ({
  [route]: {
    post: {
      operationId,
      tags: ['Pets'],
      ...(mark ? MARK : {}),
      ...extension(groups),
      requestBody: { content: { [JSON_TYPE]: { schema } } },
      responses: { 204: { description: 'Done' } },
      ...more,
    },
  },
});

const allOps = (spec: ApiSpec): Operation[] => spec.services.flatMap((s) => s.operations);
const opNamed = (spec: ApiSpec, name = 'createPet'): Operation => {
  const found = allOps(spec).find((o) => o.name === name);
  if (!found) throw new Error(`no operation ${name}`);
  return found;
};

function showType(type: TypeRef): string {
  if (type.kind === 'primitive') return type.type;
  if (type.kind === 'nullable') return `${showType(type.inner)} | null`;
  if (type.kind === 'enum') return `enum ${type.name}`;
  if (type.kind === 'model') return type.name;
  return type.kind;
}

/** One line for each group: its wrapper name, and each variant with its members and their types. */
const showGroups = (o: Operation): string[] =>
  (o.parameterGroups ?? []).map((group) => {
    const variants = group.variants.map((variant) => {
      const members = variant.parameters.map((p) => `${p.name}: ${showType(p.type)}`).join(', ');
      const optional = variant.optionalParameters ? `, optional ${variant.optionalParameters.join(' ')}` : '';
      return `${variant.name} { ${members}${optional} }`;
    });
    return `${group.name} (${group.wrapperName}): ${variants.join(' | ')}`;
  });

const names = (params: { name: string }[] | undefined): string[] => (params ?? []).map((p) => p.name);

/** The two lists of query parameters, as names. */
const queryLists = (o: Operation) => ({ query: names(o.queryParams), bodyOwned: names(o.bodyOwnedQueryParams) });

/**
 * `createPet` three times:
 *
 * - `surface`: on the surface of `doc`;
 * - `bodyOnly`: on the surface of `byHand` with the extension of `doc`. That is the document
 *   with the unmarked variants deleted by hand from the body, and nothing else changed;
 * - `parsed`: as the parser gives it for `byHand`, which has the extension changed by hand too.
 */
async function createPetOfEach(doc: PetsDoc, byHand: PetsDoc, hints?: Record<string, OperationHint>) {
  const surface = opNamed(narrow(await parse(petsDoc(doc)), hints).spec);
  const bodyOnly = opNamed(narrow(await parse(petsDoc({ ...byHand, groups: doc.groups })), hints).spec);
  const parsed = opNamed(await parse(petsDoc(byHand)));
  return { surface, bodyOnly, parsed };
}

/** The groups of the surface are those of the two documents by hand. */
function expectGroupsByHand({ surface, bodyOnly, parsed }: Awaited<ReturnType<typeof createPetOfEach>>): void {
  expect(surface.parameterGroups).toEqual(bodyOnly.parameterGroups);
  expect(surface.parameterGroups).toEqual(parsed.parameterGroups);
}

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f11: the document of the follow-up, OpenAPI %s', (openapi) => {
  const GROUPS: Groups = { pet: { variants: { dog: ['breed'], cat: ['indoor', 'coat'] } } };
  const BY_HAND: Groups = { pet: { variants: { dog: ['breed'] } } };

  it.each([
    ['one media type, an inline oneOf', { [JSON_TYPE]: oneOf('Dog', 'Cat') }, { [JSON_TYPE]: oneOf('Dog') }],
    [
      'two media types: the run drops the JSON body',
      { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Cat') },
      { [FORM_TYPE]: oneOf('Dog') },
    ],
  ])('keeps only the variant of the group that the narrowed body can send: %s', async (_name, content, byHand) => {
    const full = opNamed(await parse(petsDoc({ openapi, content, groups: GROUPS })));
    const each = await createPetOfEach(
      { openapi, content, groups: GROUPS },
      { openapi, content: byHand, groups: BY_HAND },
    );
    // The parser reads `cat` from the full body. Before the fix the surface kept it.
    expect(showGroups(full)).toContain(
      'pet (pet): dog { breed: string } | cat { indoor: boolean, coat: enum CatCoat }',
    );
    expect(showGroups(each.surface)).toEqual(['pet (pet): dog { breed: string }']);
    expectGroupsByHand(each);
  });

  it('gives the parser of the document by hand one more variant: a member that it finds in no branch', async () => {
    // The parser keeps a member that no branch of the body declares: it gives it the type
    // `string`, with a warning. So for the document with only the body changed by hand, the
    // parser still gives the variant `cat`. The surface of that document does not have it.
    const byHand = petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog') }, groups: GROUPS });
    const parsed = await parse(byHand);
    expect(showGroups(opNamed(parsed))).toEqual([
      'pet (pet): dog { breed: string } | cat { indoor: string, coat: string }',
    ]);
    expect(showGroups(opNamed(narrow(parsed).spec))).toEqual(['pet (pet): dog { breed: string }']);
  });

  it('gives the same groups for a body that is a $ref to a oneOf component', async () => {
    const each = await createPetOfEach(
      {
        openapi,
        content: { [JSON_TYPE]: schemaRef('DogOrCat') },
        groups: GROUPS,
        schemas: { DogOrCat: oneOf('Dog', 'Cat') },
      },
      {
        openapi,
        content: { [JSON_TYPE]: schemaRef('DogOrCat') },
        groups: BY_HAND,
        schemas: { DogOrCat: oneOf('Dog') },
      },
    );
    expect(showGroups(each.surface)).toEqual(['pet (pet): dog { breed: string }']);
    expectGroupsByHand(each);
  });

  it('gives an emitter no member whose type the run prunes', async () => {
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') }, groups: GROUPS }));
    const got: { models: string[]; enums: string[]; groups: ParameterGroup[] } = { models: [], enums: [], groups: [] };
    const emitter: Emitter = {
      language: 'test-lang',
      generateModels: (models) => {
        got.models.push(...models.map((m) => m.name));
        return [];
      },
      generateEnums: (enums) => {
        got.enums.push(...enums.map((e) => e.name));
        return [];
      },
      generateResources: (services) => {
        got.groups.push(...services.flatMap((s) => s.operations).flatMap((o) => o.parameterGroups ?? []));
        return [];
      },
      generateClient: () => [],
      generateErrors: () => [],
      generateTests: () => [],
      fileHeader: () => '# generated',
    };
    await generate(input, emitter, { namespace: 'Pets', outputDir: '/nonexistent', dryRun: true, publicClient: true });
    // The run prunes `Cat` and its enum `CatCoat`: no kept operation reaches them.
    expect(got.models).not.toContain('Cat');
    expect(got.enums).not.toContain('CatCoat');
    const referenced: string[] = [];
    for (const group of got.groups) {
      for (const member of group.variants.flatMap((v) => v.parameters)) {
        walkTypeRef(member.type, { model: (r) => referenced.push(r.name), enum: (r) => referenced.push(r.name) });
      }
    }
    // Before the fix, the member `coat` of the variant `cat` had the type `CatCoat`.
    expect(referenced).toEqual([]);
    expect(got.groups.map((g) => g.variants.map((v) => v.name))).toEqual([['dog']]);
  });

  it('keeps the groups of an operation marked as a whole, and of a body that the run does not narrow', async () => {
    const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };
    const marked = await parse(petsDoc({ openapi, content, groups: GROUPS, operation: MARK }));
    expect(opNamed(narrow(marked).spec).parameterGroups).toEqual(opNamed(marked).parameterGroups);
    expect(opNamed(narrow(marked).spec).parameterGroups).toBe(opNamed(marked).parameterGroups);
    // Each variant of the body carries the mark: the run narrows nothing.
    const allMarked = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: oneOf('Dog', 'Puppy') },
        groups: { pet: { variants: { dog: ['breed', 'size'], puppy: ['age'] } } },
      }),
    );
    expect(opNamed(narrow(allMarked).spec).parameterGroups).toBe(opNamed(allMarked).parameterGroups);
  });
});

// ---------------------------------------------------------------------------
// The oracle: the groups of the document changed by hand
// ---------------------------------------------------------------------------

interface OracleCase {
  name: string;
  /**
   * The document, and the same document changed by hand: the unmarked variants deleted from the
   * body, and the variants of a group that the body cannot send deleted from the extension. A
   * function gets the version.
   */
  doc: (openapi: string) => Omit<PetsDoc, 'openapi'>;
  byHand: (openapi: string) => Omit<PetsDoc, 'openapi'>;
}

const fixed =
  (doc: Omit<PetsDoc, 'openapi'>): OracleCase['doc'] =>
  () =>
    doc;

const ORACLE_CASES: OracleCase[] = [
  {
    name: 'the unmarked variant first in the oneOf',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Cat', 'Dog') },
      groups: { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } },
    }),
    byHand: fixed({ content: { [JSON_TYPE]: oneOf('Dog') }, groups: { pet: { variants: { dog: ['breed'] } } } }),
  },
  {
    name: 'the variants of the group in the other order',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Cat') },
      groups: { pet: { variants: { cat: ['indoor'], dog: ['breed'] } } },
    }),
    byHand: fixed({ content: { [JSON_TYPE]: oneOf('Dog') }, groups: { pet: { variants: { dog: ['breed'] } } } }),
  },
  {
    name: 'two marked variants and two unmarked variants',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Cat', 'Puppy', 'Bird', 'Dog') },
      groups: {
        pet: {
          optional: true,
          variants: { dog: ['breed', 'owner'], cat: ['indoor'], bird: ['wingspan'], puppy: ['age'] },
        },
      },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Puppy', 'Dog') },
      groups: { pet: { optional: true, variants: { dog: ['breed', 'owner'], puppy: ['age'] } } },
    }),
  },
  {
    name: 'a body under a nullable wrapper',
    doc: (openapi) => ({
      content: { [JSON_TYPE]: nullableOf(schemaRef('DogOrCat'), openapi) },
      groups: { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } },
      schemas: { DogOrCat: oneOf('Dog', 'Cat') },
    }),
    byHand: (openapi) => ({
      content: { [JSON_TYPE]: nullableOf(schemaRef('DogOrCat'), openapi) },
      groups: { pet: { variants: { dog: ['breed'] } } },
      schemas: { DogOrCat: oneOf('Dog') },
    }),
  },
  {
    name: 'a oneOf component with a discriminator and a mapping',
    doc: fixed({
      content: { [JSON_TYPE]: schemaRef('DogOrCat') },
      groups: { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } },
      schemas: {
        DogOrCat: {
          ...oneOf('Dog', 'Cat'),
          discriminator: {
            propertyName: 'kind',
            mapping: { dog: '#/components/schemas/Dog', cat: '#/components/schemas/Cat' },
          },
        },
      },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: schemaRef('DogOrCat') },
      groups: { pet: { variants: { dog: ['breed'] } } },
      schemas: {
        DogOrCat: {
          ...oneOf('Dog'),
          discriminator: { propertyName: 'kind', mapping: { dog: '#/components/schemas/Dog' } },
        },
      },
    }),
  },
  {
    // `size` and `name` are in `Dog` and in `Cat`. The parser reads a member from the last
    // variant that declares it: `Cat`. By hand that variant is `Dog`.
    name: 'a member that the variant that leaves declares last: the type and the text of the variant that stays',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Cat') },
      groups: { pet: { variants: { sized: ['size'], named: ['name', 'owner'] } } },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { sized: ['size'], named: ['name', 'owner'] } } },
    }),
  },
  {
    name: 'a member that the variant that stays declares last: as written',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Cat', 'Dog') },
      groups: { pet: { variants: { sized: ['size'], named: ['name', 'owner'] } } },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { sized: ['size'], named: ['name', 'owner'] } } },
    }),
  },
  {
    name: 'a member that two variants that stay declare: the last of them',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Puppy', 'Cat') },
      groups: { pet: { variants: { named: ['name', 'breed'], cat: ['indoor'] } } },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Puppy') },
      groups: { pet: { variants: { named: ['name', 'breed'] } } },
    }),
  },
  {
    // `indoor` is needed by `dog` and optional in `both`; `wingspan` is optional in `both`.
    name: 'optionalFields: an optional member leaves alone, and a needed member takes its variant',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Cat', 'Bird') },
      groups: {
        pet: {
          variants: { dog: ['breed', 'indoor'], named: ['name', 'indoor', 'wingspan'], sized: ['size', 'breed'] },
          optionalFields: { named: ['indoor', 'wingspan'], sized: ['breed'] },
        },
      },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog') },
      groups: {
        pet: { variants: { named: ['name'], sized: ['size', 'breed'] }, optionalFields: { sized: ['breed'] } },
      },
    }),
  },
  {
    // No variant of the body declares `ghost`: the parser gives it the type `string`, with a
    // warning. The narrowed body cannot send it.
    name: 'a member that no variant of the body declares leaves, with each variant of the group that needs it',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Cat') },
      groups: {
        pet: {
          variants: { dog: ['breed'], odd: ['breed', 'ghost'], nobody: ['ghost'], named: ['name', 'ghost'] },
          optionalFields: { named: ['ghost'] },
        },
      },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { dog: ['breed'], named: ['name'] } } },
    }),
  },
  {
    // Each variant of the body carries the mark, so the run does not narrow the body. The group
    // still names a field that no variant has.
    name: 'a body with marked variants only: a member that no variant declares leaves too',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Puppy') },
      groups: { pet: { variants: { dog: ['breed', 'size'], puppy: ['age'], cat: ['indoor'] } } },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Puppy') },
      groups: { pet: { variants: { dog: ['breed', 'size'], puppy: ['age'] } } },
    }),
  },
  {
    name: 'two groups: one stays in part, and one leaves',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Cat') },
      groups: {
        pet: { variants: { dog: ['breed'], cat: ['indoor'] } },
        cats: { optional: true, variants: { indoor: ['indoor'], coat: ['coat'] } },
        detail: { optional: true, variants: { sized: ['size'], named: ['name'] } },
      },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog') },
      groups: {
        pet: { variants: { dog: ['breed'] } },
        detail: { optional: true, variants: { sized: ['size'], named: ['name'] } },
      },
    }),
  },
  {
    name: 'each variant of each group needs a field of a variant that leaves: no group',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Cat', 'Bird') },
      groups: { pet: { variants: { cat: ['indoor'], bird: ['wingspan'] } } },
    }),
    byHand: fixed({ content: { [JSON_TYPE]: oneOf('Dog') } }),
  },
  {
    name: 'a form body alone',
    doc: fixed({
      content: { [FORM_TYPE]: oneOf('Dog', 'Cat') },
      groups: { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } },
    }),
    byHand: fixed({ content: { [FORM_TYPE]: oneOf('Dog') }, groups: { pet: { variants: { dog: ['breed'] } } } }),
  },
  {
    // The parser reads the members from the JSON body, which does not declare `breed`: a
    // `string`, with a warning. By hand it reads them from the form body.
    name: 'the run drops the JSON body: the members are those of the form body',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') },
      groups: { pet: { variants: { dog: ['breed', 'size'], cat: ['indoor'], bird: ['wingspan'], named: ['name'] } } },
    }),
    byHand: fixed({
      content: { [FORM_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { dog: ['breed', 'size'], named: ['name'] } } },
    }),
  },
  {
    name: 'the same, with the form body first in the document',
    doc: fixed({
      content: { [FORM_TYPE]: oneOf('Dog', 'Bird'), [JSON_TYPE]: oneOf('Cat', 'Bird') },
      groups: { pet: { variants: { dog: ['breed', 'size'], cat: ['indoor'], bird: ['wingspan'], named: ['name'] } } },
    }),
    byHand: fixed({
      content: { [FORM_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { dog: ['breed', 'size'], named: ['name'] } } },
    }),
  },
  {
    // The parser reads the groups from the JSON body, and the JSON body stays. `Puppy` is a
    // variant of the form body only, so the body that `requestBody` is read from has no `age`.
    name: 'the JSON body and the form body stay: the members are those of the JSON body',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Cat'), [FORM_TYPE]: oneOf('Puppy', 'Bird') },
      groups: { pet: { variants: { dog: ['breed', 'size'], cat: ['indoor'], puppy: ['age'], named: ['name'] } } },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog'), [FORM_TYPE]: oneOf('Puppy') },
      groups: { pet: { variants: { dog: ['breed', 'size'], named: ['name'] } } },
    }),
  },
  {
    // The JSON body `Pet` is not a union, and it has the fields `id` and `name`. The parser reads
    // no member from a body without a `oneOf`: each member is a `string`.
    name: 'a JSON body that is not a union stays requestBody: a member stays when that body has the field',
    doc: fixed({
      content: { [JSON_TYPE]: schemaRef('Pet'), [FORM_TYPE]: oneOf('Dog', 'Cat') },
      groups: { pet: { variants: { dog: ['breed'], cat: ['indoor'], pet: ['id'], named: ['name', 'breed'] } } },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: schemaRef('Pet'), [FORM_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { pet: ['id'] } } },
    }),
  },
  {
    // The parser reads the multipart body before the form body, and it is not a union.
    name: 'the run drops the JSON body, and a multipart body that is not a union is read',
    doc: fixed({
      content: {
        [JSON_TYPE]: oneOf('Cat', 'Bird'),
        [MULTIPART_TYPE]: schemaRef('Pet'),
        [FORM_TYPE]: oneOf('Dog', 'Cat'),
      },
      groups: { pet: { variants: { dog: ['breed'], cat: ['indoor'], pet: ['id'] } } },
    }),
    byHand: fixed({
      content: { [MULTIPART_TYPE]: schemaRef('Pet'), [FORM_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { pet: ['id'] } } },
    }),
  },
  {
    // The parser reads no media type that stays. The operation has no `requestBody`, so no body
    // has a field of a group.
    name: 'the run drops the JSON body, and the parser reads no media type that stays: no group',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Cat', 'Bird'), [XML_TYPE]: oneOf('Dog', 'Cat') },
      groups: { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } },
    }),
    byHand: fixed({ content: { [XML_TYPE]: oneOf('Dog') } }),
  },
  {
    // An `allOf` with a `oneOf` member is one model, not a union: the body that WorkOS writes for
    // a group. It has the fields of each branch, so each member stays, as the parser typed it.
    name: 'a JSON body that is an allOf with a oneOf member stays requestBody: its groups stay',
    doc: fixed({
      content: { [JSON_TYPE]: schemaRef('NewUser'), [FORM_TYPE]: oneOf('Dog', 'Cat') },
      groups: {
        password: {
          optional: true,
          variants: { plaintext: ['password'], hashed: ['password_hash', 'password_hash_type'] },
        },
      },
      schemas: {
        NewUser: {
          allOf: [
            schemaRef('Pet'),
            {
              oneOf: [
                object({ password: { type: 'string' } }),
                object({ password_hash: { type: 'string' }, password_hash_type: { type: 'string', enum: ['bcrypt'] } }),
              ],
            },
          ],
        },
      },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: schemaRef('NewUser'), [FORM_TYPE]: oneOf('Dog') },
      groups: {
        password: {
          optional: true,
          variants: { plaintext: ['password'], hashed: ['password_hash', 'password_hash_type'] },
        },
      },
      schemas: {
        NewUser: {
          allOf: [
            schemaRef('Pet'),
            {
              oneOf: [
                object({ password: { type: 'string' } }),
                object({ password_hash: { type: 'string' }, password_hash_type: { type: 'string', enum: ['bcrypt'] } }),
              ],
            },
          ],
        },
      },
    }),
  },
  {
    // The parser reads the members of a group from the fields of each variant of an `anyOf` body,
    // as for `oneOf` (#g28). `Cat` declares `size` last and leaves: `size` gets the type of `Dog`.
    name: 'an anyOf body: a member of a variant that leaves leaves, and each other member has the type of the variant that stays',
    doc: fixed({
      content: { [JSON_TYPE]: { anyOf: [schemaRef('Dog'), schemaRef('Cat')] } },
      groups: { pet: { variants: { dog: ['breed', 'size'], cat: ['indoor'], named: ['name'] } } },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: { anyOf: [schemaRef('Dog')] } },
      groups: { pet: { variants: { dog: ['breed', 'size'], named: ['name'] } } },
    }),
  },
  {
    // `Swimmer` is a union component without the mark: it leaves with its variants.
    name: 'a variant that is a union component leaves: the fields of its variants leave',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Swimmer') },
      groups: { pet: { variants: { dog: ['breed'], fish: ['fins'], eel: ['volts'] } } },
      schemas: {
        Swimmer: oneOf('Fish', 'Eel'),
        Fish: object({ fins: { type: 'integer' } }, MARK),
        Eel: object({ volts: { type: 'integer' } }),
      },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { dog: ['breed'] } } },
      schemas: {
        Swimmer: oneOf('Fish', 'Eel'),
        Fish: object({ fins: { type: 'integer' } }, MARK),
        Eel: object({ volts: { type: 'integer' } }),
      },
    }),
  },
  {
    // With the mark, `Swimmer` stays as written, with each of its variants.
    name: 'a variant that is a union component stays: the fields of each of its variants stay',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Swimmer', 'Cat') },
      groups: { pet: { variants: { dog: ['breed'], fish: ['fins'], eel: ['volts'], cat: ['indoor'] } } },
      schemas: {
        Swimmer: { ...oneOf('Fish', 'Eel'), ...MARK },
        Fish: object({ fins: { type: 'integer' } }),
        Eel: object({ volts: { type: 'integer' } }),
      },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Swimmer') },
      groups: { pet: { variants: { dog: ['breed'], fish: ['fins'], eel: ['volts'] } } },
      schemas: {
        Swimmer: { ...oneOf('Fish', 'Eel'), ...MARK },
        Fish: object({ fins: { type: 'integer' } }),
        Eel: object({ volts: { type: 'integer' } }),
      },
    }),
  },
  {
    // The parser does not read a property that a variant has through `allOf`: a `string`, with a
    // warning. The run reads the fields of the model, so the members of `Kitten` leave.
    name: 'the variant that leaves has its fields through allOf',
    doc: fixed({
      content: { [JSON_TYPE]: oneOf('Dog', 'Kitten') },
      groups: { pet: { variants: { dog: ['breed'], kitten: ['indoor', 'weeks'] } } },
      schemas: { Kitten: { allOf: [schemaRef('Cat'), object({ weeks: { type: 'integer' } })] } },
    }),
    byHand: fixed({
      content: { [JSON_TYPE]: oneOf('Dog') },
      groups: { pet: { variants: { dog: ['breed'] } } },
      schemas: { Kitten: { allOf: [schemaRef('Cat'), object({ weeks: { type: 'integer' } })] } },
    }),
  },
];

describe.each(VERSIONS)('#f11: the groups are those of the document changed by hand, OpenAPI %s', (openapi) => {
  it.each(ORACLE_CASES)('$name', async ({ doc, byHand }) => {
    expectGroupsByHand(await createPetOfEach({ openapi, ...doc(openapi) }, { openapi, ...byHand(openapi) }));
    // The same with hints that carry `split`, `defaults` and `inferFromClient`: no hint names a group.
    const hints: Record<string, OperationHint> = {
      'POST /pets': {
        split: [
          { name: 'create_dog', targetVariant: 'Dog', defaults: { kind: 'dog' }, exposedParams: ['breed'] },
          { name: 'create_cat', targetVariant: 'Cat', defaults: { kind: 'cat' }, exposedParams: ['indoor'] },
        ],
        defaults: { name: 'x' },
        inferFromClient: [SECRET],
      },
    };
    expectGroupsByHand(await createPetOfEach({ openapi, ...doc(openapi) }, { openapi, ...byHand(openapi) }, hints));
  });

  it('gives each case these groups', async () => {
    const lines: Record<string, string[]> = {};
    for (const { name, doc } of ORACLE_CASES) {
      lines[name] = showGroups(opNamed(narrow(await parse(petsDoc({ openapi, ...doc(openapi) }))).spec));
    }
    expect(lines).toMatchInlineSnapshot(`
      {
        "a JSON body that is an allOf with a oneOf member stays requestBody: its groups stay": [
          "password (password): plaintext { password: string } | hashed { password_hash: string, password_hash_type: literal }",
        ],
        "a JSON body that is not a union stays requestBody: a member stays when that body has the field": [
          "pet (pet): pet { id: string }",
        ],
        "a body under a nullable wrapper": [
          "pet (pet): dog { breed: string }",
        ],
        "a body with marked variants only: a member that no variant declares leaves too": [
          "pet (pet): dog { breed: string, size: enum DogSize } | puppy { age: integer }",
        ],
        "a form body alone": [
          "pet (pet): dog { breed: string }",
        ],
        "a member that no variant of the body declares leaves, with each variant of the group that needs it": [
          "pet (pet): dog { breed: string } | named { name: string }",
        ],
        "a member that the variant that leaves declares last: the type and the text of the variant that stays": [
          "pet (pet): sized { size: enum DogSize } | named { name: string, owner: DogOwner }",
        ],
        "a member that the variant that stays declares last: as written": [
          "pet (pet): sized { size: enum DogSize } | named { name: string, owner: DogOwner }",
        ],
        "a member that two variants that stay declare: the last of them": [
          "pet (pet): named { name: string, breed: string }",
        ],
        "a oneOf component with a discriminator and a mapping": [
          "pet (pet): dog { breed: string }",
        ],
        "a variant that is a union component leaves: the fields of its variants leave": [
          "pet (pet): dog { breed: string }",
        ],
        "a variant that is a union component stays: the fields of each of its variants stay": [
          "pet (pet): dog { breed: string } | fish { fins: integer } | eel { volts: integer }",
        ],
        "an anyOf body: a member of a variant that leaves leaves, and each other member has the type of the variant that stays": [
          "pet (pet): dog { breed: string, size: enum DogSize } | named { name: string }",
        ],
        "each variant of each group needs a field of a variant that leaves: no group": [],
        "optionalFields: an optional member leaves alone, and a needed member takes its variant": [
          "pet (pet): named { name: string } | sized { size: enum DogSize, breed: string, optional breed }",
        ],
        "the JSON body and the form body stay: the members are those of the JSON body": [
          "pet (pet): dog { breed: string, size: enum DogSize } | named { name: string }",
        ],
        "the run drops the JSON body, and a multipart body that is not a union is read": [
          "pet (pet): pet { id: string }",
        ],
        "the run drops the JSON body, and the parser reads no media type that stays: no group": [],
        "the run drops the JSON body: the members are those of the form body": [
          "pet (pet): dog { breed: string, size: enum DogSize } | named { name: string }",
        ],
        "the same, with the form body first in the document": [
          "pet (pet): dog { breed: string, size: enum DogSize } | named { name: string }",
        ],
        "the unmarked variant first in the oneOf": [
          "pet (pet): dog { breed: string }",
        ],
        "the variant that leaves has its fields through allOf": [
          "pet (pet): dog { breed: string }",
        ],
        "the variants of the group in the other order": [
          "pet (pet): dog { breed: string }",
        ],
        "two groups: one stays in part, and one leaves": [
          "pet (pet): dog { breed: string }",
          "detail (detail): sized { size: enum DogSize } | named { name: string }",
        ],
        "two marked variants and two unmarked variants": [
          "pet (pet): dog { breed: string, owner: DogOwner } | puppy { age: integer }",
        ],
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// The members
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f11: the members of a group that stays, OpenAPI %s', (openapi) => {
  const memberOf = (o: Operation, variant: string, member: string) => {
    const found = o.parameterGroups?.flatMap((g) => g.variants).find((v) => v.name === variant);
    return found?.parameters.find((p) => p.name === member);
  };

  it('gives a member the type and the doc text of the last variant that stays', async () => {
    const doc: PetsDoc = {
      openapi,
      content: { [JSON_TYPE]: oneOf('Dog', 'Cat') },
      groups: { pet: { variants: { sized: ['size'], named: ['name'] } } },
    };
    const input = await parse(petsDoc(doc));
    // The parser reads `Cat` last.
    expect(memberOf(opNamed(input), 'sized', 'size')).toEqual({
      name: 'size',
      type: { kind: 'primitive', type: 'integer' },
      required: false,
      description: undefined,
    });
    expect(memberOf(opNamed(input), 'named', 'name')?.description).toBe('The name of the cat.');
    const kept = opNamed(narrow(input).spec);
    expect(memberOf(kept, 'sized', 'size')).toEqual({
      name: 'size',
      type: { kind: 'enum', name: 'DogSize', values: ['s', 'l'] },
      required: false,
      description: 'The size of the dog.',
    });
    // The type of `name` is the same in the two variants. Only the doc text follows `Dog`.
    expect(memberOf(kept, 'named', 'name')).toEqual({
      name: 'name',
      type: { kind: 'primitive', type: 'string' },
      required: false,
      description: 'The name of the dog.',
    });
  });

  it('keeps the object of a member, of a variant and of a group that it does not change', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: oneOf('Cat', 'Dog') },
        groups: {
          pet: { variants: { dog: ['breed', 'size'], cat: ['indoor'] } },
          detail: { optional: true, variants: { sized: ['size'], named: ['name'] } },
        },
      }),
    );
    const [pet, detail] = opNamed(input).parameterGroups!;
    const [keptPet, keptDetail] = opNamed(narrow(input).spec).parameterGroups!;
    // `Dog` is the last variant in the document, so the parser read each member that stays from it.
    expect(keptDetail).toBe(detail);
    expect(keptPet).not.toBe(pet);
    expect(keptPet.variants).toEqual([pet.variants[0]]);
    expect(keptPet.variants[0]).toBe(pet.variants[0]);
    expect(keptPet).toEqual({ ...pet, variants: [pet.variants[0]] });
  });

  it('removes `optionalParameters` with its last name, and `parameterGroups` with its last group', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: oneOf('Dog', 'Cat') },
        groups: {
          pet: {
            optional: true,
            variants: { named: ['name', 'indoor'], sized: ['size', 'breed', 'coat'] },
            optionalFields: { named: ['indoor'], sized: ['breed', 'coat'] },
          },
        },
      }),
    );
    expect(showGroups(opNamed(input))).toEqual([
      'pet (pet): named { name: string, indoor: boolean, optional indoor } | sized { size: integer, breed: string, coat: enum CatCoat, optional breed coat }',
    ]);
    const kept = opNamed(narrow(input).spec);
    expect(showGroups(kept)).toEqual([
      'pet (pet): named { name: string } | sized { size: enum DogSize, breed: string, optional breed }',
    ]);
    expect(kept.parameterGroups![0].optional).toBe(true);
    expect(Object.keys(kept.parameterGroups![0].variants[0])).toEqual(['name', 'parameters']);
    // No group stays: the key has no value, as in an operation that declares no group.
    const none = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: oneOf('Dog', 'Cat') },
        groups: { pet: { variants: { cat: ['indoor'] } } },
      }),
    );
    expect(opNamed(none).parameterGroups).toHaveLength(1);
    expect(opNamed(narrow(none).spec).parameterGroups).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// A group of parameters
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f11: a group of x-mutually-exclusive-parameter-groups, OpenAPI %s', (openapi) => {
  // `indoor` and `breed` are query parameters, and fields of `Cat` and of `Dog` too.
  const operation = {
    parameters: [
      { name: 'indoor', in: 'query', schema: { type: 'boolean' } },
      { name: 'breed', in: 'query', schema: { type: 'string' } },
      { name: 'limit', in: 'query', schema: { type: 'integer' } },
    ],
    'x-mutually-exclusive-parameter-groups': {
      lookup: { optional: true, variants: { by_indoor: ['indoor'], by_breed: ['breed', 'limit'] } },
    },
  };
  const doc = (variants: string[], groups: Groups): PetsDoc => ({
    openapi,
    content: { [JSON_TYPE]: oneOf(...variants) },
    groups,
    operation,
  });

  it('stays as written beside a body group that the run narrows', async () => {
    const input = await parse(petsDoc(doc(['Dog', 'Cat'], { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } })));
    const kept = opNamed(narrow(input).spec);
    expect(showGroups(kept)).toEqual([
      'lookup (lookup): by_indoor { indoor: boolean } | by_breed { breed: string, limit: integer }',
      'pet (pet): dog { breed: string }',
    ]);
    // The group is the object of the document, and its members are the parameters of the operation.
    expect(kept.parameterGroups![0]).toBe(opNamed(input).parameterGroups![0]);
    expect(kept.queryParams).toContain(kept.parameterGroups![0].variants[0].parameters[0]);
    expect(kept.queryParams).toContain(kept.parameterGroups![0].variants[1].parameters[0]);
    // `Dog` declares `breed`, so the narrowed body has a field of that name. The parser keeps a
    // parameter of a group in `queryParams`, and the run moves no parameter out of that list.
    expect(queryLists(kept)).toEqual({ query: ['indoor', 'breed', 'limit'], bodyOwned: [] });
    const byHand = opNamed(await parse(petsDoc(doc(['Dog'], { pet: { variants: { dog: ['breed'] } } }))));
    expect(kept.parameterGroups).toEqual(byHand.parameterGroups);
    expect(JSON.stringify(kept.parameterGroups)).toBe(JSON.stringify(byHand.parameterGroups));
    expect(queryLists(kept)).toEqual(queryLists(byHand));
  });

  it('loses a member that is a parameter with an omitted name, since follow-up G02', async () => {
    const secret = {
      parameters: [
        { name: SECRET, in: 'query', schema: { type: 'string' } },
        { name: 'q', in: 'query', schema: { type: 'string' } },
      ],
      'x-mutually-exclusive-parameter-groups': { auth: { optional: true, variants: { key: [SECRET], open: ['q'] } } },
    };
    const input = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: oneOf('Dog', 'Cat') },
        groups: { pet: { variants: { dog: ['breed', SECRET], cat: ['indoor'] } } },
        operation: secret,
      }),
    );
    // Before follow-up G02 the group and the list kept `secret`: `key { secret: string }` and
    // `[secret, q]`. The parameter leaves the operation now, so the variant `key` has no member
    // and leaves. Without `omitFields` the group is the object of the document.
    expect(opNamed(narrow(input).spec).parameterGroups![0]).toBe(opNamed(input).parameterGroups![0]);
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(showGroups(kept)).toEqual(['auth (auth): open { q: string }', 'pet (pet): dog { breed: string }']);
    expect(names(kept.queryParams)).toEqual(['q']);
    // The member that stays is the parameter of the operation.
    expect(kept.parameterGroups![0].variants[0].parameters[0]).toBe(kept.queryParams[0]);
  });
});

// ---------------------------------------------------------------------------
// Wrapper names
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f11: the wrapper name of a group that the run changes, OpenAPI %s', (openapi) => {
  const GROUPS: Groups = { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } };
  const BY_HAND: Groups = { pet: { variants: { dog: ['breed'] } } };
  const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };

  /** Each group of each operation of the surface: one wrapper name has one list of variants. */
  const expectOneShapeForEachName = (spec: ApiSpec): void => {
    const shapes = new Map<string, string>();
    for (const group of allOps(spec).flatMap((o) => o.parameterGroups ?? [])) {
      const shape = JSON.stringify(group.variants.map((v) => [v.name, v.parameters.map((p) => [p.name, p.type])]));
      const key = group.wrapperName ?? group.name;
      expect(shapes.get(key) ?? shape).toBe(shape);
      shapes.set(key, shape);
    }
  };
  const groupLines = (spec: ApiSpec): Record<string, string[]> =>
    Object.fromEntries(allOps(spec).map((o) => [o.name, showGroups(o)]));

  it('keeps the name when no other group of the surface has it', async () => {
    const { spec } = narrow(await parse(petsDoc({ openapi, content, groups: GROUPS })));
    expect(groupLines(spec)).toEqual({ createPet: ['pet (pet): dog { breed: string }'] });
  });

  it('gets <operation>_<group> beside the group of an operation marked as a whole, which keeps its name', async () => {
    const paths = sender('/pets/import', 'importPet', oneOf('Dog', 'Cat'), GROUPS, true);
    const input = await parse(petsDoc({ openapi, content, groups: GROUPS, paths }));
    // The parser gives the two groups one wrapper name: they have the same members.
    expect(groupLines(input)).toEqual({
      createPet: ['pet (pet): dog { breed: string } | cat { indoor: boolean }'],
      importPet: ['pet (pet): dog { breed: string } | cat { indoor: boolean }'],
    });
    const { spec } = narrow(input);
    expect(groupLines(spec)).toEqual({
      createPet: ['pet (createPet_pet): dog { breed: string }'],
      importPet: ['pet (pet): dog { breed: string } | cat { indoor: boolean }'],
    });
    expect(opNamed(spec, 'importPet').parameterGroups).toBe(opNamed(input, 'importPet').parameterGroups);
    expectOneShapeForEachName(spec);
    // The document by hand gives the group of `createPet` the same name.
    const byHand = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog') }, groups: BY_HAND, paths }));
    expect(opNamed(spec).parameterGroups).toEqual(opNamed(byHand).parameterGroups);
    expect(JSON.stringify(opNamed(spec).parameterGroups)).toBe(JSON.stringify(opNamed(byHand).parameterGroups));
  });

  it('keeps one name for two operations kept through their variants that get the same changes', async () => {
    const paths = sender('/pets/drafts', 'draftPet', oneOf('Dog', 'Cat'), GROUPS);
    const { spec } = narrow(await parse(petsDoc({ openapi, content, groups: GROUPS, paths })));
    expect(groupLines(spec)).toEqual({
      createPet: ['pet (pet): dog { breed: string }'],
      draftPet: ['pet (pet): dog { breed: string }'],
    });
    const byHand = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: oneOf('Dog') },
        groups: BY_HAND,
        paths: sender('/pets/drafts', 'draftPet', oneOf('Dog'), BY_HAND),
      }),
    );
    expect(groupLines(spec)).toEqual(groupLines(byHand));
  });

  // `Hamster` carries the mark and declares `indoor`, as `Cat` does. `Fish` does not carry it.
  const schemas = {
    Hamster: object({ indoor: { type: 'boolean' } }, MARK),
    Fish: object({ fins: { type: 'integer' } }),
  };
  const HOME: Groups = { pet: { variants: { dog: ['breed'], home: ['indoor'], sea: ['fins'] } } };

  it('gets a name of its own when another narrowed operation keeps a variant that it loses', async () => {
    // The two bodies give the groups the same members. `draftPet` keeps `home` through `Hamster`.
    const doc = (first: string[], second: string[], groups: [Groups, Groups]): PetsDoc => ({
      openapi,
      content: { [JSON_TYPE]: oneOf(...first) },
      groups: groups[0],
      schemas,
      paths: sender('/pets/drafts', 'draftPet', oneOf(...second), groups[1]),
    });
    const input = await parse(petsDoc(doc(['Dog', 'Cat', 'Fish'], ['Dog', 'Cat', 'Fish', 'Hamster'], [HOME, HOME])));
    expect(allOps(input).map((o) => o.parameterGroups![0].wrapperName)).toEqual(['pet', 'pet']);
    const { spec } = narrow(input);
    expect(groupLines(spec)).toEqual({
      createPet: ['pet (createPet_pet): dog { breed: string }'],
      draftPet: ['pet (draftPet_pet): dog { breed: string } | home { indoor: boolean }'],
    });
    expectOneShapeForEachName(spec);
    const byHand = await parse(
      petsDoc(
        doc(
          ['Dog'],
          ['Dog', 'Hamster'],
          [{ pet: { variants: { dog: ['breed'] } } }, { pet: { variants: { dog: ['breed'], home: ['indoor'] } } }],
        ),
      ),
    );
    expect(groupLines(spec)).toEqual(groupLines(byHand));
  });

  it('gets a name of its own beside a group of a narrowed operation that the run does not change', async () => {
    // `draftPet` sends `Dog` and `Hamster` only: each variant carries the mark, and its group stays.
    const groups: Groups = { pet: { variants: { dog: ['breed'], home: ['indoor'] } } };
    const input = await parse(
      petsDoc({
        openapi,
        content,
        groups,
        schemas,
        paths: sender('/pets/drafts', 'draftPet', oneOf('Dog', 'Hamster'), groups),
      }),
    );
    expect(allOps(input).map((o) => o.parameterGroups![0].wrapperName)).toEqual(['pet', 'pet']);
    const { spec } = narrow(input);
    expect(groupLines(spec)).toEqual({
      createPet: ['pet (createPet_pet): dog { breed: string }'],
      draftPet: ['pet (pet): dog { breed: string } | home { indoor: boolean }'],
    });
    expect(opNamed(spec, 'draftPet').parameterGroups).toBe(opNamed(input, 'draftPet').parameterGroups);
    expectOneShapeForEachName(spec);
  });

  it('gets a number when a group of the surface has the name <operation>_<group> already', async () => {
    const taken: Groups = { ...GROUPS, createPet_pet: { optional: true, variants: { other: ['size'] } } };
    const paths = sender('/pets/import', 'importPet', oneOf('Dog', 'Cat'), taken, true);
    const { spec } = narrow(await parse(petsDoc({ openapi, content, groups: GROUPS, paths })));
    expect(groupLines(spec)).toEqual({
      createPet: ['pet (createPet_pet_2): dog { breed: string }'],
      importPet: [
        'pet (pet): dog { breed: string } | cat { indoor: boolean }',
        'createPet_pet (createPet_pet): other { size: integer }',
      ],
    });
    expectOneShapeForEachName(spec);
  });

  // A group of parameters with the members of the body group `pet: { dog: [breed, secret] }`.
  const searchPets = (more: Record<string, unknown> = {}) => ({
    '/pets/search': {
      get: {
        operationId: 'searchPets',
        tags: ['Pets'],
        ...MARK,
        parameters: [
          { name: 'breed', in: 'query', schema: { type: 'string' } },
          { name: SECRET, in: 'query', schema: { type: 'string' } },
        ],
        'x-mutually-exclusive-parameter-groups': { pet: { optional: false, variants: { dog: ['breed', SECRET] } } },
        responses: { 204: { description: 'Done' } },
        ...more,
      },
    },
  });

  it('keeps the name since follow-up G02, when `omitFields` removes the member from a group of parameters too', async () => {
    // Two operations marked as a whole. One declares `pet` as a body group, and one as a group of
    // parameters with the same members, so the parser gives the two one wrapper name. Before
    // follow-up G02 the group of parameters kept `secret`, and the body group got `createPet_pet`.
    const groups: Groups = { pet: { variants: { dog: ['breed', SECRET] } } };
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Dog') }, groups, operation: MARK, paths: searchPets() }),
    );
    expect(groupLines(input)).toEqual({
      createPet: ['pet (pet): dog { breed: string, secret: string }'],
      searchPets: ['pet (pet): dog { breed: string, secret: string }'],
    });
    // Without `omitFields` the run changes no group.
    expect(opNamed(narrow(input).spec).parameterGroups).toBe(opNamed(input).parameterGroups);
    const { spec } = narrow(input, undefined, OMIT);
    expect(groupLines(spec)).toEqual({
      createPet: ['pet (pet): dog { breed: string }'],
      searchPets: ['pet (pet): dog { breed: string }'],
    });
    expect(names(opNamed(spec, 'searchPets').queryParams)).toEqual(['breed']);
    expectOneShapeForEachName(spec);
  });

  it('keeps one name for three groups since follow-up G02, when each of them loses the member', async () => {
    // Two body groups and one group of parameters have the wrapper name `pet`. Each of the three
    // loses `secret`, so the three still have the same members. Before follow-up G02 the group of
    // parameters kept `secret`, and each body group got the name of its operation.
    const groups: Groups = { pet: { variants: { dog: ['breed', SECRET] } } };
    const paths = { ...searchPets(), ...sender('/pets/import', 'importPet', schemaRef('Dog'), groups, true) };
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('Dog') }, groups, operation: MARK, paths }),
    );
    expect(allOps(input).map((o) => o.parameterGroups![0].wrapperName)).toEqual(['pet', 'pet', 'pet']);
    const { spec } = narrow(input, undefined, OMIT);
    expect(groupLines(spec)).toEqual({
      createPet: ['pet (pet): dog { breed: string }'],
      searchPets: ['pet (pet): dog { breed: string }'],
      importPet: ['pet (pet): dog { breed: string }'],
    });
    expectOneShapeForEachName(spec);
  });

  it('gets a name of its own beside a group of parameters when the narrowing changes it', async () => {
    // The same pair without `omitFields`: `createPet` is kept through `Dog`, and its body group
    // loses the variant `cat`. The group of parameters has the two variants.
    const groups: Groups = { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } };
    const paths = searchPets({
      parameters: [
        { name: 'breed', in: 'query', schema: { type: 'string' } },
        { name: 'indoor', in: 'query', schema: { type: 'boolean' } },
      ],
      'x-mutually-exclusive-parameter-groups': {
        pet: { optional: false, variants: { dog: ['breed'], cat: ['indoor'] } },
      },
    });
    const input = await parse(petsDoc({ openapi, content, groups, paths }));
    expect(allOps(input).map((o) => o.parameterGroups![0].wrapperName)).toEqual(['pet', 'pet']);
    const { spec } = narrow(input);
    expect(groupLines(spec)).toEqual({
      createPet: ['pet (createPet_pet): dog { breed: string }'],
      searchPets: ['pet (pet): dog { breed: string } | cat { indoor: boolean }'],
    });
    expectOneShapeForEachName(spec);
  });

  it('keeps the name with `omitFields`, which removes one member from each group of that name', async () => {
    const groups: Groups = { pet: { variants: { dog: ['breed', SECRET], cat: ['indoor', SECRET], key: [SECRET] } } };
    const paths = {
      ...sender('/pets/import', 'importPet', oneOf('Dog', 'Cat'), groups, true),
      ...sender('/pets/drafts', 'draftPet', oneOf('Dog', 'Cat'), groups),
    };
    const input = await parse(petsDoc({ openapi, content, groups, paths }));
    const plain = narrow(input).spec;
    const omitted = narrow(input, undefined, OMIT).spec;
    expect(groupLines(plain)).toEqual({
      createPet: ['pet (createPet_pet): dog { breed: string, secret: string } | key { secret: string }'],
      importPet: [
        'pet (pet): dog { breed: string, secret: string } | cat { indoor: boolean, secret: string } | key { secret: string }',
      ],
      draftPet: ['pet (draftPet_pet): dog { breed: string, secret: string } | key { secret: string }'],
    });
    expect(groupLines(omitted)).toEqual({
      createPet: ['pet (createPet_pet): dog { breed: string }'],
      importPet: ['pet (pet): dog { breed: string } | cat { indoor: boolean }'],
      draftPet: ['pet (draftPet_pet): dog { breed: string }'],
    });
    expectOneShapeForEachName(plain);
    expectOneShapeForEachName(omitted);
  });
});

// ---------------------------------------------------------------------------
// omitFields
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f11: an omitted field in a body group, OpenAPI %s', (openapi) => {
  const GROUPS: Groups = {
    pet: {
      variants: { key: [SECRET], dog: ['breed', SECRET], cat: ['indoor', SECRET], named: ['name', SECRET] },
      optionalFields: { named: [SECRET], dog: [SECRET] },
    },
  };
  /** The extension by hand: without the omitted name. */
  const WITHOUT_SECRET: Groups = {
    pet: { variants: { dog: ['breed'], cat: ['indoor'], named: ['name'] } },
  };
  const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };

  it('leaves the groups of an operation marked as a whole, and the variant stays without it', async () => {
    const input = await parse(petsDoc({ openapi, content, groups: GROUPS, operation: MARK }));
    expect(opNamed(narrow(input).spec).parameterGroups).toBe(opNamed(input).parameterGroups);
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(showGroups(kept)).toEqual([
      'pet (pet): dog { breed: string } | cat { indoor: boolean } | named { name: string }',
    ]);
    // The oracle: the groups of the document without the name in the extension.
    const byHand = opNamed(await parse(petsDoc({ openapi, content, groups: WITHOUT_SECRET, operation: MARK })));
    expect(kept.parameterGroups).toEqual(byHand.parameterGroups);
    expect(JSON.stringify(kept.parameterGroups)).toBe(JSON.stringify(byHand.parameterGroups));
  });

  it('leaves the groups of an operation kept through its variants too', async () => {
    const input = await parse(petsDoc({ openapi, content, groups: GROUPS }));
    expect(showGroups(opNamed(narrow(input).spec))).toEqual([
      'pet (pet): key { secret: string } | dog { breed: string, secret: string, optional secret } | named { name: string, secret: string, optional secret }',
    ]);
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(showGroups(kept)).toEqual(['pet (pet): dog { breed: string } | named { name: string }']);
    const byHand = opNamed(
      await parse(
        petsDoc({
          openapi,
          content: { [JSON_TYPE]: oneOf('Dog') },
          groups: { pet: { variants: { dog: ['breed'], named: ['name'] } } },
        }),
      ),
    );
    expect(kept.parameterGroups).toEqual(byHand.parameterGroups);
    expect(JSON.stringify(kept.parameterGroups)).toBe(JSON.stringify(byHand.parameterGroups));
  });

  it('leaves the groups also when a response reads the body model, and the run makes a copy', async () => {
    const responses = { 200: { description: 'ok', content: { [JSON_TYPE]: { schema: schemaRef('Dog') } } } };
    const input = await parse(petsDoc({ openapi, content, groups: GROUPS, operation: { responses } }));
    const { spec } = narrow(input, undefined, OMIT);
    expect(spec.models.map((m) => m.name)).toContain('DogPublicClient');
    expect(showGroups(opNamed(spec))).toEqual(['pet (pet): dog { breed: string } | named { name: string }']);
  });

  it('removes a group whose each member has an omitted name', async () => {
    const groups: Groups = {
      auth: { optional: true, variants: { key: [SECRET] } },
      pet: { variants: { dog: ['breed'] } },
    };
    const input = await parse(petsDoc({ openapi, content, groups, operation: MARK }));
    expect(showGroups(opNamed(narrow(input, undefined, OMIT).spec))).toEqual(['pet (pet): dog { breed: string }']);
    const only = await parse(petsDoc({ openapi, content, groups: { auth: groups.auth }, operation: MARK }));
    expect(opNamed(narrow(only, undefined, OMIT).spec).parameterGroups).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The query parameters that the body owns
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#f11: a query parameter that a dropped body owned, OpenAPI %s', (openapi) => {
  const query = (...list: string[]) => ({
    parameters: list.map((name) => ({ name, in: 'query', schema: { type: 'string' } })),
  });
  const doc = (content: Record<string, unknown>, params: string[], more: Partial<PetsDoc> = {}): PetsDoc => ({
    openapi,
    content,
    ...more,
    operation: { ...query(...params), ...more.operation },
  });
  const sorted = (o: Operation) => ({
    query: names(o.queryParams).sort(),
    bodyOwned: names(o.bodyOwnedQueryParams).sort(),
  });

  it('goes back to `queryParams` when the body that stays has no field of its name', async () => {
    // `Cat` and `Bird` declare `indoor`, and `Dog` does not. The parser reads the JSON body.
    const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') };
    const input = await parse(petsDoc(doc(content, ['indoor'])));
    expect(queryLists(opNamed(input))).toEqual({ query: [], bodyOwned: ['indoor'] });
    const kept = opNamed(narrow(input).spec);
    // Before the fix `indoor` stayed in `bodyOwnedQueryParams`: no list that an emitter sends.
    expect(queryLists(kept)).toEqual({ query: ['indoor'], bodyOwned: [] });
    expect(kept.bodyOwnedQueryParams).toBeUndefined();
    // The parameter is the object of the document, in the other list.
    expect(kept.queryParams[0]).toBe(opNamed(input).bodyOwnedQueryParams![0]);
    const byHand = opNamed(await parse(petsDoc(doc({ [FORM_TYPE]: oneOf('Dog') }, ['indoor']))));
    expect(kept.queryParams).toEqual(byHand.queryParams);
    expect(JSON.stringify(kept.queryParams)).toBe(JSON.stringify(byHand.queryParams));
    expect(byHand.bodyOwnedQueryParams).toBeUndefined();
  });

  it('stays in `bodyOwnedQueryParams` when the body that stays has the field too', async () => {
    // `name` is in each variant of the two bodies. `indoor` is in `Cat` and `Bird` only.
    const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') };
    const input = await parse(petsDoc(doc(content, ['name', 'indoor', 'q'])));
    expect(queryLists(opNamed(input))).toEqual({ query: ['q'], bodyOwned: ['name', 'indoor'] });
    const kept = opNamed(narrow(input).spec);
    // `indoor` goes back to its place in the document, before `q` (#g30). Before, it went to the end.
    expect(queryLists(kept)).toEqual({ query: ['indoor', 'q'], bodyOwned: ['name'] });
    const byHand = opNamed(await parse(petsDoc(doc({ [FORM_TYPE]: oneOf('Dog') }, ['name', 'indoor', 'q']))));
    expect(sorted(kept)).toEqual(sorted(byHand));
    expect(queryLists(kept)).toEqual(queryLists(byHand));
    expect(kept.bodyOwnedQueryParams).toEqual(byHand.bodyOwnedQueryParams);
    expect(JSON.stringify(kept.bodyOwnedQueryParams)).toBe(JSON.stringify(byHand.bodyOwnedQueryParams));
  });

  it.each([
    ['a $ref to a oneOf component', schemaRef('DogOrBird')],
    ['a nullable wrapper', nullableOf(schemaRef('DogOrBird'), openapi)],
  ])('reads the body that stays through %s', async (_name, form) => {
    const written = doc({ [JSON_TYPE]: schemaRef('CatOrBird'), [FORM_TYPE]: form }, ['indoor', 'name'], {
      schemas: { CatOrBird: oneOf('Cat', 'Bird'), DogOrBird: oneOf('Dog', 'Bird') },
    });
    const kept = opNamed(narrow(await parse(petsDoc(written))).spec);
    expect(queryLists(kept)).toEqual({ query: ['indoor'], bodyOwned: ['name'] });
    const byHand = doc({ [FORM_TYPE]: form }, ['indoor', 'name'], { schemas: { DogOrBird: oneOf('Dog') } });
    expect(queryLists(kept)).toEqual(queryLists(opNamed(await parse(petsDoc(byHand)))));
  });

  it('goes back when the parser reads no media type that stays', async () => {
    // The operation has no `requestBody` then, so no body owns a parameter.
    const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [XML_TYPE]: oneOf('Dog', 'Cat') };
    const input = await parse(petsDoc(doc(content, ['indoor', 'name'])));
    expect(queryLists(opNamed(input))).toEqual({ query: [], bodyOwned: ['indoor', 'name'] });
    const kept = opNamed(narrow(input).spec);
    expect(queryLists(kept)).toEqual({ query: ['indoor', 'name'], bodyOwned: [] });
    expect(kept.bodyOwnedQueryParams).toBeUndefined();
    const byHand = opNamed(await parse(petsDoc(doc({ [XML_TYPE]: oneOf('Dog') }, ['indoor', 'name']))));
    expect(kept.queryParams).toEqual(byHand.queryParams);
    expect(JSON.stringify(kept.queryParams)).toBe(JSON.stringify(byHand.queryParams));
  });

  it('reads a body that is not a union, when the parser reads it after the drop', async () => {
    // The parser reads the multipart body `Pet` before the form body. `Pet` has `name`, and no `indoor`.
    const content = {
      [JSON_TYPE]: oneOf('Cat', 'Bird'),
      [MULTIPART_TYPE]: schemaRef('Pet'),
      [FORM_TYPE]: oneOf('Dog', 'Cat'),
    };
    const input = await parse(petsDoc(doc(content, ['name', 'indoor'])));
    expect(queryLists(opNamed(input))).toEqual({ query: [], bodyOwned: ['name', 'indoor'] });
    const kept = opNamed(narrow(input).spec);
    expect(queryLists(kept)).toEqual({ query: ['indoor'], bodyOwned: ['name'] });
    const byHandContent = { [MULTIPART_TYPE]: schemaRef('Pet'), [FORM_TYPE]: oneOf('Dog') };
    expect(queryLists(kept)).toEqual(queryLists(opNamed(await parse(petsDoc(doc(byHandContent, ['name', 'indoor']))))));
  });

  it('keeps a parameter in `queryParams` when only one branch of the body that stays has the field: the parser does, and the run does not', async () => {
    // `NewUser` is one model with the fields of each branch of its `oneOf`. Only one branch
    // declares `password`, so the parser leaves that parameter in the query. The IR does not
    // tell such a field from a property of the model.
    const schemas = {
      NewUser: {
        allOf: [
          schemaRef('Pet'),
          { oneOf: [object({ password: { type: 'string' } }), object({ hash: { type: 'string' } })] },
        ],
      },
    };
    const params = ['password', 'name', 'indoor'];
    const content = {
      [JSON_TYPE]: oneOf('Cat', 'Bird'),
      [MULTIPART_TYPE]: schemaRef('NewUser'),
      [FORM_TYPE]: oneOf('Dog', 'Cat'),
    };
    const input = await parse(petsDoc(doc(content, params, { schemas })));
    expect(queryLists(opNamed(input))).toEqual({ query: ['password'], bodyOwned: ['name', 'indoor'] });
    const kept = opNamed(narrow(input).spec);
    // The run reads the models to find what the narrow step changes (#g30). The body of the
    // document has no field `password`, and the body that is read now has one. So the run moves
    // `password` to the body, where the parser leaves it in the query for the document by hand.
    // Before #g30 the run moved no parameter to the body: `{ query: [password, indoor], bodyOwned: [name] }`.
    expect(queryLists(kept)).toEqual({ query: ['indoor'], bodyOwned: ['password', 'name'] });
    const byHandContent = { [MULTIPART_TYPE]: schemaRef('NewUser'), [FORM_TYPE]: oneOf('Dog') };
    const byHand = opNamed(await parse(petsDoc(doc(byHandContent, params, { schemas }))));
    expect(queryLists(byHand)).toEqual({ query: ['password', 'indoor'], bodyOwned: ['name'] });
    // The same model as the one marked variant of a body with one media type.
    const marked = { NewUser: { ...schemas.NewUser, ...MARK } };
    const one = await parse(petsDoc(doc({ [JSON_TYPE]: oneOf('NewUser', 'Cat') }, ['password'], { schemas: marked })));
    expect(queryLists(opNamed(one))).toEqual({ query: ['password'], bodyOwned: [] });
    expect(queryLists(opNamed(narrow(one).spec))).toEqual({ query: [], bodyOwned: ['password'] });
    const oneByHand = await parse(petsDoc(doc({ [JSON_TYPE]: oneOf('NewUser') }, ['password'], { schemas: marked })));
    expect(queryLists(opNamed(oneByHand))).toEqual({ query: ['password'], bodyOwned: [] });
    // When the model is the body before and after the narrow step, the parameter stays in the query.
    expect(queryLists(opNamed(narrow(oneByHand).spec))).toEqual({ query: ['password'], bodyOwned: [] });
  });

  it('keeps the two lists when the body that `requestBody` is read from does not change', async () => {
    // The JSON body `Pet` declares `id` and `name`, and it stays the body that `requestBody` is read from.
    const content = { [JSON_TYPE]: schemaRef('Pet'), [FORM_TYPE]: oneOf('Dog', 'Cat') };
    const input = await parse(petsDoc(doc(content, ['id', 'breed', 'name'])));
    const kept = opNamed(narrow(input).spec);
    expect(queryLists(kept)).toEqual({ query: ['breed'], bodyOwned: ['id', 'name'] });
    expect(kept.queryParams).toBe(opNamed(input).queryParams);
    expect(kept.bodyOwnedQueryParams).toBe(opNamed(input).bodyOwnedQueryParams);
  });

  it('keeps the two lists of an operation marked as a whole, and of a `DELETE`', async () => {
    const params = ['indoor', 'name'];
    const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') };
    const marked = await parse(petsDoc(doc(content, params, { operation: MARK })));
    expect(queryLists(opNamed(narrow(marked).spec))).toEqual({ query: [], bodyOwned: ['indoor', 'name'] });
    expect(opNamed(narrow(marked).spec).bodyOwnedQueryParams).toBe(opNamed(marked).bodyOwnedQueryParams);
    // On a `DELETE` the parser keeps each query parameter, and so does the run.
    const deleted = await parse(petsDoc(doc(content, params, { method: 'delete' })));
    expect(queryLists(opNamed(deleted))).toEqual({ query: ['indoor', 'name'], bodyOwned: [] });
    expect(opNamed(narrow(deleted).spec).queryParams).toBe(opNamed(deleted).queryParams);
  });

  // `Cat` and `Bird` declare `secret` and `indoor`. `Stray` carries the mark and declares neither.
  const stray = { Stray: object({ breed: { type: 'string' } }, MARK) };
  const DROPPED: [string, Record<string, unknown>][] = [
    [
      'the form body that stays has no such field',
      { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Stray', 'Bird') },
    ],
    [
      'the parser reads no media type that stays',
      { [JSON_TYPE]: oneOf('Cat', 'Bird'), [XML_TYPE]: oneOf('Stray', 'Cat') },
    ],
    [
      'a multipart body that is not a union is read',
      { [JSON_TYPE]: oneOf('Cat', 'Bird'), [MULTIPART_TYPE]: schemaRef('Pet'), [FORM_TYPE]: oneOf('Stray', 'Cat') },
    ],
  ];

  it.each(DROPPED)('does not go back when its name is in `omitFields`: %s', async (_name, content) => {
    const input = await parse(petsDoc(doc(content, [SECRET, 'indoor', 'q'], { schemas: stray })));
    expect(queryLists(opNamed(input))).toEqual({ query: ['q'], bodyOwned: [SECRET, 'indoor'] });
    // Without `omitFields` the two parameters go back: no body that stays has such a field.
    // Each goes to its place in the document (#g30). Before, the two went to the end.
    expect(queryLists(opNamed(narrow(input).spec))).toEqual({ query: [SECRET, 'indoor', 'q'], bodyOwned: [] });
    // With it, `secret` does not go back, and no emitter sends it in the URL. Before the fix of
    // #822 it went back to `queryParams` with `indoor`. Since follow-up G02 it leaves the
    // operation: before that, it stayed in `bodyOwnedQueryParams`.
    const kept = opNamed(narrow(input, undefined, OMIT).spec);
    expect(queryLists(kept)).toEqual({ query: ['indoor', 'q'], bodyOwned: [] });
    expect(kept.bodyOwnedQueryParams).toBeUndefined();
    // Each name of `omitFields` leaves, and `queryParams` is the list of the parser then.
    const both = opNamed(narrow(input, undefined, { omitFields: [SECRET, 'indoor'] }).spec);
    expect(queryLists(both)).toEqual({ query: ['q'], bodyOwned: [] });
    expect(both.queryParams).toBe(opNamed(input).queryParams);
    expect(both.bodyOwnedQueryParams).toBeUndefined();
  });

  it('puts no name of `omitFields` into `queryParams` that the parser did not put there', async () => {
    // Each document of this block, with each of its query parameters as the one omitted field.
    const documents: PetsDoc[] = [
      ...DROPPED.map(([, content]) => doc(content, [SECRET, 'indoor', 'name', 'q'], { schemas: stray })),
      doc({ [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') }, [SECRET, 'indoor', 'name', 'q']),
      doc({ [JSON_TYPE]: oneOf('Dog', 'Cat') }, [SECRET, 'breed', 'name', 'q']),
      doc({ [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') }, [SECRET, 'indoor'], {
        operation: MARK,
      }),
    ];
    const moved = new Set<string>();
    for (const written of documents) {
      const input = await parse(petsDoc(written));
      const before = names(opNamed(input).queryParams);
      const ownedBefore = names(opNamed(input).bodyOwnedQueryParams);
      for (const omitted of names([...opNamed(input).queryParams, ...(opNamed(input).bodyOwnedQueryParams ?? [])])) {
        for (const hints of [
          undefined,
          { 'POST /pets': { inferFromClient: [omitted], defaults: { [omitted]: 'x' } } },
        ]) {
          // Since follow-up G02 no list has the name. Before that, the name stayed in
          // `queryParams` when the parser put it there: `toBe(before.includes(omitted))`.
          const kept = opNamed(narrow(input, hints, { omitFields: [omitted] }).spec);
          expect(names(kept.queryParams).includes(omitted)).toBe(false);
          expect(names(kept.bodyOwnedQueryParams).includes(omitted)).toBe(false);
          // Each other parameter that the parser put in `queryParams` stays there, but for a
          // parameter that the narrowed body gets (#g30): that one goes to the body.
          const toBody = names(kept.bodyOwnedQueryParams).filter((name) => !ownedBefore.includes(name));
          for (const name of toBody) moved.add(name);
          expect(names(kept.queryParams)).toEqual(
            expect.arrayContaining(before.filter((name) => name !== omitted && !toBody.includes(name))),
          );
        }
      }
    }
    // `breed` of the fifth document: only `Dog` declares it, and only `Dog` stays.
    expect([...moved]).toEqual(['breed']);
  });

  it('leaves `bodyOwnedQueryParams` for an omitted field since follow-up G02: the public client never sends it', async () => {
    const params = [SECRET, 'breed'];
    const input = await parse(petsDoc(doc({ [JSON_TYPE]: oneOf('Dog', 'Cat') }, params)));
    expect(queryLists(opNamed(input))).toEqual({ query: ['breed'], bodyOwned: [SECRET] });
    // Without `omitFields`, `secret` stays with the body, and `breed` goes to the body (#g30).
    expect(queryLists(opNamed(narrow(input).spec))).toEqual({ query: [], bodyOwned: [SECRET, 'breed'] });
    const { spec } = narrow(input, undefined, OMIT);
    expect(spec.models.find((m) => m.name === 'Dog')?.fields.map((f) => f.name)).not.toContain(SECRET);
    // Before follow-up G02 the parameter stayed in `bodyOwnedQueryParams`. `breed` goes to the
    // body: only `Dog` declares it, and only `Dog` stays (#g30). Before, it stayed in `queryParams`.
    expect(queryLists(opNamed(spec))).toEqual({ query: [], bodyOwned: ['breed'] });
    expect(opNamed(spec).bodyOwnedQueryParams![0]).toBe(opNamed(input).queryParams[0]);
  });
});

// ---------------------------------------------------------------------------
// An IR built by hand
// ---------------------------------------------------------------------------

describe('#f11: an IR built by hand', () => {
  const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };
  const GROUPS: Groups = { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } };
  const reread = (spec: ApiSpec): ApiSpec => JSON.parse(JSON.stringify(spec)) as ApiSpec;

  it('gives the same groups and the same lists for an IR that was written to JSON and read again', async () => {
    const operation = { parameters: [{ name: 'breed', in: 'query', schema: { type: 'string' } }] };
    const input = await parse(petsDoc({ openapi: '3.1.0', content, groups: GROUPS, operation }));
    const once = narrow(input);
    expect(narrow(reread(input))).toEqual(once);
    expect(showGroups(opNamed(narrow(reread(input)).spec))).toEqual(['pet (pet): dog { breed: string }']);
    // The narrowed body `Dog` owns `breed` (#g30). Before, the run left it in `queryParams`.
    expect(queryLists(opNamed(narrow(reread(input)).spec))).toEqual({ query: [], bodyOwned: ['breed'] });
  });

  it('keeps a group of parameters when the IR does not share the parameter objects', async () => {
    // A group of parameters shares its members with `queryParams`, and an IR that was written to
    // JSON does not. `ParameterGroup.kind` says that `indoor` and `q` are parameters, so the group
    // stays (G29). Before, the run read the objects only: it read each member as a field of the
    // body, `Dog` has no such field, and the group left. An IR without the key is still read so.
    const operation = {
      parameters: [
        { name: 'indoor', in: 'query', schema: { type: 'boolean' } },
        { name: 'q', in: 'query', schema: { type: 'string' } },
      ],
      'x-mutually-exclusive-parameter-groups': {
        lookup: { optional: true, variants: { by_indoor: ['indoor'], by_q: ['q'] } },
      },
    };
    const input = await parse(petsDoc({ openapi: '3.1.0', content, operation }));
    expect(showGroups(opNamed(narrow(input).spec))).toEqual([
      'lookup (lookup): by_indoor { indoor: boolean } | by_q { q: string }',
    ]);
    expect(showGroups(opNamed(narrow(reread(input)).spec))).toEqual([
      'lookup (lookup): by_indoor { indoor: boolean } | by_q { q: string }',
    ]);
    const older = reread(input);
    for (const group of opNamed(older).parameterGroups ?? []) delete group.kind;
    expect(showGroups(opNamed(narrow(older).spec))).toEqual([]);
  });

  it('narrows a group that has no `wrapperName`, and does not give it one', () => {
    const model = (name: string, field: string, marked: boolean) => ({
      name,
      fields: [{ name: field, type: { kind: 'primitive' as const, type: 'string' as const }, required: false }],
      ...(marked ? { extensions: MARK } : {}),
    });
    const member = (name: string) => ({
      name,
      type: { kind: 'primitive' as const, type: 'string' as const },
      required: false,
    });
    const op = {
      name: 'createPet',
      httpMethod: 'post' as const,
      path: '/pets',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      requestBody: {
        kind: 'union' as const,
        variants: [
          { kind: 'model' as const, name: 'Dog' },
          { kind: 'model' as const, name: 'Cat' },
        ],
      },
      response: { kind: 'primitive' as const, type: 'unknown' as const },
      errors: [],
      injectIdempotencyKey: false,
      parameterGroups: [
        {
          name: 'pet',
          optional: false,
          variants: [
            { name: 'dog', parameters: [member('breed')] },
            { name: 'cat', parameters: [member('indoor')] },
          ],
        },
      ],
    };
    const spec = {
      name: 'Pets',
      version: '1.0.0',
      baseUrl: '',
      services: [{ name: 'Pets', operations: [op] }],
      models: [model('Dog', 'breed', true), model('Cat', 'indoor', false)],
      enums: [],
    } as unknown as ApiSpec;
    const kept = opNamed(narrow(spec).spec);
    expect(kept.parameterGroups).toEqual([
      { name: 'pet', optional: false, variants: [op.parameterGroups[0].variants[0]] },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#f11: left as it is, OpenAPI %s', (openapi) => {
  it('gives a member that a variant has through allOf the type of the field, in the parser and in the run', async () => {
    // `Hound` has `legs` through `Animal`. Before #g28 the parser did not read the members of an
    // `allOf` for a group: for the document by hand it gave `legs` the type `string`, with a
    // warning. Now it reads the field of the model, as the run does.
    const schemas = {
      Animal: object({ legs: { type: 'integer' } }),
      Hound: { ...MARK, allOf: [schemaRef('Animal'), object({ breed: { type: 'string' } })] },
      Spider: object({ legs: { type: 'boolean' } }),
    };
    const groups: Groups = { pet: { variants: { any: ['legs'] } } };
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Hound', 'Spider') }, groups, schemas }),
    );
    expect(showGroups(opNamed(input))).toEqual(['pet (pet): any { legs: boolean }']);
    expect(showGroups(opNamed(narrow(input).spec))).toEqual(['pet (pet): any { legs: integer }']);
    const byHand = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Hound') }, groups, schemas }));
    expect(showGroups(opNamed(byHand))).toEqual(['pet (pet): any { legs: integer }']);
    // The surface of the document by hand keeps that `integer`: `Hound` is the model that the
    // parser read there, so the run does not read the member again.
    expect(showGroups(opNamed(narrow(byHand).spec))).toEqual(['pet (pet): any { legs: integer }']);
  });

  it('gives a member of an inline variant the type of the field, with the enum name of the variant model', async () => {
    // Before #g28 the parser named the inline enum of such a member from the property alone
    // (`Size`), and no enum of the spec had that name. `cat` declares `size` last.
    const dog = object({ breed: { type: 'string' }, size: { type: 'string', enum: ['s', 'l'] } }, MARK);
    const cat = object({ indoor: { type: 'boolean' }, size: { type: 'string', enum: ['xs', 'xl'] } });
    const groups: Groups = { pet: { variants: { dog: ['breed', 'size'], cat: ['indoor'] } } };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: { oneOf: [dog, cat] } }, groups }));
    expect(showGroups(opNamed(input))).toEqual([
      'pet (pet): dog { breed: string, size: enum CreatePetRequestWithIndoorSize } | cat { indoor: boolean }',
    ]);
    expect(input.enums.map((e) => e.name)).toContain('CreatePetRequestWithIndoorSize');
    expect(input.enums.map((e) => e.name)).not.toContain('Size');
    // The enum of the variant that stays: its values are `s` and `l`.
    const kept = opNamed(narrow(input).spec).parameterGroups![0].variants[0].parameters[1];
    expect(kept.type).toEqual({ kind: 'enum', name: 'CreatePetRequestSize', values: ['s', 'l'] });
    const byHand = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: { oneOf: [dog] } },
        groups: { pet: { variants: { dog: ['breed', 'size'] } } },
      }),
    );
    expect(opNamed(byHand).parameterGroups![0].variants[0].parameters[1].type).toEqual({
      kind: 'enum',
      name: 'CreatePetRequestSize',
      values: ['s', 'l'],
    });
  });

  it('puts a parameter that goes back at its place in the document, not at the end of `queryParams`', async () => {
    // Before #g30 the two lists did not hold the place of a parameter in the document, and
    // `indoor` went to the end: `[q, z, indoor]`. `Operation.queryParamOrder` holds the place now.
    const parameters = ['q', 'indoor', 'name', 'z'].map((name) => ({ name, in: 'query', schema: { type: 'string' } }));
    const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') };
    const input = await parse(petsDoc({ openapi, content, operation: { parameters } }));
    expect(queryLists(opNamed(input))).toEqual({ query: ['q', 'z'], bodyOwned: ['indoor', 'name'] });
    expect(opNamed(input).queryParamOrder).toEqual(['q', 'indoor', 'name', 'z']);
    expect(queryLists(opNamed(narrow(input).spec))).toEqual({ query: ['q', 'indoor', 'z'], bodyOwned: ['name'] });
    const byHand = await parse(petsDoc({ openapi, content: { [FORM_TYPE]: oneOf('Dog') }, operation: { parameters } }));
    expect(queryLists(opNamed(byHand))).toEqual({ query: ['q', 'indoor', 'z'], bodyOwned: ['name'] });
    expect(opNamed(narrow(input).spec).queryParamOrder).toEqual(opNamed(byHand).queryParamOrder);
  });

  it('moves a parameter to `bodyOwnedQueryParams` when the narrowed body owns it and the full body did not', async () => {
    // Only `Dog` declares `breed`, and only `Dog` stays. For the document by hand the parser
    // moves `breed` to `bodyOwnedQueryParams`, and the run does the same (#g30): the models say
    // that the answer for `breed` changes with the narrow step. Before, the run moved no
    // parameter in that direction, and the two lists were the lists of the parser.
    const parameters = ['q', 'breed', 'indoor', 'name'].map((name) => ({
      name,
      in: 'query',
      schema: { type: 'string' },
    }));
    const input = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') }, operation: { parameters } }),
    );
    expect(queryLists(opNamed(input))).toEqual({ query: ['q', 'breed', 'indoor'], bodyOwned: ['name'] });
    const kept = opNamed(narrow(input).spec);
    expect(queryLists(kept)).toEqual({ query: ['q', 'indoor'], bodyOwned: ['breed', 'name'] });
    // The parameter is the object of the document, in the other list.
    expect(kept.bodyOwnedQueryParams![0]).toBe(opNamed(input).queryParams[1]);
    const byHand = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog') }, operation: { parameters } }));
    expect(queryLists(opNamed(byHand))).toEqual({ query: ['q', 'indoor'], bodyOwned: ['breed', 'name'] });
    expect(kept.queryParams).toEqual(opNamed(byHand).queryParams);
    expect(kept.bodyOwnedQueryParams).toEqual(opNamed(byHand).bodyOwnedQueryParams);
    expect(kept.queryParamOrder).toEqual(opNamed(byHand).queryParamOrder);
  });

  it('removes a query parameter with an omitted name from `queryParams` since follow-up G02, also when no body owns it', async () => {
    // `Stray` does not declare `secret`, so the body does not own the query parameter `secret`.
    // Before follow-up G02 the run did not remove it, and an emitter sent it in the URL: each
    // list of this test had `secret`.
    const parameters = [SECRET, 'q'].map((name) => ({ name, in: 'query', schema: { type: 'string' } }));
    const schemas = { Stray: object({ breed: { type: 'string' } }, MARK) };
    const kept = await parse(
      petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Stray', 'Cat') }, operation: { parameters }, schemas }),
    );
    expect(queryLists(opNamed(kept))).toEqual({ query: [SECRET, 'q'], bodyOwned: [] });
    expect(queryLists(opNamed(narrow(kept).spec))).toEqual({ query: [SECRET, 'q'], bodyOwned: [] });
    expect(queryLists(opNamed(narrow(kept, undefined, OMIT).spec))).toEqual({ query: ['q'], bodyOwned: [] });
    // The same for an operation marked as a whole.
    const marked = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: oneOf('Stray', 'Cat') },
        operation: { parameters, ...MARK },
        schemas,
      }),
    );
    expect(queryLists(opNamed(narrow(marked, undefined, OMIT).spec))).toEqual({ query: ['q'], bodyOwned: [] });
    // So an omitted name is in no list of the surface, in each document. Before follow-up G02
    // it was one of two things. When a dropped JSON body owned the parameter, it stayed in
    // `bodyOwnedQueryParams`. In the same document without the JSON media type the parser gives
    // it to the query, and it stayed there.
    const content = { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Stray', 'Bird') };
    const dropped = await parse(petsDoc({ openapi, content, operation: { parameters }, schemas }));
    expect(queryLists(opNamed(narrow(dropped, undefined, OMIT).spec))).toEqual({ query: ['q'], bodyOwned: [] });
    const byHand = await parse(
      petsDoc({ openapi, content: { [FORM_TYPE]: oneOf('Stray') }, operation: { parameters }, schemas }),
    );
    expect(queryLists(opNamed(narrow(byHand, undefined, OMIT).spec))).toEqual({ query: ['q'], bodyOwned: [] });
  });

  it('keeps the wrapper name of a group that it does not change, and of a group whose other declarers leave', async () => {
    const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };
    const groups: Groups = { pet: { variants: { dog: ['breed'], cat: ['indoor'] } } };
    const byHandGroups: Groups = { pet: { variants: { dog: ['breed'] } } };
    const wrappers = (spec: ApiSpec): Record<string, (string | undefined)[]> =>
      Object.fromEntries(allOps(spec).map((o) => [o.name, (o.parameterGroups ?? []).map((g) => g.wrapperName)]));
    // 1. An operation marked as a whole keeps `pet`. The parser gives it `importPet_pet` for the
    //    document by hand, because the two groups differ there.
    const marked = sender('/pets/import', 'importPet', oneOf('Dog', 'Cat'), groups, true);
    expect(wrappers(narrow(await parse(petsDoc({ openapi, content, groups, paths: marked }))).spec)).toEqual({
      createPet: ['createPet_pet'],
      importPet: ['pet'],
    });
    expect(
      wrappers(
        await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog') }, groups: byHandGroups, paths: marked })),
      ),
    ).toEqual({
      createPet: ['createPet_pet'],
      importPet: ['importPet_pet'],
    });
    // 2. An operation that the surface drops is not on the surface, so the changed group keeps
    //    `pet`. The parser reads each operation of the document by hand, and gives `createPet_pet`.
    const dropped = sender('/pets/archive', 'archivePet', oneOf('Cat', 'Bird'), groups);
    expect(wrappers(narrow(await parse(petsDoc({ openapi, content, groups, paths: dropped }))).spec)).toEqual({
      createPet: ['pet'],
    });
    expect(
      wrappers(
        await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog') }, groups: byHandGroups, paths: dropped })),
      ),
    ).toMatchObject({
      createPet: ['createPet_pet'],
    });
    // 3. The parser gave the two groups two names, because `createPet` has no variant `cat`. By
    //    hand the two groups have the same members, and the parser gives `pet` to the two. The
    //    run keeps a name that the parser gave: no group of the surface with that name differs.
    const dogOnly: Groups = { pet: { variants: { dog: ['breed'] } } };
    const other = sender('/pets/drafts', 'draftPet', oneOf('Dog', 'Cat'), groups);
    const input = await parse(petsDoc({ openapi, content, groups: dogOnly, paths: other }));
    expect(wrappers(input)).toEqual({ createPet: ['createPet_pet'], draftPet: ['draftPet_pet'] });
    expect(wrappers(narrow(input).spec)).toEqual({ createPet: ['createPet_pet'], draftPet: ['draftPet_pet'] });
    const byHand = await parse(
      petsDoc({
        openapi,
        content: { [JSON_TYPE]: oneOf('Dog') },
        groups: dogOnly,
        paths: sender('/pets/drafts', 'draftPet', oneOf('Dog'), byHandGroups),
      }),
    );
    expect(wrappers(byHand)).toEqual({ createPet: ['pet'], draftPet: ['pet'] });
  });

  it('removes a field of a variant that leaves from `defaults` and `inferFromClient` of a hint, since follow-up G03', async () => {
    // Only `Cat` declares `indoor`, and `Cat` leaves. Before G03 the hint stayed as written.
    const hints: Record<string, OperationHint> = {
      'POST /pets': { defaults: { indoor: true, breed: 'x' }, inferFromClient: ['indoor'] },
    };
    const input = await parse(petsDoc({ openapi, content: { [JSON_TYPE]: oneOf('Dog', 'Cat') } }));
    expect(narrow(input, hints).operationHints).toEqual({
      'POST /pets': { defaults: { breed: 'x' }, inferFromClient: [] },
    });
  });

  it('narrows the own `fields` of a oneOf component with inline variants, since follow-up G03', async () => {
    // The parser gives such a component the fields of each inline variant. Before G03 the run
    // narrowed `variants`, and `fields` still had `indoor`.
    const schemas = {
      NewPet: { oneOf: [object({ breed: { type: 'string' } }, MARK), object({ indoor: { type: 'boolean' } })] },
    };
    const { spec } = narrow(await parse(petsDoc({ openapi, content: { [JSON_TYPE]: schemaRef('NewPet') }, schemas })));
    const newPet = spec.models.find((m) => m.name === 'NewPet');
    expect(newPet?.variants).toEqual([{ kind: 'model', name: 'NewPetWithBreed' }]);
    expect(newPet?.fields.map((f) => f.name)).toEqual(['breed']);
  });
});
