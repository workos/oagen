import type {
  AuthScheme,
  Constraints,
  Extensions,
  Operation,
  SecurityRequirementSet,
  StatusRange,
} from '../ir/types.js';
import type { ParameterLocation } from '../ir/parameter-key.js';

export interface DiffReport {
  oldVersion: string;
  newVersion: string;
  changes: Change[];
  /**
   * Cross-cutting events that a type signature does not show: a parameter or
   * field default changing observable behavior for callers who never set it
   * explicitly (breaking), an IR node becoming or ceasing to be deprecated
   * (additive), the security requirements a request must satisfy changing
   * (either), or a security scheme definition those requirements name
   * being added, removed or modified (either). Surfaced separately so
   * PR-description and changelog tooling can call them out even when the
   * shapes in `changes` are otherwise unchanged. Every entry here mirrors a
   * flag, a nested entry or a security scheme change in `changes`, so the
   * totals in `summary` count each event once.
   */
  behaviorChanges: BehaviorChange[];
  summary: {
    added: number;
    removed: number;
    /**
     * The `model-renamed` and `enum-renamed` changes (#868). Present only
     * when there is at least one, so a report without a rename has the
     * keys that it had before the kinds existed. Each change is in exactly
     * one of `added`, `removed`, `renamed` and `modified`.
     */
    renamed?: number;
    modified: number;
    breaking: number;
    additive: number;
    behaviorChanges: number;
  };
}

/** RFC 6901 locations in the bundled, overlaid documents. The CLI
 * supplies the side(s) that declare the changed node. IR-only comparisons
 * have no source documents. */
export interface SourcePointers {
  oldPointer?: string;
  newPointer?: string;
}

export type BehaviorChange =
  | ParamDefaultChanged
  | FieldDefaultChanged
  | DeprecatedChanged
  | SecurityChanged
  | SecuritySchemeChanged
  | ExtensionsChanged;

/** A default on a field a caller can omit. Response-only defaults stay in the field changes. */
export interface FieldDefaultChanged extends SourcePointers {
  kind: 'field-default-changed';
  modelName: string;
  fieldName: string;
  /** Serialized values, with null for an absent default and 'null' for an explicit null. */
  oldDefault: string | null;
  newDefault: string | null;
  classification: 'breaking';
}

export interface ParamDefaultChanged extends SourcePointers {
  kind: 'param-default-changed';
  /** Service name (e.g. 'authorization', 'accounts'). */
  serviceName: string;
  /** Operation name within the service. */
  operationName: string;
  /** Parameter name (e.g. 'order', 'limit'). */
  paramName: string;
  /** Where the parameter lives; kept in step with `ParamChange.paramLocation`. */
  paramLocation: ParamLocation;
  /** Old default value as a string, or null if previously unset. */
  oldDefault: string | null;
  /** New default value as a string, or null if now unset. */
  newDefault: string | null;
  classification: 'breaking';
}

/**
 * An IR node became deprecated, or stopped being deprecated. The node is still
 * there with the same shape, so nothing a caller compiles against changes and
 * the event is additive; it is surfaced here, beside the `deprecatedChanged`
 * flag or `*-deprecated-changed` entry on the owning change, so a changelog
 * can say it. `oldDeprecated`/`newDeprecated` are copied from that change,
 * which carries them beside its flag. `undefined` and `false` both read as
 * not deprecated, as the parser only ever writes `true`.
 */
export type DeprecatedChanged = SourcePointers & {
  kind: 'deprecated-changed';
  /** Whether the node was deprecated in the old spec. Always the opposite of `newDeprecated`. */
  oldDeprecated: boolean;
  /** Whether the node is deprecated in the new spec. */
  newDeprecated: boolean;
  classification: 'additive';
} & DeprecatedNode;

/** Which IR node a `deprecated-changed` entry is about, named the way the owning change names it. */
export type DeprecatedNode =
  | { node: 'operation'; serviceName: string; operationName: string }
  | {
      node: 'parameter';
      serviceName: string;
      operationName: string;
      paramName: string;
      paramLocation: ParamLocation;
    }
  | {
      node: 'response-header';
      serviceName: string;
      operationName: string;
      /** The header's name as written in the new spec. */
      headerName: string;
      /** The response entry's status code, as on `ResponseHeaderChange`; unset for a fallback response. */
      statusCode?: number;
      /** Set instead of `statusCode` for the `default` or a range response. */
      fallback?: 'default' | StatusRange;
    }
  | { node: 'model'; modelName: string }
  | { node: 'field'; modelName: string; fieldName: string }
  | { node: 'envelope-field'; serviceName: string; operationName: string; fieldName: string }
  | { node: 'enum'; enumName: string }
  | { node: 'enum-value'; enumName: string; valueName: string }
  | { node: 'webhook'; name: string; httpMethod: string }
  | {
      node: 'webhook-parameter';
      name: string;
      httpMethod: string;
      paramName: string;
      paramLocation: ParamLocation;
    }
  // A callback and its parameter, named by the triple that identifies the
  // callback and the site the owning `callback-modified` change carries (#382).
  | ({ node: 'callback'; name: string; expression: string; httpMethod: string } & CallbackSite)
  | ({
      node: 'callback-parameter';
      name: string;
      expression: string;
      httpMethod: string;
      paramName: string;
      paramLocation: ParamLocation;
    } & CallbackSite);

/**
 * The security requirements a node's requests must satisfy changed. Mirrors
 * the document-level `security-changed` change (`node: 'document'`) and the
 * `securityChanged` flag on an `operation-modified` or `webhook-modified`
 * change, copying `oldSecurity`/`newSecurity` from it. The classification is
 * the security change's own — `classifySecurityChange` on the two lists,
 * read from the caller's side for an operation and from the receiver's side
 * for a webhook or a callback, and for the document as
 * `DocumentSecurityChanged` says — not the owning change's, which may be
 * breaking for another reason.
 */
export type SecurityChanged = SourcePointers & {
  kind: 'security-changed';
  oldSecurity: SecurityRequirementSet[];
  newSecurity: SecurityRequirementSet[];
  classification: 'additive' | 'breaking';
} & SecurityNode;

/** Which node a `security-changed` entry is about, named the way the owning change names it. */
export type SecurityNode =
  | { node: 'document' }
  | { node: 'operation'; serviceName: string; operationName: string }
  | { node: 'webhook'; name: string; httpMethod: string }
  | ({ node: 'callback'; name: string; expression: string; httpMethod: string } & CallbackSite);

/**
 * A security scheme definition — `ApiSpec.auth`, the parsed
 * `components.securitySchemes` — was added, removed or modified (#384).
 * Mirrors every `security-scheme-added`, `security-scheme-removed` and
 * `security-scheme-modified` change, one entry each, listed beside the
 * `security-changed` entries: `oldScheme` is present when the old document
 * declares the scheme and `newScheme` when the new one does, so an added
 * scheme carries `newScheme` alone, a removed one `oldScheme` alone and a
 * modified one both. The classification is copied from the change.
 */
export interface SecuritySchemeChanged extends SourcePointers {
  kind: 'security-scheme-changed';
  /** The key under `components.securitySchemes`, as the requirements name it. */
  schemeName: string;
  /** The definition as the old document declared it; absent when it did not. */
  oldScheme?: AuthScheme;
  /** The definition as the new document declares it; absent when it does not. */
  newScheme?: AuthScheme;
  classification: 'additive' | 'breaking';
}

/**
 * An IR node's `extensions` — the `x-*` keys of the object it was built
 * from — changed: a key added, removed or given another value (compared
 * deeply, key order aside; an absent key and an empty object are the
 * same). The node is still there with the same shape, so nothing a caller
 * compiles against changes and the event is additive; it is surfaced here,
 * beside the `extensionsChanged` flag or `field-extensions-changed` entry
 * on the owning change, since an emitter may derive behavior from a key it
 * knows (`x-idempotent`, say) and a changelog has to say it.
 * `oldExtensions`/`newExtensions` are copied from that change: each is the
 * node's `extensions` on that side, absent when the node had none there.
 */
export type ExtensionsChanged = SourcePointers & {
  kind: 'extensions-changed';
  oldExtensions?: Extensions;
  newExtensions?: Extensions;
  classification: 'additive';
} & ExtensionsNode;

/**
 * Which IR node an `extensions-changed` entry is about, named the way the
 * owning change names it. One entry kind per carrier of `extensions`: an
 * operation, a model, a model's field, an enum, and a list envelope's field
 * (`Operation.pagination.envelopeFields`, which sits on no model).
 */
export type ExtensionsNode =
  | { node: 'operation'; serviceName: string; operationName: string }
  | { node: 'model'; modelName: string }
  | { node: 'field'; modelName: string; fieldName: string }
  | { node: 'enum'; enumName: string }
  | { node: 'envelope-field'; serviceName: string; operationName: string; fieldName: string };

export type Change =
  | ModelAdded
  | ModelRemoved
  | ModelRenamed
  | ModelModified
  | EnumAdded
  | EnumRemoved
  | EnumRenamed
  | EnumModified
  | ServiceAdded
  | ServiceRemoved
  | ServiceModified
  | OperationAdded
  | OperationRemoved
  | OperationModified
  | BaseUrlChanged
  | ServerAdded
  | ServerRemoved
  | ServerModified
  | DocumentSecurityChanged
  | SecuritySchemeAdded
  | SecuritySchemeRemoved
  | SecuritySchemeModified
  | WebhookAdded
  | WebhookRemoved
  | WebhookModified
  | CallbackAdded
  | CallbackRemoved
  | CallbackModified;

export interface ModelAdded extends SourcePointers {
  kind: 'model-added';
  name: string;
  classification: 'additive';
}

export interface ModelRemoved extends SourcePointers {
  kind: 'model-removed';
  name: string;
  classification: 'breaking';
}

/**
 * A model that only changed its name (#868). The old document declares
 * `oldName` and the new document does not. The new document declares
 * `newName` and the old document does not. The two models are one shape
 * (`oneShape`), and `newName` is in the place of `oldName` in each place
 * that the two documents share (`detectRenames`).
 *
 * The change replaces the `model-removed` and the `model-added` of the two
 * names. It is breaking: the generated SDK names the type after the model,
 * also when the parser derived the old name from an inline schema. A model
 * that also changed stays a `model-removed` and a `model-added`.
 */
export interface ModelRenamed extends SourcePointers {
  kind: 'model-renamed';
  oldName: string;
  newName: string;
  classification: 'breaking';
}

export interface ModelModified extends SourcePointers {
  kind: 'model-modified';
  name: string;
  fieldChanges: FieldChange[];
  /**
   * Changes to a named union's `variants` and `discriminator`
   * (`Model.variants`). Present only when there is at least one.
   */
  variantChanges?: VariantChange[];
  /**
   * The model's own `deprecated` flipped. Additive either way: the model and
   * its fields are unchanged. A model whose only change is this flag is still
   * reported, with an empty `fieldChanges`.
   */
  deprecatedChanged: boolean;
  /** Present exactly when `deprecatedChanged`: the flag's two sides, old → new. */
  oldDeprecated?: boolean;
  newDeprecated?: boolean;
  /**
   * Present, and `true`, only when the model's own `extensions` differ
   * (see `ExtensionsChanged`). Additive: the model and its fields are
   * unchanged. A model whose only change is this is still reported, with
   * an empty `fieldChanges`.
   */
  extensionsChanged?: true;
  /** Present exactly when `extensionsChanged`, each when the model had extensions on that side: old → new. */
  oldExtensions?: Extensions;
  newExtensions?: Extensions;
  /**
   * Present, and `true`, only when the model's own `description` differs
   * (see `descriptionShift`). Additive: the model and its fields are
   * unchanged, and only the text an emitter writes beside the type moved. A
   * model whose only change is this is still reported, with an empty
   * `fieldChanges`. A field's description is a `field-description-changed`
   * entry in `fieldChanges` instead. Not mirrored into `behaviorChanges`.
   */
  descriptionChanged?: true;
  /** Present exactly when `descriptionChanged`, each when the model had a description on that side: old → new. */
  oldDescription?: string;
  newDescription?: string;
  /**
   * Present, and `true`, only when the model's own `constraints` differ —
   * for an object schema `minProperties`, `maxProperties` and
   * `dependentRequired`, for a named union what is written beside its
   * `oneOf`/`anyOf` — compared keyword by keyword (`constraintsShift`;
   * #599). Breaking when a keyword was tightened and the model is
   * request-facing, both-facing or of unknown direction, since a value a
   * caller sends today can be rejected. Also breaking when a subschema
   * or content declaration widens responses (`classifyConstraintsChange`). A
   * model whose only change is this is still reported, with an empty
   * `fieldChanges`. A field's limits are a `field-constraints-changed`
   * entry in `fieldChanges` instead, and a named union's variant's a
   * `variant-constraints-changed` entry in `variantChanges`.
   */
  constraintsChanged?: true;
  /** Present exactly when `constraintsChanged`, each when the model declared limits on that side: old → new. */
  oldConstraints?: Constraints;
  newConstraints?: Constraints;
  /**
   * Present exactly when `constraintsChanged`: every keyword that moved,
   * old → new (`maxProperties 10 → 5; dependentRequired {"a":["b"]} →
   * {"a":["b","c"]}`), followed by `; tightened on a response-only model`
   * when the model's direction is what made a tightened keyword additive.
   */
  details?: string;
  classification: 'additive' | 'breaking';
}

