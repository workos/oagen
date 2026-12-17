import * as path from 'node:path';
import type { ApiSpec, Model, TypeRef, Service, Operation, Webhook } from '../ir/types.js';
import {
  walkTypeRef,
  collectResponseHeaders,
  collectModelTypeRefs,
  collectRequestBodyTypes,
  collectResponseBodyTypes,
  collectWebhookTypeRefs,
} from '../ir/types.js';
import type { OperationHint, OperationNaming } from '../ir/operation-hints.js';
import { resolveOperations } from '../ir/operation-hints.js';
import type { Emitter, EmitterContext, GeneratedFile, OperationsMap } from './types.js';
import type { ApiSurface, OverlayLookup } from '../compat/types.js';
import { toSnakeCase } from '../utils/naming.js';
import { canonicalServiceKey } from './scoped-services.js';
import { mapFilesForTargetIntegration } from './integrate.js';
import { oneFileForEachPath, samePathWarning } from './one-file-per-path.js';
import type { SamePathConflict, SamePathEntry } from './one-file-per-path.js';

export function buildEmitterContext(
  spec: ApiSpec,
  options: {
    namespace: string;
    outputDir: string;
    apiSurface?: ApiSurface;
    overlayLookup?: OverlayLookup;
    operationHints?: Record<string, OperationHint>;
    mountRules?: Record<string, string>;
    operationNaming?: OperationNaming;
    modelHints?: Record<string, string>;
    emitterOptions?: Record<string, unknown>;
    target?: string;
    priorTargetManifestPaths?: Set<string>;
    scopedServices?: Set<string>;
    presentServiceKeys?: Set<string>;
    publicClient?: boolean;
  },
): EmitterContext {
  const resolvedOperations = resolveOperations(
    spec,
    options.operationHints,
    options.mountRules,
    options.operationNaming,
  );

  // In a scoped run, derive the model/enum allow-lists = names reachable from the
  // SELECTED source services only (those whose post-mount target is selected).
  // Emitters write a model/enum FILE only when it is in these sets, so a
  // non-selected service's models/enums are left byte-for-byte untouched — even
  // when their spec drifted. Barrels/clients still reference every on-disk
  // service (aggregateSurfaceServices), so those untouched files stay importable.
  //
  // This is the MINIMAL-scope contract: a scoped `--services X` run touches only
  // X's own files. It relies on the emitters correspondingly NOT regenerating
  // present services' fixtures and skipping the wholesale round-trip test in a
  // scoped run — otherwise a fresh fixture would assert a field the (untouched)
  // present model lacks. The three must move together; keeping the whole surface
  // consistent instead (the prior behaviour) is the trade-off we chose against:
  // it made every scoped run flush all on-disk drift, defeating the point of
  // scoping. The SDK may lag on non-selected services until they're regenerated.
  let scopedModelNames: Set<string> | undefined;
  let scopedEnumNames: Set<string> | undefined;
  if (options.scopedServices && options.scopedServices.size > 0) {
    const selected = options.scopedServices;
    // Seed reachability from ONLY the operations that mount to a selected target
    // — not from every operation of a source service that has one op mounted
    // there. `resolveOperations` honours per-operation `mountOn` hints, so a
    // single source service can split across targets; collecting the whole
    // service would pull its sibling operations' models (mounted elsewhere) into
    // scope and regenerate non-selected model files, breaking the selected-only
    // contract. Build temp services carrying just the selected operations.
    const selectedOpsByService = new Map<string, Operation[]>();
    for (const r of resolvedOperations) {
      if (!selected.has(r.mountOn)) continue;
      const ops = selectedOpsByService.get(r.service.name) ?? [];
      ops.push(r.operation);
      selectedOpsByService.set(r.service.name, ops);
    }
    const selectedSourceServices = spec.services
      .filter((s) => selectedOpsByService.has(s.name))
      .map((s) => ({ ...s, operations: selectedOpsByService.get(s.name)! }));
    const reachable = collectReferencedNames(selectedSourceServices, spec.models, { preserveAllDiscriminated: false });
    scopedModelNames = reachable.models;
    scopedEnumNames = reachable.enums;
  }

  // The emitter gets the types that the run writes, and no other
  // (`reachableSpecOf`). An emitter reads `ctx.spec.models` and
  // `ctx.spec.enums` to name a type and to write an index. A type with no
  // file in those lists gives a file of the SDK a name that the SDK does not
  // define. A `--services` run gets the spec of the run with no selection:
  // an emitter places and names each type as that run does, so that a
  // shared file keeps its bytes.
  const emitterSpec = reachableSpecOf(spec, { publicClient: options.publicClient === true });

  return {
    namespace: toSnakeCase(options.namespace),
    namespacePascal: options.namespace,
    spec: emitterSpec,
    outputDir: options.outputDir,
    apiSurface: options.apiSurface,
    overlayLookup: options.overlayLookup,
    resolvedOperations,
    modelHints: options.modelHints,
    emitterOptions: options.emitterOptions,
    targetDir: options.target,
    priorTargetManifestPaths: options.priorTargetManifestPaths,
    scopedServices: options.scopedServices,
    presentServiceKeys: options.presentServiceKeys,
    scopedModelNames,
    scopedEnumNames,
    publicClient: options.publicClient,
  };
}

