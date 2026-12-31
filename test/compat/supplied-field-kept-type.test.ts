import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import ts from 'typescript';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalUnionMembers, canonicalizePythonType } from '../../src/compat/classify.js';
import { severityMeetsThreshold } from '../../src/compat/config.js';
import { diffSnapshots } from '../../src/compat/differ.js';
import type { CompatDiffResult } from '../../src/compat/differ.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatSnapshot, CompatSymbol, LanguageId } from '../../src/compat/ir.js';
import { takesSuppliedValues } from '../../src/compat/parameter-types.js';
import type { CompatPolicyHints } from '../../src/compat/policy.js';
import { ALL_LANGUAGE_IDS, getDefaultPolicy } from '../../src/compat/policy.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import { declaredTypes } from '../../src/compat/type-graph.js';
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
 * #787: since #776, a field callers supply that is retyped to a new type
 * keeps the downgrade of a fork, a rename or a declared subtype only when
 * the new type takes what callers supply for the old one. Outside TypeScript
 * that question read a kept field for the type it names and nothing else, so
 * two names neither snapshot declares (`str` → `int`) were not weighed:
 * `CreatePetRequest.owner: Owner` → a new `OwnerRecord { name: int }` was
 * soft-risk with the fork hint, exit 0, while `OwnerRecord(name='Rex')` no
 * longer fits.
 *
 * A kept field now has to take every value of the old one: the same type to
 * the differ, a union with members more, or a model the two types hold under
 * another name that is asked the same in turn.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractors
// ---------------------------------------------------------------------------

type Files = Record<string, string>;
const roots: string[] = [];

function writeSdk(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-787-'));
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

const FORK = 'soft-risk, fork hint';
const RENAME = 'soft-risk, rename hint';
const SUBTYPE = 'soft-risk, declared-subtype hint';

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

const pythonModels = createPythonExtractor({ modelBaseClasses: ['BaseModel'] });

const IMPORTS =
  'import typing\nimport typing as t\nimport typing_extensions\nfrom typing import Annotated, Any, List, Literal, NotRequired, Optional, ReadOnly, Required, TypedDict, Union\nfrom typing import NotRequired as NR\n\nfrom pydantic import BaseModel\n\n\n';
const cls = (name: string, fields: string[], base = 'BaseModel') =>
  `class ${name}(${base}):\n${fields.map((field) => `    ${field}\n`).join('')}`;
const service = (...signatures: string[]) =>
  `class Pets:\n${signatures.map((signature) => `    ${signature}\n        ...\n`).join('\n')}`;
const mod = (...blocks: string[]): Files => ({
  'pets/__init__.py': IMPORTS + blocks.filter((block) => block !== '').join('\n\n'),
});
const CREATE = 'def create(self, request: CreatePetRequest) -> None:';
const GET = 'def get(self, pet_id: str) -> Pet:';

/** The issue's SDKs: `holder.owner: Owner` → a new `OwnerRecord`, the two with one field `name`. */
const issueFork = (before: string, after: string, holder = 'CreatePetRequest', signature = CREATE): [Files, Files] => [
  mod(cls('Owner', [`name: ${before}`]), cls(holder, ['owner: Owner']), service(signature)),
  mod(
    cls('Owner', [`name: ${before}`]),
    cls(holder, ['owner: OwnerRecord']),
    service(signature),
    cls('OwnerRecord', [`name: ${after}`]),
  ),
];

describe("#787 the issue's SDKs: a field callers supply, retyped to a fork that keeps `name: str` as `name: int`", () => {
  it('is breaking, without the fork hint, and `compat-diff` exits 1', async () => {
    const { report, exitCode: exit } = await compatDiff(pythonExtractor, ...issueFork('str', 'int'));
    expect(report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 0 soft-risk, 2 additive

        Breaking:
          [field_type_changed] CreatePetRequest.owner — Type changed for \`CreatePetRequest.owner\` from \`Owner\` to \`OwnerRecord\`

        Additive: 2 new symbol(s)"
    `);
    expect(exit).toBe(1);
  });

  it('stays breaking on a field callers read, and in TypeScript on a field callers supply', async () => {
    const returned = await compatDiff(pythonExtractor, ...issueFork('str', 'int', 'Pet', GET));
    expect([lineOf(returned.diff, 'Pet.owner'), returned.exitCode]).toEqual(['breaking', 1]);
    const sdk = (owner: string, more = ''): Files => ({
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true }, include: ['src'] }),
      'src/index.ts': `export interface Owner { name: string }\n${more}export interface CreatePetOptions { owner: ${owner} }\n\nexport declare class Pets {\n  create(options: CreatePetOptions): Promise<void>;\n}\n`,
    });
    const node = await compatDiff(
      nodeExtractor,
      sdk('Owner'),
      sdk('OwnerRecord', 'export interface OwnerRecord { name: number }\n'),
    );
    expect([lineOf(node.diff, 'CreatePetOptions.owner'), node.exitCode]).toEqual(['breaking', 1]);
  });

  it.each([
    ['Optional[str]', 'str | None'],
    ['List[str]', 'list[str]'],
    ['str | int', 'int | str'],
  ])('keeps the downgrade of a kept field that is only spelled differently: `%s` → `%s`', async (before, after) => {
    const supplied = await compatDiff(pythonExtractor, ...issueFork(before, after));
    expect([lineOf(supplied.diff, 'CreatePetRequest.owner'), supplied.exitCode]).toEqual([FORK, 0]);
    const returned = await compatDiff(pythonExtractor, ...issueFork(before, after, 'Pet', GET));
    expect([lineOf(returned.diff, 'Pet.owner'), returned.exitCode]).toEqual([FORK, 0]);
  });

  it('is breaking for a rename and for a declared subclass as well: the question is asked before all three', async () => {
    const users = (owner: string) => cls('CreatePetRequest', [`owner: ${owner}`]) + '\n\n' + service(CREATE);
    const owner = (name: string) => cls('Owner', [`name: ${name}`]);
    const line = async (extractor: Extractor, oldTypes: string, newTypes: string) => {
      const { diff } = await compatDiff(extractor, mod(oldTypes, users('Owner')), mod(newTypes, users('OwnerRecord')));
      return lineOf(diff, 'CreatePetRequest.owner');
    };
    // `Owner` is gone: the retype matches a recorded rename.
    const renamed = (name: string) => cls('OwnerRecord', [`name: ${name}`]);
    expect(await line(pythonExtractor, owner('str'), renamed('int'))).toBe('breaking');
    expect(await line(pythonExtractor, owner('str'), renamed('str'))).toBe(RENAME);
    expect(await line(pythonExtractor, owner('str'), renamed('str | None'))).toBe(RENAME);
    // `class OwnerRecord(Owner)` redeclares `name`: declared by both SDKs, and new in the candidate.
    const subclass = (name: string) => `${owner('str')}\n\n${cls('OwnerRecord', [`name: ${name}`], 'Owner')}`;
    for (const [name, both, added] of [
      ['int', 'breaking', 'breaking'],
      ['str', SUBTYPE, FORK],
      ['str | None', SUBTYPE, FORK],
    ]) {
      expect(await line(pythonModels, subclass(name), subclass(name)), `both: ${name}`).toBe(both);
      expect(await line(pythonModels, owner('str'), subclass(name)), `added: ${name}`).toBe(added);
      // Without `modelBaseClasses` the new subclass is a fork like any other.
      expect(await line(pythonExtractor, owner('str'), subclass(name)), `default: ${name}`).toBe(added);
    }
  });
});

// ---------------------------------------------------------------------------
// The rule, one row per kept field: one SDK pair holds them all
// ---------------------------------------------------------------------------

interface Row {
  title: string;
  /** The kept field's declaration in `Owner$`, and in `OwnerRecord$`. */
  old: string;
  new: string;
  /** Declarations beside the two types, `[old side, new side]`; `$` is the row's number. */
  more?: [string, string];
  /** The line of the field callers supply (`Req$.owner`), and of the one they read (`Pet$.keeper`). */
  supplied: string;
  read: string;
}

const HOME = cls('Home$', ['street: str']);
const nested = (...fields: string[]): [string, string] => [HOME, `${HOME}\n\n${cls('HomeB$', fields)}`];
const OPTIONAL_ZIP = nested('street: str', 'zip: str | None = None');
const REQUIRED_ZIP = nested('street: str', 'zip: str');

