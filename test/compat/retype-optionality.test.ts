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
import { formatHumanSummary } from '../../src/compat/report.js';
import { inputTypes } from '../../src/compat/type-graph.js';
import { absentValuesIn, admitSameAbsentValues, bareTypeName } from '../../src/compat/type-names.js';
import type { AbsentValues } from '../../src/compat/type-names.js';
import type { Extractor } from '../../src/compat/types.js';
import { dotnetExtractor } from '../../src/compat/extractors/dotnet.js';
import { elixirExtractor } from '../../src/compat/extractors/elixir.js';
import { goExtractor } from '../../src/compat/extractors/go.js';
import { iosExtractor } from '../../src/compat/extractors/ios.js';
import { kotlinExtractor } from '../../src/compat/extractors/kotlin.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { phpExtractor } from '../../src/compat/extractors/php.js';
import { createPythonExtractor, pythonExtractor } from '../../src/compat/extractors/python.js';
import { rustExtractor } from '../../src/compat/extractors/rust.js';

/**
 * #765: `compat-diff` downgrades a `field_type_changed` or a
 * `return_type_changed` to soft-risk when the retype is a change of the
 * type's name and nothing else (a schema fork, a rename, a declared subtype).
 * It found the two types by the name each type text carries, read through the
 * optional spellings, and never compared the spellings. So `ErrorBody` →
 * `ErrorBodyWithCode | undefined` was downgraded as `ErrorBody` →
 * `ErrorBodyWithCode` is, though `error.body.message` no longer compiles.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractors
// ---------------------------------------------------------------------------

const roots: string[] = [];

function writeSdk(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-765-'));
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

/** The retyped members of a diff, each as `severity: old → new`. */
const retypes = (diff: CompatDiffResult): Record<string, string> =>
  Object.fromEntries(
    diff.changes
      .filter((change) => change.category === 'field_type_changed' || change.category === 'return_type_changed')
      .map((change) => [
        change.symbol,
        `${change.severity}: ${change.old.type ?? change.old.returnType} → ${change.new.type ?? change.new.returnType}`,
      ]),
  );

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
    report: formatHumanSummary(diff),
    exitCode: exitCode(diff),
    retyped: retypes(diff),
  };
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

interface IssueMembers {
  body: string;
  detail: string;
  lastError: string;
  failure: string;
}

/** The issue's SDK. Only the new one declares `ErrorBodyWithCode`: the downgrade asks for a newly added type. */
const issueSdk = (members: IssueMembers, side: 'old' | 'new') => `export interface ErrorBody { message: string }
${side === 'new' ? 'export interface ErrorBodyWithCode { code?: string; message: string }\n' : ''}
export declare class PetsError extends Error {
  ${members.body};
  ${members.detail};
}

export interface Pet {
  ${members.failure};
}

export declare class PetsClient {
  lastError(): ${members.lastError};
  getPet(): Pet;
}
`;

/** The issue's caller, written for the old SDK: it reads each of the four values. */
const ISSUE_CALLER = `import { PetsClient, PetsError } from './src/index';

declare const client: PetsClient;
declare const error: PetsError;

export const a: string = client.lastError().message;
export const b: string = error.body.message;
export const c: string = error.detail.message;
export const d: string = client.getPet().failure.message;
`;

/** The same caller where the old values may be missing: it reads them with `?.`. */
const OPTIONAL_CALLER = ISSUE_CALLER.replaceAll(': string = ', ': string | undefined = ').replaceAll(
  '.message',
  '?.message',
);

const PLAIN: IssueMembers = {
  body: 'body: ErrorBody',
  detail: 'detail: ErrorBody',
  lastError: 'ErrorBody',
  failure: 'failure: ErrorBody',
};
const PLAIN_NEW: IssueMembers = {
  body: 'body: ErrorBodyWithCode',
  detail: 'detail: ErrorBodyWithCode',
  lastError: 'ErrorBodyWithCode',
  failure: 'failure: ErrorBodyWithCode',
};
const OPTIONAL_OLD: IssueMembers = {
  body: 'body?: ErrorBody',
  detail: 'detail: ErrorBody | null',
  lastError: 'ErrorBody | undefined',
  failure: 'failure?: ErrorBody',
};
const OPTIONAL_NEW: IssueMembers = {
  body: 'body?: ErrorBodyWithCode',
  detail: 'detail: ErrorBodyWithCode | null',
  lastError: 'ErrorBodyWithCode | undefined',
  failure: 'failure?: ErrorBodyWithCode',
};

const issueDiff = (before: IssueMembers, after: IssueMembers, caller = ISSUE_CALLER) =>
  compatDiff(
    nodeExtractor,
    { 'tsconfig.json': TSCONFIG, 'src/index.ts': issueSdk(before, 'old'), 'caller.ts': caller },
    { 'tsconfig.json': TSCONFIG, 'src/index.ts': issueSdk(after, 'new'), 'caller.ts': caller },
  );

/** A snapshot as one written before the snapshot recorded a field's
 *  optionality (#750): no `optional` and no `resolvedType` on any field. */
function withoutOptionality(snapshot: CompatSnapshot): CompatSnapshot {
  return {
    ...snapshot,
    symbols: snapshot.symbols.map(({ optional: _optional, resolvedType: _resolved, ...rest }) => rest),
  };
}

describe("#765 the issue's SDKs: a compatible retype that also makes the value optional or nullable", () => {
  it('reports all four members as breaking, and compat-diff exits 1', async () => {
    const result = await issueDiff(PLAIN, OPTIONAL_NEW);

    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        4 breaking, 0 soft-risk, 3 additive

        Breaking:
          [return_type_changed] PetsClient.lastError — Return type changed for \`PetsClient.lastError\` from \`ErrorBody\` to \`ErrorBodyWithCode | undefined\`
          [field_type_changed] PetsError.body — Type changed for \`PetsError.body\` from \`ErrorBody\` to \`ErrorBodyWithCode | undefined\`
          [field_type_changed] PetsError.detail — Type changed for \`PetsError.detail\` from \`ErrorBody\` to \`ErrorBodyWithCode | null\`
          [field_type_changed] Pet.failure — Type changed for \`Pet.failure\` from \`ErrorBody\` to \`ErrorBodyWithCode\`

        Additive: 3 new symbol(s)"
    `);
    expect(result.exitCode).toBe(1);
    // No fork hint: with the new fields added to `ErrorBody` instead, the value
    // would still have become optional.
    expect(result.diff.changes.filter((change) => change.remediation !== undefined)).toEqual([]);

    // What `tsc --strict` says of the issue's caller: it compiles against the
    // old SDK, and every one of its four reads fails against the new one.
    expect(compile(result.oldRoot, 'caller.ts')).toEqual([]);
    expect(compile(result.newRoot, 'caller.ts')).toEqual([
      { line: 6, code: 'TS2532' },
      { line: 7, code: 'TS18048' },
      { line: 8, code: 'TS18047' },
      { line: 9, code: 'TS2532' },
    ]);
  });

  it('keeps the downgrade where both sides carry the same optional spelling (#751)', async () => {
    const result = await issueDiff(OPTIONAL_OLD, OPTIONAL_NEW, OPTIONAL_CALLER);

    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        0 breaking, 4 soft-risk, 3 additive

        Soft-risk:
          [return_type_changed] PetsClient.lastError — Return type changed for \`PetsClient.lastError\` from \`ErrorBody | undefined\` to \`ErrorBodyWithCode | undefined\`
            hint: Schema \`ErrorBodyWithCode\` looks like \`ErrorBody\` with additional fields. Consider adding the new fields to \`ErrorBody\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.
          [field_type_changed] PetsError.body — Type changed for \`PetsError.body\` from \`ErrorBody | undefined\` to \`ErrorBodyWithCode | undefined\`
            hint: Schema \`ErrorBodyWithCode\` looks like \`ErrorBody\` with additional fields. Consider adding the new fields to \`ErrorBody\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.
          [field_type_changed] PetsError.detail — Type changed for \`PetsError.detail\` from \`ErrorBody | null\` to \`ErrorBodyWithCode | null\`
            hint: Schema \`ErrorBodyWithCode\` looks like \`ErrorBody\` with additional fields. Consider adding the new fields to \`ErrorBody\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.
          [field_type_changed] Pet.failure — Type changed for \`Pet.failure\` from \`ErrorBody\` to \`ErrorBodyWithCode\`
            hint: Schema \`ErrorBodyWithCode\` looks like \`ErrorBody\` with additional fields. Consider adding the new fields to \`ErrorBody\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.

        Additive: 3 new symbol(s)"
    `);
    expect(result.exitCode).toBe(0);
    expect(compile(result.oldRoot, 'caller.ts')).toEqual([]);
    expect(compile(result.newRoot, 'caller.ts')).toEqual([]);
  });

  it('keeps the downgrade for the plain retype, no spelling on either side', async () => {
    const result = await issueDiff(PLAIN, PLAIN_NEW);

    expect(result.retyped).toEqual({
      'PetsClient.lastError': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'PetsError.body': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'PetsError.detail': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.failure': 'soft-risk: ErrorBody → ErrorBodyWithCode',
    });
    expect(result.exitCode).toBe(0);
    expect(compile(result.newRoot, 'caller.ts')).toEqual([]);
  });

  it('the reverse edit: a value that may no longer be missing is breaking where its type text said it could be', async () => {
    const result = await issueDiff(OPTIONAL_OLD, PLAIN_NEW, OPTIONAL_CALLER);

    // The return and the two class properties carry the spelling in their type
    // text, and the same change without the retype (`ErrorBody | undefined` →
    // `ErrorBody`) is a breaking `*_type_changed`. The interface field's `?`
    // is not in its text; the differ reports nothing for `failure?: ErrorBody`
    // → `failure: ErrorBody` where callers only read the field.
    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        3 breaking, 1 soft-risk, 3 additive

        Breaking:
          [return_type_changed] PetsClient.lastError — Return type changed for \`PetsClient.lastError\` from \`ErrorBody | undefined\` to \`ErrorBodyWithCode\`
          [field_type_changed] PetsError.body — Type changed for \`PetsError.body\` from \`ErrorBody | undefined\` to \`ErrorBodyWithCode\`
          [field_type_changed] PetsError.detail — Type changed for \`PetsError.detail\` from \`ErrorBody | null\` to \`ErrorBodyWithCode\`

        Soft-risk:
          [field_type_changed] Pet.failure — Type changed for \`Pet.failure\` from \`ErrorBody\` to \`ErrorBodyWithCode\`
            hint: Schema \`ErrorBodyWithCode\` looks like \`ErrorBody\` with additional fields. Consider adding the new fields to \`ErrorBody\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.

        Additive: 3 new symbol(s)"
    `);
    expect(result.exitCode).toBe(1);
    // A reader of the old SDK still compiles against all four.
    expect(compile(result.newRoot, 'caller.ts')).toEqual([]);
  });

  it('a baseline written before the snapshot recorded optionality cannot show the field became optional', async () => {
    const { baseline, candidate } = await issueDiff(PLAIN, OPTIONAL_NEW);
    const diff = diffSnapshots(withoutOptionality(baseline), candidate);

    // The three members whose type text carries the spelling are breaking with
    // any baseline. `Pet.failure` is `ErrorBody` → `ErrorBodyWithCode` in both
    // texts, and this baseline does not say it was required.
    expect(retypes(diff)).toEqual({
      'PetsClient.lastError': 'breaking: ErrorBody → ErrorBodyWithCode | undefined',
      'PetsError.body': 'breaking: ErrorBody → ErrorBodyWithCode | undefined',
      'PetsError.detail': 'breaking: ErrorBody → ErrorBodyWithCode | null',
      'Pet.failure': 'soft-risk: ErrorBody → ErrorBodyWithCode',
    });
    expect(retypes(diffSnapshots(baseline, withoutOptionality(candidate)))).toEqual(retypes(diff));
  });
});

// ---------------------------------------------------------------------------
// The reader: which absent values a type text admits
// ---------------------------------------------------------------------------

interface Spelled {
  /** The type text, `X` where the type's name goes. */
  text: string;
  /** The same text without its optional spellings: what stands around the name. */
  plain: string;
  absent: AbsentValues;
}

const NO_VALUES: AbsentValues = { whole: [], element: [], argument: [] };
const spelled = (text: string, absent: Partial<AbsentValues> = {}, plain = 'X'): Spelled => ({
  text,
  plain,
  absent: { ...NO_VALUES, ...absent },
});
const whole = (values: string[], texts: string[], plain = 'X'): Spelled[] =>
  texts.map((text) => spelled(text, { whole: values }, plain));

/**
 * Every optional or nullable spelling `bareTypeName` reads a name through,
 * with the absent values it admits at each place. The spellings of one
 * language that mean the same stand in one row.
 */
const SPELLINGS: Spelled[] = [
  spelled('X'),
  // TypeScript, as the checker prints it and in the other orders: `null` and
  // `undefined` are two values.
  ...whole(['null'], ['X | null', 'null | X', 'X|null', '(X | null)']),
  ...whole(['undefined'], ['X | undefined', 'undefined | X', 'X|undefined']),
  ...whole(['null', 'undefined'], ['X | null | undefined', 'X | undefined | null', 'undefined | null | X']),
  // Python: three spellings of `X` or `None`, and a key that may be missing.
  ...whole(
    ['None'],
    [
      'X | None',
      'None | X',
      'X|None',
      'Optional[X]',
      'typing.Optional[X]',
      'Union[X, None]',
      'Union[None, X]',
      'Optional[X | None]',
      '(\n        X | None\n    )',
    ],
  ),
  ...whole(['NotRequired'], ['NotRequired[X]']),
  ...whole(['None', 'NotRequired'], ['NotRequired[X | None]', 'NotRequired[Optional[X]]']),
  // PHP: `?X` is `X|null`, and `null` in any case.
  ...whole(['null'], ['?X', 'X|NULL', 'null|X']),
  spelled('\\Acme\\X', {}, '\\Acme\\X'),
  ...whole(['null'], ['?\\Acme\\X', '\\Acme\\X|null', 'null|\\Acme\\X'], '\\Acme\\X'),
  // Elixir and Sorbet.
  ...whole(['nil'], ['X | nil', 'nil | X', 'T.nilable(X)']),
  // Kotlin, Swift, C#, Rust: a trailing `?` and the wrappers that stand for one.
  ...whole(['?'], ['X?', 'Optional<X>', 'Nullable<X>', 'Option<X>', 'std::option::Option<X>']),
  ...whole(['?', '??'], ['X??', 'Optional<X?>', 'Option<Option<X>>']),
  // Go.
  ...whole(['*'], ['*X']),
  ...whole(['*', '**'], ['**X']),
  // An array: the list may be missing, or its elements.
  spelled('X[]', {}, 'X[]'),
  ...whole(['null'], ['X[] | null', '?X[]', 'null|X[]'], 'X[]'),
  ...whole(['undefined'], ['X[] | undefined'], 'X[]'),
  ...whole(['?'], ['X[]?'], 'X[]'),
  spelled('(X | null)[]', { element: ['null'] }, 'X[]'),
  spelled('(X | undefined)[]', { element: ['undefined'] }, 'X[]'),
  spelled('X?[]', { element: ['?'] }, 'X[]'),
  spelled('(X | null)[] | undefined', { whole: ['undefined'], element: ['null'] }, 'X[]'),
  spelled('(X | undefined)[] | undefined', { whole: ['undefined'], element: ['undefined'] }, 'X[]'),
  // A generic: the promise may be missing, or what it holds.
  spelled('Promise<X>', {}, 'Promise<X>'),
  ...whole(['undefined'], ['Promise<X> | undefined'], 'Promise<X>'),
  spelled('Promise<X | null>', { argument: ['null'] }, 'Promise<X>'),
  spelled('Promise<X | undefined>', { argument: ['undefined'] }, 'Promise<X>'),
  spelled('Promise<X | null> | undefined', { whole: ['undefined'], argument: ['null'] }, 'Promise<X>'),
  spelled('list[X]', {}, 'list[X]'),
  ...whole(['None'], ['list[X] | None', 'Optional[list[X]]'], 'list[X]'),
  spelled('list[X | None]', { argument: ['None'] }, 'list[X]'),
  spelled('list[Optional[X]]', { argument: ['None'] }, 'list[X]'),
  spelled('Vec<X>', {}, 'Vec<X>'),
  ...whole(['?'], ['Option<Vec<X>>'], 'Vec<X>'),
  spelled('Vec<Option<X>>', { argument: ['?'] }, 'Vec<X>'),
  spelled('List<X>', {}, 'List<X>'),
  ...whole(['?'], ['List<X>?'], 'List<X>'),
  spelled('List<X?>', { argument: ['?'] }, 'List<X>'),
  spelled('List<X?>?', { whole: ['?'], argument: ['?'] }, 'List<X>'),
  spelled('Iterator[X]', {}, 'Iterator[X]'),
  ...whole(['*'], ['*Iterator[X]'], 'Iterator[X]'),
  spelled('Iterator[*X]', { argument: ['*'] }, 'Iterator[X]'),
];

