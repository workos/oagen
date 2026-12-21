import { InternalError } from '../errors.js';
import type {
  Change,
  DiffApproval,
  EnumModified,
  EnumModifiedParts,
  EnumValueChange,
  EnumValueChangeApproval,
  FieldChange,
  FieldChangeApproval,
  ModelModified,
  ModelModifiedParts,
  OperationModified,
  OperationModifiedParts,
  ParamChange,
  ParamChangeApproval,
  ReceivedParamChangeApproval,
  ReceivedRequestModified,
  ReceivedRequestParts,
  ResponseContentTypesChange,
  ResponseHeaderChange,
  ResponseHeaderChangeApproval,
  ServerChange,
  ServerChangeApproval,
  ServerModified,
  ServerModifiedParts,
  ServerVariableChange,
  ServerVariableChangeApproval,
  VariantChange,
  VariantChangeApproval,
} from './types.js';

/**
 * The parts of a change that break, and the vocabulary that names them
 * (#754).
 *
 * The differ decides the classification of a change from a list of parts:
 * one entry for each flag or nested entry that breaks. A change is
 * `breaking` exactly when its list is not empty (`classified`). The list
 * stays out of the report: a side table holds it (`breakingPartsOf`), so
 * `diffSpecs` returns the same objects with or without it.
 *
 * `CHANGE_SCHEMA` is the one description of that vocabulary. The differ
 * builds each part through it, and the approvals of `diff.allow` are
 * validated and matched through it (`approvals.ts`). An approval can thus
 * name only a part that the differ can record.
 */

/**
 * A value of a key that names a change. A name is a string; a document
 * that writes one as a YAML number or boolean (`name: 789`) gives the
 * report that value, so it is a value here too. `parents` holds the
 * callbacks above a nested callback.
 */
export type IdentityValue = string | number | boolean | ReadonlyArray<Readonly<Record<string, string>>>;

/**
 * The keys that name a change or a nested entry, as the report spells them:
 * `kind` first when the node has one, then the keys of its schema in
 * order. A key that the node does not carry is absent. Two nodes are the
 * same node exactly when `JSON.stringify` gives the same text for both.
 */
export type PartIdentity = Readonly<Record<string, IdentityValue>>;

/**
 * One step from a change down to a part of it: a flag, or one entry of a
 * list. `index` is the position of the entry in its list. It names nothing
 * (`stepId` does not read it); it tells two entries that carry one
 * identity apart, so they can be counted.
 */
export type PartStep =
  | { readonly flag: string }
  | { readonly list: string; readonly item: PartIdentity; readonly index: number };

/**
 * The path from a change to one part of it that breaks. An empty path is
 * the change as a whole: a change that has no smaller part, such as
 * `model-removed`. A flag ends a path. A list entry ends a path, or has
 * its own parts below it (`serverChanges` → `variableChanges`).
 */
export type BreakingPart = readonly PartStep[];

/**
 * The type of a key that names a node: a `name` (a string, or the number
 * or boolean a document wrote in its place), a `number` (a status code), or
 * the `parents` of a nested callback.
 */
export interface KeySchema {
  readonly key: string;
  readonly type: 'name' | 'number' | 'parents';
  /** `true` when every node of the kind carries the key. */
  readonly required: boolean;
}

/** What names a change or a nested entry of one kind, and which parts of it can break. */
export interface NodeSchema {
  /** The keys that name the node, in the order an identity lists them. */
  readonly keys: readonly KeySchema[];
  /** The flags of the node that name a part that can break. */
  readonly flags: readonly string[];
  /** The lists of the node that hold entries that can break. */
  readonly lists: Readonly<Record<string, ListSchema>>;
  /** `false` for a kind that the differ always classifies as `additive`. */
  readonly breaks: boolean;
  /**
   * Groups of keys of which a node carries exactly one, in full: the two
   * ways to name the owner of a callback.
   */
  readonly oneOf?: readonly (readonly string[])[];
}

