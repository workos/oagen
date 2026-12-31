import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import ts from 'typescript';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { severityMeetsThreshold } from '../../src/compat/config.js';
import { diffSnapshots } from '../../src/compat/differ.js';
import type { CompatDiffResult } from '../../src/compat/differ.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { certainOutputTypes, outputTypes } from '../../src/compat/type-graph.js';
import {
  awaitedType,
  constrainedKeys,
  indexSignature,
  typeParameterConstraint,
  typesPlacedIn,
  withIndexedAccesses,
  withoutUnionMembers,
} from '../../src/compat/type-names.js';
import {
  CAN_HAVE_A_THEN,
  CLASS_PARAMETER,
  COMPOSED,
  GENERIC_FUNCTION,
  GENERIC_TYPE,
  LIBRARY_GENERIC,
  LITERAL_KEY_AFTER,
  NOT_A_PARAMETER,
  NUMBER_NAME,
  NO_CONSTRAINT,
  NO_DEFINITE_KEYS,
  NO_MEMBER_LIST,
  OWN_MEMBER,
  PLACES,
  RESOLVED_FOR_A_LITERAL_KEY,
  ROWS,
  SHADOWED,
  TYPE_ARGUMENT,
  WRITTEN,
  generated,
  inNew,
  twinOf,
} from './fixtures/indexed-access-sdks.js';
import type { GridRow, Row, Side } from './fixtures/indexed-access-sdks.js';

/**
 * #791: a required field that becomes optional on a type callers read is a
 * breaking `field_type_changed` (#772), and who reads a type is
 * `certainOutputTypes`. An indexed access by a type parameter stays in the
 * recorded text (`PetEvents[K]`), which is how a typed event emitter hands a
 * listener its payload. The walk read no type out of it, so `Pet.name` going
 * optional was not reported, though a listener written for the old SDK no
 * longer compiles.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractor
// ---------------------------------------------------------------------------

const roots: string[] = [];

function writeSdk(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-791-'));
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
async function compatDiff(oldFiles: Record<string, string>, newFiles: Record<string, string>) {
  const oldRoot = writeSdk(oldFiles);
  const newRoot = writeSdk(newFiles);
  const baseline = apiSurfaceToSnapshot(await nodeExtractor.extract(oldRoot));
  const candidate = apiSurfaceToSnapshot(await nodeExtractor.extract(newRoot));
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

/**
 * `tsc --strict --noEmit` on one file: the line of each diagnostic. With
 * `others`, the same for each of those files of the program, in that order.
 */
function compileEach(file: string, others: string[] = []): number[][] {
  const program = ts.createProgram([file], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022 });
  return [file, ...others].map((name) => {
    const source = program.getSourceFile(name)!;
    return program
      .getSemanticDiagnostics(source)
      .map((diagnostic) => source.getLineAndCharacterOfPosition(diagnostic.start!).line + 1);
  });
}
const compile = (file: string): number[] => compileEach(file)[0];

/**
 * A caller compiled against each side of an SDK pair: the lines of its
 * diagnostics against the old SDK and against the new one, and the lines of
 * the diagnostics of the SDK's own `files` on each side, which has to compile.
 */
const compiled = (result: { oldRoot: string; newRoot: string }, files = ['src/index.ts']) => {
  const side = (root: string) =>
    compileEach(
      join(root, 'caller.ts'),
      files.map((file) => join(root, file)),
    );
  const [[callerBefore, ...sdkBefore], [callerAfter, ...sdkAfter]] = [side(result.oldRoot), side(result.newRoot)];
  return { callerBefore, callerAfter, sdkErrors: [...sdkBefore, ...sdkAfter].flat() };
};

const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' }, include: ['src'] });
const nodeSdk = (source: string, more: Record<string, string> = {}): Record<string, string> => ({
  'tsconfig.json': TSCONFIG,
  'src/index.ts': source,
  ...more,
});
/** The time a test that builds several TypeScript programs may take on a loaded machine. */
const PROGRAMS = 120_000;

// ---------------------------------------------------------------------------
// The issue's SDKs
// ---------------------------------------------------------------------------

/** The issue's SDK: `PetEvents { created: Pet }`, and one member of `PetsClient`. */
const issueSdk = (
  member: string,
  side: Side,
): string => `export interface Pet { id: string; name${inNew(side, '?')}: string }
export interface PetEvents { created: Pet }
export declare class PetsClient {
  ${member}
}
`;
const issueCaller = (statement: string): string => `import { PetsClient } from './src/index';

declare const pets: PetsClient;
${statement}
`;

/** The issue's two pairs, and the three spellings it says are reported already. */
const ISSUE_PAIRS: Record<string, [member: string, caller: string]> = {
  listener: [
    'on<K extends keyof PetEvents>(event: K, listener: (payload: PetEvents[K]) => void): void;',
    "pets.on('created', (pet) => pet.name.length);",
  ],
  return: ['latest<K extends keyof PetEvents>(event: K): PetEvents[K];', "pets.latest('created').name.length;"],
  'a literal key': [
    "onCreated(listener: (payload: PetEvents['created']) => void): void;",
    'pets.onCreated((pet) => pet.name.length);',
  ],
  'keyof in a listener': [
    'onAny(listener: (payload: PetEvents[keyof PetEvents]) => void): void;',
    'pets.onAny((pet) => pet.name.length);',
  ],
  'keyof in a return': ['latestAny(): PetEvents[keyof PetEvents];', 'pets.latestAny().name.length;'],
};

const issueDiffs = new Map<string, ReturnType<typeof compatDiff>>();
/** One of the issue's pairs, extracted and diffed once. */
function issueDiff(pair: string): ReturnType<typeof compatDiff> {
  let result = issueDiffs.get(pair);
  if (result === undefined) {
    const [member, caller] = ISSUE_PAIRS[pair];
    const files = (side: Side) => nodeSdk(issueSdk(member, side), { 'caller.ts': issueCaller(caller) });
    result = compatDiff(files('old'), files('new'));
    issueDiffs.set(pair, result);
  }
  return result;
}

describe("#791 the issue's SDKs: a field becomes optional on a type handed out as `PetEvents[K]`", () => {
  it(
    'reports the field for a listener that is handed `PetEvents[K]`, and compat-diff exits 1',
    async () => {
      const result = await issueDiff('listener');
      expect(result.report).toMatchInlineSnapshot(`
        "Compat report:
          1 breaking, 0 soft-risk, 0 additive

          Breaking:
            [field_type_changed] Pet.name — Field \`name\` became optional on \`Pet\`, which callers read through \`PetsClient.on\`: its value (\`string\`) may now be missing"
      `);
      expect(result.exitCode).toBe(1);
      // The snapshot records the access as written, and the constraint of `K` beside it.
      const on = result.baseline.symbols.find((sym) => sym.fqName === 'PetsClient.on')!;
      expect(on.parameters!.map((parameter) => [parameter.type.name, parameter.localNames])).toEqual([
        ['K', { K: '<K extends keyof PetEvents>' }],
        ['(payload: PetEvents[K]) => void', { K: '<K extends keyof PetEvents>' }],
      ]);
      // And the caller written for the old SDK no longer compiles.
      expect(compiled(result)).toEqual({ callerBefore: [], callerAfter: [4], sdkErrors: [] });
    },
    PROGRAMS,
  );

  it(
    'reports the field for a method that returns `PetEvents[K]`, under the list its parameter carries',
    async () => {
      const result = await issueDiff('return');
      expect(result.report).toMatchInlineSnapshot(`
        "Compat report:
          1 breaking, 0 soft-risk, 0 additive

          Breaking:
            [field_type_changed] Pet.name — Field \`name\` became optional on \`Pet\`, which callers read through \`PetsClient.latest\`: its value (\`string\`) may now be missing"
      `);
      expect(result.exitCode).toBe(1);
      // A return carries no list of its own.
      const latest = result.baseline.symbols.find((sym) => sym.fqName === 'PetsClient.latest')!;
      expect(latest.returns).toEqual({ name: 'PetEvents[K]' });
      expect(latest.parameters!.map((parameter) => parameter.localNames)).toEqual([
        { K: '<K extends keyof PetEvents>' },
      ]);
      expect(compiled(result)).toEqual({ callerBefore: [], callerAfter: [4], sdkErrors: [] });
    },
    PROGRAMS,
  );

  it(
    'gives the line the literal key and `keyof PetEvents` have, which the type checker resolves',
    async () => {
      for (const pair of Object.keys(ISSUE_PAIRS)) {
        const result = await issueDiff(pair);
        expect(result.lines, pair).toEqual(['breaking field_type_changed Pet.name']);
        expect(result.exitCode, pair).toBe(1);
        expect(compiled(result), pair).toEqual({ callerBefore: [], callerAfter: [4], sdkErrors: [] });
      }
      // Those three record the member's type, and no access.
      const recorded = async (pair: string, method: string) => {
        const symbol = (await issueDiff(pair)).baseline.symbols.find((sym) => sym.fqName === `PetsClient.${method}`)!;
        return [...symbol.parameters!.map((parameter) => parameter.type.name), symbol.returns?.name];
      };
      expect(await recorded('a literal key', 'onCreated')).toEqual(['(payload: Pet) => void', 'void']);
      expect(await recorded('keyof in a listener', 'onAny')).toEqual(['(payload: Pet) => void', 'void']);
      expect(await recorded('keyof in a return', 'latestAny')).toEqual(['Pet']);
    },
    PROGRAMS,
  );

  it(
    'writes the change as #772 writes it, with the callable that hands the type out',
    async () => {
      const [{ old, new: now, category, severity }] = (await issueDiff('listener')).diff.changes;
      expect({ old, new: now, category, severity }).toEqual({
        old: { type: 'string', required: 'true' },
        new: { type: 'string', required: 'false', handedBy: 'PetsClient.on' },
        category: 'field_type_changed',
        severity: 'breaking',
      });
    },
    PROGRAMS,
  );

  it(
    'reports nothing against a baseline written before parameters listed their type parameters (#780)',
    async () => {
      /** A snapshot as it was written before the key: no parameter lists a name. */
      const withoutLists = (snapshot: CompatSnapshot): CompatSnapshot => ({
        ...snapshot,
        symbols: snapshot.symbols.map((sym) => ({
          ...sym,
          ...(sym.parameters === undefined
            ? {}
            : { parameters: sym.parameters.map(({ localNames: _localNames, ...parameter }) => parameter) }),
        })),
      });
      for (const pair of ['listener', 'return']) {
        const result = await issueDiff(pair);
        expect(lines(diffSnapshots(withoutLists(result.baseline), result.candidate)), pair).toEqual([]);
        expect(lines(diffSnapshots(withoutLists(result.baseline), withoutLists(result.candidate))), pair).toEqual([]);
        // The baseline says who reads: the lists of the candidate are not asked.
        expect(lines(diffSnapshots(result.baseline, withoutLists(result.candidate))), pair).toEqual([
          'breaking field_type_changed Pet.name',
        ]);
      }
    },
    PROGRAMS,
  );
});

