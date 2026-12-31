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
import { ALL_LANGUAGE_IDS, getDefaultPolicy } from '../../src/compat/policy.js';
import { unapprovedChanges } from '../../src/compat/approvals.js';
import { formatHumanSummary, generateReport } from '../../src/compat/report.js';
import type { Extractor } from '../../src/compat/types.js';
import { elixirExtractor } from '../../src/compat/extractors/elixir.js';
import { goExtractor } from '../../src/compat/extractors/go.js';
import { kotlinExtractor } from '../../src/compat/extractors/kotlin.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { phpExtractor } from '../../src/compat/extractors/php.js';
import { pythonExtractor } from '../../src/compat/extractors/python.js';

/**
 * #772: a snapshot records each field's `optional`, and `diffSnapshots` read
 * it for one change, a field that becomes required on a type callers build.
 * A required field of a returned type that becomes optional (`name: string`
 * → `name?: string`) gave no change at all, though code that reads it stops
 * compiling under `strict`, and the same edit written `name: string |
 * undefined`, or on a class property, is a breaking `field_type_changed`.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractors
// ---------------------------------------------------------------------------

const roots: string[] = [];

function writeSdk(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-772-'));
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

/** One line per change that is not an addition, as `oagen compat-diff` classifies it. */
const lines = (diff: CompatDiffResult): string[] =>
  diff.changes
    .filter((change) => change.severity !== 'additive')
    .map((change) => `${change.severity} ${change.category} ${change.symbol}`);

const exitCode = (diff: CompatDiffResult): number =>
  diff.changes.some((change) => severityMeetsThreshold(change.severity, 'breaking')) ? 1 : 0;

/** `oagen compat-extract` on both SDKs, then `oagen compat-diff`. */
async function compatDiff(extractor: Extractor, oldFiles: Record<string, string>, newFiles: Record<string, string>) {
  const oldRoot = writeSdk(oldFiles);
  const newRoot = writeSdk(newFiles);
  const baseline = apiSurfaceToSnapshot(await extractor.extract(oldRoot));
  const candidate = apiSurfaceToSnapshot(await extractor.extract(newRoot));
  const diff = diffSnapshots(baseline, candidate);
  return {
    oldRoot,
    newRoot,
    baseline,
    candidate,
    diff,
    lines: lines(diff),
    report: formatHumanSummary(diff),
    exitCode: exitCode(diff),
  };
}

/** `tsc --strict --noEmit` on one file: the line of each diagnostic. */
function compile(file: string, options: ts.CompilerOptions = {}): number[] {
  const program = ts.createProgram([file], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, ...options });
  const source = program.getSourceFile(file)!;
  return program
    .getSemanticDiagnostics(source)
    .map((diagnostic) => source.getLineAndCharacterOfPosition(diagnostic.start!).line + 1);
}

const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' }, include: ['src'] });
const nodeSdk = (source: string, more: Record<string, string> = {}): Record<string, string> => ({
  'tsconfig.json': TSCONFIG,
  'src/index.ts': source,
  ...more,
});
/** The time a test that builds several TypeScript programs may take on a loaded machine. */
const PROGRAMS = 120_000;
type Side = 'old' | 'new';
/** `text` in the new SDK, `otherwise` in the old one. */
const inNew = (side: Side, text: string, otherwise = '') => (side === 'new' ? text : otherwise);

// ---------------------------------------------------------------------------
// The issue's SDKs
// ---------------------------------------------------------------------------

/** The issue's reader, written for the old SDK. */
const ISSUE_READER = `import { PetsClient } from './src/index';

declare const pets: PetsClient;

export const length = async (): Promise<number> => (await pets.get('1')).name.length;
`;
const PETS_CLIENT = 'export declare class PetsClient { get(petId: string): Promise<Pet>; }\n';

/** The issue's five SDK pairs: `Pet` as written in the old SDK and in the new one. */
const ISSUE_PAIRS: Record<string, [before: string, after: string]> = {
  interface: [
    'export interface Pet { id: string; name: string }',
    'export interface Pet { id: string; name?: string }',
  ],
  alias: ['export type Pet = { id: string; name: string };', 'export type Pet = { id: string; name?: string };'],
  'interface-undefined': [
    'export interface Pet { id: string; name: string }',
    'export interface Pet { id: string; name: string | undefined }',
  ],
  'alias-undefined': [
    'export type Pet = { id: string; name: string };',
    'export type Pet = { id: string; name: string | undefined };',
  ],
  class: [
    'export declare class Pet { id: string; name: string }',
    'export declare class Pet { id: string; name?: string }',
  ],
};

const issueDiffs = new Map<string, ReturnType<typeof compatDiff>>();
/** One of the issue's pairs, extracted and diffed once. */
function issueDiff(pair: string): ReturnType<typeof compatDiff> {
  let result = issueDiffs.get(pair);
  if (result === undefined) {
    result = compatDiff(
      nodeExtractor,
      nodeSdk(`${ISSUE_PAIRS[pair][0]}\n${PETS_CLIENT}`, { 'reader.ts': ISSUE_READER }),
      nodeSdk(`${ISSUE_PAIRS[pair][1]}\n${PETS_CLIENT}`, { 'reader.ts': ISSUE_READER }),
    );
    issueDiffs.set(pair, result);
  }
  return result;
}

describe("#772 the issue's SDKs: a field of a returned type that becomes optional", () => {
  it(
    'reports the interface field as a breaking field_type_changed, and compat-diff exits 1',
    async () => {
      const result = await issueDiff('interface');
      expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 0 soft-risk, 0 additive

        Breaking:
          [field_type_changed] Pet.name — Field \`name\` became optional on \`Pet\`, which callers read through \`PetsClient.get\`: its value (\`string\`) may now be missing"
    `);
      expect(result.exitCode).toBe(1);
      // The snapshots record the change as the field's optionality, with one type text.
      const name = (snapshot: CompatSnapshot) => snapshot.symbols.find((sym) => sym.fqName === 'Pet.name')!;
      expect([name(result.baseline).optional, name(result.candidate).optional]).toEqual([false, true]);
      expect([name(result.baseline).typeRef, name(result.candidate).typeRef]).toEqual([
        { name: 'string' },
        { name: 'string' },
      ]);
      // And the reader written for the old SDK no longer compiles.
      expect(compile(join(result.oldRoot, 'reader.ts'))).toEqual([]);
      expect(compile(join(result.newRoot, 'reader.ts'))).toEqual([5]);
    },
    PROGRAMS,
  );

  it(
    'reports the type alias member the same way',
    async () => {
      const result = await issueDiff('alias');
      expect(result.lines).toEqual(['breaking field_type_changed Pet.name']);
      expect(result.exitCode).toBe(1);
      expect(compile(join(result.newRoot, 'reader.ts'))).toEqual([5]);
    },
    PROGRAMS,
  );

  it(
    'gives one line in one category for the edit, however the SDK spells it',
    async () => {
      for (const pair of Object.keys(ISSUE_PAIRS)) {
        const result = await issueDiff(pair);
        expect(result.lines, pair).toEqual(['breaking field_type_changed Pet.name']);
        expect(result.exitCode, pair).toBe(1);
        expect(result.diff.summary, pair).toEqual({ breaking: 1, softRisk: 0, additive: 0 });
        expect(compile(join(result.oldRoot, 'reader.ts')), pair).toEqual([]);
        expect(compile(join(result.newRoot, 'reader.ts')), pair).toEqual([5]);
      }
    },
    PROGRAMS,
  );

  it(
    'says what changed where the two type texts are one, and leaves the other spellings as they were',
    async () => {
      const change = async (pair: string) => {
        const [{ old, new: now, message, remediation, conceptualChangeId }] = (await issueDiff(pair)).diff.changes;
        return { old, new: now, message, remediation, conceptualChangeId };
      };
      expect(await change('interface')).toEqual({
        old: { type: 'string', required: 'true' },
        new: { type: 'string', required: 'false', handedBy: 'PetsClient.get' },
        message:
          'Field `name` became optional on `Pet`, which callers read through `PetsClient.get`: its value (`string`) may now be missing',
        remediation: undefined,
        conceptualChangeId: 'chg_field_type_changed_pet.name',
      });
      for (const pair of ['interface-undefined', 'alias-undefined', 'class']) {
        expect(await change(pair), pair).toEqual({
          old: { type: 'string' },
          new: { type: 'string | undefined' },
          message: 'Type changed for `Pet.name` from `string` to `string | undefined`',
          remediation: undefined,
          conceptualChangeId: 'chg_field_type_changed_pet.name',
        });
      }
    },
    PROGRAMS,
  );

  it(
    'reports the same under exactOptionalPropertyTypes, where an optional member is printed without `undefined`',
    async () => {
      const exact = { exactOptionalPropertyTypes: true };
      const sdk = (declaration: string) => ({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, ...exact }, include: ['src'] }),
        'src/index.ts': `${declaration}\n${PETS_CLIENT}`,
        'reader.ts': ISSUE_READER,
      });
      const required = 'export interface Pet { id: string; name: string }';
      for (const optional of [
        'export interface Pet { id: string; name?: string }',
        // Under the option this `undefined` is one the SDK wrote, and the classifier compares it.
        'export interface Pet { id: string; name?: string | undefined }',
        'export type Pet = { id: string; name?: string };',
      ]) {
        const before = optional.startsWith('export type') ? ISSUE_PAIRS.alias[0] : required;
        const result = await compatDiff(nodeExtractor, sdk(before), sdk(optional));
        expect(result.lines, optional).toEqual(['breaking field_type_changed Pet.name']);
        expect(compile(join(result.oldRoot, 'reader.ts'), exact), optional).toEqual([]);
        expect(compile(join(result.newRoot, 'reader.ts'), exact), optional).toEqual([5]);
      }
    },
    PROGRAMS,
  );

  it(
    'writes the line into the machine-readable report as any other',
    async () => {
      const { diff } = await issueDiff('interface');
      expect(generateReport(diff, 'node')).toEqual({
        schemaVersion: '1',
        language: 'node',
        summary: { breaking: 1, softRisk: 0, additive: 0 },
        changes: [
          {
            severity: 'breaking',
            category: 'field_type_changed',
            symbol: 'Pet.name',
            conceptualChangeId: 'chg_field_type_changed_pet.name',
            provenance: 'unknown',
            old: { type: 'string', required: 'true' },
            new: { type: 'string', required: 'false', handedBy: 'PetsClient.get' },
            message:
              'Field `name` became optional on `Pet`, which callers read through `PetsClient.get`: its value (`string`) may now be missing',
          },
        ],
      });
    },
    PROGRAMS,
  );
});

// ---------------------------------------------------------------------------
// The matrix: one member that changes, by who reads its type
// ---------------------------------------------------------------------------

/**
 * One row of the matrix: an SDK in which one member changes, and code written
 * for the old SDK. Names are written with a `%`, replaced by the row's
 * number, so that all rows are one SDK pair and the TypeScript program is
 * built once per side.
 */
interface Row {
  name: string;
  /** The row's declarations, which export a `Client%`. */
  source: (side: Side) => string;
  /** The body of a function that is handed the row's `client`. */
  reader: string;
  /** Whether `tsc --strict` refuses the reader against the new SDK. */
  breaks: boolean;
  /** Every line of the report that is not an addition. */
  lines: string[];
  /** Why nothing is reported though the reader no longer compiles. */
  unseen?: string;
  /** The classes a caller reaches the row's types through, beside `Client%`. */
  entries?: string[];
  /**
   * What the types say of a caller breaking (see `strictCheck`), where that
   * is not what the reader says: the reader holds a value no member of the
   * row's classes hands it, reads a parameter TypeScript compares either way,
   * or reads the member where the types also see a caller that hands the whole
   * value on.
   */
  typesBreak?: boolean;
}

/** `Pet%`, whose `name` the new SDK makes optional. */
const PET = (side: Side) => `export interface Pet% { id: string; name${inNew(side, '?')}: string }\n`;
const NAME = ['breaking field_type_changed Pet%.name'];
const REX = `{ id: '1', name: 'Rex' }`;

/** A row over `Pet%`: what the client declares, what else the SDK does, and the reader. */
const pet = (
  name: string,
  client: string,
  reader: string,
  breaks: boolean,
  more: Partial<Row> & { also?: (side: Side) => string } = {},
): Row => ({
  name,
  source: (side) => `${PET(side)}${more.also?.(side) ?? ''}export declare class Client% { ${client} }\n`,
  reader,
  breaks,
  lines: more.unseen === undefined && breaks ? NAME : [],
  ...more,
});

const NO_TYPE_PARAMETERS = 'a class records no type parameters, so the snapshot does not say what it does with `Pet%`';
const NO_OPTIONALITY =
  "a class's properties carry no optionality, so the snapshot does not say which members the class requires";
const NOT_SAID =
  'what stands beside it in the union does not say which members it has, so a reader may already allow for a missing one';
const NOT_KNOWN =
  'an alias has no member a reader tells it by, and the walk tells an array from an object by nothing else, so what an alias holds is read only beside values that are no objects';