/** The entries of one list: a schema for each `kind`, or one schema when the entries have no `kind`. */
export type ListSchema =
  | { readonly kinds: Readonly<Record<string, NodeSchema>>; readonly node?: undefined }
  | { readonly node: NodeSchema; readonly kinds?: undefined };

type Classification = 'additive' | 'breaking';

/** Each key of each member of a union. */
type KeyOf<C> = C extends unknown ? keyof C & string : never;
/** Each key of `C` that holds a flag. */
type FlagOf<C> = C extends unknown
  ? { [K in keyof C & string]-?: NonNullable<C[K]> extends boolean ? K : never }[keyof C & string]
  : never;
/** Each key of `C` that holds a list of entries. */
type ListOf<C> = C extends unknown
  ? { [K in keyof C & string]-?: NonNullable<C[K]> extends readonly object[] ? K : never }[keyof C & string]
  : never;

const text = <K extends string>(key: K, required = true) => ({ key, type: 'name', required }) as const;
const code = <K extends string>(key: K, required = true) => ({ key, type: 'number', required }) as const;

/** A `NodeSchema` that can break, with the names of its flags `F` and of its lists `L` kept in its type. */
interface TypedNode<F extends string, L extends string> extends Omit<NodeSchema, 'flags' | 'lists' | 'breaks'> {
  readonly flags: readonly F[];
  readonly lists: Readonly<Record<L, ListSchema>>;
  readonly breaks: true;
}

/**
 * A schema for the nodes of type `C`. The type parameter makes the compiler
 * check each key, flag and list name against the type of the report.
 */
function node<C>() {
  return <const F extends FlagOf<C> = never, const L extends ListOf<C> = never>(spec: {
    keys?: ReadonlyArray<KeySchema & { key: KeyOf<C> }>;
    flags?: readonly F[];
    lists?: Readonly<Record<L, ListSchema>>;
    oneOf?: readonly (readonly KeyOf<C>[])[];
  }): TypedNode<F, L> => ({
    keys: spec.keys ?? [],
    flags: spec.flags ?? [],
    lists: spec.lists ?? ({} as Readonly<Record<L, ListSchema>>),
    breaks: true,
    ...(spec.oneOf ? { oneOf: spec.oneOf } : {}),
  });
}

/**
 * A list whose entries carry a `kind`: one schema for each member of the
 * union `U`. The result keeps which kinds can break in its type, so the
 * types of the entries an approval can give are checked against it below.
 */
function kinds<U extends { kind: string }>() {
  return <const T extends Readonly<Record<U['kind'], NodeSchema>>>(
    nodes: T,
  ): { readonly kinds: T; readonly node?: undefined } => ({ kinds: nodes });
}

/** A kind that never breaks: there is nothing to approve. */
const ADDITIVE = { keys: [], flags: [], lists: {}, breaks: false } as const;

/**
 * `schema` for a kind of its list that the differ never classifies as
 * breaking. This is the one statement of it: an approval for the kind is
 * refused (`approvals.ts`), and `listParts` refuses a breaking entry of the
 * kind from the differ, so a classifier that starts to return `breaking`
 * for it fails each test that meets it until this schema says so too.
 */
const never = <N extends NodeSchema>(schema: N): Omit<N, 'breaks'> & { readonly breaks: false } => ({
  ...schema,
  breaks: false,
});

const FIELD = node<FieldChange>()({ keys: [text('fieldName')] });
/** A field of a model or of a list envelope, named by its change kind and field name. */
const FIELD_CHANGES = kinds<FieldChange>()({
  'field-added': FIELD,
  'field-removed': FIELD,
  'field-type-changed': FIELD,
  'field-format-changed': never(FIELD),
  'field-required-changed': FIELD,
  'field-default-changed': FIELD,
  'field-access-changed': FIELD,
  'field-deprecated-changed': never(FIELD),
  'field-extensions-changed': never(FIELD),
  'field-description-changed': never(FIELD),
  'field-constraints-changed': FIELD,
});

