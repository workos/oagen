import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalizePythonType, classifySymbolChanges } from '../../src/compat/classify.js';
import { severityMeetsThreshold } from '../../src/compat/config.js';
import { diffSnapshots, diffSurfaces } from '../../src/compat/differ.js';
import type { CompatDiffResult } from '../../src/compat/differ.js';
import { apiSurfaceToSnapshot } from '../../src/compat/ir.js';
import type { CompatSymbol, LanguageId } from '../../src/compat/ir.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import { formatHumanSummary } from '../../src/compat/report.js';
import type { ApiSurface, Extractor } from '../../src/compat/types.js';
import { nodeExtractor } from '../../src/compat/extractors/node.js';
import { phpExtractor } from '../../src/compat/extractors/php.js';
import { pythonExtractor } from '../../src/compat/extractors/python.js';

/**
 * #789: the classifier compares two Python annotations by one canonical text,
 * which kept a union's members in the order they are written in. So
 * `name: str | int` → `name: int | str` was a breaking `field_type_changed`,
 * and since #779 a schema fork whose kept field only reorders a union was
 * breaking too, because the fork rule asks the same classifier whether a kept
 * field is one type on both sides.
 *
 * A union is the same type whatever the order of its members. The canonical
 * text now has them in one order, each once, and `pythonHints.isUnionReorder`
 * asks the same text.
 */

// ---------------------------------------------------------------------------
// SDKs on disk, through the extractors
// ---------------------------------------------------------------------------

type Files = Record<string, string>;
const roots: string[] = [];

function writeSdk(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'oagen-789-'));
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

/** `oagen compat-extract` on both SDKs, then `oagen compat-diff`. */
async function compatDiff(extractor: Extractor, oldFiles: Files, newFiles: Files) {
  const baseline = apiSurfaceToSnapshot(await extractor.extract(writeSdk(oldFiles)));
  const candidate = apiSurfaceToSnapshot(await extractor.extract(writeSdk(newFiles)));
  const diff = diffSnapshots(baseline, candidate);
  return { diff, report: formatHumanSummary(diff), exitCode: exitCode(diff) };
}

/** Every change that is not additive, as `[category] symbol (severity[, fork hint])`, then the exit code. */
function linesOf({ diff, exitCode: exit }: { diff: CompatDiffResult; exitCode: number }): string[] {
  const lines = diff.changes
    .filter((change) => change.severity !== 'additive')
    .map((change) => {
      const hint = change.remediation?.includes('looks like') ? ', fork hint' : '';
      return `[${change.category}] ${change.symbol} (${change.severity}${hint})`;
    });
  return [...lines, `exit ${exit}`];
}

const IMPORTS = 'from typing import Dict, List, Literal, Optional, Tuple, Union\n\nfrom pydantic import BaseModel\n';
const model = (name: string, fields: string[]) =>
  `\n\nclass ${name}(BaseModel):\n${fields.map((field) => `    ${field}\n`).join('')}`;
const pet = (name: string, type = 'Pet') => model(type, ['id: str', `name: ${name}`]);
const client = (imported: string, signature: string) =>
  `from .models import ${imported}\n\n\nclass PetsClient:\n    ${signature}\n        ...\n`;
const GET = (returned: string) => client(returned, `def get(self, pet_id: str) -> ${returned}:`);
const CREATE = client('CreatePetRequest', 'def create(self, request: CreatePetRequest) -> None:');

/** `get` → `Pet` retyped to a new `PetRecord` whose `name` is `after`. */
const forkRead = (before: string, after: string) =>
  compatDiff(
    pythonExtractor,
    { 'pets/models.py': IMPORTS + pet(before), 'pets/client.py': GET('Pet') },
    { 'pets/models.py': IMPORTS + pet(before) + pet(after, 'PetRecord'), 'pets/client.py': GET('PetRecord') },
  );

/** `CreatePetRequest.pet: Pet` → `PetRecord`, on a request `create` takes. */
const forkSupplied = (before: string, after: string) => {
  const request = (type: string) => model('CreatePetRequest', [`pet: ${type}`]);
  return compatDiff(
    pythonExtractor,
    { 'pets/models.py': IMPORTS + pet(before) + request('Pet'), 'pets/client.py': CREATE },
    {
      'pets/models.py': IMPORTS + pet(before) + pet(after, 'PetRecord') + request('PetRecord'),
      'pets/client.py': CREATE,
    },
  );
};

/** `Pet.name` itself retyped, on the `Pet` that `get` returns. */
const inPlace = (before: string, after: string) =>
  compatDiff(
    pythonExtractor,
    { 'pets/models.py': IMPORTS + pet(before), 'pets/client.py': GET('Pet') },
    { 'pets/models.py': IMPORTS + pet(after), 'pets/client.py': GET('Pet') },
  );

const FORK_READ = ['[return_type_changed] PetsClient.get (soft-risk, fork hint)', 'exit 0'];
const FORK_READ_BREAKING = ['[return_type_changed] PetsClient.get (breaking)', 'exit 1'];
const FORK_SUPPLIED = ['[field_type_changed] CreatePetRequest.pet (soft-risk, fork hint)', 'exit 0'];
const FORK_SUPPLIED_BREAKING = ['[field_type_changed] CreatePetRequest.pet (breaking)', 'exit 1'];
const RETYPE_IN_PLACE = ['[field_type_changed] Pet.name (breaking)', 'exit 1'];
const NO_CHANGE = ['exit 0'];

/** The three reorders the issue names. */
const REORDERS: [string, string][] = [
  ['str | int', 'int | str'],
  ['str | None = None', 'None | str = None'],
  ['Union[str, int]', 'Union[int, str]'],
];

