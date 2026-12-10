import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSpec } from '../../src/parser/parse.js';
import { toPublicClientSurface } from '../../src/ir/public-client.js';
import type { PublicClientOptions, PublicClientSurface } from '../../src/ir/public-client.js';
import { parseCommand } from '../../src/cli/parse.js';
import { generate } from '../../src/engine/orchestrator.js';
import type { Emitter } from '../../src/engine/types.js';
import type { ApiSpec, Operation, Parameter, ParameterGroup, TypeRef } from '../../src/ir/types.js';
import type { OperationHint } from '../../src/ir/operation-hints.js';
import { defaultSdkBehavior } from '../../src/ir/sdk-behavior.js';

/**
 * G29 (follow-up of #822 and #826), on the public-client surface.
 *
 * An operation without `x-public-client` is kept through the marked variants
 * of its body. The run then removes each member of a body group that the
 * narrowed body cannot send, and it keeps a group of parameters as written.
 * It told the two kinds of group apart by the objects: a member that is the
 * same object as a parameter of the operation is a parameter. An IR that
 * was written to JSON and read again does not share its objects. So the run
 * read each member of a group of parameters as a field of the body, and the
 * group left the operation.
 *
 * Now the run reads `ParameterGroup.kind`, which the parser writes. The
 * oracle: the surface of an IR that went through JSON is the surface of the
 * IR, and a later run over a surface that went through JSON gives the
 * result of the same run over the surface. An IR without the key is read by
 * the objects, as before.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VERSIONS = ['3.0.3', '3.1.0'] as const;
// The OpenAPI version changes no result of these tests. They run for one version.
const ONE_VERSION = ['3.1.0'] as const;
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const PARAMETER_GROUPS = 'x-mutually-exclusive-parameter-groups';
const BODY_GROUPS = 'x-mutually-exclusive-body-groups';
const SECRET = 'secret';
const OMIT: PublicClientOptions = { omitFields: [SECRET] };
const MARK = { 'x-public-client': true };

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** A file with `doc`. */
async function specFile(doc: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagen-g29-surface-'));
  dirs.push(dir);
  const file = path.join(dir, 'spec.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return file;
}

/** The IR of `doc`. The warnings of the parser are not a subject of these tests. */
async function parse(doc: unknown): Promise<ApiSpec> {
  const file = await specFile(doc);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await parseSpec(file);
  } finally {
    warn.mockRestore();
  }
}

/** The IR of `doc` as `oagen parse` prints it, read again from that text. */
async function parseCommandOutput(doc: unknown): Promise<ApiSpec> {
  const file = await specFile(doc);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await parseCommand({ spec: file });
    return JSON.parse(String(log.mock.calls[0]![0])) as ApiSpec;
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
}

type Hints = Record<string, OperationHint> | undefined;

/**
 * The surface, with two checks that each case must pass: the run does not
 * change its input, and a second run over the result changes nothing.
 */
function narrow(input: ApiSpec, hints?: Hints, options: PublicClientOptions = {}): PublicClientSurface {
  const before = structuredClone({ input, hints });
  const once = toPublicClientSurface(input, hints, options);
  expect({ input, hints }).toEqual(before);
  expect(toPublicClientSurface(once.spec, once.operationHints, options)).toEqual(once);
  return once;
}

/** `value` as a reader gets it that wrote it to JSON and read it again: no two places share an object. */
const reread = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

/** `spec` as an older version of the parser wrote it: no group has the key `kind`. */
function withoutKind(spec: ApiSpec): ApiSpec {
  const copy = structuredClone(spec);
  for (const group of copy.services.flatMap((s) => s.operations).flatMap((o) => o.parameterGroups ?? [])) {
    delete group.kind;
  }
  return copy;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const oneOf = (...names: string[]) => ({ oneOf: names.map(ref) });
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});

