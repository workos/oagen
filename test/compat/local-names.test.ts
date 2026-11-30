import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { severityMeetsThreshold } from '../../src/compat/config.js';
import { diffSnapshots } from '../../src/compat/differ.js';
import type { CompatDiffResult } from '../../src/compat/differ.js';
import { registerExtractor } from '../../src/compat/extractor-registry.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatParameter, CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { acceptsEveryValue, takesSuppliedValues } from '../../src/compat/parameter-types.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import { COMPAT_SCHEMA_VERSION } from '../../src/compat/schema.js';
import { declaredTypes } from '../../src/compat/type-graph.js';
import type { ApiSurface, LocalNames } from '../../src/compat/types.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { phpExtractor } from '../../src/compat/extractors/php.js';
import { pythonExtractor } from '../../src/compat/extractors/python.js';
import { runCompatCheck } from '../../src/verify/run-compat-check.js';

/**
 * #773: since #752 a retyped parameter is soft-risk in TypeScript when its
 * new type accepts every value of the old one, and a name that stands in both
 * texts is accepted when the two snapshots declare it alike. A name neither
 * declares was taken for one type: a global, a type of another package. A
 * method's or a class's type parameter and a type the SDK uses without
 * exporting it are such names too, and they change with the SDK. So
 * `petId: T` → `T | undefined` was soft-risk while `T`'s constraint went from
 * `string` to `number`.
 *
 * The node extractor now lists those names on whatever carries the type text
 * (`localNames`), each with what it stands for as a text, and the differ
 * takes a listed name for one type only when both snapshots list it with the
 * same text.
 */

// ---------------------------------------------------------------------------
// SDKs on disk
// ---------------------------------------------------------------------------

const roots: string[] = [];

function writeSdk(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-773-'));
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

const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true }, include: ['src'] });
const PETKIT = {
  'node_modules/petkit/package.json': JSON.stringify({ name: 'petkit', version: '1.0.0', types: 'index.d.ts' }),
  'node_modules/petkit/index.d.ts': 'export interface Options { timeout?: number }\n',
};
const nodeSdk = (source: string, files: Record<string, string> = {}): Record<string, string> => ({
  'tsconfig.json': TSCONFIG,
  'src/index.ts': source,
  ...files,
});

const snapshotOf = async (files: Record<string, string>): Promise<CompatSnapshot> =>
  apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(files)));

/** One line per change, as `oagen compat-diff` classifies it. */
const lines = (diff: CompatDiffResult): string[] =>
  diff.changes.map((change) => `${change.severity} ${change.category} ${change.symbol}`);
const notAdditive = (diff: CompatDiffResult): string[] => lines(diff).filter((line) => !line.startsWith('additive '));
const exitCode = (diff: CompatDiffResult): number =>
  diff.changes.some((change) => severityMeetsThreshold(change.severity, 'breaking')) ? 1 : 0;

/** `oagen compat-extract` on both SDKs, then `oagen compat-diff`. */
async function compatDiff(oldFiles: Record<string, string>, newFiles: Record<string, string>) {
  const baseline = await snapshotOf(oldFiles);
  const candidate = await snapshotOf(newFiles);
  const diff = diffSnapshots(baseline, candidate);
  return {
    baseline,
    candidate,
    diff,
    lines: notAdditive(diff),
    report: formatHumanSummary(diff),
    exit: exitCode(diff),
  };
}

/** The codes `tsc --strict` gives each of `files` under `root`, by path. */
function compile(root: string, files: string[]): Map<string, string[]> {
  const program = ts.createProgram(
    files.map((file) => join(root, file)),
    { strict: true, noEmit: true, skipLibCheck: true },
  );
  const codes = new Map<string, string[]>();
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    const file = diagnostic.file ? diagnostic.file.fileName.slice(root.length + 1) : '(options)';
    codes.set(file, [...(codes.get(file) ?? []), `TS${diagnostic.code}`]);
  }
  return codes;
}

/** A snapshot as one written before the key: the same, without `localNames`. */
const beforeTheKey = (snapshot: CompatSnapshot): CompatSnapshot =>
  JSON.parse(JSON.stringify(snapshot, (key, value) => (key === 'localNames' ? undefined : value)));

/** Every `localNames` a snapshot holds, by what carries it. */
function localNamesOf(snapshot: CompatSnapshot): Record<string, LocalNames> {
  const found: Record<string, LocalNames> = {};
  for (const sym of snapshot.symbols) {
    if (sym.localNames !== undefined) found[sym.id] = sym.localNames;
    for (const parameter of sym.parameters ?? []) {
      if (parameter.localNames !== undefined) found[`${sym.id}(${parameter.publicName})`] = parameter.localNames;
    }
  }
  return found;
}

const SOFT_RISK = 'soft-risk';
const BREAKING = 'breaking';

// ---------------------------------------------------------------------------
// The issue's SDKs
// ---------------------------------------------------------------------------

const METHOD = {
  old: nodeSdk(`export declare class PetsClient {\n  get<T extends string>(petId: T): Promise<void>;\n}\n`),
  new: nodeSdk(`export declare class PetsClient {\n  get<T extends number>(petId: T | undefined): Promise<void>;\n}\n`),
  same: nodeSdk(
    `export declare class PetsClient {\n  get<T extends string>(petId: T | undefined): Promise<void>;\n}\n`,
  ),
  caller: `import type { PetsClient } from './src/index';\ndeclare const client: PetsClient;\nvoid client.get('1');\n`,
};
const CLASS = {
  old: nodeSdk(`export declare class PetsClient<T extends string> {\n  get(petId: T): Promise<void>;\n}\n`),
  new: nodeSdk(`export declare class PetsClient<T extends number> {\n  get(petId: T | null): Promise<void>;\n}\n`),
  same: nodeSdk(`export declare class PetsClient<T extends string> {\n  get(petId: T | null): Promise<void>;\n}\n`),
  caller: `import type { PetsClient } from './src/index';\ndeclare const client: PetsClient<'1'>;\nvoid client.get('1');\n`,
};
const unexported = (species: string, filter: string) =>
  nodeSdk(
    `interface Filter { species: ${species} }\nexport declare class PetsClient {\n  list(filter: ${filter}): Promise<void>;\n}\n`,
  );
const UNEXPORTED = {
  old: unexported('string', 'Filter'),
  new: unexported('number', 'Filter | undefined'),
  same: unexported('string', 'Filter | undefined'),
  caller: `import type { PetsClient } from './src/index';\ndeclare const client: PetsClient;\nvoid client.list({ species: 'dog' });\n`,
};

/** What `tsc --strict` says of a caller written for the old SDK, against each side. */
const callerAgainst = (pair: { old: Record<string, string>; caller: string }, files: Record<string, string>) => {
  const codes = compile(writeSdk({ ...files, 'caller.ts': pair.caller }), ['caller.ts']);
  return codes.get('caller.ts')?.join(' ') ?? 'ok';
};

describe("#773 the issue's SDKs", () => {
  it('keeps `petId: T` → `T | undefined` breaking when the method changed what `T` may be', async () => {
    const { report, exit, baseline, candidate } = await compatDiff(METHOD.old, METHOD.new);
    expect(report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 0 soft-risk, 0 additive

        Breaking:
          [parameter_type_narrowed] PetsClient.get — Parameter type changed for "petId" on "PetsClient.get""
    `);
    expect(exit).toBe(1);
    expect(localNamesOf(baseline)).toEqual({ 'method:PetsClient.get(petId)': { T: '<T extends string>' } });
    expect(localNamesOf(candidate)).toEqual({ 'method:PetsClient.get(petId)': { T: '<T extends number>' } });
    // The caller the issue quotes: TS2345 against the new SDK.
    expect(callerAgainst(METHOD, METHOD.old)).toBe('ok');
    expect(callerAgainst(METHOD, METHOD.new)).toBe('TS2345');
  });

  it('keeps `petId: T` → `T | null` breaking when the class changed what its `T` may be', async () => {
    const { report, exit, baseline, candidate } = await compatDiff(CLASS.old, CLASS.new);
    expect(report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 0 soft-risk, 0 additive

        Breaking:
          [parameter_type_narrowed] PetsClient.get — Parameter type changed for "petId" on "PetsClient.get""
    `);
    expect(exit).toBe(1);
    expect(localNamesOf(baseline)).toEqual({ 'method:PetsClient.get(petId)': { T: 'class <T extends string>' } });
    expect(localNamesOf(candidate)).toEqual({ 'method:PetsClient.get(petId)': { T: 'class <T extends number>' } });
    expect(callerAgainst(CLASS, CLASS.old)).toBe('ok');
    expect(callerAgainst(CLASS, CLASS.new)).toBe('TS2344');
  });

  it('keeps `filter: Filter` → `Filter | undefined` breaking when the unexported `Filter` changed', async () => {
    const { report, exit, baseline, candidate } = await compatDiff(UNEXPORTED.old, UNEXPORTED.new);
    expect(report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 0 soft-risk, 0 additive

        Breaking:
          [parameter_type_narrowed] PetsClient.list — Parameter type changed for "filter" on "PetsClient.list""
    `);
    expect(exit).toBe(1);
    expect(localNamesOf(baseline)).toEqual({
      'method:PetsClient.list(filter)': { Filter: 'interface Filter {\n    species: string;\n}' },
    });
    expect(localNamesOf(candidate)).toEqual({
      'method:PetsClient.list(filter)': { Filter: 'interface Filter {\n    species: number;\n}' },
    });
    expect(callerAgainst(UNEXPORTED, UNEXPORTED.old)).toBe('ok');
    expect(callerAgainst(UNEXPORTED, UNEXPORTED.new)).toBe('TS2322');
  });

  it.each([
    ['a method', METHOD, 'PetsClient.get'],
    ['a class', CLASS, 'PetsClient.get'],
    ['an unexported type', UNEXPORTED, 'PetsClient.list'],
  ] as const)('leaves the same edit over %s that did not change soft-risk', async (_, pair, callable) => {
    const { lines: found, exit } = await compatDiff(pair.old, pair.same);
    expect(found).toEqual([`${SOFT_RISK} parameter_type_narrowed ${callable}`]);
    expect(exit).toBe(0);
    expect(callerAgainst(pair, pair.same)).toBe('ok');
  });

  it('leaves a global and a type of another package as they were', async () => {
    const client = (parameter: string) =>
      nodeSdk(
        `import type { Options } from 'petkit';\nexport declare class PetsClient {\n  get(${parameter}): Promise<void>;\n}\n`,
        PETKIT,
      );
    const global = await compatDiff(client('since: Date'), client('since: Date | undefined'));
    expect(global.report).toMatchInlineSnapshot(`
      "Compat report:
        0 breaking, 1 soft-risk, 0 additive

        Soft-risk:
          [parameter_type_narrowed] PetsClient.get — Parameter type changed for "since" on "PetsClient.get"
            hint: Parameter type swap from "Date" to "Date | undefined" accepts every argument callers pass today — every member of the old type is still a member of the new one. Call sites continue to compile; only code that repeats the parameter's type (a wrapper, an override) may want the new one."
    `);
    expect(global.exit).toBe(0);
    expect(localNamesOf(global.candidate)).toEqual({});

    const otherPackage = await compatDiff(client('options: Options'), client('options: Options | undefined'));
    expect(otherPackage.lines).toEqual([`${SOFT_RISK} parameter_type_narrowed PetsClient.get`]);
    expect(otherPackage.exit).toBe(0);
    expect(localNamesOf(otherPackage.candidate)).toEqual({});
  });

  it('reads the same through `oagen verify`', async () => {
    registerExtractor(nodeExtractor);
    const verify = async (pair: { old: Record<string, string> }, files: Record<string, string>) => {
      const baseline = await nodeExtractor.extract(writeSdk(pair.old));
      const result = await runCompatCheck(baseline, writeSdk(files), 'node');
      return { passed: result.passed, lines: notAdditive(result.diff) };
    };
    const GET = (severity: string) => [`${severity} parameter_type_narrowed PetsClient.get`];
    expect(await verify(METHOD, METHOD.new)).toEqual({ passed: false, lines: GET(BREAKING) });
    expect(await verify(METHOD, METHOD.same)).toEqual({ passed: true, lines: GET(SOFT_RISK) });
    expect(await verify(CLASS, CLASS.new)).toEqual({ passed: false, lines: GET(BREAKING) });
    expect(await verify(UNEXPORTED, UNEXPORTED.new)).toEqual({
      passed: false,
      lines: [`${BREAKING} parameter_type_narrowed PetsClient.list`],
    });
  });
});

// ---------------------------------------------------------------------------
// Snapshots by another writer
// ---------------------------------------------------------------------------

describe('#773 a snapshot written before the key', () => {
  const pairs = [
    ['a method', METHOD, 'PetsClient.get'],
    ['a class', CLASS, 'PetsClient.get'],
    ['an unexported type', UNEXPORTED, 'PetsClient.list'],
  ] as const;

  it.each(pairs)('reads two of them as it did: %s', async (_, pair, callable) => {
    // Neither lists a name, so a name neither declares is one type, changed
    // or not: a baseline has to be extracted again for the rule to apply.
    const [old, changed, same] = await Promise.all([pair.old, pair.new, pair.same].map(snapshotOf));
    expect(notAdditive(diffSnapshots(beforeTheKey(old), beforeTheKey(changed)))).toEqual([
      `${SOFT_RISK} parameter_type_narrowed ${callable}`,
    ]);
    expect(notAdditive(diffSnapshots(beforeTheKey(old), beforeTheKey(same)))).toEqual([
      `${SOFT_RISK} parameter_type_narrowed ${callable}`,
    ]);
  });

  it.each(pairs)('does not take a name the other snapshot lists for one type: %s', async (_, pair, callable) => {
    // The candidate says the name is the SDK's own, and the baseline holds
    // nothing to tell the two alike by, whether the declaration changed or not.
    const [old, changed, same] = await Promise.all([pair.old, pair.new, pair.same].map(snapshotOf));
    const GET = [`${BREAKING} parameter_type_narrowed ${callable}`];
    expect(notAdditive(diffSnapshots(beforeTheKey(old), changed))).toEqual(GET);
    expect(notAdditive(diffSnapshots(beforeTheKey(old), same))).toEqual(GET);
    // And the other way around, a baseline written since against a candidate written before.
    expect(notAdditive(diffSnapshots(old, beforeTheKey(changed)))).toEqual(GET);
    expect(notAdditive(diffSnapshots(old, beforeTheKey(same)))).toEqual(GET);
  });

  it('reports nothing between the two writers of one SDK', async () => {
    for (const files of [METHOD.old, CLASS.new, UNEXPORTED.same]) {
      const written = await snapshotOf(files);
      expect(localNamesOf(written)).not.toEqual({});
      expect(diffSnapshots(beforeTheKey(written), written).changes).toEqual([]);
      expect(diffSnapshots(written, beforeTheKey(written)).changes).toEqual([]);
    }
  });

  it('writes no key at all for an SDK that names nothing of its own', async () => {
    const written = await snapshotOf(
      nodeSdk(
        `import type { Options } from 'petkit';
export interface Pet { id: string; tags: string[]; owner?: Owner }
export interface Owner { name: string }
export type PetId = string | number;
export enum Kind { Cat = 'cat', Dog = 'dog' }
export declare class PetsClient {
  constructor(options: Options);
  get(petId: PetId, since: Date, kind: Kind, visit: (pet: Pet) => void): Promise<Pet>;
  list(filter: Partial<Pet>, options?: Options): Promise<Pet[]>;
}
`,
        PETKIT,
      ),
    );
    expect(JSON.stringify(written)).not.toContain('localNames');
    expect(written.schemaVersion).toBe(COMPAT_SCHEMA_VERSION);
    expect(written.schemaVersion).toBe('1');
  });
});

// ---------------------------------------------------------------------------
// What the extractor lists
// ---------------------------------------------------------------------------

describe('#773 nodeExtractor: the type parameters in scope', () => {
  it("lists a method's by its own list, a class's with `class` in front, and each only where the text uses it", async () => {
    const written = await snapshotOf(
      nodeSdk(`export declare class PetsClient<C extends string = string> {
  constructor(seed: C, plain: string);
  get<T extends string, U = T>(petId: T, other: U, mine: C, plain: string): Promise<void>;
  list<T extends number>(petId: T | undefined): Promise<void>;
  find: <G extends number>(id: G) => void;
}
`),
    );
    expect(localNamesOf(written)).toMatchInlineSnapshot(`
      {
        "ctor:PetsClient(seed)": {
          "C": "class <C extends string = string>",
        },
        "method:PetsClient.find(id)": {
          "G": "<G extends number>",
        },
        "method:PetsClient.get(mine)": {
          "C": "class <C extends string = string>",
        },
        "method:PetsClient.get(other)": {
          "T": "<T extends string, U = T>",
          "U": "<T extends string, U = T>",
        },
        "method:PetsClient.get(petId)": {
          "T": "<T extends string, U = T>",
        },
        "method:PetsClient.list(petId)": {
          "T": "<T extends number>",
        },
      }
    `);
  });

  it("lists every list that declares the name: a method's under its class's, a class's beside the one it inherits from", async () => {
    const written = await snapshotOf(
      nodeSdk(`declare class Base<T extends string | number> {
  get(petId: T): Promise<void>;
}
export declare class Shadowed<T extends string> {
  get<T extends number>(petId: T): Promise<void>;
}
export declare class Inherited<T extends string> extends Base<T> {}
export declare class Instantiated extends Base<'a'> {}
`),
    );
    expect(localNamesOf(written)).toMatchInlineSnapshot(`
      {
        "method:Inherited.get(petId)": {
          "T": "class <T extends string | number>
      class <T extends string>",
        },
        "method:Shadowed.get(petId)": {
          "T": "<T extends number>
      class <T extends string>",
        },
      }
    `);
  });

  it('lists what a constraint and a default name in turn', async () => {
    const written = await snapshotOf(
      nodeSdk(`interface Shape { id: string }
export interface Options { limit?: number }
export declare class PetsClient {
  get<T extends Shape, K extends keyof Options = 'limit'>(pet: T, key: K): Promise<void>;
}
`),
    );
    expect(localNamesOf(written)).toMatchInlineSnapshot(`
      {
        "method:PetsClient.get(key)": {
          "K": "<T extends Shape, K extends keyof Options = 'limit'>",
          "Shape": "interface Shape {
          id: string;
      }",
        },
        "method:PetsClient.get(pet)": {
          "Shape": "interface Shape {
          id: string;
      }",
          "T": "<T extends Shape, K extends keyof Options = 'limit'>",
        },
      }
    `);
  });

  it('writes what docs/core/compatibility-ir.md shows', async () => {
    const written = await snapshotOf(
      nodeSdk(`interface Filter {
  species: string;
}
export declare class PetsClient<C extends string> {
  list<T extends Filter>(filter: T, cursor: C): Promise<void>;
}
`),
    );
    const callable = written.symbols.find((sym) => sym.id === 'method:PetsClient.list')!;
    expect(callable.parameters!.map(({ publicName, type, localNames }) => ({ publicName, type, localNames }))).toEqual([
      {
        publicName: 'filter',
        type: { name: 'T' },
        localNames: { Filter: 'interface Filter {\n    species: string;\n}', T: '<T extends Filter>' },
      },
      { publicName: 'cursor', type: { name: 'C' }, localNames: { C: 'class <C extends string>' } },
    ]);
  });

  it('leaves the type parameters of an interface and of a type alias to `typeParameters`', async () => {
    const written = await snapshotOf(
      nodeSdk(`export interface Page<T extends string, Cursor = string> { items: T[]; next?: Cursor; map<U>(visit: (item: T) => U): U[] }
export type Box<T extends number> = { value: T };
export declare class PetsClient {
  list(page: Page<'a'>, box: Box<1>): Promise<void>;
}
`),
    );
    expect(localNamesOf(written)).toEqual({});
    expect(written.symbols.find((sym) => sym.id === 'iface:Page')?.typeParameters).toEqual(['T', 'Cursor']);
  });
});

describe('#773 nodeExtractor: the declarations the entry point does not export', () => {
  it('lists an interface, a type alias, an enum and a constant by the declaration, and a class, a namespace and a function with none', async () => {
    const written = await snapshotOf(
      nodeSdk(`interface Filter { species: string; next?: Filter }
type Sort = 'asc' | 'desc';
type Patch<T> = { [K in keyof T]?: T[K] };
declare enum Kind { Cat = 'cat', Dog = 'dog' }
declare const defaults: { limit: number };
declare const tag: unique symbol;
declare class Internal { id: string }
declare namespace Models { interface Pet { name: string } const version: string }
declare function make(): { limit: number };
const made = make();
interface Holder { made: typeof made; limits: typeof defaults }
export interface Owner { name: string }
export declare class PetsClient {
  a(filter: Filter, sort: Sort, patch: Patch<Owner>, kind: Kind, one: Kind.Cat): void;
  b(tagged: { [tag]: string }, internal: Internal, enumeration: typeof Kind): void;
  c(pet: Models.Pet, models: typeof Models, holder: Holder): void;
}
`),
    );
    expect(localNamesOf(written)).toMatchInlineSnapshot(`
      {
        "method:PetsClient.a(filter)": {
          "Filter": "interface Filter {
          species: string;
          next?: Filter;
      }",
        },
        "method:PetsClient.a(kind)": {
          "Kind": "declare enum Kind {
          Cat = 'cat',
          Dog = 'dog'
      }",
        },
        "method:PetsClient.a(one)": {
          "Kind": "declare enum Kind {
          Cat = 'cat',
          Dog = 'dog'
      }",
        },
        "method:PetsClient.a(patch)": {
          "Patch": "type Patch<T> = {
          [K in keyof T]?: T[K];
      };",
        },
        "method:PetsClient.a(sort)": {
          "Sort": "type Sort = 'asc' | 'desc';",
        },
        "method:PetsClient.b(enumeration)": {
          "Kind": "declare enum Kind {
          Cat = 'cat',
          Dog = 'dog'
      }",
        },
        "method:PetsClient.b(internal)": {
          "Internal": null,
        },
        "method:PetsClient.b(tagged)": {
          "tag": "declare const tag: unique symbol;",
        },
        "method:PetsClient.c(holder)": {
          "Holder": "interface Holder {
          made: typeof made;
          limits: typeof defaults;
      }",
          "defaults": "declare const defaults: {
          limit: number;
      };",
          "made": "const made = make();",
          "make": null,
        },
        "method:PetsClient.c(models)": {
          "Models": null,
        },
        "method:PetsClient.c(pet)": {
          "Pet": "interface Pet {
          name: string;
      }",
        },
      }
    `);
  });

  it('lists what a declaration names in turn, and one text however often a name is met', async () => {
    const written = await snapshotOf(
      nodeSdk(`interface Species { name: string }
