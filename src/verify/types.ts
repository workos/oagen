import type { Violation } from '../compat/types.js';
import type { CompatDiffResult } from '../compat/differ.js';
import type { CompatVerdict } from '../compat/policy.js';
import type { PreservedSymbols } from './preserved-symbols.js';

export interface VerifyDiagnostics {
  compatCheck?: {
    /**
     * The count of the baseline symbols that the compat check compares: the
     * classes, the interfaces, the type aliases and the enums. With
     * `scopedToSpec`, it is `scopedSymbolCount`.
     */
    totalBaselineSymbols: number;
    /**
     * The count of those symbols that the SDK preserves: no breaking change
     * and no soft-risk change names the symbol or one of its members.
     */
    preservedSymbols: number;
    /**
     * `preservedSymbols` as a percentage of `totalBaselineSymbols`. It is
     * 100 only when the two counts are equal, or when no symbol is compared.
     */
    preservationScore: number;
    violationsByCategory: Record<string, number>;
    violationsBySeverity: Record<string, number>;
    additions: number;
    scopedToSpec: boolean;
    scopedSymbolCount?: number;
  };
  stalenessCheck?: {
    staleSymbolCount: number;
    staleSymbols: string[];
  };
  smokeCheck?: {
    passed: boolean;
    findingsCount?: number;
    compileErrors?: boolean;
  };
  retryLoop?: {
    attempts: number;
    converged: boolean;
    finalScore: number;
    patchedPerIteration: number[];
  };
}

/**
 * The result of one compat check. `failing` and `approved` are what the fail
 * policy of the check says about the changes of `diff`
 * (`applyCompatFailPolicy`).
 */
export interface CompatCheckResult extends CompatVerdict {
  /** No change fails the check: `failing` is empty. */
  passed: boolean;
  diff: CompatDiffResult;
  scopedToSpec: boolean;
  scopedSymbolCount?: number;
  /**
   * The count of the baseline symbols that the check compares, and of the
   * ones that the SDK preserves (`countPreservedSymbols`).
   */
  symbols: PreservedSymbols;
}

export interface OverlayRetryResult {
  status: 'passed' | 'max-retries' | 'no-patchable' | 'stalled';
  attempts: number;
  patchedPerIteration: number[];
  compatResult: CompatCheckResult;
}

export interface SmokeCheckResult {
  passed: boolean;
  findingsCount?: number;
  compileErrors?: boolean;
  baselinePath: string;
  generatedBaseline: boolean;
}

export interface StalenessCheckResult {
  violations: Violation[];
}