export interface VariantChange extends SourcePointers {
  kind:
    | 'variant-added'
    | 'variant-removed'
    | 'discriminator-changed'
    | 'composition-changed'
    | 'variant-constraints-changed';
  /**
   * The variant, as a short type label (`Cat`, `string`, `nullable<Cat>`,
   * `array<Cat>`) — the new spec's, for `variant-constraints-changed`; the
   * discriminator property for `discriminator-changed`; the new
   * composition keyword for `composition-changed`.
   */
  variant: string;
  /**
   * The property and values that select an added variant in the new spec
   * or a removed variant in the old spec. A single value is a string and
   * multiple values are a sorted list with no duplicates. Includes mappings
   * inferred by the parser. Absent when no value maps to the variant.
   */
  discriminator?: { property: string; value: string | string[] };
  /**
   * `variant-added` is additive and `variant-removed` breaking, from either
   * side of the wire. `discriminator-changed` and `composition-changed` are
   * breaking, except for an allOf parent's dispatch table. Adding a child to
   * a request-only parent or removing one from a response-only parent is
   * additive. A mapping entry that comes with an added variant or goes with a
   * removed one is part of that variant's entry (see `details`), not a
   * `discriminator-changed` of its own. `variant-constraints-changed` is
   * breaking when a keyword was tightened and the union is request-facing,
   * both-facing or of unknown direction, or when a subschema or content
   * declaration widens responses (`classifyConstraintsChange`).
   */
  classification: 'additive' | 'breaking';
  /**
   * For `variant-constraints-changed`: the limits the variant's type carries
   * on each side, each present when it carries any there (#599).
   */
  oldConstraints?: Constraints;
  newConstraints?: Constraints;
  /**
   * For `variant-added` / `variant-removed`: present when discriminator
   * mapping keys came or went with the variant, reading `mapping added for
   * 'bird'` / `mapping removed for 'dog'`; absent otherwise (an undiscriminated
   * union's entries never carry it). For `discriminator-changed`:
   * `discriminator added` / `discriminator removed`, `property changed from
   * 'kind' to 'type'`, or `mapping changed for 'dog'` naming every key
   * retargeted, added for a model the old union already dispatched to under
   * any wrapper (an alias: `kitty: Cat` beside a kept `Cat`, bare or as
   * `nullable<Cat>`) or for no variant, or removed while its model stays. For
   * `composition-changed`: `composition changed from 'anyOf' to 'oneOf'`.
   * For `variant-constraints-changed`: every keyword that moved, old → new,
   * at every level of the variant's type (`pattern '^pet_' → '^pt_'`,
   * `items.maxLength 10 → 5`), followed by `; tightened on a response-only
   * model` when the union's direction is what made a tightened keyword
   * additive (#599).
   */
  details?: string;
}

export interface FieldChange extends SourcePointers {
  kind:
    | 'field-added'
    | 'field-removed'
    | 'field-type-changed'
    | 'field-format-changed'
    | 'field-required-changed'
    | 'field-default-changed'
    | 'field-access-changed'
    | 'field-deprecated-changed'
    | 'field-extensions-changed'
    | 'field-description-changed'
    | 'field-constraints-changed';
  fieldName: string;
  classification: 'additive' | 'breaking';
  /**
   * For `field-default-changed`, the serialized values with null for an
   * absent default. Breaking unless the field is on a response-only model
   * or list envelope.
   */
  oldDefault?: string | null;
  newDefault?: string | null;
  /** For `field-deprecated-changed`: the flag's two sides, old → new. */
  oldDeprecated?: boolean;
  newDeprecated?: boolean;
  /** For `field-extensions-changed` (additive, see `ExtensionsChanged`): the field's `extensions` on each side, each when it had any there. */
  oldExtensions?: Extensions;
  newExtensions?: Extensions;
  /**
   * For `field-description-changed` (additive, see `descriptionShift`): the
   * field's `description` on each side, each when it had one there. Reported
   * beside, not instead of, whatever else changed about the field.
   */
  oldDescription?: string;
  newDescription?: string;
  /**
   * For `field-constraints-changed` (#599): the field's own `constraints`
   * on each side, each present when it declared any there. The field's own
   * are its type's (under a nullable wrapper) whenever the type can carry
   * them; a keyword that moved on a nested level of the type — an array's
   * `items`, a map's `valueType`, a union's variant — is named in
   * `details` and read from the type, so such a change alone carries two
   * equal sides, or none. Breaking when a keyword was tightened
   * (`constraintsShift`) and the model is request-facing, both-facing or of
   * unknown direction, or when a subschema or content declaration widens
   * responses (`classifyConstraintsChange`). Reported alongside a type or
   * format change on the same field.
   */
  oldConstraints?: Constraints;
  newConstraints?: Constraints;
  /**
   * For `field-default-changed`: `default 10 → 20`, with `<unset>` for an absent default.
   * For `field-deprecated-changed`: `live → deprecated` or `deprecated → live`.
   * For `field-type-changed`: `type changed`, breaking, or — additive, for a
   * field typed by an inline union that only gained variants — `variant Bird
   * added` / `variants Bird, Fish added`. A type that has the same shape and
   * a different name is additive too (#867): `type renamed from Owner to
   * PetOwner`. For `field-constraints-changed`:
   * every keyword that moved, old → new, joined with `; ` and prefixed with
   * the path to a nested level (`maxLength 100 → 10`, `pattern '^pet_' →
   * '^pt_'`, `minimum <unset> → 5`, `items.pattern '^tag_' → '^tg_'`,
   * `variants[1].maxLength 10 → 5`), followed by `; tightened on a
   * response-only model` when the model's direction is what made a tightened
   * keyword additive.
   */
  details?: string;
}

export interface EnumAdded extends SourcePointers {
  kind: 'enum-added';
  name: string;
  classification: 'additive';
}

export interface EnumRemoved extends SourcePointers {
  kind: 'enum-removed';
  name: string;
  classification: 'breaking';
}

/**
 * An enum that only changed its name: the same values, default and
 * `deprecated` flag under a new name. The rules are those of
 * `ModelRenamed`.
 */
export interface EnumRenamed extends SourcePointers {
  kind: 'enum-renamed';
  oldName: string;
  newName: string;
  classification: 'breaking';
}

export interface EnumModified extends SourcePointers {
  kind: 'enum-modified';
  name: string;
  valueChanges: EnumValueChange[];
  /**
   * The enum's own `deprecated` flipped. Additive either way: the values are
   * unchanged. An enum whose only change is this flag is still reported, with
   * an empty `valueChanges`.
   */
  deprecatedChanged: boolean;
  /** Present exactly when `deprecatedChanged`: the flag's two sides, old → new. */
  oldDeprecated?: boolean;
  newDeprecated?: boolean;
  /**
   * Present, and `true`, only when the enum's own `extensions` differ (see
   * `ExtensionsChanged`). Additive: the values are unchanged. An enum whose
   * only change is this is still reported, with an empty `valueChanges`.
   */
  extensionsChanged?: true;
  /** Present exactly when `extensionsChanged`, each when the enum had extensions on that side: old → new. */
  oldExtensions?: Extensions;
  newExtensions?: Extensions;
  /**
   * Present, and `true`, only when the enum's own `description` differs
   * (see `descriptionShift`). Additive: the values are unchanged. An enum
   * whose only change is this is still reported, with an empty
   * `valueChanges`. A value's description is a `value-description-changed`
   * entry in `valueChanges` instead. Not mirrored into `behaviorChanges`.
   */
  descriptionChanged?: true;
  /** Present exactly when `descriptionChanged`, each when the enum had a description on that side: old → new. */
  oldDescription?: string;
  newDescription?: string;
  classification: 'additive' | 'breaking';
}

export interface EnumValueChange extends SourcePointers {
  kind: 'value-added' | 'value-removed' | 'value-changed' | 'value-deprecated-changed' | 'value-description-changed';
  valueName: string;
  /**
   * `value-removed` and `value-changed` are breaking, and
   * `value-deprecated-changed` and `value-description-changed` additive,
   * wherever the enum is used.
   * `value-added` is judged by who has to take the value in (#762): breaking
   * where the SDK reads the enum closed to it in the old document — a
   * success, error, `default` or range body, a response header, a paginated
   * list's item, or a webhook's or a callback's payload or parameter, at any
   * depth of field, array, map and nullable the IR carries under one, a
   * `writeOnly` field apart — since a client built for that document
   * receives a value it has never seen, and whether or not a request takes
   * the enum too; additive when only requests take the enum there, when
   * nothing reaches it, when only the new document returns it, and when
   * every place the SDK reads it is open to the value:
   * the enum is a variant of a `oneOf`/`anyOf`, inline or a component's own,
   * another variant of which is a primitive that admits the value — a
   * `string` for a string, an `integer` or a `number` for an integer, a
   * `number` for any other number, a schema the IR types `unknown` for all
   * of them (`anyOf: [{ enum: ['cat', 'dog'] }, { type: 'string' }]`; see
   * `buildEnumReadIndex` and `readsClosed`).
   */
  classification: 'additive' | 'breaking';
  /** For `value-deprecated-changed`: the flag's two sides, old → new. */
  oldDeprecated?: boolean;
  newDeprecated?: boolean;
  /** For `value-description-changed` (see `descriptionShift`): the value's `description` on each side, each when it had one there. */
  oldDescription?: string;
  newDescription?: string;
  /**
   * For `value-deprecated-changed`: `live → deprecated` or `deprecated →
   * live`. For `value-changed`: `value changed from 'a' to 'b'`. For a
   * breaking `value-added`: `closed where the SDK reads it`, the reason it
   * is not additive; an additive one carries none.
   */
  details?: string;
}

export interface ServiceAdded extends SourcePointers {
  kind: 'service-added';
  name: string;
  classification: 'additive';
}

export interface ServiceRemoved extends SourcePointers {
  kind: 'service-removed';
  name: string;
  classification: 'breaking';
}

/**
 * A service both specs have whose own `description` differs — the
 * description of the tag the parser names the service from (see
 * `descriptionShift`). Additive always: the service and its operations are
 * unchanged, and only the text an emitter writes beside the service moved.
 * The service's operations are compared on their own, as
 * `operation-added`, `operation-removed` and `operation-modified` changes,
 * so a service whose operations changed and whose description did not has
 * no change of this kind. Not mirrored into `behaviorChanges`.
 */
export interface ServiceModified extends SourcePointers {
  kind: 'service-modified';
  name: string;
  /** Always `true`: the description is all that this change compares. */
  descriptionChanged: true;
  /** Each present when the service had a description on that side: old → new. */
  oldDescription?: string;
  newDescription?: string;
  classification: 'additive';
}

export interface OperationAdded extends SourcePointers {
  kind: 'operation-added';
  serviceName: string;
  operationName: string;
  classification: 'additive';
}

