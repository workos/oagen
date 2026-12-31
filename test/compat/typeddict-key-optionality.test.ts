import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { severityMeetsThreshold } from '../../src/compat/config.js';
import { diffSnapshots } from '../../src/compat/differ.js';
import type { CompatDiffResult } from '../../src/compat/differ.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatSnapshot } from '../../src/compat/ir.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import { declaredTypes, listedMembers } from '../../src/compat/type-graph.js';
import type { ApiSurface, Extractor } from '../../src/compat/types.js';
import { createPythonExtractor, pythonExtractor } from '../../src/compat/extractors/python.js';
import { parsePythonFile } from '../../src/compat/extractors/python-parser.js';

/**
 * #786: #776 made the differ ask one question about a retype of a field that
 * callers supply: does the new type require more than the old type? The
 * answer is "yes" when the snapshot records no optionality. The Python
 * extractor recorded none for a `TypedDict` (#759). It did not read
 * `NotRequired[...]`, `Required[...]` or `total=False`. Thus each fork of a
 * `TypedDict` on such a field was breaking, also a fork that only adds a
 * `NotRequired` key. But `pets.create({'owner': {'name': 'Rex'}})` fits the
 * old SDK and the new SDK.
 *
 * The extractor now records the optionality of each key as the class gives
 * it (PEP 589, PEP 655). The differ did not change. It gives a `TypedDict`
 * the answers that it gives a Pydantic model.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractor
// ---------------------------------------------------------------------------

type Files = Record<string, string>;
const roots: string[] = [];

function writeSdk(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-786-'));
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

const surfaceOf = (files: Files, extractor: Extractor = pythonExtractor): Promise<ApiSurface> =>
  extractor.extract(writeSdk(files));

const snapshotOf = async (files: Files, extractor: Extractor = pythonExtractor): Promise<CompatSnapshot> =>
  apiSurfaceToSnapshot(await surfaceOf(files, extractor));

const exitCode = (diff: CompatDiffResult): number =>
  diff.changes.some((change) => severityMeetsThreshold(change.severity, 'breaking')) ? 1 : 0;

/** The rule that wrote the hint of a change. */
function hintOf(remediation: string | undefined): string {
  if (remediation === undefined) return '';
  const rules: [string, string][] = [
    ['looks like', 'fork hint'],
    ['narrows to a declared subtype', 'declared-subtype hint'],
  ];
  return `, ${rules.find(([needle]) => remediation.includes(needle))?.[1] ?? 'another hint'}`;
}

/** One line for each change, with the classification from `oagen compat-diff`. */
const linesOf = (diff: CompatDiffResult): string[] =>
  diff.changes.map(
    (change) => `[${change.category}] ${change.symbol} (${change.severity}${hintOf(change.remediation)})`,
  );

/** The lines that are not additive, and the exit code. */
const verdict = (diff: CompatDiffResult): { lines: string[]; exit: number } => ({
  lines: linesOf(diff).filter((line) => !line.endsWith('(additive)')),
  exit: exitCode(diff),
});

/** `oagen compat-extract` on both SDKs, then `oagen compat-diff`. */
async function compatDiff(oldFiles: Files, newFiles: Files, extractor: Extractor = pythonExtractor) {
  const baseline = await snapshotOf(oldFiles, extractor);
  const candidate = await snapshotOf(newFiles, extractor);
  const diff = diffSnapshots(baseline, candidate);
  return { baseline, candidate, diff, report: formatHumanSummary(diff), ...verdict(diff) };
}

/** The `optional` that a snapshot records for each key of a type. `undefined`: the snapshot records none. */
const optionality = (snapshot: CompatSnapshot, owner: string): Record<string, boolean | undefined> =>
  Object.fromEntries(
    snapshot.symbols
      .filter((symbol) => symbol.kind === 'field' && symbol.ownerFqName === owner)
      .map((symbol) => [symbol.fqName.slice(owner.length + 1), symbol.optional]),
  );

/** The `extends` that a snapshot records for a type. `'no symbol'`: the snapshot has no such type. */
const supertypes = (snapshot: CompatSnapshot, name: string): unknown =>
  snapshot.symbols.find((symbol) => symbol.kind === 'alias' && symbol.fqName === name)?.extends ?? 'no symbol';

// ---------------------------------------------------------------------------
// Python sources, as the issue has them
// ---------------------------------------------------------------------------

const sdk = (...blocks: string[]): Files => ({ 'pets/__init__.py': `${blocks.join('\n\n\n')}\n` });
const cls = (name: string, bases: string, ...keys: string[]) =>
  `class ${name}(${bases}):\n${keys.length > 0 ? keys.map((key) => `    ${key}`).join('\n') : '    pass'}`;
const METHOD = '\n\n    def show(self) -> str:\n        return ""';
const CREATE = 'class Pets:\n    def create(self, request: CreatePetRequest) -> None:\n        ...';
const GET = 'class Pets:\n    def get(self, pet_id: str) -> CreatePetRequest:\n        ...';
const TYPING = 'from typing import Annotated, NotRequired, ReadOnly, Required, TypedDict';

/** The SDK of the issue: `Owner`, the request that contains it, and the method that takes the request. */
const issueSdk = (owner = 'Owner', fork = '', { imports = TYPING, base = 'TypedDict', service = CREATE } = {}): Files =>
  sdk(
    imports,
    cls('Owner', base, 'name: str'),
    ...(fork === '' ? [] : [fork]),
    cls('CreatePetRequest', base, `owner: ${owner}`),
    service,
  );

/** `CreatePetRequest.owner: Owner` → `OwnerWithCode`. The new SDK declares the fork next to `Owner`. */
const forked = (
  fork: string,
  options: { imports?: string; base?: string; service?: string } = {},
  extractor = pythonExtractor,
) => compatDiff(issueSdk('Owner', '', options), issueSdk('OwnerWithCode', fork, options), extractor);

const FORK = ['[field_type_changed] CreatePetRequest.owner (soft-risk, fork hint)'];
const SUBTYPE = ['[field_type_changed] CreatePetRequest.owner (soft-risk, declared-subtype hint)'];
const BREAKING = ['[field_type_changed] CreatePetRequest.owner (breaking)'];

// ---------------------------------------------------------------------------
// The issue
// ---------------------------------------------------------------------------

describe("#786 the issue's SDKs: a field callers supply, retyped to a new `TypedDict`", () => {
  it('is soft-risk with the fork hint for a fork that only adds a `NotRequired` key, and compat-diff exits 0', async () => {
    const result = await forked(cls('OwnerWithCode', 'TypedDict', 'code: NotRequired[str]', 'name: str'));
    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        0 breaking, 1 soft-risk, 3 additive

        Soft-risk:
          [field_type_changed] CreatePetRequest.owner — Type changed for \`CreatePetRequest.owner\` from \`Owner\` to \`OwnerWithCode\`
            hint: Schema \`OwnerWithCode\` looks like \`Owner\` with additional fields. Consider adding the new fields to \`Owner\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.

        Additive: 3 new symbol(s)"
    `);
    expect(result.exit).toBe(0);
  });

  it("records each key's optionality in the snapshot, and no unknown mark on the surface", async () => {
    const files = issueSdk('OwnerWithCode', cls('OwnerWithCode', 'TypedDict', 'code: NotRequired[str]', 'name: str'));
    expect(optionality(await snapshotOf(files), 'OwnerWithCode')).toEqual({ code: true, name: false });
    const surface = await surfaceOf(files);
    expect(surface.interfaces.Owner.fieldOptionalityUnknown).toBeUndefined();
    expect(surface.interfaces.OwnerWithCode.fieldOptionalityUnknown).toBeUndefined();
  });

  it('is soft-risk with the fork hint for a fork with the same keys', async () => {
    expect(await forked(cls('OwnerWithCode', 'TypedDict', 'name: str'))).toMatchObject({ lines: FORK, exit: 0 });
  });

  it('stays breaking for a fork with a new required key, and compat-diff exits 1', async () => {
    const result = await forked(cls('OwnerWithCode', 'TypedDict', 'code: str', 'name: str'));
    expect(result.report).toMatchInlineSnapshot(`
      "Compat report:
        1 breaking, 0 soft-risk, 3 additive

        Breaking:
          [field_type_changed] CreatePetRequest.owner — Type changed for \`CreatePetRequest.owner\` from \`Owner\` to \`OwnerWithCode\`

        Additive: 3 new symbol(s)"
    `);
    expect(result.exit).toBe(1);
  });

  it("asks the retype as a Pydantic model's is asked", async () => {
    const models = createPythonExtractor({ modelBaseClasses: ['BaseModel'] });
    const model = { imports: 'from pydantic import BaseModel', base: 'BaseModel' };
    const rows: [string, string, string[], number][] = [
      ['code: NotRequired[str]', 'code: str | None = None', FORK, 0],
      ['', '', FORK, 0],
      ['code: str', 'code: str', BREAKING, 1],
    ];
    for (const [key, field, lines, exit] of rows) {
      const keys = (added: string) => [...(added === '' ? [] : [added]), 'name: str'];
      expect(await forked(cls('OwnerWithCode', 'TypedDict', ...keys(key))), key).toMatchObject({ lines, exit });
      expect(await forked(cls('OwnerWithCode', 'BaseModel', ...keys(field)), model), field).toMatchObject({
        lines,
        exit,
      });
      expect(await forked(cls('OwnerWithCode', 'BaseModel', ...keys(field)), model, models), field).toMatchObject({
        lines,
        exit,
      });
    }
  });

  it('leaves the fork on a `TypedDict` a method returns as it was: soft-risk', async () => {
    const fork = cls('OwnerWithCode', 'TypedDict', 'code: NotRequired[str]', 'name: str');
    expect(await forked(fork, { service: GET })).toMatchObject({ lines: FORK, exit: 0 });
  });
});

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

