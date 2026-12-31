import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import ts from 'typescript';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { severityMeetsThreshold } from '../../src/compat/config.js';
import { diffSnapshots } from '../../src/compat/differ.js';
import type { CompatDiffResult } from '../../src/compat/differ.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatSnapshot, CompatSymbol, LanguageId } from '../../src/compat/ir.js';
import { keepsWhatWasRead } from '../../src/compat/parameter-types.js';
import type { ReadTypeContext } from '../../src/compat/parameter-types.js';
import type { CompatPolicyHints } from '../../src/compat/policy.js';
import { ALL_LANGUAGE_IDS, getDefaultPolicy } from '../../src/compat/policy.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import { declaredTypes } from '../../src/compat/type-graph.js';
import type { Extractor } from '../../src/compat/types.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { phpExtractor } from '../../src/compat/extractors/php.js';
import { createPythonExtractor, pythonExtractor } from '../../src/compat/extractors/python.js';

/**
 * #774: `compat-diff` downgrades a `return_type_changed` or a
 * `field_type_changed` to soft-risk when the new type is new and has every
 * field of the old one (a schema fork). It compared the fields' names only,
 * so a new type that keeps every name and widens a field's type was
 * downgraded too: `get(): Promise<Pet>` → a new `PetRecord { id: string;
 * name: string | number }` was soft-risk, exit 0, while
 * `const name: string = (await pets.get()).name` no longer compiles.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractors
// ---------------------------------------------------------------------------

type Files = Record<string, string>;
const roots: string[] = [];

function writeSdk(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-774-'));
  roots.push(root);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const exitCode = (diff: CompatDiffResult): number =>
  diff.changes.some((change) => severityMeetsThreshold(change.severity, 'breaking')) ? 1 : 0;

const FORK = 'soft-risk, fork hint';
const RENAME = 'soft-risk, rename hint';
const SUBTYPE = 'soft-risk, declared-subtype hint';

/** Which rule wrote a change's hint. */
function hintOf(remediation: string | undefined): string {
  if (remediation === undefined) return '';
  const rules: [string, string][] = [
    ['looks like', 'fork hint'],
    ['narrows to a declared subtype', 'declared-subtype hint'],
    ['matches recorded rename', 'rename hint'],
    ['Owned by renamed symbol', 'renamed-owner hint'],
    ['appears to have been renamed', 'rename advisory'],
    ['accepts every argument callers pass today', 'accepted-parameter hint'],
  ];
  return `, ${rules.find(([needle]) => remediation.includes(needle))?.[1] ?? 'another hint'}`;
}

/** The retype line of a member or a method: its severity and the rule that wrote its hint. */
function lineOf(diff: CompatDiffResult, symbol: string): string {
  const changes = diff.changes.filter(
    (change) =>
      change.symbol === symbol &&
      (change.category === 'field_type_changed' || change.category === 'return_type_changed'),
  );
  if (changes.length !== 1) return `${changes.length} retypes`;
  return `${changes[0].severity}${hintOf(changes[0].remediation)}`;
}

/** `oagen compat-extract` on both SDKs, then `oagen compat-diff`. */
async function compatDiff(extractor: Extractor, oldFiles: Files, newFiles: Files) {
  const oldRoot = writeSdk(oldFiles);
  const newRoot = writeSdk(newFiles);
  const baseline = apiSurfaceToSnapshot(await extractor.extract(oldRoot));
  const candidate = apiSurfaceToSnapshot(await extractor.extract(newRoot));
  const diff = diffSnapshots(baseline, candidate);
  return { oldRoot, newRoot, baseline, candidate, diff, report: formatHumanSummary(diff), exitCode: exitCode(diff) };
}

/** `tsc -p <root>`: the diagnostics of one file of the SDK's program, each as `line: TScode`. */
function compile(root: string, file: string): { line: number; code: string }[] {
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile).config,
    ts.sys,
    root,
  );
  const program = ts.createProgram(config.fileNames, config.options);
  const source = program.getSourceFile(join(root, file))!;
  return program.getSemanticDiagnostics(source).map((diagnostic) => ({
    line: source.getLineAndCharacterOfPosition(diagnostic.start!).line + 1,
    code: `TS${diagnostic.code}`,
  }));
}

const TSCONFIG = JSON.stringify({
  compilerOptions: { strict: true, noEmit: true },
  include: ['src', 'reader.ts'],
});

// ---------------------------------------------------------------------------
// The issue's SDKs
// ---------------------------------------------------------------------------

const pet = (name = 'string') => `export interface Pet { id: string; name: ${name} }\n`;
const record = (fields: string) => `export interface PetRecord { ${fields} }\n`;
const client = (members: string) => `\nexport declare class PetsClient {\n  ${members}\n}\n`;
const WIDER = record('id: string; name: string | number');
const getter = (type: string) => client(`get(id: string): Promise<${type}>;`);

/** A reader written against the old SDK: it holds `expression` in a variable of the type `name` had. */
const reading = (expression: string, type = 'string') => `import { PetsClient } from './src/index';

declare const pets: PetsClient;

export async function read(): Promise<${type}> {
  const name: ${type} = ${expression};
  return name;
}
`;
const READS_GET = reading("(await pets.get('1')).name");

const nodePair = (oldSource: string, newSource: string, reader: string) =>
  compatDiff(
    nodeExtractor,
    { 'tsconfig.json': TSCONFIG, 'src/index.ts': oldSource, 'reader.ts': reader },
    { 'tsconfig.json': TSCONFIG, 'src/index.ts': newSource, 'reader.ts': reader },
  );

/** The retype lines of a report, and whether the reader written for the old SDK compiles against each side. */
async function issueRow(oldSource: string, newSource: string, reader: string) {
  const result = await nodePair(oldSource, newSource, reader);
  const retypes = result.diff.changes
    .filter((change) => change.severity !== 'additive')
    .map((change) => `${change.category} ${change.symbol}: ${change.severity}${hintOf(change.remediation)}`)
    .sort();
  expect(compile(result.oldRoot, 'reader.ts')).toEqual([]);
  return { retypes, exit: result.exitCode, reader: compile(result.newRoot, 'reader.ts').map(({ code }) => code) };
}

