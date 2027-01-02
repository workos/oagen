import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { compatDiffCommand } from '../../src/cli/compat-diff.js';
import { compatSummaryCommand } from '../../src/cli/compat-summary.js';
import type { CompatSnapshot, CompatSymbol } from '../../src/compat/ir.js';
import { getDefaultPolicy } from '../../src/compat/policy.js';
import type { CompatReport } from '../../src/compat/report.js';
import { COMPAT_SCHEMA_VERSION } from '../../src/compat/schema.js';
import { readCodeSpans, readTableRow } from '../utils/read-code-spans.js';

function makeReport(overrides?: Partial<CompatReport>): CompatReport {
  return {
    schemaVersion: '1',
    language: 'node',
    summary: { breaking: 0, softRisk: 0, additive: 0 },
    changes: [],
    ...overrides,
  };
}

describe('compatSummaryCommand', () => {
  let tmpDir: string;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = resolve(os.tmpdir(), `oagen-compat-summary-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('outputs passing markdown for clean report', async () => {
    const reportPath = resolve(tmpDir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(makeReport()));

    await compatSummaryCommand({ report: reportPath });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    expect(output).toContain(':white_check_mark:');
    expect(output).toContain('No compatibility changes detected');
  });

  it('outputs failing markdown for breaking changes', async () => {
    const report = makeReport({
      summary: { breaking: 1, softRisk: 0, additive: 0 },
      changes: [
        {
          severity: 'breaking',
          category: 'symbol_removed',
          symbol: 'Client.deleteUser',
          conceptualChangeId: 'chg_1',
          provenance: 'unknown',
          old: { name: 'deleteUser' },
          new: {},
          message: 'Symbol removed',
        },
      ],
    });
    const reportPath = resolve(tmpDir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(report));

    await compatSummaryCommand({ report: reportPath });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    expect(output).toContain(':x:');
    expect(output).toContain('Breaking changes');
    expect(output).toContain('`symbol_removed`');
    expect(output).toContain('`Client.deleteUser`');
  });

  it('outputs warning markdown for soft-risk only', async () => {
    const report = makeReport({
      summary: { breaking: 0, softRisk: 1, additive: 0 },
      changes: [
        {
          severity: 'soft-risk',
          category: 'default_value_changed',
          symbol: 'Client.list',
          conceptualChangeId: 'chg_1',
          provenance: 'unknown',
          old: { default: '10' },
          new: { default: '20' },
          message: 'Default value changed',
        },
      ],
    });
    const reportPath = resolve(tmpDir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(report));

    await compatSummaryCommand({ report: reportPath });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    expect(output).toContain(':warning:');
    expect(output).toContain('Soft-risk changes');
  });

  it('collapses additive changes in details tag', async () => {
    const report = makeReport({
      summary: { breaking: 0, softRisk: 0, additive: 1 },
      changes: [
        {
          severity: 'additive',
          category: 'symbol_added',
          symbol: 'Client.newMethod',
          conceptualChangeId: 'chg_1',
          provenance: 'unknown',
          old: {},
          new: { name: 'newMethod' },
          message: 'New symbol added',
        },
      ],
    });
    const reportPath = resolve(tmpDir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(report));

    await compatSummaryCommand({ report: reportPath });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    expect(output).toContain('<details>');
    expect(output).toContain('Additive changes (1)');
  });

  it('writes to file when --output is provided', async () => {
    const reportPath = resolve(tmpDir, 'report.json');
    const outputPath = resolve(tmpDir, 'summary.md');
    writeFileSync(reportPath, JSON.stringify(makeReport()));

    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await compatSummaryCommand({ report: reportPath, output: outputPath });
    consoleSpy.mockRestore();

    const written = readFileSync(outputPath, 'utf-8');
    expect(written).toContain(':white_check_mark:');
    // Should NOT have written to stdout
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('includes summary table with counts', async () => {
    const report = makeReport({
      summary: { breaking: 2, softRisk: 1, additive: 3 },
      changes: [],
    });
    const reportPath = resolve(tmpDir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(report));

    await compatSummaryCommand({ report: reportPath });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    expect(output).toContain('| Breaking | 2 |');
    expect(output).toContain('| Soft-risk | 1 |');
    expect(output).toContain('| Additive | 3 |');
    expect(output).toContain('| **Total** | **6** |');
  });

  // -----------------------------------------------------------------------
  // Cross-language rollup (multiple --report)
  // -----------------------------------------------------------------------

  it('produces cross-language rollup from multiple reports', async () => {
    const phpReport = makeReport({
      language: 'php',
      summary: { breaking: 1, softRisk: 0, additive: 0 },
      changes: [
        {
          severity: 'breaking',
          category: 'parameter_renamed',
          symbol: 'Auth.check',
          conceptualChangeId: 'chg_param_rename_auth_check',
          provenance: 'unknown',
          old: { parameter: 'resourceId' },
          new: { parameter: 'resourceTarget' },
          message: 'Parameter renamed',
        },
      ],
    });
    const goReport = makeReport({
      language: 'go',
      summary: { breaking: 0, softRisk: 1, additive: 0 },
      changes: [
        {
          severity: 'soft-risk',
          category: 'parameter_renamed',
          symbol: 'Auth.check',
          conceptualChangeId: 'chg_param_rename_auth_check',
          provenance: 'unknown',
          old: { parameter: 'resourceId' },
          new: { parameter: 'resourceTarget' },
          message: 'Parameter renamed',
        },
      ],
    });

    const phpPath = resolve(tmpDir, 'php.json');
    const goPath = resolve(tmpDir, 'go.json');
    writeFileSync(phpPath, JSON.stringify(phpReport));
    writeFileSync(goPath, JSON.stringify(goReport));

    await compatSummaryCommand({ report: [phpPath, goPath] });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    // Should have cross-language header
    expect(output).toContain(':x:');
    expect(output).toContain('2 languages');
    // Per-language summary table
    expect(output).toContain('| php |');
    expect(output).toContain('| go |');
    // Conceptual table with per-language severity
    expect(output).toContain('`Auth.check`');
    expect(output).toContain(':x: breaking');
    expect(output).toContain(':warning: soft-risk');
  });

  it('groups same conceptual change across languages', async () => {
    const phpReport = makeReport({
      language: 'php',
      summary: { breaking: 1, softRisk: 0, additive: 0 },
      changes: [
        {
          severity: 'breaking',
          category: 'parameter_renamed',
          symbol: 'Auth.check',
          conceptualChangeId: 'chg_1',
          provenance: 'unknown',
          old: { parameter: 'resourceId' },
          new: { parameter: 'resourceTarget' },
        },
      ],
    });
    const pythonReport = makeReport({
      language: 'python',
      summary: { breaking: 1, softRisk: 0, additive: 0 },
      changes: [
        {
          severity: 'breaking',
          category: 'parameter_renamed',
          symbol: 'Auth.check',
          conceptualChangeId: 'chg_1',
          provenance: 'unknown',
          old: { parameter: 'resourceId' },
          new: { parameter: 'resourceTarget' },
        },
      ],
    });

    const phpPath = resolve(tmpDir, 'php.json');
    const pyPath = resolve(tmpDir, 'py.json');
    writeFileSync(phpPath, JSON.stringify(phpReport));
    writeFileSync(pyPath, JSON.stringify(pythonReport));

    await compatSummaryCommand({ report: [phpPath, pyPath] });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    // Should show one row for Auth.check, not two
    const authCheckMatches = output.match(/`Auth\.check`/g);
    expect(authCheckMatches).toHaveLength(1);
  });

  it('shows passing rollup when all reports are clean', async () => {
    const phpReport = makeReport({ language: 'php' });
    const goReport = makeReport({ language: 'go' });

    const phpPath = resolve(tmpDir, 'php.json');
    const goPath = resolve(tmpDir, 'go.json');
    writeFileSync(phpPath, JSON.stringify(phpReport));
    writeFileSync(goPath, JSON.stringify(goReport));

    await compatSummaryCommand({ report: [phpPath, goPath] });

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    expect(output).toContain(':white_check_mark:');
    expect(output).toContain('No compatibility changes detected');
  });
});

// ---------------------------------------------------------------------------
// #1059: a message, a symbol and a value in a table cell
// ---------------------------------------------------------------------------

describe('compatSummaryCommand — code spans in the table (#1059)', () => {
  let tmpDir: string;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(os.tmpdir(), 'oagen-compat-summary-1059-'));
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    consoleSpy.mockRestore();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  type Change = CompatReport['changes'][number];

  function change(overrides: Partial<Change>): Change {
    return {
      severity: 'breaking',
      category: 'field_type_changed',
      symbol: 'Pet.kind',
      conceptualChangeId: 'chg_1',
      provenance: 'unknown',
      old: {},
      new: {},
      ...overrides,
    };
  }

  /** The rows of the summary of `reports` that are not a heading row. */
  async function rowsOf(...reports: CompatReport[]): Promise<string[]> {
    const paths = reports.map((report, index) => {
      const path = resolve(tmpDir, `report-${index}.json`);
      writeFileSync(path, JSON.stringify(report));
      return path;
    });
    await compatSummaryCommand({ report: paths.length === 1 ? paths[0] : paths });
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    return output.split('\n').filter((line: string) => line.startsWith('| `'));
  }

  const breaking = (changes: Change[], language = 'node'): CompatReport =>
    makeReport({ language, summary: { breaking: changes.length, softRisk: 0, additive: 0 }, changes });

  it('writes the two rows of the issue from the report of `compat-diff`', async () => {
    const symbol = (fqName: string, kind: CompatSymbol['kind'], rest: Partial<CompatSymbol> = {}): CompatSymbol => ({
      id: `test:${fqName}`,
      kind,
      fqName,
      displayName: fqName,
      visibility: 'public',
      stability: 'stable',
      sourceKind: 'generated_service_wrapper',
      ...rest,
    });
    const sdk = (kind: string, returns: string, added: CompatSymbol[]): CompatSnapshot => ({
      schemaVersion: COMPAT_SCHEMA_VERSION,
      source: { extractedAt: '2026-01-01T00:00:00.000Z' },
      policies: getDefaultPolicy('node'),
      symbols: [
        symbol('Pets', 'service_accessor'),
        symbol('Pets.getKind', 'callable', { ownerFqName: 'Pets', parameters: [], returns: { name: returns } }),
        symbol('Pet', 'alias'),
        symbol('Pet.kind', 'field', { ownerFqName: 'Pet', typeRef: { name: kind } }),
        ...added,
      ],
    });
    const baselinePath = resolve(tmpDir, 'old.json');
    const candidatePath = resolve(tmpDir, 'new.json');
    const reportPath = resolve(tmpDir, 'report.json');
    writeFileSync(baselinePath, JSON.stringify(sdk('"dog"', 'Promise<"dog">', [])));
    writeFileSync(candidatePath, JSON.stringify(sdk('PetKind', 'Promise<PetKind>', [symbol('PetKind', 'alias')])));

    process.exitCode = undefined;
    await compatDiffCommand({ baseline: baselinePath, candidate: candidatePath, output: reportPath });
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;

    await compatSummaryCommand({ report: reportPath });
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    expect(output).toContain(
      [
        '### Breaking changes',
        '',
        '| Category | Symbol | Detail |',
        '| --- | --- | --- |',
        '| `return_type_changed` | `Pets.getKind` | Return type changed for `Pets.getKind` from `Promise<"dog">` to `Promise<PetKind>` |',
        '| `field_type_changed` | `Pet.kind` | Type changed for `Pet.kind` from `"dog"` to `PetKind` |',
      ].join('\n'),
    );
  });

  it('puts a backslash before a pipe of a type, and a reader of the row gets the type back', async () => {
    const message = 'Type changed for `Pet.kind` from `"cat" | "dog"` to `PetKind | undefined`';
    const rows = await rowsOf(breaking([change({ message })]));
    expect(rows).toEqual([
      '| `field_type_changed` | `Pet.kind` | Type changed for `Pet.kind` from `"cat" \\| "dog"` to `PetKind \\| undefined` |',
    ]);
    const cells = readTableRow(rows[0]);
    expect(cells).toHaveLength(3);
    expect(readCodeSpans(cells[2])).toEqual(['Pet.kind', '"cat" | "dog"', 'PetKind | undefined']);
  });

  it('keeps the longer fence of a type that holds a backtick', async () => {
    const message = 'Type changed for `Pet.tag` from `` `${string}-dog` `` to `` `${string}-cat` | `${string}-dog` ``';
    const rows = await rowsOf(breaking([change({ symbol: 'Pet.tag', message })]));
    expect(rows).toEqual([
      '| `field_type_changed` | `Pet.tag` | Type changed for `Pet.tag` from `` `${string}-dog` `` to `` `${string}-cat` \\| `${string}-dog` `` |',
    ]);
    expect(readCodeSpans(readTableRow(rows[0])[2])).toEqual([
      'Pet.tag',
      '`${string}-dog`',
      '`${string}-cat` | `${string}-dog`',
    ]);
  });

  it('keeps a message with line endings on one row', async () => {
    const rows = await rowsOf(breaking([change({ message: 'Type changed\r\nfor `Pet.kind`\rfrom `a`\nto `b`' })]));
    expect(rows).toEqual(['| `field_type_changed` | `Pet.kind` | Type changed for `Pet.kind` from `a` to `b` |']);
  });

  it('writes the old and the new value of a change with no message as code spans', async () => {
    const rows = await rowsOf(
      breaking([
        change({
          symbol: 'Pet.tag',
          old: { type: '`${string}-dog` | undefined', required: 'true' },
          new: { type: '{\n  kind: "cat" | "dog";\n}', required: 'false' },
        }),
      ]),
    );
    expect(rows).toEqual([
      '| `field_type_changed` | `Pet.tag` | type: `` `${string}-dog` \\| undefined `` → `{   kind: "cat" \\| "dog"; }`, required: `true` → `false` |',
    ]);
    expect(readCodeSpans(readTableRow(rows[0])[2])).toEqual([
      '`${string}-dog` | undefined',
      '{   kind: "cat" | "dog"; }',
      'true',
      'false',
    ]);
  });

  // ── Follow-up of #1079: the `Detail` cell of a change with no message ─────

  // Before: the cell had a key only when its new value was truthy. A new
  // value that is an empty string, `null`, `0` or `false` gave no text, and a
  // property that `new` inherits (`constructor`) gave the text of a function.
  describe('the values of a change with no message', () => {
    /** The `Detail` cell of one change with the given `old` and `new`. */
    async function detailOf(old: unknown, updated: unknown, more: Partial<Change> = {}): Promise<string> {
      stdoutSpy.mockClear();
      const rows = await rowsOf(
        breaking([change({ old: old as Change['old'], new: updated as Change['new'], ...more })]),
      );
      expect(rows).toHaveLength(1);
      const cells = readTableRow(rows[0]);
      expect(cells).toHaveLength(3);
      return cells[2];
    }

    /** The text that the cell shows for a value: `(empty)` for an empty string, and a code span for each other value. */
    const shown = (value: unknown): string => (value === '' ? '(empty)' : `\`${String(value)}\``);

    const VALUES: unknown[] = ['', 'none', 'zero', null, 0, false, true];
    const pairs = VALUES.flatMap((old) => VALUES.map((updated) => ({ old, updated })));

    it.each(pairs)('old $old, new $updated: the cell has the pair when the values are not equal', async (pair) => {
      const cell = await detailOf({ value: pair.old }, { value: pair.updated });
      expect(cell).toBe(pair.old === pair.updated ? '' : `value: ${shown(pair.old)} → ${shown(pair.updated)}`);
    });

    it('shows an empty new value as `(empty)`', async () => {
      // The case of the report: an enum member whose value became an empty string.
      expect(await detailOf({ value: 'none' }, { value: '' })).toBe('value: `none` → (empty)');
      expect(await detailOf({ value: 'none' }, { value: null })).toBe('value: `none` → `null`');
      expect(await detailOf({ value: 'none' }, { value: 0 })).toBe('value: `none` → `0`');
      expect(await detailOf({ value: 'none' }, { value: false })).toBe('value: `none` → `false`');
      // As before: an empty old value, and two equal values.
      expect(await detailOf({ value: '' }, { value: 'none' })).toBe('value: (empty) → `none`');
      expect(await detailOf({ value: 'none' }, { value: 'none' })).toBe('');
      expect(await detailOf({ value: '' }, { value: '' })).toBe('');
    });

    it('gives no text for a key that only one side has', async () => {
      for (const value of VALUES) {
        // Only `old` has the key.
        expect(await detailOf({ value }, {}), `old ${String(value)}`).toBe('');
        // Only `new` has the key.
        expect(await detailOf({}, { value }), `new ${String(value)}`).toBe('');
      }
      expect(await detailOf({}, {})).toBe('');
      // The key that the two sides have shows, and the other keys do not.
      expect(await detailOf({ type: 'string', value: 'a' }, { type: 'number' })).toBe('type: `string` → `number`');
      expect(await detailOf({ type: 'string' }, { type: 'number', value: '' })).toBe('type: `string` → `number`');
    });

    it('lists the keys in the order of `old`, each with its pair', async () => {
      const old = { type: 'string', value: 'a' };
      expect(await detailOf(old, { type: 'number', value: '' })).toBe(
        'type: `string` → `number`, value: `a` → (empty)',
      );
      expect(await detailOf(old, { value: '', type: 'number' })).toBe(
        'type: `string` → `number`, value: `a` → (empty)',
      );
      expect(await detailOf(old, { type: '', value: '' })).toBe('type: `string` → (empty), value: `a` → (empty)');
      expect(await detailOf(old, { type: 'string', value: '' })).toBe('value: `a` → (empty)');
    });

    it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'])(
      'does not read the inherited property %s of `new` as a value',
      async (key) => {
        // Before: ``constructor: `a` → `function Object() { [native code] }` ``.
        expect(await detailOf({ [key]: 'a' }, {})).toBe('');
        // The key is a value when `new` has it as its own key.
        expect(await detailOf({ [key]: 'a' }, { [key]: '' })).toBe(`${key}: \`a\` → (empty)`);
        expect(await detailOf({ [key]: 'a' }, { [key]: 'b' })).toBe(`${key}: \`a\` → \`b\``);
        expect(await detailOf({ [key]: 'a' }, { [key]: 'a' })).toBe('');
      },
    );

    it('reads the own key `__proto__` of a report file as a value', async () => {
      // `JSON.parse` makes `__proto__` an own key.
      const path = resolve(tmpDir, 'proto.json');
      const text = JSON.stringify(breaking([change({ old: {}, new: {} })])).replace(
        '"old":{},"new":{}',
        '"old":{"__proto__":"a"},"new":{"__proto__":""}',
      );
      expect(text).toContain('"__proto__":"a"');
      writeFileSync(path, text);
      stdoutSpy.mockClear();
      await compatSummaryCommand({ report: path });
      const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
      expect(output).toContain('| `field_type_changed` | `Pet.kind` | __proto__: `a` → (empty) |');
    });

    it('reads an empty message as no message', async () => {
      // Before: an empty cell. `generateReport` writes no `message` key for an empty message.
      expect(await detailOf({ value: 'none' }, { value: '' }, { message: '' })).toBe('value: `none` → (empty)');
      expect(await detailOf({ value: 'none' }, { value: 'zero' }, { message: '' })).toBe('value: `none` → `zero`');
      expect(await detailOf({ value: 'none' }, { value: '' }, { message: null as unknown as string })).toBe(
        'value: `none` → (empty)',
      );
      // As before: a message with text is the cell, and the values are not in it.
      expect(await detailOf({ value: 'none' }, { value: '' }, { message: 'Value changed' })).toBe('Value changed');
      expect(await detailOf({}, {}, { message: 'Symbol removed' })).toBe('Symbol removed');
      // A message of one space is a message.
      expect(await detailOf({ value: 'none' }, { value: '' }, { message: ' ' })).toBe('');
    });

    it('writes the same cell in the soft-risk table and in the additive table', async () => {
      const rows = await rowsOf(
        makeReport({
          summary: { breaking: 0, softRisk: 1, additive: 1 },
          changes: [
            change({ severity: 'soft-risk', symbol: 'Order.None', old: { value: 'none' }, new: { value: '' } }),
            change({ severity: 'additive', symbol: 'Order.Zero', old: { value: '0' }, new: { value: '' } }),
          ],
        }),
      );
      expect(rows).toEqual([
        '| `field_type_changed` | `Order.None` | value: `none` → (empty) |',
        '| `field_type_changed` | `Order.Zero` | value: `0` → (empty) |',
      ]);
    });

    it('keeps a pipe and a backtick of a key and of a value in one cell', async () => {
      stdoutSpy.mockClear();
      const rows = await rowsOf(breaking([change({ old: { 'a|b': 'x|`y`' }, new: { 'a|b': '' } })]));
      expect(rows).toEqual(['| `field_type_changed` | `Pet.kind` | a\\|b: `` x\\|`y` `` → (empty) |']);
      const cells = readTableRow(rows[0]);
      expect(cells).toHaveLength(3);
      expect(readCodeSpans(cells[2])).toEqual(['x|`y`']);
    });

    it('writes the row that docs/cli.md shows', async () => {
      // A checkout can have `\r\n` line endings.
      const docs = readFileSync(fileURLToPath(new URL('../../docs/cli.md', import.meta.url)), 'utf-8').replace(
        /\r\n/g,
        '\n',
      );
      const rows = await rowsOf(
        breaking([
          change({
            category: 'enum_member_value_changed',
            symbol: 'Order.None',
            old: { type: 'string', value: 'none' },
            new: { type: 'number', value: '' },
          }),
        ]),
      );
      expect(rows).toEqual([
        '| `enum_member_value_changed` | `Order.None` | type: `string` → `number`, value: `none` → (empty) |',
      ]);
      expect(docs).toContain(`\n\`\`\`\n${rows[0]}\n\`\`\`\n`);
      // The page gives the two sides of the change as they are in the report.
      expect(docs).toContain('`"old": { "type": "string", "value": "none" }`');
      expect(docs).toContain('`"new": { "type": "number", "value": "" }`');
    });
  });

  it('writes a symbol that holds a backtick or a pipe as one cell', async () => {
    const symbol = 'Pets.`get`|list';
    const rows = await rowsOf(breaking([change({ category: 'symbol_removed', symbol, message: 'Symbol removed' })]));
    expect(rows).toEqual(['| `symbol_removed` | ``Pets.`get`\\|list`` | Symbol removed |']);
    const cells = readTableRow(rows[0]);
    expect(cells).toHaveLength(3);
    expect(readCodeSpans(cells[1])).toEqual([symbol]);
  });

  it('writes such a symbol as one cell of the rollup of two languages', async () => {
    const symbol = 'Pets.`get`|list';
    const removed = change({ category: 'symbol_removed', symbol, message: 'Symbol removed' });
    const rows = await rowsOf(breaking([removed], 'php'), breaking([removed], 'go'));
    expect(rows).toEqual(['| ``Pets.`get`\\|list`` | `symbol_removed` | :x: breaking | :x: breaking |']);
    const cells = readTableRow(rows[0]);
    expect(cells).toHaveLength(4);
    expect(readCodeSpans(cells[0])).toEqual([symbol]);
  });
});

