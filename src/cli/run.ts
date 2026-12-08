import * as path from 'node:path';
import { Command } from 'commander';
import { parseCommand } from './parse.js';
import { generateCommand } from './generate.js';
import { diffCommand } from './diff.js';
import { extractCommand } from './extract.js';
import { compatExtractCommand } from './compat-extract.js';
import { compatDiffCommand } from './compat-diff.js';
import { compatSummaryCommand } from './compat-summary.js';
import { verifyCommand } from './verify.js';
import { initCommand } from './init.js';
import { resolveCommand } from './resolve.js';
import { loadConfig } from './config-loader.js';
import { applyConfig } from './plugin-loader.js';
import { CommandError } from '../errors.js';
import type { SchemaNameTransform } from '../parser/schemas.js';

function handleError(err: unknown): never {
  const exitCode = err instanceof CommandError ? err.exitCode : 1;
  const message = err instanceof Error ? err.message : String(err);
  if (message) {
    // A CommandError message is deliberately composed CLI output — print it as
    // written. Anything else is an unexpected throw and has to *look* like one:
    // printed bare, an aborted run reads as an informational log line in CI,
    // which is how an emitter collision abort got mistaken for a clean run.
    const label = err instanceof CommandError ? '' : `${err instanceof Error ? err.name : 'Error'}: `;
    console.error(`${label}${message}`);
  }
  process.exit(exitCode);
}

/**
 * Load the config file that `argv` names and build the `oagen` program for one
 * run of the CLI. The caller parses `argv` with the program: the bin entry
 * (`index.ts`) calls `program.parse()`.
 *
 * Each call loads the config again and builds a new program, so a caller can
 * run the CLI more than one time in one process, as the tests do. An action
 * returns the promise of its command, so `program.parseAsync()` resolves when
 * the command is done.
 *
 * An error ends the process: `handleError` and the actions call
 * `process.exit`.
 *
 * @param argv - The arguments of the process, as `process.argv`: the two
 *   first entries are the runtime and the script.
 */
