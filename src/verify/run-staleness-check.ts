import { getExtractor } from '../compat/extractor-registry.js';
import { detectStaleSymbols } from '../compat/staleness.js';
import type { ApiSpec } from '../ir/types.js';
import type { OperationResolution } from '../ir/operation-hints.js';
import type { ScopeOverlay } from '../compat/spec-filter.js';
import type { ApiSurface } from '../compat/types.js';
import type { StalenessCheckResult } from './types.js';

/**
 * Find the symbols of `baseline` the old spec derived and the new spec no
 * longer does (`detectStaleSymbols`), both read as `generate` writes them
 * under the `resolution`'s `mountRules`, `operationHints` and
 * `operationNaming`, so a remounted service and its methods are found stale
 * on the class `generate` wrote them to, and under the `overlay` `generate
 * --api-surface` wrote with (see `manifestOverlay`), so a baseline method the
 * manifest maps to a dropped operation is found stale under its own name.
 * The overlay also gives a model the name of its type in the existing SDK
 * (`modelNameByIR`), and a model counts below that name too. `overlay` is
 * the overlay of the new spec, and `oldOverlay` is the overlay of the old
 * spec (see `detectStaleSymbols`).
 *
 * Each model and each enum of a spec counts as derived from it. For a
 * public-client SDK, give the two specs that `compatScopeSpec` makes from
 * the two surfaces. A type is then stale when the SDK of the old surface
 * held it and the SDK of the new surface does not.
 */
export function runStalenessCheck(
  baseline: ApiSurface,
  oldSpec: ApiSpec,
  newSpec: ApiSpec,
  lang: string,
  resolution?: OperationResolution,
  overlay?: ScopeOverlay,
  oldOverlay?: ScopeOverlay,
): StalenessCheckResult {
  const extractor = getExtractor(lang);
  const violations = detectStaleSymbols(baseline, oldSpec, newSpec, extractor.hints, resolution, overlay, oldOverlay);
  return { violations };
}