describe('#789 a Python union whose members only change order', () => {
  describe("the issue's SDKs, through compat-extract and compat-diff", () => {
    it('keeps the downgrade of a fork whose kept field reorders a union: the report of the issue', async () => {
      const { report, exitCode: exit } = await forkRead('str | int', 'int | str');
      expect(report).toMatchInlineSnapshot(`
        "Compat report:
          0 breaking, 1 soft-risk, 3 additive

          Soft-risk:
            [return_type_changed] PetsClient.get — Return type changed for \`PetsClient.get\` from \`Pet\` to \`PetRecord\`
              hint: Schema \`PetRecord\` looks like \`Pet\` with additional fields. Consider adding the new fields to \`Pet\` instead of forking a new schema — forking forces a breaking type-name change in typed SDKs, while extending the existing schema is additive.

          Additive: 3 new symbol(s)"
      `);
      expect(exit).toBe(0);
    });

    it.each(REORDERS)('a fork that keeps `name: %s` as `name: %s` is soft-risk with the fork hint', async (a, b) => {
      expect(linesOf(await forkRead(a, b))).toEqual(FORK_READ);
      expect(linesOf(await forkRead(b, a))).toEqual(FORK_READ);
    });

    it('reports no change for a union reordered in place: the second report of the issue', async () => {
      const { report, exitCode: exit } = await inPlace('str | int', 'int | str');
      expect(report).toMatchInlineSnapshot(`
        "Compat report:
          0 breaking, 0 soft-risk, 0 additive
          No compatibility changes detected."
      `);
      expect(exit).toBe(0);
    });

    it.each(REORDERS)('`name: %s` → `name: %s` in place is no change', async (a, b) => {
      expect(linesOf(await inPlace(a, b))).toEqual(NO_CHANGE);
      expect(linesOf(await inPlace(b, a))).toEqual(NO_CHANGE);
    });

    it.each(REORDERS)(
      'a fork of a field callers supply that keeps `name: %s` as `name: %s` stays soft-risk',
      async (a, b) => {
        expect(linesOf(await forkSupplied(a, b))).toEqual(FORK_SUPPLIED);
      },
    );

    it.each([
      ['a union inside a list', 'list[str | int]', 'list[int | str]'],
      ['a union under Optional and Union', 'Optional[Union[str, int]]', 'int | None | str'],
      ['Optional against a leading None', 'Optional[str]', 'None | str'],
      ['three members', 'str | int | None', 'None | int | str'],
      ['a repeated member', 'str | int | str', 'int | str'],
      ['the values of a Literal', 'Literal["a", "b"]', 'Literal["b", "a"]'],
      ['a union of Literals', 'Literal["a"] | Literal["b"]', 'Literal["b"] | Literal["a"]'],
      ['a group in parentheses', '(str | int) | None', 'None | int | str'],
      ['a union under a qualified Union', 'typing.Union[str, int]', 'typing.Union[int, str]'],
      ['an annotation that is quoted whole', '"str | int"', '"int | str"'],
    ])('%s: `%s` → `%s` is one type, on a fork and in place', async (_, a, b) => {
      expect(linesOf(await forkRead(a, b))).toEqual(FORK_READ);
      expect(linesOf(await inPlace(a, b))).toEqual(NO_CHANGE);
    });

    it('reports no change for a parameter and a return type reordered in place', async () => {
      const finder = (type: string): Files => ({
        'pets/client.py': `class PetsClient:\n    def find(self, key: ${type}) -> ${type}:\n        ...\n`,
      });
      const result = await compatDiff(pythonExtractor, finder('str | int'), finder('int | str'));
      expect(linesOf(result)).toEqual(NO_CHANGE);
    });

    // A member that is replaced, added or removed is a change, as it was. On a field callers
    // supply, the new type of a kept field has to take every value of the old one (#787): a
    // union with a member more does, so that fork keeps its downgrade, and no other row does.
    it.each([
      ['a member replaced', 'str | int', 'str | float', FORK_SUPPLIED_BREAKING],
      ['a member added', 'str | int', 'str | int | None', FORK_SUPPLIED],
      ['a member removed', 'str | int', 'str', FORK_SUPPLIED_BREAKING],
      ['the arguments of a dict swapped', 'Dict[str, int]', 'dict[int, str]', FORK_SUPPLIED_BREAKING],
      ['the arguments of a tuple swapped', 'Tuple[str, int]', 'tuple[int, str]', FORK_SUPPLIED_BREAKING],
      ['a value of a Literal replaced', 'Literal["a", "b"]', 'Literal["a", "c"]', FORK_SUPPLIED_BREAKING],
    ])('%s stays a change: `%s` → `%s`', async (_, a, b, supplied) => {
      expect(linesOf(await forkRead(a, b))).toEqual(FORK_READ_BREAKING);
      expect(linesOf(await inPlace(a, b))).toEqual(RETYPE_IN_PLACE);
      expect(linesOf(await forkSupplied(a, b))).toEqual(supplied);
    });

    it('prints the two annotations of a real change as they are written', async () => {
      const { report } = await inPlace('Optional[Union[str, int]]', 'float | None | str');
      expect(report).toContain('Type changed for `Pet.name` from `Optional[Union[str, int]]` to `float | None | str`');
    });

    it('reads the TypeScript fork `string | number` → `number | string` the same way', async () => {
      const sdk = (interfaces: string, returned: string): Files => ({
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext' } }),
        'src/index.ts': `${interfaces}export declare class PetsClient {\n  get(petId: string): Promise<${returned}>;\n}\n`,
      });
      const tsPet = (name: string, type = 'Pet') => `export interface ${type} { id: string; name: ${name} }\n`;
      const fork = await compatDiff(
        nodeExtractor,
        sdk(tsPet('string | number'), 'Pet'),
        sdk(tsPet('string | number') + tsPet('number | string', 'PetRecord'), 'PetRecord'),
      );
      expect(linesOf(fork)).toEqual(FORK_READ);
      const reordered = await compatDiff(
        nodeExtractor,
        sdk(tsPet('string | number'), 'Pet'),
        sdk(tsPet('number | string'), 'Pet'),
      );
      expect(linesOf(reordered)).toEqual(NO_CHANGE);
    });
  });

  // -------------------------------------------------------------------------
  // The oracle
  // -------------------------------------------------------------------------

  const field = (type: string): CompatSymbol => ({
    id: 'field:M.f',
    kind: 'field',
    fqName: 'M.f',
    displayName: 'M.f',
    visibility: 'public',
    stability: 'stable',
    sourceKind: 'generated_service_wrapper',
    typeRef: { name: type },
  });
  /** The classifier's answer in a language: two fields that carry the two texts are no change. */
  const sameTypeIn = (language: LanguageId | undefined, a: string, b: string): boolean =>
    classifySymbolChanges(field(a), field(b), getDefaultPolicy(language ?? 'python'), language).length === 0;
  const sameType = (a: string, b: string): boolean => sameTypeIn('python', a, b);
  const hints = pythonExtractor.hints;

  /**
   * One row: two annotations, what Python says of them, what the classifier
   * says, what it said before this change, and what `isUnionReorder` said
   * before it.
   *
   * "What Python says" is `==` on the two evaluated annotations (Python
   * 3.14.7), recorded here so that the suite needs no Python: names of the SDK
   * are stubbed as classes, a string in a type position stands for the
   * annotation it holds, and `List`, `Dict`, `Tuple` are the builtins they
   * alias.
   */
  type Row = [a: string, b: string, python: boolean, classifier: boolean, before: boolean, hintBefore: boolean];

  /** Rows where the classifier and Python agree. */
  const AGREED: Record<string, Row[]> = {
    'the order of the members': [
      ['str | int', 'int | str', true, true, false, true],
      ['str | None', 'None | str', true, true, false, true],
      ['Union[str, int]', 'Union[int, str]', true, true, false, true],
      ['Union[str, int]', 'int | str', true, true, false, true],
      ['Optional[str]', 'None | str', true, true, false, false],
      ['Optional[Union[str, int]]', 'int | None | str', true, true, false, false],
      ['str | int | None', 'None | int | str', true, true, false, true],
      ['str | int | bytes', 'bytes | str | int', true, true, false, true],
      ['Pet | PetRecord | None', 'Optional[Union[PetRecord, Pet]]', true, true, false, false],
      ['"Pet" | None', 'None | Pet', true, true, false, false],
      ['Union["Pet", None]', "Union[None, 'Pet']", true, true, false, false],
      ['str|int', 'int | str', true, true, false, true],
      ['Union[\n    str,\n    int,\n]', '(\n    int\n    | str\n)', true, true, false, false],
    ],
    'a repeated member': [
      ['str | str', 'str', true, true, false, false],
      ['str | int | str', 'int | str', true, true, false, false],
      ['Union[str, int, str]', 'Union[int, str]', true, true, false, false],
      ['Optional[Optional[str]]', 'Optional[str]', true, true, false, false],
      ['Union[str, None, None]', 'str | None', true, true, false, false],
      ['int | str | int | None', 'Optional[Union[str, int]]', true, true, false, false],
    ],
    'a union inside an argument': [
      ['list[str | int]', 'list[int | str]', true, true, false, false],
      ['List[Union[str, int]]', 'list[int | str]', true, true, false, false],
      ['dict[str, str | int]', 'Dict[str, Union[int, str]]', true, true, false, false],
      ['tuple[str | int, int]', 'tuple[int | str, int]', true, true, false, false],
      ['Callable[[str | int], None]', 'Callable[[int | str], None]', true, true, false, false],
      ['Callable[[int, str | int], str | int]', 'Callable[[int, int | str], int | str]', true, true, false, false],
      ['Annotated[str | int, Field(gt=0)]', 'Annotated[int | str, Field(gt=0)]', true, true, false, false],
      ['Optional[list[str | int]]', 'None | list[int | str]', true, true, false, false],
      ['Page[str | int]', 'Page[int | str]', true, true, false, false],
      ['list[list[str | int | None]]', 'list[list[None | int | str]]', true, true, false, false],
      ['typing.List[str | int]', 'typing.List[int | str]', true, true, false, false],
      ['typing.Optional[str | int]', 'typing.Optional[int | str]', true, true, false, false],
      ['t.Optional[str | int]', 't.Optional[int | str]', true, true, false, false],
    ],
    'the values of a Literal': [
      ['Literal["a", "b"]', 'Literal["b", "a"]', true, true, false, false],
      ["Literal['b', 'a']", 'Literal["a", "b"]', true, true, false, false],
      ['Literal["a", "b", "a"]', 'Literal["b", "a"]', true, true, false, false],
      ['Literal["a", "a"]', 'Literal["a"]', true, true, false, false],
      ['Literal[1, 2]', 'Literal[2, 1]', true, true, false, false],
      ['Literal[-1, 1]', 'Literal[1, -1]', true, true, false, false],
      ['Literal[True, False]', 'Literal[False, True]', true, true, false, false],
      ['Literal[1, True]', 'Literal[True, 1]', true, true, false, false],
      ['Literal[None, "a"]', 'Literal["a", None]', true, true, false, false],
      ['Literal[Color.RED, Color.BLUE]', 'Literal[Color.BLUE, Color.RED]', true, true, false, false],
      ['Literal["a|b", "c"]', 'Literal["c", "a|b"]', true, true, false, false],
      ['Literal["a, b", "c"]', 'Literal["c", "a, b"]', true, true, false, false],
      ['Literal["a", "b"] | None', 'None | Literal["b", "a"]', true, true, false, false],
      ['list[Literal["a", "b"]]', 'list[Literal["b", "a"]]', true, true, false, false],
      ['Optional[Literal["a", "b"]]', 'Literal["b", "a"] | None', true, true, false, false],
      ['Literal["a"] | Literal["b"]', 'Literal["b"] | Literal["a"]', true, true, false, true],
      ['Union[Literal["a"], Literal["b"]]', 'Literal["b"] | Literal["a"]', true, true, false, true],
      ['Literal["a", "b"] | Literal["c", "d"]', 'Literal["d", "c"] | Literal["b", "a"]', true, true, false, false],
      ['Literal ["a", "b"]', 'Literal ["b", "a"]', true, true, false, false],
    ],
    'a value of a Literal that changes': [
      ['Literal["a", "b"]', 'Literal["a", "c"]', false, false, false, false],
      ['Literal["a", "b"]', 'Literal["a"]', false, false, false, false],
      ['Literal["a"]', 'Literal["A"]', false, false, false, false],
      ['Literal[1]', 'Literal[True]', false, false, false, false],
      ['Literal[1, 2]', 'Literal[-1, 1]', false, false, false, false],
      ['Literal["a|b", "c"]', 'Literal["b|a", "c"]', false, false, false, false],
      ['Literal["a, b", "c"]', 'Literal["b, a", "c"]', false, false, false, false],
      ['Literal["a b", "a  b"]', 'Literal["a b"]', false, false, false, false],
      ['Literal["a|b"] | Literal["c"]', 'Literal["b|a"] | Literal["c"]', false, false, false, false],
      ['typing.Literal["a, b", "c"]', 'typing.Literal["b, a", "c"]', false, false, false, false],
      ['typing.Literal["a", "b"]', 'typing.Literal["a", "c"]', false, false, false, false],
      ['Literal ["a, b", "c"]', 'Literal ["b, a", "c"]', false, false, false, false],
    ],
    'arguments that have an order': [
      ['dict[str, int]', 'dict[int, str]', false, false, false, false],
      ['Dict[str, int]', 'dict[int, str]', false, false, false, false],
      ['tuple[str, int]', 'tuple[int, str]', false, false, false, false],
      ['Tuple[str, int]', 'tuple[int, str]', false, false, false, false],
      ['Callable[[str, int], None]', 'Callable[[int, str], None]', false, false, false, false],
      ['Callable[[str], int]', 'Callable[[int], str]', false, false, false, false],
      ['Page[str, int]', 'Page[int, str]', false, false, false, false],
      ['Mapping[str, int]', 'Mapping[int, str]', false, false, false, false],
      ['dict[str | int, bytes | None]', 'dict[str | None, bytes | int]', false, false, false, false],
      ['Callable[[str | int], bytes | None]', 'Callable[[str | None], bytes | int]', false, false, false, false],
      ['Annotated[str, int]', 'Annotated[int, str]', false, false, false, false],
      [
        'Annotated[str, Field(gt=0), Field(lt=9)]',
        'Annotated[str, Field(lt=9), Field(gt=0)]',
        false,
        false,
        false,
        false,
      ],
      ['Annotated[str, "a | b"]', 'Annotated[str, "b | a"]', false, false, false, false],
      ['Annotated[str | int, "a | b"]', 'Annotated[int | str, "b | a"]', false, false, false, false],
      ['typing.Annotated[str | int, "a | b"]', 'typing.Annotated[str | int, "b | a"]', false, false, false, false],
      ['t.Annotated[str | int, "a | b"]', 't.Annotated[str | int, "b | a"]', false, false, false, false],
    ],
    'a member that changes': [
      ['str | int', 'str | float', false, false, false, false],
      ['str | int', 'str | int | None', false, false, false, false],
      ['str | int', 'str', false, false, false, false],
      ['Optional[str]', 'str', false, false, false, false],
      ['list[str | int]', 'list[str | float]', false, false, false, false],
      // The hint called these three a reorder: it split on every `,` and every `|`.
      ['Union[Tuple[A, B], Tuple[C, D]]', 'Union[Tuple[A, D], Tuple[C, B]]', false, false, false, true],
      ['list[str | int] | set[bytes | None]', 'list[str | None] | set[bytes | int]', false, false, false, true],
      [
        'Union[Dict[str, int], Dict[bytes, float]]',
        'Union[Dict[str, float], Dict[bytes, int]]',
        false,
        false,
        false,
        true,
      ],
    ],
    // `typing.Union[...]` and a `Union[...]` inside a quoted annotation are not read for a
    // spelling: they are ordered and stay the subscript they are.
    'a qualified name, and an annotation that is quoted whole': [
      ['typing.Union[str, int]', 'typing.Union[int, str]', true, true, false, false],
      ['typing_extensions.Union[str, int]', 'typing_extensions.Union[int, str]', true, true, false, false],
      ['typing.Union[str, int, str]', 'typing.Union[int, str]', true, true, false, false],
      [
        'typing.Union[str, typing.Union[int, bytes]]',
        'typing.Union[typing.Union[bytes, int], str]',
        true,
        true,
        false,
        false,
      ],
      ['list[typing.Union[str, int]]', 'list[typing.Union[int, str]]', true, true, false, false],
      ['"str | int"', '"int | str"', true, true, false, false],
      ['"str | int"', 'int | str', true, true, false, false],
      ["'str | int | None'", 'Optional[Union[int, str]]', true, true, false, false],
      ['"Union[str, int]"', '"Union[int, str]"', true, true, false, false],
      ['"typing.Union[str, int]"', '"typing.Union[int, str]"', true, true, false, false],
      ["\"Literal['a', 'b']\"", "\"Literal['b', 'a']\"", true, true, false, false],
      ['"list[str | int]"', 'list[int | str]', true, true, false, false],
      // The members a quoted annotation holds are written with one spacing when they are ordered.
      ['"str|int"', 'str | int', true, true, false, false],
      // The members a quoted annotation holds are written with one spacing when they are ordered.
      ['"str|int"', '"str | int"', true, true, false, true],
    ],
    parentheses: [
      ['(str | int) | None', 'None | int | str', true, true, false, false],
      ['str | (int | None)', '(None | str) | int', true, true, false, false],
      ['(str | int) | (bytes | None)', '(None | bytes) | (int | str)', true, true, false, false],
      ['(str | int) | (bytes | None)', 'str | int | bytes | None', true, true, false, false],
      ['list[(str | int) | None]', 'list[None | (int | str)]', true, true, false, false],
      ['Callable[[int], (str | None)]', 'Callable[[int], (None | str)]', true, true, false, false],
      ['"(str | int) | None"', '"None | (int | str)"', true, true, false, false],
      ['(None | Literal["a", "b"]) | str', '(None | Literal["b", "a"]) | str', true, true, false, false],
    ],
    // Before, a text that starts with `Optional[`, `Union[` or `Literal[` and ends with `]` was
    // read as one subscript, whatever stood between.
    'a union that starts with a subscript and ends with one': [
      ['Optional[str] | list[int]', 'list[int] | Optional[str]', true, true, false, true],
      ['Optional[str] | List[int]', 'str | None | list[int]', true, true, false, false],
      ['Union[str, int] | list[int]', 'list[int] | Union[int, str]', true, true, false, false],
      ['Literal["a"] | List[int]', 'list[int] | Literal["a"]', true, true, false, false],
      ['Optional[str] | Optional[int]', 'str | int | None', true, true, false, false],
      ['Union[str, int] | Union[bytes, float]', 'Union[bytes, float] | Union[int, str]', true, true, false, false],
      ['Optional[list[str]] | dict[str, int]', 'dict[str, int] | Optional[list[str]]', true, true, false, true],
    ],
    // PEP 586 reads the two as one type. At run time they are two objects, and the classifier
    // keeps them apart, before and after.
    'a union of one-value Literals against the Literal of the values': [
      ['Literal["a"] | Literal["b"]', 'Literal["a", "b"]', false, false, false, false],
    ],
    // The only pairs that were one type before and are two now, as they are to Python. The
    // first text of the first row was read as one `Literal` whose value is the text between the
    // two. A `Literal` with a space before its bracket was read as any other subscript: its
    // values as types, without their quotes.
    'a text that was misread before': [
      ['Literal["b"] | Literal["c"]', 'Literal["b\\"] | Literal[\\"c"]', false, false, true, false],
      ['Literal ["a"]', 'Literal [a]', false, false, true, false],
      ['Literal ["a, b", "c"]', 'Literal ["a", "b", "c"]', false, false, true, false],
    ],
  };

  /** Rows where the classifier and Python disagree, each left as it is. */
  const LEFT_AS_IS: Record<string, Row[]> = {
    // One type to Python and two to the classifier, before and after: a spelling it does not
    // read. To read one is to make two spellings equal, which is more than an order.
    'a qualified name against another spelling': [
      ['typing.Optional[str]', 'Optional[str]', true, false, false, false],
      ['typing.Optional[str]', 'str | None', true, false, false, false],
      ['typing.Union[str, int]', 'Union[str, int]', true, false, false, false],
      ['typing.Union[str, int]', 'str | int', true, false, false, false],
      ['typing.Union[str, str]', 'str', true, false, false, false],
      ['typing.Union[str, typing.Union[int, bytes]]', 'typing.Union[str, int, bytes]', true, false, false, false],
      ['typing.Literal["a", "b"]', 'Literal["a", "b"]', true, false, false, false],
    ],
    // The text does not say what `t` stands for.
    'a module alias': [
      ['t.Union[str, int]', 't.Union[int, str]', true, false, false, false],
      ['t.Union[str, int]', 'Union[str, int]', true, false, false, false],
      ['t.Literal["a", "b"]', 't.Literal["b", "a"]', true, false, false, false],
    ],
    'a typing form inside an annotation that is quoted whole': [
      ['"Optional[Foo]"', 'Optional[Foo]', true, false, false, false],
      ['"Optional[Foo]"', 'Foo | None', true, false, false, false],
      ['"Union[str, int]"', 'Union[str, int]', true, false, false, false],
      ['"Union[str, str]"', 'str', true, false, false, false],
    ],
    // The group is read for its members. The first and the last of them are not read for a
    // spelling, and the first is read with the parenthesis in its name: a `Literal` there has
    // its values read as types, so their order is kept.
    'the first and the last member of a group in parentheses': [
      ['(Optional[str] | int) | bytes', 'str | None | int | bytes', true, false, false, false],
      ['(List[str] | int) | None', 'list[str] | int | None', true, false, false, false],
      ['(Literal["a", "b"] | None) | str', '(Literal["b", "a"] | None) | str', true, false, false, false],
    ],
    // Only a bare `Literal[...]` is read value by value. The values of a qualified one are read
    // as types, before and after, and their quotes are dropped: `"a, b"` reads as `"a"` and `"b"`
    // (the last row, one type before too). So their order is kept: put in one order, two
    // `Literal`s that Python calls different would become one.
    'the values of a qualified Literal': [
      ['typing.Literal["a", "b"]', 'typing.Literal["b", "a"]', true, false, false, false],
      ['typing_extensions.Literal["a", "b"]', 'typing_extensions.Literal["b", "a"]', true, false, false, false],
      ['typing.Literal["a", "b", "c"]', 'typing.Literal["a, b", "c"]', false, true, true, false],
    ],
    // The metadata of `Annotated` is a value: it is not read for a union.
    'the metadata of Annotated': [
      ['Annotated[str, str | int]', 'Annotated[str, int | str]', true, false, false, false],
      ['Annotated[str, Literal["a", "b"]]', 'Annotated[str, Literal["b", "a"]]', true, false, false, false],
    ],
    // Two types to Python and one to the classifier, which called them two before only
    // because the union around them is in another order: with the members in one order it
    // reports nothing, before and after. The two texts inside were one type before (values
    // and metadata read as types, a quoted value as a name), and still are.
    'a union around two texts that were one type before': [
      ['typing.Literal["a, b", "c"] | None', 'None | typing.Literal["a", "b", "c"]', false, true, false, false],
      ['Annotated[str, "Foo"] | None', 'None | Annotated[str, Foo]', false, true, false, false],
      ['(Literal["a, b", "c"] | None) | str', 'str | (Literal["a", "b", "c"] | None)', false, true, false, false],
    ],
  };

  describe("the oracle: Python's `==` beside the classifier", () => {
    const check = ([a, b, , classifier]: Row) => {
      expect(sameType(a, b), `${a} / ${b}`).toBe(classifier);
      expect(sameType(b, a), `${b} / ${a}`).toBe(classifier);
      // The hint and the classifier are one answer.
      expect(hints.isUnionReorder(a, b), `isUnionReorder: ${a} / ${b}`).toBe(a !== b && classifier);
      expect(hints.isUnionReorder(b, a), `isUnionReorder: ${b} / ${a}`).toBe(a !== b && classifier);
    };

    it.each(Object.entries(AGREED))('agrees with Python on %s', (_, rows) => {
      for (const row of rows) {
        expect(row[3], `${row[0]} / ${row[1]}`).toBe(row[2]);
        check(row);
      }
    });

    it.each(Object.entries(LEFT_AS_IS))('left as is: %s', (_, rows) => {
      for (const row of rows) {
        expect(row[3], `${row[0]} / ${row[1]}`).not.toBe(row[2]);
        check(row);
      }
    });

    const rows = [...Object.values(AGREED), ...Object.values(LEFT_AS_IS)].flat();

    it('takes apart no pair that was one type, but the pairs it misread', () => {
      const apart = rows.filter(([, , , classifier, before]) => before && !classifier);
      expect(apart).toEqual(AGREED['a text that was misread before']);
      // Each is two types to Python.
      expect(apart.filter(([, , python]) => python)).toEqual([]);
    });

    it('makes one type of no pair Python calls two, but a union around two texts that were one type', () => {
      const together = rows.filter(([, , , classifier, before]) => classifier && !before);
      expect(together).toHaveLength(83);
      expect(together.filter(([, , python]) => !python)).toEqual(
        LEFT_AS_IS['a union around two texts that were one type before'],
      );
      // The two texts inside each of those unions were one type before, and still are.
      for (const [a, b] of [
        ['typing.Literal["a, b", "c"]', 'typing.Literal["a", "b", "c"]'],
        ['Annotated[str, "Foo"]', 'Annotated[str, Foo]'],
        ['(Literal["a, b", "c"] | None) | str', '(Literal["a", "b", "c"] | None) | str'],
      ]) {
        expect(sameType(a, b), `${a} / ${b}`).toBe(true);
      }
    });
  });

  // -------------------------------------------------------------------------
  // The canonical text
  // -------------------------------------------------------------------------

  describe('the canonical text of an annotation', () => {
    it('is one text for every order and spelling of a union', () => {
      const spellings = [
        'str | int | None',
        'None | int | str',
        'int|None|str',
        'Union[str, int, None]',
        'Union[None, Union[int, str]]',
        'Optional[Union[str, int]]',
        'Optional[int | str]',
        'Optional[str] | Optional[int]',
        '(str | int) | None',
        '(\n    None\n    | str\n    | int\n)',
        'str | int | None | int | str',
        '"str | int | None"',
      ];
      expect(new Set(spellings.map(canonicalizePythonType))).toEqual(new Set(['None | int | str']));
    });

    it('keeps the arguments of any other subscript where they are', () => {
      expect(canonicalizePythonType('Dict[str, Union[str, int]]')).toBe('dict[str, int | str]');
      expect(canonicalizePythonType('Dict[Union[str, int], str]')).toBe('dict[int | str, str]');
      expect(canonicalizePythonType('Callable[[str, int], Optional[str]]')).toBe('Callable[[str, int], None | str]');
      expect(canonicalizePythonType('Tuple[str, int, str]')).toBe('tuple[str, int, str]');
    });

    it('orders a Union it does not read for a spelling, and leaves it the subscript it is', () => {
      expect(canonicalizePythonType('typing.Union[str, int, str]')).toBe('typing.Union[int, str]');
      expect(canonicalizePythonType('typing_extensions.Union[str, int]')).toBe('typing_extensions.Union[int, str]');
      expect(canonicalizePythonType('"Union[str, int]"')).toBe('Union[int, str]');
      expect(canonicalizePythonType('typing.Optional[str | int]')).toBe('typing.Optional[int | str]');
      expect(canonicalizePythonType('t.Union[str, int]')).toBe('t.Union[str, int]');
    });

    it('keeps each value of a Literal verbatim, in one order, once', () => {
      expect(canonicalizePythonType("Literal['b', \"a\", 'b']")).toBe('Literal["a", "b"]');
      expect(canonicalizePythonType('Literal[True, 1, -1, None, Color.RED]')).toBe(
        'Literal[-1, 1, Color.RED, None, True]',
      );
      expect(canonicalizePythonType('Literal["b|a", "a, b", "a  b"]')).toBe('Literal["a  b", "a, b", "b|a"]');
      expect(canonicalizePythonType('Literal ["b", "a"]')).toBe('Literal["a", "b"]');
      expect(canonicalizePythonType(`"Literal['b', 'a']"`)).toBe("Literal['a', 'b']");
    });

    // The first step reads these values as types and drops their quotes, so `"a, b"` is no
    // longer one value: put in one order, two different types could get one text.
    it('keeps the order of the values of a Literal it does not read value by value', () => {
      expect(canonicalizePythonType('typing.Literal["b", "a"]')).toBe('typing.Literal[b, a]');
      expect(canonicalizePythonType('typing_extensions.Literal["b", "a"]')).toBe('typing_extensions.Literal[b, a]');
      expect(canonicalizePythonType('t.Literal["b|a", "a"]')).toBe('t.Literal[b|a, a]');
      expect(canonicalizePythonType('(Literal["b, a", "c"] | None) | str')).toBe('Literal[b, a, c] | None | str');
      expect(canonicalizePythonType('(None | Literal["b, a", "c"]) | str')).toBe('Literal["b, a", "c"] | None | str');
    });

    it('reads no type in the metadata of Annotated and in the arguments of a call', () => {
      expect(canonicalizePythonType('Annotated[str | int, Field(gt=0, lt=9), "b | a"]')).toBe(
        'Annotated[int | str, Field(gt=0, lt=9), b | a]',
      );
      expect(canonicalizePythonType('Annotated[str, Literal["b", "a"]]')).toBe('Annotated[str, Literal["b", "a"]]');
      expect(canonicalizePythonType('Annotated[str, Depends(b | a)] | None')).toBe(
        'Annotated[str, Depends(b | a)] | None',
      );
    });

    it('reads a text whose parentheses do not balance as it did', () => {
      expect(sameType('(str | int))', 'str | int)')).toBe(true);
      expect(sameType('((str | int)', '(str | int')).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // The surface differ's hint
  // -------------------------------------------------------------------------

  describe('pythonHints.isUnionReorder and diffSurfaces', () => {
    const surface = (overrides: Partial<ApiSurface>): ApiSurface => ({
      language: 'python',
      extractedFrom: '/test',
      extractedAt: '2024-01-01T00:00:00Z',
      classes: {},
      interfaces: {},
      typeAliases: {},
      enums: {},
      exports: {},
      ...overrides,
    });
    const withField = (type: string) =>
      surface({
        interfaces: { Pet: { name: 'Pet', fields: { name: { name: 'name', type, optional: false } }, extends: [] } },
      });
    const withAlias = (value: string) => surface({ typeAliases: { PetName: { name: 'PetName', value } } });
    /** What `diffSurfaces` reports of a field and of an alias that go from one text to the other. */
    const surfaceLines = (a: string, b: string): string[] =>
      [diffSurfaces(withField(a), withField(b), hints), diffSurfaces(withAlias(a), withAlias(b), hints)].map((result) =>
        result.violations.length === 0
          ? 'preserved'
          : result.violations.map((violation) => `${violation.severity}: ${violation.message}`).join('; '),
      );
    const PRESERVED = ['preserved', 'preserved'];
    const MISMATCH = [
      'breaking: Field type mismatch for `Pet.name`',
      'breaking: Type alias value mismatch for `PetName`',
    ];

    it('says what the classifier says of every reorder', () => {
      for (const [a, b] of [
        ['str | int', 'int | str'],
        ['Optional[str]', 'None | str'],
        ['list[str | int]', 'list[int | str]'],
        ['Literal["a", "b"]', 'Literal["b", "a"]'],
        ['str | int | str', 'int | str'],
        ['Optional[str] | Optional[int]', 'str | int | None'],
      ]) {
        expect(hints.isUnionReorder(a, b), `${a} / ${b}`).toBe(true);
        expect(surfaceLines(a, b), `${a} / ${b}`).toEqual(PRESERVED);
      }
    });

    it('is false for one text and for two types', () => {
      expect(hints.isUnionReorder('str | int', 'str | int')).toBe(false);
      expect(hints.isUnionReorder('str | int', 'str | float')).toBe(false);
      expect(surfaceLines('str | int', 'str | float')).toEqual(MISMATCH);
      expect(surfaceLines('tuple[str, int]', 'tuple[int, str]')).toEqual(MISMATCH);
    });

    // Lines of `diffSurfaces` that move with the hint and are no reorder: two spellings the
    // classifier already read as one type. Before, the field and the alias of each of these
    // were a mismatch: a `warning` for the first row, which `isNullableOnlyDifference` read,
    // and `breaking` for the others.
    it.each([
      ['Optional[str]', 'str | None'],
      ['Union[str, None]', 'Optional[str]'],
      ['Optional["Pet"]', 'Pet | None'],
      ['Tuple[str, int]', 'tuple[str, int]'],
      ['Set[str]', 'set[str]'],
      ['Type[Pet]', 'type[Pet]'],
      ['"Pet"', 'Pet'],
      ['list["Pet"]', 'list[Pet]'],
      ["Literal['a', 'b']", 'Literal["a", "b"]'],
      ['(str | int)', 'str | int'],
    ])('preserves two spellings of one type: `%s` → `%s`', (a, b) => {
      expect(sameType(a, b)).toBe(true);
      expect(hints.isUnionReorder(a, b)).toBe(true);
      expect(surfaceLines(a, b)).toEqual(PRESERVED);
      expect(surfaceLines(b, a)).toEqual(PRESERVED);
    });

    // Before, the alias of each of these was a `breaking` mismatch too. The field was preserved
    // by another hint, `isTypeEquivalent`, which `diffSurfaces` asks of a field and not of an alias.
    it.each([
      ['List[str]', 'list[str]'],
      ['Dict[str, Any]', 'dict[str, Any]'],
      ["Literal['a']", 'Literal["a"]'],
      ['Optional[List[str]]', 'list[str] | None'],
    ])('preserves the alias of two spellings as it preserved the field: `%s` → `%s`', (a, b) => {
      expect(sameType(a, b)).toBe(true);
      expect(hints.isUnionReorder(a, b)).toBe(true);
      expect(surfaceLines(a, b)).toEqual(PRESERVED);
      expect(surfaceLines(b, a)).toEqual(PRESERVED);
    });

    // And the other way: the hint split a `Union[...]` on every comma and anything else on every
    // `|`, the ones inside brackets and strings too, so these were a reorder and preserved.
    it.each([
      ['Union[Tuple[A, B], Tuple[C, D]]', 'Union[Tuple[A, D], Tuple[C, B]]'],
      ['list[str | int] | set[bytes | None]', 'list[str | None] | set[bytes | int]'],
      ['Union[Dict[str, int], Dict[bytes, float]]', 'Union[Dict[str, float], Dict[bytes, int]]'],
      ['Literal["a|b"] | Literal["c"]', 'Union[Literal["a, b"], Literal["c"]]'],
    ])('reports two types the hint called a reorder: `%s` → `%s`', (a, b) => {
      expect(sameType(a, b)).toBe(false);
      expect(hints.isUnionReorder(a, b)).toBe(false);
      expect(surfaceLines(a, b)).toEqual(MISMATCH);
      expect(surfaceLines(b, a)).toEqual(MISMATCH);
    });

    // The hint is the classifier's answer, so it takes the classifier's misreadings with it: two
    // types to Python that the classifier read as one type before this change, and still does
    // (the values of a qualified `Literal` and the metadata of `Annotated`, read as types).
    // Before, each of these was a `breaking` mismatch here.
    it.each([
      ['typing.Literal["a, b", "c"]', 'typing.Literal["a", "b", "c"]'],
      ['Annotated[str, "Foo"] | None', 'Annotated[str, Foo] | None'],
      ['(Literal["a, b", "c"] | None) | str', '(Literal["a", "b", "c"] | None) | str'],
    ])('preserves what the classifier reads as one type, right or wrong: `%s` → `%s`', (a, b) => {
      expect(sameType(a, b)).toBe(true);
      expect(hints.isUnionReorder(a, b)).toBe(true);
      expect(surfaceLines(a, b)).toEqual(PRESERVED);
    });

    it('still preserves what the hint preserved by its spelling alone', () => {
      for (const [a, b] of [
        ['Union[str, int]', 'str | int'],
        ['Union[str]', 'str'],
        ['str|int', 'str | int'],
        ['(str | int | None)', '(str | None) | int'],
        ['(str | int) | (bytes | None)', '(bytes | None) | (str | int)'],
      ]) {
        expect(hints.isUnionReorder(a, b), `${a} / ${b}`).toBe(true);
        expect(surfaceLines(a, b), `${a} / ${b}`).toEqual(PRESERVED);
      }
    });

    // `diffSurfaces` asks the hint for a field and for a type alias, and for nothing else. It
    // compares a method's parameters and return type by their texts, whatever the hints, so a
    // union reordered there is a mismatch here, where `compat-diff` reports no change.
    it.each([
      ['a parameter', 'def find(self, q: str | int) -> str:', 'def find(self, q: int | str) -> str:'],
      ['a return type', 'def find(self, q: str) -> str | int:', 'def find(self, q: str) -> int | str:'],
      ['both', 'def find(self, q: str | int) -> str | int:', 'def find(self, q: int | str) -> int | str:'],
    ])('left as is: a union reordered in %s is a signature mismatch for the surface differ', async (_, a, b) => {
      const sdk = (signature: string): Files => ({
        'pets/client.py': `class PetsClient:\n    ${signature}\n        ...\n`,
      });
      const baseline = await pythonExtractor.extract(writeSdk(sdk(a)));
      const candidate = await pythonExtractor.extract(writeSdk(sdk(b)));
      expect(diffSurfaces(baseline, candidate, hints).violations).toMatchObject([
        { category: 'signature', severity: 'breaking', message: 'Signature mismatch for `PetsClient.find`' },
      ]);
      const diff = diffSnapshots(apiSurfaceToSnapshot(baseline), apiSurfaceToSnapshot(candidate));
      expect(diff.changes).toEqual([]);
    });

    // A class's property is compared by its text too. The Python extractor records none (a
    // class with methods keeps no annotated attribute, and one without methods is read as a
    // model, whose fields the hint is asked about), so this surface is written by hand.
    it('left as is: a union reordered in a class property is a mismatch for the surface differ', () => {
      const withProperty = (type: string) =>
        surface({
          classes: {
            PetsClient: {
              name: 'PetsClient',
              methods: {},
              properties: { tag: { name: 'tag', type, readonly: false } },
              constructorParams: [],
            },
          },
        });
      const result = diffSurfaces(withProperty('str | int'), withProperty('int | str'), hints);
      expect(result.violations).toMatchObject([
        { category: 'signature', severity: 'breaking', message: 'Property type mismatch for `PetsClient.tag`' },
      ]);
      // The classifier reads the same two texts as one type, on a property as on a field.
      expect(sameType('str | int', 'int | str')).toBe(true);
    });

    // `isNullableOnlyDifference` takes `None` out of the two texts and compares what is left as
    // it is written. So a `None` added is a warning, and a `None` added beside a reorder is not.
    // `compat-diff` reports both as a retype: a `None` more is a value more.
    it('left as is: a None added beside a reorder is graded by the order of the members', () => {
      const NULLABLE_ONLY = [
        'warning: Field type mismatch for `Pet.name`',
        'warning: Type alias value mismatch for `PetName`',
      ];
      expect(hints.isNullableOnlyDifference('str | int', 'str | int | None')).toBe(true);
      expect(hints.isNullableOnlyDifference('str | int', 'int | str | None')).toBe(false);
      expect(surfaceLines('str | int', 'str | int | None')).toEqual(NULLABLE_ONLY);
      expect(surfaceLines('str | int', 'int | str | None')).toEqual(MISMATCH);
      expect(sameType('str | int', 'str | int | None')).toBe(false);
      expect(sameType('str | int', 'int | str | None')).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Other languages
  // -------------------------------------------------------------------------

  describe('other languages', () => {
    it('compares a text of a snapshot without a language, and of another language, as it is written', () => {
      expect(sameTypeIn(undefined, 'str | int', 'int | str')).toBe(false);
      expect(sameTypeIn('ruby', 'str | int', 'int | str')).toBe(false);
      expect(sameTypeIn('php', 'int|string', 'string|int')).toBe(false);
    });

    it('left as is: a PHP union reordered in place is a change', async () => {
      const phpPet = (name: string) =>
        `<?php\n\ndeclare(strict_types=1);\n\nnamespace Petstore;\n\nfinal class Pet\n{\n    public function __construct(\n        public readonly string $id,\n        public readonly ${name} $name,\n    ) {}\n}\n`;
      const phpClient = `<?php\n\ndeclare(strict_types=1);\n\nnamespace Petstore;\n\nfinal class PetsClient\n{\n    public function get(string $id): Pet\n    {\n        throw new \\RuntimeException('not implemented');\n    }\n}\n`;
      const result = await compatDiff(
        phpExtractor,
        { 'lib/Pet.php': phpPet('int|string'), 'lib/PetsClient.php': phpClient },
        { 'lib/Pet.php': phpPet('string|int'), 'lib/PetsClient.php': phpClient },
      );
      expect(linesOf(result)).toContain('exit 1');
      expect(result.report).toContain('from `int|string` to `string|int`');
      // The surface differ's PHP hint calls it a reorder: the two disagree there.
      expect(phpExtractor.hints.isUnionReorder('int|string', 'string|int')).toBe(true);
    });
  });
});