export interface OperationRemoved extends SourcePointers {
  kind: 'operation-removed';
  serviceName: string;
  operationName: string;
  classification: 'breaking';
}

/** The wire encodings a request body or webhook payload is serialized as: `Operation.requestBodyEncoding`'s values. */
export type RequestBodyEncoding = NonNullable<Operation['requestBodyEncoding']>;

export interface OperationModified extends SourcePointers {
  kind: 'operation-modified';
  serviceName: string;
  operationName: string;
  paramChanges: ParamChange[];
  /**
   * `Operation.response` changed type, or the operation gained or lost its
   * only 2xx/3xx response (`responseStatusCode` present on one side only),
   * with or without a body. Breaking, with two exceptions for a type
   * change: a response written as an inline union that only gained
   * variants, which is additive as a named union's `variant-added` is; and
   * a response moved to a type in which a reader still finds everything it
   * read (`compatibleShape`, #753) — a model new to the spec that has every
   * field of the old one, each of the same type and required wherever it
   * was, bare or under the same array, map, `nullable` or union wrapper on
   * both sides — which is additive too. A model that drops or retypes a
   * field, or makes a required one optional, stays breaking, and so does a
   * move between two models both specs declare, however alike (#390).
   */
  responseChanged: boolean;
  /** Source of a primary response or status change in the CLI report. */
  responsePointers?: SourcePointers;
  /**
   * The body appeared, disappeared, or changed type. Breaking, except that a
   * body appearing with `requestBodyRequired` not `true` is additive: callers
   * gain an argument they may leave out, like an optional `param-added`; so
   * is a body written as an inline union that only gained variants, as a
   * named union's `variant-added` is; and so is a body moved to a type that
   * accepts every body built for the old one (`compatibleShape`, #753) — a
   * model new to the spec that has every field of the old one, each of the
   * same type, and requires no field the old one did not, bare or under
   * the same wrapper on both sides. A model that drops or retypes a field,
   * requires a new one or one that was optional, or tightens a limit stays
   * breaking, and so does a move between two models both specs declare
   * (#390).
   */
  requestBodyChanged: boolean;
  /** Source of a body, requiredness or encoding change in the CLI report. */
  requestBodyPointers?: SourcePointers;
  /**
   * The body stayed but its `requestBodyRequired` flipped. Optional → required
   * is breaking (callers must now send a body); required → optional is additive.
   * Compared whenever both specs carry a body the parser keeps the flag on:
   * one read as `requestBody`, or one carried in `requestBodyContents` alone
   * — a body under `application/xml` or `application/*+json` alone, which an
   * SDK offers through its contents and makes mandatory by the flag just the
   * same — so the flip is reported for either reading, and for a body read
   * one way in the old spec and the other way in the new (#528). A body
   * appearing or disappearing takes its flag with it: one read as
   * `requestBody` is `requestBodyChanged` instead, one carried in its
   * contents alone is nothing. An absent flag on a carried body reads as
   * optional, as it does in OpenAPI.
   */
  requestBodyRequiredChanged: boolean;
  /**
   * The body stayed but its `requestBodyEncoding` differs: the wire format
   * the SDK serializes it as (`json`, `form-data`, `form-urlencoded`,
   * `binary` or `text`), read from the media type the body is declared
   * under. An SDK built for the old spec keeps serializing and labelling the
   * body as that spec said, so the change is breaking when the new spec no
   * longer accepts that representation — the media type the old body was
   * read from is gone from `requestBodyContentTypes`, or its shape changed
   * to one that rejects a body built for the old one, judged as a breaking
   * `retyped` is (`application/json` where the server now reads only
   * `application/x-www-form-urlencoded`) — and additive when it still does,
   * as when a media type the parser prefers is added beside it
   * (`application/json` added beside a kept
   * `application/x-www-form-urlencoded`: existing callers keep sending the
   * form body). A body without media-type lists reads as breaking. Compared
   * only while both specs carry a `requestBody` — unlike
   * `requestBodyRequiredChanged`, which a body carried in
   * `requestBodyContents` alone also sets, no encoding is read from such a
   * body; a body appearing or disappearing takes its encoding with it and
   * is `requestBodyChanged` alone. Reported beside
   * `requestBodyContentTypesChanged`, which lists the media types callers
   * may choose from: a body moving from `application/json` to
   * `application/x-www-form-urlencoded` sets both (the JSON media type is
   * removed, the form one added), while a media type changing essence
   * within one encoding (`application/json` → `application/vnd.api+json`)
   * sets `requestBodyContentTypesChanged` alone.
   */
  requestBodyEncodingChanged: boolean;
  /**
   * Set exactly when `requestBodyEncodingChanged`: the encoding on each
   * side, old → new. A side is `undefined` when that spec's body carries no
   * encoding, which the parser never produces (it sets one beside every
   * body) but a hand-built IR may.
   */
  oldRequestBodyEncoding?: RequestBodyEncoding;
  newRequestBodyEncoding?: RequestBodyEncoding;
  /**
   * True when, both specs declaring a body, it gained or lost a media type
   * or a secondary media type's body type changed;
   * `requestBodyContentTypeChange` says which. A body appearing or
   * disappearing is `requestBodyChanged` alone.
   */
  requestBodyContentTypesChanged: boolean;
  /** Present exactly when `requestBodyContentTypesChanged`. */
  requestBodyContentTypeChange?: RequestBodyContentTypesChange;
  httpMethodChanged: boolean;
  pathChanged: boolean;
  paginatedChanged: boolean;
  /**
   * Both versions paginate but `pagination.strategy` differs. Breaking: the
   * iterator must advance differently (an offset by items received, a page
   * number by one, a cursor from the response).
   */
  paginationStrategyChanged: boolean;
  /** Both versions paginate but the parameter the iterator advances (`pagination.param`) differs. Breaking. */
  paginationParamChanged: boolean;
  /** Both versions paginate but the page-size parameter (`pagination.limitParam`) differs, gained or lost. Breaking. */
  paginationLimitParamChanged: boolean;
  /** Both versions paginate but the data array's location (`pagination.dataPath`) differs. Breaking. */
  paginationDataPathChanged: boolean;
  /** Both versions paginate but the first page number (`pagination.pageStart`) differs. Breaking. */
  paginationPageStartChanged: boolean;
  /**
   * Both versions paginate but `pagination.endOfIteration` differs. Additive
   * when a stop field appears for the first time (the iterator merely stops
   * one request sooner); breaking when an existing one changes or disappears.
   */
  paginationEndOfIterationChanged: boolean;
  injectIdempotencyKeyChanged: boolean;
  /**
   * An error response was added (additive), removed (breaking), or its body
   * changed type, appeared or disappeared: breaking, unless the body moved
   * to a type in which a reader still finds everything it read, as for
   * `responseChanged` (#753), which is additive.
   */
  errorsChanged: boolean;
  /** Error and fallback entries changed, keyed by status code, range or default. */
  responseEntryPointers?: Record<string, SourcePointers>;
  /**
   * The servers the operation is actually served from changed. Each side is
   * `op.servers ??` that document's servers (`diffSpecs` supplies them),
   * compared by `diffServers`, the document-level diff, with each list read
   * as a document whose `baseUrl` is its first entry resolved: matched on
   * `url` template plus variables (names, defaults, enum values as a set),
   * ignoring position, descriptions and enum order — except that a reorder
   * that moves the first entry's resolved URL counts, as `base-url-changed`
   * does for the document. URLs are compared through `normalizeServerUrl`,
   * so a scheme or host that only changed case, a default port written or
   * dropped, or a `/` added after a bare authority is no change. Absent on
   * both sides is unchanged: the operation inherits twice, and a moved
   * document is the document-level diff's to report. So a document that
   * moves to where an operation already pointed is not a change to that
   * operation. OpenAPI's default server is one list however it is spelled
   * (#291): no servers and `/` alone — description and variables aside,
   * since `/` references no variable — are served from the same place.
   *
   * Classified change by change, as the document-level diff classifies the
   * same edit to the document's `servers` (#299), and `serverChanges` lists
   * them. Breaking when a server the operation's callers could use is gone
   * or its resolved URL moved: the first entry's resolved URL changed or
   * disappeared (`base-url-changed`), an entry removed (`server-removed`),
   * or, on a `server-modified`, a variable the template references removed,
   * its default changed so that a resolved URL moves, an enum put on it or a
   * value taken off it. Additive otherwise: an entry added, a first entry
   * appearing where there was none, a variable added, an enum lifted or a
   * value added to it, a default changed that moves no resolved URL in its
   * RFC 3986 form, whatever values a caller picks for the other variables
   * (a host that only changed case, #406), and any change to a variable the
   * template never references. The operation is breaking for its servers
   * exactly when one entry of `serverChanges` is. A webhook carries no
   * `servers` in the IR (`Webhook` has no such field), so a
   * `webhook-modified` change has no such flag.
   */
  serversChanged: boolean;
  /**
   * What changed between the two effective lists, as `diffServers` reports
   * it for a document — `base-url-changed`, `server-added`, `server-removed`
   * and `server-modified` with its `variableChanges` — in that order, each
   * with its own classification and every URL as written in the spec that
   * declares it. `[]` when `serversChanged` is false.
   */
  serverChanges: ServerChange[];
  /**
   * The operation's own `deprecated` flipped. Additive either way: the
   * signature is unchanged. A parameter's flag flipping is a
   * `param-deprecated-changed` entry in `paramChanges` instead, and a
   * response header's a `header-deprecated-changed` entry in
   * `responseHeaderChanges`.
   */
  deprecatedChanged: boolean;
  /** Present exactly when `deprecatedChanged`: the flag's two sides, old → new. */
  oldDeprecated?: boolean;
  newDeprecated?: boolean;
  /**
   * The security requirements the operation's requests must satisfy changed.
   * Each side is `op.security ?? ` that document's `security` (`diffSpecs`
   * supplies them), `[]` when neither declares any; the two lists are
   * compared as sets of alternatives, each a set of schemes with scopes as
   * sets, so order and repetition do not count. Absent on both sides is
   * unchanged: the operation inherits twice, and a moved document default is
   * the document-level `security-changed` change's to report. Breaking when
   * a request built for the old list no longer satisfies the new one — a
   * scheme or scope it now has to carry, an alternative it could use that is
   * gone, an anonymous alternative withdrawn; additive when every old
   * alternative still passes — a new alternative, a scope or scheme no longer
   * needed, authentication made optional.
   */
  securityChanged: boolean;
  /** Present exactly when `securityChanged`: the effective requirements on each side, old → new. */
  oldSecurity?: SecurityRequirementSet[];
  newSecurity?: SecurityRequirementSet[];
  /**
   * The operation's `tags` differ, compared in document order (an absent key
   * is an empty list). Always additive: tags group and document a method and
   * change nothing a caller compiles against. Operations are matched by
   * name within a service, so this flag only ever carries an edit that
   * leaves the operation in a service of the same name; a first-tag change
   * that the parser's grouping files under another service leaves nothing
   * to match, and the diff reports the move instead — removed from the old
   * service and added to the new one, or `service-removed` and
   * `service-added` when a service goes or comes with it.
   */
  tagsChanged: boolean;
  /** Present exactly when `tagsChanged`: the lists on each side, old → new, `[]` for none. */
  oldTags?: string[];
  newTags?: string[];
  /**
   * Present, and `true`, only when the operation's `extensions` differ (see
   * `ExtensionsChanged`). Additive: the operation's signature is unchanged.
   * A change whose only content is this is still reported.
   */
  extensionsChanged?: true;
  /** Present exactly when `extensionsChanged`, each when the operation had extensions on that side: old → new. */
  oldExtensions?: Extensions;
  newExtensions?: Extensions;
  /**
   * Present, and `true`, only when the operation's `summary` differs (see
   * `summaryShift`). Additive: the operation's signature is unchanged, and
   * only the text an emitter writes beside the method moved. A change whose
   * only content is this is still reported. Not mirrored into
   * `behaviorChanges`.
   */
  summaryChanged?: true;
  /** Present exactly when `summaryChanged`, each when the operation had a summary on that side: old → new. */
  oldSummary?: string;
  newSummary?: string;
  /**
   * Present, and `true`, only when the operation's `description` differs
   * (see `descriptionShift`). Additive, and reported, as `summaryChanged`
   * is. A parameter's description is a `param-description-changed` entry in
   * `paramChanges` instead, and a response header's a
   * `header-description-changed` entry in `responseHeaderChanges`.
   */
  descriptionChanged?: true;
  /** Present exactly when `descriptionChanged`, each when the operation had a description on that side: old → new. */
  oldDescription?: string;
  newDescription?: string;
  /**
   * What changed about the list envelope's fields
   * (`Operation.pagination.envelopeFields`, which an emitter types the
   * envelope from), matched by field name while both specs paginate and
   * compared as a model's fields are (`diffFields`), an absent list reading
   * as no field. Each entry is classified as on a response-only model, since
   * the envelope is only ever read: a field added is additive, required or
   * not; one removed or retyped is breaking, but for an inline union that
   * only gained variants; format, requiredness, access flags, `deprecated`
   * and extensions are judged as on any model's field. A default change
   * is additive. A widened subschema or content declaration is breaking
   * as on a response-only model (#942). The operation is
   * breaking when an entry is. Present only when there is at least one. A
   * scalar companion (`has_more`) sits on no model `diffModels` reads, so
   * this is where its change is reported; a companion object's own fields
   * are compared in the models diff like any model's, and its envelope field
   * is an entry here only when the field itself changes, the model it names
   * included.
   */
  envelopeFieldChanges?: FieldChange[];
  /**
   * True when a response entry gained or lost a media type, or a secondary
   * media type's body type changed; `responseContentTypeChanges` says which.
   */
  responseContentTypesChanged: boolean;
  responseContentTypeChanges: ResponseContentTypesChange[];
  /**
   * True when a response entry gained, lost, retyped, re-required, renamed
   * or deprecated one of the headers it declares, or changed the limits
   * its type carries; `responseHeaderChanges` says which.
   */
  responseHeadersChanged: boolean;
  responseHeaderChanges: ResponseHeaderChange[];
  /**
   * `Operation.responseStatusCode` — the status code the primary success
   * response is read from — differs while both specs carry one: a lone
   * `201` that became a lone `200`, a `200` added beside a lone `201` (the
   * `200` is now the primary), a `201` that became the primary beside a
   * `200` whose body is no longer typed, or a `200` beside a `202` that
   * became a `201` beside the `202`. Breaking when the new spec no longer
   * declares the code the old primary answered with — neither as its
   * `responseStatusCode` nor among its `successResponses`; errors, `default`
   * and ranges do not count — since a caller that checks the declared code
   * (generated code, or the smoke helpers that read `responseStatusCode`)
   * stops matching, and a redirect moving between temporary and permanent
   * (`302` → `301`) changes what caches may do: the first and last cases,
   * and a lone `200` that became a lone `204`. Additive when the old code
   * is still declared, as in the second and third cases: the `201` beside
   * the added `200` is still answered, so a caller built for it still
   * works, and the `200` whose body lost its type is still declared — what
   * breaks there is its body, reported as a `responseContentTypeChanges`
   * entry under `200` (`retyped`, or `removed` when the body is gone), not
   * the move (#407). Only two lone primaries pair over the move, though: a
   * primary replaced among several 2xx (the last case) no longer declares
   * its old code, so its headers and media types are reported removed under
   * that code, breaking, beside this flag, as they are for a `200` dropped
   * beside a kept `202` (#408).
   * Compared only while both sides carry a code, as `requestBodyRequired`
   * is while both carry a body; an operation gaining or losing its only
   * 2xx/3xx is not a move but `responseChanged`. Not mirrored into
   * `behaviorChanges`.
   */
  responseStatusCodeChanged: boolean;
  /** Present exactly when `responseStatusCodeChanged`: the code on each side, old → new. */
  oldResponseStatusCode?: number;
  newResponseStatusCode?: number;
  /**
   * The `default` or a `1XX`–`5XX` range response was added (additive),
   * removed (breaking), or changed type: breaking, unless its body moved to
   * a type in which a reader still finds everything it read, as for
   * `responseChanged` (#753), which is additive.
   */
  fallbackResponsesChanged: boolean;
  classification: 'additive' | 'breaking';
}