const VARIANT = node<VariantChange>()({ keys: [text('variant')] });
const VARIANT_CHANGES = kinds<VariantChange>()({
  'variant-added': never(VARIANT),
  'variant-removed': VARIANT,
  'discriminator-changed': VARIANT,
  'composition-changed': VARIANT,
  'variant-constraints-changed': VARIANT,
});

const ENUM_VALUE = node<EnumValueChange>()({ keys: [text('valueName')] });
const VALUE_CHANGES = kinds<EnumValueChange>()({
  'value-added': ENUM_VALUE,
  'value-removed': ENUM_VALUE,
  'value-changed': ENUM_VALUE,
  'value-deprecated-changed': never(ENUM_VALUE),
  'value-description-changed': never(ENUM_VALUE),
});

/** A parameter is named by its location and name together: a path `id` can sit beside a query `id`. */
const PARAM = node<ParamChange>()({ keys: [text('paramName'), text('paramLocation')] });
/** The parameters of an operation, judged from the caller's side (`classifyParamChange`). */
const PARAM_CHANGES = kinds<ParamChange>()({
  'param-added': PARAM,
  'param-removed': PARAM,
  'param-type-changed': PARAM,
  'param-format-changed': never(PARAM),
  'param-required-changed': PARAM,
  'param-default-changed': PARAM,
  'param-deprecated-changed': never(PARAM),
  'param-description-changed': never(PARAM),
  'param-name-changed': never(PARAM),
  'param-content-type-changed': PARAM,
  'param-serialization-changed': PARAM,
  'param-constraints-changed': PARAM,
});
/**
 * The parameters of a webhook or a callback, judged from the receiver's
 * side (`diffWebhookParams`): one added and a default never break
 * there, since the receiver reads the value and never supplies it.
 */
const RECEIVED_PARAM_CHANGES = kinds<ParamChange>()({
  'param-added': never(PARAM),
  'param-removed': PARAM,
  'param-type-changed': PARAM,
  'param-format-changed': never(PARAM),
  'param-required-changed': PARAM,
  'param-default-changed': never(PARAM),
  'param-deprecated-changed': never(PARAM),
  'param-description-changed': never(PARAM),
  'param-name-changed': never(PARAM),
  'param-content-type-changed': PARAM,
  'param-serialization-changed': PARAM,
  'param-constraints-changed': PARAM,
});

/** A response entry is named by its status code or its fallback key; a lone 2xx of a hand-built IR has neither. */
const HEADER = node<ResponseHeaderChange>()({
  keys: [text('headerName'), code('statusCode', false), text('fallback', false)],
});
const RESPONSE_HEADER_CHANGES = kinds<ResponseHeaderChange>()({
  'header-added': never(HEADER),
  'header-removed': HEADER,
  'header-type-changed': HEADER,
  'header-serialization-changed': HEADER,
  'header-format-changed': never(HEADER),
  'header-required-changed': HEADER,
  'header-name-changed': never(HEADER),
  'header-deprecated-changed': never(HEADER),
  'header-description-changed': never(HEADER),
  'header-constraints-changed': HEADER,
});

const RESPONSE_CONTENT_TYPE_CHANGES: ListSchema = {
  node: node<ResponseContentTypesChange>()({ keys: [code('statusCode', false), text('fallback', false)] }),
};

/** A variable change is named by its variable; an enum value change by its value too. */
const VARIABLE = node<ServerVariableChange>()({ keys: [text('variableName'), text('value', false)] });
const VARIABLE_CHANGES = kinds<ServerVariableChange>()({
  'variable-added': never(VARIABLE),
  'variable-removed': VARIABLE,
  'variable-default-changed': VARIABLE,
  'variable-enum-added': VARIABLE,
  'variable-enum-removed': never(VARIABLE),
  'variable-enum-value-added': never(VARIABLE),
  'variable-enum-value-removed': VARIABLE,
});

