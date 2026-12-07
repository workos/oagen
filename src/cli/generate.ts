import { parseSpec, type OpenApiDocument, type ParseOptions } from '../parser/parse.js';
import { generate } from '../engine/orchestrator.js';
import { emittedSpecOf } from '../engine/prepare-generation.js';
import { getEmitter } from '../engine/registry.js';
import { loadOverlayContext } from './overlay-loader.js';
import { expandDocUrls } from '../utils/expand-doc-urls.js';
import type { OperationHint, OperationNaming } from '../ir/operation-hints.js';
import type { FieldHintTargets } from '../ir/field-hints.js';
import type { SchemaNameTransform } from '../parser/schemas.js';

export async function generateCommand(opts: {
  spec: string;
  lang: string;
  output: string;
  target?: string;
  namespace?: string;
  dryRun?: boolean;
  apiSurface?: string;
  compatCheck?: boolean;
  /** From `--no-prune`. When false, manifest-driven stale-file pruning is skipped. */
  prune?: boolean;
  /**
   * Post-mount service names to generate (from `--services`, a CSV string, or an
   * array via config). When set, only these services + their mount-siblings +
   * reachable shared models are emitted; the rest of the SDK tree is left intact.
   */
  services?: string | string[];
  /** From `--public-client`: generate the public-client surface only. */
  publicClient?: boolean;
  /** Config `publicClientOmitFields`: request fields a public client never sends. */
  publicClientOmitFields?: string[];
  operationIdTransform?: (id: string) => string;
  schemaNameTransform?: SchemaNameTransform;
  transformSpec?: (spec: OpenApiDocument) => OpenApiDocument;
  docUrl?: string;
  operationHints?: Record<string, OperationHint>;
  mountRules?: Record<string, string>;
  operationNaming?: OperationNaming;
  modelHints?: Record<string, string>;
  fieldHints?: Record<string, Record<string, string>>;
  collapseErrorBodies?: boolean;
  sdkBehavior?: ParseOptions['sdkBehavior'];
  emitterOptions?: Record<string, unknown>;
}): Promise<void> {
  // The models that the parser read `fieldHints` for. `generate` checks the
  // entries with this record (`validateFieldHints`).
  let fieldHintTargets: FieldHintTargets | undefined;
  let ir = await parseSpec(opts.spec, {
    operationIdTransform: opts.operationIdTransform,
    schemaNameTransform: opts.schemaNameTransform,
    transformSpec: opts.transformSpec,
    fieldHints: opts.fieldHints,
    onFieldHintTargets: (targets) => {
      fieldHintTargets = targets;
    },
    operationHints: opts.operationHints,
    collapseErrorBodies: opts.collapseErrorBodies,
    sdkBehavior: opts.sdkBehavior,
  });
  if (opts.docUrl) {
    ir = expandDocUrls(ir, opts.docUrl);
  }
  const emitter = getEmitter(opts.lang);
  const namespace = opts.namespace ?? ir.name;

  // Normalize the scoped-service selection. Accept a CSV string (CLI) or an
  // array (config); trim and drop empties so a blank `--services` is treated as
  // a full generation rather than "match nothing".
  const rawServices = Array.isArray(opts.services) ? opts.services : opts.services?.split(',');
  const services = rawServices?.map((s) => s.trim()).filter(Boolean);

  // Build overlay from API surface if provided and not disabled. The overlay
  // maps the models that the emitter writes, so it reads the spec that the
  // emitter gets: under `--public-client`, the surface that `generate`
  // narrows `ir` to. `verify --public-client` builds its overlays from the
  // same spec with the same function (`buildSdkOverlay`). Thus the SDK that
  // its retry writes is the SDK that this command writes.
  const mode = { publicClient: opts.publicClient === true, publicClientOmitFields: opts.publicClientOmitFields };
  let apiSurface;
  let overlayLookup;
  if (opts.apiSurface && opts.compatCheck !== false) {
    const ctx = loadOverlayContext({
      apiSurfacePath: opts.apiSurface,
      outputDir: opts.output,
      lang: opts.lang,
      spec: () => emittedSpecOf(ir, { operationHints: opts.operationHints, fieldHints: opts.fieldHints, ...mode }).spec,
      // `ir` tells which models a full run writes: see `buildSdkOverlay`.
      mode: { ...mode, fullSpec: ir },
    });
    apiSurface = ctx.apiSurface;
    overlayLookup = ctx.overlayLookup;
  }

  const files = await generate(ir, emitter, {
    namespace,
    dryRun: opts.dryRun,
    outputDir: opts.output,
    target: opts.target,
    apiSurface,
    overlayLookup,
    operationHints: opts.operationHints,
    mountRules: opts.mountRules,
    operationNaming: opts.operationNaming,
    modelHints: opts.modelHints,
    fieldHints: opts.fieldHints,
    fieldHintTargets,
    emitterOptions: opts.emitterOptions,
    noPrune: opts.prune === false,
    services: services && services.length > 0 ? services : undefined,
    ...mode,
  });

  if (opts.dryRun) {
    for (const f of files) {
      console.log(f.path);
    }
  } else {
    console.log(`Generated ${files.length} files in ${opts.output}`);
    if (opts.target) {
      console.log(`Integrated into ${opts.target}`);
    }
  }
}