/**
 * The services an aggregate (barrel/client/test) generator may reference in a
 * scoped run: the selected services plus every service the prior manifest
 * recorded as already on disk. A service the spec just added that is neither
 * selected nor already generated is excluded — otherwise the client/barrels
 * would import a resource/model whose file this run does not emit (the orphaned
 * `agents/__init__.py → ._resource` class of build break).
 *
 * Outside a scoped run (full generation), every service is in surface.
 */
export function aggregateSurfaceServices(spec: ApiSpec, ctx: EmitterContext): Service[] {
  const scope = ctx.scopedServices;
  if (!scope || scope.size === 0) return spec.services;
  const present = ctx.presentServiceKeys ?? new Set<string>();
  // A source service can contribute to several SDK clients. Its first
  // operation cannot decide whether a later client's models are reachable.
  const mounts = new Map(ctx.resolvedOperations?.map(({ operation, mountOn }) => [operation, mountOn]));
  const included = (name: string) => scope.has(name) || present.has(canonicalServiceKey(name));
  return spec.services.flatMap((service) => {
    const operations = service.operations.filter((op) => included(mounts.get(op) ?? service.name));
    if (!operations.length) return !service.operations.length && included(service.name) ? [service] : [];
    return operations.length === service.operations.length ? [service] : [{ ...service, operations }];
  });
}

/**
 * Collect model and enum names transitively referenced by service operations.
 * Walks operation parameters, request bodies, responses, and pagination item
 * and envelope types, then chases model field references until the set stabilizes.
 */
