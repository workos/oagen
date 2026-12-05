import type { ApiSpec } from '../ir/types.js';
import { validateModelHints } from '../ir/types.js';
import type { OperationHint, OperationNaming } from '../ir/operation-hints.js';
import type { Emitter, GeneratedFile } from './types.js';
import type { ApiSurface, OverlayLookup } from '../compat/types.js';
import { writeFiles } from './writer.js';
import { generateFiles } from './generate-files.js';
import { resolveScopedServices } from './scoped-services.js';
import { toPublicClientSurface } from '../ir/public-client.js';
import { CommandError } from '../errors.js';
import { integrateGeneratedFiles } from './integrate.js';
import { formatTargetFiles } from './formatter.js';
import {
  computeStalePaths,
  manifestServiceKeys,
  MANIFEST_FILENAME,
  mergeScopedManifestRecords,
  pruneStaleFiles,
  readManifest,
  writeManifest,
  type Manifest,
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
    overlayLookup?: OverlayLookup;
    operationHints?: Record<string, OperationHint>;
    mountRules?: Record<string, string>;
    operationNaming?: OperationNaming;
    modelHints?: Record<string, string>;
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
     * hints to the operations marked `x-public-client: true` before anything
     * else runs, so the emitter writes only what a client without an API key
     * may call. See `toPublicClientSurface`.
     *
     * Give `generate` the full spec and the hints of the config, not a
     * surface that the caller narrowed. `generate` checks `modelHints`
     * against the spec it gets. Thus a hint for a model of a dropped service
     * passes only with the full spec (#809).
     */
    publicClient?: boolean;
    /** Wire names of request-body fields a public client never sends (config `publicClientOmitFields`). */
    publicClientOmitFields?: string[];
  },
): Promise<GeneratedFile[]> {
  // Fail loud on modelHints typos up front, against the FULL spec. Placement
  // (assignModelsToServices) is intentionally lenient because it runs over
  // partial model/service slices; this single check is where typos are caught,
  // and it stays correct in scoped runs because the spec is not filtered.
  if (options.modelHints) {
    validateModelHints(fullSpec.models, fullSpec.services, options.modelHints);
  }

  // A public-client run generates from a narrowed spec. Unlike a scoped run,
  // the IR itself is filtered: the output is a different, smaller SDK, and
  // nothing outside the kept operations may be wired into it.
  const { spec, operationHints } = options.publicClient
    ? toPublicClientSurface(fullSpec, options.operationHints, { omitFields: options.publicClientOmitFields })
    : { spec: fullSpec, operationHints: options.operationHints };

  // Scoped generation: validate + expand the selection to POST-MOUNT names. The
  // spec is NOT filtered — placement/dedup/shared-schemas are computed over the
  // full spec so shared files stay byte-identical; emitters gate only per-service
  // resource/test emission on this set.
  const scopedServices =
    options.services && options.services.length > 0
      ? resolveScopedServices(spec, options.services, options.mountRules)
      : undefined;
  const scoped = scopedServices !== undefined;
  // Scoped mode implies no-prune so unselected services' files survive.
  const noPrune = options.noPrune === true || scoped;

  // Read previous manifests up front so emitters can mark files the prior run
  // wrote as safe-to-overwrite (vs files a human hand-maintains), and so scoped
  // runs can merge prior records. Skipped only when --no-prune is set on a
  // non-scoped run (opting out of lifecycle tracking). Scoped runs always read,
  // even though they force no-prune, because the merge needs the prior records.
  const skipManifestRead = options.noPrune === true && !scoped;
  const outputPrevManifestForCtx = skipManifestRead ? null : await readManifest(options.outputDir);
  const targetManifestForCtx = options.target && !skipManifestRead ? await readManifest(options.target) : null;
  // A directory generated in the other mode is not written over: prune removes
  // whole files only, and a merged file keeps members the other mode never
  // writes. The user clears it or picks another directory. The guard reads
  // the manifests on its own, so `--no-prune` does not skip it.
  const publicClient = options.publicClient === true;
  assertSameMode(
    skipManifestRead ? await readManifest(options.outputDir) : outputPrevManifestForCtx,
    options.outputDir,
    publicClient,
  );
  assertSameMode(
    skipManifestRead && options.target ? await readManifest(options.target) : targetManifestForCtx,
    options.target,
    publicClient,
  );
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

  // Reuse the manifest read before generation; nothing above writes it.
  const outputPrevManifest = outputPrevManifestForCtx;

  const writeResult = await writeFiles(withHeaders, options.outputDir, {
    language: emitter.language,
    header,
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
    });

    // Run the emitter's formatter on all written/merged/identical files
    const allTargetFiles = [...targetResult.written, ...targetResult.merged, ...targetResult.identical];
    if (allTargetFiles.length > 0) {
      await formatTargetFiles(emitter, options.target, allTargetFiles);
    }
  }

  return withHeaders;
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
    await writeManifest(opts.dir, manifestOpts);
    return;
  }

  if (!opts.prevManifest) {
    console.log(
      `${opts.label}: no ${MANIFEST_FILENAME} found — skipping prune (this baseline manifest will be written now).`,
    );
    await writeManifest(opts.dir, manifestOpts);
    return;
  }

  const stale = computeStalePaths(opts.prevManifest, opts.currentPaths);
  if (stale.length > 0) {
    const { pruned, preserved } = await pruneStaleFiles(opts.dir, stale, { header: opts.header });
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

  await writeManifest(opts.dir, manifestOpts);
}

/**
 * Refuse to write a public-client SDK over a full one, or the reverse. The
 * prior manifest records the mode; a directory with no manifest is taken as
 * fresh.
 */
function assertSameMode(prior: Manifest | null, dir: string | undefined, publicClient: boolean): void {
  if (!prior || !dir) return;
  const priorPublic = prior.publicClient === true;
  if (priorPublic === publicClient) return;
  const was = priorPublic ? 'as a public-client SDK' : 'in full mode';
  const now = publicClient ? 'a public-client SDK' : 'a full SDK';
  throw new CommandError(
    `${dir} was generated ${was}; this run would write ${now} over it`,
    `Delete the files its ${MANIFEST_FILENAME} lists and the manifest, or use a separate output directory. A file that survives a mode change can keep members the other mode never writes.`,
    1,
  );
}
