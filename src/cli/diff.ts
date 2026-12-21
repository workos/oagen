import { parseSpec, type OpenApiDocument, type ParseOptions } from '../parser/parse.js';
import { diffSpecs } from '../differ/diff.js';
import { diffApprovalsFail, explainDiffApprovals, hasDiffApprovals } from '../differ/approvals.js';
import type { DiffConfig, DiffReport, DiffReportWithApprovals } from '../differ/types.js';
import { CommandError } from '../errors.js';
import { expandDocUrls } from '../utils/expand-doc-urls.js';
import type { SchemaNameTransform } from '../parser/schemas.js';
import type { OperationHint } from '../ir/operation-hints.js';

/**
 * Print the diff of two specs as JSON on stdout, and exit `0` for no
 * change, `1` for changes and `2` for a breaking change. Exit `3` if the
 * comparison fails before it can print a report.
 *
 * `diff` is the `diff` section of `oagen.config.ts` (#754). With an `allow`
 * list in it, a breaking change the list approves no longer gives `2`, and
 * the run gives `2` for each of these: a breaking change with a part no
 * active entry covers, an active entry or a part it names that covers
 * nothing, and an entry that is not valid. The report goes to stdout in
 * each case, with the approvals in it; the reason for the `2` goes to
 * stderr. Without an `allow` list, the output and the exit code are the
 * same as without the section.
 */
export async function diffCommand(opts: {
  old: string;
  new: string;
  operationIdTransform?: (id: string) => string;
  schemaNameTransform?: SchemaNameTransform;
  transformSpec?: (spec: OpenApiDocument) => OpenApiDocument;
  docUrl?: string;
  operationHints?: Record<string, OperationHint>;
  fieldHints?: Record<string, Record<string, string>>;
  sdkBehavior?: ParseOptions['sdkBehavior'];
  collapseErrorBodies?: boolean;
  diff?: DiffConfig;
}): Promise<void> {
  const parseOptions = {
    operationIdTransform: opts.operationIdTransform,
    schemaNameTransform: opts.schemaNameTransform,
    transformSpec: opts.transformSpec,
    fieldHints: opts.fieldHints,
    operationHints: opts.operationHints,
    sdkBehavior: opts.sdkBehavior,
    collapseErrorBodies: opts.collapseErrorBodies,
  };
  let diff: DiffReport | DiffReportWithApprovals;
  try {
    let [oldSpec, newSpec] = await Promise.all([parseSpec(opts.old, parseOptions), parseSpec(opts.new, parseOptions)]);
    if (opts.docUrl) {
      oldSpec = expandDocUrls(oldSpec, opts.docUrl);
      newSpec = expandDocUrls(newSpec, opts.docUrl);
    }

    diff = diffSpecs(oldSpec, newSpec, opts.diff);
    console.log(JSON.stringify(diff, null, 2));
  } catch (err) {
    // The CLI's default error code (1) would signal a completed comparison.
    throw new CommandError(err instanceof Error ? err.toString() : `Error: ${String(err)}`, '', 3);
  }

  // With approvals, `2` is for what they leave open; without, for any
  // breaking change, as before.
  const approvals = hasDiffApprovals(diff) ? diff : undefined;
  const failed = approvals ? diffApprovalsFail(approvals) : diff.summary.breaking > 0;
  // `1` is for a report that has a change. The code does not read the counts
  // of `summary`, so a change of a new kind cannot give `0` (#868).
  throw new CommandError(
    approvals && failed ? explainDiffApprovals(approvals).join('\n') : '',
    '',
    failed ? 2 : diff.changes.length > 0 ? 1 : 0,
  );
}