const ROWS: Row[] = [
  { title: 'the same type', old: 'n: str', new: 'n: str', supplied: FORK, read: FORK },
  { title: 'another type', old: 'n: str', new: 'n: int', supplied: 'breaking', read: 'breaking' },
  // A wider type takes every value callers supply. Its reader finds values it did not handle (#774).
  { title: 'a member more', old: 'n: str', new: 'n: str | int', supplied: FORK, read: 'breaking' },
  { title: 'two members more', old: 'n: str', new: 'n: str | int | None', supplied: FORK, read: 'breaking' },
  { title: 'may be None', old: 'n: str', new: 'n: Optional[str]', supplied: FORK, read: 'breaking' },
  {
    title: 'may be None, and may be left out',
    old: 'n: str',
    new: 'n: str | None = None',
    supplied: FORK,
    read: 'breaking',
  },
  {
    title: 'a member more, respelled',
    old: 'n: Union[str, int]',
    new: 'n: Optional[int | str]',
    supplied: FORK,
    read: 'breaking',
  },
  { title: 'a member less', old: 'n: str | int', new: 'n: str', supplied: 'breaking', read: 'breaking' },
  { title: 'may no longer be None', old: 'n: Optional[str]', new: 'n: str', supplied: 'breaking', read: 'breaking' },
  { title: 'a member replaced', old: 'n: str | int', new: 'n: str | float', supplied: 'breaking', read: 'breaking' },
  { title: 'None replaced', old: 'n: str | None', new: 'n: str | int', supplied: 'breaking', read: 'breaking' },
  { title: 'reordered', old: 'n: str | int', new: 'n: int | str', supplied: FORK, read: FORK },
  { title: 'Optional respelled', old: 'n: Optional[str]', new: 'n: str | None', supplied: FORK, read: FORK },
  { title: 'a list respelled', old: 'n: List[str]', new: 'n: list[str]', supplied: FORK, read: FORK },
  { title: 'a quoted name', old: 'n: "Tag"', new: 'n: Tag', supplied: FORK, read: FORK },
  // A `Literal` of several values is the union of the `Literal`s of each (PEP 586).
  {
    title: 'a Literal with a value more',
    old: 'n: Literal["a"]',
    new: 'n: Literal["a", "b"]',
    supplied: FORK,
    read: 'breaking',
  },
  {
    title: 'a Literal with a value more, beside None',
    old: 'n: Literal["a"] | None',
    new: 'n: Optional[Literal["b", "a"]]',
    supplied: FORK,
    read: 'breaking',
  },
  {
    title: 'a union of Literals written as one',
    old: 'n: Literal["a"] | Literal["b"]',
    new: 'n: Literal["b", "a"]',
    supplied: FORK,
    read: 'breaking',
  },
  {
    title: 'a Literal with a value less',
    old: 'n: Literal["a", "b"]',
    new: 'n: Literal["a"]',
    supplied: 'breaking',
    read: 'breaking',
  },
  {
    title: 'a Literal with a value replaced',
    old: 'n: Literal["a", "b"]',
    new: 'n: Literal["a", "c"]',
    supplied: 'breaking',
    read: 'breaking',
  },
  { title: 'a Literal to its type', old: 'n: Literal["a"]', new: 'n: str', supplied: 'breaking', read: 'breaking' },
  // Nothing is read of a type but its members.
  {
    title: 'a list where one value was passed',
    old: 'n: str',
    new: 'n: list[str]',
    supplied: 'breaking',
    read: 'breaking',
  },
  {
    title: 'wider inside a list',
    old: 'n: list[str]',
    new: 'n: list[str | int]',
    supplied: 'breaking',
    read: 'breaking',
  },
  {
    title: 'wider inside a dict',
    old: 'n: dict[str, str]',
    new: 'n: dict[str, str | None]',
    supplied: 'breaking',
    read: 'breaking',
  },
  {
    title: 'the arguments of a dict swapped',
    old: 'n: dict[str, int]',
    new: 'n: dict[int, str]',
    supplied: 'breaking',
    read: 'breaking',
  },
  { title: 'Any', old: 'n: str', new: 'n: Any', supplied: 'breaking', read: 'breaking' },
  { title: 'object', old: 'n: str', new: 'n: object', supplied: 'breaking', read: 'breaking' },
  { title: 'int to float', old: 'n: int', new: 'n: float', supplied: 'breaking', read: 'breaking' },
  // A model the two types hold under another name is asked the same in turn.
  {
    title: 'a nested model, an optional field more',
    old: 'n: Home$',
    new: 'n: HomeB$',
    more: OPTIONAL_ZIP,
    supplied: FORK,
    read: FORK,
  },
  {
    title: 'a nested model, a required field more',
    old: 'n: Home$',
    new: 'n: HomeB$',
    more: REQUIRED_ZIP,
    supplied: 'breaking',
    read: FORK,
  },
  {
    title: 'a nested model that may be None',
    old: 'n: Home$',
    new: 'n: Optional[HomeB$]',
    more: OPTIONAL_ZIP,
    supplied: FORK,
    read: 'breaking',
  },
  {
    title: 'a nested model that may be None, a required field more',
    old: 'n: Home$',
    new: 'n: Optional[HomeB$]',
    more: REQUIRED_ZIP,
    supplied: 'breaking',
    read: 'breaking',
  },
  {
    title: 'a nested model under a respelling',
    old: 'n: Optional[Home$]',
    new: 'n: HomeB$ | None',
    more: OPTIONAL_ZIP,
    supplied: FORK,
    read: FORK,
  },
  {
    title: 'a nested model in a list',
    old: 'n: List[Home$]',
    new: 'n: list[HomeB$]',
    more: OPTIONAL_ZIP,
    supplied: FORK,
    read: FORK,
  },
  {
    title: 'a nested model in a dict',
    old: 'n: dict[str, Home$]',
    new: 'n: dict[str, HomeB$]',
    more: OPTIONAL_ZIP,
    supplied: FORK,
    read: FORK,
  },
  {
    title: 'a nested model in a dict, a required field more',
    old: 'n: dict[str, Home$]',
    new: 'n: dict[str, HomeB$]',
    more: REQUIRED_ZIP,
    supplied: 'breaking',
    read: FORK,
  },
  {
    title: 'a nested model beside another member',
    old: 'n: Home$ | str',
    new: 'n: str | HomeB$',
    more: OPTIONAL_ZIP,
    supplied: FORK,
    read: FORK,
  },
  {
    title: 'a nested model beside another member, a required field more',
    old: 'n: Home$ | str',
    new: 'n: str | HomeB$',
    more: REQUIRED_ZIP,
    supplied: 'breaking',
    read: FORK,
  },
  {
    title: 'a nested model that keeps a field wider',
    old: 'n: Home$',
    new: 'n: HomeB$',
    more: nested('street: str | None'),
    supplied: FORK,
    read: 'breaking',
  },
  {
    title: 'a nested model that keeps a field under another type',
    old: 'n: Home$',
    new: 'n: HomeB$',
    more: nested('street: int'),
    supplied: 'breaking',
    read: 'breaking',
  },
  {
    title: 'a list of a nested model where one was passed',
    old: 'n: Home$',
    new: 'n: list[HomeB$]',
    more: OPTIONAL_ZIP,
    supplied: 'breaking',
    read: 'breaking',
  },
  // A name in a value is no name of a type: the SDK declares `Home$` and `HomeB$`, and the value changes.
  {
    title: 'a Literal whose value is the name of a nested model',
    old: 'n: Literal["Home$"]',
    new: 'n: Literal["HomeB$"]',
    more: OPTIONAL_ZIP,
    supplied: 'breaking',
    read: 'breaking',
  },
  {
    title: 'metadata of Annotated that is the name of a nested model',
    old: 'n: Annotated[str, "Home$"]',
    new: 'n: Annotated[str, "HomeB$"]',
    more: OPTIONAL_ZIP,
    supplied: 'breaking',
    read: 'breaking',
  },
  {
    title: 'a quoted forward reference to a nested model',
    old: 'n: "Home$"',
    new: 'n: "HomeB$"',
    more: OPTIONAL_ZIP,
    supplied: FORK,
    read: FORK,
  },
  {
    title: 'a nested model beside a Literal that keeps its value',
    old: 'n: Home$ | Literal["Home$"]',
    new: 'n: HomeB$ | Literal["Home$"]',
    more: OPTIONAL_ZIP,
    supplied: FORK,
    read: FORK,
  },
];

const numbered = (text: string, n: number) => text.replaceAll('$', String(n));
/** A row's kept field under a name of its own (`n: str` is `n7: str` in row 7), so that no two rows' types have one field set. */
const keptField = (declaration: string, n: number) => numbered(declaration, n).replace(/^n\b/, `n${n}`);

/**
 * One SDK pair for a list of rows. Row `n` has `Owner<n>` with the old field,
 * a new `OwnerRecord<n>` with the new one, `Req<n>.owner` that `create_<n>`
 * takes (supplied) and `Pet<n>.keeper` that `get_<n>` returns (read), both
 * retyped from `Owner<n>` to `OwnerRecord<n>`.
 */
function matrix(rows: Pick<Row, 'old' | 'new' | 'more'>[], base = 'BaseModel'): [Files, Files] {
  const side = (which: 0 | 1) =>
    rows.map((row, n) => {
      const owner = cls(`Owner${n}`, [keptField(row.old, n)], base);
      const record = cls(`OwnerRecord${n}`, [keptField(row.new, n)], base);
      const users = (type: string) =>
        `${cls(`Req${n}`, [`owner: ${type}${n}`], base)}\n\n${cls(`Pet${n}`, [`keeper: ${type}${n}`], base)}`;
      const more = numbered(row.more?.[which] ?? '', n);
      return [more, owner, which === 1 ? record : '', users(which === 0 ? 'Owner' : 'OwnerRecord')]
        .filter((block) => block !== '')
        .join('\n\n');
    });
  const pets = service(
    ...rows.flatMap((_, n) => [`def create_${n}(self, request: Req${n}) -> None:`, `def get_${n}(self) -> Pet${n}:`]),
  );
  return [mod(...side(0), pets), mod(...side(1), pets)];
}

describe('#787 the rule: a kept field has to take every value callers supply for the old one', () => {
  let table: Awaited<ReturnType<typeof compatDiff>>;

  beforeAll(async () => {
    table = await compatDiff(pythonExtractor, ...matrix(ROWS));
  });

  it.each(ROWS.map((row, n) => [row.title, row, n] as const))('%s', (_title, row, n) => {
    expect([lineOf(table.diff, `Req${n}.owner`), lineOf(table.diff, `Pet${n}.keeper`)]).toEqual([
      row.supplied,
      row.read,
    ]);
  });

  it('gives no hint to a retype it does not downgrade, and exits 1', () => {
    const refused = table.diff.changes.filter((change) => change.severity === 'breaking');
    expect(refused.length).toBeGreaterThan(20);
    expect(refused.filter((change) => change.remediation !== undefined)).toEqual([]);
    expect(table.exitCode).toBe(1);
  });

  it('says the same of the rename and of the declared subclass of each row', async () => {
    // The old type is gone (a rename), or the new one extends it (a declared subtype, on both sides).
    const users = (type: string, n: number) => cls(`Req${n}`, [`owner: ${type}${n}`]);
    const pets = service(...ROWS.map((_, n) => `def create_${n}(self, request: Req${n}) -> None:`));
    const pair = (shape: 'rename' | 'subclass'): [Files, Files] => {
      const side = (which: 0 | 1) =>
        ROWS.map((row, n) => {
          const owner = cls(`Owner${n}`, [keptField(row.old, n)]);
          const record = cls(
            `OwnerRecord${n}`,
            [keptField(row.new, n)],
            shape === 'subclass' ? `Owner${n}` : 'BaseModel',
          );
          const more = numbered(row.more?.[which] ?? '', n);
          const types = shape === 'subclass' ? [owner, record] : which === 0 ? [owner] : [record];
          return [more, ...types, users(which === 0 ? 'Owner' : 'OwnerRecord', n)]
            .filter((block) => block !== '')
            .join('\n\n');
        });
      return [mod(...side(0), pets), mod(...side(1), pets)];
    };
    const renamed = await compatDiff(pythonModels, ...pair('rename'));
    const subclassed = await compatDiff(pythonModels, ...pair('subclass'));
    for (const [n, row] of ROWS.entries()) {
      const kept = row.supplied === FORK;
      expect(lineOf(renamed.diff, `Req${n}.owner`), `rename: ${row.title}`).toBe(kept ? RENAME : 'breaking');
      expect(lineOf(subclassed.diff, `Req${n}.owner`), `subclass: ${row.title}`).toBe(kept ? SUBTYPE : 'breaking');
    }
  });

  it('is asked of a type both taken and returned beside what its reader is asked', async () => {
    const both = (before: string, after: string) => {
      const [oldFiles, newFiles] = issueFork(before, after);
      const returning = (files: Files): Files => ({
        'pets/__init__.py': files['pets/__init__.py'].replace(') -> None:', ') -> CreatePetRequest:'),
      });
      return compatDiff(pythonExtractor, returning(oldFiles), returning(newFiles));
    };
    const line = async (before: string, after: string) =>
      lineOf((await both(before, after)).diff, 'CreatePetRequest.owner');
    expect(await line('str', 'str')).toBe(FORK);
    expect(await line('Optional[str]', 'str | None')).toBe(FORK);
    // Wider: the writer's values fit, the reader's code does not (#774).
    expect(await line('str', 'str | int')).toBe('breaking');
    expect(await line('str', 'int')).toBe('breaking');
  });
});

// ---------------------------------------------------------------------------
// `NotRequired[...]` and `Required[...]` around a kept key of a `TypedDict`
// ---------------------------------------------------------------------------