export function collectReferencedNames(
  services: Service[],
  models: Model[],
  opts: { preserveAllDiscriminated?: boolean; webhooks?: Webhook[] } = {},
): { models: Set<string>; enums: Set<string> } {
  // Default: preserve EVERY discriminated/event model as public surface (full
  // emission). Strict mode (`preserveAllDiscriminated: false`, used to compute a
  // scoped run's reachable set) skips that blanket and instead chases the mapping
  // variants of discriminated models that are actually reached — so a scoped
  // service doesn't pull in the entire unrelated event tree.
  const preserveAllDiscriminated = opts.preserveAllDiscriminated !== false;
  const referencedModels = new Set<string>();
  const referencedEnums = new Set<string>();

  const collectFromTypeRef = (ref: TypeRef): void => {
    walkTypeRef(ref, {
      model: (r) => referencedModels.add(r.name),
      enum: (r) => referencedEnums.add(r.name),
    });
  };

  // Seed: walk every operation's params, request body, response, errors, and pagination
  for (const service of services) {
    for (const op of service.operations) {
      for (const p of [
        ...op.pathParams,
        ...op.queryParams,
        ...(op.bodyOwnedQueryParams ?? []),
        ...op.headerParams,
        ...(op.cookieParams ?? []),
      ]) {
        collectFromTypeRef(p.type);
      }
      if (op.requestBody) collectFromTypeRef(op.requestBody);
      for (const { type } of collectRequestBodyTypes(op)) collectFromTypeRef(type);
      collectFromTypeRef(op.response);
      if (op.pagination) {
        collectFromTypeRef(op.pagination.itemType);
        for (const field of op.pagination.envelopeFields ?? []) collectFromTypeRef(field.type);
      }
      for (const header of collectResponseHeaders(op)) collectFromTypeRef(header.type);
      for (const { type } of collectResponseBodyTypes(op)) collectFromTypeRef(type);
      for (const err of op.errors) {
        if (err.type) collectFromTypeRef(err.type);
      }
      if (op.successResponses) {
        for (const sr of op.successResponses) {
          collectFromTypeRef(sr.type);
        }
      }
      // A callback's payload or header type is public surface too, handed to
      // the user as a webhook's is (#382); nested callbacks come with it.
      for (const callback of op.callbacks ?? []) {
        for (const ref of collectWebhookTypeRefs(callback)) collectFromTypeRef(ref);
      }
    }
  }

  // A webhook payload or header type is public surface an emitter hands the
  // user, so it seeds reachability like an operation's types; without this a
  // model referenced only by a webhook would be pruned as an orphan. Its
  // callbacks' types come with it (`collectWebhookTypeRefs` reaches them).
  for (const webhook of opts.webhooks ?? []) {
    for (const ref of collectWebhookTypeRefs(webhook)) collectFromTypeRef(ref);
  }

  // Preserve discriminated models as public SDK types even when no operation
  // returns them directly. This matters for event/webhook unions where the base
  // operation references a generic envelope but the variant structs are still
  // useful public surface.
  //
  // Also preserve the variants mapped from an `allOf [base, oneOf […]]` base
  // (carried as `Model.discriminator.mapping`). The base model is reached
  // through the operation; without explicitly chasing its mapping, the
  // variant structs would be unreachable and the dispatcher would dangle
  // imports.
  if (preserveAllDiscriminated) {
    for (const model of models) {
      if (isDiscriminatedModel(model)) {
        referencedModels.add(model.name);
      }
      const disc = model.discriminator;
      if (disc?.mapping) {
        for (const variantName of Object.values(disc.mapping)) {
          referencedModels.add(variantName);
        }
      }
    }
  }

  // Chase: transitively resolve model field references until stable
  const modelsByName = new Map(models.map((m) => [m.name, m]));
  const visited = new Set<string>();
  const queue = [...referencedModels];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (visited.has(name)) continue;
    visited.add(name);
    const model = modelsByName.get(name);
    if (!model) continue;
    // A reached discriminated base pulls in its mapping variants (the dispatcher
    // would otherwise dangle). In full mode this is redundant with the blanket
    // pass above; in strict mode it is the only path that includes variants.
    const disc = model.discriminator;
    if (disc?.mapping) {
      for (const variantName of Object.values(disc.mapping)) {
        if (!referencedModels.has(variantName)) {
          referencedModels.add(variantName);
          queue.push(variantName);
        }
      }
    }
    // Fields and, for a named union, its variants: a union alias dangles
    // without the models it is a union of. Then the bases a composed
    // component names (`Model.bases`): an emitter that writes the model as
    // an extension of them needs them emitted, as a dispatcher needs its
    // variants (#591).
    for (const ref of [...collectModelTypeRefs(model), ...(model.bases ?? [])]) {
      collectFromTypeRef(ref);
      // If new models were discovered, enqueue them
      for (const m of referencedModels) {
        if (!visited.has(m)) queue.push(m);
      }
    }
  }

  return { models: referencedModels, enums: referencedEnums };
}

function isDiscriminatedModel(model: Model): boolean {
  return model.fields.some(
    (field) =>
      (field.name === 'event' || field.name === 'type' || field.name === 'object') && field.type.kind === 'literal',
  );
}

