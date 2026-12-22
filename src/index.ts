// Core IR
export type {
  ApiSpec,
  AuthScheme,
  DocumentTag,
  ExternalDocs,
  Extensions,
  ServerEntry,
  ServerVariable,
  Service,
  Operation,
  SecurityRequirement,
  SecurityRequirementSet,
  SuccessResponse,
  ResponseHeader,
  ResponseContent,
  ResponseBodyType,
  RequestBodyContent,
  FormEncoding,
  RequestBodyType,
  DefaultResponse,
  RangeResponse,
  StatusRange,
  PaginationMeta,
  PaginationStrategy,
  PaginationEndOfIteration,
  HttpMethod,
  Parameter,
  ParameterGroup,
  ParameterGroupVariant,
  TypeRef,
  PrimitiveType,
  ArrayType,
  ModelRef,
  EnumRef,
  LiteralType,
  UnionType,
  NullableType,
  MapType,
  Model,
  TypeParam,
  Field,
  Constraints,
  ConstraintSchema,
  PropertyEvaluation,
  Enum,
  EnumValue,
  ErrorResponse,
  Webhook,
  WebhookResponse,
  Callback,
} from './ir/types.js';

export {
  assertNever,
  callbackContext,
  typeRefConstraints,
  walkTypeRef,
  mapTypeRef,
  collectModelRefs,
  collectEnumRefs,
  collectModelTypeRefs,
  renameModelRefs,
  collectFieldDependencies,
  assignModelsToServices,
  validateModelHints,
  collectRequestBodyModels,
  collectResponseHeaders,
  collectResponseBodyTypes,
  collectAlternateRequestBodyContents,
  collectRequestBodyTypes,
  collectFallbackResponseTypes,
  collectWebhookTypeRefs,
  collectOperationTypeRefs,
} from './ir/types.js';

// Operation resolution
export type {
  OperationHint,
  OperationNaming,
  OperationResolution,
  PaginationHint,
  SplitHint,
  ResolvedOperation,
  ResolvedWrapper,
  ResolvedMethodCollision,
} from './ir/operation-hints.js';

export {
  resolveOperations,
  deriveMethodName,
  resolveMountTarget,
  findResolvedMethodCollisions,
} from './ir/operation-hints.js';

// Public-client surface
export type { PublicClientOptions, PublicClientSurface } from './ir/public-client.js';
export { PUBLIC_CLIENT_EXTENSION, isPublicClient, toPublicClientSurface } from './ir/public-client.js';

// SDK Behavior IR
export type {
  SdkBehavior,
  RetryPolicy,
  BackoffStrategy,
  ErrorPolicy,
  TelemetryPolicy,
  PaginationPolicy,
  IdempotencyPolicy,
  LoggingPolicy,
  LogEvent,
  UserAgentPolicy,
  AiAgentEnvVar,
  RequestGuardPolicy,
  TimeoutPolicy,
  DeepPartial,
} from './ir/sdk-behavior.js';

export { defaultSdkBehavior, mergeSdkBehavior } from './ir/sdk-behavior.js';

// Server URL templates, their RFC 3986 comparison form and server-list equality
export type { ResolvedServerUrl } from './ir/server-url.js';
export {
  baseUrlBeyondDefault,
  isDefaultServerEntry,
  isDefaultServerList,
  normalizeServerUrl,
  resolveServerUrl,
  serverListsEqual,
  serverUrlPlaceholders,
  serversOrDefault,
} from './ir/server-url.js';

// Parameter identity: location + name, a header's name case-folded
export type { ParameterLocation } from './ir/parameter-key.js';
export { foldHeaderName, foldParameterName, parameterKey } from './ir/parameter-key.js';
export { foldHttpAuthScheme } from './ir/http-auth-scheme.js';

// Errors
export {
  OagenError,
  CommandError,
  SpecParseError,
  ConfigError,
  ConfigLoadError,
  ConfigVersionMismatchError,
  ExtractorError,
  RegistryError,
  InternalError,
} from './errors.js';

// Generation
export type {
  GeneratedFile,
  EmitterContext,
  Emitter,
  FormatCommand,
  OperationsMap,
  OperationsMapEntry,
} from './engine/types.js';