const NOT_DISTRIBUTED =
  '`Pick` and `Omit` over a union are one object type with the keys every member has, which the walk does not put together';
const NOT_ALONE =
  'what a member of a union that is no declared type holds is read only beside values that are no objects';
const NOT_CARRIED =
  "what the types an owner stands with give a member is not carried to what the member's own value holds, which is then not read";
const ANOTHER_TEXT =
  'the operands that require the member give it another type text than the type gives its own member, and the walk compares type texts';
const REQUIRED = '`Required` hands out members that are there whatever the type declares, so it is not read at all';
const NO_STATICS = 'the node extractor records no static member of a class';
const NOT_A_HOLDER = 'a generic of a library that is not known to hold its argument';
const NO_USE = 'the SDK neither takes the type nor hands it out, so the snapshot shows no reader of it';

const ROWS: Row[] = [
  // The member's owner.
  pet('owner: an interface', 'get(): Promise<Pet%>;', '(await client.get()).name.length;', true),
  {
    name: 'owner: a type alias of an object type',
    source: (side) => `export type Pet% = { id: string; name${inNew(side, '?')}: string };
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).name.length;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'owner: an intersection alias, its own member',
    source: (side) => `export interface Base% { id: string }
export type Pet% = Base% & { name${inNew(side, '?')}: string };
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).name.length;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'owner: an intersection alias, a member of the type it is written with',
    source: (side) => `export interface Base% { id${inNew(side, '?')}: string }
export type Pet% = Base% & { name: string };
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).id.length;',
    breaks: true,
    // The alias lists the member as its own, and that record is the one read:
    // nothing hands out a `Base%` that is not a `Pet%`.
    lines: ['breaking field_type_changed Pet%.id'],
  },
  {
    name: 'owner: a class, whose property carries the change in its type text',
    source: (side) => `export declare class Pet% { id: string; name${inNew(side, '?')}: string; }
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).name.length;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'owner: a supertype, the member inherited',
    source: (side) => `export interface Base% { name${inNew(side, '?')}: string }
export interface Pet% extends Base% { id: string }
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).name.length;',
    breaks: true,
    // The subtype lists the member it inherits, and that record is the one read.
    lines: NAME,
  },
  {
    name: 'owner: a supertype whose member the returned subtype declares again, required',
    source: (side) => `export interface Base% { id: string; name${inNew(side, '?')}: string }
export interface Pet% extends Base% { name: string }
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'owner: a type an intersection alias is written with, the member declared again',
    source: (side) => `export interface Base% { id: string; name${inNew(side, '?')}: string }
export type Pet% = Base% & { name: string };
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'owner: an alias of a part of the type, which keeps the member',
    source: (side) => `${PET(side)}export type PetName% = Pick<Pet%, "name">;
export declare class Client% { get(): PetName%; }
`,
    reader: 'client.get().name.length;',
    breaks: true,
    lines: ['breaking field_type_changed PetName%.name'],
  },
  {
    name: 'owner: an alias of the type with every member required',
    source: (side) => `${PET(side)}export type Full% = Required<Pet%>;
export declare class Client% { get(): Full%; }
`,
    reader: 'client.get().name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'owner: a supertype that is returned, with a subtype nothing uses',
    source: (side) => `export interface Base% { name${inNew(side, '?')}: string }
export interface Pet% extends Base% { id: string }
export declare class Client% { get(): Promise<Base%>; }
`,
    reader: '(await client.get()).name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Base%.name'],
  },
  {
    name: 'owner: a member made optional by what the interface extends',
    source: (side) => `export interface Base% { name: string }