/**
 * `surfaceSpec` with the models and the enums that a run gives the emitter,
 * and no other. `generateAllFiles` gives `generateModels` and
 * `generateEnums` those two lists. Thus the SDK has no file for a model or
 * an enum that the result does not hold.
 *
 * The lists hold the types that the services and the webhooks of
 * `surfaceSpec` reach (`collectReferencedNames`). A full run also keeps each
 * discriminated model. A `--services` run (`mode.scoped`) and a
 * public-client run (`mode.publicClient`) do not keep them.
 *
 * `surfaceSpec` holds the services of the run: each service of the spec, or
 * the services that a `--services` run keeps (`aggregateSurfaceServices`).
 * For a public-client run, it is the surface of `toPublicClientSurface`.
 * That surface leaves each model and each enum of the document in place,
 * and this function removes the ones that no kept operation reaches.
 *
 * This is the one function that tells which types a run writes. Three
 * steps read it, so that they hold the same types:
 *
 * - The emitter context (`buildEmitterContext`): `ctx.spec` is the result
 *   for the run with no `--services` selection.
 * - The lists of `generateModels` and `generateEnums`, and the spec of each
 *   other method of the emitter (`generateAllFiles`).
 * - The compat scope and the staleness check of `verify`, for a full SDK and
 *   for a public-client SDK (`compatScopeSpec`).
 *
 * The result is `surfaceSpec` itself when it holds no other type. Give the
 * function the spec of the run, and not a result of an earlier call. In a
 * public-client run and in a `--services` run, a second call with the same
 * `mode` changes nothing. In a full run, a second call can remove a type.
 * The first call keeps the models that the mapping of a discriminator
 * names, also for a model that it does not keep.
 */
export function reachableSpecOf(
  surfaceSpec: ApiSpec,
  mode: { scoped?: boolean; publicClient?: boolean } = {},
): ApiSpec {
  const referenced = collectReferencedNames(surfaceSpec.services, surfaceSpec.models, {
    preserveAllDiscriminated: !mode.scoped && !mode.publicClient,
    webhooks: surfaceSpec.webhooks,
  });
  const models = surfaceSpec.models.filter((m) => referenced.models.has(m.name));
  const enums = surfaceSpec.enums.filter((e) => referenced.enums.has(e.name));
  if (models.length === surfaceSpec.models.length && enums.length === surfaceSpec.enums.length) return surfaceSpec;
  return { ...surfaceSpec, models, enums };
}

/**
 * Collect all generated files from an emitter (no headers, no path prefixes).
 *
 * A full run emits over the whole spec. A scoped (`--services`) run still emits
 * model placement, dedup, the root client, and aggregate/barrel files
 * byte-identically for every service ALREADY on disk (plus the brand-new
 * selected service, which is wired into the client automatically) — but it
 * narrows that surface to `selected ∪ already-on-disk` services
 * (`aggregateSurfaceServices`). A service the spec just added that is neither
 * selected nor already generated is dropped from the surface entirely, so its
 * models/discriminators are not pulled into reachability and barrels/the client
 * never import a resource this run does not emit. The emitters additionally
 * consult `ctx.scopedServices` to emit only the selected services' per-service
 * resource/test files.
 *
 * The result holds each entry that the emitter returned. `generateFiles`
 * makes one entry of the entries that are one file (`filesOfRun`).
 */
export function generateAllFiles(spec: ApiSpec, emitter: Emitter, ctx: EmitterContext): GeneratedFile[] {
  // The caller can make the context by hand, so this step does not read the
  // types from `ctx.spec`. It asks the function that the context asks.
  return emitAllFiles(spec, reachableSpecOf(spec, { publicClient: ctx.publicClient === true }), emitter, ctx).files;
}

/**
 * `generateAllFiles`, with `runSpec` as the spec of the run with no
 * `--services` selection: `reachableSpecOf` of `spec`. `generateFiles` gives
 * the spec of the context that it built, so that one run makes one call.
 *
 * `sources[i]` names the method of the emitter that returned `files[i]`, and
 * the place of the entry in the result of that method: `generateModels[3]`.
 */
