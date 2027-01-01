import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { CommandError } from '../errors.js';
import { parseSpec, type OpenApiDocument, type ParseOptions } from '../parser/parse.js';
import { emittedSpecOf } from '../engine/prepare-generation.js';
import { expandDocUrls } from '../utils/expand-doc-urls.js';
import type { ApiSpec } from '../ir/types.js';
import type { OperationHint, OperationNaming, OperationResolution } from '../ir/operation-hints.js';
import type { FieldHintTargets } from '../ir/field-hints.js';
import type { ApiSurface } from '../compat/types.js';
import type { CompatConfig } from '../compat/config.js';
import { languagePolicyOf, resolveCompatBaseline, resolveCompatFailPolicy } from '../compat/policy.js';
import type { CompatBaselineSource, CompatFailPolicy } from '../compat/policy.js';
import { validateSnapshot } from '../compat/schema.js';
import { generateReport, formatHumanSummary } from '../compat/report.js';
import { runCompatCheck, manifestOverlays, compatScopeSpec } from '../verify/run-compat-check.js';
import { runOverlayRetryLoop } from '../verify/run-overlay-retry-loop.js';
import { runStalenessCheck } from '../verify/run-staleness-check.js';
import { runSmokeCheck } from '../verify/run-smoke-check.js';
import { summarizeCompatCheck, setRetryDiagnostics, writeDiagnostics } from '../verify/write-diagnostics.js';
import { symbolCount } from '../verify/preserved-symbols.js';
import type { CompatCheckResult, VerifyDiagnostics } from '../verify/types.js';
import type { SchemaNameTransform } from '../parser/schemas.js';

export type { VerifyDiagnostics } from '../verify/types.js';

const separator = '='.repeat(60);

/** The flag that gave the compat baseline before the other two settings had a reader. */
const API_SURFACE_FLAG = '--api-surface';

/**
 * The two specs that `verify` gets from one spec file, and the spec of the
 * compat scope. Without `--public-client` the first two are the same object.
 */
interface ParsedSpec {
  /**
   * The spec `generate` reads: `verify` parses it with the settings of the
   * config and expands it with `docUrl`. `generate --public-client` narrows
   * this spec. It checks `modelHints` against the services of this spec, and
   * against its models and the copies of the surface (`hintableModels`). The
   * retry gives `generate` this spec, with the `operationHints` of the
   * config. The staleness check gets it as the document, to tell a symbol
   * that left the spec from a symbol that left only the SDK.
   */
  fullSpec: ApiSpec;
  /**
   * The spec the emitter wrote the SDK in `--output` from (`emittedSpecOf`).
   * Under `--public-client` it is the surface that `toPublicClientSurface`
   * makes from `fullSpec`. The smoke step reads this spec. The retry loop
   * gets it as `parsedSpec`, with `emittedHints`, and makes its compat scope
   * from it as `scopeSpec` is made. The compat overlay reads this spec too,
   * as the overlay of `generate --api-surface` does (`buildSdkOverlay`).
   */
  emittedSpec: ApiSpec;
  /**
   * `emittedSpec` with the models and the enums that the SDK in `--output`
   * holds, and no other (`compatScopeSpec`). The compat scope and the
   * staleness check read it, with `emittedHints`. Under `--public-client`
   * the surface leaves each type of the document in place, and the engine
   * gives the emitter only the ones that a kept operation reaches. Thus a
   * model that only a confidential operation reaches is not in this spec.
   * Without `--public-client`, a type that the full run does not write is
   * not in this spec: a component that no operation reads, for example.
   */
  scopeSpec: ApiSpec;
  /**
   * The hints the emitter resolved the operations with. Under
   * `--public-client`, the same call narrows them together with `emittedSpec`.
   */
  emittedHints: Record<string, OperationHint> | undefined;
  /**
   * The models that the parser read `fieldHints` for
   * (`ParseOptions.onFieldHintTargets`). The retry gives `generate` this
   * record with the `fieldHints` of the config, so that `generate` checks
   * the entries as `oagen generate` does.
   */
  fieldHintTargets: FieldHintTargets | undefined;
}