// ---------------------------------------------------------------------------
// The matrix against tsc --strict
// ---------------------------------------------------------------------------

const suffix = (index: number) => `_${index}`;
const numbered = (text: string, index: number) => text.replaceAll('%', suffix(index));
/** Whether a symbol is one of row `index`: one of its names ends in the row's number. */
const ofRow = (symbol: string, index: number) => symbol.split('.').some((segment) => segment.endsWith(suffix(index)));

/** All rows as one SDK pair, with one caller for each row. */
async function buildMatrix(rows: Row[], check?: (oldRoot: string, newRoot: string) => string) {
  const sdk = (side: Side) => rows.map((row, index) => numbered(row.source(side), index)).join('\n');
  const caller = ["import * as sdk from './src/index';", ''];
  const rowOfLine = new Map<number, number>();
  rows.forEach((row, index) => {
    const body = numbered(
      `export async function read%(client: sdk.Client%): Promise<void> {\n  ${row.caller}\n}`,
      index,
    ).split('\n');
    for (const line of body) rowOfLine.set(caller.push(line), index);
  });
  const files = (side: Side) => nodeSdk(sdk(side), { 'caller.ts': `${caller.join('\n')}\n` });
  const result = await compatDiff(files('old'), files('new'));

  // Each side of the SDK itself has to compile: a row is evidence of a valid SDK only.
  const index = (root: string) => join(root, 'src/index.ts');
  const [callerBefore, sdkBefore] = compileEach(join(result.oldRoot, 'caller.ts'), [index(result.oldRoot)]);
  const [callerAfter, sdkAfter] = compileEach(join(result.newRoot, 'caller.ts'), [index(result.newRoot)]);
  const brokenCallers = new Set(callerAfter.map((line) => rowOfLine.get(line)));
  let brokenTypes = new Set<number>();
  if (check !== undefined) {
    const checkRoot = writeSdk({ 'check.ts': check(result.oldRoot, result.newRoot) });
    // The check's first three lines are its imports and its helper; each row has the next one.
    brokenTypes = new Set(compile(join(checkRoot, 'check.ts')).map((line) => line - 4));
  }
  return {
    baseline: result.baseline,
    sdkErrors: [sdkBefore, sdkAfter],
    compilesBefore: callerBefore,
    rows: rows.map((row, index) => {
      const own = result.diff.changes.filter((change) => change.severity !== 'additive' && ofRow(change.symbol, index));
      return {
        row,
        lines: own.map((change) =>
          `${change.severity} ${change.category} ${change.symbol}`.replaceAll(suffix(index), '%'),
        ),
        reportsBreak: own.some((change) => change.severity === 'breaking'),
        callerBreaks: brokenCallers.has(index),
        typesBreak: brokenTypes.has(index),
      };
    }),
  };
}

/** The fields `certainOutputTypes` shows a reader of and `outputTypes` does not count as read. */
const aheadOfOutputTypes = (baseline: CompatSnapshot): string[] => {
  const [seen, may] = [certainOutputTypes(baseline), outputTypes(baseline)];
  return baseline.symbols
    .filter(
      (sym) => sym.kind === 'field' && seen.requiredMember(sym) !== undefined && may.requiredMember(sym) === undefined,
    )
    .map((sym) => sym.fqName);
};