describe("#774 the issue's SDKs: a return or a field retyped to a new type whose field is wider", () => {
  it('reports the return as breaking, without the fork hint, and compat-diff exits 1', async () => {
    const result = await nodePair(
      pet() + client('update(pet: Pet): Promise<Pet>;'),
      pet() + WIDER + client('update(pet: PetRecord): Promise<PetRecord>;'),
      reading("(await pets.update({ id: '1', name: 'Rex' })).name"),
    );
    // The parameter line is right as it was (#752): the wider type takes every argument.
    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 1 soft-risk, 3 additive

        Breaking:
          [return_type_changed] PetsClient.update — Return type changed for \`PetsClient.update\` from \`Promise<Pet>\` to \`Promise<PetRecord>\`

        Soft-risk:
          [parameter_type_narrowed] PetsClient.update — Parameter type changed for \`pet\` on \`PetsClient.update\`
            hint: Parameter type swap from \`Pet\` to \`PetRecord\` accepts every argument callers pass today — \`PetRecord\` keeps every field of \`Pet\` and requires none that \`Pet\` did not. Call sites continue to compile; only code that names \`Pet\` explicitly may want the new type.

        Additive: 3 new symbol(s)"
    `);
    expect(result.exitCode).toBe(1);
    // What the report now says: the reader written against `old` does not compile against `new`.
    expect(compile(result.oldRoot, 'reader.ts')).toEqual([]);
    expect(compile(result.newRoot, 'reader.ts')).toEqual([{ line: 6, code: 'TS2322' }]);
  });

  it('reports the return alone, and a field of a returned type, the same way', async () => {
    expect(await issueRow(pet() + getter('Pet'), pet() + WIDER + getter('PetRecord'), READS_GET)).toEqual({
      retypes: ['return_type_changed PetsClient.get: breaking'],
      exit: 1,
      reader: ['TS2322'],
    });
    const owner = (type: string) => `export interface Owner { pet: ${type} }\n`;
    const getOwner = client('getOwner(id: string): Promise<Owner>;');
    expect(
      await issueRow(
        pet() + owner('Pet') + getOwner,
        pet() + WIDER + owner('PetRecord') + getOwner,
        reading("(await pets.getOwner('1')).pet.name"),
      ),
    ).toEqual({ retypes: ['field_type_changed Owner.pet: breaking'], exit: 1, reader: ['TS2322'] });
  });

  it('keeps the downgrade for a new type whose kept fields have the same types, with fields added', async () => {
    const result = await nodePair(
      pet() + getter('Pet'),
      pet() + record('id: string; name: string; tag?: string') + getter('PetRecord'),
      READS_GET,
    );
    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        0 breaking, 1 soft-risk, 4 additive

        Soft-risk:
          [return_type_changed] PetsClient.get — Return type changed for \`PetsClient.get\` from \`Promise<Pet>\` to \`Promise<PetRecord>\`
            hint: Schema \`PetRecord\` looks like \`Pet\` with additional fields. Consider adding the new fields to \`Pet\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.

        Additive: 4 new symbol(s)"
    `);
    expect(result.exitCode).toBe(0);
    expect(compile(result.newRoot, 'reader.ts')).toEqual([]);
  });

  it('keeps the downgrade on a field callers only write: the wider type takes every value they pass', async () => {
    const create = (type: string) =>
      `export interface CreatePetOptions { pet: ${type} }\n` +
      client('create(options: CreatePetOptions): Promise<void>;');
    const caller = `import { PetsClient } from './src/index';

declare const pets: PetsClient;

export const done = pets.create({ pet: { id: '1', name: 'Rex' } });
`;
    expect(await issueRow(pet() + create('Pet'), pet() + WIDER + create('PetRecord'), caller)).toEqual({
      retypes: [`field_type_changed CreatePetOptions.pet: ${FORK}`],
      exit: 0,
      reader: [],
    });
  });

  it('weighs the kept field one way: a type the old field takes is kept, the old type under another name or not', async () => {
    // Narrower: every `string` is a `string | number`.
    expect(
      await issueRow(
        pet('string | number') + getter('Pet'),
        pet('string | number') + record('id: string; name: string') + getter('PetRecord'),
        reading("(await pets.get('1')).name", 'string | number'),
      ),
    ).toEqual({ retypes: [`return_type_changed PetsClient.get: ${FORK}`], exit: 0, reader: [] });
    // Optional in the new type: a reader finds it missing.
    expect(
      await issueRow(
        pet() + getter('Pet'),
        pet() + record('id: string; name?: string') + getter('PetRecord'),
        READS_GET,
      ),
    ).toEqual({ retypes: ['return_type_changed PetsClient.get: breaking'], exit: 1, reader: ['TS2322'] });
  });

  it('asks a kept field of another declared type the same question in turn', async () => {
    const nested = (ownerType: string) => `{ id: string; owner: ${ownerType} }`;
    const owners = (fields: string) =>
      `export interface Owner { name: string }\nexport interface OwnerRecord { ${fields} }\n` +
      `export interface Pet ${nested('Owner')}\nexport interface PetRecord ${nested('OwnerRecord')}\n` +
      getter('PetRecord');
    const old = `export interface Owner { name: string }\nexport interface Pet ${nested('Owner')}\n` + getter('Pet');
    const reader = reading("(await pets.get('1')).owner.name");
    expect(await issueRow(old, owners('name: string | number'), reader)).toEqual({
      retypes: ['return_type_changed PetsClient.get: breaking'],
      exit: 1,
      reader: ['TS2322'],
    });
    expect(await issueRow(old, owners('name: string; code: string'), reader)).toEqual({
      retypes: [`return_type_changed PetsClient.get: ${FORK}`],
      exit: 0,
      reader: [],
    });
    // The shape the fork rule was written for: a list of a type that only adds a field.
    const listOf = (name: string, item: string) => `export interface ${name} { data: ${item}[] }\n`;
    const list = (type: string) => client(`list(): Promise<${type}>;`);
    expect(
      await issueRow(
        pet() + listOf('PetList', 'Pet') + list('PetList'),
        pet() +
          record('id: string; name: string; tag?: string') +
          listOf('PetList', 'Pet') +
          listOf('PetRecordList', 'PetRecord') +
          list('PetRecordList'),
        reading('(await pets.list()).data[0]!.name'),
      ),
    ).toEqual({ retypes: [`return_type_changed PetsClient.list: ${FORK}`], exit: 0, reader: [] });
  });

  it('leaves a recorded rename as it was: the removal of the old type is the breaking line', async () => {
    expect(await issueRow(pet() + getter('Pet'), WIDER + getter('PetRecord'), READS_GET)).toEqual({
      retypes: [
        `return_type_changed PetsClient.get: ${RENAME}`,
        'symbol_removed Pet.id: soft-risk, renamed-owner hint',
        'symbol_removed Pet.name: soft-risk, renamed-owner hint',
        'symbol_removed Pet: breaking, rename advisory',
      ],
      exit: 1,
      reader: ['TS2322'],
    });
  });

  it('reports the same retype of a Python model', async () => {
    const python = (models: string, returned: string): Files => ({
      'src/petstore/__init__.py': 'from .models import *\nfrom .client import *\n',
      'src/petstore/models.py': `from pydantic import BaseModel\n\n\n${models}`,
      'src/petstore/client.py': `from .models import ${returned}\n\n\nclass PetsClient:\n    def get(self, pet_id: str) -> ${returned}:\n        raise NotImplementedError\n`,
    });
    const pyPet = 'class Pet(BaseModel):\n    id: str\n    name: str\n';
    const result = await compatDiff(
      pythonExtractor,
      python(pyPet, 'Pet'),
      python(`${pyPet}\n\nclass PetRecord(BaseModel):\n    id: str\n    name: str | int\n`, 'PetRecord'),
    );
    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 0 soft-risk, 3 additive

        Breaking:
          [return_type_changed] PetsClient.get — Return type changed for \`PetsClient.get\` from \`Pet\` to \`PetRecord\`

        Additive: 3 new symbol(s)"
    `);
    expect(result.exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// TypeScript: every row against `tsc --strict`
// ---------------------------------------------------------------------------

// #region rows

/** Why a row's line and its reader disagree. */
type Why =
  /** The rule reads a text and the snapshot, not what a word of the language
   *  means: a literal's primitive, `unknown` (#752). */
  | 'word'
  /** Nothing says how a generic uses its argument, but for a promise and a
   *  collection (#750). */
  | 'generic'
  /** A function type is compared as a text: its parameters and its result
   *  vary in opposite directions. */
  | 'function'
  /** A type the snapshot does not declare: one the SDK does not export. */
  | 'undeclared'
  /** What stands around the two names of the retype itself is not read (#751). */
  | 'around'
  /** The new type is not new: a swap to a type that already existed is no fork. */
  | 'existing'
  /** The field is supplied too, and the new type asks more of its writers (#771). */
  | 'supplied'
  /** The retype also changes when the value may be absent (#765). */
  | 'absence'
  /** The rename rule, which this leaves as it was: the old type's removal is
   *  the breaking line of the report. A line that is soft-risk while its
   *  reader no longer compiles. */
  | 'rename'
  /** A class's method is no field: the fork rule compares the properties of
   *  two classes and none of their methods, as before. The other line that
   *  is soft-risk while its reader no longer compiles. */
  | 'method';

interface Row {
  id: string;
  /** Declarations of each side; `$` is the row's number, so no two rows share a type. */
  old: string;
  new: string;
  /** Members of the client class on each side. */
  methods: [old: string, new: string];
  /** Statements a reader wrote for the old SDK, inside an async function.
   *  `client` is the client, `sdk` the SDK's module. */
  read: string;
  /** A value the reader is handed, as a parameter of that function. */
  given?: string;
  /** The member or method whose retype is the row's line. */
  symbol: string;
  /** The row's line on this branch. */
  line: string;
  why?: Why;
}

const PROMISED: [string, string] = ['get$(): Promise<Pet$>;', 'get$(): Promise<PetB$>;'];

/** `kept: T`, or `kept?: T` for a type written `?T`. */
const keptField = (type: string) => (type.startsWith('?') ? `kept?: ${type.slice(1)}` : `kept: ${type}`);

/**
 * A fork whose one kept field goes from `oldType` to `newType`: `Pet$` stays,
 * and `get$` returns the new `PetB$`. The reader holds the field in a
 * variable of the type it had (`as`, where the type is not its own text).
 */
function kept(
  id: string,
  [oldType, newType]: [string, string],
  line: string,
  over: { types?: [old: string, new: string]; as?: string; more?: string; why?: Why } = {},
): Row {
  const [oldTypes, newTypes] = over.types ?? ['', ''];
  const petOld = `export interface Pet$ { id: string; ${keptField(oldType)} }`;
  const readAs = over.as ?? (oldType.startsWith('?') ? `${oldType.slice(1)} | undefined` : oldType);
  return {
    id,
    old: `${oldTypes}${petOld}`,
    new: `${newTypes}${petOld}\nexport interface PetB$ { id: string; ${keptField(newType)}${over.more ?? ''} }`,
    methods: PROMISED,
    read: `const value = await client.get$();\n  const kept: ${readAs} = value.kept;\n  return kept;`,
    symbol: 'Client.get$',
    line,
    ...(over.why ? { why: over.why } : {}),
  };
}

/** A kept field of a named type: `Owner$` on the old side, `OwnerB$` on the new one. */
function named(
  id: string,
  line: string,
  [ownerOld, ownerNew]: [string, string],
  over: { texts?: [string, string]; as?: string; why?: Why; more?: [string, string] } = {},
): Row {
  const [oldMore, newMore] = over.more ?? ['', ''];
  return kept(id, over.texts ?? ['Owner$', 'OwnerB$'], line, {
    types: [`${oldMore}${ownerOld}\n`, `${oldMore}${newMore}${ownerOld}\n${ownerNew}\n`],
    as: over.as ?? 'sdk.Owner$',
    ...(over.why ? { why: over.why } : {}),
  });
}

const OWNER = 'export interface Owner$ { name: string }';
const OWNER_MORE = 'export interface OwnerB$ { name: string; code?: string }';
const OWNER_WIDER = 'export interface OwnerB$ { name: string | number }';

/** The two types of every line row: `PetB$` keeps `kept` as it was and adds a field, or widens it. */
const PET = 'export interface Pet$ { id: string; kept: string }';
const ADDED = 'export interface PetB$ { id: string; kept: string; tag?: string }';
const WIDENED = 'export interface PetB$ { id: string; kept: string | number }';

/**
 * A row twice, for where the retype stands: the new type adds a field, or
 * widens `kept`. `build` is handed the new type and says the rest; `lines`
 * are the two rows' lines.
 */
function line(
  id: string,
  [added, wider]: [string, string],
  build: (petB: string) => Omit<Row, 'id' | 'line' | 'why'>,
  why: [Why?, Why?] = [],
): Row[] {
  return [
    { id: `${id}/added`, ...build(ADDED), line: added, ...(why[0] ? { why: why[0] } : {}) },
    { id: `${id}/wider`, ...build(WIDENED), line: wider, ...(why[1] ? { why: why[1] } : {}) },
  ];
}

const READ_KEPT = (expression: string, type = 'string') => `const kept: ${type} = ${expression};\n  return kept;`;

/** `Opts$.pet` moves from `Pet$` to `PetB$`; `methods` say who takes and who returns `Opts$`. */
const optsLine = (methods: string, read: string) => (petB: string) => ({
  old: `${PET}\nexport interface Opts$ { id: string; pet: Pet$ }`,
  new: `${PET}\n${petB}\nexport interface Opts$ { id: string; pet: PetB$ }`,
  methods: [methods, methods] as [string, string],
  read,
  symbol: 'Opts$.pet',
});
const WRITES = "client.create$({ id: '1', pet: { id: '1', kept: 'x' } });";

const ROWS: Row[] = [
  // --- The kept field: the same, wider, narrower, another type ---------------
  kept('kept/same', ['string', 'string'], FORK),
  kept('kept/same/added-optional', ['string', 'string'], FORK, { more: '; tag?: string' }),
  kept('kept/same/added-required', ['string', 'string'], FORK, { more: '; tag: string' }),
  kept('kept/wider', ['string', 'string | number'], 'breaking'),
  kept('kept/union-member-more', ['string | number', 'string | number | boolean'], 'breaking'),
  kept('kept/literal-more', ["'a' | 'b'", "'a' | 'b' | 'c'"], 'breaking'),
  kept('kept/narrower', ['string | number', 'string'], FORK),
  kept('kept/union-member-fewer', ['string | number | boolean', 'number | string'], FORK),
  kept('kept/literal-fewer', ["'a' | 'b'", "'a'"], FORK),
  kept('kept/other-primitive', ['string', 'number'], 'breaking'),
  kept('kept/primitive-for-literal', ["'a' | 'b'", 'string'], 'breaking'),
  kept('kept/literal-for-primitive', ['string', "'a' | 'b'"], 'breaking', { why: 'word' }),
  kept('kept/for-unknown', ['unknown', 'string'], 'breaking', { why: 'word' }),
  kept('kept/to-unknown', ['string', 'unknown'], 'breaking'),

  // --- Optional and nullable, added and removed ------------------------------
  kept('absent/optional-added', ['string', '?string'], 'breaking'),
  kept('absent/undefined-added', ['string', 'string | undefined'], 'breaking'),
  kept('absent/null-added', ['string', 'string | null'], 'breaking'),
  kept('absent/optional-removed', ['?string', 'string'], FORK),
  kept('absent/undefined-removed', ['string | undefined', 'string'], FORK),
  kept('absent/null-removed', ['string | null', 'string'], FORK),
  kept('absent/optional-both', ['?string', '?string'], FORK),
  kept('absent/optional-both/wider', ['?string', '?string | number'], 'breaking'),
  kept('absent/optional-both/narrower', ['?string | number', '?string'], FORK),
  // One absence under two spellings: a reader gets `string | undefined` from both.
  kept('absent/optional-to-undefined', ['?string', 'string | undefined'], FORK),
  kept('absent/undefined-to-optional', ['string | undefined', '?string'], FORK),
  kept('absent/null-to-optional', ['string | null', '?string'], 'breaking'),
  kept('absent/optional-to-null', ['?string', 'string | null'], 'breaking'),
  kept('absent/null-to-undefined', ['string | null', 'string | undefined'], 'breaking'),

  // --- Arrays ----------------------------------------------------------------
  kept('array/same', ['string[]', 'string[]'], FORK),
  kept('array/element-wider', ['string[]', '(string | number)[]'], 'breaking'),
  kept('array/element-narrower', ['(string | number)[]', 'string[]'], FORK),
  kept('array/to-readonly', ['string[]', 'readonly string[]'], 'breaking'),
  kept('array/from-readonly', ['readonly string[]', 'string[]'], FORK),
  kept('array/of-one', ['string', 'string[]'], 'breaking'),
  kept('array/to-one', ['string[]', 'string'], 'breaking'),
  kept('array/tuple-same', ['[string, number]', '[string, number]'], FORK),

  // --- Another declared type --------------------------------------------------
  named('named/added-optional', FORK, [OWNER, OWNER_MORE]),
  named('named/added-required', FORK, [OWNER, 'export interface OwnerB$ { name: string; code: string }']),
  named('named/wider', 'breaking', [OWNER, OWNER_WIDER]),
  named('named/narrower', FORK, [
    'export interface Owner$ { name: string | number }',
    'export interface OwnerB$ { name: string }',
  ]),
  named('named/optional', 'breaking', [OWNER, 'export interface OwnerB$ { name?: string }']),
  named('named/field-fewer', 'breaking', [
    'export interface Owner$ { name: string; nick: string }',
    'export interface OwnerB$ { name: string }',
  ]),
  named('named/unrelated', 'breaking', [OWNER, 'export interface OwnerB$ { title: string }']),
  named('named/array', FORK, [OWNER, OWNER_MORE], { texts: ['Owner$[]', 'OwnerB$[]'], as: 'sdk.Owner$[]' }),
  named('named/array/wider', 'breaking', [OWNER, OWNER_WIDER], {
    texts: ['Owner$[]', 'OwnerB$[]'],
    as: 'sdk.Owner$[]',
  }),
  named('named/promise', FORK, [OWNER, OWNER_MORE], {
    texts: ['Promise<Owner$>', 'Promise<OwnerB$>'],
    as: 'Promise<sdk.Owner$>',
  }),
  named('named/promise/wider', 'breaking', [OWNER, OWNER_WIDER], {
    texts: ['Promise<Owner$>', 'Promise<OwnerB$>'],
    as: 'Promise<sdk.Owner$>',
  }),
  named('named/set', FORK, [OWNER, OWNER_MORE], { texts: ['Set<Owner$>', 'Set<OwnerB$>'], as: 'Set<sdk.Owner$>' }),
  named('named/nullable-both', FORK, [OWNER, OWNER_MORE], {
    texts: ['Owner$ | null', 'OwnerB$ | null'],
    as: 'sdk.Owner$ | null',
  }),
  named('named/nullable-added', 'breaking', [OWNER, OWNER_MORE], { texts: ['Owner$', 'OwnerB$ | null'] }),
  named('named/nullable-removed', FORK, [OWNER, OWNER_MORE], {
    texts: ['Owner$ | null', 'OwnerB$'],
    as: 'sdk.Owner$ | null',
  }),
  named('named/optional-both', FORK, [OWNER, OWNER_MORE], {
    texts: ['?Owner$', '?OwnerB$'],
    as: 'sdk.Owner$ | undefined',
  }),
  named('named/to-list', 'breaking', [OWNER, OWNER_MORE], { texts: ['Owner$', 'OwnerB$[]'] }),
  // A type that was there already takes the old one's place in the kept field.
  named('named/existing', FORK, [OWNER, ''], {
    texts: ['Owner$', 'Admin$'],
    more: ['export interface Admin$ { name: string; level: number }\n', ''],
  }),
  // Two levels down.
  named(
    'named/two-levels',
    FORK,
    [
      'export interface Owner$ { name: string; home: Home$ }',
      'export interface OwnerB$ { name: string; home: HomeB$ }',
    ],
    {
      more: ['export interface Home$ { city: string }\n', 'export interface HomeB$ { city: string; zip?: string }\n'],
    },
  ),
  named(
    'named/two-levels/wider',
    'breaking',
    [
      'export interface Owner$ { name: string; home: Home$ }',
      'export interface OwnerB$ { name: string; home: HomeB$ }',
    ],
    {
      more: ['export interface Home$ { city: string }\n', 'export interface HomeB$ { city: string | null }\n'],
    },
  ),
  // Two types that refer to themselves.
  named('named/tree', FORK, [
    'export interface Owner$ { name: string; children: Owner$[]; parent?: Owner$ }',
    'export interface OwnerB$ { name: string; children: OwnerB$[]; parent?: OwnerB$; depth?: number }',
  ]),
  named('named/tree/wider', 'breaking', [
    'export interface Owner$ { name: string; children: Owner$[]; parent?: Owner$ }',
    'export interface OwnerB$ { name: string; children: OwnerB$[]; parent?: OwnerB$ | null }',
  ]),
  // The declaration: an alias of an object type, an intersection, a class, `extends`.
  named('named/alias', FORK, [OWNER, 'export type OwnerB$ = { name: string; code?: string }']),
  named('named/alias/wider', 'breaking', [OWNER, 'export type OwnerB$ = { name: string | number }']),
  named('named/intersection', FORK, [OWNER, 'export type OwnerB$ = Owner$ & { code?: string }']),
  named('named/extends', FORK, [OWNER, 'export interface OwnerB$ extends Owner$ { code?: string }']),
  named('named/class', FORK, [
    'export declare class Owner$ { name: string; nick?: string }',
    'export declare class OwnerB$ { name: string; nick?: string; code?: string }',
  ]),
  named('named/class/wider', 'breaking', [
    'export declare class Owner$ { name: string }',
    'export declare class OwnerB$ { name: string | number }',
  ]),
  named('named/class/optional', 'breaking', [
    'export declare class Owner$ { name: string }',
    'export declare class OwnerB$ { name?: string }',
  ]),
  named('named/class-to-interface', FORK, ['export declare class Owner$ { name: string }', OWNER_MORE]),
  // A class's property records no optionality: its type text says when it may be missing.
  named('named/class-to-interface/optional', 'breaking', [
    'export declare class Owner$ { name: string }',
    'export interface OwnerB$ { name?: string }',
  ]),
  named('named/class-to-interface/optional-both', FORK, [
    'export declare class Owner$ { name?: string }',
    'export interface OwnerB$ { name?: string }',
  ]),
  named('named/interface-to-class/optional', 'breaking', [OWNER, 'export declare class OwnerB$ { name?: string }']),
  named('named/interface-to-class/optional-both', FORK, [
    'export interface Owner$ { name?: string }',
    'export declare class OwnerB$ { name?: string }',
  ]),
  // An index signature a reader reads any key through.
  named('named/index-kept', FORK, [
    'export interface Owner$ { name: string; [key: string]: string }',
    'export interface OwnerB$ { name: string; [key: string]: string }',
  ]),
  {
    ...named('named/index-dropped', 'breaking', [
      'export interface Owner$ { name: string; [key: string]: string }',
      'export interface OwnerB$ { name: string }',
    ]),
    read: 'const value = await client.get$();\n  const kept: string = value.kept.other;\n  return kept;',
  },
  {
    ...named('named/index-wider', 'breaking', [
      'export interface Owner$ { name: string; [key: string]: string }',
      'export interface OwnerB$ { name: string; [key: string]: string | number }',
    ]),
    read: 'const value = await client.get$();\n  const kept: string = value.kept.other;\n  return kept;',
  },
  // An object type written in place.
  kept('inline/added', ['{ a: string }', '{ a: string; b?: number }'], FORK),
  kept('inline/wider', ['{ a: string }', '{ a: string | number }'], 'breaking'),
  kept('inline/fewer', ['{ a: string; b: number }', '{ a: string }'], 'breaking'),
  kept('inline/to-named', ['{ a: string }', 'Shape$'], FORK, {
    types: ['', 'export interface Shape$ { a: string; b?: number }\n'],
  }),

  // --- Enums and type aliases ---------------------------------------------------
  // One enum on both sides that gained a member: its own line reports it.
  kept('enum/same-name-gained', ['Kind$', 'Kind$'], FORK, {
    types: ["export enum Kind$ { A = 'a', B = 'b' }\n", "export enum Kind$ { A = 'a', B = 'b', C = 'c' }\n"],
    as: 'sdk.Kind$',
  }),
  kept('enum/another-with-more', ['Kind$', 'KindB$'], 'breaking', {
    types: [
      "export enum Kind$ { A = 'a', B = 'b' }\n",
      "export enum Kind$ { A = 'a', B = 'b' }\nexport enum KindB$ { A = 'a', B = 'b', C = 'c' }\n",
    ],
    as: 'sdk.Kind$',
  }),
  kept('enum/another-with-the-same', ['Kind$', 'KindB$'], 'breaking', {
    types: [
      "export enum Kind$ { A = 'a', B = 'b' }\n",
      "export enum Kind$ { A = 'a', B = 'b' }\nexport enum KindB$ { A = 'a', B = 'b' }\n",
    ],
    as: 'sdk.Kind$',
  }),
  kept('alias/wider', ['Id$', 'IdB$'], 'breaking', {
    types: [
      'export type Id$ = string | number;\n',
      'export type Id$ = string | number;\nexport type IdB$ = string | number | boolean;\n',
    ],
    as: 'sdk.Id$',
  }),
  kept('alias/narrower', ['Id$', 'IdB$'], FORK, {
    types: [
      'export type Id$ = string | number | boolean;\n',
      'export type Id$ = string | number | boolean;\nexport type IdB$ = number | string;\n',
    ],
    as: 'sdk.Id$',
  }),
  kept('alias/same', ['Id$', 'Id$'], FORK, {
    types: ['export type Id$ = string | number;\n', 'export type Id$ = string | number;\n'],
    as: 'sdk.Id$',
  }),
  kept('alias/for-its-members', ['string | number', 'Id$'], FORK, {
    types: ['', 'export type Id$ = number | string;\n'],
  }),
  kept('alias/for-fewer-members', ['string', 'Id$'], 'breaking', {
    types: ['', 'export type Id$ = number | string;\n'],
  }),

  // --- Generics, functions, types the snapshot does not declare ---------------
  kept('generic/sdk-same', ['Page$<Item$>', 'Page$<Item$>'], FORK, {
    types: [
      'export interface Item$ { a: string }\nexport interface Page$<T> { data: T[] }\n',
      'export interface Item$ { a: string }\nexport interface Page$<T> { data: T[] }\n',
    ],
    as: 'sdk.Page$<sdk.Item$>',
  }),
  kept('generic/sdk-argument', ['Page$<Item$>', 'Page$<ItemB$>'], 'breaking', {
    types: [
      'export interface Item$ { a: string }\nexport interface Page$<T> { data: T[] }\n',
      'export interface Item$ { a: string }\nexport interface ItemB$ { a: string; b?: string }\nexport interface Page$<T> { data: T[] }\n',
    ],
    as: 'sdk.Page$<sdk.Item$>',
    why: 'generic',
  }),
  kept('generic/record', ['Record<string, Item$>', 'Record<string, ItemB$>'], 'breaking', {
    types: [
      'export interface Item$ { a: string }\n',
      'export interface Item$ { a: string }\nexport interface ItemB$ { a: string; b?: string }\n',
    ],
    as: 'Record<string, sdk.Item$>',
    why: 'generic',
  }),
  kept('generic/partial', ['Partial<Item$>', 'Partial<ItemB$>'], 'breaking', {
    types: [
      'export interface Item$ { a: string }\n',
      'export interface Item$ { a: string }\nexport interface ItemB$ { a: string; b?: string }\n',
    ],
    as: 'Partial<sdk.Item$>',
    why: 'generic',
  }),
  kept('generic/record-same', ['Record<string, string>', 'Record<string, string>'], FORK),
  kept('generic/map', ['Map<string, string>', 'Map<string, string | number>'], 'breaking'),
  kept('function/same', ['(pet: string) => void', '(pet: string) => void'], FORK),
  kept('function/result-wider', ['() => string', '() => string | number'], 'breaking', { as: '() => string' }),
  kept('function/result-narrower', ['() => string | number', '() => string'], 'breaking', {
    as: '() => string | number',
    why: 'function',
  }),
  kept('function/parameter-narrower', ['(pet: string | number) => void', '(pet: string) => void'], 'breaking', {
    as: '(pet: string | number) => void',
  }),
  kept('function/parameter-wider', ['(pet: string) => void', '(pet: string | number) => void'], 'breaking', {
    as: '(pet: string) => void',
    why: 'function',
  }),
  // A method the type declares is a member like any other.
  ...(
    [
      ['method/same', 'describe(): string', FORK],
      ['method/result-wider', 'describe(): string | number', 'breaking'],
    ] as const
  ).map(([id, method, expected]): Row => ({
    id,
    old: 'export interface Pet$ { id: string; describe(): string }',
    new: `export interface Pet$ { id: string; describe(): string }\nexport interface PetB$ { id: string; ${method} }`,
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).describe()'),
    symbol: 'Client.get$',
    line: expected,
  })),
  kept('global/same', ['Date', 'Date'], FORK),
  kept('global/wider', ['Date', 'Date | string'], 'breaking'),
  kept('undeclared/unexported', ['Hidden$', 'HiddenB$'], 'breaking', {
    types: [
      'interface Hidden$ { a: string }\n',
      'interface Hidden$ { a: string }\ninterface HiddenB$ { a: string; b?: string }\n',
    ],
    as: '{ a: string }',
    why: 'undeclared',
  }),

  // --- Where the retype stands ------------------------------------------------
  ...line('line/return', [FORK, 'breaking'], (petB) => ({
    old: PET,
    new: `${PET}\n${petB}`,
    methods: ['get$(): Pet$;', 'get$(): PetB$;'],
    read: READ_KEPT('client.get$().kept'),
    symbol: 'Client.get$',
  })),
  ...line('line/promise', [FORK, 'breaking'], (petB) => ({
    old: PET,
    new: `${PET}\n${petB}`,
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).kept'),
    symbol: 'Client.get$',
  })),
  ...line('line/array', [FORK, 'breaking'], (petB) => ({
    old: PET,
    new: `${PET}\n${petB}`,
    methods: ['get$(): Pet$[];', 'get$(): PetB$[];'],
    read: READ_KEPT('client.get$()[0]!.kept'),
    symbol: 'Client.get$',
  })),
  ...line('line/nullable', [FORK, 'breaking'], (petB) => ({
    old: PET,
    new: `${PET}\n${petB}`,
    methods: ['get$(): Pet$ | null;', 'get$(): PetB$ | null;'],
    read: READ_KEPT('client.get$()!.kept'),
    symbol: 'Client.get$',
  })),
  ...line('line/partial', [FORK, 'breaking'], (petB) => ({
    old: PET,
    new: `${PET}\n${petB}`,
    methods: ['get$(): Partial<Pet$>;', 'get$(): Partial<PetB$>;'],
    read: READ_KEPT('client.get$().kept', 'string | undefined'),
    symbol: 'Client.get$',
  })),
  // Under a `Partial` a reader allows for a missing `kept` already; the two types are asked as they are.
  {
    id: 'line/partial/optional',
    old: PET,
    new: `${PET}\nexport interface PetB$ { id: string; kept?: string }`,
    methods: ['get$(): Partial<Pet$>;', 'get$(): Partial<PetB$>;'],
    read: READ_KEPT('client.get$().kept', 'string | undefined'),
    symbol: 'Client.get$',
    line: 'breaking',
    why: 'around',
  },
  ...line(
    'line/field-of-returned',
    [FORK, 'breaking'],
    optsLine('get$(): Promise<Opts$>;', READ_KEPT('(await client.get$()).pet.kept')),
  ),
  ...line('line/class-property', [FORK, 'breaking'], (petB) => ({
    old: `${PET}\nexport declare class PetError$ { pet: Pet$ }`,
    new: `${PET}\n${petB}\nexport declare class PetError$ { pet: PetB$ }`,
    methods: ['', ''],
    given: 'error: sdk.PetError$',
    read: READ_KEPT('error.pet.kept'),
    symbol: 'PetError$.pet',
  })),
  ...line('line/unused-type', [FORK, 'breaking'], (petB) => ({
    old: `${PET}\nexport interface Event$ { pet: Pet$ }`,
    new: `${PET}\n${petB}\nexport interface Event$ { pet: PetB$ }`,
    methods: ['', ''],
    given: 'event: sdk.Event$',
    read: READ_KEPT('event.pet.kept'),
    symbol: 'Event$.pet',
  })),
  ...line('line/callback-parameter', [FORK, 'breaking'], (petB) => ({
    old: `${PET}\nexport interface Event$ { pet: Pet$ }`,
    new: `${PET}\n${petB}\nexport interface Event$ { pet: PetB$ }`,
    methods: ['on$(handler: (event: Event$) => void): void;', 'on$(handler: (event: Event$) => void): void;'],
    read: 'client.on$((event) => {\n    const kept: string = event.pet.kept;\n    void kept;\n  });',
    symbol: 'Event$.pet',
  })),
  // A type callers only build has no reader: the wider field takes every value they pass.
  ...line('line/only-built', [FORK, FORK], optsLine('create$(options: Opts$): void;', WRITES)),
  ...line('line/only-built/constructor', [FORK, FORK], (petB) => ({
    ...optsLine('', "new sdk.Store$({ id: '1', pet: { id: '1', kept: 'x' } });")(petB),
    old: `${PET}\nexport interface Opts$ { id: string; pet: Pet$ }\nexport declare class Store$ { constructor(options: Opts$); }`,
    new: `${PET}\n${petB}\nexport interface Opts$ { id: string; pet: PetB$ }\nexport declare class Store$ { constructor(options: Opts$); }`,
  })),
  // Taken and handed back: both are asked. The wider field breaks the reader.
  ...line(
    'line/taken-and-returned',
    [FORK, 'breaking'],
    optsLine(
      'save$(options: Opts$): Opts$;',
      `${WRITES.replace('create$', 'save$')}\n  ${READ_KEPT("client.save$({ id: '1', pet: { id: '1', kept: 'x' } }).pet.kept")}`,
    ),
  ),
  // Taken, and handed back in a part: read where the part keeps `pet`, required or not.
  ...line(
    'line/taken-and-returned/partial',
    [FORK, 'breaking'],
    optsLine(
      'create$(options: Opts$): void;\n  peek$(): Partial<Opts$>;',
      `${WRITES}\n  ${READ_KEPT('client.peek$().pet?.kept', 'string | undefined')}`,
    ),
  ),
  // The same part where the field turns optional as it is retyped (#765's
  // row): that reader allows for a missing `pet` already, so nothing is
  // newly missing and the downgrade is kept. It does not allow for another
  // type of `pet.kept`, which is why the wider row above is refused: the
  // one question asks for a member that is sure to be there, the other for
  // a member that is handed back at all.
  {
    id: 'line/taken-and-returned/partial/made-optional',
    old: `${PET}\nexport interface Opts$ { id: string; pet: Pet$ }`,
    new: `${PET}\n${ADDED}\nexport interface Opts$ { id: string; pet?: PetB$ }`,
    methods: [
      'create$(options: Opts$): void;\n  peek$(): Partial<Opts$>;',
      'create$(options: Opts$): void;\n  peek$(): Partial<Opts$>;',
    ],
    read: `${WRITES}\n  ${READ_KEPT('client.peek$().pet?.kept', 'string | undefined')}`,
    symbol: 'Opts$.pet',
    line: FORK,
  },
  {
    id: 'line/taken-and-returned/partial/made-optional/wider',
    old: `${PET}\nexport interface Opts$ { id: string; pet: Pet$ }`,
    new: `${PET}\n${WIDENED}\nexport interface Opts$ { id: string; pet?: PetB$ }`,
    methods: [
      'create$(options: Opts$): void;\n  peek$(): Partial<Opts$>;',
      'create$(options: Opts$): void;\n  peek$(): Partial<Opts$>;',
    ],
    read: `${WRITES}\n  ${READ_KEPT('client.peek$().pet?.kept', 'string | undefined')}`,
    symbol: 'Opts$.pet',
    line: 'breaking',
  },
  ...line(
    'line/taken-and-returned/pick-keeps',
    [FORK, 'breaking'],
    optsLine(
      "create$(options: Opts$): void;\n  peek$(): Pick<Opts$, 'pet'>;",
      `${WRITES}\n  ${READ_KEPT('client.peek$().pet.kept')}`,
    ),
  ),
  ...line(
    'line/taken-and-returned/omit-keeps',
    [FORK, 'breaking'],
    optsLine(
      "create$(options: Opts$): void;\n  peek$(): Omit<Opts$, 'id'>;",
      `${WRITES}\n  ${READ_KEPT('client.peek$().pet.kept')}`,
    ),
  ),
  ...line(
    'line/taken-and-returned/pick-drops',
    [FORK, FORK],
    optsLine(
      "create$(options: Opts$): void;\n  peek$(): Pick<Opts$, 'id'>;",
      `${WRITES}\n  ${READ_KEPT('client.peek$().id')}`,
    ),
  ),
  ...line(
    'line/taken-and-returned/omit-drops',
    [FORK, FORK],
    optsLine(
      "create$(options: Opts$): void;\n  peek$(): Omit<Opts$, 'pet'>;",
      `${WRITES}\n  ${READ_KEPT('client.peek$().id')}`,
    ),
  ),

  // --- The new type -------------------------------------------------------------
  ...(
    [
      ['new/extends', 'export interface PetB$ extends Pet$ { tag?: string }'],
      ['new/intersection', 'export type PetB$ = Pet$ & { tag?: string }'],
      ['new/alias', 'export type PetB$ = { id: string; kept: string; tag?: string }'],
      ['new/class', 'export declare class PetB$ { id: string; kept: string; tag?: string }'],
      ['new/required-field', 'export interface PetB$ { id: string; kept: string; tag: string }'],
    ] as const
  ).map(([id, petB]): Row => ({
    id,
    old: PET,
    new: `${PET}\n${petB}`,
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).kept'),
    symbol: 'Client.get$',
    line: FORK,
  })),
  ...(
    [
      ['new/alias/wider', 'export type PetB$ = { id: string; kept: string | number }'],
      ['new/intersection/wider', 'export type PetB$ = Omit<Pet$, "kept"> & { kept: string | number }'],
      ['new/class/wider', 'export declare class PetB$ { id: string; kept: string | number }'],
      // No fork, before as now: the new type lacks a field of the old one.
      ['new/field-removed', 'export interface PetB$ { id: string }'],
    ] as const
  ).map(([id, petB]): Row => ({
    id,
    old: PET,
    new: `${PET}\n${petB}`,
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).kept'),
    symbol: 'Client.get$',
    line: 'breaking',
  })),
  // The old type is a class, whose properties record no optionality.
  ...(
    [
      ['new/interface-for-class', 'kept: string', FORK],
      ['new/interface-for-class/optional', 'kept?: string', 'breaking'],
      ['new/interface-for-class/wider', 'kept: string | number', 'breaking'],
    ] as const
  ).map(([id, keptAs, expected]): Row => ({
    id,
    old: 'export declare class Pet$ { id: string; kept: string }',
    new: `export declare class Pet$ { id: string; kept: string }\nexport interface PetB$ { id: string; ${keptAs} }`,
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).kept'),
    symbol: 'Client.get$',
    line: expected,
  })),
  // A class's method is a callable of its own, which the fork rule never read.
  {
    id: 'new/class/method-dropped',
    old: 'export declare class Pet$ { id: string; kept: string; describe(): string; }',
    new: 'export declare class Pet$ { id: string; kept: string; describe(): string; }\nexport declare class PetB$ { id: string; kept: string; }',
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).describe()'),
    symbol: 'Client.get$',
    line: FORK,
    why: 'method',
  },
  // No fork either: a swap to a type that was there already.
  {
    id: 'new/existing',
    old: `${PET}\n${ADDED}`,
    new: `${PET}\n${ADDED}`,
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).kept'),
    symbol: 'Client.get$',
    line: 'breaking',
    why: 'existing',
  },
  // The declared-subtype rule, which this leaves as it was: the subtype is declared on both sides.
  {
    id: 'subtype/both-sides',
    old: `${PET}\nexport interface PetB$ extends Pet$ { tag?: string }`,
    new: `${PET}\nexport interface PetB$ extends Pet$ { tag?: string }`,
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).kept'),
    symbol: 'Client.get$',
    line: SUBTYPE,
  },
  // The rename rule, which this leaves as it was: the old type is gone. Each
  // row's fields are its own, so the old type is paired with no other row's.
  {
    id: 'rename/same',
    old: 'export interface Pet$ { id$: string; kept$: string }',
    new: 'export interface PetB$ { id$: string; kept$: string }',
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).kept$'),
    symbol: 'Client.get$',
    line: RENAME,
  },
  {
    id: 'rename/wider',
    old: 'export interface Pet$ { id$: string; kept$: string }',
    new: 'export interface PetB$ { id$: string; kept$: string | number }',
    methods: PROMISED,
    read: READ_KEPT('(await client.get$()).kept$'),
    symbol: 'Client.get$',
    line: RENAME,
    why: 'rename',
  },

  // --- With the two other questions, on one line --------------------------------
  // `Opts$.pet` on a type that is taken and handed back: what the retype says of
  // absence (#765), what the new type asks of its writers (#771) and what it
  // hands its readers. Soft-risk only when all three allow it.
  ...(
    [
      ['pet: PetB$', 'code?: string', 'kept: string', FORK, undefined],
      ['pet: PetB$', 'code?: string', 'kept: string | number', 'breaking', undefined],
      ['pet: PetB$', 'code: string', 'kept: string', 'breaking', undefined],
      ['pet: PetB$', 'code: string', 'kept: string | number', 'breaking', undefined],
      ['pet?: PetB$', 'code?: string', 'kept: string', 'breaking', undefined],
      ['pet?: PetB$', 'code?: string', 'kept: string | number', 'breaking', undefined],
      ['pet?: PetB$', 'code: string', 'kept: string', 'breaking', undefined],
      ['pet: PetB$ | null', 'code?: string', 'kept: string', 'breaking', undefined],
    ] as const
  ).map(([member, code, keptAs, expected], i): Row => ({
    id: `three-questions/${i}: ${member.replace('$', '')}; ${code}; ${keptAs}`,
    old: `${PET}\nexport interface Opts$ { id: string; pet: Pet$ }`,
    new: `${PET}\nexport interface PetB$ { id: string; ${keptAs}; ${code} }\nexport interface Opts$ { id: string; ${member} }`,
    methods: ['save$(options: Opts$): Opts$;', 'save$(options: Opts$): Opts$;'],
    read: `const saved = client.save$({ id: '1', pet: { id: '1', kept: 'x' } });\n  ${READ_KEPT('saved.pet.kept')}`,
    symbol: 'Opts$.pet',
    line: expected,
  })),
];

