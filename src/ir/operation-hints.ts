import type {
  ApiSpec,
  Model,
  Service,
  Operation,
  HttpMethod,
  PaginationEndOfIteration,
  PaginationStrategy,
} from './types.js';
import { isPublicClient, markedVariantNamesOf, splitTargetNamesOf, wholeModelBodiesOf } from './public-client.js';
import { matchSplitTarget } from './split-target.js';

/** Minimal snake_case converter for path segments (avoids cross-layer import). */
function toSnake(s: string): string {
  return s
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/[-\s.]+/g, '_')
    .toLowerCase();
}

/**
 * snake_case for a method name read from an `operationId` (`Operation.name`,
 * as the parser spelled it). The parser's camelCase keeps an acronym in
 * capitals (`getSSOAuthorizationUrl`, `createM2MApp`, `createJWTToken`), and
 * an `operationIdTransform` can hand the id back as written (`list-pets`,
 * `create_m2m_app`, `pets:adopt`), so a boundary is read wherever such a
 * name writes one, not only at the lower-to-upper step that is all `toSnake`
 * looks for in a path segment:
 *
 * - a lower-case letter before a capital (`createPet` → `create_pet`);
 * - a run of capitals before a capitalized word (`SSOAuthorization` →
 *   `sso_authorization`, `JWTToken` → `jwt_token`, `M2MApp` → `m2m_app`);
 * - a digit before a capitalized word (`V2Users` → `v2_users`); a digit
 *   otherwise stays in the word it was written in (`m2m`, `v2`, `oauth2`);
 * - any character that is not a letter or digit — `-`, `:`, `.`, `/`, a
 *   space, a bracket — is a separator, and a run of them is one.
 *
 * `OAuth`, which the parser's camelCase spells so and the acronym rule would
 * read as `o_auth`, is put back together (`getOAuth2Token` → `get_oauth2_token`).
 */
