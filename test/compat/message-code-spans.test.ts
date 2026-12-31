import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validateApproval } from '../../src/compat/approvals.js';
import {
  classifyAddedSymbol,
  classifyFieldMadeOptional,
  classifyFieldRequirednessIncrease,
  classifySymbolChanges,
} from '../../src/compat/classify.js';
import type { ClassifiedChange } from '../../src/compat/classify.js';
import { diffSnapshots, diffSurfaces } from '../../src/compat/differ.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatParameter, CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { nodeHints } from '../../src/compat/language-hints.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import { COMPAT_SCHEMA_VERSION } from '../../src/compat/schema.js';
import type { ApiSurface } from '../../src/compat/types.js';
import { readCodeSpans, textOutsideCodeSpans } from '../utils/read-code-spans.js';

/**
 * #1059: a compat message wrote each symbol, parameter and type between
 * double quotes. A string literal type then read `""dog""`, and GitHub read
 * `Promise<PetKind>` in the summary table as an HTML tag. Each value is now a
 * Markdown code span.
 */

function sym(fqName: string, kind: CompatSymbol['kind'], rest: Partial<CompatSymbol> = {}): CompatSymbol {
  return {
    id: `test:${fqName}`,
    kind,
    fqName,
    displayName: fqName,
    visibility: 'public',
    stability: 'stable',
    sourceKind: 'generated_service_wrapper',
    ...rest,
  };
}

function param(publicName: string, position: number, rest: Partial<CompatParameter> = {}): CompatParameter {
  return {
    publicName,
    position,
    required: true,
    nullable: false,
    hasDefault: false,
    passing: 'positional',
    type: { name: 'string' },
    sensitivity: { order: true, publicName: true, requiredness: true, type: true },
    ...rest,
  };
}

function snapshot(symbols: CompatSymbol[]): CompatSnapshot {
  return {
    schemaVersion: COMPAT_SCHEMA_VERSION,
    source: { extractedAt: '2026-01-01T00:00:00.000Z' },
    policies: getDefaultPolicy('node'),
    symbols,
  };
}

/** A type and one field for each entry of `fields` (a name and a type text). */
function typeOf(name: string, fields: Record<string, string>, kind: CompatSymbol['kind'] = 'alias'): CompatSymbol[] {
  return [
    sym(name, kind),
    ...Object.entries(fields).map(([field, type]) =>
      sym(`${name}.${field}`, 'field', { ownerFqName: name, typeRef: { name: type } }),
    ),
  ];
}

/** An enum and one member for each entry of `members` (a name and a wire value). */
function enumOf(name: string, members: Record<string, string>): CompatSymbol[] {
  return [
    sym(name, 'enum'),
    ...Object.entries(members).map(([member, value]) =>
      sym(`${name}.${member}`, 'enum_member', { ownerFqName: name, value }),
    ),
  ];
}

function callable(fqName: string, returns: string, parameters: CompatParameter[] = []): CompatSymbol {
  return sym(fqName, 'callable', { ownerFqName: fqName.split('.')[0], parameters, returns: { name: returns } });
}

/**
 * What a renderer finds in `text`: each code span is one of `values`, and the
 * text around the spans has no quote and no backtick left.
 */
function expectOnlyCodeSpans(text: string, values: readonly string[]): void {
  const spans = readCodeSpans(text);
  expect(spans.length, text).toBeGreaterThan(0);
  for (const span of spans) expect(values, text).toContain(span);
  expect(textOutsideCodeSpans(text), text).not.toMatch(/["`]/);
}

// ---------------------------------------------------------------------------
// The SDKs of the issue, through the node extractor
// ---------------------------------------------------------------------------

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A TypeScript project with `source` as its `src/index.ts`. */
function writeSdk(source: string): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-1059-'));
  roots.push(root);
  const files: Record<string, string> = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' }, include: ['src'] }),
    'src/index.ts': source,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** `oagen compat-extract` on the two SDKs, then the report of `oagen compat-diff`. */
async function reportOf(oldSource: string, newSource: string): Promise<string> {
  const baseline = apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(oldSource)));
  const candidate = apiSurfaceToSnapshot(await nodeExtractor.extract(writeSdk(newSource)));
  return formatHumanSummary(diffSnapshots(baseline, candidate));
}

