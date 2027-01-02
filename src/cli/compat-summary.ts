import { readFileSync, writeFileSync } from 'node:fs';
import { reportLanguage } from '../compat/report.js';
import type { CompatReport, CompatReportChange } from '../compat/report.js';
import type { CompatDiffResult } from '../compat/differ.js';
import type { LanguageId } from '../compat/ir.js';
import type { CompatChangeSeverity } from '../compat/config.js';
import { buildConceptualRollup, highestSeverity, summarizeConceptualChanges } from '../compat/concepts.js';
import { codeSpan, tableCell } from '../utils/markdown.js';

/**
 * Format compat report(s) as a markdown PR comment.
 *
 * Single report:
 *   oagen compat-summary --report node-report.json | gh pr comment --body-file -
 *
 * Multiple reports (cross-language rollup):
 *   oagen compat-summary --report php.json --report python.json --report go.json
 */
export async function compatSummaryCommand(opts: { report: string | string[]; output?: string }): Promise<void> {
  const paths = Array.isArray(opts.report) ? opts.report : [opts.report];
  const reports = paths.map((p) => JSON.parse(readFileSync(p, 'utf-8')) as CompatReport);

  const md = reports.length === 1 ? formatSingleReport(reports[0]) : formatCrossLanguageRollup(reports, paths);

  if (opts.output) {
    writeFileSync(opts.output, md);
    console.log(`Summary written to ${opts.output}`);
  } else {
    process.stdout.write(md);
  }
}

// ---------------------------------------------------------------------------
// Single-language report
// ---------------------------------------------------------------------------