const NAMED = node<Extract<Change, { name: string }>>()({ keys: [text('name')] });
/** A rename is named by its two names (#868). It has no smaller part. */
const RENAMED = node<Extract<Change, { kind: 'model-renamed' | 'enum-renamed' }>>()({
  keys: [text('oldName'), text('newName')],
});
const OPERATION = node<Extract<Change, { kind: 'operation-removed' }>>()({
  keys: [text('serviceName'), text('operationName')],
});
const WEBHOOK = node<Extract<Change, { kind: 'webhook-removed' }>>()({ keys: [text('name'), text('httpMethod')] });
const SCHEME = node<Extract<Change, { schemeName: string }>>()({ keys: [text('schemeName')] });
const DOCUMENT = node<Change>()({});
const SERVER_REMOVED = node<Extract<Change, { kind: 'server-removed' }>>()({ keys: [text('url')] });

type CallbackChange = Extract<Change, { kind: 'callback-removed' | 'callback-modified' }>;
/**
 * A callback is named by its own triple and by its owner: an operation
 * (`serviceName` + `operationName`) or a webhook (`webhookName` +
 * `webhookMethod`), then the callbacks between the owner and itself
 * (`parents`) when it is nested.
 */
const CALLBACK_KEYS = [
  text('name'),
  text('expression'),
  text('httpMethod'),
  text('serviceName', false),
  text('operationName', false),
  text('webhookName', false),
  text('webhookMethod', false),
  { key: 'parents', type: 'parents', required: false },
] as const satisfies ReadonlyArray<KeySchema & { key: KeyOf<CallbackChange> }>;
const CALLBACK_OWNERS = [
  ['serviceName', 'operationName'],
  ['webhookName', 'webhookMethod'],
] as const;
const CALLBACK_REMOVED = node<CallbackChange>()({ keys: CALLBACK_KEYS, oneOf: CALLBACK_OWNERS });

/** `model-modified`: the model's own limits, each field change and each variant change. */
export const MODEL_MODIFIED = node<ModelModified>()({
  keys: [text('name')],
  flags: ['constraintsChanged'],
  lists: { fieldChanges: FIELD_CHANGES, variantChanges: VARIANT_CHANGES },
});

/** `enum-modified`: each value change. */
export const ENUM_MODIFIED = node<EnumModified>()({ keys: [text('name')], lists: { valueChanges: VALUE_CHANGES } });

/** `server-modified`: each variable change. Also the schema of the same change under `serverChanges`. */
export const SERVER_MODIFIED = node<ServerModified>()({
  keys: [text('url')],
  lists: { variableChanges: VARIABLE_CHANGES },
});

/**
 * The server changes of an operation are the document-level kinds, so each
 * is named, and narrowed, as the document-level change is.
 */
const SERVER_CHANGES = kinds<ServerChange>()({
  'base-url-changed': DOCUMENT,
  'server-added': ADDITIVE,
  'server-removed': SERVER_REMOVED,
  'server-modified': SERVER_MODIFIED,
});

/**
 * `operation-modified`: each flag that the differ can classify as breaking,
 * and each list whose entries carry a classification. A flag that only
 * says that a list is not empty (`serversChanged`) is not a part: the
 * entries of the list are. A flag that is always additive (`tagsChanged`)
 * is not a part either.
 */
export const OPERATION_MODIFIED = node<OperationModified>()({
  keys: [text('serviceName'), text('operationName')],
  flags: [
    'responseChanged',
    'responseStatusCodeChanged',
    'requestBodyChanged',
    'requestBodyRequiredChanged',
    'requestBodyEncodingChanged',
    'requestBodyContentTypesChanged',
    'httpMethodChanged',
    'pathChanged',
    'paginatedChanged',
    'paginationStrategyChanged',
    'paginationParamChanged',
    'paginationLimitParamChanged',
    'paginationDataPathChanged',
    'paginationPageStartChanged',
    'paginationEndOfIterationChanged',
    'injectIdempotencyKeyChanged',
    'errorsChanged',
    'fallbackResponsesChanged',
    'securityChanged',
  ],
  lists: {
    paramChanges: PARAM_CHANGES,
    responseContentTypeChanges: RESPONSE_CONTENT_TYPE_CHANGES,
    responseHeaderChanges: RESPONSE_HEADER_CHANGES,
    serverChanges: SERVER_CHANGES,
    envelopeFieldChanges: FIELD_CHANGES,
  },
});

