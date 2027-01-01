/**
 * Report generation for compatibility verification.
 *
 * Produces machine-readable JSON reports, human-readable terminal summaries,
 * and conceptual cross-language summaries.
 */

import type { LanguageId } from './ir.js';
import type { CompatChangeSeverity, CompatChangeCategory, CompatProvenance } from './config.js';
import type { CompatDiffResult } from './differ.js';
import { buildConceptualRollup, highestSeverity, summarizeConceptualChanges } from './concepts.js';

// ---------------------------------------------------------------------------
// Machine-readable report
// ---------------------------------------------------------------------------

/** Machine-readable compat report for a single language. */
export interface CompatReport {
  schemaVersion: string;
  language: string;
  summary: {
    breaking: number;
    softRisk: number;
    additive: number;
  };
  changes: CompatReportChange[];
}

/** A single change entry in the machine-readable report. */
export interface CompatReportChange {
  severity: CompatChangeSeverity;
  category: CompatChangeCategory;
  symbol: string;
  conceptualChangeId: string;
  provenance: CompatProvenance;
  old: Record<string, string>;
  new: Record<string, string>;
  message?: string;
  /** Spec-level remediation hint when a recognized upstream pattern was detected. */
  remediation?: string;
}

/** The `language` of a report that names no language. */
export const UNKNOWN_LANGUAGE = 'unknown';

/**
 * The language that `value` names, or nothing.
 *
 * A language is a string with text. Each other value names no language: a key
 * that is absent, `null`, an empty string, a string of spaces, a number, a
 * boolean, an array, an object. A snapshot and a report are JSON files that a
 * person or another tool can write, so the value can be of each kind.
 */
export function languageName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * The language of a report that a command reads: the language that its
 * `language` names, or `unknown`.
 *
 * `generateReport` writes the same text for a report with no language. Thus a
 * report with no `language` key reads as a report that says `unknown`.
 */
export function reportLanguage(report: { language?: unknown }): string {
  return languageName(report.language) ?? UNKNOWN_LANGUAGE;
}

/**
 * Generate a machine-readable compat report from a diff result.
 *
 * `language` is the language of the comparison. A report with no language
 * says `unknown`.
 */
export function generateReport(diff: CompatDiffResult, language?: string): CompatReport {
  return {
    schemaVersion: '1',
    language: languageName(language) ?? UNKNOWN_LANGUAGE,
    summary: diff.summary,
    changes: diff.changes.map((c) => ({
      severity: c.severity,
      category: c.category,
      symbol: c.symbol,
      conceptualChangeId: c.conceptualChangeId,
      provenance: c.provenance,
      old: c.old,
      new: c.new,
      ...(c.message ? { message: c.message } : {}),
      ...(c.remediation ? { remediation: c.remediation } : {}),
    })),
  };
}

// ---------------------------------------------------------------------------
// Human-readable terminal summary
// ---------------------------------------------------------------------------

/** Generate a human-readable summary string for terminal output. */
export function formatHumanSummary(diff: CompatDiffResult, opts?: { explain?: boolean; language?: string }): string {
  const lines: string[] = [];

  lines.push(`Compat report${opts?.language ? ` for ${opts.language}` : ''}:`);
  lines.push(
    `  ${diff.summary.breaking} breaking, ${diff.summary.softRisk} soft-risk, ${diff.summary.additive} additive`,
  );

  if (diff.changes.length === 0) {
    lines.push('  No compatibility changes detected.');
    return lines.join('\n');
  }

  // Group by severity for display
  const breaking = diff.changes.filter((c) => c.severity === 'breaking');
  const softRisk = diff.changes.filter((c) => c.severity === 'soft-risk');
  const additive = diff.changes.filter((c) => c.severity === 'additive');

  if (breaking.length > 0) {
    lines.push('');
    lines.push('  Breaking:');
    for (const c of breaking) {
      lines.push(`    [${c.category}] ${c.symbol} — ${c.message}`);
      if (c.remediation) {
        lines.push(`      hint: ${c.remediation}`);
      }
      if (opts?.explain && c.provenance !== 'unknown') {
        lines.push(`      provenance: ${c.provenance}`);
      }
    }
  }

  if (softRisk.length > 0) {
    lines.push('');
    lines.push('  Soft-risk:');
    for (const c of softRisk) {
      lines.push(`    [${c.category}] ${c.symbol} — ${c.message}`);
      if (c.remediation) {
        lines.push(`      hint: ${c.remediation}`);
      }
      if (opts?.explain && c.provenance !== 'unknown') {
        lines.push(`      provenance: ${c.provenance}`);
      }
    }
  }

  if (additive.length > 0) {
    lines.push('');
    lines.push(`  Additive: ${additive.length} new symbol(s)`);
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Conceptual cross-language summary
// ---------------------------------------------------------------------------

/** Conceptual cross-language report. */
export interface ConceptualReport {
  conceptualChanges: {
    id: string;
    symbol: string;
    category: CompatChangeCategory;
    impact: Partial<Record<LanguageId, CompatChangeSeverity>>;
  }[];
}

/** Generate a conceptual cross-language report from multiple per-language results. */
export function generateConceptualReport(
  perLanguageResults: Array<{ diff: CompatDiffResult; language: LanguageId }>,
): ConceptualReport {
  const rollup = buildConceptualRollup(perLanguageResults);
  return {
    conceptualChanges: rollup.conceptualChanges.map((c) => ({
      id: c.id,
      symbol: c.symbol,
      category: c.category,
      impact: c.impact,
    })),
  };
}

/** Format a conceptual cross-language summary for terminal output. */
export function formatConceptualSummary(
  perLanguageResults: Array<{ diff: CompatDiffResult; language: LanguageId }>,
): string {
  const rollup = buildConceptualRollup(perLanguageResults);
  const summary = summarizeConceptualChanges(rollup);
  const lines: string[] = [];

  lines.push('Cross-language conceptual summary:');
  lines.push(`  ${summary.breaking} breaking, ${summary.softRisk} soft-risk, ${summary.additive} additive`);

  if (rollup.conceptualChanges.length === 0) {
    lines.push('  No cross-language changes.');
    return lines.join('\n');
  }

  for (const change of rollup.conceptualChanges) {
    const sev = highestSeverity(change);
    const impactStr = Object.entries(change.impact)
      .map(([lang, s]) => `${lang}: ${s}`)
      .join(', ');
    lines.push(`  [${sev}] ${change.category}: ${change.symbol}`);
    lines.push(`    impact: ${impactStr}`);
  }

  return lines.join('\n');
}