const named = (text: string, name: string) => text.replaceAll('X', name);
const sameValues = (a: AbsentValues, b: AbsentValues) => JSON.stringify(a) === JSON.stringify(b);

describe('#765 absentValuesIn: the absent values a type text admits, by what each spelling means', () => {
  it.each(SPELLINGS)('`$text`', ({ text, plain, absent }) => {
    expect(absentValuesIn(named(text, 'ErrorBody'))).toEqual(absent);
    // It reads where `bareTypeName` reads: the name both find is the plain text's.
    expect(bareTypeName(named(text, 'ErrorBody'))).toBe(bareTypeName(named(plain, 'ErrorBody')));
  });

  it('names no value for a text without an optional spelling, a name that merely contains one included', () => {
    for (const text of [
      'ErrorBody',
      'NoneType',
      'NullBody',
      'UndefinedBehavior',
      'Nullable',
      'Option',
      'Optional',
      'Option[]',
      'string',
      'A | B',
      'Record<string, ErrorBody>',
      '{ body: ErrorBody | null; }',
      '"ErrorBody | null"',
      '',
    ]) {
      expect(absentValuesIn(text), text).toEqual(NO_VALUES);
    }
  });

  it('reads a text that names no single type as far as the lookup reads it', () => {
    expect(absentValuesIn('A | B | null')).toEqual({ ...NO_VALUES, whole: ['null'] });
    expect(absentValuesIn('Promise<ErrorBody[] | undefined>')).toEqual({ ...NO_VALUES, argument: ['undefined'] });
    expect(absentValuesIn('(A | B | null)[]')).toEqual({ ...NO_VALUES, element: ['null'] });
    // Unpaired brackets or quotes, a blank member: the text is not taken apart.
    for (const text of ['ErrorBody | null>', "Option<&'a ErrorBody>", 'ErrorBody | | null', 'Union[, None]']) {
      expect(absentValuesIn(text), text).toEqual(NO_VALUES);
    }
  });
});

describe('#765 admitSameAbsentValues: two texts say the same of the value being absent', () => {
  it('holds for every two spellings that admit the same values at the same places, and for no others', () => {
    const wrong: string[] = [];
    for (const before of SPELLINGS) {
      for (const after of SPELLINGS) {
        const same = admitSameAbsentValues(named(before.text, 'ErrorBody'), named(after.text, 'ErrorBodyWithCode'));
        if (same !== sameValues(before.absent, after.absent)) wrong.push(`${before.text} → ${after.text}: ${same}`);
      }
    }
    expect(wrong).toEqual([]);
    // The table says something each way.
    expect(SPELLINGS.length).toBe(74);
    const pairs = SPELLINGS.flatMap((before) => SPELLINGS.map((after) => sameValues(before.absent, after.absent)));
    expect(pairs.filter(Boolean).length).toBeGreaterThan(300);
    expect(pairs.filter((same) => !same).length).toBeGreaterThan(3000);
  });

  it("reads the issue's rows, and the two it leaves to settle", () => {
    // The same spelling on both sides, #751's case.
    expect(admitSameAbsentValues('ErrorBody | undefined', 'ErrorBodyWithCode | undefined')).toBe(true);
    expect(admitSameAbsentValues('ErrorBody', 'ErrorBodyWithCode')).toBe(true);
    // One side only, each way.
    for (const optional of ['X | undefined', 'X | null', 'X | None', '?X', 'X?', '*X', 'Optional[X]']) {
      expect(admitSameAbsentValues('ErrorBody', named(optional, 'ErrorBodyWithCode')), optional).toBe(false);
      expect(admitSameAbsentValues(named(optional, 'ErrorBody'), 'ErrorBodyWithCode'), optional).toBe(false);
    }
    // By meaning, not by text.
    expect(admitSameAbsentValues('Optional[ErrorBody]', 'ErrorBodyWithCode | None')).toBe(true);
    expect(admitSameAbsentValues('?ErrorBody', 'ErrorBodyWithCode|null')).toBe(true);
    expect(admitSameAbsentValues('undefined | ErrorBody', 'ErrorBodyWithCode | undefined')).toBe(true);
    expect(admitSameAbsentValues('ErrorBody | null', 'ErrorBodyWithCode | undefined')).toBe(false);
    expect(admitSameAbsentValues('ErrorBody | null', 'ErrorBodyWithCode | null | undefined')).toBe(false);
    // By place: a list that may be missing is not a list of values that may be.
    expect(admitSameAbsentValues('ErrorBody[] | null', '(ErrorBodyWithCode | null)[]')).toBe(false);
    expect(admitSameAbsentValues('Promise<ErrorBody | null>', 'Promise<ErrorBodyWithCode> | null')).toBe(false);
  });

  it('never throws, and a text says the same as itself', () => {
    const pieces = ['X', ' ', '|', 'null', 'undefined', 'None', '?', '*', '[', ']', '<', '>', '(', ')', ',', '"', "'"];
    pieces.push('Optional', 'Union', 'Promise', '\\', '=>', '{', '}', ':', ';');
    // mulberry32: a seeded generator whose every bit moves.
    let seed = 765;
    const next = (bound: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * bound);
    };
    const text = () => Array.from({ length: 1 + next(9) }, () => pieces[next(pieces.length)]).join('');
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const one = text();
      const other = text();
      seen.add(one);
      expect(admitSameAbsentValues(one, one), one).toBe(true);
      expect(admitSameAbsentValues(one, other), `${one} / ${other}`).toBe(admitSameAbsentValues(other, one));
      // Reading what a spelling says changes nothing of the name read through it.
      expect(typeof bareTypeName(one)).toBe('string');
    }
    expect(seen.size).toBeGreaterThan(15_000);
  });
});

// ---------------------------------------------------------------------------
// Every rule that downgrades a retype, on snapshots written by hand
// ---------------------------------------------------------------------------