const numbered = (text: string, n: number) => text.replaceAll('$', String(n));

/** One side of the SDK the rows make up. */
function matrixSdk(side: 'old' | 'new'): string {
  const declarations = ROWS.map((row, n) => numbered(row[side], n)).join('\n');
  const methods = ROWS.map((row, n) => numbered(row.methods[side === 'old' ? 0 : 1], n))
    .filter((member) => member !== '')
    .map((member) => `  ${member}`)
    .join('\n');
  return `${declarations}\n\nexport declare class Client {\n${methods}\n}\n`;
}

const READER_HEAD = "import * as sdk from './src/index';\n\ndeclare const client: sdk.Client;\n";

/** The readers, one function per row, and the line each function starts at. */
function matrixReader(): { source: string; starts: number[] } {
  let source = READER_HEAD;
  const starts: number[] = [];
  ROWS.forEach((row, n) => {
    starts.push(source.split('\n').length);
    source += `export async function row${n}(${numbered(row.given ?? '', n)}) {\n  ${numbered(row.read, n)}\n}\n`;
  });
  return { source, starts };
}

// #endregion rows

/** A snapshot as an older oagen wrote it: without `keys` on any symbol, and without the policy hint unless `hint`. */
function without(snapshot: CompatSnapshot, keys: string[], hint = true): CompatSnapshot {
  const { parameterTypesAreStructural: _hint, ...policies } = snapshot.policies;
  return {
    ...snapshot,
    policies: hint ? snapshot.policies : (policies as CompatPolicyHints),
    symbols: snapshot.symbols.map(
      (symbol) => Object.fromEntries(Object.entries(symbol).filter(([key]) => !keys.includes(key))) as CompatSymbol,
    ),
  };
}

