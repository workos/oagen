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
import { takesSuppliedValues } from '../../src/compat/parameter-types.js';
import type { CompatPolicyHints } from '../../src/compat/policy.js';
import { ALL_LANGUAGE_IDS, getDefaultPolicy } from '../../src/compat/policy.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import { declaredTypes, listedMembers, recordedMembers } from '../../src/compat/type-graph.js';
import type { Extractor } from '../../src/compat/types.js';
import { dotnetExtractor } from '../../src/compat/extractors/dotnet.js';
import { goExtractor } from '../../src/compat/extractors/go.js';
import { iosExtractor } from '../../src/compat/extractors/ios.js';
import { kotlinExtractor } from '../../src/compat/extractors/kotlin.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { phpExtractor } from '../../src/compat/extractors/php.js';
import { createPythonExtractor, pythonExtractor } from '../../src/compat/extractors/python.js';
import { rustExtractor } from '../../src/compat/extractors/rust.js';

/**
 * #771: `compat-diff` downgrades a `field_type_changed` to soft-risk when the
 * new type is new and has every field of the old one (a schema fork), or took
 * the old type's place (a rename). That answers for code that reads the
 * field. A field of a type a callable takes is written too, and nothing asked
 * what the new type requires of a writer: `CreatePetOptions.owner: Owner` →
 * a new `OwnerWithCode { code: string; name: string }` was soft-risk, exit 0,
 * while `pets.create({ owner: { name: 'Rex' } })` no longer compiles.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractors
// ---------------------------------------------------------------------------

type Files = Record<string, string>;
const roots: string[] = [];

function writeSdk(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-771-'));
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

/** Which rule wrote a change's hint. */
function hintOf(remediation: string | undefined): string {
  if (remediation === undefined) return '';
  const rules: [string, string][] = [
    ['looks like', 'fork hint'],
    ['narrows to a declared subtype', 'declared-subtype hint'],
    ['matches recorded rename', 'rename hint'],
  ];
  return `, ${rules.find(([needle]) => remediation.includes(needle))?.[1] ?? 'another hint'}`;
}

/** The `field_type_changed` line of a member: its severity and the rule that wrote its hint. */
function lineOf(diff: CompatDiffResult, symbol: string): string {
  const changes = diff.changes.filter((change) => change.symbol === symbol && change.category === 'field_type_changed');
  if (changes.length !== 1) return `${changes.length} field_type_changed`;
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
  include: ['src', 'caller.ts'],
});

// ---------------------------------------------------------------------------
// The issue's SDKs
// ---------------------------------------------------------------------------

/** The issue's SDK: `types` are the declarations the new side adds, `owner` the type of the field. */
const issueSdk = (types: string, owner: string) => `export interface Owner { name: string }
${types}export interface CreatePetOptions { owner: ${owner} }

export declare class Pets {
  create(options: CreatePetOptions): Promise<void>;
}
`;

/** The issue's caller, written against the old SDK. */
const ISSUE_CALLER = `import { Pets } from './src/index';

declare const pets: Pets;

export const done = pets.create({ owner: { name: 'Rex' } });
`;

const issueDiff = (newTypes: string, oldTypes = '') =>
  compatDiff(
    nodeExtractor,
    { 'tsconfig.json': TSCONFIG, 'src/index.ts': issueSdk(oldTypes, 'Owner'), 'caller.ts': ISSUE_CALLER },
    { 'tsconfig.json': TSCONFIG, 'src/index.ts': issueSdk(newTypes, 'OwnerWithCode'), 'caller.ts': ISSUE_CALLER },
  );

/** The issue's Python model, taken by a method. */
const issuePython = (owner: string, annotation: (owner: string) => string): Files => ({
  'src/petstore/__init__.py': 'from .models import *\nfrom .client import *\n',
  'src/petstore/models.py': `from pydantic import BaseModel


class Owner(BaseModel):
    name: str

${owner === 'OwnerWithCode' ? '\nclass OwnerWithCode(BaseModel):\n    code: str\n    name: str\n\n' : ''}
class CreatePetRequest(BaseModel):
    owner: ${annotation(owner)}
`,
  'src/petstore/client.py': `from .models import CreatePetRequest


class Pets:
    def create(self, request: CreatePetRequest) -> None:
        raise NotImplementedError
`,
});