export interface Pet% extends ${inNew(side, 'Partial<Base%>', 'Base%')} { id: string }
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).name.length;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'owner: a generic interface, a member of its instantiation',
    source: (side) => `export interface Pet% { id: string }
export interface Page%<T> { data: T[]; cursor${inNew(side, '?')}: string }
export declare class Client% { list(): Promise<Page%<Pet%>>; }
`,
    reader: '(await client.list()).cursor.length;',
    breaks: true,
    lines: ['breaking field_type_changed Page%.cursor'],
  },
  {
    name: 'owner: a generic object alias and an alias that instantiates it',
    source: (side) => `export interface Pet% { id: string }
export type Box%<T> = { value: T; label${inNew(side, '?')}: string };
export type PetBox% = Box%<Pet%>;
export declare class Client% { get(): PetBox%; }
`,
    reader: 'client.get().label.length;',
    breaks: true,
    // `Box%.label` changes as well, and nothing reads a `Box%` that is not a `PetBox%`:
    // the alias is recorded with the members it comes to, not as `Box%<Pet%>`.
    lines: ['breaking field_type_changed PetBox%.label'],
  },
  {
    name: 'owner: an interface, a method that becomes optional',
    source: (side) => `export interface Handle% { id: string; retry${inNew(side, '?')}(): void }
export declare class Client% { handle(): Handle%; }
`,
    reader: 'client.handle().retry();',
    breaks: true,
    lines: ['breaking field_type_changed Handle%.retry'],
  },
  {
    name: 'owner: an interface, a readonly member',
    source: (side) => `export interface Pet% { readonly id: string; readonly name${inNew(side, '?')}: string }
export declare class Client% { get(): Pet%; }
`,
    reader: 'client.get().name.length;',
    breaks: true,
    lines: NAME,
  },

  // How the owner is read: what a callable returns.
  pet('returned as it is', 'get(): Pet%;', 'client.get().name.length;', true),
  pet('returned in an array', 'list(): Pet%[];', 'client.list()[0].name.length;', true),
  pet('returned in a promise of an array', 'list(): Promise<Pet%[]>;', '(await client.list())[0].name.length;', true),
  pet('returned in a ReadonlyArray', 'list(): ReadonlyArray<Pet%>;', 'client.list()[0].name.length;', true),
  pet('returned in a Record', 'all(): Record<string, Pet%>;', "client.all()['a'].name.length;", true),
  pet('returned in a Map', 'all(): Map<string, Pet%>;', "client.all().get('a')!.name.length;", true),
  pet('returned under an index signature', 'all(): { [id: string]: Pet% };', "client.all()['a'].name.length;", true),
  pet('returned in an interface with an index signature', 'all(): PetsById%;', "client.all()['a'].name.length;", true, {
    also: () => 'export interface PetsById% { [id: string]: Pet% }\n',
  }),
  pet(
    'returned by an interface with a call signature',
    'fetcher(): PetFetcher%;',
    "client.fetcher()('1').name.length;",
    true,
    {
      also: () => 'export interface PetFetcher% { (id: string): Pet%; label: string }\n',
    },
  ),
  pet(
    'taken by an interface with a call signature a method returns',
    'saver(): PetSaver%;',
    `client.saver()(${REX});`,
    false,
    {
      also: () => 'export interface PetSaver% { (pet: Pet%): void; label: string }\n',
    },
  ),
  pet('returned or null', 'find(): Pet% | null;', 'client.find()!.name.length;', true),
  pet(
    'returned or undefined, in a promise',
    'find(): Promise<Pet% | undefined>;',
    '(await client.find())!.name.length;',
    true,
  ),
  pet('returned in a union with another type', 'get(): Pet% | Owner%;', 'client.get().name.length;', true, {
    also: () => 'export interface Owner% { name: string }\n',
  }),
  pet(
    'returned in an alias of a union',
    'get(): Result%;',
    "const one = client.get();\n  if ('name' in one) one.name.length;",
    true,
    {
      also: () => 'export interface Failure% { message: string }\nexport type Result% = Pet% | Failure%;\n',
    },
  ),
  // Beside a type that may leave a member of that name out, a reader allows for a missing one already.
  pet(
    'returned whole or under Partial, in one union',
    'get(): Pet% | Partial<Pet%>;',
    'client.get().name?.length;',
    false,
  ),
  pet(
    'returned in a union with a type that declares the member optional',
    'get(): Pet% | Draft%;',
    'client.get().name?.length;',
    false,
    {
      also: () => 'export interface Draft% { id?: string; name?: string }\n',
    },
  ),
  pet(
    'returned whole or under a Pick that lists another member, in one union',
    'get(): Pet% | Pick<Pet%, "id">;',
    "const one = client.get();\n  if ('name' in one) one.name.length;",
    true,
    // A `Pet%` is a `Pick<Pet%, "id">` as well, so the types let the new SDK
    // pass for the old one; the reader that told the two apart does not compile.
    { typesBreak: false },
  ),
  {
    name: 'returned in a union with a variant that declares the member optional, told apart by a literal',
    source: (side) => `export interface Cat% { kind: 'cat'; name${inNew(side, '?')}: string }
export interface Dog% { kind: 'dog'; name?: string }
export declare class Client% { get(): Cat% | Dog%; }
`,
    reader: "const one = client.get();\n  if (one.kind === 'cat') one.name.length;",
    breaks: true,
    lines: ['breaking field_type_changed Cat%.name'],
  },
  pet(
    'returned in a union with a type that declares the member optional and lacks another member',
    'get(): Pet% | Nickname%;',
    "const one = client.get();\n  if ('id' in one) one.name.length;",
    true,
    {
      also: () => 'export interface Nickname% { name?: string }\n',
      // A `Pet%` is a `Nickname%` as well, so the types let the new SDK pass for the old one.
      typesBreak: false,
    },
  ),
  {
    name: 'returned in a union with a variant that declares the member optional and the same literal',
    source: (side) => `export interface Cat% { kind: 'cat'; name${inNew(side, '?')}: string }
export interface Kitten% { kind: 'cat'; name?: string }
export declare class Client% { get(): Cat% | Kitten%; }
`,
    reader: 'client.get().name?.length;',
    breaks: false,
    lines: [],
  },
  // Beside an object type written in place, by its members; beside a type of the same members.
  pet(
    'returned in a union with an object type written in place that may leave the member out',
    'get(): Pet% | { id?: string; name?: string };',
    'client.get().name?.length;',
    false,
  ),
  pet(
    'returned in a union with a type that gives the member another type',
    'get(): Pet% | Other%;',
    'client.get().name?.length;',
    false,
    {
      also: () => 'export interface Other% { id: string; name: string | undefined }\n',
      // Whoever reads the member allows for a missing value already. The types
      // see the caller that hands the whole value to something that requires
      // the member to be there, which nothing is reported for.
      typesBreak: true,
    },
  ),
  pet(
    'returned in a union with a type of the same members, each required',
    'get(): Pet% | Twin%;',
    'client.get().name.length;',
    true,
    { also: () => 'export interface Twin% { id: string; name: string }\n' },
  ),
  pet(
    "returned in a union with a library's class",
    'get(): Pet% | Date;',
    'const one = client.get();\n  if (!(one instanceof Date)) one.name.length;',
    true,
    { unseen: NOT_SAID },
  ),
  pet('returned in a union with a Record', 'get(): Pet% | Record<string, string>;', 'client.get().name.length;', true, {
    unseen: NOT_SAID,
  }),
  // Beside a type a reader tells from an object of the SDK's by what it is.
  pet(
    'returned in a union with a class of the SDK',
    'get(): Pet% | Failure%;',
    'const one = client.get();\n  if (!(one instanceof sdk.Failure%)) one.name.length;',
    true,
    { also: () => 'export declare class Failure% { message: string; }\n' },
  ),
  pet(
    'returned in a union with an enum of the SDK',
    'get(): Pet% | Status%;',
    "const one = client.get();\n  if (typeof one !== 'string') one.name.length;",
    true,
    { also: () => "export declare enum Status% { Gone = 'gone' }\n" },
  ),
  pet(
    'returned in a union with an alias of string literals',
    'get(): Pet% | Gone%;',
    "const one = client.get();\n  if (typeof one !== 'string') one.name.length;",
    true,
    { also: () => "export type Gone% = 'gone' | 'lost';\n", unseen: NOT_SAID },
  ),
  pet(
    'returned in a union with an object type written in place, as the argument of a generic of the SDK',
    'get(): Page%<Pet% | { id?: string; name?: string }>;',
    'client.get().data[0].name?.length;',
    false,
    { also: () => 'export interface Page%<T> { data: T[] }\n' },
  ),
  // An intersection's members may each say another thing of one member.
  pet(
    'returned in an intersection that declares the member again',
    'get(): Pet% & { name: string };',
    'client.get().name.length;',
    false,
  ),
  pet(
    'returned in an intersection that declares the member again, optional',
    'get(): Pet% & { name?: string };',
    'client.get().name.length;',
    true,
  ),
  pet(
    'returned in an intersection with an object type written in place',
    'get(): Promise<Pet% & { requestId: string }>;',
    '(await client.get()).name.length;',
    true,
  ),
  pet('returned in an intersection with another type', 'get(): Pet% & Tagged%;', 'client.get().name.length;', true, {
    also: () => 'export interface Tagged% { tag: string }\n',
  }),
  pet(
    'returned in an intersection with a type that requires the member',
    'get(): Pet% & Named%;',
    'client.get().name.length;',
    false,
    {
      also: () => 'export interface Named% { name: string }\n',
    },
  ),
  pet('returned in an intersection with a class', 'get(): Pet% & Stamp%;', 'client.get().name.length;', true, {
    also: () => 'export declare class Stamp% { at: string; }\n',
    unseen: NO_OPTIONALITY,
  }),
  // What an alias stands with is said of the alias's value, and not of what that value holds.
  pet(
    'returned in an alias of an array, in an intersection that requires a member of that name',
    'get(): Pets% & { name: string };',
    'client.get()[0].name.length;',
    true,
    { also: () => 'export type Pets% = Pet%[];\n' },
  ),
  pet(
    'returned in an alias of an array, in a union with a type that may leave the member out',
    'get(): Pets% | { id?: string; name?: string };',
    'const all = client.get();\n  if (Array.isArray(all)) all[0].name.length;',
    true,
    { also: () => 'export type Pets% = Pet%[];\n', unseen: NOT_KNOWN },
  ),
  pet(
    'returned in an alias of a promise, in an intersection that requires a member of that name',
    'get(): Later% & { name: string };',
    '(await client.get()).name.length;',
    true,
    { also: () => 'export type Later% = Promise<Pet%>;\n' },
  ),
  pet(
    'returned in a generic alias of an array of its argument, in an intersection that requires a member of that name',
    'get(): Elements%<Pet%> & { name: string };',
    'client.get()[0].name.length;',
    true,
    { also: () => 'export type Elements%<T> = T[];\n' },
  ),
  pet(
    'returned in an alias of a Record, in an intersection with a type that names one key',
    'get(): ByName% & Rex%;',
    'client.get().other.name.length;',
    true,
    {
      also: () =>
        'export type ByName% = Record<string, Pet%>;\nexport interface Rex% { rex: Pet% & { name: string } }\n',
    },
  ),
  pet(
    'returned through an alias of the type, in an intersection that requires the member',
    'get(): Same% & { name: string };',
    'client.get().name.length;',
    false,
    { also: () => 'export type Same% = Pet%;\n' },
  ),
  pet(
    'returned through an alias of the type or null, in an intersection that requires the member',
    'get(): MaybePet% & { name: string };',
    'client.get().name.length;',
    false,
    { also: () => 'export type MaybePet% = Pet% | null;\n' },
  ),
  // What a type stands amid is part of it, and no alternative of the union the two stand in.
  pet(
    'returned in an intersection with its own Partial, in a union with null',
    'get(): (Pet% & Partial<Pet%>) | null;',
    'client.get()?.name.length;',
    true,
  ),
  // An intersection is one alternative of the union. It has the members of all its operands.
  pet(
    'returned in a union with an intersection whose operands together may leave both members out',
    'get(): Pet% | (Named% & Tagged%);',
    'client.get().name?.length;',
    false,
    { also: () => 'export interface Named% { name?: string }\nexport interface Tagged% { id?: string }\n' },
  ),
  pet(
    'returned in a union with an intersection of three operands that together may leave both members out',
    'get(): Pet% | (Named% & Tagged% & Noted%);',
    'client.get().name?.length;',
    false,
    {
      also: () =>
        'export interface Named% { name?: string }\nexport interface Tagged% { id?: string }\nexport interface Noted% { note?: string }\n',
    },
  ),
  pet(
    'returned in a union with an intersection, in an array, in a promise, or null',
    'get(): Promise<(Pet% | (Named% & Tagged%))[] | null>;',
    '(await client.get())?.[0].name?.length;',
    false,
    { also: () => 'export interface Named% { name?: string }\nexport interface Tagged% { id?: string }\n' },
  ),
  pet(
    'returned in a union with an intersection, one operand of which is an object type written in place',
    'get(): Pet% | (Named% & { id?: string });',
    'client.get().name?.length;',
    false,
    { also: () => 'export interface Named% { name?: string }\n' },
  ),
  pet(
    'returned in a union with an intersection, one operand of which is a union',
    'get(): Pet% | (Named% & (Tagged% | Other%));',
    'client.get().name?.length;',
    false,
    {
      also: () =>
        'export interface Named% { name?: string }\nexport interface Tagged% { id?: string }\nexport interface Other% { id?: string; note?: string }\n',
    },
  ),
  pet(
    'returned in a union with an alias of an intersection whose operands may leave both members out',
    'get(): Pet% | Both%;',
    'client.get().name?.length;',
    false,
    {
      also: () =>
        'export interface Named% { name?: string }\nexport interface Tagged% { id?: string }\nexport type Both% = Named% & Tagged%;\n',
    },
  ),
  pet(
    'returned in a union with an intersection, one operand of which requires the member',
    'get(): Pet% | (Named% & Tagged%);',
    'client.get().name.length;',
    true,
    { also: () => 'export interface Named% { name: string }\nexport interface Tagged% { id?: string }\n' },
  ),
  pet(
    'returned in a union with an intersection, one operand requires the member and another may leave it out',
    'get(): Pet% | (Named% & Loose%);',
    'client.get().name.length;',
    true,
    {
      also: () => 'export interface Named% { name: string }\nexport interface Loose% { id?: string; name?: string }\n',
    },
  ),
  pet(
    'returned in a union with an intersection that as a whole has no member of one name',
    'get(): Pet% | (Named% & Noted%);',
    "const one = client.get();\n  if ('id' in one) one.name.length;",
    true,
    {
      also: () => 'export interface Named% { name?: string }\nexport interface Noted% { note?: string }\n',
      // A `Pet%` is a `Named% & Noted%` as well, so the types let the new SDK pass for the old one.
      typesBreak: false,
    },
  ),
  {
    name: 'returned in a union with an intersection told apart by a literal one operand requires',
    source: (side) => `export interface Pet% { kind: 'pet'; name${inNew(side, '?')}: string }
export interface Named% { name?: string }
export interface Kind% { kind: 'other' }
export declare class Client% { get(): Pet% | (Named% & Kind%); }
`,
    reader: "const one = client.get();\n  if (one.kind === 'pet') one.name.length;",
    breaks: true,
    lines: ['breaking field_type_changed Pet%.name'],
  },
  // The type texts of the operands do not change whether the intersection requires a member.
  pet(
    'returned in a union with an intersection whose operands give the member two types',
    'get(): Pet% | (Named% & Lettered%);',
    'client.get().name.length;',
    true,
    {
      also: () =>
        "export interface Named% { name: string }\nexport interface Lettered% { id: string; name: 'a' | 'b' }\n",
    },
  ),
  pet(
    'returned in a union with an intersection of three operands, two of which require the member with two types',
    'get(): Pet% | (Named% & Lettered% & Tagged%);',
    'const name: string = client.get().name;\n  void name;',
    true,
    {
      also: () =>
        "export interface Named% { name: string }\nexport interface Lettered% { name: 'a' | 'b' }\nexport interface Tagged% { id?: string }\n",
    },
  ),
  pet(
    'returned in a union with an intersection, two types for the member, one operand lets it be absent and one requires it',
    'get(): Pet% | (Named% & Lettered% & Tagged%);',
    'const name: string = client.get().name;\n  void name;',
    true,
    {
      also: () =>
        "export interface Named% { name?: string }\nexport interface Lettered% { name: 'a' | 'b' }\nexport interface Tagged% { id?: string }\n",
      unseen: ANOTHER_TEXT,
    },
  ),
  pet(
    'returned in a union with an intersection, two types for the member, one of them unknown',
    'get(): Pet% | (Vague% & Named% & Tagged%);',
    'const name: string = client.get().name;\n  void name;',
    true,
    {
      also: () =>
        'export interface Vague% { name: unknown }\nexport interface Named% { name: string }\nexport interface Tagged% { id?: string }\n',
    },
  ),
  pet(
    'returned in a union with an intersection, one operand lets the value be undefined and one requires a string',
    'get(): Pet% | (Loose% & Named% & Tagged%);',
    'const name: string = client.get().name;\n  void name;',
    true,
    {
      also: () =>
        'export interface Loose% { name: string | undefined }\nexport interface Named% { name: string }\nexport interface Tagged% { id?: string }\n',
    },
  ),
  pet(
    'returned in a union with an intersection, two types for the member, one from an operand written in place',
    "get(): Pet% | (Named% & Tagged% & { name: 'a' | 'b' });",
    'const name: string = client.get().name;\n  void name;',
    true,
    { also: () => 'export interface Named% { name: string }\nexport interface Tagged% { id?: string }\n' },
  ),
  pet(
    'returned in a union with an intersection, two types for the member, the intersection has no member of one name',
    'get(): Pet% | (Named% & Lettered%);',
    "const one = client.get();\n  if ('id' in one) one.name.length;",
    true,
    {
      also: () => "export interface Named% { name?: string }\nexport interface Lettered% { name?: 'a' | 'b' }\n",
      // The types let the new SDK pass for the old one: a `Pet%` without a `name` is the
      // intersection as well. The reader that told the two apart with `in` does not compile.
      typesBreak: false,
    },
  ),
  pet(
    'returned in a union with an intersection, the operand with a string lets the member be absent, the other requires a string or undefined',
    'get(): Pet% | (Named% & Loose% & Tagged%);',
    'const name: string | undefined = client.get().name;\n  void name;',
    false,
    {
      also: () =>
        'export interface Named% { name?: string }\nexport interface Loose% { name: string | undefined }\nexport interface Tagged% { id?: string }\n',
      // The reader of the member lets the value be `undefined` already. The types see the
      // caller that hands the whole value to something that requires the member.
      typesBreak: true,
    },
  ),
  pet(
    'returned in a union with an intersection, the operand with a string lets the member be absent, the other requires a number or undefined',
    'get(): Pet% | (Named% & Looser% & Tagged%);',
    'const name: string | undefined = client.get().name;\n  void name;',
    false,
    {
      also: () =>
        'export interface Named% { name?: string }\nexport interface Looser% { name: number | undefined }\nexport interface Tagged% { id?: string }\n',
    },
  ),
  pet(
    'returned in a union with an intersection, two types for the member, each operand lets it be absent',
    'get(): Pet% | (Named% & Lettered% & Tagged%);',
    'client.get().name?.length;',
    false,
    {
      also: () =>
        "export interface Named% { name?: string }\nexport interface Lettered% { name?: 'a' | 'b' }\nexport interface Tagged% { id?: string }\n",
    },
  ),
  {
    name: 'returned in a union with an intersection, two types for the discriminant, one a literal that tells it apart',
    source: (side) => `export interface Pet% { kind: 'pet'; name${inNew(side, '?')}: string }
export interface Other% { kind: 'other'; name?: string }
export interface Kinded% { kind: string }
export declare class Client% { get(): Pet% | (Other% & Kinded%); }
`,
    reader: "const one = client.get();\n  if (one.kind === 'pet') one.name.length;",
    breaks: true,
    lines: ['breaking field_type_changed Pet%.name'],
  },
  pet(
    'returned in a union with an intersection, two types for the member, each of which lets the value be undefined',
    'get(): Pet% | (Loose% & Looser% & Tagged%);',
    'const name: string | undefined = client.get().name;\n  void name;',
    false,
    {
      also: () =>
        'export interface Loose% { name: string | undefined }\nexport interface Looser% { name: number | undefined }\nexport interface Tagged% { id?: string }\n',
    },
  ),
  pet(
    "returned in a union with an intersection, two types for the member, neither the member's own type",
    'get(): Pet% | (Lettered% & Marked% & Tagged%);',
    'const name: string = client.get().name;\n  void name;',
    true,
    {
      also: () =>
        "export interface Lettered% { name: 'a' | 'b' }\nexport interface Marked% { name: 'a' | 'c' }\nexport interface Tagged% { id?: string }\n",
      unseen: ANOTHER_TEXT,
    },
  ),
  // `Pick` and `Omit` take the keys every member of a union has, as one object type.
  pet(
    'returned under Omit of another member, in a union with null',
    'get(): Omit<Pet% | null, "id">;',
    'const one: {} = client.get();\n  void one;',
    false,
  ),
  pet(
    'returned under Pick of the member, in a union with a type that requires it',
    'get(): Pick<Pet% | Twin%, "name">;',
    'client.get().name.length;',
    true,
    { also: () => 'export interface Twin% { id: string; name: string }\n', unseen: NOT_DISTRIBUTED },
  ),
  // A name the SDK declares for itself (`localNames`) is not the exported type of that name.
  pet(
    "handed to a callback as the method's type parameter, which bears the type's name",
    'on<Pet%>(handler: (event: Pet%) => void): void;',
    'client.on<string>((event) => event.length);',
    false,
  ),
  pet(
    "returned as the method's type parameter, which bears the type's name and a parameter takes",
    'echo<Pet%>(value: Pet%): Pet%;',
    "client.echo('rex').length;",
    false,
  ),
  pet(
    "returned by one method, where another method's type parameter bears the type's name",
    'echo<Pet%>(value: Pet%): Pet%; get(): Pet%;',
    'client.get().name.length;',
    true,
  ),
  pet(
    "held by a property, where a method's type parameter bears the type's name",
    'last: Pet%; echo<Pet%>(value: Pet%): Pet%;',
    'client.last.name.length;',
    true,
  ),
  {
    name: "returned in a type one of whose members is a namespace's type of the type's name",
    source: (side) => `${PET(side)}export declare namespace inner% { interface Pet% { tag: string } }
export interface Holder% { pet: inner%.Pet% }
export declare class Client% { get(): Holder%; }
`,
    reader: 'client.get().pet.tag.length;',
    breaks: false,
    lines: [],
  },
  // What a type stands amid holds a member there only as long as it requires the member.
  {
    name: 'returned in an intersection with a type that requires the member, both made optional',
    source: (side) => `${PET(side)}export interface Named% { name${inNew(side, '?')}: string }
export declare class Client% { get(): Pet% & Named%; }
`,
    reader: 'client.get().name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Named%.name', 'breaking field_type_changed Pet%.name'],
  },
  {
    name: 'returned in an intersection with a type that requires the member, the other made optional',
    source: (side) => `export interface Pet% { id: string; name: string }
export interface Named% { name${inNew(side, '?')}: string }
export declare class Client% { get(): Pet% & Named%; }
`,
    reader: 'client.get().name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'returned in an intersection with two types that require the member, two of the three made optional',
    source: (side) => `${PET(side)}export interface Named% { name${inNew(side, '?')}: string }
export interface Labeled% { name: string }
export declare class Client% { get(): Pet% & Named% & Labeled%; }
`,
    reader: 'client.get().name.length;',
    breaks: false,
    lines: [],
  },
  // What an object type written in place holds, a reader finds beside what the other members of the union hold.
  {
    name: 'held by an object type written in place, in a union with a type that holds another type under that name',
    source: (side) => `export interface Owner% { email?: string }
export interface OwnerDraft% { email${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Pet% | { id: string; owner: OwnerDraft% }; }
`,
    reader: 'client.get().owner.email?.length;',
    breaks: false,
    lines: [],
  },
  pet(
    'held by two object types written in place under one name, the other holding a type that may leave the member out',
    'get(): { a: Pet% } | { a: Draft% };',
    'client.get().a.name?.length;',
    false,
    { also: () => 'export interface Draft% { id?: string; name?: string }\n' },
  ),
  pet(
    'held by one of two object types written in place, the other with no member of that name',
    "get(): { kind: 'a'; pet: Pet% } | { kind: 'b'; owner: string };",
    "const one = client.get();\n  if (one.kind === 'a') one.pet.name.length;",
    true,
  ),
  // Two members of a union of one kind: what a reader finds in either is what both hold.
  pet(
    'returned in an array, in a union with an array of a type that may leave the member out',
    'get(): Pet%[] | Draft%[];',
    'client.get()[0].name?.length;',
    false,
    { also: () => 'export interface Draft% { id?: string; name?: string }\n' },
  ),
  pet(
    'returned in a generic of the SDK, in a union with the same generic written with a type that may leave it out',
    'get(): Page%<Pet%> | Page%<Draft%>;',
    'client.get().data[0].name?.length;',
    false,
    {
      also: () => 'export interface Draft% { id?: string; name?: string }\nexport interface Page%<T> { data: T[] }\n',
    },
  ),
  pet(
    'returned in an array, in a union with a type of the SDK',
    'get(): Pet%[] | Failure%;',
    'const all = client.get();\n  if (Array.isArray(all)) all[0].name.length;',
    true,
    { also: () => 'export interface Failure% { message: string }\n', unseen: NOT_ALONE },
  ),
  pet('returned in a tuple', 'pair(): [Pet%, string];', 'client.pair()[0].name.length;', true),
  pet('returned in an object type written in place', 'get(): { pet: Pet%; };', 'client.get().pet.name.length;', true),
  pet(
    'returned in an AsyncIterable',
    'stream(): AsyncIterable<Pet%>;',
    'for await (const one of client.stream()) one.name.length;',
    true,
  ),
  pet('returned by a static method', 'static make(): Pet%;', 'sdk.Client%.make().name.length;', true, {
    unseen: NO_STATICS,
  }),
  pet('returned under Readonly', 'get(): Readonly<Pet%>;', 'client.get().name.length;', true),
  pet('returned under Pick, which lists the member', 'get(): Pick<Pet%, "name">;', 'client.get().name.length;', true),
  pet('returned under Omit, which lists another member', 'get(): Omit<Pet%, "id">;', 'client.get().name.length;', true),
  // A part that hands no `name` that is sure to be there: no reader is affected.
  pet('returned under Partial only', 'get(): Partial<Pet%>;', 'client.get().name?.length;', false),
  pet(
    'returned under Pick only, which lists another member',
    'get(): Pick<Pet%, "id">;',
    'client.get().id.length;',
    false,
  ),
  pet(
    'returned under Omit only, which lists the member',
    'get(): Omit<Pet%, "name">;',
    'client.get().id.length;',
    false,
  ),
  pet('returned under Required only', 'get(): Required<Pet%>;', 'client.get().name.length;', false),
  pet(
    'returned under Partial by one method and whole by another',
    'find(): Partial<Pet%>; get(): Pet%;',
    'client.get().name.length;',
    true,
  ),
  // A function the caller is handed: its result is read, its parameter built.
  pet('returned as the result of a function', 'getter(): () => Pet%;', 'client.getter()().name.length;', true),
  pet('returned as the parameter of a function', 'setter(): (pet: Pet%) => void;', `client.setter()(${REX});`, false),
  pet(
    'returned in a function that takes a listener',
    'subscribe(): (listener: (pet: Pet%) => void) => void;',
    'client.subscribe()((one) => { one.name.length; });',
    true,
  ),

  // The SDK's own generics.
  pet(
    'returned in a generic interface that holds its argument',
    'list(): Promise<Page%<Pet%>>;',
    '(await client.list()).data[0].name.length;',
    true,
    {
      also: () => 'export interface Page%<T> { data: T[]; next: () => Promise<Page%<T>> }\n',
    },
  ),
  pet('returned in a generic object alias', 'get(): Box%<Pet%>;', 'client.get().value.name.length;', true, {
    also: () => 'export type Box%<T> = { value: T };\n',
  }),
  pet(
    'returned in a generic written with a default argument',
    'list(): Page%<Pet%>;',
    'client.list().data[0].name.length;',
    true,
    {
      also: () => 'export interface Page%<T, Cursor = string> { data: T[]; cursor: Cursor }\n',
    },
  ),
  pet(
    'returned in two generics, one in the other',
    'list(): Page%<Box%<Pet%>>;',
    'client.list().data[0].value.name.length;',
    true,
    {
      also: () => 'export interface Page%<T> { data: T[] }\nexport interface Box%<T> { value: T }\n',
    },
  ),
  pet(
    'returned in a generic that hands its argument to a member under Partial',
    'get(): Draft%<Pet%>;',
    'client.get().value.name?.length;',
    false,
    {
      also: () => 'export interface Draft%<T> { value: Partial<T> }\n',
    },
  ),
  pet(
    'returned in a generic that only takes its argument',
    'sink(): Sink%<Pet%>;',
    `client.sink().accept(${REX});`,
    false,
    {
      also: () => 'export interface Sink%<T> { accept: (value: T) => void }\n',
    },
  ),
  pet(
    'returned in a generic that holds and takes its argument',
    'cell(): Cell%<Pet%>;',
    'client.cell().value.name.length;',
    true,
    {
      also: () => 'export interface Cell%<T> { value: T; set: (value: T) => void }\n',
    },
  ),
  pet(
    'returned in a generic that hands its argument to a listener',
    'events(): Emitter%<Pet%>;',
    'client.events().on((one) => { one.name.length; });',
    true,
    { also: () => 'export interface Emitter%<T> { on: (listener: (event: T) => void) => void }\n' },
  ),
  pet(
    'returned in an alias of a generic instantiation',
    'list(): PetPage%;',
    'client.list().data[0].name.length;',
    true,
    {
      also: () => 'export interface Page%<T> { data: T[] }\nexport type PetPage% = Page%<Pet%>;\n',
    },
  ),
  pet(
    'returned in an interface that extends a generic instantiation',
    'list(): PetPage%;',
    'client.list().data[0].name.length;',
    true,
    {
      also: () =>
        'export interface Page%<T> { data: T[] }\nexport interface PetPage% extends Page%<Pet%> { total: number }\n',
    },
  ),
  pet('returned in a generic class', 'list(): Paged%<Pet%>;', 'client.list().data[0].name.length;', true, {
    also: () => 'export declare class Paged%<T> { data: T[]; }\n',
    unseen: NO_TYPE_PARAMETERS,
  }),
  pet(
    'returned in a generic of a library',
    'stream(): AsyncGenerator<Pet%>;',
    'for await (const one of client.stream()) one.name.length;',
    true,
    { unseen: NOT_A_HOLDER },
  ),

  // A type the returned one is built from.
  {
    name: 'one level down: a member of a type a returned type holds',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).owner.name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name'],
  },
  {
    name: 'two levels down, through an array and an optional member',
    source: (side) => `export interface Address% { city${inNew(side, '?')}: string }
export interface Owner% { addresses: Address%[] }
export interface Pet% { id: string; owner?: Owner% }
export declare class Client% { get(): Promise<Pet%>; }
`,
    reader: '(await client.get()).owner!.addresses[0].city.length;',
    breaks: true,
    lines: ['breaking field_type_changed Address%.city'],
  },
  {
    name: 'one level down, the holder returned under Partial',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Partial<Pet%>; }