/**
 * A change to one header a response declares — `Operation.responseHeaders`
 * on the primary success response, `headers` on each other `SuccessResponse`,
 * on each `ErrorResponse`, on the `DefaultResponse` and on each
 * `RangeResponse` — between two specs. The SDK reads these headers off the
 * response and never sends them, so each kind is classified from the
 * reader's side, as a webhook's parameters are: a header added is additive,
 * required or not (the server simply starts sending it); one removed is
 * breaking (an accessor the SDK exposed is gone); a type change is breaking,
 * a format-only change additive, as elsewhere; optional → required is
 * additive (the header is now always present) and required → optional
 * breaking (code that assumed it breaks). A `deprecated` flip or
 * respelling is additive. A widened subschema or content declaration is
 * breaking (`header-constraints-changed`; #942).
 *
 * Response entries pair up between the two specs exactly as they do for
 * `responseContentTypeChanges`: by status code — every 2xx entry, the
 * primary among them (a lone 2xx by `Operation.responseStatusCode`), and
 * every error — with `statusCode` set; two lone primaries of different
 * codes pair with each other, the move reported once as
 * `responseStatusCodeChanged`, though a primary replaced among several 2xx
 * (`200` + `202` → `201` + `202`) pairs with nothing, its headers reported
 * `header-removed` under its code (#408); a lone 2xx that carries no code (a hand-built
 * IR) pairs with the entry of the other spec that offers its media types,
 * else with that spec's primary, and is reported with `statusCode` unset,
 * though only one that carries media types or headers pairs as the old
 * spec's: one that carries neither, as the primary of an operation that
 * declared no 2xx/3xx does, pairs with nothing, so a 2xx the new spec adds
 * to it is no header change; the `default` and range responses by key,
 * with `fallback` set. Within an entry, headers pair
 * by name case-insensitively (RFC 9110 §5.1, `foldHeaderName`), so
 * `X-Rate-Limit` and `x-rate-limit` are one header: a pair whose written
 * names differ is reported as `header-name-changed` with `oldName`/`newName`
 * beside it, additive, since an emitter may derive an identifier from the
 * name as written. Two names of one folding declared side by side (a
 * hand-built IR; the parser keeps one) stay two headers: each pairs with the
 * one spelled the same way on the other side, else with the other side's
 * next unpaired name of its folding, and one left over is added or removed.
 * A 2xx entry the old spec declared and the new does not has no other diff
 * to report its headers, so each is reported `header-removed`; an error or
 * fallback entry only one spec declares is the errors or fallback diff's
 * business, and so is a 2xx the new spec adds. A webhook's accepted
 * responses (`WebhookResponse`) carry no headers in the IR, so a
 * `webhook-modified` change has no such list.
 */
export interface ResponseHeaderChange extends SourcePointers {
  kind:
    | 'header-added'
    | 'header-removed'
    | 'header-type-changed'
    | 'header-serialization-changed'
    | 'header-format-changed'
    | 'header-required-changed'
    | 'header-name-changed'
    | 'header-deprecated-changed'
    | 'header-description-changed'
    | 'header-constraints-changed';
  /** The header's name as written in the spec that declares it: the new spec's for a header both declare. */
  headerName: string;
  /**
   * The response entry's status code — `Operation.responseStatusCode` for a
   * lone 2xx — of the entry that declares what changed: the old spec's for
   * `header-removed`, the new spec's for every other kind — so an operation
   * that lost its only 2xx, whose new primary carries no code, reports that
   * entry's headers under its old code. Unset for a fallback response, and
   * for a lone 2xx of a hand-built IR that carries no code.
   */
  statusCode?: number;
  /** Set instead of `statusCode` for the `default` or a `1XX`–`5XX` range response, which carry no code. */
  fallback?: 'default' | StatusRange;
  classification: 'additive' | 'breaking';
  /** For a change between schema and content or between two media types. */
  oldContentType?: string | null;
  newContentType?: string | null;
  /** For `header-name-changed`: the name as written in the old spec. */
  oldName?: string;
  /** For `header-name-changed`: the name as written in the new spec (the same as `headerName`). */
  newName?: string;
  /** For `header-deprecated-changed`: the flag's two sides, old → new. */
  oldDeprecated?: boolean;
  newDeprecated?: boolean;
  /** For `header-description-changed` (additive, see `descriptionShift`): the header's `description` on each side, each when it had one there. */
  oldDescription?: string;
  newDescription?: string;
  /**
   * For `header-constraints-changed` (#599): the limits the header's type
   * carries on each side, each present when it carries any there (a
   * `ResponseHeader` carries none of its own). A keyword that moved on a
   * nested level — an array header's `items` — is named in `details`.
   */
  oldConstraints?: Constraints;
  newConstraints?: Constraints;
  /**
   * For `header-serialization-changed` the details give the changed settings or media type.
   * What changed, in words: `format <old> → <new>` for `header-format-changed`,
   * `type renamed from Kind to PetKind` for a `header-type-changed` entry
   * whose type has the same shape and a different name, which is additive
   * (#920; see `FieldChange.details`),
   * `optional → required` or `required → optional` for
   * `header-required-changed`, `name <old> → <new>` for `header-name-changed`,
   * `live → deprecated` or `deprecated → live` for `header-deprecated-changed`,
   * every keyword that moved, old → new (`pattern '^req_' → '^rq_'`,
   * `items.maxLength 10 → 5`), for `header-constraints-changed`.
   */
  details?: string;
}

/**
 * How one response entry's media types changed between two specs. Entries
 * pair up by status code — 2xx entries from `successResponses`, the primary
 * among them, errors from `errors` — so a primary that changes status still
 * pairs with the entry of its code; a lone 2xx pairs by its
 * `Operation.responseStatusCode` and is reported with that code, and two
 * lone primaries of different codes pair with each other
 * (`responseStatusCodeChanged` reports the move), though a primary replaced
 * among several 2xx (`200` + `202` → `201` + `202`) pairs with nothing, its
 * media types `removed` under its code (#408); a primary that carries no
 * code (an operation declaring no 2xx/3xx, or a hand-built IR's lone 2xx) is
 * paired with the entry of the other spec that offers its media types, else
 * with that spec's primary, except the old spec's when it carries no media
 * types or headers either, as the primary of an operation that declared no
 * 2xx/3xx does: that one pairs with nothing, so a 2xx the new spec adds to
 * it is no media-type change. A change is located at the new spec's entry,
 * or — when that entry carries no code and the change only removes, as
 * when an operation lost its only 2xx — at the old spec's entry, which
 * declared what is gone, so `statusCode` is unset only for a lone 2xx of a
 * hand-built IR that carries no code. The `default` and range responses pair by key
 * and are reported with `fallback` set. A 2xx the old spec declared and the
 * new does not is reported with its media types `removed`; one the new spec
 * adds is no media-type change. Media types are compared by essence —
 * `type/subtype`, case folded, parameters stripped (`mediaTypeEssence`, the
 * rule the parser types a body by) — and order aside: reordering them is no
 * change, and neither is a key that only changed case (`Text/HTML`) or
 * gained, lost or respelled `charset` (`application/problem+json;
 * charset=utf-8`); a pair whose other parameters differ is
 * `reparameterized`, additive. Each media type is reported as written in
 * the spec that declares it (`retyped` lists the new spec's spelling). Two keys of one
 * essence declared side by side (`application/json` beside
 * `application/json; charset=utf-8`) stay two media types: each pairs, in
 * this order of preference, with the key spelled the same way on the other
 * side, else one of its essence with the same parameters other than
 * `charset`, else one of its essence whose body is the same shape, else the
 * other side's next unpaired key of its essence; one left over is `added`
 * or `removed`.
 */
