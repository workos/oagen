import type { SdkBehavior } from './sdk-behavior.js';

/**
 * Authentication scheme extracted from OpenAPI `components.securitySchemes`.
 *
 * `schemeName` is the key under `components.securitySchemes`, spelled exactly as
 * in the document. The requirements under `ApiSpec.security` and
 * `Operation.security` refer to the same key, so emitters join a requirement to
 * its scheme on that field. `description` is present only when the document
 * declares one.
 *
 * Every Security Scheme Object `type` has a kind, and `type: http` has
 * three, told apart by its `scheme`: `basic` and `bearer` are their own
 * kinds, and `http` is any other HTTP authentication scheme (`Digest`,
 * `HOBA`, `Negotiate`, …) with `scheme` spelled as in the document. Scheme
 * names are case-insensitive (RFC 9110 §11.1), so `BASIC` is `kind:
 * 'basic'`, the `http` kind's `scheme` is never `basic` or `bearer` in any
 * case, and an emitter compares it folded: `foldHttpAuthScheme(auth.scheme)
 * === 'digest'` (`ir/http-auth-scheme.ts`). `openIdConnect` carries its
 * discovery URL exactly as written, and `mutualTLS` nothing but its kind —
 * the Security Scheme Object has no other field for it.
 *
 * An emitter that switches over `kind` should end in a `never` check such
 * as `assertNever`, so a kind added here fails its build instead of being
 * skipped unnoticed.
 */
export type AuthScheme = { description?: string; schemeName: string } & (
  | { kind: 'basic' }
  | { kind: 'bearer' }
  | { kind: 'apiKey'; in: 'header' | 'query' | 'cookie'; name: string }
  | { kind: 'oauth2'; flows: Record<string, unknown> }
  | { kind: 'openIdConnect'; openIdConnectUrl: string }
  | { kind: 'mutualTLS' }
  | { kind: 'http'; scheme: string }
);

/**
 * A variable in a templated server URL (`https://{region}.api.example.com`),
 * from the server's `variables` map.
 */
export interface ServerVariable {
  /** Substituted for the placeholder when the caller picks no value; OpenAPI requires one. */
  default: string;
  /** The values the variable may take. Present only when the document declares a non-empty list. */
  enum?: string[];
  description?: string;
}

/** A server entry from the OpenAPI servers array */
export interface ServerEntry {
  /**
   * As written in the document, placeholders included. `ApiSpec.baseUrl` is
   * the first server's URL with its variables' defaults filled in; resolve any
   * other entry the same way with `resolveServerUrl` from `ir/server-url.ts`.
   */
  url: string;
  description?: string;
  /** The template's variables, keyed by placeholder name. Present only when the document declares them. */
  variables?: Record<string, ServerVariable>;
}

/**
 * A link to documentation outside the OpenAPI document (an External
 * Documentation Object). Present on a node only when the document declares
 * one with a non-blank `url`; an emitter can surface it in a doc comment (a
 * JSDoc `@see`, say). `url` is exactly as written — OpenAPI allows a value
 * relative to the document's own location, which the parser does not know, so
 * it neither resolves nor rewrites it. `description` is present only when it
 * has non-whitespace content.
 */
export interface ExternalDocs {
  url: string;
  description?: string;
}

/**
 * A tag that the document declares in its top-level `tags`, with the docs
 * that it gives.
 *
 * A tag gives a service its name, but a service with that name does not
 * always exist. The path split can move all operations of a tag to other
 * services. Then `Service.description` shows the text of the tag only on the
 * services that the split made. An SDK class can also have a name that no
 * service has, when the consumer groups services under it. An emitter looks
 * up `serviceName` to find the docs that the document gives for such a name.
 */
export interface DocumentTag {
  /**
   * The name of the tag as the document writes it. When two or more
   * spellings give one `serviceName`, this is the first spelling.
   */
  name: string;
  /**
   * The service name that the tag gives: `UserManagement` for
   * `user-management`. A service that takes its name from this tag has this
   * `Service.name`.
   */
  serviceName: string;
  /** The description of the tag. Absent when the tag has no text. */
  description?: string;
  /** The `externalDocs` of the tag. Absent when the tag has no usable link. */
  externalDocs?: ExternalDocs;
}

/**
 * The specification extensions (`x-*` keys) an OpenAPI object declares,
 * each under the key as written with its value verbatim — a string, a
 * boolean, a number, `null`, an array or an object, nested values
 * included — in document order. Carried on `Operation`, `Model`, `Field`
 * and `Enum` as `extensions`, present only when the object declares at
 * least one key the parser does not already read into a typed field (an
 * Operation Object's `x-pagination`, `x-oagen-async`,
 * `x-mutually-exclusive-parameter-groups` and
 * `x-mutually-exclusive-body-groups`; a Schema Object's
 * `x-enum-descriptions` and `x-enumDescriptions`), so an emitter can read
 * the keys it knows (`x-idempotent`, `x-since`) without the parser knowing
 * each one. Not shape: two schemas that differ only in their extensions
 * are one model or one enum wherever the parser decides that, and the
 * differ reports a change to them as additive (`extensionsChanged`,
 * `field-extensions-changed`), never as a type change. Values come from
 * the document unvalidated, so an emitter that writes one into generated
 * source must escape it as it escapes a `description`.
 */
export type Extensions = Record<string, unknown>;

/** Root IR node representing the full API surface */
export interface ApiSpec {
  name: string;
  version: string;
  description?: string;
  /** The document's top-level `externalDocs`, when it declares a usable one. */
  externalDocs?: ExternalDocs;
  baseUrl: string;
  servers?: ServerEntry[];
  /**
   * The tags that the document declares in its top-level `tags`, in document
   * order, one entry for each service name. See `DocumentTag`. Absent, and
   * not an empty list, when the document declares no tag with a name. Thus
   * the IR of a document without tags does not change.
   */
  tags?: DocumentTag[];
  services: Service[];
  /**
   * The requests the API sends to its users, from the document's top-level
   * `webhooks` map (OpenAPI 3.1), in document order. Absent — not an empty
   * list — when the document declares none, so the IR of a document without
   * webhooks is unchanged. A webhook is not an SDK method: it belongs to no
   * service, gets no resolved operation name, and is untouched by operation
   * hints and mount rules. See `Webhook`.
   */
  webhooks?: Webhook[];
  models: Model[];
  enums: Enum[];
  auth?: AuthScheme[];
  /**
   * Document-level security requirements: the default every operation uses
   * unless it declares its own `Operation.security`. Same shape and semantics
   * as that field. `undefined` when the document declares none.
   */
  security?: SecurityRequirementSet[];
  /** Language-agnostic runtime policies (retry, errors, telemetry, etc.). */
  sdk: SdkBehavior;
}

/**
 * A request the API sends to its users: one HTTP method of one entry in the
 * document's top-level `webhooks` map (OpenAPI 3.1). An entry whose path item
 * declares several methods yields one `Webhook` per method, so `name` alone
 * does not identify a webhook; `name` + `httpMethod` does.
 *
 * Everything here is read from the receiver's side of the wire: the request
 * body is the payload the receiver is handed, the parameters are the headers
 * (signatures, event types) and query values the request carries, and
 * `responses` are the status codes the sender expects back. An emitter uses
 * this to generate a payload type or a typed handler per event. A webhook is
 * never an SDK method: it has no path, belongs to no `Service`, and gets no
 * resolved operation name.
 *
 * An operation's `callbacks` (OpenAPI 3.x), whose path items have this
 * shape, are read the same way: each is a `Callback`, a `Webhook` tied to
 * the operation that registers it, carried on `Operation.callbacks` — and
 * on `callbacks` here, since a `webhooks` operation may declare its own
 * (#382).
 */
export interface Webhook {
  /** The key under `webhooks`, verbatim (`petAdopted`, `user.created`). */
  name: string;
  /**
   * The operation's `operationId`, verbatim, when the document declares one
   * that names something: one with no ASCII letter or digit once its trailing
   * overload markers are stripped (`' '`, `'-'`, `'[1]'`, `'[1][2]'`) is left
   * out, as `''` is and as on an `Operation`, and the webhook's models are
   * named from its key (#564). No `operationIdTransform` is applied to it.
   */
  operationId?: string;
  httpMethod: HttpMethod;
  /**
   * The `summary` alone, read as `Operation.summary` is: the operation's own,
   * else the path item's. Absent when neither has content.
   */
  summary?: string;
  /**
   * The `description` alone, read as `Operation.description` is: the
   * operation's own, else the path item's, never built from the summary (a
   * `description` identical to the `summary` is kept in both). Absent when
   * neither has content.
   */
  description?: string;
  /**
   * The operation's own `externalDocs`, when it declares a usable one, as on
   * `Operation.externalDocs`. A Path Item Object has no `externalDocs`, so
   * there is nothing to fall back to.
   */
  externalDocs?: ExternalDocs;
  /** Present, and `true`, only when the document marks the webhook deprecated. */
  deprecated?: boolean;
  /** The operation's `tags`, read exactly as `Operation.tags` is. */
  tags?: string[];
  /** Header parameters the request carries, typed like `Operation.headerParams`. */
  headerParams: Parameter[];
  /** Query parameters the request carries, typed like `Operation.queryParams`. */
  queryParams: Parameter[];
  /** Cookie parameters; present only when the document declares at least one. */
  cookieParams?: Parameter[];
  /**
   * The payload the receiver is handed. An inline object schema is
   * materialized as a model named `<Stem>Payload`, where the stem is the
   * `operationId` when there is one and the webhook's name otherwise (see the
   * parser's `resolveWebhookModelStems` for how the stem is kept unique).
   * Read from the content entry the same pick as `Operation.requestBody`
   * chooses, by media type essence. Absent when the operation declares no
   * `requestBody`, or one none of whose media types is read — which the
   * parser warns about.
   */
  requestBody?: TypeRef;
  /** How the payload is encoded, read like `Operation.requestBodyEncoding`. */
  requestBodyEncoding?: 'json' | 'form-data' | 'form-urlencoded' | 'binary' | 'text';
  /**
   * The media type the payload was read from, by essence, read like
   * `Operation.requestBodyContentType` (`application/merge-patch+json`;
   * `application/json` for `application/json; charset=utf-8`): what the
   * sender labels the request with, so a handler can check it. Present
   * exactly when `requestBody` is.
   */
  requestBodyContentType?: string;
  /**
   * Present, and `true`, only when the document marks the request body
   * `required` and the body declares a media type (`requestBodyContentTypes`
   * is set), the presence rule `Operation.requestBodyRequired` follows: a
   * payload carried in `requestBodyContents` alone keeps it, and a body with
   * no `content`, or an empty map, has no entry.
   */
  requestBodyRequired?: boolean;
  /**
   * Doc text for the payload, read as `Operation.requestBodyDescription`
   * is: the Request Body Object's own `description`, else the `description`
   * written on the schema of the content entry `requestBody` is read from (a
   * `$ref` is not followed; a nullable `oneOf`/`anyOf` or a single-member
   * `allOf`, `oneOf` or `anyOf` is read to its branch, its own text first,
   * an `allOf` member that declares no type being part of the wrapper, #555; a
   * `oneOf`/`anyOf` of consts read as an enum is read as itself, never to a
   * variant, #535). Present only when one of the two has non-whitespace
   * content, kept verbatim.
   */
  requestBodyDescription?: string;
  /**
   * Media types the payload declares under `content`, in document order and
   * exactly as written, read as `Operation.requestBodyContentTypes` is.
   * Present only when at least one is declared.
   */
  requestBodyContentTypes?: string[];
  /**
   * One entry per `requestBodyContentTypes` entry, in the same order, typed
   * as `Operation.requestBodyContents` is: the entry for the media type
   * `requestBody` was read from carries that same TypeRef; an inline object
   * under another media type is materialized as `<Stem><MediaType>Payload`
   * (`PetAdoptedTextCsvPayload`). Present only when `requestBodyContentTypes`
   * is.
   */
  requestBodyContents?: RequestBodyContent[];
  /**
   * The responses the sender expects from the receiver, in document order:
   * one entry per status code key (three digits, 100–599) the operation
   * declares. `default`, range (`2XX`) and `x-` keys are not carried; a key
   * that is none of those (`error`, `6XX`, `600`) is ignored with a warning.
   * An entry at a status code that is not an object — `200: "oops"`,
   * `null`, `7` — is no Response Object and no Reference Object: it is
   * skipped with one warning naming the site (`200 response of
   * webhooks.petAdopted.post is not a Response Object ("oops"); skipping
   * it.`), as is a `$ref` whose chain ends on a `components/responses` entry
   * that is not an object (`Gone: []`), the warning naming the component
   * (`components/responses/Gone (the 200 response of
   * webhooks.petAdopted.post) is not a Response Object ([]); skipping it.`),
   * and a `responses` that is not an object at all is read as declaring
   * none, with a warning (#617); a callback's are read the same way.
   * The parser keeps each reply's content for the differ separately from
   * this public type, so response bodies don't mint SDK models (#947).
   */
  responses: WebhookResponse[];
  /**
   * The security the request carries, mirroring the OpenAPI document exactly
   * as `Operation.security` does: `undefined` inherits `ApiSpec.security`,
   * `[]` means none, otherwise one alternative per requirement object.
   */
  security?: SecurityRequirementSet[];
  /**
   * The callbacks the webhook's operation declares, read exactly as
   * `Operation.callbacks` is: present only when at least one is readable, in
   * document order. A callback nests through this field in turn, since a
   * `Callback` is a `Webhook`.
   */
  callbacks?: Callback[];
}

/** One status code a webhook's sender expects back, with the document's description of it. */
export interface WebhookResponse {
  statusCode: number;
  description?: string;
}

/**
 * A request the API sends to a URL the caller handed it: one HTTP method of
 * one path item under one runtime expression of one `callbacks` entry
 * (OpenAPI 3.x). Read from the receiver's side exactly as a `Webhook` is —
 * the payload, parameters, responses, docs, deprecation, tags and security
 * are the same fields, read by the same code — and tied to the operation
 * or webhook that registers it through `Operation.callbacks` /
 * `Webhook.callbacks` (#382). A callback has no fixed path: the path item
 * is keyed by a runtime expression the sender evaluates per request, kept
 * verbatim as `expression`. One `callbacks` key may map several expressions
 * to path items, each declaring several methods, so `name` + `expression`
 * + `httpMethod` identifies a callback, and that triple is what `oagen
 * diff` keys its `callback-added` / `callback-removed` / `callback-modified`
 * changes on. A callback is never an SDK method, as a webhook is not.
 *
 * Its payload is materialized as `<Stem>Payload` where the stem is the
 * callback operation's `operationId` when it declares one that names
 * something and no other callback operation declares the same, else the
 * owner's stem followed by the key PascalCased — `createPet`'s `petAdopted`
 * mints `CreatePetPetAdoptedPayload` (see the parser's `extractCallbacks`).
 */
export interface Callback extends Webhook {
  /** The key under the operation's `callbacks` map, verbatim (`petAdopted`). */
  name: string;
  /** The runtime expression the path item is keyed by, verbatim (`{$request.body#/callbackUrl}`); a callback has no fixed path. */
  expression: string;
}

/**
 * The site a callback is read and reported under, below its owner's
 * `context` — an operation's `operationId` (else `METHOD /path`) or
 * `<service>.<operation>`, a webhook's `webhooks.<key>.<method>`, a parent
 * callback's own: `<context>.callbacks.<name>.<expression>.<method>`
 * (`createPet.callbacks.petAdopted.{$request.body#/callbackUrl}.post`).
 * One format for the parser's warnings and for every walker's diagnostics
 * (#382).
 */
export function callbackContext(
  context: string,
  callback: Pick<Callback, 'name' | 'expression' | 'httpMethod'>,
): string {
  return `${context}.callbacks.${callback.name}.${callback.expression}.${callback.httpMethod}`;
}

/** A service groups related operations (maps to an SDK resource class) */
export interface Service {
  name: string;
  description?: string;
  /**
   * A document tag's `externalDocs`, resolved by the same rule as
   * `description`: a service named after a declared tag takes that tag's; a
   * split-off service inherits it from the first linked tag its operations
   * carry, chosen independently of the tag its description comes from.
   * Absent when no tag gives one.
   */
  externalDocs?: ExternalDocs;
  operations: Operation[];
}

/** One scheme a request must satisfy, with the scopes it needs. */
export interface SecurityRequirement {
  /** Key under `components.securitySchemes`; joins to `AuthScheme.schemeName`. */
  schemeName: string;
  scopes: string[];
}

/**
 * One alternative from an OpenAPI security requirement list: a request must
 * satisfy *every* scheme in the set together ("all of"). A list of sets is
 * satisfied by *any one* of them ("either of"). An empty set is an alternative
 * that needs no credentials at all, which is how a document makes
 * authentication optional (`security: [{ userToken: [] }, {}]`).
 */
export type SecurityRequirementSet = SecurityRequirement[];

