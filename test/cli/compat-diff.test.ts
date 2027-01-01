import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import { compatDiffCommand } from '../../src/cli/compat-diff.js';
import { COMPAT_SCHEMA_VERSION } from '../../src/compat/schema.js';
import type { CompatSnapshot } from '../../src/compat/ir.js';

function makeSnapshot(overrides?: Partial<CompatSnapshot>): CompatSnapshot {
  return {
    schemaVersion: COMPAT_SCHEMA_VERSION,
    source: { extractedAt: '2026-01-01T00:00:00.000Z' },
    policies: {
      callerUsesParamNames: false,
      constructorOrderMatters: false,
      constructorParameterNamesArePublicApi: false,
      methodParameterNamesArePublicApi: false,
      overloadsArePublicApi: true,
      arityIsPublicApi: false,
    },
    symbols: [],
    ...overrides,
  };
}

describe('compatDiffCommand', () => {
  let tmpDir: string;
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = resolve(os.tmpdir(), `oagen-compat-diff-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('diffs two identical snapshots with no changes', async () => {
    const snapshot = makeSnapshot({
      symbols: [
        {
          id: 'class:Client',
          kind: 'service_accessor',
          fqName: 'Client',
          displayName: 'Client',
          visibility: 'public',
          stability: 'stable',
          sourceKind: 'generated_service_wrapper',
        },
      ],
    });
    const baselinePath = resolve(tmpDir, 'baseline.json');
    const candidatePath = resolve(tmpDir, 'candidate.json');
    writeFileSync(baselinePath, JSON.stringify(snapshot));
    writeFileSync(candidatePath, JSON.stringify(snapshot));

    await compatDiffCommand({ baseline: baselinePath, candidate: candidatePath });

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Compat report'));
    expect(process.exitCode).toBeUndefined();
  });

  it('detects symbol removal as breaking', async () => {
    const baseline = makeSnapshot({
      symbols: [
        {
          id: 'class:Removed',
          kind: 'service_accessor',
          fqName: 'Removed',
          displayName: 'Removed',
          visibility: 'public',
          stability: 'stable',
          sourceKind: 'generated_service_wrapper',
        },
      ],
    });
    const candidate = makeSnapshot({ symbols: [] });

    const baselinePath = resolve(tmpDir, 'baseline.json');
    const candidatePath = resolve(tmpDir, 'candidate.json');
    writeFileSync(baselinePath, JSON.stringify(baseline));
    writeFileSync(candidatePath, JSON.stringify(candidate));

    // Reset exitCode before test
    process.exitCode = undefined;

    await compatDiffCommand({ baseline: baselinePath, candidate: candidatePath, failOn: 'breaking' });

    expect(process.exitCode).toBe(1);

    // Clean up exitCode
    process.exitCode = undefined;
  });

  it('writes machine-readable report when --output is provided', async () => {
    const snapshot = makeSnapshot({
      symbols: [
        {
          id: 'class:Client',
          kind: 'service_accessor',
          fqName: 'Client',
          displayName: 'Client',
          visibility: 'public',
          stability: 'stable',
          sourceKind: 'generated_service_wrapper',
        },
      ],
    });
    const baselinePath = resolve(tmpDir, 'baseline.json');
    const candidatePath = resolve(tmpDir, 'candidate.json');
    const reportPath = resolve(tmpDir, 'report.json');
    writeFileSync(baselinePath, JSON.stringify(snapshot));
    writeFileSync(candidatePath, JSON.stringify(snapshot));

    await compatDiffCommand({ baseline: baselinePath, candidate: candidatePath, output: reportPath });

    const report = JSON.parse(readFileSync(reportPath, 'utf-8'));
    expect(report.schemaVersion).toBe('1');
    expect(report.summary).toBeDefined();
    expect(Array.isArray(report.changes)).toBe(true);
  });

  it('does not fail when failOn is none', async () => {
    const baseline = makeSnapshot({
      symbols: [
        {
          id: 'class:Removed',
          kind: 'service_accessor',
          fqName: 'Removed',
          displayName: 'Removed',
          visibility: 'public',
          stability: 'stable',
          sourceKind: 'generated_service_wrapper',
        },
      ],
    });
    const candidate = makeSnapshot({ symbols: [] });

    const baselinePath = resolve(tmpDir, 'baseline.json');
    const candidatePath = resolve(tmpDir, 'candidate.json');
    writeFileSync(baselinePath, JSON.stringify(baseline));
    writeFileSync(candidatePath, JSON.stringify(candidate));

    process.exitCode = undefined;

    await compatDiffCommand({ baseline: baselinePath, candidate: candidatePath, failOn: 'none' });

    expect(process.exitCode).toBeUndefined();
  });

  it('throws on invalid baseline snapshot', async () => {
    const baselinePath = resolve(tmpDir, 'baseline.json');
    const candidatePath = resolve(tmpDir, 'candidate.json');
    writeFileSync(baselinePath, JSON.stringify({ invalid: true }));
    writeFileSync(candidatePath, JSON.stringify(makeSnapshot()));

    await expect(compatDiffCommand({ baseline: baselinePath, candidate: candidatePath })).rejects.toThrow(
      'Invalid baseline snapshot',
    );
  });

  it('throws on invalid candidate snapshot', async () => {
    const baselinePath = resolve(tmpDir, 'baseline.json');
    const candidatePath = resolve(tmpDir, 'candidate.json');
    writeFileSync(baselinePath, JSON.stringify(makeSnapshot()));
    writeFileSync(candidatePath, JSON.stringify({ invalid: true }));

    await expect(compatDiffCommand({ baseline: baselinePath, candidate: candidatePath })).rejects.toThrow(
      'Invalid candidate snapshot',
    );
  });
});

// ---------------------------------------------------------------------------
// Follow-up of #1079: the language of the report
// ---------------------------------------------------------------------------

// Before: the report of each run said `"language": "unknown"`, also when the
// two snapshots named their language.
describe('compatDiffCommand — the language of the report', () => {
  let tmpDir: string;
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(os.tmpdir(), 'oagen-compat-diff-language-'));
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    rmSync(tmpDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  /** A value of `source.language`. `ABSENT` is a source with no such key. */
  const ABSENT = Symbol('absent');
  type Language = unknown;

  /** A snapshot with one service accessor for each name, and the given `source.language`. */
  function snapshotOf(language: Language, names: string[]): unknown {
    const snapshot = makeSnapshot({
      symbols: names.map((name) => ({
        id: `class:${name}`,
        kind: 'service_accessor' as const,
        fqName: name,
        displayName: name,
        visibility: 'public' as const,
        stability: 'stable' as const,
        sourceKind: 'generated_service_wrapper' as const,
      })),
    });
    return language === ABSENT ? snapshot : { ...snapshot, source: { ...snapshot.source, language } };
  }

  /** Run the command for a baseline that loses the symbol `Removed`, and read the report. */
  async function reportOf(baselineLanguage: Language, candidateLanguage: Language, failOn?: string) {
    const baselinePath = join(tmpDir, 'baseline.json');
    const candidatePath = join(tmpDir, 'candidate.json');
    const reportPath = join(tmpDir, 'report.json');
    writeFileSync(baselinePath, JSON.stringify(snapshotOf(baselineLanguage, ['Client', 'Removed'])));
    writeFileSync(candidatePath, JSON.stringify(snapshotOf(candidateLanguage, ['Client'])));
    await compatDiffCommand({ baseline: baselinePath, candidate: candidatePath, output: reportPath, failOn });
    const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as { language: unknown; summary: unknown };
    return { language: report.language, summary: report.summary, exitCode: process.exitCode };
  }

  const REMOVED = { breaking: 1, softRisk: 0, additive: 0 };

  it.each([
    { name: 'the two snapshots name php', baseline: 'php', candidate: 'php', language: 'php' },
    { name: 'the two snapshots name go', baseline: 'go', candidate: 'go', language: 'go' },
    { name: 'the two snapshots name node', baseline: 'node', candidate: 'node', language: 'node' },
    { name: 'a language of a plugin', baseline: 'pets', candidate: 'pets', language: 'pets' },
    { name: 'a language with a pipe', baseline: 'node|deno', candidate: 'node|deno', language: 'node|deno' },
    // The baseline comes first: the differ classifies with its language.
    { name: 'only the baseline names a language', baseline: 'php', candidate: ABSENT, language: 'php' },
    { name: 'the baseline names php, the candidate names go', baseline: 'php', candidate: 'go', language: 'php' },
    { name: 'the baseline names go, the candidate names php', baseline: 'go', candidate: 'php', language: 'go' },
    // A baseline of before `source.language`: the candidate names the language.
    { name: 'only the candidate names a language', baseline: ABSENT, candidate: 'php', language: 'php' },
    { name: 'the baseline has an empty language', baseline: '', candidate: 'php', language: 'php' },
    { name: 'the baseline has the language null', baseline: null, candidate: 'go', language: 'go' },
    // No snapshot names a language.
    { name: 'no snapshot names a language', baseline: ABSENT, candidate: ABSENT, language: 'unknown' },
    { name: 'the language is an empty string', baseline: '', candidate: '', language: 'unknown' },
    { name: 'the language is a space', baseline: ' ', candidate: ' ', language: 'unknown' },
    { name: 'the language is null', baseline: null, candidate: null, language: 'unknown' },
    { name: 'the language is a number', baseline: 3, candidate: 3, language: 'unknown' },
    { name: 'the language is true', baseline: true, candidate: true, language: 'unknown' },
    { name: 'the language is false', baseline: false, candidate: false, language: 'unknown' },
    { name: 'the language is an array', baseline: ['php'], candidate: ['php'], language: 'unknown' },
    { name: 'the language is an object', baseline: { id: 'php' }, candidate: { id: 'php' }, language: 'unknown' },
  ])('$name: the report says $language', async ({ baseline, candidate, language }) => {
    // The changes and the exit code do not depend on the language of the report.
    expect(await reportOf(baseline, candidate)).toEqual({ language, summary: REMOVED, exitCode: 1 });
  });

  it('writes the language with each fail level', async () => {
    expect(await reportOf('php', 'php', 'none')).toEqual({ language: 'php', summary: REMOVED, exitCode: undefined });
    expect(await reportOf('php', 'php', 'breaking')).toEqual({ language: 'php', summary: REMOVED, exitCode: 1 });
    process.exitCode = undefined;
    expect(await reportOf('php', 'php', 'soft-risk')).toEqual({ language: 'php', summary: REMOVED, exitCode: 1 });
  });

  it('writes the language of a report with no change', async () => {
    const baselinePath = join(tmpDir, 'baseline.json');
    const reportPath = join(tmpDir, 'report.json');
    writeFileSync(baselinePath, JSON.stringify(snapshotOf('ruby', ['Client'])));
    await compatDiffCommand({ baseline: baselinePath, candidate: baselinePath, output: reportPath });
    expect(JSON.parse(readFileSync(reportPath, 'utf-8'))).toEqual({
      schemaVersion: '1',
      language: 'ruby',
      summary: { breaking: 0, softRisk: 0, additive: 0 },
      changes: [],
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the same lines to the terminal', async () => {
    await reportOf('php', 'php');
    const lines = consoleSpy.mock.calls.map((call: unknown[]) => String(call[0]).split('\n')[0]);
    expect(lines).toEqual(['Compat report:', `Report written to ${join(tmpDir, 'report.json')}`]);
  });
});
