import { writeFileSync } from 'node:fs';
import { preservationScore } from './preserved-symbols.js';
import type { VerifyDiagnostics, CompatCheckResult } from './types.js';

/**
 * The summary of one compat check, for the `compat:` line of `verify` and
 * for `verify-diagnostics.json`.
 *
 * `totalBaselineSymbols` and `preservedSymbols` count symbols of the
 * baseline (`CompatCheckResult.symbols`). They do not count changes: a
 * check with no change has each compared symbol preserved, and not zero of
 * zero.
 */
export function summarizeCompatCheck(result: CompatCheckResult): NonNullable<VerifyDiagnostics['compatCheck']> {
  const violationsByCategory: Record<string, number> = {};
  const violationsBySeverity: Record<string, number> = {};
  for (const c of result.diff.changes) {
    violationsByCategory[c.category] = (violationsByCategory[c.category] ?? 0) + 1;
    violationsBySeverity[c.severity] = (violationsBySeverity[c.severity] ?? 0) + 1;
  }

  return {
    totalBaselineSymbols: result.symbols.compared,
    preservedSymbols: result.symbols.preserved,
    preservationScore: preservationScore(result.symbols),
    violationsByCategory,
    violationsBySeverity,
    additions: result.diff.summary.additive,
    scopedToSpec: result.scopedToSpec,
    ...(result.scopedSymbolCount !== undefined ? { scopedSymbolCount: result.scopedSymbolCount } : {}),
  };
}

export function setRetryDiagnostics(
  diagData: VerifyDiagnostics,
  attempt: number,
  converged: boolean,
  finalScore: number,
  patchedPerIteration: number[],
): void {
  diagData.retryLoop = { attempts: attempt, converged, finalScore, patchedPerIteration };
}

export function writeDiagnostics(data: VerifyDiagnostics, filePath: string = 'verify-diagnostics.json'): void {
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
}