/** The time a test that builds two TypeScript programs may take on a loaded machine. */
const PROGRAMS = 120_000;

describe('#1059 the two SDKs of the issue, through the node extractor', () => {
  it(
    'prints each symbol and each type as a code span',
    async () => {
      const report = await reportOf(
        [
          "export type Pet = { kind?: 'dog' | undefined; name: string };",
          "export declare class Pets { getKind(petId: string): Promise<'dog'>; }",
        ].join('\n'),
        [
          "export type PetKind = 'cat' | 'dog';",
          'export type Pet = { kind?: PetKind | undefined; name: string };',
          'export declare class Pets { getKind(petId: string): Promise<PetKind>; }',
        ].join('\n'),
      );
      expect(report).toBe(
        [
          'Compat report:',
          '  2 breaking, 0 soft-risk, 1 additive',
          '',
          '  Breaking:',
          '    [return_type_changed] Pets.getKind — Return type changed for `Pets.getKind` from `Promise<"dog">` to `Promise<PetKind>`',
          '    [field_type_changed] Pet.kind — Type changed for `Pet.kind` from `"dog"` to `PetKind`',
          '',
          '  Additive: 1 new symbol(s)',
        ].join('\n'),
      );
    },
    PROGRAMS,
  );

  it(
    'gives a template literal type a fence of two backticks',
    async () => {
      const report = await reportOf(
        'export type Pet = { tag: string };',
        'export type Pet = { tag: `${string}-dog` };',
      );
      expect(report).toContain(
        '[field_type_changed] Pet.tag — Type changed for `Pet.tag` from `string` to `` `${string}-dog` ``',
      );
    },
    PROGRAMS,
  );
});

// ---------------------------------------------------------------------------
// The SDKs of the issue, as snapshots
// ---------------------------------------------------------------------------