function emitAllFiles(
  spec: ApiSpec,
  runSpec: ApiSpec,
  emitter: Emitter,
  ctx: EmitterContext,
): { files: GeneratedFile[]; sources: string[] } {
  const scoped = !!ctx.scopedServices && ctx.scopedServices.size > 0;
  const publicClient = ctx.publicClient === true;
  const surfaceServices = aggregateSurfaceServices(spec, ctx);
  // In a scoped run, restrict the blanket discriminated/event preservation to
  // models reachable from the in-surface services; otherwise an out-of-scope,
  // never-generated service's discriminated models (e.g. AgentRegistration*)
  // would still be force-included and emit orphaned converters/variants.
  // Webhooks are not a service, so no scope selects or excludes them: their
  // payload models are in surface in every run, exactly as in a full one.
  // A public-client run also skips the blanket: the surface is the handful of
  // operations a client without an API key may call, and every model with an
  // `object` or `event` field would otherwise ride along.
  //
  // The client gets the types of the run with no selection, as the context
  // does (`buildEmitterContext`), with the services of this run. Without a
  // selection, those types are the types that this run writes.
  const surfaceSpec: ApiSpec = { ...runSpec, services: surfaceServices };
  const written = scoped
    ? reachableSpecOf({ ...spec, services: surfaceServices }, { scoped, publicClient })
    : surfaceSpec;
  // The two lists are lists of their own, as before. An emitter that sorts
  // a list in place then does not change the lists of the context.
  const reachableSpec: ApiSpec = { ...written, models: [...written.models], enums: [...written.enums] };

  const files: GeneratedFile[] = [];
  const sources: string[] = [];
  const collect = (method: keyof Emitter, returned: GeneratedFile[]): void => {
    let place = 0;
    for (const file of returned) {
      files.push(file);
      sources.push(`${method}[${place++}]`);
    }
  };
  collect('generateModels', emitter.generateModels(reachableSpec.models, ctx));
  collect('generateEnums', emitter.generateEnums(reachableSpec.enums, ctx));
  collect('generateResources', emitter.generateResources(surfaceServices, ctx));
  collect('generateClient', emitter.generateClient(surfaceSpec, ctx));
  collect('generateErrors', emitter.generateErrors(ctx));
  collect('generateTypeSignatures', emitter.generateTypeSignatures?.(reachableSpec, ctx) ?? []);
  collect('generateTests', emitter.generateTests(reachableSpec, ctx));
  return { files, sources };
}

/**
 * The files that a run gives the writer: `files` with one entry for each
 * file. This is the one check of the paths of a run. `generateFiles` calls
 * it before a write, so `generate`, `generate --dry-run` and the retry of
 * `verify` get the same result and the same warnings.
 *
 * `files` holds the entries with their headers, and `sources` tells where
 * each comes from (`emitAllFiles`).
 *
 * Entries that the writer resolves to one path, with the same content and
 * the same write options, are one file: the result holds one entry for
 * them, and the run gives no message (`oneFileForEachPath`). Entries of one
 * path that are not one file get one warning, which names the path and two
 * of the entries. The writer gets each of them, as before: an emitter of an
 * SDK that exists can return such entries, and a stop would end a run that
 * writes that SDK today.
 *
 * With `target`, the same check reads the list of the target pass
 * (`targetConflictsOf`). An entry of a conflict of the target stays in the
 * result, also when it is the same file as an earlier entry of its path in
 * the output directory: the writer of the target applies each entry of
 * that conflict in turn. A path that the two directories share has its
 * warning from the check of the output directory.
 */
function filesOfRun(
  files: GeneratedFile[],
  sources: string[],
  dirs: { outputDir: string; target?: string; language: string },
): GeneratedFile[] {
  // `generate` runs the target pass for a target that is not empty.
  const targetConflicts = dirs.target ? targetConflictsOf(files, sources, dirs.target, dirs.language) : [];
  const needed = new Set(targetConflicts.flatMap((conflict) => conflict.entries.map((entry) => entry.index)));
  const run = oneFileForEachPath(files, sources, dirs.outputDir, needed);
  for (const conflict of run.conflicts) console.warn(samePathWarning(conflict));

  const outputPathOf = (entry: SamePathEntry): string => path.join(dirs.outputDir, files[entry.index].path);
  for (const conflict of targetConflicts) {
    const outputPath = outputPathOf(conflict.entries[0]);
    if (conflict.entries.every((entry) => outputPathOf(entry) === outputPath)) continue;
    console.warn(samePathWarning(conflict, 'target'));
  }
  return run.files;
}