`,
    reader: 'client.get().owner!.name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name'],
  },
  {
    name: 'one level down, amid an object type that declares the holding member again',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Pet% & { owner: { name: string } }; }
`,
    reader: 'client.get().owner.name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, beside a type that holds another type under the same member',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export interface OwnerDraft% { name?: string }
export interface Draft% { id: string; owner: OwnerDraft% }
export declare class Client% { get(): Pet% | Draft%; }
`,
    reader: 'client.get().owner.name?.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, beside a type that holds another type under the same member, told apart by a literal',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { kind: 'pet'; owner: Owner% }
export interface OwnerDraft% { name?: string }
export interface Draft% { kind: 'draft'; owner: OwnerDraft% }
export declare class Client% { get(): Pet% | Draft%; }
`,
    reader: "const one = client.get();\n  if (one.kind === 'pet') one.owner.name.length;",
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name'],
  },
  {
    name: 'one level down, through an alias of an intersection that declares the holding member again',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export type Strong% = Pet% & { owner: { name: string } };
export declare class Client% { get(): Strong%; }
`,
    reader: 'client.get().owner.name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, through a subtype that declares the holding member again',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export interface Strong% extends Pet% { owner: { name: string } }
export declare class Client% { get(): Strong%; }
`,
    reader: 'client.get().owner.name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, amid an object type that declares the holding member again, as the argument of a generic',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export interface Page%<T> { data: T[] }
export declare class Client% { get(): Page%<Pet% & { owner: { name: string } }>; }
`,
    reader: 'client.get().data[0].owner.name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, amid an object type that gives the holding member the same type',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Pet% & { owner: Owner% }; }
`,
    reader: 'client.get().owner.name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name'],
  },
  {
    name: 'two levels down, amid an object type that declares the first holding member again',
    source: (side) => `export interface Address% { city${inNew(side, '?')}: string }
export interface Owner% { address: Address% }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Pet% & { owner: { address: { city: string } } }; }
`,
    reader: 'client.get().owner.address.city.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, beside a type that holds the same type or null under the same member',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export interface Draft% { id: string; owner: Owner% | null }
export declare class Client% { get(): Pet% | Draft%; }
`,
    reader: 'client.get().owner?.name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name'],
  },
  {
    name: 'one level down, the holder in an alias of an array amid an object type that declares the holding member again',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export type Pets% = Pet%[];
export declare class Client% { get(): Pets% & { owner: { name: string } }; }
`,
    reader: 'client.get()[0].owner.name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name'],
  },
  {
    name: 'one level down, amid a type that holds a stronger type, both made optional',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface StrongOwner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export interface Strict% { owner: StrongOwner% }
export declare class Client% { get(): Pet% & Strict%; }
`,
    reader: 'client.get().owner.name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name', 'breaking field_type_changed StrongOwner%.name'],
  },
  {
    name: 'one level down, amid a type that holds a stronger type, one made optional',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface StrongOwner% { name: string }
export interface Pet% { id: string; owner: Owner% }
export interface Strict% { owner: StrongOwner% }
export declare class Client% { get(): Pet% & Strict%; }
`,
    reader: 'client.get().owner.name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, amid an object type that says nothing of the member',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Pet% & { owner: { tag: string } }; }