describe('#1059 the two SDKs of the issue', () => {
  const baseline = snapshot([
    sym('Pets', 'service_accessor'),
    callable('Pets.getKind', 'Promise<"dog">', [param('petId', 0)]),
    ...typeOf('Pet', { kind: '"dog"', name: 'string' }),
  ]);
  const candidate = snapshot([
    sym('Pets', 'service_accessor'),
    callable('Pets.getKind', 'Promise<PetKind>', [param('petId', 0)]),
    ...typeOf('Pet', { kind: 'PetKind', name: 'string' }),
    sym('PetKind', 'alias'),
  ]);
  const diff = diffSnapshots(baseline, candidate);

  it('writes the symbol and the two types of each message as code spans', () => {
    expect(diff.changes.filter((change) => change.severity === 'breaking').map((change) => change.message)).toEqual([
      'Return type changed for `Pets.getKind` from `Promise<"dog">` to `Promise<PetKind>`',
      'Type changed for `Pet.kind` from `"dog"` to `PetKind`',
    ]);
  });

  it('prints the report of `compat-diff` with the same messages', () => {
    expect(formatHumanSummary(diff)).toBe(
      [
        'Compat report:',
        '  2 breaking, 0 soft-risk, 1 additive',
        '',
        '  Breaking:',
        '    [return_type_changed] Pets.getKind — Return type changed for `Pets.getKind` from `Promise<"dog">` to `Promise<PetKind>`',
        '    [field_type_changed] Pet.kind — Type changed for `Pet.kind` from `"dog"` to `PetKind`',
        '',
        '  Additive: 1 new symbol(s)',
      ].join('\n'),
    );
  });

  it('keeps `symbol`, `old` and `new` of each change as they were', () => {
    expect(
      diff.changes.map(({ category, symbol, old, new: updated }) => ({ category, symbol, old, new: updated })),
    ).toEqual([
      {
        category: 'return_type_changed',
        symbol: 'Pets.getKind',
        old: { returnType: 'Promise<"dog">' },
        new: { returnType: 'Promise<PetKind>' },
      },
      { category: 'field_type_changed', symbol: 'Pet.kind', old: { type: '"dog"' }, new: { type: 'PetKind' } },
      { category: 'symbol_added', symbol: 'PetKind', old: { symbol: '(absent)' }, new: { symbol: 'PetKind' } },
    ]);
  });

  it('gives a type that holds a backtick a longer fence', () => {
    const retyped = diffSnapshots(
      snapshot(typeOf('Pet', { tag: '`${string}-dog`' })),
      snapshot(typeOf('Pet', { tag: '`${string}-cat` | `${string}-dog`' })),
    );
    expect(retyped.changes.map((change) => change.message)).toEqual([
      'Type changed for `Pet.tag` from `` `${string}-dog` `` to `` `${string}-cat` | `${string}-dog` ``',
    ]);
    expect(readCodeSpans(retyped.changes[0].message)).toEqual([
      'Pet.tag',
      '`${string}-dog`',
      '`${string}-cat` | `${string}-dog`',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Each message of the classifier
// ---------------------------------------------------------------------------

/** The names and the types that the cases below put into a message. */
interface Names {
  type: string;
  otherType: string;
  method: string;
  constructorName: string;
  member: string;
  field: string;
  first: string;
  second: string;
  oldText: string;
  newText: string;
}

const plain: Names = {
  type: 'Pet',
  otherType: 'Animal',
  method: 'Pets.get',
  constructorName: 'new Pet',
  member: 'PetKind.Dog',
  field: 'name',
  first: 'petId',
  second: 'limit',
  oldText: 'Promise<"dog">',
  newText: 'Promise<PetKind>',
};

/** Each case of the classifier: the changes it gives for `names`. */
function classifierCases(names: Names): Record<string, ClassifiedChange[]> {
  const policy = getDefaultPolicy('node');
  const method = (parameters: CompatParameter[], rest: Partial<CompatSymbol> = {}): CompatSymbol =>
    sym('Pets.get', 'callable', { displayName: names.method, parameters, ...rest });
  const construct = (parameters: CompatParameter[]): CompatSymbol =>
    sym('Pet.constructor', 'constructor', { displayName: names.constructorName, parameters });
  const classify = (baseline: CompatSymbol, candidate: CompatSymbol | undefined, hints = policy): ClassifiedChange[] =>
    classifySymbolChanges(baseline, candidate, hints);
  const { first, second } = names;
  const inOrder = (passing: CompatParameter['passing']): CompatParameter[] => [
    param(first, 0, { passing }),
    param(second, 1, { passing }),
  ];
  const swapped = (passing: CompatParameter['passing']): CompatParameter[] => [
    param(second, 0, { passing }),
    param(first, 1, { passing }),
  ];
  const field = (rest: Partial<CompatSymbol> = {}): CompatSymbol =>
    sym(`${names.type}.${names.field}`, 'field', { ownerFqName: names.type, ...rest });
  const type = (name: string): CompatSymbol => sym('Pet', 'alias', { fqName: name, displayName: name });

  return {
    'a removed symbol': classify(type(names.type), undefined),
    'a renamed symbol': classify(type(names.type), type(names.otherType)),
    'a new symbol': [classifyAddedSymbol(type(names.type))],
    'a renamed parameter': classify(method([param(first, 0)]), method([param(second, 0)])),
    'a removed parameter': classify(method([param(first, 0), param(second, 1)]), method([param(first, 0)])),
    'a parameter that became required': classify(
      method([param(first, 0, { required: false })]),
      method([param(first, 0)]),
    ),
    'a retyped parameter': classify(
      method([param(first, 0, { type: { name: names.oldText } })]),
      method([param(first, 0, { type: { name: names.newText } })]),
    ),
    'a moved positional parameter': classify(method(inOrder('positional')), method(swapped('positional'))),
    'a moved named parameter': classify(method(inOrder('named')), method(swapped('named'))),
    'a moved constructor parameter, where the order is public': classify(
      construct(inOrder('positional')),
      construct(swapped('positional')),
      { ...policy, constructorOrderMatters: true },
    ),
    'a moved constructor parameter, where the order is not public': classify(
      construct(inOrder('positional')),
      construct(swapped('positional')),
      { ...policy, constructorOrderMatters: false },
    ),
    'a new required parameter': classify(method([param(first, 0)]), method([param(first, 0), param(second, 1)])),
    'a new optional parameter': classify(
      method([param(first, 0)]),
      method([param(first, 0), param(second, 1, { required: false })]),
    ),
    'a changed return type': classify(
      method([], { returns: { name: names.oldText } }),
      method([], { returns: { name: names.newText } }),
    ),
    'a method that became static': classify(method([], { isStatic: false }), method([], { isStatic: true })),
    'a method that became an instance method': classify(
      method([], { isStatic: true }),
      method([], { isStatic: false }),
    ),
    'a retyped field': classify(
      field({ typeRef: { name: names.oldText } }),
      field({ typeRef: { name: names.newText } }),
    ),
    'a changed enum value': classify(
      sym('PetKind.Dog', 'enum_member', { displayName: names.member, value: names.oldText }),
      sym('PetKind.Dog', 'enum_member', { displayName: names.member, value: names.newText }),
    ),
    'a field that became required': [classifyFieldRequirednessIncrease(field(), field(), names.method)],
    'a new required field': [classifyFieldRequirednessIncrease(field(), undefined, names.method)],
    'a field that became optional': [
      classifyFieldMadeOptional(
        field({ typeRef: { name: names.oldText } }),
        field({ typeRef: { name: names.oldText } }),
        names.method,
      ),
    ],
    'a field with no type that became optional': [classifyFieldMadeOptional(field(), field(), names.method)],
  };
}

describe('#1059 each message of the classifier', () => {
  const messages: Record<string, string[]> = {
    'a removed symbol': ['Symbol `Pet` was removed'],
    'a renamed symbol': ['Symbol renamed from `Pet` to `Animal`'],
    'a new symbol': ['Symbol `Pet` was added'],
    'a renamed parameter': ['Parameter `petId` renamed to `limit` on `Pets.get`'],
    'a removed parameter': ['Parameter `limit` removed from `Pets.get`'],
    'a parameter that became required': ['Parameter `petId` became required on `Pets.get`'],
    'a retyped parameter': ['Parameter type changed for `petId` on `Pets.get`'],
    'a moved positional parameter': [
      'Parameter `petId` moved from position 0 to 1 on `Pets.get`',
      'Parameter `limit` moved from position 1 to 0 on `Pets.get`',
    ],
    'a moved named parameter': [
      'Parameter `petId` reordered on `Pets.get` (named-friendly language)',
      'Parameter `limit` reordered on `Pets.get` (named-friendly language)',
    ],
    'a moved constructor parameter, where the order is public': [
      'Parameter `petId` moved from position 0 to 1 on `new Pet`',
      'Parameter `limit` moved from position 1 to 0 on `new Pet`',
    ],
    'a moved constructor parameter, where the order is not public': [
      'Parameter `petId` reordered on `new Pet` (named-friendly language)',
      'Parameter `limit` reordered on `new Pet` (named-friendly language)',
    ],
    'a new required parameter': ['Required parameter `limit` added to `Pets.get`'],
    'a new optional parameter': ['Optional parameter `limit` added to `Pets.get`'],
    'a changed return type': ['Return type changed for `Pets.get` from `Promise<"dog">` to `Promise<PetKind>`'],
    'a method that became static': ['`Pets.get` changed from instance to static — call sites must migrate'],
    'a method that became an instance method': ['`Pets.get` changed from static to instance — call sites must migrate'],
    'a retyped field': ['Type changed for `Pet.name` from `Promise<"dog">` to `Promise<PetKind>`'],
    'a changed enum value': ['Enum value changed for `PetKind.Dog` from `Promise<"dog">` to `Promise<PetKind>`'],
    'a field that became required': ['Field `name` became required on `Pet`, which callers of `Pets.get` pass in'],
    'a new required field': ['Required field `name` added to `Pet`, which callers of `Pets.get` pass in'],
    'a field that became optional': [
      'Field `name` became optional on `Pet`, which callers read through `Pets.get`: its value (`Promise<"dog">`) may now be missing',
    ],
    'a field with no type that became optional': [
      'Field `name` became optional on `Pet`, which callers read through `Pets.get`: its value may now be missing',
    ],
  };

  const cases = classifierCases(plain);

  it('has an expected message for each case', () => {
    expect(Object.keys(messages)).toEqual(Object.keys(cases));
  });

  it.each(Object.keys(cases))('%s', (name) => {
    expect(cases[name].map((change) => change.message)).toEqual(messages[name]);
  });

  // Each value has a backtick, a quote, a pipe or a space at its end: what a
  // message could not show before, and what a single backtick cannot hold.
  const hard: Names = {
    type: 'Pet`s',
    otherType: '`Animal`',
    method: 'Pets.`get`',
    constructorName: 'new `Pet`',
    member: 'PetKind.``Dog``',
    field: '"name"',
    first: '`pet id`',
    second: 'limit | "max"',
    oldText: '`${string}-dog` | "dog"',
    newText: ' Promise<`${string}-cat`> ',
  };

  it.each(Object.keys(cases))('a renderer reads each value back: %s', (name) => {
    const hardCases = classifierCases(hard);
    const values = [...Object.values(hard), `${hard.type}.${hard.field}`];
    expect(hardCases[name].length).toBe(cases[name].length);
    for (const change of hardCases[name]) expectOnlyCodeSpans(change.message, values);
  });

  it('writes a number and an empty value', () => {
    const member = (value: string | number): CompatSymbol => sym('Order.None', 'enum_member', { value });
    const policy = getDefaultPolicy('node');
    expect(classifySymbolChanges(member(1), member(2), policy).map((change) => change.message)).toEqual([
      'Enum value changed for `Order.None` from `1` to `2`',
    ]);
    // A code span cannot be empty.
    expect(classifySymbolChanges(member(''), member('none'), policy).map((change) => change.message)).toEqual([
      'Enum value changed for `Order.None` from (empty) to `none`',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Each hint of the snapshot differ
// ---------------------------------------------------------------------------

describe('#1059 each hint of the snapshot differ', () => {
  const hintOf = (changes: ClassifiedChange[], category: string, symbol: string): string | undefined =>
    changes.find((change) => change.category === category && change.symbol === symbol)?.remediation;

  it('a renamed type, its members, and the return type and the field that name it', () => {
    const { changes } = diffSnapshots(
      snapshot([
        ...typeOf('ApiKey', { id: 'string', value: 'string' }),
        ...typeOf('Holder', { key: 'ApiKey' }),
        callable('Keys.create', 'ApiKey'),
      ]),
      snapshot([
        ...typeOf('OrgApiKey', { id: 'string', value: 'string' }),
        ...typeOf('Holder', { key: 'OrgApiKey' }),
        callable('Keys.create', 'OrgApiKey'),
      ]),
    );
    expect(hintOf(changes, 'symbol_removed', 'ApiKey')).toBe(
      'Type `ApiKey` appears to have been renamed to `OrgApiKey` — ' +
        'the new type has every field of the old (a non-strict superset). ' +
        'Field accesses and method calls on values of type `OrgApiKey` continue to work; ' +
        'only explicit `ApiKey` type annotations need to migrate. ' +
        'Consider emitting a deprecated alias `type ApiKey = OrgApiKey` in languages that support it.',
    );
    expect(hintOf(changes, 'symbol_removed', 'ApiKey.id')).toBe(
      'Owned by renamed symbol `ApiKey` (now `OrgApiKey`). ' +
        'The same member exists on the new symbol under `OrgApiKey.id`.',
    );
    expect(hintOf(changes, 'return_type_changed', 'Keys.create')).toBe(
      'Return type swap matches recorded rename `ApiKey` → `OrgApiKey`. ' +
        'The underlying field set is preserved (see the rename advisory on `ApiKey`).',
    );
    expect(hintOf(changes, 'field_type_changed', 'Holder.key')).toBe(
      'Field type swap matches recorded rename `ApiKey` → `OrgApiKey`. ' +
        'On-the-wire shape is unchanged (see the rename advisory on `ApiKey`).',
    );
    const values = ['ApiKey', 'OrgApiKey', 'OrgApiKey.id', 'OrgApiKey.value', 'type ApiKey = OrgApiKey'];
    for (const change of changes) {
      if (change.remediation) expectOnlyCodeSpans(change.remediation, values);
    }
  });

  it('a type that a renamed parent names in a field', () => {
    const { changes } = diffSnapshots(
      snapshot([...typeOf('ApiKey', { id: 'string', owner: 'ApiKeyOwner' }), sym('ApiKeyOwner', 'alias')]),
      snapshot([...typeOf('OrgApiKey', { id: 'string', owner: 'OrgApiKeyOwner' }), sym('OrgApiKeyOwner', 'alias')]),
    );
    expect(hintOf(changes, 'symbol_removed', 'ApiKeyOwner')).toBe(
      'Type `ApiKeyOwner` appears to have been renamed to `OrgApiKeyOwner` — ' +
        'inferred transitively because the renamed parent `ApiKey` → `OrgApiKey` ' +
        'has a `owner` field whose type swapped from `ApiKeyOwner` to `OrgApiKeyOwner`. ' +
        'Consider emitting a deprecated alias `type ApiKeyOwner = OrgApiKeyOwner` in languages that support it.',
    );
  });

  it('a renamed enum and its members', () => {
    const { changes } = diffSnapshots(
      snapshot(enumOf('PetsOrder', { Asc: 'asc', Desc: 'desc' })),
      snapshot(enumOf('ToysOrder', { Asc: 'asc', Desc: 'desc' })),
    );
    expect(hintOf(changes, 'symbol_removed', 'PetsOrder')).toBe(
      'Enum `PetsOrder` appears to have been renamed to `ToysOrder` — ' +
        'both enums have identical wire values, so on-the-wire serialization is unchanged. ' +
        "This is typically the emitter's dedup canonical-flip after a new same-shape enum joined the spec. " +
        'Consider emitting a deprecated alias in languages that support it, or pinning the canonical via emitter config.',
    );
    expect(hintOf(changes, 'symbol_removed', 'PetsOrder.Asc')).toBe(
      'Owned by renamed symbol `PetsOrder` (now `ToysOrder`). ' +
        'The same member exists on the new symbol under `ToysOrder.Asc`.',
    );
  });

  it('a new type that keeps each field of the old one', () => {
    const pet = typeOf('Pet', { id: 'string', name: 'string' });
    const { changes } = diffSnapshots(
      snapshot([...pet, callable('Pets.get', 'Pet'), ...typeOf('Holder', { pet: 'Pet' })]),
      snapshot([
        ...pet,
        ...typeOf('PetRecord', { id: 'string', name: 'string', tag: 'string' }),
        callable('Pets.get', 'PetRecord'),
        ...typeOf('Holder', { pet: 'PetRecord' }),
      ]),
    );
    const fork =
      'Schema `PetRecord` looks like `Pet` with additional fields. ' +
      'Consider adding the new fields to `Pet` instead of forking a new schema — ' +
      'forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.';
    expect(hintOf(changes, 'return_type_changed', 'Pets.get')).toBe(fork);
    expect(hintOf(changes, 'field_type_changed', 'Holder.pet')).toBe(fork);
  });
});

// ---------------------------------------------------------------------------
// Each message of the surface differ (`oagen verify`)
// ---------------------------------------------------------------------------

/** The names that the surfaces below put into a message. */
interface SurfaceNames {
  goneClass: string;
  service: string;
  goneMethod: string;
  method: string;
  goneProperty: string;
  property: string;
  goneInterface: string;
  model: string;
  goneField: string;
  field: string;
  goneAlias: string;
  alias: string;
  goneEnum: string;
  enumName: string;
  renamedMember: string;
  newMember: string;
  recasedMember: string;
  artifactMember: string;
  goneMember: string;
  value: string;
  recasedValue: string;
  goneExport: string;
  path: string;
  gonePath: string;
}

const plainSurface: SurfaceNames = {
  goneClass: 'Toys',
  service: 'Pets',
  goneMethod: 'remove',
  method: 'get',
  goneProperty: 'region',
  property: 'tag',
  goneInterface: 'Toy',
  model: 'Pet',
  goneField: 'owner',
  field: 'name',
  goneAlias: 'ToyName',
  alias: 'PetName',
  goneEnum: 'ToyKind',
  enumName: 'PetKind',
  renamedMember: 'Dog',
  newMember: 'Hound',
  recasedMember: 'Cat',
  artifactMember: 'Bird',
  goneMember: 'Fish',
  value: 'dog',
  recasedValue: 'cat',
  goneExport: 'Toy',
  path: 'src/index.ts',
  gonePath: 'src/toys.ts',
};

function surfaces(names: SurfaceNames): [ApiSurface, ApiSurface] {
  const surface = (rest: Partial<ApiSurface>): ApiSurface => ({
    language: 'node',
    extractedFrom: '/test',
    extractedAt: '2026-01-01T00:00:00Z',
    classes: {},
    interfaces: {},
    typeAliases: {},
    enums: {},
    exports: {},
    ...rest,
  });
  const method = (name: string, returnType: string) => [{ name, params: [], returnType, async: true }];
  const property = (name: string, type: string) => ({ name, type, readonly: true });
  const field = (name: string, type: string) => ({ name, type, optional: false });
  const emptyClass = (name: string) => ({ name, methods: {}, properties: {}, constructorParams: [] });

  const baseline = surface({
    classes: {
      [names.goneClass]: emptyClass(names.goneClass),
      [names.service]: {
        ...emptyClass(names.service),
        methods: {
          [names.goneMethod]: method(names.goneMethod, 'Promise<void>'),
          [names.method]: method(names.method, 'Promise<"dog">'),
        },
        properties: {
          [names.goneProperty]: property(names.goneProperty, 'string'),
          [names.property]: property(names.property, '"dog"'),
        },
      },
    },
    interfaces: {
      [names.goneInterface]: { name: names.goneInterface, fields: { sku: field('sku', 'string') }, extends: [] },
      [names.model]: {
        name: names.model,
        fields: {
          [names.goneField]: field(names.goneField, 'string'),
          [names.field]: field(names.field, '"dog"'),
        },
        extends: [],
      },
    },
    typeAliases: {
      [names.goneAlias]: { name: names.goneAlias, value: 'string' },
      [names.alias]: { name: names.alias, value: '"dog"' },
    },
    enums: {
      [names.goneEnum]: { name: names.goneEnum, members: { Ball: 'ball' } },
      [names.enumName]: {
        name: names.enumName,
        members: {
          [names.renamedMember]: names.value,
          [names.recasedMember]: names.recasedValue,
          [names.artifactMember]: names.artifactMember,
          [names.goneMember]: 'fish',
        },
      },
    },
    exports: { [names.path]: [names.model, names.goneExport], [names.gonePath]: [names.goneExport] },
  });
  const candidate = surface({
    classes: {
      [names.service]: {
        ...emptyClass(names.service),
        methods: { [names.method]: method(names.method, 'Promise<PetKind>') },
        properties: { [names.property]: property(names.property, 'PetKind') },
      },
    },
    interfaces: {
      [names.model]: { name: names.model, fields: { [names.field]: field(names.field, 'number') }, extends: [] },
    },
    typeAliases: { [names.alias]: { name: names.alias, value: 'PetKind' } },
    enums: {
      [names.enumName]: {
        name: names.enumName,
        members: { [names.newMember]: names.value, [names.recasedMember]: names.recasedValue.toUpperCase() },
      },
    },
    exports: { [names.path]: [names.model] },
  });
  return [baseline, candidate];
}

describe('#1059 each message of the surface differ', () => {
  it('writes each symbol, value and path as a code span', () => {
    const [baseline, candidate] = surfaces(plainSurface);
    expect(diffSurfaces(baseline, candidate, nodeHints).violations.map((violation) => violation.message)).toEqual([
      'Class `Toys` exists in baseline but not in generated output',
      'Method `Pets.remove` exists in baseline but not in generated output',
      'Signature mismatch for `Pets.get`',
      'Property `Pets.region` exists in baseline but not in generated output',
      'Property type mismatch for `Pets.tag`',
      'Interface `Toy` exists in baseline but not in generated output',
      'Field `Pet.owner` exists in baseline but not in generated output',
      'Field type mismatch for `Pet.name`',
      'Type alias `ToyName` exists in baseline but not in generated output',
      'Type alias value mismatch for `PetName`',
      'Enum `ToyKind` exists in baseline but not in generated output',
      'Enum member name differs for `PetKind.Dog` (value `dog` preserved as `Hound`)',
      'Enum member value case differs for `PetKind.Cat` (baseline `cat` vs candidate `CAT`)',
      'Enum member `PetKind.Bird` appears to be an extraction artifact',
      'Enum member mismatch for `PetKind.Fish`',
      'Export `Toy` from `src/index.ts` not found in generated output',
      'Export `Toy` from `src/toys.ts` not found in generated output',
    ]);
  });

  it('a renderer reads each value back', () => {
    const hard: SurfaceNames = {
      goneClass: 'Toys`',
      service: '`Pets`',
      goneMethod: 're`move',
      method: '"get"',
      goneProperty: 'region | "zone"',
      property: '``tag``',
      goneInterface: '`Toy',
      model: 'Pet<"dog">',
      goneField: '`owner`',
      field: 'na`me',
      goneAlias: 'Toy`Name`',
      alias: '`${string}-name`',
      goneEnum: 'Toy Kind`',
      enumName: 'Pet`Kind',
      renamedMember: '`Dog`',
      newMember: '"Hound"',
      recasedMember: 'Cat`',
      artifactMember: '`Bird',
      goneMember: 'Fi`sh',
      value: '`dog`',
      recasedValue: 'c`at',
      goneExport: '`Toy`',
      path: 'src/`index`.ts',
      gonePath: 'src/"toys".ts',
    };
    const [baseline, candidate] = surfaces(hard);
    const { violations } = diffSurfaces(baseline, candidate, nodeHints);
    expect(violations).toHaveLength(17);
    const dotted = (owner: string, members: string[]): string[] => members.map((member) => `${owner}.${member}`);
    const values = [
      ...Object.values(hard),
      hard.recasedValue.toUpperCase(),
      ...dotted(hard.service, [hard.goneMethod, hard.method, hard.goneProperty, hard.property]),
      ...dotted(hard.model, [hard.goneField, hard.field]),
      ...dotted(hard.enumName, [hard.renamedMember, hard.recasedMember, hard.artifactMember, hard.goneMember]),
    ];
    for (const violation of violations) expectOnlyCodeSpans(violation.message, values);
  });
});

// ---------------------------------------------------------------------------
// The approval that names a wildcard symbol
// ---------------------------------------------------------------------------

describe('#1059 the message for a wildcard approval', () => {
  it.each(['*', 'Pets.*', 'Acme\\Pets::*'])('writes the symbol %j as a code span', (symbol) => {
    const { errors } = validateApproval({ symbol, category: 'symbol_removed', reason: 'A reason.' });
    expect(errors).toEqual([`Approval symbol \`${symbol}\` is too broad — must target a specific symbol`]);
    expect(readCodeSpans(errors[0])).toEqual([symbol]);
  });
});