/**
 * The two lines that count the baseline symbols. One function counts each
 * set (`symbolCount`): the whole baseline, the symbols in scope, and the
 * symbols that the SDK preserves. Thus the count of the `compat:` line is
 * the count in scope of the line before it. Without a scope, each baseline
 * symbol is in scope.
 */
function printCompatResult(result: ReturnType<typeof summarizeCompatCheck>, baseline: ApiSurface): void {
  if (result.scopedToSpec) {
    console.log(`(scoped to spec: ${result.scopedSymbolCount}/${symbolCount(baseline)} baseline symbols in scope)`);
  }

  // A percentage of no symbol says nothing, so the line has none.
  console.log(
    result.totalBaselineSymbols === 0
      ? 'compat: no baseline symbol in scope'
      : `compat: ${result.preservationScore}% (${result.preservedSymbols}/${result.totalBaselineSymbols} symbols preserved)`,
  );
}

/**
 * The line that says how the fail policy decided the compat step, or nothing
 * when the policy decided as the default policy does: each breaking change
 * fails the step, and no other change does. A run without a compat setting
 * thus prints no such line.
 */
function failPolicyLine(policy: CompatFailPolicy, result: CompatCheckResult): string | undefined {
  const { failing, approved, diff } = result;
  const asDefault = failing.length === diff.summary.breaking && failing.every((c) => c.severity === 'breaking');
  if (asDefault) return undefined;
  if (policy.failOn === 'none') return "Fail threshold 'none': compat changes do not fail the run";
  const approvedPart = approved.length > 0 ? `, ${approved.length} approved` : '';
  return `${failing.length} unapproved change(s) at or above '${policy.failOn}' threshold${approvedPart}`;
}

/**
 * Read the baseline of the compat step: the API surface that `oagen extract`
 * writes. Each source of the baseline is read in the same way, as
 * `--api-surface` was read before.
 *
 * A compat snapshot (the file of `oagen compat-extract`) is no API surface:
 * the compat scope, the overlay and the retry read the classes and the
 * types of a surface. The command stops with a message that names the
 * setting and the two commands.
 */
function readBaseline(source: CompatBaselineSource): ApiSurface | undefined {
  const data: unknown = JSON.parse(readFileSync(source.path, 'utf-8'));
  if (validateSnapshot(data)) {
    throw new CommandError(
      `error: ${source.from}: "${source.path}" is a compat snapshot, and the compat step of verify reads an API surface`,
      'Write the API surface with `oagen extract`. `oagen compat-diff` reads a compat snapshot.',
      1,
    );
  }
  // A file that holds `null` gives no baseline, as before.
  return data as ApiSurface | undefined;
}