/**
 * What a `webhook-modified` and a `callback-modified` change share: the
 * payload, the accepted responses, the security and each parameter change.
 * The report gives one flag for the payload, so the payload is one part.
 */
export const RECEIVED_REQUEST = node<ReceivedRequestModified>()({
  flags: ['requestBodyChanged', 'responsesChanged', 'securityChanged'],
  lists: { paramChanges: RECEIVED_PARAM_CHANGES },
});

const WEBHOOK_MODIFIED: NodeSchema & { readonly breaks: true } = { ...RECEIVED_REQUEST, keys: WEBHOOK.keys };
const CALLBACK_MODIFIED: NodeSchema & { readonly breaks: true } = {
  ...RECEIVED_REQUEST,
  keys: CALLBACK_KEYS,
  oneOf: CALLBACK_OWNERS,
};

/** `true` exactly when the type of the report lets a change of kind `K` be `breaking`. */
type Breaks<K extends Change['kind']> = 'breaking' extends Extract<Change, { kind: K }>['classification']
  ? true
  : false;

/** The kinds that can be `breaking`: the kinds an approval can name. */
export type BreakingChangeKind = { [K in Change['kind']]: Breaks<K> extends true ? K : never }[Change['kind']];

/**
 * The schema of each kind of change. The mapped type makes the build fail
 * when `Change` has a kind that has no entry here, and when `breaks` is
 * not what the type of that kind says: a kind typed `classification:
 * 'additive'` cannot be approved, and each other kind must have an
 * identity.
 */
export const CHANGE_SCHEMA: { readonly [K in Change['kind']]: NodeSchema & { readonly breaks: Breaks<K> } } = {
  'model-added': ADDITIVE,
  'model-removed': NAMED,
  'model-renamed': RENAMED,
  'model-modified': MODEL_MODIFIED,
  'enum-added': ADDITIVE,
  'enum-removed': NAMED,
  'enum-renamed': RENAMED,
  'enum-modified': ENUM_MODIFIED,
  'service-added': ADDITIVE,
  'service-removed': NAMED,
  'service-modified': ADDITIVE,
  'operation-added': ADDITIVE,
  'operation-removed': OPERATION,
  'operation-modified': OPERATION_MODIFIED,
  'base-url-changed': DOCUMENT,
  'server-added': ADDITIVE,
  'server-removed': SERVER_REMOVED,
  'server-modified': SERVER_MODIFIED,
  'security-changed': DOCUMENT,
  'security-scheme-added': SCHEME,
  'security-scheme-removed': SCHEME,
  'security-scheme-modified': SCHEME,
  'webhook-added': ADDITIVE,
  'webhook-removed': WEBHOOK,
  'webhook-modified': WEBHOOK_MODIFIED,
  'callback-added': ADDITIVE,
  'callback-removed': CALLBACK_REMOVED,
  'callback-modified': CALLBACK_MODIFIED,
};

/**
 * The kinds `DiffApproval` types are the kinds that can break, no more and
 * no fewer: the assignment fails to compile when the two sets differ.
 */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const approvalKindsAreTheBreakingKinds: Same<DiffApproval['kind'], BreakingChangeKind> = true;
void approvalKindsAreTheBreakingKinds;

/** The names of the parts a schema lets an entry name: its flags and its lists. */
type PartNames<N extends { flags: readonly string[]; lists: object }> =
  | N['flags'][number]
  | (keyof N['lists'] & string);