/** A single API operation (maps to an SDK method) */
export interface Operation {
  name: string;
  /**
   * The operation's `operationId`, verbatim, when the document declares one
   * that names something: one with no ASCII letter or digit once its trailing
   * overload markers are stripped — every `[N]` at the end, so `' '`, `'-'`,
   * `'[1]'` and `'[1][2]'` alike — is left out, as `''` is, and the operation
   * is path-named. `name` is what the parser made of it
   * (`operationIdTransform` applied, after the markers are stripped:
   * `listPets[1][2]` is `listPets`); this says that `name` came from one at
   * all, which is what `resolveOperations` reads to prefer it over the
   * path-derived method name. Left out as well when the transform returns a
   * name that names nothing by the same reading (`''`, `' '`, `'-'`, `'[1]'`),
   * or no string at all: the operation is path-named, with one warning, as
   * if the document had declared no `operationId` (#570).
   */
  operationId?: string;
  /**
   * The `summary` alone: the OpenAPI operation's own, or — when the operation
   * declares none with non-whitespace content — the `summary` of the Path
   * Item it sits on (the `paths` entry, or the Path Item a `$ref` entry
   * leads to), which OpenAPI applies to every operation on that
   * path. Present only when one of the two has content; a summary that is not
   * a string, or is empty or whitespace-only, is treated as absent at either
   * level. `description` below never includes it, so an emitter that
   * shows the summary — as a one-line label, or above the description —
   * reads it from here.
   */
  summary?: string;
  /**
   * The `description` alone, read as `summary` above is: the operation's own,
   * else the Path Item's. It is never built from the summary, so an operation
   * that declares only a `summary` has none; a `description` identical to the
   * `summary` is kept in both, since each is the document's own text. A value
   * that is not a string, or is
   * empty or whitespace-only, is treated as absent, and text with content is
   * kept verbatim.
   */
  description?: string;
  /** The operation's own `externalDocs`, when it declares a usable one. */
  externalDocs?: ExternalDocs;
  httpMethod: HttpMethod;
  path: string;
  /**
   * The servers this operation is served from, when they differ from the
   * document's: the operation's own `servers`, else its Path Item's (OpenAPI
   * precedence). Absent when the operation inherits `ApiSpec.servers` — it
   * declares none at either level, or what it declares is the document's list
   * again (same URLs, descriptions and variables, in the same order), or both
   * it and the document mean OpenAPI's default server (no servers,
   * `servers: []`, or nothing but `/`, whatever its description or
   * variables — `/` references none; `isDefaultServerList` in
   * `ir/server-url.ts`). Same
   * shape as `ApiSpec.servers`, variables included, so `resolveServerUrl`
   * from `ir/server-url.ts` fills a template's defaults the way `baseUrl` was
   * produced. To find where a request goes, take `op.servers ?? spec.servers`.
   */
  servers?: ServerEntry[];
  pathParams: Parameter[];
  queryParams: Parameter[];
  /**
   * Query parameters the spec also declares as request-body properties on a
   * body-carrying method (POST/PUT/PATCH). They travel in the body only, so
   * they are excluded from `queryParams`; they are kept here so inline enums
   * they declare stay reachable and the compat surface still sees them.
   * Emitters never serialize these to the URL.
   */
  bodyOwnedQueryParams?: Parameter[];
  /**
   * The names of the query parameters of the operation in the order of the
   * document: each parameter of `queryParams` and each parameter of
   * `bodyOwnedQueryParams`, one time. Present only when the operation has
   * parameters in the two lists. One list alone holds its parameters in the
   * order of the document, so the key is not necessary then.
   *
   * The key is a trace for a reader that moves a parameter between the two
   * lists (`splitQueryParams` in `ir/body-owned-query-params.ts`): the
   * public-client surface gives a parameter its place in the document when
   * a narrowed body gets or loses that parameter. An emitter does not need
   * the key. It sends the parameters of `queryParams` in the order of that
   * list.
   *
   * An IR of an older version of the parser has no such key. The order is
   * then `queryParams`, and after it `bodyOwnedQueryParams`
   * (`documentQueryParams`).
   *
   * Example: the document declares the query parameters `q`, `name` and `z`
   * in that order, and the body owns `name`. Then `queryParams` is `[q, z]`,
   * `bodyOwnedQueryParams` is `[name]`, and `queryParamOrder` is
   * `['q', 'name', 'z']`.
   */
  queryParamOrder?: string[];
  headerParams: Parameter[];
  cookieParams?: Parameter[];
  /**
   * The request body's type, read from one content entry of the Request Body
   * Object (after a `components/requestBodies` `$ref` is resolved). Media
   * types are matched by essence — parameters and case aside, so
   * `application/json; charset=utf-8` and `APPLICATION/JSON` are
   * `application/json` — and tried in a fixed order: `application/json`, then
   * a `+json` media type (`application/vnd.api+json`; never a range such as
   * `application/*+json`), then `multipart/form-data`, then
   * `application/x-www-form-urlencoded`, each
   * only when it declares a schema; then `application/octet-stream`, then
   * `text/plain`, with or without one (a schema-less binary body is a binary
   * string, a schema-less text body a string). An inline object body is
   * materialized as `<Op>Request`; an inline enum body, or an array of one,
   * is promoted to `spec.enums` under that name, numbered on a clash with an
   * enum of other members. Absent when the operation declares no
   * body, or one none of whose media types is read — which the parser warns
   * about once, so a body is never dropped silently.
   */
  requestBody?: TypeRef;
  /**
   * The wire encoding of the media type `requestBody` was read from: `json`
   * for `application/json` and any concrete `+json` media type, `form-data`
   * for `multipart/form-data`, `form-urlencoded` for
   * `application/x-www-form-urlencoded`, `binary` for
   * `application/octet-stream`, `text` for `text/plain`. Set exactly when
   * `requestBody` is.
   */
  requestBodyEncoding?: 'json' | 'form-data' | 'form-urlencoded' | 'binary' | 'text';
  /**
   * The media type `requestBody` was read from, by essence — `type/subtype`
   * with parameters and case stripped: `application/merge-patch+json` for a
   * body declared under that key, `application/json` for one under
   * `application/json; charset=utf-8`, `multipart/form-data` for one under
   * `multipart/form-data; boundary=x`. This is what an emitter sends as the
   * request's `Content-Type`, so a server that requires its declared media
   * type accepts the request; parameters such as a multipart boundary are
   * the emitter's to produce. `requestBodyEncoding` says how to serialize
   * the body, this says how to label it. The key as written is the
   * `contentType` of the `requestBodyContents` entry that shares
   * `requestBody`'s type. Set exactly when `requestBody` is.
   */
  requestBodyContentType?: string;
  /**
   * Whether a caller must send the request body: the Request Body Object's
   * `required`, read after a `components/requestBodies` `$ref` is resolved.
   * OpenAPI defaults the flag to `false`, so a body the document does not
   * mark required comes through as `false`. Present exactly when
   * `requestBodyContentTypes` is — whenever the body declares a media type,
   * whether it is read as `requestBody` or carried in `requestBodyContents`
   * alone — so it is set beside every `requestBody` but does not imply one;
   * an operation without a body, or whose body declares no media type, has
   * no entry.
   */
  requestBodyRequired?: boolean;
  /**
   * Doc text for the request body, e.g. "The pet to add to the shelter." —
   * what an emitter prints for the body argument, as `responseDescription`
   * is what it prints for the return. The Request Body Object's own
   * `description`, read after a `components/requestBodies` `$ref` is
   * resolved; when that has no non-whitespace content, the `description`
   * written on the schema of the content entry `requestBody` is read from,
   * as it stands there: a `$ref` is not followed, so a component's text
   * stays on its model, while a `description` written beside the `$ref` is
   * read; a wrapper the parser collapses or sees through — a nullable
   * `oneOf`/`anyOf`, a single-member `allOf`, `oneOf` or `anyOf` — is read
   * to its branch, its own text first, an `allOf` member that declares no
   * type being part of the wrapper (`allOf: [{ $ref: Pet }, { description }]`
   * carries that text; #555), while a `oneOf`/`anyOf` of consts
   * read as an enum, nullable or not, is the schema that declares the
   * members and is read as itself, never to a variant (#535). When both
   * have content the body's own wins. The schema's text is also the `description` of the model an
   * inline object body is materialized as (`<Op>Request`), and the `description` of the `Enum`
   * an inline enum body is lifted to (`<Op>Request` in `enums`); for a body
   * no model or enum carries — an inline `oneOf`, an array, a primitive —
   * this field is the only place that text reaches. Present only when one
   * of the two has non-whitespace content, kept verbatim. The body's own text is
   * carried whether or not a media type is read as `requestBody`; the
   * schema's is read only from the entry that is.
   */
  requestBodyDescription?: string;
  /**
   * Media types the request body declares under `content`, in document
   * order and exactly as written (`application/json; charset=utf-8`,
   * `multipart/form-data; boundary=x`, `text/csv`), so an emitter can offer
   * each verbatim as a `Content-Type`. Present only when the body declares at
   * least one media type — whether or not one of them is read as
   * `requestBody` — as `responseContentTypes` is on the response side. Only
   * the keys of a map are media types: a `content` that is no object
   * (`content: "json"`, `['application/json']`, `null`) declares none, and
   * the body is read as one that writes no `content`, after a parser
   * warning — never by the indexes of a string or an array (#710).
   */
  requestBodyContentTypes?: string[];
  /**
   * One entry per `requestBodyContentTypes` entry, in the same order, with
   * the type that media type resolves to. The entry for the media type
   * `requestBody` was read from carries that very TypeRef, so the two never
   * disagree. Every other entry is typed as it would be were it the only one
   * declared: from its schema when it has one (an inline object materialized
   * as `<Op><MediaType>Request`, `ReplaceWidgetTextCsvRequest`), else a
   * binary string for `application/octet-stream`, a string for `text/plain`,
   * and `unknown` for any other media type. One function types the schema of
   * each media type. So a `oneOf` has one type in the two places. Only the
   * names of its inline variants carry the media type. Present only when
   * `requestBodyContentTypes` is.
   */
  requestBodyContents?: RequestBodyContent[];
  /**
   * The primary success response's body type: the lowest declared status code
   * from 200 to 399 whose type is not `unknown` — the lowest 2xx with a typed
   * body, so a `200` left `unknown` by the media-type rules (a schema-less
   * `text/csv`) yields to a `201` typed from a schema, and a 3xx entry (always
   * `unknown`) never wins over a typed 2xx — falling back to the lowest
   * declared code (an untyped 2xx, or a 3xx when no 2xx is declared).
   * `responseHeaders` and `responseDescription` come from the same entry.
   * Never promoted from a `2XX` range or the `default` response: an
   * operation declaring no 2xx or 3xx response at all (only `default` or
   * `2XX`, only a `404`, an empty `responses` map, or no `responses` key)
   * has `{ kind: 'primitive', type: 'unknown' }` here — the type of a body
   * the document does not describe — with no `responseHeaders` or
   * `responseDescription`, and an emitter should take the success body
   * from `rangeResponses` (`2XX`), then `defaultResponse` — the same order
   * it resolves any status: the explicit entry, then the matching range,
   * then the default. A body that is itself an inline enum is promoted to
   * `spec.enums` as `<Op>Response`, and an array of one as `<Op>Item` (see
   * `SuccessResponse.type` for one of several success bodies).
   */
  response: TypeRef;
  /**
   * The status code of the response `response` was read from — the primary
   * success response chosen as described there: `200`; `201` when an untyped
   * `200` yielded to a typed `201`; `302` for a lone redirect; a POST's lone
   * `200`. Present exactly when the operation declares at least one 2xx or
   * 3xx response, and absent when it declares none (only `default`, a range,
   * 4xx/5xx codes, an empty `responses` map or no `responses` key) — the
   * case where `response` is `unknown`. When `successResponses` is set, this
   * equals the `statusCode` of the entry `response` was taken from. Read it
   * to check or document the status an operation succeeds with instead of
   * guessing one from the HTTP method. The differ pairs a lone 2xx/3xx with
   * the other spec's entry of this code, so an entry added beside it is not
   * mistaken for it, and reports it moving while both specs carry one as
   * `responseStatusCodeChanged`, breaking unless the new spec still declares
   * the old code among its 2xx/3xx (#407).
   */
  responseStatusCode?: number;
  /**
   * Headers the primary success response declares (the one `response` is the
   * body of). Present only when the spec declares at least one. Each entry of
   * `successResponses` carries its own `headers`, but that list is only set
   * when an operation declares more than one 2xx or 3xx response (counted
   * together), so the primary response's headers need a home of their own.
   */
  responseHeaders?: ResponseHeader[];
  /**
   * Media types the primary success response declares under `content`, in
   * document order and exactly as written (`application/json; charset=utf-8`,
   * `application/vnd.api+json`, a wildcard such as `application/*`). Present
   * only when it declares at least one. Like `responseHeaders`, this lifts
   * the primary entry's `contentTypes`, because `successResponses` only
   * exists when an operation declares more than one 2xx or 3xx response.
   * Only the keys of a map are media types: a `content` that is no object
   * (`content: "json"`, `['application/json']`, `null`) declares none, on
   * this and on every other response entry, and the response is read as one
   * that writes no `content`, after a parser warning — never by the indexes
   * of a string or an array (#710).
   */
  responseContentTypes?: string[];
  /**
   * One entry per `responseContentTypes` entry, in the same order, with the
   * type that media type's schema resolves to. The entry for the media type
   * `response` was read from carries that same TypeRef. Present only when
   * `responseContentTypes` is.
   */
  responseContents?: ResponseContent[];
  /**
   * The `description` of the primary success response (the one `response` is
   * the body of), e.g. "The pet, with its owner." — often the clearest
   * statement of what an operation gives back, so an emitter can print it as
   * a `@returns` tag. Present only when that response declares one with
   * non-whitespace content; the text is kept verbatim. Each entry of
   * `successResponses` carries its own `description`, but that list is only
   * set when an operation declares more than one 2xx or 3xx response (counted
   * together), so the primary response's description needs a home of its own.
   */
  responseDescription?: string;
  /**
   * Every declared 2xx and 3xx response, one `SuccessResponse` per status
   * code, each with its own `type`, `headers` and `description`. A 2xx entry's
   * `type` is its body, read by media type compared by essence, parameters
   * and case aside (the JSON schema — `application/json`, else a `+json`
   * media type; else binary string for `application/octet-stream` /
   * `application/pdf`; else `string` for `text/plain`, `text/html`,
   * `text/xml`, `application/xml`; else the schema of the first media type
   * that declares one) and `unknown` when none applies, a schema-less
   * `text/csv` included; a 3xx entry's `type` is always
   * `unknown`, and the entry is kept so an emitter can
   * recognize a redirect endpoint. Set only when more than one such response
   * is declared, counting 2xx and 3xx together: `200` + `201`, `200` + `302`
   * and `301` + `302` all set it, while a lone `200` (or a lone `302`) leaves
   * it `undefined` and `response` / `responseHeaders` / `responseDescription`
   * describe that single response alone. 4xx and 5xx responses go to
   * `errors`; `default` and the ranges `1XX`–`5XX` to `defaultResponse` and
   * `rangeResponses`; an explicit 1xx code is not carried. A key is a status
   * code only when it is exactly three digits in 100–599: `6XX`, `4XXX`,
   * `20X`, `600` and `200 ` are no status code and no range, so they are
   * ignored with a warning, like `error`, never read from a numeric prefix.
   * An entry that is not an object — `200: "oops"`, `null`, `7`, `true`,
   * `[]` — under any key a reader reads (a status code, `default`, a range)
   * is no Response Object and no Reference Object: it is skipped with one
   * warning naming the site (`200 response of listPets is not a Response
   * Object ("oops"); skipping it.`) and the operation is read from its other
   * entries, so `listPets` with `200: "oops"` beside a `204` is read from
   * the `204`, with no entry here, in `errors`, `defaultResponse` or
   * `rangeResponses` for the skipped key; a `$ref` whose chain ends on a
   * `components/responses` entry that is not an object (`Gone: []`) is
   * skipped the same way, the warning naming the component
   * (`components/responses/Gone (the 200 response of listPets) is not a
   * Response Object ([]); skipping it.`), so the inline and `$ref`
   * spellings give one IR; a `responses` that is not an object at all is
   * read as absent, with a warning (#617).
   */
  successResponses?: SuccessResponse[];
  errors: ErrorResponse[];
  /**
   * The document's `default` response: what the operation returns for every
   * status it does not list explicitly or by range. Present only when the
   * spec declares one. It is kept apart from `errors` because it carries no
   * status code (`ErrorResponse.statusCode` is a number emitters compare and
   * format as one) and is not always an error — a spec may use it for its
   * success body too. An emitter should treat its `type` as the fallback for
   * any status that neither `errors`/`successResponses` nor `rangeResponses`
   * covers. `response` is never promoted from it: when the operation declares
   * no explicit 2xx, the emitter takes the success body from the `2XX` entry
   * of `rangeResponses`, then from here.
   */
  defaultResponse?: DefaultResponse;
  /**
   * The document's `1XX`–`5XX` range responses, in declaration order. Present
   * only when the spec declares at least one. A range covers every status in
   * its hundred that the operation does not list explicitly, so an emitter
   * resolves a status in the order OpenAPI does: the explicit entry, then
   * the range, then `defaultResponse`. Ranges never feed `response`,
   * `successResponses` or `errors`, whose numeric `statusCode` could not say
   * which codes an entry stands for.
   */
  rangeResponses?: RangeResponse[];
  pagination?: PaginationMeta;
  injectIdempotencyKey: boolean;
  deprecated?: boolean;
  async?: boolean;
  /**
   * The operation's `tags`, in document order, with every entry that is not
   * a string with non-whitespace content dropped and a repeated entry folded
   * onto its first occurrence. Present only when at least one remains. The
   * parser names the service from the first entry that still has a name once
   * PascalCased (`tags[0]`, unless it has no ASCII letter or digit, like
   * `-`), or from the path when none has one, as for an untagged operation;
   * the list is kept so an emitter can group or document the method by every
   * tag.
   *
   * The service does not always have the name of that entry. The parser
   * splits a tag by the first path segment of its operations, so one tag can
   * give more than one service (`splitTaggedServices`).
   */
  tags?: string[];
  /**
   * Per-operation security requirements, mirroring the OpenAPI document:
   * - `undefined` — the operation declares nothing and inherits
   *   `ApiSpec.security` (which may itself be `undefined`).
   * - `[]` — `security: []`: the operation needs no authentication.
   * - otherwise one `SecurityRequirementSet` per requirement object; the
   *   request must satisfy any one set, and every scheme within it.
   */
  security?: SecurityRequirementSet[];
  /**
   * Mutually-exclusive parameter groups parsed from `x-mutually-exclusive-parameter-groups`.
   * Each group represents a logical choice the caller must (or may) make between
   * several subsets of query/path/header parameters. The grouped parameters remain
   * in their original arrays (queryParams, pathParams, etc.) for wire-format purposes;
   * this field adds the grouping metadata so emitters can render sum types.
   *
   * The groups of `x-mutually-exclusive-body-groups` are in this list too,
   * after the groups of parameters. Such a group names fields of the request
   * body, and its members are in no parameter array (see
   * `ParameterGroupVariant.parameters`). `ParameterGroup.kind` says which of
   * the two a group is.
   */
  parameterGroups?: ParameterGroup[];
  /**
   * The Operation Object's own `x-*` keys (see `Extensions`), less the ones
   * the parser reads into typed fields: `x-pagination` (`pagination`),
   * `x-oagen-async` (`async`), `x-mutually-exclusive-parameter-groups` and
   * `x-mutually-exclusive-body-groups` (`parameterGroups`). A Path Item
   * Object's extensions are not read. Present only when at least one key
   * remains.
   */
  extensions?: Extensions;
  /**
   * The requests the API sends back to URLs the caller supplied, from the
   * Operation Object's `callbacks` map (OpenAPI 3.x), each read as a
   * `Webhook` is (see `Callback`; #382). Present only when the operation
   * declares at least one readable callback, in document order: `callbacks`
   * key order, then expression order within each Callback Object, then the
   * path item's method order. A callback is not an SDK method: it belongs
   * to no service, gets no resolved operation name, and is untouched by
   * operation hints and mount rules; an emitter types its payload, or a
   * handler for it, beside the operation. Its models are named from this
   * operation's stem (`CreatePetPetAdoptedPayload`) and assigned to this
   * operation's service, as the operation's own are.
   */
  callbacks?: Callback[];
}