describe("#771 the issue's SDKs: a field callers supply, retyped to a new type with one more required field", () => {
  it('reports the retype as breaking, without the fork hint, and compat-diff exits 1', async () => {
    const result = await issueDiff('export interface OwnerWithCode { code: string; name: string }\n');
    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 0 soft-risk, 3 additive

        Breaking:
          [field_type_changed] CreatePetOptions.owner — Type changed for \`CreatePetOptions.owner\` from \`Owner\` to \`OwnerWithCode\`

        Additive: 3 new symbol(s)"
    `);
    expect(result.exitCode).toBe(1);
    // What the report now says: the caller written against `old` does not compile against `new`.
    expect(compile(result.oldRoot, 'caller.ts')).toEqual([]);
    expect(compile(result.newRoot, 'caller.ts')).toEqual([{ line: 5, code: 'TS2741' }]);
  });

  it('keeps the downgrade for a new type whose added field is optional', async () => {
    const result = await issueDiff('export interface OwnerWithCode { code?: string; name: string }\n');
    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        0 breaking, 1 soft-risk, 3 additive

        Soft-risk:
          [field_type_changed] CreatePetOptions.owner — Type changed for \`CreatePetOptions.owner\` from \`Owner\` to \`OwnerWithCode\`
            hint: Schema \`OwnerWithCode\` looks like \`Owner\` with additional fields. Consider adding the new fields to \`Owner\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.

        Additive: 3 new symbol(s)"
    `);
    expect(result.exitCode).toBe(0);
    expect(compile(result.newRoot, 'caller.ts')).toEqual([]);
  });

  it('is breaking for a type that declares it extends the old one, whether it is new or was there before', async () => {
    const subtype = 'export interface OwnerWithCode extends Owner { code: string }\n';
    // New in the candidate: the snapshot lists the inherited `name` under
    // `OwnerWithCode`, so the fork rule credited the retype before the
    // declared-subtype rule, which skips a field callers supply, was asked.
    const added = await issueDiff(subtype);
    expect(lineOf(added.diff, 'CreatePetOptions.owner')).toBe('breaking');
    expect(added.exitCode).toBe(1);
    expect(compile(added.newRoot, 'caller.ts')).toEqual([{ line: 5, code: 'TS2741' }]);
    // Declared on both sides: the declared-subtype rule alone, as before.
    const declared = await issueDiff(subtype, subtype);
    expect(lineOf(declared.diff, 'CreatePetOptions.owner')).toBe('breaking');
    expect(declared.exitCode).toBe(1);
  });

  it('credits a declared subtype that asks callers for no more, whether it is new or was there before (the review)', async () => {
    const subtype = 'export interface OwnerWithCode extends Owner { code?: string }\n';
    // The review's caller: a value written in place, and one held in a variable of the old type.
    const caller = `import type { Owner } from './src/index';
import { Pets } from './src/index';

declare const pets: Pets;
declare const owner: Owner;

void pets.create({ owner: { name: 'Rex' } });
void pets.create({ owner });
`;
    const pair = (oldTypes: string) =>
      compatDiff(
        nodeExtractor,
        { 'tsconfig.json': TSCONFIG, 'src/index.ts': issueSdk(oldTypes, 'Owner'), 'caller.ts': caller },
        { 'tsconfig.json': TSCONFIG, 'src/index.ts': issueSdk(subtype, 'OwnerWithCode'), 'caller.ts': caller },
      );
    // Declared on both sides: the declared-subtype rule, which used to credit
    // no field callers supply and is now asked what the fork rule is asked.
    const declared = await pair(subtype);
    expect(declared.report).toMatchInlineSnapshot(`
      "Compat report:
        0 breaking, 1 soft-risk, 0 additive

        Soft-risk:
          [field_type_changed] CreatePetOptions.owner — Type changed for \`CreatePetOptions.owner\` from \`Owner\` to \`OwnerWithCode\`
            hint: Field type swap from \`Owner\` to \`OwnerWithCode\` narrows to a declared subtype — \`OwnerWithCode\` extends \`Owner\`, so every value of the new type is still a value of the old one. Code that reads the value continues to work; only code that produces one (a test double, an override) has to supply \`OwnerWithCode\`."
    `);
    expect(declared.exitCode).toBe(0);
    expect(compile(declared.newRoot, 'caller.ts')).toEqual([]);
    // New in the candidate: the fork rule, as before.
    const added = await pair('');
    expect(lineOf(added.diff, 'CreatePetOptions.owner')).toBe(FORK);
    expect(added.exitCode).toBe(0);
    expect(compile(added.newRoot, 'caller.ts')).toEqual([]);
  });

  it('keeps the downgrade on a field callers only read', async () => {
    const sdk = (types: string, owner: string) => `export interface Owner { name: string }
${types}export interface Pet { owner: ${owner} }

export declare class Pets {
  get(petId: string): Promise<Pet>;
}
`;
    const reader = `import { Pets } from './src/index';

declare const pets: Pets;

export const name = async (): Promise<string> => (await pets.get('1')).owner.name;
`;
    const result = await compatDiff(
      nodeExtractor,
      { 'tsconfig.json': TSCONFIG, 'src/index.ts': sdk('', 'Owner'), 'caller.ts': reader },
      {
        'tsconfig.json': TSCONFIG,
        'src/index.ts': sdk('export interface OwnerWithCode { code: string; name: string }\n', 'OwnerWithCode'),
        'caller.ts': reader,
      },
    );
    expect(lineOf(result.diff, 'Pet.owner')).toBe('soft-risk, fork hint');
    expect(result.exitCode).toBe(0);
    expect(compile(result.newRoot, 'caller.ts')).toEqual([]);
  });

  it.each<[string, (owner: string) => string]>([
    ['`owner: Owner | None = None` → `owner: OwnerWithCode | None = None`', (owner) => `${owner} | None = None`],
    ['the plain spelling: `owner: Owner` → `owner: OwnerWithCode`', (owner) => owner],
  ])('reports the Python model taken by a method as breaking: %s', async (_title, annotation) => {
    const result = await compatDiff(
      pythonExtractor,
      issuePython('Owner', annotation),
      issuePython('OwnerWithCode', annotation),
    );
    expect(lineOf(result.diff, 'CreatePetRequest.owner')).toBe('breaking');
    expect(result.exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// TypeScript, against `tsc --strict`
// ---------------------------------------------------------------------------

/**
 * Why a row's line and its caller disagree. Without one, a row is breaking
 * exactly when the caller written for the old SDK no longer compiles.
 */
type Why =
  /** The snapshot does not say whether the new type takes the old values, so it is not taken to. */
  | 'cannot tell'
  /** The caller is handed the value (a callback's parameter, a method of a class it subclasses), and still its type counts as one callers build (#750). */
  | 'callback'
  /** The retype also changes when the value may be absent (#765). */
  | 'absence'
  /** An enum's rename: its removal is the breaking line, the values are the same. */
  | 'enum'
  /**
   * A caller that overrides a method of one of the SDK's classes reads what
   * the method is handed, and #765 does not count that reader: the snapshot
   * records a class's method the same whether callers call it or implement
   * it (#766, "Left as is"). Not a rule of #771: the value fits.
   */
  | 'override';

/** The reasons for which a row is soft-risk though its caller no longer compiles, each with the caller's diagnostic. */
const LAXER: Partial<Record<Why, string>> = { enum: 'TS2551', override: 'TS18048' };

interface Row {
  id: string;
  /** Declarations of each side; `$` is the row's number, so no two rows share a type or a field. */
  old: string;
  new: string;
  /** Members of the client class, the same on both sides. */
  methods: string;
  /** One statement a caller wrote for the old SDK. */
  call: string;
  /** The member whose retype is the row's line. */
  symbol: string;
  /** Whether callers supply the member's value or only read it. */
  kind: 'supplied' | 'read';
  /** The row's line on this branch. */
  line: string;
  why?: Why;
}

const OWNER = 'export interface Owner$ { name$: string }';
const opts = (owner: string) => `export interface Opts$ { owner: ${owner} }`;
const CREATE = 'create$(options: Opts$): void;';
const CALL = "client.create$({ owner: { name$: 'Rex' } });";
const FORK = 'soft-risk, fork hint';
const RENAME = 'soft-risk, rename hint';
const SUBTYPE = 'soft-risk, declared-subtype hint';

/** A fork: `Owner$` stays, and `Opts$.owner` moves to `OwnerB$`, which the new side adds. */
const fork = (id: string, line: string, newOwner: string, over: Partial<Row> = {}): Row => ({
  id,
  old: `${OWNER}\n${opts('Owner$')}`,
  new: `${OWNER}\n${newOwner}\n${opts('OwnerB$')}`,
  methods: CREATE,
  call: CALL,
  symbol: 'Opts$.owner',
  kind: 'supplied',
  line,
  ...over,
});

const REQUIRED = 'export interface OwnerB$ { code: string; name$: string }';
const OPTIONAL = 'export interface OwnerB$ { code?: string; name$: string }';
const SAME = 'export interface OwnerB$ { name$: string }';

/**
 * A row twice: the new type adds a required `code`, or an optional one. Where
 * callers supply the field the first is breaking and the second keeps the
 * downgrade; where they only read it, both keep it.
 */
const both = (id: string, build: (newOwner: string) => Partial<Row>, why?: Why): Row[] =>
  ([REQUIRED, OPTIONAL] as const).map((newOwner, i) => {
    const over = build(newOwner);
    const required = i === 0;
    const supplied = (over.kind ?? 'supplied') === 'supplied';
    return fork(`${id}/${required ? 'required' : 'optional'}`, required && supplied ? 'breaking' : FORK, newOwner, {
      ...over,
      ...(required && why ? { why } : {}),
    });
  });

/** A class the caller subclasses to be called back, and what a caller wrote to be. */
const LISTENER = 'export declare abstract class Listener$ {\n  abstract onOpts(event: Opts$): void;\n}';
const LISTEN =
  'class Mine$ extends sdk.Listener$ { onOpts(event: sdk.Opts$): void { void event.owner.name$.length; } } client.subscribe$(new Mine$());';
/** An interface with a call signature, and a handler a caller wrote for it. */
const HANDLER = 'export interface Handler$ { (event: Opts$): void }';
const HANDLE = 'client.on$((event) => void event.owner.name$.length);';

const WITH_NOTE = (newOwner: string, owner: string) =>
  `${OWNER}\n${newOwner}${newOwner ? '\n' : ''}export interface Opts$ { owner: ${owner}; note: string }`;

const ROWS: Row[] = [
  // --- The new type ---------------------------------------------------------
  fork('type/required', 'breaking', REQUIRED),
  fork('type/optional', FORK, OPTIONAL),
  fork('type/same', FORK, SAME),
  fork('type/optional-to-required', 'breaking', '', {
    old: `export interface Owner$ { name$: string; nick?: string }\n${opts('Owner$')}`,
    new: `export interface Owner$ { name$: string; nick?: string }\nexport interface OwnerB$ { name$: string; nick: string }\n${opts('OwnerB$')}`,
  }),
  fork('type/required-to-optional', FORK, '', {
    old: `export interface Owner$ { name$: string; nick: string }\n${opts('Owner$')}`,
    new: `export interface Owner$ { name$: string; nick: string }\nexport interface OwnerB$ { name$: string; nick?: string }\n${opts('OwnerB$')}`,
    call: "client.create$({ owner: { name$: 'Rex', nick: 'R' } });",
  }),
  // No fork: the new type lacks a field of the old one. Breaking before as well.
  fork('type/field-fewer', 'breaking', '', {
    old: `export interface Owner$ { name$: string; nick: string }\n${opts('Owner$')}`,
    new: `export interface Owner$ { name$: string; nick: string }\nexport interface OwnerB$ { name$: string }\n${opts('OwnerB$')}`,
    call: "client.create$({ owner: { name$: 'Rex', nick: 'R' } });",
  }),
  fork('type/extends-new/required', 'breaking', 'export interface OwnerB$ extends Owner$ { code: string }'),
  fork('type/extends-new/optional', FORK, 'export interface OwnerB$ extends Owner$ { code?: string }'),
  ...(['code: string', 'code?: string'] as const).map((code, i): Row => {
    const subtype = `export interface OwnerB$ extends Owner$ { ${code} }`;
    return {
      id: `type/extends-both/${i === 0 ? 'required' : 'optional'}`,
      old: `${OWNER}\n${subtype}\n${opts('Owner$')}`,
      new: `${OWNER}\n${subtype}\n${opts('OwnerB$')}`,
      methods: CREATE,
      call: CALL,
      symbol: 'Opts$.owner',
      kind: 'supplied',
      // The declared-subtype rule, asked what the fork rule is asked.
      line: i === 0 ? 'breaking' : SUBTYPE,
    };
  }),
  fork('type/alias/required', 'breaking', 'export type OwnerB$ = { code: string; name$: string }'),
  fork('type/alias/optional', FORK, 'export type OwnerB$ = { code?: string; name$: string }'),
  fork('type/intersection/required', 'breaking', 'export type OwnerB$ = Owner$ & { code: string }'),
  fork('type/intersection/optional', FORK, 'export type OwnerB$ = Owner$ & { code?: string }'),
  // A class's properties carry no optionality, and its private members are not in the snapshot.
  fork('type/class/required', 'breaking', 'export declare class OwnerB$ { code: string; name$: string }'),
  fork('type/class/optional', 'breaking', 'export declare class OwnerB$ { code?: string; name$: string }', {
    why: 'cannot tell',
  }),
  fork('type/class/same', 'breaking', 'export declare class OwnerB$ { name$: string }', { why: 'cannot tell' }),
  fork('type/old-class', 'breaking', SAME, {
    old: `export declare class Owner$ { name$: string }\n${opts('Owner$')}`,
    new: `export declare class Owner$ { name$: string }\n${SAME}\n${opts('OwnerB$')}`,
    why: 'cannot tell',
  }),
  fork('type/required-undefined', 'breaking', 'export interface OwnerB$ { code: string | undefined; name$: string }'),
  fork('type/field-retyped', 'breaking', 'export interface OwnerB$ { name$: number }'),
  fork('type/field-widened', FORK, 'export interface OwnerB$ { name$: string | number }'),
  // The fields are not all a value of the new type may carry.
  fork('type/index-signature', 'breaking', 'export interface OwnerB$ { name$: string; [key: string]: string }', {
    why: 'cannot tell',
  }),
  fork('type/optional-method', FORK, 'export interface OwnerB$ { name$: string; retry?(): void }'),
  ...(['zip: string', 'zip?: string'] as const).map((zip, i): Row => ({
    id: `type/nested-fork/${i === 0 ? 'required' : 'optional'}`,
    old: `export interface Home$ { city$: string }\nexport interface Owner$ { name$: string; home: Home$ }\n${opts('Owner$')}`,
    new: `export interface Home$ { city$: string }\nexport interface HomeB$ { city$: string; ${zip} }\nexport interface Owner$ { name$: string; home: Home$ }\nexport interface OwnerB$ { name$: string; home: HomeB$ }\n${opts('OwnerB$')}`,
    methods: CREATE,
    call: "client.create$({ owner: { name$: 'Rex', home: { city$: 'Ghent' } } });",
    symbol: 'Opts$.owner',
    kind: 'supplied',
    line: i === 0 ? 'breaking' : FORK,
  })),

  // --- Where the field sits --------------------------------------------------
  ...both('site/constructor', (newOwner) => ({
    old: `${OWNER}\n${opts('Owner$')}\nexport declare class Store$ { constructor(options: Opts$); }`,
    new: `${OWNER}\n${newOwner}\n${opts('OwnerB$')}\nexport declare class Store$ { constructor(options: Opts$); }`,
    methods: '',
    call: "new sdk.Store$({ owner: { name$: 'Rex' } });",
  })),
  ...both('site/one-level-down', (newOwner) => ({
    old: `${OWNER}\nexport interface PetIn$ { owner: Owner$ }\nexport interface Opts$ { pet: PetIn$ }`,
    new: `${OWNER}\n${newOwner}\nexport interface PetIn$ { owner: OwnerB$ }\nexport interface Opts$ { pet: PetIn$ }`,
    call: "client.create$({ pet: { owner: { name$: 'Rex' } } });",
    symbol: 'PetIn$.owner',
  })),
  ...both('site/array', () => ({
    methods: 'create$(options: Opts$[]): void;',
    call: "client.create$([{ owner: { name$: 'Rex' } }]);",
  })),
  ...both('site/map', () => ({
    methods: 'create$(options: Record<string, Opts$>): void;',
    call: "client.create$({ a: { owner: { name$: 'Rex' } } });",
  })),
  ...both('site/partial', () => ({ methods: 'create$(options: Partial<Opts$>): void;' })),
  ...both('site/pick-keeps', (newOwner) => ({
    old: WITH_NOTE('', 'Owner$'),
    new: WITH_NOTE(newOwner, 'OwnerB$'),
    methods: "create$(options: Pick<Opts$, 'owner'>): void;",
  })),
  ...both('site/pick-drops', (newOwner) => ({
    old: WITH_NOTE('', 'Owner$'),
    new: WITH_NOTE(newOwner, 'OwnerB$'),
    methods: "create$(options: Pick<Opts$, 'note'>): void;",
    call: "client.create$({ note: 'n' });",
    kind: 'read',
  })),
  ...both('site/omit-keeps', (newOwner) => ({
    old: WITH_NOTE('', 'Owner$'),
    new: WITH_NOTE(newOwner, 'OwnerB$'),
    methods: "create$(options: Omit<Opts$, 'note'>): void;",
  })),
  ...both('site/omit-drops', (newOwner) => ({
    old: WITH_NOTE('', 'Owner$'),
    new: WITH_NOTE(newOwner, 'OwnerB$'),
    methods: "create$(options: Omit<Opts$, 'owner'>): void;",
    call: "client.create$({ note: 'n' });",
    kind: 'read',
  })),
  ...both('site/returned', () => ({
    methods: 'get$(): Opts$;',
    call: 'client.get$().owner.name$.length;',
    kind: 'read',
  })),
  ...both('site/taken-and-returned', () => ({ methods: `get$(): Opts$;\n  ${CREATE}` })),
  ...both('site/unused', () => ({ methods: '', call: 'client;', kind: 'read' })),
  // The callback receives the value, and still its type counts as one callers build.
  ...both(
    'site/callback',
    () => ({
      methods: 'watch$(listener: (options: Opts$) => void): void;',
      call: 'client.watch$((options) => void options.owner.name$.length);',
    }),
    'callback',
  ),
  ...both('site/options-class', (newOwner) => ({
    old: `${OWNER}\nexport declare class Opts$ { owner: Owner$ }`,
    new: `${OWNER}\n${newOwner}\nexport declare class Opts$ { owner: OwnerB$ }`,
  })),
  // A class the caller subclasses to be called back: its method is a
  // callable that takes the type, so the type counts as one callers build,
  // though the caller's own method is handed the value.
  ...both(
    'site/subclassed-listener',
    (newOwner) => ({
      old: `${OWNER}\n${opts('Owner$')}\n${LISTENER}`,
      new: `${OWNER}\n${newOwner}\n${opts('OwnerB$')}\n${LISTENER}`,
      methods: 'subscribe$(listener: Listener$): void;',
      call: LISTEN,
    }),
    'callback',
  ),
  // An interface with a call signature hands its parameter to the caller's
  // handler, and no walk from a parameter follows a call signature: the
  // field is one callers only read.
  ...both('site/call-signature', (newOwner) => ({
    old: `${OWNER}\n${opts('Owner$')}\n${HANDLER}`,
    new: `${OWNER}\n${newOwner}\n${opts('OwnerB$')}\n${HANDLER}`,
    methods: 'on$(handler: Handler$): void;',
    call: HANDLE,
    kind: 'read',
  })),
  // The same type, which another method takes as well.
  ...both('site/call-signature-and-built', (newOwner) => ({
    old: `${OWNER}\n${opts('Owner$')}\n${HANDLER}`,
    new: `${OWNER}\n${newOwner}\n${opts('OwnerB$')}\n${HANDLER}`,
    methods: `${CREATE}\n  on$(handler: Handler$): void;`,
    call: `${CALL} ${HANDLE}`,
  })),

  // --- What stands around the name -------------------------------------------
  ...both('text/array', (newOwner) => ({
    old: `${OWNER}\n${opts('Owner$[]')}`,
    new: `${OWNER}\n${newOwner}\n${opts('OwnerB$[]')}`,
    call: "client.create$({ owner: [{ name$: 'Rex' }] });",
  })),
  ...both('text/promise', (newOwner) => ({
    old: `${OWNER}\n${opts('Promise<Owner$>')}`,
    new: `${OWNER}\n${newOwner}\n${opts('Promise<OwnerB$>')}`,
    call: "client.create$({ owner: Promise.resolve({ name$: 'Rex' }) });",
  })),
  // The fork rule reads the name through the array; the value is no list.
  fork('text/to-array', 'breaking', OPTIONAL, { new: `${OWNER}\n${OPTIONAL}\n${opts('OwnerB$[]')}` }),
  // Nothing says how the SDK's own generic uses its argument.
  fork('text/sink', 'breaking', OPTIONAL, {
    old: `${OWNER}\nexport interface Sink$<T> { accept: (value: T) => void }\n${opts('Sink$<Owner$>')}`,
    new: `${OWNER}\n${OPTIONAL}\nexport interface Sink$<T> { accept: (value: T) => void }\n${opts('Sink$<OwnerB$>')}`,
    call: 'client.create$({ owner: { accept: (value: { name$: string }) => void value.name$ } });',
    why: 'cannot tell',
  }),

  // --- The optional spellings, the same on both sides ------------------------
  ...both('spelling/undefined', (newOwner) => ({
    old: `${OWNER}\n${opts('Owner$ | undefined')}`,
    new: `${OWNER}\n${newOwner}\n${opts('OwnerB$ | undefined')}`,
  })),
  ...both('spelling/null', (newOwner) => ({
    old: `${OWNER}\n${opts('Owner$ | null')}`,
    new: `${OWNER}\n${newOwner}\n${opts('OwnerB$ | null')}`,
  })),
  ...both('spelling/optional-member', (newOwner) => ({
    old: `${OWNER}\nexport interface Opts$ { owner?: Owner$ }`,
    new: `${OWNER}\n${newOwner}\nexport interface Opts$ { owner?: OwnerB$ }`,
  })),
  // A field that turns optional, on a type callers only build: nothing reads
  // it to find it missing (#765), so the new type alone decides.
  ...both('spelling/made-optional', (newOwner) => ({
    new: `${OWNER}\n${newOwner}\nexport interface Opts$ { owner?: OwnerB$ }`,
  })),
  // The same on a type that is also returned: the value fits, and its reader
  // may find it missing. Soft-risk needs both questions answered "yes".
  fork('spelling/made-optional-and-returned/optional', 'breaking', OPTIONAL, {
    new: `${OWNER}\n${OPTIONAL}\nexport interface Opts$ { owner?: OwnerB$ }`,
    methods: `get$(): Opts$;\n  ${CREATE}`,
    why: 'absence',
  }),
  // With a required `code`, neither question allows it.
  fork('spelling/made-optional-and-returned/required', 'breaking', REQUIRED, {
    new: `${OWNER}\n${REQUIRED}\nexport interface Opts$ { owner?: OwnerB$ }`,
    methods: `get$(): Opts$;\n  ${CREATE}`,
  }),
  // The value is handed back by another road than a return (#765): a call
  // signature of a type a method takes. The value fits, its reader may find
  // it missing, and the caller's handler, which reads it, no longer compiles.
  fork('spelling/made-optional-for-a-call-signature', 'breaking', OPTIONAL, {
    old: `${OWNER}\n${opts('Owner$')}\n${HANDLER}`,
    new: `${OWNER}\n${OPTIONAL}\nexport interface Opts$ { owner?: OwnerB$ }\n${HANDLER}`,
    methods: `${CREATE}\n  on$(handler: Handler$): void;`,
    call: `${CALL} ${HANDLE}`,
  }),
  // The road #765 does not count: a method of a class the caller subclasses
  // to be called back. What a class's method takes counts as built, whoever
  // calls it, so the type is one callers only build, its field has no reader
  // to find it missing, and the question of #771 is the only one asked: the
  // value fits. The caller's own override reads the field and no longer
  // compiles, which #766 leaves as it is.
  fork('spelling/made-optional-for-a-subclass', FORK, OPTIONAL, {
    old: `${OWNER}\n${opts('Owner$')}\n${LISTENER}`,
    new: `${OWNER}\n${OPTIONAL}\nexport interface Opts$ { owner?: OwnerB$ }\n${LISTENER}`,
    methods: 'subscribe$(listener: Listener$): void;',
    call: LISTEN,
    why: 'override',
  }),
  fork('spelling/made-nullable', 'breaking', OPTIONAL, {
    new: `${OWNER}\n${OPTIONAL}\n${opts('OwnerB$ | null')}`,
    why: 'absence',
  }),

  // --- The rename branch: the old type is gone --------------------------------
  ...(
    [
      ['required', 'code: string; name$: string', 'breaking'],
      ['optional', 'code?: string; name$: string', RENAME],
      ['same', 'name$: string', RENAME],
    ] as const
  ).map(([variant, fields, line]): Row => ({
    id: `rename/${variant}`,
    old: `${OWNER}\n${opts('Owner$')}`,
    new: `export interface OwnerB$ { ${fields} }\n${opts('OwnerB$')}`,
    methods: CREATE,
    call: CALL,
    symbol: 'Opts$.owner',
    kind: 'supplied',
    line,
  })),
  {
    id: 'rename/returned',
    old: `${OWNER}\n${opts('Owner$')}`,
    new: `export interface OwnerB$ { code: string; name$: string }\n${opts('OwnerB$')}`,
    methods: 'get$(): Opts$;',
    call: 'client.get$().owner.name$.length;',
    symbol: 'Opts$.owner',
    kind: 'read',
    line: RENAME,
  },

  // --- A rename inferred through a renamed parent -----------------------------
  // `Key$` → `OrgKey$` carries `KOwner$` → `OrgKOwner$`, both declared on both
  // sides, so only the transitive pass records the pair.
  ...(
    [
      ['required', 'extra: string; kind$: string'],
      ['optional', 'extra?: string; kind$: string'],
    ] as const
  ).flatMap(([variant, fields]): Row[] =>
    (['supplied', 'read'] as const).map((kind) => ({
      id: `transitive/${variant}/${kind}`,
      old: `export interface KOwner$ { kind$: string }\nexport interface OrgKOwner$ { ${fields} }\nexport interface Key$ { id$: string; owner: KOwner$ }\nexport interface Audit$ { owner: KOwner$ }`,
      new: `export interface KOwner$ { kind$: string }\nexport interface OrgKOwner$ { ${fields} }\nexport interface OrgKey$ { id$: string; owner: OrgKOwner$ }\nexport interface Audit$ { owner: OrgKOwner$ }`,
      methods: kind === 'supplied' ? 'log$(audit: Audit$): void;' : 'audit$(): Audit$;',
      call: kind === 'supplied' ? "client.log$({ owner: { kind$: 'user' } });" : 'client.audit$().owner.kind$.length;',
      symbol: 'Audit$.owner',
      kind,
      line: kind === 'supplied' && variant === 'required' ? 'breaking' : RENAME,
    })),
  ),

  // --- An enum, renamed --------------------------------------------------------
  ...(['supplied', 'read'] as const).map((kind): Row => ({
    id: `enum-rename/${kind}`,
    old: `export enum Status$ { Active$ = 'active$', Gone$ = 'gone$' }\nexport interface Opts$ { status: Status$ }`,
    new: `export enum StatusB$ { Active$ = 'active$', Gone$ = 'gone$' }\nexport interface Opts$ { status: StatusB$ }`,
    methods: kind === 'supplied' ? CREATE : 'get$(): Opts$;',
    call: kind === 'supplied' ? 'client.create$({ status: sdk.Status$.Active$ });' : 'client.get$().status.length;',
    symbol: 'Opts$.status',
    kind,
    line: RENAME,
    ...(kind === 'supplied' ? { why: 'enum' as const } : {}),
  })),
];

const numbered = (text: string, row: number) => text.replaceAll('$', String(row));

/** One SDK that holds every row's declarations, and one client class with every row's methods. */
function matrixSdk(side: 'old' | 'new', rows: Row[] = ROWS): string {
  const declarations = rows.map((row, n) => numbered(row[side], n));
  const methods = rows.map((row, n) => numbered(row.methods, n)).filter(Boolean);
  return `${declarations.join('\n')}\n\nexport declare class Client {\n  ${methods.join('\n  ')}\n}\n`;
}

/** The caller: one statement per row, row `n` on line `FIRST_CALL_LINE + n`. */
const MATRIX_CALLER = `import * as sdk from './src/index';
declare const client: sdk.Client;
${ROWS.map((row, n) => numbered(row.call, n)).join('\n')}
`;
const FIRST_CALL_LINE = 3;

/** A snapshot without some of the keys later extractors write, and without the policy hint when asked. */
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

/**
 * One SDK pair that holds `rows`, extracted and diffed, with the rows whose
 * caller no longer compiles against the new SDK (each with its first
 * diagnostic).
 */
async function buildMatrix(rows: Row[]) {
  const files = (side: 'old' | 'new'): Files => ({
    'tsconfig.json': TSCONFIG,
    'src/index.ts': matrixSdk(side, rows),
    'caller.ts': MATRIX_CALLER,
  });
  const oldRoot = writeSdk(files('old'));
  const newRoot = writeSdk(files('new'));
  const baseline = apiSurfaceToSnapshot(await nodeExtractor.extract(oldRoot));
  const candidate = apiSurfaceToSnapshot(await nodeExtractor.extract(newRoot));
  // Both SDKs compile, and the caller compiles against the one it was written for.
  for (const root of [oldRoot, newRoot]) expect(compile(root, 'src/index.ts')).toEqual([]);
  expect(compile(oldRoot, 'caller.ts')).toEqual([]);
  const broken = new Map<number, string>();
  for (const { line, code } of compile(newRoot, 'caller.ts')) {
    if (!broken.has(line - FIRST_CALL_LINE)) broken.set(line - FIRST_CALL_LINE, code);
  }
  return { baseline, candidate, diff: diffSnapshots(baseline, candidate), broken };
}

/** The table as it stands, built once for the two suites that read it. */
let builtTable: ReturnType<typeof buildMatrix> | undefined;
const table = () => (builtTable ??= buildMatrix(ROWS));

describe('#771 TypeScript: the retype of a field against tsc --strict, for every new type and every place', () => {
  let baseline: CompatSnapshot;
  let candidate: CompatSnapshot;
  let diff: CompatDiffResult;
  /** The rows whose caller no longer compiles against the new SDK, each with its first diagnostic. */
  let broken: Map<number, string>;

  beforeAll(async () => {
    ({ baseline, candidate, diff, broken } = await table());
  }, 60_000);

  const rows = ROWS.map((row, n) => [row.id, row, n] as const);

  it.each(rows)('%s', (_id, row, n) => {
    expect(lineOf(diff, numbered(row.symbol, n))).toBe(row.line);
  });

  it('is breaking on a field callers supply exactly when the caller no longer compiles, but for the rows that say why', () => {
    for (const [id, row, n] of rows) {
      const breaking = row.line === 'breaking';
      if (row.why === undefined) expect(breaking, id).toBe(broken.has(n));
      // Laxer than the caller, for a reason that is not this rule's: the
      // enum's own removal is the breaking line, and #765 counts no override.
      else if (row.why in LAXER) expect([breaking, broken.get(n)], id).toEqual([false, LAXER[row.why]]);
      // Stricter than the caller: breaking, and the caller compiles.
      else expect([breaking, broken.has(n)], id).toEqual([true, false]);
    }
    for (const [, , n] of rows.filter(([, row]) => row.why === 'enum')) {
      const removal = diff.changes.find((change) => change.symbol === `Status${n}`);
      expect([removal?.category, removal?.severity]).toEqual(['symbol_removed', 'breaking']);
    }
  });

  it('never makes the retype of a field callers only read breaking', () => {
    for (const [id, row, n] of rows.filter(([, row]) => row.kind === 'read')) {
      expect(row.line, id).not.toBe('breaking');
      expect(broken.has(n), id).toBe(false);
    }
  });

  it('counts the rows where the differ is stricter than the caller, by reason', () => {
    const counts: Record<string, number> = {};
    for (const row of ROWS) if (row.why) counts[row.why] = (counts[row.why] ?? 0) + 1;
    expect(counts).toEqual({ 'cannot tell': 5, callback: 2, absence: 2, enum: 1, override: 1 });
    expect(ROWS).toHaveLength(88);
  });

  it('gives no hint to a retype it does not downgrade', () => {
    for (const [, row, n] of rows.filter(([, row]) => row.line === 'breaking')) {
      const change = diff.changes.find(
        (c) => c.symbol === numbered(row.symbol, n) && c.category === 'field_type_changed',
      );
      expect(change?.remediation, row.id).toBeUndefined();
    }
  });

  // Decision: where the snapshot does not record what a type requires, the
  // retype of a field callers supply is not taken for safe.
  it.each<[string, (snapshot: CompatSnapshot) => CompatSnapshot]>([
    ['no field says whether it is optional (a baseline written before #750)', (s) => without(s, ['optional'])],
    [
      'no type says its fields are all a value carries, and the policy has no hint (a baseline written before #752)',
      (s) => without(s, ['hasUnlistedMembers', 'unlistedMembers', 'typeParameters'], false),
    ],
    ['the policy has no hint', (s) => without(s, [], false)],
  ])('against a baseline in which %s, every retype of a supplied field is breaking', (_title, older) => {
    const against = diffSnapshots(older(baseline), candidate);
    for (const [id, row, n] of rows) {
      const line = lineOf(against, numbered(row.symbol, n));
      if (row.kind === 'read' || row.why === 'enum') expect(line, id).toBe(row.line);
      else expect(line, id).toBe('breaking');
    }
  });

  it('reads a candidate that does not record optionality the same way', () => {
    const against = diffSnapshots(baseline, without(candidate, ['optional']));
    for (const [id, row, n] of rows) {
      const line = lineOf(against, numbered(row.symbol, n));
      if (row.kind === 'read' || row.why === 'enum') expect(line, id).toBe(row.line);
      else expect(line, id).toBe('breaking');
    }
  });

  it('asks under the policy handed to the diff, not the one the baseline was written with', () => {
    const { parameterTypesAreStructural: _hint, ...unstated } = getDefaultPolicy('node');
    const line = (policy: CompatPolicyHints) =>
      lineOf(diffSnapshots(baseline, candidate, policy), numbered('Opts$.owner', 1));
    expect(ROWS[1].id).toBe('type/optional');
    expect(line(getDefaultPolicy('node'))).toBe(FORK);
    expect(line(unstated as CompatPolicyHints)).toBe('breaking');
    // By what the type requires: the fields of the two interfaces say so as well.
    expect(line({ ...getDefaultPolicy('node'), parameterTypesAreStructural: false })).toBe(FORK);
  });
});

describe('#771 TypeScript: a type the snapshot does not take for one callers build', () => {
  // An interface's method is recorded as a member with a function type, and
  // the walk that finds the types callers build starts from the parameters of
  // callables (#750). Where a client only holds the interface, nothing leads
  // to the options of its method, so their fields are not ones callers supply
  // as the snapshot has it, and the question is not asked. Left as #750's
  // walk has it: a required field added to such options is additive as well.
  const sdk = (types: string, owner: string, client: string) => `export interface Owner { name: string }
${types}export interface CreatePetOptions { owner: ${owner} }
export interface PetsApi { create(options: CreatePetOptions): void }
export declare class Pets {
  ${client}
}
`;
  const REQUIRED_CODE = 'export interface OwnerWithCode { code: string; name: string }\n';
  const pair = (client: string, caller: string) =>
    compatDiff(
      nodeExtractor,
      { 'tsconfig.json': TSCONFIG, 'src/index.ts': sdk('', 'Owner', client), 'caller.ts': caller },
      { 'tsconfig.json': TSCONFIG, 'src/index.ts': sdk(REQUIRED_CODE, 'OwnerWithCode', client), 'caller.ts': caller },
    );
  const caller = (statement: string) =>
    `import { Pets } from './src/index';\ndeclare const pets: Pets;\n${statement}\n`;

  it('is not asked of the options of a method of an interface the client holds', async () => {
    const held = await pair('readonly api: PetsApi;', caller("pets.api.create({ owner: { name: 'Rex' } });"));
    expect(lineOf(held.diff, 'CreatePetOptions.owner')).toBe(FORK);
    expect(compile(held.newRoot, 'caller.ts')).toEqual([{ line: 3, code: 'TS2741' }]);
  });

  it('is asked once a callable takes the interface: its method is read with the member that holds it', async () => {
    const taken = await pair(
      'use(api: PetsApi): void;',
      caller('pets.use({ create: (options) => void options.owner.name });'),
    );
    expect(lineOf(taken.diff, 'CreatePetOptions.owner')).toBe('breaking');
  });
});

// ---------------------------------------------------------------------------
// The same new type, declared as a subtype of the old one
// ---------------------------------------------------------------------------

/** The new types of the table that can be written as `extends Owner$`, each with that spelling. */
const AS_SUBTYPE: [declared: string, subtype: string][] = [
  [REQUIRED, 'export interface OwnerB$ extends Owner$ { code: string }'],
  [OPTIONAL, 'export interface OwnerB$ extends Owner$ { code?: string }'],
  [SAME, 'export interface OwnerB$ extends Owner$ {}'],
];

/**
 * A row with its new type declared as a subtype of `Owner$`: by the new SDK
 * alone (`added`), or by both (`declared`), where it was there before the
 * retype. Undefined for a row whose new type is not one of `AS_SUBTYPE`.
 */
function asSubtype(row: Row, where: 'added' | 'declared'): Row | undefined {
  const spelling = AS_SUBTYPE.find(([declared]) => row.new.includes(`${OWNER}\n${declared}\n`));
  if (spelling === undefined || !row.old.includes(OWNER)) return undefined;
  const [declared, subtype] = spelling;
  return {
    ...row,
    old: where === 'declared' ? row.old.replace(OWNER, `${OWNER}\n${subtype}`) : row.old,
    new: row.new.replace(declared, subtype),
  };
}

describe('#771 TypeScript: a subtype of the old type is weighed alike, new or declared before', () => {
  const severityOf = (line: string) => line.split(',')[0];
  const eligible = ROWS.map((row, n) => [row.id, row, n] as const).filter(
    ([, row]) => asSubtype(row, 'added') !== undefined,
  );
  let plain: Awaited<ReturnType<typeof buildMatrix>>;
  let added: Awaited<ReturnType<typeof buildMatrix>>;
  let declared: Awaited<ReturnType<typeof buildMatrix>>;

  beforeAll(async () => {
    plain = await table();
    added = await buildMatrix(ROWS.map((row) => asSubtype(row, 'added') ?? row));
    declared = await buildMatrix(ROWS.map((row) => asSubtype(row, 'declared') ?? row));
  }, 120_000);

  it('holds for most of the table: every row whose new type adds a required field, an optional one or none', () => {
    expect(eligible).toHaveLength(56);
    expect(ROWS).toHaveLength(88);
    const kinds = new Set(eligible.map(([, row]) => `${row.kind} ${severityOf(row.line)}`));
    expect([...kinds].sort()).toEqual(['read soft-risk', 'supplied breaking', 'supplied soft-risk']);
  });

  it.each(eligible)('%s', (_id, row, n) => {
    const symbol = numbered(row.symbol, n);
    const lines = { added: lineOf(added.diff, symbol), declared: lineOf(declared.diff, symbol) };
    // Whether the subtype was there before decides the hint, never the severity:
    // the fork rule credits a new one, the declared-subtype rule one that is not.
    expect(lines).toEqual(
      severityOf(row.line) === 'breaking'
        ? { added: 'breaking', declared: 'breaking' }
        : { added: FORK, declared: SUBTYPE },
    );
    // The caller is refused by the subtype exactly where the same shape under no declaration refuses it.
    expect([added.broken.has(n), declared.broken.has(n)]).toEqual([plain.broken.has(n), plain.broken.has(n)]);
  });

  it('is breaking on a field callers supply exactly when the caller no longer compiles, as the table is', () => {
    for (const [id, row, n] of eligible) {
      const breaking = lineOf(declared.diff, numbered(row.symbol, n)) === 'breaking';
      if (row.why === undefined) expect(breaking, id).toBe(declared.broken.has(n));
      else if (row.why in LAXER) expect([breaking, declared.broken.get(n)], id).toEqual([false, LAXER[row.why]]);
      else expect([breaking, declared.broken.has(n)], id).toEqual([true, false]);
    }
  });
});

// ---------------------------------------------------------------------------
// The other languages, through their extractors
// ---------------------------------------------------------------------------

type Code = 'required' | 'optional' | 'same';
interface Side {
  /** The type both members carry. */
  owner: string;
  /** Whether `Owner` is declared: not in the new SDK of a rename. */
  declareOwner: boolean;
  /** `OwnerWithCode`, when the side declares it: its `code` is required, optional, or not there. */
  code?: Code;
  /** Whether the members carry the language's optional spelling. */
  spelled: boolean;
}

const pythonSdk = ({ owner, declareOwner, code, spelled }: Side): Files => ({
  'src/petstore/__init__.py': 'from .models import *\nfrom .client import *\n',
  'src/petstore/models.py': `from typing import Optional

from pydantic import BaseModel

${declareOwner ? 'class Owner(BaseModel):\n    name: str\n\n' : ''}
${code ? `class OwnerWithCode(BaseModel):\n    name: str\n${code === 'required' ? '    code: str\n' : code === 'optional' ? '    code: str | None = None\n' : ''}\n` : ''}
class CreatePetOptions(BaseModel):
    owner: ${spelled ? `Optional[${owner}] = None` : owner}


class Pet(BaseModel):
    id: str
    keeper: ${spelled ? `${owner} | None = None` : owner}
`,
  'src/petstore/client.py': `from .models import CreatePetOptions, Pet


class PetsClient:
    def create(self, options: CreatePetOptions) -> Pet:
        raise NotImplementedError
`,
});

const phpClass = (name: string, promoted: string[], body = '') => `<?php

declare(strict_types=1);

namespace Petstore;

final class ${name}
{
${body}    public function __construct(
${promoted.map((line) => `        ${line},\n`).join('')}    ) {}
}
`;
const PHP_CLIENT = `<?php

declare(strict_types=1);

namespace Petstore;

final class PetsClient
{
    public function create(CreatePetOptions $options): Pet
    {
        throw new \\RuntimeException('not implemented');
    }
}
`;
const phpSdk = ({ owner, declareOwner, code, spelled }: Side): Files => ({
  ...(declareOwner ? { 'lib/Owner.php': phpClass('Owner', ['public readonly string $name']) } : {}),
  ...(code
    ? {
        'lib/OwnerWithCode.php': phpClass('OwnerWithCode', [
          'public readonly string $name',
          ...(code === 'required'
            ? ['public readonly string $code']
            : code === 'optional'
              ? ['public readonly ?string $code = null']
              : []),
        ]),
      }
    : {}),
  'lib/CreatePetOptions.php': phpClass('CreatePetOptions', [
    spelled ? `public readonly ?${owner} $owner = null` : `public readonly ${owner} $owner`,
  ]),
  'lib/Pet.php': phpClass('Pet', [
    'public readonly string $id',
    spelled ? `public readonly ?${owner} $keeper = null` : `public readonly ${owner} $keeper`,
  ]),
  'lib/PetsClient.php': PHP_CLIENT,
});

const goSdk = ({ owner, declareOwner, code, spelled }: Side): Files => ({
  'go.mod': 'module github.com/example/petstore\n\ngo 1.21\n',
  'pkg/pets/client.go': `package pets

import "context"

// Client performs Pet requests.
type Client struct {
	APIKey string
}
${declareOwner ? '\n// Owner is an owner.\ntype Owner struct {\n\tName string `json:"name"`\n}\n' : ''}${
    code
      ? `\n// OwnerWithCode is an owner with a code.\ntype OwnerWithCode struct {\n\tName string \`json:"name"\`\n${code === 'required' ? '\tCode string `json:"code"`\n' : code === 'optional' ? '\tCode *string `json:"code,omitempty"`\n' : ''}}\n`
      : ''
  }
// Pet is a pet.
type Pet struct {
	ID string \`json:"id"\`
	Keeper ${spelled ? `*${owner} \`json:"keeper,omitempty"\`` : `${owner} \`json:"keeper"\``}
}

// CreatePetOptions contains the options to create a Pet.
type CreatePetOptions struct {
	Owner ${spelled ? `*${owner} \`json:"owner,omitempty"\`` : `${owner} \`json:"owner"\``}
}

// CreatePet creates a Pet.
func (c *Client) CreatePet(ctx context.Context, opts CreatePetOptions) (Pet, error) {
	return Pet{}, nil
}
`,
});

const kotlinSdk = ({ owner, declareOwner, code, spelled }: Side): Files => ({
  'src/main/kotlin/com/petstore/PetsApi.kt': `package com.petstore
${declareOwner ? '\ndata class Owner(\n    val name: String\n)\n' : ''}${
    code
      ? `\ndata class OwnerWithCode(\n    val name: String${code === 'required' ? ',\n    val code: String' : code === 'optional' ? ',\n    val code: String? = null' : ''}\n)\n`
      : ''
  }
data class Pet(
    val id: String,
    val keeper: ${spelled ? `${owner}? = null` : owner}
)

data class CreatePetOptions(
    val owner: ${spelled ? `${owner}? = null` : owner}
)

class PetsApi(private val client: Any) {
    fun createPet(options: CreatePetOptions): Pet {
        throw NotImplementedError()
    }
}
`,
});

const dotnetSdk = ({ owner, declareOwner, code, spelled }: Side): Files => ({
  'src/Petstore/Pet.cs': `using Newtonsoft.Json;

namespace Petstore
{
${declareOwner ? '    public class Owner\n    {\n        [JsonProperty("name")]\n        public string Name { get; set; }\n    }\n\n' : ''}${
    code
      ? `    public class OwnerWithCode\n    {\n        [JsonProperty("name")]\n        public string Name { get; set; }\n${code === 'required' ? '\n        [JsonProperty("code")]\n        public string Code { get; set; }\n' : code === 'optional' ? '\n        [JsonProperty("code")]\n        public string? Code { get; set; }\n' : ''}    }\n\n`
      : ''
  }    public class Pet
    {
        [JsonProperty("id")]
        public string Id { get; set; }

        [JsonProperty("keeper")]
        public ${owner}${spelled ? '?' : ''} Keeper { get; set; }
    }

    public class CreatePetOptions
    {
        [JsonProperty("owner")]
        public ${owner}${spelled ? '?' : ''} Owner { get; set; }
    }
}
`,
  'src/Petstore/PetService.cs': `using System.Threading.Tasks;

namespace Petstore
{
    public class PetService
    {
        public async Task<Pet> CreatePetAsync(CreatePetOptions options)
        {
            throw new NotImplementedException();
        }
    }
}
`,
});

const rustSdk = ({ owner, declareOwner, code, spelled }: Side): Files => ({
  'src/lib.rs': 'pub mod client;\npub mod models;\n',
  'src/models.rs': `use serde::{Deserialize, Serialize};
${declareOwner ? '\n#[derive(Debug, Clone, Serialize, Deserialize)]\npub struct Owner {\n    pub name: String,\n}\n' : ''}${
    code
      ? `\n#[derive(Debug, Clone, Serialize, Deserialize)]\npub struct OwnerWithCode {\n    pub name: String,\n${code === 'required' ? '    pub code: String,\n' : code === 'optional' ? '    pub code: Option<String>,\n' : ''}}\n`
      : ''
  }
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pet {
    pub id: String,
    pub keeper: ${spelled ? `Option<${owner}>` : owner},
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatePetOptions {
    pub owner: ${spelled ? `Option<${owner}>` : owner},
}
`,
  'src/client.rs': `use crate::models::{CreatePetOptions, Pet};

pub struct Petstore {
    pub api_key: String,
}

impl Petstore {
    pub async fn create_pet(&self, opts: CreatePetOptions) -> Result<Pet, PetstoreError> {
        todo!()
    }
}
`,
});

const iosSdk = ({ owner, declareOwner, code, spelled }: Side): Files => ({
  'Sources/Petstore/Models/Pet.swift': `import Foundation
${declareOwner ? '\npublic struct Owner: Codable, Sendable {\n    public let name: String\n}\n' : ''}${
    code
      ? `\npublic struct OwnerWithCode: Codable, Sendable {\n    public let name: String\n${code === 'required' ? '    public let code: String\n' : code === 'optional' ? '    public let code: String?\n' : ''}}\n`
      : ''
  }
public struct Pet: Codable, Sendable {
    public let id: String
    public let keeper: ${owner}${spelled ? '?' : ''}
}

public struct CreatePetOptions: Codable, Sendable {
    public let owner: ${owner}${spelled ? '?' : ''}
}
`,
  'Sources/Petstore/Resources/Pets.swift': `import Foundation

public struct Pets: Sendable {
    let transport: Transport

    public func createPet(
        options: CreatePetOptions
    ) async throws -> Pet {
        fatalError()
    }
}
`,
});

const pythonModels = createPythonExtractor({ modelBaseClasses: ['BaseModel'] });

describe('#771 the other languages, through their extractors: by what the new type requires of its builder', () => {
  const LANGUAGES: [string, Extractor, (side: Side) => Files][] = [
    ['python', pythonExtractor, pythonSdk],
    ['python with modelBaseClasses', pythonModels, pythonSdk],
    ['php', phpExtractor, phpSdk],
    ['go', goExtractor, goSdk],
    ['kotlin', kotlinExtractor, kotlinSdk],
    ['dotnet', dotnetExtractor, dotnetSdk],
    ['rust', rustExtractor, rustSdk],
    ['ios', iosExtractor, iosSdk],
  ];

  // `CreatePetOptions.owner` is supplied (a method takes the type) and
  // `Pet.keeper` is read (the method returns it); both are retyped from
  // `Owner` to `OwnerWithCode`.
  describe.each(LANGUAGES)('%s', (_language, extractor, sdk) => {
    const retype = async (branch: 'fork' | 'rename', code: Code, spelled: boolean) => {
      const { diff, exitCode: exit } = await compatDiff(
        extractor,
        sdk({ owner: 'Owner', declareOwner: true, spelled }),
        sdk({ owner: 'OwnerWithCode', declareOwner: branch === 'fork', code, spelled }),
      );
      return {
        supplied: lineOf(diff, 'CreatePetOptions.owner'),
        read: lineOf(diff, 'Pet.keeper'),
        exit,
      };
    };

    it.each([false, true])('a fork, under the optional spelling: %s', async (spelled) => {
      expect(await retype('fork', 'required', spelled)).toEqual({ supplied: 'breaking', read: FORK, exit: 1 });
      expect(await retype('fork', 'optional', spelled)).toEqual({ supplied: FORK, read: FORK, exit: 0 });
      expect(await retype('fork', 'same', spelled)).toEqual({ supplied: FORK, read: FORK, exit: 0 });
    });

    // The removal of `Owner` is breaking on its own line in every row.
    it.each([false, true])('a rename, under the optional spelling: %s', async (spelled) => {
      expect(await retype('rename', 'required', spelled)).toEqual({ supplied: 'breaking', read: RENAME, exit: 1 });
      expect(await retype('rename', 'optional', spelled)).toEqual({ supplied: RENAME, read: RENAME, exit: 1 });
      expect(await retype('rename', 'same', spelled)).toEqual({ supplied: RENAME, read: RENAME, exit: 1 });
    });
  });

  const pythonModule = (models: string): Files => ({
    'src/petstore/__init__.py': 'from .models import *\nfrom .client import *\n',
    'src/petstore/models.py': `from typing import NotRequired, TypedDict\n\nfrom pydantic import BaseModel\n\n${models}`,
    'src/petstore/client.py': `from .models import CreatePetOptions, Pet


class PetsClient:
    def create(self, options: CreatePetOptions) -> Pet:
        raise NotImplementedError
`,
  });
  const MODEL_OWNER = 'class Owner(BaseModel):\n    name: str\n';
  const users = (owner: string) =>
    `class CreatePetOptions(BaseModel):\n    owner: ${owner}\n\n\nclass Pet(BaseModel):\n    id: str\n    keeper: ${owner}\n`;
  const pythonPair = (
    newOwner: string,
    { text = (owner: string) => owner, oldOwner = MODEL_OWNER, extractor = pythonExtractor } = {},
  ) =>
    compatDiff(
      extractor,
      pythonModule(`${oldOwner}\n\n${users(text('Owner'))}`),
      pythonModule(`${oldOwner}\n\n${newOwner}\n\n${users(text('OwnerWithCode'))}`),
    );
  const lines = async (result: ReturnType<typeof compatDiff>) => {
    const { diff } = await result;
    return [lineOf(diff, 'CreatePetOptions.owner'), lineOf(diff, 'Pet.keeper')];
  };

  it('reads what a Python model requires from its fields: a default, none, a field made required or optional', async () => {
    const model = (fields: string) => `class OwnerWithCode(BaseModel):\n    name: str\n${fields}`;
    expect(await lines(pythonPair(model('    code: str = "x"\n')))).toEqual([FORK, FORK]);
    const nick = (annotation: string) => `class Owner(BaseModel):\n    name: str\n    nick: ${annotation}\n`;
    // The read `Pet.keeper` is asked what its reader finds (#774): the two
    // texts of the kept `nick` differ in whether it may be `None`.
    expect(await lines(pythonPair(model('    nick: str\n'), { oldOwner: nick('str | None = None') }))).toEqual([
      'breaking',
      'breaking',
    ]);
    expect(await lines(pythonPair(model('    nick: str | None = None\n'), { oldOwner: nick('str') }))).toEqual([
      FORK,
      'breaking',
    ]);
  });

  it('asks the type the text names, through a list', async () => {
    const list = (owner: string) => `list[${owner}]`;
    const model = (code: string) => `class OwnerWithCode(BaseModel):\n    name: str\n    code: ${code}\n`;
    expect(await lines(pythonPair(model('str'), { text: list }))).toEqual(['breaking', FORK]);
    expect(await lines(pythonPair(model('str | None = None'), { text: list }))).toEqual([FORK, FORK]);
  });

  it('does not say a type takes the old values where the extractor does not record what it requires', async () => {
    const dict = (keys: string) => `class OwnerWithCode(TypedDict):\n    name: str\n${keys}`;
    const oldOwner = 'class Owner(TypedDict):\n    name: str\n';
    // Since #786 the extractor reads `NotRequired`, `Required` and
    // `total=False`, so a `TypedDict` key has its optionality. Only the fork
    // with a new required key is breaking.
    expect(await lines(pythonPair(dict('    code: str\n'), { oldOwner }))).toEqual(['breaking', FORK]);
    expect(await lines(pythonPair(dict('    code: NotRequired[str]\n'), { oldOwner }))).toEqual([FORK, FORK]);
    expect(await lines(pythonPair(dict(''), { oldOwner }))).toEqual([FORK, FORK]);
    // A PHP property declared in the class body: no optionality either.
    const php = (owner: string, extra: Files = {}): Files => ({
      'lib/Owner.php': phpClass('Owner', ['public readonly string $name']),
      ...extra,
      'lib/CreatePetOptions.php': phpClass('CreatePetOptions', [`public readonly ${owner} $owner`]),
      'lib/Pet.php': phpClass('Pet', ['public readonly string $id', `public readonly ${owner} $keeper`]),
      'lib/PetsClient.php': PHP_CLIENT,
    });
    const inBody = phpClass('OwnerWithCode', ['public readonly string $name'], '    public ?string $code = null;\n\n');
    expect(
      await lines(compatDiff(phpExtractor, php('Owner'), php('OwnerWithCode', { 'lib/OwnerWithCode.php': inBody }))),
    ).toEqual(['breaking', FORK]);
    // A promoted property without a default is one the constructor asks for, nullable or not.
    const noDefault = phpClass('OwnerWithCode', ['public readonly string $name', 'public readonly ?string $code']);
    expect(
      await lines(compatDiff(phpExtractor, php('Owner'), php('OwnerWithCode', { 'lib/OwnerWithCode.php': noDefault }))),
    ).toEqual(['breaking', FORK]);
  });

  it('asks the same of a model nested in the two under another name', async () => {
    const oldOwner =
      'class Home(BaseModel):\n    city: str\n\n\nclass Owner(BaseModel):\n    name: str\n    home: Home\n';
    const nested = (zip: string) =>
      `class HomeWithZip(BaseModel):\n    city: str\n${zip}\n\nclass OwnerWithCode(BaseModel):\n    name: str\n    home: HomeWithZip\n`;
    expect(await lines(pythonPair(nested('    zip: str\n'), { oldOwner }))).toEqual(['breaking', FORK]);
    expect(await lines(pythonPair(nested('    zip: str | None = None\n'), { oldOwner }))).toEqual([FORK, FORK]);
    expect(await lines(pythonPair(nested(''), { oldOwner }))).toEqual([FORK, FORK]);
  });

  it('refuses a kept field under another type, and leaves a list where one value was passed as it was', async () => {
    // A kept field under another type takes none of what a writer supplies
    // for the old one (#787), and hands a reader another type (#774).
    expect(await lines(pythonPair('class OwnerWithCode(BaseModel):\n    name: int\n'))).toEqual([
      'breaking',
      'breaking',
    ]);
    const optional = 'class OwnerWithCode(BaseModel):\n    name: str\n    code: str | None = None\n';
    const toList = compatDiff(
      pythonExtractor,
      pythonModule(`${MODEL_OWNER}\n\n${users('Owner')}`),
      pythonModule(`${MODEL_OWNER}\n\n${optional}\n\n${users('list[OwnerWithCode]')}`),
    );
    expect(await lines(toList)).toEqual([FORK, FORK]);
  });

  it('asks a subclass on a field callers supply what the fork of the same model is asked', async () => {
    const subclass = (fields: string) => `class OwnerWithCode(Owner):\n${fields}`;
    // Declared by the new SDK alone, or by both: the surface lists `name`
    // under `Owner` only, so the subclass is no fork, and the declared-subtype
    // rule weighs it either way.
    const both = async (fields: string) => {
      const declared = `${MODEL_OWNER}\n\n${subclass(fields)}`;
      return [
        await lines(pythonPair(subclass(fields), { extractor: pythonModels })),
        await lines(
          compatDiff(
            pythonModels,
            pythonModule(`${declared}\n\n${users('Owner')}`),
            pythonModule(`${declared}\n\n${users('OwnerWithCode')}`),
          ),
        ),
      ];
    };
    expect(await both('    code: str\n')).toEqual([
      ['breaking', SUBTYPE],
      ['breaking', SUBTYPE],
    ]);
    expect(await both('    code: str | None = None\n')).toEqual([
      [SUBTYPE, SUBTYPE],
      [SUBTYPE, SUBTYPE],
    ]);
    // Repeating `name` makes the new subclass a fork, and what it requires decides there too.
    expect(await both('    name: str\n    code: str | None = None\n')).toEqual([
      [FORK, FORK],
      [SUBTYPE, SUBTYPE],
    ]);
    // An inherited field the subclass gives another type takes none of what
    // the code that supplies it passes, for a subclass as for a fork (#787).
    // For the code that reads it the fork is refused (#774: `keeper.name` is
    // an `int`), and the declaration credits the read line, as it does where
    // both sides declare the subclass: whether the type is new decides the
    // hint, never the severity.
    expect(await both('    name: int\n')).toEqual([
      ['breaking', SUBTYPE],
      ['breaking', SUBTYPE],
    ]);
  });

  it('asks a PHP subclass the same', async () => {
    const php = (owner: string, subclass?: string): Files => ({
      'lib/Owner.php': phpClass('Owner', ['public readonly string $name']).replace('final class', 'class'),
      ...(subclass ? { 'lib/OwnerWithCode.php': subclass } : {}),
      'lib/CreatePetOptions.php': phpClass('CreatePetOptions', [`public readonly ${owner} $owner`]),
      'lib/Pet.php': phpClass('Pet', ['public readonly string $id', `public readonly ${owner} $keeper`]),
      'lib/PetsClient.php': PHP_CLIENT,
    });
    const both = async (code: string) => {
      const subclass = phpClass('OwnerWithCode', ['public readonly string $name', code]).replace(
        'final class OwnerWithCode',
        'final class OwnerWithCode extends Owner',
      );
      return [
        await lines(compatDiff(phpExtractor, php('Owner'), php('OwnerWithCode', subclass))),
        await lines(compatDiff(phpExtractor, php('Owner', subclass), php('OwnerWithCode', subclass))),
      ];
    };
    expect(await both('public readonly string $code')).toEqual([
      ['breaking', FORK],
      ['breaking', SUBTYPE],
    ]);
    expect(await both('public readonly ?string $code = null')).toEqual([
      [FORK, FORK],
      [SUBTYPE, SUBTYPE],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Snapshots written by hand
// ---------------------------------------------------------------------------

function snapshot(
  language: LanguageId,
  symbols: CompatSymbol[],
  policy: Partial<CompatPolicyHints> = {},
): CompatSnapshot {
  return {
    schemaVersion: '1',
    source: { extractedAt: '2026-01-01T00:00:00.000Z', language },
    policies: { ...getDefaultPolicy(language), ...policy },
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

/** A field's type text as it stands, required: for a text that begins with one of `model`'s marks. */
interface Typed {
  type: string;
}

/**
 * A type with fields, as an extractor writes a model: `name: 'type'` is a
 * required field, `name: '?type'` one its builder may leave out, and
 * `name: '~type'` one whose optionality is not recorded.
 */
function model(
  name: string,
  fields: Record<string, string | Typed>,
  extra: Partial<CompatSymbol> = {},
): CompatSymbol[] {
  return [
    sym(name, 'alias', { extends: [], ...extra }),
    ...Object.entries(fields).map(([fieldName, field]) => {
      const text = typeof field === 'string' ? field : '';
      const marked = text.startsWith('?') || text.startsWith('~');
      return sym(`${name}.${fieldName}`, 'field', {
        ownerFqName: name,
        typeRef: { name: typeof field === 'string' ? (marked ? text.slice(1) : text) : field.type },
        ...(text.startsWith('~') ? {} : { optional: text.startsWith('?') }),
      });
    }),
  ];
}

/** An enum with its values. */
function enumOf(name: string, values: (string | number)[]): CompatSymbol[] {
  return [
    sym(name, 'enum', { sourceKind: 'generated_enum' }),
    ...values.map((value) =>
      sym(`${name}.M${value}`, 'enum_member', { ownerFqName: name, value, sourceKind: 'generated_enum' }),
    ),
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
 * `Options.owner` is supplied and `Pet.keeper` is read, both retyped from
 * `Owner` to `OwnerB`. `oldTypes` and `newTypes` are what each side declares
 * beside them.
 */
function forkPair(
  oldTypes: CompatSymbol[],
  newTypes: CompatSymbol[],
  { oldText = 'Owner', newText = 'OwnerB' } = {},
): [CompatSymbol[], CompatSymbol[]] {
  const users = (type: string) => [
    ...model('Options', { owner: { type } }),
    ...model('Pet', { id: 'string', keeper: { type } }),
    PETS,
    ...method('create', 'Options', 'Pet'),
  ];
  return [
    [...oldTypes, ...users(oldText)],
    [...newTypes, ...users(newText)],
  ];
}

/** The two lines of a pair, under a language's default policy: `[supplied, read]`. */
function linesOf(
  [oldSymbols, newSymbols]: [CompatSymbol[], CompatSymbol[]],
  language: LanguageId = 'python',
  policy: Partial<CompatPolicyHints> = {},
): [string, string] {
  const diff = diffSnapshots(snapshot(language, oldSymbols, policy), snapshot(language, newSymbols, policy));
  return [lineOf(diff, 'Options.owner'), lineOf(diff, 'Pet.keeper')];
}

const OLD_OWNER = model('Owner', { name: 'str' });

describe('#771 by what the new type requires of its builder, on snapshots written by hand', () => {
  it.each<[string, Record<string, string>, Record<string, string>, string, string?]>([
    ['the same fields', { name: 'str' }, { name: 'str' }, FORK],
    ['an optional field more', { name: 'str' }, { name: 'str', code: '?str' }, FORK],
    ['a required field more', { name: 'str' }, { name: 'str', code: 'str' }, 'breaking'],
    ['an optional field made required', { name: 'str', nick: '?str' }, { name: 'str', nick: 'str' }, 'breaking'],
    ['a required field made optional', { name: 'str', nick: 'str' }, { name: 'str', nick: '?str' }, FORK],
    ['every field optional on both sides', { name: '?str' }, { name: '?str', code: '?str' }, FORK],
    // A kept field under another type takes none of what the code that
    // writes it passes (#787). The code that reads `name` finds another type
    // (#774), so the fork of the read field is refused as well.
    ['a kept field retyped', { name: 'str' }, { name: 'int' }, 'breaking', 'breaking'],
    // Where the snapshot does not say whether a field is required, it does not say the values fit.
    ['a field more whose optionality is not recorded', { name: 'str' }, { name: 'str', code: '~str' }, 'breaking'],
    ['a kept field whose optionality the new type does not record', { name: 'str' }, { name: '~str' }, 'breaking'],
    ['a kept field whose optionality the old type does not record', { name: '~str' }, { name: 'str' }, 'breaking'],
    ['no field records its optionality (two older snapshots)', { name: '~str' }, { name: '~str' }, 'breaking'],
  ])('%s', (_title, oldFields, newFields, supplied, read = FORK) => {
    const old = model('Owner', oldFields);
    expect(linesOf(forkPair(old, [...old, ...model('OwnerB', newFields)]))).toEqual([supplied, read]);
    // The same as a rename: `Owner` is gone.
    expect(linesOf(forkPair(old, model('OwnerB', newFields)))).toEqual([supplied === FORK ? RENAME : supplied, RENAME]);
  });

  it('reads the same in every language whose values are accepted by their declared type', () => {
    const required = forkPair(OLD_OWNER, [...OLD_OWNER, ...model('OwnerB', { name: 'str', code: 'str' })]);
    const optional = forkPair(OLD_OWNER, [...OLD_OWNER, ...model('OwnerB', { name: 'str', code: '?str' })]);
    const others = ALL_LANGUAGE_IDS.filter((language) => language !== 'node');
    expect(others).toHaveLength(9);
    for (const language of others) {
      expect(getDefaultPolicy(language).parameterTypesAreStructural, language).toBe(false);
      expect(linesOf(required, language), language).toEqual(['breaking', FORK]);
      expect(linesOf(optional, language), language).toEqual([FORK, FORK]);
    }
  });

  it('does not take a type the snapshot lists no fields for to accept the old values', () => {
    const fits = { name: 'str', code: '?str' };
    // A class: its properties carry no optionality.
    const classB = [
      sym('OwnerB', 'service_accessor'),
      sym('OwnerB.name', 'property', { ownerFqName: 'OwnerB', typeRef: { name: 'str' } }),
    ];
    expect(linesOf(forkPair(OLD_OWNER, [...OLD_OWNER, ...classB]))).toEqual(['breaking', FORK]);
    // A type whose symbol carries no `extends`: a snapshot written before the key.
    const older = (name: string, fields: Record<string, string>) =>
      model(name, fields).map(({ extends: _extends, ...rest }) => rest as CompatSymbol);
    expect(linesOf(forkPair(OLD_OWNER, [...OLD_OWNER, ...older('OwnerB', fits)]))).toEqual(['breaking', FORK]);
    expect(linesOf(forkPair(older('Owner', { name: 'str' }), [...OLD_OWNER, ...model('OwnerB', fits)]))).toEqual([
      'breaking',
      FORK,
    ]);
    // A field that is no `field` symbol.
    const withProperty = [
      ...model('OwnerB', fits),
      sym('OwnerB.extra', 'property', { ownerFqName: 'OwnerB', typeRef: { name: 'str' } }),
    ];
    expect(linesOf(forkPair(OLD_OWNER, [...OLD_OWNER, ...withProperty]))).toEqual(['breaking', FORK]);
  });

  it('counts the fields a type inherits, and has no answer for a supertype the snapshot does not record', () => {
    const base = (code: string) => model('Coded', { code });
    const sub = model('OwnerB', { name: 'str' }, { extends: ['Coded'] });
    // The fork rule compares the fields listed under each type, and `code` is listed under `Coded`.
    expect(linesOf(forkPair(OLD_OWNER, [...OLD_OWNER, ...base('str'), ...sub]))).toEqual(['breaking', FORK]);
    expect(linesOf(forkPair(OLD_OWNER, [...OLD_OWNER, ...base('?str'), ...sub]))).toEqual([FORK, FORK]);
    expect(linesOf(forkPair(OLD_OWNER, [...OLD_OWNER, ...sub]))).toEqual(['breaking', FORK]);
    const instantiated = model('OwnerB', { name: 'str' }, { extends: ['Partial[Coded]'] });
    expect(linesOf(forkPair(OLD_OWNER, [...OLD_OWNER, ...base('?str'), ...instantiated]))).toEqual(['breaking', FORK]);
  });

  it('asks a model the two types hold under different names the same question, and each pair once', () => {
    const owner = [...model('Home', { city: 'str' }), ...model('Owner', { name: 'str', home: 'Home' })];
    const nested = (homeB: CompatSymbol[], home = 'HomeB') =>
      linesOf(forkPair(owner, [...owner, ...homeB, ...model('OwnerB', { name: 'str', home: { type: home } })]));
    expect(nested(model('HomeB', { city: 'str' }))).toEqual([FORK, FORK]);
    expect(nested(model('HomeB', { city: 'str', zip: '?str' }))).toEqual([FORK, FORK]);
    expect(nested(model('HomeB', { city: 'str', zip: 'str' }))).toEqual(['breaking', FORK]);
    // A reader of `keeper.home.city` finds no `city` (#774).
    expect(nested(model('HomeB', { zip: '?str' }))).toEqual(['breaking', 'breaking']);
    // The name is read through a spelling. The reader of `keeper.home` finds
    // a value that may be `None`, and a list, where it had a `Home` (#774).
    expect(nested(model('HomeB', { city: 'str', zip: 'str' }), 'Optional[HomeB]')).toEqual(['breaking', 'breaking']);
    // A list takes no `Home` a writer passed where one value was asked for (#787).
    expect(nested(model('HomeB', { city: 'str', zip: '?str' }), 'list[HomeB]')).toEqual(['breaking', 'breaking']);
    // A type the snapshot lists no fields for is not taken to ask for no more.
    expect(nested(model('HomeB', { city: '~str' }))).toEqual(['breaking', FORK]);
    // Nor to hand a reader what `Home` did (#774).
    expect(nested([sym('HomeB', 'service_accessor')])).toEqual(['breaking', 'breaking']);
    expect(nested([], 'str')).toEqual(['breaking', 'breaking']);
    // One name on both sides is one type: what changed of it is reported on its own lines.
    expect(nested([], 'Home')).toEqual([FORK, FORK]);

    // Two types that refer to themselves, and to one nested pair twice.
    const tree = (name: string, more: Record<string, string> = {}) =>
      model(name, { label: 'str', children: `list[${name}]`, parent: `?${name}`, ...more });
    const trees = (more: Record<string, string>) =>
      linesOf(forkPair(tree('Owner'), [...tree('Owner'), ...tree('OwnerB', more)]));
    expect(trees({})).toEqual([FORK, FORK]);
    expect(trees({ depth: '?int' })).toEqual([FORK, FORK]);
    expect(trees({ depth: 'int' })).toEqual(['breaking', FORK]);
    // `A.b: B`, `B.a: A` against `A2.b: B2`, `B2.a: A2`: the pair comes back to itself through the other.
    const mutual = (extra: Record<string, string>) => {
      const old = [...model('Owner', { name: 'str', pet: 'Animal' }), ...model('Animal', { owner: '?Owner' })];
      return linesOf(
        forkPair(old, [
          ...old,
          ...model('OwnerB', { name: 'str', pet: 'AnimalB' }),
          ...model('AnimalB', { owner: '?OwnerB', ...extra }),
        ]),
      );
    };
    expect(mutual({})).toEqual([FORK, FORK]);
    expect(mutual({ tag: 'str' })).toEqual(['breaking', FORK]);
  });

  it('asks two enums nested in the two types for their values, and compares two texts that name no type of the SDK', () => {
    const owner = [...enumOf('Kind', ['a', 'b']), ...model('Owner', { name: 'str', kind: 'Kind' })];
    const nested = (kindB: CompatSymbol[], kind = 'KindB') =>
      linesOf(forkPair(owner, [...owner, ...kindB, ...model('OwnerB', { name: 'str', kind })]));
    // The read `Pet.keeper` is not asked for values (#774): to the code that
    // reads `keeper.kind`, two enums of different names are two types.
    expect(nested(enumOf('KindB', ['a', 'b', 'c']))).toEqual([FORK, 'breaking']);
    expect(nested(enumOf('KindB', ['a']))).toEqual(['breaking', 'breaking']);
    expect(nested([], 'str')).toEqual(['breaking', 'breaking']);
    const plain = model('Owner', { name: 'str', tags: 'List[str]' });
    const respelled = model('OwnerB', { name: 'int', tags: 'list[str] | None' });
    // An `int` takes no `str` the code that supplies the field passes (#787);
    // its reader finds an `int` and a list that may be `None` (#774).
    expect(linesOf(forkPair(plain, [...plain, ...respelled]))).toEqual(['breaking', 'breaking']);
  });

  it('asks a declared subtype on a field callers supply before it is credited, and cannot tell where the fork cannot', () => {
    // `OwnerB` extends `Owner` and both snapshots declare it: no fork, no rename, the declared-subtype rule alone.
    const pair = (owner: CompatSymbol[], ownerB: CompatSymbol[], language: LanguageId, policy = {}) =>
      linesOf(forkPair([...owner, ...ownerB], [...owner, ...ownerB]), language, policy);
    const sub = (fields: Record<string, string>, extra: Partial<CompatSymbol> = {}) =>
      model('OwnerB', fields, { extends: ['Owner'], ...extra });
    for (const language of ALL_LANGUAGE_IDS.filter((id) => id !== 'node')) {
      // The fields are the subtype's own and the ones it inherits.
      expect(pair(OLD_OWNER, sub({ code: '?str' }), language), language).toEqual([SUBTYPE, SUBTYPE]);
      expect(pair(OLD_OWNER, sub({}), language), language).toEqual([SUBTYPE, SUBTYPE]);
      expect(pair(OLD_OWNER, sub({ code: 'str' }), language), language).toEqual(['breaking', SUBTYPE]);
      // An inherited field the subtype requires where `Owner` let callers leave it out.
      const lenient = model('Owner', { name: '?str' });
      expect(pair(lenient, sub({ name: 'str' }), language), language).toEqual(['breaking', SUBTYPE]);
      // Where the snapshot does not say what either type requires, the writer's half has no answer.
      expect(pair(OLD_OWNER, sub({ code: '~str' }), language), language).toEqual(['breaking', SUBTYPE]);
      expect(pair(model('Owner', { name: '~str' }), sub({ code: '?str' }), language), language).toEqual([
        'breaking',
        SUBTYPE,
      ]);
    }
    // No hint in the policy: the question has no answer, and the reader's half is credited as before.
    const unstated = { parameterTypesAreStructural: undefined };
    expect(pair(OLD_OWNER, sub({ code: '?str' }), 'python', unstated)).toEqual(['breaking', SUBTYPE]);
    // By shape, the two types have to say their fields are all a value carries.
    expect(pair(OLD_OWNER, sub({ code: '?str' }), 'node')).toEqual(['breaking', SUBTYPE]);
    const whole = { hasUnlistedMembers: false };
    const shaped = model('Owner', { name: 'str' }, whole);
    expect(pair(shaped, sub({ code: '?str' }, whole), 'node')).toEqual([SUBTYPE, SUBTYPE]);
    expect(pair(shaped, sub({ code: 'str' }, whole), 'node')).toEqual(['breaking', SUBTYPE]);
    // And an inherited field the subtype narrows is refused by shape, as one it gives another type is by what the type requires (#787).
    expect(pair(shaped, sub({ name: '"Rex"' }, whole), 'node')).toEqual(['breaking', SUBTYPE]);
    expect(pair(OLD_OWNER, sub({ name: 'int' }), 'python')).toEqual(['breaking', SUBTYPE]);
  });

  it('reads the two names through the optional spellings, and asks beside what #765 asks of them', () => {
    const optional = [...OLD_OWNER, ...model('OwnerB', { name: 'str', code: '?str' })];
    const required = [...OLD_OWNER, ...model('OwnerB', { name: 'str', code: 'str' })];
    const spellings: [string, string][] = [
      ['Optional[Owner]', 'Optional[OwnerB]'],
      ['Optional[Owner]', 'OwnerB | None'],
      ['Owner | None', 'OwnerB | None'],
      ['?Owner', '?OwnerB'],
      ['?Owner', 'OwnerB|null'],
      ['Owner | undefined', 'OwnerB | undefined'],
      ['*Owner', '*OwnerB'],
      ['Owner?', 'OwnerB?'],
      ['Option<Owner>', 'Option<OwnerB>'],
      ['list[Owner]', 'list[OwnerB]'],
      ['list[Optional[Owner]]', 'list[OwnerB | None]'],
    ];
    for (const [oldText, newText] of spellings) {
      const texts = { oldText, newText };
      expect(linesOf(forkPair(OLD_OWNER, optional, texts)), `${oldText} → ${newText}`).toEqual([FORK, FORK]);
      expect(linesOf(forkPair(OLD_OWNER, required, texts)), `${oldText} → ${newText}`).toEqual(['breaking', FORK]);
    }
    // A spelling on one side only: breaking for reader and writer, whatever the new type requires (#765).
    for (const [oldText, newText] of [
      ['Owner', 'Optional[OwnerB]'],
      ['Owner | None', 'OwnerB'],
      ['?Owner', 'OwnerB'],
    ]) {
      expect(linesOf(forkPair(OLD_OWNER, optional, { oldText, newText })), `${oldText} → ${newText}`).toEqual([
        'breaking',
        'breaking',
      ]);
    }
  });

  it('asks nothing of a field callers only read: a part that leaves the field out, a type nothing takes', () => {
    const newOwner = [...OLD_OWNER, ...model('OwnerB', { name: 'str', code: 'str' })];
    const line = (parameter: string | undefined) => {
      const users = (text: string) => [
        ...model('Options', { owner: text, note: 'str' }),
        PETS,
        ...method('create', parameter),
      ];
      const diff = diffSnapshots(
        snapshot('node', [...OLD_OWNER, ...users('Owner')]),
        snapshot('node', [...newOwner, ...users('OwnerB')]),
      );
      return lineOf(diff, 'Options.owner');
    };
    expect(line('Options')).toBe('breaking');
    expect(line('Partial<Options>')).toBe('breaking');
    expect(line("Pick<Options, 'owner'>")).toBe('breaking');
    expect(line("Omit<Options, 'note'>")).toBe('breaking');
    expect(line("Omit<Options, 'owner'>")).toBe(FORK);
    expect(line("Pick<Options, 'note'>")).toBe(FORK);
    expect(line(undefined)).toBe(FORK);
  });

  it('asks a property of a class a callable takes as it asks a field', () => {
    const users = (text: string) => [
      sym('Options', 'service_accessor'),
      sym('Options.owner', 'property', { ownerFqName: 'Options', typeRef: { name: text } }),
      PETS,
      ...method('create', 'Options'),
    ];
    const line = (newFields: Record<string, string>) =>
      lineOf(
        diffSnapshots(
          snapshot('python', [...OLD_OWNER, ...users('Owner')]),
          snapshot('python', [...OLD_OWNER, ...model('OwnerB', newFields), ...users('OwnerB')]),
        ),
        'Options.owner',
      );
    expect(line({ name: 'str', code: 'str' })).toBe('breaking');
    expect(line({ name: 'str', code: '?str' })).toBe(FORK);
  });

  it('settles each pair of type texts on its own', () => {
    // Two fields of one type, between the same two names and under different texts.
    const users = (one: string, many: string) => [
      ...model('Options', { owner: one, owners: many }),
      PETS,
      ...method('create', 'Options'),
    ];
    const shaped = (name: string, fields: Record<string, string>) => model(name, fields, { hasUnlistedMembers: false });
    const owner = shaped('Owner', { name: 'string' });
    const diff = diffSnapshots(
      snapshot('node', [...owner, ...users('Owner', 'Owner[]')]),
      snapshot('node', [
        ...owner,
        ...shaped('OwnerB', { name: 'string', code: '?string' }),
        ...users('OwnerB', 'OwnerB'),
      ]),
    );
    expect(lineOf(diff, 'Options.owner')).toBe(FORK);
    // `Owner[]` → `OwnerB`: the fork rule reads the name through the array, a caller passes a list.
    expect(lineOf(diff, 'Options.owners')).toBe('breaking');
  });

  it('reads the policy the diff runs under: no hint is no answer, and `true` asks for the shape', () => {
    const optional = forkPair(OLD_OWNER, [...OLD_OWNER, ...model('OwnerB', { name: 'str', code: '?str' })]);
    expect(linesOf(optional, 'python')).toEqual([FORK, FORK]);
    expect(linesOf(optional, 'python', { parameterTypesAreStructural: undefined })).toEqual(['breaking', FORK]);
    // These types do not say that their fields are all a value carries, which the shape rule asks.
    expect(linesOf(optional, 'python', { parameterTypesAreStructural: true })).toEqual(['breaking', FORK]);
    const whole = (name: string, fields: Record<string, string>) => model(name, fields, { hasUnlistedMembers: false });
    const shaped = forkPair(whole('Owner', { name: 'str' }), [
      ...whole('Owner', { name: 'str' }),
      ...whole('OwnerB', { name: 'str', code: '?str' }),
    ]);
    expect(linesOf(shaped, 'python', { parameterTypesAreStructural: true })).toEqual([FORK, FORK]);
    // A kept field's type is weighed under either rule (#787).
    const retyped = forkPair(whole('Owner', { name: 'str' }), [
      ...whole('Owner', { name: 'str' }),
      ...whole('OwnerB', { name: 'int' }),
    ]);
    // The read `Pet.keeper` is refused under either (#774): its reader finds an `int`.
    expect(linesOf(retyped, 'python', { parameterTypesAreStructural: true })).toEqual(['breaking', 'breaking']);
    expect(linesOf(retyped, 'python')).toEqual(['breaking', 'breaking']);
  });

  it('reads the old type from the whole baseline where the compared one is a part of it', () => {
    // The scope leaves `Owner.ownerId` out of the compared baseline; callers supply it today.
    const whole = model('Owner', { name: 'str', ownerId: 'str' });
    const scoped = whole.filter((symbol) => symbol.fqName !== 'Owner.ownerId');
    const newOwner = model('OwnerB', { name: 'str', ownerId: 'str' });
    const [, candidate] = forkPair(scoped, [...scoped, ...newOwner]);
    const [scopedBaseline] = forkPair(scoped, []);
    const [wholeBaseline] = forkPair(whole, []);
    const diff = diffSnapshots(snapshot('python', scopedBaseline), snapshot('python', candidate), undefined, {
      unscopedBaseline: snapshot('python', wholeBaseline),
    });
    expect(lineOf(diff, 'Options.owner')).toBe(FORK);
    // Without the whole baseline, `ownerId` reads as a field `Owner` did not have.
    expect(linesOf([scopedBaseline, candidate])[0]).toBe('breaking');
  });
});

describe('#771 an enum on a field callers supply: the values it keeps', () => {
  /** `Options.status` supplied, `Pet.status` read, both retyped from `Status` to `StatusB`. */
  const users = (text: string) => [
    ...model('Options', { status: text }),
    ...model('Pet', { id: 'string', status: text }),
    PETS,
    ...method('create', 'Options', 'Pet'),
  ];
  const lines = (diff: CompatDiffResult) => [lineOf(diff, 'Options.status'), lineOf(diff, 'Pet.status')];

  it.each(['node', 'dotnet', 'python'] as const)('keeps the downgrade of a renamed enum, in %s', (language) => {
    const diff = diffSnapshots(
      snapshot(language, [...enumOf('Status', ['active', 'gone']), ...users('Status')]),
      snapshot(language, [...enumOf('StatusB', ['active', 'gone']), ...users('StatusB')]),
    );
    expect(lines(diff)).toEqual([RENAME, RENAME]);
  });

  it.each(['node', 'dotnet', 'python'] as const)(
    'refuses an enum that lost a value, where a renamed parent carries the pair, in %s',
    (language) => {
      // `Key` → `OrgKey` carries `Status` → `StatusB`, which no enum rename records: the values differ.
      const pair = (newValues: string[]) =>
        diffSnapshots(
          snapshot(language, [
            ...enumOf('Status', ['active', 'gone']),
            ...enumOf('StatusB', newValues),
            ...model('Key', { id: 'string', status: 'Status' }),
            ...users('Status'),
          ]),
          snapshot(language, [
            ...enumOf('Status', ['active', 'gone']),
            ...enumOf('StatusB', newValues),
            ...model('OrgKey', { id: 'string', status: 'StatusB' }),
            ...users('StatusB'),
          ]),
        );
      expect(lines(pair(['active', 'gone', 'new']))).toEqual([RENAME, RENAME]);
      expect(lines(pair(['active']))).toEqual(['breaking', RENAME]);
    },
  );

  it('does not take an object type for an enum that keeps the values', () => {
    const toModel = diffSnapshots(
      snapshot('python', [
        ...enumOf('Status', ['active']),
        ...model('StatusB', { value: 'str' }),
        ...model('Key', { id: 'string', status: 'Status' }),
        ...users('Status'),
      ]),
      snapshot('python', [
        ...enumOf('Status', ['active']),
        ...model('StatusB', { value: 'str' }),
        ...model('OrgKey', { id: 'string', status: 'StatusB' }),
        ...users('StatusB'),
      ]),
    );
    expect(lines(toModel)).toEqual(['breaking', RENAME]);
  });
});

// ---------------------------------------------------------------------------
// The question itself
// ---------------------------------------------------------------------------

describe('#771 takesSuppliedValues', () => {
  const types = (...symbols: CompatSymbol[][]) => declaredTypes(snapshot('node', symbols.flat()));
  const whole = (name: string, fields: Record<string, string>) => model(name, fields, { hasUnlistedMembers: false });
  const ask = (
    structural: unknown,
    newFields: Record<string, string>,
    { oldText = 'Owner', newText = 'OwnerB', listed = true } = {},
  ) => {
    const build = listed ? whole : model;
    return takesSuppliedValues(oldText, newText, {
      structural,
      baselineTypes: types(build('Owner', { name: 'string' })),
      candidateTypes: types(build('Owner', { name: 'string' }), build('OwnerB', newFields)),
    });
  };

  it('asks by shape where parameter types are structural', () => {
    expect(ask(true, { name: 'string' })).toBe(true);
    expect(ask(true, { name: 'string', code: '?string' })).toBe(true);
    expect(ask(true, { name: 'string', code: 'string' })).toBe(false);
    expect(ask(true, { name: 'number' })).toBe(false);
    expect(ask(true, { name: 'string | number' })).toBe(true);
    expect(ask(true, { code: '?string' })).toBe(false);
    expect(ask(true, { name: 'string' }, { oldText: 'Owner[]', newText: 'OwnerB[]' })).toBe(true);
    expect(ask(true, { name: 'string' }, { newText: 'OwnerB[]' })).toBe(false);
    expect(ask(true, { name: 'string' }, { newText: 'OwnerB | undefined' })).toBe(true);
    expect(ask(true, { name: 'string' }, { oldText: 'Owner | undefined' })).toBe(false);
    // A type that does not say its fields are all a value carries.
    expect(ask(true, { name: 'string' }, { listed: false })).toBe(false);
  });

  it('asks what the type requires of its builder where they are not', () => {
    expect(ask(false, { name: 'string' })).toBe(true);
    expect(ask(false, { name: 'string', code: '?string' })).toBe(true);
    expect(ask(false, { name: 'string', code: 'string' })).toBe(false);
    expect(ask(false, { name: '?string' })).toBe(true);
    expect(ask(false, { code: '?string' })).toBe(false);
    // A kept field under another type takes none of the old one's values (#787).
    expect(ask(false, { name: 'number' })).toBe(false);
    // Not weighed there: what stands around the name of the retype itself.
    expect(ask(false, { name: 'string' }, { newText: 'list[OwnerB]' })).toBe(true);
    expect(ask(false, { name: 'string' }, { listed: false })).toBe(true);
    expect(ask(false, { name: '~string' })).toBe(false);
  });

  it('has no answer but "no" without the hint, for a text that is no text, and for a type neither snapshot declares', () => {
    for (const structural of [undefined, null, 'true', 1, {}]) expect(ask(structural, { name: 'string' })).toBe(false);
    const context = { structural: false, baselineTypes: types(), candidateTypes: types() };
    for (const text of [undefined, null, 1, {}, []]) {
      expect(takesSuppliedValues(text, 'OwnerB', context)).toBe(false);
      expect(takesSuppliedValues('Owner', text, context)).toBe(false);
    }
    expect(takesSuppliedValues('Owner', 'OwnerB', context)).toBe(false);
    expect(takesSuppliedValues('', '', context)).toBe(false);
    expect(takesSuppliedValues('str', 'int', context)).toBe(false);
  });

  it('asks two enums for the values the old one had, under either rule and without one', () => {
    const enums = (structural: unknown, oldValues: (string | number)[], newValues: (string | number)[]) =>
      takesSuppliedValues('Status', 'StatusB', {
        structural,
        baselineTypes: types(enumOf('Status', oldValues)),
        candidateTypes: types(enumOf('StatusB', newValues)),
      });
    for (const structural of [true, false, undefined]) {
      expect(enums(structural, ['a', 'b'], ['a', 'b'])).toBe(true);
      expect(enums(structural, ['a', 'b'], ['b', 'a', 'c'])).toBe(true);
      expect(enums(structural, ['a', 'b'], ['a'])).toBe(false);
      // As the enum rename rule compares them: by their text.
      expect(enums(structural, [1, 2], ['1', '2'])).toBe(true);
      expect(enums(structural, [], ['a'])).toBe(false);
      expect(enums(structural, ['a'], [])).toBe(false);
    }
    const context = (structural: unknown) => ({
      structural,
      baselineTypes: types(enumOf('Status', ['a']), model('Owner', { name: 'string' })),
      candidateTypes: types(enumOf('StatusB', ['a']), model('OwnerB', { name: 'string' })),
    });
    for (const structural of [true, false]) {
      expect(takesSuppliedValues('Status', 'OwnerB', context(structural))).toBe(false);
      expect(takesSuppliedValues('Owner', 'StatusB', context(structural))).toBe(false);
      expect(takesSuppliedValues('Status[]', '?StatusB', context(structural))).toBe(true);
    }
  });
});

describe('#771 listedMembers: the fields a type lists, whether or not a value may carry more', () => {
  const types = (...symbols: CompatSymbol[][]) => declaredTypes(snapshot('python', symbols.flat()));
  const members = (...symbols: CompatSymbol[][]) => {
    const read = listedMembers(types(...symbols), 'Owner');
    return read && Object.fromEntries([...read].map(([name, member]) => [name, member.optional]));
  };

  it('answers for a type that does not say its fields are all a value carries, where `recordedMembers` does not', () => {
    const owner = model('Owner', { name: 'str', nick: '?str' });
    expect(members(owner)).toEqual({ name: false, nick: true });
    expect(recordedMembers(types(owner), 'Owner')).toBeUndefined();
    for (const hasUnlistedMembers of [true, false]) {
      expect(members(model('Owner', { name: 'str' }, { hasUnlistedMembers }))).toEqual({ name: false });
    }
  });

  it('reads the members a type inherits, each type of a chain once', () => {
    const base = model('Base', { id: 'str', name: '?str' }, { extends: ['Owner'] });
    expect(members(model('Owner', { name: 'str' }, { extends: ['Base'] }), base)).toEqual({ name: false, id: false });
  });

  it('has no answer where one member does not say whether it is required, on the type or on one it extends', () => {
    expect(members(model('Owner', { name: '~str' }))).toBeUndefined();
    expect(
      members(model('Owner', { name: 'str' }, { extends: ['Base'] }), model('Base', { id: '~str' })),
    ).toBeUndefined();
    expect(members(model('Owner', { name: 'str' }, { extends: ['Base'] }))).toBeUndefined();
    expect(members(model('Owner', { name: 'str' }, { extends: ['Partial[Base]'] }))).toBeUndefined();
    expect(members([sym('Owner', 'service_accessor')])).toBeUndefined();
    expect(members([sym('Owner', 'alias')])).toBeUndefined();
    expect(members(enumOf('Owner', ['a']))).toBeUndefined();
    expect(members()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Every value kind at the keys the question reads
// ---------------------------------------------------------------------------

describe('#771 a snapshot that holds something else where the question reads', () => {
  const KINDS: unknown[] = [undefined, null, true, false, 0, 1, '', 'x', [], ['x'], {}, { name: 'x' }];

  it.each(['node', 'python'] as const)('never throws, and credits only a well-formed record, in %s', (language) => {
    const shaped = language === 'node' ? { hasUnlistedMembers: false } : {};
    const owner = model('Owner', { name: 'str' }, shaped);
    const pair = (change: (symbols: CompatSymbol[]) => CompatSymbol[], policy: Partial<CompatPolicyHints> = {}) => {
      const [oldSymbols, newSymbols] = forkPair(owner, [
        ...owner,
        ...model('OwnerB', { name: 'str', code: '?str' }, shaped),
      ]);
      return linesOf([change(oldSymbols), change(newSymbols)], language, policy);
    };
    const set = (fqName: string, key: string, value: unknown) => (symbols: CompatSymbol[]) =>
      symbols.map((symbol) => (symbol.fqName === fqName ? ({ ...symbol, [key]: value } as CompatSymbol) : symbol));
    expect(pair((symbols) => symbols)).toEqual([FORK, FORK]);
    const sites: [string, string][] = [
      ['OwnerB.code', 'optional'],
      ['OwnerB.name', 'optional'],
      ['Owner.name', 'optional'],
      ['OwnerB', 'extends'],
      ['Owner', 'extends'],
      ['OwnerB', 'hasUnlistedMembers'],
      ['OwnerB.code', 'typeRef'],
      ['OwnerB.code', 'resolvedType'],
      ['OwnerB', 'aliasOf'],
      ['OwnerB', 'typeParameters'],
    ];
    for (const [fqName, key] of sites) {
      for (const kind of KINDS) {
        const lines = pair(set(fqName, key, kind));
        // The field callers only read is never asked what a writer is. What
        // its reader finds (#774) changes in one row: the kept `name` turns
        // optional, where that reads as a value that is missing.
        const leftOut = language === 'node' && fqName === 'OwnerB.name' && key === 'optional' && kind === true;
        expect(lines[1], `${fqName}.${key} = ${JSON.stringify(kind)}`).toBe(leftOut ? 'breaking' : FORK);
        expect(['breaking', FORK], `${fqName}.${key} = ${JSON.stringify(kind)}`).toContain(lines[0]);
      }
    }
    for (const kind of KINDS) {
      const lines = pair((symbols) => symbols, { parameterTypesAreStructural: kind as boolean });
      // These node types say their fields are all a value carries, so either
      // rule credits them; the Python ones do not, so only its own rule does.
      const credited = language === 'node' ? typeof kind === 'boolean' : kind === false;
      expect(lines, `policy = ${JSON.stringify(kind)}`).toEqual([credited ? FORK : 'breaking', FORK]);
    }
  });

  it('never throws on an enum member whose value is no value', () => {
    for (const kind of KINDS) {
      const broken = (name: string) =>
        enumOf(name, ['a', 'b']).map((symbol) =>
          symbol.fqName === `${name}.Mb` ? ({ ...symbol, value: kind } as CompatSymbol) : symbol,
        );
      const users = (text: string) => [...model('Options', { status: text }), PETS, ...method('create', 'Options')];
      const run = () =>
        diffSnapshots(
          snapshot('python', [...broken('Status'), ...users('Status')]),
          snapshot('python', [...broken('StatusB'), ...users('StatusB')]),
        );
      expect(run, JSON.stringify(kind)).not.toThrow();
    }
  });
});