interface Base { species: Species }
interface Filter extends Base { owner?: Owner; kind: Kind }
const Kind = { Cat: 'cat', Dog: 'dog' } as const;
type Kind = (typeof Kind)[keyof typeof Kind];
export interface Owner { name: string }
export declare class PetsClient {
  list(filter: Filter, again: Filter[]): void;
}
`),
    );
    expect(localNamesOf(written)).toMatchInlineSnapshot(`
      {
        "method:PetsClient.list(again)": {
          "Base": "interface Base {
          species: Species;
      }",
          "Filter": "interface Filter extends Base {
          owner?: Owner;
          kind: Kind;
      }",
          "Kind": "const Kind = { Cat: 'cat', Dog: 'dog' } as const;
      type Kind = (typeof Kind)[keyof typeof Kind];",
          "Species": "interface Species {
          name: string;
      }",
        },
        "method:PetsClient.list(filter)": {
          "Base": "interface Base {
          species: Species;
      }",
          "Filter": "interface Filter extends Base {
          owner?: Owner;
          kind: Kind;
      }",
          "Kind": "const Kind = { Cat: 'cat', Dog: 'dog' } as const;
      type Kind = (typeof Kind)[keyof typeof Kind];",
          "Species": "interface Species {
          name: string;
      }",
        },
      }
    `);
  });

  it('lists the name on a field, on an interface and on a type alias for the texts each carries', async () => {
    const written = await snapshotOf(
      nodeSdk(`interface Filter { species: string }
interface Base<T> { value: T }
export interface Options extends Base<Filter> { filter: Filter; maybe?: Filter | undefined; [key: string]: Filter | unknown }
export type Either = Filter | string;
export type Wrapped = { filter: Filter } & Base<Filter>;
`),
    );
    expect(localNamesOf(written)).toMatchInlineSnapshot(`
      {
        "alias:Either": {
          "Filter": "interface Filter {
          species: string;
      }",
        },
        "alias:Wrapped": {
          "Base": "interface Base<T> {
          value: T;
      }",
          "Filter": "interface Filter {
          species: string;
      }",
        },
        "field:Options.filter": {
          "Filter": "interface Filter {
          species: string;
      }",
        },
        "field:Options.maybe": {
          "Filter": "interface Filter {
          species: string;
      }",
        },
        "field:Options.value": {
          "Filter": "interface Filter {
          species: string;
      }",
        },
        "field:Wrapped.filter": {
          "Filter": "interface Filter {
          species: string;
      }",
        },
        "field:Wrapped.value": {
          "Filter": "interface Filter {
          species: string;
      }",
        },
        "iface:Options": {
          "Base": "interface Base<T> {
          value: T;
      }",
          "Filter": "interface Filter {
          species: string;
      }",
        },
      }
    `);
  });

  it('lists a declaration of another module, an import under another name and a namespace import', async () => {
    const written = await snapshotOf(
      nodeSdk(
        `import type { Filter } from './filter';
import type { Filter as Renamed, Sort } from './filter';
import type * as filters from './filter';
import type Named from './named';
interface Query { one: Renamed; two: filters.Filter }
export type { Sort } from './filter';
export type { default as Named } from './named';
export declare class PetsClient {
  list(filter: Filter, renamed: Renamed, sort: Sort, query: Query, named: Named): void;
}
`,
        {
          'src/filter.ts': `export interface Filter { species: string }\nexport type Sort = 'asc' | 'desc';\n`,
          'src/named.ts': `export default interface Named { id: string }\n`,
        },
      ),
    );
    // `Sort` is exported by the entry point: recorded, not listed. `Named` is
    // recorded under `default`, and every text says `Named`.
    expect(localNamesOf(written)).toMatchInlineSnapshot(`
      {
        "method:PetsClient.list(filter)": {
          "Filter": "export interface Filter {
          species: string;
      }",
        },
        "method:PetsClient.list(named)": {
          "Named": "export default interface Named {
          id: string;
      }",
        },
        "method:PetsClient.list(query)": {
          "Query": "interface Query {
          one: Renamed;
          two: filters.Filter;
      }",
          "Renamed": null,
          "filters": null,
        },
        "method:PetsClient.list(renamed)": {
          "Filter": "export interface Filter {
          species: string;
      }",
        },
      }
    `);
  });

  it('lists every declaration a name has, since a text says the name alone', async () => {
    const written = await snapshotOf(
      nodeSdk(
        `import type { Holder } from './other';
export type { Holder } from './other';
interface Filter { species: string }
declare namespace One { interface Shape { a: string } }
declare namespace Two { interface Shape { b: string } }
export interface Shape { c?: string }
export declare class PetsClient {
  list(filter: Filter, shape: One.Shape, holder: Holder): void;
}
`,
        { 'src/other.ts': `interface Filter { other: string }\nexport interface Holder { filter: Filter }\n` },
      ),
    );
    expect(localNamesOf(written)).toMatchInlineSnapshot(`
      {
        "field:Holder.filter": {
          "Filter": "interface Filter {
          other: string;
      }
      interface Filter {
          species: string;
      }",
        },
        "method:PetsClient.list(filter)": {
          "Filter": "interface Filter {
          other: string;
      }
      interface Filter {
          species: string;
      }",
        },
        "method:PetsClient.list(shape)": {
          "Shape": "interface Shape {
          a: string;
      }
      interface Shape {
          b: string;
      }",
        },
      }
    `);
  });

  it('lists nothing for a global, a type of another package, a recorded type, a member and a word in quotes', async () => {
    const written = await snapshotOf(
      nodeSdk(
        `import type { Options as PetkitOptions } from 'petkit';
import type { Recorded } from './recorded';
export type { Recorded } from './recorded';
export type { Recorded as Renamed } from './recorded';
declare const error: { code: number };
declare const Pet: { parse(): unknown };
export interface Pet { name: string }
export declare class PetsClient {
  a(since: Date, all: Map<string, Promise<Buffer | Uint8Array>>, options: PetkitOptions, recorded: Recorded): void;
  b(onError: (error: Error) => void, shape: { error: string; Pet: 'error' | 'Pet' }, pet: Pet): void;
}
`,
        { ...PETKIT, 'src/recorded.ts': `export interface Recorded { id: string }\n` },
      ),
    );
    expect(localNamesOf(written)).toEqual({});
  });

  it("takes an import it cannot follow for another package's, unless it names a path", async () => {
    // The SDK is read where its dependencies are not installed: `dayjs` is
    // still not the SDK's own, and a module of the SDK that is missing is.
    const written = await snapshotOf(
      nodeSdk(`// @ts-nocheck
import type { Dayjs } from 'dayjs';
import type { Gone } from './gone';
import Moment = require('moment');
interface Since { at: Dayjs; or: Moment; }
interface Lost { gone: Gone }
export declare class PetsClient {
  list(since: Since, lost: Lost): void;
}
`),
    );
    expect(localNamesOf(written)).toEqual({
      'method:PetsClient.list(lost)': { Gone: null, Lost: 'interface Lost {\n    gone: Gone;\n}' },
      'method:PetsClient.list(since)': { Since: 'interface Since {\n    at: Dayjs;\n    or: Moment;\n}' },
    });
  });

  it('lists what the SDK adds to a type of another package', async () => {
    const written = await snapshotOf(
      nodeSdk(
        `import type { Options } from 'petkit';
declare module 'petkit' { interface Options { extra?: string } }
export declare class PetsClient {
  list(options: Options): void;
}
`,
        PETKIT,
      ),
    );
    expect(localNamesOf(written)).toEqual({
      'method:PetsClient.list(options)': { Options: 'interface Options {\n    extra?: string;\n}' },
    });
  });

  it('gives no text to a declaration inside a function, a class with no name, or what a JavaScript comment declares', async () => {
    const written = await snapshotOf({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, allowJs: true, checkJs: true },
        include: ['src'],
      }),
      'src/js.js': `/** @typedef {{ species: string }} JsFilter */
/** @callback JsVisit
 *  @param {JsFilter} filter
 *  @returns {void} */
/** @constructor */
export function JsThing() { this.species = 'dog'; }
/** @param {JsFilter} filter @param {JsVisit} visit @param {JsThing} thing */
export function take(filter, visit, thing) {}
export class JsClient {
  /**
   * @template {string} T
   * @param {T} petId
   */
  get(petId) {}
}
`,
      'src/unnamed.ts': `export default class { species = 'dog'; }\n`,
      'src/index.ts': `import { take } from './js.js';
import type Unnamed from './unnamed';
export { JsClient } from './js.js';
const Anonymous = class { species = 'dog'; };
function make() { interface InFunction { species: string } return {} as InFunction; }
export declare class PetsClient {
  a(anonymous: InstanceType<typeof Anonymous>, inFunction: ReturnType<typeof make>, unnamed: Unnamed): void;
  b(filter: Parameters<typeof take>[0], visit: Parameters<typeof take>[1], thing: Parameters<typeof take>[2]): void;
}
`,
    });
    expect(
      written.symbols.find((sym) => sym.id === 'method:PetsClient.a')!.parameters!.map((p) => p.type.name),
    ).toEqual(['Anonymous', 'InFunction', 'default']);
    expect(localNamesOf(written)).toEqual({
      'method:JsClient.get(petId)': { T: null },
      'method:PetsClient.a(anonymous)': { Anonymous: null },
      'method:PetsClient.a(inFunction)': { InFunction: null },
      'method:PetsClient.a(unnamed)': { default: null },
      'method:PetsClient.b(filter)': { JsFilter: null },
      'method:PetsClient.b(visit)': { JsVisit: null },
      'method:PetsClient.b(thing)': { JsThing: null },
    });
  });

  it("follows a constant to the names its value uses, a member written by a variable's name included", async () => {
    const written = await snapshotOf(
      nodeSdk(`declare function make(): { limit: number };
const limit = 10;
const made = make();
const plain = { limit, nested: { made } } as const;
interface Holder { plain: typeof plain }
export declare class PetsClient {
  list(holder: Holder): void;
}
`),
    );
    // `make` is a function: what it returns may be in its body, so it has no
    // text, and neither `made` nor `plain` is then known to be one type.
    expect(localNamesOf(written)).toEqual({
      'method:PetsClient.list(holder)': {
        Holder: 'interface Holder {\n    plain: typeof plain;\n}',
        limit: 'const limit = 10;',
        made: 'const made = make();',
        make: null,
        plain: 'const plain = { limit, nested: { made } } as const;',
      },
    });
  });

  it('lists a module named by its path with no text', async () => {
    const written = await snapshotOf(
      nodeSdk(
        `import * as filters from './filters';\nexport declare class PetsClient {\n  list(all: typeof filters): void;\n}\n`,
        { 'src/filters.ts': `export const limit = 10;\n` },
      ),
    );
    const [parameter] = written.symbols.find((sym) => sym.id === 'method:PetsClient.list')!.parameters!;
    expect(parameter.type.name).toMatch(/^typeof import\(".*filters"\)$/);
    expect(parameter.localNames).toEqual({ import: null });
  });

  it('reads a source file deeper than a call stack is', async () => {
    // One `+` after another is one level deeper each: a walk that calls
    // itself for every level would not come back from six thousand.
    const chain = Array.from({ length: 6_000 }, (_, index) => `'${index % 10}'`).join(' + ');
    const written = await snapshotOf(
      nodeSdk(`const big = ${chain};
interface Holder { value: typeof big }
export declare class PetsClient {
  list(holder: Holder): void;
}
`),
    );
    expect(Object.keys(localNamesOf(written)['method:PetsClient.list(holder)'])).toEqual(['Holder', 'big']);
  }, 60_000);

  it('lists every word of a text that does not read as a type, with no text', async () => {
    const letters = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    const written = await snapshotOf(
      nodeSdk(`interface Filter { species: string }
function make() { return class { species = 'dog'; }; }
export declare class PetsClient {
  list(shape: { ${letters.map((letter) => `${letter}${letter}: Filter`).join('; ')}; species: string }): void;
  get(made: InstanceType<ReturnType<typeof make>>, kind: ${letters.map((letter) => `'${letter}'`).join(' | ')}): void;
}
`),
    );
    const parameter = (callable: string, name: string) =>
      written.symbols.find((sym) => sym.id === callable)!.parameters!.find((entry) => entry.publicName === name)!;
    // The checker cut these two short, and has no name for the third. What
    // each word is, a member's name or a type's, is not told apart.
    const shape = parameter('method:PetsClient.list', 'shape');
    expect(shape.type.name).toMatch(/\.\.\. \d+ more \.\.\./);
    expect(shape.localNames).toMatchObject({ Filter: null, species: null, string: null, more: null, aa: null });
    expect(parameter('method:PetsClient.get', 'kind').type.name).toMatch(/\.\.\. \d+ more \.\.\./);
    expect(parameter('method:PetsClient.get', 'kind').localNames).toMatchObject({ a: null, more: null });
    expect(parameter('method:PetsClient.get', 'made').type.name).toBe('(Anonymous class)');
    expect(parameter('method:PetsClient.get', 'made').localNames).toEqual({ Anonymous: null, class: null });
    for (const { localNames } of [shape, parameter('method:PetsClient.get', 'kind')]) {
      expect(Object.values(localNames!).every((text) => text === null)).toBe(true);
    }
  });

  it('writes the same list on every run, names in order', async () => {
    const files = nodeSdk(`interface Zed { z: string }