/**
 * A mutually-exclusive parameter group. The caller must supply exactly one
 * variant (when `optional` is false) or may omit the group entirely (when true).
 */
export interface ParameterGroup {
  /** Group name from the extension (e.g. "parent_resource"). */
  name: string;
  /**
   * What the members of the group are. The extension that declares the
   * group gives the value:
   *
   * - `'parameter'`: a group of `x-mutually-exclusive-parameter-groups`.
   *   Each member is a parameter of the operation, and a parameter array of
   *   the operation holds it (`queryParams`, `pathParams`, `headerParams`,
   *   `cookieParams`).
   * - `'body'`: a group of `x-mutually-exclusive-body-groups`. Each member
   *   names a field of the request body, and no parameter array holds it
   *   (see `ParameterGroupVariant.parameters`).
   *
   * Example: `GET /pets` declares the query parameters `id` and `slug`, and
   * the group `lookup: { by_id: [id], by_slug: [slug] }` in
   * `x-mutually-exclusive-parameter-groups`. The group has `kind:
   * 'parameter'`.
   *
   * The parser writes the key in each group. Read it to tell the two kinds
   * apart: a parameter and a field of the body can have one name, and an IR
   * that was written to JSON and read again does not share its objects.
   *
   * An IR that an older version of the parser wrote has no key. For such a
   * group, a member that is the same object as a parameter of the operation
   * is a parameter, and each other member is a field of the body
   * (`isBodyGroupMember` in `ir/parameter-group-kind.ts`).
   */
  kind?: 'parameter' | 'body';
  /** True when the whole group may be omitted. */
  optional: boolean;
  /** Ordered variants (insertion order matches the spec). */
  variants: ParameterGroupVariant[];
  /**
   * Base name emitters must use for this group's generated wrapper type, in
   * place of `name`.
   *
   * Two operations commonly share one group name — create and update both
   * declare `protocol_options` — and emitters name the wrapper from the group
   * name alone, so both operations collapse onto one type. That is correct
   * only while their members agree. When they disagree (create's
   * `saml_options` is a `CreateConnectionSAMLOptions`, update's is a
   * `PatchConnectionSAMLOptions`) one wrapper silently forces one operation to
   * use the other operation's type.
   *
   * The parser therefore fingerprints each group's members across every
   * operation declaring it and qualifies this with the operation name
   * (`update_connection_protocol_options`) only where they genuinely diverge.
   * Groups that agree — including ones differing only by nullability, or by
   * duplicate inline enums carrying identical values — keep the bare group
   * name, so already-published wrapper types are never renamed.
   */
  wrapperName?: string;
}

/**
 * One variant within a mutually-exclusive parameter group.
 */
export interface ParameterGroupVariant {
  /** Variant name from the extension (e.g. "by_id", "by_external_id"). */
  name: string;
  /**
   * References to the actual parameter IR nodes. These are the same
   * objects that live in operation.queryParams / .pathParams / .headerParams --
   * shared by identity, not duplicated.
   *
   * A group of `x-mutually-exclusive-body-groups` is different
   * (`ParameterGroup.kind` is `'body'`): each member
   * names a field of the request body, and is an object of its own. `name`
   * is the name of the field, and `required` is `false`. `type` and
   * `description` are those of the field of the model that declares it
   * (`declaredBodyField` in `ir/body-field.ts`): the same `TypeRef`, so the
   * same model name or enum name, and one that the spec holds. The body is
   * the body that `requestBody` is read from.
   *
   * - A body that is a model gives the field of that model: one object, an
   *   `allOf`, and a union component with inline variants, which has the
   *   fields of its variants as its own.
   * - A union body gives the field of the last variant that declares the
   *   name: a `oneOf` or an `anyOf`, written inline or as a component of
   *   `$ref`s. A field that a variant has through `allOf` is a field of that
   *   variant.
   * - A member that names no field of the body has the type `string`, and
   *   the parser prints a warning.
   *
   * Example: the body is `oneOf` of two inline objects, and each declares
   * `size` with an inline enum. The models are `CreatePetRequest` and
   * `CreatePetRequestWithIndoor`. A member `size` has the type
   * `CreatePetRequestWithIndoorSize`, the enum of the field of the last
   * variant.
   *
   * One rule changes that type afterward. When two groups that share a
   * `wrapperName` disagree on the nullability of a member, the member has
   * the type of its field without the `nullable` wrapper in the two
   * (`assignParameterGroupWrapperNames`).
   */
  parameters: Parameter[];
  /**
   * Names of parameters that may be omitted when this variant is used —
   * optional modifiers of the variant's required fields, from the
   * extension's `optionalFields`. Absent means every parameter in the
   * variant is required with it.
   */
  optionalParameters?: string[];
}

/**
 * How an operation's list is paged — what an auto-paging iterator sends to
 * reach the next page:
 *
 * - `cursor` — `param` carries an opaque cursor taken from the previous
 *   response; iteration ends when the response yields no next cursor.
 * - `offset` — `param` is the number of items to skip; advance it by the
 *   number of items received, with `limitParam` as the page size.
 * - `page` — `param` is a page *number*; start at `pageStart` (the
 *   parameter's `default`, else its `minimum`, else 1) and advance it by
 *   exactly one per request, with `limitParam` as the page size.
 * - `link-header` — follow the RFC 5988 `Link: <…>; rel="next"` response
 *   header instead of building the next request from `param`.
 *
 * Under every strategy an empty page ends the iteration; `endOfIteration`
 * names a response field that ends it earlier.
 */
export type PaginationStrategy = 'cursor' | 'offset' | 'page' | 'link-header';

/**
 * The response field that tells an iterator the last page has been reached.
 * `path` is a dotted property path from the response root, in the convention
 * `dataPath` uses: `has_more` at the top level, `pagination.totalPages` one
 * level down inside the pagination companion.
 *
 * - `hasMore` — a boolean; stop when it is `false`.
 * - `totalPages` — an integer count of pages; stop once the pages fetched so
 *   far reach it. For the `page` strategy that is
 *   `page - pageStart + 1 >= totalPages` — `page >= totalPages` when pages
 *   start at 1, `page + 1 >= totalPages` when they start at 0 — for
 *   `offset` it is `floor(offset / limit) + 1 >= totalPages`, and for
 *   `cursor`, whose opaque cursor carries no page number, it is the number
 *   of requests made so far `>= totalPages`.
 * - `totalCount` — an integer count of items; stop once the items received
 *   so far reach it.
 *
 * An empty page ends the iteration under every kind and every strategy.
 */
export interface PaginationEndOfIteration {
  kind: 'hasMore' | 'totalPages' | 'totalCount';
  path: string;
}

/**
 * Structured pagination metadata for auto-paging iterator generation.
 *
 * Present only when a query parameter the operation declares drives the
 * iterator — the one detection recognized, or the one an override names —
 * so `param` is always a query parameter of the operation. A list envelope
 * returned by an operation that declares no such parameter (a `page`
 * without a page size, no paging parameter at all) is kept as a plain
 * response model and has no entry here.
 */
export interface PaginationMeta {
  strategy: PaginationStrategy;
  /** Query parameter that selects the page: the cursor, the offset, or the page number. */
  param: string;
  /** Query parameter that sets the page size (`offset` and `page` strategies). */
  limitParam?: string;
  /**
   * First page number the API expects; set for the `page` strategy only. The
   * page parameter's integer `default`, else its `minimum`, else 1 — read
   * from the parameter's schema as written, through a `$ref`, `allOf`
   * members and nullable wrappers — or the value an override sets (an
   * override may set it under the `page` strategy only). An
   * iterator sends `pageStart` first and `pageStart + n` after `n` pages;
   * `PaginationEndOfIteration` shows how the base enters the `totalPages`
   * stop rule, so emitters never re-derive it.
   */
  pageStart?: number;
  /**
   * Path to the data array the response was unwrapped on (`data`,
   * `result.items`); absent when the response is the array itself. The
   * property is the array in every spelling a field is typed as one:
   * written as an array, under a nullable wrapper or an `allOf` read as
   * its member, a `$ref` to an array component, or a JSON Pointer deeper
   * into a component that lands on a schema typed as an array where it
   * stands (`#/components/schemas/Holder/properties/owners`; #609), read
   * ahead from the document as the settle will type it — so `response` is
   * the pointed array once settled and `itemType` its items, the model the
   * pointed schema's items built, never a copy.
   */
  dataPath?: string;
  /**
   * The description the document gives the data array property itself — the
   * one `dataPath` names — so an emitter that documents what a list method
   * returns can read it here instead of from the document. Like a `Field`'s
   * `description` it is the property's own text, never the item schema's.
   *
   * Present only when the property declares one; absent whenever `dataPath`
   * is, since there is no property to take it from.
   */
  dataDescription?: string;
  itemType: TypeRef;
  /**
   * Every property the list envelope carries besides the data array, in
   * document order: the pagination companion (`list_metadata`, `pagination`,
   * `has_more`, …, recognized in any spelling — `pageInfo` as much as
   * `page_info`) and any discriminant such as `object: "list"`. Together
   * with `dataPath` and `itemType` this is the envelope's full shape, so an
   * emitter can type what the endpoint returns and read the page details it
   * needs for the next request without parsing the document itself.
   *
   * An inline companion object is lifted to a model. Because the same envelope
   * recurs on every list endpoint of an API, copies that agree structurally
   * share one model named from the property alone (`list_metadata` →
   * `ListMetadata`, or the component schema of that name when one exists); a
   * copy whose shape differs keeps an operation-qualified name
   * (`ListUsersListMetadata`) so it can never change another type's shape.
   *
   * Absent when the response is a bare array, or when pagination was inferred
   * from query parameters alone and no envelope was detected.
   */
  envelopeFields?: Field[];
  /**
   * Where the response says the iteration is over (see
   * `PaginationEndOfIteration`). Detected from a recognized list envelope
   * when it carries an obvious field — a boolean `has_more`/`hasMore`, an
   * integer `total_pages`/`totalPages`, or an integer `total`/`total_count`,
   * each in any spelling that separates its words (`HasMore`, `has-more`) —
   * beside the array a nested `dataPath` names (`result.total_pages`), beside
   * each object the path passes through on its way there, nearest the array
   * first, at the top level, or one level down inside a pagination companion
   * object (`pagination.totalPages`), in that order, and the same way from
   * the body an explicit `dataPath` keeps as a wrapper — a component the
   * response is a `$ref` to, or an inline body detection did not recognize;
   * a `hasMore` field is preferred over a
   * `totalPages` one, which is preferred over a count. The operation's
   * `x-pagination` extension or its `operationHints` entry can set it
   * explicitly, to a field of the primary response whose type fits the kind.
   * Absent when nothing recognizable is declared; an emitter then
   * stops on an empty page (and, for `cursor`, on a missing next cursor).
   */
  endOfIteration?: PaginationEndOfIteration;
}

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head' | 'options' | 'trace';

/**
 * JSON Schema validation keywords declared directly on a schema, carried so an
 * emitter can document a value's limits ("at most 100"), check a value before
 * sending it, or keep a generated example within range. Every member is
 * optional and present only when the document declares it; a schema with no
 * validation keyword has no `constraints` at all.
 *
 * Numeric bounds use the OpenAPI 3.1 / JSON Schema 2020-12 shape, where
 * `exclusiveMinimum` / `exclusiveMaximum` are the bound itself. OpenAPI 3.0
 * spells them as booleans that make `minimum` / `maximum` exclusive; the
 * parser normalizes that form, so `{ minimum: 0, exclusiveMinimum: true }`
 * arrives as `{ exclusiveMinimum: 0 }` with no `minimum`, and a `false` is
 * dropped. Emitters read one shape whichever version produced it.
 *
 * The keywords on the field, parameter or model schema itself are carried,
 * conjoined with those of its inline `allOf` members (a single-member
 * `allOf` is unwrapped by the parser, so its limit is the value's own; a
 * `$ref` member contributes the keywords written beside the reference while
 * the referenced model keeps its own). A nullable wrapper — `oneOf`/`anyOf`
 * with a single non-null, non-`$ref` branch — conjoins that branch's
 * keywords with its own.
 *
 * The types carry them too (#545). Every `TypeRef` the parser builds from a
 * schema it types in place — a `primitive`, `literal`, `array`, `map` or
 * `union` — carries that schema's keywords as `constraints`, read exactly
 * as a field's are: the schema's own conjoined with its `allOf` members'
 * and, through a nullable wrapper, the wrapper's with its branch's (so
 * `nullable` itself carries none; its `inner` does), and for a `$ref` to
 * an array or primitive component the component's and each alias's
 * conjoined with any written beside the reference, as `Field.constraints`
 * conjoins them, and for a JSON Pointer `$ref` deeper into a component
 * (#539) the limits the pointed schema's own type carries, conjoined the
 * same way once the site is settled. A `model` or `enum` reference carries none: the model it
 * names carries its own (`Model.constraints`), and what is written around
 * such a `$ref` is the field's or parameter's alone. So a field's or
 * parameter's `constraints` equal those of its type (under its nullable
 * wrapper) whenever the type can carry them — the field keeps its own copy
 * so an emitter can read a value's limits without descending into its type
 * — and the type carries them where no field could: an array's `items`, a
 * union's variants, a map's values, a response header's or a body's type.
 * `{ type: 'array', items: { type: 'string', pattern: '^tag_' } }` has
 * `{ pattern: '^tag_' }` on its `items`; `anyOf: [{ type: 'string',
 * pattern: '^pet_' }, { type: 'string' }]` has it on its first variant and
 * none on the second, so an emitter can type the two apart
 * (`` `pet_${string}` | (string & {}) ``). A union built from a type list
 * (`type: ['string', 'integer']`) carries the schema's keywords itself and
 * its variants none: each variant is the same schema read as one of its
 * types, so the limits are read from the union for whichever type the
 * value takes. The schema's keywords are the ones written beside the list
 * and the ones its `allOf` members write, at any depth, alike (#711): `{
 * type: ['array', 'string'], allOf: [{ items: { type: 'string' },
 * minItems: 2 }] }` has `{ minItems: 2 }` on the union and nothing on its
 * array variant, as `items` and `minItems` beside the list have.
 *
 * `oagen diff` compares them on every node that carries them, the type's
 * at every level included, and reports each keyword tightened or loosened
 * (`field-constraints-changed`, `param-constraints-changed`,
 * `header-constraints-changed`, `variant-constraints-changed`,
 * `constraintsChanged` on a model), breaking when tightened on a
 * request-facing site (#599; see docs/cli.md).
 */
export interface Constraints {
  /** Inclusive lower bound (`minimum`). */
  minimum?: number;
  /** Inclusive upper bound (`maximum`). */
  maximum?: number;
  /** Exclusive lower bound as a number; the OAS 3.0 boolean form is normalized to this. */
  exclusiveMinimum?: number;
  /** Exclusive upper bound as a number; the OAS 3.0 boolean form is normalized to this. */
  exclusiveMaximum?: number;
  /** The value must be an integer multiple of this (`multipleOf`). */
  multipleOf?: number;
  /** Minimum string length in characters (`minLength`). */
  minLength?: number;
  /** Maximum string length in characters (`maxLength`). */
  maxLength?: number;
  /** ECMA-262 regular expression the string must match (`pattern`), verbatim from the document. */
  pattern?: string;
  /** Encoding declared for the contents of a string. */
  contentEncoding?: string;
  /** Media type declared for the contents of a string. */
  contentMediaType?: string;
  /** Minimum number of array items (`minItems`). */
  minItems?: number;
  /** Maximum number of array items (`maxItems`). */
  maxItems?: number;
  /** Present, and `true`, when array items must be unique; `uniqueItems: false` restates the default and is dropped. */
  uniqueItems?: boolean;
  /** Schema that array items must match in the numbers specified by `minContains` and `maxContains`. */
  contains?: ConstraintSchema;
  /** Rule for remaining array positions when a single tail cannot express it. */
  unevaluatedItems?: ConstraintSchema;
  /** Positions exempt from this rule by prefix length or a matching contains. */
  unevaluatedItemsScope?: { prefixLength?: number; contains?: ConstraintSchema[] };
  /** Minimum number of items matching the schema's `contains` (`minContains`). */
  minContains?: number;
  /** Maximum number of items matching the schema's `contains` (`maxContains`). */
  maxContains?: number;
  /** Minimum number of object properties (`minProperties`). */
  minProperties?: number;
  /** Maximum number of object properties (`maxProperties`). */
  maxProperties?: number;
  /** Property name → properties that must also be present when it is (`dependentRequired`). */
  dependentRequired?: Record<string, string[]>;
  /** Property name → schema applied to the object when that property is present. */
  dependentSchemas?: Record<string, ConstraintSchema>;
  /** Schema applied to every property name. */
  propertyNames?: ConstraintSchema;
  /** Schema applied to properties left unevaluated by the other keywords. */
  unevaluatedProperties?: ConstraintSchema;
  /** Property names evaluated in the rule's own schema. True means every property. */
  unevaluatedPropertiesScope?: PropertyEvaluation;
  /** Schema the value must fail to match. */
  not?: ConstraintSchema;
  /** Condition selecting the `then` or `else` schema. */
  if?: ConstraintSchema;
  /** Applied when the value matches `if`. */
  then?: ConstraintSchema;
  /** Applied when the value fails to match `if`. */
  else?: ConstraintSchema;
  /** Further rules that share a keyword but have their own match counts, branches or dependencies. */
  allOf?: Omit<Constraints, 'allOf'>[];
}

/** A JSON Schema used as a constraint. Its nested schemas do not declare SDK types. */
export type ConstraintSchema = boolean | Record<string, unknown>;

/** Sibling properties and patterns evaluated before unevaluatedProperties.
 * Each union contributes one group of alternative evaluations. */
export type PropertyEvaluation =
  | true
  | {
      names?: string[];
      patterns?: string[];
      alternatives?: PropertyEvaluation[][];
      /** Evaluations grouped by the conditional keyword or dependency trigger. */
      conditional?: Record<string, PropertyEvaluation[]>;
    };

