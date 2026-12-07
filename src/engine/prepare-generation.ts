import type { ApiSpec, Model } from '../ir/types.js';
import { validateModelHints } from '../ir/types.js';
import type { OperationHint } from '../ir/operation-hints.js';
import { validateSplitTargets } from '../ir/operation-hints.js';
import type { FieldHints, FieldHintTargets } from '../ir/field-hints.js';
import { applyFieldHintsToCopies, modelsAddedTo, validateFieldHints } from '../ir/field-hints.js';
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
  /**
   * The `fieldHints` of the config, as `parseSpec` got them. The parser
   * applied them to the models of the document. `prepareGeneration` checks
   * each entry (`validateFieldHints`), and a public-client run gives each
   * copy the domain names of its own key (`applyFieldHintsToCopies`).
   */
  fieldHints?: FieldHints;
  /**
   * The record that `parseSpec` gave for `fieldHints`
   * (`ParseOptions.onFieldHintTargets`). With it, the check accepts a key
   * that names an error body that the parser folded onto a shared model.
   */
  fieldHintTargets?: FieldHintTargets;
  noPrune?: boolean;
  services?: string[];
  publicClient?: boolean;
  publicClientOmitFields?: string[];
}

/** What `generate` knows after its checks, before it calls the emitter. */
export interface PreparedGeneration {
  /**
   * The spec of the run: the full spec, or its public-client surface. The
   * emitter gets it with the types that the run writes, and no other
   * (`reachableSpecOf`).
   */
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
 * Do each step of `generate` that comes before the emitter runs: narrow a
 * public-client spec, check `modelHints`, check `fieldHints`, check the
 * `split` wrappers of `operationHints`, check `--services`, read the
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
  // The narrow step of a public-client run. See `emittedSpecOf`.
  const { spec, operationHints } = emittedSpecOf(fullSpec, options);

  // A full run makes no copy. A check of a hint that finds a name that the
  // full spec does not hold asks one question: is this a name of the
  // public-client run of the same config? `publicClientSpecOf` gives the
  // spec of that run. The run computes it one time at most, and only for
  // such a name. The three checks below share the answer.
  let otherRun: { spec: ApiSpec | undefined } | undefined;
  const publicClientSpec = (): ApiSpec | undefined =>
    (otherRun ??= { spec: publicClientSpecOf(fullSpec, options) }).spec;
  const hintable = (keys: string[]): Model[] => hintableModels(fullSpec, spec, keys, publicClientSpec);

  // Fail loud on modelHints typos up front. Placement (assignModelsToServices)
  // is intentionally lenient because it runs over partial model/service
  // slices; this single check is where typos are caught, and it stays correct
  // in scoped runs because the spec is not filtered. The services are those
  // of the FULL spec, and the models are those of `hintableModels`. The check
  // comes after the narrow step, because only that step knows the copies:
  // without a surface, the name of a copy and an unknown name look the same.
  // Thus a document that the narrow step refuses stops a public-client run
  // first.
  if (options.modelHints) {
    validateModelHints(hintable(Object.keys(options.modelHints)), fullSpec.services, options.modelHints);
  }

  // The same kind of check for `fieldHints`: a key that names no model, or a
  // field name that its model does not have, stops the run. The parser reads
  // such an entry for no field and gives no message. The models are those of
  // `hintableModels`, as for `modelHints`: each model of the FULL spec, and
  // each copy of the surface. Thus a hint for a model that the run does not
  // write stays valid, and a key can name a copy. A key that the record of
  // the parser holds is not unknown: it names an error body that the parser
  // folded. See `validateFieldHints`.
  if (options.fieldHints) {
    const read = options.fieldHintTargets ?? {};
    const keys = Object.keys(options.fieldHints).filter((key) => !Object.hasOwn(read, key));
    validateFieldHints(hintable(keys), options.fieldHints, options.fieldHintTargets);
  }