export function snakeCaseOperationName(name: string): string {
  const words = name
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/([0-9])([A-Z][a-z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split('_')
    .filter((word) => word.length > 0);
  const joined: string[] = [];
  for (const word of words) {
    if (joined[joined.length - 1] === 'o' && /^auth\d*$/.test(word)) {
      joined[joined.length - 1] = `o${word}`;
    } else {
      joined.push(word);
    }
  }
  return joined.join('_');
}

/** One segment of a path template as readPath reads it. */
export interface PathSegment {
  /** A `{param}`, a literal, or the verb of a custom method. */
  text: string;
  /** `true` for a verb written after a colon: `adopt` in `/pets/{petId}:adopt`. */
  customMethod: boolean;
}

/**
 * The segments of a path template, with a custom method split off the
 * segment it is written on. An API in the Google AIP-136 style appends an
 * action to a resource or collection after a colon, so `/pets/{petId}:adopt`
 * and `/pets:batchGet` each end in one URL segment that names both a thing
 * and a verb. Every name read from a path goes through this function (or
 * pathSegments, its text alone) and sees such a segment as the two it stands
 * for — `{petId}` then `adopt`, `pets` then `batchGet` — so a custom method
 * is named like the same action written with a slash (`/pets/{petId}/adopt`,
 * `/pets/batchGet`), and the verb never lands inside a parameter word. The
 * verb is marked `customMethod` for the two readings that treat it apart
 * from a slash-written literal: it never names a service, and it counts
 * against a path's plainness when inline model names collide (see the
 * parser's serviceSegmentIndex and pathDeviation). A colon inside a
 * parameter's braces, wherever they sit in the segment, is part of its name
 * and does not split it: `file-{file_path:path}` is one segment. AIP-136
 * appends a single verb, so a custom method starts only at a segment's one
 * colon outside braces: a segment with several, such as the literal
 * `urn:pet:1`, is kept whole, and is a literal even when a parameter opens
 * it (see isParameterSegment).
 * Empty segments — a leading, trailing or doubled slash, or an empty side of
 * a colon — are dropped. The operation's `path` itself is never rewritten: it
 * is the URL the SDK requests.
 */
export function readPath(path: string): PathSegment[] {
  const segments: PathSegment[] = [];
  for (const segment of path.split('/')) {
    const outside = blankBracedColons(segment);
    const colon = outside.indexOf(':');
    const single = colon !== -1 && colon === outside.lastIndexOf(':');
    const parts = single ? [segment.slice(0, colon), segment.slice(colon + 1)] : [segment];
    parts.forEach((part, i) => {
      if (part) segments.push({ text: part, customMethod: i > 0 });
    });
  }
  return segments;
}

/** The text of each segment readPath reads: `/pets/{petId}:adopt` → `pets`, `{petId}`, `adopt`. */
export function pathSegments(path: string): string[] {
  return readPath(path).map((segment) => segment.text);
}

/**
 * Whether a segment readPath reads is a path parameter: it starts with a
 * parameter's braces (`{petId}`, `{pet:id}`, `{tag}.json`) and has no colon
 * outside braces. A segment readPath keeps whole for its several colons is
 * one literal even when a parameter opens it, as `urn:pet:1` is, so the
 * parser reads `{petId}:adopt:now` as a literal and its words reach the
 * names read from it, instead of a parameter whose tail drops out.
 */
export function isParameterSegment(segment: string): boolean {
  return segment.startsWith('{') && !blankBracedColons(segment).includes(':');
}

/** A segment with the colons inside its braces blanked out, every index kept in place. */
function blankBracedColons(segment: string): string {
  return segment.replace(/\{[^}]*\}/g, (param) => param.replaceAll(':', ' '));
}

// ---------------------------------------------------------------------------
// Hint types — consumer-provided overrides for operation resolution
// ---------------------------------------------------------------------------

/** Per-operation override keyed by "METHOD /path" (e.g. "POST /auth/token"). */
export interface OperationHint {
  /** Override the algorithm-derived method name. */
  name?: string;
  /** Remount this operation to a different service/namespace (PascalCase). */
  mountOn?: string;
  /** Split a union-body operation into N typed wrapper methods. */
  split?: SplitHint[];
  /** Inject constant body defaults (e.g. { grant_type: 'password' }). */
  defaults?: Record<string, string | number | boolean>;
  /** Fields the SDK reads from client config at runtime (e.g. ['client_id']). */
  inferFromClient?: string[];
  /**
   * Marks this operation as a URL builder rather than a real HTTP call. Emitters
   * should generate a method that returns the constructed URL (typically as a
   * string) without performing any I/O. Used for OAuth-style redirect endpoints
   * such as /auth/authorize and /accounts/sessions/logout.
   */
  urlBuilder?: boolean;
  /**
   * Explicit pagination for this operation, applied by the parser (through
   * `ParseOptions.operationHints`) rather than by `resolveOperations`. Same
   * shape as the spec's `x-pagination` Operation Object extension; a field set
   * here wins over the extension, which wins over name-based detection.
   */
  pagination?: PaginationHint;
}

/**
 * Explicit pagination for one operation — the object a spec can carry as
 * `x-pagination` on an Operation Object and that `OperationHint.pagination`
 * accepts from config. Every field is optional and layers over the
 * lower-precedence sources (config hint > `x-pagination` > detection), so
 * `{ strategy: 'page' }` alone keeps the detected `param` and `limitParam`.
 *
 * `strategy: 'none'` turns pagination off for the operation; a list envelope
 * is then kept as a plain response model rather than unwrapped. Any other
 * strategy needs a `param`, from some source, that names one of the
 * operation's query parameters. An override that fails validation — unknown
 * strategy, missing or undeclared parameter, one parameter as both `param`
 * and `limitParam`, a `pageStart` under a strategy other than `page`, a
 * `dataPath` that does not reach an array, an `endOfIteration` whose path
 * does not resolve in the primary response to a field of its kind's type,
 * malformed field — is reported with an `[oagen] Warning:` and ignored,
 * leaving the detected metadata as is.
 */
export interface PaginationHint {
  strategy?: PaginationStrategy | 'none';
  /** Query parameter that selects the page (cursor, offset, or page number). */
  param?: string;
  /** Query parameter that sets the page size; not the one `param` names. */
  limitParam?: string;
  /**
   * First page number the API expects (`page` strategy only; set under
   * another strategy, it makes the override unusable). Defaults to the page
   * parameter's integer `default`, else its `minimum`, else 1.
   */
  pageStart?: number;
  /**
   * Dotted path to the data array inside the response. Resolved against the
   * response, so the array's element type — not the wrapper — becomes
   * `itemType`.
   */
  dataPath?: string;
  /**
   * Response field that ends the iteration. Its `path` must resolve in the
   * primary response to a field whose type fits its `kind` — a boolean for
   * `hasMore`, an integer or number for `totalPages` and `totalCount` — or
   * the override is unusable.
   */
  endOfIteration?: PaginationEndOfIteration;
}

export interface SplitHint {
  /** Wrapper method name (snake_case). */
  name: string;
  /**
   * The discriminated union variant model name (e.g. 'PasswordSessionAuthenticateRequest').
   * It must name a variant of the request body of the operation, or the run
   * stops. See {@link validateSplitTargets}.
   */
  targetVariant: string;
  /** Constant body fields injected by the wrapper. */
  defaults?: Record<string, string | number | boolean>;
  /** Fields the SDK reads from client config at runtime. */
  inferFromClient?: string[];
  /** Only these body fields are exposed as method params. If omitted, all non-default/non-inferred fields are exposed. */
  exposedParams?: string[];
  /**
   * Subset of exposedParams that should be emitted as optional even when the
   * variant model would otherwise mark them required (or when the variant has
   * no addressable model, as happens for inline oneOf branches).
   */
  optionalParams?: string[];
}

// ---------------------------------------------------------------------------
// Resolved output — consumed by emitters
// ---------------------------------------------------------------------------

export interface ResolvedOperation {
  /** The original IR operation (preserves description, params, types, etc.). */
  operation: Operation;
  /** The original IR service that owns this operation. */
  service: Service;
  /** Resolved snake_case method name (emitters convert to their convention). */
  methodName: string;
  /** Resolved target service/namespace (PascalCase). */
  mountOn: string;
  /** For split operations: one wrapper per union variant. */
  wrappers?: ResolvedWrapper[];
  /** Constant defaults injected into query/body at runtime (from operation-level hint). */
  defaults: Record<string, string | number | boolean>;
  /** Fields the SDK reads from client config at runtime (from operation-level hint). */
  inferFromClient: string[];
  /** Marks this operation as a URL builder; emitters should not generate an HTTP call. */
  urlBuilder: boolean;
}

export interface ResolvedWrapper {
  /** Wrapper method name (snake_case). */
  name: string;
  /** The discriminated union variant model name. */
  targetVariant: string;
  /** Constant body defaults injected by the wrapper. */
  defaults: Record<string, string | number | boolean>;
  /** Fields read from client config at runtime. */
  inferFromClient: string[];
  /** Body fields exposed as method params. */
  exposedParams: string[];
  /** Optional body fields (not required in the variant). */
  optionalParams: string[];
  /** Response model name (if any). */
  responseModelName: string | null;
}

// ---------------------------------------------------------------------------
// Algorithm
// ---------------------------------------------------------------------------

/**
 * Action verbs recognised at the terminal path segment.
 * When a path ends with one of these, we use it as the verb instead of
 * deriving a CRUD verb from the HTTP method.
 */
const ACTION_VERBS = new Set([
  'accept',
  'activate',
  'authorize',
  'challenge',
  'check',
  'complete',
  'confirm',
  'deactivate',
  'disable',
  'enable',
  'enroll',
  'generate',
  'reactivate',
  'resend',
  'revoke',
  'send',
  'verify',
]);

/** Map HTTP method → default CRUD verb. */
const CRUD_VERB: Record<HttpMethod, string> = {
  get: 'list',
  post: 'create',
  put: 'update',
  patch: 'update',
  delete: 'delete',
  head: 'get',
  options: 'list',
  trace: 'list',
};

/**
 * Naive singularization: strips trailing "s" with common-sense exceptions.
 * Good enough for API resource nouns; not a general-purpose English stemmer.
 */
function singularize(word: string): string {
  if (word.length <= 2) return word;
  if (word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (
    word.endsWith('ses') ||
    word.endsWith('zes') ||
    word.endsWith('xes') ||
    word.endsWith('ches') ||
    word.endsWith('shes')
  ) {
    return word.slice(0, -2);
  }
  if (word.endsWith('ss') || word.endsWith('us') || word.endsWith('is')) return word;
  if (word.endsWith('s')) return word.slice(0, -1);
  return word;
}

/**
 * Derive a snake_case method name from an operation's HTTP method and path.
 *
 * Rules:
 * 1. Strip path-param segments (`{id}`, `{slug}`, etc.); a custom method
 *    written after a colon (`{id}:verify`, `factors:enroll`) is read as its
 *    segment followed by the verb (see pathSegments), so it is named like
 *    `{id}/verify` and `factors/enroll`, and a segment kept whole for its
 *    several colons is a literal (see isParameterSegment), even one braces
 *    open and close (`{id}:a:b{ext}`)
 * 2. If the terminal segment is an action verb, use it as the verb
 * 3. Otherwise, use the CRUD verb for the HTTP method
 * 4. For GET on a collection (no trailing {id}), use "list"; with {id}, use "get"
 * 5. For POST on a resource path, if only one path param, use "create" singular
 * 6. Singularize the resource noun for single-resource operations
 */
export function deriveMethodName(op: Operation, _service: Service): string {
  const segments = pathSegments(op.path);

  // Separate static segments from param segments
  const staticSegments: string[] = [];
  let trailingParam = false;
  for (const seg of segments) {
    if (isParameterSegment(seg) && seg.endsWith('}')) {
      trailingParam = true;
    } else {
      staticSegments.push(seg);
      trailingParam = false;
    }
  }

  if (staticSegments.length === 0) {
    return `${CRUD_VERB[op.httpMethod] ?? 'get'}_root`;
  }

  const terminal = toSnake(staticSegments[staticSegments.length - 1]);

  // Check if terminal is an action verb
  if (ACTION_VERBS.has(terminal)) {
    // Resource context from preceding segments
    const context = staticSegments.slice(0, -1).filter((s) => !isParameterSegment(s));
    const resource = context.length > 0 ? toSnake(singularize(context[context.length - 1])) : '';
    if (resource) {
      return `${terminal}_${resource}`;
    }
    return terminal;
  }

  // Determine verb from HTTP method
  let verb = CRUD_VERB[op.httpMethod] ?? 'get';

  // GET with trailing {id} → "get" instead of "list"
  if (op.httpMethod === 'get' && trailingParam) {
    verb = 'get';
  }

  // Build resource name from static segments.
  // When path params separate static segments, include the penultimate static
  // segment (singularized) as a parent-context prefix to disambiguate nested paths.
  // e.g. /projects/{id}/roles → "project_roles"
  let resource = toSnake(terminal);
  if (staticSegments.length >= 2) {
    const penultimate = staticSegments[staticSegments.length - 2];
    // Check if a path param appears between the penultimate and terminal segments
    // in the original path by finding both positions and looking for {…} between them.
    const penIdx = segments.lastIndexOf(penultimate);
    const termIdx = segments.lastIndexOf(staticSegments[staticSegments.length - 1]);
    const hasParamBetween = segments.slice(penIdx + 1, termIdx).some((s) => s.startsWith('{'));
    if (hasParamBetween) {
      const prefix = toSnake(singularize(penultimate));
      resource = `${prefix}_${resource}`;
    }
  }

  // Singularize when:
  //   * there's a trailing path param (single-resource read/update/delete), or
  //   * the verb itself implies a single-resource operation (e.g. POST → create
  //     always creates one item even when posted to a collection endpoint).
  const isSingleResource = trailingParam || verb === 'create';
  const noun = isSingleResource ? singularize(resource) : resource;

  // For "list" verb, keep plural
  const finalNoun = verb === 'list' ? resource : noun;

  return `${verb}_${finalNoun}`;
}

/**
 * Resolve a service name to its mount target.
 *
 * Rule keys are either exact service names or trailing-`*` prefix patterns
 * (e.g. `UserManagement*`). Precedence:
 *
 *   1. An exact key always wins.
 *   2. Otherwise the wildcard with the longest prefix wins, so
 *      `UserManagementOrganizationMembership*` beats `UserManagement*`.
 *
 * Matching is plain string comparison (`startsWith`) — `*` is only recognised
 * as the final character and no regex is ever built from rule keys.
 *
 * @param name - The IR service name to resolve.
 * @param mounts - Exact-name or trailing-`*` pattern → target service mappings.
 * @returns The mount target, or `name` unchanged when no rule matches.
 */
export function resolveMountTarget(name: string, mounts: Record<string, string>): string {
  const exact = mounts[name];
  if (exact !== undefined) return exact;

  let best: string | undefined;
  let bestLen = -1;
  for (const [pattern, target] of Object.entries(mounts)) {
    if (!pattern.endsWith('*')) continue;
    const prefix = pattern.slice(0, -1);
    if (name.startsWith(prefix) && prefix.length > bestLen) {
      best = target;
      bestLen = prefix.length;
    }
  }
  return best ?? name;
}

/**
 * Where a method name comes from when no `name` hint sets it: `path` derives
 * it from the HTTP method and path (`deriveMethodName`); `operationId` takes
 * the operation's own name when the document declares an `operationId`
 * (`Operation.name`, as the parser spelled it, in snake_case — see
 * {@link snakeCaseOperationName} for where the word boundaries are read) and
 * derives it from the path only for a path-named operation.
 */
export type OperationNaming = 'path' | 'operationId';

/**
 * The settings {@link resolveOperations} resolves a spec's operations with —
 * the config's `operationHints`, `mountRules` and `operationNaming` — which
 * together decide the class (`mountOn`) and the method (`methodName`) that
 * `generate` writes each operation as. Every command that reads the SDK
 * `generate` writes resolves with the same settings: `compat-extract` matches
 * the SDK's callables by the names they resolve to, and `verify`'s compat
 * scope and staleness check read the classes and methods they resolve to
 * (see `specDerivedNames`, `specDerivedMethodPaths` and `detectStaleSymbols`
 * in `compat`). Under `mountRules: { Pets: 'Animals' }` and
 * `operationHints: { 'GET /pets': { name: 'list_all' } }`, `GET /pets` and
 * `GET /pets/{id}` tagged `Pets` resolve to `Animals.list_all` and
 * `Animals.get_pet`; with no settings, to `Pets.list_pets` and `Pets.get_pet`.
 */
export interface OperationResolution {
  operationHints?: Record<string, OperationHint>;
  mountRules?: Record<string, string>;
  operationNaming?: OperationNaming;
}

/**
 * Resolve all operations in the spec, applying hints and mount rules.
 *
 * @param spec - The parsed API spec
 * @param hints - Per-operation overrides keyed by "METHOD /path"
 * @param mountRules - Service name → target service mappings; keys may be
 *   exact names or trailing-`*` prefix patterns (see {@link resolveMountTarget})
 * @param operationNaming - Where an unhinted method name comes from; `path`
 *   unless the consumer asks for `operationId` (see {@link OperationNaming})
 * @returns Resolved operations ready for emitter consumption
 */
export function resolveOperations(
  spec: ApiSpec,
  hints?: Record<string, OperationHint>,
  mountRules?: Record<string, string>,
  operationNaming: OperationNaming = 'path',
): ResolvedOperation[] {
  const resolved: ResolvedOperation[] = [];
  const hintMap = hints ?? {};
  const mounts = mountRules ?? {};

  for (const service of spec.services) {
    for (const op of service.operations) {
      const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
      const hint = hintMap[key];

      // Resolve method name: hint > algorithm, or — when the consumer asked
      // for `operationId` naming — hint > operationId > algorithm. An operation
      // the document named then keeps that name (as the parser spelled it, so
      // an operationIdTransform is honoured), snake_cased word by word (the
      // parser's camelCase writes acronyms in capitals, and a transform may
      // keep the id's own separators); only a path-named operation gets a
      // name derived from its method and path.
      const fromOperationId = operationNaming === 'operationId' && op.operationId !== undefined;
      const methodName =
        hint?.name ?? (fromOperationId ? snakeCaseOperationName(op.name) : deriveMethodName(op, service));

      // Resolve mount target: per-op hint > service mount rule > original service
      const mountOn = hint?.mountOn ?? resolveMountTarget(service.name, mounts);

      // Build wrappers for split operations
      let wrappers: ResolvedWrapper[] | undefined;
      if (hint?.split) {
        wrappers = hint.split.map((sh) => ({
          name: sh.name,
          targetVariant: sh.targetVariant,
          defaults: sh.defaults ?? {},
          inferFromClient: sh.inferFromClient ?? [],
          exposedParams: sh.exposedParams ?? [],
          optionalParams: sh.optionalParams ?? [],
          responseModelName: resolveResponseModelName(op),
        }));
      }

      resolved.push({
        operation: op,
        service,
        methodName,
        mountOn,
        wrappers,
        defaults: hint?.defaults ?? {},
        inferFromClient: hint?.inferFromClient ?? [],
        urlBuilder: hint?.urlBuilder ?? false,
      });
    }
  }

  return resolved;
}

/**
 * Extract the response model name from an operation (for wrapper metadata).
 * The answer is the response when it is a model, also under a nullable
 * wrapper. It is null for each other response. An array of a model and a
 * union with a model variant give null here, where `planOperation` gives
 * that model. The HTTP method does not change the answer: a DELETE operation
 * whose response is a model has that model.
 */
function resolveResponseModelName(op: Operation): string | null {
  const ref = op.response;
  if (ref.kind === 'model') return ref.name;
  if (ref.kind === 'nullable' && ref.inner.kind === 'model') return ref.inner.name;
  return null;
}

// ---------------------------------------------------------------------------
// Split targets
// ---------------------------------------------------------------------------

/**
 * Check the `targetVariant` of each `split` wrapper of `hints`. Run once
 * before the emitter runs, as `validateModelHints` is: a wrapper that the
 * check refuses stops the run with a `ConfigError`. Without the check, a
 * typing error in a `targetVariant` gets no message. A full run keeps such a
 * wrapper, and an emitter then finds no model for it. A public-client run
 * drops it from an operation that it keeps through its variants.
 *
 * `fullSpec` is the spec of the document. `emittedSpec` is the spec that the
 * emitter gets: in a public-client run, the surface of
 * `toPublicClientSurface`. Without `emittedSpec`, the two specs are one.
 *
 * The check asks two questions about a `targetVariant`.
 *
 * 1. Which model does it name? One rule gives the answer for each reader of
 *    a `targetVariant`: `matchSplitTarget` against the name of each model of
 *    the spec. A model with that name comes first. Without one, the name is
 *    the one model that differs from it only in case. The narrow step of a
 *    public-client run (`narrowHint`, `renameSplitTargets`) and the snippets
 *    (`collectWrapperArgs`) ask the same function. So a name has one meaning
 *    in a full run and in a public-client run, on an operation with the mark
 *    and on a narrowed operation. The check reads the models of `fullSpec`
 *    and of `emittedSpec` as one list. Thus the name of a copy is that copy,
 *    and not a model of the document that differs from it only in case.
 * 2. Is that model a variant of a request body of the operation of the hint
 *    (`splitTargetNamesOf`)?
 *    - A variant of the body in `fullSpec` is valid in each run. Thus a hint
 *      for an operation that the surface narrows or drops is checked as in a
 *      full run. A wrapper that names a variant without the mark stays
 *      valid: the narrow step drops it from a narrowed operation with no
 *      message.
 *    - A variant of the body in `emittedSpec` is valid too, when the
 *      operation carries the mark there. The run keeps each wrapper of such
 *      an operation, so a wrapper can name a copy (`CodeGrantPublicClient`).
 *    - The IR holds no variant for a body that is one model and not a union
 *      (`wholeModelBodiesOf`): the parser reads some unions as one object
 *      model. A wrapper of an operation with such a body can thus name each
 *      model of the spec, and only a name that is no model stops the run.
 *
 * An operation that `emittedSpec` keeps through its variants has one more
 * rule. The narrow step keeps a wrapper of such an operation when it names a
 * marked variant of the document (`markedVariantNamesOf`). No model of the
 * document has the name of a copy, so the run cannot keep a wrapper with
 * that name, and the check stops on it.
 *
 * So a wrapper leaves a run with no message only when its variant leaves
 * the body too, and each wrapper that the surface keeps names a variant of
 * the body in the surface. The check thus passes the hints of a surface on
 * that surface.
 *
 * A hint whose key names no operation of `fullSpec` is not checked. No step
 * reads such a hint.
 *
 * A full run stops on the name of a copy too. A wrapper is a method of each
 * SDK that has its operation, so a run cannot ignore it, and a full run has
 * no model with the name of a copy. The name that the document gives the
 * variant serves the two runs: a public-client run points that wrapper at
 * the copy. `publicClientSpec` gives a full run the spec that the emitter
 * of a public-client run gets with the same config (`publicClientSpecOf`),
 * or `undefined` when that run stops on the document. The check calls it
 * only when a wrapper names no variant, and only for the message. It asks
 * the two questions for that run: when that run keeps the wrapper by the
 * name of a copy, the message says that only a public-client run has that
 * model.
 *
 * The message names the operation, the wrapper and the variants of the
 * request body.
 */
export function validateSplitTargets(
  hints: Record<string, OperationHint>,
  fullSpec: ApiSpec,
  emittedSpec: ApiSpec = fullSpec,
  publicClientSpec: () => ApiSpec | undefined = () => undefined,
): void {
  const split = Object.entries(hints).filter(([, hint]) => hint?.split && hint.split.length > 0);
  if (split.length === 0) return;
  const keys = new Set(split.map(([key]) => key));
  const written = splitTargetsByKey(fullSpec, keys);
  const emitted = emittedSpec === fullSpec ? undefined : splitTargetsByKey(emittedSpec, keys);
  // The models that a `targetVariant` is read against: each model of the two
  // specs, in one list. The surface holds the models of the document and the
  // copies. With one list, a model with the name comes before a model that
  // differs from it only in case, in whichever spec it is.
  const documentModels = new Set(fullSpec.models.map((m) => m.name));
  const models = emitted
    ? [...new Set([...documentModels, ...emittedSpec.models.map((m) => m.name)])]
    : [...documentModels];
  // What a public-client run of the same config reads, for a full run: the
  // targets of its operations, and the models that it reads a name against.
  // The check reads it one time, and only when a wrapper names no variant.
  let otherRun: { targets: Map<string, SplitTargets>; models: string[] } | null | undefined;
  const publicClientRun = (): { targets: Map<string, SplitTargets>; models: string[] } | undefined => {
    if (emitted) return undefined;
    if (otherRun === undefined) {
      const surface = publicClientSpec();
      otherRun = surface
        ? {
            targets: splitTargetsByKey(surface, keys),
            models: [...new Set([...documentModels, ...surface.models.map((model) => model.name)])],
          }
        : null;
    }
    return otherRun ?? undefined;
  };
  for (const [key, hint] of split) {
    const document = written.get(key);
    if (!document) continue;
    const run = emitted?.get(key);
    // The run keeps each wrapper of an operation with the mark, so a wrapper can name a variant of the surface.
    const marked = run?.publicClient === true ? run : undefined;
    // The run keeps this operation through its variants, and the narrow step keeps a wrapper by a name of the document.
    const narrowed = run !== undefined && !run.publicClient ? run : undefined;
    for (const wrapper of hint.split ?? []) {
      const target = wrapper.targetVariant;
      const model = matchSplitTarget(target, models);
      // A model that only the spec of the emitter has is a copy.
      const copy = model !== undefined && !documentModels.has(model) ? model : undefined;
      if (model !== undefined && copy === undefined && isTarget(document, model)) continue;
      if (copy !== undefined && marked && isTarget(marked, copy)) continue;
      const of = `the split wrapper "${wrapper.name}" of "${key}"`;
      if (copy !== undefined && narrowed && isTarget(narrowed, copy)) {
        throw configError(
          `operationHints: ${of} names "${target}", a variant of the request body in this run only. ` +
            `This run keeps "${key}" through its variants, and it keeps a wrapper by the name that the document gives a marked variant: ${document.marked.join(', ')}.`,
        );
      }
      // A full run. A public-client run of the same config reads the name
      // against its models too, and it keeps each wrapper of an operation
      // with the mark. So the name can be a copy that only that run has.
      const other = publicClientRun();
      const kept = other?.targets.get(key);
      const otherModel = other ? matchSplitTarget(target, other.models) : undefined;
      if (
        otherModel !== undefined &&
        !documentModels.has(otherModel) &&
        kept?.publicClient === true &&
        isTarget(kept, otherModel)
      ) {
        throw configError(
          `operationHints: ${of} names "${target}", a model that only a --public-client run has. ` +
            `A run without --public-client writes the wrapper too. ` +
            variantsText(key, document, []),
        );
      }
      const added = marked ? marked.names.filter((name) => !document.names.includes(name)) : [];
      throw configError(
        `operationHints: unknown targetVariant ${typeof target === 'string' ? `"${target}"` : target} for ${of}. ` +
          `A targetVariant must match the IR model name of a variant of the request body (post-cleanSchemaName/schemaNameTransform). ` +
          variantsText(key, document, added),
      );
    }
  }
}

/** Whether a wrapper of the operation can name `model`, a model of the spec of `targets`. */
function isTarget(targets: SplitTargets, model: string): boolean {
  return targets.wholeModels.length > 0 || targets.names.includes(model);
}

/** The last sentences of the message for a `targetVariant` that the check refuses: what a wrapper of the operation can name. */
function variantsText(key: string, document: SplitTargets, added: readonly string[]): string {
  if (document.wholeModels.length > 0) {
    return (
      `The request body of "${key}" is the model ${document.wholeModels.join(', ')}, and the IR holds no variant for a body that is one model. ` +
      `A split wrapper of "${key}" can name each model of the spec.`
    );
  }
  if (document.names.length === 0) {
    return document.hasBody
      ? `The request body of "${key}" has no variant that is a model, so a split wrapper has no variant to name.`
      : `"${key}" has no request body, so a split wrapper has no variant to name.`;
  }
  return (
    `The request body of "${key}" has the variants: ${document.names.join(', ')}.` +
    (added.length > 0 ? ` In this run it also has: ${added.join(', ')}.` : '')
  );
}

/**
 * The error of a check of the config: an `Error` with the name
 * `ConfigError`, as `validateModelHints` throws. Each check of a hint that
 * stops a run before the emitter runs throws this error
 * (`validateSplitTargets`, `validateFieldHints`).
 */
export function configError(message: string): Error {
  const err = new Error(message);
  err.name = 'ConfigError';
  return err;
}

/** What the check of the `split` wrappers reads of the operations that have one key. */
interface SplitTargets {
  /** The variants of the request bodies, as the IR holds them (`splitTargetNamesOf`). */
  names: string[];
  /**
   * The models that a body of the operation is, where it is not a union
   * (`wholeModelBodiesOf`). When the list is not empty, a wrapper of the
   * operation can name each model of the spec.
   */
  wholeModels: string[];
  /** The names for which the narrow step keeps a wrapper of a narrowed operation (`markedVariantNamesOf`). */
  marked: string[];
  hasBody: boolean;
  /** The operation carries the mark itself: a public-client run keeps each of its wrappers. */
  publicClient: boolean;
}

/**
 * The `SplitTargets` of each operation of `spec` whose key is in `keys`. A
 * key is `"METHOD /path"`, as `resolveOperations` reads the hints.
 */
function splitTargetsByKey(spec: ApiSpec, keys: ReadonlySet<string>): Map<string, SplitTargets> {
  const modelsByName = new Map<string, Model>(spec.models.map((m) => [m.name, m]));
  const publicModels = new Set(spec.models.filter((m) => isPublicClient(m)).map((m) => m.name));
  const byKey = new Map<string, SplitTargets>();
  const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];
  for (const service of spec.services) {
    for (const op of service.operations) {
      const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
      if (!keys.has(key)) continue;
      const entry = byKey.get(key);
      byKey.set(key, {
        names: union(entry?.names ?? [], splitTargetNamesOf(op, modelsByName)),
        wholeModels: union(entry?.wholeModels ?? [], wholeModelBodiesOf(op, modelsByName)),
        marked: union(entry?.marked ?? [], markedVariantNamesOf(op, modelsByName, publicModels)),
        hasBody: entry?.hasBody === true || op.requestBody !== undefined || (op.requestBodyContents ?? []).length > 0,
        publicClient: entry?.publicClient === true || isPublicClient(op),
      });
    }
  }
  return byKey;
}

/** One pair of distinct paths that resolved to the same `mountOn.methodName`. */
export interface ResolvedMethodCollision {
  /** The shared `Service.method_name` key both paths resolved to. */
  key: string;
  first: { httpMethod: string; path: string };
  second: { httpMethod: string; path: string };
}

/**
 * Find every pair of distinct paths that resolve to the same SDK method name.
 *
 * Emitters already refuse to generate on a collision, but they only run inside
 * the per-language build matrix — so a spec addition that collides fails every
 * matrix job minutes in, with no cheap way to catch it first. Surfacing the same
 * check from `oagen resolve` turns that into a seconds-long precheck.
 *
 * Returns every collision rather than throwing on the first, so a spec that
 * introduces several is fixed in one pass instead of one CI round-trip each.
 *
 * Callers that generate a subset of services must filter to the operations they
 * will actually emit before calling this: a collision between two out-of-scope
 * paths is not that run's problem.
 */
export function findResolvedMethodCollisions(resolved: ResolvedOperation[]): ResolvedMethodCollision[] {
  const seen = new Map<string, { httpMethod: string; path: string }>();
  const collisions: ResolvedMethodCollision[] = [];

  for (const r of resolved) {
    const key = `${r.mountOn}.${r.methodName}`;
    const current = { httpMethod: r.operation.httpMethod.toUpperCase(), path: r.operation.path };
    const existing = seen.get(key);

    // The same path AND method twice is one operation seen through two
    // services, not a collision. Both have to match: two *different* methods
    // on one path (`GET /x` and `POST /x` hinted to the same name) are
    // distinct operations competing for a single SDK method, and a path-only
    // comparison accepts them silently.
    if (existing && (existing.path !== current.path || existing.httpMethod !== current.httpMethod)) {
      collisions.push({ key, first: existing, second: current });
      continue;
    }
    if (!existing) seen.set(key, current);
  }

  return collisions;
}
