import type {
  Service,
  Operation,
  HttpMethod,
  Parameter,
  ParameterGroup,
  TypeRef,
  ErrorResponse,
  SuccessResponse,
  ResponseHeader,
  ResponseContent,
  RequestBodyContent,
  FormEncoding,
  Enum,
  EnumRef,
  DefaultResponse,
  RangeResponse,
  Model,
  Field,
  PaginationMeta,
  PaginationEndOfIteration,
  DocumentTag,
  ExternalDocs,
  ServerEntry,
  StatusRange,
  Webhook,
} from '../ir/types.js';
import { isParameterSegment, pathSegments, readPath, type OperationHint } from '../ir/operation-hints.js';
import { formSchemas, responseSchemas } from '../ir/declared-schema.js';
import { isDefaultServerList, serverListsEqual } from '../ir/server-url.js';
import { foldHeaderName, foldParameterName, parameterKey } from '../ir/parameter-key.js';
import { BODY_CARRYING_METHODS, documentQueryParams, queryParamLists } from '../ir/body-owned-query-params.js';
import { createHash } from 'node:crypto';
import {
  toPascalCase,
  toCamelCase,
  splitWords,
  cleanSchemaName,
  stripListItemMarkers,
  singularizeLeadingWord,
  singularizePathSegment,
  numberedName,
  numberedProperty,
} from '../utils/naming.js';
import {
  isJsonMediaType,
  isPlainJsonMediaType,
  mediaTypeEssence,
  mediaTypeNameFragment,
  mediaTypeNamingOrder,
} from '../utils/media-type.js';
import { pickRequestBodyMediaType, requestBodyEncodingOf } from '../ir/media-type.js';
import type { RequestBodyEncoding } from '../ir/media-type.js';
import { inOperationKeyOrder } from '../ir/operation-key-order.js';
import { isPublicClient } from '../ir/public-client.js';
import {
  BINARY_RESPONSE_MEDIA_TYPES,
  TEXT_RESPONSE_MEDIA_TYPES,
  markUntypedSchema,
  mediaTypesOf,
  responseBodyReading,
  unreadResponseBodyType,
} from './body-media-types.js';
import type { SchemaObject } from './schemas.js';
import {
  schemaToTypeRef,
  nameInlineVariant,
  resolveSchemaName,
  nonEmptyExamples,
  resolveExamples,
  resolveComponentSchemaRef,
  extractConstraints,
  schemaConstraints,
  componentReference,
  builtUnionDiscriminator,
  type BuiltUnionVariant,
  deprecatedEntry,
  referencedComponentLayer,
  collapsedNullableBranch,
  foldSiblingProperties,
  inlineEnumSpelling,
  isComponentModelRef,
  isInlineObjectSchema,
  isNullSchema,
  nonObjectVariantContexts,
  nullableUnionBranch,
  isDeclaredProperty,
  isEmptyComposition,
  typedBeforeProperties,
  allOfReadAsMember,
  fieldSettings,
  pinnedDeclarationAdmitsNull,
  pinnedDeclarationValue,
  rehearse,
  unionFlaggedNullable,
  unwrapCollapsedWrappers,
  unwrapNullableField,
  unwrapNullableSchema,
  warnOnUncarriedProperties,
  warnOnUnreadUnion,
  withSchemaKeywords,
  withWrapperDocs,
} from './schemas.js';
import {
  collectResponseHeaders,
  collectModelRefs,
  collectModelTypeRefs,
  collectEnumRefs,
  collectOperationTypeRefs,
  renameModelRefs,
  renameTypeRefModels,
  walkTypeRef,
  type ModelRef,
} from '../ir/types.js';
import {
  agreedDeclarationKeys,
  LIFTED_DECLARATION_KEYWORDS,
  allOfWrapperLayer,
  annotatingAllOfMembers,
  agreedExtensions,
  buildInlineModel,
  extractInlineModelsFromProperties,
  extractInlineObjectModels,
  foldLiveCopy,
  isInheritedModelRef,
  shapeFingerprint,
  withAgreedExtensions,
  type InlineModelBundle,
} from './inline-models.js';
import {
  SCHEMA_CONSUMED_EXTENSIONS,
  extensionsOf,
  operationExtensionsEntry,
  schemaExtensionsEntry,
} from './extensions.js';
import {
  detectPagination,
  derivePageStart,
  describeUndetectedPaging,
  paginatedItemType,
  resolvePaginationOverride,
  resolveOverrideParams,
  applyPaginationOverride,
  dataPathForks,
  dataPathProblem,
  dataPathWalkStart,
  deferDataPathItemType,
  walkDataPathItemType,
} from './pagination.js';
import {
  BODY_READINGS,
  bodyEndOfIterationProblem,
  bodyReadsAsArray,
  bodyTypesAsUnknown,
  classifyAndExtractResponse,
  composedWithoutFields,
  classifyResponseKey,
  isErrorStatusRange,
  resolveDataPathFromSchema,
  STATUS_RANGE_LABELS,
  warnUnrecognizedResponseKey,
} from './responses.js';
import type { ResponseKey } from './responses.js';
import type { ItemSettlement, ResponseExtractionResult } from './responses.js';
import {
  isResponseEntry,
  isResponsesObject,
  resolveResponseRef,
  responseHeadersOf,
  type ReferenceObject,
} from './response-refs.js';
import { shapeWithEnumFlags } from './enum-members.js';
import {
  materializeInlineSchema,
  modelFingerprint,
  ownerShares,
  registerInlineModels,
  reserveEnumNames,
  type InlineModelRegistry,
  type InlineSchemaTyper,
  type KeptDefinition,
  type InlineModelOwner,
  type SiblingSites,
  createSiblingSites,
} from './materialize-inline.js';
import { extractSecurityRequirements, type RawSecurityRequirements } from './security.js';
import { extractServerList } from './servers.js';
import { resolveEnvelopeCompanionNames, companionBundles, type EnvelopeCompanion } from './envelope-companion-names.js';
import {
  namesHeldAcrossStems,
  resolveContestedBodyNames,
  stemsInContest,
  yieldBodyNames,
  type BodyNameYields,
  type OperationBodyNames,
  type OwnBodyDefinition,
  type OwnBodyNames,
} from './contested-body-names.js';
import { externalDocsEntry, readExternalDocs, type RawExternalDocs } from './external-docs.js';
import { resolvePathItemRef } from './path-item-refs.js';
import { isPendingSchemaRef } from './schema-refs.js';
import { bodyGroupMember, recordBodyGroup, settleBodyGroupMembers } from './body-group-members.js';
import {
  endsOnNonObject,
  followReference,
  isReferenceEntry,
  malformedRefOf,
  siblingDocsMode,
  type SiblingDocs,
} from './reference-objects.js';

export interface PathItem {
  /**
   * A reference to another Path Item, which OpenAPI 3.1 lets a `paths` entry
   * be written as (`$ref: '#/components/pathItems/Pets'`, or another `paths`
   * or `webhooks` entry: `$ref: '#/paths/~1pets'`). Resolved by
   * `resolvePathItems` before anything else is read from the entry, so no
   * item the passes of `extractOperations` read carries one.
   */
  $ref?: string;
  /**
   * The Path Item's own `summary`, which OpenAPI applies to every operation
   * on it; read for an operation that declares none (`resolveOperationDocs`).
   */
  summary?: string;
  /** The Path Item's own `description`, applied to its operations the same way. */
  description?: string;
  get?: OperationObject;
  post?: OperationObject;
  put?: OperationObject;
  patch?: OperationObject;
  delete?: OperationObject;
  head?: OperationObject;
  options?: OperationObject;
  trace?: OperationObject;
  parameters?: RawParameterObject[];
  /** The Path Item's own `servers`, narrowed entry by entry by `extractServerList`. */
  servers?: unknown;
}

interface ParameterGroupExtension {
  optional: boolean;
  variants: Record<string, string[]>;
  /** Per-variant names that may be omitted when the variant is used. */
  optionalFields?: Record<string, string[]>;
}

export interface OperationObject {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  externalDocs?: RawExternalDocs;
  parameters?: RawParameterObject[];
  requestBody?: RawRequestBodyObject;
  responses?: Record<string, ResponseObject>;
  deprecated?: boolean;
  'x-oagen-async'?: boolean;
  /** Explicit pagination override; validated by `applyPaginationOverrides`. */
  'x-pagination'?: unknown;
  security?: RawSecurityRequirements;
  /** The operation's own `servers`, narrowed entry by entry by `extractServerList`. */
  servers?: unknown;
  'x-mutually-exclusive-parameter-groups'?: Record<string, ParameterGroupExtension>;
  'x-mutually-exclusive-body-groups'?: Record<string, ParameterGroupExtension>;
  /**
   * The Operation Object's `callbacks` map, as written: Callback Objects, or
   * `$ref`s into `components/callbacks`, keyed by name. Not read here — the
   * operations pass records it with the operation's label and model stem
   * (`DeclaredCallbacks`) for `extractCallbacks` to read once every webhook
   * is named, so a callback's models step around every name in the
   * document (#382).
   */
  callbacks?: unknown;
}

/**
 * The `callbacks` map an Operation Object declares, held for the callback
 * reader (`extractCallbacks` in `callbacks.ts`) with what reading it needs:
 * the IR node the callbacks hang off — a `paths` operation or a `webhooks`
 * entry — that node's diagnostic label, which a callback's sites are
 * labelled under (`<label>.callbacks.<key>.<expression>.<method>`), and
 * the stem the node's own models are named from, which a key-named
 * callback's are prefixed with (`CreatePet` + `petAdopted` →
 * `CreatePetPetAdoptedPayload`). Recorded whenever the Operation Object
 * carries the key, whatever its value: the reader decides what declares a
 * callback (#382).
 */
export interface DeclaredCallbacks {
  /** The operation or webhook that declares the map; its `callbacks` field is set by the reader. */
  owner: Operation | Webhook;
  /** The map as written. */
  callbacks: unknown;
  /** The owner's label as its own diagnostics name it: the `operationId`, else `METHOD /path`; `webhooks.<key>.<method>`. */
  label: string;
  /**
   * The stem the owner's own models are named from: an operation's
   * `modelQualifier` (the one `<Stem>Request` and `<Stem>Response` use), a
   * webhook's resolved stem (`resolveWebhookModelStems`).
   */
  stem: string;
  /**
   * The owner's stable identity, which a key-named callback's collision
   * hash is taken from (`WebhookEntry.identity`): an operation's
   * operationId — the one its models are named from — else `METHOD /path`;
   * a webhook's operationId when its stem is named from one, else its
   * label. Two owners whose stems coincide (`createPet`, `create_pet`) have
   * two identities, while two `webhooks` keys sharing a path item with an
   * operationId have one, so their callbacks hash alike whichever key comes
   * first. Defaults to `label`.
   */
  identity?: string;
}

/**
 * An OAS Example Object, as the entries of a parameter's `examples` map and
 * of `components.examples`. Only `value` is read: a `$ref` entry is first
 * resolved against `components.examples` (see `resolveExampleRef`), and an
 * entry that carries `externalValue` instead has no inline value to surface.
 */
interface ExampleObject {
  summary?: string;
  description?: string;
  value?: unknown;
  externalValue?: string;
  $ref?: string;
}

/**
 * The Media Type Object a Parameter Object's or Header Object's `content`
 * map holds under a media type: the schema that types the value and the
 * examples beside it. `encoding` is not read.
 */
export interface ParameterMediaTypeObject {
  schema?: SchemaObject;
  example?: unknown;
  /** Media-type-level examples: a map of Example Objects, as the parameter's own `examples` is. */
  examples?: Record<string, ExampleObject>;
}

/**
 * What a Parameter Object or Header Object types its value with: a
 * `schema`, or a `content` map in its place — per OAS one or the other,
 * never both, and the map holds one entry. `parameterTyping` resolves the
 * schema either way. The type says what OpenAPI defines; a document can
 * write anything under `content`, so every reader takes the map from
 * `mediaTypesOf`, which reads one that is no object as absent (#710).
 */
export interface SchemaOrContent {
  schema?: SchemaObject;
  content?: Record<string, ParameterMediaTypeObject>;
}

export interface ParameterObject extends SchemaOrContent {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  description?: string;
  deprecated?: boolean;
  example?: unknown;
  /** Parameter-level examples: a map of Example Objects, not a JSON Schema list. */
  examples?: Record<string, ExampleObject>;
  style?: string;
  explode?: boolean;
  allowReserved?: boolean;
}

/**
 * A parameter entry as it appears in an operation's (or path item's) raw
 * `parameters` array: either an inline Parameter Object, or a Reference
 * Object (`{ $ref: '#/components/parameters/X' }`). The bundler
 * (`refs.ts`) runs with `dereference: false`, so refs to
 * `components/parameters` are never inlined — they arrive here exactly as
 * written in the spec and must be resolved before use.
 */
export type RawParameterObject = ParameterObject | { $ref: string };

/**
 * Resolve a raw parameter entry to a concrete Parameter Object, following
 * `$ref`s into `components/parameters` when present — chains included, with
 * a cycle guard — through `followReference`, the walk every Reference Object
 * takes. A `description` written beside a ref is the parameter's own under
 * `siblingDocs: 'override'` (OAS 3.1), the outermost with content winning
 * along a chain, and is ignored under `'ignore'` (OAS 3.0).
 *
 * An entry that is no object — `parameters: [null]`, `"oops"`, `7`, `true`
 * or `[]` — is neither a Parameter Object nor a Reference Object, and
 * nothing could be read from it: it is warned about once, naming the
 * operation and the value as JSON (`a parameter of listPets is not a
 * Parameter Object (null); skipping it.`), and `undefined` is returned for
 * the caller to skip it. A chain that ends on a `components/parameters`
 * entry that is no object (`Limit: []`) is that same malformed entry behind
 * a pointer, so it is read the same way, the warning naming the component
 * (`components/parameters/Limit (a parameter of listPets) is not a
 * Parameter Object ([]); skipping it.`), and the two spellings of one
 * malformed parameter give one IR — where the ref used to fail the parse as
 * one with `no matching entry`, and the inline value, an array apart, with
 * a `TypeError` naming neither the operation nor the entry (#664).
 *
 * Throws for a ref that leads to no entry at all — one the section holds
 * nothing under (a pointer into another section included), a `$ref` that
 * is not a string (`Malformed parameter $ref 42 in listPets: a $ref must be
 * a string.`), or a chain that loops — so a spec that names a parameter
 * the parser cannot find fails loudly at parse time instead of silently
 * losing it (see `extractParams`, which used to drop any entry with no `in`
 * field — every `$ref` object has none).
 */
export function resolveParameterRef(
  raw: RawParameterObject,
  componentParameters: Record<string, Record<string, unknown>> | undefined,
  operationContext: string,
  siblingDocs: SiblingDocs = 'override',
): ParameterObject | undefined {
  const site = `a parameter of ${operationContext}`;
  if (!isReferenceEntry(raw, 'parameters', site)) return undefined;
  const followed = followReference<ParameterObject>(raw, 'parameters', componentParameters, siblingDocs);
  if (endsOnNonObject(followed, 'parameters', site)) return undefined;
  if (followed.outcome === 'circular') {
    throw new Error(`Circular parameter $ref chain starting at "${followed.ref}" in ${operationContext}.`);
  }
  if (followed.outcome === 'malformed') {
    throw new Error(
      `Malformed parameter $ref ${malformedRefOf(followed)} in ${operationContext}: a $ref must be a string.`,
    );
  }
  if (followed.outcome !== 'resolved') {
    throw new Error(
      `Unresolved parameter $ref "${followed.ref}" in ${operationContext}: no matching entry under components/parameters.`,
    );
  }
  return followed.value;
}

/**
 * The raw parameter entries an operation reads, for `resolveParameterRef`
 * to resolve one by one: the `parameters` of the Path Item it sits on, then
 * its own, so an operation-level parameter comes after the path-level one
 * it replaces. A `parameters` field that is absent declares none. One that
 * holds anything but an array — `parameters: "oops"`, `7`, `true`, `null`
 * or an object — declares none either: it is warned about once per
 * operation that reads it, naming the operation, whose field it is and the
 * value as JSON (`parameters of listPets is not an array ("oops"); reading
 * no parameter from it.`, `parameters of the path item of listPets …` for
 * the Path Item's), and read as absent — never as the list of a string's
 * characters, each of which would be reported as a parameter that is no
 * object, and never failing the parse with a `TypeError` that names
 * neither the operation nor the field (#664). Shared by an operation
 * (`buildOperation`) and a webhook or callback (`readPathItemEntries`).
 */
export function declaredParameterEntries(
  pathItemParameters: unknown,
  operationParameters: unknown,
  operationContext: string,
): RawParameterObject[] {
  const entries = (parameters: unknown, site: string): RawParameterObject[] => {
    if (parameters === undefined) return [];
    if (Array.isArray(parameters)) return parameters;
    console.warn(
      `[oagen] Warning: ${site} is not an array (${JSON.stringify(parameters)}); reading no parameter from it.`,
    );
    return [];
  };
  return [
    ...entries(pathItemParameters, `parameters of the path item of ${operationContext}`),
    ...entries(operationParameters, `parameters of ${operationContext}`),
  ];
}

/** The header parameter names OpenAPI says to ignore, folded (`foldHeaderName`). */
const IGNORED_HEADER_PARAMETERS: ReadonlySet<string> = new Set(['accept', 'content-type', 'authorization']);

/**
 * Whether `param` is a header parameter whose definition OpenAPI says
 * "SHALL be ignored" (OAS 3.x, Parameter Object): one named `Accept`,
 * `Content-Type` or `Authorization`, whatever its case, headers the
 * request's media types and `security` already set. Asked once its `$ref`
 * is resolved (`resolveParameterRef`) and before anything types it, so an
 * operation or a webhook never carries it, nor a model or enum its schema
 * would mint.
 */
export function isIgnoredHeaderParameter(param: ParameterObject): boolean {
  return param.in === 'header' && IGNORED_HEADER_PARAMETERS.has(foldHeaderName(param.name));
}

/** The header an operation's idempotency key travels in, folded (`foldHeaderName`). */
const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/**
 * Whether `param` is an operation's idempotency header: a header parameter
 * named `Idempotency-Key`, whatever its case. The SDK injects that header
 * itself (`Operation.injectIdempotencyKey`), so `buildOperation` types no
 * parameter from it: it is on no `headerParams` list, a `content` map on it
 * is not reported, and its schema mints no model or enum. Asked once its
 * `$ref` is resolved, by `buildOperation` and by the walk over the sites the
 * readers type (`readSchemaSites`), which steps over it on an operation
 * under `paths` for the same reason (#670). A webhook's or a callback's
 * `Idempotency-Key` is a header the SDK is sent, typed like any other
 * (`readPathItemEntries`), so neither asks this of one.
 */
export function isIdempotencyKeyHeader(param: Pick<ParameterObject, 'in' | 'name'>): boolean {
  return param.in === 'header' && foldHeaderName(param.name) === IDEMPOTENCY_KEY_HEADER;
}

/** The response header name OpenAPI says to ignore, folded (`foldHeaderName`). */
const IGNORED_RESPONSE_HEADER = 'content-type';

/**
 * Whether a response header named `name` is one OpenAPI says "SHALL be
 * ignored" (OAS 3.x, Response Object): `Content-Type`, whatever its case,
 * since the response's `content` map already carries the media type. A
 * narrower rule than a parameter's (`isIgnoredHeaderParameter`): an
 * `Accept` or `Authorization` response header is read. Asked by the key the
 * `headers` map declares the header under — its name, whatever a `$ref`
 * there leads to — before anything types it, so neither
 * `extractResponseHeaders` nor the walk over the sites the readers type
 * (`readSchemaSites`) reads its schema: a component it names is not thereby
 * received (`sentOnlyComponentNames`, #540), and a titled union in it
 * contests no title (`markContestedTitles`, #670).
 */
export function isIgnoredResponseHeader(name: string): boolean {
  return foldHeaderName(name) === IGNORED_RESPONSE_HEADER;
}

interface RequestMediaType {
  schema?: SchemaObject;
  encoding?: Record<string, Omit<FormEncoding, 'headers'> & { headers?: Record<string, RawHeaderObject> }>;
}

export interface RequestBodyObject {
  description?: string;
  required?: boolean;
  content?: Record<string, RequestMediaType>;
}

/**
 * A request body as written in the spec: an inline Request Body Object or a
 * Reference Object into `components/requestBodies`. The bundler never inlines
 * those refs (`dereference: false`), so they must be resolved before use.
 */
export type RawRequestBodyObject = RequestBodyObject | { $ref: string };

/**
 * Resolve a raw request body to a concrete Request Body Object, following
 * `$ref` chains into `components/requestBodies` with a cycle guard, through
 * `followReference`, the walk every Reference Object takes. A `description`
 * written beside a ref is the body's own under `siblingDocs: 'override'`
 * (OAS 3.1), the outermost with content winning along a chain, and is
 * ignored under `'ignore'` (OAS 3.0) — so `requestBodyDescriptionOf` reads
 * it ahead of the shared body's.
 *
 * An operation that writes no `requestBody` has none, without a word. One
 * written as anything but an object — `requestBody: "oops"`, `7`, `true`,
 * `null` or `[]` — is neither a Request Body Object nor a Reference Object:
 * it is warned about once, naming the operation and the value as JSON (`the
 * request body of createPet is not a Request Body Object ("oops"); skipping
 * it.`), and the operation is read without a request body. A chain that
 * ends on a `components/requestBodies` entry that is no object (`NewPet:
 * []`) is that same malformed entry behind a pointer, so it is read the
 * same way, the warning naming the component (`components/requestBodies/NewPet
 * (the request body of createPet) is not a Request Body Object ([]);
 * skipping it.`), and the two spellings give one IR — where the ref used
 * to fail the parse as one with `no matching entry`, and a truthy inline
 * value that is no object with a `TypeError` naming neither the operation
 * nor the entry (#664).
 *
 * Throws for a ref that leads to no entry at all — one the section holds
 * nothing under (a pointer into another section included), a `$ref` that
 * is not a string (`Malformed request body $ref 42 in createPet: a $ref
 * must be a string.`), or a chain that loops — so a spec that names a body
 * the parser cannot find fails at parse time instead of silently losing it,
 * and with it the body-ownership rule that keeps duplicated secrets out of
 * the query string.
 *
 * Under `onFailure: 'silent'` nothing is reported and nothing thrown:
 * whatever cannot be read is `undefined`. That is for a reader that only
 * pre-computes names (`collectOperationConstPrefixes`,
 * `operationBodyModelNames`), leaving the report to the operation that
 * declares the body (`buildOperation`), once.
 */
export function resolveRequestBodyRef(
  raw: RawRequestBodyObject | undefined,
  componentRequestBodies: Record<string, Record<string, unknown>> | undefined,
  operationContext: string,
  siblingDocs: SiblingDocs = 'override',
  onFailure: 'report' | 'silent' = 'report',
): RequestBodyObject | undefined {
  if (raw === undefined) return undefined;
  const site = onFailure === 'report' ? `the request body of ${operationContext}` : undefined;
  if (!isReferenceEntry(raw, 'requestBodies', site)) return undefined;
  const followed = followReference<RequestBodyObject>(raw, 'requestBodies', componentRequestBodies, siblingDocs);
  if (followed.outcome === 'resolved') return followed.value;
  if (endsOnNonObject(followed, 'requestBodies', site) || onFailure === 'silent') return undefined;
  if (followed.outcome === 'circular') {
    throw new Error(`Circular request body $ref chain starting at "${followed.ref}" in ${operationContext}.`);
  }
  if (followed.outcome === 'malformed') {
    throw new Error(
      `Malformed request body $ref ${malformedRefOf(followed)} in ${operationContext}: a $ref must be a string.`,
    );
  }
  throw new Error(
    `Unresolved request body $ref "${followed.ref}" in ${operationContext}: no matching entry under components/requestBodies.`,
  );
}

/**
 * A Header Object as it appears in a Response Object's `headers` map. Per OAS
 * it carries either `schema` or a single-entry `content` map, never both;
 * the schema that types it is resolved as a parameter's is
 * (`parameterTyping`).
 */
interface HeaderObject extends SchemaOrContent {
  style?: Parameter['style'];
  explode?: boolean;
  description?: string;
  required?: boolean;
  deprecated?: boolean;
}

/**
 * A header entry as written in the spec: an inline Header Object or a
 * Reference Object into `components/headers`. The bundler never inlines those
 * refs (`dereference: false`), so they must be resolved before use. In OAS 3.1
 * a Reference Object may carry its own `description`, which overrides the
 * referenced component's.
 */
type RawHeaderObject = HeaderObject | { $ref: string; description?: string };

/**
 * Resolve a raw response header to a concrete Header Object, following `$ref`
 * chains into `components/headers` with a cycle guard, through
 * `followReference`, the walk every Reference Object takes. A `description`
 * written beside a ref is the header's own under `siblingDocs: 'override'`
 * (OAS 3.1), the outermost with content winning along a chain, and is
 * ignored under `'ignore'` (OAS 3.0).
 *
 * An entry that is no object — `"X-Rate": "integer"`, `null`, `7`, `true`
 * or `[]` — is neither a Header Object nor a Reference Object, and nothing
 * could be read from it: it is warned about once, naming the header, the
 * operation and the value as JSON (`the response header "X-Rate" of
 * listPets is not a Header Object ("integer"); skipping it.`), and
 * `undefined` is returned for the caller to skip it, as a parameter that is
 * no object is skipped (`resolveParameterRef`) — where every such value but
 * an array failed the parse with a `TypeError` naming neither the operation
 * nor the header, and an array was read as a header with no schema (#729).
 * A chain that ends on a `components/headers` entry that is no object
 * (`Rate: []`) is that same malformed entry behind a pointer, so it is read
 * the same way, the warning naming the component (`components/headers/Rate
 * (the response header "X-Rate" of listPets) is not a Header Object ([]);
 * skipping it.`; #664), and the two spellings of one malformed header give
 * one IR.
 *
 * Unlike parameters and request bodies, a header whose ref leads to no
 * entry at all is warned about and dropped rather than failing the parse: a
 * response header is informational, so losing one costs an emitter a typed
 * accessor, not a wire contract, and should not block generating the rest
 * of the SDK. Each failure is named as what it is: a `$ref` that is not a
 * string as malformed, the value given as JSON, a chain that loops as
 * circular, and only a ref the section holds nothing under as one with `no
 * matching entry`.
 */
function resolveHeaderRef(
  raw: unknown,
  componentHeaders: Record<string, Record<string, unknown>> | undefined,
  headerName: string,
  operationContext: string,
  siblingDocs: SiblingDocs = 'override',
): HeaderObject | undefined {
  const site = `the response header "${headerName}" of ${operationContext}`;
  if (!isReferenceEntry(raw, 'headers', site)) return undefined;
  const followed = followReference<HeaderObject>(raw, 'headers', componentHeaders, siblingDocs);
  if (endsOnNonObject(followed, 'headers', site)) return undefined;
  if (followed.outcome === 'circular') {
    console.warn(
      `[oagen] Warning: Circular header $ref chain starting at "${followed.ref}" for response header ` +
        `"${headerName}" in ${operationContext}. Skipping the header.`,
    );
    return undefined;
  }
  if (followed.outcome === 'malformed') {
    console.warn(
      `[oagen] Warning: Malformed header $ref ${malformedRefOf(followed)} for response header "${headerName}" ` +
        `in ${operationContext}: a $ref must be a string. Skipping the header.`,
    );
    return undefined;
  }
  if (followed.outcome !== 'resolved') {
    console.warn(
      `[oagen] Warning: Unresolved header $ref "${followed.ref}" for response header "${headerName}" ` +
        `in ${operationContext}: no matching entry under components/headers. Skipping the header.`,
    );
    return undefined;
  }
  return followed.value;
}

export interface ResponseObject {
  description?: string;
  headers?: Record<string, RawHeaderObject>;
  content?: Record<string, { schema?: SchemaObject }>;
}

/**
 * The Path Item Object's fields that hold an operation, in the order the
 * operations of one path are read (`extractOperations`); a webhook's and a
 * callback's path item is read through the same fields
 * (`readPathItemEntries`), and so is every path item by the walk over the
 * sites the readers type (`readSchemaSites`). Any other key of a Path Item
 * holds no operation.
 */
export const HTTP_METHODS: HttpMethod[] = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];

/**
 * The `paths` map with every entry resolved to the Path Item it denotes —
 * the entry itself, or the `components/pathItems` item or the other `paths`
 * or `webhooks` entry its `$ref` leads to (OpenAPI 3.1; #422) — in document
 * order, through `resolvePathItemRef`, the resolver a `webhooks` entry goes
 * through too. A key starting with `x-` is
 * a specification extension of the Paths Object, not a path, and is
 * stepped over without a warning whatever its value; the `webhooks` map
 * takes no extensions, so `collectWebhookEntries` reads every key (#421).
 * Resolved once,
 * before any pass reads the map, so the model-name reservation
 * (`resolvePathModelBaseNames`), the API root (`documentApiRoot`) and the
 * operation loop all see the same items, and a referenced item's
 * operations, `parameters`, `servers`, `summary` and `description` are read
 * exactly as an inline item's (fields written beside the `$ref` are not, and
 * the resolver reports them). An entry the resolver rejects — not an
 * object, a non-string `$ref`, a ref that names no Path Item, a dangling
 * ref, a cycle — is warned about once, naming the path, and left out. Two
 * paths that `$ref` one entry, or one path that `$ref`s another, map to one
 * object, read once per path.
 */
function resolvePathItems(
  paths: Record<string, PathItem>,
  componentPathItems: Record<string, Record<string, unknown>> | undefined,
  webhooks: unknown,
): Record<string, PathItem> {
  const resolved: Record<string, PathItem> = {};
  for (const [path, raw] of Object.entries(paths)) {
    // A specification extension of the Paths Object, never a path item:
    // stepped over whatever its value, before the resolver can warn about it.
    if (path.startsWith('x-')) continue;
    const pathItem = resolvePathItemRef(raw, componentPathItems, { kind: 'path', key: path }, { paths, webhooks });
    if (pathItem) resolved[path] = pathItem as PathItem;
  }
  return resolved;
}

/**
 * Whether an `operationId` — as the document declares it, or as an
 * `operationIdTransform` returns it (#570) — names nothing: no ASCII letter
 * or digit is left once its trailing overload markers are stripped
 * (normalizeOperationIdForNaming), so it camel-cases to nothing — `''`,
 * `' '`, `'-'`, `'[1]'` and `'[1][2]'` alike, since every marker at the end
 * goes (#565). The one reading of the rule, so the document's id and what a
 * transform makes of it cannot be judged differently — and the reading a
 * webhook's `operationId` gets too (`collectWebhookEntries`, `buildWebhook`),
 * so a webhook and an operation declaring the same id are judged alike (#564).
 */
export function namesNothing(id: string): boolean {
  return toCamelCase(normalizeOperationIdForNaming(id)) === '';
}

/** The resolved `paths` map read for its operationIds (readOperationIds). */
interface OperationIdReading {
  /** `paths`, with every `operationId` that names nothing left out of its operation. */
  paths: Record<string, PathItem>;
  /** What each kept `operationId` names, by operation key (`${method} ${path}`): its operation's name. */
  names: ReadonlyMap<string, string>;
}

/**
 * The resolved `paths` map with every `operationId` that names nothing read
 * as absent, and the name every other one gives its operation, settled once
 * before any pass reads an `operationId`.
 *
 * An `operationId` names nothing when it has no ASCII letter or digit once
 * its trailing overload markers are stripped (namesNothing) — `' '`, `'-'`,
 * `'[1]'`, `'[1][2]'` — and, when an `operationIdTransform` is set, when what
 * the transform returns for one that names something names nothing by the
 * same reading, or is not a string at all (`(id) => id.split('.').at(1)`
 * returns `undefined` for `getPet`): the transform is asked for the name, so
 * its result is read as the document's `operationId` is (#570). The first
 * is left out silently and never handed to the transform; the second is
 * warned about once, by the document's id and the operation, since the
 * transform was given a name and made nothing of it. Either operation is
 * read as one without an `operationId`, as one declaring `''` always was:
 * named from its method and path, and renamed as a path-named operation when
 * that name collides (planOperations), its models named from its path, and
 * given no `Operation.operationId`, so `resolveOperations` derives its method
 * name from the path under either `operationNaming` (#526). A Path Item
 * without one is kept as it is; one with one is copied, its other operations
 * kept as they are.
 *
 * `names` is the one place the transform is called — once per operation,
 * with the id's trailing markers stripped (operationIdName) — so a transform
 * sees each id once and every pass after reads the one name it gave
 * (planOperations, through inferOperationName).
 */
function readOperationIds(
  paths: Record<string, PathItem>,
  operationIdTransform: ((id: string) => string) | undefined,
): OperationIdReading {
  const result: Record<string, PathItem> = {};
  const names = new Map<string, string>();
  for (const [path, pathItem] of Object.entries(paths)) {
    let item = pathItem;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (typeof op?.operationId !== 'string') continue;
      if (!namesNothing(op.operationId)) {
        const name: unknown = operationIdName(op.operationId, operationIdTransform);
        if (typeof name === 'string' && !namesNothing(name)) {
          names.set(`${method} ${path}`, name);
          continue;
        }
        const returned = typeof name === 'string' ? JSON.stringify(name) : String(name);
        console.warn(
          `[oagen] Warning: operationIdTransform returned ${returned}, which names nothing, for operationId ` +
            `"${op.operationId}" on ${method.toUpperCase()} ${path}; naming the operation from its path`,
        );
      }
      item = { ...item, [method]: { ...op, operationId: undefined } };
    }
    result[path] = item;
  }
  return { paths: result, names };
}

export interface OperationExtractionResult {
  services: Service[];
  inlineModels: Model[];
  /**
   * Where the operations' inline models came from — one bundle per response
   * and per request body that produced any — so a merge pass can rename a
   * copy that must not share its name and repoint exactly that operation's
   * references. List-envelope companions are not bundled:
   * `resolveEnvelopeCompanionNames` settles their names once and for all.
   */
  inlineModelBundles: InlineModelBundle[];
  /**
   * Every type reference a site shared through `components/responses` wrote
   * (`componentSite`: the component's fallback or error body, a secondary
   * body, a header) and each 2xx entry's `type` a component declares (typed
   * with its operation, never deferred), by identity — the parser's one
   * record of which sites a component owns, which the IR alone cannot tell
   * (`CardXMode` is a shared header's enum name wherever the component is
   * returned). The enum
   * collector reads it so an enum such a site carries steps by number from
   * the component's stem (`CardXMode2`), never by the status code or
   * fallback label that mounted the component, nor by the `Body` an
   * operation's own error body steps by: an error site — `errors[].type`, a
   * secondary body of an error entry, a `4XX`/`5XX` range's body — that is
   * not here is the operation's own, written as `<Op>Error<code>…`, and
   * steps to `…Body` (`collectInlineEnumsFromOperations`).
   */
  componentSites: ReadonlySet<TypeRef>;
  /**
   * Every `callbacks` map a `paths` operation declares, in document order,
   * for `extractCallbacks` to read after the webhooks are named (#382).
   */
  declaredCallbacks: DeclaredCallbacks[];
}

/** What each reading of the operations answers about the names its operations mint (`ownBodyNamesOf`), kept beside the result rather than on it: a reading is data, compared and copied as such. */
const ownBodyNamesByReading = new WeakMap<OperationExtractionResult, OwnBodyNames>();

/**
 * The operations' own definitions of a name, as `operations` — a reading
 * `extractOperations` returned — holds them: what each operation that mints
 * the name from its stem, and keeps it, holds under it (`OwnBodyNames`,
 * #712). For the webhooks and the callbacks, read after the operations: a
 * model of theirs the document names like an operation's own leaves the
 * name unless it is that operation's very model (`buildReceivedRequests`).
 * Answered from the rehearsal the pass read its bodies in, once more under
 * a stand-in only for an operation that holds the name asked for; absent
 * for a reading of a document without `paths`.
 */
export function ownBodyNamesOf(operations: OperationExtractionResult): OwnBodyNames | undefined {
  return ownBodyNamesByReading.get(operations);
}

/**
 * What `extractOperations` is told about the names two operations' bodies
 * both mint (`resolveBodyNameYields`, #683).
 */
export interface BodyNameSettling {
  /**
   * The names the passes that read the document after the operations mint
   * beside a reading of them — the webhooks, then the callbacks, each named
   * against every name the operations hold — so the number a given-up name
   * takes steps past those too. Called at most once, with the reading in
   * which the given-up names are set aside, and only when a name is given
   * up; a caller that reads neither leaves it out.
   */
  mintedAfter?: (operations: OperationExtractionResult) => Iterable<string>;
  /**
   * Set by `extractOperations` itself, never by a caller: the silent
   * reading that learns every name the pass mints when what the operations
   * give up to one another is set aside, whose result is read for its names
   * and thrown away.
   */
  setAside?: true;
}

/** A top-level `tags[]` entry as it appears in the OpenAPI document. */
export interface TagObject {
  name?: string;
  description?: string;
  externalDocs?: RawExternalDocs;
}

export function extractOperations(
  paths: Record<string, PathItem> | undefined,
  operationIdTransform?: (id: string) => string,
  componentSchemas?: Record<string, SchemaObject>,
  componentParameters?: Record<string, Record<string, unknown>>,
  componentRequestBodies?: Record<string, Record<string, unknown>>,
  componentModels?: Model[],
  documentTags?: TagObject[],
  componentExamples?: Record<string, Record<string, unknown>>,
  componentHeaders?: Record<string, Record<string, unknown>>,
  componentResponses?: Record<string, Record<string, unknown>>,
  componentFieldModels?: Model[],
  documentServers?: ServerEntry[],
  openapiVersion?: string,
  operationHints?: Record<string, OperationHint>,
  /** The component enums, whose names no deferred or item model may take (see `reserveEnumNames`). */
  componentEnums?: readonly Enum[],
  componentPathItems?: Record<string, Record<string, unknown>>,
  /** The document's `webhooks` map, as written, whose entries a `paths` entry's `$ref` may name. */
  documentWebhooks?: unknown,
  /** How a name two operations' bodies both mint is numbered (`BodyNameSettling`). */
  bodyNames?: BodyNameSettling,
  /** Reference targets for response schemas that have no SDK model. */
  document: Record<string, unknown> = {
    openapi: openapiVersion,
    paths,
    components: { schemas: componentSchemas, responses: componentResponses, headers: componentHeaders },
  },
): OperationExtractionResult {
  // The component models that carry `x-public-client: true`, for the type of
  // a request body that is one variant beside `null` (`loneVariantBesideNull`).
  if (componentSchemas) {
    const marked = (componentModels ?? []).filter((model) => isPublicClient(model)).map((model) => model.name);
    markedComponentModels.set(componentSchemas, new Set(marked));
  }
  if (!paths) {
    return { services: [], inlineModels: [], inlineModelBundles: [], componentSites: new Set(), declaredCallbacks: [] };
  }

  // Every pass below reads the resolved map: each entry as itself, or as the
  // Path Item its `$ref` leads to, with an entry that resolves to nothing
  // left out after one warning (see resolvePathItems), and an `operationId`
  // that names nothing — or that the operationIdTransform makes nothing of —
  // left out of its operation, every other one's name settled (see
  // readOperationIds).
  // What the transform returned for each id, so the silent reading below
  // (`namesInPlay`) hears the same answers without asking it again: a
  // transform sees each operation's id once.
  const transformedIds = new Map<string, string>();
  const { paths: resolvedPaths, names: operationIdNames } = readOperationIds(
    resolvePathItems(paths, componentPathItems, documentWebhooks),
    operationIdTransform &&
      ((id) => {
        const name = operationIdTransform(id);
        transformedIds.set(id, name);
        return name;
      }),
  );

  // Whether text written beside a `$ref` overrides the referenced component's
  // (OAS 3.1, and a version not recognised) or is ignored (OAS 3.0), for every
  // Reference Object the operations resolve (`followReference`): parameters,
  // request bodies, responses, headers and examples alike.
  const refSiblingDescriptions = siblingDocsMode(openapiVersion);

  // An API root the untagged paths sit under (`/api`, `/v1`) tells the
  // services apart no better than nothing, so untagged operations skip it
  // when their service and fallback name are taken from the path (see
  // documentApiRoot). Tagged operations are named exactly as before.
  const apiRoot = documentApiRoot(resolvedPaths);
  // Every operation's service and name are settled before any operation is
  // built (see planOperations), so the models of an operation whose
  // operationId the document reuses can follow the name it ends up with, and
  // no two such operations name their models alike (see
  // resolveReusedOperationIds). Nor do two operations whose distinct ids
  // clean to one stem (`createPet` beside `create_pet`): the one spelled as
  // the stem keeps it and every other one is path-named (see
  // resolveContestedOperationIdStems).
  const plan = planOperations(resolvedPaths, apiRoot, operationIdNames);
  const { modelOperationIds, sharedWith } = resolveReusedOperationIds(resolvedPaths, plan);
  resolveContestedOperationIdStems(resolvedPaths, plan, modelOperationIds, sharedWith);

  // Operations without an operationId — or left none by the reuse of their
  // own (see resolveReusedOperationIds) or by the contest of their stem (see
  // resolveContestedOperationIdStems) — name their inline models from the
  // path, and two distinct paths — or a path and an operationId, component
  // schema or component response — can produce the same name, so the prefix
  // for every such operation is decided up front (see resolvePathModelBaseNames).
  // The spec-wide registry of model shapes (`InlineModelRegistry`), seeded
  // with every name decided before the operations — the component models
  // and enums, the components' field models (a nested object, a map's
  // values; not among `componentModels`, see parseSpec) and the enums their
  // fields mint — and filled as the operations are read: each operation's
  // models once it is built, its array items as they are typed
  // (`typeInlineItems` settles them against it), the envelope companions
  // once named, and every enum the operations mint. The deferred schemas are
  // named against all of it last. Seeded before the component responses are
  // named, so the names an operation's array items settle on can be read
  // against a copy of it (`operationBodyModelNames`).
  const registry: ModelShapeRegistry = new Map();
  const registeredModels = [...(componentModels ?? []), ...(componentFieldModels ?? [])];
  // The component schemas' names, as the models carry them: a component
  // shares its name with no copy while deprecated, where a model a
  // component's field minted — among `componentModels` when the schema pass
  // lifted it, among `componentFieldModels` otherwise — still shares it
  // with a deprecated one (`InlineModelOwner.fieldMinted`, #441).
  const componentNames = new Set(Object.keys(componentSchemas ?? {}).map(resolveSchemaName));
  // Each seeded with the model itself: a declared model shares its name with
  // every shape it admits (`ownerShares`), an operation's with an identical
  // one only.
  for (const model of registeredModels) {
    if (registry.has(model.name)) continue;
    registry.set(model.name, {
      fingerprint: modelFingerprint(model),
      model,
      ...(componentNames.has(model.name) ? {} : { fieldMinted: true }),
    });
  }
  // Every enum name decided so far, held as names no model may take
  // (`reserveEnumNames`): the component enums', and every enum the component
  // models and the components' field models reference (an inline enum's
  // `EnumRef`, named before the enum collector may rename it; a `$ref` to a
  // component enum names one already held). None is an operation's. The
  // operations' own join once they are read, below.
  const enumRefsOf = (model: Model): string[] => collectModelTypeRefs(model).flatMap(collectEnumRefs);
  reserveEnumNames(registry, [...(componentEnums ?? []).map((e) => e.name), ...registeredModels.flatMap(enumRefsOf)]);

  // Every model name the operations' own inline request and success bodies
  // mint (see operationBodyModelNames), read once, and only when a name must
  // step past them: a component response's body
  // (resolveComponentResponseModelNames), or a path-derived prefix that
  // extends an operation's stem (resolvePathModelBaseNames).
  let operationBodyNames: string[] | undefined;
  const readOperationBodyNames = (): readonly string[] => {
    operationBodyNames ??= operationBodyModelNames(
      resolvedPaths,
      modelOperationIds,
      componentSchemas,
      componentResponses,
      componentRequestBodies,
      registry,
    );
    return operationBodyNames;
  };
  // The model name each component response's inline body takes, decided once
  // for every operation that returns it (see resolveComponentResponseModelNames),
  // past every name an operation's own inline body mints (read only when
  // there is a component to step).
  const componentResponseNaming = resolveComponentResponseModelNames(
    componentResponses,
    registeredModels,
    componentSchemas,
    Object.keys(componentResponses ?? {}).length > 0 ? readOperationBodyNames() : [],
  );
  const componentResponseModelNames = new Map(
    [...componentResponseNaming].map(([componentName, naming]) => [componentName, naming.name]),
  );
  const pathModelBaseNames = resolvePathModelBaseNames(
    resolvedPaths,
    componentModels,
    componentRequestBodies,
    componentResponseNaming,
    modelOperationIds,
    sharedWith,
    readOperationBodyNames,
  );

  /** Every operation built, by its plan key (`${method} ${path}`). */
  const operationsByKey = new Map<string, Operation>();
  const inlineModels: Model[] = [];
  const inlineModelBundles: InlineModelBundle[] = [];
  const envelopeCompanions: EnvelopeCompanion[] = [];
  /** The qualifier of the operation each companion was lifted under (`modelQualifier`), should a merge pass rename it. */
  const companionQualifiers = new Map<EnvelopeCompanion, string>();
  // Service name each tagged operation was grouped under, keyed by operation
  // identity. The path-prefix split moves operations between services, so
  // this is how a split-off service is traced back to the tag it came from.
  const tagServiceByOperation = new Map<Operation, string>();
  // Header, secondary-body, fallback-body, error-body and parameter schemas
  // are typed only after this loop, once every primary model is known
  // (`resolveDeferredInlineTypes`): their names must not collide with a
  // differently shaped component, request body or primary response of any
  // operation, or the later merge would overwrite the first. The registry
  // records which operation minted each model, and which operation's own
  // reference carries each enum name (`qualifierOf`), so a clash within one
  // operation can be told from one across two.
  const deferred: DeferredInlineType[] = [];
  const qualifierOf = new Map<Operation, string>();
  // Each success body a `components/responses` entry declares, typed with
  // its operation rather than deferred (`componentSites` below).
  const componentBodies: TypeRef[] = [];
  // Each operation's `callbacks` map, read after the webhooks (`extractCallbacks`).
  const declaredCallbacks: DeclaredCallbacks[] = [];
  // The definitions each Operation Object keeps for the copies its success
  // bodies declare (`KeptSuccessModels`, #672): one record per Operation
  // Object, not per path, so two paths that `$ref` one Path Item read its
  // bodies against the same definitions.
  const keptModels = new Map<OperationObject, KeptSuccessModels>();
  const keptModelsOf = (op: OperationObject): KeptSuccessModels => {
    let kept = keptModels.get(op);
    if (!kept) keptModels.set(op, (kept = { items: new Map(), secondaryBodies: new Map() }));
    return kept;
  };

  /**
   * Build the operation at `method` `path` into `sink` — the list its
   * deferred schemas join, the registry its array items are settled
   * against and the definitions its Operation Object keeps for its
   * success bodies' copies (`kept`). The loop below passes the document's
   * own; the rehearsal that reads what an operation's bodies mint
   * (`readBodies`) passes a list it throws away, a copy of the registry
   * and no kept definitions — the reading keeps a map of its own for the
   * items (`extractResponses`) — so nothing of it is kept, and no later
   * body folds onto a model the rehearsal built.
   */
  const buildAt = (
    path: string,
    pathItem: PathItem,
    method: HttpMethod,
    op: OperationObject,
    servers: ServerEntry[] | undefined,
    sink: {
      deferred: DeferredInlineType[];
      registry: ModelShapeRegistry;
      kept?: KeptSuccessModels;
    },
    yields?: BodyNameYields,
    /** An `operationId` to name the models from in place of the operation's own naming: the rehearsal's stand-in (`readBodies`). */
    namedFrom?: string,
    /** What each component response's body gives up, by the name it is shared under (`ResponseTypingContext.componentYields`). */
    componentYields?: ReadonlyMap<string, BodyNameYields>,
  ) => {
    // The first tag with a name (`serviceTag`), read from the list
    // `Operation.tags` carries, so the service is named from one of its
    // entries, and an entry that is not a string (`42`) never reaches
    // PascalCasing.
    const tag = serviceTag(op.tags);
    const apiRootLength = tag ? 0 : apiRootLengthOf(path, apiRoot);
    const serviceName = inferServiceName(path, tag, apiRootLength);
    const key = `${method} ${path}`;
    // A path that shares another's Operation Object names its models as that path does.
    const pathModelBaseName =
      pathModelBaseNames.get(sharedWith.get(key) ?? key) ?? derivePathModelBaseName(path, method);
    const built = buildOperation(
      method,
      path,
      op,
      // Everything read at path-item level — `parameters`, `servers`, and the
      // `summary`/`description` an operation falls back to — comes from this
      // one object: the entry itself, or the Path Item its `$ref` leads to,
      // resolved by `resolvePathItems` above (issues #300, #422). The
      // `parameters` are handed to each operation as written: each reads
      // them ahead of its own (`declaredParameterEntries`).
      pathItem.parameters,
      pathItem,
      pathModelBaseName,
      plan.operations.get(key)!.initialName,
      document,
      serviceName,
      componentSchemas,
      componentParameters,
      componentRequestBodies,
      componentExamples,
      componentHeaders,
      componentResponses,
      sink.deferred,
      servers,
      refSiblingDescriptions,
      componentResponseModelNames,
      // Same "METHOD /path" key the operation resolver uses for the rest of the hint.
      operationHints?.[`${method.toUpperCase()} ${path}`]?.pagination,
      registeredModels,
      sink.registry,
      namedFrom ?? modelOperationIds.get(key),
      yields,
      sink.kept,
      componentYields,
    );
    return { tag, serviceName, ...built };
  };

  // A name two operations' bodies would both mint — `createPet`'s nested
  // `draft_response` and the response of `createPetResponseDraft`, both
  // `CreatePetResponseDraftResponse` — is settled here, before any operation
  // is built: what each operation gives up, and the name it takes instead
  // (see resolveBodyNameYields); and so is a name one operation mints and
  // the document gives a model of another — `getPet`'s response and an
  // `object: get_pet_response` body `listDogs` returns, both
  // `GetPetResponse` (#712), whether `listDogs` writes that body inline or
  // mounts it from `components/responses`. The names are read off each
  // operation built on its own (`heldBodyNames`, `bodyNamesOf`) and each
  // mounted component response's body read on its own
  // (`componentBodyNames`), silently and into nothing that is kept: the
  // operation reports its problems once, when the loop below builds it, and
  // one that cannot be built says so there.
  const componentResponseNames = new Set(
    [...componentResponseNaming.values()].flatMap((naming) => [naming.name, ...naming.minted]),
  );
  type Built = ReturnType<typeof buildAt>;
  /**
   * Every operation as the rehearsal read it on its own, kept for the
   * passes read after the operations (`ownBodyNames`): the names its bodies
   * hold, the stand-in reading to tell the minted ones by, and what it
   * mints from its stem once that reading was made (`minted`).
   */
  const rehearsed: Array<{
    key: string;
    built: Built;
    standIn: () => Built;
    held: string[];
    minted?: ReadonlySet<string>;
  }> = [];
  // The names decided before the operations: the registry as it is seeded,
  // which every rehearsal reads a copy of, whenever it is made.
  const seededRegistry: ModelShapeRegistry = new Map(registry);
  const declaredNames: ReadonlySet<string> = new Set(seededRegistry.keys());
  const readBodies = (included: (key: string) => boolean, contested: (key: string) => boolean): OperationBodyNames[] =>
    rehearse(() => {
      const readings = rehearsed;
      readings.length = 0;
      for (const [path, pathItem] of Object.entries(resolvedPaths)) {
        for (const method of HTTP_METHODS) {
          const op = pathItem[method];
          const key = `${method} ${path}`;
          if (!op || !included(key)) continue;
          const build = (namedFrom?: string) =>
            buildAt(
              path,
              pathItem,
              method,
              op,
              undefined,
              { deferred: [], registry: new Map(seededRegistry) },
              undefined,
              namedFrom,
            );
          try {
            const built = build();
            const { models, enums } = heldBodyNames(built);
            readings.push({
              key,
              built,
              standIn: () => build(standInOperationId(built.modelQualifier)),
              held: [...models, ...enums],
            });
          } catch {
            // Left out: the loop below fails on it with the operation's own error.
          }
        }
      }
      // The body of each `components/responses` entry an operation mounts as
      // a 2xx, read on its own under the name it is shared under: a holder
      // of the names the document gives it, as an operation's own body is,
      // and of nothing an operation mints (`componentBodyNames`).
      const mountedNames = new Set(readings.flatMap(({ built }) => built.mounted.names));
      const mountedBodies = [...componentResponseNaming].flatMap(([componentName, { name }]) => {
        const schema = mountedNames.has(name)
          ? componentResponseBodySchema(componentName, componentResponses ?? {})
          : undefined;
        if (!schema) return [];
        const body = readComponentBody(schema, name, componentSchemas);
        return [{ key: componentBodyKey(componentName), name, schema, body, held: componentBodyHeldNames(body) }];
      });
      // Built once more under a stand-in for its stem, to tell the names it
      // mints from its stem from the ones the document gives (`bodyNamesOf`),
      // where the two can be told apart to any effect: an operation whose
      // stem contains another's or is contained in one (`contested`), and
      // an operation or a component's body that holds a name another one
      // holds too (`namesHeldAcrossStems`).
      const shared = namesHeldAcrossStems([
        ...readings.map(({ built, held }) => ({ stem: built.modelQualifier, names: held })),
        ...mountedBodies.map(({ key, held }) => ({ stem: key, names: held })),
      ]);
      const bodies: OperationBodyNames[] = [];
      for (const reading of readings) {
        const { key, built, standIn, held } = reading;
        if (!contested(key) && !held.some((name) => shared.has(name))) continue;
        try {
          const names = bodyNamesOf(key, built, standIn(), declaredNames);
          reading.minted = new Set([...names.models, ...names.enums]);
          bodies.push(names);
        } catch {
          // Left out, as above.
        }
      }
      for (const { key, name, schema, body, held } of mountedBodies) {
        if (!held.some((heldName) => shared.has(heldName))) continue;
        const standIn = readComponentBody(schema, standInComponentBodyName(name), componentSchemas);
        bodies.push(componentBodyNames(key, body, standIn, declaredNames));
      }
      return bodies;
    });
  // The number a given-up name takes is the first one free among every name
  // in play, and a name is in play wherever a site mints it: another
  // operation's body, an envelope companion, a parameter's enum, a header,
  // parameter, fallback, error or secondary-body model named after this
  // loop, a webhook's or a callback's payload named after this pass
  // (`bodyNames.mintedAfter`). So the pass itself is read once more, silently
  // and only when a name is given up, with the given-up models set aside
  // under names no site can mint (`setAside`): every other site is then
  // named as it is named with them out of the way, and a number none of
  // those names is changes none of them.
  const namesInPlay = (): string[] =>
    rehearse(() => {
      const setAside = extractOperations(
        paths,
        operationIdTransform && ((id) => transformedIds.get(id)!),
        componentSchemas,
        componentParameters,
        componentRequestBodies,
        componentModels,
        documentTags,
        componentExamples,
        componentHeaders,
        componentResponses,
        componentFieldModels,
        documentServers,
        openapiVersion,
        operationHints,
        componentEnums,
        componentPathItems,
        documentWebhooks,
        { setAside: true },
        document,
      );
      return [
        ...registry.keys(),
        ...componentResponseNames,
        ...typeNamesOf(setAside),
        ...(bodyNames?.mintedAfter?.(setAside) ?? []),
      ];
    });
  const bodyNameYields = resolveBodyNameYields(
    resolvedPaths,
    modelOperationIds,
    sharedWith,
    pathModelBaseNames,
    readBodies,
    bodyNames?.setAside ? undefined : namesInPlay,
  );
  // What each component response's body gives up, by the name it is shared
  // under: one answer for the component, applied wherever it is mounted.
  const componentYields = new Map<string, BodyNameYields>();
  for (const [componentName, { name }] of componentResponseNaming) {
    const given = bodyNameYields.get(componentBodyKey(componentName));
    if (given) componentYields.set(name, given);
  }

  /** Each operation's own models and the types its own bodies are read through, by key, as the loop below builds them (`ownBodyNames`). */
  const ownBodies = new Map<string, { models: Model[]; refs: TypeRef[] }>();
  for (const [path, pathItem] of Object.entries(resolvedPaths)) {
    // Read once per Path Item so a problem in its `servers` is reported once,
    // not once per operation. The operations that inherit it share the array,
    // the way `responseHeaders` shares its list with `successResponses`.
    const pathLevelServers = extractServerList(pathItem.servers, `path item ${path}`);

    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!op) continue;

      const key = `${method} ${path}`;
      const servers = operationServers(
        extractServerList(op.servers, `operation ${operationLabel(op, path, method)}`),
        pathLevelServers,
        documentServers,
      );

      const {
        tag,
        serviceName,
        operation,
        inlineModels: opModels,
        inlineModelBundles: opBundles,
        envelopeCompanions: opCompanions,
        operationQualifier,
        modelQualifier,
        componentBodies: opComponentBodies,
        mounted: opMounted,
        declaredCallbacks: opCallbacks,
      } = buildAt(
        path,
        pathItem,
        method,
        op,
        servers,
        { deferred, registry, kept: keptModelsOf(op) },
        // A path that shares another's Operation Object gives up what that path does.
        bodyNameYields.get(sharedWith.get(key) ?? key),
        undefined,
        componentYields,
      );
      ownBodies.set(key, {
        models: ownBodyModels(opModels, opCompanions ?? [], opMounted),
        refs: ownBodyTypeRefs(operation, opComponentBodies, opCompanions ?? []),
      });
      inlineModels.push(...opModels);
      componentBodies.push(...opComponentBodies);
      if (opCallbacks) declaredCallbacks.push(opCallbacks);
      // The operation's models join the registry under its qualifier, so a
      // later operation's items and every deferred schema step around them;
      // its settled item models are already there (`typeInlineItems`).
      registerInlineModels(registry, opModels, operationQualifier);
      qualifierOf.set(operation, operationQualifier);
      inlineModelBundles.push(...opBundles);
      if (opCompanions) {
        envelopeCompanions.push(...opCompanions);
        // Qualified as the operation's own models are.
        for (const companion of opCompanions) companionQualifiers.set(companion, modelQualifier);
      }
      // Same truthiness check as inferServiceName: for a tagged operation the
      // service name *is* the normalized tag, so it doubles as the lookup key.
      if (tag) tagServiceByOperation.set(operation, serviceName);
      operationsByKey.set(key, operation);
    }
  }

  // Companion models of list envelopes are named once every list operation is
  // known, so copies of one envelope shape can share a model. They take their
  // final names before any deferred schema is named, so a fallback variant
  // titled `ListMetadata` steps around the companion a primary response's
  // `list_metadata` becomes, instead of the later merge keeping whichever has
  // more fields under one name.
  const companionFolds = new Map<EnvelopeCompanion, EnvelopeCompanion>();
  const companionModels = resolveEnvelopeCompanionNames(
    envelopeCompanions,
    componentModels,
    companionFolds,
    componentNames,
  );
  inlineModels.push(...companionModels);
  // Each companion that kept its models is a site of its own, owning its
  // envelope field and the envelope field of every operation whose copy
  // folded onto it, so a merge pass that must rename one of its models (a
  // deprecated companion named like a live component field's model, say)
  // repoints every operation sharing it and nothing else.
  inlineModelBundles.push(
    ...companionBundles(envelopeCompanions, companionModels, companionFolds, companionQualifiers),
  );

  // Headers, secondary bodies, fallback bodies, error bodies and parameters
  // are named last, in the order below, against every name in the registry —
  // the component models and enums, the components' field models, every
  // request body, primary response, item and companion model — and against
  // every enum name decided so far: the component enums, and every enum
  // those models' fields or the operations' references — a parameter in any
  // location, a body, a response of any kind, a response header, the
  // pagination item type and envelope fields (`collectOperationTypeRefs`) —
  // carry (an inline enum's `EnumRef`, named before the enum collector may
  // rename it). An enum one of an operation's own references carries is
  // registered as that operation's, so a deferred model of the operation
  // that derives the name is qualified by location, as one that clashes
  // with the operation's models is; a model's field enums are its
  // operation's, a companion's no one's. So none of them takes a name one
  // of those owns, whichever comes first in the document, and no model is
  // ever named like an enum.
  registerInlineModels(registry, companionModels);
  for (const model of inlineModels) reserveEnumNames(registry, enumRefsOf(model), registry.get(model.name)?.operation);
  for (const [op, qualifier] of qualifierOf) {
    reserveEnumNames(registry, collectOperationTypeRefs(op).flatMap(collectEnumRefs), qualifier);
  }
  // The sites a `components/responses` entry declares (`componentSite`) are
  // named first, component by component in the order the components' bodies
  // were settled (`resolveComponentResponseModelNames`), then every
  // operation's own, each in document order: so of two components whose
  // sites derive one name the one settled first keeps it (`Card`'s `X-Meta`
  // is `CardXMeta`, `CardX`'s `Meta` `CardXMeta2`), and an operation's own
  // site that derives a component's name steps past it (`CardGetCardXMeta`),
  // whatever the order of the paths (workos/oagen#423). A component is
  // ranked by the name its body is shared under, which its sites carry
  // (`componentSite`) and no other component's body takes.
  const componentRanks = new Map([...componentResponseNaming.values()].map(({ name }, rank) => [name, rank]));
  const rankOf = ({ componentSite }: DeferredInlineType): number =>
    componentSite === undefined ? componentRanks.size : (componentRanks.get(componentSite) ?? componentRanks.size);
  const namingOrder = [...deferred].sort((a, b) => rankOf(a) - rankOf(b));
  // An enum a deferred site types — a body that is itself an inline enum or
  // an array of one, or an enum nested in a model the site mints (the `x`
  // field of a 404 body) — is named only when the site is resolved, after
  // the models of every site named before it; reserved now
  // (`deferredEnumNames`), a deferred model of the same name steps past it
  // whichever of the two the document declares first — an object 404 body
  // to `GetPetError404Body`, a parameter or header object of another
  // operation to its operation-qualified name (`SearchPetsError404ListNotesX`)
  // — as it steps past every other enum in play, so a model never keeps an
  // enum's name.
  for (const item of namingOrder) reserveEnumNames(registry, deferredEnumNames(item), registryOwner(item));
  const deferredTypes = resolveDeferredInlineTypes(deferred, registry, namingOrder, componentYields);
  inlineModels.push(...deferredTypes.models);
  // The root every component-shared site wrote, by identity (every target of
  // a site carries the one TypeRef its resolution produced), and each
  // success body a component declares, for the enum collector
  // (`OperationExtractionResult.componentSites`).
  const componentSites = new Set<TypeRef>(componentBodies);
  for (const item of deferred) {
    if (item.componentSite === undefined) continue;
    for (const target of item.targets) if (target.type) componentSites.add(target.type);
  }
  // Each deferred schema is a site of its own (the references it wrote, the
  // models it minted). A reference any site wrote by sharing another site's
  // model — a deferred body or header the registry matched to a primary
  // body's model or a companion's, an array body's items it matched to an
  // earlier operation's model — joins that site's roots, so a merge pass
  // that renames the model (a deprecated copy named like a live one)
  // repoints every response, header and array that shares it along with
  // the site's own references.
  inlineModelBundles.push(...deferredTypes.bundles);
  attachSharedRefs(inlineModelBundles, new Set(registeredModels.map((model) => model.name)));

  const declaredTags = indexDocumentTags(documentTags);
  // Each service the plan settled, its operations under the names they
  // settled on (see planOperations).
  const services: Service[] = Array.from(plan.services.entries()).map(([name, keys]) => {
    const operations = keys.map((key) => {
      const operation = operationsByKey.get(key)!;
      operation.name = plan.operations.get(key)!.name;
      return operation;
    });
    const { description, externalDocs } = resolveServiceDocs(name, operations, tagServiceByOperation, declaredTags);
    // Omit each key entirely when no tag gives it so the IR shape is
    // unchanged for documents without tag descriptions or links.
    return {
      name,
      ...(description !== undefined ? { description } : {}),
      ...(externalDocs !== undefined ? { externalDocs } : {}),
      operations,
    };
  });

  // Each member of a body group gets the type of the field of the request
  // body that it names (`settleBodyGroupMembers`). Each operation has its
  // models now. `parseSpec` asks again after the merge passes, which can
  // rename a model or an enum, and prints the warnings then.
  settleBodyGroupMembers(services, [...registeredModels, ...inlineModels], { report: false });

  // What the passes read after the operations ask of a name they would
  // take (`ownBodyNamesOf`): the operations that mint it from their stem —
  // told by the stand-in reading, made now for an operation the contest
  // above had no reason to read twice — less the one that gave it up to
  // another, each with what its own bodies hold under the name in the IR as
  // it stands. A name decided before the operations (`declaredNames`) is
  // its owner's, whatever an operation's stem spells: the operation's own
  // body is settled against the component by the merge passes, and so is
  // every other copy — a payload variant the component admits still folds
  // onto it — so no operation holds it, here as in the contest
  // (`bodyNamesOf`).
  const ownBodyNames: OwnBodyNames = (name) =>
    rehearse(() => {
      const definitions: OwnBodyDefinition[] = [];
      if (declaredNames.has(name)) return definitions;
      for (const reading of rehearsed) {
        if (!reading.held.includes(name)) continue;
        if (reading.minted === undefined) {
          try {
            const names = bodyNamesOf(reading.key, reading.built, reading.standIn(), declaredNames);
            reading.minted = new Set([...names.models, ...names.enums]);
          } catch {
            reading.minted = new Set();
          }
        }
        const own = ownBodies.get(reading.key);
        if (!own || !reading.minted.has(name) || bodyNameYields.get(reading.key)?.has(name)) continue;
        const models = own.models.filter((model) => model.name === name);
        const enums = new Set<EnumRef>();
        for (const ref of [...own.refs, ...own.models.flatMap(collectModelTypeRefs)]) {
          walkTypeRef(ref, { enum: (enumRef) => void (enumRef.values && enumRef.name === name && enums.add(enumRef)) });
        }
        if (models.length > 0 || enums.size > 0) definitions.push({ models, enums: [...enums] });
      }
      return definitions;
    });

  const reading: OperationExtractionResult = {
    services,
    inlineModels,
    inlineModelBundles,
    componentSites,
    declaredCallbacks,
  };
  ownBodyNamesByReading.set(reading, ownBodyNames);
  return reading;
}

/** What `planOperations` settles for one operation. */
interface PlannedOperation {
  /** The name it starts with: its `operationId`'s, else the one its method and path give it (`inferOperationName`). */
  initialName: string;
  /** The name it ends with, unique within its service (`disambiguateOperationNames`). */
  name: string;
  /** The API root its path sits under for naming: none for a tagged operation, whose service is its tag. */
  rootLength: number;
}

/** Every operation's plan, and every service's operations, by key (`${method} ${path}`), services in IR order. */
interface OperationPlan {
  operations: Map<string, PlannedOperation>;
  services: Map<string, string[]>;
}

/**
 * Settle the service and the name of every operation before any operation is
 * built, so an operation's models can follow the name it ends up with
 * (resolveReusedOperationIds). Each operation starts in the service its tag
 * or its path gives it (inferServiceName), under the name its `operationId`
 * gives it — settled once, `operationIdTransform` applied, before this pass
 * (readOperationIds) — or its method and path give it (inferOperationName).
 * Then a tagged service whose tag groups
 * operations from several first path segments — `/organizations` and
 * `/organization_domains` both tagged `organizations` — is split into one
 * service per segment, decided over the tagged operations alone, so an
 * untagged operation the service picked up by path never moves its tagged
 * siblings (splitTaggedServices); and the names within each service are made
 * unique, since several operations can take one name — several `list`
 * endpoints in `UserManagement`, for users, invitations and auth factors
 * (disambiguateOperationNames, whose warnings are given here).
 *
 * Both passes read nothing of an operation but its name, path and method,
 * so they run on stand-ins that carry those, and each operation built
 * afterwards takes the service and the name the passes gave its stand-in.
 */
function planOperations(
  paths: Record<string, PathItem>,
  apiRoot: readonly string[],
  operationIdNames: ReadonlyMap<string, string>,
): OperationPlan {
  const serviceMap = new Map<string, Operation[]>();
  const started = new Map<Operation, { key: string; initialName: string }>();
  // Service name each tagged operation was grouped under, keyed by operation
  // identity, so a split-off service is traced back to the tag it came from.
  const tagServiceByOperation = new Map<Operation, string>();
  // Operations named from the method and path rather than an operationId.
  // Only these may be renamed when names collide within a service (see
  // disambiguateOperationNames); a name taken from an operationId is kept as is.
  const pathNamed = new Set<Operation>();
  for (const [path, pathItem] of Object.entries(paths)) {
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!op) continue;
      // The same reading the operation loop of extractOperations makes.
      const tag = serviceTag(op.tags);
      const apiRootLength = tag ? 0 : apiRootLengthOf(path, apiRoot);
      const serviceName = inferServiceName(path, tag, apiRootLength);
      const name = inferOperationName(method, path, operationIdNames.get(`${method} ${path}`), apiRootLength);
      const stub = { name, path, httpMethod: method } as Operation;
      started.set(stub, { key: `${method} ${path}`, initialName: name });
      if (tag) tagServiceByOperation.set(stub, serviceName);
      if (!op.operationId) pathNamed.add(stub);
      const ops = serviceMap.get(serviceName) ?? [];
      ops.push(stub);
      serviceMap.set(serviceName, ops);
    }
  }

  splitTaggedServices(serviceMap, tagServiceByOperation);
  const rootLengthOf = (op: Operation) => (tagServiceByOperation.has(op) ? 0 : apiRootLengthOf(op.path, apiRoot));
  for (const [serviceName, operations] of serviceMap) {
    disambiguateOperationNames(operations, pathNamed, serviceName, rootLengthOf);
  }

  const operations = new Map<string, PlannedOperation>();
  for (const [stub, { key, initialName }] of started) {
    operations.set(key, { initialName, name: stub.name, rootLength: rootLengthOf(stub) });
  }
  const services = new Map(
    [...serviceMap].map(([serviceName, stubs]) => [serviceName, stubs.map((stub) => started.get(stub)!.key)] as const),
  );
  return { operations, services };
}

/**
 * What a document tag contributes to the service it names. Both keys are
 * absent when the tag declares neither, so a declared-but-undocumented tag is
 * an empty record — still an entry in the index, which is what marks its
 * service as one that must not borrow another tag's wording.
 */
interface TagDocs {
  description?: string;
  externalDocs?: ExternalDocs;
}

/**
 * `base` with each doc field it lacks filled in from `extra`; a field `base`
 * already has is kept. The one rule for combining tag docs — among duplicate
 * tags in the index and among the tags a split-off service inherits from —
 * so `description` and `externalDocs` cannot resolve by different rules.
 */
function fillMissingTagDocs(base: TagDocs, extra: TagDocs): TagDocs {
  return { ...extra, ...base };
}

/**
 * Index the document's top-level `tags[]` by the service name each tag
 * produces, so a tag spelled `user_management`, `User Management`, or
 * `user-management` all map to the `UserManagement` service. Every named tag
 * is indexed — with its description when it declares a non-blank one, with
 * its `externalDocs` when it declares a usable one, and as an empty record
 * otherwise — because a declared-but-undocumented tag still marks its service
 * as one that must not borrow another tag's wording. When several tags
 * normalize to the same service name, each field is taken from the first of
 * them that gives it, so adding a link to one spelling never changes which
 * description the service shows.
 *
 * `parseSpec` ignored `tags` entirely before descriptions were read, so a
 * document with a malformed value — `tags` written as an object, a `null`
 * entry, a numeric `name` — used to parse and must keep parsing. Anything
 * that cannot be matched is skipped rather than thrown on, and a malformed
 * `externalDocs` is dropped the same way (see `readExternalDocs`).
 */
function indexDocumentTags(documentTags: unknown): Map<string, TagDocs> {
  return new Map(
    extractDocumentTags(documentTags).map(({ serviceName, description, externalDocs }) => [
      serviceName,
      {
        ...(description !== undefined ? { description } : {}),
        ...(externalDocs !== undefined ? { externalDocs } : {}),
      },
    ]),
  );
}

/**
 * The top-level `tags[]` of the document as `ApiSpec.tags` has them: one entry
 * for each service name that the tags give, in the order in which each name
 * first shows.
 *
 * This function is the one reader of `tags[]`. `indexDocumentTags` makes its
 * index from the result, so the docs of a service and the docs in
 * `ApiSpec.tags` obey the same rules:
 *
 * - An entry that is not an object is skipped. An entry with no `name`, or
 *   with a `name` that is not a string, is skipped. No error is thrown.
 * - A tag with a name that gives no service name (`-`) is skipped. No
 *   operation gets its service from such a tag (see `serviceTag`).
 * - `description` is kept only when it has text. `externalDocs` is kept only
 *   when it is usable (see `readExternalDocs`).
 * - When two or more spellings give one service name, the entry keeps the
 *   first spelling as `name`. It takes each docs field from the first
 *   spelling that gives the field (see `fillMissingTagDocs`).
 */
export function extractDocumentTags(documentTags: unknown): DocumentTag[] {
  const byServiceName = new Map<string, DocumentTag>();
  if (!Array.isArray(documentTags)) return [];
  for (const tag of documentTags as unknown[]) {
    if (typeof tag !== 'object' || tag === null) continue;
    const { name, description, externalDocs } = tag as TagObject;
    if (typeof name !== 'string' || name === '') continue;
    const serviceName = toPascalCase(name);
    if (serviceName === '') continue;
    const described = typeof description === 'string' && description.trim() !== '';
    const docs: TagDocs = { ...(described ? { description } : {}), ...externalDocsEntry(externalDocs) };
    const earlier = byServiceName.get(serviceName);
    const { description: text, externalDocs: link } = earlier ? fillMissingTagDocs(earlier, docs) : docs;
    byServiceName.set(serviceName, {
      name: earlier?.name ?? name,
      serviceName,
      ...(text !== undefined ? { description: text } : {}),
      ...(link !== undefined ? { externalDocs: link } : {}),
    });
  }
  return [...byServiceName.values()];
}

/**
 * Pick a service's docs — its `description` and `externalDocs` — from the
 * document's tags. Both fields go through this one path so they cannot
 * resolve to different tags by different rules.
 *
 * A service whose own name is a declared tag is documented by that tag alone:
 * its description and link when it has them, nothing otherwise. Another tag's
 * wording is never borrowed for it — operations tagged `api_keys` that the
 * path-prefix split merges into `UserManagement` must not label that service
 * "API keys".
 *
 * A service whose own name is not declared is one the split carved out of a
 * tag (e.g. `OrganizationDomains` from operations tagged `organizations`); it
 * inherits each field on its own from the first tag its operations carry that
 * gives it: the description of the first described tag, the link of the first
 * linked one, which need not be the same tag. Path-named services whose
 * operations have no tag carry nothing and stay undocumented.
 */
function resolveServiceDocs(
  serviceName: string,
  operations: Operation[],
  tagServiceByOperation: Map<Operation, string>,
  declaredTags: Map<string, TagDocs>,
): TagDocs {
  const declared = declaredTags.get(serviceName);
  if (declared !== undefined) return declared;
  let docs: TagDocs = {};
  for (const op of operations) {
    const tagService = tagServiceByOperation.get(op);
    if (tagService === undefined) continue;
    const inherited = declaredTags.get(tagService);
    if (inherited !== undefined) docs = fillMissingTagDocs(docs, inherited);
  }
  return docs;
}

/**
 * Words that mark where an API is mounted rather than naming a resource.
 * Deliberately tiny: `mountRules` regroup whatever this does not cover.
 */
const API_MARKER_SEGMENTS: ReadonlySet<string> = new Set(['api', 'rest']);

/**
 * Whether a path segment marks the API root rather than naming a resource:
 * one of API_MARKER_SEGMENTS in any case, or a version such as `v1`,
 * `v2beta`, `1.0` or `2010-04-01`.
 */
function isApiMarkerSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return API_MARKER_SEGMENTS.has(lower) || /^v\d/.test(lower) || /^\d+([.-]\d+)*$/.test(lower);
}

/** Leading literal segments of a path through its last API marker; `0` without one. */
function pathRootLength(segments: readonly string[]): number {
  let length = 0;
  for (let i = 0; i < segments.length && !isParameterSegment(segments[i]); i++) {
    if (isApiMarkerSegment(segments[i])) length = i + 1;
  }
  return length;
}

/**
 * The API root the document's untagged operations sit under, as path
 * segments: `['api', 'v1']` for a document whose untagged paths all start
 * with `/api/v1/`, `[]` when there is none. Untagged operations skip it when
 * their service and fallback name are taken from the path.
 *
 * Each untagged operation's path contributes its own root — its leading
 * literal segments through the last API marker (see isApiMarkerSegment), so
 * `/api/v1/notes` contributes `api/v1`, `/wiki/rest/api/content` contributes
 * `wiki/rest/api`, `/api/user_management/users` contributes `api` alone and
 * `/api/{tenant}/notes` contributes `api`, a parameter ending the run. The
 * document root is the longest marker-terminated prefix shared, compared
 * verbatim, by every contribution that no other contribution extends:
 * `/api/v1/…` beside `/api/v2/…` gives `api`, and `/v1/…` beside `/v2/…`
 * gives nothing, so the two versions stay apart instead of merging into one
 * service per resource. A contribution that is a prefix of another —
 * `/api/openapi.json` or `/api/admin/users` beside `/api/v1/notes` — does not
 * shorten the root to `api` for every path: it skips only its own `api`
 * (see apiRootLengthOf), and `/api/v1/notes` stays `Notes` rather than
 * landing in `V1`. Only a second version disagrees with the first, and that
 * alone is what needs the shorter root.
 *
 * A path with no marker at all (`/health`, `/openapi.json`) contributes
 * nothing: it sits outside any root and keeps its own first segment, and it
 * does not switch the root off for the rest of the document (see
 * apiRootLengthOf). A shared prefix without a marker is therefore kept whole
 * — `/user_management/users` and `/user_management/invitations` stay one
 * `UserManagement` service — because a module prefix every path shares is
 * the service, not noise, and nothing but the word tells it from `/api`.
 * Tagged operations never take part, since only path-named services use the
 * root; nor do path items that declare no operation.
 */
function documentApiRoot(paths: Record<string, PathItem>): string[] {
  const contributions: string[][] = [];
  for (const [path, pathItem] of Object.entries(paths)) {
    // Same read as the service naming above: a tag with a name names the service.
    const hasUntaggedOperation = HTTP_METHODS.some((method) => {
      const op = pathItem[method];
      return Boolean(op) && serviceTag(op?.tags) === undefined;
    });
    if (!hasUntaggedOperation) continue;
    const segments = pathSegments(path);
    const own = segments.slice(0, pathRootLength(segments));
    if (own.length > 0) contributions.push(own);
  }
  // Every strict prefix of a contribution, so a contribution another one
  // extends can be left out. Segments never contain `/`, so the join is exact.
  const extended = new Set<string>();
  for (const own of contributions) {
    for (let length = 1; length < own.length; length++) extended.add(own.slice(0, length).join('/'));
  }
  let root: string[] | undefined;
  for (const own of contributions) {
    if (extended.has(own.join('/'))) continue;
    if (root === undefined) {
      root = own;
      continue;
    }
    root = root.slice(0, sharedPrefixLength(root, own));
  }
  if (root === undefined) return [];
  return root.slice(0, pathRootLength(root));
}

/** How many leading segments two paths share, compared verbatim. */
function sharedPrefixLength(a: readonly string[], b: readonly string[]): number {
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
  return shared;
}

/**
 * How many leading segments of a path are the document's API root: as much
 * of the path's own root (pathRootLength) as the document root shares,
 * compared verbatim. For a path that starts with the whole root that is the
 * root's length; for one that stops short of it — `/api/openapi.json` under a
 * root of `api/v1` — it is the path's own `api`, skipped for that path alone;
 * and `0` for a path outside the root, which is named as if the document had
 * none. The two roots are prefixes of one contribution whenever the path is
 * untagged, so what they share always ends on a marker.
 */
function apiRootLengthOf(path: string, apiRoot: readonly string[]): number {
  const segments = pathSegments(path);
  return sharedPrefixLength(apiRoot, segments.slice(0, pathRootLength(segments)));
}

/**
 * Index of the segment a path-named service takes its name from, among the
 * segments readPath reads. Under an API root it is the first literal segment
 * after the root, so `/v1/notes` and `/v1/{teamId}/notes` both name `Notes`;
 * when nothing literal follows the root, the first segment, so `/api` and
 * `/api/{id}` name `Api` as they always did rather than `Default`. The
 * fallback operation name skips the same segment (see inferResourceFromPath),
 * so it is never echoed as `Api.getApi`.
 *
 * The verb of a custom method is not a resource and never names a service:
 * `/v1/{name}:cancel` stays in `V1` beside `/v1/{name}`, and `/api/v1:reset`
 * lands in `Api`, where the slash-written `/v1/{name}/cancel` names
 * `Cancel`. The resource it is written on is still found first when there is
 * one, so `/v1/pets:batchGet` names `Pets` like `/v1/pets`.
 *
 * Without a root (`apiRootLength` of 0: a root-less document, a path outside
 * the root, or a tagged operation) it is always the first segment, parameter
 * or not, so every such operation is named exactly as before this rule
 * existed: an untagged `/{tenant}/users` stays `Default.listUsers`.
 */
function serviceSegmentIndex(path: string, apiRootLength: number): number {
  if (apiRootLength === 0) return 0;
  const index = readPath(path).findIndex(
    (segment, i) => i >= apiRootLength && !isParameterSegment(segment.text) && !segment.customMethod,
  );
  return index === -1 ? 0 : index;
}

/**
 * The tag an operation's service is named from: the first entry of the
 * `tags` the IR carries (`extractTags`) that still has a name once
 * PascalCased, so `['-', 'Notes']` lands in `Notes` while `tags` keeps the
 * `-`. `undefined` when no entry has one: the operation is then named from
 * its path, as an untagged one is.
 */
function serviceTag(tags: unknown): string | undefined {
  return extractTags(tags)?.find((tag) => toPascalCase(tag) !== '');
}

/**
 * The service an operation belongs to: its first tag with a name
 * (`serviceTag`), else a path segment.
 *
 * The path fallback takes the first literal segment after the API root the
 * document sits under (`apiRootLength`, see documentApiRoot): `/widgets/{id}/sub`
 * is `Widgets`, and so are `/api/widgets` and `/api/{tenant}/widgets` when the
 * root is `/api`, instead of the whole API collapsing into one `Api` service.
 * When nothing literal follows the root — the path is the root itself, or
 * only parameters come next — the first segment names the service as it
 * always did, so `/api` and `/api/{id}` land in `Api` rather than in `Default`.
 * The verb of a custom method is read past (see serviceSegmentIndex), so
 * `/v1/{name}:cancel` lands in `V1` as well.
 */
function inferServiceName(path: string, tag: string | undefined, apiRootLength: number): string {
  // Prefer OpenAPI tag when available — tags represent the logical grouping
  // (e.g., "multi-factor-auth" for /auth/factors/* endpoints).
  if (tag) {
    return toPascalCase(tag);
  }
  const first = pathSegments(path)[serviceSegmentIndex(path, apiRootLength)] ?? 'Default';
  // Skip path params
  if (isParameterSegment(first)) return 'Default';
  return toPascalCase(first);
}

/**
 * The service a tagged operation is split off to, named from its first path
 * segment: `/organization_domains/{id}` → `OrganizationDomains`. A path whose
 * first segment is a parameter, or that has no segment at all (`/`), has
 * nothing to be split on and names the service it is already in, so
 * `/{tenant}/notes` beside `/notes` under one tag stays put.
 */
function splitSegmentService(op: Operation, serviceName: string): string {
  const first = pathSegments(op.path)[0];
  return first === undefined || isParameterSegment(first) ? serviceName : toPascalCase(first);
}

/**
 * The service an operation lands in once the service it was grouped under
 * (`serviceName`: its tag, else the segment its path named) is known in full.
 *
 * A tagged operation moves to the service its own first segment names (see
 * splitSegmentService) only when the operations carrying its tag sit under
 * more than one first segment — `segmentServices`, the first-segment services
 * of that service's tagged operations alone. A tag whose operations all share
 * one first segment keeps them together even when that segment is not the
 * tag: `/api/v1/notes` tagged `notes` stays in `Notes`, not `Api`.
 *
 * An untagged operation keeps the service its path named: the segment it
 * would be split on is the one it was named from, so it can neither cause
 * nor prevent a split, nor be moved by one.
 */
function resolveServiceName(
  op: Operation,
  serviceName: string,
  tagged: boolean,
  segmentServices: ReadonlySet<string>,
): string {
  if (!tagged || segmentServices.size <= 1) return serviceName;
  return splitSegmentService(op, serviceName);
}

/**
 * Split each service whose tag groups operations from several first path
 * segments into one service per segment: `/organizations` and
 * `/organization_domains` both tagged `organizations` become `Organizations`
 * and `OrganizationDomains`. A part named like a service that already exists
 * — another tag's, or one named from a path — joins it.
 *
 * Every operation's destination is decided by resolveServiceName from the
 * grouping as it stands before any service is split, over each service's
 * tagged operations alone. So an untagged operation a tagged service picked
 * up by path — `/api/v1/notes/{noteId}/export` beside `/api/v1/notes` tagged
 * `notes` — does not add a second segment to the tag's set and move the
 * tagged operations into `Api` (issue #287), and operations a split moves
 * into another tag's service do not add a segment to that tag's set either,
 * whichever service the document lists first.
 *
 * Mutates `serviceMap`: a split service is removed and each of its parts is
 * appended under its own name, or merged into the existing service of that
 * name, in the order the parts first appear.
 */
function splitTaggedServices(
  serviceMap: Map<string, Operation[]>,
  tagServiceByOperation: ReadonlyMap<Operation, string>,
): void {
  const plan = new Map<string, ServiceSplit>();
  for (const [serviceName, operations] of serviceMap) {
    const segmentServices = new Set<string>();
    for (const op of operations) {
      if (tagServiceByOperation.has(op)) segmentServices.add(splitSegmentService(op, serviceName));
    }
    const parts = new Map<string, Operation[]>();
    for (const op of operations) {
      const name = resolveServiceName(op, serviceName, tagServiceByOperation.has(op), segmentServices);
      const part = parts.get(name) ?? [];
      part.push(op);
      parts.set(name, part);
    }
    plan.set(serviceName, { operations, own: operations.length, parts });
  }
  for (const [serviceName, { operations, own, parts }] of plan) {
    if (parts.size <= 1) continue;
    // Parts of services split before this one that joined it were appended to
    // its array after the plan was read. They resolved to this service's name,
    // so they stay in the part that keeps it instead of going with the array.
    const joined = operations.slice(own);
    if (joined.length > 0) parts.set(serviceName, [...(parts.get(serviceName) ?? []), ...joined]);
    serviceMap.delete(serviceName);
    for (const [name, ops] of parts) {
      const existing = serviceMap.get(name) ?? [];
      existing.push(...ops);
      serviceMap.set(name, existing);
    }
  }
}

/** One service's split, planned from the grouping before any service is split (see splitTaggedServices). */
interface ServiceSplit {
  /** The service's operations: the array `serviceMap` holds, which parts of services split earlier may join. */
  operations: Operation[];
  /** How many of `operations` the plan was read from; any beyond them joined since. */
  own: number;
  /** The service each operation moves to, with its operations in document order; one entry when nothing moves. */
  parts: Map<string, Operation[]>;
}

/**
 * Strip overload indices (e.g. NestJS emits `Foo_bar[0]` when a controller
 * method handles multiple routes) from an operationId so derived names never
 * leak the bracketed digit. Without this, `authenticate[0]` would surface as
 * `authenticate0` in method names and `Authenticate0Request` in body model
 * names. Every marker at the end goes, whitespace after each included, so an
 * id that ends in several (`listPets[1][2]`, `listPets[2] [3]`) normalizes
 * to `listPets` and never keeps the first marker's digit (`listPets1`), and
 * one of nothing but markers (`[1][2]`) normalizes to `''` and names nothing
 * (readOperationIds), as `[1]` does (#565). Brackets at the end (or
 * with trailing whitespace) are common in NestJS-style backends; the rule is
 * intentionally narrow to avoid eating legitimate digits like `oauth2`: a
 * marker not at the end (`list[1]Pets`) is left as written, and so is the
 * whitespace before the first (`listPets [1]` keeps `listPets `).
 *
 * A marker is `[`, one or more ASCII digits and `]`, with any whitespace
 * after it (the code units `\s` matches); nothing else is one, so `[]`,
 * `[1 ]`, `[ 1]` and `[1]-[2]` keep their last character. The id is read
 * once, from its end backwards, one marker at a time. A regex of the repeated
 * group (`/(?:\[\d+\]\s*)+$/`) retried the match from every marker of an id
 * that ends in something else, quadratic in the number of markers: sixteen
 * thousand of them before one letter stalled the parser for half a second,
 * and the parser reads an `operationId` of any length.
 */
function normalizeOperationIdForNaming(operationId: string): string {
  let end = operationId.length;
  for (;;) {
    // Whitespace is stripped only behind a marker: when none precedes it, it stays.
    let i = end;
    while (i > 0 && isWhitespace(operationId.charAt(i - 1))) i--;
    if (i === 0 || operationId.charAt(i - 1) !== ']') break;
    const digitsEnd = --i;
    while (i > 0 && isAsciiDigit(operationId.charAt(i - 1))) i--;
    if (i === digitsEnd || i === 0 || operationId.charAt(i - 1) !== '[') break;
    end = i - 1;
  }
  return operationId.slice(0, end);
}

/** Whether one character is `0`–`9`: what `\d` matches. */
function isAsciiDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

/** Whether one UTF-16 code unit is whitespace: what `\s` matches, tested on that unit alone. */
function isWhitespace(char: string): boolean {
  return /\s/.test(char);
}

/**
 * The inline request body, response or error body model name of an operation
 * that has an `operationId`. The single source of that name: extractRequestBody,
 * deriveResponseName, deriveFallbackResponseName and deriveErrorModelName use
 * it to name, resolvePathModelBaseNames and operationBodyModelNames to reserve.
 * Read with the `operationId` the operation's models are named from, which
 * the reuse of its own (resolveReusedOperationIds) or the contest of its
 * stem (resolveContestedOperationIdStems) may have taken from it, so no two
 * operations reach it with ids that clean to one stem (#627).
 */
function operationIdModelName(operationId: string, suffix: string): string {
  return cleanSchemaName(toPascalCase(normalizeOperationIdForNaming(operationId)) + suffix);
}

/**
 * The stem every model derived from an `operationId` starts with: its
 * `Request`, `Response` and `Error<code>` models, a list's `Item`, nested
 * inline models under those (`…ResponseOwner`) and envelope companions
 * (`…ListMetadata`). Every step of cleanSchemaName is a global replace or acts
 * on the leading word, so this is a true prefix of each of those names. Used
 * to reserve them all.
 */
export function operationIdModelBase(operationId: string): string {
  return cleanSchemaName(toPascalCase(normalizeOperationIdForNaming(operationId)));
}

/**
 * What an `operationId` that names something names: what
 * `operationIdTransform` returns for it with its trailing overload markers
 * stripped, so the transform never has to know about NestJS-style `[0]`
 * suffixes, else that camelCased. The one place the transform is called,
 * once per operation (readOperationIds), which also reads its result: one
 * that names nothing drops the `operationId` instead of naming the operation
 * (#570).
 */
function operationIdName(operationId: string, operationIdTransform: ((id: string) => string) | undefined): string {
  const normalized = normalizeOperationIdForNaming(operationId);
  return operationIdTransform ? operationIdTransform(normalized) : toCamelCase(normalized);
}

/**
 * An operation's name: what its `operationId` names, when it declares one
 * that names something (`operationIdName`, settled by readOperationIds before
 * any operation is planned), else a name built from its method and path.
 */
function inferOperationName(
  method: HttpMethod,
  path: string,
  nameFromId: string | undefined,
  apiRootLength = 0,
): string {
  if (nameFromId !== undefined) return nameFromId;

  // Fallback when no operationId is available — use method + path to build
  // a descriptive name like "listUsers", "getOrganization", "deleteAuthFactor",
  // "getPetStatus" for a singleton of one item, or "adoptPet" for an action.
  return fallbackOperationName(method, path, apiRootLength);
}

/**
 * The name of an operation without an `operationId`, built from its method
 * and path. Three shapes, tried in this order:
 *
 *   - an action (inferAction): the action segment is the verb phrase and
 *     its resource follows — `POST /store/pets/{id}/adopt` is `adoptPet`,
 *     `DELETE /store/pets/bulk-delete` is `bulkDeletePets`, and
 *     `DELETE /pets/bulk-delete` in `Pets` is the bare `bulkDelete`;
 *   - a singleton of one item (inferSingleton): the method's item verb
 *     (inferVerb), the singular parent and the segment —
 *     `GET /store/pets/{id}/status` is `getPetStatus`;
 *   - otherwise the CRUD verb (inferVerb) plus the resource noun
 *     (inferResourceFromPath), singular for an item operation —
 *     `GET /store/pets/{id}` is `getPet` — or the verb alone when the path
 *     names no resource past the service segment: `GET /pets/{id}` in `Pets`
 *     is `get`.
 *
 * The parts of an action or singleton name are joined by appendQualifier,
 * so a word is never repeated across a join:
 * `GET /companies/verification/{id}/verification-status` is
 * `getVerificationStatus`.
 *
 * `actions` false skips the first shape, for an action that gave its name
 * up to an operationId on its path (demoteSamePathNames) or to the CRUD
 * operation that could have it (yieldActionNames):
 * `POST /store/pets/{id}/create` is then `createPetCreate`.
 */
function fallbackOperationName(method: HttpMethod, path: string, apiRootLength: number, actions = true): string {
  const action = actions ? inferAction(method, path, apiRootLength) : null;
  if (action) return appendQualifier(toCamelCase(action.verb), action.resource);
  const singleton = inferSingleton(path, apiRootLength);
  if (singleton) {
    return appendQualifier(appendQualifier(inferVerb(method, path), singleton.parent), singleton.resource);
  }
  const verb = inferVerb(method, path);
  const resource = inferResourceFromPath(path, apiRootLength);
  return resource ? toCamelCase(`${verb}_${resource}`) : verb;
}

/**
 * The name fallbackOperationName gave an item operation before its resource
 * was singularised: the resource as the path spells it, `getPets` for
 * `GET /store/pets/{id}`. `null` for an action (inferAction) and for a
 * singleton (inferSingleton), whose names are not built from a singularised
 * resource, and for an operation whose resource is not singularised — a
 * collection, a path with no resource, a segment that does not look plural —
 * so a non-null result always differs from the singular name.
 * disambiguateOperationNames falls back to it before a numeric suffix when
 * the singular name is an operationId's, or another path-named operation's
 * whose path differs only by that plural. `actions` is fallbackOperationName's.
 */
function pluralFallbackName(method: HttpMethod, path: string, apiRootLength: number, actions = true): string | null {
  if ((actions && inferAction(method, path, apiRootLength)) || inferSingleton(path, apiRootLength)) return null;
  const resource = inferResourceFromPath(path, apiRootLength, false);
  if (resource === null || resource === inferResourceFromPath(path, apiRootLength)) return null;
  return toCamelCase(`${inferVerb(method, path)}_${resource}`);
}

/**
 * The name fallbackOperationName gives a singleton (inferSingleton) with its
 * parent as the path spells it rather than singular: `getPetsStatus` for
 * `GET /shop/pets/{id}/status`, whose name is `getPetStatus`, and that name
 * itself for a parent spelled singular, `GET /shop/pet/{id}/status`. `null`
 * for every other shape, an action among them. disambiguateOperationNames
 * falls back to it before a numeric suffix when the parent's plural is all
 * that tells two singletons apart. `actions` is fallbackOperationName's.
 */
function writtenParentName(method: HttpMethod, path: string, apiRootLength: number, actions = true): string | null {
  if (actions && inferAction(method, path, apiRootLength)) return null;
  const singleton = inferSingleton(path, apiRootLength, false);
  if (singleton === null) return null;
  return appendQualifier(appendQualifier(inferVerb(method, path), singleton.parent), singleton.resource);
}

/**
 * The CRUD verb each HTTP method takes on one item and on a collection. Only
 * GET's differ: `get` for one item, `list` for a collection.
 */
const METHOD_VERBS: Record<HttpMethod, { readonly item: string; readonly collection: string }> = {
  get: { item: 'get', collection: 'list' },
  post: { item: 'create', collection: 'create' },
  put: { item: 'update', collection: 'update' },
  patch: { item: 'update', collection: 'update' },
  delete: { item: 'delete', collection: 'delete' },
  head: { item: 'check', collection: 'check' },
  options: { item: 'options', collection: 'options' },
  trace: { item: 'trace', collection: 'trace' },
};

/**
 * The verbs a POST on a literal with no parameter before it is read as an
 * action phrase by, when one of them is the segment's last word
 * (inferAction): the CRUD verbs of METHOD_VERBS. `options` and `trace` are
 * left out, since `/settings/display-options` names a collection.
 */
const CRUD_VERBS: ReadonlySet<string> = new Set(['get', 'list', 'create', 'update', 'delete', 'check']);

/**
 * The verbs that count as a method's own only as the first word of a segment
 * (segmentCarriesVerb): `list-all` and `check-health` do something, while as
 * a later word `list` and `check` name a thing — `wish-list`, `allow-list`,
 * `health-check`. Every other verb counts in any position: `bulk-delete`,
 * `batch-get`, `force-update`, `auto-create`.
 */
const LEADING_ONLY_VERBS: ReadonlySet<string> = new Set(['list', 'check']);

/**
 * Infer the CRUD verb from the HTTP method and the path shape (METHOD_VERBS):
 * the item verb when the path addresses one item — it ends in a path
 * parameter, or in a singleton of the item before it (isSingletonSegment) —
 * and the collection verb otherwise. `GET /pets/{id}` and
 * `GET /pets/{id}/status` are `get`; `GET /pets` and `GET /pets/{id}/photos`
 * are `list`. Not consulted for an action (inferAction), whose verb is the
 * action segment itself.
 */
function inferVerb(method: HttpMethod, path: string): string {
  const segments = pathSegments(path);
  const last = segments[segments.length - 1];
  const item = last !== undefined && (isParameterSegment(last) || isSingletonSegment(segments));
  return item ? METHOD_VERBS[method].item : METHOD_VERBS[method].collection;
}

/** The verbs inferVerb can give a method: `get` and `list` for GET, one verb for every other. */
function methodVerbs(method: HttpMethod): string[] {
  const verbs = METHOD_VERBS[method];
  return verbs.item === verbs.collection ? [verbs.item] : [verbs.item, verbs.collection];
}

/**
 * Whether the last segment of a path is a literal whose words include one of
 * the method's own verbs (methodVerbs): `bulk-delete` for a DELETE, `list-all`
 * and `batch-get` for a GET, `update-password` for a PUT or PATCH, and not
 * `bulk-delete` for a POST. `list` and `check` count only as the first word
 * (LEADING_ONLY_VERBS), so `wish-list`, `allow-list` and `health-check` carry
 * no verb. Such a segment is the action for that method (inferAction), and
 * for no method of another verb, declared beside it or not.
 */
function segmentCarriesVerb(method: HttpMethod, path: string): boolean {
  const segments = pathSegments(path);
  const last = segments[segments.length - 1];
  if (last === undefined || isParameterSegment(last)) return false;
  const words = splitWords(last).map((w) => w.toLowerCase());
  return methodVerbs(method).some((verb) => (LEADING_ONLY_VERBS.has(verb) ? words[0] === verb : words.includes(verb)));
}

/** Whether a path segment looks plural: singularizePathSegment would change it. */
function looksPlural(segment: string): boolean {
  return singularizePathSegment(segment) !== segment;
}

/**
 * Whether the last segment is a singleton of the item before it: a literal
 * that follows a path parameter and does not look plural (looksPlural), so it
 * names one thing about that item — `status` in `/pets/{id}/status`, `avatar`
 * in `/users/{id}/avatar` — rather than a nested collection of it
 * (`/pets/{id}/photos`, `/orgs/{id}/api_keys`).
 */
function isSingletonSegment(segments: readonly string[]): boolean {
  if (segments.length < 2) return false;
  const last = segments[segments.length - 1];
  return !isParameterSegment(last) && isParameterSegment(segments[segments.length - 2]) && !looksPlural(last);
}

/**
 * The noun a literal path segment contributes to an operation name. A
 * segment a path parameter follows addresses one item of its collection, so
 * it is singular (`singularizePathSegment`): `pets` in `/store/pets/{id}` is
 * `pet`. Any other segment is kept as the path spells it: `pets` in
 * `/store/pets`, `legacy` in `/users/{id}/legacy/factors`. The one rule for
 * the resource (inferResourceFromPath), the segments between the service and
 * the resource (inferDeeperContext) and the service noun a name restores
 * (inferServiceNoun), so `/store/cats/{id}/toys/{toyId}` and
 * `/api/notes/{noteId}` read `Cat` and `Note`, as `/store/pets/{id}` reads
 * `Pet`. The parent of an action or a singleton (inferItemParent) is singular
 * by that function's own rule, which does not look at the segment after it.
 */
function pathSegmentNoun(segments: readonly string[], index: number): string {
  const segment = segments[index];
  return isParameterSegment(segments[index + 1] ?? '') ? singularizePathSegment(segment) : segment;
}

/**
 * Extract a resource noun from the path for operation naming.
 * Uses the last non-param segment (the resource being operated on). An item
 * operation — the last literal segment is followed by a path parameter —
 * addresses one entity, so its noun is singularised (pathSegmentNoun).
 *
 * Examples:
 *   /accounts/users → "Users"
 *   /accounts/users/{id} → "User" (singular for item operations)
 *   /accounts/users/{id}/auth_factors → "AuthFactors"
 *   /accounts/users/{id}/auth_factors/{factor_id} → "AuthFactor"
 *   /organizations/{id}/api_keys → "ApiKeys"
 *   /auth/authorize → "Authorize" (action endpoint)
 *   /teams/{id}/teams → "Teams" (the teams under one team, in `Teams`)
 *   /teams → null (the segment the service was named from)
 *
 * `apiRootLength` is the document's API root the path sits under (see
 * documentApiRoot); the service segment is the first literal one after it.
 * `singularItem` false keeps an item's noun as the path spells it (`Users`
 * for `/accounts/users/{id}`), for pluralFallbackName.
 */
function inferResourceFromPath(path: string, apiRootLength = 0, singularItem = true): string | null {
  const segments = pathSegments(path);
  if (segments.length <= 1) return null;

  // Find the last meaningful (non-param) segment past the API root, so a
  // root word is never the resource: /api/v1/{id} is Api.delete, not deleteV1.
  let resourceIndex = -1;
  for (let i = segments.length - 1; i >= apiRootLength; i--) {
    if (!isParameterSegment(segments[i])) {
      resourceIndex = i;
      break;
    }
  }

  if (resourceIndex < 0) return null;
  // Skip the segment the service was named from, compared by position — it
  // would be redundant: /api/notes is Notes.list, not Notes.listNotes. A
  // later segment that spells the same word names a resource of its own:
  // /teams/{id}/teams in Teams is listTeams, the teams under one team, and
  // never the bare `list` that reads as the service collection.
  if (resourceIndex === serviceSegmentIndex(path, apiRootLength)) return null;

  return toPascalCase(singularItem ? pathSegmentNoun(segments, resourceIndex) : segments[resourceIndex]);
}

/**
 * Index of the parent of a path's last segment, when that segment follows a
 * path parameter: the nearest literal before the parameter that is past the
 * document's API root (`apiRootLength`, see documentApiRoot) and is not an
 * API marker (isApiMarkerSegment) — the marker check also covers a tagged
 * operation, which has no root. `pets` in `/pets/{petId}/adopt` and in
 * `/owners/{o}/pets/{p}/vaccinate`; `-1` when no such literal exists, as in
 * `/api/v1/{companyId}/sendDocument` and `/{id}/adopt`. The parent is kept
 * even when it is the service segment: `/pets/{id}/archive` in `Pets` is
 * `archivePet` and `/pets/{id}/status` is `getPetStatus`, the names they
 * have under `/admin` in `Admin` too, so a name never depends on where the
 * service boundary falls.
 */
function itemParentIndex(segments: readonly string[], apiRootLength: number): number {
  for (let i = segments.length - 3; i >= apiRootLength; i--) {
    if (!isParameterSegment(segments[i]) && !isApiMarkerSegment(segments[i])) return i;
  }
  return -1;
}

/**
 * The parent of a path's last segment (itemParentIndex) as a noun, singular
 * since the parameter addresses one of it: `Pet` for `/pets/{petId}/adopt`.
 * `null` when there is none. `singular` false keeps it as the path spells it
 * (`Pets`), for writtenParentName.
 */
function inferItemParent(segments: readonly string[], apiRootLength: number, singular = true): string | null {
  const index = itemParentIndex(segments, apiRootLength);
  if (index < 0) return null;
  return toPascalCase(singular ? singularizePathSegment(segments[index]) : segments[index]);
}

/**
 * Recognise a singleton of one item (isSingletonSegment) and the two nouns
 * its name is built from: the singular parent (inferItemParent) and the
 * segment itself, `Pet` and `Status` for `/pets/{id}/status`, which
 * fallbackOperationName joins after the method's item verb: `getPetStatus`,
 * `updatePetStatus`, `deletePetStatus`, `checkPetStatus`, and
 * `createOrderStatus` for `POST /orders/{id}/status`. A POST on a singleton
 * that does not end in `s` is an action instead (inferAction), so
 * `/users/{id}/avatar` is `getUserAvatar` for a GET but `avatarUser` for a
 * POST; give the POST an `operationId`. `singularParent` false keeps the
 * parent as the path spells it (`Pets`), for writtenParentName.
 */
function inferSingleton(
  path: string,
  apiRootLength = 0,
  singularParent = true,
): { parent: string | null; resource: string } | null {
  const segments = pathSegments(path);
  if (!isSingletonSegment(segments)) return null;
  return {
    parent: inferItemParent(segments, apiRootLength, singularParent),
    resource: toPascalCase(segments[segments.length - 1]),
  };
}

/**
 * Recognise an action: the last segment is a literal that names what the
 * operation does rather than a resource, so it is the whole verb phrase of
 * the name and the method's CRUD verb is left off. Three shapes:
 *
 *   - a POST on a literal that follows a path parameter and does not end in
 *     `s`: `/pets/{petId}/adopt`, `/owners/{o}/pets/{p}/vaccinate`. A literal
 *     ending in `s` after the parameter is a nested collection to create into
 *     (`/orgs/{id}/api_keys`) or a singleton of the item (`/orders/{id}/status`,
 *     see inferSingleton), and keeps `create`;
 *   - for any method, a literal that carries the method's own verb
 *     (segmentCarriesVerb), which the name would otherwise repeat:
 *     `bulk-delete` on a DELETE, `list-all` on a GET, `update-password` on a
 *     PUT after a parameter. A literal that carries another method's verb is
 *     not: after a parameter it is a singleton, `GET /users/{id}/last-update`
 *     is `getUserLastUpdate`, and before none it is a collection,
 *     `GET /pets/update` is `listUpdate` and `GET /pets/last-update` is
 *     `listLastUpdate`;
 *   - a POST on a literal with no parameter before it whose last word is any
 *     CRUD verb (CRUD_VERBS): `POST /pets/health-check`. Such a literal is
 *     otherwise read as a collection (`/pets/search` is `createSearch`). The
 *     last word only, so `/pets/delete-candidates` stays a collection, and a
 *     POST only, since a verb that is not the method's own is not what the
 *     method does.
 *
 * A segment is one verb's action, whichever methods the document declares
 * on it: the verb it carries (segmentCarriesVerb), the first method's in
 * HTTP_METHODS order when it carries several, else POST's. A method of
 * another verb is never read as an action on it, so declaring the method
 * whose action it is takes no name from an operation already there:
 * `POST /pets/bulk-delete`, `POST /users/bulk-update` and
 * `POST /v1/pets:batchGet` carry DELETE's, PUT's and GET's verbs and are
 * `createBulkDelete`, `createBulkUpdate` and `createBatchGet`, and
 * `POST /users/{id}/update-password` is the singleton
 * `createUserUpdatePassword`, beside that method or not.
 *
 * The verb is the segment itself. The resource is the singular parent
 * (inferItemParent) when the segment follows a parameter — `adopt` + `Pet` —
 * and otherwise the collection the segment sits under, as
 * inferResourceFromPath reads the path without the segment, so
 * `DELETE /pets/bulk-delete` in `Pets` is the bare `bulkDelete` and
 * `DELETE /store/pets/bulk-delete` is `bulkDeletePets`. The caller leaves the
 * resource off when the verb already ends with it (`restart-id-verification`
 * under `verification` is `restartIdVerification`, see appendQualifier).
 *
 * A custom method written after a colon is read as the segment it is written
 * on followed by the verb (see pathSegments): `/pets/{petId}:adopt` is
 * `{petId}` then `adopt`, so it is the action `adoptPet` exactly as
 * `/pets/{petId}/adopt` is; `DELETE /pets:bulkDelete` is read as
 * `/pets/bulkDelete` and is `bulkDelete`; `/pets:search` is read as
 * `/pets/search` and stays a `create`.
 */
function inferAction(
  method: HttpMethod,
  path: string,
  apiRootLength = 0,
): { verb: string; resource: string | null } | null {
  const segments = pathSegments(path);
  if (segments.length === 0) return null;
  const last = segments[segments.length - 1];
  if (isParameterSegment(last)) return null;
  const afterParam = segments.length >= 2 && isParameterSegment(segments[segments.length - 2]);
  const words = splitWords(last).map((w) => w.toLowerCase());
  const postAction = method === 'post' && afterParam && !last.toLowerCase().endsWith('s');
  const ownVerb = segmentCarriesVerb(method, path);
  const verbPhrase = method === 'post' && !afterParam && words.length > 0 && CRUD_VERBS.has(words[words.length - 1]);
  if (!postAction && !ownVerb && !verbPhrase) return null;
  const owner = HTTP_METHODS.find((m) => segmentCarriesVerb(m, path)) ?? 'post';
  if (inferVerb(owner, path) !== inferVerb(method, path)) return null;

  const resource = afterParam
    ? inferItemParent(segments, apiRootLength)
    : inferResourceFromPath('/' + segments.slice(0, -1).join('/'), apiRootLength);
  return { verb: last, resource };
}

/**
 * Detect and resolve name collisions within a service's operations.
 *
 * A name taken from an `operationId` is the author's choice and is never
 * rewritten here. A name derived from the method and path (inferOperationName)
 * is only as unique as the path words it was built from, so when operations on
 * different paths share one, the path-named operations are qualified until
 * every path in the service has a name of its own. Operations on one path
 * share a name only when both are path-named and their methods take the same
 * CRUD verb (PUT and PATCH both `update`); any other sharing on one path is
 * resolved first (demoteSamePathNames), before the qualifiers below, since
 * every consumer that keys a service's operations by name — the differ among
 * them — would otherwise see one of the two. An action that shares a name
 * with a path-named operation of another shape, or whose name one would have
 * on the path without the action's verb, yields next (yieldActionNames),
 * whether or not that operation is declared, so `update` stays with
 * `PUT /pets/{id}` and `PUT /pets/update` is `updatePets` in a document
 * with the item or without it. A name any pass gives an operation is
 * checked against every name the service holds, and once every pass has run
 * the one-path rule is checked once more (numberSamePathNames), since a
 * rename can land on a name an operation on the same path already has.
 *
 * `apiRootLengthOf` gives the API root each operation's path sits under (see
 * documentApiRoot), so neither the resource nor the deeper context echoes the
 * root or the service segment into a name: `DELETE /api/v1/notes/all` in
 * `Notes` is `deleteAll`, never `deleteAllV1Notes`. An action's resource and
 * deeper context are read from its path without the action segment, and a
 * singleton's without its parent (see qualifierPath), so a second `adoptPet`
 * or `getPetStatus` is qualified by what sets its path apart and never by
 * repeating `Adopt` or `Pet`.
 *
 * Qualifiers are tried in order, each on every group still colliding after
 * the one before, and every pass — the qualifiers, the plural and nothing
 * else — goes through one rule, qualifyGroup: a pass renames a group's
 * path-named members only when the names it proposes tell the group apart,
 * and a context two paths write alike is spelled alike for both (see the
 * deeper-context qualifier), so a qualifier the colliding paths all carry —
 * `Teams` in `/org/teams/members` and `/org/teams/{teamId}/members`, written
 * once, singular after `{teamId}` — is never added, and the next pass tells
 * them apart: `listMembers` and `listMembersByTeamId`; a proposal
 * another operation already has is not taken, so a pass never hands a member
 * a name another operation had with the number then landing on it
 * (`/org/members/archived` beside `/org/archived_members` is never
 * `listArchivedMembers2`, and `/api/notes` beside `operationId: listNotes` is
 * never `listNotes2`) — unless every operation that has it is path-named,
 * names the same noun and is one a later pass tells from the member, which
 * the member then joins (nameIsFree): `/notes` restoring `Notes` beside
 * `/notes/{noteId}/notes` is `listNotes` with the nested collection
 * `listNotesByNoteId`, while `/notes/notes`, whose path has nothing `/notes`
 * lacks, keeps `listNotes` and `/notes` is numbered on its plain name,
 * `list2`; and members whose proposals say the same thing take one spelling
 * and stay one group for the next pass, numbered on it when nothing after
 * tells them apart. A qualifier never puts the
 * same word twice in a row into a name, whether the name already ends with it
 * (`listNotes` never becomes `listNotesNotes`) or the qualifier repeats it
 * itself (`/api/analytics/analytics/teams` → `listTeamsAnalytics`), compared
 * word by word on the camelCase boundary rather than as a substring:
 *
 *   1. the resource noun (inferResourceFromPath); for the service's own
 *      path, whose plain name left that noun off, the service noun
 *      (inferServiceNoun) when a path-named operation outside the group
 *      already carries it under the name it would make and a later pass
 *      can tell the two apart, so that `/notes` beside `operationId: list`
 *      joins `/notes/{noteId}/notes` at `listNotes` and the parameter then
 *      tells them apart;
 *   2. the path segments between the service and the resource
 *      (inferDeeperContext), each singular when a path parameter follows it
 *      (pathSegmentNoun): `GET /users/{id}/legacy/factors` next to
 *      `GET /users/{id}/factors` → `listFactorsLegacy`, and
 *      `GET /store/cats/{id}/toys/{toyId}` next to
 *      `GET /store/dogs/{id}/toys/{toyId}` → `getToyCat` and `getToyDog`.
 *      A path whose singular spelling would take the name of an operation
 *      outside the group, or of another path in the group that the
 *      spelling as written sets apart, keeps the segments as written, the
 *      plural being what tells them apart: `/store/pets/{id}/toys/{toyId}`
 *      next to `/store/pet/{id}/toys/{toyId}` → `getToyPets` and
 *      `getToyPet`, and `/store/cats/{id}/toys/{toyId}` next to
 *      `operationId: getToyCat` → `getToyCats`;
 *   3. `By<Param>` for each path parameter the colliding paths do not all
 *      share, in path order, when those are what tell the paths apart:
 *      `GET /v1/notes` keeps `list` while `GET /v1/{teamId}/notes` becomes
 *      `listByTeamId`, with no root `GET /users/teams` keeps `listTeams` while
 *      `GET /users/{id}/teams` becomes `listTeamsById`, and
 *      `GET /api/notes/{noteId}` keeps `get` while
 *      `GET /api/{teamId}/notes/{noteId}` becomes `getByTeamId`, the shared
 *      `noteId` adding nothing;
 *   4. the API root words a path skipped beyond those the colliding rooted
 *      paths all skipped, when the paths sit under different lengths of the
 *      document root: `GET /api/notes` keeps `list` while `GET /api/v1/notes`
 *      becomes `listV1`. A root-less path takes no part;
 *   5. the resource noun the plain name left off because it names the
 *      service (inferServiceNoun), when the colliding paths do not all drop
 *      the same one. This is what tells a path-named operation from an
 *      operationId it collides with, which is never renamed and which the
 *      parameters above cannot touch: `GET /api/notes` beside
 *      `operationId: list` on `GET /api/{teamId}/notes` is `listNotes`.
 *      Singular for an item, as its resource would be:
 *      `GET /api/notes/{noteId}` beside `operationId: get` is `getNote`.
 *      Then an item still colliding because an operation outside the group
 *      has that singular name takes the noun as written, as a deeper
 *      segment does: `getNotes` beside `operationId: getNote` as well;
 *   6. for a path-named item operation whose singular name none of those
 *      could tell apart — `GET /store/pets/{id}` is `getPet`, and so is
 *      `operationId: getPet` on `/store/featured/{id}`, or path-named
 *      `GET /store/pet/{id}`, whose path differs only by the plural the
 *      singular erased — the plural name it had before item resources were
 *      singularised, `getPets` (pluralFallbackName), when no operation
 *      outside the group has it. The plural still says which collection is
 *      read, and it is the name every SDK generated from such a document
 *      already exposes, where a number says nothing. Like the qualifiers
 *      above it runs only when it tells the group apart: an operationId-named
 *      operation, an action, a singleton and a name a qualifier has already
 *      extended have no plural, so any member that has one differs from
 *      them, while a group whose members would all take the same plural
 *      (`/store/Pets/{id}` beside `/store/pets/{id}`) goes straight to the
 *      suffix, since `getPets` beside `getPet` would say nothing about
 *      which is which. Members that share a plural some other member does
 *      not take it together and are numbered on it: beside `/store/pet/{id}`
 *      or an operationId's `getPet`, those two are `getPets` and `getPets2`,
 *      each a variant of its twin rather than of the operationId. A
 *      singleton has one only beside another path-named singleton that
 *      writes its parent otherwise: the name carries the parent singular and
 *      the qualifiers read the path without it (qualifierPath), so the
 *      parent's plural is all that tells the two apart, and the singleton
 *      that writes it plural takes its name with the parent as written
 *      (writtenParentName) — `GET /shop/pets/{id}/status` beside
 *      `GET /shop/pet/{id}/status` is `getPetsStatus` and `getPetStatus`,
 *      as `getToyPets` and `getToyPet` are. Beside an operationId or an
 *      operation of another shape it has none and is numbered
 *      (`getPetStatus2`);
 *   7. a numeric suffix (`listNotes2`, `listNotes3`, …), when no pass above
 *      has a free name that tells the group apart, so an emitter never
 *      sees two methods with one name in one class. A name that already
 *      ends in a digit — the version the root words gave it (`listV1`), a
 *      path word (`listTop10`), an operationId (`getV2`) — takes the number
 *      behind `No` (numberedName): `GET /api/v1` beside `GET /api/v1/` is
 *      `listV1` and `listV1No2`, never `listV12`, which reads as version
 *      12. An operationId-named operation keeps the plain name over a
 *      path-named one; then the path
 *      that skipped the shorter root, so `/health` or a tagged `/notes` keeps
 *      `list` over `/api/health` or `/api/v1/notes`; otherwise the lexically
 *      first path keeps it, whatever the document order. The suffix is silent
 *      for a path-derived name, like a hashed inline model name; it comes
 *      with a warning when the document reuses an operationId, since that
 *      changes a name the author chose.
 *
 * Each qualifier depends only on the paths in the group, never on their
 * document order, and each runs once, so the result is deterministic.
 */
function disambiguateOperationNames(
  operations: Operation[],
  pathNamed: ReadonlySet<Operation>,
  serviceName: string,
  apiRootLengthOf: (op: Operation) => number,
): void {
  const rename = (op: Operation, name: string) => {
    (op as { name: string }).name = name;
  };
  // The noun an operation's path names: its resource, or, for the service's
  // own path, the service noun the plain name left off (`Notes` for `/notes`
  // and for `/notes/{noteId}/notes` alike, `Note` for their items). What
  // nameIsFree compares when another path-named operation holds a proposal.
  const nounOf = (op: Operation): string | null => {
    const root = apiRootLengthOf(op);
    return inferResourceFromPath(op.path, root) ?? inferServiceNoun(op.path, root);
  };
  /** The names every operation of the service outside `group` has right now, operationIds included. */
  const namesOutside = (group: Operation[]): ReadonlySet<string> => {
    const members = new Set(group);
    return new Set(operations.filter((op) => !members.has(op)).map((op) => op.name));
  };
  /** One pass on one group, through the rule every pass shares (qualifyGroup). */
  const qualify = (group: Operation[], proposal: (op: Operation) => string) =>
    qualifyGroup(group, operations, pathNamed, nounOf, apart, proposal, rename);

  // One path first: the qualifiers below tell paths apart and leave a name
  // shared on one path alone, so that sharing is settled before they run.
  // Then, before they run (below, once `apart` is defined), an action beside
  // a CRUD or singleton operation of its name, or one whose name such an
  // operation would have, declared or not, yields it (yieldActionNames).
  const demoted = demoteSamePathNames(operations, pathNamed, serviceName, apiRootLengthOf, rename);

  // Each qualifier, given the group, is the word or words a path-named
  // member would add to its name: `null` or `''` when its path has none.
  const qualifiers: Array<(group: Operation[]) => (op: Operation) => string | null> = [
    (group) => (op) => {
      const root = apiRootLengthOf(op);
      const resource = inferResourceFromPath(qualifierPath(op, root, !demoted.has(op)), root);
      if (resource !== null) return resource;
      // The service's own path left its noun off the plain name (`list` for
      // `/notes`). It is proposed here, ahead of the service-noun pass, when a
      // path-named operation outside the group already carries it under the
      // name it would make — the nested collection of the same word,
      // `/notes/{noteId}/notes` as `listNotes` — so the two take one spelling
      // (nameIsFree) and the parameters tell them apart, `listNotes` and
      // `listNotesByNoteId`, rather than the nested collection keeping the
      // name the service's own path restores beside an operationId. Only
      // when a later pass can (apart): `/notes/notes` has nothing `/notes`
      // lacks, and joined the two would only be numbered.
      const noun = inferServiceNoun(op.path, root);
      if (noun === null) return null;
      const name = appendQualifier(op.name, noun);
      const held = operations.some((other) => !group.includes(other) && pathNamed.has(other) && other.name === name);
      return held && nameIsFree(group, operations, pathNamed, nounOf, apart, op, name) ? noun : null;
    },
    (group) => {
      // Singular, like the resource of an item operation, unless that
      // spelling gives a path the name of an operation outside the group or
      // of another path in the group whose spelling as written differs: the
      // plural is then what tells them apart, so the path takes its context
      // as written. `/store/pets/{id}/toys/{toyId}` beside
      // `/store/pet/{id}/toys/{toyId}` is `getToyPets` and `getToyPet`, and
      // `/store/cats/{id}/toys/{toyId}` beside `operationId: getToyCat` is
      // `getToyCats`. As written, too, when another path in the group
      // writes the same words but singularises them differently — `teams`
      // in `/org/teams/members` and in `/org/teams/{teamId}/members` — so
      // one spelling in the paths is one spelling in the names, `Teams` for
      // both, which tells nothing apart (qualifyGroup) and leaves the
      // parameters to do it: `listMembers` and `listMembersByTeamId`, never
      // `listMembersTeams` beside `listMembersTeam` (issue #288). Two paths
      // whose contexts agree in both spellings (`/orgs/teams/{id}/members`
      // and `/orgs/{orgId}/teams/{id}/members`) stay singular and go on to
      // the parameters together. Both spellings are read before any member
      // is renamed, so the outcome does not depend on document order.
      const outside = namesOutside(group);
      const spelled = new Map(
        group
          .filter((op) => pathNamed.has(op))
          .map((op) => {
            const root = apiRootLengthOf(op);
            const path = qualifierPath(op, root, !demoted.has(op));
            return [
              op,
              {
                singular: inferDeeperContext(path, root),
                written: inferDeeperContext(path, root, false),
                singularName: appendQualifier(op.name, inferDeeperContext(path, root)),
                writtenName: appendQualifier(op.name, inferDeeperContext(path, root, false)),
              },
            ] as const;
          }),
      );
      return (op) => {
        const own = spelled.get(op);
        if (own === undefined) return null;
        const asWritten =
          own.writtenName !== own.singularName &&
          (outside.has(own.singularName) ||
            [...spelled].some(
              ([other, spelling]) =>
                other.path !== op.path &&
                (spelling.singularName === own.singularName) !== (spelling.writtenName === own.writtenName),
            ));
        return asWritten ? own.written : own.singular;
      };
    },
    (group) => {
      // Parameters only help when they differ between the colliding paths,
      // so one every path carries is left out — `/api/notes/{noteId}` and
      // `/api/{teamId}/notes/{noteId}` are told apart by `teamId` alone —
      // and when none does, every proposal reads alike and qualifyGroup
      // skips the pass: `/v1/{id}/notes` and `/v1/{id}/Notes` would both
      // gain `ById` and still collide, further from the plain name. Every
      // path-named operation takes part, under an API root or not: a service
      // must not hand an emitter two methods with one name.
      const shared = sharedPathParams(group.map((op) => op.path));
      return (op) => inferByParamsSuffix(op.path, shared);
    },
    (group) => {
      // Paths under the document root that skipped different lengths of it
      // differ by a version or mount word the plain name left off: `/api/notes`
      // beside `/api/v1/notes` in `Notes`. The words a path skipped beyond the
      // root the rooted paths all share are what tell them apart (`listV1`),
      // the one place a root word belongs in a name. A root-less path — outside
      // the root, or tagged — is named as if the document had none and takes
      // no part; it keeps the plain name in the numeric pass instead.
      const rooted = group.map((op) => pathSegments(op.path).slice(0, apiRootLengthOf(op))).filter((r) => r.length > 0);
      let shared = rooted[0] ?? [];
      for (const root of rooted) shared = shared.slice(0, sharedPrefixLength(shared, root));
      return (op) => toPascalCase(pathSegments(op.path).slice(shared.length, apiRootLengthOf(op)).join('_'));
    },
    () => (op) => {
      // The plain name leaves off the resource noun that names the service
      // (`GET /api/notes` in `Notes` is `list`); it is restored when it is
      // what tells the group apart. An operationId-named operation is never
      // renamed, so it contributes nothing here: next to `operationId: list`
      // on `/api/{teamId}/notes`, path-named `/api/notes` becomes
      // `listNotes`. When every path drops the same noun (`/notes` and
      // `/api/v1/notes`), restoring it would only move the collision, and
      // qualifyGroup skips the pass.
      return inferServiceNoun(op.path, apiRootLengthOf(op));
    },
    (group) => {
      // An item the pass above left colliding, because its singular noun
      // gives it the name of an operation outside the group, takes the noun
      // as written, as a deeper segment does: `/api/notes/{noteId}` beside
      // `operationId: get` and `operationId: getNote` is `getNotes`. Not in
      // the pass above, where the item's `Notes` could match a collection's
      // beside it and tell neither apart.
      const outside = namesOutside(group);
      return (op) => {
        const root = apiRootLengthOf(op);
        const taken = outside.has(appendQualifier(op.name, inferServiceNoun(op.path, root)));
        return taken ? inferServiceNoun(op.path, root, false) : null;
      };
    },
  ];

  // The plural a member could take back: none for an operationId-named
  // operation, and for a path-named one only while its name is still the one
  // it was built with — no qualifier above has extended it. Like every pass,
  // only when it tells the group apart: beside an operationId, which has no
  // plural, or beside a path that spells the resource singular
  // (`/store/pet/{id}`). The plural is compared as written, since its number
  // is the whole point; members that would all take the same plural are left
  // to the numeric suffix.
  const pluralOf = (op: Operation): string | null => {
    const root = apiRootLengthOf(op);
    const actions = !demoted.has(op);
    if (op.name !== fallbackOperationName(op.httpMethod, op.path, root, actions)) return null;
    return pluralFallbackName(op.httpMethod, op.path, root, actions);
  };

  // The plural of a singleton in `group`: its name with the parent as the
  // path writes it (writtenParentName), `getPetsStatus` for
  // `/shop/pets/{id}/status`, while its name is still the one it was built
  // with. Only when another path-named singleton of the group writes the
  // parent otherwise (`/shop/pet/{id}/status`): the qualifiers read a
  // singleton's path without its parent (qualifierPath), so its plural is
  // all that tells the two apart. Only path-named singletons take part (an
  // operationId-named member does not, as in the deeper-context pass), so
  // beside an operationId or an operation of another shape a singleton keeps
  // its name and is numbered, as before.
  const parentAsWritten = (group: Operation[]): ((op: Operation) => string | null) => {
    const written = new Map<Operation, string>();
    for (const op of group) {
      if (!pathNamed.has(op)) continue;
      const root = apiRootLengthOf(op);
      const actions = !demoted.has(op);
      const name = writtenParentName(op.httpMethod, op.path, root, actions);
      if (name !== null && op.name === fallbackOperationName(op.httpMethod, op.path, root, actions)) {
        written.set(op, name);
      }
    }
    return (op) => {
      const own = written.get(op);
      return own !== undefined && own !== op.name && [...written.values()].some((name) => name !== own) ? own : null;
    };
  };

  // Whether a later pass would tell `op`, once it has `name`, from `other`,
  // a path-named operation of its noun that has it — what joining `other`
  // there counts on (nameIsFree). One of the qualifiers after the first,
  // which proposes such a join, run on the two alone, must give one of them
  // a name no other operation has (`listNotesByNoteId` for
  // `/notes/{noteId}/notes` beside `/notes`), or the plural must, which
  // `other` can still take back and `op`, its name extended, cannot.
  // Otherwise the two could only be numbered, the number landing on the name
  // one of them had: `/notes/notes` has nothing `/notes` lacks, and
  // `/notes/archive/notes` nothing but a `listNotesArchive` an operationId
  // may hold.
  const apart = (op: Operation, other: Operation, name: string): boolean => {
    const free = (next: string) => next !== name && !operations.some((x) => x !== op && x !== other && x.name === next);
    const plural = pluralOf(other);
    return (
      (plural !== null && free(plural)) ||
      qualifiers.slice(1).some((qualifier) => {
        const words = qualifier([op, other]);
        const [own, theirs] = [appendQualifier(name, words(op)), appendQualifier(name, words(other))];
        return own !== theirs && (free(own) || free(theirs));
      })
    );
  };

  // An action beside a CRUD or singleton operation of its name, or one whose
  // name such an operation would have, declared or not: the plain name stays
  // with the latter, which the qualifiers would rename. It asks `apart`
  // whether a name a path-named operation holds can be joined, as the
  // qualifiers ask it, so it runs once `apart` is defined.
  yieldActionNames(operations, pathNamed, demoted, apiRootLengthOf, apart, rename);

  for (const qualifier of qualifiers) {
    for (const group of collidingGroups(operations)) {
      const words = qualifier(group);
      qualify(group, (op) => appendQualifier(op.name, words(op)));
    }
  }

  for (const group of collidingGroups(operations)) {
    // Like every qualifier, only when it tells the group apart: beside an
    // operationId, which has no plural, or beside a path that spells the
    // resource singular (`/store/pet/{id}`). Members that would all take the
    // same plural are left to the numeric suffix. A plural is blocked by any
    // name outside the group, an operationId's (`operationId: getPets`) or a
    // path-named operation's (`PUT /shop/archive/pets` beside
    // `PUT /shop/pets/{id}`): no qualifier is left to tell a member from an
    // operation whose name it joined (nameIsFree, `apart`), so the join would
    // only put a number on the name that operation had. Members that share a
    // plural some other member does not (`/store/Pets/{id}` and
    // `/store/pets/{id}` beside `/store/pet/{id}`) take it together and are
    // numbered below, `getPets` and `getPets2` — the names such a document
    // produced before item resources were singularised. Two groups never
    // share a plural: it is the group's singular name with the resource as
    // written, so one plural means one singular name, and one group. A
    // singleton's parent as written follows the same rule
    // (parentAsWritten): `/shop/Pets/{id}/status` and `/shop/pets/{id}/status`
    // beside `/shop/pet/{id}/status` are `getPetsStatus` and `getPetsStatus2`.
    const respelled = parentAsWritten(group);
    const proposal = (op: Operation) => pluralOf(op) ?? respelled(op) ?? op.name;
    qualifyGroup(group, operations, pathNamed, nounOf, () => false, proposal, rename);
  }

  const taken = new Set(operations.map((op) => op.name));
  for (const group of collidingGroups(operations)) {
    const name = group[0].name;
    // An operationId-named operation outranks a path-named one for the plain
    // name; then the path that skipped the shorter API root, so a root-less
    // path (`/health`, or a tagged `/notes`) keeps the name it has always had
    // over `/api/health` or `/api/v1/notes`; within that the lexically first
    // path wins. The outcome never depends on document order, and operations
    // on one path share it.
    const rank = (op: Operation) => (pathNamed.has(op) ? 1 : 0);
    const ordered = [...group].sort(
      (a, b) => rank(a) - rank(b) || apiRootLengthOf(a) - apiRootLengthOf(b) || comparePaths(a, b),
    );
    const keeper = ordered[0];
    const nameByPath = new Map<string, string>([[keeper.path, name]]);
    for (const op of ordered) {
      let next = nameByPath.get(op.path);
      if (next === undefined) {
        next = suffixedName(name, taken);
        taken.add(next);
        nameByPath.set(op.path, next);
        // A path-derived name is the parser's own and is refined silently,
        // like a hashed inline model name. A name the document chose is only
        // changed when the document reuses it, which is worth saying.
        if (!pathNamed.has(op)) {
          console.warn(
            `[oagen] Warning: Operations ${keeper.httpMethod.toUpperCase()} ${keeper.path} and ` +
              `${op.httpMethod.toUpperCase()} ${op.path} in service ${serviceName} both take the name ` +
              `"${name}" from their operationId; the latter is renamed "${next}" — give each a distinct operationId`,
          );
        }
      }
      rename(op, next);
    }
  }

  // Once more on one path, after every pass: a rename above can land on a
  // name an operation on the same path holds (see numberSamePathNames).
  numberSamePathNames(operations, pathNamed, rename);
}

/**
 * Give operations on one path distinct names when their methods take
 * different CRUD verbs. Two operations on one path share a name only when
 * both are path-named and their methods take the same verb (inferVerb): PUT
 * and PATCH are both `update`, so `/pets/{id}` has one `updatePet` for the
 * two, as it always has. Any other sharing hides one of the two from every
 * consumer that keys a service's operations by name, such as the differ.
 * Two path-named operations of different verbs never share an action name,
 * since a segment is one verb's action whichever methods the document
 * declares on it (inferAction): `POST /pets/bulk-delete` is
 * `createBulkDelete`, beside `DELETE /pets/bulk-delete`'s `bulkDelete` or
 * not. What is left is an operationId on the path.
 *
 * An operationId-named operation keeps its name, since that name is the
 * author's, and every path-named operation that shares it steps aside
 * whatever its verb, taking the name it has without the action rule
 * (fallbackOperationName with `actions` false): `POST /pets/{id}/adopt`
 * beside `operationId: adoptPet` on the GET is the singleton
 * `createPetAdopt`. Should two path-named operations of different verbs share
 * a name on one path — the fallback names give none — the first in
 * HTTP_METHODS order keeps it and the other steps aside the same way. When
 * the name an operation falls back to is still held on the path by an
 * operationId or by another verb — path-named PATCH `updatePet` beside
 * `operationId: updatePet` on the PUT has no action to drop — a numeric
 * suffix free in the service is added, silently, as the
 * numeric pass adds one and spelled as it spells it (numberedName:
 * `updatePet2`, and `updateTop10No2` for a PATCH on `/store/top10/{id}`
 * beside `operationId: updateTop10`). Two operationId-named operations on
 * one path with one name are the document reusing an operationId: the first
 * in HTTP_METHODS order keeps it and the rest are numbered with the warning
 * the numeric pass gives that case. Paths are visited in lexical order and
 * their operations in HTTP_METHODS order, so the result depends only on the
 * document's paths and methods.
 *
 * Returns the path-named operations that gave an action name up, whose
 * qualifiers and plural read their path as the shape they fell back to.
 */
function demoteSamePathNames(
  operations: Operation[],
  pathNamed: ReadonlySet<Operation>,
  serviceName: string,
  apiRootLengthOf: (op: Operation) => number,
  rename: (op: Operation, name: string) => void,
): Set<Operation> {
  const demoted = new Set<Operation>();
  const taken = new Set(operations.map((op) => op.name));
  const verbOf = (op: Operation) => inferVerb(op.httpMethod, op.path);

  for (const onPath of operationsByPath(operations).values()) {
    const byName = new Map<string, Operation[]>();
    for (const op of onPath) byName.set(op.name, [...(byName.get(op.name) ?? []), op]);
    for (const [name, sharing] of byName) {
      if (sharing.length < 2) continue;
      const explicit = sharing.filter((op) => !pathNamed.has(op));
      for (const op of explicit.slice(1)) {
        const next = suffixedName(name, taken);
        console.warn(
          `[oagen] Warning: Operations ${explicit[0].httpMethod.toUpperCase()} ${explicit[0].path} and ` +
            `${op.httpMethod.toUpperCase()} ${op.path} in service ${serviceName} both take the name ` +
            `"${name}" from their operationId; the latter is renamed "${next}" — give each a distinct operationId`,
        );
        rename(op, next);
        taken.add(next);
      }
      // `sharing` is in HTTP_METHODS order (operationsByPath).
      const keeper = explicit.length > 0 ? null : sharing[0];
      const keptVerb = keeper === null ? null : verbOf(keeper);
      for (const op of sharing) {
        if (!pathNamed.has(op) || verbOf(op) === keptVerb) continue;
        const base = fallbackOperationName(op.httpMethod, op.path, apiRootLengthOf(op), false);
        // Still held on the path by an operationId or another verb? Number it.
        const held = onPath.some(
          (other) => other !== op && other.name === base && (!pathNamed.has(other) || verbOf(other) !== verbOf(op)),
        );
        const next = held ? suffixedName(base, taken) : base;
        if (next !== op.name) {
          rename(op, next);
          taken.add(next);
        }
        demoted.add(op);
      }
    }
  }
  return demoted;
}

/**
 * Keep the plain CRUD name with the CRUD operation an action could take it
 * from. `PUT /pets/update` is the action `update` — its collection `pets` is
 * the service segment, which a name leaves off — and so is `PUT /pets/{id}`.
 * Left to the qualifiers, the pair would be told apart by `By<Param>`, which
 * renames the PUT on the item to `updateById`, and code calling `update`
 * would then reach `PUT /pets/update`. Renaming the action only once the
 * other is declared would not do either: a document that adds `PUT /pets/{id}`
 * would hand it the action's name, and `oagen diff` would read the addition
 * as the action changing path. So before the qualifiers run, a path-named
 * action is renamed alone, whether or not the other operation is declared,
 * when its name is the one its method gives the path without the verb its
 * segment starts with (verblessName): `update` for `PUT /pets/update`, as
 * `PUT /pets` is. So is any other path-named action that shares its name
 * with a path-named operation of another shape — a CRUD operation or a
 * singleton, for which inferAction is null, a demoted action among them. It
 * takes back the collection it dropped, the service noun of the path the
 * action segment sits on (inferServiceNoun of qualifierPath): `updatePets`,
 * `createPets` for `POST /pets/create` (`POST /pets` is `create`),
 * `listAllPets` for `GET /pets/list-all` (`GET /pets/all` is `listAll`).
 * When that adds nothing — the name already ends with it, or there is none,
 * as for `POST /store/pets/{id}/create` (`createPet`, as
 * `POST /store/pets/{id}` is) and `POST /store/pets/create` (`createPets`, as
 * `POST /store/pets` is) — it takes the name it has without the action rule
 * (`createPetCreate`, `createCreate`) and is read from then on as that
 * shape, like a demoted action (demoteSamePathNames). A name another
 * operation holds is skipped, and with both held it is numbered on the
 * latter (`createCreate2` when operationIds hold `createPets` and
 * `createCreate`), as it is when both are its own name (`update2` for
 * `PUT /{id}/update`, which has no collection to take back and whose
 * `PUT /{id}` is `update`). Two kinds of name are not held. The name of
 * another action still to yield here, which gives it up in its turn:
 * `POST /pets/create` takes `createPets` beside `POST /pets/create-pets`,
 * whose `createPets` yields to `createCreatePets`, so no operation is left
 * with a name neither had. And a name held only by path-named operations
 * on other paths naming the noun the action names that a later pass tells
 * from it (nameIsFree with `apart`, the rule by which a qualifier joins such
 * a name): `POST /pets/create` takes `createPets` beside
 * `POST /pets/{id}/pets`, and the parameter then tells the two apart,
 * `createPets` and `createPetsById`, as it tells `POST /pets/pets` from
 * `POST /pets/{id}/pets`; beside `POST /pets/pets`, whose path has nothing
 * `/pets` lacks, the name counts as held and the action is `createCreate`.
 * Declaring either operation beside the action thus never takes its name
 * from it. An action beside an operationId of its name is left to the
 * numeric pass (`adoptPet2`), and two actions of one name to the qualifiers
 * (`adoptPetRescue`). Actions come in name order, then path order, and the
 * renames depend only on each operation's own path, so the result is
 * deterministic. An action that fell back to its non-action name is added
 * to `demoted`, as it is renamed, so every pass after — `apart` among them,
 * asked here for the actions still to come — reads its path as that shape.
 */
function yieldActionNames(
  operations: Operation[],
  pathNamed: ReadonlySet<Operation>,
  demoted: Set<Operation>,
  apiRootLengthOf: (op: Operation) => number,
  apart: (op: Operation, other: Operation, name: string) => boolean,
  rename: (op: Operation, name: string) => void,
): void {
  const isAction = (op: Operation) =>
    pathNamed.has(op) && !demoted.has(op) && inferAction(op.httpMethod, op.path, apiRootLengthOf(op)) !== null;
  const meeting = new Set(
    collidingGroups(operations)
      .filter((group) => group.some((op) => pathNamed.has(op) && !isAction(op)))
      .flatMap((group) => group.filter(isAction)),
  );
  const yielding = operations.filter(
    (op) => meeting.has(op) || (isAction(op) && verblessName(op.httpMethod, op.path, apiRootLengthOf(op)) === op.name),
  );
  yielding.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || comparePaths(a, b) || methodOrder(a, b));
  // The actions still to yield, whose current names every one of them gives up.
  const pending = new Set(yielding);
  // Every other name the service holds, kept current as actions are renamed,
  // so a rename never lands on a name another operation already has — least
  // of all one on the action's own path, which no later pass looks at again.
  const taken = new Set(operations.filter((op) => !pending.has(op)).map((op) => op.name));
  // The noun an operation names, read as the shape it has now (qualifierPath):
  // an action by the path its segment sits on (`Pets` for `/pets/create`),
  // one that fell back by its whole path. What nameIsFree compares with the
  // noun a path-named operation holding a name names.
  const nounOf = (op: Operation): string | null => {
    const root = apiRootLengthOf(op);
    const path = qualifierPath(op, root, !demoted.has(op));
    return inferResourceFromPath(path, root) ?? inferServiceNoun(path, root);
  };
  // The name each path and verb yielded to, which PUT and PATCH on one path share.
  const yieldedOnPath = new Map<string, string>();
  for (const op of yielding) {
    pending.delete(op);
    const root = apiRootLengthOf(op);
    const qualified = appendQualifier(op.name, inferServiceNoun(qualifierPath(op, root), root));
    const plain = fallbackOperationName(op.httpMethod, op.path, root, false);
    const onPath = `${inferVerb(op.httpMethod, op.path)} ${op.path}`;
    const free = (name: string) =>
      name !== op.name &&
      (!taken.has(name) || nameIsFree([op, ...pending], operations, pathNamed, nounOf, apart, op, name));
    let next = yieldedOnPath.get(onPath);
    if (next === undefined && free(qualified)) next = qualified;
    if (next === undefined) {
      // Read from here on as the shape it falls back to, by `apart` too.
      demoted.add(op);
      // Numbered when both are held, the CRUD operation declared or not, so
      // declaring it later never moves the action to a number.
      next = free(plain) ? plain : suffixedName(plain, taken);
    }
    yieldedOnPath.set(onPath, next);
    rename(op, next);
    taken.add(next);
    if (next !== qualified) demoted.add(op);
  }
}

/**
 * The name an action's method gives its path with the method's verb that
 * the action segment starts with taken off — the whole segment when it is
 * that verb alone: `create` (`POST /pets`) for `POST /pets/create`, `listAll`
 * (`GET /pets/all`) for `GET /pets/list-all`, `createPet`
 * (`POST /store/pets/{id}`) for `POST /store/pets/{id}/create`. `null` when
 * the segment does not start with one of the method's verbs (methodVerbs):
 * `bulk-delete`, `adopt`, `force-update`, and when the segment is the one
 * its service is named from (serviceSegmentIndex), so the path without it
 * sits in another service: `POST /create`, and `PUT /v1/{id}/update`
 * under a `/v1` root, whose `PUT /v1/{id}` is in `V1`. A bare parameter
 * before the segment is no other service: `PUT /{id}/update` and
 * `PUT /{id}` are both in `Default`. GET's item verb reads one item, so
 * `get` is what GET gives an item of what is left: `get` (`GET /pets/{id}`)
 * for `GET /pets/get`. An action whose name this is shares it with an
 * operation the document may declare, and yields it whether or not it
 * does (yieldActionNames).
 */
function verblessName(method: HttpMethod, path: string, apiRootLength: number): string | null {
  const segments = pathSegments(path);
  const [verb, ...rest] = splitWords(segments[segments.length - 1] ?? '');
  const word = verb?.toLowerCase();
  if (word === undefined || !methodVerbs(method).includes(word)) return null;
  if (serviceSegmentIndex(path, apiRootLength) === segments.length - 1) return null;
  const twin = rest.length > 0 ? [...segments.slice(0, -1), rest.join('-')] : segments.slice(0, -1);
  if (word !== METHOD_VERBS[method].collection && !twin[twin.length - 1].startsWith('{')) twin.push('{id}');
  return fallbackOperationName(method, '/' + twin.join('/'), apiRootLength);
}

/**
 * The last check on one path, after every pass has run. Each pass renames
 * path-named operations, and a new name can be one another operation on the
 * same path already holds: the service noun restored to `GET /api/notes`
 * beside `operationId: list` on `/api/{teamId}/notes` is `listNotes`, which
 * `POST /api/notes` may carry as its operationId. No pass after the first
 * looks at one path again, since collidingGroups leaves a name shared on one
 * path alone, so the sharing rule of demoteSamePathNames is applied once
 * more here: a path-named operation that shares its name with an
 * operationId-named operation on its path, or with a path-named one of
 * another CRUD verb, takes the first numeric suffix free in the service,
 * silently, as the numeric pass numbers a path-named operation. The keeper is
 * the operationId-named operation, else the first path-named one in
 * HTTP_METHODS order.
 */
function numberSamePathNames(
  operations: Operation[],
  pathNamed: ReadonlySet<Operation>,
  rename: (op: Operation, name: string) => void,
): void {
  const taken = new Set(operations.map((op) => op.name));
  const verbOf = (op: Operation) => inferVerb(op.httpMethod, op.path);
  for (const onPath of operationsByPath(operations).values()) {
    const byName = new Map<string, Operation[]>();
    for (const op of onPath) byName.set(op.name, [...(byName.get(op.name) ?? []), op]);
    for (const [name, sharing] of byName) {
      if (sharing.length < 2) continue;
      const keeper = sharing.find((op) => !pathNamed.has(op)) ?? sharing[0];
      for (const op of sharing) {
        if (op === keeper || !pathNamed.has(op)) continue;
        if (pathNamed.has(keeper) && verbOf(op) === verbOf(keeper)) continue;
        const next = suffixedName(name, taken);
        rename(op, next);
        taken.add(next);
      }
    }
  }
}

/**
 * The operations of a service grouped by path, paths in lexical order and
 * each path's operations in HTTP_METHODS order, so a pass over them depends
 * only on the document's paths and methods, never on its order.
 */
function operationsByPath(operations: Operation[]): Map<string, Operation[]> {
  const byPath = new Map<string, Operation[]>();
  for (const op of operations) byPath.set(op.path, [...(byPath.get(op.path) ?? []), op]);
  return new Map([...byPath.keys()].sort().map((path) => [path, (byPath.get(path) ?? []).sort(methodOrder)]));
}

/** Operations in HTTP_METHODS order (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS, TRACE). */
function methodOrder(a: Operation, b: Operation): number {
  return HTTP_METHODS.indexOf(a.httpMethod) - HTTP_METHODS.indexOf(b.httpMethod);
}

/**
 * `base` with the first numeric suffix, from 2, that no name in `taken` has,
 * spelled by numberedName: `updatePet2`, and `updateTop10No2` for a base
 * that ends in a digit.
 */
function suffixedName(base: string, taken: ReadonlySet<string>): string {
  let n = 2;
  while (taken.has(numberedName(base, n))) n++;
  return numberedName(base, n);
}

/**
 * The groups of operations that share a name but not a path, in name order.
 * A name shared only by operations on one path is not a collision and is
 * excluded: after demoteSamePathNames such operations are path-named and
 * their methods take one verb (PUT + PATCH).
 *
 * Name order, not document order: the numeric pass draws suffixed names from
 * one pool per service, and two groups can reach the same one (`listNotes1`
 * + `No2` and `listNotes1No` + `2`, see numberedName), so whichever is
 * served first decides. Names are unique per group, so this is a total
 * order, and with the members of a group also sorted the whole assignment
 * depends only on the paths.
 */
function collidingGroups(operations: Operation[]): Operation[][] {
  const byName = new Map<string, Operation[]>();
  for (const op of operations) {
    const group = byName.get(op.name) ?? [];
    group.push(op);
    byName.set(op.name, group);
  }
  return [...byName.entries()]
    .filter(([, group]) => new Set(group.map((op) => op.path)).size > 1)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, group]) => group);
}

/** Operations in path order, by code unit, the one tie-break every pass of disambiguateOperationNames uses. */
function comparePaths(a: Operation, b: Operation): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * One pass of disambiguateOperationNames on one colliding group: the group's
 * path-named members take the names the pass proposes for them when the pass
 * tells the group apart, and only names no operation outside the group has.
 * An operationId-named member is never renamed and stands at its own name.
 *
 * `proposal` is the name a path-named member would take, compared as
 * written: a pass that must not part two paths on a word's number alone
 * spells it alike for both before proposing (the deeper context of
 * `/org/teams/members` and `/org/teams/{teamId}/members` is `Teams` for
 * both, never `Teams` beside `Team`), and a pass whose number is the point
 * (the plural, `getPets` beside `getPet`) proposes it as it is. Three rules
 * follow, each on this one place:
 *
 *   - The pass is skipped for the group when every proposal is one name. A
 *     qualifier the colliding paths all carry — `Teams` above — would move
 *     the collision further from the plain name and tell nothing apart; the
 *     next pass (`ByTeamId`) is what does.
 *   - A proposal an operation outside the group already has is not taken
 *     (nameIsFree): the member keeps its name for this pass and the next pass
 *     is tried, so `/org/members/archived` beside `/org/archived_members`,
 *     whose name is `listArchivedMembers`, is never `listArchivedMembers2`,
 *     which reads as a variant of a path it is unrelated to; a number is for
 *     when no pass is left. Its colliding twin `/org/teams/archived` still
 *     takes `listArchivedTeams`, and `listArchived` is then its own.
 *   - Members with one proposal stay one group for the next pass: they take
 *     it together — `/orgs/{orgId}/groups/members` and
 *     `/orgs/{orgId}/groups/{groupId}/members` beside `/orgs/teams/members`
 *     are `listMembersGroups` both, told apart next by `ByGroupId` — and are
 *     numbered on it when nothing after tells them apart. Members on one path
 *     (PUT + PATCH) share a name by the same rule.
 *
 * Which names are taken is read when the group is reached, so groups a pass
 * served earlier — in name order (collidingGroups) — hold their new names
 * against it, and the outcome depends only on the paths.
 */
function qualifyGroup(
  group: readonly Operation[],
  operations: readonly Operation[],
  pathNamed: ReadonlySet<Operation>,
  nounOf: (op: Operation) => string | null,
  apart: (op: Operation, other: Operation, name: string) => boolean,
  proposal: (op: Operation) => string,
  rename: (op: Operation, name: string) => void,
): void {
  const proposals = new Map(group.map((op) => [op, pathNamed.has(op) ? proposal(op) : op.name]));
  const clusters = new Map<string, Operation[]>();
  for (const op of [...group].sort(comparePaths)) {
    const name = proposals.get(op) ?? op.name;
    clusters.set(name, [...(clusters.get(name) ?? []), op]);
  }
  if (clusters.size <= 1) return;
  for (const [name, members] of clusters) {
    if (!members.every((op) => nameIsFree(group, operations, pathNamed, nounOf, apart, op, name))) continue;
    for (const op of members) {
      if (pathNamed.has(op)) rename(op, name);
    }
  }
}

/**
 * Whether `name` is free for `op`, a member of `group`: no operation outside
 * the group has it, or every operation that has it is path-named, names the
 * noun `op` names (`nounOf`, compared as sameNoun compares) and is one a
 * later pass tells from `op` (`apart`) — the nested collection of the
 * service's own word, `/notes/{noteId}/notes` as `listNotes` beside `/notes`.
 * Such a name the member takes and joins the group of, and the passes after
 * tell the two apart by what does differ between their paths: `listNotes`
 * and `listNotesByNoteId`, `getNote` and `getNoteByChildId`. A name an
 * operationId-named operation has is never free, nor is one a path-named
 * operation of another noun has: `listArchivedMembers` on
 * `/org/archived_members` beside the `Archived` of `/org/members/archived`,
 * which nothing after could tell apart; nor `listNotes` on `/notes/notes`
 * beside `/notes`, whose path has nothing `/notes` lacks: joined, the two
 * would only be numbered, the number landing on the name one of them had.
 */
function nameIsFree(
  group: readonly Operation[],
  operations: readonly Operation[],
  pathNamed: ReadonlySet<Operation>,
  nounOf: (op: Operation) => string | null,
  apart: (op: Operation, other: Operation, name: string) => boolean,
  op: Operation,
  name: string,
): boolean {
  const noun = nounOf(op);
  return operations.every((other) => {
    if (group.includes(other) || other.name !== name) return true;
    const otherNoun = pathNamed.has(other) ? nounOf(other) : null;
    return (
      noun !== null &&
      otherNoun !== null &&
      sameNoun(otherNoun.toLowerCase(), noun.toLowerCase()) &&
      apart(op, other, name)
    );
  });
}

/**
 * Append a qualifier to an operation name without repeating what the name
 * already says. A qualifier never contributes the same word twice in a row:
 * the deeper context of `/api/analytics/analytics/teams` is
 * `AnalyticsAnalytics`, which joins as `listTeamsAnalytics`. Only the same
 * word is a repeat there, compared on the camelCase boundary and
 * case-insensitively: a plural segment and its singular are two words, so
 * `listTags` + `NotesNote`, the deeper context of `/x/notes/{id}/note/tags`
 * as written, is `listTagsNotesNote`, told from the `listTagsNotes` of
 * `/x/notes/{id}/tags`. The words that remain are then joined where they
 * overlap the end of the name: `listNotes` + `Notes` and `listOAuth2Tokens`
 * + `OAuth2Tokens` stay as they are, and `listTeams` + `TeamsAnalytics` is
 * `listTeamsAnalytics`. That overlap compares words as nouns (sameNoun), so
 * a noun the name ends with is not repeated in the other number either:
 * `listNotes` + `Note` and `listAliases` + `Alias`, the deeper contexts of
 * `/orgs/notes/{id}/notes` and `/org/aliases/{id}/aliases`, stay `listNotes`
 * and `listAliases`. Nor is the word the name ends with added right after
 * such an overlap: `listNotes` + `NoteNotes` stays `listNotes`, never
 * `listNotesNotes`. The name's own words are never touched.
 */
function appendQualifier(name: string, qualifier: string | null): string {
  if (!qualifier) return name;
  const have = splitWords(name).map((w) => w.toLowerCase());
  const words = splitWords(qualifier).filter((w, i, all) => i === 0 || w.toLowerCase() !== all[i - 1].toLowerCase());
  const want = words.map((w) => w.toLowerCase());
  // The longest run of words that both ends the name and starts the qualifier.
  let overlap = Math.min(have.length, want.length);
  while (overlap > 0 && !want.slice(0, overlap).every((w, i) => sameNoun(w, have[have.length - overlap + i]))) {
    overlap--;
  }
  // Past a run in the other number (`Note` against `listNotes`), the next word may be the name's last word itself.
  if (want[overlap] === have[have.length - 1]) overlap++;
  const rest = words.slice(overlap);
  return rest.length === 0 ? name : toCamelCase([name, ...rest].join('_'));
}

/**
 * Whether two lowercase words name one noun: they are the same word, or
 * their singular forms (singularizePathSegment) are — `notes` and `note`,
 * `aliases` and `alias`, `analyses` and `analysis`. singularizePathSegment
 * is idempotent, so a word that is already singular is its own singular
 * form and is never shortened a second time on one side only (`alias`
 * compares as `alias`, not `alia`, against the `alias` that `aliases`
 * becomes). Two words the stemmer cannot relate, `canvases` and `canvas`,
 * are different nouns here, as they are everywhere else.
 */
function sameNoun(a: string, b: string): boolean {
  return a === b || singularizePathSegment(a) === singularizePathSegment(b);
}

/**
 * The path a colliding operation's resource and deeper context are read
 * from: the path without the segments whose words the name already carries
 * ahead of its last word, so that what remains ends with the word the name
 * ends with, which appendQualifier leaves alone, and the rest is what sets
 * the colliding paths apart.
 *
 * For an action (inferAction) it is the path without the action segment:
 * `adoptPet` on `/shop/rescue/pets/{id}/adopt` is read as
 * `/shop/rescue/pets/{id}`, whose resource `Pet` the name ends with and whose
 * deeper context `Rescue` tells it from `/shop/pets/{id}/adopt`, rather than
 * the verb coming back as `adoptPetAdopt`. For a singleton (inferSingleton)
 * it is the path without the parent (itemParentIndex) and the parameter
 * before the segment: `getPetStatus` on `/shop/rescue/pets/{id}/status` is
 * read as `/shop/rescue/status`, whose resource `Status` the name ends with,
 * so the same `Rescue` tells it from `/shop/pets/{id}/status` rather than
 * `Pet` coming back as `getPetStatusPet`. The parent's own spelling is left
 * to the plural pass (writtenParentName), so `/shop/pets/{id}/status` beside
 * `/shop/pet/{id}/status` is `getPetsStatus`. Every other operation is read
 * whole, as is an action that gave its name up (demoteSamePathNames,
 * yieldActionNames; `actions` false), whose name is the next shape's.
 */
function qualifierPath(op: Operation, apiRootLength: number, actions = true): string {
  const segments = pathSegments(op.path);
  if (actions && inferAction(op.httpMethod, op.path, apiRootLength)) return '/' + segments.slice(0, -1).join('/');
  if (inferSingleton(op.path, apiRootLength)) {
    const parent = itemParentIndex(segments, apiRootLength);
    return '/' + segments.filter((_, i) => i !== parent && i !== segments.length - 2).join('/');
  }
  return op.path;
}

/**
 * The path parameters in path order, each as the PascalCase word that
 * `By<Param>` spells it with. Mirrors derivePathModelBaseName's spelling of a
 * parameter segment, so `{team_id}` and `{teamId}` read alike. A parameter
 * that carries a custom method (`{petId}:adopt`) is the parameter alone,
 * `PetId`, since pathSegments has split the verb off.
 */
function pathParamWords(path: string): string[] {
  return pathSegments(path)
    .filter((segment) => isParameterSegment(segment))
    .map((segment) => toPascalCase(segment.replace(/[{}]/g, '')));
}

/** The parameter words (pathParamWords) that every one of the paths carries. */
function sharedPathParams(paths: readonly string[]): ReadonlySet<string> {
  const words = paths.map((path) => new Set(pathParamWords(path)));
  return new Set([...(words[0] ?? [])].filter((word) => words.every((set) => set.has(word))));
}

/**
 * `By<Param>` for each path parameter not in `shared`, in path order, as one
 * qualifier: `/v1/{teamId}/notes` → `ByTeamId`, `/a/{x}/b/{y}/c` → `ByXByY`,
 * and `/api/{teamId}/notes/{noteId}` → `ByTeamId` when the colliding paths
 * all carry `noteId`. Empty for a path with no parameter of its own.
 */
function inferByParamsSuffix(path: string, shared: ReadonlySet<string>): string {
  return pathParamWords(path)
    .filter((word) => !shared.has(word))
    .map((word) => 'By' + word)
    .join('');
}

/**
 * The resource noun inferResourceFromPath leaves off because it is the
 * segment the service was named from, spelled as that function would have
 * spelled it (pathSegmentNoun): `Notes` for `/api/notes` and
 * `/api/{teamId}/notes` under an `/api` root and for a root-less `/notes`,
 * `Note` for the item `/api/notes/{id}`. Null when the last literal segment
 * past the API root is a different word (`/api/notes/{id}/tags`, whose `Tags`
 * the plain name already carries) or when nothing literal follows the root
 * (`/api/v1/{id}`). `singularItem` false keeps an item's noun as the path
 * spells it (`Notes` for `/api/notes/{id}`), for the service-noun qualifier
 * when the singular gives a name already taken (disambiguateOperationNames).
 */
function inferServiceNoun(path: string, apiRootLength: number, singularItem = true): string | null {
  const segments = pathSegments(path);
  let last = segments.length - 1;
  while (last >= apiRootLength && isParameterSegment(segments[last])) last--;
  if (last < apiRootLength || last !== serviceSegmentIndex(path, apiRootLength)) return null;
  return toPascalCase(singularItem ? pathSegmentNoun(segments, last) : segments[last]);
}

/**
 * Extract a deeper disambiguation context from the path when the resource
 * noun isn't unique enough: the literal segments between the service segment
 * and the resource, joined in path order, each spelled as pathSegmentNoun
 * spells it — singular when a path parameter follows it, since the segment
 * then addresses one item, and as written otherwise.
 *
 * /users/{id}/legacy/factors → "Legacy"
 * /store/cats/{id}/toys/{toyId} → "Cat" (one cat's toys), so `getToyCat` beside `/store/dogs/{id}/toys/{toyId}`
 * /store/cats/toys/{toyId} → "Cats" (no one cat), so `getToyCats` beside `/store/dogs/toys/{toyId}`
 * /org/analytics/analytics/teams → "AnalyticsAnalytics" (appendQualifier collapses the repeat)
 * /users/{id}/auth_factors → null: nothing lies between the service and the resource
 *
 * `Cat` and `Cats` are one noun, so beside each other the two cat paths are
 * not told apart by it (qualifyGroup): `/store/cats/{id}/toys/{toyId}` and
 * `/store/cats/toys/{toyId}` are `getToyById` and `getToy`, by the
 * parameter that does tell them apart.
 *
 * The API root the path sits under (`apiRootLength`, see documentApiRoot) is
 * left out along with the service segment that follows it, so
 * /api/v1/core/auth/permissions in `Core` contributes "Auth", not "V1CoreAuth".
 * `singularItem` false keeps every segment as the path spells it (`Pets` for
 * `/store/pets/{id}/toys/{toyId}`), for the qualifier that falls back to the
 * plural when the singular does not tell two paths apart (see
 * disambiguateOperationNames). The stemmer's limits reach every segment it
 * singularises: `/messages/sms/{smsId}/attachments` contributes "Sm".
 */
function inferDeeperContext(path: string, apiRootLength = 0, singularItem = true): string | null {
  const segments = pathSegments(path);
  const nouns: string[] = [];
  for (let i = apiRootLength; i < segments.length; i++) {
    if (!isParameterSegment(segments[i])) nouns.push(singularItem ? pathSegmentNoun(segments, i) : segments[i]);
  }
  // Skip first (service) and last (already used) — use the middle ones
  if (nouns.length >= 3) {
    return toPascalCase(nouns.slice(1, -1).join('_'));
  }
  return null;
}

/**
 * Extract mutually-exclusive parameter groups from the `x-mutually-exclusive-parameter-groups`
 * operation extension. Cross-references grouped parameter names against the already-extracted
 * IR parameter arrays so emitters get object-identity references.
 *
 * Each group gets `kind: 'parameter'` (`ParameterGroup.kind`): its members
 * are parameters of the operation.
 *
 * `ignoredHeaders` are the case-folded names of the `Accept`, `Content-Type`
 * and `Authorization` headers the operation declared and the parser dropped
 * (`isIgnoredHeaderParameter`, #414). A variant member naming one is in
 * `parameters[]` but is no parameter the SDK sends, so it is dropped from
 * the variant with a warning — as is a variant left with no member, and a
 * group left with no variant — rather than failing the parse with a message
 * that says the parameter does not exist.
 */
function extractParameterGroups(
  op: OperationObject,
  allIRParams: Parameter[],
  operationContext: string,
  ignoredHeaders: ReadonlySet<string> = new Set(),
): ParameterGroup[] | undefined {
  const raw = op['x-mutually-exclusive-parameter-groups'];
  if (!raw || typeof raw !== 'object') return undefined;

  const paramByName = new Map<string, Parameter>();
  for (const p of allIRParams) {
    paramByName.set(p.name, p);
  }

  const groups: ParameterGroup[] = [];

  for (const [groupName, groupDef] of Object.entries(raw)) {
    if (!groupDef || typeof groupDef !== 'object') {
      throw new Error(
        `Malformed x-mutually-exclusive-parameter-groups.${groupName} in ${operationContext}: expected an object with "optional" and "variants".`,
      );
    }

    if (typeof groupDef.optional !== 'boolean') {
      throw new Error(
        `Malformed x-mutually-exclusive-parameter-groups.${groupName}.optional in ${operationContext}: expected a boolean.`,
      );
    }

    if (!groupDef.variants || typeof groupDef.variants !== 'object') {
      throw new Error(
        `Malformed x-mutually-exclusive-parameter-groups.${groupName}.variants in ${operationContext}: expected an object mapping variant names to parameter name arrays.`,
      );
    }

    if (Object.keys(groupDef.variants).length === 0) {
      throw new Error(
        `Malformed x-mutually-exclusive-parameter-groups.${groupName} in ${operationContext}: group has zero variants.`,
      );
    }

    const variants = Object.entries(groupDef.variants).flatMap(([variantName, paramNames]) => {
      if (!Array.isArray(paramNames) || paramNames.length === 0) {
        throw new Error(
          `Malformed x-mutually-exclusive-parameter-groups.${groupName}.variants.${variantName} in ${operationContext}: expected a non-empty array of parameter names.`,
        );
      }
      const variantPath = `x-mutually-exclusive-parameter-groups.${groupName}.variants.${variantName}`;
      const parameters: Parameter[] = [];
      for (const pName of paramNames) {
        const irParam = paramByName.get(pName);
        if (irParam) {
          parameters.push(irParam);
          continue;
        }
        // The member names a header the operation declared and OpenAPI says
        // to ignore (#414): it is in `parameters[]`, so the error below would
        // point at the wrong cause. The header is set by the request's media
        // types or its `security`, never by a parameter, so the member is
        // dropped from the variant.
        if (typeof pName === 'string' && ignoredHeaders.has(foldHeaderName(pName))) {
          console.warn(
            `[oagen] Warning: ${variantPath} in ${operationContext} names the header parameter "${pName}", ` +
              'which OpenAPI says to ignore (an Accept, Content-Type or Authorization header is set by the ' +
              "request's media types and security, not by a parameter). Dropping it from the variant.",
          );
          continue;
        }
        throw new Error(
          `${variantPath} references parameter "${pName}" which does not exist in the operation's parameters[] (${operationContext}).`,
        );
      }
      if (parameters.length === 0) {
        console.warn(
          `[oagen] Warning: ${variantPath} in ${operationContext} names only header parameters OpenAPI says to ignore. ` +
            'Dropping the variant.',
        );
        return [];
      }
      return [{ name: variantName, parameters }];
    });

    if (variants.length === 0) {
      console.warn(
        `[oagen] Warning: x-mutually-exclusive-parameter-groups.${groupName} in ${operationContext} is left with no ` +
          'variant once the header parameters OpenAPI says to ignore are dropped. Dropping the group.',
      );
      continue;
    }

    groups.push({
      name: groupName,
      kind: 'parameter',
      optional: groupDef.optional,
      variants,
    });
  }

  return groups.length > 0 ? groups : undefined;
}

/**
 * Extract mutually-exclusive body parameter groups from the
 * `x-mutually-exclusive-body-groups` operation extension. Unlike query
 * parameter groups (whose parameters live in operation.queryParams), a
 * member of a body group is an object of its own: it names a field of the
 * request body. Emitters use the group's presence to generate sum-type
 * interfaces and custom JSON marshalling instead of flat optional fields.
 * Each group gets `kind: 'body'` (`ParameterGroup.kind`), which tells it
 * from a group of parameters.
 *
 * This function reads the names only. Each member gets the type and the doc
 * text of the field that it names from `settleBodyGroupMembers`, which reads
 * `Operation.requestBody` and the models. So a member has the `TypeRef` of
 * the field of the model that declares it, and the body that `requestBody`
 * is read from (`selectRequestBodyContent`) is the body of the members too.
 */
function extractBodyParameterGroups(op: OperationObject, operationContext: string): ParameterGroup[] | undefined {
  const raw = op['x-mutually-exclusive-body-groups'];
  if (!raw || typeof raw !== 'object') return undefined;

  const groups: ParameterGroup[] = [];

  for (const [groupName, groupDef] of Object.entries(raw)) {
    if (!groupDef || typeof groupDef !== 'object') continue;
    if (typeof groupDef.optional !== 'boolean') continue;
    if (!groupDef.variants || typeof groupDef.variants !== 'object') continue;
    if (Object.keys(groupDef.variants).length === 0) continue;

    const variants = Object.entries(groupDef.variants).map(([variantName, paramNames]) => {
      if (!Array.isArray(paramNames) || paramNames.length === 0) {
        throw new Error(
          `Malformed x-mutually-exclusive-body-groups.${groupName}.variants.${variantName} in ${operationContext}: expected a non-empty array of parameter names.`,
        );
      }
      const parameters: Parameter[] = paramNames.map((pName) => bodyGroupMember(pName));

      // Optional variant membership: fields the caller may omit when using
      // this variant. Only names that actually belong to the variant count —
      // anything else in the extension is ignored rather than fatal.
      const rawOptionalFields =
        groupDef.optionalFields && typeof groupDef.optionalFields === 'object'
          ? groupDef.optionalFields[variantName]
          : undefined;
      const optionalParameters = Array.isArray(rawOptionalFields)
        ? rawOptionalFields.filter((name): name is string => typeof name === 'string' && paramNames.includes(name))
        : [];

      return {
        name: variantName,
        parameters,
        ...(optionalParameters.length > 0 ? { optionalParameters } : {}),
      };
    });

    const group: ParameterGroup = {
      name: groupName,
      kind: 'body',
      optional: groupDef.optional,
      variants,
    };
    recordBodyGroup(group, operationContext);
    groups.push(group);
  }

  return groups.length > 0 ? groups : undefined;
}

/** A response placeholder for detecting a strategy from the query parameters alone. */
const UNKNOWN_RESPONSE: TypeRef = { kind: 'primitive', type: 'unknown' };

function buildOperation(
  method: HttpMethod,
  path: string,
  op: OperationObject,
  /** The Path Item's `parameters`, as written (`declaredParameterEntries`). */
  pathLevelParams: PathItem['parameters'],
  pathItemDocs: PathItemDocs,
  pathModelBaseName: string,
  /** The name the operation starts with (`planOperations`); the naming passes settle the one it ends with. */
  operationName: string,
  document: Record<string, unknown>,
  serviceName?: string,
  componentSchemas?: Record<string, SchemaObject>,
  componentParameters?: Record<string, Record<string, unknown>>,
  componentRequestBodies?: Record<string, Record<string, unknown>>,
  componentExamples?: Record<string, Record<string, unknown>>,
  componentHeaders?: Record<string, Record<string, unknown>>,
  componentResponses?: Record<string, Record<string, unknown>>,
  deferred: DeferredInlineType[] = [],
  servers?: ServerEntry[],
  refSiblingDescriptions: SiblingDocs = 'override',
  componentResponseModelNames?: ReadonlyMap<string, string>,
  paginationHint?: unknown,
  /** The component models and the models their fields mint (`PaginationExtractionOptions.componentModels`). */
  componentModels?: Model[],
  registry?: ModelShapeRegistry,
  /**
   * The `operationId` the operation's models are named from when the
   * document reuses its own (`resolveReusedOperationIds`) or another id
   * cleans to its stem (`resolveContestedOperationIdStems`): the name the
   * reuse renamed it to, or `null` to name them from the path; absent, its
   * own.
   */
  modelOperationId?: string | null,
  /**
   * The names the operation's inline request and success bodies give up to
   * another operation, each with the name its model or inline enum takes
   * instead (`resolveBodyNameYields`, #683); absent when it gives none up.
   */
  bodyNameYields?: BodyNameYields,
  /** The definitions the Operation Object keeps for its success bodies' copies, shared by every path that reads it (`ResponseTypingContext.kept`, #672). */
  kept?: KeptSuccessModels,
  /** What each component response's body gives up, wherever it is mounted (`ResponseTypingContext.componentYields`, #712). */
  componentYields?: ReadonlyMap<string, BodyNameYields>,
): {
  operation: Operation;
  inlineModels: Model[];
  inlineModelBundles: InlineModelBundle[];
  envelopeCompanions?: EnvelopeCompanion[];
  /** What the 2xx bodies the operation mounts from `components/responses` contribute (`MountedComponentBodies`). */
  mounted: MountedComponentBodies;
  /** What the shape registry records as the owner of this operation's models (see `headerOperationQualifier`). */
  operationQualifier: string;
  /** What a merge pass prefixes to one of this operation's models it must rename (`InlineModelBundle.qualifier`). */
  modelQualifier: string;
  /** Each success body a `components/responses` entry declares (`OperationExtractionResult.componentSites`). */
  componentBodies: TypeRef[];
  /** The operation's `callbacks` map, when the Operation Object carries the key, for `extractCallbacks` (#382). */
  declaredCallbacks?: DeclaredCallbacks;
} {
  const opLabel = operationLabel(op, path, method);
  // The Operation Object as every model name reads it (the request and
  // response bodies, the error and fallback bodies, the qualifiers): with
  // the `operationId` the reuse of its own, or the contest of its stem,
  // leaves it, if any.
  const namingOp = modelOperationId === undefined ? op : { ...op, operationId: modelOperationId ?? undefined };
  // Resolve a `components/requestBodies` ref up front so body extraction, body
  // parameter groups, and the body-ownership rule below all read one object.
  const requestBodyObject = resolveRequestBodyRef(
    op.requestBody,
    componentRequestBodies,
    opLabel,
    refSiblingDescriptions,
  );
  // An operation-level parameter overrides a path-level one with the same
  // identity — `parameterKey`: location and name, a header's name
  // case-folded, so a path-level `X-Pet-Token` and an operation-level
  // `x-pet-token` are one header (#295) — rather than adding a second entry.
  // Operation params come last, so last-write-wins; Map.set keeps the
  // original insertion position, so path-level parameter ordering is
  // preserved. An `Accept`, `Content-Type` or `Authorization` header is
  // dropped, as OpenAPI requires (`isIgnoredHeaderParameter`, #414).
  const paramsByIdentity = new Map<string, ParameterObject>();
  // The dropped headers' names, case-folded, for `extractParameterGroups`:
  // a group variant that names one has the member dropped, not the parse failed.
  const ignoredHeaders = new Set<string>();
  for (const raw of declaredParameterEntries(pathLevelParams, op.parameters, opLabel)) {
    const param = resolveParameterRef(raw, componentParameters, opLabel, refSiblingDescriptions);
    // An entry that is no object, inline or at the end of a `$ref` chain, is
    // no parameter: warned about there, and skipped (#664).
    if (!param) continue;
    if (isIgnoredHeaderParameter(param)) {
      ignoredHeaders.add(foldHeaderName(param.name));
      continue;
    }
    paramsByIdentity.set(parameterKey(param.in, param.name), param);
  }
  const allParams = [...paramsByIdentity.values()];

  const hasIdempotencyHeader = allParams.some(isIdempotencyKeyHeader);
  // Reported here, once per parameter the operation types: `extractParams`
  // runs per location, and the passes that re-read a parameter's schema
  // stay silent. The idempotency header is not typed (see `extract` below),
  // so a `content` map on it is not reported.
  for (const param of allParams) {
    if (isIdempotencyKeyHeader(param)) continue;
    warnUnreadParameterContent(
      param,
      `Parameter "${param.name}" (in: ${param.in}) on ${opLabel}`,
      `the parameter "${param.name}" (in: ${param.in}) of ${opLabel}`,
    );
  }

  // A parameter the spec declares both as `in: query` and as a request-body
  // property is one value with two wire locations. On a body-carrying method
  // it travels in the body only: duplicating it into the URL puts body-grade
  // material (OAuth codes, client secrets) into access logs and exception
  // traces, and emitters that surface both copies grow a second public
  // parameter for the same field. RFC 6749 §4.1.3 puts token-request
  // parameters in the body for the same reason. GET/DELETE keep every
  // declared query parameter — they have no body to prefer.
  //
  // One carve-out: a query parameter named by `x-mutually-exclusive-parameter-groups`
  // stays a parameter. The extension models it as one, the group resolver
  // below looks it up in the parameter arrays, and emitters already route
  // groups into the body on body-carrying methods, so nothing reaches the URL.
  const groupedQueryNames = collectParameterGroupMemberNames(op);
  const bodyOwnedNames = new Set<string>();
  if (BODY_CARRYING_METHODS.has(method)) {
    const bodySchema = selectRequestBodyContent(requestBodyObject)?.schema;
    for (const name of collectBodyPropertyNames(bodySchema, componentSchemas)) {
      if (!groupedQueryNames.has(name)) bodyOwnedNames.add(name);
    }
  }
  const wireParams =
    bodyOwnedNames.size > 0 ? allParams.filter((p) => !(p.in === 'query' && bodyOwnedNames.has(p.name))) : allParams;

  // Use the service name as context so inline parameter enums get qualified
  // names. e.g., service "Auth" + param "provider" → "AuthProvider".
  const opContext = serviceName;
  // Names this operation's models in the shape registry, and qualifies a
  // deferred model's name when one of them is taken across operations.
  const operationQualifier = headerOperationQualifier(namingOp, pathModelBaseName, opContext);
  // What the typing of a parameter, a response header or a secondary,
  // fallback or error body reads from the operation and the spec; a schema
  // deferred through it is typed once every operation has been read
  // (`resolveDeferredInlineTypes`).
  const typing: ResponseTypingContext = {
    document,
    componentHeaders,
    componentSchemas,
    componentResponses,
    serviceName: opContext,
    operationQualifier,
    deferred,
    refSiblingDescriptions,
    componentResponseModelNames,
    registry,
    ...(bodyNameYields && { yields: bodyNameYields }),
    ...(componentYields && { componentYields }),
    ...(kept && { kept }),
  };
  // One location's parameters, typed by `extractParams`. A parameter whose
  // inline schema mints a model is deferred once the responses have been
  // read (`deferParameterModels`, after `extractResponses` below), so the
  // model is created under a name nothing else owns and a response header
  // the operation types keeps the name it has.
  const pendingParams: Array<[raw: ParameterObject[], typed: Parameter[], location: ParameterObject['in']]> = [];
  const extract = (location: ParameterObject['in'], source: ParameterObject[] = wireParams): Parameter[] => {
    const params = extractParams(
      source,
      location,
      opContext,
      componentSchemas,
      componentExamples,
      opLabel,
      refSiblingDescriptions,
    );
    pendingParams.push([source.filter((p) => p.in === location), params, location]);
    return params;
  };
  const pathParams = extract('path');
  const queryParams = extract('query');
  // The idempotency header is the SDK's to inject (`injectIdempotencyKey`), not a parameter to type.
  const headerParams = extract(
    'header',
    wireParams.filter((p) => !isIdempotencyKeyHeader(p)),
  );
  const cookieParams = extract('cookie');
  // Keep the body-owned declarations on the operation so downstream passes
  // (inline-enum collection, the compat surface) still see what the spec
  // declared, even though no emitter serializes them to the URL.
  const bodyOwnedQueryParams =
    bodyOwnedNames.size > 0
      ? extract(
          'query',
          allParams.filter((p) => p.in === 'query' && bodyOwnedNames.has(p.name)),
        )
      : [];

  // The two lists do not hold the place of a parameter among the query
  // parameters of the document. `queryParamOrder` holds it, so a reader that
  // moves a parameter between the lists can give it that place again (the
  // public-client surface, for a narrowed body: `splitQueryParams`).
  const { queryParamOrder } = queryParamLists(
    documentQueryParams({
      queryParams,
      bodyOwnedQueryParams,
      queryParamOrder: allParams.filter((p) => p.in === 'query').map((p) => p.name),
    }),
    (param) => bodyOwnedQueryParams.includes(param),
  );

  const reqBodyModels: Model[] = [];
  const {
    body: requestBody,
    encoding: requestBodyEncoding,
    contentType: requestBodyContentType,
    description: requestBodyDescription,
    contentTypes: requestBodyContentTypes,
    contents: requestBodyContents,
  } = extractRequestBody(requestBodyObject, namingOp, pathModelBaseName, reqBodyModels, componentSchemas, opLabel, {
    document,
    componentHeaders,
    deferred,
    operationQualifier,
    componentSchemas,
  });
  // Read off the resolved body so a `components/requestBodies` ref's flag
  // counts. Only `true` makes the body required: OpenAPI defaults the flag
  // to `false`, and a non-boolean value is not a declaration of requiredness.
  // Set exactly when the body declares a media type, read or not, so a body
  // carried in `requestBodyContents` alone keeps it, as a webhook's does.
  const requestBodyRequired = requestBodyContentTypes !== undefined ? requestBodyObject?.required === true : undefined;

  // The page parameter's first value is read from its schema as written —
  // `schema`, else the picked `content` entry's (`parameterTyping`) — so a
  // `default`/`minimum` behind `allOf: [{ $ref }]` or a nullable wrapper —
  // which the IR parameter's own `default` does not carry — still counts.
  const querySchemas = new Map(
    wireParams.filter((p) => p.in === 'query').map((p) => [p.name, parameterSchema(p)] as const),
  );
  const pageStartOf = (param: Parameter | undefined): number =>
    derivePageStart(param, param && querySchemas.get(param.name), componentSchemas);

  // Whether an override was written at all, usable or not: an envelope that
  // ends up with no iterator is warned about only when none was, since a
  // rejected override has already been warned about by name.
  const overrideGiven = op['x-pagination'] !== undefined || paginationHint !== undefined;
  // The explicit pagination override — config hint over `x-pagination` — is
  // validated before the response is classified: `strategy: 'none'` must keep
  // a list envelope from being unwrapped into a bare array, and an explicit
  // `dataPath` is resolved against the response while its schema is at hand.
  let paginationOverride = resolvePaginationOverride({ extension: op['x-pagination'], hint: paginationHint }, opLabel);
  const paginationDisabled = paginationOverride?.hint.strategy === 'none';
  // The pagination the query parameters alone yield, read before the
  // response is: `UNKNOWN_RESPONSE` stands in for the response, whose item
  // type this read never uses.
  const paginationFromParamsAlone =
    detectPagination(UNKNOWN_RESPONSE, queryParams, undefined, { pageStartOf }) ?? undefined;
  // Whether the override can apply is decided here, before the response is
  // read: one that would be rejected (a `param` the operation does not
  // declare, no strategy from anywhere) must not keep an envelope as a
  // wrapper that detection then reads as the list. What it is checked
  // against is the pagination the query parameters alone yield — a
  // parameter the operation does not declare never makes an override usable.
  if (paginationOverride && !paginationDisabled) {
    const resolved = resolveOverrideParams(paginationFromParamsAlone, paginationOverride.hint, queryParams);
    if ('problem' in resolved) {
      console.warn(`[oagen] Warning: ${paginationOverride.source} on ${opLabel}${resolved.problem}`);
      paginationOverride = undefined;
    }
  }
  // What drives the iterator, if anything: a query parameter the operation
  // declares — the one detection found, or the one a usable override names
  // (checked above). With neither there is nothing to page with, so a list
  // envelope is not unwrapped for an iterator that never comes: it is kept as
  // a plain response model, the wire shape, exactly as `strategy: 'none'`
  // keeps it.
  const iteratorSource: 'parameters' | 'override' | undefined = paginationDisabled
    ? undefined
    : paginationFromParamsAlone
      ? 'parameters'
      : paginationOverride
        ? 'override'
        : undefined;
  const {
    response,
    responseHeaders,
    responseContentTypes,
    responseContents,
    responseDescription,
    responseStatusCode,
    successResponses,
    errors,
    defaultResponse,
    rangeResponses,
    inlineModels: responseModels,
    isPaginated,
    dataPath: responseDataPath,
    dataDescription: responseDataDescription,
    itemType: responseItemType,
    envelopeFields,
    endOfIteration: responseEndOfIteration,
    overrideItemType,
    overrideProblem,
    envelopeCompanions,
    unpagedEnvelope,
    componentBodies,
    mounted,
  } = extractResponses(op.responses, namingOp, pathModelBaseName, opLabel, typing, {
    disabled: iteratorSource === undefined,
    dataPath: paginationDisabled ? undefined : paginationOverride?.hint.dataPath,
    endOfIteration: paginationDisabled ? undefined : paginationOverride?.hint.endOfIteration,
    componentModels,
    overrideOnly: iteratorSource === 'override',
  });
  const inlineModels = [...responseModels, ...reqBodyModels];

  // The parameters' deferred sites follow the responses' in the registry, so
  // a response header the operation typed keeps its name (`PetsXMeta`) and a
  // header parameter of the same name takes the location-qualified one
  // (`PetsHeaderXMeta`), never the reverse.
  for (const [raw, typed, location] of pendingParams) deferParameterModels(raw, typed, location, typing);

  // An override the primary response cannot satisfy — a `dataPath` that
  // reaches no array in it, an `endOfIteration` that resolves in it to no
  // field of the fitting type — cannot type the iterator's items or would
  // send it reading a field that is not there, so the whole override falls
  // back to detection, as every other unusable override does. The decision
  // was made before any body was read (`extractResponses`), so no success
  // body was classified with it; one warning names the source, the
  // operation and the problem.
  if (paginationOverride && !paginationDisabled && overrideProblem !== undefined) {
    console.warn(
      `[oagen] Warning: ${paginationOverride.source} on ${opLabel}: ${overrideProblem} — ignoring the override`,
    );
    paginationOverride = undefined;
  }

  // Build structured pagination metadata from query param detection and
  // response classification, then let the override correct or disable it.
  const paginationFromParams = detectPagination(response, queryParams, responseDataPath, { pageStartOf });
  // The list envelope the response was unwrapped on, whichever parameter
  // drives the iterator: where the items are, their type, and the companions.
  const envelope = isPaginated
    ? {
        dataPath: responseDataPath,
        ...(responseDataDescription !== undefined && { dataDescription: responseDataDescription }),
        itemType: responseItemType ?? paginatedItemType(response),
        envelopeFields,
      }
    : undefined;
  // An iterator is built around a parameter the operation declares, never an
  // invented one: with none recognized, nothing is detected, and only an
  // override can create the iterator — around the same envelope, which it
  // receives below. An envelope nothing pages was kept as a plain response
  // model above, so `isPaginated` never holds here without a parameter or a
  // usable override. The stop field is read beside the unwrapped envelope,
  // or beside a body kept as a wrapper under an explicit `dataPath` — a
  // `$ref`, an envelope detection would unwrap on another array, an inline
  // body detection did not recognize (see
  // `ResponseClassificationOptions.dataPathOverride`).
  const detectedPagination: PaginationMeta | undefined = paginationFromParams
    ? {
        ...paginationFromParams,
        ...envelope,
        ...(responseEndOfIteration && { endOfIteration: responseEndOfIteration }),
      }
    : undefined;
  const pagination = applyPaginationOverride(detectedPagination, paginationOverride, queryParams, response, opLabel, {
    overrideItemType,
    // Read from the response above, so an override that creates the iterator
    // where detection found none still iterates the envelope and stops on
    // its stop field.
    envelope,
    endOfIteration: responseEndOfIteration,
    pageStartOf,
  });
  // One warning per operation whose list envelope nothing pages: the cause
  // is a missing query parameter, and the fix is to declare it or to name a
  // declared one through an override. An override that was written and
  // rejected has been warned about by name already.
  if (unpagedEnvelope && !overrideGiven) {
    console.warn(
      `[oagen] Warning: ${opLabel} returns a list envelope but no query parameter drives an iterator ` +
        `(${describeUndetectedPaging(queryParams)}) — keeping the body as a plain response model with no ` +
        'pagination; declare the parameter, set x-pagination / operationHints pagination naming a query ' +
        'parameter the operation declares, or set strategy "none" to accept the plain model',
    );
  }

  // Per-operation security requirements; undefined means "inherit ApiSpec.security"
  const security = extractSecurityRequirements(op.security, opLabel);
  const tags = extractTags(op.tags);

  // Extract mutually-exclusive parameter groups (query/path/header/cookie)
  const allIRParams = [...pathParams, ...queryParams, ...headerParams, ...cookieParams];
  const queryParamGroups = extractParameterGroups(op, allIRParams, opLabel, ignoredHeaders);

  // Extract mutually-exclusive body parameter groups
  const bodyParamGroups = extractBodyParameterGroups(op, opLabel);

  // Merge both sources into a single parameterGroups array
  const parameterGroups =
    queryParamGroups || bodyParamGroups ? [...(queryParamGroups ?? []), ...(bodyParamGroups ?? [])] : undefined;

  // The operation's own `summary` and `description`, or its Path Item's for
  // each it declares none for (`resolveOperationDocs`), each on its own field.
  // An empty or whitespace-only text counts as absent at either level, so it
  // gets no field and never hides the Path Item's.
  const { summary, description } = resolveOperationDocs(op, pathItemDocs);

  // `OPERATION_KEY_ORDER` decides the order of the keys in the JSON text of
  // the IR (`inOperationKeyOrder`). Keep the keys below in that order.
  const operation: Operation = inOperationKeyOrder({
    name: operationName,
    // The document's operationId as written; the key is omitted when it
    // declares none, so `name` alone says the operation is path-named.
    ...(op.operationId ? { operationId: op.operationId } : {}),
    // Keep the summary on its own so emitters can tell it apart from the
    // description; the key is omitted (not set to undefined) when absent.
    ...(summary !== undefined ? { summary } : {}),
    description,
    // Same conditional shape as `summary`: present only when the document
    // declares a usable link, absent (not undefined) otherwise.
    ...externalDocsEntry(op.externalDocs),
    httpMethod: method,
    path,
    // Present only when the operation's effective servers differ from the
    // document's (see operationServers); absent, not undefined, otherwise.
    ...(servers && { servers }),
    pathParams,
    queryParams,
    bodyOwnedQueryParams: bodyOwnedQueryParams.length > 0 ? bodyOwnedQueryParams : undefined,
    // The order of the query parameters of the document, only when each of
    // the two lists has a parameter: one list alone holds that order.
    ...(queryParamOrder && { queryParamOrder }),
    headerParams,
    cookieParams: cookieParams.length > 0 ? cookieParams : undefined,
    requestBody,
    requestBodyEncoding,
    // The picked media type's essence, what an emitter sends as Content-Type;
    // set exactly when the body is.
    ...(requestBodyContentType && { requestBodyContentType }),
    // Added only when the operation has a body so bodiless operations keep
    // their shape.
    ...(requestBodyRequired !== undefined && { requestBodyRequired }),
    // The body's doc text, present only when the document gives it some —
    // the Request Body Object's own, else its picked schema's.
    ...(requestBodyDescription !== undefined && { requestBodyDescription }),
    // Every media type the body declares, present only when there is one —
    // the request-side twin of `responseContentTypes` / `responseContents`.
    ...(requestBodyContentTypes && { requestBodyContentTypes, requestBodyContents }),
    response,
    // Added only when present so operations without headers keep their shape.
    ...(responseHeaders && { responseHeaders }),
    ...(responseContentTypes && { responseContentTypes, responseContents }),
    // Likewise only when the primary response declares a description.
    ...(responseDescription && { responseDescription }),
    // And only when a 2xx or 3xx response is declared at all, so the status
    // code is present exactly when `response` was read from one.
    ...(responseStatusCode !== undefined && { responseStatusCode }),
    successResponses,
    errors,
    // Added only when the document declares them so operations without
    // fallback responses keep their shape.
    ...(defaultResponse && { defaultResponse }),
    ...(rangeResponses && { rangeResponses }),
    pagination,
    injectIdempotencyKey: hasIdempotencyHeader,
    deprecated: op.deprecated === true || undefined,
    async: op['x-oagen-async'],
    security,
    parameterGroups,
    // Present only when the document declares at least one usable tag, as on
    // a webhook; absent, not undefined, otherwise.
    ...(tags && { tags }),
    // The Operation Object's own `x-*` keys, less the ones read into typed
    // fields above (`OPERATION_CONSUMED_EXTENSIONS`); absent when none remain.
    ...operationExtensionsEntry(op),
  });

  // Where the models came from, so a merge pass that must rename one — a
  // deprecated response named like a live one, say — can qualify it by this
  // operation and repoint only this operation's references: the response
  // bundle owns the success bodies, the list envelope and the response
  // headers; the request bundle owns the body. Qualified by the stem the
  // operation's models are named from, as its list-envelope companions are:
  // the `operationId`'s (`operationIdModelBase`: `GetLegacyWidgetWidget`;
  // `UserListWidget` for `users.list`, beside its `UserListRequest`), else
  // the path-derived prefix (`PetsByIdLegacyWidgetGetWidget`, beside the
  // operation's `PetsByIdLegacyWidgetGetResponse`). So the name depends on
  // the `operationId` or on the method and path alone, never on the
  // operation's name — a change to what inferOperationName derives or to
  // what an operationIdTransform makes of the `operationId` renames no type,
  // unless the transform makes nothing of it, which reads the `operationId`
  // as absent (readOperationIds). The header and parameter models are
  // qualified by the same stem (`headerOperationQualifier`, since #537) —
  // or, when another operation's models are named from that stem too, by
  // the id PascalCased before the cleaning, which no transform changes
  // either — so the rule holds for every model the operation mints.
  const modelQualifier = namingOp.operationId ? operationIdModelBase(namingOp.operationId) : pathModelBaseName;
  // What the bodies give up to another operation leaves its name here
  // (`resolveBodyNameYields`, #683), before the operation's models join the
  // registry and before any pass reads them: the request body's models, the
  // success bodies' and the envelope companions', with the references the
  // operation's own bodies are read through (`ownBodyTypeRefs`). The array
  // items settled against the registry as they were read have moved already
  // (`ItemSettlement.yields`).
  if (bodyNameYields) {
    const companions = envelopeCompanions ?? [];
    // The operation's own models only: a mounted component's body gives up
    // what the component does (`ResponseTypingContext.componentYields`), in
    // every operation alike, and nothing this operation gives up.
    yieldBodyNames(
      bodyNameYields,
      ownBodyTypeRefs(operation, componentBodies, companions),
      ownBodyModels(inlineModels, companions, mounted),
    );
  }
  const inlineModelBundles: InlineModelBundle[] = [];
  // The response site is recorded even when it minted nothing: its array
  // items may have shared another site's model (`typeInlineItems`), and the
  // reference must follow that model's rename (`attachSharedRefs`).
  inlineModelBundles.push({ qualifier: modelQualifier, roots: responseTypeRefs(operation), models: responseModels });
  if (reqBodyModels.length > 0 && requestBody) {
    inlineModelBundles.push({ qualifier: modelQualifier, roots: [requestBody], models: reqBodyModels, sent: true });
  }

  return {
    operation,
    inlineModels,
    inlineModelBundles,
    envelopeCompanions,
    operationQualifier,
    modelQualifier,
    componentBodies,
    mounted,
    // The callbacks are read after every webhook is named, under this
    // operation's label and the stem its own models are named from.
    ...(op.callbacks !== undefined
      ? {
          declaredCallbacks: {
            owner: operation,
            callbacks: op.callbacks,
            label: opLabel,
            stem: modelQualifier,
            // The operationId the models are named from (the reuse of its
            // own may have renamed it), else the method and path.
            identity: namingOp.operationId ?? `${method.toUpperCase()} ${path}`,
          },
        }
      : {}),
  };
}

/**
 * The type references an operation's responses own: the primary and every
 * alternate success body, the list envelope's fields and item type, and
 * every response header. Error bodies are left out: a `$ref` body names a
 * component, which a rename never touches, and an inline one is typed
 * through the deferred registry, where it is a site of its own
 * (`resolveDeferredInlineTypes`), so a rename reaches it from there.
 */
function responseTypeRefs(op: Operation): TypeRef[] {
  return [
    op.response,
    ...(op.successResponses ?? []).map((r) => r.type),
    ...(op.pagination?.envelopeFields ?? []).map((f) => f.type),
    ...(op.pagination ? [op.pagination.itemType] : []),
    ...collectResponseHeaders(op).map((h) => h.type),
  ];
}

/**
 * The qualifier that tells one operation's header and parameter models from
 * another's (`deferredNamingStem`'s `byOperationName` candidate), and that
 * the shape registry records as the owner of its models. It is the stem the
 * operation's request and response models are built from, so the model name
 * depends only on the `operationId` or on the method and path and never on
 * the operation's name. An operation with an `operationId` uses the id's
 * stem (`operationIdModelBase`), cleaned exactly as its `…Response` model
 * name is: `Animals_ListNotes` gives `Pets` + `AnimalListNotes` + `XMeta`
 * beside `AnimalListNotesResponse`, and `notes.list` gives `PetsNoteListXMeta`
 * beside `NoteListResponse`, whatever an `operationIdTransform` names the
 * operation — the operation's PascalCase name, before #537, renamed the
 * header and parameter models (`PetsListNotesXMeta`) with every change to
 * the transform while the bodies kept their names. The stem is the
 * operation's own: when two distinct ids clean to one stem
 * (`listNotesByExternalId` beside `listNotes`, `create_pet` beside
 * `createPet`), the operation that loses the contest is path-named before
 * any operation is built (`resolveContestedOperationIdStems`, #627) and
 * reaches here with no `operationId`, so its qualifier is the path-derived
 * stem its bodies are built from (`ByIdNotesByExternalIdGet` beside
 * `PetsByIdNotesByExternalIdGetResponse`) — before #627 one stem named
 * both operations' bodies, so it qualified neither one's header and
 * parameter models and each was qualified by its id as written instead
 * (`PetsListNotesByExternalIdXMeta`), and before #537 the second one's
 * clashing models fell to names that say nothing about the operation
 * (`PetsXMeta200`, `PetsQueryFilter`, `PetsHeaderXTrace`). A stem that
 * names nothing (`ListItem` cleans to nothing) qualifies nothing, so the
 * operation is qualified by its id PascalCased before the cleaning instead
 * (`toPascalCase` of the id, its overload markers stripped), which no
 * transform changes either: `PetsListItemXMeta`. A path-named operation
 * uses the path-derived stem, so a verb or singular change in
 * inferOperationName must not rename a generated type either. That stem's
 * leading service word is dropped when it ends on a word boundary, since
 * the model name already starts with the service: `Notes` + `ByIdPinPost` +
 * `XMeta`, beside `NotesByIdPinPostResponse`.
 */
function headerOperationQualifier(
  op: OperationObject,
  pathModelBaseName: string,
  serviceName: string | undefined,
): string {
  if (op.operationId) {
    return operationIdModelBase(op.operationId) || toPascalCase(normalizeOperationIdForNaming(op.operationId));
  }
  const parent = serviceName ? toPascalCase(serviceName) : '';
  const rest = pathModelBaseName.slice(parent.length);
  return parent && pathModelBaseName.startsWith(parent) && /^[A-Z0-9]/.test(rest) ? rest : pathModelBaseName;
}

/** The Path Item fields an operation's doc text is read against (see `resolveOperationDocs`). */
export type PathItemDocs = Pick<PathItem, 'summary' | 'description'>;

/** An operation's doc text as the IR carries it, under the names `Operation` and `Webhook` share. */
export interface OperationDocs {
  /** The resolved `summary` alone; `undefined` when neither level has one with content. */
  summary: string | undefined;
  /** The resolved `description` alone, never built from the summary (text identical to it is kept); `undefined` when neither level has one with content. */
  description: string | undefined;
}

/**
 * The `summary` and `description` of an operation — an SDK operation's or a
 * webhook's — read from the Operation Object and, for each field it declares
 * no content for, from the Path Item it sits on: OpenAPI defines a Path
 * Item's `summary` and `description` as applying to every operation on it.
 * The two fields fall back one by one, so an operation with a `summary` of
 * its own and no `description` shows its own `summary` and the Path Item's
 * `description`. Each is kept on its own, as the document writes it: the
 * `description` is never built from the `summary`, and one identical to it
 * is kept in both, since each is the document's own text. Text with content wins at either
 * level, kept verbatim; a value that is not a string, or is blank, counts as
 * absent at either level (`presentText`), so `summary: ""` on the operation
 * still takes the Path Item's. Either field is `undefined` when neither level
 * gives it; the caller decides whether the key is then omitted (`Webhook`) or
 * present (`Operation.description`).
 */
export function resolveOperationDocs(op: OperationObject, pathItem: PathItemDocs): OperationDocs {
  const summary = presentText(op.summary) ?? presentText(pathItem.summary);
  const description = presentText(op.description) ?? presentText(pathItem.description);
  return { summary, description };
}

/** The text itself when it has non-whitespace content, otherwise `undefined`. */
export function presentText(text: string | undefined): string | undefined {
  return typeof text === 'string' && text.trim() !== '' ? text : undefined;
}

/**
 * An operation's `tags` as the IR carries them, on an `Operation` and on a
 * `Webhook` alike: the list in document order with every entry that is not a
 * string with non-whitespace content (`presentText`) dropped and a repeated
 * entry folded onto its first occurrence, or `undefined` when nothing remains
 * (or the keyword is not a list), so the key is omitted rather than set to
 * `[]`. The service an operation is grouped under is named from the first
 * entry of this same list that has a name (`serviceTag`).
 */
export function extractTags(tags: unknown): string[] | undefined {
  if (!Array.isArray(tags)) return undefined;
  const kept: string[] = [];
  for (const tag of tags) {
    if (typeof tag === 'string' && presentText(tag) !== undefined && !kept.includes(tag)) kept.push(tag);
  }
  return kept.length > 0 ? kept : undefined;
}

/**
 * The media types a parameter's or response header's `content` map is read
 * from, in the order the pick tries them (`selectParameterContent`). Each is
 * matched by essence — `type/subtype` with parameters stripped and case
 * folded (`mediaTypeEssence`), so `application/json; charset=utf-8` and
 * `APPLICATION/JSON` read as `application/json` — and a `+json` media type
 * is JSON. A JSON entry is read only when it declares a schema; a
 * `text/plain` entry is read with or without one, a text value the document
 * does not describe being a string. Any other media type is not read.
 */
const PARAMETER_CONTENT_MEDIA_TYPES: ReadonlyArray<{
  matches: (essence: string) => boolean;
  schemaRequired: boolean;
}> = [
  { matches: (essence) => essence === 'application/json', schemaRequired: true },
  { matches: (essence) => essence.endsWith('+json'), schemaRequired: true },
  { matches: (essence) => essence === 'text/plain', schemaRequired: false },
];

/** The `content` entry a parameter or response header is read from: the key as written and its Media Type Object. */
export interface SelectedParameterContent {
  /** The `content` key the entry was read from, exactly as written (`application/json; charset=utf-8`). */
  contentType: string;
  media: ParameterMediaTypeObject;
}

/**
 * Pick the `content` entry a parameter or response header is typed from, by
 * media type essence in the fixed order of `PARAMETER_CONTENT_MEDIA_TYPES`:
 * `application/json`, then a `+json` media type — each only with a schema —
 * then `text/plain`. Within one tier the first matching key in document
 * order wins. OAS allows the map one entry, so the order decides only for a
 * document that declares more. `undefined` when there is no map — none
 * written, or a `content` that is no object, which declares no media type
 * (`mediaTypesOf`, #710) — or none of its media types is read;
 * `warnUnreadParameterContent` reports the last two.
 */
export function selectParameterContent(
  content: Record<string, ParameterMediaTypeObject> | undefined,
): SelectedParameterContent | undefined {
  const mediaTypes = mediaTypesOf<ParameterMediaTypeObject>(content);
  if (!mediaTypes) return undefined;
  const entries = Object.entries(mediaTypes);
  for (const { matches, schemaRequired } of PARAMETER_CONTENT_MEDIA_TYPES) {
    const match = entries.find(
      ([contentType, media]) => matches(mediaTypeEssence(contentType)) && (!schemaRequired || media?.schema),
    );
    if (match) return { contentType: match[0], media: match[1] ?? {} };
  }
  return undefined;
}

/** What types a parameter or response header: its schema, and the Media Type Object the schema was read from under `content`. */
export interface ParameterTyping {
  /** Absent when the declaration types nothing: the value is a string. */
  schema?: SchemaObject;
  /** The picked `content` entry, only when the declaration has no `schema` and the map is read. */
  media?: ParameterMediaTypeObject;
  /** The `content` key `media` sits under, as written; set exactly when `media` is. */
  contentType?: string;
  /** Every `content` key, as written and in document order, read or not; set when the declaration has no `schema` and the map declares at least one. */
  contentTypes?: string[];
}

/**
 * The schema that types a parameter or response header: the declaration's
 * `schema` when it has one, else the schema of the `content` entry
 * `selectParameterContent` picks, with that entry's Media Type Object
 * beside it for the examples it may carry. `schema` is absent — and the
 * value a string — when the declaration has neither, when the picked
 * `text/plain` entry declares no schema, or when nothing in the map is read.
 * Every key the map declares comes back as `contentTypes`, read or not, so
 * an unread map keeps the media type it declares the value in. A `content`
 * that is no object — `content: "json"`, `['application/json']`, `7`,
 * `true`, `null` — is no map and declares no media type (`mediaTypesOf`),
 * so the declaration is read as one with neither `schema` nor `content`:
 * a string, with no `contentTypes` — never the indexes of the string's
 * characters or the array's elements (#710).
 * A `schema` beside a `content` map wins and the map is not consulted.
 * Every pass that asks what a parameter's schema is reads it through this
 * one resolution: the typing (`extractParams`), the model deferral
 * (`deferParameterModels`), the page-start read, a webhook's parameter mint
 * and a response header's typing (`extractResponseHeaders`) — so a
 * parameter declared either way is typed, and mints, by one rule.
 */
export function parameterTyping(declaration: SchemaOrContent): ParameterTyping {
  if (declaration.schema) return { schema: declaration.schema };
  const content = mediaTypesOf<ParameterMediaTypeObject>(declaration.content);
  const contentTypes = Object.keys(content ?? {});
  const declared = contentTypes.length > 0 ? { contentTypes } : {};
  const picked = selectParameterContent(content);
  return picked
    ? { schema: picked.media.schema, media: picked.media, contentType: picked.contentType, ...declared }
    : declared;
}

/** Response and multipart headers use the same serialization rules. */
function headerTyping(header: HeaderObject) {
  const { schema, contentType, contentTypes } = parameterTyping(header);
  return {
    schema,
    ...(contentType !== undefined && { contentType }),
    ...(contentTypes && { contentTypes }),
    ...(header.style !== undefined && { style: header.style }),
    ...(header.explode !== undefined && { explode: header.explode }),
  };
}

/** The schema `parameterTyping` resolves, alone. */
export function parameterSchema(declaration: SchemaOrContent): SchemaObject | undefined {
  return parameterTyping(declaration).schema;
}

/**
 * Warn that a parameter's or response header's `content` map is not read:
 * it declares no `schema`, at least one media type, and
 * `selectParameterContent` picks none, so the value is typed as a string.
 * Called once per site — for each operation parameter where the operation's
 * parameters are resolved (`buildOperation`), for each webhook parameter
 * where the webhook's entry is built (the mint itself runs twice), and for
 * each response header as it is typed — while `extractParams` and the
 * passes that re-read the schema stay silent. An empty map declares nothing
 * and is not reported; a map beside a `schema` is not consulted and not
 * reported either.
 *
 * A `content` that is no map at all — a string, an array, a number, a
 * boolean or `null` — declares no media type either, and is reported here
 * too, in its own sentence, naming `site` and the value as JSON (`content
 * of the parameter "filter" (in: query) of listNotes is not a map of media
 * types ("json"); reading no media type from it.`): this is the one reader
 * that hands `mediaTypesOf` the site, so it is said once per parameter or
 * header (#710). Beside a `schema` it is not consulted, so not reported.
 */
export function warnUnreadParameterContent(declaration: SchemaOrContent, subject: string, site: string): void {
  if (declaration.schema) return;
  const content = mediaTypesOf<ParameterMediaTypeObject>(declaration.content, site);
  const declared = Object.keys(content ?? {});
  if (declared.length === 0 || selectParameterContent(content)) return;
  console.warn(
    `[oagen] Warning: ${subject} is typed as a string: none of its content media types (${declared.join(', ')}) ` +
      `is read. A parameter or response header declared with content is read from application/json or a +json ` +
      `media type when the entry declares a schema, and from text/plain with or without one, parameters and ` +
      `case aside.`,
  );
}

export function extractParams(
  params: ParameterObject[],
  location: 'path' | 'query' | 'header' | 'cookie',
  operationContext?: string,
  componentSchemas?: Record<string, SchemaObject>,
  componentExamples?: Record<string, Record<string, unknown>>,
  opLabel?: string,
  siblingDocs: SiblingDocs = 'override',
): Parameter[] {
  return params
    .filter((p) => p.in === location)
    .map((p) => {
      // The schema that types the parameter — `schema`, else the picked
      // `content` entry's (`parameterTyping`) — and that entry's Media Type
      // Object for the examples it may carry. Every read below goes through
      // `schema`, so a parameter declared either way is typed by one rule.
      const { schema, media, contentType, contentTypes } = parameterTyping(p);
      // The one schema a bare `$ref` points at, read as the node built from
      // it documents itself (`referencedComponentLayer`): an enum component
      // on the schema it declares its members on, so `Kind: { allOf: [{
      // type: 'string', enum }], description, deprecated }` is read as the
      // plain spelling is; any other with its wrapper layer folded in — its
      // own text, link, flag, default and examples, else those of an `allOf`
      // member that declares no type and so only annotates it — so `PetId:
      // { allOf: [{ description, deprecated: true }], oneOf: [...] }` is
      // read as `{ description, deprecated: true, oneOf: [...] }` is, the
      // way the model `PetId` reads both (#679: the component's own keys
      // alone were read, and the member's never reached the parameter).
      const target = resolveComponentSchemaRef(schema, componentSchemas);
      const refTarget = target && referencedComponentLayer(target);
      // A `$ref` to an array or primitive component, or to an alias of an
      // enum component (#560), bare or under a wrapper the type builder
      // reads through, is read as a field reads one (`componentReference`,
      // #512 review): the component's limits, and its aliases', through
      // every entry the reference passes; its text, flags, default and
      // examples too for a bare `$ref` — through the aliases, nearest first,
      // then the enum an alias resolves to, as a bare `$ref` to that enum
      // reads it — while under a wrapper those are the parameter's own, read
      // from the wrapper and the members beside the `$ref`. Any other `$ref`
      // falls back to the one schema it points at, read as one level
      // (`refTarget` above): a model's, a named union's or an enum's own
      // layer, never a component an alias among them names in turn, which
      // keeps its text on its own node. Any other
      // schema reads the `allOf` members that declare no type and so only
      // annotate or limit it (`annotatingAllOfMembers`; #555: `allOf: [{
      // type: 'string' }, { description }]` lost the text), as a field reads
      // them.
      const reference = schema ? componentReference(schema, componentSchemas) : undefined;
      const aliased = reference?.bare && reference.enumComponent ? [reference.enumComponent] : [];
      const fallbacks: SchemaObject[] = reference
        ? reference.bare
          ? [...reference.entries, ...aliased]
          : reference.own.slice(1)
        : refTarget
          ? [refTarget]
          : schema
            ? annotatingAllOfMembers(schema)
            : [];
      const exampleContext = `parameter "${p.name}" in ${opLabel ?? location}`;
      // Each level is resolved on its own — the parameter's declaration, the
      // Media Type Object its schema was read from (when it was), the schema,
      // then the component the schema refs — so a schema-level `example`
      // can't mask the parameter's own `examples` map, and an explicit `null`
      // at any level is kept rather than fallen through.
      const { example, examples } = resolveExamples([
        {
          example: p.example,
          examples: exampleObjectValues(p.examples, componentExamples, exampleContext, siblingDocs),
        },
        ...(media
          ? [
              {
                example: media.example,
                examples: exampleObjectValues(media.examples, componentExamples, exampleContext, siblingDocs),
              },
            ]
          : []),
        { example: schema?.example, examples: nonEmptyExamples(schema?.examples) },
        ...fallbacks.map((level) => ({ example: level.example, examples: nonEmptyExamples(level.examples) })),
      ]);
      // The parameter's own limits are read as a field's are
      // (`schemaConstraints`; #545 review): the schema's keywords conjoined
      // with its `allOf` members' and a nullable wrapper's with its branch's,
      // level by level, so a keyword written beside an `allOf` member that
      // writes it too reads as the field and the parameter's type read it
      // (`pattern: '^a'` beside `allOf: [{ pattern: 'z$' }]` is `^a` on all
      // three, the schema's own winning; #587 review) — and, for an array or
      // primitive component, or an alias of an enum component, every entry
      // the reference passes, each read once with its annotating members'
      // limits (`limitEntries`; #588 review: the entry's own `pattern` wins
      // over a member's), conjoined from the component outward
      // (`combineConstraints`), the stricter bound winning: the wire enforces
      // the component's limit whatever is written beside the `$ref`, and no
      // model is left to carry it, so `{ $ref: Limit, minimum: 1 }` beside
      // `Limit`'s `minimum: 5` keeps `5` (Greptile, review round 3).
      const own = schema ? schemaConstraints(schema, componentSchemas) : undefined;
      // Like default/example, any other `$ref` target's keywords fall back per
      // value under the parameter's own, so `{ $ref: Limit, minimum: 5 }`
      // narrows one bound without discarding the target's others and a
      // parameter is readable without chasing the target: a `$ref` to a
      // model or enum keeps the override, as before — through an alias of
      // the enum too (#560): the alias's own limits conjoin above, since no
      // node carries them, and the enum's sit underneath as they sit under a
      // bare `$ref` to it — and so does a pointer deeper into a component
      // (#539) until `resolveSchemaPointers` settles the type it lands on,
      // which then gives the parameter the pointed schema's limits conjoined
      // with its own, as the field reads them, where that type carries them.
      const inherited = !reference && refTarget ? extractConstraints(refTarget) : undefined;
      const conjoined = own && inherited ? { ...inherited, ...own } : (own ?? inherited);
      const underneath = aliased.length > 0 ? extractConstraints(aliased[0]) : undefined;
      const constraints = conjoined && underneath ? { ...underneath, ...conjoined } : (conjoined ?? underneath);
      // The schema's link, else the fallbacks' — the same chain `description`
      // and `deprecated` follow, with an unusable entry at one level falling
      // through to the next as an empty description does. A Parameter Object
      // declares no `externalDocs` of its own.
      const externalDocs =
        readExternalDocs(schema?.externalDocs) ??
        fallbacks.map((level) => readExternalDocs(level.externalDocs)).find((docs) => docs !== undefined);
      return {
        name: p.name,
        // Typed under the name the parameter is compared by (`foldParameterName`:
        // a header's lower-cased), so the inline enum or model its schema mints
        // keeps its name when the header's case changes (#295); `name` above
        // stays as written.
        type: schema
          ? schemaToTypeRef(
              schema,
              foldParameterName(p.in, p.name),
              operationContext ? toPascalCase(operationContext) : undefined,
            )
          : ({ kind: 'primitive', type: 'string' } as TypeRef),
        required: p.required ?? false,
        description: firstDescription(
          p.description,
          schema?.description,
          ...fallbacks.map((level) => level.description),
        ),
        deprecated:
          p.deprecated === true ||
          schema?.deprecated === true ||
          fallbacks.some((level) => level.deprecated === true) ||
          undefined,
        ...(externalDocs ? { externalDocs } : {}),
        default: schema?.default ?? fallbacks.find((level) => level.default !== undefined)?.default,
        example,
        ...(examples ? { examples } : {}),
        style: p.style as Parameter['style'],
        explode: p.explode,
        ...(location === 'query' && typeof p.allowReserved === 'boolean' && { allowReserved: p.allowReserved }),
        // The media type the value is serialized in, for a parameter read
        // from `content`; a `schema` parameter is serialized by style/explode.
        ...(contentType !== undefined ? { contentType } : {}),
        // Every media type the `content` map declares, read or not, so a map
        // none of whose media types is read keeps the one it declares.
        ...(contentTypes !== undefined ? { contentTypes } : {}),
        ...(constraints ? { constraints } : {}),
      };
    });
}

/**
 * First non-empty description in precedence order. A parameter that declares
 * `description: ""` is treated as undocumented so its schema's text still
 * surfaces, and the result is `undefined` rather than `""` when nothing in
 * the chain is documented.
 */
function firstDescription(...candidates: Array<string | undefined>): string | undefined {
  return candidates.find((candidate) => typeof candidate === 'string' && candidate.length > 0);
}

/**
 * Flatten a parameter's `examples` map of Example Objects to the inline
 * values it carries, in document order. A `$ref` entry is resolved against
 * `components.examples` first (see `resolveExampleRef`). Entries that point
 * elsewhere (`externalValue`) or have no `value` are skipped; `null` is a
 * legitimate value and kept. Returns undefined when nothing remains so the
 * caller can fall through to the schema's `examples`.
 */
function exampleObjectValues(
  examples: Record<string, ExampleObject> | undefined,
  componentExamples: Record<string, Record<string, unknown>> | undefined,
  context: string,
  siblingDocs: SiblingDocs = 'override',
): unknown[] | undefined {
  if (!examples || typeof examples !== 'object' || Array.isArray(examples)) return undefined;
  const values: unknown[] = [];
  for (const raw of Object.values(examples)) {
    const entry = resolveExampleRef(raw, componentExamples, context, siblingDocs);
    if (!entry || typeof entry !== 'object') continue;
    if (entry.externalValue !== undefined || entry.value === undefined) continue;
    values.push(entry.value);
  }
  return values.length > 0 ? values : undefined;
}

/**
 * Follow an Example Object's `$ref` into `components.examples`, including a
 * component that is itself a `$ref`, with a cycle guard. The bundler keeps
 * refs (`dereference: false`), so without this every `$ref` entry would be
 * dropped and a map made only of refs would silently yield nothing — the
 * parameter would then take its `examples` from the schema instead of the
 * values the document points at. A ref that can't be resolved is skipped
 * with a warning rather than failing the parse: a missing example is a doc
 * gap, not a broken API surface. The warning names each failure as what it
 * is: a chain that ends on a `components/examples` entry that is no object
 * (`Small: []`) as that malformed entry (`components/examples/Small (an
 * example of parameter "limit" in listPets) is not an Example Object ([]);
 * skipping it.`, as a parameter's is; #664), a `$ref` that is not a string
 * as malformed, the value given as JSON, and a ref the section holds
 * nothing under as unresolved. An entry written inline as anything but an
 * object is no example and is skipped without a word.
 */
function resolveExampleRef(
  raw: ExampleObject | undefined,
  componentExamples: Record<string, Record<string, unknown>> | undefined,
  context: string,
  siblingDocs: SiblingDocs = 'override',
): ExampleObject | undefined {
  // An entry that is not an object is no example; the caller skips it.
  if (!raw || typeof raw !== 'object') return undefined;
  // The walk every Reference Object takes (`followReference`): a `summary`
  // or `description` written beside a ref overrides the component's under
  // `'override'` (OAS 3.1) and is ignored under `'ignore'` (OAS 3.0), though
  // only the example's `value` is read into the IR (`exampleObjectValues`).
  const followed = followReference<ExampleObject>(raw, 'examples', componentExamples, siblingDocs);
  if (endsOnNonObject(followed, 'examples', `an example of ${context}`)) return undefined;
  if (followed.outcome === 'circular') {
    console.warn(`[oagen] Warning: Circular example $ref chain starting at "${followed.ref}" on ${context}; skipping`);
    return undefined;
  }
  if (followed.outcome === 'malformed') {
    console.warn(
      `[oagen] Warning: Malformed example $ref ${malformedRefOf(followed)} on ${context}: a $ref must be a string; skipping`,
    );
    return undefined;
  }
  if (followed.outcome !== 'resolved') {
    console.warn(`[oagen] Warning: Unresolved example $ref "${followed.ref}" on ${context}; skipping`);
    return undefined;
  }
  return followed.value;
}

export type { RequestBodyEncoding };

/**
 * The type of a request content entry that declares no schema, by media type
 * essence: a binary string for `application/octet-stream`, a string for
 * `text/plain` (`schemalessRequestBodyType`), and `unknown` for anything
 * else — a JSON or form media type included, since the pick reads those only
 * with a schema. How a secondary entry of `requestBodyContents` is typed, on
 * an operation and on a webhook alike.
 */
export function schemalessRequestContentType(contentType: string): TypeRef {
  const encoding = requestBodyEncodingOf(contentType);
  return (encoding && schemalessRequestBodyType(encoding)) ?? { kind: 'primitive', type: 'unknown' };
}

/** The content entry a request body is read from: the key as written, its essence, its wire encoding and its schema. */
export interface SelectedRequestBodyContent {
  /** The `content` key the body was read from, exactly as written (`application/json; charset=utf-8`). */
  contentType: string;
  /** The essence of `contentType` (`application/json`): what an emitter sends as the `Content-Type` (`Operation.requestBodyContentType`). */
  essence: string;
  encoding: RequestBodyEncoding;
  /** Absent only for a binary or text body that declares none. */
  schema?: SchemaObject;
}

/**
 * Pick the content entry a request body is read from, by media type essence
 * in the fixed order of `pickRequestBodyMediaType` (`src/ir/media-type.ts`,
 * the rule that the public-client surface asks too): `application/json`, then
 * a concrete `+json` media type, then `multipart/form-data`, then
 * `application/x-www-form-urlencoded` — each only with a schema — then
 * `application/octet-stream`, then `text/plain`. Within one tier the first
 * matching key in document order wins. `undefined` when the body declares no
 * content — none written, an empty map, or a `content` that is no object,
 * which declares no media type (`mediaTypesOf`, #710) — or none of its
 * media types is read; `warnUnreadRequestBody` reports a `content` that is
 * no object and a map nothing is read from. Every pass that asks what the body is — the body
 * extractor, the body-owned query names, the const prefixes, the body
 * parameter groups, a webhook payload — reads it through this one pick.
 */
export function selectRequestBodyContent(body: RequestBodyObject | undefined): SelectedRequestBodyContent | undefined {
  const content = mediaTypesOf<{ schema?: SchemaObject }>(body?.content);
  if (!content) return undefined;
  const picked = pickRequestBodyMediaType(
    Object.entries(content),
    ([contentType]) => contentType,
    ([, media]) => declaresSchema(media),
  );
  if (!picked) return undefined;
  const [contentType, media] = picked.entry;
  return { contentType, essence: picked.essence, encoding: picked.encoding, schema: media?.schema };
}

/**
 * Whether a Media Type Object of a request body declares a schema. The pick
 * reads a JSON entry or a form entry only when this is true
 * (`selectRequestBodyContent`). The entry of the media type says the same
 * to a reader of the IR (`setRequestBodyContentType`).
 */
function declaresSchema(media: { schema?: SchemaObject } | undefined): boolean {
  return Boolean(media?.schema);
}

interface EncodingContext {
  document: Record<string, unknown>;
  componentHeaders?: Record<string, Record<string, unknown>>;
}

/** Read only the wire settings of a part. Header schemas here do not create
 * models. Keep references to the same components as response headers. */
function formEncodings(media: RequestMediaType | undefined, essence: string, ctx: EncodingContext) {
  const multipart = essence.startsWith('multipart/');
  if (!multipart && essence !== 'application/x-www-form-urlencoded') return undefined;
  const entries: Array<[string, FormEncoding]> = [];
  if (!media?.encoding || typeof media.encoding !== 'object' || Array.isArray(media.encoding)) return undefined;
  for (const [property, value] of Object.entries(media.encoding)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const { contentType, style, explode, allowReserved } = value;
    const headers: NonNullable<FormEncoding['headers']> = [];
    if (multipart && value.headers && typeof value.headers === 'object' && !Array.isArray(value.headers)) {
      for (const [name, raw] of Object.entries(value.headers)) {
        if (isIgnoredResponseHeader(name) || !isReferenceEntry(raw, 'headers')) continue;
        const header = followReference<HeaderObject>(raw, 'headers', ctx.componentHeaders, 'ignore');
        if (header.outcome !== 'resolved') continue;
        const typing = headerTyping(header.value);
        // A Header Object declares one content entry. Preserve its schema
        // for the differ even when the SDK has no decoder for that type.
        const declared = typing.contentTypes?.[0];
        if (typing.contentType === undefined && declared !== undefined) {
          typing.schema = header.value.content?.[declared]?.schema;
        }
        headers.push({ name, required: header.value.required === true, ...typing });
      }
    }
    entries.push([
      property,
      {
        ...(typeof contentType === 'string' && { contentType }),
        ...(typeof style === 'string' && { style }),
        ...(typeof explode === 'boolean' && { explode }),
        ...(typeof allowReserved === 'boolean' && { allowReserved }),
        ...(headers.length && { headers }),
      },
    ]);
  }
  if (!entries.length) return undefined;
  return Object.fromEntries(entries);
}

/**
 * The entries of `requestBodyContents` for a request body: one for each
 * media type that the body declares, in document order, with the key as
 * written. The operation reader (`extractRequestBodyContents`) and the
 * reader of a webhook or callback payload (`mintPayload`) build their
 * entries here, so an entry has the same fields in each place.
 *
 * Each entry has its `description`: the doc text that the body has when the
 * document declares this media type alone. The function reads it by the
 * rule of `requestBodyDescription`, from the pick over that one entry
 * (`requestBodyDescriptionOf`, `selectRequestBodyContent`). So the entry
 * that `requestBody` is read from has the text of `requestBodyDescription`.
 *
 * `type` is `unknown` here. The caller gives each entry its type with
 * `setRequestBodyContentType`. The result is `undefined` when the body
 * declares no media type (`mediaTypesOf`).
 */
export function requestBodyContentEntries(
  body: RequestBodyObject | undefined,
  ctx: EncodingContext = { document: {} },
): RequestBodyContent[] | undefined {
  const content = mediaTypesOf<RequestMediaType>(body?.content);
  if (!content) return undefined;
  const contentTypes = Object.keys(content);
  if (contentTypes.length === 0) return undefined;
  return contentTypes.map((contentType): RequestBodyContent => {
    const alone = selectRequestBodyContent({ content: { [contentType]: content[contentType] } });
    const description = requestBodyDescriptionOf(body, alone);
    const essence = mediaTypeEssence(contentType);
    const media = content[contentType];
    const encoding = formEncodings(media, essence, ctx);
    const entry: RequestBodyContent = {
      contentType,
      ...(encoding && { encoding }),
      type: { kind: 'primitive', type: 'unknown' },
      ...(description !== undefined && { description }),
    };
    if (essence.startsWith('multipart/') || essence === 'application/x-www-form-urlencoded') {
      formSchemas.set(entry, { schema: media?.schema, document: ctx.document });
    }
    return entry;
  });
}

/**
 * Give an entry of `requestBodyContents` its type. `media` is the Media
 * Type Object of the entry. When it declares a schema and the type does not
 * say so (the schema gives `unknown`), the entry gets `untypedSchema`
 * (`markUntypedSchema`). `toPublicClientSurface` relies on this when it
 * drops a media type.
 *
 * Each place that types an entry calls this: the operation reader for the
 * pick and for an entry without a schema, the deferred pass for each other
 * entry (`resolveDeferredInlineTypes`), and `mintPayload` for a webhook.
 * A type that is a pointer into a component is not known here. The pass
 * that settles it gives the flag (`resolveSchemaPointers`).
 */
export function setRequestBodyContentType(
  entry: RequestBodyContent,
  type: TypeRef,
  media: { schema?: SchemaObject } | undefined,
): void {
  entry.type = type;
  if (declaresSchema(media)) markUntypedSchema(entry);
}

/**
 * Warn that a request body is not read as `requestBody`: it declares at
 * least one media type and `selectRequestBodyContent` reads none, so
 * `requestBody` and `requestBodyEncoding` stay unset and the body reaches an
 * emitter through `requestBodyContents` alone. Called once per operation
 * (`extractRequestBody`) and once per webhook (where its entry is built: a
 * webhook is minted twice, so the mint itself must not report), while the
 * passes that re-read the pick for an operation (the body-owned query names,
 * the const prefixes, the body parameter groups) stay silent — so such a
 * body is reported once, and never silently. A body with no `content`, or an
 * empty map, declares nothing and is not reported.
 *
 * A `content` that is no map at all — `content: "json"`, an array, a
 * number, a boolean, `null` — declares no media type, so the body is
 * carried in no `requestBodyContents` either: it is read as a body that
 * writes no `content`, and reported here in its own sentence, naming the
 * operation or webhook and the value as JSON (`content of the request body
 * of createNote is not a map of media types ("json"); reading no media type
 * from it.`). This is the one reader that hands `mediaTypesOf` the site, so
 * it is said once per body (#710).
 */
export function warnUnreadRequestBody(body: RequestBodyObject | undefined, label: string): void {
  const declared = Object.keys(mediaTypesOf(body?.content, `the request body of ${label}`) ?? {});
  if (declared.length === 0 || selectRequestBodyContent(body)) return;
  console.warn(
    `[oagen] Warning: Request body of ${label} is not read as requestBody: none of its media types ` +
      `(${declared.join(', ')}) is one the parser reads — application/json or a concrete +json media type, ` +
      `multipart/form-data or application/x-www-form-urlencoded with a schema, application/octet-stream or ` +
      `text/plain with or without one, parameters and case aside. It is carried in requestBodyContents only.`,
  );
}

/**
 * The doc text an operation or a webhook carries for its request body
 * (`Operation.requestBodyDescription`, `Webhook.requestBodyDescription`): the
 * Request Body Object's own `description` — `body` is read after a
 * `components/requestBodies` `$ref` is resolved — when it has non-whitespace
 * content, else the `description` written on the schema of the content entry
 * the pick reads (`selected`, from `selectRequestBodyContent`), as it stands
 * there: a `$ref` is not followed, so a component's text stays on its model,
 * while a `description` written beside the `$ref` is read, as a field reads
 * one. A wrapper the type builder collapses — a nullable `oneOf`/`anyOf`, a
 * single-member `allOf` — or keeps as a union of one variant it types by the
 * same rule — a single-member `oneOf`/`anyOf` — is read by the rule the enum
 * lifted from its branch follows (`unwrapCollapsedWrappers`): its own text
 * when it has content, else its branch's. `undefined` when neither has content; a
 * body none of whose media types is read has no `selected` and carries its
 * own text alone. The text is kept verbatim. Every reader of a body — the
 * operation extractor and the webhook builder — takes the body's doc text
 * from here.
 */
export function requestBodyDescriptionOf(
  body: RequestBodyObject | undefined,
  selected: SelectedRequestBodyContent | undefined,
): string | undefined {
  const schema = selected?.schema;
  return (
    presentText(body?.description) ?? (schema ? presentText(unwrapCollapsedWrappers(schema).description) : undefined)
  );
}

/**
 * The type of a picked request body that declares no schema: a binary body is
 * a binary string, a text body a string. A JSON or form body is picked only
 * with a schema (`pickRequestBodyMediaType`), so for those encodings this is
 * never reached and returns `undefined`.
 */
export function schemalessRequestBodyType(encoding: RequestBodyEncoding): TypeRef | undefined {
  if (encoding === 'binary') return { kind: 'primitive', type: 'string', format: 'binary' };
  if (encoding === 'text') return { kind: 'primitive', type: 'string' };
  return undefined;
}

/** Parameter names referenced by any `x-mutually-exclusive-parameter-groups` variant. */
function collectParameterGroupMemberNames(op: OperationObject): Set<string> {
  const names = new Set<string>();
  const raw = op['x-mutually-exclusive-parameter-groups'];
  if (!raw || typeof raw !== 'object') return names;
  // Malformed shapes are left for extractParameterGroups to report.
  for (const groupDef of Object.values(raw)) {
    const variants = groupDef && typeof groupDef === 'object' ? groupDef.variants : undefined;
    if (!variants || typeof variants !== 'object') continue;
    for (const members of Object.values(variants)) {
      if (!Array.isArray(members)) continue;
      for (const member of members) if (typeof member === 'string') names.add(member);
    }
  }
  return names;
}

/**
 * Every property name a request body is guaranteed to accept, following
 * `$ref`s and descending through composition. `allOf` members all apply, so
 * their properties union. `oneOf` / `anyOf` alternatives are choices, so only
 * a property every non-null alternative declares counts — otherwise a caller
 * on another branch would have no slot for the value in either the body or
 * the query. Used to decide which `in: query` declarations are body-owned.
 *
 * A schema that a `const`, an `enum` or `items` types has no field
 * (`typedBeforeProperties`), so it gives the body no name: `{ properties:
 * { note }, enum: ['x', 'y'] }` is an enum, and a query parameter `note`
 * stays a query parameter. The test applies to each schema that the type
 * builder reads by its own keywords: the schema of the body, a component
 * that the body or a variant refers to, the one branch of a nullable
 * wrapper, and the one member that an `allOf` is read as
 * (`allOfReadAsMember`). It does not apply to a `part`, because the type
 * builder reads the `properties` of a part: an inline variant of a union
 * is an inline object, and each member of a merged `allOf` gives its
 * `properties` to the model, a `$ref` member too. Before, the walk read
 * the `properties` of each schema.
 */
function collectBodyPropertyNames(
  schema: SchemaObject | undefined,
  componentSchemas: Record<string, SchemaObject> | undefined,
  seen: ReadonlySet<string> = new Set(),
  part = false,
): Set<string> {
  if (!schema) return new Set();

  const ref = (schema as { $ref?: string }).$ref;
  if (ref) {
    // Cycle guard is per path: the same component may legitimately appear in
    // sibling branches and must count for each of them.
    if (seen.has(ref)) return new Set();
    return collectBodyPropertyNames(
      resolveComponentSchemaRef(schema, componentSchemas),
      componentSchemas,
      new Set([...seen, ref]),
      part,
    );
  }

  if (!part && typedBeforeProperties(schema)) return new Set();
  const names = new Set(Object.keys(schema.properties ?? {}));
  // An `allOf` that the type builder reads as one member is that member, so
  // the member has the place of the schema. Each member of a merged `allOf`
  // is a part.
  const merged = part || !schema.allOf || allOfReadAsMember(unwrapNullableSchema(schema)) === undefined;
  for (const sub of schema.allOf ?? []) {
    for (const name of collectBodyPropertyNames(sub, componentSchemas, seen, merged)) names.add(name);
  }
  for (const alternatives of [schema.oneOf, schema.anyOf]) {
    const branches = (alternatives ?? []).filter((alt) => !isNullSchema(alt));
    if (branches.length === 0) continue;
    let common: Set<string> | undefined;
    // The one branch of a nullable wrapper is the schema itself: a `null`
    // variant, or OAS 3.0 `nullable: true` for one, beside one other variant.
    const wrapper = branches.length === 1 && (branches.length < alternatives!.length || unionFlaggedNullable(schema));
    for (const branch of branches) {
      // A `$ref` variant is its component, which the type builder reads by
      // its own keywords. An inline variant of a union is a part, and so is
      // each variant below a part: the merge reads the `properties` of each.
      const inline = (branch as { $ref?: string }).$ref === undefined;
      const branchNames = collectBodyPropertyNames(branch, componentSchemas, seen, part || (inline && !wrapper));
      common = common ? new Set([...common].filter((name) => branchNames.has(name))) : branchNames;
    }
    for (const name of common ?? []) names.add(name);
  }
  return names;
}

/** What request body typing needs beyond the body: where deferred schemas go and how their names are qualified. */
interface RequestTypingContext extends EncodingContext {
  /** Collects every secondary-body schema, named after the operations loop (`resolveDeferredInlineTypes`). */
  deferred: DeferredInlineType[];
  /** Qualifies a name taken across operations (see `headerOperationQualifier`). */
  operationQualifier: string;
  /** Lets inline models resolve `$ref` siblings and augmentations the way fields do. */
  componentSchemas?: Record<string, SchemaObject>;
}

/** The request body an operation carries: the picked entry typed, every declared media type with its type, and its doc text. */
interface ExtractedRequestBody {
  body?: TypeRef;
  encoding?: RequestBodyEncoding;
  /** The body's doc text (`Operation.requestBodyDescription`, `requestBodyDescriptionOf`); absent when there is none. */
  description?: string;
  /** The picked entry's essence (`Operation.requestBodyContentType`); set exactly when `body` is. */
  contentType?: string;
  contentTypes?: string[];
  contents?: RequestBodyContent[];
}

/**
 * The name an operation's inline request body is materialized under:
 * `<Op>Request` from the `operationId` (`operationIdModelName`), else the
 * path-derived prefix plus `Request` (see derivePathModelBaseName) so two
 * operations without an `operationId` never share one inline body model —
 * every operationId-less body used to be `RequestBody`, and only the largest
 * survived deduplication, leaving every other operation pointing at a model
 * with someone else's fields.
 */
function requestModelName(op: OperationObject | undefined, pathModelBaseName: string): string {
  return op?.operationId ? operationIdModelName(op.operationId, 'Request') : pathModelBaseName + 'Request';
}

/**
 * The stem a secondary request body's model is named from: the primary
 * body's name without its `Request` suffix, followed by the media type and
 * `Request` — `ReplaceWidgetTextCsvRequest` beside `ReplaceWidgetRequest` —
 * the way a secondary response body's stem is the primary response's name
 * without `Response`.
 */
function requestModelStem(op: OperationObject | undefined, pathModelBaseName: string): string {
  return requestModelName(op, pathModelBaseName).replace(/Request$/, '');
}

/**
 * Read an operation's request body: the content entry the pick chooses
 * (`selectRequestBodyContent`) typed as `body` with its `encoding`, and every
 * media type the body declares as `contentTypes` / `contents`, the picked
 * entry sharing `body`'s TypeRef (`extractRequestBodyContents`), and the
 * body's doc text as `description` (`requestBodyDescriptionOf`). A body none
 * of whose media types is read is reported once and carried in `contents`
 * alone, with its own `description` when it declares one.
 */
function extractRequestBody(
  body: RequestBodyObject | undefined,
  op: OperationObject | undefined,
  pathModelBaseName: string,
  inlineModels: Model[],
  componentSchemas: Record<string, SchemaObject> | undefined,
  opLabel: string,
  ctx: RequestTypingContext,
): ExtractedRequestBody {
  const selected = selectRequestBodyContent(body);
  // Nothing picked: a map none of whose media types is read, or a `content`
  // that is no map at all (#710) — each reported there, once.
  if (!selected) warnUnreadRequestBody(body, opLabel);
  const primary = selected ? typeRequestBody(selected, op, pathModelBaseName, inlineModels, componentSchemas) : {};
  const contents = extractRequestBodyContents(
    body,
    selected?.contentType,
    primary.body,
    requestModelStem(op, pathModelBaseName),
    Boolean(op?.operationId),
    ctx,
  );
  const description = requestBodyDescriptionOf(body, selected);
  return { ...primary, ...contents, ...(description !== undefined && { description }) };
}

/**
 * Read a request body's `content` map into the media types it declares — in
 * document order and verbatim, parameters and vendor suffixes included — with
 * a type for each, as `extractResponseContents` reads a response's. The entry
 * for `primaryContentType` (the one the pick read `primaryType` from) carries
 * that very TypeRef; every other entry goes through
 * `typeSecondaryRequestContent`. `undefined` when the body declares no media
 * type at all — no `content`, an empty map, or a `content` that is no
 * object, which is no map (`mediaTypesOf`; `warnUnreadRequestBody` reports
 * it, #710) — so the caller leaves both keys off.
 *
 * `requestBodyContentEntries` builds each entry, with its doc text. Each
 * entry gets its type through `setRequestBodyContentType`.
 */
function extractRequestBodyContents(
  body: RequestBodyObject | undefined,
  primaryContentType: string | undefined,
  primaryType: TypeRef | undefined,
  stem: string,
  /** Whether `stem` comes from an `operationId` (`DeferredInlineType.fromOperationId`). */
  fromOperationId: boolean,
  ctx: RequestTypingContext,
): { contentTypes: string[]; contents: RequestBodyContent[] } | undefined {
  const contents = requestBodyContentEntries(body, ctx);
  if (!contents) return undefined;
  const content = mediaTypesOf<{ schema?: SchemaObject }>(body?.content) ?? {};
  const contentTypes = contents.map((entry) => entry.contentType);
  // Typed — so deferred, and named — in naming order; listed as written.
  for (const contentType of mediaTypeNamingOrder(contentTypes)) {
    const entry = contents[contentTypes.indexOf(contentType)];
    const media = content[contentType];
    if (primaryType !== undefined && contentType === primaryContentType) {
      setRequestBodyContentType(entry, primaryType, media);
    } else {
      typeSecondaryRequestContent(contentType, media, stem, fromOperationId, ctx, entry, contentTypes);
    }
  }
  return { contentTypes, contents };
}

/**
 * Type a media type the request body pick did not choose, as it would be
 * typed were it the only one declared: from its schema when it has one — an
 * inline object materialized as `<Op><MediaType>Request`
 * (`ReplaceWidgetTextCsvRequest`), named once every primary model is known
 * (`resolveDeferredInlineTypes`), so the schema is deferred and the
 * placeholder type of `target` is filled in then — else as
 * `schemalessRequestContentType` types it. The function that types the pick
 * types the deferred schema too (`typeRequestBodySchema`, through
 * `deferredSiteTyper`). So a `oneOf` there is the union, or the one folded
 * object, that the same `oneOf` is as `requestBody`. The media type's fragment is
 * decided among its `siblings`, the body's content keys
 * (`mediaTypeNameFragment`): two spellings of one media type declared side
 * by side take separate names by the parameters `oagen diff` compares, or by
 * a `charset` when nothing else tells them apart, and spellings still left
 * with one name are told apart by the registry, in the order
 * `extractRequestBodyContents` types them (`mediaTypeNamingOrder`).
 */
function typeSecondaryRequestContent(
  contentType: string,
  media: { schema?: SchemaObject } | undefined,
  stem: string,
  fromOperationId: boolean,
  ctx: RequestTypingContext,
  target: RequestBodyContent,
  siblings: readonly string[],
): void {
  const schema = media?.schema;
  if (!schema) {
    setRequestBodyContentType(target, schemalessRequestContentType(contentType), media);
    return;
  }
  ctx.deferred.push({
    kind: 'request',
    schema,
    name: `${stem}${mediaTypeNameFragment(contentType, siblings)}Request`,
    fromOperationId,
    operationQualifier: ctx.operationQualifier,
    componentSchemas: ctx.componentSchemas,
    targets: [target],
    requestContent: target,
  });
}

/**
 * The picked content entry typed as `Operation.requestBody`, with its
 * encoding and its essence (`Operation.requestBodyContentType`), and its
 * inline models pushed to `inlineModels`.
 */
function typeRequestBody(
  selected: SelectedRequestBodyContent,
  op: OperationObject | undefined,
  pathModelBaseName: string,
  inlineModels: Model[],
  componentSchemas: Record<string, SchemaObject> | undefined,
): { body?: TypeRef; encoding?: RequestBodyEncoding; contentType?: string } {
  const typed = typePickedRequestBody(selected, op, pathModelBaseName, inlineModels, componentSchemas);
  return typed ? { body: typed, encoding: selected.encoding, contentType: selected.essence } : {};
}

/**
 * The picked content entry's type: a primitive for a schema-less binary or
 * text body, else the type of its schema under the name `<Op>Request`
 * (`typeRequestBodySchema`, `requestModelName`).
 */
function typePickedRequestBody(
  selected: SelectedRequestBodyContent,
  op: OperationObject | undefined,
  pathModelBaseName: string,
  inlineModels: Model[],
  componentSchemas: Record<string, SchemaObject> | undefined,
): TypeRef | undefined {
  // Only a binary or text pick comes without a schema; it is a primitive.
  if (!selected.schema) return schemalessRequestBodyType(selected.encoding);
  return typeRequestBodySchema(
    selected.schema,
    requestModelName(op, pathModelBaseName),
    Boolean(op?.operationId),
    inlineModels,
    componentSchemas,
  );
}

/**
 * The type of the schema of one media type of a request body. The function
 * adds the inline models of the schema to `inlineModels`. This is the one
 * function that types such a schema. `Operation.requestBody` comes from it
 * (`typePickedRequestBody`). The `requestBodyContents` entry of a media type
 * outside the pick comes from it too (`deferredSiteTyper`). So one schema
 * has one type in the two places, and only the names differ.
 *
 * `contextName` is `<Op>Request` for the pick and `<Op><MediaType>Request`
 * for another media type. `fromOperationId` tells where `contextName` comes
 * from (`deriveOneOfVariantName`). `reserved` holds the names that belong
 * to another shape in the shape registry (`InlineSchemaTyper`). A variant
 * steps around such a name as it steps around a model of its own operation.
 * The pick gives no reserved name.
 *
 * Before, the parser typed a media type outside the pick as it types a
 * field. A `oneOf` there had a `compositionKind`, a discriminator that the
 * parser found, no fold into one object, and other variant names.
 *
 * A `oneOf` that this function builds as a union has `compositionKind:
 * 'oneOf'` and the discriminator that the same schema gives as a field
 * (`builtUnionDiscriminator`), in each media type. A derived mapping names
 * the models of the body. Before, such a union had no `compositionKind`,
 * and only the mapping that the document writes.
 *
 * An inline object is the model
 * `<Op>Request`; a `oneOf` of inline objects, `$ref`s or other variants is
 * built as a union, variant by variant, its inline object variants named
 * from the body (`deriveOneOfVariantName`); everything else — an `anyOf`,
 * an array, a map, a `$ref`, a primitive, a nullable wrapper around one of
 * those — is typed by `schemaToTypeRef`, as a field of the same schema is.
 * A `oneOf` whose every non-null variant is a string `const` (an OAS 3.0
 * single-value `enum` counts) — two or more, or any number beside an
 * `enum:` list — declares an enum, not a union to build
 * (`inlineEnumSpelling`), so it is typed by `schemaToTypeRef` too: the
 * body is the enum `<Op>Request` (`AddNoteRequest`), each variant's
 * `description` and `deprecated` its member's, exactly as the same `anyOf`
 * body, the same schema as a webhook payload or on a field, is typed; a
 * `null` variant beside the consts, or `nullable: true` / `type: [...,
 * 'null']` beside the union, makes it `nullable<AddNoteRequest>`
 * (workos/oagen#603: the `oneOf` was built as a union of literals, the
 * members' text lost, and switching `anyOf` to `oneOf` read as breaking).
 * A `oneOf` that mixes consts with any other variant — a `$ref`, an
 * object, a bare `type: 'string'`, a number const — is a union, here as
 * everywhere.
 *
 * One nullable wrapper is not typed as a field of the same schema is: a
 * `oneOf` or an `anyOf` of one variant beside `null`, when the model of
 * that variant carries `x-public-client: true`. Such a body is the union of
 * that one variant under a nullable wrapper (`loneVariantBesideNull`):
 * `oneOf: [{ $ref: Dog }, { type: 'null' }]` is `nullable<union[Dog]>`, as
 * `oneOf: [{ $ref: Dog }]` is `union[Dog]`. Without the mark on `Dog`, the
 * body is `nullable<Dog>`, as before.
 */
function typeRequestBodySchema(
  declared: SchemaObject,
  contextName: string,
  fromOperationId: boolean,
  inlineModels: Model[],
  componentSchemas: Record<string, SchemaObject> | undefined,
  reserved?: ReadonlySet<string>,
): TypeRef {
  let schema = declared;

  // `properties` written beside a typing `allOf`/`oneOf`/`anyOf` are folded
  // into the composition, as `schemaToTypeRef` and the field extractor read
  // them (`foldSiblingProperties`), so the body is read the one way a field
  // of the same schema is: the object branch below reads `properties` first
  // and would otherwise drop the composition. The variants that cannot take
  // the properties are reported on the body as written, under the body's
  // name, since the fold leaves `schemaToTypeRef` nothing to report.
  warnOnUncarriedProperties(schema, contextName, undefined);
  warnOnUnreadUnion(schema, contextName);
  schema = foldSiblingProperties(schema);

  // A body that writes a `$ref` is the reference, as a schema with a `$ref`
  // is at each other site: the parser does not read `properties` or a
  // `oneOf` beside it (#618). The three branches below build a body from
  // those keywords, so such a body does not go into them. It goes to the
  // end of the function, where `schemaToTypeRef` types it as the reference.
  // Before, the pick built the object or the union and lost the `$ref`,
  // and a media type outside the pick kept it.
  const reference = typeof schema.$ref === 'string';
  // A body can write `null` beside a `type`: a type list with `null`, or
  // OAS 3.0 `nullable: true`. The type builder reads the two as a nullable
  // wrapper. The branches below read `null` from a `null` variant, or from
  // the flag beside a `oneOf` that has no `type` (`unionFlaggedNullable`).
  // So they read this `null` too: an object with the flag goes to the end
  // of the function, as `type: ['object', 'null']` does, and a `oneOf` is a
  // nullable union that does not fold into one object. Before, the pick
  // lost this `null`, and a media type outside the pick kept it.
  const flagged = schema.nullable === true && schema.type !== undefined;
  const typedNull = flagged || (Array.isArray(schema.type) && schema.type.includes('null'));

  // A discriminated-union request body (`oneOf` + an explicit `discriminator`)
  // compiles to a `oneOf` that code generators can't spread into named method
  // arguments — the caller is handed an opaque union and the generated snippets
  // carry no body fields. When every variant is an inline object pinned by a
  // string-const discriminator, the union is equivalent to a single object, so
  // fold it into that object and let the normal object path below emit
  // ergonomic, spread-able arguments. See flattenDiscriminatedUnionBody.
  // A variant that carries `x-public-client: true` stops the fold: the body
  // is then the union, and each variant model has its mark.
  if (!reference && !typedNull && schema.oneOf && schema.discriminator) {
    const merged = flattenDiscriminatedUnionBody(schema, componentSchemas);
    if (merged) schema = merged;
  }

  // If the request body is an inline object with properties, extract it as a
  // model. An empty `properties: {}` beside a composition that types the
  // body is not its object (`composedWithoutFields`): the `oneOf` branch or
  // the fall-through reads the composition, as for a response body.
  // Nor is a body that a `const`, an `enum` or `items` types
  // (`typedBeforeProperties`): the type builder reads those keywords
  // before `properties`. Such a body goes to the end of the function, and
  // is the literal, the enum or the array that the same schema is on a
  // field. Before, the body was the object of its `properties`.
  if (
    !reference &&
    !flagged &&
    schema.properties &&
    !composedWithoutFields(schema) &&
    !typedBeforeProperties(schema) &&
    (schema.type === 'object' || !schema.type)
  ) {
    // The one builder of every inline object, so the body has the catch-all
    // field of its `additionalProperties` too (#918).
    inlineModels.push(buildInlineModel(contextName, schema, componentSchemas));
    // Nested inline objects (e.g. a `user` property that is itself an inline
    // object) are referenced by name from the fields above but are not emitted
    // by this branch. Recurse to materialize them, matching how component
    // schemas are handled in extractInlineModelsFromSchemas — otherwise the
    // generated body model references a model that never gets generated.
    extractInlineObjectModels(contextName, schema, inlineModels, componentSchemas);
    return { kind: 'model', name: contextName };
  }

  // A nullable body (`oneOf: [object, null]`) is one schema: the model built
  // from its object branch takes the wrapper's `deprecated` and limits, as
  // every other nullable unwrap gives it (`collapsedNullableBranch`). The
  // null branch still makes the body nullable below. A multi-variant union,
  // nullable or not, is not collapsed: every variant is built as written. A
  // nullable wrapper around one branch that is not an inline object — an
  // array (`oneOf: [{ items }, { type: 'null' }]`), a `$ref`, a primitive —
  // is not a union to build: it takes the fall-through, where
  // `schemaToTypeRef` types it as it types the same wrapper on a field or a
  // parameter (`nullable<CreatePetsRequest[]>`, `nullable<Pet>`) and the
  // array's inline items are named from the body (`CreatePetsRequest`), the
  // way `type: ['array', 'null']` and `nullable: true` already are.
  const branch = collapsedNullableBranch(schema);
  // Whether the body is such a wrapper is told at the union's own level —
  // one non-null variant beside `null`, and no `allOf` beside the union —
  // not by `branch` alone: a nullable `oneOf` whose one variant is a const
  // read as an enum beside an `enum:` list has no branch, since the enum is
  // decided first, as the type builder decides it (workos/oagen#535), and is
  // no union to build either. It takes the fall-through, where
  // `schemaToTypeRef` types it as the nullable enum it is, as it did while
  // its const was still read as a branch. Under an `allOf` beside the
  // union `nullableUnionBranch` gives no branch either, and there the
  // `oneOf` is still built as written, the `allOf` aside: `{ allOf:
  // [{ $ref: Owner }], oneOf: [{ type: 'object', properties: { nickname } },
  // { type: 'null' }] }` is `nullable<union[AddPetRequest]>`, as it was
  // before #535, not the `Owner` a field with the same schema gets. OAS 3.0
  // `nullable: true` beside the `oneOf` stands for the `null` variant here
  // as everywhere (`unionFlaggedNullable`; #677), so `{ oneOf: [{ $ref: Pet
  // }], nullable: true }` is the wrapper `oneOf: [{ $ref: Pet }, { type:
  // 'null' }]` is, and takes the fall-through with it.
  const admitsNull =
    schema.oneOf !== undefined && (schema.oneOf.some(isNullSchema) || unionFlaggedNullable(schema) || typedNull);
  const nullableWrapper =
    schema.allOf === undefined &&
    schema.oneOf !== undefined &&
    admitsNull &&
    schema.oneOf.filter((v) => !isNullSchema(v)).length === 1;

  // A `oneOf` of string consts is an enum, not a union to build: whether it
  // is one is the one decision `schemaToTypeRef` makes (`inlineEnumSpelling`),
  // on the schema with its nullable wrappers removed, as that builder sees
  // it (`unwrapNullableSchema`) — so `nullable: true` or `type: ['string',
  // 'null']` beside the `oneOf` hides nothing, and a lone const beside
  // `null` with no `enum:` list, which that unwrap collapses to the const,
  // is no enum and stays the nullable literal the wrapper rule above gives
  // it. Such a `oneOf` takes the fall-through, where it is typed as the
  // same `anyOf` is: the enum `<Op>Request`, nullable when the schema is
  // (workos/oagen#603: it was built below, a union of literals with no
  // enum and no member text, while `anyOf` and the webhook payload were
  // the enum).
  const constUnion = inlineEnumSpelling(unwrapNullableSchema(schema))?.spelling === 'const-union';

  // One variant beside `null` stops the collapse of the wrapper when its
  // model carries `x-public-client: true` (`loneVariantBesideNull`). The
  // body is then the body of the same schema without the `null`, under a
  // nullable wrapper: a union of one variant, and the model of the variant
  // has its mark. So `null` is not a variant, for `oneOf` and for `anyOf`.
  // A wrapper around a variant without the mark is typed as before.
  const lone = reference
    ? undefined
    : loneVariantBesideNull(schema, contextName, fromOperationId, componentSchemas, reserved);
  if (lone?.marked) {
    const body = typeRequestBodySchema(
      lone.withoutNull,
      contextName,
      fromOperationId,
      inlineModels,
      componentSchemas,
      reserved,
    );
    return body.kind === 'nullable' ? body : { kind: 'nullable', inner: body };
  }

  // If the request body is a oneOf, extract each variant as an inline model
  // and build a union type pointing to them by name.
  // A `oneOf` with no variant (`oneOf: []`) is no union to build
  // (`isEmptyComposition`). Such a body goes to the end of the function,
  // where `schemaToTypeRef` reads the other keywords of the schema, as at
  // each other site. A body that no other keyword types is `unknown`, and
  // the parser reports it. Before, such a body was a union of no variant,
  // with no warning, where the same `anyOf` and `allOf` were `unknown`.
  // The one branch of a nullable wrapper is the schema of the body. So a
  // branch that a `const`, an `enum` or `items` types is no inline object
  // to build (`typedBeforeProperties`), and the body goes to the end of
  // the function too: `oneOf: [{ properties, enum }, { type: 'null' }]` is
  // the nullable enum.
  if (
    !reference &&
    schema.oneOf &&
    !isEmptyComposition(schema.oneOf) &&
    !constUnion &&
    (!nullableWrapper || (branch !== undefined && isInlineObjectSchema(branch) && !typedBeforeProperties(branch)))
  ) {
    const variants: TypeRef[] = [];
    // The inline object variants of this union and the names its const-less
    // variants have taken so far, for `deriveOneOfVariantName`.
    const inlineObjectVariants = schema.oneOf.filter(
      (v) => !v.$ref && v.properties && (v.type === 'object' || !v.type),
    );
    const contentNamed: string[] = [];

    // The inline object variants are named and built first, in order, so the
    // other variants' contexts can step around their names and their
    // children's (`nonObjectVariantContexts`).
    const objectVariantNames = new Map<SchemaObject, string>();
    for (const variant of inlineObjectVariants) {
      const named = deriveOneOfVariantName(
        variant,
        contextName,
        inlineModels,
        inlineObjectVariants,
        contentNamed,
        fromOperationId,
        reserved,
      );
      const variantName = named.name;
      if (named.fromContent) contentNamed.push(variantName);
      objectVariantNames.set(variant, variantName);
      const source = branch ?? variant;
      inlineModels.push(buildInlineModel(variantName, source, componentSchemas));
      extractInlineObjectModels(variantName, source, inlineModels, componentSchemas);
    }
    // Every other variant that mints a name — an array or map, a nested
    // union, a nullable wrapper around an object, an `allOf`, an inline enum
    // — is typed under the context `nonObjectVariantContexts` gives it, apart
    // from the object variants' names, and materialized by the field
    // extractor under that context, so the body never references a model the
    // parser did not create: the variants of a union nested under the body's
    // second variant are `CreateThingRequestVariant2`,
    // `BCreateThingRequestVariant2`, never `CreateThingRequest` again.
    const variantContexts = nonObjectVariantContexts(
      contextName,
      schema.oneOf,
      undefined,
      undefined,
      objectVariantNames,
      reserved,
    );
    for (const [variant, entry] of variantContexts) {
      extractInlineModelsFromProperties(
        { properties: { [entry.context]: unwrapNullableField(variant) } },
        inlineModels,
        undefined,
        componentSchemas,
        undefined,
        entry.reserved,
      );
    }

    // Each variant with the type that this branch builds for it, for the
    // reader of the discriminator (`builtUnionDiscriminator`).
    const built: BuiltUnionVariant[] = [];
    for (const variant of schema.oneOf) {
      if (variant.$ref) {
        const ref = schemaToTypeRef(variant, contextName);
        variants.push(ref);
        built.push({ schema: variant, type: ref });
      } else if (isNullSchema(variant)) {
        // skip null variant in union, handle separately
      } else {
        const variantName = objectVariantNames.get(variant);
        const entry = variantContexts.get(variant);
        // A `oneOf` of one variant types it with the body's documentation, as
        // `schemaToTypeRef` types the same union anywhere else (`withWrapperDocs`).
        const typed = schema.oneOf.length === 1 ? withWrapperDocs(variant, schema) : variant;
        const type: TypeRef =
          variantName !== undefined
            ? { kind: 'model', name: variantName }
            : entry
              ? schemaToTypeRef(typed, entry.context, undefined, undefined, entry.reserved)
              : schemaToTypeRef(typed, contextName);
        variants.push(type);
        built.push({ schema: variant, type });
      }
    }

    // `null` by a `null` variant, or by the OAS 3.0 flag standing for one
    // (`admitsNull` above; #677: the flag was dropped, so `{ oneOf: [{ $ref:
    // Cat }, { $ref: Dog }], nullable: true }` was a body that admits no
    // `null` while the same schema on a field does). Or by the type list of
    // an inline variant. A `$ref` variant is the reference, and no keyword
    // beside a `$ref` adds a `null` (#873). Before, `{ $ref: Dog, type:
    // ['object', 'null'] }` or `type: ['null']` made the body nullable,
    // and the same `oneOf` on a field was not.
    const hasNull =
      admitsNull || schema.oneOf.some((v: SchemaObject) => !v.$ref && Array.isArray(v.type) && v.type.includes('null'));
    // The discriminator is the one that the same `oneOf` gives as a field
    // or a response (`builtUnionDiscriminator`). Its sources are the
    // mapping of the document, the values that the variants pin under the
    // keyword, and, without the keyword, the property that tells the
    // variants apart. A derived mapping names the models of this branch
    // (`DogCreatePetRequest`). An entry that is a pointer deeper into a
    // component settles to the model of the schema that it points at
    // (#619). Before, the body had only the mapping of the document.
    const discriminator = builtUnionDiscriminator(schema, built);
    // The union has the limits of the body, as `schemaToTypeRef` gives them
    // (#545). Each variant has its own. `compositionKind` is `oneOf`, as
    // for the same schema at each other site. Before, the body had none.
    const union: TypeRef = withSchemaKeywords(
      {
        kind: 'union',
        variants,
        compositionKind: 'oneOf',
        ...(discriminator ? { discriminator } : {}),
      },
      schema,
    );
    return hasNull ? ({ kind: 'nullable', inner: union } as TypeRef) : union;
  }

  // Anything else is typed by `schemaToTypeRef` (a primitive, an `anyOf`, a
  // `oneOf`/`anyOf` of string consts read as an enum, an array, a map, a
  // nullable object, a nullable wrapper around an array, a `$ref` or a
  // primitive, …). Such a TypeRef can still reach inline models
  // — the inline object variants of an `anyOf`, an array's inline items or
  // the variants of an `items.oneOf`, a map's inline values, and whatever is
  // nested under any of them, a union under a variant included — so
  // materialize them the way an inline response does: as a property of this
  // name under no parent, which names every nested model exactly as the
  // TypeRef references it.
  extractInlineModelsFromProperties(
    { properties: { [contextName]: schema } },
    inlineModels,
    undefined,
    componentSchemas,
    undefined,
    reserved,
  );
  const typed = schemaToTypeRef(schema, contextName, undefined, undefined, reserved);
  // A variant that is a pointer deeper into a component has no model yet,
  // so its mark is not known here. The body is typed as before, and the
  // union that it is without the `null` waits for the model
  // (`keepMarkedPointerVariants`).
  if (lone?.marked === undefined && lone?.union && typed.kind === 'nullable') {
    pointerVariantUnions.set(typed, lone.union);
  }
  return typed;
}

/** What `loneVariantBesideNull` reads from a request body that is one variant beside `null`. */
interface LoneVariantBody {
  /** The schema of the body without its `null`. */
  withoutNull: SchemaObject;
  /**
   * Whether the model of the variant carries `x-public-client: true`.
   * `undefined` when the variant is a pointer deeper into a component: the
   * model that such a pointer names is not known while the body is typed.
   */
  marked: boolean | undefined;
  /** The union that the body without `null` is, for a variant with no known mark. */
  union?: Extract<TypeRef, { kind: 'union' }>;
}

/**
 * A request body that is a `oneOf` or an `anyOf` of one variant beside
 * `null`: its schema without the `null`, and whether the model of the
 * variant carries `x-public-client: true`. The result is `undefined` for
 * each other schema.
 *
 * The parser reads a nullable wrapper around one variant as that variant
 * under a nullable wrapper: `oneOf: [{ $ref: Dog }, { type: 'null' }]` is
 * `nullable<Dog>`, which is no union. The public-client surface
 * (`toPublicClientSurface`) reads the IR only. It keeps an operation
 * through the variant models of a union body that carry the mark, and
 * `nullable<Dog>` has no variant. So a variant with the mark stops the
 * collapse. `typeRequestBodySchema` types the schema without the `null`
 * and adds the wrapper, and the body is `nullable<union[Dog]>`: the body
 * of the same document without the `null` (`union[Dog]`), under a wrapper.
 * A wrapper around a variant without the mark collapses as before. Thus a
 * document with no mark gives the IR that it gave before.
 *
 * `null` is a `null` variant (`isNullSchema`), or OAS 3.0 `nullable: true`
 * with no `type` beside the union (`unionFlaggedNullable`). The schema
 * without the `null` has neither. A `type` list with `null`, or
 * `nullable: true` beside a `type`, stays in it: the type builder reads
 * that `null` first, and gives a union of one variant under a wrapper
 * already.
 *
 * The function reads the mark from a rehearsal of the body without `null`
 * (`rehearse`): from the model that is the one variant of that body. So
 * the function and the union that `typeRequestBodySchema` builds cannot
 * disagree. The model of an inline variant is the model that the rehearsal
 * builds. The model of a `$ref` variant is the component model that
 * `extractOperations` gets (`markedComponentModels`). A variant that is a
 * pointer deeper into a component (`$ref:
 * '#/components/schemas/Holder/properties/pet'`) has no model until each
 * model is built. Its mark is `undefined` here, and
 * `keepMarkedPointerVariants` reads it later. The result is `undefined`
 * when the body without `null` is not a union of one model: the variant is
 * an array, a primitive, an enum, or a union.
 *
 * Two bodies are not a subject of this function, because
 * `typeRequestBodySchema` builds their union already, with a mark or
 * without one: a `oneOf` around one inline object, of which the model has
 * the `deprecated` flag and the limits of the wrapper
 * (`collapsedNullableBranch`), and a `oneOf` with an `allOf` beside it. A
 * body with the two keywords, or with an `allOf` that types it, is no
 * wrapper (`nullableUnionBranch`).
 *
 * An empty `oneOf` or `anyOf` is no keyword for this test
 * (`isEmptyComposition`): `{ oneOf: [{ $ref: Dog }, { type: 'null' }],
 * anyOf: [] }` is the body that it is without the `anyOf`. Before, the
 * empty list made the body one "with the two keywords", and a marked
 * variant beside it collapsed to `nullable<Dog>`.
 */
function loneVariantBesideNull(
  schema: SchemaObject,
  contextName: string,
  fromOperationId: boolean,
  componentSchemas: Record<string, SchemaObject> | undefined,
  reserved: ReadonlySet<string> | undefined,
): LoneVariantBody | undefined {
  const writesOneOf = schema.oneOf !== undefined && !isEmptyComposition(schema.oneOf);
  const writesAnyOf = schema.anyOf !== undefined && !isEmptyComposition(schema.anyOf);
  if (writesOneOf === writesAnyOf) return undefined;
  if (nullableUnionBranch(schema) === undefined) return undefined;
  if (writesOneOf && (schema.allOf !== undefined || isInlineObjectSchema(collapsedNullableBranch(schema))))
    return undefined;
  const keyword = writesOneOf ? 'oneOf' : 'anyOf';
  const { nullable: _flag, ...unflagged } = schema;
  const withoutNull: SchemaObject = {
    ...(unionFlaggedNullable(schema) ? unflagged : schema),
    [keyword]: (schema[keyword] ?? []).filter((variant: SchemaObject) => !isNullSchema(variant)),
  };
  const models: Model[] = [];
  const body = rehearse(() =>
    typeRequestBodySchema(withoutNull, contextName, fromOperationId, models, componentSchemas, reserved),
  );
  const union = body.kind === 'nullable' ? body.inner : body;
  const variant = union.kind === 'union' && union.variants.length === 1 ? union.variants[0] : undefined;
  if (union.kind !== 'union' || variant === undefined) return undefined;
  const model = variant.kind === 'nullable' ? variant.inner : variant;
  if (model.kind !== 'model') return undefined;
  // A pointer waits for its model, in a union with no discriminator only: a
  // mapping entry of the rehearsal is not settled with the union.
  if (isPendingSchemaRef(model)) {
    return union.discriminator ? undefined : { withoutNull, marked: undefined, union };
  }
  const marked = isComponentModelRef(model)
    ? componentSchemas !== undefined && markedComponentModels.get(componentSchemas)?.has(model.name) === true
    : isPublicClient(models.find((built) => built.name === model.name));
  return { withoutNull, marked };
}

/**
 * The union that a request body is without its `null`, for each body that
 * is one variant beside `null` when that variant is a pointer deeper into a
 * component (`loneVariantBesideNull`). The key is the type of the body as
 * `typeRequestBodySchema` gives it: the pending reference under a nullable
 * wrapper. `keepMarkedPointerVariants` reads the entry when the reference
 * is settled.
 */
const pointerVariantUnions = new WeakMap<TypeRef, Extract<TypeRef, { kind: 'union' }>>();

/**
 * Keep the union of each request body that is one variant beside `null`,
 * when the variant is a pointer deeper into a component and the model that
 * the pointer names carries `x-public-client: true`. `parseSpec` calls this
 * function after the pointers are settled (`resolveSchemaPointers`), when
 * each model is built. `models` holds the models that such a pointer can
 * name: the component models, and the models of their fields.
 *
 * `typeRequestBodySchema` typed such a body as before: the reference under
 * a nullable wrapper. When the reference is now a model with the mark, the
 * function puts the union between the wrapper and the reference, in place.
 * The union is the union that the body is without the `null`
 * (`pointerVariantUnions`), and its one variant is the settled reference.
 * The pointer is settled in place, under each wrapper that the schema it
 * names has.
 * So the body is the body of the same document without the `null`, under a
 * wrapper, as for a `$ref` to a component. A body of which the reference
 * is a model without the mark, or no model, does not change.
 */
export function keepMarkedPointerVariants(services: readonly Service[], models: readonly Model[]): void {
  const marked = new Set(models.filter((model) => isPublicClient(model)).map((model) => model.name));
  for (const service of services) {
    for (const op of service.operations) {
      const bodies = new Set([op.requestBody, ...(op.requestBodyContents ?? []).map((content) => content.type)]);
      for (const body of bodies) {
        if (body?.kind !== 'nullable') continue;
        const union = pointerVariantUnions.get(body);
        const model = body.inner.kind === 'nullable' ? body.inner.inner : body.inner;
        if (!union || model.kind !== 'model' || !marked.has(model.name)) continue;
        pointerVariantUnions.delete(body);
        // The variant of the union is the reference, under the wrapper that
        // the variant itself writes around it (a nested `oneOf` with `null`).
        const wrapped = union.variants[0]?.kind === 'nullable';
        body.inner = { ...union, variants: [wrapped ? { kind: 'nullable', inner: body.inner } : body.inner] };
      }
    }
  }
}

/**
 * The names of the component models that carry `x-public-client: true`,
 * for each `components/schemas` map that `extractOperations` reads. The
 * component models are not at hand where a request body is typed, and the
 * schemas of the components are. So `extractOperations` records the names
 * under that map, and `loneVariantBesideNull` reads them. The mark is
 * the mark of the model that the IR has under the name, as the
 * public-client surface reads it (`isPublicClient`). Thus two keys that
 * resolve to one name have the mark of the one model that the parser keeps,
 * and another value of the key (`false`, a string) is not the mark.
 */
const markedComponentModels = new WeakMap<Record<string, SchemaObject>, ReadonlySet<string>>();

/**
 * Fold a discriminated-union request body into the equivalent single object so
 * its fields can be spread into method arguments instead of forcing callers to
 * construct an opaque union.
 *
 * The result is the union of every variant's properties: the discriminator is
 * collapsed to an enum of the pinned const values, and any field that isn't
 * present-and-required in *every* variant becomes optional (it varies by
 * branch, so it can't be unconditionally required). The discriminator itself is
 * always required. This mirrors what a spec author would write by hand to model
 * the same shape as a flat object.
 *
 * Returns null — leaving the union intact — unless the body is a clean
 * inline-object discriminated union: a variant that is a `$ref`, a non-object,
 * or that doesn't pin the discriminator to a string const can't be safely
 * merged. Nor can a body that admits `null`, which is no single object: a
 * `null` variant is no inline object, and OAS 3.0 `nullable: true` beside
 * the `oneOf` stands for one (`unionFlaggedNullable`; #677), so either
 * spelling keeps the nullable union. The pin is read as a union's
 * discriminator reads one
 * (`pinnedDeclarationValue`): a string `const`, or an `enum:` list holding
 * one string beside any `null` it names (`kind: { type: ['string',
 * 'null'], enum: ['email', null] }` folds as `kind: { type: ['string',
 * 'null'], const: 'email' }` does; #678), as written,
 * or behind a nullable wrapper, an `allOf` read as one member, or — with
 * `componentSchemas` — a `$ref` to a component pinning one value or an
 * alias of one, so `kind: { allOf: [{ const: 'email' }] }` folds as `kind:
 * { const: 'email' }` does (#607: the declaration was read as written, and
 * the body stayed an opaque union of variants named from their content).
 * The rebuilt discriminator admits `null` exactly when a variant's
 * declaration does, at any hop (`pinnedDeclarationAdmitsNull`: a nullable
 * wrapper, a type list naming `null`, OAS 3.0 `nullable: true` beside a
 * type, or the `null` the pinning list itself names, `kind: { enum:
 * ['email', null] }` — never a keyword beside a `$ref`, which the type
 * builder gives precedence), so a `kind: { oneOf: [{ const: 'email' }, { type: 'null' }] }`
 * variant beside one pinning `sms` folds to a `kind` typed
 * `nullable<enum>`, as the variant's own field is `nullable<literal>`
 * (#607 review: the fold rebuilt the field without `null`, as it had
 * dropped a `nullable: true` or a type list before). The rebuilt field
 * carries the settings every variant's declaration agrees on — the flags,
 * text, default, examples, link, limits and `x-*` keys a field reads
 * (`LIFTED_DECLARATION_KEYWORDS`), each declaration read off its levels as
 * `buildFieldFromSchema` reads a field's — the one reading, `fieldSettings`,
 * the pin walk kept apart: under a wrapper the declaration documents itself
 * and takes none of the component's text, flags, default, examples or keys,
 * a bare `$ref` reads the entries it passes, and the limits conjoin from
 * every entry either way, the stricter bound winning (#607 review: the
 * settings were read through every hop of the pin walk, so `kind: { allOf:
 * [{ $ref: CatKind }] }` on every variant, `CatKind` read-only, folded to a
 * read-only `kind` where each variant's own field is not) — so two
 * variants writing `kind: { allOf: [{
 * const: … }], readOnly: true }` fold to a read-only `kind`, as each
 * variant's own field is (#607 review: `description` alone was carried,
 * and the fold of a body whose variants all wrote `readOnly: true` dropped
 * the flag, so `buildForModel` put the field into request examples). The
 * declaration as written still documents its value — its own `description`
 * and `deprecated`, the wrapper's for a wrapped const. Gating on an
 * *explicit* `discriminator` keeps undiscriminated `oneOf` bodies untouched.
 *
 * A variant that carries `x-public-client: true` stops the fold too
 * (`carriesPublicClientMark`). The fold makes one model of the variants,
 * and that model has no place for the mark of one variant. The
 * public-client surface (`toPublicClientSurface`) reads the IR only, and
 * it keeps an operation through the variant models that carry the mark.
 * So such a body stays the union that the same `oneOf` is without the
 * keyword, with the discriminator of the keyword
 * (`builtUnionDiscriminator`), in each media type and in each run. A body
 * of which no variant carries the mark folds as before.
 */
function flattenDiscriminatedUnionBody(
  schema: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): SchemaObject | null {
  const discProp = schema.discriminator?.propertyName;
  if (!discProp || !Array.isArray(schema.oneOf) || schema.oneOf.length === 0) return null;
  // A body that admits `null` is no single object: a `null` variant is no
  // inline object, so it leaves the union intact below, and OAS 3.0
  // `nullable: true` beside the `oneOf` stands for one
  // (`unionFlaggedNullable`; #677: the flagged body folded to the object,
  // its `null` lost, where the `null` variant kept the nullable union).
  if (unionFlaggedNullable(schema)) return null;

  const variants = schema.oneOf as SchemaObject[];
  // Every declaration that pins each value, in variant order, the values in
  // the order they are first pinned.
  const pins = new Map<string, SchemaObject[]>();
  // Whether any variant admits `null` beside its value, which the rebuilt
  // discriminator then admits too.
  let admitsNull = false;

  for (const variant of variants) {
    // Every variant must be an inline object that pins the discriminator to a
    // string const (or an enum of one string, beside any `null` it names);
    // anything else can't be merged.
    if (variant.$ref || !variant.properties || !(variant.type === 'object' || variant.type === undefined)) {
      return null;
    }
    const dp = variant.properties[discProp] as SchemaObject | undefined;
    const constVal = dp ? pinnedDeclarationValue(dp, componentSchemas) : null;
    if (constVal === null) return null;
    if (pinnedDeclarationAdmitsNull(dp!, componentSchemas)) admitsNull = true;
    const pinning = pins.get(constVal);
    if (pinning) pinning.push(dp!);
    else pins.set(constVal, [dp!]);
  }

  // Each variant is an inline object here. One object has no place for the
  // mark of one variant. So a variant with the mark keeps the union, and
  // its model keeps the mark.
  if (variants.some(carriesPublicClientMark)) return null;

  const variantCount = variants.length;
  // The discriminator's declarations as a field written as each is read
  // (`fieldSettings`: the reading `buildFieldFromSchema` makes, the pin
  // walk kept apart), so declarations spelled differently compare alike.
  const settingsOf = (declared: readonly SchemaObject[]): SchemaObject[] =>
    declared.map((dp) => fieldSettings(dp, componentSchemas));
  // Every declaration each property receives, in variant order; the first
  // types the field, and the extensions are the ones every declaration
  // agrees on (`agreedExtensions`, the one rule for a property several
  // declarations give — workos/oagen#369 review: the discriminator was
  // rebuilt from `type`, `enum` and `description` alone, and a shared field
  // took the first variant's keys as written).
  const declarations = new Map<string, SchemaObject[]>([[discProp, []]]);
  const requiredCounts: Record<string, number> = {};

  for (const variant of variants) {
    const required = new Set(variant.required ?? []);
    for (const [name, propSchema] of Object.entries(variant.properties!)) {
      if (!isDeclaredProperty(propSchema, componentSchemas)) continue;
      let declared = declarations.get(name);
      if (!declared) declarations.set(name, (declared = []));
      declared.push(propSchema as SchemaObject);
      if (name !== discProp && required.has(name)) requiredCounts[name] = (requiredCounts[name] ?? 0) + 1;
    }
  }
  const order = [...declarations.keys()]; // discriminator leads the merged object

  const properties: Record<string, SchemaObject> = {};
  for (const name of order) {
    const declared = declarations.get(name)!;
    properties[name] =
      name === discProp
        ? // The discriminator collapses to an enum of the pinned values: a
          // `oneOf` of string consts, which gives each `EnumValue` its const's
          // `description` and `deprecated` (`constUnionEnumMembers`). A value
          // takes the text of the declaration that pins it — the first's,
          // for a value two variants pin — and is deprecated only when every
          // declaration that pins it is, as an inline `allOf` reads a
          // repeated shape (`shapeVariant`; workos/oagen#501: the flag was
          // dropped). A lone value stays a one-value `enum`, a literal, where
          // a `oneOf` of one const would be a union. The enum and the field
          // carry the settings every declaration agrees on — the flags,
          // text, default, examples, link, limits and `x-*` keys a field
          // reads (`LIFTED_DECLARATION_KEYWORDS`), each declaration read
          // exactly as a field written as it is read (`fieldSettings`) —
          // (workos/oagen#446: the first variant's text, which documents one
          // value, was the enum's; #607 review: `description` alone was
          // carried, so a `readOnly` every variant wrote was dropped).
          // `null` is admitted when any variant admits it beside its value
          // — the flag on the one-value enum, a `{ type: 'null' }` variant
          // among the consts, the spellings the type builder reads as
          // `nullable`.
          {
            type: 'string',
            ...(pins.size === 1
              ? { enum: [...pins.keys()], ...(admitsNull ? { nullable: true } : {}) }
              : {
                  oneOf: [
                    ...[...pins].map(([value, pinning]) => ({
                      const: value,
                      ...(pinning[0]!.description !== undefined ? { description: pinning[0]!.description } : {}),
                      ...(pinning.every((dp) => dp.deprecated === true) ? { deprecated: true } : {}),
                    })),
                    ...(admitsNull ? [{ type: 'null' }] : []),
                  ],
                }),
            ...agreedDeclarationKeys(settingsOf(declared), LIFTED_DECLARATION_KEYWORDS),
            ...agreedExtensions(settingsOf(declared)),
          }
        : withAgreedExtensions(declared[0]!, agreedExtensions(declared));
  }

  // Required only when required in every variant; the discriminator is always
  // required.
  const requiredFields = order.filter((name) => name === discProp || requiredCounts[name] === variantCount);

  return {
    type: 'object',
    properties,
    required: requiredFields,
    ...(schema.description ? { description: schema.description } : {}),
    // The wrapper's deprecation is the body's; a variant's is not carried,
    // since its fields are merged away into the one body model.
    ...deprecatedEntry(schema),
    // The wrapper's link is the body's, like its description.
    ...externalDocsEntry(schema.externalDocs),
    // The wrapper's own keywords bind every branch, so they ride along; the
    // variants' keywords are alternatives and are not carried.
    ...extractConstraints(schema),
    // The wrapper's own extensions are the body's, like its link; a
    // variant's are not carried, since its fields merge into the one model.
    ...extensionsOf(schema, SCHEMA_CONSUMED_EXTENSIONS),
  };
}

/**
 * Whether a variant of a request body `oneOf` carries `x-public-client:
 * true`. The function reads the extensions as the model of the variant gets
 * them (`schemaExtensionsEntry`), and the mark as the public-client surface
 * reads it (`isPublicClient`). So the variant stops the fold exactly when
 * its model carries the mark: another value of the key (`false`, a string)
 * is not the mark.
 */
function carriesPublicClientMark(variant: SchemaObject): boolean {
  return isPublicClient(schemaExtensionsEntry(variant));
}

/**
 * Derive a unique variant name for a request-body `oneOf` inline model.
 *
 * A variant with a string-const property is named after it
 * (`RadarEmailChallengeCodeSessionAuthenticateRequest`). Any other variant is
 * named from its content by the same rule every inline union variant follows
 * (`nameInlineVariant`): the first const-less variant keeps the body's name
 * (or its title, when every inline variant of the union is titled), and each
 * later one takes its title, a distinguishing property
 * (`CreateThingRequestWithB`) or, when its property set repeats an earlier
 * variant's, the position counter (`CreateThingRequest2`). `siblings` are the
 * union's inline object variants and `contentNamed` the names its const-less
 * variants have taken so far; `fromContent` tells the caller to record this
 * one there. A clash with a model minted elsewhere still bumps the counter:
 * on the base for a content-named variant (`CreateThingRequest2`), on the
 * const-derived name for a const-named one (`FooCreateThingRequest2`) — so a
 * variant titled `Foo` and a later one pinning `kind: foo` in the same body
 * never share a model.
 *
 * `fromOperationId` says where `baseName` came from. An operationId-derived
 * base is already in cleanSchemaName form and its variants go through
 * resolveSchemaName, so they follow the same project-level naming policy as
 * component schemas. A path-derived base is used verbatim: it is deliberately
 * not cleaned (see derivePathModelBaseName) and resolvePathModelBaseNames
 * reserves names by that exact prefix, so cleaning a variant here would let it
 * slip past the reservation — `NotesPostRequest` became `NotePostRequest` and
 * collided with a component of that name.
 */
function deriveOneOfVariantName(
  variant: SchemaObject,
  baseName: string,
  existingModels: Model[],
  siblings: readonly SchemaObject[],
  contentNamed: readonly string[],
  fromOperationId: boolean,
  /** The names that belong to another shape in the shape registry (`typeRequestBodySchema`). A variant steps around them as around the name of an existing model. */
  reserved?: ReadonlySet<string>,
): { name: string; fromContent: boolean } {
  const finalize = (name: string): string => (fromOperationId ? resolveSchemaName(name) : name);
  const existingNames = new Set([...existingModels.map((m) => m.name), ...(reserved ?? [])]);
  // `name`, or `stem` numbered from 2 (numberedName) while a model of that name exists.
  const unique = (name: string, stem: string): string => {
    let candidate = name;
    for (let suffix = 2; existingNames.has(candidate); suffix++) candidate = numberedName(stem, suffix);
    return candidate;
  };
  // Try to use a distinguishing property (e.g., "grant_type" field's const/enum value)
  if (variant.properties) {
    for (const [, propSchema] of Object.entries(variant.properties)) {
      if (propSchema?.const && typeof propSchema.const === 'string') {
        // The base ends in `Request` (`requestModelName`), or in the number
        // that a secondary body gets when its name steps
        // (`…TextCsvRequest2`). The const goes before the base, so the
        // number stays at the end.
        const derivedName = finalize(toPascalCase(propSchema.const) + baseName);
        return { name: unique(derivedName, derivedName), fromContent: false };
      }
    }
  }
  // Finalize before naming so every candidate stays in the same namespace as
  // the rest of the IR.
  const finalBaseName = finalize(baseName);
  const name = unique(nameInlineVariant(variant, siblings, finalBaseName, contentNamed, null), finalBaseName);
  return { name, fromContent: true };
}

/** Human-readable label for an operation in diagnostics: its operationId, else `METHOD /path`. */
function operationLabel(op: OperationObject | undefined, path: string, method: HttpMethod): string {
  return op?.operationId ?? `${method.toUpperCase()} ${path}`;
}

/**
 * The servers an operation carries as `Operation.servers`: its own `servers`,
 * else its Path Item's (OpenAPI precedence: the operation overrides the Path
 * Item, which overrides the document), and only when that list differs from
 * the document's by `serverListsEqual`. `undefined` means the operation
 * inherits `ApiSpec.servers` — nothing usable is declared at either level
 * (`servers: []` and all-unusable entries included, since `extractServerList`
 * already reads both as undeclared), or the winning list restates the
 * document's — a restatement whose URLs differ only in scheme or host case,
 * a default port or a `/` after a bare authority included, since
 * `serverListsEqual` compares URLs through `normalizeServerUrl`. Precedence
 * is applied before the comparison, so an operation that restates the
 * document's servers under a Path Item that diverges inherits, not the Path
 * Item's.
 *
 * OpenAPI's default server is one thing however it is spelled (#291): a list
 * that means it — no servers, `servers: []`, or nothing but `/`, by
 * `isDefaultServerList`, description and variables aside (the default server
 * has neither, and `/` references no variable, so one declared on it changes
 * nothing — #292) — under a document whose list means it too is inherited as
 * well. So an operation or Path Item that writes `/` out under a document
 * that declares nothing inherits, the entry's description and variables
 * included. Any other list is compared
 * entry for entry as written, `/` entries included, because position decides
 * the default host: `/` under a document that names a host is kept, a named
 * host under a document that writes `/` out is kept, and a named host alone
 * under a document that lists `/` before that host is kept.
 */
function operationServers(
  own: ServerEntry[] | undefined,
  pathLevel: ServerEntry[] | undefined,
  documentServers: ServerEntry[] | undefined,
): ServerEntry[] | undefined {
  const effective = own ?? pathLevel;
  if (!effective) return undefined;
  if (serverListsEqual(effective, documentServers ?? [])) return undefined;
  return isDefaultServerList(effective) && isDefaultServerList(documentServers) ? undefined : effective;
}

/**
 * The spec-wide registry of inline model shapes (see `InlineModelRegistry`):
 * the component models and the inline models their fields mint, every inline
 * model the operations mint for request bodies and primary responses, the
 * envelope companions, and each deferred model materialized so far. The value
 * carries the model's shape fingerprint, so a schema whose shape matches can
 * share the name, and the operation that minted it (none for a component or
 * a shared envelope companion), so a collision inside one operation can be
 * told apart from one across operations.
 */
type ModelShapeRegistry = InlineModelRegistry;

/**
 * A header, secondary-body, fallback-body or error-body schema whose inline
 * models are named only once every primary model of every operation is known
 * (`resolveDeferredInlineTypes`), which then fills in `target.type`. Until
 * then the target carries a placeholder.
 */
interface DeferredInlineType {
  kind: 'header' | 'content' | 'request' | 'fallback' | 'error' | 'param';
  schema: SchemaObject;
  /**
   * The bare name the models derive from: the header name; a success or
   * fallback entry's secondary body, the stem + media type + `Response`; a
   * secondary request body's `<Op><MediaType>Request`; a fallback body's
   * `<Op><Label>Response` (`default`, `1XX`–`3XX`); an error body's
   * `<Op>Error<code>` — the status code or the `4XX`/`5XX` range key, then
   * the media type for a secondary body (`<Op>Error<code><MediaType>`); a
   * parameter's name; or `<Component>Response` for a fallback or error body
   * a `components/responses` entry declares.
   */
  name: string;
  /**
   * Set for a site a `components/responses` entry declares — its fallback or
   * error body (`<Component>Response`), an inline body under another media
   * type (`<Component><MediaType>Response`), an object-shaped header
   * (`<Component><Header>`) — to the model name the component's body is
   * shared under (`CardResponse`, `CardResponse2`; `sharedResponseModelName`),
   * which no other component's body takes (its stem may: `CardResponse2` is
   * also the stem of a component `CardResponse2`'s `CardResponse2Response`).
   * Such a site is named after the component wherever the component is
   * returned: a 404 of one operation, the `default` or a range of another.
   * Every such site is a sibling of every other that derives the
   * same name, whatever its kind, and on a clash steps by number alike
   * (`ProblemResponse2`, `CardXMeta2`, `CardApplicationYamlResponse2`), never
   * by the operation or status code that mounted the component; and every
   * such site is named before any operation's own, component by component
   * (`extractOperations`), so all settle on one name that depends on the
   * component alone.
   */
  componentSite?: string;
  /**
   * What tells this site from another of the same name within one operation:
   * a status code, the key of a `4XX`/`5XX` range (`4XX`), the label of a
   * `default` or `1XX`–`3XX` response (`Default`, `Success`), or a
   * parameter's location (`query`); a request body has none.
   */
  statusCode?: number | string;
  /**
   * Set for the secondary body of a 2xx entry after the primary, the
   * operation's own (workos/oagen#538): the body is named for its status
   * code as the entry's primary body is (`stepSecondaryBody`), so it has no
   * bare name — `name` is tried with `statusCode` first, then numbered
   * under that (`deferredNamingStem`) — and its siblings are the earlier
   * such bodies of the same name, never the primary status code's, whose
   * model it never shares (`resolveDeferredInlineTypes`). A component response's secondary
   * body is the component's wherever it is mounted and is never this.
   */
  later?: boolean;
  /**
   * Set for a secondary request body (`kind: 'request'`): whether `name`
   * comes from an `operationId`, and not from the path. The function that
   * types a request body reads it to name the variants of a `oneOf`
   * (`typeRequestBodySchema`, `deriveOneOfVariantName`).
   */
  fromOperationId?: boolean;
  /**
   * Set for a secondary request body (`kind: 'request'`): the entry of
   * `requestBodyContents` that gets the type. It is one of `targets`. The
   * pass gives it the type with `setRequestBodyContentType`, so the entry
   * says that it declares a schema when the type does not.
   */
  requestContent?: RequestBodyContent;
  /**
   * Set for the secondary media-type body of the operation's own 2xx or 3xx
   * entry: the definitions its Operation Object keeps for those bodies
   * (`KeptSuccessModels.secondaryBodies`, #672). The sites of one bare name
   * share one model while their schemas are identical — a `201` and a
   * `202` both declaring `application/yaml: { name }` are
   * `…ApplicationYamlResponse201`, a `200` and a `302` are
   * `…ApplicationYamlResponse` — and with this a copy that differs only in
   * the model's own `deprecated` shares it too, folded as the operation's
   * array items are (`MaterializeInlineOptions.kept`), where it stepped to
   * `…Response202` or `…Response302`. Absent for every other site: a
   * header and a parameter carry the flag on their own node and keep a
   * model of their own, a fallback or error body is named for its own key,
   * and a component response's body is one schema wherever it is mounted.
   */
  kept?: Map<string, KeptDefinition>;
  /** Qualifies a name taken across operations (see `headerOperationQualifier`). */
  operationQualifier: string;
  /**
   * Qualifies a header's names: the service for a header of an inline
   * response (`Documents` + `X-Meta` → `DocumentsXMeta`), the component's
   * stem for one of a response shared through `components/responses`
   * (`Card` + `X-Meta` → `CardXMeta`); a body has none.
   */
  parentName?: string;
  componentSchemas?: Record<string, SchemaObject>;
  /**
   * Everything the resolved type is written to: the header or content entry,
   * and for a fallback or error body both the response entry and the content
   * entry of the media type it was read from, which share one TypeRef as a
   * success entry's do.
   */
  targets: Array<{ type?: TypeRef }>;
}

/** What response header and body typing needs from the operation and the spec. */
interface ResponseTypingContext {
  /** The bundled document in which the body declares its schema. */
  document: Record<string, unknown>;
  componentHeaders?: Record<string, Record<string, unknown>>;
  /** Lets inline models resolve `$ref` siblings and augmentations the way fields do. */
  componentSchemas?: Record<string, SchemaObject>;
  /** `components/responses`, for a response written as a Reference Object. */
  componentResponses?: Record<string, Record<string, unknown>>;
  /**
   * Whether a `description` written beside a response or header `$ref`
   * overrides the component's (OAS 3.1) or is ignored (OAS 3.0); see
   * `followReference`. Absent, it overrides.
   */
  refSiblingDescriptions?: SiblingDocs;
  /**
   * The model name each component response's inline body is shared under
   * (`resolveComponentResponseModelNames`). Absent, every component keeps
   * `componentResponseModelName`.
   */
  componentResponseModelNames?: ReadonlyMap<string, string>;
  /**
   * Qualifies the header model and enum names of an inline response:
   * `Documents` + `X-Meta` → `DocumentsXMeta`. A response shared through
   * `components/responses` qualifies its headers by the component instead
   * (`responseModelSite`).
   */
  serviceName?: string;
  /** Qualifies a name taken across operations (see `headerOperationQualifier`). */
  operationQualifier: string;
  /** Collects every schema whose models are named after the operations loop. */
  deferred: DeferredInlineType[];
  /**
   * The spec-wide registry of model shapes the operations fill as they are
   * read (see `extractOperations`); with it, the primary body's array items
   * are settled against every name it holds (`typeInlineItems`). Absent for
   * a dry run that only reads the names a body would mint.
   */
  registry?: ModelShapeRegistry;
  /**
   * The names the operation's bodies give up to another operation
   * (`resolveBodyNameYields`, #683), which the array items settled against
   * the registry leave as they are read (`ItemSettlement.yields`).
   */
  yields?: BodyNameYields;
  /**
   * The names the body of each `components/responses` entry gives up, by
   * the model name the body is shared under (`sharedResponseModelName`),
   * each with the name its model or inline enum takes instead (#712): a
   * name the document gives a model of the body — `GetPetResponse` from
   * `object: get_pet_response` — that an operation mints from its stem for
   * another shape. The component's own, never the mounting operation's: it
   * is applied wherever the body is typed — as an operation's 2xx
   * (`extractResponses`), its array items as they settle
   * (`ItemSettlement.yields`), and a `default`, range, 3xx or error site
   * (`DeferredInlineType.componentSite`) — so every operation that mounts
   * the component reads one model, whichever is read first, and what the
   * operation itself gives up (`yields`) never reaches it.
   */
  componentYields?: ReadonlyMap<string, BodyNameYields>;
  /**
   * The definitions the Operation Object keeps for the copies its success
   * bodies declare (`KeptSuccessModels`, #672): what a later body's items,
   * or a later entry's secondary media-type body, share when they repeat
   * an earlier one's but for the model's own `deprecated`. One record per
   * Operation Object (`extractOperations`), so a path that `$ref`s the
   * Path Item another path reads meets the definitions that path settled
   * — the same bodies, read again — and gives every status code the type
   * the first reading gave it. Absent — a rehearsal that builds the
   * operation against a copy of the registry (`readBodies`) —
   * `extractResponses` keeps a map of its own for the items of the one
   * reading, so the rehearsal folds as the operation will and leaves
   * nothing behind; the secondary bodies it defers are never resolved.
   */
  kept?: KeptSuccessModels;
}

/**
 * The definitions one Operation Object keeps for the copies its success
 * bodies declare, each filed under the name it settled on with the shape it
 * settled with (`KeptDefinition`; #672). One map per group of sites that
 * share one model through the shape registry when their schemas are
 * identical, since those are the sites a flag flip split: a copy of one of
 * these definitions but for the model's own `deprecated` shares it and is
 * folded onto it (`MaterializeInlineOptions.kept`, `foldLiveCopy`), as two
 * success bodies that resolve to one name are (`extractResponses`, #630).
 * A model of one group is no definition of the other's: an item and a
 * secondary body are named apart, and a name both mint — a variant named
 * from its title — is shared across the groups as before, on an identical
 * shape.
 */
interface KeptSuccessModels {
  /** The item models the array bodies and list envelopes of the operation's own 2xx entries settle as they are read (`ItemSettlement.kept`); a component response's body contributes none (`itemSettlement`). */
  items: Map<string, KeptDefinition>;
  /** The models the secondary media-type bodies of its own 2xx and 3xx entries settle once every operation has been read (`DeferredInlineType.kept`); a component response's contribute none (`typeSecondaryContent`). */
  secondaryBodies: Map<string, KeptDefinition>;
}

/**
 * Name and materialize every deferred header, secondary request-body,
 * secondary response-body, fallback-body, error-body and parameter schema,
 * now that every primary model is known. The registry comes filled from
 * `extractOperations`: the component models first (with the inline models
 * their fields mint), each seeded with the model itself so it shares its
 * name with every shape it admits (`ownerShares`), then every inline model
 * the operations minted — request bodies, primary response bodies with
 * their nested objects, union variants and settled array items, envelope
 * companions — shared on an identical shape only, so no deferred schema
 * can take one of their names for a shape the owner does not share,
 * whichever operation minted it; each resolved schema's own models join it
 * in turn, in `namingOrder` — the sites a `components/responses` entry
 * declares (`componentSite`) first, component by component, then every
 * operation's own (see `extractOperations`), each in document order (path
 * order, then an operation's secondary request bodies in content order,
 * then the response keys as written; a response's headers before its error
 * body and its secondary bodies, a fallback's body before its headers; a
 * body's media types that derive one name in `mediaTypeNamingOrder`) — so
 * the first owner of a name keeps it, and a component's site is never an
 * operation's own (`registryOwner`). Every enum name decided before this
 * pass, component or minted, is held too, as a name no model may take
 * (`reserveEnumNames`): a deferred schema that derives one steps to its
 * next candidate, so a component enum `ReplaceWidgetTextCsvRequest` sends
 * the `text/csv` body's model to `ReplaceWidgetTextCsvRequest2`. The sites
 * that derive from one bare name
 * — one kind, parent and name: the same header on several status codes or
 * operations, one media type's body on the later 2xx entries of an
 * operation, or on its primary 2xx, 3xx and fallback entries (`later`,
 * workos/oagen#538), a component response's header or secondary body from
 * every operation that returns it; or one component response's body,
 * whether the site is an error or a fallback entry (`componentSite`) —
 * share a record of the stems they settled on and the renames made under
 * them, so a later one shares an identical shape under whichever name the
 * earlier took (`materializeInlineSchema`); the later 2xx bodies of a name
 * keep a record apart from the primary's and step through a numbered run of
 * their own (`deferredNamingStem`), so neither group shares the other's
 * model or steps into its names. One kind of site shares a sibling's model
 * on more than an identical shape: the secondary media-type body of an
 * operation's own 2xx or 3xx entry, which repeats an earlier such body of
 * its Operation Object but for the model's own `deprecated`
 * (`DeferredInlineType.kept`, #672) — it is folded onto that body's model,
 * live while either copy is, as the operation's array items are
 * (`MaterializeInlineOptions.kept`), where it stepped to its own status
 * code.
 *
 * An enum keeps a name a model also derives, wherever the document declares
 * the two. One typed as an operation is built — one a parameter, a request
 * body, a success body, a pagination field carries — is in the registry
 * before this pass: a `status` query enum on a later operation sends an
 * earlier operation's `status` parameter object to `PetsListPetsStatus`,
 * and the same operation's to `PetsQueryStatus`. One a site named here
 * types — a response header, an error, secondary or fallback body, a
 * parameter model, whether the site is itself the enum or nests it in a
 * model it mints — is reserved before any of these sites is named, under
 * the name the site lifts it under at its first candidate
 * (`deferredEnumNames`): `getPet`'s object 404 is `GetPetError404Body`
 * whether `get-pet`'s enum 404 comes before or after it, and an `x`
 * parameter object of `listNotes` (service `SearchPetsError404`) is
 * `SearchPetsError404ListNotesX` whether the `x` enum nested in
 * `searchPets`'s 404 body comes before or after it. Each site then
 * registers the enums it types as it is resolved, under the stem it settled
 * on. So no site named here puts a model and an enum under one name, and
 * the model is always the one that steps. The IR still declares a model
 * and an enum under one name where the document itself does: a model
 * component and an enum component whose keys resolve to one name — `Size:
 * { type: 'object', properties }` beside `Sizes: { type: 'string', enum }`,
 * both `Size` (#668) — are both kept, a `Size` in `models` and a `Size` in
 * `enums`, since each `$ref` is typed as the component its key names, and
 * reported: `[oagen] Warning: Component schemas "Size" (a model) and
 * "Sizes" (an enum) both resolve to "Size" — keeping both, each $ref typed
 * as the component it names; a schemaNameTransform can give one a name of
 * its own`. A `schemaNameTransform` that returns another name for one of
 * the keys (its `originalName`) parts the two. A site named like both is
 * settled against the model alone, whose entry the registry keeps
 * (`reserveEnumNames`). Returns the models materialized and
 * one bundle per site, in the order of `deferred` (document order) whatever
 * the order the sites were named in, having set each target's `type`.
 */
function resolveDeferredInlineTypes(
  deferred: readonly DeferredInlineType[],
  registry: ModelShapeRegistry,
  namingOrder: readonly DeferredInlineType[],
  /** What each component response's body gives up, by the name it is shared under (`ResponseTypingContext.componentYields`): a site the component declares leaves those names as it is typed. */
  componentYields: ReadonlyMap<string, BodyNameYields> = new Map(),
): { models: Model[]; bundles: InlineModelBundle[] } {
  const bundleOf = new Map<DeferredInlineType, InlineModelBundle>();
  const siblingsByBareName = new Map<string, SiblingSites>();
  const sitesOf = (key: string): SiblingSites => {
    let siblings = siblingsByBareName.get(key);
    if (!siblings) siblingsByBareName.set(key, (siblings = createSiblingSites()));
    return siblings;
  };
  for (const item of namingOrder) {
    // A component response's site is one site wherever the component is
    // returned, so its record is keyed by the name the component gives it
    // alone (its body's, or a header's under the component's stem), not by
    // whether the site is an error or a fallback entry. The secondary bodies
    // of an operation's later 2xx entries (`later`) are one group and the
    // primary's another, so a later body shares an earlier later body's
    // model, never the primary's, whichever the document declares first;
    // the two groups' candidates never meet (`deferredNamingStem`), so
    // neither needs to know the other's stems (workos/oagen#538).
    const bareName =
      item.componentSite !== undefined
        ? `component\u0000${item.parentName ?? ''}\u0000${item.name}`
        : `${item.kind}\u0000${item.parentName ?? ''}\u0000${item.name}`;
    const siblings = sitesOf(item.later ? `later\u0000${bareName}` : bareName);
    const models: Model[] = [];
    const given = item.componentSite === undefined ? undefined : componentYields.get(item.componentSite);
    const type = materializeDeferredType(item, registry, models, siblings, given);
    // An enum this site typed — a body that is itself an enum, one nested in
    // a model it minted — owns its name from here on, as the site's models do.
    reserveEnumNames(
      registry,
      [type, ...models.flatMap(collectModelTypeRefs)].flatMap(collectEnumRefs),
      registryOwner(item),
    );
    for (const target of item.targets) target.type = type;
    if (item.requestContent) setRequestBodyContentType(item.requestContent, type, { schema: item.schema });
    // The one TypeRef every target shares is the site's root; the models
    // minted for it are the site's own (a shape that shared another site's
    // model minted nothing here, see `attachSharedRefs`).
    bundleOf.set(item, {
      qualifier: item.operationQualifier,
      roots: [type],
      models,
      ...(isSentSite(item) ? { sent: true } : {}),
    });
  }
  // In document order, whatever order the sites were named in, so the IR
  // lists their models where it would without a component site among them.
  const bundles = deferred.map((item) => bundleOf.get(item)!);
  return { models: bundles.flatMap((bundle) => bundle.models), bundles };
}

/**
 * Give each reference a site wrote by sharing another site's model to that
 * site. A shape identical to a name's owner takes the name and mints
 * nothing — a deferred header or body matching a primary body's model or a
 * companion's, an array body's or list envelope's items matching a
 * component field's model or an earlier operation's (`typeInlineItems`
 * through `materializeInlineSchema`) — so its reference is not among the
 * owner's roots, and a merge pass that renames the owner (a deprecated copy
 * named like a live one, `settleSharedNames`) would leave the
 * `default` response, header or array on the old name, which the live copy
 * then takes. The first site to mint a name owns it, as the registry
 * decided; the references every other site's roots and its own models'
 * fields make to that name are added to the owner's roots, so they are
 * repointed with the owner's own. A reference to a name the site itself
 * minted is the site's own, not shared, and is left to its own bundle — two
 * operations minting one name with different shapes are the merge's
 * business, and attaching one to the other would drag a live copy's
 * references along with a renamed deprecated one; a component is never
 * renamed, so a reference to one is left alone. Idempotent: run over the
 * operations' bundles once they are complete (`extractOperations`) and again
 * once the components' field bundles exist (`parseSpec`) — there a field's
 * bundle stands for the object the component pass minted for the field
 * (`fieldInlineModelBundles`), so a header or fallback body that shared that
 * object joins the field's site and follows its rename. `sharedRoots` are
 * references that belong to no site and name whatever model they were
 * settled to — a pointer into a component typed as the field it lands on
 * (`resolveSchemaPointers`; #539) — each given to the site of that model
 * the same way.
 */
export function attachSharedRefs(
  bundles: readonly InlineModelBundle[],
  componentNames: ReadonlySet<string>,
  sharedRoots: readonly TypeRef[] = [],
): void {
  const siteOf = new Map<string, InlineModelBundle>();
  for (const bundle of bundles) {
    for (const model of bundle.models) if (!siteOf.has(model.name)) siteOf.set(model.name, bundle);
  }
  const sites: readonly Pick<InlineModelBundle, 'roots' | 'models'>[] =
    sharedRoots.length > 0 ? [...bundles, { roots: [...sharedRoots], models: [] }] : bundles;
  for (const bundle of sites) {
    const own = new Set(bundle.models.map((model) => model.name));
    const refs = [...bundle.roots, ...bundle.models.flatMap((model) => collectModelTypeRefs(model))];
    for (const ref of refs) {
      for (const name of collectModelRefs(ref)) {
        if (componentNames.has(name) || own.has(name)) continue;
        const site = siteOf.get(name);
        if (site && site !== bundle && !site.roots.includes(ref)) site.roots.push(ref);
      }
    }
  }
}

/**
 * Type a deferred schema and materialize the inline models it names, under a
 * property name that does not collide with a different shape anywhere in the
 * spec — through `materializeInlineSchema`, the one retry loop every such
 * schema goes through.
 *
 * A header model is named from the service and header name alone, so an
 * inline `X-Meta` on a `Documents` operation is `DocumentsXMeta`; a secondary
 * body from the operation's response stem and media type,
 * `RenderPetCardTextHtmlResponse`; either, on a response shared through
 * `components/responses`, from the component's stem instead (`CardXMeta`,
 * `CardApplicationYamlResponse`; see `responseModelSite`); a `default` or
 * `1XX`–`3XX` body from the stem and the response's label,
 * `ListPetsDefaultResponse`; an error body from the stem and its status code
 * or `4XX`/`5XX` range key, `GetPetError404`, `GetPetError4Xx`
 * (`deriveErrorModelName`), and a secondary media type's error body from
 * that name and the media type, `GetPetError404ApplicationYaml`; a
 * parameter from the service and parameter name, `PetsFilter`. Any of them
 * is a name a component schema, a model nested in one (`GetPet.error404` owns
 * `GetPetError404`), a primary body, the same header on a 429 or another
 * operation may already own with a different shape, or an enum — a
 * component's, or one a parameter or field lifts — may own outright
 * (`reserveEnumNames`). Left alone, the later
 * merge keeps one definition for the name and every other reference silently
 * gets the wrong fields (a request body using the component would even change
 * type without any emitter reading headers).
 *
 * The first owner of a name keeps it (see `resolveDeferredInlineTypes`), and
 * a later schema with a different shape — at any depth, a nested object that
 * differs counts — is re-derived under the first free candidate of its kind
 * (`deferredNamingStem`):
 *
 *   header    1. the bare name                `DocumentsXMeta`
 *             2. when the name is taken inside this operation, the status
 *                code (`DocumentsXMeta429`); when taken by a component or
 *                another operation, the operation (`DocumentsCreateDocumentXMeta`)
 *             3. the other of those two
 *             4. operation and status code    `DocumentsCreateDocumentXMeta429`
 *             5. a numeric suffix             `DocumentsXMeta2`, `DocumentsXMeta3`, …
 *   content   (the primary 2xx's, a 3xx's or a fallback entry's secondary body)
 *             1. the bare name                `RenderPetCardTextHtmlResponse`
 *             2. the status code              `RenderPetCardTextHtmlResponse200`
 *             3. a numeric suffix             `…Response2`, `…Response3`, …
 *   content   (a later 2xx's secondary body, `later`: named for its status
 *             code as the entry's primary body is, then numbered under it —
 *             a run of its own the primary's never meets, so no edit to the
 *             primary's bodies renames it, workos/oagen#538)
 *             1. the status code              `RenderPetCardTextHtmlResponse201`
 *             2. a numeric suffix under it    `…Response201No2`, `…Response201No3`, …
 *   request   1. the bare name                `ReplaceWidgetTextCsvRequest`
 *             2. a numeric suffix             `ReplaceWidgetTextCsvRequest2`, `…3`, …
 *   fallback  (a `default` or `1XX`–`3XX` body)
 *             1. the bare name                `ListPetsDefaultResponse`
 *             2. a numeric suffix             `ListPetsDefaultResponse2`, `…3`, …
 *   error     (an error entry's JSON body, its secondary bodies, and a
 *             `4XX`/`5XX` range's bodies alike)
 *             1. the bare name                `GetPetError404`, `GetPetError404ApplicationYaml`, `GetPetError4Xx`
 *             2. a `Body` suffix              `GetPetError404Body`
 *             3. a numbered `Body` suffix     `GetPetError404Body2`, `…Body3`, …
 *   a site a `components/responses` entry declares (`componentSite`) — its
 *   fallback or error body, a secondary body, a header — whichever kind it is:
 *             1. the bare name                `ProblemResponse`, `CardXMeta`, `CardApplicationYamlResponse`
 *             2. a numeric suffix             `ProblemResponse2`, `CardXMeta2`, `CardApplicationYamlResponse2`, …
 *
 * Between the bare name and the kind's own qualifiers come the stems the
 * earlier sites of the same kind, parent and bare name settled on
 * (`siblings`, kept by `resolveDeferredInlineTypes`): the `X-Meta` header of
 * a 429 tries the `DocumentsXMeta200` its 200 took before `DocumentsXMeta429`,
 * so an identical shape shares the earlier site's model under whichever
 * name that site settled on, and a different shape steps past it to its own
 * qualifier. A later 2xx's secondary body has no bare name, so its siblings'
 * stems come first: the `application/vnd.pet+json` body of a 202 tries the
 * `…Response201` its 201 took before `…Response202`. Its siblings are the
 * earlier later 2xx's bodies of its name, never the primary's, and its
 * numbered run is its own (`…Response201No2`, never the `…Response2` the
 * primary steps to), so a 201 body identical to the 200's is `…Response201`
 * beside the 200's `…Response`, under whichever name either settled on and
 * whichever the document declares first, and a 201 body that stepped to
 * `…Response201No2` keeps it whatever the 200's bodies gain or lose. A body
 * that is itself an inline enum mints no model and clashes on nothing, so
 * it shares a sibling's stem only when that sibling is an enum of the same
 * members (`SettledSite.enumValues`) and otherwise takes its own status
 * code, as an object would: a 202 enum `[c, d]` beside a 201 enum `[a, b]`
 * is `…Response202`, and a 202 enum `[a, b]` shares `…Response201`. A
 * body that produces neither a model nor an enum — a primitive, an array of
 * primitives, a `$ref` to a component — owns no name and records no
 * settlement, so a 202 object beside a 201 `type: string` body is
 * `…Response202`, not the free `…Response201`, and keeps it when the 201's
 * body is removed (workos/oagen#538). A fallback body named
 * from the operation carries the response's label in its bare name and an
 * error body named from it its status code, so within an operation each has
 * a bare name of its own and no sibling to try. A component response's body
 * carries the component's name wherever the component is returned, so the
 * 404 of one operation and the `default` of another are siblings, and an
 * identical shape — the component's own, every time — shares the first
 * site's model under whichever name it settled on; its headers and
 * secondary bodies are siblings across operations the same way, under the
 * component's stem.
 *
 * Both the type and the models come from the same property name, so nested
 * models (`DocumentsXMeta429Origin`) line up by construction. A shape the
 * name's current owner shares — identical to an operation's model, or one a
 * component admits (`ownerShares`) — takes the name and materializes nothing
 * new, which is how a header reuses a component model. A
 * title-mapped union variant (`Circle`) is named from its title whatever the
 * property name, so `materializeInlineSchema` reserves every taken name and
 * such a variant falls back to its context-qualified name
 * (`CircleDocumentsXMeta`, see `nameInlineVariants`). A clash neither a
 * candidate nor a reservation can clear — a titled variant nested below the
 * top level — is not looped on: the clashing models are renamed under the
 * schema's root (`RenderPetCardTextHtmlResponseCircle`) with every reference
 * rewritten, whatever the kind.
 *
 * Treating the schema as a one-property object reuses the field-level
 * extractor, whose names come from the same `qualifyInlineModelName(name,
 * parent)` rule `schemaToTypeRef` applies — the trick the inline request-body
 * path uses.
 *
 * A response body that the parser reads as an array does not go through
 * this loop (`deferredArrayBody`). The body mints no model of its own, so
 * it has no name to step. Its items settle as the items of a success body
 * settle, against the same registry (`classifyDeferredArrayBody`).
 */
function materializeDeferredType(
  item: DeferredInlineType,
  registry: ModelShapeRegistry,
  models: Model[],
  siblings: SiblingSites,
  /** The names a component response's site gives up with its component (`ResponseTypingContext.componentYields`); none for an operation's own site, which steps past every body's name instead. */
  yields?: BodyNameYields,
): TypeRef {
  if (deferredArrayBody(item)) {
    const body = classifyDeferredArrayBody(item, {
      registry,
      operation: registryOwner(item),
      ...(yields && { yields }),
      ...(item.kept && { kept: item.kept }),
    });
    models.push(...body.inlineModels);
    return body.response;
  }
  const typer = deferredSiteTyper(item);
  return materializeInlineSchema(item.schema, {
    stem: deferredNamingStem(item),
    siblings,
    ...(item.later && { siblingsFirst: true }),
    parentName: item.parentName,
    componentSchemas: item.componentSchemas,
    registry,
    operation: registryOwner(item),
    sent: isSentSite(item),
    ...(item.kept && { kept: item.kept }),
    ...(yields && { yields }),
    ...(typer && { typer }),
    models,
  });
}

/**
 * The function that types the schema of a deferred site that is not typed
 * as a field is (`MaterializeInlineOptions.typer`). The result is
 * `undefined` for each other site. The function that types
 * `Operation.requestBody` types a secondary request body too
 * (`typeRequestBodySchema`), under the model name that the candidate
 * property cases to. So the schema of a media type has one type, with the
 * pick or without it. Each reader of the type of a deferred site asks
 * here: the trials that name the site (`materializeDeferredType`) and the
 * rehearsal that reads its enum names (`deferredEnumNames`).
 */
function deferredSiteTyper(item: DeferredInlineType): InlineSchemaTyper | undefined {
  if (item.kind !== 'request') return undefined;
  return (schema, propertyName, reserved) => {
    const models: Model[] = [];
    const type = typeRequestBodySchema(
      schema,
      // The name that every trial gives the root model (`InlineSchemaTyper`).
      toPascalCase(propertyName),
      item.fromOperationId === true,
      models,
      item.componentSchemas,
      reserved,
    );
    return { type, models };
  };
}

/**
 * Whether a deferred site is a response body that the parser reads as an
 * array (`bodyReadsAsArray`): the body of a secondary media type, of an
 * error, of `default` or of a range, inline or from `components/responses`.
 * Such a site gets its type from the function that types a success body
 * (`classifyDeferredArrayBody`), and not from the loop that types a field.
 * Each reader of the type of a deferred site asks here: the pass that
 * names the site (`materializeDeferredType`) and the rehearsal that reads
 * its enum names (`deferredEnumNames`).
 */
function deferredArrayBody(item: DeferredInlineType): boolean {
  const body = item.kind === 'content' || item.kind === 'fallback' || item.kind === 'error';
  return body && bodyReadsAsArray(item.schema, item.componentSchemas);
}

/**
 * The array that a deferred response body is (`deferredArrayBody`), from
 * the function that types a success body (`classifyAndExtractResponse`).
 * So the items have the name that the items of a success body have: the
 * name of the body, with `Item` in the place of a last `Response`. The
 * body of `application/x-ndjson` beside the JSON body of `listPets` is
 * `ListPetsApplicationXNdjsonItem[]`, as the JSON body is `ListPetsItem[]`.
 * A `default` body is `ListPetsDefaultItem[]`, and a `404` body is
 * `ListPetsError404Item[]` before the error bodies collapse. The body of a
 * component `Card` is `CardItem[]` at a `404` as at a `200`, so each
 * operation that returns the component has one model of the item.
 *
 * The name of the body is the bare name of the site. A later 2xx has no
 * status code in the name of its items, as the items of its JSON body have
 * none. With `settle`, the items step as the items of a success body step
 * (`typeInlineItems`): `…Item`, `…ResponseItem`, `…Item2`. Items of one
 * shape share one model. Without `settle`, the items have the first name.
 */
function classifyDeferredArrayBody(item: DeferredInlineType, settle?: ItemSettlement): ResponseExtractionResult {
  return classifyAndExtractResponse(item.schema, toPascalCase(item.name), item.componentSchemas, settle && { settle });
}

/** Whether a deferred schema is one the SDK sends — a secondary request body or a parameter — rather than receives. */
function isSentSite(item: DeferredInlineType): boolean {
  return item.kind === 'request' || item.kind === 'param';
}

/**
 * The operation the registry records as the owner of a deferred site's models
 * and enums (`InlineModelOwner.operation`): the site's own, or none for a site
 * a `components/responses` entry declares (`componentSite`) — the
 * component's, whichever operation returning it is read first. So an
 * operation's own site that derives a component site's name steps as beside
 * a component (`deferredNamingStem`), by operation (`CardGetCardXMeta`), in
 * either path order and whether or not the operation returns the component.
 */
function registryOwner(item: DeferredInlineType): string | undefined {
  return item.componentSite === undefined ? item.operationQualifier : undefined;
}

/**
 * Every enum name a deferred site types when it is resolved under its first
 * candidate (`deferredNamingStem`): the schema itself when it is an inline
 * enum (an error, fallback or secondary body that is an `enum:` list, or an
 * array of one) and every inline enum nested in a model it mints (a field's,
 * a variant's, array items'), the site's parent qualifying them as a
 * header's does. Read off a silent rehearsal of the site's first trial
 * (`rehearse`) — the extractor for the models and `schemaToTypeRef` for the
 * type, as `materializeInlineSchema` runs them, or the typer of a site that
 * has one (`deferredSiteTyper`: a secondary request body), or the reading
 * of an array response body (`classifyDeferredArrayBody`: the enum of its
 * items is `<Op>DefaultItem`) — so the names are the ones
 * the site lifts, with no second copy of the naming rules to keep in step. A
 * name one of the site's own models takes too (an `a.b` enum beside an `aB`
 * object, both `GetPetError404AB`) is left to the merge passes, which move
 * the model (`GetPetError404AB2`): reserved, it would only send the site
 * past its own first candidate, where the two meet again. A site that steps
 * past its first candidate lifts its nested enums under the stem it moves to
 * (`GetPetError404BodyX`), so the name reserved for one of them is then held
 * by no enum: a model that derives it has still stepped to its qualified
 * name, the same in either document order.
 */
function deferredEnumNames(item: DeferredInlineType): string[] {
  const stem = deferredNamingStem(item)(0, []);
  const typer = deferredSiteTyper(item);
  return rehearse(() => {
    const models: Model[] = [];
    let type: TypeRef;
    if (deferredArrayBody(item)) {
      const body = classifyDeferredArrayBody(item);
      type = body.response;
      models.push(...body.inlineModels);
    } else if (typer) {
      const typed = typer(item.schema, stem, undefined);
      type = typed.type;
      models.push(...typed.models);
    } else {
      extractInlineModelsFromProperties(
        { properties: { [stem]: item.schema } },
        models,
        item.parentName,
        item.componentSchemas,
      );
      type = schemaToTypeRef(item.schema, stem, item.parentName);
    }
    const own = new Set(models.map((model) => model.name));
    return [type, ...models.flatMap(collectModelTypeRefs)].flatMap(collectEnumRefs).filter((name) => !own.has(name));
  });
}

/** The candidate property names of a deferred schema, by kind (see `materializeDeferredType`). */
function deferredNamingStem(item: DeferredInlineType): (index: number, firstClashOwners: InlineModelOwner[]) => string {
  const { name, statusCode = '', operationQualifier } = item;
  const byStatus = `${name}${statusCode}`;
  // Numbered as the cased name will read, not as the raw parameter or header
  // name is written (`numberedProperty`): `filter[v2]` and `x-meta-v2_` end
  // in a digit once cased, so their number goes behind `No` (`FilterV2No2`,
  // `XMetaV2No2`) as `filterV2`'s does, never `FilterV22` (#533).
  const numbered = (index: number): string => numberedProperty(name, index + 2);
  const byNumber = (index: number): string => (index === 0 ? name : numbered(index - 1));
  // A site a component response declares — its body, a secondary body, a
  // header — steps the same way from every operation, at a 404, at `default`
  // and in a range: by number, as the pre-pass that named the body steps
  // (`resolveComponentResponseModelNames`), never by the operation or status
  // code below, which belong to operation-owned sites; so every site that
  // returns the component reaches the same name (workos/oagen#302).
  if (item.componentSite !== undefined) return byNumber;
  switch (item.kind) {
    case 'header': {
      // Decide the preference between candidates 2 and 3 from the bare
      // name's owners: a clash within this operation reads best by status
      // code, one with a component, a primary body or another operation by
      // operation name. Joined with `_`, as a parameter's are, since the
      // bare name is the lower-cased header name (`ListDocuments_x-meta` →
      // `ListDocumentsXMeta`, not `ListDocumentsxMeta`).
      const byOperationName = `${operationQualifier}_${name}`;
      const byOperationAndStatus = `${operationQualifier}_${name}${statusCode}`;
      return (index, firstClashOwners) => {
        const withinOperation = firstClashOwners.every((owner) => owner.operation === operationQualifier);
        const candidates = withinOperation
          ? [name, byStatus, byOperationName, byOperationAndStatus]
          : [name, byOperationName, byStatus, byOperationAndStatus];
        return index < candidates.length ? candidates[index] : numbered(index - candidates.length);
      };
    }
    case 'content':
      // A later 2xx's secondary body has no bare name: it is named for its
      // status code as its primary body is, then numbered under that
      // (`…Response201No2`, behind `No` since the code ends in a digit,
      // #533) — a run of its own, never the `…Response2`, `…Response3` the
      // primary's bodies step through, so whichever of those the primary
      // takes or gives up, the later body's name stands (workos/oagen#538).
      if (item.later) return (index) => (index === 0 ? byStatus : numberedProperty(byStatus, index + 1));
      return (index) => (index === 0 ? name : index === 1 ? byStatus : numbered(index - 2));
    case 'request':
    case 'fallback':
      return byNumber;
    case 'error':
      return (index) => (index === 0 ? name : index === 1 ? `${name}Body` : numberedProperty(`${name}Body`, index));
    case 'param': {
      // Named like a header, with the location where a header has its
      // status code: a clash within this operation (one name in two
      // locations) reads best by location, one with a component, a primary
      // body or another operation by operation name. Joined with `_` so a
      // lower-case parameter name still starts a word (`ListPets_filter` →
      // `ListPetsFilter`).
      const byLocation = `${statusCode}_${name}`;
      const byOperationName = `${operationQualifier}_${name}`;
      const byOperationAndLocation = `${operationQualifier}_${statusCode}_${name}`;
      return (index, firstClashOwners) => {
        const withinOperation = firstClashOwners.every((owner) => owner.operation === operationQualifier);
        const candidates = withinOperation
          ? [name, byLocation, byOperationName, byOperationAndLocation]
          : [name, byOperationName, byLocation, byOperationAndLocation];
        return index < candidates.length ? candidates[index] : numbered(index - candidates.length);
      };
    }
  }
}

/**
 * Defer the typing of every parameter of one location whose inline schema
 * mints a model — an object (`style: deepObject`), an array or map of
 * objects, a union with an inline object variant, a nullable wrapper around
 * one, at any depth — so the model is created, as a response header's is,
 * once every primary model is known (`resolveDeferredInlineTypes`), under a
 * name nothing else owns: `<Service><Param>` (`PetsFilter`), else the
 * location-, operation- or number-qualified candidates `deferredNamingStem`
 * lists; a name an enum has or will have — a component enum's, or the name
 * another parameter's or a field's inline enum is lifted under (`PetsKind`)
 * — is reserved in the registry, so the model steps to the
 * operation-qualified name (`PetsSearchPetsKind`). Called after the
 * operation's responses have been read, so a parameter's site follows the
 * response headers' in the registry: a response header the operation
 * already typed keeps its name (`PetsXMeta`), and a header parameter of the
 * same name takes the location-qualified one (`PetsHeaderXMeta`).
 * `extractParams` typed the parameter as the property of its name under the
 * service, and the trial extraction here reads the same synthetic property,
 * so the deferred site's first candidate is the name the parameter already
 * references and a parameter that mints no model — a primitive, a `$ref`,
 * an inline enum, an array of either — keeps the type it has and is not
 * deferred. `raw` and `typed` are the location's parameters in document
 * order, `typed[i]` built from `raw[i]` (`extractParams` maps the filtered
 * list one to one).
 */
function deferParameterModels(
  raw: readonly ParameterObject[],
  typed: readonly Parameter[],
  location: ParameterObject['in'],
  ctx: ResponseTypingContext,
): void {
  const parentName = ctx.serviceName ? toPascalCase(ctx.serviceName) : undefined;
  raw.forEach((param, index) => {
    const target = typed[index];
    // The schema `extractParams` typed the parameter from: `schema`, else the
    // picked `content` entry's (`parameterTyping`).
    const schema = parameterSchema(param);
    if (!schema || !target) return;
    // The name the models derive from is the one `extractParams` typed the
    // parameter under — a header's lower-cased (`foldParameterName`) — so the
    // reference and the model agree, and neither moves with the header's case.
    const name = foldParameterName(location, param.name);
    const trial: Model[] = [];
    extractInlineModelsFromProperties({ properties: { [name]: schema } }, trial, parentName, ctx.componentSchemas);
    if (trial.length === 0) return;
    ctx.deferred.push({
      kind: 'param',
      schema,
      name,
      statusCode: location,
      operationQualifier: ctx.operationQualifier,
      parentName,
      componentSchemas: ctx.componentSchemas,
      targets: [target],
    });
  });
}

/**
 * Read a Response Object's `headers` map into IR response headers, resolving
 * `components/headers` refs. Returns `undefined` rather than `[]` when nothing
 * survives so callers can leave the `headers` key off entirely.
 *
 * The map is taken from the one check every reader of a `headers` asks
 * (`responseHeadersOf`): a `headers` that is no object — `headers:
 * "X-Rate-Limit"`, `['X-Rate-Limit']`, `[{ schema }]`, `7`, `null` — is no
 * map and declares no header, as an absent one declares none, after one
 * warning naming `responseSite` and the value; it is never read by the
 * indexes of its characters or elements (#729). An entry of the map that is
 * no object is no Header Object: it is warned about and skipped, the
 * response read from its other headers (`resolveHeaderRef`). The key
 * declares the header whatever it holds, so of two keys that differ in case
 * alone the later is the declaration even when it is the one skipped, as it
 * is when its `$ref` leads nowhere.
 *
 * An object-shaped header schema (directly, inside an array, or as a oneOf
 * variant) becomes a `ModelRef`, so the model it names must be materialized
 * — otherwise the ref would dangle with nothing to emit. That naming waits
 * for every primary model (`resolveDeferredInlineTypes`), so a header with a
 * schema is deferred and its `type` filled in then, qualified by
 * `site.headerParent`: the service for a header of an inline response
 * (`Notes` + `X-Meta` → `NotesXMeta`), the component's stem for one of a
 * response shared through `components/responses` (`Card` + `X-Meta` →
 * `CardXMeta`), as `responseModelSite` decides; the latter is a component
 * site (`componentSite`), so on a clash it steps by number (`CardXMeta2`)
 * rather than by the operation or status code.
 *
 * Header names are case-insensitive (RFC 9110 §5.1; OpenAPI says so of this
 * map), so two keys that differ in case alone (`X-Request-Id` beside
 * `x-request-id`) declare one header: the later declaration is kept, in the
 * earlier one's position, with a warning — the way an operation-level
 * parameter replaces a path-level one, except that the document gave these
 * two no precedence (#295).
 *
 * A header's `deprecated` and `externalDocs` are read from the layer its
 * schema documents itself with (`allOfWrapperLayer`): the schema's own
 * keys, then each `allOf` member's that declares no type and so only
 * annotates it — the first such member's winning among members — so a link
 * or flag written in such a member is the header's exactly as the same key
 * beside the `allOf` is, as a field, a parameter and the model built from
 * the schema read it (#555, #605). The Header Object's own `deprecated`
 * counts too; its `description` is the header's alone.
 */
function extractResponseHeaders(
  headers: unknown,
  operationLabel: string,
  // A status code, or the label of a fallback response (`Default`, `ClientError`).
  statusCode: number | string,
  ctx: ResponseTypingContext,
  site: ResponseModelSite,
  /** The response as a diagnostic names it, by its key as written (`the 200 response of listNotes`). */
  responseSite: string,
): ResponseHeader[] | undefined {
  // The map, or nothing for a `headers` that is no map — reported here,
  // once, as the response's headers are read (`responseHeadersOf`; #729).
  const declared = responseHeadersOf(headers, responseSite);
  if (declared === undefined) return undefined;

  const declarations = new Map<string, { name: string; raw: unknown }>();
  for (const [name, raw] of Object.entries(declared)) {
    const folded = foldHeaderName(name);
    const earlier = declarations.get(folded);
    if (earlier) {
      console.warn(
        `[oagen] Warning: Response header "${name}" on ${operationLabel} ${statusCode} is also declared as "${earlier.name}"; header names are case-insensitive, so the later declaration is used.`,
      );
    }
    declarations.set(folded, { name, raw });
  }

  const result: ResponseHeader[] = [];
  for (const [folded, { name, raw }] of declarations) {
    // OAS 3.x: a response header named `Content-Type` SHALL be ignored; the
    // media type is already carried by the response's `content` map. The
    // walk over the sites the readers type (`readSchemaSites`) skips it by
    // the same rule (#540, #670).
    if (isIgnoredResponseHeader(name)) continue;

    const header = resolveHeaderRef(raw, ctx.componentHeaders, name, operationLabel, ctx.refSiblingDescriptions);
    if (!header) continue;

    // A Header Object declares `schema` or a single-entry `content` map; the
    // schema that types the header is resolved as a parameter's is
    // (`parameterTyping`): `schema`, else the picked `content` entry's. A map
    // none of whose media types is read leaves the header a string, with a
    // warning — once, here, as the header is typed.
    const { schema, ...serialization } = headerTyping(header);
    warnUnreadParameterContent(
      header,
      `Response header "${name}" (${statusCode}) in ${operationLabel}`,
      `the response header "${name}" (${statusCode}) of ${operationLabel}`,
    );
    // The layer the header documents itself from: the schema's own keys,
    // with each `allOf` member's that declares no type and so only annotates
    // it folded in — the schema's own winning, then the first member's that
    // declares one (`allOfWrapperLayer`; #555) — the one reading a field, a
    // parameter and the model built from the schema give such a member, so
    // `allOf: [{ type: 'integer' }, { externalDocs }]` and `allOf: [{ type:
    // 'integer' }], externalDocs` are one header (#605: the flag read the
    // members but the link the schema's own keys alone, so a link written
    // in a member was dropped). The typing member's own keys stay on that
    // member, and a `$ref` member's on its component, as for a field.
    const layer = schema && allOfWrapperLayer(schema);
    const entry: ResponseHeader = {
      name,
      type: { kind: 'primitive', type: 'string' },
      required: header.required ?? false,
      ...serialization,
      description: header.description,
      // The Header Object's flag or its schema layer's — so a deprecated
      // schema that folds onto a live component leaves it on the header; the
      // model or enum a bare `$ref` names keeps its own, as for a field.
      deprecated: header.deprecated === true || layer?.deprecated === true || undefined,
      // The header schema layer's link — a Header Object has none — read from
      // whichever of `schema` and `content` types the header, as the type is.
      ...externalDocsEntry(layer?.externalDocs),
    };
    if (schema) {
      // Named from the lower-cased header name, as a header parameter's inline
      // type is, so the model or enum a header mints keeps its name when the
      // header's case changes; `entry.name` stays as written.
      ctx.deferred.push({
        kind: 'header',
        schema,
        name: folded,
        statusCode,
        operationQualifier: ctx.operationQualifier,
        parentName: site.headerParent,
        componentSchemas: ctx.componentSchemas,
        targets: [entry],
        ...(site.component !== undefined && { componentSite: site.component }),
      });
    }
    result.push(entry);
  }

  return result.length > 0 ? result : undefined;
}

/**
 * Build the prefix (`NotesByIdPinPost`) that names both inline models — the
 * request body (`…Request`) and the response (`…Response`) — of an operation
 * that has no `operationId`, from the only thing that identifies it: its path
 * and method.
 *
 * Every non-parameter segment is PascalCased in order and every parameter
 * segment becomes `By` + PascalCase(param name); then the optional
 * disambiguator and the method are appended. The whole is normalized with
 * toPascalCase so it is a fixed point of that function: responses.ts re-cases
 * the response name in `deriveModelName`, and without this step `POST /a/b`
 * named its body `ABPostRequest` but its response `AbPostResponse`.
 *
 *   GET  /widgets                   → WidgetsGet
 *   POST /notes                     → NotesPost
 *   POST /notes/{id}/pin            → NotesByIdPinPost
 *   GET  /users/{user_id}/sessions  → UsersByUserIdSessionsGet
 *
 * This tells the common path shapes apart (list vs. item, sibling and nested
 * sub-resources) but is not unique by construction: `/foo-bar` and `/foo/bar`,
 * `/notes/by-id` and `/notes/{id}`, `/notes` and `/notes/`, and a custom
 * method beside its slash form, `/pets/{id}:adopt` and `/pets/{id}/adopt`
 * (pathSegments reads the first as `{id}` then `adopt`), all flatten to the
 * same words. `resolvePathModelBaseNames` detects such collisions: the path
 * spelled most plainly keeps the plain name and every other one gets a
 * `disambiguator` derived from its raw path.
 *
 * A single-segment path keeps the name the old first-segment rule produced.
 * The result is deliberately not passed through cleanSchemaName (the old
 * fallback wasn't either): the segments are the resource names as the API
 * spells them.
 */
export function derivePathModelBaseName(path: string, method: HttpMethod, disambiguator = ''): string {
  const segments = pathSegments(path);
  const parts = segments.map((segment) =>
    isParameterSegment(segment) ? 'By' + toPascalCase(segment.replace(/[{}]/g, '')) : toPascalCase(segment),
  );
  const resource = parts.length > 0 ? parts.join('') : 'Unknown';
  // `_` separators guarantee a word boundary on each side of the disambiguator
  // and the method, whatever the resource ends with; splitWords drops them,
  // so the disambiguator is the suffix numberedName gives the resource: a
  // hash that starts with a digit is set off from a resource that ends in one
  // as a number is (`PetsTop10No567B59Get`, never `PetsTop10567B59Get`).
  const hash = numberedName(resource, disambiguator).slice(resource.length);
  return toPascalCase([resource, hash, method].filter(Boolean).join('_'));
}

/** `derivePathModelBaseName` plus the `Request` / `Response` suffix. */
export function derivePathBasedName(
  path: string,
  method: HttpMethod,
  suffix: 'Request' | 'Response',
  disambiguator = '',
): string {
  return derivePathModelBaseName(path, method, disambiguator) + suffix;
}

/**
 * The order the naming passes take operations in where a choice must not
 * depend on document order — the one the numeric pass of
 * disambiguateOperationNames keeps a name in: the shorter API root, then the
 * path by code unit, then the method in HTTP_METHODS order. Orders the
 * claims of resolveReusedOperationIds and the paths of an Operation Object
 * resolveContestedOperationIdStems path-names.
 */
function compareOperationOrder(
  a: { rootLength: number; path: string; method: HttpMethod },
  b: { rootLength: number; path: string; method: HttpMethod },
): number {
  return (
    a.rootLength - b.rootLength ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
    HTTP_METHODS.indexOf(a.method) - HTTP_METHODS.indexOf(b.method)
  );
}

/**
 * What the models of each operation whose `operationId` the document reuses
 * are named from, keyed by `${method} ${path}`. `modelOperationIds` holds
 * the name to read as its `operationId`, or `null` for one that names them
 * from its path, as an operation without an `operationId` does
 * (resolvePathModelBaseNames); an operation not there names them from its
 * own. `sharedWith` holds, for a path that `$ref`s the Operation Object of
 * another, the path whose models it shares. Reused means declared on more
 * than one Operation Object, which OpenAPI forbids — as written, or up to
 * the trailing overload markers (normalizeOperationIdForNaming): `listPets[1]`
 * and `listPets[2]` or `listPets[1][2]` take one name and one stem, so
 * they are one id, reused, exactly as `listPets` declared twice is (#565).
 * Every such operation would otherwise name its models alike
 * (`CreateNoteRequest`), and the merge would keep one body for all of them.
 *
 * Each Operation Object claims the stem (operationIdModelBase) of the name
 * the first of its paths ends up with (planOperations): its `operationId`'s
 * while the operation keeps the name it took from it, and its new name's
 * when the reuse renamed it within its service — `createNote2` names its
 * models `CreateNote2Request` beside `createNote`'s `CreateNoteRequest`.
 * Paths and claims are taken in the order the numeric pass of
 * disambiguateOperationNames keeps a name in — the shorter API root, then
 * the path by code unit, then the method in HTTP_METHODS order
 * (compareOperationOrder) — so the outcome never depends on document
 * order. The stems the document wrote
 * are served first, each granted while no earlier claim and no `operationId`
 * declared on one Operation Object holds it; then the new names, which the
 * parser made, each granted, as a path-derived prefix is, only while no
 * stem held starts with it: a renamed `getNote2` that returns a `request`
 * object would name it `GetNote2ResponseRequest`, the request body of
 * `operationId: getNote2Response`. An operation whose claim is not granted
 * names its models from its path: one that kept the name in another service
 * as well (`createNote` in `Notes` and in `ArchivedNotes`: `/archived-notes`
 * sorts first, so `/notes` sends a `NotesPostRequest`), or one renamed to a
 * name another `operationId` holds. Every other path of the Operation
 * Object reads its one body and shares its models. An `operationId`
 * declared on one Operation Object is not reused, even when two paths
 * `$ref` the Path Item it is on.
 */
function resolveReusedOperationIds(
  paths: Record<string, PathItem>,
  plan: OperationPlan,
): { modelOperationIds: Map<string, string | null>; sharedWith: Map<string, string> } {
  const declaring = new Map<string, Array<{ key: string; path: string; method: HttpMethod; op: OperationObject }>>();
  for (const [path, pathItem] of Object.entries(paths)) {
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!op?.operationId) continue;
      // Ids that strip to one (`listPets[1]`, `listPets[2]`, `listPets[1][2]`)
      // take one name and one stem, so they are one id, reused.
      const id = normalizeOperationIdForNaming(op.operationId);
      const entries = declaring.get(id) ?? [];
      entries.push({ key: `${method} ${path}`, path, method, op });
      declaring.set(id, entries);
    }
  }
  const reused = (entries: Array<{ op: OperationObject }>) => new Set(entries.map(({ op }) => op)).size > 1;
  // Every stem an `operationId` declared on one Operation Object holds.
  const held = new Set(
    [...declaring.values()]
      .filter((entries) => !reused(entries))
      .map(([{ op }]) => operationIdModelBase(op.operationId!)),
  );
  const claims = [...declaring.values()]
    .filter(reused)
    .flat()
    .map((entry) => ({ ...entry, ...plan.operations.get(entry.key)! }))
    .sort(compareOperationOrder);

  // One claim per Operation Object, made by the first of its paths.
  const claimants = new Map<OperationObject, (typeof claims)[number]>();
  const sharedWith = new Map<string, string>();
  for (const claim of claims) {
    const first = claimants.get(claim.op);
    if (first) sharedWith.set(claim.key, first.key);
    else claimants.set(claim.op, claim);
  }

  const modelOperationIds = new Map<string, string | null>();
  for (const { key, op, initialName, name } of claimants.values()) {
    if (name !== initialName) continue;
    const stem = operationIdModelBase(op.operationId!);
    if (held.has(stem)) modelOperationIds.set(key, null);
    held.add(stem);
  }
  for (const { key, initialName, name } of claimants.values()) {
    if (name === initialName) continue;
    const stem = operationIdModelBase(name);
    modelOperationIds.set(key, [...held].some((taken) => taken.startsWith(stem)) ? null : name);
    held.add(stem);
  }
  for (const [key, first] of sharedWith) {
    if (modelOperationIds.has(first)) modelOperationIds.set(key, modelOperationIds.get(first)!);
  }
  return { modelOperationIds, sharedWith };
}

/**
 * Settle every stem (operationIdModelBase) more than one Operation Object
 * would name its models from, so that no two operations' bodies share a
 * model (#627). Two distinct `operationId`s can clean to one stem:
 * `createPet` beside `create_pet` or `CreatePet` (each PascalCases to
 * `CreatePet`) or beside `createPetController` (`Controller` is a backend
 * word cleanSchemaName strips), `listNotes` beside `listNotesByExternalId`
 * (`ByExternalId` is a marker it strips), `Notes_List` beside `Note_List`
 * (the leading word is singularized). Every model the stem names —
 * `CreatePetRequest`, `CreatePetResponse`, `CreatePetError404`, a list's
 * `CreatePetItem`, the nested models and envelope companions under them and
 * the enums the bodies mint — was minted once per operation, and the merge
 * kept the first definition for both, so one operation was typed with
 * fields it does not take, and which one followed the order of the paths.
 *
 * Of the Operation Objects that contest a stem, the one the cleaning moved
 * least keeps the stem and the plain names, and every other one names its
 * models from its path (`PetDraftsPostRequest`), exactly as a reused id's
 * later operation does (resolveReusedOperationIds). An id the cleaning
 * stripped a marker or a backend word from (`listNotesByExternalId`,
 * `createPetController`) never keeps a contested stem. Among the rest, one
 * whose PascalCase form — read with the overload markers at its end
 * stripped (normalizeOperationIdForNaming) — is the stem as written
 * (`createPet`, `create_pet` and `CreatePet` alike for `CreatePet`;
 * `list_notes` or `ListNotes` for `ListNotes`) outranks one whose leading
 * word was only singularized (`Notes_List`, `NotesList` to `NoteList`), so
 * `Note_List` keeps `NoteList` beside `Notes_List`, and `Notes_List` keeps
 * it beside `Notes_ListByExternalId`. A tie — ids that differ in case or
 * separators alone, `createPet` beside `create_pet` or `CreatePet` — goes
 * to the one written in camelCase (the id is its own PascalCase form with
 * the first letter lowered) when there is exactly one, and to none when
 * there is none (`create_pet` beside `CreatePet`); two cannot be, since one
 * id as written names the models of one Operation Object once the reuse
 * pass has run. So adding `create_pet` beside `createPet`, or
 * `list_notes_by_external_id` beside `list_notes`, adds models and renames
 * none of the existing operation's, whatever the order of the paths and
 * whatever case the document writes its ids in: the outcome depends on the
 * document's `operationId`s alone. Whether the contested bodies agree in
 * shape takes no part, so that a change to one body never renames its model.
 *
 * Read off the `operationId` each operation's models are named from
 * (`modelOperationIds`: the one the reuse of its own left it, or its own),
 * with a path that shares another's Operation Object (`sharedWith`) and a
 * second path onto one Path Item both reading as the one Operation Object
 * they are, so an `operationId` declared once holds its stem alone however
 * many paths reach it. An Operation Object that loses its stem names its
 * models from the first of its paths in the order the reuse pass takes
 * claims in (compareOperationOrder), and every other path of it shares
 * them. Written into `modelOperationIds` (`null`: path-named) and
 * `sharedWith`, which every later pass reads.
 */
function resolveContestedOperationIdStems(
  paths: Record<string, PathItem>,
  plan: OperationPlan,
  modelOperationIds: Map<string, string | null>,
  sharedWith: Map<string, string>,
): void {
  /** One path's operation: its plan key, and what orders it among the paths of its Operation Object. */
  interface Site {
    key: string;
    path: string;
    method: HttpMethod;
    rootLength: number;
  }
  /** An Operation Object whose models a stem would name: the id they are read from, its PascalCase form, and the paths that reach it. */
  interface Holder {
    id: string;
    pascal: string;
    sites: Site[];
  }
  const holders = new Map<string, Map<OperationObject, Holder>>();
  for (const [path, pathItem] of Object.entries(paths)) {
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!op) continue;
      const key = `${method} ${path}`;
      if (sharedWith.has(key)) continue;
      const operationId = modelOperationIds.has(key) ? modelOperationIds.get(key) : op.operationId;
      if (!operationId) continue;
      const stem = operationIdModelBase(operationId);
      const ops = holders.get(stem) ?? new Map<OperationObject, Holder>();
      const id = normalizeOperationIdForNaming(operationId);
      const holder = ops.get(op) ?? { id, pascal: toPascalCase(id), sites: [] };
      holder.sites.push({ key, path, method, rootLength: plan.operations.get(key)!.rootLength });
      ops.set(op, holder);
      holders.set(stem, ops);
    }
  }
  /** How far the cleaning moved an id from its stem: not at all, its leading word singularized, or a marker or backend word stripped. */
  const distance = ({ pascal }: Holder, stem: string) =>
    pascal === stem ? 0 : singularizeLeadingWord(pascal) === stem ? 1 : 2;
  /** Whether an id is written in camelCase: its own PascalCase form with the first letter lowered. */
  const camelCased = ({ id, pascal }: Holder) => id === pascal.charAt(0).toLowerCase() + pascal.slice(1);
  for (const [stem, ops] of holders) {
    if (ops.size < 2) continue;
    const least = Math.min(...[...ops.values()].map((holder) => distance(holder, stem)));
    const nearest = least < 2 ? [...ops.values()].filter((holder) => distance(holder, stem) === least) : [];
    const camel = nearest.filter(camelCased);
    const keeper = nearest.length === 1 ? nearest[0] : camel.length === 1 ? camel[0] : undefined;
    for (const holder of ops.values()) {
      if (holder === keeper) continue;
      const [first, ...rest] = holder.sites.sort(compareOperationOrder);
      modelOperationIds.set(first.key, null);
      for (const { key } of rest) {
        modelOperationIds.set(key, null);
        sharedWith.set(key, first.key);
      }
    }
  }
}

/**
 * Decide the path-derived model prefix of every operation that names its
 * models from its path — one without an `operationId`, or one whose
 * `operationId` the document reuses and leaves it none
 * (resolveReusedOperationIds) — keyed by `${method} ${path}`.
 * A path that shares another's Operation Object (`sharedWith`) takes no part:
 * it names its models as that path does.
 *
 * A prefix collides when two distinct raw paths with the same method flatten
 * to it (see derivePathModelBaseName), or when a reserved name starts with
 * it. The reserved names are every resolved component model name and, for
 * every operation that names its models from an `operationId`, their stem
 * (operationIdModelBase). A prefix is the stem of several emitted names —
 * `…Request`, `…Response`, a list's `…Item`, nested inline models such as
 * `…ResponseOwner`, envelope companions such as `…ListMetadata` — so the
 * check is on the stem, not on an enumeration of suffixes: an unnamed
 * `GET /audit/events` must not overwrite `components/schemas/AuditEventsGetItem`
 * any more than an unnamed `POST /audit/events` may overwrite the models of
 * a `POST /legacy-audit` whose operationId is `auditEventsPost`. A prefix
 * that extends such a stem is the one case the stem check does not reach:
 * `GET /create/pet/response/drafts` beside `createPet` flattens to
 * `CreatePetResponseDraftsGet`, and its `…Response` is exactly the name of
 * a `drafts_get_response` object nested in `createPet`'s response
 * (`CreatePetResponseDraftsGetResponse`), which starts with the stem rather
 * than the other way round; the later merge would keep one shape for both.
 * So when any prefix extends an operation's stem, every name the operations'
 * inline request and success bodies mint — nested models included — is
 * reserved too (`operationBodyNames`, see operationBodyModelNames), and
 * read only then, since the reading rehearses every body. Reserved names
 * never change.
 *
 * This is deliberately a superset: a component named `AuditEventsGetter`, or
 * an operationId `auditEventsGetSummary`, also pushes `GET /audit/events`
 * onto a hashed name although no emitted name would coincide. Determinism
 * and never sharing a name wrongly matter more than the rare extra hash, and
 * the reservation is unconditional — an inline body is never merged into a
 * same-named component even when the shapes agree — so the rule stays
 * simple and order-free. Every name derived from a path-based prefix uses it
 * verbatim (body `oneOf` variants included; see deriveOneOfVariantName), and
 * as a second line of defence the check also runs on the cleaned spellings
 * of the prefix (see prefixSpellings), so `GET /notes` yields to a component
 * `NoteGetItem` although its own item model is `NotesGetItem`. Names that
 * embed the prefix behind a const value — a body `oneOf` variant pinning
 * `kind: email` is `EmailTagsPostRequest`, a nested variant
 * `<Const><Parent><Field>` — are checked too, with each const the operation
 * can mint prepended to every spelling (see collectOperationConstPrefixes);
 * the hash then lands inside those names as well (`EmailTags151Dd5PostRequest`).
 *
 * These names are types SDK users read and import, so a collision costs the
 * plain name only where it must. Within a group of paths that flatten to one
 * prefix, the path spelled most plainly (see pathDeviation: no trailing
 * slash, `{id}` rather than a literal `by-id`) is canonical and keeps the
 * plain prefix; every other path gets a six-character disambiguator, the
 * start of the SHA-1 of its raw path, inserted before the method
 * (`POST /foo-bar` next to `POST /foo/bar` → `FooBar546F12Post`). When two
 * paths tie for plainest, or the prefix is reserved, nobody is canonical and
 * every path in the group is disambiguated. The outcome depends only on the
 * document's paths, operationIds and component names, never on their order,
 * and a path that stops colliding returns to its plain name.
 */
function resolvePathModelBaseNames(
  paths: Record<string, PathItem>,
  componentModels?: Model[],
  componentRequestBodies?: Record<string, Record<string, unknown>>,
  componentResponseNaming: ReadonlyMap<string, ComponentResponseNaming> = new Map(),
  modelOperationIds: ReadonlyMap<string, string | null> = new Map(),
  sharedWith: ReadonlyMap<string, string> = new Map(),
  /** Every name the operations' inline request and success bodies mint (operationBodyModelNames), read only when a prefix extends an operation's stem. */
  operationBodyNames: () => readonly string[] = () => [],
): Map<string, string> {
  const candidates: Array<{ key: string; path: string; method: HttpMethod; plain: string }> = [];
  const rawPathsByPlainName = new Map<string, Set<string>>();
  const constPrefixesByPlainName = new Map<string, Set<string>>();
  const reservedNames = new Set<string>();
  /** The stem of every operation that names its models from an `operationId`, which a prefix may extend. */
  const operationStems = new Set<string>();

  for (const model of componentModels ?? []) {
    reservedNames.add(model.name);
  }
  // A shared response names its inline body after the component, not the
  // operation (see componentResponseModelName), so its stem is reserved like
  // an operationId's — and so is every name that body mints, the model and
  // everything nested under it (`OwnerCardResponseAddressGetResponse` for an
  // `address_get_response` object in `OwnerCard`): a path stem that merely
  // extends the component's (`GET /owner/card/response/address` →
  // `OwnerCardResponseAddressGet`) starts with none of the stems above, yet
  // its `…Response` is exactly such a nested name, and the later merge would
  // keep one shape for both. The names are the ones
  // `resolveComponentResponseModelNames` read with the extractor the
  // operation will use, under the same context name, so they agree by
  // construction.
  for (const [componentName, naming] of componentResponseNaming) {
    reservedNames.add(componentResponseModelBase(componentName));
    reservedNames.add(naming.name);
    for (const name of naming.minted) reservedNames.add(name);
  }

  for (const [path, pathItem] of Object.entries(paths)) {
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!op) continue;
      const key = `${method} ${path}`;
      if (sharedWith.has(key)) continue;
      const modelOperationId = modelOperationIds.has(key) ? modelOperationIds.get(key) : op.operationId;
      if (modelOperationId) {
        const stem = operationIdModelBase(modelOperationId);
        reservedNames.add(stem);
        operationStems.add(stem);
        continue;
      }
      const plain = derivePathModelBaseName(path, method);
      candidates.push({ key, path, method, plain });
      const rawPaths = rawPathsByPlainName.get(plain) ?? new Set<string>();
      rawPaths.add(path);
      rawPathsByPlainName.set(plain, rawPaths);
      const constPrefixes = constPrefixesByPlainName.get(plain) ?? new Set<string>();
      for (const prefix of collectOperationConstPrefixes(
        op,
        componentRequestBodies,
        operationLabel(op, path, method),
      )) {
        constPrefixes.add(prefix);
      }
      constPrefixesByPlainName.set(plain, constPrefixes);
    }
  }

  // Every stem a name minted from each prefix can start with: the prefix in
  // each of its cleaned spellings, and each const value the operation can
  // prepend to it (`EmailTagsPostRequest` is `Email` + `TagsPost…`).
  const stemsByPlainName = new Map(
    [...rawPathsByPlainName.keys()].map((plain) => {
      const spellings = prefixSpellings(plain);
      const constPrefixes = ['', ...(constPrefixesByPlainName.get(plain) ?? [])];
      return [plain, constPrefixes.flatMap((constPrefix) => spellings.map((spelling) => constPrefix + spelling))];
    }),
  );
  // A prefix that extends an operation's stem (`CreatePetResponseDraftsGet`
  // beside `createPet`) can mint a name that operation's bodies nest
  // (`CreatePetResponseDraftsGetResponse`), which the stem check below does
  // not reach, so the names the bodies mint are reserved as well — read
  // only now, since the reading rehearses every body.
  const extendsOperationStem = (stem: string) =>
    [...operationStems].some((held) => stem.length > held.length && stem.startsWith(held));
  if ([...stemsByPlainName.values()].some((stems) => stems.some(extendsOperationStem))) {
    for (const name of operationBodyNames()) reservedNames.add(name);
  }

  const reservedList = [...reservedNames];
  const canonicalByPlainName = new Map<string, string | undefined>();
  for (const [plain, rawPaths] of rawPathsByPlainName) {
    const stems = stemsByPlainName.get(plain)!;
    const reserved = stems.some((stem) => reservedList.some((name) => name.startsWith(stem)));
    canonicalByPlainName.set(plain, reserved ? undefined : canonicalPath(rawPaths));
  }

  const resolved = new Map<string, string>();
  for (const { key, path, method, plain } of candidates) {
    const keepsPlainName = canonicalByPlainName.get(plain) === path;
    resolved.set(key, keepsPlainName ? plain : derivePathModelBaseName(path, method, pathDisambiguator(path)));
  }
  return resolved;
}

/**
 * The one path in a group that is spelled most plainly by pathDeviation, or
 * undefined when two or more tie for it, so the choice never depends on the
 * order the paths were written in.
 */
function canonicalPath(rawPaths: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestScore: PathDeviation | undefined;
  let tied = false;
  for (const path of rawPaths) {
    const score = pathDeviation(path);
    const cmp = bestScore ? compareDeviation(score, bestScore) : -1;
    if (cmp < 0) {
      best = path;
      bestScore = score;
      tied = false;
    } else if (cmp === 0) {
      tied = true;
    }
  }
  return tied ? undefined : best;
}

/** See pathDeviation. */
type PathDeviation = [trailingSlash: number, customMethods: number, irregularSegments: number];

/**
 * How far a raw path's spelling is from the plain prefix it flattens to:
 * `[trailing slash, custom methods written after a colon, literal segments
 * with any character outside a-z0-9]`, compared lexicographically. `/notes`
 * scores [0, 0, 0] and `/notes/` [1, 0, 0]; `/notes/{id}` scores [0, 0, 0]
 * and `/notes/by-id` [0, 0, 1]. A custom method is counted on its own rather
 * than as an irregular segment, so the slash form wins whatever the verb's
 * spelling: `/pets/{id}:adopt` scores [0, 1, 0] against `/pets/{id}/adopt`
 * at [0, 0, 0], and `/pets/{id}:batchAdopt` [0, 1, 1] against
 * `/pets/{id}/batchAdopt` at [0, 0, 1]. A parameter segment is never
 * irregular, whatever follows its braces, so a path without a colon scores
 * as it did before custom methods were read: `/tags/{tag}.json` and
 * `/tags/{tag}/json` still tie. A segment kept whole for its several colons
 * is a literal even when a parameter opens it (isParameterSegment), so
 * `/pets/{id}:adopt:now` scores [0, 0, 1].
 */
function pathDeviation(rawPath: string): PathDeviation {
  const trailingSlash = rawPath.length > 1 && rawPath.endsWith('/') ? 1 : 0;
  const segments = readPath(rawPath);
  const customMethods = segments.filter((segment) => segment.customMethod).length;
  const irregularSegments = segments.filter(
    (segment) => !isParameterSegment(segment.text) && /[^a-z0-9]/.test(segment.text),
  ).length;
  return [trailingSlash, customMethods, irregularSegments];
}

function compareDeviation(a: PathDeviation, b: PathDeviation): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The first six hex characters of the SHA-1 of a raw path. */
function pathDisambiguator(rawPath: string): string {
  return createHash('sha1').update(rawPath).digest('hex').slice(0, 6);
}

/**
 * The spellings a path-based prefix could take if a name derived from it were
 * run through one of the parser's cleaning steps: the prefix itself (every
 * path-derived name uses it verbatim), cleanSchemaName's form (lead-word
 * singularization plus backend and ListItem-marker stripping),
 * resolveSchemaName's form (the same plus the project's schemaNameTransform),
 * and stripListItemMarkers alone, which nested-model and inline-enum
 * qualification apply to a parent name. Reserving by every spelling is the
 * second line of defence behind "use the base verbatim": a cleaning step added
 * later cannot let a derived name slip past the reservation. Empty spellings
 * are dropped so a degenerate prefix cannot match every reserved name.
 */
function prefixSpellings(prefix: string): string[] {
  const spellings = [prefix, cleanSchemaName(prefix), resolveSchemaName(prefix), stripListItemMarkers(prefix)];
  return [...new Set(spellings)].filter((spelling) => spelling.length > 0);
}

/**
 * The PascalCase const values an operationId-less operation can prepend to a
 * name minted from its prefix, read from the schemas its request body and 2xx
 * responses declare inline. A body `oneOf` variant pinning `kind: email`
 * yields `EmailTagsPostRequest` (deriveOneOfVariantName); a nested
 * `oneOf`/`anyOf` object variant yields `<Const><Parent><Field>`
 * (nameOneOfVariant, nameVariantModel). Every string const or enum of one
 * string — beside any `null` it names (#678) — of every inline object
 * variant is collected (`constStringOf`: as
 * written, or behind a nullable wrapper or an `allOf` read as one member,
 * as the naming reads it; #607), top level and nested — a
 * superset of whichever property each of those picks as the discriminator, so
 * the reservation can never be narrower than the naming. `$ref` targets are
 * components with names of their own and are not followed. A request body
 * `$ref` that cannot be resolved is left for buildOperation to report.
 *
 * Names that do not embed the prefix at all — a response `oneOf` variant
 * named from its bare const (`Email`, see deriveModelName in responses.ts)
 * or a `title`-mapped variant — are outside what a disambiguator can
 * separate and are not reserved here.
 */
function collectOperationConstPrefixes(
  op: OperationObject,
  componentRequestBodies: Record<string, Record<string, unknown>> | undefined,
  opLabel: string,
): Set<string> {
  const prefixes = new Set<string>();
  const body = resolveRequestBodyRef(op.requestBody, componentRequestBodies, opLabel, 'override', 'silent');
  collectConstPrefixes(selectRequestBodyContent(body)?.schema, prefixes, 0);
  for (const [statusCode, response] of Object.entries(op.responses ?? {})) {
    // Only a key `extractResponses` reads as a 2xx status code: a range, a
    // fallback or a key OpenAPI does not define reserves nothing.
    const responseKey = classifyResponseKey(statusCode);
    if (responseKey.kind !== 'status' || responseKey.code < 200 || responseKey.code >= 300) continue;
    // An entry that is not an object reserves nothing; the operation warns
    // about it once when it reads it (#617).
    if (!isResponseEntry(response)) continue;
    // A Reference Object is not followed, and nothing beside its `$ref` is
    // read (#562): a `$ref` into `components/responses` names its inline
    // body after the component, so the consts it pins never prefix a
    // path-derived name, and a ref nothing answers gives the operation no
    // body at all — not the `content` written beside it either.
    if ('$ref' in response) continue;
    for (const media of Object.values(mediaTypesOf<{ schema?: SchemaObject }>(response.content) ?? {})) {
      collectConstPrefixes(media?.schema, prefixes, 0);
    }
  }
  return prefixes;
}

function collectConstPrefixes(schema: SchemaObject | undefined, out: Set<string>, depth: number): void {
  if (!schema || schema.$ref || depth > 16) return;
  for (const variants of [schema.oneOf, schema.anyOf]) {
    for (const variant of variants ?? []) {
      if (variant.$ref || !variant.properties) continue;
      for (const property of Object.values(variant.properties)) {
        const value = constStringOf(property);
        const prefix = value === null ? '' : toPascalCase(value);
        if (prefix) out.add(prefix);
      }
    }
  }
  const children: Array<SchemaObject | undefined> = [
    ...(schema.oneOf ?? []),
    ...(schema.anyOf ?? []),
    ...(schema.allOf ?? []),
    schema.items,
    ...(Array.isArray(schema.prefixItems) ? schema.prefixItems : []),
    ...Object.values(schema.properties ?? {}),
    typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined,
  ];
  for (const child of children) {
    collectConstPrefixes(child, out, depth + 1);
  }
}

/**
 * A property's pinned string value, read as the naming reads an inline
 * variant's own property (`pinnedDeclarationValue` without the component
 * map, the reading `getConstPropertyValue` makes): a string `const` or an
 * `enum` of one string, a `null` named beside it set aside (`kind: { enum:
 * ['email', null] }`; #678), written on the property or behind a nullable
 * wrapper or an `allOf` read as one member (`kind: { allOf: [{ const:
 * 'email' }] }`; #607), so the reservation reads every const the naming
 * reads. A `$ref` on the property is followed by neither.
 */
function constStringOf(property: SchemaObject | undefined): string | null {
  return property ? pinnedDeclarationValue(property) : null;
}

function deriveResponseName(op: OperationObject | undefined, pathModelBaseName: string): string {
  if (op?.operationId) {
    return operationIdModelName(op.operationId, 'Response');
  }
  return pathModelBaseName + 'Response';
}

/**
 * Element type of the array an overridden `dataPath` names in one response
 * body. The IR answers first — the detected data array itself, an envelope
 * companion's field (companion models included, so the parser's own item
 * model is reused and follows any later renaming), or the response model's
 * fields, through the models a component's fields mint too (`result.items`
 * through a `result` two `allOf` members of `PetPage` conjoin yields the
 * items `PetPageResult` holds), the walk starting where `dataPathWalkStart`
 * says. A walk that crosses a reference `resolveSchemaPointers` has yet to
 * settle — the response written as a `$ref` deeper into a component
 * (`#/components/schemas/Holder/properties/result`), or a field on the way
 * written so — answers nothing yet: the model the pointed schema's items
 * are built as exists, and reading the document now would mint a copy of
 * it (`ListOwnersItem` beside `HolderResultItem`; #608), so the item type
 * is a placeholder the settle decides from the settled types
 * (`settleDeferredDataPathItemType`) — unless the path goes on through the
 * variants of a union to more than one array (`dataPathForks`): each
 * variant's model types inline items under a name of its own, so the
 * document answers now, under the path-derived name, as it does for such a
 * union the IR already holds (#556), and a `$ref` or primitive the variants
 * share is the one type the settle would find; variants that all hold one
 * pointer land on one array and are settled like any other path. The
 * document (`schema`, classified under
 * `contextName`) answers otherwise only when the path crosses a model the
 * parser has not materialized, minting inline items under a path-derived
 * name.
 */
function resolveOverrideItemType(
  result: ResponseExtractionResult,
  schema: SchemaObject,
  contextName: string,
  dataPath: string,
  componentModels: Model[],
  componentSchemas?: Record<string, SchemaObject>,
  settle?: ItemSettlement,
): { itemType: TypeRef; inlineModels: Model[] } | undefined {
  if (dataPath === result.dataPath && result.itemType) return { itemType: result.itemType, inlineModels: [] };

  const pool = [
    ...result.inlineModels,
    ...(result.envelopeCompanions ?? []).flatMap((companion) => companion.models),
    ...componentModels,
  ];
  const start = dataPathWalkStart(result.response, result.envelopeFields, dataPath);
  const walked = start && walkDataPathItemType(start.root, start.path, pool);
  if (walked && 'itemType' in walked) return { itemType: walked.itemType, inlineModels: [] };
  if (walked?.pending && !dataPathForks(schema, dataPath, componentSchemas)) {
    return { itemType: deferDataPathItemType(), inlineModels: [] };
  }

  return resolveDataPathFromSchema(schema, dataPath, contextName, componentSchemas, settle);
}

/** What the explicit pagination override asks of response extraction. */
interface PaginationExtractionOptions {
  /**
   * Nothing pages the operation — `strategy: 'none'`, or no query parameter
   * drives an iterator and no override names one: keep a list envelope as a
   * plain response model instead of unwrapping it.
   */
  disabled?: boolean;
  /** An explicit `dataPath` to resolve to the element type of the array it names. */
  dataPath?: string;
  /**
   * An explicit `endOfIteration` to check against the primary response
   * (`decidePaginationOverride`): its path must land on a field whose type
   * fits its kind, or the override is unusable.
   */
  endOfIteration?: PaginationEndOfIteration;
  /**
   * Component models and the models their fields mint (a nested object, an
   * `allOf` merge, array items), so the IR walk can follow a `$ref`
   * wrapper's fields into the models the parser already built for them.
   */
  componentModels?: Model[];
  /**
   * The override is the only source of an iterator: no query parameter
   * yields one. A body its `dataPath` reaches no array in, or its
   * `endOfIteration` resolves in to no field of the fitting type, is then
   * kept as a plain response model too, since the override will be dropped
   * (`buildOperation` warns) and nothing else pages the body. For the
   * primary body that is exactly the case in which the override is dropped;
   * a secondary 2xx body that cannot satisfy it is kept the same way.
   */
  overrideOnly?: boolean;
}

/** Whether the pagination override applies to the operation's responses, decided once against the primary body. */
interface PaginationOverrideDecision {
  /**
   * The override applies: its `dataPath` is handed to classification in
   * every success body it reaches an array in, and its stop field is the
   * iterator's.
   */
  usable: boolean;
  /** Why it does not — the text `buildOperation` warns with; unset when it does. */
  problem?: string;
}

/** One 2xx or 3xx entry, with the body `primaryBodySchema` picks from a 2xx (`{}` for a 3xx, which never types one). */
interface SuccessEntry {
  code: number;
  pick: ReturnType<typeof primaryBodySchema>;
}

/**
 * The primary response among the 2xx and 3xx entries — the one
 * `Operation.response` describes and the pagination override is decided
 * against — chosen by one rule, before any body is classified, so the two
 * never diverge: the lowest 2xx whose body is typed (`bodyIsTyped`), else
 * the lowest declared code (an untyped 2xx, or a 3xx when there is no 2xx).
 * `undefined` when no 2xx or 3xx is declared.
 */
function primaryResponseEntry(
  entries: readonly SuccessEntry[],
  componentSchemas?: Record<string, SchemaObject>,
): SuccessEntry | undefined {
  const sorted = [...entries].sort((a, b) => a.code - b.code);
  return sorted.find((entry) => entry.code < 300 && bodyIsTyped(entry.pick, componentSchemas)) ?? sorted[0];
}

/**
 * Whether a 2xx body will type as anything but `unknown` once classified: a
 * media type typed without a schema (binary, text), or a schema
 * classification types as something — asked of classification's own
 * reading of the body (`bodyTypesAsUnknown`: the same `$ref`, fold,
 * envelope, wrapper and `extractDirectResource` dispatch, ending on
 * `typesAsUnknown` where classification ends on `schemaToTypeRef`), before
 * any body is typed and without the warnings typing issues, so a body is
 * `unknown` after classification exactly when this says so before it.
 */
function bodyIsTyped(
  pick: ReturnType<typeof primaryBodySchema>,
  componentSchemas?: Record<string, SchemaObject>,
): boolean {
  return pick.type !== undefined || (pick.schema !== undefined && !bodyTypesAsUnknown(pick.schema, componentSchemas));
}

/**
 * Accept or reject the override against the primary response, once, before any
 * success body is classified — the one check for the fields that depend on
 * the response, in the order `buildOperation` reports them: a `dataPath`
 * must reach an array in that body — in every variant of a union on the
 * way, and the same array in each (`dataPathProblem`, the walk that later
 * types the items, `resolveDataPathFromSchema`) — then an `endOfIteration`
 * must resolve in it to a field of the fitting type
 * (`bodyEndOfIterationProblem`). An override
 * that sets neither asks nothing of the response and is usable; its
 * parameters were checked before the response was read
 * (`resolveOverrideParams`). No primary response (no `responses`, no 2xx or
 * 3xx), a primary without a body (a 204, or a 3xx when no 2xx is
 * declared) and a primary whose schema describes nothing resolve nothing,
 * so an override that sets either field is rejected against them.
 */
function decidePaginationOverride(
  pagination: PaginationExtractionOptions,
  primary: SuccessEntry | undefined,
  componentSchemas?: Record<string, SchemaObject>,
): PaginationOverrideDecision {
  if (pagination.dataPath !== undefined) {
    const problem = dataPathProblem(primary?.pick.schema, pagination.dataPath, componentSchemas);
    if (problem !== undefined) return { usable: false, problem };
  }
  if (pagination.endOfIteration !== undefined) {
    const problem = bodyEndOfIterationProblem(pagination.endOfIteration, primary?.pick.schema, componentSchemas);
    if (problem !== undefined) return { usable: false, problem };
  }
  return { usable: true };
}

/**
 * The `components/responses` entry a response is written as a `$ref` to, or
 * undefined for an inline response. Only the outermost ref counts: it is the
 * name the operation uses, and the name a chain resolves through
 * (`resolveResponseRef`) stays the component's own business. The pointer is
 * matched whole and JSON Pointer escapes (RFC 6901 §4) undone, exactly as the
 * resolver does, so the name agrees with what it resolved.
 */
function componentResponseNameOf(resp: ResponseObject | ReferenceObject): string | undefined {
  if (!('$ref' in resp) || typeof resp.$ref !== 'string') return undefined;
  const match = /^#\/components\/responses\/(.+)$/.exec(resp.$ref);
  return match?.[1].replace(/~1/g, '/').replace(/~0/g, '~');
}

/**
 * The model name a response's inline body is shared under when the response
 * is written as a `$ref` into `components/responses`: the name
 * `resolveComponentResponseModelNames` settled on for the component, or
 * `componentResponseModelName` when no map was built. Undefined for a
 * response written inline, and for a ref no component answers — the
 * operation then names the body as it names an inline one, and the resolver
 * has already warned about the ref. The one answer for every place a
 * response can be written (workos/oagen#301): an explicit status code,
 * success or error, `default` and a `1XX`–`5XX` range read it alike, so a
 * component returned at a 404 by one operation and as `default` by another
 * names one model.
 */
function sharedResponseModelName(
  resp: ResponseObject | ReferenceObject,
  ctx: ResponseTypingContext,
): string | undefined {
  const componentName = componentResponseNameOf(resp);
  if (componentName === undefined) return undefined;
  return ctx.componentResponseModelNames
    ? ctx.componentResponseModelNames.get(componentName)
    : componentResponseModelName(componentName);
}

/**
 * `<Component>Response`: the inline body of a response declared once under
 * `components/responses` and referenced from each operation that returns it.
 * It is named after the component, not the operation, so every referrer
 * shares one model (`PetFound` → `PetFoundResponse`) instead of minting a
 * `<Op>Response` copy each; the suffix is not doubled when the component is
 * already named `…Response`. Cleaned like an operationId-derived name, so
 * the stem (`componentResponseModelBase`) prefixes everything derived from
 * it — a list's `<Component>Item`, nested `<Component>Response…` models,
 * and the component's secondary bodies and headers
 * (`<Component><MediaType>Response`, `<Component><Header>`; see
 * `responseModelSite`).
 */
function componentResponseModelName(componentName: string): string {
  const base = toPascalCase(componentName);
  return cleanSchemaName(base.endsWith('Response') ? base : base + 'Response');
}

/** What a component response's inline body is named, and every model name it mints under that name. */
interface ComponentResponseNaming {
  name: string;
  /** The root model and everything nested under it, envelope companions included; empty for a body without a schema. */
  minted: readonly string[];
}

/**
 * The model name each component response's inline body is shared under,
 * decided once for the document: `componentResponseModelName`, stepped to the
 * first numbered form (`OwnerCardResponse2`, `…3`) under which neither it nor
 * any model the body mints — a nested object (`OwnerCardResponse2Detail`),
 * array items, union variants, envelope companions — is a name a component
 * schema (or a model a component field mints), an operation's own inline
 * success body (`operationBodyModelNames`) or an earlier component response
 * already owns: `OwnerCard` beside a schema `OwnerCardResponse`, or beside a
 * schema `OwnerCardResponse2Detail`, or beside an operation `ownerCard` whose
 * inline 200 is `OwnerCardResponse`, or beside a component response
 * `OwnerCardResponse`. A shared name of another shape would otherwise be
 * folded by the later merge, which compares field names, onto a model with
 * other field types, silently; and naming such a body per operation instead
 * would hand two shared bodies of one operation (`OwnerCard` at 200,
 * `NewOwner` at 201) the same `<Op>Response`. The names are read with the
 * extractor the operation will use, under the candidate name and under
 * every reading an operation can give the body — a list envelope unwrapped
 * for an iterator (`NotePageItem`) or kept as the wire shape
 * (`NotePageResponse`, `NotePageResponseData`), since which one an
 * operation takes (`iteratorSource`) is known only when it is read and two
 * operations returning the same body can differ — so the whole body moves
 * together and the reference and the models agree by
 * construction; a chain of refs is followed to the body silently, since the
 * operation declaring the ref reports a bad one when it reads it. A clash the
 * stem does not reach — a titled variant, named the same under any stem —
 * stops the stepping, and the merge passes settle it as for any operation
 * body. A component already named like its derived name
 * (`OwnerCardResponse` → `OwnerCardResponse`) keeps it ahead of one that
 * only derives it; the rest are decided in document order, so the outcome
 * never depends on which operation is read first. Every component ends up in
 * the map, so every operation that returns it shares the one model — one
 * no operation returns too (`OwnerCard` steps to `OwnerCardResponse2` beside
 * an `OwnerCardResponse` nothing returns), its names read off its body as
 * any other's. So the body this reads (`componentResponseBodySchema`) is a
 * root of the contested-title walk whether or not an operation returns the
 * component (`markContestedTitles`): the names are read under the titles as
 * they are decided, never under ones no pass has compared.
 */
function resolveComponentResponseModelNames(
  componentResponses: Record<string, Record<string, unknown>> | undefined,
  takenModels: readonly Model[],
  componentSchemas?: Record<string, SchemaObject>,
  operationBodyNames: readonly string[] = [],
): ReadonlyMap<string, ComponentResponseNaming> {
  const taken = new Set([...takenModels.map((model) => model.name), ...operationBodyNames]);
  const componentNames = Object.keys(componentResponses ?? {});
  const exact = componentNames.filter((name) => componentResponseModelName(name) === name);
  const ordered = [...exact, ...componentNames.filter((name) => !exact.includes(name))];
  const names = new Map<string, ComponentResponseNaming>();
  for (const componentName of ordered) {
    const schema = componentResponseBodySchema(componentName, componentResponses ?? {});
    const mintedUnder = (name: string): string[] => (schema ? bodyModelNames(schema, name, componentSchemas) : []);
    const base = componentResponseModelName(componentName);
    let name = base;
    let minted = mintedUnder(name);
    let previous: string[] | undefined;
    // Unbounded on purpose: `taken` is finite and every step is a new
    // numbered stem, so a free one is always reached; only a clash the stem
    // does not reach (`stuck`) ends the search without one.
    for (let n = 2; ; n++) {
      const clashing = [name, ...minted].filter((candidate) => taken.has(candidate));
      if (clashing.length === 0) break;
      const stuck =
        previous !== undefined && clashing.length === previous.length && clashing.every((c) => previous!.includes(c));
      if (stuck) break;
      previous = clashing;
      name = numberedName(base, n);
      minted = mintedUnder(name);
    }
    taken.add(name);
    for (const minted_ of minted) taken.add(minted_);
    names.set(componentName, { name, minted });
  }
  return names;
}

/**
 * Every model name an operation named from an `operationId` mints for its own
 * inline request and success bodies — the request body's `<Op>Request` and
 * everything under it, the primary response's `<Op>Response` and everything
 * under it, and each later status code's under the stem it moves to
 * (`<Op>Response201`, `stepSecondaryBody`), under every reading
 * (`bodyModelNames`) — the `operationId` being the one its models are named
 * by (`modelOperationIds`). A component response's body steps past these
 * names (`resolveComponentResponseModelNames`), so `card`'s inline 200 keeps
 * `CardResponse` and the body of a component `Card` is `CardResponse2`,
 * whatever the order of the paths (workos/oagen#424), while `card`'s inline
 * 201 beside another primary takes `CardResponse201` and nothing from the
 * component; and so does a path-derived prefix that extends an operation's
 * stem (`resolvePathModelBaseNames`), so `GET /create/pet/response/drafts`
 * beside `createPet` never names its response after the `drafts_get_response`
 * object nested in `createPet`'s (#627). The names are read as the
 * operation will settle them: an array body's items are settled against a
 * copy of the registry as it is seeded before any operation is read
 * (`typeInlineItems`), so beside a schema `CardItem` the items of `card`'s
 * inline array are reserved as `CardResponseItem`, the name the operation
 * takes, and a component `Card` whose body nests an `item` steps to
 * `CardResponse2` (`CardResponse2Item`) instead of minting a second
 * `CardResponseItem` of another shape. The primary is chosen by the rule
 * `extractResponses` chooses it by (`primaryResponseEntry`), a `$ref` among
 * the entries resolved to read it, and the request body by the rule
 * `extractRequestBody` picks its content by (`selectRequestBodyContent`), a
 * `$ref` into `components/requestBodies` resolved to read it, and typed
 * exactly as the operation will type it (`typePickedRequestBody`): an array
 * body's items are `<Op>Request` itself and nest `<Op>RequestFooPostRequest`,
 * which a response reading reserved as `<Op>RequestItem…` and so missed
 * (Greptile, #655). A 2xx or a
 * body schema written as a `$ref` mints under its component's name or not
 * at all, and an operation that names its models from its path steps past
 * the components itself (`resolvePathModelBaseNames`), so neither reserves
 * anything. Read silently (`rehearse`): the operation reports its bodies'
 * problems once, when it is built.
 */
function operationBodyModelNames(
  paths: Record<string, PathItem>,
  modelOperationIds: ReadonlyMap<string, string | null>,
  componentSchemas: Record<string, SchemaObject> | undefined,
  componentResponses: Record<string, Record<string, unknown>> | undefined,
  componentRequestBodies: Record<string, Record<string, unknown>> | undefined,
  registry: ModelShapeRegistry,
): string[] {
  return rehearse(() => {
    const names: string[] = [];
    for (const [path, pathItem] of Object.entries(paths)) {
      for (const method of HTTP_METHODS) {
        const op = pathItem[method];
        const key = `${method} ${path}`;
        const operationId = modelOperationIds.has(key) ? modelOperationIds.get(key) : op?.operationId;
        if (!op || !operationId) continue;
        const contextName = operationIdModelName(operationId, 'Response');
        const settle: ItemSettlement = { registry, operation: operationIdModelBase(operationId) };
        // The request body, read as `collectOperationConstPrefixes` reads
        // it: a `$ref` that resolves to nothing is left for buildOperation
        // to report, and a schema that is itself a `$ref` mints nothing.
        const requestBody = resolveRequestBodyRef(op.requestBody, componentRequestBodies, key, 'override', 'silent');
        const selected = selectRequestBodyContent(requestBody);
        if (selected) {
          // Typed exactly as `extractRequestBody` will type it, under the id
          // the models are named from: an array body's items are
          // `<Op>Request` itself, where a response reading names them
          // `<Op>RequestItem` and misses what they nest.
          const requestModels: Model[] = [];
          typePickedRequestBody(selected, { ...op, operationId }, '', requestModels, componentSchemas);
          names.push(...requestModels.map((model) => model.name));
        }
        const entries = Object.entries(op.responses ?? {}).flatMap(([statusCode, response]) => {
          const responseKey = classifyResponseKey(statusCode);
          if (responseKey.kind !== 'status' || responseKey.code < 200 || responseKey.code >= 400) return [];
          const code = responseKey.code;
          // An entry that is not an object mints nothing; the operation
          // warns about it once when it reads it (#617).
          if (!isResponseEntry(response)) return [];
          const resolved = resolveResponseRef<ResponseObject>(response, componentResponses, key, 'override', 'silent');
          // A ref whose chain ends on a component that is no object is left
          // out, as the operation leaves it out (#617).
          if (resolved === undefined) return [];
          return [{ code, inline: !('$ref' in response), pick: code < 300 ? primaryBodySchema(resolved) : {} }];
        });
        const primaryCode = primaryResponseEntry(entries, componentSchemas)?.code;
        // A later body moves to the stem an earlier one of its shape took,
        // else to its status code, in status order, as `stepSecondaryBody`
        // moves it.
        const stems = new Map<string, string>();
        for (const { code, inline, pick } of [...entries].sort((a, b) => a.code - b.code)) {
          if (!inline || !pick.schema) continue;
          const minted = bodyModelNames(pick.schema, contextName, componentSchemas, settle);
          if (code === primaryCode || !minted.some((name) => name.includes(contextName))) {
            names.push(...minted);
            continue;
          }
          const key = bodyShapeKey(pick.schema, contextName, componentSchemas);
          const stem = stems.get(key) ?? `${contextName}${code}`;
          stems.set(key, stem);
          names.push(...minted.map((name) => name.replace(contextName, stem)));
        }
      }
    }
    return names;
  });
}

/** The name of every inline enum `roots` and the fields and variants of `models` carry: one with its values on the reference, never a `$ref` to a component enum. */
function inlineEnumNames(roots: readonly TypeRef[], models: readonly Model[]): string[] {
  const names: string[] = [];
  for (const ref of [...roots, ...models.flatMap(collectModelTypeRefs)]) {
    walkTypeRef(ref, { enum: (enumRef) => void (enumRef.values && names.push(enumRef.name)) });
  }
  return names;
}

/**
 * What settles an operation's array items against the registry
 * (`typeInlineItems`): the operation they are recorded under, what it gives
 * up to another (`ResponseTypingContext.yields`), and, for a body the
 * operation itself declares, the item models its success bodies have
 * settled so far (`kept`; #672). The body of a response shared through
 * `components/responses` is given none: its models are the component's
 * wherever it is mounted, so they are no definition an operation's own
 * copy folds onto — which would clear, for every operation that mounts the
 * component, a flag only this operation's inline body lacks — and its own
 * copies fold onto none of the operation's.
 */
function itemSettlement(
  registry: ModelShapeRegistry,
  ctx: ResponseTypingContext,
  kept: Map<string, KeptDefinition> | undefined,
  /** The name a component response's body is shared under, for such a body: it gives up what the component does, never what the operation does (`ResponseTypingContext.componentYields`). */
  component?: string,
): ItemSettlement {
  const yields = component === undefined ? ctx.yields : ctx.componentYields?.get(component);
  return {
    registry,
    operation: ctx.operationQualifier,
    ...(yields && { yields }),
    ...(kept && { kept }),
  };
}

/**
 * The type references an operation's own inline request and success bodies
 * are read through: its request body, its primary response and every other
 * success body, and — when the primary response is its own — the list
 * envelope's fields, its companions' and its item type. A success body a
 * `components/responses` entry declares (`componentBodies`, by identity) is
 * the component's wherever it is mounted, and so is the envelope read from
 * one; the response headers are no body's. The references a name the
 * operation gives up is moved through (`yieldBodyNames`), and the ones its
 * bodies' inline enums are read off (`bodyNamesOf`).
 */
function ownBodyTypeRefs(
  op: Operation,
  componentBodies: readonly TypeRef[],
  companions: readonly EnvelopeCompanion[],
): TypeRef[] {
  const own = (ref: TypeRef): boolean => !componentBodies.includes(ref);
  const refs = [op.response, ...(op.successResponses ?? []).map((entry) => entry.type)].filter(own);
  if (own(op.response)) {
    refs.push(...(op.pagination?.envelopeFields ?? []).map((field) => field.type));
    refs.push(...companions.map((companion) => companion.field.type));
    if (op.pagination) refs.push(op.pagination.itemType);
  }
  if (op.requestBody) refs.push(op.requestBody);
  return refs;
}

/**
 * What the inline request and success bodies of an operation mint from its
 * stem, read off the operation built on its own (`built`: `buildOperation`
 * against a copy of the registry as it is seeded before any operation is
 * read, giving nothing up) — so the names are the ones the operation takes,
 * by construction: the reading it gives a list envelope, an array body's
 * items as they settle, a later status code's body under the stem it steps
 * to (`CreatePetResponse201`, or `CreatePetResponse2` past a component
 * `CreatePetResponse201`), an explicit `dataPath`'s items. The models are
 * the request body's, the success bodies' and the envelope companions',
 * less every model the body of a mounted component response minted
 * (`heldBodyModels`: told apart by identity, never by name), which is the
 * component's wherever it is mounted and no operation's own; the enums are
 * the inline enums those models and the bodies' own types carry
 * (`ownBodyTypeRefs`).
 *
 * Minted from the stem means the name would be another under another stem,
 * and that is how it is read: the operation is built once more under a
 * stand-in for its stem (`standIn`, `standInOperationId`), and a name both
 * readings hold is left out. Such a name is the document's own — a response
 * named from its `object` const (`PetOwner`), a variant named from its
 * `title` or bare const, an enum or a model nested under one of those — and
 * every operation that returns it shares it, whatever stems it happens to
 * hold: `pet` and `petOwner` returning one `object: pet_owner` resource
 * hold one `PetOwner` (Michael, #683 review; the stem was looked for in the
 * name, which found `Pet` in it and split the resource in two).
 *
 * Those names are read apart (`documentNames`), since one of them can be
 * the name another operation mints from its stem — `GetPetResponse` from
 * `object: get_pet_response` on `listDogs`, beside `getPet`'s own (#712) —
 * and with them the reading itself (`definitions`: the types the
 * operation's own bodies are read through and their models), so what the
 * two operations hold under the name can be compared
 * (`resolveContestedBodyNames`). A name
 * decided before the operations (`declaredNames`: the registry as it is
 * seeded — a component schema's, a model or enum a component's field mints)
 * is left out of them: it is its owner's whatever an operation's stem
 * spells, and every copy is settled against the owner by the merge passes,
 * so `getPet`'s body beside a component `GetPetResponse` is folded onto it
 * or renamed `GetPetResponse2` and a `listDogs` body of that name
 * `ListDogsGetPetResponse`, as before.
 */
function bodyNamesOf(
  key: string,
  built: ReturnType<typeof buildOperation>,
  standIn: ReturnType<typeof buildOperation>,
  declaredNames: ReadonlySet<string> = new Set(),
): OperationBodyNames {
  const own = heldBodyNames(built);
  const other = heldBodyNames(standIn);
  const given = new Set([...other.models, ...other.enums]);
  const documents = (name: string): boolean => given.has(name) && !declaredNames.has(name);
  const companions = built.envelopeCompanions ?? [];
  return {
    key,
    stem: built.modelQualifier,
    models: own.models.filter((name) => !given.has(name)),
    enums: own.enums.filter((name) => !given.has(name)),
    documentNames: { models: own.models.filter(documents), enums: own.enums.filter(documents) },
    definitions: {
      roots: ownBodyTypeRefs(built.operation, built.componentBodies, companions),
      models: heldBodyModels(built),
    },
  };
}

/**
 * The models an operation's inline request and success bodies hold in one
 * reading of it (`buildOperation`): the request body's, the success bodies'
 * and the envelope companions' — the operation's own (`ownBodyModels`),
 * never one a mounted component's body minted, which is the component's
 * wherever it is mounted and is read with it (`componentBodyNames`) — and
 * each model of its own that such a body's model stands in for in the
 * reading (`MountedComponentBodies.shadowed`).
 */
function heldBodyModels(reading: ReturnType<typeof buildOperation>): Model[] {
  return [
    ...ownBodyModels(reading.inlineModels, reading.envelopeCompanions ?? [], reading.mounted),
    ...reading.mounted.shadowed,
  ];
}

/**
 * Every model and inline enum name an operation's inline request and
 * success bodies hold in one reading of it: its own models
 * (`heldBodyModels`) and the inline enums those models and the bodies' own
 * types carry (`ownBodyTypeRefs`). The names an operation is first read
 * for, on its own (`namesHeldAcrossStems`), and the ones its two readings
 * are told apart by (`bodyNamesOf`).
 */
function heldBodyNames(reading: ReturnType<typeof buildOperation>): { models: string[]; enums: string[] } {
  const models = heldBodyModels(reading);
  return {
    models: models.map((model) => model.name),
    enums: inlineEnumNames(
      ownBodyTypeRefs(reading.operation, reading.componentBodies, reading.envelopeCompanions ?? []),
      models,
    ),
  };
}

/** The key the body of a `components/responses` entry is read under among the operations' (`OperationBodyNames.key`), which no operation's `${method} ${path}` is. */
function componentBodyKey(componentName: string): string {
  return `components/responses/${componentName}`;
}

/**
 * The body of a `components/responses` entry read on its own under
 * `contextName`, under every reading an operation can give it
 * (`BODY_READINGS`, as `bodyModelNames` reads its names): the types it is
 * read through and every model it mints, the envelope companions' included.
 * Read once under the name the body is shared under and once under a
 * stand-in for it (`standInComponentBodyName`), as an operation is read
 * under a stand-in for its stem.
 */
function readComponentBody(
  schema: SchemaObject,
  contextName: string,
  componentSchemas: Record<string, SchemaObject> | undefined,
): { roots: TypeRef[]; models: Model[] } {
  const roots: TypeRef[] = [];
  const models: Model[] = [];
  for (const reading of BODY_READINGS) {
    const body = classifyAndExtractResponse(schema, contextName, componentSchemas, reading);
    roots.push(...responseBodyRefs(body));
    models.push(...responseBodyModels(body));
  }
  return { roots, models };
}

/** Every model and inline enum name a component response's body holds (`readComponentBody`). */
function componentBodyHeldNames(body: { roots: TypeRef[]; models: Model[] }): string[] {
  return [...body.models.map((model) => model.name), ...inlineEnumNames(body.roots, body.models)];
}

/** A name to read a component response's body under in place of the one it is shared under (`readComponentBody`): any other. */
function standInComponentBodyName(name: string): string {
  const standIn = componentResponseModelName('bodyNamesStandIn');
  return standIn === name ? componentResponseModelName('bodyNamesStandInOther') : standIn;
}

/**
 * The body of a `components/responses` entry as a holder of the names the
 * document gives (#712; Michael, #724): `DogList`, whose body pins
 * `object: get_pet_response`, holds `GetPetResponse` as `listDogs` would
 * with the same body written inline, and leaves it to `getPet` the same way
 * (`resolveContestedBodyNames`). `body` is the body under the name it is
 * shared under and `standIn` the same body under another: a name both
 * readings hold is the document's, less the names decided before the
 * operations (`declaredNames`), as for an operation (`bodyNamesOf`). The
 * body mints nothing an operation's stem can contest — the names it takes
 * from the component were stepped past every operation's before any was
 * read (`resolveComponentResponseModelNames`) — so it claims none, and its
 * key stands for its stem: one holder, whatever number of operations mount
 * it, so what it gives up it gives up once.
 */
function componentBodyNames(
  key: string,
  body: { roots: TypeRef[]; models: Model[] },
  standIn: { roots: TypeRef[]; models: Model[] },
  declaredNames: ReadonlySet<string>,
): OperationBodyNames {
  const given = new Set(componentBodyHeldNames(standIn));
  const documents = (name: string): boolean => given.has(name) && !declaredNames.has(name);
  return {
    key,
    stem: key,
    models: [],
    enums: [],
    documentNames: {
      models: body.models.map((model) => model.name).filter(documents),
      enums: inlineEnumNames(body.roots, body.models).filter(documents),
    },
    definitions: body,
  };
}

/**
 * An `operationId` to build an operation under in place of its own naming,
 * to tell the names it mints from its stem from the ones the document gives
 * (`bodyNamesOf`): any id whose stem is not `stem`, the operation's own.
 */
function standInOperationId(stem: string): string {
  const standIn = 'bodyNamesStandIn';
  return operationIdModelBase(standIn) === stem ? `${standIn}Other` : standIn;
}

/**
 * Every model and enum name a reading of the operations holds: its inline
 * models — the bodies', the envelope companions' and every model named
 * after the loop, a header's, a parameter's, a fallback, error or
 * secondary body's — and every model and enum any of them or any operation
 * references, a parameter's inline enum among them.
 */
function typeNamesOf({ services, inlineModels }: OperationExtractionResult): string[] {
  const names = inlineModels.map((model) => model.name);
  const refs = [
    ...inlineModels.flatMap(collectModelTypeRefs),
    ...services.flatMap((service) => service.operations.flatMap(collectOperationTypeRefs)),
  ];
  for (const ref of refs) {
    walkTypeRef(ref, { model: (modelRef) => void names.push(modelRef.name), enum: (e) => void names.push(e.name) });
  }
  return names;
}

/**
 * What every operation's inline request and success bodies give up to
 * another operation's, by operation key (`${method} ${path}`), each name
 * with the one the operation's model or inline enum takes instead (#683);
 * and what the body of a mounted `components/responses` entry gives up, by
 * its own key (`componentBodyKey`, #712).
 *
 * Every name the bodies mint is built on the stem the operation's models
 * are named from — its `operationId`'s (`operationIdModelBase`) or its
 * path-derived prefix — but the names are concatenations, so two operations
 * can mint one: `createPet` returning a `draft_response` object names it
 * `CreatePetResponseDraftResponse`, the response of
 * `operationId: createPetResponseDraft`; a `request` object it returns is
 * `CreatePetResponseRequest`, the request body of
 * `operationId: createPetResponse`; an unnamed `GET /pets` nesting a
 * `foo_get_response` object and an unnamed `GET /pets/get/response/foo`
 * both mint `PetsGetResponseFooGetResponse`. The merge kept one definition
 * for both — the one with more fields, the first on a tie — so one
 * operation was typed with fields it does not take and which one followed
 * the order of the paths.
 *
 * The contest is settled from the stems alone
 * (`resolveContestedBodyNames`): the operation whose stem contains the
 * other's keeps the name — the one it mints nearer its own stem,
 * `createPetResponseDraft`'s own response — and the other operation's model
 * or enum, nested deeper in its body, takes the next free numbered name
 * (`CreatePetResponseDraftResponse2`), whatever the two shapes are. The
 * names are read off a rehearsal of the operations themselves (`read`: each
 * operation built on its own, and what it mints from its stem alone, see
 * `bodyNamesOf`), the stem being the `operationId`'s the reuse and contest
 * passes left the operation (`modelOperationIds`) or, without one, its
 * path-derived prefix, which is settled by now (`pathModelBaseNames`).
 *
 * A name an operation keeps is its own against the document's names too
 * (#712): `listDogs` returning an object that pins
 * `object: get_pet_response` names it `GetPetResponse` beside `getPet`'s
 * own response, under stems neither of which contains the other, and that
 * model leaves the name for `GetPetResponse2` unless it is `getPet`'s very
 * model (`resolveContestedBodyNames`). So every operation `included` names
 * is read once, built on its own, for the names its bodies hold, and those
 * that `contested` names — an operation whose stem contains another's or is
 * contained in one (`stemsInContest`) — or that hold a name an operation of
 * another stem holds too (`namesHeldAcrossStems`), once more under a
 * stand-in for the stem, which tells the names an operation mints from the
 * ones the document gives. The name itself says nothing of who minted it:
 * the `owner` of `getList`'s array items is `GetOwner`, the `ListItem`
 * cleaned out of it (`cleanSchemaName`), and is still `getList`'s own
 * beside a `listDogs` body pinning `object: get_owner` (Greptile, #724).
 * The body of a `components/responses` entry an operation mounts as a 2xx
 * holds the document's names as an operation's own body does, so it is
 * read with them, on its own and once (`componentBodyNames`; Michael,
 * #724), and gives up what it gives up under its own key: the component's
 * answer, which every operation that mounts it reads
 * (`ResponseTypingContext.componentYields`). A document in which no stem
 * contains another and no two of those holders hold one name reads each
 * operation that one more time, and nothing else.
 *
 * The number is chosen against every name in play (`taken`, read only once
 * a name is given up, which most documents never see): `updateAnimal`
 * returning an object named `CreatePetResponseDraftResponse2` from its
 * `object` const keeps that name and its fields (Greptile), a `Response2`
 * header model of an operation in a service `CreatePetResponseDraft` keeps
 * it too, and the nested model is `…3` beside either. Without `taken`,
 * what is given up is set aside under names no site can mint, for the
 * reading that learns the names in play (`resolveContestedBodyNames`). A
 * path that shares another's Operation Object (`sharedWith`) takes no part:
 * it reads the one body and gives up what that path does.
 */
function resolveBodyNameYields(
  paths: Record<string, PathItem>,
  modelOperationIds: ReadonlyMap<string, string | null>,
  sharedWith: ReadonlyMap<string, string>,
  pathModelBaseNames: ReadonlyMap<string, string>,
  read: (included: (key: string) => boolean, contested: (key: string) => boolean) => readonly OperationBodyNames[],
  taken?: () => Iterable<string>,
): Map<string, BodyNameYields> {
  /** The stem each operation's models are named from, by key. */
  const stemOf = new Map<string, string>();
  for (const [path, pathItem] of Object.entries(paths)) {
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      const key = `${method} ${path}`;
      if (!op || sharedWith.has(key)) continue;
      const operationId = modelOperationIds.has(key) ? modelOperationIds.get(key) : op.operationId;
      stemOf.set(
        key,
        operationId
          ? operationIdModelBase(operationId)
          : (pathModelBaseNames.get(key) ?? derivePathModelBaseName(path, method)),
      );
    }
  }
  const contested = stemsInContest(stemOf.values());
  return resolveContestedBodyNames(
    read(
      (key) => stemOf.has(key),
      (key) => contested.has(stemOf.get(key) ?? ''),
    ),
    taken,
  );
}

/**
 * The schema a component response's body is read from, through a chain of
 * refs, silently; undefined without one. What the name reservation reads of
 * every `components/responses` entry (`resolveComponentResponseModelNames`),
 * and so what the contested-title walk takes as that entry's root where no
 * operation returns it (`markContestedTitles`).
 */
export function componentResponseBodySchema(
  componentName: string,
  componentResponses: Record<string, Record<string, unknown>>,
): SchemaObject | undefined {
  return componentResponseBody(componentName, componentResponses).schema;
}

/**
 * The body of `componentResponseBodySchema`, with the Media Type Object
 * that holds it under the key `schema` (`holder`). `primaryBodySchema`
 * reads the body from the `content` entry that it names (`contentType`), so
 * that entry is the holder. The walk over the sites does not visit the body
 * of a component that no operation returns (`readSchemaSites`). Thus
 * `schemaRootsOf` gets the holder of each body here, for the copy of
 * `refSiblingsAsAllOf`.
 */
export function componentResponseBody(
  componentName: string,
  componentResponses: Record<string, Record<string, unknown>>,
): { schema?: SchemaObject; holder?: Record<string, unknown> } {
  const component = componentResponses[componentName];
  // A component that is not an object (`Bad: "oops"`) declares no body, and
  // neither does one whose chain ends on such a component; a `$ref` to
  // either is reported by the operation that writes it, as the malformed
  // entry it is (#617).
  if (!isResponseEntry(component)) return {};
  const resolved = resolveResponseRef<ResponseObject>(
    component as ResponseObject | ReferenceObject,
    componentResponses,
    `components/responses/${componentName}`,
    'override',
    'silent',
  );
  if (resolved === undefined) return {};
  const { contentType, schema } = primaryBodySchema(resolved);
  if (schema === undefined || contentType === undefined) return { schema };
  const media = mediaTypesOf<Record<string, unknown>>(resolved.content)?.[contentType];
  return media?.['schema'] === schema ? { schema, holder: media } : { schema };
}

/**
 * Every model name a response body mints under `contextName`, under every
 * reading an operation can give it (`BODY_READINGS`): the extractor's models
 * and its envelope companions' when a list envelope is unwrapped
 * (`NotePageItem`), and the plain model's nested models when it is kept as
 * the wire shape (`NotePageResponse`, `NotePageResponseData`). Which reading
 * each operation takes is decided when it is read (`iteratorSource`), and two
 * operations returning one component response can take different ones, so
 * both sets are reserved and the stem steps when either clashes. With
 * `settle`, each reading settles the body's array items against a copy of
 * the registry (`typeInlineItems`) — a fresh one per reading, since an
 * operation takes one reading only — so the names read are the ones the
 * operation will mint beside what the registry already holds, and the
 * registry itself is left as it was. Without it, the items are read as
 * `<Op>Item`, as written.
 */
function bodyModelNames(
  schema: SchemaObject,
  contextName: string,
  componentSchemas: Record<string, SchemaObject> | undefined,
  settle?: ItemSettlement,
): string[] {
  const names = new Set<string>();
  for (const reading of BODY_READINGS) {
    const body = classifyAndExtractResponse(schema, contextName, componentSchemas, {
      ...reading,
      ...(settle && { settle: { registry: new Map(settle.registry), operation: settle.operation } }),
    });
    for (const model of body.inlineModels) names.add(model.name);
    for (const companion of body.envelopeCompanions ?? []) for (const model of companion.models) names.add(model.name);
  }
  return [...names];
}

/**
 * A response body's shape under `contextName`, under every reading
 * (`BODY_READINGS`): its type and every model it mints, each by name and
 * `shapeFingerprint` — so the order of its fields, its documentation and
 * the model's own `deprecated` do not count, while a titled variant's name,
 * which names a model, does, and so does a field's own flag (a nested
 * object's `deprecated` sits on the field that wrote it too). Two later
 * bodies of one operation with one key are one body, named alike
 * (`stepSecondaryBody`) — a 202 identical to the 201 but for the flag
 * shares `CreatePetResponse201`, and the merge in `extractResponses` keeps
 * the 201's definition, live while either copy is (#630) — and the
 * reservation of a later body's names
 * (`operationBodyModelNames`) asks the same question of the same schema.
 * Read silently (`rehearse`): the body reports its problems once, when it is
 * read.
 */
function bodyShapeKey(
  schema: SchemaObject,
  contextName: string,
  componentSchemas: Record<string, SchemaObject> | undefined,
): string {
  return rehearse(() =>
    JSON.stringify(
      BODY_READINGS.map((reading) => {
        const body = classifyAndExtractResponse(schema, contextName, componentSchemas, reading);
        const models = body.inlineModels.map((model) => `${model.name} ${shapeFingerprint(model)}`).sort();
        return [shapeWithEnumFlags(body.response), models];
      }),
    ),
  );
}

/**
 * The stem every model derived from a component response starts with (see
 * operationIdModelBase for the argument): the body (`CardResponse`, or the
 * `CardResponse2` it steps to) and the models nested under it, an inline
 * body under another media type (`CardApplicationYamlResponse`) and an
 * object-shaped header (`CardXMeta`), the last two named from the shared
 * body name less its `Response` (`responseModelSite`), which starts with
 * this stem. Reserved by resolvePathModelBaseNames so no path-derived name
 * takes it.
 */
function componentResponseModelBase(componentName: string): string {
  return cleanSchemaName(toPascalCase(componentName).replace(/Response$/, ''));
}

/** Where an inline body declared for a secondary media type gets its name (`typeSecondaryContent`). */
interface ContentModelNaming {
  /**
   * The stem the media type's token follows (`ResponseModelSite.stem`): the
   * operation's (`RenderPetCard`; with the response's label for a `default`
   * or `1XX`–`3XX` range, `ListPetsDefault`), a component response's
   * (`Card`), or an inline error entry's body name (`GetNoteError404`,
   * `GetNoteError4Xx`).
   */
  base: string;
  /**
   * How the body is named and steps. `Response`: `<base><MediaType>Response`
   * (`RenderPetCardTextHtmlResponse`), deferred as `content` — a success
   * entry, a `default` or `1XX`–`3XX` range, and a component response
   * wherever it is mounted. `Error`: `<base><MediaType>`
   * (`GetNoteError404ApplicationYaml`), deferred as `error`, the kind the
   * entry's JSON body steps by — an inline error entry, at a 4xx/5xx status
   * code or in a `4XX`/`5XX` range.
   */
  role: 'Response' | 'Error';
  /** A status code, the key of a `4XX`/`5XX` range (`4XX`), or the label of a `default` or `1XX`–`3XX` response (`Default`, `Success`). */
  statusCode: number | string;
  /**
   * The model name a component response's body is shared under
   * (`ResponseModelSite.component`), set for a component response: its
   * bodies are component sites (`componentSite`), stepping by number on a
   * clash.
   */
  component: string | undefined;
  /**
   * Whether the entry is a 2xx after the operation's primary, whose
   * secondary bodies are named for its status code as its primary body is
   * (`DeferredInlineType.later`, workos/oagen#538): `RenderPetCardTextHtmlResponse201`
   * for the 201's `text/html` body beside the 200's
   * `RenderPetCardTextHtmlResponse`. Never set for a component response.
   */
  later: boolean;
}

/**
 * Where the models a response declares besides its primary body — an inline
 * object under another media type, an object-shaped header — get their
 * names (`responseModelSite`). The primary body's own name is decided
 * elsewhere (`componentResponseModelName`, `deriveResponseName`,
 * `deriveErrorModelName`, `deriveFallbackResponseName`).
 */
interface ResponseModelSite {
  /**
   * The stem every such model starts with: the entry's body name less a
   * trailing `Response` — the shared body name for a response written as a
   * `$ref` into `components/responses` (`CardResponse` → `Card`), else the
   * name the entry's own inline body is materialized under: `<Op>Response`
   * for a success or redirect entry (`GetNote`), `<Op><Label>Response` for
   * a `default` or `1XX`–`3XX` range (`ListPetsDefault`), and the error
   * body's `<Op>Error<code>` for a 4xx/5xx status code or a `4XX`/`5XX`
   * range (`GetNoteError404`, `GetNoteError4Xx`), which has no `Response`
   * to drop.
   */
  stem: string;
  /**
   * The model name a component response's body is shared under
   * (`componentModelName`), set for a component response: its models are
   * named from the component alone, so the same names come out of every
   * operation that returns it, at whatever status code or fallback key, and
   * the shape registry shares one model among them; on a clash they step by
   * number (`componentSite`), so the stepped name depends on the component
   * alone too.
   */
  component: string | undefined;
  /** What qualifies a header's models: `stem` for a component response, the service for an inline one; none without a service. */
  headerParent: string | undefined;
}

/**
 * Decide where everything a response declares besides its primary body is
 * named from: the stem is the entry's body name less a trailing `Response`.
 * A response written as a `$ref` into `components/responses` is one thing
 * however many operations return it and whatever key each mounts it at, so
 * an inline object under another media type and an object-shaped header are
 * named from the model its body is shared under (`componentModelName`, see
 * `sharedResponseModelName`): `Card` + `ApplicationYaml` + `Response` for
 * the body under `application/yaml`, `Card` + `XMeta` for an `X-Meta`
 * header, and `CardResponse2…` when the body stepped to `CardResponse2` —
 * the same names from `GET /notes` at 200, from `GET /pets` at 404 and from
 * a `default` or `4XX` that refs it, so every operation shares one model of
 * each (workos/oagen#302). An inline response's are named from the name its
 * own body is materialized under (`bodyName`): `<Op>Response` for a success
 * or redirect entry and `<Op><Label>Response` for a `default` or `1XX`–`3XX`
 * range give `GetNoteApplicationYamlResponse` and
 * `ListPetsDefaultTextPlainResponse`; `<Op>Error<code>` for an error entry
 * — a 4xx/5xx status code or a `4XX`/`5XX` range — gives
 * `GetNoteError404ApplicationYaml` and `GetNoteError4XxApplicationYaml`,
 * with the status code or range key always in the name, as it is in the
 * JSON body's (workos/oagen#304); a header is the service plus header name
 * (`NotesXMeta`) whatever the entry. The names of either kind go through the
 * shape registry as before (`resolveDeferredInlineTypes`), so one a
 * component schema or another site owns with a shape it does not share
 * steps: an inline response's to the kind's next candidate, by status code,
 * operation or `Body`; a component's by number (`CardXMeta2`,
 * `CardApplicationYamlResponse2`), as its body steps to `CardResponse2`, so
 * the stepped name still depends on the component alone (`componentSite`).
 */
function responseModelSite(
  componentModelName: string | undefined,
  bodyName: string,
  ctx: ResponseTypingContext,
): ResponseModelSite {
  const stem = (componentModelName ?? bodyName).replace(/Response$/, '');
  if (componentModelName !== undefined) return { stem, component: componentModelName, headerParent: stem };
  return {
    stem,
    component: undefined,
    headerParent: ctx.serviceName ? toPascalCase(ctx.serviceName) : undefined,
  };
}

/**
 * The naming of an inline body under a secondary media type of one response
 * entry: the site's stem, then the entry's role — `Error` for an error
 * entry (a 4xx/5xx status code, a `4XX`/`5XX` range), `Response` otherwise
 * — except that a component response's bodies are `Response` at any key, as
 * its primary body is `<Component>Response` whether an operation mounts it
 * at 200, at 404 or in a `4XX` range; and, for the operation's own 2xx
 * entry after the primary (`later`), that its bodies are named for its
 * status code (workos/oagen#538), which a component's never are.
 */
function contentModelNaming(
  site: ResponseModelSite,
  role: 'Response' | 'Error',
  statusCode: number | string,
  later = false,
): ContentModelNaming {
  return {
    base: site.stem,
    role: site.component === undefined ? role : 'Response',
    statusCode,
    component: site.component,
    later: site.component === undefined && later,
  };
}

/**
 * Read a response's `content` map into the media types it declares — in
 * document order and verbatim, parameters, vendor suffixes and wildcards
 * included — with a type for each. A media type is typed the way `response`
 * is when it is the only one declared, so the entry for `primaryContentType`
 * (the one the fixed-order pick read `primaryType` from) carries that very
 * TypeRef and every other entry goes through `typeSecondaryContent`, in
 * `mediaTypeNamingOrder`, so keys that derive one model name take it in one
 * order whatever the document's. Returns
 * `undefined` when the response declares no media type at all, so the caller
 * leaves both keys off: no `content`, an empty map, or a `content` that is
 * no object — a string, an array, a number, a boolean or `null` — which is
 * no map and is read as absent, never by its indexes (`mediaTypesOf`). Each
 * response entry that is read comes through here once, so this is the one
 * reader that hands `mediaTypesOf` the `site` and has such a `content`
 * reported, once per entry (`content of the 200 response of listNotes is
 * not a map of media types ("json"); reading no media type from it.`); the
 * picks that read the same `content` first (`primaryBodySchema`,
 * `jsonResponseSchema`) and the name rehearsals stay silent (#710).
 */
function extractResponseContents(
  declared: Record<string, { schema?: SchemaObject }> | undefined,
  /** The response as a diagnostic names it (`the 200 response of listNotes`), for a `content` that is no map (`mediaTypesOf`). */
  site: string,
  primaryContentType: string | undefined,
  primaryType: TypeRef | undefined,
  naming: ContentModelNaming,
  ctx: ResponseTypingContext,
  /** The definitions the Operation Object keeps for its success entries' secondary bodies (`DeferredInlineType.kept`); given for a 2xx or 3xx entry only. */
  kept?: Map<string, KeptDefinition>,
): { contentTypes: string[]; contents: ResponseContent[] } | undefined {
  const content = mediaTypesOf<{ schema?: SchemaObject }>(declared, site);
  if (!content) return undefined;
  const contentTypes = Object.keys(content);
  if (contentTypes.length === 0) return undefined;
  const contents = contentTypes.map((contentType): ResponseContent => ({
    contentType,
    type: { kind: 'primitive', type: 'unknown' },
  }));
  // Typed — so deferred, and named — in naming order; listed as written.
  for (const contentType of mediaTypeNamingOrder(contentTypes)) {
    const entry = contents[contentTypes.indexOf(contentType)];
    const schema = content[contentType]?.schema;
    // The SDK types these entries by media type. The differ needs their
    // declarations even for the primary body, and even when only one side
    // declares a schema. Never mint SDK models from these declarations.
    if (responseBodyReading(contentType) !== 'schema') {
      responseSchemas.set(entry, { schema, document: ctx.document });
    }
    entry.type =
      primaryType !== undefined && contentType === primaryContentType
        ? primaryType
        : typeSecondaryContent(contentType, schema, naming, ctx, entry, contentTypes, kept);
  }
  return { contentTypes, contents };
}

/**
 * Type a media type the fixed-order pick did not choose, exactly as it would
 * have been typed had it been the only one declared: `application/octet-stream`
 * and `application/pdf` are binary and the text and XML types are strings
 * whatever their schema says, any other media type is typed from its schema,
 * and one without a schema is `unknown`. The one addition is that an inline
 * object under such a media type is materialized — the primary pick's name
 * belongs to the primary body, so this one is named after its media type as
 * well, from the stem and role `naming` carries (`responseModelSite`,
 * `contentModelNaming`): `RenderPetCardTextHtmlResponse` for a success
 * entry, `CardApplicationYamlResponse` for a response shared through
 * `components/responses`, and `GetNoteError404ApplicationYaml` or
 * `GetNoteError4XxApplicationYaml` for an inline error entry, whose bodies
 * are deferred as `error` so they step by `Body` as the entry's JSON body
 * does — with the media type's fragment taken from its essence among its
 * `siblings` (the response's content keys), so a key keeps its model name
 * however it is spelled and two spellings of one essence side by side are
 * told apart by the parameters `oagen diff` compares, or by a `charset` when
 * nothing else tells them apart (`mediaTypeNameFragment`). That naming
 * waits for every primary model
 * (`resolveDeferredInlineTypes`), so a schema is deferred and `target.type`
 * — returned here as a placeholder — filled in then. A body that the parser
 * reads as an array is typed then as the array of a success body is: its
 * items are `RenderPetCardTextHtmlItem` (`classifyDeferredArrayBody`).
 */
function typeSecondaryContent(
  contentType: string,
  schema: SchemaObject | undefined,
  naming: ContentModelNaming,
  ctx: ResponseTypingContext,
  target: ResponseContent,
  siblings: readonly string[],
  /** The kept definitions a success entry's body is read against (`DeferredInlineType.kept`); a component response's body takes none. */
  kept?: Map<string, KeptDefinition>,
): TypeRef {
  // Parameters and case do not change what a body is: `application/pdf;
  // version=1.7` is as binary as `application/pdf`, `TEXT/PLAIN; charset=utf-8`
  // as much a string as `text/plain` (`responseBodyReading`, the one
  // classification the primary pick and `readSchemaSites` read too).
  // The key itself stays as written.
  const reading = responseBodyReading(contentType);
  if (reading !== 'schema') return unreadResponseBodyType(reading);
  if (!schema) return { kind: 'primitive', type: 'unknown' };
  const fragment = mediaTypeNameFragment(contentType, siblings);
  ctx.deferred.push({
    kind: naming.role === 'Error' ? 'error' : 'content',
    schema,
    name: naming.role === 'Error' ? `${naming.base}${fragment}` : `${naming.base}${fragment}Response`,
    statusCode: naming.statusCode,
    operationQualifier: ctx.operationQualifier,
    componentSchemas: ctx.componentSchemas,
    targets: [target],
    ...(naming.component !== undefined && { componentSite: naming.component }),
    ...(naming.later && { later: true }),
    ...(kept && naming.component === undefined && { kept }),
  });
  return target.type;
}

/**
 * `<Op>DefaultResponse`, `<Op>SuccessResponse`: the inline body of a
 * `default` or `1XX`–`3XX` response, named like the primary body's
 * `<Op>Response` with the response's label (`Default`, or the word for its
 * range) in between. A `4XX` or `5XX` body is an error body and is named
 * `<Op>Error4Xx` instead (`deriveErrorModelName`, `isErrorStatusRange`).
 * Starts with the operation's stem, so `operationIdModelBase` reserves it
 * with the rest. A fallback written as a `$ref` into `components/responses`
 * is named after the component instead (`sharedResponseModelName`).
 */
function deriveFallbackResponseName(op: OperationObject | undefined, pathModelBaseName: string, label: string): string {
  if (op?.operationId) {
    return operationIdModelName(op.operationId, `${label}Response`);
  }
  return `${pathModelBaseName}${label}Response`;
}

/**
 * The model name an inline error body is materialized under: the operation's
 * stem plus `Error<code>` — the status code (`GetPetError404`) or, for a
 * `4XX`/`5XX` range, the range key in PascalCase (`GetPetError4Xx`) — so two
 * operations' inline 404s never share one model, nor do two status codes or
 * a status code and a range of one operation. The one source of every
 * inline error body's name: the JSON body of a 4xx/5xx status code
 * (`extractResponses`), of a `4XX`/`5XX` range (`fillFallbackResponse`), and
 * through `responseModelSite` the bodies of their secondary media types
 * (`GetPetError404ApplicationYaml`), so the status code is in every one of
 * them (workos/oagen#304). Built by the rule `deriveResponseName` uses for
 * `<Op>Response`: `operationIdModelName` when the operation has an
 * `operationId`, else the path-derived prefix (`PetsByPetIdGetError404`),
 * which `resolvePathModelBaseNames` already keeps clear of every component
 * schema name.
 */
function deriveErrorModelName(
  op: OperationObject | undefined,
  pathModelBaseName: string,
  code: number | StatusRange,
): string {
  // A range key is cased as every identifier is (`toPascalCase`: `4XX` →
  // `4Xx`), which is what the extractor makes of the name anyway; a status
  // code is digits and stays as written.
  const suffix = `Error${typeof code === 'number' ? code : toPascalCase(code)}`;
  if (op?.operationId) {
    return operationIdModelName(op.operationId, suffix);
  }
  return `${pathModelBaseName}${suffix}`;
}

/**
 * Where the fallback responses (`default`, `1XX`–`5XX`) of one operation
 * land while its responses are read, with what typing their bodies and
 * headers needs. An entry is attached as its key is read; a body with an
 * inline schema is deferred like a header's (`typeFallbackBody` for
 * `default` and `1XX`–`3XX`, `typeErrorBody` for `4XX` and `5XX`) and its
 * `type` filled in once every operation has been read.
 */
interface FallbackResponseSink {
  op: OperationObject | undefined;
  pathModelBaseName: string;
  opLabel: string;
  ctx: ResponseTypingContext;
  defaultResponse?: DefaultResponse;
  /** In document order. */
  rangeResponses: RangeResponse[];
}

/**
 * Read a Responses Object key that is not a status code into `sink`:
 * `default` and a range are kept; an `x-` key is a specification extension
 * and carries no response; a key OpenAPI does not define (`error`, `6XX`,
 * `600` — see `classifyResponseKey`) is warned about, then ignored, instead
 * of being dropped silently. A status code never reaches here: the caller
 * reads it into `successResponses` or `errors`.
 */
function readFallbackResponse(
  responseKey: Exclude<ResponseKey, { kind: 'status' }>,
  key: string,
  resp: ResponseObject | ReferenceObject,
  sink: FallbackResponseSink,
): void {
  if (responseKey.kind === 'extension') return;
  if (responseKey.kind === 'unrecognized') {
    warnUnrecognizedResponseKey(key, sink.opLabel);
    return;
  }
  const range = responseKey.kind === 'range' ? responseKey.range : undefined;
  if (range && sink.rangeResponses.some((entry) => entry.range === range)) {
    // `4XX` and `4xx` side by side: JSON allows the pair, OpenAPI does not.
    console.warn(`[oagen] Warning: Duplicate "${range}" response on ${sink.opLabel}; keeping the first`);
    return;
  }
  // The bundler leaves `$ref: '#/components/responses/…'` in place, and a
  // Reference Object has no `headers` or `content` of its own to read.
  const responseSite = `${key} response of ${sink.opLabel}`;
  const resolved = resolveResponseRef<ResponseObject>(
    resp,
    sink.ctx.componentResponses,
    responseSite,
    sink.ctx.refSiblingDescriptions,
  );
  // A ref whose chain ends on a component that is no object is left out,
  // after the warning, as an inline entry that is no object is (#617).
  if (resolved === undefined) return;
  // A ref into `components/responses` names the body after the component,
  // as it does at a status code, so every operation that returns the
  // component — at any status, `default` or a range — shares one model; its
  // secondary bodies and headers follow the same name (`responseModelSite`).
  const componentModelName = sharedResponseModelName(resp, sink.ctx);
  // The entry is filled in place: a deferred body's `type` lands on this
  // very object once every operation has been read.
  if (range) {
    const entry: RangeResponse = { range };
    fillFallbackResponse(entry, resolved, range, sink, componentModelName, responseSite);
    sink.rangeResponses.push(entry);
  } else {
    const entry: DefaultResponse = {};
    fillFallbackResponse(entry, resolved, undefined, sink, componentModelName, responseSite);
    sink.defaultResponse = entry;
  }
}

/**
 * Read the body, media types and headers of one fallback response onto
 * `entry`; a key is left off when absent (`range` is unset for `default`).
 * The body of a `default` or `1XX`–`3XX` response is named after the
 * operation and the response's label (`deriveFallbackResponseName`) and
 * deferred as a fallback body (`typeFallbackBody`); the body of a `4XX` or
 * `5XX` response is an error body (`isErrorStatusRange`), named
 * `<Op>Error4Xx` and deferred exactly as a 404's is (`deriveErrorModelName`,
 * `typeErrorBody`), with the range key where that has the status code, so
 * it steps by `Body` as that does (workos/oagen#304). A response that is a
 * `$ref` into `components/responses` is named after the component instead
 * (`componentModelName`, see `sharedResponseModelName`), the name every
 * operation returning the component shares, whichever kind of site it is.
 * The body is read before the headers so its deferred models are named
 * first, as they were when every fallback body was typed ahead of every
 * header. The media types are read exactly as a success entry's: every one
 * declared, the one `type` was read from sharing its TypeRef, each other
 * typed on its own — an inline object under `text/plain` of the `default`
 * response is `<Op>DefaultTextPlainResponse`, under `application/yaml` of a
 * `4XX` response `<Op>Error4XxApplicationYaml`. The secondary bodies and
 * headers of a response written as a `$ref` into `components/responses` are
 * named from the component's shared body name (`responseModelSite`), as an
 * explicit status code's are.
 */
function fillFallbackResponse(
  entry: DefaultResponse | RangeResponse,
  resp: ResponseObject,
  range: StatusRange | undefined,
  sink: FallbackResponseSink,
  componentModelName: string | undefined,
  /** The response as `readFallbackResponse` names it, by its key as written (`default response of listNotes`). */
  responseSite: string,
): void {
  const label = range === undefined ? 'Default' : STATUS_RANGE_LABELS[range];
  // The key a `4XX`/`5XX` body is named and qualified by, as a 404's is by
  // its status code; a `default` or `1XX`–`3XX` body is named by its label.
  const errorRange = range !== undefined && isErrorStatusRange(range) ? range : undefined;
  const operationName =
    errorRange === undefined
      ? deriveFallbackResponseName(sink.op, sink.pathModelBaseName, label)
      : deriveErrorModelName(sink.op, sink.pathModelBaseName, errorRange);
  const contextName = componentModelName ?? operationName;
  const site = responseModelSite(componentModelName, operationName, sink.ctx);
  const json = jsonResponseSchema(resp);
  // Shared by reference with the deferred body, so the content entry of the
  // media type `type` was read from can join it once it exists.
  const targets: Array<{ type?: TypeRef }> = [entry];
  if (json) {
    entry.type =
      errorRange === undefined
        ? typeFallbackBody(json.schema, contextName, label, sink, targets, componentModelName)
        : typeErrorBody(json.schema, contextName, errorRange, sink.ctx, targets, componentModelName);
  }
  const contents = extractResponseContents(
    resp.content,
    `the ${responseSite}`,
    json?.contentType,
    entry.type,
    errorRange === undefined
      ? contentModelNaming(site, 'Response', label)
      : contentModelNaming(site, 'Error', errorRange),
    sink.ctx,
  );
  if (contents) {
    entry.contentTypes = contents.contentTypes;
    entry.contents = contents.contents;
    const own = contents.contents.find((content) => content.contentType === json?.contentType);
    if (own) targets.push(own);
  }
  const headers = extractResponseHeaders(resp.headers, sink.opLabel, label, sink.ctx, site, `the ${responseSite}`);
  if (headers) entry.headers = headers;
  // The response's own `description`, read as for a success or error entry —
  // a sibling beside a `$ref` included only as `ctx.refSiblingDescriptions`
  // reads it (kept in an OAS 3.1 document, dropped in a 3.0 one, whether or
  // not the ref resolved), as the status-code loop below reads one.
  const description = presentText(resp.description);
  if (description) entry.description = description;
}

/**
 * Type a fallback body and materialize every model it names, under a name no
 * other model owns. A `$ref` is the referenced model. An inline schema is
 * deferred like a header's or a secondary body's: once every operation has
 * been read (`resolveDeferredInlineTypes`) it is extracted as if it were a
 * field named `contextName` of a parent with no name, through the extractor
 * every field goes through — so every shape a field can take (a nullable
 * object, an array or map of objects, `oneOf`/`anyOf` variants, an `allOf`
 * merge, nested objects) is materialized under the name `schemaToTypeRef`
 * references it by, by construction — and checked against the spec-wide
 * registry, so a component, or another operation's body, that happens to be
 * named like the fallback is never overwritten by `mergeInlineResponseModels`:
 * a clash moves the whole body to the next free name (`<Op>DefaultResponse2`,
 * `…3`), nested models and ref together. A body a `components/responses`
 * entry declares (`componentSite`) is named after the component
 * (`<Component>Response`) and shares the model of every other site that
 * returns the component, whatever its kind. List envelope and
 * resource-wrapper detection are skipped on purpose: a fallback body is not
 * what the SDK method returns, so it must not drive pagination. One body is
 * not typed as a field: a body that the parser reads as an array is the
 * array of a success body, with items named `<Op>DefaultItem`
 * (`classifyDeferredArrayBody`). Returns the
 * placeholder the resolution replaces on `target`.
 */
function typeFallbackBody(
  schema: SchemaObject,
  contextName: string,
  label: string,
  sink: FallbackResponseSink,
  targets: Array<{ type?: TypeRef }>,
  componentSite: string | undefined,
): TypeRef {
  if (schema.$ref) return schemaToTypeRef(schema, contextName);
  sink.ctx.deferred.push({
    kind: 'fallback',
    schema,
    name: contextName,
    statusCode: label,
    operationQualifier: sink.ctx.operationQualifier,
    componentSchemas: sink.ctx.componentSchemas,
    targets,
    ...(componentSite !== undefined && { componentSite }),
  });
  return { kind: 'primitive', type: 'unknown' };
}

/**
 * Type an error response's JSON body and materialize every model it names,
 * under a name no other model owns (workos/oagen#236: `schemaToTypeRef` alone
 * named a model — `Error404` — that nothing created). A `$ref` is the
 * referenced model. An inline schema is deferred exactly like a fallback
 * body's (`typeFallbackBody`): once every operation has been read
 * (`resolveDeferredInlineTypes`) it is extracted as if it were a field named
 * `contextName` of a parent with no name, so every shape a field can take — a
 * plain or nullable object, an array or map of objects, `oneOf`/`anyOf`
 * variants (`GetPetError400`, `GetPetError400WithCode`,
 * `AuthGetPetError400`), an `allOf` merge with `$ref` branches, nested
 * objects (`GetPetError404Detail`) — is materialized under the name
 * `schemaToTypeRef` references it by, by construction, and checked against
 * the spec-wide registry: a name a component schema, a model nested in one
 * (`GetPet.error404` owns `GetPetError404`), a header or another operation's
 * body already owns with a shape it does not share moves the whole body to
 * the next free name (`GetPetError404Body`, `…Body2`), nested models and ref
 * together; a shape the owner shares (`ownerShares`) takes the name. A
 * titled variant that clashes (`Circle`) is
 * reserved and qualified (`CircleGetPetError400`), as under any deferred
 * kind. A body that is itself an inline enum, or an array of one, mints no
 * model and is promoted to `spec.enums` by `collectInlineEnumsFromOperations`.
 * A body a `components/responses` entry declares (`componentSite`) is named
 * after the component (`<Component>Response`) and steps by number
 * (`<Component>Response2`) rather than by `Body`, the way the same
 * component's body steps at a `default` or range site, so every site that
 * returns the component settles on one model. The body of a `4XX` or `5XX`
 * range comes through here too (`fillFallbackResponse`), under
 * `<Op>Error4Xx` with the range key as `code`, so it is named, stepped and
 * qualified exactly as a 404's body is; and so does an error entry's body
 * under a secondary media type (`typeSecondaryContent`), under
 * `<Op>Error<code><MediaType>`. List envelope and resource-wrapper
 * detection are skipped on purpose, as for a fallback body. As for a
 * fallback body too, a body that the parser reads as an array is the array
 * of a success body, with items named `<Op>Error<code>Item`
 * (`classifyDeferredArrayBody`). Returns the
 * placeholder the resolution replaces on every target.
 */
function typeErrorBody(
  schema: SchemaObject,
  contextName: string,
  code: number | StatusRange,
  ctx: ResponseTypingContext,
  targets: Array<{ type?: TypeRef }>,
  componentSite: string | undefined,
): TypeRef {
  if (schema.$ref) return schemaToTypeRef(schema, contextName);
  ctx.deferred.push({
    kind: 'error',
    schema,
    name: contextName,
    statusCode: code,
    operationQualifier: ctx.operationQualifier,
    componentSchemas: ctx.componentSchemas,
    targets,
    ...(componentSite !== undefined && { componentSite }),
  });
  return { kind: 'primitive', type: 'unknown' };
}

/**
 * The fixed-order pick of a success response's body: the JSON schema when a
 * JSON media type is declared (`application/json` by essence, then `+json`);
 * else a binary (`BINARY_RESPONSE_MEDIA_TYPES`: `application/octet-stream`,
 * `application/pdf`) or text (`TEXT_RESPONSE_MEDIA_TYPES`: `text/plain`,
 * `text/html`, `text/xml`, `application/xml`) media type, typed as a string
 * without reading its schema — the classification `responseBodyReading`
 * shares with every secondary entry (`typeSecondaryContent`) and with the
 * walk over the sites the readers type (`readSchemaSites`), so a body under
 * such a media type reaches no component (`sentOnlyComponentNames`, #610)
 * and contests no title (`markContestedTitles`, #670); else the first media
 * type that declares a schema; else the first declared, which reads as
 * `unknown`.
 * Media types are compared by essence (`application/pdf; foo=bar` is as
 * binary as `application/pdf`, `TEXT/PLAIN; charset=utf-8` as much a string
 * as `text/plain`) and `contentType` is the key as written.
 * `extractResponses` reads a 2xx body through this, and
 * `resolvePathModelBaseNames` asks the same question of a component
 * response, so the names it reserves are the ones the operation will mint,
 * whatever media type the body is declared under. A `content` that is no
 * object declares no media type (`mediaTypesOf`, #710), so nothing is
 * picked from it, as from a response that writes none.
 */
function primaryBodySchema(resp: ResponseObject): { contentType?: string; schema?: SchemaObject; type?: TypeRef } {
  const json = jsonResponseSchema(resp);
  if (json) return { contentType: json.contentType, schema: json.schema };
  const content = mediaTypesOf<{ schema?: SchemaObject }>(resp.content);
  if (!content) return {};
  const keyWithEssence = (essence: string): string | undefined =>
    Object.keys(content).find((contentType) => mediaTypeEssence(contentType) === essence);
  const binaryKey = BINARY_RESPONSE_MEDIA_TYPES.map(keyWithEssence).find((key) => key !== undefined);
  if (binaryKey) return { contentType: binaryKey, type: unreadResponseBodyType('binary') };
  const textKey = TEXT_RESPONSE_MEDIA_TYPES.map(keyWithEssence).find((key) => key !== undefined);
  if (textKey) return { contentType: textKey, type: unreadResponseBodyType('text') };
  // The first media type that declares a schema; when none does, the first
  // declared is the primary and reads as unknown.
  const entries = Object.entries(content);
  const first = entries.find(([, media]) => media?.schema) ?? entries[0];
  return first ? { contentType: first[0], schema: first[1]?.schema } : {};
}

/**
 * The schema of a response's JSON body, with the media type it was declared
 * under as written: `application/json` first, else a `+json` media type
 * (`application/problem+json` is the usual shape of a `default` error),
 * matched by essence — parameters (`; charset=utf-8`) stripped, case folded.
 * Other media types type nothing, for an error entry as for a fallback, and
 * a `content` that is no object declares none (`mediaTypesOf`, #710).
 */
function jsonResponseSchema(resp: ResponseObject): { contentType: string; schema: SchemaObject } | undefined {
  const content = mediaTypesOf<{ schema?: SchemaObject }>(resp.content);
  const entries = Object.entries(content ?? {}).filter(([, media]) => media?.schema);
  // The one JSON rule requests and responses share (`isJsonMediaType`):
  // `application/json` itself first, then any `+json` type.
  const match =
    entries.find(([mediaType]) => isPlainJsonMediaType(mediaType)) ??
    entries.find(([mediaType]) => isJsonMediaType(mediaType));
  return match && match[1].schema ? { contentType: match[0], schema: match[1].schema } : undefined;
}

/**
 * The type of a body the document does not describe:
 * `{ kind: 'primitive', type: 'unknown' }`. A 3xx entry's `type` is always
 * this; a 2xx entry's is this until a media-type rule types it; and an
 * operation's `response` is this when the operation declares no 2xx or 3xx
 * response at all — only `default`, ranges or errors, an empty `responses`
 * map, or no `responses` key — so an emitter never types a return value the
 * document does not describe. Each call returns a new object.
 */
function undescribedBodyType(): TypeRef {
  return { kind: 'primitive', type: 'unknown' };
}

/**
 * Read an operation's `responses` map: the primary body (`response` and the
 * paging fields), every 2xx/3xx entry (`successResponses`), the error
 * entries, the `default` and range entries, and the inline models all of
 * them mint. Every 2xx body's models are kept, merged by name: a later
 * body's model of a kept name resolves to the kept definition when the two
 * are the same shape but for the model's own `deprecated`
 * (`shapeFingerprint`), the kept definition — the primary's, its
 * references with it — going live when any copy is and documented as the
 * first live copy is (`takeModelDocumentation`), so a live 202 body
 * identical to a deprecated 200 body types both as a live `Pet` carrying
 * the 202's `description` and its fields' (#673), as a deprecated 202
 * beside a live 200 does, and the model is deprecated only when every copy
 * is; and to the kept definition with a warning when they differ in a
 * field (#630). The array items of those bodies are not merged here: they
 * are settled against the registry as each body is read (`typeInlineItems`),
 * where items that repeat an earlier body's but for the model's own flag
 * share that body's model and are folded onto it by the same rule
 * (`settledItems`, `foldLiveCopy`; #672), so a `200` and a `202` returning
 * one array of `{ name }` are both `ListPetsItem[]` whichever body's `items`
 * is deprecated.
 */
function extractResponses(
  responses: Record<string, ResponseObject> | undefined,
  /** The Operation Object as the operation's model names read it (`buildOperation`'s `namingOp`). */
  op: OperationObject | undefined,
  pathModelBaseName: string,
  /** The operation as diagnostics name it (`operationLabel`). */
  opLabel: string,
  ctx: ResponseTypingContext,
  pagination: PaginationExtractionOptions = {},
): {
  response: TypeRef;
  responseHeaders?: ResponseHeader[];
  responseContentTypes?: string[];
  responseContents?: ResponseContent[];
  responseDescription?: string;
  /** The status code of the entry `response` was read from; undefined when no 2xx/3xx is declared. */
  responseStatusCode?: number;
  successResponses?: SuccessResponse[];
  errors: ErrorResponse[];
  /** The `default` response, when the operation declares one. */
  defaultResponse?: DefaultResponse;
  /** The `1XX`–`5XX` range responses in declaration order, when the operation declares any. */
  rangeResponses?: RangeResponse[];
  inlineModels: Model[];
  isPaginated: boolean;
  dataPath?: string;
  dataDescription?: string;
  itemType?: TypeRef;
  envelopeFields?: Field[];
  endOfIteration?: PaginationEndOfIteration;
  /** Element type of the array the override's `dataPath` names — a placeholder the settle decides when the walk crossed a pending reference (`deferDataPathItemType`; #608); unset when the override was rejected or names none. */
  overrideItemType?: TypeRef;
  /**
   * Why the override cannot apply to the primary response — a `dataPath`
   * that reaches no array in it, or an `endOfIteration` that resolves in it
   * to no field of the fitting type — in the words `buildOperation` warns
   * with (`decidePaginationOverride`); unset when it can, or when it sets
   * neither field.
   */
  overrideProblem?: string;
  envelopeCompanions?: EnvelopeCompanion[];
  /** The primary body is a list envelope kept as a plain response model because nothing pages it (`ResponseExtractionResult.unpagedEnvelope`). */
  unpagedEnvelope?: boolean;
  /** Each 2xx entry's `type` a `components/responses` entry declares, by identity (`OperationExtractionResult.componentSites`). */
  componentBodies: TypeRef[];
  /** What those bodies contribute to the reading, told from the operation's own by identity (`MountedComponentBodies`). */
  mounted: MountedComponentBodies;
} {
  const { componentSchemas } = ctx;
  const errors: ErrorResponse[] = [];
  const componentBodyTypes: TypeRef[] = [];
  const mounted: MountedComponentBodies = { names: [], models: [], shadowed: [] };
  let response: TypeRef = undescribedBodyType();
  let responseHeaders: ResponseHeader[] | undefined;
  let responseContentTypes: string[] | undefined;
  let responseContents: ResponseContent[] | undefined;
  let responseDescription: string | undefined;
  let inlineModels: Model[] = [];
  let isPaginated = false;
  let dataPath: string | undefined;
  let dataDescription: string | undefined;
  let itemType: TypeRef | undefined;
  let envelopeFields: Field[] | undefined;
  let endOfIteration: PaginationEndOfIteration | undefined;
  let overrideItemType: TypeRef | undefined;
  let envelopeCompanions: EnvelopeCompanion[] | undefined;
  let unpagedEnvelope: boolean | undefined;

  const allSuccessResponses: SuccessResponse[] = [];
  // Every 2xx body's classification, by status code. The models of all of
  // them are kept — `successResponses` references each — while the paging
  // fields are read from the status chosen as primary once every status code
  // has been read.
  const bodyResults = new Map<number, ResponseExtractionResult>();
  // The name an inline success or redirect body is materialized under
  // (`<Op>Response`), whose stem names its secondary bodies (`RenderPetCard`
  // + `TextHtml` + `Response`); an error entry's are named from its own
  // `<Op>Error<code>` and a component response's from the component
  // (`responseModelSite`).
  const operationBodyName = deriveResponseName(op, pathModelBaseName);
  const fallback: FallbackResponseSink = { op, pathModelBaseName, opLabel, ctx, rangeResponses: [] };
  // Each classified body's schema, for resolving an overridden `dataPath`
  // through the document when the IR cannot answer.
  const bodySchemas = new Map<number, SchemaObject>();
  // The context each 2xx body's models were named under — `<Op>Response`,
  // or the component's shared name — the stem a later status code's body
  // steps from (`stepSecondaryBody`), and, for a component's, the name its
  // body is shared under.
  const bodyContexts = new Map<number, { context: string; component: string | undefined }>();
  // The item models this operation's success bodies settle against the
  // registry, by name (`ItemSettlement.kept`): the items of a later body
  // that repeat an earlier body's but for the model's own `deprecated`
  // share that body's model and are folded onto it as they are read
  // (#672), where the registry alone would step them to `<Op>ResponseItem`.
  // The Operation Object's own map when it has one (`ctx.kept`): another
  // path may read these bodies again. A rehearsal has none, and keeps this
  // reading's to itself.
  const settledItems = ctx.kept?.items ?? new Map<string, KeptDefinition>();

  // A `responses` that is not an object — `responses: "oops"`, `7`, `null`,
  // `[…]` — is no Responses Object, so no key could be read from it: it is
  // warned about once and read as absent, as for an operation that declares
  // none (#617).
  if (responses !== undefined && !isResponsesObject(responses, opLabel)) responses = undefined;
  // One pass over the map decides what the loop below reads, in document
  // order. An entry that is not an object — `200: "oops"`, `null`, `7`,
  // `true`, `[]` — is no Response Object and no Reference Object, so no
  // branch below could read it: it is warned about once, naming the
  // operation and the key, and left out, and the operation is read from its
  // other entries (#617). Only a key a branch reads is checked: an `x-` key
  // is an extension, which may hold anything, and a key OpenAPI does not
  // define is reported on its own (`readFallbackResponse`), whatever it
  // holds. Every 2xx, 3xx and error entry is then resolved once, here, and
  // the loop reads it from `resolvedResponses`. The bundler leaves `$ref:
  // '#/components/responses/…'` in place, and a Reference Object has no
  // `headers` or `content` of its own to read, so the ref is resolved before
  // either is — its sibling `description` read by `ctx.refSiblingDescriptions`,
  // an unresolvable one warned about once, and one whose chain ends on a
  // component that is no object (`Gone: []`) left out exactly as the inline
  // entry is, after the same warning (`resolveResponseRef`). Only a status
  // code one of the branches below reads is resolved here: `default` and a
  // `2XX` range are resolved as they are read (`readFallbackResponse`), an
  // `x-` extension is left as written, as nothing here reads it, and a 1xx
  // is read as written too.
  const entries: Array<[string, ResponseObject]> = [];
  const resolvedResponses = new Map<string, ResponseObject>();
  for (const [key, raw] of Object.entries(responses ?? {})) {
    const responseKey = classifyResponseKey(key);
    if (responseKey.kind !== 'extension' && responseKey.kind !== 'unrecognized') {
      const site = `${key} response of ${opLabel}`;
      if (!isResponseEntry(raw, site)) continue;
      if (responseKey.kind === 'status' && responseKey.code >= 200) {
        const resolved = resolveResponseRef<ResponseObject>(
          raw,
          ctx.componentResponses,
          site,
          ctx.refSiblingDescriptions,
        );
        if (resolved === undefined) continue;
        resolvedResponses.set(key, resolved);
      }
    }
    entries.push([key, raw]);
  }

  // The override is accepted or rejected once, before any body is
  // classified, against the primary response — the entry
  // `Operation.response` will describe, chosen here by the one rule
  // (`primaryResponseEntry`) — and every success body below is read with
  // that one decision (`overrideDecision`): a rejected override is handed
  // to no body, so a secondary 2xx is read exactly as detection reads it,
  // never kept as the wrapper the dropped override would have selected; an
  // accepted one applies to each body its `dataPath` reaches an array in.
  const successEntries: SuccessEntry[] = [...resolvedResponses.entries()]
    .map(([statusCode, resp]) => ({ code: Number(statusCode), resp }))
    .filter(({ code }) => code < 400)
    .map(({ code, resp }) => ({ code, pick: code < 300 ? primaryBodySchema(resp) : {} }));
  const primaryEntry = primaryResponseEntry(successEntries, componentSchemas);
  const overrideDecision = decidePaginationOverride(pagination, primaryEntry, componentSchemas);
  // The one reason the override cannot apply to the response, decided
  // before any body is read. It is reported from every exit below: an
  // operation without `responses` declares nothing an override could name
  // either.
  const overrideProblem = pagination.disabled ? undefined : overrideDecision.problem;

  // An operation without a `responses` object declares no success response,
  // so `response` is `unknown` here as it is for one that declares only
  // `default`, ranges or errors.
  if (!responses)
    return {
      response,
      errors,
      inlineModels,
      isPaginated,
      overrideProblem,
      componentBodies: componentBodyTypes,
      mounted,
    };

  for (const [statusCode, rawResponse] of entries) {
    // The whole key decides what it names (`classifyResponseKey`): `default`
    // and `1XX`–`5XX` are routed to their own fields, an `x-` extension is
    // skipped, and a key OpenAPI does not define (`6XX`, `600`) is warned
    // about and ignored. Only a three-digit 100–599 key reaches the branches
    // below, so no digit-prefixed key is ever read as a status code.
    const responseKey = classifyResponseKey(statusCode);
    if (responseKey.kind !== 'status') {
      readFallbackResponse(responseKey, statusCode, rawResponse, fallback);
      continue;
    }
    const code = responseKey.code;
    // The entry as a diagnostic names it, for a `content` that is no map
    // (`extractResponseContents`).
    const responseSite = `the ${statusCode} response of ${opLabel}`;
    // Resolved above for every status code a branch below reads; a 1xx is
    // read as written.
    const resp = resolvedResponses.get(statusCode) ?? rawResponse;
    // Set when the response came from a component: its inline body is then
    // named after the component, shared by every operation that returns it —
    // at a status code, as `default` or in a range (`readFallbackResponse`
    // asks the same helper).
    const componentModelName = code >= 200 ? sharedResponseModelName(rawResponse, ctx) : undefined;
    // The name this entry's own inline body is materialized under: the error
    // body's `<Op>Error<code>` for a 4xx/5xx, else `<Op>Response`.
    const bodyName = code >= 400 ? deriveErrorModelName(op, pathModelBaseName, code) : operationBodyName;
    // Where this response's secondary bodies and headers are named from: the
    // component's shared body name for a `$ref` into `components/responses`,
    // else `bodyName`.
    const site = responseModelSite(componentModelName, bodyName, ctx);
    // Headers belong to the status code they are declared on, success or
    // error alike: `Location` on a 201/302, `Retry-After` on a 429. A 1xx
    // response, which no branch below keeps, declares none worth
    // materializing models for; a fallback response's were read above.
    const headers =
      code >= 200 ? extractResponseHeaders(resp.headers, opLabel, code, ctx, site, responseSite) : undefined;
    // The response's own `description`, success or error alike. Blank text
    // counts as absent, the way an operation's summary is read, and the key is
    // only added when there is something to keep. A `$ref` into
    // `components/responses` was resolved above, so the component's own
    // `description` is read; a sibling written next to the `$ref` wins in an
    // OAS 3.1 document and is ignored in 3.0 (`ctx.refSiblingDescriptions`).
    const description = presentText(resp.description);

    if (code >= 200 && code < 300) {
      let extractedType: TypeRef = undescribedBodyType();
      // The body schema to classify: the JSON one when a JSON media type is
      // declared (`application/json` by essence, then `+json`), else — past
      // the binary and text media types typed below without a schema — the
      // first other media type that declares one. Either way it goes through
      // `classifyAndExtractResponse`, so its inline models are created and
      // the response never references a model the parser did not emit.
      // The fixed-order pick (`primaryBodySchema`): `primaryContentType` is
      // the media type `extractedType` is read from, as written, so its
      // `contents` entry can share that TypeRef instead of re-deriving it.
      const pick = primaryBodySchema(resp);
      const bodySchema = pick.schema;
      const primaryContentType = pick.contentType;
      if (pick.type) extractedType = pick.type;
      if (bodySchema) {
        const contextName = componentModelName ?? deriveResponseName(op, pathModelBaseName);
        // The override as decided above (`overrideDecision`): a rejected one
        // is handed to no body, and an accepted one hands its `dataPath` to
        // classification where it reaches an array in this body — the
        // primary's by the decision itself, a secondary's on its own shape
        // — so a secondary the path does not reach is read as detection
        // reads it.
        const dataPathOverride =
          pagination.disabled ||
          !overrideDecision.usable ||
          pagination.dataPath === undefined ||
          dataPathProblem(bodySchema, pagination.dataPath, componentSchemas) !== undefined
            ? undefined
            : pagination.dataPath;
        // When only the override can drive an iterator, a body it will not
        // page — every body once the override is rejected, or a secondary
        // its `dataPath` reaches no array in, or its `endOfIteration`
        // resolves in to no field of the fitting type — keeps a list
        // envelope as a plain response model, as under `disabled`, rather
        // than unwrapped for an iterator that never comes.
        const paginationDisabled =
          pagination.disabled === true ||
          (pagination.overrideOnly === true &&
            (!overrideDecision.usable ||
              (pagination.dataPath !== undefined && dataPathOverride === undefined) ||
              (pagination.endOfIteration !== undefined &&
                bodyEndOfIterationProblem(pagination.endOfIteration, bodySchema, componentSchemas) !== undefined)));
        // The primary body's array items are settled against the registry
        // (`typeInlineItems`); the dry run that reads a component response's
        // names (`bodyModelNames`) passes none and mints nothing into it, and
        // the one that reads an operation's own (`operationBodyModelNames`)
        // settles against a copy.
        const result = classifyAndExtractResponse(bodySchema, contextName, componentSchemas, {
          paginationDisabled,
          dataPathOverride,
          ...(ctx.registry && {
            settle: itemSettlement(
              ctx.registry,
              ctx,
              componentModelName === undefined ? settledItems : undefined,
              componentModelName,
            ),
          }),
        });
        // A component's body leaves the names the component gives up here
        // (`ResponseTypingContext.componentYields`, #712), as it is read and
        // before it meets any other body of the operation or any model of
        // the registry: every operation that mounts the component then holds
        // the one model, whichever is read first.
        if (componentModelName !== undefined) {
          if (!mounted.names.includes(componentModelName)) mounted.names.push(componentModelName);
          const given = ctx.componentYields?.get(componentModelName);
          if (given) yieldBodyNames(given, responseBodyRefs(result), responseBodyModels(result));
        }
        extractedType = result.response;
        bodyResults.set(code, result);
        bodySchemas.set(code, bodySchema);
        bodyContexts.set(code, { context: contextName, component: componentModelName });
      }
      // A 2xx after the primary names its secondary bodies for its status
      // code, as `stepSecondaryBody` names its primary body (#538); the
      // primary's keep the bare `<Op><MediaType>Response`.
      const contents = extractResponseContents(
        resp.content,
        responseSite,
        primaryContentType,
        extractedType,
        contentModelNaming(site, 'Response', code, code !== primaryEntry?.code),
        ctx,
        // A secondary body that repeats an earlier entry's but for the
        // model's own `deprecated` shares that entry's model (#672).
        ctx.kept?.secondaryBodies,
      );
      // The component's body wherever it is mounted, so an enum it is steps
      // by number, never by this status code (`collectInlineEnumsFromOperations`).
      if (componentModelName !== undefined) componentBodyTypes.push(extractedType);
      allSuccessResponses.push({
        statusCode: code,
        type: extractedType,
        ...(headers && { headers }),
        ...(description && { description }),
        ...contents,
      });
    } else if (code >= 300 && code < 400) {
      // 3xx redirects — include so emitter can detect redirect endpoints. The
      // type is not read from any media type, so every content entry is typed
      // on its own. A component's JSON body is still the component's body
      // (`CardResponse`), deferred as at a `404` or `default` site, so every
      // operation that returns the component shares one model of it whatever
      // the key it mounts it at; the entry's own type stays `unknown`.
      const json = componentModelName === undefined ? undefined : jsonResponseSchema(resp);
      const targets: Array<{ type?: TypeRef }> = [];
      const contents = extractResponseContents(
        resp.content,
        responseSite,
        json?.contentType,
        json && typeFallbackBody(json.schema, componentModelName!, String(code), fallback, targets, componentModelName),
        contentModelNaming(site, 'Response', code),
        ctx,
        ctx.kept?.secondaryBodies,
      );
      const own = json && contents?.contents.find((content) => content.contentType === json.contentType);
      if (own) targets.push(own);
      allSuccessResponses.push({
        statusCode: code,
        type: undescribedBodyType(),
        ...(headers && { headers }),
        ...(description && { description }),
        ...contents,
      });
    } else if (code >= 400) {
      const json = jsonResponseSchema(resp);
      // The entry is filled in place: an inline body is materialized under an
      // operation-qualified name — or the component's, for a `$ref` response
      // — once every operation has been read, and its `type` lands on this
      // very object (`typeErrorBody`). The content entry the body was read
      // from shares that TypeRef, so it joins the targets below.
      const entry: ErrorResponse = { statusCode: code, type: undefined };
      const targets: Array<{ type?: TypeRef }> = [entry];
      const type = json
        ? typeErrorBody(json.schema, componentModelName ?? bodyName, code, ctx, targets, componentModelName)
        : undefined;
      entry.type = type;
      const contents = extractResponseContents(
        resp.content,
        responseSite,
        json?.contentType,
        type,
        contentModelNaming(site, 'Error', code),
        ctx,
      );
      // An error's `type` is its JSON body by definition — `application/json`,
      // else a `+json` media type (`jsonResponseSchema`) — so the lists are kept
      // only when they say something `type` does not: another media type, a
      // JSON body `type` could not be read from, or a JSON media type that is
      // not the plain `application/json` a reader would otherwise assume. The
      // common lone `application/json` with a schema keeps its shape.
      const beyondType =
        contents &&
        (json?.contentType !== 'application/json' || contents.contents.some((content) => content.type !== type))
          ? contents
          : undefined;
      if (headers) entry.headers = headers;
      if (description) entry.description = description;
      if (beyondType) {
        entry.contentTypes = beyondType.contentTypes;
        entry.contents = beyondType.contents;
        const own = beyondType.contents.find((content) => content.contentType === json?.contentType);
        if (own) targets.push(own);
      }
      errors.push(entry);
    }
  }

  // The primary response was chosen before any body was read
  // (`primaryResponseEntry`: the lowest 2xx with a typed body, else the
  // lowest declared code — the rule the override was decided by), and its
  // entry is read here: type, headers, media types, description. With no
  // 2xx or 3xx at all, `response` stays `unknown` — the type of a body the
  // document does not describe — with no headers, description or media
  // types; a `2XX` range or `default` body is never promoted into it.
  const primaryStatus = primaryEntry?.code;
  const primary = allSuccessResponses.find((entry) => entry.statusCode === primaryStatus);
  if (primary) {
    response = primary.type;
    responseHeaders = primary.headers;
    responseContentTypes = primary.contentTypes;
    responseContents = primary.contents;
    // The operation-level description is the primary response's — the same
    // entry `response` and `responseHeaders` come from.
    responseDescription = primary.description;
  }

  // The paging fields describe `response`, so they come from the primary's
  // body — not from whichever 2xx body happened to be read last.
  const primaryBody = primaryStatus === undefined ? undefined : bodyResults.get(primaryStatus);
  if (primaryBody) {
    isPaginated = primaryBody.isPaginated;
    dataPath = primaryBody.dataPath;
    dataDescription = primaryBody.dataDescription;
    itemType = primaryBody.itemType;
    envelopeFields = primaryBody.envelopeFields;
    endOfIteration = primaryBody.endOfIteration;
    envelopeCompanions = primaryBody.envelopeCompanions;
    unpagedEnvelope = primaryBody.unpagedEnvelope;
  }
  // The primary's companions are the component's when its body is.
  const primaryComponent = primaryStatus === undefined ? undefined : bodyContexts.get(primaryStatus)?.component;
  if (primaryComponent !== undefined) {
    mounted.models.push(...(envelopeCompanions ?? []).flatMap((companion) => companion.models));
  }

  // Keep the models of every 2xx body: `successResponses` references each of
  // them, so keeping only one body's would leave the others dangling. Every
  // status derives the same `<Op>Response` context name, so the primary's
  // definition — the one `response` points at — goes first; the other bodies
  // follow in status order, each named for itself before it is merged
  // (`stepSecondaryBody`): the operation's own body moves to its own stem —
  // the one an earlier status code's body of its shape took, else
  // `<Op>Response<code>`, then a number — whatever the kept bodies hold, so
  // its `successResponses` entry keeps the shape its status code declared
  // under a name no other status code's body decides. A model of a later
  // body the kept one shares (`shapeFingerprint`: the model's own
  // `deprecated` apart) resolves to the kept definition silently — the kept
  // definition going live when only the flag tells the two apart, as a live
  // copy owns a shared name across operations in the merge passes, so a
  // live 202 body identical to a deprecated 200 body keeps a live `Pet`
  // with the 200's references and the 202's documentation (the model's
  // `description`, `externalDocs` and extensions, each field's text, link,
  // examples and extensions, and what an inline enum in a field's type
  // lifts: the first live copy's in status order, as the merge passes keep
  // a live copy's definition; #673), deprecating either
  // copy leaves no trace, and the model is deprecated only when every copy
  // is (#630); only a clash on a model the stem does not name — a field more,
  // a field's own flag, a limit — is still resolved to the kept definition,
  // with a warning. The
  // models only a dropped copy referenced go with it (`reachedModels`): the
  // primary's models are all read — `response`, the paging fields and their
  // companions — while another status is read only through its
  // `successResponses` entry, so of its models only those the entry's type
  // still reaches are kept, rather than kept with nothing referencing them.
  const bodiesByPrimacy = [...bodyResults.entries()].sort(([a], [b]) => {
    if (a === primaryStatus) return -1;
    if (b === primaryStatus) return 1;
    return a - b;
  });
  const keptByName = new Map<string, { model: Model; status: number }>();
  // The stem each of the operation's own later bodies settled on, by its
  // shape (`bodyShapeKey`), so a later body of that shape settles on it too;
  // and the name each component response's body takes, which such a body
  // steps past whichever operation returning the component is read first.
  const settledStems = new Map<string, string>();
  const componentBodies = new Set(ctx.componentResponseModelNames?.values());
  for (const [status, result] of bodiesByPrimacy) {
    const { context, component } = bodyContexts.get(status)!;
    if (status !== primaryStatus) {
      // A body that shared the items an earlier later body's step has moved
      // since follows them before it is named for itself.
      followMovedItems(result, settledItems);
      const key =
        component !== undefined ? undefined : bodyShapeKey(bodySchemas.get(status)!, context, componentSchemas);
      const ownBody = key === undefined ? undefined : { stems: settledStems, key, componentBodies };
      // A component's body has left what the component gives up already;
      // what the operation gives up is none of its names.
      stepSecondaryBody(
        result,
        context,
        status,
        keptByName,
        ctx.registry,
        ownBody,
        component === undefined ? ctx.yields : undefined,
      );
    }
    // The operation's own body leaves what the operation gives up before
    // it meets the other bodies by name, as a component's has left what the
    // component gives up: the two answer for one name apart (#712), so a
    // model of this body that leaves `GetPetResponseOwner` is never folded
    // onto, or dropped beside, a mounted body's that keeps it. Every name
    // moved here is moved once; the rest — the request body's — follow
    // when the operation is built (`buildOperation`).
    if (component === undefined && ctx.yields) {
      yieldBodyNames(ctx.yields, responseBodyRefs(result), responseBodyModels(result));
    }
    const reached =
      status === primaryStatus ? undefined : reachedModels(result.response, result.inlineModels, keptByName);
    for (const model of result.inlineModels) {
      if (reached && !reached.has(model)) continue;
      const kept = keptByName.get(model.name);
      // A model of the operation's own body that a mounted component's
      // model of its name stands in for is still the operation's to answer
      // for (`MountedComponentBodies.shadowed`).
      if (kept && component === undefined && bodyContexts.get(kept.status)?.component !== undefined) {
        mounted.shadowed.push(model);
      }
      if (!kept) {
        keptByName.set(model.name, { model, status });
        inlineModels.push(model);
        if (component !== undefined) mounted.models.push(model);
      } else if (shapeFingerprint(kept.model) !== shapeFingerprint(model)) {
        console.warn(
          `[oagen] Warning: Inline model "${model.name}" from the ${status} response has different fields than the ${kept.status} response's — using the ${kept.status} response's`,
        );
      } else {
        // Identical but for the model's own flag: the shared model is live
        // while any copy is (#630). The kept definition stays — its
        // references with it: an explicit `$ref` the primary wrote where
        // this body nests an inline object of the same name, repointed
        // apart by the merge passes — and, deprecated beside a live copy,
        // goes live, documented as this first live copy is (`foldLiveCopy`,
        // through `takeModelDocumentation`): the model and each of its
        // fields, as the merge passes keep a live copy's definition across
        // operations (#673: the fields kept the deprecated copy's text);
        // the live copy's object never replaces it. A model nested in the
        // body is a model of this loop too, kept by its own flag. The items
        // of an array body never get here as a second copy: they were
        // folded by this very rule as they were settled (`settledItems`,
        // #672).
        foldLiveCopy(kept.model, model);
      }
    }
  }

  // An explicit `dataPath` the decision accepted names the array the
  // iterator yields from, so its element type — not the wrapper — must
  // become `itemType`. It is resolved against the primary body, whose models
  // (companions included) are the ones retained above, so the item type it
  // selects always has its model — or is a placeholder until the settle, when
  // the path crosses a pending reference (`resolveOverrideItemType`). An
  // accepted `dataPath` reached an array in the body the decision was made
  // against, which is this one: a body an array is reached in is typed, and
  // the lowest typed 2xx is the primary.
  const primarySchema = primaryStatus === undefined ? undefined : bodySchemas.get(primaryStatus);
  if (
    primaryStatus !== undefined &&
    primaryBody &&
    primarySchema &&
    pagination.dataPath !== undefined &&
    !pagination.disabled &&
    overrideDecision.usable
  ) {
    const resolved = resolveOverrideItemType(
      primaryBody,
      primarySchema,
      deriveResponseName(op, pathModelBaseName),
      pagination.dataPath,
      pagination.componentModels ?? [],
      componentSchemas,
      ctx.registry &&
        itemSettlement(ctx.registry, ctx, primaryComponent !== undefined ? undefined : settledItems, primaryComponent),
    );
    if (resolved) {
      overrideItemType = resolved.itemType;
      for (const model of resolved.inlineModels) {
        if (keptByName.has(model.name)) continue;
        keptByName.set(model.name, { model, status: primaryStatus });
        inlineModels.push(model);
        if (primaryComponent !== undefined) mounted.models.push(model);
      }
    }
  }

  const successResponses = allSuccessResponses.length > 1 ? allSuccessResponses : undefined;

  return {
    response,
    responseHeaders,
    responseContentTypes,
    responseContents,
    responseDescription,
    responseStatusCode: primaryStatus,
    successResponses,
    errors,
    defaultResponse: fallback.defaultResponse,
    rangeResponses: fallback.rangeResponses.length > 0 ? fallback.rangeResponses : undefined,
    inlineModels,
    isPaginated,
    dataPath,
    dataDescription,
    itemType,
    envelopeFields,
    endOfIteration,
    overrideItemType,
    overrideProblem,
    envelopeCompanions,
    unpagedEnvelope,
    componentBodies: componentBodyTypes,
    mounted,
  };
}

/**
 * What the 2xx bodies an operation mounts from `components/responses`
 * contribute to its reading (`extractResponses`), told from the operation's
 * own by identity, never by name (#712): a name such a body takes from the
 * document — `GetPetResponse` from `object: get_pet_response` — can be the
 * very name the operation, or another one, mints from its stem, and a list
 * of the components' names took both for the component's (Michael, #724:
 * `getPet`'s own response lost its claim to the name, and its fields in the
 * merge, as soon as a component's body pinned that const).
 */
interface MountedComponentBodies {
  /** The model name each mounted component's body is shared under (`sharedResponseModelName`), once each. */
  names: string[];
  /** Every model of the reading a mounted body minted: the body's own, its array items, and the envelope companions when the primary response is a component's. */
  models: Model[];
  /**
   * Each model of the operation's own bodies a mounted body's model of its
   * name stands in for in the reading — folded onto it, or dropped beside
   * it with a warning — and so not among the reading's models, though the
   * operation still holds the name for it.
   */
  shadowed: Model[];
}

/** The type references a response body is read through: its type, its item type, and the list envelope's fields and companions. */
function responseBodyRefs(body: ResponseExtractionResult): TypeRef[] {
  return [
    body.response,
    ...(body.itemType ? [body.itemType] : []),
    ...(body.envelopeFields ?? []).map((field) => field.type),
    ...(body.envelopeCompanions ?? []).map((companion) => companion.field.type),
  ];
}

/** Every model a response body mints, its envelope companions' included. */
function responseBodyModels(body: ResponseExtractionResult): Model[] {
  return [...body.inlineModels, ...(body.envelopeCompanions ?? []).flatMap((companion) => companion.models)];
}

/**
 * The models of a reading that are the operation's own: its request body's,
 * its success bodies' and its envelope companions', less every one a
 * mounted component's body minted (`MountedComponentBodies.models`).
 */
function ownBodyModels(
  inlineModels: readonly Model[],
  companions: readonly EnvelopeCompanion[],
  mounted: MountedComponentBodies,
): Model[] {
  const components = new Set(mounted.models);
  return [...inlineModels, ...companions.flatMap((companion) => companion.models)].filter(
    (model) => !components.has(model),
  );
}

/**
 * Repoint `result`, a later status code's body, to the settled items a
 * later body's step moved: every definition of `settled` — the item models
 * the Operation Object's success bodies settled, each filed under the name
 * it settled on — that no longer carries that name. An array body's items
 * that repeat an earlier body's — identically, or but for the model's own
 * `deprecated` (#672) — share that body's model through the registry and
 * mint none, so the body holds the shared model's name and nothing else;
 * when `stepSecondaryBody` then moves the model for the body that minted it
 * (a `201`'s `ListPetsResponseItem` beside a primary whose nested `item`
 * object holds that name, moved to `ListPetsResponse201Item`), the sharing
 * body follows, where it was left naming whatever the primary keeps under
 * the old name — and so does the same body read again from another path
 * that `$ref`s the Path Item, which finds the registry still holding the
 * old name. A name the body mints a model of is its own and is left to its
 * own step; an explicit `$ref` to a component and a reference an `allOf`
 * merge copied stay as written, as in `stepSecondaryBody`.
 */
function followMovedItems(result: ResponseExtractionResult, settled: ReadonlyMap<string, KeptDefinition>): void {
  const own = new Set(result.inlineModels.map((model) => model.name));
  const moved = new Map<string, string>();
  for (const [name, { model }] of settled) if (model.name !== name && !own.has(name)) moved.set(name, model.name);
  if (moved.size === 0) return;
  const admit = (ref: ModelRef): boolean => !isComponentModelRef(ref) && !isInheritedModelRef(ref);
  renameTypeRefModels(result.response, moved, admit);
  for (const model of result.inlineModels) renameModelRefs(model, moved, admit);
}

/**
 * The models of `own` — one 2xx body's — that `root`, the body's type, still
 * reaches once every name an earlier status kept resolves to that status's
 * model. A reached name's own model is in the set whatever the name's
 * fate, so a copy another status's model replaces is still compared with it
 * (and warned about when the shapes differ); the walk then continues through
 * the model the name resolves to — the kept one when there is one, since its
 * fields are what the reference reads — so a model only the replaced copy
 * referenced is not reached. A name no body minted is a component's and is
 * not followed; every own model of a name is read, so two of one name would
 * both be reached.
 */
function reachedModels(root: TypeRef, own: readonly Model[], kept: ReadonlyMap<string, { model: Model }>): Set<Model> {
  const ownByName = new Map<string, Model[]>();
  for (const model of own) {
    const models = ownByName.get(model.name);
    if (models) models.push(model);
    else ownByName.set(model.name, [model]);
  }
  const reached = new Set<Model>();
  const visited = new Set<string>();
  const queue = collectModelRefs(root);
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (visited.has(name)) continue;
    visited.add(name);
    const ownModels = ownByName.get(name) ?? [];
    for (const model of ownModels) reached.add(model);
    const resolved = kept.get(name)?.model ?? ownModels[0];
    if (!resolved) continue;
    for (const field of resolved.fields) queue.push(...collectModelRefs(field.type));
  }
  return reached;
}

/**
 * Name a later status code's body for itself before its models are merged with
 * the kept ones (workos/oagen#435). The operation's own body (`ownBody` given)
 * was read under the primary's context, `<Op>Response`, and always moves off
 * it, whatever the primary or an earlier status code holds: to the stem an
 * earlier status code settled on for a body of its shape (`bodyShapeKey`), so a
 * 202 identical to the 201 shares `CreatePetResponse201`; else to its status
 * code (`CreatePetResponse201`), then a number (`CreatePetResponse2`, `…3`, …),
 * the chain the entry's secondary media-type bodies step through too
 * (`deferredNamingStem`, `later`: `CreatePetApplicationYamlResponse201`), a
 * candidate being taken when no name it would give is kept under another
 * shape (`shapeFingerprint`: the kept model's own `deprecated` apart, so a
 * copy identical but for the flag takes the name and the caller folds it
 * onto the kept definition, live while any copy is, #630), or owned in the
 * spec-wide registry by a component
 * or another operation, under a shape the owner does not share
 * (`ownerShares`; a name the operation gives up to another operation is read
 * there under the name it takes instead, `yields`, #683), nor is a component
 * response's body,
 * whichever operation returning it is read first (`CardResponse3` for `card`'s
 * 201 past a component `Card` at `CardResponse2` when a schema owns
 * `CardResponse201`). So no edit to the primary renames it: a 201 identical to
 * the 200 is `CreatePetResponse201` beside `CreatePetResponse`, and a field
 * added to either is an additive change to that one's model, never a move
 * between the two. Two bodies keep the names they were read under unless one of
 * them clashes: a component response's (`ownBody` absent), which is the
 * component's wherever it is mounted, and an array body or a list envelope
 * unwrapped to its items, whose items were settled against the registry as they
 * were read (`typeInlineItems`). Every model the body reaches that its context
 * names moves with it (`CreatePetResponse201Owner`), and so does every inline
 * enum those models and the entry's type carry (`CreatePetResponse201Status`,
 * `CreatePetResponse201OwnerRole`), so each is named under the model it sits
 * in; a model the context does not name (a settled item, `CreatePetItem`; a
 * titled variant) keeps its name, and so does a `$ref` to a component enum,
 * which carries no values. The entry's type and the models' fields are
 * rewritten in place, so the `contents` entry that shares the type follows.
 * Only references the body itself minted are repointed — by identity, never by
 * name alone: an explicit `$ref` to a same-named component
 * (`isComponentModelRef`) and a reference an `allOf` merge copied from another
 * component's field (`isInheritedModelRef`) stay as written, the filter the
 * merge passes hand the same rewriters. Returns whether anything moved: nothing
 * does for a body with no model its context names, nor for one of the two kept
 * bodies above when none of its names clashes; a clash on a model the context
 * does not name is then reported by the caller as before.
 */
function stepSecondaryBody(
  result: ResponseExtractionResult,
  context: string,
  status: number,
  kept: ReadonlyMap<string, { model: Model; status: number }>,
  registry: InlineModelRegistry | undefined,
  /**
   * Set for the operation's own body, absent for a component's: the stem
   * each of its earlier later bodies settled on, by shape (`bodyShapeKey`;
   * `key` is this body's), and the name each component response's body takes.
   */
  ownBody?: { stems: Map<string, string>; key: string; componentBodies: ReadonlySet<string> },
  /**
   * The names the operation gives up to another operation
   * (`resolveBodyNameYields`, #683). A model that would take one is read in
   * the registry under the name it ends with, so the other operation's
   * model of the name it gives up is no clash, whichever of the two is read
   * first, and the body never steps for it.
   */
  yields?: BodyNameYields,
): boolean {
  const clashes = (model: Model, name: string): boolean => {
    // A component response's body was named before any operation is read
    // (`resolveComponentResponseModelNames`), so the operation's own body
    // steps past it whether or not an operation returning it came first.
    if (ownBody?.componentBodies.has(name)) return true;
    // A kept model's shape is read with its own `deprecated` apart: a copy
    // identical to it but for the flag is folded onto the kept definition by
    // the caller (#630), not stepped past.
    const keptModel = kept.get(name)?.model;
    if (keptModel && shapeFingerprint(keptModel) !== shapeFingerprint(model)) return true;
    const owner = registry?.get(yields?.get(name) ?? name);
    return owner !== undefined && !ownerShares(owner, model, modelFingerprint(model));
  };
  // Reached through the body's own models, not the kept ones: the body
  // keeps its root once it steps, so everything under that root is its.
  const own = reachedModels(result.response, result.inlineModels, new Map());
  // A name the context names carries it: as a prefix (the root, a nested
  // object `…Owner`, a nested variant `…Shape`, a field's enum `…Status`),
  // as a suffix (a const-named variant, `Square…` — `deriveModelName`) or in
  // between (a const-named nested variant, `Square…Shape`); it moves by that
  // one occurrence. A settled item (`<Op>Item`) and a titled variant do not
  // carry it.
  const namedByContext = (name: string): boolean => name.includes(context);
  const movedTo = (name: string, stem: string): string => name.replace(context, stem);
  const named = [...own].filter((model) => namedByContext(model.name));
  const root = result.response.kind === 'nullable' ? result.response.inner : result.response;
  const always = ownBody !== undefined && root.kind !== 'array';
  if (named.length === 0 || (!always && !named.some((model) => clashes(model, model.name)))) return false;

  // A body of an earlier one's shape takes that one's stem as it stands:
  // moved under it, it gives the very models that body keeps there.
  const earlier = always ? ownBody?.stems.get(ownBody.key) : undefined;
  const under = (stem: string): Map<Model, string> => new Map(named.map((model) => [model, movedTo(model.name, stem)]));
  let stem = earlier ?? `${context}${status}`;
  let names = under(stem);
  if (earlier === undefined) {
    // Unbounded on purpose: the kept names and the registry are finite and
    // every step is a new number, so a free stem is always reached.
    for (let n = 2; [...names].some(([model, name]) => clashes(model, name)); n++) {
      names = under((stem = numberedName(context, n)));
    }
    if (always) ownBody?.stems.set(ownBody.key, stem);
  }

  // Only a reference the body itself minted moves with it, by the
  // reference's identity rather than its name: an explicit `$ref` to a
  // same-named component (`isComponentModelRef`) and a reference an `allOf`
  // merge copied from another component's field (`isInheritedModelRef`)
  // stay as written, so `original: { $ref: CreatePetResponseOwner }` beside
  // an inline `owner` of that name keeps naming the component.
  const admit = (ref: ModelRef): boolean => !isComponentModelRef(ref) && !isInheritedModelRef(ref);
  // An inline enum carries its values on the reference, which a `$ref` to a
  // component enum does not. Every one is found before any is renamed, so a
  // reference two fields share moves once.
  const enums = new Set<EnumRef>();
  for (const ref of [result.response, ...named.flatMap(collectModelTypeRefs)]) {
    walkTypeRef(ref, {
      enum: (enumRef) => void (enumRef.values && namedByContext(enumRef.name) && enums.add(enumRef)),
    });
  }

  // Every reference moves through the one rewriter every rename site uses
  // (`renameTypeRefModels`, `renameModelRefs`), under the identity filter
  // above, so a union's `discriminator.mapping` follows the variant it
  // belongs to and never keeps naming the model that moved, and a `$ref`
  // left in place keeps its mapping entry.
  const byOldName = new Map([...names].map(([model, name]) => [model.name, name]));
  renameTypeRefModels(result.response, byOldName, admit);
  for (const model of own) renameModelRefs(model, byOldName, admit);
  for (const [model, name] of names) model.name = name;
  for (const enumRef of enums) enumRef.name = movedTo(enumRef.name, stem);
  return true;
}

/**
 * Shared with the inline-model merge passes, which decide whether two
 * same-named inline models are the same shape but for `deprecated` by it.
 */
export { modelFingerprint };