export interface ResponseContentTypesChange extends SourcePointers {
  statusCode?: number;
  /** Set instead of `statusCode` for the `default` or a `1XX`–`5XX` range response, which carry no code. */
  fallback?: 'default' | '1XX' | '2XX' | '3XX' | '4XX' | '5XX';
  /** Media types the new spec declares and the old did not: callers gain a representation to ask for. */
  added: string[];
  /** Media types the old spec declared and the new does not: a representation callers could ask for is gone. */
  removed: string[];
  /**
   * Media types declared by both whose body's shape changed — two model
   * refs are compared field by field through the two specs' models, nested
   * models and enums included, so a model that was only renamed (a
   * parameter edit on a key declared beside another spelling of its essence
   * renames the model the parser mints for it) is no retype and surfaces as
   * `model-removed` + `model-added` instead — other than the one the entry's
   * own `type` is read from, which `responseChanged` and `errorsChanged`
   * already report. For a response read as text or binary the SDK type
   * remains a string, so this list also reports a change to its declared
   * schema, even on the primary media type (#950).
   * Two model or enum refs whose names both specs declare
   * are compared by name, nested ones included, however alike: neither was
   * renamed, so a body moved from `Note` to an identical `NoteCopy` is
   * retyped. Listed whether or not the retype breaks a reader (see
   * `classification`).
   */
  retyped: string[];
  /**
   * Media types declared by both whose parameters other than `charset`
   * differ (`application/pdf; version=1.7` → `; version=2.0`), both
   * spellings as written: the body is typed the same, but the parameter
   * may select another representation, so the change is kept visible.
   * Additive. Case, whitespace, parameter order and `charset` are not
   * differences.
   */
  reparameterized: Array<{ from: string; to: string }>;
  /**
   * `breaking` when anything was removed, or retyped to a type in which a
   * reader no longer finds everything it read (`compatibleShape`, as for
   * `OperationModified.responseChanged`; #753), else `additive`: a body
   * whose renamed model gained an optional field is `retyped` and
   * additive, one moved from `Note` to a `NoteCopy` both specs declare is
   * `retyped` and breaking.
   */
  classification: 'additive' | 'breaking';
}

/** A changed setting on one form field or one header of that part. */
export interface FormEncodingChange extends SourcePointers {
  mediaType: string;
  property: string;
  headerName?: string;
  details: string;
  classification: 'additive' | 'breaking';
}

/**
 * How an operation's or a webhook's request body media types changed: the
 * `content` keys of its Request Body Object, compared the way a response
 * entry's are (see `ResponseContentTypesChange`) — by essence, order aside,
 * each reported as written in the spec that declares it, two keys of one
 * essence kept apart. Compared only while both specs declare a body: one
 * appearing or disappearing is `requestBodyChanged` alone, and the body
 * `requestBody` is read from is left to `requestBodyChanged` when it changes
 * type, so `retyped` only ever lists a secondary media type. Classified
 * from the node's side. For an operation, the caller sends the body: a
 * media type it could send that is gone, or whose body changed type, is
 * breaking; one it can newly send is additive. For a webhook, the handler
 * decodes the body the sender chose: a media type the sender can newly use,
 * or whose body changed type, is breaking; one it can no longer use is
 * additive. A body that changed type is breaking unless the new type still
 * serves that side (`compatibleShape`, #753): it accepts every body the
 * caller built, as for `OperationModified.requestBodyChanged`, or the
 * handler still finds everything it read in it.
 */
export interface RequestBodyContentTypesChange extends SourcePointers {
  /** Only present for changes to form property encodings or multipart headers. */
  encodingChanges?: FormEncodingChange[];
  /** Media types the new spec declares and the old did not: a representation the caller can newly send. */
  added: string[];
  /** Media types the old spec declared and the new does not: a representation the caller could send is gone. */
  removed: string[];
  /**
   * Media types declared by both whose body's shape changed — two model
   * refs are compared field by field through the two specs' models, nested
   * models and enums included, so a model that was only renamed (a
   * parameter edit on a key declared beside another spelling of its essence
   * renames the model the parser mints for it) is no retype and surfaces as
   * `model-removed` + `model-added` instead — other than the one
   * `requestBody` is read from, which `requestBodyChanged` reports. Two
   * model or enum refs whose names both specs declare are compared by name,
   * nested ones included, however alike: neither was renamed, so a body
   * moved from `Note` to an identical `NoteCopy` is retyped. Listed whether
   * or not the retype breaks the node's side (see `classification`).
   */
  retyped: string[];
  /**
   * Media types declared by both whose parameters other than `charset`
   * differ (`application/vnd.pets+json; version=1` → `; version=2`), both
   * spellings as written: the body is typed the same, but the parameter
   * may select another representation, so the change is kept visible.
   * Additive on either side. Case, whitespace, parameter order and
   * `charset` are not differences.
   */
  reparameterized: Array<{ from: string; to: string }>;
  /**
   * From the caller's side on an operation: `breaking` when anything was
   * removed or retyped, else `additive`. From the receiver's side on a
   * webhook: `breaking` when anything was added or retyped, else `additive`.
   * On either side a retype counts only when the new type no longer serves
   * that side (`compatibleShape`, #753).
   */
  classification: 'additive' | 'breaking';
}

/**
 * A webhook is identified by its `name` and `httpMethod` together, since one
 * `webhooks` key may declare several methods; a method change therefore
 * reports as one webhook removed and another added.
 */
export interface WebhookAdded extends SourcePointers {
  kind: 'webhook-added';
  name: string;
  httpMethod: string;
  classification: 'additive';
}

export interface WebhookRemoved extends SourcePointers {
  kind: 'webhook-removed';
  name: string;
  httpMethod: string;
  classification: 'breaking';
}

/**
 * Changes to a webhook the receiver already handles. Read from the receiver's
 * side: a payload type or encoding change breaks the handler's signature, a
 * body that may now be absent breaks a handler that assumed one, and
 * parameter changes are classified the way a response's would be (see
 * `diffWebhookParams`). Every `ParamChange` carries its `paramLocation`,
 * since a header and a query parameter may share a name; a header's name is
 * matched case-insensitively, as on an operation, so a header whose name
 * only changed case is a `param-name-changed` entry. A parameter's
 * `deprecated` flipping is a `param-deprecated-changed` entry there, as on
 * an operation. The security the request carries is read from the
 * receiver's side too: a credential the sender stops presenting, or an
 * alternative it may now present that the handler never checked for, is
 * breaking. A webhook carries no `servers` in the IR (`Webhook` has no such
 * field), so there is no `serversChanged` or `serverChanges` here. The
 * fields are `ReceivedRequestModified`'s, which a `callback-modified`
 * change carries too, since a callback is compared exactly as a webhook is
 * (#382).
 */
export interface WebhookModified extends ReceivedRequestModified {
  kind: 'webhook-modified';
  name: string;
  httpMethod: string;
}

/**
 * Where a callback sits, named the way the owning change names its owner:
 * an operation's callback by `serviceName` + `operationName` (the
 * `operation-modified` change's), a webhook's by `webhookName` +
 * `webhookMethod` (the `webhook-modified` change's `name` + `httpMethod`).
 * A nested callback — one declared by a callback operation — additionally
 * lists the callbacks between the owner and itself under `parents`,
 * outermost first, present only when nested. Carried on every
 * `callback-added` / `callback-removed` / `callback-modified` change and on
 * the `callback` and `callback-parameter` nodes of `behaviorChanges` (#382).
 */
export type CallbackSite = (
  | { serviceName: string; operationName: string }
  | { webhookName: string; webhookMethod: string }
) & { parents?: CallbackParent[] };

/** One callback on the way down to a nested one: the triple that identifies it (see `Callback`). */
export interface CallbackParent {
  name: string;
  expression: string;
  httpMethod: string;
}

/**
 * A callback is identified by its `name`, `expression` and `httpMethod`
 * together — one `callbacks` key may map several runtime expressions to
 * path items, each declaring several methods — so an expression or method
 * edit reports as one callback removed and another added, as a webhook's
 * method edit does. Reported for each pair of operations or webhooks both
 * documents carry, right after the owner's `operation-modified` /
 * `webhook-modified` change or where it would be: a callback change is
 * reported even when the owner itself has no other change, and an owner
 * added or removed reports nothing for its callbacks, since the owner's
 * change already says it (#382).
 */
export type CallbackAdded = SourcePointers & {
  kind: 'callback-added';
  name: string;
  expression: string;
  httpMethod: string;
  classification: 'additive';
} & CallbackSite;

export type CallbackRemoved = SourcePointers & {
  kind: 'callback-removed';
  name: string;
  expression: string;
  httpMethod: string;
  classification: 'breaking';
} & CallbackSite;

/**
 * Changes to a callback the receiver already handles: the comparison and
 * classification `webhook-modified` makes, read from the receiver's side
 * (`ReceivedRequestModified`), on the callback the site names. Its own
 * `deprecated` flip and security change are mirrored into `behaviorChanges`
 * as `callback` nodes and a parameter's flip as a `callback-parameter`
 * node, each carrying the site, as a webhook's are (#382).
 */
export type CallbackModified = {
  kind: 'callback-modified';
  name: string;
  expression: string;
  httpMethod: string;
} & ReceivedRequestModified &
  CallbackSite;

/**
 * What a `webhook-modified` and a `callback-modified` change carry beside
 * the node's identity: the comparison of a request the SDK user receives,
 * read from the receiver's side (`diffReceivedRequest`).
 */
export interface ReceivedRequestModified extends SourcePointers {
  paramChanges: ParamChange[];
  /**
   * True when the payload's type changed, or — both specs declaring a
   * payload — its encoding, its `requestBodyRequired` or the media types the
   * sender may use did; `details` says which. The flag is compared whenever
   * both specs carry a payload the parser keeps it on, read as `requestBody`
   * or carried in `requestBodyContents` alone (one under `application/xml`
   * alone, say), as an operation's `requestBodyRequiredChanged` is (#528);
   * the encoding only while both carry a `requestBody`, since none is read
   * from a payload carried in its contents alone; the media types whenever
   * both carry a `requestBody` or declare `requestBodyContentTypes`, as the
   * flag is, so a payload carried in its contents alone on either side still
   * reports the media types the sender gained or lost. A payload whose type
   * changed is breaking — it is the handler's parameter type — unless the
   * handler still finds everything it read in the new one
   * (`compatibleShape`, #753): a model new to the spec that has every field
   * of the old one, each of the same type and required wherever it was.
   */
  requestBodyChanged: boolean;
  /** Source of a body, requiredness or encoding change in the CLI report. */
  requestBodyPointers?: SourcePointers;
  /**
   * Set exactly when the payload's encoding changed (`details` reads
   * `encoding json → form-urlencoded`): the encoding on each side, old →
   * new, as an `operation-modified` change carries them. Breaking when the
   * representation the sender now uses — the media type the new payload is
   * read from, with its shape — is not one the old spec declared with a
   * shape the handler's reading still holds for (the same one, or one the
   * new shape is compatible with for a reader, #753), so the handler
   * decodes a wire format it never saw; additive when the old spec already
   * declared it. A payload without media-type lists
   * reads as breaking. Compared only while both specs carry a `requestBody`,
   * as on an operation: a payload appearing or disappearing is `payload
   * added` / `payload removed` in `details` and carries neither field, and
   * one carried in its contents alone on either side (no encoding is read
   * from it) carries neither too, whatever its media types did.
   */
  oldRequestBodyEncoding?: RequestBodyEncoding;
  newRequestBodyEncoding?: RequestBodyEncoding;
  /**
   * Present exactly when the payload's media types changed: which were
   * added, removed or retyped, classified from the receiver's side (see
   * `RequestBodyContentTypesChange`).
   */
  requestBodyContentTypeChange?: RequestBodyContentTypesChange;
  /** True when the API changes the status codes or response bodies it accepts. `details` lists the affected codes. */
  responsesChanged: boolean;
  /** Source of the accepted responses in the CLI report. */
  responsePointers?: SourcePointers;
  /**
   * The webhook's own `deprecated` flipped. Additive either way: the handler's
   * signature is unchanged. A webhook whose only change is this flag is still
   * reported, with an empty `paramChanges`.
   */
  deprecatedChanged: boolean;
  /** Present exactly when `deprecatedChanged`: the flag's two sides, old → new. */
  oldDeprecated?: boolean;
  newDeprecated?: boolean;
  /**
   * The security the request carries changed. Each side is
   * `webhook.security ?? ` that document's `security`, `[]` when neither
   * declares any, compared as on an operation (sets of alternatives; absent
   * on both sides is unchanged). Breaking when what the sender may now
   * present no longer carries what the handler checked for — a scheme it
   * stops presenting, an alternative it may now use that the old list never
   * offered; additive when every new alternative still carries some old one
   * — a credential the sender starts carrying beside the old ones, an
   * alternative withdrawn.
   */
  securityChanged: boolean;
  /** Present exactly when `securityChanged`: the effective requirements on each side, old → new. */
  oldSecurity?: SecurityRequirementSet[];
  newSecurity?: SecurityRequirementSet[];
  /** The webhook's `tags` differ, compared in document order. Always additive, as on an operation. */
  tagsChanged: boolean;
  /** Present exactly when `tagsChanged`: the lists on each side, old → new, `[]` for none. */
  oldTags?: string[];
  newTags?: string[];
  /**
   * Present, and `true`, only when the webhook's `summary` differs (see
   * `summaryShift`). Additive always, as on an operation: the handler's
   * signature is unchanged. A webhook whose only change is this is still
   * reported, with an empty `paramChanges`. Not mirrored into
   * `behaviorChanges`.
   */
  summaryChanged?: true;
  /** Present exactly when `summaryChanged`, each when the webhook had a summary on that side: old → new. */
  oldSummary?: string;
  newSummary?: string;
  /**
   * Present, and `true`, only when the webhook's `description` differs (see
   * `descriptionShift`). Additive, and reported, as `summaryChanged` is. A
   * parameter's description is a `param-description-changed` entry in
   * `paramChanges` instead.
   */
  descriptionChanged?: true;
  /** Present exactly when `descriptionChanged`, each when the webhook had a description on that side: old → new. */
  oldDescription?: string;
  newDescription?: string;
  /** What changed about the body or the accepted responses, e.g. `payload type changed; accepted response 200 removed`. */
  details?: string;
  classification: 'additive' | 'breaking';
}

