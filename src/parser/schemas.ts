import type {
  Model,
  ModelRef,
  Enum,
  EnumValue,
  Extensions,
  Field,
  TypeRef,
  Constraints,
  ConstraintSchema,
  PrimitiveType,
} from '../ir/types.js';
import { assertNever, walkTypeRef, collectModelTypeRefs } from '../ir/types.js';
import {
  closedObjectLimits,
  discriminatorComponents,
  dispatchAliases,
  idleLengthLimits,
} from '../ir/declared-schema.js';
import { CATCH_ALL_FIELD_DESCRIPTION } from '../ir/body-field.js';
import {
  conjoinSchemaRules,
  constraintSchema,
  evaluatedProperties,
  leavesNoItemPosition,
} from '../utils/schema-rules.js';
import { parentDispatches } from '../utils/discriminator.js';
import { localClosure } from '../utils/object-closure.js';
import { toPascalCase, cleanSchemaName, stripListItemMarkers, splitWords, numberedName } from '../utils/naming.js';
import { externalDocsEntry, readExternalDocs, type RawExternalDocs } from './external-docs.js';
import { SCHEMA_CONSUMED_EXTENSIONS, extensionsOf, schemaExtensionsEntry } from './extensions.js';
import { siblingDocsMode, type SiblingDocs } from './reference-objects.js';
import {
  componentKeyOf,
  deferMappingEntry,
  isPendingSchemaRef,
  isPendingVariant,
  markDerivedMapping,
  markPendingSchemaRef,
  pendingSchemaRef,
  pendingSiteFormatOf,
  pendingSiteLimitsOf,
  recordPendingSiteFormat,
  recordPendingSiteLimits,
  schemaRefOf,
  schemaRefTarget,
  schemaRefTokens,
  schemaRefValue,
  withoutNull,
  type DerivedMappingSource,
} from './schema-refs.js';
import {
  pointerModelIdentity,
  pointerReadThrough,
  pointerTypesAsArray,
  pointerTypesAsModel,
  pointerTypesAsUnknown,
} from './schema-pointers.js';
import {
  enumShapeKey,
  enumValuesOf,
  inlineEnumDescriptionOf,
  inlineEnumExtensionsOf,
  inlineEnumExternalDocsOf,
  inlineEnumRef,
  toEnumValue,
  type EnumMember,
} from './enum-members.js';

/**
 * Module-level transform set during extractSchemas(). Used by schemaToTypeRef()
 * to apply the same name transform to $ref model/enum references.
 *
 * Receives the cleaned PascalCase name and, when the name is a
 * `components.schemas` key, the raw key exactly as spelled in the document.
 * Names oagen synthesises (inline enums, request-body variant models,
 * title-derived names) pass no second argument.
 */
let activeSchemaNameTransform: SchemaNameTransform | null = null;

/**
 * Module-level set of raw `components.schemas` keys for the spec being
 * extracted. resolveSchemaName() consults it to decide whether the name it was
 * handed is a real component key (forwarded to the transform as
 * `originalName`) or a name oagen synthesised (no `originalName`).
 */
let activeComponentSchemaKeys: Set<string> = new Set();

/**
 * The document's `components/schemas`, by raw key, while they are read —
 * for a reader that resolves a `$ref` but is handed no map of its own
 * (`schemaToTypeRef`, `mintedInlineNameEntries`), so it decides exactly as
 * the extractors, which are handed the map, decide (`readInlineAllOf`).
 * Set by `extractSchemas`, cleared with the name transform.
 */
let activeComponentSchemas: Record<string, SchemaObject> | undefined;

/**
 * How the document being read takes what is written beside a `$ref`, by
 * its version (`siblingDocsMode`, the one reading of it): with the `$ref`
 * in an OAS 3.1 document, where JSON Schema 2020-12 applies the keywords
 * beside a `$ref` too, and not at all in an OAS 3.0 one, where a Reference
 * Object has no field but `$ref`. Asked by `namedSchema`, and by
 * `saysWhatInstanceIs` (`documentRefSiblings`). Set by
 * `extractSchemas` from the document it is handed, cleared with the name
 * transform; outside a parse it is the reading of a version not
 * recognised, which is 3.1's.
 */
let activeRefSiblings: SiblingDocs = siblingDocsMode(undefined);

/** How the document being read takes what is written beside a `$ref` (`activeRefSiblings`), for a reader outside this module. */
export function documentRefSiblings(): SiblingDocs {
  return activeRefSiblings;
}

/**
 * The schema a `$ref` points at, from `componentSchemas` when given, else
 * from the document being read: the component it names by key, or the
 * schema a pointer deeper into one lands on (`schemaRefTarget`; #539), so a
 * reader that follows a `$ref` to read what it declares follows
 * `#/components/schemas/Pet/properties/owner` to `Pet`'s `owner` schema.
 */
export function componentSchemaOf(
  ref: string,
  componentSchemas?: Record<string, SchemaObject>,
): SchemaObject | undefined {
  return schemaRefTarget(ref, componentSchemas ?? activeComponentSchemas);
}

/** The document's `components/schemas` while they are read (`activeComponentSchemas`), for a reader that merges an `allOf` as the extractors do. */
export function documentComponentSchemas(): Record<string, SchemaObject> | undefined {
  return activeComponentSchemas;
}

/**
 * Module-level set of the `components/schemas` keys whose entry is an enum
 * (`isEnumComponentSchema`: an `enum:` list, or a `oneOf`/`anyOf` of
 * string consts). Populated by extractSchemas() so schemaToTypeRef()
 * can classify a `$ref` to a top-level enum schema as `kind: 'enum'` instead of
 * `kind: 'model'`. Without this, every `$ref` was naively returned as a model
 * ref, even when the target was a shared enum like `PaginationOrder`. Keyed
 * by the component key the `$ref` names, as the array, primitive, alias and
 * nullable model components are, never by the name the key resolves to:
 * `cleanSchemaName` singularizes the leading word, so `Size: { type:
 * 'object', properties }` and `Sizes: { type: 'string', enum }` both resolve
 * to `Size`, and only `{ $ref: Sizes }` is the enum — `{ $ref: Size }` is
 * the model (#668: the set held the resolved name, so both were the enum
 * and nothing referenced the model `Size`).
 */
let activeEnumComponentKeys: Set<string> = new Set();

/**
 * Subset of `activeEnumComponentKeys` whose component schema also admits
 * `null` — via an OAS 3.1 `type: [..., 'null']` array, the OAS 3.0
 * `nullable: true` flag, or a literal `null` member in `enum:`. A `$ref` to
 * one of these resolves to `nullable(enum)` so the component's own
 * nullability survives the reference, matching the shape an inline
 * `oneOf: [{ $ref }, { type: 'null' }]` already produces. By key too: with
 * `Size: { type: ['string', 'null'], enum: ['small', 'large', null] }` and
 * `Sizes: { type: 'string', enum: ['small', 'large'] }`, which resolve to
 * one enum `Size` (`foldEnumComponents`), `{ $ref: Size }` is
 * `nullable<Size>` and `{ $ref: Sizes }` the bare `Size` (#668: keyed by
 * the resolved name, `{ $ref: Sizes }` gained the `null` `Size` admits).
 */
let activeNullableEnumComponentKeys: Set<string> = new Set();

/**
 * The `components/schemas` keys of the model components that admit `null`,
 * so that, as for a nullable enum, a `$ref` to one of these resolves to
 * `nullable(model)` (`componentTypeRef`): a named union with a `null`
 * variant, an OAS 3.1
 * `type` list with `'null'` or OAS 3.0 `nullable: true`
 * (`isNullableUnionSchema`) — the null variant is not a member
 * (`unionMembers` drops it), so the reference carries it and the IR says
 * what the inline form of the same union says (`nullable<union>`); and an
 * object component whose own schema `schemaToTypeRef` wraps in `nullable`
 * when it is written inline (`declaresNull`; #615) — `PetOwner: { type:
 * ['object', 'null'], properties }`, `{ type: 'object', nullable: true,
 * properties }`, `{ oneOf: [{ type: 'object', properties }, { type: 'null'
 * }] }`, a single-member `allOf` around one of these — whose model carries
 * its fields and no wrapper, so the reference carries it: `{ $ref: PetOwner
 * }` is `nullable<PetOwner>`, as `Pet.owner` written inline is and as the
 * JSON Pointer `#/components/schemas/Pet/properties/owner` to that inline
 * field is (#539); and an alias of either — an `allOf` read as its `$ref`
 * member (`PetOwnerAlias: { allOf: [{ $ref: PetOwner }] }`), as the same
 * `allOf` on a field is typed, or a bare `$ref` (`PetOwnerAlias: { $ref:
 * PetOwner }`; #618), at every hop of a chain — and an `allOf` that merges
 * admits `null` exactly when every member that types it does
 * (`allOfAdmitsNull`; #676): `OwnerTag: { allOf: [{ $ref: Owner }, { $ref:
 * Tag }] }` over two nullable components is `nullable<OwnerTag>` to a
 * `$ref`, and `Cat: { allOf: [{ $ref: PetOwner }, { properties }] }` the
 * bare `Cat`, its inline member an object that admits none, as each is on
 * a field (`isNullableModelComponentEntry`). Keyed by the component
 * key the `$ref` names, as the array, primitive and alias components are,
 * never by the resolved name the reference is minted with: `Note: { type:
 * ['object', 'null'], properties }` and `note: { type: 'object', properties
 * }` resolve to one model `Note`, and only `{ $ref: Note }` admits `null`
 * — `{ $ref: note }` is the bare model (#641 review).
 */
let activeNullableModelComponentKeys: Set<string> = new Set();

/**
 * What one extraction remembers about its named unions, so each is planned
 * once although the model (`namedUnionEntry`) and the extractor
 * (`extractNamedUnionVariantModels`) both read the plan, and so the
 * whole-document reads every plan makes — each component's shape and each
 * other union's variant names — are made once per document, not once per
 * union per read. Every entry is derived from the document being extracted
 * under `activeComponentSchemaKeys` and the active name transform, so the
 * memo is created where those are set (`extractSchemas`) and dropped with
 * them; outside an extraction nothing is memoized.
 */
interface NamedUnionMemo {
  /** Each named union's plan, keyed by its schema; `name` and `schemas` are checked so a different read is never served a stale plan. */
  plans: WeakMap<
    SchemaObject,
    { name: string; schemas: Record<string, SchemaObject> | undefined; plan: NamedUnionPlan | null }
  >;
  /** `schemaShapeKey` of every component schema and variant a plan compares, hashed once. */
  shapes: WeakMap<SchemaObject, string>;
  /** Each named union's inline variants named in isolation (`otherNamedUnionVariantEntries`), read by every other union's plan. */
  variantEntries: WeakMap<SchemaObject, Map<SchemaObject, InlineVariantName>>;
  /** `componentModelNames()`, resolved once. */
  componentNames?: ReadonlySet<string>;
}
let activeNamedUnionMemo: NamedUnionMemo | null = null;

/**
 * What the parser decides about an array component (`isArrayComponentEntry`),
 * decided once per extraction and read by both sides: the reference
 * (`arrayComponentTypeRef`) and the extractor (`extractArrayComponentModels`),
 * so the items' TypeRef and the models and enums minted for them agree by
 * construction — the way a named union's plan serves `namedUnionEntry` and
 * `extractNamedUnionVariantModels`.
 */
interface ArrayComponentPlan {
  /** The `components/schemas` key, as written: what a `$ref` names. */
  key: string;
  /** The key's IR name (`resolveSchemaName`): what the items are named from. */
  name: string;
  /** The component schema as written. */
  schema: SchemaObject;
  /**
   * The synthetic property the schema is typed and extracted as, under the
   * component's name: `item`, so the items mint `<Component>Item…`, or the
   * context the tree stepped to (`item_item`, `item_array_item`, numbered)
   * when a name it would mint anywhere — the item model, an object nested
   * under it, an inline enum, a union variant — is already a component's,
   * another array component's tree's, or another named union's inline
   * variant's, of a different shape (`planArrayComponent`).
   */
  context: string;
  /** `{ [context]: schema }`: the one-property object both sides read, as a named union's `memberProperties`. */
  properties: ReadonlyMap<string, SchemaObject>;
  /**
   * The schemas the synthetic property is extracted as (`arrayComponentTrees`):
   * the schema itself, or — for a component its type list types as an array
   * beside other types (`isArrayComponentSchema`; #730) — one per type the
   * list names, since the type builder types such a list one copy at a time
   * and the field extractor reads a schema by the one keyword that types it.
   */
  trees: readonly SchemaObject[];
  /**
   * The JSON types a `$ref` to the component is typed as
   * (`arrayEntryTypes`): `array` alone for an array, which is what
   * `isArrayComponentRef` asks, and more for a component whose type list
   * names another type beside `array`, typed as the union of the two
   * (`Tags: { type: ['array', 'string'], items }` is `string[] | string`;
   * #730), and for an alias of one — less the types an alias's own `type`
   * does not admit (`AllTags: { type: 'array', allOf: [{ $ref: Tags }] }`
   * is `string[]`).
   */
  types: ReadonlySet<string>;
  /** Set once the self-reference warning has been printed, so it is printed once per component. */
  warnedSelfReference: boolean;
}

/**
 * What the parser decides about a model component that admits other types
 * beside its object (`multiTypeModelChain`; #730): `Owner: { type:
 * ['object', 'string'], properties }` is the model `Owner` and a `string`,
 * so the model built for it carries the fields and each `$ref` the union
 * (`componentTypeRef`), as each `$ref` to a nullable object component
 * carries its `null`.
 */
interface MultiTypeModel {
  /** The `components/schemas` keys the reference passes, nearest first: the key a `$ref` names, each alias it reads through, the key whose schema declares the type list, and the keys that list's own `allOf` passes in turn when it is read as a reference to another such component (`multiTypeModelChain`). Read for the limits the reference carries. */
  chain: readonly string[];
  /** The component that declares the type list: the first key of `chain` to declare one. One object for the component and every alias of it. */
  owner: MultiTypeModelOwner;
  /** The other types a reference to this key carries beside the model: the declaring component's, less those the `type` of an alias on the way does not admit (`multiTypeModelChain`). Never empty. */
  others: ReadonlySet<string>;
}

/** The component a model's other types are declared on and named from (`MultiTypeModel.owner`). */
interface MultiTypeModelOwner {
  /** The `components/schemas` key, as written. */
  key: string;
  /** The key's IR name (`resolveSchemaName`): what the other types' inline models are named from (`<Component>Item`). */
  name: string;
  /** The schema whose type list names the types (`multiTypeModelDeclaration`): the component's own, or the member its `allOf` is read as. */
  declaration: SchemaObject;
  /** The other types the component itself admits beside its object, as every key that reaches it would at most: what the list names, less what the `type` of a wrapper around the list does not admit. */
  others: ReadonlySet<string>;
  /**
   * The plan of the `array` the list names beside the object, when it names
   * one: the array copy typed and extracted as an array component's schema
   * is, under the model's name (`item`, so its inline items are `<Component>
   * Item`), and planned with the array components (`extractSchemas`), so
   * the items step around a name another entry holds for a different shape
   * exactly as an array component's do. Absent until the plans are decided,
   * when the member is typed under the context `variantMemberKeys` picks.
   */
  items?: ArrayComponentPlan;
  /** Set once the self-reference warning has been printed, so it is printed once per component. */
  warnedSelfReference: boolean;
}

/** Every model and inline enum an array component's item tree mints under one context (`arrayComponentMints`). */
interface ArrayComponentMints {
  models: Model[];
  /** Each inline enum the items are or hold, by name, with its members. */
  enums: Map<string, EnumValue[]>;
}

/**
 * Every array component of the document being extracted, by its
 * `components/schemas` key as written — the key a `$ref` names, so `Notes:
 * { type: array, items: { $ref: Note } }` beside `Note: { type: object }`,
 * two keys `cleanSchemaName` resolves to one name, keep `Note` a model and
 * make `$ref: Notes` the array. Such a component becomes no `Model`; a
 * `$ref` to it resolves to the array itself, and what its items reference
 * is extracted under its resolved name. Planned in `extractSchemas` before
 * any TypeRef is built, because the component loop, the field pass, the
 * operations and the webhooks all resolve references to it, and dropped
 * with the other per-document state (`clearSchemaNameTransform`): outside
 * an extraction a `$ref` to such a key is a plain model reference, as a
 * `$ref` to an enum component is.
 */
let activeArrayComponentPlans: Map<string, ArrayComponentPlan> = new Map();

/**
 * Every model component of the document being extracted that admits other
 * types beside its object, by its `components/schemas` key as written, for
 * the reason an array component is keyed so: the component whose type list
 * names `object` beside other types, and every alias of it
 * (`multiTypeModelChain`; #730). Such a component becomes the `Model` it
 * always was — the object the list names — and a `$ref` to it resolves to
 * that model in a union with the other types (`componentTypeRef`). Decided
 * in `extractSchemas` before any TypeRef is built and dropped with the
 * other per-document state, so outside an extraction a `$ref` to such a
 * key is a plain model reference.
 */
let activeMultiTypeModels: Map<string, MultiTypeModel> = new Map();

/**
 * The type lists of the document being extracted that cannot be read as
 * the union of their per-type copies (`markUnreadTypeLists`), each by the
 * schema the document writes it on (`sourceDeclaration`): a component
 * typed by one of them stays the model it always was
 * (`typeListComponentCopies`). Decided in `extractSchemas` before any
 * component is read and dropped with the other per-document state.
 */
let unreadTypeLists = new WeakSet<SchemaObject>();

/**
 * Every primitive component of the document being extracted
 * (`isPrimitiveComponentEntry`: a primitive, a `const`, a type list of
 * primitives or a schema that declares no type, or an alias of one), by its
 * `components/schemas` key as written, for the reason an array component is
 * keyed so. Such a component becomes no `Model`: a `$ref` to it resolves to
 * what it declares — the primitive, the literal, the union of primitives or
 * `unknown` (`schemaToTypeRef`; #512, #569). Decided in `extractSchemas`
 * before any TypeRef is built and dropped with the other per-document
 * state, so outside an extraction a `$ref` to such a key is a plain model
 * reference.
 */
let activePrimitiveComponentKeys: ReadonlySet<string> = new Set();

/**
 * Every alias of an enum component in the document being extracted — a
 * `components/schemas` entry that is no enum itself but reads through a
 * `$ref` to one (`isEnumComponentAlias`: `PetKind: { $ref: Kind }`, `{
 * allOf: [{ $ref: Kind }, { description }] }`, `{ oneOf: [{ $ref: Kind },
 * { type: 'null' }] }`, an alias of an alias) — by its key as written, for
 * the reason an array component is keyed so. Such an entry becomes no
 * `Model` and no `Enum` of its own: a `$ref` to it resolves to the enum it
 * names, read through the alias as the same schema written inline is
 * (`schemaToTypeRef`; #560). A component that declares its enum inside the
 * `allOf` itself (`Kind: { allOf: [{ type: 'string', enum }], description
 * }`; #588 review), or inside a nullable `oneOf`/`anyOf` wrapper (`Kind: {
 * oneOf: [{ allOf: [{ type: 'string', enum }] }, { type: 'null' }] }`;
 * #606), names no enum component and is none: it is the enum `Kind`
 * (`isEnumComponentSchema`). Decided in `extractSchemas` before any TypeRef
 * is built and dropped with the other per-document state.
 */
let activeEnumAliasKeys: ReadonlySet<string> = new Set();

/**
 * The names one discriminated union's variant models take
 * (`planDispatcherVariants`): each object variant's name, and the names in
 * its tree a component's model of the identical shape holds — the
 * component's model stands for the variant's, which is not built.
 */
interface DispatcherUnionPlan {
  names: Map<SchemaObject, string>;
  shared: Set<string>;
}

/**
 * The plans of the document's discriminated allOf + oneOf/anyOf components
 * (`planDispatcherVariants`), keyed by the union's variant list and the
 * component's name: what the dispatcher's mapping
 * (`detectAllOfVariantDiscriminator`) and the variant builder
 * (`extractDiscriminatedAllOfVariantModels`) both read, so the mapping names
 * the models built. Decided in `extractSchemas` before any model is built
 * and dropped with the other per-document state; empty while the plans are
 * decided and outside an extraction, when a variant takes the name its const
 * derives (`deriveDiscriminatedVariantName`).
 */
let activeDispatcherVariantPlans: Map<readonly SchemaObject[], Map<string, DispatcherUnionPlan>> = new Map();

/** The array components whose reference is being built right now, so a cycle through their items is cut (`arrayComponentTypeRef`). */
const resolvingArrayComponents = new Set<string>();

/** The model components whose other types are being typed right now, by the key that declares them, so a cycle through those types is cut (`multiTypeModelTypeRef`). */
const resolvingMultiTypeModels = new Set<string>();

/** Drop `null` from an `enum:` list — it marks nullability, it is not a member. */
function nonNullEnumValues(values: SchemaObject['enum']): unknown[] {
  return (values ?? []).filter((v) => v !== null);
}

/**
 * True when an enum schema admits `null` by any OAS 3.0 / 3.1 spelling: the
 * `nullable: true` flag, a `type` list naming `'null'`, a `null` member in
 * `enum:`, or — for an enum declared as a `oneOf`/`anyOf` of `const`
 * schemas — a `null` variant (`isNullSchema`) that an `enum:` list beside
 * the union does not forbid (`enumListAdmitsNull`).
 */
function isNullableEnumSchema(schema: SchemaObject): boolean {
  if (schema.nullable === true) return true;
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  return (schema.oneOf ?? schema.anyOf ?? []).some(isNullSchema) && enumListAdmitsNull(schema);
}

/**
 * Whether an `enum:` list written beside a `oneOf`/`anyOf` of consts lets a
 * `null` variant admit `null`. The keywords apply together, so a
 * list that leaves `null` out forbids it whatever the variant says; a schema
 * with no list admits it.
 */
function enumListAdmitsNull(schema: SchemaObject): boolean {
  return !Array.isArray(schema.enum) || schema.enum.includes(null);
}

/**
 * Whether a `oneOf`/`anyOf` of string consts read inline as an enum
 * (`inlineEnumSpelling`) admits `null`: by a `null` variant an `enum:`
 * list beside the union does not forbid (`enumListAdmitsNull`), or by OAS
 * 3.0 `nullable: true` standing for one (`unionFlaggedNullable`), which
 * admits `null` whatever the list says, as it does on the same schema as a
 * component (`isNullableEnumSchema`) and beside a `type` (`{ type:
 * 'string', enum: ['a', 'b'], nullable: true }`). The one answer for the
 * type builder, which wraps the enum by it (`buildTypeRef`), and for the
 * pin walk, which says by it whether a discriminator pin written as such
 * a union admits `null` (`writtenPin`), so a variant's field and the
 * request-body fold built from its pin never disagree (#677: the walk
 * counted `null` variants alone, so `kind: { oneOf: [{ const: 'cat' }, {
 * const: 'lion' }], enum: ['cat'], nullable: true }` was a
 * `nullable<enum>` field folded into a `kind` that admits no `null`).
 */
function constUnionAdmitsNull(schema: SchemaObject): boolean {
  if (unionFlaggedNullable(schema)) return true;
  return (schema.oneOf ?? schema.anyOf ?? []).some(isNullSchema) && enumListAdmitsNull(schema);
}

/**
 * Whether a component schema is an enum: it declares an `enum:` list, or it
 * is a `oneOf`/`anyOf` whose every non-null variant is a string `const`
 * schema (`constUnionEnumMembers`) with no `allOf` that types the schema
 * (`allOfTypesSchema`: one whose members only annotate or limit it is part
 * of the wrapper, so `Kind: { allOf: [{ description }], oneOf: [{ const:
 * 'cat' }, { const: 'dog' }] }` is the enum `Kind` the same keys beside
 * the `oneOf` make it, as the same schema is inline; #613 review) and no
 * `properties` of its own — the OAS 3.1 spelling that documents and
 * deprecates values one by one — or it declares either inside an `allOf`
 * the type builder reads
 * as its one typing member (`enumComponentDeclaration`: `Kind: { allOf: [{
 * type: 'string', enum: ['cat', 'dog'] }], description }`, a lone member or
 * one beside members that only annotate or limit it, however nested), or
 * inside a nullable `oneOf`/`anyOf` wrapper the type builder collapses
 * (`nullableUnionBranch`: `Kind: { oneOf: [{ allOf: [{ type: 'string',
 * enum }] }, { type: 'null' }] }`, `Color: { oneOf: [{ type: 'string', enum
 * }, { type: 'null' }] }`, the one non-null variant beside `null` variants,
 * however nested; #606), which makes the enum nullable. All become an
 * `Enum` (`extractEnum`), and a `$ref` to any resolves to an `EnumRef`,
 * under `nullable` for the wrapper; the same schemas written inline
 * collapse to an inline enum (`schemaToTypeRef`), so the spellings have
 * one shape wherever they appear. The wrapper's OAS 3.0 form — `nullable:
 * true` beside a `oneOf`/`anyOf` of one variant, since a `null` variant
 * cannot be written there (`flaggedNullableUnionBranch`: `Color: { oneOf:
 * [{ type: 'string', enum }], nullable: true }`) — is the same nullable
 * enum: the flag is read beside a union, where every `$ref` to the
 * component is nullable as it is for a named union
 * (`isNullableUnionSchema`), so the two spellings of one document give
 * one IR and `oagen diff` between them reports nothing (#606 review). A
 * `oneOf` with any other variant — a `$ref`, an object, a number const —
 * is a named union, as before, and so is a `oneOf` of one variant with
 * neither a `null` variant nor the flag: the same schema inline is a
 * union of one. The `allOf` and
 * wrapper spellings name no enum component, so neither is an alias of one
 * (`isEnumComponentAlias`; #588 review and #606: each was read as an
 * alias, and its enum lifted as `UnknownEnum`).
 */
function isEnumComponentSchema(schema: SchemaObject): boolean {
  return enumComponentDeclaration(schema) !== undefined;
}

/**
 * The schema an enum component declares its members on, read as the
 * component's own, or `undefined` for a component that is no enum
 * (`isEnumComponentSchema`): the component itself when it declares an
 * `enum:` list or is a `oneOf`/`anyOf` of string consts
 * (`isConstUnionEnumSchema`), or — for a component written as an `allOf`
 * that `readInlineAllOf` reads as its one typing member (`'unwrapped'`: a
 * lone member, or one beside members that declare no type and only
 * annotate or limit it, #555) — that member read as the schema itself
 * (`unwrappedAllOfMember`), in turn, with the wrapper layer's own
 * declarations on it by the one wrapper rule a field written so follows:
 * its `description`, `externalDocs`, `example`, `examples` and `x-*` keys
 * over the member's (`withWrapperDocs`, the wrapper's own winning, then
 * the first annotating member's, the member's standing where the layer has
 * none), its `deprecated` in place of the member's
 * (`withWrapperDeprecation`), its `default` the same way, and its limits
 * conjoined with the member's (`extractConstraints`). So `Kind: { allOf:
 * [{ type: 'string', enum: ['cat', 'dog'] }], description: 'The kind of
 * pet.' }` is read as `Kind: { type: 'string', enum: ['cat', 'dog'],
 * description: 'The kind of pet.' }` is — the enum `Kind`, its text, flag
 * and default on the `Enum`, its limits read by a parameter that names it
 * — and the member's own nullability (a `null` member, a type list naming
 * `'null'`, OAS 3.0 `nullable: true` on the member) is the enum's, unless
 * the `allOf` vetoes `null` (`{ not: { type: 'null' } }` beside the
 * member, or written beside the `allOf`), when the enum admits none
 * (`enumComponentAdmitsNull`, which reads this declaration as written;
 * #716), as the same `allOf` on a field is the bare enum; `nullable:
 * true` beside the `allOf` declares nothing, as beside any schema with
 * neither a `type` nor a `oneOf`/`anyOf` (`unionFlaggedNullable`). Or — for a component written as a nullable
 * `oneOf`/`anyOf` wrapper the type builder collapses (#606: one non-null
 * variant beside `null` variants, `nullableUnionBranch`) — the branch it
 * collapses to read in turn, carrying what the same wrapper hands a field
 * (`unwrapNullableField`'s layer, laid one level at a time): the wrapper's
 * text, link, examples and keys over the branch's (`withWrapperDocs`), its
 * `deprecated` in place of the branch's own (`withWrapperDeprecation`),
 * its limits conjoined (`extractConstraints`), its `default` over the
 * branch's as the `allOf` layer's is, and the wrapper's `null` variant as
 * the enum's own nullability (`nullable: true` on the declaration, the one
 * spelling that adds no member). A wrapper nested in a wrapper is read as
 * a wrapper of its own, so the nearest outer level's text, flag, key or
 * `default` wins and an inner level's stands where the outer declares
 * none (#606 review: every level was collapsed at once, and an inner
 * level's `default` was lost). A schema with a `$ref` declares no enum
 * whatever sits beside it: it is the reference, as the type builder reads
 * it first (#606 review: `{ $ref: Kind, oneOf: [{ enum }, { type: 'null'
 * }] }` unwrapped to itself and this reader recursed without end). So
 * `Kind: { oneOf: [{ allOf: [{ type: 'string', enum:
 * ['cat', 'dog'] }] }, { type: 'null' }] }`, `Size: { anyOf: [{ allOf: [{
 * type: 'string', enum }, { description: 'The size of the pet.' }] }, {
 * type: 'null' }] }` and `Color: { oneOf: [{ type: 'string', enum }, {
 * type: 'null' }] }` are the enums `Kind`, `Size` (with its text) and
 * `Color`, each nullable, as the same schemas inline are `nullable<enum>`.
 * The OAS 3.0 form of the wrapper, `nullable: true` beside a `oneOf` or
 * `anyOf` of one variant (`flaggedNullableUnionBranch`), is read the
 * same way, so `Color: { oneOf: [{ type: 'string', enum }], nullable: true
 * }` is the nullable enum `Color` in a 3.0.3 document as the `null`
 * variant makes it in a 3.1.0 one (#606 review). A `oneOf` of one variant
 * with neither a `null` variant nor the flag is no wrapper and stays the
 * named union of one it was. A component with `properties` beside the `allOf` or the
 * wrapper is a model, as it is everywhere. Read wherever an enum component
 * is read as a whole: `extractEnum`, the nullability pass of
 * `extractSchemas`, and what a bare `$ref` to it hands a field or
 * parameter (`buildFieldFromSchema`, `extractParams`, through an alias
 * `componentReference`). #588 review: such a component was an alias of
 * nothing — `componentEntries` read the lone member as the entry's own
 * declaration, `isEnumComponentEntry` accepted it, and `schemaToTypeRef`
 * lifted the inline enum under no name as `UnknownEnum`, the wrapper's
 * `deprecated` and limits lost; before #560 it was an empty model. #606:
 * the same through the nullable wrapper, which `componentEntries` unwraps
 * and this reader did not, so `Kind` and `Size` above were aliases of
 * nothing and `UnknownEnum`, `UnknownEnum2` again.
 */
/**
 * The one variant of a `oneOf`/`anyOf` written with OAS 3.0 `nullable:
 * true` beside it and no `null` variant — `Color: { oneOf: [{ type:
 * 'string', enum }], nullable: true }` — or `undefined`: no union, a union
 * under an `allOf` that types the schema (`allOfTypesSchema`; one whose
 * members only annotate or limit it is part of the wrapper, as for
 * `nullableAxisBranch`, #613), a `oneOf` beside an `anyOf` that compose
 * (`besideUnionsCompose`; #680), no `nullable: true`, more than one variant,
 * or a `null` variant (`nullableUnionBranch` reads that wrapper). The OAS 3.0
 * form of the nullable wrapper `nullableUnionBranch` collapses, since a
 * `null` variant cannot be written there: beside a `oneOf`/`anyOf` the
 * flag is read — every `$ref` to the component is nullable, as it is for
 * a named union (`isNullableUnionSchema`) — unlike beside an `allOf` or
 * any other schema with neither a `type` nor a union, where it declares
 * nothing. With no `type` beside the union `nullableUnionBranch` reads
 * this wrapper itself, on a component and inline alike
 * (`unionFlaggedNullable`; #677), so what this reader still decides alone
 * is the same wrapper written beside a `type`, kept the nullable enum it
 * was. Read
 * where a component is read as an enum (`enumComponentDeclaration`; #606
 * review: the 3.1 spelling read as the enum `Color` while this one stayed
 * a `Color {}` model carrying `ColorVariant1`, so `oagen diff` from the
 * 3.0.3 document to the 3.1.0 one exited 2). A `oneOf` of one variant
 * with neither a `null` variant nor the flag is no wrapper: the union of
 * one it always was, as the same schema inline is.
 */
function flaggedNullableUnionBranch(schema: SchemaObject): SchemaObject | undefined {
  if (schema.nullable !== true || (schema.allOf !== undefined && allOfTypesSchema(schema.allOf, schema)))
    return undefined;
  if (besideUnionsCompose(schema)) return undefined;
  const variants = schema.oneOf ?? schema.anyOf;
  if (variants === undefined || variants.length !== 1 || isNullSchema(variants[0]!)) return undefined;
  return variants[0];
}

export function enumComponentDeclaration(schema: SchemaObject): SchemaObject | undefined {
  // The members on the schema itself — an `enum:` list, or a union of
  // string consts — beside no `allOf`, or one whose members only annotate
  // or limit it: the schema with the wrapper layer's text, link, flag,
  // examples and keys folded in (`allOfWrapperLayer`; the schema itself
  // without such members) and the layer's `default`, so `Kind: { allOf: [{
  // description: 'A kind.' }], oneOf: [{ const: 'cat' }, { const: 'dog' }]
  // }` is the enum `Kind` described "A kind.", as `{ description: 'A
  // kind.', oneOf: [...] }` is and as the same schema is inline (#613
  // review: it was a model with no fields and no variants, and `oagen diff`
  // between the two spellings exited 2).
  if (Boolean(schema.enum) || isConstUnionEnumSchema(schema)) {
    return withWrapperLayerDefault(allOfWrapperLayer(schema), schema);
  }
  // A `$ref` is the reference, whatever sits beside it — the type builder
  // reads it first — so it declares no enum of its own; an alias is read
  // through it (`componentEntries`). #606 review: `{ $ref: Kind, oneOf: [{
  // enum }, { type: 'null' }] }` passed as a wrapper that unwrapped to
  // itself, and this reader recursed without end.
  if (schema.$ref || Object.keys(schema.properties ?? {}).length > 0) return undefined;
  // A nullable wrapper — a `null` variant beside one branch, or the OAS
  // 3.0 form, `nullable: true` beside a union of one variant
  // (`flaggedNullableUnionBranch`) — read in turn with this level's layer
  // on it as `unwrapNullableField` lays a wrapper's on what it unwraps to
  // — the limits, the text, link, examples and keys, the `deprecated` in
  // place of the branch's own — one level at a time, so a nested wrapper
  // is read as a wrapper of its own and its `default` stands where this
  // level declares none (#606 review); this level's `default` over the
  // branch's, and its nullability as the enum's.
  const branch = nullableUnionBranch(schema) ?? flaggedNullableUnionBranch(schema);
  if (branch !== undefined) {
    // This level's layer: its own keys, with an annotating `allOf` member's
    // where it declares none (`allOfWrapperLayer`), so `{ allOf: [{
    // description }], oneOf: [{ enum }, { type: 'null' }] }` — or with OAS
    // 3.0 `nullable: true` in the `null` variant's place — is the nullable
    // enum `{ description, oneOf: [...] }` is (#613 review).
    const layer = allOfWrapperLayer(schema);
    const limited = derivedCopy({ ...branch, ...extractConstraints(schema) }, branch);
    const declaration = enumComponentDeclaration(withWrapperDeprecation(withWrapperDocs(limited, layer), layer));
    if (declaration === undefined) return undefined;
    return { ...withWrapperLayerDefault(declaration, schema), nullable: true };
  }
  if (!schema.allOf) return undefined;
  if (classifyInlineSchema(schema) !== 'allOf' || readInlineAllOf(schema.allOf, schema) !== 'unwrapped') {
    return undefined;
  }
  const declaration = enumComponentDeclaration(unwrappedAllOfMember(schema));
  if (declaration === undefined) return undefined;
  // The wrapper layer's `default` — the wrapper's own, then the first
  // annotating member's — over the member's, as its text is.
  return withWrapperLayerDefault(declaration, schema);
}

/**
 * Whether an enum component admits `null`, so that a `$ref` to it is
 * wrapped in `nullable` (`componentTypeRef`, through
 * `activeNullableEnumComponentKeys`) and the value it pins admits `null`
 * beside it (`enumComponentPin`): the schema it declares its members on
 * admits it (`enumComponentDeclaration`, by the component's rule,
 * `isNullableEnumSchema`), and no `allOf` the component is read through
 * vetoes it (`enumNullVetoed`; #716). The declaration is read as written
 * either way: a veto takes the `null` away and nothing else, so the
 * members, and the descriptions an `x-enum-descriptions` list aligns with
 * them by position, are the ones the same component has without the `not`.
 * False for a component that is no enum.
 */
function enumComponentAdmitsNull(schema: SchemaObject): boolean {
  const declaration = enumComponentDeclaration(schema);
  return declaration !== undefined && isNullableEnumSchema(declaration) && !enumNullVetoed(schema);
}

/**
 * Whether an `allOf` an enum component is read through
 * (`enumComponentDeclaration`: one read as the member that declares the
 * members, at any depth) vetoes the `null` that member admits
 * (`allOfVetoesNull`): `Kind: { allOf: [{ type: ['string', 'null'], enum:
 * ['cat', 'dog', null] }, { not: { type: 'null' } }] }`, or with the `not`
 * beside the `allOf`, is the enum `Kind` that admits none, as the same
 * `allOf` on a field is the bare enum. So is `Kind: { type: 'string',
 * allOf: [{ enum: ['cat', 'dog', null] }] }`: `null` fails the `type`
 * (#785). Read level by level from the
 * component down, as the type builder reads the same schema, so what a
 * level says itself stands over a veto below it or beside it: a schema
 * that declares the members itself (a `not` beside an `enum:` list is not
 * read), a nullable `oneOf`/`anyOf` wrapper, and a `type` beside the
 * `allOf` that names `null` (`wrapsOwnType`) — `{ type: ['string',
 * 'null'], allOf: [{ enum: ['cat', null] }, { not: { type: 'null' } }] }`
 * is `nullable<Kind>`, as it is `nullable<enum>` on a field (Greptile,
 * #726: the veto was read past the schema's own `type`, so the component
 * was the bare `Kind` where the same schema inline stayed nullable).
 */
function enumNullVetoed(schema: SchemaObject): boolean {
  if (schema.$ref || Boolean(schema.enum) || isConstUnionEnumSchema(schema)) return false;
  if ((nullableUnionBranch(schema) ?? flaggedNullableUnionBranch(schema)) !== undefined) return false;
  if (!schema.allOf || wrapsOwnType(schema)) return false;
  if (classifyInlineSchema(schema) !== 'allOf' || readInlineAllOf(schema.allOf, schema) !== 'unwrapped') {
    return false;
  }
  return allOfVetoesNull(schema) || enumNullVetoed(unwrappedAllOfMember(schema));
}

/**
 * The `oneOf`/`anyOf`-of-string-consts half of `isEnumComponentSchema`:
 * beside no `allOf` that types the schema (`allOfTypesSchema`; one whose
 * members only annotate or limit it is part of the wrapper, #613 review)
 * and no `properties` of its own.
 */
function isConstUnionEnumSchema(schema: SchemaObject): boolean {
  if (schema.allOf !== undefined && allOfTypesSchema(schema.allOf, schema)) return false;
  if (Object.keys(schema.properties ?? {}).length > 0) return false;
  return constUnionEnumMembers(schema) !== null;
}

/**
 * `declaration` with the wrapper layer's `default` — `wrapper`'s own, then
 * the first annotating `allOf` member's (`annotatingAllOfMembers`) — over
 * its own, as the layer's text is (`allOfWrapperLayer`); `declaration`
 * itself when the layer declares none.
 */
function withWrapperLayerDefault(declaration: SchemaObject, wrapper: SchemaObject): SchemaObject {
  const layer = [wrapper, ...annotatingAllOfMembers(wrapper)].find((level) => level.default !== undefined);
  return layer === undefined ? declaration : { ...declaration, default: layer.default };
}

/**
 * The one level a parameter or field reads the schema its bare `$ref`
 * points at through, when that schema keeps what it declares on a node of
 * its own — a model, a named union or an enum — or is the schema a JSON
 * Pointer deeper into a component lands on: `target` as the node built
 * from it documents itself. An enum component is read on the schema it
 * declares its members on (`enumComponentDeclaration`). Any other is
 * `target` with its wrapper layer folded in — its own `description`,
 * `externalDocs`, `example`, `examples` and `x-*` keys, else the first
 * `allOf` member's that declares no type and so only annotates it, and
 * `deprecated` when it or any such member says so (`allOfWrapperLayer`,
 * the layer `extractModel` and `extractAllOfModel` read a model's text,
 * link and flag from) — and the layer's `default`, read the same way
 * (`withWrapperLayerDefault`). A `target` with no such member is read as
 * written. So `PetId: { allOf: [{ description: 'A pet id.', deprecated:
 * true }], oneOf: [{ type: 'string' }, { type: 'integer' }] }` gives the
 * parameter `{ schema: { $ref: PetId } }` the text and the flag `{
 * description: 'A pet id.', deprecated: true, oneOf: [...] }` gives it, as
 * both give the model `PetId` (#679: the parameter read the component's
 * own keys alone, so the member's text, flag, link, default and examples
 * never reached it and `oagen diff` between the two spellings reported
 * `param-deprecated-changed`). A typing member's keys stay on that member
 * and a `$ref` member's on its component, as they do for the model. An
 * array or primitive component, or an alias of an enum component, keeps
 * no node and is read through `componentReference` instead, whose entries
 * list the same members level by level (`aliasEntryLevels`).
 */
export function referencedComponentLayer(target: SchemaObject): SchemaObject {
  return enumComponentDeclaration(target) ?? withWrapperLayerDefault(allOfWrapperLayer(target), target);
}

/**
 * `{ description }` holding the first of `candidates` that is a string with
 * non-whitespace content, `{}` when none is — spread into an `EnumMember`.
 */
function descriptionEntry(...candidates: unknown[]): { description?: string } {
  const text = candidates.find((raw) => typeof raw === 'string' && raw.trim() !== '');
  return typeof text === 'string' ? { description: text } : {};
}

/**
 * The members of an enum schema in document order, each with the
 * documentation the document attaches to that one value, from whichever
 * spelling declares them: a `oneOf`/`anyOf` of string `const` schemas
 * (`constUnionEnumMembers`, an `enum:` list beside it restricting the
 * members) first, else an `enum:` list alone (`enumListMembers`). Null when
 * the schema is neither.
 */
export function enumMembersOf(schema: SchemaObject): EnumMember[] | null {
  return constUnionEnumMembers(schema) ?? enumListMembers(schema);
}

/**
 * The members an `enum:` list declares: each non-null entry (a `null` marks
 * nullability, `isNullableEnumSchema`), a number kept as one and anything
 * else as its string form, described by the schema's `x-enum-descriptions`
 * / `x-enumDescriptions` entry for it (`enumValueDescriptions`). No entry
 * is deprecated: an `enum:` list has no per-value keyword. Null when the
 * schema declares no `enum:`.
 */
function enumListMembers(schema: SchemaObject): EnumMember[] | null {
  if (!schema.enum) return null;
  const describe = enumValueDescriptions(schema);
  const members: EnumMember[] = [];
  schema.enum.forEach((raw, index) => {
    if (raw === null) return;
    const value = typeof raw === 'number' ? raw : String(raw);
    members.push({ value, ...descriptionEntry(describe(value, index)) });
  });
  return members;
}

/**
 * The members a `oneOf`/`anyOf` of string `const` schemas declares — a
 * single-member string `enum` is the same thing — once its `null` variants
 * are set aside: each variant's `const`, with the variant's own
 * `description` and, when it says `deprecated: true`, `deprecated` (the
 * literal `true` only, as `deprecatedEntry` reads it everywhere). A member
 * whose own `description` has no content takes the schema's
 * `x-enum-descriptions` / `x-enumDescriptions` entry for it
 * (`enumValueDescriptions`), the list form read at the variant's position as
 * written. An `enum:` list written beside the union applies together with
 * it, as JSON Schema keywords do: a member whose value the list leaves out
 * is dropped (so the list may leave no member at all), and the list decides
 * whether a `null` variant admits `null` (`enumListAdmitsNull`).
 * Null when the schema has no `oneOf`/`anyOf`, when every variant is a
 * `null` variant, or when any variant is anything but a string const — a
 * `$ref`, an object, a number const — since such a union is not an enum.
 */
function constUnionEnumMembers(schema: SchemaObject): EnumMember[] | null {
  const variants = (schema.oneOf ?? schema.anyOf)
    ?.map((variant, index) => ({ variant, index }))
    .filter(({ variant }) => !isNullSchema(variant));
  if (!variants || variants.length === 0) return null;
  const allowed = schema.enum
    ? new Set(nonNullEnumValues(schema.enum).map((v) => (typeof v === 'number' ? v : String(v))))
    : undefined;
  const describe = enumValueDescriptions(schema);
  const members: EnumMember[] = [];
  for (const { variant, index } of variants) {
    const value =
      typeof variant.const === 'string'
        ? variant.const
        : Array.isArray(variant.enum) && variant.enum.length === 1 && typeof variant.enum[0] === 'string'
          ? variant.enum[0]
          : undefined;
    if (value === undefined) return null;
    if (allowed && !allowed.has(value)) continue;
    members.push({
      value,
      ...descriptionEntry(variant.description, describe(value, index)),
      ...deprecatedEntry(variant),
    });
  }
  return members;
}

/**
 * The per-value descriptions an enum schema's `x-enum-descriptions` or
 * `x-enumDescriptions` extension declares, as a lookup by value and position.
 * Either key may hold an object mapping each value's text form (`"5"` for a
 * numeric `5`) to its description, or a list aligned with the members as
 * written — the `enum:` entries, or the `oneOf`/`anyOf` variants, a `null`
 * entry or `type: 'null'` variant counted in its place. `x-enum-descriptions`
 * is read when it holds an object or a list, `x-enumDescriptions` otherwise;
 * an entry that is not a string with non-whitespace content, or a value with
 * no entry, describes nothing (`descriptionEntry`).
 */
function enumValueDescriptions(schema: SchemaObject): (value: string | number, index: number) => unknown {
  const raw = [schema['x-enum-descriptions'], schema['x-enumDescriptions']].find(
    (candidate) => typeof candidate === 'object' && candidate !== null,
  );
  if (raw === undefined) return () => undefined;
  if (Array.isArray(raw)) return (_value, index) => raw[index];
  const byValue = raw as Record<string, unknown>;
  return (value) => (Object.hasOwn(byValue, String(value)) ? byValue[String(value)] : undefined);
}

/** Wrap `ref` in `nullable` unless it already is one, so a nullable enum `$ref` is never double-wrapped. */
function asNullable(ref: TypeRef): TypeRef {
  return ref.kind === 'nullable' ? ref : { kind: 'nullable', inner: ref };
}

/**
 * `ref`, the type of the member `schema`'s `allOf` is read as
 * (`allOfReadAsMember`), as the `allOf` admits it: without its `nullable`
 * wrapper, and those of a union's variants (`withoutNull`), when the
 * `allOf` vetoes `null` (`allOfVetoesNull`: by a `not`, #716, or by a
 * `type` that names no `null`, #785). A
 * schema that wraps its own type in `nullable` (`wrapsOwnType`: a type
 * list naming `null` beside the `allOf`) says so itself, before its
 * `allOf` is read, and keeps the member's type as built. A member that is
 * a JSON Pointer `$ref` has no type yet: the reference stays, marked so
 * that the type it is settled to admits no `null` either (`withoutNull`;
 * Greptile, #726: a pointer to a nullable schema passed through as it
 * was, and settled to `nullable<…>`). Exported for
 * the response path, which types a body's unwrapped member itself
 * (`extractDirectResource`).
 */
export function withoutVetoedNull(schema: SchemaObject, ref: TypeRef): TypeRef {
  return wrapsOwnType(schema) || !allOfVetoesNull(schema) ? ref : withoutNull(ref);
}

/**
 * Apply cleanSchemaName + the active transform (if any) to a raw schema name.
 * When `rawName` is a `components.schemas` key the transform also receives it
 * as `originalName`, so a consumer can opt out of normalization by returning
 * the original spelling. Names oagen synthesises (request-body variant
 * models, title-derived names, ...) are not component keys and get no
 * `originalName`.
 */
export function resolveSchemaName(rawName: string): string {
  let name = cleanSchemaName(toPascalCase(rawName));
  if (activeSchemaNameTransform) {
    const originalName = activeComponentSchemaKeys.has(rawName) ? rawName : undefined;
    name = activeSchemaNameTransform(name, originalName);
  }
  return name;
}

/**
 * Signature of the `schemaNameTransform` hook. `name` is the cleaned
 * PascalCase name; `originalName` is the `components.schemas` key exactly
 * as spelled in the document, or `undefined` for names oagen synthesises.
 * See `SchemaExtractionOptions.schemaNameTransform`.
 */
export type SchemaNameTransform = (name: string, originalName?: string) => string;

export interface SchemaExtractionOptions {
  /**
   * Custom transform for schema (model/enum) names. Called with the cleaned
   * PascalCase name and, for component schemas, the original name as spelled
   * in the document (`originalName`). Returning `originalName` opts that
   * schema out of the built-in normalization; only do so when it is a valid
   * identifier, since keys like `user-profile` are otherwise fixed by
   * cleanSchemaName. `originalName` is undefined for
   * any name oagen synthesises (inline enums, request-body variant models,
   * title-derived names).
   */
  schemaNameTransform?: SchemaNameTransform;
  /**
   * The whole OpenAPI document the schemas come from, read once up front for
   * the rules that look at every inline schema of a root at a time: a
   * title-mapped union variant keeps its bare title only when no variant of
   * another shape takes the same title under the same root
   * (`markContestedTitles`). Without it, the component schemas are the only
   * root, so a title a request body, response, header, parameter or webhook
   * payload repeats with another shape is not seen.
   */
  document?: unknown;
  /** Capture the actual item references of array roots for source lookup.
   * A standalone array has no model that retains these references. */
  arrayTypes?: Map<string, TypeRef>;
}

export interface SchemaObject {
  type?: string | string[];
  format?: string;
  description?: string;
  properties?: Record<string, SchemaObject | undefined>;
  required?: string[];
  items?: SchemaObject;
  prefixItems?: SchemaObject[];
  /**
   * Any JSON value may be listed, as `const` may hold any: a string, a
   * number, a boolean, an object, an array. OAS 3.1 allows a literal `null`
   * member when `type` also admits null.
   */
  enum?: unknown[];
  allOf?: SchemaObject[];
  oneOf?: SchemaObject[];
  anyOf?: SchemaObject[];
  discriminator?: { propertyName: string; mapping?: Record<string, string> };
  readOnly?: boolean;
  writeOnly?: boolean;
  nullable?: boolean;
  $ref?: string;
  additionalProperties?: boolean | SchemaObject;
  const?: unknown;
  patternProperties?: Record<string, SchemaObject>;
  deprecated?: boolean;
  default?: unknown;
  example?: unknown;
  /** JSON Schema `examples` list; OAS 3.1 deprecates `example` in its favour. */
  examples?: unknown[];
  /** An External Documentation Object as written; `readExternalDocs` decides what reaches the IR. */
  externalDocs?: RawExternalDocs;
  // JSON Schema validation vocabulary. An exclusive bound is the bound itself
  // in OAS 3.1 and, in OAS 3.0, a boolean that makes `minimum` / `maximum`
  // exclusive; extractConstraints() normalizes both to the 3.1 shape.
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number | boolean;
  exclusiveMaximum?: number | boolean;
  multipleOf?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minContains?: number;
  maxContains?: number;
  minProperties?: number;
  maxProperties?: number;
  dependentRequired?: Record<string, string[]>;
  [key: string]: unknown;
}

/** Validation keywords copied through unchanged when they hold a number. */
const NUMERIC_CONSTRAINT_KEYS = [
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minContains',
  'maxContains',
  'minProperties',
  'maxProperties',
] as const;

/**
 * Collect the JSON Schema validation keywords declared directly on `schema`
 * into a `Constraints` object, or `undefined` when it declares none — so a
 * schema without limits yields no `constraints` key on its IR node at all.
 *
 * Numeric bounds are normalized to the OAS 3.1 shape. OAS 3.0 spells an
 * exclusive bound as `exclusiveMinimum: true` beside `minimum: n`; that pair
 * becomes `exclusiveMinimum: n` with no `minimum`. A boolean `false`, or a
 * `true` with no bound to apply to, is dropped. The 3.1 numeric form passes
 * through, including the legal-but-unusual case of both an inclusive and an
 * exclusive bound on the same side. `uniqueItems: false` restates the default
 * and is dropped too.
 *
 * Only the schema's own keywords are read: limits nested inside array `items`
 * or map values are not collected here — they are the items' or values'
 * own, carried on the type built for them (`schemaToTypeRef`; #545). The
 * one exception is a nullable wrapper — a `oneOf`/`anyOf` with a single
 * non-null, non-`$ref` branch — that declares none itself: it takes that
 * branch's keywords, since the IR collapses it to `nullable<T>`. Values of
 * the wrong type (a string `maxLength`, say) are ignored rather than
 * carried.
 *
 * A `oneOf` or `anyOf` that types nothing only limits the schema. The
 * limits that each of its branches writes are limits of the schema, and
 * they are read with the own keywords (`agreedBranchLimits`;
 * workos/oagen#1067).
 */
export function extractConstraints(schema: SchemaObject): Constraints | undefined {
  // The schema's own keywords conjoined with its `allOf` members' (recursively;
  // a keyword declared at more than one level is combined by
  // combineConstraints, so the stricter bound wins). schemaToTypeRef unwraps a
  // single-member `allOf`, so `{ allOf: [{ type: 'string', maxLength: 3 }] }`
  // is a string whose limit is the value's own; a `$ref` member contributes
  // the keywords written beside the reference, but the target itself is not
  // followed — its limits stay on the referenced model. The members are the
  // ones every reader reads (`spliceNestedAllOf`): a bare `allOf` among
  // them opened, which moves no limit, and a `$ref` to a schema that says
  // nothing of what an instance is, beside a member that names one that
  // does, read as the keywords written in its place (#731) — it names no
  // model that could keep them, so `{ allOf: [{ $ref: Owner }, { $ref:
  // Limited }] }` over `Limited: { minProperties: 1 }` carries the limit,
  // as `{ minProperties: 1 }` written as the member does.
  const limits = conjoinedKeywords(schema, read, combineConstraints);
  // In an OAS 3.0 document a keyword beside a `$ref` has no effect. The
  // limits above carry a `maxItems` that stands there, as they did before
  // workos/oagen#1067. Where the schema as written admits a longer array,
  // record the limit, so that the SDK diff does not count it against an
  // `unevaluatedItems` rule (`idleLengthLimits`).
  if (
    limits?.maxItems !== undefined &&
    activeRefSiblings === 'ignore' &&
    !admitsNoItemFrom(unsplicedAllOf(schema), limits.maxItems, activeComponentSchemas, activeRefSiblings)
  ) {
    idleLengthLimits.add(limits);
  }
  return limits;

  function read(member: SchemaObject): Constraints | undefined {
    const limits = ownConstraints(member);
    // A null-only veto in an allOf is already reflected in the nullable
    // wrapper (#716). Drop it before combining so it cannot displace an
    // unrelated negation or appear again as a repeated rule.
    if (schema.allOf && isSchemaObject(limits?.not) && isNullSchema(limits.not) && !writesNull(schema)) {
      delete limits.not;
      if (Object.keys(limits).length === 0) return undefined;
    }
    return limits;
  }
}

/**
 * Capture each prohibition before merging any fields. A schema can see
 * the fields of an allOf sibling for unevaluatedProperties, but that
 * sibling never adds exceptions to its additionalProperties. Follow a
 * root reference only for models that inherit the target’s constraints
 * through allOfModelConstraints. A field leaves them on the model.
 */
export function withObjectLimits<T extends { constraints?: Constraints }>(
  site: T,
  schema: SchemaObject,
  schemas?: Record<string, SchemaObject>,
  followRoot = false,
): T {
  if (schema.additionalProperties === undefined && !schema.allOf && !(followRoot && schema.$ref)) return site;
  let closure: Constraints | undefined;
  const pending = new Set([schema]);
  for (const member of pending) {
    if (member.$ref) {
      if ((followRoot || member !== schema) && schemas) {
        const base = schemaRefTarget(member.$ref, schemas);
        if (isSchemaObject(base)) pending.add(base);
      }
      if (activeRefSiblings === 'ignore') continue;
    }
    if (namedSchema(member.additionalProperties, schemas) === false) {
      closure = combineConstraints(closure, localClosure(member));
    }
    if (!Array.isArray(member.allOf)) continue;
    for (const child of member.allOf) if (isSchemaObject(child)) pending.add(child);
  }
  if (closure) {
    const declared = { ...site.constraints };
    if (declared.unevaluatedPropertiesScope === true) {
      delete declared.unevaluatedProperties;
      delete declared.unevaluatedPropertiesScope;
    }
    closedObjectLimits.set(site, combineConstraints(declared, closure)!);
  }
  return site;
}

/**
 * A merged model has to satisfy the limits on each of its bases as well as
 * the rules written inline. Follow only references at the same instance
 * level. Field references and distinct union branches have their own rules.
 * Each declaration is read once even through a cycle or a diamond.
 */
export function allOfModelConstraints(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): Constraints | undefined {
  let limits = extractConstraints(schema);
  if (!schemas) return limits;
  const pending = new Set([schema]);
  for (const member of pending) {
    if (member.$ref) {
      const base = schemaRefTarget(member.$ref, schemas);
      if (isSchemaObject(base) && !pending.has(base) && buildsComponentModel(base, schemas)) {
        limits = combineConstraints(limits, extractConstraints(base));
        pending.add(base);
      }
      if (activeRefSiblings === 'ignore') continue;
    }
    for (const child of conjoinedSchema(member).allOf ?? []) if (isSchemaObject(child)) pending.add(child);
    for (const variants of unionAxesOf(member)) {
      const branch = nullableAxisBranch(member, variants);
      if (!branch || pending.has(branch)) continue;
      // extractConstraints leaves a nullable reference branch to its
      // target. In 3.1 its siblings constrain this same object too.
      if (branch.$ref && activeRefSiblings === 'override') {
        limits = combineConstraints(limits, extractConstraints(branch));
      }
      pending.add(branch);
    }
  }
  return limits;
}

/**
 * What `schema` and the schemas it conjoins write between them, read by
 * `own` at each and settled by `combine` in document order: the schema's
 * own keywords, then each member of its `allOf` as every reader reads them
 * (`spliceNestedAllOf`), read the same way, then the one branch of a
 * nullable wrapper, read the same way. The one walk that decides where a
 * value's keywords are read from, for every keyword read so: its limits
 * (`extractConstraints`) and its `format` (`extractFormat`; #745: the
 * limits were read here and the `format` from the schema the `type` is
 * written on alone, so `{ allOf: [{ type: 'string' }, { format:
 * 'date-time', maxLength: 40 }] }` kept the limit and lost the format).
 */
function conjoinedKeywords<T>(
  schema: SchemaObject,
  own: (level: SchemaObject) => T,
  combine: (held: T, next: T) => T,
): T {
  let out = own(schema);
  for (const member of conjoinedSchema(schema).allOf ?? []) {
    out = combine(out, conjoinedKeywords(member, own, combine));
  }
  // A nullable wrapper — `oneOf`/`anyOf` with exactly one non-null branch —
  // collapses to `nullable<T>` in the IR, so that branch's keywords are the
  // value's own too and conjoin with the rest. A `$ref` branch keeps its
  // limits on the referenced model. A union of several variants that types
  // the schema carries none here: each variant has its own. A union that
  // types nothing gives the limits that each branch writes, which `own`
  // reads for the limits (`agreedBranchLimits`).
  const branch = singleNonNullBranch(schema);
  return branch ? combine(out, conjoinedKeywords(branch, own, combine)) : out;
}

/**
 * `schema` with the members of its `allOf` that `conjoinedKeywords` reads:
 * the members as every reader reads them (`spliceNestedAllOf`).
 *
 * A union that the schema writes beside its `allOf`, and a `oneOf` beside
 * an `anyOf`, are members of the folded schema only (`foldSiblingUnions`).
 * Where such a member is a union of one `$ref` in a merge that reads no
 * property, the member is read as the schema that the `$ref` names
 * (`readsNamedSchemasInPlace`; workos/oagen#864). That schema stands in the
 * folded members and not in the document, so its limits and its `format`
 * are read there: `{ oneOf: [{ $ref: Kind }], anyOf: [{ $ref: Text }] }`
 * over `Text: { type: 'string', minLength: 2 }` carries the `minLength`,
 * as `{ allOf: [{ $ref: Kind }, { $ref: Text }] }` does. Each other schema
 * is read as written, as before.
 */
function conjoinedSchema(schema: SchemaObject): SchemaObject {
  return unionReadInPlace(schema) ? foldSiblingProperties(schema) : spliceNestedAllOf(schema);
}

/** Whether a union that `schema` writes beside its `allOf`, or beside a second union, is a member that is read as the schema its one `$ref` names (`conjoinedSchema`). */
function unionReadInPlace(schema: SchemaObject): boolean {
  if (!isSchemaObject(schema) || schema.$ref !== undefined) return false;
  const unions = (schema.oneOf === undefined ? 0 : 1) + (schema.anyOf === undefined ? 0 : 1);
  if (unions === 0 || (unions === 1 && schema.allOf === undefined)) return false;
  let settled = unionsReadInPlace.get(schema);
  if (settled === undefined) {
    const withUnions = foldSiblingUnions(schema);
    settled = withUnions !== schema && readsNamedSchemasInPlace(withUnions);
    unionsReadInPlace.set(schema, settled);
  }
  return settled;
}

/** Whether each schema asked so far writes a union that is read in place (`unionReadInPlace`), by the schema. The answer follows a `$ref` to the document's components, so it is forgotten with the folded schemas (`resetFoldedSchemas`). */
let unionsReadInPlace = new WeakMap<SchemaObject, boolean>();

/** A validation rule can refer to a primitive component that has no SDK model of its own. */
function readConstraintSchema(
  value: unknown,
  schemas: Record<string, SchemaObject> | undefined = activeComponentSchemas,
  siblings: SiblingDocs = activeRefSiblings,
): ConstraintSchema | undefined {
  if (value === undefined) return undefined;
  return constraintSchema(value, (ref) => schemaRefValue(ref, schemas), siblings === 'override');
}

// An empty schema synthesized for SDK typing does not evaluate positions
// for a surrounding unevaluatedItems rule. A written items: {} does.
export const implicitArrayItems = new WeakSet<object>();

// Even with minContains: 0, a matching item is evaluated. Save these
// exemptions before combining members so sibling rules stay independent.
//
// A length limit can leave no position to check too (workos/oagen#1067).
// No item can stand at a position from `maxItems` on, so `maxItems: 0`
// leaves an array no item at all. The limit is the lowest `maxItems` among
// the schemas that apply to one array: the schema, each `allOf` member,
// each `$ref` target. The rule goes only for a limit that the IR carries,
// so that an edit which brings the limit together with the rule is still
// a change: the limit of the schema itself is in its `constraints`, and
// the limit of a branch is on its variant where the union types the
// schema (`unionTypesSchema`). A union that types nothing leaves no
// branch in the IR. Its `constraints` carry the `maxItems` that each
// branch writes, with the highest value (`agreedBranchLimits`), so that
// limit counts. A limit that one branch alone writes is not in the IR,
// and it does not count. A prefix counts only for
// a schema that the readers type as a tuple, which they close where its
// limit leaves no position after the prefix (`closedByLimit`). The IR
// carries no prefix of an `allOf` member or of a branch.
//
// With `tailFrom`, the walk answers for the length limit alone: 'all'
// where no array that the schema admits holds an item at that position or
// after it. The keywords that evaluate positions do not count there, and
// each branch counts: the caller closes a tuple by the answer, and the
// closed tuple is what the IR carries.
function evaluatedItems(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined = activeComponentSchemas,
  siblings: SiblingDocs = activeRefSiblings,
  tailFrom?: number,
): Constraints['unevaluatedItemsScope'] | 'all' {
  // A recursive branch cannot establish coverage through its own back
  // edge. Cache completed branches too, since references can be shared.
  // A branch has one answer where its limit counts and one where it does
  // not, so each has its own cache.
  const covered = { limited: new Map<SchemaObject, boolean>(), other: new Map<SchemaObject, boolean>() };
  function coversAll(branch: unknown, carried: boolean): boolean {
    if (!isSchemaObject(branch)) return branch === false;
    const answers = carried ? covered.limited : covered.other;
    const known = answers.get(branch);
    if (known !== undefined) return known;
    answers.set(branch, false);
    const all = walk(branch, carried) === 'all';
    answers.set(branch, all);
    return all;
  }

  // A schema that the readers type as a tuple with no written tail, and
  // that its length limit leaves no position after the prefix.
  function closedTuple(member: SchemaObject): boolean {
    const prefix = tuplePrefix(member).length;
    if (prefix === 0 || (member.items !== undefined && !implicitArrayItems.has(member.items))) return false;
    return classifyInlineSchema(member) === 'array' && evaluatedItems(member, schemas, siblings, prefix) === 'all';
  }

  // `carried` says whether the IR carries the length limit of `root`.
  function walk(root: SchemaObject, carried: boolean): Constraints['unevaluatedItemsScope'] | 'all' {
    const pending = new Set([root]);
    const contains: ConstraintSchema[] = [];
    const unions: SchemaObject[][] = [];
    let prefixLength = 0;
    let maxItems: number | undefined;
    for (const member of pending) {
      if (member.$ref) {
        const target = schemaRefTarget(member.$ref, schemas);
        if (isSchemaObject(target)) pending.add(target);
        // The rule is a keyword of `schema`, so the keywords beside it
        // count where it does, also beside a `$ref` in OAS 3.0.
        if (siblings === 'ignore' && member !== schema) continue;
      }
      // A branch that cannot match an array leaves no positions to check.
      // An enum with no array value and a const that is not an array are
      // such branches too.
      if (typeof member.type === 'string' && member.type !== 'array') return 'all';
      if (Array.isArray(member.type) && !member.type.includes('array')) return 'all';
      if (Array.isArray(member.enum) && !member.enum.some(Array.isArray)) return 'all';
      if (Object.hasOwn(member, 'const') && !Array.isArray(member.const)) return 'all';
      if (tailFrom === undefined) {
        if (member.items !== undefined && !implicitArrayItems.has(member.items)) return 'all';
        if (member !== schema && member.unevaluatedItems !== undefined) return 'all';
        if (member.contains === true) return 'all';
        // The reader of the type closes a tuple with no position after
        // its prefix, so the IR carries that limit and that prefix
        // together, and each item of the tuple is evaluated.
        if (carried && closedTuple(member)) return 'all';
        prefixLength = Math.max(prefixLength, tuplePrefix(member).length);
        const match = readConstraintSchema(member.contains, schemas, siblings);
        if (match !== undefined && match !== false) contains.push(match);
      }
      if (typeof member.maxItems === 'number') maxItems = Math.min(maxItems ?? Infinity, member.maxItems);
      // The `maxItems` that each branch of a union that types nothing
      // writes is a limit of the member too: the highest one, as the
      // `constraints` carry it (`agreedBranchLimits`).
      for (const branches of limitingUnions(member)) {
        const agreed = highestMaxItems(branches);
        if (agreed !== undefined) maxItems = Math.min(maxItems ?? Infinity, agreed);
      }
      // A reader of the composition reports an allOf that is no list.
      if (Array.isArray(member.allOf)) for (const child of member.allOf) if (isSchemaObject(child)) pending.add(child);
      for (const variants of unionAxesOf(member)) if (Array.isArray(variants)) unions.push(variants);
    }
    if (carried && leavesNoItemPosition(maxItems, tailFrom)) return 'all';
    // Only positions guaranteed to be evaluated in every alternative
    // can exempt the union. Keep partial branch scopes separate.
    for (const variants of unions) {
      const typed = tailFrom !== undefined || (carried && unionTypesSchema(variants));
      if (variants.every((branch) => coversAll(branch, typed))) return 'all';
    }
    if (!prefixLength && !contains.length) return;
    return { ...(prefixLength && { prefixLength }), ...(contains.length && { contains }) };
  }
  return walk(schema, true);
}

/**
 * Whether an `unevaluatedItems` rule on `schema` has no position to check
 * (`evaluatedItems`): each item of each array that the schema admits is
 * evaluated, or the IR carries a length limit that admits no item. For a
 * reader that runs before the schemas are extracted, and thus hands in the
 * components and the reading of the keywords beside a `$ref`.
 */
export function evaluatesEachItem(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  siblings: SiblingDocs,
): boolean {
  return evaluatedItems(schema, schemas, siblings) === 'all';
}

/**
 * Whether no array that `schema` admits holds an item at position `from`
 * or after it: the length limit of the array is at or below `from`
 * (`evaluatedItems`, the one reading of `maxItems`). With the prefix
 * length for `from`, the array has no tail. Each branch of a union counts
 * here, also where the union types nothing: the caller makes the answer
 * a closed tuple, which the IR carries.
 */
export function admitsNoItemFrom(
  schema: SchemaObject,
  from: number,
  schemas: Record<string, SchemaObject> | undefined,
  siblings: SiblingDocs,
): boolean {
  return evaluatedItems(schema, schemas, siblings, from) === 'all';
}

/**
 * Whether the length limit of the tuple `schema` closes it: no array that
 * the schema admits holds an item after the prefix (`admitsNoItemFrom`;
 * workos/oagen#1067). What the schemas beside the tuple say of a later
 * position does not count, because no array has one. The reader of the
 * type asks this for a schema that it types as a tuple and whose tail
 * types no item (`isUntypedTail`). Thus `{ prefixItems: [A], maxItems: 1
 * }` is one closed tuple with no `items`, with `items: {}`, with an
 * `unevaluatedItems` rule and with a `contains`, as it is with `items:
 * false`. A tail that types its items stays as written, so a `$ref` to
 * those `items` still reads their type. The document keeps what it
 * writes: the closed tuple is in the IR, which is where an
 * `unevaluatedItems` rule must find it to be idle (`evaluatedItems`).
 *
 * In an OAS 3.0 document a `maxItems` beside a `$ref` has no effect, so it
 * closes no tuple. The reader hands in the schema with its `allOf` members
 * read in place (`spliceNestedAllOf`), where `{ $ref: Head, maxItems: 1 }`
 * is the member `{ maxItems: 1 }` and the schema of `Head`. The walk
 * cannot see the `$ref` there. Thus it reads the members as the document
 * writes them (`unsplicedAllOf`), and skips the keywords beside the `$ref`.
 */
function closedByLimit(schema: SchemaObject): boolean {
  const prefix = tuplePrefix(schema).length;
  const written = activeRefSiblings === 'ignore' ? unsplicedAllOf(schema) : schema;
  return prefix > 0 && admitsNoItemFrom(written, prefix, activeComponentSchemas, activeRefSiblings);
}

/** Whether the tail of a tuple types no item: `items` that admit each value and carry no limit. */
function isUntypedTail(items: TypeRef): boolean {
  return items.kind === 'primitive' && items.type === 'unknown' && Object.keys(items).length === 2;
}

/**
 * The keywords declared strictly on `schema`, normalized — without the
 * nullable-branch fallback. A union of `schema` that types nothing is such
 * a keyword: the limits that each of its branches writes are conjoined
 * with the others (`agreedBranchLimits`).
 */
function ownConstraints(schema: SchemaObject): Constraints | undefined {
  const out: Constraints = {};

  const lower = normalizeBound(schema.minimum, schema.exclusiveMinimum);
  if (lower.inclusive !== undefined) out.minimum = lower.inclusive;
  if (lower.exclusive !== undefined) out.exclusiveMinimum = lower.exclusive;
  const upper = normalizeBound(schema.maximum, schema.exclusiveMaximum);
  if (upper.inclusive !== undefined) out.maximum = upper.inclusive;
  if (upper.exclusive !== undefined) out.exclusiveMaximum = upper.exclusive;

  for (const key of NUMERIC_CONSTRAINT_KEYS) {
    const value = schema[key];
    if (typeof value === 'number') out[key] = value;
  }
  for (const key of ['pattern', 'contentEncoding', 'contentMediaType'] as const) {
    const value = schema[key];
    if (typeof value === 'string') out[key] = value;
  }
  // Keep subschemas as data. A reference here describes a validation rule
  // and must not turn into a new model or an inline variant.
  for (const key of ['not', 'if', 'then', 'else', 'propertyNames', 'unevaluatedProperties', 'contains'] as const) {
    const value = readConstraintSchema(schema[key]);
    if (value !== undefined) out[key] = value;
  }
  // An explicit items schema evaluates every remaining position. The
  // normalizer also fills items for rules represented by a typed tail.
  if (schema.items === undefined && schema.unevaluatedItems !== undefined) {
    const rule = readConstraintSchema(schema.unevaluatedItems);
    if (rule !== undefined && rule !== true) {
      const scope = evaluatedItems(schema);
      if (scope !== 'all') {
        out.unevaluatedItems = rule;
        if (scope) out.unevaluatedItemsScope = scope;
      }
    }
  }
  if (out.unevaluatedProperties !== undefined && out.unevaluatedProperties !== true) {
    const scope =
      originalScope in schema
        ? (schema[originalScope] as Constraints['unevaluatedPropertiesScope'])
        : evaluatedProperties(
            schema,
            (ref) => schemaRefValue(ref, activeComponentSchemas),
            activeRefSiblings === 'override',
            { isNull: (child) => isSchemaObject(child) && isNullSchema(child) },
          );
    if (scope) out.unevaluatedPropertiesScope = scope;
  }
  if (isSchemaObject(schema.dependentSchemas)) {
    const entries: [string, ConstraintSchema][] = [];
    for (const [property, value] of Object.entries(schema.dependentSchemas)) {
      const rule = readConstraintSchema(value);
      if (rule !== undefined) entries.push([property, rule]);
    }
    if (entries.length > 0) out.dependentSchemas = Object.fromEntries(entries);
  }
  if (schema.uniqueItems === true) out.uniqueItems = true;

  const dependentRequired = readDependentRequired(schema.dependentRequired);
  if (dependentRequired) out.dependentRequired = dependentRequired;
  return combineConstraints(Object.keys(out).length > 0 ? out : undefined, agreedBranchLimits(schema));
}

/**
 * The branches of each union that `schema` writes and that only limits it:
 * a `oneOf` or an `anyOf` of two branches or more, each a Schema Object,
 * that types nothing (`unionTypesSchema`). The readers type such a schema
 * from its other keywords. A union of one branch is not here: the walk of
 * the limits reads that branch as the schema (`singleNonNullBranch`). A
 * branch that is no Schema Object (`true`, `false`, a number) writes no
 * limit, so a union that holds one is not here either.
 */
function limitingUnions(schema: SchemaObject): SchemaObject[][] {
  const unions: SchemaObject[][] = [];
  for (const variants of [schema.oneOf, schema.anyOf] as unknown[]) {
    if (!Array.isArray(variants) || variants.length < 2 || !variants.every(isSchemaObject)) continue;
    if (!unionTypesSchema(variants)) unions.push(variants);
  }
  return unions;
}

/** The lower bounds that the branches of a union can agree on (`agreedBranchLimits`). */
const AGREED_MIN_KEYS = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'] as const;
/** The upper bounds that the branches of a union can agree on (`agreedBranchLimits`). */
const AGREED_MAX_KEYS = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'] as const;

/**
 * The limits that each branch of a union that types nothing writes
 * (`limitingUnions`; workos/oagen#1067). A value that a `oneOf` or an
 * `anyOf` admits is valid for one branch at least. Thus a limit that each
 * branch writes holds for each such value, and it is a limit of the
 * schema:
 *
 * - a bound takes the loosest value among the branches: the highest
 *   `maxItems`, the lowest `minItems`. `{ type: 'array', anyOf: [{
 *   maxItems: 0 }, { maxItems: 2, title: 'Pair' }] }` carries `maxItems:
 *   2`;
 * - `pattern` and `multipleOf` count where each branch writes the same
 *   value, and `uniqueItems` where each branch writes `true`.
 *
 * A keyword that one branch does not write gives nothing: that branch
 * admits a value that the keyword refuses. So `anyOf: [{ maxItems: 0 }, {
 * title: 'Open' }]` and `oneOf: [{ maxItems: 0 }, { minItems: 2 }]` carry
 * no limit, and the result is never tighter than the schema. The bounds
 * `minContains` and `maxContains` give nothing: each counts the matches of
 * the `contains` of its own branch. A rule that is a schema (`not`,
 * `contains`, `if`) gives nothing either.
 *
 * Each branch is read as the own keywords of a schema are
 * (`ownConstraints`), so an OAS 3.0 `exclusiveMinimum: true` is the bound
 * that it makes exclusive, and a value of the wrong type is no limit. A
 * branch has no union of its own: a `oneOf` or an `anyOf` in a branch
 * makes the union one that types the schema.
 *
 * Before, such a union left nothing in the IR. Thus `oagen diff --sdk`
 * gave no change for `{ type: 'array' }` changed to `{ type: 'array',
 * anyOf: [{ maxItems: 0 }, { maxItems: 0, title: 'None' }] }`, which
 * admits the empty array only.
 */
function agreedBranchLimits(schema: SchemaObject): Constraints | undefined {
  let agreed: Constraints | undefined;
  for (const branches of limitingUnions(schema)) {
    const written = branches.map((branch) => ownConstraints(branch));
    if (written.some((limits) => limits === undefined)) continue;
    const limits = written as Constraints[];
    const union: Constraints = {};
    for (const key of AGREED_MIN_KEYS) {
      const bounds = limits.map((limit) => limit[key]);
      if (bounds.every((bound) => bound !== undefined)) union[key] = Math.min(...(bounds as number[]));
    }
    for (const key of AGREED_MAX_KEYS) {
      const bounds = limits.map((limit) => limit[key]);
      if (bounds.every((bound) => bound !== undefined)) union[key] = Math.max(...(bounds as number[]));
    }
    const [first] = limits;
    if (first.pattern !== undefined && limits.every((limit) => limit.pattern === first.pattern)) {
      union.pattern = first.pattern;
    }
    if (first.multipleOf !== undefined && limits.every((limit) => limit.multipleOf === first.multipleOf)) {
      union.multipleOf = first.multipleOf;
    }
    if (limits.every((limit) => limit.uniqueItems === true)) union.uniqueItems = true;
    if (Object.keys(union).length > 0) agreed = combineConstraints(agreed, union);
  }
  return agreed;
}

/**
 * The highest `maxItems` among `branches`, the branches of a union that
 * types nothing (`limitingUnions`), where each branch writes one:
 * `agreedBranchLimits` for that one keyword, read from the document. For
 * the walk that asks whether an `unevaluatedItems` rule has a position to
 * check (`evaluatedItems`), which runs before the limits are read too.
 */
function highestMaxItems(branches: readonly SchemaObject[]): number | undefined {
  const limits = branches.map((branch) => branch.maxItems);
  return limits.every((limit) => typeof limit === 'number') ? Math.max(...(limits as number[])) : undefined;
}

/** The one non-null, non-`$ref` branch of a `oneOf`/`anyOf`, or `undefined` for anything else. */
function singleNonNullBranch(schema: SchemaObject): SchemaObject | undefined {
  const variants = schema.oneOf ?? schema.anyOf;
  if (!variants) return undefined;
  const nonNull = variants.filter((v) => !isNullSchema(v));
  return nonNull.length === 1 && !nonNull[0].$ref ? nonNull[0] : undefined;
}

/**
 * What the schemas a `format` is read from write between them: the one
 * format they write, `undefined` when none writes any, and `null` when
 * they write formats that differ (`agreedFormat`).
 */
type FormatReading = string | null | undefined;

/**
 * The `format` `schema` writes for a value its site types: the keyword
 * when it holds a non-empty string, as the document writes it and whatever
 * the value's type (`int32` in a member beside a `string` is carried as
 * written, as it is beside the `type`: the parser never checks a format
 * against a type). Anything else names no format and is read as absent, as
 * a limit of the wrong type is (`ownConstraints`). The primitive branch of
 * the type builder reads the keyword beside its own `type` itself, as it
 * always did (`buildTypeRef`), and what it carries is never replaced.
 */
function ownFormat(schema: SchemaObject): string | undefined {
  const { format } = schema;
  return typeof format === 'string' && format !== '' ? format : undefined;
}

/**
 * Two readings of a `format` as one: the format either writes when the
 * other writes none or the same, and `null` — no format — once two differ.
 * JSON Schema applies every level at once, and no one `format` describes a
 * value two levels format differently, so neither is carried, whichever is
 * written first: unlike a limit there is no stricter of the two to keep.
 * `null` stays `null` whatever it is read with, so the reading is the same
 * in any order.
 */
function agreedFormat(held: FormatReading, next: FormatReading): FormatReading {
  if (held === undefined) return next;
  return next === undefined || next === held ? held : null;
}

/**
 * The `format` `schema` and the schemas it conjoins write between them,
 * read at the places its limits are (`conjoinedKeywords`, as
 * `extractConstraints` reads them): its own keywords, its `allOf` members'
 * at any depth and a nullable wrapper's one branch's.
 */
function extractFormat(schema: SchemaObject): FormatReading {
  return conjoinedKeywords<FormatReading>(schema, ownFormat, agreedFormat);
}

/** `{ format }` when there is one, `{}` otherwise — spread into a type or a schema so the key stays absent rather than present-but-undefined. */
function formatEntry(format: string | undefined): { format?: string } {
  return format === undefined ? {} : { format };
}

/** The `format` `schema` writes itself (`ownFormat`), as the keyword: `{ format }`, or `{}` when it writes none. For a reader that carries what a schema writes for the value onto another (`partsInPlace`). */
export function formatKeyword(schema: SchemaObject): { format?: string } {
  return formatEntry(ownFormat(schema));
}

/**
 * `{ format }` for the format `wrapper` — a schema the parser collapses to
 * `inner`, the member its `allOf` is read as — writes for the value where
 * `inner` writes none itself, `{}` otherwise: what the type builder gives
 * the type it builds from `inner` under `wrapper` (`withTypeFormat`), as a
 * keyword of the copy that stands for the member, beside the wrapper's
 * limits (`unwrappedAllOfMember`). So a reader that types the copy, never
 * the wrapper — a response body read as its one member
 * (`extractDirectResource`), two declarations of one property compared as
 * typed (`typedDeclaration`) — reads the format the wrapper's own type
 * carries. The wrapper's format is the one it and what it conjoins write
 * between them (`extractFormat`), none when two differ; a member that
 * writes a `format` keyword of its own keeps it, as the type built from it
 * does.
 */
export function wrapperFormatEntry(inner: SchemaObject, wrapper: SchemaObject): { format?: string } {
  return inner.format ? {} : formatEntry(extractFormat(wrapper) ?? undefined);
}

/**
 * True for the `null` variant of a `oneOf`/`anyOf` — the branch that makes a
 * union nullable, never a variant to type or name — in each spelling of a
 * schema that admits `null` alone: `{ type: 'null' }` / `{ type: ['null'] }`,
 * `{ const: null }`, and an `enum:` list of nothing but `null`
 * (`{ enum: [null] }`). A `const` or `enum:` counts only with no `type`
 * beside it and as the keyword that types the schema
 * (`classifyInlineSchema`), so `{ type: 'string', const: null }` and a
 * `$ref` or composition written beside one stay variants, as
 * `{ enum: [null, 'x'] }` does. The one test of every site that sets a
 * union's null variant aside.
 *
 * A schema that writes a `$ref` is never the `null` variant, whatever
 * stands beside the `$ref` (#873). Each reader reads such a schema as the
 * reference, and no keyword beside a `$ref` adds a `null`. So `{ $ref:
 * Kind, type: 'null' }` and `{ $ref: Kind, type: ['null'] }` are the
 * variant `Kind`, as `{ $ref: Kind, const: null }` is. Before, the `type`
 * was read first. Thus a union lost the variant and became nullable, and
 * the same schema on a field was `Kind`. The test of the `$ref` is the
 * first test of `classifyInlineSchema`: a `$ref` that is `false`, `null`,
 * `0` or `''` is no `$ref` to the two functions.
 *
 * A variant that is a `$ref` to a schema of nothing but `null` does not
 * come here as a `$ref`. `parseSpec` writes it as that schema before a
 * reader runs (`nullRefVariantsInline`; #917). Thus such a variant is the
 * `null` variant, as the schema written in place of the `$ref` is.
 */
export function isNullSchema(schema: SchemaObject): boolean {
  const { type } = schema;
  if (schema.$ref) return false;
  if (namesNullAlone(type)) return true;
  if (type !== undefined) return false;
  if (schema.const === null) return classifyInlineSchema(schema) === 'const';
  const values = schema.enum;
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    values.every((value) => value === null) &&
    classifyInlineSchema(schema) === 'enum'
  );
}

/** Whether a `type` names `null` and no other type: `'null'`, or a list that holds `'null'` only. */
function namesNullAlone(type: SchemaObject['type']): boolean {
  return type === 'null' || (Array.isArray(type) && type.length === 1 && type[0] === 'null');
}

/**
 * `{ constraints }` when `schema` declares any validation keyword, `{}`
 * otherwise — spread into an IR node so the key stays absent rather than
 * present-but-undefined.
 */
export function constraintsEntry(schema: SchemaObject): { constraints?: Constraints } {
  const constraints = extractConstraints(schema);
  return constraints ? { constraints } : {};
}

/**
 * The limits a site that writes `schema` carries — what `Field.constraints`
 * is for a field written as `schema`, and what the type built from it
 * carries (`schemaToTypeRef`; #545): the keywords of the site's own level
 * — the schema, read by `extractConstraints`, which conjoins its `allOf`
 * members' with its own in document order and a nullable wrapper's with
 * its branch's; the `allOf` members that only annotate it
 * (`annotatingAllOfMembers`; #555) are no level of their own here, since
 * folded first a member's `pattern` or `multipleOf` would win over the
 * schema's own, which `combineConstraints` keeps (#587 review: `{ type:
 * 'string', pattern: '^a', allOf: [{ pattern: 'b$' }] }` carries `^a`) —
 * and, for a reference to an array or primitive component, or to an alias
 * of an enum component, of every entry the reference passes
 * (`componentReference`: the wrappers and the members beside the `$ref`
 * among `own`, then each alias and the component, each read once with its
 * annotating members' limits — `limitEntries`; #588 review: as levels of
 * their own, a member's `pattern` or `multipleOf` won over the alias's
 * own), conjoined from the component outward, as JSON Schema applies every
 * level at once and the wire enforces the component's limit whatever is
 * written beside the `$ref` (#512 review). A `$ref` to a model, named union or enum
 * contributes none of the target's: that node carries its own — but for a
 * model component that admits other types beside its object, whose
 * reference is the union of the model and those types and carries the
 * limits of every entry it passes, as the union the same schema is inline
 * carries them (`limitReference`; #730). A JSON
 * Pointer `$ref` deeper into a component (#539) contributes none here
 * either, since what it lands on is typed after the fact: once
 * `resolveSchemaPointers` settles that type, the pointed schema's limits
 * are conjoined with this reading on the type and on the field or
 * parameter alike, where the type can carry them (#545 review).
 * `undefined` when no level declares any.
 *
 * A type list naming several types (`namesSeveralTypes`) is read as a
 * whole, and then once more for each per-type copy that is itself such a
 * reference (`typeListCopies`, `componentReference`), conjoined: the
 * union the list is typed as carries the list's limits and its variants
 * none (`typeListVariants`; #711), so what the builder takes off a variant
 * typed as a component must be read here, for the union and the field
 * alike, wherever the component is one a copy alone references — the
 * array copy of `{ type: ['array', 'string'], oneOf: [{ $ref: TagList }, {
 * type: 'null' }] }`, where the whole is no reference at all, or of `{
 * type: ['array', 'object'], properties, allOf: [{ $ref: TagList }] }`,
 * which as a whole is a merge. A copy that is no reference adds nothing:
 * what it writes the whole writes, and what a primitive copy reads
 * through a `$ref` member in the member's place (`allOfMemberReadAs`) is
 * the component's own, as before (#674: `Named | string` carries none of
 * `Named`'s).
 */
export function schemaConstraints(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): Constraints | undefined {
  const limits = shapeConstraints(schema, componentSchemas);
  if (schema.$ref !== undefined || !namesSeveralTypes(schema)) return limits;
  return typeListCopies(schema).reduce<Constraints | undefined>(
    (conjoined, copy) =>
      limitReference(copy, componentSchemas) === undefined
        ? conjoined
        : combineConstraints(conjoined, shapeConstraints(copy, componentSchemas)),
    limits,
  );
}

/** `schemaConstraints` of `schema` read as the one shape it is written as: its own levels and, for a reference to a component whose limits no model alone carries (`limitReference`), the entries the reference passes. */
function shapeConstraints(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): Constraints | undefined {
  return shapeLevels(schema, componentSchemas).reduceRight<Constraints | undefined>(
    (limits, level) => combineConstraints(limits, extractConstraints(level)),
    undefined,
  );
}

/**
 * The levels a site that writes `schema` reads its keywords from, nearest
 * first: the schema itself — or, for a reference to a component whose
 * keywords no model alone carries (`limitReference`), the schemas on the
 * way to the `$ref` (`own`) and then the entries the reference passes
 * (`limitEntries`). Each level is read with what it conjoins
 * (`conjoinedKeywords`). The one list for a site's limits
 * (`shapeConstraints`) and its `format` (`schemaFormat`), so the two are
 * read at the same places.
 */
function shapeLevels(schema: SchemaObject, componentSchemas: Record<string, SchemaObject> | undefined): SchemaObject[] {
  const reference = limitReference(schema, componentSchemas);
  return [...(reference?.own ?? [schema]), ...(reference?.limitEntries ?? [])];
}

/**
 * The `format` a site that writes `schema` gives a type built with none
 * (`withTypeFormat`; #745): the one format the levels its limits are read
 * from write between them (`shapeLevels`, each with what it conjoins:
 * `extractFormat`). `undefined` when no level writes one, and when two
 * write formats that differ (`agreedFormat`).
 */
export function schemaFormat(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): string | undefined {
  return formatOfLevels(shapeLevels(schema, componentSchemas));
}

/** The one `format` `levels` write between them, each read with what it conjoins (`extractFormat`); `undefined` when they write none, or formats that differ (`agreedFormat`). */
function formatOfLevels(levels: readonly SchemaObject[]): string | undefined {
  const agreed = levels.reduce<FormatReading>((held, level) => agreedFormat(held, extractFormat(level)), undefined);
  return agreed ?? undefined;
}

/**
 * What a site that references a component reads the component's limits
 * through, when the type the reference is can carry them: its own levels
 * (`own`) and the entries the reference passes (`limitEntries`), as
 * `componentReference` lists them for a reference to an array or primitive
 * component or to an alias of an enum component — and, for a reference to
 * a model component that admits other types beside its object
 * (`activeMultiTypeModels`; #730), each key of its chain: the reference is
 * the union of the model and those types, which carries the limits the
 * component's schema writes as the same union written inline carries its
 * schema's, so `{ $ref: Owner }` with `Owner: { type: ['object',
 * 'string'], properties, minLength: 2 }` reads `{ minLength: 2 }` on the
 * field and on its type. The model keeps what a model carries, and the
 * site reads none of the component's documentation, as beside any `$ref`
 * to a model. A site that narrows the reference to the model alone — `{
 * type: 'object', allOf: [{ $ref: Owner }] }` — references a model like
 * any other and reads none of it. `undefined` for any other schema, and
 * outside an extraction.
 */
function limitReference(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): Pick<ComponentReference, 'own' | 'limitEntries'> | undefined {
  const reference = componentReference(schema, componentSchemas);
  if (reference || !componentSchemas) return reference;
  const wrapped = wrappedReference(schema);
  if (!wrapped) return undefined;
  const key = componentKeyOf(wrapped.reference.$ref);
  const listed = key === undefined ? undefined : activeMultiTypeModels.get(key);
  if (!listed) return undefined;
  // What the types each `allOf` on the way to the `$ref` names itself
  // (`ownTypes`) leave of the model and its other types, innermost first,
  // as the type built is narrowed (`narrowedToOwnType`): the model alone is
  // a model reference, which reads none of the component's limits.
  const left = wrapped.levels.reduceRight<readonly string[]>(
    (types, level) => (level.$ref === undefined && level.allOf ? typesAdmitted(types, ownTypes(level)) : types),
    ['object', ...listed.others],
  );
  if (left.length === 1 && left[0] === 'object') return undefined;
  return { own: wrapped.levels, limitEntries: multiTypeModelEntries(listed.chain, componentSchemas) };
}

/**
 * `ref` carrying `constraints` on the node that can (#545): the
 * `primitive`, `literal`, `array`, `map` or `union` itself, or the `inner`
 * of a `nullable` wrapper, whose keywords are the value's; in place of any
 * it carried, since the limits of the site a type is built at account for
 * every level the type was built through. A `model` or `enum` reference is
 * returned as it is — the model carries its own, and what the site writes
 * around the `$ref` stays the field's or parameter's — and so is `ref`
 * when `constraints` is `undefined`, so a type stays as built. A reference
 * `resolveSchemaPointers` has yet to settle, for a JSON Pointer `$ref`
 * deeper into a component (#539), records them for that pass
 * (`recordPendingSiteLimits`), which conjoins them with the pointed
 * schema's on the type it settles the site into (#545 review) — conjoined
 * with what the reference already recorded, the branch's first, since a
 * wrapper's reading leaves its `$ref` branch out (`extractConstraints`)
 * where a component reference's levels would include it: `maxLength: 10`
 * on `oneOf: [{ $ref: …/code, maxLength: 3 }, { type: 'null' }]` keeps
 * the `3` (Greptile, #545 review round 3: the wrapper's `10` replaced it,
 * and the site settled to the target's `8`).
 */
export function withTypeConstraints(ref: TypeRef, constraints: Constraints | undefined): TypeRef {
  if (!constraints) return ref;
  switch (ref.kind) {
    case 'primitive':
    case 'literal':
    case 'array':
    case 'map':
    case 'union':
      ref.constraints = constraints;
      return ref;
    case 'nullable':
      withTypeConstraints(ref.inner, constraints);
      return ref;
    case 'model':
      if (isPendingSchemaRef(ref)) {
        recordPendingSiteLimits(ref, combineConstraints(pendingSiteLimitsOf(ref), constraints));
      }
      return ref;
    case 'enum':
      return ref;
  }
  return assertNever(ref);
}

/**
 * `ref` carrying what the site that writes `schema` gives the type built
 * for it: the `format` a type built with none takes (`schemaFormat`,
 * `withTypeFormat`; #745) and the site's limits (`schemaConstraints`,
 * `withTypeConstraints`; #545), both read from the same levels
 * (`shapeLevels`). The one step by which a type takes its site's keywords:
 * `schemaToTypeRef` takes it for every type it builds, and so does a site
 * that assembles a type by hand instead of asking `schemaToTypeRef` for it
 * (a list response's data array, a `oneOf` request body, a multi-type
 * inline variant's union), so the format is read wherever the limits are.
 * The format is asked for only when some node of `ref` can take one
 * (`formatless`), and set before the limits, so a primitive that takes
 * both at one site writes its keys in the order one typed from a schema
 * that writes both itself does.
 */
export function withSchemaKeywords(ref: TypeRef, schema: SchemaObject): TypeRef {
  const componentSchemas = documentComponentSchemas();
  // A schema that names several types is typed as its list's union, or as
  // the one variant the list collapses to: its own keywords reach that
  // variant as its per-type copy keeps them (`formatless`).
  const ownList = schema.$ref === undefined && namesSeveralTypes(schema);
  withLevelsFormat(ref, () => shapeLevels(schema, componentSchemas), ownList);
  return withTypeConstraints(ref, schemaConstraints(schema, componentSchemas));
}

/**
 * `ref` taking the one `format` the schemas `levels` gives write between
 * them (`formatOfLevels`) wherever a node of it can take one and has none
 * (`withTypeFormat`). The levels are asked for, and read, only when some
 * node can (`formatless`): a type that carries no format, or has its own
 * already, reads nothing. `ownList` says `ref` was built for the very
 * schema that writes the type list it is typed from, whose one variant —
 * where the list collapsed to one — reads the list's keywords as its
 * per-type copy keeps them (`collapsedVariantKeepsFormat`).
 */
function withLevelsFormat(ref: TypeRef, levels: () => readonly SchemaObject[], ownList = false): TypeRef {
  if (ownList && !collapsedVariantKeepsFormat(ref)) return ref;
  const awaiting = formatless(ref);
  if (awaiting.length === 0) return ref;
  const format = formatOfLevels(levels());
  if (format !== undefined) for (const node of awaiting) giveFormat(node, format);
  return ref;
}

/**
 * `ref` taking a `format` from `entries` — the schemas a reference passes
 * on its way to the one the type is built from, nearest first — as the
 * type builder gives one to a type it builds through them one by one: the
 * innermost first, each read with the entries inside it, as a site reads
 * every level its limits are conjoined from (`shapeLevels`), so the format
 * written nearest the type stands (`withTypeFormat`). For a type built
 * once from the last entry and never through the others: the union of a
 * model component that admits other types, whose aliases are entries of
 * its chain and no sites of their own (`multiTypeModelTypeRef`; Greptile,
 * #749: the chain was read as one level, so `Alias: { allOf: [{ $ref:
 * Owner }, { format: 'date-time' }] }` over an `Owner` whose string is a
 * `uuid` gave the string no format, where a `$ref` to `Owner` gives it
 * `uuid`).
 */
function withEntryFormats(ref: TypeRef, entries: readonly SchemaObject[]): TypeRef {
  for (let from = entries.length - 1; from >= 0; from--) withLevelsFormat(ref, () => entries.slice(from));
  return ref;
}

/**
 * `ref` carrying `format` wherever a node of it can take one and has none
 * (`formatless`): what a site gives the type built for it, the format it
 * writes apart from the `type` (#745). A node that has a format keeps it,
 * so the format written nearest the type stands: a primitive's own, beside
 * its `type`, as before; then that of each site the type is built
 * through, innermost first, since every site takes this step as it
 * returns (`withSchemaKeywords`) — the component a `$ref` names before the
 * site that writes the `$ref`, a nullable wrapper's branch before the
 * wrapper, the member an `allOf` is read as before the `allOf`. `ref` as it
 * is when `format` is `undefined`.
 */
export function withTypeFormat(ref: TypeRef, format: string | undefined): TypeRef {
  if (format !== undefined) for (const node of formatless(ref)) giveFormat(node, format);
  return ref;
}

/**
 * The nodes of `ref` that take the `format` of the site the type is built
 * at (`withTypeFormat`), each one that has none yet:
 *
 *   - the `primitive` itself, typed `string`, `integer`, `number` or
 *     `boolean` — whatever the format, which is carried as written, as one
 *     beside the `type` is. An `unknown` takes none: a schema that writes
 *     a `format` and no `type` is `unknown` with no format, as before;
 *   - the `inner` of a `nullable` wrapper, read the same way;
 *   - the one variant of a union of one, which is the schema the document
 *     wrote for that variant;
 *   - each variant of the union a type list is typed as (`typeListUnions`)
 *     that stands for a type whose per-type copy keeps the keyword
 *     (`variantKeepsFormat`), so `{ allOf: [{ type: ['string', 'boolean']
 *     }, { format: 'date-time' }] }` is `string(date-time) | boolean`, as
 *     `format` beside the list is;
 *   - a reference `resolveSchemaPointers` has yet to settle, for a JSON
 *     Pointer `$ref` deeper into a component (#539), which records the
 *     format for that pass (`recordPendingSiteFormat`) as it records the
 *     site's limits, to give the type it settles the site into.
 *
 * Nothing else can carry one: a `model` or `enum` reference, a `literal`,
 * an `array`, a `map`, and the union of a `oneOf`/`anyOf` of several
 * variants, whose variants are schemas of their own — whatever each
 * variant is typed from. A variant that is itself what a type list
 * collapsed or was narrowed to is the type it is, and no variant of this
 * union's list: `{ oneOf: [{ type: ['string', 'boolean'], allOf: [{ type:
 * 'string' }] }, { type: 'integer' }], format: 'uuid' }` is `string |
 * integer`, as it is with `{ type: 'string' }` for its first variant
 * (Greptile, #749: any variant recorded as some list's was taken for one
 * of the union being read, so the `string` took the `uuid`).
 */
function formatless(ref: TypeRef): Array<PrimitiveType | ModelRef> {
  switch (ref.kind) {
    case 'primitive':
      return ref.format === undefined && ref.type !== 'unknown' ? [ref] : [];
    case 'nullable':
      return formatless(ref.inner);
    case 'union':
      if (ref.variants.length === 1) return formatless(ref.variants[0]!);
      if (!typeListUnions.has(ref)) return [];
      return ref.variants.flatMap((variant) => (variantKeepsFormat(variant) ? formatless(variant) : []));
    case 'model':
      return isPendingSchemaRef(ref) && pendingSiteFormatOf(ref) === undefined ? [ref] : [];
    case 'literal':
    case 'array':
    case 'map':
    case 'enum':
      return [];
  }
  return assertNever(ref);
}

/**
 * Whether `ref`, the type built for the very schema that writes a type
 * list, may take the format that schema writes: always when it is the
 * list's union, whose variants are asked one by one (`formatless`), and,
 * where the list collapsed to one variant, when that variant stands for a
 * type whose per-type copy keeps the keyword (`variantKeepsFormat`). The
 * variant is the list's copy of that type, which sheds the list's `format`
 * for a type the keyword does not apply to, so `{ type: ['boolean',
 * 'string'], format: 'date-time', allOf: [{ $ref: Flag }] }` over a boolean
 * `Flag` stays a bare `boolean`, as before. The variant is `ref` itself, or
 * what a nullable wrapper around it holds (`type: [..., 'null']`, OAS 3.0
 * `nullable: true`). Asked at the list's own schema alone: read through
 * anything else — a `$ref` to it, a member, a wrapper — the same variant is
 * a type like any other, and `{ allOf: [<that schema>, { format: 'x' }] }`
 * is `boolean(x)`, as `{ allOf: [{ type: 'boolean' }, { format: 'x' }] }`
 * is.
 */
function collapsedVariantKeepsFormat(ref: TypeRef): boolean {
  let variant = ref;
  while (!listedVariantTypes.has(variant) && variant.kind === 'nullable') variant = variant.inner;
  return variantKeepsFormat(variant);
}

/**
 * Whether `variant`, a variant of a type list — of its union, or the one
 * it collapsed to — stands for a type whose per-type copy keeps `format`
 * (`listedVariantTypes`; `TYPE_FAMILY_KEYWORDS`: `string`, `integer`,
 * `number`). The `boolean` copy of `{ type: ['string', 'boolean'], format:
 * 'date-time' }` sheds the format (`typeListCopy`), so the `boolean`
 * variant takes none the list writes elsewhere either. Asked only of a
 * type the caller knows to be a variant of the list it reads
 * (`formatless`): the record alone says a type was some list's variant,
 * never whose.
 */
function variantKeepsFormat(variant: TypeRef): boolean {
  const types = listedVariantTypes.get(variant);
  return types === undefined || types.some((type) => (TYPE_FAMILY_KEYWORDS[type] ?? []).includes('format'));
}

/** Give `node` (`formatless`) `format`: a primitive carries it, before its limits as the type builder writes the two; a pending reference records it for the settle. */
function giveFormat(node: PrimitiveType | ModelRef, format: string): void {
  if (node.kind === 'model') {
    recordPendingSiteFormat(node, format);
    return;
  }
  const { constraints } = node;
  delete node.constraints;
  node.format = format;
  if (constraints) node.constraints = constraints;
}

/**
 * Take the limits off `ref` and return them: what `withTypeConstraints`
 * attached, from the node it attaches them to — the `primitive`,
 * `literal`, `array`, `map` or `union` itself, the `inner` of a `nullable`
 * wrapper, or the record a reference `resolveSchemaPointers` has yet to
 * settle keeps for its site (`recordPendingSiteLimits`). A `model` or
 * `enum` reference carries none. `withTypeConstraints(ref, taken)` puts
 * them back. The limits of what the type nests — an array's items, a map's
 * values, a union's variants — are those schemas' own and stay.
 *
 * Read where a type is built for a site whose limits belong on another
 * node: a variant of a type list, the same schema read as one of its
 * types, whose limits are the union's (`typeListVariants`; #711).
 */
function takeTypeConstraints(ref: TypeRef): Constraints | undefined {
  switch (ref.kind) {
    case 'primitive':
    case 'literal':
    case 'array':
    case 'map':
    case 'union': {
      const { constraints } = ref;
      delete ref.constraints;
      return constraints;
    }
    case 'nullable':
      return takeTypeConstraints(ref.inner);
    case 'model': {
      if (!isPendingSchemaRef(ref)) return undefined;
      const limits = pendingSiteLimitsOf(ref);
      recordPendingSiteLimits(ref, undefined);
      return limits;
    }
    case 'enum':
      return undefined;
  }
  return assertNever(ref);
}

/**
 * `{ deprecated: true }` when `schema` says so, `{}` otherwise — spread into
 * a Model or Enum so the key stays absent rather than present-but-false. Read
 * the way `Field.deprecated` is: only the schema's own top-level keyword, and
 * only the literal `true` — `deprecated: "yes"` is not a declaration, as it
 * is not on a field, parameter, operation or header.
 */
export function deprecatedEntry(schema: SchemaObject): { deprecated?: boolean } {
  return schema.deprecated === true ? { deprecated: true } : {};
}

/**
 * The declaration each copy a reader spreads from one stands for: a
 * nullable wrapper stripped (`unwrapNullableSchema`; the type builder's own
 * strips in `buildTypeRef`), a type list read one type at a time
 * (`buildTypeRef`, `inlineVariantTypeRef`), sibling properties folded into a composition
 * (`foldSiblingProperties`), a wrapper's documentation, `deprecated` or
 * limits carried onto the branch or member it collapses to
 * (`withWrapperDocs`, `withWrapperDeprecation`, `unwrapNullableField`,
 * `unwrappedAllOfMember`). A reader that must know whether two schemas are
 * one declaration — the guard on a merge already being built
 * (`materializingMergedAllOf`, `mintingMergedAllOf`; workos/oagen#566) —
 * compares what `sourceDeclaration` resolves each to, so the extractor and
 * the type builder meet the same key whichever wrapper each strips and
 * however many copies a strip makes. Keyed by the copies, which no reader
 * shares, so a document's own object and a conjunction
 * `combineDeclarations` memoizes — the declarations themselves — are never
 * entries and resolve to themselves.
 */
const derivedFrom = new WeakMap<SchemaObject, SchemaObject>();

/**
 * `copy`, recorded as standing for the declaration `source` stands for
 * (`sourceDeclaration`; see `derivedFrom`): the one call a reader makes
 * where it spreads a schema into a copy, so the copy is read as that
 * declaration wherever identity decides. Nothing is recorded when `copy`
 * is `source` itself, or is no Schema Object (`isSchemaObject`), which
 * only stands for itself and cannot key the record.
 */
export function derivedCopy(copy: SchemaObject, source: SchemaObject): SchemaObject {
  if (copy !== source && isSchemaObject(copy)) derivedFrom.set(copy, sourceDeclaration(source));
  return copy;
}

/**
 * The declaration `schema` stands for: the one it was spread from, through
 * every recorded copy (`derivedCopy`), else `schema` itself — a document's
 * own object, a conjunction `combineDeclarations` built, or a copy no
 * reader recorded. The key every reader that guards by identity compares
 * (`materializingMergedAllOf`, `mintingMergedAllOf`): a transform that
 * memoizes its copy per declaration composes with it, since one memoized
 * copy is itself a stable key, and one that records its copy resolves to
 * the declaration.
 */
export function sourceDeclaration(schema: SchemaObject): SchemaObject {
  return derivedFrom.get(schema) ?? schema;
}

/**
 * Strip the nullable wrappers `schemaToTypeRef` unwraps before it names
 * anything — the OAS 3.1 `type: [X, 'null']` array, the OAS 3.0
 * `nullable: true` flag, and a `oneOf`/`anyOf` with a single non-null
 * variant (`nullableUnionBranch`: not one read as an enum, which the type
 * builder decides first and builds from the union itself) — so extraction
 * dispatches on the same shape the TypeRef was built from. The unwrap keeps
 * `contextName`/`parentModelName` semantics intact: `schemaToTypeRef`
 * passes both through each of these wrappers unchanged.
 *
 * `carry` is applied at each union level, to the branch with the wrapper
 * it collapses from, before the branch is unwrapped in turn — so a caller
 * that builds a model from the result (`unwrapNullableField`) composes the
 * wrappers' documentation outermost-first through every level
 * (`withWrapperDocs`). The default keeps the branch as written, which is
 * what every site that only dispatches on the unwrapped shape needs. The
 * type-array and `nullable: true` forms unwrap by spreading, so every
 * keyword of theirs survives without it. Every copy made here stands for
 * the schema it was spread from (`derivedCopy`), so a reader that guards by
 * identity reads it as that declaration (`sourceDeclaration`).
 *
 * A value that is no Schema Object (`isSchemaObject`: a JSON Schema
 * boolean, `metadata: true`) writes no wrapper and is returned as it
 * stands, as it folds nothing (`foldSiblingProperties`; #728).
 */
export function unwrapNullableSchema(
  schema: SchemaObject,
  carry: (branch: SchemaObject, wrapper: SchemaObject) => SchemaObject = (branch) => branch,
): SchemaObject {
  if (schema.$ref) return schema;
  // `properties` beside a typing composition are folded into it before any
  // wrapper is stripped (`foldSiblingProperties`), so a nullable union
  // written beside them collapses onto a variant that already carries them,
  // and every site dispatches on the one shape `schemaToTypeRef` typed.
  const folded = foldSiblingProperties(schema);
  if (Array.isArray(folded.type)) {
    const nonNullTypes = folded.type.filter((t) => t !== 'null');
    if (nonNullTypes.length !== 1) return folded;
    return unwrapNullableSchema(derivedCopy({ ...folded, type: nonNullTypes[0], nullable: false }, folded), carry);
  }
  if (folded.nullable && folded.type) {
    return unwrapNullableSchema(derivedCopy({ ...folded, nullable: false }, folded), carry);
  }
  // A nullable union collapses onto its one non-null variant — decided by
  // `nullableUnionBranch`, the same definition `collapsedNullableBranch`
  // checks, so the check and the unwrap cannot disagree.
  const branch = nullableUnionBranch(folded);
  return branch ? unwrapNullableSchema(carry(branch, folded), carry) : folded;
}

/**
 * Whether OAS 3.0 `nullable: true` stands for a `null` variant of the
 * schema's `oneOf`/`anyOf`: the flag is written beside a union that types
 * the schema (`unionTypesSchema`) and no `type` is. An OAS 3.0 document
 * has no `null` type, so the flag is how it
 * says what a 3.1 document says with `{ type: 'null' }` among the
 * variants, and the two are read alike: `{ oneOf: [{ type: 'string' }, {
 * type: 'integer' }], nullable: true }` as `{ oneOf: [{ type: 'string' },
 * { type: 'integer' }, { type: 'null' }] }` is, and `{ oneOf: [{ type:
 * 'string', enum: ['cat', 'dog'] }], nullable: true }` as the nullable
 * wrapper around its one variant. The one test of every reader that asks
 * whether a union has a `null` variant beyond the ones written: the type
 * builder (`buildTypeRef`), the wrapper every reader collapses
 * (`nullableAxisBranch`), the union folded into an `allOf` as a member
 * (`besideUnionMembers`), the request body's and the wrapped resource's
 * own readers (`typePickedRequestBody`, `flattenDiscriminatedUnionBody`,
 * `extractWrappedResource`), the readers that combine a property's
 * declarations (`unionOfDeclarations`, `conjoinTypedDeclarations`) and
 * the pointer walk (`resolveSchemaPointers`) — as a component's union was
 * already read (`isNullableUnionSchema`, `flaggedNullableUnionBranch`).
 * #677: inline, the flag was read only beside a `type`, so `{ oneOf:
 * [...], nullable: true }` on a field, a parameter or a body was a
 * non-nullable union where a `$ref` to the same schema as a component was
 * nullable, and `oagen diff` from the 3.0.3 document to the 3.1.0 one
 * exited 2. Beside a `type` this is false and the flag is read as it was:
 * with the `type` (`type: 'object', nullable: true` is `type: ['object',
 * 'null']`, the schema nullable and an inline union the one it is without
 * the flag), and on an enum component by `flaggedNullableUnionBranch`.
 * With neither a `type` nor a union beside it — beside an `allOf`, say,
 * or beside a `oneOf`/`anyOf` of bare limits, which types nothing and
 * leaves the schema to its own keywords (`{ properties: { a }, anyOf: [{
 * required: ['a'] }, { maxProperties: 1 }], nullable: true }` is the
 * object) — the flag declares nothing. The document's version is not
 * asked, as it is not for the flag beside a `type`.
 */
export function unionFlaggedNullable(schema: SchemaObject): boolean {
  if (schema.nullable !== true || schema.type !== undefined) return false;
  return [schema.oneOf, schema.anyOf].some((variants) => variants !== undefined && unionTypesSchema(variants));
}

/**
 * The one variant a nullable `oneOf`/`anyOf` wrapper collapses to: what is
 * left once every `null` variant (`isNullSchema` — `{ type: 'null' }`,
 * `{ const: null }` or `{ enum: [null] }`, however many) is discarded, when
 * at least one was — or OAS 3.0 `nullable: true` stands for one
 * (`unionFlaggedNullable`: `{ oneOf: [{ $ref: Pet }], nullable: true }`) —
 * and exactly one variant remains. The single definition of
 * a nullable union wrapper on the model side, shared by `unwrapNullableSchema`
 * and `collapsedNullableBranch`. `undefined` otherwise: no union, a union
 * under an `allOf` that types the schema (which `schemaToTypeRef` gives
 * precedence; one that only annotates or limits it is part of the wrapper,
 * `nullableAxisBranch`), no `null` variant and no flag in its place, more
 * than one non-null variant, or a union of consts read as an
 * enum (`inlineEnumSpelling`) — here, one string const beside `null` and an
 * `enum:` list that makes it one. The type builder decides that enum before
 * it collapses a nullable union, so such a union is no wrapper: the enum is
 * built from the union itself, nullable or not, and the variant documents
 * that one value, not the schema (workos/oagen#535: collapsed to the lone
 * const, a request body's text reader gave the member's text to the body).
 * Reads the one keyword the schema writes, `oneOf` first; the readers of
 * a composed schema's members decide a member that writes both per axis
 * (`nullableAxisBranch`), and a schema composed of the `oneOf` and the
 * `anyOf` it writes together (`besideUnionsCompose`) is no wrapper at all:
 * it is the `allOf` of the two, each axis a member's (#680: `{ oneOf: [{
 * $ref: Pet }, { type: 'null' }], anyOf: [{ $ref: Owner }, { $ref: Shelter
 * }] }` collapsed to `nullable<Pet>`, the `anyOf` unread, and a `$ref` to
 * it as a component was nullable by its `oneOf` alone). Exported for the
 * response path, which wraps an array it builds itself in `nullable`
 * exactly when `schemaToTypeRef` would (`nullableIf`).
 */
export function nullableUnionBranch(schema: SchemaObject): SchemaObject | undefined {
  if (besideUnionsCompose(schema)) return undefined;
  const variants = schema.oneOf ?? schema.anyOf;
  return variants ? nullableAxisBranch(schema, variants) : undefined;
}

/**
 * The one variant one union axis of `schema` — a `oneOf` or `anyOf` list
 * it carries (`unionAxesOf`) — collapses to when that axis is a nullable
 * wrapper: `nullableUnionBranch`'s definition, applied to the axis alone,
 * so a member that writes both keywords has each decided on its own. The
 * readers of a composed schema's members read every axis through it
 * (`mergeAllOfMembers`, `readComponentAllOfMember`, `declareVariant`,
 * `collectProperties`, `declaresInlineProperties`), so a member `{ oneOf:
 * [{ a }, { type: 'null' }], anyOf: [{ b }, { c }] }` is `a` read as one
 * more member and `b`, `c` flattened — exactly as the two keywords written
 * as two members are read, and as the union beside the `allOf` folds them
 * (#398 review: the member was read through `nullableUnionBranch`, which
 * reads one keyword, so the `oneOf`'s wrapper collapsed and the `anyOf`
 * was never read: `NewPet { name, a }` as one member, `{ name, a, b, c }`
 * as two). `undefined` for an axis under an `allOf` that types the schema
 * (`allOfTypesSchema`; one whose members only annotate or limit it is
 * part of the wrapper, #613), with no `null` variant, with more than one
 * non-null variant, or read as an enum — the enum spelling decided on the
 * axis alone (`axisAlone`) when the schema writes both keywords. OAS 3.0
 * `nullable: true` beside the union counts as a `null` variant of each
 * axis the schema writes (`unionFlaggedNullable`; #677), as the same
 * `null` variant written on each would.
 */
export function nullableAxisBranch(schema: SchemaObject, variants: readonly SchemaObject[]): SchemaObject | undefined {
  // An `allOf` that types the schema takes precedence over the union beside
  // it (`classifyInlineSchema`), which folds in as a member
  // (`foldSiblingUnions`); one whose members only annotate or limit the
  // schema is part of the wrapper, and the axis collapses as it does with
  // no `allOf` at all (#613: any `allOf` kept `{ allOf: [{ description }],
  // oneOf: [{ $ref: Pet }, { type: 'null' }] }` from collapsing, so as a
  // member of a composed model `Pet` was flattened as a branch, and as a
  // component wrapping a `$ref` to an array component it was a union of
  // one, where the description beside the `oneOf` gave `Pet`
  // always-applying and an alias of the array). The branch keeps the
  // wrapper's own keys, as it did: the members' are not carried onto it.
  if (schema.allOf && allOfTypesSchema(schema.allOf, schema)) return undefined;
  const nonNull = variants.filter((v) => !isNullSchema(v));
  if (nonNull.length !== 1) return undefined;
  if (nonNull.length === variants.length && !unionFlaggedNullable(schema)) return undefined;
  return inlineEnumSpelling(axisAlone(schema, variants))?.spelling === 'const-union' ? undefined : nonNull[0];
}

/** `schema` carrying `variants` as its one union, for a decision made per axis (`nullableAxisBranch`); `schema` itself when it writes one keyword. */
function axisAlone(schema: SchemaObject, variants: readonly SchemaObject[]): SchemaObject {
  if (!schema.oneOf || !schema.anyOf) return schema;
  const { oneOf: _oneOf, anyOf: _anyOf, ...rest } = schema;
  return variants === schema.oneOf ? { ...rest, oneOf: schema.oneOf } : { ...rest, anyOf: schema.anyOf };
}

/**
 * The one variant of a single-member `oneOf`/`anyOf` — a union of exactly
 * one variant, and that one not `null` — which the type builder keeps as a
 * union of one variant but types by the wrapper rule, the union's
 * documentation carried onto it (`withWrapperDocs`, in `schemaToTypeRef`'s
 * union branch; workos/oagen#445). `undefined` otherwise: no union that
 * types the schema (`classifyInlineSchema` — none, one under an `allOf`,
 * which takes precedence, or one of bare limits), a `null` variant (a
 * nullable wrapper, `nullableUnionBranch`), several variants, or a `oneOf`
 * of consts read as an enum (`inlineEnumSpelling`), which is the schema
 * that declares the members and so keeps its own text. Decided on a schema
 * whose nullable wrappers are removed, as `schemaToTypeRef` decides it —
 * the OAS 3.0 one among them, `nullable: true` beside a union of one
 * variant (`unionFlaggedNullable`), which `unwrapNullableSchema` collapses
 * before this is asked. The
 * one definition for the readers that follow the type builder without
 * typing (`unwrapCollapsedWrappers`).
 */
function loneUnionVariant(schema: SchemaObject): SchemaObject | undefined {
  if (classifyInlineSchema(schema) !== 'union' || inlineEnumSpelling(schema)?.spelling === 'const-union') {
    return undefined;
  }
  const variants = schema.oneOf ?? schema.anyOf ?? [];
  return variants.length === 1 && !isNullSchema(variants[0]) ? variants[0] : undefined;
}

/**
 * The array schema `schema` is, once a nullable wrapper of any spelling is
 * removed — an OAS 3.1 type list naming `null` (`type: ['array', 'null']`),
 * OAS 3.0 `nullable: true`, or a `oneOf`/`anyOf` with one non-null variant,
 * written with or without `items` beside it — and an `allOf` read as one
 * member (`allOfReadAsMember`: `allOf: [{ type: 'array', items }]`), the two
 * however they alternate, and `undefined` when it is not an array:
 * `unwrapNullableSchema`, the one definition the model side unwraps by, then
 * `isArraySchema`, the one test every site makes. So a list envelope's data
 * array, an array response body and an `allOf`-merged array property are
 * arrays here whatever wrapper they wear, as `schemaToTypeRef` types them
 * `nullable<array<…>>`. A `$ref` is a reference and is not looked through
 * (`namedArraySchemaOf` looks, for the one reader that conjoins two
 * declarations of a property): a `$ref` to an array component is typed as
 * the array the component declares by `schemaToTypeRef` itself, with the
 * items the component pass built (`isArrayComponentRef` says whether a
 * property is one), a pointer
 * deeper into a component is settled to the array the schema it lands on
 * is typed as (`isArrayPointerRef` says whether a property is one; #609),
 * and the explicit `dataPath` walk (`resolveBareSchema`) is the one place
 * any other reference is followed.
 */
export function arraySchemaOf(schema: SchemaObject): SchemaObject | undefined {
  const bare = unwrapNullableSchema(schema);
  if (isArraySchema(bare)) return bare;
  const member = allOfReadAsMember(bare);
  return member && arraySchemaOf(member);
}

/**
 * The array schema `schema` names, where `arraySchemaOf` stops at a `$ref`:
 * the array the schema its `$ref` leads to is — an array component (`{
 * $ref: Tags }` over `Tags: { type: 'array', items: { $ref: Tag } }`), an
 * alias of one at every hop of a chain, or the schema a JSON Pointer
 * deeper into a component lands on (`componentSchemaOf`) — read through
 * the wrappers `arraySchemaOf` reads through, on the declaration and on
 * each schema on the way: a nullable wrapper of any spelling
 * (`unwrapNullableSchema`) and an `allOf` read as one member
 * (`allOfReadAsMember`), so `{ anyOf: [{ $ref: Tags }, { type: 'null' }]
 * }` and `{ allOf: [{ $ref: Tags }] }` name what `{ $ref: Tags }` names.
 * The array is one that declares `items`, as an array component is
 * (`isArrayComponentSchema`): a component handed in as `{ type: 'array' }`
 * is none. A document gives no such component since workos/oagen#866:
 * `parseSpec` writes `items: {}` into it first (`arraysWithItems`), and it
 * is an array component. `undefined` for an array written in place, which
 * `arraySchemaOf` answers for, and for a `$ref` that leads to no such
 * array: one to a component whose type list names another type beside
 * `array`, which is a union (#730), to any other component, to nothing,
 * or back to a schema already read; and for an array that is met again
 * under its own items (`returnsToItself`), which has no end to write in
 * the `$ref`'s place.
 *
 * Read from the document alone, never from the array components' plans
 * (`isArrayComponentRef`), which are decided after the first declarations
 * are combined: the one reader that asks, the conjunction of two arrays
 * declared for one property (`conjoinTypedDeclarations`; workos/oagen#768),
 * keeps what it combines per document. A schema on the way that a reader
 * could not read as written (`isReadableSchema`) names nothing.
 */
export function namedArraySchemaOf(schema: SchemaObject): SchemaObject | undefined {
  const named = arrayNamedBy(schema);
  return named === undefined || returnsToItself(named) ? undefined : named;
}

/** An unevaluatedItems rule left as a constraint still declares an array tail. */
function hasItemRule(schema: SchemaObject | undefined): boolean {
  return schema?.items !== undefined || schema?.unevaluatedItems !== undefined;
}

/** The array `schema` names through a `$ref` (`namedArraySchemaOf`), whatever its items lead to. */
function arrayNamedBy(schema: SchemaObject): SchemaObject | undefined {
  const seen = new Set<SchemaObject>();
  const read = (s: unknown, named: boolean): SchemaObject | undefined => {
    if (!isSchemaObject(s) || seen.has(s) || !isReadableSchema(s)) return undefined;
    seen.add(s);
    const bare = unwrapNullableSchema(s);
    if (bare.$ref !== undefined) return read(componentSchemaOf(bare.$ref), true);
    if (isArraySchema(bare)) return named && hasItemRule(bare) ? bare : undefined;
    return read(allOfReadAsMember(bare), named);
  };
  return read(schema, false);
}

/**
 * Whether `array`, a named array (`arrayNamedBy`), is met again under its
 * own items: wherever the conjunction of two declarations of a property
 * goes down (`combineDeclarations`) — the items of an array, written in
 * place or named in turn; the properties of an object written in place;
 * a map's values; the members and variants a schema writes — and no
 * further: a `$ref` to anything but an array is a reference there, never
 * opened, so a component that comes back to the array through a model
 * (`Teams: { type: 'array', items: { $ref: Team } }` over a `Team` whose
 * `owner` has `teams: { $ref: Teams }`) does not return to itself here.
 *
 * `Tree: { type: 'array', items: { $ref: Tree } }` does, and so do two
 * components that are each an array of the other, one whose items are an
 * array of itself written in place, and one that holds itself in a
 * property of its items (`Tree: { type: 'array', items: { properties: {
 * children: { $ref: Tree }, name } } }`) or in the values of a map. Such
 * an array has no end: the array written in the `$ref`'s place holds the
 * `$ref` again, and its conjunction with an array that goes round the
 * same way is a schema that names itself, which the parser has no place
 * to write (no component is minted for a conjunction). So it names no
 * array to conjoin (`namedArraySchemaOf`), and a pair that declares one
 * keeps the first, as every pair that named its array did
 * (workos/oagen#768). Decided from the array alone, never from what it is
 * being conjoined with or from what was conjoined before, so the same two
 * declarations combine alike wherever they meet (Greptile, #784 review:
 * the `$ref` was followed whatever its array held, and two `$ref`s to
 * arrays that each hold themselves conjoined their items without end,
 * failing a parse that had kept the first with `Maximum call stack size
 * exceeded`). Each array is told by the declaration it stands for
 * (`sourceDeclaration`), since a nullable array is unwrapped into a copy.
 */
function returnsToItself(array: SchemaObject): boolean {
  const start = sourceDeclaration(array);
  const seen = new Set<SchemaObject>();
  const unread: unknown[] = [array.items, ...tuplePrefix(array)];
  while (unread.length > 0) {
    const schema = unread.pop();
    if (!isSchemaObject(schema) || seen.has(schema)) continue;
    seen.add(schema);
    const held = arraySchemaOf(schema) ?? arrayNamedBy(schema);
    if (held !== undefined) {
      if (sourceDeclaration(held) === start) return true;
      unread.push(held.items, ...tuplePrefix(held));
      continue;
    }
    if (schema.$ref !== undefined) continue;
    const written = schema as Record<string, unknown>;
    for (const keyword of SCHEMA_LIST_KEYWORDS) {
      const members = written[keyword];
      if (Array.isArray(members)) unread.push(...members);
    }
    for (const keyword of SCHEMA_MAP_KEYWORDS) {
      const named = written[keyword];
      if (isSchemaObject(named)) unread.push(...Object.values(named));
    }
    for (const keyword of SCHEMA_KEYWORDS) unread.push(written[keyword]);
  }
  return false;
}

/**
 * The map schema `schema` is typed as, once a nullable wrapper of any
 * spelling is removed — an OAS 3.1 type list naming `null` (`type:
 * ['object', 'null']`), OAS 3.0 `nullable: true`, or a `oneOf`/`anyOf` with
 * one non-null variant — and an `allOf` read as one member
 * (`allOfReadAsMember`: `allOf: [{ type: 'object', additionalProperties
 * }]`), the two however they alternate, and `undefined` when it is no map:
 * `unwrapNullableSchema`, the one definition the model side unwraps by,
 * then the one classification the type builder types a map by
 * (`classifyInlineSchema`: `'map'`, a `type: 'object'` that declares no
 * `properties` and that no composition, `const`, `enum` or `items` types
 * first). The schema returned is the one `mapValueSchema` reads the values
 * of. So this answers for exactly the schemas `schemaToTypeRef` types by
 * its map branch, under `nullable` or not, as `arraySchemaOf` answers for
 * arrays: an `additionalProperties` or `patternProperties` written with no
 * `type: 'object'` beside it is no map (it is typed `unknown`), nor is an
 * object that declares `properties`, with `additionalProperties` beside
 * them or not (a model), nor a type list naming another type beside
 * `object` (a union), nor a `const` or one-value `enum` that pins an
 * object, which is typed by the value it pins (`constTypeRef`: a map of
 * `unknown`) whatever the schema declares beside it. A `$ref` is a
 * reference and is not looked through: a `$ref` to a map component is the
 * model the component is.
 */
export function mapSchemaOf(schema: SchemaObject): SchemaObject | undefined {
  const bare = unwrapNullableSchema(schema);
  if (bare.type === 'object' && classifyInlineSchema(bare) === 'map') return bare;
  const member = allOfReadAsMember(bare);
  return member && mapSchemaOf(member);
}

/**
 * The member `schemaToTypeRef` types an `allOf` as (`readInlineAllOf`): a
 * lone member with nothing added to it, or the one typing member beside
 * members that only annotate or limit it (`'unwrapped'`; #555), read as
 * the schema itself with the wrapper's limits, flag and documentation
 * (`unwrappedAllOfMember`), or the first `$ref` member of a plain reference
 * (`'reference'`; `allOfReferenceMember`, which finds it inside a bare
 * `allOf` spliced open, #675). `undefined` for any other schema: no `allOf` that types
 * it (`classifyInlineSchema`), or one merged into a model — the merge a
 * `oneOf` and an `anyOf` written together compose included, read before
 * the fold or after it (`besideUnionsCompose`). Read on a schema
 * whose nullable wrappers are removed and sibling `properties` folded in
 * (`unwrapNullableSchema`), as `schemaToTypeRef` reads it.
 */
export function allOfReadAsMember(schema: SchemaObject): SchemaObject | undefined {
  if (!schema.allOf || classifyInlineSchema(schema) !== 'allOf' || besideUnionsCompose(schema)) return undefined;
  const reading = readInlineAllOf(schema.allOf, schema);
  if (reading === 'unwrapped') return unwrappedAllOfMember(schema);
  return reading === 'reference' ? allOfReferenceMember(schema) : undefined;
}

/**
 * Whether a keyword that the type builder reads before `properties` types
 * `schema`: a `const`, an `enum`, or `items` with `type: 'array'` or no
 * `type` (`classifyInlineSchema`: `'const'`, `'enum'`, `'array'`). Such a
 * schema is the literal, the enum or the array, and its `properties` give
 * it no field. `{ properties: { note }, enum: ['x', 'y'] }` is the enum of
 * `x` and `y`, and `{ properties: { note }, items }` is an array. The test
 * looks through each wrapper that the type builder removes first, as
 * `arraySchemaOf` and `mapSchemaOf` do: a nullable wrapper of each spelling
 * (`unwrapNullableSchema`), and an `allOf` that the type builder reads as
 * one member (`allOfReadAsMember`). A composition that types the schema
 * comes before the three keywords. So `{ properties, enum, oneOf: [...] }`
 * is the union, and the result is `false`.
 *
 * An `enum` that is not a list (`enum: 'x'`) is a mistake of the document.
 * The type builder cannot read it, and stops the parse. So such a keyword
 * types nothing here, and a body that writes it keeps the reading of its
 * `properties`, as before.
 *
 * This is the one test for each reader that reads a schema by its
 * `properties` and does not ask the type builder. Those readers are the
 * object of a request body and of the branch of its nullable wrapper
 * (`typeRequestBodySchema`), the names that a request body owns
 * (`collectBodyPropertyNames`), the object of a response body
 * (`directResourceReading`), a list envelope (`detectListEnvelope`), a
 * single-resource wrapper (`isSingleResourceWrapper`), and the branch of
 * the nullable wrapper of a component field (`extractNestedSchema`).
 * Before, each of them read `properties` first. Then such a schema was an
 * object as `requestBody` and as the primary response body. It was the
 * enum, the literal or the array at each other site: a field, a
 * parameter, a header, a webhook payload, a component, a response body of
 * another media type.
 */
export function typedBeforeProperties(schema: SchemaObject): boolean {
  const bare = unwrapNullableSchema(schema);
  const kind = classifyInlineSchema(bare);
  if (kind === 'const' || kind === 'array' || (kind === 'enum' && Array.isArray(bare.enum))) return true;
  const member = allOfReadAsMember(bare);
  return member !== undefined && typedBeforeProperties(member);
}

/**
 * `schema` with every wrapper the type builder collapses stripped — a
 * nullable wrapper of any spelling (`unwrapNullableSchema`) and a
 * single-member `allOf` read as its member (`unwrappedAllOfMember`) — and
 * every single-member `oneOf`/`anyOf` it keeps as a union of one variant
 * but types by the same rule (`loneUnionVariant`), however they nest — each
 * level's documentation carried onto what it unwraps to, outermost first
 * (`withWrapperDocs`). So its `description` is the text the enum lifted
 * from the branch takes: the outermost wrapper's with content, else the
 * next, else the branch's own — and the text the model built from it takes,
 * except under a single-member `oneOf`/`anyOf`, whose object variant's
 * model keeps the variant's own (workos/oagen#445). A `$ref` is never
 * followed, and a `$ref` member of an `allOf` is a reference rather than a
 * branch, so the wrapper's own text stands. A `oneOf`/`anyOf` of consts
 * read as an enum is the schema that declares the members, so it is where
 * the unwrap stops, nullable or not — `{ enum: ['draft', null], anyOf:
 * [{ const: 'draft', description }, { type: 'null' }] }` is a nullable enum
 * of `draft`, no wrapper around a lone const (`nullableUnionBranch`), and
 * the variant's text is the member's alone (workos/oagen#535), as a
 * single-member one's is (`loneUnionVariant`). An `allOf` member that
 * declares no type — `allOf: [{ $ref: Pet }, { description }]`, `allOf:
 * [{ type: 'string' }, { description }]` — is part of the wrapper, not a
 * branch (`annotatingAllOfMembers`), so its text is the wrapper's own,
 * after the wrapper's: carried onto the one typing member that is
 * unwrapped, and standing beside a `$ref` member or a merge as the
 * schema's where the schema has none (`allOfWrapperLayer`; #555). Read for
 * a request body's doc text (`requestBodyDescriptionOf`).
 */
export function unwrapCollapsedWrappers(schema: SchemaObject): SchemaObject {
  const bare = unwrapNullableSchema(schema, withWrapperDocs);
  const variant = loneUnionVariant(bare);
  if (variant) return unwrapCollapsedWrappers(withWrapperDocs(variant, bare));
  if (!bare.allOf || classifyInlineSchema(bare) !== 'allOf') return bare;
  if (readInlineAllOf(bare.allOf, bare) !== 'unwrapped') return allOfWrapperLayer(bare);
  return unwrapCollapsedWrappers(unwrappedAllOfMember(bare));
}

/**
 * Whether `schemaToTypeRef` wraps the schema's own type in `nullable`: an OAS
 * 3.1 type list naming `null` (`type: ['array', 'null']`), an OAS 3.0
 * `nullable: true` beside a `type`, a `oneOf`/`anyOf` that collapses to one
 * non-null variant (`nullableUnionBranch`), an `allOf` read as a member
 * that does (`allOfReadAsMember`: `allOf: [{ type: ['array', 'null'] }]`)
 * and that vetoes no `null` (`allOfVetoesNull`: `allOf: [{ type: ['array',
 * 'null'] }, { not: { type: 'null' } }]` is the bare array, #716, and so
 * is `{ type: 'array', allOf: [{ type: ['array', 'null'] }] }`, #785),
 * or an `allOf` merged into one model (`readInlineAllOf`: `'merged'`) whose
 * every member that types it admits `null` (`allOfAdmitsNull`: `allOf: [{
 * $ref: Owner }, { $ref: Tag }]` over two nullable components; #676: a
 * merge declared none, whatever its members admitted) — as is one read as
 * its reference because another `$ref` adds nothing beside it
 * (`holdsReferenceAddingNothing`; #733), which was that merge and declares
 * the `null` it declared. A `$ref` the schema
 * is read as — the schema itself, or the member an `allOf` is read as —
 * is the component's to answer for and not followed here: the reference
 * carries the component's own wrapper (`componentTypeRef`). No keyword
 * beside that `$ref` is a wrapper either. `{ allOf: [{ $ref: Owner, type:
 * ['object', 'null'] }] }` over an `Owner` that admits no `null` declares
 * none, as the type builder types it `Owner`. Follow-up of
 * workos/oagen#798: the `type` list beside the `$ref` member was read as a
 * wrapper (`wrapsOwnType`). So that schema was `Owner | null` as a
 * response body, a `$ref` to a component written so was `nullable`, and
 * the walk to the one value that a declaration pins counted a `null`
 * (`declarationPin`).
 * The one test for the places the response path builds a TypeRef itself —
 * an array, a merged model (`nullableIf`), each reading of an inline body
 * (`withBodyNull`) — which find the array through
 * the same wrappers (`arraySchemaOf`), and for a component whose model
 * carries no wrapper of its own (`isNullableModelComponentEntry`). Whether
 * the conjunction of two declarations of one property admits `null` is
 * not settled by this test: it does when both declarations admit it
 * (`schemaAdmitsNull`), two arrays as two objects and two maps
 * (`conjoinTypedDeclarations`; #770), and the array it writes is then read
 * here by the `type` it carries.
 */
export function declaresNull(schema: SchemaObject): boolean {
  // A `$ref` is the component's to answer for. No keyword beside it wraps the reference.
  if (schema.$ref) return false;
  if (wrapsOwnType(schema)) return true;
  const bare = unwrapNullableSchema(schema);
  const member = allOfReadAsMember(bare);
  if (member === undefined || holdsReferenceAddingNothing(bare)) return mergeDeclaresNull(schema);
  return !allOfVetoesNull(bare) && declaresNull(member);
}

/** Whether the schema is itself a nullable wrapper the type builder strips (`unwrapNullableSchema`): a type list naming `null`, OAS 3.0 `nullable: true` beside a `type`, or a `oneOf`/`anyOf` that collapses to one non-null variant (`nullableUnionBranch`). */
function wrapsOwnType(schema: SchemaObject): boolean {
  return (
    (Array.isArray(schema.type) && schema.type.includes('null')) ||
    (schema.nullable === true && schema.type !== undefined) ||
    nullableUnionBranch(schema) !== undefined
  );
}

/**
 * Whether `schema` is an `allOf` merged into one model that admits `null`
 * for its members' sake alone (`allOfAdmitsNull`): it is no nullable
 * wrapper itself (`wrapsOwnType`), no member is the one it is read as
 * (`allOfReadAsMember`) — or it is read as its reference only because
 * another `$ref` adds nothing beside it (`holdsReferenceAddingNothing`;
 * #733), the merge of the two it was — and every member that types it
 * admits `null`.
 * The part of `declaresNull` that #676 added, asked on its own by the one
 * reader that must tell such a merge from a schema that says `null`
 * itself (`keptAsWritten`).
 */
export function mergeDeclaresNull(schema: SchemaObject): boolean {
  if (wrapsOwnType(schema)) return false;
  const bare = unwrapNullableSchema(schema);
  // No member the `allOf` is read as: one that types the schema is a merge.
  // One read as its reference because another `$ref` adds nothing beside
  // it was a merge of the two, and still admits `null` as one (#733).
  if (bare.allOf === undefined) return false;
  if (allOfReadAsMember(bare) !== undefined && !holdsReferenceAddingNothing(bare)) return false;
  return classifyInlineSchema(bare) === 'allOf' && allOfAdmitsNull(bare);
}

/**
 * What a schema says of `null`, as the vote it casts as a member of an
 * `allOf` (`nullVote`): it admits `null`, it rejects it — by what it says
 * an instance is, or by a `not` that vetoes `null` (`vetoesNull`; #716) —
 * or it abstains: it says nothing of what an instance is and vetoes no
 * `null`, so it only annotates or limits the schema it is a member of and
 * has no vote.
 */
export type NullVote = 'admits' | 'rejects' | 'abstains';

/**
 * Whether a schema admits `null`, as the type builder types it
 * (`nullVote`: `'admits'`) — the one reading every reader settles an
 * `allOf`'s `null` by: an `allOf` merged into one model (`allOfAdmitsNull`,
 * for the type builder, `declaresNull` and a component's model alike) and
 * each declaration two `allOf` members give one property
 * (`conjoinTypedDeclarations`), so the property written by hand as the
 * `allOf` of both and the one the parser conjoins from two members admit
 * `null` alike (#676). A schema that rejects `null` and one that says
 * nothing of it (`'abstains'`) both admit none; a reader that must tell
 * the two apart asks `nullVote`.
 *
 * A `$ref` admits what the schema it names admits. In an OAS 3.1 document
 * a `type` beside the `$ref` that names no `null` rejects it, as beside
 * `allOf: [{ $ref }]` (`referenceSiblingsRejectNull`; #785 review). An OAS
 * 3.0 document ignores the keywords beside a `$ref`.
 */
export function schemaAdmitsNull(schema: SchemaObject, path: Set<SchemaObject> = new Set()): boolean {
  return nullVote(schema, path) === 'admits';
}

/**
 * What a schema says of `null`, as the type builder types it: the vote it
 * casts as a member of an `allOf` (`allOfNullVote`), and the one reading
 * of "does this schema say what an instance is" every reader of an
 * `allOf`'s `null` asks.
 *
 * A `$ref` says what the schema it names says (`componentSchemaOf`: a
 * component, or the schema a pointer into one lands on), read by this
 * same rule at every hop of a chain of aliases, and nothing the keywords
 * beside it say: the type builder gives a `$ref` precedence over every
 * sibling, so `{ $ref: Plain, type: ['object', 'null'] }` over a `Plain`
 * that admits none rejects `null`. One word beside a `$ref` counts, in an
 * OAS 3.1 document only: a `type` there that names no `null` rejects
 * `null`, as the same `type` beside `allOf: [{ $ref }]` does
 * (`referenceSiblingsRejectNull`; #785 review). So `{ $ref: Owner, type:
 * 'object' }` over a nullable `Owner` rejects `null` there. In an OAS 3.0
 * document the keywords beside a Reference Object are not read, and the
 * same schema admits `null`. So a `$ref` to a component that says
 * nothing of what an instance is — `Described: { description: 'Any
 * owner.' }`, `{ required: ['name'] }`, `{ minProperties: 1 }`, `{}`, an
 * alias of one (`{ $ref: Described }`, `{ allOf: [{ $ref: Described }] }`)
 * — abstains, as the same keywords written in its place do and as the type
 * builder types the `$ref` alone (`unknown`), and `{ allOf: [{ $ref: Owner
 * }, { $ref: Tag }, { $ref: Described }] }` over two nullable components
 * admits `null` (#715: any `$ref` had a vote, and one to such a component
 * rejected `null`, since the component writes none, so the `allOf` was the
 * bare model where `{ description: 'Any owner.' }` written inline left it
 * nullable). A `$ref` no schema answers is the reference the type builder
 * types it as, a model that admits none, and rejects `null`.
 *
 * A member that is no Schema Object abstains (`isSchemaObject`): a JSON
 * Schema boolean — `true`, which admits every instance as `{}` does, and
 * `false`, which the readers of an `allOf` read as they read `true`, a
 * member that gives the merged model no field and no limit, the parser
 * having no type for a schema that admits nothing — and anything else a
 * document writes where a schema goes (`null`, a number, a string, a
 * list). So does a `$ref` to a component that is one (`Anything: true`).
 * It is answered before anything is asked of it or remembered for it: it
 * has no keyword to read, and only an object can key the memo (#715
 * review: every member reached the memo, so `{ allOf: [{ $ref: Owner }, {
 * $ref: Tag }, true] }` failed the parse where the readers before, which
 * asked who votes first, read it as nullable).
 *
 * Any other schema admits `null` when it writes it (`writesNull`): a type
 * list naming `null`, OAS 3.0 `nullable: true` beside a `type`, a schema
 * of nothing but `null` (`isNullSchema`), a `const` of `null`, an `enum:`
 * list naming it, or a `oneOf`/`anyOf` with a `null` variant or the flag
 * that stands for one (`unionFlaggedNullable`), whatever else the union
 * holds — and whatever the schema composes: `{ type: ['object', 'null'],
 * allOf: [{ $ref: A }] }` over an `A` that admits none admits `null`, the
 * schema's own word, as the type builder types it `nullable<A>` and as the
 * same `type` beside a merge wraps the merge. JSON Schema, applying `A` as
 * well, would reject `null` there; the parser has always read a nullable
 * `type` beside an `allOf` as the nullable wrapper around what the `allOf`
 * describes, and two such wrappers conjoin to the same `type` beside both
 * members (`{ type: ['object', 'null'], allOf: [{ $ref: A }, { $ref: B }]
 * }`), which is nullable by that reading. Else it says what its `type`,
 * its `not` and its `allOf` say (`allOfNullVote`): a `type` of its own
 * that names no `null` rejects it, whatever the schema composes — `{ type:
 * 'object', allOf: [{ $ref: Owner }] }` over a nullable `Owner` admits
 * none, and the type builder types it `Owner` (`rejectsNullItself`; #785:
 * it typed it `nullable<Owner>`) — and so does a `not` of its own whose
 * subschema admits `null`
 * (`vetoesNull`: `{ not: { type: 'null' } }`, written as a member of an
 * `allOf` or beside one; #716: a `not` was not read, so the member had no
 * vote and `{ allOf: [{ $ref: Owner }, { $ref: Tag }, { not: { type:
 * 'null' } }] }` over two nullable components was `nullable<PetOwner>`);
 * with neither, the members of its `allOf` vote, as JSON Schema applies
 * them all. A schema none of this settles rejects `null` when a keyword of
 * its own says what an instance is (`typesItself`: an inline object with
 * no `type` is the object the type builder reads it as) and abstains when
 * none does: `{ description }`, `{ required }`, `{ minProperties: 1 }`,
 * `{}`, and a `not` that vetoes no `null` (`{ not: { type: 'string' } }`,
 * `{ not: {} }`).
 *
 * A schema met again on the path being read (`path`: the schemas above
 * it, not every schema read so far) rejects `null`, which ends a component
 * that names itself, through a hop or outright, while a component two
 * members name is read for each — `{ allOf: [{ $ref: A }, { $ref: A }] }`
 * over a nullable `A` admits `null` (the #653 review's round 4: the second
 * `$ref` met `A` in a shared seen set and read it as a cycle).
 *
 * Each schema is read once per document (`nullVotes`): what a schema says
 * does not depend on the path it was reached by. The schemas read under a
 * schema are the one its `$ref` names and the members of its `allOf`, and
 * a rejection among them is the schema's own (`allOfNullVote`), so a
 * schema that reaches itself rejects `null` from wherever it is read, and
 * no other schema's vote turns on a schema met on the path; the subschema
 * of its `not` is read too, where a rejection is no veto, and so only
 * where it never leads back to the schema (`leadsBackTo`), which no path
 * decides. So a
 * component many members name is read for the first of them and answered
 * for the rest (#676 review: each reading forgot its answer, so `A1: {
 * allOf: [{ $ref: A0 }, { $ref: A0 }] }`, `A2` the same over `A1`, and so
 * on read `A0` twice per level, a billion times for the thirtieth
 * component).
 */
export function nullVote(schema: SchemaObject, path: Set<SchemaObject> = new Set()): NullVote {
  if (!isSchemaObject(schema)) return 'abstains';
  const settled = nullVotes.get(schema);
  if (settled !== undefined) return settled;
  if (path.has(schema)) return 'rejects';
  path.add(schema);
  let vote: NullVote;
  try {
    if (schema.$ref !== undefined) {
      const target = componentSchemaOf(schema.$ref);
      // The keywords beside the `$ref` reject `null` in an OAS 3.1 document, as beside `allOf: [{ $ref }]`.
      const rejects = target === undefined || referenceSiblingsRejectNull(schema);
      vote = rejects ? 'rejects' : nullVote(target, path);
    } else {
      vote = writesNull(schema) ? 'admits' : allOfNullVote(schema, path);
    }
  } finally {
    path.delete(schema);
  }
  nullVotes.set(schema, vote);
  return vote;
}

/**
 * Whether a value written where a schema goes is a Schema Object: a plain
 * object, the only value with keywords for a reader to ask and the only
 * one a memo is keyed by. A JSON Schema boolean (`true`, `false`; OAS
 * 3.1) is none, and neither is anything else a document may hold there
 * (`null`, a number, a string, a list). A property, an array's `items`, a
 * variant, a member, a body's or a parameter's `schema` and the component
 * a `$ref` names are whatever the document wrote, so every reader that
 * remembers what it read by the schema asks this first and answers a
 * value that is none before anything is remembered for it:
 * `foldSiblingProperties`, which every reader that strips a wrapper goes
 * through (`unwrapNullableSchema`); `nullVote` and
 * `wrapperDiscriminatorOf`; the named unions' plans and shapes
 * (`planNamedUnion`, `namedUnionShapeKey`); `derivedCopy`; the pagination
 * walk (`collectObjectProperties`) and the title walk
 * (`markContestedTitles`). `combineDeclarations` asks what its own memo
 * can hold. #728: only `nullVote` and `wrapperDiscriminatorOf` asked, so
 * a boolean anywhere but among the members of an `allOf` failed the parse
 * with `Invalid value used as weak map key`.
 */
export function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether what is written as a property's schema declares the property:
 * the one question every reader of a `properties` map asks of an entry
 * before it reads it as a schema. `false` says the property is never
 * there, so the entry is no field of the model — `Pet: { properties: {
 * name, legacyId: false } }` is `Pet { name }` — and so is everything
 * else a reader finds nothing to read in (`null`, `0`, `''`). And so is a
 * `$ref` that leads to one of these, however long the chain — `legacyId:
 * { $ref: Never }` over `Never: false`, an alias of it (`NeverAlias: {
 * $ref: Never }`), a JSON Pointer to a property written `false`
 * (`#/components/schemas/Pet/properties/legacyId`) — whatever is written
 * beside the `$ref`: the property's schema is the `false` it names
 * (#746: each reader asked whether the entry itself was falsy, and a
 * `$ref` is an object, so the `$ref` spelling was a field typed
 * `unknown`, the type #728 gives a `$ref` to `false`, where the inline
 * one is no field, and `oagen diff` between the two spellings reported a
 * field added). Every other entry declares the property and is read as
 * its schema, `true` and a `$ref` to it among them (`unknown`).
 *
 * Asked of a property alone — an entry of `properties`, wherever the
 * object is written. `additionalProperties` is read by the same walk
 * (`namedSchema`; #767), so a `$ref` to `false` there is the `false` it
 * names at the two places `false` says something of the type: beside
 * `properties` on a component, which it gives no catch-all field
 * (`extractModel`), and beside `patternProperties` on a map, whose values
 * it leaves to the first pattern (`mapValueSchema`). A `$ref` to `false`
 * read for a type is `unknown`, as `false` written there is: a union
 * variant, an `allOf` member, array `items`, the values of a map with no
 * pattern, a `patternProperties` value, a body, a parameter (#728). So is
 * a property that reaches `false` through anything but a `$ref` — `{
 * allOf: [{ $ref: Never }] }`, a nullable wrapper around the `$ref` — as
 * `{ allOf: [false] }` in its place is.
 *
 * One reader of a map's values asks too. Where two maps are declared for
 * one property, values written `false`, or as a `$ref` that leads to it,
 * are none to conjoin with the other map's, which stand alone, in either
 * member order (`conjoinMapDeclarations`; #744). The map declared alone
 * is the map of `unknown` it was, with either spelling.
 *
 * A `$ref` that names nothing — a key the document lacks, another
 * section, a pointer through a token that is not there — declares the
 * property as it did, and so does a chain that leads back to itself
 * (`A: { $ref: B }`, `B: { $ref: A }`). `componentSchemas` is the map the
 * reader resolves a `$ref` in, the document's own when it is handed none
 * (`componentSchemaOf`). The chain is followed by `namedSchema`, the one
 * walk for "the schema a `$ref` names": this asks whether a reader finds
 * anything to read there.
 */
export function isDeclaredProperty(
  schema: unknown,
  componentSchemas?: Record<string, SchemaObject>,
): schema is SchemaObject {
  return Boolean(namedSchema(schema, componentSchemas));
}

/**
 * The schema `schema` names: what the document wrote where a `$ref` leads,
 * through any chain of them — `true` for `{ $ref: Any }` over `Any: true`
 * and for an alias of it (`AnyAlias: { $ref: Any }`), `{}` for a JSON
 * Pointer to a property written `{}`
 * (`#/components/schemas/Holder/properties/open`), `false` for a `$ref`
 * to `Never: false` — and `schema` itself when it is no `$ref`. The value
 * is returned as written, a boolean, `null` or a number included, so each
 * reader decides as it decides for the same value written in the `$ref`'s
 * place.
 *
 * A `$ref` names a schema when the `$ref` is all that is written. In an
 * OAS 3.1 document a keyword beside a `$ref` applies with it (JSON Schema
 * 2020-12 §8.2.3.1), so `{ $ref: Any, description: 'Extra keys.' }` over
 * `Any: true` is no `true`: it is `{ description: 'Extra keys.' }`, a
 * schema with a keyword, as a `$ref` to `Note: { description: 'Extra
 * keys.' }` is. Such a `$ref` is `schema` itself, the reference it was,
 * whichever key stands beside it — an annotation, a constraint (`type`), an
 * `x-*` key, `$comment` — and wherever on the way it stands: beside the
 * `$ref` written here, or beside the `$ref` of an alias the chain goes
 * through (`AnyNoted: { $ref: Any, description }`). In an OAS 3.0 document
 * nothing beside a `$ref` is read, so there the chain is followed whatever
 * stands beside it (`siblings`, the document's reading by its version:
 * `siblingDocsMode`). A `$ref` that leads to `false` is that `false` in
 * both, whatever is written beside it: nothing beside `false` makes it
 * admit an instance (#746).
 *
 * A `$ref` that names nothing — a key the document lacks, another
 * section, a pointer through a token that is not there — is `schema`
 * itself too, and so is a chain that leads back to itself (`A: { $ref: B
 * }`, `B: { $ref: A }`): such a `$ref` stays the schema it was to every
 * reader. `componentSchemas` is the map the `$ref` is resolved in, the
 * document's own when none is handed.
 *
 * Asked by `isDeclaredProperty` of a property (#746: is anything there to
 * read; a `$ref` with a keyword beside it leads to `false` or declares the
 * property, so the answer does not turn on the keyword), and of
 * `additionalProperties` by the three readers that decide from what it
 * says, each then reading the named schema as it reads the inline one
 * (#767): `extractModel` for a component's catch-all field,
 * `mapValueSchema` for the schema a map's values are typed from, and the
 * JSON Pointer walk that mirrors both (`pointerSteps`). A `$ref` anywhere
 * else is a reference, typed as one (`schemaToTypeRef`). A `$ref` beside a
 * keyword that says what an instance is (`{ $ref: Any, type: 'integer' }`)
 * does not come here in an OAS 3.1 document: it is written as an `allOf`
 * before the readers run (`refSiblingsAsAllOf`; workos/oagen#790), and is
 * the `integer` its `type` says.
 */
export function namedSchema(
  schema: unknown,
  componentSchemas?: Record<string, SchemaObject>,
  siblings: SiblingDocs = activeRefSiblings,
): unknown {
  if (!isSchemaObject(schema) || schema.$ref === undefined) return schema;
  const schemas = componentSchemas ?? activeComponentSchemas;
  // Whether a `$ref` followed so far writes a keyword beside it that the
  // document reads with it.
  const writesBeside = (ref: SchemaObject): boolean =>
    siblings === 'override' && Object.keys(ref).some((key) => key !== '$ref');
  let beside = writesBeside(schema);
  // The `$ref`s followed so far, kept from the second on: one met again
  // leads back to itself.
  let seen: Set<unknown> | undefined;
  let named = schemaRefValue(schema.$ref, schemas);
  for (;;) {
    if (named === undefined) return schema;
    if (!isSchemaObject(named) || named.$ref === undefined) return named && beside ? schema : named;
    seen ??= new Set<unknown>([schema]);
    if (seen.has(named)) return schema;
    seen.add(named);
    beside ||= writesBeside(named);
    named = schemaRefValue(named.$ref, schemas);
  }
}

/** The keywords of a Schema Object that hold a list of schemas. */
const SCHEMA_LIST_KEYWORDS = ['allOf', 'oneOf', 'anyOf'] as const;

/** The keywords of a Schema Object that hold schemas by name. */
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties'] as const;

/** The keywords of a Schema Object that hold one schema. */
const SCHEMA_KEYWORDS = ['items', 'additionalProperties', 'not'] as const;

/** The keywords of a Schema Object that hold a list the readers iterate. */
const LIST_KEYWORDS = ['enum', 'required'] as const;

/**
 * Whether a schema is one the readers that type it can read as written, at
 * every depth: its `allOf`, `oneOf` and `anyOf` are lists; its `properties`
 * and `patternProperties` objects; its `enum` and `required` lists; its
 * `discriminator` an object, with a `mapping` of strings when it writes
 * one; and every schema those keywords hold — a member, a variant, a
 * property, `items`, `additionalProperties`, `not` — is readable in turn.
 * A value that is no Schema Object (`isSchemaObject`) where a schema goes
 * writes no keyword and is read where it stands, as `{}` is: a JSON Schema
 * boolean (`anyOf: [{ $ref: Owner }, true]`, `items: true`), a number, a
 * string, a list (workos/oagen#728). `null` is the one value no reader
 * answers. Nothing is followed through a `$ref`: a component is read where
 * it stands. A schema met again on the walk is read once.
 *
 * Asked before a schema is handed to a reader it did not reach before, so
 * a document that parsed keeps parsing: the type builder reads every
 * variant of a union and every keyword of each, where the merge of an
 * `allOf` reads the object properties alone, so a keyword written as
 * another kind of value under a variant (`enum: 'cat'`, `oneOf: {}`, a
 * `mapping` entry that is no string) is read by the merge as nothing and
 * fails the type builder. `readInlineAllOf` leaves an `allOf` whose union
 * member is not readable to the reading it had (workos/oagen#732), and a
 * property's declaration that is a nullable `oneOf`/`anyOf` wrapper is
 * conjoined with another declaration of the property as the declaration
 * it wraps only where both are readable (`openedNullableUnion`;
 * workos/oagen#743: the pair kept the first, the second unread), as two
 * maps declared for one property are conjoined only where both are
 * (`conjoinMapDeclarations`; workos/oagen#744: a map declared second was
 * dropped unread too).
 */
export function isReadableSchema(schema: unknown): boolean {
  const seen = new Set<unknown>();
  const readable = (value: unknown): boolean => {
    if (!isSchemaObject(value)) return value !== null && value !== undefined;
    if (seen.has(value)) return true;
    seen.add(value);
    const written = value as Record<string, unknown>;
    for (const keyword of SCHEMA_LIST_KEYWORDS) {
      const members = written[keyword];
      if (members !== undefined && !(Array.isArray(members) && members.every(readable))) return false;
    }
    for (const keyword of SCHEMA_MAP_KEYWORDS) {
      const named = written[keyword];
      if (named !== undefined && !(isSchemaObject(named) && Object.values(named).every(readable))) return false;
    }
    for (const keyword of SCHEMA_KEYWORDS) {
      if (written[keyword] !== undefined && !readable(written[keyword])) return false;
    }
    for (const keyword of LIST_KEYWORDS) {
      if (written[keyword] !== undefined && !Array.isArray(written[keyword])) return false;
    }
    const { discriminator } = written;
    if (discriminator === undefined) return true;
    if (!isSchemaObject(discriminator)) return false;
    const { mapping } = discriminator as { mapping?: unknown };
    if (mapping === undefined) return true;
    return isSchemaObject(mapping) && Object.values(mapping).every((target) => typeof target === 'string');
  };
  return readable(schema);
}

/**
 * What each schema read so far says of `null` (`nullVote`), by the schema,
 * which the document owns. The answer follows a `$ref` to the document's
 * components (`componentSchemaOf`), so it is forgotten where they are set
 * or released (`resetNullVotes`), as the folded schemas are
 * (`resetFoldedSchemas`).
 */
let nullVotes = new WeakMap<SchemaObject, NullVote>();

/** Forget what every schema says of `null`: a document's components are being set (`extractSchemas`) or released (`clearSchemaNameTransform`). */
function resetNullVotes(): void {
  nullVotes = new WeakMap();
}

/**
 * Whether a schema that is no `$ref` writes `null` among what it admits,
 * in one of the spellings the type builder wraps its type in `nullable`
 * for (`schemaAdmitsNull`): an OAS 3.1 type list naming `null`; OAS 3.0
 * `nullable: true` beside a `type`; a schema of nothing but `null`
 * (`isNullSchema`: `{ type: 'null' }`, `{ const: null }`, `{ enum: [null]
 * }`); a `const` of `null` or an `enum:` list naming `null` that types the
 * schema (`classifyInlineSchema`), with or without a `type` beside it; or
 * a `oneOf`/`anyOf` that types the schema and has a `null` variant
 * (`isNullSchema`) or OAS 3.0 `nullable: true` standing for one
 * (`unionFlaggedNullable`) — a nullable wrapper around one variant and a
 * union of several alike, `{ oneOf: [{ $ref: Cat }, { $ref: Dog }, { type:
 * 'null' }] }` as a `$ref` to it as a component is nullable
 * (`isNullableUnionSchema`) — unless the union is read as an enum of
 * consts whose `enum:` list leaves `null` out (`enumListAdmitsNull`), the
 * flag apart, as the type builder decides it. A union written beside an
 * `allOf` that types the schema is one of that `allOf`'s members instead
 * (`foldSiblingUnions`), and votes there (`allOfAdmitsNull`).
 */
function writesNull(schema: SchemaObject): boolean {
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  if (schema.nullable === true && schema.type !== undefined) return true;
  if (isNullSchema(schema)) return true;
  const kind = classifyInlineSchema(schema);
  if (kind === 'const') return schema.const === null;
  // An `enum` that holds no list names no `null`, as `isNullSchema` reads it.
  if (kind === 'enum') return Array.isArray(schema.enum) && schema.enum.includes(null);
  if (kind !== 'union') return false;
  if (unionFlaggedNullable(schema)) return true;
  if (!(schema.oneOf ?? schema.anyOf ?? []).some(isNullSchema)) return false;
  return inlineEnumSpelling(schema)?.spelling !== 'const-union' || enumListAdmitsNull(schema);
}

/**
 * Whether a schema that writes no `null` of its own (`writesNull`) admits
 * it through its `allOf` (`allOfNullVote`: `'admits'`) — the one
 * definition of "this `allOf` admits `null`": the schema writes no `type`
 * (one that names no `null` rejects it) and no `not` that vetoes `null`
 * (`vetoesNull`), no member rejects `null` and at least one admits it, as
 * JSON Schema applies them all.
 *
 * So `{ allOf: [{ $ref: Owner }, { $ref: Tag }] }` over two nullable
 * components admits `null`, and so does the same beside a member with no
 * vote — `{ description }`, or `{ $ref: Described }` to a component that
 * writes nothing else (#715) — while `{ allOf: [{ $ref: Owner }, { type:
 * 'object', properties: { extra } }] }` does not, and neither does `{
 * allOf: [{ $ref: Owner }, { $ref: Plain }] }` over a `Plain` that admits
 * none, nor `{ allOf: [{ $ref: Owner }, { $ref: Tag }, { not: { type:
 * 'null' } }] }`, whose last member vetoes `null` whatever the others
 * admit (#716). Read for an `allOf` merged into one model by the type
 * builder (`buildTypeRef`), by `declaresNull`, and through it for a
 * component (`isNullableModelComponentEntry`) and the response path
 * (`nullableIf`), and for any `allOf` by `nullVote`. `path` is
 * `nullVote`'s: the schemas above the members.
 */
function allOfAdmitsNull(schema: SchemaObject, path: Set<SchemaObject> = new Set([schema])): boolean {
  return allOfNullVote(schema, path) === 'admits';
}

/**
 * What a schema that is no `$ref` and writes no `null` of its own
 * (`writesNull`) says of it (`nullVote`), in this order. A `type` of its
 * own, which then names no `null`, rejects it, and so does a `not` of its
 * own that vetoes `null` (`vetoesNull`; #716) — on a member, `{ not: {
 * type: 'null' } }`, and on the schema the `allOf` is written on alike,
 * where the `not` beside the `allOf` is one more member of it to JSON
 * Schema. With neither, the members of its `allOf` vote
 * (`membersNullVote`): one rejection rejects, else one admission admits.
 * With no member that votes, the schema rejects `null` when a keyword of
 * its own says what an instance is (`typesItself`) and abstains when none
 * does — `{ description }`, `{ required }`, `{ minProperties: 1 }`, a
 * `not` that vetoes no `null`, and a wrapper around nothing but members that
 * abstain (`{ allOf: [{ description }] }`, `{ allOf: [] }`, `{
 * description, allOf: [{ minProperties: 1 }] }`, `{ allOf: [{ $ref:
 * Described }] }` over a component that says nothing; #715), which admits
 * every instance, `null` among them, whatever the type, as the members it
 * would be spliced open into do (`spliceNestedAllOf`; #675). `path` is
 * `nullVote`'s: the schemas above the members.
 *
 * A schema that is a `$ref` is not asked here. Its vote is the vote of the
 * schema it names, and in an OAS 3.1 document a `type` beside the `$ref`
 * rejects `null` by the same test as a `type` here
 * (`referenceSiblingsRejectNull`). An OAS 3.0 document ignores the
 * keywords beside a `$ref`.
 */
function allOfNullVote(schema: SchemaObject, path: Set<SchemaObject>): NullVote {
  if (rejectsNullItself(schema, path)) return 'rejects';
  const cast = membersNullVote(schema, path);
  return cast === 'abstains' && typesItself(schema) ? 'rejects' : cast;
}

/**
 * Whether a schema rejects `null` by its own word, whatever it composes:
 * it writes a `type`, or a `not` that vetoes `null` (`vetoesNull`; #716).
 * Ask this only of a schema that is no `$ref` and whose `type` names no
 * `null` (`typeNamesNull`): a `type` it writes then names none.
 *
 * JSON Schema applies the `type` and the `not` to each instance. So `null`
 * fails `{ type: 'array', allOf: [{ type: ['array', 'null'], items }] }`,
 * as it fails `{ not: { type: 'null' }, allOf: [...] }`, whatever the
 * members admit.
 *
 * This is the one reading of that word for the two readers of the `null`
 * an `allOf` admits. The vote (`allOfNullVote`) settles an `allOf` merged
 * into one model, and each declaration of a pair (`schemaAdmitsNull`).
 * The veto (`allOfVetoesNull`, `conjoinsRejection`) settles an `allOf`
 * read as one of its members. So the type builder types a declaration
 * alone as the pair of two such declarations reads it.
 *
 * workos/oagen#785: the veto asked the `not` alone. So `{ type: 'array',
 * allOf: [{ type: ['array', 'null'], items }] }` was `nullable<array>`
 * declared once and the bare array declared by two `allOf` members, and
 * `oagen diff` between the two documents exited 2. `path` is `nullVote`'s.
 *
 * The `type` beside a `$ref` is read by this test too, in an OAS 3.1
 * document, where the keywords beside a `$ref` apply with it
 * (`referenceSiblingsRejectNull`). An OAS 3.0 document ignores them.
 */
function rejectsNullItself(schema: SchemaObject, path: Set<SchemaObject> = new Set()): boolean {
  return schema.type !== undefined || vetoesNull(schema, path);
}

/**
 * Whether the `type` a schema writes names `null`: `'null'` itself, a
 * type list that names it, or OAS 3.0 `nullable: true` beside the `type`.
 * Such a `type` is the word of the schema for `null` (`writesNull`), and
 * never a rejection of it. A flag that is not `true` (`nullable: 'yes'`)
 * names none, as `wrapsOwnType` and `writesNull` read it.
 */
export function typeNamesNull(schema: SchemaObject): boolean {
  const { type } = schema;
  if (type === undefined) return false;
  return type === 'null' || (Array.isArray(type) && type.includes('null')) || schema.nullable === true;
}

/**
 * Whether the word a schema writes beside what it composes rejects the
 * `null` of that composition: a `type` that names no `null`, or a `not`
 * that vetoes it (`rejectsNullItself`). A `type` that names `null`
 * (`typeNamesNull`) is the nullable wrapper of the schema and rejects
 * nothing, so such a schema is asked for its `not` only.
 *
 * This is the one answer for the two spellings of a `type` written with a
 * reference: beside `allOf: [{ $ref }]` (`allOfVetoesNull`) and, in an OAS
 * 3.1 document, beside the `$ref` itself (`referenceSiblingsRejectNull`).
 */
function ownWordRejectsNull(schema: SchemaObject): boolean {
  return typeNamesNull(schema) ? vetoesNull(schema) : rejectsNullItself(schema);
}

/**
 * Whether the keywords an OAS 3.1 document writes beside a `$ref` reject
 * the `null` of the reference. JSON Schema 2020-12 applies the keywords
 * beside a `$ref` with it. So `{ $ref: Owner, type: 'object' }` over a
 * nullable `Owner` is the schema `{ type: 'object', allOf: [{ $ref: Owner
 * }] }` is, and `null` fails the `type` of both. The answer is the one the
 * `allOf` spelling gives, by the same tests:
 *
 *   - the `type` and the `nullable` flag beside the `$ref` are read as
 *     beside the `allOf` (`ownWordRejectsNull`);
 *   - the members of an `allOf` beside the `$ref` are read as the other
 *     members of the `allOf` spelling are (`conjoinsRejection`): `{ $ref:
 *     Tags, allOf: [{ type: 'array' }] }` is `{ allOf: [{ $ref: Tags }, {
 *     type: 'array' }] }`.
 *
 * In an OAS 3.0 document the answer is `false`: a Reference Object has no
 * field but `$ref`, and the keywords beside it are not read
 * (`activeRefSiblings`). A `type` that names `null` beside the `$ref`
 * rejects nothing and adds nothing: the reference keeps the `null` its
 * component admits, as before. A `not` written beside the `$ref` vetoes
 * nothing, as before (#716).
 *
 * An `allOf` beside a `$ref` was read by no reader before. So its members
 * are read only where the readers can read the schema at every depth
 * (`isReadableSchema`), and a document that holds another value there
 * parses as it did.
 *
 * Each reader of the `null` a reference carries asks this: the type
 * builder (`buildTypeRef`), the vote (`nullVote`), a component that is an
 * alias (`isNullableModelComponentEntry`), the readers of the values a
 * declaration pins (`declarationPin`, `referencedPinnedValues`), and the
 * walk over the members of an `allOf`, at each `$ref` it follows
 * (`conjoinsRejection`). `seen` is the set of that walk: the members of an
 * `allOf` beside the `$ref` are read in it, so components that name each
 * other through such members end the walk.
 * workos/oagen#785 review: only the `allOf` spelling was read, so the two
 * spellings of one schema differed, and `oagen diff` between them exited 2.
 */
function referenceSiblingsRejectNull(schema: SchemaObject, seen: Set<SchemaObject> = new Set()): boolean {
  if (activeRefSiblings !== 'override' || schema.$ref === undefined) return false;
  if (schema.type !== undefined && ownWordRejectsNull({ type: schema.type, nullable: schema.nullable })) return true;
  const members: unknown = schema.allOf;
  if (!Array.isArray(members) || !isReadableSchema(schema)) return false;
  return members.some((member) => conjoinsRejection(member, seen));
}

/**
 * Whether a schema that is no `$ref` vetoes `null` by its own `not`: the
 * subschema the `not` holds admits `null`, as the type builder types it
 * (`schemaAdmitsNull`), so `null` fails the `not` and no instance of the
 * schema is `null`, whatever else it says — `{ not: { type: 'null' } }`,
 * `{ not: { const: null } }`, `{ not: { enum: [null] } }`, a type list or
 * an `enum:` list naming `null` among others (`{ not: { type: ['null',
 * 'string'] } }`), a `oneOf`/`anyOf` with a `null` variant, a `$ref` to a
 * component that admits `null` (`{ not: { $ref: Null } }`, and `{ not: {
 * $ref: Owner } }` over a nullable `Owner`), an `allOf` that admits it.
 * The one reading of a `not` (#716: none was read, so the one member that
 * rejects `null` outright had no vote).
 *
 * A subschema that admits no `null` vetoes none. One that rejects it
 * forbids other instances (`{ not: { type: 'string' } }`), and a double
 * negation is no veto (`{ not: { not: { type: 'null' } } }`, whose
 * subschema rejects `null`). One that says nothing of what an instance is
 * (`{ not: {} }`, `{ not: { minLength: 3 } }`, `{ not: { description } }`)
 * admits `null` to JSON Schema, but only as it admits every other value
 * its limits allow: `not: {}` forbids every instance, and `not: {
 * minLength: 3 }` every one that is no short string. The parser reads no
 * such limit off a `not`, so it reads no veto off it either, and the
 * schema stays typed by its other keywords, `null` included. A `not` that
 * holds no Schema Object is not read (`notSchemaOf`), and neither is one
 * whose subschema leads back to the schema that writes it (`leadsBackTo`).
 *
 * Reading a `not` never fails a parse. No reader looked under one before
 * (#716), so a document may write anything there and parse: a `null`
 * where a schema goes (`{ not: { allOf: [null, { type: 'null' }] } }`,
 * `{ not: { items: null } }`), or a keyword that holds no list (`{ not: {
 * oneOf: 5 } }`, `{ not: { enum: {} } }`). The subschema is read by the
 * readers every schema is read by, and where they cannot read it — they
 * fail on those — the `not` vetoes nothing and the schema is typed as it
 * was before a `not` was read. So what they can read under a `not` is
 * read as it is anywhere: a member that is no Schema Object but which
 * they read as one with no vote (`true`, a number, a string, a list;
 * `isSchemaObject`) leaves the veto to the others (`{ not: { allOf: [true,
 * { type: 'null' }] } }` vetoes). `path` is `nullVote`'s.
 */
function vetoesNull(schema: SchemaObject, path: Set<SchemaObject> = new Set()): boolean {
  const not = notSchemaOf(schema);
  if (not === undefined) return false;
  try {
    return !leadsBackTo(not, sourceDeclaration(schema)) && schemaAdmitsNull(not, path);
  } catch {
    // Unreadable, and unread until #716: no veto, and the parse goes on.
    return false;
  }
}

/** The Schema Object a schema's `not` holds (`isSchemaObject`); `undefined` when it writes none, or holds anything else — a boolean schema (`not: true`), a list — which is not read. */
function notSchemaOf(schema: SchemaObject): SchemaObject | undefined {
  const { not } = schema;
  return isSchemaObject(not) ? not : undefined;
}

/**
 * Whether reading `schema` for what it says of `null` (`nullVote`) can
 * arrive at `host`: `schema` stands for it (`sourceDeclaration`), or a
 * schema under it does — the one its `$ref` names, a member of its `allOf`
 * as the vote reads them (`membersNullVote`), the subschema of its `not` —
 * at any depth, each schema followed once (`seen`). Asked of the subschema
 * of a `not` written on `host` (`vetoesNull`): such a `not` says what its
 * schema is by what the schema itself is not — `Self: { not: { $ref: Self
 * } }`, or `A: { allOf: [{ $ref: Owner }, { not: { $ref: B } }] }` beside
 * `B: { allOf: [{ $ref: A }] }` — and vetoes nothing. A question of the
 * document alone, whichever schema is read first: what a `not` says never
 * turns on the path it is read on, so a schema's vote does not either and
 * is kept (`nullVotes`), and two components that each name the other in a
 * `not` are read alike in either order.
 */
function leadsBackTo(schema: SchemaObject, host: SchemaObject, seen: Set<SchemaObject> = new Set()): boolean {
  // A member, or a component a `$ref` names, that is no Schema Object leads nowhere, as it has no vote.
  if (!isSchemaObject(schema)) return false;
  if (sourceDeclaration(schema) === host) return true;
  if (seen.has(schema)) return false;
  seen.add(schema);
  if (schema.$ref !== undefined) {
    const target = componentSchemaOf(schema.$ref);
    return target !== undefined && leadsBackTo(target, host, seen);
  }
  const not = notSchemaOf(schema);
  const under = [...(foldBesideAllOf(unsplicedAllOf(schema)).allOf ?? []), ...(not ? [not] : [])];
  return under.some((next) => leadsBackTo(next, host, seen));
}

/**
 * Whether an `allOf` read as one of its members (`allOfReadAsMember`: a
 * reference, a lone member, the one typing member) rejects the `null`
 * that member admits. It does when a schema beside that member rejects
 * `null` by its own word (`rejectsNullItself`): a `type` that names no
 * `null`, or a `not` that vetoes it. JSON Schema applies each keyword and
 * each member to each instance, so the word counts in three places:
 *
 *   - beside the `allOf`: `{ type: 'array', allOf: [{ type: ['array',
 *     'null'], items }] }`, `{ allOf: [...], not: { type: 'null' } }`;
 *   - in another member, or in a schema that member conjoins
 *     (`conjoinsRejection`): `{ allOf: [{ $ref: Tags }, { type: 'array' }]
 *     }`, `{ allOf: [{ $ref: Owner }, { not: { type: 'null' } }] }`, a
 *     wrapper around such a member (`{ allOf: [{ type: 'array' }] }`, `{
 *     not, allOf: [{ description }] }`), a `$ref` to a component that
 *     writes the `not` (`NotNull: { not: { type: 'null' } }`);
 *   - on a wrapper that the readers splice open around the member
 *     (`wrapperAroundRejectsNull`): `{ allOf: [{ type: 'object', allOf: [{
 *     $ref: Owner }] }, { type: ['object', 'null'] }] }`.
 *
 * The type the `allOf` is read as is then the type of the member without
 * its `nullable` wrapper (`withoutVetoedNull`). `{ type: 'object', allOf:
 * [{ $ref: Owner }] }` over a nullable `Owner` is `Owner`. So is `{ allOf:
 * [{ $ref: Owner }, { not: { type: 'null' } }] }`, a common way to write a
 * use of a nullable component that is never `null`. The member the `allOf`
 * is read as is not asked: its type says what it admits. So a reader that
 * goes from that member to the component its `$ref` names asks the
 * keywords beside the `$ref` itself (`referenceSiblingsRejectNull`), as
 * the type builder does: `isNullableModelComponentEntry`,
 * `declarationPin`, `referencedPinnedValues`.
 *
 * #716: no `not` was read, so the second was `nullable<Owner>`.
 * workos/oagen#785: no `type` was asked, so the first was
 * `nullable<Owner>` declared once, where the vote rejects `null` for the
 * same declaration in a pair (`schemaAdmitsNull`).
 *
 * A `type` that names `null` (`typeNamesNull`) is no rejection. It is the
 * nullable wrapper that the readers take off the schema before they ask
 * (`wrapsOwnType`), and it wraps what the `allOf` describes, whatever the
 * member admits. Such a schema is asked for its `not` alone, as before.
 *
 * Only a `type` and a `not` are asked. A member can say what an instance
 * is by another keyword: `{ enum: ['a'] }`, `{ items }`, `{
 * additionalProperties }`. Such a member rejects `null` in the vote
 * (`typesItself`), and leaves the member its `null` here, as before. JSON
 * Schema admits `null` beside `items`, and the type builder reads none of
 * these keywords where the `allOf` is read as another member.
 *
 * This is the one test for every reader of the `null` such an `allOf`
 * takes from its member: the type builder (`buildTypeRef`),
 * `declaresNull`, a component's entry (`isNullableModelComponentEntry`,
 * `enumComponentAdmitsNull`), the response path (`extractDirectResource`)
 * and the readers of the values a declaration pins (`declarationPin`,
 * `referencedPinnedValues`). An `allOf` merged into one model admits
 * `null` by its members' votes instead (`allOfAdmitsNull`), where the same
 * `type` and the same `not` reject it.
 *
 * So does an `allOf` read as its reference because another `$ref` adds
 * nothing beside it (`holdsReferenceAddingNothing`; workos/oagen#733): it
 * was a merge of the two, and whether it admits `null` is still what that
 * merge said — its own `type` and every member's vote, the `$ref` that
 * adds nothing among them — so the reference loses its `null` wherever
 * the merge admitted none. `{ allOf: [{ $ref: Tag }, { $ref: TagOutput }]
 * }` over a nullable `Tag` and `TagOutput: { allOf: [{ $ref: Tag }, …] }`
 * is `nullable<TagOutput>`; with `type: 'object'` beside the `allOf`, a
 * `not` that vetoes `null` among the members, or a `Tag` that admits none
 * under a `TagOutput` that writes a nullable `type` of its own, it is
 * `TagOutput`, as each was the bare merged model.
 */
export function allOfVetoesNull(schema: SchemaObject): boolean {
  // An `allOf` that holds a `$ref` adding nothing beside its reference was
  // a merge of the two, and admits `null` as that merge did: by its own
  // `type` and every member's vote, a `not` that vetoes it among them.
  if (holdsReferenceAddingNothing(schema)) return !allOfAdmitsNull(schema);
  if (ownWordRejectsNull(schema)) return true;
  const read = allOfReferenceMember(schema) ?? writtenTypingMember(schema);
  if (read !== undefined && wrapperAroundRejectsNull(unsplicedAllOf(schema).allOf, read, new Set())) return true;
  const seen = new Set<SchemaObject>();
  const members = spliceNestedAllOf(schema).allOf ?? [];
  if (members.some((member) => member !== read && conjoinsRejection(member, seen))) return true;
  // The spliced members hold a `$ref` to a schema that only annotates as
  // the keywords in its place (#731), without the `type` beside the `$ref`.
  if (activeRefSiblings !== 'override') return false;
  const asked = new Set(read === undefined ? members : [read, ...members]);
  return writtenReferenceRejectsNull(unsplicedAllOf(schema).allOf, asked, seen);
}

/**
 * Whether a `$ref` member of an `allOf` that the readers read in place
 * rejects `null` (`conjoinsRejection`), by the keywords the document
 * writes beside the `$ref` (`referenceSiblingsRejectNull`). Asked in an
 * OAS 3.1 document only (`allOfVetoesNull`).
 *
 * The readers read a `$ref` to a schema that says nothing of what an
 * instance is as the keywords in its place (`referenceReadInPlace`; #731).
 * The spliced members then hold no `$ref` and no `type` for it, so the
 * walk over them cannot ask that member. This walk reads the members as
 * written (`unsplicedAllOf`) and asks each `$ref` that the spliced members
 * do not hold. `{ allOf: [{ $ref: Tags }, { $ref: Described, type: 'array'
 * }] }` over a nullable `Tags` is `Tag[]`, as `{ allOf: [{ $ref: Tags }, {
 * type: 'array', allOf: [{ $ref: Described }] }] }` is. workos/oagen#785
 * review: the first kept its `null`, and the vote rejected `null` for the
 * same schema.
 *
 * `asked` holds the members that the first walk asked, as the document
 * wrote them, and the member the `allOf` is read as. A member that is not
 * among them and is no `$ref` is a wrapper that the readers spliced open:
 * its members are read by this same rule. The walk reads the `allOf` of
 * such a wrapper and calls no reader on it, so a document that holds
 * another value there parses as it did. `seen` is the set of the first
 * walk: a schema that it read is not read again.
 */
function writtenReferenceRejectsNull(members: unknown, asked: Set<SchemaObject>, seen: Set<SchemaObject>): boolean {
  if (!Array.isArray(members)) return false;
  return members.some((member: unknown) => {
    if (!isSchemaObject(member) || asked.has(member)) return false;
    asked.add(member);
    if (member.$ref !== undefined) return conjoinsRejection(member, seen);
    return writtenReferenceRejectsNull(member.allOf, asked, seen);
  });
}

/**
 * Whether a wrapper around `read` writes a `type` that names no `null`.
 * `read` is the member an `allOf` is read as (`allOfVetoesNull`), and
 * `members` are the members of that `allOf` as the document writes them.
 * The walk looks through wrappers at any depth.
 *
 * The readers splice a bare `allOf` typed `object` open around a `$ref`
 * (`spliceNestedAllOf`), and the spliced members keep no trace of that
 * `type`. So the walk reads the members as they were before
 * (`unsplicedAllOf`), as the vote does (`membersNullVote`). `{ allOf: [{
 * type: 'object', allOf: [{ $ref: Owner }] }, { type: ['object', 'null']
 * }] }` is read as the reference to `Owner`, and `null` fails the `type`
 * of the wrapper.
 *
 * `undefined` when `read` is under none of `members`: it is one of them,
 * or `members` is no list. The walk reads the objects of the document
 * only and calls no reader. It reads each schema once (`seen`).
 */
function wrapperAroundRejectsNull(members: unknown, read: SchemaObject, seen: Set<SchemaObject>): boolean | undefined {
  if (!Array.isArray(members)) return undefined;
  for (const member of members) {
    if (member === read) return false;
    if (!isSchemaObject(member) || member.$ref !== undefined || seen.has(member)) continue;
    seen.add(member);
    const under = wrapperAroundRejectsNull(member.allOf, read, seen);
    if (under !== undefined) return under || (member.type !== undefined && !typeNamesNull(member));
  }
  return undefined;
}

/**
 * Whether `schema` is an `allOf` read as its reference because another
 * `$ref` member adds nothing beside it (`typingReferences`;
 * workos/oagen#733): it holds a `$ref` to a component another `$ref`
 * member names too, or to one another's component extends, and is read as
 * the one `$ref` that stands (`readInlineAllOf`: `'reference'`), where it
 * was a merge of the two. Such an `allOf` admits `null` as that merge did,
 * whichever reader asks: by its own `type` and every member's vote
 * (`allOfAdmitsNull`, which reads the members as written, the `$ref` that
 * adds nothing among them). So the `null` of `{ allOf: [{ $ref: Tag }, {
 * $ref: TagOutput }] }` is what the conjunction of both gives, never what
 * `TagOutput` gives alone: `nullable<TagOutput>` over two nullable
 * components, `TagOutput` where `Tag` admits none, where a `type:
 * 'object'` is written beside the `allOf`, and where a member vetoes
 * `null`. The one test of the three readers of an `allOf`'s `null` that
 * tell a merge from a member it is read as (`allOfVetoesNull`,
 * `declaresNull`, `mergeDeclaresNull`). False for a component's own
 * schema, whose `allOf` is read as it was, and for an `allOf` that is a
 * merge for another member's sake, which votes as one already.
 */
function holdsReferenceAddingNothing(schema: SchemaObject): boolean {
  const members: unknown = spliceNestedAllOf(schema).allOf;
  if (!Array.isArray(members)) return false;
  const refs = members.filter((member) => isSchemaObject(member) && member.$ref !== undefined);
  if (refs.length < 2 || refs.length === typingReferences(members, undefined, schema).length) return false;
  return readInlineAllOf(schema.allOf ?? [], schema) === 'reference';
}

/**
 * Whether `schema`, or a schema its `allOf` conjoins it with at any depth,
 * rejects `null` by its own word (`rejectsNullItself`): a `type` that
 * names no `null`, or a `not` that vetoes it. The conjoined schemas are
 * the members, as the vote reads them (`membersNullVote`), and the schema
 * a `$ref` names. The walk reads each schema once (`seen`).
 *
 * A `$ref` on the walk is asked for the keywords beside it too, in an OAS
 * 3.1 document (`referenceSiblingsRejectNull`, with the `seen` of this
 * walk): a member `{ $ref: Described, type: 'array' }`, and a `$ref` to a
 * component `NonNullTags: { $ref: Tags, type: 'array' }`, reject `null` as
 * the member `{ type: 'array', allOf: [{ $ref: Described }] }` and the
 * component `{ type: 'array', allOf: [{ $ref: Tags }] }` do. The vote asks
 * the same at each `$ref` (`nullVote`). workos/oagen#785 review (Greptile):
 * the walk followed each `$ref` and read nothing beside it. So `{ $ref:
 * Tags, allOf: [{ $ref: NonNullTags }] }` kept the `null` that `{ $ref:
 * NonNullTags }` rejects.
 *
 * A schema that writes `null` itself (`writesNull`) is read no further, as
 * for its vote: its own word admits `null` whatever it composes. So
 * `nullVote` is `'rejects'` for every schema this holds of. The walk tells
 * the rejection a `type` or a `not` makes from the one a schema makes when
 * another keyword says what an instance is (`typesItself`). The reader
 * that takes the `null` of a member away asks for the first only
 * (`allOfVetoesNull`).
 */
function conjoinsRejection(schema: SchemaObject, seen: Set<SchemaObject>): boolean {
  // A member, or a component a `$ref` names, that is no Schema Object writes no keyword, as it has no vote.
  if (!isSchemaObject(schema) || seen.has(schema)) return false;
  seen.add(schema);
  if (schema.$ref !== undefined) {
    // In an OAS 3.1 document the keywords beside a `$ref` apply with it, at each reference of the walk.
    if (referenceSiblingsRejectNull(schema, seen)) return true;
    const target = componentSchemaOf(schema.$ref);
    return target !== undefined && conjoinsRejection(target, seen);
  }
  if (writesNull(schema)) return false;
  if (rejectsNullItself(schema)) return true;
  return (foldBesideAllOf(unsplicedAllOf(schema)).allOf ?? []).some((member) => conjoinsRejection(member, seen));
}

/**
 * The votes of the members of a schema's `allOf` on `null` (`nullVote`),
 * conjoined as JSON Schema applies them all: `'rejects'` when any member
 * rejects it, else `'admits'` when any admits it, else `'abstains'` — every
 * member abstained, or the schema has no `allOf`. A member that abstains
 * only annotates or limits the schema and changes nothing, so the nested
 * spelling votes as the flat one does, and a member that is a `$ref` votes
 * as the schema it names would in its place (#715). A member whose `not`
 * vetoes `null` rejects it wherever it stands among the others, whatever
 * they admit (`vetoesNull`; #716), and so does a `$ref` to a component
 * that writes that `not` and a wrapper around such a member.
 *
 * The members are the schema's as written, with what it writes beside the
 * `allOf` that the readers read as members of it (`foldBesideAllOf`): its
 * own `properties`, an inline object typed `object` that rejects `null`,
 * and a typing `oneOf`/`anyOf`, which votes as a union does. A member that
 * is itself an `allOf` votes through its own members by this same rule and
 * is not spliced open first (`unsplicedAllOf`): spliced, `{ type:
 * 'object', allOf: [{ $ref: Owner }] }` would lose the `type` that rejects
 * `null` (#675 opens it, since no other reader asks its `type`).
 */
function membersNullVote(schema: SchemaObject, path: Set<SchemaObject>): NullVote {
  let vote: NullVote = 'abstains';
  for (const member of foldBesideAllOf(unsplicedAllOf(schema)).allOf ?? []) {
    const cast = nullVote(member, path);
    if (cast === 'rejects') return 'rejects';
    if (cast === 'admits') vote = 'admits';
  }
  return vote;
}

/**
 * Whether a schema that is no `$ref` says what an instance is by a keyword
 * of its own, its `allOf` apart (`allOfNullVote` asks the members): it
 * declares a type (`declaresType`: `properties`, an `enum`, a `const`,
 * `items` that say so themselves, an `additionalProperties` or
 * `patternProperties` map), or writes a `oneOf`/`anyOf` that types it
 * (`unionTypesSchema`). A schema of nothing but annotations and limits, or
 * a union of bare limits (`{ anyOf: [{ required: ['a'] }, { maxProperties:
 * 1 }] }`), declares none. These are the tests every reader of the schema
 * asks, so a `$ref` its `items` or a variant of its union hold is a type
 * to them whatever it names, and the schema votes as the array or the
 * union the type builder types it as: only a member's own `$ref` is
 * answered by the schema it names (`nullVote`). Read on the schema as
 * written, where
 * `declaresType` alone counts any `allOf` or union as a type (#676 review:
 * `{ allOf: [{ $ref: Owner }, { $ref: Tag }, { allOf: [{ description }] }]
 * }` over two nullable components was the bare model for the wrapper's
 * sake, where the same members written flat were nullable). Asked too by
 * the reader that decides whether a `$ref` member of an `allOf` types it
 * or only annotates it (`saysWhatInstanceIs`; #731), of the schema the
 * `$ref` names and of what that schema composes, so the `$ref`s read as
 * the keywords in their place are the ones that have no vote on `null`,
 * or cast the veto of a `not` alone — and of what stands beside such a
 * `$ref`, a member written inline (#769) or the schema the `allOf` is
 * written on (#790), by `allOfSaysWhatInstanceIs`.
 */
export function typesItself(schema: SchemaObject): boolean {
  const { allOf: _allOf, oneOf, anyOf, ...own } = schema;
  if (declaresType(own)) return true;
  return [oneOf, anyOf].some((variants) => variants !== undefined && unionTypesSchema(variants));
}

/**
 * `unwrapNullableSchema` for a schema a model is built from, carrying the
 * wrappers' limits, the outermost's `deprecated` and every collapsed
 * level's documentation onto the branch it unwraps to. The type-array and
 * `nullable: true` forms unwrap by spreading, so every keyword survives;
 * the union form swaps in the bare branch, which would drop a
 * `minProperties` or `deprecated: true` written beside
 * `anyOf: [{ type: 'object', … }, { type: 'null' }]`. `extractConstraints`
 * conjoins each wrapper's own keywords with its branch's as the field's
 * limits, and `Field.deprecated` is the outermost wrapper's, so the model
 * built from the branch must carry the same ones or it would disagree with
 * its field; the documentation — text, link, examples, extensions — rides
 * along level by level, outermost first, by the one wrapper rule
 * (`withWrapperDocs`, applied by `unwrapNullableSchema` at each level). Every
 * extractor that builds a model from a nullable wrapper's branch — the field
 * extractor, `extractNestedSchema`, `extractInlineModelDeep`, the request-body
 * and wrapped-response paths — goes through this one function, so the
 * copies they produce agree and the inline-model merges cannot keep a wrongly
 * flagged one. Returns `schema` itself when there is nothing to unwrap, and a
 * copy whenever a wrapper was stripped — a copy that still carries the union
 * when a multi-variant `oneOf`/`anyOf` sits beside `type: [X, 'null']`, so
 * identity with `schema` does not tell whether a union collapsed to one
 * branch; `collapsedNullableBranch` does. The copy stands for the branch it
 * was spread from (`derivedCopy`): the schema itself for the type-array and
 * `nullable: true` forms, the one variant for the union form — the object
 * that carries what the field is — so a reader that guards by identity
 * (`materializingMergedAllOf`) meets a merge under a nullable wrapper once,
 * however often the wrapper is stripped (workos/oagen#566 review: the
 * conjunction a typeless redeclaration annotates keeps the wrapper, and
 * every unwrap of it made a copy the guard had never seen).
 */
export function unwrapNullableField(schema: SchemaObject): SchemaObject {
  // The documentation of every collapsed level rides onto the branch as it
  // is unwrapped, outermost first (`withWrapperDocs` through
  // `unwrapNullableSchema`), so an inner wrapper's text, link or key reaches
  // the model wherever the outer has none; the limits conjoin through every
  // level too (`extractConstraints`), and the flag is the outermost
  // wrapper's alone, as `Field.deprecated` reads it.
  const inner = unwrapNullableSchema(schema, withWrapperDocs);
  // A `oneOf` and an `anyOf` that compose are no wrapper: `inner` is the
  // fold of the two into members, which keeps every keyword (#680).
  if (inner === schema || schema.allOf || !(schema.oneOf ?? schema.anyOf) || besideUnionsCompose(schema)) return inner;
  return withWrapperDeprecation(derivedCopy({ ...inner, ...extractConstraints(schema) }, inner), schema);
}

/**
 * The one branch a nullable `oneOf`/`anyOf` wrapper collapses to, carrying
 * the wrapper's `deprecated` and limits (`unwrapNullableField`), or
 * `undefined` when `schema` is not such a wrapper: not a union, or a union
 * with more than one non-null variant — nullable or not, including
 * `type: ['object', 'null']` beside a multi-variant `oneOf`. Decided at the
 * wrapper's level alone, by `nullableUnionBranch` — the very definition
 * `unwrapNullableSchema` collapses by, so the check and the unwrap cannot
 * disagree: the union collapses iff discarding every `null` variant, however
 * many and however spelled, leaves exactly one, whatever that variant
 * contains — a branch's own nested `oneOf`/`anyOf` (a union of constraint
 * sets beside its properties, say) is the branch's business and is built as
 * written, flag and limits carried. A multi-variant union is never
 * collapsed: each variant is its own schema, built as itself with its own
 * flag, and the wrapper's stays on the field. The sites that build a model
 * from a union's variants substitute the branch this returns for the one
 * variant it stands for, and otherwise build every variant as written.
 */
export function collapsedNullableBranch(schema: SchemaObject): SchemaObject | undefined {
  return nullableUnionBranch(schema) ? unwrapNullableField(schema) : undefined;
}

/**
 * `inner` carrying the wrapper's `deprecated` in place of its own. A wrapper
 * the parser collapses — a nullable `oneOf`/`anyOf`, a single-member `allOf`
 * — is the field's schema, and `Field.deprecated` reads only that top-level
 * keyword, so the model built from what it unwraps to carries the same flag
 * the field does: the wrapper's, never the branch's or the member's own.
 */
export function withWrapperDeprecation(inner: SchemaObject, wrapper: SchemaObject): SchemaObject {
  const result: SchemaObject = derivedCopy({ ...inner, ...deprecatedEntry(wrapper) }, inner);
  if (wrapper.deprecated !== true) delete result.deprecated;
  return result;
}

/**
 * `inner` carrying the wrapper's documentation layer — every keyword that
 * documents a schema without shaping it, the schema-side counterpart of a
 * Field's documentation (`FIELD_DOC_KEYS` in inline-models.ts): its
 * `description` when it has non-whitespace content (as `inlineEnumRef` and
 * `Model.description` read text), its `externalDocs` when usable
 * (`readExternalDocs`), its `example` when the key is present (an explicit
 * `null` is a value, as `Field.example` keeps it), its `examples` when a
 * non-empty list, and its `x-*` keys one by one (`extensionsOf`, the
 * consumed keys left where they are read). The wrapper's value wins
 * wherever both declare one; the branch keeps its own where the wrapper
 * has none; `inner` itself comes back when the wrapper carries nothing.
 *
 * The one rule for a wrapper the parser collapses — a nullable
 * `oneOf`/`anyOf`, a single-member `allOf` — which is the schema the
 * document wrote for the property, parameter, header or body, so what it
 * unwraps to must document itself by the wrapper first. Applied at every
 * collapse step, so nested wrappers compose outermost-first: an outer
 * wrapper's keys land on the inner wrapper before the inner wrapper's land
 * on the branch, and an inner wrapper's key survives wherever the outer has
 * none (workos/oagen#369 round 3: the model path restored the outermost
 * wrapper's keys after unwrapping every level at once, so an inner
 * wrapper's were lost). Read by the type builder's two wrapper sites
 * (`schemaToTypeRef`) and where it types the lone variant of a
 * single-member `oneOf`/`anyOf`, which stays a union (workos/oagen#445;
 * the request body's own `oneOf` likewise), by the model extractors
 * (`unwrapNullableField` through `unwrapNullableSchema`,
 * `unwrappedAllOfMember`), by the response path (`extractDirectResource`)
 * and by the request body's text reader, which strips the same wrappers
 * (`unwrapCollapsedWrappers`), so a model, an enum, a field and a body's
 * doc text built from one wrapper document themselves alike.
 */
export function withWrapperDocs(inner: SchemaObject, wrapper: SchemaObject): SchemaObject {
  const carried: SchemaObject = {};
  if (typeof wrapper.description === 'string' && wrapper.description.trim() !== '') {
    carried.description = wrapper.description;
  }
  const externalDocs = readExternalDocs(wrapper.externalDocs);
  if (externalDocs) carried.externalDocs = wrapper.externalDocs;
  if (Object.hasOwn(wrapper, 'example')) carried.example = wrapper.example;
  if (Array.isArray(wrapper.examples) && wrapper.examples.length > 0) carried.examples = wrapper.examples;
  Object.assign(carried, extensionsOf(wrapper, SCHEMA_CONSUMED_EXTENSIONS));
  return Object.keys(carried).length === 0 ? inner : derivedCopy({ ...inner, ...carried }, inner);
}

// Synthetic schemas can introduce new properties or additionalProperties
// after their rules have been read. Keep each original scope, even an empty one.
const originalScope = Symbol('unevaluatedProperties scope');
export function combinedKeywords(a: Constraints | undefined, b: Constraints | undefined): Constraints | undefined {
  const limits = combineConstraints(a, b);
  if (limits?.unevaluatedProperties === undefined) return limits;
  return Object.assign({}, limits, { [originalScope]: limits.unevaluatedPropertiesScope });
}

/** Keywords where the stricter of two declarations is the larger value. */
const MIN_KEYS = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minContains', 'minProperties'] as const;
/** Keywords where the stricter of two declarations is the smaller value. */
const MAX_KEYS = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxContains', 'maxProperties'] as const;

/**
 * Conjoin two constraint sets the way `allOf` conjoins schemas: an instance
 * must satisfy both, so every `min*` takes the larger value, every `max*` the
 * smaller, `uniqueItems` holds if either side demands it, and
 * `dependentRequired` merges per property with the union of its names
 * (deduplicated, `a`'s order first). A keyword declared on one side only is
 * kept as is, and an absent side yields the other unchanged.
 *
 * `multipleOf` and `pattern` keep `a`'s value when the two differ: a true
 * conjunction would need the least common multiple, or a lookahead regex
 * joining both patterns, and neither is worth carrying into the IR.
 *
 * Not for the parameter `$ref` fallback in extractParams: keywords written
 * beside a `$ref` override the target's there, which is a different operation.
 */
export function combineConstraints(a: Constraints | undefined, b: Constraints | undefined): Constraints | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: Constraints = { ...a, ...b };
  for (const key of MIN_KEYS) {
    const [x, y] = [a[key], b[key]];
    if (x !== undefined && y !== undefined) out[key] = Math.max(x, y);
  }
  for (const key of MAX_KEYS) {
    const [x, y] = [a[key], b[key]];
    if (x !== undefined && y !== undefined) out[key] = Math.min(x, y);
  }
  const repeated = conjoinSchemaRules(a, b, out);
  if (repeated) out.allOf = repeated;
  if (a.uniqueItems || b.uniqueItems) out.uniqueItems = true;
  if (a.multipleOf !== undefined && b.multipleOf !== undefined) out.multipleOf = a.multipleOf;
  if (a.pattern !== undefined && b.pattern !== undefined) out.pattern = a.pattern;
  if (a.dependentRequired && b.dependentRequired) {
    out.dependentRequired = unionDependentRequired(a.dependentRequired, b.dependentRequired);
  }
  return out;
}

/** Per-property union of two `dependentRequired` maps, deduplicated and keeping `a`'s order first. */
function unionDependentRequired(a: Record<string, string[]>, b: Record<string, string[]>): Record<string, string[]> {
  const merged = new Map<string, string[]>();
  for (const [property, names] of Object.entries(a)) merged.set(property, [...names]);
  for (const [property, names] of Object.entries(b)) {
    const existing = merged.get(property);
    if (!existing) {
      merged.set(property, [...names]);
      continue;
    }
    for (const name of names) if (!existing.includes(name)) existing.push(name);
  }
  return Object.fromEntries(merged);
}

/**
 * Resolve one side's bound from `minimum` / `maximum` plus its `exclusive*`
 * companion into the OAS 3.1 shape: a numeric companion is the exclusive
 * bound itself, `true` turns the inclusive bound into the exclusive one, and
 * `false` or absent leaves the inclusive bound as is.
 */
function normalizeBound(inclusive: unknown, exclusive: unknown): { inclusive?: number; exclusive?: number } {
  const bound = typeof inclusive === 'number' ? inclusive : undefined;
  if (typeof exclusive === 'number') return { inclusive: bound, exclusive };
  if (exclusive === true) return { exclusive: bound };
  return { inclusive: bound };
}

/** Copy `dependentRequired` when it is an object whose values are string arrays; anything else is ignored. */
function readDependentRequired(value: unknown): Record<string, string[]> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries: [string, string[]][] = [];
  for (const [property, deps] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(deps) && deps.every((d): d is string => typeof d === 'string'))
      entries.push([property, [...deps]]);
  }
  // Object.fromEntries creates an own property for every key. Assigning
  // `out[property]` on a literal would instead set the prototype for a
  // dependency named `__proto__` and silently drop it.
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Narrow a raw `examples` value to a non-empty list, or undefined. Guards
 * against documents that put an OAS Example Object map (or anything else)
 * where JSON Schema expects an array, and against an empty list, so the IR
 * carries `examples` only when there is at least one value.
 */
export function nonEmptyExamples(value: unknown): unknown[] | undefined {
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}

/**
 * Pick the single `example` the IR carries: the document's own `example`
 * when it is set (including an explicit `null`), otherwise the first entry
 * of the resolved `examples` list.
 */
export function pickExample(example: unknown, examples: unknown[] | undefined): unknown {
  return example !== undefined ? example : examples?.[0];
}

/** One source of example values, e.g. a parameter's own declaration or its schema. */
export interface ExampleSource {
  example: unknown;
  examples: unknown[] | undefined;
}

/**
 * Resolve `example` and `examples` across ordered precedence levels: for a
 * parameter its own declaration, its inline schema, then the component its
 * `$ref` points at; for a field its own schema, then its `$ref` target.
 *
 * Each value walks the levels independently. `examples` is the first
 * non-empty list. `example` comes from the first level that has either an
 * `example` or a list, preferring that level's own `example` over its first
 * list entry — so a schema-level `example` can never mask the parameter's
 * own `examples` map. A level with neither falls through; an explicit
 * `null` is a value and stops the walk.
 */
export function resolveExamples(levels: ExampleSource[]): ExampleSource {
  let example: unknown;
  let examples: unknown[] | undefined;
  for (const level of levels) {
    if (examples === undefined) examples = level.examples;
    if (example === undefined) example = pickExample(level.example, level.examples);
  }
  return { example, examples };
}

/**
 * If a schema is a `$ref` into `components/schemas`, return the schema it
 * points at — the component `#/components/schemas/X` names, or the schema a
 * pointer deeper into one lands on (`schemaRefTarget`; #539). Used to
 * surface schema-level metadata (default, example, examples, deprecated,
 * description) that would otherwise be invisible at the field or parameter
 * level.
 *
 * Refs are not pre-resolved by the bundler (`dereference: false` in refs.ts),
 * so without this, a param like `schema: { $ref: '.../PaginationOrder' }`
 * silently loses the target's `default: desc` and the SDK stops emitting the
 * spec-mandated default value in generated method signatures.
 */
export function resolveComponentSchemaRef(
  schema: SchemaObject | undefined,
  componentSchemas: Record<string, SchemaObject> | undefined,
): SchemaObject | undefined {
  if (!schema || !componentSchemas) return undefined;
  return schemaRefTarget((schema as { $ref?: unknown }).$ref, componentSchemas);
}

export interface ExtractedSchemas {
  models: Model[];
  enums: Enum[];
}

/** An enum component as `extractSchemas` reads it: its `components/schemas` key as written, and the `Enum` built from it under the name the key resolves to. */
interface EnumComponent {
  key: string;
  definition: Enum;
}

/** Component keys as a warning names them: each quoted, in the default string order (UTF-16 code units), never the document's. */
function quotedKeys(keys: readonly string[]): string {
  return [...keys]
    .sort()
    .map((key) => `"${key}"`)
    .join(', ');
}

/**
 * What two enum components that resolve to one name must agree on to be one
 * `Enum`: their members, each with its deprecation and in any order
 * (`enumShapeKey`, the shape two inline enums share a name on), the enum's
 * own `deprecated` and its `default`. Its text, link and `x-*` keys, and a
 * member's text, are documentation, not shape, and so is whether the
 * component admits `null`: that is each reference's (`componentTypeRef`),
 * never the `Enum`'s.
 */
function enumComponentShape(definition: Enum): string {
  return JSON.stringify([enumShapeKey(definition.values), definition.deprecated === true, definition.default ?? null]);
}

/**
 * The one `Enum` each name keeps, in the order the names first appear, with
 * the keys that resolve to it. Two enum components whose keys resolve to
 * one name — `Size` and `Sizes`, which `cleanSchemaName` both reads as
 * `Size`, or `Note` and `note` — are one `Enum`, as two object components
 * are one model: the definition with more values, and among those of equal
 * count the one whose key sorts first in the default string order (UTF-16
 * code units) — never the first in the document, so the reversed document
 * keeps the same one. Definitions that agree (`enumComponentShape`) fold
 * silently, the kept one's documentation standing; one that differs from
 * the kept one is reported before it is dropped, and a `$ref` to its key is
 * still typed as the enum of that name, with the nullability its own
 * schema declares (`componentTypeRef`). #668: each key pushed an `Enum` of
 * its own, so `spec.enums` held two `Size` entries, unreported, and a
 * reader that indexes the enums by name, as the differ does (`diffEnums`),
 * kept whichever came last.
 */
function foldEnumComponents(components: readonly EnumComponent[]): Array<{ definition: Enum; keys: string[] }> {
  const byName = new Map<string, EnumComponent[]>();
  for (const component of components) {
    const group = byName.get(component.definition.name);
    if (group) group.push(component);
    else byName.set(component.definition.name, [component]);
  }
  return [...byName.values()].map((group) => {
    const ordered = [...group].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const kept = ordered.reduce((best, candidate) =>
      candidate.definition.values.length > best.definition.values.length ? candidate : best,
    );
    for (const other of ordered) {
      if (other === kept || enumComponentShape(other.definition) === enumComponentShape(kept.definition)) continue;
      const reason =
        kept.definition.values.length > other.definition.values.length
          ? 'the one with more values'
          : 'the first key in string order';
      console.warn(
        `[oagen] Warning: Component schemas "${kept.key}" and "${other.key}" both resolve to the enum "${kept.definition.name}" with different values, default or deprecation (${kept.definition.values.length} vs ${other.definition.values.length} values) — keeping "${kept.key}", ${reason}`,
      );
    }
    return { definition: kept.definition, keys: ordered.map(({ key }) => key) };
  });
}

export function extractSchemas(
  schemas: Record<string, SchemaObject> | undefined,
  options?: SchemaExtractionOptions,
): ExtractedSchemas {
  const enums: Enum[] = [];
  // The document's reading of what stands beside a `$ref` (`namedSchema`).
  const version = (options?.document as { openapi?: unknown } | undefined)?.openapi;
  activeRefSiblings = siblingDocsMode(typeof version === 'string' ? version : undefined);

  if (!schemas) {
    // No components, so no name transform is activated for this document;
    // the titles are resolved here as they will be when the operations are
    // typed, without one.
    markContestedTitles(options?.document);
    return { models: [], enums };
  }

  // Record the raw component keys first so every resolveSchemaName() call
  // below (including the collision probe) can tell a real component key from
  // a name oagen synthesised.
  activeComponentSchemaKeys = new Set(Object.keys(schemas));
  activeComponentSchemas = schemas;
  // A new document: the references an `allOf` merge inherits from a
  // component's property (`inheritedModelRefsOf`) are recorded per document,
  // and so are the unions whose uncarried `properties` were reported; the
  // declarations the merges combine (`combineDeclarations`) depend on these
  // components, so they are combined afresh too.
  resetInheritedModelRefs();
  resetCombinedDeclarations();
  resetFoldedSchemas();
  resetNullVotes();
  resetFoldWarnings();
  // No type list is known to be unreadable yet (`markUnreadTypeLists`).
  unreadTypeLists = new WeakSet();

  // Build collision-safe transform if provided. The transform is probed with
  // the same (cleaned, raw) pair resolveSchemaName() will hand it, so a
  // transform that keys off the original spelling is collision-checked on the
  // names it will actually produce. Collisions are tracked by raw key: two raw
  // keys may clean to the same name yet transform to different ones (e.g.
  // `Users`/`User` with an originalName-based transform), and marking the
  // shared cleaned name unsafe would wrongly disable the transform for both.
  if (options?.schemaNameTransform) {
    const transform = options.schemaNameTransform;
    const transformedToRawKeys = new Map<string, string[]>();
    for (const raw of Object.keys(schemas)) {
      const transformed = transform(cleanSchemaName(toPascalCase(raw)), raw);
      if (!transformedToRawKeys.has(transformed)) transformedToRawKeys.set(transformed, []);
      transformedToRawKeys.get(transformed)!.push(raw);
    }
    // Raw keys whose transformed output is shared with another raw key, plus
    // their cleaned names. Component keys are guarded by raw key; synthesised
    // names (no originalName) keep the cleaned-name guard they always had.
    const unsafeRawKeys = new Set<string>();
    const unsafeCleanedNames = new Set<string>();
    for (const [, rawKeys] of transformedToRawKeys) {
      if (rawKeys.length > 1) {
        for (const raw of rawKeys) {
          unsafeRawKeys.add(raw);
          unsafeCleanedNames.add(cleanSchemaName(toPascalCase(raw)));
        }
      }
    }
    activeSchemaNameTransform = (name: string, originalName?: string) => {
      const unsafe = originalName !== undefined ? unsafeRawKeys.has(originalName) : unsafeCleanedNames.has(name);
      return unsafe ? name : transform(name, originalName);
    };
  } else {
    activeSchemaNameTransform = null;
  }

  // Before any field is typed: which title-mapped variants must not keep
  // their title because another shape takes it under the same root. Decided
  // with the name transform active, since the titles are compared by the
  // names they resolve to. The component schemas are read as one root; every
  // other inline schema of the document is a root of its own.
  markContestedTitles(options?.document ?? { components: { schemas } });

  // What kind of component each key is, decided before any TypeRef is built
  // (`decideComponentKinds`) — and once more when a type list cannot be read
  // as the union of its per-type copies, so that the component it types
  // keeps the model it always was (`markUnreadTypeLists`; #730). The lists
  // are rehearsed with the enum, primitive and alias components known, and
  // every other `$ref` a plain model reference: no array component is
  // planned yet.
  decideComponentKinds(schemas);
  if (markUnreadTypeLists(schemas)) decideComponentKinds(schemas);

  // The array components, planned once the sets above are complete, in
  // rounds until the plans settle. Every tree starts under `item`. A round
  // registers every tree under its current context — so a `$ref` to an
  // array component resolves to its array in every rehearsal, the typing the
  // real pass uses, which tells `{ value: { $ref: Notes } }` from `{ value:
  // { $ref: Note } }` as `array<Note>` and `Note` — reads every name every
  // other entry takes (`componentMints`) and every tree's names under its
  // context (`arrayComponentMints`; the names a tree mints are read with
  // none registered, so another component's items are never counted as its
  // own), then decides the trees one at a time in the order of their keys
  // sorted by code point — never the document's — each against every
  // component and every other tree's current names (`planArrayComponent`),
  // re-registering a tree that moves so the trees after it resolve its
  // items under its new name. A round that moves nothing is the last: every
  // shape was then compared under the names the plans settle on, so a tree
  // whose items reference another tree is never shared on a provisional
  // name (`array<PaletteItem>`) that the other tree then steps away from
  // (`array<PaletteItemItem>`), and no two trees end on one name for
  // different shapes, whatever the document's order. A `$ref` to an array
  // component — from a component field, a named union's variant, an
  // operation or a webhook — is then typed from its plan, by the key it
  // names.
  activeArrayComponentPlans = new Map();
  // The discriminated variants' names, decided before the array components
  // are planned: an array component's items step around them
  // (`componentMints`), as they step around every other entry's names. They
  // are decided with no plan in place, every variant read under the name
  // its const derives.
  activeDispatcherVariantPlans = new Map();
  activeDispatcherVariantPlans = planDispatcherVariants(schemas);
  // Planned with them, as a tree of its own: the `array` a model component
  // names beside its object (#730), whose items are named under the model
  // as an array component's are under the component, and step around the
  // same names. Its plan is the model's (`MultiTypeModelOwner.items`), not
  // an array component's: a `$ref` to the key is the model beside its other
  // types.
  const memberOwners = new Map(
    [...activeMultiTypeModels.values()].flatMap(({ owner }) => {
      const member = multiTypeArrayMember(owner);
      return member ? [[owner.key, { owner, member }] as const] : [];
    }),
  );
  const arrayComponents = [
    ...Object.entries(schemas).filter(
      ([, schema]) => !isEnumComponentSchema(schema) && isArrayComponentEntry(schema, schemas),
    ),
    ...[...memberOwners].map(([key, { member }]) => [key, member] as [string, SchemaObject]),
  ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (arrayComponents.length > 0) {
    const contexts = new Map(arrayComponents.map(([key]) => [key, 'item']));
    const plan = (key: string, schema: SchemaObject): void => {
      const planned = arrayComponentPlan(key, schema, contexts.get(key)!);
      const owner = memberOwners.get(key)?.owner;
      if (owner) owner.items = planned;
      else activeArrayComponentPlans.set(key, planned);
    };
    const register = (): void => {
      activeArrayComponentPlans = new Map();
      for (const [key, schema] of arrayComponents) plan(key, schema);
    };
    let settled = false;
    for (let round = 0; round < MAX_ARRAY_COMPONENT_ROUNDS && !settled; round++) {
      register();
      const minted = new Map(
        Object.entries(schemas).map(([key, schema]) => [key, componentMints(key, schema, schemas)] as const),
      );
      const current = new Map(
        arrayComponents.map(
          ([key, schema]) =>
            [key, arrayComponentMints(resolveSchemaName(key), schema, schemas, contexts.get(key)!)] as const,
        ),
      );
      settled = true;
      for (const [key, schema] of arrayComponents) {
        const name = resolveSchemaName(key);
        const own =
          contexts.get(key) === 'item' ? current.get(key)! : arrayComponentMints(name, schema, schemas, 'item');
        const others = new Map(current);
        others.delete(key);
        const context = planArrayComponent(name, schema, schemas, own, others, minted);
        if (context === contexts.get(key)) continue;
        settled = false;
        contexts.set(key, context);
        plan(key, schema);
        current.set(key, arrayComponentMints(name, schema, schemas, context));
      }
    }
    if (!settled) {
      console.warn(
        `[oagen] Warning: The item names of the array components did not settle in ${MAX_ARRAY_COMPONENT_ROUNDS} rounds — keeping the last decision`,
      );
    }
    register();
  }

  const modelsByCleanName = new Map<string, Model>();
  // Keep the model with more fields when names collide after cleaning
  // (two raw keys cleaning to one name), or when two inline models — a
  // discriminated-allOf variant's, a named union's, an array component's
  // items' — take one name.
  const keepLarger = (model: Model): void => {
    const existing = modelsByCleanName.get(model.name);
    if (!existing || model.fields.length > existing.fields.length) modelsByCleanName.set(model.name, model);
  };
  // The key whose own model holds each name, so two keys that resolve to
  // one name are told apart from a component and a variant of its own. Two
  // such keys are one model only when their shapes agree
  // (`modelFingerprint`: fields, types, limits); equal field counts say
  // nothing, so a definition that differs is reported before it is dropped,
  // as `keepLargestByName` reports one.
  const componentKeysByName = new Map<string, string>();
  const keepComponent = (key: string, model: Model): void => {
    const other = componentKeysByName.get(model.name);
    const existing = modelsByCleanName.get(model.name);
    if (other !== undefined && existing && modelFingerprint(existing) !== modelFingerprint(model)) {
      const kept =
        model.fields.length > existing.fields.length
          ? 'keeping the one with more fields'
          : 'keeping the first definition';
      console.warn(
        `[oagen] Warning: Component schemas "${other}" and "${key}" both resolve to "${model.name}" with different fields or field types (${existing.fields.length} vs ${model.fields.length}) — ${kept}`,
      );
    }
    if (other === undefined) componentKeysByName.set(model.name, key);
    keepLarger(model);
  };
  // Every enum component with its key, folded to one `Enum` per name once
  // all are read (`foldEnumComponents`), so which definition a name keeps
  // never depends on the order the document lists the keys in.
  const enumComponents: EnumComponent[] = [];
  // Every key whose own model is built under each name, for the report of a
  // name a model component and an enum component both resolve to.
  const modelComponentKeys = new Map<string, string[]>();
  const parents = parentDispatches(schemas, activeRefSiblings === 'override');

  for (const [name, schema] of Object.entries(schemas)) {
    const pascalName = resolveSchemaName(name);
    // A typing `anyOf` the component does not read beside its `oneOf`
    // (`warnOnUnreadUnion`); a composed component reads both as members.
    if (!composesComponentModel(schema)) warnOnUnreadUnion(schema, name);

    if (isEnumComponentSchema(schema)) {
      enumComponents.push({ key: name, definition: extractEnum(pascalName, schema) });
    } else if (activeArrayComponentPlans.has(name)) {
      // No model of its own: a `$ref` to it is the array (`arrayComponentTypeRef`).
      for (const inlineModel of extractArrayComponentModels(name, schemas)) keepLarger(inlineModel);
    } else if (activePrimitiveComponentKeys.has(name)) {
      // No model of its own either: a `$ref` to it is the primitive,
      // literal, union of primitives or `unknown` it declares (#512, #569).
      // No site types the component under a name, so a component that an
      // empty `oneOf`, `anyOf` or `allOf` leaves without a type is
      // reported here, one time, by its key.
      warnOnEmptyComposition(schema, name);
    } else if (activeEnumAliasKeys.has(name)) {
      // Nor an alias of an enum component (#560): a `$ref` to it is the
      // enum it names, which keeps its own `Enum`.
    } else {
      // A bare `$ref` to a component that becomes a model is a model of its
      // own carrying that component's fields, as `allOf: [{ $ref }]` is
      // (`composesComponentModel`; #618). One whose chain of `$ref`s
      // returns to itself, or names no component, carries nothing: it is
      // the fieldless model it always was, reported once, here, in the one
      // pass that is no rehearsal (`componentMints` runs `extractModel`
      // under `rehearse`, which drops warnings).
      if (bareRefNamesNothing(schema, schemas)) {
        console.warn(
          `[oagen] Warning: Component schema "${name}" is a $ref that resolves to no component (a chain of $refs that returns to itself, or a $ref no component answers) — reading it as a model with no fields`,
        );
      }
      const model = extractModel(pascalName, schema, schemas);
      const parent = parents.get(schema);
      if (parent && !model.discriminator && !model.variants) {
        const mapping = Object.fromEntries([...parent.mapping].map(([value, key]) => [value, resolveSchemaName(key)]));
        model.discriminator = { property: parent.property, mapping, allOfParent: true };
      } else if (schema.$ref && parents.size && !model.discriminator) {
        // Find the original declaration, independent of descriptive
        // siblings on this alias or an intermediate reference.
        const target = parents.get(namedSchema(schema, schemas, 'ignore'));
        if (target) dispatchAliases.set(model, resolveSchemaName(target.key));
      }
      keepComponent(name, model);
      modelComponentKeys.set(pascalName, [...(modelComponentKeys.get(pascalName) ?? []), name]);

      // With what the other types of a component that is a model beside
      // them reference: its `array` member's inline items (#730).
      for (const inlineModel of [
        ...extractDiscriminatedAllOfVariantModels(schema, pascalName, schemas),
        ...extractNamedUnionVariantModels(schema, pascalName, schemas),
        ...multiTypeMemberModels(name, schemas),
      ]) {
        keepLarger(inlineModel);
      }
    }
  }

  // One `Enum` per name (#668: `Size` and `Sizes`, two enum components that
  // resolve to `Size`, were two `Size` entries). A name a model component
  // holds as well keeps both, since each `$ref` is typed as the component
  // its key names — `{ $ref: Size }` the model, `{ $ref: Sizes }` the enum
  // — and is reported, because the two reach an emitter under one name.
  for (const { definition, keys } of foldEnumComponents(enumComponents)) {
    enums.push(definition);
    const modelKeys = modelComponentKeys.get(definition.name);
    if (modelKeys !== undefined) {
      console.warn(
        `[oagen] Warning: Component schemas ${quotedKeys(modelKeys)} (a model) and ${quotedKeys(keys)} (an enum) both resolve to "${definition.name}" — keeping both, each $ref typed as the component it names; a schemaNameTransform can give one a name of its own`,
      );
    }
  }

  const models = [...modelsByCleanName.values()];

  // Collect inline models from nested object/oneOf properties
  // that schemaToTypeRef created model refs for but weren't extracted
  const modelNames = new Set(models.map((m) => m.name));
  const inlineQueue: Model[] = [...models];
  while (inlineQueue.length > 0) {
    const model = inlineQueue.pop()!;
    for (const field of model.fields) {
      collectNestedInlineModels(field.type, field.name, model.name, schemas ?? {}, models, modelNames, inlineQueue);
    }
  }

  // Collect inline enums from model fields and named-union variants. One
  // whose name a model extracted here owns (`Pet.kind` beside a `PetKind`
  // object) is left on its ref: `collectInlineEnumsFromModels` promotes it
  // under a distinct name once every model is known, as it does any clash.
  for (const model of models) {
    collectInlineEnums(model, enums, modelNames);
  }
  // ...and from every array component's items, which no model holds: the
  // reference side types them, so an array of an inline enum lifts its enum
  // whether or not anything refers to the component, as a named union's
  // variant enum lifts through `variants`.
  for (const name of activeArrayComponentPlans.keys()) {
    const ref = arrayComponentTypeRef(name);
    if (ref) {
      options?.arrayTypes?.set(name, ref);
      collectInlineEnumFromRef(ref, enums, new Set(enums.map((e) => e.name)));
    }
  }
  // ...and from the other types of every model component that admits some
  // beside its object, which no model holds either (#730).
  for (const key of memberOwners.keys()) {
    const ref = componentTypeRef(key);
    options?.arrayTypes?.set(key, ref);
    collectInlineEnumFromRef(ref, enums, new Set(enums.map((e) => e.name)));
  }

  // NOTE: activeSchemaNameTransform is intentionally NOT cleared here.
  // extractOperations() calls schemaToTypeRef() for $ref resolution and
  // needs the same transform active. parseSpec() calls clearSchemaNameTransform()
  // after all extraction is complete.
  activeNamedUnionMemo = null;
  return { models, enums };
}

/**
 * Report a component that is `unknown` because it writes an empty `oneOf`,
 * `anyOf` or `allOf`: `Nothing: { oneOf: [] }`. A site with that schema
 * gets the same warning from the type builder, with the name of the site.
 * A `$ref` to a component that declares no type is typed with no name
 * (`componentTypeRef`), so no site reports it. The component is the
 * place, and `extractSchemas` reports it one time, in the pass that is no
 * rehearsal. A component that declares no type and has no empty list
 * (`Anything: { description }`, `Metadata: { allOf: [{ description }] }`)
 * says so on purpose and gets no warning, as before.
 *
 * The type builder decides if the schema is reported: the function types
 * the schema under the key and leaves no trace (`typedLeavingNoTrace`).
 * So the component gets the warning exactly when the same schema at a site
 * gets it, through each wrapper that the builder reads through: `Nothing:
 * { oneOf: [{ oneOf: [] }, { type: 'null' }] }` is `nullable<unknown>`,
 * and it is reported as `{ oneOf: [] }` is (Greptile, #852 review: the
 * test read the schema as written, so a nullable wrapper around the empty
 * list had no warning). An alias has no empty list of its own, so only
 * the component that it names is reported.
 */
function warnOnEmptyComposition(schema: SchemaObject, key: string): void {
  if (!isSchemaObject(schema) || !writesEmptyComposition(schema)) return;
  if (!typedLeavingNoTrace(schema, key).reported) return;
  console.warn(`[oagen] Warning: Unknown schema shape treated as unknown (context: ${key})`);
}

/**
 * Whether a schema writes an empty `oneOf`, `anyOf` or `allOf`
 * (`isEmptyComposition`), by itself or in a member of one of the three
 * lists, at each depth: `{ allOf: [{ oneOf: [] }] }` is `unknown` because
 * of the list of its member.
 */
function writesEmptyComposition(schema: SchemaObject, seen: Set<SchemaObject> = new Set()): boolean {
  if (!isSchemaObject(schema) || seen.has(schema)) return false;
  seen.add(schema);
  return [schema.oneOf, schema.anyOf, schema.allOf].some(
    (list) =>
      isEmptyComposition(list) || (Array.isArray(list) && list.some((member) => writesEmptyComposition(member, seen))),
  );
}

/**
 * Decide what kind of component each `components/schemas` key is, for the
 * document `extractSchemas` is reading, before any TypeRef is built: the
 * per-document sets every `$ref` is typed by (`componentTypeRef`).
 */
function decideComponentKinds(schemas: Record<string, SchemaObject>): void {
  // Pre-compute the set of keys whose component schema is an enum so
  // schemaToTypeRef() can classify `$ref` targets correctly. Built in a separate
  // pass because the per-schema loop mutates models/enums and we want this map
  // available before any TypeRef is resolved (operations + nested fields both
  // call schemaToTypeRef during extraction). By the key a `$ref` names, never
  // the name it resolves to, which two keys can share (#668).
  activeEnumComponentKeys = new Set();
  activeNullableEnumComponentKeys = new Set();
  activeNullableModelComponentKeys = new Set();
  activeNamedUnionMemo = { plans: new WeakMap(), shapes: new WeakMap(), variantEntries: new WeakMap() };
  // The primitive components, by key, before any TypeRef is built: a `$ref`
  // to one is the primitive, literal, union of primitives or `unknown` it
  // declares wherever it is typed, an array component's items included.
  activePrimitiveComponentKeys = new Set(
    Object.entries(schemas)
      .filter(([, schema]) => !isEnumComponentSchema(schema) && isPrimitiveComponentEntry(schema, schemas))
      .map(([key]) => key),
  );
  // The aliases of enum components, by key, before any TypeRef is built: a
  // `$ref` to one is the enum it names wherever it is typed (#560). Only
  // an entry whose chain passes a `$ref` (`isEnumComponentAlias`): one
  // that declares its own enum, inside whatever wrapper, is the enum
  // (#606), and one that declares none is a model.
  activeEnumAliasKeys = new Set(
    Object.entries(schemas)
      .filter(([, schema]) => isEnumComponentAlias(schema, schemas))
      .map(([key]) => key),
  );
  // The model components that admit other types beside their object, by
  // key, before any TypeRef is built: a `$ref` to one is its model in a
  // union with those types wherever it is typed (#730). The component that
  // declares the type list and every alias of it share one owner.
  activeMultiTypeModels = new Map();
  const multiTypeOwners = new Map<string, MultiTypeModelOwner>();
  for (const key of Object.keys(schemas)) {
    const named = multiTypeModelChain(key, schemas);
    const ownerKey = named?.owner;
    const declared = ownerKey === undefined ? undefined : multiTypeModelDeclaration(schemas[ownerKey]!);
    if (!named || ownerKey === undefined || !declared) continue;
    const owner = multiTypeOwners.get(ownerKey) ?? {
      key: ownerKey,
      name: resolveSchemaName(ownerKey),
      declaration: declared.declaration,
      others: new Set(declared.others),
      warnedSelfReference: false,
    };
    multiTypeOwners.set(ownerKey, owner);
    activeMultiTypeModels.set(key, { chain: named.chain, owner, others: new Set(named.others) });
  }
  for (const [name, schema] of Object.entries(schemas)) {
    // An enum component is read on the schema it declares its members on
    // (`enumComponentDeclaration`): through an `allOf` wrapper, the
    // member's own nullability is the enum's unless the `allOf` vetoes it
    // (`enumComponentAdmitsNull`; #716), and the wrapper's OAS 3.0
    // `nullable: true` declares nothing.
    const declaration = enumComponentDeclaration(schema);
    if (declaration) {
      activeEnumComponentKeys.add(name);
      if (enumComponentAdmitsNull(schema)) activeNullableEnumComponentKeys.add(name);
    } else if (
      // A named union's `null` variant, or the `null` an object component
      // declares on itself or on the component it is an alias of (#615),
      // rides on every reference to the model (`componentTypeRef`), since
      // the model built for it carries no wrapper.
      isNullableModelComponentEntry(schema, schemas) &&
      // A nullable wrapper around an array, a primitive or a `$ref` to an
      // enum is no union but an array or primitive component, or an alias
      // of the enum (#560), which a `$ref` names by its key and types with
      // the component's own wrapper, as the schema written inline is typed.
      !isArrayComponentEntry(schema, schemas) &&
      !activePrimitiveComponentKeys.has(name) &&
      !activeEnumAliasKeys.has(name)
    ) {
      activeNullableModelComponentKeys.add(name);
    }
  }
}

/** Clear the module-level schemaNameTransform. Called by parseSpec() after all extraction phases. */
export function clearSchemaNameTransform(): void {
  activeSchemaNameTransform = null;
  activeEnumComponentKeys = new Set();
  activeNullableEnumComponentKeys = new Set();
  activeNullableModelComponentKeys = new Set();
  activeComponentSchemaKeys = new Set();
  activeComponentSchemas = undefined;
  activeRefSiblings = siblingDocsMode(undefined);
  activeNamedUnionMemo = null;
  activeArrayComponentPlans = new Map();
  activeMultiTypeModels = new Map();
  unreadTypeLists = new WeakSet();
  activePrimitiveComponentKeys = new Set();
  activeEnumAliasKeys = new Set();
  activeDispatcherVariantPlans = new Map();
  resetCombinedDeclarations();
  resetFoldedSchemas();
  resetNullVotes();
  markContestedTitles(undefined);
}

/**
 * Walk a single TypeRef and extract inline enum refs as top-level enum definitions.
 * Shared by both schemas.ts (field-level) and parse.ts (model-level) collection passes.
 *
 * The lifted `Enum` carries the `description` and link its schema declared
 * and each value's own `description` and `deprecated` (recorded against the
 * ref by `inlineEnumRef`), like a component enum. This is the one place an
 * inline enum becomes an `Enum`, whatever declared it — a property, a
 * parameter, a response header, a request, response, error or secondary
 * body, a webhook parameter or payload — so every site documents its enum
 * by one rule. The first ref lifted under a name decides the enum, its
 * `description`, link and value documentation included — the same
 * first-wins rule `seen` applies to the values — so a key is absent when
 * that schema declared no text or usable link, even if a later same-named
 * one does.
 */
export function collectInlineEnumFromRef(ref: TypeRef, enums: Enum[], seen: Set<string>): void {
  walkTypeRef(ref, {
    enum: (r) => {
      if (r.values && !seen.has(r.name)) {
        seen.add(r.name);
        const description = inlineEnumDescriptionOf(r);
        const externalDocs = inlineEnumExternalDocsOf(r);
        const extensions = inlineEnumExtensionsOf(r);
        enums.push({
          name: r.name,
          ...(description !== undefined ? { description } : {}),
          values: enumValuesOf(r),
          ...(externalDocs ? { externalDocs } : {}),
          ...(extensions ? { extensions } : {}),
        });
      }
    },
  });
}

/**
 * Walk a model's type refs (its fields' types and, for a named union, its
 * variants) and extract inline enum refs as top-level enum definitions,
 * skipping one whose name is in `modelNames`: an inline enum is never
 * promoted under a model's name, and the collision-aware model pass
 * (`collectInlineEnumsFromModels`) renames and promotes that one later —
 * or shares a component enum of its name and members, which the document
 * declared beside the model. There the IR does declare a model and an
 * enum under one name: a model component and an
 * enum component whose keys resolve to one name — `Size: { type: 'object',
 * properties }` beside `Sizes: { type: 'string', enum }`, both `Size`
 * (#668) — are both kept, a `Size` in `models` and a `Size` in `enums`,
 * since each `$ref` is typed as the component its key names, and reported
 * by `extractSchemas`: `[oagen] Warning: Component schemas "Size" (a
 * model) and "Sizes" (an enum) both resolve to "Size" — keeping both, each
 * $ref typed as the component it names; a schemaNameTransform can give one
 * a name of its own`. A `schemaNameTransform` that returns another name
 * for one of the keys (its `originalName`) parts the two.
 * This ensures type alias files are generated for inline enums.
 */
function collectInlineEnums(model: Model, enums: Enum[], modelNames: ReadonlySet<string>): void {
  const seen = new Set(enums.map((e) => e.name));
  for (const ref of collectModelTypeRefs(model)) {
    walkTypeRef(ref, {
      enum: (r) => {
        if (!modelNames.has(r.name)) collectInlineEnumFromRef(r, enums, seen);
      },
    });
  }
}

/**
 * Walk a TypeRef tree and extract inline models for any model refs that point
 * to schemas with inline object properties (not in components/schemas).
 * This handles nested objects like `totp: { oneOf: [{ type: object, properties: {...} }] }`
 * that schemaToTypeRef turns into model refs but aren't extracted from components.
 */
function collectNestedInlineModels(
  ref: TypeRef,
  fieldName: string,
  parentModelName: string,
  schemas: Record<string, SchemaObject>,
  models: Model[],
  modelNames: Set<string>,
  queue: Model[],
): void {
  // `extractNestedSchema` names what it extracts from the ref it is handed, so
  // it is only right for refs the field schema produces directly — its own
  // object, its array items, or its union variants. A ref deeper in the tree
  // (the items of a variant's array member, a nested union) is named from its
  // enclosing variant; handing it over here would re-derive the variants'
  // names from it and register them under the wrong names. Those models come
  // from the field extractor, which names them by construction.
  const directRefs = directModelRefNames(ref);
  walkTypeRef(ref, {
    model: (modelRef) => {
      if (modelNames.has(modelRef.name)) return; // already extracted
      if (!directRefs.has(modelRef.name)) return; // nested under a variant — field extractor's
      // Check if this model name corresponds to a component schema
      // by checking all possible original names that would map to this PascalCase name
      const isComponent = Object.keys(schemas).some((k) => resolveSchemaName(k) === modelRef.name);
      if (isComponent) return; // will be extracted from components

      // This is a reference to a nested inline model that wasn't extracted.
      // Look up the field schema in the parent model's component schema to extract it.
      const parentSchema = findSchemaByName(parentModelName, schemas);
      if (!parentSchema) return;

      // The declaration the field was typed from, never another member's.
      const fieldSchema = componentFieldSchema(fieldName, parentModelName, parentSchema, schemas);
      if (!fieldSchema) return;

      // Extract inline models from the field schema. A union's variants are
      // named from the field's own qualified name — `extractModel` and
      // `extractAllOfModel` type every field of a component, inherited ones
      // included, under the component — which is also variant 0's name
      // unless variant 0 took its title (`CircleDrawingShape`). Rebuild the
      // base from the field rather than reading it off the ref, and keep the
      // ref as the base only if the rebuilt one does not reproduce it. The
      // variants also step around the names the component's other properties
      // mint, as the field's TypeRef did, so derive that set from the same
      // sibling set `extractModel` typed the field with.
      const reserved = reservedInlineNames(fieldName, collectProperties(parentSchema, schemas), parentModelName);
      const baseName = unionBaseName(modelRef.name, fieldName, fieldSchema, parentModelName, reserved);
      if (baseName === null) return; // a union's non-object variant — field extractor's
      const extracted = extractNestedSchema(baseName, fieldSchema, schemas, reserved);
      for (const m of extracted) {
        if (!modelNames.has(m.name)) {
          models.push(m);
          modelNames.add(m.name);
          queue.push(m); // re-scan for deeper nesting
          // Remembered by the field it was read from, so the field's site
          // can claim it by origin rather than by name when the field
          // extractor's copy of the same schema is settled
          // (`fieldInlineModelBundles`): `Foo.barThing` and `FooBar.thing`
          // both spell `FooBarThing`, and only one of them is lifted.
          recordLiftedFieldModel(parentModelName, fieldName, m);
        }
      }
    },
  });
}

/**
 * The base name `extractNestedSchema` should name a field's `oneOf` variants
 * from: `refName` itself (the ref the walk is resolving) for every non-union
 * field, and for a union field the field's qualified inline name when naming
 * the inline object variants from it yields `refName`. Null for a union
 * field whose inline object variants are not named `refName`: the ref was
 * minted for one of the union's other variants — a nullable wrapper around
 * an object, an `allOf`, a nested union — which `schemaToTypeRef` typed under
 * a context of its own (`nonObjectVariantContexts`) and which only the field
 * extractor materializes; naming the union's object variants from such a ref
 * would register variant 0's fields under the other variant's name.
 */
function unionBaseName(
  refName: string,
  fieldName: string,
  fieldSchema: SchemaObject,
  parentModelName: string,
  reserved: ReadonlySet<string>,
): string | null {
  // An empty `oneOf` is no union: the field is read from its other keywords
  // (`isEmptyComposition`). Before, the object of such a field went to the
  // field extractor, and its model had another place in the list.
  if (!fieldSchema.oneOf || isEmptyComposition(fieldSchema.oneOf)) return refName;
  const fromField = qualifyInlineModelName(toPascalCase(fieldName), parentModelName);
  const names = [...nameInlineVariants(fieldSchema, fromField, reserved).values()];
  return names.includes(refName) ? fromField : null;
}

/**
 * The model refs a field's TypeRef produces directly: the ref itself, the
 * items of a (possibly nullable) array, or each (possibly nullable) variant of
 * a union — the shapes `extractNestedSchema` can name from a ref. Refs nested
 * any deeper are excluded.
 */
function directModelRefNames(ref: TypeRef): Set<string> {
  const names = new Set<string>();
  let root = ref;
  while (root.kind === 'nullable' || root.kind === 'array') {
    root = root.kind === 'nullable' ? root.inner : root.items;
  }
  const leaves = root.kind === 'union' ? root.variants : [root];
  for (const leaf of leaves) {
    const inner = leaf.kind === 'nullable' ? leaf.inner : leaf;
    if (inner.kind === 'model') names.add(inner.name);
  }
  return names;
}

/** Find a component schema by PascalCase name. */
function findSchemaByName(pascalName: string, schemas: Record<string, SchemaObject>): SchemaObject | null {
  for (const [k, v] of Object.entries(schemas)) {
    if (resolveSchemaName(k) === pascalName) return v;
  }
  return null;
}

/**
 * Every property a component schema's model has a field for, each with the
 * declarations it received (`PropertyDeclarations`), in field order: the one
 * answer to "which schema declares `x` for this component". The field
 * builders (`extractModel`, `extractAllOfModel`), the nested-model lookup
 * (`componentFieldSchema`, for `collectNestedInlineModels`) and the
 * component field pass (`extractInlineModelsFromSchemas`) all read it, so a
 * field and every model nested under it — an inline object, array items,
 * map values, a union's variants — are built from the same declaration. An
 * `allOf` component is read by `readComponentAllOf`; any other component
 * declares its own `properties` as always-applying and, with none, a pure
 * `oneOf`/`anyOf`'s variants' properties as branch-only — the flattening
 * `extractModel` gives such a union. A composed component — an `allOf`, or
 * a typing union beside properties of its own (`composesComponentModel`)
 * — is read by `readComponentAllOf`. `name` is the model's, for the
 * dispatcher detection a variant axis needs. An entry of `properties` that
 * declares no property — `false`, or a `$ref` that leads to it — is no
 * field of the model, here as in every reader of a `properties` map
 * (`isDeclaredProperty`; #746).
 */
export function componentPropertyLedger(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): Map<string, PropertyDeclarations> {
  const ledger = new Map<string, PropertyDeclarations>();
  if (composesComponentModel(schema)) {
    readComponentAllOf(name, schema, schemas, newComponentReading(ledger));
    return ledger;
  }
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    if (isDeclaredProperty(value, schemas)) declareProperty(ledger, key, value, null, false);
  }
  if (ledger.size === 0) {
    for (const variant of unionVariantsOf(schema) ?? []) {
      for (const [key, value] of Object.entries(variant.properties ?? {})) {
        if (isDeclaredProperty(value, schemas)) declareProperty(ledger, key, value, null, true);
      }
    }
  }
  return ledger;
}

/**
 * The schema `fieldName` of the component `schema` (resolved to `name`) is
 * typed from — `declaredComponentProperty` over `componentPropertyLedger` —
 * or `null` when the component's model has no such field. The nested-model
 * pass builds a field's inline models from this very declaration, so a
 * model it builds (`OuterChild`) has the fields the field's type was built
 * from: a member's when one always declares the field, a branch's only when
 * no member does (workos/oagen#359 review: the lookup walked the schema and
 * returned the first declaration it met, a branch's before a later member's).
 */
export function componentFieldSchema(
  fieldName: string,
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): SchemaObject | null {
  const entry = componentPropertyLedger(name, schema, schemas).get(fieldName);
  return entry ? declaredComponentProperty(entry) : null;
}

/**
 * Extract a model (and nested models) from an inline field schema. `reserved`
 * holds the inline names the field's sibling properties mint
 * (`reservedInlineNames`), which a `oneOf` variant must not take.
 */
function extractNestedSchema(
  name: string,
  schema: SchemaObject,
  schemas?: Record<string, SchemaObject>,
  reserved: ReadonlySet<string> = NO_RESERVED,
): Model[] {
  // Handle oneOf: extract each object variant as its own model. `name` is the
  // union's base name (the field's qualified inline name), and the variants
  // are named from it by `nameInlineVariants` — the one place that decides a
  // variant's name — so they match the union TypeRef and the field extractor
  // (`UserApiKeyOwner`, `CircleDrawingShape`, `DrawingShapeWithSide`, ...).
  // Same inline-object test as `schemaToTypeRef` and the field extractor, so
  // a `type: ['object', 'null']` variant is counted here too instead of
  // letting the next variant claim its name.
  //
  // One keyword types the schema (`classifyInlineSchema`, the order
  // `schemaToTypeRef` follows), so exactly one branch below runs: a schema
  // carrying both `items` and `properties` is an array here as it is there,
  // and never also an object model under the same name. `properties` beside
  // the composition that types the schema are folded into it first, as
  // `schemaToTypeRef` folds them, so the variants built here carry them.
  schema = foldSiblingProperties(schema);
  const kind = classifyInlineSchema(schema);
  if (kind === 'union' && schema.oneOf) {
    const models: Model[] = [];
    const variantNames = nameInlineVariants(schema, name, reserved);
    // A nullable wrapper (one non-null branch beside `null`) is the field's
    // schema: the model built from its branch takes the wrapper's `deprecated`,
    // limits and link (`collapsedNullableBranch`), exactly as the field
    // extractor builds the same model, so the two copies agree. A multi-variant
    // union, nullable or not, is not collapsed: every variant is built as
    // written.
    const branch = collapsedNullableBranch(schema);
    // A branch that a `const`, an `enum` or `items` types is no inline
    // object (`typedBeforeProperties`): the type of the field is the
    // literal, the enum or the array. The field extractor builds the models
    // of that type, as for the same wrapper without `properties`. Before,
    // this function built a model of the `properties` under the name of the
    // items of `oneOf: [{ properties, items }, { type: 'null' }]`. Then the
    // items had a numbered name, and the parser gave a warning.
    if (branch !== undefined && typedBeforeProperties(branch)) return models;

    for (const variant of schema.oneOf) {
      const variantName = variantNames.get(variant);
      if (variantName === undefined) continue;
      // Build the variant's fields under its own name: an inline object
      // nested under variant N is then referenced as `<VariantN>Child`
      // (`ThingShapeWithSideCenter`), which is the name the field extractor
      // materializes it under — not `<Variant0>Child`. The one builder of
      // the field extractor builds it, so the two copies agree (#918).
      models.push(buildInlineModel(variantName, branch ?? variant, schemas));
    }
    return models;
  }

  // Handle direct object
  if (kind === 'object' && schema.properties && (schema.type === 'object' || !schema.type)) {
    return [buildInlineModel(name, schema, schemas)];
  }

  // Handle array with inline items — typed, nullable, or `items` with no
  // `type`: `isArraySchema` is `classifyInlineSchema`'s answer once the
  // nullable type list is unwrapped, the same test `schemaToTypeRef` applied
  // when it named the ref. Only items it typed as an object are built here:
  // `properties` beside a `oneOf`/`anyOf` or `allOf` that types the items are
  // carried into that composition, whose models the field pass builds
  // (`extractComponentFieldModels`) — a model of the properties alone would
  // take their name.
  if (isArraySchema(schema) && schema.items?.properties && classifyInlineSchema(schema.items) === 'object') {
    return [buildInlineModel(name, schema.items, schemas)];
  }

  return [];
}

/**
 * The prefix a variant's `title` contributes to its name: the title trimmed
 * and PascalCased, or null when there is no title or it PascalCases to
 * nothing.
 */
function variantTitlePrefix(variant: SchemaObject): string | null {
  const title = typeof variant['title'] === 'string' ? variant['title'].trim() : '';
  return title ? toPascalCase(title) || null : null;
}

/** `<Prefix><Base>`, or `base` unchanged when it already starts with the prefix (no doubling). */
function prefixedVariantName(prefix: string, base: string): string {
  return base.startsWith(prefix) ? base : `${prefix}${base}`;
}

/**
 * The properties `variant` declares that no other inline object variant of
 * the same union declares, in the variant's own `properties` order.
 */
function distinguishingProperties(variant: SchemaObject, siblings: readonly SchemaObject[]): string[] {
  const declaredElsewhere = new Set<string>();
  for (const sibling of siblings) {
    if (sibling === variant) continue;
    for (const property of Object.keys(sibling.properties ?? {})) declaredElsewhere.add(property);
  }
  return Object.keys(variant.properties ?? {}).filter((property) => !declaredElsewhere.has(property));
}

/**
 * Name an inline object variant of a `oneOf`/`anyOf` that has no better
 * signal: it is not variant 0 (which keeps the union's base name) and no
 * const discriminator gave it a prefix. The name is derived from the
 * variant's own content, never from where it sits in the document (beyond
 * its position among the variants, which only the final counter reads), so
 * an SDK user can tell the variants apart and reordering them changes nothing
 * but which one is variant 0. In order, taking the first candidate that is
 * neither the base name nor a name already given to an earlier variant of
 * the same union:
 *
 *   1. the variant's `title` (trimmed and PascalCased): `<Title><Base>`
 *      (`CircleDrawingShape`), the same prefix form a const discriminator
 *      produces, including the rule that a base already starting with the
 *      prefix is not doubled (that candidate equals the base, so it falls
 *      through); a title an earlier variant already took falls through too;
 *   2. a distinguishing property — the first property, in the variant's own
 *      order, that it declares and no other inline object variant declares:
 *      `<Base>With<Property>` (`DrawingShapeWithSide`); a property that
 *      PascalCases to nothing is skipped;
 *   3. the position counter, `<Base><position + 1>` (`DrawingShape2`; behind
 *      `No` after a base that ends in a digit, `PetShapeV2No2`, see
 *      numberedName), which now remains only for variants whose property
 *      sets are identical, and which keeps counting past a taken name
 *      (`DrawingShape3`).
 *
 * Every candidate is also checked against `reserved`: the inline names the
 * parent's other properties mint (`reservedInlineNames`), so a variant can
 * never take a name another field's model already has — beside a
 * `shape_with_side` object, the `{ side }` variant of `shape` is not
 * `DrawingShapeWithSide` but the next candidate. Read from sibling names and
 * content only, so document order plays no part.
 *
 * `siblings` are the inline object variants of the union, this one included;
 * `emitted` are the names already given to the earlier ones, in order. Every
 * site that names a variant — the union TypeRef, the component-field,
 * request-body and response extractors, and `mintedInlineNames` — goes
 * through this function (via `nameInlineVariant`), so they cannot drift.
 */
export function nameUndiscriminatedVariant(
  variant: SchemaObject,
  siblings: readonly SchemaObject[],
  base: string,
  emitted: readonly string[],
  reserved: ReadonlySet<string> = NO_RESERVED,
): string {
  const taken = (candidate: string): boolean =>
    candidate === base || emitted.includes(candidate) || reserved.has(candidate);

  const titlePrefix = variantTitlePrefix(variant);
  if (titlePrefix !== null) {
    const candidate = prefixedVariantName(titlePrefix, base);
    if (!taken(candidate)) return candidate;
  }

  for (const property of distinguishingProperties(variant, siblings)) {
    const word = toPascalCase(property);
    if (!word) continue;
    const candidate = `${base}With${word}`;
    if (!taken(candidate)) return candidate;
  }

  for (let position = emitted.length + 1; ; position++) {
    const candidate = numberedName(base, position);
    if (!taken(candidate)) return candidate;
  }
}

/** No reserved names: for a union with no sibling properties (a request body or response that is itself a union). */
const NO_RESERVED: ReadonlySet<string> = new Set();

/** No inline variant names: for a union read before its variants are named (`titleMappedVariantNames`). */
const NO_INLINE_NAMES: ReadonlyMap<SchemaObject, string> = new Map();

/**
 * True when the union's inline object variants (two or more) each carry a
 * title and no two titles PascalCase to the same prefix: the one case in
 * which variant 0 is named from its title rather than keeping the base name.
 */
function allDistinctlyTitled(siblings: readonly SchemaObject[]): boolean {
  if (siblings.length < 2) return false;
  const prefixes = siblings.map(variantTitlePrefix);
  return prefixes.every((prefix) => prefix !== null) && new Set(prefixes).size === prefixes.length;
}

/**
 * The name of one inline object variant of a `oneOf`/`anyOf`, given the
 * union's base name (the field's qualified inline name, e.g. `ApiKeyOwner`),
 * the inline object variants of the union (`siblings`, this one included),
 * the names already given to the earlier variants (`emitted`, in order), and
 * the const-valued property that distinguishes the variants when there is
 * one (`deriveConstNamingDiscriminator`).
 *
 * Variant 0 keeps the bare base name: the union TypeRef and every extractor
 * reference it under that name, and a consumer's typed field keeps the name
 * it always had. Two exceptions: when the union has no const discriminator
 * and every variant carries a distinct title, variant 0 is named from its
 * title like the others (`CircleDrawingShape` beside `SquareDrawingShape`)
 * instead of being the only one left bare; and when the caller says the base
 * is already taken (`baseTaken`: a component schema that is itself the
 * union, whose own model holds the base name — `Model.variants`), variant 0
 * is named like every later variant (`CatPet`, `PetWithLivesLeft`, `Pet1`).
 * Whether the union is discriminated is read from the variants themselves
 * here, not from `discriminator`, so a caller forcing a property (an explicit
 * `discriminator:` without `mapping:`) still agrees with the extractors on
 * variant 0.
 *
 * A later variant takes `<ConstValue><Base>` from the discriminator
 * (`UserApiKeyOwner`) when the value PascalCases to something and the name is
 * neither the base, nor already emitted, nor minted by one of the parent's
 * other properties (`reserved`), and otherwise falls to
 * `nameUndiscriminatedVariant`: its title, a distinguishing property, then
 * the position counter, each checked the same way.
 */
export function nameInlineVariant(
  variant: SchemaObject,
  siblings: readonly SchemaObject[],
  base: string,
  emitted: readonly string[],
  discriminator: { property: string } | null,
  reserved: ReadonlySet<string> = NO_RESERVED,
  baseTaken = false,
): string {
  if (emitted.length === 0 && !baseTaken) {
    const undiscriminated = deriveConstNamingDiscriminator([...siblings]) === null;
    const titlePrefix = undiscriminated && allDistinctlyTitled(siblings) ? variantTitlePrefix(variant) : null;
    return titlePrefix === null ? base : prefixedVariantName(titlePrefix, base);
  }

  if (discriminator) {
    const constValue = getConstPropertyValue(variant, discriminator.property);
    const prefix = constValue ? toPascalCase(constValue) : '';
    if (prefix) {
      const candidate = prefixedVariantName(prefix, base);
      if (candidate !== base && !emitted.includes(candidate) && !reserved.has(candidate)) return candidate;
    }
  }
  return nameUndiscriminatedVariant(variant, siblings, base, emitted, reserved);
}

/**
 * Name every inline object variant of a `oneOf`/`anyOf` schema from the
 * union's base name, keyed by variant schema identity; null, non-object and
 * `$ref` variants get no entry. Positions are local to this variant list, so
 * the union's TypeRef entries and the extracted models agree no matter what
 * else has been extracted. `reserved` holds the inline names the parent's
 * other properties mint (`reservedInlineNames`); every site that has a
 * sibling set passes the same one, so the reference and the model step
 * around them identically.
 *
 * One union shape is named differently: a `oneOf` with no explicit
 * `discriminator:` whose every variant carries a `$ref` or a `title` and pins
 * the same const property, a `$ref` variant's read from its component
 * (`titleMappedDiscriminatorProperty`). Its
 * discriminator mapping has always named an inline variant by its title
 * (`resolveSchemaName(title)`: `Circle`, `Square`, run through the project's
 * schema-name transform like a component), and `schemaToTypeRef` references
 * the variant by that mapped name, so the title is the model name here too —
 * unless it is the base, already emitted, or reserved by a sibling, in which
 * case the variant takes a context-qualified name (its title as a prefix on
 * the base, `CircleDrawingMarker`, else a distinguishing property, else the
 * counter) and the mapping, which is read from this map, follows it. A kept
 * title is context-free: it is the same whatever field, array or map the
 * union sits under, so it names one shape wherever it appears, as a
 * component name would. A second union beside it using the same title for a
 * variant of the identical shape (`schemaShapeKey`) therefore shares the
 * model instead of stepping around it; a sibling giving the same title a
 * different shape reserves it (`reservedInlineNames`), and since both sides
 * read their siblings in isolation the decision is symmetric: when the
 * shapes differ, both unions fall back to their context-qualified names
 * (`CircleDrawingShape`, `CircleDrawingMarker`) and neither keeps the bare
 * `Circle`; when they are identical, both keep `Circle` and one model is
 * emitted. The same holds at any depth of one root, not only between
 * siblings: a title that two unions anywhere under the same root — a
 * component schema, a request body, a response, a header, a webhook payload
 * — give different shapes is contested (`markContestedTitles`, decided
 * before any union is named), and a contested variant takes its
 * context-qualified name exactly as a reserved one does
 * (`CircleDrawingShape` beside `CircleDrawingMarkerShape`), wherever in the
 * root it sits and whichever is declared first. `elementContextName` never
 * lets a context-free name drive an items/values step-aside, which no
 * context could satisfy. `nameInlineVariantEntries` reports which names are
 * context-free; a fallen-back title name is context-dependent.
 *
 * This is the list-level entry point every site uses: `schemaToTypeRef` (via
 * `nameInlineObjectVariants`), `extractNestedSchema`,
 * `extractInlineModelDeep`, `extractInlineModelsFromProperties` and
 * `mintedInlineNames`.
 */
export function nameInlineVariants(
  union: SchemaObject,
  base: string,
  reserved: ReadonlySet<string> = NO_RESERVED,
  baseTaken = false,
): Map<SchemaObject, string> {
  const names = new Map<SchemaObject, string>();
  for (const [variant, entry] of nameInlineVariantEntries(union, base, reserved, baseTaken)) {
    names.set(variant, entry.name);
  }
  return names;
}

/** A variant's model name, and whether it is context-free (a title-mapped union's title, see `nameInlineVariants`). */
export interface InlineVariantName {
  name: string;
  contextFree: boolean;
}

/**
 * `nameInlineVariants`, also telling for each name whether it is context-free.
 * `baseTaken` says the base name itself already belongs to another model (a
 * named union component's own), so variant 0 steps off it (`nameInlineVariant`).
 */
export function nameInlineVariantEntries(
  union: SchemaObject,
  base: string,
  reserved: ReadonlySet<string> = NO_RESERVED,
  baseTaken = false,
): Map<SchemaObject, InlineVariantName> {
  const nonNullVariants = (union.oneOf ?? union.anyOf ?? []).filter((v) => !isNullSchema(v));
  const inlineObjectVariants = nonNullVariants.filter((v) => isInlineObjectSchema(v));
  const discriminator = deriveConstNamingDiscriminator(inlineObjectVariants);
  const titles = titleMappedVariantNames(union);
  const emitted: string[] = [];
  const entries = new Map<SchemaObject, InlineVariantName>();
  for (const variant of inlineObjectVariants) {
    let name: string | null = null;
    let contextFree = false;
    const titled = titles.get(variant);
    if (titled !== undefined) {
      if (titled !== base && !emitted.includes(titled) && !reserved.has(titled) && !isContestedTitle(variant)) {
        name = titled;
        contextFree = true;
      } else {
        // The title is taken (by a sibling's model, by a sibling's variant
        // of a different shape, by an earlier variant of this union, or by a
        // variant of another shape anywhere under the same root —
        // `isContestedTitle`): the variant takes a context-qualified name
        // instead — its title as a prefix on the base
        // (`CircleDrawingMarker`), else a distinguishing property, else the
        // counter — and the mapping, read from this map, follows.
        name = nameUndiscriminatedVariant(variant, inlineObjectVariants, base, emitted, reserved);
      }
    }
    name ??= nameInlineVariant(variant, inlineObjectVariants, base, emitted, discriminator, reserved, baseTaken);
    emitted.push(name);
    entries.set(variant, { name, contextFree });
  }
  return entries;
}

/**
 * The inline object variants of a title-mapped union — a `oneOf` with no
 * explicit `discriminator:` whose every non-null variant carries a `$ref` or
 * a `title` and pins the same const property, a `$ref` variant's read from
 * the component it points at, or from the schema a pointer deeper into a
 * component lands on when that pointer settles to a model
 * (`titleMappedDiscriminatorProperty`; #568, #682) —
 * each with the name its title resolves to (`resolveVariantModelName`: the
 * title run through the project's schema-name transform, like a component
 * name). Empty for any other union, so a caller can read "is title-mapped"
 * off the map's size. `nameInlineVariantEntries` names such a variant from
 * this map, and `markContestedTitles` reads the same map to find the
 * variants that give one title two shapes under one root, so the two cannot
 * disagree on which variants a title names. A `$ref` resolves against the
 * document's components (`documentComponentSchemas`) unless a map is handed in.
 */
export function titleMappedVariantNames(
  union: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined = documentComponentSchemas(),
): ReadonlyMap<SchemaObject, string> {
  const names = new Map<SchemaObject, string>();
  if (union.oneOf === undefined || union.discriminator) return names;
  // Read before the variants are named, so an inline object variant is
  // named by its title alone — the name `nameInlineVariantEntries` keeps.
  const members = unionMembers(union, NO_INLINE_NAMES, schemas);
  if (titleMappedDiscriminatorProperty(members, schemas) === null) return names;
  for (const { raw, name } of members) {
    if (isInlineObjectSchema(raw) && name !== null) names.set(raw, name);
  }
  return names;
}

/**
 * The property a title-mapped union pins: when every member is named — an
 * inline object by its title before naming, a `$ref` by its component, a
 * wrapper by the one model it wraps (`unionMembers`) — the first property
 * the first member pins that every member pins too, a `$ref` variant's
 * read from its component, through a `$ref` member of its `allOf` or a
 * `$ref` on the property (`getEffectiveConstPropertyValue`; #568); null
 * when a member is unnamed or no property is shared — a variant written as
 * a pointer deeper into a component counting as named when the document
 * says it settles to a model (`namesModelAhead`; #682), as the same
 * variant written `$ref: Dog` is named by its component. The naming side's test (`titleMappedVariantNames`):
 * the titles are kept whether or not the values are distinct — a title
 * given twice within one union falls back through `emitted`
 * (`nameInlineVariantEntries`) — while the discriminator itself needs
 * values that tell the variants apart (`implicitUnionDiscriminator`), so a
 * union of two variants pinning one value keeps its titles and carries no
 * discriminator.
 */
function titleMappedDiscriminatorProperty(
  members: readonly UnionMember[],
  schemas: Record<string, SchemaObject> | undefined,
): string | null {
  if (members.length < 2 || members.some((m) => !namesModelAhead(m, schemas))) return null;
  const first = members[0];
  if (!first) return null;
  for (const property of Object.keys(getEffectiveProperties(first.resolved, schemas))) {
    if (members.every((m) => getEffectiveConstPropertyValue(m.resolved, property, schemas) !== null)) return property;
  }
  return null;
}

/**
 * Whether a union's variant is referenced by a model, as far as a reader
 * that decides before any model is built can tell: a variant named now
 * (`UnionMember.name`), or one written as a pointer deeper into a component
 * (`UnionMember.pointer`) that the document says settles to a model
 * (`pointerTypesAsModel`; #682). The two decisions a union's naming makes
 * ahead of the settle read it — whether an allOf+oneOf component dispatches
 * to its variants or flattens them (`detectAllOfVariantDiscriminator`), and
 * whether a title-mapped `oneOf` names its inline variants by their titles
 * (`titleMappedDiscriminatorProperty`) — while a union's derived mapping
 * itself waits for the settle and is exact (`deferDerivedPointerEntries`).
 */
function namesModelAhead(member: UnionMember, schemas: Record<string, SchemaObject> | undefined): boolean {
  if (member.name !== null) return true;
  return member.pointer !== undefined && schemas !== undefined && pointerTypesAsModel(member.pointer, schemas);
}

/**
 * Returns a discriminator descriptor when every inline object variant in a
 * oneOf has a string-const value on the same property — the signature of a
 * discriminated union without an explicit `discriminator:` keyword. Used by
 * `nameInlineVariant` to derive variant names from the const values.
 *
 * Distinct from `implicitUnionDiscriminator` (which reads every variant
 * once named — a `$ref` and a wrapper by their component — to build the
 * mapping): this pass operates on inline anonymous variants, where naming
 * is exactly what we're trying to derive.
 */
function deriveConstNamingDiscriminator(variants: SchemaObject[]): { property: string } | null {
  if (variants.length < 2) return null;
  const candidates = Object.keys(variants[0]?.properties ?? {});
  for (const propName of candidates) {
    const values = variants.map((v) => getConstPropertyValue(v, propName));
    if (values.some((v) => v === null)) continue;
    if (new Set(values).size !== values.length) continue; // collisions = no signal
    return { property: propName };
  }
  return null;
}

/**
 * True for a schema that `schemaToTypeRef` turns into an inline model reference:
 * it declares `properties` directly (no `$ref`) and is an object — whether by
 * `type: 'object'`, by omitting `type`, or by an OAS 3.1 nullable array such as
 * `type: ['object', 'null']`. Every inline-model extractor must use the same
 * test, or a field's reference points at a model nobody materializes.
 */
export function isInlineObjectSchema(schema: SchemaObject | undefined): schema is SchemaObject {
  if (!schema || schema.$ref || !schema.properties) return false;
  const { type } = schema;
  return type === undefined || type === 'object' || (Array.isArray(type) && type.includes('object'));
}

/**
 * True when a named union admits `null`: a `null` variant (`isNullSchema`),
 * a `type` list with `'null'`, or OAS 3.0 `nullable: true` — the spellings
 * by which the same union written inline is `nullable<union>`
 * (`buildTypeRef`: the type list and the flag beside a `type` unwrapped
 * first, then a `null` variant or the flag standing for one,
 * `unionFlaggedNullable`).
 */
function isNullableUnionSchema(schema: SchemaObject): boolean {
  if (schema.nullable === true) return true;
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  return (schema.oneOf ?? schema.anyOf ?? []).some(isNullSchema);
}

/**
 * Whether a `components/schemas` entry that becomes a `Model` admits
 * `null`, so that a `$ref` to it is wrapped in `nullable`
 * (`componentTypeRef`, through `activeNullableModelComponentKeys`): a named
 * union with a `null` variant (`isNullableUnionSchema`); an object
 * component whose own schema `schemaToTypeRef` wraps when it is written
 * inline (`declaresNull`: an OAS 3.1 `type` list naming `'null'`, OAS 3.0
 * `nullable: true` beside a `type`, a nullable `oneOf`/`anyOf` wrapper —
 * `properties` written beside it or not — a single-member `allOf`
 * around one of these; #615 — or an `allOf` merged into the model whose
 * every member that types it admits `null`; #676), or a `null`-only schema
 * in either spelling
 * (`isNullSchema`: `{ type: 'null' }`, `{ type: ['null'] }`), which keeps
 * the fieldless model it always became and admits nothing but `null`; or
 * an alias of either — an `allOf`
 * `readInlineAllOf` reads as its `$ref` member, alone or beside members
 * that only annotate or limit it (`allOfReadAsMember`), or a bare `$ref`
 * (`PetOwnerAlias: { $ref: PetOwner }`, with or without annotations beside
 * it; #618, MichaelDeBoey's #646 review: the bare spelling lost the
 * `null` the `allOf` spelling kept), followed through
 * aliases of aliases as an array or enum component's alias is
 * (`componentEntries`) — since the same `allOf` on a field is typed as the
 * reference, wrapper included — unless that `allOf` vetoes `null`
 * (`allOfVetoesNull`; #716): `NonNullOwner: { allOf: [{ $ref: PetOwner },
 * { not: { type: 'null' } }] }` admits none, as the same `allOf` on a
 * field is the bare `PetOwner`, and neither does an alias of it. `Typed: {
 * type: 'object', allOf: [{ $ref: PetOwner }] }` admits none either: the
 * `type` names no `null` (#785). A bare
 * `$ref` admits what its target admits
 * and nothing the keywords beside it say, as nothing but annotations is
 * read beside a `$ref`: `B: { $ref: Cat, type: ['object', 'null'] }` (OAS
 * 3.0: `type: 'object', nullable: true`) over a `Cat` that admits no `null`
 * is `B`, and `A: { $ref: B }` is `A`, as `{ $ref: Cat, type: ['object',
 * 'null'] }` on a field is `Cat` (Greptile, #646: the `type` beside the
 * `$ref` made both `nullable`). One thing beside a `$ref` is read for
 * `null`, in an OAS 3.1 document only: a `type` that names no `null`
 * rejects the `null` of the target, as beside `allOf: [{ $ref }]`
 * (`referenceSiblingsRejectNull`; #785 review). `Typed: { $ref: PetOwner,
 * type: 'object' }` over a nullable `PetOwner` admits none there, and
 * admits `null` in an OAS 3.0 document. An `allOf` that merges — a typing
 * member
 * beside the `$ref`, a second `$ref`, a `required` that adds to the
 * reference — is read as none of its members, and admits `null` exactly
 * when every member that types it does (`declaresNull`, by
 * `allOfAdmitsNull`), as the same `allOf` on a field does: `OwnerTag: {
 * allOf: [{ $ref: Owner }, { $ref: Tag }] }` over two nullable components
 * and `Required: { allOf: [{ $ref: PetOwner }], required: ['name'] }`
 * admit it, while `Cat: { allOf: [{ $ref: PetOwner }, { properties }] }`,
 * whose inline member is an object that admits none, and a merge beside a
 * `$ref` to a component that admits none do not (#676: a merge admitted
 * none, whatever its members did, so `{ $ref: OwnerTag }` was the bare
 * `OwnerTag`). OAS 3.0 `nullable: true` beside an `allOf`
 * with no `type` declares nothing, as beside any schema with neither a
 * `type` nor a `oneOf`/`anyOf`; beside a nullable wrapper's union it
 * stands for the `null` variant (`unionFlaggedNullable`), which
 * `declaresNull` reads through `nullableUnionBranch`. A
 * chain that returns to an entry it has visited admits nothing through
 * the loop.
 */
function isNullableModelComponentEntry(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject>,
  seen: Set<SchemaObject> = new Set(),
): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  // A bare `$ref` alias is its reference (#618), so it admits what the
  // component it names admits, at every hop of a chain, as the `allOf`
  // alias below does (#646 review) — and nothing more: the `$ref` is
  // followed before any keyword beside it is read, since nothing but
  // annotations is read beside a `$ref`, so a `type` list naming `'null'`
  // or OAS 3.0 `nullable: true` beside a `type`, written beside the
  // `$ref`, declares no `null` here, as it declares none on a field.
  if (schema.$ref === undefined) {
    if (isNamedUnionSchema(schema)) return isNullableUnionSchema(schema);
    if (isNullSchema(schema) || declaresNull(schema)) return true;
  }
  const bare = unwrapNullableSchema(schema);
  const member = schema.$ref !== undefined ? schema : allOfReadAsMember(bare);
  if (member === undefined || (schema.$ref === undefined && allOfVetoesNull(bare))) return false;
  if (member.$ref === undefined) return isNullableModelComponentEntry(member, schemas, seen);
  // The keywords beside the `$ref` reject `null` in an OAS 3.1 document, as beside `allOf: [{ $ref }]`.
  if (referenceSiblingsRejectNull(member)) return false;
  const key = componentKeyOf(member.$ref);
  const aliased = key !== undefined && Object.hasOwn(schemas, key) ? schemas[key] : undefined;
  return aliased !== undefined && isNullableModelComponentEntry(aliased, schemas, seen);
}

/**
 * True for a schema that `schemaToTypeRef` types as an array: `type: 'array'`,
 * an OAS 3.1 type list whose only non-null member is `array` (`['array',
 * 'null']`, which it unwraps to a nullable array), or — since JSON Schema does
 * not require `type` beside `items` — `items` with no `type` at all. Every
 * site that decides whether to materialize an array's item model must ask
 * this same question, or the items reference a model nobody creates. The
 * answer is `classifyInlineSchema`'s, asked of the schema with its nullable
 * type list unwrapped the way `schemaToTypeRef` unwraps it first: a `$ref` is
 * a reference whatever else it carries; a type list naming another type
 * beside `array` is a union; and a schema that also composes — a `oneOf` /
 * `anyOf` with a typing variant, or an `allOf` with a `$ref` member, a
 * member declaring properties inline or a lone typing member — is that composition,
 * `type: 'array'` or not, since it is read before `items` and the item
 * extractor must not claim a variant's name first. An `allOf` or `oneOf` of
 * bare limits (`[{ minItems: 1 }, { maxItems: 10 }]`) types nothing there and
 * leaves the schema an array here. `items` is not required: a bare
 * `type: 'array'` types nothing to `classifyInlineSchema` and is still an
 * array (of unknown items) to `schemaToTypeRef`; a site that needs items
 * checks for them. A plain boolean rather than a type guard, because a guard
 * on a `SchemaObject` narrows the variable to `never` in the other branch.
 */
export function isArraySchema(schema: SchemaObject | undefined): boolean {
  if (!schema) return false;
  let bare = schema;
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((t) => t !== 'null');
    if (nonNull.length !== 1) return false;
    bare = { ...schema, type: nonNull[0] };
  }
  const kind = classifyInlineSchema(bare);
  return kind === 'array' || (kind === 'other' && bare.type === 'array');
}

/**
 * The context each variant of a `oneOf`/`anyOf` that is not an inline object
 * is typed and extracted under, keyed by the variant. An inline object
 * variant is named by `nameInlineVariants` (`objectVariantNames`) and is not
 * in the map; a `null` variant marks the union nullable and a `$ref` variant
 * mints nothing, so neither is either. Every other variant is read with its
 * nullable wrapper removed, whichever form it takes (`unwrapNullableSchema`),
 * as the extractor reads it, and gets a context by its kind:
 *
 *   - an array or map variant is typed under `<field>_item` / `<field>_value`,
 *     so what its items or values mint (`ReqShapesItem`, `ReqShapesValue`)
 *     can never take the name an object variant of the same union keeps
 *     (`ReqShape`, `ReqShapeWithX`);
 *   - a variant that would mint a model or enum name under the field's own
 *     context — a nested `oneOf`/`anyOf` with inline object variants (its
 *     variants are named from the field's name as the outer ones are, so its
 *     first one would take the outer variant 0's name), a nullable wrapper
 *     around an inline object, an `allOf`, an inline enum or a union of
 *     string consts — keeps the field's context when nothing it mints there is
 *     claimed (a nested union beside a primitive still names its variants
 *     `ReqShape`, `BReqShape`; an inline enum beside a primitive keeps
 *     `ReqShape`), and is otherwise typed under `<field>_variant_<n>`, n its
 *     1-based position among the non-null variants, as a named union's
 *     non-object variants are (`memberContext`): the nested union's variants
 *     become `ReqShapeVariant2`, `BReqShapeVariant2`, an enum beside an object
 *     variant `ReqShapeVariant2`. Only context-dependent names take part in
 *     the claim check: a nested title-mapped union (`nameInlineVariants`:
 *     every variant titled and pinning the same const) mints its titles,
 *     `A` and `B`, under every context alike, so it keeps the field's
 *     context — it is in the map, so the extractor builds `A` and `B` — and
 *     steps only for a variant of its own that fell back to a
 *     context-qualified name (`AReqShape` when `A` is already taken);
 *   - a variant that mints nothing under the field's context (a primitive, an
 *     `allOf` of `$ref`s alone) keeps the field's context and is not in the map.
 *
 * A name is claimed when a sibling property mints it (a real `shapes_item`
 * object), the caller reserved it (`reservedNames`: the set an enclosing
 * field handed down to its array items or map values, or the names a
 * deferred body's registry already gives another shape — the same set the
 * object variants step around through `reservedNamesFor`), an inline object
 * variant of the union takes it (`ReqShape` — the reason a nested union's
 * variants step), an object variant's own property mints it at any depth
 * (`item` under `ReqShape` is `ReqShapeItem`; a `variant` object holding a
 * `2` object under it mints `ReqShapeVariant2`, as a `variant_2` object
 * would), or an earlier variant of this map minted it, at any depth too.
 * When the context chosen by kind still mints a claimed name — a model of
 * the variant's own, or one at any depth under it (the `loc` of a nested
 * variant `ReqShapeVariant2` is `ReqShapeVariant2Loc`, which a
 * `variant_2_loc` object of `ReqShape` takes) — it steps on exactly as a
 * plain array's items do beside such a sibling
 * (`firstFreeElementContext`: `shapes_array_item`, `shapes_array_item2`, …
 * for an array; `shapes_variant_2_value`, `shapes_variant_2_member_value`, …
 * for the rest), so no two variants of one union share a model, and neither
 * do a variant's items and an object variant's child. The names minted this
 * way are what `mintedInlineNameEntries` reports for the union, so a sibling
 * steps around them in turn. Decided in variant order, from the siblings' and
 * the variants' content only, so both sides of the parser agree:
 * `schemaToTypeRef` types each variant under its context, the extractors
 * re-enter with the variant as a property of that name, and
 * `mintedInlineNameEntries` reads the names under it.
 *
 * Each entry also carries the names the variant must step around when it is
 * typed and extracted under its context (`reserved`): everything claimed at
 * that point — the sibling-minted and caller-reserved names, the object
 * variants and all they nest, every name an earlier variant minted — plus
 * the context-free title an earlier variant kept for a different shape. Both
 * sides hand that set down as `reservedNames`, the set the enclosing field's
 * own variants step around through `reservedNamesFor`, so a nested
 * title-mapped variant whose title is already a sibling's model (`HolderA`
 * beside the `a` object of `Holder`), an earlier variant's model
 * (`HolderShapeVariant2`) or an earlier nested variant's title of another
 * shape falls back to its context-qualified name (`HolderAHolderShape`,
 * `AHolderShape`) exactly as a field-level titled variant does beside the
 * same sibling (`nameInlineVariantEntries`); an earlier nested variant's
 * title of the identical shape is shared, as between sibling fields
 * (`reservedInlineNames`). Without the set, the nested variant would keep
 * the title and the extractor would skip it as already built, so the union
 * would expose the sibling's fields. The names a variant mints are read with
 * its own set (`mintedInlineNameEntries`), so the claims a later variant
 * sees are the names actually taken.
 *
 * `objectVariantNames` is the name each inline object variant's model takes
 * (`nameInlineVariants`), as the caller decided it; those names, and every
 * name the models' own properties mint at any depth
 * (`mintedChildNameEntries`), are claimed before any variant that mints a
 * name is decided. A variant is checked by every name it mints under a
 * context, at any depth too (`mintedInlineNameEntries`, `deep`): a name on
 * one side can equal one any number of levels down on the other, since
 * `variant` and `2` join into the name `variant_2` gives. What a kept
 * title's model nests is named from the title, so it is context-free like
 * the title and never makes a variant step.
 */
export function nonObjectVariantContexts(
  contextName: string | undefined,
  variants: readonly SchemaObject[],
  siblings: ReadonlyMap<string, SchemaObject> | undefined,
  parentModelName: string | undefined,
  objectVariantNames: ReadonlyMap<SchemaObject, string>,
  reservedNames?: ReadonlySet<string>,
): Map<SchemaObject, VariantContext> {
  const contexts = new Map<SchemaObject, VariantContext>();
  if (contextName === undefined) return contexts;
  const claimed = new Set<string>(reservedNames);
  for (const [siblingName, siblingSchema] of siblings ?? []) {
    if (siblingName === contextName) continue;
    for (const minted of mintedInlineNames(siblingName, siblingSchema, parentModelName)) claimed.add(minted);
  }
  for (const variantName of objectVariantNames.values()) claimed.add(variantName);
  // What the object variants' own properties mint, at any depth, is read
  // once the first variant that mints a name is decided: a deep read walks
  // the whole tree, which a union whose other variants mint nothing (an
  // object beside `enum: ['']`) never needs.
  let childrenClaimed = false;
  // The context-free title each earlier variant kept, with the shape it
  // gave it: reserved for a later variant unless that variant gives the same
  // title the identical shape, which then shares the model.
  const keptTitles = new Map<string, string>();
  let position = 0;
  for (const variant of variants) {
    if (isNullSchema(variant)) continue;
    position++;
    if (objectVariantNames.has(variant)) continue;
    const member = unwrapNullableSchema(variant);
    const kind = classifyInlineSchema(member);
    if (kind === 'ref') continue;
    const ownEntries = mintedInlineNameEntries(contextName, member, parentModelName);
    if (ownEntries.length > 0 && !childrenClaimed) {
      childrenClaimed = true;
      for (const [objectVariant, variantName] of objectVariantNames) {
        for (const child of mintedChildNameEntries(unwrapNullableSchema(objectVariant).properties, variantName)) {
          claimed.add(child.name);
        }
      }
    }
    const ownTitles = new Map<string, string>();
    for (const entry of ownEntries) {
      if (entry.contextFree && entry.schema) ownTitles.set(entry.name, schemaShapeKey(entry.schema));
    }
    const reserved = new Set(claimed);
    for (const [title, shape] of keptTitles) if (ownTitles.get(title) !== shape) reserved.add(title);
    // Read once per candidate: the check, the step and the claims below share it.
    const mintedUnder = new Map<string, MintedInlineName[]>();
    const minted = (candidate: string): MintedInlineName[] => {
      let names = mintedUnder.get(candidate);
      if (!names) {
        names = mintedInlineNameEntries(candidate, member, parentModelName, reserved, true);
        mintedUnder.set(candidate, names);
      }
      return names;
    };
    const dependentNames = (candidate: string): string[] =>
      minted(candidate)
        .filter((entry) => !entry.contextFree)
        .map((entry) => entry.name);
    const unclaimed = (names: readonly string[]): boolean => names.every((name) => !reserved.has(name));
    let context: string;
    if (kind === 'array' || kind === 'map') {
      context = firstFreeElementContext(
        contextName,
        kind === 'array' ? 'item' : 'value',
        reserved,
        dependentNames,
        [],
      ).context;
    } else {
      // A variant that mints nothing (a primitive, an `allOf` of `$ref`s
      // alone) needs no entry. One that mints only context-free names — a
      // nested title-mapped union, whose variants are `A` and `B` under
      // every context — needs one, so the extractor builds those models, but
      // never a step: no context could move such a name; a taken title is
      // stepped off through `reserved` instead.
      if (minted(contextName).length === 0) continue;
      const own = dependentNames(contextName);
      const stepped = `${contextName}_variant_${position}`;
      const under = dependentNames(stepped);
      context = unclaimed(own)
        ? contextName
        : unclaimed(under)
          ? stepped
          : firstFreeElementContext(stepped, 'value', reserved, dependentNames, under).context;
    }
    contexts.set(variant, { context, reserved, minted: minted(context) });
    for (const entry of minted(context)) {
      if (entry.contextFree && entry.schema) keptTitles.set(entry.name, schemaShapeKey(entry.schema));
      else claimed.add(entry.name);
    }
  }
  return contexts;
}

/** How a non-object variant is typed and extracted: under `context`, stepping around `reserved` (see `nonObjectVariantContexts`). */
export interface VariantContext {
  context: string;
  reserved: ReadonlySet<string>;
  /** Every name the variant mints under `context`, at any depth (`mintedInlineNameEntries`, `deep`). */
  minted: readonly MintedInlineName[];
}

/** A malformed list contributes no positions. Keep each boolean schema's index. */
export function tuplePrefix(schema: SchemaObject): SchemaObject[] {
  return Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
}

/** Which of its keywords types an inline schema; see `classifyInlineSchema`. */
export type InlineSchemaKind = 'ref' | 'allOf' | 'union' | 'const' | 'enum' | 'array' | 'object' | 'map' | 'other';

/**
 * Decide which of a schema's keywords types it when several could, in the
 * one precedence every site follows: `$ref`; then `allOf`; then `oneOf` /
 * `anyOf`; then `const`; then `enum`; then `items` as an array (with
 * `type: 'array'` or no `type`); then `properties` as an object (with
 * `type: 'object'`, no `type`, or a type list naming `object`); then a
 * property-less `type: 'object'` as a map. Anything else — a primitive, a
 * type list without `object`, an empty schema — is `other`. A `type:
 * 'array'` with neither `items` nor tuple positions is `other` too, to a caller that hands
 * it in. `parseSpec` hands in none since workos/oagen#866: it writes
 * `items: {}` into each array schema that declares no `items` before a
 * reader runs (`arraysWithItems`). Thus a document reads that array as
 * the array of any value that `items: {}` is, at each site. Before, each
 * reader gave its own answer for it. A typing
 * `oneOf` written beside a typing `anyOf` that compose
 * (`besideUnionsCompose`) are the `allOf` of the two, so such a schema is
 * `allOf` here, as written and once `foldSiblingProperties` has folded the
 * two into members alike (#680: it was `union`, read by its `oneOf`).
 *
 * `schemaToTypeRef` and every inline-model extractor
 * (`extractInlineModelsFromProperties`, `mintedInlineNameEntries`, and
 * through them the response header and secondary-body paths) dispatch on
 * this, so a schema carrying both `items` and `oneOf` is a union to all of
 * them and the models extracted are exactly the ones the type references.
 * Call it on a schema whose nullable wrappers are already removed.
 *
 * A schema that writes a `$ref` is the reference to every reader, whatever
 * stands beside it. The one `$ref` that is read with the keywords beside
 * it — in an OAS 3.1 document, a `$ref` to a schema that says nothing of
 * what an instance is, beside a keyword that says what one is — never
 * comes here as a `$ref`: `parseSpec` writes it as the `allOf` it is one
 * schema with before any reader runs (`refSiblingsAsAllOf`;
 * workos/oagen#790), so it is `allOf` here and to every site.
 */
export function classifyInlineSchema(schema: SchemaObject): InlineSchemaKind {
  if (schema.$ref) return 'ref';
  if (schema.allOf && allOfTypesSchema(schema.allOf, schema)) return 'allOf';
  if (besideUnionsCompose(schema)) return 'allOf';
  const variants = schema.oneOf ?? schema.anyOf;
  if (variants && unionTypesSchema(variants)) return 'union';
  if (schema.const !== undefined) return 'const';
  if (schema.enum) return 'enum';
  if (schema.items && (schema.type === 'array' || !schema.type)) return 'array';
  if (
    schema.type === 'array' &&
    (tuplePrefix(schema).length > 0 || (schema.items === undefined && schema.unevaluatedItems !== undefined))
  )
    return 'array';
  // A plain boolean: the type guard would otherwise narrow `schema` to `never` below.
  const inlineObject: boolean = isInlineObjectSchema(schema);
  if (inlineObject) return 'object';
  if (schema.type === 'object') return 'map';
  return 'other';
}

/** Keywords that give a schema a type of its own; a member carrying none of them only adds limits or documentation. */
const TYPING_KEYWORDS: readonly string[] = [
  '$ref',
  'allOf',
  'oneOf',
  'anyOf',
  'const',
  'enum',
  'items',
  'properties',
  'type',
  'additionalProperties',
  'patternProperties',
];

/**
 * Whether an `allOf` is what types the schema, i.e. the cases its branch in
 * `schemaToTypeRef` acts on: a `$ref` member (a reference, or an augmentation
 * model), a member declaring properties inline (a merged model —
 * `declaresInlineProperties`: its own `properties`, or those of a nested
 * `allOf` member or of a `oneOf`/`anyOf` variant, which `mergeAllOfMembers`
 * reads into the model — or, where it is the one member that types the
 * schema and carries a union, that union unwrapped: `readInlineAllOf`,
 * #732), or exactly one member that types on its own
 * (`allOfTypingMember`, unwrapped) — alone, or beside members that declare
 * no type and only annotate or limit it: `allOf: [{ type: 'string', enum:
 * [...] }, { description }]` is the enum, as `allOf: [{ type: 'string',
 * enum: [...] }]` is (#555: it was not an `allOf` here, and the schema
 * was `unknown`). An `allOf` whose members only conjoin limits or
 * documentation — `allOf: [{ minProperties: 1 }, { maxProperties: 3 }]`
 * beside the schema's own `properties` — does not, nor one of several
 * typing members none of which declares properties — two primitives: the
 * schema is then typed from its own keywords, and `extractConstraints`
 * still conjoins the members' limits onto the field and the model it
 * builds. The one predicate for whether an `allOf` types a schema, at
 * every site that asks: `classifyInlineSchema`, `foldSiblingUnions` for a
 * union written beside an inline schema's `allOf`, and
 * `composesComponentModel` for one beside a component's (#613), so a union
 * beside an `allOf` that only annotates — `{ allOf: [{ description }],
 * oneOf: [...] }` — is the union inline and as a component alike. The
 * members are read as every reader reads them, the bare `allOf`s among
 * them spliced open (`splicedAllOfMembers`; #675), so `allOf: [{ allOf: [{
 * $ref: Owner }] }, { allOf: [{ $ref: Tag }] }]` types the schema as
 * `allOf: [{ $ref: Owner }, { $ref: Tag }]` does, and so do several
 * typing members one of which is an object the `allOf` conjoins all the
 * same (`conjoinsObjectMember`, the merge `readInlineAllOf` reads them
 * as): one that composes an object through an `allOf` of its own that no
 * splice opens (`composesObjectMember`; #675), or one that names a
 * component through a union of its own, however many variants the union
 * holds (`referencesThroughUnion`; #717: a `$ref` variant counted under a
 * union of two or more alone, so `allOf: [{ oneOf: [{ $ref: Pet }] }, {
 * oneOf: [{ $ref: Owner }] }]` typed nothing and the schema was
 * `unknown`, where the same schema as a component was the model of `name`
 * and `ownerId`). `owner` is the schema the `allOf` is written on: where
 * it says what an instance is by a keyword of its own, a `$ref` member to
 * a schema that says nothing of it is the keywords in its place and types
 * nothing (`allOfSaysWhatInstanceIs`; #790), so `{ type: 'string', allOf:
 * [{ $ref: When }] }` over `When: { format: 'date-time' }` is typed by its
 * `type`, as `{ type: 'string', allOf: [{ format: 'date-time' }] }` is.
 */
function allOfTypesSchema(members: readonly SchemaObject[], owner: SchemaObject | undefined): boolean {
  members = splicedAllOfMembers(members, undefined, owner).members;
  if (members.some((member) => member.$ref !== undefined || declaresInlineProperties(member))) return true;
  const typing = allOfTypingMember(members);
  // A member that only repeats the wrapper's array type gets synthetic
  // items. Unwrapping it would discard the actual tuple and its tail.
  if (
    owner?.type === 'array' &&
    tuplePrefix(owner).length &&
    typing?.type === 'array' &&
    typing.items &&
    implicitArrayItems.has(typing.items) &&
    !tuplePrefix(typing).length &&
    !declaresType({ ...typing, type: undefined })
  )
    return false;
  return typing !== undefined || members.some((member) => conjoinsObjectMember(member));
}

/**
 * Whether a `oneOf`/`anyOf` is what types the schema: so when any variant
 * carries a typing keyword. A union of bare constraint sets —
 * `anyOf: [{ required: ['k'] }, { maxProperties: 1 }]` beside the schema's
 * own `properties` — does not, as such an `allOf` does not: the schema is typed from its own
 * keywords (the object, with its `k`), and the variants only limit it. The
 * stop-field test reads a declaration's variants by it too
 * (`endDeclarationFits`), so `total: { type: 'integer', anyOf: [{ maximum:
 * 100 }, { minimum: 200 }] }` stays the integer its `type` says.
 */
export function unionTypesSchema(variants: readonly SchemaObject[]): boolean {
  return variants.some((variant) =>
    TYPING_KEYWORDS.some((key) => (variant as Record<string, unknown>)[key] !== undefined),
  );
}

/**
 * Whether a composition keyword has an empty list: `oneOf: []`, `anyOf: []`
 * or `allOf: []`. JSON Schema requires one schema or more in each list, so
 * an empty list is a mistake of the document. It says nothing about an
 * instance, and it types nothing (`unionTypesSchema` and
 * `allOfTypesSchema` are `false` for it). So each reader reads the schema
 * from its other keywords. A schema that no other keyword types is
 * `unknown` at each site, inline and as a component, and the parser
 * reports the place.
 *
 * This is the one test for the readers that do not ask the type builder
 * if a composition types the schema. A request body does not build a
 * union from an empty `oneOf` (`typeRequestBodySchema`). A component with
 * an empty `oneOf` or `anyOf` is no named union (`isNamedUnionSchema`),
 * and such a list declares no type (`declaresNoType`). An empty list is no
 * axis of a composed schema (`unionAxesOf`), and it does not make a field
 * a union (`unionBaseName`). Before, the body was a union of no variant,
 * and the component was a model with no variant. The result is `false`
 * when the schema does not write the keyword.
 */
export function isEmptyComposition(list: readonly SchemaObject[] | undefined): boolean {
  return Array.isArray(list) && list.length === 0;
}

/**
 * The schema `schemaToTypeRef` and every extractor dispatch on when a schema
 * writes `properties` beside a composition that types it: the composition,
 * carrying the properties. JSON Schema applies every keyword of one schema
 * at once, so `{ properties: { id }, allOf: [{ $ref: Pet }] }` is a `Pet`
 * that also has `id`, and `{ properties: { id }, oneOf: [pet, note] }` is
 * one of `pet` or `note` with `id` in either case. The parser reads a
 * composition before `properties` (`classifyInlineSchema`), so left as
 * written the properties would be dropped — while the response and
 * request-body paths, which read `properties` first, would drop the
 * composition instead and type the same schema two ways.
 *
 * An `allOf` gains the schema's own `properties` and `required` as its first
 * member, so the merge the parser already makes of such an `allOf` — the
 * augmentation of a `$ref` member, a model merged from inline members, a
 * single member unwrapped — carries them, the schema's own first. Each inline
 * object variant of a `oneOf`/`anyOf` (`isInlineObjectSchema`: `properties`
 * with `type: 'object'`, no `type`, or a type list naming `object`, so a
 * nullable or multi-typed object variant included) gains them, the schema's
 * own first and its own declaration kept where the variant declares the same
 * property unless the variant's is the narrower (`narrowsDeclaration`: a
 * variant's `kind: { const: 'cat' }` beside an own `kind: { type: 'string' }`
 * stays `'cat'`, while an own `kind: { $ref: Kind }` pins the enum's values
 * and stays over a variant's `enum` repeating them), so the union keeps
 * every variant, each carries the shared properties and a discriminated one
 * keeps its mapping. Every other variant
 * is typed as written: a `$ref` names a component the parser never merges
 * properties into (it may be an enum or a union it could not augment); a
 * primitive, an array or an enum is no object, so `properties` constrains
 * nothing in it; a nested composition or a nullable union wrapper is left to
 * its own variants. `schemaToTypeRef` reports the variants that may be
 * objects and did not take the properties (`warnOnUncarriedProperties`).
 *
 * Applies only when the schema's `type` admits an object (`object`, a type
 * list naming it, or none), it declares at least one property of its own
 * (`hasFoldableProperties`: an empty `properties: {}` leaves the schema as
 * written, so `{ properties: {}, allOf: [map] }` stays the map and
 * `{ properties: {}, oneOf: [...] }` the union as before) and the
 * composition is what types the schema — an `allOf` or `oneOf` of bare
 * limits beside `properties` leaves the schema the object it is. A property
 * is matched by its own name only (`Object.hasOwn`), so a field named
 * `constructor` or `toString` is a field. Returns the schema itself when nothing folds, else a
 * copy with no `properties` or `required` of its own, every other keyword —
 * `description`, `nullable`, limits, `discriminator`, `additionalProperties`
 * — kept; so folding a folded schema changes nothing. The copy is made
 * once per document schema (`foldedSchemas`) and stands for the schema it
 * was spread from (`derivedCopy`): the same schema folds to the same
 * object at every site that folds it, so a reader that guards by identity
 * meets the folded schema once, however often it is folded, and reads it
 * as that declaration (`sourceDeclaration`). A folded variant is a copy of
 * the document's, and `foldedVariantOrigin` gives the document's back, so
 * a decision recorded against it (a contested title, `isContestedTitle`)
 * reaches the copy. A component schema's own `properties` beside its
 * `allOf` are read the same way, as its first member, by
 * `componentAllOfMembers`. Last, the members of the `allOf` the schema
 * now carries — its own, the properties and the union folded in — are
 * read as every reader reads them, a bare `allOf` among them spliced open
 * into its own members (`spliceNestedAllOf`; #675), so `{ properties: {
 * id }, allOf: [{ allOf: [{ $ref: Owner }] }, { $ref: Tag }] }` folds to
 * the `allOf` of `{ properties: { id } }`, `{ $ref: Owner }` and `{ $ref:
 * Tag }`, as `{ properties: { id }, allOf: [{ $ref: Owner }, { $ref: Tag
 * }] }` does.
 *
 * A value that is no Schema Object (`isSchemaObject`) folds nothing and is
 * returned as it stands, before anything is remembered for it: a JSON
 * Schema boolean — a property `metadata: true`, `items: true`, a variant
 * in `oneOf: [{ type: 'string' }, true]`, a body's `schema: true`, a
 * component `Anything: true` — has no keyword to fold, and only an object
 * can key the memo. So `true` is typed where it stands as `{}` is,
 * `unknown` (#728: every schema handed here reached the memo, so since
 * #597 a boolean anywhere but among the members of an `allOf` failed the
 * parse with `Invalid value used as weak map key`).
 */
export function foldSiblingProperties(schema: SchemaObject): SchemaObject {
  if (!isSchemaObject(schema)) return schema;
  let folded = foldedSchemas.get(schema);
  if (!folded) foldedSchemas.set(schema, (folded = foldAfresh(schema)));
  return folded;
}

/**
 * The schema each document schema folds to (`foldSiblingProperties`), so
 * every site that folds one schema — the type builder, the extractors, the
 * request and response readers, the pagination walk, the title walk —
 * reads one object for it, however often it folds. The extractor guards
 * the merge it is materializing by the folded schema's identity
 * (`materializeMergedAllOf`, workos/oagen#566), and a field whose merge
 * reaches itself through a `$ref` variant — `Note.reply: { allOf: [{ depth
 * }], oneOf: [{ $ref: Note }, { other }] }` — is folded again on every
 * re-entry (#398 review: each fold built a new copy no guard had seen, so
 * the re-entry never ended, where the same union written as an `allOf`
 * member ended at once with `NoteReply { depth, id, reply, other }`; the
 * `properties`-beside-`allOf` fold, `{ allOf: [{ $ref: Note }],
 * properties: { reply: { depth } } }`, did the same). Forgotten per
 * document (`resetFoldedSchemas`), where the combined declarations are
 * (`resetCombinedDeclarations`). A schema that folds nothing maps to
 * itself.
 */
let foldedSchemas = new WeakMap<SchemaObject, SchemaObject>();

/** Forget every folded schema, and every spliced one (`resetSplicedSchemas`): a document's components are being set (`extractSchemas`) or released (`clearSchemaNameTransform`). */
function resetFoldedSchemas(): void {
  foldedSchemas = new WeakMap();
  unionsReadInPlace = new WeakMap();
  composedDiscriminators = new WeakMap();
  resetSplicedSchemas();
}

/** What `foldSiblingProperties` returns for a schema not folded yet (see there). */
function foldAfresh(schema: SchemaObject): SchemaObject {
  // Last, the bare `allOf`s among the members are spliced open
  // (`spliceNestedAllOf`; #675): the members as written, with the union
  // and the properties written beside the `allOf`, which are members too.
  return spliceNestedAllOf(foldBesideAllOf(schema));
}

/** `schema` with the union (`foldSiblingUnions`) and the properties it writes beside a composition folded into it; see `foldSiblingProperties`. */
function foldBesideAllOf(schema: SchemaObject): SchemaObject {
  const folded = foldSiblingUnions(schema);
  if (!hasFoldableProperties(folded)) return folded;
  const kind = classifyInlineSchema(folded);
  if (kind !== 'allOf' && kind !== 'union') return folded;
  const { properties, required, ...rest } = folded;
  const own: SchemaObject = { type: 'object', properties, ...(required && required.length > 0 && { required }) };
  // The fold stands for the schema it was spread from (`derivedCopy`), so a
  // reader that guards by identity reads it as that declaration.
  if (kind === 'allOf') return derivedCopy({ ...rest, allOf: [own, ...(folded.allOf ?? [])] }, folded);
  const conjoin = (variant: SchemaObject): SchemaObject => conjoinSiblingProperties(variant, own);
  return derivedCopy(
    folded.oneOf
      ? { ...rest, oneOf: folded.oneOf.map(conjoin) }
      : { ...rest, anyOf: (folded.anyOf ?? []).map(conjoin) },
    folded,
  );
}

/**
 * The one reading of an `allOf` combined with a `oneOf`/`anyOf`, at every
 * site (#398, #429): a schema that writes a typing union beside an `allOf`
 * that types it (`allOfTypesSchema`, `unionTypesSchema`) is the `allOf`
 * with the union as one more member, the last — `{ allOf: [base], oneOf:
 * [{ ownerId }, { shelterId }] }` is `{ allOf: [base, { oneOf: [...] }] }`,
 * the base's fields plus each variant's properties as optional fields
 * (`mergeAllOfMembers`), exactly as the union written as a member is read
 * (#334) — since JSON Schema applies every keyword of one schema, so the
 * instance is the base and one (or any) of the variants. A `oneOf` and an
 * `anyOf` written together become two members, and a `discriminator`
 * written beside them is carried on the first as written
 * (`besideUnionMembers`): which of the two it goes with is decided by the
 * schema that composes them (`wrapperDiscriminatorOf`; #718), and an
 * inline `allOf` dispatches neither. Before, the `allOf` was read alone
 * (`classifyInlineSchema` gives it precedence), so a field, a component
 * and a response body dropped the union while a request body built the
 * union from the variants alone, without the base. Read by
 * `foldSiblingProperties` before the schema's own `properties` are folded
 * in, and by `componentAllOfMembers` for a component schema — one
 * predicate, `allOfTypesSchema`, deciding at both sites whether the
 * `allOf` types the schema (`composesComponentModel`) — so the two agree.
 * A union of bare limits beside the `allOf`, or a union beside an `allOf`
 * whose members only annotate or limit the schema (`allOf: [{ description
 * }]`, `allOf: [{ minProperties: 1 }]`, `allOf: []`), is left as written:
 * the one keyword that types the schema is read as before, so `{ allOf:
 * [{ description: 'A new pet.' }], oneOf: [{ $ref: Pet }, { $ref: Toy }]
 * }` is the union of `Pet` and `Toy` inline and, as a component, the named
 * union `New` (#613: the component read the union as a member beside any
 * `allOf` and flattened it). A typing `oneOf` and a typing `anyOf`
 * written together are folded wherever the two compose
 * (`besideUnionsCompose`), beside an `allOf` that only annotates the
 * schema — its members kept, the unions after them — or beside none: `{
 * description: 'A pick.', oneOf: [{ $ref: Pet }, { $ref: Toy }], anyOf: [{
 * $ref: Owner }, { $ref: Shelter }] }` is `{ description: 'A pick.',
 * allOf: [{ oneOf: [...] }, { anyOf: [...] }] }`, the model of the four
 * components' properties as optional fields, where one union alone stays
 * the union (#680: the schema was the union of its `oneOf`, the `anyOf`
 * never read). The copy stands for the schema it was
 * spread from (`derivedCopy`), as every fold's does, so the fold of its
 * own properties that follows chains back to the document's declaration.
 */
function foldSiblingUnions(schema: SchemaObject): SchemaObject {
  if (schema.$ref) return schema;
  const typed = schema.allOf !== undefined && allOfTypesSchema(schema.allOf, schema);
  if (!typed && !besideUnionsCompose(schema)) return schema;
  const unions = besideUnionMembers(schema);
  if (unions.length === 0) return schema;
  const { oneOf: _oneOf, anyOf: _anyOf, discriminator: _discriminator, ...rest } = schema;
  return derivedCopy({ ...rest, allOf: [...(schema.allOf ?? []), ...unions] }, schema);
}

/**
 * The `oneOf`/`anyOf` a schema writes beside the keywords that type it, as
 * the `allOf` members they are read as (`foldSiblingUnions`,
 * `componentAllOfMembers`): one member per typing union
 * (`unionTypesSchema`), `oneOf` first, the schema's own `discriminator`
 * carried on the first, where the document wrote it: the union it is
 * written with, not yet the union it goes with, which the schema that
 * composes the members decides over every union they lead to
 * (`wrapperDiscriminatorOf`, `discriminatedUnion`; #718: carried on the
 * first, the keyword was the first union's whatever its `mapping` named).
 * Empty for a schema that writes no typing union.
 * The variant list is the document's own, not a copy, so a decision
 * recorded against it (a dispatcher's variant names, a reported union)
 * reaches every reading. OAS 3.0 `nullable: true` standing for a `null`
 * variant of the union (`unionFlaggedNullable`) goes with every member,
 * as the `null` variant a 3.1 document writes stays in each list: `{
 * allOf: [{ $ref: Base }], oneOf: [{ properties: { a } }], nullable: true
 * }` is `{ allOf: [{ $ref: Base }, { oneOf: [{ properties: { a } }],
 * nullable: true }] }`, the member a nullable wrapper the readers collapse
 * to its one variant (`nullableAxisBranch`), as `oneOf: [{ properties: {
 * a } }, { type: 'null' }]` beside the `allOf` is (#677: the flag stayed
 * on the schema, where beside an `allOf` it declares nothing, so the
 * member was a union of one and its variant's fields optional).
 */
function besideUnionMembers(schema: SchemaObject): SchemaObject[] {
  const members: SchemaObject[] = [];
  const flag = unionFlaggedNullable(schema) ? { nullable: true } : {};
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const variants = schema[keyword];
    if (!variants || !unionTypesSchema(variants)) continue;
    const discriminator = members.length === 0 && schema.discriminator ? { discriminator: schema.discriminator } : {};
    members.push({ [keyword]: variants, ...discriminator, ...flag });
  }
  return members;
}

/**
 * Whether a component's own model carries what a reference inside its
 * chain declares, so that the reference's declarations are recorded under
 * the component rather than under an origin of their own
 * (`memberOrigin`, and the owner the inline merge keeps,
 * `mergeAllOfMembers`): a component its `allOf` composes
 * (`allOfComposesComponent`), a bare `$ref`
 * alias (#618), or one composed of the typing `oneOf` and the typing
 * `anyOf` it writes together (`besideUnionsCompose`; #680) — `Pick: {
 * oneOf: [{ $ref: Pet }, { type: 'null' }], anyOf: [{ $ref: Owner }, {
 * $ref: Shelter }] }` is a model that carries `Pet`'s fields as its own
 * with `Pet` its base, as `Pick: { allOf: [{ description }], oneOf: [...],
 * anyOf: [...] }` is, so a model naming it as a member has the bases
 * `Pick` gives it in either spelling. Any other component a chain passes
 * through — a nullable alias, a named union — builds no model for the
 * fields, and the reference starts an origin of its own, with an `allOf`
 * that only annotates the union beside it as without one (#680 review:
 * any `allOf` made the component the owner, so `Alias: { allOf: [{
 * description }], oneOf: [{ $ref: Base }, { type: 'null' }] }` named in an
 * inline merge typed `Base`'s nested object `AliasMeta`, which nothing
 * built, and a model naming it had `Alias` for a base where the
 * description beside the union gave `Base`).
 */
export function composesOwnChain(schema: SchemaObject): boolean {
  return allOfComposesComponent(schema) || schema.$ref !== undefined || besideUnionsCompose(schema);
}

/**
 * Whether the `oneOf` and the `anyOf` a schema writes together compose
 * (#680): each types the schema (`unionTypesSchema`), and read as two
 * `allOf` members — after the members of an `allOf` written beside them,
 * the list `foldSiblingUnions` folds them into — they type it as an
 * `allOf` does (`allOfTypesSchema`: a variant of either brings
 * properties). JSON Schema applies every keyword of one schema, so an
 * instance is one of the first and any of the second, and such a schema
 * is the `allOf` of the two wherever it is written and whatever it is
 * written beside: `{ description: 'A pick.', oneOf: [{ $ref: Pet }, {
 * $ref: Toy }], anyOf: [{ $ref: Owner }, { $ref: Shelter }] }` is read as
 * `{ description: 'A pick.', allOf: [{ oneOf: [...] }, { anyOf: [...] }]
 * }` is — the model `{ name?, toy?, ownerId?, shelterId? }` as a field, a
 * body, a parameter, an array's items, a map's values or a union's
 * variant, and as the component `Pick`, which is no named union — and so
 * is the same schema with the description written as `allOf: [{
 * description: 'A pick.' }]` (#680: only the component beside such an
 * `allOf` read both unions, #613 review; the plain component was the
 * named union of the `oneOf`'s variants and the schema inline, in either
 * spelling, the union of the `oneOf` alone, the `anyOf` dropped without a
 * word). The one test of every reader that asks which keyword types the
 * schema: `classifyInlineSchema` (`allOf`), the fold (`foldSiblingUnions`),
 * the component readers (`composesComponentModel`, and through it
 * `isNamedUnionSchema`), the nullable wrapper a schema is collapsed by
 * (`nullableUnionBranch`, `flaggedNullableUnionBranch`: a composed schema
 * is none, each of its axes being a member's, decided per axis by
 * `nullableAxisBranch`), `allOfReadAsMember`, `unwrapNullableField`, the
 * owner of a chain (`composesOwnChain`) and the single-resource unwrap
 * (`isSingleResourceWrapper`).
 *
 * False for every other schema, which is read as it was. One typing union
 * beside one that only limits the schema (`anyOf: [{ required: ['a'] }, {
 * required: ['b'] }]`) is the single union (#613). A `oneOf` of string
 * consts keeps the reading it has alone, decided before any composition
 * (`constUnionEnumMembers`): the enum (`isEnumComponentSchema`,
 * `inlineEnumSpelling`), or the union of one literal a lone const is
 * inline. And two typing unions that compose no object — two unions of
 * primitives, of arrays or of consts, no variant of which is a `$ref` or
 * declares properties, so that neither is a member the readers of an
 * inline `allOf` take for one that brings an object
 * (`declaresInlineProperties`, `referencesThroughUnion`) — are
 * not composed: the `allOf` of the two types nothing, as an `allOf` of two
 * primitives types nothing and leaves the schema to its own keywords, so
 * the schema is typed by its `oneOf`, as it is without the `anyOf`, at
 * every site (the component beside an `allOf` that only annotates it too,
 * which was a model of whatever the component reader flattened), and the
 * `anyOf` is reported (`warnOnUnreadUnion`). A `$ref` variant brings its
 * component however many variants the union holds, so a `oneOf` of one
 * `$ref` beside an `anyOf` of one composes as two `allOf` members that
 * each wrap one `$ref` do, and as the same unions of two always did: `{
 * oneOf: [{ $ref: Pet }], anyOf: [{ $ref: Owner }] }` is the model of
 * `name` and `ownerId` wherever it is written, with the description
 * beside the unions or in an `allOf` member, and so is the same pair with
 * a `null` variant in each, which admits `null` (#717: one `$ref` each,
 * and a nullable wrapper around one, counted among the unions that
 * compose nothing — the union of one `(Pet)`, or `nullable<Pet>`, the
 * `anyOf` reported and never read — while `allOf: [{ oneOf: [{ $ref: Pet
 * }] }, { anyOf: [{ $ref: Owner }] }]` as a component was the model, as
 * the component beside an annotating `allOf` had been until #680 read the
 * pair as composing nothing).
 * Beside an `allOf` that types the schema the unions are members already
 * (`foldSiblingUnions`), and this is not asked.
 */
export function besideUnionsCompose(schema: SchemaObject): boolean {
  if (schema.$ref !== undefined || schema.oneOf === undefined || schema.anyOf === undefined) return false;
  // A union of string consts is an enum, decided before any composition.
  if (constUnionEnumMembers(schema) !== null) return false;
  const unions = besideUnionMembers(schema);
  return unions.length === 2 && allOfTypesSchema([...(schema.allOf ?? []), ...unions], schema);
}

/**
 * Whether a component schema's model is composed (`extractAllOfModel`,
 * reading `componentAllOfMembers`): it writes an `allOf` that types it
 * (`allOfTypesSchema`) or one beside properties of its own, or a typing
 * `oneOf`/`anyOf` beside properties of its own (#429: `Pet: { properties:
 * { id }, oneOf: [{ ownerId }, { shelterId }] }` is the object and one of
 * the variants, so its model flattens or dispatches the union as an
 * `allOf: [{ properties: { id } }, { oneOf: [...] }]` does; before, the
 * union was not read, and only a component that inherited `Pet` through an
 * `allOf` member carried the variants' properties), or it is a bare `$ref`
 * to another component (`CatAlias: { $ref: Cat }`, with or without text,
 * flags, limits or `x-*` keys beside the `$ref`), which composes the
 * component it names exactly as `CatAlias: { allOf: [{ $ref: Cat }] }`
 * does (#618: it was read from its own `properties`, which it has none of,
 * so it was a model with no fields, and every `$ref` to it was typed as
 * that empty model, while the `allOf` spelling carried `Cat`'s fields). A
 * bare `$ref` alias of an enum, array or primitive component never reaches
 * the model readers (`extractSchemas` reads it through to what it names;
 * #512, #560), so it is unchanged by this. A `oneOf`/`anyOf` with
 * no properties beside it is a named union (`isNamedUnionSchema`), an
 * enum, an array or a primitive component, never composed here; an empty
 * `properties: {}` declares nothing (`hasFoldableProperties`), so it leaves
 * the union a named union as before. So does an `allOf` whose members only
 * annotate or limit the schema — `New: { allOf: [{ description: 'A new
 * pet.' }], oneOf: [{ $ref: Pet }, { $ref: Toy }] }`, `allOf: [{
 * minProperties: 1 }]`, `allOf: []` — beside one typing union with no
 * properties of its own: such an `allOf` does not type the schema, by the
 * one predicate `foldSiblingUnions` reads an inline schema by
 * (`allOfTypesSchema`), so the union is the keyword that types it, and the
 * component is the named union `New` of `Pet` and `Toy` that `{
 * description: 'A new pet.', oneOf: [...] }` is, the members part of its
 * wrapper (#613: any `allOf` made the component composed, and the union
 * was flattened into `New { name?, toy? }`, the variants' properties as
 * optional fields with no variants, while the same schema inline was the
 * union). An `allOf` that only annotates or limits with no typing union
 * beside it still composes, as it did — a fieldless model, unless the
 * component is read as a primitive (`isPrimitiveComponentSchema`). And a
 * component that writes a typing `oneOf` beside a typing `anyOf` is
 * composed of the two wherever they compose (`besideUnionsCompose`),
 * beside such an `allOf` or beside none: two axes a named union cannot
 * carry (`compositionKind` names one), read as two members, each
 * flattened or dispatched on its own, exactly as the same schema is the
 * `allOf` of the two inline — `Pick: { description: 'A pick.', oneOf: [{
 * $ref: Pet }, { $ref: Toy }], anyOf: [{ $ref: Owner }, { $ref: Shelter }]
 * }` is `Pick { name?, toy?, ownerId?, shelterId? }` with no variants, as
 * `Pick: { allOf: [{ description: 'A pick.' }], oneOf: [...], anyOf: [...]
 * }` is (#680: without the `allOf` it was the named union of `Pet` and
 * `Toy`, the `anyOf` dropped, and `oagen diff` between the two spellings
 * exited 2). Two unions that compose no object leave the component the
 * named union, enum or wrapper its `oneOf` makes it, in both spellings.
 */
function composesComponentModel(schema: SchemaObject): boolean {
  // A component written as a bare `$ref` composes one member, the reference (#618).
  if (schema.$ref !== undefined) return true;
  // Its `allOf`, or the `oneOf` and the `anyOf` it writes together (#680).
  if (allOfComposesComponent(schema) || besideUnionsCompose(schema)) return true;
  return schema.allOf === undefined && hasFoldableProperties(schema) && besideUnionMembers(schema).length > 0;
}

/**
 * Whether a component schema's `allOf` is what composes it
 * (`composesComponentModel`): one that types the schema
 * (`allOfTypesSchema`), one beside properties of its own, or one with no
 * typing union beside it — and any `allOf` beside a `$ref`, which is read
 * alone (#618). An `allOf` whose members only annotate or limit the schema
 * beside a typing union composes nothing by itself: beside one union the
 * component is the named union (#613), and beside a `oneOf` and an `anyOf`
 * it is composed of the two, or not, as it is with no `allOf` at all
 * (`besideUnionsCompose`; #680). The test the member readers make of a
 * member, or of the component a `$ref` member names
 * (`readComponentAllOfMember`, `memberUnions`): one whose `allOf`
 * composes it is read as a component is, through its own members — the
 * dispatcher found among them its own model's when a `$ref` names it as a
 * component, and the reading model's when it is an inline wrapper, which
 * has no model of its own (`composedInlineMember`; #714); any other is
 * read as the unions and properties it writes, which
 * are then the reading model's to dispatch or flatten (#429) — so a member
 * that writes both unions is read alike with the description beside them
 * and with it in an `allOf` member (#680: the second spelling was read as
 * a component, and a dispatcher among its unions was lost to the model
 * naming it, variants and all, where the first kept it). The one test of
 * every reader that asks whether a referenced component's `allOf` composes
 * it or only annotates it: the owner of a chain (`composesOwnChain`), the
 * wrapper that declares nothing (`declaresOnlyNullable`) and the
 * pagination walk's direct member (`collectObjectProperties`).
 */
export function allOfComposesComponent(schema: SchemaObject): boolean {
  if (schema.allOf === undefined) return false;
  // Beside a `$ref` nothing but annotations is read for the model: the
  // reference composes the component (#618).
  if (schema.$ref !== undefined) return true;
  // A typing union beside an `allOf` that only annotates or limits the
  // schema, with no properties of its own, is the named union (#613).
  return (
    allOfTypesSchema(schema.allOf, schema) || hasFoldableProperties(schema) || besideUnionMembers(schema).length === 0
  );
}

/**
 * Whether `schema` declares at least one property of its own that a
 * composition beside them could carry (see `foldSiblingProperties`). An
 * empty `properties: {}` declares none: folded, it would add an empty object
 * member that types the schema as a model the extractor builds nothing for
 * (`{ properties: {}, allOf: [map] }` is the map, as written).
 */
function hasFoldableProperties(schema: SchemaObject): boolean {
  if (schema.$ref || schema.properties === undefined || Object.keys(schema.properties).length === 0) return false;
  const { type } = schema;
  return type === undefined || type === 'object' || (Array.isArray(type) && type.includes('object'));
}

/**
 * The members a component schema's `allOf` model is built from: the schema's
 * own `properties` and `required`, when it declares a property
 * (`hasFoldableProperties`), as one more member — the first — then the
 * members as written. JSON Schema applies both at once, so
 * `Dog: { allOf: [{ $ref: Pet }], properties: { breed }, required: [breed] }`
 * has `Pet`'s properties and `breed`: the own keywords are read here exactly
 * as `foldSiblingProperties` folds them for an inline schema, and as
 * `mergeAllOfMembers` reads this component when a `$ref` member names it
 * (its own properties, then its members), so the component's model and an
 * inline merge that names it carry its own and inherited properties in the
 * same order (workos/oagen#307: the component's own properties were not
 * read, and `Dog` was `{ name }`). Then a typing `oneOf`/`anyOf` written
 * beside them (`besideUnionMembers`), as the last member, exactly as
 * `foldSiblingUnions` folds it for an inline schema (#398, #429): the
 * component is the base and one of the variants, dispatched or flattened
 * after every always-applying member, whether the union sits beside an
 * `allOf` that types the schema (`NewPet: { allOf: [base], oneOf: [...]
 * }`), beside the component's own `properties` alone (`Pet: {
 * properties: { id }, oneOf: [...] }`, read as a composed model by
 * `composesComponentModel`) or beside the other union, the two composing
 * the component with nothing else (`Pick: { oneOf: [...], anyOf: [...] }`,
 * two members; `besideUnionsCompose`, #680) — and by the predicate
 * `foldSiblingUnions` folds by, `allOfTypesSchema`: a union beside an
 * `allOf` whose members only annotate or limit the schema, with no
 * properties of its own, is
 * no member here but the named union the component is
 * (`isNamedUnionSchema`), so `New: { allOf: [{ description: 'A new pet.'
 * }], oneOf: [{ $ref: Pet }, { $ref: Toy }] }` composes nothing and is the
 * union of `Pet` and `Toy` inline and as the component alike (#613: the
 * union was appended beside any `allOf`, and the component flattened to
 * `New { name?, toy? }`). A
 * component written as a bare `$ref` composes one member and nothing
 * else: the reference as written — `CatAlias: { $ref: Cat, description }`
 * is read as `{ allOf: [{ $ref: Cat }], description }` is (#618) — which
 * every reader follows to the component it names through a chain of
 * aliases (`followMemberRefs`), so the readers key nothing on the member
 * itself. The text, flag, limits and keys written beside the `$ref` are
 * the wrapper's own (`allOfWrapperLayer`, `constraintsEntry`), never a
 * member; `properties`, `required`, an `allOf`, a union or a
 * `discriminator` beside it are not read, here or anywhere a `$ref` is
 * followed (#618 review, #622: nothing but annotations is read beside a
 * `$ref`), so only the `allOf: [{ $ref }]` spelling composes them. Shared
 * by `extractAllOfModel`, at every level of a `$ref` chain, and by
 * `extractDiscriminatedAllOfVariantModels`, whose dispatcher base carries
 * them into every variant. Empty for a component that composes nothing.
 *
 * The members of the `allOf` are the ones every reader of an `allOf` reads
 * (`spliceNestedAllOf`; #675), a member that is itself a bare `allOf`
 * spliced open into its own members, at any depth: `Pet: { allOf: [{ $ref:
 * Animal }, { allOf: [{ oneOf: [{ $ref: Cat }, { $ref: Dog }] }] }] }` is
 * read from the members `{ $ref: Animal }` and `{ oneOf: [...] }`, as `Pet:
 * { allOf: [{ $ref: Animal }, { oneOf: [...] }] }` is, so the union is a
 * direct member's in both spellings — dispatched or flattened by this
 * model, its variant models built, a `discriminator` written beside the
 * component's `allOf` handed to it (workos/oagen#714: the wrapper was a
 * member of its own, read as a composed component whose dispatcher no
 * model carried, so `Pet` was `{ id }` with neither the `discriminator`
 * nor the variants' fields). What a spliced wrapper writes beside its
 * `allOf` takes its place as a member that declares no type, and the
 * `required` it writes is the component's (`ownRequired`). A wrapper the
 * splice leaves closed — a lone member, or one that says more than its
 * members do — stays a member, read through its own members in turn
 * (`composedInlineMember`).
 */
function componentAllOfMembers(schema: SchemaObject): readonly SchemaObject[] {
  if (!composesComponentModel(schema)) return [];
  if (schema.$ref !== undefined) return [{ $ref: schema.$ref }];
  const members = [...(spliceNestedAllOf(schema).allOf ?? []), ...besideUnionMembers(schema)];
  if (!hasFoldableProperties(schema)) return members;
  const { properties, required } = schema;
  return [{ type: 'object', properties, ...(required && required.length > 0 && { required }) }, ...members];
}

/**
 * `variant` carrying `own`'s properties and required names when it is an
 * inline object (`isInlineObjectSchema`), itself otherwise. The schema's own
 * properties come first and win where both declare a name, unless the
 * variant's declaration is the narrower (`narrowsDeclaration`): JSON Schema
 * applies both, so a variant's `kind: { const: 'cat' }` beside an own
 * `kind: { type: 'string', readOnly: true }` is a read-only `'cat'`, and a
 * discriminated union keeps its mapping. A `$ref` to an enum component pins
 * that enum's values (`pinnedValues`), so an own `kind: { $ref: Kind }`
 * stays `Kind` over a variant's `enum` that repeats its values, as an own
 * `enum` of them does. The own declaration's flags, documentation, limits
 * and extensions (`declarationKeywords`) stay the field's wherever the
 * variant's sets none. The required names are the union of both lists.
 */
function conjoinSiblingProperties(variant: SchemaObject, own: SchemaObject): SchemaObject {
  if (!isInlineObjectSchema(variant)) return variant;
  const properties: Record<string, SchemaObject | undefined> = { ...own.properties };
  for (const [name, property] of Object.entries(variant.properties ?? {})) {
    const held = properties[name];
    if (!Object.hasOwn(properties, name)) properties[name] = property;
    else if (isDeclaredProperty(held) && isDeclaredProperty(property) && narrowsDeclaration(property, held)) {
      properties[name] = { ...declarationKeywords(held), ...property };
    }
  }
  const required = [...new Set([...(own.required ?? []), ...(variant.required ?? [])])];
  const folded: SchemaObject = { ...variant, properties, ...(required.length > 0 && { required }) };
  foldedVariantOrigins.set(folded, foldedVariantOrigin(variant) ?? variant);
  return folded;
}

/**
 * Whether a variant's declaration of a property is narrower than the
 * schema's own (`conjoinSiblingProperties`): it is typed by the values it
 * pins (`pinnedValues`: a `const`, an `enum`, or a `$ref` to an enum
 * component, `null` among them when it admits `null`), and the own
 * declaration pins none — and does not forbid a `null` the variant admits
 * (`forbidsNull`) — or pins every one of them and more. Any other pair —
 * the same values, values the own does not all admit (`null` included, so
 * a nullable variant beside an own that forbids `null` keeps the own), a
 * variant that pins none — is not, and the own declaration stays.
 */
function narrowsDeclaration(variant: SchemaObject, own: SchemaObject): boolean {
  const narrow = pinnedValues(variant);
  if (narrow === undefined) return false;
  const wide = pinnedValues(own);
  if (wide === undefined) return !narrow.includes(null) || !forbidsNull(own);
  return narrow.every((value) => wide.includes(value)) && wide.some((value) => !narrow.includes(value));
}

/**
 * Whether a declaration that pins no values forbids `null`: it names a
 * type (`type`) that is not `null` and admits `null` by no spelling the
 * parser reads (`isNullableEnumSchema`). A typeless declaration, or a
 * `$ref`, constrains nothing here.
 *
 * The function asks the `type` itself (`namesNullAlone`), and not
 * `isNullSchema`: a declaration is no variant of a union. So `{ $ref:
 * Name, type: 'null' }` forbids no `null`, as before #873.
 */
function forbidsNull(schema: SchemaObject): boolean {
  return schema.type !== undefined && !namesNullAlone(schema.type) && !isNullableEnumSchema(schema);
}

/**
 * The values a declaration pins a property to, when that is what types it,
 * `null` among them when the declaration admits it: its own `const`,
 * `enum` or `oneOf`/`anyOf` of string consts (`ownPinnedValues`), or those
 * of the schema it reaches (`referencedPinnedValues`) — the enum component
 * its `$ref`, or an `allOf` read as that reference (the spellings that
 * annotate one: a lone `allOf: [{ $ref }]`, or one whose other members add
 * nothing to it, `allOf: [{ $ref }, { description }]`), names, read through
 * a chain of references. So an own
 * `kind: { $ref: Kind }`, `Kind` the enum `[cat, dog]`, pins `cat` and
 * `dog` exactly as an own `kind: { enum: [cat, dog] }` does: it stays over
 * a variant that repeats those values, or names more, and gives way to a
 * variant's `const: cat`. `null` is one more value, admitted by any
 * spelling the parser reads as nullable (`isNullableEnumSchema`: a type
 * list naming `null`, `nullable: true`, a `null` value or variant), so a
 * variant's `{ type: ['string', 'null'], enum: [cat] }` pins `cat` and
 * `null` and is not narrower than an own `enum: [cat, dog]`, which forbids
 * `null`. `undefined` for a declaration that pins none — a plain type, an
 * object, a `$ref` to anything but an enum.
 *
 * A declaration that writes a `$ref` is the reference, as it is to the
 * type builder (`buildTypeRef`). It pins the values of its component, and
 * no keyword beside the `$ref` adds a value or a `null`. So `{ $ref:
 * PlainCat, type: ['string', 'null'] }` over a `PlainCat` that admits no
 * `null` pins what `{ $ref: PlainCat }` pins. The same holds for `nullable:
 * true`, for an `enum:` list that names `null` and for a `oneOf`/`anyOf`
 * beside the `$ref`. Follow-up of workos/oagen#798: the reader asked such
 * a declaration for its own word (`isNullableEnumSchema`), and the `type`
 * list gave it a `null`. Then a variant that declares its property so did
 * not narrow an own `{ type: 'string' }` (`narrowsDeclaration`), and an own
 * declaration written so gave way to a variant `const` that repeats its
 * value. The type builder typed the declaration `PlainCat` in each place.
 *
 * `component` says that `schema` is a component, which a `$ref` names by
 * its key (`referencedPinnedValues`). A component that declares an enum
 * beside a `$ref` is that enum to the readers of a component
 * (`enumComponentDeclaration`), and a `$ref` to it is typed by its name.
 * So such a component is read by its own keywords, as before.
 */
function pinnedValues(
  schema: SchemaObject,
  seen: ReadonlySet<SchemaObject> = new Set(),
  component = false,
): readonly unknown[] | undefined {
  // A `$ref` is the reference. A component that declares an enum beside a `$ref` is that enum.
  if (schema.$ref && !(component && isEnumComponentSchema(schema))) return referencedPinnedValues(schema, seen);
  const values = ownPinnedValues(schema) ?? referencedPinnedValues(schema, seen);
  if (values === undefined) return undefined;
  return isNullableEnumSchema(schema) && !values.includes(null) ? [...values, null] : values;
}

/** The values `schema` pins by its own `const`, `enum` or `oneOf`/`anyOf` of string consts; `undefined` when it pins none that way. */
function ownPinnedValues(schema: SchemaObject): readonly unknown[] | undefined {
  const kind = classifyInlineSchema(schema);
  if (kind === 'const') return [schema.const];
  if (kind === 'enum') return schema.enum;
  return isConstUnionEnumSchema(schema) ? (constUnionEnumMembers(schema) ?? undefined)?.map((m) => m.value) : undefined;
}

/**
 * The values the one schema a declaration reaches pins (`pinnedValues`):
 * the component its `$ref` names (`componentSchemaOf`), the member its
 * `allOf` is typed as (`allOfReadAsMember`: a lone member, or the `$ref`
 * member beside members that add nothing to it), `null` set aside where
 * the `allOf` vetoes it (`allOfVetoesNull`; #716) or where, in an OAS 3.1
 * document, the keywords beside the `$ref` reject it
 * (`referenceSiblingsRejectNull`; #785 review), or the variant its
 * nullable union wrapper collapses to (`nullableUnionBranch`). `undefined`
 * when it reaches none — an `allOf` merged into a model among them — or one
 * already read (a cycle of references, which runs through a `$ref`: the
 * copy `allOfReadAsMember` makes of a lone inline member is never reached
 * twice).
 *
 * The reader asks a `$ref` for the keywords beside it in each place that a
 * declaration writes one. The places are the declaration itself, and the
 * member that its `allOf` is read as. So `{ allOf: [{ $ref: CatKind, type:
 * 'string' }] }` over a nullable `CatKind` pins no `null`, as `{ $ref:
 * CatKind, type: 'string' }` and `{ type: 'string', allOf: [{ $ref:
 * CatKind }] }` pin none. The type builder reads that member the same way
 * (`buildTypeRef`). workos/oagen#785 review (Greptile): the reader went
 * from the member to its component, and read no keyword beside the `$ref`.
 * `allOfVetoesNull` does not ask the member that the `allOf` is read as,
 * so the `allOf` kept the `null`. Then a variant that declares its
 * property so did not narrow an own `{ type: 'string' }`
 * (`narrowsDeclaration`), and the field was the broad string.
 *
 * The reader does not ask the branch of a nullable union wrapper: the
 * wrapper admits `null` by its own word, whatever its branch rejects.
 */
function referencedPinnedValues(schema: SchemaObject, seen: ReadonlySet<SchemaObject>): readonly unknown[] | undefined {
  const kind = classifyInlineSchema(schema);
  const reached =
    kind === 'ref'
      ? schema
      : kind === 'allOf'
        ? allOfReadAsMember(schema)
        : kind === 'union'
          ? nullableUnionBranch(schema)
          : undefined;
  const next = reached?.$ref ? componentSchemaOf(reached.$ref) : reached;
  if (next === undefined || seen.has(next)) return undefined;
  // A `$ref` that names a component by its key reaches the component itself. A JSON pointer reaches a declaration.
  const component = componentKeyOf(reached?.$ref) !== undefined;
  const values = pinnedValues(next, new Set([...seen, next]), component);
  // Ask the `$ref` for the keywords beside it: the declaration itself, or the member that its `allOf` is read as.
  const reference = kind === 'union' ? undefined : reached;
  const vetoed =
    (kind === 'allOf' && allOfVetoesNull(schema)) ||
    (reference !== undefined && referenceSiblingsRejectNull(reference));
  return vetoed ? values?.filter((value) => value !== null) : values;
}

/** The document's variant each folded copy was made from (`conjoinSiblingProperties`). */
const foldedVariantOrigins = new WeakMap<SchemaObject, SchemaObject>();

/** The document's variant `variant` is a folded copy of, or `undefined` when it is the document's own. */
export function foldedVariantOrigin(variant: SchemaObject): SchemaObject | undefined {
  return foldedVariantOrigins.get(variant);
}

/**
 * The `oneOf`/`anyOf` lists `warnOnUncarriedProperties` has reported, so a
 * union is reported once however many times it is typed. Keyed by the list,
 * which every nullable unwrap keeps while it copies the schema around it.
 * Replaced per document (`resetFoldWarnings`).
 */
let reportedUncarriedProperties = new WeakSet<readonly SchemaObject[]>();

/** The `anyOf` lists `warnOnUnreadUnion` has reported, keyed and replaced as `reportedUncarriedProperties` is. */
let reportedUnreadUnions = new WeakSet<readonly SchemaObject[]>();

/** Forget which unions `warnOnUncarriedProperties` and `warnOnUnreadUnion` have reported; called once per document (`extractSchemas`). */
export function resetFoldWarnings(): void {
  reportedUncarriedProperties = new WeakSet();
  reportedUnreadUnions = new WeakSet();
}

/**
 * Warn, once per union, when a typing `anyOf` written beside a typing
 * `oneOf` is not read: the two compose nothing (`besideUnionsCompose` —
 * two unions of primitives, of arrays or of consts, no variant of which
 * is a `$ref` or declares properties), no `allOf` that types the schema
 * takes them as members, and
 * the schema is typed by its `oneOf` alone, as it is without the `anyOf`
 * (#680: the `anyOf` was dropped without a word). Called by
 * `schemaToTypeRef` with the context it types the schema under, before the
 * fold, on the schema as written; by the response and request-body paths
 * on a body as written, as `warnOnUncarriedProperties` is; and by
 * `extractSchemas` for a component its two unions do not compose, under
 * the component's key — a component composed by `properties` of its own
 * reads both unions as members and is not reported.
 */
export function warnOnUnreadUnion(
  schema: SchemaObject,
  contextName: string | undefined,
  parentModelName?: string,
): void {
  if (schema.$ref !== undefined || schema.oneOf === undefined || schema.anyOf === undefined) return;
  if (schema.allOf !== undefined && allOfTypesSchema(schema.allOf, schema)) return;
  if (besideUnionMembers(schema).length < 2 || besideUnionsCompose(schema)) return;
  if (reportedUnreadUnions.has(schema.anyOf)) return;
  reportedUnreadUnions.add(schema.anyOf);
  const context =
    contextName === undefined ? '' : ` (context: ${parentModelName ? `${parentModelName}.` : ''}${contextName})`;
  console.warn(
    `[oagen] Warning: \`anyOf\` beside \`oneOf\` is not read: the two unions cannot both type the schema, which is typed by its \`oneOf\` alone${context}`,
  );
}

/**
 * Warn, once per union, when `properties` written beside a typing
 * `oneOf`/`anyOf` are not carried into a variant that may be an object — a
 * `$ref`, an `allOf`, a nested union, a map, or a nullable union wrapper
 * around an object — because only an inline object variant takes them
 * (`foldSiblingProperties`). A primitive, array or enum variant is no object
 * and is not reported. Called by `schemaToTypeRef` with the context it types
 * the schema under, before the fold, on the schema as written — and by the
 * response and request-body paths, which fold a body before anything types
 * it, on the body as written under the body's name.
 */
export function warnOnUncarriedProperties(
  schema: SchemaObject,
  contextName: string | undefined,
  parentModelName: string | undefined,
): void {
  const variants = schema.oneOf ?? schema.anyOf;
  if (!variants || !hasFoldableProperties(schema) || classifyInlineSchema(schema) !== 'union') return;
  if (reportedUncarriedProperties.has(variants)) return;
  const uncarried: number[] = [];
  variants.forEach((variant, index) => {
    if (isNullSchema(variant) || isInlineObjectSchema(variant)) return;
    const kind = classifyInlineSchema(unwrapNullableSchema(variant));
    if (kind === 'ref' || kind === 'allOf' || kind === 'union' || kind === 'map' || kind === 'object') {
      uncarried.push(index + 1);
    }
  });
  if (uncarried.length === 0) return;
  reportedUncarriedProperties.add(variants);
  const keyword = schema.oneOf ? 'oneOf' : 'anyOf';
  const which = uncarried.length === 1 ? `variant ${uncarried[0]} is` : `variants ${uncarried.join(', ')} are`;
  const context =
    contextName === undefined ? '' : ` (context: ${parentModelName ? `${parentModelName}.` : ''}${contextName})`;
  console.warn(
    `[oagen] Warning: \`properties\` beside \`${keyword}\` are carried into its inline object variants only; ${which} typed as written, without them${context}`,
  );
}

/**
 * The synthetic context names a multi-type inline variant's non-object
 * members are typed and extracted under, chosen so the models they name can
 * never collide with a model named from one of the variant's own properties.
 * An `array` member's items go under `item` (`<Variant>Item`), falling back
 * to `array_item` (`<Variant>ArrayItem`) and then `array_item2`,
 * `array_item3`, ... when a property already claims that name; any other
 * member goes under `value` (`<Variant>Value`), then `member_value`,
 * `member_value2`, .... A candidate is skipped when the model name
 * `qualifyInlineModelName` derives from it equals one derived from a
 * property — compared after qualification, so a property `items`, whose
 * name singularizes to `<Variant>Item`, blocks `item` as well.
 * This is the single source of these names for the TypeRef builder
 * (`multiTypeMembers`) and the extractors (`variantMemberSchemas`), for an
 * inline variant — and for a component that is a model beside other types
 * (`multiTypeModelChain`; #730), whose members that are no array are typed
 * under `value` too, and whose `array` member under `item` until its plan
 * is decided (`MultiTypeModelOwner.items`).
 */
export function variantMemberKeys(variant: SchemaObject, variantName: string): { item: string; value: string } {
  const modelNameFor = (key: string): string => qualifyInlineModelName(toPascalCase(key), variantName);
  const claimed = new Set(Object.keys(variant.properties ?? {}).map(modelNameFor));
  const pick = (preferred: string, fallback: string): string => {
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? preferred : i === 1 ? fallback : `${fallback}${i}`;
      if (!claimed.has(modelNameFor(candidate))) return candidate;
    }
  };
  return { item: pick('item', 'array_item'), value: pick('value', 'member_value') };
}

/**
 * The schemas carried by the non-object members of a multi-type inline
 * variant (`type: ['object', 'array']` with `items`), keyed by the synthetic
 * context name from `variantMemberKeys` that `schemaToTypeRef` types them
 * under, so an inline object item is `<Variant>Item` (or `<Variant>ArrayItem`
 * when `item` is taken) and its own nested objects `<Variant>ItemChild`.
 * Every extractor re-enters with these under the variant's name so the
 * models line up with the refs by construction. A map member cannot occur
 * here: a variant with `properties` is typed as a model, never as a map.
 */
export function variantMemberSchemas(variant: SchemaObject, variantName: string): Record<string, SchemaObject> {
  const members: Record<string, SchemaObject> = {};
  if (Array.isArray(variant.type) && variant.type.includes('array')) {
    const context = variantMemberKeys(variant, variantName).item;
    if (variant.items) members[context] = variant.items;
    for (const [name, schema] of tupleEntries(variant, context, variantName)) members[name] = schema;
  }
  return members;
}

/**
 * The `$ref` a field's schema is typed as, read through the wrappers
 * `schemaToTypeRef` reads through — a nullable wrapper of any spelling
 * (`unwrapNullableSchema`) and an `allOf` read as its one typing member or
 * as a plain reference (`allOfReadAsMember`), however they nest — with
 * every schema on the way that documents or limits the field, nearest
 * first: the field's own, each wrapper it unwraps to, the members written
 * beside the `$ref` in an `allOf` (`{ allOf: [{ $ref: PetId }, {
 * description }] }`, the usual OAS 3.0 way to document a reference) or
 * beside the member it unwraps to (`{ allOf: [{ oneOf: [{ $ref: PetId },
 * { type: 'null' }] }, { description }] }`; #555) and the `$ref` schema
 * itself, with whatever is written beside it. A bare `$ref` is itself, with
 * the field's schema as its one level. `undefined` when the schema is typed
 * as no reference: an inline schema, or an `allOf` merged into a model.
 */
function wrappedReference(schema: SchemaObject): { reference: SchemaObject; levels: SchemaObject[] } | undefined {
  const levels: SchemaObject[] = [];
  let current = schema;
  for (;;) {
    if (current.$ref !== undefined) {
      levels.push(current);
      return { reference: current, levels };
    }
    levels.push(current);
    const bare = unwrapNullableSchema(current);
    if (bare.$ref !== undefined) {
      levels.push(bare);
      return { reference: bare, levels };
    }
    if (bare !== current) levels.push(bare);
    const member = allOfReadAsMember(bare);
    if (member === undefined) return undefined;
    // The other members annotate or limit the field: those beside a plain
    // reference's `$ref`, and those that declare no type beside the one
    // member unwrapped (`annotatingAllOfMembers`), which is read as a copy.
    levels.push(
      ...(member.$ref !== undefined ? (bare.allOf ?? []) : annotatingAllOfMembers(bare)).filter(
        (other) => other !== member,
      ),
    );
    current = member;
  }
}

/**
 * The levels an entry the reference passes declares on, nearest first: the
 * entry's own schema, then each `allOf` member of its that declares no type
 * and so only annotates or limits it (`annotatingAllOfMembers`) — part of
 * the entry's own declaration, as such a member is part of a field's (#555)
 * — so an alias documented that way (`PetKind: { allOf: [{ $ref: Kind }, {
 * description }] }`; #560) documents the site that names it, as the same
 * `allOf` written on the site does. The member the entry is read as — a
 * lone one, the `$ref` itself — is no level: what is written on it is its
 * own, as a component model built from one does not read it (#399), while
 * its limits are conjoined by `extractConstraints` as an `allOf`'s always
 * are.
 */
function aliasEntryLevels(entry: SchemaObject): SchemaObject[] {
  return [entry, ...annotatingAllOfMembers(entry)];
}

/**
 * What a field or parameter schema that references an array or primitive
 * component, or an alias of an enum component, reads the component's
 * declarations through (#399, #512, #560). Such a component, or alias,
 * names no model that could carry what it declares beside its items, its
 * type or its `$ref`, so the site reads that from every entry the reference
 * passes on its way to the declaration — the entry it names, each alias in
 * turn, the array or primitive component itself (`componentEntries`,
 * nearest first), each through the levels it declares the reference on
 * (`aliasEntryLevels`) for its documentation, and once, as one schema, for
 * its limits (`limitEntries`: `extractConstraints` conjoins an entry's
 * annotating members' limits with its own, the entry's `pattern` or
 * `multipleOf` standing where a member's conflicts, as it reads a field's
 * schema; #588 review: folded as levels, a member's `pattern: 'b$'` won
 * over the alias's own `'^a'`) — under its own. An enum component is no entry: the
 * `Enum` carries what it declares, as it does for a bare `$ref` to it, so
 * the site reads the aliases alone and the enum's `example` as that `$ref`
 * reads it (`enumComponent`). A bare `$ref` reads all of it: text, flags,
 * default, examples, `x-*` keys and limits, as the same schema written
 * inline carries them. Under a wrapper the type builder reads through — a
 * nullable one, an `allOf` read as the reference (`wrappedReference`) — the
 * site documents itself: its text, flags, default, examples and keys come
 * from the wrapper and the members written beside the `$ref`, and none from
 * the component (#335 review). Its limits are another matter: the wire
 * enforces the component's whether or not the `$ref` is wrapped, and no
 * model carries them, so they conjoin with the site's own exactly as a bare
 * `$ref`'s do (#512 review). `undefined` for a schema that is no such
 * reference — an inline schema, or a `$ref` to a model, named union or enum,
 * which leaves all of it on that node — and outside an extraction, as
 * `isArrayComponentRef` is.
 */
export interface ComponentReference {
  /** The schemas on the way to the `$ref`, nearest first: the site's own and, under a wrapper, each wrapper, the members beside the `$ref` and the `$ref` schema with whatever is written beside it (`wrappedReference`). */
  own: SchemaObject[];
  /** The levels of every entry the reference passes on its way to the array or primitive, nearest first (`componentEntries`, each entry with its annotating `allOf` members, `aliasEntryLevels`), which the site documents itself from; for an alias of an enum, the aliases' alone. */
  entries: SchemaObject[];
  /** The entries themselves, nearest first, each once: what the site conjoins limits from, an entry's annotating members' read with its own by `extractConstraints` (#588 review: as levels of `entries`, a member's `pattern` or `multipleOf` won over the entry's own, which `combineConstraints` keeps); for an alias of an enum, the aliases alone. */
  limitEntries: SchemaObject[];
  /** The enum component an alias chain ends at (#560), on the schema it declares its members on (`enumComponentDeclaration`), read for its `example`/`examples` as a bare `$ref` to it is, and by a parameter for the fallbacks it reads from any component a bare `$ref` names; absent for an array or primitive component, whose own declarations are among `entries`. */
  enumComponent?: SchemaObject;
  /** Whether the schema is the bare `$ref`, which reads the entries' documentation as well as their limits. */
  bare: boolean;
}

export function componentReference(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): ComponentReference | undefined {
  const wrapped = wrappedReference(schema);
  if (!wrapped || !componentSchemas) return undefined;
  const { reference } = wrapped;
  const declares = namesArrayComponent(reference)
    ? isArrayComponentSchema
    : isPrimitiveComponentRef(reference)
      ? isPrimitiveComponentSchema
      : isEnumAliasRef(reference)
        ? isEnumComponentSchema
        : undefined;
  const target = declares && resolveComponentSchemaRef(reference, componentSchemas);
  if (!declares || !target) return undefined;
  const entries = componentEntries(target, componentSchemas, declares) ?? [target];
  // The enum an alias chain ends at, read on the schema it declares its
  // members on (`enumComponentDeclaration`), as a bare `$ref` to it reads it.
  const last = entries[entries.length - 1];
  const enumComponent = declares === isEnumComponentSchema ? (enumComponentDeclaration(last) ?? last) : undefined;
  const aliases = enumComponent ? entries.slice(0, -1) : entries;
  return {
    own: wrapped.levels,
    entries: aliases.flatMap(aliasEntryLevels),
    limitEntries: aliases,
    ...(enumComponent ? { enumComponent } : {}),
    bare: schema.$ref !== undefined,
  };
}

/**
 * Build a single Field from a schema property entry. Shared across all
 * extraction sites. Pass `componentSchemas` where they are at hand so a
 * field whose schema is a bare `$ref` can take `example`/`examples` from the
 * component it points at, as a parameter does, and what an array or
 * primitive component declares beside its items or its type through its
 * aliases (`componentReference`). `siblingProperties` are the
 * other properties of the object the field belongs to (`collectProperties`);
 * array items and map values use them to step aside from a sibling that
 * would take their singular name (`elementContextName`).
 */
export function buildFieldFromSchema(
  fieldName: string,
  fieldSchema: SchemaObject,
  contextName: string,
  requiredSet: Set<string>,
  componentSchemas?: Record<string, SchemaObject>,
  siblingProperties?: ReadonlyMap<string, SchemaObject>,
): Field {
  // What the field reads from an array or primitive component, or an alias
  // of an enum component, it references (`componentReference`): every
  // entry's limits, and a bare `$ref`'s documentation too. A `$ref` to a
  // model, named union or enum leaves all of it on that node but the
  // `example` and `examples` a field takes from any component a bare `$ref`
  // names — the enum an alias resolves to included (#560). An enum
  // component is read on the schema it declares its members on
  // (`enumComponentDeclaration`), its `allOf` wrapper's examples included,
  // and any other on its wrapper layer, an annotating member's examples
  // included (`referencedComponentLayer`; #679).
  const { settings, constraints } = fieldReading(fieldSchema, componentSchemas);
  const externalDocs = readExternalDocs(settings.externalDocs);
  const extensions = extensionsOf(settings, SCHEMA_CONSUMED_EXTENSIONS);
  const field: Field = {
    name: fieldName,
    type: schemaToTypeRef(fieldSchema, fieldName, contextName, siblingProperties),
    required: requiredSet.has(fieldName),
    description: settings.description,
    // The field schema's own link, read like `description`: a sibling of a
    // `$ref` is the field's, and a bare `$ref` gives none — the referenced
    // model carries its own — unless the `$ref` names an array component.
    ...(externalDocs ? { externalDocs } : {}),
    readOnly: settings.readOnly || undefined,
    writeOnly: settings.writeOnly || undefined,
    deprecated: settings.deprecated || undefined,
    default: settings.default,
    example: settings.example,
    // Only materialise the key when there is something to carry so existing
    // inline snapshots of fields without examples stay byte-identical.
    ...(settings.examples ? { examples: settings.examples } : {}),
    // Keywords written beside a `$ref` (legal in OAS 3.1) are the field's own;
    // a bare `$ref` to a model declares none, and the model carries its limits.
    ...(constraints ? { constraints } : {}),
    ...(extensions ? { extensions } : {}),
  };
  return withObjectLimits(field, fieldSchema, componentSchemas);
}

/**
 * What a field written as `fieldSchema` reads off its levels, as one
 * declaration — `settings`: its `description`, `externalDocs`, `readOnly`,
 * `writeOnly`, `deprecated`, `default`, `example`, `examples` and `x-*`
 * keys, each as `buildFieldFromSchema` carries it — with the limits it
 * conjoins (`constraints`: `schemaConstraints`). The levels are the field's
 * schema and, under it, each `allOf` member that declares no type and so
 * only annotates or limits the field (`annotatingAllOfMembers`; #555:
 * `allOf: [{ $ref: Kind }, { description }]` and `allOf: [{ type: 'string'
 * }, { deprecated: true }]` read neither the text nor the flag) — nearest
 * first, as `wrappedReference` orders them for a reference to an array or
 * primitive component — and, for a bare `$ref` alone, the entries the
 * reference passes (`componentReference`): under a wrapper the field
 * documents itself, from the wrapper and the members beside the `$ref`,
 * and takes none of the component's text, flags, default, examples or keys
 * (#335 review), while its limits conjoin from every entry either way
 * (#512 review). The one reading of a field's settings, shared with the
 * request-body fold (`fieldSettings`), so a folded discriminator carries
 * exactly what the variants' own fields carry (#607 review: the fold read
 * its settings through every hop of the pin walk, a `$ref` under a wrapper
 * included, so two variants writing `kind: { allOf: [{ $ref: CatKind }] }`
 * with `CatKind: { const: 'cat', readOnly: true }` folded to a read-only
 * `kind` where each variant's own field is not).
 */
function fieldReading(
  fieldSchema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): { settings: SchemaObject; constraints: Constraints | undefined } {
  // What the field reads from an array or primitive component, or an alias
  // of an enum component, it references (`componentReference`): every
  // entry's limits, and a bare `$ref`'s documentation too. A `$ref` to a
  // model, named union or enum leaves all of it on that node but the
  // `example` and `examples` a field takes from any component a bare `$ref`
  // names — the enum an alias resolves to included (#560). An enum
  // component is read on the schema it declares its members on
  // (`enumComponentDeclaration`), its `allOf` wrapper's examples included,
  // and any other on its wrapper layer (`referencedComponentLayer`; #679:
  // `Pet: { type: 'object', properties, allOf: [{ example }] }` gave a
  // field `{ $ref: Pet }` no example, while the same key beside the
  // `allOf` was the field's).
  const reference = componentReference(fieldSchema, componentSchemas);
  const target = resolveComponentSchemaRef(fieldSchema, componentSchemas);
  const refTarget = reference ? reference.enumComponent : target && referencedComponentLayer(target);
  const aliases = reference?.entries ?? [];
  const bare = fieldSchema.$ref !== undefined;
  const own = reference?.own ?? [fieldSchema, ...annotatingAllOfMembers(fieldSchema)];
  const levels = bare ? [...own, ...aliases] : own;
  const { example, examples } = resolveExamples(
    [...own, ...(bare ? [...aliases, ...(refTarget ? [refTarget] : [])] : [])].map((level) => ({
      example: level.example,
      examples: nonEmptyExamples(level.examples),
    })),
  );
  // The first level whose link is usable (`readExternalDocs`) gives the field its link.
  const linked = levels.find((level) => readExternalDocs(level.externalDocs));
  // Limits conjoin, as JSON Schema applies every level at once
  // (`schemaConstraints`: the same reading the field's type carries, #545);
  // an `x-*` key the nearer level declares wins, as a collapsed wrapper's
  // does (`withWrapperDocs`). Both start from the component, so its keys
  // come first.
  const constraints = schemaConstraints(fieldSchema, componentSchemas);
  const extensions = levels.reduceRight<Extensions | undefined>((keys, level) => {
    const own = extensionsOf(level, SCHEMA_CONSUMED_EXTENSIONS);
    return own ? { ...keys, ...own } : keys;
  }, undefined);
  const description = levels.map((level) => level.description).find((text) => text !== undefined && text !== null);
  const defaulted = levels.find((level) => level.default !== undefined);
  const settings: SchemaObject = {
    ...(description !== undefined ? { description } : {}),
    ...(linked ? { externalDocs: linked.externalDocs } : {}),
    ...(levels.some((level) => level.readOnly) ? { readOnly: true } : {}),
    ...(levels.some((level) => level.writeOnly) ? { writeOnly: true } : {}),
    ...(levels.some((level) => level.deprecated === true) ? { deprecated: true } : {}),
    ...(defaulted ? { default: defaulted.default } : {}),
    ...(example !== undefined ? { example } : {}),
    ...(examples ? { examples } : {}),
    ...extensions,
  };
  return { settings, constraints };
}

/**
 * The settings a field written as `schema` carries, as the keywords of one
 * declaration — `fieldReading`'s settings with the limits it conjoins
 * beside them — so declarations written through different wrappers and
 * references compare as written ones do (`agreedDeclarationKeys`,
 * `agreedExtensions`): the request-body fold reads each variant's
 * discriminator declaration this way and carries onto the discriminator it
 * rebuilds the settings every variant agrees on
 * (`flattenDiscriminatedUnionBody`; #607 review), and two maps declared
 * for one property are conjoined into one map that carries what each
 * reads this way, whatever wrapper each wears (`conjoinMapDeclarations`;
 * #744).
 */
export function fieldSettings(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): SchemaObject {
  const { settings, constraints } = fieldReading(schema, componentSchemas);
  return { ...settings, ...constraints };
}

/**
 * What one declaration of a property is typed as (`typedDeclaration`):
 * `schema`, the declaration written as the schema the type builder ends up
 * typing it from, with no `null` of its own; `nullable`, whether the type
 * built from the declaration is wrapped in `nullable`; and `shape`, the
 * type built from `schema` as one string, which two declarations share
 * exactly when the parser types them identically but for that `null` and
 * for the limits a field reads by agreement.
 */
export interface TypedDeclaration {
  schema: SchemaObject;
  nullable: boolean;
  shape: string;
}

/**
 * The references `typedDeclaration` is reading through, each by the place
 * it names (`schemaRefOf`), and those among them met again on the way: a
 * component or pointer that reaches itself is not read through.
 */
const referencesBeingRead = new Set<string>();
const referencesMetAgain = new Set<string>();
/**
 * The pointers whose landing `typedDeclaration` is looking up. The lookup
 * merges the fields of the model the pointer enters (`pointerLanding`), a
 * property several of its variants declare among them — the very
 * declarations being compared, when one of them points into its own model
 * (`Pet.x: { $ref: '#/components/schemas/Pet/allOf/0/properties/tags' }`
 * in one variant) — and that merge, which the lookup does not read, asks
 * for the same pointer again: there it stays the reference it is, and the
 * lookup goes on to the landing.
 */
const landingsBeingRead = new Set<string>();

/**
 * A declaration of a property as the type builder types it, for the reader
 * that asks whether several declarations of one property are one shape
 * (`unionOfDeclarations`; #669: compared as written, `data: { $ref: Pets }`
 * in one variant of a split list envelope and `data: { type: 'array',
 * items: { $ref: Pet } }` in the other, both `Pet[]`, were two shapes, the
 * field `Pet[] | Pet[]` and the body no list). It answers for a
 * declaration typed alike wherever it is written — a primitive, a literal,
 * a `$ref`, an array or map of those, a union of them — and reads it as
 * the type builder does:
 *
 * - through every nullable wrapper (`unwrapNullableSchema`: an OAS 3.1
 *   type list naming `null`, OAS 3.0 `nullable: true`, a `oneOf`/`anyOf`
 *   with one non-null variant) and every `allOf` read as one member
 *   (`allOfReadAsMember`), however they alternate;
 * - through a `$ref` to an array or primitive component, or to an alias of
 *   one or of an enum component (`activeArrayComponentPlans`,
 *   `activePrimitiveComponentKeys`, `activeEnumAliasKeys`, each by the key
 *   the `$ref` names), to the schema the component declares, read in turn;
 * - through a JSON Pointer `$ref` deeper into a component to the schema it
 *   settles to the type of, where the document alone tells the settle
 *   walks there (`pointerReadThrough`), read in turn;
 * - and the same inside its array items and map values, a map's values
 *   written under `additionalProperties` whichever keyword types them
 *   (`mapValueSchema`).
 *
 * A reference is read through only to a schema that mints no name either:
 * a `$ref` to an array component with inline object items is `PetsItem[]`,
 * which the same array written inline is not, so it stays the reference it
 * is. So does a `$ref` to a model, an enum or a named union, a pointer the
 * settle is left to type, and a component or pointer that reaches itself.
 * A reference that stays is written `{ allOf: [{ $ref }] }`, the `$ref` in
 * the one spelling every `$ref` to that place shares (`schemaRefOf`), so
 * the declaration documents itself as every wrapped reference does
 * (`fieldReading`) and a pointer is compared by the place it names, never
 * by its text.
 *
 * `schema` carries, as its own keywords, exactly what a field written as
 * the declaration reads: its settings (`fieldReading` — a bare `$ref` to an
 * array or primitive component reads the component's text, flags, default
 * and keys, a wrapped one its own alone), the limits its type carries
 * (`schemaConstraints`, conjoined through every component on the way; a
 * pointer's landing conjoined with what the site writes around the
 * pointer, the landing's first, as the settle conjoins them) and the
 * `format` its type carries (#745): the typed schema's own, else the one
 * the declaration's levels write (`schemaFormat`), so `at: { allOf: [{
 * type: 'string' }, { format: 'date-time' }] }` beside `at: { type:
 * 'string', format: 'date-time' }` is one `string` with `date-time` (the
 * first was a plain `string`, and the two a union). The `null`
 * the declaration admits through any of the wrappers above is `nullable`,
 * and off `schema`. `shape` is the type built from `schema`
 * (`typeShape`), so two declarations are one shape exactly when the type
 * builder builds one type for both: a `$ref` is compared by the reference
 * its key is typed as (`componentTypeRef`; #668), an array written with or
 * without `type: 'array'` is one array, `const: 'cat'` and `type: 'string',
 * enum: ['cat']` one literal, and a `oneOf`/`anyOf` of several variants is
 * the union the type builder builds from it, its own `null` variant or
 * flag with it.
 *
 * `undefined` for a declaration this reading does not stand for, which is
 * compared as written, as before: one typed under a name minted from
 * where it stands (`mintedInlineNames`, and the type built, which must be
 * the same under another context: an inline object, an inline enum, a
 * union with an inline object variant, an `allOf` merged into a model, an
 * array or map of one); one the type builder reports
 * (`typedLeavingNoTrace`: a shape it types `unknown` with a warning,
 * `properties` a union cannot carry, an array component that reaches
 * itself), so the report is made whichever declaration comes first; and
 * any whose reading the type builder would type otherwise than the
 * declaration itself, limits included — checked for every declaration but
 * one still holding a pointer, whose type only the settle knows.
 */
export function typedDeclaration(declaration: SchemaObject): TypedDeclaration | undefined {
  const read = readDeclaration(declaration);
  if (!read) return undefined;
  // The reading must stand for the declaration: nothing the type builder
  // reports about either, a type that names nothing from where it is
  // typed — the same under another context — and one type from both,
  // limits included, which the type built says for every declaration but
  // one still holding a pointer the settle has yet to type. A declaration
  // that fails any of these is compared as written.
  const written = typedLeavingNoTrace(declaration, 'declaration');
  const typed = typedLeavingNoTrace(read.schema, 'declaration');
  if (written.reported || typed.reported) return undefined;
  const elsewhere = typedLeavingNoTrace(declaration, 'elsewhere');
  if (stableStringify(written.type) !== stableStringify(elsewhere.type)) return undefined;
  const whole = read.nullable ? asNullable(typed.type) : typed.type;
  if (!holdsPendingReference(written.type) && stableStringify(written.type) !== stableStringify(whole)) {
    return undefined;
  }
  return { ...read, shape: stableStringify(typeShape(typed.type)) };
}

/** Whether `type` holds a reference the settle has yet to type (`pendingSchemaRef`): a JSON Pointer `$ref` deeper into a component, at any depth. */
function holdsPendingReference(type: TypeRef): boolean {
  let pending = false;
  walkTypeRef(type, {
    model: (reference) => {
      if (isPendingSchemaRef(reference)) pending = true;
    },
  });
  return pending;
}

/**
 * The type `schema` is read as under `contextName`, built leaving no
 * trace, and whether the type builder reports anything about it
 * (`reported`): a shape it does
 * not read and types `unknown`, `properties` a composition cannot carry,
 * an array component that reaches itself. Nothing is printed and nothing
 * remembered as printed — the fold warnings (`rehearse`) and each array
 * component's own, which is asked afresh — so the extraction that keeps
 * the models prints every warning the document deserves, once and with
 * the context it stands in. For `typedDeclaration`, which compares the
 * type and reads no declaration the type builder reports as another's
 * twin: it stays a shape of its own, so the report is made whichever
 * declaration comes first.
 */
function typedLeavingNoTrace(schema: SchemaObject, contextName: string): { type: TypeRef; reported: boolean } {
  const warn = console.warn;
  // Each component that reports a reference to itself once: an array
  // component, and a model component that admits other types (#730).
  const plans: Array<{ warnedSelfReference: boolean }> = [
    ...activeArrayComponentPlans.values(),
    ...new Set([...activeMultiTypeModels.values()].map((listed) => listed.owner)),
  ];
  const warned = plans.map((plan) => plan.warnedSelfReference);
  for (const plan of plans) plan.warnedSelfReference = false;
  let reported = false;
  try {
    const type = rehearse(() => {
      console.warn = () => {
        reported = true;
      };
      return schemaToTypeRef(schema, contextName);
    });
    return { type, reported };
  } finally {
    console.warn = warn;
    plans.forEach((plan, index) => {
      plan.warnedSelfReference = warned[index]!;
    });
  }
}

/**
 * The type `typedDeclaration` compares two declarations by: `type` without
 * the limits a field reads by agreement — its own, and those of its array
 * items and map values, at any depth, under any nullable wrapper — as the
 * comparison of two declarations as written leaves the same keywords out
 * (`LIFTED_DECLARATION_KEYWORDS`). A union's variants keep theirs: a field
 * reads none of them.
 */
function typeShape(type: TypeRef): TypeRef {
  switch (type.kind) {
    case 'nullable':
      return { ...type, inner: typeShape(type.inner) };
    case 'array': {
      const { constraints: _constraints, ...array } = type;
      return { ...array, items: typeShape(type.items) };
    }
    case 'map': {
      const { constraints: _constraints, ...map } = type;
      return { ...map, valueType: typeShape(type.valueType) };
    }
    case 'primitive':
    case 'literal':
    case 'union': {
      const { constraints: _constraints, ...bare } = type;
      return bare;
    }
    case 'model':
    case 'enum':
      return type;
  }
  return assertNever(type);
}

/** `typedDeclaration`'s reading of a declaration, without the type built from it: the reading it makes of a reference's target and of array items and map values in turn. */
function readDeclaration(declaration: SchemaObject): Omit<TypedDeclaration, 'shape'> | undefined {
  const schemas = documentComponentSchemas();
  const { settings } = fieldReading(declaration, schemas);
  const nullable = declaresNull(declaration);
  const wrapped = wrappedReference(declaration);
  if (!wrapped) {
    if (mintedInlineNames('declaration', declaration, undefined).length > 0) return undefined;
    let typed = unwrapNullableSchema(declaration);
    for (let member = allOfReadAsMember(typed); member !== undefined; member = allOfReadAsMember(typed)) {
      typed = unwrapNullableSchema(member);
    }
    // The format the declaration's type carries is the schema's own, as its
    // limits are: the typed schema's where it writes one, else the one the
    // levels around it write (`schemaFormat`; #745).
    const format = typed.format ? undefined : schemaFormat(declaration, schemas);
    return {
      schema: {
        ...typedKeywords(typed),
        ...settings,
        ...schemaConstraints(declaration, schemas),
        ...formatEntry(format),
      },
      nullable,
    };
  }
  const tokens = schemaRefTokens(wrapped.reference.$ref);
  // The reference as it stays: wrapped, so the declaration reads no setting
  // from the component but the limits the wire enforces.
  const reference = (): Omit<TypedDeclaration, 'shape'> => ({
    schema: {
      allOf: [{ $ref: tokens ? schemaRefOf(tokens) : wrapped.reference.$ref }],
      ...settings,
      ...schemaConstraints(declaration, schemas),
      // What the declaration writes around the `$ref`, which the type takes
      // where the component's has none (`withTypeFormat`; #745).
      ...formatEntry(formatOfLevels(wrapped.levels)),
    },
    nullable,
  });
  if (!tokens) return reference();
  const place = schemaRefOf(tokens);
  if (referencesBeingRead.has(place)) {
    referencesMetAgain.add(place);
    return reference();
  }
  if (landingsBeingRead.has(place)) return reference();
  landingsBeingRead.add(place);
  let target: SchemaObject | undefined;
  try {
    target = referenceReadThrough(tokens, schemas);
  } finally {
    landingsBeingRead.delete(place);
  }
  if (!target) return reference();
  referencesBeingRead.add(place);
  let read: Omit<TypedDeclaration, 'shape'> | undefined;
  try {
    read = readDeclaration(target);
  } finally {
    referencesBeingRead.delete(place);
  }
  if (referencesMetAgain.delete(place) || !read) return reference();
  // A component's limits are conjoined by the one reading a field's are
  // (`schemaConstraints`); a pointer's landing is typed first and the site's
  // own conjoined onto it, level by level outward (`resolveSchemaPointers`).
  const limits =
    tokens.length === 1
      ? schemaConstraints(declaration, schemas)
      : wrapped.levels.reduceRight<Constraints | undefined>(
          (held, level) => combineConstraints(held, extractConstraints(level)),
          extractConstraints(read.schema),
        );
  // And its format the target's own where it has one, else the one the
  // declaration's levels write, read where the limits are (#745).
  const format = read.schema.format
    ? undefined
    : tokens.length === 1
      ? schemaFormat(declaration, schemas)
      : formatOfLevels(wrapped.levels);
  return {
    schema: { ...typingKeywords(read.schema), ...settings, ...limits, ...formatEntry(format) },
    nullable: nullable || read.nullable,
  };
}

/**
 * The schema a reference to `tokens` (`schemaRefTokens`) is read through to
 * by `typedDeclaration`: the array or primitive component, or the alias of
 * one or of an enum component, a `$ref` names by its key, or the schema a
 * pointer deeper into a component settles to the type of
 * (`pointerLanding`). `undefined` for any other reference — a `$ref` to a
 * model, an enum or a named union, to a key the document lacks, or a
 * pointer the settle types nothing at the end of — and outside an
 * extraction, as `isArrayComponentRef` is.
 */
function referenceReadThrough(
  tokens: readonly string[],
  schemas: Record<string, SchemaObject> | undefined,
): SchemaObject | undefined {
  if (tokens.length > 1) return pointerReadThrough(schemaRefOf(tokens), schemas);
  const key = tokens[0]!;
  const reads =
    activeArrayComponentPlans.has(key) || activePrimitiveComponentKeys.has(key) || activeEnumAliasKeys.has(key);
  return reads && schemas && Object.hasOwn(schemas, key) ? schemas[key] : undefined;
}

/**
 * The keywords of `schema` that type it: everything but the keywords a
 * field reads from its own schema (`LIFTED_DECLARATION_KEYWORDS`) and its
 * `x-*` keys, which `typedDeclaration` writes as the declaration reads
 * them.
 */
function typingKeywords(schema: SchemaObject): SchemaObject {
  const keys = extensionsOf(schema, SCHEMA_CONSUMED_EXTENSIONS) ?? {};
  const lifted = new Set(LIFTED_DECLARATION_KEYWORDS);
  return Object.fromEntries(Object.entries(schema).filter(([key]) => !lifted.has(key) && !Object.hasOwn(keys, key)));
}

/**
 * The typing keywords (`typingKeywords`) of `typed`, a schema every
 * nullable wrapper and `allOf` read as one member has been stripped from,
 * with no `null` of its own left — a type list of several types names it
 * no more, and `nullable` stays only where it stands for a `null` variant
 * of the schema's own union (`unionFlaggedNullable`) — and with its array
 * items and map values read in turn (`typedDeclaration`), a nullable one
 * written as the nullable wrapper around what it is (`withNullVariant`).
 */
function typedKeywords(typed: SchemaObject): SchemaObject {
  const typing = typingKeywords(typed);
  if (Array.isArray(typing.type) && typing.type.includes('null')) {
    const types = typing.type.filter((type) => type !== 'null');
    if (types.length === 0) delete typing.type;
    else typing.type = types.length === 1 ? types[0] : types;
  }
  if (!unionFlaggedNullable(typed)) delete typing.nullable;
  const nested = (schema: SchemaObject): SchemaObject => {
    const read = readDeclaration(schema);
    return read ? (read.nullable ? withNullVariant(read.schema) : read.schema) : schema;
  };
  const items: unknown = typing.items;
  if (typeof items === 'object' && items !== null && !Array.isArray(items))
    typing.items = nested(items as SchemaObject);
  // A map's values are typed from one schema (`mapValueSchema`), written
  // under `additionalProperties` whichever keyword the document wrote it
  // under, so every map declares its values at one place.
  const values = classifyInlineSchema(typed) === 'map' ? mapValueSchema(typed) : null;
  if (values) typing.additionalProperties = nested(values);
  return typing;
}

/**
 * `schema` under a nullable wrapper: a `oneOf` of its typing keywords
 * (`typingKeywords`) and `{ type: 'null' }`, the wrapper carrying the
 * keywords a field reads from its own schema and the `x-*` keys, so a
 * field written as the wrapper reads what one written as `schema` reads
 * and its type is `schema`'s under `nullable`. The one spelling
 * `typedDeclaration` and `unionOfDeclarations` write a `null` in that the
 * declarations of one shape admit.
 */
export function withNullVariant(schema: SchemaObject): SchemaObject {
  const typing = typingKeywords(schema);
  const said = Object.fromEntries(Object.entries(schema).filter(([key]) => !Object.hasOwn(typing, key)));
  return { ...said, oneOf: [typing, { type: 'null' }] };
}

/**
 * Build an EnumRef the same way the regular enum path does for naming. The
 * `oneOf`/`anyOf` wrapper is the schema that declares this enum, so its
 * `description` and link are the enum's (`rawDescription`,
 * `rawExternalDocs`), as an inline `enum:` schema's are; the members carry
 * each variant's own documentation (`constUnionEnumMembers`).
 */
function buildSyntheticEnumRef(
  members: readonly EnumMember[],
  contextName: string | undefined,
  parentModelName: string | undefined,
  rawExternalDocs: unknown,
  rawDescription: unknown,
  extensions: Extensions | undefined,
): TypeRef {
  return inlineEnumRef(
    inlineEnumName(contextName, parentModelName),
    members,
    rawExternalDocs,
    rawDescription,
    extensions,
  );
}

/**
 * The name `schemaToTypeRef` gives an inline enum typed under `contextName`
 * (`GetPetError404`; `status` → `Status`): qualified by `parentModelName`
 * with its list-item markers stripped (`DirectoryListItem` + `State` →
 * `DirectoryState`) unless the name already starts with it and adds
 * something after it (`extendsParentName`: `Connection` + `ConnectionType` →
 * `ConnectionType`; `Reply` + `Reply` → `ReplyReply`, never the model's own
 * name, workos/oagen#621), then passed through the active
 * `schemaNameTransform` as a component's name is, so a project's rename map
 * (`RadarAction` → `RadarListAction` in `oagen.config.ts`) reaches inline
 * enums too. One rule for every inline enum: an `enum:` list and a `oneOf`
 * of consts (`buildSyntheticEnumRef`) alike.
 */
export function inlineEnumName(contextName: string | undefined, parentModelName: string | undefined): string {
  const baseName = toPascalCase(contextName ?? 'UnknownEnum');
  const cleanParent = parentModelName ? stripListItemMarkers(parentModelName) : undefined;
  const qualifiedName =
    cleanParent && !extendsParentName(baseName, cleanParent) ? `${cleanParent}${baseName}` : baseName;
  return activeSchemaNameTransform ? activeSchemaNameTransform(qualifiedName) : qualifiedName;
}

/**
 * How `schemaToTypeRef` types a schema as an inline enum, when it does: the
 * one decision the typer's enum branches read. Decided on the schema as
 * the typer sees it at those branches — its nullable wrappers removed, so
 * callers unwrap first (`unwrapNullableSchema`): a `oneOf`/`anyOf` whose
 * non-null variants are string `const` schemas (`constUnionEnumMembers`)
 * with two or more members, or any number beside an `enum:` list that
 * restricts them, is a `const-union` enum of those members; an `enum:` list
 * is an `enum-list` enum unless it admits one value alone (`loneEnumValue`:
 * one entry beside any `null` entries, or nothing but `null`), which is
 * typed as the `const` of that value is (`constTypeRef`) and is no enum;
 * every other shape — a `$ref`, an `allOf`, a union of other variants, an
 * object, an array — is not an enum here (an array's items are typed on
 * their own).
 */
export function inlineEnumSpelling(schema: SchemaObject): InlineEnumSpelling | undefined {
  const kind = classifyInlineSchema(schema);
  if (kind === 'union') {
    const members = constUnionEnumMembers(schema);
    if (members !== null && (members.length >= 2 || Array.isArray(schema.enum))) {
      return { spelling: 'const-union', members };
    }
    return undefined;
  }
  if (kind === 'enum' && loneEnumValue(schema.enum) === undefined) return { spelling: 'enum-list' };
  return undefined;
}

/** The two spellings of an inline enum `schemaToTypeRef` lifts (`inlineEnumSpelling`), with the const union's members. */
export type InlineEnumSpelling = { spelling: 'const-union'; members: EnumMember[] } | { spelling: 'enum-list' };

/**
 * The one value an `enum:` list admits, when it admits one alone — the OAS
 * 3.0 spelling of a `const`: its only entry once the `null` entries, which
 * mark nullability, are set aside (`enum: [true]`, `enum: ['a', null]`), or
 * `null` for a list of nothing but `null` (`enum: [null]`, the list
 * `isNullSchema` reads as the `null` schema). `undefined`, which is no JSON
 * value, for a list of two or more other values and for an empty one: those
 * are enums (`inlineEnumSpelling`).
 */
function loneEnumValue(values: SchemaObject['enum']): unknown {
  if (values === undefined || values.length === 0) return undefined;
  const nonNull = nonNullEnumValues(values);
  if (nonNull.length === 0) return null;
  return nonNull.length === 1 ? nonNull[0] : undefined;
}

/**
 * The type of a schema that admits the one value `value`, whichever keyword
 * says so — a `const`, or an `enum:` list of that value alone
 * (`loneEnumValue`) — so the two spellings are one type (#667). A string, a
 * number or a boolean is the literal of that value, kept as the document
 * writes it: `enum: [true]` is `{ kind: 'literal', value: true }`, as
 * `const: true` is, not the string `'true'`. `null` is `nullable<unknown>`.
 * An array is an array of `unknown` and any other object a map of
 * `unknown`, their contents not read: `enum: [{ a: 1 }]` is the map `const:
 * { a: 1 }` is, not the literal `'[object Object]'`. `undefined` for
 * `undefined`, the absence of a value.
 */
function constTypeRef(value: unknown): TypeRef | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { kind: 'literal', value };
  }
  if (value === null) return { kind: 'nullable', inner: { kind: 'primitive', type: 'unknown' } };
  if (Array.isArray(value)) return { kind: 'array', items: { kind: 'primitive', type: 'unknown' } };
  if (typeof value === 'object') return { kind: 'map', valueType: { kind: 'primitive', type: 'unknown' } };
  return undefined;
}

/**
 * The string const a schema pins `property` to in its own `properties`, in
 * either spelling:
 *   { properties: { event: { const: "x" } }, required: ["event"] }
 *   { properties: { event: { type: "string", enum: ["x"] } } }
 * read as the declaration pins it (`pinnedDeclarationValue`): as written
 * — a `null` listed beside the one string set aside, so `{ enum: ["x",
 * null] }` pins `x` as well (#678) — or behind the wrappers the type
 * builder reads the declaration through —
 * `{ allOf: [{ const: "x" }] }`, a nullable wrapper, and, with `schemas`,
 * a `$ref` to a component pinning one value or to an alias of one (#607).
 * Null when it pins none there (`getEffectiveConstPropertyValue` reads
 * through `allOf` wrappers too), and for a schema written as a `$ref`,
 * which pins nothing of its own: nothing but annotations is read beside a
 * `$ref`, so `properties` beside an alias's reference are no declaration
 * here, as they are none for its model (`getEffectiveProperties`,
 * `componentAllOfMembers`; Greptile, #618 review: `CatAlias: { $ref: Cat,
 * properties: { kind: { const: 'other' } } }` had `kind: 'cat'` as a field
 * while a union mapped `'other'` to it).
 */
function getConstPropertyValue(
  schema: SchemaObject,
  property: string,
  schemas?: Record<string, SchemaObject>,
): string | null {
  if (schema.$ref !== undefined) return null;
  const prop = schema.properties?.[property];
  return prop ? pinnedDeclarationValue(prop, schemas) : null;
}

/** What a schema pins as written (`writtenPin`): the one string, and whether the keyword that pins it admits `null` beside it. */
interface WrittenPin {
  value: string;
  admitsNull: boolean;
}

/**
 * The one string a schema pins as written, read by the keyword the type
 * builder types the schema by (`classifyInlineSchema`), with whether that
 * keyword admits `null` beside the string; null when the schema pins no one
 * string.
 *
 *   - A `const`, read before an `enum:` list: a string pins, any other
 *     value pins nothing, and the list beside it is not read (`{ const:
 *     'cat', enum: ['cat', null] }` is the plain literal, admitting no
 *     `null`).
 *   - Else an `enum:` list holding exactly one value once every `null`
 *     entry is set aside (`nonNullEnumValues`), that value a string. A
 *     `null` entry marks the declaration nullable and is no value of its
 *     own, as the type builder reads the list — `enum: ['cat', null]` and
 *     `enum: [null, 'cat']` are the `nullable<"cat">` that `{ type:
 *     ['string', 'null'], const: 'cat' }` is — so both pin `cat` and admit
 *     `null` (#678: the list was read by its length, so the `null` entry
 *     made it two values, the declaration pinned nothing, and a union
 *     carried `{}` under the keyword and no discriminator without it while
 *     its variant's field was the nullable literal). `enum: [null]` holds
 *     no value and `enum: ['cat', 'dog', null]` two, so neither pins.
 *   - A `oneOf`/`anyOf` that types the schema is read as the union it is,
 *     never by a `const` or list read on its own beside it: the enum a
 *     union of string consts beside an `enum:` list declares
 *     (`inlineEnumSpelling`) pins its one member when the list leaves
 *     exactly one (`{ oneOf: [{ const: 'cat' }, { const: 'lion' }], enum:
 *     ['cat', null] }` is the enum of `cat`), and admits `null` by the
 *     union's rule (`constUnionAdmitsNull`) — a `null` variant the list
 *     does not forbid (`enumListAdmitsNull`), or OAS 3.0 `nullable: true`
 *     standing for one, whatever the list says (#677) — so a list naming
 *     `null` admits nothing
 *     without that variant (Greptile, #686 review: the list was read as an
 *     enum of its own, and the request-body fold rebuilt a nullable `kind`
 *     from a variant whose own field is the non-null enum). Any other
 *     union pins nothing, whatever is written beside it.
 *   - An `allOf` that types the schema and is read as no one member — a
 *     merge, which is a model — pins nothing, nor does a type list naming
 *     no type but `null`, which is `nullable<unknown>` whatever is written
 *     beside it.
 *
 * A `$ref` the walk could not follow (no component map handed in, or no
 * schema at its target) is read by the `const` or list written beside it
 * and admits no `null`: nothing beside a `$ref` types the declaration. The
 * leaf the pin walk reads once every wrapper is read through
 * (`declarationPin`); a `$ref` to an enum component is read by the
 * component's rule instead (`enumComponentPin`), and no other site reads a
 * declaration as written.
 */
function writtenPin(schema: SchemaObject): WrittenPin | null {
  const kind = classifyInlineSchema(schema);
  if (kind !== 'ref') {
    if (Array.isArray(schema.type) && schema.type.every((type) => type === 'null')) return null;
    if (kind === 'allOf') return null;
    if (kind === 'union') {
      const spelling = inlineEnumSpelling(schema);
      const members = spelling?.spelling === 'const-union' ? spelling.members : [];
      const [member] = members;
      if (members.length !== 1 || typeof member?.value !== 'string') return null;
      return { value: member.value, admitsNull: constUnionAdmitsNull(schema) };
    }
  }
  if (schema.const !== undefined) {
    return typeof schema.const === 'string' ? { value: schema.const, admitsNull: false } : null;
  }
  const listed = Array.isArray(schema.enum) ? schema.enum : [];
  const values = nonNullEnumValues(listed);
  const [value] = values;
  if (values.length !== 1 || typeof value !== 'string') return null;
  return { value, admitsNull: kind !== 'ref' && listed.includes(null) };
}

function resolveVariantModelName(schema: SchemaObject): string | null {
  if (schema.$ref) {
    // A `$ref` names a model by the component it names; a pointer deeper
    // into one names a schema, not a model, and so names nothing here
    // (#539): the model it stands for is the one the pointed schema is
    // built as, known once every model is (`UnionMember.pointer`; #682).
    const key = componentKeyOf(schema.$ref);
    return key === undefined ? null : resolveSchemaName(key);
  }
  const title = typeof schema['title'] === 'string' ? (schema['title'] as string) : null;
  if (title) return resolveSchemaName(title);
  return null;
}

/** Look up the discriminator's mapped variant name for an inline object
 *  variant by reading its const-valued discriminator property. Returns null
 *  when the variant doesn't pin the property to a string const, or when
 *  the value isn't in the mapping. */
function mapVariantToDiscriminatorEntry(
  variant: SchemaObject,
  discriminator: { property: string; mapping: Record<string, string> },
): string | null {
  const value = getConstPropertyValue(variant, discriminator.property);
  if (value === null) return null;
  // Own keys only: a const spelled like an inherited property (`constructor`)
  // must not resolve to `Object.prototype`'s.
  return Object.hasOwn(discriminator.mapping, value) ? (discriminator.mapping[value] ?? null) : null;
}

/**
 * The spec's own `discriminator.mapping` as an inline union carries it: each
 * target with a leading `#/components/schemas/` stripped and otherwise as the
 * document spelled it (`cat_dto` stays `cat_dto`; a target in another section
 * stays whole) — unlike a named union's, whose targets are resolved to IR
 * model names (`namedUnionDiscriminator`) — except an entry whose target is
 * a pointer deeper into a component, which is settled to the model the
 * schema it points at is built as (`deferPointerMappingEntries`; #539,
 * #619): a pointer (`Zoo/properties/dog`) names no model, cleaned or not. The one reader for every site
 * that builds an inline union, a field or a response (`schemaToTypeRef`) and
 * a request body (`typePickedRequestBody`) alike, so the same union reads the
 * same wherever it is written and the differ can tell a key a new variant
 * brings from one that names no variant (#458 review).
 */
function inlineMappingTargets(mapping: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(mapping ?? {}).map(([k, v]) => [k, inlineMappingTarget(v)]));
}

/** One target as an inline union's mapping spells it (`inlineMappingTargets`): a leading `#/components/schemas/` stripped, the rest as written. */
function inlineMappingTarget(target: string): string {
  return target.replace(/^#\/components\/schemas\//, '');
}

/**
 * The names reserved for a union typed under `contextName`: the set an
 * enclosing field handed down (`reservedNames`, for a union among a field's
 * array items or map values), else the inline names the field's own sibling
 * properties mint (`reservedInlineNames`), else nothing. The extractor
 * derives the same set at each of those levels, so the reference and the
 * model step around a sibling's name identically.
 */
function reservedNamesFor(
  contextName: string | undefined,
  siblingProperties: ReadonlyMap<string, SchemaObject> | undefined,
  parentModelName: string | undefined,
  reservedNames: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  if (reservedNames) return reservedNames;
  if (contextName === undefined) return NO_RESERVED;
  return reservedInlineNames(contextName, siblingProperties, parentModelName);
}

/**
 * Name the inline object variants of a field's `oneOf`/`anyOf` exactly as the
 * inline-model extractors do (`extractInlineModelsFromProperties` in
 * inline-models.ts, and `extractNestedSchema` / `extractInlineModelDeep`
 * here): the union's base name is the field's qualified inline name, the
 * names the field's sibling properties mint — or the set handed down from an
 * enclosing field — are reserved (`reservedNamesFor`), and
 * `nameInlineVariants` hands out the variant names from there. Returned keyed
 * by variant schema identity.
 */
function nameInlineObjectVariants(
  union: SchemaObject,
  contextName: string | undefined,
  parentModelName: string | undefined,
  siblingProperties: ReadonlyMap<string, SchemaObject> | undefined,
  reservedNames: ReadonlySet<string> | undefined,
): Map<SchemaObject, string> {
  const baseInlineName = qualifyInlineModelName(toPascalCase(contextName ?? 'UnknownModel'), parentModelName);
  return nameInlineVariants(
    union,
    baseInlineName,
    reservedNamesFor(contextName, siblingProperties, parentModelName, reservedNames),
  );
}

/**
 * The TypeRef for an inline object variant whose extracted model is
 * `modelName`, keeping every other type the variant allows. Mirrors what
 * `schemaToTypeRef` builds for the same schema — one member per non-null
 * entry of a `type` array, `union`-wrapped when there is more than one,
 * `nullable`-wrapped when `null` or OAS 3.0 `nullable: true` is present —
 * with the `object` member swapped for a ref to `refName`: the model's own
 * name, or the component the spec's `discriminator.mapping` points the
 * variant's const at, which substitutes for the model exactly as it does
 * inline (`mapVariantToDiscriminatorEntry`).
 * `type: ['object', 'string']` → `union[model, string]`,
 * `['object', 'integer', 'null']` → `nullable<union[model, integer]>`,
 * `['object', 'null']` / `nullable: true` → `nullable<model>`.
 * A `oneOf: [X, { type: 'null' }]` variant has no `properties` of its own
 * and never reaches this path; `schemaToTypeRef` types it directly.
 *
 * Anything inline under a non-object member is named from the variant's
 * model — never from the union's field, and never from the mapping: an
 * `array` member types its items under `modelName` as parent with the
 * context `variantMemberKeys` picks (`item` → `<Variant>Item`, or
 * `array_item` → `<Variant>ArrayItem` when a property claims `item`), and
 * any other member under its `value` key (`<Variant>Value` for an inline
 * enum, else `<Variant>MemberValue`). The extractor materializes those
 * members under the same model (`variantMemberSchemas`), which it builds
 * whether or not the mapping redirects the object member; naming them from
 * the mapped component would reference `CatItem`, which nothing extracts,
 * and naming them from the field would hand variant 0's model name to every
 * variant's items.
 *
 * The variant's own limits ride on what it is typed as, where that can
 * carry them (#545): the union of a multi-type variant, under its nullable
 * wrapper — `{ type: ['object', 'string'], properties, maxLength: 5 }` is
 * `union<Model | string>` with `{ maxLength: 5 }` — as a type list's are
 * the union's, its members carrying none, whichever level of the variant
 * writes the limit (`typeListVariants`; #711: `{ type: ['object', 'array'],
 * properties, allOf: [{ items, minItems: 2 }] }` had `{ minItems: 2 }` on
 * its array member too); a model reference carries none, the model its
 * own. Attached here, so a named union's variant (`namedUnionEntry`)
 * carries them as an inline union's does (Greptile, #545 review round 3:
 * the inline caller attached them and the named one did not). Each
 * per-type copy of the variant stands for the variant (`derivedCopy`), so a
 * merge the variant carries is the one the extractor builds for it,
 * whichever type it is read as (`materializingMergedAllOfName`; #566
 * review), and keeps the keywords that apply to an instance of its type, as
 * a type list's copies do everywhere (`typeListCopy`; #616): the `string`
 * member of `{ type: ['object', 'string'], properties }` is `{ type:
 * 'string' }`. A type two members are typed alike as is one member
 * (`dedupeTypeRefs`).
 */
function inlineVariantTypeRef(variant: SchemaObject, modelName: string, refName: string = modelName): TypeRef {
  const modelRef: ModelRef = { kind: 'model', name: refName };
  if (refName !== modelName) redirectedVariantModelRefs.add(modelRef);
  const typeList = Array.isArray(variant.type) ? variant.type : [];
  const nullable = variant.nullable === true || typeList.includes('null');
  const ref = multiTypeMembers(variant, modelName, modelRef);
  return withSchemaKeywords(nullable ? asNullable(ref) : ref, variant);
}

/**
 * The members a schema that is a model and, by its type list, other types
 * besides is typed as, `null` and the schema's limits aside: the model
 * (`modelRef`, the object the list names) in a union with one member per
 * other type, in the list's order, or the model alone when the list names
 * no other type the schema admits. The one builder for both such schemas:
 * an inline object variant of a union (`inlineVariantTypeRef`) and a
 * component (`multiTypeModelTypeRef`; #730). Each other member is the
 * schema read as that type (`typeListCopy`), typed under `modelName` as
 * parent — an `array` member's items under the context `variantMemberKeys`
 * picks (`<Model>Item`), any other member under its `value` key — and
 * carries no limit, whichever level wrote it (`typeListVariants`; #711);
 * a type two members are typed alike as is one member (`dedupeTypeRefs`).
 * A component's `array` member is typed from the plan the component's items
 * were decided by (`items`: `MultiTypeModelOwner.items`), as an array
 * component's reference is (`arrayComponentTypeRef`), so its items step
 * around the names an array component's do; an inline variant has none.
 */
function multiTypeMembers(
  schema: SchemaObject,
  modelName: string,
  modelRef: ModelRef,
  items?: ArrayComponentPlan,
  others?: ReadonlySet<string>,
): TypeRef {
  // The members `others` leaves, a `number` it leaves the integers of read
  // as an `integer` (`typeLeft`): the types an alias narrowed the list to
  // (`multiTypeModelChain`).
  const members = multiTypeMemberSchemas(schema, modelName, true).flatMap(
    ([context, member]): Array<[string, SchemaObject | undefined]> => {
      if (member === undefined || others === undefined) return [[context, member]];
      const left = typeLeft(others, String(member.type));
      if (left === undefined) return [];
      return [[context, left === member.type ? member : derivedCopy({ ...member, type: left }, member)]];
    },
  );
  // The schema's limits are the union's, as a type list's are
  // (`schemaToTypeRef`; #545), so the other members carry none, whichever
  // level of the schema wrote them (`typeListVariants`; #711).
  const { variants } = typeListVariants(
    members.map(([context, member]) => {
      if (member === undefined) return modelRef;
      // A component's `array` member is typed from its plan, once it has one.
      if (member.type === 'array' && items) {
        return schemaToTypeRef(items.schema, items.context, items.name, items.properties);
      }
      return buildTypeRef(member, context, modelName);
    }),
    members.map(([, member]) => (member === undefined ? 'object' : String(member.type))),
  );
  return variants.length > 1 ? typeListUnion({ kind: 'union', variants }) : modelRef;
}

/** The `array` copy of the type list a model component admits other types by (`multiTypeMemberSchemas`), which its plan types and extracts (`MultiTypeModelOwner.items`); `undefined` when the list names no array. */
function multiTypeArrayMember(owner: MultiTypeModelOwner): SchemaObject | undefined {
  if (!owner.others.has('array')) return undefined;
  return multiTypeMemberSchemas(owner.declaration, owner.name).find(([, member]) => member?.type === 'array')?.[1];
}

/**
 * The members of a schema that is a model and, by its type list, other
 * types besides, in the list's order, each as the synthetic property it is
 * typed as (`multiTypeMembers`): the schema read as that type
 * (`typeListCopy`) under the context `variantMemberKeys` picks — `item`
 * for the `array` member, `value` for any other — less the types the
 * schema's composition excludes. With `withModel`, the `object` the list
 * names stands in its place, as `undefined`: the model itself, which no
 * property stands for.
 */
function multiTypeMemberSchemas(
  schema: SchemaObject,
  modelName: string,
  withModel = false,
): Array<[context: string, member: SchemaObject | undefined]> {
  const typeList = Array.isArray(schema.type) ? schema.type : [];
  const keys = variantMemberKeys(schema, modelName);
  return typeList
    .filter((t) => t !== 'null')
    .flatMap((t): Array<[string, SchemaObject | undefined]> => {
      if (t === 'object') return withModel ? [[keys.value, undefined]] : [];
      const copy = typeListCopy(schema, t, { nullable: false });
      return copy === undefined ? [] : [[t === 'array' ? keys.item : keys.value, copy]];
    });
}

function extractEnum(name: string, schema: SchemaObject): Enum {
  // The schema the component declares its members on: itself, or — for a
  // component written as an `allOf` read as its one typing member — that
  // member with the wrapper layer's text, link, flag, default, examples
  // and keys on it (`enumComponentDeclaration`), so `{ allOf: [{ type:
  // 'string', enum }], description }` is read as `{ type: 'string', enum,
  // description }` is.
  const declaration = enumComponentDeclaration(schema) ?? schema;
  // The members of either spelling (`enumMembersOf`), each with its own
  // `description` and `deprecated`. A `null` member or `type: 'null'`
  // variant marks the schema as nullable (OAS 3.1); it is not a value.
  // Nullability is carried on the `$ref` side via
  // `activeNullableEnumComponentKeys`, so it is dropped here instead of
  // emitting a bogus `NULL = "null"` member.
  const values: EnumValue[] = (enumMembersOf(declaration) ?? []).map(toEnumValue);

  const rawDefault = declaration.default;
  const def =
    rawDefault !== undefined && values.some((v) => v.value === rawDefault)
      ? (rawDefault as string | number)
      : undefined;

  // The component's own `description` is the enum's, as a model's is its
  // model's; a lifted inline enum takes its schema's the same way
  // (`collectInlineEnumFromRef`). Present only when it has content.
  return {
    name,
    ...descriptionEntry(declaration.description),
    values,
    default: def,
    ...externalDocsEntry(declaration.externalDocs),
    ...deprecatedEntry(declaration),
    ...schemaExtensionsEntry(declaration),
  };
}
/**
 * The model of a `components/schemas` entry that becomes one (resolved to
 * `name`): a composed component — an `allOf`, a typing union beside
 * properties of its own, a typing `oneOf` beside a typing `anyOf` that
 * compose (#680), or a bare `$ref` to another component, read as
 * `allOf: [{ $ref }]` is (`composesComponentModel`; #618) — through
 * `extractAllOfModel`; any other from its own `properties`, or, with none,
 * the variants of a pure `oneOf`/`anyOf` flattened as optional fields. A
 * bare `$ref` whose chain returns to itself or names no component composes
 * nothing (`bareRefNamesNothing`, which `extractSchemas` reports once), so
 * its model has no fields.
 */
function extractModel(name: string, schema: SchemaObject, schemas?: Record<string, SchemaObject>): Model {
  // A composed component: an `allOf`, its own `properties` beside it read
  // as its first member and a typing union beside either as its last, or a
  // bare `$ref` read as its one member (`componentAllOfMembers`,
  // `composesComponentModel`).
  if (composesComponentModel(schema)) {
    return extractAllOfModel(name, schema, schemas);
  }

  const requiredSet = new Set(schema.required ?? []);
  // The sibling set the field extractor derives for this component too, so
  // array items and map values are named the same on both sides.
  const siblings = collectProperties(schema, schemas);

  // Its own `properties`, or — with none — the variants of a pure
  // `oneOf`/`anyOf` flattened as optional fields (`componentPropertyLedger`,
  // the ledger the nested-model lookup and the field pass read too). This
  // handles schemas like UpdateOrganizationMembership which is a oneOf with
  // mutually exclusive field groups (role_slug vs role_slugs); a variant's
  // field is optional whatever the schema's own `required` says, as it was.
  const emptyRequired = new Set<string>();
  const fields: Field[] = [...componentPropertyLedger(name, schema, schemas).values()].map((entry) =>
    buildFieldFromSchema(
      entry.name,
      declaredComponentProperty(entry),
      name,
      entry.unconditional ? requiredSet : emptyRequired,
      schemas,
      siblings,
    ),
  );

  const catchAll = catchAllFieldOf(name, schema, schemas, siblings);
  if (catchAll) fields.push(catchAll);

  // A named union keeps its variants and discriminator beside the merged
  // fields, the way the same schema written inline keeps them on its union
  // TypeRef (`namedUnionEntry`). `fields` is untouched, so a consumer that
  // does not read `variants` sees the model it always did.
  // The text, link, flag and extensions are the wrapper layer's: the
  // component's own, with an annotating `allOf` member's where it declares
  // none (`allOfWrapperLayer`), as a composed model's are
  // (`extractAllOfModel`). The one `allOf` a component read here can carry
  // is one whose members only annotate or limit it, beside a typing union
  // (`composesComponentModel`; #613): `New: { allOf: [{ description: 'A new
  // pet.' }], oneOf: [...] }` is described "A new pet." as `{ description:
  // 'A new pet.', oneOf: [...] }` is, and the members' limits conjoin with
  // the component's own (`extractConstraints`).
  const layer = allOfWrapperLayer(schema);
  const model: Model = {
    name,
    description: layer.description,
    ...externalDocsEntry(layer.externalDocs),
    fields,
    ...deprecatedEntry(layer),
    ...namedUnionEntry(name, schema, schemas),
    ...constraintsEntry(schema),
    ...schemaExtensionsEntry(layer),
  };
  return withObjectLimits(model, schema, schemas);
}

/** One non-null variant of a `oneOf`/`anyOf`, a named union component's or an inline union's alike (see `unionMembers`). */
interface UnionMember {
  /** The variant as written. */
  raw: SchemaObject;
  /**
   * The component schema a `$ref` variant points at (as `extractAllOfModel`
   * resolves its members), or the one a wrapper variant wraps
   * (`wrappedVariantReference`); `raw` otherwise. Its consts are read
   * through its `allOf` members, a `$ref` member or a `$ref` on the
   * property followed to the component it names
   * (`getEffectiveConstPropertyValue`).
   */
  resolved: SchemaObject;
  /**
   * The model name the variant is referenced by: an inline object variant's
   * extracted model (`nameNamedUnionVariants`, `nameInlineObjectVariants`)
   * — its title alone before the variants are named — a `$ref` variant's
   * component, a wrapper variant's one wrapped component (`nullable<Bird>`,
   * `union<Bird|string>`). `null` for a variant that is none of those (a
   * primitive, an inline enum, an array, an `allOf` merged into a model of
   * its own — titled or not, since no model is extracted under such a
   * variant's title), which a derived discriminator cannot map — and for a
   * variant written as a pointer deeper into a component, whose model no
   * reader knows until every model is built (`pointer`).
   */
  name: string | null;
  /**
   * The `$ref` of a variant written — bare, or under the wrappers a
   * reference is read through (`wrappedVariantReference`) — as a JSON
   * Pointer deeper into a component that lands on a schema
   * (`#/components/schemas/Shelter/properties/dog`), as the document wrote
   * it; `undefined` for every other variant. Such a variant names no
   * component, so it carries no `name`, but it is named all the same: by
   * the model the pointed schema is built as (`ShelterDog`), which the
   * settle knows (`resolveSchemaPointers`). A derived mapping reads its
   * const from the pointed schema (`resolved`) and defers its entry to
   * that settle, as an explicit entry naming the pointer is deferred
   * (`unionConstMapping`, `deferDerivedPointerEntries`; #682).
   */
  pointer?: string;
}

/**
 * Everything the parser decides about a named union, decided once and read by
 * both the model (`namedUnionEntry`) and the extractor
 * (`extractNamedUnionVariantModels`), so the variant TypeRefs and the models
 * and enums minted for them agree by construction.
 */
interface NamedUnionPlan {
  compositionKind: 'oneOf' | 'anyOf';
  /** The non-null variants, in document order; `variants[i]` is built from `members[i]`. */
  members: UnionMember[];
  /** The inline object variants' model names (`nameNamedUnionVariants`). */
  inlineNames: ReadonlyMap<SchemaObject, string>;
  /**
   * Every other non-`$ref` variant (a primitive, an inline enum, an array, a
   * map, an `allOf`, a nested union) as a property of one synthetic object:
   * `variant_<n>` → schema, where n is the variant's 1-based position among
   * the non-null variants. Both sides type and extract that object as a
   * field's parent (`schemaToTypeRef` / `extractInlineModelsFromProperties`
   * under the union's name), so whatever a variant mints — an enum, an
   * array's inline items, a map's values, a nested union's variants — is
   * named `<Union>Variant<n>…` by the one rule the field path uses, and two
   * variants of the same kind can never share a name.
   */
  memberProperties: ReadonlyMap<string, SchemaObject>;
  /** The same, keyed by variant. */
  memberContexts: ReadonlyMap<SchemaObject, string>;
  discriminator?: { property: string; mapping: Record<string, string> };
}

/**
 * True when a component schema is a named union: a `oneOf`/`anyOf` with no
 * `allOf` that types the schema and no `properties` of its own. A `oneOf`
 * beside `properties` is a composed model instead
 * (`composesComponentModel`): the properties are its base and the union is
 * flattened or dispatched after them, as it is beside an `allOf` that
 * types the schema (#429). An `allOf` whose members only annotate or limit
 * the schema (`allOfTypesSchema`: `allOf: [{ description }]`, `allOf: [{
 * minProperties: 1 }]`, `allOf: []`) composes nothing, so a union beside
 * it is a named union, the members part of its wrapper — `New: { allOf:
 * [{ description: 'A new pet.' }], oneOf: [{ $ref: Pet }, { $ref: Toy }]
 * }` is the union of `Pet` and `Toy` that `{ description: 'A new pet.',
 * oneOf: [...] }` is, and that the same schema is inline (#613: it was a
 * composed model, flattened). A component that writes a typing `oneOf`
 * beside a typing `anyOf` that compose is no named union either
 * (`besideUnionsCompose`): it is composed of the two, as the same schema
 * inline is the `allOf` of the two (#680: with no `allOf` beside them it
 * was the named union of the `oneOf`'s variants). A component that is only
 * a nullable wrapper around one plain inline object — `oneOf: [{ type:
 * object, … }, { type: 'null' }]` — is not a named union either: its
 * merged fields already are
 * the object (an inline wrapper collapses to `nullable<model>`, not to a
 * union). Nor is a nullable wrapper around one enum declaration — `oneOf:
 * [{ type: 'string', enum }, { type: 'null' }]`, `oneOf: [{ allOf: [{
 * type: 'string', enum }] }, { type: 'null' }]` — which is the enum
 * component itself, nullable (`isEnumComponentSchema`; #606). A wrapper
 * around one `$ref`, one primitive, or one object that also admits
 * another type (`type: ['object', 'string']`) is a union of one: the
 * model has nothing else to say about it, and the other type would be
 * lost.
 *
 * A union with no variant is no named union (`isEmptyComposition`):
 * `Nothing: { oneOf: [] }`, `Nothing: { anyOf: [] }`. The test reads the
 * keyword that each reader reads the union by: the `oneOf`, or the `anyOf`
 * when the component writes no `oneOf`. The component is then read from
 * its other keywords, as the same schema is inline. With no other typing
 * keyword it declares no type (`declaresNoType`), and a `$ref` to it is
 * `unknown`. Before, such a component was a model with no variant.
 */
function isNamedUnionSchema(schema: SchemaObject): boolean {
  // A composed component is never a named union: one whose `allOf` types it
  // or sits beside its own properties, and a `$ref` with a union beside it,
  // which is the alias of its reference (`composesComponentModel`), the
  // union unread as anything beside a `$ref` is (#618 review): never a named
  // union minting variants of its own.
  if (composesComponentModel(schema) || (!schema.oneOf && !schema.anyOf)) return false;
  // Nor a union with no variant, which types nothing.
  if (isEmptyComposition(schema.oneOf ?? schema.anyOf)) return false;
  if (Object.keys(schema.properties ?? {}).length > 0) return false;
  // A `oneOf`/`anyOf` of string consts, or a nullable wrapper around one
  // enum declaration, is an enum (`isEnumComponentSchema`), not a union —
  // beside an `allOf` that only annotates or limits it too (#613 review).
  if (isEnumComponentSchema(schema)) return false;
  const nonNull = (schema.oneOf ?? schema.anyOf ?? []).filter((v) => !isNullSchema(v));
  return !(nonNull.length === 1 && isPlainObjectSchema(nonNull[0]));
}

/**
 * An inline object that admits nothing but an object (and null): `type:
 * 'object'`, no `type`, `type: ['object', 'null']`, or OAS 3.0 `nullable:
 * true` on one of those. A type list with another member
 * (`['object', 'string']`) is not plain.
 */
function isPlainObjectSchema(schema: SchemaObject | undefined): boolean {
  if (!isInlineObjectSchema(schema)) return false;
  const { type } = schema;
  return !Array.isArray(type) || type.every((t) => t === 'object' || t === 'null');
}

/**
 * The plan for a named union component, or null for any other schema (see
 * `NamedUnionPlan`). Planned once per extraction (`activeNamedUnionMemo`):
 * the model and the extractor both read it, and building it reads every
 * component and every other union (`namedUnionClaimedShapes`). A component
 * that is no Schema Object (`isSchemaObject`: `Anything: true`) is no
 * union, answered before the memo, which only an object can key.
 */
function planNamedUnion(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): NamedUnionPlan | null {
  if (!isSchemaObject(schema)) return null;
  const memo = activeNamedUnionMemo?.plans.get(schema);
  if (memo && memo.name === name && memo.schemas === schemas) return memo.plan;
  const plan = buildNamedUnionPlan(name, schema, schemas);
  activeNamedUnionMemo?.plans.set(schema, { name, schemas, plan });
  return plan;
}

function buildNamedUnionPlan(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): NamedUnionPlan | null {
  if (!isNamedUnionSchema(schema)) return null;
  const compositionKind: 'oneOf' | 'anyOf' = schema.oneOf ? 'oneOf' : 'anyOf';
  const inlineNames = nameNamedUnionVariants(name, schema, schemas);
  const members = unionMembers(schema, inlineNames, schemas);
  const memberProperties = new Map<string, SchemaObject>();
  const memberContexts = new Map<SchemaObject, string>();
  const claimed = namedUnionClaimedShapes(name, schema, schemas);
  members.forEach(({ raw }, index) => {
    if (raw.$ref || inlineNames.has(raw)) return;
    const key = memberContext(`variant_${index + 1}`, raw, name, claimed);
    memberProperties.set(key, raw);
    memberContexts.set(raw, key);
  });
  const discriminator = namedUnionDiscriminator(schema, compositionKind, members, schemas);
  return {
    compositionKind,
    members,
    inlineNames,
    memberProperties,
    memberContexts,
    ...(discriminator ? { discriminator } : {}),
  };
}

/**
 * The `variants`, `compositionKind` and `discriminator` of a named union
 * component (`Model.variants`), or nothing for any other schema. Built the
 * way `schemaToTypeRef` builds the same union inline: a `$ref` variant is a
 * model/enum ref; an inline object variant is referenced by the model
 * extracted for it, a nullable or multi-type one keeping its wrapper
 * (`inlineVariantTypeRef`); a `type: 'null'` variant is dropped; and every
 * other variant is typed as the `variant_<n>` property of the plan's
 * synthetic object, under the union's name, exactly as the extractor
 * materializes it. The spec's own `mapping:` substitutes for an inline
 * variant's name exactly as it does inline (`mapVariantToDiscriminatorEntry`)
 * — on the object member only: the items or values of a multi-type variant's
 * other members are named from the model the plan extracts for it
 * (`inlineNames`, the name `extractNamedUnionVariantModels` builds them
 * under), so the reference and the model agree whatever the mapping says.
 * Derived mappings are read from the same names, so they can only point at
 * models that exist. The one variant of a union of one takes the `format`
 * written beside the union where it has none, as inline (`formatless`;
 * #745).
 */
function namedUnionEntry(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): Pick<Model, 'variants' | 'compositionKind' | 'discriminator'> {
  const plan = planNamedUnion(name, schema, schemas);
  if (!plan) return {};
  const { inlineNames, memberContexts, memberProperties, discriminator } = plan;

  const variants: TypeRef[] = plan.members.map(({ raw }) => {
    const inlineName = inlineNames.get(raw);
    if (inlineName !== undefined) {
      const mappedName = discriminator ? mapVariantToDiscriminatorEntry(raw, discriminator) : null;
      return inlineVariantTypeRef(raw, inlineName, mappedName ?? inlineName);
    }
    if (raw.$ref) return schemaToTypeRef(raw);
    return schemaToTypeRef(raw, memberContexts.get(raw), name, memberProperties);
  });
  // A union of one variant is the schema the document wrote for its
  // variant, so the `format` written beside it is the variant's where the
  // variant has none, as the same union written inline gives it
  // (`formatless`; #745). A union of several carries none.
  if (variants.length === 1) withLevelsFormat(variants[0]!, () => [schema]);
  // An explicit entry written as a pointer is settled to the model the
  // pointed schema is built as (#539, #619), and so is the entry a mapping
  // derived for a variant written as one (#682).
  const written = writtenMappingOf(schema);
  if (discriminator && written)
    deferPointerMappingEntries(written, plan.members, variants, discriminator.mapping, schemas, mappingTargetModelName);
  else if (discriminator)
    deferDerivedPointerEntries(
      plan.members,
      variants,
      discriminator,
      schemas,
      schema.discriminator ? 'keyword' : 'implicit',
    );

  if (schema.discriminator && discriminator) {
    recordDiscriminatorComponents(discriminator, plan.members, variants, schemas);
  }
  return { variants, compositionKind: plan.compositionKind, ...(discriminator ? { discriminator } : {}) };
}

/**
 * The non-null variants of a union — a named union component's, or one
 * written inline as a field's, a body's or an item's — each with the schema
 * its const values and properties are read from (a `$ref` resolved against
 * the components, so a discriminator pinned inside the referenced schema is
 * seen — in its own `properties`, under a `$ref` member of its `allOf`, or
 * as a `$ref` on the property to a const component) and the model name it
 * is referenced by. A variant that wraps one
 * reference to a model (`wrappedVariantReference`) is read as that reference,
 * so its const reaches a derived mapping as a bare `$ref` variant's does (#427).
 * The one reader both derivations share, so a union carries the same
 * mapping inline as it does as a component (#568): `inlineNames` is the
 * name each inline object variant's model takes, as the site decided it
 * (`nameNamedUnionVariants`, `nameInlineObjectVariants`); before the
 * variants are named (`titleMappedVariantNames`) an inline object variant
 * is named by its title alone. A title on any other variant names nothing,
 * since no model is extracted under it. A variant written as a pointer
 * deeper into a component — bare, or under those wrappers — names no
 * component and so carries no name yet: its const is read from the schema
 * the pointer lands on, and it is recorded as a pointer variant
 * (`UnionMember.pointer`), named by the model that schema is built as once
 * the pointer is settled (#682: it was unnamed for good, so a union
 * holding one derived no mapping, while the same variant written `$ref:
 * Dog`, or as an explicit entry naming the pointer, mapped).
 */
function unionMembers(
  schema: SchemaObject,
  inlineNames: ReadonlyMap<SchemaObject, string>,
  schemas: Record<string, SchemaObject> | undefined,
): UnionMember[] {
  const members: UnionMember[] = [];
  for (const raw of schema.oneOf ?? schema.anyOf ?? []) {
    if (isNullSchema(raw)) continue;
    const named = raw.$ref || inlineNames.has(raw) ? raw : (wrappedVariantReference(raw, schemas) ?? raw);
    const target = named.$ref ? componentSchemaOf(named.$ref, schemas) : undefined;
    let name = inlineNames.get(raw) ?? null;
    if (name === null && (named.$ref || isInlineObjectSchema(raw))) name = resolveVariantModelName(named);
    // A `$ref` that names no component but lands on a schema inside one is
    // a pointer variant's: named by the model it settles to (#682).
    const pointer =
      name === null && target !== undefined && isComponentPointer(named.$ref) ? String(named.$ref) : undefined;
    members.push({ raw, resolved: target ?? raw, name, ...(pointer === undefined ? {} : { pointer }) });
  }
  return members;
}

/** Whether `ref` is a JSON Pointer deeper into a component (`#/components/schemas/Shelter/properties/dog`): more than the one token that names a component (`componentKeyOf`). */
function isComponentPointer(ref: unknown): boolean {
  return (schemaRefTokens(ref)?.length ?? 0) > 1;
}

/**
 * The one `$ref` to a model a union's variant wraps, named or inline, read
 * through the wrappers the differ reads a variant's models through
 * (`variantModelNames`):
 * a nullable wrapper (`unwrapNullableSchema`: `anyOf: [{ $ref: Bird }, { type:
 * 'null' }]`), an `allOf` read as its reference (`allOfReadAsMember`), and a
 * nested `oneOf`/`anyOf`, whose primitive, enum, array or map members name no
 * model (`oneOf: [{ $ref: Bird }, { type: 'string' }]`) — nor does a `$ref` to
 * an enum component or an alias of one (#560), or to an array or primitive
 * component, which `extractSchemas` builds no model for (`oneOf: [{ $ref:
 * Bird }, { $ref: Song }]`, typed `union<Bird|Song>`).
 * `undefined` when it wraps no reference to a model, two, or one beside a
 * model the extractor names (an inline object, a merged `allOf`): a mapping
 * key read off that one reference would leave the other model out.
 */
function wrappedVariantReference(
  variant: SchemaObject,
  schemas: Record<string, SchemaObject> = {},
): SchemaObject | undefined {
  const refs: SchemaObject[] = [];
  const visit = (schema: SchemaObject): boolean => {
    const bare = unwrapNullableSchema(schema);
    switch (classifyInlineSchema(bare)) {
      case 'ref': {
        // The component itself, not `activeArrayComponentPlans`, which is
        // empty when `planDispatcherVariants` rehearses (and memoizes) this plan.
        const target = componentSchemaOf(bare.$ref ?? '', schemas);
        const modelless =
          target !== undefined &&
          (isEnumComponentEntry(target, schemas) ||
            isArrayComponentEntry(target, schemas) ||
            isPrimitiveComponentEntry(target, schemas));
        if (!modelless) refs.push(bare);
        return true;
      }
      case 'allOf': {
        const member = allOfReadAsMember(bare);
        return member !== undefined && visit(member);
      }
      case 'union':
        return (bare.oneOf ?? bare.anyOf ?? []).every((member) => isNullSchema(member) || visit(member));
      case 'object':
        return false;
      default:
        return true;
    }
  };
  return visit(variant) && refs.length === 1 ? refs[0] : undefined;
}

/**
 * Name the inline object variants of a named union component the way a
 * field's union names its own (`nameInlineVariants`), with the union's model
 * name as the base. The base is taken — the union's own model holds it — so
 * variant 0 steps off it like any later variant (`CatPet`, `PetWithLivesLeft`,
 * `Pet1`), and the names in `namedUnionReservedNames` are stepped around.
 */
function nameNamedUnionVariants(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): Map<SchemaObject, string> {
  return nameInlineVariants(schema, name, namedUnionReservedNames(name, schema, schemas), true);
}

/** The IR name of every component schema being extracted, resolved once per extraction. */
function componentModelNames(): ReadonlySet<string> {
  if (activeNamedUnionMemo?.componentNames) return activeNamedUnionMemo.componentNames;
  const names = new Set<string>();
  for (const key of activeComponentSchemaKeys) names.add(resolveSchemaName(key));
  if (activeNamedUnionMemo) activeNamedUnionMemo.componentNames = names;
  return names;
}

/**
 * `schemaShapeKey`, hashed once per extraction for the schemas the
 * named-union plans compare. A component that is no Schema Object
 * (`isSchemaObject`: `Anything: true`) is hashed each time it is asked,
 * since only an object can key the memo (#728: a plan claims every
 * component's shape, so a boolean component beside a named union failed
 * the parse, referenced or not).
 */
function namedUnionShapeKey(schema: SchemaObject): string {
  if (!isSchemaObject(schema)) return schemaShapeKey(schema);
  const cached = activeNamedUnionMemo?.shapes.get(schema);
  if (cached !== undefined) return cached;
  const key = schemaShapeKey(schema);
  activeNamedUnionMemo?.shapes.set(schema, key);
  return key;
}

/**
 * The names a named union's inline variants must not take: every component
 * schema's name, so a variant titled like a component never shadows it, and
 * every context-free title another named union component keeps for a variant
 * whose shape differs from the one this union gives the same title — the
 * comparison the field path makes between sibling unions
 * (`reservedInlineNames`, `schemaShapeKey`). Each union is read in isolation
 * against the component names alone, so the decision is symmetric: when
 * `Circle` is `{ radius }` on `Shape` and `{ diameter }` on `Marker`, both
 * fall back to their context-qualified names (`CircleShape`, `CircleMarker`)
 * and neither keeps the bare title; when the shapes are identical, both keep
 * `Circle` and one model is emitted. Context-qualified names carry their own
 * union's name and cannot collide across unions.
 */
function namedUnionReservedNames(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): ReadonlySet<string> {
  const componentNames = componentModelNames();
  const reserved = new Set(componentNames);
  if (!schemas) return reserved;

  const ownShapes = new Map<string, string>();
  for (const [variant, entry] of nameInlineVariantEntries(schema, name, componentNames, true)) {
    if (entry.contextFree) ownShapes.set(entry.name, namedUnionShapeKey(variant));
  }
  for (const { variant, entry } of otherNamedUnionVariantEntries(name, schema, schemas, componentNames)) {
    if (entry.contextFree && ownShapes.get(entry.name) !== namedUnionShapeKey(variant)) reserved.add(entry.name);
  }
  return reserved;
}

/**
 * The inline object variants of every other named union component, each
 * with the name it would keep, read in isolation against the component names
 * alone (no cross-union reservations), so every union sees the others the
 * same way and no two can chase each other's names. Each union's entries are
 * named once per extraction (`activeNamedUnionMemo`): every other union's
 * plan reads them, twice.
 */
function otherNamedUnionVariantEntries(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject>,
  componentNames: ReadonlySet<string>,
): Array<{ variant: SchemaObject; entry: InlineVariantName }> {
  const entries: Array<{ variant: SchemaObject; entry: InlineVariantName }> = [];
  for (const [key, other] of Object.entries(schemas)) {
    if (other === schema || !isNamedUnionSchema(other)) continue;
    const otherName = resolveSchemaName(key);
    if (otherName === name) continue;
    let otherEntries = activeNamedUnionMemo?.variantEntries.get(other);
    if (!otherEntries) {
      otherEntries = nameInlineVariantEntries(other, otherName, componentNames, true);
      activeNamedUnionMemo?.variantEntries.set(other, otherEntries);
    }
    for (const [variant, entry] of otherEntries) entries.push({ variant, entry });
  }
  return entries;
}

/**
 * Every model or enum name already spoken for when a named union's
 * `variant_<n>` members mint theirs, with the shape of each claimant: every
 * component schema (its own shape), and every inline object variant of every
 * other named union (`otherNamedUnionVariantEntries`). A claimant whose
 * shape is unknown (no component map) is recorded as `null`, which never
 * counts as identical.
 */
function namedUnionClaimedShapes(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): Map<string, Array<string | null>> {
  const claimed = new Map<string, Array<string | null>>();
  const claim = (claimant: string, shape: string | null): void => {
    if (claimant === name) return;
    claimed.set(claimant, [...(claimed.get(claimant) ?? []), shape]);
  };
  if (!schemas) {
    for (const claimant of componentModelNames()) claim(claimant, null);
    return claimed;
  }
  for (const [key, other] of Object.entries(schemas)) claim(resolveSchemaName(key), namedUnionShapeKey(other));
  for (const { variant, entry } of otherNamedUnionVariantEntries(name, schema, schemas, componentModelNames())) {
    claim(entry.name, namedUnionShapeKey(variant));
  }
  return claimed;
}

/**
 * The synthetic property name a non-object variant of a named union is typed
 * and extracted under: `base` (`variant_<n>`) unless a name it would mint
 * under it (`mintedInlineNameEntries`: `PetVariant1` for an inline enum, an
 * array's inline items or a map's inline values, a nested union's variants)
 * is already claimed by a component or by another union's variant of a
 * different shape (`claimed`). An identical shape is shared, as array items
 * share a same-shaped sibling's model; otherwise the context steps exactly as
 * an array's or map's does beside a claiming sibling
 * (`firstFreeElementContext`): `variant_1_item` / `variant_1_value`
 * (`PetVariant1Item`, `PetVariant1Value`), then `variant_1_array_item` /
 * `variant_1_member_value`, then numbered — stopping as soon as a candidate
 * mints the same names as the one before it (a context-free name no context
 * can escape) and at the attempt cap. Both sides read the chosen context
 * from the plan, so every name nested under a stepped variant moves with it.
 */
function memberContext(
  base: string,
  variant: SchemaObject,
  unionName: string,
  claimed: ReadonlyMap<string, ReadonlyArray<string | null>>,
): string {
  const mint = (candidate: string): string[] =>
    mintedInlineNameEntries(candidate, variant, unionName)
      .filter((entry) => !entry.contextFree)
      .map((entry) => entry.name);
  const own = mint(base);
  if (own.length === 0) return base;
  const rivals = own.flatMap((minted) => claimed.get(minted) ?? []);
  if (rivals.length === 0) return base;
  const shape = namedUnionShapeKey(mintingSchema(variant));
  if (rivals.every((rival) => rival === shape)) return base;
  // An array in any spelling (`isArraySchema`: a bare `items`, a nullable
  // type list) steps with `_item`, as the doc says it does; a map with `_value`.
  const kind = isArraySchema(variant) ? 'item' : 'value';
  return firstFreeElementContext(base, kind, new Set(claimed.keys()), mint, own).context;
}

/**
 * The schema whose shape a non-object variant's minted name stands for: an
 * array's items, a map's values, else the variant itself — read with its
 * nullable wrapper removed, as `elementContextDecision` reads an array's
 * items against a claiming sibling, so a nullable array of the claimant's
 * shape shares the claimant's model instead of stepping around it.
 */
function mintingSchema(variant: SchemaObject): SchemaObject {
  const bare = unwrapNullableSchema(variant);
  if (bare.items && isArraySchema(bare)) return mintingSchema(bare.items);
  if (bare.type === 'object' && !bare.properties) {
    const value = mapValueSchema(bare);
    if (value) return mintingSchema(value);
  }
  return bare;
}

/**
 * True for a `components/schemas` entry the parser reads as an array
 * component: a schema `isArraySchema` accepts — `type: 'array'`, an OAS 3.1
 * type list `['array', 'null']`, OAS 3.0 `nullable: true` beside `type:
 * 'array'`, or `items` with no `type` — that declares `items`, read with a
 * nullable `oneOf`/`anyOf` wrapper removed (`unwrapNullableComponent`):
 * `oneOf: [{ type: 'array', items }, { type: 'null' }]` is the nullable
 * array everywhere else, so it is one here (#399). An `enum:` list or a
 * `oneOf`/`anyOf` of other variants beside the array is read first by
 * `classifyInlineSchema`, so such a schema is an enum or a named union here
 * as it is everywhere else. A `type: 'array'` with no `items` is not an
 * array component to this function: `schemaToTypeRef` types it as unknown,
 * with a warning. `parseSpec` hands in no such schema since
 * workos/oagen#866: it writes `items: {}` into each array schema that
 * declares no `items` before a reader runs (`arraysWithItems`). Thus a
 * component that a document writes as `{ type: 'array' }` is the array
 * component that `{ type: 'array', items: {} }` is, and a `$ref` to it is
 * `unknown[]`. Before, that component was a model without fields, and each
 * `$ref` to it was that model.
 *
 * So is a schema its type list types as an array beside other types, none
 * of them `object` (`typeListComponentCopies`; #730): `Tags: { type:
 * ['array', 'string'], items: { type: 'string' } }` is no model either — an
 * array and a `string` have no fields — so a `$ref` to it is what the same
 * schema is where it is written, `string[] | string`, its items named under
 * the component as an array component's are (`TagsItem`), `null` in the
 * list wrapping the union. It was a fieldless model `Tags`, and every
 * `$ref` to it that model, while the spelling with the `items` in an
 * `allOf` member (`{ type: ['array', 'string'], allOf: [{ items }] }`) was
 * already read here, through that member. A `$ref` to such a component is
 * typed from its plan as any array component's is, and is no array to a
 * reader that asks (`isArrayComponentRef`). A list naming `object` too is a
 * model beside its other types (`multiTypeModelChain`).
 */
export function isArrayComponentSchema(schema: SchemaObject): boolean {
  const bare = unwrapNullableComponent(schema);
  if (isArraySchema(bare) && hasItemRule(bare)) return true;
  const copies = typeListComponentCopies(bare);
  return copies !== undefined && typesOf(copies).has('array') && !typesOf(copies).has('object');
}

/** The type each per-type copy of a type list stands for (`typeListCopy` sets `type` to it), as a set. */
function typesOf(copies: readonly SchemaObject[]): ReadonlySet<unknown> {
  return new Set(copies.map((copy) => copy.type));
}

/**
 * The per-type copies of a component schema typed by its own type list
 * (`typeListCopy`, one per type the list names besides `null`, in the
 * list's order, less the types the schema's composition excludes) — what a
 * `$ref` to the component is the union of, as the same schema is where it
 * is written (`buildTypeRef`; #730) — or `undefined` for a schema the
 * component readers do not read that way:
 *
 *   - a `$ref`, beside which nothing but annotations is read, and a `type`
 *     that is no list of several types (`namesSeveralTypes`): one type, or
 *     one beside `null`, is read as that type;
 *   - a list holding a name no rule knows, or an entry that is no name
 *     (`['array', 'text']`, `['array', 1]`): such a component keeps the
 *     fieldless model it always became, as a `type` no rule knows does
 *     alone (`isPrimitiveComponentSchema`);
 *   - a `const`, an `enum:` list, or a `oneOf`/`anyOf` that types the
 *     schema (`unionTypesSchema`), each read before the list as it always
 *     was — the literal, the enum, and the named union or composed model
 *     whose variants the union gives;
 *   - a list naming `array` whose array copy declares no `items`, beside
 *     the list or in the member its `allOf` is read as (`arraySchemaOf`,
 *     as an array component must declare them): `schemaToTypeRef` types
 *     that copy as unknown, with a warning, so the component stays the
 *     model it was rather than warning at every reference. A document
 *     gives no such list since workos/oagen#866: `parseSpec` writes
 *     `items: {}` into it first (`arraysWithItems`), so `['array',
 *     'string']` is `unknown[] | string`;
 *   - a list whose copies the readers cannot read whole (`unreadTypeLists`,
 *     decided once per document by `markUnreadTypeLists`): a keyword of
 *     the wrong kind under the array copy's `items`, say, which no reader
 *     was handed while the component was a model, or `items` the readers
 *     type as a model they do not build;
 *   - a list no entry of which the schema's composition admits
 *     (`typeListCopies` reads that one as written).
 *
 * A list of primitives alone is read here too, though no reader asks: it
 * is a primitive component (`isPrimitiveTypeList`).
 */
function typeListComponentCopies(schema: SchemaObject): SchemaObject[] | undefined {
  if (schema.$ref !== undefined || !namesSeveralTypes(schema)) return undefined;
  const types: unknown[] = (Array.isArray(schema.type) ? schema.type : []).filter((type) => type !== 'null');
  if (!types.every((type): type is string => typeof type === 'string' && Object.hasOwn(TYPE_FAMILY_KEYWORDS, type))) {
    return undefined;
  }
  if (schema.const !== undefined || schema.enum !== undefined) return undefined;
  const unions = [schema.oneOf, schema.anyOf].filter((variants) => variants !== undefined);
  if (unions.some((variants) => !Array.isArray(variants) || unionTypesSchema(variants))) return undefined;
  if (unreadTypeLists.has(sourceDeclaration(schema))) return undefined;
  const copies = types
    .map((type) => typeListCopy(schema, type))
    .filter((copy): copy is SchemaObject => copy !== undefined);
  const untyped = copies.some((copy) => copy.type === 'array' && !hasItemRule(arraySchemaOf(copy)));
  return copies.length === 0 || untyped ? undefined : copies;
}

/**
 * Decide which components of `schemas` cannot be read as the union of
 * their type list's copies (`unreadTypeLists`; #730), and whether any was
 * found. Such a component was a model, built from its `properties` alone,
 * so no reader was ever handed what its list's other types carry — the
 * copies themselves, the `items` of its array copy and everything under
 * them — and a document that writes there what those readers do not read
 * parsed all the same: a keyword of the wrong kind at any depth, which
 * they throw on (`items: { enum: true }`, `items: { type: 'object',
 * required: 5 }`, a `format` that holds itself, which the bundler made of
 * a `$ref` back to the component before `@redocly/openapi-core` 2.88.0),
 * or a schema they type without building what it references (`readsWhole`:
 * `items` that are themselves a type list of an array of inline objects,
 * whose item model the field extractor builds for no schema, in a
 * component or in place). So each candidate's reading is rehearsed here
 * once, silently and leaving no trace (`rehearse`), with the document's
 * enum, primitive and alias components decided (`decideComponentKinds`)
 * and a `$ref` to any other component a plain model reference — no array
 * component is planned yet, and no other list's reading is made on this
 * one's account: the list is typed as the union of its copies, and every
 * copy that is no object typed and extracted, as each will be, under the
 * component's name. One the readers throw on, or leave naming a
 * model nobody builds, is recorded, and the component keeps its model — a
 * document that parsed still parses, read as it was, with no reference to
 * a model it does not hold — rather than the reading deciding from a list
 * of the shapes it could not make. A document those readers read is
 * unaffected: the rehearsal types nothing the extraction keeps.
 */
function markUnreadTypeLists(schemas: Record<string, SchemaObject>): boolean {
  let marked = false;
  const components = new Set(Object.keys(schemas).map((key) => resolveSchemaName(key)));
  for (const [key, schema] of Object.entries(schemas)) {
    let list: SchemaObject | undefined;
    let read = false;
    try {
      list = isSchemaObject(schema) ? typeListSchemaOf(schema)?.list : undefined;
      if (!list) continue;
      const listed = list;
      const copies = typeListComponentCopies(listed);
      if (!copies) continue;
      const name = resolveSchemaName(key);
      read = rehearse(() => readsWhole(listed, copies, name, schemas, components));
    } catch {
      read = false;
    }
    if (read || !list) continue;
    unreadTypeLists.add(sourceDeclaration(list));
    marked = true;
  }
  return marked;
}

/**
 * Whether the readers read `list` — a component's type list, with the
 * per-type `copies` it is the union of — whole, typed and extracted as the
 * synthetic property `item` of `name`: every model the copies that are no
 * object name, or the models built for them name in turn, is one the
 * extraction builds (`markUnreadTypeLists`). Read with no array component
 * and no model component's other types registered
 * (`withoutArrayComponents`), so a `$ref` to any component is the plain
 * reference to it: only this list's own reading is rehearsed, never
 * another component's, which answers for itself (a list that only names
 * one the readers cannot read is read all the same), and only the names
 * this reading mints are asked about. A
 * reference to a component (`isComponentModelRef`, or a name a component
 * resolves to, which a discriminator's mapping can redirect an inline
 * variant to), one copied from a component's own field
 * (`isInheritedModelRef`) and one the settle has yet to type
 * (`isPendingSchemaRef`) name models other passes build.
 */
function readsWhole(
  list: SchemaObject,
  copies: readonly SchemaObject[],
  name: string,
  schemas: Record<string, SchemaObject>,
  components: ReadonlySet<string>,
): boolean {
  return withoutArrayComponents(() => {
    // The list as a whole, which is where its variants are compared.
    schemaToTypeRef(list, 'item', name);
    const models: Model[] = [];
    const types: TypeRef[] = [];
    for (const copy of copies) {
      if (copy.type === 'object') continue;
      types.push(schemaToTypeRef(copy, 'item', name));
      extractInlineModelsFromProperties({ properties: { item: copy } }, models, name, schemas);
    }
    const built = new Set(models.map((model) => model.name));
    let whole = true;
    for (const type of [...types, ...models.flatMap((model) => collectModelTypeRefs(model))]) {
      walkTypeRef(type, {
        model: (ref) => {
          const elsewhere = isComponentModelRef(ref) || isInheritedModelRef(ref) || isPendingSchemaRef(ref);
          if (!elsewhere && !built.has(ref.name) && !components.has(ref.name)) whole = false;
        },
      });
    }
    return whole;
  });
}

/**
 * The type list a component is read by (`typeListSchemaOf`), with the
 * `type` each `allOf` wrapper around it names.
 */
interface ListedSchema {
  /** The schema whose `type` names several types, as the document writes it. */
  list: SchemaObject;
  /** The types each wrapper on the way names itself (`ownTypes`), outermost first: each narrows the list's union as the wrapper is unwrapped (`narrowedToOwnType`). */
  narrowings: ReadonlyArray<ReadonlySet<string>>;
}

/**
 * The schema whose type list types `schema`, read as the type builder reads
 * a component's entry before it comes to a list (`buildTypeRef`): `schema`
 * itself when its `type` names several types (`namesSeveralTypes`), the one
 * branch of a nullable wrapper around such a schema
 * (`unwrapNullableComponent`), or the member a lone `allOf` is read as
 * (`allOfReadAsMember`), however they nest — with the types each such
 * `allOf` wrapper names itself (`ownTypes`), which the list's union is
 * narrowed by (`listedCopies`). `undefined` when the reading comes to no
 * such list: a `$ref`, which names another entry, or a schema typed by any
 * other keyword. The list as the document writes it, whatever it holds: a
 * reader that needs its per-type copies asks `listedCopies`. A member the
 * walk is already reading ends it.
 */
function typeListSchemaOf(
  schema: SchemaObject,
  seen: Set<SchemaObject> = new Set(),
  narrowings: ReadonlyArray<ReadonlySet<string>> = [],
): ListedSchema | undefined {
  if (schema.$ref !== undefined) return undefined;
  if (namesSeveralTypes(schema)) return { list: schema, narrowings };
  const bare = unwrapNullableComponent(schema);
  if (bare !== schema) return typeListSchemaOf(bare, seen, narrowings);
  const member = allOfReadAsMember(bare);
  if (member === undefined || seen.has(sourceDeclaration(member))) return undefined;
  seen.add(sourceDeclaration(member));
  const own = ownTypes(bare);
  return typeListSchemaOf(member, seen, own ? [...narrowings, own] : narrowings);
}

/**
 * The per-type copies a component is the union of: those of the list it is
 * read by (`typeListComponentCopies`), less the types the wrappers around
 * the list do not admit, each narrowing what the one inside it left, as
 * the type builder narrows the union on its way out (`narrowedToOwnType`):
 * `{ type: 'object', allOf: [{ type: ['object', 'string'], properties }] }`
 * is the object alone. `undefined` when the list is read by no copies.
 */
function listedCopies({ list, narrowings }: ListedSchema): SchemaObject[] | undefined {
  const copies = typeListComponentCopies(list);
  return (
    copies &&
    narrowings.reduceRight<SchemaObject[]>((kept, own) => {
      // A `number` copy the wrapper leaves the integers of is read as an `integer` one (`typeLeft`).
      const admitted = kept.flatMap((copy) => {
        const left = typeLeft(own, String(copy.type));
        if (left === undefined) return [];
        return [left === copy.type ? copy : derivedCopy({ ...copy, type: left }, copy)];
      });
      return admitted.length > 0 ? admitted : kept;
    }, copies)
  );
}

/**
 * True for a `components/schemas` entry the parser reads as a primitive
 * component: a schema `schemaToTypeRef` types from its own keywords alone,
 * with no model, enum, array or map — once a nullable wrapper is removed as
 * it is from an array component (`unwrapNullableComponent`: an OAS 3.1 type
 * list naming `null`, OAS 3.0 `nullable: true`, or a `oneOf`/`anyOf` whose
 * one variant beside a `null` one is such a schema). Four shapes: a
 * primitive — `type: 'string'`, `'integer'`, `'number'` or `'boolean'`, and
 * no keyword beside it that types the schema otherwise
 * (`classifyInlineSchema` reads it as `other`, so an `enum:` list or a
 * composition is read as it is everywhere else); a literal — a `const` of
 * any value, which `classifyInlineSchema` reads before anything but a `$ref`
 * or a composition (`Kind: { type: 'string', const: 'cat' }`); a union of
 * primitives — a type list of several such types, `null` among them or not
 * (`Tag: { type: ['string', 'integer'] }`, `isPrimitiveTypeList`); and
 * `unknown` — a schema that declares no type at all (`declaresNoType`:
 * `Anything: { description: 'Any value.' }`, `{}`, `{ format: 'uuid' }`,
 * and the same written inside an `allOf` whose members each declare none,
 * `Metadata: { allOf: [{ description: 'Free-form metadata.' }] }`, `{
 * allOf: [{}] }`, `{ allOf: [{ description }, { maxLength: 3 }] }`, which
 * `classifyInlineSchema` reads as `other` since no member types it). The
 * last three became fieldless models before #569, while the same schema
 * inline was the literal, the union or `unknown`; so did the lone-`allOf`
 * spelling of an untyped schema until the #569 review, while the lone-`allOf`
 * spelling of a `const`, a type list or a primitive was read through
 * (`componentEntries`). A type list naming `array` or `object` beside
 * other types is none of these, and is read by the same rule all the
 * same — the union of what its types are (#730: it was a model, the other
 * types lost): an array component when it names no `object`
 * (`isArrayComponentSchema`), its items named under the component, and
 * otherwise the model the component builds beside its other types
 * (`multiTypeModelChain`). A `type` no rule knows, `type: 'null'` alone in
 * either spelling, `type: 'array'` without `items`, and an `allOf` of
 * several typing members (`allOfTypesSchema` reads it as none of them) are
 * none of these either: each keeps the fieldless model it always became.
 * A document gives no `type: 'array'` without `items` since
 * workos/oagen#866: `parseSpec` writes `items: {}` into it first
 * (`arraysWithItems`), and it is an array component.
 */
function isPrimitiveComponentSchema(schema: SchemaObject): boolean {
  const bare = unwrapNullableComponent(schema);
  switch (classifyInlineSchema(bare)) {
    case 'const':
      return true;
    case 'other':
      return bare.type === undefined ? declaresNoType(bare) : isPrimitiveTypeList(bare.type);
    default:
      return false;
  }
}

/**
 * Whether a schema declares no type at all, so that `schemaToTypeRef` types
 * it as `unknown` from its own keywords: none of the keywords `declaresType`
 * reads (`{ description: 'Any value.' }`, `{}`), or an `allOf` alone among
 * them whose members each declare none (`{ allOf: [{ description:
 * 'Free-form metadata.' }] }`, `{ allOf: [{}] }`, `{ allOf: [{ description:
 * 'a' }, { maxLength: 3 }] }`; #569 review) — members that only annotate
 * or limit the schema (`annotatingAllOfMembers`), which `allOfTypesSchema`
 * leaves to the schema's own keywords, so `classifyInlineSchema` reads the
 * schema as `other` and `typesAsUnknown` holds. An `allOf` with a member
 * that declares a type is not read here: one typing member is the schema
 * (`readInlineAllOf`), and several are a shape no site reads as unknown
 * on purpose.
 *
 * A `oneOf` or `anyOf` with no variant declares no type either
 * (`isEmptyComposition`): `{ oneOf: [] }`, `{ anyOf: [] }`, and the two
 * beside an `allOf` of which each member declares none (`{ oneOf: [],
 * allOf: [] }`). So an empty `oneOf`, `anyOf` or `allOf` gives one
 * reading. Before, only the `allOf` was read here, and a component with
 * such a union was a model.
 *
 * The type builder reads a union by its `oneOf` first
 * (`classifyInlineSchema`). So an empty `oneOf` beside an `anyOf` with
 * variants types nothing, and the `anyOf` is not read: `{ oneOf: [],
 * anyOf: [{ $ref: Pet }] }` is `unknown` inline. This test reads the
 * component in the same way.
 */
function declaresNoType(schema: SchemaObject): boolean {
  const own = isEmptyComposition(schema.oneOf ?? schema.anyOf)
    ? { ...schema, oneOf: undefined, anyOf: undefined }
    : schema;
  if (!declaresType(own)) return true;
  if (own.allOf === undefined || declaresType({ ...own, allOf: undefined })) return false;
  return own.allOf.every((member) => !declaresType(member));
}

/**
 * Whether a `type` keyword names nothing but primitives: one primitive
 * (`'string'`), or a list of primitives with or without `null`
 * (`['string', 'integer']`, `['string', 'integer', 'null']`), at least one
 * primitive among them — the lists `schemaToTypeRef` types as a primitive,
 * a union of primitives, or either under `nullable` (#569). A list of
 * `null` alone names no primitive, and a list naming `object` or `array`
 * types a model or an array beside the primitives
 * (`typeListComponentCopies`).
 */
function isPrimitiveTypeList(type: string | string[]): boolean {
  const types = Array.isArray(type) ? type : [type];
  const nonNull = types.filter((t) => t !== 'null');
  return nonNull.length > 0 && nonNull.every((t) => Object.hasOwn(PRIMITIVE_TYPES, t));
}

/**
 * A component schema with a nullable `oneOf`/`anyOf` wrapper removed, as
 * `schemaToTypeRef` removes it (`unwrapNullableSchema`) — unless the
 * component declares `properties` of its own: those keep the object model a
 * component with `properties` beside a `oneOf`/`anyOf` always is
 * (`isNamedUnionSchema`), and are only folded in (`foldSiblingProperties`).
 */
function unwrapNullableComponent(schema: SchemaObject): SchemaObject {
  if (Object.keys(schema.properties ?? {}).length > 0) return foldSiblingProperties(schema);
  return unwrapNullableSchema(schema);
}

/**
 * Whether a `components/schemas` entry is read as an array component: an
 * array schema itself (`isArrayComponentSchema`), or one `schemaToTypeRef`
 * types as an array through the readings it makes of a nullable wrapper, a
 * `$ref` and an `allOf` — a bare `$ref` to one; a nullable `oneOf`/`anyOf`
 * around one (`unwrapNullableComponent`: `oneOf: [{ $ref: Pets }, { type:
 * 'null' }]`); an `allOf` read as a plain reference (`readInlineAllOf`:
 * `$ref` members with nothing inline beside them — `allOf: [{ $ref: Pets }]`,
 * `allOf: [{ $ref: Pets }, { maxItems: 10 }]`), read as its first `$ref`
 * member; an `allOf` of one member, read as that member
 * (`unwrappedAllOfMember`) — followed through aliases of aliases, so a
 * `$ref` to the alias resolves to the array exactly as the same schema
 * written on a field does (`componentEntries`).
 */
export function isArrayComponentEntry(schema: SchemaObject, schemas: Record<string, SchemaObject>): boolean {
  return componentEntries(schema, schemas, isArrayComponentSchema) !== undefined;
}

/**
 * Whether a `components/schemas` entry is read as a primitive component: a
 * primitive, `const`, primitive-type-list or typeless schema itself
 * (`isPrimitiveComponentSchema`), or an alias of one, read through the
 * nullable wrappers, `$ref`s and `allOf`s an array component's alias is
 * read through (`componentEntries`).
 */
function isPrimitiveComponentEntry(schema: SchemaObject, schemas: Record<string, SchemaObject>): boolean {
  return componentEntries(schema, schemas, isPrimitiveComponentSchema) !== undefined;
}

/**
 * Whether a `components/schemas` entry is read as an enum component: an
 * enum schema itself (`isEnumComponentSchema`), or an alias of one — a bare
 * `$ref` to it, with or without text beside it; a nullable `oneOf`/`anyOf`
 * around that `$ref`; an `allOf` read as the reference, alone or beside
 * members that only annotate or limit it (`allOf: [{ $ref: Kind }, {
 * description }]`); an alias of an alias — read through the nullable
 * wrappers, `$ref`s and `allOf`s an array component's alias is read
 * through (`componentEntries`). An alias becomes no `Model` and no `Enum`
 * of its own: a `$ref` to it is the enum it names (`schemaToTypeRef`),
 * exactly as the same schema written inline is typed (#560: it was an
 * empty model, and the field typed as that model instead of the enum).
 * An alias is only a chain that ends at a `$ref` to an enum component
 * (`isEnumComponentAlias`): a component that declares its enum inside a
 * wrapper `componentEntries` reads through, with no `$ref` — the lone
 * `allOf` member (`Kind: { allOf: [{ type: 'string', enum: ['cat', 'dog']
 * }], description }`, alone or beside annotating members; #588 review),
 * the nullable `oneOf`/`anyOf` around it or around the enum itself (`Kind:
 * { oneOf: [{ allOf: [{ type: 'string', enum }] }, { type: 'null' }] }`;
 * #606) — is the enum component itself (`isEnumComponentSchema`, which
 * reads the member and the branch as the component's own declaration,
 * `enumComponentDeclaration`), so it is true here as any enum component is
 * and is no alias.
 */
function isEnumComponentEntry(schema: SchemaObject, schemas: Record<string, SchemaObject>): boolean {
  return componentEntries(schema, schemas, isEnumComponentSchema) !== undefined;
}

/**
 * Whether a `components/schemas` entry is an alias of an enum component:
 * a chain `componentEntries` follows through at least one `$ref` to an
 * enum component — `PetKind: { $ref: Kind }`, `{ allOf: [{ $ref: Kind }, {
 * description }] }`, `{ oneOf: [{ $ref: Kind }, { type: 'null' }] }`, `{
 * oneOf: [{ allOf: [{ $ref: Kind }] }, { type: 'null' }] }`, an alias of an
 * alias — never the enum component itself, which the chain lists alone.
 * An alias is only a chain that ends at a `$ref` to an enum component, so
 * a chain of one entry, which passed none, is never one, whatever the
 * parser reads at its end: an entry that declares its enum inside a
 * wrapper `componentEntries` reads through is the enum component
 * (`isEnumComponentSchema`), and one it does not read as an enum keeps
 * the model it always became. What `extractSchemas` records as the
 * aliases (`activeEnumAliasKeys`). #606: `Kind: { oneOf: [{ allOf: [{
 * type: 'string', enum }] }, { type: 'null' }] }` was recorded as an alias
 * — `isEnumComponentEntry` accepted the chain of one and
 * `isEnumComponentSchema` did not read the wrapper — so its model was
 * skipped and `schemaToTypeRef` lifted the inline enum under no name as
 * `UnknownEnum`, `UnknownEnum2`, the component's name lost; #588 review:
 * the same for the lone `allOf` member.
 */
function isEnumComponentAlias(schema: SchemaObject, schemas: Record<string, SchemaObject>): boolean {
  const entries = componentEntries(schema, schemas, isEnumComponentSchema);
  return entries !== undefined && entries.length > 1;
}

/**
 * Whether a `components/schemas` entry becomes a model of its own: every
 * entry but an enum component (`isEnumComponentSchema`), an array
 * component (`isArrayComponentEntry`), a primitive component
 * (`isPrimitiveComponentEntry`) and an alias of an enum component
 * (`isEnumComponentAlias`) — the four kinds `extractSchemas` builds no
 * model for, by the tests it decides them with. For a reader that asks of
 * a key what its model is asked, when another key resolves to the same
 * name: `Sizes: { type: 'string', enum }` beside `Size: { type: 'object',
 * properties }` holds no model named `Size`, so nothing said of the key
 * `Sizes` is said of that model (`sentOnlyComponentNames`; #668).
 */
export function buildsComponentModel(schema: SchemaObject, schemas: Record<string, SchemaObject>): boolean {
  return (
    !isEnumComponentSchema(schema) &&
    !isArrayComponentEntry(schema, schemas) &&
    !isPrimitiveComponentEntry(schema, schemas) &&
    !isEnumComponentAlias(schema, schemas)
  );
}

/**
 * The schema whose type list makes a model component a model beside other
 * types (#730), with those types in the list's order, or `undefined` for
 * any other: the list the component is read by (`typeListSchemaOf`: its
 * own, or the member a lone `allOf` is read as, as a nullable object
 * component's `null` is read through one, `declaresNull`) when the
 * per-type copies it is the union of (`listedCopies`) hold an `object` and
 * another type — `Owner: { type: ['object', 'string'], properties }`, `{
 * type: ['array', 'object'], items, properties }`, `{ type: ['object',
 * 'string'], allOf: [{ $ref: Base }, { properties }] }`. The object is the
 * model the component builds, as `type: 'object'` in the list's place
 * makes it — from its `properties`, its `allOf`, or with no fields — and
 * the other types ride on each reference (`multiTypeModelTypeRef`). A
 * list left with the object alone is that model alone, as before: one
 * whose composition admits no other type (`{ type: ['object', 'string'],
 * allOf: [{ $ref: Typed }] }` with `Typed` declaring `type: 'object'`,
 * which no string satisfies), and one under a wrapper whose own `type`
 * admits none (`{ type: 'object', allOf: [{ type: ['object', 'string'],
 * properties }] }`).
 */
function multiTypeModelDeclaration(schema: SchemaObject): { declaration: SchemaObject; others: string[] } | undefined {
  const listed = typeListSchemaOf(schema);
  const copies = listed && listedCopies(listed);
  if (!listed || !copies) return undefined;
  const types = [...typesOf(copies)].map(String);
  const others = types.filter((type) => type !== 'object');
  return types.includes('object') && others.length > 0 ? { declaration: listed.list, others } : undefined;
}

/**
 * The `components/schemas` keys a reference to the model component under
 * `key` reads its other types through (`MultiTypeModel.chain`), nearest
 * first — `key`, each alias it names in turn, and the component whose
 * type list names `object` beside other types (`owner`;
 * `multiTypeModelDeclaration`) — with the other types the reference
 * carries (`MultiTypeModel.others`), or `undefined` when the component
 * admits nothing but its object (#730). A list written beside an `allOf`
 * that is read as a reference to another such component (`Listed: { type:
 * ['object', 'string'], allOf: [{ $ref: Owner }] }`) is the alias's own
 * list, typed from its own copies, and the chain goes on through the
 * component it names, whose limits the reference reads as the same schema
 * on a field reads them (`limitReference`): `{ minLength: 2 }` on `Owner`
 * is on `Listed | string` as it is on a `$ref` to `Plain: { allOf: [{
 * $ref: Owner }] }`. An alias is what it is for the
 * `null` a nullable object component admits
 * (`isNullableModelComponentEntry`): a bare `$ref` (`OwnerAlias: { $ref:
 * Owner }`; #618) or an `allOf` read as its `$ref` member, alone or beside
 * members that only annotate or limit it (`allOfReadAsMember`), at every
 * hop of a chain — a model of its own carrying the component's fields,
 * which a `$ref` names in a union with the component's other types, as
 * the same `allOf` on a field is typed. So the `type` an alias writes
 * beside its `allOf`, or in a member of it that is no object the `allOf`
 * merges (`ownTypes`), narrows what it names, as it does on a field
 * (`narrowedToOwnType`): `B: { type: 'object', allOf: [{ $ref: Owner }] }`
 * admits no string and is the model `B` alone, as it was, and `C: { type:
 * ['object', 'integer'], allOf: [{ $ref: Owner }] }` over `Owner | string`
 * the model `C` alone; a `type` that leaves the object out (`{ type:
 * 'string', allOf: [{ $ref: Owner }] }`, `{ allOf: [{ $ref: Owner }, {
 * type: 'string' }] }`) leaves the alias the model it always built.
 * Nothing is read beside a bare `$ref`.
 * Only a component that becomes a model is read (`buildsComponentModel`):
 * an array, primitive or enum component, or an alias of one, is typed from
 * its own schema. Neither is a named union, whose variants carry what its
 * `oneOf` admits (`isNamedUnionSchema`: `{ oneOf: [{ type: ['object',
 * 'string'], properties }, { type: 'null' }] }` is the union of one
 * `Model | string`, as before), nor an `allOf` that merges, which is the
 * model the merge builds, as the same `allOf` is where it is written. A
 * chain that returns to a key it has visited admits nothing through the
 * loop.
 */
function multiTypeModelChain(
  key: string,
  schemas: Record<string, SchemaObject>,
  seen: Set<string> = new Set(),
): { chain: string[]; owner: string; others: string[] } | undefined {
  const schema: unknown = Object.hasOwn(schemas, key) ? schemas[key] : undefined;
  if (!isSchemaObject(schema) || seen.has(key) || !buildsComponentModel(schema, schemas)) return undefined;
  seen.add(key);
  const aliasedBy = (wrapper: SchemaObject) => {
    const member = wrapper.$ref !== undefined ? wrapper : allOfReadAsMember(wrapper);
    const aliased = member?.$ref === undefined ? undefined : componentKeyOf(member.$ref);
    return aliased === undefined ? undefined : multiTypeModelChain(aliased, schemas, seen);
  };
  if (schema.$ref === undefined) {
    if (isNamedUnionSchema(schema)) return undefined;
    const declared = multiTypeModelDeclaration(schema);
    if (declared) {
      return { chain: [key, ...(aliasedBy(declared.declaration)?.chain ?? [])], owner: key, others: declared.others };
    }
  }
  const bare = schema.$ref !== undefined ? schema : unwrapNullableSchema(schema);
  const named = aliasedBy(bare);
  if (!named) return undefined;
  // Nothing but annotations is read beside a bare `$ref`; an `allOf` read
  // as the reference is narrowed by the `type` written beside it.
  const own = schema.$ref !== undefined ? undefined : ownTypes(bare);
  const admitted = typesAdmitted(['object', ...named.others], own);
  const others = admitted.filter((type) => type !== 'object');
  return admitted.includes('object') && others.length > 0
    ? { chain: [key, ...named.chain], owner: named.owner, others }
    : undefined;
}

/**
 * The models the other types of a model component reference that nothing
 * else materializes (#730): the inline items of its `array` member and
 * everything nested under them, extracted by the field extractor under the
 * component's name, each member as the synthetic property `multiTypeMembers`
 * types it as (`multiTypeMemberSchemas`) — so the reference and the models
 * agree by construction, as an array component's do
 * (`extractArrayComponentModels`). Nothing for an alias, whose other types
 * are the declaring component's, and for any other component.
 */
function multiTypeMemberModels(key: string, schemas: Record<string, SchemaObject>): Model[] {
  const owner = activeMultiTypeModels.get(key)?.owner;
  if (owner?.key !== key) return [];
  const models: Model[] = [];
  if (owner.items) extractPlannedModels(owner.items, models, schemas);
  for (const [context, member] of multiTypeMemberSchemas(owner.declaration, owner.name)) {
    if (member === undefined || !owner.others.has(String(member.type))) continue;
    if (member.type === 'array' && owner.items) continue;
    extractInlineModelsFromProperties({ properties: { [context]: member } }, models, owner.name, schemas);
  }
  return models;
}

/**
 * The `components/schemas` entries a reference to `schema` reads through to
 * the array, primitive or enum it is — the schema `declares` accepts
 * (`isArrayComponentSchema`, `isPrimitiveComponentSchema`,
 * `isEnumComponentSchema`) — nearest first: `schema` itself, each alias it
 * names in turn, and last the entry that declares it — `[PetsList, Pets]`
 * for `PetsList: { allOf: [{ $ref: Pets }] }` — or `undefined` when `schema`
 * is no such component (see `isArrayComponentEntry`). A field that names one
 * with a bare `$ref` reads what each entry declares beside the array,
 * primitive or `$ref`, since none of them is a model that could carry it
 * (`buildFieldFromSchema`; an enum carries its own).
 * `properties` written beside the composition are folded in first
 * (`unwrapNullableComponent`), as `schemaToTypeRef` folds them. The lone
 * member of an `allOf` is the entry's own declaration, not an entry of its
 * own, and so is the branch of a nullable wrapper: the chain lists
 * `schema` and then one entry per `$ref` followed, so a chain of one entry
 * passed no `$ref` (`isEnumComponentAlias`; #606). A chain that returns to
 * an entry it has visited names no array, primitive or enum: such an entry
 * is left to the model readers, as an alias of an object component is —
 * that one a model carrying the component's fields (`extractModel`,
 * `composesComponentModel`; #618), a chain that repeats a model with none,
 * reported once (`bareRefNamesNothing`).
 */
function componentEntries(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject>,
  declares: (schema: SchemaObject) => boolean,
  seen: Set<SchemaObject> = new Set(),
): SchemaObject[] | undefined {
  if (declares(schema)) return [schema];
  if (seen.has(schema)) return undefined;
  seen.add(schema);
  const bare = unwrapNullableComponent(schema);
  const aliasOf = (ref: string | undefined): SchemaObject[] | undefined => {
    const key = ref === undefined ? undefined : componentKeyOf(ref);
    const aliased = key === undefined ? undefined : schemas[key];
    const entries = aliased === undefined ? undefined : componentEntries(aliased, schemas, declares, seen);
    return entries && [schema, ...entries];
  };
  if (bare.$ref) return aliasOf(bare.$ref);
  if (classifyInlineSchema(bare) !== 'allOf' || !bare.allOf) return undefined;
  // The reference named by `schemas`, the map the `allOf` is read by.
  const { reading, reference } = readAllOfReference(bare, schemas);
  if (reading === 'reference') return aliasOf(reference?.$ref);
  if (reading !== 'unwrapped') return undefined;
  const entries = componentEntries(unwrappedAllOfMember(bare), schemas, declares, seen);
  return entries && [schema, ...entries.slice(1)];
}

/**
 * The plan for an array component (`ArrayComponentPlan`): the synthetic
 * property its schema is typed and extracted as, under the component's
 * resolved name. The base is `item`, so inline object items are
 * `<Component>Item`, an inline enum `<Component>Item`, the objects of a
 * nested array or map `<Component>Item` as well, and whatever those hold
 * `<Component>Item…`, by the one rule a field's inline models follow. Every
 * name the whole tree mints under a context is read off a rehearsal of the
 * extraction itself (`arrayComponentMints`), so an object nested under the
 * item model (`PetsItemOwner`) or an enum a nested field holds counts
 * exactly as the item model does. When any of them is already claimed for a
 * different shape (`arrayComponentClaims`: any name any extraction pass
 * takes from another entry — its model, enum or array, a discriminated or
 * named-union variant, an object its fields mint, their nested objects and
 * lifted enums — or another array component's tree), the context steps
 * exactly as a named union's `variant_<n>` does
 * (`firstFreeElementContext`): `item_item` (`<Component>ItemItem…`), then
 * `item_array_item`, then numbered, until no name under it is claimed, and
 * every name nested under the tree moves with it. A claimant of the
 * identical shape — the same fields and limits for a model, the same
 * members for an enum — is shared instead, and the tree references it.
 * `own` is the tree's names under `item`; `others` the names every other
 * tree claims — what the plans decided before this one settled on, what the
 * plans after it would mint under `item` — so a stepped tree never lands on
 * a name another tree keeps or steps to, in either direction.
 */
function planArrayComponent(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject>,
  own: ArrayComponentMints,
  others: ReadonlyMap<string, ArrayComponentMints>,
  minted: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
): string {
  const claims = arrayComponentClaims(others, minted);
  const contested = [...mintedShapes(own)].some(([minted, shape]) =>
    (claims.get(minted) ?? []).some((rival) => rival !== shape),
  );
  if (!contested) return 'item';
  const names = (mints: ArrayComponentMints): string[] => [...mintedShapes(mints).keys()];
  return firstFreeElementContext(
    'item',
    'item',
    new Set(claims.keys()),
    (candidate) => names(arrayComponentMints(name, schema, schemas, candidate)),
    names(own),
  ).context;
}

/** The rounds `extractSchemas` gives the array components' plans to settle; two suffice unless trees chase each other's names. */
const MAX_ARRAY_COMPONENT_ROUNDS = 8;

/** The shape key of every name a tree mints: a model's fingerprint, an inline enum's members. */
function mintedShapes(mints: ArrayComponentMints): Map<string, string> {
  const shapes = new Map<string, string>();
  for (const model of mints.models) shapes.set(model.name, modelShapeKey(model));
  for (const [enumName, values] of mints.enums) shapes.set(enumName, enumShapeOf(values));
  return shapes;
}

/** The shape a model stands for when a name is contested: its fingerprint, the key every clash check in the parser reads. */
function modelShapeKey(model: Model): string {
  return `model:${modelFingerprint(model)}`;
}

/** The shape an enum stands for when a name is contested: its members, each with its deprecation. */
function enumShapeOf(values: readonly EnumValue[]): string {
  return `enum:${enumShapeKey(values)}`;
}

/**
 * Every model and inline enum an array component's items would mint under
 * `context`: a rehearsal of both sides — the extractor
 * (`extractInlineModelsFromProperties`) for the models, `schemaToTypeRef`
 * for the inline enums the items are or hold, read off the TypeRef it builds
 * and the fields of the models built — so the names are the ones the real
 * extraction produces, with no second copy of the naming rules to keep in
 * step. The models are built with every array component provisionally
 * registered (`extractSchemas`), so their fingerprints read a `$ref` to one
 * as the array the real pass types; the enums are read with none registered
 * (`withoutArrayComponents`), so an enum another component's items hold is
 * never counted as this tree's own. The rehearsal is silent and leaves no
 * trace (`rehearse`).
 */
function arrayComponentMints(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject>,
  context: string,
): ArrayComponentMints {
  return rehearse(() => {
    const properties = new Map([[context, schema]]);
    const extract = (): Model[] => {
      const models: Model[] = [];
      for (const tree of arrayComponentTrees(schema)) {
        extractInlineModelsFromProperties({ properties: { [context]: tree } }, models, name, schemas, properties);
      }
      return models;
    };
    const models = extract();
    const enums = withoutArrayComponents(() =>
      liftedEnums([
        schemaToTypeRef(schema, context, name, new Map([[context, schema]])),
        ...extract().flatMap((model) => collectModelTypeRefs(model)),
      ]),
    );
    return { models, enums };
  });
}

/** Every inline enum `refs` hold — an `EnumRef` carrying `values` — by name, with its members; the first occurrence of a name decides, as the lift does. */
function liftedEnums(refs: readonly TypeRef[]): Map<string, EnumValue[]> {
  const enums = new Map<string, EnumValue[]>();
  for (const ref of refs) {
    walkTypeRef(ref, {
      enum: (r) => {
        if (r.values && !enums.has(r.name)) enums.set(r.name, enumValuesOf(r));
      },
    });
  }
  return enums;
}

/**
 * The plan of an array component under `context`: what `extractSchemas`
 * registers for a tree while the plans are decided — so a `$ref` to it
 * resolves to its array in every rehearsal, as the real pass types it, under
 * the names the tree carries at that point — and, once a round moves
 * nothing, for good.
 */
function arrayComponentPlan(key: string, schema: SchemaObject, context: string): ArrayComponentPlan {
  return {
    key,
    name: resolveSchemaName(key),
    schema,
    context,
    properties: new Map([[context, schema]]),
    trees: arrayComponentTrees(schema),
    types: arrayEntryTypes(schema, activeComponentSchemas) ?? new Set(['array']),
    warnedSelfReference: false,
  };
}

/**
 * The schemas an array component's synthetic property is extracted as
 * (`ArrayComponentPlan.trees`): the schema itself, or — for a component
 * its type list types as an array beside other types
 * (`typeListComponentCopies`, of the list the entry is read by,
 * `typeListSchemaOf`; #730) — its per-type copies, each a schema of one
 * type. The type builder types such a list one copy at a time, every copy
 * under the property's context, so the array copy's items are `<Component>
 * Item`; the field extractor reads a schema by the one keyword that types
 * it (`classifyInlineSchema`), to which `items` beside a list of several
 * types are nothing, so handed the list it would build no model for them
 * and the reference would name one nobody built. An alias of the component
 * — a `$ref`, which mints nothing — is itself.
 */
function arrayComponentTrees(schema: SchemaObject): SchemaObject[] {
  const listed = typeListSchemaOf(schema);
  return (listed && listedCopies(listed)) ?? [schema];
}

/**
 * The JSON types a `$ref` to an array component is typed as
 * (`ArrayComponentPlan.types`), read from the document as the type builder
 * types the entry, through the readings an array component is known by
 * (`componentEntries`): `array` for an array schema that declares `items`;
 * each type a type list is the union of (`typeListComponentCopies`); what
 * the entry a `$ref` names is typed as; and, for an `allOf` read as a
 * member, the member's types less those the `allOf` schema's own `type`,
 * or a member's, does not admit (`ownTypes`, `typesAdmitted`, as
 * `narrowedToOwnType` narrows the type built). `undefined` for an entry the walk has met, or one it
 * reads as no array component.
 */
function arrayEntryTypes(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  seen: Set<SchemaObject> = new Set(),
): ReadonlySet<string> | undefined {
  if (seen.has(schema)) return undefined;
  seen.add(schema);
  const bare = unwrapNullableComponent(schema);
  if (bare.$ref !== undefined) {
    const key = componentKeyOf(bare.$ref);
    const target = key !== undefined && schemas && Object.hasOwn(schemas, key) ? schemas[key] : undefined;
    return isSchemaObject(target) ? arrayEntryTypes(target, schemas, seen) : undefined;
  }
  if (isArraySchema(bare) && hasItemRule(bare)) return new Set(['array']);
  const copies = typeListComponentCopies(bare);
  if (copies) return new Set(copies.map((copy) => String(copy.type)));
  const member = allOfReadAsMember(bare);
  const inner = member === undefined ? undefined : arrayEntryTypes(member, schemas, seen);
  return inner && new Set(typesAdmitted([...inner], ownTypes(bare)));
}

/**
 * Run `fn` with no array component registered, so a `$ref` to one is a
 * plain model reference that mints nothing: the way the names a tree mints
 * are read, so another component's items are never counted among them.
 */
function withoutArrayComponents<T>(fn: () => T): T {
  const plans = activeArrayComponentPlans;
  const listed = activeMultiTypeModels;
  activeArrayComponentPlans = new Map();
  activeMultiTypeModels = new Map();
  try {
    return fn();
  } finally {
    activeArrayComponentPlans = plans;
    activeMultiTypeModels = listed;
  }
}

/**
 * Run `fn` as a rehearsal whose output is discarded: `console.warn` is
 * silenced, and the memory of which unions' fold warnings were already
 * reported is set aside and restored — as is that of the model components
 * that reported a reference to themselves through their other types
 * (`MultiTypeModelOwner.warnedSelfReference`; #730), which outlive a
 * rehearsal where an array component's plan is replaced — so every warning
 * the schema deserves is printed once, by the extraction that keeps the
 * models.
 */
export function rehearse<T>(fn: () => T): T {
  const warn = console.warn;
  const reported = reportedUncarriedProperties;
  const unread = reportedUnreadUnions;
  const owners = new Map([...activeMultiTypeModels.values()].map(({ owner }) => [owner, owner.warnedSelfReference]));
  console.warn = () => {};
  reportedUncarriedProperties = new WeakSet();
  reportedUnreadUnions = new WeakSet();
  try {
    return fn();
  } finally {
    console.warn = warn;
    reportedUncarriedProperties = reported;
    reportedUnreadUnions = unread;
    for (const [owner, warned] of owners) owner.warnedSelfReference = warned;
  }
}

/**
 * Every name a `components/schemas` entry takes when it is extracted, each
 * with the shape(s) it stands for, read off a rehearsal of the passes that
 * take them rather than a list of those passes kept in step by hand: the
 * entry's own name — a model's fingerprint (`extractModel`), an enum's
 * members (`extractEnum`), or `'array'` for an array component,
 * `'primitive'` for a primitive one and `'alias'` for an alias of an enum
 * component, shapes no model or enum can share — its
 * discriminated allOf+oneOf variants
 * (`extractDiscriminatedAllOfVariantModels`), its named-union variants and
 * `variant_<n>` members (`extractNamedUnionVariantModels`), the inline
 * models its fields mint (`extractInlineModelsFromSchemas`, the field pass),
 * everything nested under any of those, and every inline enum those
 * models' fields hold — so an array component's plan steps around exactly
 * the names the real passes will take, and an `Event` whose variant pins
 * `type: 'pets_item'` keeps its `PetsItem` while `Pets`'s items step. A name
 * two passes mint for one entry carries both shapes. The models are built
 * with every array component provisionally registered, so a field that is a
 * `$ref` to one is fingerprinted as the array the real pass types; the
 * enums are read with none registered (`withoutArrayComponents`), so an
 * enum another component's items hold is never claimed for this entry. An
 * array component's items are not read here: their names come from its plan
 * (`others`), under the context it settles on. With `dispatcherVariants`
 * false the discriminated variants are left out: the names they are
 * planned around (`planDispatcherVariants`).
 */
function componentMints(
  key: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject>,
  dispatcherVariants = true,
): ReadonlyMap<string, readonly string[]> {
  const name = resolveSchemaName(key);
  return rehearse(() => {
    const shapes = new Map<string, string[]>();
    const claim = (minted: string, shape: string): void => {
      shapes.set(minted, [...(shapes.get(minted) ?? []), shape]);
    };
    if (isEnumComponentSchema(schema)) {
      claim(name, enumShapeOf(extractEnum(name, schema).values));
      return shapes;
    }
    if (isArrayComponentEntry(schema, schemas)) {
      claim(name, 'array');
      return shapes;
    }
    if (activePrimitiveComponentKeys.has(key)) {
      claim(name, 'primitive');
      return shapes;
    }
    if (activeEnumAliasKeys.has(key)) {
      // The alias emits nothing under its name, so no shape can share it (#560).
      claim(name, 'alias');
      return shapes;
    }
    const extract = (): Model[] => [
      extractModel(name, schema, schemas),
      ...(dispatcherVariants ? extractDiscriminatedAllOfVariantModels(schema, name, schemas) : []),
      ...extractNamedUnionVariantModels(schema, name, schemas),
      ...extractInlineModelsFromSchemas({ [key]: schema }),
    ];
    for (const model of extract()) claim(model.name, modelShapeKey(model));
    const enums = withoutArrayComponents(() => liftedEnums(extract().flatMap((model) => collectModelTypeRefs(model))));
    for (const [enumName, values] of enums) claim(enumName, enumShapeOf(values));
    return shapes;
  });
}

/**
 * Every name an array component's item tree must not take for a shape of
 * its own, each with the shape(s) it stands for: every name every other
 * entry takes (`minted`, see `componentMints`) and every model and enum
 * every other array component's tree mints (`others`: settled or isolated,
 * as `planArrayComponent` says). A claimant of the identical shape is
 * shared, so two trees that mint one name for one shape keep it and one
 * model is emitted.
 */
function arrayComponentClaims(
  others: ReadonlyMap<string, ArrayComponentMints>,
  minted: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
): Map<string, string[]> {
  const claims = new Map<string, string[]>();
  const claim = (claimant: string, shape: string): void => {
    claims.set(claimant, [...(claims.get(claimant) ?? []), shape]);
  };
  for (const names of minted.values()) {
    for (const [name, shapes] of names) for (const shape of shapes) claim(name, shape);
  }
  for (const mints of others.values()) {
    for (const [name, shape] of mintedShapes(mints)) claim(name, shape);
  }
  return claims;
}

/**
 * The models an array component's items reference that nothing else
 * materializes — an inline object item, the object variants of an
 * `items.oneOf`, the objects of a nested array or map, an `allOf`, and
 * everything nested under them — extracted by the field extractor from the
 * plan's synthetic property under the component's resolved name, exactly as
 * `arrayComponentTypeRef` types it: the schema itself, or each per-type
 * copy of one a type list types (`ArrayComponentPlan.trees`; #730), under
 * the one sibling set the reference is typed with. Nothing for an alias of
 * another array component, whose `$ref` mints nothing.
 */
function extractArrayComponentModels(key: string, schemas: Record<string, SchemaObject>): Model[] {
  const plan = activeArrayComponentPlans.get(key);
  if (!plan) return [];
  const models: Model[] = [];
  extractPlannedModels(plan, models, schemas);
  return models;
}

/** Extract into `models` what `plan`'s synthetic property references: each of its trees, under the plan's name and the one sibling set its reference is typed with. */
function extractPlannedModels(plan: ArrayComponentPlan, models: Model[], schemas: Record<string, SchemaObject>): void {
  for (const tree of plan.trees) {
    extractInlineModelsFromProperties(
      { properties: { [plan.context]: tree } },
      models,
      plan.name,
      schemas,
      plan.properties,
    );
  }
}

/**
 * The TypeRef a `$ref` to the array component under `key` resolves to: the
 * array the component declares — or the union of that array and the other
 * types its type list names (`isArrayComponentSchema`; #730) — built by
 * `schemaToTypeRef` from the plan's
 * synthetic property under the component's resolved name — so a nullable
 * type list or OAS 3.0 flag on the component wraps it in `nullable`, an
 * alias (`isArrayComponentEntry`) resolves to the component it names, `$ref`
 * items stay the references they are (to a model, an enum, or another array
 * component, which resolves in turn), and inline items are named
 * `<Component>Item…` as `extractArrayComponentModels` builds them. A fresh
 * TypeRef per reference, since later passes rename references in place. A
 * component reached again while its own reference is being built — `Tree:
 * { type: 'array', items: { $ref: Tree } }`, directly or through another
 * array component or an alias — has no finite type in the IR: that inner
 * reference is typed as unknown, with one warning per component, naming the
 * key as the document writes it. `undefined` for any other key.
 */
function arrayComponentTypeRef(key: string): TypeRef | undefined {
  const plan = activeArrayComponentPlans.get(key);
  if (!plan) return undefined;
  if (resolvingArrayComponents.has(key)) {
    if (!plan.warnedSelfReference) {
      plan.warnedSelfReference = true;
      console.warn(
        `[oagen] Warning: Array component "${key}" refers to itself through its items — the inner reference is typed as unknown`,
      );
    }
    return { kind: 'primitive', type: 'unknown' };
  }
  resolvingArrayComponents.add(key);
  try {
    return schemaToTypeRef(plan.schema, plan.context, plan.name, plan.properties);
  } finally {
    resolvingArrayComponents.delete(key);
  }
}

/**
 * Whether `schema` is a `$ref` to an array component — by the key the `$ref`
 * names, as `schemaToTypeRef` resolves it — under any nullable wrapper
 * `unwrapNullableSchema` strips and any `allOf` read as the reference
 * (`allOfReadAsMember`: `allOf: [{ $ref: Pets }]`), so a reader that asks
 * whether a property is an array from the document (`detectListEnvelope`,
 * `buildFieldFromSchema`) answers for a reference as `schemaToTypeRef`
 * types it: an array component whose type list names another type beside
 * `array` is typed as the union of the two and is no array
 * (`ArrayComponentPlan.types`; #730: `data: { $ref: Tags }` with `Tags: {
 * type: ['array', 'string'], allOf: [{ items }] }` was read as a list
 * envelope's array, and the response typed `Pet[] | string` with `string`
 * for its item). False outside an extraction, as a `$ref` to an enum
 * component is a model reference there, and for a `$ref` that names no
 * component — a pointer deeper into one, which `isArrayPointerRef` answers
 * for.
 */
export function isArrayComponentRef(schema: SchemaObject | undefined): boolean {
  const types = arrayComponentRefTypes(schema);
  return types !== undefined && types.size === 1 && types.has('array');
}

/**
 * The JSON types `schema` is typed as when it is a `$ref` to an array
 * component, under the wrappers `isArrayComponentRef` reads through: the
 * component's (`ArrayComponentPlan.types`), less those the `type` an
 * `allOf` on the way names, beside it or in a member (`ownTypes`), does
 * not admit (`typesAdmitted`), so `{ type: 'array', allOf: [{ $ref: Tags
 * }] }` and `{ allOf: [{ $ref: Tags }, { type: 'array' }] }` over `Tags:
 * { type: ['array', 'string'], items }` are arrays, as each is typed
 * (`narrowedToOwnType`).
 * `undefined` for any other schema.
 */
function arrayComponentRefTypes(schema: SchemaObject | undefined): ReadonlySet<string> | undefined {
  if (!schema) return undefined;
  const bare = unwrapNullableSchema(schema);
  if (!bare.$ref) {
    const inner = arrayComponentRefTypes(allOfReadAsMember(bare));
    return inner && new Set(typesAdmitted([...inner], ownTypes(bare)));
  }
  const key = componentKeyOf(bare.$ref);
  return key === undefined ? undefined : activeArrayComponentPlans.get(key)?.types;
}

/**
 * Whether `schema` is a bare `$ref` to an array component, by the key the
 * `$ref` names, whatever its plan types the reference as: an array, or the
 * union a type list naming another type beside `array` makes it (#730).
 * For the reader that asks which kind of component a reference reads its
 * declarations through (`componentReference`), not whether it is an array
 * (`isArrayComponentRef`). False outside an extraction, as that one is.
 */
function namesArrayComponent(schema: SchemaObject): boolean {
  const key = componentKeyOf(schema.$ref);
  return key !== undefined && activeArrayComponentPlans.has(key);
}

/**
 * Whether `schema` is a `$ref` that settles to an array (#609): a JSON
 * Pointer deeper into a component (`#/components/schemas/Holder/properties/
 * owners`) — under any nullable wrapper `unwrapNullableSchema` strips and
 * any `allOf` read as the reference (`allOfReadAsMember`), as
 * `isArrayComponentRef` reads a `$ref` to an array component — that lands
 * on a schema typed as an array where it stands: an array in any spelling,
 * a `$ref` to an array component, or another such pointer, under the same
 * wrappers. Read ahead from the document (`pointerTypesAsArray`), as
 * `referenceTypesAsUnknown` reads what a pointer settles to, so a reader
 * that asks whether a property is an array before any model is built
 * (`detectListEnvelope`) answers for a pointer as the settle
 * (`resolveSchemaPointers`) will type it. The pointer is read in `schemas`
 * — the document being read, unless the caller hands over the map it walks
 * (`pointerTypesAsArray`, following a pointer that lands on another). False
 * for a `$ref` that names a component, which `isArrayComponentRef` answers
 * for, for a pointer that leads nowhere or to no array, and outside an
 * extraction, as `isArrayComponentRef` is.
 */
export function isArrayPointerRef(
  schema: SchemaObject | undefined,
  schemas: Record<string, SchemaObject> | undefined = documentComponentSchemas(),
): boolean {
  if (!schema) return false;
  const bare = unwrapNullableSchema(schema);
  if (!bare.$ref) return isArrayPointerRef(allOfReadAsMember(bare), schemas);
  if (componentKeyOf(bare.$ref) !== undefined) return false;
  return schemas !== undefined && pointerTypesAsArray(String(bare.$ref), schemas);
}

/**
 * What `modelReferenceIdentity` answers for a schema typed as the model
 * minted for it where it stands — an inline object, or an `allOf` merged
 * into one — which is named from the site and so is one model however
 * many times the same site is read.
 */
export const OWN_MODEL = 'own';

/**
 * Which model `schemaToTypeRef` types `schema` as a reference to, bare or
 * under a nullable wrapper, or `undefined` when it types it as anything
 * else — decided from the document without typing it, for the reader that
 * must know before any model is built whether a pointer names one
 * (`pointerTypesAsModel`; #682). The answer says no more than which
 * references are one model: `component:<name>` for a `$ref` to a component
 * that builds a model, `OWN_MODEL` for the model minted for the schema
 * where it stands, and what a `$ref` deeper into a component settles to
 * (`pointerModelIdentity`). Read as the type builder reads the schema:
 * every nullable wrapper stripped and sibling `properties` folded in
 * (`unwrapNullableSchema`), then the one keyword that types it
 * (`classifyInlineSchema`) — a `$ref` to a component, which builds a model
 * unless it is an enum, an array or a primitive component or an alias of
 * one (`isEnumComponentEntry`, `isArrayComponentEntry`,
 * `isPrimitiveComponentEntry`, the test `wrappedVariantReference` makes of
 * a wrapped reference); a `$ref` deeper into a component that settles to a
 * model in turn; an inline object; an `allOf` merged into a model, or read
 * as a member that is one of these (`allOfReadAsMember`). A type list
 * naming several types is the union of its per-type copies, never one
 * type twice (`typeListCopies`, `dedupeTypeRefs`), so it is a model
 * exactly when every copy is typed as the same one: `{ type: ['object',
 * 'string'], allOf: [{ $ref: Dog }] }` with `Dog` declaring `type:
 * 'object'` leaves the one copy the `allOf` admits and is `Dog`, and `{
 * type: ['string', 'integer'], allOf: [{ $ref: Dog }] }`, no entry of
 * which survives, is read as written and holds `Dog` once (Greptile, #682
 * review: every such list was refused, so a component dispatching to a
 * pointer at one was flattened while the union of the same variants was
 * mapped) — while `{ type: ['object', 'string'], properties }` is `Model |
 * string`, no model, and so is a `$ref` to a component written so, or to
 * an alias of one (`multiTypeModelChain`; #730). `undefined` for everything else: a `$ref` no
 * component answers, a `oneOf`/`anyOf`, an array, a map, an enum, a
 * `const` and a primitive.
 */
export function modelReferenceIdentity(
  schema: SchemaObject | undefined,
  schemas: Record<string, SchemaObject> | undefined,
): string | undefined {
  if (!schema || !schemas) return undefined;
  const bare = unwrapNullableSchema(schema);
  if (bare.$ref) {
    const key = componentKeyOf(bare.$ref);
    if (key === undefined) return pointerModelIdentity(String(bare.$ref), schemas);
    const target = componentSchemaOf(String(bare.$ref), schemas);
    // A model component that admits other types beside its object is typed
    // as the union of the model and those types, no model (#730).
    const modelless =
      target === undefined ||
      isEnumComponentEntry(target, schemas) ||
      isArrayComponentEntry(target, schemas) ||
      isPrimitiveComponentEntry(target, schemas) ||
      multiTypeModelChain(key, schemas) !== undefined;
    return modelless ? undefined : `component:${resolveSchemaName(key)}`;
  }
  if (namesSeveralTypes(bare)) {
    const identities = new Set(typeListCopies(bare).map((copy) => modelReferenceIdentity(copy, schemas)));
    const [identity] = identities;
    return identities.size === 1 ? identity : undefined;
  }
  const kind = classifyInlineSchema(bare);
  if (kind === 'object') return OWN_MODEL;
  if (kind !== 'allOf') return undefined;
  const member = allOfReadAsMember(bare);
  if (member === undefined) return OWN_MODEL;
  return modelReferenceIdentity(member, schemas) ?? narrowedModelIdentity(bare, member, schemas);
}

/**
 * Which model `wrapper` is typed as a reference to when the `$ref` its
 * `allOf` is read as (`member`) names a model component that admits other
 * types, and the types the wrapper names itself (`ownTypes`) admit the
 * object alone (`narrowedToOwnType`; #730): `{ type: 'object', allOf: [{
 * $ref: Owner }] }` over `Owner: { type: ['object', 'string'], properties
 * }` is `Owner`, as it was while every `$ref` to `Owner` was. `undefined`
 * for any other wrapper: the reference stays the union.
 */
function narrowedModelIdentity(
  wrapper: SchemaObject,
  member: SchemaObject,
  schemas: Record<string, SchemaObject>,
): string | undefined {
  const key = componentKeyOf(member.$ref);
  const named = key === undefined ? undefined : multiTypeModelChain(key, schemas);
  if (key === undefined || !named) return undefined;
  const left = typesAdmitted(['object', ...named.others], ownTypes(wrapper));
  return left.length === 1 && left[0] === 'object' ? `component:${resolveSchemaName(key)}` : undefined;
}

/**
 * Whether `schema` is a bare `$ref` to a primitive component, by the key the
 * `$ref` names, as `schemaToTypeRef` resolves it. False outside an
 * extraction, as `isArrayComponentRef` is.
 */
function isPrimitiveComponentRef(schema: SchemaObject): boolean {
  const key = componentKeyOf(schema.$ref);
  return key !== undefined && activePrimitiveComponentKeys.has(key);
}

/**
 * Whether `schemaToTypeRef` types `schema` as the bare `unknown` primitive
 * through a `$ref` — decided without typing it, as `typesAsUnknown` decides
 * an inline schema, and for the same reader: the one that must know before
 * a body is typed (`bodyTypesAsUnknown`, choosing the primary response).
 * `typesAsUnknown` holds for no `$ref`, since a `$ref` to a model, enum,
 * named union, array component or primitive component with a type is never
 * unknown; but a `$ref` to a primitive component that declares no type
 * (`Anything: { description: 'Any value.' }`; #569), or to an alias of one,
 * is typed as that schema written inline, so it is `unknown` exactly when
 * the component is — read as the reference is typed: a nullable wrapper on
 * the way makes it `nullable<unknown>`, not bare unknown; an `allOf` read as
 * the reference takes its `$ref` member's answer, one read as its lone
 * typing member that member's; an alias of an alias resolves in turn. So
 * for a `$ref` to a component: whether it names a primitive component (by
 * key, as `schemaToTypeRef` resolves it; false outside an extraction) whose
 * schema answers so here. For a `$ref` that names no component — a pointer
 * deeper into one, or a `$ref` into another section (#539) — the site is
 * settled once every model is built, to the type of the schema the pointer
 * lands on where it stands, or to `unknown` when it leads nowhere; what it
 * settles to is read ahead from the document (`pointerTypesAsUnknown`,
 * false outside an extraction likewise), so a `200` body pointing at an
 * untyped schema (`Pet/properties/anything`, `anything: {}`) loses to a
 * typed `201` as the same schema written inline would, and never selects
 * the operation's primary response only to settle to `unknown`. For any
 * other schema: `typesAsUnknown`, then — for an `allOf` that predicate
 * leaves because the member it is read as is a `$ref` (`readInlineAllOf`)
 * — that member's answer here. A type list is read
 * as `typesAsUnknown` reads it: one naming a single type without
 * `null` is that type, so an `allOf` beside it that types the schema is
 * still followed, as `schemaToTypeRef` follows it (#569 review: the list
 * stopped the walk, and a `200` naming such an alias beside a `201`
 * naming `Pet` kept the pick and exposed `unknown`). `Alias: { type:
 * ['string'], allOf: [{ $ref: Anything }] }` is no such `allOf` since
 * #790: beside the `type` the `$ref` is the keywords in its place, and
 * the alias is the `string` its list says, here and to `schemaToTypeRef`
 * alike; an empty list or one naming `null`
 * beside a type is `nullable<unknown>` or nullable, never the bare unknown,
 * as `nullable: true` beside a `type` is; one of several types is the
 * union of its per-type copies, each read here in turn, so it is the bare
 * unknown exactly when every copy is (`typeListCopies`; #616).
 */
export function referenceTypesAsUnknown(schema: SchemaObject): boolean {
  if (schema.$ref) {
    if (componentKeyOf(schema.$ref) === undefined) {
      const schemas = documentComponentSchemas();
      return schemas !== undefined && pointerTypesAsUnknown(String(schema.$ref), schemas);
    }
    const component = isPrimitiveComponentRef(schema) ? componentSchemaOf(schema.$ref) : undefined;
    return component !== undefined && referenceTypesAsUnknown(component);
  }
  if (typesAsUnknown(schema)) return true;
  if (Array.isArray(schema.type)) {
    const nonNullTypes = schema.type.filter((t: string) => t !== 'null');
    if (nonNullTypes.length === 0 || schema.type.includes('null')) return false;
    if (nonNullTypes.length > 1) return typeListCopies(schema).every((copy) => referenceTypesAsUnknown(copy));
  }
  if (schema.nullable && schema.type) return false;
  const folded = foldSiblingProperties(schema);
  if (classifyInlineSchema(folded) !== 'allOf' || !folded.allOf) return false;
  const reading = readInlineAllOf(folded.allOf, folded);
  if (reading === 'reference') {
    const member = allOfReferenceMember(folded);
    return member !== undefined && referenceTypesAsUnknown(member);
  }
  const member = reading === 'unwrapped' ? writtenTypingMember(folded) : undefined;
  return member !== undefined && referenceTypesAsUnknown(member);
}

/**
 * Whether `schema` is a bare `$ref` to an alias of an enum component
 * (`activeEnumAliasKeys`; #560), by the key the `$ref` names, as
 * `schemaToTypeRef` resolves it. False for a `$ref` to the enum itself,
 * whose `Enum` carries what it declares, and outside an extraction, as
 * `isArrayComponentRef` is.
 */
function isEnumAliasRef(schema: SchemaObject): boolean {
  const key = componentKeyOf(schema.$ref);
  return key !== undefined && activeEnumAliasKeys.has(key);
}

/**
 * The discriminator of a named union, resolved from the same sources
 * `schemaToTypeRef` reads for an inline union, in the same order, from the
 * same members (`unionMembers`: a `$ref` variant's const read from the
 * component it points at), differing only in how the spec's own targets are
 * spelled:
 *   1. An explicit `discriminator:` with a `mapping:` — the spec's own, each
 *      target reduced to the IR model name it refers to (the component the
 *      `$ref` names, or a bare schema name, through `resolveSchemaName`, so
 *      `schemaNameTransform` applies, as it does to every mapping value
 *      `Model.discriminator` carries; `mappingTargetModelName`). An entry
 *      naming a schema outside the variant list is kept as written. An
 *      entry whose target is a pointer deeper into a component is settled
 *      to the model the schema it points at is built as — with the
 *      variant written as that pointer, or on its own
 *      (`deferPointerMappingEntries`; #539, #619).
 *   2. An explicit `discriminator:` without `mapping:` — each variant's const
 *      on the property paired with its model name (`unionConstMapping`); `{}`
 *      when any variant pins none or is unnamed, as it is inline.
 *   3. No keyword, `oneOf` only — the implicit discriminator
 *      (`implicitUnionDiscriminator`), as inline; an `anyOf` is never
 *      discriminated implicitly.
 * In 2. and 3. a variant written as a pointer deeper into a component is
 * named by the model the pointed schema is built as: its entry stands as
 * the pointer here and is written once the pointer is settled
 * (`deferDerivedPointerEntries`; #682).
 */
function namedUnionDiscriminator(
  schema: SchemaObject,
  compositionKind: 'oneOf' | 'anyOf',
  members: readonly UnionMember[],
  schemas: Record<string, SchemaObject> | undefined,
): { property: string; mapping: Record<string, string> } | undefined {
  if (schema.discriminator) {
    const property = schema.discriminator.propertyName;
    const explicit = Object.entries(schema.discriminator.mapping ?? {});
    const mapping: Record<string, string> =
      explicit.length > 0
        ? Object.fromEntries(explicit.map(([value, target]) => [value, mappingTargetModelName(target)]))
        : (unionConstMapping(members, property, schemas) ?? {});
    return { property, mapping };
  }
  return compositionKind === 'oneOf' ? implicitUnionDiscriminator(members, schemas) : undefined;
}

/**
 * The `mapping:` a union's `discriminator` keyword writes, when it writes an
 * entry; `undefined` with no keyword, no `mapping:` or an empty one
 * (`mapping: {}`), each of which leaves the mapping to be derived from the
 * variants (`unionConstMapping`). What a named union and an inline one
 * ask before they defer an entry written as a pointer: an explicit one as
 * written (`deferPointerMappingEntries`), a derived one for the pointer
 * variant it stands for (`deferDerivedPointerEntries`).
 */
function writtenMappingOf(schema: SchemaObject): Record<string, string> | undefined {
  const mapping = schema.discriminator?.mapping;
  return mapping !== undefined && Object.keys(mapping).length > 0 ? mapping : undefined;
}

/**
 * The IR model name a named union's explicit mapping target refers to: a
 * `$ref` to a component by the component it names, a bare schema name
 * (`Cat`, which OpenAPI allows in place of the `$ref`) as that name, each
 * through `resolveSchemaName` so `schemaNameTransform` applies. A target
 * that names no component — a `$ref` into another section, or a pointer
 * deeper into a component (#539), which the parser reads as written
 * whether the document or `transformSpec` wrote it (`loadAndBundleSpec`
 * undoes the bundler's rewrite of one) and settles later to the model the
 * pointed schema is built as (`deferPointerMappingEntries`) — is kept as
 * written, as an entry naming a schema outside the variant list is.
 */
function mappingTargetModelName(target: string): string {
  const key = componentKeyOf(target) ?? (target.startsWith('#') || target.includes('/') ? undefined : target);
  return key === undefined ? target : resolveSchemaName(key);
}

/**
 * Defer every entry of a union's explicit `mapping:` whose target stands
 * for a schema that is no component of its own — a pointer deeper into a
 * component (`#/components/schemas/Zoo/properties/dog`; #539 review,
 * #619), or a component that is an alias of one (`Hound: { $ref:
 * '#/components/schemas/Shelter/properties/dog' }`; #619 review) — to the
 * settle of the reference it follows (`deferMappingEntry`), for a named
 * union, an inline one and an allOf+oneOf dispatcher alike. Such a target
 * names no model by its key — the bundler rewrites one to a component it
 * hoists the schema into, and the rewrite is undone before the parser
 * reads the document (`loadAndBundleSpec`), so the target reaches here as
 * written, as one `transformSpec` writes does — and the model it names is
 * the one the schema it stands for is built as, which no reader knows
 * until every model is. Each target is read through its alias chain
 * (`aliasChainOf`) and every hop matched by identity against the members'
 * schemas, read through their own aliases (`schemasAlong`), the nearest hop
 * first and, at a hop, the member reached through the fewest aliases of
 * its own, so `dog: Hound` beside `$ref: Mutt` and `$ref: Hound`, with
 * `Mutt` an alias of `Hound`, is `Hound` in either order: a hop that is
 * a pointer variant's — an unnamed member, pending until settled — follows
 * the variant, to the model it settles to (`ZooDog`; `ShelterDog` for
 * `dog: Hound` beside the variant `Shelter/properties/dog`, as the pointer
 * spelling gives), or, where the site holds no variants (a dispatcher), a
 * pending reference of that pointer's own, settled at the mapping site; a
 * hop that is a named member's names that member's model now, spelled as
 * the site spells the member's own `$ref` (`memberSpelling`: `Hound` when
 * `$ref: Hound` is the variant, for the target `Hound` and for the pointer
 * `Shelter/properties/dog` it aliases alike; `Cat` for an alias of `Cat`
 * beside `$ref: Cat`); a chain no member holds ends at a pointer,
 * followed by a pending reference of the target's own (`pendingSchemaRef`),
 * settled at the mapping site to the model the pointed schema is built as
 * (`ShelterDog`), or left as written after a warning when it names no
 * model (`settleDeferredMappingEntries`), or at a component, which names
 * the entry now (`Wolf` for `Hound: { $ref: Wolf }`, as the bundler's
 * rewrite made it before). A target that names a component of its own is
 * read by key (`mappingTargetModelName`, `inlineMappingTargets`) and never
 * deferred. An inline object variant pinning the entry's value was
 * redirected to the entry's target as the IR spells it
 * (`mapVariantToDiscriminatorEntry`, `inlineVariantTypeRef`), as a
 * component target redirects it to the component's model; a pointer so
 * spelled names no model, so the redirected reference is made the
 * pointer's own — named by the `$ref` as written and marked pending — and
 * settled by the walk as a pointer variant's is, to the model the pointed
 * schema is built as, the entry following it (#619 review: the reference
 * kept the pointer for a name no model has) — whether or not the target
 * is a pointer variant's schema as well, since the entry's value may be
 * pinned by an inline variant beside that pointer variant; one redirected
 * to a named member's model, or to the component a chain ends at, is named
 * so now. `written` is the document's mapping — or, for a mapping derived
 * from the variants' consts, the entries its pointer variants stand for,
 * each written as the document would have written it
 * (`deferDerivedPointerEntries`; #682) — `mapping` the one the IR
 * carries, `spell` how the site writes a `$ref` target into it (an IR
 * model name for a named union or a dispatcher, the stripped spelling for
 * an inline union); `variants[i]` is built from `members[i]`, and a
 * dispatcher, which holds no variants, passes none.
 */
function deferPointerMappingEntries(
  written: Record<string, unknown>,
  members: readonly UnionMember[],
  variants: readonly TypeRef[],
  mapping: Record<string, string>,
  schemas: Record<string, SchemaObject> | undefined,
  spell: (target: string) => string,
): void {
  const memberSchemas = members.map((member) => schemasAlong(member.resolved, schemas));
  for (const [value, target] of Object.entries(written)) {
    if (typeof target !== 'string' || schemaRefTokens(target) === undefined) continue;
    const chain = aliasChainOf(target, schemas);
    const last = chain[chain.length - 1]!;
    const endsAtPointer = (schemaRefTokens(last.ref)?.length ?? 0) > 1;
    if (chain.length === 1 && !endsAtPointer) continue;
    const redirected = redirectedVariantRefs(variants, mapping[value]);
    /** Make every redirected reference the pointer `ref`'s own, settled by the walk. */
    const redirectToPointer = (ref: string): void => {
      for (const redirect of redirected) {
        redirect.name = ref;
        markPendingSchemaRef(redirect);
      }
    };
    /** Name the entry, and every redirected reference, `name` now. */
    const nameNow = (name: string): void => {
      for (const redirect of redirected) redirect.name = name;
      if (Object.hasOwn(mapping, value)) mapping[value] = name;
    };
    // The nearest hop of the chain that is a member's schema names that
    // member's model — the member reached through the fewest aliases of its
    // own first (its own schema, then one alias away, …), so an entry naming
    // a variant outright is that variant's whatever is declared around it
    // (Greptile, #619 review round 7: with `$ref: Mutt` declared before
    // `$ref: Hound` and `Mutt` an alias of `Hound`, `dog: Hound` went to
    // `Mutt`), and never the order the variants are declared in.
    let hop = -1;
    let index = -1;
    const deepest = Math.max(0, ...memberSchemas.map((along) => along.length));
    outer: for (let at = 0; at < chain.length; at++) {
      const schema = chain[at]!.schema;
      if (schema === undefined) continue;
      for (let depth = 0; depth < deepest; depth++) {
        for (let position = 0; position < members.length; position++) {
          if (memberSchemas[position]![depth] === schema) {
            hop = at;
            index = position;
            break outer;
          }
        }
      }
    }
    if (index >= 0) {
      const member = members[index]!;
      const variant = variants[index];
      if (member.name === null) {
        // An unnamed member is a pointer's: the entry follows the pending
        // variant built for it, or, where the site holds no variants (a
        // dispatcher), a pending reference of that pointer's own (Greptile,
        // #619 review round 5: the hop was written as a name instead).
        redirectToPointer(chain[hop]!.ref);
        deferMappingEntry(
          mapping,
          value,
          variant !== undefined && isPendingVariant(variant)
            ? variant
            : (redirected[0] ?? pendingSchemaRef(chain[hop]!.ref)),
        );
      } else {
        // A named member: the entry names its model, spelled as the site
        // spells the member's own `$ref` — never the hop's, which may be a
        // pointer the member aliases (`$ref: Hound` for `Shelter/properties/dog`).
        nameNow(memberSpelling(member, member.name, schemas, spell));
      }
      continue;
    }
    if (endsAtPointer) {
      redirectToPointer(last.ref);
      deferMappingEntry(mapping, value, redirected[0] ?? pendingSchemaRef(last.ref));
      continue;
    }
    nameNow(spell(last.ref));
  }
}

/**
 * The discriminator of a union that the document writes inline, read from
 * its `members` (`unionMembers`). This is the one reader for each site that
 * builds an inline union: a field, a response or a payload
 * (`schemaToTypeRef`) and a request body (`builtUnionDiscriminator`). So
 * one schema gives one discriminator at each site, and only the names of
 * its inline variants differ. There are three sources, in this order. A
 * named union reads the same three from the same members
 * (`namedUnionDiscriminator`).
 *   1. The `discriminator` keyword with a `mapping`: the mapping of the
 *      document, each target as the document spells it
 *      (`inlineMappingTargets`).
 *   2. The `discriminator` keyword without a `mapping`: the value that each
 *      variant pins on the property, with the name of the model of that
 *      variant (`unionConstMapping`). The mapping is `{}` when a variant
 *      pins no value or has no name. This applies to inline variants
 *      (`ApiKey.owner`) and to `oneOf: [{ $ref: Cat }, { $ref: Dog }]`.
 *   3. No keyword, and a `oneOf`: the first property that tells each named
 *      variant apart (`implicitUnionDiscriminator`). An `anyOf` has no
 *      implicit discriminator.
 * In 2. and 3. a variant that is a pointer deeper into a component has the
 * name of the model that it settles to (#682). The caller defers such an
 * entry after it builds the variants (`deferInlineUnionMappingEntries`).
 */
function inlineUnionDiscriminator(
  schema: SchemaObject,
  members: readonly UnionMember[],
  schemas: Record<string, SchemaObject> | undefined,
): { property: string; mapping: Record<string, string> } | undefined {
  if (schema.discriminator) {
    const property = schema.discriminator.propertyName;
    const explicit = inlineMappingTargets(schema.discriminator.mapping);
    const mapping = Object.keys(explicit).length > 0 ? explicit : (unionConstMapping(members, property, schemas) ?? {});
    return { property, mapping };
  }
  return schema.oneOf ? implicitUnionDiscriminator(members, schemas) : undefined;
}

/**
 * Defer each entry of the `discriminator` of an inline union that follows a
 * pointer deeper into a component. `discriminator` is the result of
 * `inlineUnionDiscriminator` for the same `schema` and `members`, and
 * `variants[i]` is the type that the site built for `members[i]`. An entry
 * of the mapping of the document is deferred as written
 * (`deferPointerMappingEntries`; #539, #619). An entry that a derived
 * mapping holds for a pointer variant is deferred too
 * (`deferDerivedPointerEntries`; #682). Each site that builds an inline
 * union calls this function, so a pointer entry settles to the same model
 * at each site (Greptile, #660 review).
 */
function deferInlineUnionMappingEntries(
  schema: SchemaObject,
  members: readonly UnionMember[],
  variants: readonly TypeRef[],
  discriminator: { property: string; mapping: Record<string, string> },
  schemas: Record<string, SchemaObject> | undefined,
): void {
  const written = writtenMappingOf(schema);
  if (written) {
    deferPointerMappingEntries(written, members, variants, discriminator.mapping, schemas, inlineMappingTarget);
  } else {
    deferDerivedPointerEntries(
      members,
      variants,
      discriminator,
      schemas,
      schema.discriminator ? 'keyword' : 'implicit',
    );
  }
  if (schema.discriminator) recordDiscriminatorComponents(discriminator, members, variants, schemas, written);
}

/**
 * Only a direct reference to a component supplies a default wire value.
 * Titles, names minted for inline variants and pointers into components do
 * not. A pin can still select one variant when another has no pin, so the
 * union as a whole has no derived mapping.
 */
function recordDiscriminatorComponents(
  discriminator: NonNullable<Model['discriminator']>,
  members: readonly UnionMember[],
  variants: readonly TypeRef[],
  schemas: Record<string, SchemaObject> | undefined,
  inlineMapping?: Record<string, string>,
): void {
  const names = new Map<string, string>();
  const defaults = members.map((member, i) => {
    const key = componentKeyOf(member.raw.$ref);
    const name = builtVariantModelName(variants[i]);
    if (key !== undefined && name !== undefined) names.set(key, name);
    return getEffectiveConstPropertyValue(member.resolved, discriminator.property, schemas) ?? key;
  });
  if (defaults.every((value) => value === undefined)) return;
  const targets = new Map<string, string>();
  for (const target of Object.values(inlineMapping ?? {})) {
    const name = names.get(componentKeyOf(target) ?? target);
    if (name !== undefined) targets.set(inlineMappingTarget(target), name);
  }
  discriminatorComponents.set(discriminator.mapping, { variants, defaults, targets });
}

/** A variant of an inline union as its site built it: the schema of the document, and its type. */
export interface BuiltUnionVariant {
  schema: SchemaObject;
  type: TypeRef;
}

/**
 * The discriminator of an inline union for a site that builds the variants
 * by itself, not through `schemaToTypeRef`: a request body that is a
 * `oneOf` (`typeRequestBodySchema`). The result is the discriminator that
 * the same schema gives as a field (`inlineUnionDiscriminator`), with the
 * names of the models of this site. The pointer entries are deferred
 * (`deferInlineUnionMappingEntries`).
 *
 * `built` holds each variant of the `oneOf` for which the site built a
 * type, in the order of the document. That is each variant that is not a
 * `null` variant (`isNullSchema`), and each `$ref` variant. The members
 * come from `unionMembers`, and two rules keep a derived mapping true to
 * the variants of the site:
 *
 * - An inline object variant has the name of the model that its type is
 *   (`builtVariantModelName`), not the name of its title. When its type
 *   is not one model, the variant has no name.
 * - A variant that `unionMembers` does not read (a `$ref` with `type:
 *   'null'` beside it, which the site reads as the reference) has no name.
 *
 * A variant without a name stops a derived mapping, as at each other site.
 * So each target of a derived mapping is a model that a variant of the
 * union refers to.
 *
 * Before, a request body union had only the mapping of the document: `{}`
 * under the keyword without a `mapping`, and no discriminator without the
 * keyword.
 */
export function builtUnionDiscriminator(
  schema: SchemaObject,
  built: readonly BuiltUnionVariant[],
): { property: string; mapping: Record<string, string> } | undefined {
  const schemas = documentComponentSchemas();
  const names = new Map<SchemaObject, string>();
  const unnamed = new Set<SchemaObject>();
  for (const variant of built) {
    if (!isInlineObjectSchema(variant.schema)) continue;
    const name = builtVariantModelName(variant.type);
    if (name === undefined) unnamed.add(variant.schema);
    else names.set(variant.schema, name);
  }
  // `unionMembers` reads the variants that are not `null` variants, in the
  // same order. So `read` follows `built`, apart from the variants that
  // `unionMembers` does not read.
  const read = unionMembers(schema, names, schemas);
  let next = 0;
  const members = built.map((variant): UnionMember => {
    const member = isNullSchema(variant.schema) ? undefined : read[next++];
    return member === undefined || unnamed.has(variant.schema)
      ? { raw: variant.schema, resolved: variant.schema, name: null }
      : member;
  });
  const discriminator = inlineUnionDiscriminator(schema, members, schemas);
  if (discriminator) {
    deferInlineUnionMappingEntries(
      schema,
      members,
      built.map((variant) => variant.type),
      discriminator,
      schemas,
    );
  }
  return discriminator;
}

/**
 * The model that the type of an inline object variant is: the model itself,
 * or the model below a `nullable` wrapper. This is the model that a rename
 * of the variant moves the mapping entry with (`renameTypeRefModels`), and
 * that the public-client surface reads the variant by. The result is
 * `undefined` for each other type. For example, an inline object with the
 * type list `['object', 'string']` is the union of a model and a string: a
 * rename of that model does not reach a mapping entry, so the variant gets
 * no entry.
 */
function builtVariantModelName(type: TypeRef): string | undefined {
  if (type.kind === 'nullable') return builtVariantModelName(type.inner);
  return type.kind === 'model' ? type.name : undefined;
}

/**
 * How `spell` writes a named member's model into the mapping: as the
 * member's own `$ref` to a component — written on the member, or wrapped
 * by it (`wrappedVariantReference`) — else as `name`, the model name it
 * carries (an inline variant's, or a title's).
 */
function memberSpelling(
  member: UnionMember,
  name: string,
  schemas: Record<string, SchemaObject> | undefined,
  spell: (target: string) => string,
): string {
  const ref = member.raw.$ref ?? wrappedVariantReference(member.raw, schemas)?.$ref;
  return typeof ref === 'string' && componentKeyOf(ref) !== undefined ? spell(ref) : name;
}

/**
 * The `$ref`s a schema `$ref` stands for, from the `$ref` itself through
 * every bare `$ref` it lands on — a component that is an alias (`Hound: {
 * $ref: … }`), or a pointer landing on a `$ref` schema — each with the
 * schema it names (`schemaRefTarget`), `undefined` for one that names none,
 * which ends the chain, as does a `$ref` into another section, which the
 * parser does not follow, and a `$ref` met again. What is written beside
 * a `$ref` does not change the chain, as beside any `$ref` (#618).
 */
function aliasChainOf(
  ref: string,
  schemas: Record<string, SchemaObject> | undefined,
): Array<{ ref: string; schema: SchemaObject | undefined }> {
  const chain: Array<{ ref: string; schema: SchemaObject | undefined }> = [];
  const seen = new Set<string>();
  let current: string | undefined = ref;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const schema = schemaRefTarget(current, schemas);
    chain.push({ ref: current, schema });
    const next = schema?.$ref;
    current = typeof next === 'string' && schemaRefTokens(next) !== undefined ? next : undefined;
  }
  return chain;
}

/** `schema` and every schema its `$ref` chain lands on (`aliasChainOf`, from a schema rather than a `$ref`): a member's, so a target is matched against the member through the member's own aliases. */
function schemasAlong(schema: SchemaObject, schemas: Record<string, SchemaObject> | undefined): SchemaObject[] {
  const along = [schema];
  if (typeof schema.$ref === 'string') {
    for (const hop of aliasChainOf(schema.$ref, schemas)) if (hop.schema !== undefined) along.push(hop.schema);
  }
  return along;
}

/**
 * The model references `inlineVariantTypeRef` built for an inline object
 * variant redirected to a mapping entry's target — a name other than the
 * variant's own model's — by identity, so a pointer entry finds the
 * references it redirected and no other: a reference an array variant's
 * items or a map variant's values make to a component of the same name is
 * the document's own and stays (Greptile, #619 review round 6: it was
 * found by name and sent to the pointer too).
 */
const redirectedVariantModelRefs = new WeakSet<ModelRef>();

/**
 * The references among `variants` an inline object variant was redirected
 * to under `name` — a mapping entry's target as the IR spells it, which for
 * a pointer names no model — the variant itself, or the object member of a
 * multi-type variant's union, each one `inlineVariantTypeRef` built for the
 * redirect (`redirectedVariantModelRefs`); none when `name` is no entry's
 * spelling. A reference already pending is a pointer's own and is passed
 * over.
 */
function redirectedVariantRefs(variants: readonly TypeRef[], name: string | undefined): ModelRef[] {
  const refs: ModelRef[] = [];
  if (name === undefined) return refs;
  for (const variant of variants) {
    walkTypeRef(variant, {
      model: (ref) => {
        if (ref.name === name && redirectedVariantModelRefs.has(ref) && !isPendingSchemaRef(ref)) refs.push(ref);
      },
    });
  }
  return refs;
}

/**
 * The implicit discriminator of a `oneOf` with no `discriminator:` keyword,
 * named or inline: when every member is named — an inline object by its
 * model or its title, a `$ref` by its component, a wrapper by the one model
 * it wraps, a pointer deeper into a component by the model it settles to
 * (`unionMembers`; #682) — the first property the first member pins whose
 * values are distinct across all of them, with that mapping
 * (`unionConstMapping`). A constant every variant shares (`version: 'v1'`)
 * is passed over, not taken as proof there is no discriminator; an unnamed
 * variant is no signal, nor is a union of one variant; and the OpenAPI
 * default of "the discriminator value is the schema name" is not synthesized.
 */
function implicitUnionDiscriminator(
  members: readonly UnionMember[],
  schemas: Record<string, SchemaObject> | undefined,
): { property: string; mapping: Record<string, string> } | undefined {
  if (members.length < 2 || members.some((m) => m.name === null && m.pointer === undefined)) return undefined;
  const first = members[0];
  if (!first) return undefined;
  for (const property of Object.keys(getEffectiveProperties(first.resolved, schemas))) {
    const mapping = unionConstMapping(members, property, schemas);
    if (mapping) return { property, mapping };
  }
  return undefined;
}

/**
 * `property`'s const value on every member paired with the member's model
 * name, or null when any member is unnamed, pins no string const on the
 * property (through its `allOf` wrappers, a `$ref` member or a `$ref` on
 * the property followed to the component it names —
 * `getEffectiveConstPropertyValue`; #568 review), or repeats another
 * member's value. Collected in a Map, so a value spelled like
 * an inherited property (`constructor`, `toString`) is neither mistaken for a
 * duplicate nor lost; the result has every value as an own key. A member
 * written as a pointer deeper into a component (`UnionMember.pointer`) is
 * named by the model it settles to, which no reader knows yet: its value
 * is paired with the pointer as written
 * (`'#/components/schemas/Shelter/properties/dog'`), the entry the
 * document would have written for it, and the site that holds the union
 * defers it to the settle (`deferDerivedPointerEntries`; #682).
 */
function unionConstMapping(
  members: readonly UnionMember[],
  property: string,
  schemas: Record<string, SchemaObject> | undefined,
): Record<string, string> | null {
  if (members.length === 0) return null;
  const mapping = new Map<string, string>();
  for (const member of members) {
    const name = member.name ?? member.pointer;
    if (name === undefined) return null;
    const value = getEffectiveConstPropertyValue(member.resolved, property, schemas);
    if (value === null || mapping.has(value)) return null;
    mapping.set(value, name);
  }
  return Object.fromEntries(mapping);
}

/**
 * Defer the entries a derived mapping (`unionConstMapping`) holds for the
 * union's pointer variants (`UnionMember.pointer`) to the settle of the
 * references they follow, and record the mapping as derived
 * (`markDerivedMapping`; #682). Each such entry stands in the mapping as
 * the pointer the variant is written as, which is exactly the entry the
 * document would have written for it (`dog:
 * '#/components/schemas/Shelter/properties/dog'`), so it is deferred as
 * that entry is, by the one reader of a pointer entry
 * (`deferPointerMappingEntries`): against the pending variant built for
 * the member, or a pending reference of the pointer's own where the
 * variant wraps it beside other members. Once the pointers are settled
 * the entry is written as the model the variant settled to (`ShelterDog`),
 * and a rename of that model reaches it as it reaches the variant; a
 * variant that settles to no model leaves the union with nothing derived
 * (`resolveSchemaPointers`). `variants[i]` is built from `members[i]`,
 * `discriminator` is the object the union carries, and `source` says
 * which derivation made it. A derived mapping spells every target as an
 * IR model name, on a named union and inline alike, so that is the
 * spelling handed on (`mappingTargetModelName`).
 */
function deferDerivedPointerEntries(
  members: readonly UnionMember[],
  variants: readonly TypeRef[],
  discriminator: { property: string; mapping: Record<string, string> },
  schemas: Record<string, SchemaObject> | undefined,
  source: DerivedMappingSource,
): void {
  const written = derivedPointerEntries(members, discriminator, schemas);
  if (Object.keys(written).length === 0) return;
  deferPointerMappingEntries(written, members, variants, discriminator.mapping, schemas, mappingTargetModelName);
  markDerivedMapping(discriminator.mapping, source);
}

/**
 * The entries a derived mapping holds for the union's pointer variants,
 * each as the document would have written it: the value the variant pins
 * on the discriminator property — read as `unionConstMapping` read it,
 * which keyed the variant's entry by it — paired with the variant's
 * pointer (`UnionMember.pointer`). None for a union that derived nothing
 * (`{}`), which holds no entry for any variant.
 */
function derivedPointerEntries(
  members: readonly UnionMember[],
  discriminator: { property: string; mapping: Record<string, string> },
  schemas: Record<string, SchemaObject> | undefined,
): Record<string, string> {
  // Collected in a `Map`, as the mapping was: a value spelled like an
  // inherited property (`constructor`) is an own key of the result.
  const entries = new Map<string, string>();
  for (const member of members) {
    if (member.pointer === undefined) continue;
    const value = getEffectiveConstPropertyValue(member.resolved, discriminator.property, schemas);
    if (value !== null && Object.hasOwn(discriminator.mapping, value)) entries.set(value, member.pointer);
  }
  return Object.fromEntries(entries);
}

/**
 * The models a named union component's variants reference that nothing else
 * materializes, extracted by the field extractor so every object shape
 * `schemaToTypeRef` references — a nested object with or without `type`, an
 * array's or map's inline items, an `allOf`, a nested union — is
 * materialized under the name the reference uses: each inline object variant
 * under the name `nameNamedUnionVariants` gave it, with everything nested
 * under it and, for a multi-type variant, the members of its other types,
 * exactly as the extractor's own union branch does; and the plan's synthetic
 * object of every other variant (`variant_<n>`), extracted under the union's
 * name as the TypeRefs were typed. Nothing for a schema that is not a named
 * union.
 */
function extractNamedUnionVariantModels(
  schema: SchemaObject,
  name: string,
  schemas?: Record<string, SchemaObject>,
): Model[] {
  const plan = planNamedUnion(name, schema, schemas);
  if (!plan) return [];
  const models: Model[] = [];
  for (const [variant, variantName] of plan.inlineNames) {
    models.push(buildInlineModel(variantName, variant, schemas));
    extractInlineObjectModels(variantName, variant, models, schemas);
    extractInlineModelsFromProperties(
      { properties: variantMemberSchemas(variant, variantName) },
      models,
      variantName,
      schemas,
    );
  }
  if (plan.memberProperties.size > 0) {
    extractInlineModelsFromProperties({ properties: Object.fromEntries(plan.memberProperties) }, models, name, schemas);
  }
  return models;
}

/** A dispatcher's discriminator: the property every variant pins, and the model each value selects. */
type AllOfDiscriminator = { property: string; mapping: Record<string, string> };

/** The `discriminator` keyword as the document writes it, on a union's carrier or on the `allOf` wrapper around it. */
type DiscriminatorKeyword = NonNullable<SchemaObject['discriminator']>;

/**
 * The variants of the union a schema carries — `oneOf`, else `anyOf` — or
 * `undefined` for a schema carrying none: the one axis a pure union
 * component is flattened by (`componentPropertyLedger`). A schema that
 * composes with `allOf` reads every union it carries (`unionAxesOf`).
 */
export function unionVariantsOf(schema: SchemaObject): SchemaObject[] | undefined {
  return schema.oneOf ?? schema.anyOf;
}

/**
 * Every union a schema carries, `oneOf` then `anyOf`, each as the variant
 * list the document wrote — or none. JSON Schema applies both keywords, so
 * a member written `{ oneOf: [...], anyOf: [...] }` is one of the first and
 * any of the second: each list is one variant axis, dispatched or flattened
 * on its own (#398: only the `oneOf` was read, and the `anyOf`'s properties
 * were lost without a word). The one keyword test every reader of a
 * composed schema's unions applies — the member reader that detects a
 * dispatcher or flattens the variants (`readComponentAllOfMember`), the
 * variant builder (`extractDiscriminatedAllOfVariantModels`, its axis and
 * its variant loop), the inline merge and the branch reader it shares with
 * the member reader (`mergeAllOfMembers`, `declareVariant`) and a
 * dispatched variant's nested unions (`flattenVariantForExtraction`) — so a
 * union detected as a dispatcher is the union whose variant models are
 * built, whichever keyword spells it (workos/oagen#359 review: an `anyOf`
 * axis was dispatched but its variants were not built, and the mapping
 * named a model nothing created).
 *
 * A list with no variant is no axis (`isEmptyComposition`). Before, an
 * empty `anyOf` beside a `oneOf` was a second axis, so a reader that asks
 * for the one axis of a schema read `{ oneOf: [...], anyOf: [] }` in
 * another way than `{ oneOf: [...] }`.
 */
export function unionAxesOf(schema: SchemaObject): SchemaObject[][] {
  const axes: SchemaObject[][] = [];
  if (schema.oneOf && !isEmptyComposition(schema.oneOf)) axes.push(schema.oneOf);
  if (schema.anyOf && !isEmptyComposition(schema.anyOf)) axes.push(schema.anyOf);
  return axes;
}

/**
 * The `discriminator` keyword as a schema writes it for one of the unions
 * it carries (`unionAxesOf`), before any reader decides which union it
 * goes with (`discriminatedUnion`): its own keyword for the one union it
 * writes, and, where it writes a `oneOf` beside an `anyOf`, for each of
 * the two that types the schema (`unionTypesSchema`) — a union of bare
 * limits beside a typing one is no union the keyword could dispatch — and
 * for each, as it was, where neither types it.
 */
function writtenDiscriminatorOf(
  schema: SchemaObject,
  variants: readonly SchemaObject[],
): DiscriminatorKeyword | undefined {
  const { discriminator } = schema;
  if (discriminator === undefined || schema.oneOf === undefined || schema.anyOf === undefined) return discriminator;
  const typing = unionAxesOf(schema).filter((axis) => unionTypesSchema(axis));
  return typing.length === 0 || typing.some((axis) => axis === variants) ? discriminator : undefined;
}

/**
 * The `discriminator` a schema's own keyword gives one of its unions where
 * nothing is decided — what the union was read with before a composed
 * schema decided which union its keyword goes with (#718), and is read
 * with still wherever that decision is none (`DecidedDiscriminator.otherwise`):
 * the schema's keyword for the one union it writes, and, of a `oneOf` and
 * an `anyOf` written together, for the first that types the schema and
 * for no other (for each where neither types it; #680).
 */
function undecidedDiscriminatorOf(
  schema: SchemaObject,
  variants: readonly SchemaObject[],
): DiscriminatorKeyword | undefined {
  const { discriminator } = schema;
  if (discriminator === undefined || schema.oneOf === undefined || schema.anyOf === undefined) return discriminator;
  const first = unionAxesOf(schema).find((axis) => unionTypesSchema(axis));
  return first === undefined || first === variants ? discriminator : undefined;
}

/**
 * What a composed schema decided about its `discriminator`
 * (`discriminatedUnion`; #718), as one of its unions is handed it: the
 * keyword as the document wrote it, the variant list of the union it goes
 * with (the document's own array), and `otherwise`, the keyword this union
 * was read with before anything was decided (`undecidedDiscriminatorOf`,
 * else the one handed down as written). The decision holds where the
 * keyword dispatches the union it goes with: that union dispatches by it
 * and every other is flattened. Where the keyword dispatches no union —
 * it writes no `mapping`, and the variants of the union it goes with do
 * not each pin its property to a distinct value that names a model — the
 * decision is none, and each union is read by its `otherwise`, as it was
 * (`detectAllOfVariantDiscriminator`).
 */
interface DecidedDiscriminator {
  keyword: DiscriminatorKeyword;
  variants: readonly SchemaObject[];
  otherwise: DiscriminatorKeyword | undefined;
}

/**
 * The decision each `discriminator` handed to the readers of a composed
 * schema carries (`DecidedDiscriminator`). Keyed by the copy of the keyword
 * the readers are handed (`forUnion`), never by the document's own object,
 * which a schema with one union is still read by as written.
 */
const discriminatedUnions = new WeakMap<DiscriminatorKeyword, DecidedDiscriminator>();

/** The copies `forUnion` made of each keyword, so one decision handed to one union is one object however often it is asked. */
const decidedDiscriminators = new WeakMap<DiscriminatorKeyword, DiscriminatorKeyword[]>();

/**
 * `keyword` as a union of a composed schema is handed it once it is decided
 * that the keyword goes with the union `variants` (`DecidedDiscriminator`):
 * a copy, sharing the document's `mapping`, that carries the decision and
 * what the union it is handed to was read with before (`otherwise`) — the
 * same copy each time the same is asked.
 */
function forUnion(
  keyword: DiscriminatorKeyword,
  variants: readonly SchemaObject[],
  otherwise: DiscriminatorKeyword | undefined,
): DiscriminatorKeyword {
  let copies = decidedDiscriminators.get(keyword);
  if (!copies) decidedDiscriminators.set(keyword, (copies = []));
  for (const copy of copies) {
    const decision = discriminatedUnions.get(copy);
    if (decision && decision.variants === variants && decision.otherwise === otherwise) return copy;
  }
  const decided: DiscriminatorKeyword = { ...keyword };
  discriminatedUnions.set(decided, { keyword, variants, otherwise });
  copies.push(decided);
  return decided;
}

/** The decision `keyword` carries (`DecidedDiscriminator`), or `undefined` for a keyword as the document wrote it, and for none. */
function decisionOf(keyword: DiscriminatorKeyword | undefined): DecidedDiscriminator | undefined {
  return keyword === undefined ? undefined : discriminatedUnions.get(keyword);
}

/**
 * Whether `keyword` is one a composed schema decided the union of
 * (`DecidedDiscriminator`): every union of that schema is then read by it —
 * where the keyword dispatches the union it goes with, that one by the
 * keyword and every other flattened; else each as it was — whatever
 * keyword is written on the union itself.
 */
export function isDecidedDiscriminator(keyword: DiscriminatorKeyword | undefined): boolean {
  return decisionOf(keyword) !== undefined;
}

/**
 * The keyword handed on past a schema on the way to a union, given what
 * was handed on there before any decision (`was`, of the keyword handed
 * in): the same, under the decision when `handed` carries one
 * (`DecidedDiscriminator`), so the union under it is still told which
 * union the keyword goes with, and still read as it was where that
 * decision is none. How an `allOf` wrapper hands on what it is handed
 * (`wrapperDiscriminatorWithin`), for every reader that reads through one.
 */
export function handedOn(
  handed: DiscriminatorKeyword | undefined,
  was: (handed: DiscriminatorKeyword | undefined) => DiscriminatorKeyword | undefined,
): DiscriminatorKeyword | undefined {
  const decision = decisionOf(handed);
  return decision ? forUnion(decision.keyword, decision.variants, was(decision.otherwise)) : was(handed);
}

/**
 * The `$ref` a discriminator `mapping` target stands for: the target
 * itself when it is a `$ref` into `components/schemas` — a component, or
 * a pointer deeper into one — and the reference to the component a bare
 * schema name names (`Cat`, which OpenAPI allows in place of the `$ref`;
 * the test `mappingTargetModelName` makes of one). `undefined` for a
 * target into another section or another file, which names no schema the
 * parser follows.
 */
function mappingTargetRef(target: unknown): string | undefined {
  if (typeof target !== 'string') return undefined;
  if (schemaRefTokens(target) !== undefined) return target;
  return target.startsWith('#') || target.includes('/') ? undefined : schemaRefOf([target]);
}

/** The place a schema `$ref` names, in the one spelling every `$ref` to it shares (`schemaRefOf`), or `undefined` for a `$ref` into another section. */
function refPlace(ref: unknown): string | undefined {
  const tokens = schemaRefTokens(ref);
  return tokens === undefined ? undefined : schemaRefOf(tokens);
}

/**
 * How much of a union a `discriminator` keyword selects, compared first by
 * `named`, then by `pinned` (`discriminatedUnion`).
 *
 * `named` counts the variants a `mapping` target names: the target and the
 * variant stand for one schema — the target a `$ref` to the variant's
 * component (`#/components/schemas/Cat`), the bare name of it (`Cat`), an
 * alias of it or the component it aliases (`aliasChainOf`, both ways, as
 * `deferPointerMappingEntries` matches an entry to a member), or a pointer
 * to the schema the variant is, written inline or as the same pointer —
 * matched by the place the two references name (`refPlace`), so a `$ref`
 * no component answers still names itself, and by the schema they land
 * on. A variant is read as a union's members are (`unionMembers`): one
 * that wraps a single reference to a model, a nullable wrapper around one
 * included, is that reference.
 *
 * `pinned` counts the variants that pin the keyword's property to a value
 * the `mapping` lists — an inline variant, which no target can name, is
 * selected by the value it pins, as it is redirected to that entry's
 * target in a named union (`mapVariantToDiscriminatorEntry`) — and, with
 * no `mapping`, every variant when each pins the property to a value of
 * its own, the one way a keyword with no `mapping` dispatches a union
 * (`detectAllOfVariantDiscriminator`); none when one pins nothing or two
 * pin one value, which no keyword dispatches (Greptile on #723: the
 * values were not compared, so a union pinning `cat`, `cat` and `dog`
 * outscored the one pinning `cat` and `dog`, and the keyword went with a
 * union it cannot dispatch).
 */
function selectedVariants(
  keyword: DiscriminatorKeyword,
  variants: readonly SchemaObject[],
  schemas: Record<string, SchemaObject> | undefined,
): { named: number; pinned: number } {
  const members = unionMembers({ oneOf: [...variants] }, NO_INLINE_NAMES, schemas);
  const pins = members.map((member) => getEffectiveConstPropertyValue(member.resolved, keyword.propertyName, schemas));
  const mapping = keyword.mapping ?? {};
  const targets = Object.values(mapping).flatMap((target) => {
    const ref = mappingTargetRef(target);
    return ref === undefined ? [] : [aliasChainOf(ref, schemas)];
  });
  if (Object.keys(mapping).length === 0) {
    // Each variant pins the property, and no two pin one value: two that do
    // make the union no dispatcher (`detectAllOfVariantDiscriminator`).
    const dispatchable = members.length > 0 && !pins.includes(null) && new Set(pins).size === pins.length;
    return { named: 0, pinned: dispatchable ? members.length : 0 };
  }
  let named = 0;
  let pinned = 0;
  members.forEach((member, index) => {
    const reference = member.raw.$ref ?? wrappedVariantReference(member.raw, schemas)?.$ref;
    const along = typeof reference === 'string' ? aliasChainOf(reference, schemas) : [];
    const places = new Set<string>();
    const landings = new Set<SchemaObject>([member.raw, member.resolved]);
    for (const hop of along) {
      const place = refPlace(hop.ref);
      if (place !== undefined) places.add(place);
      if (hop.schema !== undefined) landings.add(hop.schema);
    }
    const names = (chain: ReturnType<typeof aliasChainOf>): boolean =>
      chain.some((hop) => {
        const place = refPlace(hop.ref);
        return (place !== undefined && places.has(place)) || (hop.schema !== undefined && landings.has(hop.schema));
      });
    if (targets.some(names)) named++;
    const pin = pins[index];
    if (pin !== null && pin !== undefined && Object.hasOwn(mapping, pin)) pinned++;
  });
  return { named, pinned };
}

/** Whether `keyword` is a `discriminator` that names its property: an object whose `propertyName` is a string, which the keyword requires. */
function namesProperty(keyword: DiscriminatorKeyword | undefined): keyword is DiscriminatorKeyword {
  return typeof keyword === 'object' && keyword !== null && typeof keyword.propertyName === 'string';
}

/**
 * Which union a composed schema's `discriminator` goes with (#718) — the
 * one decision behind every reader of a schema that carries several
 * unions: the component reader and the variant builder
 * (`readComponentAllOf`, `discriminatedVariantSchemas`, through
 * `wrapperDiscriminatorOf`), and the inline merge and the pagination walk
 * for a union they inherit (`mergeAllOfMembers`, `collectObjectProperties`,
 * through `axisDiscriminatorOf`).
 *
 * `unions` are the unions the schema reads as its own, in reading order,
 * each with the keyword the document writes for it (`memberUnions`, as
 * written), and `own` the schema's own keyword, written beside its
 * `allOf` or beside its unions. A `Model` carries one `discriminator`, so
 * the schema dispatches by one keyword: the first a union is written
 * with, else its own. That keyword goes with the union it selects the
 * most of (`selectedVariants`): the one more of whose variants its
 * `mapping` names, then the one more of whose variants pin its property
 * to a value the mapping lists — or, with no `mapping`, the one whose
 * variants each pin its property to a value of their own. Among unions it
 * selects alike, none of
 * either included, the union it is written with comes first — the first
 * of them, `oneOf` before `anyOf`, when it is written beside several —
 * then the others in reading order. A union written with another keyword
 * of its own is taken only where the `mapping` names its variants: what
 * its variants pin is its own keyword's to read (`{ allOf: [{ oneOf: [...],
 * discriminator: { propertyName: 'kind' } }, { anyOf: [{ $ref: Cat }, {
 * $ref: Dog }], discriminator: { propertyName: 'kind', mapping: { feline:
 * Cat, canine: Dog } } }] }` keeps the `anyOf` dispatching by its own
 * mapping where the first keyword dispatches nothing). So `{ oneOf: [{ $ref: Pet }, { $ref:
 * Toy }], anyOf: [{ $ref: Cat }, { $ref: Dog }], discriminator: {
 * propertyName: 'kind', mapping: { cat: '#/components/schemas/Cat', dog:
 * '#/components/schemas/Dog' } } }` dispatches its `anyOf`, wherever the
 * keyword is written: beside the two unions, beside the `allOf` that
 * holds them as members, or on the `oneOf` member (the issue: the keyword
 * went to the first typing union, or to every member's union, without its
 * `mapping` being read, so the `oneOf` was the dispatcher by a mapping
 * that names none of its variants, and `Pet`'s and `Toy`'s properties were
 * on no model). `undefined` with no union or no keyword — a keyword that
 * names no property (`namesProperty`) is none, and decides nothing: every
 * union is then read with the keyword it is written with, as it was.
 * What is decided here is which union the keyword goes with, not that it
 * dispatches it: where it dispatches none, the readers read every union
 * as it was (`DecidedDiscriminator`, `detectAllOfVariantDiscriminator`).
 */
function discriminatedUnion(
  unions: readonly MemberUnion[],
  own: DiscriminatorKeyword | undefined,
  schemas: Record<string, SchemaObject> | undefined,
): { keyword: DiscriminatorKeyword; variants: readonly SchemaObject[] } | undefined {
  const keyword = [...unions.map((union) => union.discriminator), own].find(namesProperty);
  if (keyword === undefined || unions.length === 0) return undefined;
  const candidates = [
    ...unions.filter((union) => union.discriminator === keyword),
    ...unions.filter((union) => union.discriminator !== keyword),
  ];
  let chosen = candidates[0]!;
  let most = selectedVariants(keyword, chosen.variants, schemas);
  for (const candidate of candidates.slice(1)) {
    const selected = selectedVariants(keyword, candidate.variants, schemas);
    // A union written with a keyword of its own is taken from it only by a
    // `mapping` that names its variants, never for what its variants pin.
    if (selected.named === 0 && candidate.discriminator !== keyword && namesProperty(candidate.discriminator)) continue;
    if (selected.named > most.named || (selected.named === most.named && selected.pinned > most.pinned)) {
      chosen = candidate;
      most = selected;
    }
  }
  return { keyword, variants: chosen.variants };
}

/**
 * The `discriminator` one of the unions a schema carries (`unionAxesOf`)
 * is read with — the one question every reader of a composed schema's
 * union asks: the member reader and the variant builder
 * (`readComponentAllOfMember`, `memberUnions`), the inline merge
 * (`mergeAllOfMembers`) and the pagination walk
 * (`collectObjectProperties`). `handed` is the keyword the composition
 * around the schema declares for a union among its members
 * (`wrapperDiscriminatorOf`), or a nullable wrapper's around the union.
 *
 *   - Where the composition decided which union its keyword goes with
 *     (`handed` carries the decision, `isDecidedDiscriminator`), every
 *     union under it is answered that decision, whatever the schema writes
 *     itself: the union the keyword goes with dispatches by it and every
 *     other is flattened.
 *   - Else the schema's own keyword. Written beside a `oneOf` and an
 *     `anyOf` that both type the schema, it goes with one of the unions
 *     the two lead to (`discriminatedUnion`: the one whose variants its
 *     `mapping` names, or with no `mapping` pin its property; the first of
 *     the two where it selects them alike), and both are answered that
 *     decision: `{ oneOf: [{ $ref: Pet }, { $ref: Toy }], anyOf: [{ $ref:
 *     Cat }, { $ref: Dog }], discriminator: { propertyName: 'kind',
 *     mapping: { cat: Cat, dog: Dog } } }` dispatches its `anyOf` and
 *     flattens its `oneOf`, as a member, as the component a `$ref` member
 *     names and as the component itself (#718: the keyword went to the
 *     first typing union whatever its `mapping` named; #680: it went to
 *     both).
 *   - Else `handed`, as written.
 *
 * A decision is answered with what the union was read with before
 * anything was decided (`DecidedDiscriminator.otherwise`: the schema's own
 * keyword, the first typing union's of two, `undecidedDiscriminatorOf`,
 * else what was handed down), which it is still read with where the
 * keyword dispatches no union (`detectAllOfVariantDiscriminator`). The
 * union the keyword stays with, where it was read with it before, is
 * answered the keyword itself: nothing changed for it.
 *
 * A schema its `allOf` composes (`allOfComposesComponent`) is read through
 * its own members (`readComponentAllOf`), the unions written beside its
 * `allOf` among them, so they are read with what the schema hands its
 * members (`wrapperDiscriminatorWithin`): the decision handed in to it,
 * else its own composition's. A decision is handed in only to a wrapper
 * written inline, which is part of the composition that made it
 * (`composedInlineMember`; #714) — a reader that reaches a component its
 * `allOf` composes through a `$ref` hands it nothing (`handedPastRef`),
 * since such a component is read by its own composition's keyword, never
 * by one written or decided around the reference.
 */
export function axisDiscriminatorOf(
  schema: SchemaObject,
  variants: readonly SchemaObject[],
  handed?: DiscriminatorKeyword,
  schemas?: Record<string, SchemaObject>,
): DiscriminatorKeyword | undefined {
  const handedDecision = decisionOf(handed);
  // What the union was read with before anything was decided.
  const before = undecidedDiscriminatorOf(schema, variants) ?? (handedDecision ? handedDecision.otherwise : handed);
  const decision =
    handedDecision ??
    (allOfComposesComponent(schema)
      ? decisionOf(wrapperDiscriminatorOf(schema, schemas))
      : ownDecision(schema, schemas));
  if (decision === undefined) return before;
  // The union the keyword stays with is read with the keyword, as it was.
  if (decision.variants === variants && decision.keyword === before) return before;
  return forUnion(decision.keyword, decision.variants, before);
}

/**
 * Which of the two unions a schema writes together its own `discriminator`
 * goes with (`discriminatedUnion`, over the unions the two lead to), for a
 * schema no composition around it decided for (`axisDiscriminatorOf`).
 * None for a schema that writes no keyword, one union, or two of which
 * fewer than two type it — the keyword is then the one union's, as written
 * — and where neither union leads to a union a keyword could dispatch,
 * each a nullable wrapper around no union.
 */
function ownDecision(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): { keyword: DiscriminatorKeyword; variants: readonly SchemaObject[] } | undefined {
  if (schema.discriminator === undefined || schema.oneOf === undefined || schema.anyOf === undefined) return undefined;
  if (unionAxesOf(schema).filter((axis) => unionTypesSchema(axis)).length < 2) return undefined;
  return discriminatedUnion(memberUnions(schema, schemas, new Set(), undefined, true), undefined, schemas);
}

/**
 * What one reading of a composed component collects (`readComponentAllOf`,
 * `readComponentAllOfMember`): every declaration with its provenance
 * (`declareProperty`), the names every always-applying member requires, and
 * the schemas read so far as always-applying (`seen`: a component met
 * again on the chain declares nothing more). A variant is read as a
 * conjunction of its own, with a guard of its own (`declareVariant`), so
 * a component two variants name declares into each.
 */
interface ComponentReading extends AllOfProvenance {
  ledger: Map<string, PropertyDeclarations>;
  /** The schema the reading started on (the component's own), so a member that reaches it again — the component naming itself, or an alias of it — is told from one naming another component already read (`followMemberRefChain`). */
  root?: SchemaObject;
  seen: Set<SchemaObject>;
}

/** A fresh `ComponentReading`, into `ledger` when given. */
function newComponentReading(ledger = new Map<string, PropertyDeclarations>()): ComponentReading {
  return { ledger, ...newAllOfProvenance(), seen: new Set() };
}

/**
 * What a reader of an `allOf` notes of where its declarations come from,
 * beside the declarations themselves (`declareProperty`, which keeps each
 * one's origin): the names every always-applying member requires, who
 * requires each, and the bases the `$ref` members land on. The one record
 * `Model.bases` and `Field.inheritedFrom` are read from (`provenanceOf`),
 * whichever reader keeps it — the component reader (`ComponentReading`,
 * `readComponentAllOf`) for a component's own `allOf`, the inline merge
 * (`mergeAllOfMembers`) for one written at a field, a body, array items,
 * map values, a union variant, a parameter, a header, a webhook or
 * callback payload — and both keep it through the same three notes, made
 * where each reader lands on a `$ref` member's component (`noteLanding`),
 * records a declaration (`declareUnder`) and reads a `required` list
 * (`noteRequired`). So an `allOf` names the same bases, and takes the same
 * fields from them, as a component and written inline (#755: only the
 * component reader kept it, and a model built from an inline `allOf`
 * named no base).
 */
export interface AllOfProvenance {
  required: Set<string>;
  /**
   * Who requires each name in `required`: the origin of every
   * always-applying `required` list that names it — a base, by name, or
   * `null` for the schema's own list and an inline member's — read
   * beside a declaration's origin to tell a field left as its base
   * declares it (`Field.inheritedFrom`) from one the model requires on its
   * own (`inheritedBase`; #591).
   */
  requiredBy: Map<string, Set<string | null>>;
  /**
   * The bases the reading lands on (`Model.bases`): one `model` reference
   * per component a `$ref` member's declarations are recorded under
   * (`noteBase`), each once, in the order first met.
   */
  bases: ModelRef[];
}

/** A fresh `AllOfProvenance`. */
export function newAllOfProvenance(): AllOfProvenance {
  return { required: new Set(), requiredBy: new Map(), bases: [] };
}

/**
 * The component a declaration is recorded under — the `{ name, schema }`
 * `declareProperty` keeps as a declaration's origin, with the
 * `components/schemas` key it was reached by, which `componentTypeRef`
 * resolves (`noteBase`). `schema` is the component's own — a bare alias's
 * `{ $ref }` when the member names one — whose own keywords keep the
 * origin through everything read inside it (`memberOrigin`), as the inline
 * merge keeps an origin whose schema writes an `allOf` or a `$ref`.
 */
export interface ComponentOrigin {
  key: string;
  name: string;
  schema: SchemaObject;
}

/**
 * How a member is read: the variant axes not to read (the dispatcher base
 * reads each of its axes for its own properties only, wherever among the
 * model's own members the axis sits — a direct member's, or one inside an
 * inline `allOf` wrapper, `composedInlineMember`), the `discriminator`
 * written for a union among the members outside the member that carries it
 * — on the `allOf` wrapper, on one that wrapper is nested in, or on a
 * nullable wrapper around the union —
 * and the component whose own chain the member is read inside (`origin`:
 * a `$ref` member's component, handed down to that component's members
 * and nullable branches), under which its declarations are recorded
 * (`memberOrigin`); absent at the top level, where a `$ref` member's
 * declarations are its own component's and an inline member's are the
 * model's own.
 */
interface MemberReadingOptions {
  skipAxes?: ReadonlySet<readonly SchemaObject[]>;
  wrapperDiscriminator?: DiscriminatorKeyword;
  origin?: ComponentOrigin;
}

/**
 * The component a member's declarations are recorded under — the origin
 * `declareProperty` keeps per declaration, decided as the inline merge
 * decides it (`mergeAllOfMembers`; #591): the first component a `$ref`
 * member's chain resolves through (`landing.key`) — a bare alias (`Hop: {
 * $ref: Animal }`) is a model of its own, read as `allOf: [{ $ref: Animal
 * }]` (#618), so it is the origin and `Animal` is its own base in turn;
 * the enclosing base (`enclosing`) for a member of a base's own `allOf`
 * chain — the base's model carries everything reached inside it, a `$ref`
 * member of its included, so `Living`'s `born` under `Animal: { allOf: [{
 * $ref: Living }] }` is `Animal`'s, as is what a base composed of the
 * `oneOf` and the `anyOf` it writes together reaches (`composesOwnChain`;
 * #680) — and for an inline member or branch
 * read inside any base, a bare alias of a nullable wrapper included
 * (`Hop: { $ref: Alias }`: what `Alias`'s one variant names is `Hop`'s,
 * as the inline merge keeps an origin whose schema writes a `$ref`;
 * Greptile on #591); a nullable alias (`Alias: { oneOf: [{ $ref: Animal
 * }, { type: 'null' }] }`) is no `allOf` component and declares nothing
 * of its own, so the `$ref` its branch names starts an origin of its own.
 * `null` for an inline member at the top level: the model's own.
 */
function memberOrigin(landing: MemberLanding, enclosing: ComponentOrigin | undefined): ComponentOrigin | null {
  return landingOrigin(landing.key, landing.named, enclosing ?? null);
}

/**
 * `memberOrigin` by its parts — the key of the first component a reference
 * resolves through (`key`, none for a pointer deeper into a component or
 * for an inline member), that component's own schema (`named`) and the
 * origin the reference is read inside (`enclosing`) — for the inline
 * merge, which follows a chain of references one `$ref` at a time
 * (`mergeAllOfMembers`): the one decision of which component a
 * declaration is recorded under, so the two readers of an `allOf` cannot
 * record one under different origins (#755: the merge decided it with an
 * expression of its own).
 */
export function landingOrigin(
  key: string | undefined,
  named: SchemaObject | undefined,
  enclosing: ComponentOrigin | null,
): ComponentOrigin | null {
  if (enclosing && composesOwnChain(enclosing.schema)) return enclosing;
  if (key !== undefined && named !== undefined) return { key, name: resolveSchemaName(key), schema: named };
  return enclosing;
}

/**
 * Record `origin` among the bases noted (`Model.bases`), once, when it
 * is a model component: a `$ref` to it is typed as a model
 * (`namesModelComponent`: under the nullability a component carries and
 * beside the other types its type list names, #730 — `Owner: { type:
 * ['object', 'string'], properties }` is the base `Owner` of `Cat: {
 * allOf: [{ $ref: Owner }, { properties }] }` as it was, the merge
 * reading its object alone), not as an enum, an array or a primitive,
 * which build no model and contribute nothing to the fields. Called
 * where a `$ref` member lands on a component that is more than a nullable
 * wrapper (`noteLanding`), so a base that declares nothing is still
 * named, and wherever a declaration or a `required` name is recorded under
 * an origin (`declareUnder`, `noteRequired`), so the origin every
 * `inheritedFrom` names is a base. It types nothing: both readers of an
 * `allOf` ask it at every landing and declaration, the inline merge while
 * names are rehearsed and while a component is being typed (#755), where
 * typing the component to learn its kind (`componentTypeRef`, as this did)
 * would report an array component as referring to itself, and repeat
 * every warning its items deserve.
 */
function noteBase(noted: AllOfProvenance, origin: ComponentOrigin): void {
  if (noted.bases.some((base) => base.name === origin.name)) return;
  if (namesModelComponent(origin.key)) noted.bases.push(inheritedRef(origin.name));
}

/**
 * Whether a `$ref` to the `components/schemas` entry under `key` is typed
 * as a model (`componentTypeRef`) — under the nullability the component
 * carries and beside the other types its type list names (#615, #730) —
 * read from what `extractSchemas` decided of each key and never by typing
 * the component: every entry but the four kinds it builds no model for
 * (`buildsComponentModel`: an array component, a primitive component, an
 * alias of an enum component and an enum component), in the order
 * `componentTypeRef` asks them. Outside an extraction every key names a
 * model, as it does there.
 */
function namesModelComponent(key: string): boolean {
  return !(
    activeArrayComponentPlans.has(key) ||
    activePrimitiveComponentKeys.has(key) ||
    activeEnumAliasKeys.has(key) ||
    activeEnumComponentKeys.has(key)
  );
}

/**
 * Note the component a `$ref` member lands on as a base (`noteBase`),
 * where the landing starts an origin of its own (`origin`: the component
 * the member's declarations are recorded under, `memberOrigin`; `enclosing`:
 * the one the member was read inside, none at the top level) and the
 * component is more than a nullable wrapper (`declaresOnlyNullable`), whose
 * one variant names the base instead. A reference read inside a base's own
 * chain keeps that base's origin and notes nothing: each model names its
 * direct bases only. The one landing rule of both readers of an `allOf` —
 * the component reader (`readComponentAllOfMember`) and the inline merge
 * (`mergeAllOfMembers`; #755) — made before either looks whether the
 * component was read already, so a member whose component another
 * member's chain read is a direct base all the same.
 */
export function noteLanding(
  noted: AllOfProvenance,
  origin: ComponentOrigin | null,
  enclosing: ComponentOrigin | null | undefined,
): void {
  if (origin === null || origin === (enclosing ?? null)) return;
  // A component that is no Schema Object — a JSON Schema boolean — builds
  // no model, and is asked nothing a schema is asked.
  if (isSchemaObject(origin.schema) && !declaresOnlyNullable(origin.schema)) noteBase(noted, origin);
}

/** Record `name` as required by `origin`'s list (`required`, `requiredBy`), the base noted (`noteBase`). */
export function noteRequired(noted: AllOfProvenance, name: string, origin: ComponentOrigin | null): void {
  noted.required.add(name);
  let by = noted.requiredBy.get(name);
  if (!by) noted.requiredBy.set(name, (by = new Set()));
  by.add(origin?.name ?? null);
  if (origin) noteBase(noted, origin);
}

/** Declare `name` into `ledger` as always-applying under `origin` (`declareProperty`), the base noted (`noteBase`). */
export function declareUnder(
  noted: AllOfProvenance,
  ledger: Map<string, PropertyDeclarations>,
  name: string,
  schema: SchemaObject,
  origin: ComponentOrigin | null,
): void {
  declareProperty(ledger, name, schema, origin, false);
  if (origin) noteBase(noted, origin);
}

/**
 * Whether a schema is only a nullable wrapper — every union it writes a
 * `null` variant beside one other (`nullableAxisBranch`), with no `allOf`
 * that composes it (`allOfComposesComponent`: one whose members only
 * annotate the wrapper is part of it, as `nullableAxisBranch` reads it),
 * no property and no `required` of its own, a list such a member writes
 * included — which declares nothing itself: its one variant is read in
 * its place (`readComponentAllOfMember`) and names the base when it is a
 * `$ref` (`memberOrigin`), so the wrapper is not noted as one on landing
 * (`noteBase`).
 */
function declaresOnlyNullable(schema: SchemaObject): boolean {
  if (allOfComposesComponent(schema) || hasFoldableProperties(schema)) return false;
  // A `required` list is the schema's own wherever it writes it: beside the
  // union, or in an `allOf` member that only annotates it (#613 review).
  if ([schema, ...annotatingAllOfMembers(schema)].some((level) => (level.required?.length ?? 0) > 0)) return false;
  const axes = unionAxesOf(schema);
  return axes.length > 0 && axes.every((variants) => nullableAxisBranch(schema, variants) !== undefined);
}

/**
 * The base an entry's field is taken from unchanged (`Field.inheritedFrom`),
 * or none: the origin of the always-applying declaration the entry settled
 * on — a declaration of the model's own that changes it, before or after
 * the base's, makes the entry the model's own (`declareProperty`) — when it
 * is among the model's bases and the model requires the field only as that
 * base does (`requiredBy`): a field the model requires on its own, which
 * the base leaves optional, is changed.
 */
function inheritedBase(entry: PropertyDeclarations, noted: AllOfProvenance): ModelRef | undefined {
  const origin = entry.unconditional?.origin;
  if (!origin || !noted.bases.some((base) => base.name === origin.name)) return undefined;
  if (noted.required.has(entry.name) && !noted.requiredBy.get(entry.name)?.has(origin.name)) return undefined;
  return inheritedRef(origin.name);
}

/**
 * Where the model built from an `allOf` takes its fields from: the bases
 * it names (`Model.bases`) and, by property name, the base each field is
 * taken from unchanged (`Field.inheritedFrom`).
 */
export interface ModelProvenance {
  bases: ModelRef[];
  inheritedFrom: ReadonlyMap<string, ModelRef>;
}

/**
 * The provenance of the model an `allOf` builds, read from what its reader
 * noted (`AllOfProvenance`) and the declarations it settled (`ledger`):
 * the bases landed on, in the order first met, and for each property the
 * base its field is taken from unchanged (`inheritedBase`). The one answer
 * to which bases a model names and which of its fields are a base's, asked
 * for a component's model (`extractAllOfModel`) and for the model of an
 * `allOf` written inline (`mergeAllOfMembers`, for `buildMergedModel` and
 * for the model `extractDirectResource` builds of an exact `2xx` status
 * code's body; #755), and written onto either by `withProvenance`.
 */
export function provenanceOf(
  ledger: ReadonlyMap<string, PropertyDeclarations>,
  noted: AllOfProvenance,
): ModelProvenance {
  const inheritedFrom = new Map<string, ModelRef>();
  for (const entry of ledger.values()) {
    const base = inheritedBase(entry, noted);
    if (base) inheritedFrom.set(entry.name, base);
  }
  return { bases: noted.bases, inheritedFrom };
}

/**
 * `model` naming its bases and each of its fields the base it is taken
 * from (`provenanceOf`): `bases` right after `fields`, `inheritedFrom`
 * last on a field, every other key and the order of the fields as they
 * were, so a reader of neither key sees the model it always saw. `model`
 * itself where the `allOf` names no base: a field is a base's only on a
 * model that names the base.
 */
export function withProvenance(model: Model, provenance: ModelProvenance): Model {
  if (provenance.bases.length === 0) return model;
  const named: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(model)) {
    if (key !== 'fields') {
      named[key] = value;
      continue;
    }
    named.fields = model.fields.map((field) => {
      const base = provenance.inheritedFrom.get(field.name);
      return base ? { ...field, inheritedFrom: base } : field;
    });
    named.bases = provenance.bases;
  }
  return named as unknown as Model;
}

/** A `model` reference to the base `name`, marked as a component's (`markComponentModelRef`) so a pass that renames inline models leaves it as written. */
function inheritedRef(name: string): ModelRef {
  const ref: ModelRef = { kind: 'model', name };
  markComponentModelRef(ref);
  return ref;
}

/**
 * Read one member of a component's `allOf` into `reading`, each
 * declaration with its provenance (`declareProperty`): the component the
 * member's chain lands on for a `$ref` member, the base for a member read
 * inside a base's own chain, the model's own for an inline member
 * (`memberOrigin`, `options.origin`; #591) — the components landed on
 * noted as the model's bases (`noteBase`) and each `required` name by the
 * origin that lists it (`noteRequired`), so `extractAllOfModel` can tell
 * a field taken from a base unchanged. A `$ref` member is
 * resolved to its component, through a chain of references; a component
 * met again on the chain declares nothing more. An `allOf` member — a
 * component composed with `allOf`, or an inline wrapper — is read by
 * `readComponentAllOf`, so a declaration it makes under a `oneOf`/`anyOf`
 * variant stays branch-only however deep it sits. The discriminator a
 * component the member names finds among its own members is that
 * component's own model's and is not returned (the model reading it
 * carries the base fields only, as the inline merge of a reference to it
 * does: `Pet: { allOf: [{ $ref: Animal }, { $ref: Wrapped }] }` over
 * `Wrapped: { allOf: [{ oneOf: [...] }] }` has `Wrapped` for a base, and
 * `Wrapped` dispatches). An inline wrapper has no model of its own, so
 * the one found among its members is the reading model's and is returned
 * (`composedInlineMember`; workos/oagen#714: it was dropped for both, so a
 * dispatcher under a wrapper the splice leaves closed — `Pet: { allOf: [{
 * allOf: [{ oneOf: [...] }] }] }`, a lone member; `{ properties: { extra
 * }, allOf: [{ oneOf: [...] }] }`, which says more than its members do —
 * was no model's, where `{ oneOf: [...] }` written as the member
 * dispatches); what the `allOf` it sits in hands its members for a union
 * among them goes with it to its own members
 * (`wrapperDiscriminatorWithin`), and so do the axes not to read.
 * Every member contributes its own `properties` as always-applying
 * and its own `required` — beside a `oneOf`/`anyOf` too, an inline
 * member's or those of the component a `$ref` member names (`Pet: {
 * properties: { id }, oneOf: [...] }`, whose union is then this model's to
 * dispatch or flatten, as it is `Pet`'s own; #429). A
 * member's `oneOf`/`anyOf` with exactly one non-null variant beside `null`
 * is a nullable wrapper, not a union — decided per keyword by
 * `nullableAxisBranch`, `nullableUnionBranch`'s definition, the one
 * `unwrapNullableSchema` collapses by, which `mergeAllOfMembers` reads an
 * inline member through and the envelope collector reads every member
 * through (`resolveBareSchema`) — and that variant is read as one more
 * member, in this member's own capacity: `{ oneOf: [{ $ref: Base }, {
 * type: 'null' }] }` applies `Base` whole, its `$ref` followed and its
 * `required` read, since an instance that is not null is a `Base` and
 * beside an object member it is never null (workos/oagen#308: read as a
 * union, `Base`'s `has_more` ended the operation's iteration but was
 * missing from the model); the wrapper itself is recorded as read, so a
 * component that wraps a reference to itself ends there. A member writing
 * a nullable `oneOf` beside an `anyOf` has the `anyOf` read as below, as
 * two members would be (#398 review: the wrapper was decided on the
 * member, which reads one keyword, and the `anyOf` was lost). Each union
 * the member carries (`unionAxesOf`: a `oneOf` and an `anyOf` written
 * together are two) is a dispatcher when its variants pin one property to distinct
 * consts, or the document declares a `discriminator` for it — on the
 * member, on a nullable wrapper the member writes around the union (handed
 * down with the wrapper's one variant), or on the wrapper whose `allOf` the
 * member sits in
 * (`wrapperDiscriminator`; `detectAllOfVariantDiscriminator`, which reads a
 * `$ref` variant's const from its component): its variants' properties are
 * not read, and the discriminator is returned (the first, when two axes
 * dispatch). Which keyword a union is read with is one question
 * (`axisDiscriminatorOf`): where the composition carries several unions
 * and a keyword, the keyword goes with one of them and every union is
 * handed that decision, so where the keyword dispatches the union it goes
 * with, the others are no dispatchers, whatever their variants pin
 * (#718). Otherwise every variant is flattened in as branch-only
 * declarations — its properties, those of its `allOf` wrappers and of the
 * unions nested in them, and those of the component a `$ref` variant names
 * (`declareVariant`, the one branch reader the inline merge flattens a
 * variant with, so the two read a variant alike; #398: a `$ref` variant and
 * a nested union's variants declared nothing here) — and a variant's
 * `required` is not read, since its properties are present only on that
 * branch. With `skipAxes` the dispatcher base reads each variant axis for
 * its own properties only, while a nullable wrapper, never a variant axis,
 * and any other union the member carries are still read. Shared by
 * `extractAllOfModel` and the dispatcher base of
 * `extractDiscriminatedAllOfVariantModels`, so the two read a member alike.
 */
function readComponentAllOfMember(
  name: string,
  member: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  reading: ComponentReading,
  options: MemberReadingOptions = {},
): AllOfDiscriminator | undefined {
  const { ledger, seen } = reading;
  const landing = followMemberRefChain(member, schemas, seen);
  const { resolved } = landing;
  // The component the member's declarations are recorded under
  // (`memberOrigin`); a landing that sets it is a base of the model, unless
  // the component is only a nullable wrapper, whose one variant names the
  // base (a bare alias of one is a model of its own, and the base). A
  // member whose component another member's chain already read declares
  // nothing more but is a direct base all the same, in either order
  // (Greptile on #591: `allOf: [{ $ref: Animal }, { $ref: Living }]` over
  // `Animal: { allOf: [{ $ref: Living }] }` named `Animal` alone, and
  // reordered both); one that reaches the model itself (`reading.root`) —
  // a component naming itself, or an alias of it — is no base of its own.
  const origin = landing.stoppedAt === reading.root ? null : memberOrigin(landing, options.origin);
  noteLanding(reading, origin, options.origin);
  if (!landing.read) return undefined;
  // A member that writes an `allOf` composing it — one that types it, one
  // beside properties of its own, or one with no typing union beside it
  // (`allOfComposesComponent`) — is read as a component is; a typing union
  // beside an `allOf` whose members only annotate or limit it is the union,
  // read below as a member writing the union alone is (#613: any `allOf`
  // sent the member here, where `componentAllOfMembers` now composes
  // nothing of it, so `{ allOf: [{ description }], oneOf: [...] }`, inline
  // or a `$ref` to such a component, would have declared nothing), and so
  // are a `oneOf` and an `anyOf` written together beside such an `allOf`,
  // read below as the two are with no `allOf` at all (#680: the member was
  // read as a component, and a dispatcher among the two was lost to this
  // model where `{ description, oneOf: [...], anyOf: [...] }` kept it). A
  // member with no `allOf` is read below whatever else it writes, as it
  // was: a dispatcher it carries beside its own properties is the model's
  // (#429).
  // What the schema the member lands on is handed for a union under it:
  // what the member was, unless a `$ref` names a component its own `allOf`
  // composes (`handedPastRef`).
  const handed = handedPastRef(options.wrapperDiscriminator, resolved, landing.key !== undefined);
  if (allOfComposesComponent(resolved)) {
    // An inline wrapper has no model of its own: the dispatcher among its
    // members is this model's, found by what the `allOf` it sits in hands
    // on to them (`wrapperDiscriminatorWithin`), and the axes not to read
    // are not read inside it (`composedInlineMember`; #714). A component's
    // is its own model's, and it is handed nothing.
    const inline = composedInlineMember(landing) !== undefined;
    const found = readComponentAllOf(name, resolved, schemas, reading, origin ?? undefined, {
      skipAxes: inline ? options.skipAxes : undefined,
      wrapperDiscriminator: handed,
    });
    return inline ? found : undefined;
  }
  // The member's own `properties` and `required` always apply, whether or
  // not a `oneOf`/`anyOf` sits beside them (workos/oagen#359 review: a
  // member `{ properties: { x }, oneOf: […] }`, inline or a `$ref` to such a
  // component, lost `x`, while the same schema as a body kept it), and so
  // does the `required` list of an `allOf` member that only annotates or
  // limits the member (`annotatingAllOfMembers`) — the one `allOf` a member
  // read here can carry, beside its union (#613 review: `{ allOf: [{
  // required: ['id'] }], oneOf: [...] }` read here lost `id` from the
  // required set, which the composed reading had kept).
  for (const level of [resolved, ...annotatingAllOfMembers(resolved)]) {
    for (const r of level.required ?? []) noteRequired(reading, r, origin);
  }
  for (const [key, value] of Object.entries(resolved.properties ?? {})) {
    if (isDeclaredProperty(value, schemas)) declareUnder(reading, ledger, key, value, origin);
  }
  // A nullable wrapper is its one non-null variant, read as one more member
  // in this member's own capacity — decided per axis (`nullableAxisBranch`),
  // so a member writing a nullable `oneOf` beside an `anyOf` has the `anyOf`
  // read too; the wrapper is recorded so a component that wraps a reference
  // to itself ends here.
  const axes = unionAxesOf(resolved).filter((variants) => !options.skipAxes?.has(variants));
  const branches = axes.map((variants) => nullableAxisBranch(resolved, variants));
  if (branches.some((branch) => branch !== undefined)) {
    if (seen.has(resolved)) return undefined;
    seen.add(resolved);
  }
  let discriminator: AllOfDiscriminator | undefined;
  for (const [index, variants] of axes.entries()) {
    const branch = branches[index];
    // The keyword this union is read with: the one the composition decided
    // the union of, else the member's own, else the one handed down.
    const explicit = axisDiscriminatorOf(resolved, variants, handed, schemas);
    if (branch) {
      // The member's own `discriminator`, written on the wrapper, goes with
      // the variant (#398 review round 6: the recursion passed the options
      // unchanged, so a mapping on the wrapper never reached the union under
      // it, which was flattened instead of dispatched) — as this axis is
      // read with it (`axisDiscriminatorOf`).
      const wrapped = readComponentAllOfMember(name, branch, schemas, reading, {
        ...options,
        wrapperDiscriminator: explicit,
        origin: origin ?? undefined,
      });
      discriminator ??= wrapped;
      continue;
    }
    // A dispatcher: the discriminator is kept instead of the variants'
    // fields — the base members already carry the fields every variant
    // shares (e.g. EventSchema, where each variant pins `event`). A union
    // the composition's keyword does not go with is no dispatcher, whatever
    // its variants pin, and is flattened below (`axisDiscriminatorOf`; #718).
    const detected = detectAllOfVariantDiscriminator(variants, name, schemas, explicit);
    if (detected) {
      discriminator ??= detected;
      continue;
    }
    // Flatten the variants' fields into the model as optional fields: the
    // common allOf + oneOf pattern of mutually exclusive field groups (e.g.
    // password vs password_hash), each variant read as the inline merge
    // reads it (workos/oagen#430 review: a wrapped `{ kind: '-', meow }` lost
    // `meow` once its nameless const sent the union here).
    for (const variant of variants) declareVariant(ledger, variant, schemas);
  }
  return discriminator;
}

/**
 * Read a composed component schema — its own `properties` and `required`
 * first, then its `allOf` members, or the one `$ref` member a bare `$ref`
 * component composes (#618), then a typing union written beside them
 * (`componentAllOfMembers`), each through `readComponentAllOfMember` — into
 * `reading`, under `origin` when the schema is a base's read inside the
 * model's chain (its members' declarations and its `required` are then
 * that base's; #591), and return the discriminator a direct member's
 * `oneOf`/`anyOf` declares, if any. A `discriminator` the schema writes
 * beside its `allOf` with no union beside it is the one a union among its
 * members dispatches by (`Pet: { allOf: [{ $ref: Base }, { oneOf: [...] }],
 * discriminator: { propertyName: 'kind' } }`), so it is handed to each
 * member as the wrapper's; one written beside a union is written with that
 * union (`besideUnionMembers`). Where the members lead to several unions,
 * the keyword written for any of them is decided to go with one — the
 * union whose variants its `mapping` names — and every member is handed
 * that decision, so the other unions are flattened
 * (`wrapperDiscriminatorOf`; #718). A schema reached again on the chain declares
 * nothing more (`seen`), so a component that names itself, or two members
 * naming one component, terminate. A component written as a bare `$ref`
 * composes its reference alone (`componentAllOfMembers`): a `required` or
 * a `discriminator` beside the `$ref` is not read, as nothing but
 * annotations is beside any `$ref` for the model it names (#618 review).
 * `enclosing` is how the
 * member the schema was reached as is read, when that member is an inline
 * `allOf` wrapper among a model's own members (`composedInlineMember`;
 * #714): the wrapper is part of the `allOf` it sits in, so what that
 * `allOf` hands its members for a union among them is handed on to the
 * wrapper's own (`wrapperDiscriminatorWithin`: the decision made around
 * the wrapper, else the wrapper's own keyword, else the one handed on as
 * written), and the axes the dispatcher base does not read are not read
 * under it either. A component a `$ref` names is read with none: what is
 * written around the reference says nothing of the component's own
 * members.
 */
function readComponentAllOf(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  reading: ComponentReading = newComponentReading(),
  origin?: ComponentOrigin,
  enclosing: Pick<MemberReadingOptions, 'skipAxes' | 'wrapperDiscriminator'> = {},
): AllOfDiscriminator | undefined {
  if (reading.seen.has(schema)) return undefined;
  reading.seen.add(schema);
  reading.root ??= schema;
  let discriminator: AllOfDiscriminator | undefined;
  const wrapperDiscriminator = wrapperDiscriminatorWithin(schema, enclosing.wrapperDiscriminator, schemas);
  const { skipAxes } = enclosing;
  for (const member of componentAllOfMembers(schema)) {
    discriminator =
      readComponentAllOfMember(name, member, schemas, reading, { skipAxes, wrapperDiscriminator, origin }) ??
      discriminator;
  }
  // The component's own `required`: carried by its own member when it
  // declares properties, and read here when it only names inherited ones
  // (`Pup: { allOf: [{ $ref: Dog }], required: [breed] }`) — never beside
  // a bare `$ref`, which composes its reference alone — the model's own
  // list at the top level, a base's inside its chain (`origin`).
  for (const r of ownRequired(schema)) noteRequired(reading, r, origin ?? null);
  return discriminator;
}

/**
 * The `required` names a composed component declares as its own
 * (`readComponentAllOf`, `discriminatedVariantSchemas`): its `required`
 * list, unless the component is written as a bare `$ref`, beside which
 * nothing but annotations is read (#618 review: `B: { $ref: Cat,
 * required: [name] }` is `Cat`'s `name` as optional as `Cat` declares it,
 * at `B`, at every hop of a chain naming `B` and in a merge naming it,
 * where `B: { allOf: [{ $ref: Cat }], required: [name] }` requires it).
 * The list of a bare `allOf` among its members is its own too, once that
 * member is spliced open into the members the readers read
 * (`componentAllOfMembers`, `spliceNestedAllOf`): `Pup: { allOf: [{ $ref:
 * Dog }, { allOf: [{ $ref: Tag }], required: [breed] }] }` requires
 * `breed` as `Pup: { allOf: [{ $ref: Dog }, { $ref: Tag }], required:
 * [breed] }` does.
 */
function ownRequired(schema: SchemaObject): readonly string[] {
  return schema.$ref === undefined ? (spliceNestedAllOf(schema).required ?? []) : [];
}

/**
 * The `discriminator` a composed schema hands the members it reads
 * (`componentAllOfMembers`), for a union among them — read by the
 * component readers, the inline merge and the pagination walk alike, so a
 * reference to the component and the component itself dispatch by it.
 *
 * Where the members lead to one union, or to none, it is the keyword the
 * schema writes beside its `allOf` with no union of its own beside it —
 * one written beside a union is that union's (`besideUnionMembers`), never
 * another member's — handed to every member as written, as it was.
 *
 * Where they lead to several (`memberUnions`: through a chain of
 * references, nullable wrappers and inline `allOf` wrappers — which are
 * part of the `allOf` they sit in, #714 — the unions written beside the
 * `allOf` or beside each other included), a keyword the document writes for any
 * of them — beside the `allOf`, beside the unions, or on a member — is
 * the composition's, and it is decided here which union it goes with
 * (`discriminatedUnion`: the one whose variants its `mapping` names, or
 * with no `mapping` pin its property; the one it is written with where
 * that selects none of another). Every member is handed that decision
 * (`forUnion`), so the one union dispatches by the keyword and every other
 * is flattened, never a dispatcher by its pinned consts beside a keyword
 * that dispatches another union (`axisDiscriminatorOf`,
 * `detectAllOfVariantDiscriminator`; where the keyword dispatches none,
 * the decision is none and each union is read with the keyword handed it
 * before, this one as written): `Pick: { allOf: [{ oneOf: [{ $ref:
 * Pet }, { $ref: Toy }] }, { anyOf: [{ $ref: Cat }, { $ref: Dog }] }],
 * discriminator: { propertyName: 'kind', mapping: { cat: Cat, dog: Dog } }
 * }` is `Pick { name?, toy? }` dispatching to `Cat` and `Dog`, as it is
 * with the keyword on either member and with the two unions written
 * beside each other (#718: the keyword was handed to every member, and a
 * `mapping` made each union a dispatcher, so `Pick` dispatched to `Cat`
 * and `Dog` and carried neither union's properties). A union alone with
 * the keyword written on a nullable wrapper beside it is handed it too.
 * Decided once per schema and document (`composedDiscriminators`).
 *
 * A member that is no Schema Object (`isSchemaObject`: a JSON Schema
 * boolean among the members of an `allOf`, #715) writes no keyword and
 * hands none on. It is answered before anything is remembered for it, as
 * `nullVote` answers it: every reader that reads through a wrapper asks
 * this of each member it visits (`wrapperDiscriminatorWithin`), and only an
 * object can key the memo.
 */
export function wrapperDiscriminatorOf(
  schema: SchemaObject,
  schemas?: Record<string, SchemaObject>,
): DiscriminatorKeyword | undefined {
  if (!isSchemaObject(schema)) return undefined;
  // A `discriminator` beside a `$ref` is not read, as nothing but
  // annotations is beside any `$ref` for the model (#618 review): a bare
  // `$ref` alias
  // dispatches as the component it names does.
  if (schema.$ref !== undefined) return undefined;
  const memo = composedDiscriminators.get(schema);
  if (memo && memo.schemas === schemas) return memo.discriminator;
  const discriminator = composedDiscriminatorOf(schema, schemas);
  composedDiscriminators.set(schema, { schemas, discriminator });
  return discriminator;
}

/**
 * What `wrapperDiscriminatorOf` answered for each schema of the document
 * being read, with the component map it was asked with: the decision reads
 * every member's unions through their references, and every reading of a
 * composed schema asks it again. Forgotten with the folded schemas
 * (`resetFoldedSchemas`).
 */
let composedDiscriminators = new WeakMap<
  SchemaObject,
  { schemas: Record<string, SchemaObject> | undefined; discriminator: DiscriminatorKeyword | undefined }
>();

/** The `discriminator` a schema writes beside its `allOf` for a union among the members, as written, before anything is decided (`wrapperDiscriminatorOf`): its own keyword when it writes no union of its own beside the `allOf` — one written beside a union is that union's (`besideUnionMembers`). */
function writtenWrapperDiscriminatorOf(schema: SchemaObject): DiscriminatorKeyword | undefined {
  // No `discriminator` is read beside a `$ref` (#618 review).
  if (schema.$ref !== undefined) return undefined;
  return besideUnionMembers(schema).length === 0 ? schema.discriminator : undefined;
}

/**
 * What the schema a reference lands on is handed of `handed` — what the
 * `allOf` the reference sits in hands its members for a union among them
 * (`wrapperDiscriminatorOf`), or a wrapper around the reference writes for
 * it. Nothing, for a component its own `allOf` composes
 * (`allOfComposesComponent`; `named`: the chain to it names a component,
 * `MemberLanding.key`): it has a model of its own, which reads its unions
 * by its own composition's keyword whatever is written around a reference
 * to it, so `Paging: { allOf: [{ oneOf: [...] }] }` flattens or dispatches
 * its union alike under `{ discriminator, allOf: [{ $ref: Paging }] }` and
 * with no keyword at all. And `handed` itself for anything else, which the
 * reading model reads as its own: a component that writes the union itself
 * (`Paging: { oneOf: [...] }`, dispatched by the keyword; #429), a nullable
 * alias, a bare alias on the way to either, and a schema a pointer names,
 * which is no component (`composedInlineMember`).
 *
 * The one decision of where a keyword stops at a `$ref`, asked by every
 * reader that follows one: the member reader and the variant builder
 * (`readComponentAllOfMember`, `memberUnions`), the inline merge
 * (`mergeAllOfMembers`, for what it hands on past a reference at all) and
 * the pagination walk (`collectObjectProperties`), so the walk counts a
 * union as dispatched exactly where the model dispatches it (MichaelDeBoey
 * on #725: the walk decided it on its own, by what it had reached rather
 * than by the component it had entered, so a keyword written around a
 * `$ref` to `Paging: { allOf: [{ oneOf }] }` was carried across, and
 * `meta.has_more`, which the model carries, was reported).
 */
export function handedPastRef(
  handed: DiscriminatorKeyword | undefined,
  landing: SchemaObject,
  named: boolean,
): DiscriminatorKeyword | undefined {
  return named && allOfComposesComponent(landing) ? undefined : handed;
}

/**
 * The `discriminator` a composed schema hands its members where the schema
 * is itself read as a member of an `allOf` — an inline `allOf` wrapper
 * (`composedInlineMember`), which is part of the `allOf` it sits in
 * (workos/oagen#714) — and `handed` is what that `allOf` hands it.
 *
 *   - A decision made by the composition around the wrapper
 *     (`isDecidedDiscriminator`; #718) was made over every union under it,
 *     the wrapper's included (`memberUnions`), so it stands for the
 *     wrapper's members too, whatever the wrapper writes — each read,
 *     before the decision, with the keyword the wrapper writes for a union
 *     among them, else with what was handed on (`handedOn`).
 *   - Else the wrapper's own (`wrapperDiscriminatorOf`: the keyword it
 *     writes for a union among its members, or its own composition's
 *     decision), which is written nearer the union, else `handed` as
 *     written: `Pet: { discriminator, allOf: [{ $ref: Animal }, {
 *     additionalProperties: false, allOf: [{ oneOf: [...] }] }] }`
 *     dispatches the union by `Pet`'s keyword, as it does with the union
 *     written as the member.
 *
 * With nothing handed it is the schema's own, so a component read as
 * itself, or one a `$ref` names, asks this with none. The one handing-on
 * every reader of a wrapper makes: the component reader
 * (`readComponentAllOf`), the variant builder (`memberUnions`), the inline
 * merge (`mergeAllOfMembers`) and the pagination walk
 * (`collectObjectProperties`).
 */
export function wrapperDiscriminatorWithin(
  schema: SchemaObject,
  handed: DiscriminatorKeyword | undefined,
  schemas?: Record<string, SchemaObject>,
): DiscriminatorKeyword | undefined {
  if (isDecidedDiscriminator(handed)) return handedOn(handed, (was) => writtenWrapperDiscriminatorOf(schema) ?? was);
  return handedOn(wrapperDiscriminatorOf(schema, schemas), (was) => was ?? handed);
}

/** What `wrapperDiscriminatorOf` answers for a schema not asked yet (see there). */
function composedDiscriminatorOf(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): DiscriminatorKeyword | undefined {
  const wrapper = writtenWrapperDiscriminatorOf(schema);
  const unions = componentAllOfMembers(schema).flatMap((member) =>
    memberUnions(member, schemas, new Set(), undefined, true),
  );
  const decided = discriminatedUnion(unions, schema.discriminator, schemas);
  if (decided === undefined) return wrapper;
  // One union, written with the keyword it is read by: handed on as written.
  const [only] = unions;
  if (unions.length === 1 && (only!.discriminator ?? wrapper) === decided.keyword) return wrapper;
  return forUnion(decided.keyword, decided.variants, wrapper);
}

/**
 * The schema that types a property a component declares: the always-applying
 * declaration `declareProperty` settles on — the first that declares a type,
 * a typeless one only annotating it (`combineDeclarations`) — else the
 * union of the distinct branch declarations, built exactly as the inline
 * merge builds it (`unionOfDeclarations`): one shape is its first
 * declaration, carrying the flags, documentation, limits and extensions
 * every branch agrees on (`agreedExtensions`; workos/oagen#369 review: a
 * component's `kind` took the first variant's `x-since` while the inline
 * twin left a disputed key off), several shapes are a `oneOf` of them,
 * whose inline variants the component field pass materializes under the
 * component as it does any union a field carries (#398: a component took
 * the first branch's declaration, so `kind` declared `string` by one
 * variant and `integer` by another was a `string`, while the same schema
 * inline was `(string | integer)`). Read over `componentPropertyLedger` by
 * every pass that builds a field or a model nested under one, so they
 * agree on the declaration.
 */
export function declaredComponentProperty(entry: PropertyDeclarations): SchemaObject {
  if (entry.unconditional) return entry.unconditional.schema;
  return unionOfDeclarations(entry.conditional);
}

/**
 * The model of a composed component schema (`extractModel`,
 * `composesComponentModel`). The members are read in document order
 * (`readComponentAllOf`), the component's own `properties` and `required`
 * first as one more member and a typing union written beside them last
 * (`componentAllOfMembers`); a `$ref` member's component is read the same
 * way, its own properties and then its members, so a chain
 * (`Puppy → Dog → Pet`) carries every level's own properties. A component
 * written as a bare `$ref` is read as the `allOf` of that one member
 * (#618): `CatAlias: { $ref: Cat }` is `CatAlias: { allOf: [{ $ref: Cat }]
 * }`, a model carrying `Cat`'s fields, `required` and dispatcher, through
 * a chain of such aliases (`A: { $ref: B }`, `B: { $ref: Cat }`) and into a
 * component that itself composes (`Puppy: { $ref: Dog }`), with what is
 * written beside the `$ref` as its own text, flag, limits and keys, as
 * beside an `allOf`. The
 * components the `$ref` members land on are the model's `bases`, in
 * document order, each once (`noteBase`: a model component — a bare alias
 * being a model of its own, read as the `allOf` of its reference (#618) —
 * read through a nullable alias; an enum, array or primitive component is
 * none; a `$ref` member whose component an earlier member's chain read
 * declares nothing more but is a base all the same, while the model
 * itself, or an alias of it, is none),
 * and a field whose declaration is a base's as written, which the model
 * requires only as that base does, carries that base as `inheritedFrom`
 * (`inheritedBase`; #591) — `fields` complete and in order either way,
 * so a reader of neither key sees the model it always saw. Every field is
 * typed under the component's own name with one sibling set
 * (`collectProperties`), from the one declaration
 * `declaredComponentProperty` picks: the always-applying declaration
 * `declareProperty` settles on — the first that declares a type, the
 * component's own first, a typeless one only annotating it — whatever a
 * `oneOf`/`anyOf` variant declares
 * before or after it and at whatever depth — the precedence
 * `declareProperty` gives `mergeAllOfMembers` too — and `required` is the
 * union of every always-applying member's list and the component's own; a
 * variant's `required` is not read. A `oneOf`/`anyOf` member whose variants
 * pin one property to distinct consts, or that the document declares a
 * `discriminator` for, makes the model a dispatcher
 * (`detectAllOfVariantDiscriminator`; its inline variants are built by
 * `extractDiscriminatedAllOfVariantModels`, a `$ref` variant's component
 * standing for it); otherwise the variants' properties — read through
 * their `allOf` wrappers, their nested unions and the component a `$ref`
 * variant names (`declareVariant`) — are flattened in as optional fields,
 * a property several variants declare typed as their union.
 */
function extractAllOfModel(name: string, schema: SchemaObject, schemas?: Record<string, SchemaObject>): Model {
  // One sibling set for every field of the composed model, nested `allOf`
  // levels included, matching what the field extractor derives for it.
  const siblings = collectProperties(schema, schemas);
  const reading = newComponentReading();
  const discriminator = readComponentAllOf(name, schema, schemas, reading);
  const constraints = allOfModelConstraints(schema, schemas);
  const requiredSet = reading.required;
  const fields = [...reading.ledger.values()].map((entry) =>
    buildFieldFromSchema(entry.name, declaredComponentProperty(entry), name, requiredSet, schemas, siblings),
  );

  // The component takes the catch-all field from each schema that always
  // applies to it, even in a merge (#931). Its own `additionalProperties`
  // comes first, then the declarations of the members in document order.
  // `componentCatchAll` combines the values for this reader and the field
  // pass that builds their models (#863).
  const catchAll = catchAllFieldOf(name, schema, schemas, siblings);
  if (catchAll) fields.push(catchAll);

  // The text, link, flag and extensions are the wrapper layer's: the
  // component's own, with an annotating member's — one that declares no
  // type — where it declares none (`allOfWrapperLayer`), as the merged
  // model's are (`mergeAllOfMembers`; #555 review: `Owner: { allOf: [{ $ref:
  // Base }, { properties: { name } }, { description: 'An owner.',
  // deprecated: true }] }` was a model with neither, while the same keys
  // beside the `allOf` were its own, and `oagen diff` between the two
  // reported `deprecatedChanged`). A typing member's stay on that member —
  // a `$ref` member's flag on the referenced model, as `Field.deprecated`
  // leaves it there on an allOf field.
  const layer = allOfWrapperLayer(schema);
  const model: Model = {
    name,
    description: layer.description,
    ...externalDocsEntry(layer.externalDocs),
    fields,
    ...(discriminator ? { discriminator } : {}),
    ...deprecatedEntry(layer),
    ...(constraints && { constraints }),
    ...schemaExtensionsEntry(layer),
  };
  // The bases the `$ref` members land on, and the fields taken from one
  // unchanged (`provenanceOf`), as the model of the same `allOf` written
  // inline names them (`buildMergedModel`; #755).
  return withObjectLimits(withProvenance(model, provenanceOf(reading.ledger, reading)), schema, schemas, true);
}

/**
 * The catch-all map field a component's `additionalProperties` object
 * schema is surfaced as, so emitters can generate Map<string, T> — the
 * last of the model's fields, beside the named properties, or the whole
 * model of a component that declares none (`Keys: { type: object,
 * additionalProperties: { $ref: Key } }` is `Keys { additionalProperties:
 * map<Key> }`; such a component was a model with no fields, and its values
 * were lost) — or `undefined` when the schema gives none.
 * `additionalProperties: false` allows none and gives no such field, and
 * `true` and `{}` say nothing of the values and give none either. A `$ref`
 * there is read as the schema it names (`namedSchema`), which decides as
 * the same schema written in its place does: none for a `$ref` to `false`
 * (#746), to `true` or to `{}` (#767: the `$ref` is an object with a key,
 * so each gave `additionalProperties: map<unknown>`), and for a `$ref` to
 * any schema with a keyword the field, its values typed by the reference.
 * A keyword beside the `$ref` makes it such a schema where the document
 * reads it, in OAS 3.1 (`namedSchema`): the field stays.
 *
 * `componentCatchAll` finds the schema of the values and says how to type
 * them. The field pass asks the same function, so each name that the type
 * of the values has is the name of a model that the field pass builds
 * (#863). `siblings` is the sibling set of the fields of the component.
 * The model of an inline object gets its field here too
 * (`buildInlineModel`; #918), under the name of that model.
 */
export function catchAllFieldOf(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  siblings: ReadonlyMap<string, SchemaObject>,
): Field | undefined {
  const catchAll = componentCatchAll(name, schema, schemas, siblings);
  if (!catchAll) return undefined;
  const valueType = schemaToTypeRef(catchAll.values, catchAll.context, name, undefined, catchAll.reserved);
  return {
    name: 'additionalProperties',
    type: { kind: 'map', valueType },
    required: false,
    // The one field with this doc text: a reader tells it from a property named `additionalProperties` by it (`isCatchAllField`).
    description: CATCH_ALL_FIELD_DESCRIPTION,
  };
}

/** The values of the catch-all field of a component, as `componentCatchAll` reads them. */
export interface ComponentCatchAll {
  /** The schema of the values, or the combination when two schemas declare values. */
  values: SchemaObject;
  /** The context name of the values: the name that the type builder and the field pass give them. */
  context: string;
  /** The inline names that a union in the values must not take: the names that the properties of the component mint. */
  reserved: ReadonlySet<string>;
  /** Whether the field pass builds the models of the values: `false` for values that it cannot read as written. */
  builds: boolean;
}

/**
 * The values of the catch-all field of the component `schema` (resolved to
 * `name`), or `undefined` when the model of the component has no such
 * field. The model reader (`catchAllFieldOf`) types the values from this
 * answer, and the field pass (`extractComponentFieldModels`) builds their
 * models from it. Thus the two agree on the schema and on each name. An
 * inline object that builds a model (`buildInlineModel`) asks the same
 * question of its schema, under the name of its model
 * (`extractInlineObjectModels`; #918).
 *
 * `catchAllValuesOf` finds the `additionalProperties` declarations of the
 * component and its members. It combines their values as two maps combine
 * theirs (#931).
 *
 * The values are named as the values of a map property are. The context
 * is the name of the field, `additionalProperties`: an inline object in
 * `Palette` is `PaletteAdditionalProperty`. The catch-all is no property,
 * so each property of the component is a sibling (`siblings`), also one
 * that has the name `additionalProperties`.
 *
 * When a sibling mints a name that the values mint, for a different
 * shape, the context steps as that of a map does (`elementContextName`).
 * `Note: { properties: { additional_property: { … } },
 * additionalProperties: { … } }` gives `NoteAdditionalPropertiesValue`. A
 * sibling that is an inline object of the identical shape shares its
 * model. A union in the values does not take a name that a sibling mints
 * (`reservedInlineNames`). With no property, or with values that mint no
 * name, there is nothing to decide.
 *
 * Before #863 no reader went below the values: the model reader gave an
 * inline object its name and stopped. So some values keep the reading
 * that they had. These are values that a reader cannot read as written
 * (`isReadableSchema`: `enum: 'cat'` on a property of the object), and
 * values that are no Schema Object (a list). The model reader types them
 * under `additionalProperties` with no reserved name, and the field pass
 * builds nothing for them (`builds`). A document that parsed thus keeps
 * its parse, and the parser reports the name with no model as before.
 */
export function componentCatchAll(
  name: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  siblings: ReadonlyMap<string, SchemaObject>,
): ComponentCatchAll | undefined {
  const values = catchAllValuesOf(schema, schemas);
  if (values === undefined) return undefined;
  const context = 'additionalProperties';
  const builds = isSchemaObject(values) && isReadableSchema(values);
  if (!builds || siblings.size === 0 || mintedInlineNameEntries(context, values, name).length === 0) {
    return { values, context, reserved: NO_RESERVED, builds };
  }
  return {
    values,
    context: elementContextName(context, 'value', siblings, name, values, true),
    reserved: reservedInlineNames(context, siblings, name, values),
    builds,
  };
}

/**
 * The catch-all values come from each schema that always applies to the
 * model, as the fields do (`readComponentAllOf`). The parser reads the
 * schema itself, each member (`componentAllOfMembers`) and the schema that
 * a `$ref` names. It reads the one non-null variant of a nullable wrapper
 * (`nullableAxisBranch`), but no variant of any other union. It reads each
 * schema once.
 *
 * `combineDeclarations` combines two declarations as it combines the values
 * of two maps (#931). The component's own keyword comes first, then the
 * members in document order. If two values do not conjoin, the first stands.
 * Before #931, only a member that stood for the whole `allOf` could supply
 * the field, so a merge lost it.
 */
export function catchAllValuesOf(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): SchemaObject | undefined {
  const read = new Set<SchemaObject>();
  const counted = new Set<SchemaObject>();
  let values: SchemaObject | undefined;
  const note = (holder: SchemaObject): void => {
    if (!declaresCatchAllValues(holder, schemas)) return;
    const declared = holder.additionalProperties as SchemaObject;
    if (counted.has(declared)) return;
    counted.add(declared);
    values = values === undefined ? declared : combineDeclarations(values, declared);
  };
  const readMember = (member: SchemaObject | undefined): void => {
    if (!isSchemaObject(member) || read.has(member)) return;
    read.add(member);
    note(member);
    if (member.$ref !== undefined) return readMember(schemaRefTarget(member.$ref, schemas));
    if (allOfComposesComponent(member)) return componentAllOfMembers(member).forEach(readMember);
    for (const variants of unionAxesOf(member)) readMember(nullableAxisBranch(member, variants));
  };
  if (!isSchemaObject(schema)) return undefined;
  read.add(schema);
  note(schema);
  for (const member of componentAllOfMembers(schema)) readMember(member);
  return values;
}

/**
 * Whether the `additionalProperties` of `schema` declares the values of a
 * catch-all field: a schema with a keyword, written there or as a `$ref`
 * that leads to one (`namedSchema`). `true`, `{}` and `false` declare
 * none, and neither does a `$ref` that leads to one of them.
 */
export function declaresCatchAllValues(
  schema: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): boolean {
  const named = namedSchema(schema.additionalProperties, schemas);
  return !!named && typeof named === 'object' && Object.keys(named).length > 0;
}

/**
 * Walk through `allOf` wrappers to collect the effective top-level properties
 * of a schema. Stops at `oneOf` / `anyOf` boundaries — those are different
 * variant axes, not part of the same flat object.
 *
 * Used by `detectAllOfVariantDiscriminator` and `deriveDiscriminatedVariantName`
 * so a oneOf variant of the form `{ allOf: [{ properties: { … } }, { oneOf: […] }] }`
 * still surfaces its top-level `properties` (in particular its discriminator
 * `const`) instead of being treated as having none.
 *
 * A `$ref` member of an `allOf` is followed to the component it names when
 * the document's components are handed in (`schemas`), through a chain of
 * aliases (`followMemberRefs`), so a union member's const that its base
 * component pins is seen (#568 review): `Cat: { allOf: [{ $ref: CatBase },
 * { properties: { lives } }] }` pins what `CatBase` pins, and `Puppy: {
 * allOf: [{ $ref: Dog }] }` what `Dog` pins, as the models built for them
 * carry `kind`. A component reached again on one walk is read once, so a
 * cycle (`Loop: { allOf: [{ $ref: Loop }] }`) declares nothing more.
 * Without the map a `$ref` member declares nothing, as the allOf+oneOf
 * readers read a variant's inline members only. A schema that is itself a
 * `$ref` — a component alias (`CatAlias: { $ref: Cat }`), which the model
 * readers read as `allOf: [{ $ref: Cat }]` (#618) — is followed too, one
 * hop at a time, and nothing written beside its `$ref` is read, as beside
 * any `$ref` (#618 review), so a union variant naming the alias pins what
 * `Cat` pins, and `Pet: { oneOf: [{ $ref: CatAlias }, { $ref: Dog }] }`
 * dispatches by `kind` as it does with the `allOf` spelling.
 *
 * A property several members declare keeps its first declaration, unless a
 * later one pins it to one value the earlier left open — a const narrows
 * and never widens — so `Base.kind: { type: 'string' }` under a `$ref`
 * member read before the variant's own `kind: { const: 'cat' }` (`Cat: {
 * allOf: [{ $ref: Base }, { properties: { kind } }] }`) leaves the variant
 * pinned, in either member order, as it was when the `$ref` member was not
 * followed (#590 review). A pin behind a `$ref`, a nullable wrapper or an
 * `allOf` read as one member on the declaration counts
 * (`pinnedDeclarationValue`; #607).
 */
function getEffectiveProperties(
  schema: SchemaObject,
  schemas?: Record<string, SchemaObject>,
): Record<string, SchemaObject> {
  // Collected in a `Map` and returned through `Object.fromEntries`, so a
  // property named `__proto__` is an own entry rather than the prototype.
  const props = new Map<string, SchemaObject>();
  const seen = new Set<SchemaObject>();
  const visit = (s: SchemaObject): void => {
    if (seen.has(s)) return;
    seen.add(s);
    // A `$ref` composes the component it names and nothing beside it
    // (#618): followed one hop at a time, so a chain of aliases is read
    // through, a cycle ends on `seen`, and a `$ref` no component answers
    // declares nothing; what is written beside the `$ref` declares no
    // property, as beside any `$ref` (#618 review).
    if (s.$ref !== undefined) {
      const target = schemaRefTarget(s.$ref, schemas);
      if (target) visit(target);
      return;
    }
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      if (!isDeclaredProperty(v, schemas)) continue;
      const held = props.get(k);
      // A later pin replaces an open declaration; `set` keeps the key's
      // position, so the property order is still the order first declared.
      if (
        held === undefined ||
        (pinnedDeclarationValue(held, schemas) === null && pinnedDeclarationValue(v, schemas) !== null)
      ) {
        props.set(k, v);
      }
    }
    for (const sub of s.allOf ?? []) {
      const member = followMemberRefs(sub, schemas, seen);
      if (member) visit(member);
    }
    // Do NOT walk into oneOf / anyOf — those are alternatives, not
    // simultaneously-present properties.
  };
  visit(schema);
  return Object.fromEntries(props);
}

/**
 * The string const `schema` pins `property` to: in its own `properties`
 * (`getConstPropertyValue`), else through its `allOf` wrappers
 * (`getEffectiveProperties`, a `$ref` member followed to its component when
 * `schemas` is handed in). The declaration found — the own one too — is
 * read as the type builder reads it (`pinnedDeclarationValue`): a `$ref`
 * to a component pinning one value — `kind: { $ref: HamsterKind }` with
 * `HamsterKind: { const: 'hamster' }`, or `{ enum: ['hamster'] }` in OAS
 * 3.0 — or to an alias chain ending in one is followed with the map (#568
 * review), a nullable wrapper and an `allOf` read as one member are read
 * through at every hop (`kind: { allOf: [{ const: 'cat' }] }`; #607), and
 * a chain that repeats pins nothing. Null when the property is undeclared
 * or pins no one string (an enum of several values, a plain `type:
 * string`); a `null` an `enum:` list names beside its one string is not a
 * second value (`writtenPin`; #678).
 */
function getEffectiveConstPropertyValue(
  schema: SchemaObject,
  property: string,
  schemas?: Record<string, SchemaObject>,
): string | null {
  const direct = getConstPropertyValue(schema, property, schemas);
  if (direct !== null) return direct;
  const effective = getEffectiveProperties(schema, schemas)[property];
  return effective ? pinnedDeclarationValue(effective, schemas) : null;
}

/**
 * The one string a property declaration pins, read as the type builder
 * reads the declaration (`schemaToTypeRef`): through every wrapper that
 * reads as what it wraps, at every hop, in the builder's order — a `$ref`
 * to its component, followed when `schemas` is handed in
 * (`schemaRefTarget`; without the map a `$ref` declares nothing beyond
 * what is written beside it, as a `$ref` member of an `allOf` declares
 * nothing without it), where one that names an enum component ends the
 * walk, the reference being typed by the component's name: it pins the
 * enum's one member (`enumComponentPin`); a nullable wrapper of any spelling to its one
 * variant (`unwrapNullableSchema`); an `allOf` read as one member
 * (`allOfReadAsMember`: a lone member, one typing member beside members
 * that only annotate or limit it, or a lone `$ref` member beside such
 * members) to that member — then what it lands on is read by the keyword
 * that types it (`writtenPin`): the string `const` written there, or the
 * one string its `enum:` list holds, a `null` listed beside it set aside,
 * a list beside a `oneOf`/`anyOf` of consts read as the enum the two
 * declare together. The list names `null` to
 * admit it, which the type builder reads as `nullable` around the same
 * literal, so `kind: { type: ['string', 'null'], enum: ['cat', null] }` —
 * OAS 3.0: `{ type: 'string', enum: ['cat', null], nullable: true }` —
 * pins `cat` as `kind: { type: ['string', 'null'], const: 'cat' }` does
 * (#678). So `kind: { allOf: [{ const:
 * 'cat' }] }`, `kind: { allOf: [{ $ref: HamsterKind }], description: 'The
 * kind of pet.' }` with `HamsterKind: { const: 'hamster' }`, and `kind: {
 * $ref: RabbitKind }` with `RabbitKind: { allOf: [{ $ref: RabbitConst }] }`
 * and `RabbitConst: { const: 'rabbit' }` pin `cat`, `hamster` and `rabbit`
 * — the literal each model's `kind` field carries — in OAS 3.0 (`enum:
 * ['cat']`) and 3.1 alike (#607: the bare `$ref` chain alone was followed
 * and what it landed on read as written, so each pinned nothing and the
 * union mapped `{}`). Null for a declaration that pins no one string — a
 * plain type, an enum of several values, an `allOf` of two typing members
 * (`{ allOf: [{ const: 'cat' }, { const: 'dog' }] }`, which the type
 * builder reads as neither, so it pins nothing even when the two agree) —
 * and for a chain that repeats: every schema read is recorded by identity,
 * and a hop that reaches one again pins nothing. The one reading of a
 * pinned value, shared by `getConstPropertyValue` (an inline variant's own
 * property, which the naming reads without the map), by
 * `getEffectiveProperties`, by the request-body fold
 * (`flattenDiscriminatedUnionBody`) and by the const-prefix reservation
 * (`collectOperationConstPrefixes`), so no two sites read a declaration
 * differently.
 */
export function pinnedDeclarationValue(
  declaration: SchemaObject,
  schemas?: Record<string, SchemaObject>,
): string | null {
  return declarationPin(declaration, schemas)?.value ?? null;
}

/**
 * Whether a property declaration admits `null` beside the value it pins, at
 * any hop `pinnedDeclarationValue` reads it through (`declaresNull` at each:
 * a type list naming `null`, OAS 3.0 `nullable: true` beside a `type`, a
 * nullable union wrapper, or an `allOf` read as a member that does; a
 * `nullable: true` beside an `allOf` declares nothing, as the type builder
 * reads it, and nothing beside a `$ref` adds a `null`, since the type
 * builder gives the `$ref` precedence over every sibling — `kind: { $ref:
 * EmailKind, type: ['string', 'null'] }` is the non-null field `EmailKind`
 * types; #607 review round 2; in an OAS 3.1 document a `type` beside the
 * `$ref` that names no `null` takes the `null` of the component away, as
 * beside `allOf: [{ $ref }]`, `referenceSiblingsRejectNull`) — so `kind:
 * { oneOf: [{ const: 'email' }, {
 * type: 'null' }] }`, `kind: { type: ['string', 'null'], const: 'email' }`,
 * `kind: { type: 'string', enum: ['email'], nullable: true }` and a `$ref`
 * to a component written so admit `null` as the field built from them is
 * `nullable<literal>` — or by the list the walk ends on naming `null`
 * beside the value it pins (`writtenPin`), the one spelling that needs
 * no type list, flag or wrapper: `kind: { enum: ['email', null] }` and
 * `kind: { type: 'string', enum: ['email', null] }` are `nullable<literal>`
 * fields too (#678). Only the list on the last hop is read, the one the
 * type builder reads, and by the keyword that types that hop: a list
 * beside an `allOf`, a `$ref` or a nullable `oneOf`/`anyOf` wrapper the
 * walk reads through types nothing, a type list or `nullable: true` is
 * stripped to a copy that keeps the list (`unwrapNullableSchema`), a list
 * beside a `const` is not read, and one that restricts a `oneOf`/`anyOf`
 * of consts admits `null` only with a `null` variant among them, as the
 * enum the two declare does (`{ oneOf: [{ const: 'email' }, { const:
 * 'sms' }], enum: ['email', null] }` is the non-null enum of `email`;
 * Greptile, #686 review) — or with OAS 3.0 `nullable: true` beside the
 * union standing for that variant, which admits `null` whatever the list
 * says (`constUnionAdmitsNull`; #677). A `$ref` that names an enum component admits
 * `null` exactly when the reference is typed `nullable` — the component's
 * own rule (`enumComponentPin`), which is not always the inline one: `kind:
 * { $ref: EmailKind }` with `EmailKind: { enum: ['email'], nullable: true
 * }` is `nullable<EmailKind>`, where the same list and flag written on the
 * property are the plain literal. Read by the request-body fold
 * (`flattenDiscriminatedUnionBody`), so the discriminator it rebuilds from
 * the pinned values admits `null` exactly when a variant's does (#607
 * review: the fold dropped the admission). False for a declaration that
 * pins nothing, a chain that repeats among them. Read off the same walk as
 * the value (`declarationPin`), so the two never read a declaration two
 * ways.
 */
export function pinnedDeclarationAdmitsNull(
  declaration: SchemaObject,
  schemas?: Record<string, SchemaObject>,
): boolean {
  return declarationPin(declaration, schemas)?.admitsNull ?? false;
}

/**
 * The one string a property declaration pins, with whether the declaration
 * admits `null` beside it: the one walk `pinnedDeclarationValue` and
 * `pinnedDeclarationAdmitsNull` both read. From the declaration through
 * each hop's target, every schema read recorded by identity, so a hop that
 * reaches one again ends the walk pinning nothing:
 *
 *   - A `$ref` is followed to the schema it names (`schemaRefTarget`), and
 *     nothing written beside it is read, with one exception: in an OAS 3.1
 *     document a `type` beside it that names no `null` counts no `null`
 *     from there on (`referenceSiblingsRejectNull`), as an `allOf` that
 *     vetoes `null` does. One that names an enum component
 *     ends the walk there (`enumComponentPin`): the type builder types the
 *     reference by the component's name, so the pin and its `null` are the
 *     component's. One no schema answers — or any `$ref` when no component
 *     map is handed in — ends it too, read by what is written beside it
 *     (`writtenPin`).
 *   - A nullable wrapper, or an `allOf` read as one member, is read as what
 *     it wraps (`readAsWrapped`), its own `null` counted (`declaresNull`).
 *     Under an `allOf` that vetoes `null` (`allOfVetoesNull`; #716) no
 *     `null` is counted, whatever the member or the component it names
 *     admits, as the type builder types such an `allOf`.
 *   - Anything else is read as written (`writtenPin`).
 */
function declarationPin(
  declaration: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
): WrittenPin | null {
  const seen = new Set<SchemaObject>();
  let admitsNull = false;
  // Whether an `allOf` above `current` vetoes `null`: what it is read as
  // admits none from there on, whatever it writes.
  let vetoed = false;
  const below = (admits: boolean): boolean => admitsNull || (!vetoed && admits);
  let current = declaration;
  while (!seen.has(current)) {
    seen.add(current);
    let next: SchemaObject | undefined;
    if (current.$ref !== undefined) {
      next = schemaRefTarget(current.$ref, schemas);
      // The keywords beside the `$ref` reject `null` in an OAS 3.1 document, as beside `allOf: [{ $ref }]`.
      if (referenceSiblingsRejectNull(current)) vetoed = true;
      const component =
        next !== undefined && componentKeyOf(current.$ref) !== undefined ? enumComponentPin(next) : undefined;
      if (component !== undefined) {
        return component && { value: component.value, admitsNull: below(component.admitsNull) };
      }
    } else {
      admitsNull = below(declaresNull(current));
      next = readAsWrapped(current);
      // The veto is the bare `allOf`'s, the level a wrapper strips to.
      const bare = next !== undefined && unwrapNullableSchema(current) === current;
      if (bare && allOfVetoesNull(current)) vetoed = true;
    }
    if (next === undefined) {
      const pin = writtenPin(current);
      return pin && { value: pin.value, admitsNull: below(pin.admitsNull) };
    }
    current = next;
  }
  return null;
}

/**
 * What a `$ref` to the component `component` pins when the component is an
 * enum (`enumComponentDeclaration`), read as the reference is typed
 * (`componentTypeRef`: the enum by name, wrapped in `nullable` when the
 * component admits `null`); `undefined` for a component that is no enum,
 * which the walk reads on through. The enum pins its one member when it
 * holds exactly one and that one is a string — the consts of a
 * `oneOf`/`anyOf` an `enum:` list beside them leaves
 * (`constUnionEnumMembers`), else the list's entries with `null` set aside
 * (`nonNullEnumValues`), the members `extractEnum` gives the `Enum` — and
 * admits `null` by the component's rule (`enumComponentAdmitsNull`: the
 * flag, a type list naming `null`, a `null` in the list, or a `null`
 * variant the list does not forbid, on the schema the component declares
 * its members on, unless an `allOf` it is read through vetoes it; #716).
 * So `kind: { $ref: CatKind }` with `CatKind: { enum: ['cat', null] }`
 * pins `cat` and admits `null`, the field `nullable<CatKind>` (#678), and
 * the rule is the component's wherever it differs from the same schema
 * written on the property: `CatKind: { enum: ['cat'], nullable: true }` is
 * a nullable enum component, while `kind: { enum: ['cat'], nullable: true
 * }` is the plain literal (the flag declares nothing there without a
 * `type`). Null for an enum of no member, of several, or of one that is no
 * string.
 */
function enumComponentPin(component: SchemaObject): WrittenPin | null | undefined {
  const declaration = enumComponentDeclaration(component);
  if (declaration === undefined) return undefined;
  const members = constUnionEnumMembers(declaration);
  const listed = Array.isArray(declaration.enum) ? declaration.enum : [];
  const values: readonly unknown[] = members ? members.map((member) => member.value) : nonNullEnumValues(listed);
  const [value] = values;
  if (values.length !== 1 || typeof value !== 'string') return null;
  return { value, admitsNull: enumComponentAdmitsNull(component) };
}

/**
 * The schema a wrapper reads as, by the type builder's rule: a nullable
 * wrapper's one variant (`unwrapNullableSchema`, which also strips a
 * `null` type-list entry or `nullable: true` to a copy), else the member
 * an `allOf` is read as (`allOfReadAsMember`); `undefined` for a schema
 * that wraps nothing, which is then read as written.
 */
function readAsWrapped(schema: SchemaObject): SchemaObject | undefined {
  const bare = unwrapNullableSchema(schema);
  return bare !== schema ? bare : allOfReadAsMember(schema);
}

/**
 * The discriminator one variant axis of a composed component dispatches by,
 * or null for an axis that is flattened instead — the one decision the
 * member reader (`readComponentAllOfMember`), the variant builder
 * (`discriminatedVariantSchemas`) and the inline merge of a reference to
 * the component (`mergeAllOfMembers`, through `componentUnionDispatches`)
 * share, so a variant model is built exactly when the model dispatches to
 * it, and a reference reads the union as the model does.
 *
 * The variants are read as a union's members are (`unionMembers`): a `$ref`
 * variant, bare or wrapping one model reference, is resolved to its
 * component and named by it — its const read from the component, its
 * model the component's own, which the mapping names (`{ cat: 'Cat', dog:
 * 'Dog' }`) and nothing builds again (#398: a `$ref` variant surfaced no
 * const, so `Pet: { allOf: [{ $ref: Base }, { oneOf: [{ $ref: Cat }, {
 * $ref: Dog }] }], discriminator }` was a plain `{ id }`, and `oagen diff`
 * saw no variant added or removed); a `$ref` variant written as a pointer
 * deeper into a component (`$ref: '#/components/schemas/Shelter/properties/
 * dog'`) is resolved to the schema it lands on and named by the model that
 * schema is built as (`ShelterDog`), which nothing builds again either —
 * when the document says the pointer settles to a model
 * (`namesModelAhead`, read ahead since the axis is decided before any
 * model is built), its entry standing as the pointer until the settle
 * writes the model's name; a pointer that settles to anything else names
 * no model, and the union is flattened (#682: every pointer variant was
 * unnamed, so the union was flattened while the same union with a
 * `mapping` naming the pointer dispatched); an inline object variant is named for
 * its const (`deriveDiscriminatedVariantName`, read through its `allOf`
 * wrappers so `{ allOf: [{ properties: { type: { const: 'oauth' } } }, {
 * oneOf: […] }] }` surfaces `type`), or the name its model settled on
 * (`planDispatcherVariants`), the one
 * `extractDiscriminatedAllOfVariantModels` builds it under; a `null`
 * variant is set aside, as an inline union sets it aside.
 *
 * The property is the document's `discriminator.propertyName` when it
 * declares one — on the union's carrier, or on the `allOf` wrapper around
 * it (`explicit`) — else the first property the first variant pins that
 * every variant pins. With a `mapping` written beside the keyword, the
 * mapping is the document's, each target resolved to the model it names
 * (`mappingTargetModelName`), as a named union reads it. Otherwise every
 * variant must pin the property to a distinct string const and name a
 * distinct model — two variants of one name, one named as the component
 * (a const that gives no name, `''` or `'-'`; workos/oagen#430), or two
 * pinning one value make the union no axis — and the mapping pairs each
 * value with its model. A single const-pinned variant dispatches too.
 *
 * `explicit` is the keyword the union is read with (`axisDiscriminatorOf`).
 * One that carries a composed schema's decision (`DecidedDiscriminator`)
 * is read by it: where the keyword dispatches the union it goes with,
 * that union dispatches by it and any other is no axis, with a `mapping`
 * or by its pinned consts alike — the document says which union the
 * component dispatches by, a `Model` carries one `discriminator`, and the
 * union left out is flattened, so its variants' properties are fields of
 * the model (#718: handed a keyword whose `mapping` names another union's
 * variants, the union was a dispatcher by that mapping, its own variants'
 * properties on no model). Where the keyword dispatches no union — it
 * writes no `mapping`, and the variants of the union it goes with do not
 * each pin its property to a value of their own that names a model — it
 * decides nothing, and the union is read with the keyword it was read
 * with before (`otherwise`), so a union that dispatched by its pinned
 * consts beside a keyword that dispatches nothing still does (Greptile on
 * #723: the decision stood whether or not the keyword dispatched, and a
 * `oneOf` pinning `cat`, `cat` and `dog` under `{ propertyName: 'kind' }`
 * kept the `anyOf` of `Cat` and `Dog` beside it from dispatching).
 */
function detectAllOfVariantDiscriminator(
  variants: readonly SchemaObject[],
  fallbackName: string,
  schemas: Record<string, SchemaObject> | undefined,
  explicit?: DiscriminatorKeyword,
): AllOfDiscriminator | null {
  const decision = decisionOf(explicit);
  if (decision !== undefined) {
    // The keyword dispatches the union it goes with: that union by the
    // keyword, any other flattened (#718). It dispatches none: nothing is
    // decided, and this union is read as it was.
    const dispatched = detectAllOfVariantDiscriminator(decision.variants, fallbackName, schemas, decision.keyword);
    if (dispatched === null)
      return detectAllOfVariantDiscriminator(variants, fallbackName, schemas, decision.otherwise);
    return decision.variants === variants ? dispatched : null;
  }
  const members = unionMembers({ oneOf: [...variants] }, NO_INLINE_NAMES, schemas);
  if (members.length === 0) return null;
  const writtenMapping = explicit?.mapping ?? {};
  const written = Object.entries(writtenMapping);
  if (explicit && written.length > 0) {
    const mapping = Object.fromEntries(written.map(([value, target]) => [value, mappingTargetModelName(target)]));
    // An entry written as a pointer is settled to the model the pointed
    // schema is built as (#619); a dispatcher holds no variants for one to
    // follow, so every such entry is settled on its own.
    deferPointerMappingEntries(writtenMapping, members, [], mapping, schemas, mappingTargetModelName);
    return { property: explicit.propertyName, mapping };
  }
  // The tags are read through the component map (#568 review): one a
  // variant inherits through an `allOf` `$ref` member, or declares as a
  // `$ref` to a const schema, pins as one written on the variant does.
  const pinnedBy = (property: string): boolean =>
    members.every((member) => getEffectiveConstPropertyValue(member.resolved, property, schemas) !== null);
  const candidates = explicit
    ? [explicit.propertyName]
    : Object.keys(getEffectiveProperties(members[0]!.resolved, schemas));
  const property = candidates.find(pinnedBy);
  if (property === undefined) return null;

  // Collected in a `Map`, so a value spelled like an inherited property
  // (`constructor`) is an own key of the mapping.
  const mapping = new Map<string, string>();
  // The component's own name is the dispatcher's: a variant named so is as
  // ambiguous as two variants of one name.
  const seenModelNames = new Set<string>([fallbackName]);
  const plan = activeDispatcherVariantPlans.get(variants)?.get(fallbackName);
  for (const member of members) {
    const value = getEffectiveConstPropertyValue(member.resolved, property, schemas);
    if (value === null || mapping.has(value)) return null;
    const reference = member.raw.$ref !== undefined || member.resolved !== member.raw;
    // A reference variant is named by its component, or, written as a
    // pointer deeper into one, by the model the pointer settles to — which
    // the dispatcher, deciding before any model is built, reads ahead from
    // the document (`namesModelAhead`; #682): its entry stands as the
    // pointer until the settle.
    const referenceName = namesModelAhead(member, schemas) ? (member.name ?? member.pointer ?? null) : null;
    const modelName = reference ? referenceName : deriveDiscriminatedVariantName(member.raw, fallbackName, schemas);
    if (modelName === null || seenModelNames.has(modelName)) return null;
    seenModelNames.add(modelName);
    mapping.set(value, reference ? modelName : (plan?.names.get(member.raw) ?? modelName));
  }
  const derived = { property, mapping: Object.fromEntries(mapping) };
  // A pointer variant's entry is settled to the model the pointed schema is
  // built as, as an explicit entry naming the pointer is above (#682).
  deferPointerMappingEntries(
    derivedPointerEntries(members, derived, schemas),
    members,
    [],
    derived.mapping,
    schemas,
    mappingTargetModelName,
  );
  return derived;
}

/**
 * Whether a composed component dispatches one of its unions rather than
 * flattening it (`detectAllOfVariantDiscriminator`), for the inline merge
 * of a reference to it (`mergeAllOfMembers`): a union the component's own
 * model dispatches is the component's to dispatch, and its variants'
 * properties are on neither model; one the model flattens is flattened
 * into the merge too (#429), so the component's model and every merge that
 * names it carry the same fields.
 */
export function componentUnionDispatches(
  variants: readonly SchemaObject[],
  name: string,
  schemas: Record<string, SchemaObject> | undefined,
  explicit?: DiscriminatorKeyword,
): boolean {
  return detectAllOfVariantDiscriminator(variants, name, schemas, explicit) !== null;
}

/**
 * Whether a component written as a bare `$ref` names no component its
 * model could carry: its chain of `$ref`s returns to itself (`Loop: { $ref:
 * Loop }`; `A: { $ref: B }` beside `B: { $ref: A }`), or ends at a `$ref` no
 * component answers — followed through every `$ref` on the chain, whatever
 * is written beside it. Such a component is read as any bare `$ref` alias
 * is (`extractAllOfModel`; #618) and the chain declares nothing, so its
 * model has no fields but what the aliases write beside their `$ref`s;
 * `extractSchemas` reports it once. False for a schema that is no bare
 * `$ref`, and for one whose chain ends at a component.
 */
function bareRefNamesNothing(schema: SchemaObject, schemas: Record<string, SchemaObject> | undefined): boolean {
  if (schema.$ref === undefined) return false;
  const chain = new Set<SchemaObject>([schema]);
  let hop: SchemaObject = schema;
  while (hop.$ref !== undefined) {
    const target = schemaRefTarget(hop.$ref, schemas);
    if (target === undefined || chain.has(target)) return true;
    chain.add(target);
    hop = target;
  }
  return false;
}

/**
 * The component an `allOf` member names, followed through a chain of
 * references (`Hop: { $ref: Alias }`), or the member itself when it is no
 * reference; `undefined` when the chain repeats or reaches a component
 * already read on this walk (`seen`), which then declares nothing more.
 * Every `$ref` on the chain is followed through, whatever is written
 * beside it: nothing but annotations is read beside a `$ref` for the
 * model it names (#618 review), so `B: { $ref: Cat, required: [name] }`
 * under `A: { $ref: B }`
 * is `Cat` at `A` and at `B` alike. The one reference-following every
 * reader of a component's member shares: `readComponentAllOfMember` reads
 * the member it lands on, `memberUnion` finds the union it carries. A
 * `$ref` no component answers ends the chain on the schema that writes
 * it, which the caller sees by its `$ref`.
 */
function followMemberRefs(
  member: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  seen: Set<SchemaObject>,
): SchemaObject | undefined {
  const landing = followMemberRefChain(member, schemas, seen);
  return landing.read ? landing.resolved : undefined;
}

/**
 * Where a member's reference chain lands (`followMemberRefs`), with the key
 * and the own schema of the first component it resolves through — the one
 * whose model carries what the member declares (`memberOrigin`): a bare
 * alias on the way (`Hop: { $ref: Animal }`, `Hop: { $ref: Alias }` over a
 * nullable `Alias`) is read as `allOf: [{ $ref: … }]`, a model of its own
 * (#618), so the member's declarations are its. No key for an inline
 * member, or a chain of pointers into components alone (#539).
 */
interface MemberLanding {
  resolved: SchemaObject;
  key?: string;
  named?: SchemaObject;
  /** Whether the landing is to be read: `false` when the chain reaches a schema already read on this walk (`seen`), or one of its own again, which then declares nothing more — `stoppedAt` names it, so a member that only names the model itself, or an alias of it, is told from one naming a component another member's chain read. */
  read: boolean;
  stoppedAt?: SchemaObject;
}

/** `followMemberRefs` with the landing's component key (`MemberLanding`). */
function followMemberRefChain(
  member: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  seen: Set<SchemaObject>,
): MemberLanding {
  let resolved = member;
  let key: string | undefined;
  let named: SchemaObject | undefined;
  const chain = new Set<SchemaObject>();
  while (resolved.$ref) {
    const target = schemaRefTarget(resolved.$ref, schemas);
    if (!target) break;
    if (key === undefined) {
      key = componentKeyOf(resolved.$ref);
      if (key !== undefined) named = target;
    }
    if (seen.has(target) || chain.has(target)) return { resolved: target, key, named, read: false, stoppedAt: target };
    chain.add(target);
    resolved = target;
  }
  return { resolved, key, named, read: true };
}

/**
 * The schema a member of a component's `allOf` is read through as an
 * inline `allOf` wrapper: the schema the member's chain lands on
 * (`followMemberRefChain`) when its `allOf` composes it
 * (`allOfComposesComponent`) and no component is named on the way — the
 * member is written inline, or is a pointer into a component, which names
 * a schema and no model of its own (#539). `undefined` for any other
 * member: a plain one, read as the properties and unions it writes; a
 * landing not to be read; and a component composed with `allOf` that a
 * `$ref` names, which has a model of its own.
 *
 * Such a wrapper is one the splice leaves closed
 * (`componentAllOfMembers`, `spliceNestedAllOf`): a lone member (`Pet: {
 * allOf: [{ allOf: [{ oneOf: [...] }] }] }`), or one that says more than
 * its members do — `properties`, a `discriminator`, a union or
 * `additionalProperties` beside its `allOf`, a `type` naming `null`. It
 * is read as a component is, through its own members (`readComponentAllOf`,
 * each read the same way, so to any depth), but it is no component: what
 * its members declare is the reading model's own, the fields as they
 * always were and the dispatcher too (workos/oagen#714). The one test of
 * the readers that must agree on it — the member reader, which returns
 * the dispatcher found under the wrapper (`readComponentAllOfMember`), and
 * the variant builder, which finds its axes under it (`memberUnions`) — so
 * a variant model is built exactly when the model dispatches to it; the
 * limits every variant carries are read around the axes the same way
 * (`limitsOutsideAxes`), and the pagination walk counts a wrapper's
 * members as the node's own (`collectObjectProperties`). What such a
 * wrapper is handed, and what a component in its place is not, is one
 * decision too (`handedPastRef`).
 */
function composedInlineMember(landing: MemberLanding): SchemaObject | undefined {
  if (!landing.read || landing.key !== undefined) return undefined;
  return allOfComposesComponent(landing.resolved) ? landing.resolved : undefined;
}

/** One union a component's `allOf` member carries: the member the member reader reads it on (`member`: the one handed in, or, under an inline `allOf` wrapper, the wrapper's own member that carries it), the schema that writes it, its variants, and the `discriminator` it is read with (`axisDiscriminatorOf`) — or, read as written, the one the document writes for it: the carrier's own, else a nullable wrapper's around it, else the one an inline `allOf` wrapper around it writes for its members (`memberUnions`). */
interface MemberUnion {
  member: SchemaObject;
  carrier: SchemaObject;
  variants: SchemaObject[];
  discriminator?: DiscriminatorKeyword;
}

/**
 * The unions a component's `allOf` member carries (`unionAxesOf`), read
 * through every wrapper `readComponentAllOfMember` reads the member through
 * — a chain of references (`followMemberRefs`), then, per keyword, a
 * nullable union wrapper (`nullableAxisBranch`) to its one non-null
 * variant, the two alternating — in the order the member reader reads
 * them: an axis that is no wrapper as it stands, a nullable axis as the
 * unions its one variant carries, each with the `discriminator` declared
 * for it on the way (the carrier's own, else the wrapper's around it, as
 * the member reader hands a wrapper's down; #398 review round 6: a mapping
 * on the wrapper was forgotten, and the builder flattened what the reader
 * dispatched) — the keyword the union is read with (`axisDiscriminatorOf`,
 * handed `wrapper`: the decision of the composition the member sits in,
 * else the carrier's own, which goes with one of the two unions a carrier
 * writes together, else `wrapper` as written), or, `asWritten`, the
 * keyword the document writes for it before anything is decided
 * (`writtenDiscriminatorOf`, else the nullable wrapper's around it), which
 * is what the decision itself reads (`discriminatedUnion`). None for a
 * member that carries none, or a member that names a component whose
 * `allOf` composes it (`allOfComposesComponent`: read as a component
 * composed with `allOf`, whose axes are its own model's, never this one's
 * — a union beside an `allOf` that only annotates or limits the member is
 * an axis, as the member reader reads it, #613, and so is each of a
 * `oneOf` and an `anyOf` written together beside one, #680). An inline
 * `allOf` wrapper (`composedInlineMember`) carries the unions its own
 * members carry, each read the same way and listed under the wrapper's
 * member that carries it (`MemberUnion.member`), with the keyword the
 * wrapper hands its members (`wrapperDiscriminatorWithin`: the decision
 * handed down to it, else its own, else the one handed down as written)
 * or, `asWritten`, the one it writes for them, else the one written around
 * it — so the unions under a wrapper are among those the composition
 * around it decides its keyword over (workos/oagen#714: none was found
 * under a wrapper, so `Pet: { allOf: [{ allOf: [{ oneOf: [cat, dog] }] }]
 * }` built neither `PetCat` nor `PetDog`); a wrapper met again on the walk
 * carries nothing more.
 * The one way the variant builder
 * (`extractDiscriminatedAllOfVariantModels`) finds a variant axis, so a
 * union the member reader detects as a dispatcher is the union whose
 * variant models are built, whichever wrapper it sits under
 * (workos/oagen#308 merge review: a dispatcher detected through `{ oneOf:
 * [{ oneOf: [A, B] }, { type: 'null' }] }` mapped its tags to models
 * nothing built, since the builder looked at each direct member's union
 * only) and whatever is written beside it (#398 review round 2: a member
 * `{ oneOf: [{ a }, { type: 'null' }], anyOf: [cat, dog] }` was collapsed
 * to `{ a }` for the whole member once the reader decided its wrappers
 * per keyword, so `Pet` mapped `cat` and `dog` to `PetCat` and `PetDog`
 * and neither was built).
 */
function memberUnions(
  member: SchemaObject,
  schemas: Record<string, SchemaObject> | undefined,
  seen = new Set<SchemaObject>(),
  wrapper?: DiscriminatorKeyword,
  asWritten = false,
  reader: SchemaObject = member,
): MemberUnion[] {
  const landing = followMemberRefChain(member, schemas, seen);
  if (!landing.read) return [];
  const carrier = landing.resolved;
  // A carrier whose `allOf` composes it is read as a component
  // (`readComponentAllOfMember`, by the same predicate), never as a variant
  // axis; a union beside an `allOf` that only annotates it is the axis it
  // is written alone (#613), and two unions are the two axes (#680). A
  // component's axes are its own model's; an inline wrapper's members are
  // this model's, and their unions with them (`composedInlineMember`).
  // What the carrier is handed, by the member reader's rule (`handedPastRef`).
  wrapper = handedPastRef(wrapper, carrier, landing.key !== undefined);
  if (allOfComposesComponent(carrier)) {
    if (composedInlineMember(landing) === undefined || seen.has(carrier)) return [];
    seen.add(carrier);
    const discriminator = asWritten
      ? (writtenWrapperDiscriminatorOf(carrier) ?? wrapper)
      : wrapperDiscriminatorWithin(carrier, wrapper, schemas);
    return componentAllOfMembers(carrier).flatMap((inner) =>
      memberUnions(inner, schemas, seen, discriminator, asWritten),
    );
  }
  const axes = unionAxesOf(carrier);
  const branches = axes.map((variants) => nullableAxisBranch(carrier, variants));
  // The wrapper is recorded as read, as the member reader records it, so a
  // component that wraps a reference to itself ends here.
  if (branches.some((branch) => branch !== undefined)) {
    if (seen.has(carrier)) return [];
    seen.add(carrier);
  }
  const unions: MemberUnion[] = [];
  for (const [index, variants] of axes.entries()) {
    const branch = branches[index];
    const discriminator = asWritten
      ? (writtenDiscriminatorOf(carrier, variants) ?? wrapper)
      : axisDiscriminatorOf(carrier, variants, wrapper, schemas);
    if (branch) unions.push(...memberUnions(branch, schemas, seen, discriminator, asWritten, reader));
    else unions.push({ member: reader, carrier, variants, discriminator });
  }
  return unions;
}

/**
 * The variant models of a discriminated allOf + oneOf/anyOf component: each
 * object variant's rebuilt schema (`discriminatedVariantSchemas`) extracted
 * with everything nested under it (`extractInlineModelDeep`) under the name
 * the variant settled on (`planDispatcherVariants`), the one the
 * dispatcher's mapping names. A model another entry builds for the
 * identical shape is that entry's to build, so it is left out here.
 */
function extractDiscriminatedAllOfVariantModels(
  schema: SchemaObject,
  fallbackName: string,
  schemas?: Record<string, SchemaObject>,
): Model[] {
  const models: Model[] = [];
  const seenNames = new Set<string>();
  for (const { variants, rebuilt } of discriminatedVariantSchemas(schema, fallbackName, schemas)) {
    const plan = activeDispatcherVariantPlans.get(variants)?.get(fallbackName);
    for (const { variant, merged } of rebuilt) {
      const variantName = plan?.names.get(variant) ?? deriveDiscriminatedVariantName(variant, fallbackName, schemas);
      for (const model of extractInlineModelDeep(variantName, merged, schemas)) {
        if (seenNames.has(model.name) || plan?.shared.has(model.name)) continue;
        seenNames.add(model.name);
        models.push(model);
      }
    }
  }
  return models;
}

/**
 * The limits a member of a discriminated component's `allOf` puts on every
 * variant (`discriminatedVariantSchemas`): everything it writes except the
 * branches of an axis (`axes`, the variant lists the component dispatches),
 * read along the way the member reader reads the member to its axis.
 *
 *   - A member with no axis under it (`memberUnions`) binds every variant
 *     by all it writes, read through its `allOf` members
 *     (`extractConstraints`).
 *   - The member that carries an axis binds them by the keywords of its own
 *     level, an `allOf` member that only annotates or limits it included
 *     (`annotatingAllOfMembers`; #613 review: `{ allOf: [{ maxProperties: 3
 *     }], oneOf: [cat, dog] }` as a member built `HolderCat` and
 *     `HolderDog` without the limit, where `{ maxProperties: 3, oneOf:
 *     [...] }` carried it onto both).
 *   - A nullable wrapper it writes is its one variant, read as one more
 *     member (`nullableAxisBranch`, as the member reader reads it): beside
 *     an object member an instance is never `null`, so what that variant
 *     writes binds every variant too, the axis under it or beside it — `{
 *     oneOf: [{ maxProperties: 3, allOf: [{ oneOf: [cat, dog] }] }, { type:
 *     'null' }] }` limits `PetCat` and `PetDog` to 3, as the model is
 *     (Greptile on #725: the wrapper was the member that carries the axis,
 *     read by its own level alone, so the limit reached the model and no
 *     variant, and the variants of another union beside it lost the limit
 *     they had while no axis was found under the wrapper).
 *   - An `allOf` wrapper written as the member, with an axis under it
 *     (`composedInlineMember`; #714), binds them by its own keywords and by
 *     each of its own members', read the same way, so `{ maxProperties: 5,
 *     properties: { extra }, allOf: [{ maxProperties: 3, oneOf: [cat, dog]
 *     }] }` limits both variants to 3 as the wrapper's parts written as
 *     members do.
 *
 * A `$ref` — a member, or a nullable wrapper's one variant — contributes
 * the keywords written beside the reference only, as everywhere: the
 * schema it names keeps its own limits, a wrapper a pointer lands on
 * included. `walking` ends a wrapper that holds itself.
 */
function limitsOutsideAxes(
  member: SchemaObject,
  axes: ReadonlySet<readonly SchemaObject[]>,
  schemas: Record<string, SchemaObject> | undefined,
  walking = new Set<SchemaObject>(),
): Constraints | undefined {
  if (!memberUnions(member, schemas).some(({ variants }) => axes.has(variants))) return extractConstraints(member);
  const ownLevel = [member, ...annotatingAllOfMembers(member)].reduce<Constraints | undefined>(
    (limits, level) => combineConstraints(limits, ownConstraints(level)),
    undefined,
  );
  if (member.$ref !== undefined || walking.has(member)) return ownLevel;
  walking.add(member);
  const outside = (inner: SchemaObject): Constraints | undefined => limitsOutsideAxes(inner, axes, schemas, walking);
  if (allOfComposesComponent(member)) {
    return componentAllOfMembers(member).reduce(
      (limits, inner) => combineConstraints(limits, outside(inner)),
      ownConstraints(member),
    );
  }
  return unionAxesOf(member).reduce((limits, variants) => {
    const branch = nullableAxisBranch(member, variants);
    return branch ? combineConstraints(limits, outside(branch)) : limits;
  }, ownLevel);
}

/** A discriminated component's variant axis: its union's variants, and each object variant with the schema its model is built from. */
interface DiscriminatedAxis {
  variants: readonly SchemaObject[];
  rebuilt: Array<{ variant: SchemaObject; merged: SchemaObject }>;
}

/**
 * Every variant axis of a discriminated allOf + oneOf/anyOf component, each
 * object variant rebuilt as the complete object its model is built from: the
 * base every variant carries, then the variant's own declarations. Nothing
 * for a component no union of which dispatches.
 */
function discriminatedVariantSchemas(
  schema: SchemaObject,
  fallbackName: string,
  schemas?: Record<string, SchemaObject>,
): DiscriminatedAxis[] {
  const axesFound: DiscriminatedAxis[] = [];

  // Collect base-object properties + required from the allOf wrapper so each
  // variant can be emitted as a complete, self-contained type. Schemas like
  // `EventSchema` repeat the base fields inside every variant in the spec
  // (so this merge is a no-op there), but `ConnectApplication`'s OAuth /
  // M2M variants don't — without this, dispatcher consumers would get a
  // variant that's missing the shared `id` / `name` / `object` etc.
  // The base: every declaration the members other than the variant axis
  // make, read exactly as `extractAllOfModel` reads them
  // (`readComponentAllOfMember`, with the component's own `properties` and
  // `required` first — `componentAllOfMembers` — so what the component
  // declares beside its `allOf` is a base field every variant carries, as a
  // member's is) and resolved by the same precedence: the first
  // always-applying declaration; a declaration a nested union's branch makes
  // is a fallback the base carries as optional. Names are matched by own
  // name (`Map`, `Object.fromEntries`), so a base property named
  // `constructor`, `toString` or `__proto__` reaches every variant.
  const members = componentAllOfMembers(schema);
  const wrapperDiscriminator = wrapperDiscriminatorOf(schema, schemas);
  // The variant axis: a member carrying a `oneOf`/`anyOf` — read through a
  // reference chain and a nullable wrapper exactly as `readComponentAllOfMember`
  // reads it (`memberUnions`) — whose variants pin one property to distinct
  // consts, or that the document declares a `discriminator` for — the
  // reading `extractAllOfModel` makes of it
  // (`detectAllOfVariantDiscriminator`) — so a variant model exists exactly
  // when the component's model dispatches to it; the first such union of a
  // member, as the member reader keeps the first — of each member the
  // reader reads one on, so under an inline `allOf` wrapper each of the
  // wrapper's own members has its own (`MemberUnion.member`; #714), as each
  // direct member does. A union that is not an
  // axis is flattened into the model and builds no variant model here
  // (workos/oagen#359 review: it did, and a model nested under such a
  // variant took the name of the flattened field's own model).
  const axes: SchemaObject[][] = [];
  // Each member once, a schema object the `allOf` lists twice included.
  for (const m of new Set(members)) {
    const dispatching = new Set<SchemaObject>();
    for (const { member, variants, discriminator } of memberUnions(m, schemas, new Set(), wrapperDiscriminator)) {
      if (dispatching.has(member)) continue;
      if (detectAllOfVariantDiscriminator(variants, fallbackName, schemas, discriminator) === null) continue;
      dispatching.add(member);
      axes.push(variants);
    }
  }
  if (axes.length === 0) return axesFound;
  const skipAxes: ReadonlySet<readonly SchemaObject[]> = new Set(axes);
  const reading = newComponentReading();
  reading.seen.add(schema);
  reading.root = schema;
  // Shared limits every variant instance must satisfy under allOf semantics:
  // the outer wrapper's own keywords, each base member's (through its allOf
  // wrappers), and any written beside the `oneOf` itself — everything except
  // the branches (`limitsOutsideAxes`). They ride along with the base
  // properties and are conjoined with each variant's own below, so on a
  // shared keyword the stricter bound wins.
  let baseConstraints = ownConstraints(schema);
  for (const subSchema of members) {
    // Every member is read as the model reads it, without the axes: a
    // member that carries one for its own `properties` and `required`,
    // base fields every variant carries; any other, a union that is not an
    // axis included, with its variants' properties as branch-only fallbacks.
    readComponentAllOfMember(fallbackName, subSchema, schemas, reading, { skipAxes, wrapperDiscriminator });
    baseConstraints = combineConstraints(baseConstraints, limitsOutsideAxes(subSchema, skipAxes, schemas));
  }
  // The component's own `required` naming an inherited property only, as
  // `readComponentAllOf` reads it for the dispatcher model.
  for (const r of ownRequired(schema)) reading.required.add(r);
  const baseRequired = reading.required;
  const baseProperties: Record<string, SchemaObject> = Object.fromEntries(
    [...reading.ledger.values()].map((entry) => [entry.name, declaredComponentProperty(entry)]),
  );

  for (const variants of axes) {
    const rebuilt: DiscriminatedAxis['rebuilt'] = [];
    for (const variant of variants) {
      // Flatten any allOf wrapper on the variant (e.g. `ConnectApplication`'s
      // OAuth branch is `allOf: [{ properties: {…} }, { oneOf: [first-party
      // sub-variants] }]`). The flattened object has merged properties and
      // an inlined sub-variant `oneOf` so `extractInlineModelDeep` can pull
      // out a complete variant model.
      const flat = flattenVariantForExtraction(variant);
      if (!flat.properties || (flat.type !== undefined && flat.type !== 'object')) continue;

      // Merge base fields into the variant. Variant-specific properties win
      // on name collisions because the spec may pin a base field to a more
      // specific shape inside a variant. Built through a `Map`, so a property
      // named `__proto__` is set rather than taken for the prototype.
      const mergedProperties = new Map<string, SchemaObject>(Object.entries(baseProperties));
      for (const [k, v] of Object.entries(flat.properties)) {
        if (isDeclaredProperty(v, schemas)) mergedProperties.set(k, v);
      }
      const mergedRequired = new Set<string>([...baseRequired, ...(flat.required ?? [])]);
      // The variant's own keywords (read through its allOf wrappers, like its
      // properties) conjoined with the base members'. They are already in the
      // 3.1 shape, so spreading them into the rebuilt schema lets
      // extractInlineModelDeep's constraintsEntry read them back unchanged.
      const merged: SchemaObject = {
        type: 'object',
        properties: Object.fromEntries(mergedProperties),
        required: [...mergedRequired],
        // The variant's own flag only: the union's wrapper deprecates the
        // dispatcher model, not the variants it dispatches to.
        ...deprecatedEntry(variant),
        ...combinedKeywords(baseConstraints, extractConstraints(variant)),
        // The variant's own link rides along like its keywords, so the model
        // built from the rebuilt schema carries it; so do its own extensions.
        ...externalDocsEntry(variant.externalDocs),
        ...extensionsOf(variant, SCHEMA_CONSUMED_EXTENSIONS),
      };
      rebuilt.push({ variant, merged });
    }
    axesFound.push({ variants, rebuilt });
  }

  return axesFound;
}

/**
 * The name of every discriminated allOf + oneOf/anyOf component's variant
 * models, decided once per document, the components in document order, so
 * no variant folds onto a model of another shape (workos/oagen#430 review:
 * `CatEvent`'s `cat` variant, `CatEventCat`, was dropped for a component
 * `CatEventCat` with more fields, and the dispatcher mapped `cat` to that
 * component). A variant takes the name its const derives
 * (`deriveDiscriminatedVariantName`) unless a name its tree mints there —
 * the variant's model or one nested under it (`extractInlineModelDeep`,
 * rehearsed) — is held with another shape: by another entry
 * (`componentMints`: its model, enum or array, its named-union variants, the
 * objects and enums its fields mint), by a variant an earlier dispatcher or
 * an earlier variant of the union settled on, or, whatever its shape, by the
 * component itself or the union's other variants. It then steps by number
 * (`CatEventCat2`, `CatEventCat3`, …), the number spelled as `numberedName`
 * spells every numbered name, behind `No` after a digit (`PetEvent`'s
 * `pet.v2` beside a component `PetV2` of another shape is `PetV2No2`, then
 * `PetV2No3`, never `PetV22`, which reads as version 22; #602), everything
 * nested under it moving with it (`CatEventCat2Owner`, `PetV2No2Owner`) and
 * the mapping naming it there. A holder of the identical shape is shared. A
 * component's model stands for the variant's, which is not built, so the
 * component keeps its own documentation; any other holder's copy is built
 * as before and folds onto the other (`keepLarger`,
 * `settleFieldInlineModels`), so the mapping never names a model a later
 * pass may rename through another site, such as a field's object. A name
 * that does not start with the variant's (a nested variant's title) does
 * not move with it and is left to the rules that name it.
 */
function planDispatcherVariants(
  schemas: Record<string, SchemaObject>,
): Map<readonly SchemaObject[], Map<string, DispatcherUnionPlan>> {
  const plans = new Map<readonly SchemaObject[], Map<string, DispatcherUnionPlan>>();
  const dispatchers = Object.entries(schemas).flatMap(([key, schema]) => {
    if (isEnumComponentSchema(schema) || isArrayComponentEntry(schema, schemas)) return [];
    const name = resolveSchemaName(key);
    const axes = discriminatedVariantSchemas(schema, name, schemas);
    return axes.length > 0 ? [{ key, name, axes }] : [];
  });
  if (dispatchers.length === 0) return plans;
  const components = componentModelNames();
  const minted = new Map(
    Object.entries(schemas).map(([key, schema]) => [key, componentMints(key, schema, schemas, false)] as const),
  );
  // Every name a variant tree settled on, with its shape, for the dispatchers after it.
  const settled = new Map<string, string[]>();
  for (const { key, name, axes } of dispatchers) {
    const held = new Map<string, string[]>();
    const hold = (holder: string, shape: string): void => {
      held.set(holder, [...(held.get(holder) ?? []), shape]);
    };
    for (const [other, names] of minted) {
      if (other !== key) for (const [holder, shapes] of names) for (const shape of shapes) hold(holder, shape);
    }
    for (const [holder, shapes] of settled) for (const shape of shapes) hold(holder, shape);
    for (const { variants, rebuilt } of axes) {
      const taken = new Set([
        name,
        ...variants.map((variant) => deriveDiscriminatedVariantName(variant, name, schemas)),
      ]);
      const plan: DispatcherUnionPlan = { names: new Map(), shared: new Set() };
      for (const { variant, merged } of rebuilt) {
        const own = deriveDiscriminatedVariantName(variant, name, schemas);
        taken.delete(own);
        const { variantName, tree } = firstFreeVariantName(own, merged, schemas, taken, held);
        plan.names.set(variant, variantName);
        taken.add(variantName);
        for (const model of tree) {
          if (!model.name.startsWith(variantName)) continue;
          if (held.has(model.name)) {
            if (components.has(model.name)) plan.shared.add(model.name);
            continue;
          }
          const shape = modelShapeKey(model);
          hold(model.name, shape);
          settled.set(model.name, [shape]);
        }
      }
      plans.set(variants, new Map([...(plans.get(variants) ?? []), [name, plan]]));
    }
  }
  return plans;
}

/**
 * The first of `base`, then `base` numbered 2, 3, … as `numberedName`
 * spells every numbered model and enum name — bare after a letter
 * (`CatEventCat2`), behind `No` after a digit (`PetV2No2`, never `PetV22`,
 * which reads as version 22; #602) — under which a variant's tree — its
 * rebuilt schema `merged`, extracted with everything nested under it —
 * mints no name starting with the candidate that is `taken`, or `held`
 * with a shape other than the one it mints; with that tree. It ends: each
 * candidate's names start with the candidate, and a held or taken name
 * starts with finitely many of them.
 */
function firstFreeVariantName(
  base: string,
  merged: SchemaObject,
  schemas: Record<string, SchemaObject>,
  taken: ReadonlySet<string>,
  held: ReadonlyMap<string, readonly string[]>,
): { variantName: string; tree: Model[] } {
  for (let n = 1; ; n++) {
    const variantName = n === 1 ? base : numberedName(base, n);
    if (taken.has(variantName)) continue;
    const tree = rehearse(() => extractInlineModelDeep(variantName, merged, schemas));
    const free = tree.every(
      (model) =>
        !model.name.startsWith(variantName) ||
        (!taken.has(model.name) && (held.get(model.name) ?? []).every((shape) => shape === modelShapeKey(model))),
    );
    if (free) return { variantName, tree };
  }
}

/**
 * Flatten a oneOf variant schema into a single object-shaped schema for
 * variant-model extraction, and for a union no discriminator dispatches,
 * whose variants a component's model flattens in
 * (`readComponentAllOfMember`), so a variant declares the same properties
 * either way. Recursively merges `allOf` members and folds
 * any nested `oneOf` into an inline-oneOf field group whose properties are
 * the union across sub-branches (required only when present in every
 * sub-branch). Returns the schema unchanged when no flattening is needed.
 */
function flattenVariantForExtraction(variant: SchemaObject): SchemaObject {
  if (!variant.allOf) return variant;

  // A `Map`, returned through `Object.fromEntries`, so a property named
  // `__proto__` is kept as an own entry.
  const mergedProperties = new Map<string, SchemaObject>();
  const mergedRequired = new Set<string>();
  const nestedOneOfs: SchemaObject[][] = [];

  const collect = (s: SchemaObject): void => {
    if (s.properties) {
      for (const [k, v] of Object.entries(s.properties)) {
        if (!mergedProperties.has(k) && isDeclaredProperty(v)) mergedProperties.set(k, v);
      }
    }
    if (s.required) {
      for (const r of s.required) mergedRequired.add(r);
    }
    if (s.allOf) {
      for (const sub of s.allOf) collect(sub);
    }
    nestedOneOfs.push(...unionAxesOf(s));
  };
  collect(variant);

  // Fold each nested oneOf into the merged shape: any field appearing in any
  // sub-branch is included as optional (or required iff present-and-required
  // in every sub-branch). Conflicting literal types widen to their primitive
  // base. This handles the `is_first_party: true | false` widening on the
  // OAuth variant's first-party sub-oneOf.
  for (const branches of nestedOneOfs) {
    const flatBranches = branches.map(flattenVariantForExtraction);
    const branchKeys = new Set<string>();
    for (const b of flatBranches) {
      for (const k of Object.keys(b.properties ?? {})) branchKeys.add(k);
    }
    for (const key of branchKeys) {
      const schemas: SchemaObject[] = [];
      for (const b of flatBranches) {
        const s = b.properties?.[key];
        if (isDeclaredProperty(s)) schemas.push(s);
      }
      const merged = mergeBranchPropertySchemas(schemas);
      if (!mergedProperties.has(key)) mergedProperties.set(key, merged);
      const inAllBranches = flatBranches.every((b) => b.properties !== undefined && Object.hasOwn(b.properties, key));
      const requiredInAll = inAllBranches && flatBranches.every((b) => (b.required ?? []).includes(key));
      if (requiredInAll) mergedRequired.add(key);
    }
  }

  return {
    type: 'object',
    properties: Object.fromEntries(mergedProperties),
    required: [...mergedRequired],
  };
}

/**
 * Merge same-named property schemas from across sub-variants. If every
 * occurrence is a boolean const, widen to plain boolean; if every occurrence
 * is a distinct string const, widen to plain string. Otherwise return the
 * first occurrence — emitters that build their own widened types (e.g. the
 * Node discriminated-models module) re-derive from the raw spec. Whichever
 * way, the result carries exactly the extensions every occurrence agrees on
 * (`agreedExtensions`, the one rule for a property several declarations
 * give; workos/oagen#369 review: a widened field kept `type` and
 * `description` alone, so a shared `x-since` was lost, and the first
 * occurrence was returned with its own keys, disputed or not).
 */
function mergeBranchPropertySchemas(schemas: SchemaObject[]): SchemaObject {
  if (schemas.length === 0) return {};
  if (schemas.length === 1) return schemas[0];
  const extensions = agreedExtensions(schemas);

  const allBoolConst = schemas.every((s) => s.type === 'boolean' && typeof s.const === 'boolean');
  if (allBoolConst) {
    return { type: 'boolean', description: schemas[0].description, ...extensions };
  }
  const allStringConst = schemas.every((s) => s.type === 'string' && typeof s.const === 'string');
  if (allStringConst) {
    const values = schemas.map((s) => s.const as string);
    if (new Set(values).size === 1) return withAgreedExtensions(schemas[0], extensions);
    return { type: 'string', description: schemas[0].description, ...extensions };
  }
  return withAgreedExtensions(schemas[0], extensions);
}

/**
 * The name an inline variant of a composed component's union settles on
 * from the const it pins — `<component><Const>` — or `fallbackName` when
 * it pins none. The const is read through the variant's `allOf` wrappers
 * and, with the component map (`schemas`), through a `$ref` member among
 * them and a `$ref` to a const schema, as the dispatcher detection reads
 * it (`detectAllOfVariantDiscriminator`, `getEffectiveProperties`), so a
 * variant named by an inherited tag dispatches as one tagged directly does
 * (#398 review round 3) — and the declaration found is read as the
 * detection reads it (`pinnedDeclarationValue`), through a nullable
 * wrapper and an `allOf` read as one member, so a variant pinning `kind:
 * { allOf: [{ const: 'cat' }] }` is `<component>Cat` as one pinning `kind:
 * { const: 'cat' }` is (#607: the declaration was read as written, so the
 * variant was named as the component, and the detection — which had read
 * the value through the wrapper — rejected the clash and flattened the
 * union). Every reader of a variant's name hands the map in, so detection,
 * the variant plan and the builder settle on one name.
 */
function deriveDiscriminatedVariantName(
  schema: SchemaObject,
  fallbackName: string,
  schemas?: Record<string, SchemaObject>,
): string {
  // Walk through allOf wrappers so a variant of the form
  // `{ allOf: [{ properties: { type: const: 'oauth' } }, { oneOf: […] }] }`
  // still surfaces its discriminator const value for naming.
  const effective = getEffectiveProperties(schema, schemas);
  if (Object.keys(effective).length === 0) return fallbackName;

  const pickConst = (name: string): string | null => {
    const field = effective[name];
    return field ? pinnedDeclarationValue(field, schemas) : null;
  };

  let constValue: string | null = null;
  for (const preferred of ['event', 'type', 'object']) {
    constValue = pickConst(preferred);
    if (constValue) break;
  }
  if (constValue === null) {
    for (const name of Object.keys(effective)) {
      constValue = pickConst(name);
      if (constValue) break;
    }
  }
  if (constValue === null) return fallbackName;

  const pascal = toPascalCase(constValue);
  if (!pascal) return fallbackName;

  // A single-word const like `oauth` or `m2m` is too generic to stand alone
  // as a top-level model name — it would collide with unrelated schemas. Pair
  // it with the parent name so the variant resolves to e.g. `ConnectApplicationOAuth`
  // / `ConnectApplicationM2M`. Multi-word consts like `action.authentication.denied`
  // are already specific enough on their own, matching the established
  // EventSchema variant naming. Either way a const never names the variant as
  // the parent itself, whose name is the dispatcher's: `CatEvent`'s `cat` is
  // `CatEventCat` as `PetEvent`'s is `PetEventCat`, and `Cat`'s is `CatCat`
  // (workos/oagen#430).
  const wordCount = splitWords(constValue).length;
  if (pascal === fallbackName) return `${fallbackName}${pascal}`;
  if (wordCount >= 2) return pascal;
  if (pascal.endsWith(fallbackName)) return pascal;
  return `${fallbackName}${pascal}`;
}

/**
 * The model for a discriminated variant's rebuilt object schema, and every
 * inline model its fields reference: the variant's own model
 * (`buildInlineModel`, its properties typed under `name`) followed by
 * whatever its properties mint, extracted by the field extractor
 * (`extractInlineModelsFromProperties`) under `name` as parent — so a
 * nested object, typed or not, nullable or not; array items and map values
 * of any shape (an inline object, an `allOf` merge, a union); every
 * `oneOf`/`anyOf` variant and its members; an `allOf` field read as
 * `readInlineAllOf` reads it; an inline enum — is materialized under exactly
 * the name `buildFieldFromSchema` typed it with, since the extractor and the
 * type builder name by the same rules. A variant's fields are built here
 * the one way every inline object's are, so typing and extraction cannot
 * disagree for any shape under a discriminated variant.
 */
function extractInlineModelDeep(name: string, schema: SchemaObject, schemas?: Record<string, SchemaObject>): Model[] {
  const nestedModels: Model[] = [];
  extractInlineObjectModels(name, schema, nestedModels, schemas);
  return [buildInlineModel(name, schema, schemas), ...nestedModels];
}

/**
 * `elementContextName` for an optional context: with no field name there is
 * nothing to decide, and the items / values keep an undefined context.
 */
function elementContext(
  contextName: string | undefined,
  kind: 'item' | 'value',
  siblingProperties: ReadonlyMap<string, SchemaObject> | undefined,
  parentModelName: string | undefined,
  elementSchema: SchemaObject,
): string | undefined {
  return contextName === undefined
    ? undefined
    : elementContextName(contextName, kind, siblingProperties, parentModelName, elementSchema);
}

/**
 * Every `ModelRef` built from a `$ref` — an explicit reference to a component
 * schema, as opposed to one minted for an inline object. The two kinds carry
 * the same `{ kind: 'model', name }` shape, so the identity is kept here: a
 * pass that renames an inline model repoints the references minted for it and
 * must leave an explicit reference to a same-named component as written
 * (`isComponentModelRef`). The set is keyed by object identity and every
 * pass between building and emitting mutates refs in place, so it holds.
 */
const componentModelRefs = new WeakSet<ModelRef>();

/** Whether `ref` was built from a `$ref` to a component schema rather than minted for an inline object. */
export function isComponentModelRef(ref: ModelRef): boolean {
  return componentModelRefs.has(ref);
}

/** Record `ref` as built from a `$ref` to a component: for a copy of a marked reference (`cloneTypeRef`), which a structural clone would leave unmarked. */
export function markComponentModelRef(ref: ModelRef): void {
  componentModelRefs.add(ref);
}

/**
 * The type a `$ref` to the `components/schemas` entry under `key` resolves
 * to, as every site that names the component with a bare `$ref` is typed:
 * a top-level component schema needs to preserve whether the target is a
 * model or an enum, because emitters route imports differently for the two
 * kinds (e.g. com.example.models.X vs com.example.types.X). The set of enum
 * keys is precomputed by extractSchemas() in a first pass so it's
 * available even when called recursively for nested $refs. Read by
 * `schemaToTypeRef` for the `$ref` itself and by `resolveSchemaPointers`
 * for the component a pointer enters (#539).
 *
 * What the component is, and whether it admits `null`, is read by `key`
 * for every kind — an array, a primitive, an alias of an enum, an enum, a
 * model — and never by the name the key resolves to, which two keys can
 * share (`cleanSchemaName` singularizes the leading word, so `Size` and
 * `Sizes` are both `Size`; `Note` and `note` are both `Note`). Only the
 * reference's `name` is the resolved one. #668: an enum and its nullability
 * were read by that name, so with `Size: { type: ['string', 'null'], enum:
 * ['small', 'large', null] }` beside `Sizes: { type: 'string', enum:
 * ['small', 'large'] }` a `$ref` to `Sizes` was `nullable<Size>`, and with
 * `Size: { type: 'object', properties }` a `$ref` to `Size` was the enum
 * `Sizes` declares and nothing referenced the model. A `$ref` to `Sizes` is
 * now the bare enum `Size`, and a `$ref` to the object `Size` the model
 * `Size`. Two enum components of one name are one `Enum`
 * (`foldEnumComponents`); a model and an enum of one name are both kept,
 * and reported (`extractSchemas`).
 *
 * Every kind of component carries its own nullability through the
 * reference, so the two spellings of one schema — written inline, or
 * extracted into a component and named by a `$ref` — are typed alike. An
 * array or primitive component is typed from its schema, wrapper included.
 * An enum, a named union or an object component that admits `null` — an
 * OAS 3.1 `type` list naming `'null'`, OAS 3.0 `nullable: true`, a nullable
 * `oneOf`/`anyOf` wrapper, a single-member `allOf` around one of these —
 * is wrapped in `nullable` here, since the enum or model built for it
 * carries no wrapper (`activeNullableEnumComponentKeys`,
 * `activeNullableModelComponentKeys`; #615: `PetOwner: { type: ['object',
 * 'null'], properties }` named by a bare `$ref` was `PetOwner`, while
 * `Pet.owner` written inline, and the JSON Pointer `#/components/schemas/
 * Pet/properties/owner` to it, were `nullable<PetOwner>`). An alias of
 * such a component — an `allOf` read as its `$ref` member, `PetOwnerAlias:
 * { allOf: [{ $ref: PetOwner }] }` — is wrapped as the component is, as the
 * same `allOf` on a field is typed; an `allOf` that merges is wrapped
 * exactly when every member that types it admits `null` — `OwnerTag: {
 * allOf: [{ $ref: Owner }, { $ref: Tag }] }` over two nullable components
 * is, `Cat: { allOf: [{ $ref: PetOwner }, { properties }] }` is not — as it
 * is on a field (`isNullableModelComponentEntry`; #676). This holds at
 * every site typed
 * through `schemaToTypeRef` — a field, array items, map
 * values, a union variant, a body, a parameter, a header, a webhook or
 * callback payload — and a site that wraps the `$ref` itself (`oneOf: [{
 * $ref: PetOwner }, { type: 'null' }]`) is wrapped once (`asNullable`).
 *
 * And every kind carries the types its own type list names (#730). A list
 * of primitives is a primitive component, and one naming `array` beside
 * them an array component, each typed from its schema as the union it is
 * where it is written (`Tags: { type: ['array', 'string'], items }` is
 * `string[] | string`). A list naming `object` beside other types is a
 * model that carries the object's fields and no other type, so the
 * reference carries those, as it carries the `null`: `Owner: { type:
 * ['object', 'string'], properties }` is `Owner | string`
 * (`multiTypeModelTypeRef`), where every `$ref` to it was the model alone.
 */
export function componentTypeRef(key: string): TypeRef {
  const component =
    activeComponentSchemas && Object.hasOwn(activeComponentSchemas, key) ? activeComponentSchemas[key] : undefined;
  // An array component is no model: the reference is the array it
  // declares, its items typed under the component's name exactly as the
  // component pass materializes them (`arrayComponentTypeRef`). Looked up
  // by the key the `$ref` names, before any name-based test: `Notes` is
  // the array whatever another key resolving to `Note` is.
  const arrayAlias = arrayComponentTypeRef(key);
  if (arrayAlias) return arrayAlias;
  // A primitive component is no model either: the reference is what it
  // declares, typed as the same schema written inline (an alias resolving
  // in turn) — the primitive, `format` and nullability included (#512);
  // the literal of its `const`, the union of its type list, or `unknown`
  // for a schema that declares no type (#569: `Kind: { type: 'string',
  // const: 'cat' }`, `Tag: { type: ['string', 'integer'] }` and `Anything:
  // { description }` were fieldless models, and a `$ref` to each typed as
  // that model while the same schema inline was `'cat'`, `string |
  // integer` and `unknown`). Whatever the component holds: a JSON Schema
  // boolean declares no type and is a primitive component too
  // (`Anything: true`, `Anything: false`), so the reference is `unknown`,
  // asked by whether the key is one, never by whether its value is truthy
  // (#728: `false` was no primitive here, so before #597, since which it
  // failed the parse, a `$ref` to it was a reference to a model `Anything`
  // that no pass builds). A property written as a `$ref` to `false` is
  // never typed here: it declares no property (`isDeclaredProperty`; #746).
  const primitive = activePrimitiveComponentKeys.has(key) ? component : undefined;
  if (primitive !== undefined) return schemaToTypeRef(primitive);
  // An alias of an enum component is no model either (#560): the
  // reference is the enum it names, read through the alias as the same
  // schema written inline is — `PetKind: { allOf: [{ $ref: Kind }, {
  // description }] }` is `Kind`, a nullable wrapper around the `$ref` is
  // `nullable<Kind>`, an alias of an alias resolves in turn — so `{ $ref:
  // PetKind }` on a field is typed as `{ allOf: [{ $ref: Kind }, {
  // description }] }` there is.
  const alias = activeEnumAliasKeys.has(key) ? component : undefined;
  if (alias) return schemaToTypeRef(alias);
  const resolved = resolveSchemaName(key);
  // An enum component, by the key the `$ref` names as every kind above is,
  // never by the name the key resolves to: `Sizes: { type: 'string', enum }`
  // beside `Size: { type: 'object', properties }` resolve to one name, and
  // only `{ $ref: Sizes }` is the enum (#668).
  if (activeEnumComponentKeys.has(key)) {
    const enumRef: TypeRef = { kind: 'enum', name: resolved };
    // Carry the component's own nullability through the reference so
    // `field: { $ref: NullableEnum }` has the same shape as the inline
    // `oneOf: [{ $ref }, { type: 'null' }]` form — the key's own, so a
    // reference to another enum component of the same resolved name never
    // gains a `null` its schema does not admit.
    return activeNullableEnumComponentKeys.has(key) ? { kind: 'nullable', inner: enumRef } : enumRef;
  }
  // Likewise a model component that admits `null` — a named union with a
  // `null` variant, or an object component that declares it (#615): neither
  // the variant nor the declaration is a member of the model, so the
  // reference carries the nullability — read by the key the `$ref` names,
  // since two keys can resolve to one model and only the one that admits
  // `null` wraps its references. The model reference itself is recorded as
  // a component's (`componentModelRefs`) whether or not it is wrapped.
  const modelRef: ModelRef = { kind: 'model', name: resolved };
  componentModelRefs.add(modelRef);
  // And a model component that admits other types beside its object — a
  // type list naming `object` among several (#730): the model carries the
  // object's fields and no other type, so the reference carries those, as
  // it carries the `null`, which wraps the union of them.
  const listed = multiTypeModelTypeRef(key, modelRef);
  return activeNullableModelComponentKeys.has(key) ? asNullable(listed) : listed;
}

/**
 * The type a `$ref` to the model component under `key` resolves to, `null`
 * aside: `modelRef`, or — for a component whose type list names `object`
 * beside other types, or an alias of one (`activeMultiTypeModels`; #730) —
 * `modelRef` in a union with those types, as the same schema is typed where
 * it is written. `Owner: { type: ['object', 'string'], properties }` named
 * by a `$ref` was the model `Owner` alone, the `string` lost; it is `Owner
 * | string`, and `nullable<Owner | string>` when the list names `null`
 * too. The other types are typed as an inline object variant's are
 * (`multiTypeMembers`): the schema read as each type, under the name of
 * the component that declares the list — an `array` member's inline items
 * `<Component>Item`, which `multiTypeMemberModels` builds — so an alias
 * carries its own model and the declaring component's other types
 * (`OwnerAlias | string`). The union carries the limits of every entry the
 * reference passes, the declaring component's first (`extractConstraints`),
 * as a `$ref` site reads them (`limitReference`), and its primitive
 * members the `format` those entries write, where they have none, the
 * declaring component's before an alias's (`withEntryFormats`; #745).
 *
 * A component reached again while its own other types are being typed —
 * `Tree: { type: ['array', 'object'], items: { $ref: Tree }, properties }`,
 * directly, through an array component, or through an `allOf` member that
 * names it — has no finite type in the IR, as an array component that
 * reaches itself has none (`arrayComponentTypeRef`). Unlike that one it
 * has a model: the inner reference is the model alone, as every `$ref` to
 * the component was, with one warning per component.
 */
function multiTypeModelTypeRef(key: string, modelRef: ModelRef): TypeRef {
  const listed = activeMultiTypeModels.get(key);
  if (!listed) return modelRef;
  const { chain, owner, others } = listed;
  if (resolvingMultiTypeModels.has(owner.key)) {
    if (!owner.warnedSelfReference) {
      owner.warnedSelfReference = true;
      console.warn(
        `[oagen] Warning: Component "${owner.key}" refers to itself through the other types of its type list — the inner reference is typed as the model alone`,
      );
    }
    return modelRef;
  }
  resolvingMultiTypeModels.add(owner.key);
  try {
    return withTypeConstraints(
      withEntryFormats(
        multiTypeMembers(owner.declaration, owner.name, modelRef, owner.items, others),
        multiTypeModelEntries(chain, activeComponentSchemas),
      ),
      multiTypeModelLimits(chain, activeComponentSchemas),
    );
  } finally {
    resolvingMultiTypeModels.delete(owner.key);
  }
}

/** The limits of the entries a reference to a model component that admits other types passes (`MultiTypeModel.chain`), conjoined from the declaring component outward, as a site's levels are (`shapeConstraints`). */
function multiTypeModelLimits(
  chain: readonly string[],
  schemas: Record<string, SchemaObject> | undefined,
): Constraints | undefined {
  return multiTypeModelEntries(chain, schemas).reduceRight<Constraints | undefined>(
    (limits, entry) => combineConstraints(limits, extractConstraints(entry)),
    undefined,
  );
}

/** The schemas of `chain` (`MultiTypeModel.chain`) in `schemas`, nearest first. */
function multiTypeModelEntries(
  chain: readonly string[],
  schemas: Record<string, SchemaObject> | undefined,
): SchemaObject[] {
  return chain.flatMap((key) => (schemas && Object.hasOwn(schemas, key) ? [schemas[key]!] : []));
}

/**
 * The type `schema` is read as (`buildTypeRef`), carrying the limits of the
 * site that writes it (#545): every `primitive`, `literal`, `array`, `map`
 * or `union` the parser builds from a schema carries that schema's
 * validation keywords as `constraints`, read as a field's are
 * (`schemaConstraints`) — a field's own schema, an array's items, a union's
 * variant, a map's values, a parameter's or header's schema, a body, a
 * primitive or array component a `$ref` resolves to — under a nullable
 * wrapper onto its `inner` (`withTypeConstraints`). A `model` or `enum`
 * reference carries none. The builder re-enters here for every nested
 * schema, so each node carries its own site's limits; where it re-enters
 * for a wrapper's branch or an `allOf`'s member — the same site, read one
 * level down — the outer level's reading replaces the branch's, which it
 * accounts for (a wrapper's keywords conjoin with its branch's, a `$ref`
 * site's with its component's, in the one order `Field.constraints` reads
 * them). A type list's variants are that site read once per type: the
 * outer reading is the union's, and what a lower level left on a variant
 * is taken off it (`typeListVariants`; #711), so `{ type: ['array',
 * 'string'], allOf: [{ items, minItems: 2 }] }` carries `{ minItems: 2 }`
 * on the union alone. So a field's `constraints` and its type's are one
 * reading — for a JSON Pointer `$ref` deeper into a component (#539) once
 * `resolveSchemaPointers` settles the site, which conjoins the pointed
 * schema's limits with the site's on the type and the field or parameter
 * alike (#545 review).
 *
 * And its `format`, read from the same levels (`withSchemaKeywords`;
 * #745). A primitive is built with the `format` written beside its `type`
 * and carried no other: one written in another `allOf` member, beside an
 * `allOf` or a nullable wrapper, or beside a `$ref` was dropped, while the
 * limits and the `description` written there were kept — `{ allOf: [{
 * type: 'string' }, { format: 'date-time', maxLength: 40 }] }` was a plain
 * `string` with `{ maxLength: 40 }`. A type built without a format now
 * takes the one its site writes (`schemaFormat`), so that schema, `{
 * $ref: Text, format: 'date-time' }` and `{ allOf: [{ $ref: Text }],
 * format: 'date-time' }` over `Text: { type: 'string' }` are `string`
 * with `date-time`, as `{ type: 'string', format: 'date-time' }` is.
 * Unlike the limits, which the outer level replaces, a format a type
 * already has stands (`withTypeFormat`): the builder returns through the
 * site nearest the type first, so a format written beside the `type`, or
 * by the component a `$ref` names, is never replaced by one written
 * farther out, and a site whose levels write two different formats gives
 * none (`agreedFormat`).
 */
export function schemaToTypeRef(
  schema: SchemaObject,
  contextName?: string,
  parentModelName?: string,
  siblingProperties?: ReadonlyMap<string, SchemaObject>,
  // The inline names an enclosing field's siblings mint, handed down to the
  // field's array items and map values so a union among them steps around a
  // sibling's model like a union at field level (`reservedNamesFor`).
  reservedNames?: ReadonlySet<string>,
): TypeRef {
  return withSchemaKeywords(
    buildTypeRef(schema, contextName, parentModelName, siblingProperties, reservedNames),
    schema,
  );
}

/**
 * The keywords JSON Schema applies to an instance of one type alone, by
 * that type (Validation §6.2–6.5 and the applicators of Core §10.3;
 * `format`, for the three primitives OAS defines formats for): what a
 * per-type copy of a type list keeps for its own type and sheds for every
 * other (`typeListCopy`), and what a primitive copy keeps of each member
 * of its `allOf` (`allOfMemberReadAs`). A keyword of no family — `const`, `enum`, a
 * composition, `discriminator`, `not`, an annotation, an `x-*` key —
 * applies whatever the instance's type and stays on every copy.
 */
const TYPE_FAMILY_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  object: [
    'properties',
    'required',
    'additionalProperties',
    'patternProperties',
    'propertyNames',
    'minProperties',
    'maxProperties',
    'dependentRequired',
    'dependentSchemas',
    'unevaluatedProperties',
  ],
  array: [
    'items',
    'prefixItems',
    'additionalItems',
    'contains',
    'minContains',
    'maxContains',
    'minItems',
    'maxItems',
    'uniqueItems',
    'unevaluatedItems',
  ],
  string: ['format', 'pattern', 'minLength', 'maxLength', 'contentEncoding', 'contentMediaType', 'contentSchema'],
  number: ['format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  integer: ['format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  boolean: [],
};

/** The types a `type` keyword names, as a set; `number` admits an `integer` (`admits`). */
function typesNamed(type: string | string[]): ReadonlySet<string> {
  return new Set(Array.isArray(type) ? type : [type]);
}

/** Whether `declared` admits an instance of `type`: names it, or names `number` for an `integer`. */
export function admits(declared: ReadonlySet<string>, type: string): boolean {
  return declared.has(type) || (type === 'integer' && declared.has('number'));
}

/**
 * The JSON types `schema` declares an instance may have: its `type`; a
 * `$ref`'d component's, through a chain of `$ref`s (a cycle, or a `$ref`
 * no component answers, declares none); a `null` schema's `null`
 * (`isNullSchema`); what every member of its `allOf` admits (`Puppy: {
 * allOf: [{ $ref: Dog }] }` declares what `Dog` does, and two members
 * naming different types nothing at all); or what any variant of its
 * `oneOf`/`anyOf` does, when each declares some. `undefined` when it
 * declares none — `{ properties }`, `{ enum: ['a'] }`, `{ description }` —
 * and so admits an instance of every type, as JSON Schema reads it:
 * `properties` constrains an object and says nothing of a string, which
 * is why `Owner: { properties }` beside `type: ['object', 'string']` keeps
 * the `string` (#616) and `Owner: { type: 'object', properties }` excludes
 * it (`typeListCopy`).
 */
function declaredTypes(schema: SchemaObject, seen: Set<SchemaObject> = new Set()): ReadonlySet<string> | undefined {
  if (seen.has(schema)) return undefined;
  seen.add(schema);
  try {
    if (schema.$ref !== undefined) {
      const target = componentSchemaOf(schema.$ref);
      return target === undefined ? undefined : declaredTypes(target, seen);
    }
    if (schema.type !== undefined) return typesNamed(schema.type);
    if (isNullSchema(schema)) return typesNamed('null');
    if (schema.allOf !== undefined) {
      let admitted: ReadonlySet<string> | undefined;
      for (const member of schema.allOf) {
        const declared = declaredTypes(member, seen);
        if (declared === undefined) continue;
        const both = admitted;
        admitted =
          both === undefined
            ? declared
            : new Set([...both, ...declared].filter((type) => admits(both, type) && admits(declared, type)));
      }
      if (admitted !== undefined) return admitted;
    }
    const variants = schema.oneOf ?? schema.anyOf;
    if (variants !== undefined && variants.length > 0) {
      const admitted = new Set<string>();
      for (const variant of variants) {
        const declared = declaredTypes(variant, seen);
        if (declared === undefined) return undefined;
        for (const type of declared) admitted.add(type);
      }
      return admitted;
    }
    return undefined;
  } finally {
    seen.delete(schema);
  }
}

/**
 * Whether `schema` admits an instance of `type`: it declares no type
 * (`declaredTypes`), or one that leaves some instance of it (`typeLeft`):
 * the type itself, or `integer` for a `number` — an integer is a number
 * both admit, so the `number` copy of `{ type: ['number', 'string'],
 * allOf: [{ $ref: Tag }] }` over `Tag: { type: ['integer', 'string'] }`
 * stays, and is the `integer` the `allOf` types it as (#730: the copy was
 * left out, which nothing showed while the `string` copy was typed as the
 * whole of `Tag`).
 */
function admitsType(schema: SchemaObject, type: string): boolean {
  const declared = declaredTypes(schema);
  return declared === undefined || typeLeft(declared, type) !== undefined;
}

/**
 * Whether `schema` says anything about an instance of `type`: it declares
 * a type admitting it, pins the value (`const`, `enum`), writes a keyword
 * of the type's family (`TYPE_FAMILY_KEYWORDS`: `properties` for an
 * object, `items` for an array, `pattern` for a string), or composes
 * members one of which does — a `$ref` followed to its component, and
 * taken to apply when no component answers it. A `null` schema says
 * nothing of any other type. A member that does not — `{ properties }` or
 * `{ $ref: Owner }` beside a `string` copy, `{ description }` beside any —
 * annotates or constrains an instance of another type and is left off the
 * copy (`typeListCopy`; #616).
 */
function appliesToType(schema: SchemaObject, type: string, seen: Set<SchemaObject> = new Set()): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  try {
    if (schema.$ref !== undefined) {
      const target = componentSchemaOf(schema.$ref);
      return target === undefined || appliesToType(target, type, seen);
    }
    if (isNullSchema(schema)) return false;
    if (schema.type !== undefined) return typeLeft(typesNamed(schema.type), type) !== undefined;
    if (schema.const !== undefined || schema.enum !== undefined) return true;
    if ((TYPE_FAMILY_KEYWORDS[type] ?? []).some((keyword) => schema[keyword] !== undefined)) return true;
    return [schema.allOf, schema.oneOf, schema.anyOf].some(
      (members) => members?.some((member) => appliesToType(member, type, seen)) ?? false,
    );
  } finally {
    seen.delete(schema);
  }
}

/** What a member of an `allOf` is read as on a primitive copy of a type list (`allOfMemberReadAs`). */
interface AllOfMemberReading {
  /** What the member says about an instance of the copy's type alone, in document order; the member itself where it is kept as written. */
  parts: SchemaObject[];
  /** Whether the reading left off something the member says about an instance of another type: a keyword of another family, a union no variant of which applies, a `$ref` read through or left off. */
  shed: boolean;
}

/**
 * What `member` of an `allOf` says about an instance of the primitive
 * `type` alone — the parts a primitive copy of a type list keeps of it
 * (`typeListCopy`; #674), read at any depth, since `allOf: [{ allOf: [A,
 * B] }]` says what `allOf: [A, B]` says:
 *
 *   - An inline member's own keywords are read as the copy's own are:
 *     those of another type's family are shed (`TYPE_FAMILY_KEYWORDS`),
 *     so `{ properties: { name }, minLength: 1 }` is `{ minLength: 1 }`,
 *     and so is a `oneOf`/`anyOf` no variant of which says anything about
 *     `type`; one a variant of which does is kept whole, as the copy's own
 *     is. Its `allOf` members are read in turn.
 *   - A member that declares no type, in its own keywords or in what its
 *     members are read as (`declaresType`: no `type`, `const`, `enum`,
 *     union or `$ref`), only limits or annotates: it is opened into its
 *     parts — its own keywords when they say something about `type`
 *     (`appliesToType`), then its members' — whatever is written beside
 *     its `allOf`, as JSON Schema applies `{ minLength: 1, allOf: [A, B] }`
 *     as it applies `allOf: [{ minLength: 1 }, A, B]`. Left a wrapper it
 *     would count as a typing member that types nothing, and the copy
 *     would be `unknown`.
 *   - A member that declares a type and sheds nothing is kept as written,
 *     the object the document holds, so the readers read it as they read
 *     it anywhere (`readInlineAllOf`): `{ type: 'string', allOf: [{ enum:
 *     ['a', 'b'] }] }` is that enum (Greptile, #674 review: opened into `{
 *     type: 'string' }` beside `{ enum }` it was two typing members, which
 *     the readers read as neither, and the values were lost). One that
 *     sheds something is opened the same way when it writes nothing beside
 *     its `allOf`, and otherwise stays the wrapper of its members'
 *     readings: `{ type: 'string', allOf: [{ $ref: Owner }, { enum: ['a',
 *     'b'] }] }` is `{ type: 'string', allOf: [{ enum: ['a', 'b'] }] }`.
 *   - A `$ref` member is the reference while its component is a schema of
 *     a type of its own (`namesItsOwnType`): one that declares a type, an
 *     enum component, or a union. It is kept when the component says
 *     something about `type`, and when no component answers the `$ref`.
 *     Any other component — `Owner: { properties }`, `Named: { allOf: [{
 *     $ref: Owner }, { minLength: 1 }] }`, `Mixed: { properties: { name },
 *     minLength: 1 }`, `Limits: { minLength: 1 }` — is read as its schema
 *     written in the member's place, so the copy keeps `{ minLength: 1 }`
 *     of each and nothing of `Owner`: the reference would type the copy as
 *     the model the component is, or as `unknown`. A `oneOf`/`anyOf` such
 *     a component composes (`ofComponent`: `Comp: { allOf: [{ $ref: Owner
 *     }, { oneOf: [{ properties: { a } }, { minLength: 1 }] }] }`) is left
 *     off with the rest: read in the member's place it would name its
 *     inline variants from this site, models only the component builds,
 *     so `Comp` beside `['object', 'string']` is `Comp | string`. A
 *     keyword written beside a `$ref` is not read, as before
 *     (`appliesToType`).
 *   - A member that names several types itself (`namesSeveralTypes`) is a
 *     union of its own and is kept as written while its list admits
 *     `type`.
 *
 * A member the walk is already reading — `Loop: { allOf: [{ $ref: Loop },
 * { minLength: 1 }] }` — adds nothing to itself.
 */
function allOfMemberReadAs(
  member: SchemaObject,
  type: string,
  seen: Set<SchemaObject> = new Set(),
  ofComponent = false,
): AllOfMemberReading {
  if (seen.has(member)) return { parts: [], shed: false };
  seen.add(member);
  try {
    if (member.$ref !== undefined) {
      const target = componentSchemaOf(member.$ref);
      if (target !== undefined && !namesItsOwnType(target)) {
        return { parts: allOfMemberReadAs(target, type, seen, true).parts, shed: true };
      }
    }
    if (member.$ref !== undefined || namesSeveralTypes(member)) {
      const applies = appliesToType(member, type);
      return { parts: applies ? [member] : [], shed: !applies };
    }
    const { allOf, ...own } = member;
    const family = TYPE_FAMILY_KEYWORDS[type] ?? [];
    let shed = false;
    for (const keywords of Object.values(TYPE_FAMILY_KEYWORDS)) {
      for (const keyword of keywords) {
        if (family.includes(keyword) || own[keyword] === undefined) continue;
        delete own[keyword];
        shed = true;
      }
    }
    const variants = [...(own.oneOf ?? []), ...(own.anyOf ?? [])];
    const writesUnion = own.oneOf !== undefined || own.anyOf !== undefined;
    if (writesUnion && (ofComponent || !variants.some((variant) => appliesToType(variant, type)))) {
      delete own.oneOf;
      delete own.anyOf;
      delete own.discriminator;
      shed = true;
    }
    const says = appliesToType(own, type);
    const ownPart = (): SchemaObject => (allOf === undefined && !shed ? member : derivedCopy(own, member));
    const readings = (allOf ?? []).map((sub) => allOfMemberReadAs(sub, type, seen, ofComponent));
    const subs = readings.flatMap((reading) => reading.parts);
    const shedAny = shed || readings.some((reading) => reading.shed);
    const types = (says && declaresType(own)) || subs.some(declaresType);
    if (!types) return { parts: says ? [ownPart(), ...subs] : subs, shed: shedAny };
    if (!shedAny) return { parts: [member], shed: false };
    if (Object.keys(own).length === 0) return { parts: subs, shed: true };
    return { parts: [derivedCopy(subs.length > 0 ? { ...own, allOf: subs } : own, member)], shed: true };
  } finally {
    seen.delete(member);
  }
}

/**
 * Whether a component is a schema of a type of its own, which a `$ref` on
 * a primitive copy of a type list names as a whole (`allOfMemberReadAs`):
 * it declares a type (`declaredTypes`: its own `type`, or what its
 * composition admits — `Name: { type: 'string', minLength: 1 }`, `Tag: {
 * type: ['string', 'integer'] }`, an alias of either), is an enum
 * component (`enumComponentDeclaration`: `Any: { enum: ['a', 1] }`, typed
 * or not, inside whatever wrapper the parser reads one through), or is a
 * union (`oneOf`/`anyOf`), kept whole as one written inline is. Any other
 * component declares no type: what it says about one it says beside what
 * it says about the others — the `properties` of an object beside a
 * `minLength` — so the reference names nothing a primitive copy could be.
 */
function namesItsOwnType(component: SchemaObject): boolean {
  return (
    declaredTypes(component) !== undefined ||
    enumComponentDeclaration(component) !== undefined ||
    (component.oneOf ?? component.anyOf) !== undefined
  );
}

/**
 * `schema` read as `type`, one entry of its type list (#616): a copy with
 * `type` set to that entry, carrying the keywords that apply to an instance
 * of it. A type list says the instance is one of the types named, and JSON
 * Schema applies each keyword to the instances of its own type alone
 * (`TYPE_FAMILY_KEYWORDS`), so the `object` copy of `{ type: ['object',
 * 'string'], properties }` is the object with those properties and the
 * `string` copy is `{ type: 'string' }` — `NoteAuthor | string` for the
 * issue's `inline.json`. A composition is read against `type` member by
 * member, and kept or left off whole: a member that declares a type
 * excluding `type` (`declaredTypes`: its own, its component's, its own
 * composition's) admits no instance of it, so an `allOf` with such a
 * member leaves no copy at all (`undefined`), as does a `oneOf`/`anyOf`
 * whose every variant is one. On an `object` or `array` copy — one the
 * extractor builds models for (`buildsModels`), from the schema's
 * composition read whole as a merge or a reference — a composition some
 * member of which says something about an instance of `type`
 * (`appliesToType`) stays as written, never trimmed to those members,
 * since a copy reading a composition of its own would reference a model
 * nobody builds (Greptile, #616 review: `allOf: [{ properties: { name } },
 * { items }]` beside `['array', 'string']` was `array<NoteAuthor>` for an
 * array copy keeping the `items` member alone, while the extractor merged
 * `NoteAuthor { name }`); one no member of which says anything about an
 * instance of `type` is left off when the copy is then a bare type — an
 * object or array declaring no schema of its own (`declaresOwnSchemas`) —
 * and kept otherwise, so `{ type: ['array', 'string'], items, allOf: [{
 * $ref: Owner }] }` is `Owner | string`, the reference the `allOf` beside
 * the items is, not an array of items no extractor builds. A primitive
 * copy, which nothing of reaches the extractor, keeps of an `allOf` the
 * members that say something about its type alone (#616 review): `{ type:
 * ['object', 'string'], allOf: [{ $ref: Owner }, { minLength: 1 }] }` with
 * `Owner` untyped is `Owner | string`, the `string` copy keeping `{
 * minLength: 1 }` and shedding the `$ref` as it does when the keyword sits
 * beside the list, and `['string', 'integer']` beside the same `allOf` is
 * `string | integer` — not `Owner` and `Owner | integer`, the `$ref`
 * typing the `string` copy because a member beside it applied. A member
 * is read at any depth, and a `$ref` by what its component says
 * (`allOfMemberReadAs`; #674): `allOf: [{ allOf: [{ $ref: Owner }, {
 * minLength: 1 }] }]` says what `allOf: [{ $ref: Owner }, { minLength: 1
 * }]` says and is `Owner | string` too — the inner `allOf` was kept whole
 * because one of its members applied, and its `$ref` typed the `string`
 * copy `Owner` — as is a member that writes both itself, `{ properties: {
 * name }, minLength: 1 }` (`NoteAuthor | string`), and a `$ref` to a
 * component that does, `Named: { allOf: [{ $ref: Owner }, { minLength: 1
 * }] }` (`Named | string`). A
 * `oneOf`/`anyOf` is kept whole while any variant applies, so the union
 * it types keeps the shape the document wrote. So `Note.author: { type: ['object',
 * 'string'], allOf: [{ $ref: Owner }] }` is `Owner | string` when `Owner`
 * declares `properties` and no `type` — its `properties` say nothing of a
 * string — and `Owner` alone when `Owner` is `type: 'object'`, which no
 * string satisfies. Before, every copy kept every keyword, so the `string`
 * copy was typed by the `allOf` as the `object` copy was, and the field
 * was `Owner | Owner`. `overrides` are spread over the copy before `type`
 * is set; the copy stands for `schema` (`derivedCopy`), so a merge the
 * schema carries is the one the extractor is building for the schema
 * itself (`materializingMergedAllOfName`; #566 review).
 */
function typeListCopy(
  schema: SchemaObject,
  type: string,
  overrides: Partial<SchemaObject> = {},
): SchemaObject | undefined {
  const copy: SchemaObject = { ...schema, ...overrides, type };
  const own = TYPE_FAMILY_KEYWORDS[type] ?? [];
  for (const [family, keywords] of Object.entries(TYPE_FAMILY_KEYWORDS)) {
    if (family === type) continue;
    for (const keyword of keywords) if (!own.includes(keyword)) delete copy[keyword];
  }
  for (const keyword of ['allOf', 'oneOf', 'anyOf'] as const) {
    const members = schema[keyword];
    if (members === undefined || members.length === 0) continue;
    const excluding = members.filter((member) => !admitsType(member, type)).length;
    if (keyword === 'allOf' ? excluding > 0 : excluding === members.length) return undefined;
    if (keyword === 'allOf' && !buildsModels(type)) {
      // A primitive copy keeps what the members say about its type alone,
      // at any depth (`allOfMemberReadAs`): nothing of it reaches the
      // extractor, so nothing can disagree with what it builds. Members
      // all kept as written leave the `allOf` the schema's own.
      const parts = members.flatMap((member) => allOfMemberReadAs(member, type).parts);
      if (parts.length === 0) delete copy.allOf;
      else if (parts.length !== members.length || parts.some((part, index) => part !== members[index])) {
        copy.allOf = parts;
      }
    } else if (!members.some((member) => appliesToType(member, type)) && !declaresOwnSchemas(copy)) {
      // Kept or left off whole, never trimmed to the members that apply.
      delete copy[keyword];
    }
  }
  return derivedCopy(copy, schema);
}

/** Whether the extractor builds models for a copy of `type` — an object's, or an array's items — so its composition must stay the one the extractor reads. */
function buildsModels(type: string): boolean {
  return type === 'object' || type === 'array';
}

/** The keywords under which a schema declares schemas of its own — an inline object, items, values — that an extractor builds models for. */
const OWN_SCHEMA_KEYWORDS: readonly string[] = [
  'properties',
  'additionalProperties',
  'patternProperties',
  'items',
  'prefixItems',
  'contains',
];

/**
 * Whether `copy` declares a schema of its own (`OWN_SCHEMA_KEYWORDS`), so
 * that a composition left off it would leave the copy typed by those
 * schemas alone — items, values, properties the extractor, reading the
 * composition beside them, never builds a model for (`typeListCopy`).
 */
function declaresOwnSchemas(copy: SchemaObject): boolean {
  return OWN_SCHEMA_KEYWORDS.some((keyword) => copy[keyword] !== undefined);
}

/** Whether `schema`'s `type` is a list naming several types besides `null` — the lists `buildTypeRef` reads as a union of per-type copies (`typeListCopies`; #616). */
export function namesSeveralTypes(schema: SchemaObject): boolean {
  return Array.isArray(schema.type) && schema.type.filter((type) => type !== 'null').length > 1;
}

/**
 * The per-type copies a type list naming several types is read as: one per
 * non-null entry, in the list's order (`typeListCopy`), less the entries
 * the schema's composition excludes. A list no entry of which survives —
 * `type: ['string', 'integer']` beside `allOf: [{ $ref: Owner }]` with
 * `Owner` an object — contradicts itself and is read as written: every
 * entry, every keyword on each, so the `allOf` types each copy and the
 * union holds `Owner` once (`dedupeTypeRefs`). Read by `buildTypeRef` to
 * type the list and by `typesAsUnknown` to answer for it without typing.
 */
function typeListCopies(schema: SchemaObject): SchemaObject[] {
  const types = (Array.isArray(schema.type) ? schema.type : []).filter((type) => type !== 'null');
  const copies = types
    .map((type) => typeListCopy(schema, type))
    .filter((copy): copy is SchemaObject => copy !== undefined);
  return copies.length > 0 ? copies : types.map((type) => derivedCopy({ ...schema, type }, schema));
}

/**
 * `variants` with each repeat of an earlier one dropped — a model or enum
 * reference repeated by name, any other type by shape (`stableStringify`,
 * the limits of what it nests and all) — so a union never holds one type
 * twice: the copies of a type list one keyword types alike (`{ type:
 * ['string', 'integer'], enum: ['a', 1] }` is the one enum, not that enum
 * twice; #616).
 */
function dedupeTypeRefs(variants: readonly TypeRef[], types: readonly string[]): TypeRef[] {
  return dedupeListedTypeRefs(
    variants,
    types.map((type) => [type]),
  );
}

/** `dedupeTypeRefs` for variants each of which stands for several JSON types already (`stoodFor`, one list per variant): the variants a narrowing leaves (`narrowedToOwnType`). */
function dedupeListedTypeRefs(variants: readonly TypeRef[], stoodFor: ReadonlyArray<readonly string[]>): TypeRef[] {
  const kept = new Map<string, { variant: TypeRef; types: string[] }>();
  variants.forEach((variant, index) => {
    const key =
      variant.kind === 'model' || variant.kind === 'enum'
        ? `${variant.kind}:${variant.name}`
        : stableStringify(variant);
    const first = kept.get(key);
    if (first) first.types.push(...stoodFor[index]!);
    else kept.set(key, { variant, types: [...stoodFor[index]!] });
  });
  // Each variant kept stands for its own type and for that of every copy
  // typed alike (`listedVariantTypes`).
  for (const { variant, types: stoodFor } of kept.values()) listedVariantTypes.set(variant, stoodFor);
  return [...kept.values()].map(({ variant }) => variant);
}

/**
 * The JSON types each variant of a type list's union stands for: the entry
 * of the list its per-type copy was read as (`typeListCopy`), and that of
 * every other copy typed alike and dropped as its repeat (`dedupeTypeRefs`)
 * — `[array]` for the `string[]` of `string[] | string`, `[object]` for
 * the model of `Owner | string`, `[string, integer]` for the one enum of
 * `{ type: ['string', 'integer'], enum: ['a', 1] }`. Recorded where the
 * variants are assembled (`typeListVariants`), by the variant itself, so
 * the reader that narrows such a union to the types a schema admits knows
 * which variant is which (`narrowedToOwnType`; #730) whatever the union
 * was read through on its way: a `$ref` to a component, an alias of it, a
 * nullable wrapper. Read too by the step that gives a type its site's
 * `format` (`formatless`; #745), which a list's variants take as its
 * per-type copies keep the keyword — asked of the variants of a union that
 * is a list's (`typeListUnions`), and of the variant a list collapsed to
 * where it is built, never of a type met anywhere else; a copy of a
 * variant keeps the record (`carryTypeListMarks`).
 */
const listedVariantTypes = new WeakMap<TypeRef, readonly string[]>();

/**
 * The unions a type list is typed as: the one `buildTypeRef` assembles
 * from a list's per-type copies, the one a model that admits other types
 * is read as (`multiTypeMembers`), and what a narrowing leaves of either
 * (`narrowedToOwnType`). `listedVariantTypes` says a type was some list's
 * variant; this says whose union a union is, which is what a reader that
 * treats a union's variants as one list's copies must ask (`formatless`):
 * a variant a list collapsed to keeps its record wherever it is read, a
 * `oneOf` that holds it among other variants included.
 */
const typeListUnions = new WeakSet<TypeRef>();

/** `union`, recorded as the union of a type list (`typeListUnions`). */
function typeListUnion(union: TypeRef): TypeRef {
  typeListUnions.add(union);
  return union;
}

/** Record `to`, a copy of `from` (`cloneTypeRef`), as what `from` is to a type list: a variant standing for the JSON types `from` stands for (`listedVariantTypes`), the list's union (`typeListUnions`), when `from` is one. A structural copy would leave it a type no reader can tell from another. */
export function carryTypeListMarks(from: TypeRef, to: TypeRef): void {
  const types = listedVariantTypes.get(from);
  if (types !== undefined) listedVariantTypes.set(to, types);
  if (typeListUnions.has(from)) typeListUnions.add(to);
}

/**
 * The types a schema names itself beside `null`, as a set, or `undefined`
 * when it names none: what the schema admits an instance to be, whatever
 * the component its `allOf` is read as a reference to admits
 * (`narrowedToOwnType`). Its own `type`, and conjoined with it (`admits`)
 * the `type` of each inline member of its `allOf`, a member's own `allOf`
 * read the same way: every member applies to every instance, so `{ allOf:
 * [{ $ref: Owner }, { type: 'string' }] }` names what `{ type: 'string',
 * allOf: [{ $ref: Owner }] }` names, and the two are one reading. A `$ref`
 * member names the component whose types are the ones narrowed, and is not
 * read; neither is a member that is no Schema Object, or one the walk is
 * already reading. A set left empty names two types no instance is both.
 */
function ownTypes(schema: SchemaObject, seen: Set<SchemaObject> = new Set()): ReadonlySet<string> | undefined {
  if (seen.has(schema)) return undefined;
  seen.add(schema);
  const named = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter(
    (type): type is string => typeof type === 'string' && type !== 'null',
  );
  let own: ReadonlySet<string> | undefined = named.length > 0 ? new Set(named) : undefined;
  for (const member of Array.isArray(schema.allOf) ? schema.allOf : []) {
    if (!isSchemaObject(member) || member.$ref !== undefined) continue;
    const inner = ownTypes(member, seen);
    if (inner === undefined) continue;
    const both = own;
    own =
      both === undefined
        ? inner
        : new Set([...both, ...inner].filter((type) => admits(both, type) && admits(inner, type)));
  }
  return own;
}

/**
 * What a schema that names the types `own` leaves of the instances of
 * `type`: `type` itself when `own` admits it (`admits`: it names the type,
 * or `number` for an `integer`); `integer` for a `number` when `own` names
 * `integer` and no `number` — the integers are the numbers both admit, so
 * `{ type: 'integer', allOf: [{ $ref: Tag }] }` over `Tag: { type:
 * ['number', 'string'] }` is `integer`, never nothing (Greptile, #741: the
 * `number` was dropped, and with it every integer); and `undefined` when
 * no instance is both.
 */
function typeLeft(own: ReadonlySet<string>, type: string): string | undefined {
  if (admits(own, type)) return type;
  return type === 'number' && own.has('integer') ? 'integer' : undefined;
}

/**
 * What `own` leaves of `types` (`typeLeft`), in their order, a type left
 * twice named once; `types` as they are when `own` is `undefined` — the
 * schema names no type — or leaves none of them: a schema that
 * contradicts the member it is read as is read as written, as a type list
 * no entry of which its composition admits is (`typeListCopies`).
 */
function typesAdmitted(types: readonly string[], own: ReadonlySet<string> | undefined): readonly string[] {
  if (!own) return types;
  const left = [...new Set(types.flatMap((type) => typeLeft(own, type) ?? []))];
  return left.length > 0 ? left : types;
}

/**
 * `ref` — the type of the member `schema`'s `allOf` is read as
 * (`allOfReadAsMember`) — narrowed to the types `schema` itself names
 * (#730). A `type` written beside an `allOf`, or in a member of it,
 * applies to every instance (`ownTypes`), so
 * where the member is the union of a type list (`listedVariantTypes`: a
 * list written in the member, or the component a `$ref` member names, read
 * through its aliases and under its `null`), only the variants that stand
 * for a type the schema names are left: `{ type: 'object', allOf: [{ $ref:
 * Owner }] }` over `Owner: { type: ['object', 'string'], properties }` is
 * `Owner`, which no string satisfies — as it was while a `$ref` to `Owner`
 * was the model alone — `{ type: 'array', allOf: [{ $ref: Tags }] }` over
 * `Tags: { type: ['array', 'string'], items }` is `string[]`, and `{ type:
 * 'string', allOf: [{ $ref: Tag }] }` over `Tag: { type: ['string',
 * 'integer'] }` is `string`. A `number` variant the schema leaves only
 * the integers of is that `integer` (`typeLeft`), and a type left twice is
 * one variant (`dedupeListedTypeRefs`). One variant left is the type
 * itself, carrying the union's limits where it can. A schema that names no type, a member
 * typed as anything but such a union, and a `type` that admits none of the
 * variants (`typesAdmitted`: the schema contradicts its member, and is
 * read as written) leave `ref` as it is. The per-type copies of a type
 * list are narrowed one by one this way, each by its own entry, so `{
 * type: ['object', 'string'], allOf: [{ $ref: Owner }] }` is `Owner |
 * string`, never `Owner | string` twice over.
 */
function narrowedToOwnType(schema: SchemaObject, ref: TypeRef): TypeRef {
  const own = ownTypes(schema);
  if (!own) return ref;
  if (ref.kind === 'nullable') {
    const inner = narrowedToOwnType(schema, ref.inner);
    return inner === ref.inner ? ref : { kind: 'nullable', inner };
  }
  if (ref.kind !== 'union') return ref;
  const stoodFor = ref.variants.map((variant) => listedVariantTypes.get(variant));
  if (stoodFor.some((types) => types === undefined)) return ref;
  // What the schema leaves of the types each variant stands for (`typeLeft`).
  const left = stoodFor.map((types) => [...new Set(types!.flatMap((type) => typeLeft(own, type) ?? []))]);
  // A `number` the schema leaves only the integers of is that `integer`.
  const narrowed = ref.variants.map((variant, index): TypeRef => {
    const integersAlone = left[index]!.length > 0 && !left[index]!.includes('number');
    return variant.kind === 'primitive' && variant.type === 'number' && integersAlone
      ? { ...variant, type: 'integer' }
      : variant;
  });
  const keptAt = left.flatMap((types, index) => (types.length > 0 ? [index] : []));
  const asBuilt =
    keptAt.length === ref.variants.length && narrowed.every((variant, index) => variant === ref.variants[index]);
  if (keptAt.length === 0 || asBuilt) return ref;
  const kept = dedupeListedTypeRefs(
    keptAt.map((index) => narrowed[index]!),
    keptAt.map((index) => left[index]!),
  );
  if (kept.length === 1) return withTypeConstraints(kept[0]!, ref.constraints);
  // What is left of a type list's union is that list's union still.
  const narrowedUnion: TypeRef = { ...ref, variants: kept };
  return typeListUnions.has(ref) ? typeListUnion(narrowedUnion) : narrowedUnion;
}

/**
 * The variants a type list is read as, from the types its per-type copies
 * were `built` as (`buildTypeRef` on each of `typeListCopies`), and the
 * limits those types were built with.
 *
 * A variant is the list's own schema read as one of its types, so it is
 * the list's site read again: the site's limits are the union's, read once
 * from the schema (`schemaConstraints`), and a variant carries none
 * (`UnionType.constraints`). The builder attaches no limits to the copy
 * itself, but it re-enters `schemaToTypeRef` wherever a copy is read one
 * level down, and that level's limits — the site's too, which
 * `schemaConstraints` reads into the union's from every level — came
 * back on the variant (#711): a lone `allOf` member's (`{ type: ['array',
 * 'string'], allOf: [{ items: { type: 'string' }, minItems: 2 }] }` had `{
 * minItems: 2 }` on the union and on its array variant, where `items` and
 * `minItems` beside the list, or in two members, left the variant bare),
 * at any depth (`allOf: [{ allOf: [{ items }, { minItems: 2 }] }]`); the
 * one typing member's beside members that only limit it; a `$ref`
 * member's array or primitive component's (`TagList: { items, minItems: 2
 * }` named by the `allOf`); the one branch's of a nullable `oneOf`/`anyOf`
 * (`oneOf: [{ items, minItems: 2 }, { type: 'null' }]`); and the copy's
 * own, re-read under OAS 3.0 `nullable: true` beside the list. So every
 * limit a variant was built with is taken off it here
 * (`takeTypeConstraints`), whichever level wrote it and whatever the
 * variant is — an array, a map, a primitive, a literal, a nested union,
 * any of them under `nullable` — and only then are the variants compared
 * (`dedupeTypeRefs`): two copies typed alike but for a limit one of them
 * read are one variant, as they are when the limit sits beside the list
 * (`{ type: ['string', 'integer'], allOf: [{ const: 'ab', minLength: 2 }]
 * }` was the literal twice, once with `{ minLength: 2 }`). What a variant
 * nests keeps its own limits: an array's items, a map's values, the
 * variants of a `oneOf`/`anyOf` the copy is typed by.
 *
 * `limits` are the ones taken, conjoined (`combineConstraints`), for the
 * caller whose list collapses to one variant: that variant is the type
 * itself and no variant of anything, so it carries them as its copy alone
 * would (`withTypeConstraints`), under the site's reading where the site
 * has one.
 *
 * `types` are the entries of the list the copies were read as, one per
 * type built: what each variant kept stands for is recorded
 * (`listedVariantTypes`), for the reader that narrows the union to the
 * types a schema admits (`narrowedToOwnType`; #730).
 */
function typeListVariants(
  built: readonly TypeRef[],
  types: readonly string[],
): { variants: TypeRef[]; limits: Constraints | undefined } {
  const limits = built.reduce<Constraints | undefined>(
    (taken, variant) => combineConstraints(taken, takeTypeConstraints(variant)),
    undefined,
  );
  return { variants: dedupeTypeRefs(built, types), limits };
}

/**
 * `schemaToTypeRef` without the site's limits: the shape of the type, every
 * nested schema typed through `schemaToTypeRef` itself. A type list naming
 * several types is the union of its per-type copies (`typeListCopies`),
 * never one type twice, a lone copy the type itself (`dedupeTypeRefs`;
 * #616), and no variant of it carries a limit, whichever level of the
 * schema writes it (`typeListVariants`; #711).
 */
function buildTypeRef(
  schema: SchemaObject,
  contextName?: string,
  parentModelName?: string,
  siblingProperties?: ReadonlyMap<string, SchemaObject>,
  reservedNames?: ReadonlySet<string>,
): TypeRef {
  // Handle $ref → ModelRef or EnumRef.
  // A `$ref` that names a component — exactly `#/components/schemas/<key>`
  // — is typed by that key (`componentTypeRef`). One that names no
  // component is typed as the schema it points at is typed where it stands,
  // which no reader knows until every model is built, so it is a reference
  // settled in place once they are (`resolveSchemaPointers`; #539): a
  // pointer deeper into a component (`#/components/schemas/Pet/properties/
  // owner`, `PetOwner`, the model `Pet.owner` is built as; `Pets/items`,
  // the array component's items; `Pet/properties/id`, `string`), or a
  // `$ref` into another section, which that pass reports and types
  // `unknown`. Before, the last token was taken for a component's key, so
  // `Pet/properties/owner` named a model `Owner` that nothing declared, or
  // an unrelated component `Owner`, without a word.
  if (schema.$ref) {
    const key = componentKeyOf(schema.$ref);
    const reference = key === undefined ? pendingSchemaRef(String(schema.$ref)) : componentTypeRef(key);
    // In an OAS 3.1 document a `type` beside the `$ref` rejects the `null`
    // the reference carries, as the same `type` beside `allOf: [{ $ref }]`
    // does (`referenceSiblingsRejectNull`). A pointer reference stays,
    // marked so that the type it is settled to admits no `null` either.
    // A truthy `nullable` beside the `type` keeps the `null`: this reader
    // takes a flag that is not `true` for the flag, as it does below.
    const rejects = referenceSiblingsRejectNull(schema) && !(schema.nullable && schema.type);
    return rejects ? withoutNull(reference) : reference;
  }

  // Handle OAS 3.1 nullable type arrays: type: [string, null]
  if (Array.isArray(schema.type)) {
    const nonNullTypes = schema.type.filter((t: string) => t !== 'null');
    // type: ['null'] — only null, no real type
    if (nonNullTypes.length === 0) {
      return { kind: 'nullable', inner: { kind: 'primitive', type: 'unknown' } };
    }
    // Keep `parentModelName` through the unwrap so an inline object, map
    // value, or enum under a nullable field is qualified exactly like its
    // non-nullable twin — the inline-model extractor names it that way.
    if (schema.type.includes('null') && nonNullTypes.length === 1) {
      return asNullable(
        schemaToTypeRef(
          derivedCopy({ ...schema, type: nonNullTypes[0], nullable: false }, schema),
          contextName,
          parentModelName,
          siblingProperties,
          reservedNames,
        ),
      );
    }
    // Multiple non-null types → union of one variant per type the schema is
    // read as (`typeListCopies`): each per-type copy keeps the keywords that
    // apply to an instance of its type and is left out when the schema's
    // composition admits none of it (`typeListCopy`; #616), a type two
    // copies are typed alike as is one variant (`dedupeTypeRefs`), and a
    // single variant is the type itself: `{ type: ['object', 'string'],
    // allOf: [{ $ref: Owner }] }` is `Owner | string`, or `Owner` when
    // `Owner` is `type: 'object'` — not `Owner | Owner`. The schema's
    // limits are the union's (`schemaToTypeRef` attaches them to it), not
    // each variant's: a variant is the same schema read as one of its
    // types, so the limits are read from the union, once, for whichever
    // type the value takes (#545) — or, once the list collapses to one
    // variant, from that type where it can carry them: a model or enum
    // reference carries none, as the same limits beside a bare `$ref` carry
    // none (Greptile, #616 review: `items: { type: ['object', 'string'],
    // allOf: [{ $ref: Owner }], minProperties: 2 }` is `Owner[]`, as
    // `items: { allOf: [{ $ref: Owner }], minProperties: 2 }` is). The
    // variants are built without them (`buildTypeRef`) and carry none a
    // level below the copy wrote either — an `allOf` member's at any depth,
    // a `$ref` member's component's, a nullable wrapper's branch's: the
    // site's too, taken off whatever the copy was built as
    // (`typeListVariants`; #711: `allOf: [{ items, minItems: 2 }]` beside
    // `['array', 'string']` had `{ minItems: 2 }` on the array variant as
    // well as on the union); what they nest — items, values — carries its
    // own. A list that collapses to one variant is that type as its copy
    // alone is built, limits and all.
    // Each per-type copy stands for the schema it was spread from
    // (`derivedCopy`), so a merge the schema carries (`allOf` beside `type:
    // ['object', 'string']`) is the one the extractor is building for the
    // schema itself (`materializingMergedAllOfName`; #566 review).
    if (nonNullTypes.length > 1) {
      const copies = typeListCopies(schema);
      const { variants, limits } = typeListVariants(
        copies.map((copy) => buildTypeRef(copy, contextName, parentModelName, siblingProperties, reservedNames)),
        copies.map((copy) => String(copy.type)),
      );
      const ref: TypeRef =
        variants.length === 1 ? withTypeConstraints(variants[0]!, limits) : typeListUnion({ kind: 'union', variants });
      return schema.type.includes('null') ? asNullable(ref) : ref;
    }
  }

  // Handle OAS 3.0 nullable flag. The copy stands for the schema it was
  // spread from (`derivedCopy`), as the extractor's strip of the same
  // wrapper does, so both meet one key for a merge under it.
  if (schema.nullable && schema.type) {
    return asNullable(
      schemaToTypeRef(
        derivedCopy({ ...schema, nullable: false }, schema),
        contextName,
        parentModelName,
        siblingProperties,
        reservedNames,
      ),
    );
  }

  // From here on the nullable wrappers are gone. `properties` written beside
  // a typing `allOf`/`oneOf`/`anyOf` are folded into it (the extractors
  // dispatch on the same fold, through `unwrapNullableSchema`), the variants
  // that cannot take them reported, and then one classification decides
  // which keyword types the schema — the same one the inline-model
  // extractors dispatch on, so the models they build are the ones referenced.
  // A schema no branch below types is `unknown` — decided by
  // `typesAsUnknown`, the one answer a reader that must know before typing
  // asks (`bodyTypesAsUnknown`, for the primary response) — with a warning for a
  // shape the parser does not read; an empty `{}` describes nothing on
  // purpose and is not reported. A `type: 'array'` that declares no `items`
  // is such a shape to a caller that hands it in. `parseSpec` hands in none
  // since workos/oagen#866: it writes `items: {}` into each one before a
  // reader runs (`arraysWithItems`), so a document's array without `items`
  // comes to the array branch below and is `unknown[]`, with no warning.
  if (typesAsUnknown(schema)) {
    if (contextName && !describesNothing(schema)) {
      console.warn(`[oagen] Warning: Unknown schema shape treated as unknown (context: ${contextName})`);
    }
    return { kind: 'primitive', type: 'unknown' };
  }

  warnOnUncarriedProperties(schema, contextName, parentModelName);
  warnOnUnreadUnion(schema, contextName, parentModelName);
  schema = foldSiblingProperties(schema);
  const inlineKind = classifyInlineSchema(schema);

  // Handle allOf, read the one way every site reads it (`readInlineAllOf`):
  // a merged model — a `$ref` member augmented by an inline object member,
  // or inline members one of which declares properties, a `oneOf`/`anyOf`
  // member's inline object variants included — which `materializeMergedAllOf`
  // builds under this very name; a lone member, or the one member that
  // types the schema beside members that only annotate or limit it — a
  // union member included, whatever its variants declare (#732) —
  // unwrapped; or a plain reference to the first `$ref` member.
  if (inlineKind === 'allOf' && schema.allOf) {
    const reading = readInlineAllOf(schema.allOf, schema);
    if (reading === 'merged') {
      // A merge the extractor is building a model for on the path to this
      // one — the conjunction a component that extends itself through a
      // field its inline member redeclares owns in every merge — is that
      // model: the re-entry under this name would build nothing (#566).
      const building = materializingMergedAllOfName(schema);
      const merged: TypeRef = {
        kind: 'model',
        name: building ?? qualifyInlineModelName(toPascalCase(contextName ?? 'UnknownModel'), parentModelName),
      };
      // The model carries the merged fields and no wrapper, so the
      // reference carries the `null` the merge admits: exactly when every
      // member that types it does (`allOfAdmitsNull`), as the same members
      // conjoined from two declarations of one property admit it (#676: a
      // merge was the bare model whatever its members admitted, so `{
      // allOf: [{ $ref: Owner }, { $ref: Tag }] }` over two nullable
      // components was `PetOwner` where two members declaring `owner` gave
      // `nullable<PetOwner>`).
      return allOfAdmitsNull(schema) ? { kind: 'nullable', inner: merged } : merged;
    }
    if (reading === 'reference') {
      const refItem = allOfReferenceMember(schema);
      // `'reference'` is only read with a `$ref` member among the members an
      // `allOfTypesSchema` admits, so one is found here. The reference
      // carries the component's own `null`, unless the `allOf` vetoes it
      // (`withoutVetoedNull`; #716: `{ allOf: [{ $ref: Owner }, { not: {
      // type: 'null' } }] }` over a nullable `Owner` was `nullable<Owner>`).
      // And the types the component's type list names, less those the
      // schema's own `type` does not admit (`narrowedToOwnType`; #730).
      if (refItem) {
        const reference = schemaToTypeRef(refItem, contextName, parentModelName);
        return withoutVetoedNull(schema, narrowedToOwnType(schema, reference));
      }
    } else {
      // A single member, or the one member that types the schema beside
      // members that only annotate or limit it, its items documented by a
      // member's `items` that declare no type (`annotatedTypingMember`;
      // #555), unwrapped. The wrapper is the schema the document wrote, and
      // those members are part of it (`allOfWrapperLayer`), so its
      // documentation rides onto the member — an inline enum lifted from it
      // carries the wrapper's `description` and link (`withWrapperDocs`),
      // and a model built from it the wrapper's link (`unwrappedAllOfMember`).
      // The member's `null` is the schema's too, unless the `allOf` vetoes
      // it (`withoutVetoedNull`; #716). A member that is a type list is the
      // union of its types, less those the schema's own `type` does not
      // admit, as a `$ref` member's component is (`narrowedToOwnType`; #730).
      const member = schemaToTypeRef(
        withWrapperDocs(annotatedTypingMember(schema), allOfWrapperLayer(schema)),
        contextName,
        parentModelName,
        siblingProperties,
        reservedNames,
      );
      return withoutVetoedNull(schema, narrowedToOwnType(schema, member));
    }
    // Unreachable: `allOfTypesSchema` admits only the three readings above.
    // An `allOf` of bare limits is classified from the schema's own keywords.
  }

  // Handle oneOf / anyOf → Union or Nullable
  // Valid OAS 3.1: properties can have { oneOf: [{ type: object }, { type: 'null' }] }
  // without a wrapping `type` field.
  if (inlineKind === 'union') {
    const compositionKind: 'oneOf' | 'anyOf' = schema.oneOf ? 'oneOf' : 'anyOf';
    const rawVariants: SchemaObject[] = schema.oneOf ?? schema.anyOf ?? [];

    // Check for nullable pattern: oneOf: [realType, { type: 'null' }]. Every
    // `null` variant is set aside, however many and however spelled
    // (`isNullSchema`), as `nullableUnionBranch` sets them aside. OAS 3.0
    // `nullable: true` beside the union stands for one, which a 3.0
    // document cannot write (`unionFlaggedNullable`): `{ oneOf: [{ type:
    // 'string' }, { type: 'integer' }], nullable: true }` is
    // `nullable<union<string | integer>>` and a flagged union of one
    // variant the nullable wrapper around it, so the union written inline
    // admits `null` by the spellings a `$ref` to it as a component does
    // (`isNullableUnionSchema`; #677: the flag was read only beside a
    // `type`, which the unwrap above has consumed by now, and dropped here).
    const nonNullVariants = rawVariants.filter((v) => !isNullSchema(v));
    const hasNull = nonNullVariants.length < rawVariants.length || unionFlaggedNullable(schema);

    // Collapse an oneOf/anyOf whose non-null variants are all string-const
    // schemas into a single enum. This turns patterns like
    //   provider: { oneOf: [{ const: "AppleOAuth" }, { const: "GitHubOAuth" }, ...] }
    // into a proper enum type with one member per variant instead of a
    // structurally-opaque union of literal refs. Each member keeps its
    // variant's `description` and `deprecated` (`constUnionEnumMembers`), the
    // way the same `oneOf` under `components.schemas` does (`extractEnum`).
    // An `enum:` list beside the union restricts the members and `null`
    // alike, through the two helpers the component path reads
    // (`constUnionEnumMembers`, `enumListAdmitsNull`), whatever it leaves:
    // one member is an enum of that member, none an enum with no members —
    // the component's answers — never the union of every const the list
    // forbade, nor the nullable literal the single-variant unwrap below would
    // make of `oneOf: [a, null]` when the list forbids `null`; so this is
    // decided first. Without a list, a union of fewer than two consts keeps
    // the shape the branches below give it (a lone const beside
    // `type: 'null'` is a nullable literal).
    // Whether this union is such an enum is the one decision the predictor
    // that reserves enum names before typing reads too (`inlineEnumSpelling`).
    const constUnion = inlineEnumSpelling(schema);
    if (constUnion?.spelling === 'const-union') {
      const enumRef = buildSyntheticEnumRef(
        constUnion.members,
        contextName,
        parentModelName,
        schema.externalDocs,
        schema.description,
        extensionsOf(schema, SCHEMA_CONSUMED_EXTENSIONS),
      );
      // An `enum:` list beside the union that leaves `null` out forbids it,
      // whatever the `type: 'null'` variant says (`enumListAdmitsNull`). The
      // OAS 3.0 flag admits `null` whatever the list says — the one answer
      // the pin walk reads too (`constUnionAdmitsNull`).
      return constUnionAdmitsNull(schema) ? { kind: 'nullable', inner: enumRef } : enumRef;
    }

    if (hasNull && nonNullVariants.length === 1) {
      // Nullable single type — unwrap as nullable. `asNullable` keeps a
      // `$ref` to an already-nullable enum component from double-wrapping.
      // The wrapper's `description` and link ride onto the branch
      // (`withWrapperDocs`), so an inline enum under a nullable wrapper lifts
      // with the wrapper's text and link; the model the extractor builds from
      // the same branch takes the wrapper's link (`unwrapNullableField`).
      return asNullable(
        schemaToTypeRef(
          withWrapperDocs(nonNullVariants[0], schema),
          contextName,
          parentModelName,
          siblingProperties,
          reservedNames,
        ),
      );
    }

    // The inline object variants' model names, decided once for this TypeRef
    // and every extractor (`nameInlineVariants`): variant 0's bare qualified
    // field name, a const prefix, a title, a distinguishing property or a
    // counter — or, for a title-mapped `oneOf` (3. below), the title itself
    // — never a name a sibling property mints. Computed first because the
    // derived discriminator mappings below are read from it, so a mapping
    // can only point at a model that exists.
    const inlineVariantNames = nameInlineObjectVariants(
      schema,
      contextName,
      parentModelName,
      siblingProperties,
      reservedNames,
    );

    // The variants as a named union reads them (`unionMembers`): an inline
    // object variant named by its model, a `$ref` variant by its component,
    // with its const read from that component, and a variant wrapping one
    // model `$ref` (`oneOf: [{ $ref: Bird }, { $ref: Song }]`, `Song` an
    // enum) through that reference (#568). Without a context name nothing is
    // extracted for an inline object variant (`nonObjectVariantContexts`),
    // so it is named by its title alone, as before naming.
    const componentSchemas = documentComponentSchemas();
    const members = unionMembers(
      schema,
      contextName === undefined ? NO_INLINE_NAMES : inlineVariantNames,
      componentSchemas,
    );

    // Resolve the discriminator, from the three sources each inline union
    // reads (`inlineUnionDiscriminator`: 1. to 3.). The mapping names an inline
    // variant by the name `nameInlineVariants` gave it — its title
    // (`Circle`, `Square`) unless that is taken, else a const prefix
    // (`ApiKeyCreatedData.owner`: `ApiKeyCreatedDataOwner`,
    // `UserApiKeyCreatedDataOwner`) — so the extracted model and the
    // mapping agree.
    const resolvedDiscriminator = inlineUnionDiscriminator(schema, members, componentSchemas);

    // Build variants. An inline object variant is referenced by the name its
    // extracted model carries (`inlineVariantNames`); a discriminator mapping
    // entry substitutes for it only when the spec's own `mapping:` (1.) names
    // the variant, since the derived mappings (2.–3.) are read from the same
    // names. Falling back to `schemaToTypeRef` instead would hand every
    // inline variant the same parent-derived name (e.g. `ApiKeyOwner`),
    // collapsing the union onto one repeated model ref while the extractor
    // emits `ApiKeyOwner`, `UserApiKeyOwner`, ... for them.
    // The named ref replaces only the `object` member of what `schemaToTypeRef`
    // would build for the variant: a nullable variant (`['object', 'null']`,
    // OAS 3.0 `nullable: true`) keeps its wrapper, and a multi-type variant
    // (`['object', 'string']`) keeps its other alternatives in a union — see
    // `inlineVariantTypeRef`. The extractor emits the model under the same
    // name in every case, and a multi-type variant's other members are named
    // from that model, not from the mapping, so their items resolve.
    const variants: TypeRef[] = [];
    // Every other variant that mints a name — an array or map, a nested
    // union, a nullable wrapper around an object, an `allOf`, an inline enum
    // — is typed under the context `nonObjectVariantContexts` gives it, so
    // the models and enums it mints never share a name with an object
    // variant of the same union, which keeps the field's own name, nor with
    // another such variant's. The extractors re-enter with the same contexts.
    const variantContexts = nonObjectVariantContexts(
      contextName,
      rawVariants,
      siblingProperties,
      parentModelName,
      inlineVariantNames,
      reservedNames,
    );
    for (const v of nonNullVariants) {
      const inlineName = inlineVariantNames.get(v);
      if (inlineName) {
        const mappedName = resolvedDiscriminator ? mapVariantToDiscriminatorEntry(v, resolvedDiscriminator) : null;
        // The variant's own limits ride on the union of a multi-type variant
        // (#545), attached by `inlineVariantTypeRef` for every site.
        variants.push(inlineVariantTypeRef(v, inlineName, mappedName ?? inlineName));
      } else {
        // A union of one variant stays a union, but it is the schema the
        // document wrote for its variant: the variant is typed with the
        // union's documentation by the one wrapper rule (`withWrapperDocs`),
        // so an inline enum it lifts to documents itself as under a nullable
        // wrapper. The lookups read the variant as written. A reader that
        // follows this decision without typing — a request body's doc text —
        // takes it from `loneUnionVariant`.
        const typed = nonNullVariants.length === 1 ? withWrapperDocs(v, schema) : v;
        const entry = variantContexts.get(v);
        variants.push(
          entry
            ? schemaToTypeRef(typed, entry.context, parentModelName, undefined, entry.reserved)
            : schemaToTypeRef(typed, contextName, parentModelName),
        );
      }
    }
    // An explicit entry written as a pointer is settled to the model the
    // pointed schema is built as — with the variant written as that
    // pointer, or on its own (`deferPointerMappingEntries`; #539, #619):
    // its stripped target names no variant. So is the entry a derived
    // mapping (2.–3.) holds for a variant written as a pointer
    // (`deferDerivedPointerEntries`; #682).
    if (resolvedDiscriminator) {
      deferInlineUnionMappingEntries(schema, members, variants, resolvedDiscriminator, componentSchemas);
    }
    const union: TypeRef = {
      kind: 'union',
      variants,
      compositionKind,
      ...(resolvedDiscriminator ? { discriminator: resolvedDiscriminator } : {}),
    };
    return hasNull ? { kind: 'nullable', inner: union } : union;
  }

  // Handle a schema that admits one value → the type of that value, by the
  // one reading of both keywords that say so (`constTypeRef`): the literal
  // of a string, number or boolean, `nullable<unknown>` for `null`, an array
  // or map of `unknown` for an array or object.
  if (inlineKind === 'const') {
    const pinned = constTypeRef(schema.const);
    if (pinned) return pinned;
  }
  // A single-value `enum:` list is the OAS 3.0 spelling of a `const` and is
  // typed as that `const` is (`loneEnumValue`; #667: the value was kept only
  // when a number and was the literal of its string form otherwise, so
  // `enum: [true]` was `'true'` and `enum: [{ a: 1 }]` `'[object Object]'`).
  // A `null` member of an inline `enum:` marks nullability, not a value.
  // Strip it before deciding literal-vs-enum, and wrap the result so a
  // bare `type: 'string', enum: ['a', null]` is nullable even without a
  // `type: [..., 'null']` array (the array branch above already wrapped
  // us when present; `asNullable` keeps that from doubling up). A list of
  // nothing but `null` admits `null` alone, as `const: null` does.
  const enumAdmitsNull = schema.enum !== undefined && nonNullEnumValues(schema.enum).length !== schema.enum.length;
  if (inlineKind === 'enum') {
    const pinned = constTypeRef(loneEnumValue(schema.enum));
    if (pinned) return enumAdmitsNull ? asNullable(pinned) : pinned;
  }

  // Handle enum — the `enum-list` spelling of the one decision the predictor
  // that reserves enum names before typing reads too (`inlineEnumSpelling`);
  // a list that admits one value alone was typed as that value above.
  if (inlineEnumSpelling(schema)?.spelling === 'enum-list') {
    // Named by the one rule every inline enum follows (`inlineEnumName`):
    // qualified by the parent with its list-item markers stripped, no
    // redundant prefix, the project's `schemaNameTransform` applied. The
    // schema's `description`, link and extensions and each value's
    // `x-enum-descriptions` / `x-enumDescriptions` entry are recorded against
    // the ref so the lifted `Enum` carries them (`collectInlineEnumFromRef`);
    // the nullable unwraps above spread the schema, so a wrapped enum's text,
    // link and keys reach here too.
    const enumRef = inlineEnumRef(
      inlineEnumName(contextName, parentModelName),
      enumListMembers(schema) ?? [],
      schema.externalDocs,
      schema.description,
      extensionsOf(schema, SCHEMA_CONSUMED_EXTENSIONS),
    );
    return enumAdmitsNull ? asNullable(enumRef) : enumRef;
  }

  // Handle array — pass parentModelName through to qualify inline items. The
  // items' context is the field itself, or `<field>_item` when a sibling
  // property would take the singular name (`elementContextName`), so an
  // inline object item is `<Parent><Field>` or `<Parent><Field>Item`. The
  // items get no sibling set of their own (they are not a property), but a
  // union among them must still step around the models the field's siblings
  // mint, so that set is handed down (`reservedNamesFor`), exactly as the
  // extractor passes it into its items re-entry.
  if (inlineKind === 'array') {
    const reserved = reservedNamesFor(contextName, siblingProperties, parentModelName, reservedNames);
    const prefixItems = tupleEntries(schema, contextName, parentModelName, siblingProperties).map(([name, item]) =>
      schemaToTypeRef(item, name, parentModelName, undefined, reserved),
    );
    const noTail = prefixItems.length > 0 && namedSchema(schema.items) === false;
    const items: TypeRef =
      !noTail && schema.items
        ? schemaToTypeRef(
            schema.items,
            elementContext(contextName, 'item', siblingProperties, parentModelName, schema.items),
            parentModelName,
            undefined,
            reserved,
          )
        : { kind: 'primitive', type: 'unknown' };
    const closed = noTail || (prefixItems.length > 0 && isUntypedTail(items) && closedByLimit(schema));
    return {
      kind: 'array',
      ...(prefixItems.length > 0 && { prefixItems }),
      ...(closed && { closed: true }),
      items,
    };
  }

  // Handle object → ModelRef (if it has properties, it's a named model reference,
  // with `type: 'object'`, no `type`, or a type list naming `object`).
  // When additionalProperties is also present, we still return a ModelRef so the
  // named properties are preserved. The extractModel path will pick up the extra
  // properties as a catch-all map field named `additionalProperties`.
  if (inlineKind === 'object') {
    const baseName = toPascalCase(contextName ?? 'UnknownModel');
    return {
      kind: 'model',
      name: qualifyInlineModelName(baseName, parentModelName),
    };
  }

  // Handle freeform object with additionalProperties or patternProperties → Map<string, T>
  // The value schema is typed with the field's own `contextName` and
  // `parentModelName`, exactly like array items, so an inline object value is
  // referenced as `${Parent}${SingularField}` (`layers` on
  // `CreateDrawingRequest` → `CreateDrawingRequestLayer`) and the inline-model
  // extractor (`extractInlineModelsFromProperties`) emits a model of that name.
  // When a sibling property would take that singular name the values use
  // `<field>_value` instead (`<Parent><Field>Value`, see `elementContextName`).
  if (inlineKind === 'map') {
    // `mapValueSchema` picks the value schema in this branch's precedence: a
    // non-empty `additionalProperties` object, else the first
    // `patternProperties` entry; `additionalProperties: {}` or `true` means
    // "any value" and stays unknown.
    let valueType: TypeRef = { kind: 'primitive', type: 'unknown' };
    const valueSchema = mapValueSchema(schema);
    if (valueSchema) {
      const valueContext = elementContext(contextName, 'value', siblingProperties, parentModelName, valueSchema);
      // Like array items: the field's sibling reservations reach the values.
      valueType = schemaToTypeRef(
        valueSchema,
        valueContext,
        parentModelName,
        undefined,
        reservedNamesFor(contextName, siblingProperties, parentModelName, reservedNames),
      );
    }
    return {
      kind: 'map',
      valueType,
    };
  }

  // Handle primitives
  const typeStr = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (typeStr && PRIMITIVE_TYPES[typeStr]) {
    return {
      kind: 'primitive',
      type: PRIMITIVE_TYPES[typeStr],
      ...(schema.format ? { format: schema.format } : {}),
    };
  }

  // Unreachable: every shape no branch above types was answered at the top
  // (`typesAsUnknown` holds exactly for those).
  return { kind: 'primitive', type: 'unknown' };
}

/** The `type` keywords `schemaToTypeRef` reads as a primitive, and the primitive each becomes. */
const PRIMITIVE_TYPES: Record<string, 'string' | 'integer' | 'number' | 'boolean'> = {
  string: 'string',
  integer: 'integer',
  number: 'number',
  boolean: 'boolean',
};

/** An empty schema — `{}`, or one with annotations only: none of the keywords that type a schema. */
function describesNothing(schema: SchemaObject): boolean {
  return (
    !schema.type &&
    !schema.$ref &&
    !schema.oneOf &&
    !schema.anyOf &&
    !schema.allOf &&
    !schema.enum &&
    !schema.properties &&
    !schema.items
  );
}

/**
 * Whether `schemaToTypeRef` types `schema` as the bare `unknown` primitive,
 * decided without typing it — the one answer, which `schemaToTypeRef`
 * itself returns on, so a reader that must know before a body is typed
 * (`bodyTypesAsUnknown`, choosing the primary response, which asks here
 * only where classification ends on `schemaToTypeRef`) never disagrees
 * with the type it then gets. It holds for a schema no branch of `schemaToTypeRef`
 * types: no `$ref`; no type list except one naming a single type without
 * `null` (an empty list is `nullable<unknown>`, `null` beside one type is
 * nullable) or several types each of whose per-type copies is such a
 * schema (`typeListCopies`: the copies the list's composition admits,
 * typed alike as one, so `['weird', 'weirder']` is `unknown` and
 * `['string', 'integer']` a union; #616); no `nullable: true` beside a
 * `type`; then, once sibling properties are folded into a typing
 * composition (`foldSiblingProperties`), a classification of `other`
 * (`classifyInlineSchema`: no composition, union, `const`, `enum`, array,
 * object or map) with no primitive `type` — `{}`, `{ nullable: true }`, a
 * `type` no rule knows, `type: 'array'` without `items`, a bare
 * `additionalProperties` without `type: 'object'` — or an `allOf` member
 * read as the schema itself (`readInlineAllOf`: `'unwrapped'` — a lone
 * member, or the one typing member beside annotating ones:
 * `allOfTypingMember`) that is such a schema. Warns about nothing.
 *
 * The answer for `type: 'array'` without `items` is for a caller that hands
 * that schema in. `parseSpec` hands in none since workos/oagen#866: it
 * writes `items: {}` into each array schema that declares no `items` before
 * a reader runs (`arraysWithItems`), because the two spellings say the same
 * thing. Thus a document's array without `items` is `unknown[]`, and no
 * reader asks this function about it.
 */
export function typesAsUnknown(schema: SchemaObject): boolean {
  if (schema.$ref) return false;
  if (Array.isArray(schema.type)) {
    const nonNullTypes = schema.type.filter((t: string) => t !== 'null');
    if (nonNullTypes.length === 0 || schema.type.includes('null')) return false;
    // Several types: the union of their copies, bare `unknown` exactly when
    // every copy is — the copies the composition admits, one of each type
    // (`typeListCopies`; #616).
    if (nonNullTypes.length > 1) return typeListCopies(schema).every((copy) => typesAsUnknown(copy));
  }
  if (schema.nullable && schema.type) return false;
  const folded = foldSiblingProperties(schema);
  const kind = classifyInlineSchema(folded);
  if (kind === 'allOf' && folded.allOf) {
    return readInlineAllOf(folded.allOf, folded) === 'unwrapped' && typesAsUnknown(annotatedTypingMember(folded));
  }
  if (kind !== 'other') return false;
  const typeStr = Array.isArray(folded.type) ? folded.type[0] : folded.type;
  return !(typeStr && PRIMITIVE_TYPES[typeStr]);
}

import {
  allOfReferenceMember,
  allOfTypingMember,
  allOfWrapperLayer,
  annotatedTypingMember,
  annotatingAllOfMembers,
  buildInlineModel,
  collectProperties,
  combineDeclarations,
  conjoinsObjectMember,
  declarationKeywords,
  declareProperty,
  declareVariant,
  declaresInlineProperties,
  declaresType,
  elementContextName,
  tupleEntries,
  extractInlineModelsFromProperties,
  extractInlineModelsFromSchemas,
  extractInlineObjectModels,
  firstFreeElementContext,
  isContestedTitle,
  isInheritedModelRef,
  LIFTED_DECLARATION_KEYWORDS,
  mapValueSchema,
  markContestedTitles,
  materializingMergedAllOfName,
  readAllOfReference,
  readInlineAllOf,
  readsNamedSchemasInPlace,
  unionOfDeclarations,
  unwrappedAllOfMember,
  writtenTypingMember,
  agreedExtensions,
  withAgreedExtensions,
  type MintedInlineName,
  mintedChildNameEntries,
  mintedInlineNameEntries,
  mintedInlineNames,
  modelFingerprint,
  type PropertyDeclarations,
  extendsParentName,
  qualifyInlineModelName,
  recordLiftedFieldModel,
  reservedInlineNames,
  resetCombinedDeclarations,
  resetInheritedModelRefs,
  resetSplicedSchemas,
  schemaShapeKey,
  spliceNestedAllOf,
  splicedAllOfMembers,
  typingReferences,
  stableStringify,
  unsplicedAllOf,
} from './inline-models.js';

export { qualifyInlineModelName, extractInlineModelsFromSchemas } from './inline-models.js';