export async function createProgram(argv: readonly string[]): Promise<Command> {
  // Parse --config before Commander runs so we can load the right config file
  // at startup. Commander's parseOptions isn't available before .parse(), so we
  // do a simple argv scan.
  const configArgIdx = argv.indexOf('--config');
  const explicitConfigPath = configArgIdx !== -1 ? argv[configArgIdx + 1] : undefined;
  // The directory of the config file that `loadConfig` reads: the directory of
  // `--config`, or the working directory, where it looks for a config without
  // the flag. A relative `compat.baselinePath` is relative to this directory.
  const configDir = explicitConfigPath ? path.dirname(path.resolve(explicitConfigPath)) : process.cwd();

  // Load config at startup so user-provided emitters/extractors are registered
  // before any command runs. loadConfig is async (dynamic import), so the bin
  // entry uses top-level await for this function.
  let configSmokeRunners: Record<string, string> | undefined;
  let configOperationIdTransform: ((id: string) => string) | undefined;
  let configSchemaNameTransform: SchemaNameTransform | undefined;
  let configTransformSpec:
    | ((spec: import('../parser/parse.js').OpenApiDocument) => import('../parser/parse.js').OpenApiDocument)
    | undefined;
  let configDocUrl: string | undefined;
  let configOperationHints: Record<string, import('../ir/operation-hints.js').OperationHint> | undefined;
  let configMountRules: Record<string, string> | undefined;
  let configOperationNaming: import('../ir/operation-hints.js').OperationNaming | undefined;
  let configModelHints: Record<string, string> | undefined;
  let configFieldHints: Record<string, Record<string, string>> | undefined;
  let configCollapseErrorBodies: boolean | undefined;
  let configSdkBehavior: import('./config-loader.js').OagenConfig['sdkBehavior'];
  let configEmitterOptions: Record<string, Record<string, unknown>> | undefined;
  let configCompat: import('../compat/config.js').CompatConfig | undefined;
  let configDiff: import('../differ/types.js').DiffConfig | undefined;
  let configPublicClientOmitFields: string[] | undefined;
  try {
    const config = await loadConfig(explicitConfigPath);
    if (config) {
      applyConfig(config);
      configSmokeRunners = config.smokeRunners;
      configOperationIdTransform = config.operationIdTransform;
      configSchemaNameTransform = config.schemaNameTransform;
      configTransformSpec = config.transformSpec;
      configDocUrl = config.docUrl;
      configOperationHints = config.operationHints;
      configMountRules = config.mountRules;
      configOperationNaming = config.operationNaming;
      configModelHints = config.modelHints;
      configFieldHints = config.fieldHints;
      configCollapseErrorBodies = config.collapseErrorBodies;
      configSdkBehavior = config.sdkBehavior;
      configEmitterOptions = config.emitterOptions;
      configPublicClientOmitFields = config.publicClientOmitFields;
      configCompat = config.compat;
      configDiff = config.diff;
    }
  } catch (err) {
    handleError(err);
  }

  /**
   * The settings `generate` parses a spec with, from the loaded config. Every
   * command that parses a spec parses with all of them, so each reads the models
   * and operation names the SDK `generate` writes has (#497, #546, #567).
   * `sdkBehavior` is the runtime policy that the parser sets `ApiSpec.sdk` from.
   */
  const parseSettings = {
    operationIdTransform: configOperationIdTransform,
    schemaNameTransform: configSchemaNameTransform,
    transformSpec: configTransformSpec,
    fieldHints: configFieldHints,
    operationHints: configOperationHints,
    collapseErrorBodies: configCollapseErrorBodies,
    sdkBehavior: configSdkBehavior,
  };

  /**
   * The settings the engine resolves operations with (`resolveOperations`),
   * from the loaded config: the hints, mount rules and naming that decide
   * which class and method `generate` writes each operation as. `generate`
   * hands them to the engine, `resolve` prints what they resolve to, and
   * `compat-extract` matches the SDK's callables against the names they
   * resolve to (#567).
   */
  const resolutionSettings = {
    operationHints: configOperationHints,
    mountRules: configMountRules,
    operationNaming: configOperationNaming,
  };

  /**
   * The settings `generate` reads beyond the parse, from the loaded config: the
   * doc URL base it expands the IR with, the hints the engine resolves
   * operations and places models with, and the language's emitter options.
   * With `--public-client`, `generate` also reads `publicClientOmitFields`.
   * `verify`'s overlay retry regenerates the SDK in `--output` with the same
   * ones, so it rewrites the SDK `generate` wrote rather than another one (#567).
   */
  const generationSettings = (lang: string) => ({
    docUrl: configDocUrl,
    ...resolutionSettings,
    modelHints: configModelHints,
    emitterOptions: configEmitterOptions?.[lang],
    publicClientOmitFields: configPublicClientOmitFields,
  });

  const program = new Command()
    .name('oagen')
    .description('Framework for building OpenAPI SDK emitters')
    .version('0.0.1')
    .option('--config <path>', 'Path to oagen config file (default: oagen.config.ts in cwd)');

  program
    .command('parse')
    .description('Parse an OpenAPI spec and output IR as JSON')
    .option('--spec <path>', 'Path to OpenAPI spec file (or set OPENAPI_SPEC_PATH)')
    .action((opts) => {
      opts.spec ??= process.env.OPENAPI_SPEC_PATH;
      if (!opts.spec) {
        console.error('error: --spec <path> or OPENAPI_SPEC_PATH env var is required');
        process.exit(1);
      }
      return parseCommand({ ...opts, ...parseSettings });
    });

  program
    .command('generate')
    .description('Run a registered emitter against an OpenAPI spec')
    .option('--spec <path>', 'Path to OpenAPI spec file (or set OPENAPI_SPEC_PATH)')
    .requiredOption('--lang <language>', 'Target language')
    .requiredOption('--output <dir>', 'Output directory')
    .option('--target <dir>', 'Target directory for live SDK integration (merged output)')
    .option('--namespace <name>', 'SDK namespace/package name')
    .option('--dry-run', 'Preview files without writing')
    .option('--api-surface <path>', 'Path to baseline API surface JSON for compat overlay')
    .option('--no-compat-check', 'Skip compat overlay even if --api-surface is provided')
    .option('--no-prune', 'Skip deletion of stale files recorded in the previous .oagen-manifest.json')
    .option('--services <list>', 'Comma-separated post-mount service names to generate (default: all)')
    .option(
      '--public-client',
      'Generate the public-client surface only: each operation that has x-public-client: true on it or on a variant of its union request body, without the request fields a public client never sends',
    )
    .action((opts) => {
      opts.spec ??= process.env.OPENAPI_SPEC_PATH;
      if (!opts.spec) {
        console.error('error: --spec <path> or OPENAPI_SPEC_PATH env var is required');
        process.exit(1);
      }
      return generateCommand({ ...opts, ...parseSettings, ...generationSettings(opts.lang) }).catch(handleError);
    });

  program
    .command('diff')
    .description('Compare two OpenAPI specs and output a diff report')
    .requiredOption('--old <path>', 'Path to old spec')
    .requiredOption('--new <path>', 'Path to new spec')
    .action((opts) => {
      return diffCommand({ ...opts, ...parseSettings, docUrl: configDocUrl, diff: configDiff }).catch(handleError);
    });

  program
    .command('extract')
    .description('Extract public API surface from a live SDK')
    .requiredOption('--sdk-path <path>', 'Path to the live SDK')
    .requiredOption('--lang <language>', 'Target language')
    .option('--output <path>', 'Output file path')
    .action((opts) => {
      opts.output ??= `sdk-${opts.lang}-surface.json`;
      return extractCommand(opts).catch(handleError);
    });

  program
    .command('compat-extract')
    .description('Extract a compat snapshot from a live SDK and write .oagen-compat-snapshot.json')
    .requiredOption('--sdk-path <path>', 'Path to the live SDK')
    .requiredOption('--lang <language>', 'Target language')
    .requiredOption('--output <dir>', 'Directory to write .oagen-compat-snapshot.json into')
    .option('--spec <path>', 'Path to OpenAPI spec — enriches symbols with operationId, route, and specSha')
    .action((opts) => {
      opts.spec ??= process.env.OPENAPI_SPEC_PATH;
      return compatExtractCommand({ ...opts, ...parseSettings, ...resolutionSettings }).catch(handleError);
    });

  program
    .command('compat-diff')
    .description('Diff two compat snapshot files and produce a classified change report')
    .requiredOption('--baseline <path>', 'Path to the baseline compat snapshot JSON')
    .requiredOption('--candidate <path>', 'Path to the candidate compat snapshot JSON')
    .option('--output <path>', 'Write machine-readable report to this path')
    .option('--fail-on <level>', 'Fail threshold: none, breaking, or soft-risk', 'breaking')
    .option('--explain', 'Include provenance explanations in output')
    .action((opts) => {
      return compatDiffCommand(opts).catch(handleError);
    });

  program
    .command('compat-summary')
    .description('Format compat report(s) as a markdown PR comment')
    .requiredOption('--report <path...>', 'Path(s) to compat report JSON(s) — pass multiple for cross-language rollup')
    .option('--output <path>', 'Write markdown to this file instead of stdout')
    .action((opts) => {
      return compatSummaryCommand(opts).catch(handleError);
    });

  program
    .command('verify')
    .description('Run smoke tests (and optional compat check) against an already-generated SDK')
    .option('--spec <path>', 'Path to OpenAPI spec file (or set OPENAPI_SPEC_PATH)')
    .requiredOption('--lang <language>', 'Target language')
    .requiredOption('--output <dir>', 'Path to the generated SDK')
    .option('--api-surface <path>', 'Baseline API surface JSON — enables compat verification')
    .option('--raw-results <path>', 'Path to an existing smoke baseline file to diff against')
    .option('--smoke-config <path>', 'Path to smoke config JSON for skip lists and service mappings')
    .option('--smoke-runner <path>', 'Path to a custom smoke runner script (overrides built-in sdk-test.ts)')
    .option(
      '--scope <mode>',
      'Compat scope: "full" compares all baseline symbols, "spec-only" compares only symbols derivable from the OpenAPI spec (default: spec-only when --spec is provided)',
    )
    .option('--old-spec <path>', 'Previous OpenAPI spec — enables staleness detection for removed/renamed symbols')
    .option('--namespace <name>', 'SDK namespace/package name (used by retry loop for regeneration)')
    .option('--diagnostics', 'Output verify-diagnostics.json with structured violation breakdown')
    .option('--max-retries <n>', 'Max retry iterations for self-correcting overlay loop (default: 3)', '3')
    .option('--compat-report <path>', 'Write machine-readable compat report to this path')
    .option('--compat-fail-on <level>', 'Fail threshold: none, breaking, or soft-risk')
    .option(
      '--compat-baseline <path>',
      'Baseline API surface JSON for compat verification; comes before --api-surface and compat.baselinePath',
    )
    .option('--compat-explain', 'Include provenance explanations in compat output')
    .option(
      '--public-client',
      'Verify a public-client SDK: read the public surface of the spec, and regenerate with --public-client on retry',
    )
    .action((opts) => {
      opts.spec ??= process.env.OPENAPI_SPEC_PATH;
      // --spec is only required when we need to generate a baseline (no --raw-results
      // and no existing smoke-results-raw.json). Defer the check to verifyCommand.
      // CLI --smoke-runner takes precedence, then per-language smokeRunners map from config
      opts.smokeRunner ??= configSmokeRunners?.[opts.lang];
      return verifyCommand({
        ...opts,
        maxRetries: parseInt(opts.maxRetries, 10),
        ...parseSettings,
        ...generationSettings(opts.lang),
        compatConfig: configCompat,
        compatConfigDir: configDir,
        compatReport: opts.compatReport,
        compatFailOn: opts.compatFailOn,
        compatBaseline: opts.compatBaseline,
        compatExplain: opts.compatExplain,
      }).catch(handleError);
    });

  program
    .command('resolve')
    .description('Resolve operation names from spec and output a review table')
    .option('--spec <path>', 'Path to OpenAPI spec file (or set OPENAPI_SPEC_PATH)')
    .option('--format <format>', 'Output format: table or json', 'table')
    .option(
      '--public-client',
      'Resolve the public-client surface only: the operations that generate --public-client keeps',
    )
    .action((opts) => {
      opts.spec ??= process.env.OPENAPI_SPEC_PATH;
      if (!opts.spec) {
        console.error('error: --spec <path> or OPENAPI_SPEC_PATH env var is required');
        process.exit(1);
      }
      return resolveCommand({
        ...opts,
        ...parseSettings,
        docUrl: configDocUrl,
        ...resolutionSettings,
        publicClientOmitFields: configPublicClientOmitFields,
      }).catch(handleError);
    });

  program
    .command('init')
    .description('Scaffold a new emitter project')
    .requiredOption('--lang <language>', 'Target language')
    .option('--project <dir>', 'Project directory', '.')
    .action((opts) => {
      return initCommand(opts).catch(handleError);
    });

  return program;
}