/**
 * The conflicts of the list of the target pass: the paths of the target
 * whose entries are not one file. The target pass removes the `<language>/`
 * prefix of a path (`mapFilesForTargetIntegration`), so two paths of the
 * output directory can be one path of the target. It does not read
 * `skipIfExists`, and it gets no entry with `integrateTarget: false`.
 *
 * `files` holds each entry of the emitter, with its header. The `index` of
 * an entry of a record is its place in `files`. The source of an entry
 * names its path in the output directory when the target pass changes it.
 */
function targetConflictsOf(
  files: GeneratedFile[],
  sources: string[],
  target: string,
  language: string,
): SamePathConflict[] {
  const targetFiles: GeneratedFile[] = [];
  const targetSources: string[] = [];
  const placeInFiles: number[] = [];
  files.forEach((file, index) => {
    for (const mapped of mapFilesForTargetIntegration([file], language)) {
      targetFiles.push(mapped);
      targetSources.push(mapped.path === file.path ? sources[index] : `${sources[index]} ("${file.path}")`);
      placeInFiles.push(index);
    }
  });
  const inFiles = (entry: SamePathEntry): SamePathEntry => ({ ...entry, index: placeInFiles[entry.index] });
  return oneFileForEachPath(targetFiles, targetSources, target).conflicts.map((conflict) => ({
    ...conflict,
    entries: conflict.entries.map(inFiles),
    other: inFiles(conflict.other),
  }));
}

/** Apply file header to generated files, respecting headerPlacement and JSON files. */
export function applyFileHeaders(files: GeneratedFile[], header: string): GeneratedFile[] {
  return files.map((f) => ({
    ...f,
    content:
      !header || f.path.endsWith('.json') || f.headerPlacement === 'skip' ? f.content : header + '\n\n' + f.content,
    skipIfExists: f.skipIfExists ?? false,
  }));
}

export function generateFiles(
  spec: ApiSpec,
  emitter: Emitter,
  options: {
    namespace: string;
    outputDir: string;
    apiSurface?: ApiSurface;
    overlayLookup?: OverlayLookup;
    operationHints?: Record<string, OperationHint>;
    mountRules?: Record<string, string>;
    operationNaming?: OperationNaming;
    modelHints?: Record<string, string>;
    emitterOptions?: Record<string, unknown>;
    target?: string;
    priorTargetManifestPaths?: Set<string>;
    /** Scoped-generation signal (POST-MOUNT names); set on ctx for emitters to gate per-service emission. */
    scopedServices?: Set<string>;
    /** Canonical keys of services already on disk (prior manifest); narrows the scoped aggregate surface. */
    presentServiceKeys?: Set<string>;
    /** Public-client run: the spec is already narrowed; set on ctx and switch off the discriminated-model blanket. */
    publicClient?: boolean;
  },
): { files: GeneratedFile[]; ctx: EmitterContext; header: string; operations?: OperationsMap } {
  const ctx = buildEmitterContext(spec, options);
  const emitted = emitAllFiles(spec, ctx.spec, emitter, ctx);
  // Record operations for the SAME surface generateAllFiles emitted (scope ∪
  // already-on-disk in a scoped run; the full spec otherwise). Recording a
  // never-generated, out-of-scope service here would persist it into the merged
  // manifest and make the next scoped run treat it as present — re-opening the
  // orphan it was just kept out of.
  // The spec holds the types of the context, as the spec of the client does.
  const surfaceSpec: ApiSpec = { ...ctx.spec, services: aggregateSurfaceServices(spec, ctx) };
  const operations = emitter.buildOperationsMap?.(surfaceSpec, ctx);
  const header = emitter.fileHeader();
  const files = filesOfRun(applyFileHeaders(emitted.files, header), emitted.sources, {
    outputDir: options.outputDir,
    target: options.target,
    language: emitter.language,
  });
  return { files, ctx, header, operations };
}