/**
 * Where a parameter lives. An operation carries parameters in all four
 * locations (`Operation.pathParams`, `queryParams`, `headerParams` and
 * `cookieParams`); a webhook carries `header`, `query` and `cookie` ones.
 * `locatedParams` in `params.ts` tags every parameter a node carries with
 * its location, and `paramKey` there joins it to the name to identify one.
 * The same four locations `ParameterLocation` in `ir/parameter-key.ts`
 * names, since the parser merges parameters on the same identity.
 */
export type ParamLocation = ParameterLocation;

/**
 * A change to one parameter of an operation or a webhook, in any location it
 * carries one. Parameters are matched by location and name (`paramKey` in
 * `params.ts`, which is `parameterKey` in `ir/parameter-key.ts`) — OpenAPI
 * allows a path `id` beside a query `id` on one operation — so every entry
 * carries `paramLocation` to say which one it is. A header's name is
 * compared case-insensitively (RFC 9110 §5.1): a header written
 * `X-Pet-Token` on one side and `x-pet-token` on the other is one parameter,
 * and the spelling change is a `param-name-changed` entry (additive, with
 * `oldName`/`newName`) beside whatever else changed about it, not a
 * `param-removed` beside a `param-added`. Path, query and cookie names are
 * case-sensitive. On the entries of a paired parameter, `paramName` is the
 * name as the new spec writes it; a `param-removed` entry carries the old
 * spec's name, which the new spec no longer has, and a `param-added` entry
 * the new spec's.
 */
export interface ParamChange extends SourcePointers {
  kind:
    | 'param-added'
    | 'param-removed'
    | 'param-type-changed'
    | 'param-format-changed'
    | 'param-required-changed'
    | 'param-default-changed'
    | 'param-deprecated-changed'
    | 'param-description-changed'
    | 'param-name-changed'
    | 'param-content-type-changed'
    | 'param-serialization-changed'
    | 'param-constraints-changed';
  paramName: string;
  classification: 'additive' | 'breaking';
  /**
   * For `param-constraints-changed` (#599): the parameter's own
   * `constraints` on each side, each present when it declared any there —
   * its type's (under a nullable wrapper) whenever the type can carry them,
   * so a keyword that moved on a nested level of the type (an array
   * parameter's `items`) is named in `details` and read from the type. On
   * an operation, judged from the caller's side: breaking when a keyword
   * was tightened (`constraintsShift`), since a value a caller sends today
   * can be rejected, additive when every keyword only loosened. On a
   * webhook or a callback, breaking when a subschema or content
   * declaration widens the values the receiver can get (#942).
   * Reported alongside a type or format change on the same parameter.
   */
  oldConstraints?: Constraints;
  newConstraints?: Constraints;
  /** For `param-name-changed`: the name as the old spec wrote it. */
  oldName?: string;
  /** For `param-name-changed`: the name as the new spec writes it (also `paramName`). */
  newName?: string;
  /** For `param-default-changed`: serialized old default value, or `null` if previously unset. */
  oldDefault?: string | null;
  /** For `param-default-changed`: serialized new default value, or `null` if now unset. */
  newDefault?: string | null;
  /** For `param-deprecated-changed`: the flag's two sides, old → new. */
  oldDeprecated?: boolean;
  newDeprecated?: boolean;
  /**
   * For `param-description-changed` (additive on an operation, a webhook
   * and a callback alike, see `descriptionShift`): the parameter's
   * `description` on each side, each when it had one there.
   */
  oldDescription?: string;
  newDescription?: string;
  /**
   * For `param-content-type-changed`: `Parameter.contentType` on each side as
   * written — for a `content` map none of whose media types is read, the
   * first of its `Parameter.contentTypes` — or `null` for a parameter typed
   * by `schema` (see `parameterContentTypeShift` in `params.ts`).
   */
  oldContentType?: string | null;
  newContentType?: string | null;
  /**
   * Where the parameter lives. Set on every entry `diffOperations` produces
   * (an operation's path, query, header and cookie parameters) and on every
   * entry `diffWebhooks` produces (a webhook's header, query and cookie
   * parameters may share a name).
   */
  paramLocation?: ParamLocation;
  /**
   * For `param-type-changed`: `type renamed from Kind to PetKind` for a
   * type that has the same shape and a different name, which is additive
   * (#920; see `FieldChange.details`).
   * For `param-deprecated-changed`: `live → deprecated` or `deprecated → live`.
   * For `param-name-changed`: `name X-Pet-Token → x-pet-token`.
   * For `param-serialization-changed`: each changed setting with its effective values.
   * For `param-content-type-changed`: `content type <schema> → application/json`,
   * a side whose map the parser does not read followed by `(unread)`
   * (`content type <schema> → application/xml (unread)`).
   * For `param-constraints-changed`: every keyword that moved, old → new,
   * joined with `; ` and prefixed with the path to a nested level
   * (`pattern '^pet_[0-9A-Z]{26}$' → '^pet_[0-9A-Z]{12}$'`, `minimum 1 → 5`,
   * `maxLength 10 → <unset>`, `items.pattern '^tag_' → '^tg_'`).
   */
  details?: string;
}

/**
 * `ApiSpec.baseUrl` — the first server's URL with its variables' defaults
 * filled in — differs, so a client built on the default host sends its
 * requests somewhere else. Reported once per diff whatever moved it: a
 * changed `servers[0]` template (also a `server-removed` plus a
 * `server-added`), a changed variable default (also a `server-modified`), a
 * reordered list, or a `servers` list that appeared or disappeared. The two
 * URLs are compared through `normalizeServerUrl` (RFC 3986: scheme and host
 * case, a default or empty port, a bare authority's `/`, percent-encoding
 * case), so a `baseUrl` that only changed in one of those ways is not
 * reported; both are carried as written. The comparison also reads `''` and
 * `/` as one address — OpenAPI's default, whether the document declares no
 * server, writes `/` out, or resolves its first server to `/` — so nothing
 * is reported between those (#291).
 */
export interface BaseUrlChanged extends SourcePointers {
  kind: 'base-url-changed';
  /** As written in the old document; `''` when it declared no server, `/` when its first server resolved to `/`, which means the same. */
  oldBaseUrl: string;
  /** As written in the new document; `''` when it declares no server, `/` when its first server resolves to `/`, which means the same. */
  newBaseUrl: string;
  /**
   * Breaking when the default host moves or disappears. Additive when the old
   * document declared nothing beyond OpenAPI's default server — no `servers`,
   * `servers: []`, or nothing but `/` (`isDefaultServerList`): every existing
   * caller had to name a host themselves and still can. A `/` the old
   * document listed first beside another server is the address a caller got
   * without naming one, so a host taking the front from it is breaking
   * (#405).
   */
  classification: 'additive' | 'breaking';
}

/**
 * A server the new document lists and the old did not. The `/` a document
 * is only implied to have — its list means OpenAPI's default — is never
 * reported here; `/` listed beside another server is, like any other (#291).
 */
export interface ServerAdded extends SourcePointers {
  kind: 'server-added';
  /** The URL template as written in the new document, placeholders included. */
  url: string;
  classification: 'additive';
}

/**
 * A server the old document listed and the new does not. The `/` a document
 * is only implied to have is never reported here; `/` listed beside another
 * server is, like any other (#291).
 */
export interface ServerRemoved extends SourcePointers {
  kind: 'server-removed';
  /** The URL template as written in the old document, placeholders included. */
  url: string;
  classification: 'breaking';
}

/**
 * A server present in both documents — matched on its `url` template through
 * `normalizeServerUrl`, so a template that only changed scheme or host case,
 * a default port or a bare authority's `/` is the same server;
 * position-independent; a template declared more than once is matched as a
 * multiset, see `diffServers` — whose variables changed. A changed template
 * is a `server-removed` plus a `server-added` instead.
 */
export interface ServerModified extends SourcePointers {
  kind: 'server-modified';
  /** The URL template as written in the new document, placeholders included. */
  url: string;
  variableChanges: ServerVariableChange[];
  classification: 'additive' | 'breaking';
}

/**
 * One variable of a `server-modified` server, matched by name. A variable
 * added, an enum lifted (`variable-enum-removed`) and an enum value added are
 * additive for any variable. The other four kinds — the variable removed, its
 * default changed, an enum appearing, an enum value removed — are breaking
 * when the server's `url` template references the variable (its `{name}` is
 * in the template, so the resolved URL a caller built on moves) and additive
 * when it does not: a variable the template never references cannot reach
 * any resolved URL, so nothing a caller relied on is taken away. In that
 * additive case — those four kinds only — `details` says so; the three kinds
 * that are additive for any variable keep their shape. A referenced
 * variable's default changed is additive too when it moves nothing: when the
 * template with only that variable filled in is one URL in its RFC 3986 form
 * (`normalizeServerUrl`) from either default, as when only the host's case
 * changed (#406); `details` then says so. The other placeholders are kept
 * rather than filled from their defaults, so that holds whatever values a
 * caller picks for them: in `{scheme}://pets.example.com:{port}`, `port`
 * going from `443` to `''` stays breaking, since a caller who picks `http`
 * moves from port 443 to 80.
 */
export interface ServerVariableChange extends SourcePointers {
  kind:
    | 'variable-added'
    | 'variable-removed'
    | 'variable-default-changed'
    | 'variable-enum-added'
    | 'variable-enum-removed'
    | 'variable-enum-value-added'
    | 'variable-enum-value-removed';
  variableName: string;
  classification: 'additive' | 'breaking';
  /** For `variable-default-changed`: the previous default. */
  oldDefault?: string;
  /** For `variable-default-changed`: the new default. */
  newDefault?: string;
  /** For `variable-enum-value-added` / `variable-enum-value-removed`: the value. */
  value?: string;
  /**
   * What changed, in words, for `variable-default-changed`,
   * `variable-enum-added` and `variable-enum-removed`. For a variable the
   * template never references, every change that would otherwise be breaking
   * also carries (appended after `; ` when there is other text) `{name} is
   * not in the URL template, so no resolved URL moves`. A default changed on a
   * referenced variable without moving any resolved URL carries `either
   * default resolves to the same URL in its RFC 3986 form` after its text the
   * same way.
   */
  details?: string;
}