`,
    reader: 'client.get().owner.name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name'],
  },
  {
    name: 'one level down, another member of the type amid an object type that declares the holding member again',
    source: (side) => `export interface Owner% { name: string; email${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Pet% & { owner: { name: string } }; }
`,
    reader: 'client.get().owner.email.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.email'],
  },
  {
    name: 'one level down, the holding member written in place, amid a type that gives the member a stronger type',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; box: { value: Owner% } }
export interface StrongBox% { value: { name: string } }
export interface Strict% { box: StrongBox% }
export declare class Client% { get(): Pet% & Strict%; }
`,
    reader: 'client.get().box.value.name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, the holding member written in place, beside a type that gives the member another type',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface OwnerDraft% { name?: string }
export interface Pet% { id: string; box: { value: Owner% } }
export interface DraftBox% { value: OwnerDraft% }
export interface Draft% { id: string; box: DraftBox% }
export declare class Client% { get(): Pet% | Draft%; }
`,
    reader: 'client.get().box.value.name?.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, the holding member an array, amid a type that gives the member an alias of an array',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface StrongOwner% { name: string }
export type StrongOwners% = StrongOwner%[];
export interface Pet% { id: string; owners: Owner%[] }
export interface Strict% { owners: StrongOwners% }
export declare class Client% { get(): Pet% & Strict%; }
`,
    reader: 'client.get().owners[0].name.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, the holding member written in place, amid a type that says nothing of the member',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; box: { value: Owner% } }