export interface Parameter {
  /**
   * The name as the document wrote it (`X-Pet-Token`); emitters apply their
   * own casing. A parameter's identity is its location and name —
   * `parameterKey` in `ir/parameter-key.ts`, which compares a header's name
   * case-insensitively (RFC 9110 §5.1) and every other as written. The
   * parser merges a path item's parameters into its operations on that
   * identity, and the differ pairs parameters on it.
   */
  name: string;
  /**
   * The parameter schema's type. The parameter's schema is its `schema` or,
   * for a parameter declared with a `content` map in its place, the schema
   * of the entry read from that map: `application/json` or a `+json` media
   * type when the entry declares a schema, else `text/plain` with or without
   * one, each matched by media type essence (parameters and case stripped).
   * A `text/plain` entry without a schema types the parameter as a string;
   * a map none of whose media types is read does too, with a parser warning
   * that names them, and so does a `content` that is no map at all (a
   * string, an array, a number, a boolean, `null`), which declares no media
   * type and is read as absent, with a parser warning that names the value
   * (#710); a `schema` beside a `content` map wins. Every field of
   * this interface that reads "the parameter's schema" reads this schema,
   * so a parameter declared either way is typed by one rule.
   *
   * An inline object schema (a `deepObject` query parameter, say), or an
   * array, map, union or nullable wrapper holding one, references a model
   * the parser creates for it, named from the service and parameter
   * (`PetsFilter`; a header's name lower-cased first, so `X-RateLimit-Meta`
   * and `x-ratelimit-meta` both reference `PetsXRatelimitMeta`) and
   * qualified by location or operation when that name already belongs to
   * another shape (see "Response Headers" in docs/architecture/ir-types.md);
   * a webhook's is named under the webhook's stem. A primitive, a `$ref`, an
   * inline enum (named the same way) or an array of either is typed as
   * written.
   */
  type: TypeRef;
  required: boolean;
  /**
   * The first non-empty `description` of, in order, the Parameter Object,
   * the parameter's schema, and the schema a bare `$ref` in it points at.
   * A component that becomes a model or a named union is read there as the
   * model documents itself: its own keys, else those of the first `allOf`
   * member of its that declares no type and so only annotates it. So
   * `PetId: { allOf: [{ description: 'A pet id.', deprecated: true }],
   * oneOf: [{ type: 'string' }, { type: 'integer' }] }` gives `{ schema: {
   * $ref: PetId } }` the text and the flag `PetId: { description: 'A pet
   * id.', deprecated: true, oneOf: [...] }` gives it, the ones the model
   * `PetId` carries in both (#679: the component's own keys alone were
   * read). An enum component is read on the schema it declares its members
   * on, as the `Enum` is; an array or primitive component, or an alias of
   * an enum component, level by level through every alias the reference
   * passes, nearest first, as a field reads one (see `Field.description`).
   * `deprecated`, `externalDocs`, `default`, `example` and `examples` read
   * the same component, each by its own rule. Absent when no level gives a
   * text.
   */
  description?: string;
  /**
   * Present, and `true`, when the Parameter Object, the parameter's schema
   * or the schema a bare `$ref` in it points at says `deprecated: true` —
   * for a component that becomes a model or a named union, the component
   * itself or any `allOf` member of its that declares no type (see
   * `description`).
   */
  deprecated?: boolean;
  /**
   * The parameter schema's `externalDocs`, when it declares a usable one;
   * a schema that is a `$ref` falls back to the component it points at,
   * the way `description` and `deprecated` do — for a component that
   * becomes a model or a named union, its own link, else the first `allOf`
   * member's of its that declares no type. A Parameter Object has no
   * `externalDocs` of its own. Absent when neither level gives one.
   */
  externalDocs?: ExternalDocs;
  /**
   * The parameter schema's `default`, else (`??`, so `false` and `0` are
   * kept) that of the schema a bare `$ref` in it points at — for a
   * component that becomes a model or a named union, its own, else the
   * first `allOf` member's of its that declares no type (see
   * `description`). A Parameter Object has no `default` of its own.
   */
  default?: unknown;
  /**
   * A single illustrative value, resolved level by level: the parameter's own
   * `example` (else the first entry of its `examples` map), then — for a
   * parameter declared with `content` — the same on the Media Type Object
   * its schema was read from, then the parameter schema's `example` (else
   * the first of its `examples` list), then the same on the component schema
   * its `$ref` points at, an `allOf` member of its that declares no type
   * included (see `description`). A level with neither falls through; an
   * explicit `null` is kept. Absent when no level gives one.
   */
  example?: unknown;
  /**
   * Every example value the document gives, in document order: the
   * parameter's `examples` map of Example Objects (each entry's `value`, with
   * `$ref`s resolved against `components.examples`), else — for a parameter
   * declared with `content` — the same map on the Media Type Object its
   * schema was read from, else the JSON Schema `examples` list on the
   * parameter's schema, else the list on the component schema its `$ref`
   * points at, or on an `allOf` member of that component that declares no
   * type (see `description`). Present only when at least one value exists.
   */
  examples?: unknown[];
  style?: 'form' | 'simple' | 'label' | 'matrix' | 'spaceDelimited' | 'pipeDelimited' | 'deepObject';
  explode?: boolean;
  /** Whether reserved characters may be sent unescaped in a query value. Defaults to false. */
  allowReserved?: boolean;
  /**
   * The media type the parameter's value is serialized in: the `content`
   * key its schema was read from, as written (`application/json;
   * charset=utf-8`). Present exactly when the parameter is declared with
   * `content` and the map is read (see `type`) — a schema-less `text/plain`
   * entry included; absent for a `schema` parameter, and for a `content`
   * map none of whose media types is read, whose string value is sent as
   * written (`contentTypes` keeps that map's media types). An emitter that
   * serializes parameters by `style` and `explode` must instead serialize
   * such a value in this media type: JSON-encode an `application/json` or
   * `+json` value, send a `text/plain` value as text. `oagen diff` compares
   * it by essence — an unread map by the first of its `contentTypes` — and
   * reports a change as a `param-content-type-changed`, breaking unless both
   * sides are read from a JSON media type.
   */
  contentType?: string;
  /**
   * The media types the parameter's `content` map declares: its keys, in
   * document order and exactly as written. Present when the parameter is
   * declared with `content` and the map declares at least one media type,
   * whether or not one of them is read (`contentType` is the one that is),
   * as `Operation.requestBodyContentTypes` is for a request body; absent for
   * a `schema` parameter, a `schema` beside the map included. OpenAPI allows
   * the map one entry. For a map none of whose media types is read, this is
   * where the media type the document declares the value in is kept: the
   * value is typed as a string and sent as written, so an emitter has
   * nothing to encode. Only the keys of a map are listed: a `content` that
   * is no object (`content: "json"`, `['application/json']`) declares no
   * media type, so the parameter carries neither this nor `contentType` —
   * never the indexes of the string's characters or the array's elements
   * (#710).
   */
  contentTypes?: string[];
  /**
   * Validation keywords from the parameter's schema, read as a field's are
   * (`schemaConstraints`; #545 review): the schema's own conjoined with its
   * `allOf` members' and a nullable wrapper's with its branch's, level by
   * level, so a keyword written beside an `allOf` member that writes it too
   * reads as the field and the type read it (`pattern: '^a'` beside `allOf:
   * [{ pattern: 'z$' }]` is `{ pattern: '^a' }` on all three, the schema's
   * own winning as `combineConstraints` keeps it; #587 review); for a `$ref`
   * to a primitive or array component, or to an alias of an enum component,
   * every entry's conjoined from the component outward, since no model
   * carries them (the alias's own above the enum's; #560). When the schema
   * is a `$ref` to a model or enum, the target's keywords are merged
   * underneath the parameter's own — the per-value fallback `default` and
   * `example` use — so a parameter can be read on its own without chasing
   * the target. Absent when neither declares any. Equal to the limits
   * `type` carries (under its nullable wrapper) whenever it can carry them
   * — a JSON Pointer `$ref` deeper into a component included, once the
   * pointer is settled (see `Field.constraints`) — while a `$ref` to a
   * model or enum keeps the parameter's own here alone (see `Constraints`).
   */
  constraints?: Constraints;
}

/** Type reference — the core type system of the IR */
export type TypeRef = PrimitiveType | ArrayType | ModelRef | EnumRef | UnionType | NullableType | LiteralType | MapType;

export interface PrimitiveType {
  kind: 'primitive';
  type: 'string' | 'integer' | 'number' | 'boolean' | 'unknown';
  /**
   * The schema's `format`, as the document writes it (`date-time`, `uuid`,
   * `int64`, …) and never checked against `type`. Read wherever the
   * value's limits are read (see `constraints`; #745): beside the `type`,
   * in an `allOf` member that only annotates or limits the schema, beside
   * an `allOf` or a nullable `oneOf`/`anyOf` wrapper, and beside a `$ref`
   * to a primitive component or in a member beside one, so `{ allOf: [{
   * type: 'string' }, { format: 'date-time' }] }` and `{ $ref: Text,
   * format: 'date-time' }` over `Text: { type: 'string' }` carry
   * `date-time` as `{ type: 'string', format: 'date-time' }` does. The
   * format written nearest the type stands — beside the `type` first,
   * then a component's before the site that names it with a `$ref` — and
   * levels of one schema that write two different formats give none.
   * Absent on an `unknown`: a schema that writes a `format` and no `type`
   * declares no type.
   */
  format?: string;
  /**
   * The validation keywords of the schema this primitive was built from —
   * `pattern`, `minLength`, `minimum`, … — read as a field's are and
   * present only when it declares any (see `Constraints`; #545): a field's
   * own string, an array's items, a union's variant, a map's values and a
   * `$ref` to a primitive component (the component's own) alike, so
   * `items: { type: 'string', pattern: '^tag_' }` is readable from `items`.
   */
  constraints?: Constraints;
}

export interface ArrayType {
  kind: 'array';
  /** Type of each item after the prefix, or of every item for an ordinary array. */
  items: TypeRef;
  /** OAS 3.1 tuple positions, in order. Only minItems requires a position to be present. */
  prefixItems?: TypeRef[];
  /** A tuple with items: false admits no items beyond its prefix. Ignore items in this case. */
  closed?: true;
  /**
   * The validation keywords of the array schema itself — `minItems`,
   * `maxItems`, `uniqueItems`, … — read as a field's are and present only
   * when it declares any (see `Constraints`; #545). The items' own keywords
   * are on `items`, so a nested array carries each level's where it sits:
   * `{ type: 'array', minItems: 1, items: { type: 'array', uniqueItems:
   * true, items: { type: 'string', pattern } } }` is `{ minItems: 1 }`
   * here, `{ uniqueItems: true }` on `items` and `{ pattern }` on its items.
   */
  constraints?: Constraints;
}

/** Compare tuple positions in order, leaving the tail and the array's own limits to the caller. */
export function sameArrayPrefix(a: ArrayType, b: ArrayType, same: (left: TypeRef, right: TypeRef) => boolean): boolean {
  const left = a.prefixItems ?? [];
  const right = b.prefixItems ?? [];
  return a.closed === b.closed && left.length === right.length && left.every((item, i) => same(item, right[i]));
}

/** Transform each position and the tail, preserving identity when no child changes. */
export function mapArrayChildren(ref: ArrayType, transform: (child: TypeRef) => TypeRef): ArrayType {
  const prefixItems = ref.prefixItems?.map((item) => transform(item));
  const items = transform(ref.items);
  if (items === ref.items && !prefixItems?.some((item, i) => item !== ref.prefixItems?.[i])) return ref;
  return { ...ref, items, ...(prefixItems && { prefixItems }) };
}

export interface ModelRef {
  kind: 'model';
  name: string;
}

export interface EnumRef {
  kind: 'enum';
  name: string;
  values?: (string | number)[];
}

/**
 * A schema that admits one string, number or boolean, typed as that value:
 * a `const`, or an `enum:` list of the value alone — the OAS 3.0 spelling
 * of a `const` — read alike, the value kept as the document writes it, so
 * `{ type: 'boolean', enum: [true] }` is `{ kind: 'literal', value: true }`
 * as `{ type: 'boolean', const: true }` is, not the string `'true'` (#667).
 * A one-value list of anything else is typed as its `const` is too: `null`
 * is `nullable<unknown>`, an array an array of `unknown`, an object a map
 * of `unknown`.
 */
export interface LiteralType {
  kind: 'literal';
  value: string | number | boolean | null;
  /** The validation keywords written beside the `const` or single-member `enum`, read as a field's are and present only when it declares any (see `Constraints`; #545). */
  constraints?: Constraints;
}

export interface UnionType {
  kind: 'union';
  /**
   * The variants, in the document's order: a `oneOf`/`anyOf`'s non-null
   * variants, or — for an OAS 3.1 type list naming several types (`type:
   * ['object', 'string']`) — one per non-null type in the list's order,
   * each the schema read as that type alone: keeping the keywords that
   * apply to an instance of it (`properties` for the object, `items` for
   * an array, `format` and `pattern` for a string; `const`, `enum` and a
   * composition for every type) and left out when the schema's
   * `allOf`/`oneOf`/`anyOf` admits no instance of it (#616). `{ type:
   * ['object', 'string'], allOf: [{ $ref: Owner }] }` is `Owner | string`
   * when `Owner` declares `properties` and no `type`, and `Owner` alone —
   * no union — when `Owner` is `type: 'object'`, which no string
   * satisfies. Never one type twice: copies typed alike are one variant,
   * and a lone variant is the type itself. A `$ref` to a component written
   * as such a list is the same union (#730): `Tags: { type: ['array',
   * 'string'], items }` is `string[] | string`, and `Owner: { type:
   * ['object', 'string'], properties }` the model `Owner` beside `string`,
   * where the list written inline names the model from its site.
   */
  variants: TypeRef[];
  /**
   * When set, the union is discriminated on `property`, and `mapping` names
   * the variant each value selects. Resolved from the same sources, in the
   * same order, as a named union's (`Model.discriminator`), from the same
   * reading of the variants (#568): the spec's own `discriminator.mapping`,
   * each target as the document spelled it with a leading
   * `#/components/schemas/` stripped — an inline union's values are not IR
   * model names, unlike a named union's — except an entry whose target is a
   * pointer variant's schema, settled with the variant to the model's IR
   * name as a named union's is (#539); else, under the keyword, each
   * variant's const on the property paired with the model it is referenced
   * by, `{}` when any variant pins none or is unnamed; else, for a `oneOf`
   * without the keyword, the first property the first variant pins whose
   * values tell every variant apart. A `$ref` variant is named by its
   * component and its const read from it — through the component's `allOf`
   * members, a `$ref` member followed to the component it names, and
   * through a `$ref` on the property to a component pinning one value
   * (`Cat: { allOf: [{ $ref: CatBase }, …] }` pins what `CatBase` pins;
   * `kind: { $ref: HamsterKind }` pins what `HamsterKind` does) — the
   * declaration read as the type builder reads it, at every hop: a `$ref`
   * to its component, a nullable wrapper to its one variant, an `allOf`
   * read as one member to that member, then the string `const` written
   * there, or the one string its `enum:` list holds beside any `null` it
   * names, so `kind: { allOf: [{ const: 'cat' }] }`,
   * `kind: { allOf: [{ $ref: HamsterKind }], description }` and a `$ref`
   * to `RabbitKind: { allOf: [{ $ref: RabbitConst }] }` pin as `kind: {
   * const: … }` does, in OAS 3.0 and 3.1 alike (#607), and `kind: { type:
   * ['string', 'null'], enum: ['cat', null] }` pins `cat` as `kind: { type:
   * ['string', 'null'], const: 'cat' }` does, the field `nullable<"cat">`
   * in both (#678) — a
   * variant wrapping one model `$ref` through that reference, an inline
   * object variant by the model extracted for it, so `oneOf: [{ $ref: Cat },
   * { $ref: Dog }]` carries `{ cat: "Cat", dog: "Dog" }` on a field as it
   * does as a component. A `$ref` variant written as a JSON Pointer deeper
   * into a component (`$ref: '#/components/schemas/Shelter/properties/dog'`)
   * is named by the model the pointed schema is built as and its const read
   * from that schema, so `oneOf: [{ $ref: Cat }, { $ref:
   * Shelter/properties/dog }]` carries `{ cat: "Cat", dog: "ShelterDog" }`
   * with and without the keyword, as the same union with a `mapping:`
   * naming the pointer does (#682); a pointer that settles to no model
   * leaves its variant unnamed.
   * A request body union has the same discriminator. A derived mapping
   * names an inline variant by the model of the body
   * (`DogCreatePetRequest`). A body
   * that is a `oneOf` of inline objects under the keyword, each pinning the
   * property by the same reading, is folded into one object instead.
   * A variant that carries `x-public-client: true` stops that fold: the
   * body is then this union, and the model of the variant has the mark.
   */
  discriminator?: { property: string; mapping: Record<string, string> };
  /** Which OAS composition keyword produced this union. Emitters can use this to
   *  distinguish inheritance (allOf) from exclusive union (oneOf) from open union (anyOf). */
  compositionKind?: 'allOf' | 'oneOf' | 'anyOf';
  /**
   * The validation keywords of the union schema itself — written beside
   * its `oneOf`/`anyOf`, or on a type list's schema — read as a field's are
   * and present only when it declares any (see `Constraints`; #545). Each
   * `oneOf`/`anyOf` variant carries its own, so `anyOf: [{ type: 'string',
   * pattern: '^pet_' }, { type: 'string' }]` has `{ pattern: '^pet_' }` on
   * its first variant and nothing here, while `{ anyOf: [...], maxLength:
   * 10 }` has `{ maxLength: 10 }` here. A type list's variants carry none:
   * `{ type: ['string', 'integer'], maxLength: 20, minimum: 1 }` has both
   * here, to read for whichever type the value takes, and so has `{ type:
   * ['string', 'integer'], allOf: [{ maxLength: 20, minimum: 1 }] }` — a
   * limit an `allOf` member writes, at any depth, is the list's (#711).
   */
  constraints?: Constraints;
}

/**
 * A type that admits `null` beside `inner`. Carries no `constraints` of its
 * own: a nullable wrapper's validation keywords are the value's, conjoined
 * onto `inner` as a field's conjoin through the wrapper (see `Constraints`).
 */
export interface NullableType {
  kind: 'nullable';
  inner: TypeRef;
}

export interface MapType {
  kind: 'map';
  valueType: TypeRef;
  keyType?: TypeRef;
  /**
   * The validation keywords of the map's object schema itself —
   * `minProperties`, `maxProperties`, `dependentRequired` — read as a
   * field's are and present only when it declares any (see `Constraints`;
   * #545). The values' own keywords are on `valueType`.
   */
  constraints?: Constraints;
}

/**
 * A generic type parameter on a model.
 * Example: `DirectoryUser<TCustomAttributes = Record<string, unknown>>`
 * → `{ name: 'TCustomAttributes', default: { kind: 'map', valueType: { kind: 'primitive', type: 'unknown' } } }`
 */
export interface TypeParam {
  name: string;
  /** Default type when the param is not specified. */
  default?: TypeRef;
}

