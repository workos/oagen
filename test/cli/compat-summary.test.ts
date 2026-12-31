import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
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