export interface Tagged% { tag: string }
export declare class Client% { get(): Pet% & Tagged%; }
`,
    reader: 'client.get().box.value.name.length;',
    breaks: true,
    lines: ['breaking field_type_changed Owner%.name'],
  },
  {
    name: 'one level down, the holding member an array, amid an object type that gives the member an object type',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owners: Owner%[] }
export declare class Client% { get(): Pet% & { owners: { total: number } }; }
`,
    reader: 'client.get().owners[0].name.length;',
    breaks: true,
    lines: [],
    unseen: NOT_CARRIED,
  },
  {
    name: 'one level down, beside an intersection that holds another type under the member',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface OwnerDraft% { name?: string }
export interface Pet% { id: string; owner: Owner% }
export interface Held% { owner: OwnerDraft% }
export interface Tagged% { id?: string }
export declare class Client% { get(): Pet% | (Held% & Tagged%); }
`,
    reader: 'client.get().owner.name?.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, beside an intersection whose operands give the holding member two types',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface OwnerDraft% { name?: string }
export interface Pet% { id: string; owner: Owner% }
export interface Held% { owner: OwnerDraft% }
export interface Marked% { owner: { tag?: string } }
export interface Tagged% { id?: string }
export declare class Client% { get(): Pet% | (Held% & Marked% & Tagged%); }
`,
    reader: 'client.get().owner.name?.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'one level down, the holder returned under Required',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner?: Owner% }
export declare class Client% { get(): Required<Pet%>; }
`,
    reader: 'client.get().owner.name.length;',
    breaks: true,
    lines: [],
    unseen: REQUIRED,
  },
  {
    name: 'one level down, the holder returned under Omit of the member that holds it',
    source: (side) => `export interface Owner% { name${inNew(side, '?')}: string }
export interface Pet% { id: string; owner: Owner% }
export declare class Client% { get(): Omit<Pet%, "owner">; }
`,
    reader: 'client.get().id.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'a member of an interface that is a function: its result',
    source: (side) => `${PET(side)}export interface Handle% { fetch: () => Promise<Pet%> }
export declare class Client% { handle(): Handle%; }
`,
    reader: '(await client.handle().fetch()).name.length;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'a member of an interface that is a function: its parameter',
    source: (side) => `${PET(side)}export interface Handle% { save: (pet: Pet%) => void }
export declare class Client% { handle(): Handle%; }
`,
    reader: `client.handle().save(${REX});`,
    breaks: false,
    lines: [],
  },

  // A class's property.
  pet("the type of the client's property", 'last: Pet%;', 'client.last.name.length;', true),
  pet("the type of the client's optional property", 'last?: Pet%;', 'client.last!.name.length;', true),
  pet("the type of the client's accessor", 'get current(): Pet%;', 'client.current.name.length;', true),
  pet(
    'the type of a property of a class that is thrown',
    'get(): string;',
    'const error = null! as sdk.PetsError%;\n  error.pet.name.length;',
    true,
    { also: () => 'export declare class PetsError% extends Error { pet: Pet%; }\n', entries: ['PetsError%'] },
  ),
  pet('the type of a property of a class a method returns', 'get(): Wrapper%;', 'client.get().pet.name.length;', true, {
    also: () => 'export declare class Wrapper% { pet: Pet%; }\n',
  }),
  // A class's property is read by whoever holds an instance, one it built itself included:
  // the snapshot does not tell a class callers build from one the SDK hands them.
  pet(
    'the type of a property of a class a method only takes',
    'create(options: Options%): void;',
    'const options = new sdk.Options%();\n  options.pet.name.length;',
    true,
    { also: () => 'export declare class Options% { pet: Pet%; }\n', entries: ['Options%'] },
  ),

  // What a callback the caller writes is handed.
  pet(
    'the parameter of a callback',
    'on(handler: (event: Pet%) => void): void;',
    'client.on((event) => { event.name.length; });',
    true,
  ),
  pet(
    'the parameter of an optional callback',
    'on(handler?: (event: Pet%) => void): void;',
    'client.on((event) => { event.name.length; });',
    true,
  ),
  pet(
    'the parameter of a callback, in an array',
    'on(handler: (events: Pet%[]) => void): void;',
    'client.on((events) => { events[0].name.length; });',
    true,
  ),
  pet(
    'the parameter of a callback among the options a method takes',
    'create(options: Options%): void;',
    'client.create({ onDone: (one) => { one.name.length; } });',
    true,
    {
      also: () => 'export interface Options% { onDone: (pet: Pet%) => void }\n',
    },
  ),
  pet(
    'the parameter of a method among the options a method takes',
    'create(options: Options%): void;',
    'client.create({ onDone(one) { one.name.length; } });',
    true,
    {
      also: () => 'export interface Options% { onDone(pet: Pet%): void }\n',
      // A method's parameters are compared either way, so the types alone let it pass.
      typesBreak: false,
    },
  ),
  pet(
    'the parameter of a callback a constructor takes',
    'constructor(options: { onPet: (pet: Pet%) => void });',
    'new sdk.Client%({ onPet: (one) => { one.name.length; } });',
    true,
  ),
  pet(
    "the parameter of a callback, through the SDK's alias of the function type",
    'on(handler: PetHandler%): void;',
    'client.on((event) => { event.name.length; });',
    true,
    {
      also: () => 'export type PetHandler% = (event: Pet%) => void;\n',
    },
  ),
  pet(
    "the parameter of a callback, through the SDK's generic alias of the function type",
    'on(handler: Handler%<Pet%>): void;',
    'client.on((event) => { event.name.length; });',
    true,
    {
      also: () => 'export type Handler%<T> = (event: T) => void;\n',
    },
  ),
  pet(
    'the parameter of a callback, an interface with a call signature',
    'on(handler: PetHandler%): void;',
    'client.on((event) => { event.name.length; });',
    true,
    {
      also: () => 'export interface PetHandler% { (event: Pet%): void }\n',
    },
  ),
  // What the caller's callback returns, and what it is handed to call, the caller builds.
  pet('the result of a callback', 'each(build: () => Pet%): void;', `client.each(() => (${REX}));`, false),
  pet(
    'the result of a callback, in a promise',
    'each(build: () => Promise<Pet%>): void;',
    `client.each(async () => (${REX}));`,
    false,
  ),
  pet(
    'the parameter of a function a callback is handed',
    'register(setup: (emit: (pet: Pet%) => void) => void): void;',
    `client.register((emit) => emit(${REX}));`,
    false,
  ),
  pet(
    "the result of a callback, through the SDK's generic alias",
    'each(build: Maker%<Pet%>): void;',
    `client.each(() => (${REX}));`,
    false,
    {
      also: () => 'export type Maker%<T> = () => T;\n',
    },
  ),
  pet(
    'the parameter of a callback the options leave out',
    'create(options: Omit<Options%, "onDone">): void;',
    "client.create({ label: 'a' });",
    false,
    {
      also: () => 'export interface Options% { label: string; onDone: (pet: Pet%) => void }\n',
    },
  ),
  pet(
    'handed back by a generic of a library a parameter takes',
    'pipe(sink: WritableStream<Pet%>): void;',
    'client.pipe(new WritableStream<sdk.Pet%>({ write(one) { one.name.length; } }));',
    true,
    // The library declares what the stream takes as methods, compared either way.
    { unseen: NOT_A_HOLDER, typesBreak: false },
  ),

  // Taken, returned, both, neither.
  pet('both returned and taken, by one method', 'update(pet: Pet%): Pet%;', `client.update(${REX}).name.length;`, true),
  pet(
    'returned by one method and taken by another',
    'create(pet: Pet%): void; get(): Pet%;',
    `client.create(${REX});\n  client.get().name.length;`,
    true,
  ),
  pet('only taken', 'create(pet: Pet%): void;', `client.create(${REX});`, false),
  pet(
    'only taken, in a promise, an array, a Record and a Partial',
    'create(a: Promise<Pet%>, b: Pet%[], c: Record<string, Pet%>, d: Partial<Pet%>): void;',
    `client.create(Promise.resolve(${REX}), [${REX}], { a: ${REX} }, { name: 'Rex' });`,
    false,
  ),
  pet('only taken, by a constructor', 'constructor(pet: Pet%);', `new sdk.Client%(${REX});`, false),
  pet(
    'only taken, as a member of the options a method takes',
    'create(options: Options%): void;',
    `client.create({ pet: ${REX} });`,
    false,
    {
      also: () => 'export interface Options% { pet: Pet% }\n',
    },
  ),
  pet('neither taken nor returned', 'ping(): void;', 'const event = null! as sdk.Pet%;\n  event.name.length;', true, {
    unseen: NO_USE,
    typesBreak: false,
  }),
  pet(
    'taken, and held by a type the SDK neither takes nor returns',
    'create(pet: Pet%): void;',
    'const event = null! as sdk.PetEvent%;\n  event.pet.name.length;',
    true,
    {
      also: () => 'export interface PetEvent% { pet: Pet% }\n',
      unseen: NO_USE,
      typesBreak: false,
    },
  ),

  // The edit.
  {
    name: 'edit: the spelling in the type text',
    source: (side) => `export interface Pet% { id: string; name: string${inNew(side, ' | undefined')} }
export declare class Client% { get(): Pet%; }
`,
    reader: 'client.get().name.length;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'edit: the `?` and the spelling at once',
    source: (side) => `export interface Pet% { id: string; name${inNew(side, '?: string | undefined', ': string')} }
export declare class Client% { get(): Pet%; }
`,
    reader: 'client.get().name.length;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'edit: the `?` and `| null` at once',
    source: (side) => `export interface Pet% { id: string; name${inNew(side, '?: string | null', ': string')} }
export declare class Client% { get(): Pet%; }
`,
    reader: 'client.get().name.length;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'edit: a member that may be null becomes optional',
    source: (side) => `export interface Pet% { id: string; name${inNew(side, '?')}: string | null }
export declare class Client% { get(): Pet%; }
`,
    reader: 'const name: string | null = client.get().name;',
    breaks: true,
    lines: NAME,
  },
  {
    name: 'edit: retyped to a new type with every old field as it becomes optional',
    source: (side) => `export interface ErrorBody% { message: string }
${inNew(side, 'export interface ErrorBodyWithCode% { code?: string; message: string }\n')}export interface Pet% { id: string; failure${inNew(side, '?: ErrorBodyWithCode%', ': ErrorBody%')} }
export declare class Client% { get(): Pet%; }
`,
    reader: 'client.get().failure.message.length;',
    breaks: true,
    lines: ['breaking field_type_changed Pet%.failure'],
  },
  {
    name: 'edit: the reverse, an optional member becomes required',
    source: (side) => `export interface Pet% { id: string; name${inNew(side, '', '?')}: string }
export declare class Client% { get(): Pet%; }
`,
    reader: 'client.get().name?.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'edit: a member added as optional',
    source: (side) => `export interface Pet% { id: string${inNew(side, '; name?: string')} }
export declare class Client% { get(): Pet%; }
`,
    reader: 'client.get().id.length;',
    breaks: false,
    lines: [],
  },
  {
    name: 'edit: a member removed',
    source: (side) => `export interface Pet% { id: string${inNew(side, '', '; name: string')} }
export declare class Client% { get(): Pet%; }
`,
    reader: 'client.get().name.length;',
    breaks: true,
    lines: ['breaking symbol_removed Pet%.name'],
  },

  // Who reads is told from the baseline: only code written for the old SDK can break.
  pet('returned in the old SDK only', `get(): Pet%;`, 'client.get().name.length;', true, {
    source: (side) => `${PET(side)}export declare class Client% { get(): ${inNew(side, 'string', 'Pet%')}; }\n`,
    lines: ['breaking return_type_changed Client%.get', ...NAME],
  }),
  pet('taken in the old SDK, and returned by a method the new SDK adds', '', `client.create(${REX});`, false, {
    source: (side) =>
      `${PET(side)}export declare class Client% { create(pet: Pet%): void;${inNew(side, ' get(): Pet%;')} }\n`,
  }),
  pet('used by nothing in the old SDK, and returned by a method the new SDK adds', '', 'client.ping();', false, {
    source: (side) => `${PET(side)}export declare class Client% { ping(): void;${inNew(side, ' get(): Pet%;')} }\n`,
  }),
];

// ---------------------------------------------------------------------------
// The matrix against tsc --strict
// ---------------------------------------------------------------------------

const suffix = (index: number) => `_${index}`;
const numbered = (text: string, index: number) => text.replaceAll('%', suffix(index));
/** Whether a symbol is one of row `index`: one of its names ends in the row's number. */
const ofRow = (symbol: string, index: number) => symbol.split('.').some((segment) => segment.endsWith(suffix(index)));

/**
 * Whether code written for the old SDK can stop compiling, asked of the
 * types and not of one reader: every member of each class the row's callers
 * hold, as the new SDK declares it, has to be usable as the old one. A
 * method is compared as a function type, whose parameters TypeScript
 * compares strictly where it compares a method's either way; its parameters,
 * a constructor's included, have to take what the old ones took. Each type is
 * written out per class: two instantiations of one alias would be compared
 * by the alias's variance, that is, as the two classes are.
 */
const strictCheck = (rows: Row[], oldRoot: string, newRoot: string): string => {
  const strict = (type: string, keys = `keyof ${type}`) =>
    `{ [K in ${keys}]: (${type})[K] extends (...args: infer A) => infer R ? (...args: A) => R : (${type})[K] }`;
  const statics = (type: string) => strict(`typeof ${type}`, `Exclude<keyof typeof ${type}, 'prototype'>`);
  const built = (type: string) => `ConstructorParameters<typeof ${type}>`;
  return [
    `import * as before from ${JSON.stringify(join(oldRoot, 'src/index'))};`,
    `import * as after from ${JSON.stringify(join(newRoot, 'src/index'))};`,
    ...rows.map((row, index) =>
      ['Client%', ...(row.entries ?? [])]
        .map((entry) => numbered(entry, index))
        .map(
          (entry) =>
            `{ const members: ${strict(`before.${entry}`)} = null! as ${strict(`after.${entry}`)}; ` +
            `const ofTheClass: ${statics(`before.${entry}`)} = null! as ${statics(`after.${entry}`)}; ` +
            `const built: ${built(`after.${entry}`)} = null! as ${built(`before.${entry}`)}; }`,
        )
        .join(' '),
    ),
  ].join('\n');
};

async function buildMatrix(rows: Row[]) {
  const sdk = (side: Side) => rows.map((row, index) => numbered(row.source(side), index)).join('\n');
  const reader = ["import * as sdk from './src/index';", ''];
  const rowOfLine = new Map<number, number>();
  rows.forEach((row, index) => {
    const body = numbered(
      `export async function read%(client: sdk.Client%): Promise<void> {\n  ${row.reader}\n}`,
      index,
    ).split('\n');
    for (const line of body) rowOfLine.set(reader.push(line), index);
  });
  const files = (side: Side) => nodeSdk(sdk(side), { 'reader.ts': `${reader.join('\n')}\n` });
  const result = await compatDiff(nodeExtractor, files('old'), files('new'));

  const brokenReaders = new Set(compile(join(result.newRoot, 'reader.ts')).map((line) => rowOfLine.get(line)));
  const checkRoot = writeSdk({ 'check.ts': strictCheck(rows, result.oldRoot, result.newRoot) });
  // The check's first two lines are its imports; each row has the next one.
  const brokenTypes = new Set(compile(join(checkRoot, 'check.ts')).map((line) => line - 3));
  return {
    compilesBefore: compile(join(result.oldRoot, 'reader.ts')),
    rows: rows.map((row, index) => {
      const own = result.diff.changes.filter((change) => change.severity !== 'additive' && ofRow(change.symbol, index));
      return {
        row,
        lines: own.map((change) => `${change.severity} ${change.category} ${change.symbol}`),
        expected: row.lines.map((line) => numbered(line, index)),
        reportsBreak: own.some((change) => change.severity === 'breaking'),
        readerBreaks: brokenReaders.has(index),
        typesBreak: brokenTypes.has(index),
      };
    }),
  };
}

describe('#772 the matrix against tsc --strict: one member that becomes optional, by who reads its type', () => {
  let matrix: Awaited<ReturnType<typeof buildMatrix>>;
  beforeAll(async () => {
    matrix = await buildMatrix(ROWS);
  }, 180_000);

  it('builds the table from readers that compile against the old SDK', () => {
    expect(matrix.compilesBefore).toEqual([]);
    expect(new Set(ROWS.map((row) => row.name)).size).toBe(ROWS.length);
  });

  it('reports each row as pinned', () => {
    for (const { row, lines: actual, expected } of matrix.rows) expect(actual, row.name).toEqual(expected);
  });

  it('has each reader compile or break against the new SDK as its row says', () => {
    for (const { row, readerBreaks } of matrix.rows) expect(readerBreaks, row.name).toBe(row.breaks);
  });

  it('agrees with the types on whether some caller can break, but for the rows that say why not', () => {
    for (const { row, readerBreaks, typesBreak } of matrix.rows) {
      expect(typesBreak, row.name).toBe(row.typesBreak ?? readerBreaks);
    }
  });

  it('reports a break only where the reader no longer compiles', () => {
    expect(
      matrix.rows.filter((entry) => entry.reportsBreak && !entry.readerBreaks).map((entry) => entry.row.name),
    ).toEqual([]);
  });

  it('misses a reader that no longer compiles only where the snapshot does not show it, each row with its reason', () => {
    const missed = matrix.rows.filter((entry) => entry.readerBreaks && !entry.reportsBreak);
    expect(missed.map((entry) => [entry.row.name, entry.row.unseen])).toEqual([
      ["returned in a union with a library's class", NOT_SAID],
      ['returned in a union with a Record', NOT_SAID],
      ['returned in a union with an alias of string literals', NOT_SAID],
      ['returned in an intersection with a class', NO_OPTIONALITY],
      ['returned in an alias of an array, in a union with a type that may leave the member out', NOT_KNOWN],
      [
        'returned in a union with an intersection, two types for the member, one operand lets it be absent and one requires it',
        ANOTHER_TEXT,
      ],
      [
        "returned in a union with an intersection, two types for the member, neither the member's own type",
        ANOTHER_TEXT,
      ],
      ['returned under Pick of the member, in a union with a type that requires it', NOT_DISTRIBUTED],
      ['returned in an array, in a union with a type of the SDK', NOT_ALONE],
      ['returned by a static method', NO_STATICS],
      ['returned in a generic class', NO_TYPE_PARAMETERS],
      ['returned in a generic of a library', NOT_A_HOLDER],
      [
        'one level down, the holding member an array, amid an object type that gives the member an object type',
        NOT_CARRIED,
      ],
      ['one level down, the holder returned under Required', REQUIRED],
      ['handed back by a generic of a library a parameter takes', NOT_A_HOLDER],
      ['neither taken nor returned', NO_USE],
      ['taken, and held by a type the SDK neither takes nor returns', NO_USE],
    ]);
    expect(ROWS.filter((row) => row.unseen !== undefined).length).toBe(missed.length);
  });
});

// ---------------------------------------------------------------------------
// The retype rules, an allowlist, and the scope of `oagen verify`
// ---------------------------------------------------------------------------

describe('#772 beside the other rules', () => {
  it(
    'gives one line, not two, for a field that is retyped as it becomes optional (#765)',
    async () => {
      const sdk = (side: Side) =>
        nodeSdk(`export interface ErrorBody { message: string }
${inNew(side, 'export interface ErrorBodyWithCode { code?: string; message: string }\n')}export interface Pet { failure${inNew(side, '?: ErrorBodyWithCode', ': ErrorBody')}; detail${inNew(side, '?')}: ErrorBody }
export declare class PetsClient { get(): Pet; }
`);
      const { diff, lines: reported } = await compatDiff(nodeExtractor, sdk('old'), sdk('new'));
      expect(reported).toEqual(['breaking field_type_changed Pet.detail', 'breaking field_type_changed Pet.failure']);
      // The retyped one is the classifier's line, with its two texts and no hint.
      const failure = diff.changes.find((change) => change.symbol === 'Pet.failure')!;
      expect([failure.old, failure.new, failure.remediation]).toEqual([
        { type: 'ErrorBody' },
        { type: 'ErrorBodyWithCode' },
        undefined,
      ]);
    },
    PROGRAMS,
  );

  it(
    'keeps `field_requiredness_increased` as it is, and reports nothing for the reverse edit on a returned type',
    async () => {
      const sdk = (side: Side) =>
        nodeSdk(`export interface Pet { id: string; name${inNew(side, '', '?')}: string }
export interface CreatePetOptions { name${inNew(side, '', '?')}: string }
export declare class PetsClient { get(): Pet; create(options: CreatePetOptions): void; }
`);
      expect((await compatDiff(nodeExtractor, sdk('old'), sdk('new'))).lines).toEqual([
        'breaking field_requiredness_increased CreatePetOptions.name',
      ]);
    },
    PROGRAMS,
  );

  it(
    'reports a type that is both taken and returned once, in each direction of the edit',
    async () => {
      const sdk = (before: string, after: string) => (side: Side) =>
        nodeSdk(`export interface Pet { id: string; name${inNew(side, after, before)}: string }
export declare class PetsClient { update(pet: Pet): Pet; }
`);
      const toOptional = sdk('', '?');
      const toRequired = sdk('?', '');
      expect((await compatDiff(nodeExtractor, toOptional('old'), toOptional('new'))).lines).toEqual([
        'breaking field_type_changed Pet.name',
      ]);
      expect((await compatDiff(nodeExtractor, toRequired('old'), toRequired('new'))).lines).toEqual([
        'breaking field_requiredness_increased Pet.name',
      ]);
    },
    PROGRAMS,
  );

  it(
    'is covered by an approval of the category, as the other spellings are',
    async () => {
      const approval = {
        symbol: 'Pet.name',
        category: 'field_type_changed' as const,
        reason: 'Names are optional now.',
      };
      for (const pair of Object.keys(ISSUE_PAIRS)) {
        const { diff } = await issueDiff(pair);
        expect(unapprovedChanges(diff.changes, [approval], 'node'), pair).toEqual([]);
      }
    },
    PROGRAMS,
  );

  it(
    'reads who reads from the whole baseline where the compared one is a part of it',
    async () => {
      const sdk = (side: Side) =>
        nodeSdk(`export interface Pet { id: string; name${inNew(side, '?')}: string }
export declare class PetsClient { get(): Pet; }
`);
      const { baseline, candidate } = await compatDiff(nodeExtractor, sdk('old'), sdk('new'));
      // The scope `oagen verify` compares may leave the method out and keep the type.
      const scoped = { ...baseline, symbols: baseline.symbols.filter((sym) => sym.kind !== 'callable') };
      expect(lines(diffSnapshots(scoped, candidate))).toEqual([]);
      expect(lines(diffSnapshots(scoped, candidate, undefined, { unscopedBaseline: baseline }))).toEqual([
        'breaking field_type_changed Pet.name',
      ]);
      // A type the scope leaves out is outside the check, whoever returns it.
      const without = { ...baseline, symbols: baseline.symbols.filter((sym) => !sym.fqName.startsWith('Pet.')) };
      expect(lines(diffSnapshots(without, candidate, undefined, { unscopedBaseline: baseline }))).toEqual([]);
    },
    PROGRAMS,
  );
});

// ---------------------------------------------------------------------------
// What a snapshot records, and what it does not
// ---------------------------------------------------------------------------

const symbol = (kind: CompatSymbol['kind'], fqName: string, extra: Partial<CompatSymbol> = {}): CompatSymbol => ({
  id: `${kind}:${fqName}`,
  kind,
  fqName,
  displayName: fqName,
  visibility: 'public',
  stability: 'stable',
  sourceKind: 'generated_resource_constructor',
  ...extra,
});

/** A snapshot written by hand: `Pets.get` returns `returns`, and `Pet.name` is as `name` says. */
const petSnapshot = (
  language: LanguageId | undefined,
  name: Partial<CompatSymbol>,
  returns = 'Pet',
  typeText = 'string',
): CompatSnapshot => ({
  schemaVersion: '1',
  source: { extractedAt: '2026-01-01T00:00:00.000Z', ...(language ? { language } : {}) },
  policies: getDefaultPolicy(language ?? 'node'),
  symbols: [
    symbol('service_accessor', 'Pets'),
    symbol('callable', 'Pets.get', { ownerFqName: 'Pets', parameters: [], returns: { name: returns } }),
    symbol('alias', 'Pet', { extends: [], hasUnlistedMembers: false }),
    symbol('field', 'Pet.id', { ownerFqName: 'Pet', typeRef: { name: typeText }, optional: false }),
    symbol('field', 'Pet.name', { ownerFqName: 'Pet', typeRef: { name: typeText }, ...name }),
  ],
});

describe('#772 the languages: where a field that is left out reads as a value that is not there', () => {
  it('reports the change in TypeScript and Elixir, and in no other language', () => {
    const reported = ALL_LANGUAGE_IDS.filter(
      (language) =>
        lines(diffSnapshots(petSnapshot(language, { optional: false }), petSnapshot(language, { optional: true })))
          .length > 0,
    );
    expect([...reported].sort()).toEqual(['elixir', 'node']);
    expect(
      lines(diffSnapshots(petSnapshot('elixir', { optional: false }), petSnapshot('elixir', { optional: true }))),
    ).toEqual(['breaking field_type_changed Pet.name']);
  });

  it("goes by the candidate's language, whose field it is, and reads none from a snapshot that names none", () => {
    const flip = (before: LanguageId | undefined, after: LanguageId | undefined) =>
      lines(diffSnapshots(petSnapshot(before, { optional: false }), petSnapshot(after, { optional: true })));
    expect(flip('node', 'node')).toEqual(['breaking field_type_changed Pet.name']);
    expect(flip('python', 'node')).toEqual(['breaking field_type_changed Pet.name']);
    expect(flip('node', 'python')).toEqual([]);
    expect(flip('node', undefined)).toEqual([]);
    expect(flip(undefined, undefined)).toEqual([]);
    const sourceless = { ...petSnapshot('node', { optional: true }), source: undefined as never };
    expect(lines(diffSnapshots(petSnapshot('node', { optional: false }), sourceless))).toEqual([]);
  });

  it('Python: a default alone is not reported, and `| None` is by its text as before', async () => {
    const sdk = (name: string) => ({
      'src/petstore/__init__.py': 'from .models import *\nfrom .client import *\n',
      'src/petstore/models.py': `from pydantic import BaseModel\n\n\nclass Pet(BaseModel):\n    id: str\n    name: ${name}\n`,
      'src/petstore/client.py':
        'from .models import Pet\n\n\nclass PetsClient:\n    def get(self, pet_id: str) -> Pet:\n        raise NotImplementedError\n',
    });
    const optional = (result: { baseline: CompatSnapshot; candidate: CompatSnapshot }) =>
      [result.baseline, result.candidate].map(
        (snapshot) => snapshot.symbols.find((sym) => sym.fqName === 'Pet.name')?.optional,
      );
    const withDefault = await compatDiff(pythonExtractor, sdk('str'), sdk('str = "Rex"'));
    expect(optional(withDefault)).toEqual([false, true]);
    expect(withDefault.lines).toEqual([]);
    expect(withDefault.exitCode).toBe(0);
    const nullable = await compatDiff(pythonExtractor, sdk('str'), sdk('str | None = None'));
    expect(optional(nullable)).toEqual([false, true]);
    expect(nullable.lines).toEqual(['breaking field_type_changed Pet.name']);
    expect(nullable.diff.changes[0].message).toBe('Type changed for `Pet.name` from `str` to `str | None`');
  });

  it('PHP, Go and Kotlin: a default or an `omitempty` tag alone is not reported', async () => {
    const php = (name: string) => ({
      'lib/Pet.php': `<?php\n\ndeclare(strict_types=1);\n\nnamespace Petstore;\n\nfinal class Pet\n{\n    public function __construct(\n        public readonly string $id,\n        ${name},\n    ) {}\n}\n`,
      'lib/PetsClient.php': `<?php\n\ndeclare(strict_types=1);\n\nnamespace Petstore;\n\nfinal class PetsClient\n{\n    public function get(string $petId): Pet\n    {\n        throw new \\RuntimeException();\n    }\n}\n`,
    });
    const go = (tag: string) => ({
      'go.mod': 'module github.com/example/petstore\n\ngo 1.21\n',
      'pkg/pets/client.go': `package pets\n\nimport "context"\n\n// Client performs Pet requests.\ntype Client struct {\n\tAPIKey string\n}\n\n// Pet is a pet.\ntype Pet struct {\n\tID string \`json:"id"\`\n\tName string \`json:"${tag}"\`\n}\n\n// GetPet gets a Pet.\nfunc (c *Client) GetPet(ctx context.Context) (Pet, error) {\n\treturn Pet{}, nil\n}\n`,
    });
    const kotlin = (name: string) => ({
      'src/main/kotlin/com/petstore/PetsApi.kt': `package com.petstore\n\ndata class Pet(\n    val id: String,\n    ${name}\n)\n\nclass PetsApi(private val client: Any) {\n    fun getPet(): Pet {\n        throw NotImplementedError()\n    }\n}\n`,
    });
    const cases: [Extractor, Record<string, string>, Record<string, string>, string][] = [
      [phpExtractor, php('public readonly string $name'), php('public readonly string $name = "Rex"'), 'Pet.name'],
      [goExtractor, go('name'), go('name,omitempty'), 'Pet.name'],
      [kotlinExtractor, kotlin('val name: String'), kotlin('val name: String = "Rex"'), 'Pet.name'],
    ];
    for (const [extractor, before, after, name] of cases) {
      const result = await compatDiff(extractor, before, after);
      const optional = [result.baseline, result.candidate].map(
        (snapshot) => snapshot.symbols.find((sym) => sym.fqName === name)?.optional,
      );
      // The snapshot records the change, and a reader gets a value as before.
      expect(optional, result.baseline.source.language).toEqual([false, true]);
      expect(result.lines, result.baseline.source.language).toEqual([]);
      expect(result.exitCode, result.baseline.source.language).toBe(0);
    }
  });

  it('Elixir through its extractor: a key that may be nil is recorded, and no function is seen returning the struct', async () => {
    const sdk = (name: string) => ({
      'lib/petstore/pet.ex': `defmodule Petstore.Pet do\n  @moduledoc false\n\n  @type t :: %__MODULE__{\n    id: String.t(),\n    name: ${name}\n  }\n\n  defstruct [:id, :name]\nend\n`,
      'lib/petstore/pets.ex': `defmodule Petstore.Pets do\n  @moduledoc false\n\n  @spec get(String.t()) :: Petstore.Pet.t()\n  def get(pet_id) do\n    %Petstore.Pet{id: pet_id, name: "Rex"}\n  end\nend\n`,
    });
    const result = await compatDiff(elixirExtractor, sdk('String.t()'), sdk('String.t() | nil'));
    const name = (snapshot: CompatSnapshot) => snapshot.symbols.find((sym) => sym.fqName === 'Pet.name')!;
    expect([name(result.baseline).optional, name(result.candidate).optional]).toEqual([false, true]);
    expect([name(result.baseline).typeRef, name(result.candidate).typeRef]).toEqual([
      { name: 'String.t()' },
      { name: 'String.t()' },
    ]);
    // The extractor records every function as returning `any`, so nothing is
    // seen handing a `Pet` out: the change is not reported.
    expect(result.baseline.symbols.find((sym) => sym.fqName === 'Pets.get')?.returns).toEqual({ name: 'any' });
    expect(result.lines).toEqual([]);
    // With the return type in the snapshot, it is.
    const returning = (snapshot: CompatSnapshot): CompatSnapshot => ({
      ...snapshot,
      symbols: snapshot.symbols.map((sym) => (sym.fqName === 'Pets.get' ? { ...sym, returns: { name: 'Pet' } } : sym)),
    });
    expect(lines(diffSnapshots(returning(result.baseline), returning(result.candidate)))).toEqual([
      'breaking field_type_changed Pet.name',
    ]);
  });
});

