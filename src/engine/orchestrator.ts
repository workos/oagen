import type { ApiSpec } from '../ir/types.js';
import type { OperationHint, OperationNaming } from '../ir/operation-hints.js';
import type { FieldHints, FieldHintTargets } from '../ir/field-hints.js';
import type { Emitter, GeneratedFile } from './types.js';
import type { ApiSurface, OverlayLookup } from '../compat/types.js';
import { writeFiles } from './writer.js';
import { generateFiles } from './generate-files.js';
import { prepareGeneration } from './prepare-generation.js';
import { integrateGeneratedFiles } from './integrate.js';
import { formatTargetFiles } from './formatter.js';
import { WriteJournal } from './write-journal.js';
import {
  computeStalePaths,
  manifestServiceKeys,
  MANIFEST_FILENAME,
  mergeScopedManifestRecords,
  pruneStaleFiles,
  readManifest,
  writeManifest,
} from './manifest.js';

export async function generate(
  fullSpec: ApiSpec,
  emitter: Emitter,
  options: {
    namespace: string;
    dryRun?: boolean;
    outputDir: string;
    target?: string;
    apiSurface?: ApiSurface;
    /**
     * The compat overlay of `--api-surface`: the names that the existing SDK
     * has for the operations and the models of this run. It maps the models
     * that the emitter writes. Thus, for a public-client run, build it from
     * the public-client surface (`toPublicClientSurface`) with the options
     * `written` and `omittedFields` of `buildOverlayLookup`, not from the full
     * spec. The surface holds the copies (`<Name>PublicClient`), and the
     * full spec gives the SDK type of a narrowed body to the model that the
     * copy replaces. `oagen generate` and `oagen verify` read the surface
     * with only the types that the emitter gets (`buildSdkOverlay`).
     */
    overlayLookup?: OverlayLookup;
    operationHints?: Record<string, OperationHint>;
    mountRules?: Record<string, string>;
    operationNaming?: OperationNaming;
    modelHints?: Record<string, string>;
    /**
     * The `fieldHints` that `parseSpec` got for `fullSpec`. `generate` stops
     * on an entry that names no model, or no field of its model
     * (`validateFieldHints`). In a public-client run, a key with the name of
     * a copy gives the copy domain names of its own
     * (`applyFieldHintsToCopies`).
     */
    fieldHints?: FieldHints;
    /** The record of `ParseOptions.onFieldHintTargets` for `fieldHints`. See `validateFieldHints`. */
    fieldHintTargets?: FieldHintTargets;
    emitterOptions?: Record<string, unknown>;
    /** When true, skip deletion of files recorded in the previous manifest but not in the current emission. */
    noPrune?: boolean;
    /**
     * Post-mount service names to generate (a `--services` run). When non-empty,
     * the FULL spec is still emitted for models/enums/client/barrels (so shared
     * files stay byte-identical and a brand-new selected service is wired into the
     * client automatically); only per-service resource/test emission is gated to
     * the selection (via `ctx.scopedServices`). Pruning is disabled and the
     * manifest is merged so unselected services' records survive.
     */
    services?: string[];
    /**
     * Public-client generation (`--public-client`): narrow the spec and the
     * hints to the public-client surface before anything else runs, so the
     * emitter writes only what a client without an API key may call. The
     * surface keeps each operation that has `x-public-client: true` on it or
     * on a variant of its union request body. See `toPublicClientSurface`.
     *
     * Give `generate` the full spec and the hints of the config, not a
     * surface that the caller narrowed. `generate` checks `modelHints`
     * against the spec it gets. Thus a hint for a model of a dropped service
     * passes only with the full spec (#809).
     *
     * A `modelHints` key can also name a copy that the narrow step makes
     * (`<Name>PublicClient`, `<Name>PublicClientAllVariants`,
     * `<Name>PublicClientFor<A>And<B>`), and the hint
     * places that copy. See `hintableModels`.
     */
    publicClient?: boolean;
    /** Wire names of request-body fields a public client never sends (config `publicClientOmitFields`). */
    publicClientOmitFields?: string[];
  },
): Promise<GeneratedFile[]> {
  // Each step that comes before the emitter runs: the public-client narrow
  // step, the check of `modelHints`, the `--services` selection, the manifests
  // of the earlier run and their mode. `prepareGeneration` holds those steps,
  // so that a caller that removes files first can do them before the removal.
  const {
    spec,
    operationHints,
    scopedServices,
    outputManifest: outputPrevManifestForCtx,
    targetManifest: targetManifestForCtx,
  } = await prepareGeneration(fullSpec, options);
  const scoped = scopedServices !== undefined;
  // Scoped mode implies no-prune so unselected services' files survive.
  const noPrune = options.noPrune === true || scoped;
  const priorManifestForCtx = targetManifestForCtx ?? outputPrevManifestForCtx;
  const priorTargetManifestPaths = priorManifestForCtx ? new Set(priorManifestForCtx.files) : undefined;
  // Services already generated on disk (from the prior manifest's operations).
  // Only consulted in a scoped run: it keeps already-present services in the
  // aggregate/barrel/client surface (byte-identical regen) while excluding a
  // service the spec just added that this SDK has never generated — which would
  // otherwise be wired into the client/barrels with no implementation behind it.
  const presentServiceKeys = scoped ? manifestServiceKeys(priorManifestForCtx) : undefined;

  const {
    files: withHeaders,
    header,
    operations,
  } = generateFiles(spec, emitter, {
    ...options,
    operationHints,
    priorTargetManifestPaths,
    scopedServices,
    presentServiceKeys,
  });

  if (options.dryRun) {
    if (options.target) {
      console.log(`\nTarget integration (${options.target}):`);
      for (const f of withHeaders) {
        console.log(`  ${f.path}`);
      }
    }
    return withHeaders;
  }

  // The write step is all or nothing. The journal keeps what each path of
  // the output directory and of the target holds before the step changes it.
  // If the step stops, the journal puts each path back: a file that the run
  // added is gone, a file that it changed or removed has its bytes and its
  // permission bits, and each manifest is the one of the earlier run. The
  // run then throws the error of the step.
  const journal = new WriteJournal();
  try {
    await writeRun(emitter, options, journal, {
      withHeaders,
      header,
      operations,
      outputPrevManifestForCtx,
      targetManifestForCtx,
      noPrune,
      scoped,
    });
  } catch (error) {
    journal.restore({ stopped: 'The write step', paths: 'paths that it started to change' });
    throw error;
  }
  return withHeaders;
}

