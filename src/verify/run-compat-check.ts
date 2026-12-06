import { getExtractor } from '../compat/extractor-registry.js';
import {
  diffSnapshots,
  specDerivedNames,
  specDerivedFieldPaths,
  specDerivedMethodPaths,
  specDerivedEnumValues,
  filterSurface,
} from '../compat/differ.js';
import { apiSurfaceToSnapshot } from '../compat/ir.js';
import type { LanguageId } from '../compat/ir.js';
import {
  applyCompatFailPolicy,
  getDefaultPolicy,
  mergePolicy,
  resolveCompatFailPolicy,
  withCompatPolicy,
} from '../compat/policy.js';
import type { CompatFailPolicy, CompatPolicyHints } from '../compat/policy.js';
import type { ApiSpec } from '../ir/types.js';
import type { OperationResolution } from '../ir/operation-hints.js';
import type { ApiSurface, LanguageHints, OverlayLookup } from '../compat/types.js';
import { buildOverlayLookup, type ManifestEntry } from '../compat/overlay.js';
import { readManifestSync } from '../engine/manifest-reader.js';
import { reachableSpecOf } from '../engine/generate-files.js';
import { countPreservedSymbols, symbolCount } from './preserved-symbols.js';
import type { CompatCheckResult } from './types.js';

/**
 * The overlay `generate --api-surface` writes the SDK in `outputDir` with:
 * the baseline's own names for the operations the `.oagen-manifest.json`
 * there maps (`buildOverlayLookup`), and nothing without a manifest. The
 * compat scope and the staleness check read it, so a baseline method the
 * overlay keeps (`Animals.fetchAll` for `GET /pets`) stays in scope under
 * the name `generate` wrote. `emittedSpec` is the spec that the emitter
 * wrote the SDK from, and `mode` is the mode of that run (see
 * `buildSdkOverlay`).
 */
export function manifestOverlay(
  baseline: ApiSurface,
  outputDir: string,
  emittedSpec: ApiSpec,
  lang: string,
  mode: SdkMode,
): OverlayLookup {
  return buildSdkOverlay(baseline, readManifestSync(outputDir), emittedSpec, getExtractor(lang).hints, mode);
}

/** The mode of the run that writes an SDK: the two settings that make a public-client SDK. */
export interface SdkMode {
  /** The run writes a public-client SDK (`--public-client`). */
  publicClient?: boolean;
  /** Config `publicClientOmitFields`. A run without `publicClient` does not read it. */
  publicClientOmitFields?: string[];
}

/**
 * The spec whose models the compat overlay of a run gives a name:
 * `emittedSpec` with the models and the enums that the run gives the
 * emitter, and no other. `emittedSpec` is the spec that the emitter gets
 * (`emittedSpecOf`).
 *
 * The overlay maps a model to a name of the existing SDK
 * (`OverlayLookup.modelNameByIR`), and an emitter writes the model below
 * that name. Thus the overlay must hold the models that the emitter writes.
 *
 * For a public-client run, the result is the spec of the compat scope
 * (`compatScopeSpec`): one function gives the two, so the scope and the
 * overlay hold one set of names. It holds each copy that the narrow step
 * made (`<Name>PublicClient`), a request body without the fields of
 * `publicClientOmitFields`, and no model that only a confidential operation
 * reaches. The full spec is wrong for a copy and for a narrowed body. It has
 * no copy, and it gives the SDK type of a narrowed body to the model as the
 * document writes it.
 *
 * Without `publicClient`, the result is `emittedSpec` itself, as before.
 */
export function overlaySpec(emittedSpec: ApiSpec, mode: SdkMode): ApiSpec {
  return compatScopeSpec(emittedSpec, mode);
}