describe('#786 the rule, per class body (PEP 589, PEP 655)', () => {
  it.each<[string, string, string[], number]>([
    [
      'each plain key of a `total=False` class is optional',
      cls('OwnerWithCode', 'TypedDict, total=False', 'code: str', 'name: str'),
      FORK,
      0,
    ],
    [
      '`Required[...]` on a kept key under `total=False`',
      cls('OwnerWithCode', 'TypedDict, total=False', 'code: str', 'name: Required[str]'),
      FORK,
      0,
    ],
    [
      '`Required[...]` on the new key under `total=False`',
      cls('OwnerWithCode', 'TypedDict, total=False', 'code: Required[str]', 'name: str'),
      BREAKING,
      1,
    ],
    [
      '`Annotated[...]` around `NotRequired[...]`',
      cls('OwnerWithCode', 'TypedDict', 'code: Annotated[NotRequired[str], "doc"]', 'name: str'),
      FORK,
      0,
    ],
    [
      '`NotRequired[...]` around `Annotated[...]`',
      cls('OwnerWithCode', 'TypedDict', 'code: NotRequired[Annotated[str, "doc"]]', 'name: str'),
      FORK,
      0,
    ],
    [
      '`ReadOnly[...]` around `NotRequired[...]`',
      cls('OwnerWithCode', 'TypedDict', 'code: ReadOnly[NotRequired[str]]', 'name: str'),
      FORK,
      0,
    ],
    [
      '`ReadOnly[...]` alone is a required key',
      cls('OwnerWithCode', 'TypedDict', 'code: ReadOnly[str]', 'name: str'),
      BREAKING,
      1,
    ],
    ['a quoted annotation', cls('OwnerWithCode', 'TypedDict', 'code: "NotRequired[str]"', 'name: str'), FORK, 0],
    [
      '`NotRequired[...]` below a list says nothing of the key',
      cls('OwnerWithCode', 'TypedDict', 'code: list[NotRequired[str]]', 'name: str'),
      BREAKING,
      1,
    ],
  ])('%s', async (_name, fork, lines, exit) => {
    expect(await forked(fork)).toMatchObject({ lines, exit });
  });

  // What the differ asks of a model (#776), it asks of a root `TypedDict`:
  // through a list and an optional spelling, of a type nested in the two, and
  // of a key that the fork keeps.
  it.each<[string, string[], string[], string[], number, { field?: (owner: string) => string; nested?: string }?]>([
    [
      'through a list, with one more optional key',
      ['name: str'],
      ['name: str', 'code: NotRequired[str]'],
      FORK,
      0,
      { field: (owner) => `list[${owner}]` },
    ],
    [
      'through a list, with one more required key',
      ['name: str'],
      ['name: str', 'code: str'],
      BREAKING,
      1,
      { field: (owner) => `list[${owner}]` },
    ],
    [
      'on a `NotRequired` field, with one more optional key',
      ['name: str'],
      ['name: str', 'code: NotRequired[str]'],
      FORK,
      0,
      { field: (owner) => `NotRequired[${owner}]` },
    ],
    [
      'on a `NotRequired` field, with one more required key',
      ['name: str'],
      ['name: str', 'code: str'],
      BREAKING,
      1,
      { field: (owner) => `NotRequired[${owner}]` },
    ],
    [
      'on a field that can be `None`, with one more optional key',
      ['name: str'],
      ['name: str', 'code: NotRequired[str]'],
      FORK,
      0,
      { field: (owner) => `${owner} | None` },
    ],
    ['a kept key that the fork makes optional', ['name: str'], ['name: NotRequired[str]'], FORK, 0],
    ['a kept key that the fork makes required', ['name: NotRequired[str]'], ['name: str'], BREAKING, 1],
    ['a fork without a key of the old type', ['name: str', 'tag: str'], ['name: str'], BREAKING, 1],
    [
      'a nested type with one more optional key',
      ['name: str', 'home: Home'],
      ['name: str', 'home: HomeWithZip'],
      FORK,
      0,
      { nested: 'zip: NotRequired[str]' },
    ],
    [
      'a nested type with one more required key',
      ['name: str', 'home: Home'],
      ['name: str', 'home: HomeWithZip'],
      BREAKING,
      1,
      { nested: 'zip: str' },
    ],
    [
      'a nested type on a `NotRequired` key, with one more required key',
      ['name: str', 'home: NotRequired[Home]'],
      ['name: str', 'home: NotRequired[HomeWithZip]'],
      BREAKING,
      1,
      { nested: 'zip: str' },
    ],
  ])('asks a fork as it asks a fork of a model: %s', async (_name, oldKeys, forkKeys, lines, exit, options = {}) => {
    const { field = (owner: string) => owner, nested } = options;
    const home = nested === undefined ? [] : [cls('Home', 'TypedDict', 'city: str')];
    const homeWithZip = nested === undefined ? [] : [cls('HomeWithZip', 'TypedDict', 'city: str', nested)];
    const owner = cls('Owner', 'TypedDict', ...oldKeys);
    const request = (type: string) => cls('CreatePetRequest', 'TypedDict', `owner: ${field(type)}`);
    const result = await compatDiff(
      sdk(TYPING, ...home, owner, request('Owner'), CREATE),
      sdk(
        TYPING,
        ...home,
        ...homeWithZip,
        owner,
        cls('OwnerWithCode', 'TypedDict', ...forkKeys),
        request('OwnerWithCode'),
        CREATE,
      ),
    );
    expect(result).toMatchObject({ lines, exit });
  });

  it('reads the forms under the module they are reached through, and under an import alias', async () => {
    const spellings: [string, string, string][] = [
      ['from typing_extensions import NotRequired, TypedDict', 'TypedDict', 'NotRequired'],
      ['import typing', 'typing.TypedDict', 'typing.NotRequired'],
      ['import typing_extensions', 'typing_extensions.TypedDict', 'typing_extensions.NotRequired'],
      ['import typing as t', 't.TypedDict', 't.NotRequired'],
      ['from typing import NotRequired as NR, TypedDict as TD', 'TD', 'NR'],
    ];
    for (const [imports, base, notRequired] of spellings) {
      const fork = cls('OwnerWithCode', base, `code: ${notRequired}[str]`, 'name: str');
      expect(await forked(fork, { imports, base }), imports).toMatchObject({ lines: FORK, exit: 0 });
      const required = cls('OwnerWithCode', base, 'code: str', 'name: str');
      expect(await forked(required, { imports, base }), imports).toMatchObject({ lines: BREAKING, exit: 1 });
    }
  });

  // PEP 589: "Methods are not allowed, since the runtime type of a TypedDict
  // object will always be just dict". Python runs such a class, and its keys
  // are the keys of a `TypedDict`.
  it('reads a `TypedDict` with a method, and one with no key, as the type it is', async () => {
    const surface = await surfaceOf(
      sdk(
        TYPING,
        `${cls('Owner', 'TypedDict', 'name: str', 'tag: NotRequired[str]')}${METHOD}`,
        cls('Empty', 'TypedDict'),
      ),
    );
    expect(Object.keys(surface.classes)).toEqual([]);
    expect(surface.interfaces.Owner).toMatchObject({
      extends: [],
      fields: { name: { optional: false }, tag: { optional: true } },
    });
    expect(surface.interfaces.Empty).toEqual({
      name: 'Empty',
      sourceFile: 'pets/__init__.py',
      fields: {},
      extends: [],
    });
  });

  it.each<[string, string, (name: string) => string]>([
    ['typing.TypedDict', 'import typing', (name) => `typing.${name}`],
    ['typing_extensions.TypedDict', 'import typing_extensions', (name) => `typing_extensions.${name}`],
    ['t.TypedDict', 'import typing as t', (name) => `t.${name}`],
    [
      'a `TD` imported as `TypedDict as TD`',
      'from typing import NotRequired as NotRequired, Required as Required, TypedDict as TD',
      (name) => (name === 'TypedDict' ? 'TD' : name),
    ],
  ])('records for `class A(%s)` what it records for `class A(TypedDict)`', async (_name, imports, form) => {
    const shapes = (spell: (name: string) => string): string[] => [
      cls(
        'A',
        `${spell('TypedDict')}, total=False`,
        'a: str',
        `b: ${spell('Required')}[str]`,
        `c: ${spell('NotRequired')}[str]`,
      ),
      cls('A', spell('TypedDict')),
      `${cls('A', spell('TypedDict'), 'a: str', `b: ${spell('NotRequired')}[str]`)}${METHOD}`,
    ];
    const plain = shapes((name) => name);
    for (const [index, source] of shapes(form).entries()) {
      const spelled = await surfaceOf(sdk(imports, source));
      const direct = await surfaceOf(sdk(TYPING, plain[index]));
      // The type texts stay as the source has them. The other parts of the record are the same.
      const record = (surface: ApiSurface) => ({
        classes: Object.keys(surface.classes),
        extends: surface.interfaces.A?.extends,
        unknown: surface.interfaces.A?.fieldOptionalityUnknown,
        optional: Object.fromEntries(
          Object.entries(surface.interfaces.A?.fields ?? {}).map(([key, field]) => [key, field.optional]),
        ),
      });
      expect(record(spelled), source).toEqual(record(direct));
      expect(spelled.interfaces.A, source).toBeDefined();
    }
  });

  it('keeps `NotRequired[...]` and `Required[...]` in the type text, as written', async () => {
    const surface = await surfaceOf(
      sdk(
        TYPING,
        cls(
          'Owner',
          'TypedDict, total=False',
          'code: NotRequired[str]',
          'name: Required[str]',
          'tag: Annotated[NotRequired[str], "doc"]',
        ),
      ),
    );
    expect(surface.interfaces.Owner.fields).toEqual({
      code: { name: 'code', type: 'NotRequired[str]', optional: true },
      name: { name: 'name', type: 'Required[str]', optional: false },
      tag: { name: 'tag', type: 'Annotated[NotRequired[str], "doc"]', optional: true },
    });
  });

  it('keeps the unknown mark only for a `total` that is no literal, and for that type only', async () => {
    const files = sdk(
      TYPING,
      'FLAG = False\nOPTIONS = {"total": False}',
      cls('Flagged', 'TypedDict, total=FLAG', 'a: str', 'b: NotRequired[str]'),
      cls('Splatted', 'TypedDict, **OPTIONS', 'a: str'),
      cls('Stated', 'TypedDict, total=(False)', 'a: str'),
      cls('Owner', 'TypedDict', 'name: str'),
    );
    const surface = await surfaceOf(files);
    const marked = Object.fromEntries(
      Object.entries(surface.interfaces).map(([name, type]) => [name, type.fieldOptionalityUnknown]),
    );
    expect(marked).toEqual({ Flagged: true, Owner: undefined, Splatted: true, Stated: undefined });
    const snapshot = await snapshotOf(files);
    expect(optionality(snapshot, 'Flagged')).toEqual({ a: undefined, b: undefined });
    expect(optionality(snapshot, 'Splatted')).toEqual({ a: undefined });
    expect(optionality(snapshot, 'Stated')).toEqual({ a: true });
    expect(optionality(snapshot, 'Owner')).toEqual({ name: false });
    // A fork of a type whose keys have no optionality stays breaking (#776).
    const fork = cls('OwnerWithCode', 'TypedDict, total=FLAG', 'code: str', 'name: str');
    expect(await forked(`FLAG = False\n\n\n${fork}`)).toMatchObject({ lines: BREAKING, exit: 1 });
  });

  it('reads a generic `TypedDict` as a root class: `Generic[T]` and a PEP 695 parameter list give no key', async () => {
    const snapshot = await snapshotOf(
      sdk(
        'from typing import Generic, NotRequired, Required, TypedDict, TypeVar\n\nT = TypeVar("T")',
        cls('Box', 'TypedDict, Generic[T]', 'value: T', 'note: NotRequired[T]'),
        'class Page[U](TypedDict, total=False):\n    items: Required[list[U]]\n    cursor: str',
      ),
    );
    expect(optionality(snapshot, 'Box')).toEqual({ note: true, value: false });
    expect(optionality(snapshot, 'Page')).toEqual({ cursor: true, items: false });
  });

  it('reads a `TypedDict` as one where `modelBaseClasses` lists it, and moves no model', async () => {
    const listed = createPythonExtractor({ modelBaseClasses: ['TypedDict', 'BaseModel'] });
    const files = sdk(
      'from typing import NotRequired, TypedDict\n\nfrom pydantic import BaseModel',
      cls('Owner', 'TypedDict, total=False', 'name: str', 'tag: NotRequired[str]'),
      cls('OwnerWithCode', 'Owner', 'code: NotRequired[str]', 'kind: str'),
      cls('Pet', 'BaseModel', 'id: str', 'nickname: str | None = None'),
      cls('Kennel', 'Pet', 'pets: list[Pet]'),
    );
    const surface = await surfaceOf(files, listed);
    expect(Object.keys(surface.classes)).toEqual([]);
    expect(Object.fromEntries(Object.entries(surface.interfaces).map(([name, type]) => [name, type.extends]))).toEqual({
      Kennel: ['Pet'],
      Owner: [],
      OwnerWithCode: ['Owner'],
      Pet: [],
    });
    const snapshot = apiSurfaceToSnapshot(surface);
    expect(optionality(snapshot, 'Owner')).toEqual({ name: true, tag: true });
    // The models did not change: a field is optional when it has a default.
    expect(optionality(snapshot, 'Pet')).toEqual({ id: false, nickname: true });
    expect(optionality(snapshot, 'Kennel')).toEqual({ pets: false });
    // A class that extends `Owner` is a model for that configuration, as it
    // was before: the model branch reads it, and a key has no default.
    expect(optionality(snapshot, 'OwnerWithCode')).toEqual({ code: false, kind: false });
    // The three forks of the issue with that configuration.
    const only = createPythonExtractor({ modelBaseClasses: ['TypedDict'] });
    expect(
      await forked(cls('OwnerWithCode', 'TypedDict', 'code: NotRequired[str]', 'name: str'), {}, only),
    ).toMatchObject({ lines: FORK, exit: 0 });
    expect(await forked(cls('OwnerWithCode', 'TypedDict', 'name: str'), {}, only)).toMatchObject({
      lines: FORK,
      exit: 0,
    });
    expect(await forked(cls('OwnerWithCode', 'TypedDict', 'code: str', 'name: str'), {}, only)).toMatchObject({
      lines: BREAKING,
      exit: 1,
    });
  });

  it('leaves `bases` as the parser read them, and records the name of each base and `total` beside them', () => {
    const root = writeSdk(
      sdk(
        'import typing\nfrom typing import NotRequired as NR, TypedDict as TD',
        cls(
          'A',
          'TD, Box[int], typing.Generic[T], models.Owner, *others, total=False, **options',
          'a: NR[str]',
          'b: "typing.Required[str]"',
          'c: str = "x"',
        ),
        cls('B', 'A'),
      ),
    );
    const [a, b] = parsePythonFile(join(root, 'pets/__init__.py'), root).classes;
    expect(a.bases).toEqual(['TD', 'models.Owner']);
    expect(a.baseNames).toEqual(['TypedDict', 'Box', 'Generic', 'Owner', undefined]);
    expect(a.total).toBe(false);
    expect(a.fields).toEqual([
      { name: 'a', type: 'NR[str]', hasDefault: false, required: false },
      { name: 'b', type: '"typing.Required[str]"', hasDefault: false, required: true },
      { name: 'c', type: 'str', hasDefault: true },
    ]);
    expect(b).toMatchObject({ bases: ['A'], baseNames: ['A'], fields: [] });
    expect('total' in b).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// A class that extends a different `TypedDict` class
// ---------------------------------------------------------------------------

/**
 * A class that extends a different `TypedDict` class gets keys from that
 * class. To give them to the differ, the record needs `extends`. The differ
 * reads `extends` as a declared supertype, which is correct for a model: a
 * caller builds a model by its name. A type checker accepts a `TypedDict` by
 * its keys, as it accepts a TypeScript type. For TypeScript, the differ keeps
 * a parameter retyped to a supertype (`RetryOptions` → `BaseOptions`)
 * breaking, because a caller that passes a literal with `maxRetries` gets
 * TS2353. With `extends` on a `TypedDict`, the same retype is soft-risk.
 *
 * Thus such a class keeps the record that it had before: the unknown mark and
 * `extends: []`, or no type. Each test here gives the same result before and
 * after #786.
 */
describe('#786 a class that extends a different `TypedDict` class keeps its record', () => {
  const models = createPythonExtractor({ modelBaseClasses: ['BaseModel'] });
  const model = { imports: 'from pydantic import BaseModel', base: 'BaseModel' };

  it('keeps the unknown mark and `extends: []`, so the differ lists no keys for it', async () => {
    const files = sdk(
      TYPING,
      cls('Parent', 'TypedDict, total=False', 'a: Required[str]', 'b: int'),
      cls('Child', 'Parent', 'c: NotRequired[str]', 'd: str'),
      cls('Grandchild', 'Child, total=False', 'e: str'),
      cls('Again', 'Parent, TypedDict, total=False', 'f: str'),
    );
    const surface = await surfaceOf(files);
    const marked = Object.fromEntries(
      Object.entries(surface.interfaces).map(([name, type]) => [name, type.fieldOptionalityUnknown]),
    );
    expect(marked).toEqual({ Again: true, Child: true, Grandchild: true, Parent: undefined });
    const snapshot = apiSurfaceToSnapshot(surface);
    // The root class is read: Python gives `a` required and `b` optional.
    expect(optionality(snapshot, 'Parent')).toEqual({ a: false, b: true });
    expect(optionality(snapshot, 'Child')).toEqual({ c: undefined, d: undefined });
    expect(optionality(snapshot, 'Grandchild')).toEqual({ e: undefined });
    expect(optionality(snapshot, 'Again')).toEqual({ f: undefined });
    const types = declaredTypes(snapshot);
    for (const name of ['Child', 'Grandchild', 'Again']) {
      expect(supertypes(snapshot, name), name).toEqual([]);
      expect(listedMembers(types, name), name).toBeUndefined();
    }
    expect([...listedMembers(types, 'Parent')!.keys()].sort()).toEqual(['a', 'b']);
  });

  it('records no type for a subclass with no key, and a class for a subclass with a method', async () => {
    const surface = await surfaceOf(
      sdk(
        TYPING,
        cls('Owner', 'TypedDict', 'name: str'),
        cls('Named', 'Owner'),
        `${cls('Shown', 'Owner', 'tag: str')}${METHOD}`,
      ),
    );
    expect(Object.keys(surface.interfaces)).toEqual(['Owner']);
    expect(Object.keys(surface.classes)).toEqual(['Shown']);
  });

  it('reads a base with a module prefix, an alias or type arguments as it did: no `TypedDict`', async () => {
    const files: Files = {
      'pets/models.py': `from typing import TypedDict\n\n\n${cls('Owner', 'TypedDict', 'name: str')}\n`,
      'pets/__init__.py': [
        'from typing import Generic, NotRequired, TypedDict, TypeVar\n\nfrom . import models\nfrom .models import Owner as BaseOwner\nfrom elsewhere import Remote\n\nT = TypeVar("T")',
        cls('Qualified', 'models.Owner', 'a: NotRequired[str]'),
        cls('Aliased', 'BaseOwner', 'a: NotRequired[str]'),
        cls('Box', 'TypedDict, Generic[T]', 'value: T'),
        cls('IntBox', 'Box[int]', 'more: NotRequired[int]'),
        cls('Mixed', 'Remote, TypedDict', 'a: NotRequired[str]'),
        '',
      ].join('\n\n\n'),
    };
    const surface = await surfaceOf(files);
    const record = (name: string) => ({
      unknown: surface.interfaces[name].fieldOptionalityUnknown,
      extends: surface.interfaces[name].extends,
      optional: Object.values(surface.interfaces[name].fields).map((field) => field.optional),
    });
    // Each of these keys is optional for Python. The record is the record
    // from before: a plain class with a field that has no default.
    expect(record('Qualified')).toEqual({ unknown: undefined, extends: [], optional: [false] });
    expect(record('Aliased')).toEqual({ unknown: undefined, extends: [], optional: [false] });
    expect(record('IntBox')).toEqual({ unknown: undefined, extends: [], optional: [false] });
    // `TypedDict` by its plain name beside a second base: the unknown mark.
    expect(record('Mixed')).toEqual({ unknown: true, extends: [], optional: [false] });
    // The root classes are read.
    expect(record('Box')).toEqual({ unknown: undefined, extends: [], optional: [false] });
    expect(record('Owner')).toEqual({ unknown: undefined, extends: [], optional: [false] });
  });

  // `Generic` is the base of `typing` only when the SDK declares no class
  // with that name. Here the SDK declares one, and it gives the key `id`.
  describe('a base named `Generic` that the SDK declares', () => {
    const GENERIC = cls('Generic', 'TypedDict', 'id: str');

    it('keeps the unknown mark for a class that extends it beside `TypedDict`', async () => {
      const files = sdk(TYPING, GENERIC, cls('OwnerWithCode', 'Generic, TypedDict', 'name: str'));
      const surface = await surfaceOf(files);
      expect(surface.interfaces.OwnerWithCode).toMatchObject({ fieldOptionalityUnknown: true, extends: [] });
      // The class with the name `Generic` is a root class itself.
      expect(surface.interfaces.Generic.fieldOptionalityUnknown).toBeUndefined();
      const snapshot = apiSurfaceToSnapshot(surface);
      expect(optionality(snapshot, 'Generic')).toEqual({ id: false });
      expect(optionality(snapshot, 'OwnerWithCode')).toEqual({ name: undefined });
      expect(listedMembers(declaredTypes(snapshot), 'OwnerWithCode')).toBeUndefined();
    });

    // A caller of the old SDK passes `{'name': 'Rex'}`, which has no `id`.
    it.each<[string, string]>([
      ['before `TypedDict`', 'Generic, TypedDict'],
      ['after `TypedDict`', 'TypedDict, Generic'],
      ['with a module prefix on `TypedDict`', 'Generic, typing.TypedDict'],
    ])('keeps the fork breaking on a field callers supply: `Generic` %s', async (_name, bases) => {
      const fork = `${GENERIC}\n\n\n${cls('OwnerWithCode', bases, 'name: str')}`;
      const imports = `import typing\n${TYPING}`;
      expect(await forked(fork, { imports })).toMatchObject({ lines: BREAKING, exit: 1 });
    });

    it('keeps the mark for `Generic[T]` too, because the source does not tell which `Generic` the base is', async () => {
      const surface = await surfaceOf({
        'pets/models.py': `from typing import TypedDict\n\n\n${GENERIC}\n`,
        'pets/__init__.py': `from typing import Generic, TypedDict, TypeVar\n\nT = TypeVar("T")\n\n\n${cls('Box', 'TypedDict, Generic[T]', 'value: T')}\n`,
      });
      expect(surface.interfaces.Box).toMatchObject({ fieldOptionalityUnknown: true, extends: [] });
    });

    it('reads `Generic[T]` as the `typing` base when the SDK declares no such class', async () => {
      const surface = await surfaceOf(
        sdk(
          'from typing import Generic, TypedDict, TypeVar\n\nT = TypeVar("T")',
          cls('Box', 'TypedDict, Generic[T]', 'value: T'),
        ),
      );
      expect(surface.interfaces.Box.fieldOptionalityUnknown).toBeUndefined();
      expect(optionality(apiSurfaceToSnapshot(surface), 'Box')).toEqual({ value: false });
    });
  });

  // A type checker accepts the caller of the first row, and the same fork of
  // a Pydantic model is soft-risk (#776).
  it('keeps a fork that extends the old type breaking on a field callers supply', async () => {
    expect(await forked(cls('OwnerWithCode', 'Owner', 'code: NotRequired[str]'))).toMatchObject({
      lines: BREAKING,
      exit: 1,
    });
    expect(await forked(cls('OwnerWithCode', 'Owner', 'code: str'))).toMatchObject({ lines: BREAKING, exit: 1 });
    const coded = `${cls('Coded', 'TypedDict, total=False', 'code: str')}\n\n\n${cls('OwnerWithCode', 'Coded', 'name: str')}`;
    expect(await forked(coded)).toMatchObject({ lines: BREAKING, exit: 1 });
    const twin = cls('OwnerWithCode', 'Owner', 'code: str | None = None');
    expect(await forked(twin, model, models)).toMatchObject({ lines: SUBTYPE, exit: 0 });
  });

  const OPTIONS = [
    cls('BaseOptions', 'TypedDict', 'timeout: int'),
    cls('RetryOptions', 'BaseOptions', 'max_retries: int'),
  ];
  const taking = (type: string) =>
    `class Pets:\n    def get(self, pet_id: str, options: ${type}) -> None:\n        ...`;
  const giving = (type: string) => `class Pets:\n    def get(self, pet_id: str) -> ${type}:\n        ...`;

  // The first row is the reason. A caller that passes a literal with
  // `max_retries` gets an "extra key" error from a type checker.
  it.each<[string, string, string, string]>([
    [
      'a parameter retyped to the base class',
      taking('RetryOptions'),
      taking('BaseOptions'),
      '[parameter_type_narrowed] Pets.get (breaking)',
    ],
    [
      'a parameter retyped to the subclass',
      taking('BaseOptions'),
      taking('RetryOptions'),
      '[parameter_type_narrowed] Pets.get (breaking)',
    ],
    [
      'a return retyped to the subclass',
      giving('BaseOptions'),
      giving('RetryOptions'),
      '[return_type_changed] Pets.get (breaking)',
    ],
    [
      'a return retyped to the base class',
      giving('RetryOptions'),
      giving('BaseOptions'),
      '[return_type_changed] Pets.get (breaking)',
    ],
  ])('keeps %s breaking', async (_name, before, after, line) => {
    const result = await compatDiff(sdk(TYPING, ...OPTIONS, before), sdk(TYPING, ...OPTIONS, after));
    expect(result).toMatchObject({ lines: [line], exit: 1 });
  });

  // Python requires each of these keys from a caller that builds a
  // `RetryOptions`. The differ did not report them before #786, and it does
  // not report them now.
  it('keeps a required key additive when a supplied subclass or its base gets it', async () => {
    const service = taking('RetryOptions');
    const grown = [cls('BaseOptions', 'TypedDict', 'timeout: int', 'region: str'), OPTIONS[1]];
    const onBase = await compatDiff(sdk(TYPING, ...OPTIONS, service), sdk(TYPING, ...grown, service));
    expect(linesOf(onBase.diff)).toEqual(['[symbol_added] BaseOptions.region (additive)']);
    const wider = [OPTIONS[0], cls('RetryOptions', 'BaseOptions', 'max_retries: int', 'region: str')];
    const onSubclass = await compatDiff(sdk(TYPING, ...OPTIONS, service), sdk(TYPING, ...wider, service));
    expect(linesOf(onSubclass.diff)).toEqual(['[symbol_added] RetryOptions.region (additive)']);
  });
});

// ---------------------------------------------------------------------------
// The oracle: the answers of Python
// ---------------------------------------------------------------------------

/**
 * Python tells which keys of a class-syntax `TypedDict` are required:
 * `cls.__required_keys__` and `cls.__optional_keys__`. The fixture file
 * holds the answers of `python3 -I` for each class that these tests
 * generate, and the Python version. Thus the tests do not run Python.
 *
 *  - `key`: for `class K(TypedDict<total>): k: <annotation>`, one letter for
 *    each `total` (no `total`, `total=True`, `total=False`). `r`: the key is
 *    required. `o`: the key is optional. `x`: Python rejects the class.
 *  - `classes`: for a module, by its id, each class with its required keys
 *    and its optional keys. The lists include the inherited keys.
 *
 * PEP 655: "An item marked with Required[] will always appear in the
 * __required_keys__ for its enclosing TypedDict. Similarly an item marked
 * with NotRequired[] will always appear in __optional_keys__."
 *
 * The Python documentation tells that the two attributes can be incorrect
 * for an annotation that Python does not evaluate: a string, and each
 * annotation after `from __future__ import annotations`. A type checker
 * reads such an annotation as it reads the same text without the quotes.
 * For those spellings, and for `typing_extensions`, the fixture holds the
 * answer of Python for the plain spelling.
 */
const PYTHON_SAYS = JSON.parse(
  readFileSync(resolve(import.meta.dirname, 'fixtures/python-typeddict-keys.json'), 'utf8'),
) as { python: string; key: Record<string, string>; classes: Record<string, Record<string, [string[], string[]]>> };

const TOTALS = ['', ', total=True', ', total=False'];
const WRAPPERS = ['Required', 'NotRequired', 'ReadOnly', 'Annotated'];
const NAMES = ['Annotated', 'NotRequired', 'ReadOnly', 'Required', 'TypedDict'];

/** All sequences of wrappers, outer wrapper first, with a length of `depth` or less. */
function chains(depth: number): string[][] {
  let level: string[][] = [[]];
  const all: string[][] = [[]];
  for (let i = 0; i < depth; i++) {
    level = level.flatMap((chain) => WRAPPERS.map((wrapper) => [...chain, wrapper]));
    all.push(...level);
  }
  return all;
}

interface Spelling {
  name: string;
  imports: string;
  /** The spelling of a name of `typing`. */
  form: (name: string) => string;
  /** The text around the full annotation. */
  around?: (text: string) => string;
  /** The inner type. */
  innermost?: string;
}

const multiline = (text: string): string => {
  const open = text.indexOf('[');
  if (open < 0) return `(\n        ${text}  # the type\n    )`;
  return `${text.slice(0, open + 1)}\n        ${text.slice(open + 1, -1)}  # the type\n    ]`;
};
const FROM_TYPING = `from typing import ${NAMES.join(', ')}`;
const PLAIN: Spelling = { name: 'plain', imports: FROM_TYPING, form: (name) => name };
const SPELLINGS: Spelling[] = [
  { name: 'typing.NotRequired', imports: 'import typing', form: (name) => `typing.${name}` },
  { name: 't.NotRequired', imports: 'import typing as t', form: (name) => `t.${name}` },
  {
    name: 'typing_extensions.NotRequired',
    imports: 'import typing_extensions',
    form: (name) => `typing_extensions.${name}`,
  },
  {
    name: 'from typing_extensions',
    imports: `from typing_extensions import ${NAMES.join(', ')}`,
    form: (name) => name,
  },
  {
    name: 'an import alias',
    imports: 'from typing import Annotated as An, NotRequired as NR, ReadOnly as RO, Required as Req, TypedDict as TD',
    form: (name) => ({ Annotated: 'An', NotRequired: 'NR', ReadOnly: 'RO', Required: 'Req', TypedDict: 'TD' })[name]!,
  },
  { name: 'the annotation quoted', imports: FROM_TYPING, form: (name) => name, around: (text) => `'${text}'` },
  { name: 'the innermost type quoted', imports: FROM_TYPING, form: (name) => name, innermost: '"str"' },
  {
    name: 'from __future__ import annotations',
    imports: `from __future__ import annotations\n\n${FROM_TYPING}`,
    form: (name) => name,
  },
  { name: 'in parentheses', imports: FROM_TYPING, form: (name) => name, around: (text) => `(${text})` },
  { name: 'over several lines, with a comment', imports: FROM_TYPING, form: (name) => name, around: multiline },
];

const annotationOf = (chain: string[], spelling: Spelling): string => {
  let text = spelling.innermost ?? 'str';
  for (const wrapper of [...chain].reverse()) {
    text = wrapper === 'Annotated' ? `${spelling.form(wrapper)}[${text}, "doc"]` : `${spelling.form(wrapper)}[${text}]`;
  }
  return (spelling.around ?? ((same: string) => same))(text);
};

/**
 * Extracts one module that has a class `K<row>_<total>` for each annotation
 * and each `total`. Each class has one key, `k`. Returns the number of keys
 * that Python builds, and each row where the `optional` of the snapshot is
 * not the answer of Python. `recordedAs` is the annotation that the fixture
 * holds the answer for.
 */
async function keysAgainstPython(
  imports: string,
  typedDict: string,
  rows: { annotation: string; recordedAs: string }[],
) {
  const classes = rows.flatMap((row, index) =>
    TOTALS.map((total, t) => `class K${index}_${t}(${typedDict}${total}):\n    k: ${row.annotation}`),
  );
  const snapshot = await snapshotOf(sdk(imports, ...classes));
  const disagreements: string[] = [];
  let compared = 0;
  for (const [index, row] of rows.entries()) {
    const letters = PYTHON_SAYS.key[row.recordedAs];
    if (letters === undefined) {
      disagreements.push(`${row.recordedAs}: no recorded answer`);
      continue;
    }
    for (const t of TOTALS.keys()) {
      if (letters[t] === 'x') continue;
      compared++;
      const optional = optionality(snapshot, `K${index}_${t}`).k;
      if (optional !== (letters[t] === 'o')) {
        disagreements.push(`${row.annotation} under "${TOTALS[t]}": optional ${optional}, Python says ${letters[t]}`);
      }
    }
  }
  return { compared, disagreements };
}

/**
 * Extracts a module and compares each class with the answer of Python. It
 * compares each key of the class body, and the keys that the differ lists
 * for the class (`listedMembers`). `marked` lists the classes that must keep
 * the unknown mark: each key has no `optional`, and the differ lists no
 * keys. `asBefore` lists the classes that this change does not read as a
 * `TypedDict`; the function does not compare them.
 */
async function classesAgainstPython(
  id: string,
  files: Files,
  expected: { marked?: string[]; asBefore?: string[] } = {},
) {
  const says = PYTHON_SAYS.classes[id];
  if (says === undefined) return [`${id}: no recorded answer`];
  const snapshot = await snapshotOf(files);
  const types = declaredTypes(snapshot);
  const disagreements: string[] = [];
  for (const [name, [required, optional]] of Object.entries(says)) {
    if (expected.asBefore?.includes(name)) continue;
    if (supertypes(snapshot, name) === 'no symbol') {
      disagreements.push(`${id}: ${name} is not recorded as a type`);
      continue;
    }
    const marked = expected.marked?.includes(name) ?? false;
    for (const [key, recorded] of Object.entries(optionality(snapshot, name))) {
      const answer = marked ? undefined : optional.includes(key);
      if (recorded !== answer) disagreements.push(`${id}: ${name}.${key} is optional ${recorded}, expected ${answer}`);
    }
    const listed = listedMembers(types, name);
    if (marked) {
      if (listed !== undefined) disagreements.push(`${id}: the differ lists keys for ${name}, and none was expected`);
      continue;
    }
    const read = listed && [
      [...listed]
        .filter(([, member]) => !member.optional)
        .map(([key]) => key)
        .sort(),
      [...listed]
        .filter(([, member]) => member.optional)
        .map(([key]) => key)
        .sort(),
    ];
    if (JSON.stringify(read) !== JSON.stringify([required, optional])) {
      disagreements.push(
        `${id}: ${name} lists ${JSON.stringify(read)}, Python says ${JSON.stringify([required, optional])}`,
      );
    }
  }
  return disagreements;
}

describe(`#786 the oracle: \`__required_keys__\` and \`__optional_keys__\`, as Python ${PYTHON_SAYS.python} gives them`, () => {
  it('agrees on every nesting of `Required`, `NotRequired`, `ReadOnly` and `Annotated`, three deep, under every `total`', async () => {
    const rows = chains(3).map((chain) => ({
      annotation: annotationOf(chain, PLAIN),
      recordedAs: annotationOf(chain, PLAIN),
    }));
    expect(rows).toHaveLength(85);
    expect(await keysAgainstPython(PLAIN.imports, 'TypedDict', rows)).toEqual({ compared: 255, disagreements: [] });
  });

  it.each(SPELLINGS.map((spelling) => [spelling.name, spelling] as const))(
    'agrees on every nesting two deep, spelled: %s',
    async (_name, spelling) => {
      const rows = chains(2).map((chain) => ({
        annotation: annotationOf(chain, spelling),
        recordedAs: annotationOf(chain, PLAIN),
      }));
      expect(await keysAgainstPython(spelling.imports, spelling.form('TypedDict'), rows)).toEqual({
        compared: 63,
        disagreements: [],
      });
    },
  );

  it('reads a form only where it stands around the type of the key', async () => {
    const annotations = [
      // A form below a type, in a union or as metadata tells nothing about the key.
      'list[NotRequired[str]]',
      'list[Required[str]]',
      'dict[str, NotRequired[int]]',
      'tuple[NotRequired[str], ...]',
      'NotRequired[str] | None',
      'Required[str] | None',
      'Optional[NotRequired[str]]',
      'Union[NotRequired[str], None]',
      'Annotated[str, NotRequired]',
      'Annotated[str, NotRequired[int]]',
      'Annotated[list[NotRequired[str]], "doc"]',
      'ReadOnly[list[NotRequired[str]]]',
      'Literal["NotRequired[str]"]',
      // With two arguments or with no argument, the name is not a form.
      'NotRequired[str, int]',
      'NotRequired',
      'Required',
      // A form around a type that is not a plain name.
      'NotRequired[Optional[str]]',
      'Required[str | None]',
      'NotRequired [ str ]',
      // The extractor reads a forward reference as its content.
      'Annotated["NotRequired[str]", "doc"]',
      'NotRequired["Annotated[str, 1]"]',
      '"""NotRequired[str]"""',
      '" NotRequired[ str ] "',
      'r"NotRequired[str]"',
      'u"NotRequired[str]"',
      // Not a forward reference: a string with a different prefix, an escape or two parts.
      'f"NotRequired[str]"',
      'b"NotRequired[str]"',
      '"NotRequired[\\x73tr]"',
      '"NotRequired[" "str]"',
    ];
    const imports =
      'from typing import Annotated, Literal, NotRequired, Optional, ReadOnly, Required, TypedDict, Union';
    const rows = annotations.map((annotation) => ({ annotation, recordedAs: annotation }));
    // Python rejects the two bare forms, for each `total`.
    expect(await keysAgainstPython(imports, 'TypedDict', rows)).toEqual({ compared: 29 * 3 - 6, disagreements: [] });
  });

  const KEYS = ['    plain: str', '    needed: Required[str]', '    spare: NotRequired[str]'].join('\n');
  const totalModule = (argument: string, before = ''): Files => ({
    'pets/__init__.py': `from typing import NotRequired, Required, TypedDict\n\n${before}\nclass K(TypedDict${argument}):\n${KEYS}\n`,
  });

  it.each<[string, string]>([
    ['total.parenthesized-false', ', total=(False)'],
    ['total.parenthesized-true', ', total=(True)'],
    ['total.trailing-comma', ', total=False,'],
    ['total.spaces', ' , total = False'],
    ['total.newlines-and-comment', ',  # the base\n    total=False,  # every key may be left out\n'],
    ['total.other-keyword-first', ''],
  ])('agrees on a `total` that is a literal: %s', async (id, argument) => {
    expect(await classesAgainstPython(id, totalModule(argument))).toEqual([]);
  });

  // Python runs each of these classes. The source does not tell the value of
  // `total`, so the keys have no `optional` and the differ lists no keys.
  it.each<[string, string, string?]>([
    ['total.no-literal.name', ', total=FLAG', 'FLAG = False\n'],
    ['total.no-literal.not-true', ', total=not True'],
    ['total.no-literal.call', ', total=bool(0)'],
    ['total.no-literal.zero', ', total=0'],
    ['total.no-literal.one', ', total=1'],
    ['total.no-literal.keyword-splat', ', **OPTIONS', 'OPTIONS = {"total": False}\n'],
  ])('keeps the unknown mark for a `total` that is no literal: %s', async (id, argument, before) => {
    expect(await classesAgainstPython(id, totalModule(argument, before), { marked: ['K'] })).toEqual([]);
  });

  const HEAD = 'from typing import Generic, NotRequired, ReadOnly, Required, TypedDict, TypeVar';
  const body = (...keys: string[]) => (keys.length > 0 ? keys.map((key) => `    ${key}`).join('\n') : '    pass');

  // `Child` and `Grandchild` extend a different `TypedDict` class, so they
  // keep the unknown mark. `Parent` is a root class in each module.
  it('agrees on the root class of two levels of inheritance, for each mix of `total`, and keeps the mark below it', async () => {
    const TOTAL_NAMES = ['unstated', 'true', 'false'];
    const REDECLARED: [string, string[]][] = [
      ['none', []],
      ['plain', ['shared: str']],
      ['required', ['shared: Required[str]']],
      ['notrequired', ['shared: NotRequired[str]']],
    ];
    const disagreements: string[] = [];
    let modules = 0;
    for (const [p, parentTotal] of TOTALS.entries()) {
      for (const [c, childTotal] of TOTALS.entries()) {
        for (const [g, grandTotal] of TOTALS.entries()) {
          for (const [redeclaredName, redeclared] of REDECLARED) {
            const source = [
              HEAD,
              '',
              '',
              `class Parent(TypedDict${parentTotal}):`,
              body('p_plain: str', 'p_needed: Required[str]', 'p_spare: NotRequired[str]', 'shared: str'),
              '',
              '',
              `class Child(Parent${childTotal}):`,
              body('c_plain: str', 'c_needed: Required[str]', 'c_spare: NotRequired[str]', ...redeclared),
              '',
              '',
              `class Grandchild(Child${grandTotal}):`,
              body('g_plain: str', ...redeclared.map((key) => key.replace('shared', 'p_plain'))),
              '',
            ].join('\n');
            modules++;
            const id = `inherited.${TOTAL_NAMES[p]}.${TOTAL_NAMES[c]}.${TOTAL_NAMES[g]}.shared-${redeclaredName}`;
            const marked = ['Child', 'Grandchild'];
            disagreements.push(...(await classesAgainstPython(id, { 'pets/__init__.py': source }, { marked })));
          }
        }
      }
    }
    expect({ modules, disagreements }).toEqual({ modules: 108, disagreements: [] });
  });

  const shape = (...classes: string[]): Files => ({
    'pets/__init__.py': `${HEAD}\n\nT = TypeVar("T")\n\n\n${classes.join('\n\n\n')}\n`,
  });
  const withMethod = (source: string) => `${source}\n\n    def show(self) -> str:\n        return ""`;

  it.each<[string, Files, { marked?: string[]; asBefore?: string[] }?]>([
    ['inherited.no-key-at-all', shape(cls('A', 'TypedDict'))],
    [
      'inherited.declared-twice-in-one-body',
      shape(cls('A', 'TypedDict', 'a: str', 'a: NotRequired[str]', 'b: NotRequired[str]', 'b: str')),
    ],
    // A default value in the source does not make a key optional.
    ['inherited.a-default', shape(cls('A', 'TypedDict', 'a: str = "x"', 'b: NotRequired[str] = "y"'))],
    ['inherited.parenthesized-base', shape(cls('A', '(TypedDict)', 'a: NotRequired[str]', 'b: str'))],
    [
      'inherited.readonly-keys',
      shape(
        cls(
          'A',
          'TypedDict, total=False',
          'a: ReadOnly[str]',
          'b: ReadOnly[Required[str]]',
          'c: Required[ReadOnly[str]]',
        ),
      ),
    ],
    [
      'inherited.generic-pep695',
      shape(`class Box[U](TypedDict, total=False):\n${body('value: Required[U]', 'note: U')}`),
    ],
    // The classes below a root class keep the unknown mark.
    [
      'inherited.no-key-total-false',
      shape(cls('A', 'TypedDict, total=False'), cls('B', 'A', 'b: str')),
      { marked: ['B'] },
    ],
    [
      'inherited.two-bases',
      shape(
        cls('A', 'TypedDict', 'a: str'),
        cls('B', 'TypedDict, total=False', 'b: str'),
        cls('C', 'A, B', 'c: NotRequired[str]'),
      ),
      { marked: ['C'] },
    ],
    [
      'inherited.diamond',
      shape(
        cls('A', 'TypedDict', 'a: str'),
        cls('B', 'A, total=False', 'b: str'),
        cls('C', 'A', 'c: str'),
        cls('D', 'B, C', 'd: NotRequired[str]'),
      ),
      { marked: ['B', 'C', 'D'] },
    ],
    [
      'inherited.two-bases-disagree-redeclared',
      shape(
        cls('A', 'TypedDict', 'a: str'),
        cls('B', 'TypedDict, total=False', 'a: str'),
        cls('C', 'A, B', 'a: NotRequired[str]'),
      ),
      { marked: ['C'] },
    ],
    [
      'inherited.typeddict-named-again',
      shape(cls('A', 'TypedDict', 'a: str'), cls('B', 'A, TypedDict, total=False', 'b: str')),
      { marked: ['B'] },
    ],
    [
      'inherited.subclass-of-no-literal-total',
      shape(
        `FLAG = False\n\n\n${cls('A', 'TypedDict, total=FLAG', 'a: str')}`,
        cls('B', 'A', 'b: NotRequired[str]', 'c: str'),
      ),
      { marked: ['A', 'B'] },
    ],
    [
      'inherited.readonly-redeclared',
      shape(cls('A', 'TypedDict', 'a: ReadOnly[str]'), cls('B', 'A', 'a: NotRequired[str]'), cls('C', 'B', 'c: str')),
      { marked: ['B', 'C'] },
    ],
    // A subclass with no key and a subclass with a method have no type, as
    // before. A subclass of `Box[int]` is a plain class, as before.
    [
      'inherited.no-key-in-the-middle',
      shape(cls('A', 'TypedDict', 'a: str'), cls('B', 'A'), cls('C', 'B, total=False', 'c: str')),
      { asBefore: ['B'], marked: ['C'] },
    ],
    [
      'inherited.two-bases-disagree',
      shape(cls('A', 'TypedDict', 'a: str'), cls('B', 'TypedDict, total=False', 'a: str'), cls('C', 'A, B')),
      { asBefore: ['C'] },
    ],
    [
      'inherited.two-bases-disagree-other-order',
      shape(cls('A', 'TypedDict', 'a: str'), cls('B', 'TypedDict, total=False', 'a: str'), cls('C', 'B, A')),
      { asBefore: ['C'] },
    ],
    [
      'inherited.a-method',
      shape(withMethod(cls('A', 'TypedDict', 'a: str')), withMethod(cls('B', 'A, total=False', 'b: str'))),
      { asBefore: ['B'] },
    ],
    [
      'inherited.generic',
      shape(
        cls('Box', 'TypedDict, Generic[T]', 'value: T', 'note: NotRequired[T]'),
        cls('IntBox', 'Box[int]', 'more: NotRequired[int]', 'count: int'),
      ),
      { asBefore: ['IntBox'] },
    ],
    [
      'inherited.generic-total-false',
      shape(
        cls('Box', 'TypedDict, Generic[T], total=False', 'value: Required[T]', 'note: T'),
        cls('IntBox', 'Box[int], total=False', 'more: int'),
      ),
      { asBefore: ['IntBox'] },
    ],
  ])('agrees on %s', async (id, files, expected) => {
    expect(await classesAgainstPython(id, files, expected)).toEqual([]);
  });

  // Python needs the package to run these modules. The fixture holds the
  // answer of Python for the same two classes in one module. The class with
  // the base of a different module is a plain class, as before.
  it.each<[string, string, string]>([
    ['inherited.sdk-base.module-qualified', 'from typing import NotRequired\n\nfrom . import models', 'models.Owner'],
    [
      'inherited.sdk-base.import-alias',
      'from typing import NotRequired\n\nfrom .models import Owner as BaseOwner',
      'BaseOwner',
    ],
    [
      'inherited.sdk-base.module-alias',
      'from typing import NotRequired\n\nfrom . import models as m',
      'm.Owner, total=True',
    ],
  ])('agrees on the root class of a package with two modules: %s', async (id, imports, bases) => {
    const files: Files = {
      'pets/models.py': `from typing import NotRequired, TypedDict\n\n\n${cls('Owner', 'TypedDict, total=False', 'name: str', 'tag: NotRequired[str]')}\n`,
      'pets/__init__.py': `${imports}\n\n\n${cls('OwnerWithCode', bases, 'code: NotRequired[str]', 'kind: str')}\n`,
    };
    expect(await classesAgainstPython(id, files, { asBefore: ['OwnerWithCode'] })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A key changed in place
// ---------------------------------------------------------------------------

describe('#786 a key of one `TypedDict` changed in place', () => {
  const inPlace = (before: string[], after: string[], { service = CREATE, bases = 'TypedDict' } = {}) =>
    compatDiff(
      sdk(TYPING, cls('Owner', bases, ...before), cls('CreatePetRequest', 'TypedDict', 'owner: Owner'), service),
      sdk(TYPING, cls('Owner', bases, ...after), cls('CreatePetRequest', 'TypedDict', 'owner: Owner'), service),
    );

  // The Expected of #750: "gaining a required `ownerId` is breaking … An
  // optional field added stays additive." #759 kept a plain key additive
  // because the optionality was unknown.
  it.each<[string, string, string]>([
    ['a plain key of a class with no `total=False`', 'code: str', 'TypedDict'],
    ['a `Required` key of a `total=False` class', 'code: Required[str]', 'TypedDict, total=False'],
  ])(
    'reports a required key added to a `TypedDict` callers supply as newly required: %s',
    async (_name, key, bases) => {
      expect(await inPlace(['name: str'], [key, 'name: str'], { bases })).toMatchObject({
        lines: ['[field_requiredness_increased] Owner.code (breaking)'],
        exit: 1,
      });
    },
  );

  it.each<[string, string[], string[], { service?: string; bases?: string }?]>([
    ['a `NotRequired` key', ['name: str'], ['code: NotRequired[str]', 'name: str']],
    [
      'a plain key of a `total=False` class',
      ['name: str'],
      ['code: str', 'name: str'],
      { bases: 'TypedDict, total=False' },
    ],
    ['a plain key of a `TypedDict` that is only returned', ['name: str'], ['code: str', 'name: str'], { service: GET }],
  ])('keeps %s added as additive', async (_name, before, after, options) => {
    const result = await inPlace(before, after, options);
    expect(linesOf(result.diff)).toEqual(['[symbol_added] Owner.code (additive)']);
    expect(result.exit).toBe(0);
  });

  it('reports a supplied key made required with two lines, as its Pydantic twin is', async () => {
    expect(await inPlace(['name: NotRequired[str]'], ['name: str'])).toMatchObject({
      lines: ['[field_type_changed] Owner.name (breaking)', '[field_requiredness_increased] Owner.name (breaking)'],
      exit: 1,
    });
    const twin = (name: string) =>
      sdk(
        'from pydantic import BaseModel',
        cls('Owner', 'BaseModel', name),
        cls('CreatePetRequest', 'BaseModel', 'owner: Owner'),
        CREATE,
      );
    expect(await compatDiff(twin('name: str | None = None'), twin('name: str'))).toMatchObject({
      lines: ['[field_type_changed] Owner.name (breaking)', '[field_requiredness_increased] Owner.name (breaking)'],
      exit: 1,
    });
  });

  it('reports nothing for a `TypedDict` nobody edited', async () => {
    const keys = ['code: NotRequired[str]', 'name: str'];
    expect(linesOf((await inPlace(keys, keys)).diff)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A baseline from before this change
// ---------------------------------------------------------------------------

/**
 * Returns a snapshot as the extractor wrote it before #786, for the root
 * `TypedDict` classes with the base `TypedDict` by its plain name. Each had
 * the unknown mark, so a key has no `optional`.
 */
const writtenBefore786 = (snapshot: CompatSnapshot, typedDicts: string[]): CompatSnapshot => ({
  ...snapshot,
  symbols: snapshot.symbols.map((symbol) => {
    if (symbol.kind !== 'field' || !typedDicts.includes(symbol.ownerFqName ?? '')) return symbol;
    const { optional: _optional, ...rest } = symbol;
    return rest;
  }),
});

describe('#786 a baseline written before a `TypedDict` key carried its optionality', () => {
  const ALL = ['Owner', 'OwnerWithCode', 'CreatePetRequest', 'Options'];

  it('prints no line for an SDK nobody edited, in either direction', async () => {
    const files = sdk(
      TYPING,
      cls('Owner', 'TypedDict', 'name: str', 'tag: NotRequired[str]'),
      cls('Options', 'TypedDict, total=False', 'limit: int', 'owner: Required[Owner]'),
      cls('OwnerWithCode', 'Owner', 'code: NotRequired[str]', 'kind: str'),
      'class Pets:\n    def create(self, request: Options) -> None:\n        ...\n\n    def get(self, pet_id: str) -> OwnerWithCode:\n        ...',
    );
    const since = await snapshotOf(files);
    const before = writtenBefore786(since, ALL);
    expect(optionality(before, 'Owner')).toEqual({ name: undefined, tag: undefined });
    expect(supertypes(before, 'OwnerWithCode')).toEqual([]);
    expect(linesOf(diffSnapshots(before, since))).toEqual([]);
    expect(linesOf(diffSnapshots(since, before))).toEqual([]);
  });

  it('keeps the forks breaking until the baseline is extracted again', async () => {
    for (const keys of [['code: NotRequired[str]', 'name: str'], ['name: str']]) {
      const { baseline, candidate } = await forked(cls('OwnerWithCode', 'TypedDict', ...keys));
      expect(verdict(diffSnapshots(writtenBefore786(baseline, ALL), candidate))).toEqual({ lines: BREAKING, exit: 1 });
      expect(verdict(diffSnapshots(baseline, candidate))).toEqual({ lines: FORK, exit: 0 });
    }
  });

  it('reports a new required key against it, and no key nobody added', async () => {
    const owner = (...keys: string[]) =>
      sdk(TYPING, cls('Owner', 'TypedDict', ...keys), cls('CreatePetRequest', 'TypedDict', 'owner: Owner'), CREATE);
    const before = writtenBefore786(await snapshotOf(owner('name: str', 'tag: NotRequired[str]')), ALL);
    const required = await snapshotOf(owner('code: str', 'name: str', 'tag: NotRequired[str]'));
    expect(linesOf(diffSnapshots(before, required))).toEqual(['[field_requiredness_increased] Owner.code (breaking)']);
    const spare = await snapshotOf(owner('code: NotRequired[str]', 'name: str', 'tag: NotRequired[str]'));
    expect(linesOf(diffSnapshots(before, spare))).toEqual(['[symbol_added] Owner.code (additive)']);
  });
});

// ---------------------------------------------------------------------------
// Left as is
// ---------------------------------------------------------------------------

describe('#786 what the extractor does not read', () => {
  it('does not extract the functional syntax', async () => {
    const snapshot = await snapshotOf(
      sdk(TYPING, 'OwnerWithCode = TypedDict("OwnerWithCode", {"code": NotRequired[str], "name": str})'),
    );
    expect(supertypes(snapshot, 'OwnerWithCode')).toBe('no symbol');
  });

  // Python gives: `k` is optional in the first two modules and required in the third.
  it('reads a form or a base under an import alias of the module, and under no other alias', async () => {
    const assigned = await snapshotOf(sdk(TYPING, 'Opt = NotRequired', cls('K', 'TypedDict', 'k: Opt[str]')));
    expect(optionality(assigned, 'K')).toEqual({ k: false });
    const elsewhere = await snapshotOf({
      'pets/_compat.py': 'from typing import NotRequired as Opt\n',
      'pets/__init__.py': `from typing import TypedDict\n\nfrom ._compat import Opt\n\n\n${cls('K', 'TypedDict', 'k: Opt[str]')}\n`,
    });
    expect(optionality(elsewhere, 'K')).toEqual({ k: false });
    const required = await snapshotOf(sdk(TYPING, 'Req = Required', cls('K', 'TypedDict, total=False', 'k: Req[str]')));
    expect(optionality(required, 'K')).toEqual({ k: true });
    // The extractor reads a name that an import does not rename, from each module.
    const same = await snapshotOf({
      'pets/_compat.py': 'from typing import NotRequired\n',
      'pets/__init__.py': `from typing import TypedDict\n\nfrom ._compat import NotRequired\n\n\n${cls('K', 'TypedDict', 'k: NotRequired[str]')}\n`,
    });
    expect(optionality(same, 'K')).toEqual({ k: true });
  });
});
