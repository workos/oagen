import { readFileSync } from 'node:fs';
import { ConfigError } from '../errors.js';
import { buildSdkOverlay, type SdkMode } from '../verify/run-compat-check.js';
import type { ApiSurface, LanguageHints, OverlayLookup } from '../compat/types.js';
import type { ApiSpec } from '../ir/types.js';
import { nodeHints } from '../compat/language-hints.js';
import { getExtractor } from '../compat/extractor-registry.js';
import { readManifestSync } from '../engine/manifest-reader.js';

export interface OverlayContext {
  apiSurface: ApiSurface;
  overlayLookup: OverlayLookup;
}

/**
 * Load an API surface from disk, discover/load the manifest, resolve
 * language hints, and build the overlay lookup. Shared by diff and generate.
 *
 * `spec` is the spec that the emitter gets, and `mode` is the mode of the
 * run: `buildSdkOverlay` reads the two, as the overlays of `verify` do.
 * `spec` can be a function. It then runs after the read of the API surface
 * file, so an error of that file comes before an error of the public-client
 * narrow step, as before.
 */
export function loadOverlayContext(opts: {
  apiSurfacePath: string;
  outputDir: string;
  lang: string;
  spec?: ApiSpec | (() => ApiSpec);
  mode?: SdkMode;
}): OverlayContext {
  let raw: string;
  try {
    raw = readFileSync(opts.apiSurfacePath, 'utf-8');
  } catch {
    throw new ConfigError(
      `API surface file not found: ${opts.apiSurfacePath}. Run \`oagen extract\` first.`,
      `Generate the API surface file by running \`oagen extract --lang ${opts.lang} --sdk-path <path-to-sdk>\` before running this command.`,
    );
  }
  let apiSurface: ApiSurface;
  try {
    apiSurface = JSON.parse(raw) as ApiSurface;
  } catch (err) {
    throw new ConfigError(
      `Failed to parse API surface JSON: ${err instanceof Error ? err.message : String(err)}`,
      `Ensure "${opts.apiSurfacePath}" contains valid JSON. Re-run \`oagen extract\` to regenerate it.`,
    );
  }

  // Load operations from .oagen-manifest.json in output directory
  const manifest = readManifestSync(opts.outputDir);

  let hints: LanguageHints = nodeHints;
  try {
    hints = getExtractor(opts.lang).hints;
  } catch {
    // no extractor registered — use nodeHints fallback
  }

  const emittedSpec = typeof opts.spec === 'function' ? opts.spec() : opts.spec;
  const overlayLookup = buildSdkOverlay(apiSurface, manifest, emittedSpec, hints, opts.mode ?? {});
  return { apiSurface, overlayLookup };
}