  // The same kind of check for the `split` wrappers of `operationHints`: a
  // `targetVariant` that names no variant of the request body of its
  // operation stops the run. The check reads the hints of the config, not
  // the narrowed hints: the narrow step drops a wrapper of a narrowed
  // operation by its `targetVariant`, so a typing error would leave no
  // wrapper to check. The variants are those of the FULL spec. Thus a hint
  // for an operation that the surface narrows or drops is checked as in a
  // full run. The check reads the spec that the emitter gets too: a wrapper
  // of an operation with the mark can name a copy that is a variant of the
  // body in the surface. A full run stops on the name of a copy too: a
  // wrapper is a method of the SDK, so the run cannot ignore it. The spec of
  // the public-client run is there for the message only. See
  // `validateSplitTargets`.
  if (options.operationHints) {
    validateSplitTargets(options.operationHints, fullSpec, spec, publicClientSpec);
  }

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
 * The spec and the hints that the emitter gets, from the spec and the hints
 * that `generate` gets. Without `publicClient`, they are the two inputs
 * themselves. With it, they are the public-client surface: one call of
 * `toPublicClientSurface` narrows the two, because only the hints of that
 * call name the copy that replaced a `split` target.
 *
 * A public-client run generates from a narrowed spec. Unlike a scoped run,
 * the IR itself is filtered: the output is a different, smaller SDK, and
 * nothing outside the kept operations may be wired into it.
 *
 * With `fieldHints`, each copy that the narrow step made gets the domain
 * names of its own key (`applyFieldHintsToCopies`). The parser applied the
 * other entries before the narrow step. The function does not check the
 * entries: `prepareGeneration` does.
 *
 * `prepareGeneration` calls this function first. A step that must read the
 * spec of the emitter before `generate` runs calls it too, with the same
 * options: the compat overlay of `generate --api-surface`, and each check of
 * `verify`. Thus each of them reads the surface that the emitter gets.
 *
 * The spec holds each model and each enum of the document. The engine gives
 * the emitter the ones that the run writes, and no other: the emitter
 * context holds the result of `reachableSpecOf` for this spec.
 */
export function emittedSpecOf(
  fullSpec: ApiSpec,
  options: Pick<PrepareGenerationOptions, 'operationHints' | 'publicClient' | 'publicClientOmitFields' | 'fieldHints'>,
): { spec: ApiSpec; operationHints?: Record<string, OperationHint> } {
  if (!options.publicClient) return { spec: fullSpec, operationHints: options.operationHints };
  const surface = toPublicClientSurface(fullSpec, options.operationHints, {
    omitFields: options.publicClientOmitFields,
  });
  if (!options.fieldHints) return surface;
  const spec = applyFieldHintsToCopies(fullSpec, surface.spec, options.fieldHints);
  return spec === surface.spec ? surface : { ...surface, spec };
}

/**
 * The models that a `modelHints` key or a `fieldHints` key can name: each
 * model of `fullSpec`, and each copy of the public-client surface of
 * `fullSpec` with the config of the run. `emittedSpec` is the spec that the
 * emitter gets.
 *
 * A copy is a model that only the surface of `toPublicClientSurface` holds:
 * `<Name>PublicClient`, `<Name>PublicClientAllVariants` and
 * `<Name>PublicClientFor<A>And<B>`. The emitter of a public-client run gets
 * each copy, because a request body of the surface reaches it. Thus a hint
 * can place a copy:
 * `{ GrantPublicClient: 'Tokens' }`.
 *
 * - With `--public-client`, `emittedSpec` is that surface, and the copies
 *   are the models that only `emittedSpec` holds (`modelsAddedTo`).
 * - Without `--public-client`, the two specs are one, and the run makes no
 *   copy. `keys` holds the keys of the hint, and `publicClientSpec` gives
 *   the spec of the public-client run of the same config
 *   (`publicClientSpecOf`). The function calls `publicClientSpec` only when
 *   a key names no model of `fullSpec`. When each key names a model, the
 *   result is `fullSpec.models` itself.
 *
 * Thus a full run and a public-client run with one config accept the same
 * keys. One config file can hold the hint of a copy and serve the two runs.
 * A full run does not use that hint: its spec holds no model with the name
 * of the key, so no step places or changes a model for it.
 *
 * The result holds each model of the full spec. Thus a hint for a model that
 * only a dropped operation reads stays valid (#809). A key that names no
 * model of the result is unknown, in each run. The name of a copy that the
 * config does not make is such a key: `GrantPublicClientAllVariants` in a
 * config with no `publicClientOmitFields`.
 *
 * A copy has no `modelHints` entry but its own. It does not take the entry
 * of the model that it copies. A copy has the domain names of the model
 * that it copies, and a `fieldHints` key of its own gives it other names.
 */
export function hintableModels(
  fullSpec: ApiSpec,
  emittedSpec: ApiSpec,
  keys: readonly string[] = [],
  publicClientSpec: () => ApiSpec | undefined = () => undefined,
): Model[] {
  if (emittedSpec !== fullSpec) return [...fullSpec.models, ...modelsAddedTo(fullSpec, emittedSpec)];
  const inFullSpec = new Set(fullSpec.models.map((m) => m.name));
  if (keys.every((key) => inFullSpec.has(key))) return fullSpec.models;
  const surface = publicClientSpec();
  const copies = surface ? modelsAddedTo(fullSpec, surface) : [];
  return copies.length === 0 ? fullSpec.models : [...fullSpec.models, ...copies];
}

/**
 * The spec that the emitter of a `--public-client` run of `fullSpec` gets
 * with the config of `options` (`emittedSpecOf`). The result is `undefined`
 * when the narrow step refuses the document: that run stops, and makes no
 * surface.
 *
 * A full run asks this function about a name of a hint that the full spec
 * does not hold. The spec of the public-client run tells a copy
 * (`<Name>PublicClient`) from a name that no run has: see `hintableModels`
 * for `modelHints` and `fieldHints`, and `validateSplitTargets` for the
 * `split` wrappers. Thus a full run and a public-client run read one config
 * in one way. A full run does not narrow, so it does not stop with the
 * error of the narrow step.
 *
 * The models of that spec come from the document and from
 * `publicClientOmitFields`. A full run reads `publicClientOmitFields` here,
 * and in no other step.
 */
export function publicClientSpecOf(
  fullSpec: ApiSpec,
  options: Pick<PrepareGenerationOptions, 'operationHints' | 'publicClientOmitFields' | 'fieldHints'>,
): ApiSpec | undefined {
  try {
    return emittedSpecOf(fullSpec, { ...options, publicClient: true }).spec;
  } catch {
    // Each error here is an error of a run that the caller does not do. That
    // run makes no spec, so no name of the config is a name of that run.
    return undefined;
  }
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