function snapshot(language: LanguageId | undefined, symbols: CompatSymbol[]): CompatSnapshot {
  return {
    schemaVersion: '1',
    source: { extractedAt: '2026-01-01T00:00:00.000Z', ...(language ? { language } : {}) },
    policies: getDefaultPolicy(language ?? 'node'),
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

/** A member as a snapshot records it: its type text and, on a field, whether it may be left out. */
interface Member {
  type: string;
  optional?: unknown;
}
const member = (type: string, optional?: unknown): Member => ({
  type,
  ...(optional === undefined ? {} : { optional }),
});

const field = (owner: string, name: string, { type, optional }: Member): CompatSymbol =>
  sym(`${owner}.${name}`, 'field', {
    ownerFqName: owner,
    typeRef: { name: type },
    ...(optional === undefined ? {} : { optional: optional as boolean }),
  });

/** A type with fields: the alias symbol and one field symbol per entry. */
function model(
  name: string,
  fields: Record<string, Member | string>,
  extra: Partial<CompatSymbol> = {},
): CompatSymbol[] {
  return [
    sym(name, 'alias', extra),
    ...Object.entries(fields).map(([fieldName, value]) =>
      field(name, fieldName, typeof value === 'string' ? member(value) : value),
    ),
  ];
}

function method(owner: string, name: string, returns: string): CompatSymbol[] {
  return [
    sym(owner, 'service_accessor'),
    sym(`${owner}.${name}`, 'callable', { ownerFqName: owner, parameters: [], returns: { name: returns } }),
  ];
}

function enumOf(name: string, values: string[]): CompatSymbol[] {
  return [
    sym(name, 'enum', { sourceKind: 'generated_enum' }),
    ...values.map((value) =>
      sym(`${name}.${value}`, 'enum_member', { ownerFqName: name, value, sourceKind: 'generated_enum' }),
    ),
  ];
}

const errorBody = model('ErrorBody', { message: 'string' });
const errorBodyWithCode = model('ErrorBodyWithCode', { code: 'string', message: 'string' });

interface Scenario {
  /** The symbol whose retype is the line under test. */
  symbol: string;
  /** The two names the retype goes between. */
  names: [string, string];
  /** Builds the snapshot pair around the old and the new member. */
  build(before: Member, after: Member): { baseline: CompatSymbol[]; candidate: CompatSymbol[] };
}

/**
 * One retype in each rule that downgrades it: the fork hint and its downgrade
 * (`detectForkedSchemas`, `isStructurallyEquivalent`), a recorded type or enum
 * rename, a rename inferred through a renamed parent's field
 * (`inferTransitiveTypeRenames`), all three applied in
 * `cascadeRenameDowngrades`.
 */
const SCENARIOS: Record<string, Scenario> = {
  'a schema fork, on a field': {
    symbol: 'Pet.failure',
    names: ['ErrorBody', 'ErrorBodyWithCode'],
    build: (before, after) => ({
      baseline: [...errorBody, ...model('Pet', { id: 'string', failure: before })],
      candidate: [...errorBody, ...errorBodyWithCode, ...model('Pet', { id: 'string', failure: after })],
    }),
  },
  'a schema fork, on a return': {
    symbol: 'Pets.failure',
    names: ['ErrorBody', 'ErrorBodyWithCode'],
    build: (before, after) => ({
      baseline: [...errorBody, ...method('Pets', 'failure', before.type)],
      candidate: [...errorBody, ...errorBodyWithCode, ...method('Pets', 'failure', after.type)],
    }),
  },
  'a renamed type, on a field': {
    symbol: 'Pet.failure',
    names: ['ErrorBody', 'ErrorBodyWithCode'],
    build: (before, after) => ({
      baseline: [...errorBody, ...model('Pet', { id: 'string', failure: before })],
      candidate: [...errorBodyWithCode, ...model('Pet', { id: 'string', failure: after })],
    }),
  },
  'a renamed type, on a return': {
    symbol: 'Pets.failure',
    names: ['ErrorBody', 'ErrorBodyWithCode'],
    build: (before, after) => ({
      baseline: [...errorBody, ...method('Pets', 'failure', before.type)],
      candidate: [...errorBodyWithCode, ...method('Pets', 'failure', after.type)],
    }),
  },
  'a renamed enum, on a field': {
    symbol: 'Pet.failure',
    names: ['ErrorBody', 'ErrorBodyWithCode'],
    build: (before, after) => ({
      baseline: [...enumOf('ErrorBody', ['a', 'b']), ...model('Pet', { id: 'string', failure: before })],
      candidate: [...enumOf('ErrorBodyWithCode', ['a', 'b']), ...model('Pet', { id: 'string', failure: after })],
    }),
  },
  // `Key` is renamed to `OrgKey`, and its `owner` goes from one fieldless
  // alias to another: the pair is recorded as a rename of the alias, and the
  // same retype on `Audit.owner` is then that rename.
  'a rename inferred through a renamed parent, on a field': {
    symbol: 'Audit.owner',
    names: ['KeyOwner', 'OrgKeyOwner'],
    build: (before, after) => ({
      baseline: [
        sym('KeyOwner', 'alias'),
        ...model('Key', { id: 'string', owner: 'KeyOwner' }),
        ...model('Audit', { at: 'string', owner: before }),
      ],
      candidate: [
        sym('OrgKeyOwner', 'alias'),
        ...model('OrgKey', { id: 'string', owner: 'OrgKeyOwner', org: 'string' }),
        ...model('Audit', { at: 'string', owner: after }),
      ],
    }),
  },
  'a rename inferred through a renamed parent, on a return': {
    symbol: 'Audits.owner',
    names: ['KeyOwner', 'OrgKeyOwner'],
    build: (before, after) => ({
      baseline: [
        sym('KeyOwner', 'alias'),
        ...model('Key', { id: 'string', owner: 'KeyOwner' }),
        ...method('Audits', 'owner', before.type),
      ],
      candidate: [
        sym('OrgKeyOwner', 'alias'),
        ...model('OrgKey', { id: 'string', owner: 'OrgKeyOwner', org: 'string' }),
        ...method('Audits', 'owner', after.type),
      ],
    }),
  },
};

/** Both snapshots in TypeScript unless a language is handed in; `undefined`
 *  is a snapshot written before `source.language` existed. */
type Language = [language: LanguageId | undefined] | [];
const languageOf = (language: Language): LanguageId | undefined => (language.length === 0 ? 'node' : language[0]);

/** The reported line of the scenario's symbol: its severity and its hint. */
function reportedLine(
  scenario: Scenario,
  before: Member,
  after: Member,
  ...inLanguage: Language
): { severity: string; hint: string | undefined } {
  const language = languageOf(inLanguage);
  const { baseline, candidate } = scenario.build(before, after);
  const diff = diffSnapshots(snapshot(language, baseline), snapshot(language, candidate));
  const changes = diff.changes.filter(
    (change) =>
      change.symbol === scenario.symbol &&
      (change.category === 'field_type_changed' || change.category === 'return_type_changed'),
  );
  expect(changes).toHaveLength(1);
  return { severity: changes[0].severity, hint: changes[0].remediation };
}

const WITHHELD = { severity: 'breaking', hint: undefined };

describe('#765 every rule that downgrades a retype asks whether the two texts say the same of absence', () => {
  describe.each(Object.keys(SCENARIOS))('%s', (title) => {
    const scenario = SCENARIOS[title];
    const [oldName, newName] = scenario.names;
    const line = (before: string, after: string, ...language: Language) =>
      reportedLine(scenario, member(named(before, oldName)), member(named(after, newName)), ...language);

    it('downgrades a retype between two spellings that mean the same, with the hint the plain retype gets', () => {
      const wrong: string[] = [];
      let kept = 0;
      for (const before of SPELLINGS) {
        const plain = line(before.plain, before.plain);
        expect(plain.severity, before.plain).toBe('soft-risk');
        expect(plain.hint, before.plain).toBeDefined();
        for (const after of SPELLINGS) {
          if (after.plain !== before.plain || !sameValues(before.absent, after.absent)) continue;
          kept++;
          for (const language of ['node', undefined] as const) {
            const reported = line(before.text, after.text, language);
            if (JSON.stringify(reported) !== JSON.stringify(plain)) {
              wrong.push(`${before.text} → ${after.text}: ${JSON.stringify(reported)}`);
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(kept).toBeGreaterThan(200);
    });

    it('keeps a retype between two spellings that do not as breaking, without a hint', () => {
      const wrong: string[] = [];
      let withheld = 0;
      for (const before of SPELLINGS) {
        for (const after of SPELLINGS) {
          if (after.plain !== before.plain || sameValues(before.absent, after.absent)) continue;
          withheld++;
          for (const language of ['node', undefined] as const) {
            const reported = line(before.text, after.text, language);
            if (JSON.stringify(reported) !== JSON.stringify(WITHHELD)) {
              wrong.push(`${before.text} → ${after.text}: ${JSON.stringify(reported)}`);
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(withheld).toBeGreaterThan(1000);
    });

    it('reads one side only, either way, and one spelling swapped for another', () => {
      // On one side only: `| null`, `X?`, `*X` and `Optional[X]` were soft-risk
      // since #51, `| undefined`, `| None` and `?X` since #757.
      for (const optional of ['X | null', 'X?', '*X', 'Optional[X]', 'X | undefined', 'X | None', '?X']) {
        expect(line('X', optional), `X → ${optional}`).toEqual(WITHHELD);
        expect(line(optional, 'X'), `${optional} → X`).toEqual(WITHHELD);
      }
      expect(line('X[]', 'X[] | undefined')).toEqual(WITHHELD);
      expect(line('X[]', '(X | undefined)[]')).toEqual(WITHHELD);
      expect(line('Promise<X>', 'Promise<X | null>')).toEqual(WITHHELD);
      // Swapped for a spelling that means the same.
      expect(line('Optional[X]', 'X | None').severity).toBe('soft-risk');
      expect(line('Union[X, None]', 'Optional[X]').severity).toBe('soft-risk');
      expect(line('?X', 'X|null').severity).toBe('soft-risk');
      expect(line('undefined | X', 'X | undefined').severity).toBe('soft-risk');
      expect(line('X | null | undefined', 'X | undefined | null').severity).toBe('soft-risk');
      // Swapped for one that does not.
      expect(line('X | null', 'X | undefined')).toEqual(WITHHELD);
      expect(line('X | undefined', 'X | null')).toEqual(WITHHELD);
      expect(line('X | null', 'X | null | undefined')).toEqual(WITHHELD);
      expect(line('NotRequired[X]', 'X | None')).toEqual(WITHHELD);
      expect(line('*X', '**X')).toEqual(WITHHELD);
      // Moved to another place.
      expect(line('X[] | null', '(X | null)[]')).toEqual(WITHHELD);
      expect(line('Promise<X | undefined>', 'Promise<X> | undefined')).toEqual(WITHHELD);
    });
  });

  it('gives no fork hint to a retype it does not downgrade', () => {
    const fork = SCENARIOS['a schema fork, on a field'];
    const kept = reportedLine(fork, member('ErrorBody | null'), member('ErrorBodyWithCode | null'));
    expect(kept.severity).toBe('soft-risk');
    expect(kept.hint).toContain('Schema `ErrorBodyWithCode` looks like `ErrorBody` with additional fields.');
    expect(reportedLine(fork, member('ErrorBody'), member('ErrorBodyWithCode | null'))).toEqual(WITHHELD);
  });

  it('still infers the rename from a renamed parent whose own field became optional', () => {
    // `Key.owner` → `OrgKey.owner` is where the rename of `KeyOwner` is read
    // from. That field becoming optional does not make `OrgKeyOwner` another
    // type: `Audit.owner`, which did not change in optionality, keeps its downgrade.
    const build = (parent: string, other: [string, string]) => ({
      baseline: [
        sym('KeyOwner', 'alias'),
        ...model('Key', { id: 'string', owner: 'KeyOwner' }),
        ...model('Audit', { at: 'string', owner: other[0] }),
      ],
      candidate: [
        sym('OrgKeyOwner', 'alias'),
        ...model('OrgKey', { id: 'string', owner: parent, org: 'string' }),
        ...model('Audit', { at: 'string', owner: other[1] }),
      ],
    });
    const lines = (pair: { baseline: CompatSymbol[]; candidate: CompatSymbol[] }) => {
      const diff = diffSnapshots(snapshot('node', pair.baseline), snapshot('node', pair.candidate));
      return {
        removalHint: diff.changes
          .find((change) => change.symbol === 'KeyOwner')
          ?.remediation?.includes('Type `KeyOwner` appears to have been renamed to `OrgKeyOwner`'),
        retype: diff.changes.find((change) => change.symbol === 'Audit.owner')?.severity,
      };
    };
    for (const parent of ['OrgKeyOwner', 'OrgKeyOwner | undefined', 'OrgKeyOwner | null', '?OrgKeyOwner']) {
      expect(lines(build(parent, ['KeyOwner', 'OrgKeyOwner'])), parent).toEqual({
        removalHint: true,
        retype: 'soft-risk',
      });
      expect(lines(build(parent, ['KeyOwner', 'OrgKeyOwner | undefined'])), parent).toEqual({
        removalHint: true,
        retype: 'breaking',
      });
    }
  });
});

// ---------------------------------------------------------------------------
// A field's recorded optionality
// ---------------------------------------------------------------------------

describe('#765 a field the snapshot records as newly optional', () => {
  const fork = SCENARIOS['a schema fork, on a field'];
  const flip = (before: unknown, after: unknown, ...language: Language) =>
    reportedLine(fork, member('ErrorBody', before), member('ErrorBodyWithCode', after), ...language).severity;

  it('is not downgraded in TypeScript: `failure: ErrorBody` → `failure?: ErrorBodyWithCode`', () => {
    expect(flip(false, true)).toBe('breaking');
    for (const title of Object.keys(SCENARIOS).filter((name) => name.endsWith('on a field'))) {
      const scenario = SCENARIOS[title];
      const [oldName, newName] = scenario.names;
      expect(reportedLine(scenario, member(oldName, false), member(newName, true)), title).toEqual(WITHHELD);
      expect(reportedLine(scenario, member(oldName, false), member(newName, false)).severity, title).toBe('soft-risk');
      expect(reportedLine(scenario, member(oldName, true), member(newName, true)).severity, title).toBe('soft-risk');
    }
  });

  it('keeps the downgrade when the field stops being optional: the differ reports that on its own line where it matters', () => {
    expect(flip(true, false)).toBe('soft-risk');
    // On a type callers build, the field they must now supply is its own breaking line.
    expect(taken(member('ErrorBody', true), member('ErrorBodyWithCode', false))).toEqual([
      'soft-risk field_type_changed',
      'breaking field_requiredness_increased',
    ]);
    expect(taken(member('ErrorBody', true), member('ErrorBodyWithCode', false), 'Pet')).toEqual([
      'soft-risk field_type_changed',
      'breaking field_requiredness_increased',
    ]);
  });

  // `Pet.failure` is a field callers supply here, and its retype is credited
  // only when the new type takes what they supply for the old one (#771). So
  // the two types record what the extractor records of them, with a `code`
  // callers may leave out: the file's other fixtures state no optionality.
  const whole = { extends: [], hasUnlistedMembers: false };
  const builtBody = model('ErrorBody', { message: member('string', false) }, whole);
  const builtBodyWithCode = model(
    'ErrorBodyWithCode',
    { code: member('string', true), message: member('string', false) },
    whole,
  );

  /** `Pet.failure`'s lines when `Pets.create` takes a `Pet` and returns `returns`. */
  const taken = (before: Member, after: Member, returns = 'void') => {
    const create = (options: string) =>
      sym('Pets.create', 'callable', {
        ownerFqName: 'Pets',
        parameters: [
          {
            publicName: 'options',
            position: 0,
            required: true,
            nullable: false,
            hasDefault: false,
            passing: 'options_object',
            type: { name: options },
            sensitivity: { order: false, publicName: false, requiredness: true, type: true },
          },
        ],
        returns: { name: returns },
      });
    const diff = diffSnapshots(
      snapshot('node', [
        ...builtBody,
        ...model('Pet', { failure: before }),
        sym('Pets', 'service_accessor'),
        create('Pet'),
      ]),
      snapshot('node', [
        ...builtBody,
        ...builtBodyWithCode,
        ...model('Pet', { failure: after }),
        sym('Pets', 'service_accessor'),
        create('Pet'),
      ]),
    );
    return diff.changes
      .filter((change) => change.symbol === 'Pet.failure')
      .map((change) => `${change.severity} ${change.category}`);
  };

  it('keeps the downgrade on a type callers only build: nothing reads the field to find it missing', () => {
    // `create(options: Pet): void`: a caller that passes `{ failure }` still
    // compiles when `failure` may be left out. Handed back by anything, the
    // same field has a reader again.
    expect(taken(member('ErrorBody', false), member('ErrorBodyWithCode', true))).toEqual([
      'soft-risk field_type_changed',
    ]);
    for (const returns of ['Pet', 'Promise<Pet>', 'Pet[]', 'Pet | null', 'Record<string, Pet>', 'Page<Pet>']) {
      expect(taken(member('ErrorBody', false), member('ErrorBodyWithCode', true), returns), returns).toEqual([
        'breaking field_type_changed',
      ]);
    }
    // A spelling in the type text is another matter: without the retype it is
    // a breaking `field_type_changed` on such a type as on any other.
    expect(taken(member('ErrorBody', false), member('ErrorBodyWithCode | undefined', false))).toEqual([
      'breaking field_type_changed',
    ]);
    expect(taken(member('ErrorBody', false), member('ErrorBody | undefined', false))).toEqual([
      'breaking field_type_changed',
    ]);
    expect(taken(member('ErrorBody', false), member('ErrorBody', true))).toEqual([]);
  });

  it('counts beside what the two texts say, not in place of it', () => {
    const line = (before: Member, after: Member) => reportedLine(fork, before, after).severity;
    // The texts differ: breaking whatever `optional` says.
    expect(line(member('ErrorBody', true), member('ErrorBodyWithCode | undefined', false))).toBe('breaking');
    expect(line(member('ErrorBody | undefined', false), member('ErrorBodyWithCode', true))).toBe('breaking');
    expect(line(member('ErrorBody | null', true), member('ErrorBodyWithCode', true))).toBe('breaking');
    // The texts agree: `optional` decides.
    expect(line(member('ErrorBody | null', true), member('ErrorBodyWithCode | null', true))).toBe('soft-risk');
    expect(line(member('ErrorBody | null', false), member('ErrorBodyWithCode | null', true))).toBe('breaking');
    expect(line(member('ErrorBody | null', true), member('ErrorBodyWithCode | null', false))).toBe('soft-risk');
  });

  it('is read where a field that was left out is one a reader finds missing: TypeScript and Elixir', () => {
    // Elsewhere `optional` records a default (Python, PHP, Kotlin) or an
    // `omitempty` tag (Go), and what a reader may find missing is in the type
    // text, which C#, Rust and Swift derive `optional` from.
    const read = Object.fromEntries(
      [...ALL_LANGUAGE_IDS, undefined].map((language) => [String(language), flip(false, true, language)]),
    );
    expect(read).toEqual({
      node: 'breaking',
      elixir: 'breaking',
      php: 'soft-risk',
      python: 'soft-risk',
      ruby: 'soft-risk',
      go: 'soft-risk',
      kotlin: 'soft-risk',
      dotnet: 'soft-risk',
      rust: 'soft-risk',
      ios: 'soft-risk',
      undefined: 'soft-risk',
    });
    // The type text is read in every language, and without one.
    for (const language of [...ALL_LANGUAGE_IDS, undefined]) {
      expect(
        reportedLine(fork, member('ErrorBody', false), member('ErrorBodyWithCode | None', true), language),
        String(language),
      ).toEqual(WITHHELD);
    }
  });

  it('is the language of the candidate, whose field it is', () => {
    const { baseline, candidate } = fork.build(member('ErrorBody', false), member('ErrorBodyWithCode', true));
    const severity = (before: LanguageId | undefined, after: LanguageId | undefined) =>
      diffSnapshots(snapshot(before, baseline), snapshot(after, candidate)).changes.find(
        (change) => change.symbol === 'Pet.failure',
      )?.severity;
    expect(severity('node', 'node')).toBe('breaking');
    expect(severity(undefined, 'node')).toBe('breaking');
    expect(severity('node', undefined)).toBe('soft-risk');
    expect(severity('node', 'python')).toBe('soft-risk');
  });

  it('is read only where both snapshots record it, as `true` and `false`', () => {
    // A snapshot written before the key, and a value that is not one a snapshot holds.
    for (const [before, after] of [
      [undefined, true],
      [false, undefined],
      [undefined, undefined],
      [null, true],
      ['false', 'true'],
      [0, 1],
      [false, 'true'],
      [[], {}],
    ]) {
      expect(flip(before, after), JSON.stringify([before, after])).toBe('soft-risk');
    }
  });

  it('is a field’s: a class property and a return carry what they say in their type text', () => {
    const property = (name: string, type: string, optional?: boolean) =>
      sym(`PetsError.${name}`, 'property', {
        ownerFqName: 'PetsError',
        typeRef: { name: type },
        ...(optional === undefined ? {} : { optional }),
      });
    const diff = diffSnapshots(
      snapshot('node', [...errorBody, sym('PetsError', 'service_accessor'), property('body', 'ErrorBody', false)]),
      snapshot('node', [
        ...errorBody,
        ...errorBodyWithCode,
        sym('PetsError', 'service_accessor'),
        property('body', 'ErrorBodyWithCode', true),
      ]),
    );
    expect(diff.changes.find((change) => change.symbol === 'PetsError.body')?.severity).toBe('soft-risk');
  });

  it('runs on a candidate without a `source`, as the base does', () => {
    const { baseline, candidate } = fork.build(member('ErrorBody', false), member('ErrorBodyWithCode', true));
    const bare = { ...snapshot('node', candidate), source: undefined } as unknown as CompatSnapshot;
    expect(
      diffSnapshots(snapshot('node', baseline), bare).changes.find((change) => change.symbol === 'Pet.failure')
        ?.severity,
    ).toBe('soft-risk');
  });
});

// ---------------------------------------------------------------------------
// A declared subtype (#750's rule), which read the two texts already
// ---------------------------------------------------------------------------

describe('#765 a retype to a declared subtype that also makes the field optional', () => {
  const detailed = model('DetailedErrorBody', { detail: 'string', message: 'string' }, { extends: ['ErrorBody'] });
  const base = model('ErrorBody', { message: 'string' }, { extends: [] });
  const line = (before: Member, after: Member, ...inLanguage: Language) => {
    const language = languageOf(inLanguage);
    const diff = diffSnapshots(
      snapshot(language, [...base, ...detailed, ...model('Pet', { failure: before }, { extends: [] })]),
      snapshot(language, [...base, ...detailed, ...model('Pet', { failure: after }, { extends: [] })]),
    );
    const change = diff.changes.find((entry) => entry.symbol === 'Pet.failure');
    return { severity: change?.severity, hint: change?.remediation?.includes('narrows to a declared subtype') };
  };

  it('keeps its severity, as one that adds a spelling to the text always has', () => {
    expect(line(member('ErrorBody', false), member('DetailedErrorBody', false))).toEqual({
      severity: 'soft-risk',
      hint: true,
    });
    expect(line(member('ErrorBody', false), member('DetailedErrorBody', true))).toEqual({
      severity: 'breaking',
      hint: undefined,
    });
    expect(line(member('ErrorBody', true), member('DetailedErrorBody', true)).severity).toBe('soft-risk');
    expect(line(member('ErrorBody', true), member('DetailedErrorBody', false)).severity).toBe('soft-risk');
    // The rule's own reading of the two texts, by their letters: unchanged.
    expect(line(member('ErrorBody'), member('DetailedErrorBody | undefined')).severity).toBe('breaking');
    expect(line(member('ErrorBody | undefined'), member('DetailedErrorBody | undefined')).severity).toBe('soft-risk');
    expect(line(member('Optional[ErrorBody]'), member('DetailedErrorBody | None'), 'python').severity).toBe('breaking');
  });

  it('through the extractor: an interface field', async () => {
    const sdk = (failure: string) => ({
      'tsconfig.json': TSCONFIG,
      'src/index.ts': `export interface ErrorBody { message: string }
export interface DetailedErrorBody extends ErrorBody { detail: string }
export interface Pet { ${failure} }
export declare class PetsClient { getPet(): Pet; }
`,
    });
    const became = async (before: string, after: string) =>
      (await compatDiff(nodeExtractor, sdk(before), sdk(after))).retyped['Pet.failure'];
    expect(await became('failure: ErrorBody', 'failure: DetailedErrorBody')).toBe(
      'soft-risk: ErrorBody → DetailedErrorBody',
    );
    expect(await became('failure: ErrorBody', 'failure?: DetailedErrorBody')).toBe(
      'breaking: ErrorBody → DetailedErrorBody',
    );
    expect(await became('failure?: ErrorBody', 'failure: DetailedErrorBody')).toBe(
      'soft-risk: ErrorBody → DetailedErrorBody',
    );
  });
});

// ---------------------------------------------------------------------------
// The oracle: `tsc --strict` on a caller written for the old SDK
// ---------------------------------------------------------------------------

interface Form {
  /** The member's type, `X` where the name goes. */
  type: string;
  /** Whether the member is declared with `?`. */
  optional: boolean;
}
const form = (type: string, optional = false): Form => ({ type, optional });
const spell = (f: Form) => `${f.optional ? '?' : ''}: ${f.type}`;

const TOPS = ['', ' | null', ' | undefined', ' | null | undefined'];
const PLAIN_FORMS = TOPS.map((top) => form(`X${top}`));
const ARRAY_FORMS = ['', ' | null', ' | undefined'].flatMap((top) =>
  ['X[]', '(X | null)[]', '(X | undefined)[]'].map((element) => form(`${element}${top}`)),
);
const PROMISE_FORMS = ['', ' | undefined'].flatMap((top) =>
  ['Promise<X>', 'Promise<X | null>', 'Promise<X | undefined>'].map((promise) => form(`${promise}${top}`)),
);
const withMark = (forms: Form[]) => forms.flatMap((f) => [f, form(f.type, true)]);

/** `built field`: of a type a method takes and another returns. `only built
 *  field`: of a type a method takes and nothing hands back. */
type Kind = 'return' | 'property' | 'field' | 'alias member' | 'built field' | 'only built field';
interface Row {
  id: string;
  kind: Kind;
  old: Form;
  new: Form;
}

/** Every ordered pair of forms of one member kind: `ErrorBody` in the first, the new type in the second. */
const ROWS: Row[] = [];
const pairs = (kind: Kind, forms: Form[]) => {
  for (const before of forms) {
    for (const after of forms) ROWS.push({ id: `r${ROWS.length}`, kind, old: before, new: after });
  }
};
pairs('return', PLAIN_FORMS);
pairs('return', ARRAY_FORMS);
pairs('return', PROMISE_FORMS);
pairs('property', withMark(PLAIN_FORMS));
pairs('field', withMark(PLAIN_FORMS));
pairs('field', ARRAY_FORMS);
pairs('alias member', withMark(PLAIN_FORMS));
pairs('built field', withMark(PLAIN_FORMS));
pairs('only built field', withMark(PLAIN_FORMS));

const OWNER: Record<Kind, string> = {
  return: 'PetsClient',
  property: 'PetsError',
  field: 'Pet',
  'alias member': 'PetRecord',
  'built field': 'PetOptions',
  'only built field': 'NewPetOptions',
};
/** How a caller reads a row's member; nothing hands it a `NewPetOptions`. */
const READ: Partial<Record<Kind, (id: string) => string>> = {
  return: (id) => `client.${id}()`,
  property: (id) => `error.${id}`,
  field: (id) => `client.getPet().${id}`,
  'alias member': (id) => `client.getRecord().${id}`,
  'built field': (id) => `client.getOptions().${id}`,
};
/** The caller's function that stands for the method a row's type is passed to. */
const WRITE: Partial<Record<Kind, string>> = { 'built field': 'build', 'only built field': 'add' };

/**
 * One SDK pair that holds every row as a member, and a caller written for the
 * old SDK: a reader holds each value in a variable of the type the old SDK
 * declared, and for a field of a type a method takes a writer passes every
 * value the old member took, and leaves the member out where it could. A
 * `PetOptions` is taken and returned, so it has both; a `NewPetOptions` is
 * taken only, and has the writer alone.
 * `newName` is the type the new SDK's members name: `ErrorBodyWithCode` for
 * the retype, `ErrorBody` for the same change of optionality without it.
 */
async function buildOracle(newName: 'ErrorBody' | 'ErrorBodyWithCode') {
  const members = (kind: Kind, side: 'old' | 'new') =>
    ROWS.filter((row) => row.kind === kind)
      .map((row) => {
        const f = side === 'old' ? row.old : row.new;
        const type = named(f.type, side === 'old' ? 'ErrorBody' : newName);
        return kind === 'return' ? `  ${row.id}(): ${type};` : `  ${row.id}${f.optional ? '?' : ''}: ${type};`;
      })
      .join('\n');
  const sdk = (side: 'old' | 'new') => `export interface ErrorBody { message: string }
${side === 'new' && newName !== 'ErrorBody' ? 'export interface ErrorBodyWithCode { code?: string; message: string }\n' : ''}
export declare class PetsError extends Error {
${members('property', side)}
}
export interface Pet {
${members('field', side)}
}
export type PetRecord = {
${members('alias member', side)}
};
export interface PetOptions {
${members('built field', side)}
}
export interface NewPetOptions {
${members('only built field', side)}
}
export declare class PetsClient {
${members('return', side)}
  getPet(): Pet;
  getRecord(): PetRecord;
  getOptions(): PetOptions;
  create(options: PetOptions): void;
  add(options: NewPetOptions): void;
}
`;

  // One statement per line, so a diagnostic's line names its row.
  const caller: string[] = [
    "import { ErrorBody, NewPetOptions, PetOptions, PetsClient, PetsError } from './src/index';",
    'declare const client: PetsClient;',
    'declare const error: PetsError;',
    'declare function build<K extends keyof PetOptions>(key: K, value: Pick<PetOptions, K>): void;',
    'declare function add<K extends keyof NewPetOptions>(key: K, value: Pick<NewPetOptions, K>): void;',
    'export type { ErrorBody };',
  ];
  const rowOfLine = new Map<number, Row>();
  const say = (row: Row, statement: string) => {
    caller.push(statement);
    rowOfLine.set(caller.length, row);
  };
  for (const row of ROWS) {
    const declared = named(row.old.type, 'ErrorBody') + (row.old.optional ? ' | undefined' : '');
    const read = READ[row.kind];
    if (read) say(row, `export const read_${row.id}: ${declared} = ${read(row.id)};`);
    const write = WRITE[row.kind];
    if (write === undefined) continue;
    say(row, `${write}('${row.id}', { ${row.id}: null! as ${named(row.old.type, 'ErrorBody')} });`);
    if (row.old.optional) say(row, `${write}('${row.id}', {});`);
  }
  const files = (side: 'old' | 'new') => ({
    'tsconfig.json': TSCONFIG,
    'src/index.ts': sdk(side),
    'caller.ts': `${caller.join('\n')}\n`,
  });

  const result = await compatDiff(nodeExtractor, files('old'), files('new'));
  const broken = new Set(compile(result.newRoot, 'caller.ts').map(({ line }) => rowOfLine.get(line)!.id));
  return {
    compilesBefore: compile(result.oldRoot, 'caller.ts').length === 0,
    rows: ROWS.map((row) => {
      const lines = result.diff.changes.filter((change) => change.symbol === `${OWNER[row.kind]}.${row.id}`);
      return {
        row,
        name: `${row.kind} \`${spell(row.old)}\` → \`${spell(row.new)}\``,
        lines: lines.map((change) => `${change.severity} ${change.category}`),
        breaking: lines.some((change) => change.severity === 'breaking'),
        softRisk: lines.some((change) => change.severity === 'soft-risk'),
        callerBreaks: broken.has(row.id),
      };
    }),
  };
}

describe('#765 the retype against tsc --strict, for every member kind and every way it is optional', () => {
  let retyped: Awaited<ReturnType<typeof buildOracle>>;
  let alone: Awaited<ReturnType<typeof buildOracle>>;
  beforeAll(async () => {
    retyped = await buildOracle('ErrorBodyWithCode');
    alone = await buildOracle('ErrorBody');
  }, 180_000);

  it('builds the table from a caller that compiles against the old SDK', () => {
    expect(retyped.compilesBefore).toBe(true);
    expect(alone.compilesBefore).toBe(true);
    expect(ROWS.length).toBe(534);
  });

  it('never downgrades a retype whose caller no longer compiles', () => {
    expect(retyped.rows.filter((entry) => entry.callerBreaks && !entry.breaking).map((entry) => entry.name)).toEqual(
      [],
    );
  });

  it('is breaking exactly where the caller breaks or the same change without the retype is breaking', () => {
    const wrong = retyped.rows.filter(
      (entry, index) => entry.breaking !== (entry.callerBreaks || alone.rows[index].breaking),
    );
    expect(wrong.map((entry) => entry.name)).toEqual([]);
  });

  it('downgrades every other retype: one whose two sides say the same, and a field that stopped being optional', () => {
    const kept = retyped.rows.filter((entry) => !entry.breaking);
    expect(kept.every((entry) => entry.softRisk && !entry.callerBreaks)).toBe(true);
    const count = (kind: Kind, rows: typeof kept) => rows.filter((entry) => entry.row.kind === kind).length;
    expect(Object.fromEntries(Object.keys(OWNER).map((kind) => [kind, count(kind as Kind, kept)]))).toEqual({
      return: 19,
      property: 20,
      field: 25,
      'alias member': 16,
      'built field': 12,
      'only built field': 16,
    });
  });

  it('is stricter than the caller only where the differ already is without the retype', () => {
    // A value that may no longer be missing, or is spelled another way: the
    // caller still compiles, and the same change of the text alone is a
    // breaking `*_type_changed`.
    const stricter = retyped.rows.filter((entry) => entry.breaking && !entry.callerBreaks);
    expect(stricter.every((entry) => alone.rows[ROWS.indexOf(entry.row)].breaking)).toBe(true);
    expect(stricter.length).toBe(132);
    expect(stricter.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        'return `: X | undefined` → `: X`',
        'return `: X | null | undefined` → `: X | null`',
        'property `?: X` → `: X`',
        'property `: X | null` → `: X`',
        'field `: X | null` → `: X`',
        'field `?: X` → `: X | undefined`',
        'field `: X | undefined` → `?: X`',
        'only built field `: X` → `: X | undefined`',
        'only built field `: X` → `: X | null`',
      ]),
    );
  });

  it('is never stricter than the same change without the retype: a field that is newly optional is reported alone as well (#772)', () => {
    // Until #772 the differ reported nothing for `failure: X` → `failure?: X`
    // on its own, and the retyped line was the only one that said a reader no
    // longer compiles: the retype was stricter than the change alone in the
    // twelve rows below. They are breaking without the retype now.
    const beyond = retyped.rows.filter((entry, index) => entry.breaking && !alone.rows[index].breaking);
    expect(beyond.map((entry) => entry.name)).toEqual([]);
    const newlyOptional = [
      'field `: X` → `?: X`',
      'field `: X` → `?: X | undefined`',
      'field `: X | null` → `?: X | null`',
      'field `: X | null` → `?: X | null | undefined`',
      'alias member `: X` → `?: X`',
      'alias member `: X` → `?: X | undefined`',
      'alias member `: X | null` → `?: X | null`',
      'alias member `: X | null` → `?: X | null | undefined`',
      'built field `: X` → `?: X`',
      'built field `: X` → `?: X | undefined`',
      'built field `: X | null` → `?: X | null`',
      'built field `: X | null` → `?: X | null | undefined`',
    ];
    for (const name of newlyOptional) {
      const entry = alone.rows.find((row) => row.name === name)!;
      expect([entry.lines, entry.callerBreaks], name).toEqual([['breaking field_type_changed'], true]);
    }
    // And without the retype, as with it, no line is breaking for a field
    // that turned optional where the caller compiles: one callers only build.
    expect(alone.rows.find((row) => row.name === 'only built field `: X` → `?: X`')!.lines).toEqual([]);
  });

  it('per member kind: the value made optional, and the value no longer optional', () => {
    const reported = (kind: Kind, before: string, after: string) =>
      retyped.rows.find((entry) => entry.name === `${kind} \`${before}\` → \`${after}\``)!.lines;
    // Made optional or nullable: breaking for every kind.
    expect(reported('return', ': X', ': X | undefined')).toEqual(['breaking return_type_changed']);
    expect(reported('return', ': X', ': X | null')).toEqual(['breaking return_type_changed']);
    expect(reported('property', ': X', '?: X')).toEqual(['breaking field_type_changed']);
    expect(reported('property', ': X', ': X | null')).toEqual(['breaking field_type_changed']);
    expect(reported('field', ': X', '?: X')).toEqual(['breaking field_type_changed']);
    expect(reported('field', ': X', ': X | null')).toEqual(['breaking field_type_changed']);
    expect(reported('alias member', ': X', '?: X')).toEqual(['breaking field_type_changed']);
    expect(reported('built field', ': X', '?: X')).toEqual(['breaking field_type_changed']);
    // But on a type callers only build: no reader finds the field missing.
    expect(reported('only built field', ': X', '?: X')).toEqual(['soft-risk field_type_changed']);
    expect(reported('only built field', ': X | null', '?: X | null')).toEqual(['soft-risk field_type_changed']);
    expect(reported('only built field', ': X', ': X | undefined')).toEqual(['breaking field_type_changed']);
    expect(reported('only built field', ': X', ': X | null')).toEqual(['breaking field_type_changed']);
    // No longer optional: breaking where the type text carried it.
    expect(reported('return', ': X | undefined', ': X')).toEqual(['breaking return_type_changed']);
    expect(reported('property', '?: X', ': X')).toEqual(['breaking field_type_changed']);
    expect(reported('field', ': X | null', ': X')).toEqual(['breaking field_type_changed']);
    // An interface field's or an alias member's `?` is not in its type text,
    // and the differ reads the same change without the retype as none, or as
    // a field callers must now supply.
    expect(reported('field', '?: X', ': X')).toEqual(['soft-risk field_type_changed']);
    expect(reported('alias member', '?: X', ': X')).toEqual(['soft-risk field_type_changed']);
    expect(reported('built field', '?: X', ': X')).toEqual([
      'soft-risk field_type_changed',
      'breaking field_requiredness_increased',
    ]);
    expect(reported('only built field', '?: X', ': X')).toEqual([
      'soft-risk field_type_changed',
      'breaking field_requiredness_increased',
    ]);
    // `null` for `undefined`.
    expect(reported('return', ': X | null', ': X | undefined')).toEqual(['breaking return_type_changed']);
    expect(reported('field', ': X | undefined', ': X | null')).toEqual(['breaking field_type_changed']);
    // Inside an array and a promise.
    expect(reported('return', ': X[]', ': X[] | undefined')).toEqual(['breaking return_type_changed']);
    expect(reported('return', ': X[]', ': (X | undefined)[]')).toEqual(['breaking return_type_changed']);
    expect(reported('return', ': (X | null)[]', ': X[] | null')).toEqual(['breaking return_type_changed']);
    expect(reported('return', ': (X | null)[] | undefined', ': (X | null)[] | undefined')).toEqual([
      'soft-risk return_type_changed',
    ]);
    expect(reported('field', ': X[]', ': X[] | undefined')).toEqual(['breaking field_type_changed']);
    expect(reported('return', ': Promise<X>', ': Promise<X | undefined>')).toEqual(['breaking return_type_changed']);
    expect(reported('return', ': Promise<X | null>', ': Promise<X | null>')).toEqual(['soft-risk return_type_changed']);
  });
});

// ---------------------------------------------------------------------------
// Python and PHP, through their extractors
// ---------------------------------------------------------------------------

function pythonSdks(fields: [name: string, before: string, after: string][]) {
  const models = (side: 'old' | 'new') => `from typing import List, Optional, Union

from pydantic import BaseModel


class ErrorBody(BaseModel):
    message: str

${side === 'new' ? '\nclass ErrorBodyWithCode(BaseModel):\n    code: str | None = None\n    message: str\n\n' : ''}
class Pet(BaseModel):
    id: str
${fields
  .map(([name, before, after]) =>
    side === 'old'
      ? `    ${name}: ${before}\n`
      : `    ${name}: ${after.replaceAll('ErrorBody', 'ErrorBodyWithCode')}\n`,
  )
  .join('')}`;
  const init = 'from .models import *\n';
  return [
    { 'src/petstore/__init__.py': init, 'src/petstore/models.py': models('old') },
    { 'src/petstore/__init__.py': init, 'src/petstore/models.py': models('new') },
  ] as const;
}

const phpClass = (name: string, promoted: string[]) => `<?php

declare(strict_types=1);

namespace Petstore;

final class ${name}
{
    public function __construct(
${promoted.map((line) => `        ${line},\n`).join('')}    ) {}
}
`;

function phpSdks(properties: [before: string, after: string][]) {
  const errorBody = phpClass('ErrorBody', ['public readonly string $message']);
  return [
    {
      'lib/ErrorBody.php': errorBody,
      'lib/Pet.php': phpClass('Pet', ['public readonly string $id', ...properties.map(([before]) => before)]),
    },
    {
      'lib/ErrorBody.php': errorBody,
      'lib/ErrorBodyWithCode.php': phpClass('ErrorBodyWithCode', [
        'public readonly string $message',
        'public readonly ?string $code = null',
      ]),
      'lib/Pet.php': phpClass('Pet', [
        'public readonly string $id',
        ...properties.map(([, after]) => after.replaceAll('ErrorBody', 'ErrorBodyWithCode')),
      ]),
    },
  ] as const;
}

describe('#765 Python and PHP: the retype through their extractors', () => {
  const PYTHON_FIELDS: [name: string, before: string, after: string][] = [
    // The same absent value, spelled the same or another way: soft-risk.
    ['same', 'ErrorBody | None = None', 'ErrorBody | None = None'],
    ['respelled', 'Optional[ErrorBody] = None', 'ErrorBody | None = None'],
    ['respelled_union', 'Union[ErrorBody, None] = None', 'Optional[ErrorBody] = None'],
    ['many_respelled', 'list[ErrorBody] | None = None', 'Optional[List[ErrorBody]] = None'],
    // Made optional, and no longer optional: breaking.
    ['made_optional', 'ErrorBody', 'ErrorBody | None = None'],
    ['made_optional_wrapper', 'ErrorBody', 'Optional[ErrorBody] = None'],
    ['no_longer_optional', 'Optional[ErrorBody] = None', 'ErrorBody'],
    ['many_made_optional', 'list[ErrorBody]', 'list[ErrorBody] | None = None'],
    ['sparse', 'list[ErrorBody]', 'list[ErrorBody | None]'],
    // A default alone: the value a reader gets is as nullable as it was.
    ['gained_a_default', 'Optional[ErrorBody]', 'Optional[ErrorBody] = None'],
    ['lost_its_default', 'Optional[ErrorBody] = None', 'Optional[ErrorBody]'],
  ];

  it.each([
    ['pythonExtractor', pythonExtractor],
    ['with modelBaseClasses', createPythonExtractor({ modelBaseClasses: ['BaseModel'] })],
  ])('Python (%s): `Optional[X]`, `X | None` and `Union[X, None]` are one spelling', async (_title, extractor) => {
    const { retyped, exitCode: code } = await compatDiff(extractor, ...pythonSdks(PYTHON_FIELDS));

    expect(retyped).toEqual({
      'Pet.same': 'soft-risk: ErrorBody | None → ErrorBodyWithCode | None',
      'Pet.respelled': 'soft-risk: Optional[ErrorBody] → ErrorBodyWithCode | None',
      'Pet.respelled_union': 'soft-risk: Union[ErrorBody, None] → Optional[ErrorBodyWithCode]',
      'Pet.many_respelled': 'soft-risk: list[ErrorBody] | None → Optional[List[ErrorBodyWithCode]]',
      'Pet.made_optional': 'breaking: ErrorBody → ErrorBodyWithCode | None',
      'Pet.made_optional_wrapper': 'breaking: ErrorBody → Optional[ErrorBodyWithCode]',
      'Pet.no_longer_optional': 'breaking: Optional[ErrorBody] → ErrorBodyWithCode',
      'Pet.many_made_optional': 'breaking: list[ErrorBody] → list[ErrorBodyWithCode] | None',
      'Pet.sparse': 'breaking: list[ErrorBody] → list[ErrorBodyWithCode | None]',
      'Pet.gained_a_default': 'soft-risk: Optional[ErrorBody] → Optional[ErrorBodyWithCode]',
      'Pet.lost_its_default': 'soft-risk: Optional[ErrorBody] → Optional[ErrorBodyWithCode]',
    });
    expect(code).toBe(1);
  });

  it('Python: the snapshot records the default as `optional`, which says nothing of what a reader finds', async () => {
    const { baseline, candidate } = await compatDiff(pythonExtractor, ...pythonSdks(PYTHON_FIELDS));
    const optional = (snap: CompatSnapshot, name: string) =>
      snap.symbols.find((entry) => entry.fqName === `Pet.${name}`)?.optional;
    expect([optional(baseline, 'gained_a_default'), optional(candidate, 'gained_a_default')]).toEqual([false, true]);
    expect([optional(baseline, 'made_optional'), optional(candidate, 'made_optional')]).toEqual([false, true]);
  });

  it('PHP: `?X` and `X|null` are one spelling', async () => {
    const { retyped, exitCode: code } = await compatDiff(
      phpExtractor,
      ...phpSdks([
        ['public readonly ?ErrorBody $same = null', 'public readonly ?ErrorBody $same = null'],
        ['public readonly ?ErrorBody $respelled = null', 'public readonly ErrorBody|null $respelled = null'],
        ['public readonly null|ErrorBody $reversed = null', 'public readonly ?ErrorBody $reversed = null'],
        ['public readonly ErrorBody $madeNullable', 'public readonly ?ErrorBody $madeNullable = null'],
        ['public readonly ErrorBody $madeNullableUnion', 'public readonly ErrorBody|null $madeNullableUnion = null'],
        ['public readonly ?ErrorBody $noLongerNullable = null', 'public readonly ErrorBody $noLongerNullable'],
        ['public readonly ?ErrorBody $gainedADefault', 'public readonly ?ErrorBody $gainedADefault = null'],
      ]),
    );

    expect(retyped).toEqual({
      'Pet.same': 'soft-risk: ?ErrorBody → ?ErrorBodyWithCode',
      'Pet.respelled': 'soft-risk: ?ErrorBody → ErrorBodyWithCode|null',
      'Pet.reversed': 'soft-risk: null|ErrorBody → ?ErrorBodyWithCode',
      'Pet.madeNullable': 'breaking: ErrorBody → ?ErrorBodyWithCode',
      'Pet.madeNullableUnion': 'breaking: ErrorBody → ErrorBodyWithCode|null',
      'Pet.noLongerNullable': 'breaking: ?ErrorBody → ErrorBodyWithCode',
      'Pet.gainedADefault': 'soft-risk: ?ErrorBody → ?ErrorBodyWithCode',
    });
    expect(code).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Go, Kotlin, C#, Rust, Swift and Elixir, through their extractors
// ---------------------------------------------------------------------------

type Side = 'old' | 'new';

/** `rows` as the members of one type: each is `[old, new]`, `B` where the body's name goes. */
const membersOf = (rows: [before: string, after: string][], side: Side, between = '') =>
  rows
    .map(([before, after]) =>
      side === 'old' ? before.replaceAll('B', 'ErrorBody') : after.replaceAll('B', 'ErrorBodyWithCode'),
    )
    .join(between);

const GO_FIELDS: [string, string][] = [
  ['\tPlain B `json:"plain"`\n', '\tPlain B `json:"plain"`\n'],
  ['\tSame *B `json:"same,omitempty"`\n', '\tSame *B `json:"same,omitempty"`\n'],
  ['\tMadePointer B `json:"made_pointer"`\n', '\tMadePointer *B `json:"made_pointer,omitempty"`\n'],
  ['\tNoLongerPointer *B `json:"no_longer_pointer,omitempty"`\n', '\tNoLongerPointer B `json:"no_longer_pointer"`\n'],
  ['\tGainedOmitempty *B `json:"gained_omitempty"`\n', '\tGainedOmitempty *B `json:"gained_omitempty,omitempty"`\n'],
  ['\tValueOmitempty B `json:"value_omitempty"`\n', '\tValueOmitempty B `json:"value_omitempty,omitempty"`\n'],
];
const goSdk = (side: Side): Record<string, string> => ({
  'go.mod': 'module github.com/example/petstore\n\ngo 1.21\n',
  'pkg/pets/client.go': `package pets

import "context"

// Client performs Pet requests.
type Client struct {
	APIKey string
}

// ErrorBody is an error.
type ErrorBody struct {
	Message string \`json:"message"\`
}
${side === 'new' ? '\n// ErrorBodyWithCode is an error with a code.\ntype ErrorBodyWithCode struct {\n\tMessage string `json:"message"`\n\tCode *string `json:"code,omitempty"`\n}\n' : ''}
// Pet is a pet.
type Pet struct {
	ID string \`json:"id"\`
${membersOf(GO_FIELDS, side)}}

// GetPet gets a Pet.
func (c *Client) GetPet(ctx context.Context) (Pet, error) {
	return Pet{}, nil
}
`,
});

const KOTLIN_FIELDS: [string, string][] = [
  ['    val plain: B', '    val plain: B'],
  ['    val same: B?', '    val same: B?'],
  ['    val madeNullable: B', '    val madeNullable: B? = null'],
  ['    val noLongerNullable: B? = null', '    val noLongerNullable: B'],
  ['    val gainedADefault: B?', '    val gainedADefault: B? = null'],
];
const kotlinSdk = (side: Side): Record<string, string> => ({
  'src/main/kotlin/com/petstore/PetsApi.kt': `package com.petstore

data class ErrorBody(
    val message: String
)
${side === 'new' ? '\ndata class ErrorBodyWithCode(\n    val message: String,\n    val code: String? = null\n)\n' : ''}
data class Pet(
    val id: String,
${membersOf(KOTLIN_FIELDS, side, ',\n')}
)

class PetsApi(private val client: Any) {
    fun getPet(): Pet {
        throw NotImplementedError()
    }
}
`,
});

const DOTNET_FIELDS: [string, string][] = [
  ['        public B Plain { get; set; }\n', '        public B Plain { get; set; }\n'],
  ['        public B? Same { get; set; }\n', '        public B? Same { get; set; }\n'],
  ['        public B MadeNullable { get; set; }\n', '        public B? MadeNullable { get; set; }\n'],
  ['        public B? NoLongerNullable { get; set; }\n', '        public B NoLongerNullable { get; set; }\n'],
];
const dotnetSdk = (side: Side): Record<string, string> => ({
  'src/Petstore/Pet.cs': `using Newtonsoft.Json;

namespace Petstore
{
    public class ErrorBody
    {
        [JsonProperty("message")]
        public string Message { get; set; }
    }
${side === 'new' ? '\n    public class ErrorBodyWithCode\n    {\n        [JsonProperty("message")]\n        public string Message { get; set; }\n\n        [JsonProperty("code")]\n        public string? Code { get; set; }\n    }\n' : ''}
    public class Pet
    {
        [JsonProperty("id")]
        public string Id { get; set; }
${membersOf(DOTNET_FIELDS, side)}    }
}
`,
  'src/Petstore/PetService.cs': `using System.Threading.Tasks;

namespace Petstore
{
    public class PetService
    {
        public async Task<Pet> GetPetAsync()
        {
            throw new NotImplementedException();
        }
    }
}
`,
});

const RUST_FIELDS: [string, string][] = [
  ['    pub plain: B,\n', '    pub plain: B,\n'],
  ['    pub same: Option<B>,\n', '    pub same: Option<B>,\n'],
  ['    pub made_optional: B,\n', '    pub made_optional: Option<B>,\n'],
  ['    pub no_longer_optional: Option<B>,\n', '    pub no_longer_optional: B,\n'],
  ['    pub many: Vec<B>,\n', '    pub many: Option<Vec<B>>,\n'],
  ['    pub sparse: Vec<B>,\n', '    pub sparse: Vec<Option<B>>,\n'],
];
const rustSdk = (side: Side): Record<string, string> => ({
  'src/lib.rs': 'pub mod client;\npub mod models;\n',
  'src/models.rs': `use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorBody {
    pub message: String,
}
${side === 'new' ? '\n#[derive(Debug, Clone, Serialize, Deserialize)]\npub struct ErrorBodyWithCode {\n    pub message: String,\n    pub code: Option<String>,\n}\n' : ''}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pet {
    pub id: String,
${membersOf(RUST_FIELDS, side)}}
`,
  'src/client.rs': `use crate::models::Pet;

pub struct Petstore {
    pub api_key: String,
}

impl Petstore {
    pub async fn get_pet(&self) -> Result<Pet, PetstoreError> {
        todo!()
    }
}
`,
});

const IOS_FIELDS: [string, string][] = [
  ['    public let plain: B\n', '    public let plain: B\n'],
  ['    public let same: B?\n', '    public let same: B?\n'],
  ['    public let madeOptional: B\n', '    public let madeOptional: B?\n'],
  ['    public let noLongerOptional: B?\n', '    public let noLongerOptional: B\n'],
];
const iosSdk = (side: Side): Record<string, string> => ({
  'Sources/Petstore/Models/Pet.swift': `import Foundation

public struct ErrorBody: Codable, Sendable {
    public let message: String
}
${side === 'new' ? '\npublic struct ErrorBodyWithCode: Codable, Sendable {\n    public let message: String\n    public let code: String?\n}\n' : ''}
public struct Pet: Codable, Sendable {
    public let id: String
${membersOf(IOS_FIELDS, side)}}
`,
  'Sources/Petstore/Resources/Pets.swift': `import Foundation

public struct Pets: Sendable {
    let transport: Transport

    public func getPet() async throws -> Pet {
        fatalError()
    }
}
`,
});

const elixirStruct = (module: string, file: string, keys: [key: string, type: string][]) => ({
  [`lib/petstore/${file}.ex`]: `defmodule Petstore.${module} do
  @moduledoc false

  @type t :: %__MODULE__{
${keys.map(([key, type]) => `    ${key}: ${type}`).join(',\n')}
  }

  defstruct [${keys.map(([key]) => `:${key}`).join(', ')}]
end
`,
});
const elixirSdk = (side: Side): Record<string, string> => ({
  ...elixirStruct('ErrorBody', 'error_body', [['message', 'String.t()']]),
  ...(side === 'new'
    ? elixirStruct('ErrorBodyWithCode', 'error_body_with_code', [
        ['message', 'String.t()'],
        ['code', 'String.t() | nil'],
      ])
    : {}),
  ...elixirStruct('Pet', 'pet', [
    ['id', 'String.t()'],
    ['plain', side === 'old' ? 'Petstore.ErrorBody.t()' : 'Petstore.ErrorBodyWithCode.t()'],
    ['made_nil', side === 'old' ? 'Petstore.ErrorBody.t()' : 'Petstore.ErrorBodyWithCode.t() | nil'],
  ]),
});

describe('#765 Go, Kotlin, C#, Rust and Swift: the retype through their extractors', () => {
  const through = async (extractor: Extractor, sdk: (side: Side) => Record<string, string>) => {
    const result = await compatDiff(extractor, sdk('old'), sdk('new'));
    const optional = (snap: CompatSnapshot, name: string) => snap.symbols.find((s) => s.fqName === name)?.optional;
    return {
      retyped: result.retyped,
      exitCode: result.exitCode,
      optional: (name: string) => [optional(result.baseline, name), optional(result.candidate, name)],
    };
  };

  it('Go: a pointer on one side is breaking, and an `omitempty` alone is not', async () => {
    const { retyped, exitCode: code, optional } = await through(goExtractor, goSdk);
    expect(retyped).toEqual({
      'Pet.plain': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.same': 'soft-risk: *ErrorBody → *ErrorBodyWithCode',
      'Pet.made_pointer': 'breaking: ErrorBody → *ErrorBodyWithCode',
      'Pet.no_longer_pointer': 'breaking: *ErrorBody → ErrorBodyWithCode',
      'Pet.gained_omitempty': 'soft-risk: *ErrorBody → *ErrorBodyWithCode',
      'Pet.value_omitempty': 'soft-risk: ErrorBody → ErrorBodyWithCode',
    });
    expect(code).toBe(1);
    // The tag is what Go's `optional` records: the value a reader gets is the
    // struct or the pointer it was, and the pointer is in the type text.
    expect(optional('Pet.gained_omitempty')).toEqual([false, true]);
    expect(optional('Pet.value_omitempty')).toEqual([false, true]);
  });

  it('Kotlin: `X?` on one side is breaking, and a default alone is not', async () => {
    const { retyped, exitCode: code } = await through(kotlinExtractor, kotlinSdk);
    expect(retyped).toEqual({
      'Pet.plain': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.same': 'soft-risk: ErrorBody? → ErrorBodyWithCode?',
      'Pet.madeNullable': 'breaking: ErrorBody → ErrorBodyWithCode?',
      'Pet.noLongerNullable': 'breaking: ErrorBody? → ErrorBodyWithCode',
      'Pet.gainedADefault': 'soft-risk: ErrorBody? → ErrorBodyWithCode?',
    });
    expect(code).toBe(1);
  });

  it('C#: `X?` on one side is breaking', async () => {
    const { retyped, exitCode: code } = await through(dotnetExtractor, dotnetSdk);
    expect(retyped).toEqual({
      'Pet.Plain': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.Same': 'soft-risk: ErrorBody? → ErrorBodyWithCode?',
      'Pet.MadeNullable': 'breaking: ErrorBody → ErrorBodyWithCode?',
      'Pet.NoLongerNullable': 'breaking: ErrorBody? → ErrorBodyWithCode',
    });
    expect(code).toBe(1);
  });

  it('Rust: `Option<X>` on one side is breaking, around the value and around what a `Vec` holds', async () => {
    const { retyped, exitCode: code } = await through(rustExtractor, rustSdk);
    expect(retyped).toEqual({
      'Pet.plain': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.same': 'soft-risk: Option<ErrorBody> → Option<ErrorBodyWithCode>',
      'Pet.made_optional': 'breaking: ErrorBody → Option<ErrorBodyWithCode>',
      'Pet.no_longer_optional': 'breaking: Option<ErrorBody> → ErrorBodyWithCode',
      'Pet.many': 'breaking: Vec<ErrorBody> → Option<Vec<ErrorBodyWithCode>>',
      'Pet.sparse': 'breaking: Vec<ErrorBody> → Vec<Option<ErrorBodyWithCode>>',
    });
    expect(code).toBe(1);
  });

  it('Swift: `X?` on one side is breaking', async () => {
    const { retyped, exitCode: code } = await through(iosExtractor, iosSdk);
    expect(retyped).toEqual({
      'Pet.plain': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.same': 'soft-risk: ErrorBody? → ErrorBodyWithCode?',
      'Pet.madeOptional': 'breaking: ErrorBody → ErrorBodyWithCode?',
      'Pet.noLongerOptional': 'breaking: ErrorBody? → ErrorBodyWithCode',
    });
    expect(code).toBe(1);
  });

  it('Elixir: a key that names a struct as `Mod.t()` is looked up by no rule, optional or not', async () => {
    const { retyped, optional } = await through(elixirExtractor, elixirSdk);
    // The extractor takes the `| nil` out of the text and records it as `optional`.
    expect(retyped).toEqual({
      'Pet.plain': 'breaking: Petstore.ErrorBody.t() → Petstore.ErrorBodyWithCode.t()',
      'Pet.made_nil': 'breaking: Petstore.ErrorBody.t() → Petstore.ErrorBodyWithCode.t()',
    });
    expect(optional('Pet.made_nil')).toEqual([false, true]);
  });
});

// ---------------------------------------------------------------------------
// TypeScript members that are optional without a `?` of their own
// ---------------------------------------------------------------------------

describe('#765 TypeScript: a member that is optional by another road than its own `?`', () => {
  /** Members that are required in the old SDK and optional, each its own way, in the new one. */
  const sdk = (side: Side, compilerOptions: object = {}) => {
    const name = side === 'old' ? 'ErrorBody' : 'ErrorBodyWithCode';
    const mark = side === 'old' ? '' : '?';
    return {
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, ...compilerOptions }, include: ['src'] }),
      'src/index.ts': `export interface ErrorBody { message: string }
${side === 'new' ? 'export interface ErrorBodyWithCode { code?: string; message: string }\n' : ''}
export interface Base { inherited: ${name} }
export interface Pet extends ${side === 'old' ? 'Base' : 'Partial<Base>'} {
  own: ${name};
  readonly readOnly${mark}: ${name};
  explicit${mark}: ${name}${side === 'old' ? '' : ' | undefined'};
  optionalBoth?: ${name};
}
export type PetRecord = ${side === 'old' ? `{ mapped: ${name}; kept: ${name} }` : `Partial<{ mapped: ${name} }> & { kept: ${name} }`};
export interface Page<T> { data: T[] }
export type PetPage = { page: Page<${name}>${side === 'old' ? '' : ' | undefined'}; pageSame: Page<${name}> };
export declare class PetsError extends Error {
  get accessor(): ${name}${side === 'old' ? '' : ' | undefined'};
  readonly property${mark}: ${name};
}
export declare class PetsClient { getPet(): Pet; getRecord(): PetRecord; getPage(): PetPage; }
`,
    };
  };

  it('reads each as the optional member it is', async () => {
    const { retyped } = await compatDiff(nodeExtractor, sdk('old'), sdk('new'));
    expect(retyped).toEqual({
      // Unchanged in optionality.
      'Base.inherited': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.own': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.optionalBoth': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'PetRecord.kept': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'PetPage.pageSame': 'soft-risk: Page<ErrorBody> → Page<ErrorBodyWithCode>',
      // Inherited through `Partial<Base>`, a `readonly` member, `?` beside an
      // `undefined` of its own, a member a mapped type made optional.
      'Pet.inherited': 'breaking: ErrorBody → ErrorBodyWithCode',
      'Pet.readOnly': 'breaking: ErrorBody → ErrorBodyWithCode',
      'Pet.explicit': 'breaking: ErrorBody → ErrorBodyWithCode',
      'PetRecord.mapped': 'breaking: ErrorBody → ErrorBodyWithCode',
      // In the type text: under the SDK's own generic, an accessor, a class
      // property.
      'PetPage.page': 'breaking: Page<ErrorBody> → Page<ErrorBodyWithCode> | undefined',
      'PetsError.accessor': 'breaking: ErrorBody → ErrorBodyWithCode | undefined',
      'PetsError.property': 'breaking: ErrorBody → ErrorBodyWithCode | undefined',
    });
  });

  it('under exactOptionalPropertyTypes, but for a class property, whose `?` the snapshot then records nowhere', async () => {
    const options = { exactOptionalPropertyTypes: true };
    const { retyped, candidate } = await compatDiff(nodeExtractor, sdk('old', options), sdk('new', options));
    expect(retyped).toEqual({
      'Base.inherited': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.own': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'Pet.optionalBoth': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'PetRecord.kept': 'soft-risk: ErrorBody → ErrorBodyWithCode',
      'PetPage.pageSame': 'soft-risk: Page<ErrorBody> → Page<ErrorBodyWithCode>',
      'Pet.inherited': 'breaking: ErrorBody → ErrorBodyWithCode',
      'Pet.readOnly': 'breaking: ErrorBody → ErrorBodyWithCode',
      // The explicit `undefined` is part of the member's type under the option.
      'Pet.explicit': 'breaking: ErrorBody → ErrorBodyWithCode | undefined',
      'PetRecord.mapped': 'breaking: ErrorBody → ErrorBodyWithCode',
      'PetPage.page': 'breaking: Page<ErrorBody> → Page<ErrorBodyWithCode> | undefined',
      'PetsError.accessor': 'breaking: ErrorBody → ErrorBodyWithCode | undefined',
      // Left as it is: under the option the checker prints `property?: T` as
      // `T`, and a class's properties carry no `optional`, so nothing in the
      // snapshot says the property became optional. `property: T` →
      // `property?: T` is not reported there without the retype either.
      'PetsError.property': 'soft-risk: ErrorBody → ErrorBodyWithCode',
    });
    const property = candidate.symbols.find((entry) => entry.fqName === 'PetsError.property');
    expect([property?.typeRef?.name, property?.optional]).toEqual(['ErrorBodyWithCode', undefined]);
  });
});

// ---------------------------------------------------------------------------
// Who reads the field: a type callers only build (the review of #766)
// ---------------------------------------------------------------------------

/**
 * `owner: Owner%` → `owner?: OwnerWithCode%` on one type, by who uses that
 * type, with what a caller wrote against the old SDK. `tsc --strict` on that
 * call against the new SDK is what the report is held to: the retype is
 * breaking exactly when the call no longer compiles, but for the rows that
 * say why the report is the stricter of the two (`stricter`).
 */
interface UseRow {
  name: string;
  /** Declarations beside `Owner%` and `OwnerWithCode%`; each declared name ends in `%`. */
  sdk: (side: Side) => string;
  /** Statements written for the old SDK; `pets` is a `PetsClient%`, `owner` an `Owner%`. */
  call: string;
  /** The field under test, when it is not `CreatePetOptions%.owner`. */
  field?: string;
  /** The field's lines. */
  reported: string[];
  /** Why the report is breaking where the call still compiles. */
  stricter?: string;
  /** Why the report is soft-risk where the call no longer compiles. */
  missed?: string;
}

/** `owner: Owner%` in the old SDK, `owner?: OwnerWithCode%` in the new one. */
const ownerEdit = (side: Side) => (side === 'old' ? 'owner: Owner%' : 'owner?: OwnerWithCode%');
const useOptions = (side: Side, name = 'CreatePetOptions%') =>
  `export interface ${name} { id: string; ${ownerEdit(side)} }\n`;
const useClient = (members: string) => `export declare class PetsClient% {\n  ${members}\n}\n`;
const KEPT = ['soft-risk field_type_changed'];
const NOT_KEPT = ['breaking field_type_changed'];
const BUILD = `pets.create({ id: '1', owner: { name: 'Rex' } }); pets.create({ id: '1', owner });`;
const READ_BACK = `const read: string = pets.create({ id: '1', owner }).owner.name; void read;`;
const MAY_TAKE =
  'a generic that is not known to only hold its argument may hand it back, so the field may have a reader';
const AN_OVERRIDE =
  "a class's method is recorded the same whether callers call it or override it: what it takes counts as built";
/** `CreatePetOptions%` is what the caller's handler is handed, and `on` takes the handler as `parameters`. */
const handedBack = (name: string, parameters: string, call: string, more = ''): UseRow => ({
  name,
  sdk: (side) => `${useOptions(side)}${more}${useClient(`on(${parameters}): void;`)}`,
  call,
  reported: NOT_KEPT,
});
const HANDLE = `(event) => { const n: string = event.owner.name; void n; }`;

/** `create` takes `parameter` and returns `returns`. */
const used = (
  name: string,
  parameter: string,
  call: string,
  reported: string[],
  extra: { returns?: string; more?: string; stricter?: string } = {},
): UseRow => ({
  name,
  sdk: (side) =>
    `${useOptions(side)}${extra.more ?? ''}${useClient(`create(options: ${parameter}): ${extra.returns ?? 'void'};`)}`,
  call,
  reported,
  ...(extra.stricter === undefined ? {} : { stricter: extra.stricter }),
});

/** `CreatePetOptions%.owner` spelled another way on each side, on a type `create` only takes. */
const onlyBuilt = (
  name: string,
  before: string,
  after: string,
  call: string,
  reported: string[],
  stricter?: string,
): UseRow => ({
  name,
  sdk: (side) =>
    `export interface CreatePetOptions% { id: string; ${side === 'old' ? before : after} }\n${useClient('create(options: CreatePetOptions%): void;')}`,
  call,
  reported,
  ...(stricter === undefined ? {} : { stricter }),
});

const USE_ROWS: UseRow[] = [
  // The review's two rows.
  used('only built', 'CreatePetOptions%', BUILD, KEPT),
  used('built and returned', 'CreatePetOptions%', READ_BACK, NOT_KEPT, { returns: 'CreatePetOptions%' }),

  // Built through what holds it.
  used('only built: an optional parameter', 'CreatePetOptions% | undefined', BUILD, KEPT),
  used('only built: an array', 'CreatePetOptions%[]', `pets.create([{ id: '1', owner }]);`, KEPT),
  used(
    'only built: a promise',
    'Promise<CreatePetOptions%>',
    `pets.create(Promise.resolve({ id: '1', owner }));`,
    KEPT,
  ),
  used('only built: Partial', 'Partial<CreatePetOptions%>', `pets.create({ owner });`, KEPT),
  used('only built: Omit of another member', 'Omit<CreatePetOptions%, "id">', `pets.create({ owner });`, KEPT),
  used('only built: a union', 'CreatePetOptions% | string', BUILD, KEPT),
  {
    name: 'only built: a constructor parameter',
    sdk: (side) =>
      `${useOptions(side)}export declare class PetsClient% {\n  constructor(options: CreatePetOptions%);\n}\n`,
    call: `void new sdk.PetsClient%({ id: '1', owner });`,
    reported: KEPT,
  },
  {
    name: 'only built: a member of the options a method takes',
    sdk: (side) =>
      `${useOptions(side, 'OwnerInput%')}export interface CreatePetOptions% { input: OwnerInput% }\n${useClient('create(options: CreatePetOptions%): void;')}`,
    call: `pets.create({ input: { id: '1', owner } });`,
    field: 'OwnerInput%.owner',
    reported: KEPT,
  },
  {
    name: 'only built: an object type alias',
    sdk: (side) =>
      `export type CreatePetOptions% = { id: string; ${ownerEdit(side)} };\n${useClient('create(options: CreatePetOptions%): void;')}`,
    call: BUILD,
    reported: KEPT,
  },
  used('only built: Readonly', 'Readonly<CreatePetOptions%>', BUILD, NOT_KEPT, { stricter: MAY_TAKE }),
  used(
    'only built: a record',
    'Record<string, CreatePetOptions%>',
    `pets.create({ a: { id: '1', owner } });`,
    NOT_KEPT,
    {
      stricter: MAY_TAKE,
    },
  ),
  used(
    "only built: the SDK's own generic that holds it",
    'Box%<CreatePetOptions%>',
    `pets.create({ value: { id: '1', owner } });`,
    NOT_KEPT,
    {
      more: 'export interface Box%<T> { value: T }\n',
      stricter: MAY_TAKE,
    },
  ),

  // Read through what a callable returns.
  used(
    'returned in a promise',
    'CreatePetOptions%',
    `void pets.create({ id: '1', owner }).then((o) => o.owner.name);`,
    NOT_KEPT,
    {
      returns: 'Promise<CreatePetOptions%>',
    },
  ),
  used(
    'returned in an array',
    'CreatePetOptions%',
    `const n: string = pets.create({ id: '1', owner })[0].owner.name; void n;`,
    NOT_KEPT,
    {
      returns: 'CreatePetOptions%[]',
    },
  ),
  used(
    'returned in a record',
    'CreatePetOptions%',
    `const n: string = pets.create({ id: '1', owner }).a.owner.name; void n;`,
    NOT_KEPT,
    {
      returns: 'Record<"a", CreatePetOptions%>',
    },
  ),
  used(
    'returned in a union',
    'CreatePetOptions%',
    `const o = pets.create({ id: '1', owner }); if (o !== null) { const n: string = o.owner.name; void n; }`,
    NOT_KEPT,
    { returns: 'CreatePetOptions% | null' },
  ),
  used(
    "returned in the SDK's own generic",
    'CreatePetOptions%',
    `const n: string = pets.create({ id: '1', owner }).data[0].owner.name; void n;`,
    NOT_KEPT,
    {
      returns: 'Page%<CreatePetOptions%>',
      more: 'export interface Page%<T> { data: T[] }\n',
    },
  ),
  {
    name: 'taken by one method, returned by another',
    sdk: (side) =>
      `${useOptions(side)}${useClient('create(options: CreatePetOptions%): void;\n  last(): CreatePetOptions%;')}`,
    call: `pets.create({ id: '1', owner }); const n: string = pets.last().owner.name; void n;`,
    reported: NOT_KEPT,
  },
  {
    name: 'returned through the type that holds it',
    sdk: (side) =>
      `${useOptions(side)}export interface Receipt% { options: CreatePetOptions% }\n${useClient('create(options: CreatePetOptions%): Receipt%;')}`,
    call: `const n: string = pets.create({ id: '1', owner }).options.owner.name; void n;`,
    reported: NOT_KEPT,
  },
  {
    name: 'returned through a subtype that inherits the field',
    sdk: (side) =>
      `${useOptions(side)}export interface Pet% extends CreatePetOptions% { name: string }\n${useClient('create(options: CreatePetOptions%): Pet%;')}`,
    call: `const n: string = pets.create({ id: '1', owner }).owner.name; void n;`,
    reported: NOT_KEPT,
  },
  {
    name: 'returned through an alias of a union',
    sdk: (side) =>
      `${useOptions(side)}export type Result% = CreatePetOptions% | string;\n${useClient('create(options: CreatePetOptions%): Result%;')}`,
    call: `const r = pets.create({ id: '1', owner }); if (typeof r !== 'string') { const n: string = r.owner.name; void n; }`,
    reported: NOT_KEPT,
  },
  {
    name: 'a public property of the client class',
    sdk: (side) =>
      `${useOptions(side)}${useClient('lastOptions: CreatePetOptions%;\n  create(options: CreatePetOptions%): void;')}`,
    call: `pets.create({ id: '1', owner }); const n: string = pets.lastOptions.owner.name; void n;`,
    reported: NOT_KEPT,
  },
  {
    name: 'a property of a class that is thrown',
    sdk: (side) =>
      `${useOptions(side)}export declare class PetsError% extends Error {\n  options: CreatePetOptions%;\n}\n${useClient('create(options: CreatePetOptions%): void;')}`,
    call: `const failed = null! as sdk.PetsError%; const n: string = failed.options.owner.name; void n;`,
    reported: NOT_KEPT,
  },

  // Returned in a part: read only where the part hands the field as one that is there.
  used(
    'returned as Partial',
    'CreatePetOptions%',
    `const o: sdk.Owner% | undefined = pets.create({ id: '1', owner }).owner; void o;`,
    KEPT,
    {
      returns: 'Partial<CreatePetOptions%>',
    },
  ),
  used('returned as Pick of the field', 'CreatePetOptions%', READ_BACK, NOT_KEPT, {
    returns: 'Pick<CreatePetOptions%, "owner">',
  }),
  used(
    'returned as Pick of another member',
    'CreatePetOptions%',
    `const i: string = pets.create({ id: '1', owner }).id; void i;`,
    KEPT,
    {
      returns: 'Pick<CreatePetOptions%, "id">',
    },
  ),
  used(
    'returned as Omit of the field',
    'CreatePetOptions%',
    `const i: string = pets.create({ id: '1', owner }).id; void i;`,
    KEPT,
    {
      returns: 'Omit<CreatePetOptions%, "owner">',
    },
  ),
  used('returned as Omit of another member', 'CreatePetOptions%', READ_BACK, NOT_KEPT, {
    returns: 'Omit<CreatePetOptions%, "id">',
  }),

  // What a parameter hands back to the caller.
  {
    name: "a callback's parameter",
    sdk: (side) => `${useOptions(side)}${useClient('on(handler: (event: CreatePetOptions%) => void): void;')}`,
    call: `pets.on((event) => { const n: string = event.owner.name; void n; });`,
    reported: NOT_KEPT,
  },
  {
    name: "a callback's parameter, and built as well",
    sdk: (side) =>
      `${useOptions(side)}${useClient('create(options: CreatePetOptions%): void;\n  on(handler: (event: CreatePetOptions%) => void): void;')}`,
    call: `pets.create({ id: '1', owner }); pets.on((event) => { const n: string = event.owner.name; void n; });`,
    reported: NOT_KEPT,
  },
  {
    name: 'a callback in the options a method takes',
    sdk: (side) =>
      `${useOptions(side, 'DoneEvent%')}export interface CreatePetOptions% { onDone: (event: DoneEvent%) => void }\n${useClient('create(options: CreatePetOptions%): void;')}`,
    call: `pets.create({ onDone: (event) => { const n: string = event.owner.name; void n; } });`,
    field: 'DoneEvent%.owner',
    reported: NOT_KEPT,
  },
  {
    name: 'a method of the options a method takes',
    sdk: (side) =>
      `${useOptions(side, 'DoneEvent%')}export interface CreatePetOptions% { onDone(event: DoneEvent%): void }\n${useClient('create(options: CreatePetOptions%): void;')}`,
    call: `pets.create({ onDone(event) { const n: string = event.owner.name; void n; } });`,
    field: 'DoneEvent%.owner',
    reported: NOT_KEPT,
  },
  {
    name: 'a method of an object type written in place',
    sdk: (side) =>
      `${useOptions(side)}${useClient('create(options: { onDone?(event: CreatePetOptions%): void }): void;')}`,
    call: `pets.create({ onDone(event) { const n: string = event.owner.name; void n; } });`,
    reported: NOT_KEPT,
  },
  {
    name: "the SDK's own alias of a callback",
    sdk: (side) =>
      `${useOptions(side)}export type Handler%<T> = (event: T) => void;\n${useClient('on(handler: Handler%<CreatePetOptions%>): void;')}`,
    call: `pets.on((event) => { const n: string = event.owner.name; void n; });`,
    reported: NOT_KEPT,
  },
  {
    name: "a library's generic that takes it",
    sdk: (side) => `${useOptions(side)}${useClient('pipe(sink: WritableStream<CreatePetOptions%>): void;')}`,
    call: `pets.pipe(new WritableStream({ write(chunk) { const n: string = chunk.owner.name; void n; } }));`,
    reported: NOT_KEPT,
  },
  handedBack('an optional callback', 'handler?: (event: CreatePetOptions%) => void', `pets.on(${HANDLE});`),
  handedBack('an array of callbacks', 'handlers: Array<(event: CreatePetOptions%) => void>', `pets.on([${HANDLE}]);`),
  handedBack(
    'a listener after an event name, with an overload',
    'name: "pet", listener: (event: CreatePetOptions%) => void): void;\n  on(name: "done", listener: () => void',
    `pets.on('pet', ${HANDLE});`,
  ),
  handedBack(
    'a callback that is handed a promise of it',
    'handler: (pending: Promise<CreatePetOptions%>) => void',
    `pets.on((pending) => { void pending.then((event) => event.owner.name); });`,
  ),
  handedBack(
    "the SDK's own alias of a callback, without a type parameter",
    'handler: PetHandler%',
    `pets.on(${HANDLE});`,
    'export type PetHandler% = (event: CreatePetOptions%) => void;\n',
  ),
  handedBack(
    'an interface with a call signature',
    'handler: PetHandler%',
    `pets.on(${HANDLE});`,
    'export interface PetHandler% { (event: CreatePetOptions%): void }\n',
  ),
  {
    name: 'an interface with a call signature, and built as well',
    sdk: (side) =>
      `${useOptions(side)}export interface PetHandler% { (event: CreatePetOptions%): void }\n${useClient('create(options: CreatePetOptions%): void;\n  on(handler: PetHandler%): void;')}`,
    call: `pets.create({ id: '1', owner }); pets.on(${HANDLE});`,
    reported: NOT_KEPT,
  },
  {
    name: 'a class the caller subclasses to be called back',
    sdk: (side) =>
      `${useOptions(side)}export declare abstract class PetListener% {\n  abstract onPet(event: CreatePetOptions%): void;\n}\n${useClient('subscribe(listener: PetListener%): void;')}`,
    call: `class Mine extends sdk.PetListener% { onPet(event: sdk.CreatePetOptions%): void { const n: string = event.owner.name; void n; } } pets.subscribe(new Mine());`,
    reported: KEPT,
    missed: AN_OVERRIDE,
  },
  {
    name: 'a class nothing takes, subclassed to be called back by its own method',
    sdk: (side) =>
      `${useOptions(side)}export declare abstract class PetWorker% {\n  abstract onPet(event: CreatePetOptions%): void;\n  run(): void;\n}\n${useClient('ping(): void;')}`,
    call: `class Mine extends sdk.PetWorker% { onPet(event: sdk.CreatePetOptions%): void { const n: string = event.owner.name; void n; } } new Mine().run();`,
    reported: KEPT,
    missed: AN_OVERRIDE,
  },
  {
    name: 'only built, and under an index signature of another type a method takes',
    sdk: (side) =>
      `${useOptions(side)}export interface PetsByName% { [name: string]: CreatePetOptions% }\n${useClient('create(options: CreatePetOptions%): void;\n  createAll(all: PetsByName%): void;')}`,
    call: `pets.create({ id: '1', owner }); pets.createAll({ rex: { id: '1', owner } });`,
    reported: KEPT,
  },
  {
    name: 'a property of a class with a function type, which the caller assigns',
    sdk: (side) => `${useOptions(side)}${useClient('onPet: (event: CreatePetOptions%) => void;')}`,
    call: `pets.onPet = ${HANDLE};`,
    reported: KEPT,
    missed: 'a member of a class that can be called is recorded as a method, whether the SDK or the caller writes it',
  },
  {
    name: 'an interface the caller implements to be called back',
    sdk: (side) =>
      `${useOptions(side)}export interface PetObserver% { onPet(event: CreatePetOptions%): void }\n${useClient('subscribe(observer: PetObserver%): void;')}`,
    call: `pets.subscribe({ onPet(event) { const n: string = event.owner.name; void n; } });`,
    reported: NOT_KEPT,
  },
  {
    name: 'only built, by a method of a client another class takes in its constructor',
    sdk: (side) =>
      `${useOptions(side)}${useClient('create(options: CreatePetOptions%): void;')}export declare class Uploader% {\n  constructor(client: PetsClient%);\n}\n`,
    call: BUILD,
    reported: KEPT,
  },
  {
    name: 'only built, by a method of a resource class that takes the client and that the client holds',
    sdk: (side) =>
      `${useOptions(side)}export declare class PetsApi% {\n  constructor(client: PetsClient%);\n  create(options: CreatePetOptions%): void;\n}\nexport declare class PetsClient% {\n  readonly api: PetsApi%;\n  request(path: string): void;\n}\n`,
    call: `pets.api.create({ id: '1', owner: { name: 'Rex' } }); pets.api.create({ id: '1', owner });`,
    reported: KEPT,
  },
  {
    name: 'only built, by a method of an interface the client holds',
    sdk: (side) =>
      `${useOptions(side)}export interface PetsApi% { create(options: CreatePetOptions%): void }\nexport declare class PetsClient% {\n  readonly api: PetsApi%;\n}\n`,
    call: `pets.api.create({ id: '1', owner: { name: 'Rex' } }); pets.api.create({ id: '1', owner });`,
    reported: NOT_KEPT,
    stricter:
      "an interface's method is a member with a function type, read whole where it is handed out: no callable takes the type",
  },
  {
    name: "a callback's result",
    sdk: (side) => `${useOptions(side)}${useClient('each(build: () => CreatePetOptions%): void;')}`,
    call: `pets.each(() => ({ id: '1', owner }));`,
    reported: NOT_KEPT,
    stricter: 'a text with a function type is read whole: its result is not told apart from its parameters',
  },

  // Neither taken nor returned: an exported type is read by code the snapshot does not show.
  {
    name: 'a type nothing takes or returns',
    sdk: (side) => `${useOptions(side)}${useClient('ping(): void;')}`,
    call: `const mine = null! as sdk.CreatePetOptions%; const n: string = mine.owner.name; void n;`,
    reported: NOT_KEPT,
  },

  {
    name: 'built, and held by a type nothing takes or returns',
    sdk: (side) =>
      `${useOptions(side)}export interface PetEvent% { options: CreatePetOptions% }\n${useClient('create(options: CreatePetOptions%): void;')}`,
    call: `pets.create({ id: '1', owner }); const event = null! as sdk.PetEvent%; const n: string = event.options.owner.name; void n;`,
    reported: NOT_KEPT,
  },

  // The same type, only built, with the edit spelled otherwise.
  onlyBuilt('only built, the plain retype', 'owner: Owner%', 'owner: OwnerWithCode%', BUILD, KEPT),
  onlyBuilt('only built, the optionality alone', 'owner: Owner%', 'owner?: Owner%', BUILD, []),
  onlyBuilt(
    'only built, the spelling in the type text',
    'owner: Owner%',
    'owner: OwnerWithCode% | undefined',
    BUILD,
    NOT_KEPT,
    'the same change without the retype is a breaking field_type_changed: the two type texts differ',
  ),
  onlyBuilt(
    'only built, the spelling alone',
    'owner: Owner%',
    'owner: Owner% | undefined',
    BUILD,
    NOT_KEPT,
    'no retype: a change of the type text is breaking whoever reads or writes the field',
  ),
  onlyBuilt('only built, the reverse', 'owner?: Owner%', 'owner: OwnerWithCode%', `pets.create({ id: '1' });`, [
    'soft-risk field_type_changed',
    'breaking field_requiredness_increased',
  ]),
];

/** Every row in one SDK pair: what the report says of each row's field, and what `tsc` says of its call. */
async function buildUseTable() {
  const suffix = (index: number) => `_${index}`;
  const of = (text: string, index: number) => text.replaceAll('%', suffix(index));
  const files = (side: Side): Record<string, string> => ({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, lib: ['es2022', 'dom'] },
      include: ['src'],
    }),
    'src/index.ts': USE_ROWS.map((row, index) =>
      of(
        `export interface Owner% { name: string }\n${side === 'new' ? 'export interface OwnerWithCode% { code?: string; name: string }\n' : ''}${row.sdk(side)}`,
        index,
      ),
    ).join('\n'),
    // One line per row, so a diagnostic's line is its row; the import is line 1.
    'src/calls.ts': [
      "import * as sdk from './index';",
      ...USE_ROWS.map(
        (row, index) =>
          `{ const pets = null! as sdk.PetsClient${suffix(index)}; const owner = null! as sdk.Owner${suffix(index)}; void pets; void owner; ${of(row.call, index)} }`,
      ),
    ].join('\n'),
  });
  const result = await compatDiff(nodeExtractor, files('old'), files('new'));
  const refused = (root: string) => new Set(compile(root, 'src/calls.ts').map(({ line }) => line - 2));
  const before = refused(result.oldRoot);
  const after = refused(result.newRoot);
  const linesOf = (diff: CompatDiffResult, symbol: string) =>
    diff.changes.filter((change) => change.symbol === symbol).map((change) => `${change.severity} ${change.category}`);
  const olderBaseline = diffSnapshots(withoutOptionality(result.baseline), result.candidate);
  // The fields callers supply: the ones of a type a callable takes, in a part that keeps them.
  const takenBy = inputTypes(result.baseline);
  const supplied = new Set(
    result.baseline.symbols.filter((symbol) => takenBy.member(symbol) !== undefined).map((symbol) => symbol.fqName),
  );
  return USE_ROWS.map((row, index) => {
    const symbol = of(row.field ?? 'CreatePetOptions%.owner', index);
    const reported = linesOf(result.diff, symbol);
    return {
      row,
      reported,
      reportsBreak: reported.some((line) => line.startsWith('breaking ')),
      hint: result.diff.changes.find((change) => change.symbol === symbol)?.remediation,
      compiledBefore: !before.has(index),
      breaksAfter: after.has(index),
      againstAnOlderBaseline: linesOf(olderBaseline, symbol),
      supplied: supplied.has(symbol),
    };
  });
}

describe('#765 a field that becomes optional as it is retyped, by who reads the type that holds it', () => {
  let table: Awaited<ReturnType<typeof buildUseTable>>;
  beforeAll(async () => {
    table = await buildUseTable();
  }, 120_000);

  it('builds the table from calls that compile against the old SDK', () => {
    expect(table.filter((entry) => !entry.compiledBefore).map((entry) => entry.row.name)).toEqual([]);
    expect(new Set(USE_ROWS.map((row) => row.name)).size).toBe(USE_ROWS.length);
    expect(USE_ROWS.length).toBe(60);
  });

  it("keeps the downgrade on a type callers only build, and not on one that is also returned (the review's two rows)", () => {
    const [onlyTaken, alsoReturned] = table;
    expect(onlyTaken.reported).toEqual(['soft-risk field_type_changed']);
    expect(onlyTaken.hint).toContain('Schema `OwnerWithCode_0` looks like `Owner_0` with additional fields.');
    expect(onlyTaken.breaksAfter).toBe(false);
    expect(alsoReturned.reported).toEqual(['breaking field_type_changed']);
    expect(alsoReturned.hint).toBeUndefined();
    expect(alsoReturned.breaksAfter).toBe(true);
  });

  it('reports each row as pinned', () => {
    for (const { row, reported } of table) expect(reported, row.name).toEqual(row.reported);
  });

  it('has a breaking line exactly where tsc refuses the call, but for the rows that say why not', () => {
    for (const { row, reportsBreak, breaksAfter } of table) {
      expect(reportsBreak === breaksAfter ? 'agrees with tsc' : 'differs', row.name).toBe(
        row.stricter === undefined && row.missed === undefined ? 'agrees with tsc' : 'differs',
      );
    }
    // Where the report is the stricter of the two: a break it reports and no caller meets.
    const stricter = table.filter((entry) => entry.row.stricter !== undefined);
    expect(stricter.every((entry) => entry.reportsBreak && !entry.breaksAfter)).toBe(true);
    expect(stricter.map((entry) => entry.row.name)).toEqual([
      'only built: Readonly',
      'only built: a record',
      "only built: the SDK's own generic that holds it",
      'only built, by a method of an interface the client holds',
      "a callback's result",
      'only built, the spelling in the type text',
      'only built, the spelling alone',
    ]);
    // Where it is the laxer: the one reader it does not count, a caller that writes a method of a
    // class of the SDK's itself. The line stays in the report as soft-risk, with its hint.
    const missed = table.filter((entry) => entry.row.missed !== undefined);
    expect(missed.every((entry) => !entry.reportsBreak && entry.breaksAfter && entry.hint !== undefined)).toBe(true);
    expect(missed.map((entry) => entry.row.name)).toEqual([
      'a class the caller subclasses to be called back',
      'a class nothing takes, subclassed to be called back by its own method',
      'a property of a class with a function type, which the caller assigns',
    ]);
  });

  it('is never reported more severely than the worse of the plain retype and the change of optionality alone', () => {
    const lines = (name: string) => table.find((entry) => entry.row.name === name)!.reported;
    // By its `?`: neither half is reported as a break, and neither is the two together.
    expect(lines('only built, the plain retype')).toEqual(['soft-risk field_type_changed']);
    expect(lines('only built, the optionality alone')).toEqual([]);
    expect(lines('only built')).toEqual(['soft-risk field_type_changed']);
    // By a spelling in the type text: that half is a break alone, so the two together are.
    expect(lines('only built, the spelling alone')).toEqual(['breaking field_type_changed']);
    expect(lines('only built, the spelling in the type text')).toEqual(['breaking field_type_changed']);
  });

  it('reads none of it from a baseline that records no optionality', () => {
    const credited: string[] = [];
    let refused = 0;
    for (const { row, againstAnOlderBaseline, supplied } of table) {
      if (!row.sdk('new').includes(ownerEdit('new'))) continue;
      // Such a baseline does not say the field was required, so no field is
      // read as newly optional, whoever reads it. Nor does it say what
      // `Owner` requires of the callers that build one, so the retype of a
      // field they supply is not credited against it at all (#771).
      const line = supplied ? 'breaking field_type_changed' : 'soft-risk field_type_changed';
      expect(againstAnOlderBaseline, row.name).toEqual([line]);
      if (supplied) refused++;
      else credited.push(row.name);
    }
    // The three rows no callable takes the type in, so that only who reads
    // it could refuse the downgrade, which is what this baseline cannot say.
    // The handler of the first is handed the value by a call signature, and
    // the method of the second is a member of an interface the client holds:
    // no walk from a parameter leads to either.
    expect(credited).toEqual([
      'an interface with a call signature',
      'only built, by a method of an interface the client holds',
      'a type nothing takes or returns',
    ]);
    expect(refused).toBe(52);
  });
});

// ---------------------------------------------------------------------------
// What the rule does not reach
// ---------------------------------------------------------------------------

describe('#765 what stays as it was', () => {
  it('a parameter: its retype is weighed by its own rule (#752), which reads the union', async () => {
    const sdk = (side: 'old' | 'new', options: string) => ({
      'tsconfig.json': TSCONFIG,
      'src/index.ts': `export interface RequestOptions { timeout?: number }
${side === 'new' ? 'export interface RetryRequestOptions { timeout?: number; retries?: number }\n' : ''}
export declare class PetsClient { get(id: string, options: ${options}): void; }
`,
    });
    const became = async (before: string, after: string) => {
      const { diff } = await compatDiff(nodeExtractor, sdk('old', before), sdk('new', after));
      return diff.changes
        .filter((change) => change.symbol === 'PetsClient.get')
        .map((change) => `${change.severity} ${change.category}`);
    };
    // A parameter that also takes `undefined` takes every old argument; one
    // that no longer does is refused. Neither is the downgrade of this issue.
    expect(await became('RequestOptions', 'RetryRequestOptions | undefined')).toEqual([
      'soft-risk parameter_type_narrowed',
    ]);
    expect(await became('RequestOptions | undefined', 'RetryRequestOptions')).toEqual([
      'breaking parameter_type_narrowed',
    ]);
  });

  it('a member of a renamed type: its removal is downgraded by its owner, whatever became of the member', () => {
    const diff = diffSnapshots(
      snapshot('node', [...model('Key', { id: 'string', label: member('string', false) })]),
      snapshot('node', [...model('OrgKey', { id: 'string', label: member('string | null', true), org: 'string' })]),
    );
    expect(diff.changes.map((change) => `${change.severity} ${change.category} ${change.symbol}`)).toEqual([
      'breaking symbol_removed Key',
      'soft-risk symbol_removed Key.id',
      'soft-risk symbol_removed Key.label',
      'additive symbol_added OrgKey',
      'additive symbol_added OrgKey.id',
      'additive symbol_added OrgKey.label',
      'additive symbol_added OrgKey.org',
    ]);
  });

  it('what else stands around the two names: an array or a generic one side has', () => {
    const fork = SCENARIOS['a schema fork, on a field'];
    // The base's rule reads the two names (#757, "Left as is"); only what the
    // texts say of absence is compared now.
    expect(reportedLine(fork, member('ErrorBody'), member('ErrorBodyWithCode[]')).severity).toBe('soft-risk');
    expect(reportedLine(fork, member('ErrorBody | null'), member('ErrorBodyWithCode[] | null')).severity).toBe(
      'soft-risk',
    );
    expect(reportedLine(fork, member('ErrorBody | null'), member('(ErrorBodyWithCode | null)[]'))).toEqual(WITHHELD);
  });

  it('a change of the spelling alone, and a retype no rule covers', () => {
    const fork = SCENARIOS['a schema fork, on a field'];
    for (const optional of ['ErrorBody | undefined', 'ErrorBody | null', '?ErrorBody', 'Optional[ErrorBody]']) {
      expect(reportedLine(fork, member('ErrorBody'), member(optional)), optional).toEqual(WITHHELD);
      expect(reportedLine(fork, member(optional), member('ErrorBody')), optional).toEqual(WITHHELD);
    }
    // The new type already existed: breaking with the same spelling on both sides too.
    const existing: Scenario = {
      symbol: 'Pet.failure',
      names: ['ErrorBody', 'ErrorBodyWithCode'],
      build: (before, after) => ({
        baseline: [...errorBody, ...errorBodyWithCode, ...model('Pet', { failure: before })],
        candidate: [...errorBody, ...errorBodyWithCode, ...model('Pet', { failure: after })],
      }),
    };
    expect(reportedLine(existing, member('ErrorBody | null'), member('ErrorBodyWithCode | null'))).toEqual(WITHHELD);
    expect(reportedLine(existing, member('ErrorBody'), member('ErrorBodyWithCode | null'))).toEqual(WITHHELD);
  });
});