export async function verifyCommand(opts: {
  spec?: string;
  oldSpec?: string;
  lang: string;
  output: string;
  /**
   * From `--api-surface`: the baseline API surface of the compat step. With
   * a baseline, `verify` makes the compat step. `--compat-baseline` comes
   * before this flag, and this flag comes before `compat.baselinePath`.
   */
  apiSurface?: string;
  rawResults?: string;
  smokeConfig?: string;
  smokeRunner?: string;
  scope?: 'full' | 'spec-only';
  diagnostics?: boolean;
  maxRetries?: number;
  operationIdTransform?: (id: string) => string;
  schemaNameTransform?: SchemaNameTransform;
  transformSpec?: (spec: OpenApiDocument) => OpenApiDocument;
  fieldHints?: Record<string, Record<string, string>>;
  collapseErrorBodies?: boolean;
  sdkBehavior?: ParseOptions['sdkBehavior'];
  // What `generate` reads beyond the parse. The spec is expanded with `docUrl`
  // as `generate` expands it; the rest goes to the overlay retry's
  // regeneration (#567).
  docUrl?: string;
  operationHints?: Record<string, OperationHint>;
  mountRules?: Record<string, string>;
  operationNaming?: OperationNaming;
  modelHints?: Record<string, string>;
  emitterOptions?: Record<string, unknown>;
  namespace?: string;
  /**
   * From `--public-client`: verify the public-client surface. The retry
   * regenerates it from the full spec, as `generate --public-client` does.
   */
  publicClient?: boolean;
  /** Config `publicClientOmitFields`. */
  publicClientOmitFields?: string[];
  /**
   * Config `compat`. With `compatFailOn`, it gives the fail policy of the
   * compat step (`resolveCompatFailPolicy`): the step fails, with exit code
   * 1, when a change is at the fail level and `compat.allow` does not
   * approve it. `compat.baselinePath` names the baseline of the step when no
   * flag names one, and `compat.languagePolicy` gives the overrides of the
   * language policy that the step classifies each change with.
   */
  compatConfig?: CompatConfig;
  /**
   * The directory of the config file. A relative `compat.baselinePath` is
   * relative to it. Without it, the path is read as it is written.
   */
  compatConfigDir?: string;
  compatReport?: string;
  /** From `--compat-fail-on`: the fail level. It comes before `compat.failOn`. */
  compatFailOn?: string;
  /**
   * From `--compat-baseline`: the baseline API surface of the compat step.
   * It comes before `--api-surface` and before `compat.baselinePath`
   * (`resolveCompatBaseline`).
   */
  compatBaseline?: string;
  compatExplain?: boolean;
}): Promise<void> {
  const {
    spec,
    oldSpec,
    lang,
    output,
    apiSurface,
    rawResults,
    smokeConfig,
    smokeRunner,
    scope,
    diagnostics,
    operationIdTransform,
    schemaNameTransform,
    transformSpec,
    fieldHints,
    collapseErrorBodies,
    sdkBehavior,
    docUrl,
    operationHints,
    mountRules,
    operationNaming,
    modelHints,
    emitterOptions,
    compatConfig,
    compatReport,
    compatExplain,
  } = opts;
  const maxRetries = opts.maxRetries ?? 3;
  const diagData: VerifyDiagnostics = {};

  // Parse as `generate` parses, and expand doc URLs as it does, so every IR
  // verify reads — the compat scope, the retry's regeneration input, both
  // staleness inputs and the smoke step's baseline — is the IR the SDK in
  // `--output` was generated from (#567). Without `operationHints`, the
  // `ListPetsResponse` a pagination hint makes generation write is scoped out
  // of compat and never found stale; without `operationIdTransform`, the
  // spec-only baseline lists methods the SDK does not have.
  // The emitter wrote a public-client SDK from the narrowed surface. Thus
  // the compat scope, the staleness check and the smoke step read that
  // surface and the hints narrowed with it. One call of
  // `toPublicClientSurface` gives both: only the hints from the same call
  // name the copy that replaced a `split` target. `generate` itself read the
  // full spec and the hints of the config, and narrowed them. Thus the
  // retry gives `generate` those (#809). See `ParsedSpec`.
  // The surface holds each model and each enum of the document, and the SDK
  // holds only the ones that the engine gives the emitter. The compat scope
  // and the staleness check read those types only (`compatScopeSpec`).
  const parseAsGenerate = async (path: string): Promise<ParsedSpec> => {
    let fieldHintTargets: FieldHintTargets | undefined;
    const ir = await parseSpec(path, {
      operationIdTransform,
      schemaNameTransform,
      transformSpec,
      fieldHints,
      onFieldHintTargets: (targets) => {
        fieldHintTargets = targets;
      },
      operationHints,
      collapseErrorBodies,
      sdkBehavior,
    });
    const fullSpec = docUrl ? expandDocUrls(ir, docUrl) : ir;
    // A copy of the surface has the domain names of its own `fieldHints`
    // key, as in the SDK that `generate --public-client` wrote.
    const emitted = emittedSpecOf(fullSpec, {
      operationHints,
      fieldHints,
      publicClient: opts.publicClient,
      publicClientOmitFields: opts.publicClientOmitFields,
    });
    return {
      fullSpec,
      emittedSpec: emitted.spec,
      emittedHints: emitted.operationHints,
      scopeSpec: compatScopeSpec(emitted.spec, { publicClient: opts.publicClient }),
      fieldHintTargets,
    };
  };
  // `--spec`, parsed once for every step that reads it.
  const parsed = spec ? await parseAsGenerate(spec) : undefined;
  const emittedSpec = parsed?.emittedSpec;
  const emittedHints = parsed ? parsed.emittedHints : operationHints;
  // Resolve as `generate` resolves, so the compat scope and the staleness
  // check read the classes and methods the SDK in `--output` has — the mount
  // targets and the resolved method names — rather than the IR's service and
  // operation names (#600). Without `mountRules`, the `Animals` class a
  // `{ Pets: 'Animals' }` rule makes generation write is no name the spec
  // derives: it is scoped out of compat, a method it lost is never reported
  // removed, and it is never found stale.
  const resolution: OperationResolution = { operationHints: emittedHints, mountRules, operationNaming };

  // Resolve compat options: CLI flags take precedence over config
  const effectiveReportPath = compatReport ?? compatConfig?.reportPath;
  const effectiveExplain = compatExplain ?? compatConfig?.explain ?? false;

  let stepNum = 1;
  // The baseline of the compat step: `--compat-baseline`, then
  // `--api-surface`, then `compat.baselinePath`. Each step below that reads
  // a baseline reads this one. Without a baseline, the run has no compat
  // step and no staleness step, and it reads no other compat setting.
  const baselineSource = resolveCompatBaseline({
    flags: [
      { name: '--compat-baseline', value: opts.compatBaseline },
      { name: API_SURFACE_FLAG, value: apiSurface },
    ],
    config: compatConfig,
    configDir: opts.compatConfigDir,
  });
  const baseline = baselineSource ? readBaseline(baselineSource) : undefined;
  // The overlay `generate --api-surface` wrote the SDK in `--output` with:
  // the baseline's own names for the operations its `.oagen-manifest.json`
  // maps. The compat scope and the staleness check keep those methods in
  // scope under those names, since that is what `generate` wrote (#600).
  // `generate` builds its overlay from the spec that the emitter gets, so
  // `verify` does the same: one function builds the two (`buildSdkOverlay`).
  // The manifest is read one time, here. The overlay of `--old-spec` reads
  // the same manifest after the compat step: a retry writes the manifest
  // again, without the routes that only the old spec declares.
  const overlayOf = baseline && parsed ? manifestOverlays(baseline, output, lang) : undefined;
  const overlayFor = (from: ParsedSpec) =>
    overlayOf?.(from.emittedSpec, {
      publicClient: opts.publicClient,
      publicClientOmitFields: opts.publicClientOmitFields,
      fullSpec: from.fullSpec,
    });
  const overlay = parsed ? overlayFor(parsed) : undefined;

  if (baselineSource && baseline) {
    console.log(`\n${separator}`);
    console.log(`Step ${stepNum}: Compat verification`);
    console.log(separator);
    // A run that gets its baseline from `--api-surface` prints the lines of
    // before. The line says which baseline the step reads when another
    // setting names it.
    if (baselineSource.from !== API_SURFACE_FLAG) {
      console.log(`Baseline: ${baselineSource.path} (from ${baselineSource.from})`);
    }

    // The fail policy decides the exit code of this step: the fail level
    // (`--compat-fail-on`, then `compat.failOn`, then `breaking`) and the
    // approvals of `compat.allow`. A level or an approval that is not valid
    // stops the run here, before the first check and before a retry. Each
    // check below gets the policy, so the retry and the exit code agree.
    const failPolicy = resolveCompatFailPolicy({
      flag: { name: '--compat-fail-on', value: opts.compatFailOn },
      config: compatConfig,
    });
    // The language policy decides the severity of a change:
    // `compat.languagePolicy[<lang>]`, merged over the built-in default of
    // the language. Each check below gets the overrides, as it gets the fail
    // policy. A run without an override prints no line about it.
    const policyOverrides = languagePolicyOf(compatConfig, lang);
    if (policyOverrides) {
      const hints = Object.entries(policyOverrides).map(([hint, value]) => `${hint}: ${value}`);
      console.log(`Language policy of ${lang} (from compat.languagePolicy): ${hints.join(', ')}`);
    }

    const effectiveScope = scope ?? (spec ? 'spec-only' : 'full');
    if (effectiveScope === 'spec-only' && !emittedSpec) {
      throw new CommandError('error: --scope spec-only requires --spec <path>', '', 1);
    }
    const scoped = effectiveScope === 'spec-only' ? parsed : undefined;
    const scopeSpec = scoped?.scopeSpec;

    const compatFlow =
      scoped && maxRetries > 0
        ? await runOverlayRetryLoop({
            baseline,
            parsedSpec: scoped.emittedSpec,
            outputDir: output,
            lang,
            maxRetries,
            namespace: opts.namespace,
            operationHints: scoped.emittedHints,
            mountRules,
            operationNaming,
            modelHints,
            fieldHints,
            fieldHintTargets: scoped.fieldHintTargets,
            emitterOptions,
            publicClient: opts.publicClient,
            publicClientOmitFields: opts.publicClientOmitFields,
            // The retry gives `generate` what `generate` read before: the
            // full spec and the hints of the config. Under `--public-client`,
            // `generate` narrows them itself (#809).
            generateFrom: { spec: scoped.fullSpec, operationHints },
            failPolicy,
            policyOverrides,
            onRetry: (attemptNumber, retryLimit, patchableCount) => {
              console.log(`\nRetry ${attemptNumber}/${retryLimit}: patching ${patchableCount} violation(s)...`);
            },
          })
        : {
            status: 'passed' as const,
            attempts: 0,
            patchedPerIteration: [],
            compatResult: await runCompatCheck(
              baseline,
              output,
              lang,
              scopeSpec,
              policyOverrides,
              resolution,
              overlay,
              failPolicy,
            ),
          };

    const compatSummary = summarizeCompatCheck(compatFlow.compatResult);
    printCompatResult(compatSummary, baseline);
    const classifiedDiff = compatFlow.compatResult.diff;
    // A change that `compat.allow` approves does not fail the step. Its line
    // says so.
    const approved = new Set(compatFlow.compatResult.approved);
    for (const c of classifiedDiff.changes) {
      if (c.severity !== 'additive') {
        const mark = approved.has(c) ? ' (approved)' : '';
        console.log(`  [${c.category}] ${c.severity}: ${c.symbol} — ${c.message}${mark}`);
      }
    }
    const additiveCount = classifiedDiff.summary.additive;
    if (additiveCount > 0) {
      console.log(`  + ${additiveCount} new symbols added`);
    }

    if (diagnostics) {
      diagData.compatCheck = compatSummary;
      if (scopeSpec && maxRetries > 0) {
        setRetryDiagnostics(
          diagData,
          compatFlow.attempts,
          compatFlow.status === 'passed',
          compatSummary.preservationScore,
          compatFlow.patchedPerIteration,
        );
      }
    }

    const policyLine = failPolicyLine(failPolicy, compatFlow.compatResult);
    if (policyLine) console.log(policyLine);

    const compatPassed = compatFlow.status === 'passed' && compatFlow.compatResult.passed;
    if (compatPassed) {
      if (compatFlow.attempts > 0) {
        console.log(`Compat: converged after ${compatFlow.attempts} retry iteration(s)`);
      } else {
        console.log('Compat: passed');
      }
    }

    // The explanation and the report tell about each change of the last
    // check. They come before the exit of a step that fails, as `compat-diff`
    // writes its report before it sets its exit code.
    if (effectiveExplain) {
      console.log('');
      console.log(formatHumanSummary(classifiedDiff, { explain: true }));
    }

    if (effectiveReportPath) {
      // The report names the language of the run: `--lang` gives the
      // extractor and the language policy of the compat step.
      const report = generateReport(classifiedDiff, lang);
      writeFileSync(effectiveReportPath, JSON.stringify(report, null, 2) + '\n');
      console.log(`Compat report written to ${effectiveReportPath}`);
    }

    if (!compatPassed) {
      if (diagnostics) {
        writeDiagnostics(diagData);
        console.log('Diagnostics written to verify-diagnostics.json');
      }

      if (compatFlow.status === 'no-patchable') {
        console.log(
          'No patchable violations — cannot self-correct. Remaining violations require emitter code changes.',
        );
      } else if (compatFlow.status === 'stalled') {
        console.log(`Stalled — overlay patching is not making progress.`);
      }

      throw new CommandError('\nCompat violations found — fix the emitter and re-run `oagen verify`.', '', 1);
    }

    stepNum++;
  }

  if (oldSpec && parsed && baselineSource && baseline) {
    console.log(`\n${separator}`);
    console.log(`Step ${stepNum}: Staleness detection`);
    console.log(separator);

    // The two specs are read as the compat scope reads `--spec`. Under
    // `--public-client`, a type is stale when the SDK of the old surface held
    // it and the SDK of the new surface does not hold it.
    // The scope can hold less than the document. The check thus gets the
    // document too, read as `generate` reads it without `--public-client`:
    // the full spec and the hints of the config. The message of a stale
    // symbol then says if the symbol left the spec, or only the SDK.
    const oldParsed = await parseAsGenerate(oldSpec);
    const oldScopeSpec = oldParsed.scopeSpec;
    // The overlay gives a model the name of its type in the existing SDK, and
    // the type is in scope below that name. A model that only the old spec
    // holds has a name in the overlay of the old spec only. Thus the old
    // spec is read with its own overlay: the same baseline and the same
    // manifest, with the models of the old spec. That manifest is the
    // manifest of before the compat step (`overlayOf`), and not the one
    // that a retry wrote.
    const oldOverlay = overlayFor(oldParsed);
    const stalenessResult = runStalenessCheck(
      baseline,
      oldScopeSpec,
      parsed.scopeSpec,
      lang,
      resolution,
      overlay,
      {
        spec: parsed.fullSpec,
        resolution: { operationHints, mountRules, operationNaming },
        publicClient: opts.publicClient,
      },
      oldOverlay,
    );

    if (stalenessResult.violations.length > 0) {
      console.log(`Found ${stalenessResult.violations.length} stale symbol(s):`);
      for (const v of stalenessResult.violations) {
        console.log(`  [${v.category}] ${v.severity}: ${v.symbolPath} — ${v.message}`);
      }
    } else {
      console.log('No stale symbols detected.');
    }

    if (diagnostics) {
      diagData.stalenessCheck = {
        staleSymbolCount: stalenessResult.violations.length,
        staleSymbols: stalenessResult.violations.map((v) => v.symbolPath),
      };
    }

    stepNum++;
  }

  const needsBaselineStep = !rawResults && !existsSync('smoke-results-raw.json');
  if (needsBaselineStep) {
    console.log(`\n${separator}`);
    console.log(`Step ${stepNum}: Generating spec-only baseline (no raw baseline found)`);
    console.log(separator);
    stepNum++;
  }

  console.log(`\n${separator}`);
  console.log(`Step ${stepNum}: Smoke test + diff`);
  console.log(separator);

  // The smoke scripts get the IR `--spec` parses to (as `--ir`), so the
  // spec-only baseline lists the operations `generate` reads rather than
  // those of a bare parse (#567).
  const smokeResult = runSmokeCheck({
    spec,
    parsedSpec: emittedSpec,
    lang,
    output,
    rawResults,
    smokeConfig,
    smokeRunner,
  });

  if (diagnostics) {
    diagData.smokeCheck = {
      passed: smokeResult.passed,
      ...(smokeResult.findingsCount !== undefined ? { findingsCount: smokeResult.findingsCount } : {}),
      ...(smokeResult.compileErrors ? { compileErrors: true } : {}),
    };
    writeDiagnostics(diagData);
    console.log('Diagnostics written to verify-diagnostics.json');
  }

  if (!smokeResult.passed) {
    if (smokeResult.compileErrors) {
      throw new CommandError('\nSDK compile errors — read smoke-compile-errors.json for details', '', 2);
    }

    throw new CommandError(
      '\nSmoke test findings — read smoke-diff-findings.json for details\n\n' +
        `Remediation guide (by finding type):
  "HTTP method differs"               → fix ${lang} emitter resources.ts (in emitter project)
  "Request path structure differs"     → fix ${lang} emitter resources.ts (in emitter project)
  "Query parameters differ"            → fix ${lang} emitter resources.ts (in emitter project)
  "Request body key sets differ"       → fix ${lang} emitter models.ts or resources.ts (in emitter project)
  "Skipped in SDK"                     → fix smoke/sdk-${lang}.ts (in emitter project)
  "Missing from SDK"                   → fix smoke/sdk-${lang}.ts (in emitter project)`,
      '',
      1,
    );
  }

  console.log('\nVerify: all checks passed');
}