/**
 * Model definition (maps to an SDK model/data class). Every
 * `components/schemas` entry becomes one, except an enum (`Enum`) and an
 * alias of one, an array component and a primitive component. An alias of
 * an enum component — a bare `$ref` to it, a nullable `oneOf`/`anyOf`
 * around that `$ref`, or an `allOf` read as the reference, alone or beside
 * members that only annotate it (`PetKind: { allOf: [{ $ref: Kind }, {
 * description }] }`) — becomes no model and no enum (#560): a `$ref` to it
 * resolves to the enum (`{ kind: 'enum' }`, under `nullable` when the alias
 * or the enum admits null), what the alias declares is read by a field that
 * names it with a bare `$ref` (`Field`), and the enum keeps its own on the
 * `Enum`. An alias is only a chain that ends at a `$ref` to an enum
 * component: a component that declares its enum inside a lone `allOf`
 * member (`Kind: { allOf: [{ type: 'string', enum }], description }`) or
 * inside a nullable `oneOf`/`anyOf` wrapper (`Kind: { oneOf: [{ allOf: [{
 * type: 'string', enum }] }, { type: 'null' }] }`, `Color: { oneOf: [{
 * type: 'string', enum }, { type: 'null' }] }`; #606) is the enum `Kind`
 * or `Color` itself, nullable for the wrapper, never an alias and never a
 * model. An array component — a schema
 * that is an array and declares `items` (a nullable `oneOf`/`anyOf` around
 * one included), or an alias of one (a bare `$ref`, a nullable
 * `oneOf`/`anyOf` around a `$ref`, or an `allOf` of a `$ref` and limits)
 * — becomes no model at all: a `$ref` to it resolves to the array it
 * declares (`{ kind: 'array' }`, under `nullable` when the component admits
 * null), and what its items reference is extracted under `<Component>Item…`.
 * So does a component whose OAS 3.1 type list names other types beside
 * `array`, none of them `object` (`Tags: { type: ['array', 'string'], items
 * }`): a `$ref` to it resolves to the union of the array and those types
 * (`{ kind: 'union' }`, `string[] | string`), as the same schema written
 * inline is typed (#730: it was a fieldless model).
 * A primitive component — a `string`, `integer`, `number` or `boolean`
 * schema, a `const` of any value, a type list of such primitives
 * (`['string', 'integer']`) or a schema that declares no type at all (`{
 * description: 'Any value.' }`, `{}`, and the same inside an `allOf` whose
 * members each declare none: `{ allOf: [{ description }] }`), nullable in
 * any spelling, or an alias of one — becomes no model either: a `$ref` to
 * it resolves to what it declares, as the same schema written inline is
 * typed — the primitive
 * (`{ kind: 'primitive' }` with its `format`), the literal (`{ kind:
 * 'literal' }`), the union of primitives (`{ kind: 'union' }`) or `unknown`
 * (`{ kind: 'primitive', type: 'unknown' }`), under `nullable` when the
 * component admits null (#512, #569). What either component and its
 * aliases declare beside the items or the type — text, link, flags,
 * limits, `default`, `x-*` keys — is read by a field that names it with a
 * bare `$ref` (`Field`). A component that is only a `$ref` to a component
 * that becomes a model — `CatAlias: { $ref: Cat }`, with or without
 * `description`, `deprecated`, `externalDocs`, limits or `x-*` keys beside
 * the `$ref`, which are the alias's own — is a model of its own carrying
 * `Cat`'s fields, `required` and discriminator, exactly as `CatAlias: {
 * allOf: [{ $ref: Cat }] }` is, through a chain of such aliases (nothing
 * else an alias writes beside its `$ref` — `properties`, `required`, an
 * `allOf`, a union, a `discriminator` — is read, at any hop, as nothing
 * but annotations is read beside a `$ref` to a schema that says what an
 * instance is; only the `allOf` spelling composes them) and into a
 * component that itself composes; a `$ref` to it resolves to the alias
 * (`{ kind: 'model', name: 'CatAlias' }`), never to `Cat`, at every site,
 * and as a union variant it pins what `Cat` pins (#618: it was a model with
 * no fields). A component that is a `$ref` to a component that only
 * annotates, with a keyword beside the `$ref` that says what an instance
 * is, is no alias in an OAS 3.1 document: it is the schema `{ ...K, allOf:
 * [{ $ref }] }` is (`Stamp: { $ref: When, type: 'string' }` a primitive
 * component, `Shape: { $ref: When, type: 'object', properties }` the model
 * `Shape`), where it was an alias of the annotating component, typed
 * `unknown` (workos/oagen#790); in an OAS 3.0 document nothing beside a
 * `$ref` is read, and it is the alias. A chain of bare `$ref`s that returns to itself names nothing:
 * each such component is a model with no fields, reported once. A component
 * whose OAS 3.1 type list names `object` beside other types (`Owner: {
 * type: ['object', 'string'], properties }`) is the model the object is,
 * built as `type: 'object'` in the list's place builds it, and admits the
 * other types on each reference: a `$ref` to it resolves to the model in a
 * union with them (`{ kind: 'union' }`, `Owner | string`, under `nullable`
 * when the list names `null`), and a `$ref` to an alias of it to the
 * alias's model in that union (#730: every `$ref` was the model alone). The inline
 * schemas the parser materializes — request bodies,
 * responses, union variants, nested objects, array items, map values — are
 * models too.
 */
export interface Model {
  name: string;
  /**
   * The schema's own `description`; for a model built from an `allOf` — a
   * component's, or an inline merge — the wrapper layer's: the schema's
   * own, else the first `allOf` member's that declares no type (`allOf:
   * [{ $ref: Base }, { properties: { name } }, { description: 'An owner.'
   * }]`; #555 review). A typing member's text stays on that member, a
   * `$ref` member's on its component. A shared error body
   * (`collapseErrorBodies`) stands for several inline schemas: it carries
   * the text every body folded onto it wrote, and none when two wrote
   * different texts or one wrote none (#666).
   */
  description?: string;
  /**
   * The schema's `externalDocs`, when it declares a usable one; for an
   * `allOf` model, the wrapper layer's, as `description` is; for a shared
   * error body, the link every body folded onto it wrote — the same `url`
   * and the same `description` — settled apart from the text (#666).
   */
  externalDocs?: ExternalDocs;
  /**
   * Present, and `true`, when the schema this model was built from says
   * `deprecated: true` — a component, a discriminated-union variant, or an
   * inline request body, response or field object. Only that schema's own
   * top-level keyword counts, read as `Field.deprecated` is: a nullable
   * branch's flag is not read, nor an `allOf` member's that declares a type
   * (a `$ref` member's stays on the referenced model) — one that declares
   * none, `{ deprecated: true }` beside the members, is part of the wrapper
   * and deprecates the model (#555 review) — and a folded `<Name>Json`
   * model's flag does not deprecate the `<Name>` it collapses into. Absent
   * otherwise. An inline
   * schema that shares the name of a model the document declares has no
   * model of its own: a deprecated schema identical to a live component
   * keeps its flag on the `Field`, `Parameter`, `ResponseHeader` or envelope
   * field that wrote it, and a site with no node of its own carries none — a
   * request body or response, an array's items, a `oneOf` variant, a webhook
   * payload variant, an error or secondary body — so deprecating only the
   * items of `Pet.owners` beside a live component of their shape leaves no
   * trace in the IR, as it leaves none when two inline copies fold. An
   * inline schema named like a deprecated component shares nothing with it,
   * whatever its flag: it keeps a model of its own, qualified by its site
   * (`GetLegacyWidgetWidget` beside a deprecated `Widget`), which carries
   * the schema's flag, so deprecating the schema flips this flag on that
   * model and renames nothing (#441).
   */
  deprecated?: boolean;
  /**
   * The model's fields. A component's `additionalProperties` schema, when it
   * declares values (an object with a keyword; not `true`, `{}` or `false`),
   * is the last field, named `additionalProperties` and typed `map`: a
   * catch-all beside the named properties, or the whole model of a component
   * that declares no `properties` (`Keys: { type: object,
   * additionalProperties: { $ref: Key } }` is `Keys { additionalProperties:
   * map<Key> }`; a `$ref` to such a component stays a reference to the
   * model). An emitter reads that field as the keys no named field claims,
   * never as a property named `additionalProperties` on the wire. The field
   * has a doc text of its own, which tells it from a property that the
   * document names `additionalProperties` (`isCatchAllField` in
   * `ir/body-field.ts`).
   *
   * The values of that field are typed as the values of a map property
   * are, and each inline schema among them that gets a name is a model of
   * the spec (#863): `Palette: { type: object, additionalProperties: {
   * type: object, properties: { color } } }` is `Palette {
   * additionalProperties: map<PaletteAdditionalProperty> }` with the model
   * `PaletteAdditionalProperty { color }`. When a property of the
   * component mints that name for a different shape, the values take the
   * name `<Component>AdditionalPropertiesValue`.
   *
   * The model of an inline object has the field of its own
   * `additionalProperties` too, and an alias or an `allOf` of one `$ref`
   * has the field of the component that it names (#918).
   *
   * An `allOf` component has the field if it or any member declares the
   * values. This includes the component that a `$ref` member names. The
   * parser combines two declarations as it combines the values of two maps
   * (#931).
   */
  fields: Field[];
  /**
   * The components the `allOf` a model is built from names, one `{ kind:
   * 'model' }` reference per `$ref` member, in document order, each once
   * — for a component composed with `allOf` and, by the same rules, for
   * an `allOf` written inline (#755): a field, a request body, a response
   * body of every kind (primary, a further success code's, a secondary
   * media type's, error, `default`, range), array items, map values, a
   * union's variant, a parameter's or a header's schema, a webhook or
   * callback payload, an `allOf` nested in another.
   * `Pet: { allOf: [{ $ref: Animal }], properties: { nickname } }` has
   * `bases: [Animal]`, `allOf: [{ $ref: Animal }, { $ref: Owned }]` has
   * `[Animal, Owned]`; and `getPet`'s `400` body `allOf: [{ $ref:
   * PetError }, { $ref: Retryable }, { type: 'object', properties: { code }
   * }]` is `GetPetError400` with `bases: [PetError, Retryable]`, `message`
   * carrying `inheritedFrom: PetError` and `retryAfter` `inheritedFrom:
   * Retryable`, as the component `BadRequestError` written with that
   * `allOf` is — so an emitter may write `interface GetPetError400 extends
   * PetError, Retryable { code?: string }`, or a class that extends the
   * first base and implements the others, where an error class written
   * for the inline body was no `PetError`. Each model names only its direct bases: with
   * `Animal: { allOf: [{ $ref: Living }], … }`, `Animal.bases` is
   * `[Living]` and `Pet.bases` stays `[Animal]`, since `Animal` already
   * covers `Living`. A member names the component its reference resolves
   * to, as the inline merge records a property's origin
   * (`mergeAllOfMembers`): a bare alias (`Hop: { $ref: Animal }`) is read
   * as `allOf: [{ $ref: Animal }]`, a model of its own (#618), so it is the
   * base and `Animal` is its own base in turn, as an `allOf` component
   * (`Hop: { allOf: [{ $ref: Animal }] }`) is; a nullable alias (`Alias: {
   * oneOf: [{ $ref: Animal }, { type: 'null' }] }`) declares nothing of its
   * own, so the base is `Animal`. A `$ref` member
   * naming an enum, array or primitive component — which builds no model
   * and contributes nothing to the fields — is no base. A `$ref` member
   * whose component an earlier member's chain already read declares
   * nothing more but is a direct base all the same: `allOf: [{ $ref:
   * Animal }, { $ref: Living }]` over `Animal: { allOf: [{ $ref: Living }]
   * }` has `[Animal, Living]`, and `[Living, Animal]` the other way
   * round, the fields it carries naming the first member that declares
   * them; the same `$ref` twice is one base, a component naming
   * itself, or an alias of itself, is no base of its own, and two bases a
   * rename sends to one name (`Bar` beside a `BarJson` folded onto it)
   * are one, the first kept (`renameModelRefs`). A `…Json`
   * component folded onto its base carries its bases with its fields,
   * less one whose own chain reaches the folded model, which would close
   * a cycle (see `collapseJsonSuffixModels`); and the parser's last pass
   * (`settleBases`) settles both keys against the models as they end: no
   * model's chain of bases reaches itself — a base that does, in a cyclic
   * document or once a fold collapsed it onto a kept model of the same
   * shape, is dropped — and a base stays a base only while every field
   * it ends with is on the model as the same field, the base's
   * declaration and not another's (every key; the type as its final
   * shape, an inline model built under either model as it ends and an
   * inline enum by its values), or as a declaration of the model's own
   * that fits it (#681): one that admits no value the base's does not —
   * the field required wherever the base requires it; its type the
   * base's or within it (a pinned value or an enum under an enum that
   * lists its values or under their primitive, `integer` under `number`,
   * a non-nullable type under a nullable one, a union when every variant
   * fits and a type under a union when it fits one variant, a map by
   * its values, an array of the same items, a model under a model it
   * carries every field of, anything under an untyped schema); its
   * limits at least as tight
   * — its text, flags, default, examples and extensions being its own to
   * override, and whatever the IR cannot tell (a `format` under none,
   * an enum's values under a `pattern` it does not repeat) being no fit.
   * So the model is its own
   * fields plus its bases', `interface Pet extends Animal { … }`
   * compiles, and that spelling and an intersection type every field as
   * `fields` does: `Pet: { allOf: [{ $ref: Animal }], properties: {
   * species: { type: 'string' } } }` over `Animal { name?: string,
   * species?: enum [cat, dog] }` has no `bases` and `name` its own, where
   * `species: { const: 'cat' }` keeps `Animal`. A field typed by a named
   * union of one variant (`NullableTagOutput: { anyOf: [{ $ref:
   * TagOutput }, { type: 'null' }] }`) is read through that variant
   * (#793): it keeps the base that the type-list spelling of the
   * component keeps. A union component of one variant has no `fields`
   * of its own when its variant is a `$ref`, so an emitter writes it
   * from `variants`. Written from its empty `fields`, the kept base
   * does not compile. The fit is read by the
   * values a type admits, as those two spellings are typed, and is
   * checked for no other (#713): a parent class in a language whose
   * member types are nominal (Java, C#, Kotlin, Swift, PHP) takes an
   * override only with the member's own type, or with a subtype of it
   * where the language has covariant overrides, and `weight: { type:
   * 'integer' }` over `Animal { weight?: number }` keeps `Animal`, as an
   * enum or a pinned value over a `string` does, though a getter
   * returning `Long` cannot override one returning `Double` and an enum
   * is no `String`. Such a field is not marked — like one the model
   * adds, it carries no `inheritedFrom` — so an emitter that writes a
   * parent class looks up each field without `inheritedFrom` by `name`
   * among the `fields` of each base's model (complete, so what the base
   * inherits in turn is among them), compares the two as its language
   * types them and, where the override would be rejected, either leaves
   * that base out for the model, writing the fields whose
   * `inheritedFrom` names it as an emitter that reads neither key does,
   * or types the member as the base does — the base's declaration admits
   * every value the model's does — and gives up what the model's narrows
   * (the tighter type, a nested model's further fields). Two bases
   * declaring one
   * property differently (`Tagged.tag: string` beside `Kinded.tag: enum
   * [cat, dog]`) keep only those whose declaration the model's field is,
   * or fits — `Tagged` alone, with or without `required: [tag]` on the
   * model — the others' fields the model's own, and a fold that loosens
   * a base, or a model nested under it, after the model took its fields
   * drops that base. A field carries `inheritedFrom` only while its base
   * stays. A `$ref` member naming a named union — flattened into
   * the fields or dispatched, as the union's own model reads it — is a
   * base like any other model, and one of its variants to an emitter
   * that writes the union: it stays only while one variant agrees with
   * the model on every field the two share (the same field, or a
   * declaration of the model's own that fits it) and every such field is
   * agreed by a variant that declares it, so restating one variant's
   * pinned, required `kind` keeps it and `properties: { kind: { type:
   * 'string' } }` over variants that pin `kind` drops it; a named union
   * with no variant is no base. Present exactly when at least one base is
   * named, on a model built from a component schema (a dispatcher
   * included) and on one built from an inline `allOf` (#755); never on a
   * dispatcher's variant models. An inline schema that shares the name and
   * shape of a model the document declares, or of another inline schema,
   * has no model of its own: the model kept names its own bases, as it
   * keeps its own text. The error-body fold (`collapseErrorBodies`) reads
   * the bases as shape: two error bodies fold onto one shared model only
   * when they name the same bases in the same order, and the shared model
   * names them — `allOf: [{ $ref: PetError }, { properties: { code } }]`
   * beside a plain `{ message, code? }` is `GetPetError400`, with its base,
   * beside `ErrorBody`.
   * `fields` stays complete, the inherited fields included, in the order
   * the members are read, so an emitter that reads neither this key nor
   * `Field.inheritedFrom` sees the model it always saw; one that reads
   * them may write `Pet` as `Animal & { nickname?: string }` or `interface
   * Pet extends Animal` (see `Field.inheritedFrom`). Provenance, not
   * shape: two models that differ only here are one shape to the differ
   * and to the parser's fingerprints, and `collectModelTypeRefs` leaves
   * the references out, while `renameModelRefs` repoints them,
   * `validateModelRefs` checks them and reachability for emission
   * (`collectReferencedNames`) chases them, so the base of an emitted
   * model is emitted; `collectFieldDependencies` does not list them — an
   * emitter that writes `extends` imports the base itself.
   */
  bases?: TypeRef[];
  /** Generic type parameters. Empty/undefined for non-generic models. */
  typeParams?: TypeParam[];
  /**
   * Set when the model is a named union: a component schema that is itself a
   * `oneOf`/`anyOf` with no `properties` of its own. One TypeRef per non-null
   * variant, in document order, built exactly as an inline union's are: a
   * `$ref` variant is a `model`/`enum` ref, an inline object variant is a ref
   * to a model extracted for it (named from this model with the inline
   * variant rules, never this model's own name), a primitive stays a
   * primitive. A `type: 'null'` variant is dropped, as an inline union lifts
   * it into a `nullable` wrapper; a Model has no such wrapper. `fields` keeps
   * the optional merge of the inline variants' properties it always had, so
   * an emitter that does not read `variants` sees the same model as before.
   */
  variants?: TypeRef[];
  /** Which composition keyword produced `variants`. Present exactly when `variants` is. */
  compositionKind?: 'oneOf' | 'anyOf';
  /**
   * A parent with named `allOf` children retains its own fields and uses
   * this mapping for dispatch. Explicit values override the implicit raw
   * component keys. The children are not validation variants of the parent.
   *
   * Otherwise, this model is a discriminated union — over its `variants` (a
   * named `oneOf`/`anyOf` with a `discriminator:` keyword or a const-pinned
   * property shared by every variant, a `$ref` variant's read from its
   * component as `UnionType.discriminator` reads it) or over allOf+oneOf variants (where
   * `variants` is absent and the mapping alone names them: the union a
   * composed component carries, as an `allOf` member — a direct one, or one
   * of an inline `allOf` among the members, at any depth, which is part of
   * the `allOf` it sits in: `Pet: { allOf: [{ $ref: Animal }, { allOf: [{
   * oneOf: [...] }] }] }` dispatches as `Pet: { allOf: [{ $ref: Animal }, {
   * oneOf: [...] }] }` does (#714) — beside the `allOf`
   * or beside the component's own `properties`, whose every variant pins
   * one property to a distinct const — a `$ref` variant's read from its
   * component — or that the document declares a `discriminator:` for, on
   * the union, on an inline `allOf` around it or on the component itself;
   * a component that composes several unions dispatches by one, the union
   * whose variants the keyword's `mapping` names, and carries every other
   * union's variants' properties as optional fields, #718). A component
   * composed with `allOf` that a `$ref` member names keeps the union for
   * its own model. Emitters should generate a
   * dispatcher (factory) instead of a regular dataclass. The `property`
   * field is the discriminator key (e.g. "event"), and `mapping` maps each
   * discriminator value to the concrete variant model name (an IR model
   * name, after `schemaNameTransform`): an inline variant's model, built
   * for it and named from the const it pins (`PetCat`), or a `$ref`
   * variant's component (`{ cat: "Cat", dog: "Dog" }`), which stands for
   * it (#398) — for a `$ref` variant written as a JSON Pointer deeper into
   * a component, the model the pointed schema is built as (`{ cat: "Cat",
   * dog: "ShelterDog" }` for `$ref:
   * '#/components/schemas/Shelter/properties/dog'`; #682). The const is read as `UnionType.discriminator` reads one —
   * through a `$ref`, a nullable wrapper and an `allOf` read as one member,
   * at every hop — for the value and the variant's name alike, so `kind:
   * { allOf: [{ const: 'cat' }] }` dispatches to `PetCat` as `kind: {
   * const: 'cat' }` does (#607).
   */
  discriminator?: {
    property: string;
    mapping: Record<string, string>;
    /** Dispatches to named allOf descendants and explicitly mapped components. */
    allOfParent?: true;
  };
  /**
   * Validation keywords declared on the model's own schema — for an object
   * schema, `minProperties`, `maxProperties` and `dependentRequired`. Absent
   * when the schema declares none.
   */
  constraints?: Constraints;
  /**
   * The `x-*` keys of the schema the model was built from (see
   * `Extensions`), less `x-enum-descriptions` / `x-enumDescriptions`: a
   * component's own, or the inline schema's — a request body, a response,
   * a `oneOf` variant, an object nested in a field, array items, an
   * `allOf` wrapper's (a member's keys stay on that member, a `$ref`
   * member's on its component). A nullable `oneOf`/`anyOf` or single-member
   * `allOf` wrapper the parser collapses carries its keys onto the model
   * built from its branch, the wrapper's value winning for a key both
   * declare, as its link rides onto it. Present only when at least one key
   * remains. Not shape: an inline schema that differs from a model only
   * here shares that model, which keeps its own keys.
   */
  extensions?: Extensions;
}