function formatSingleReport(report: CompatReport): string {
  const lines: string[] = [];
  const { breaking, softRisk, additive } = report.summary;
  const total = breaking + softRisk + additive;
  const language = reportLanguage(report);

  if (breaking > 0) {
    lines.push(`## :x: Compat check failed — ${language}`);
  } else if (softRisk > 0) {
    lines.push(`## :warning: Compat check has warnings — ${language}`);
  } else {
    lines.push(`## :white_check_mark: Compat check passed — ${language}`);
  }

  lines.push('');
  lines.push('| Severity | Count |');
  lines.push('| --- | --- |');
  lines.push(`| Breaking | ${breaking} |`);
  lines.push(`| Soft-risk | ${softRisk} |`);
  lines.push(`| Additive | ${additive} |`);
  lines.push(`| **Total** | **${total}** |`);

  if (total === 0) {
    lines.push('');
    lines.push('No compatibility changes detected.');
    return lines.join('\n') + '\n';
  }

  const breakingChanges = report.changes.filter((c) => c.severity === 'breaking');
  if (breakingChanges.length > 0) {
    lines.push('');
    lines.push('### Breaking changes');
    lines.push('');
    lines.push(formatChangesTable(breakingChanges));
  }

  const softRiskChanges = report.changes.filter((c) => c.severity === 'soft-risk');
  if (softRiskChanges.length > 0) {
    lines.push('');
    lines.push('<details>');
    lines.push(`<summary>Soft-risk changes (${softRiskChanges.length})</summary>`);
    lines.push('');
    lines.push(formatChangesTable(softRiskChanges));
    lines.push('</details>');
  }

  const additiveChanges = report.changes.filter((c) => c.severity === 'additive');
  if (additiveChanges.length > 0) {
    lines.push('');
    lines.push('<details>');
    lines.push(`<summary>Additive changes (${additiveChanges.length})</summary>`);
    lines.push('');
    lines.push(formatChangesTable(additiveChanges));
    lines.push('</details>');
  }

  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Cross-language rollup
// ---------------------------------------------------------------------------

/** One column of a rollup. Each report has one column. */
interface RollupColumn {
  /** The key of the report in the `impact` of a conceptual change. */
  key: string;
  /** The text of the table cell that names the report. */
  label: string;
}

/**
 * The columns of a rollup, one for each report, in the order of the reports.
 *
 * The key of a column is the position of its report, and not the language.
 * Two reports can name one language: each report of an older version says
 * `unknown`, and a person can give two reports of one SDK. With the language
 * as the key, the severity of the later report replaces the severity of the
 * earlier report, and a breaking change can show as a soft-risk change.
 *
 * The label of a column is the language of its report. When two reports name
 * one language, the label of each gives the path of its file too, so a
 * reader can tell the columns apart. `tableCell` writes the label, as it
 * writes each other cell: a `|` in a language or in a path does not start a
 * new cell.
 */
function rollupColumns(reports: CompatReport[], paths: string[]): RollupColumn[] {
  const languages = reports.map(reportLanguage);
  const reportCount = new Map<string, number>();
  for (const language of languages) reportCount.set(language, (reportCount.get(language) ?? 0) + 1);
  return languages.map((language, index) => {
    const shared = (reportCount.get(language) ?? 0) > 1;
    const text = shared ? `${language} (${codeSpan(paths[index])})` : language;
    return { key: String(index), label: tableCell(text) };
  });
}

function formatCrossLanguageRollup(reports: CompatReport[], paths: string[]): string {
  const columns = rollupColumns(reports, paths);

  // Convert reports to the shape buildConceptualRollup expects. The key of
  // a report is the key of its column.
  const perLanguage = reports.map((r, index) => ({
    diff: { changes: r.changes, summary: r.summary } as CompatDiffResult,
    language: columns[index].key as LanguageId,
  }));
  const rollup = buildConceptualRollup(perLanguage);
  const summary = summarizeConceptualChanges(rollup);

  const lines: string[] = [];

  // Header
  if (summary.breaking > 0) {
    lines.push(`## :x: Compat check failed — ${summary.breaking} breaking across ${columns.length} languages`);
  } else if (summary.softRisk > 0) {
    lines.push(
      `## :warning: Compat check has warnings — ${summary.softRisk} soft-risk across ${columns.length} languages`,
    );
  } else {
    lines.push(`## :white_check_mark: Compat check passed — ${columns.length} languages`);
  }

  lines.push('');

  // Per-language summary table
  lines.push('| Language | Breaking | Soft-risk | Additive |');
  lines.push('| --- | --- | --- | --- |');
  reports.forEach((r, index) => {
    lines.push(`| ${columns[index].label} | ${r.summary.breaking} | ${r.summary.softRisk} | ${r.summary.additive} |`);
  });

  if (rollup.conceptualChanges.length === 0) {
    lines.push('');
    lines.push('No compatibility changes detected.');
    return lines.join('\n') + '\n';
  }

  // Conceptual changes table with per-language severity
  const breakingConcepts = rollup.conceptualChanges.filter((c) => highestSeverity(c) === 'breaking');
  if (breakingConcepts.length > 0) {
    lines.push('');
    lines.push('### Breaking changes');
    lines.push('');
    lines.push(formatConceptualTable(breakingConcepts, columns));
  }

  const softRiskConcepts = rollup.conceptualChanges.filter((c) => highestSeverity(c) === 'soft-risk');
  if (softRiskConcepts.length > 0) {
    lines.push('');
    lines.push('<details>');
    lines.push(`<summary>Soft-risk changes (${softRiskConcepts.length})</summary>`);
    lines.push('');
    lines.push(formatConceptualTable(softRiskConcepts, columns));
    lines.push('</details>');
  }

  const additiveConcepts = rollup.conceptualChanges.filter((c) => highestSeverity(c) === 'additive');
  if (additiveConcepts.length > 0) {
    lines.push('');
    lines.push('<details>');
    lines.push(`<summary>Additive changes (${additiveConcepts.length})</summary>`);
    lines.push('');
    lines.push(formatConceptualTable(additiveConcepts, columns));
    lines.push('</details>');
  }

  return lines.join('\n') + '\n';
}

function formatConceptualTable(
  concepts: Array<{ symbol: string; category: string; impact: Partial<Record<string, CompatChangeSeverity>> }>,
  columns: RollupColumn[],
): string {
  const lines: string[] = [];
  const langHeaders = columns.map((column) => column.label).join(' | ');
  lines.push(`| Symbol | Category | ${langHeaders} |`);
  lines.push(`| --- | --- | ${columns.map(() => '---').join(' | ')} |`);
  for (const c of concepts) {
    const severities = columns.map((column) => severityIcon(c.impact[column.key])).join(' | ');
    lines.push(`| ${codeCell(c.symbol)} | ${codeCell(c.category)} | ${severities} |`);
  }
  return lines.join('\n');
}

function severityIcon(severity: CompatChangeSeverity | undefined): string {
  if (!severity) return '—';
  switch (severity) {
    case 'breaking':
      return ':x: breaking';
    case 'soft-risk':
      return ':warning: soft-risk';
    case 'additive':
      return ':white_check_mark: additive';
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function formatChangesTable(changes: CompatReportChange[]): string {
  const lines: string[] = [];
  lines.push('| Category | Symbol | Detail |');
  lines.push('| --- | --- | --- |');
  for (const c of changes) {
    // An empty message is no message: `generateReport` writes no `message`
    // key for it. The cell then shows the values of `old` and `new`.
    const message = c.message === '' ? undefined : c.message;
    const detail = message ?? formatOldNew(c.old, c.new);
    lines.push(`| ${codeCell(c.category)} | ${codeCell(c.symbol)} | ${tableCell(detail)} |`);
  }
  return lines.join('\n');
}

/**
 * The `Detail` text of a change with no message: each key of `old` that
 * `new` has too, when the two values are not equal.
 *
 * `new` has a key when the key is its own property. An inherited property,
 * such as `constructor`, is not a value of the report. Each value of `new`
 * counts, also a value that is not truthy: an empty string, which shows as
 * `(empty)`, `null`, `0` and `false`. A key that only one side has gives no
 * text. The cell shows a change of a value, and such a key has no pair.
 */
function formatOldNew(old: Record<string, string>, updated: Record<string, string>): string {
  const parts: string[] = [];
  for (const key of Object.keys(old)) {
    const next = updated[key];
    if (Object.hasOwn(updated, key) && old[key] !== next) {
      parts.push(`${key}: ${codeSpan(old[key])} → ${codeSpan(next)}`);
    }
  }
  return parts.length > 0 ? parts.join(', ') : '';
}

/** A table cell that shows `value` as code. */
function codeCell(value: string): string {
  return tableCell(codeSpan(value));
}