/**
 * The write step of `generate`: each change that a run makes on the disk.
 * The step writes the files of the run to the output directory, removes the
 * files that only the earlier run wrote, writes the manifest and runs the
 * format command. With a target, it then does the same for the target.
 *
 * Each function of the step gets `journal` and changes the disk through it
 * (`diskOf`). `generate` puts each path back when the step throws. A new
 * function that writes, removes or renames a path in this step must get the
 * journal too.
 *
 * The format command is a program of the emitter, and it gets no journal.
 * In the output directory it gets only files that this step wrote, and the
 * journal has a record for each of them. In the target it runs last, so no
 * stop can come after it changes a file. A file that the command makes for
 * itself, for example a cache, has no record.
 */
async function writeRun(
  emitter: Emitter,
  options: { outputDir: string; target?: string; publicClient?: boolean },
  journal: WriteJournal,
  run: {
    withHeaders: GeneratedFile[];
    header: string;
    operations: Record<string, unknown> | undefined;
    outputPrevManifestForCtx: Awaited<ReturnType<typeof readManifest>>;
    targetManifestForCtx: Awaited<ReturnType<typeof readManifest>>;
    noPrune: boolean;
    scoped: boolean;
  },
): Promise<void> {
  const { withHeaders, header, operations, outputPrevManifestForCtx, targetManifestForCtx, noPrune, scoped } = run;

  // Reuse the manifest read before generation; nothing above writes it.
  const outputPrevManifest = outputPrevManifestForCtx;

  const writeResult = await writeFiles(withHeaders, options.outputDir, {
    language: emitter.language,
    header,
    journal,
  });

  if (writeResult.merged.length > 0) {
    console.log(`Merged into ${writeResult.merged.length} existing files (additive only)`);
  }
  if (writeResult.ignored.length > 0) {
    console.log(`Ignored ${writeResult.ignored.length} files (@oagen-ignore-file)`);
  }

  const outputEmittedPaths = withHeaders.map((f) => f.path);
  await applyManifestPrune({
    dir: options.outputDir,
    label: 'Output',
    prevManifest: outputPrevManifest,
    currentPaths: outputEmittedPaths,
    language: emitter.language,
    header,
    noPrune,
    operations,
    scoped,
    publicClient: options.publicClient === true,
    journal,
  });

  // Format output files so the emitter's formatter runs even without --target.
  const allOutputFiles = [...writeResult.written, ...writeResult.merged];
  if (allOutputFiles.length > 0) {
    await formatTargetFiles(emitter, options.outputDir, allOutputFiles);
  }

  // Target integration pass
  if (options.target) {
    // Reuse the manifest we already read to build the emitter context.  This
    // is correct because nothing between the two reads writes the manifest.
    const targetPrevManifest = targetManifestForCtx;

    const targetResult = await integrateGeneratedFiles({
      files: withHeaders,
      language: emitter.language,
      targetDir: options.target,
      header,
      journal,
    });

    if (targetResult.written.length > 0) {
      console.log(`Target: created ${targetResult.written.length} new files`);
    }
    if (targetResult.merged.length > 0) {
      console.log(`Target: merged into ${targetResult.merged.length} existing files (additive only)`);
    }
    if (targetResult.skipped.length > 0) {
      console.log(`Target: skipped ${targetResult.skipped.length} files (excluded or no grammar)`);
    }

    await applyManifestPrune({
      dir: options.target,
      label: 'Target',
      prevManifest: targetPrevManifest,
      currentPaths: targetResult.emittedPaths,
      language: emitter.language,
      header,
      noPrune,
      operations,
      scoped,
      publicClient: options.publicClient === true,
      journal,
    });

    // Run the emitter's formatter on all written/merged/identical files
    const allTargetFiles = [...targetResult.written, ...targetResult.merged, ...targetResult.identical];
    if (allTargetFiles.length > 0) {
      await formatTargetFiles(emitter, options.target, allTargetFiles);
    }
  }
}