describe('#772 a snapshot that does not say', () => {
  const required = petSnapshot('node', { optional: false });
  const optional = petSnapshot('node', { optional: true });

  it('reports nothing against a baseline that records no optionality, until it is extracted again', async () => {
    const before750 = petSnapshot('node', {});
    expect(lines(diffSnapshots(before750, optional))).toEqual([]);
    expect(lines(diffSnapshots(required, petSnapshot('node', {})))).toEqual([]);
    expect(lines(diffSnapshots(before750, petSnapshot('node', {})))).toEqual([]);
    expect(lines(diffSnapshots(required, optional))).toEqual(['breaking field_type_changed Pet.name']);
    // The same through the extractor, with the keys a snapshot written before #750 lacks taken out.
    const result = await issueDiff('interface');
    const older: CompatSnapshot = {
      ...result.baseline,
      symbols: result.baseline.symbols.map(({ optional: _optional, resolvedType: _resolved, ...rest }) => rest),
    };
    expect(lines(diffSnapshots(older, result.candidate))).toEqual([]);
  });

  it('reads an `optional` that is no boolean as none, on either side, and never throws', () => {
    const odd = [undefined, null, 'true', 'false', 0, 1, [], {}, [true]];
    for (const value of odd) {
      const malformed = petSnapshot('node', { optional: value as never });
      expect(lines(diffSnapshots(required, malformed)), JSON.stringify(value)).toEqual([]);
      expect(lines(diffSnapshots(malformed, optional)), JSON.stringify(value)).toEqual([]);
    }
  });

  it('reports only a `field`, and one whose owner the baseline records with a reader', () => {
    // A class's property carries no `optional`; one written by hand is not read for it.
    const asProperty = (snapshot: CompatSnapshot): CompatSnapshot => ({
      ...snapshot,
      symbols: snapshot.symbols.map((sym) => (sym.fqName === 'Pet.name' ? { ...sym, kind: 'property' } : sym)),
    });
    expect(lines(diffSnapshots(asProperty(required), asProperty(optional)))).toEqual([]);
    expect(lines(diffSnapshots(required, asProperty(optional)))).toEqual([]);
    // A field that names no owner, or one the snapshot holds no type for.
    const ownerless = (snapshot: CompatSnapshot, ownerFqName: string | undefined): CompatSnapshot => ({
      ...snapshot,
      symbols: snapshot.symbols.map((sym) => (sym.fqName === 'Pet.name' ? { ...sym, ownerFqName } : sym)),
    });
    expect(lines(diffSnapshots(ownerless(required, undefined), ownerless(optional, undefined)))).toEqual([]);
    expect(lines(diffSnapshots(ownerless(required, 'Elsewhere'), ownerless(optional, 'Elsewhere')))).toEqual([]);
  });

  it('reports a field with no type text without one, and never throws on what stands where a text belongs', () => {
    const odd = [undefined, null, 5, '', [], {}, { name: 5 }, { name: null }, { name: ['string'] }];
    for (const value of odd) {
      const before = petSnapshot('node', { optional: false, typeRef: value as never });
      const after = petSnapshot('node', { optional: true, typeRef: value as never });
      const diff = diffSnapshots(before, after);
      expect(lines(diff), JSON.stringify(value)).toEqual(['breaking field_type_changed Pet.name']);
      expect(typeof diff.changes[0].message, JSON.stringify(value)).toBe('string');
      // And where the return type or the owner's own keys are no text.
      const callable = (snapshot: CompatSnapshot): CompatSnapshot => ({
        ...snapshot,
        symbols: snapshot.symbols.map((sym) =>
          sym.kind === 'callable'
            ? { ...sym, returns: value as never }
            : sym.kind === 'alias'
              ? { ...sym, extends: value as never, aliasOf: value as never, typeParameters: value as never }
              : sym,
        ),
      });
      expect(() => diffSnapshots(callable(required), callable(optional)), JSON.stringify(value)).not.toThrow();
    }
    const missing = diffSnapshots(
      petSnapshot('node', { optional: false, typeRef: undefined }),
      petSnapshot('node', { optional: true, typeRef: undefined }),
    );
    expect(missing.changes.map(({ old, new: now, message }) => ({ old, new: now, message }))).toEqual([
      {
        old: { required: 'true' },
        new: { required: 'false', handedBy: 'Pets.get' },
        message:
          'Field `name` became optional on `Pet`, which callers read through `Pets.get`: its value may now be missing',
      },
    ]);
  });

  it('reads a snapshot written by hand as one written by the extractor: by what it returns, in what part', () => {
    const through = (returns: string) =>
      lines(
        diffSnapshots(
          petSnapshot('node', { optional: false }, returns),
          petSnapshot('node', { optional: true }, returns),
        ),
      );
    for (const returns of ['Pet', 'Promise<Pet>', 'Pet[]', 'Pet | null', 'Record<string, Pet>', 'Pick<Pet, "name">']) {
      expect(through(returns), returns).toEqual(['breaking field_type_changed Pet.name']);
    }
    for (const returns of ['Partial<Pet>', 'Omit<Pet, "name">', 'Required<Pet>', 'void', 'Sink<Pet>', 'Pet & Named']) {
      expect(through(returns), returns).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Every place a type text can stand, every way it can be written
// ---------------------------------------------------------------------------

/** Generics the SDK declares itself, one of each way a declaration can use its parameter. */
const GENERICS = `export interface Page%<T> { data: T[]; next: () => Promise<Page%<T>> }
export interface Sink%<T> { accept: (value: T) => void }
export interface Cell%<T> { value: T; set: (value: T) => void }
export interface Emitter%<T> { on: (listener: (event: T) => void) => void }
export interface Draft%<T> { value: Partial<T> }
export type Handler%<T> = (event: T) => void;
export type Maker%<T> = () => T;
export type Maybe%<T> = T | null;
export declare class Paged%<T> { data: T[]; }
export interface Named% { name: string }
export interface Tagged% { tag: string }
export interface Draft% { id?: string; name?: string }
export interface Noted% { note?: string }
`;

/** Ways a type text is written around `Pet%`. */
const WRITTEN: [name: string, write: (type: string) => string][] = [
  ['T', (type) => type],
  ['T | null', (type) => `${type} | null`],
  ['T | Partial<T>', (type) => `${type} | Partial<${type}>`],
  ['T & { name: string }', (type) => `${type} & { name: string }`],
  ['T & { name?: string }', (type) => `${type} & { name?: string }`],
  ['T & { tag: string }', (type) => `${type} & { tag: string }`],
  ['T & Named', (type) => `${type} & Named%`],
  ['T & Tagged', (type) => `${type} & Tagged%`],
  ['T | Draft', (type) => `${type} | Draft%`],
  ['T | T[]', (type) => `${type} | ${type}[]`],
  ['T[] | Draft[]', (type) => `${type}[] | Draft%[]`],
  ['(T & Partial<T>) | null', (type) => `(${type} & Partial<${type}>) | null`],
  ['T | (Named & Tagged)', (type) => `${type} | (Named% & Tagged%)`],
  ['T | (Draft & Noted)', (type) => `${type} | (Draft% & Noted%)`],
  ['T | ({ name?: string } & { id?: string })', (type) => `${type} | ({ name?: string } & { id?: string })`],
  ['Omit<T | null, "id">', (type) => `Omit<${type} | null, "id">`],
  ['T | { id?: string; name?: string }', (type) => `${type} | { id?: string; name?: string }`],
  ['T | { id: string; name: string }', (type) => `${type} | { id: string; name: string }`],
  ['T | { id: string; name: string | undefined }', (type) => `${type} | { id: string; name: string | undefined }`],
  ['T | Date', (type) => `${type} | Date`],
  ['T | Record<string, string>', (type) => `${type} | Record<string, string>`],
  ['T[]', (type) => `${type}[]`],
  ['[T, string]', (type) => `[${type}, string]`],
  ['{ value: T }', (type) => `{ value: ${type} }`],
  ['{ [key: string]: T }', (type) => `{ [key: string]: ${type} }`],
  ['Promise<T>', (type) => `Promise<${type}>`],
  ['Array<T>', (type) => `Array<${type}>`],
  ['Set<T>', (type) => `Set<${type}>`],
  ['Map<string, T>', (type) => `Map<string, ${type}>`],
  ['Record<string, T>', (type) => `Record<string, ${type}>`],
  ['Readonly<T>', (type) => `Readonly<${type}>`],
  ['Partial<T>', (type) => `Partial<${type}>`],
  ['Required<T>', (type) => `Required<${type}>`],
  ['Pick<T, "name">', (type) => `Pick<${type}, "name">`],
  ['Pick<T, "id">', (type) => `Pick<${type}, "id">`],
  ['Omit<T, "id">', (type) => `Omit<${type}, "id">`],
  ['Omit<T, "name">', (type) => `Omit<${type}, "name">`],
  ['() => T', (type) => `() => ${type}`],
  ['(value: T) => void', (type) => `(value: ${type}) => void`],
  ['(listener: (value: T) => void) => void', (type) => `(listener: (value: ${type}) => void) => void`],
  ['{ get: () => T }', (type) => `{ get: () => ${type} }`],
  ['{ set: (value: T) => void }', (type) => `{ set: (value: ${type}) => void }`],
  ['Page<T>', (type) => `Page%<${type}>`],
  ['Sink<T>', (type) => `Sink%<${type}>`],
  ['Cell<T>', (type) => `Cell%<${type}>`],
  ['Emitter<T>', (type) => `Emitter%<${type}>`],
  ['Draft<T>', (type) => `Draft%<${type}>`],
  ['Handler<T>', (type) => `Handler%<${type}>`],
  ['Maker<T>', (type) => `Maker%<${type}>`],
  ['Maybe<T>', (type) => `Maybe%<${type}>`],
  ['Paged<T>, a class', (type) => `Paged%<${type}>`],
  ['AsyncGenerator<T>', (type) => `AsyncGenerator<${type}>`],
  ['WritableStream<T>', (type) => `WritableStream<${type}>`],
];

/** Places a type text stands in an SDK: what the client declares, and what else the SDK does. */
const PLACES: [name: string, client: (text: string) => string, also?: (text: string) => string][] = [
  ['returned', (text) => `get(): ${text};`],
  ['property', (text) => `held: ${text};`],
  ['parameter', (text) => `put(value: ${text}): void;`],
  ["callback's parameter", (text) => `on(handler: (value: ${text}) => void): void;`],
  ["callback's result", (text) => `each(build: () => ${text}): void;`],
  ['member, returned', () => 'get(): Holder%;', (text) => `export interface Holder% { held: ${text} }\n`],
  ['member, taken', () => 'put(value: Holder%): void;', (text) => `export interface Holder% { held: ${text} }\n`],
  [
    'member, handed to a callback',
    () => 'on(handler: (value: Holder%) => void): void;',
    (text) => `export interface Holder% { held: ${text} }\n`,
  ],
];

/** One generated row: `Pet%.name` becomes optional, and `Pet%` stands in `text` at one place. */
const generated = (place: (typeof PLACES)[number], text: string): Row => ({
  name: `${place[0]}: ${text}`,
  source: (side) =>
    `${PET(side)}${GENERICS}${place[2]?.(text) ?? ''}export declare class Client% { ${place[1](text)} }\n`,
  reader: '',
  breaks: false,
  lines: [],
});

/**
 * What the report says of a generated row beside what the types say:
 * `R` reported, and code written for the old SDK can break; `.` neither;
 * `m` such code can break and nothing is reported; `!` reported, and no such
 * code breaks.
 */
const verdict = (entry: { reportsBreak: boolean; typesBreak: boolean }): string =>
  entry.reportsBreak ? (entry.typesBreak ? 'R' : '!') : entry.typesBreak ? 'm' : '.';

describe('#772 every place a type text stands, every way it is written: no line without a caller that can break', () => {
  /** The ways composed with each other: the outer one around the inner one around `Pet%`. */
  const COMPOSED = [
    'T | null',
    'T[]',
    'Promise<T>',
    'Record<string, T>',
    'Readonly<T>',
    'Partial<T>',
    'Omit<T, "name">',
    '() => T',
    '(value: T) => void',
    'Page<T>',
    'Sink<T>',
    'Handler<T>',
    'Maybe<T>',
  ].map((name) => WRITTEN.find((way) => way[0] === name)!);

  let single: Awaited<ReturnType<typeof buildMatrix>>;
  let composed: Awaited<ReturnType<typeof buildMatrix>>;
  beforeAll(async () => {
    single = await buildMatrix(WRITTEN.flatMap((way) => PLACES.map((place) => generated(place, way[1]('Pet%')))));
    composed = await buildMatrix(
      COMPOSED.flatMap((outer) =>
        COMPOSED.flatMap((inner) =>
          [PLACES[0], PLACES[2]].map((place) => generated(place, outer[1](inner[1]('Pet%')))),
        ),
      ),
    );
  }, 300_000);

  it('never reports a line where no code written for the old SDK can break', () => {
    for (const table of [single, composed]) {
      expect(table.rows.filter((entry) => verdict(entry) === '!').map((entry) => entry.row.name)).toEqual([]);
      // Nothing but the one member changes in a row.
      for (const { lines: actual, row } of table.rows) {
        expect(
          actual.every((line) => line.startsWith('breaking field_type_changed Pet_')),
          row.name,
        ).toBe(true);
      }
    }
  });

  it('reports each way of writing the type at each place as pinned', () => {
    const table = WRITTEN.map(
      (way, i) =>
        `${single.rows
          .slice(i * PLACES.length, (i + 1) * PLACES.length)
          .map(verdict)
          .join(' ')}  ${way[0]}`,
    );
    // Columns: returned, property, parameter, callback's parameter, callback's
    // result, member of a returned type, of a taken type, of what a callback is handed.
    expect(table).toMatchInlineSnapshot(`
      [
        "R R . R . R . R  T",
        "R R . R . R . R  T | null",
        ". . . . . . . .  T | Partial<T>",
        ". . . . . . . .  T & { name: string }",
        "R R . R . R . R  T & { name?: string }",
        "R R . R . R . R  T & { tag: string }",
        ". . . . . . . .  T & Named",
        "R R . R . R . R  T & Tagged",
        ". . . . . . . .  T | Draft",
        "R R . R . R . R  T | T[]",
        ". . . . . . . .  T[] | Draft[]",
        "R R . R . R . R  (T & Partial<T>) | null",
        "R R . R . R . R  T | (Named & Tagged)",
        ". . . . . . . .  T | (Draft & Noted)",
        ". . . . . . . .  T | ({ name?: string } & { id?: string })",
        ". . . . . . . .  Omit<T | null, "id">",
        ". . . . . . . .  T | { id?: string; name?: string }",
        "R R . R . R . R  T | { id: string; name: string }",
        "m m . m . m . m  T | { id: string; name: string | undefined }",
        "m m . m . m . m  T | Date",
        "m m . m . m . m  T | Record<string, string>",
        "R R . R . R . R  T[]",
        "R R . R . R . R  [T, string]",
        "R R . R . R . R  { value: T }",
        "R R . R . R . R  { [key: string]: T }",
        "R R . R . R . R  Promise<T>",
        "R R . R . R . R  Array<T>",
        "R R . R . R . R  Set<T>",
        "R R . R . R . R  Map<string, T>",
        "R R . R . R . R  Record<string, T>",
        "R R . R . R . R  Readonly<T>",
        ". . . . . . . .  Partial<T>",
        ". . . . . . . .  Required<T>",
        "R R . R . R . R  Pick<T, "name">",
        ". . . . . . . .  Pick<T, "id">",
        "R R . R . R . R  Omit<T, "id">",
        ". . . . . . . .  Omit<T, "name">",
        "R R . R . R . R  () => T",
        ". . R . R . R .  (value: T) => void",
        "R R . R . R . R  (listener: (value: T) => void) => void",
        "R R . R . R . R  { get: () => T }",
        ". . R . R . R .  { set: (value: T) => void }",
        "R R . R . R . R  Page<T>",
        ". . R . R . R .  Sink<T>",
        "R R R R R R R R  Cell<T>",
        "R R . R . R . R  Emitter<T>",
        ". . . . . . . .  Draft<T>",
        ". . R . R . R .  Handler<T>",
        "R R . R . R . R  Maker<T>",
        "R R . R . R . R  Maybe<T>",
        "m m . m . m . m  Paged<T>, a class",
        "m m . m . m . m  AsyncGenerator<T>",
        ". . . . . . . .  WritableStream<T>",
      ]
    `);
  });

  it('reports one way of writing the type around another as pinned, returned and taken', () => {
    const grid = (place: number) =>
      COMPOSED.map(
        (outer, i) =>
          `${COMPOSED.map((_, j) => verdict(composed.rows[(i * COMPOSED.length + j) * 2 + place])).join(' ')}  ${outer[0]}`,
      );
    // Rows: the outer way. Columns: the inner way, in the same order.
    expect({ returned: grid(0), taken: grid(1) }).toMatchInlineSnapshot(`
      {
        "returned": [
          "R R R R R . . R . R . . R  T | null",
          "R R R R R . . R . R . . R  T[]",
          "R R R R R . . R . R . . R  Promise<T>",
          "R R R R R . . R . R . . R  Record<string, T>",
          "R R m m R . . . . R . . R  Readonly<T>",
          ". R m m . . . . . R . . .  Partial<T>",
          ". m m m . . . . . R . . .  Omit<T, "name">",
          "R R R R R . . R . R . . R  () => T",
          ". . . . . . . . R . R R .  (value: T) => void",
          "R R R R R . . R . R . . R  Page<T>",
          ". . . . . . . . R . R R .  Sink<T>",
          ". . . . . . . . R . R R .  Handler<T>",
          "R R R R R . . R . R . . R  Maybe<T>",
        ],
        "taken": [
          ". . . . . . . . R . R R .  T | null",
          ". . . . . . . . R . R R .  T[]",
          ". . . . . . . . R . R R .  Promise<T>",
          ". . . . . . . . R . R R .  Record<string, T>",
          ". . . . . . . . . . R . .  Readonly<T>",
          ". . . . . . . . . . R . .  Partial<T>",
          ". . . . . . . . . . R . .  Omit<T, "name">",
          ". . . . . . . . R . R R .  () => T",
          "R R R R R . . R . R . . R  (value: T) => void",
          ". . . . . . . . R . R R .  Page<T>",
          "R R R R R . . R . R . . R  Sink<T>",
          "R R R R R . . R . R . . R  Handler<T>",
          ". . . . . . . . R . R R .  Maybe<T>",
        ],
      }
    `);
  });
});
