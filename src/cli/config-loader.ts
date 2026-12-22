import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Emitter } from '../engine/types.js';
import type { OperationHint, OperationNaming } from '../ir/operation-hints.js';
import type { DeepPartial, SdkBehavior } from '../ir/sdk-behavior.js';
import type { Extractor } from '../compat/types.js';
import type { CompatConfig } from '../compat/config.js';
import type { DiffApproval } from '../differ/types.js';
import type { WireApprovalRule } from '../differ/wire-approvals.js';
import type { OpenApiDocument } from '../parser/parse.js';
import { ConfigLoadError } from '../errors.js';
import type { SchemaNameTransform } from '../parser/schemas.js';

export interface OagenConfig {
  emitters?: Emitter[];
  extractors?: Extractor[];
  /** Compatibility verification policy. See docs/core/compatibility-policy.md. */
  compat?: CompatConfig;
  /** Independent approval lists for the two modes of `oagen diff`. */
  diff?: {
    /** HTTP changes identified by operation, kind and JSON Pointer. */
    allow?: WireApprovalRule[];
    /** Changes to SDK symbols and their breaking parts, read only with `--sdk`. */
    sdkAllow?: DiffApproval[];
  };
  /** Path to the emitter project (where skills scaffold new emitters, tests, smoke runners). */
  emitterProject?: string;
  /** Map from language key to custom smoke runner script path. */
  smokeRunners?: Record<string, string>;
  /**
   * Custom transform for operation IDs. When provided, replaces the default
   * camelCase pass-through. Receives each operationId once, as the spec
   * spells it with its trailing `[N]` overload markers stripped; return the
   * desired operation name (no additional conversion is applied). A result
   * with no ASCII letter or digit once such markers are stripped (`''`,
   * `' '`, `'-'`, `'[1]'`), or that is not a string, names nothing: the
   * operation is read as one without an operationId — path-named, its models
   * named from its path — after one warning (#570). An operationId that
   * itself names nothing is never passed.
   */
  operationIdTransform?: (id: string) => string;
  /**
   * Custom transform for schema (model/enum) names. Applied after the built-in
   * cleanSchemaName normalization. Receives the cleaned PascalCase name and,
   * for component schemas, the original name exactly as spelled in the
   * document (`originalName`); return the desired name. Returning
   * `originalName` opts that schema out of normalization (e.g. keeps
   * `HTTPConfig` instead of `HttpConfig`); only do so when it is a valid
   * identifier, since keys like `user-profile` are otherwise fixed by
   * cleanSchemaName. `originalName` is undefined for
   * any name oagen synthesises (inline enums, request-body variant models,
   * title-derived names). Collisions are detected automatically -- if a
   * transform would produce a duplicate name, the cleaned name is kept.
   */
  schemaNameTransform?: SchemaNameTransform;
  /** Base URL for documentation links. When set, relative paths in descriptions
   *  (e.g. `/reference/users/user`) are expanded to full URLs. */
  docUrl?: string;
  /**
   * Pre-IR overlay applied to the bundled OpenAPI document before any IR
   * extraction. Use this when the upstream spec can't be changed but a quirk
   * in it would otherwise emit a breaking SDK change — e.g. rewriting a
   * path's response `$ref` back to its prior schema, merging the new fields
   * onto the prior schema, and dropping the fork schema.
   *
   * The function may mutate the document in place and return it, or return a
   * new object. Runs once, after `$ref` bundling and before schema/operation
   * extraction. See `docs/advanced/transform-spec.md` for examples.
   */
  transformSpec?: (spec: OpenApiDocument) => OpenApiDocument;
  /**
   * Per-operation overrides keyed by "METHOD /path" (e.g. "POST /auth/token").
   * Used by the operation resolver to override derived method names, mount
   * targets, and to split union-body operations into typed wrappers. A hint's
   * `pagination` entry is applied by the parser instead, where it overrides
   * the operation's `x-pagination` extension and name-based detection.
   */
  operationHints?: Record<string, OperationHint>;
  /**
   * Service-level mount rules: maps an IR service name to a target
   * service/namespace (PascalCase). Keys may be exact names or trailing-`*`
   * prefix patterns (e.g. `UserManagement*`); an exact key beats any wildcard,
   * and among wildcards the longest prefix wins. All operations in the source
   * service are mounted on the target. Per-operation mountOn in operationHints
   * takes priority.
   *
   * A key that matches no service has no effect. For the name of a service,
   * see `modelHints`.
   */
  mountRules?: Record<string, string>;
  /**
   * Where the operation resolver takes an unhinted method name from. `path`
   * (the default) derives it from the HTTP method and path; `operationId`
   * uses the operation's own name when the document declares an
   * `operationId` (`Operation.name`, so `operationIdTransform` applies) and
   * the path only for an operation without one. That name is snake_cased
   * word by word: a lower-case letter before a capital, a digit or a run of
   * capitals before a capitalized word, and any character that is not a
   * letter or digit mark a boundary, so `getSSOAuthorizationUrl` becomes
   * `get_sso_authorization_url`, `createM2MApp` `create_m2m_app` and an id a
   * transform keeps as written, `pets:adopt`, `pets_adopt`. A `name` in
   * `operationHints` overrides either. Switching an existing SDK renames
   * every method whose operationId and path disagree, so run `oagen resolve`
   * and diff before flipping it.
   */
  operationNaming?: OperationNaming;
  /**
   * Pin specific models to a specific IR service for placement, overriding the
   * default "first service to reference the model wins" assignment.
   *
   * Maps IR model name → IR service name (both PascalCase). Useful when a model
   * is shared across services and the natural ordering would place it in a
   * service that's wrong for the public API.
   *
   * Both names must exist in the parsed spec; unknown names throw at generation
   * time so typos fail loud. Note that keys are post-cleanSchemaName /
   * post-schemaNameTransform model names (e.g. `User`, not `UserlandUser`).
   *
   * The parser names a service from the first tag of its operations or from
   * their path. One tag can give more than one service: the parser splits a
   * tag by the first path segment of its operations. `oagen resolve` prints
   * the service of each operation. See "Service & Operation" in
   * `docs/architecture/ir-types.md`.
   *
   * With `--public-client`, a key can also name a copy that the run makes:
   * `<Name>PublicClient`, `<Name>PublicClientAllVariants` or
   * `<Name>PublicClientFor<A>And<B>`. The hint places
   * the copy. A copy with no hint of its own is placed by the default
   * assignment: it does not take the hint of the model that it copies.
   * Without `--public-client`, such a key is valid too, and it places no
   * model. Thus one config serves the two runs. See
   * `docs/advanced/public-client.md`.
   */
  modelHints?: Record<string, string>;
  /**
   * Domain-facing field-name overrides, keyed by IR model name then wire field
   * name: `{ Connection: { connection_type: 'type' } }`. Sets `Field.domainName`
   * so every emitter can expose the field under a friendlier domain name while
   * keeping the wire key unchanged.
   *
   * `generate` and the retry of `verify` stop on a key that names no IR model,
   * and on a field name that its model does not have. With `--public-client`,
   * a key can also name a copy that the run makes (`<Name>PublicClient`,
   * `<Name>PublicClientAllVariants`, `<Name>PublicClientFor<A>And<B>`), and
   * the copy gets domain names of its own. A copy with no key of its own has the names of the model that it
   * copies. Without `--public-client`, the key of a copy is valid too, and
   * it gives no name. See "The check of `fieldHints`" in `docs/cli.md`.
   */
  fieldHints?: Record<string, Record<string, string>>;
  /**
   * Fold inline error bodies onto shared, shape-named models (`ErrorBody`,
   * `ErrorBodyWithCode`). On by default; `false` keeps `<Op>Error<code>` per
   * operation and status code. See `ParseOptions.collapseErrorBodies`.
   */
  collapseErrorBodies?: boolean;
  /**
   * Overrides of the runtime policy of the SDK (`SdkBehavior`): retry, errors,
   * telemetry, pagination, idempotency, logging, User-Agent, request guards
   * and timeout. Each command that parses a spec gives the key to the parser.
   * The parser merges it over `defaultSdkBehavior()` and sets `ApiSpec.sdk`,
   * which an emitter reads as `ctx.spec.sdk`. An object merges key by key. An
   * array, a string, a number or a boolean replaces the default:
   * `{ retry: { retryableStatusCodes: [429] } }` keeps the other keys of
   * `retry` and has one status code.
   *
   * An override that is not valid stops the command with a `ConfigError`
   * that names the key: a key that no policy has (`retry: { maxRetry: 5 }`),
   * or a value that does not have the type of the key (`timeout: 30`). See
   * `ParseOptions.sdkBehavior`.
   */
  sdkBehavior?: DeepPartial<SdkBehavior>;
  /**
   * Language-specific emitter options. The CLI passes only the active
   * language's option bag to that emitter.
   */
  emitterOptions?: Record<string, Record<string, unknown>>;
  /**
   * Wire names of the request-body fields that a public client must never
   * send: `['client_secret']` for an OAuth-style API. `generate`, `resolve`
   * and `verify` read the key with `--public-client`. They remove
   * the fields from the request bodies of the kept operations, and from the
   * `defaults`, `inferFromClient`, `exposedParams` and `optionalParams` of
   * the hints. They also remove each query, header and cookie parameter of
   * such a name from the kept operations. A path parameter stays. Thus the
   * public surface has no method that reads a secret from the client or
   * sends one in a body, in the query, in a header or in a cookie. `verify`
   * reads that surface for its checks, and
   * its retry gives the key to `generate`. Without `--public-client`, the
   * three commands read the key only to find the copies that a hint can
   * name (`publicClientSpecOf`). See
   * `PublicClientOptions.omitFields` and `docs/advanced/public-client.md`.
   */
  publicClientOmitFields?: string[];
}

