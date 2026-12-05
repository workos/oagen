import type { ApiSpec } from '../ir/types.js';
import { validateModelHints } from '../ir/types.js';
import type { OperationHint } from '../ir/operation-hints.js';
import { toPublicClientSurface } from '../ir/public-client.js';
import { CommandError } from '../errors.js';
import { resolveScopedServices } from './scoped-services.js';
import { MANIFEST_FILENAME, readManifest, type Manifest } from './manifest.js';

/** The options of `generate` that `prepareGeneration` reads. */
export interface PrepareGenerationOptions {
  outputDir: string;
  target?: string;
  operationHints?: Record<string, OperationHint>;
  mountRules?: Record<string, string>;
  modelHints?: Record<string, string>;
  noPrune?: boolean;
  services?: string[];
  publicClient?: boolean;
  publicClientOmitFields?: string[];
}

/** What `generate` knows after its checks, before it calls the emitter. */
export interface PreparedGeneration {
  /** The spec the emitter gets: the full spec, or its public-client surface. */
  spec: ApiSpec;
  /** The hints the emitter context resolves the operations with. */
  operationHints: Record<string, OperationHint> | undefined;
  /** The `--services` selection as post-mount names. It is `undefined` in a run with no selection. */
  scopedServices: Set<string> | undefined;
  /** The manifest of the earlier run in `outputDir`. It is `null` when a `--no-prune` run skips the read. */
  outputManifest: Manifest | null;
  /** The manifest of the earlier run in `target`, read as `outputManifest` is. */
  targetManifest: Manifest | null;
}

/**
 * Do each step of `generate` that comes before the emitter runs: check
 * `modelHints`, narrow a public-client spec, check `--services`, read the
 * manifests and compare their mode with the mode of this run. The function
 * writes nothing.
 *
 * `generate` calls it first. A caller that removes files before it calls
 * `generate` calls it before the removal (the overlay retry of `verify`).
 * Thus an input that `generate` rejects here stops that caller while the
 * files are still there. Put each check that needs no emitter in this
 * function: then it applies to each such caller with no second edit.
 */
export async function prepareGeneration(
  fullSpec: ApiSpec,
  options: PrepareGenerationOptions,
): Promise<PreparedGeneration> {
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

  // Read previous manifests up front so emitters can mark files the prior run
  // wrote as safe-to-overwrite (vs files a human hand-maintains), and so scoped
  // runs can merge prior records. Skipped only when --no-prune is set on a
  // non-scoped run (opting out of lifecycle tracking). Scoped runs always read,
  // even though they force no-prune, because the merge needs the prior records.
  const skipManifestRead = options.noPrune === true && !scoped;
  const outputManifest = skipManifestRead ? null : await readManifest(options.outputDir);
  const targetManifest = options.target && !skipManifestRead ? await readManifest(options.target) : null;
  // A directory generated in the other mode is not written over: prune removes
  // whole files only, and a merged file keeps members the other mode never
  // writes. The user clears it or picks another directory. The guard reads
  // the manifests on its own, so `--no-prune` does not skip it.
  const publicClient = options.publicClient === true;
  assertSameMode(
    skipManifestRead ? await readManifest(options.outputDir) : outputManifest,
    options.outputDir,
    publicClient,
  );
  assertSameMode(
    skipManifestRead && options.target ? await readManifest(options.target) : targetManifest,
    options.target,
    publicClient,
  );

  return { spec, operationHints, scopedServices, outputManifest, targetManifest };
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