/**
 * Build the compat overlay of a run, from the spec that the emitter gets.
 * `generate --api-surface`, the overlay of `verify` and the retry of
 * `verify` call this one function, so the three cannot read different
 * specs.
 *
 * For a public-client run, the overlay reads the surface, and it gives a
 * name to the models of `overlaySpec` only. Three rules keep a name of the
 * baseline with the model that it belongs to.
 *
 * Each model gets a name of its own (`distinctModelNames`). A copy and the
 * model that it copies have almost the same fields, and a baseline can hold
 * one type for the two: the surface of the full SDK holds `Grant` only.
 * Without the rule, the copy `GrantPublicClient` and the model `Grant` can
 * get the name `Grant`. An emitter then writes the two below one name, and
 * the request body of the public-client SDK gets the variants and the
 * fields that the narrow step removed. With the rule, `Grant` keeps its
 * name and the copy keeps `GrantPublicClient`.
 *
 * A model that the SDK does not hold gets no entry, and it keeps its
 * baseline type from the other models (`written`). The surface holds each
 * model of the document, and each of them takes part in the match, as it
 * does with the full spec. The surface of the full SDK holds a type for a
 * model of a confidential operation: `AdminUser`, or `AdminUserResponse`.
 * If only the models of the SDK took part, a model of the SDK with the same
 * fields took that type: `User` got the name `AdminUserResponse`. With the
 * rule, a model that the two specs hold unchanged has the entry that the
 * full spec gives it.
 *
 * A model that keeps a field of `publicClientOmitFields` does not get, by
 * its fields, a baseline type without that field (`omittedFields`). Such a
 * type is the type of a request body of the existing public-client SDK:
 * `CodeGrantOptions { client_id, code }`. `CodeGrant`, which a response
 * reads, keeps `client_secret` and is before its copy in the spec. Without
 * the rule it takes `CodeGrantOptions`, and the type of the existing SDK
 * gets `client_secret` back. With the rule, the copy takes it.
 *
 * Without `publicClient`, the call is the call of before: the overlay reads
 * `emittedSpec`, with no option.
 */
export function buildSdkOverlay(
  baseline: ApiSurface,
  manifest: ManifestEntry[] | undefined,
  emittedSpec: ApiSpec | undefined,
  hints: LanguageHints,
  mode: SdkMode,
): OverlayLookup {
  if (!mode.publicClient || !emittedSpec) return buildOverlayLookup(baseline, manifest, emittedSpec, hints);
  return buildOverlayLookup(baseline, manifest, emittedSpec, hints, {
    distinctModelNames: true,
    written: overlaySpec(emittedSpec, mode),
    omittedFields: mode.publicClientOmitFields ?? [],
  });
}

/**
 * The spec that the compat scope and the staleness check read for an SDK
 * that `generate` wrote from `emittedSpec`. The scope holds each model and
 * each enum of the spec that it reads, so this spec must hold the types of
 * the SDK and no other.
 *
 * For a public-client SDK, `emittedSpec` is the surface of
 * `toPublicClientSurface`. That surface leaves each model and each enum of
 * the document in place, and the engine gives the emitter only the ones
 * that a kept operation reaches. The result holds those types only: the
 * function that the engine prunes with gives them (`reachableSpecOf`).
 * Thus a model that only a confidential operation reaches is out of scope.
 * `verify` does not report it as removed, and it is not stale when the two
 * surfaces do not hold it. A model that the surface of `--old-spec` held
 * and the surface of `--spec` does not hold is stale.
 *
 * Without `publicClient`, the result is `emittedSpec` itself: each model
 * and each enum of the spec is in scope, as before.
 */
export function compatScopeSpec(emittedSpec: ApiSpec, mode: { publicClient?: boolean }): ApiSpec {
  return mode.publicClient ? reachableSpecOf(emittedSpec, { publicClient: true }) : emittedSpec;
}