const CONFIG_NAMES = ['oagen.config.ts', 'oagen.config.js', 'oagen.config.mjs'];

/**
 * Load an oagen config file.
 *
 * @param configPath - Explicit path to a config file. When provided, only that
 *   file is attempted (no fallback search).
 * @param cwd - Directory to search when `configPath` is omitted. Defaults to
 *   `process.cwd()`. The loader tries each name in `CONFIG_NAMES` in order.
 */
export async function loadConfig(configPath?: string, cwd: string = process.cwd()): Promise<OagenConfig | null> {
  if (configPath) {
    const resolved = path.resolve(cwd, configPath);
    if (!existsSync(resolved)) {
      throw new ConfigLoadError(`Config file not found: ${resolved}`, 'Check that the path passed to --config exists.');
    }
    try {
      const mod = await import(pathToFileURL(resolved).href);
      return (mod.default ?? mod) as OagenConfig;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ConfigLoadError(
        `Failed to load ${resolved}: ${message}`,
        resolved.endsWith('.ts')
          ? 'TypeScript config files require tsx or ts-node. Use .mjs instead, or run via `npx tsx`.'
          : 'Check that the config file is valid ESM.',
      );
    }
  }

  for (const name of CONFIG_NAMES) {
    const resolved = path.resolve(cwd, name);
    if (!existsSync(resolved)) continue;
    try {
      const mod = await import(pathToFileURL(resolved).href);
      const config = (mod.default ?? mod) as OagenConfig;
      return config;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ConfigLoadError(
        `Failed to load ${name}: ${message}`,
        name.endsWith('.ts')
          ? 'TypeScript config files require tsx or ts-node. Use .mjs instead, or run via `npx tsx`.'
          : 'Check that the config file is valid ESM.',
      );
    }
  }
  return null;
}
