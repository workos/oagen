import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffSnapshots } from '../../src/compat/differ.js';
import { registerExtractor } from '../../src/compat/extractor-registry.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { withOneNameForEachSymbolKey } from '../../src/compat/symbol-key-names.js';
import { certainOutputTypes } from '../../src/compat/type-graph.js';
import type { ApiSurface } from '../../src/compat/types.js';
import { runCompatCheck } from '../../src/verify/run-compat-check.js';

/**
 * #904: the node extractor recorded a member that a symbol keys with the name
 * of the type checker, `PetPage.__@asyncIterator@12`. The number is the id of
 * the symbol, and it changes with each declaration that the type checker reads
 * before. An interface added before `PetPage` moved the id, and `compat-diff`
 * reported the member as a breaking `symbol_removed`.
 */

// ---------------------------------------------------------------------------
// SDKs on disk
// ---------------------------------------------------------------------------

const roots: string[] = [];

/** An SDK with one entry point. `libraryKey` gives the program library files that no earlier program has. */
function writeSdk(files: Record<string, string> | string, libraryKey = false): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-904-'));
  roots.push(root);
  const compilerOptions = {
    target: 'ES2022',
    lib: ['ES2022'],
    strict: true,
    ...(libraryKey ? { jsxImportSource: randomUUID() } : {}),
  };
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'pets', version: '1.0.0', types: 'src/index.ts' }),
    'tsconfig.json': JSON.stringify({ compilerOptions, include: ['src'] }),
    ...(typeof files === 'string' ? { 'src/index.ts': files } : files),
  };
  for (const [path, source] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PET = 'export interface Pet { id: string; name: string }\n';
/** A declaration before the others. The type checker reads it first, and each later symbol gets another id. */
const OWNER = 'export interface Owner { name: string; visits: AsyncIterable<Date>; pets: Map<string, Pet> }\n';
const PET_PAGE = `export class PetPage {
  constructor(readonly data: Pet[]) {}
  async *[Symbol.asyncIterator](): AsyncGenerator<Pet> { yield* this.data; }
}
`;

/** Each member name that the surface records, for each type that has members. */
function memberNames(surface: ApiSurface): Record<string, string[]> {
  const names: Record<string, string[]> = {};
  for (const [name, cls] of Object.entries(surface.classes)) {
    names[name] = [...Object.keys(cls.methods), ...Object.keys(cls.properties)];
  }
  for (const [name, iface] of Object.entries(surface.interfaces)) names[name] = Object.keys(iface.fields);
  for (const [name, alias] of Object.entries(surface.typeAliases)) {
    if (alias.fields) names[name] = Object.keys(alias.fields);
  }
  return names;
}

/** The member names of the types that `only` names. */
const namesOf = async (source: Record<string, string> | string, ...only: string[]) => {
  const names = memberNames(await nodeExtractor.extract(writeSdk(source)));
  return Object.fromEntries(only.map((type) => [type, names[type]]));
};

// ---------------------------------------------------------------------------
// The names that the extractor records
// ---------------------------------------------------------------------------

/** The SDKs of the issue and around it: each is extracted alone, and with `OWNER` before it. */
const SDKS: Record<string, string> = {
  'the class of the issue': PET_PAGE,
  'an iterator method': `export class PetList {
  constructor(readonly data: Pet[]) {}
  *[Symbol.iterator](): Generator<Pet> { yield* this.data; }
}
`,
  'the members of an interface': `export interface PetStream {
  [Symbol.asyncIterator](): AsyncIterator<Pet>;
  readonly [Symbol.toStringTag]: string;
}
`,
  'a unique symbol of the SDK': `export const tag: unique symbol = Symbol('tag');
export class Tagged { [tag]: string = 'pet'; }
export interface HasTag { [tag]: string }
`,
  'a property of a class': `export class PetBox {
  readonly [Symbol.toStringTag]: string = 'PetBox';
  constructor(readonly pet: Pet) {}
}
`,
  'a getter': `export class PetBox {
  get [Symbol.toStringTag](): string { return 'PetBox'; }
}
`,
  'a static member': `export class PetBox {
  static [Symbol.hasInstance](value: unknown): boolean { return value !== undefined; }
}
`,
  'a method with two overloads': `export declare class PetList {
  [Symbol.iterator](): Iterator<Pet>;
  [Symbol.iterator](count: number): Iterator<Pet[]>;
}
`,
  'a member from a library class': 'export class PetList extends Array<Pet> {}\n',
  'a constant that holds the key': `const each: typeof Symbol.asyncIterator = Symbol.asyncIterator;
export class PetFeed {
  constructor(readonly data: Pet[]) {}
  async *[each](): AsyncGenerator<Pet> { yield* this.data; }
}
export interface PetSource { readonly [each]: () => AsyncIterator<Pet> }
`,
  'a member of a mapped type': `export const tag: unique symbol = Symbol('tag');
export interface FromRecord extends Record<typeof tag | typeof Symbol.iterator, string> {}
`,
  'a well-known symbol that the SDK adds': `declare global { interface SymbolConstructor { readonly observable: unique symbol } }
export declare class Feed { [Symbol.observable](): void }
`,
  'a symbol of a class and of a namespace': `export class Keys { static readonly tag: unique symbol = Symbol('tag'); }
export namespace Names { export const tag: unique symbol = Symbol('tag'); }
export declare class UsesKeys { [Keys.tag]: number }
export declare class UsesNames { [Names.tag]: number }
`,
  'a string key in brackets': `export declare class Quoted { '[Symbol.iterator]'(): void }
export interface QuotedMembers { '[Symbol.iterator]': string; 'a-b': string; ['c-d']: string; [-1]: string }
export type QuotedAlias = { '[Symbol.iterator]': string };
`,
  'a type alias and an intersection': `export type PetBag = { name: string; [Symbol.iterator](): Iterator<Pet> };
export interface Page { data: Pet[] }
export type AsyncPage = Page & AsyncIterable<Pet>;
`,
};

/** The names with a key in brackets, or with the name of the type checker for a symbol. */
const keyed = (names: Record<string, string[]>): Record<string, string[]> =>
  Object.fromEntries(
    Object.entries(names)
      .map(([type, members]) => [type, members.filter((name) => name.includes('[') || name.includes('__@'))] as const)
      .filter(([, members]) => members.length > 0),
  );

describe('#904 nodeExtractor: the name of a member that a symbol keys', () => {
  const recorded: Record<string, { alone: Record<string, string[]>; afterOwner: Record<string, string[]> }> = {};

  beforeAll(async () => {
    for (const [name, body] of Object.entries(SDKS)) {
      recorded[name] = {
        alone: memberNames(await nodeExtractor.extract(writeSdk(PET + body))),
        // The library files are new for this program, as in a new process: each library symbol gets a new id.
        afterOwner: memberNames(await nodeExtractor.extract(writeSdk(OWNER + PET + body, true))),
      };
    }
  });

  it.each(Object.keys(SDKS))('is the same with a declaration before it: %s', (name) => {
    const { alone, afterOwner } = recorded[name];
    expect({ ...afterOwner, Owner: undefined }).toEqual({ ...alone, Owner: undefined });
  });

  it('is the key in brackets', () => {
    expect(Object.fromEntries(Object.entries(recorded).map(([name, { alone }]) => [name, keyed(alone)])))
      .toMatchInlineSnapshot(`
        {
          "a constant that holds the key": {
            "PetFeed": [
              "[Symbol.asyncIterator]",
            ],
            "PetSource": [
              "[Symbol.asyncIterator]",
            ],
          },
          "a getter": {
            "PetBox": [
              "[Symbol.toStringTag]",
            ],
          },
          "a member from a library class": {
            "PetList": [
              "[Symbol.iterator]",
              "[Symbol.unscopables]",
            ],
          },
          "a member of a mapped type": {
            "FromRecord": [
              "[Symbol.iterator]",
              "[tag]",
            ],
          },
          "a method with two overloads": {
            "PetList": [
              "[Symbol.iterator]",
            ],
          },
          "a property of a class": {
            "PetBox": [
              "[Symbol.toStringTag]",
            ],
          },
          "a static member": {},
          "a string key in brackets": {
            "Quoted": [
              "[Symbol.iterator]",
            ],
            "QuotedAlias": [
              "[Symbol.iterator]",
            ],
            "QuotedMembers": [
              "'[Symbol.iterator]'",
              "['c-d']",
              "[-1]",
              "[Symbol.iterator]",
            ],
          },
          "a symbol of a class and of a namespace": {
            "UsesKeys": [
              "[tag]",
            ],
            "UsesNames": [
              "[tag]",
            ],
          },
          "a type alias and an intersection": {},
          "a unique symbol of the SDK": {
            "HasTag": [
              "[tag]",
            ],
            "Tagged": [
              "[tag]",
            ],
          },
          "a well-known symbol that the SDK adds": {
            "Feed": [
              "[Symbol.observable]",
            ],
          },
          "an iterator method": {
            "PetList": [
              "[Symbol.iterator]",
            ],
          },
          "the class of the issue": {
            "PetPage": [
              "[Symbol.asyncIterator]",
            ],
          },
          "the members of an interface": {
            "PetStream": [
              "[Symbol.asyncIterator]",
              "[Symbol.toStringTag]",
            ],
          },
        }
      `);
  });

  it('holds no id of the type checker', () => {
    for (const { alone, afterOwner } of Object.values(recorded)) {
      for (const names of [...Object.values(alone), ...Object.values(afterOwner)]) {
        expect(names.filter((name) => name.includes('__@'))).toEqual([]);
      }
    }
  });

  it('does not record a static member, and records a getter as a property', async () => {
    const statics = await nodeExtractor.extract(writeSdk(PET + SDKS['a static member']));
    expect(statics.classes.PetBox).toMatchObject({ methods: {}, properties: {} });
    const getter = await nodeExtractor.extract(writeSdk(PET + SDKS['a getter']));
    expect(getter.classes.PetBox.properties).toEqual({
      '[Symbol.toStringTag]': { name: '[Symbol.toStringTag]', type: 'string', readonly: false },
    });
  });

  it('keeps the overloads of a method under the one name', async () => {
    const surface = await nodeExtractor.extract(writeSdk(PET + SDKS['a method with two overloads']));
    expect(surface.classes.PetList.methods['[Symbol.iterator]'].map((method) => [method.name, method.returnType]))
      .toMatchInlineSnapshot(`
        [
          [
            "[Symbol.iterator]",
            "Iterator<Pet, any, any>",
          ],
          [
            "[Symbol.iterator]",
            "Iterator<Pet[], any, any>",
          ],
        ]
      `);
    expect(apiSurfaceToSnapshot(surface).symbols.map((symbol) => symbol.id)).toMatchInlineSnapshot(`
      [
        "class:PetList",
        "method:PetList.[Symbol.iterator]#0",
        "method:PetList.[Symbol.iterator]#1",
        "iface:Pet",
        "field:Pet.id",
        "field:Pet.name",
      ]
    `);
  });

  it('records one member for one key, whatever the source writes', async () => {
    const surface = await nodeExtractor.extract(writeSdk(PET + SDKS['a constant that holds the key']));
    // The interface has one record. Before, it had a second record with the text of the source, `[each]`.
    expect(surface.interfaces.PetSource.fields).toMatchInlineSnapshot(`
      {
        "[Symbol.asyncIterator]": {
          "name": "[Symbol.asyncIterator]",
          "optional": false,
          "type": "() => AsyncIterator<Pet, any, any>",
        },
      }
    `);
    expect(Object.keys(surface.classes.PetFeed.methods)).toEqual(['[Symbol.asyncIterator]']);
  });

  it('records no member for a key of the type `symbol`', async () => {
    // The type checker widens this constant to `symbol`. The class then has an index signature and no member.
    const names = await namesOf(
      `${PET}const each = Symbol.asyncIterator;
export class PetFeed {
  constructor(readonly data: Pet[]) {}
  async *[each](): AsyncGenerator<Pet> { yield* this.data; }
}
`,
      'PetFeed',
    );
    expect(names).toEqual({ PetFeed: ['data'] });
  });

  it('does not take an interface with the name `SymbolConstructor` in a module for the global one', async () => {
    const names = await namesOf(
      `interface SymbolConstructor { readonly iterator: unique symbol }
declare const Mine: SymbolConstructor;
export declare class One { [Mine.iterator](): void }
export declare class Other { [Symbol.iterator](): Iterator<number> }
`,
      'One',
      'Other',
    );
    expect(names).toEqual({ One: ['[iterator]'], Other: ['[Symbol.iterator]'] });
  });

  it('records the names of an interface as the source writes them, for a key that is not a symbol', async () => {
    const surface = await nodeExtractor.extract(writeSdk(PET + SDKS['a string key in brackets']));
    // A string literal in its quotes and a number in its brackets are second records. The differ reads them.
    expect(Object.keys(surface.interfaces.QuotedMembers.fields)).toMatchInlineSnapshot(`
      [
        "'[Symbol.iterator]'",
        "'a-b'",
        "-1",
        "['c-d']",
        "[-1]",
        "[Symbol.iterator]",
        "a-b",
        "c-d",
      ]
    `);
    expect(Object.keys(surface.classes.Quoted.methods)).toEqual(['[Symbol.iterator]']);
    expect(Object.keys(surface.typeAliases.QuotedAlias.fields ?? {})).toEqual(['[Symbol.iterator]']);
  });

  it('takes a string key in brackets for a string key, as before', async () => {
    const snapshot = apiSurfaceToSnapshot(
      await nodeExtractor.extract(
        writeSdk(`${PET}export interface PetEvents { '[Symbol.iterator]': Pet }
export declare class Pets {
  on<K extends keyof PetEvents & string>(event: K, listener: (payload: PetEvents[K]) => void): void;
}
`),
      ),
    );
    const name = snapshot.symbols.find((symbol) => symbol.fqName === 'Pet.name') as CompatSymbol;
    // The quoted record of the interface says that the key is a string. The listener then reads `Pet`.
    expect(certainOutputTypes(snapshot).requiredMember(name)).toBe('Pets.on');
  });

  it('leaves a member that a symbol keys out of the fields of a type alias', async () => {
    const surface = await nodeExtractor.extract(writeSdk(PET + SDKS['a type alias and an intersection']));
    expect(surface.typeAliases.PetBag).toMatchObject({ hasUnlistedMembers: true });
    expect(Object.keys(surface.typeAliases.PetBag.fields ?? {})).toEqual(['name']);
    expect(surface.typeAliases.PetBag).not.toHaveProperty('unlistedMembers');
    expect(surface.typeAliases.AsyncPage).toMatchObject({ hasUnlistedMembers: true });
    expect(Object.keys(surface.typeAliases.AsyncPage.fields ?? {})).toEqual(['data']);
  });

  describe('two members of one type with one name in brackets', () => {
    const TWO_MODULES = {
      'src/a.ts': "export const tag: unique symbol = Symbol('a');\n",
      'src/b.ts': "export const tag: unique symbol = Symbol('b');\n",
      'src/index.ts': `import * as a from './a';
import * as b from './b';
export declare class Both { [a.tag]: number; [b.tag]: string }
export declare class BothMethods { [a.tag](): number; [b.tag](): string }
export interface BothMembers { [a.tag]: number; [b.tag]: string }
export declare class OnlyOne { [a.tag]: number }
export declare class OnePublic { [a.tag]: number; private [b.tag]: string; protected [Symbol.iterator](): void }
`,
    };

    it('take the text of each declaration', async () => {
      const types = ['Both', 'BothMethods', 'BothMembers', 'OnlyOne', 'OnePublic'];
      expect(await namesOf(TWO_MODULES, ...types)).toEqual({
        Both: ['[a.tag]', '[b.tag]'],
        BothMethods: ['[a.tag]', '[b.tag]'],
        BothMembers: ['[a.tag]', '[b.tag]'],
        // A type with one of the two symbols has the name of the symbol.
        OnlyOne: ['[tag]'],
        // A private member is not in the surface, and it does not change the name of a public member.
        OnePublic: ['[tag]'],
      });
    });

    it('keep the name of the type checker when the texts are equal too', async () => {
      const source = `export declare const tag: unique symbol;
export declare class Both { '[Symbol.iterator]'(): void; [Symbol.iterator](): Iterator<number> }
export interface BothMembers { '[tag]': string; [tag]: number }
`;
      const names = await namesOf(source, 'Both', 'BothMembers');
      // Each member has a record: the string key under its name, the symbol under a name that is not stable.
      expect(names.Both).toEqual(['[Symbol.iterator]', expect.stringMatching(/^__@iterator@\d+$/)]);
      expect(names.BothMembers).toEqual(["'[tag]'", '[tag]', expect.stringMatching(/^__@tag@\d+$/)]);
      // The id in that name changes from one program to the next.
      const again = await namesOf(source, 'Both', 'BothMembers');
      expect(again.BothMembers[2]).not.toBe(names.BothMembers[2]);
    });
  });

  it('gives the legacy surface the same names', async () => {
    const [alone, afterOwner] = [
      await nodeExtractor.extract(writeSdk(PET + PET_PAGE)),
      await nodeExtractor.extract(writeSdk(OWNER + PET + PET_PAGE, true)),
    ];
    expect(Object.keys(alone.classes.PetPage.methods)).toEqual(['[Symbol.asyncIterator]']);
    expect(afterOwner.classes.PetPage).toEqual(alone.classes.PetPage);
  });
});

// ---------------------------------------------------------------------------
// The issue, with each extract in a process of its own
// ---------------------------------------------------------------------------

describe('#904 compat-diff: an interface added before a class with a symbol-keyed member', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const cli = (cwd: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((done) => {
      execFile(
        process.execPath,
        [join(root, 'node_modules/tsx/dist/cli.mjs'), join(root, 'src/cli/index.ts'), ...args],
        { cwd, env: { ...process.env, OPENAPI_SPEC_PATH: undefined, DOTENV_CONFIG_PATH: '/dev/null' } },
        (error, stdout, stderr) =>
          done({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr }),
      );
    });

  it('reports the new interface only', async () => {
    const [before, after] = [writeSdk(PET + PET_PAGE), writeSdk(OWNER + PET + PET_PAGE)];
    const config = join(before, 'compat.config.mts');
    writeFileSync(
      config,
      `import { nodeExtractor } from ${JSON.stringify(join(root, 'src/compat/index.ts'))};\n\nexport default { extractors: [nodeExtractor] };\n`,
    );
    for (const sdk of [before, after]) {
      const args = ['--config', config, 'compat-extract', '--lang', 'node', '--sdk-path', sdk, '--output', sdk];
      const extract = await cli(before, ...args);
      expect(extract, extract.stderr).toMatchObject({ code: 0 });
    }
    const file = (sdk: string) => join(sdk, '.oagen-compat-snapshot.json');
    const names = (sdk: string) =>
      (JSON.parse(readFileSync(file(sdk), 'utf8')) as CompatSnapshot).symbols
        .map((symbol) => symbol.fqName)
        .filter((name) => name.startsWith('PetPage.'));
    expect(names(before)).toEqual(['PetPage.constructor', 'PetPage.[Symbol.asyncIterator]', 'PetPage.data']);
    expect(names(after)).toEqual(names(before));

    const diff = await cli(before, 'compat-diff', '--baseline', file(before), '--candidate', file(after));
    expect(diff.stdout).toContain('0 breaking, 0 soft-risk, 4 additive');
    expect(diff.code).toBe(0);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// A snapshot of the extractor before this change
// ---------------------------------------------------------------------------

/** The member names of one type that the older extractor wrote in another way. */
interface OldNames {
  /** The id in the old name of each member: `{ 'PetPage.[Symbol.asyncIterator]': 12 }`. */
  ids: Record<string, number>;
  /** The members of an interface that also keep the record with the text of the source. */
  writtenTwice?: string[];
}

/**
 * The snapshot as the extractor before #904 wrote it: `__@<name>@<id>` for
 * each member in `ids`, and for a property signature of an interface a second
 * record with the name as the source writes it.
 */
function inOldFormat(snapshot: CompatSnapshot, { ids, writtenTwice = [] }: OldNames): CompatSnapshot {
  const symbols = snapshot.symbols.flatMap((symbol) => {
    const id = ids[symbol.fqName];
    if (id === undefined) return [symbol];
    const fqName = oldNameOf(symbol.fqName, id);
    const swap = (text: string) => text.replace(symbol.fqName, () => fqName);
    const old = { ...symbol, id: swap(symbol.id), fqName, displayName: swap(symbol.displayName) };
    return writtenTwice.includes(symbol.fqName) ? [symbol, old] : [old];
  });
  return { ...snapshot, symbols };
}

/** `PetPage.__@asyncIterator@12` for `PetPage.[Symbol.asyncIterator]` and the id 12. */
function oldNameOf(member: string, id: number): string {
  const key = member.slice(member.indexOf('.[') + 1);
  const name = key.slice(key.startsWith('[Symbol.') ? '[Symbol.'.length : 1, -1);
  return `${member.slice(0, member.indexOf('.['))}.__@${name}@${id}`;
}

const without = (snapshot: CompatSnapshot, ...members: string[]): CompatSnapshot => ({
  ...snapshot,
  symbols: snapshot.symbols.filter((symbol) => !members.some((member) => symbol.fqName === member)),
});

/** Each change of a diff as `category symbol`. */
const changesOf = (baseline: CompatSnapshot, candidate: CompatSnapshot): string[] =>
  diffSnapshots(baseline, candidate).changes.map((change) => `${change.category} ${change.symbol}`);

interface OldFormatCase {
  source: string;
  /** The member that a later release removes, as the new extractor names it. */
  member: string;
  /** The same member in a snapshot of the older extractor, and the other members with an old name. */
  old: OldNames;
  /** The name of the member in the report when the baseline has the old format. */
  reportedAs: string;
}

const OLD_FORMAT_CASES: Record<string, OldFormatCase> = {
  'a method of a class': {
    source: PET + PET_PAGE,
    member: 'PetPage.[Symbol.asyncIterator]',
    old: { ids: { 'PetPage.[Symbol.asyncIterator]': 12 } },
    reportedAs: 'PetPage.__@asyncIterator@12',
  },
  'a property of a class': {
    source: PET + SDKS['a property of a class'],
    member: 'PetBox.[Symbol.toStringTag]',
    old: { ids: { 'PetBox.[Symbol.toStringTag]': 12 } },
    reportedAs: 'PetBox.__@toStringTag@12',
  },
  'a method signature of an interface': {
    source: PET + SDKS['the members of an interface'],
    member: 'PetStream.[Symbol.asyncIterator]',
    old: {
      ids: { 'PetStream.[Symbol.asyncIterator]': 12, 'PetStream.[Symbol.toStringTag]': 14 },
      writtenTwice: ['PetStream.[Symbol.toStringTag]'],
    },
    reportedAs: 'PetStream.__@asyncIterator@12',
  },
  // The older extractor recorded this member two times. The two records are one member.
  'a property signature of an interface': {
    source: PET + SDKS['the members of an interface'],
    member: 'PetStream.[Symbol.toStringTag]',
    old: {
      ids: { 'PetStream.[Symbol.asyncIterator]': 12, 'PetStream.[Symbol.toStringTag]': 14 },
      writtenTwice: ['PetStream.[Symbol.toStringTag]'],
    },
    reportedAs: 'PetStream.[Symbol.toStringTag]',
  },
  'a unique symbol of the SDK on a class': {
    source: PET + SDKS['a unique symbol of the SDK'],
    member: 'Tagged.[tag]',
    old: { ids: { 'Tagged.[tag]': 12, 'HasTag.[tag]': 12 }, writtenTwice: ['HasTag.[tag]'] },
    reportedAs: 'Tagged.__@tag@12',
  },
  'a unique symbol of the SDK on an interface': {
    source: PET + SDKS['a unique symbol of the SDK'],
    member: 'HasTag.[tag]',
    old: { ids: { 'Tagged.[tag]': 12, 'HasTag.[tag]': 12 }, writtenTwice: ['HasTag.[tag]'] },
    reportedAs: 'HasTag.[tag]',
  },
  'a member from a library class': {
    source: PET + SDKS['a member from a library class'],
    member: 'PetList.[Symbol.iterator]',
    old: { ids: { 'PetList.[Symbol.iterator]': 20, 'PetList.[Symbol.unscopables]': 22 } },
    reportedAs: 'PetList.__@iterator@20',
  },
  'a member of a mapped type': {
    source: PET + SDKS['a member of a mapped type'],
    member: 'FromRecord.[tag]',
    old: { ids: { 'FromRecord.[tag]': 12, 'FromRecord.[Symbol.iterator]': 14 } },
    reportedAs: 'FromRecord.__@tag@12',
  },
};

/** What a declaration before the others adds to each id, as in the issue: `@12` becomes `@32`. */
const OTHER_PROCESS = 20;

describe('#904 diffSnapshots: a snapshot with the member names of the older extractor', () => {
  const cases: Record<string, { next: CompatSnapshot; old: CompatSnapshot; oldAgain: CompatSnapshot }> = {};

  beforeAll(async () => {
    for (const [name, { source, old }] of Object.entries(OLD_FORMAT_CASES)) {
      const next = apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(source)));
      // A second extract of the older extractor, in another process: each id is another one.
      const otherIds = Object.fromEntries(Object.entries(old.ids).map(([member, id]) => [member, id + OTHER_PROCESS]));
      cases[name] = { next, old: inOldFormat(next, old), oldAgain: inOldFormat(next, { ...old, ids: otherIds }) };
    }
  });

  it.each(Object.keys(OLD_FORMAT_CASES))('writes the old names of the test as the older extractor did: %s', (name) => {
    const { next, old } = cases[name];
    const { member, old: oldNames } = OLD_FORMAT_CASES[name];
    expect(next.symbols.map((symbol) => symbol.fqName)).toContain(member);
    const oldMembers = old.symbols.map((symbol) => symbol.fqName);
    expect(oldMembers.filter((fqName) => fqName.includes('__@'))).toHaveLength(
      next.symbols.filter((symbol) => symbol.fqName in oldNames.ids).length,
    );
    expect(oldMembers.filter((fqName) => fqName.includes('.['))).toEqual(oldNames.writtenTwice ?? []);
  });

  it.each(Object.keys(OLD_FORMAT_CASES))('reports no change for an SDK that did not change: %s', (name) => {
    const { next, old, oldAgain } = cases[name];
    expect(changesOf(old, oldAgain)).toEqual([]);
    expect(changesOf(old, next)).toEqual([]);
    expect(changesOf(next, oldAgain)).toEqual([]);
    expect(changesOf(next, next)).toEqual([]);
  });

  it.each(Object.keys(OLD_FORMAT_CASES))('reports a member that the SDK removed, one time: %s', (name) => {
    const { next, old, oldAgain } = cases[name];
    const { member, old: oldNames, reportedAs } = OLD_FORMAT_CASES[name];
    const removedFromOld = without(oldAgain, member, oldNameOf(member, oldNames.ids[member] + OTHER_PROCESS));
    const removedFromNext = without(next, member);
    expect(changesOf(old, removedFromOld)).toEqual([`symbol_removed ${reportedAs}`]);
    expect(changesOf(old, removedFromNext)).toEqual([`symbol_removed ${reportedAs}`]);
    expect(changesOf(next, removedFromOld)).toEqual([`symbol_removed ${member}`]);
    expect(changesOf(next, removedFromNext)).toEqual([`symbol_removed ${member}`]);
  });

  it('reports the baseline of the issue against a candidate with the new name as additive only', async () => {
    const next = apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(OWNER + PET + PET_PAGE)));
    const { old } = cases['a method of a class'];
    const diff = diffSnapshots(old, next);
    expect(diff.summary).toMatchObject({ breaking: 0, softRisk: 0, additive: 4 });
    expect(diff.changes.map((change) => `${change.category} ${change.symbol}`)).toEqual([
      'symbol_added Owner',
      'symbol_added Owner.name',
      'symbol_added Owner.pets',
      'symbol_added Owner.visits',
    ]);
  });

  it('still reports a change of the member itself', async () => {
    const { old } = cases['a method of a class'];
    const retyped = apiSurfaceToSnapshot(
      await nodeExtractor.extract(
        writeSdk(`${PET}export class PetPage {
  constructor(readonly data: Pet[]) {}
  async *[Symbol.asyncIterator](): AsyncGenerator<string> { yield* this.data.map((pet) => pet.id); }
}
`),
      ),
    );
    expect(changesOf(old, retyped)).toEqual(['return_type_changed PetPage.[Symbol.asyncIterator]']);
    expect(changesOf(old, inOldFormat(retyped, { ids: { 'PetPage.[Symbol.asyncIterator]': 32 } }))).toEqual([
      'return_type_changed PetPage.__@asyncIterator@12',
    ]);
  });

  it('reads a stored surface of the older extractor in `oagen verify`', async () => {
    registerExtractor(nodeExtractor);
    const sdk = writeSdk(PET + PET_PAGE);
    // The file of `--api-surface`, as `oagen extract` wrote it before this change.
    const stored = structuredClone(await nodeExtractor.extract(sdk));
    const { '[Symbol.asyncIterator]': overloads, ...others } = stored.classes.PetPage.methods;
    stored.classes.PetPage.methods = {
      ...others,
      '__@asyncIterator@12': overloads.map((method) => ({ ...method, name: '__@asyncIterator@12' })),
    };
    const check = await runCompatCheck(stored, sdk, 'node');
    expect(check.diff.changes).toEqual([]);
    expect(check.passed).toBe(true);
    expect(check.symbols).toEqual({ compared: 2, preserved: 2 });
  });

  it('pairs each overload of a method with its own', async () => {
    const next = apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(PET + SDKS['a method with two overloads'])));
    const old = inOldFormat(next, { ids: { 'PetList.[Symbol.iterator]': 12 } });
    expect(old.symbols.map((symbol) => symbol.id)).toEqual([
      'class:PetList',
      'method:PetList.__@iterator@12#0',
      'method:PetList.__@iterator@12#1',
      'iface:Pet',
      'field:Pet.id',
      'field:Pet.name',
    ]);
    expect(changesOf(old, next)).toEqual([]);
    expect(changesOf(old, inOldFormat(next, { ids: { 'PetList.[Symbol.iterator]': 32 } }))).toEqual([]);
    const [renamed] = withOneNameForEachSymbolKey(old, next, undefined);
    expect(renamed.symbols.map((symbol) => symbol.id)).toEqual(next.symbols.map((symbol) => symbol.id));
  });

  describe('a name that does not say which member it is', () => {
    const type = (name: string): CompatSymbol => ({
      id: `class:${name}`,
      kind: 'service_accessor',
      fqName: name,
      displayName: name,
      visibility: 'public',
      stability: 'stable',
      sourceKind: 'generated_service_wrapper',
    });
    const method = (owner: string, name: string, returns = 'void'): CompatSymbol => ({
      id: `method:${owner}.${name}`,
      kind: 'callable',
      fqName: `${owner}.${name}`,
      ownerFqName: owner,
      displayName: `${owner}.${name}`,
      visibility: 'public',
      stability: 'stable',
      sourceKind: 'generated_service_wrapper',
      parameters: [],
      returns: { name: returns },
    });
    const field = (owner: string, name: string, typeText = 'string', optional = false): CompatSymbol => ({
      id: `field:${owner}.${name}`,
      kind: 'field',
      fqName: `${owner}.${name}`,
      ownerFqName: owner,
      displayName: `${owner}.${name}`,
      visibility: 'public',
      stability: 'stable',
      sourceKind: 'generated_resource_constructor',
      typeRef: { name: typeText },
      optional,
    });
    const snapshot = (...symbols: CompatSymbol[]): CompatSnapshot => ({
      schemaVersion: '1',
      source: { extractedAt: '2026-01-01T00:00:00.000Z', language: 'node' },
      policies: getDefaultPolicy('node'),
      symbols,
    });

    it('is left as it is when two members of the other snapshot fit', () => {
      // `__@iterator@12` is `Symbol.iterator`, or a symbol of the SDK with the name `iterator`.
      const old = snapshot(type('Local'), method('Local', '__@iterator@12'));
      const next = snapshot(type('Local'), method('Local', '[Symbol.iterator]'), method('Local', '[iterator]'));
      expect(changesOf(old, next)).toEqual([
        'symbol_removed Local.__@iterator@12',
        'symbol_added Local.[Symbol.iterator]',
        'symbol_added Local.[iterator]',
      ]);
    });

    it('is left as it is when the type has two old names with one key', () => {
      const old = snapshot(type('Both'), method('Both', '__@tag@12'), method('Both', '__@tag@14', 'string'));
      const next = snapshot(type('Both'), method('Both', '[tag]'));
      expect(changesOf(old, next)).toEqual([
        'symbol_removed Both.__@tag@12',
        'symbol_removed Both.__@tag@14',
        'symbol_added Both.[tag]',
      ]);
      const oldAgain = snapshot(type('Both'), method('Both', '__@tag@32'), method('Both', '__@tag@34', 'string'));
      expect(changesOf(old, oldAgain).filter((change) => change.startsWith('symbol_removed'))).toHaveLength(2);
    });

    it('is not taken for a string key of a class with the name in brackets', () => {
      // A class has no second record. `[Symbol.iterator]` beside the old name is a string key of its own.
      const old = snapshot(type('Both'), method('Both', '[Symbol.iterator]'), method('Both', '__@iterator@12'));
      const stringKeyOnly = snapshot(type('Both'), method('Both', '[Symbol.iterator]'));
      expect(changesOf(old, stringKeyOnly)).toEqual(['symbol_removed Both.__@iterator@12']);
      // The new extractor keeps the name of the type checker for the symbol of such a type.
      const next = snapshot(type('Both'), method('Both', '[Symbol.iterator]'), method('Both', '__@iterator@32'));
      expect(changesOf(old, next)).toEqual([]);
    });

    it('is not taken for a member of an interface with another type or another optionality', () => {
      const members = (...fields: CompatSymbol[]) => snapshot({ ...type('Events'), kind: 'alias' }, ...fields);
      const old = members(field('Events', '[tag]', 'string'), field('Events', '__@tag@12', 'number'));
      expect(changesOf(old, members(field('Events', '[tag]', 'string')))).toEqual(['symbol_removed Events.__@tag@12']);
      const optional = members(field('Events', '[tag]', 'string', true), field('Events', '__@tag@12', 'string'));
      expect(changesOf(optional, members(field('Events', '[tag]', 'string', true)))).toEqual([
        'symbol_removed Events.__@tag@12',
      ]);
    });

    it('is not taken for a string key of an interface with the same type, which the interface also records in quotes', async () => {
      // `'[tag]': string` beside `[tag]: string`. The interface records the string key two times, as
      // `[tag]` and as `'[tag]'`, and the symbol key with the name of the type checker.
      const source = (members: string) =>
        `export declare const tag: unique symbol;\nexport interface BothMembers { ${members} other: string }\n`;
      const extracted = async (members: string) =>
        apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(source(members))));
      const next = await extracted("'[tag]': string; [tag]: string;");
      const stringKeyOnly = await extracted("'[tag]': string;");
      const symbolKey = next.symbols.map((symbol) => symbol.fqName).find((name) => name.includes('__@')) as string;
      expect(
        next.symbols.filter((symbol) => symbol.ownerFqName === 'BothMembers').map((symbol) => symbol.fqName),
      ).toEqual(["BothMembers.'[tag]'", 'BothMembers.[tag]', symbolKey, 'BothMembers.other']);
      // The same snapshot with the id of another process. The older extractor wrote the same three records.
      const withId = (id: number): CompatSnapshot => ({
        ...next,
        symbols: next.symbols.map((symbol) =>
          symbol.fqName === symbolKey
            ? { ...symbol, id: `field:BothMembers.__@tag@${id}`, fqName: `BothMembers.__@tag@${id}` }
            : symbol,
        ),
      });
      for (const baseline of [withId(12), next]) {
        const removed = baseline === next ? symbolKey : 'BothMembers.__@tag@12';
        expect(changesOf(baseline, stringKeyOnly)).toEqual([`symbol_removed ${removed}`]);
        expect(changesOf(baseline, withId(32))).toEqual([]);
        expect(changesOf(baseline, next)).toEqual([]);
      }
    });

    it.each(["'[tag]'", '"[tag]"', "['[tag]']", '["[tag]"]', "[ '[tag]' ]", '[ "[tag]"  ]', '[`[tag]`]'])(
      'is not taken for a string key that the interface also records as %s',
      (quoted) => {
        const members = (...fields: CompatSymbol[]) => snapshot({ ...type('Events'), kind: 'alias' }, ...fields);
        const stringKey = [field('Events', '[tag]'), field('Events', quoted)];
        expect(changesOf(members(...stringKey, field('Events', '__@tag@12')), members(...stringKey))).toEqual([
          'symbol_removed Events.__@tag@12',
        ]);
        // Without the record in quotes, the two records are the two records of one member.
        expect(
          changesOf(members(field('Events', '[tag]'), field('Events', '__@tag@12')), members(field('Events', '[tag]'))),
        ).toEqual([]);
      },
    );

    it.each([
      ['a computed string key with spaces', "[ '[tag]' ]: string; [tag]: string;", "[ '[tag]' ]: string;"],
      ['a computed string key in a template literal', '[`[tag]`]: string; [tag]: string;', '[`[tag]`]: string;'],
      ['a method with a string key', "'[tag]'(): string; [tag](): string;", "'[tag]'(): string;"],
    ])('reports a symbol key that an interface removes beside %s', async (_label, both, stringKeyOnly) => {
      const source = (members: string) =>
        `export declare const tag: unique symbol;\nexport interface Events { ${members} other: string }\n`;
      const extracted = async (members: string) =>
        apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(source(members))));
      const [next, candidate] = [await extracted(both), await extracted(stringKeyOnly)];
      // The symbol key has the same type as the string key, and the name of the type checker.
      const symbolKey = next.symbols.map((symbol) => symbol.fqName).find((name) => name.includes('__@')) as string;
      expect(symbolKey).toMatch(/^Events\.__@tag@\d+$/);
      expect(changesOf(next, candidate)).toEqual([`symbol_removed ${symbolKey}`]);
      expect(changesOf(next, next)).toEqual([]);
    });

    it('is not taken for a string key that a supertype declares', async () => {
      const source = (members: string) => `export declare const tag: unique symbol;
export interface Base { '[tag]': string }
export interface Events extends Base { ${members} other: string }
`;
      const extracted = async (members: string) =>
        apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(source(members))));
      const [next, candidate] = [await extracted('[tag]: string;'), await extracted('')];
      // `Events` has the string key of `Base` as `[tag]`, with no record in quotes. `Base` has that record.
      const ofEvents = next.symbols.filter((symbol) => symbol.ownerFqName === 'Events').map((symbol) => symbol.fqName);
      const symbolKey = ofEvents.find((name) => name.includes('__@')) as string;
      expect(ofEvents).toEqual(['Events.[tag]', symbolKey, 'Events.other']);
      expect(changesOf(next, candidate)).toEqual([`symbol_removed ${symbolKey}`]);
    });

    it('is not taken for a member with a function type, which can be a method with a string key', () => {
      const members = (...fields: CompatSymbol[]) => snapshot({ ...type('Events'), kind: 'alias' }, ...fields);
      const old = members(field('Events', '[tag]', '() => string'), field('Events', '__@tag@12', '() => string'));
      expect(changesOf(old, members(field('Events', '[tag]', '() => string')))).toEqual([
        'symbol_removed Events.__@tag@12',
      ]);
    });

    it('reports a property signature with a function type one time for a baseline of the older extractor', async () => {
      // The older extractor recorded this property signature two times. The two records have a function
      // type, so they are not read as one member: `[Symbol.iterator]` could be a method with a string key.
      const next = apiSurfaceToSnapshot(
        await nodeExtractor.extract(
          writeSdk(`${PET}export interface PetSource { [Symbol.iterator]: () => Iterator<Pet>; name: string }\n`),
        ),
      );
      const names = { ids: { 'PetSource.[Symbol.iterator]': 12 }, writtenTwice: ['PetSource.[Symbol.iterator]'] };
      const old = inOldFormat(next, names);
      expect(changesOf(old, next)).toEqual(['symbol_removed PetSource.__@iterator@12']);
      // Two snapshots of one extractor are paired by their own names.
      expect(changesOf(old, inOldFormat(next, { ...names, ids: { 'PetSource.[Symbol.iterator]': 32 } }))).toEqual([]);
      expect(changesOf(next, next)).toEqual([]);
    });

    it('does not pair an old name with a string key that the other snapshot writes as a string literal', () => {
      const members = (...fields: CompatSymbol[]) => snapshot({ ...type('Events'), kind: 'alias' }, ...fields);
      const old = members(field('Events', '__@tag@12'));
      // The candidate has no symbol key: `[tag]` and `'[tag]'` are the two records of the string key `'[tag]'`.
      const stringKey = members(field('Events', '[tag]'), field('Events', "'[tag]'"));
      expect(changesOf(old, stringKey)).toEqual([
        'symbol_removed Events.__@tag@12',
        'symbol_added Events.[tag]',
        "symbol_added Events.'[tag]'",
      ]);
      // Without that record, the old name is the member `[tag]`.
      expect(changesOf(old, members(field('Events', '[tag]')))).toEqual([]);
    });

    it('takes a string key with the text of the name in brackets for the symbol key: a limit of the name', async () => {
      // A name does not say what kind of key it is. `'[Symbol.iterator]'` as a string key is recorded
      // as `[Symbol.iterator]`, the name of the symbol key. On one type, the two are recorded apart
      // (see "two members of one type with one name in brackets"). In two snapshots, they are one member.
      const numbers = async (member: string) =>
        apiSurfaceToSnapshot(
          await nodeExtractor.extract(writeSdk(`export declare class Numbers { ${member}(): Iterator<number> }\n`)),
        );
      const [symbolKey, stringKey] = [await numbers('[Symbol.iterator]'), await numbers("'[Symbol.iterator]'")];
      expect(changesOf(symbolKey, stringKey)).toEqual([]);
      const old = inOldFormat(symbolKey, { ids: { 'Numbers.[Symbol.iterator]': 12 } });
      expect(changesOf(old, stringKey)).toEqual([]);
    });

    it('does not change a snapshot without an old name', () => {
      const next = snapshot(type('Quoted'), method('Quoted', '[Symbol.iterator]'), method('Quoted', '__proto__'));
      const result = withOneNameForEachSymbolKey(next, next, { unscopedBaseline: next });
      expect(result[0]).toBe(next);
      expect(result[1]).toBe(next);
      expect(result[2]?.unscopedBaseline).toBe(next);
    });

    it('gives the whole baseline of a scoped diff the same names', () => {
      // `Options.[tag]` is required, and the scope leaves it out of the compared baseline.
      const options = (...fields: CompatSymbol[]) => [
        type('Pets'),
        {
          ...method('Pets', 'list'),
          parameters: [
            {
              publicName: 'options',
              position: 0,
              required: true,
              nullable: false,
              hasDefault: false,
              passing: 'options_object' as const,
              type: { name: 'Options' },
              sensitivity: { order: true, publicName: false, requiredness: true, type: true },
            },
          ],
        },
        { ...type('Options'), id: 'iface:Options', kind: 'alias' as const, extends: [], hasUnlistedMembers: false },
        field('Options', 'limit'),
        ...fields,
      ];
      const whole = snapshot(...options(field('Options', '__@tag@12')));
      const scoped = snapshot(...options());
      const next = snapshot(...options(field('Options', '[tag]')));
      const report = (context?: { unscopedBaseline: CompatSnapshot }) =>
        diffSnapshots(scoped, next, undefined, context).changes.map(
          (change) => `${change.severity} ${change.category} ${change.symbol}`,
        );
      expect(report({ unscopedBaseline: whole })).toEqual(['additive symbol_added Options.[tag]']);
      const oldCandidate = snapshot(...options(field('Options', '__@tag@32')));
      expect(
        diffSnapshots(scoped, oldCandidate, undefined, { unscopedBaseline: whole }).changes.map(
          (change) => `${change.severity} ${change.category} ${change.symbol}`,
        ),
      ).toEqual(['additive symbol_added Options.__@tag@12']);
    });
  });
});