/**
 * The parts each `…Parts` type lets an entry name are the parts of the
 * schema of its kind: an assignment fails to compile when a flag or a list
 * is in one and not in the other.
 */
const partTypesAreTheSchemaParts: [
  Same<keyof ModelModifiedParts, PartNames<typeof MODEL_MODIFIED>>,
  Same<keyof EnumModifiedParts, PartNames<typeof ENUM_MODIFIED>>,
  Same<keyof OperationModifiedParts, PartNames<typeof OPERATION_MODIFIED>>,
  Same<keyof ReceivedRequestParts, PartNames<typeof RECEIVED_REQUEST>>,
  Same<keyof ServerModifiedParts, PartNames<typeof SERVER_MODIFIED>>,
] = [true, true, true, true, true];
void partTypesAreTheSchemaParts;

/** The kinds of a list that can break: the kinds a nested entry of an approval can have. */
type BreakingKindOf<L> = L extends { readonly kinds: infer T }
  ? { [K in keyof T]: T[K] extends { readonly breaks: true } ? K : never }[keyof T]
  : never;

/**
 * The kinds each nested entry type of an approval can have are the kinds
 * of its list that can break in the schema: an assignment fails to compile
 * when one is in the type and not in the schema, or the reverse.
 */
const nestedKindsAreTheBreakingKinds: [
  Same<FieldChangeApproval['kind'], BreakingKindOf<typeof FIELD_CHANGES>>,
  Same<VariantChangeApproval['kind'], BreakingKindOf<typeof VARIANT_CHANGES>>,
  Same<EnumValueChangeApproval['kind'], BreakingKindOf<typeof VALUE_CHANGES>>,
  Same<ParamChangeApproval['kind'], BreakingKindOf<typeof PARAM_CHANGES>>,
  Same<ReceivedParamChangeApproval['kind'], BreakingKindOf<typeof RECEIVED_PARAM_CHANGES>>,
  Same<ResponseHeaderChangeApproval['kind'], BreakingKindOf<typeof RESPONSE_HEADER_CHANGES>>,
  Same<ServerVariableChangeApproval['kind'], BreakingKindOf<typeof VARIABLE_CHANGES>>,
  Same<ServerChangeApproval['kind'], BreakingKindOf<typeof SERVER_CHANGES>>,
] = [true, true, true, true, true, true, true, true];
void nestedKindsAreTheBreakingKinds;

/** The schema of one entry of a list: by its `kind`, or the one schema of a list without kinds. */
export function itemSchema(list: ListSchema, kind: string | undefined): NodeSchema | undefined {
  if (list.kinds === undefined) return list.node;
  return kind !== undefined && Object.hasOwn(list.kinds, kind) ? list.kinds[kind] : undefined;
}

/**
 * The identity of `source` under `schema`: `kind` first when given, then
 * each key of the schema that `source` carries, in the schema's order. The
 * object is new, so its key order never depends on how `source` was
 * written.
 */
export function identityOf(schema: NodeSchema, source: object, kind?: string): PartIdentity {
  const identity: Record<string, IdentityValue> = {};
  if (kind !== undefined) identity.kind = kind;
  const values = source as Record<string, unknown>;
  for (const { key, type } of schema.keys) {
    if (!Object.hasOwn(values, key) || values[key] === undefined) continue;
    identity[key] =
      type === 'parents'
        ? (values[key] as ReadonlyArray<Record<string, string>>).map(({ name, expression, httpMethod }) => ({
            name,
            expression,
            httpMethod,
          }))
        : (values[key] as string | number | boolean);
  }
  return identity;
}

/**
 * The text that names one step: its flag, or its list and the identity of
 * the entry. Two steps name the same thing exactly when their texts are
 * equal. The position of an entry is not in the text.
 */
export function stepId(
  step: { readonly flag: string } | { readonly list: string; readonly item: PartIdentity },
): string {
  return 'flag' in step ? JSON.stringify([step.flag]) : JSON.stringify([step.list, step.item]);
}