describe('#774 TypeScript: a schema fork against tsc --strict, for every kept field and every place', () => {
  let baseline: CompatSnapshot;
  let candidate: CompatSnapshot;
  let diff: CompatDiffResult;
  /** The rows whose reader no longer compiles against the new SDK, each with its first diagnostic. */
  let broken: Map<number, string>;

  beforeAll(async () => {
    const { source, starts } = matrixReader();
    const files = (side: 'old' | 'new'): Files => ({
      'tsconfig.json': TSCONFIG,
      'src/index.ts': matrixSdk(side),
      'reader.ts': source,
    });
    const oldRoot = writeSdk(files('old'));
    const newRoot = writeSdk(files('new'));
    baseline = apiSurfaceToSnapshot(await nodeExtractor.extract(oldRoot));
    candidate = apiSurfaceToSnapshot(await nodeExtractor.extract(newRoot));
    diff = diffSnapshots(baseline, candidate);
    // Both SDKs compile, and each reader compiles against the SDK it was written for.
    for (const root of [oldRoot, newRoot]) expect(compile(root, 'src/index.ts')).toEqual([]);
    expect(compile(oldRoot, 'reader.ts')).toEqual([]);
    broken = new Map();
    for (const { line, code } of compile(newRoot, 'reader.ts')) {
      const n = starts.filter((start) => start <= line).length - 1;
      if (!broken.has(n)) broken.set(n, code);
    }
  }, 120_000);

  const rows = ROWS.map((row, n) => [row.id, row, n] as const);
  const softRisk = (line: string) => line.startsWith('soft-risk');

  it.each(rows)('%s', (_id, row, n) => {
    expect(lineOf(diff, numbered(row.symbol, n))).toBe(row.line);
  });

  it('is soft-risk only where the reader still compiles, but for the rename and the class method it leaves as they were', () => {
    for (const [id, row, n] of rows) {
      if (row.why === 'rename') expect([softRisk(row.line), broken.get(n)], id).toEqual([true, 'TS2322']);
      else if (row.why === 'method') expect([softRisk(row.line), broken.get(n)], id).toEqual([true, 'TS2339']);
      else if (softRisk(row.line)) expect(broken.get(n), id).toBeUndefined();
    }
    // The rename's own breaking line: the old type is gone.
    for (const [, , n] of rows.filter(([, row]) => row.why === 'rename')) {
      const removal = diff.changes.find((change) => change.symbol === `Pet${n}`);
      expect([removal?.category, removal?.severity]).toEqual(['symbol_removed', 'breaking']);
    }
  });

  it('is breaking where the reader still compiles only in the rows that say why', () => {
    for (const [id, row, n] of rows) {
      if (softRisk(row.line)) continue;
      expect(row.line, id).toBe('breaking');
      expect(broken.has(n), id).toBe(row.why === undefined);
    }
  });

  it('counts the rows where the two disagree, by reason', () => {
    const counts: Record<string, number> = {};
    for (const row of ROWS) if (row.why) counts[row.why] = (counts[row.why] ?? 0) + 1;
    expect(counts).toEqual({
      word: 2,
      generic: 3,
      function: 2,
      undeclared: 1,
      around: 1,
      existing: 1,
      rename: 1,
      method: 1,
    });
    expect(ROWS).toHaveLength(163);
    expect(ROWS.filter((row) => softRisk(row.line))).toHaveLength(81);
    expect(broken.size).toBe(74);
  });

  it('gives no hint to a retype it does not downgrade', () => {
    for (const [, row, n] of rows.filter(([, row]) => row.line === 'breaking')) {
      const change = diff.changes.find(
        (c) =>
          c.symbol === numbered(row.symbol, n) &&
          (c.category === 'field_type_changed' || c.category === 'return_type_changed'),
      );
      expect(change?.remediation, row.id).toBeUndefined();
    }
  });

  it('never turns the retype of a field callers only build breaking', () => {
    const onlyBuilt = rows.filter(([id]) => id.startsWith('line/only-built') || id.includes('-drops/'));
    expect(onlyBuilt).toHaveLength(8);
    for (const [id, row, n] of onlyBuilt) {
      expect(row.line, id).toBe(FORK);
      expect(broken.has(n), id).toBe(false);
    }
  });

  // A baseline that does not say whether a field is optional is not read for
  // one (#765), and a field's type text is in every baseline: the kept
  // fields are compared as they are against the full one.
  it('reads the kept fields of a baseline that records no optionality, and no newly optional field from it', () => {
    const against = diffSnapshots(without(baseline, ['optional', 'resolvedType']), candidate);
    const differs: Record<string, string> = {};
    for (const [id, row, n] of rows) {
      const line = lineOf(against, numbered(row.symbol, n));
      if (line !== row.line) differs[id] = line;
    }
    expect(differs).toMatchInlineSnapshot(`
      {
        "absent/null-to-optional": "soft-risk, fork hint",
        "absent/optional-added": "soft-risk, fork hint",
        "absent/optional-to-undefined": "breaking",
        "line/callback-parameter/added": "breaking",
        "line/only-built/added": "breaking",
        "line/only-built/constructor/added": "breaking",
        "line/only-built/constructor/wider": "breaking",
        "line/only-built/wider": "breaking",
        "line/partial/optional": "soft-risk, fork hint",
        "line/taken-and-returned/added": "breaking",
        "line/taken-and-returned/omit-drops/added": "breaking",
        "line/taken-and-returned/omit-drops/wider": "breaking",
        "line/taken-and-returned/omit-keeps/added": "breaking",
        "line/taken-and-returned/partial/added": "breaking",
        "line/taken-and-returned/partial/made-optional": "breaking",
        "line/taken-and-returned/pick-drops/added": "breaking",
        "line/taken-and-returned/pick-drops/wider": "breaking",
        "line/taken-and-returned/pick-keeps/added": "breaking",
        "named/interface-to-class/optional-both": "breaking",
        "named/optional": "soft-risk, fork hint",
        "three-questions/0: pet: PetB; code?: string; kept: string": "breaking",
      }
    `);
  });

  // Without the policy's hint the two texts of a kept field are not read by
  // shape: they are the same text, or name two types that are asked in turn.
  it('reads a kept field by the types it names under a policy that states no hint', () => {
    const against = diffSnapshots(without(baseline, [], false), candidate);
    const differs: Record<string, string> = {};
    for (const [id, row, n] of rows) {
      const line = lineOf(against, numbered(row.symbol, n));
      if (line !== row.line) differs[id] = line;
    }
    expect(differs).toMatchInlineSnapshot(`
      {
        "absent/null-removed": "breaking",
        "absent/optional-both/narrower": "breaking",
        "absent/optional-to-undefined": "breaking",
        "absent/undefined-removed": "breaking",
        "absent/undefined-to-optional": "breaking",
        "alias/for-its-members": "breaking",
        "alias/narrower": "breaking",
        "array/element-narrower": "breaking",
        "array/from-readonly": "breaking",
        "generic/partial": "soft-risk, fork hint",
        "generic/record": "soft-risk, fork hint",
        "generic/sdk-argument": "soft-risk, fork hint",
        "inline/added": "breaking",
        "inline/to-named": "breaking",
        "kept/literal-fewer": "breaking",
        "kept/narrower": "breaking",
        "kept/union-member-fewer": "breaking",
        "line/callback-parameter/added": "breaking",
        "line/only-built/added": "breaking",
        "line/only-built/constructor/added": "breaking",
        "line/only-built/constructor/wider": "breaking",
        "line/only-built/wider": "breaking",
        "line/taken-and-returned/added": "breaking",
        "line/taken-and-returned/omit-drops/added": "breaking",
        "line/taken-and-returned/omit-drops/wider": "breaking",
        "line/taken-and-returned/omit-keeps/added": "breaking",
        "line/taken-and-returned/partial/added": "breaking",
        "line/taken-and-returned/partial/made-optional": "breaking",
        "line/taken-and-returned/pick-drops/added": "breaking",
        "line/taken-and-returned/pick-drops/wider": "breaking",
        "line/taken-and-returned/pick-keeps/added": "breaking",
        "named/class-to-interface/optional-both": "breaking",
        "named/interface-to-class/optional-both": "breaking",
        "named/narrower": "breaking",
        "named/nullable-removed": "breaking",
        "three-questions/0: pet: PetB; code?: string; kept: string": "breaking",
      }
    `);
    // Still soft-risk only where the reader compiles.
    for (const [id, row, n] of rows) {
      if (row.why !== 'rename' && row.why !== 'method' && softRisk(lineOf(against, numbered(row.symbol, n)))) {
        expect(broken.get(n), id).toBeUndefined();
      }
    }
  });

  it('reads a candidate that does not record optionality the same way', () => {
    const against = diffSnapshots(baseline, without(candidate, ['optional', 'resolvedType']));
    const differs: Record<string, string> = {};
    for (const [id, row, n] of rows) {
      const line = lineOf(against, numbered(row.symbol, n));
      if (line !== row.line) differs[id] = line;
    }
    expect(differs).toMatchInlineSnapshot(`
      {
        "absent/null-to-optional": "soft-risk, fork hint",
        "absent/optional-added": "soft-risk, fork hint",
        "absent/optional-to-undefined": "breaking",
        "line/callback-parameter/added": "breaking",
        "line/only-built/added": "breaking",
        "line/only-built/constructor/added": "breaking",
        "line/only-built/constructor/wider": "breaking",
        "line/only-built/wider": "breaking",
        "line/partial/optional": "soft-risk, fork hint",
        "line/taken-and-returned/added": "breaking",
        "line/taken-and-returned/omit-drops/added": "breaking",
        "line/taken-and-returned/omit-drops/wider": "breaking",
        "line/taken-and-returned/omit-keeps/added": "breaking",
        "line/taken-and-returned/partial/added": "breaking",
        "line/taken-and-returned/partial/made-optional": "breaking",
        "line/taken-and-returned/pick-drops/added": "breaking",
        "line/taken-and-returned/pick-drops/wider": "breaking",
        "line/taken-and-returned/pick-keeps/added": "breaking",
        "named/class-to-interface/optional": "soft-risk, fork hint",
        "named/optional": "soft-risk, fork hint",
        "new/interface-for-class/optional": "soft-risk, fork hint",
        "three-questions/0: pet: PetB; code?: string; kept: string": "breaking",
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// The other languages, through their extractors
// ---------------------------------------------------------------------------

const pythonModels = createPythonExtractor({ modelBaseClasses: ['BaseModel'] });

/** A Python SDK: `models` beside a client whose `get` returns `returned` and whose `create` takes `taken`. */
const pythonSdk = (models: string, returned: string, taken?: string): Files => ({
  'src/petstore/__init__.py': 'from .models import *\nfrom .client import *\n',
  'src/petstore/models.py': `from enum import Enum\nfrom typing import Dict, List, Optional\n\nfrom pydantic import BaseModel\n\n\n${models}`,
  'src/petstore/client.py': `from .models import *


class PetsClient:
    def get(self, pet_id: str) -> ${returned}:
        raise NotImplementedError
${taken ? `\n    def create(self, options: ${taken}) -> None:\n        raise NotImplementedError\n` : ''}`,
});
const pyModel = (name: string, fields: string[]) =>
  `class ${name}(BaseModel):\n${fields.map((field) => `    ${field}\n`).join('')}\n\n`;

describe('#774 the other languages, through their extractors: a kept field by the types its two texts name', () => {
  describe.each([
    ['python', pythonExtractor],
    ['python with modelBaseClasses', pythonModels],
  ] as const)('%s', (_name, extractor) => {
    /** `get` moves from `Pet` to a new `PetRecord`; `others` are declared beside them on each side. */
    const fork = async (oldFields: string[], newFields: string[], others: [string, string] = ['', '']) => {
      const pet = pyModel('Pet', ['id: str', ...oldFields]);
      const { diff, exitCode: exit } = await compatDiff(
        extractor,
        pythonSdk(`${others[0]}${pet}`, 'Pet'),
        pythonSdk(`${others[0]}${others[1]}${pet}${pyModel('PetRecord', ['id: str', ...newFields])}`, 'PetRecord'),
      );
      return [lineOf(diff, 'PetsClient.get'), exit];
    };

    it('keeps the downgrade when the kept fields have the same types, with fields added', async () => {
      expect(await fork(['name: str'], ['name: str'])).toEqual([FORK, 0]);
      expect(await fork(['name: str'], ['name: str', 'tag: str | None = None'])).toEqual([FORK, 0]);
      expect(await fork(['name: str'], ['name: str', 'tag: str'])).toEqual([FORK, 0]);
      // A default says the builder may leave the field out; a reader gets a value as before.
      expect(await fork(['name: str'], ['name: str = "Rex"'])).toEqual([FORK, 0]);
    });

    it('reads two spellings of one type as one type, as the classifier does where a field changes in place', async () => {
      expect(await fork(['tags: Optional[List[str]] = None'], ['tags: list[str] | None = None'])).toEqual([FORK, 0]);
      expect(await fork(['meta: Dict[str, str]'], ['meta: dict[str, str]'])).toEqual([FORK, 0]);
    });

    it('refuses a kept field whose two texts differ: there is no reader of a union to say which way', async () => {
      expect(await fork(['name: str'], ['name: str | int'])).toEqual(['breaking', 1]);
      expect(await fork(['name: str | int'], ['name: str'])).toEqual(['breaking', 1]);
      expect(await fork(['name: str'], ['name: int'])).toEqual(['breaking', 1]);
      expect(await fork(['name: str'], ['name: str | None = None'])).toEqual(['breaking', 1]);
      expect(await fork(['name: str | None = None'], ['name: str'])).toEqual(['breaking', 1]);
      expect(await fork(['tags: list[str]'], ['tags: list[int]'])).toEqual(['breaking', 1]);
      expect(await fork(['tags: list[str]'], ['tags: str'])).toEqual(['breaking', 1]);
    });

    it('asks a kept field of another model the same question, through whatever stands around its name', async () => {
      const owner = pyModel('Owner', ['name: str']);
      const more = pyModel('OwnerRecord', ['name: str', 'code: str']);
      const wider = pyModel('OwnerRecord', ['name: str | int']);
      const fewer = pyModel('OwnerRecord', ['code: str']);
      for (const text of [
        (name: string) => name,
        (name: string) => `list[${name}]`,
        (name: string) => `dict[str, ${name}]`,
        (name: string) => `${name} | None = None`,
      ]) {
        expect(await fork([`owner: ${text('Owner')}`], [`owner: ${text('OwnerRecord')}`], [owner, more])).toEqual([
          FORK,
          0,
        ]);
        expect(await fork([`owner: ${text('Owner')}`], [`owner: ${text('OwnerRecord')}`], [owner, wider])).toEqual([
          'breaking',
          1,
        ]);
        expect(await fork([`owner: ${text('Owner')}`], [`owner: ${text('OwnerRecord')}`], [owner, fewer])).toEqual([
          'breaking',
          1,
        ]);
      }
      // Two spellings around the two names.
      expect(
        await fork(['owner: Optional[Owner] = None'], ['owner: OwnerRecord | None = None'], [owner, more]),
      ).toEqual([FORK, 0]);
      // More than the swap of a name: a list where there was one, a value that may be missing.
      expect(await fork(['owner: Owner'], ['owner: list[OwnerRecord]'], [owner, more])).toEqual(['breaking', 1]);
      expect(await fork(['owner: Owner'], ['owner: OwnerRecord | None = None'], [owner, more])).toEqual([
        'breaking',
        1,
      ]);
      expect(await fork(['owner: Owner'], ['owner: str'], [owner, ''])).toEqual(['breaking', 1]);
    });

    it('takes two enums of different names for two types, whatever their values', async () => {
      const status = (name: string, values: string[]) =>
        `class ${name}(str, Enum):\n${values.map((value) => `    ${value.toUpperCase()} = "${value}"\n`).join('')}\n\n`;
      const kind = status('Kind', ['a', 'b']);
      expect(await fork(['kind: Kind'], ['kind: Kind'], [kind, ''])).toEqual([FORK, 0]);
      expect(await fork(['kind: Kind'], ['kind: KindB'], [kind, status('KindB', ['a', 'b'])])).toEqual(['breaking', 1]);
      expect(await fork(['kind: Kind'], ['kind: KindB'], [kind, status('KindB', ['a', 'b', 'c'])])).toEqual([
        'breaking',
        1,
      ]);
    });

    it('asks a field of a returned model, and not one of a model callers only build', async () => {
      const pet = pyModel('Pet', ['id: str', 'name: str']);
      const wider = pyModel('PetRecord', ['id: str', 'name: str | int']);
      const users = (type: string) => pyModel('Owner', [`pet: ${type}`]) + pyModel('CreateOptions', [`pet: ${type}`]);
      const { diff } = await compatDiff(
        extractor,
        pythonSdk(`${pet}${users('Pet')}`, 'Owner', 'CreateOptions'),
        pythonSdk(`${pet}${wider}${users('PetRecord')}`, 'Owner', 'CreateOptions'),
      );
      expect([lineOf(diff, 'Owner.pet'), lineOf(diff, 'CreateOptions.pet')]).toEqual(['breaking', FORK]);
    });
  });

  const phpClass = (name: string, promoted: string[]) => `<?php

declare(strict_types=1);

namespace Petstore;

final class ${name}
{
    public function __construct(
${promoted.map((line) => `        public readonly ${line},\n`).join('')}    ) {}
}
`;
  const phpClient = (returned: string) => `<?php

declare(strict_types=1);

namespace Petstore;

final class PetsClient
{
    public function get(string $id): ${returned}
    {
        throw new \\RuntimeException('not implemented');
    }
}
`;

  it('reads PHP the same way: a kept property by its text, another class by its properties', async () => {
    const fork = async (oldFields: string[], newFields: string[], others: [Files, Files] = [{}, {}]) => {
      const pet = { 'lib/Pet.php': phpClass('Pet', ['string $id', ...oldFields]) };
      const { diff, exitCode: exit } = await compatDiff(
        phpExtractor,
        { ...others[0], ...pet, 'lib/PetsClient.php': phpClient('Pet') },
        {
          ...others[0],
          ...others[1],
          ...pet,
          'lib/PetRecord.php': phpClass('PetRecord', ['string $id', ...newFields]),
          'lib/PetsClient.php': phpClient('PetRecord'),
        },
      );
      return [lineOf(diff, 'PetsClient.get'), exit];
    };
    expect(await fork(['string $name'], ['string $name'])).toEqual([FORK, 0]);
    expect(await fork(['string $name'], ['string $name', '?string $tag = null'])).toEqual([FORK, 0]);
    expect(await fork(['string $name'], ['string|int $name'])).toEqual(['breaking', 1]);
    expect(await fork(['string|int $name'], ['string $name'])).toEqual(['breaking', 1]);
    expect(await fork(['string $name'], ['?string $name'])).toEqual(['breaking', 1]);
    expect(await fork(['?string $name'], ['?string $name'])).toEqual([FORK, 0]);
    // A default alone: the builder may leave it out, a reader gets a value as before.
    expect(await fork(['?string $name'], ['?string $name = null'])).toEqual([FORK, 0]);
    const owner = { 'lib/Owner.php': phpClass('Owner', ['string $name']) };
    const record = (fields: string[]) => ({ 'lib/OwnerRecord.php': phpClass('OwnerRecord', fields) });
    expect(
      await fork(['Owner $owner'], ['OwnerRecord $owner'], [owner, record(['string $name', 'string $code'])]),
    ).toEqual([FORK, 0]);
    expect(await fork(['?Owner $owner'], ['?OwnerRecord $owner'], [owner, record(['string $name'])])).toEqual([
      FORK,
      0,
    ]);
    expect(await fork(['Owner $owner'], ['OwnerRecord $owner'], [owner, record(['int $name'])])).toEqual([
      'breaking',
      1,
    ]);
    expect(await fork(['Owner $owner'], ['?OwnerRecord $owner'], [owner, record(['string $name'])])).toEqual([
      'breaking',
      1,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Snapshots written by hand
// ---------------------------------------------------------------------------

function snapshot(
  language: LanguageId | undefined,
  symbols: CompatSymbol[],
  policy: Partial<CompatPolicyHints> = {},
): CompatSnapshot {
  return {
    schemaVersion: '1',
    source: { extractedAt: '2026-01-01T00:00:00.000Z', ...(language ? { language } : {}) },
    policies: { ...getDefaultPolicy(language ?? 'python'), ...policy },
    symbols,
  };
}

function sym(fqName: string, kind: CompatSymbol['kind'], extra: Partial<CompatSymbol> = {}): CompatSymbol {
  return {
    id: `test:${fqName}`,
    kind,
    fqName,
    displayName: fqName,
    visibility: 'public',
    stability: 'stable',
    sourceKind: 'generated_resource_constructor',
    ...extra,
  };
}

/**
 * A type with fields, as an extractor writes a model: `name: 'type'` is a
 * required field, `name: '?type'` one its builder may leave out, and
 * `name: '~type'` one whose optionality is not recorded.
 */
function model(name: string, fields: Record<string, string>, extra: Partial<CompatSymbol> = {}): CompatSymbol[] {
  return [
    sym(name, 'alias', { extends: [], ...extra }),
    ...Object.entries(fields).map(([fieldName, text]) => {
      const marked = text.startsWith('?') || text.startsWith('~');
      return sym(`${name}.${fieldName}`, 'field', {
        ownerFqName: name,
        typeRef: { name: marked ? text.slice(1) : text },
        ...(text.startsWith('~') ? {} : { optional: text.startsWith('?') }),
      });
    }),
  ];
}

/** A method `Pets.<name>` that takes `takes` and returns `returns`. */
function method(name: string, takes: string | undefined, returns = 'void'): CompatSymbol[] {
  return [
    sym(`Pets.${name}`, 'callable', {
      ownerFqName: 'Pets',
      sourceKind: 'generated_service_wrapper',
      parameters: takes
        ? [
            {
              publicName: 'options',
              position: 0,
              required: true,
              nullable: false,
              hasDefault: false,
              passing: 'keyword_or_positional',
              type: { name: takes },
              sensitivity: { order: false, publicName: true, requiredness: true, type: true },
            },
          ]
        : [],
      returns: { name: returns },
    }),
  ];
}

const PETS = sym('Pets', 'service_accessor', { sourceKind: 'generated_service_wrapper' });

/**
 * `Pets.get` returns `Pet` and then `PetB`, and `Owner.pet`, a field of a
 * type `Pets.owner` returns, moves the same way. `oldTypes` and `newTypes`
 * are what each side declares.
 */
function forkPair(
  oldTypes: CompatSymbol[],
  newTypes: CompatSymbol[],
  { oldText = 'Pet', newText = 'PetB' } = {},
): [CompatSymbol[], CompatSymbol[]] {
  const users = (type: string) => [
    ...model('Owner', { pet: type }),
    PETS,
    ...method('get', undefined, type),
    ...method('owner', undefined, 'Owner'),
  ];
  return [
    [...oldTypes, ...users(oldText)],
    [...newTypes, ...users(newText)],
  ];
}

/** The two lines of a pair, under a language's default policy: `[return, field]`. */
function linesOf(
  [oldSymbols, newSymbols]: [CompatSymbol[], CompatSymbol[]],
  language: LanguageId | undefined = 'python',
  policy: Partial<CompatPolicyHints> = {},
): [string, string] {
  const diff = diffSnapshots(snapshot(language, oldSymbols, policy), snapshot(language, newSymbols, policy));
  return [lineOf(diff, 'Pets.get'), lineOf(diff, 'Owner.pet')];
}

/** A fork of `Pet` into `PetB`, each with the given fields, beside `others` on each side. */
const forked = (
  oldFields: Record<string, string>,
  newFields: Record<string, string>,
  others: [CompatSymbol[], CompatSymbol[]] = [[], []],
) => {
  const old = [...others[0], ...model('Pet', oldFields)];
  return forkPair(old, [...old, ...others[1], ...model('PetB', newFields)]);
};

const BOTH_FORK: [string, string] = [FORK, FORK];
const BOTH_BREAKING: [string, string] = ['breaking', 'breaking'];

describe('#774 the kept fields of a fork, on snapshots written by hand', () => {
  it.each<[string, Record<string, string>, Record<string, string>, [string, string]]>([
    ['the same fields', { name: 'str' }, { name: 'str' }, BOTH_FORK],
    ['a field more', { name: 'str' }, { name: 'str', code: 'str' }, BOTH_FORK],
    ['an optional field more', { name: 'str' }, { name: 'str', code: '?str' }, BOTH_FORK],
    ['a kept field retyped', { name: 'str' }, { name: 'int' }, BOTH_BREAKING],
    ['a kept field wider', { name: 'str' }, { name: 'str | int' }, BOTH_BREAKING],
    ['a kept field narrower', { name: 'str | int' }, { name: 'str' }, BOTH_BREAKING],
    ['a kept field that may now be None', { name: 'str' }, { name: 'str | None' }, BOTH_BREAKING],
    ['a kept field that may no longer be None', { name: 'Optional[str]' }, { name: 'str' }, BOTH_BREAKING],
    ['a kept field respelled', { name: 'Optional[List[str]]' }, { name: 'list[str] | None' }, BOTH_FORK],
    // In Python a field its builder may leave out has a default: a reader gets a value as before.
    ['a kept field its builder may now leave out', { name: 'str' }, { name: '?str' }, BOTH_FORK],
    ['a kept field its builder may no longer leave out', { name: '?str' }, { name: 'str' }, BOTH_FORK],
    ['a kept field whose optionality is not recorded', { name: '~str' }, { name: '~str' }, BOTH_FORK],
  ])('%s', (_title, oldFields, newFields, lines) => {
    expect(linesOf(forked(oldFields, newFields))).toEqual(lines);
  });

  it('gives the refused retype no hint, and the report a breaking line', () => {
    const [oldSymbols, newSymbols] = forked({ name: 'str' }, { name: 'str | int' });
    const diff = diffSnapshots(snapshot('python', oldSymbols), snapshot('python', newSymbols));
    const retypes = diff.changes.filter((change) => change.severity === 'breaking');
    expect(retypes.map((change) => [change.category, change.symbol, change.remediation])).toEqual([
      ['field_type_changed', 'Owner.pet', undefined],
      ['return_type_changed', 'Pets.get', undefined],
    ]);
    expect(exitCode(diff)).toBe(1);
  });

  it('reads a newly optional kept field as one a reader may find missing in TypeScript and Elixir only', () => {
    const optional = forked({ name: 'str' }, { name: '?str' });
    const absent: LanguageId[] = ['node', 'elixir'];
    for (const language of ALL_LANGUAGE_IDS) {
      expect(linesOf(optional, language), language).toEqual(absent.includes(language) ? BOTH_BREAKING : BOTH_FORK);
      // The other way around a reader finds the field as before.
      expect(linesOf(forked({ name: '?str' }, { name: 'str' }), language), language).toEqual(BOTH_FORK);
      // Optional on both sides, and nothing either snapshot does not record.
      expect(linesOf(forked({ name: '?str' }, { name: '?str' }), language), language).toEqual(BOTH_FORK);
      expect(linesOf(forked({ name: '~str' }, { name: '?str' }), language), language).toEqual(BOTH_FORK);
      expect(linesOf(forked({ name: 'str' }, { name: '~str' }), language), language).toEqual(BOTH_FORK);
    }
    // The candidate's language decides, as for the retype itself (#765); one without a language is read for none.
    expect(linesOf(optional, undefined)).toEqual(BOTH_FORK);
    const [oldSymbols, newSymbols] = optional;
    const across = (oldLanguage: LanguageId, newLanguage: LanguageId) =>
      lineOf(diffSnapshots(snapshot(oldLanguage, oldSymbols), snapshot(newLanguage, newSymbols)), 'Pets.get');
    expect(across('python', 'node')).toBe('breaking');
    expect(across('node', 'python')).toBe(FORK);
  });

  it('reads the same in every language whose values are accepted by their declared type', () => {
    const others = ALL_LANGUAGE_IDS.filter((language) => language !== 'node');
    expect(others).toHaveLength(9);
    for (const language of others) {
      expect(getDefaultPolicy(language).parameterTypesAreStructural, language).toBe(false);
      expect(linesOf(forked({ name: 'String' }, { name: 'String', code: 'String' }), language), language).toEqual(
        BOTH_FORK,
      );
      expect(linesOf(forked({ name: 'String' }, { name: 'Int' }), language), language).toEqual(BOTH_BREAKING);
    }
  });

  it('asks a kept field of another declared type the same question, through each spelling of a list', () => {
    const owner = model('Owner2', { name: 'str' });
    const nested = (ownerB: CompatSymbol[], [oldText, newText] = ['Owner2', 'OwnerB']) =>
      linesOf(forked({ owner: oldText }, { owner: newText }, [owner, ownerB]));
    expect(nested(model('OwnerB', { name: 'str' }))).toEqual(BOTH_FORK);
    expect(nested(model('OwnerB', { name: 'str', code: 'str' }))).toEqual(BOTH_FORK);
    expect(nested(model('OwnerB', { name: 'str | int' }))).toEqual(BOTH_BREAKING);
    expect(nested(model('OwnerB', { code: 'str' }))).toEqual(BOTH_BREAKING);
    // A type the candidate does not declare, or lists no field for.
    expect(nested([])).toEqual(BOTH_BREAKING);
    expect(nested([sym('OwnerB', 'alias')])).toEqual(BOTH_BREAKING);
    // A class lists the properties a reader reads.
    const classB = [
      sym('OwnerB', 'service_accessor'),
      sym('OwnerB.name', 'property', { ownerFqName: 'OwnerB', typeRef: { name: 'str' } }),
    ];
    expect(nested(classB)).toEqual(BOTH_FORK);
    // The text around the two names is the same, in each language's spelling.
    const more = model('OwnerB', { name: 'str', code: 'str' });
    for (const around of [
      (name: string) => `list[${name}]`,
      (name: string) => `[]${name}`,
      (name: string) => `[]*${name}`,
      (name: string) => `[${name}]`,
      (name: string) => `Vec<${name}>`,
      (name: string) => `IReadOnlyList<${name}>`,
      (name: string) => `map[string]${name}`,
      (name: string) => `Dictionary<string, ${name}>`,
      (name: string) => `${name}?`,
      (name: string) => `Option<${name}>`,
      (name: string) => `\\Acme\\${name}`,
    ]) {
      expect(nested(more, [around('Owner2'), around('OwnerB')]), around('Owner2')).toEqual(BOTH_FORK);
      expect(nested(model('OwnerB', { name: 'int' }), [around('Owner2'), around('OwnerB')]), around('Owner2')).toEqual(
        BOTH_BREAKING,
      );
    }
    // More than the swap of a name.
    expect(nested(more, ['Owner2', 'list[OwnerB]'])).toEqual(BOTH_BREAKING);
    expect(nested(more, ['list[Owner2]', 'OwnerB'])).toEqual(BOTH_BREAKING);
    expect(nested(more, ['Owner2', 'OwnerB | None'])).toEqual(BOTH_BREAKING);
    expect(nested(more, ['Owner2 | None', 'OwnerB'])).toEqual(BOTH_BREAKING);
    expect(nested(more, ['list[Owner2]', 'set[OwnerB]'])).toEqual(BOTH_BREAKING);
    // Two spellings of one text around the names, where the classifier reads them as one.
    expect(nested(more, ['Optional[List[Owner2]]', 'list[OwnerB] | None'])).toEqual(BOTH_FORK);
    // One name on both sides is one type: what changed of it is reported on its own lines.
    expect(linesOf(forked({ owner: 'Owner2' }, { owner: 'Owner2' }, [owner, []]))).toEqual(BOTH_FORK);
    // The new type need not be new: a reader does not ask where it came from.
    const existing = [...owner, ...model('Admin', { name: 'str', level: 'int' })];
    expect(linesOf(forked({ owner: 'Owner2' }, { owner: 'Admin' }, [existing, []]))).toEqual(BOTH_FORK);
  });

  it('asks each pair of types once, and ends on two types that refer to themselves', () => {
    const tree = (name: string, more: Record<string, string> = {}) =>
      model(name, { label: 'str', children: `list[${name}]`, parent: `?${name}`, ...more });
    const trees = (more: Record<string, string>) => {
      const old = tree('Pet');
      return linesOf(forkPair(old, [...old, ...tree('PetB', more)]));
    };
    expect(trees({})).toEqual(BOTH_FORK);
    expect(trees({ depth: 'int' })).toEqual(BOTH_FORK);
    expect(trees({ label: 'int' })).toEqual(BOTH_BREAKING);
    // `Pet.toy: Toy`, `Toy.pet: Pet` against `PetB.toy: ToyB`, `ToyB.pet: PetB`.
    const mutual = (toyB: Record<string, string>) =>
      linesOf(
        forked({ name: 'str', toy: 'Toy' }, { name: 'str', toy: 'ToyB' }, [
          model('Toy', { pet: 'Pet', color: 'str' }),
          model('ToyB', { pet: 'PetB', ...toyB }),
        ]),
      );
    expect(mutual({ color: 'str' })).toEqual(BOTH_FORK);
    expect(mutual({ color: 'int' })).toEqual(BOTH_BREAKING);
    expect(mutual({})).toEqual(BOTH_BREAKING);

    // Forty levels, each holding the next one twice: a pair weighed for every
    // way that leads to it would be weighed 2^40 times.
    for (const [language, text] of [
      ['python', 'int'],
      ['node', 'number'],
    ] as const) {
      const chain = (suffix: string, last: string) =>
        Array.from({ length: 40 }, (_, level) =>
          model(
            level === 0 ? `Pet${suffix}` : `Level${level}${suffix}`,
            level === 39
              ? { value: last }
              : { left: `Level${level + 1}${suffix}`, right: `Level${level + 1}${suffix}[]` },
            { hasUnlistedMembers: false },
          ),
        ).flat();
      const deep = (last: string) =>
        linesOf(forkPair(chain('', text), [...chain('', text), ...chain('B', last)]), language);
      expect(deep(text)).toEqual(BOTH_FORK);
      expect(deep('str')).toEqual(BOTH_BREAKING);
    }
  });

  it('pairs two fields as the fork rule does: by name, in lower case where no field has the very name', () => {
    expect(linesOf(forked({ Name: 'str' }, { name: 'str' }))).toEqual(BOTH_FORK);
    expect(linesOf(forked({ Name: 'str' }, { name: 'int' }))).toEqual(BOTH_BREAKING);
    expect(linesOf(forked({ Name: 'str' }, { name: 'int', Name: 'str' }))).toEqual(BOTH_FORK);
    expect(linesOf(forked({ name: 'str' }, { NAME: 'int', name: 'str' }))).toEqual(BOTH_FORK);
  });

  it('compares a member that carries no type by its name alone, as the classifier does', () => {
    const untyped = (name: string) => [sym(name, 'alias'), sym(`${name}.name`, 'field', { ownerFqName: name })];
    const typed = (name: string, text: string) => model(name, { name: text });
    expect(linesOf(forkPair(untyped('Pet'), [...untyped('Pet'), ...untyped('PetB')]))).toEqual(BOTH_FORK);
    expect(linesOf(forkPair(untyped('Pet'), [...untyped('Pet'), ...typed('PetB', 'int')]))).toEqual(BOTH_FORK);
    expect(linesOf(forkPair(typed('Pet', 'str'), [...typed('Pet', 'str'), ...untyped('PetB')]))).toEqual(BOTH_FORK);
    // Where both snapshots say it turned optional, that is read without a type.
    const optional = (name: string, flag: boolean) => [
      sym(name, 'alias'),
      sym(`${name}.name`, 'field', { ownerFqName: name, optional: flag }),
    ];
    const pair = forkPair(optional('Pet', false), [...optional('Pet', false), ...optional('PetB', true)]);
    expect(linesOf(pair, 'node')).toEqual(BOTH_BREAKING);
    expect(linesOf(pair, 'python')).toEqual(BOTH_FORK);
  });

  it('reads the fields a reader read from the compared baseline, and leaves a field the scope left out alone', () => {
    // `oagen verify` compares the part of the baseline a spec derives. The
    // SDK's own `Pet.nickname` is no field the new type has to keep.
    const whole = [...model('Pet', { name: 'str', nickname: 'str' }), ...forkPair([], [])[0]];
    const scoped = whole.filter((symbol) => symbol.fqName !== 'Pet.nickname');
    const candidate = [...model('Pet', { name: 'str' }), ...forkPair([], model('PetB', { name: 'str' }))[1]];
    const lines = (newName: string) => {
      const next = candidate.map((symbol) =>
        symbol.fqName === 'PetB.name' ? { ...symbol, typeRef: { name: newName } } : symbol,
      );
      const diff = diffSnapshots(snapshot('python', scoped), snapshot('python', next), undefined, {
        unscopedBaseline: snapshot('python', whole),
      });
      return [lineOf(diff, 'Pets.get'), lineOf(diff, 'Owner.pet')];
    };
    expect(lines('str')).toEqual(BOTH_FORK);
    expect(lines('int')).toEqual(BOTH_BREAKING);
  });

  it('reads a kept field by shape only under a policy that says parameter types are structural', () => {
    const narrower = forked({ name: 'str | int' }, { name: 'str' });
    expect(linesOf(narrower, 'python')).toEqual(BOTH_BREAKING);
    expect(linesOf(narrower, 'python', { parameterTypesAreStructural: true })).toEqual(BOTH_FORK);
    expect(linesOf(narrower, 'node')).toEqual(BOTH_FORK);
    expect(linesOf(narrower, 'node', { parameterTypesAreStructural: false })).toEqual(BOTH_BREAKING);
    expect(linesOf(narrower, 'node', { parameterTypesAreStructural: undefined })).toEqual(BOTH_BREAKING);
    // The same fields are kept under every one of them, and a wider one under none.
    for (const hint of [true, false, undefined]) {
      expect(linesOf(forked({ name: 'str' }, { name: 'str' }), 'node', { parameterTypesAreStructural: hint })).toEqual(
        BOTH_FORK,
      );
      expect(
        linesOf(forked({ name: 'str' }, { name: 'str | int' }), 'node', { parameterTypesAreStructural: hint }),
      ).toEqual(BOTH_BREAKING);
    }
  });

  it('leaves the rename rule and the declared-subtype rule as they were', () => {
    // The old type is gone: the retype matches a recorded rename, whatever the kept field is.
    const old = model('Pet', { name: 'str' });
    expect(linesOf(forkPair(old, model('PetB', { name: 'str | int' })))).toEqual([RENAME, RENAME]);
    // A new type that says it extends the old one is credited by its
    // declaration where the fork is refused: a declaration says what a reader gets.
    const subtype = model('PetB', { name: 'str | int' }, { extends: ['Pet'] });
    expect(linesOf(forkPair(old, [...old, ...subtype]))).toEqual([SUBTYPE, SUBTYPE]);
    expect(linesOf(forkPair(old, [...old, ...model('PetB', { name: 'str' }, { extends: ['Pet'] })]))).toEqual(
      BOTH_FORK,
    );
  });

  it('asks a field both taken and returned both questions, and a field callers only build one', () => {
    // `Pets.create` takes `Options`; `returned` says what hands it back.
    const pair = (newFields: Record<string, string>, returned: string) => {
      const users = (type: string) => [
        ...model('Options', { id: 'str', pet: type }),
        PETS,
        ...method('create', 'Options', returned),
      ];
      const old = model('Pet', { name: 'str' });
      const diff = diffSnapshots(
        snapshot('python', [...old, ...users('Pet')]),
        snapshot('python', [...old, ...model('PetB', newFields), ...users('PetB')]),
      );
      return lineOf(diff, 'Options.pet');
    };
    const WIDER = { name: 'str | int' };
    const MORE = { name: 'str', code: '?str' };
    const REQUIRED = { name: 'str', code: 'str' };
    // Only built: what the new type asks of its writers decides (#771).
    expect([pair(MORE, 'void'), pair(WIDER, 'void'), pair(REQUIRED, 'void')]).toEqual([FORK, FORK, 'breaking']);
    // Taken and returned: soft-risk only when both allow it.
    expect([pair(MORE, 'Options'), pair(WIDER, 'Options'), pair(REQUIRED, 'Options')]).toEqual([
      FORK,
      'breaking',
      'breaking',
    ]);
    // Handed back in a part: read where the part keeps `pet`, required or not.
    for (const part of ['Partial<Options>', "Pick<Options, 'pet'>", "Omit<Options, 'id'>", 'list[Options]']) {
      expect([pair(MORE, part), pair(WIDER, part)], part).toEqual([FORK, 'breaking']);
    }
    for (const part of ["Pick<Options, 'id'>", "Omit<Options, 'pet'>"]) {
      expect([pair(MORE, part), pair(WIDER, part)], part).toEqual([FORK, FORK]);
    }
  });
});

// ---------------------------------------------------------------------------
// keepsWhatWasRead
// ---------------------------------------------------------------------------

describe('#774 keepsWhatWasRead', () => {
  const context = (
    oldSymbols: CompatSymbol[],
    newSymbols: CompatSymbol[],
    over: Partial<ReadTypeContext> = {},
  ): ReadTypeContext => {
    const baselineTypes = declaredTypes(snapshot('node', oldSymbols));
    return {
      structural: true,
      baselineTypes,
      wholeBaselineTypes: baselineTypes,
      candidateTypes: declaredTypes(snapshot('node', newSymbols)),
      sameType: (oldText, newText) => oldText === newText,
      leftOutReadsAsAbsent: true,
      ...over,
    };
  };
  const kept = (oldText: string, newText: string, over: Partial<ReadTypeContext> = {}, others: CompatSymbol[] = []) =>
    keepsWhatWasRead(
      'Pet',
      'PetB',
      context([...others, ...model('Pet', { name: oldText })], [...others, ...model('PetB', { name: newText })], over),
    );

  it('answers for two types that list fields, and for nothing else', () => {
    const pet = model('Pet', { name: 'string' });
    expect(keepsWhatWasRead('Pet', 'PetB', context(pet, model('PetB', { name: 'string' })))).toBe(true);
    expect(keepsWhatWasRead('Pet', 'PetB', context(pet, []))).toBe(false);
    expect(keepsWhatWasRead('Pet', 'PetB', context([], model('PetB', { name: 'string' })))).toBe(false);
    expect(keepsWhatWasRead('Pet', 'PetB', context([], []))).toBe(false);
    expect(keepsWhatWasRead('Pet', 'PetB', context([sym('Pet', 'alias')], [sym('PetB', 'alias')]))).toBe(false);
    for (const value of [undefined, null, 1, {}, ['Pet']]) {
      expect(keepsWhatWasRead(value, 'PetB', context(pet, model('PetB', { name: 'string' })))).toBe(false);
      expect(keepsWhatWasRead('Pet', value, context(pet, model('PetB', { name: 'string' })))).toBe(false);
    }
  });

  it.each<[string, string, boolean, boolean]>([
    // [old text, new text, by shape, by name]
    ['string', 'string', true, true],
    ['string', 'string | number', false, false],
    ['string | number', 'string', true, false],
    ['string | number', 'number | string', true, false],
    ['string | null', 'string', true, false],
    ['string', 'string | null', false, false],
    ['string[]', 'string[]', true, true],
    ['(string | number)[]', 'string[]', true, false],
    ['string[]', 'readonly string[]', false, false],
    ['readonly string[]', 'string[]', true, false],
    ['Promise<string | number>', 'Promise<string>', true, false],
    ['Sink<string | number>', 'Sink<string>', false, false],
    ['{ a: string; }', '{ a: string; b: number; }', true, false],
    ['{ a: string; b: number; }', '{ a: string; }', false, false],
    ['{ a: string | number; }', '{ a: string; }', true, false],
    ['{ a?: string | undefined; }', '{ a: string; }', true, false],
    ['{ a: string; }', '{ a?: string | undefined; }', false, false],
    ["'a' | 'b'", "'a'", true, false],
    ['() => void', '() => void', true, true],
    ['() => string | number', '() => string', false, false],
    // A text the extractor cut short: what it names is still named, what it left out is not.
    ['"a" | "b" | ... 12 more ... | "z"', '"a" | "b"', true, false],
    ['"a" | "b"', '"a" | "b" | ... 12 more ... | "z"', false, false],
  ])('%s → %s', (oldText, newText, byShape, byName) => {
    expect(kept(oldText, newText)).toBe(byShape);
    expect(kept(oldText, newText, { structural: false })).toBe(byName);
    expect(kept(oldText, newText, { structural: undefined })).toBe(byName);
  });

  it('reads a type alias recorded by its text as that text, on either side', () => {
    const alias = (name: string, text: string) => sym(name, 'alias', { aliasOf: text });
    const ids = [alias('Id', 'string | number'), alias('Narrow', 'string'), alias('Wide', 'string | number | boolean')];
    expect(kept('Id', 'Narrow', {}, ids)).toBe(true);
    expect(kept('Id', 'Wide', {}, ids)).toBe(false);
    expect(kept('string | number', 'Id', {}, ids)).toBe(true);
    expect(kept('string', 'Id', {}, ids)).toBe(false);
    // By name an alias lists no field: nothing to compare.
    expect(kept('Id', 'Narrow', { structural: false }, ids)).toBe(false);
  });

  it('adds what leaving a member out comes to where a reader then finds no value', () => {
    const pair = (oldText: string, newText: string, over: Partial<ReadTypeContext> = {}) =>
      kept(oldText, newText, over);
    expect(pair('string', '?string')).toBe(false);
    expect(pair('string | undefined', '?string')).toBe(true);
    expect(pair('?string', 'string | undefined')).toBe(true);
    expect(pair('?string', 'string')).toBe(true);
    expect(pair('?string', '?string | number')).toBe(false);
    expect(pair('string | null', '?string')).toBe(false);
    // Where leaving it out is a default, nothing is added.
    expect(pair('string', '?string', { leftOutReadsAsAbsent: false })).toBe(true);
    expect(pair('?string', 'string | undefined', { leftOutReadsAsAbsent: false })).toBe(false);
    // By name there is no union to add it to.
    expect(pair('string', '?string', { structural: false })).toBe(false);
    expect(pair('string', '?string', { structural: false, leftOutReadsAsAbsent: false })).toBe(true);
    // Optionality one side does not record says nothing.
    expect(pair('~string', '?string')).toBe(true);
    expect(pair('string', '~string')).toBe(true);
  });

  it("reads a class property's optionality from its type text, which is all that records it", () => {
    const interfaceOf = (owner: string, text: string) => model(owner, { name: text });
    const classOf = (owner: string, text: string) => [
      sym(owner, 'service_accessor'),
      sym(`${owner}.name`, 'property', { ownerFqName: owner, typeRef: { name: text } }),
    ];
    const ask = (oldSymbols: CompatSymbol[], newSymbols: CompatSymbol[], over: Partial<ReadTypeContext> = {}) =>
      keepsWhatWasRead('Pet', 'PetB', context(oldSymbols, newSymbols, over));
    // `class Pet { name: string }` → `interface PetB { name?: string }`.
    expect(ask(classOf('Pet', 'string'), interfaceOf('PetB', '?string'))).toBe(false);
    expect(ask(classOf('Pet', 'string | undefined'), interfaceOf('PetB', '?string'))).toBe(true);
    expect(ask(classOf('Pet', 'string'), interfaceOf('PetB', 'string'))).toBe(true);
    // The other way around: the class's text says it.
    expect(ask(interfaceOf('Pet', 'string'), classOf('PetB', 'string | undefined'))).toBe(false);
    expect(ask(interfaceOf('Pet', '?string'), classOf('PetB', 'string | undefined'))).toBe(true);
    expect(ask(interfaceOf('Pet', '?string'), classOf('PetB', 'string'))).toBe(true);
    expect(ask(classOf('Pet', 'string | undefined'), classOf('PetB', 'string'))).toBe(true);
    expect(ask(classOf('Pet', 'string'), classOf('PetB', 'string | undefined'))).toBe(false);
    // A field that records no optionality is no class property: it says nothing.
    expect(ask(interfaceOf('Pet', '~string'), interfaceOf('PetB', '?string'))).toBe(true);
    // By name there is no text to read it from: newly left out is refused as it stands.
    expect(ask(classOf('Pet', 'string | undefined'), interfaceOf('PetB', '?string'), { structural: false })).toBe(
      false,
    );
    expect(ask(classOf('Pet', 'string'), interfaceOf('PetB', '?string'), { leftOutReadsAsAbsent: false })).toBe(true);
  });

  it('compares two fields by their resolved texts when both snapshots record their optionality', () => {
    const field = (owner: string, extra: Partial<CompatSymbol>) => [
      sym(owner, 'alias', { extends: [] }),
      sym(`${owner}.name`, 'field', { ownerFqName: owner, typeRef: { name: 'string' }, ...extra }),
    ];
    const ask = (oldExtra: Partial<CompatSymbol>, newExtra: Partial<CompatSymbol>) =>
      keepsWhatWasRead('Pet', 'PetB', context(field('Pet', oldExtra), field('PetB', newExtra)));
    expect(ask({ optional: false }, { optional: false, resolvedType: 'string | number' })).toBe(false);
    expect(ask({ optional: false, resolvedType: 'string | number' }, { optional: false })).toBe(true);
    // One side does not record it: the texts every baseline holds are compared.
    expect(ask({}, { optional: false, resolvedType: 'string | number' })).toBe(true);
    expect(ask({ optional: false }, { resolvedType: 'string | number' })).toBe(true);
  });

  it('asks the new type for the members no field lists, where the old type has some', () => {
    const indexed = (name: string, extra: Partial<CompatSymbol>) => model(name, { name: 'string' }, extra);
    const INDEX = { hasUnlistedMembers: true, unlistedMembers: ['[key: string]: string'] };
    const ask = (oldExtra: Partial<CompatSymbol>, newExtra: Partial<CompatSymbol>) =>
      keepsWhatWasRead('Pet', 'PetB', context(indexed('Pet', oldExtra), indexed('PetB', newExtra)));
    expect(ask(INDEX, INDEX)).toBe(true);
    expect(ask(INDEX, { hasUnlistedMembers: false })).toBe(false);
    expect(ask(INDEX, {})).toBe(false);
    expect(ask(INDEX, { hasUnlistedMembers: true, unlistedMembers: ['[key: string]: string | number'] })).toBe(false);
    expect(ask(INDEX, { hasUnlistedMembers: true })).toBe(false);
    expect(ask({ hasUnlistedMembers: true }, INDEX)).toBe(false);
    expect(
      ask({ hasUnlistedMembers: true, unlistedMembers: [] }, { hasUnlistedMembers: true, unlistedMembers: [] }),
    ).toBe(false);
    // An old type that has none, or does not say, asks nothing.
    expect(ask({ hasUnlistedMembers: false }, INDEX)).toBe(true);
    expect(ask({}, INDEX)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Every value kind at the keys the question reads
// ---------------------------------------------------------------------------

describe('#774 a snapshot that holds something else where the question reads', () => {
  const KINDS: unknown[] = [undefined, null, true, false, 0, 1, '', 'x', [], ['x'], {}, { name: 'x' }];

  it.each(['node', 'python', 'elixir'] as const)(
    'never throws, and credits only what it can read, in %s',
    (language) => {
      const shaped = language === 'node' ? { hasUnlistedMembers: false } : {};
      const owner = model('Home', { city: 'str' }, shaped);
      const pair = (change: (symbols: CompatSymbol[]) => CompatSymbol[], policy: Partial<CompatPolicyHints> = {}) => {
        const [oldSymbols, newSymbols] = forked(
          { name: 'str', home: 'Home' },
          { name: 'str', home: 'HomeB', tag: '?str' },
          [owner, model('HomeB', { city: 'str', zip: '?str' }, shaped)],
        );
        return linesOf([change(oldSymbols), change(newSymbols)], language, policy);
      };
      const set = (fqName: string, key: string, value: unknown) => (symbols: CompatSymbol[]) =>
        symbols.map((symbol) => (symbol.fqName === fqName ? ({ ...symbol, [key]: value } as CompatSymbol) : symbol));
      expect(pair((symbols) => symbols)).toEqual(BOTH_FORK);
      const sites: [string, string][] = [
        ['Pet.name', 'typeRef'],
        ['PetB.name', 'typeRef'],
        ['Pet.name', 'resolvedType'],
        ['PetB.name', 'resolvedType'],
        ['Pet.name', 'optional'],
        ['PetB.name', 'optional'],
        ['PetB.tag', 'typeRef'],
        ['PetB.home', 'typeRef'],
        ['Home.city', 'typeRef'],
        ['HomeB.city', 'typeRef'],
        ['HomeB.city', 'optional'],
        ['Pet', 'hasUnlistedMembers'],
        ['PetB', 'hasUnlistedMembers'],
        ['Pet', 'unlistedMembers'],
        ['PetB', 'unlistedMembers'],
        ['Home', 'extends'],
        ['HomeB', 'extends'],
        ['HomeB', 'aliasOf'],
      ];
      for (const [fqName, key] of sites) {
        for (const kind of KINDS) {
          for (const name of key === 'typeRef' ? [false, true] : [false]) {
            const value = name ? { name: kind } : kind;
            const label = `${fqName}.${key} = ${JSON.stringify(value)}`;
            // The classifier normalizes a Python text before it compares a
            // field with itself, and throws on one that is no text, as it did
            // before: only a field both snapshots hold gets there.
            const inPlace = !fqName.startsWith('PetB.') && !fqName.startsWith('HomeB.');
            if (language === 'python' && inPlace && name && Boolean(kind) && typeof kind !== 'string') {
              expect(() => pair(set(fqName, key, value)), label).toThrow(TypeError);
              continue;
            }
            let lines: [string, string] | undefined;
            expect(() => (lines = pair(set(fqName, key, value))), label).not.toThrow();
            expect(['breaking', FORK], label).toContain(lines![0]);
            expect(lines![1], label).toBe(lines![0]);
          }
        }
      }
      for (const kind of KINDS) {
        expect(() => pair((symbols) => symbols, { parameterTypesAreStructural: kind as boolean })).not.toThrow();
      }
    },
  );

  it('credits a kept field whose type text is not a text on neither side', () => {
    const lines = (oldRef: unknown, newRef: unknown) => {
      const [oldSymbols, newSymbols] = forked({ name: 'str' }, { name: 'str' });
      const set = (symbols: CompatSymbol[], fqName: string, typeRef: unknown) =>
        symbols.map((symbol) => (symbol.fqName === fqName ? ({ ...symbol, typeRef } as CompatSymbol) : symbol));
      return linesOf(
        [set(oldSymbols, 'Pet.name', oldRef), set(set(newSymbols, 'Pet.name', oldRef), 'PetB.name', newRef)],
        'go',
      );
    };
    expect(lines({ name: 'str' }, { name: 'str' })).toEqual(BOTH_FORK);
    for (const broken of [{ name: 5 }, { name: null }, {}, 'str', 5, true]) {
      expect(lines({ name: 'str' }, broken), JSON.stringify(broken)).toEqual(BOTH_BREAKING);
      expect(lines(broken, broken), JSON.stringify(broken)).toEqual(BOTH_BREAKING);
    }
    // No type at all: the member is compared by its name, as before.
    for (const none of [undefined, null, false, 0, '']) {
      expect(lines({ name: 'str' }, none), JSON.stringify(none)).toEqual(BOTH_FORK);
    }
  });
});