/**
 * Extract the generated SDK in `outputDir` and diff it against `baseline`.
 *
 * With a `spec`, the baseline is scoped to the symbols the spec derives
 * (`specDerivedNames`, `specDerivedMethodPaths`, `filterSurface`), read as
 * `generate` writes them under the `resolution`'s `mountRules`,
 * `operationHints` and `operationNaming` — the settings `generate` resolved
 * the SDK's operations with. Under `mountRules: { Pets: 'Animals' }` the
 * `Animals` class is in scope with the methods its operations resolve to, so
 * a method the SDK lost from it is reported removed; read from the IR as
 * parsed, `Animals` was no name the spec derived and the loss passed. With
 * the `overlay` `generate --api-surface` writes with (see
 * {@link manifestOverlay}; the retry loop passes the one it patches), a
 * baseline method the overlay maps to one of the spec's operations stays in
 * scope under its own name, so an SDK that renamed `Animals.fetchAll` is
 * reported and the retry can restore it.
 *
 * Each model and each enum of `spec` is in scope. Thus `spec` must hold the
 * types of the SDK and no other. For a public-client SDK, give the spec
 * that `compatScopeSpec` makes from the surface.
 *
 * `policyOverrides` are the hints of the language policy that the run sets
 * (`compat.languagePolicy`, see `languagePolicyOf`). The policy of the check
 * is the built-in default of `lang` with the overrides merged over it. The
 * classifier and the two snapshots get that one policy (`withCompatPolicy`),
 * so an override to `false` applies as an override to `true` does. Without
 * an override, the check is the check of before.
 *
 * `failPolicy` says which changes fail the check (`applyCompatFailPolicy`):
 * the result is `passed` when no change is at the fail level without an
 * approval. Without `failPolicy`, each breaking change fails the check, as
 * before.
 *
 * `symbols` of the result counts the symbols of the compared baseline, and
 * how many of them the SDK preserves (`countPreservedSymbols`). With a
 * `spec`, `symbols.compared` is `scopedSymbolCount`.
 */
export async function runCompatCheck(
  baseline: ApiSurface,
  outputDir: string,
  lang: string,
  spec?: ApiSpec,
  policyOverrides?: Partial<CompatPolicyHints>,
  resolution?: OperationResolution,
  overlay?: Pick<OverlayLookup, 'methodByOperation'>,
  failPolicy: CompatFailPolicy = resolveCompatFailPolicy(),
): Promise<CompatCheckResult> {
  const extractor = getExtractor(lang);
  const candidate = await extractor.extract(outputDir);

  let scopedBaseline = baseline;
  let scopedToSpec = false;
  let scopedSymbolCount: number | undefined;
  if (spec) {
    const allowed = specDerivedNames(spec, extractor.hints, resolution);
    const fieldPaths = specDerivedFieldPaths(spec, extractor.hints);
    const methodPaths = specDerivedMethodPaths(spec, resolution, overlay);
    const enumVals = specDerivedEnumValues(spec);
    scopedBaseline = filterSurface(baseline, allowed, { fieldPaths, methodPaths, enumValues: enumVals });
    scopedToSpec = true;
    scopedSymbolCount = symbolCount(scopedBaseline);
  }

  const langId = lang as LanguageId;
  const policy = policyOverrides ? mergePolicy(getDefaultPolicy(langId), policyOverrides) : getDefaultPolicy(langId);
  // A snapshot holds the default policy of its language. With an override,
  // each snapshot gets the policy of the run. An empty override is no
  // override.
  const overridden = policyOverrides !== undefined && Object.keys(policyOverrides).length > 0;
  const snapshotOf = (surface: ApiSurface) =>
    overridden ? withCompatPolicy(apiSurfaceToSnapshot(surface), policy) : apiSurfaceToSnapshot(surface);

  const baseSnap = snapshotOf(scopedBaseline);
  const candSnap = snapshotOf(candidate);

  // The scoped baseline is what is compared. Which types the SDK's callers
  // build, and which fields it already has, is read from the whole of it: a
  // field the scope leaves out of the baseline (one the SDK spells otherwise
  // than the spec does) is not one the candidate added as required.
  const diff = diffSnapshots(
    baseSnap,
    candSnap,
    policy,
    scopedToSpec ? { unscopedBaseline: snapshotOf(baseline) } : undefined,
  );
  const verdict = applyCompatFailPolicy(diff.changes, failPolicy, lang);
  // The symbols of the compared baseline, and how many of them the SDK
  // preserves. The count reads the baseline that the diff reads.
  const symbols = countPreservedSymbols(scopedBaseline, { baseline: baseSnap, candidate: candSnap }, diff.changes);

  return { passed: verdict.failing.length === 0, ...verdict, diff, scopedToSpec, scopedSymbolCount, symbols };
}