export interface Field {
  name: string;
  /**
   * Optional domain-facing name override. When set, emitters derive the
   * domain-side identifier (in their own casing) from this instead of `name`,
   * while serialization still uses `name` for the wire key. Lets an SDK expose
   * a wire field under a friendlier name (e.g. `connection_type` → `type`)
   * without changing the API contract. Set via the `fieldHints` config and
   * honored by any emitter that reads it.
   */
  domainName?: string;
  type: TypeRef;
  required: boolean;
  /**
   * The direct base — an entry of `Model.bases` — this field is taken from
   * unchanged, as a `{ kind: 'model' }` reference; absent when the model
   * declares the field itself, or when a declaration of its own — written
   * beside the `allOf` or in an inline member, before or after the `$ref`
   * — changes what the base declares, by any key: its type, its
   * `description`, a `nullable` or `deprecated` flip, or its `required`
   * (the model requiring a field the base leaves optional). A declaration
   * the merge sets aside — a later typing one, which the first typing
   * declaration outranks (`declareProperty`) — changes nothing, and the
   * field stays the base's. `Pet: { allOf: [{ $ref: Animal }], required:
   * [name], properties: { name: { type: 'string', enum: [rex, max] },
   * nickname } }` over `Animal { name?, species? }` carries `name` and
   * `nickname` without it and `species` with `inheritedFrom: Animal`, so
   * an emitter can write `Pet` as `Animal & { name: PetName; nickname?:
   * string }`; `Pet: { allOf: [{ $ref: Animal }], required: [species] }`
   * carries `species` without it. A field a base inherits in turn names
   * the direct base: with `Animal: { allOf: [{ $ref: Living }] }`,
   * `Living`'s `born` is on `Pet` with `inheritedFrom: Animal`. A field
   * a base's flattened `oneOf`/`anyOf` variants declare is the model's own
   * (optional on both, with no origin), as a field the model's own
   * variants declare is. Unchanged means as the document declares it: the
   * field's `type` is still built under this model's name, so an inline
   * object `Animal.meta` declares is `AnimalMeta` on `Animal` and
   * `PetMeta` on `Pet` — the same shape — with `inheritedFrom: Animal`.
   * On the model of an inline `allOf` it is built under that model's
   * name too where the `allOf` is itself the body of an exact `2xx`
   * status code — the body `Operation.response` or a `successResponses`
   * entry's `type` is read from, written inline or in a
   * `components/responses` entry: `listPets` answering `200` with
   * `allOf: [{ $ref: Animal }, { properties: { nickname } }]` and `202`
   * with `allOf: [{ $ref: Animal }, { properties: { accepted } }]` has
   * `ListPetsResponse.meta: ListPetsResponseMeta` and
   * `ListPetsResponse202.meta: ListPetsResponse202Meta`. On every other
   * model built from an inline `allOf` it is the base's own `AnimalMeta`,
   * the merge copying the component's field: a range's (`2XX`, `3XX`) or
   * `default`'s body, the body of a `3xx` or an error status code, a
   * second media type's, a `2xx` body that only reaches the `allOf`
   * through a `null` variant or a union's, array items, a field
   * (`HolderPet.meta`), a request body, a parameter, a header, a webhook
   * or callback payload. `inheritedFrom: Animal` either way.
   * A field without it is the model's to write, whether the model adds
   * it or declares it over a base's field of that name — the two are
   * told apart only by the base's `fields`, and a parent class has to
   * compare such a field with the base's (see `Model.bases`).
   * Only on a field of a model that carries `bases`. Provenance, not
   * shape: two fields that differ only here are one shape to the differ
   * and to the fingerprints; `renameModelRefs` repoints it and
   * `validateModelRefs` checks it.
   */
  inheritedFrom?: TypeRef;
  /**
   * The field schema's own `description`; for a bare `$ref` to an array or
   * primitive component — which names no model to carry the component's
   * text — the nearest the reference passes on its way to the array or
   * primitive (an alias's own, else the component's), as `example` falls
   * back to it. A `$ref` to a model, named union or enum leaves the text on
   * it; a bare `$ref` to an alias of an enum component reads the nearest
   * alias's own — an `allOf` member of its that declares no type included —
   * and leaves the enum's on the enum (#560). Under a wrapper — a nullable
   * one, an `allOf` read as the reference
   * (`{ allOf: [{ $ref: PetId }, { description }] }`) — the field documents
   * itself: the wrapper's text or a member's written beside the `$ref`,
   * never the component's; the same holds for every annotation, flag, default
   * and key below, while `constraints` conjoin through a wrapper. An `allOf`
   * member that declares no type — `{ description }`, `{ deprecated: true }`,
   * `{ readOnly: true }`, `{ maxLength: 3 }`, `{ 'x-internal': true }` — is
   * part of the field's schema, whatever the other members: beside a `$ref`
   * (`{ allOf: [{ $ref: Kind }, { description }] }` is `Kind` with that
   * text on the field), beside the one member that types the schema
   * (`{ allOf: [{ type: 'string', enum: [...] }, { description }] }` is the
   * enum, read as `{ allOf: [{ type: 'string', enum: [...] }], description }`
   * is; #555) or beside a merge — the schema's own value first, then the
   * first such member's, for every keyword below.
   */
  description?: string;
  /**
   * The field schema's own `externalDocs`, when it declares a usable one —
   * read like `description`: for a `$ref` with an `externalDocs` sibling
   * (legal in OAS 3.1), the sibling's link, while the referenced model keeps
   * its own; a bare `$ref` yields none, unless it names an array or
   * primitive component, or an alias of an enum component, whose link the
   * field then carries. Absent otherwise. Documentation, not shape: two
   * fields that differ only here are one shape.
   */
  externalDocs?: ExternalDocs;
  /**
   * `true` when the field schema says `readOnly: true` — itself, or an
   * `allOf` member of its that declares no type (`allOf: [{ $ref: Kind },
   * { readOnly: true }]`; #555) — or when a bare `$ref` names an array or
   * primitive component that says so, or an alias of it, or of an enum
   * component, on the way (see `description`). `writeOnly` is read the same
   * way.
   */
  readOnly?: boolean;
  writeOnly?: boolean;
  /**
   * Present, and `true`, when the field schema says `deprecated: true` — a
   * keyword written beside a `$ref` included, and an `allOf` member that
   * declares no type (`allOf: [{ $ref: Kind }, { deprecated: true }]`; #555)
   * — or when a bare `$ref` names an array or primitive component that says
   * so, or an alias of it, or of an enum component (#560), on the way, since
   * no model carries that component's or alias's flag. The flag of a model,
   * named union or enum a `$ref` names stays on it.
   */
  deprecated?: boolean;
  /**
   * The field schema's own `default`, an explicit `null` included; for a
   * bare `$ref` to an array or primitive component that declares none, or to
   * an alias of an enum component, the nearest the reference passes (see
   * `description`).
   */
  default?: unknown;
  /**
   * A single illustrative value. The field schema's `example` when present,
   * otherwise the first entry of its `examples`; when the schema is a `$ref`
   * with neither, the same taken from the component it points at — for a
   * model or named union, from its own keys, else the first `allOf`
   * member's of its that declares no type (`Pet: { type: 'object',
   * properties, allOf: [{ example }] }` gives a field `{ $ref: Pet }` the
   * example `example` beside the `allOf` gives it; #679); for an
   * array or primitive component, from the nearest level the reference
   * passes on its way to the array or primitive (an alias's own, else the
   * component's), as `description` is read; for an alias of an enum
   * component, the aliases' own first, then the enum's. An explicit `null`
   * is kept. Absent when no level gives one.
   */
  example?: unknown;
  /**
   * Every example value the schema gives, in document order, from the JSON
   * Schema `examples` list (OAS 3.1 deprecates `example` in its favour) —
   * on the field schema, else on the component its `$ref` points at, an
   * array or primitive component's read like `example`: the nearest
   * non-empty list the reference passes on its way to the array, primitive
   * or enum. Present only when the list has at least one entry.
   */
  examples?: unknown[];
  /**
   * Validation keywords declared on the field's schema, including any
   * written beside a `$ref` (OpenAPI 3.1 allows siblings). A `$ref` to a
   * model, named union or enum adds none, since the referenced node carries
   * its own limits; a `$ref` to an array or primitive component, which
   * names no model, conjoins the component's limits and its aliases' with
   * the field's own (`{ $ref: Tags, maxItems: 3 }` beside `Tags`'s
   * `minItems: 1, maxItems: 5` is `{ minItems: 1, maxItems: 3 }`), and one
   * to an alias of an enum component conjoins the aliases' own, the enum's
   * staying on the enum (#560) — bare
   * or under a wrapper the type builder reads through, since the wire
   * enforces them either way and nothing else carries them: `{ allOf: [{
   * $ref: PetId }, { description }] }` beside `PetId`'s `pattern` carries
   * that `pattern`, as `{ allOf: [{ $ref: PetId }] }` and `oneOf: [{ $ref:
   * PetId }, { type: 'null' }]` do. A JSON Pointer `$ref` deeper into a
   * component (#539) conjoins the same way with the limits the schema it
   * lands on carries on its own type, once the pointer is settled
   * (`resolveSchemaPointers`; #545 review): `{ $ref: '#/components/schemas/
   * Owner/properties/code', maxLength: 3 }` to `{ type: 'string', pattern:
   * '^own_', maxLength: 8 }` is `{ maxLength: 3, pattern: '^own_' }`, and
   * the bare pointer `{ maxLength: 8, pattern: '^own_' }`; a pointer to a
   * property typed as a model or enum adds none, as a `$ref` to a model
   * does. Absent when no level declares any. Equal to the limits `type`
   * carries (under its nullable wrapper) whenever it can carry them — a
   * `$ref` to a model, named union or enum keeps the field's own here
   * alone — while the limits of an array's items, a union's variants or a
   * map's values are on those types only (see `Constraints`; #545).
   */
  constraints?: Constraints;
  /**
   * The field schema's own `x-*` keys (see `Extensions`), less
   * `x-enum-descriptions` / `x-enumDescriptions`, read like `constraints`:
   * keys written beside a `$ref` (legal in OAS 3.1) are the field's, a bare
   * `$ref` yields none — the referenced model, union or enum carries its
   * own — unless it names an array or primitive component, or an alias of
   * an enum component, whose keys and its aliases' the field then carries
   * under its own, the field's winning per key, as it carries that
   * component's `description`. A property
   * several `allOf` members always declare is typed by the first typing
   * declaration, keys included (a typeless one fills in what it leaves
   * unset); a property only variants declare carries exactly the keys
   * every declaration as written agrees on, value for value, whether or
   * not the declarations share one shape — in an inline `allOf` and under
   * a component (a bare `oneOf` component, a union member of a component
   * `allOf`) alike. Present only when at least one
   * key remains. Not shape: two fields that differ only here are one shape.
   */
  extensions?: Extensions;
}

/** Enum definition */
export interface Enum {
  name: string;
  /**
   * The enum schema's own `description`: a component enum's, as
   * `Model.description` is a component model's — the wrapper layer's over
   * the member's when the component declares its members inside an
   * `allOf` read as its one typing member (`Kind: { allOf: [{ type:
   * 'string', enum }], description }`), or the wrapper's over the branch's
   * when it declares them inside a nullable `oneOf`/`anyOf` wrapper
   * (`Kind: { oneOf: [{ allOf: [{ type: 'string', enum }, { description
   * }] }, { type: 'null' }] }`; #606), as its link, `deprecated`,
   * `default` and keys are read (`enumComponentDeclaration`) — or — for an
   * enum lifted
   * from an inline schema on a property, parameter, response header,
   * request or response body (primary, secondary-media-type, error or
   * fallback) or webhook parameter or payload, including array items,
   * `oneOf` variants and a `oneOf` of string consts collapsed into one enum
   * — the text of the schema that declares its members, read as its
   * `externalDocs` is: a nullable `oneOf`/`anyOf` or single-member `allOf`
   * wrapper the parser collapses gives its own text when it has content,
   * and the branch's own counts only when the wrapper has none. A
   * Parameter or Header Object's `description` is that parameter's or
   * header's, never the enum's. Present only when the text has
   * non-whitespace content, kept verbatim. When several inline schemas lift
   * to one name, the first lifted gives the text, as it gives the values and
   * the link, so the key is absent when that schema declared none even if a
   * later one does. Documentation, not shape: the differ does not report a
   * change to it, and two inline enums that differ only in it are one enum.
   */
  description?: string;
  values: EnumValue[];
  /** Spec-level default value (the value of `default:` on the schema). Optional. */
  default?: string | number;
  /**
   * The enum schema's `externalDocs`, when it declares a usable one: a
   * component enum's own, or — for an enum lifted from an inline schema on a
   * property, parameter or response header — that schema's. A nullable
   * wrapper the parser collapses carries its link onto the enum, as it does
   * onto a model; when several inline schemas lift to one name, the first
   * lifted gives the link, as it gives the values.
   */
  externalDocs?: ExternalDocs;
  /** Present, and `true`, when the component enum schema says `deprecated: true`; absent otherwise. */
  deprecated?: boolean;
  /**
   * The `x-*` keys of the schema that declares the members (see
   * `Extensions`), less `x-enum-descriptions` / `x-enumDescriptions`, which
   * the values' `description` is read from: a component enum's own, or —
   * for an enum lifted from an inline schema — that schema's, read as its
   * `description` and `externalDocs` are: a nullable `oneOf`/`anyOf` or
   * single-member `allOf` wrapper the parser collapses carries its keys
   * onto the branch, the wrapper's value winning for a key both declare.
   * The field the inline schema types carries the same keys when the enum
   * schema is the field's own schema; under such a collapsed wrapper the
   * field carries the wrapper's keys alone (see `Field.extensions`), and
   * the branch's stay on the enum. When several inline schemas lift to one
   * name, the first lifted gives the keys, as it gives the values. Present
   * only when at least one key remains. Not shape: two inline enums that
   * differ only here are one enum.
   */
  extensions?: Extensions;
}

/**
 * One member of an enum. An enum schema is an `enum:` list or a
 * `oneOf`/`anyOf` whose every non-null variant is a string `const` schema
 * (the OAS 3.1 spelling that documents values one by one); both give one
 * `EnumValue` per member, in document order.
 */
export interface EnumValue {
  /** UPPER_SNAKE_CASE form of `value`. */
  name: string;
  /** The value as written; a number stays a number. */
  value: string | number;
  /**
   * The value's own documentation: a `const` member's `description`, else
   * the entry for the value in the enum schema's `x-enum-descriptions` /
   * `x-enumDescriptions` extension. Present only when that text has
   * non-whitespace content; absent otherwise.
   */
  description?: string;
  /**
   * Present, and `true`, when the value's `const` member says
   * `deprecated: true`; absent otherwise. An `enum:` list has no per-value
   * keyword, so its values never carry it.
   */
  deprecated?: boolean;
}

/**
 * Exhaustive check helper for TypeRef switches.
 * If a new kind is added to TypeRef, any switch that doesn't handle it
 * will fail to compile because `never` won't accept the unhandled variant.
 *
 * Usage:
 *   switch (ref.kind) {
 *     case 'primitive': ...
 *     case 'array': ...
 *     // If you forget 'literal', TypeScript errors here:
 *     default: assertNever(ref);
 *   }
 */
export function assertNever(x: never): never {
  // Inline to avoid importing from ../errors.js (ir/ is layer 0, must not import upward)
  const kind = (x as TypeRef).kind;
  const err = new Error(
    `Unexpected TypeRef kind: ${kind}\nHint: If you added a new TypeRef variant, handle it in every switch/case that calls assertNever.`,
  );
  err.name = 'InternalError';
  throw err;
}