/** The components of each document. `Dog` carries `x-public-client: true`; `Cat` and `Bird` do not. */
const SCHEMAS: Record<string, unknown> = {
  Dog: object(
    {
      kind: { type: 'string', enum: ['dog'] },
      breed: { type: 'string', description: 'The breed of the dog.' },
      name: { type: 'string' },
      owner: object({ id: { type: 'string' }, [SECRET]: { type: 'string' } }),
      [SECRET]: { type: 'string' },
    },
    MARK,
  ),
  Cat: object({
    kind: { type: 'string', enum: ['cat'] },
    indoor: { type: 'boolean' },
    name: { type: 'string' },
    [SECRET]: { type: 'string' },
  }),
  Bird: object({
    kind: { type: 'string', enum: ['bird'] },
    wingspan: { type: 'number' },
    [SECRET]: { type: 'string' },
  }),
  DogOrCat: oneOf('Dog', 'Cat'),
};

/** The value of one of the two extensions: for each group, the members of each of its variants. */
type Groups = Record<string, Record<string, string[]>>;
const groupsOf = (groups: Groups) =>
  Object.fromEntries(Object.entries(groups).map(([name, variants]) => [name, { optional: true, variants }]));

/**
 * The parameters of `POST /pets/{id}`. A name is in one location only.
 * `breed`, `indoor` and `secret` are names of fields of the body too, with
 * another type.
 */
const PARAMETERS = [
  { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
  { name: 'q', in: 'query', schema: { type: 'string' } },
  { name: 'indoor', in: 'query', schema: { type: 'integer' } },
  { name: 'breed', in: 'header', schema: { type: 'integer' }, description: 'A header.' },
  { name: SECRET, in: 'header', schema: { type: 'integer' } },
  { name: 'session', in: 'cookie', schema: { type: 'string' } },
];

/** A query parameter whose type is a model of the body. A parameter reads that model as written. */
const FILTER = { name: 'filter', in: 'query', schema: ref('Dog') };

interface PetsDoc {
  openapi: string;
  /** The schema of each media type of the body of `POST /pets/{id}`, in document order. */
  content: Record<string, unknown>;
  parameterGroups?: Groups;
  bodyGroups?: Groups;
  /** More parameters of each operation of the document, after `PARAMETERS`. */
  parameters?: unknown[];
  /** More keys of the Operation Object of `POST /pets/{id}`, and more paths. */
  operation?: Record<string, unknown>;
  paths?: Record<string, unknown>;
}

const extensions = ({ parameterGroups, bodyGroups }: Pick<PetsDoc, 'parameterGroups' | 'bodyGroups'>) => ({
  ...(parameterGroups ? { [PARAMETER_GROUPS]: groupsOf(parameterGroups) } : {}),
  ...(bodyGroups ? { [BODY_GROUPS]: groupsOf(bodyGroups) } : {}),
});

const contentOf = (content: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(content).map(([mediaType, schema]) => [mediaType, { schema }]));

/** A document with `POST /pets/{id}` (`createPet`), which carries no mark. */
function petsDoc({ openapi, content, parameterGroups, bodyGroups, parameters = [], operation, paths }: PetsDoc) {
  return {
    openapi,
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets/{id}': {
        post: {
          operationId: 'createPet',
          tags: ['Pets'],
          parameters: [...PARAMETERS, ...parameters],
          ...extensions({ parameterGroups, bodyGroups }),
          requestBody: { content: contentOf(content) },
          responses: { 204: { description: 'Done' } },
          ...operation,
        },
      },
      ...paths,
    },
    components: { schemas: SCHEMAS },
  };
}

