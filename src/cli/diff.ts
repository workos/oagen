import { parseSpec, type OpenApiDocument, type ParseOptions } from '../parser/parse.js';
import { diffWire } from '../differ/wire.js';
import { diffSpecs } from '../differ/diff.js';
import { diffApprovalsFail, explainDiffApprovals, hasDiffApprovals } from '../differ/approvals.js';
import type { DiffConfig, DiffReport, DiffReportWithApprovals, ReviewedChange } from '../differ/types.js';
import { CommandError } from '../errors.js';
import { expandDocUrls } from '../utils/expand-doc-urls.js';
import type { SchemaNameTransform } from '../parser/schemas.js';
import type { OperationHint } from '../ir/operation-hints.js';

type Report = DiffReport | DiffReportWithApprovals | ReturnType<typeof diffWire>;

// Bump when either CLI format gains or changes a key or change kind.
const REPORT_VERSION = 1;

/** Keep the CLI's stable keys separate from the in-memory report used to
 * evaluate approvals. Without an allow list, every break fails the run. */
function cliReport(report: Report) {
  if ('mode' in report) return { reportVersion: REPORT_VERSION, ...report };

  const reviewed = hasDiffApprovals(report) ? report : undefined;
  return {
    reportVersion: REPORT_VERSION,
    ...report,
    changes: report.changes.map((change: ReviewedChange) => ({
      ...change,
      ...(change.kind === 'model-modified' && { variantChanges: change.variantChanges ?? [] }),
      approval: change.approval ?? null,
    })),
    summary: {
      ...report.summary,
      renamed: report.summary.renamed ?? 0,
      approvedBreaking: reviewed?.summary.approvedBreaking ?? 0,
      unapprovedBreaking: reviewed?.summary.unapprovedBreaking ?? report.summary.breaking,
    },
    approvals: reviewed?.approvals ?? null,
  };
}

/**
 * Print the diff of two specs as JSON on stdout, and exit `0` for no
 * change, `1` for changes and `2` for a breaking change. Exit `3` if the
 * comparison fails before it can print a report. In wire mode, a
 * documentation-only change leaves the exit code at `0`.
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
  wire?: boolean;
  /** Include document locations when printing the CLI report. */
  sourcePointers?: boolean;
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
  let diff: Report;
  try {
    if (opts.wire) {
      // Approvals name SDK symbols and their breaking parts. Applying them
      // to HTTP sites could mask unrelated changes or leave stale waivers.
      if (
        opts.diff !== undefined &&
        (!opts.diff ||
          typeof opts.diff !== 'object' ||
          Array.isArray(opts.diff) ||
          Reflect.ownKeys(opts.diff).some((key) => key !== 'allow') ||
          opts.diff.allow !== undefined)
      ) {
        throw new Error('--wire requires a config without SDK approvals (diff.allow).');
      }
    }
    const [before, after] = await Promise.all([
      readDiffSpec(opts.old, parseOptions),
      readDiffSpec(opts.new, parseOptions),
    ]);
    if (opts.wire) {
      diff = diffWire(before, after);
    } else {
      let oldSpec = before.spec;
      let newSpec = after.spec;
      if (opts.docUrl) {
        oldSpec = expandDocUrls(oldSpec, opts.docUrl);
        newSpec = expandDocUrls(newSpec, opts.docUrl);
      }
      diff = diffSpecs(oldSpec, newSpec, opts.diff, opts.sourcePointers ? { old: before, new: after } : undefined);
    }
    console.log(JSON.stringify(cliReport(diff), null, 2));
  } catch (err) {
    // The CLI's default error code (1) would signal a completed comparison.
    throw new CommandError(err instanceof Error ? err.toString() : `Error: ${String(err)}`, '', 3);
  }

  if ('mode' in diff) {
    throw new CommandError('', '', diff.summary.breaking ? 2 : diff.summary.additive ? 1 : 0);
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

/** Capture the overlaid document at the parser boundary. A wrapper per
 * file keeps concurrent reads independent and runs the user's hook once. */
async function readDiffSpec(file: string, options: ParseOptions) {
  let doc!: OpenApiDocument;
  const componentNames = new Map<string, string>();
  const transform = options.schemaNameTransform;
  const spec = await parseSpec(file, {
    ...options,
    // Capture hook results during extraction. Looking them up later must
    // not invoke project code a second time.
    schemaNameTransform:
      transform &&
      ((name, key) => {
        const result = transform(name, key);
        if (key !== undefined) componentNames.set(key, result);
        return result;
      }),
    transformSpec(parsed) {
      doc = options.transformSpec ? options.transformSpec(parsed) : parsed;
      return doc;
    },
  });
  return { doc, spec, componentNames };
}