describe('#791 the matrix against tsc --strict: a member becomes optional, and an indexed access hands its type out', () => {
  /** The rows with one key, each written with the literal key: what the type checker resolves. */
  const twinned = ROWS.flatMap((row, index) => (row.single === undefined ? [] : [index]));
  let matrix: Awaited<ReturnType<typeof buildMatrix>>;
  beforeAll(async () => {
    matrix = await buildMatrix([...ROWS, ...twinned.map((index) => twinOf(ROWS[index]))]);
  }, PROGRAMS + 60_000);
  const own = () => matrix.rows.slice(0, ROWS.length);

  it('builds the table from SDKs that compile, and from callers that compile against the old SDK', () => {
    expect(matrix.sdkErrors).toEqual([[], []]);
    expect(matrix.compilesBefore).toEqual([]);
    expect(new Set(ROWS.map((row) => row.name)).size).toBe(ROWS.length);
  });

  it('reports each row as pinned', () => {
    for (const { row, lines: actual } of own()) expect(actual, row.name).toEqual(row.lines);
  });

  it('has each caller compile or break against the new SDK as its row says', () => {
    for (const { row, callerBreaks } of own()) expect(callerBreaks, row.name).toBe(row.breaks);
  });

  it('reports a break only where the caller no longer compiles', () => {
    expect(
      matrix.rows.filter((entry) => entry.reportsBreak && !entry.callerBreaks).map((entry) => entry.row.name),
    ).toEqual([]);
  });

  it('reports for a type parameter with one key what the same SDK written with the literal key reports', () => {
    expect(twinned.length).toBeGreaterThan(60);
    twinned.forEach((index, at) => {
      const [row, twin] = [matrix.rows[index], matrix.rows[ROWS.length + at]];
      // A row says so where the type checker resolves for the literal key what the walk does not read.
      expect(twin.lines, row.row.name).toEqual(row.row.literal ?? row.lines);
      expect(row.callerBreaks, row.row.name).toBe(twin.callerBreaks);
    });
  });

  it('reports more for the literal key only where the caller breaks and the row says why', () => {
    const behind = ROWS.filter((row) => row.literal !== undefined);
    expect(behind.map((row) => [row.name, row.unseen])).toEqual([
      ['Extract<T, Pet> around the access, returned', RESOLVED_FOR_A_LITERAL_KEY],
      ['Extract<T, Pet> around the access, returned in a promise', RESOLVED_FOR_A_LITERAL_KEY],
      ["Extract<T, Pet> around the access, a listener's payload", RESOLVED_FOR_A_LITERAL_KEY],
      ['Awaited<T> over a member that is an alias of a promise', CAN_HAVE_A_THEN],
      ['Awaited<T> over a member that is an intersection', CAN_HAVE_A_THEN],
      ['Exclude<T, string>, of a type and not of null or undefined', RESOLVED_FOR_A_LITERAL_KEY],
    ]);
    for (const row of behind) expect([row.breaks, row.lines], row.name).toEqual([true, []]);
  });

  it('misses a caller that no longer compiles only where the snapshot does not say, each row with its reason', () => {
    const missed = own().filter((entry) => entry.callerBreaks && !entry.reportsBreak);
    expect(missed.map((entry) => [entry.row.name, entry.row.unseen])).toEqual([
      ['a type parameter of the method has the name of the type the member holds', SHADOWED],
      ['keyof Y, another type with an index signature', NO_DEFINITE_KEYS],
      ['Exclude<keyof X, …>', NO_DEFINITE_KEYS],
      ['a conditional type', NO_DEFINITE_KEYS],
      ['a generic alias of the keys', NO_DEFINITE_KEYS],
      ['no constraint, and an index that is the type parameter amid the keys', NOT_A_PARAMETER],
      ['a type parameter that no parameter uses', NO_CONSTRAINT],
      ['a typed emitter that the client extends', CLASS_PARAMETER],
      ['a typed emitter that the client holds', CLASS_PARAMETER],
      ["X an alias with the member '404', under keyof X & string", NUMBER_NAME],
      ['X a union of two types', NO_MEMBER_LIST],
      ['X an interface that extends an instantiation', NO_MEMBER_LIST],
      ['X written with type arguments', GENERIC_TYPE],
      ['the method on an interface', GENERIC_FUNCTION],
      ["the type parameter as the argument of the SDK's generic alias of a listener", TYPE_ARGUMENT],
      ['a literal key on what the access hands out', LITERAL_KEY_AFTER],
      ["Parameters of a type parameter, a library's generic", LIBRARY_GENERIC],
      ["ReturnType of a type parameter, a library's generic", LIBRARY_GENERIC],
      ['Extract<T, Pet> around the access, returned', RESOLVED_FOR_A_LITERAL_KEY],
      ['Extract<T, Pet> around the access, returned in a promise', RESOLVED_FOR_A_LITERAL_KEY],
      ["Extract<T, Pet> around the access, a listener's payload", RESOLVED_FOR_A_LITERAL_KEY],
      ['Awaited<T> over a member that is an alias of a promise', CAN_HAVE_A_THEN],
      ['Awaited<T> over a member that is an intersection', CAN_HAVE_A_THEN],
      ['Exclude<T, string>, of a type and not of null or undefined', RESOLVED_FOR_A_LITERAL_KEY],
      ["the indexed type's own member becomes optional", OWN_MEMBER],
    ]);
    expect(ROWS.filter((row) => row.unseen !== undefined).length).toBe(missed.length);
  });

  it('shows a reader of no member that outputTypes does not count as read', () => {
    // So `newlyLeftOut`, which holds a field with a reader this walk shows or one that
    // `outputTypes` does not take for built only, gains no field from the access.
    expect(aheadOfOutputTypes(matrix.baseline)).toEqual([]);
  });

  it('counts the rows', () => {
    const count = (keep: (entry: (typeof matrix.rows)[number]) => boolean) => own().filter(keep).length;
    expect({
      rows: ROWS.length,
      reported: count((entry) => entry.reportsBreak),
      missed: count((entry) => entry.callerBreaks && !entry.reportsBreak),
      compiles: count((entry) => !entry.callerBreaks),
      withALiteralTwin: twinned.length,
    }).toMatchInlineSnapshot(`
      {
        "compiles": 53,
        "missed": 25,
        "reported": 125,
        "rows": 203,
        "withALiteralTwin": 146,
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// Every way a type text is written around the access, at every place
// ---------------------------------------------------------------------------

/**
 * Whether code written for the old SDK can stop compiling, asked of the types
 * with the type parameter chosen: the method as the new SDK declares it has to
 * be usable as the old one. It is compared as a function type, whose
 * parameters TypeScript compares strictly.
 */
const chosenCheck =
  (rows: GridRow[]) =>
  (oldRoot: string, newRoot: string): string =>
    [
      `import * as before from ${JSON.stringify(join(oldRoot, 'src/index'))};`,
      `import * as after from ${JSON.stringify(join(newRoot, 'src/index'))};`,
      'type Strict<F> = F extends (...args: infer A) => infer R ? (...args: A) => R : F;',
      ...rows.map((row, index) =>
        numbered(
          '{ const was = null! as before.Client%; const now = null! as after.Client%; ' +
            `const usable: Strict<typeof was.${row.method}<'created'>> = null! as Strict<typeof now.${row.method}<'created'>>; }`,
          index,
        ),
      ),
    ].join('\n');

/**
 * What the report says of a generated row beside what the types say:
 * `R` reported, and code written for the old SDK can break; `.` neither;
 * `m` such code can break and nothing is reported; `!` reported, and no such
 * code breaks.
 */
const verdict = (entry: { reportsBreak: boolean; typesBreak: boolean }): string =>
  entry.reportsBreak ? (entry.typesBreak ? 'R' : '!') : entry.typesBreak ? 'm' : '.';

describe('#791 every way a type text is written around the access, at every place: the line the literal key has', () => {
  const KEYED = '[K]';
  const single = WRITTEN.flatMap((way) => PLACES.map((place) => ({ way: way[1], place })));
  const composed = COMPOSED.flatMap((outer) =>
    COMPOSED.flatMap((inner) =>
      [PLACES[0], PLACES[1]].map((place) => ({ way: (type: string) => outer[1](inner[1](type)), place })),
    ),
  );
  const cells = [...single, ...composed];
  let table: Awaited<ReturnType<typeof buildMatrix>>;
  beforeAll(async () => {
    // Each cell with the type parameter, and then each with the literal key.
    const rows = [
      ...cells.map(({ way, place }) => generated(place, way, KEYED)),
      ...cells.map(({ way, place }) => generated(place, way)),
    ];
    table = await buildMatrix(rows, chosenCheck(rows));
  }, 300_000);
  const keyed = (index: number) => table.rows[index];
  const literal = (index: number) => table.rows[cells.length + index];

  it('builds the grid from SDKs that compile', () => {
    expect(table.sdkErrors).toEqual([[], []]);
  });

  it('never reports a line where no code written for the old SDK can break', () => {
    expect(table.rows.filter((entry) => verdict(entry) === '!').map((entry) => entry.row.name)).toEqual([]);
    // Nothing but the one member changes in a row.
    for (const { lines: actual, row } of table.rows) {
      expect(
        actual.every((line) => line === 'breaking field_type_changed Pet%.name'),
        row.name,
      ).toBe(true);
    }
  });

  it('shows a reader of no member that outputTypes does not count as read', () => {
    expect(aheadOfOutputTypes(table.baseline)).toEqual([]);
  });

  it('reports each cell as the same SDK written with the literal key is reported, and breaks as it does', () => {
    cells.forEach((_, index) => {
      expect(keyed(index).lines, keyed(index).row.name).toEqual(literal(index).lines);
      expect(keyed(index).typesBreak, keyed(index).row.name).toBe(literal(index).typesBreak);
    });
  });

  it('reports each way of writing the type at each place as pinned', () => {
    const rows = WRITTEN.map(
      (way, i) => `${PLACES.map((_, j) => verdict(keyed(i * PLACES.length + j))).join(' ')}  ${way[0]}`,
    );
    // Columns: returned, parameter, callback's parameter, callback's result.
    expect(rows).toMatchInlineSnapshot(`
      [
        "R . R .  T",
        "R . R .  T | null",
        "R . R .  T | undefined",
        "R . R .  NonNullable<T>",
        "R . R .  Awaited<T>",
        "R . R .  Exclude<T, undefined>",
        "R . R .  NonNullable<Awaited<T>>",
        ". . . .  T | Partial<T>",
        ". . . .  T & { name: string }",
        "R . R .  T & { name?: string }",
        "R . R .  T & { tag: string }",
        ". . . .  T & Named",
        "R . R .  T & Tagged",
        ". . . .  T | Draft",
        "R . R .  T | T[]",
        ". . . .  T[] | Draft[]",
        "R . R .  (T & Partial<T>) | null",
        "R . R .  T | (Named & Tagged)",
        ". . . .  T | (Draft & Noted)",
        ". . . .  Omit<T | null, "id">",
        ". . . .  T | { id?: string; name?: string }",
        "R . R .  T | { id: string; name: string }",
        "m . m .  T | Date",
        "m . m .  T | Record<string, string>",
        "R . R .  T[]",
        "R . R .  readonly T[]",
        "R . R .  [T, string]",
        "R . R .  { value: T }",
        "R . R .  { value?: T }",
        "R . R .  { [key: string]: T }",
        "R . R .  Promise<T>",
        "R . R .  Array<T>",
        "R . R .  Set<T>",
        "R . R .  Map<string, T>",
        "R . R .  Record<string, T>",
        "R . R .  Readonly<T>",
        ". . . .  Partial<T>",
        ". . . .  Required<T>",
        "R . R .  Pick<T, "name">",
        ". . . .  Pick<T, "id">",
        "R . R .  Omit<T, "id">",
        ". . . .  Omit<T, "name">",
        "R . R .  () => T",
        ". R . R  (value: T) => void",
        ". R . R  (value?: T) => void",
        "R . R .  (listener: (value: T) => void) => void",
        "R . R .  { get: () => T }",
        ". R . R  { set: (value: T) => void }",
        "R . R .  Page<T>",
        ". R . R  Sink<T>",
        "R R R R  Cell<T>",
        "R . R .  Emitter<T>",
        ". . . .  Sketch<T>",
        ". R . R  Handler<T>",
        "R . R .  Maker<T>",
        "R . R .  Maybe<T>",
        "m . m .  Paged<T>, a class",
        "m . m .  AsyncGenerator<T>",
        ". . . .  WritableStream<T>",
      ]
    `);
  });

  it('reports one way of writing the type around another as pinned, returned and taken', () => {
    const grid = (place: number) =>
      COMPOSED.map(
        (outer, i) =>
          `${COMPOSED.map((_, j) => verdict(keyed(single.length + (i * COMPOSED.length + j) * 2 + place))).join(' ')}  ${outer[0]}`,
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

// ---------------------------------------------------------------------------
// A member whose text uses a name its module keeps to itself
// ---------------------------------------------------------------------------

describe('#791 a member whose type text uses a name the SDK declares for itself', () => {
  it(
    'does not read the member as the type the snapshot declares under that name',
    async () => {
      // `events.ts` has a `Pet` of its own, which does not change. The entry
      // point exports another `Pet`, whose `name` becomes optional.
      const files = (side: Side) => ({
        'tsconfig.json': TSCONFIG,
        'src/index.ts': `export interface Pet { id: string; name${inNew(side, '?')}: string }
export type { PetEvents } from './events';
export { PetsClient } from './client';
`,
        'src/events.ts': `interface Pet { id: string; name: string }
export interface PetEvents { created: Pet }
`,
        'src/client.ts': `import type { PetEvents } from './events';
export declare class PetsClient {
  on<K extends keyof PetEvents>(event: K, listener: (payload: PetEvents[K]) => void): void;
}
`,
        'caller.ts': issueCaller("pets.on('created', (pet) => pet.name.length);"),
      });
      const result = await compatDiff(files('old'), files('new'));
      const created = result.baseline.symbols.find((sym) => sym.fqName === 'PetEvents.created')!;
      expect(created.typeRef).toEqual({ name: 'Pet' });
      expect(Object.keys(created.localNames as object)).toEqual(['Pet']);
      expect(result.lines).toEqual([]);
      expect(compiled(result, ['src/index.ts', 'src/events.ts', 'src/client.ts'])).toEqual({
        callerBefore: [],
        callerAfter: [],
        sdkErrors: [],
      });
    },
    PROGRAMS,
  );
});

// ---------------------------------------------------------------------------
// A name in the constraint that the SDK declares for itself
// ---------------------------------------------------------------------------

describe('#791 a name in the constraint that the SDK declares for itself', () => {
  const pet = (side: Side) => `export interface Pet { id: string; name${inNew(side, '?')}: string }\n`;
  const EVENTS = `export interface Tombstone { id: string }
export interface Events { created: Pet; removed: Tombstone }
`;
  const client = (constraint: string) =>
    `export declare class PetsClient { on<K extends ${constraint}>(event: K, listener: (payload: Events[K]) => void): void; }\n`;
  const REMOVED = "pets.on('removed', (gone) => gone.id.length);";
  const CREATED = "pets.on('created', (pet) => pet.name.length);";
  /** One SDK pair of its own: a name a module declares for itself is that name for the whole module. */
  const pair = async (caller: string, files: (side: Side) => Record<string, string>) => {
    const sdk = (side: Side) => ({ 'tsconfig.json': TSCONFIG, 'caller.ts': issueCaller(caller), ...files(side) });
    const result = await compatDiff(sdk('old'), sdk('new'));
    const on = result.baseline.symbols.find((sym) => sym.fqName === 'PetsClient.on')!;
    return {
      lines: result.lines,
      lists: Object.keys((on.parameters![1].localNames ?? {}) as object),
      ...compiled(result, Object.keys(files('old'))),
    };
  };
  const compiles = { sdkErrors: [], callerBefore: [], callerAfter: [] };

  it(
    "does not read a module's own `Extract` as TypeScript's",
    async () => {
      // `Extract<keyof Events, string>` is `'removed'` here: no caller is handed a `Pet`.
      const own = (side: Side) => ({
        'src/index.ts': `${pet(side)}${EVENTS}type Extract<T, U> = 'removed';\n${client('Extract<keyof Events, string>')}`,
      });
      expect(await pair(REMOVED, own)).toEqual({ ...compiles, lines: [], lists: ['Extract', 'K'] });
      // The same from another module of the SDK.
      const imported = (side: Side) => ({
        'src/index.ts': `${pet(side)}${EVENTS}export { PetsClient } from './client';\n`,
        'src/util.ts': "export type Extract<T, U> = 'removed';\n",
        'src/client.ts': `import type { Events } from './index';\nimport type { Extract } from './util';\n${client('Extract<keyof Events, string>')}`,
      });
      expect(await pair(REMOVED, imported)).toEqual({ ...compiles, lines: [], lists: ['Extract', 'K'] });
      // And where the entry point exports it, so that the snapshot declares it.
      const exported = (side: Side) => ({
        'src/index.ts': `${pet(side)}${EVENTS}export type Extract<T, U> = 'removed';\n${client('Extract<keyof Events, string>')}`,
      });
      expect(await pair(REMOVED, exported)).toEqual({ ...compiles, lines: [], lists: ['K'] });
    },
    PROGRAMS,
  );

  it(
    "reads TypeScript's `Extract`, and gives up a module's own that means the same",
    async () => {
      const builtIn = (side: Side) => ({
        'src/index.ts': `${pet(side)}${EVENTS}${client('Extract<keyof Events, string>')}`,
      });
      expect(await pair(CREATED, builtIn)).toEqual({
        ...compiles,
        callerAfter: [4],
        lines: ['breaking field_type_changed Pet.name'],
        lists: ['K'],
      });
      // The text of the module's own `Extract` is not read for what it comes to.
      const same = (side: Side) => ({
        'src/index.ts': `${pet(side)}${EVENTS}type Extract<T, U> = T extends U ? T : never;\n${client('Extract<keyof Events, string>')}`,
      });
      expect(await pair(CREATED, same)).toEqual({ ...compiles, callerAfter: [4], lines: [], lists: ['Extract', 'K'] });
    },
    PROGRAMS,
  );

  it(
    'does not follow a name to the alias or the type the snapshot declares, where a module has its own',
    async () => {
      // `client.ts` has an `EventName` of its own; the entry point exports another.
      const alias = (side: Side) => ({
        'src/index.ts': `${pet(side)}${EVENTS}export type EventName = keyof Events;\nexport { PetsClient } from './client';\n`,
        'src/client.ts': `import type { Events } from './index';\ntype EventName = 'removed';\n${client('EventName')}`,
      });
      expect(await pair(REMOVED, alias)).toEqual({ ...compiles, lines: [], lists: ['EventName', 'K'] });
      // `client.ts` has an `Events` of its own in the constraint, and indexes the exported one.
      const type = (side: Side) => ({
        'src/index.ts': `${pet(side)}${EVENTS}export { PetsClient } from './client';\n`,
        'src/client.ts': `import type { Events as All } from './index';
interface Events { removed: unknown }
export declare class PetsClient { on<K extends keyof Events>(event: K, listener: (payload: All[K]) => void): void; }
`,
      });
      expect(await pair(REMOVED, type)).toEqual({ ...compiles, lines: [], lists: ['Events', 'K'] });
    },
    PROGRAMS,
  );
});

// ---------------------------------------------------------------------------
// A generic around the access that the SDK declares for itself
// ---------------------------------------------------------------------------

describe('#791 a generic around the access with a name the SDK declares for itself', () => {
  const pet = (side: Side) => `export interface Pet { id: string; name${inNew(side, '?')}: string }\n`;
  const EVENTS = `export interface Tombstone { id: string }
export interface Events { created: Pet; removed: Tombstone }
`;
  /** A `NonNullable` of the module's own that is not TypeScript's: it comes to `Tombstone`. */
  const OWN = 'type NonNullable<T> = T extends { id: unknown } ? Tombstone : T;\n';
  const GET = 'get<K extends keyof Events>(event: K): NonNullable<Events[K]>;';
  const ON = 'on<K extends keyof Events>(event: K, listener: (payload: NonNullable<Events[K]>) => void): void;';
  const client = (members: string) => `export declare class PetsClient { ${members} }\n`;
  const pair = async (caller: string, index: (side: Side) => string) => {
    const sdk = (side: Side) => ({
      'tsconfig.json': TSCONFIG,
      'caller.ts': issueCaller(caller),
      'src/index.ts': index(side),
    });
    const result = await compatDiff(sdk('old'), sdk('new'));
    return { lines: result.lines, ...compiled(result) };
  };
  const compiles = { sdkErrors: [], callerBefore: [], callerAfter: [] };
  const GONE = "pets.get('created').id.length;";

  it(
    "does not read the generic as TypeScript's where a list of the snapshot has its name",
    async () => {
      // In a parameter: the parameter lists the name.
      expect(
        await pair(
          "pets.on('created', (gone) => gone.id.length);",
          (side) => `${pet(side)}${EVENTS}${OWN}${client(ON)}`,
        ),
      ).toEqual({ ...compiles, lines: [] });
      // In a return, which carries no list: a parameter of another method of the class lists it.
      const beside = `${GET} put<T>(value: NonNullable<T>): void;`;
      expect(await pair(GONE, (side) => `${pet(side)}${EVENTS}${OWN}${client(beside)}`)).toEqual({
        ...compiles,
        lines: [],
      });
      // And a parameter of a method of another class does.
      const elsewhere = `${client(GET)}export declare class Other { put<T>(value: NonNullable<T>): void; }\n`;
      expect(await pair(GONE, (side) => `${pet(side)}${EVENTS}${OWN}${elsewhere}`)).toEqual({ ...compiles, lines: [] });
      // Where the entry point exports it, the snapshot declares it.
      expect(await pair(GONE, (side) => `${pet(side)}${EVENTS}export ${OWN}${client(GET)}`)).toEqual({
        ...compiles,
        lines: [],
      });
    },
    PROGRAMS,
  );

  it(
    "reads it as TypeScript's in a return where no list of the snapshot has its name: a return carries no list",
    async () => {
      // A module's own `Awaited` that means what TypeScript's means, as an SDK for an older
      // compiler declares one: the caller breaks, and the line is there.
      const polyfill = 'type Awaited<T> = T extends PromiseLike<infer U> ? U : T;\n';
      const awaited = client('get<K extends keyof Events>(event: K): Awaited<Events[K]>;');
      expect(
        await pair("pets.get('created').name.length;", (side) => `${pet(side)}${EVENTS}${polyfill}${awaited}`),
      ).toEqual({
        ...compiles,
        callerAfter: [4],
        lines: ['breaking field_type_changed Pet.name'],
      });
      // A known false line. A module's own conditional `NonNullable` that means something else
      // comes to `Tombstone` here, the caller compiles against both SDKs, and the line is there.
      // The snapshot cannot tell: a return carries no `localNames`, the type is not exported, and
      // no parameter, field or alias of the SDK uses the name, so no list has it. The same text is
      // TypeScript's `NonNullable` in each SDK that does not declare one. To record `localNames`
      // on a return in the extractor closes it.
      expect(await pair(GONE, (side) => `${pet(side)}${EVENTS}${OWN}${client(GET)}`)).toEqual({
        ...compiles,
        lines: ['breaking field_type_changed Pet.name'],
      });
    },
    PROGRAMS,
  );

  it(
    "gives up a module's own generic that means what TypeScript's means, where a parameter lists it",
    async () => {
      const polyfill = 'type Awaited<T> = T extends PromiseLike<infer U> ? U : T;\n';
      const on = client('on<K extends keyof Events>(event: K, listener: (payload: Awaited<Events[K]>) => void): void;');
      expect(
        await pair("pets.on('created', (pet) => pet.name.length);", (side) => `${pet(side)}${EVENTS}${polyfill}${on}`),
      ).toEqual({ ...compiles, callerAfter: [4], lines: [] });
    },
    PROGRAMS,
  );
});

// ---------------------------------------------------------------------------
// The readers of a type text
// ---------------------------------------------------------------------------

describe('#791 withIndexedAccesses', () => {
  const asked: string[] = [];
  /** Writes `PetEvents[K]` as `answer`, and notes each access it is asked of. */
  const written = (text: string, answer = 'Pet'): string => {
    asked.length = 0;
    return withIndexedAccesses(text, (type, index) => {
      asked.push(`${type}[${index}]`);
      return type === 'PetEvents' && index === 'K' ? answer : undefined;
    });
  };

  it.each([
    ['PetEvents[K]', 'Pet'],
    ['(payload: PetEvents[K]) => void', '(payload: Pet) => void'],
    ['Promise<PetEvents[K]>', 'Promise<Pet>'],
    ['PetEvents[K][]', 'Pet[]'],
    ['PetEvents[K] | undefined', 'Pet | undefined'],
    ['[PetEvents[K], PetEvents[K]]', '[Pet, Pet]'],
    ['{ value: PetEvents[K]; }', '{ value: Pet; }'],
    ['Handler<PetEvents[K]>', 'Handler<Pet>'],
    // What follows the access stays: a literal key, another index.
    ['PetEvents[K]["owner"]', 'Pet["owner"]'],
    ['PetEvents[K][J]', 'Pet[J]'],
  ])('writes `%s` as `%s`', (text, expected) => {
    expect(written(text)).toBe(expected);
  });

  it.each([
    ['PetEvents[K]', '(Pet | undefined)'],
    ['PetEvents[K][]', '(Pet | undefined)[]'],
    ['Promise<PetEvents[K]>', 'Promise<(Pet | undefined)>'],
    ['(payload: PetEvents[K]) => void', '(payload: (Pet | undefined)) => void'],
  ])('writes `%s` in parentheses where the answer is more than a name: `%s`', (text, expected) => {
    expect(written(text, 'Pet | undefined')).toBe(expected);
    expect(written(text, '() => Pet')).toBe(expected.replace('Pet | undefined', '() => Pet'));
  });

  it.each([
    // No name indexes these.
    'Pet[]',
    'Pet["owner"]',
    "PetEvents['created']",
    'PetEvents[keyof PetEvents]',
    'PetEvents[K & string]',
    'Promise<PetEvents>[K]',
    '(typeof events)[K]',
    '{ [key: string]: PetEvents; }',
    // A string literal is no type text.
    '"PetEvents[K]"',
    "'PetEvents[K]' | `PetEvents[K]`",
    // The end of a longer name is not the name.
    'ÄPetEvents[K]',
    'Großer.PetEvents[K]',
    // An access the writer has no answer for.
    'OtherEvents[K]',
    'PetEvents[J]',
    'PetEvents[number]',
  ])('leaves `%s` as it is', (text) => {
    expect(written(text)).toBe(text);
  });

  it('asks of each access a name indexes, by the whole name path, and of nothing else', () => {
    written('models.PetEvents[K] | MyPetEvents[K] | PetEvents[number] | Pet[] | Pet["owner"] | "A[B]"');
    expect(asked).toEqual(['models.PetEvents[K]', 'MyPetEvents[K]', 'PetEvents[number]']);
  });

  it('makes one pass: an answer is not read for accesses again', () => {
    expect(written('PetEvents[K]', 'PetEvents[K]')).toBe('(PetEvents[K])');
    expect(written('Promise<PetEvents[K]>', 'Other[K] | PetEvents[K]')).toBe('Promise<(Other[K] | PetEvents[K])>');
  });

  it('gives a text that typesPlacedIn reads, where it reads no access', () => {
    const declares = (name: string) => name === 'Pet' || name === 'PetEvents';
    const placed = (text: string) =>
      typesPlacedIn(text, { declares })
        .map((found) => found.name)
        .filter(declares);
    for (const text of ['PetEvents[K]', '(payload: PetEvents[K]) => void', 'Promise<PetEvents[K]>', 'PetEvents[K][]']) {
      expect(placed(text), text).toEqual([]);
      expect(placed(written(text)), text).toEqual(['Pet']);
      expect(placed(written(text, 'Pet | undefined')), text).toEqual(['Pet']);
    }
  });
});

describe('#791 withIndexedAccesses: a generic the caller resolves around an access', () => {
  const asked: string[] = [];
  /** `PetEvents[K]` as `answer`, with `Unwrap<…>` resolved to its argument and `Keep<…>` not resolved. */
  const written = (text: string, answer = 'Pet'): string => {
    asked.length = 0;
    return withIndexedAccesses(
      text,
      (type, index) => (type === 'PetEvents' && index === 'K' ? answer : undefined),
      new Map<string, (args: string[]) => string | undefined>([
        [
          'Unwrap',
          (args: string[]) => {
            asked.push(args.join(' ; '));
            return args[0];
          },
        ],
        ['Keep', () => undefined],
      ]),
    );
  };

  it.each([
    ['Unwrap<PetEvents[K]>', 'Pet'],
    ['Promise<Unwrap<PetEvents[K]>>', 'Promise<Pet>'],
    ['(payload: Unwrap<PetEvents[K]>) => void', '(payload: Pet) => void'],
    ['Unwrap<PetEvents[K]>[]', 'Pet[]'],
    ['Unwrap<Unwrap<PetEvents[K]>>', 'Pet'],
    ['Unwrap<Promise<PetEvents[K]>>', '(Promise<Pet>)'],
    ['Unwrap<PetEvents[K], undefined>', 'Pet'],
    // Without an answer the generic stays, around the written-out arguments.
    ['Keep<PetEvents[K]>', 'Keep<Pet>'],
    ['Unwrap<Keep<PetEvents[K]>>', '(Keep<Pet>)'],
    ['Keep<Unwrap<PetEvents[K]>>', 'Keep<Pet>'],
  ])('writes `%s` as `%s`', (text, expected) => {
    expect(written(text)).toBe(expected);
  });

  it('hands the generic its arguments, each with its accesses written out', () => {
    written('Unwrap<PetEvents[K] | null, "a,b" | undefined>', 'Pet | undefined');
    expect(asked).toEqual(['(Pet | undefined) | null ; "a,b" | undefined']);
  });

  it.each([
    // No access under the generic was written out: the text is the one the snapshot holds.
    'Unwrap<Pet>',
    'Unwrap<PetEvents[J]>',
    'Unwrap<OtherEvents[K]>',
    'Promise<Unwrap<Pet | null>>',
    // No generic of that name: a longer name, a name with no arguments, a string.
    'MyUnwrap<Pet>',
    'Unwrap',
    '"Unwrap<PetEvents[K]>"',
    // Brackets that do not pair up.
    'Unwrap<Pet',
  ])('leaves `%s` as it is, and asks nothing of the generic', (text) => {
    expect(written(text)).toBe(text);
    expect(asked).toEqual([]);
  });
});

describe('#791 withoutUnionMembers and awaitedType', () => {
  const ABSENT = new Set(['null', 'undefined']);

  it.each([
    ['Pet', 'Pet'],
    ['Pet | undefined', 'Pet'],
    ['null | Pet | undefined', 'Pet'],
    ['(Pet | null)', 'Pet'],
    ['Pet | Owner | null', 'Pet | Owner'],
    ['Pet[] | undefined', 'Pet[]'],
    ['(() => Pet) | undefined', '() => Pet'],
    ['(() => Pet) | Owner | undefined', '(() => Pet) | Owner'],
    ['() => Pet | undefined', '() => Pet | undefined'],
    ['(Pet & Tagged) | null', 'Pet & Tagged'],
    ['Promise<Pet | null>', 'Promise<Pet | null>'],
    ['MaybePet', 'MaybePet'],
    ['null | undefined', 'never'],
  ])('takes `null` and `undefined` out of `%s`: `%s`', (text, expected) => {
    expect(withoutUnionMembers(text, ABSENT)).toBe(expected);
  });

  it('takes out the members it is given, and no other', () => {
    expect(withoutUnionMembers('Pet | null | undefined', new Set(['undefined']))).toBe('Pet | null');
    expect(withoutUnionMembers('Pet | null', new Set())).toBe('Pet | null');
  });

  it.each(['Pet extends Owner ? Pet | null : Owner', 'value is Pet | null', 'Promise<Pet', ''])(
    'takes nothing out of `%s`, whose union it cannot take apart',
    (text) => {
      expect(withoutUnionMembers(text, ABSENT)).toBeUndefined();
    },
  );

  const declared = new Set(['Pet', 'Owner', 'Page']);
  /** A declared type has no `then` here, and nothing else is known to have none. */
  const awaited = (text: string, declares: (name: string) => boolean = () => false) =>
    awaitedType(text, (member) => declared.has(member.replace(/<.*>$/, '')), declares);

  it.each([
    ['Pet', 'Pet'],
    ['Promise<Pet>', 'Pet'],
    ['PromiseLike<Pet>', 'Pet'],
    ['Promise<Promise<Pet>>', 'Pet'],
    ['Promise<Pet> | null', 'Pet | null'],
    ['Promise<Pet | undefined> | Owner', 'Pet | undefined | Owner'],
    ['Promise<Pet> | Pet', 'Pet'],
    ['Pet | undefined', 'Pet | undefined'],
    ['Page<Pet>', 'Page<Pet>'],
    // A value that is no object, an array, a tuple and a function have no `then`.
    ['string | Promise<number>', 'string | number'],
    ['Promise<Pet[]>', 'Pet[]'],
    ['readonly Pet[] | [Pet, Owner]', 'readonly Pet[] | [Pet, Owner]'],
    ['Promise<() => Pet>', '() => Pet'],
    ['Promise<() => Pet> | Owner', '(() => Pet) | Owner'],
    ['Promise<Pet>[]', 'Promise<Pet>[]'],
  ])('settles `%s` to `%s`', (text, expected) => {
    expect(awaited(text)).toBe(expected);
  });

  it.each([
    // A member that is not known to have no `then`.
    'Later',
    'Promise<Later>',
    'Pet | Later',
    'Pet & Tagged',
    'Thenable<Pet>',
    'PetEvents[J]',
    '{ then(): void; }',
    'unknown',
    // A text whose union this cannot take apart.
    'Pet extends Owner ? Promise<Pet> : Owner',
    'Promise<Pet',
  ])('does not settle `%s`', (text) => {
    expect(awaited(text)).toBeUndefined();
  });

  it("reads `Promise` as TypeScript's unless the SDK declares a type of that name", () => {
    expect(awaited('Promise<Pet>', (name) => name === 'Promise')).toBeUndefined();
    expect(awaited('PromiseLike<Pet>', (name) => name === 'Promise')).toBe('Pet');
  });
});

describe('#791 typeParameterConstraint', () => {
  it.each([
    ['<K extends keyof PetEvents>', 'keyof PetEvents'],
    ["<K extends 'created'>", "'created'"],
    ['<K extends "created" | "removed">', '"created" | "removed"'],
    // A default does not limit what a caller chooses.
    ["<K extends keyof PetEvents = 'created'>", 'keyof PetEvents'],
    ['<V, K extends keyof PetEvents, W = string>', 'keyof PetEvents'],
    ['<const K extends keyof PetEvents>', 'keyof PetEvents'],
    ['<K extends Extract<keyof PetEvents, string>>', 'Extract<keyof PetEvents, string>'],
    ['<K extends {\n    a: string;\n}>', '{\n    a: string;\n}'],
    ['  <K extends keyof PetEvents>  ', 'keyof PetEvents'],
  ])('reads the constraint of `K` out of `%s`', (list, expected) => {
    expect(typeParameterConstraint(list, 'K')).toBe(expected);
  });

  it.each([
    // No constraint, or no such parameter.
    '<K>',
    "<K = 'created'>",
    '<J extends keyof PetEvents>',
    '<>',
    '',
    // The list of a class, an interface, an alias or a function declaration.
    'class <K extends keyof PetEvents>',
    'interface <K extends keyof PetEvents>',
    'type <K extends keyof PetEvents>',
    'function <K extends keyof PetEvents>',
    // Two lists in one text, or one that declares the name twice.
    '<K extends keyof PetEvents>\n<K extends keyof OtherEvents>',
    '<K extends keyof PetEvents>\nclass <K>',
    '<K extends keyof PetEvents, K extends string>',
    // A text that is no list.
    'interface K { id: string; }',
    'K extends keyof PetEvents',
    '<K extends keyof PetEvents',
    '<K extends Array<string>',
    '<K extends keyof PetEvents>(event: K) => void',
    // A parameter this does not read can be the one asked for.
    '<in out K extends keyof PetEvents>',
  ])('reads no constraint of `K` out of `%s`', (list) => {
    expect(typeParameterConstraint(list, 'K')).toBeUndefined();
  });
});

describe('#791 constrainedKeys', () => {
  it.each([
    ["'created'", { keys: ['created'] }],
    ['"created" | "removed"', { keys: ['created', 'removed'] }],
    ["('created' | 'removed')", { keys: ['created', 'removed'] }],
    ['keyof PetEvents', { keyof: 'PetEvents', strings: false }],
    ['(keyof PetEvents)', { keyof: 'PetEvents', strings: false }],
    ['keyof PetEvents & string', { keyof: 'PetEvents', strings: true }],
    ['string & keyof PetEvents', { keyof: 'PetEvents', strings: true }],
    ['Extract<keyof PetEvents, string>', { keyof: 'PetEvents', strings: true }],
    ['EventName', { name: 'EventName' }],
  ])('reads `%s`', (constraint, expected) => {
    const keys = constrainedKeys(constraint);
    expect(keys !== undefined && 'keys' in keys ? { keys: [...keys.keys] } : keys).toEqual(expected);
  });

  it.each([
    "Exclude<keyof PetEvents, 'removed'>",
    'Extract<keyof PetEvents, number>',
    'Extract<keyof PetEvents, string, string>',
    'keyof PetEvents & number',
    'keyof PetEvents & string & number',
    'string & string',
    'keyof PetEvents | "extra"',
    '"created" | EventName',
    'keyof Events<Pet>',
    'keyof models.PetEvents',
    'keyof typeof events',
    "PetEvents extends object ? 'created' : never",
    'Keys<PetEvents>',
    '`created_${string}`',
    '0 | 1',
    '',
  ])('reads no keys out of `%s`', (constraint) => {
    expect(constrainedKeys(constraint)).toBeUndefined();
  });

  it("reads `Extract` as TypeScript's unless the SDK declares a type of that name", () => {
    expect(constrainedKeys('Extract<keyof PetEvents, string>', () => false)).toEqual({
      keyof: 'PetEvents',
      strings: true,
    });
    expect(constrainedKeys('Extract<keyof PetEvents, string>', (name) => name === 'Extract')).toBeUndefined();
  });
});

describe('#791 indexSignature', () => {
  it.each([
    ['[key: string]: Pet', { key: 'string', type: 'Pet' }],
    ['readonly [key: string]: Pet', { key: 'string', type: 'Pet' }],
    ['[key: number]: Pet | Owner', { key: 'number', type: 'Pet | Owner' }],
    ['[key: `data-${string}`]: (pet: Pet) => void', { key: '`data-${string}`', type: '(pet: Pet) => void' }],
    ['[key: string]: { pet: Pet; }', { key: 'string', type: '{ pet: Pet; }' }],
  ])('reads `%s`', (member, expected) => {
    expect(indexSignature(member)).toEqual(expected);
  });

  it.each([
    '(id: string): Pet',
    'new (name: string): Pet',
    '[K in Keys]: Pet',
    '[key: string]',
    'key: Pet',
    '[key: string]:',
    '',
  ])('reads no index signature out of `%s`', (member) => {
    expect(indexSignature(member)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// certainOutputTypes, on snapshots written by hand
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
/** A type whose members the snapshot records, as the `nodeExtractor` writes an interface. */
const type = (name: string, extra: Partial<CompatSymbol> = {}) =>
  symbol('alias', name, { extends: [], hasUnlistedMembers: false, ...extra });
const field = (owner: string, name: string, typeText: string, extra: Partial<CompatSymbol> = {}) =>
  symbol('field', `${owner}.${name}`, { ownerFqName: owner, typeRef: { name: typeText }, optional: false, ...extra });
/** A parameter with its type text and what it lists as the SDK's own names. */
const parameter = (typeText: string, localNames?: unknown, position = 0) => ({
  publicName: `p${position}`,
  position,
  required: true,
  nullable: false,
  hasDefault: false,
  passing: 'positional' as const,
  type: { name: typeText },
  sensitivity: { order: true, publicName: false, requiredness: true, type: true },
  ...(localNames === undefined ? {} : { localNames }),
});
const method = (fqName: string, returns: string | undefined, ...parameters: ReturnType<typeof parameter>[]) =>
  symbol('callable', fqName, {
    ownerFqName: fqName.slice(0, fqName.lastIndexOf('.')),
    parameters: parameters.map((entry, position) => ({ ...entry, position })) as never,
    ...(returns === undefined ? {} : { returns: { name: returns } }),
  });
const snapshot = (...symbols: CompatSymbol[]): CompatSnapshot => ({
  schemaVersion: '1',
  source: { extractedAt: '2026-01-01T00:00:00.000Z', language: 'node' },
  policies: getDefaultPolicy('node'),
  symbols,
});

const LIST = '<K extends keyof PetEvents>';
const NAME = field('Pet', 'name', 'string');
const pet = [type('Pet'), field('Pet', 'id', 'string'), NAME];
const events = [type('PetEvents'), field('PetEvents', 'created', 'Pet')];
const client = symbol('service_accessor', 'Pets');
const LISTENER = '(payload: PetEvents[K]) => void';
/** A listener that is handed `PetEvents[K]`, under what its parameter lists: `K` with `LIST`
 *  where nothing is given, and no list where `undefined` is. */
const on = (...given: [localNames?: unknown, text?: string]) =>
  method('Pets.on', 'void', parameter(given[1] ?? LISTENER, given.length === 0 ? { K: LIST } : given[0]));
/** The callable through which callers read `Pet.name`, in a snapshot with these symbols. */
const reads = (...symbols: CompatSymbol[]) =>
  certainOutputTypes(snapshot(client, ...pet, ...symbols)).requiredMember(NAME);

describe('#791 certainOutputTypes: an indexed access by a type parameter', () => {
  it('hands out the type of each member the parameter can name', () => {
    expect(reads(...events, on())).toBe('Pets.on');
    // A parameter callers build hands nothing out.
    expect(reads(...events, method('Pets.emit', 'void', parameter('PetEvents[K]', { K: LIST })))).toBeUndefined();
    // The indexed type itself is not handed out: only what its members hold.
    const handed = certainOutputTypes(snapshot(client, ...pet, ...events, on()));
    expect([...handed]).toEqual([['Pet', 'Pets.on']]);
    expect(handed.requiredMember(events[1])).toBeUndefined();
  });

  it.each([
    ['one list that a signature declares for itself', { K: LIST }, 'Pets.on'],
    ['a list with a default', { K: "<K extends keyof PetEvents = 'created'>" }, 'Pets.on'],
    ['a literal key', { K: "<K extends 'created'>" }, 'Pets.on'],
    ['no list', undefined, undefined],
    ['a list with no text', { K: null }, undefined],
    ['a list that does not have the name', { J: LIST }, undefined],
    ['the list of a class', { K: 'class <K extends keyof PetEvents>' }, undefined],
    ['the list of an interface', { K: 'interface <K extends keyof PetEvents>' }, undefined],
    ['two lists in one text', { K: `${LIST}\nclass <K>` }, undefined],
    ['a list that declares another parameter', { K: '<J extends keyof PetEvents>' }, undefined],
    ['a parameter without a constraint', { K: '<K>' }, undefined],
    ['a literal key of no member', { K: "<K extends 'removed'>" }, undefined],
    ['a constraint on another type', { K: '<K extends keyof OtherEvents>' }, undefined],
    ['a constraint that gives no definite keys', { K: "<K extends Exclude<keyof PetEvents, 'x'>>" }, undefined],
    ['the indexed type listed as a name of the SDK', { K: LIST, PetEvents: 'interface PetEvents { }' }, undefined],
    [
      'the type in the constraint listed as a name of the SDK',
      { K: '<K extends keyof Events>', Events: null },
      undefined,
    ],
  ])('reads the access under %s', (_, localNames, expected) => {
    expect(reads(...events, type('OtherEvents'), on(localNames))).toBe(expected);
  });

  it('never throws on a `localNames` of any kind, and reads the access under a list only', () => {
    const odd = [
      undefined,
      null,
      true,
      false,
      0,
      1,
      '',
      LIST,
      [],
      [LIST],
      {},
      { K: 1 },
      { K: {} },
      { K: [LIST] },
      { K: true },
    ];
    for (const localNames of odd) {
      const kind = JSON.stringify(localNames);
      expect(reads(...events, on(localNames)), kind).toBeUndefined();
      expect(reads(...events, method('Pets.latest', 'PetEvents[K]', parameter('K', localNames))), kind).toBeUndefined();
    }
  });

  it('reads a return under the lists of the parameters of its own callable', () => {
    const key = (localNames: unknown = { K: LIST }) => parameter('K', localNames);
    expect(reads(...events, method('Pets.latest', 'PetEvents[K]', key()))).toBe('Pets.latest');
    expect(reads(...events, method('Pets.latest', 'Promise<PetEvents[K] | undefined>', key()))).toBe('Pets.latest');
    // No parameter uses the type parameter: its constraint is recorded nowhere.
    expect(reads(...events, method('Pets.pick', 'PetEvents[K]'))).toBeUndefined();
    expect(reads(...events, method('Pets.pick', 'PetEvents[K]', parameter('string')))).toBeUndefined();
    // Two parameters that do not give the name one text.
    expect(
      reads(...events, method('Pets.latest', 'PetEvents[K]', key(), key({ K: "<K extends 'created'>" }))),
    ).toBeUndefined();
    expect(reads(...events, method('Pets.latest', 'PetEvents[K]', key(), key({ K: null })))).toBeUndefined();
    expect(reads(...events, method('Pets.latest', 'PetEvents[K]', key(), key()))).toBe('Pets.latest');
    // A parameter that is no list of names: each name can be the SDK's own.
    expect(reads(...events, method('Pets.latest', 'PetEvents[K]', key(), key(true)))).toBeUndefined();
    // The list of another callable of the class is not in scope here.
    expect(reads(...events, method('Pets.latest', 'PetEvents[K]'), on())).toBe('Pets.on');
    expect(
      certainOutputTypes(snapshot(client, ...pet, ...events, method('Pets.latest', 'PetEvents[K]'), on())).get('Pet'),
    ).toBe('Pets.on');
    // A name another callable of the class lists as the class's or the module's own.
    expect(
      reads(
        ...events,
        method('Pets.latest', 'PetEvents[K]', key()),
        method('Pets.other', 'void', parameter('K', { K: 'class <K>' })),
      ),
    ).toBeUndefined();
    // The type of a property has no signature, so no list of one.
    expect(
      reads(
        ...events,
        symbol('property', 'Pets.last', { ownerFqName: 'Pets', typeRef: { name: 'PetEvents[K]' } }),
        on({ K: 'class <K extends keyof PetEvents>' }),
      ),
    ).toBeUndefined();
  });

  it('reads the keys through an alias the snapshot records by name only', () => {
    const alias = (name: string, aliasOf: unknown, extra: Partial<CompatSymbol> = {}) =>
      symbol('alias', name, { aliasOf: aliasOf as string, ...extra });
    const under = (constraint: string, ...symbols: CompatSymbol[]) =>
      reads(...events, ...symbols, on({ K: `<K extends ${constraint}>` }));
    // An alias of the keys, as the type checker prints it.
    expect(under('EventName', alias('EventName', '"created"'))).toBe('Pets.on');
    expect(under('EventName', alias('EventName', 'keyof PetEvents'))).toBe('Pets.on');
    expect(under('Topic', alias('Topic', 'EventName'), alias('EventName', '"created"'))).toBe('Pets.on');
    expect(under('EventName', alias('EventName', '"removed"'))).toBeUndefined();
    expect(under('EventName', alias('EventName', 'string'))).toBeUndefined();
    // An alias of the type.
    expect(under('keyof Events', alias('Events', 'PetEvents'))).toBe('Pets.on');
    expect(under('keyof Events', alias('Events', 'Other'), alias('Other', 'PetEvents'))).toBe('Pets.on');
    // An alias that is not one of those.
    expect(under('EventName')).toBeUndefined();
    expect(under('EventName', alias('EventName', undefined))).toBeUndefined();
    expect(under('EventName', alias('EventName', '"created"', { typeParameters: ['T'] }))).toBeUndefined();
    expect(
      under('EventName', alias('EventName', '"created"', { localNames: { Local: null } as never })),
    ).toBeUndefined();
    expect(
      under('keyof Events', alias('Events', 'PetEvents', { localNames: { PetEvents: null } as never })),
    ).toBeUndefined();
    expect(under('keyof Events', alias('Events', 'Partial<PetEvents>'))).toBeUndefined();
    // Aliases that name each other end.
    expect(under('First', alias('First', 'Second'), alias('Second', 'First'))).toBeUndefined();
    expect(under('First', alias('First', 'First'))).toBeUndefined();
    expect(under('keyof First', alias('First', 'Second'), alias('Second', 'First'))).toBeUndefined();
    expect(under('keyof First', alias('First', 'First'))).toBeUndefined();
  });

  it('reads the keys of another type as the names of its members, where the snapshot records them all', () => {
    const big = [type('BigEvents'), field('BigEvents', 'created', 'Pet'), field('BigEvents', 'removed', 'Tombstone')];
    const tombstone = [type('Tombstone'), field('Tombstone', 'id', 'string')];
    const over = (...base: CompatSymbol[]) =>
      reads(...big, ...tombstone, ...base, on({ K: '<K extends keyof Base>' }, '(payload: BigEvents[K]) => void'));
    expect(over(type('Base'), field('Base', 'created', 'unknown'))).toBe('Pets.on');
    expect(over(type('Base'), field('Base', 'removed', 'unknown'))).toBeUndefined();
    // A key the indexed type does not list: nothing is known.
    expect(
      over(type('Base'), field('Base', 'created', 'unknown'), field('Base', 'archived', 'unknown')),
    ).toBeUndefined();
    // An index signature adds keys that have no name.
    expect(
      over(
        type('Base', { hasUnlistedMembers: true, unlistedMembers: ['[key: string]: unknown'] }),
        field('Base', 'created', 'unknown'),
      ),
    ).toBeUndefined();
    expect(over(type('Base', { typeParameters: ['T'] }), field('Base', 'created', 'unknown'))).toBeUndefined();
    expect(over()).toBeUndefined();
  });

  it('reads the indexed type by the members the snapshot lists, and no type that does not list them', () => {
    const over = (...symbols: CompatSymbol[]) => reads(...symbols, on());
    expect(over(...events)).toBe('Pets.on');
    // Members the type inherits, where the extractor lists them under the supertype only.
    expect(over(type('PetEvents', { extends: ['Base'] }), type('Base'), field('Base', 'created', 'Pet'))).toBe(
      'Pets.on',
    );
    // An optional member, and a member with a resolved type beside its text.
    expect(over(type('PetEvents'), field('PetEvents', 'created', 'Pet', { optional: true }))).toBe('Pets.on');
    expect(
      over(
        type('PetEvents'),
        field('PetEvents', 'created', '(() => Pet) | undefined', { optional: true, resolvedType: '() => Pet' }),
      ),
    ).toBe('Pets.on');
    // An index signature, under `keyof PetEvents`.
    expect(over(type('PetEvents', { hasUnlistedMembers: true, unlistedMembers: ['[key: string]: Pet'] }))).toBe(
      'Pets.on',
    );
    expect(
      over(type('PetEvents', { hasUnlistedMembers: true, unlistedMembers: ['readonly [key: number]: Pet[]'] })),
    ).toBe('Pets.on');
    // A call signature is no key, and hands nothing out through the access.
    expect(
      over(type('PetEvents', { hasUnlistedMembers: true, unlistedMembers: ['(id: string): Pet'] })),
    ).toBeUndefined();
    expect(
      over(
        type('PetEvents', { hasUnlistedMembers: true, unlistedMembers: ['new (id: string): Pet', 7, null] as never }),
      ),
    ).toBeUndefined();
    // A type that takes type arguments, a class, a type recorded by name only, and no type.
    expect(over(type('PetEvents', { typeParameters: ['T'] }), field('PetEvents', 'created', 'Pet'))).toBeUndefined();
    expect(
      over(type('PetEvents', { typeParameters: 'T' as never }), field('PetEvents', 'created', 'Pet')),
    ).toBeUndefined();
    expect(over(symbol('alias', 'PetEvents', { aliasOf: 'First | Second' }))).toBeUndefined();
    expect(
      over(type('PetEvents', { extends: ['Record<string, unknown>'] }), field('PetEvents', 'created', 'Pet')),
    ).toBeUndefined();
    expect(over(type('PetEvents'), field('PetEvents', 'created', 'Pet', { optional: undefined }))).toBeUndefined();
    expect(over()).toBeUndefined();
  });

  it('reads the string keys only under `keyof X & string`', () => {
    const strings = { K: '<K extends keyof PetEvents & string>' };
    const over = (...symbols: CompatSymbol[]) => reads(...symbols, on(strings));
    expect(over(...events)).toBe('Pets.on');
    expect(over(type('PetEvents'), field('PetEvents', '0', 'Pet'))).toBeUndefined();
    expect(over(type('PetEvents'), field('PetEvents', '__@iterator@34', 'Pet'))).toBeUndefined();
    expect(over(type('PetEvents'), field('PetEvents', '[Symbol.iterator]', 'Pet'))).toBeUndefined();
    expect(over(type('PetEvents', { hasUnlistedMembers: true, unlistedMembers: ['[key: string]: Pet'] }))).toBe(
      'Pets.on',
    );
    expect(
      over(type('PetEvents', { hasUnlistedMembers: true, unlistedMembers: ['[key: number]: Pet'] })),
    ).toBeUndefined();
    expect(over(type('PetEvents', { hasUnlistedMembers: true, unlistedMembers: ['[key: `on${string}`]: Pet'] }))).toBe(
      'Pets.on',
    );
    expect(
      over(type('PetEvents', { hasUnlistedMembers: true, unlistedMembers: ['[key: symbol]: Pet'] })),
    ).toBeUndefined();
    // Each of them is a key under `keyof X`.
    expect(reads(type('PetEvents'), field('PetEvents', '0', 'Pet'), on())).toBe('Pets.on');
    expect(reads(type('PetEvents'), field('PetEvents', '__@iterator@34', 'Pet'), on())).toBe('Pets.on');
  });

  it('takes a member name for a string key only where no number and no symbol can have that name', () => {
    const strings = { K: '<K extends keyof PetEvents & string>' };
    /** Whether the member is handed out under `keyof X & string`: on an interface, and on an alias. */
    const read = (name: string) =>
      [type('PetEvents'), type('PetEvents', { aliasOf: '{ … }' })].map(
        (events) => reads(events, field('PetEvents', name, 'Pet'), on(strings)) !== undefined,
      );
    // A string, whatever it starts with.
    for (const name of [
      'created',
      'user.created',
      'my-event',
      '2fa.created',
      '-created',
      '404abc',
      '$1',
      'Infinity',
      'NaN',
    ]) {
      expect(read(name), name).toEqual([true, true]);
    }
    // The name as a source writes a string literal: a string in both.
    for (const name of ["'404'", '"404"', "'[created]'", "'1e3'"]) expect(read(name), name).toEqual([true, true]);
    // The name of a number as JavaScript prints it, and the name of a symbol: a string in neither.
    for (const name of ['0', '404', '1000', '-1', '1.5', '1e+21', '__@iterator@34']) {
      expect(read(name), name).toEqual([false, false]);
    }
    // A text an interface can record for a number or a symbol as its source writes it. An alias
    // records the type checker's names only, where each of these is a string.
    for (const name of ['1e3', '0x10', '1_000', '.5', '1.', '0b11', '[tag]', '[-1]', '[created]']) {
      expect(read(name), name).toEqual([false, true]);
    }
    // An alias that extends a type has that type's record of a member beside its own: the name
    // an interface records for a symbol as its source writes it is no string key there either.
    const extended = [
      type('PetEvents', { aliasOf: 'Base & { … }', extends: ['Base'] }),
      type('Base'),
      field('Base', '[tag]', 'Pet'),
      field('Base', '__@tag@7', 'Pet'),
    ];
    expect(reads(...extended, on(strings))).toBeUndefined();
    expect(reads(...extended, on())).toBe('Pets.on');
    // Under `keyof X`, each of them is a key.
    for (const name of ['404', '1e3', '[tag]', '__@iterator@34']) {
      expect(reads(type('PetEvents'), field('PetEvents', name, 'Pet'), on()), name).toBe('Pets.on');
    }
  });

  it('leaves out a member whose text uses a name the SDK declares for itself, and reads the others', () => {
    const owner = [type('Owner'), field('Owner', 'email', 'string')];
    const handed = certainOutputTypes(
      snapshot(
        client,
        ...pet,
        ...owner,
        type('PetEvents'),
        field('PetEvents', 'created', 'Pet', { localNames: { Pet: 'interface Pet { id: string; }' } as never }),
        field('PetEvents', 'adopted', 'Owner'),
        on(),
      ),
    );
    expect(handed.requiredMember(NAME)).toBeUndefined();
    expect(handed.requiredMember(owner[1])).toBe('Pets.on');
    // An index signature under a type that lists such names is left out as well.
    expect(
      reads(
        type('PetEvents', {
          hasUnlistedMembers: true,
          unlistedMembers: ['[key: string]: Pet'],
          localNames: { Pet: null } as never,
        }),
        on(),
      ),
    ).toBeUndefined();
  });

  it('reads each member in the company the access stands in, as the same text with the literal key', () => {
    const draft = [
      type('Draft'),
      field('Draft', 'id', 'string', { optional: true }),
      field('Draft', 'name', 'string', { optional: true }),
    ];
    const tagged = [type('Tagged'), field('Tagged', 'tag', 'string')];
    const returned = (text: string) =>
      reads(...events, ...draft, ...tagged, method('Pets.latest', text, parameter('K', { K: LIST })));
    for (const [keyed, literal] of [
      ['PetEvents[K]', 'Pet'],
      ['PetEvents[K] | undefined', 'Pet | undefined'],
      ['PetEvents[K] | Draft', 'Pet | Draft'],
      ['PetEvents[K] | Tagged', 'Pet | Tagged'],
      ['PetEvents[K] & Tagged', 'Pet & Tagged'],
      ['PetEvents[K] & { name: string; }', 'Pet & { name: string; }'],
      ['Partial<PetEvents[K]>', 'Partial<Pet>'],
      ['Omit<PetEvents[K], "name">', 'Omit<Pet, "name">'],
      ['Omit<PetEvents[K], "id">', 'Omit<Pet, "id">'],
      ['(pet: PetEvents[K]) => void', '(pet: Pet) => void'],
      ['PetEvents[K]["name"]', 'Pet["name"]'],
    ]) {
      expect(returned(keyed), keyed).toBe(returned(literal));
    }
    expect(returned('PetEvents[K] | Draft')).toBeUndefined();
    expect(returned('PetEvents[K] | Tagged')).toBe('Pets.latest');
    // Two members are two texts: each is handed out alone, and not as a union.
    const two = (...symbols: CompatSymbol[]) =>
      reads(
        type('PetEvents'),
        field('PetEvents', 'created', 'Pet'),
        field('PetEvents', 'drafted', 'Draft'),
        ...draft,
        ...symbols,
      );
    expect(two(on())).toBe('Pets.on');
    expect(two(method('Pets.on', 'void', parameter('(payload: Pet | Draft) => void')))).toBeUndefined();
  });

  it('writes a generic around the access as the type checker prints it for a literal key', () => {
    const returned = (text: string, ...symbols: CompatSymbol[]) =>
      reads(...events, ...symbols, method('Pets.latest', text, parameter('K', { K: LIST })));
    for (const [keyed, literal] of [
      ['NonNullable<PetEvents[K]>', 'Pet'],
      ['Awaited<PetEvents[K]>', 'Pet'],
      ['Promise<Awaited<PetEvents[K]>>', 'Promise<Pet>'],
      ['Exclude<PetEvents[K], undefined>', 'Pet'],
      ['Exclude<PetEvents[K], null | undefined>', 'Pet'],
      ['NonNullable<Awaited<PetEvents[K]>>[]', 'Pet[]'],
      ['(payload: NonNullable<PetEvents[K]>) => void', '(payload: Pet) => void'],
    ]) {
      expect(returned(keyed), keyed).toBe(returned(literal));
    }
    expect(returned('NonNullable<PetEvents[K]>')).toBe('Pets.latest');
    expect(returned('Promise<Awaited<PetEvents[K]>>')).toBe('Pets.latest');
    // A generic the walk does not resolve stays around the member's type, and places nothing.
    for (const kept of [
      'Extract<PetEvents[K], Pet>',
      'Exclude<PetEvents[K], string>',
      'Exclude<PetEvents[K]>',
      'NonNullable<PetEvents[K], Pet>',
      'Required<PetEvents[K]>',
      'ReturnType<PetEvents[K]>',
    ]) {
      expect(returned(kept), kept).toBeUndefined();
    }
    // The members they take out, and the promises they settle.
    const over = (member: Partial<CompatSymbol> & { text: string }, text: string) =>
      reads(
        type('PetEvents'),
        field('PetEvents', 'created', member.text, member),
        method('Pets.latest', text, parameter('K', { K: LIST })),
      );
    expect(over({ text: 'Pet', optional: true }, "Omit<PetEvents[K], 'id'>")).toBeUndefined();
    expect(over({ text: 'Pet', optional: true }, "Omit<NonNullable<PetEvents[K]>, 'id'>")).toBe('Pets.latest');
    expect(over({ text: 'Pet | null' }, "Omit<Exclude<PetEvents[K], null>, 'id'>")).toBe('Pets.latest');
    expect(over({ text: 'Pet | null' }, "Omit<Exclude<PetEvents[K], undefined>, 'id'>")).toBeUndefined();
    expect(over({ text: 'Promise<Pet>' }, "Omit<Awaited<PetEvents[K]>, 'id'>")).toBe('Pets.latest');
    expect(over({ text: 'Promise<Pet>' }, "Omit<PetEvents[K], 'id'>")).toBeUndefined();
  });

  it('settles `Awaited` only over a member that is known to have no `then`', () => {
    const settled = (...symbols: CompatSymbol[]) =>
      reads(...symbols, method('Pets.latest', 'Awaited<PetEvents[K]>', parameter('K', { K: LIST })));
    const holds = (text: string) => [type('PetEvents'), field('PetEvents', 'created', text)];
    const later = (...members: CompatSymbol[]) => [type('Later'), field('Later', 'pet', 'Pet'), ...members];
    // A declared type that lists its members, with no `then` among them.
    expect(settled(...holds('Later'), ...later())).toBe('Pets.latest');
    expect(settled(...holds('Promise<Later> | null'), ...later())).toBe('Pets.latest');
    // One with a `then` settles to what that method hands on.
    expect(settled(...holds('Later'), ...later(field('Later', 'then', '() => void')))).toBeUndefined();
    expect(settled(...holds('Promise<Later>'), ...later(field('Later', 'then', '() => void')))).toBeUndefined();
    expect(
      settled(
        ...holds('Later'),
        type('Later', { extends: ['Base'] }),
        type('Base'),
        field('Base', 'then', '() => void'),
      ),
    ).toBeUndefined();
    // A type whose members the snapshot does not list can have one.
    expect(settled(...holds('Later'), symbol('alias', 'Later', { aliasOf: 'Promise<Pet>' }))).toBeUndefined();
    expect(settled(...holds('Later'), symbol('service_accessor', 'Later'))).toBeUndefined();
    expect(settled(...holds('Later'))).toBeUndefined();
    expect(settled(...holds('Pet & Later'), ...later())).toBeUndefined();
    // An object type written in place says which members it has.
    expect(settled(...holds('{ pet: Pet; }'))).toBe('Pets.latest');
    expect(settled(...holds('{ pet: Pet; then: () => void; }'))).toBeUndefined();
    // With no `Awaited`, the member is handed out as it is.
    expect(
      reads(
        ...holds('Later'),
        ...later(field('Later', 'then', '() => void')),
        method('Pets.latest', 'PetEvents[K]', parameter('K', { K: LIST })),
      ),
    ).toBe('Pets.latest');
  });

  it("does not read a generic as TypeScript's under a name the SDK declares or a carrier lists", () => {
    const TEXT = 'NonNullable<PetEvents[K]>';
    const latest = (localNames: unknown = { K: LIST }) => method('Pets.latest', TEXT, parameter('K', localNames));
    expect(reads(...events, latest())).toBe('Pets.latest');
    // The snapshot declares a type of that name.
    expect(reads(...events, latest(), symbol('alias', 'NonNullable', { aliasOf: 'T | null' }))).toBeUndefined();
    // A parameter of the callable lists the name.
    expect(reads(...events, latest({ K: LIST, NonNullable: null }))).toBeUndefined();
    // A return carries no list. Any other carrier of the snapshot that lists the name says that
    // the SDK's sources declare one: a parameter of another class, a field, a type.
    const own = { NonNullable: 'type NonNullable<T> = T extends Pet ? Tombstone : T;' };
    expect(
      reads(
        ...events,
        latest(),
        symbol('service_accessor', 'Other'),
        method('Other.put', 'void', parameter('NonNullable<T>', own)),
      ),
    ).toBeUndefined();
    expect(
      reads(...events, latest(), type('Holder'), field('Holder', 'value', 'string', { localNames: own as never })),
    ).toBeUndefined();
    expect(reads(...events, latest(), type('Holder', { localNames: own as never }))).toBeUndefined();
    // A carrier that is no list of names says that its texts use such names, and not which.
    expect(reads(...events, latest(), type('Holder', { localNames: true as never }))).toBeUndefined();
    // A list that has another name says nothing of this one.
    expect(reads(...events, latest(), type('Holder', { localNames: { Other: null } as never }))).toBe('Pets.latest');
    // The same for `Promise` under `Awaited`.
    const awaited = (...symbols: CompatSymbol[]) =>
      reads(
        type('PetEvents'),
        field('PetEvents', 'created', 'Promise<Pet>'),
        ...symbols,
        method('Pets.latest', 'Awaited<PetEvents[K]>', parameter('K', { K: LIST })),
      );
    expect(awaited()).toBe('Pets.latest');
    expect(awaited(type('Holder', { localNames: { Promise: null } as never }))).toBeUndefined();
    expect(awaited(type('Holder', { localNames: { Awaited: null } as never }))).toBeUndefined();
  });

  it('writes one type parameter out at a time, and takes an access by another for a type that does not say', () => {
    const lists = {
      K: '<K extends keyof PetEvents, J extends keyof PetEvents>',
      J: '<K extends keyof PetEvents, J extends keyof PetEvents>',
    };
    const returned = (text: string) =>
      reads(...events, method('Pets.pair', text, parameter('K', { K: lists.K }), parameter('J', { J: lists.J })));
    expect(returned('[PetEvents[K], PetEvents[J]]')).toBe('Pets.pair');
    expect(returned('PetEvents[K] | PetEvents[J]')).toBeUndefined();
    expect(returned('PetEvents[K] & PetEvents[J]')).toBeUndefined();
  });

  it('ends on a member whose text indexes its own type, and on two types that index each other', () => {
    // No extractor lists a type parameter with its list on a member. A snapshot written by hand can.
    const self = [
      type('PetEvents'),
      field('PetEvents', 'created', 'Pet'),
      field('PetEvents', 'again', 'PetEvents[K]', { localNames: { K: LIST } as never }),
    ];
    expect(reads(...self, on())).toBe('Pets.on');
    expect(reads(...self, method('Pets.get', 'PetEvents'))).toBe('Pets.get');
    const each = [
      type('First'),
      field('First', 'second', 'Second[K]', { localNames: { K: '<K extends keyof Second>' } as never }),
      type('Second'),
      field('Second', 'first', 'First[K]', { localNames: { K: '<K extends keyof First>' } as never }),
      field('Second', 'pet', 'Pet'),
    ];
    const first = { K: '<K extends keyof First>' };
    // A member that lists names of its own is left out, so `First[K]` hands nothing out.
    expect(reads(...each, on(first, '(payload: First[K]) => void'))).toBeUndefined();
    expect(reads(...each, method('Pets.get', 'First'))).toBe('Pets.get');
    expect(reads(...each, on({ K: '<K extends keyof Second>' }, '(payload: Second[K]) => void'))).toBe('Pets.on');
    // Without such a list, the member's text stands where the access stood, and is not read for
    // accesses again: `First[K]` is `Second[K]`, and no more.
    const plain = [
      type('First'),
      field('First', 'second', 'Second[K]'),
      type('Second'),
      field('Second', 'first', 'First[K]'),
      field('Second', 'pet', 'Pet'),
    ];
    expect(reads(...plain, on(first, '(payload: First[K]) => void'))).toBeUndefined();
    expect(reads(...plain, on({ K: '<K extends keyof Second>' }, '(payload: Second[K]) => void'))).toBe('Pets.on');
  });

  it('reads a type with 200 members once for each member', () => {
    const count = 200;
    const payloads = Array.from({ length: count }, (_, i) => [
      type(`Payload${i}`),
      field(`Payload${i}`, 'name', 'string'),
    ]);
    const wide = [type('PetEvents'), ...payloads.map((_, i) => field('PetEvents', `event${i}`, `Payload${i}`))];
    const methods = Array.from({ length: 50 }, (_, i) =>
      method(`Pets.on${i}`, 'PetEvents[K] | undefined', parameter('K', { K: LIST }), parameter(LISTENER, { K: LIST })),
    );
    const started = performance.now();
    const handed = certainOutputTypes(snapshot(client, ...wide, ...payloads.flat(), ...methods));
    const elapsed = performance.now() - started;
    expect(payloads.filter(([, name]) => handed.requiredMember(name) === 'Pets.on0').length).toBe(count);
    expect(handed.has('PetEvents')).toBe(false);
    // Far below this on any machine; the walk reads 50 × 2 texts 200 times each.
    expect(elapsed).toBeLessThan(10_000);
  });

  it('names the first callable that hands the type out, which can be one that indexes', () => {
    const all = method('Pets.all', 'PetEvents[K][]', parameter('K', { K: LIST }));
    const get = method('Pets.get', 'Pet');
    expect(reads(...events, all, get)).toBe('Pets.all');
    expect(reads(...events, get, all)).toBe('Pets.get');
    // Without a list for the type parameter, `all` hands nothing out that the snapshot shows.
    expect(reads(...events, method('Pets.all', 'PetEvents[K][]', parameter('K')), get)).toBe('Pets.get');
  });
});