/** `POST /pets/{id}/import` (`importPet`): the same parameters and groups, and the mark on the operation. */
const importPet = (
  content: Record<string, unknown>,
  groups: Pick<PetsDoc, 'parameterGroups' | 'bodyGroups'>,
  parameters: unknown[] = [],
) => ({
  '/pets/{id}/import': {
    post: {
      operationId: 'importPet',
      tags: ['Pets'],
      ...MARK,
      parameters: [...PARAMETERS, ...parameters],
      ...extensions(groups),
      requestBody: { content: contentOf(content) },
      responses: { 204: { description: 'Done' } },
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
  if (type.kind === 'model') return type.name;
  return type.kind;
}

/** One line for each group: its name, its kind, its wrapper name, and each variant with its members. */
const showGroups = (o: Operation): string[] =>
  (o.parameterGroups ?? []).map((group) => {
    const variants = group.variants.map(
      (variant) => `${variant.name} { ${variant.parameters.map((p) => `${p.name}: ${showType(p.type)}`).join(', ')} }`,
    );
    return `${group.name} <${group.kind}> (${group.wrapperName}): ${variants.join(' | ')}`;
  });

const groupsOfKind = (o: Operation, kind: ParameterGroup['kind']): ParameterGroup[] =>
  (o.parameterGroups ?? []).filter((group) => group.kind === kind);

/**
 * `groups` as `omitFields` leaves groups of parameters (follow-up G02): a member with an omitted
 * name leaves with its parameter. In these documents that member is the header `secret`. A
 * variant without a member leaves, and a group without a variant leaves.
 */
const withoutOmittedMembers = (groups: ParameterGroup[], options: PublicClientOptions): ParameterGroup[] =>
  groups.flatMap((group) => {
    const variants = group.variants.flatMap((variant) => {
      const parameters = variant.parameters.filter((p) => !(options.omitFields ?? []).includes(p.name));
      return parameters.length > 0 ? [{ ...variant, parameters }] : [];
    });
    return variants.length > 0 ? [{ ...group, variants }] : [];
  });

/** Hints for each operation of `spec`, with `split`, `defaults` and `inferFromClient`. */
const hintsFor = (spec: ApiSpec): Record<string, OperationHint> =>
  Object.fromEntries(
    allOps(spec).map((o) => [
      `${o.httpMethod.toUpperCase()} ${o.path}`,
      {
        inferFromClient: [SECRET, 'q'],
        defaults: { [SECRET]: 's', breed: 'b' },
        split: [
          { name: 'with_dog', targetVariant: 'Dog', exposedParams: [SECRET, 'breed'] },
          { name: 'with_cat', targetVariant: 'Cat', optionalParams: [SECRET] },
        ],
      },
    ]),
  );

// ---------------------------------------------------------------------------
// The document of the follow-up
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g29: the document of the follow-up, OpenAPI %s', (openapi) => {
  const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };
  const LOOKUP: Groups = { lookup: { by_indoor: ['indoor'], by_q: ['q'] } };
  const WRITTEN = 'lookup <parameter> (lookup): by_indoor { indoor: integer } | by_q { q: string }';

  it('keeps a group of parameters when the IR went through JSON', async () => {
    const input = await parse(petsDoc({ openapi, content, parameterGroups: LOOKUP }));
    expect(showGroups(opNamed(input))).toEqual([WRITTEN]);
    expect(showGroups(opNamed(narrow(input).spec))).toEqual([WRITTEN]);
    // Before the fix: no group. `Dog` has no field `indoor` and no field `q`.
    expect(showGroups(opNamed(narrow(reread(input)).spec))).toEqual([WRITTEN]);
    expect(reread(narrow(reread(input)))).toEqual(reread(narrow(input)));
  });

  it('keeps the group in each later run over a surface that went through JSON', async () => {
    const input = await parse(petsDoc({ openapi, content, parameterGroups: LOOKUP }));
    const first = narrow(input);
    const read = reread(first);
    const second = toPublicClientSurface(read.spec, read.operationHints, OMIT);
    expect(showGroups(opNamed(second.spec))).toEqual([WRITTEN]);
    expect(reread(second)).toEqual(reread(toPublicClientSurface(first.spec, first.operationHints, OMIT)));
    // The two runs give the result of one run with the names of the two runs (#826).
    expect(reread(second)).toEqual(reread(narrow(input, undefined, OMIT)));
    // A third run, over the second surface as JSON has it.
    const third = toPublicClientSurface(reread(second).spec, reread(second).operationHints, OMIT);
    expect(reread(third)).toEqual(reread(second));
  });

  it('does not read a parameter as the field of the body that has its name', async () => {
    // The header `breed` is an integer. The field `breed` of `Dog` is a string with a doc text.
    const groups: Groups = { lookup: { by_breed: ['breed'], by_q: ['q'] } };
    const input = await parse(petsDoc({ openapi, content, parameterGroups: groups }));
    const written = 'lookup <parameter> (lookup): by_breed { breed: integer } | by_q { q: string }';
    // Before the fix: `by_breed` only. The body has a field `breed`, and it has no field `q`.
    expect(showGroups(opNamed(narrow(reread(input)).spec))).toEqual([written]);
    const [group] = opNamed(narrow(reread(input)).spec).parameterGroups!;
    expect(group.variants[0].parameters[0].description).toBe('A header.');
    expect(reread(narrow(reread(input)))).toEqual(reread(narrow(input)));
  });

  it('removes a parameter with a name of `omitFields` from its group since follow-up G02, and removes the field of that name', async () => {
    const input = await parse(
      petsDoc({
        openapi,
        content,
        parameterGroups: { lookup: { by_secret: [SECRET, 'q'], by_q: ['q'] } },
        bodyGroups: { pet: { dog: ['breed', SECRET], named: ['name'] } },
      }),
    );
    // Before follow-up G02 the group of parameters kept the member, and `headerParams` kept the
    // header: `by_secret { secret: integer, q: string }`. The header leaves the operation now, and
    // the member leaves its group with it. The variant stays with its other member.
    const expected = [
      'lookup <parameter> (lookup): by_secret { q: string } | by_q { q: string }',
      'pet <body> (pet): dog { breed: string } | named { name: string }',
    ];
    expect(showGroups(opNamed(narrow(input, undefined, OMIT).spec))).toEqual(expected);
    // Before the fix of #838: the group of parameters left, and the body group was the same.
    expect(showGroups(opNamed(narrow(reread(input), undefined, OMIT).spec))).toEqual(expected);
    expect(reread(narrow(reread(input), undefined, OMIT))).toEqual(reread(narrow(input, undefined, OMIT)));
    // The header `secret` is a parameter of the operation in each case, and it leaves in each case.
    for (const surface of [narrow(input, undefined, OMIT), narrow(reread(input), undefined, OMIT)]) {
      expect(opNamed(surface.spec).headerParams.map((p) => p.name)).not.toContain(SECRET);
      expect(surface.spec.models.find((m) => m.name === 'Dog')!.fields.map((f) => f.name)).not.toContain(SECRET);
    }
    // Without the option the group and the header are those of the document, for the two IRs.
    for (const surface of [narrow(input), narrow(reread(input))]) {
      expect(showGroups(opNamed(surface.spec))[0]).toBe(
        'lookup <parameter> (lookup): by_secret { secret: integer, q: string } | by_q { q: string }',
      );
      expect(opNamed(surface.spec).headerParams.map((p) => p.name)).toContain(SECRET);
    }
  });

  it('keeps the type of a parameter in its group when `omitFields` gives the bodies a copy of its model', async () => {
    // The query parameter `filter` has the type `Dog`, and the body sends `Dog` and its field
    // `owner: DogOwner`. A parameter reads a model as written. So with `omitFields` the bodies get
    // the copies `DogPublicClient` and `DogOwnerPublicClient`, without `secret`. A member of a body
    // group has the type of the field of the stripped model (#831): `owner` follows the copy. A
    // member of a group of parameters is the parameter: `filter` keeps the type `Dog`.
    const doc = petsDoc({
      openapi,
      content,
      parameters: [FILTER],
      parameterGroups: { lookup: { by_filter: ['filter'], by_q: ['q'] } },
      bodyGroups: { pet: { dog: ['owner', 'breed'], cat: ['indoor'] } },
      paths: importPet(
        content,
        {
          parameterGroups: { lookup: { by_filter: ['filter'], by_q: ['q'] } },
          bodyGroups: { pet: { dog: ['owner', 'breed'], cat: ['indoor'] } },
        },
        [FILTER],
      ),
    });
    const input = await parse(doc);
    const parameters = 'lookup <parameter> (lookup): by_filter { filter: Dog } | by_q { q: string }';
    for (const from of [input, reread(input)]) {
      const surface = narrow(from, undefined, OMIT);
      // `createPet` is kept through its variants, and `importPet` carries the mark.
      // Before the fix, for the IR from JSON: `createPet` had no group `lookup`, and the member
      // `filter` of `importPet` had the type `DogPublicClient`.
      expect(showGroups(opNamed(surface.spec))).toEqual([
        parameters,
        'pet <body> (createPet_pet): dog { owner: DogOwnerPublicClient, breed: string }',
      ]);
      expect(showGroups(opNamed(surface.spec, 'importPet'))).toEqual([
        parameters,
        'pet <body> (pet): dog { owner: DogOwnerPublicClient, breed: string } | cat { indoor: boolean }',
      ]);
      for (const op of allOps(surface.spec)) {
        expect(op.queryParams.find((p) => p.name === 'filter')!.type).toEqual({ kind: 'model', name: 'Dog' });
      }
    }
    expect(reread(narrow(reread(input), undefined, OMIT))).toEqual(reread(narrow(input, undefined, OMIT)));
  });

  it('narrows a body group beside a group of parameters with the same name and the same member names', async () => {
    const groups: Groups = { pet: { dog: ['breed'], cat: ['indoor'] } };
    const input = await parse(petsDoc({ openapi, content, parameterGroups: groups, bodyGroups: groups }));
    expect(showGroups(opNamed(input))).toEqual([
      'pet <parameter> (post_Pets_createPet_pet): dog { breed: integer } | cat { indoor: integer }',
      'pet <body> (post_Pets_createPet_pet_2): dog { breed: string } | cat { indoor: boolean }',
    ]);
    const expected = [
      'pet <parameter> (post_Pets_createPet_pet): dog { breed: integer } | cat { indoor: integer }',
      'pet <body> (post_Pets_createPet_pet_2): dog { breed: string }',
    ];
    expect(showGroups(opNamed(narrow(input).spec))).toEqual(expected);
    // Before the fix: the group of parameters lost `cat` too.
    expect(showGroups(opNamed(narrow(reread(input)).spec))).toEqual(expected);
    expect(reread(narrow(reread(input)))).toEqual(reread(narrow(input)));
  });

  it('gives the surface of the IR for the IR that `oagen parse` prints', async () => {
    // `oagen parse` prints the IR as JSON. A caller that reads that text has an IR without shared objects.
    const doc = petsDoc({
      openapi,
      content,
      parameterGroups: LOOKUP,
      bodyGroups: { pet: { dog: ['breed', SECRET], cat: ['indoor'] } },
    });
    const printed = await parseCommandOutput(doc);
    expect(showGroups(opNamed(printed))).toEqual([
      WRITTEN,
      'pet <body> (pet): dog { breed: string, secret: string } | cat { indoor: boolean }',
    ]);
    for (const options of [{}, OMIT]) {
      const surface = toPublicClientSurface(printed, undefined, options);
      expect(showGroups(opNamed(surface.spec))).toEqual([
        WRITTEN,
        options === OMIT
          ? 'pet <body> (pet): dog { breed: string }'
          : 'pet <body> (pet): dog { breed: string, secret: string }',
      ]);
      expect(reread(surface)).toEqual(reread(narrow(await parse(doc), undefined, options)));
    }
  });

  it('gives an emitter the kind of each group of the surface', async () => {
    const input = await parse(
      petsDoc({ openapi, content, parameterGroups: LOOKUP, bodyGroups: { pet: { dog: ['breed'], cat: ['indoor'] } } }),
    );
    const got: string[] = [];
    const emitter: Emitter = {
      language: 'test-lang',
      generateModels: () => [],
      generateEnums: () => [],
      generateResources: (services) => {
        got.push(...services.flatMap((s) => s.operations).flatMap(showGroups));
        return [];
      },
      generateClient: () => [],
      generateErrors: () => [],
      generateTests: () => [],
      fileHeader: () => '# generated',
    };
    await generate(input, emitter, { namespace: 'Pets', outputDir: '/nonexistent', dryRun: true, publicClient: true });
    expect(got).toEqual([WRITTEN, 'pet <body> (pet): dog { breed: string }']);
  });
});

