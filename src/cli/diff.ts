import { parseSpec, type OpenApiDocument, type ParseOptions } from '../parser/parse.js';
import { requestBodyContentEntries, type RequestBodyObject } from '../parser/operations.js';
import type { SchemaSources } from '../ir/declared-schema.js';
import { diffWire } from '../differ/wire.js';
import { reviewWireChanges } from '../differ/wire-approvals.js';
import { diffSpecs } from '../differ/diff.js';
import {
  applyDiffApprovals,
  diffApprovalsFail,
  explainDiffApprovals,
  hasDiffApprovals,
  readApprovalList,
} from '../differ/approvals.js';
import type { DiffConfig, DiffReport, DiffReportWithApprovals, ReviewedChange } from '../differ/types.js';
import type { OagenConfig } from './config-loader.js';
import { CommandError } from '../errors.js';
import { expandDocUrls } from '../utils/expand-doc-urls.js';
import type { SchemaNameTransform } from '../parser/schemas.js';
import type { OperationHint } from '../ir/operation-hints.js';

const migrationHint =
  'If diff.allow contains SDK approvals, move them to diff.sdkAllow and run oagen diff --sdk. Use diff.allow for HTTP approvals.';

/** The two CLI formats evolve independently. SDK comparisons retain v1. */
function wireReport({ operationIds, ...diff }: ReturnType<typeof diffWire>, config: ReturnType<typeof wireConfig>) {
  const { changes, approvals, approvedBreaking, unapprovedBreaking, failed, errors } = reviewWireChanges(
    diff.changes,
    config.rules,
    { operationIds, path: config.path, configErrors: config.errors },
  );
  return {
    report: {
      reportVersion: 2,
      ...diff,
      changes,
      approvals,
      summary: { ...diff.summary, approvedBreaking, unapprovedBreaking },
    },
    exit: new CommandError(
      errors.join('\n'),
      approvals?.invalid.some((message) => message.startsWith('diff.allow[')) ? migrationHint : '',
      failed ? 2 : approvedBreaking || diff.summary.additive ? 1 : 0,
    ),
  };
}

function wireConfig(config?: DiffConfig, file?: OagenConfig['diff']) {
  if (file !== undefined) {
    return { ...readApprovalList(file, 'allow', true), path: 'diff.allow' };
  }

  // Programmatic callers still pass SDK rules under allow. Refuse a
  // misplaced list so a caller cannot inadvertently ignore its checks.
  if (
    config !== undefined &&
    (!config ||
      typeof config !== 'object' ||
      Array.isArray(config) ||
      Reflect.ownKeys(config).some((key) => key !== 'allow' && key !== 'wireAllow') ||
      (config.allow !== undefined && config.wireAllow === undefined))
  ) {
    throw new Error(
      '--wire expects diff.wireAllow for wire approvals. SDK approvals (diff.allow) cannot apply to HTTP changes.',
    );
  }
  return { rules: config?.wireAllow, path: 'diff.wireAllow', errors: [] };
}

/** Keep the CLI's stable keys separate from the in-memory report used to
 * evaluate approvals. Without an allow list, every break fails the run. */
function cliReport(report: DiffReport | DiffReportWithApprovals) {
  const reviewed = hasDiffApprovals(report) ? report : undefined;
  return {
    reportVersion: 1,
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
 * Direct callers use `diff`, while the CLI passes `fileDiff`. With an `allow`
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
  /** File settings use `allow` for HTTP and `sdkAllow` for SDK changes. */
  fileDiff?: OagenConfig['diff'];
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
  const file = opts.fileDiff;
  let diff: DiffReport | DiffReportWithApprovals | ReturnType<typeof wireReport>;
  try {
    const wire = opts.wire ? wireConfig(opts.diff, file) : undefined;
    const capture = opts.sourcePointers && !wire;
    const [before, after] = await Promise.all([
      readDiffSpec(opts.old, parseOptions, capture),
      readDiffSpec(opts.new, parseOptions, capture),
    ]);
    if (wire) {
      diff = wireReport(diffWire(before, after, true), wire);
    } else {
      let oldSpec = before.spec;
      let newSpec = after.spec;
      if (opts.docUrl) {
        oldSpec = expandDocUrls(oldSpec, opts.docUrl);
        newSpec = expandDocUrls(newSpec, opts.docUrl);
      }
      const report = diffSpecs(
        oldSpec,
        newSpec,
        file === undefined ? opts.diff : undefined,
        before.sources && after.sources ? { old: before.sources, new: after.sources } : undefined,
      );
      diff = file === undefined ? report : applyDiffApprovals(report, file, 'sdkAllow');
    }
    console.log(JSON.stringify('report' in diff ? diff.report : cliReport(diff), null, 2));
  } catch (err) {
    // The CLI's default error code (1) would signal a completed comparison.
    throw new CommandError(err instanceof Error ? err.toString() : `Error: ${String(err)}`, '', 3);
  }

  if ('report' in diff) throw diff.exit;

  // With approvals, `2` is for what they leave open; without, for any
  // breaking change, as before.
  const approvals = hasDiffApprovals(diff) ? diff : undefined;
  const failed = approvals ? diffApprovalsFail(approvals) : diff.summary.breaking > 0;
  // `1` is for a report that has a change. The code does not read the counts
  // of `summary`, so a change of a new kind cannot give `0` (#868).
  throw new CommandError(
    approvals && failed ? explainDiffApprovals(approvals, file === undefined ? 'allow' : 'sdkAllow').join('\n') : '',
    failed && !approvals && file && Object.hasOwn(file, 'allow') ? migrationHint : '',
    failed ? 2 : diff.changes.length > 0 ? 1 : 0,
  );
}

/** Capture the overlaid document at the parser boundary. A wrapper per
 * file keeps concurrent reads independent and runs the user's hook once. */
async function readDiffSpec(file: string, options: ParseOptions, capture = false) {
  let doc!: OpenApiDocument;
  let sources: SchemaSources | undefined;
  const spec = await parseSpec(file, {
    ...options,
    onSchemaSources: capture
      ? (input) => {
          sources = input;
        }
      : undefined,
    transformSpec(parsed) {
      doc = options.transformSpec ? options.transformSpec(parsed) : parsed;
      return doc;
    },
  });
  function readContent(document: OpenApiDocument, body: unknown) {
    const components = document.components as { headers?: Record<string, Record<string, unknown>> } | undefined;
    return requestBodyContentEntries(body as RequestBodyObject, { document, componentHeaders: components?.headers });
  }
  return { doc, spec, sources, readContent };
}