/** The change as a whole: the one part of a change that has no smaller part. */
export const WHOLE: readonly BreakingPart[] = Object.freeze([Object.freeze([])]);
const NONE: readonly BreakingPart[] = Object.freeze([]);

/** The whole change when `breaks`, no part otherwise: the parts of a kind that has no smaller part. */
export function wholeIf(breaks: boolean): readonly BreakingPart[] {
  return breaks ? WHOLE : NONE;
}

/** The parts each change was classified from. Weak, so a change that is released takes its entry with it. */
const PARTS = new WeakMap<object, readonly BreakingPart[]>();

/** `C` without its classification, member by member. */
type Unclassified<C> = C extends unknown ? Omit<C, 'classification'> : never;

/**
 * `change` with the classification its parts give it, as its last key:
 * `breaking` when there is at least one part, `additive` when there is
 * none. The parts are recorded for the returned object, so the two cannot
 * disagree.
 */
export function classified<C extends { classification: Classification }>(
  change: Unclassified<C>,
  parts: readonly BreakingPart[],
): C {
  const out = { ...change, classification: parts.length > 0 ? 'breaking' : 'additive' } as unknown as C;
  PARTS.set(out, parts);
  return out;
}

/** `copy`, a change built from the keys of `source`, with the parts of `source` recorded for it. */
export function withPartsOf<C extends object>(copy: C, source: object): C {
  const parts = PARTS.get(source);
  if (parts) PARTS.set(copy, parts);
  return copy;
}

/**
 * The parts `change` was classified from: empty for an additive change. A
 * breaking change that has no recorded parts reads as one whole part, so
 * it stays breaking and stays approvable; the differ records parts for
 * each change it classifies as breaking, so this only applies to an object
 * the differ did not build.
 */
export function breakingPartsOf(change: { classification: Classification }): readonly BreakingPart[] {
  return PARTS.get(change) ?? wholeIf(change.classification === 'breaking');
}

/** The parts recorded for `change`, with no fallback: `undefined` when the differ recorded none. For tests. */
export function recordedBreakingParts(change: object): readonly BreakingPart[] | undefined {
  return PARTS.get(change);
}

/** One part for each flag that is `true`: `flags` maps each part flag of the kind to whether it breaks. */
export function flagParts<F extends string>(flags: Readonly<Record<F, boolean>>): BreakingPart[] {
  const parts: BreakingPart[] = [];
  for (const flag of Object.keys(flags) as F[]) {
    if (flags[flag]) parts.push([{ flag }]);
  }
  return parts;
}

/**
 * The parts below the entries of one list of a node: for each entry that
 * breaks, the entry itself, or — when the entry has parts of its own, as a
 * `server-modified` under `serverChanges` has — each of those below it.
 */
export function listParts<L extends string>(
  schema: { readonly lists: Readonly<Record<L, ListSchema>> },
  list: L,
  items: ReadonlyArray<{ kind?: string; classification: Classification }>,
): BreakingPart[] {
  const parts: BreakingPart[] = [];
  items.forEach((entry, index) => {
    const below = breakingPartsOf(entry);
    if (below.length === 0) return;
    const kind = typeof entry.kind === 'string' ? entry.kind : undefined;
    const node = itemSchema(schema.lists[list], kind);
    // The schema says which kinds can break, and an approval is read through
    // it. A breaking entry of a kind it does not have, or says never breaks,
    // would be a part that no entry can name.
    if (!node?.breaks) {
      throw new InternalError(
        `The differ classified a \`${kind}\` entry of \`${list}\` as breaking, and the schema of breaking parts says that the kind never breaks.`,
        'Update the schema of the kind in src/differ/breaking-parts.ts, and the approval type of the list in src/differ/types.ts.',
      );
    }
    const item = identityOf(node, entry, kind);
    for (const part of below) parts.push([{ list, item, index }, ...part]);
  });
  return parts;
}
