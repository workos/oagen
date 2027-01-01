import 'dotenv/config';
import * as path from 'node:path';
import { Command, CommanderError } from 'commander';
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
import { exitProcess } from './exit.js';
import { CommandError } from '../errors.js';
import type { SchemaNameTransform } from '../parser/schemas.js';

// Each action gives the promise of its command to this function with
// `.catch(handleError)`. Node prints a stack trace for a rejection that no
// function handles (#1060).
function handleError(err: unknown): void {
  const exitCode = err instanceof CommandError ? err.exitCode : startupFailure;
  const message = err instanceof Error ? err.message : String(err);
  // A CommandError message is deliberately composed CLI output — print it as
  // written. Anything else is an unexpected throw and has to *look* like one:
  // printed bare, an aborted run reads as an informational log line in CI,
  // which is how an emitter collision abort got mistaken for a clean run.
  const label = err instanceof CommandError ? '' : `${err instanceof Error ? err.name : 'Error'}: `;
  // The output of the command comes first: `exitProcess` prints the message
  // after stdout is empty.
  exitProcess(exitCode, message && `${label}${message}`);
}

/** `parse`, `generate` and `resolve` cannot run without a spec. */
function missingSpec(): void {
  exitProcess(1, 'error: --spec <path> or OPENAPI_SPEC_PATH env var is required');
}

// Config loads before Commander dispatches. Skip global option values
// when finding the command, since even a config path can be named "diff".
let explicitConfigPath: string | undefined;
// The value of a `--config` that is a separate argument. Only that form can
// take the command as its path.
let separateConfigValue: string | undefined;
const commandCandidates: string[] = [];
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  // Commander reads the first argument after "--" as the command.
  if (arg === '--') {
    if (process.argv[i + 1] !== undefined) commandCandidates.push(process.argv[i + 1]);
    break;
  }
  if (arg === '--config') explicitConfigPath = separateConfigValue = process.argv[++i];
  else if (arg.startsWith('--config=')) {
    // The last --config gives the config path. An earlier separate value is
    // then not the path that the loader reads.
    explicitConfigPath = arg.slice('--config='.length);
    separateConfigValue = undefined;
  } else if (!arg.startsWith('-')) commandCandidates.push(arg);
}

// The directory of the config file that `loadConfig` reads: the directory of
// `--config`, or the working directory, where it looks for a config without
// the flag. A relative `compat.baselinePath` is relative to this directory.
const configDir = explicitConfigPath ? path.dirname(path.resolve(explicitConfigPath)) : process.cwd();

// Load config at startup so user-provided emitters/extractors are registered
// before any command runs. loadConfig is async (dynamic import), so we use
// top-level await.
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
let configDiff: import('./config-loader.js').OagenConfig['diff'];
let configPublicClientOmitFields: string[] | undefined;
let configFailure: { error: unknown } | undefined;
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
} catch (error) {
  // Wait for command registration to determine the failure exit code.
  configFailure = { error };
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

// Commander reports usage errors itself, including missing global option
// values. Subcommands inherit this override. Help and version still exit 0.
// The override throws to stop Commander. The `catch` around `program.parse()`
// gives the exit code.
program.exitOverride((err) => {
  throw err;
});

program
  .command('parse')
  .description('Parse an OpenAPI spec and output IR as JSON')
  .option('--spec <path>', 'Path to OpenAPI spec file (or set OPENAPI_SPEC_PATH)')
  .action((opts) => {
    opts.spec ??= process.env.OPENAPI_SPEC_PATH;
    if (!opts.spec) return missingSpec();
    parseCommand({ ...opts, ...parseSettings }).catch(handleError);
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
    if (!opts.spec) return missingSpec();
    generateCommand({ ...opts, ...parseSettings, ...generationSettings(opts.lang) }).catch(handleError);
  });

program
  .command('diff')
  .description('Compare HTTP compatibility between two OpenAPI specs')
  .requiredOption('--old <path>', 'Path to old spec')
  .requiredOption('--new <path>', 'Path to new spec')
  .option('--wire', 'Compare HTTP requests and responses (default)')
  .option('--sdk', 'Compare the SDK models and operations generated from the specs')
  .action((opts) => {
    if (opts.wire && opts.sdk) program.error('error: --sdk and --wire cannot be used together');
    diffCommand({
      old: opts.old,
      new: opts.new,
      wire: !opts.sdk,
      ...parseSettings,
      docUrl: configDocUrl,
      fileDiff: configDiff,
      sourcePointers: true,
    }).catch(handleError);
  });

program
  .command('extract')
  .description('Extract public API surface from a live SDK')
  .requiredOption('--sdk-path <path>', 'Path to the live SDK')
  .requiredOption('--lang <language>', 'Target language')
  .option('--output <path>', 'Output file path')
  .action((opts) => {
    opts.output ??= `sdk-${opts.lang}-surface.json`;
    extractCommand(opts).catch(handleError);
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
    compatExtractCommand({ ...opts, ...parseSettings, ...resolutionSettings }).catch(handleError);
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
    compatDiffCommand(opts).catch(handleError);
  });

program
  .command('compat-summary')
  .description('Format compat report(s) as a markdown PR comment')
  .requiredOption('--report <path...>', 'Path(s) to compat report JSON(s) — pass multiple for cross-language rollup')
  .option('--output <path>', 'Write markdown to this file instead of stdout')
  .action((opts) => {
    compatSummaryCommand(opts).catch(handleError);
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
    verifyCommand({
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
    if (!opts.spec) return missingSpec();
    resolveCommand({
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
    initCommand(opts).catch(handleError);
  });

// A misspelled option before the command may have a separate value. Only
// a registered command determines the exit code, so a later option value
// named "diff" cannot turn a generate error into a diff error.
// A --config without a value takes the command as its path. Use that path
// only when no other argument names a command. A `--config=<path>` holds its
// own value, so that path is never the command.
const command = [...commandCandidates, separateConfigValue].find((arg) =>
  program.commands.some((cmd) => cmd.name() === arg),
);
// Exit 1 means a completed diff with compatible changes.
const startupFailure = command === 'diff' ? 3 : 1;
if (configFailure) handleError(configFailure.error);
else {
  try {
    program.parse();
  } catch (err) {
    // Commander printed its help or its error before the throw.
    if (!(err instanceof CommanderError)) throw err;
    exitProcess(err.exitCode === 0 ? 0 : startupFailure);
  }
}