/**
 * The changes `diffServers` reports between two server lists: the
 * document-level kinds, which an `operation-modified` change carries as
 * `serverChanges` when the operation's effective servers differ (#299).
 */
export type ServerChange = BaseUrlChanged | ServerAdded | ServerRemoved | ServerModified;

/**
 * `ApiSpec.security` — the default every operation and webhook that declares
 * no `security` of its own inherits — differs between the two documents,
 * compared as sets of alternatives (order and repetition do not count; `[]`
 * and an undeclared list both mean no authentication). Reported once per
 * diff: an operation or webhook that inherits on both sides is not reported
 * again for it, while one that declares its own list on either side is
 * compared on what it actually requires (`securityChanged`).
 */
export interface DocumentSecurityChanged extends SourcePointers {
  kind: 'security-changed';
  /** The old document's list; `[]` when it declared none. */
  oldSecurity: SecurityRequirementSet[];
  /** The new document's list; `[]` when it declares none. */
  newSecurity: SecurityRequirementSet[];
  /**
   * Read from each side that inherits the default in both documents, by the
   * rule the inheriting node would be read by (`classifySecurityChange`):
   * the caller's when an operation does, the receiver's when a webhook or
   * a callback does (#382), each matched across the documents as its own
   * change is; breaking
   * if any such side breaks. A node that declares its own list on either
   * side is compared on its own (`securityChanged`), and one added or
   * removed is reported as such. When nothing inherits it in both
   * documents, no request reads both defaults, so the change is additive.
   */
  classification: 'additive' | 'breaking';
}

/**
 * A security scheme the new document declares under
 * `components.securitySchemes` (`ApiSpec.auth`) and the old did not,
 * matched by `schemeName` (#384). Breaking when the old document already
 * had the scheme in use — named by the effective requirement list,
 * `node.security ?? spec.security ?? []`, of one of its operations,
 * webhooks or callbacks — under no definition its `auth` carried: one the
 * parser cannot read and omits (an unknown `type`, an `http` scheme with
 * no `scheme`, an `openIdConnect` one with no `openIdConnectUrl`), or none
 * at all. Nothing says every old request carried what the new definition
 * reads, so `petKey: { type: http }` becoming `{ type: apiKey, in: header,
 * name: X-Key }` under `security: [{ petKey: [] }]` breaks, as the reverse
 * (a `security-scheme-removed` a requirement still names) does. A
 * definition the parser reads on both sides is never this change: an
 * `openIdConnect`, `mutualTLS` or `http digest` scheme becoming an
 * `apiKey` is a `security-scheme-modified` (`openIdConnect → apiKey`,
 * #662). Additive otherwise: no request built for the old document carried
 * it, and a requirement that starts naming it is reported as the
 * requirement change it is (`security-changed`, `securityChanged`). Listed
 * after the document's `security-changed` change and before the models,
 * with the removed and modified schemes after it.
 */
export interface SecuritySchemeAdded extends SourcePointers {
  kind: 'security-scheme-added';
  /** The key under `components.securitySchemes`, as the requirements name it. */
  schemeName: string;
  /** The definition as the new document declares it. */
  scheme: AuthScheme;
  classification: 'additive' | 'breaking';
}

/**
 * A security scheme the old document declared under
 * `components.securitySchemes` and the new does not (#384). Breaking when
 * some request read it: the scheme is in use in the old document — named
 * by the effective requirement list, `node.security ?? spec.security ??
 * []`, of one of its operations, webhooks or callbacks (#382), so the
 * document default counts only through a node that inherits it — or in the
 * new document, which
 * then requires what it does not define. Additive when nothing read it on
 * either side, as a change to a server variable no template references is
 * (#342): dropping a definition no request carries moves nothing on the
 * wire.
 */
export interface SecuritySchemeRemoved extends SourcePointers {
  kind: 'security-scheme-removed';
  /** The key under `components.securitySchemes`, as the requirements name it. */
  schemeName: string;
  /** The definition as the old document declared it. */
  scheme: AuthScheme;
  classification: 'additive' | 'breaking';
}

/**
 * A security scheme both documents declare whose definitions differ in
 * anything but `description` and `x-*` keys (documentation and extensions
 * are never a change, as everywhere in the differ) (#384). Breaking when
 * its wire form regressed and the scheme is in use in the new document
 * (named by the effective requirement list of one of its operations,
 * webhooks or callbacks, as for a removed scheme): an SDK built for the
 * old definition sends `X-Key` to a server that now reads `X-Api-Key`, and
 * a webhook handler built for it checks a header the sender no longer
 * carries. Additive when nothing in the new document uses it (no request
 * carries the old form to the new server), or when the definition only
 * grew.
 *
 * The wire form is the `kind`, the three `http` kinds read as one family
 * by scheme name — `basic`, `bearer`, or the `http` kind's `scheme`
 * compared folded (`foldHttpAuthScheme`), since HTTP authentication scheme
 * names are case-insensitive (RFC 9110 §11.1): `Digest` → `hoba` is
 * breaking in use, and `Digest` → `digest` is not a change at all, as
 * `Bearer` → `bearer` is none (#662); an `openIdConnect` scheme's
 * `openIdConnectUrl`, compared as written, any other string breaking in
 * use; an `apiKey`'s `in` and `name`, a header's name compared folded
 * (`foldHeaderName`) since HTTP header names are
 * case-insensitive (RFC 9110 §5.1) — a header respelled `X-Key` → `x-key`
 * is still reported, with the spelling in `details`, but is additive, as a
 * case-only header parameter rename is, while a query or cookie name is
 * case-sensitive, so the same respelling there is breaking in use; and an
 * `oauth2` scheme's `flows`, read the way `security-changed` reads a
 * requirement's alternatives: a flow added beside unchanged ones, or a
 * `refreshUrl` added to a flow that had none, is an alternative a caller
 * may use and is additive, while a flow removed, or a URL a flow already
 * declared (`authorizationUrl`, `tokenUrl`, `refreshUrl`) changed or
 * removed, is breaking in use. Each flow's `scopes` map is the
 * requirement's to need, which `security-changed` compares, so a scope
 * added, re-described, or removed while no requirement names it is
 * reported but additive; a scope the old definition offered in some flow,
 * the new offers in none, and a requirement in the new document still
 * names on the scheme is breaking, `details` naming it: the document now
 * asks for what its definition no longer offers, as it does for a removed
 * scheme a requirement still names.
 */
export interface SecuritySchemeModified extends SourcePointers {
  kind: 'security-scheme-modified';
  /** The key under `components.securitySchemes`, as the requirements name it. */
  schemeName: string;
  /** The definition as the old document declared it. */
  oldScheme: AuthScheme;
  /** The definition as the new document declares it. */
  newScheme: AuthScheme;
  /**
   * What changed, in words: `apiKey → http basic` (`http bearer`, `http
   * Digest` with the scheme as written, `oauth2`, `openIdConnect`,
   * `mutualTLS`) for a changed kind, and `http Digest → http hoba` for an
   * `http` scheme renamed; `openIdConnectUrl "https://auth.example.com/…" →
   * "https://login.example.com/…"` for an `openIdConnect` scheme whose URL
   * moved; `apiKey in header "X-Key" → in header "X-Api-Key"` for an
   * `apiKey` whose location or name moved; `oauth2 flows changed`
   * when anything but a `scopes` map moved in an `oauth2` scheme's flows,
   * `oauth2 scopes changed` when only scopes did, either followed by
   * `; required scope "write:pets" removed` (`required scopes "a", "b"
   * removed`, sorted) when a scope a requirement in the new document still
   * names is no longer offered.
   */
  details: string;
  classification: 'additive' | 'breaking';
}

/**
 * The changes `diffAuthSchemes` reports between two documents' `auth`
 * lists: added, then removed, then modified, each in its document's order.
 */
export type SecuritySchemeChange = SecuritySchemeAdded | SecuritySchemeRemoved | SecuritySchemeModified;

/**
 * Programmatic options for `diffSpecs` and `diffCommand`. In an
 * `oagen.config.ts` file, use `OagenConfig["diff"]` instead.
 */
export interface DiffConfig {
  /**
   * The breaking changes that are accepted. Each entry names one change of
   * the report, with a reason. `oagen diff --sdk` exits `2` when a breaking
   * change has a part that no active entry covers, when an active entry
   * covers nothing, and when an entry is not valid. An empty list accepts
   * nothing, and makes the report say what an entry for each breaking
   * change must name.
   */
  allow?: DiffApproval[];
  /**
   * @deprecated Internal compatibility option for direct calls to diffCommand only.
   * diffSpecs compares SDK changes and ignores this list. Configure HTTP
   * approvals in OagenConfig["diff"].allow for the CLI.
   */
  wireAllow?: import('./wire-approvals.js').WireApprovalRule[];
}

/** What each SDK approval carries beside the change it names. */
export interface DiffApprovalRecord {
  /** Why the change is accepted. Required, and not blank. */
  reason: string;
  /** A reference to the issue or the decision behind the approval. Not blank when present. */
  issue?: string;
  /**
   * `false` keeps the entry as a record without its effect: its shape is
   * checked, it approves nothing, and it is never reported as unmatched.
   * Default `true`.
   */
  approved?: boolean;
  /**
   * The version of the old document the entry applies to: the value the
   * report prints as `oldVersion`, the document's `info.version`, compared
   * as written. That value is a string, or a number when the document
   * writes its version as a YAML number (`version: 1.0` is `1`). An entry
   * whose version is not that of the document approves nothing, so the run
   * fails until the entry is removed.
   */
  oldVersion?: string | number;
  /** The version of the new document the entry applies to (`DiffReport.newVersion`), as `oldVersion`. */
  newVersion?: string | number;
}

/**
 * How many changes of the report an entry names, or how many entries of a
 * list a nested entry names, when more than one carries its kind and keys.
 * The default is 1.
 *
 * Almost each name stands for one thing, and `count` is absent. Two
 * changes share their kind and keys only when a document declares one
 * server URL template two times (`server-removed`, `server-modified`). Two
 * entries of a list share theirs when the report cannot tell them apart by
 * name: two `string` variants of one union that each have other limits
 * (`variant-constraints-changed`, `variant: 'string'`). The report then
 * prints `count: 2` in `approval.entry` or in the part, and an entry must
 * give the same number. An entry for one thus does not accept a second
 * one of the same name that a later document adds: the count is then
 * another, and the entry approves nothing.
 */
export interface DiffApprovalCount {
  count?: number;
}

/**
 * One accepted breaking change of an `oagen diff` report (#754): the
 * `kind` of the change, the keys that name a change of that kind, spelled
 * as the report spells them, and optionally the parts of the change the
 * entry accepts.
 *
 * Matching is exact. A value is compared as written, with no pattern, no
 * wildcard and no case folding, and a key the change does not carry must
 * be absent from the entry. One entry thus names one change; where the
 * report has two changes of one kind and one set of keys, the entry names
 * them with `count` (`DiffApprovalCount`).
 *
 * An entry that names no part covers every part of its change that breaks.
 * An entry that names parts covers those parts only: a flag (`{
 * responseStatusCodeChanged: true }`), or an entry of a list named by its
 * own `kind` and name keys (`{ paramChanges: [{ kind: 'param-removed',
 * paramName: 'limit', paramLocation: 'query' }] }`), with a `count` when
 * the list has more than one such entry that breaks. A change is approved
 * only when an active entry covers each part of it that breaks, so an
 * entry for a status code move does not accept a parameter removed later
 * on the same operation. Each part an active entry names must cover a part
 * that breaks in this report; if not, the run fails.
 *
 * An entry approves by name. It names a change and its parts, with a
 * count where one is needed; it does not record the old and the new
 * value. While the entry stays, it thus also approves another break of
 * the part it names: an entry for a `200` → `201` status code covers a
 * later `200` → `202`, and an entry for the first of two `string`
 * variants covers a later report in which the second one breaks in its
 * place. `oldVersion` and `newVersion` hold an entry to one pair of
 * documents.
 *
 * A kind the differ always classifies as `additive` has no entry type, and
 * a key or a part that is not known for the kind is an error: a typo never
 * widens an approval. So is a key set to `undefined`: a value computed
 * from nothing must not read as a key left out. A nested entry of a kind
 * that never breaks (`field-deprecated-changed`, `variant-added`) has no
 * entry type either, and is refused in the same way.
 *
 * Give each key the value the report prints, with its type. A name is a
 * string; where a document writes one as a YAML number or boolean (a
 * parameter `name: 789`), the report prints that value and an entry takes
 * it, though the types here say `string`. A value that is not a string, a
 * number or a boolean cannot be given: a `statusCode` of `NaN` in an IR
 * built by hand (it prints `null`), a version that is a list. Approve such
 * a change without parts or without a version.
 */