/**
 * The validation keywords `ref` carries (see `Constraints`; #545): its
 * `constraints` for a `primitive`, `literal`, `array`, `map` or `union`,
 * `undefined` for a `model` or `enum` reference, which carries none, and
 * for a `nullable` wrapper, whose `inner` carries the value's. The one
 * read for every kind, so a reader need not know which kinds carry them.
 */
export function typeRefConstraints(ref: TypeRef): Constraints | undefined {
  switch (ref.kind) {
    case 'primitive':
    case 'literal':
    case 'array':
    case 'map':
    case 'union':
      return ref.constraints;
    case 'model':
    case 'enum':
    case 'nullable':
      return undefined;
  }
  return assertNever(ref);
}

/**
 * Generic depth-first walker for TypeRef trees.
 * Handles recursion into array/nullable/union/map children and provides
 * an exhaustive `assertNever` check so callers don't need to repeat the
 * switch boilerplate.  Supply callbacks only for the leaf kinds you care about.
 */
export function walkTypeRef(
  ref: TypeRef,
  visitor: {
    model?: (ref: ModelRef) => void;
    enum?: (ref: EnumRef) => void;
    primitive?: (ref: PrimitiveType) => void;
    literal?: (ref: LiteralType) => void;
  },
): void {
  switch (ref.kind) {
    case 'model':
      visitor.model?.(ref);
      break;
    case 'enum':
      visitor.enum?.(ref);
      break;
    case 'array':
      for (const item of ref.prefixItems ?? []) walkTypeRef(item, visitor);
      if (!ref.closed) walkTypeRef(ref.items, visitor);
      break;
    case 'nullable':
      walkTypeRef(ref.inner, visitor);
      break;
    case 'union':
      for (const v of ref.variants) walkTypeRef(v, visitor);
      break;
    case 'map':
      if (ref.keyType) walkTypeRef(ref.keyType, visitor);
      walkTypeRef(ref.valueType, visitor);
      break;
    case 'literal':
      visitor.literal?.(ref);
      break;
    case 'primitive':
      visitor.primitive?.(ref);
      break;
    default:
      assertNever(ref);
  }
}

/**
 * Generic depth-first mapper for TypeRef trees.
 * Like walkTypeRef but returns a transformed value instead of void.
 * Handles recursion into array/nullable/union/map children, passing
 * already-mapped child values to the parent callback.
 */
export function mapTypeRef<T>(
  ref: TypeRef,
  mapper: {
    primitive: (ref: PrimitiveType) => T;
    array: (ref: ArrayType, mappedItems: T, mappedPrefixItems?: T[]) => T;
    model: (ref: ModelRef) => T;
    enum: (ref: EnumRef) => T;
    union: (ref: UnionType, mappedVariants: T[]) => T;
    nullable: (ref: NullableType, mappedInner: T) => T;
    literal: (ref: LiteralType) => T;
    map: (ref: MapType, mappedValue: T, mappedKey?: T) => T;
  },
): T {
  switch (ref.kind) {
    case 'primitive':
      return mapper.primitive(ref);
    case 'array':
      return mapper.array(
        ref,
        mapTypeRef(ref.items, mapper),
        ref.prefixItems?.map((item) => mapTypeRef(item, mapper)),
      );
    case 'model':
      return mapper.model(ref);
    case 'enum':
      return mapper.enum(ref);
    case 'union':
      return mapper.union(
        ref,
        ref.variants.map((v) => mapTypeRef(v, mapper)),
      );
    case 'nullable':
      return mapper.nullable(ref, mapTypeRef(ref.inner, mapper));
    case 'literal':
      return mapper.literal(ref);
    case 'map':
      return mapper.map(
        ref,
        mapTypeRef(ref.valueType, mapper),
        ref.keyType ? mapTypeRef(ref.keyType, mapper) : undefined,
      );
    default:
      return assertNever(ref);
  }
}

// --- IR traversal utilities ---

/**
 * Every TypeRef a model owns: each field's type, then each union variant
 * (`Model.variants`). Every pass that walks a model's type refs (reachability,
 * service assignment, ref rewriting and validation, dependency collection,
 * inline-enum promotion, fingerprinting) goes through this so a type reached
 * only through a named union's variant is treated the way a field type is.
 * A model's `bases` and its fields' `inheritedFrom` name the models it is
 * built on, not types it owns — provenance, not shape (#591) — and are left
 * out, so the fingerprints and the differ read a model with and without
 * them as one shape; `renameModelRefs`, `validateModelRefs` and
 * reachability for emission (`collectReferencedNames`) reach them on their
 * own.
 */
export function collectModelTypeRefs(model: Model): TypeRef[] {
  return [...model.fields.map((field) => field.type), ...(model.variants ?? [])];
}

/**
 * Rename the models a type refers to, in place: every `model` ref under
 * `ref` — at any depth of array, map, nullable and union wrapper — that
 * `renames` maps and `admit` accepts is pointed at the new name, and each
 * `discriminator.mapping` entry of a union follows the variant it belongs
 * to (`mappingEntriesByVariant`), so a mapping never keeps naming a model
 * that was renamed away and never moves off a variant that stayed: beside a
 * `$ref` to `Comp` (`kind: legacy`) an inline variant titled `Comp`
 * (`kind: new`) renamed to `ThingComp` leaves `{ legacy: 'Comp', new:
 * 'ThingComp' }`. Each reference is looked up once, so `{ A → B, B → C }`
 * moves `A` to `B`, never on to `C`. Without an `admit` every reference is
 * renamed, and so is every mapping target `renames` maps, those naming no
 * variant included: a document's own mapping may send a value to a model
 * that is not among the variants, and a fold that removes that model
 * (`FooJson` into `Foo`) must not leave the mapping naming it. Under an
 * `admit` — the parser's merge passes pass one that tells a reference minted
 * for an inline model from an explicit `$ref` to a same-named component —
 * only an entry a moved variant owns follows it, since a target has no
 * identity to admit. Returns whether any reference moved. Every rename site
 * — the merge passes, the shape registry,
 * the list-envelope pass, the Json fold — goes through this or
 * `renameModelRefs`, so every reference kind a rename can touch is rewritten
 * alike: a field's type, a union's variants and mapping, an operation's
 * bodies, pagination types, headers and secondary bodies, a webhook's
 * payload and parameters.
 */
export function renameTypeRefModels(
  ref: TypeRef,
  renames: ReadonlyMap<string, string>,
  admit?: (ref: ModelRef) => boolean,
): boolean {
  switch (ref.kind) {
    case 'model': {
      const renamed = renames.get(ref.name);
      if (renamed === undefined || (admit && !admit(ref))) return false;
      ref.name = renamed;
      return true;
    }
    case 'array': {
      let moved = renameTypeRefModels(ref.items, renames, admit);
      for (const item of ref.prefixItems ?? []) moved = renameTypeRefModels(item, renames, admit) || moved;
      return moved;
    }
    case 'nullable':
      return renameTypeRefModels(ref.inner, renames, admit);
    case 'map': {
      const key = ref.keyType ? renameTypeRefModels(ref.keyType, renames, admit) : false;
      const value = renameTypeRefModels(ref.valueType, renames, admit);
      return key || value;
    }
    case 'union':
      return renameVariants(ref.variants, ref.discriminator?.mapping, renames, admit);
    case 'enum':
    case 'literal':
    case 'primitive':
      return false;
    default:
      return assertNever(ref);
  }
}

/**
 * Rename the models `variants` refer to, each `mapping` entry following the
 * variant it belongs to. Returns whether any variant moved.
 */
function renameVariants(
  variants: TypeRef[],
  mapping: Record<string, string> | undefined,
  renames: ReadonlyMap<string, string>,
  admit: ((ref: ModelRef) => boolean) | undefined,
): boolean {
  // By name, every entry follows its target; under a filter, only an entry a
  // moved variant owns.
  const owned = mapping && admit ? mappingEntriesByVariant(variants, mapping) : undefined;
  let moved = false;
  variants.forEach((variant, index) => {
    if (!renameTypeRefModels(variant, renames, admit)) return;
    moved = true;
    const model = variantModel(variant);
    if (owned && model) for (const value of owned.get(index) ?? []) mapping![value] = model.name;
  });
  if (mapping && !admit) renameMappingTargets(mapping, renames);
  return moved;
}

/** The model a variant names — directly, or under its nullable wrapper — which its mapping entry targets; none for any other variant. */
function variantModel(variant: TypeRef): ModelRef | undefined {
  if (variant.kind === 'nullable') return variantModel(variant.inner);
  return variant.kind === 'model' ? variant : undefined;
}

/**
 * Which variant each `mapping` entry belongs to, by the variants' positions:
 * a name one variant carries owns every entry naming it (a document's own
 * mapping may send several values to one schema); a name several variants
 * carry — a `$ref` to a component beside an inline variant titled like it —
 * hands the j-th entry naming it to the j-th such variant, since the parser
 * derives one entry per discriminated variant in variant order. A variant's
 * model is read through its nullable wrapper. An entry naming no variant
 * belongs to none and stays as written.
 */
function mappingEntriesByVariant(variants: readonly TypeRef[], mapping: Record<string, string>): Map<number, string[]> {
  const indexesByName = new Map<string, number[]>();
  variants.forEach((variant, index) => {
    const model = variantModel(variant);
    if (model) indexesByName.set(model.name, [...(indexesByName.get(model.name) ?? []), index]);
  });
  const owned = new Map<number, string[]>();
  const handed = new Map<string, number>();
  for (const [value, target] of Object.entries(mapping)) {
    const indexes = indexesByName.get(target);
    if (!indexes) continue;
    let index = indexes[0]!;
    if (indexes.length > 1) {
      const j = handed.get(target) ?? 0;
      handed.set(target, j + 1);
      if (j >= indexes.length) continue;
      index = indexes[j]!;
    }
    owned.set(index, [...(owned.get(index) ?? []), value]);
  }
  return owned;
}

/** Point every target of `mapping` that `renames` maps at the new name: a rename by name, which reaches an entry naming no variant too. */
function renameMappingTargets(mapping: Record<string, string>, renames: ReadonlyMap<string, string>): void {
  for (const [value, target] of Object.entries(mapping)) {
    const renamed = renames.get(target);
    if (renamed !== undefined) mapping[value] = renamed;
  }
}

/**
 * Rename the models a model refers to: every `model` ref in its fields' types
 * and its union variants that `renames` maps and `admit` accepts is pointed
 * at the new name (`renameTypeRefModels`, so a union's mapping inside a field
 * follows its variant) — its `bases` and its fields' `inheritedFrom` with
 * them, so a base renamed or folded away is named by its new name, and two
 * bases the rename sends to one name (`Bar` beside a `BarJson` folded onto
 * it) are one base, the first kept, so `bases` names each once (#591,
 * Greptile) — and the model's own `discriminator.mapping` is
 * rewritten with it: without an `admit`, every target `renames` maps, by
 * name — whether it names a variant, a model outside the variants a
 * document's own mapping sends a value to, or a member an allOf+oneOf
 * dispatcher holds in the mapping alone — so a fold that removes a model
 * never leaves a dispatcher naming it; under an `admit`, only an entry a
 * moved variant owns (`mappingEntriesByVariant`), since a target has no
 * identity to admit. Each reference is looked up once, so a map `{ A → B, B → C }`
 * moves `A` to `B`, never on to `C`. The model's own `name` is left to the
 * caller. Every rename and fold site goes through this, so a dispatcher's
 * mapping can never keep naming a model that was renamed away while its
 * variants moved on. Returns whether any reference moved.
 */
export function renameModelRefs(
  model: Model,
  renames: ReadonlyMap<string, string>,
  admit?: (ref: ModelRef) => boolean,
): boolean {
  let moved = false;
  for (const field of model.fields) {
    if (renameTypeRefModels(field.type, renames, admit)) moved = true;
    if (field.inheritedFrom && renameTypeRefModels(field.inheritedFrom, renames, admit)) moved = true;
  }
  if (model.bases) {
    for (const base of model.bases) if (renameTypeRefModels(base, renames, admit)) moved = true;
    const named = new Set<string>();
    const distinct = model.bases.filter((base) => {
      if (base.kind !== 'model') return true;
      if (named.has(base.name)) return false;
      named.add(base.name);
      return true;
    });
    if (distinct.length !== model.bases.length) model.bases.splice(0, model.bases.length, ...distinct);
  }
  const mapping = model.discriminator?.mapping;
  if (model.variants) {
    if (renameVariants(model.variants, mapping, renames, admit)) moved = true;
  } else if (mapping && !admit) {
    renameMappingTargets(mapping, renames);
  }
  return moved;
}

/**
 * Collect all model names referenced (directly or transitively) by a TypeRef.
 */
export function collectModelRefs(ref: TypeRef): string[] {
  const names: string[] = [];
  walkTypeRef(ref, { model: (r) => names.push(r.name) });
  return names;
}

/**
 * Collect all enum names referenced by a TypeRef.
 */
export function collectEnumRefs(ref: TypeRef): string[] {
  const names: string[] = [];
  walkTypeRef(ref, { enum: (r) => names.push(r.name) });
  return names;
}

/**
 * Collect all TypeRef-referenced model and enum names from a model's fields
 * and, for a named union, its variants.
 * Returns { models, enums } sets for generating import statements.
 */
export function collectFieldDependencies(model: Model): {
  models: Set<string>;
  enums: Set<string>;
} {
  const models = new Set<string>();
  const enums = new Set<string>();

  for (const ref of collectModelTypeRefs(model)) {
    for (const name of collectModelRefs(ref)) {
      if (name !== model.name) models.add(name);
    }
    for (const name of collectEnumRefs(ref)) {
      enums.add(name);
    }
  }

  return { models, enums };
}

/**
 * Assign each model to the service that first references it.
 * Models referenced by multiple services are assigned to the first.
 * Models not referenced by any service are unassigned (absent from the map).
 *
 * @param hints - Optional pin overrides keyed by IR model name → IR service
 *   name. Applied after the natural assignment loop. A hint only pins a model
 *   present in THIS `models` slice; the target service is resolved by name
 *   downstream, so a hint pointing at a service outside `services` still lands
 *   the model in the right directory. Callers may pass a PARTIAL slice (e.g.
 *   discriminated-union planning, per-service barrels, or a `--services`-scoped
 *   run), so this function never rejects a hint — typo validation lives in
 *   {@link validateModelHints}, which runs once against the full spec.
 */
export function assignModelsToServices(
  models: Model[],
  services: Service[],
  hints?: Record<string, string>,
): Map<string, string> {
  const modelToService = new Map<string, string>();
  const modelNames = new Set(models.map((m) => m.name));

  for (const service of services) {
    const referencedModels = new Set<string>();

    for (const op of service.operations) {
      if (op.requestBody) {
        for (const name of collectModelRefs(op.requestBody)) {
          referencedModels.add(name);
        }
      }
      for (const name of collectModelRefs(op.response)) {
        referencedModels.add(name);
      }
      for (const param of [
        ...op.pathParams,
        ...op.queryParams,
        ...(op.bodyOwnedQueryParams ?? []),
        ...op.headerParams,
        ...(op.cookieParams ?? []),
      ]) {
        for (const name of collectModelRefs(param.type)) {
          referencedModels.add(name);
        }
      }
      if (op.pagination) {
        for (const name of collectModelRefs(op.pagination.itemType)) {
          referencedModels.add(name);
        }
        for (const field of op.pagination.envelopeFields ?? []) {
          for (const name of collectModelRefs(field.type)) {
            referencedModels.add(name);
          }
        }
      }
      for (const error of op.errors) {
        if (!error.type) continue;
        for (const name of collectModelRefs(error.type)) {
          referencedModels.add(name);
        }
      }
      for (const header of collectResponseHeaders(op)) {
        for (const name of collectModelRefs(header.type)) {
          referencedModels.add(name);
        }
      }
      for (const { type } of collectResponseBodyTypes(op)) {
        for (const name of collectModelRefs(type)) {
          referencedModels.add(name);
        }
      }
      for (const { type } of collectRequestBodyTypes(op)) {
        for (const name of collectModelRefs(type)) {
          referencedModels.add(name);
        }
      }
      // A callback's payload and parameters are the operation's too: the
      // request is tied to it, so its models land in the operation's
      // service as the operation's own do (#382). A webhook's callbacks
      // belong to no service, as the webhook does.
      for (const callback of op.callbacks ?? []) {
        for (const ref of collectWebhookTypeRefs(callback)) {
          for (const name of collectModelRefs(ref)) {
            referencedModels.add(name);
          }
        }
      }
    }

    // Transitively collect models referenced by the directly-referenced models
    // (through their fields and, for a named union, its variants)
    const toVisit = [...referencedModels];
    while (toVisit.length > 0) {
      const name = toVisit.pop()!;
      const model = models.find((m) => m.name === name);
      if (!model) continue;
      for (const typeRef of collectModelTypeRefs(model)) {
        for (const ref of collectModelRefs(typeRef)) {
          if (!referencedModels.has(ref) && modelNames.has(ref)) {
            referencedModels.add(ref);
            toVisit.push(ref);
          }
        }
      }
    }

    for (const name of referencedModels) {
      if (!modelToService.has(name)) {
        modelToService.set(name, service.name);
      }
    }
  }

  if (hints) {
    for (const [modelName, serviceName] of Object.entries(hints)) {
      // Only pin models present in THIS slice; an out-of-slice hint is applied
      // where its own slice is processed. The target service resolves by name
      // downstream, so it need not appear in this slice's `services`. Genuine
      // typos are caught up front by validateModelHints against the full spec.
      if (!modelNames.has(modelName)) continue;
      modelToService.set(modelName, serviceName);
    }
  }

  return modelToService;
}

/**
 * Validate model-placement hints against the FULL spec. Run once at the start of
 * generation — where the complete model/service universe is known — so typos in
 * `modelHints` fail loud even though {@link assignModelsToServices} is
 * intentionally lenient about the partial slices it may be handed.
 *
 * A public-client run gives the models of the full spec and the copies that
 * its surface adds (`<Name>PublicClient`). Thus a hint can place a copy.
 */
export function validateModelHints(models: Model[], services: Service[], hints: Record<string, string>): void {
  const modelNames = new Set(models.map((m) => m.name));
  const serviceNames = new Set(services.map((s) => s.name));
  for (const [modelName, serviceName] of Object.entries(hints)) {
    if (!modelNames.has(modelName)) {
      const err = new Error(
        `modelHints: unknown model "${modelName}". Hint keys must match an IR model name (post-cleanSchemaName/schemaNameTransform).`,
      );
      err.name = 'ConfigError';
      throw err;
    }
    if (!serviceNames.has(serviceName)) {
      const err = new Error(
        `modelHints: unknown service "${serviceName}" for model "${modelName}". Hint values must match an IR service name (PascalCase). The parser names a service from the first tag of its operations or from their path. One tag can give more than one service: the parser splits a tag by the first path segment of its operations. \`oagen resolve\` prints the service of each operation.`,
      );
      err.name = 'ConfigError';
      throw err;
    }
  }
}