interface Alpha { a: Zed }
export declare class PetsClient<T extends string> {
  list(first: Zed | Alpha | T, second: T | Alpha): void;
}
`);
    const [one, two] = [await snapshotOf(files), await snapshotOf(files)];
    expect(JSON.stringify(localNamesOf(one))).toBe(JSON.stringify(localNamesOf(two)));
    expect(Object.keys(localNamesOf(one)['method:PetsClient.list(first)'])).toEqual(['Alpha', 'T', 'Zed']);
  });

  it('leaves the same edit in a language of classes breaking, as it was, whatever the name stands for', async () => {
    // Where a value is accepted by its declared type, a parameter made
    // nullable is not weighed at all (#752), so there is nothing to tell alike.
    const python = (bound: string, petId: string) => ({
      'petstore/__init__.py': `from typing import Generic, Optional, TypeVar\n\nT = TypeVar("T", bound=${bound})\n\n\nclass PetsClient(Generic[T]):\n    def get(self, pet_id: ${petId}) -> None:\n        ...\n`,
    });
    const php = (filter: string) => ({
      'lib/PetsClient.php': `<?php\n\ndeclare(strict_types=1);\n\nnamespace Petstore;\n\nfinal class PetsClient\n{\n    public function get(${filter}): void\n    {\n    }\n}\n`,
    });
    const diffOf = async (
      extractor: typeof phpExtractor,
      oldFiles: Record<string, string>,
      newFiles: Record<string, string>,
    ) =>
      notAdditive(
        diffSnapshots(
          apiSurfaceToSnapshot(await extractor.extract(writeSdk(oldFiles))),
          apiSurfaceToSnapshot(await extractor.extract(writeSdk(newFiles))),
        ),
      );
    const GET = [`${BREAKING} parameter_type_narrowed PetsClient.get`];
    expect(await diffOf(pythonExtractor, python('str', 'T'), python('int', 'Optional[T]'))).toEqual(GET);
    expect(await diffOf(pythonExtractor, python('str', 'T'), python('str', 'Optional[T]'))).toEqual(GET);
    expect(await diffOf(phpExtractor, php('Filter $filter'), php('?Filter $filter'))).toEqual(GET);
  });

  it('is written by no other extractor', async () => {
    const php = await phpExtractor.extract(
      writeSdk({
        'lib/PetsClient.php': `<?php\n\ndeclare(strict_types=1);\n\nnamespace Petstore;\n\nfinal class PetsClient\n{\n    public function get(Filter $filter): void\n    {\n    }\n}\n`,
      }),
    );
    const python = await pythonExtractor.extract(
      writeSdk({
        'petstore/__init__.py': `from typing import Generic, TypeVar\n\nT = TypeVar("T")\n\n\nclass _Filter:\n    species: str\n\n\nclass PetsClient(Generic[T]):\n    def get(self, pet_id: T, filter: _Filter) -> None:\n        ...\n`,
      }),
    );
    for (const surface of [php, python]) {
      expect(JSON.stringify(surface)).not.toContain('localNames');
      expect(JSON.stringify(apiSurfaceToSnapshot(surface))).not.toContain('localNames');
    }
  });
});

// ---------------------------------------------------------------------------
// The bridge
// ---------------------------------------------------------------------------

describe('#773 apiSurfaceToSnapshot: `localNames`', () => {
  const surface = (names: {
    param?: unknown;
    field?: unknown;
    iface?: unknown;
    alias?: unknown;
    aliasField?: unknown;
  }): ApiSurface =>
    ({
      language: 'node',
      extractedFrom: '/sdk',
      extractedAt: '2026-01-01T00:00:00.000Z',
      classes: {
        PetsClient: {
          name: 'PetsClient',
          methods: {
            list: [
              {
                name: 'list',
                params: [{ name: 'filter', type: 'Filter | T', optional: false, localNames: names.param }],
                returnType: 'void',
                async: false,
              },
            ],
          },
          properties: {},
          constructorParams: [{ name: 'seed', type: 'T', optional: false, localNames: names.param }],
        },
      },
      interfaces: {
        Options: {
          name: 'Options',
          fields: {
            filter: {
              name: 'filter',
              type: 'Filter',
              resolvedType: 'Filter | Hidden',
              optional: false,
              localNames: names.field,
            },
          },
          extends: ['Base<Filter>'],
          hasUnlistedMembers: true,
          unlistedMembers: ['[key: string]: Filter'],
          localNames: names.iface,
        },
      },
      typeAliases: {
        Either: {
          name: 'Either',
          value: 'Filter | string',
          fields: { value: { name: 'value', type: 'Filter', optional: true, localNames: names.aliasField } },
          extends: [],
          hasUnlistedMembers: false,
          localNames: names.alias,
        },
      },
      enums: {},
      exports: {},
    }) as unknown as ApiSurface;
  const carried = (names: Parameters<typeof surface>[0]) => localNamesOf(apiSurfaceToSnapshot(surface(names)));

  it('carries what the surface lists, on each parameter, field and type', () => {
    const FILTER = { Filter: 'interface Filter {\n    species: string;\n}' };
    expect(
      carried({
        param: { ...FILTER, T: 'class <T>' },
        field: FILTER,
        iface: { ...FILTER, Base: null },
        alias: FILTER,
        aliasField: FILTER,
      }),
    ).toEqual({
      'ctor:PetsClient(seed)': { ...FILTER, T: 'class <T>' },
      'method:PetsClient.list(filter)': { ...FILTER, T: 'class <T>' },
      'iface:Options': { ...FILTER, Base: null },
      'field:Options.filter': FILTER,
      'alias:Either': FILTER,
      'field:Either.value': FILTER,
    });
  });

  it('writes no key where the surface lists nothing', () => {
    expect(carried({})).toEqual({});
    expect(carried({ param: {}, field: {}, iface: {}, alias: {}, aliasField: {} })).toEqual({});
    expect(JSON.stringify(apiSurfaceToSnapshot(surface({})))).not.toContain('localNames');
  });

  it.each([[1], [true], [['<T>']], [{ text: '<T>' }], [undefined], [null], ['']])(
    'lists a name with no text where the surface holds %j for it',
    (held) => {
      expect(carried({ param: { T: held, Filter: 'interface Filter {}' } })['method:PetsClient.list(filter)']).toEqual({
        T: null,
        Filter: 'interface Filter {}',
      });
    },
  );

  it.each([[null], [true], [false], [0], [1], [''], ['T'], [[]], [['T']]])(
    'lists every name the texts use, with no text, where the surface holds %j under the key',
    (held) => {
      expect(carried({ param: held, field: held, iface: held, alias: held, aliasField: held })).toEqual({
        'ctor:PetsClient(seed)': { T: null },
        'method:PetsClient.list(filter)': { Filter: null, T: null },
        'iface:Options': { Base: null, Filter: null, key: null, string: null },
        'field:Options.filter': { Filter: null, Hidden: null },
        'alias:Either': { Filter: null, string: null },
        'field:Either.value': { Filter: null },
      });
    },
  );

  it('reads the words of a text in whatever script they are written', () => {
    const written = apiSurfaceToSnapshot({
      ...surface({}),
      interfaces: {},
      typeAliases: {},
      classes: {
        PetsClient: {
          name: 'PetsClient',
          methods: {
            list: [
              {
                name: 'list',
                params: [{ name: 'größe', type: 'Größe | 名前<$T>', optional: false, localNames: 'unreadable' }],
                returnType: 'void',
                async: false,
              },
            ],
          },
          properties: {},
          constructorParams: [],
        },
      },
    } as unknown as ApiSurface);
    expect(localNamesOf(written)).toEqual({ 'method:PetsClient.list(größe)': { Größe: null, 名前: null, $T: null } });
  });

  it('keeps a name an object would inherit as its own', () => {
    const names = JSON.parse(
      '{"__proto__": "interface __proto__ {}", "constructor": null, "toString": "type toString = 1;"}',
    );
    const written = carried({ param: names })['method:PetsClient.list(filter)'];
    expect(Object.keys(written).sort()).toEqual(['__proto__', 'constructor', 'toString']);
    expect(Object.getOwnPropertyDescriptor(written, '__proto__')?.value).toBe('interface __proto__ {}');
    expect(JSON.parse(JSON.stringify(written))).toEqual(written);
  });
});

// ---------------------------------------------------------------------------
// The differ, on hand-built snapshots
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

/** An interface as a snapshot records one: each field `name: 'type'`, or
 *  `name: ['type', localNames]` for a field that lists names. */
const objectType = (
  name: string,
  fields: Record<string, string | [string, unknown]>,
  extra: Partial<CompatSymbol> = {},
): CompatSymbol[] => [
  symbol('alias', name, { extends: [], hasUnlistedMembers: false, ...extra }),
  ...Object.entries(fields).map(([fieldName, field]) =>
    symbol('field', `${name}.${fieldName}`, {
      ownerFqName: name,
      typeRef: { name: typeof field === 'string' ? field : field[0] },
      optional: false,
      ...(typeof field === 'string' ? {} : { localNames: field[1] as LocalNames }),
    }),
  ),
];
const alias = (name: string, aliasOf: string, extra: Partial<CompatSymbol> = {}): CompatSymbol =>
  symbol('alias', name, { aliasOf, ...extra });

const snapshot = (...symbols: Array<CompatSymbol | CompatSymbol[]>): CompatSnapshot => ({
  schemaVersion: '1',
  source: { extractedAt: '2026-01-01T00:00:00.000Z', language: 'node' },
  policies: getDefaultPolicy('node'),
  symbols: symbols.flat(),
});
const types = (...symbols: Array<CompatSymbol | CompatSymbol[]>) => declaredTypes(snapshot(...symbols));
const NOTHING = types();

/** By shape, with what the two parameters list; the same declared types on both sides unless told otherwise. */
const accepts = (
  oldText: string,
  newText: string,
  names: { baseline?: unknown; candidate?: unknown },
  candidate = NOTHING,
  baseline = candidate,
): boolean =>
  acceptsEveryValue(oldText, newText, {
    structural: true,
    baselineTypes: baseline,
    candidateTypes: candidate,
    localNames: { baseline: names.baseline, candidate: names.candidate },
  }) !== undefined;
/** The same list on both sides. */
const both = (names: unknown) => ({ baseline: names, candidate: names });

const T_STRING = { T: '<T extends string>' };
const T_NUMBER = { T: '<T extends number>' };
const FILTER = (species: string) => ({ Filter: `interface Filter {\n    species: ${species};\n}` });

describe('#773 acceptsEveryValue: a name the two parameters list', () => {
  it('is one type when both list it with the same text', () => {
    expect(accepts('T', 'T | undefined', both(T_STRING))).toBe(true);
    expect(accepts('T', 'T | null', both(T_STRING))).toBe(true);
    expect(accepts('T', 'T | string', both(T_STRING))).toBe(true);
    expect(accepts('Filter', 'Filter | undefined', both(FILTER('string')))).toBe(true);
    // What the retype does around the name is weighed as before.
    expect(accepts('T', 'T[]', both(T_STRING))).toBe(false);
    expect(accepts('T | null', 'T', both(T_STRING))).toBe(false);
  });

  it('is not when the two texts differ', () => {
    expect(accepts('T', 'T | undefined', { baseline: T_STRING, candidate: T_NUMBER })).toBe(false);
    expect(accepts('Filter', 'Filter | undefined', { baseline: FILTER('string'), candidate: FILTER('number') })).toBe(
      false,
    );
    // The same list, of another declaration: a class's `T` is not a method's.
    expect(accepts('T', 'T | undefined', { baseline: { T: 'class <T extends string>' }, candidate: T_STRING })).toBe(
      false,
    );
  });

  it('is not when one snapshot lists it and the other does not', () => {
    expect(accepts('T', 'T | undefined', { baseline: T_STRING })).toBe(false);
    expect(accepts('T', 'T | undefined', { candidate: T_STRING })).toBe(false);
    expect(accepts('T', 'T | undefined', { baseline: T_STRING, candidate: {} })).toBe(false);
    expect(accepts('T', 'T | undefined', { baseline: { Other: 'interface Other {}' }, candidate: T_STRING })).toBe(
      false,
    );
  });

  it('is not when it is listed with no text', () => {
    expect(accepts('Internal', 'Internal | undefined', both({ Internal: null }))).toBe(false);
    expect(
      accepts('Internal', 'Internal | undefined', {
        baseline: { Internal: null },
        candidate: { Internal: 'class Internal {}' },
      }),
    ).toBe(false);
  });

  it('leaves every other name as it was', () => {
    // The names neither snapshot declares and neither lists: #752's answer.
    for (const names of [{}, both(undefined), both({}), both(T_STRING), both({ Internal: null })]) {
      expect(accepts('Date', 'Date | undefined', names)).toBe(true);
      expect(accepts('string', 'string | number', names)).toBe(true);
      expect(accepts('Record<string, Date>', 'Record<string, Date> | undefined', names)).toBe(true);
      expect(accepts('Elsewhere<string, number>', 'Elsewhere<string, number> | null', names)).toBe(true);
      expect(accepts('string | number', 'string', names)).toBe(false);
    }
    // A context that states none at all, as a caller written before the key.
    const context = { structural: true, baselineTypes: NOTHING, candidateTypes: NOTHING };
    expect(acceptsEveryValue('T', 'T | undefined', context)).toEqual({ rule: 'shape', fields: [] });
  });

  it('is asked wherever the name stands in the text', () => {
    const changed = { baseline: T_STRING, candidate: T_NUMBER };
    for (const [oldText, newText] of [
      ['T[]', 'T[] | undefined'],
      ['readonly T[]', 'readonly T[] | undefined'],
      ['Promise<T>', 'Promise<T> | undefined'],
      ['Record<string, T>', 'Record<string, T> | undefined'],
      ['Partial<T>', 'Partial<T> | undefined'],
      ['{ id: T; }', '{ id: T; } | undefined'],
      ['{ id: T; }', '{ id: T; label?: string; }'],
      ['[T, string]', '[T, string] | undefined'],
      ['(value: T) => void', '((value: T) => void) | undefined'],
      ['T | boolean', 'T | boolean | undefined'],
      ['Box<T>', 'Box<T> | undefined'],
      ['`pet_${T}`', '`pet_${T}` | undefined'],
    ]) {
      expect([oldText, accepts(oldText, newText, both(T_STRING))]).toEqual([oldText, true]);
      expect([oldText, accepts(oldText, newText, changed)]).toEqual([oldText, false]);
    }
  });

  it('is found in the text as a word of its own, in whatever script it is written', () => {
    const changed = { baseline: T_STRING, candidate: T_NUMBER };
    // `T` is no part of these.
    for (const text of ['Tag', 'PetT', '$T', 'T$', 'T_1', 'Tür', '{ T1: string; }']) {
      expect([text, accepts(text, `${text} | undefined`, changed)]).toEqual([text, true]);
    }
    for (const text of ['T', '{ T: T; }', 'T.Inner', 'Outer.T', '"T"', '`${T}`', 'T<string>', '[T]', '...T[]']) {
      expect([text, accepts(text, `${text} | undefined`, changed)]).toEqual([text, false]);
    }
    const named = (text: string) => ({ Größe: text, $Filter: text, 名前: text });
    for (const text of ['Größe', '$Filter', '名前', 'Record<string, Größe>']) {
      expect([text, accepts(text, `${text} | undefined`, both(named('interface X {}')))]).toEqual([text, true]);
      const differ = { baseline: named('interface X {}'), candidate: named('interface X { a: string }') };
      expect([text, accepts(text, `${text} | undefined`, differ)]).toEqual([text, false]);
    }
    // An empty name is no word of any text.
    expect(accepts('T', 'T | undefined', { baseline: { '': 'a' }, candidate: { '': 'b' } })).toBe(true);
  });

  it('is not asked of the declared rule, which no extractor that lists names is asked by', () => {
    const declared = types(objectType('BaseOptions', {}), objectType('RetryOptions', {}, { extends: ['BaseOptions'] }));
    const localNames = { baseline: { RetryOptions: null }, candidate: { BaseOptions: 'interface BaseOptions {}' } };
    const context = { structural: false, baselineTypes: declared, candidateTypes: declared, localNames };
    expect(acceptsEveryValue('RetryOptions', 'BaseOptions', context)).toEqual({
      rule: 'declared-supertype',
      oldType: 'RetryOptions',
      newType: 'BaseOptions',
    });
  });
});

describe('#773 acceptsEveryValue: the text of a listed name is read in turn', () => {
  const constrained = (species: string) => ({ T: '<T extends Filter>', ...FILTER(species) });

  it('follows it to the names it lists beside it', () => {
    expect(accepts('T', 'T | undefined', both(constrained('string')))).toBe(true);
    expect(accepts('T', 'T | undefined', { baseline: constrained('string'), candidate: constrained('number') })).toBe(
      false,
    );
    // A name the text uses that only one side lists.
    expect(
      accepts('T', 'T | undefined', { baseline: constrained('string'), candidate: { T: '<T extends Filter>' } }),
    ).toBe(false);
  });

  it('follows it to the types the snapshots declare', () => {
    const shape = (id: string) => types(objectType('Shape', { id }));
    const names = both({ T: '<T extends Shape>' });
    expect(accepts('T', 'T | undefined', names, shape('string'))).toBe(true);
    expect(accepts('T', 'T | undefined', names, shape('number'), shape('string'))).toBe(false);
    // A type one snapshot declares and the other does not.
    expect(accepts('T', 'T | undefined', names, shape('string'), NOTHING)).toBe(false);
    // A class is never one type, under a constraint as under a parameter.
    const cls = types(symbol('service_accessor', 'Shape'));
    expect(accepts('T', 'T | undefined', names, cls)).toBe(false);
  });

  it('ends on a text that names itself, and on two that name each other', () => {
    const tree = { Tree: 'interface Tree {\n    children?: Tree[];\n}' };
    expect(accepts('Tree', 'Tree | undefined', both(tree))).toBe(true);
    const pair = (leaf: string) => ({
      A: 'interface A {\n    b: B;\n}',
      B: `interface B {\n    a?: A;\n    leaf: ${leaf};\n}`,
    });
    expect(accepts('A', 'A | undefined', both(pair('string')))).toBe(true);
    expect(accepts('A', 'A | undefined', { baseline: pair('string'), candidate: pair('number') })).toBe(false);
    expect(accepts('B', 'B | undefined', { baseline: pair('string'), candidate: pair('number') })).toBe(false);
  });
});

describe('#773 acceptsEveryValue: a name is read under the symbol its text stands in', () => {
  const options = (species: string, field = 'Filter') =>
    types(objectType('Options', { filter: [field, FILTER(species)] }));

  it("reads a field's type under the field's list, not the parameter's", () => {
    expect(accepts('Options', 'Options | undefined', {}, options('string'))).toBe(true);
    expect(accepts('Options', 'Options | undefined', {}, options('number'), options('string'))).toBe(false);
    // The parameter's own list says nothing of what a field names.
    const elsewhere = { baseline: FILTER('boolean'), candidate: FILTER('bigint') };
    expect(accepts('Options', 'Options | undefined', elsewhere, options('string'))).toBe(true);
    // Under an array, a union and a generic the field's text holds.
    for (const field of ['Filter[]', 'Filter | string', 'Partial<Filter>', 'Promise<Filter>']) {
      expect([field, accepts('Options', 'Options | undefined', {}, options('string', field))]).toEqual([field, true]);
      expect([
        field,
        accepts('Options', 'Options | undefined', {}, options('number', field), options('string', field)),
      ]).toEqual([field, false]);
    }
  });

  it('reads a field one snapshot lists the name on and the other does not as two types', () => {
    const unlisted = types(objectType('Options', { filter: 'Filter' }));
    expect(accepts('Options', 'Options | undefined', {}, unlisted)).toBe(true);
    expect(accepts('Options', 'Options | undefined', {}, options('string'), unlisted)).toBe(false);
    expect(accepts('Options', 'Options | undefined', {}, unlisted, options('string'))).toBe(false);
  });

  it("reads a field of two types of different names under each field's own list", () => {
    const declared = (species: string) =>
      types(
        objectType('OldOptions', { filter: ['Filter', FILTER('string')] }),
        objectType('NewOptions', { filter: ['Filter', FILTER(species)], limit: 'number' }).map((sym) =>
          sym.fqName === 'NewOptions.limit' ? { ...sym, optional: true } : sym,
        ),
      );
    expect(accepts('OldOptions', 'NewOptions', {}, declared('string'))).toBe(true);
    expect(accepts('OldOptions', 'NewOptions', {}, declared('number'))).toBe(false);
  });

  it("reads a type alias's text, a supertype and an index signature under the type's list", () => {
    const either = (species: string) => types(alias('Either', 'Filter | string', { localNames: FILTER(species) }));
    expect(accepts('Either', 'Either | undefined', {}, either('string'))).toBe(true);
    expect(accepts('Either', 'Either | undefined', {}, either('number'), either('string'))).toBe(false);
    expect(
      accepts('Record<string, Either>', 'Record<string, Either> | undefined', {}, either('number'), either('string')),
    ).toBe(false);

    const extended = (species: string) =>
      types(objectType('Options', { limit: 'number' }, { extends: ['Base<Filter>'], localNames: FILTER(species) }));
    expect(accepts('Options', 'Options | undefined', {}, extended('string'))).toBe(true);
    expect(accepts('Options', 'Options | undefined', {}, extended('number'), extended('string'))).toBe(false);

    const indexed = (species: string) =>
      types(
        objectType(
          'Options',
          {},
          { hasUnlistedMembers: true, unlistedMembers: ['[key: string]: Filter'], localNames: FILTER(species) },
        ),
      );
    expect(accepts('Options', 'Options | undefined', {}, indexed('string'))).toBe(true);
    expect(accepts('Options', 'Options | undefined', {}, indexed('number'), indexed('string'))).toBe(false);
  });

  it('settles one pair of texts once for each pair of lists it is read under', () => {
    // Two fields with one text: the first reads alike, the second does not,
    // whichever is met first.
    const declared = (first: string, second: string) =>
      types(objectType('Options', { a: ['Filter', FILTER(first)], b: ['Filter', FILTER(second)] }));
    const same = declared('string', 'string');
    expect(accepts('Options', 'Options | undefined', {}, same)).toBe(true);
    expect(accepts('Options', 'Options | undefined', {}, declared('string', 'number'), same)).toBe(false);
    expect(accepts('Options', 'Options | undefined', {}, declared('number', 'string'), same)).toBe(false);
    // And between two types of different names, where the fields are weighed.
    const moved = (second: string) =>
      types(
        objectType('OldOptions', { a: ['Filter', FILTER('string')], b: ['Filter', FILTER('string')] }),
        objectType('NewOptions', { a: ['Filter', FILTER('string')], b: ['Filter', FILTER(second)] }),
      );
    expect(accepts('OldOptions', 'NewOptions', {}, moved('string'))).toBe(true);
    expect(accepts('OldOptions', 'NewOptions', {}, moved('number'))).toBe(false);
  });
});

describe('#773 acceptsEveryValue: a listed name is not the type a snapshot declares under it', () => {
  it('is not read as the type alias of that name', () => {
    // `get<PetId extends string>(id: PetId)` beside `export type PetId = string | number`.
    const declared = types(alias('PetId', 'string | number'));
    const petId = (constraint: string) => ({ PetId: `<PetId extends ${constraint}>` });
    expect(accepts('PetId', 'PetId | undefined', {}, declared)).toBe(true);
    expect(accepts('PetId', 'PetId | undefined', both(petId('string')), declared)).toBe(true);
    expect(
      accepts('PetId', 'PetId | undefined', { baseline: petId('string'), candidate: petId('boolean') }, declared),
    ).toBe(false);
    // Nor accepted by what the alias stands for.
    expect(accepts('PetId', 'string | number', both(petId('string')), declared)).toBe(false);
    expect(accepts('PetId', 'string | number', {}, declared)).toBe(true);
  });

  it('is not read by the fields of the interface of that name', () => {
    const declared = types(objectType('Options', { limit: 'number' }));
    const options = (constraint: string) => ({ Options: `<Options extends ${constraint}>` });
    expect(accepts('Options', 'Options | undefined', both(options('string')), declared)).toBe(true);
    expect(
      accepts(
        'Options',
        'Options | undefined',
        { baseline: options('string'), candidate: options('number') },
        declared,
      ),
    ).toBe(false);
    // The interface the snapshots declare has to be the same one as well:
    // the text does not say which of the two it names.
    const narrowed = types(objectType('Options', { limit: 'string' }));
    expect(accepts('Options', 'Options | undefined', both(options('string')), narrowed, declared)).toBe(false);
  });

  it('is not weighed by the fields of the type of that name, where the parameter is retyped to another type', () => {
    // `get<Options extends string>(value: Options)` beside an exported
    // `interface Options { limit: number }`, retyped with the type parameter
    // as it was: what takes that interface does not take a string.
    const declared = types(
      objectType('Options', { limit: 'number' }),
      objectType('Wide', { limit: 'number', saved: 'string' }).map((sym) =>
        sym.fqName === 'Wide.saved' ? { ...sym, optional: true } : sym,
      ),
    );
    const listed = both({ Options: '<Options extends string>' });
    for (const [oldText, newText] of [
      ['Options', '{ limit: number; saved?: Options | undefined; }'],
      ['Options', '{ limit: number; }'],
      ['Options', 'Wide'],
      ['Options', 'Wide | undefined'],
      ['Options[]', 'Wide[]'],
      ['Promise<Options>', 'Promise<Wide>'],
      ['{ value: Options; }', '{ value: Wide; }'],
      // And the other way: what the type parameter takes is not an `Options`.
      ['Wide', 'Options'],
      ['{ limit: number; }', 'Options'],
    ]) {
      expect([oldText, newText, accepts(oldText, newText, listed, declared)]).toEqual([oldText, newText, false]);
      // Listed by one side alone, the same.
      expect(accepts(oldText, newText, { baseline: listed.baseline }, declared)).toBe(false);
      expect(accepts(oldText, newText, { candidate: listed.candidate }, declared)).toBe(false);
    }
    // With no list it is the interface, weighed as before.
    expect(accepts('Options', 'Wide', {}, declared)).toBe(true);
    expect(accepts('Options[]', 'Wide[]', {}, declared)).toBe(true);
    expect(accepts('Options', '{ limit: number; saved?: string; }', {}, declared)).toBe(true);
  });

  it('is not weighed by the members of the enum of that name', () => {
    const kind = (...members: string[]) =>
      types(
        symbol('enum', 'Kind', { sourceKind: 'generated_enum' }),
        members.map((member) =>
          symbol('enum_member', `Kind.${member}`, { ownerFqName: 'Kind', value: member.toLowerCase() }),
        ),
      );
    // An enum that gained a member takes every value it took.
    expect(accepts('Kind', 'Kind | undefined', {}, kind('A', 'B', 'C'), kind('A', 'B'))).toBe(true);
    // A type parameter of that name is not the enum, and its list names an
    // enum that is no longer the one it was.
    const listed = both({ Kind: '<Kind extends string>' });
    expect(accepts('Kind', 'Kind | undefined', listed, kind('A', 'B', 'C'), kind('A', 'B'))).toBe(false);
    expect(accepts('Kind', 'Kind | undefined', listed, kind('A', 'B'))).toBe(true);
  });

  it('is not the enum of that name where a field callers supply moves to another enum (#771)', () => {
    const enumOf = (name: string, ...members: string[]) => [
      symbol('enum', name, { sourceKind: 'generated_enum' }),
      ...members.map((member) => symbol('enum_member', `${name}.${member}`, { ownerFqName: name, value: member })),
    ];
    const declared = types(enumOf('Kind', 'a', 'b'), enumOf('KindB', 'a', 'b', 'c'));
    const context = { structural: true, baselineTypes: declared, candidateTypes: declared };
    // Two enums, the new one with every value of the old one: #771's answer.
    expect(takesSuppliedValues('Kind', 'KindB', context)).toBe(true);
    expect(takesSuppliedValues('Kind | undefined', 'KindB | undefined', context)).toBe(true);
    // A field that lists `Kind` names what its module keeps to itself.
    const listed = { Kind: 'type Kind = "x" | "y";' };
    for (const localNames of [
      { baseline: listed, candidate: undefined },
      { baseline: listed, candidate: listed },
      { baseline: undefined, candidate: { KindB: null } },
    ]) {
      expect(takesSuppliedValues('Kind', 'KindB', { ...context, localNames })).toBe(false);
      expect(takesSuppliedValues('Kind | undefined', 'KindB | undefined', { ...context, localNames })).toBe(false);
    }
  });

  it('is not read through as the generic the language has under that name', () => {
    const declared = types(objectType('Narrow', { a: 'string' }), objectType('Wide', { a: 'string | number' }));
    expect(accepts('Promise<Narrow>', 'Promise<Wide>', {}, declared)).toBe(true);
    expect(accepts('Set<Narrow>', 'Set<Wide>', {}, declared)).toBe(true);
    // The SDK's own `interface Promise<T> { set: (value: T) => void }`.
    const own = { Promise: 'interface Promise<T> {\n    set: (value: T) => void;\n}' };
    expect(accepts('Promise<Narrow>', 'Promise<Wide>', both(own), declared)).toBe(false);
    expect(accepts('Promise<Narrow>', 'Promise<Wide>', { candidate: own }, declared)).toBe(false);
    expect(accepts('Promise<Narrow>', 'Promise<Narrow> | undefined', both(own), declared)).toBe(true);
    // An array is the language's whatever the SDK declares.
    expect(accepts('Narrow[]', 'Wide[]', both({ Array: 'interface Array<T> {}' }), declared)).toBe(true);
  });
});

describe('#773 acceptsEveryValue: whatever the key holds', () => {
  const kinds: unknown[] = [null, true, false, 0, 1, '', 'T', [], ['T'], [{ T: '<T>' }]];

  it.each(kinds.map((kind) => [kind]))('takes no name for one type where a symbol holds %j under the key', (held) => {
    for (const names of [
      both(held),
      { baseline: held },
      { candidate: held },
      { baseline: held, candidate: T_STRING },
    ]) {
      expect(accepts('T', 'T | undefined', names)).toBe(false);
      // The key says the text uses such names and not which.
      expect(accepts('string', 'string | number', names)).toBe(false);
      expect(accepts('Date', 'Date | undefined', names)).toBe(false);
    }
  });

  it.each([[null], [true], [1], [['<T>']], [{ text: '<T>' }], [undefined], ['']])(
    'takes a name listed with %j for no type, and leaves the others',
    (held) => {
      for (const names of [
        both({ T: held }),
        { baseline: { T: held }, candidate: T_STRING },
        { baseline: T_STRING, candidate: { T: held } },
      ]) {
        expect(accepts('T', 'T | undefined', names)).toBe(false);
        expect(accepts('string', 'string | number', names)).toBe(true);
      }
    },
  );

  it('reads a list for the names it holds itself', () => {
    // Words an object has without listing them.
    for (const word of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
      expect([word, accepts(word, `${word} | undefined`, both({}))]).toEqual([word, true]);
      expect([word, accepts(`{ ${word}: string; }`, `{ ${word}: string; } | undefined`, both(T_STRING))]).toEqual([
        word,
        true,
      ]);
    }
    const listed = (text: string) => JSON.parse(`{"__proto__": ${JSON.stringify(text)}}`);
    expect(accepts('__proto__', '__proto__ | undefined', both(listed('interface __proto__ {}')))).toBe(true);
    expect(accepts('__proto__', '__proto__ | undefined', { baseline: listed('a'), candidate: listed('b') })).toBe(
      false,
    );
  });

  it.each(kinds.map((kind) => [kind]))('reads %j on a field and on a type the same way', (held) => {
    const onField = types(objectType('Options', { filter: ['Filter', held] }));
    const plain = types(objectType('Options', { filter: 'Filter' }));
    expect(accepts('Options', 'Options | undefined', {}, onField)).toBe(false);
    expect(accepts('Options', 'Options | undefined', {}, onField, plain)).toBe(false);
    const onType = types(alias('Either', 'Filter | string', { localNames: held as LocalNames }));
    expect(accepts('Either', 'Either | undefined', {}, onType)).toBe(false);
  });
});

describe('#773 diffSnapshots: each retyped parameter is read with its own list', () => {
  const parameter = (type: string, localNames?: unknown, publicName = 'petId'): CompatParameter => ({
    publicName,
    position: 0,
    required: true,
    nullable: false,
    hasDefault: false,
    passing: 'positional',
    type: { name: type },
    sensitivity: { order: true, publicName: false, requiredness: true, type: true },
    ...(localNames !== undefined ? { localNames: localNames as LocalNames } : {}),
  });
  const callable = (id: string, parameters: CompatParameter[]): CompatSymbol =>
    symbol('callable', 'PetsClient.get', {
      id,
      ownerFqName: 'PetsClient',
      sourceKind: 'generated_service_wrapper',
      parameters,
      returns: { name: 'void' },
    });
  const client = (...callables: CompatSymbol[]) => snapshot(symbol('service_accessor', 'PetsClient'), ...callables);
  const severities = (baseline: CompatSnapshot, candidate: CompatSnapshot): string[] =>
    diffSnapshots(baseline, candidate).changes.map((change) => change.severity);

  it('tells two overloads apart, though a change names them by one `fqName`', () => {
    const baseline = client(
      callable('method:PetsClient.get#0', [parameter('T', T_STRING)]),
      callable('method:PetsClient.get#1', [parameter('T', T_STRING)]),
    );
    const candidate = (second: unknown) =>
      client(
        callable('method:PetsClient.get#0', [parameter('T | undefined', T_STRING)]),
        callable('method:PetsClient.get#1', [parameter('T | undefined', second)]),
      );
    expect(severities(baseline, candidate(T_STRING))).toEqual([SOFT_RISK, SOFT_RISK]);
    expect(severities(baseline, candidate(T_NUMBER))).toEqual([SOFT_RISK, BREAKING]);
  });

  it('tells two parameters of one callable apart', () => {
    const baseline = client(
      callable('method:PetsClient.get', [parameter('T', T_STRING, 'first'), parameter('T', T_STRING, 'second')]),
    );
    const candidate = client(
      callable('method:PetsClient.get', [
        parameter('T | undefined', T_NUMBER, 'first'),
        parameter('T | undefined', T_STRING, 'second'),
      ]),
    );
    expect(
      diffSnapshots(baseline, candidate).changes.map((change) => `${change.severity} ${change.old.parameter}`),
    ).toEqual([`${BREAKING} first`, `${SOFT_RISK} second`]);
  });

  it('reads a snapshot without the key as before, and one side without it as no answer', () => {
    const before = client(callable('method:PetsClient.get', [parameter('T')]));
    const after = (names?: unknown) => client(callable('method:PetsClient.get', [parameter('T | undefined', names)]));
    expect(severities(before, after())).toEqual([SOFT_RISK]);
    expect(severities(before, after(T_STRING))).toEqual([BREAKING]);
    expect(severities(client(callable('method:PetsClient.get', [parameter('T', T_STRING)])), after())).toEqual([
      BREAKING,
    ]);
  });

  it.each([[null], [true], [0], ['T'], [['T']], [{ T: 1 }], [{ T: null }]])(
    'does not throw on %j under the key, and credits nothing by it',
    (held) => {
      const baseline = client(callable('method:PetsClient.get', [parameter('T', held)]));
      const candidate = client(callable('method:PetsClient.get', [parameter('T | undefined', held)]));
      expect(severities(baseline, candidate)).toEqual([BREAKING]);
      expect(severities(beforeTheKey(baseline), candidate)).toEqual([BREAKING]);
      expect(severities(baseline, beforeTheKey(candidate))).toEqual([BREAKING]);
    },
  );

  it('leaves the other languages as they are: the key is read where parameter types are structural', () => {
    // A PHP snapshot never carries the key. One that did would not be read by it.
    const php = (callables: CompatSymbol[]): CompatSnapshot => ({
      ...client(...callables),
      source: { extractedAt: '2026-01-01T00:00:00.000Z', language: 'php' },
      policies: getDefaultPolicy('php'),
    });
    const baseline = php([callable('method:PetsClient.get', [parameter('T', T_STRING)])]);
    const candidate = php([callable('method:PetsClient.get', [parameter('?T', T_STRING)])]);
    expect(severities(baseline, candidate)).toEqual([BREAKING]);
    expect(severities(beforeTheKey(baseline), beforeTheKey(candidate))).toEqual([BREAKING]);
  });
});

// ---------------------------------------------------------------------------
// A field callers supply (#771)
// ---------------------------------------------------------------------------

describe('#773 a field callers supply, retyped from a name the SDK has twice (#771)', () => {
  // #771 asks a retyped field of a type callers build what a retyped
  // parameter is asked, before it credits the retype as a fork or a rename,
  // and it knows the two types by the names the snapshots declare. The
  // field's two texts are read with the names the field lists: here `Owner`
  // is the interface the module keeps to itself, not the exported one whose
  // fields `OwnerWithCode` has.
  const sdk = (owner: string, forked = '', ownOwner = 'interface Owner { name: string; secret: string }\n') => ({
    ...nodeSdk(`import type { Opts } from './opts';