// ---------------------------------------------------------------------------
// Follow-up of #1079: the language of a report and the columns of a rollup
// ---------------------------------------------------------------------------

// Before: `compat-diff` wrote `"language": "unknown"` into each report, and a
// rollup used the language as the key of a column. Two reports with one
// language had one key: the severity of the later report replaced the
// severity of the earlier report. A breaking php report and a soft-risk go
// report gave "Compat check has warnings".
describe('compatSummaryCommand — the language of a report and the columns of a rollup', () => {
  let tmpDir: string;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(os.tmpdir(), 'oagen-compat-summary-language-'));
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    consoleSpy.mockRestore();
    rmSync(tmpDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  type Change = CompatReport['changes'][number];
  type Severity = Change['severity'];

  /** The rename of a parameter of `Auth.check`. Each report has it with its own severity. */
  const renamed = (severity: Severity): Change => ({
    severity,
    category: 'parameter_renamed',
    symbol: 'Auth.check',
    conceptualChangeId: 'chg_parameter_renamed_auth.check_resourceid',
    provenance: 'unknown',
    old: { parameter: 'resourceId' },
    new: { parameter: 'resourceTarget' },
    message: 'Parameter `resourceId` renamed to `resourceTarget` on `Auth.check`',
  });

  /** A `language` value of a report file. `NO_KEY` is a report with no such key. */
  const NO_KEY = Symbol('no key');

  /** A report with the given `language` value and one change for each severity. */
  function reportOf(language: unknown, ...severities: Severity[]): unknown {
    const count = (severity: Severity) => severities.filter((s) => s === severity).length;
    const report: Record<string, unknown> = {
      ...makeReport({
        summary: { breaking: count('breaking'), softRisk: count('soft-risk'), additive: count('additive') },
        changes: severities.map(renamed),
      }),
      language,
    };
    if (language === NO_KEY) delete report.language;
    return report;
  }

  /** Write each report to a file of the given name, and read the summary of the files in that order. */
  async function summaryOf(...files: Array<[name: string, report: unknown]>) {
    const paths = files.map(([name, report]) => {
      const path = join(tmpDir, name);
      writeFileSync(path, JSON.stringify(report));
      return path;
    });
    stdoutSpy.mockClear();
    await compatSummaryCommand({ report: paths.length === 1 ? paths[0] : paths });
    const output: string = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    const lines = output.split('\n');
    return {
      output,
      paths,
      heading: lines[0],
      /** The rows of the table of the reports. */
      reports: lines.filter((line) => /^\| .* \| \d+ \| \d+ \| \d+ \|$/.test(line)),
      /** The heading row of each table of changes. */
      columns: lines.filter((line) => line.startsWith('| Symbol | Category |')),
      /** The row of the rename in the table of changes. */
      rename: lines.filter((line) => line.startsWith('| `Auth.check` |')),
    };
  }

  const FAILED = '## :x: Compat check failed — 1 breaking across 2 languages';
  const BREAKING_CELL = ':x: breaking';
  const SOFT_CELL = ':warning: soft-risk';

  // ── The reports that `compat-diff` writes ─────────────────────────────────

  it('shows the breaking change of php in a rollup of the reports of `compat-diff` for php and go', async () => {
    // The rename of a parameter is breaking in PHP (named arguments) and
    // soft-risk in Go.
    const snapshot = (language: 'php' | 'go', parameter: string): CompatSnapshot => ({
      schemaVersion: COMPAT_SCHEMA_VERSION,
      source: { extractedAt: '2026-01-01T00:00:00.000Z', language },
      policies: getDefaultPolicy(language),
      symbols: [
        {
          id: 'test:Authorization.check',
          kind: 'callable',
          fqName: 'Authorization.check',
          displayName: 'Authorization.check',
          visibility: 'public',
          stability: 'stable',
          sourceKind: 'generated_service_wrapper',
          parameters: [
            {
              publicName: parameter,
              position: 0,
              required: true,
              nullable: false,
              hasDefault: false,
              passing: language === 'php' ? 'named' : 'positional',
              type: { name: 'string' },
              sensitivity: { order: true, publicName: language === 'php', requiredness: true, type: true },
            },
          ],
        },
      ],
    });
    const reports: string[] = [];
    for (const language of ['php', 'go'] as const) {
      const baseline = join(tmpDir, `baseline-${language}.json`);
      const candidate = join(tmpDir, `candidate-${language}.json`);
      const report = join(tmpDir, `compat-report-${language}.json`);
      writeFileSync(baseline, JSON.stringify(snapshot(language, 'resourceId')));
      writeFileSync(candidate, JSON.stringify(snapshot(language, 'resourceTarget')));
      await compatDiffCommand({ baseline, candidate, output: report, failOn: 'none' });
      expect(JSON.parse(readFileSync(report, 'utf-8')).language).toBe(language);
      reports.push(report);
    }

    await compatSummaryCommand({ report: reports });
    const output = stdoutSpy.mock.calls.map((c: unknown[]) => c[0]).join('');
    expect(output).toBe(
      [
        '## :x: Compat check failed — 1 breaking across 2 languages',
        '',
        '| Language | Breaking | Soft-risk | Additive |',
        '| --- | --- | --- | --- |',
        '| php | 1 | 0 | 0 |',
        '| go | 0 | 1 | 0 |',
        '',
        '### Breaking changes',
        '',
        '| Symbol | Category | php | go |',
        '| --- | --- | --- | --- |',
        '| `Authorization.check` | `parameter_renamed` | :x: breaking | :warning: soft-risk |',
        '',
      ].join('\n'),
    );

    // One report: the heading names the language.
    stdoutSpy.mockClear();
    await compatSummaryCommand({ report: reports[0] });
    expect(String(stdoutSpy.mock.calls[0][0]).split('\n')[0]).toBe('## :x: Compat check failed — php');
  });

  // ── Two reports with one language ─────────────────────────────────────────

  describe.each([
    { kind: 'reports of an older version (language `unknown`)', language: 'unknown' as unknown, label: 'unknown' },
    { kind: 'reports with no `language` key', language: NO_KEY as unknown, label: 'unknown' },
    { kind: 'reports with the language `null`', language: null as unknown, label: 'unknown' },
    { kind: 'reports of php', language: 'php' as unknown, label: 'php' },
    { kind: 'reports of a language of a plugin', language: 'pets' as unknown, label: 'pets' },
  ])('two $kind', ({ language, label }) => {
    it('shows the breaking change when the breaking report comes first', async () => {
      const summary = await summaryOf(
        ['first.json', reportOf(language, 'breaking')],
        ['second.json', reportOf(language, 'soft-risk')],
      );
      const [first, second] = summary.paths.map((path) => `${label} (\`${path}\`)`);
      expect(summary.heading).toBe(FAILED);
      expect(summary.reports).toEqual([`| ${first} | 1 | 0 | 0 |`, `| ${second} | 0 | 1 | 0 |`]);
      expect(summary.columns).toEqual([`| Symbol | Category | ${first} | ${second} |`]);
      expect(summary.rename).toEqual([`| \`Auth.check\` | \`parameter_renamed\` | ${BREAKING_CELL} | ${SOFT_CELL} |`]);
      expect(summary.output).toContain('### Breaking changes');
      expect(summary.output).not.toContain('Soft-risk changes');
    });

    it('shows the same severities in the other order of the reports', async () => {
      const summary = await summaryOf(
        ['first.json', reportOf(language, 'soft-risk')],
        ['second.json', reportOf(language, 'breaking')],
      );
      const [first, second] = summary.paths.map((path) => `${label} (\`${path}\`)`);
      expect(summary.heading).toBe(FAILED);
      expect(summary.reports).toEqual([`| ${first} | 0 | 1 | 0 |`, `| ${second} | 1 | 0 | 0 |`]);
      expect(summary.columns).toEqual([`| Symbol | Category | ${first} | ${second} |`]);
      // Before: `:x: breaking` in the two cells.
      expect(summary.rename).toEqual([`| \`Auth.check\` | \`parameter_renamed\` | ${SOFT_CELL} | ${BREAKING_CELL} |`]);
    });
  });

  it('prints the example of docs/cli.md for two reports of an older version', async () => {
    const docs = readFileSync(fileURLToPath(new URL('../../docs/cli.md', import.meta.url)), 'utf-8');
    const start = docs.indexOf('## :x: Compat check failed — 1 breaking across 2 languages\n');
    const example = docs.slice(start, docs.indexOf('\n```', start) + 1);
    expect(example.split('\n')).toHaveLength(13);

    const change = { ...renamed('breaking'), symbol: 'Authorization.check' };
    const report = (severity: Severity) => ({
      ...(reportOf('unknown', severity) as CompatReport),
      changes: [{ ...change, severity }],
    });
    mkdirSync(join(tmpDir, 'php'));
    mkdirSync(join(tmpDir, 'go'));
    const summary = await summaryOf(
      ['php/compat-report.json', report('breaking')],
      ['go/compat-report.json', report('soft-risk')],
    );
    // The docs give the paths as the command got them: relative to the working directory.
    expect(summary.output.split(`${tmpDir}/`).join('')).toBe(example);
  });

  it('reads `unknown` and a report with no `language` key as one language', async () => {
    const summary = await summaryOf(
      ['php.json', reportOf('unknown', 'breaking')],
      ['go.json', reportOf(NO_KEY, 'soft-risk')],
    );
    const [php, go] = summary.paths.map((path) => `unknown (\`${path}\`)`);
    expect(summary.heading).toBe(FAILED);
    expect(summary.reports).toEqual([`| ${php} | 1 | 0 | 0 |`, `| ${go} | 0 | 1 | 0 |`]);
    expect(summary.rename).toEqual([`| \`Auth.check\` | \`parameter_renamed\` | ${BREAKING_CELL} | ${SOFT_CELL} |`]);
  });

  it('gives each of three reports of an older version its own column', async () => {
    const summary = await summaryOf(
      ['node.json', reportOf('unknown')],
      ['php.json', reportOf('unknown', 'breaking')],
      ['go.json', reportOf('unknown', 'soft-risk')],
    );
    const labels = summary.paths.map((path) => `unknown (\`${path}\`)`);
    expect(summary.heading).toBe('## :x: Compat check failed — 1 breaking across 3 languages');
    expect(summary.reports).toEqual([
      `| ${labels[0]} | 0 | 0 | 0 |`,
      `| ${labels[1]} | 1 | 0 | 0 |`,
      `| ${labels[2]} | 0 | 1 | 0 |`,
    ]);
    expect(summary.columns).toEqual([`| Symbol | Category | ${labels.join(' | ')} |`]);
    expect(summary.rename).toEqual([
      `| \`Auth.check\` | \`parameter_renamed\` | — | ${BREAKING_CELL} | ${SOFT_CELL} |`,
    ]);
  });

  it('gives the path only to the reports that share a language', async () => {
    const summary = await summaryOf(
      ['a.json', reportOf('php', 'breaking')],
      ['b.json', reportOf('go', 'soft-risk')],
      ['c.json', reportOf('php', 'soft-risk')],
    );
    const [a, , c] = summary.paths.map((path) => `php (\`${path}\`)`);
    expect(summary.reports).toEqual([`| ${a} | 1 | 0 | 0 |`, '| go | 0 | 1 | 0 |', `| ${c} | 0 | 1 | 0 |`]);
    expect(summary.columns).toEqual([`| Symbol | Category | ${a} | go | ${c} |`]);
    expect(summary.rename).toEqual([
      `| \`Auth.check\` | \`parameter_renamed\` | ${BREAKING_CELL} | ${SOFT_CELL} | ${SOFT_CELL} |`,
    ]);
  });

  it('gives one report that comes two times two columns', async () => {
    const path = join(tmpDir, 'php.json');
    writeFileSync(path, JSON.stringify(reportOf('php', 'breaking')));
    await compatSummaryCommand({ report: [path, path] });
    const lines = stdoutSpy.mock.calls
      .map((c: unknown[]) => c[0])
      .join('')
      .split('\n');
    const label = `php (\`${path}\`)`;
    expect(lines[0]).toBe(FAILED);
    expect(lines).toContain(`| Symbol | Category | ${label} | ${label} |`);
    expect(lines).toContain(`| \`Auth.check\` | \`parameter_renamed\` | ${BREAKING_CELL} | ${BREAKING_CELL} |`);
  });

  it('shows the soft-risk change of two reports of one language when the later report has an additive change', async () => {
    // Before: the two cells said additive, and the heading said "passed".
    const summary = await summaryOf(['a.json', reportOf('php', 'soft-risk')], ['b.json', reportOf('php', 'additive')]);
    expect(summary.heading).toBe('## :warning: Compat check has warnings — 1 soft-risk across 2 languages');
    expect(summary.rename).toEqual([
      '| `Auth.check` | `parameter_renamed` | :warning: soft-risk | :white_check_mark: additive |',
    ]);
  });

  it('keeps the breaking change of a report that has a soft-risk change with the same ID after it', async () => {
    // Before: the php cell said soft-risk, and the heading said "has warnings".
    const summary = await summaryOf(
      ['php.json', reportOf('php', 'breaking', 'soft-risk')],
      ['go.json', reportOf('go', 'soft-risk')],
    );
    expect(summary.heading).toBe(FAILED);
    expect(summary.reports).toEqual(['| php | 1 | 1 | 0 |', '| go | 0 | 1 | 0 |']);
    expect(summary.rename).toEqual([`| \`Auth.check\` | \`parameter_renamed\` | ${BREAKING_CELL} | ${SOFT_CELL} |`]);
  });

  // ── A report that names no language ───────────────────────────────────────

  it.each([
    { name: 'no `language` key', language: NO_KEY as unknown },
    { name: 'the text `unknown`', language: 'unknown' as unknown },
    { name: 'null', language: null as unknown },
    { name: 'an empty string', language: '' as unknown },
    { name: 'a space', language: ' ' as unknown },
    { name: 'a number', language: 3 as unknown },
    { name: 'true', language: true as unknown },
    { name: 'false', language: false as unknown },
    { name: 'an array', language: ['php'] as unknown },
    { name: 'an object', language: { id: 'php' } as unknown },
  ])('shows `unknown` for a report with $name as its language', async ({ language }) => {
    // Before: `undefined`, `null`, no text, `3`, `true`, `false`, `php` and `[object Object]`.
    expect((await summaryOf(['report.json', reportOf(language, 'breaking')])).heading).toBe(
      '## :x: Compat check failed — unknown',
    );
    expect((await summaryOf(['report.json', reportOf(language, 'soft-risk')])).heading).toBe(
      '## :warning: Compat check has warnings — unknown',
    );
    expect((await summaryOf(['report.json', reportOf(language)])).heading).toBe(
      '## :white_check_mark: Compat check passed — unknown',
    );
    // In a rollup with a report that names its language, the label has no path.
    const rollup = await summaryOf(['a.json', reportOf(language, 'breaking')], ['b.json', reportOf('go', 'soft-risk')]);
    expect(rollup.heading).toBe(FAILED);
    expect(rollup.reports).toEqual(['| unknown | 1 | 0 | 0 |', '| go | 0 | 1 | 0 |']);
    expect(rollup.columns).toEqual(['| Symbol | Category | unknown | go |']);
    expect(rollup.rename).toEqual([`| \`Auth.check\` | \`parameter_renamed\` | ${BREAKING_CELL} | ${SOFT_CELL} |`]);
  });

  // ── Reports that name different languages: as before ──────────────────────

  it('keeps the rollup of reports with different languages', async () => {
    const summary = await summaryOf(
      ['php.json', reportOf('php', 'breaking')],
      ['go.json', reportOf('go', 'soft-risk')],
      ['python.json', reportOf('python', 'breaking')],
      ['ruby.json', reportOf('ruby')],
    );
    expect(summary.output).toBe(
      [
        '## :x: Compat check failed — 1 breaking across 4 languages',
        '',
        '| Language | Breaking | Soft-risk | Additive |',
        '| --- | --- | --- | --- |',
        '| php | 1 | 0 | 0 |',
        '| go | 0 | 1 | 0 |',
        '| python | 1 | 0 | 0 |',
        '| ruby | 0 | 0 | 0 |',
        '',
        '### Breaking changes',
        '',
        '| Symbol | Category | php | go | python | ruby |',
        '| --- | --- | --- | --- | --- | --- |',
        '| `Auth.check` | `parameter_renamed` | :x: breaking | :warning: soft-risk | :x: breaking | — |',
        '',
      ].join('\n'),
    );
  });

  it('keeps the warning of a rollup with no breaking change', async () => {
    const summary = await summaryOf(
      ['php.json', reportOf('php', 'soft-risk')],
      ['go.json', reportOf('go', 'additive')],
    );
    expect(summary.heading).toBe('## :warning: Compat check has warnings — 1 soft-risk across 2 languages');
    expect(summary.rename).toEqual([
      '| `Auth.check` | `parameter_renamed` | :warning: soft-risk | :white_check_mark: additive |',
    ]);
    const clean = await summaryOf(['a.json', reportOf('unknown')], ['b.json', reportOf('unknown')]);
    expect(clean.heading).toBe('## :white_check_mark: Compat check passed — 2 languages');
    expect(clean.reports.map((row) => readTableRow(row).slice(1))).toEqual([
      ['0', '0', '0'],
      ['0', '0', '0'],
    ]);
  });

  it('keeps the heading of one report that names its language', async () => {
    for (const language of ['node', 'php', 'pets', 'node|deno']) {
      expect((await summaryOf(['report.json', reportOf(language, 'breaking')])).heading).toBe(
        `## :x: Compat check failed — ${language}`,
      );
    }
  });

  // ── A label is one table cell ─────────────────────────────────────────────

  it.each([
    { name: 'a pipe', language: 'node|deno', cell: 'node\\|deno', read: 'node|deno' },
    { name: 'a backslash and a pipe', language: 'node\\|deno', cell: 'node\\\\|deno', read: 'node\\|deno' },
    { name: 'two pipes', language: '|node||', cell: '\\|node\\|\\|', read: '|node||' },
    { name: 'a line feed', language: 'node\ndeno', cell: 'node deno', read: 'node deno' },
    { name: 'a carriage return and a line feed', language: 'node\r\ndeno', cell: 'node deno', read: 'node deno' },
    { name: 'a backtick', language: 'node`deno', cell: 'node`deno', read: 'node`deno' },
  ])('writes a language with $name as one cell', async ({ language, cell, read }) => {
    // Before: `node|deno` gave five cells for four columns.
    const summary = await summaryOf(
      ['a.json', reportOf(language, 'breaking')],
      ['b.json', reportOf('go', 'soft-risk')],
    );
    expect(summary.reports).toEqual([`| ${cell} | 1 | 0 | 0 |`, '| go | 0 | 1 | 0 |']);
    expect(summary.columns).toEqual([`| Symbol | Category | ${cell} | go |`]);
    expect(readTableRow(summary.reports[0])).toEqual([read, '1', '0', '0']);
    expect(readTableRow(summary.columns[0])).toEqual(['Symbol', 'Category', read, 'go']);
    expect(readTableRow(summary.rename[0])).toHaveLength(4);
  });

  it('writes the path of a shared language as a code span in one cell', async () => {
    // A file name with a pipe and a backtick.
    const summary = await summaryOf(
      ['re|port`a.json', reportOf('node|deno', 'breaking')],
      ['re|port`b.json', reportOf('node|deno', 'soft-risk')],
    );
    expect(summary.heading).toBe(FAILED);
    for (const [index, counts] of [
      ['1', '0', '0'],
      ['0', '1', '0'],
    ].entries()) {
      const cells = readTableRow(summary.reports[index]);
      expect(cells).toHaveLength(4);
      expect(cells.slice(1)).toEqual(counts);
      expect(cells[0].startsWith('node|deno (')).toBe(true);
      expect(readCodeSpans(cells[0])).toEqual([summary.paths[index]]);
    }
    const columns = readTableRow(summary.columns[0]);
    expect(columns).toHaveLength(4);
    expect(columns.slice(2).map((cell) => readCodeSpans(cell))).toEqual(summary.paths.map((path) => [path]));
    expect(readTableRow(summary.rename[0])).toEqual(['`Auth.check`', '`parameter_renamed`', BREAKING_CELL, SOFT_CELL]);
  });
});