/**
 * Collect all model names referenced as request bodies across all services:
 * each operation's `requestBody`, and the body of every other media type it
 * declares (`collectRequestBodyTypes`).
 */
export function collectRequestBodyModels(services: Service[]): Set<string> {
  const result = new Set<string>();
  for (const service of services) {
    for (const op of service.operations) {
      if (op.requestBody) {
        for (const name of collectModelRefs(op.requestBody)) {
          result.add(name);
        }
      }
      for (const { type } of collectRequestBodyTypes(op)) {
        for (const name of collectModelRefs(type)) {
          result.add(name);
        }
      }
    }
  }
  return result;
}

/**
 * Every response header an operation declares: the primary response's, each
 * alternate success entry's, and each error entry's. The primary list is the
 * same array as its `successResponses` entry when both exist, so it is yielded
 * once. Every pass that walks an operation's type refs (reachability, model
 * assignment, ref rewriting and validation, direction, compat filtering, enum
 * collection) goes through this so a type reached only through a header is
 * treated the way a body or parameter type is.
 */
export function collectResponseHeaders(op: Operation): ResponseHeader[] {
  const result: ResponseHeader[] = [];
  const seen = new Set<ResponseHeader[]>();
  const lists = [
    op.responseHeaders,
    ...(op.successResponses ?? []).map((r) => r.headers),
    ...op.errors.map((e) => e.headers),
    op.defaultResponse?.headers,
    ...(op.rangeResponses ?? []).map((r) => r.headers),
  ];
  for (const list of lists) {
    if (!list || seen.has(list)) continue;
    seen.add(list);
    result.push(...list);
  }
  return result;
}

/**
 * The body type of every fallback response an operation declares: the
 * `default` response's, then each range response's in declaration order,
 * skipping entries that declare no body. Feeds `collectResponseBodyTypes`,
 * which every pass that walks an operation's type refs goes through (as it
 * goes through `collectResponseHeaders` for headers), so a model reached
 * only as the body of a `default` or `4XX` response is materialized,
 * assigned, renamed and validated like a primary response body.
 */
export function collectFallbackResponseTypes(op: Operation): TypeRef[] {
  const result: TypeRef[] = [];
  if (op.defaultResponse?.type) result.push(op.defaultResponse.type);
  for (const range of op.rangeResponses ?? []) {
    if (range.type) result.push(range.type);
  }
  return result;
}

/**
 * Every type reference a webhook carries: its parameters' types, its
 * request body, the payload of every other media type it declares (each
 * `requestBodyContents` entry whose type is not `requestBody`'s own), and
 * — after its own — everything each of its `callbacks` carries, nested
 * callbacks included, since a `Callback` is a `Webhook` (#382). Every pass
 * that walks an operation's type refs (reachability, ref rewriting and
 * validation, the differ's direction index, inline-enum collection) walks a
 * webhook's through this, so a model reached only through a webhook or
 * callback payload or header is treated the way one reached through an
 * operation is, and a field added to `Webhook` later has one place to join.
 */
export function collectWebhookTypeRefs(webhook: Webhook): TypeRef[] {
  const refs: TypeRef[] = [];
  for (const param of [...webhook.headerParams, ...webhook.queryParams, ...(webhook.cookieParams ?? [])]) {
    refs.push(param.type);
  }
  if (webhook.requestBody) refs.push(webhook.requestBody);
  for (const content of webhook.requestBodyContents ?? []) {
    if (content.type !== webhook.requestBody) refs.push(content.type);
  }
  for (const callback of webhook.callbacks ?? []) refs.push(...collectWebhookTypeRefs(callback));
  return refs;
}

/**
 * Every type reference an operation carries: its parameters' types in every
 * location (the query parameters the body owns included), its request body
 * and the body of every other request media type (`collectRequestBodyTypes`),
 * its primary response and every other success body, every error body, the
 * pagination iterator's item type and envelope fields, every response header
 * (`collectResponseHeaders`), every secondary, fallback and range body
 * (`collectResponseBodyTypes`), and — last — everything each of its
 * `callbacks` carries, through `collectWebhookTypeRefs`, nested callbacks
 * included (#382). The one list for a pass that reserves or
 * collects names across an operation's references — the enum names held
 * before the deferred schemas are named, the names a merge pass must mint
 * around, the names a webhook must step around — as `collectWebhookTypeRefs`
 * is for a webhook's, so a field added to `Operation` later has one place to
 * join and every reader gets the same list. When `successResponses` exists
 * the primary entry's `type` is the very reference `response` carries, so
 * that reference appears twice; a reader that only collects names is
 * unaffected.
 */
export function collectOperationTypeRefs(op: Operation): TypeRef[] {
  const refs: TypeRef[] = [];
  for (const param of [
    ...op.pathParams,
    ...op.queryParams,
    ...(op.bodyOwnedQueryParams ?? []),
    ...op.headerParams,
    ...(op.cookieParams ?? []),
  ]) {
    refs.push(param.type);
  }
  if (op.requestBody) refs.push(op.requestBody);
  for (const { type } of collectRequestBodyTypes(op)) refs.push(type);
  refs.push(op.response);
  for (const entry of op.successResponses ?? []) refs.push(entry.type);
  for (const error of op.errors) if (error.type) refs.push(error.type);
  if (op.pagination) {
    refs.push(op.pagination.itemType);
    for (const field of op.pagination.envelopeFields ?? []) refs.push(field.type);
  }
  for (const header of collectResponseHeaders(op)) refs.push(header.type);
  for (const { type } of collectResponseBodyTypes(op)) refs.push(type);
  for (const callback of op.callbacks ?? []) refs.push(...collectWebhookTypeRefs(callback));
  return refs;
}

/**
 * A header a response declares, typed like a parameter. `name` is kept exactly
 * as written in the spec (e.g. `Content-Disposition`); emitters apply their
 * own casing. Header names are case-insensitive (RFC 9110 §5.1), so one
 * response declares each header once: of two keys that differ in case
 * alone, the parser keeps the later (`foldHeaderName` in
 * `ir/parameter-key.ts` decides which keys are one header).
 */
export interface ResponseHeader extends Pick<Parameter, 'style' | 'explode' | 'contentType' | 'contentTypes'> {
  name: string;
  /**
   * The header schema's type. The header's schema is resolved as a
   * parameter's is (see `Parameter.type`): the Header Object's `schema`
   * (resolved through `components/headers`) or, in its place, the schema of
   * the `content` entry read by the same media type rule. A header with
   * neither, a `text/plain` entry without a schema, or a map none of whose
   * media types is read — the last with a parser warning — is a string.
   */
  type: TypeRef;
  required: boolean;
  /** The Header Object's own `description`; the schema's is never the header's. */
  description?: string;
  /**
   * `true` when the Header Object says `deprecated: true`, or the schema
   * `type` is read from does — on its own keys, or on an `allOf` member of
   * it that declares no type and so only annotates it (`allOfWrapperLayer`;
   * #555), as a field reads the flag. Absent otherwise.
   */
  deprecated?: boolean;
  /**
   * The header schema's `externalDocs`, when it declares a usable one — the
   * schema `type` is read from, whether the Header Object's `schema` or the
   * `content` entry's: its own, else the first `allOf` member's that
   * declares no type and so only annotates the schema (`allOfWrapperLayer`;
   * #605), so `allOf: [{ type: 'integer' }, { externalDocs }]` gives the
   * header the link `allOf: [{ type: 'integer' }], externalDocs` does, as it
   * gives a field, a parameter and the model built from the schema. A
   * Header Object has no `externalDocs` of its own. Absent otherwise.
   */
  externalDocs?: ExternalDocs;
}

export interface ErrorResponse {
  statusCode: number;
  type?: TypeRef;
  /** Declared response headers. Present only when the spec declares at least one. */
  headers?: ResponseHeader[];
  /**
   * Media types declared under `content`, in document order and as written.
   * `type` is by definition the JSON body (`application/json`, else the first
   * `+json` media type), so the list is present only when it says something
   * `type` does not: the error declares another media type, a JSON media type
   * other than plain `application/json` (`application/problem+json` alone,
   * `application/json; charset=utf-8`), or a JSON body `type` could not be
   * read from. An error that declares only `application/json` with a schema
   * keeps its shape.
   */
  contentTypes?: string[];
  /**
   * One entry per `contentTypes` entry, in the same order. The entry for the
   * media type `type` was read from carries the same TypeRef as `type`.
   * Present only when `contentTypes` is.
   */
  contents?: ResponseContent[];
  /**
   * The response's `description` as written in the document (e.g. "Not
   * found"). Present only when it has non-whitespace content; kept verbatim.
   */
  description?: string;
}

/**
 * One entry of `Operation.successResponses`: a declared 2xx or 3xx response.
 * A 3xx entry's `type` is always `unknown`. A 2xx body that is itself an
 * inline enum is promoted to `spec.enums` as `<Op>Response`, and an array of
 * one as `<Op>Item`, the name an array body's items take; every entry of one
 * shape derives the same name, so a second body with other members is
 * qualified with its status code (`CheckPetKindResponse202`,
 * `CheckPetKindItem202`), while identical members share one enum.
 */
export interface SuccessResponse {
  statusCode: number;
  type: TypeRef;
  /** Declared response headers. Present only when the spec declares at least one. */
  headers?: ResponseHeader[];
  /**
   * Media types declared under `content`, in document order and as written.
   * Present only when there is at least one.
   */
  contentTypes?: string[];
  /**
   * One entry per `contentTypes` entry, in the same order. The entry for the
   * media type `type` was read from carries that same TypeRef. Present only
   * when `contentTypes` is.
   */
  contents?: ResponseContent[];
  /**
   * The response's `description` as written in the document (e.g. "The pet,
   * with its owner."). Present only when it has non-whitespace content; kept
   * verbatim.
   */
  description?: string;
}

/**
 * One media type a response declares under `content`, with the type its
 * schema resolves to. `contentType` is kept exactly as written in the spec,
 * parameters and all, so it can be sent back verbatim in an `Accept` header.
 */
export interface ResponseContent {
  contentType: string;
  type: TypeRef;
}

/**
 * How a form property is sent. Part headers keep their declared schemas for
 * comparison without minting SDK models from them.
 */
export interface FormEncoding extends Pick<Parameter, 'style' | 'explode' | 'allowReserved' | 'contentType'> {
  headers?: Array<
    Pick<ResponseHeader, 'name' | 'required' | 'style' | 'explode' | 'contentType' | 'contentTypes'> & {
      schema?: unknown;
    }
  >;
}

/**
 * One media type a request body declares under `content`, with the type it
 * resolves to. `contentType` is kept exactly as written in the spec,
 * parameters and all, so it can be sent verbatim as a `Content-Type`.
 */
export interface RequestBodyContent {
  contentType: string;
  type: TypeRef;
  /** The encoding of each declared form property, keyed by its wire name. */
  encoding?: Record<string, FormEncoding>;
  /**
   * Doc text for the body in this media type. It is the value that
   * `requestBodyDescription` has for a document that declares this media
   * type alone: the `description` of the Request Body Object, else the
   * `description` on the schema of this entry, read by the same rule. The
   * parser reads the text of a schema only where it reads the media type as
   * `requestBody`. So an entry that it does not read (`application/xml`, a
   * JSON entry without a schema) has the text of the Request Body Object
   * only. The entry that `requestBody` is read from has the text of
   * `requestBodyDescription`. Present only when the text has non-whitespace
   * content, kept verbatim.
   */
  description?: string;
  /**
   * Present, and `true`, when the entry declares a schema and the parser
   * reads no type from that schema (`{}`): `type` is `unknown`. An entry
   * without a schema is `unknown` too, under each media type other than
   * `application/octet-stream` and `text/plain`. The parser reads a JSON
   * entry or a form entry as `requestBody` only when it declares a schema,
   * so this flag tells the two apart (`pickRequestBodyContent`). Absent in
   * each other case: a type other than `unknown` already says that a JSON
   * entry or a form entry declares a schema.
   */
  untypedSchema?: true;
}

/**
 * A response body type other than `Operation.response`, with where it comes
 * from for diagnostics.
 */
export interface ResponseBodyType {
  type: TypeRef;
  /**
   * The entry it belongs to: `contents.<media type>` for a secondary media
   * type, `defaultResponse` for the `default` response's body,
   * `rangeResponses.<range>` (`rangeResponses.4XX`) for a range response's.
   */
  source: string;
}

/**
 * Every response body type an operation declares besides `response`: the
 * bodies of its secondary media types (`collectAlternateResponseContents`,
 * fallback responses' included), then the fallback bodies of its `default`
 * and range responses (`collectFallbackResponseTypes`), and any body a later
 * field adds. The primary type of each alternate 2xx and error entry is not
 * included — walkers reach those through `successResponses[].type` and
 * `errors[].type` where they do today. Every pass that walks an operation's
 * type refs (reachability, model assignment, ref rewriting and validation,
 * direction, compat filtering, enum collection) calls this beside
 * `collectResponseHeaders`, so a new kind of body is reached everywhere by
 * extending this one function.
 */
export function collectResponseBodyTypes(op: Operation): ResponseBodyType[] {
  const result: ResponseBodyType[] = alternateResponseContents(op).map(({ content, source }) => ({
    type: content.type,
    source: `${source}.${content.contentType}`,
  }));
  if (op.defaultResponse?.type) result.push({ type: op.defaultResponse.type, source: 'defaultResponse' });
  for (const range of op.rangeResponses ?? []) {
    if (range.type) result.push({ type: range.type, source: `rangeResponses.${range.range}` });
  }
  return result;
}

/**
 * A request body type other than `Operation.requestBody`, with where it
 * comes from for diagnostics.
 */
export interface RequestBodyType {
  type: TypeRef;
  /** The entry it belongs to: `requestBodyContents.<media type>`. */
  source: string;
}

/**
 * Every request body type an operation declares besides `requestBody`: the
 * bodies of its other media types (`collectAlternateRequestBodyContents`).
 * The request-side twin of `collectResponseBodyTypes`: every pass that walks
 * an operation's type refs (reachability, model assignment, ref rewriting
 * and validation, direction, compat filtering, enum collection) calls this
 * beside it, so a body declared only for a secondary media type is reached
 * everywhere `requestBody` is, and a new kind of request body is reached
 * everywhere by extending this one function.
 */
export function collectRequestBodyTypes(op: Operation): RequestBodyType[] {
  return collectAlternateRequestBodyContents(op).map((content) => ({
    type: content.type,
    source: `requestBodyContents.${content.contentType}`,
  }));
}

/**
 * Every request content entry whose type is reachable only through it: the
 * entries of `requestBodyContents` other than the one `requestBody` was read
 * from, which shares that very TypeRef and is already reached through
 * `requestBody`. Every entry when no media type was read as `requestBody`.
 * Feeds `collectRequestBodyTypes`, which the walkers call.
 */
export function collectAlternateRequestBodyContents(op: Operation): RequestBodyContent[] {
  return (op.requestBodyContents ?? []).filter((content) => content.type !== op.requestBody);
}

/**
 * Every response content entry whose type is reachable only through it: the
 * entries of each success, error and fallback response other than the one
 * the response's own `type` was read from, which shares that very TypeRef
 * and is already reached through `response`, `successResponses[].type`,
 * `errors[].type` or `collectFallbackResponseTypes`. The primary list is the
 * same array as its `successResponses` entry when both exist, so it is
 * visited once. Feeds `collectResponseBodyTypes`, which the walkers call.
 */
export function collectAlternateResponseContents(op: Operation): ResponseContent[] {
  return alternateResponseContents(op).map(({ content }) => content);
}

/** `collectAlternateResponseContents`, each entry with the list it was read from (`contents`, `defaultResponse.contents`, `rangeResponses.4XX.contents`). */
function alternateResponseContents(op: Operation): Array<{ content: ResponseContent; source: string }> {
  const result: Array<{ content: ResponseContent; source: string }> = [];
  const seen = new Set<ResponseContent[]>();
  const owners: Array<{ contents?: ResponseContent[]; type?: TypeRef; source: string }> = [
    { contents: op.responseContents, type: op.response, source: 'contents' },
    ...(op.successResponses ?? []).map((entry) => ({ ...entry, source: 'contents' })),
    ...op.errors.map((entry) => ({ ...entry, source: 'contents' })),
    ...(op.defaultResponse ? [{ ...op.defaultResponse, source: 'defaultResponse.contents' }] : []),
    ...(op.rangeResponses ?? []).map((entry) => ({ ...entry, source: `rangeResponses.${entry.range}.contents` })),
  ];
  for (const { contents, type, source } of owners) {
    if (!contents || seen.has(contents)) continue;
    seen.add(contents);
    for (const content of contents) if (content.type !== type) result.push({ content, source });
  }
  return result;
}

/**
 * The `default` response: the body and headers for every status the
 * operation does not list. See `Operation.defaultResponse`.
 */
export interface DefaultResponse {
  /**
   * Response body type: the `application/json` body, else the first `+json`
   * one; absent when the response declares neither.
   */
  type?: TypeRef;
  /** Declared response headers. Present only when the spec declares at least one. */
  headers?: ResponseHeader[];
  /**
   * Media types declared under `content`, in document order and as written,
   * exactly as on `SuccessResponse`. Present only when there is at least one.
   */
  contentTypes?: string[];
  /**
   * One entry per `contentTypes` entry, in the same order. The entry for the
   * media type `type` was read from carries that same TypeRef. Present only
   * when `contentTypes` is.
   */
  contents?: ResponseContent[];
  /** The response's own `description`, as on `SuccessResponse`/`ErrorResponse`; present only with non-whitespace content. */
  description?: string;
}

/** A Responses Object range key, uppercase as OpenAPI writes it (`4xx` is read as `4XX`). */
export type StatusRange = '1XX' | '2XX' | '3XX' | '4XX' | '5XX';

/**
 * A range response: the body and headers for every status in one hundred
 * (`4XX` → 400–499) that the operation does not list explicitly. See
 * `Operation.rangeResponses`.
 */
export interface RangeResponse {
  range: StatusRange;
  /**
   * Response body type: the `application/json` body, else the first `+json`
   * one; absent when the response declares neither.
   */
  type?: TypeRef;
  /** Declared response headers. Present only when the spec declares at least one. */
  headers?: ResponseHeader[];
  /** Media types declared under `content`, as on `DefaultResponse`. */
  contentTypes?: string[];
  /** One entry per `contentTypes` entry, as on `DefaultResponse`. */
  contents?: ResponseContent[];
  /** The response's own `description`, as on `SuccessResponse`/`ErrorResponse`; present only with non-whitespace content. */
  description?: string;
}
