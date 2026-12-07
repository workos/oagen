import type { ApiSpec, Model, Enum, Service } from '../ir/types.js';
import type { ResolvedOperation } from '../ir/operation-hints.js';
import type { ApiSurface, OverlayLookup } from '../compat/types.js';

export interface GeneratedFile {
  path: string;
  content: string;
  skipIfExists?: boolean;
  headerPlacement?: 'prepend' | 'skip';
  /** When false, exclude this file from --target integration. Defaults to true. */
  integrateTarget?: boolean;
  /** When true, always overwrite existing file instead of merging. Defaults to false. */
  overwriteExisting?: boolean;
}

export interface EmitterContext {
  namespace: string;
  namespacePascal: string;
  /**
   * The spec of the run, with the models and the enums that the run writes,
   * and no other (`reachableSpecOf`). A run writes a type when an operation
   * or a webhook of the run reaches it, and a full run also writes each
   * discriminated model. Thus the spec of a public-client run holds no type
   * that only a confidential operation reaches. The spec of a full run does
   * not hold a component that has no reader and is not a discriminated
   * model. In a run with no `--services` selection, a name that an emitter
   * takes from `spec.models` or from `spec.enums` is thus the name of a type
   * that the run writes.
   *
   * The spec of `generateClient`, `generateTypeSignatures`, `generateTests`
   * and `buildOperationsMap` holds the same types.
   *
   * A `--services` run gets the spec of the run with no selection: each
   * service, and the types that such a run writes. The lists of
   * `generateModels` and `generateEnums` hold a part of those types then.
   */
  spec: ApiSpec;
  outputDir?: string;
  apiSurface?: ApiSurface;
  overlayLookup?: OverlayLookup;
  /** Resolved operations from the hint-aware resolver. Populated by buildEmitterContext(). */
  resolvedOperations?: ResolvedOperation[];
  /**
   * Model-placement pins from `OagenConfig.modelHints`. Emitters that call
   * `assignModelsToServices` should pass this through so hinted models land in
   * the configured service instead of the default first-reference winner.
   *
   * In a public-client run, a key can name a copy of the surface
   * (`<Name>PublicClient`, `<Name>PublicClientAllVariants`,
   * `<Name>PublicClientFor<A>And<B>`). `spec.models`
   * holds that copy, so the same call places it. A copy takes no hint from
   * the model that it copies.
   *
   * The hints are the hints of the config. A key can name a model that
   * `spec.models` does not hold, because the run does not write that model.
   * `assignModelsToServices` places a model of its list only, so such a key
   * places nothing.
   */
  modelHints?: Record<string, string>;
  /** Language-specific emitter options from config for the active emitter. */
  emitterOptions?: Record<string, unknown>;
  /**
   * Public-client generation signal (`--public-client`). The spec and the
   * resolved operations the emitter sees are already narrowed to the
   * public-client surface: each operation that has `x-public-client: true`
   * on it or on a variant of its union request body, with the request-body
   * fields a public client never sends removed (`toPublicClientSurface`).
   * Emitters need no gating of their own; the flag lets one adjust what it
   * says about credentials in that surface, such as a test that asserts an
   * API key.
   */
  publicClient?: boolean;
  /** The integration target directory, as `--target` gives it (when --target is used). */
  targetDir?: string;
  /**
   * Scoped-generation signal: the set of POST-MOUNT service names a `--services`
   * run selected. When present and non-empty, emitters must emit ONLY these
   * services' per-service resource/test files, while still emitting models,
   * enums, the root client, and all aggregate/barrel files for the surface the
   * engine hands them (so shared files stay byte-identical and a brand-new
   * selected service is wired into the client automatically). Absent/empty ⇒
   * full generation.
   *
   * NOTE: the engine narrows the spec it passes to the aggregate generators to
   * `selected ∪ already-on-disk` services (see `presentServiceKeys`), so the
   * "full spec" an emitter sees in a scoped run excludes services the spec just
   * added that this SDK has never generated — they would otherwise be wired into
   * barrels/the client with no implementation behind them (orphaned imports).
   */
  scopedServices?: Set<string>;
  /**
   * Canonical (casing/separator-insensitive) keys of services the prior manifest
   * recorded as already generated on disk. Populated only in a scoped run, from
   * the output/target `.oagen-manifest.json` operations map. The engine uses it
   * to keep an already-present service in the aggregate surface (byte-identical
   * regen) while dropping a spec-only, never-generated, out-of-scope service.
   */
  presentServiceKeys?: Set<string>;
  /**
   * Scoped-generation model/enum allow-lists: names of models/enums reachable
   * from the selected services. When `scopedServices` is active,
   * emitters must write a per-model/per-enum FILE only when its name is in these
   * sets — but must still include EVERY model/enum (the full set passed to
   * generateModels/generateEnums) in barrels/indexes, so on-disk files for
   * out-of-scope models (left untouched) stay importable. Absent ⇒ write all.
   */
  scopedModelNames?: Set<string>;
  scopedEnumNames?: Set<string>;
  /**
   * Paths (relative to the output/target dir) that the previous run wrote,
   * loaded from that directory's `.oagen-manifest.json`. Emitters can use this
   * to distinguish "file exists because oagen wrote it last time" from "file
   * exists because a human wrote it" — the former is safe to overwrite, the
   * latter should be merged.
   */
  priorTargetManifestPaths?: Set<string>;
}

export interface FormatCommand {
  /** The executable to run (e.g., "npx", "gofmt", "bundle"). */
  cmd: string;
  /** Arguments before the file list (e.g., ["prettier", "--write"]). */
  args: string[];
  /** Max files per invocation (to avoid OS arg-length limits). Defaults to 100. */
  batchSize?: number;
}

/** Maps "METHOD /path" to SDK method info. Values may be arrays for polymorphic operations. */
export type OperationsMapEntry = { sdkMethod: string; service: string };
export type OperationsMap = Record<string, OperationsMapEntry | OperationsMapEntry[]>;

export interface Emitter {
  language: string;

  generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[];

  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[];

  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[];

  generateClient(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[];

  generateErrors(ctx: EmitterContext): GeneratedFile[];

  generateTypeSignatures?(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[];

  generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[];

  /** Optional: build operation-to-SDK-method mapping, stored in .oagen-manifest.json */
  buildOperationsMap?(spec: ApiSpec, ctx: EmitterContext): OperationsMap;

  fileHeader(): string;

  /**
   * Optional: return a format command to run on generated files after target
   * integration.  The emitter can inspect the target directory to detect the
   * project's formatter (e.g., prettier config, .editorconfig, Gemfile).
   * Return null to skip formatting.
   */
  formatCommand?(targetDir: string): FormatCommand | null;
}