export type DiffApproval = DiffApprovalRecord & DiffApprovalCount & DiffApprovalTarget;

/** The change a `DiffApproval` names, and the parts of it the entry accepts. */
export type DiffApprovalTarget =
  | { kind: 'model-removed' | 'enum-removed' | 'service-removed'; name: string }
  /** A rename is named by its two names, so the approval says where the model or the enum went. */
  | { kind: 'model-renamed' | 'enum-renamed'; oldName: string; newName: string }
  | ({ kind: 'model-modified'; name: string } & ModelModifiedParts)
  | ({ kind: 'enum-modified'; name: string } & EnumModifiedParts)
  | { kind: 'operation-removed'; serviceName: string; operationName: string }
  | ({ kind: 'operation-modified'; serviceName: string; operationName: string } & OperationModifiedParts)
  | { kind: 'webhook-removed'; name: string; httpMethod: string }
  | ({ kind: 'webhook-modified'; name: string; httpMethod: string } & ReceivedRequestParts)
  | ({ kind: 'callback-removed'; name: string; expression: string; httpMethod: string } & CallbackSite)
  | ({ kind: 'callback-modified'; name: string; expression: string; httpMethod: string } & CallbackSite &
      ReceivedRequestParts)
  /** Reported one time for each diff, so the kind names it. */
  | { kind: 'base-url-changed' }
  | { kind: 'server-removed'; url: string }
  | ({ kind: 'server-modified'; url: string } & ServerModifiedParts)
  /** The document's `security`, reported one time for each diff. */
  | { kind: 'security-changed' }
  | { kind: 'security-scheme-added' | 'security-scheme-removed' | 'security-scheme-modified'; schemeName: string };

/**
 * The nested entries an approval names in one list: at least one. An
 * empty list would name no part, and is an error.
 */
export type ApprovedEntries<T> = [T, ...T[]];

/** The parts of a `model-modified` change an entry can name. */
export interface ModelModifiedParts {
  /** The model's own limits (`ModelModified.constraintsChanged`). */
  constraintsChanged?: true;
  fieldChanges?: ApprovedEntries<FieldChangeApproval>;
  variantChanges?: ApprovedEntries<VariantChangeApproval>;
}

/** The parts of an `enum-modified` change an entry can name. */
export interface EnumModifiedParts {
  valueChanges?: ApprovedEntries<EnumValueChangeApproval>;
}

/**
 * The parts of an `operation-modified` change an entry can name: each flag
 * the differ can classify as breaking, and each list whose entries carry a
 * classification. `serversChanged`, `responseHeadersChanged` and
 * `responseContentTypesChanged` only say that their list is not empty, so
 * an entry names the entries of the list. `tagsChanged`,
 * `deprecatedChanged` and `extensionsChanged` are always additive.
 */
export interface OperationModifiedParts {
  responseChanged?: true;
  responseStatusCodeChanged?: true;
  requestBodyChanged?: true;
  requestBodyRequiredChanged?: true;
  requestBodyEncodingChanged?: true;
  /** The request body media types (`requestBodyContentTypeChange`), as one part. */
  requestBodyContentTypesChanged?: true;
  httpMethodChanged?: true;
  pathChanged?: true;
  paginatedChanged?: true;
  paginationStrategyChanged?: true;
  paginationParamChanged?: true;
  paginationLimitParamChanged?: true;
  paginationDataPathChanged?: true;
  paginationPageStartChanged?: true;
  paginationEndOfIterationChanged?: true;
  injectIdempotencyKeyChanged?: true;
  /** The error responses, as one part: the report does not list them one by one. */
  errorsChanged?: true;
  /** The `default` and range responses, as one part. */
  fallbackResponsesChanged?: true;
  securityChanged?: true;
  paramChanges?: ApprovedEntries<ParamChangeApproval>;
  responseContentTypeChanges?: ApprovedEntries<ResponseContentTypesChangeApproval>;
  responseHeaderChanges?: ApprovedEntries<ResponseHeaderChangeApproval>;
  serverChanges?: ApprovedEntries<ServerChangeApproval>;
  envelopeFieldChanges?: ApprovedEntries<FieldChangeApproval>;
}

/**
 * The parts of a `webhook-modified` or a `callback-modified` change an
 * entry can name. The report gives the payload one flag, so
 * `requestBodyChanged` is one part: the payload's type, encoding,
 * requiredness and media types together.
 */
export interface ReceivedRequestParts {
  requestBodyChanged?: true;
  responsesChanged?: true;
  securityChanged?: true;
  paramChanges?: ApprovedEntries<ReceivedParamChangeApproval>;
}

/** The parts of a `server-modified` change an entry can name. */
export interface ServerModifiedParts {
  variableChanges?: ApprovedEntries<ServerVariableChangeApproval>;
}

/**
 * A `fieldChanges` or `envelopeFieldChanges` entry, named by its kind and
 * field. Each nested entry type below has the kinds of its list that can
 * break, and no other: a format, a `deprecated` flag and extensions never
 * break, so an entry for one has nothing to approve and is refused.
 */
export type FieldChangeApproval = DiffApprovalCount & {
  kind: Exclude<
    FieldChange['kind'],
    'field-format-changed' | 'field-deprecated-changed' | 'field-extensions-changed' | 'field-description-changed'
  >;
  fieldName: string;
};
/**
 * A `variantChanges` entry, named by its kind and its `variant` label. Two
 * variants can carry one label (two `string` variants, the literals `1`
 * and `'1'`); `count` then says how many the entry names.
 */
export type VariantChangeApproval = DiffApprovalCount & {
  kind: Exclude<VariantChange['kind'], 'variant-added'>;
  variant: string;
};
/** A `valueChanges` entry, named by its kind and value name. */
export type EnumValueChangeApproval = DiffApprovalCount & {
  kind: Exclude<EnumValueChange['kind'], 'value-deprecated-changed' | 'value-description-changed'>;
  valueName: string;
};
/** A `paramChanges` entry of an operation, named by its kind, name and location together. */
export type ParamChangeApproval = DiffApprovalCount & {
  kind: Exclude<
    ParamChange['kind'],
    'param-format-changed' | 'param-deprecated-changed' | 'param-description-changed' | 'param-name-changed'
  >;
  paramName: string;
  paramLocation: ParamLocation;
};
/**
 * A `paramChanges` entry of a webhook or a callback. The receiver reads a
 * parameter and never supplies it, so fewer kinds can break there: one
 * added and a default never do.
 */
export type ReceivedParamChangeApproval = DiffApprovalCount & {
  kind:
    | 'param-removed'
    | 'param-type-changed'
    | 'param-required-changed'
    | 'param-content-type-changed'
    | 'param-serialization-changed'
    | 'param-constraints-changed';
  paramName: string;
  paramLocation: ParamLocation;
};
/** A `responseHeaderChanges` entry, named by its kind, header and response entry (`statusCode` or `fallback`). */
export type ResponseHeaderChangeApproval = DiffApprovalCount &
  Pick<ResponseHeaderChange, 'statusCode' | 'fallback'> & {
    kind:
      | 'header-removed'
      | 'header-type-changed'
      | 'header-required-changed'
      | 'header-serialization-changed'
      | 'header-constraints-changed';
    headerName: string;
  };
/** A `responseContentTypeChanges` entry, named by its response entry (`statusCode` or `fallback`). */
export type ResponseContentTypesChangeApproval = Pick<ResponseContentTypesChange, 'statusCode' | 'fallback'> &
  DiffApprovalCount;
/** A `variableChanges` entry, named by its kind and variable, and by its `value` when the kind carries one. */
export type ServerVariableChangeApproval = DiffApprovalCount & {
  kind: 'variable-removed' | 'variable-default-changed' | 'variable-enum-added' | 'variable-enum-value-removed';
  variableName: string;
  value?: string;
};
/** A `serverChanges` entry of an operation, named and narrowed as the document-level change of its kind is. */
export type ServerChangeApproval = DiffApprovalCount &
  (
    | { kind: 'base-url-changed' }
    | { kind: 'server-removed'; url: string }
    | ({ kind: 'server-modified'; url: string } & ServerModifiedParts)
  );

/**
 * What `diffSpecs` returns when `allow` is given (#754): the report,
 * with an `approval` on each breaking change, the approved and unapproved
 * counts beside `summary.breaking`, and what is wrong with the entries.
 * `changes` are otherwise the same, and `summary.breaking` still counts
 * each breaking change, approved or not.
 */
export interface DiffReportWithApprovals extends Omit<DiffReport, 'changes' | 'summary'> {
  changes: ReviewedChange[];
  summary: DiffReport['summary'] & {
    /** The breaking changes each breaking part of which an active entry covers. */
    approvedBreaking: number;
    /** The breaking changes that have at least one part no active entry covers. */
    unapprovedBreaking: number;
  };
  approvals: DiffApprovals;
}

/** A change of a report with approvals: a breaking change carries `approval`, an additive one does not. */
export type ReviewedChange = Change & { approval?: ChangeApproval };

/** Whether a breaking change is approved, and by which entries. */
export interface ChangeApproval {
  /** `true` when an active entry covers each entry of `parts`. */
  approved: boolean;
  /**
   * The `kind` of the change and the keys that name it: the start of an
   * entry for this change. Add the keys of one of the `parts` and a `reason`
   * to accept that part. With a `reason` only, the entry accepts each part
   * of the change, also a part that breaks in a later document.
   * It has a `count` when the report has more than one breaking change of
   * this kind and these keys; each of them then prints the same `approval`,
   * with the parts of them all, and one entry approves them together.
   */
  entry: Record<string, unknown>;
  /**
   * Each part of the change that breaks, by its name, one time each. Never
   * empty. A name that stands for more than one entry of a list has a
   * `count`.
   */
  parts: BreakingPartApproval[];
}

/** One part of a breaking change, and the entries that cover it. */
export interface BreakingPartApproval {
  /**
   * The part, as an entry names it: `{ responseStatusCodeChanged: true }`,
   * `{ paramChanges: [{ kind: 'param-removed', paramName: 'limit',
   * paramLocation: 'query' }] }`, or `{}` for a change that has no smaller
   * part. Copy its keys into `entry` to narrow an approval to this part.
   */
  part: Record<string, unknown>;
  approved: boolean;
  /** The active entries that cover the part, by their position in the SDK approval list. */
  approvedBy: Array<{ index: number; reason: string; issue?: string }>;
}

/** What is wrong with the SDK approval entries, and which are records only. */
export interface DiffApprovals {
  /** Each active entry, or named part of one, that covers no breaking part of this report. */
  unmatched: UnmatchedDiffApproval[];
  /** Each entry that is not valid, and a `diff` section or an `allow` list that is not. */
  invalid: InvalidDiffApproval[];
  /** The positions of the entries with `approved: false`. */
  inactive: number[];
}

/** An active entry, or one part it names, that approves nothing. */
export interface UnmatchedDiffApproval {
  /** The position of the entry in the SDK approval list. */
  index: number;
  /** The `kind` and the keys the entry names. */
  entry: Record<string, unknown>;
  /** The named part that covers nothing, when the entry itself matches a breaking change. */
  part?: Record<string, unknown>;
  /** Why the entry approves nothing. */
  why: string;
}

/** An entry that is not valid. `index` is absent when the section or the list itself is not valid. */
export interface InvalidDiffApproval {
  index?: number;
  errors: string[];
}