// ---------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------

describe.each(VERSIONS)('#g29: the surface of an IR from JSON is the surface of the IR, OpenAPI %s', (openapi) => {
  const nullable = (schema: unknown) =>
    openapi === '3.0.3' ? { nullable: true, allOf: [schema] } : { oneOf: [schema, { type: 'null' }] };

  /** Each way to write the body. In each, the run narrows the body to `Dog`. */
  const CONTENTS: [string, Record<string, unknown>][] = [
    ['an inline oneOf', { [JSON_TYPE]: oneOf('Dog', 'Cat') }],
    ['a $ref to a oneOf component', { [JSON_TYPE]: ref('DogOrCat') }],
    ['a nullable wrapper', { [JSON_TYPE]: nullable(ref('DogOrCat')) }],
    ['an anyOf', { [JSON_TYPE]: { anyOf: [ref('Dog'), ref('Cat')] } }],
    [
      'a discriminator with a mapping',
      {
        [JSON_TYPE]: {
          ...oneOf('Dog', 'Cat'),
          discriminator: {
            propertyName: 'kind',
            mapping: { dog: '#/components/schemas/Dog', cat: '#/components/schemas/Cat' },
          },
        },
      },
    ],
    [
      'two media types: the run drops the JSON body',
      { [JSON_TYPE]: oneOf('Cat', 'Bird'), [FORM_TYPE]: oneOf('Dog', 'Bird') },
    ],
    ['two media types that stay', { [JSON_TYPE]: oneOf('Dog', 'Cat'), [FORM_TYPE]: oneOf('Dog', 'Bird') }],
  ];

  /** Groups of parameters: in each location, and with the names of fields of the body. */
  const PARAMETER_SETS: [string, Groups | undefined, unknown[]?][] = [
    ['no group of parameters', undefined],
    ['query parameters', { lookup: { by_indoor: ['indoor'], by_q: ['q'] } }],
    [
      'a path, a header and a cookie parameter',
      { lookup: { by_id: ['id'], by_breed: ['breed', 'q'], by_session: ['session'] } },
    ],
    ['a member with an omitted name', { lookup: { by_secret: [SECRET, 'q'], by_q: ['q'] }, pet: { cat: ['indoor'] } }],
    ['a parameter of the type of a body model', { lookup: { by_filter: ['filter'], by_q: ['q'] } }, [FILTER]],
  ];

  const BODY_SETS: [string, Groups | undefined][] = [
    ['no body group', undefined],
    ['a body group', { pet: { dog: ['breed', SECRET], cat: ['indoor'], named: ['name'] } }],
    [
      'a body group with the name of the group of parameters',
      { lookup: { by_breed: ['breed'], by_indoor: ['indoor'] } },
    ],
    ['a member whose type is a model', { pet: { dog: ['owner', 'breed'], cat: ['indoor'] } }],
  ];

  const cases = CONTENTS.flatMap(([body, content]) =>
    PARAMETER_SETS.flatMap(([parameters, parameterGroups, more]) =>
      BODY_SETS.flatMap(([fields, bodyGroups]) =>
        [false, true].map((other) => {
          const groups = { parameterGroups, bodyGroups };
          const paths = other ? importPet(content, groups, more) : {};
          const doc = petsDoc({ openapi, content, ...groups, parameters: more, paths });
          const label = `${body}; ${parameters}; ${fields}${other ? '; beside an operation marked as a whole' : ''}`;
          return [label, doc] as const;
        }),
      ),
    ),
  );

  it.each(cases)('%s', async (_label, doc) => {
    const input = await parse(doc);
    for (const hints of [undefined, hintsFor(input)]) {
      for (const options of [{}, OMIT]) {
        const direct = narrow(input, hints, options);
        // 1. The first run: the IR went through JSON.
        expect(reread(narrow(reread(input), reread(hints), options))).toEqual(reread(direct));
        // 2. A later run with one more name: the surface went through JSON.
        const read = reread(direct);
        const later = toPublicClientSurface(read.spec, read.operationHints, OMIT);
        expect(reread(later)).toEqual(reread(toPublicClientSurface(direct.spec, direct.operationHints, OMIT)));
        // 3. A group of parameters stays as written, and each group of the surface says its kind.
        //    Since follow-up G02 one thing leaves such a group: a member with a name of
        //    `omitFields`, with its parameter. Before that, the group was the group of the document
        //    with the option too.
        const surfaces: [PublicClientSurface, PublicClientOptions][] = [
          [direct, options],
          [narrow(reread(input), reread(hints), options), options],
          [later, OMIT],
        ];
        for (const [surface, ran] of surfaces) {
          for (const op of allOps(surface.spec)) {
            expect(reread(groupsOfKind(op, 'parameter'))).toEqual(
              reread(withoutOmittedMembers(groupsOfKind(opNamed(input, op.name), 'parameter'), ran)),
            );
            expect((op.parameterGroups ?? []).every((g) => g.kind === 'parameter' || g.kind === 'body')).toBe(true);
          }
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// An IR without the key
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g29: an IR without the key is read by the objects, as before, OpenAPI %s', (openapi) => {
  const content = { [JSON_TYPE]: oneOf('Dog', 'Cat') };
  const show = (o: Operation): string[] => showGroups(o).map((line) => line.replace(' <undefined>', ''));

  const cases: [string, Pick<PetsDoc, 'parameterGroups' | 'bodyGroups'>, PublicClientOptions, string[], string[]][] = [
    [
      'a group of parameters, and the body has no field of those names',
      { parameterGroups: { lookup: { by_indoor: ['indoor'], by_q: ['q'] } } },
      {},
      ['lookup (lookup): by_indoor { indoor: integer } | by_q { q: string }'],
      [],
    ],
    [
      'a group of parameters, and the body has a field `breed`',
      { parameterGroups: { lookup: { by_breed: ['breed'], by_q: ['q'] } } },
      {},
      ['lookup (lookup): by_breed { breed: integer } | by_q { q: string }'],
      ['lookup (lookup): by_breed { breed: integer }'],
    ],
    [
      // Before follow-up G02 the shared objects gave `by_secret { secret: integer, q: string }`.
      'a group of parameters with a member `secret`, and `omitFields`',
      { parameterGroups: { lookup: { by_secret: [SECRET, 'q'], by_q: ['q'] } } },
      OMIT,
      ['lookup (lookup): by_secret { q: string } | by_q { q: string }'],
      [],
    ],
    [
      'a body group beside a group of parameters with the same name',
      {
        parameterGroups: { pet: { dog: ['breed'], cat: ['indoor'] } },
        bodyGroups: { pet: { dog: ['breed'], cat: ['indoor'] } },
      },
      {},
      [
        'pet (post_Pets_createPet_pet): dog { breed: integer } | cat { indoor: integer }',
        'pet (post_Pets_createPet_pet_2): dog { breed: string }',
      ],
      [
        'pet (post_Pets_createPet_pet): dog { breed: integer }',
        'pet (post_Pets_createPet_pet_2): dog { breed: string }',
      ],
    ],
  ];

  it.each(cases)('%s', async (_label, groups, options, shared, fromJson) => {
    const input = await parse(petsDoc({ openapi, content, ...groups }));
    const older = withoutKind(input);
    // The objects are shared: the result is the result for the IR with the key, without the key.
    expect(show(opNamed(narrow(older, undefined, options).spec))).toEqual(shared);
    expect(narrow(older, undefined, options)).toEqual(withoutKindOf(narrow(input, undefined, options)));
    // The objects are not shared: each member is read as a field of the body, as before the key.
    expect(show(opNamed(narrow(reread(older), undefined, options).spec))).toEqual(fromJson);
  });

  /** A surface without the key in each of its groups. */
  function withoutKindOf(surface: PublicClientSurface): PublicClientSurface {
    return { ...surface, spec: withoutKind(surface.spec) };
  }
});

// ---------------------------------------------------------------------------
// Left as it is
// ---------------------------------------------------------------------------

describe.each(ONE_VERSION)('#g29: left as it is, OpenAPI %s', (openapi) => {
  it('keeps the doc text of a dropped body when the IR does not share the type of the body', async () => {
    // Not a property of a group. The run finds the entry of `requestBodyContents` that `requestBody`
    // was read from by the object of its type (`narrowBodies`). The run drops that entry here, and it
    // reads the doc text of the body again only when it finds the entry.
    const input = await parse(
      petsDoc({
        openapi,
        content: {
          [JSON_TYPE]: { description: 'The JSON pets.', ...oneOf('Cat', 'Bird') },
          [FORM_TYPE]: { description: 'The form pets.', ...oneOf('Dog', 'Bird') },
        },
        parameterGroups: { lookup: { by_indoor: ['indoor'], by_q: ['q'] } },
      }),
    );
    expect(opNamed(input).requestBodyDescription).toBe('The JSON pets.');
    const direct = narrow(input);
    expect(opNamed(direct.spec).requestBodyDescription).toBe('The form pets.');
    const fromJson = narrow(reread(input));
    expect(opNamed(fromJson.spec).requestBodyDescription).toBe('The JSON pets.');
    // Nothing else differs, and the groups are the same.
    const withText = (surface: PublicClientSurface, text: string): unknown => {
      const copy = reread(surface);
      opNamed(copy.spec).requestBodyDescription = text;
      return copy;
    };
    expect(withText(fromJson, 'The form pets.')).toEqual(reread(direct));
    // A surface has no such entry: a later run over a surface from JSON gives the same result.
    const later = toPublicClientSurface(reread(direct).spec, reread(direct).operationHints, OMIT);
    expect(reread(later)).toEqual(reread(toPublicClientSurface(direct.spec, direct.operationHints, OMIT)));
  });
});

// ---------------------------------------------------------------------------
// An IR built by hand
// ---------------------------------------------------------------------------

describe('#g29: an IR built by hand', () => {
  const string: TypeRef = { kind: 'primitive', type: 'string' };
  const param = (name: string): Parameter => ({ name, type: string, required: false });
  const model = (name: string, field: string, marked: boolean) => ({
    name,
    fields: [{ name: field, type: string, required: false }],
    ...(marked ? { extensions: MARK } : {}),
  });

  /** `createPet` with the body `(Dog | Cat)`, the query parameter `indoor`, and the groups `groups`. */
  function api(indoor: Parameter, groups: ParameterGroup[]): ApiSpec {
    return {
      name: 'Pets',
      version: '1.0.0',
      baseUrl: 'https://example.com',
      services: [
        {
          name: 'Pets',
          operations: [
            {
              name: 'createPet',
              httpMethod: 'post',
              path: '/pets',
              pathParams: [],
              queryParams: [indoor],
              headerParams: [],
              requestBody: {
                kind: 'union',
                variants: [
                  { kind: 'model', name: 'Dog' },
                  { kind: 'model', name: 'Cat' },
                ],
              },
              response: { kind: 'primitive', type: 'unknown' },
              errors: [],
              injectIdempotencyKey: false,
              parameterGroups: groups,
            },
          ],
        },
      ],
      models: [model('Dog', 'breed', true), model('Cat', 'indoor', false)],
      enums: [],
      sdk: defaultSdkBehavior(),
    };
  }
  const group = (kind: ParameterGroup['kind'] | undefined, members: Parameter[]): ParameterGroup => ({
    name: 'pet',
    ...(kind === undefined ? {} : { kind }),
    optional: true,
    variants: [
      { name: 'cat', parameters: members },
      { name: 'dog', parameters: [param('breed')] },
    ],
  });
  const variants = (surface: PublicClientSurface): string[] =>
    (opNamed(surface.spec).parameterGroups ?? []).flatMap((g) => g.variants.map((v) => v.name));

  it('reads the key, and not the object, for a group with the kind `body`', () => {
    // The member is the same object as the query parameter `indoor`. The key says that it is a
    // field of the body, and the narrowed body `Dog` has no such field.
    const indoor = param('indoor');
    expect(variants(narrow(api(indoor, [group('body', [indoor])])))).toEqual(['dog']);
    // Without the key the object says that the member is a parameter.
    expect(variants(narrow(api(indoor, [group(undefined, [indoor])])))).toEqual(['cat', 'dog']);
  });

  it('reads the key, and not the object, for a group with the kind `parameter`', () => {
    // The member is an object of its own. The key says that it is a parameter.
    const indoor = param('indoor');
    expect(variants(narrow(api(indoor, [group('parameter', [param('indoor')])])))).toEqual(['cat', 'dog']);
    // Without the key the object says that the member is a field of the body.
    expect(variants(narrow(api(indoor, [group(undefined, [param('indoor')])])))).toEqual(['dog']);
  });

  it('keeps the key in a group that the run changes', () => {
    const surface = narrow(api(param('indoor'), [group('body', [param('indoor')])]));
    expect(opNamed(surface.spec).parameterGroups).toEqual([
      { name: 'pet', kind: 'body', optional: true, variants: [{ name: 'dog', parameters: [param('breed')] }] },
    ]);
  });
});