describe('#787 a kept key of a `TypedDict`: what says if the key may be left out is no part of its type', () => {
  /** `Owner` with one key, forked to an `OwnerRecord` with the new key; `total` is each class's base. */
  const line = async (
    before: string,
    after: string,
    { oldBase = 'TypedDict', newBase = 'TypedDict', more = '' } = {},
  ) => {
    const users = (owner: string) =>
      `${cls('CreatePetRequest', [`owner: ${owner}`], 'TypedDict')}\n\n${service(CREATE)}`;
    const owner = cls('Owner', [`name: ${before}`], oldBase);
    const record = cls('OwnerRecord', [`name: ${after}`, ...(more ? [more] : [])], newBase);
    const { diff } = await compatDiff(
      pythonExtractor,
      mod(owner, users('Owner')),
      mod(owner, record, users('OwnerRecord')),
    );
    return lineOf(diff, 'CreatePetRequest.owner');
  };
  const TOTAL_FALSE = 'TypedDict, total=False';

  it.each<[string, string, string, string, { oldBase?: string; newBase?: string; more?: string }?]>([
    ['a key that may newly be left out', 'str', 'NotRequired[str]', FORK],
    ['a key that may be left out on both sides', 'NotRequired[str]', 'NotRequired[str]', FORK],
    ['the same, under another type', 'NotRequired[str]', 'NotRequired[int]', 'breaking'],
    ['the same, under a wider type', 'NotRequired[str]', 'NotRequired[str | None]', FORK],
    ['a key that may newly be left out, under a wider type', 'str', 'NotRequired[Optional[str]]', FORK],
    ['a key that may newly be left out, under another type', 'str', 'NotRequired[int]', 'breaking'],
    // The key is asked for where it could be left out: the new type requires more (#771).
    ['a key that may no longer be left out', 'NotRequired[str]', 'str', 'breaking'],
    // `Required[...]` in a class with `total=False`: required on both sides.
    ['Required under total=False', 'str', 'Required[str]', FORK, { newBase: TOTAL_FALSE, more: 'code: str' }],
    ['Required under total=False, another type', 'str', 'Required[int]', 'breaking', { newBase: TOTAL_FALSE }],
    ['Required under total=False, on the old side', 'Required[str]', 'str', FORK, { oldBase: TOTAL_FALSE }],
    ['Required to NotRequired', 'Required[str]', 'NotRequired[str]', FORK, { oldBase: TOTAL_FALSE }],
    ['NotRequired to Required', 'NotRequired[str]', 'Required[str]', 'breaking', { newBase: TOTAL_FALSE }],
    ['under `typing.`', 'str', 'typing.NotRequired[str]', FORK],
    ['under `typing_extensions.`', 'str', 'typing_extensions.NotRequired[str]', FORK],
    ['under `typing.`, another type', 'typing.NotRequired[str]', 'typing.NotRequired[int]', 'breaking'],
  ])('%s: `%s` → `%s`', async (_title, before, after, expected, options) => {
    expect(await line(before, after, options)).toBe(expected);
  });

  // The extractor reads the key's optionality through each of these (#786). The
  // differ reads the form only where it stands around the whole text, so the two
  // texts are compared as they are written: the same text is one type, and a
  // form on one side only is another type, which is the safe side.
  it.each([
    ['under ReadOnly', 'ReadOnly[str]', 'ReadOnly[NotRequired[str]]'],
    ['under Annotated', 'Annotated[str, "doc"]', 'Annotated[NotRequired[str], "doc"]'],
    ['in a quoted annotation', 'str', '"NotRequired[str]"'],
    ['under a module alias', 'str', 't.NotRequired[str]'],
    ['under an import alias', 'str', 'NR[str]'],
    ['in parentheses', 'str', '(NotRequired[str])'],
  ])(
    'does not read the form %s: `%s` → `%s` is breaking, and the same text on both sides is not',
    async (_title, before, after) => {
      expect(await line(before, after)).toBe('breaking');
      expect(await line(after, after)).toBe(FORK);
    },
  );

  it('leaves a key changed in place to the classifier, as it was', async () => {
    const sdk = (name: string) =>
      mod(
        cls('Owner', [`name: ${name}`], 'TypedDict'),
        cls('CreatePetRequest', ['owner: Owner'], 'TypedDict'),
        service(CREATE),
      );
    const { diff } = await compatDiff(pythonExtractor, sdk('str'), sdk('NotRequired[str]'));
    expect(diff.changes.map((change) => `${change.category} ${change.symbol} (${change.severity})`)).toEqual([
      'field_type_changed Owner.name (breaking)',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The other languages, through their extractors
// ---------------------------------------------------------------------------

/** One side of an SDK: `owner` is the type of `CreatePetOptions.owner`, `kept` the one field of that type. */
type Sdk = (owner: 'Owner' | 'OwnerRecord', kept: string) => Files;

const phpClass = (name: string, promoted: string[]) =>
  `<?php\n\ndeclare(strict_types=1);\n\nnamespace Petstore;\n\nfinal class ${name}\n{\n    public function __construct(\n${promoted.map((line) => `        ${line},\n`).join('')}    ) {}\n}\n`;
const phpSdk: Sdk = (owner, kept) => ({
  'lib/Owner.php': phpClass('Owner', [owner === 'Owner' ? kept : 'public readonly string $name']),
  ...(owner === 'OwnerRecord' ? { 'lib/OwnerRecord.php': phpClass('OwnerRecord', [kept]) } : {}),
  'lib/CreatePetOptions.php': phpClass('CreatePetOptions', [`public readonly ${owner} $owner`]),
  'lib/PetsClient.php': `<?php\n\ndeclare(strict_types=1);\n\nnamespace Petstore;\n\nfinal class PetsClient\n{\n    public function create(CreatePetOptions $options): void\n    {\n        throw new \\RuntimeException('not implemented');\n    }\n}\n`,
});

const goSdk: Sdk = (owner, kept) => ({
  'go.mod': 'module github.com/example/petstore\n\ngo 1.21\n',
  'pkg/pets/client.go': `package pets\n\nimport "context"\n\n// Client performs Pet requests.\ntype Client struct {\n\tAPIKey string\n}\n\n// Owner is an owner.\ntype Owner struct {\n\t${
    owner === 'Owner' ? kept : 'Name string `json:"name"`'
  }\n}\n${owner === 'OwnerRecord' ? `\n// OwnerRecord is an owner.\ntype OwnerRecord struct {\n\t${kept}\n}\n` : ''}\n// CreatePetOptions contains the options to create a Pet.\ntype CreatePetOptions struct {\n\tOwner ${owner} \`json:"owner"\`\n}\n\n// CreatePet creates a Pet.\nfunc (c *Client) CreatePet(ctx context.Context, opts CreatePetOptions) error {\n\treturn nil\n}\n`,
});

const kotlinSdk: Sdk = (owner, kept) => ({
  'src/main/kotlin/com/petstore/PetsApi.kt': `package com.petstore\n\ndata class Owner(\n    ${owner === 'Owner' ? kept : 'val name: String'}\n)\n${
    owner === 'OwnerRecord' ? `\ndata class OwnerRecord(\n    ${kept}\n)\n` : ''
  }\ndata class CreatePetOptions(\n    val owner: ${owner}\n)\n\nclass PetsApi(private val client: Any) {\n    fun createPet(options: CreatePetOptions) {\n        throw NotImplementedError()\n    }\n}\n`,
});

const dotnetClass = (name: string, property: string) =>
  `    public class ${name}\n    {\n        [JsonProperty("name")]\n        ${property}\n    }\n\n`;
const dotnetSdk: Sdk = (owner, kept) => ({
  'src/Petstore/Pet.cs': `using Newtonsoft.Json;\n\nnamespace Petstore\n{\n${dotnetClass('Owner', owner === 'Owner' ? kept : 'public string Name { get; set; }')}${
    owner === 'OwnerRecord' ? dotnetClass('OwnerRecord', kept) : ''
  }    public class CreatePetOptions\n    {\n        [JsonProperty("owner")]\n        public ${owner} Owner { get; set; }\n    }\n}\n`,
  'src/Petstore/PetService.cs': `using System.Threading.Tasks;\n\nnamespace Petstore\n{\n    public class PetService\n    {\n        public async Task CreatePetAsync(CreatePetOptions options)\n        {\n            throw new NotImplementedException();\n        }\n    }\n}\n`,
});

const rustStruct = (name: string, field: string) =>
  `\n#[derive(Debug, Clone, Serialize, Deserialize)]\npub struct ${name} {\n    ${field},\n}\n`;
const rustSdk: Sdk = (owner, kept) => ({
  'src/lib.rs': 'pub mod client;\npub mod models;\n',
  'src/models.rs': `use serde::{Deserialize, Serialize};\n${rustStruct('Owner', owner === 'Owner' ? kept : 'pub name: String')}${
    owner === 'OwnerRecord' ? rustStruct('OwnerRecord', kept) : ''
  }${rustStruct('CreatePetOptions', `pub owner: ${owner}`)}`,
  'src/client.rs': `use crate::models::CreatePetOptions;\n\npub struct Petstore {\n    pub api_key: String,\n}\n\nimpl Petstore {\n    pub async fn create_pet(&self, opts: CreatePetOptions) -> Result<(), PetstoreError> {\n        todo!()\n    }\n}\n`,
});

const swiftStruct = (name: string, field: string) => `\npublic struct ${name}: Codable, Sendable {\n    ${field}\n}\n`;
const iosSdk: Sdk = (owner, kept) => ({
  'Sources/Petstore/Models/Pet.swift': `import Foundation\n${swiftStruct('Owner', owner === 'Owner' ? kept : 'public let name: String')}${
    owner === 'OwnerRecord' ? swiftStruct('OwnerRecord', kept) : ''
  }${swiftStruct('CreatePetOptions', `public let owner: ${owner}`)}`,
  'Sources/Petstore/Resources/Pets.swift': `import Foundation\n\npublic struct Pets: Sendable {\n    let transport: Transport\n\n    public func createPet(\n        options: CreatePetOptions\n    ) async throws {\n        fatalError()\n    }\n}\n`,
});

const pythonSdk: Sdk = (owner, kept) =>
  mod(
    cls('Owner', [owner === 'Owner' ? kept : 'name: str']),
    owner === 'OwnerRecord' ? cls('OwnerRecord', [kept]) : '',
    cls('CreatePetOptions', [`owner: ${owner}`]),
    service('def create(self, request: CreatePetOptions) -> None:'),
  );

describe('#787 the other languages, through their extractors: a kept field by the exact text of its type', () => {
  /** [language, extractor, SDK, the kept field: as it was, retyped, respelled (old, new), made optional]. */
  const LANGUAGES: [
    string,
    Extractor,
    Sdk,
    { same: string; retyped: string; respelled: [string, string]; optional: string },
  ][] = [
    [
      'php',
      phpExtractor,
      phpSdk,
      {
        same: 'public readonly string $name',
        retyped: 'public readonly int $name',
        respelled: ['public readonly ?string $name', 'public readonly string|null $name'],
        optional: 'public readonly ?string $name = null',
      },
    ],
    [
      'go',
      goExtractor,
      goSdk,
      {
        same: 'Name string `json:"name"`',
        retyped: 'Name int `json:"name"`',
        respelled: ['Name interface{} `json:"name"`', 'Name any `json:"name"`'],
        optional: 'Name *string `json:"name,omitempty"`',
      },
    ],
    [
      'kotlin',
      kotlinExtractor,
      kotlinSdk,
      {
        same: 'val name: String',
        retyped: 'val name: Int',
        respelled: ['val name: List<String>', 'val name: kotlin.collections.List<String>'],
        optional: 'val name: String? = null',
      },
    ],
    [
      'dotnet',
      dotnetExtractor,
      dotnetSdk,
      {
        same: 'public string Name { get; set; }',
        retyped: 'public int Name { get; set; }',
        respelled: ['public string Name { get; set; }', 'public System.String Name { get; set; }'],
        optional: 'public string? Name { get; set; }',
      },
    ],
    [
      'rust',
      rustExtractor,
      rustSdk,
      {
        same: 'pub name: String',
        retyped: 'pub name: i64',
        respelled: ['pub name: Vec<String>', 'pub name: std::vec::Vec<String>'],
        optional: 'pub name: Option<String>',
      },
    ],
    [
      'ios',
      iosExtractor,
      iosSdk,
      {
        same: 'public let name: String',
        retyped: 'public let name: Int',
        respelled: ['public let name: [String]', 'public let name: Array<String>'],
        optional: 'public let name: String?',
      },
    ],
  ];

  it.each(LANGUAGES)('%s', async (_language, extractor, sdk, fields) => {
    const line = async (before: string, after: string) => {
      const { diff } = await compatDiff(extractor, sdk('Owner', before), sdk('OwnerRecord', after));
      return lineOf(diff, 'CreatePetOptions.owner');
    };
    expect(await line(fields.same, fields.same)).toBe(FORK);
    expect(await line(fields.same, fields.retyped)).toBe('breaking');
    // Two spellings of one type are two texts where the classifier has one
    // reading for a language's spellings in Python only: breaking, the safe side.
    expect(await line(...fields.respelled)).toBe('breaking');
    // No text is read for a union or an optional spelling there either: a
    // kept field made optional the language's own way is another text.
    expect(await line(fields.same, fields.optional)).toBe('breaking');
  });

  it('python reads the spellings and the members, where the other languages compare the text', async () => {
    const line = async (before: string, after: string) => {
      const { diff } = await compatDiff(pythonExtractor, pythonSdk('Owner', before), pythonSdk('OwnerRecord', after));
      return lineOf(diff, 'CreatePetOptions.owner');
    };
    expect(await line('name: str', 'name: str')).toBe(FORK);
    expect(await line('name: str', 'name: int')).toBe('breaking');
    expect(await line('name: Optional[str]', 'name: str | None')).toBe(FORK);
    expect(await line('name: str', 'name: str | None = None')).toBe(FORK);
  });
});

// ---------------------------------------------------------------------------
// Snapshots written by hand
// ---------------------------------------------------------------------------

/** A snapshot of `language`, or one that names no language (`null`), as a snapshot written before the key does. */
function snapshot(
  language: LanguageId | null,
  symbols: CompatSymbol[],
  policy: Partial<CompatPolicyHints> = {},
): CompatSnapshot {
  return {
    schemaVersion: '1',
    source: { extractedAt: '2026-01-01T00:00:00.000Z', ...(language ? { language } : {}) } as CompatSnapshot['source'],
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

/** A type with fields, as an extractor writes a model: each field required, or optional when its text starts with `?=`. */
function model(name: string, fields: Record<string, string>, extra: Partial<CompatSymbol> = {}): CompatSymbol[] {
  return [
    sym(name, 'alias', { extends: [], ...extra }),
    ...Object.entries(fields).map(([fieldName, text]) =>
      sym(`${name}.${fieldName}`, 'field', {
        ownerFqName: name,
        typeRef: { name: text.startsWith('?=') ? text.slice(2) : text },
        optional: text.startsWith('?='),
      }),
    ),
  ];
}

/** An enum with its values. */
function enumOf(name: string, values: string[]): CompatSymbol[] {
  return [
    sym(name, 'enum', { sourceKind: 'generated_enum' }),
    ...values.map((value) =>
      sym(`${name}.M${value}`, 'enum_member', { ownerFqName: name, value, sourceKind: 'generated_enum' }),
    ),
  ];
}

const PETS = sym('Pets', 'service_accessor', { sourceKind: 'generated_service_wrapper' });

/** `Pets.create(options: Options)`, with `Options.owner` of the given type. */
function taking(owner: string): CompatSymbol[] {
  return [
    ...model('Options', { owner }),
    PETS,
    sym('Pets.create', 'callable', {
      ownerFqName: 'Pets',
      sourceKind: 'generated_service_wrapper',
      parameters: [
        {
          publicName: 'options',
          position: 0,
          required: true,
          nullable: false,
          hasDefault: false,
          passing: 'keyword_or_positional',
          type: { name: 'Options' },
          sensitivity: { order: false, publicName: true, requiredness: true, type: true },
        },
      ],
      returns: { name: 'void' },
    }),
  ];
}

/**
 * The line of `Options.owner`, retyped from `Owner` to `OwnerB`, in the three
 * shapes: `OwnerB` is new (a fork), `Owner` is gone (a rename), `OwnerB`
 * extends `Owner` and both snapshots declare it (a declared subtype).
 */
function shapes(
  ownerFields: Record<string, string>,
  ownerBFields: Record<string, string>,
  {
    language = 'python' as LanguageId | null,
    others = [[], []] as [CompatSymbol[], CompatSymbol[]],
    policy = {} as Partial<CompatPolicyHints>,
  } = {},
): { fork: string; rename: string; subtype: string } {
  const owner = model('Owner', ownerFields);
  const ownerB = model('OwnerB', ownerBFields);
  const sub = model('OwnerB', ownerBFields, { extends: ['Owner'] });
  const line = (oldTypes: CompatSymbol[], newTypes: CompatSymbol[]) =>
    lineOf(
      diffSnapshots(
        snapshot(language, [...others[0], ...oldTypes, ...taking('Owner')], policy),
        snapshot(language, [...others[1], ...newTypes, ...taking('OwnerB')], policy),
      ),
      'Options.owner',
    );
  return {
    fork: line(owner, [...owner, ...ownerB]),
    rename: line(owner, ownerB),
    subtype: line([...owner, ...sub], [...owner, ...sub]),
  };
}

/**
 * The lines of a fork whose kept field `name` goes from `before` to `after`:
 * `Options.owner`, which `Pets.create` takes (supplied), and `Pet.keeper`,
 * which `Pets.get` returns (read). `others` are declared on the two sides.
 */
function suppliedAndRead(
  before: string,
  after: string,
  others: CompatSymbol[],
  language: LanguageId = 'python',
  policy: Partial<CompatPolicyHints> = {},
): [supplied: string, read: string] {
  const users = (owner: string) => [
    ...taking(owner),
    ...model('Pet', { keeper: owner }),
    sym('Pets.get', 'callable', {
      ownerFqName: 'Pets',
      sourceKind: 'generated_service_wrapper',
      parameters: [],
      returns: { name: 'Pet' },
    }),
  ];
  const owner = model('Owner', { name: before });
  const diff = diffSnapshots(
    snapshot(language, [...others, ...owner, ...users('Owner')], policy),
    snapshot(language, [...others, ...owner, ...model('OwnerB', { name: after }), ...users('OwnerB')], policy),
  );
  return [lineOf(diff, 'Options.owner'), lineOf(diff, 'Pet.keeper')];
}

const KEPT = { fork: FORK, rename: RENAME, subtype: SUBTYPE };
const REFUSED = { fork: 'breaking', rename: 'breaking', subtype: 'breaking' };

describe('#787 on snapshots written by hand', () => {
  const others = ALL_LANGUAGE_IDS.filter((language) => language !== 'node');

  it('refuses a kept field under another type in every language whose values are accepted by their declared type', () => {
    expect(others).toHaveLength(9);
    for (const language of others) {
      expect(getDefaultPolicy(language).parameterTypesAreStructural, language).toBe(false);
      expect(shapes({ name: 'T' }, { name: 'T' }, { language }), language).toEqual(KEPT);
      expect(shapes({ name: 'T' }, { name: 'U' }, { language }), language).toEqual(REFUSED);
      expect(shapes({ name: 'T' }, { name: 'T', code: '?=U' }, { language }), language).toEqual(KEPT);
    }
  });

  it('reads the members of a union in Python only: the other languages compare the two texts as written', () => {
    for (const language of others) {
      const expected = language === 'python' ? KEPT : REFUSED;
      expect(shapes({ name: 'str' }, { name: 'str | int' }, { language }), language).toEqual(expected);
      expect(shapes({ name: 'str | int' }, { name: 'int | str' }, { language }), language).toEqual(expected);
      expect(shapes({ name: 'Optional[str]' }, { name: 'str | None' }, { language }), language).toEqual(expected);
      expect(shapes({ name: 'str | int' }, { name: 'str' }, { language }), language).toEqual(REFUSED);
    }
    // A snapshot that names no language has neither reading.
    expect(shapes({ name: 'str' }, { name: 'str | int' }, { language: null })).toEqual(REFUSED);
    expect(shapes({ name: 'Optional[str]' }, { name: 'str | None' }, { language: null })).toEqual(REFUSED);
    expect(shapes({ name: 'str' }, { name: 'str' }, { language: null })).toEqual(KEPT);
  });

  it.each<[LanguageId, string, string]>([
    ['php', '?string', 'string|null'],
    ['php', 'int|string', 'string|int'],
    ['go', 'interface{}', 'any'],
    ['kotlin', 'List<String>', 'kotlin.collections.List<String>'],
    ['dotnet', 'int?', 'Nullable<int>'],
    ['rust', 'Vec<String>', 'std::vec::Vec<String>'],
    ['ios', '[String]', 'Array<String>'],
    ['ruby', 'T.nilable(String)', 'T.any(String, NilClass)'],
    ['elixir', '[String.t()]', 'list(String.t())'],
  ])('%s: two spellings of one type are two texts, `%s` → `%s`', (language, before, after) => {
    expect(shapes({ name: before }, { name: after }, { language })).toEqual(REFUSED);
    expect(shapes({ name: before }, { name: before }, { language })).toEqual(KEPT);
  });

  it('asks a model the two types hold under another name, whatever stands around the name and beside it', () => {
    const home = model('Home', { city: 'str' });
    const fits = [...home, ...model('HomeB', { city: 'str', zip: '?=str' })];
    const asksMore = [...home, ...model('HomeB', { city: 'str', zip: 'str' })];
    for (const [before, after] of [
      ['Home', 'HomeB'],
      ['list[Home]', 'list[HomeB]'],
      ['Optional[Home]', 'HomeB | None'],
      ['Dict[str, Home]', 'dict[str, HomeB]'],
      ['Home | str', 'str | HomeB'],
      // A member more beside the swapped name.
      ['Home', 'Optional[HomeB]'],
      ['Home', 'HomeB | str | None'],
      ['"Home"', 'HomeB | None'],
    ]) {
      const texts = `${before} → ${after}`;
      expect(shapes({ home: before }, { home: after }, { others: [home, fits] }), texts).toEqual(KEPT);
      expect(shapes({ home: before }, { home: after }, { others: [home, asksMore] }), texts).toEqual(REFUSED);
    }
    // More than the swap of a name and members more: a list where one value was passed, a member less.
    for (const [before, after] of [
      ['Home', 'list[HomeB]'],
      ['Home | None', 'HomeB'],
      ['Home | str', 'HomeB'],
      ['list[Home]', 'list[HomeB | None]'],
    ]) {
      expect(shapes({ home: before }, { home: after }, { others: [home, fits] }), `${before} → ${after}`).toEqual(
        REFUSED,
      );
    }
    // One name on both sides is one type: what changed of it is reported on its own lines.
    expect(shapes({ home: 'Home' }, { home: 'Home' }, { others: [home, asksMore] })).toEqual(KEPT);
    expect(shapes({ home: '"Home"' }, { home: 'Home' }, { others: [home, home] })).toEqual(KEPT);
    expect(shapes({ home: 'Optional["Home"]' }, { home: 'Home | None' }, { others: [home, home] })).toEqual(KEPT);
    expect(shapes({ home: 'Home' }, { home: 'Optional[Home]' }, { others: [home, home] })).toEqual(KEPT);
    expect(shapes({ home: 'Home' }, { home: 'list[Home]' }, { others: [home, home] })).toEqual(REFUSED);
  });

  // Each of these was breaking before: the question read one name out of each
  // text, and had no answer where the two names differed or one was no name.
  it('keeps the downgrade of three kinds of kept field it could not read before, where the old values fit', () => {
    const home = model('Home', { city: 'str' });
    const pet = model('Pet', { id: 'str' });
    const kind = enumOf('Kind', ['a']);
    const fits = [...home, ...model('HomeB', { city: 'str', zip: '?=str' })];
    const asksMore = [...home, ...model('HomeB', { city: 'str', zip: 'str' })];
    // One type, under a spelling that is no name: a quoted forward reference.
    for (const [before, after] of [
      ['"Home"', 'Home'],
      ['Optional["Home"]', 'Home | None'],
      ['List["Home"]', 'list[Home]'],
    ]) {
      expect(shapes({ home: before }, { home: after }, { others: [home, home] }), `${before} → ${after}`).toEqual(KEPT);
    }
    // A union that holds the old type beside members more.
    expect(shapes({ home: 'Home' }, { home: 'Home | str' }, { others: [home, home] })).toEqual(KEPT);
    expect(
      shapes(
        { home: 'Home' },
        { home: 'Home | Pet' },
        {
          others: [
            [...home, ...pet],
            [...home, ...pet],
          ],
        },
      ),
    ).toEqual(KEPT);
    expect(shapes({ kind: 'Kind' }, { kind: 'Kind | str' }, { others: [kind, kind] })).toEqual(KEPT);
    // A name swapped under such a spelling: the new type is asked in turn.
    for (const [before, after] of [
      ['"Home"', 'HomeB'],
      ['Optional["Home"]', 'HomeB | None'],
    ]) {
      expect(shapes({ home: before }, { home: after }, { others: [home, fits] }), `${before} → ${after}`).toEqual(KEPT);
      expect(shapes({ home: before }, { home: after }, { others: [home, asksMore] }), `${before} → ${after}`).toEqual(
        REFUSED,
      );
    }
  });

  it('asks each type that could have been swapped in, whatever the order the union is written in', () => {
    const home = model('Home', { city: 'str' });
    const homeB = (fits: boolean) => model('HomeB', { city: 'str', zip: fits ? '?=str' : 'str' });
    const homeC = (fits: boolean) => model('HomeC', { city: 'str', code: fits ? '?=str' : 'str' });
    const ask = (after: string, b: boolean, c: boolean) =>
      shapes({ home: 'Home' }, { home: after }, { others: [home, [...home, ...homeB(b), ...homeC(c)]] });
    for (const after of ['HomeB | HomeC', 'HomeC | HomeB', 'Union[HomeC, HomeB]']) {
      expect(ask(after, true, true), after).toEqual(KEPT);
      expect(ask(after, false, true), after).toEqual(REFUSED);
      expect(ask(after, true, false), after).toEqual(REFUSED);
    }
    // Two names swapped at once are no one text with a name swapped.
    const key = model('Key', { id: 'str' });
    const keyB = model('KeyB', { id: 'str' });
    expect(
      shapes(
        { home: 'dict[Key, Home]' },
        { home: 'dict[KeyB, HomeB]' },
        {
          others: [
            [...home, ...key],
            [...home, ...key, ...homeB(true), ...keyB],
          ],
        },
      ),
    ).toEqual(REFUSED);
  });

  describe('a name in a value is no name of a type', () => {
    // `HomeB` takes every value of `Home`: a swap of the two names fits wherever it is a swap.
    const homes = [...model('Home', { city: 'str' }), ...model('HomeB', { city: 'str' })];

    it.each([
      ['the value of a Literal', 'Literal["Home"]', 'Literal["HomeB"]'],
      ['the value of a Literal in single quotes', "Literal['Home']", "Literal['HomeB']"],
      ['one of two values of a Literal', 'Literal["Home", "x"]', 'Literal["HomeB", "x"]'],
      ['a Literal under a module path', 'typing.Literal["Home"]', 'typing.Literal["HomeB"]'],
      [
        'a Literal that is the first member of a group',
        '(Literal["Home"] | None) | str',
        '(Literal["HomeB"] | None) | str',
      ],
      ['a Literal with a space before its bracket', 'Literal ["Home"]', 'Literal ["HomeB"]'],
      ['a Literal in a list', 'list[Literal["Home"]]', 'list[Literal["HomeB"]]'],
      ['a Literal beside None', 'Optional[Literal["Home"]]', 'Literal["HomeB"] | None'],
      ['a member of an enum as the value of a Literal', 'Literal[Home.A]', 'Literal[HomeB.A]'],
      ['metadata of Annotated, a string', 'Annotated[str, "Home"]', 'Annotated[str, "HomeB"]'],
      ['metadata of Annotated, a name', 'Annotated[str, Home]', 'Annotated[str, HomeB]'],
      ['the second metadata of Annotated', 'Annotated[str, "doc", "Home"]', 'Annotated[str, "doc", "HomeB"]'],
      [
        'an argument of a call in the metadata',
        'Annotated[str, Field(alias="Home")]',
        'Annotated[str, Field(alias="HomeB")]',
      ],
      ['the type swapped and a value with it', 'Home | Literal["Home"]', 'HomeB | Literal["HomeB"]'],
      // A value can contain each character: its brackets open and close nothing.
      ['a value after a value with a closing bracket', 'Literal["a]", "Home"]', 'Literal["a]", "HomeB"]'],
      ['a value after a value with a closing parenthesis', "Literal['a)', 'Home']", "Literal['a)', 'HomeB']"],
      ['a value after a value with an opening bracket', 'Literal["a[", "Home"]', 'Literal["a[", "HomeB"]'],
      ['a value after a value with an escaped quote', 'Literal["a\\"]", "Home"]', 'Literal["a\\"]", "HomeB"]'],
      [
        'metadata after metadata with a closing bracket',
        'Annotated[str, "a]", "Home"]',
        'Annotated[str, "a]", "HomeB"]',
      ],
      ['a line break before the bracket of a Literal', 'Literal\n["Home"]', 'Literal\n["HomeB"]'],
      ['a tab before the bracket of a Literal', 'Literal\t["Home"]', 'Literal\t["HomeB"]'],
      ['a value on a line of its own', 'Literal[\n    "Home",\n]', 'Literal[\n    "HomeB",\n]'],
      ['a value in parentheses', 'Literal[("Home")]', 'Literal[("HomeB")]'],
      ['a Literal in a Literal', 'Literal[Literal["Home"], "x"]', 'Literal[Literal["HomeB"], "x"]'],
      ['a Literal in the type of Annotated', 'Annotated[Literal["Home"], "doc"]', 'Annotated[Literal["HomeB"], "doc"]'],
      [
        'a Literal in an annotation that is quoted as a whole',
        '"Literal[\'Home\'] | None"',
        '"Literal[\'HomeB\'] | None"',
      ],
      ['a value of bytes', 'Literal[b"Home"]', 'Literal[b"HomeB"]'],
    ])('%s: `%s` → `%s` is breaking for the writer and for the reader', (_title, before, after) => {
      expect(suppliedAndRead(before, after, homes)).toEqual(['breaking', 'breaking']);
    });

    it.each([
      ['a plain name', 'Home', 'HomeB'],
      ['a quoted forward reference', '"Home"', '"HomeB"'],
      ['a forward reference in single quotes', "'Home'", "'HomeB'"],
      ['a forward reference under Optional', 'Optional["Home"]', '"HomeB" | None'],
      ['an annotation that is quoted as a whole', '"Home | None"', '"HomeB | None"'],
      ['a forward reference in a list', 'List["Home"]', 'list["HomeB"]'],
      ['the type of Annotated', 'Annotated[Home, "doc"]', 'Annotated[HomeB, "doc"]'],
      ['the quoted type of Annotated', 'Annotated["Home", "doc"]', 'Annotated["HomeB", "doc"]'],
      [
        'a type in a dict that is the type of Annotated',
        'Annotated[dict[str, Home], "doc"]',
        'Annotated[dict[str, HomeB], "doc"]',
      ],
      ['a type beside a Literal that keeps its value', 'Home | Literal["Home"]', 'HomeB | Literal["Home"]'],
      ['a type in a dict with a Literal key', 'dict[Literal["Home"], Home]', 'dict[Literal["Home"], HomeB]'],
      ['a type after a Literal in a tuple', 'tuple[Literal["a"], Home]', 'tuple[Literal["a"], HomeB]'],
      ['a type after a value with a closing bracket', 'dict[Literal["a]"], Home]', 'dict[Literal["a]"], HomeB]'],
      [
        'a type before metadata with a closing bracket',
        'Annotated[Home, "a]"] | None',
        'Annotated[HomeB, "a]"] | None',
      ],
      ['a type on a line of its own', 'Optional[\n    Home\n]', 'Optional[\n    HomeB\n]'],
      ['an annotation with brackets that is quoted as a whole', '"list[Home] | None"', '"list[HomeB] | None"'],
      ['a typing form in an annotation that is quoted as a whole', '"Optional[Home]"', '"Optional[HomeB]"'],
      ['a forward reference in an annotation that is quoted as a whole', '"\'Home\' | None"', '"\'HomeB\' | None"'],
      ['a forward reference after a Literal', 'Literal["a"] | "Home"', 'Literal["a"] | "HomeB"'],
    ])('%s: `%s` → `%s` is a swap of the name', (_title, before, after) => {
      expect(suppliedAndRead(before, after, homes)).toEqual([FORK, FORK]);
    });

    it('holds for each value form in each place of a type, as Python 3.14.7 says of the same pairs', () => {
      // `S/work/787/oracle/values-gen.py` evaluates these pairs: `new` with `HomeB` read as `Home`
      // is `==` to `old` for each name in the place of a type, and for no name in a value.
      const TYPES = ['$', '"$"', "'$'"];
      const VALUES = [
        'Literal["$"]',
        "Literal['$']",
        'Literal["$", "y"]',
        'Literal["y", "$"]',
        'Literal["a]", "$"]',
        "Literal['a)', '$']",
        'Literal["a, b", "$"]',
        'Literal["a[", "$"]',
        'Literal[b"$"]',
        'Literal[("$")]',
        'Literal[Literal["$"], "y"]',
        'Literal ["$"]',
        'typing.Literal["$"]',
        'typing_extensions.Literal["$"]',
        't.Literal["$"]',
        'Annotated[str, "$"]',
        'Annotated[str, "doc", "$"]',
        'Annotated[str, "a]", "$"]',
        'Annotated[str, Field(alias="$")]',
        'Annotated[int, Field(gt=0), "$"]',
        'typing.Annotated[str, "$"]',
      ];
      const WRAPPERS = [
        '#',
        'Optional[#]',
        'list[#]',
        'List[#]',
        'dict[str, #]',
        '# | None',
        'None | #',
        'Union[#, int]',
        'tuple[#, int]',
        "Annotated[#, 'doc']",
        'Annotated[#, Field(gt=0)]',
        'Callable[[#], None]',
        '(# | int) | None',
        'typing.Optional[#]',
      ];
      const lines = (atom: string, wrapper: string) => {
        const text = (name: string) => wrapper.replace('#', atom.replace('$', name));
        return suppliedAndRead(text('Home'), text('HomeB'), homes);
      };
      for (const wrapper of WRAPPERS) {
        for (const atom of TYPES) expect(lines(atom, wrapper), `${wrapper} with ${atom}`).toEqual([FORK, FORK]);
        for (const atom of VALUES) {
          expect(lines(atom, wrapper), `${wrapper} with ${atom}`).toEqual(['breaking', 'breaking']);
        }
      }
      expect(WRAPPERS.length * (TYPES.length + VALUES.length)).toBe(336);
    });

    it('takes a Literal with one more value as a wider type for the writer, and as a different type for the reader', () => {
      expect(suppliedAndRead('Literal["Home"]', 'Literal["HomeB"] | Literal["Home"]', homes)).toEqual([
        FORK,
        'breaking',
      ]);
      expect(suppliedAndRead('Literal["Home"]', 'Literal["Home", "HomeB"]', homes)).toEqual([FORK, 'breaking']);
      expect(suppliedAndRead('Literal["Home", "HomeB"]', 'Literal["HomeB"]', homes)).toEqual(['breaking', 'breaking']);
    });

    it('reads a string literal as a name only where the language reads the quoted text as the text', () => {
      // TypeScript's `'Home'` is the type of one string. Its reader goes by name under a policy with no hint.
      const unstated = { parameterTypesAreStructural: undefined };
      expect(suppliedAndRead("'Home'", "'HomeB'", homes, 'node', unstated)).toEqual(['breaking', 'breaking']);
      expect(suppliedAndRead("'Home' | null", "'HomeB' | null", homes, 'node', unstated)).toEqual([
        'breaking',
        'breaking',
      ]);
      expect(suppliedAndRead('Home | null', 'HomeB | null', homes, 'node', unstated)).toEqual(['breaking', FORK]);
      for (const language of ['php', 'ruby', 'go', 'kotlin'] as const) {
        expect(suppliedAndRead("'Home'", "'HomeB'", homes, language), language).toEqual(['breaking', 'breaking']);
        expect(suppliedAndRead('"Home"', '"HomeB"', homes, language), language).toEqual(['breaking', 'breaking']);
        expect(suppliedAndRead('Home', 'HomeB', homes, language), language).toEqual([FORK, FORK]);
      }
      // Two apostrophes with type syntax between them are no string literal: Rust's lifetimes.
      expect(suppliedAndRead("Pair<&'a Home, &'b str>", "Pair<&'a HomeB, &'b str>", homes, 'rust')).toEqual([
        FORK,
        FORK,
      ]);
    });

    it('takes a `Literal` or an `Annotated` that the SDK declares for a generic as all others', () => {
      for (const form of ['Literal', 'Annotated']) {
        const own = model(form, { value: 'T' });
        expect(suppliedAndRead(`${form}[Home]`, `${form}[HomeB]`, [...homes, ...own], 'go'), form).toEqual([
          FORK,
          FORK,
        ]);
        expect(suppliedAndRead(`${form}[str, Home]`, `${form}[str, HomeB]`, [...homes, ...own], 'go'), form).toEqual([
          FORK,
          FORK,
        ]);
      }
      // Not declared, it is the form of `typing` in every language: the safe side.
      expect(suppliedAndRead('Literal[Home]', 'Literal[HomeB]', homes, 'go')).toEqual(['breaking', 'breaking']);
    });
  });

  it('asks two enums the two types hold for their values, beside members more', () => {
    const kind = enumOf('Kind', ['a', 'b']);
    const ask = (before: string, after: string, values: string[]) =>
      shapes({ kind: before }, { kind: after }, { others: [kind, [...kind, ...enumOf('KindB', values)]] });
    for (const [before, after] of [
      ['Kind', 'KindB'],
      ['Optional[Kind]', 'KindB | None'],
      ['list[Kind]', 'List[KindB]'],
      ['Kind', 'KindB | None'],
    ]) {
      expect(ask(before, after, ['a', 'b', 'c']), `${before} → ${after}`).toEqual(KEPT);
      expect(ask(before, after, ['a']), `${before} → ${after}`).toEqual(REFUSED);
    }
    expect(ask('Kind | None', 'KindB', ['a', 'b'])).toEqual(REFUSED);
    // An enum is no model, and a model no enum.
    const owner = model('Home', { city: 'str' });
    expect(shapes({ kind: 'Kind' }, { kind: 'Home' }, { others: [kind, [...kind, ...owner]] })).toEqual(REFUSED);
    expect(shapes({ kind: 'Kind' }, { kind: 'str' }, { others: [kind, kind] })).toEqual(REFUSED);
  });

  it('ends on two types that refer to themselves, and asks each pair once however many fields lead to it', () => {
    const tree = (name: string, label: string) =>
      model(name, { label, children: `list[${name}]`, parent: `?=Optional[${name}]` });
    const forked = (label: string) => {
      const diff = diffSnapshots(
        snapshot('python', [...tree('Owner', 'str'), ...taking('Owner')]),
        snapshot('python', [...tree('Owner', 'str'), ...tree('OwnerB', label), ...taking('OwnerB')]),
      );
      return lineOf(diff, 'Options.owner');
    };
    expect(forked('str')).toBe(FORK);
    expect(forked('str | None')).toBe(FORK);
    expect(forked('int')).toBe('breaking');
    // A chain of 40 levels, each of which holds the next level twice: 2^40 paths, 40 pairs.
    const DEPTH = 40;
    const level = (prefix: string, n: number, last: string) =>
      model(
        `${prefix}${n}`,
        n === DEPTH ? { leaf: last } : { left: `${prefix}${n + 1}`, right: `Optional[${prefix}${n + 1}]` },
      );
    const chain = (prefix: string, last: string) =>
      Array.from({ length: DEPTH + 1 }, (_, n) => level(prefix, n, last)).flat();
    const deep = (last: string) =>
      lineOf(
        diffSnapshots(
          snapshot('python', [...chain('L', 'str'), ...taking('L0')]),
          snapshot('python', [...chain('L', 'str'), ...chain('M', last), ...taking('M0')]),
        ),
        'Options.owner',
      );
    expect(deep('str')).toBe(FORK);
    expect(deep('str | None')).toBe(FORK);
    expect(deep('int')).toBe('breaking');
  });

  it('does not take a type the SDK declares as `Required` or `NotRequired` for the form of `typing`', () => {
    expect(shapes({ name: 'str' }, { name: '?=NotRequired[str]' })).toEqual(KEPT);
    expect(shapes({ name: 'str' }, { name: 'Required[str]' })).toEqual(KEPT);
    for (const form of ['NotRequired', 'Required']) {
      const own = model(form, { value: 'str' });
      expect(shapes({ name: 'str' }, { name: `${form}[str]` }, { others: [own, own] }), form).toEqual(REFUSED);
      // Declared by one side alone, it is the SDK's own as well.
      expect(shapes({ name: 'str' }, { name: `${form}[str]` }, { others: [[], own] }), form).toEqual(REFUSED);
    }
    // Another module's `Required` is none of `typing`'s, and neither is a generic in angle brackets.
    expect(shapes({ name: 'str' }, { name: 'models.Required[str]' })).toEqual(REFUSED);
    expect(shapes({ name: 'string' }, { name: 'Required<string>' }, { language: 'kotlin' })).toEqual(REFUSED);
  });

  it('has no answer but "no" under a policy that does not say how the language accepts a value', () => {
    const unstated = { parameterTypesAreStructural: undefined };
    expect(shapes({ name: 'str' }, { name: 'str' }, { policy: unstated })).toEqual(REFUSED);
    expect(shapes({ name: 'str' }, { name: 'str | int' }, { policy: unstated })).toEqual(REFUSED);
  });
});

// ---------------------------------------------------------------------------
// The question itself, and the reader of a union's members
// ---------------------------------------------------------------------------

describe('#787 takesSuppliedValues, where a value is accepted by the type it was declared as', () => {
  const types = (...symbols: CompatSymbol[][]) => declaredTypes(snapshot('python', symbols.flat()));
  const ask = (before: string, after: string, readers: 'none' | 'sameType' | 'both') =>
    takesSuppliedValues('Owner', 'OwnerB', {
      structural: false,
      baselineTypes: types(model('Owner', { name: before })),
      candidateTypes: types(model('OwnerB', { name: after })),
      ...(readers === 'none'
        ? {}
        : { sameType: (a: string, b: string) => canonicalizePythonType(a) === canonicalizePythonType(b) }),
      ...(readers === 'both' ? { unionMembers: (text: string) => canonicalUnionMembers(text, 'python') } : {}),
    });

  it('compares two texts as they are written when the caller states no comparison', () => {
    expect(ask('str', 'str', 'none')).toBe(true);
    expect(ask('str', 'int', 'none')).toBe(false);
    expect(ask('Optional[str]', 'str | None', 'none')).toBe(false);
    expect(ask('str', 'str | int', 'none')).toBe(false);
    // The form around a key's type is read from the text, with or without a comparison.
    expect(ask('str', 'Required[str]', 'none')).toBe(true);
  });

  it('reads no union when the caller states no reader of one', () => {
    expect(ask('Optional[str]', 'str | None', 'sameType')).toBe(true);
    expect(ask('str | int', 'int | str', 'sameType')).toBe(true);
    expect(ask('str', 'str | int', 'sameType')).toBe(false);
    expect(ask('str', 'str | int', 'both')).toBe(true);
    expect(ask('str | int', 'str', 'both')).toBe(false);
  });

  it('does not ask whether two members are one type a second time', () => {
    // The first member of a group in parentheses is read with its values as
    // types, and its `Literal` keeps the order of its values: two types in
    // place. Taken out of the group, the two members would read as one.
    const before = '(Literal["a, b", "c"] | None) | str';
    const after = '(Literal["b, a", "c"] | None) | str';
    expect(canonicalizePythonType(before)).not.toBe(canonicalizePythonType(after));
    expect(ask(before, after, 'both')).toBe(false);
    expect(ask(before, before, 'both')).toBe(true);
  });
});

describe('#787 canonicalUnionMembers', () => {
  const members = (text: string) => canonicalUnionMembers(text, 'python');

  it.each<[string, string[]]>([
    ['str', ['str']],
    ['str | int', ['int', 'str']],
    ['int | str', ['int', 'str']],
    ['Union[str, int]', ['int', 'str']],
    ['Optional[Union[str, int]]', ['None', 'int', 'str']],
    ['str | int | str', ['int', 'str']],
    ['(str | int) | None', ['None', 'int', 'str']],
    ['"str | int"', ['int', 'str']],
    ['Optional[List[str]]', ['None', 'list[str]']],
    // A union inside an argument is a part of the member it stands in.
    ['list[str | int]', ['list[int | str]']],
    ['dict[str, int | None]', ['dict[str, None | int]']],
    ['Callable[[int | str], None]', ['Callable[[int | str], None]']],
    // A `Literal` of several values is the union of the `Literal`s of each.
    ['Literal["a"]', ['Literal["a"]']],
    ['Literal["b", "a"]', ['Literal["a"]', 'Literal["b"]']],
    ['Literal[\'a\'] | Literal["b"] | None', ['Literal["a"]', 'Literal["b"]', 'None']],
    ['Optional[Literal[1, 2]]', ['Literal[1]', 'Literal[2]', 'None']],
    ['Literal[]', ['Literal[]']],
    // Not where the values are not as they are written, and not inside an argument.
    ['typing.Literal["b", "a"]', ['typing.Literal[b, a]']],
    ['(Literal["b", "a"] | None) | str', ['Literal[b, a]', 'None', 'str']],
    ['list[Literal["b", "a"]]', ['list[Literal["a", "b"]]']],
    // A spelling the canonical text does not read stays one member.
    ['typing.Optional[str]', ['typing.Optional[str]']],
    ['typing.Union[str, int]', ['typing.Union[int, str]']],
    ['Annotated[str | int, Field(gt=0)]', ['Annotated[int | str, Field(gt=0)]']],
    ['', ['']],
  ])('`%s`', (text, expected) => {
    expect(members(text)).toEqual(expected);
  });

  it('gives the members the canonical text is written from', () => {
    for (const text of [
      'str | int | None',
      'Optional[Union[str, int]]',
      'list[str | int] | None',
      'Pet',
      '(str | int)',
    ]) {
      expect(members(text).join(' | '), text).toBe(canonicalizePythonType(text));
    }
    // But for a `Literal`, which the canonical text keeps whole.
    expect(canonicalizePythonType('Literal["b", "a"] | None')).toBe('Literal["a", "b"] | None');
  });

  it('reads a text as its one member in every other language, and where no language is stated', () => {
    for (const language of [...ALL_LANGUAGE_IDS.filter((id) => id !== 'python'), undefined]) {
      expect(canonicalUnionMembers('string | number', language), String(language)).toEqual(['string | number']);
      expect(canonicalUnionMembers('int|string', language), String(language)).toEqual(['int|string']);
    }
  });
});

// ---------------------------------------------------------------------------
// The oracle: Python itself
// ---------------------------------------------------------------------------

/**
 * What Python 3.14.7 says of each pair of these annotations: `takenBy` are the
 * texts that take every value of `old`. The two evaluate to types that are
 * `==`, or the members of `old` (`typing.get_args` of a union, each value of a
 * `Literal`, the type itself otherwise) are members of the other. `Pet` is a
 * class of another package. No Python runs in the suite: the table is its
 * answer, written down.
 */
const TAKES: [old: string, takenBy: string[]][] = [
  [
    'str',
    [
      'str',
      'str | int',
      'int | str',
      'Union[str, int]',
      'str | int | None',
      'Optional[str]',
      'str | None',
      'None | str',
      'typing.Optional[str]',
      '"Optional[str]"',
      '(str | int) | None',
    ],
  ],
  ['int', ['int', 'str | int', 'int | str', 'Union[str, int]', 'str | int | None', '(str | int) | None']],
  ['str | int', ['str | int', 'int | str', 'Union[str, int]', 'str | int | None', '(str | int) | None']],
  ['int | str', ['str | int', 'int | str', 'Union[str, int]', 'str | int | None', '(str | int) | None']],
  ['Union[str, int]', ['str | int', 'int | str', 'Union[str, int]', 'str | int | None', '(str | int) | None']],
  ['str | int | None', ['str | int | None', '(str | int) | None']],
  [
    'Optional[str]',
    [
      'str | int | None',
      'Optional[str]',
      'str | None',
      'None | str',
      'typing.Optional[str]',
      '"Optional[str]"',
      '(str | int) | None',
    ],
  ],
  [
    'str | None',
    [
      'str | int | None',
      'Optional[str]',
      'str | None',
      'None | str',
      'typing.Optional[str]',
      '"Optional[str]"',
      '(str | int) | None',
    ],
  ],
  [
    'None | str',
    [
      'str | int | None',
      'Optional[str]',
      'str | None',
      'None | str',
      'typing.Optional[str]',
      '"Optional[str]"',
      '(str | int) | None',
    ],
  ],
  ['list[str]', ['list[str]', 'List[str]', 'Optional[List[str]]']],
  ['List[str]', ['list[str]', 'List[str]', 'Optional[List[str]]']],
  ['list[str | int]', ['list[str | int]', 'list[int | str]']],
  ['list[int | str]', ['list[str | int]', 'list[int | str]']],
  ['Optional[List[str]]', ['Optional[List[str]]']],
  ['dict[str, int]', ['dict[str, int]']],
  ['dict[int, str]', ['dict[int, str]']],
  [
    'Literal["a"]',
    ['Literal["a"]', 'Literal["a", "b"]', 'Literal["b", "a"]', 'Literal["a"] | Literal["b"]', 'Literal["a", "c"]'],
  ],
  ['Literal["a", "b"]', ['Literal["a", "b"]', 'Literal["b", "a"]', 'Literal["a"] | Literal["b"]']],
  ['Literal["b", "a"]', ['Literal["a", "b"]', 'Literal["b", "a"]', 'Literal["a"] | Literal["b"]']],
  ['Literal["a"] | Literal["b"]', ['Literal["a", "b"]', 'Literal["b", "a"]', 'Literal["a"] | Literal["b"]']],
  ['Literal["a", "c"]', ['Literal["a", "c"]']],
  ['Any', ['Any']],
  ['Pet', ['Pet', '"Pet"', 'Optional["Pet"]', 'Pet | None']],
  ['"Pet"', ['Pet', '"Pet"', 'Optional["Pet"]', 'Pet | None']],
  ['Optional["Pet"]', ['Optional["Pet"]', 'Pet | None']],
  ['Pet | None', ['Optional["Pet"]', 'Pet | None']],
  [
    'typing.Optional[str]',
    [
      'str | int | None',
      'Optional[str]',
      'str | None',
      'None | str',
      'typing.Optional[str]',
      '"Optional[str]"',
      '(str | int) | None',
    ],
  ],
  [
    '"Optional[str]"',
    [
      'str | int | None',
      'Optional[str]',
      'str | None',
      'None | str',
      'typing.Optional[str]',
      '"Optional[str]"',
      '(str | int) | None',
    ],
  ],
  ['(str | int) | None', ['str | int | None', '(str | int) | None']],
];

/**
 * The pairs of the table where Python says the values fit and the differ
 * refuses: one of the two is a spelling the classifier does not read for the
 * type it is (a qualified name, a typing form inside an annotation that is
 * quoted whole), in place as well. Breaking, the safe side.
 */
const NOT_READ: [old: string, new: string][] = [
  ['str', 'typing.Optional[str]'],
  ['str', '"Optional[str]"'],
  ['Optional[str]', 'typing.Optional[str]'],
  ['Optional[str]', '"Optional[str]"'],
  ['str | None', 'typing.Optional[str]'],
  ['str | None', '"Optional[str]"'],
  ['None | str', 'typing.Optional[str]'],
  ['None | str', '"Optional[str]"'],
  ['typing.Optional[str]', 'str | int | None'],
  ['typing.Optional[str]', 'Optional[str]'],
  ['typing.Optional[str]', 'str | None'],
  ['typing.Optional[str]', 'None | str'],
  ['typing.Optional[str]', '"Optional[str]"'],
  ['typing.Optional[str]', '(str | int) | None'],
  ['"Optional[str]"', 'str | int | None'],
  ['"Optional[str]"', 'Optional[str]'],
  ['"Optional[str]"', 'str | None'],
  ['"Optional[str]"', 'None | str'],
  ['"Optional[str]"', 'typing.Optional[str]'],
  ['"Optional[str]"', '(str | int) | None'],
];

describe('#787 the oracle: Python says which type takes every value of another', () => {
  const texts = TAKES.map(([text]) => text);
  const pairs = texts.flatMap((before) => texts.map((after) => [before, after] as const));
  const fits = new Set(TAKES.flatMap(([before, takenBy]) => takenBy.map((after) => JSON.stringify([before, after]))));
  const notRead = new Set(NOT_READ.map((pair) => JSON.stringify(pair)));
  let table: Awaited<ReturnType<typeof compatDiff>>;

  beforeAll(async () => {
    table = await compatDiff(
      pythonExtractor,
      ...matrix(pairs.map(([before, after]) => ({ old: `n: ${before}`, new: `n: ${after}` }))),
    );
  }, 60_000);

  it('holds 841 pairs, 112 of which fit, 20 of them through a spelling the classifier does not read', () => {
    expect([pairs.length, fits.size, notRead.size]).toEqual([841, 112, 20]);
    for (const pair of notRead) expect(fits.has(pair), pair).toBe(true);
    // Every text takes its own values.
    for (const text of texts) expect(fits.has(JSON.stringify([text, text])), text).toBe(true);
  });

  it('keeps the downgrade of a field callers supply exactly where Python says the values fit', () => {
    const wrong: string[] = [];
    for (const [n, pair] of pairs.entries()) {
      const key = JSON.stringify(pair);
      const expected = fits.has(key) && !notRead.has(key) ? FORK : 'breaking';
      const line = lineOf(table.diff, `Req${n}.owner`);
      if (line !== expected) wrong.push(`${pair[0]} → ${pair[1]}: ${line}, expected ${expected}`);
    }
    expect(wrong).toEqual([]);
  });

  it('is never soft-risk where Python says they do not fit', () => {
    for (const [n, pair] of pairs.entries()) {
      if (!fits.has(JSON.stringify(pair)))
        expect(lineOf(table.diff, `Req${n}.owner`), pair.join(' → ')).toBe('breaking');
    }
  });
});

// ---------------------------------------------------------------------------
// The TypeScript twin: `tsc --strict` on a caller written for the old SDK
// ---------------------------------------------------------------------------

interface Twin {
  title: string;
  /** The kept field in Python and in TypeScript: the old declaration and the new one. */
  py: [string, string];
  ts: [string, string];
  /** The type of the value the old caller supplies for the field. */
  value: string;
  pyMore?: [string, string];
  tsMore?: [string, string];
  /** `agrees`: Python is soft-risk exactly when the caller compiles. `stricter`: breaking where it compiles. */
  python: 'agrees' | 'stricter';
}

const TS_HOME = 'export interface Home$ { street: string }\n';
const twinNested = (python: string[], typescript: string): Pick<Twin, 'pyMore' | 'tsMore'> => ({
  pyMore: nested(...python),
  tsMore: [TS_HOME, `${TS_HOME}export interface HomeB$ { ${typescript} }\n`],
});
const TWIN_OPTIONAL = twinNested(['street: str', 'zip: str | None = None'], 'street: string; zip?: string | null');
const TWIN_REQUIRED = twinNested(['street: str', 'zip: str'], 'street: string; zip: string');
const HOME_VALUE = '{ street: string }';

const TWINS: Twin[] = [
  {
    title: 'the same type',
    py: ['n: str', 'n: str'],
    ts: ['n: string', 'n: string'],
    value: 'string',
    python: 'agrees',
  },
  {
    title: 'another type',
    py: ['n: str', 'n: int'],
    ts: ['n: string', 'n: number'],
    value: 'string',
    python: 'agrees',
  },
  {
    title: 'a member more',
    py: ['n: str', 'n: str | int'],
    ts: ['n: string', 'n: string | number'],
    value: 'string',
    python: 'agrees',
  },
  {
    title: 'two members more',
    py: ['n: str', 'n: str | int | None'],
    ts: ['n: string', 'n: string | number | null'],
    value: 'string',
    python: 'agrees',
  },
  {
    title: 'may be None',
    py: ['n: str', 'n: Optional[str]'],
    ts: ['n: string', 'n: string | null'],
    value: 'string',
    python: 'agrees',
  },
  {
    title: 'may be None, and may be left out',
    py: ['n: str', 'n: str | None = None'],
    ts: ['n: string', 'n?: string | null'],
    value: 'string',
    python: 'agrees',
  },
  {
    title: 'a union with a member more',
    py: ['n: Optional[str]', 'n: str | int | None'],
    ts: ['n: string | null', 'n: string | number | null'],
    value: 'string | null',
    python: 'agrees',
  },
  {
    title: 'a member less',
    py: ['n: str | int', 'n: str'],
    ts: ['n: string | number', 'n: string'],
    value: 'string | number',
    python: 'agrees',
  },
  {
    title: 'may no longer be None',
    py: ['n: Optional[str]', 'n: str'],
    ts: ['n: string | null', 'n: string'],
    value: 'string | null',
    python: 'agrees',
  },
  {
    title: 'a member replaced',
    py: ['n: str | int', 'n: str | bool'],
    ts: ['n: string | number', 'n: string | boolean'],
    value: 'string | number',
    python: 'agrees',
  },
  {
    title: 'reordered',
    py: ['n: str | int', 'n: int | str'],
    ts: ['n: string | number', 'n: number | string'],
    value: 'string | number',
    python: 'agrees',
  },
  {
    title: 'Optional respelled',
    py: ['n: Optional[str]', 'n: str | None'],
    ts: ['n: string | null', 'n: null | string'],
    value: 'string | null',
    python: 'agrees',
  },
  {
    title: 'a list respelled',
    py: ['n: List[str]', 'n: list[str]'],
    ts: ['n: string[]', 'n: Array<string>'],
    value: 'string[]',
    python: 'agrees',
  },
  {
    title: 'a Literal with a value more',
    py: ['n: Literal["a"]', 'n: Literal["a", "b"]'],
    ts: ["n: 'a'", "n: 'a' | 'b'"],
    value: "'a'",
    python: 'agrees',
  },
  {
    title: 'a Literal with a value less',
    py: ['n: Literal["a", "b"]', 'n: Literal["a"]'],
    ts: ["n: 'a' | 'b'", "n: 'a'"],
    value: "'a' | 'b'",
    python: 'agrees',
  },
  {
    title: 'a list where one value was passed',
    py: ['n: str', 'n: list[str]'],
    ts: ['n: string', 'n: string[]'],
    value: 'string',
    python: 'agrees',
  },
  // Where the two languages differ. A Python list and dict are invariant, and
  // no text is read for a top type or for the type of a `Literal`'s value.
  {
    title: 'wider inside a list',
    py: ['n: list[str]', 'n: list[str | int]'],
    ts: ['n: string[]', 'n: (string | number)[]'],
    value: 'string[]',
    python: 'stricter',
  },
  {
    title: 'wider inside a dict',
    py: ['n: dict[str, str]', 'n: dict[str, str | None]'],
    ts: ['n: Record<string, string>', 'n: Record<string, string | null>'],
    value: 'Record<string, string>',
    python: 'stricter',
  },
  { title: 'Any', py: ['n: str', 'n: Any'], ts: ['n: string', 'n: any'], value: 'string', python: 'stricter' },
  {
    title: 'object',
    py: ['n: str', 'n: object'],
    ts: ['n: string', 'n: unknown'],
    value: 'string',
    python: 'stricter',
  },
  {
    title: 'a Literal to its type',
    py: ['n: Literal["a"]', 'n: str'],
    ts: ["n: 'a'", 'n: string'],
    value: "'a'",
    python: 'stricter',
  },
  // A model the two types hold under another name.
  {
    title: 'a nested model, an optional field more',
    py: ['n: Home$', 'n: HomeB$'],
    ts: ['n: Home$', 'n: HomeB$'],
    value: HOME_VALUE,
    ...TWIN_OPTIONAL,
    python: 'agrees',
  },
  {
    title: 'a nested model, a required field more',
    py: ['n: Home$', 'n: HomeB$'],
    ts: ['n: Home$', 'n: HomeB$'],
    value: HOME_VALUE,
    ...TWIN_REQUIRED,
    python: 'agrees',
  },
  {
    title: 'a nested model that may be None',
    py: ['n: Home$', 'n: Optional[HomeB$]'],
    ts: ['n: Home$', 'n: HomeB$ | null'],
    value: HOME_VALUE,
    ...TWIN_OPTIONAL,
    python: 'agrees',
  },
  {
    title: 'a nested model that may be None, a required field more',
    py: ['n: Home$', 'n: Optional[HomeB$]'],
    ts: ['n: Home$', 'n: HomeB$ | null'],
    value: HOME_VALUE,
    ...TWIN_REQUIRED,
    python: 'agrees',
  },
  {
    title: 'a nested model in a dict',
    py: ['n: dict[str, Home$]', 'n: dict[str, HomeB$]'],
    ts: ['n: Record<string, Home$>', 'n: Record<string, HomeB$>'],
    value: `Record<string, ${HOME_VALUE}>`,
    ...TWIN_OPTIONAL,
    python: 'agrees',
  },
  {
    title: 'a nested model in a dict, a required field more',
    py: ['n: dict[str, Home$]', 'n: dict[str, HomeB$]'],
    ts: ['n: Record<string, Home$>', 'n: Record<string, HomeB$>'],
    value: `Record<string, ${HOME_VALUE}>`,
    ...TWIN_REQUIRED,
    python: 'agrees',
  },
  {
    title: 'a nested model that keeps a field wider',
    py: ['n: Home$', 'n: HomeB$'],
    ts: ['n: Home$', 'n: HomeB$'],
    value: HOME_VALUE,
    ...twinNested(['street: str | None'], 'street: string | null'),
    python: 'agrees',
  },
  {
    title: 'a nested model that keeps a field under another type',
    py: ['n: Home$', 'n: HomeB$'],
    ts: ['n: Home$', 'n: HomeB$'],
    value: HOME_VALUE,
    ...twinNested(['street: int'], 'street: number'),
    python: 'agrees',
  },
];

describe('#787 the TypeScript twin: Python is never less strict than `tsc --strict` on the old caller', () => {
  const CALLER_HEAD = ["import { Pets } from './src/index';", '', 'declare const pets: Pets;'];
  let python: Awaited<ReturnType<typeof compatDiff>>;
  let node: Awaited<ReturnType<typeof compatDiff>>;
  /** The rows whose caller, written for the old SDK, no longer compiles against the new one. */
  let broken: Set<number>;

  /** `tsc -p <root>`: the lines of `caller.ts` with a diagnostic. */
  const compile = (root: string): number[] => {
    const config = ts.parseJsonConfigFileContent(
      ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile).config,
      ts.sys,
      root,
    );
    const program = ts.createProgram(config.fileNames, config.options);
    const source = program.getSourceFile(join(root, 'caller.ts'))!;
    return program
      .getSemanticDiagnostics(source)
      .map((diagnostic) => source.getLineAndCharacterOfPosition(diagnostic.start!).line + 1);
  };

  beforeAll(async () => {
    python = await compatDiff(
      pythonExtractor,
      ...matrix(TWINS.map((twin) => ({ old: twin.py[0], new: twin.py[1], more: twin.pyMore }))),
    );
    const side = (which: 0 | 1): Files => ({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noEmit: true },
        include: ['src', 'caller.ts'],
      }),
      'src/index.ts': `${TWINS.map((twin, n) =>
        numbered(
          `${twin.tsMore?.[which] ?? ''}export interface Owner$ { ${twin.ts[0]} }\n${which === 1 ? `export interface OwnerRecord$ { ${twin.ts[1]} }\n` : ''}export interface Req$ { owner: ${which === 0 ? 'Owner$' : 'OwnerRecord$'} }\n`,
          n,
        ),
      ).join(
        '\n',
      )}\nexport declare class Pets {\n${TWINS.map((_, n) => `  create_${n}(request: Req${n}): Promise<void>;\n`).join('')}}\n`,
      // One statement per line: the line of a diagnostic names its row.
      'caller.ts': [
        ...CALLER_HEAD,
        ...TWINS.map(
          (twin, n) =>
            `declare const v_${n}: ${twin.value}; export const done_${n} = pets.create_${n}({ owner: { n: v_${n} } });`,
        ),
        '',
      ].join('\n'),
    });
    node = await compatDiff(nodeExtractor, side(0), side(1));
    expect(compile(node.oldRoot)).toEqual([]);
    broken = new Set(compile(node.newRoot).map((line) => line - CALLER_HEAD.length - 1));
  }, 120_000);

  it.each(TWINS.map((twin, n) => [twin.title, twin, n] as const))('%s', (_title, twin, n) => {
    const kept = lineOf(python.diff, `Req${n}.owner`) === FORK;
    expect(lineOf(python.diff, `Req${n}.owner`)).toBe(kept ? FORK : 'breaking');
    // Never soft-risk where the caller fails.
    if (broken.has(n)) expect(kept).toBe(false);
    expect(kept === !broken.has(n) ? 'agrees' : 'stricter').toBe(twin.python);
    // The node rule may refuse a retype whose caller compiles, never the reverse.
    if (lineOf(node.diff, `Req${n}.owner`) === FORK) expect(broken.has(n)).toBe(false);
  });

  it('agrees with the compiler on every wider row, and is stricter on five rows the table names', () => {
    expect(TWINS.filter((twin) => twin.python === 'stricter').map((twin) => twin.title)).toEqual([
      'wider inside a list',
      'wider inside a dict',
      'Any',
      'object',
      'a Literal to its type',
    ]);
    expect([...broken].sort((a, b) => a - b).map((n) => TWINS[n].title)).toEqual([
      'another type',
      'a member less',
      'may no longer be None',
      'a member replaced',
      'a Literal with a value less',
      'a list where one value was passed',
      'a nested model, a required field more',
      'a nested model that may be None, a required field more',
      'a nested model in a dict, a required field more',
      'a nested model that keeps a field under another type',
    ]);
  });
});