/**
 * Prune files recorded in the previous manifest but absent from the current emission,
 * then write the fresh manifest.  Safe on first adoption (no previous manifest).
 */
async function applyManifestPrune(opts: {
  dir: string;
  label: string;
  prevManifest: Awaited<ReturnType<typeof readManifest>>;
  currentPaths: string[];
  language: string;
  header: string;
  noPrune?: boolean;
  operations?: Record<string, unknown>;
  /** When true, union this scoped run's records with the prior manifest. */
  scoped?: boolean;
  /** Record the mode, so the next run in the other mode refuses the directory. */
  publicClient?: boolean;
  /** The journal of the write step. Each removal and each write of the manifest goes through it. */
  journal?: WriteJournal;
}): Promise<void> {
  // A scoped run only emits the selected services' files, so the manifest is
  // merged with the prior records rather than replaced — otherwise unselected
  // services would be dropped from the manifest and mis-pruned on the next run.
  const records = opts.scoped
    ? mergeScopedManifestRecords(opts.prevManifest, opts.currentPaths, opts.operations)
    : { files: opts.currentPaths, operations: opts.operations };
  const manifestOpts = {
    language: opts.language,
    files: records.files,
    operations: records.operations,
    publicClient: opts.publicClient,
  };
  if (opts.noPrune) {
    // Still refresh the manifest so future runs with pruning enabled have a baseline.
    await writeManifest(opts.dir, manifestOpts, opts.journal);
    return;
  }

  if (!opts.prevManifest) {
    console.log(
      `${opts.label}: no ${MANIFEST_FILENAME} found — skipping prune (this baseline manifest will be written now).`,
    );
    await writeManifest(opts.dir, manifestOpts, opts.journal);
    return;
  }

  const stale = computeStalePaths(opts.prevManifest, opts.currentPaths);
  if (stale.length > 0) {
    const { pruned, preserved } = await pruneStaleFiles(opts.dir, stale, {
      header: opts.header,
      journal: opts.journal,
    });
    if (pruned.length > 0) {
      console.log(`${opts.label}: pruned ${pruned.length} stale file${pruned.length === 1 ? '' : 's'}`);
    }
    if (preserved.length > 0) {
      console.log(
        `${opts.label}: preserved ${preserved.length} file${preserved.length === 1 ? '' : 's'} in previous manifest but lacking the auto-generated header (possibly hand-edited).`,
      );
      for (const p of preserved) console.log(`  ${p}`);
    }
  }

  await writeManifest(opts.dir, manifestOpts, opts.journal);
}