export type { Opts } from './opts';
export interface Owner { name: string }
${forked}export declare class Pets {
  create(options: Opts): void;
}
`),
    'src/opts.ts': `${forked ? "import type { OwnerWithCode } from './index';\n" : ''}${ownOwner}export interface Opts { owner: ${owner} }\n`,
  });
  const FORKED = 'export interface OwnerWithCode { code?: string; name: string }\n';
  const CALLER = `import type { Pets } from './src/index';\ndeclare const pets: Pets;\npets.create({ owner: { name: 'Rex', secret: 'x' } });\n`;
  const owner = (diff: CompatDiffResult): string[] =>
    diff.changes
      .filter((change) => change.symbol === 'Opts.owner')
      .map(
        (change) =>
          `${change.severity} ${change.category}${change.remediation?.includes('looks like') ? ', fork hint' : ''}`,
      );

  it('does not credit the fork of the exported type of that name', async () => {
    const files = sdk('OwnerWithCode', FORKED);
    const { diff, baseline } = await compatDiff(sdk('Owner'), files);
    expect(localNamesOf(baseline)['field:Opts.owner']).toEqual({
      Owner: 'interface Owner {\n    name: string;\n    secret: string;\n}',
    });
    expect(owner(diff)).toEqual([`${BREAKING} field_type_changed`]);
    // The value callers build for the field names a member the new type lacks.
    expect(compile(writeSdk({ ...sdk('Owner'), 'caller.ts': CALLER }), ['caller.ts']).get('caller.ts')).toBeUndefined();
    expect(compile(writeSdk({ ...files, 'caller.ts': CALLER }), ['caller.ts']).get('caller.ts')).toEqual(['TS2353']);
  });

  it('credits it as before where the field names the exported type', async () => {
    const exported = "import type { Owner } from './index';\n";
    const { diff, baseline } = await compatDiff(sdk('Owner', '', exported), sdk('OwnerWithCode', FORKED, exported));
    expect(localNamesOf(baseline)).toEqual({});
    expect(owner(diff)).toEqual([`${SOFT_RISK} field_type_changed, fork hint`]);
  });

  it('reads two snapshots written before the key by the declared name alone, as it did', async () => {
    const [old, forked] = await Promise.all([sdk('Owner'), sdk('OwnerWithCode', FORKED)].map(snapshotOf));
    expect(owner(diffSnapshots(beforeTheKey(old), beforeTheKey(forked)))).toEqual([
      `${SOFT_RISK} field_type_changed, fork hint`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Against `tsc --strict`
// ---------------------------------------------------------------------------

/** A callable of a row, and callers written for the old SDK that use it. */
interface Check {
  /** The callable whose `parameter_type_narrowed` is read, `%` included. */
  symbol: string;
  /** Each compiles against the old SDK. */
  callers: string[];
}

/**
 * An old SDK, a new SDK and callers written for the old one. Every name a row
 * declares ends in `%`, which becomes the row's own suffix, so that all rows
 * but the `isolated` ones are one SDK pair: two programs for the extractor
 * and two for `tsc`, not four per row.
 */
interface Row {
  group: string;
  name: string;
  /** What the row adds to `src/index.ts` on each side. */
  old: string;
  new: string;
  /** Import lines `src/index.ts` needs, the same on both sides. */
  imports?: string;
  /** Other files of the SDK, by path under its root. */
  files?: Record<string, string>;
  oldFiles?: Record<string, string>;
  newFiles?: Record<string, string>;
  checks: Check[];
  /** Its own SDK pair: it declares a name the other rows would meet. */
  isolated?: boolean;
}

function matrixRows(): Row[] {
  const rows: Row[] = [];
  const row = (group: string, name: string, rest: Omit<Row, 'group' | 'name'>): void => {
    rows.push({ group, name, ...rest });
  };

  const client = (members: string, typeParameters = '', heritage = ''): string =>
    `export declare class PetsClient%${typeParameters}${heritage} {\n  ${members}\n}\n`;
  const use = (body: string, types = 'PetsClient%'): string =>
    `import type { ${types} } from '../src/index';\ndeclare const client: PetsClient%;\n${body}\n`;
  const get = (callers: string[]): Check[] => [{ symbol: 'PetsClient%.get', callers }];

  // ---------------------------------------------------------------------------
  // Type parameters: a method's
  // ---------------------------------------------------------------------------

  {
    const g = 'method type parameter';
    const retypes: [string, string, string][] = [
      ['| undefined', 'petId: T', 'petId: T | undefined'],
      ['| null', 'petId: T', 'petId: T | null'],
      ['?:', 'petId: T', 'petId?: T'],
      ['wider union', 'petId: T', 'petId: T | boolean'],
      ['T[]', 'petId: T', 'petId: T[]'],
      ['in an array', 'petIds: T[]', 'petIds: T[] | undefined'],
      ['in an object written in place', 'query: { id: T }', 'query: { id: T } | undefined'],
      ['no change of text', 'petId: T', 'petId: T'],
    ];
    for (const [around, before, after] of retypes) {
      const argument = before.startsWith('petIds') ? "['1']" : before.startsWith('query') ? "{ id: '1' }" : "'1'";
      row(g, `constraint changed, ${around}`, {
        old: client(`get<T extends string>(${before}): Promise<void>;`),
        new: client(`get<T extends number>(${after}): Promise<void>;`),
        checks: get([use(`void client.get(${argument});`)]),
      });
      row(g, `constraint unchanged, ${around}`, {
        old: client(`get<T extends string>(${before}): Promise<void>;`),
        new: client(`get<T extends string>(${after}): Promise<void>;`),
        checks: get([use(`void client.get(${argument});`), use(`void client.get<'1'>(${argument});`)]),
      });
    }
    row(g, 'constraint narrowed to a subtype (string → "a" | "b")', {
      old: client(`get<T extends string>(petId: T): Promise<void>;`),
      new: client(`get<T extends 'a' | 'b'>(petId: T | undefined): Promise<void>;`),
      checks: get([use(`void client.get('1');`)]),
    });
    row(g, 'constraint widened (string → string | number)', {
      old: client(`get<T extends string>(petId: T): Promise<void>;`),
      new: client(`get<T extends string | number>(petId: T | undefined): Promise<void>;`),
      checks: get([use(`void client.get('1');`), use(`void client.get<'1'>('1');`)]),
    });
    row(g, 'constraint added', {
      old: client(`get<T>(petId: T): Promise<void>;`),
      new: client(`get<T extends number>(petId: T | undefined): Promise<void>;`),
      checks: get([use(`void client.get('1');`)]),
    });
    row(g, 'constraint removed', {
      old: client(`get<T extends string>(petId: T): Promise<void>;`),
      new: client(`get<T>(petId: T | undefined): Promise<void>;`),
      checks: get([use(`void client.get('1');`)]),
    });
    row(g, 'default changed', {
      old: client(`get<T extends string | number = string>(petId: T): Promise<T>;`),
      new: client(`get<T extends string | number = number>(petId: T | undefined): Promise<T>;`),
      checks: get([use(`void client.get('1');`)]),
    });
    row(g, 'default changed, where the default is what a caller gets', {
      old: client(`get<T extends string | number = string>(petId?: T | null): Promise<T>;`),
      new: client(`get<T extends string | number = number>(petId?: T | null | boolean): Promise<T>;`),
      checks: get([use(`void client.get().then((value) => value.toUpperCase());`)]),
    });
    row(g, 'constraint and default changed', {
      old: client(`get<T extends string = 'a'>(petId: T): Promise<void>;`),
      new: client(`get<T extends number = 1>(petId: T | undefined): Promise<void>;`),
      checks: get([use(`void client.get('1');`)]),
    });
    row(g, 'renamed (T → U), same constraint', {
      old: client(`get<T extends string>(petId: T): Promise<void>;`),
      new: client(`get<U extends string>(petId: U | undefined): Promise<void>;`),
      checks: get([use(`void client.get('1');`), use(`void client.get<'1'>('1');`)]),
    });
    row(g, 'reordered', {
      old: client(`get<A extends string, B extends number>(a: A, b: B): Promise<void>;`),
      new: client(`get<B extends number, A extends string>(a: A | undefined, b: B): Promise<void>;`),
      checks: get([use(`void client.get('x', 1);`), use(`void client.get<'x', 1>('x', 1);`)]),
    });
    row(g, 'another one added, without a default', {
      old: client(`get<T extends string>(petId: T): Promise<void>;`),
      new: client(`get<T extends string, U>(petId: T | undefined, other?: U): Promise<void>;`),
      checks: get([use(`void client.get('1');`), use(`void client.get<'1'>('1');`)]),
    });
    row(g, 'another one added, with a default', {
      old: client(`get<T extends string>(petId: T): Promise<void>;`),
      new: client(`get<T extends string, U = unknown>(petId: T | undefined, other?: U): Promise<void>;`),
      checks: get([use(`void client.get('1');`), use(`void client.get<'1'>('1');`)]),
    });
    row(g, 'another one removed', {
      old: client(`get<T extends string, U = unknown>(petId: T, other?: U): Promise<void>;`),
      new: client(`get<T extends string>(petId: T | undefined, other?: unknown): Promise<void>;`),
      checks: get([use(`void client.get('1');`), use(`void client.get<'1', number>('1', 2);`)]),
    });
    row(g, 'the parameter was a type and is a type parameter now', {
      old: `export interface T% { id: string }\n${client(`get(petId: T%): Promise<void>;`)}`,
      new: `export interface T% { id: string }\n${client(`get<T% extends number>(petId: T% | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ id: '1' });`)]),
    });
    row(g, 'the parameter was a type parameter and is a type now', {
      old: `export interface T% { id: string }\n${client(`get<T% extends number>(petId: T%): Promise<void>;`)}`,
      new: `export interface T% { id: string }\n${client(`get(petId: T% | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get(1);`)]),
    });
    row(g, 'the constraint names a type that changed', {
      old: `export interface Shape% { id: string }\n${client(`get<T extends Shape%>(pet: T): Promise<void>;`)}`,
      new: `export interface Shape% { id: number }\n${client(`get<T extends Shape%>(pet: T | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ id: '1' });`)]),
    });
    row(g, 'the constraint names a type that did not change', {
      old: `export interface Shape% { id: string }\n${client(`get<T extends Shape%>(pet: T): Promise<void>;`)}`,
      new: `export interface Shape% { id: string }\n${client(`get<T extends Shape%>(pet: T | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ id: '1' });`)]),
    });
    row(g, 'the constraint names an unexported type that changed', {
      old: `interface Shape% { id: string }\n${client(`get<T extends Shape%>(pet: T): Promise<void>;`)}`,
      new: `interface Shape% { id: number }\n${client(`get<T extends Shape%>(pet: T | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ id: '1' });`)]),
    });
    row(g, 'the constraint names an unexported type that did not change', {
      old: `interface Shape% { id: string }\n${client(`get<T extends Shape%>(pet: T): Promise<void>;`)}`,
      new: `interface Shape% { id: string }\n${client(`get<T extends Shape%>(pet: T | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ id: '1' });`)]),
    });
    row(g, 'the constraint is the keys of a type that lost one', {
      old: `export interface Options% { limit?: number; after?: string }\n${client(`get<K extends keyof Options%>(key: K): Promise<void>;`)}`,
      new: `export interface Options% { limit?: number }\n${client(`get<K extends keyof Options%>(key: K | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get('after');`)]),
    });
    row(g, "under a generic of the SDK's (Box<T>), constraint changed", {
      old: `export interface Box%<V> { value: V }\n${client(`get<T extends string>(box: Box%<T>): Promise<void>;`)}`,
      new: `export interface Box%<V> { value: V }\n${client(`get<T extends number>(box: Box%<T> | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ value: 'a' });`)]),
    });
    row(g, "under a generic of the SDK's (Box<T>), constraint unchanged", {
      old: `export interface Box%<V> { value: V }\n${client(`get<T extends string>(box: Box%<T>): Promise<void>;`)}`,
      new: `export interface Box%<V> { value: V }\n${client(`get<T extends string>(box: Box%<T> | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ value: 'a' });`)]),
    });
    row(g, 'the same name on two callables, one constraint changed', {
      old: client(
        `get<T extends string>(petId: T): Promise<void>;\n  list<T extends string>(petId: T): Promise<void>;`,
      ),
      new: client(
        `get<T extends number>(petId: T | undefined): Promise<void>;\n  list<T extends string>(petId: T | undefined): Promise<void>;`,
      ),
      checks: [
        { symbol: 'PetsClient%.get', callers: [use(`void client.get('1');`)] },
        { symbol: 'PetsClient%.list', callers: [use(`void client.list('1');`)] },
      ],
    });
    row(g, 'two overloads, the second constraint changed', {
      old: client(
        `get<T extends string>(petId: T): Promise<void>;\n  get<T extends boolean>(petId: T, flag: true): Promise<void>;`,
      ),
      new: client(
        `get<T extends string>(petId: T | undefined): Promise<void>;\n  get<T extends 1>(petId: T | undefined, flag: true): Promise<void>;`,
      ),
      checks: get([use(`void client.get(true, true);`)]),
    });
  }

  // ---------------------------------------------------------------------------
  // Type parameters that take the name of something else
  // ---------------------------------------------------------------------------

  {
    const g = 'type parameter under another name';
    const shadows: [string, string, string][] = [
      ['an exported interface', 'Options%', `export interface Options% { a?: string }\n`],
      ['an exported type alias of a union', 'PetId%', `export type PetId% = string | number;\n`],
      ['an exported enum', 'Kind%', `export declare enum Kind% { A = 'a', B = 'b' }\n`],
      ['a global (Date)', 'Date', ''],
      ['a global generic (Record)', 'Record', ''],
      ['a global the differ reads through (Promise)', 'Promise', ''],
    ];
    for (const [what, name, declaration] of shadows) {
      row(g, `${what}, constraint changed`, {
        old: `${declaration}${client(`get<${name} extends string>(value: ${name}): void;`)}`,
        new: `${declaration}${client(`get<${name} extends number>(value: ${name} | undefined): void;`)}`,
        checks: get([use(`void client.get('1');`)]),
      });
      row(g, `${what}, constraint unchanged`, {
        old: `${declaration}${client(`get<${name} extends string>(value: ${name}): void;`)}`,
        new: `${declaration}${client(`get<${name} extends string>(value: ${name} | undefined): void;`)}`,
        checks: get([use(`void client.get('1');`)]),
      });
    }
    // The type parameter did not change; the parameter is retyped to what the
    // exported type of that name would be taken by.
    const sameName = `export interface Options% { a?: string }\nexport interface Wide% { a?: string; b?: number }\n`;
    for (const [what, before, after, argument] of [
      [
        'an object written in place that has its fields',
        'value: Options%',
        'value: { a?: string; saved?: Options% }',
        `'1'`,
      ],
      ['another interface that has its fields', 'value: Options%', 'value: Wide%', `'1'`],
      ['an array of objects that have its fields', 'values: Options%[]', 'values: { a?: string }[]', `['1']`],
      [
        'a promise of an interface that has its fields',
        'value: Promise<Options%>',
        'value: Promise<Wide%>',
        `Promise.resolve('1')`,
      ],
    ]) {
      row(g, `an exported interface, the parameter retyped to ${what}`, {
        old: `${sameName}${client(`get<Options% extends string>(${before}): void;`)}`,
        new: `${sameName}${client(`get<Options% extends string>(${after}): void;`)}`,
        checks: get([use(`void client.get(${argument});`)]),
      });
    }
    row(g, 'an exported interface that has those fields, with no type parameter of that name (control)', {
      old: `${sameName}${client(`get(value: Options%): void;`)}`,
      new: `${sameName}${client(`get(value: Wide%): void;`)}`,
      checks: get([use(`void client.get({ a: '1' });`)]),
    });
    row(g, "the class's and the method's under one name, the class's constraint changed", {
      old: client(`get<T extends string>(petId: T): Promise<void>;`, '<T extends string>'),
      new: client(`get<T extends string>(petId: T | undefined): Promise<void>;`, '<T extends number>'),
      checks: get([
        `import type { PetsClient% } from '../src/index';\ndeclare const client: PetsClient%<'1'>;\nvoid client.get('1');\n`,
      ]),
    });
    row(g, 'a member of a namespace under the name of an exported type, the member changed', {
      old: `declare namespace Internal% { interface Options% { species: string } }\nexport interface Options% { limit?: number }\n${client(`get(options: Internal%.Options%): Promise<void>;`)}`,
      new: `declare namespace Internal% { interface Options% { species: number } }\nexport interface Options% { limit?: number }\n${client(`get(options: Internal%.Options% | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ species: 'dog' });`)]),
    });
    row(g, 'a member of a namespace under the name of an exported type, neither changed', {
      old: `declare namespace Internal% { interface Options% { species: string } }\nexport interface Options% { limit?: number }\n${client(`get(options: Internal%.Options%): Promise<void>;`)}`,
      new: `declare namespace Internal% { interface Options% { species: string } }\nexport interface Options% { limit?: number }\n${client(`get(options: Internal%.Options% | undefined): Promise<void>;`)}`,
      checks: get([use(`void client.get({ species: 'dog' });`)]),
    });
    row(g, "a type parameter of a function type inside the text, under the method's name", {
      old: client(`get<T extends string>(visit: <T extends string>(value: T) => void): Promise<void>;`),
      new: client(`get<T extends number>(visit: (<T extends string>(value: T) => void) | undefined): Promise<void>;`),
      checks: get([use(`void client.get((value) => { void value; });`)]),
    });
  }

  // ---------------------------------------------------------------------------
  // Type parameters: a class's, a constructor's, a function-typed property's
  // ---------------------------------------------------------------------------

  {
    const g = 'class type parameter';
    const typed = (body: string): string =>
      `import type { PetsClient% } from '../src/index';\ndeclare const client: PetsClient%<'1'>;\n${body}\n`;
    for (const [around, after] of [
      ['| null', 'petId: T | null'],
      ['| undefined', 'petId: T | undefined'],
      ['?:', 'petId?: T'],
      ['no change of text', 'petId: T'],
    ]) {
      row(g, `constraint changed, ${around}`, {
        old: client(`get(petId: T): Promise<void>;`, '<T extends string>'),
        new: client(`get(${after}): Promise<void>;`, '<T extends number>'),
        checks: get([typed(`void client.get('1');`)]),
      });
      row(g, `constraint unchanged, ${around}`, {
        old: client(`get(petId: T): Promise<void>;`, '<T extends string>'),
        new: client(`get(${after}): Promise<void>;`, '<T extends string>'),
        checks: get([typed(`void client.get('1');`)]),
      });
    }
    row(g, 'default changed', {
      old: client(`get(petId: T): Promise<void>;`, '<T extends string | number = string>'),
      new: client(`get(petId: T | undefined): Promise<void>;`, '<T extends string | number = number>'),
      checks: get([use(`void client.get('1');`)]),
    });
    row(g, 'another one added to the class, without a default', {
      old: client(`get(petId: T): Promise<void>;`, '<T extends string>'),
      new: client(`get(petId: T | undefined): Promise<void>;`, '<T extends string, U>'),
      checks: get([typed(`void client.get('1');`)]),
    });
    row(g, 'reordered on the class', {
      old: client(`get(a: A, b: B): Promise<void>;`, '<A extends string, B extends number>'),
      new: client(`get(a: A | undefined, b: B): Promise<void>;`, '<B extends number, A extends string>'),
      checks: get([
        `import type { PetsClient% } from '../src/index';\ndeclare const client: PetsClient%<'x', 1>;\nvoid client.get('x', 1);\n`,
      ]),
    });
    row(g, 'moved from the class to the method, same list', {
      old: client(`get(petId: T): Promise<void>;`, '<T extends string>'),
      new: client(`get<T extends string>(petId: T | undefined): Promise<void>;`),
      checks: get([typed(`void client.get('1');`)]),
    });
    row(g, 'moved from the method to the class, same list', {
      old: client(`get<T extends string>(petId: T): Promise<void>;`),
      new: client(`get(petId: T | undefined): Promise<void>;`, '<T extends string>'),
      checks: get([use(`void client.get('1');`)]),
    });
    row(g, "a method inherited from a generic class, the subclass's constraint changed", {
      old: `declare class Base%<U> { get(petId: U): Promise<void>; }\n${client('', '<T extends string>', ' extends Base%<T>')}`,
      new: `declare class Base%<U> { get(petId: U | undefined): Promise<void>; }\n${client('', "<T extends 'a' | 'b'>", ' extends Base%<T>')}`,
      checks: get([typed(`void client.get('1');`)]),
    });
    row(g, "a method inherited from a generic class, the subclass's constraint unchanged", {
      old: `declare class Base%<U> { get(petId: U): Promise<void>; }\n${client('', '<T extends string>', ' extends Base%<T>')}`,
      new: `declare class Base%<U> { get(petId: U | undefined): Promise<void>; }\n${client('', '<T extends string>', ' extends Base%<T>')}`,
      checks: get([typed(`void client.get('1');`)]),
    });
    row(g, "a method inherited from a generic class, the base's own constraint changed", {
      old: `declare class Base%<T extends string> { get(petId: T): Promise<void>; }\n${client('', '', " extends Base%<'1'>")}`,
      new: `declare class Base%<T extends '1' | '2'> { get(petId: T | undefined): Promise<void>; }\n${client('', '', " extends Base%<'1'>")}`,
      checks: get([use(`void client.get('1');`)]),
    });
    row(g, "a constructor's parameter (a service class's constructor is not compared)", {
      old: client(`constructor(seed: T);\n  get(petId: string): Promise<void>;`, '<T extends string>'),
      new: client(`constructor(seed: T | undefined);\n  get(petId: string): Promise<void>;`, '<T extends number>'),
      checks: [
        {
          symbol: 'PetsClient%.constructor',
          callers: [`import { PetsClient% } from '../src/index';\nvoid new PetsClient%('1');\n`],
        },
      ],
    });
    row(g, "the type `this` of a method, which is printed as the class's name, the class unchanged", {
      old: client(`name: string;\n  get(other: this): void;`),
      new: client(`name: string;\n  get(other: this | undefined): void;`),
      checks: get([use(`client.get({ name: 'a', get: () => {} });`)]),
    });
    row(g, "the type `this` of a method, which is printed as the class's name, a property of the class retyped", {
      old: client(`name: string;\n  get(other: this): void;`),
      new: client(`name: number;\n  get(other: this | undefined): void;`),
      checks: get([use(`client.get({ name: 'a', get: () => {} });`)]),
    });
    row('function-typed property', 'constraint changed', {
      old: client(`get: <G extends string>(petId: G) => Promise<void>;`),
      new: client(`get: <G extends number>(petId: G | undefined) => Promise<void>;`),
      checks: get([use(`void client.get('1');`)]),
    });
    row('function-typed property', 'constraint unchanged', {
      old: client(`get: <G extends string>(petId: G) => Promise<void>;`),
      new: client(`get: <G extends string>(petId: G | undefined) => Promise<void>;`),
      checks: get([use(`void client.get('1');`)]),
    });
    row('function-typed property', 'typed by an unexported alias whose constraint changed', {
      old: `type Getter% = <G extends string>(petId: G) => Promise<void>;\n${client(`get: Getter%;`)}`,
      new: `type Getter% = <G extends number>(petId: G | undefined) => Promise<void>;\n${client(`get: Getter%;`)}`,
      checks: get([use(`void client.get('1');`)]),
    });
  }

  // ---------------------------------------------------------------------------
  // Type parameters of a type the snapshot declares (#760's rule)
  // ---------------------------------------------------------------------------

  {
    const g = 'type parameter of a declared type';
    const put = (callers: string[]): Check[] => [{ symbol: 'PetsClient%.put', callers }];
    row(g, "an interface's, constraint changed, the argument printed (the issue's control)", {
      old: `export interface Box%<T extends string = string> { value: T }\n${client(`put(box: Box%): Promise<void>;`)}`,
      new: `export interface Box%<T extends number = number> { value: T }\n${client(`put(box: Box% | undefined): Promise<void>;`)}`,
      checks: put([use(`void client.put({ value: 'a' });`)]),
    });
    row(g, "an interface's, constraint narrowed, an argument that still fits", {
      old: `export interface Box%<T extends string | number> { value: T }\n${client(`put(box: Box%<string>): Promise<void>;`)}`,
      new: `export interface Box%<T extends string> { value: T }\n${client(`put(box: Box%<string> | undefined): Promise<void>;`)}`,
      checks: put([use(`void client.put({ value: 'a' });`)]),
    });
    row(g, "an interface's, default changed, the argument printed", {
      old: `export interface Box%<T = string> { value: T }\n${client(`put(box: Box%): Promise<void>;`)}`,
      new: `export interface Box%<T = number> { value: T }\n${client(`put(box: Box% | undefined): Promise<void>;`)}`,
      checks: put([use(`void client.put({ value: 'a' });`)]),
    });
    row(g, "an alias's, constraint narrowed, an argument that still fits", {
      old: `export type Box%<T extends string | number> = { value: T };\n${client(`put(box: Box%<string>): Promise<void>;`)}`,
      new: `export type Box%<T extends string> = { value: T };\n${client(`put(box: Box%<string> | undefined): Promise<void>;`)}`,
      checks: put([use(`void client.put({ value: 'a' });`)]),
    });
    row(g, "a method member's own, constraint changed", {
      old: `export interface Finder% { find<T extends string>(id: T): void }\n${client(`put(finder: Finder%): Promise<void>;`)}`,
      new: `export interface Finder% { find<T extends number>(id: T): void }\n${client(`put(finder: Finder% | undefined): Promise<void>;`)}`,
      checks: put([use(`void client.put({ find: (id: string) => { void id; } });`)]),
    });
    row(g, "a method member's own, constraint unchanged", {
      old: `export interface Finder% { find<T extends string>(id: T): void }\n${client(`put(finder: Finder%): Promise<void>;`)}`,
      new: `export interface Finder% { find<T extends string>(id: T): void }\n${client(`put(finder: Finder% | undefined): Promise<void>;`)}`,
      checks: put([use(`void client.put({ find: (id: string) => { void id; } });`)]),
    });
  }

  // ---------------------------------------------------------------------------
  // Unexported types
  // ---------------------------------------------------------------------------

  {
    const list = (callers: string[]): Check[] => [{ symbol: 'PetsClient%.list', callers }];
    const kinds: {
      kind: string;
      type: string;
      declare: (state: 'before' | 'changed' | 'widened') => string;
      argument: string;
    }[] = [
      {
        kind: 'interface',
        type: 'Filter%',
        declare: (state) =>
          `interface Filter% { species: ${state === 'changed' ? 'number' : 'string'}${state === 'widened' ? '; age?: number' : ''} }\n`,
        argument: `{ species: 'dog' }`,
      },
      {
        kind: 'object type alias',
        type: 'Filter%',
        declare: (state) =>
          `type Filter% = { species: ${state === 'changed' ? 'number' : 'string'}${state === 'widened' ? '; age?: number' : ''} };\n`,
        argument: `{ species: 'dog' }`,
      },
      {
        kind: 'union type alias',
        type: 'Sort%',
        declare: (state) =>
          `type Sort% = ${state === 'changed' ? "'asc'" : state === 'widened' ? "'asc' | 'desc' | 'none'" : "'asc' | 'desc'"};\n`,
        argument: `'desc'`,
      },
      {
        kind: 'class',
        type: 'Filter%',
        declare: (state) =>
          `declare class Filter% { species: ${state === 'changed' ? 'number' : 'string'};${state === 'widened' ? ' age?: number;' : ''} }\n`,
        argument: `{ species: 'dog' }`,
      },
      {
        kind: 'enum',
        type: 'Sort%',
        declare: (state) =>
          `declare enum Sort% { Asc = 'asc'${state === 'changed' ? '' : ", Desc = 'desc'"}${state === 'widened' ? ", None = 'none'" : ''} }\n`,
        argument: `undefined as never as Parameters<PetsClient%['list']>[0]`,
      },
      {
        kind: 'member of an unexported namespace',
        type: 'Internal%.Filter%',
        declare: (state) =>
          `declare namespace Internal% { interface Filter% { species: ${state === 'changed' ? 'number' : 'string'}${state === 'widened' ? '; age?: number' : ''} } }\n`,
        argument: `{ species: 'dog' }`,
      },
      {
        kind: 'member of an exported namespace',
        type: 'Models%.Filter%',
        declare: (state) =>
          `export declare namespace Models% { interface Filter% { species: ${state === 'changed' ? 'number' : 'string'}${state === 'widened' ? '; age?: number' : ''} } }\n`,
        argument: `{ species: 'dog' }`,
      },
    ];
    for (const { kind, type, declare, argument } of kinds) {
      const g = `unexported ${kind}`;
      for (const state of ['changed', 'before', 'widened'] as const) {
        const label = state === 'before' ? 'unchanged' : state;
        row(g, `${label}, | undefined`, {
          old: `${declare('before')}${client(`list(filter: ${type}): Promise<void>;`)}`,
          new: `${declare(state)}${client(`list(filter: ${type} | undefined): Promise<void>;`)}`,
          checks: list([use(`void client.list(${argument});`)]),
        });
      }
      row(g, `changed, no change of text`, {
        old: `${declare('before')}${client(`list(filter: ${type}): Promise<void>;`)}`,
        new: `${declare('changed')}${client(`list(filter: ${type}): Promise<void>;`)}`,
        checks: list([use(`void client.list(${argument});`)]),
      });
    }

    // How the name is reached.
    const g = 'unexported interface, reached';
    const declare = (changed: boolean): string => `interface Filter% { species: ${changed ? 'number' : 'string'} }\n`;
    const reached: [string, string, string, string][] = [
      ['under an array', 'filters: Filter%[]', 'filters: Filter%[] | undefined', `[{ species: 'dog' }]`],
      ['in a union', 'filter: Filter% | string', 'filter: Filter% | string | undefined', `{ species: 'dog' }`],
      ['under Partial<…>', 'filter: Partial<Filter%>', 'filter: Partial<Filter%> | undefined', `{ species: 'dog' }`],
      [
        'under Promise<…>',
        'filter: Promise<Filter%>',
        'filter: Promise<Filter%> | undefined',
        `Promise.resolve({ species: 'dog' })`,
      ],
      [
        'under Record<string, …>',
        'filters: Record<string, Filter%>',
        'filters: Record<string, Filter%> | undefined',
        `{ a: { species: 'dog' } }`,
      ],
      [
        'in an object written in place',
        'query: { filter: Filter% }',
        'query: { filter: Filter% } | undefined',
        `{ filter: { species: 'dog' } }`,
      ],
      [
        'in a function type',
        'visit: (filter: Filter%) => void',
        'visit: ((filter: Filter%) => void) | undefined',
        `(filter) => { void filter.species.toUpperCase(); }`,
      ],
      ['in a tuple', 'pair: [Filter%, string]', 'pair: [Filter%, string] | undefined', `[{ species: 'dog' }, 'a']`],
      [
        'by an indexed access the checker resolves',
        "filter: Holder%['filter']",
        "filter: Holder%['filter'] | undefined",
        `{ species: 'dog' }`,
      ],
    ];
    for (const [how, before, after, argument] of reached) {
      for (const changed of [true, false]) {
        const holder = how.startsWith('by an indexed') ? `export interface Holder% { filter: Filter% }\n` : '';
        row(g, `${how}, ${changed ? 'changed' : 'unchanged'}`, {
          old: `${declare(false)}${holder}${client(`list(${before}): Promise<void>;`)}`,
          new: `${declare(changed)}${holder}${client(`list(${after}): Promise<void>;`)}`,
          checks: list([use(`void client.list(${argument});`)]),
        });
      }
    }
    const generic: [string, string, string][] = [
      ["under an exported generic of the SDK's", 'export interface Box%<T> { value: T }\n', `Box%<Filter%>`],
      ["under an unexported generic of the SDK's", 'interface Box%<T> { value: T }\n', `Box%<Filter%>`],
    ];
    for (const [how, box, type] of generic) {
      for (const changed of [true, false]) {
        row(g, `${how}, ${changed ? 'changed' : 'unchanged'}`, {
          old: `${declare(false)}${box}${client(`list(box: ${type}): Promise<void>;`)}`,
          new: `${declare(changed)}${box}${client(`list(box: ${type} | undefined): Promise<void>;`)}`,
          checks: list([use(`void client.list({ value: { species: 'dog' } });`)]),
        });
      }
    }
    row(g, "an unexported generic of the SDK's that changed itself", {
      old: `interface Box%<T> { value: T }\n${client(`list(box: Box%<string>): Promise<void>;`)}`,
      new: `interface Box%<T> { value: T[] }\n${client(`list(box: Box%<string> | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ value: 'a' });`)]),
    });

    // One level in: what an exported type is made of.
    const inner = 'unexported interface, one level in';
    const levels: [string, (changed: boolean) => string, string][] = [
      [
        'a field of an exported interface',
        () => `export interface Options% { filter: Filter% }\n`,
        `{ filter: { species: 'dog' } }`,
      ],
      [
        'an optional field of an exported interface',
        () => `export interface Options% { filter?: Filter% }\n`,
        `{ filter: { species: 'dog' } }`,
      ],
      [
        'a field of an exported object alias',
        () => `export type Options% = { filter: Filter% };\n`,
        `{ filter: { species: 'dog' } }`,
      ],
      [
        'an array field of an exported interface',
        () => `export interface Options% { filters: Filter%[] }\n`,
        `{ filters: [{ species: 'dog' }] }`,
      ],
      [
        'the supertype of an exported interface',
        () => `export interface Options% extends Filter% { limit?: number }\n`,
        `{ species: 'dog' }`,
      ],
      [
        'the argument of a supertype of an exported interface',
        () => `export interface Options% extends Partial<Record<'filter', Filter%>> { limit?: number }\n`,
        `{ filter: { species: 'dog' } }`,
      ],
      [
        "an index signature's text",
        () => `export interface Options% { [key: string]: Filter% }\n`,
        `{ a: { species: 'dog' } }`,
      ],
      ['an exported union alias', () => `export type Options% = Filter% | string;\n`, `{ species: 'dog' }`],
      ['an exported alias of an array', () => `export type Options% = Filter%[];\n`, `[{ species: 'dog' }]`],
      [
        'a field of a field',
        () => `export interface Middle% { filter: Filter% }\nexport interface Options% { middle: Middle% }\n`,
        `{ middle: { filter: { species: 'dog' } } }`,
      ],
      [
        'an unexported type the unexported type names',
        (changed) =>
          `interface Outer% { filter: Filter% }\nexport interface Options% { outer: Outer% }\n${changed ? '' : ''}`,
        `{ outer: { filter: { species: 'dog' } } }`,
      ],
    ];
    for (const [where, options, argument] of levels) {
      for (const changed of [true, false]) {
        row(inner, `${where}, ${changed ? 'changed' : 'unchanged'}`, {
          old: `${declare(false)}${options(false)}${client(`list(options: Options%): Promise<void>;`)}`,
          new: `${declare(changed)}${options(changed)}${client(`list(options: Options% | undefined): Promise<void>;`)}`,
          checks: list([use(`void client.list(${argument});`)]),
        });
      }
    }

    // What an unexported declaration is made of in turn.
    const made = 'unexported type, what it names in turn';
    row(made, 'an unexported supertype that changed', {
      old: `interface Base% { species: string }\ninterface Filter% extends Base% { limit?: number }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `interface Base% { species: number }\ninterface Filter% extends Base% { limit?: number }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ species: 'dog' });`)]),
    });
    row(made, 'an exported type that changed', {
      old: `export interface Species% { name: string }\ninterface Filter% { species: Species% }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `export interface Species% { name: number }\ninterface Filter% { species: Species% }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ species: { name: 'dog' } });`)]),
    });
    row(made, 'an exported type that did not change', {
      old: `export interface Species% { name: string }\ninterface Filter% { species: Species% }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `export interface Species% { name: string }\ninterface Filter% { species: Species% }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ species: { name: 'dog' } });`)]),
    });
    row(made, 'itself (a type that refers to itself), unchanged', {
      old: `interface Tree% { name: string; children?: Tree%[] }\n${client(`list(tree: Tree%): Promise<void>;`)}`,
      new: `interface Tree% { name: string; children?: Tree%[] }\n${client(`list(tree: Tree% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ name: 'a', children: [{ name: 'b' }] });`)]),
    });
    row(made, 'itself, by the type `this` of a member, unchanged', {
      old: `interface Chain% { name: string; next?(): this }\n${client(`list(chain: Chain%): Promise<void>;`)}`,
      new: `interface Chain% { name: string; next?(): this }\n${client(`list(chain: Chain% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ name: 'a' });`)]),
    });
    row(made, 'a variable, by typeof, changed', {
      old: `declare const defaults%: { species: string };\ninterface Filter% { base: typeof defaults% }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `declare const defaults%: { species: number };\ninterface Filter% { base: typeof defaults% }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ base: { species: 'dog' } });`)]),
    });
    row(made, 'a variable, by typeof, unchanged', {
      old: `declare const defaults%: { species: string };\ninterface Filter% { base: typeof defaults% }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `declare const defaults%: { species: string };\ninterface Filter% { base: typeof defaults% }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ base: { species: 'dog' } });`)]),
    });
    row(made, 'formatting and comments only', {
      old: `interface Filter% { species: string }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `/** A filter. */\ninterface Filter% {\n  // what to list\n  species: string,\n}\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ species: 'dog' });`)]),
    });

    for (const changed of [true, false]) {
      const label = changed ? 'changed' : 'unchanged';
      row(made, `a member of an unexported enum (Kind.A), the enum ${label}`, {
        old: `declare enum Kind% { A = 'a', B = 'b' }\n${client(`list(kind: Kind%.A | Kind%.B): Promise<void>;`)}`,
        new: `declare enum Kind% { A = ${changed ? "'c'" : "'a'"}, B = 'b' }\n${client(`list(kind: Kind%.A | Kind%.B | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list(undefined as never as Parameters<PetsClient%['list']>[0]);`)]),
      });
      row(made, `a class written without a name, ${label}`, {
        old: `const Shape% = class { species: string = 'dog'; };\n${client(`list(filter: InstanceType<typeof Shape%>): Promise<void>;`)}`,
        new: `const Shape% = class { species: ${changed ? 'number = 1' : "string = 'dog'"}; };\n${client(`list(filter: InstanceType<typeof Shape%> | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ species: 'dog' });`)]),
      });
      row(made, `an unexported generic alias over an exported type, the alias ${label}`, {
        old: `export interface Pet% { name: string }\ntype Patch%<T> = { [K in keyof T]?: T[K] };\n${client(`list(patch: Patch%<Pet%>): Promise<void>;`)}`,
        new: `export interface Pet% { name: string }\ntype Patch%<T> = { [K in keyof T]?: ${changed ? 'T[K][]' : 'T[K]'} };\n${client(`list(patch: Patch%<Pet%> | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ name: 'Rex' });`)]),
      });
    }

    // A constant and the type read off it, as a generated SDK writes an enum.
    for (const state of ['changed', 'unchanged', 'widened'] as const) {
      const members =
        state === 'changed' ? "{ A: 'a' }" : state === 'widened' ? "{ A: 'a', B: 'b', C: 'c' }" : "{ A: 'a', B: 'b' }";
      row(made, `a constant it is read off (typeof Kind)[keyof typeof Kind], the constant ${state}`, {
        old: `const Kind% = { A: 'a', B: 'b' } as const;\ntype Kind% = (typeof Kind%)[keyof typeof Kind%];\ninterface Query% { kind: Kind% }\n${client(`list(query: Query%): Promise<void>;`)}`,
        new: `const Kind% = ${members} as const;\ntype Kind% = (typeof Kind%)[keyof typeof Kind%];\ninterface Query% { kind: Kind% }\n${client(`list(query: Query% | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ kind: 'b' });`)]),
      });
    }
    for (const changed of [true, false]) {
      row(made, `a variable given what a function returns, the function ${changed ? 'changed' : 'unchanged'}`, {
        old: `declare function make%(): { species: string };\nconst defaults% = make%();\ninterface Filter% { base: typeof defaults% }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
        new: `declare function make%(): { species: ${changed ? 'number' : 'string'} };\nconst defaults% = make%();\ninterface Filter% { base: typeof defaults% }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ base: { species: 'dog' } });`)]),
      });
      row(made, `a variable declared with an unexported type, the type ${changed ? 'changed' : 'unchanged'}`, {
        old: `interface Shape% { species: string }\ndeclare const defaults%: Shape%;\ninterface Filter% { base: typeof defaults% }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
        new: `interface Shape% { species: ${changed ? 'number' : 'string'} }\ndeclare const defaults%: Shape%;\ninterface Filter% { base: typeof defaults% }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ base: { species: 'dog' } });`)]),
      });
    }

    // A type the checker has no name for: it prints `(Anonymous class)`.
    for (const changed of [true, false]) {
      row(made, `a class with no name at all, ${changed ? 'changed' : 'unchanged'}`, {
        old: `function make%() { return class { species: string = 'dog'; }; }\n${client(`list(filter: InstanceType<ReturnType<typeof make%>>): Promise<void>;`)}`,
        new: `function make%() { return class { species: ${changed ? 'number = 1' : "string = 'dog'"}; }; }\n${client(`list(filter: InstanceType<ReturnType<typeof make%>> | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ species: 'dog' });`)]),
      });
    }

    // Identifiers in another script than the one a type's name is looked up by.
    for (const changed of [true, false]) {
      const label = changed ? 'changed' : 'unchanged';
      row(made, `an unexported interface named outside ASCII (Größe), ${label}`, {
        old: `interface Größe% { wert: string }\n${client(`list(größe: Größe%): Promise<void>;`)}`,
        new: `interface Größe% { wert: ${changed ? 'number' : 'string'} }\n${client(`list(größe: Größe% | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ wert: 'a' });`)]),
      });
      row(made, `a type parameter named outside ASCII (Tür), constraint ${label}`, {
        old: client(`list<Tür extends string>(tür: Tür): Promise<void>;`),
        new: client(`list<Tür extends ${changed ? 'number' : 'string'}>(tür: Tür | undefined): Promise<void>;`),
        checks: list([use(`void client.list('a');`)]),
      });
    }

    // The export changes around the same declaration.
    const exported = 'unexported type, and the export';
    row(exported, 'unexported in the old SDK, exported in the new one, unchanged', {
      old: `interface Filter% { species: string }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `export interface Filter% { species: string }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ species: 'dog' });`)]),
    });
    row(exported, 'unexported in the old SDK, exported in the new one, changed', {
      old: `interface Filter% { species: string }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `export interface Filter% { species: number }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ species: 'dog' });`)]),
    });
    row(exported, 'exported in the old SDK, unexported in the new one, changed', {
      old: `export interface Filter% { species: string }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
      new: `interface Filter% { species: number }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ species: 'dog' });`)]),
    });
  }

  // ---------------------------------------------------------------------------
  // Other modules of the SDK
  // ---------------------------------------------------------------------------

  {
    const g = 'a type of another module of the SDK';
    const list = (callers: string[]): Check[] => [{ symbol: 'PetsClient%.list', callers }];
    const filter = (changed: boolean, extra = ''): string =>
      `export interface Filter% { species: ${changed ? 'number' : 'string'} }\n${extra}`;
    for (const changed of [true, false]) {
      const label = changed ? 'changed' : 'unchanged';
      row(g, `imported with import type, not exported by the entry point, ${label}`, {
        imports: `import type { Filter% } from './filter%';\n`,
        oldFiles: { 'src/filter%.ts': filter(false) },
        newFiles: { 'src/filter%.ts': filter(changed) },
        old: client(`list(filter: Filter%): Promise<void>;`),
        new: client(`list(filter: Filter% | undefined): Promise<void>;`),
        checks: list([use(`void client.list({ species: 'dog' });`)]),
      });
      row(g, `imported under another name, not exported by the entry point, ${label}`, {
        imports: `import type { Filter% as Other% } from './filter%';\n`,
        oldFiles: { 'src/filter%.ts': filter(false) },
        newFiles: { 'src/filter%.ts': filter(changed) },
        old: client(`list(filter: Other%): Promise<void>;`),
        new: client(`list(filter: Other% | undefined): Promise<void>;`),
        checks: list([use(`void client.list({ species: 'dog' });`)]),
      });
      row(g, `re-exported by the entry point (control), ${label}`, {
        imports: `import type { Filter% } from './filter%';\nexport type { Filter% } from './filter%';\n`,
        oldFiles: { 'src/filter%.ts': filter(false) },
        newFiles: { 'src/filter%.ts': filter(changed) },
        old: client(`list(filter: Filter%): Promise<void>;`),
        new: client(`list(filter: Filter% | undefined): Promise<void>;`),
        checks: list([use(`void client.list({ species: 'dog' });`)]),
      });
      row(g, `exported by the entry point under another name (control), ${label}`, {
        imports: `import type { Filter% } from './filter%';\nexport type { Filter% as PetFilter% } from './filter%';\n`,
        oldFiles: { 'src/filter%.ts': filter(false) },
        newFiles: { 'src/filter%.ts': filter(changed) },
        old: client(`list(filter: Filter%): Promise<void>;`),
        new: client(`list(filter: Filter% | undefined): Promise<void>;`),
        checks: list([use(`void client.list({ species: 'dog' });`)]),
      });
      row(g, `an unexported type that names one by an import under another name, ${label}`, {
        imports: `import type { Filter% as Other% } from './filter%';\n`,
        oldFiles: { 'src/filter%.ts': filter(false) },
        newFiles: { 'src/filter%.ts': filter(changed) },
        old: `interface Query% { filter: Other% }\n${client(`list(query: Query%): Promise<void>;`)}`,
        new: `interface Query% { filter: Other% }\n${client(`list(query: Query% | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ filter: { species: 'dog' } });`)]),
      });
      row(g, `an unexported type that names one through a namespace import, ${label}`, {
        imports: `import type * as filters% from './filter%';\n`,
        oldFiles: { 'src/filter%.ts': filter(false) },
        newFiles: { 'src/filter%.ts': filter(changed) },
        old: `interface Query% { filter: filters%.Filter% }\n${client(`list(query: Query%): Promise<void>;`)}`,
        new: `interface Query% { filter: filters%.Filter% }\n${client(`list(query: Query% | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ filter: { species: 'dog' } });`)]),
      });
      row(g, `two modules that each keep a type of one name, the other one ${label}`, {
        imports: `import type { Holder% } from './other%';\nexport type { Holder% } from './other%';\n`,
        oldFiles: {
          'src/other%.ts': `interface Filter% { other: string }\nexport interface Holder% { filter: Filter% }\n`,
        },
        newFiles: {
          'src/other%.ts': `interface Filter% { other: ${changed ? 'number' : 'string'} }\nexport interface Holder% { filter: Filter% }\n`,
        },
        old: `interface Filter% { species: string }\n${client(`list(filter: Filter%): Promise<void>;`)}`,
        new: `interface Filter% { species: string }\n${client(`list(filter: Filter% | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ species: 'dog' });`)]),
      });
    }
    row(g, 'a default export under its own name, changed', {
      imports: `import type Named% from './named%';\nexport type { default as Named% } from './named%';\n`,
      oldFiles: { 'src/named%.ts': `export default interface Named% { species: string }\n` },
      newFiles: { 'src/named%.ts': `export default interface Named% { species: number }\n` },
      old: client(`list(filter: Named%): Promise<void>;`),
      new: client(`list(filter: Named% | undefined): Promise<void>;`),
      checks: list([use(`void client.list({ species: 'dog' });`)]),
    });
  }

  // ---------------------------------------------------------------------------
  // Controls: names that are not the SDK's, and names the snapshot declares
  // ---------------------------------------------------------------------------

  {
    const g = 'control';
    const list = (callers: string[]): Check[] => [{ symbol: 'PetsClient%.list', callers }];
    row(g, 'a global (Date)', {
      old: client(`list(since: Date): Promise<void>;`),
      new: client(`list(since: Date | undefined): Promise<void>;`),
      checks: list([use(`void client.list(new Date());`)]),
    });
    row(g, 'a global generic (Map<string, Date>)', {
      old: client(`list(since: Map<string, Date>): Promise<void>;`),
      new: client(`list(since: Map<string, Date> | undefined): Promise<void>;`),
      checks: list([use(`void client.list(new Map<string, Date>());`)]),
    });
    row(g, "another package's type", {
      imports: `import type { Options as PetkitOptions% } from 'petkit';\n`,
      old: client(`list(options: PetkitOptions%): Promise<void>;`),
      new: client(`list(options: PetkitOptions% | undefined): Promise<void>;`),
      checks: list([use(`void client.list({ timeout: 1 });`)]),
    });
    row(g, 'a type both snapshots declare, unchanged', {
      old: `export interface Options% { limit?: number }\n${client(`list(options: Options%): Promise<void>;`)}`,
      new: `export interface Options% { limit?: number }\n${client(`list(options: Options% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ limit: 1 });`)]),
    });
    row(g, 'a type both snapshots declare, an optional field added', {
      old: `export interface Options% { limit?: number }\n${client(`list(options: Options%): Promise<void>;`)}`,
      new: `export interface Options% { limit?: number; after?: string }\n${client(`list(options: Options% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ limit: 1 });`)]),
    });
    row(g, 'a type both snapshots declare, a field retyped', {
      old: `export interface Options% { limit?: number }\n${client(`list(options: Options%): Promise<void>;`)}`,
      new: `export interface Options% { limit?: string }\n${client(`list(options: Options% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ limit: 1 });`)]),
    });
    row(g, 'a primitive widened', {
      old: client(`list(petId: string): Promise<void>;`),
      new: client(`list(petId: string | number): Promise<void>;`),
      checks: list([use(`void client.list('1');`)]),
    });
    row(g, 'a callback whose parameter is named like a variable of the SDK', {
      old: `declare const error%: { code: number };\n${client(`list(onError: (error%: Error) => void): Promise<void>;`)}`,
      new: `declare const error%: { code: string };\n${client(`list(onError: ((error%: Error) => void) | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list((error) => { void error.message; });`)]),
    });
    row(g, 'an exported type and an unexported constant of one name (the type is what the text names)', {
      old: `declare const Pet%: { parse(): unknown };\nexport interface Pet% { name: string }\n${client(`list(pet: Pet%): Promise<void>;`)}`,
      new: `declare const Pet%: { parse(): number };\nexport interface Pet% { name: string }\n${client(`list(pet: Pet% | undefined): Promise<void>;`)}`,
      checks: list([use(`void client.list({ name: 'Rex' });`)]),
    });
  }

  // ---------------------------------------------------------------------------
  // Rows that declare a name the others would meet
  // ---------------------------------------------------------------------------

  {
    const g = "a declaration of the SDK under a global's name";
    const list = (callers: string[]): Check[] => [{ symbol: 'PetsClient%.list', callers }];
    for (const changed of [true, false]) {
      row(g, `an unexported interface Date, ${changed ? 'changed' : 'unchanged'}`, {
        isolated: true,
        old: `interface Date { species: string }\n${client(`list(since: Date): Promise<void>;`)}`,
        new: `interface Date { species: ${changed ? 'number' : 'string'} }\n${client(`list(since: Date | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ species: 'dog' });`)]),
      });
      row(
        g,
        `an unexported Promise<T> that takes its argument, ${changed ? 'the argument retyped to a type that takes more' : 'unchanged'}`,
        {
          isolated: true,
          old: `export interface Narrow { a: string }\nexport interface Wide { a: string | number }\ninterface Promise<T> { set: (value: T) => void }\n${client(`list(sink: Promise<Narrow>): void;`)}`,
          new: `export interface Narrow { a: string }\nexport interface Wide { a: string | number }\ninterface Promise<T> { set: (value: T) => void }\n${client(`list(sink: ${changed ? 'Promise<Wide>' : 'Promise<Narrow> | undefined'}): void;`)}`,
          checks: list([use(`void client.list({ set: (value: { a: string }) => { void value.a.toUpperCase(); } });`)]),
        },
      );
      row(g, `another package's type the SDK adds a member to, ${changed ? 'the member retyped' : 'unchanged'}`, {
        isolated: true,
        imports: `import type { Options } from 'petkit';\n`,
        old: `declare module 'petkit' { interface Options { extra?: string } }\n${client(`list(options: Options): Promise<void>;`)}`,
        new: `declare module 'petkit' { interface Options { extra?: ${changed ? 'number' : 'string'} } }\n${client(`list(options: Options | undefined): Promise<void>;`)}`,
        checks: list([use(`void client.list({ timeout: 1, extra: 'a' });`)]),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Every kind of local name, reached every way
  // ---------------------------------------------------------------------------

  {
    interface Kind {
      kind: string;
      /** The declarations beside the client, and the type parameters of the class and of the method. */
      declare: (changed: boolean) => { before: string; ofClass: string; ofMethod: string };
      type: string;
      argument: string;
      /** What a callback handed a value of the type does with it. */
      reads: string;
      client: string;
      /** Whether an exported type may hold it. */
      inExportedTypes: boolean;
    }
    const kinds: Kind[] = [
      {
        kind: "a method's type parameter",
        declare: (changed) => ({ before: '', ofClass: '', ofMethod: `<T extends ${changed ? 'number' : 'string'}>` }),
        type: 'T',
        argument: `'a'`,
        reads: `void value;`,
        client: 'PetsClient%',
        inExportedTypes: false,
      },
      {
        kind: "a class's type parameter",
        declare: (changed) => ({ before: '', ofClass: `<T extends ${changed ? 'number' : 'string'}>`, ofMethod: '' }),
        type: 'T',
        argument: `'a'`,
        reads: `void value;`,
        client: `PetsClient%<'a'>`,
        inExportedTypes: false,
      },
      {
        kind: 'an unexported interface',
        declare: (changed) => ({
          before: `interface Local% { species: ${changed ? 'number' : 'string'} }\n`,
          ofClass: '',
          ofMethod: '',
        }),
        type: 'Local%',
        argument: `{ species: 'dog' }`,
        reads: `void value.species.toUpperCase();`,
        client: 'PetsClient%',
        inExportedTypes: true,
      },
      {
        kind: 'an unexported union alias',
        declare: (changed) => ({
          before: `type Local% = ${changed ? "'a' | 'c'" : "'a' | 'b'"};\n`,
          ofClass: '',
          ofMethod: '',
        }),
        type: 'Local%',
        argument: `'b'`,
        reads: `const known: 'a' | 'b' = value; void known;`,
        client: 'PetsClient%',
        inExportedTypes: true,
      },
      {
        kind: 'a type read off an unexported constant',
        declare: (changed) => ({
          before: `const Local% = { A: 'a', ${changed ? "C: 'c'" : "B: 'b'"} } as const;\ntype Local% = (typeof Local%)[keyof typeof Local%];\n`,
          ofClass: '',
          ofMethod: '',
        }),
        type: 'Local%',
        argument: `'b'`,
        reads: `const known: 'a' | 'b' = value; void known;`,
        client: 'PetsClient%',
        inExportedTypes: true,
      },
    ];
    interface Reach {
      how: string;
      /** Declarations of exported types that hold the type. */
      holders?: (type: string) => string;
      parameter: (type: string) => string;
      argument: (argument: string, reads: string) => string;
      inExportedTypes?: boolean;
    }
    const reaches: Reach[] = [
      { how: 'directly', parameter: (type) => type, argument: (argument) => argument },
      { how: 'under an array', parameter: (type) => `${type}[]`, argument: (argument) => `[${argument}]` },
      {
        how: 'under a readonly array',
        parameter: (type) => `readonly ${type}[]`,
        argument: (argument) => `[${argument}]`,
      },
      { how: 'in a union', parameter: (type) => `${type} | boolean`, argument: (argument) => argument },
      {
        how: 'under Promise<…>',
        parameter: (type) => `Promise<${type}>`,
        argument: (argument) => `Promise.resolve(${argument})`,
      },
      { how: 'under Set<…>', parameter: (type) => `Set<${type}>`, argument: (argument) => `new Set([${argument}])` },
      {
        how: 'under Record<string, …>',
        parameter: (type) => `Record<string, ${type}>`,
        argument: (argument) => `{ key: ${argument} }`,
      },
      {
        how: 'in an object written in place',
        parameter: (type) => `{ value: ${type} }`,
        argument: (argument) => `{ value: ${argument} }`,
      },
      { how: 'in a tuple', parameter: (type) => `[${type}, string]`, argument: (argument) => `[${argument}, 's']` },
      {
        how: 'as the parameter of a function type',
        parameter: (type) => `(value: ${type}) => void`,
        argument: (argument, reads) => `(value: Parameters<Parameters<typeof client.get>[0] & {}>[0]) => { ${reads} }`,
      },
      {
        how: "under an exported generic of the SDK's",
        holders: () => `export interface Box%<V> { value: V }\n`,
        parameter: (type) => `Box%<${type}>`,
        argument: (argument) => `{ value: ${argument} }`,
      },
      {
        how: 'as a field of an exported interface',
        holders: (type) => `export interface Options% { value: ${type} }\n`,
        parameter: () => `Options%`,
        argument: (argument) => `{ value: ${argument} }`,
        inExportedTypes: true,
      },
      {
        how: 'as an optional field of an exported object alias',
        holders: (type) => `export type Options% = { value?: ${type} };\n`,
        parameter: () => `Options%`,
        argument: (argument) => `{ value: ${argument} }`,
        inExportedTypes: true,
      },
      {
        how: 'in the index signature of an exported interface',
        holders: (type) => `export interface Options% { [key: string]: ${type} }\n`,
        parameter: () => `Options%`,
        argument: (argument) => `{ key: ${argument} }`,
        inExportedTypes: true,
      },
      {
        how: 'in an exported union alias',
        holders: (type) => `export type Options% = ${type} | boolean;\n`,
        parameter: () => `Options%`,
        argument: (argument) => argument,
        inExportedTypes: true,
      },
      {
        how: 'as the argument of the supertype of an exported interface',
        holders: (type) => `export interface Options% extends Record<'value', ${type}> { limit?: number }\n`,
        parameter: () => `Options%`,
        argument: (argument) => `{ value: ${argument} }`,
        inExportedTypes: true,
      },
    ];
    const retypes: [string, (type: string) => string][] = [
      ['| undefined', (type) => `${type} | undefined`],
      ['| null', (type) => `${type} | null`],
    ];
    let crossed = 1;
    for (const kind of kinds) {
      for (const reach of reaches) {
        if (reach.inExportedTypes && !kind.inExportedTypes) continue;
        for (const changed of [true, false]) {
          // One retype per row: the first for most, the second for every third, so both are met.
          const [around, retyped] = retypes[crossed++ % 3 === 0 ? 1 : 0];
          const sdk = (isNew: boolean): string => {
            const declared = kind.declare(isNew && changed);
            const parameter = reach.parameter(kind.type);
            const wrapped = parameter.includes('=>') ? `(${parameter})` : parameter;
            return `${declared.before}${reach.holders?.(kind.type) ?? ''}${client(
              `get${declared.ofMethod}(value: ${isNew ? retyped(wrapped) : parameter}): void;`,
              declared.ofClass,
            )}`;
          };
          row(`${kind.kind}, reached`, `${reach.how}, ${changed ? 'changed' : 'unchanged'}, ${around}`, {
            old: sdk(false),
            new: sdk(true),
            checks: get([
              `import type { PetsClient% } from '../src/index';\ndeclare const client: ${kind.client};\nvoid client.get(${reach.argument(kind.argument, kind.reads)});\n`,
            ]),
          });
        }
      }
    }
  }
  return rows;
}

/** One line of the table: what the differ says of a callable, and whether the
 *  callers written for the old SDK still compile against the new one. */
interface Verdict {
  row: string;
  severity: string;
  compiles: boolean;
}

/** Extract, diff and compile one SDK pair made of `rows`. */
async function verdictsOf(rows: { row: Row; suffix: string }[]): Promise<Verdict[]> {
  const callerFile = (suffix: string, check: number, caller: number): string =>
    `callers/row${suffix}_${check}_${caller}.ts`;
  const callers: string[] = [];
  const sdk = (side: 'old' | 'new'): string => {
    const files: Record<string, string> = { 'tsconfig.json': TSCONFIG, ...PETKIT };
    let imports = '';
    let body = '';
    for (const { row, suffix } of rows) {
      const mine = (text: string): string => text.replaceAll('%', suffix);
      imports += mine(row.imports ?? '');
      body += `// ${row.group}: ${row.name}\n${mine(row[side])}\n`;
      const others = { ...row.files, ...(side === 'old' ? row.oldFiles : row.newFiles) };
      for (const [path, source] of Object.entries(others)) files[mine(path)] = mine(source);
      row.checks.forEach((check, checkIndex) => {
        check.callers.forEach((caller, callerIndex) => {
          files[callerFile(suffix, checkIndex, callerIndex)] = mine(caller);
        });
      });
    }
    files['src/index.ts'] = `${imports}\n${body}`;
    return writeSdk(files);
  };
  const [oldRoot, newRoot] = [sdk('old'), sdk('new')];
  for (const { row, suffix } of rows) {
    row.checks.forEach((check, checkIndex) => {
      check.callers.forEach((_, callerIndex) => callers.push(callerFile(suffix, checkIndex, callerIndex)));
    });
  }
  // Each SDK compiles, and each caller compiles against the one it was written for.
  expect([...compile(oldRoot, callers)]).toEqual([]);
  const refused = compile(newRoot, callers);
  expect([...refused.keys()].filter((file) => !file.startsWith('callers/'))).toEqual([]);

  const baseline = apiSurfaceToSnapshot(await nodeExtractor.extract(oldRoot));
  const candidate = apiSurfaceToSnapshot(await nodeExtractor.extract(newRoot));
  const diff = diffSnapshots(baseline, candidate);
  const STRENGTH = ['unreported', SOFT_RISK, BREAKING];
  return rows.flatMap(({ row, suffix }) =>
    row.checks.map((check, checkIndex) => {
      const callable = check.symbol.replaceAll('%', suffix);
      // The strongest, where two overloads each have a line.
      const severity = diff.changes
        .filter((change) => change.category === 'parameter_type_narrowed' && change.symbol === callable)
        .map((change) => change.severity as string)
        .reduce(
          (strongest, found) => (STRENGTH.indexOf(found) > STRENGTH.indexOf(strongest) ? found : strongest),
          'unreported',
        );
      const compiles = check.callers.every(
        (_, callerIndex) => !refused.has(callerFile(suffix, checkIndex, callerIndex)),
      );
      return {
        row: `${row.group}: ${row.name}${row.checks.length > 1 ? ` (${check.symbol.replaceAll('%', '')})` : ''}`,
        severity,
        compiles,
      };
    }),
  );
}

describe('#773 against `tsc --strict`: a caller written for the old SDK decides', () => {
  let verdicts: Verdict[];
  beforeAll(async () => {
    const rows = matrixRows().map((row, index) => ({ row, suffix: `_${index}` }));
    const together = rows.filter(({ row }) => !row.isolated);
    const alone = rows.filter(({ row }) => row.isolated);
    verdicts = [await verdictsOf(together), ...(await Promise.all(alone.map((entry) => verdictsOf([entry]))))].flat();
  }, 300_000);

  it('is never soft-risk where a caller no longer compiles', () => {
    const laxer = verdicts.filter((verdict) => verdict.severity === SOFT_RISK && !verdict.compiles);
    expect(laxer).toEqual([]);
    expect(verdicts.length).toBeGreaterThan(300);
  });

  it('is breaking where the name changed, and soft-risk where it did not', () => {
    // `breaking` beside `compiles` is a row stricter than the compiler: a
    // declaration is compared as a text, and where there is none (a class, a
    // function, an import under another name) the name is never one type.
    // `unreported` is a retype that left the parameter's text as it was: the
    // classifier reports nothing there, on a type parameter as on any type.
    const table = verdicts.map(
      ({ row, severity, compiles }) => `${severity.padEnd(10)} ${compiles ? 'compiles' : 'refused '} ${row}`,
    );
    expect(table.join('\n')).toMatchInlineSnapshot(`
      "breaking   refused  method type parameter: constraint changed, | undefined
      soft-risk  compiles method type parameter: constraint unchanged, | undefined
      breaking   refused  method type parameter: constraint changed, | null
      soft-risk  compiles method type parameter: constraint unchanged, | null
      breaking   refused  method type parameter: constraint changed, ?:
      soft-risk  compiles method type parameter: constraint unchanged, ?:
      breaking   refused  method type parameter: constraint changed, wider union
      soft-risk  compiles method type parameter: constraint unchanged, wider union
      breaking   refused  method type parameter: constraint changed, T[]
      breaking   refused  method type parameter: constraint unchanged, T[]
      breaking   refused  method type parameter: constraint changed, in an array
      soft-risk  compiles method type parameter: constraint unchanged, in an array
      breaking   refused  method type parameter: constraint changed, in an object written in place
      soft-risk  compiles method type parameter: constraint unchanged, in an object written in place
      unreported refused  method type parameter: constraint changed, no change of text
      unreported compiles method type parameter: constraint unchanged, no change of text
      breaking   refused  method type parameter: constraint narrowed to a subtype (string → "a" | "b")
      breaking   compiles method type parameter: constraint widened (string → string | number)
      breaking   refused  method type parameter: constraint added
      breaking   compiles method type parameter: constraint removed
      breaking   compiles method type parameter: default changed
      breaking   refused  method type parameter: default changed, where the default is what a caller gets
      breaking   refused  method type parameter: constraint and default changed
      breaking   compiles method type parameter: renamed (T → U), same constraint
      breaking   refused  method type parameter: reordered
      breaking   refused  method type parameter: another one added, without a default
      breaking   compiles method type parameter: another one added, with a default
      breaking   refused  method type parameter: another one removed
      breaking   refused  method type parameter: the parameter was a type and is a type parameter now
      breaking   refused  method type parameter: the parameter was a type parameter and is a type now
      breaking   refused  method type parameter: the constraint names a type that changed
      soft-risk  compiles method type parameter: the constraint names a type that did not change
      breaking   refused  method type parameter: the constraint names an unexported type that changed
      soft-risk  compiles method type parameter: the constraint names an unexported type that did not change
      breaking   refused  method type parameter: the constraint is the keys of a type that lost one
      breaking   refused  method type parameter: under a generic of the SDK's (Box<T>), constraint changed
      soft-risk  compiles method type parameter: under a generic of the SDK's (Box<T>), constraint unchanged
      breaking   refused  method type parameter: the same name on two callables, one constraint changed (PetsClient.get)
      soft-risk  compiles method type parameter: the same name on two callables, one constraint changed (PetsClient.list)
      breaking   refused  method type parameter: two overloads, the second constraint changed
      breaking   refused  type parameter under another name: an exported interface, constraint changed
      soft-risk  compiles type parameter under another name: an exported interface, constraint unchanged
      breaking   refused  type parameter under another name: an exported type alias of a union, constraint changed
      soft-risk  compiles type parameter under another name: an exported type alias of a union, constraint unchanged
      breaking   refused  type parameter under another name: an exported enum, constraint changed
      soft-risk  compiles type parameter under another name: an exported enum, constraint unchanged
      breaking   refused  type parameter under another name: a global (Date), constraint changed
      soft-risk  compiles type parameter under another name: a global (Date), constraint unchanged
      breaking   refused  type parameter under another name: a global generic (Record), constraint changed
      soft-risk  compiles type parameter under another name: a global generic (Record), constraint unchanged
      breaking   refused  type parameter under another name: a global the differ reads through (Promise), constraint changed
      soft-risk  compiles type parameter under another name: a global the differ reads through (Promise), constraint unchanged
      breaking   refused  type parameter under another name: an exported interface, the parameter retyped to an object written in place that has its fields
      breaking   refused  type parameter under another name: an exported interface, the parameter retyped to another interface that has its fields
      breaking   refused  type parameter under another name: an exported interface, the parameter retyped to an array of objects that have its fields
      breaking   refused  type parameter under another name: an exported interface, the parameter retyped to a promise of an interface that has its fields
      soft-risk  compiles type parameter under another name: an exported interface that has those fields, with no type parameter of that name (control)
      breaking   refused  type parameter under another name: the class's and the method's under one name, the class's constraint changed
      breaking   refused  type parameter under another name: a member of a namespace under the name of an exported type, the member changed
      soft-risk  compiles type parameter under another name: a member of a namespace under the name of an exported type, neither changed
      breaking   compiles type parameter under another name: a type parameter of a function type inside the text, under the method's name
      breaking   refused  class type parameter: constraint changed, | null
      soft-risk  compiles class type parameter: constraint unchanged, | null
      breaking   refused  class type parameter: constraint changed, | undefined
      soft-risk  compiles class type parameter: constraint unchanged, | undefined
      breaking   refused  class type parameter: constraint changed, ?:
      soft-risk  compiles class type parameter: constraint unchanged, ?:
      unreported refused  class type parameter: constraint changed, no change of text
      unreported compiles class type parameter: constraint unchanged, no change of text
      breaking   refused  class type parameter: default changed
      breaking   refused  class type parameter: another one added to the class, without a default
      breaking   refused  class type parameter: reordered on the class
      breaking   refused  class type parameter: moved from the class to the method, same list
      breaking   refused  class type parameter: moved from the method to the class, same list
      breaking   refused  class type parameter: a method inherited from a generic class, the subclass's constraint changed
      soft-risk  compiles class type parameter: a method inherited from a generic class, the subclass's constraint unchanged
      soft-risk  compiles class type parameter: a method inherited from a generic class, the base's own constraint changed
      unreported refused  class type parameter: a constructor's parameter (a service class's constructor is not compared)
      breaking   compiles class type parameter: the type \`this\` of a method, which is printed as the class's name, the class unchanged
      breaking   refused  class type parameter: the type \`this\` of a method, which is printed as the class's name, a property of the class retyped
      breaking   refused  function-typed property: constraint changed
      soft-risk  compiles function-typed property: constraint unchanged
      breaking   refused  function-typed property: typed by an unexported alias whose constraint changed
      breaking   refused  type parameter of a declared type: an interface's, constraint changed, the argument printed (the issue's control)
      soft-risk  compiles type parameter of a declared type: an interface's, constraint narrowed, an argument that still fits
      breaking   refused  type parameter of a declared type: an interface's, default changed, the argument printed
      soft-risk  compiles type parameter of a declared type: an alias's, constraint narrowed, an argument that still fits
      breaking   refused  type parameter of a declared type: a method member's own, constraint changed
      soft-risk  compiles type parameter of a declared type: a method member's own, constraint unchanged
      breaking   refused  unexported interface: changed, | undefined
      soft-risk  compiles unexported interface: unchanged, | undefined
      breaking   compiles unexported interface: widened, | undefined
      unreported refused  unexported interface: changed, no change of text
      breaking   refused  unexported object type alias: changed, | undefined
      soft-risk  compiles unexported object type alias: unchanged, | undefined
      breaking   compiles unexported object type alias: widened, | undefined
      unreported refused  unexported object type alias: changed, no change of text
      breaking   refused  unexported union type alias: changed, | undefined
      soft-risk  compiles unexported union type alias: unchanged, | undefined
      breaking   compiles unexported union type alias: widened, | undefined
      breaking   refused  unexported union type alias: changed, no change of text
      breaking   refused  unexported class: changed, | undefined
      breaking   compiles unexported class: unchanged, | undefined
      breaking   compiles unexported class: widened, | undefined
      unreported refused  unexported class: changed, no change of text
      breaking   compiles unexported enum: changed, | undefined
      soft-risk  compiles unexported enum: unchanged, | undefined
      breaking   compiles unexported enum: widened, | undefined
      unreported compiles unexported enum: changed, no change of text
      breaking   refused  unexported member of an unexported namespace: changed, | undefined
      soft-risk  compiles unexported member of an unexported namespace: unchanged, | undefined
      breaking   compiles unexported member of an unexported namespace: widened, | undefined
      unreported refused  unexported member of an unexported namespace: changed, no change of text
      breaking   refused  unexported member of an exported namespace: changed, | undefined
      soft-risk  compiles unexported member of an exported namespace: unchanged, | undefined
      breaking   compiles unexported member of an exported namespace: widened, | undefined
      unreported refused  unexported member of an exported namespace: changed, no change of text
      breaking   refused  unexported interface, reached: under an array, changed
      soft-risk  compiles unexported interface, reached: under an array, unchanged
      breaking   refused  unexported interface, reached: in a union, changed
      soft-risk  compiles unexported interface, reached: in a union, unchanged
      breaking   refused  unexported interface, reached: under Partial<…>, changed
      soft-risk  compiles unexported interface, reached: under Partial<…>, unchanged
      breaking   refused  unexported interface, reached: under Promise<…>, changed
      soft-risk  compiles unexported interface, reached: under Promise<…>, unchanged
      breaking   refused  unexported interface, reached: under Record<string, …>, changed
      soft-risk  compiles unexported interface, reached: under Record<string, …>, unchanged
      breaking   refused  unexported interface, reached: in an object written in place, changed
      soft-risk  compiles unexported interface, reached: in an object written in place, unchanged
      breaking   refused  unexported interface, reached: in a function type, changed
      soft-risk  compiles unexported interface, reached: in a function type, unchanged
      breaking   refused  unexported interface, reached: in a tuple, changed
      soft-risk  compiles unexported interface, reached: in a tuple, unchanged
      breaking   refused  unexported interface, reached: by an indexed access the checker resolves, changed
      soft-risk  compiles unexported interface, reached: by an indexed access the checker resolves, unchanged
      breaking   refused  unexported interface, reached: under an exported generic of the SDK's, changed
      soft-risk  compiles unexported interface, reached: under an exported generic of the SDK's, unchanged
      breaking   refused  unexported interface, reached: under an unexported generic of the SDK's, changed
      soft-risk  compiles unexported interface, reached: under an unexported generic of the SDK's, unchanged
      breaking   refused  unexported interface, reached: an unexported generic of the SDK's that changed itself
      breaking   refused  unexported interface, one level in: a field of an exported interface, changed
      soft-risk  compiles unexported interface, one level in: a field of an exported interface, unchanged
      breaking   refused  unexported interface, one level in: an optional field of an exported interface, changed
      soft-risk  compiles unexported interface, one level in: an optional field of an exported interface, unchanged
      breaking   refused  unexported interface, one level in: a field of an exported object alias, changed
      soft-risk  compiles unexported interface, one level in: a field of an exported object alias, unchanged
      breaking   refused  unexported interface, one level in: an array field of an exported interface, changed
      soft-risk  compiles unexported interface, one level in: an array field of an exported interface, unchanged
      breaking   refused  unexported interface, one level in: the supertype of an exported interface, changed
      soft-risk  compiles unexported interface, one level in: the supertype of an exported interface, unchanged
      breaking   refused  unexported interface, one level in: the argument of a supertype of an exported interface, changed
      soft-risk  compiles unexported interface, one level in: the argument of a supertype of an exported interface, unchanged
      breaking   refused  unexported interface, one level in: an index signature's text, changed
      soft-risk  compiles unexported interface, one level in: an index signature's text, unchanged
      breaking   refused  unexported interface, one level in: an exported union alias, changed
      soft-risk  compiles unexported interface, one level in: an exported union alias, unchanged
      breaking   refused  unexported interface, one level in: an exported alias of an array, changed
      soft-risk  compiles unexported interface, one level in: an exported alias of an array, unchanged
      breaking   refused  unexported interface, one level in: a field of a field, changed
      soft-risk  compiles unexported interface, one level in: a field of a field, unchanged
      breaking   refused  unexported interface, one level in: an unexported type the unexported type names, changed
      soft-risk  compiles unexported interface, one level in: an unexported type the unexported type names, unchanged
      breaking   refused  unexported type, what it names in turn: an unexported supertype that changed
      breaking   refused  unexported type, what it names in turn: an exported type that changed
      soft-risk  compiles unexported type, what it names in turn: an exported type that did not change
      soft-risk  compiles unexported type, what it names in turn: itself (a type that refers to itself), unchanged
      soft-risk  compiles unexported type, what it names in turn: itself, by the type \`this\` of a member, unchanged
      breaking   refused  unexported type, what it names in turn: a variable, by typeof, changed
      soft-risk  compiles unexported type, what it names in turn: a variable, by typeof, unchanged
      soft-risk  compiles unexported type, what it names in turn: formatting and comments only
      breaking   compiles unexported type, what it names in turn: a member of an unexported enum (Kind.A), the enum changed
      breaking   refused  unexported type, what it names in turn: a class written without a name, changed
      breaking   refused  unexported type, what it names in turn: an unexported generic alias over an exported type, the alias changed
      soft-risk  compiles unexported type, what it names in turn: a member of an unexported enum (Kind.A), the enum unchanged
      breaking   compiles unexported type, what it names in turn: a class written without a name, unchanged
      soft-risk  compiles unexported type, what it names in turn: an unexported generic alias over an exported type, the alias unchanged
      breaking   refused  unexported type, what it names in turn: a constant it is read off (typeof Kind)[keyof typeof Kind], the constant changed
      soft-risk  compiles unexported type, what it names in turn: a constant it is read off (typeof Kind)[keyof typeof Kind], the constant unchanged
      breaking   compiles unexported type, what it names in turn: a constant it is read off (typeof Kind)[keyof typeof Kind], the constant widened
      breaking   refused  unexported type, what it names in turn: a variable given what a function returns, the function changed
      breaking   refused  unexported type, what it names in turn: a variable declared with an unexported type, the type changed
      breaking   compiles unexported type, what it names in turn: a variable given what a function returns, the function unchanged
      soft-risk  compiles unexported type, what it names in turn: a variable declared with an unexported type, the type unchanged
      breaking   refused  unexported type, what it names in turn: a class with no name at all, changed
      breaking   compiles unexported type, what it names in turn: a class with no name at all, unchanged
      breaking   refused  unexported type, what it names in turn: an unexported interface named outside ASCII (Größe), changed
      breaking   refused  unexported type, what it names in turn: a type parameter named outside ASCII (Tür), constraint changed
      soft-risk  compiles unexported type, what it names in turn: an unexported interface named outside ASCII (Größe), unchanged
      soft-risk  compiles unexported type, what it names in turn: a type parameter named outside ASCII (Tür), constraint unchanged
      breaking   compiles unexported type, and the export: unexported in the old SDK, exported in the new one, unchanged
      breaking   refused  unexported type, and the export: unexported in the old SDK, exported in the new one, changed
      breaking   refused  unexported type, and the export: exported in the old SDK, unexported in the new one, changed
      breaking   refused  a type of another module of the SDK: imported with import type, not exported by the entry point, changed
      breaking   refused  a type of another module of the SDK: imported under another name, not exported by the entry point, changed
      breaking   refused  a type of another module of the SDK: re-exported by the entry point (control), changed
      breaking   refused  a type of another module of the SDK: exported by the entry point under another name (control), changed
      breaking   refused  a type of another module of the SDK: an unexported type that names one by an import under another name, changed
      breaking   refused  a type of another module of the SDK: an unexported type that names one through a namespace import, changed
      breaking   compiles a type of another module of the SDK: two modules that each keep a type of one name, the other one changed
      soft-risk  compiles a type of another module of the SDK: imported with import type, not exported by the entry point, unchanged
      soft-risk  compiles a type of another module of the SDK: imported under another name, not exported by the entry point, unchanged
      soft-risk  compiles a type of another module of the SDK: re-exported by the entry point (control), unchanged
      soft-risk  compiles a type of another module of the SDK: exported by the entry point under another name (control), unchanged
      breaking   compiles a type of another module of the SDK: an unexported type that names one by an import under another name, unchanged
      breaking   compiles a type of another module of the SDK: an unexported type that names one through a namespace import, unchanged
      soft-risk  compiles a type of another module of the SDK: two modules that each keep a type of one name, the other one unchanged
      breaking   refused  a type of another module of the SDK: a default export under its own name, changed
      soft-risk  compiles control: a global (Date)
      soft-risk  compiles control: a global generic (Map<string, Date>)
      soft-risk  compiles control: another package's type
      soft-risk  compiles control: a type both snapshots declare, unchanged
      soft-risk  compiles control: a type both snapshots declare, an optional field added
      breaking   refused  control: a type both snapshots declare, a field retyped
      soft-risk  compiles control: a primitive widened
      soft-risk  compiles control: a callback whose parameter is named like a variable of the SDK
      soft-risk  compiles control: an exported type and an unexported constant of one name (the type is what the text names)
      breaking   refused  a method's type parameter, reached: directly, changed, | undefined
      soft-risk  compiles a method's type parameter, reached: directly, unchanged, | undefined
      breaking   refused  a method's type parameter, reached: under an array, changed, | null
      soft-risk  compiles a method's type parameter, reached: under an array, unchanged, | undefined
      breaking   refused  a method's type parameter, reached: under a readonly array, changed, | undefined
      soft-risk  compiles a method's type parameter, reached: under a readonly array, unchanged, | null
      breaking   refused  a method's type parameter, reached: in a union, changed, | undefined
      soft-risk  compiles a method's type parameter, reached: in a union, unchanged, | undefined
      breaking   refused  a method's type parameter, reached: under Promise<…>, changed, | null
      soft-risk  compiles a method's type parameter, reached: under Promise<…>, unchanged, | undefined
      breaking   refused  a method's type parameter, reached: under Set<…>, changed, | undefined
      soft-risk  compiles a method's type parameter, reached: under Set<…>, unchanged, | null
      breaking   refused  a method's type parameter, reached: under Record<string, …>, changed, | undefined
      soft-risk  compiles a method's type parameter, reached: under Record<string, …>, unchanged, | undefined
      breaking   refused  a method's type parameter, reached: in an object written in place, changed, | null
      soft-risk  compiles a method's type parameter, reached: in an object written in place, unchanged, | undefined
      breaking   refused  a method's type parameter, reached: in a tuple, changed, | undefined
      soft-risk  compiles a method's type parameter, reached: in a tuple, unchanged, | null
      breaking   compiles a method's type parameter, reached: as the parameter of a function type, changed, | undefined
      soft-risk  compiles a method's type parameter, reached: as the parameter of a function type, unchanged, | undefined
      breaking   refused  a method's type parameter, reached: under an exported generic of the SDK's, changed, | null
      soft-risk  compiles a method's type parameter, reached: under an exported generic of the SDK's, unchanged, | undefined
      breaking   refused  a class's type parameter, reached: directly, changed, | undefined
      soft-risk  compiles a class's type parameter, reached: directly, unchanged, | null
      breaking   refused  a class's type parameter, reached: under an array, changed, | undefined
      soft-risk  compiles a class's type parameter, reached: under an array, unchanged, | undefined
      breaking   refused  a class's type parameter, reached: under a readonly array, changed, | null
      soft-risk  compiles a class's type parameter, reached: under a readonly array, unchanged, | undefined
      breaking   refused  a class's type parameter, reached: in a union, changed, | undefined
      soft-risk  compiles a class's type parameter, reached: in a union, unchanged, | null
      breaking   refused  a class's type parameter, reached: under Promise<…>, changed, | undefined
      soft-risk  compiles a class's type parameter, reached: under Promise<…>, unchanged, | undefined
      breaking   refused  a class's type parameter, reached: under Set<…>, changed, | null
      soft-risk  compiles a class's type parameter, reached: under Set<…>, unchanged, | undefined
      breaking   refused  a class's type parameter, reached: under Record<string, …>, changed, | undefined
      soft-risk  compiles a class's type parameter, reached: under Record<string, …>, unchanged, | null
      breaking   refused  a class's type parameter, reached: in an object written in place, changed, | undefined
      soft-risk  compiles a class's type parameter, reached: in an object written in place, unchanged, | undefined
      breaking   refused  a class's type parameter, reached: in a tuple, changed, | null
      soft-risk  compiles a class's type parameter, reached: in a tuple, unchanged, | undefined
      breaking   refused  a class's type parameter, reached: as the parameter of a function type, changed, | undefined
      soft-risk  compiles a class's type parameter, reached: as the parameter of a function type, unchanged, | null
      breaking   refused  a class's type parameter, reached: under an exported generic of the SDK's, changed, | undefined
      soft-risk  compiles a class's type parameter, reached: under an exported generic of the SDK's, unchanged, | undefined
      breaking   refused  an unexported interface, reached: directly, changed, | null
      soft-risk  compiles an unexported interface, reached: directly, unchanged, | undefined
      breaking   refused  an unexported interface, reached: under an array, changed, | undefined
      soft-risk  compiles an unexported interface, reached: under an array, unchanged, | null
      breaking   refused  an unexported interface, reached: under a readonly array, changed, | undefined
      soft-risk  compiles an unexported interface, reached: under a readonly array, unchanged, | undefined
      breaking   refused  an unexported interface, reached: in a union, changed, | null
      soft-risk  compiles an unexported interface, reached: in a union, unchanged, | undefined
      breaking   refused  an unexported interface, reached: under Promise<…>, changed, | undefined
      soft-risk  compiles an unexported interface, reached: under Promise<…>, unchanged, | null
      breaking   refused  an unexported interface, reached: under Set<…>, changed, | undefined
      soft-risk  compiles an unexported interface, reached: under Set<…>, unchanged, | undefined
      breaking   refused  an unexported interface, reached: under Record<string, …>, changed, | null
      soft-risk  compiles an unexported interface, reached: under Record<string, …>, unchanged, | undefined
      breaking   refused  an unexported interface, reached: in an object written in place, changed, | undefined
      soft-risk  compiles an unexported interface, reached: in an object written in place, unchanged, | null
      breaking   refused  an unexported interface, reached: in a tuple, changed, | undefined
      soft-risk  compiles an unexported interface, reached: in a tuple, unchanged, | undefined
      breaking   refused  an unexported interface, reached: as the parameter of a function type, changed, | null
      soft-risk  compiles an unexported interface, reached: as the parameter of a function type, unchanged, | undefined
      breaking   refused  an unexported interface, reached: under an exported generic of the SDK's, changed, | undefined
      soft-risk  compiles an unexported interface, reached: under an exported generic of the SDK's, unchanged, | null
      breaking   refused  an unexported interface, reached: as a field of an exported interface, changed, | undefined
      soft-risk  compiles an unexported interface, reached: as a field of an exported interface, unchanged, | undefined
      breaking   refused  an unexported interface, reached: as an optional field of an exported object alias, changed, | null
      soft-risk  compiles an unexported interface, reached: as an optional field of an exported object alias, unchanged, | undefined
      breaking   refused  an unexported interface, reached: in the index signature of an exported interface, changed, | undefined
      soft-risk  compiles an unexported interface, reached: in the index signature of an exported interface, unchanged, | null
      breaking   refused  an unexported interface, reached: in an exported union alias, changed, | undefined
      soft-risk  compiles an unexported interface, reached: in an exported union alias, unchanged, | undefined
      breaking   refused  an unexported interface, reached: as the argument of the supertype of an exported interface, changed, | null
      soft-risk  compiles an unexported interface, reached: as the argument of the supertype of an exported interface, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: directly, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: directly, unchanged, | null
      breaking   refused  an unexported union alias, reached: under an array, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: under an array, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: under a readonly array, changed, | null
      soft-risk  compiles an unexported union alias, reached: under a readonly array, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: in a union, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: in a union, unchanged, | null
      breaking   refused  an unexported union alias, reached: under Promise<…>, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: under Promise<…>, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: under Set<…>, changed, | null
      soft-risk  compiles an unexported union alias, reached: under Set<…>, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: under Record<string, …>, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: under Record<string, …>, unchanged, | null
      breaking   refused  an unexported union alias, reached: in an object written in place, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: in an object written in place, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: in a tuple, changed, | null
      soft-risk  compiles an unexported union alias, reached: in a tuple, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: as the parameter of a function type, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: as the parameter of a function type, unchanged, | null
      breaking   refused  an unexported union alias, reached: under an exported generic of the SDK's, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: under an exported generic of the SDK's, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: as a field of an exported interface, changed, | null
      soft-risk  compiles an unexported union alias, reached: as a field of an exported interface, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: as an optional field of an exported object alias, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: as an optional field of an exported object alias, unchanged, | null
      breaking   refused  an unexported union alias, reached: in the index signature of an exported interface, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: in the index signature of an exported interface, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: in an exported union alias, changed, | null
      soft-risk  compiles an unexported union alias, reached: in an exported union alias, unchanged, | undefined
      breaking   refused  an unexported union alias, reached: as the argument of the supertype of an exported interface, changed, | undefined
      soft-risk  compiles an unexported union alias, reached: as the argument of the supertype of an exported interface, unchanged, | null
      breaking   refused  a type read off an unexported constant, reached: directly, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: directly, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: under an array, changed, | null
      soft-risk  compiles a type read off an unexported constant, reached: under an array, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: under a readonly array, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: under a readonly array, unchanged, | null
      breaking   refused  a type read off an unexported constant, reached: in a union, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: in a union, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: under Promise<…>, changed, | null
      soft-risk  compiles a type read off an unexported constant, reached: under Promise<…>, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: under Set<…>, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: under Set<…>, unchanged, | null
      breaking   refused  a type read off an unexported constant, reached: under Record<string, …>, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: under Record<string, …>, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: in an object written in place, changed, | null
      soft-risk  compiles a type read off an unexported constant, reached: in an object written in place, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: in a tuple, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: in a tuple, unchanged, | null
      breaking   refused  a type read off an unexported constant, reached: as the parameter of a function type, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: as the parameter of a function type, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: under an exported generic of the SDK's, changed, | null
      soft-risk  compiles a type read off an unexported constant, reached: under an exported generic of the SDK's, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: as a field of an exported interface, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: as a field of an exported interface, unchanged, | null
      breaking   refused  a type read off an unexported constant, reached: as an optional field of an exported object alias, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: as an optional field of an exported object alias, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: in the index signature of an exported interface, changed, | null
      soft-risk  compiles a type read off an unexported constant, reached: in the index signature of an exported interface, unchanged, | undefined
      breaking   refused  a type read off an unexported constant, reached: in an exported union alias, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: in an exported union alias, unchanged, | null
      breaking   refused  a type read off an unexported constant, reached: as the argument of the supertype of an exported interface, changed, | undefined
      soft-risk  compiles a type read off an unexported constant, reached: as the argument of the supertype of an exported interface, unchanged, | undefined
      breaking   refused  a declaration of the SDK under a global's name: an unexported interface Date, changed
      breaking   refused  a declaration of the SDK under a global's name: an unexported Promise<T> that takes its argument, the argument retyped to a type that takes more
      breaking   refused  a declaration of the SDK under a global's name: another package's type the SDK adds a member to, the member retyped
      soft-risk  compiles a declaration of the SDK under a global's name: an unexported interface Date, unchanged
      soft-risk  compiles a declaration of the SDK under a global's name: an unexported Promise<T> that takes its argument, unchanged
      soft-risk  compiles a declaration of the SDK under a global's name: another package's type the SDK adds a member to, unchanged"
    `);
  });
});