export type {
  DiffReport,
  SourcePointers,
  Change,
  ModelAdded,
  ModelRemoved,
  ModelRenamed,
  ModelModified,
  FieldChange,
  VariantChange,
  EnumAdded,
  EnumRemoved,
  EnumRenamed,
  EnumModified,
  EnumValueChange,
  ServiceAdded,
  ServiceRemoved,
  ServiceModified,
  OperationAdded,
  OperationRemoved,
  OperationModified,
  WebhookAdded,
  WebhookRemoved,
  WebhookModified,
  ReceivedRequestModified,
  CallbackAdded,
  CallbackRemoved,
  CallbackModified,
  CallbackSite,
  CallbackParent,
  ParamChange,
  ParamLocation,
  ResponseContentTypesChange,
  ResponseHeaderChange,
  RequestBodyContentTypesChange,
  FormEncodingChange,
  BehaviorChange,
  ParamDefaultChanged,
  FieldDefaultChanged,
  DeprecatedChanged,
  DeprecatedNode,
  ExtensionsChanged,
  ExtensionsNode,
  SecurityChanged,
  SecurityNode,
  BaseUrlChanged,
  ServerAdded,
  ServerRemoved,
  ServerModified,
  ServerVariableChange,
  ServerChange,
  DocumentSecurityChanged,
  SecuritySchemeAdded,
  SecuritySchemeRemoved,
  SecuritySchemeModified,
  SecuritySchemeChange,
  SecuritySchemeChanged,
  DiffConfig,
  DiffApproval,
  DiffApprovalRecord,
  DiffApprovalTarget,
  ModelModifiedParts,
  EnumModifiedParts,
  OperationModifiedParts,
  ReceivedRequestParts,
  ServerModifiedParts,
  FieldChangeApproval,
  VariantChangeApproval,
  EnumValueChangeApproval,
  ParamChangeApproval,
  ReceivedParamChangeApproval,
  ApprovedEntries,
  DiffApprovalCount,
  ResponseHeaderChangeApproval,
  ResponseContentTypesChangeApproval,
  ServerVariableChangeApproval,
  ServerChangeApproval,
  DiffReportWithApprovals,
  ReviewedChange,
  ChangeApproval,
  BreakingPartApproval,
  DiffApprovals,
  UnmatchedDiffApproval,
  InvalidDiffApproval,
} from './differ/types.js';

// Core parse + generate
export { parseSpec } from './parser/parse.js';
export type { ParseOptions, OpenApiDocument } from './parser/parse.js';
export type { SchemaNameTransform } from './parser/schemas.js';
export { generate } from './engine/orchestrator.js';
export {
  generateFiles,
  buildEmitterContext,
  generateAllFiles,
  applyFileHeaders,
  collectReferencedNames,
} from './engine/generate-files.js';
export { integrateGeneratedFiles, mapFilesForTargetIntegration, treeShakeFiles } from './engine/integrate.js';
export { getEmitter, registerEmitter } from './engine/registry.js';
export { diffSpecs } from './differ/diff.js';
export type { WireApprovalRule } from './differ/wire-approvals.js';
export { diffApprovalsFail, explainDiffApprovals, hasDiffApprovals } from './differ/approvals.js';
export { buildDirectionIndex, directionOf } from './differ/direction.js';
export type { DirectionIndex, ModelDirection } from './differ/direction.js';

// Utilities
export type { AcronymStyle, Casing, CasingOptions } from './utils/naming.js';
export {
  createCasing,
  toSnakeCase,
  toCamelCase,
  toPascalCase,
  toKebabCase,
  toUpperSnakeCase,
  stripBackendPrefixes,
  cleanSchemaName,
  ACRONYM_SET,
} from './utils/naming.js';
export { planOperation } from './engine/operation-plan.js';
export type { OperationPlan } from './engine/operation-plan.js';

// Escape spec-controlled free-text before interpolating it into generated
// source. `escapeBlockComment` neutralizes block-comment terminators so
// descriptions cannot break out of doc comments; `sanitizeIdentifier` strips
// characters that would let free-text (e.g. `info.title`) break out of an
// identifier position such as a generated class name.
export { escapeBlockComment, sanitizeIdentifier } from './utils/escape.js';

// Config typing for emitter projects
export type { OagenConfig } from './cli/config-loader.js';

// Snippet emitters — render call-site samples per resolved operation for use
// in REST API documentation, partner tooling, and other spec-driven docs.
export type { SnippetEmitter, SnippetResult, ExampleBuilder, SnippetArg, CollectedArgs } from './snippets/index.js';
export {
  createExampleBuilder,
  runSnippetEmitters,
  snippetResultsToFiles,
  collectSnippetArgs,
  collectWrapperArgs,
  hiddenParamSet,
} from './snippets/index.js';
