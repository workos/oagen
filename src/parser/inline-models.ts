import type {
  Constraints,
  EnumRef,
  Extensions,
  ExternalDocs,
  Model,
  ModelRef,
  Field,
  TypeRef,
  UnionType,
} from '../ir/types.js';
import { collectModelRefs, collectModelTypeRefs, renameTypeRefModels, walkTypeRef } from '../ir/types.js';
import { NAMED_SCHEMA_MAPS, SCHEMA_KEYWORDS, SCHEMA_LIST_KEYWORDS, schemaShape } from '../utils/schema-shape.js';
import { copyObjectLimits } from '../ir/declared-schema.js';
import { isCatchAllField } from '../ir/body-field.js';
import { toPascalCase, stripListItemMarkers, singularizeTrailingWord } from '../utils/naming.js';
import type { ComponentCatchAll, ComponentOrigin, ModelProvenance, SchemaObject } from './schemas.js';
import {
  buildFieldFromSchema,
  buildsComponentModel,
  catchAllFieldOf,
  catchAllValuesOf,
  classifyInlineSchema,
  componentCatchAll,
  componentPropertyLedger,
  declaresCatchAllValues,
  admits,
  componentSchemaOf,
  componentUnionDispatches,
  axisDiscriminatorOf,
  carryTypeListMarks,
  handedPastRef,
  documentComponentSchemas,
  documentRefSiblings,
  declaredComponentProperty,
  declareUnder,
  landingOrigin,
  newAllOfProvenance,
  noteLanding,
  noteRequired,
  provenanceOf,
  withProvenance,
  nonObjectVariantContexts,
  unionAxesOf,
  unionTypesSchema,
  wrapperDiscriminatorWithin,
  constraintsEntry,
  deprecatedEntry,
  extractConstraints,
  allOfModelConstraints,
  withObjectLimits,
  isComponentModelRef,
  markComponentModelRef,
  nullVote,
  schemaAdmitsNull,
  arraySchemaOf,
  implicitArrayItems,
  admitsNoItemFrom,
  evaluatesEachItem,
  tuplePrefix,
  namedArraySchemaOf,
  mapSchemaOf,
  fieldSettings,
  combinedKeywords,
  schemaConstraints,
  declaresNull,
  mergeDeclaresNull,
  derivedCopy,
  isInlineObjectSchema,
  isArraySchema,
  isNullSchema,
  isReadableSchema,
  isDeclaredProperty,
  isSchemaObject,
  namedSchema,
  nullableAxisBranch,
  unionFlaggedNullable,
  unwrapNullableField,
  unwrapNullableSchema,
  withWrapperDeprecation,
  withWrapperDocs,
  formatKeyword,
  wrapperFormatEntry,
  nameInlineVariantEntries,
  nameInlineVariants,
  resolveSchemaName,
  sourceDeclaration,
  titleMappedVariantNames,
  typedDeclaration,
  typeNamesNull,
  typesItself,
  variantMemberSchemas,
  foldSiblingProperties,
  foldedVariantOrigin,
  withNullVariant,
} from './schemas.js';
import { externalDocsEntry, readExternalDocs } from './external-docs.js';
import { SCHEMA_CONSUMED_EXTENSIONS, extensionsOf, schemaExtensionsEntry } from './extensions.js';
import { copyInlineEnumMeta, shapeWithEnumFlags } from './enum-members.js';
import { readDiscriminator } from './union-shape.js';
import {
  carryDeferredMappingEntries,
  componentKeyOf,
  isPendingSchemaRef,
  markPendingSchemaRef,
  pendingNullVetoed,
  pendingSiteFormatOf,
  pendingSiteLimitsOf,
  recordPendingNullVeto,
  recordPendingSiteFormat,
  recordPendingSiteLimits,
  schemaRefTarget,
  schemaRefTokens,
} from './schema-refs.js';
import { componentResponseBody } from './operations.js';
import { readSchemaSites, type SiteDirection } from './schema-sites.js';
import type { SiblingDocs } from './reference-objects.js';

/**
 * Whether `baseName` already carries `cleanParent` as its leading part and
 * adds something after it (`PetOwner` or `PetsItem` under `Pet`), so that
 * qualifying it would only double the parent (`PetPetOwner`). A name that is
 * the parent's own (`Reply` under `Reply`, `Pet` under `Pet`) adds nothing
 * and is not one: it is qualified like any other field's, never left as the
 * name the component holds (workos/oagen#621). The one test for every
 * inline name minted under a parent — a model's (`qualifyInlineModelName`)
 * and an enum's (`inlineEnumName`, `mintedInlineNameEntries`).
 */
export function extendsParentName(baseName: string, cleanParent: string): boolean {
  return baseName.length > cleanParent.length && baseName.startsWith(cleanParent);
}

/**
 * Qualify an inline model name with the parent schema name.
 * If `parentName` is provided and the field name doesn't already start with
 * the parent and add something after it (`extendsParentName`: Pet + PetOwner
 * → PetOwner), the result is `${parentName}${PascalField}` with the trailing
 * word singularized (e.g., Connection + Domains → ConnectionDomain). A field
 * named like its parent is qualified too — Reply + Reply → ReplyReply, as
 * Reply + Replies names its items on its own (beside each other the field
 * holds ReplyReply and the items step to ReplyRepliesItem) — never left as
 * the parent's own name, which the component holds (workos/oagen#621).
 */
export function qualifyInlineModelName(baseName: string, parentName?: string): string {
  if (!parentName) return baseName;
  // Strip ListItem/ByExternalId markers from parent name so inline model names
  // are clean, for response models as much as component ones.
  // e.g., ConnectionListItem + Domains → Connection + Domain = ConnectionDomain
  const cleanParent = stripListItemMarkers(parentName);
  if (extendsParentName(baseName, cleanParent)) return baseName;
  // Singularize the trailing PascalCase word of the combined name: the one
  // reading a nested error body's items and a `dataPath` hint's share
  // (`singularizeTrailingWord`, #665).
  return `${cleanParent}${singularizeTrailingWord(baseName)}`;
}

/**
 * The inline model or enum names `schemaToTypeRef` would mint for `schema`
 * typed under `contextName` with `parentModelName`; empty when it mints none
 * (a `$ref`, a primitive, an array or map of those). Mirrors the naming
 * branches of `schemaToTypeRef`: an inline object in any form it recognises
 * (`properties`, an `allOf` with object members) takes
 * `qualifyInlineModelName`; a `oneOf`/`anyOf` mints one model per inline
 * object variant, named exactly as the union references them
 * (`nameInlineVariants`: `DrawingLayer`, `DrawingLayerWithOpacity`, or
 * `CircleDrawingLayer` when every variant is titled); an inline enum, or a
 * `oneOf` of string consts that collapses into one, takes the parent-prefixed
 * enum name, which is never singularized; an array or map claims whatever its
 * items or values would.
 */
export function mintedInlineNames(
  contextName: string,
  schema: SchemaObject,
  parentModelName: string | undefined,
): string[] {
  return mintedInlineNameEntries(contextName, schema, parentModelName).map((entry) => entry.name);
}

/**
 * An inline name a schema mints, and whether it is context-free: a
 * title-mapped variant's title (`nameInlineVariantEntries`) is the same
 * whatever field, array or map the union sits under, where every other
 * inline name embeds the context it is typed under.
 */
export interface MintedInlineName {
  name: string;
  contextFree: boolean;
  /** The variant schema a union variant's name was minted for; `reservedInlineNames` compares shapes through it. */
  schema?: SchemaObject;
}

/**
 * The merged `allOf` schemas a deep walk (`mintedInlineNameEntries`) is
 * inside, re-entering their own properties as `materializeMergedAllOf`
 * does. One reached again is the same conjunction built once more
 * (`combinedDeclarations`), for which the extractor builds nothing
 * (workos/oagen#566), so the walk mints nothing for it either. Keyed as
 * `materializingMergedAllOf` is, by the declaration a schema stands for
 * (`sourceDeclaration`), so a merge under a nullable wrapper is met once
 * however often the wrapper is stripped. Empty between walks.
 */
const mintingMergedAllOf = new Set<SchemaObject>();

/**
 * `mintedInlineNames`, also telling for each name whether it is context-free.
 * `reserved` are the names the schema's unions must step around
 * (`nameInlineVariantEntries`), as `schemaToTypeRef` receives them for the
 * same schema (`reservedNames`); the sibling-reservation readers leave it
 * unset and read the names in isolation, while `nonObjectVariantContexts`
 * passes a variant's own set so the names it records are the ones taken.
 * `deep` follows each inline model's name with everything its own
 * properties mint under it (`mintedChildNameEntries`), so the names are the
 * whole tree the extractor builds — a merge the walk is already inside
 * minting nothing more (`mintingMergedAllOf`), as the extractor builds
 * nothing for it: `nonObjectVariantContexts` reads them so, and the sibling
 * readers read the top level only.
 */
export function mintedInlineNameEntries(
  contextName: string,
  schema: SchemaObject,
  parentModelName: string | undefined,
  reserved?: ReadonlySet<string>,
  deep = false,
): MintedInlineName[] {
  const s = unwrapNullableSchema(schema);
  // Dispatch on the one classification `schemaToTypeRef` uses, so the names
  // predicted here are the names it mints.
  const kind = classifyInlineSchema(s);
  if (kind === 'ref') return [];
  const base = toPascalCase(contextName);
  const withChildren = (entry: MintedInlineName, properties: SchemaObject['properties']): MintedInlineName[] =>
    deep ? [entry, ...mintedChildNameEntries(properties, entry.name, entry.contextFree)] : [entry];
  const modelName = (properties?: SchemaObject['properties']): MintedInlineName[] =>
    withChildren({ name: qualifyInlineModelName(base, parentModelName), contextFree: false }, properties);
  const enumName = (): MintedInlineName[] => {
    const cleanParent = parentModelName ? stripListItemMarkers(parentModelName) : undefined;
    return [
      {
        name: cleanParent && !extendsParentName(base, cleanParent) ? `${cleanParent}${base}` : base,
        contextFree: false,
      },
    ];
  };
  if (kind === 'allOf' && s.allOf) {
    // The one reading `schemaToTypeRef` makes of an `allOf` (`readInlineAllOf`).
    const reading = readInlineAllOf(s.allOf, s);
    if (reading === 'unwrapped') {
      return mintedInlineNameEntries(contextName, annotatedTypingMember(s), parentModelName, reserved, deep);
    }
    if (reading !== 'merged') return [];
    if (!deep) return modelName();
    // The merged model's own properties, as `materializeMergedAllOf` re-enters
    // them: a `$ref` member's stay its component's, unless an inline member
    // declares the property too and the two conjoin. A merge already on the
    // path of this walk mints nothing more, as the extractor types it as the
    // model it is building and builds nothing for the re-entry (#566).
    const declaration = sourceDeclaration(s);
    if (mintingMergedAllOf.has(declaration)) return [];
    mintingMergedAllOf.add(declaration);
    try {
      const own = mergeAllOfMembers(s, documentComponentSchemas()).properties.filter((p) => p.origin === null);
      return modelName(Object.fromEntries(own.map((p) => [p.name, p.schema])));
    } finally {
      mintingMergedAllOf.delete(declaration);
    }
  }
  const variants = kind === 'union' ? (s.oneOf ?? s.anyOf) : undefined;
  if (variants) {
    const nonNull = variants.filter((v) => !isNullSchema(v));
    if (nonNull.length >= 2 && nonNull.every((v) => typeof v.const === 'string')) return enumName();
    const variantEntries = nameInlineVariantEntries(s, modelName()[0]!.name, reserved);
    // Every other variant mints under the context `nonObjectVariantContexts`
    // gives it (read here without siblings but with the object variants'
    // names): `<context>_item` / `<context>_value` for an array or map, the
    // context itself or `<context>_variant_<n>` for a nested union, a nullable
    // object, an `allOf` or an inline enum — stepping around the names the
    // entry reserves — so a sibling that would take one of those names steps
    // around it. Read `deep`, they are the names the decision already read
    // under that context (`VariantContext.minted`).
    const objectVariantNames = new Map([...variantEntries].map(([variant, entry]) => [variant, entry.name]));
    const others = [
      ...nonObjectVariantContexts(contextName, nonNull, undefined, parentModelName, objectVariantNames, reserved),
    ].flatMap(([variant, entry]) =>
      deep
        ? entry.minted
        : mintedInlineNameEntries(entry.context, unwrapNullableSchema(variant), parentModelName, entry.reserved),
    );
    return [
      ...[...variantEntries].flatMap(([variant, entry]) =>
        withChildren({ ...entry, schema: variant }, variant.properties),
      ),
      ...others,
    ];
  }
  if (kind === 'const') return [];
  if (kind === 'enum') return (s.enum ?? []).filter((v) => v !== null).length >= 2 ? enumName() : [];
  if (kind === 'array') {
    const names = tupleEntries(s, contextName, parentModelName).flatMap(([name, item]) =>
      mintedInlineNameEntries(name, item, parentModelName, reserved, deep),
    );
    if (s.items) names.push(...mintedInlineNameEntries(contextName, s.items, parentModelName, reserved, deep));
    return names;
  }
  if (kind === 'object') return modelName(s.properties);
  if (kind === 'map') {
    const value = mapValueSchema(s);
    return value ? mintedInlineNameEntries(contextName, value, parentModelName, reserved, deep) : [];
  }
  return [];
}

/**
 * Everything the properties of the inline model `modelName` mint under it, at
 * any depth (`mintedInlineNameEntries`, `deep`), each property read in
 * isolation: the models its extraction builds below it. The properties of a
 * kept title's model (`contextFree`) are named from the title, so what they
 * mint is context-free too.
 */
export function mintedChildNameEntries(
  properties: SchemaObject['properties'],
  modelName: string,
  contextFree = false,
): MintedInlineName[] {
  return Object.entries(properties ?? {}).flatMap(([property, schema]) =>
    isDeclaredProperty(schema)
      ? mintedInlineNameEntries(property, schema, modelName, undefined, true).map((child) =>
          contextFree ? { ...child, contextFree } : child,
        )
      : [],
  );
}

/**
 * The inline names the other properties of an object mint
 * (`mintedInlineNameEntries`) which a `oneOf`/`anyOf` under `fieldName` must
 * not give one of its variants (`nameInlineVariants`): beside a
 * `shape_with_side` object, the `{ side }` variant of `shape` cannot become
 * `DrawingShapeWithSide`. Every context-dependent sibling name is reserved.
 * A context-free name — a title-mapped variant's title — names one shape
 * wherever it appears, so it is shared, not reserved, when this field gives
 * the same title a variant of the identical shape (`schemaShapeKey`:
 * documentation keywords ignored, property names verbatim — the rule array
 * items already use to share a singular sibling's model); a sibling giving
 * the same title a different shape, or one this field does not use, reserves
 * it, so this union's variant falls back to its context-qualified name. Each
 * sibling's names are read in isolation, without the reservations that
 * sibling would itself apply, so the set depends on sibling names and content
 * only, two unions beside each other cannot chase each other's names, and
 * the shape test is symmetric: when `Circle` means `{ radius }` on one side
 * and `{ diameter }` on the other, both fall back (`CircleDrawingShape`,
 * `CircleDrawingMarker`) and neither keeps the bare `Circle`. Empty without a
 * sibling set, as for a request body or response that is itself a union.
 *
 * Siblings are the one case decided here. A title two unions at different
 * depths of one root give different shapes — `shape` and `marker.shape` —
 * is decided before any union is named (`markContestedTitles`): such a
 * variant never keeps its title, so by the time its union is named the
 * title is not among the context-free names on either side.
 *
 * `catchAll` is the schema of the values of a component's catch-all field,
 * when `fieldName` is that field (`componentCatchAll`). The catch-all is no
 * property. So the titles of the field are read from `catchAll`, and a
 * property that has the name of the field is a sibling as each other is.
 */
export function reservedInlineNames(
  fieldName: string,
  siblings: ReadonlyMap<string, SchemaObject> | undefined,
  parentModelName: string | undefined,
  catchAll?: SchemaObject,
): ReadonlySet<string> {
  const reserved = new Set<string>();
  if (!siblings) return reserved;

  // The shape this field gives each title it would keep, in isolation.
  const ownShapes = new Map<string, string[]>();
  const fieldSchema = catchAll ?? siblings.get(fieldName);
  if (fieldSchema) {
    for (const own of mintedInlineNameEntries(fieldName, fieldSchema, parentModelName)) {
      if (!own.contextFree || !own.schema) continue;
      ownShapes.set(own.name, [...(ownShapes.get(own.name) ?? []), schemaShapeKey(own.schema)]);
    }
  }

  for (const [siblingName, siblingSchema] of siblings) {
    if (siblingName === fieldName && !catchAll) continue;
    for (const minted of mintedInlineNameEntries(siblingName, siblingSchema, parentModelName)) {
      if (!minted.contextFree) {
        reserved.add(minted.name);
        continue;
      }
      const shapes = ownShapes.get(minted.name);
      const siblingShape = minted.schema ? schemaShapeKey(minted.schema) : undefined;
      const identical = shapes !== undefined && siblingShape !== undefined && shapes.every((s) => s === siblingShape);
      if (!identical) reserved.add(minted.name);
    }
  }
  return reserved;
}

/** The validation shape of a schema, shared with the differ's subschema comparison. */
export function schemaShapeKey(schema: SchemaObject): string {
  return JSON.stringify(schemaShape(schema));
}

/** Field properties that document a field and nothing else — its text, link, examples and extensions — the part of `FIELD_DOC_KEYS` a fold that makes a kept model live reads from the live copy, as it reads the model's own `MODEL_DOC_KEYS` (`takeModelDocumentation`). */
const FIELD_TEXT_KEYS = [
  'description',
  'externalDocs',
  'example',
  'examples',
  'extensions',
] as const satisfies readonly (keyof Field)[];
/** Field properties that only document a field (`FIELD_TEXT_KEYS`, its extensions included) or say where it comes from (`inheritedFrom`, the base a field is taken from; #591, and #755 for the model of an inline `allOf`); two shapes that differ in these alone are one shape. */
const FIELD_DOC_KEYS: ReadonlySet<string> = new Set(['name', ...FIELD_TEXT_KEYS, 'inheritedFrom']);
/** Model properties that only document a model — its description, link and extensions — the part of `MODEL_IDENTITY_KEYS` a fold that makes a kept model live reads from the live copy (`takeModelDocumentation`). */
const MODEL_DOC_KEYS = ['description', 'externalDocs', 'extensions'] as const satisfies readonly (keyof Model)[];
/** Model properties outside its shape: the name, its documentation (`MODEL_DOC_KEYS`), its provenance (`bases`, the components the `allOf` a model is built from names — a component's own, #591, or one written inline, #755), and the fields (fingerprinted on their own). So two inline schemas of one name and one shape share a model whichever names a base, as an inline schema shares a component's: the definition kept keeps its own `bases`, as it keeps its own text. */
const MODEL_IDENTITY_KEYS: ReadonlySet<string> = new Set(['name', ...MODEL_DOC_KEYS, 'bases', 'fields']);

/**
 * Give `into` the documentation of `from`, a copy of its shape
 * (`shapeFingerprint`), at every place a model carries any: its own
 * (`MODEL_DOC_KEYS`), each field's (`FIELD_TEXT_KEYS`, read from the field
 * of the same name) and what each inline enum in a field's type or in a
 * variant lifts (`takeEnumDocumentation`) — a key `from` lacks removed.
 * Everything else stays `into`'s own: its name, flag, structure and
 * references — the field objects, their order, types, requiredness, flags,
 * limits and provenance (`inheritedFrom`, which goes with `bases`) — and
 * every model its fields name, since a nested inline model is a model of its
 * own, kept by its own flag. What a fold does to the definition it keeps
 * when it clears the model's own `deprecated` because a copy identical but
 * for that flag is live (`foldLiveCopy`) — the within-operation merge
 * (`extractResponses`, #630), the array items and secondary media-type
 * bodies of one operation's success entries (`materializeInlineSchema`,
 * #672) and the copies an owner refuses
 * (`settleRefusedCopies`, #441): the
 * shared model is then documented as its first live copy is, as the merge
 * passes keep a live copy's definition whole across operations
 * (`settleSharedNames`), so a text the deprecated copy wrote for the model
 * or for one of its fields never documents a model that is not (#673: a
 * deprecated `200` describing `name` as `Use nickname instead.` beside a
 * live `202` describing it as `The name.` left the first on a live `Pet`).
 */
export function takeModelDocumentation(into: Model, from: Model): void {
  takeKeys(into, from, MODEL_DOC_KEYS);
  const namesakeOf = namesakeReader(from);
  for (const field of into.fields) {
    const namesake = namesakeOf(field);
    if (!namesake) continue;
    takeKeys(field, namesake, FIELD_TEXT_KEYS);
    takeEnumDocumentation(field.type, namesake.type);
  }
  into.variants?.forEach((variant, index) => {
    const twin = from.variants?.[index];
    if (twin) takeEnumDocumentation(variant, twin);
  });
}

/**
 * Fold `copy` onto `kept`, a definition of its shape but for the model's own
 * `deprecated` (`shapeFingerprint`) that both resolve to: `kept` stays the
 * definition, its name, structure and references with it, and is live while
 * either is — when it is deprecated and `copy` is live, its flag is cleared
 * and it is documented as `copy` is (`takeModelDocumentation`); otherwise
 * nothing changes, so of several copies folded in order the first live one
 * documents the model and a deprecated one never does. Returns whether
 * `kept` went live. The one fold every site that keeps a definition for
 * copies that differ only in the flag applies: one operation's success
 * bodies that resolve to one name (`extractResponses`, #630), the array
 * items of those bodies and the secondary media-type bodies of its success
 * entries, which the shape registry settles (`materializeInlineSchema`,
 * #672), and the copies an owner refuses (`settleRefusedCopies`, #441).
 */
export function foldLiveCopy(kept: Model, copy: Model): boolean {
  if (!kept.deprecated || copy.deprecated) return false;
  delete kept.deprecated;
  takeModelDocumentation(kept, copy);
  return true;
}

/**
 * Gives a function that finds, for a field of a second model, the field of
 * `model` with the same name. A model can have two fields with the name
 * `additionalProperties`. The first is a property that the document names
 * so. The second is the catch-all field, which is the last field
 * (`Model.fields`). The first call with a name gives the first field of
 * that name, and the second call gives the second. Thus a caller reads the
 * property against the property, and the catch-all field against the
 * catch-all field (#918). A map from each name to one field gave the
 * catch-all field for the two. So two copies of one such inline object
 * were not one shape, and the second copy got a name of its own
 * (`PetOwner2`). Call the function one time for each field of the second
 * model, in the order of its fields.
 */
export function namesakeReader(model: Model): (field: Field) => Field | undefined {
  const fields = new Map<string, Field[]>();
  for (const field of model.fields) fields.set(field.name, [...(fields.get(field.name) ?? []), field]);
  const calls = new Map<string, number>();
  return (field) => {
    const place = calls.get(field.name) ?? 0;
    calls.set(field.name, place + 1);
    return fields.get(field.name)?.[place];
  };
}

/** Give `into` each of `keys` as `from` carries it, a key `from` lacks removed. */
function takeKeys<T extends object>(into: T, from: T, keys: readonly (keyof T)[]): void {
  for (const key of keys) {
    if (from[key] === undefined) delete into[key];
    else into[key] = from[key];
  }
}

/**
 * Give every inline enum in `into` what the enum at the same place in `from`
 * lifts — each member's description, and the enum's own text, link and
 * extensions (`copyInlineEnumMeta`) — the two types read in step: an
 * array's items, a nullable's inner type, a map's values and keys, a
 * union's variants by position. Two types of one shape (`shapeFingerprint`)
 * hold the same kinds in the same places and the same values in each enum;
 * where two disagree — another kind, another list of values — the walk
 * stops there and `into` keeps what it has. Only the side table is written:
 * the references stay `into`'s own objects, and a model reference is not
 * followed.
 */
function takeEnumDocumentation(into: TypeRef, from: TypeRef): void {
  switch (into.kind) {
    case 'enum': {
      if (from.kind !== 'enum' || !into.values || !from.values) return;
      const values = from.values;
      const sameValues = into.values.length === values.length && into.values.every((value, i) => value === values[i]);
      if (sameValues) copyInlineEnumMeta(from, into);
      return;
    }
    case 'array':
      if (from.kind === 'array') {
        for (const [i, item] of (into.prefixItems ?? []).entries()) {
          const other = from.prefixItems?.[i];
          if (other) takeEnumDocumentation(item, other);
        }
        takeEnumDocumentation(into.items, from.items);
      }
      return;
    case 'nullable':
      if (from.kind === 'nullable') takeEnumDocumentation(into.inner, from.inner);
      return;
    case 'map':
      if (from.kind !== 'map') return;
      takeEnumDocumentation(into.valueType, from.valueType);
      if (into.keyType && from.keyType) takeEnumDocumentation(into.keyType, from.keyType);
      return;
    case 'union': {
      if (from.kind !== 'union') return;
      const twins = from.variants;
      into.variants.forEach((variant, index) => {
        const twin = twins[index];
        if (twin) takeEnumDocumentation(variant, twin);
      });
      return;
    }
    case 'model':
    case 'primitive':
    case 'literal':
      return;
    default:
      return assertNeverRef(into);
  }
}
/** Model properties `modelStructureKey` reads with the reading options — the named-union parts, whose model references are read under `readModelName`. */
const MODEL_STRUCTURE_KEYS: ReadonlySet<string> = new Set(['variants', 'compositionKind', 'discriminator']);
/** Model properties outside `modelPropertiesKey`: the identity, the fields and the union structure, each read on its own. */
const MODEL_PROPERTY_KEYS_OMITTED: ReadonlySet<string> = new Set([...MODEL_IDENTITY_KEYS, ...MODEL_STRUCTURE_KEYS]);
/** `MODEL_PROPERTY_KEYS_OMITTED` and the model's own `deprecated`, which `modelPropertiesAdmit` reads on its own (`flagAdmits`); every other property is compared verbatim. */
const MODEL_ADMIT_KEYS: ReadonlySet<string> = new Set([...MODEL_PROPERTY_KEYS_OMITTED, 'deprecated']);

/**
 * Shape of a model, independent of field order, name and documentation:
 * every field's name, type, requiredness, limits, default and access flags,
 * plus the model's own limits, type parameters, variants and discriminator.
 * Types are read through `shapeWithEnumFlags`, so an inline enum's per-value
 * deprecation counts as its values do. Two schemas share a model only when
 * this agrees, so a body that repeats another's fields with a different
 * `minLength` or `minProperties`, or an enum member deprecated on one side
 * only, keeps its own model and its own limits. `schemaShapeKey` is the same
 * question asked of a schema before any model is built; this is asked of the
 * models, so two built by different paths (an ordinary object and a union
 * variant) compare the same way (`warnOnVariantNameClash`, the shape
 * registry in `materializeInlineSchema`, the response merge).
 */
export function modelFingerprint(model: Model): string {
  const fields = model.fields
    .map((field) => `${field.name}:${fieldShapeKey(field)}`)
    .sort()
    .join('|');
  return `${fields}#${modelShapeKey(model)}`;
}

/** A field's shape as `modelFingerprint` reads it: everything but its documentation, the type through `shapeWithEnumFlags`. */
function fieldShapeKey(field: Field): string {
  return stableStringify({ ...shapeProperties(field, FIELD_DOC_KEYS), type: shapeWithEnumFlags(field.type) });
}

/**
 * The properties of `field` that a shape key reads: each property that is
 * set and that is not in `omitted`. The result also says whether the field
 * is the catch-all field (`isCatchAllField`). Only the doc text of a field
 * says that, and a shape key does not read the doc text. The catch-all
 * field takes the keys that no property has. A property with the name
 * `additionalProperties` and a map type is one key. So the two are not one
 * shape, and an inline object with the one does not share a model with a
 * component that has the other (#918).
 */
function shapeProperties(field: Field, omitted: ReadonlySet<string>): Record<string, unknown> {
  return { ...omitKeys(field, omitted), ...(isCatchAllField(field) ? { catchAll: true } : {}) };
}

/**
 * `modelFingerprint` read without the model's own `deprecated`: the shape a
 * deprecated copy and a live one of one schema share. What a shape the SDK
 * sends must agree with a declared model on (`modelShares`), and what the
 * merge passes compare two inline copies of one name by when only the flag
 * tells them apart (`differOnlyByDeprecation`).
 */
export function shapeFingerprint(model: Model): string {
  return modelFingerprint({ ...model, deprecated: undefined });
}

/**
 * A model's shape beside its fields: its limits, type parameters,
 * `deprecated` (unless `omit` leaves it out, as `modelAdmits` does), variants
 * (through `readShape`) and dispatch rules, the mapping's targets read under
 * `options.readModelName` as the variants are.
 */
function modelShapeKey(model: Model, options: ShapeReadOptions = {}): string {
  return `${modelPropertiesKey(model)}${modelStructureKey(model, options)}`;
}

/**
 * A model's union structure as one string — its composition keyword, its
 * variants (through `readShape`) and its dispatch rules, the mapping's
 * targets read under `options.readModelName` as the variants are. What
 * `modelAdmits` compares beside the fields and the model's properties
 * (`modelPropertiesAdmit`); the list-envelope pass compares the same parts
 * by structure on its own.
 */
function modelStructureKey(model: Model, options: ShapeReadOptions = {}): string {
  const structure: Record<string, unknown> = {};
  if (model.compositionKind) structure.compositionKind = model.compositionKind;
  if (model.variants) structure.variants = model.variants.map((variant) => readShape(variant, options));
  if (model.discriminator) structure.discriminator = readDiscriminator(model.discriminator, options.readModelName);
  return stableStringify(structure);
}

/**
 * A model's own properties as `modelPropertiesAdmit` reads them, as one
 * string: everything but its identity (name and documentation), its fields
 * and its union structure — `deprecated`, limits (`constraints`), type
 * parameters, whatever else the IR adds to a model. `modelFingerprint`
 * carries it beside the fields and the structure, and the list-envelope
 * pass keys a companion's shape by it (`fingerprintModel`), so the shapes
 * it counts agree with the folds it allows.
 */
export function modelPropertiesKey(model: Model): string {
  return stableStringify(omitKeys(model, MODEL_PROPERTY_KEYS_OMITTED));
}

/**
 * Whether `owner` admits `candidate` in the model's own properties — what
 * `modelAdmits` reads beside the fields and the union structure: the two
 * agree on `deprecated` as `flagAdmits` reads it (a live owner admits either
 * flag, a deprecated owner only a deprecated candidate), and every other
 * property — the model's limits (`minProperties`, `dependentRequired`, …),
 * its type parameters, whatever else the IR adds to a model — is identical,
 * since the owner's definition is what every site reads after a fold.
 * `MODEL_ADMIT_KEYS` names the properties read on their own, so a property
 * added to `Model` is compared verbatim until it is listed there. The one
 * definition of a model's properties a fold must preserve: `modelAdmits`
 * applies it with the structure read by key, and the list-envelope pass
 * (`admits`) with the structure compared on its own.
 */
export function modelPropertiesAdmit(owner: Model, candidate: Model): boolean {
  if (!flagAdmits(owner, candidate)) return false;
  return stableStringify(omitKeys(owner, MODEL_ADMIT_KEYS)) === stableStringify(omitKeys(candidate, MODEL_ADMIT_KEYS));
}

/** Field properties `fieldAdmits` reads on their own — the type and the requiredness — beside the documentation it ignores; every other property is compared verbatim. */
const FIELD_ADMIT_KEYS: ReadonlySet<string> = new Set([...FIELD_DOC_KEYS, 'type', 'required', 'deprecated']);
/** Field properties outside `fieldPropertiesKey`: the documentation and the type, which the list-envelope pass compares by structure on its own. */
const FIELD_PROPERTY_KEYS_OMITTED: ReadonlySet<string> = new Set([...FIELD_DOC_KEYS, 'type']);

/**
 * How `modelAdmits`, `fieldAdmits` and `typeShapeKey` read a shape before
 * they compare it. A pass about to rename models hands the name its
 * renaming gives each one, so two shapes compare as that renaming leaves
 * them. Each reader covers the names of one kind and no other: the `…Json`
 * fold (`collapseJsonSuffixModels`) renames a model and an inline enum by
 * one rule but reads each among the names of its own kind (#534), so it
 * hands the two apart, and a reference of a kind no reader is given for is
 * read as it is.
 */
export interface ShapeReadOptions {
  /**
   * The name every model reference is read under on both sides before the
   * shapes are compared — in a field's type, a union's variants and a
   * discriminator's mapping targets alike. Absent, a reference is read
   * under the name it carries, so a nested inline model that was renamed
   * keeps a parent from being admitted by one whose child was not. The
   * `…Json` fold reads `<Name>Json…` as `<Name>…`, so a child it will
   * rename counts as its namesake, while a reference it will not rename is
   * still read as it is.
   */
  readonly readModelName?: (name: string) => string;
  /**
   * The name every inline enum reference — one carrying its `values`,
   * named by the extractor after the model and field it sits in — is read
   * under, the same way: `PetJsonStatus` with the members of `PetStatus`
   * counts as `PetStatus`, and with other members does not, since the
   * members are compared with the name. Absent, an inline enum reference
   * is read under the name it carries, whatever `readModelName` would make
   * of it. A component enum reference carries no values and is never
   * renamed by any pass, so it is always read as it is.
   */
  readonly readEnumName?: (name: string) => string;
}

/**
 * Whether `owner` admits `candidate`: every value `candidate` describes is
 * one `owner` describes too, so a reference typed as `owner` in place of
 * `candidate` loses strictness and nothing else. The two have the same field
 * names, and each field admits its namesake (`fieldAdmits`): it agrees in
 * everything `modelFingerprint` reads — type, limits, default, access flags,
 * its own `deprecated` — except that `owner` may be looser where `candidate`
 * is strict, never the other way round: a field `candidate` requires may be
 * optional on `owner`, and a field type `candidate` leaves non-null may be
 * `nullable<…>` on `owner`. Only the field type's own nullable wrapper is
 * read that way; a wrapper deeper down (an array's items) must agree. The
 * models' own properties — limits, type parameters, whatever else the IR
 * adds to a model — must be identical (`modelPropertiesAdmit`), their union
 * structure — variants and dispatch rules — must agree
 * (`modelStructureKey`), and a model reference is compared by name — the
 * name it carries, or the one `options.readModelName` reads it under: a nested
 * inline model keeps its name, so a parent whose child was renamed is not
 * admitted by one whose child was not. The models' own `deprecated` is read
 * apart from the shape (`flagAdmits`, through `modelPropertiesAdmit`): a
 * live `owner` admits a deprecated `candidate` — the flag stays on the
 * field, parameter or envelope field that wrote the candidate's schema, not
 * on a second model of the same shape — and a deprecated `owner` admits only
 * a deprecated one, so no live reference comes to resolve to a deprecated
 * model by folding. An identical shape is admitted. A component schema is
 * asked first whether it admits any copy at all (`ownerFlagAdmits`, by
 * `modelShares`): a deprecated one admits none, so a deprecated component
 * reaches this only in the `…Json` fold (#441).
 *
 * The one rule by which an inline model folds onto a model the document
 * declares — a component schema, or a model a component's field minted — in
 * the merge passes (`settleSharedNames`) and in the shape registry of
 * `materializeInlineSchema` (`ownerShares`), both through `modelShares`, and
 * by which the `…Json` fold (`collapseJsonSuffixModels`) collapses a
 * `<Name>Json…` child onto the `<Name>…` model that already holds its folded
 * name, every reference read under the fold; two inline models share a name
 * on an identical fingerprint only. A shape the SDK sends — a request body,
 * a parameter, a field object of a component only those reach — is the
 * callers' exception (`modelShares`): it shares a component on an identical
 * shape only, since typed as a looser component a caller could leave out
 * what the operation requires. The list-envelope pass compares its
 * companions by a structural rule of its own, since a companion's nested
 * models are named per operation; beside a declared model it reads that
 * model's flag by `ownerFlagAdmits` as well.
 */
export function modelAdmits(owner: Model, candidate: Model, options: ShapeReadOptions = {}): boolean {
  if (!modelPropertiesAdmit(owner, candidate)) return false;
  if (owner.fields.length !== candidate.fields.length) return false;
  const namesake = namesakeReader(owner);
  for (const field of candidate.fields) {
    const own = namesake(field);
    if (!own || !fieldAdmits(own, field, options)) return false;
  }
  return modelStructureKey(owner, options) === modelStructureKey(candidate, options);
}

/**
 * Whether `owner`'s own `deprecated` admits `candidate`'s, as `modelAdmits`
 * reads the flag between any two models: a live `owner` admits a candidate
 * of either flag, and a deprecated `owner` only a deprecated one, so no live
 * reference comes to resolve to a deprecated model through a fold. The flag
 * is not part of the shape a fold compares: a deprecated inline schema
 * identical to a live model it is named like shares that model, its flag
 * carried by the site that wrote the schema (a `Field`, a `Parameter`, an
 * envelope field) rather than by a second model of the same shape. Read by
 * `modelPropertiesAdmit`, so by `modelAdmits`, and by `ownerFlagAdmits` for
 * a model a component's field minted; for a component schema the
 * deprecated-owner arm decides only in the `…Json` fold's child collapse
 * (`collapseJsonSuffixModels`), since a component is asked
 * `ownerFlagAdmits` first (`modelShares`, the list-envelope pass): a
 * deprecated component admits no copy of either flag (#441), so a copy's
 * name follows the component's flag and never its own — `ownerFlagAdmits`
 * says what that costs when the component is the one deprecated.
 */
export function flagAdmits(owner: Model, candidate: Model): boolean {
  return !owner.deprecated || !!candidate.deprecated;
}

/**
 * Whether `owner`, a model the document declares, admits `candidate`, an
 * inline copy, on the models' own `deprecated` — the one flag rule a
 * declared owner is read by (`modelShares`, which the merge passes and the
 * shape registry ask, and the list-envelope pass for a companion beside
 * one). A component schema admits a copy of either flag while live (a
 * deprecated copy's flag is carried by the field, parameter or envelope
 * field that wrote its schema, see `flagAdmits`) and none, live or
 * deprecated, while deprecated: a live copy never resolves to a deprecated
 * model (#260, #312), and a deprecated copy keeps the qualified name its
 * live self had, so flipping the copy's `deprecated` changes the flag on
 * that model and nothing else — `getLegacyWidget`'s inline copy of a
 * deprecated `Widget` is `GetLegacyWidgetWidget` live and
 * `GetLegacyWidgetWidget (deprecated)` deprecated, the flip `oagen diff`
 * reports as additive in either direction, where folding the deprecated
 * copy onto `Widget` swapped the operation's type and was reported as
 * breaking (#441). So a copy's name never depends on its own flag, only on
 * the component's, and the component's flip is the one that retypes:
 * deprecating `Widget` together with its identical copy, or alone while
 * the copy stays deprecated, moves the copy from `Widget` to
 * `GetLegacyWidgetWidget` — `model-added` beside a `responseChanged`,
 * additive since #753 as the copy has every field of `Widget` (breaking,
 * exit 2, before), `model-removed` the other way — as deprecating `Widget`
 * alone has always done to a live copy. No rule keeps both flips from
 * moving the copy without a live site resolving to a deprecated model:
 * under a deprecated `Widget` the live copy must leave it, and a
 * deprecated copy can match only one of its two neighbours, its live self
 * or its fold under a live `Widget`; the copy's own flip, the edit made on
 * the copy's side, is the one that moves nothing. The
 * other trade-off: a copy deprecated from the start beside a deprecated
 * component is a second deprecated model of the shape, on a surface
 * nothing live reaches. A model a component's field minted
 * (`fieldMinted`: a nested object, array items, a union variant the schema
 * pass or the field extractor lifted) is read as `flagAdmits` reads it — a
 * deprecated one admits a deprecated copy and no live one — since the
 * object the schema pass lifted from a field is the owner the field
 * extractor's own copy of that field folds onto when the fields are settled
 * (`settleFieldInlineModels`), and a deprecated field model yields its name
 * to a live copy rather than hold it (`settleSharedNames`). The `…Json` fold
 * asks neither: the model a `<Name>Json…` child collapses onto holds a
 * folded name, and is no declared owner measured against an inline copy.
 */
export function ownerFlagAdmits(owner: Model, candidate: Model, fieldMinted = false): boolean {
  if (fieldMinted) return flagAdmits(owner, candidate);
  return !owner.deprecated;
}

/**
 * Whether `owner`, a model the document declares — a component schema, or,
 * with `fieldMinted`, a model a component's field minted — shares its name
 * with `candidate`, an inline model: when its flag admits the candidate's
 * (`ownerFlagAdmits`: a deprecated component never shares, #441) and it
 * admits the shape (`modelAdmits`), or, for a shape the SDK sends (`sent`: a
 * request body, a parameter, a field object of a component only those
 * reach), when the two are identical but for the model's own `deprecated`
 * (`shapeFingerprint`). The one question the merge passes
 * (`settleSharedNames`) and the shape registry (`ownerShares`) ask of a
 * declared model.
 */
export function modelShares(owner: Model, candidate: Model, sent = false, fieldMinted = false): boolean {
  if (!ownerFlagAdmits(owner, candidate, fieldMinted)) return false;
  if (!sent) return modelAdmits(owner, candidate);
  return shapeFingerprint(owner) === shapeFingerprint(candidate);
}

/**
 * How `owner` is looser than `candidate`, which it admits (`modelAdmits`),
 * in the only two ways `modelAdmits` lets it be, each listing the fields in
 * `candidate`'s order: those `candidate` requires that `owner` leaves
 * optional (`does not require "name"`), and those whose type `candidate`
 * leaves non-null that `owner` wraps in `nullable<…>` (`allows null in
 * "id"`). Empty when the two are the same shape but for the models' own
 * flag. What the fold of a deprecated copy onto a live definition drops,
 * named by the warning it is announced with (`deprecatedFoldWarning`).
 */
export function looserFields(owner: Model, candidate: Model): string[] {
  const namesake = namesakeReader(owner);
  const optional: string[] = [];
  const nullable: string[] = [];
  for (const field of candidate.fields) {
    const looser = namesake(field);
    if (!looser) continue;
    if (field.required && !looser.required) optional.push(`"${field.name}"`);
    if (field.type.kind !== 'nullable' && looser.type.kind === 'nullable') nullable.push(`"${field.name}"`);
  }
  return [
    ...(optional.length > 0 ? [`does not require ${optional.join(', ')}`] : []),
    ...(nullable.length > 0 ? [`allows null in ${nullable.join(', ')}`] : []),
  ];
}

/**
 * The warning a deprecated inline copy folded onto a live definition of its
 * name is announced with — by the merge passes (`settleSharedNames`), the
 * shape registry (`materializeInlineSchema`) and the list-envelope pass
 * (`resolveEnvelopeCompanionNames`) alike. It says "with the same shape"
 * only for a copy identical to that definition but for the flag; a copy the
 * definition admits while looser (`looser`: how, as `looserFields` words
 * it) is said to be folded onto a looser definition, so what the copy
 * required and the shared name no longer does is named.
 */
export function deprecatedFoldWarning(name: string, looser: readonly string[]): string {
  const shape =
    looser.length === 0 ? ' with the same shape' : `, with a looser live definition that ${looser.join(' and ')}`;
  return `[oagen] Warning: Inline model "${name}" is declared both deprecated and live${shape} — keeping the live definition under the shared name`;
}

/**
 * Whether `owner` admits `candidate` as the field of its name: the rule
 * `modelAdmits` applies to each field, on its own. The two agree in
 * everything but their documentation — type (through `fieldTypeAdmits`,
 * model references read under `options.readModelName` and inline enum
 * references under `options.readEnumName`), limits, default, access
 * flags, their own `deprecated` (`fieldFlagAgrees`: in either direction,
 * since the owner's fields are what every site reads after a fold) — except
 * that `owner` may be optional where `candidate` is required, and
 * `nullable<…>` where `candidate` is not. Everything but the type is
 * `fieldPropertiesAdmit`, which the list-envelope pass reads as well. The
 * `…Json` fold asks this of every field the base and the `…Json` model both
 * declare, since the base takes the `…Json` model's fields.
 */
export function fieldAdmits(owner: Field, candidate: Field, options: ShapeReadOptions = {}): boolean {
  return fieldPropertiesAdmit(owner, candidate) && fieldTypeAdmits(owner.type, candidate.type, options);
}

/**
 * Whether `owner` admits `candidate` as the field of its name in everything
 * but the type — what `fieldAdmits` reads beside `fieldTypeAdmits`: the two
 * agree on their own `deprecated` (`fieldFlagAgrees`), `owner` is no
 * stricter on requiredness (a field `candidate` requires may be optional on
 * `owner`, never the reverse), and every other property — limits, default,
 * access flags, whatever else the IR adds to a field — is identical
 * (`FIELD_ADMIT_KEYS` names the ones read on their own, so a property added
 * to `Field` is compared verbatim until it is listed there). The one
 * definition of a field's properties a fold must preserve: `fieldAdmits`
 * applies it with the type read by shape key, and the list-envelope pass
 * (`admits`) with the type compared by structure, since a companion's nested
 * models are named per operation.
 */
export function fieldPropertiesAdmit(owner: Field, candidate: Field): boolean {
  if (!fieldFlagAgrees(owner, candidate)) return false;
  if (owner.required && !candidate.required) return false;
  const read = (field: Field): string => stableStringify(shapeProperties(field, FIELD_ADMIT_KEYS));
  return read(owner) === read(candidate);
}

/**
 * A field's properties as `fieldPropertiesAdmit` reads them, as one string:
 * everything but its documentation and its type — requiredness, its own
 * `deprecated`, limits, default, access flags. Two fields with the same key
 * admit each other in everything but the type; the list-envelope pass keys
 * a companion's shape by it (`fingerprintModel`) beside the structural key
 * of the type, so the shapes it counts agree with the folds it allows.
 */
export function fieldPropertiesKey(field: Field): string {
  return stableStringify(shapeProperties(field, FIELD_PROPERTY_KEYS_OMITTED));
}

/**
 * Whether `owner` and `candidate`, fields of one name, agree on their own
 * `deprecated`, in either direction. A field's flag has no carrier but the
 * field itself: after a fold every site reads the owner's fields, so an
 * owner whose field is live would drop the notice a candidate's deprecated
 * field gave its readers, and an owner whose field is deprecated would give
 * a candidate's readers a notice its own schema never wrote. Read by
 * `fieldAdmits` for every fold `modelAdmits` decides, and by the
 * list-envelope pass's own structural comparison (`admits`), so no fold
 * changes what any site's readers see of a field's flag.
 */
export function fieldFlagAgrees(owner: Field, candidate: Field): boolean {
  return !!owner.deprecated === !!candidate.deprecated;
}

/** Whether `owner` admits every value of `candidate`'s type: the same type under the field's own nullable wrapper, which `owner` may carry where `candidate` does not. */
function fieldTypeAdmits(owner: TypeRef, candidate: TypeRef, options: ShapeReadOptions): boolean {
  if (candidate.kind === 'nullable' && owner.kind !== 'nullable') return false;
  const inner = (ref: TypeRef): TypeRef => (ref.kind === 'nullable' ? ref.inner : ref);
  return typeShapeKey(inner(owner), options) === typeShapeKey(inner(candidate), options);
}

/**
 * A type's shape as the admit predicates read it — every inline enum with
 * its per-value deprecation (`shapeWithEnumFlags`), every model reference
 * under `options.readModelName` and every inline enum reference under
 * `options.readEnumName` — stable-stringified, so two types compare by
 * string equality. The `…Json` fold compares a base union's variants with
 * the `…Json` model's through this, both read under the fold.
 */
export function typeShapeKey(ref: TypeRef, options: ShapeReadOptions = {}): string {
  return stableStringify(readShape(ref, options));
}

/**
 * `shapeWithEnumFlags(ref)`, with every model reference renamed by
 * `options.readModelName` and every inline enum reference (one carrying its
 * `values`) by `options.readEnumName`, each only when given, on a copy —
 * the flags are read first, since the copy has no identity in the enum
 * side table.
 */
function readShape(ref: TypeRef, options: ShapeReadOptions): unknown {
  const shape = shapeWithEnumFlags(ref);
  const { readModelName, readEnumName } = options;
  if (!readModelName && !readEnumName) return shape;
  const read = structuredClone(shape) as TypeRef;
  walkTypeRef(read, {
    model: (r) => {
      if (readModelName) (r as { name: string }).name = readModelName(r.name);
    },
    enum: (r) => {
      if (r.values && readEnumName) r.name = readEnumName(r.name);
    },
  });
  return read;
}

/** The entries of `value` whose key is not in `keys` and whose value is set. */
function omitKeys(value: object, keys: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key, entryValue]) => entryValue !== undefined && !keys.has(key)),
  );
}

/** `JSON.stringify` with object keys sorted and unset entries dropped, so equal shapes serialize equally. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/**
 * The title-mapped union variants that must not keep their bare title
 * because a variant of another shape takes the same title under the same
 * root (`markContestedTitles`). Replaced whole whenever a document is marked,
 * so a schema object marked for one document is never read as contested for
 * another; empty outside an extraction, where no title is contested.
 */
let contestedTitledVariants = new WeakSet<SchemaObject>();

/**
 * Whether `variant` is a title-mapped union variant whose title another
 * shape takes under the same root (see `markContestedTitles`). The marks are
 * on the document's variants; a folded copy of one (`foldSiblingProperties`)
 * is read through its origin.
 */
export function isContestedTitle(variant: SchemaObject): boolean {
  return contestedTitledVariants.has(foldedVariantOrigin(variant) ?? variant);
}

/**
 * Decide, for a whole OpenAPI document, which title-mapped union variants
 * (`titleMappedVariantNames`) must not keep their bare title: a kept title
 * is context-free — it names one shape wherever it appears, as a component
 * name would — so when two variants anywhere under one root give the same
 * title different shapes (`schemaShapeKey`), neither can keep it, and both
 * take their context-qualified names instead (`nameInlineVariantEntries`).
 * Identical shapes under one title share one model, as between siblings
 * (`reservedInlineNames`), and a title used once is kept. Within one union
 * only the first variant to carry a title is a claim on it: a later one
 * with the same title never keeps it while the first does, whatever the
 * document holds (`emitted` in `nameInlineVariantEntries`), so its shape
 * is not compared. The same holds across everything one union reaches
 * without entering an object — its nested unions, its array variants'
 * items, its map variants' values, a lone `allOf` member — the names
 * `mintedInlineNameEntries` reads for the union, which
 * `nonObjectVariantContexts` decides in variant order: an earlier variant's
 * kept title is reserved for a later variant of another shape and shared
 * for the identical one. So one claim set spans that group, and only its
 * first variant per title is compared. A later one still carries the title,
 * so it is marked with the rest when the title is contested: the first then
 * takes its context-qualified name, which leaves nothing to step the later
 * one off the bare title, and two groups' later variants of two shapes
 * would meet on it.
 *
 * A root is a schema whose inline models are collected together: every
 * `components.schemas` entry is read as one root, because one pass collects
 * their inline field models into one list and a named union's variants are
 * already compared across every component; every other schema the readers
 * type something from — the `schema` of a request body's or response's
 * media type, of a parameter, of a response header, of a webhook's or a
 * callback's payload, written at the site or in the `components` entry the
 * site references — is a root of its own, and so is the body of each
 * `components/responses` entry, which is read for the names it reserves
 * whether or not a site references it (`schemaRootsOf`). The same title
 * given two shapes by two roots is not contested here: the passes that merge
 * the roots' models decide it (the first owner keeps the name, and a later
 * shape is renamed or dropped with a warning). Outside the components root,
 * an inline `allOf` merged into one model (`readInlineAllOf`: `'merged'`) is
 * read as that model, the one every extractor builds from it: its
 * properties as `mergeAllOfMembers` settles them, each once per root, a
 * `$ref` member's component's included — so the component is read with
 * the root as far as the merge reads it — and nothing else of it. A
 * declaration the merge drops, or a union whose variants it flattens into
 * the model's fields, is no model and contests nothing (workos/oagen#374:
 * as a response, `allOf: [{ $ref: Base }, { … }]` kept a title that
 * `Base.shape` and the inline `marker.shape` give different shapes, and one
 * union resolved to the other's models). The components root reads its
 * schemas as written: every component is one of them, and a component's own
 * `allOf` is built by its own reader (`extractAllOfModel`).
 *
 * Within a root, the walk follows the keywords the parser types a schema
 * through only — `properties`, `patternProperties`, `additionalProperties`,
 * `items`, tuple positions and `allOf`/`oneOf`/`anyOf` — so a property named `schema` or
 * `title` is a property, a `$ref` is a reference to a component read under
 * the components root, not descended into (a merged `allOf`'s `$ref` member
 * aside, see above), and a union under `not`, `if`/`then`/`else`,
 * `$defs`/`definitions`, `dependentSchemas`, `contains`,
 * `propertyNames` or another keyword the parser never types never becomes a
 * model, so it contests no title (`schemaShapeKey` still compares them).
 * The roots are the sites the readers type something from, found by the
 * one walk that follows the document as the operation, response, webhook
 * and callback readers do (`readSchemaSites`, which the sent/received walk
 * goes through too), so what is never read contests no title (#670): a
 * `103` response, a response key OpenAPI does not define (`600`) or the
 * later of two range keys that differ in case once the reader has kept the
 * first, a `Content-Type` response header or one a later declaration
 * shadows by case, an `Accept`,
 * `Content-Type` or `Authorization` header parameter, an operation's
 * `Idempotency-Key` header, a parameter in no location the readers type
 * (`in: body`), a webhook's or a callback's `path` parameter and its
 * responses, an Encoding Object's `headers`, a response body under a media
 * type whose schema is not read (`application/xml`), a parameter's
 * `content` beside its `schema`, and a `components` entry no site that is
 * read references — the body of a `components/responses` entry aside — are
 * under no root. A titled union at such a site once
 * contested the `Tag` of a component's `collar` and renamed it
 * `TagPetCollar`, though the parser typed nothing from it. A name is never
 * mistaken for a specification extension: a header
 * named `x-meta`, a component named `x-thing`, a media type `x-custom/json`,
 * a webhook named `x-event` or a property `x-id` is read like any other, and
 * an `x-` key is stepped over only where the readers step over it: the
 * Paths Object's (`extractOperations`), a Responses Object's
 * (`readFallbackResponse`) and a Callback Object's (`extractCallbacks`),
 * extensions by the specification. An object written as a `$ref` — a
 * parameter, request body, response or header, a path item or a callback —
 * is followed to the component its chain ends on, as the readers follow
 * it, and nothing written beside the `$ref` is read, so a union under a
 * `content` or `headers` there is under no root and contests nothing,
 * whether the ref resolves or not (#601). Decided from the document's content
 * alone and once per document, before any union is named
 * (`extractSchemas`), so the union TypeRef and every extractor read the same
 * decision. Within a root, declaration order and depth play no part. Which
 * declaration is a root follows the readers, so it follows the order of two
 * keys exactly where their reading does: of two range keys that differ in
 * case the first the reader keeps is read (`4XX` before `4xx`), and of two
 * header keys that differ in case the later (`x-note` after `X-Note`), so
 * swapping the two swaps which one's unions are compared. `undefined`
 * clears the previous document's marks.
 *
 * Each root is read with visited sets of its own, so a schema object two
 * roots share — one a `transformSpec` assigned in both places, a bundled
 * external schema inlined twice as one object — is read under each root and
 * compared with each root's other variants, and a mark from either root
 * stands: the shared variant's title is then qualified wherever it appears.
 * So does a component's union a root reads through a merged `allOf`: a mark
 * there qualifies the component's own variants too (`CircleBaseShape`).
 * Within a root the same holds per claim group: a union object reached
 * under two groups — nested in `shape`, where an earlier union of the group
 * already claimed its title, and again as `wrapper.marker`, where it keeps
 * the title — is read under each, so the two shapes of the title are
 * compared and contested (`markContestedTitlesUnderRoot`). A schema that
 * refers back to itself is stopped by the ancestors on the path to it, and
 * the descent over the document by the guards `readSchemaSites` keeps: the
 * refs a chain has already followed, and the Callback Objects on the path
 * to the one being read. Together they end the walk on a document that
 * refers back to itself.
 */
export function markContestedTitles(document: unknown): void {
  contestedTitledVariants = new WeakSet();
  if (!isRecord(document)) return;
  const components = isRecord(document['components']) ? document['components'] : undefined;
  const schemas = components?.['schemas'];
  if (isRecord(schemas)) markContestedTitlesUnderRoot(Object.values(schemas).filter(isSchemaObject));
  // What a merged `allOf`'s `$ref` members resolve against: this document's
  // components only, none when it declares none.
  const componentSchemas = isRecord(schemas) ? (schemas as Record<string, SchemaObject>) : {};
  for (const root of schemaRootsOf(document, components).roots) markContestedTitlesUnderRoot([root], componentSchemas);
}

/** A plain object: the only value that can be a schema or a container of them. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Every schema root of the document outside `components.schemas`: the
 * schemas the parser runs an extractor over. Those are the schemas the
 * readers type something from (`readSchemaSites`, the walk
 * `sentOnlyComponentNames` reads the same sites through), each once however
 * many sites reach it — the body of a `components/responses` entry is one
 * root whatever number of operations return it, and the marks a root
 * yields do not depend on how often it is read — so a site the readers step
 * over yields no root, and a union there contests no title (#670).
 *
 * One more schema is read, though nothing may be typed from it: the body of
 * every `components/responses` entry, returned or not, which the operation
 * pass reads to reserve the names it mints
 * (`resolveComponentResponseModelNames`, #234: an `OwnerCardResponse`
 * nothing returns still steps `OwnerCard`'s body to `OwnerCardResponse2`).
 * Those names are the ones the body's titles are decided under, so that
 * body — the one schema `componentResponseBodySchema` picks, not the
 * entry's headers or its other media types — is a root wherever the
 * reservation runs, which is wherever the document has `paths`
 * (`extractOperations`). Left out, the reservation would read titles no
 * pass had compared: a `Hints` nothing returns whose body gives `Circle`
 * two shapes would reserve the bare `Circle` and step the body of a `Card`
 * an operation does return to `CardResponse2`. So a `103` written as `$ref:
 * '#/components/responses/Hints'` adds no root — `Hints` is one where it is
 * declared, with or without the `103` — and every other `components` entry
 * nothing that is read references (a parameter, request body, header, path
 * item or callback) is none.
 *
 * Each root comes with its holder (`holders`): the object that holds the
 * root under the key `schema`. The holder is a Media Type Object, a
 * Parameter Object or a Header Object. A root that two sites share has two
 * holders.
 *
 * `readThrough` holds each object with fixed fields that the walk reads,
 * with the keys through which the walk reads it (`readSchemaSites`). A
 * holder is such an object: the walk reads it through `schema`. The holder
 * of a body that no operation returns is such an object too.
 */
function schemaRootsOf(
  document: Record<string, unknown>,
  components: Record<string, unknown> | undefined,
): { roots: SchemaObject[]; holders: Set<object>; readThrough: Map<object, Set<string>> } {
  const roots = new Set<SchemaObject>();
  const holders = new Set<object>();
  const readThrough = new Map<object, Set<string>>();
  const read = (object: object, keys: readonly string[]): void => {
    const known = readThrough.get(object);
    if (known === undefined) readThrough.set(object, new Set(keys));
    else for (const key of keys) known.add(key);
  };
  readSchemaSites(
    document,
    (schema, _direction, holder) => {
      roots.add(schema);
      holders.add(holder);
    },
    read,
  );
  const responses = components?.['responses'];
  if (document['paths'] && isRecord(responses)) {
    for (const name of Object.keys(responses)) {
      const body = componentResponseBody(name, responses as Record<string, Record<string, unknown>>);
      if (!isSchemaObject(body.schema)) continue;
      roots.add(body.schema);
      if (body.holder === undefined) continue;
      holders.add(body.holder);
      read(body.holder, ['schema']);
    }
  }
  return { roots: [...roots], holders, readThrough };
}

/**
 * The components the SDK only sends, by resolved name (`resolveSchemaName`):
 * those reached by at least one site the parser reads and by none that the
 * SDK receives. The sites are the ones the readers type something from,
 * found by the walk the contested-title roots come from (`readSchemaSites`,
 * which states each rule), so a site the readers step over reaches nothing.
 * What an operation under `paths` sends is its request body,
 * under every media type it declares a schema for — each is typed through
 * it, as `requestBody` or in `requestBodyContents`, so a `postNote` body of
 * `$ref: Pet` under `application/xml` alone, which nothing reads as
 * `requestBody`, still sends `Pet` — and the parameters it types, a Path
 * Item parameter the operation overrides being no site; what it receives
 * is every response `extractResponses` reads, body and headers, and nothing
 * under a key the reader skips — so a `103` on `listNotes` with an `X-Pet`
 * header or a body of `$ref: Pet` leaves `Pet` only sent, as the document
 * without it does, while a `1XX` range with the same header receives it
 * (#540 review); a `Content-Type` header of `$ref: Pet` on `createPet`'s
 * `204` leaves `Pet` only sent too (#540); and so does a `listNotes` `200`
 * of `$ref: Pet` under `application/xml`, `text/plain` or
 * `application/octet-stream` alone, or under `application/xml` beside a
 * `201` whose `application/json` is `{ type: string }`, while a body under
 * `application/json`, `application/yaml` or `*\/*` receives it (#610). A
 * parameter the readers never type reaches nothing either: an `Accept`,
 * `Content-Type` or `Authorization` header (#414), on an operation or a
 * webhook, an operation's `Idempotency-Key` header, which the SDK injects
 * and `buildOperation` leaves untyped (#670: a `createPet` header
 * `Idempotency-Key` of `$ref: Pet` counted as sending `Pet`), and a
 * webhook's `path` parameter, which `extractWebhooks` drops. A webhook's
 * payload and the parameters it keeps are received, and so are a
 * callback's (#382); their responses type no body. A schema
 * reaches the components it names through the keywords the parser types it
 * through — `properties`, `patternProperties`, `additionalProperties`,
 * `items`, `allOf`/`oneOf`/`anyOf` — and a discriminator's mapping, a `$ref`
 * read as the parser reads one (the component it names, or the one a
 * pointer deeper into a component enters and the schema it lands on there;
 * `schemaRefTarget`, #539), so a component another one reaches is reached by
 * every site that reaches that one. A component no site reaches is no site:
 * one that names `Pet` leaves `Pet` as only sent as it was, and is itself
 * not among the result, since the document does not say which way it goes.
 * Two keys that resolve to one name (`Note` and `note`) count as one
 * component only sent when both are — two keys whose own model takes the
 * name. Under a name a model holds, a key that builds no model
 * (`buildsComponentModel`: an enum, an array or primitive component, an
 * alias of an enum) has no field of its own to send and says nothing of
 * the model: `Sizes: { type: 'string', enum }` beside `Size: { type:
 * 'object', properties }` leaves `Size` only sent when the object is,
 * whatever reads the enum (#668: a response typed by the enum, or nothing
 * reaching it, lost the object its sent-only standing, and its field
 * object was typed as a looser component of its name). A name no model
 * holds is read from every key that resolves to it, as it always was.
 *
 * A component field's object is what the SDK sends when its component is
 * (`fieldInlineModelBundles`, `InlineModelBundle.sent`), so it shares a
 * component named like it on an identical shape only.
 */
export function sentOnlyComponentNames(document: unknown): Set<string> {
  if (!isRecord(document)) return new Set();
  const components = isRecord(document['components']) ? document['components'] : {};
  const schemas = isRecord(components['schemas']) ? components['schemas'] : {};
  /** The directions each component is reached in, by `components/schemas` key. */
  const reached = new Map<string, Set<SiteDirection>>();
  const entered: Record<SiteDirection, WeakSet<object>> = { sent: new WeakSet(), received: new WeakSet() };
  const schema = (value: unknown, direction: SiteDirection): void => {
    if (!isRecord(value) || entered[direction].has(value)) return;
    entered[direction].add(value);
    const reach = (ref: unknown): void => {
      const tokens = schemaRefTokens(ref);
      const key = tokens?.[0];
      if (key === undefined || !Object.hasOwn(schemas, key)) return;
      reached.set(key, (reached.get(key) ?? new Set<SiteDirection>()).add(direction));
      // A pointer deeper into the component (#539) reaches the component
      // and, from there, what the schema it lands on names.
      schema(schemaRefTarget(ref, schemas as Record<string, SchemaObject>) ?? schemas[key], direction);
    };
    reach(value['$ref']);
    const mapping = isRecord(value['discriminator']) ? value['discriminator']['mapping'] : undefined;
    if (isRecord(mapping)) for (const target of Object.values(mapping)) reach(target);
    for (const keyword of ['properties', 'patternProperties']) {
      const properties = value[keyword];
      if (isRecord(properties)) for (const property of Object.values(properties)) schema(property, direction);
    }
    schema(value['additionalProperties'], direction);
    schema(value['items'], direction);
    if (Array.isArray(value['prefixItems']) && isArraySchema(value)) {
      for (const item of tuplePrefix(value)) schema(item, direction);
    }
    for (const keyword of ['allOf', 'oneOf', 'anyOf']) {
      const members = value[keyword];
      if (Array.isArray(members)) for (const member of members) schema(member, direction);
    }
  };
  readSchemaSites(document, schema);

  // The names a model component holds: under one, only the keys whose own
  // model takes the name speak for it (#668). A name no model holds is read
  // from every key that resolves to it, as before.
  // An entry that is no object is read as the model it always was, and is
  // no alias target: this walk reads the document as written.
  const declared = Object.fromEntries(Object.entries(schemas).filter(([, entry]) => isRecord(entry))) as Record<
    string,
    SchemaObject
  >;
  const modelKeys = new Set(
    Object.keys(schemas).filter(
      (key) => !Object.hasOwn(declared, key) || buildsComponentModel(declared[key]!, declared),
    ),
  );
  const modelNames = new Set([...modelKeys].map((key) => resolveSchemaName(key)));
  const onlySent = new Map<string, boolean>();
  for (const key of Object.keys(schemas)) {
    const directions = reached.get(key);
    const name = resolveSchemaName(key);
    if (modelNames.has(name) && !modelKeys.has(key)) continue;
    onlySent.set(name, (onlySent.get(name) ?? true) && directions?.size === 1 && directions.has('sent'));
  }
  return new Set([...onlySent].filter(([, only]) => only).map(([name]) => name));
}

/**
 * Mark every title-mapped variant under `roots` (read as one root) whose
 * title two claims under the same roots give different shapes; see
 * `markContestedTitles` for the walk. The visited sets are this root's own:
 * a schema object another root also holds is read here as well, against
 * this root's variants. Within the root a schema is read once per claim
 * group it is reached from — a union object one group already read (its
 * title no claim there, an earlier variant having claimed it) is read again
 * under a property that starts a group of its own, where the same title is
 * a claim — and a schema that refers back to itself is stopped by the
 * ancestors on the path to it, which ends the walk. `componentSchemas`, given
 * for every root but the components', resolves the `$ref` members of an
 * `allOf` merged into one model, which is read as that model
 * (`mergedAllOfProperties`); without it every schema is read as written.
 * The merges build one object per pair of declarations they combine
 * (`combinedDeclarations`), so the guards stop at a conjunction already
 * read, however often a merge builds it again: `Note.reply`, a `$ref` to
 * `Note` beside an inline object, which every merge of `Note` conjoins
 * (workos/oagen#531: each merge built a new object that no guard had seen,
 * and the walk never ended).
 */
function markContestedTitlesUnderRoot(
  roots: readonly SchemaObject[],
  componentSchemas?: Record<string, SchemaObject>,
): void {
  const byTitle = new Map<string, { shapes: Set<string>; variants: SchemaObject[] }>();
  const visitedByGroup = new WeakMap<Set<string>, WeakSet<SchemaObject>>();
  const ancestors = new Set<SchemaObject>();
  // The properties of a merged `allOf`'s model, each read once: a property
  // starts a group of its own, so a second read finds the same claims, and a
  // chain of components each merging the next would be read once per path.
  // A conjunction the merges build is one object within the document
  // (`combinedDeclarations`), so it is read once too.
  const mergedRead = new WeakSet<SchemaObject>();
  // `claims` is the group's claim set (see `markContestedTitles`): the titles
  // already claimed for the union this schema is reached from without
  // entering an object. Only the first variant of a group to carry a title
  // can keep it — a later one with the same title is stepped off it by its
  // own union while the first keeps it (`emitted` in
  // `nameInlineVariantEntries` within one union; the kept titles
  // `nonObjectVariantContexts` reserves across a union's non-object
  // variants) whatever else is in the document — so a later one's shape
  // competes for nothing. It is still recorded, to be marked when the title
  // is contested: the first is then qualified, and nothing steps the later
  // one off the bare title. A schema reached any other way starts a group of
  // its own, under which a title that was no claim in the first group is a
  // claim of its own, so the schema is read again there (a union object a
  // `transformSpec` reused under another property: its title keeps the bare
  // name there, and contests the first group's).
  const walk = (schema: SchemaObject, claims: Set<string> = new Set()): void => {
    if (ancestors.has(schema)) return;
    let visited = visitedByGroup.get(claims);
    if (!visited) visitedByGroup.set(claims, (visited = new WeakSet()));
    if (visited.has(schema)) return;
    visited.add(schema);
    if (schema.$ref) return;
    // The shapes are the ones the variants are named and built with: with
    // `properties` written beside the union folded into them
    // (`foldSiblingProperties`). The marks go on the document's variants,
    // which every later fold's copies are read through (`isContestedTitle`).
    const folded = foldSiblingProperties(schema);
    // An `allOf` merged into one model is read as that model, whatever its
    // members hold: each named property and the catch-all values start
    // their own groups.
    const merged = componentSchemas && mergedAllOfProperties(folded, componentSchemas);
    if (merged) {
      ancestors.add(schema);
      for (const property of merged) {
        // A property that is no Schema Object (`metadata: true`) holds no
        // union to read, and only an object can be remembered as read.
        if (!isSchemaObject(property) || mergedRead.has(property)) continue;
        mergedRead.add(property);
        walk(property);
      }
      ancestors.delete(schema);
      return;
    }
    for (const [variant, title] of titleMappedVariantNames(folded)) {
      const entry = byTitle.get(title) ?? { shapes: new Set<string>(), variants: [] };
      if (!claims.has(title)) {
        claims.add(title);
        entry.shapes.add(schemaShapeKey(variant));
      }
      entry.variants.push(foldedVariantOrigin(variant) ?? variant);
      byTitle.set(title, entry);
    }
    // Only the keywords the parser types a schema through are walked: a union
    // under `not`, `if`, `$defs` or any other never becomes a model, so it
    // contests nothing. The group continues through what
    // `mintedInlineNameEntries` reads for a union: its variants, an array's
    // items, a map's values (whether under `additionalProperties` or
    // `patternProperties`), and the one member of a lone `allOf`.
    // `properties` and a longer `allOf` begin a new group.
    ancestors.add(schema);
    for (const [keyword, value] of Object.entries(schema)) {
      if ((keyword === 'properties' || keyword === 'patternProperties') && isRecord(value)) {
        const inherited = keyword === 'patternProperties' ? claims : undefined;
        for (const sub of Object.values(value)) if (isSchemaObject(sub)) walk(sub, inherited);
      } else if (keyword === 'prefixItems' && isArraySchema(schema)) {
        for (const item of tuplePrefix(schema)) if (isSchemaObject(item)) walk(item);
      } else if ((keyword === 'items' || keyword === 'additionalProperties') && isSchemaObject(value)) {
        walk(value, claims);
      } else if ((keyword === 'allOf' || keyword === 'oneOf' || keyword === 'anyOf') && Array.isArray(value)) {
        // An `allOf`'s members are the ones every reader reads
        // (`spliceNestedAllOf`; #675), so a lone member is one in either
        // spelling: `allOf: [{ allOf: [] }, union]` continues the group
        // through `union`, as `allOf: [union]` does.
        const members: unknown[] = keyword === 'allOf' ? (spliceNestedAllOf(schema).allOf ?? value) : value;
        const inherited =
          keyword === 'oneOf' || keyword === 'anyOf' || (keyword === 'allOf' && members.length === 1)
            ? claims
            : undefined;
        for (const sub of members) if (isSchemaObject(sub)) walk(sub, inherited);
      }
    }
    ancestors.delete(schema);
  };
  for (const root of roots) walk(root);
  for (const { shapes, variants } of byTitle.values()) {
    if (shapes.size > 1) for (const variant of variants) contestedTitledVariants.add(variant);
  }
}

/**
 * The properties of the one model an inline `allOf` read as merged
 * (`readInlineAllOf`: `'merged'`) builds, as `mergeAllOfMembers` settles
 * them and every extractor builds the model from them: those a `$ref`
 * member's component contributes, its own `allOf` chain included; a property
 * two members declare as the one declaration the merge keeps or conjoins (a
 * `meta` both `Base` and an inline member declare carries `Base`'s
 * `meta.shape` beside the inline `meta.marker`); a property only variants
 * declare as the union of their declarations. A declaration the merge drops,
 * a union whose variants it flattens into the model, a `$ref` it does not
 * follow (one under a variant) and a union a component carries are none of
 * them. `undefined` for any other schema.
 */
function mergedAllOfProperties(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject>,
): SchemaObject[] | undefined {
  if (!schema.allOf || readInlineAllOf(schema.allOf, schema, componentSchemas) !== 'merged') return undefined;
  const merged = mergeAllOfMembers(schema, componentSchemas);
  const properties = merged.properties.map((p) => p.schema);
  if (merged.additionalProperties && isReadableSchema(merged.additionalProperties)) {
    properties.push(merged.additionalProperties);
  }
  return properties;
}

/**
 * The context name an array field's items (`kind: 'item'`) or a map field's
 * values (`kind: 'value'`) are typed and extracted under. By default it is
 * the field itself, so the inline model is the parent plus the singularized
 * field (`layers` on `Drawing` → `DrawingLayer`).
 *
 * When a sibling property of the same object would mint that very name —
 * `layer` as an inline object, an inline enum, an inline union with object
 * variants (any of whose variant names counts), or an array or map of such
 * (`mintedInlineNames`); a primitive `email` beside `emails` claims nothing
 * — the elements step aside to
 * `<field>_item` / `<field>_value`, which qualify to `<Parent><Field>Item` /
 * `<Parent><Field>Value` (`DrawingLayersItem`, `DrawingLayersValue`),
 * matching the `<Variant>Item` convention. Should a sibling mint that name
 * too (a property `layers_item`), the fallback keeps going the way
 * `variantMemberKeys` does for variants: `<field>_array_item`, then
 * `<field>_array_item2`, `<field>_array_item3`, ... for items
 * (`DrawingLayersArrayItem`, ...) and `<field>_member_value`,
 * `<field>_member_value2`, ... for values, taking the first candidate whose
 * minted name no sibling claims.
 *
 * Identical-shape sharing: when every sibling claiming the singular name is
 * an inline object whose shape is structurally identical to the items or
 * values (`schemaShapeKey`: same properties, required, types, nested inline
 * schemas and enum values; description, title and example ignored), the
 * fields share one model under the singular name. They are the same shape,
 * so one model is the right SDK type and a duplicate would only add noise;
 * should a later spec version make the shapes diverge, the split happens
 * then, which is the moment the item type genuinely changes. This
 * deliberately departs from a literal one-model-per-field reading for the
 * identical case.
 *
 * Only context-dependent names take part: a title-mapped variant's title
 * (`MintedInlineName.contextFree`) is the same under every context, so no
 * candidate could step away from it, and such a name is shared by design —
 * two sibling arrays whose items carry the same titled variants both
 * reference `Circle` and `Square` (`nameInlineVariants`). The search always
 * terminates: it stops as soon as a candidate changes nothing about the names
 * (`firstFreeElementContext`'s no-progress rule), and
 * `MAX_ELEMENT_CONTEXT_ATTEMPTS` caps it as a backstop; both return the last
 * candidate tried, deterministically.
 *
 * Decided from sibling names and schema content alone, so document order
 * plays no part. `schemaToTypeRef` and every extractor call this with the
 * same sibling set (`collectProperties`); otherwise the reference and the
 * model disagree.
 *
 * `catchAll` is set for the values of a component's catch-all field
 * (`componentCatchAll`). That field is no property, so a property that has
 * its name (`additionalProperties`) is a sibling as each other is.
 */
export function elementContextName(
  fieldName: string,
  kind: 'item' | 'value',
  siblings: ReadonlyMap<string, SchemaObject> | undefined,
  parentModelName: string | undefined,
  elementSchema: SchemaObject,
  catchAll = false,
): string {
  return elementContextDecision(fieldName, kind, siblings, parentModelName, elementSchema, catchAll).context;
}

/** The same position names for model extraction, reservations and typing. */
export function tupleEntries(
  schema: SchemaObject,
  field: string | undefined,
  parent: string | undefined,
  siblings?: ReadonlyMap<string, SchemaObject>,
): Array<[string, SchemaObject]> {
  const prefix = tuplePrefix(schema);
  if (prefix.length === 0) return [];
  const others = siblings && new Map(siblings);
  if (field !== undefined) others?.delete(field);
  return prefix.map((position, index) => {
    const item = isSchemaObject(position) ? position : {};
    const name = `${field ?? 'Tuple'}_item_${index + 1}`;
    return [elementContextName(name, 'item', others, parent, item, true), item];
  });
}

/** Why `elementContextDecision` settled on a context. */
export type ElementContextReason =
  /** No sibling set: nothing to decide. */
  | 'no-siblings'
  /** The elements mint no context-dependent name. */
  | 'nothing-minted'
  /** No sibling claims any name the elements mint. */
  | 'unclaimed'
  /** Every claimant is an inline object of the identical shape: one model is shared. */
  | 'shared-shape'
  /** A later candidate mints only unclaimed names. */
  | 'free'
  /** The names did not change from one candidate to the next, so no candidate can avoid the claim. */
  | 'no-progress'
  /** `MAX_ELEMENT_CONTEXT_ATTEMPTS` candidates were tried; the last one is kept. */
  | 'cap';

/** Hard cap on the candidates `firstFreeElementContext` tries; the no-progress rule stops it long before in practice. */
export const MAX_ELEMENT_CONTEXT_ATTEMPTS = 256;

/** `elementContextName`, with the reason it decided as it did (see `ElementContextReason`). */
export function elementContextDecision(
  fieldName: string,
  kind: 'item' | 'value',
  siblings: ReadonlyMap<string, SchemaObject> | undefined,
  parentModelName: string | undefined,
  elementSchema: SchemaObject,
  catchAll = false,
): { context: string; reason: ElementContextReason } {
  if (!siblings) return { context: fieldName, reason: 'no-siblings' };
  // The names the elements would mint under a context — the context-dependent
  // ones only, since a context-free name is shared rather than stepped from.
  const dependentNames = (candidate: string): string[] =>
    mintedInlineNameEntries(candidate, elementSchema, parentModelName)
      .filter((entry) => !entry.contextFree)
      .map((entry) => entry.name);
  const own = dependentNames(fieldName);
  if (own.length === 0) return { context: fieldName, reason: 'nothing-minted' };

  // Every inline name the other siblings mint, with the schemas minting it.
  const claimed = new Map<string, SchemaObject[]>();
  for (const [siblingName, siblingSchema] of siblings) {
    if (siblingName === fieldName && !catchAll) continue;
    for (const minted of mintedInlineNames(siblingName, siblingSchema, parentModelName)) {
      claimed.set(minted, [...(claimed.get(minted) ?? []), siblingSchema]);
    }
  }

  const rivals = [...new Set(own.flatMap((name) => claimed.get(name) ?? []))];
  if (rivals.length === 0) return { context: fieldName, reason: 'unclaimed' };
  const element = unwrapNullableSchema(elementSchema);
  const identical = (rival: SchemaObject): boolean => {
    const sibling = unwrapNullableSchema(rival);
    return (
      isInlineObjectSchema(sibling) &&
      isInlineObjectSchema(element) &&
      schemaShapeKey(sibling) === schemaShapeKey(element)
    );
  };
  if (rivals.every(identical)) return { context: fieldName, reason: 'shared-shape' };

  return firstFreeElementContext(fieldName, kind, new Set(claimed.keys()), dependentNames, own);
}

/**
 * The first fallback context under which the elements mint no claimed name:
 * `<field>_item` / `<field>_value`, then `<field>_array_item` /
 * `<field>_member_value`, then `<field>_array_item2`, `…3`, ... (the way
 * `variantMemberKeys` numbers a variant's members). `mint` gives the names
 * under a candidate and `previous` those under the context tried before the
 * first candidate. The search stops with `no-progress` as soon as a
 * candidate mints the same names as the one before it — the names do not
 * depend on the context, so no candidate can avoid the claim — and with
 * `cap` after `maxAttempts` candidates; both keep the last candidate tried.
 */
export function firstFreeElementContext(
  fieldName: string,
  kind: 'item' | 'value',
  claimed: ReadonlySet<string>,
  mint: (candidate: string) => string[],
  previous: readonly string[],
  maxAttempts: number = MAX_ELEMENT_CONTEXT_ATTEMPTS,
): { context: string; reason: ElementContextReason } {
  const fallback = kind === 'item' ? 'array_item' : 'member_value';
  let last = previous;
  let candidate = fieldName;
  for (let i = 0; i < maxAttempts; i++) {
    candidate =
      i === 0 ? `${fieldName}_${kind}` : i === 1 ? `${fieldName}_${fallback}` : `${fieldName}_${fallback}${i}`;
    const minted = mint(candidate);
    if (minted.every((name) => !claimed.has(name))) return { context: candidate, reason: 'free' };
    if (sameNames(minted, last)) return { context: candidate, reason: 'no-progress' };
    last = minted;
  }
  return { context: candidate, reason: 'cap' };
}

/** The same names, in any order. */
function sameNames(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedB = [...b].sort();
  return [...a].sort().every((name, i) => name === sortedB[i]);
}

/**
 * Every property the object described by `schema` exposes, by name: its own
 * `properties`, those of its `allOf` members (following a member's `$ref`
 * into `schemas` when given, as `extractAllOfModel` does), those of the
 * component a schema that is itself a bare `$ref` names — a component alias
 * (`CatAlias: { $ref: Cat }`), read as `allOf: [{ $ref: Cat }]` is (#618),
 * followed through a chain of aliases when `schemas` is given, so the
 * alias's fields are typed with `Cat`'s sibling set; nothing written
 * beside a `$ref` is read, as anywhere — those of a
 * nullable `oneOf`/`anyOf` wrapper's one non-null variant, read as the
 * member it wraps (`nullableAxisBranch`, per keyword, the definition the
 * model walks resolve a member by, so a nullable `$ref` member's component
 * is followed here as `mergeAllOfMembers` and `readComponentAllOfMember`
 * follow it, and an `anyOf` beside a nullable `oneOf` is read too), and
 * those of every other `oneOf`/`anyOf` variant, a `$ref` variant's
 * component followed when `schemas` is given, whose fields the model
 * extractors flatten in (`declareVariant`) — in the order first declared,
 * each name with the declaration `declareProperty`'s precedence picks: the
 * first always-applying one, else the union of the variants' declarations
 * (`unionOfDeclarations`, as `declaredComponentProperty` and the merge
 * type such a field). This is the sibling set `elementContextName` decides
 * from; the TypeRef builder and every extractor derive it through this one
 * function so they agree.
 */
export function collectProperties(
  schema: SchemaObject,
  schemas?: Record<string, SchemaObject>,
): Map<string, SchemaObject> {
  const ledger = new Map<string, PropertyDeclarations>();
  const seen = new Set<SchemaObject>();
  const visit = (s: SchemaObject | undefined, onBranch: boolean): void => {
    if (!s || seen.has(s)) return;
    seen.add(s);
    if (s.$ref) {
      // A `$ref` — the root's own, a member's, a variant's — is followed
      // into `schemas` when given, and nothing written beside it is read,
      // as beside any `$ref` (#618).
      if (schemas) visit(schemaRefTarget(s.$ref, schemas), onBranch);
      return;
    }
    for (const [key, value] of Object.entries(s.properties ?? {})) {
      if (isDeclaredProperty(value, schemas)) declareProperty(ledger, key, value, null, onBranch);
    }
    for (const sub of s.allOf ?? []) visit(sub, onBranch);
    for (const axis of unionAxesOf(s)) {
      // A nullable wrapper is its one variant, decided per keyword
      // (`nullableAxisBranch`); a variant's `$ref` is followed as the merges
      // follow it (`declareVariant`).
      const branch = nullableAxisBranch(s, axis);
      if (branch) visit(branch, onBranch);
      else for (const variant of axis) visit(variant, true);
    }
  };
  // The root's own `$ref` is followed as a member's is: the root is a
  // component alias, read as the `allOf` of that reference (#618).
  visit(schema, false);
  return new Map(
    [...ledger.values()].map((entry) => [
      entry.name,
      entry.unconditional?.schema ?? unionOfDeclarations(entry.conditional),
    ]),
  );
}

/**
 * Walk all component schemas and extract inline Model definitions for fields
 * that are objects with properties, including objects reached through array
 * items, `oneOf` variants, and map (`additionalProperties` /
 * `patternProperties`) values.
 * These correspond to the ModelRef entries created by schemaToTypeRef.
 */
export function extractInlineModelsFromSchemas(
  schemas: Record<string, SchemaObject> | undefined,
  groups?: FieldInlineModelGroup[],
): Model[] {
  if (!schemas) return [];

  const inlineModels: Model[] = [];
  for (const [schemaName, schema] of Object.entries(schemas)) {
    extractComponentFieldModels(schemaName, schema, schemas, inlineModels, groups);
  }
  return inlineModels;
}

/**
 * The inline models the fields of one component schema (`key`) mint, into
 * `results`: for every field of its model — the declaration
 * `componentPropertyLedger` chose for it, the component's own, one
 * inherited through a `$ref` member, or a branch's when no member always
 * declares the field — everything the field's type reaches (an inline
 * object, array items, map values, a union's variants, under a nullable
 * wrapper, at any depth), through the field extractor
 * (`extractInlineModelsFromProperties`), under the component's name with the
 * sibling set its fields were typed with. The one path through which the
 * field pass (`extractInlineModelsFromSchemas`, run by `parseSpec` on every
 * component) builds a component field's nested models, so a model is built
 * exactly when a component's field references it — `Puppy.meta`, inherited
 * from `Dog` and typed `PuppyMeta` under `Puppy`, has its `PuppyMeta`, and
 * the values of an inherited map their model (workos/oagen#359 review: an
 * inherited map's values were typed but never built, since the field pass
 * walked only the inline declarations and the nested-model backstop of
 * `extractSchemas` follows a reference only into an array or a union). One
 * field at a time, in field order, so the models each field
 * produced are known (`groups`) and the merge pass can rename one by the
 * field that references it. Every call sees the same siblings, reserved
 * names and results list, so the names are exactly those one call over
 * the whole schema would mint.
 *
 * The catch-all field of the model is the last field, and its values are
 * read last (#863). `componentCatchAll` gives their schema, their context
 * name and their reserved names, as it gives them to the model reader
 * (`catchAllFieldOf`). The values are read as the values of a map property
 * are, with the same re-entry. Each shape that mints a name thus gets its
 * models: an inline object, array items, the variants of a union, a nested
 * map, a nullable object, an `allOf` merge.
 *
 * Before, no pass read these values. `Palette: { type: object,
 * additionalProperties: { type: object, properties: { color } } }` named
 * a `PaletteAdditionalProperty` that no model had. Only a component that
 * builds a model has the field (`buildsComponentModel`). The group of the
 * catch-all has the mark `catchAll`, because a property can have the name
 * of that field.
 */
export function extractComponentFieldModels(
  key: string,
  schema: SchemaObject,
  schemas: Record<string, SchemaObject>,
  results: Model[],
  groups?: FieldInlineModelGroup[],
): void {
  const parentName = resolveSchemaName(key);
  // The same sibling set `extractModel` / `extractAllOfModel` type the
  // component's fields from, `$ref`'d allOf members included.
  const siblings = collectProperties(schema, schemas);
  for (const entry of componentPropertyLedger(parentName, schema, schemas).values()) {
    const before = results.length;
    extractInlineModelsFromProperties(
      { properties: { [entry.name]: declaredComponentProperty(entry) } },
      results,
      parentName,
      schemas,
      siblings,
    );
    groups?.push({ parentName, fieldName: entry.name, models: results.slice(before) });
  }
  const catchAll =
    isSchemaObject(schema) && buildsComponentModel(schema, schemas)
      ? componentCatchAll(parentName, schema, schemas, siblings)
      : undefined;
  if (!catchAll) return;
  const before = results.length;
  extractCatchAllModels(parentName, catchAll, results, schemas);
  groups?.push({ parentName, fieldName: 'additionalProperties', catchAll: true, models: results.slice(before) });
}

/**
 * The models that the values of the catch-all field of the model `name`
 * reference (`componentCatchAll`), into `results`. The values are the
 * re-entry of the values of a map property: no sibling set of their own,
 * and the reserved names handed down. Values that this pass cannot read as
 * written stay unread, as before (`ComponentCatchAll.builds`).
 */
function extractCatchAllModels(
  name: string,
  catchAll: ComponentCatchAll,
  results: Model[],
  componentSchemas?: Record<string, SchemaObject>,
): void {
  if (!catchAll.builds) return;
  extractInlineModelsFromProperties(
    { properties: { [catchAll.context]: catchAll.values } },
    results,
    name,
    componentSchemas,
    undefined,
    catchAll.reserved,
  );
}

/**
 * The models that an inline object references, under the name of its own
 * model (`buildInlineModel`), into `results`: the models of its properties
 * (`extractInlineModelsFromProperties`), then the models of the values of
 * its catch-all field (#918). The model and this pass ask
 * `componentCatchAll` with one sibling set, so each name in the type of
 * the values is the name of a model here, as for a component
 * (`extractComponentFieldModels`). Each site that builds the model of an
 * inline object calls this function for the models below it. A merge
 * supplies the full sibling set, including inherited properties whose
 * models have already been built under their component.
 */
export function extractInlineObjectModels(
  name: string,
  schema: SchemaObject,
  results: Model[],
  componentSchemas?: Record<string, SchemaObject>,
  siblings = collectProperties(schema),
): void {
  extractInlineModelsFromProperties(schema, results, name, componentSchemas, siblings);
  const catchAll = componentCatchAll(name, schema, componentSchemas, siblings);
  if (catchAll) extractCatchAllModels(name, catchAll, results, componentSchemas);
}

/**
 * Where a group of inline models came from, so a copy that must give up a
 * name it shares with a differently flagged or differently shaped model can
 * be renamed and exactly its own references repointed (see
 * `settleSharedNames` in the merge passes). `qualifier` is prefixed to the
 * new name — for an operation's bodies and list-envelope companions, the
 * stem they are named from: its `operationId`'s, cleaned as its `…Request`
 * model name is (`UserList` for `users.list`), or without one the
 * path-derived prefix (`PetsByIdLegacyWidgetGet`), never the operation's
 * name; for a component field's, the component name; `roots`
 * are the type references the site owns — an operation's response, its
 * request body, a component field's type; `models` are the models the site
 * produced, whose fields reference one another. Renaming one of `models`
 * repoints `roots` and the other models' fields, and nothing outside the
 * bundle, so a `$ref` to a same-named component elsewhere in the document is
 * never touched.
 */
export interface InlineModelBundle {
  qualifier: string;
  roots: TypeRef[];
  models: Model[];
  /**
   * Told of every rename of one of `models`, for a site whose references are
   * copied after it is settled — a component field's, whose inline model an
   * operation's or webhook's `allOf` merge copies a reference to
   * (`recordFieldModelRename`). Absent for a site nothing copies from.
   */
  renamed?: (from: string, to: string) => void;
  /**
   * Set when the site's models are what the SDK sends — an operation's
   * request body, primary or secondary, an inline parameter, or a field of
   * a component only those reach (`sentOnlyComponentNames`,
   * `fieldInlineModelBundles`) — so a component shares a name with one of
   * them only on an identical shape (`settleSharedNames`, as `ownerShares`
   * decides for the registry): typed as a looser component, a caller could
   * leave out what the operation requires. Absent for a shape the SDK
   * receives — a response body or header, a webhook's payload or
   * parameter — and for the field of any other component, one a received
   * site reaches or no site does, whose direction the document does not say.
   */
  sent?: boolean;
  /**
   * Set for the site of the values of a catch-all field
   * (`FieldInlineModelGroup.catchAll`). When a model of this site and a
   * model of another site have one name and no owner, the model of the
   * other site keeps the name (`keepLargestByName`; #863).
   */
  catchAll?: true;
  /**
   * The sites of the copies that folded onto one of `models` (`foldOnto` in
   * the merge passes), each keyed to the model it folded onto (`owner`): the
   * copy's references name the owner from then on, so when the owner is
   * renamed — and only then, by the owner's identity, never by name — the
   * references in those roots and models that carry the owner's name are
   * repointed with the site's own (`repointSite`). A rename of another model
   * of this site leaves them alone: a model of the carried site under that
   * name is that site's own, decided on its own. Absent until a copy folds
   * onto one of `models`.
   */
  carried?: CarriedSite[];
}

/** One copy's site, carried into the site of the model it folded onto (`InlineModelBundle.carried`). */
export interface CarriedSite {
  owner: Model;
  roots: TypeRef[];
  models: Model[];
}

/**
 * The inline models one component field produced: `fieldName` of the
 * component resolved to `parentName`. `extractInlineModelsFromSchemas` fills
 * one per field; `fieldInlineModelBundles` turns it into an
 * `InlineModelBundle` once the field's type can be looked up.
 */
export interface FieldInlineModelGroup {
  parentName: string;
  fieldName: string;
  models: Model[];
  /**
   * Set for the group of the catch-all field of the model
   * (`isCatchAllField`), which is no property. A property of the component
   * can have the name `additionalProperties` too, so a reader finds the
   * field of this group by this mark, and not by `fieldName`.
   */
  catchAll?: true;
}

/**
 * Every `ModelRef` an `allOf` merge copied from a referenced component's own
 * property (`buildMergedModel`): `Holder.ext: allOf: [{ $ref: Base }, …]`
 * types the merged model's `meta` exactly as `Base.meta` is typed, so its
 * reference names the inline model `Base.meta` produced. Such a reference
 * belongs to that component field's site, not to the site of the model it
 * sits in: when the merge passes rename the model `Base.meta` produced, the
 * references recorded under `Base.meta` are repointed with the field's own
 * (`fieldInlineModelBundles`), and no other site's rename touches them
 * (`isInheritedModelRef`). An explicit `$ref` among the copied references is
 * a component reference and is not recorded. Reset per document by
 * `extractSchemas`.
 */
/** Each inherited reference, keyed to the `Parent.field` it was copied from, so a copy of it (`cloneTypeRef`) can be recorded under the same field. */
const inheritedModelRefs = new WeakMap<ModelRef, string>();
const inheritedModelRefsByField = new Map<string, ModelRef[]>();
/**
 * The renames the merge passes have applied to the inline models of each
 * component field (`settleFieldInlineModels`, before any operation or
 * webhook is read), keyed `Parent.field`, so a reference an `allOf` merge
 * copies from the field afterwards (`recordInheritedModelRefs`) — typed from
 * the schema, which still mints the original name — is created under the
 * settled name. Reset per document with the inherited references.
 */
const fieldModelRenames = new Map<string, Map<string, string>>();

/** Record that the inline model `from` of `fieldName` of the component resolved to `parentName` is now named `to`. */
export function recordFieldModelRename(parentName: string, fieldName: string, from: string, to: string): void {
  const key = `${parentName}.${fieldName}`;
  const renames = fieldModelRenames.get(key) ?? new Map<string, string>();
  renames.set(from, to);
  fieldModelRenames.set(key, renames);
}

/** Whether `ref` was copied from a component's property by an `allOf` merge (see `inheritedModelRefsOf`). */
export function isInheritedModelRef(ref: ModelRef): boolean {
  return inheritedModelRefs.has(ref);
}

/** The references `allOf` merges copied from `fieldName` of the component resolved to `parentName`. */
export function inheritedModelRefsOf(parentName: string, fieldName: string): ModelRef[] {
  return inheritedModelRefsByField.get(`${parentName}.${fieldName}`) ?? [];
}

/**
 * The models the schema pass lifts from a component field's own inline
 * schema (`collectNestedInlineModels` in `extractSchemas`: a nested object,
 * array items or a union variant, named as the field extractor names them),
 * keyed `Parent.field` by the field each was read from. The field's site
 * claims them by that origin (`fieldInlineModelBundles`), never by name:
 * `Foo.barThing` and `FooBar.thing` both spell `FooBarThing`, only one of
 * them is lifted, and the other field's site must not touch it. Reset per
 * document with the inherited references.
 */
const liftedFieldModels = new Map<string, Model[]>();

/** Record that the schema pass lifted `model` from `fieldName` of the component resolved to `parentName`. */
export function recordLiftedFieldModel(parentName: string, fieldName: string, model: Model): void {
  const key = `${parentName}.${fieldName}`;
  const lifted = liftedFieldModels.get(key) ?? [];
  lifted.push(model);
  liftedFieldModels.set(key, lifted);
}

/** The models the schema pass lifted from `fieldName` of the component resolved to `parentName`, in the order it lifted them. */
export function liftedFieldModelsOf(parentName: string, fieldName: string): Model[] {
  return liftedFieldModels.get(`${parentName}.${fieldName}`) ?? [];
}

/** Forget every inherited reference, field-model rename and lifted field model recorded so far: a new document is being read. */
export function resetInheritedModelRefs(): void {
  inheritedModelRefsByField.clear();
  fieldModelRenames.clear();
  liftedFieldModels.clear();
}

function recordInheritedModelRefs(type: TypeRef, parentName: string, fieldName: string): void {
  const key = `${parentName}.${fieldName}`;
  // A copy made after the field's models were settled names them as the
  // schema does; it is moved to the settled names first, every reference
  // minted for an inline model and never an explicit `$ref`.
  const renames = fieldModelRenames.get(key);
  if (renames) renameTypeRefModels(type, renames, (ref) => !isComponentModelRef(ref));
  walkTypeRef(type, {
    model: (ref) => {
      if (!isComponentModelRef(ref)) recordInheritedRef(ref, key);
    },
  });
}

function recordInheritedRef(ref: ModelRef, key: string): void {
  inheritedModelRefs.set(ref, key);
  const refs = inheritedModelRefsByField.get(key) ?? [];
  refs.push(ref);
  inheritedModelRefsByField.set(key, refs);
}

/**
 * The one way to copy a built type reference. Every pass keys a reference's
 * provenance by its identity — a `$ref` to a component
 * (`isComponentModelRef`), a reference an `allOf` merge copied from a
 * component's field (`isInheritedModelRef`), an inline enum's members and
 * link (`inlineEnumRef`) — so a structural copy (`structuredClone`, a
 * spread) silently turns a component reference into one a merge pass may
 * repoint, drops an inherited reference from its field's site, and leaves an
 * inline enum a bare name to the lift. A copy made here carries every mark
 * its original has: the component mark, the inherited record under the same
 * field, the enum's members and link; a union's mapping is copied with its
 * variants; and the union of a type list that it is one, with the JSON
 * types each of its variants stands for (`carryTypeListMarks`), at any
 * depth, so the copy of such a union takes a `format` on the variants the
 * original would (#745: a JSON Pointer `$ref` settles into a copy of the
 * type it lands on). For a type
 * copied to a second owner — a webhook sharing a path item's minting
 * (`extractWebhooks`). A copy made only to be serialized for comparison,
 * after its flags are spelled out (`foldedVariantKey`), needs none of
 * this.
 */
export function cloneTypeRef(ref: TypeRef): TypeRef {
  const copy = copiedTypeRef(ref);
  carryTypeListMarks(ref, copy);
  return copy;
}

/** `cloneTypeRef`, less the marks every kind of node may carry (`carryTypeListMarks`). */
function copiedTypeRef(ref: TypeRef): TypeRef {
  switch (ref.kind) {
    case 'model': {
      const copy: ModelRef = { ...ref };
      if (isComponentModelRef(ref)) markComponentModelRef(copy);
      if (isPendingSchemaRef(ref)) {
        markPendingSchemaRef(copy);
        recordPendingSiteLimits(copy, pendingSiteLimitsOf(ref));
        recordPendingSiteFormat(copy, pendingSiteFormatOf(ref));
        recordPendingNullVeto(copy, pendingNullVetoed(ref));
      }
      const key = inheritedModelRefs.get(ref);
      if (key !== undefined) recordInheritedRef(copy, key);
      return copy;
    }
    case 'enum': {
      const copy: EnumRef = { ...ref, ...(ref.values ? { values: [...ref.values] } : {}) };
      copyInlineEnumMeta(ref, copy);
      return copy;
    }
    case 'array':
      return {
        ...ref,
        items: cloneTypeRef(ref.items),
        ...(ref.prefixItems && { prefixItems: ref.prefixItems.map(cloneTypeRef) }),
      };
    case 'nullable':
      return { ...ref, inner: cloneTypeRef(ref.inner) };
    case 'map':
      return {
        ...ref,
        valueType: cloneTypeRef(ref.valueType),
        ...(ref.keyType ? { keyType: cloneTypeRef(ref.keyType) } : {}),
      };
    case 'union': {
      const copy: UnionType = {
        ...ref,
        variants: ref.variants.map(cloneTypeRef),
        ...(ref.discriminator
          ? { discriminator: { ...ref.discriminator, mapping: { ...ref.discriminator.mapping } } }
          : {}),
      };
      // A mapping entry deferred to a pointer variant (#539) follows the
      // variant's copy, and one deferred to a reference of its own target's
      // (#619) a copy of that reference, so the copy's mapping is settled
      // with the copy's own references.
      if (ref.discriminator && copy.discriminator) {
        carryDeferredMappingEntries(
          { variants: ref.variants, mapping: ref.discriminator.mapping },
          { variants: copy.variants, mapping: copy.discriminator.mapping },
          cloneTypeRef,
        );
      }
      return copy;
    }
    case 'literal':
    case 'primitive':
      return { ...ref };
    default:
      return assertNeverRef(ref);
  }
}

/**
 * Make `target` the type `source` is, in place — for a reference settled
 * where it is held (`resolveSchemaPointers`; #539): a field, a body, a
 * parameter, an array's items keep the object they hold, so the type is
 * written into it. The copy is made as `cloneTypeRef` makes one, so every
 * mark rides along: the nested nodes are the copy's own, and a mark on the
 * copy's root — the component mark, an inherited record, an inline enum's
 * members and link, what the root is to a type list — is set on `target`,
 * which takes the root's place.
 */
export function replaceTypeRef(target: TypeRef, source: TypeRef): void {
  const copy = cloneTypeRef(source);
  const slot = target as unknown as Record<string, unknown>;
  for (const key of Object.keys(slot)) delete slot[key];
  Object.assign(slot, copy);
  carryTypeListMarks(copy, target);
  if (copy.kind === 'model') {
    if (isComponentModelRef(copy)) markComponentModelRef(target as ModelRef);
    const key = inheritedModelRefs.get(copy);
    if (key !== undefined) recordInheritedRef(target as ModelRef, key);
  } else if (copy.kind === 'enum') {
    copyInlineEnumMeta(copy, target as EnumRef);
  }
}

function assertNeverRef(ref: never): never {
  throw new Error(`Unhandled type reference: ${JSON.stringify(ref)}`);
}

/**
 * Walk a schema's properties and materialise every inline object as a model.
 * `componentSchemas` is optional and only feeds `buildFieldFromSchema`, so a
 * field that `$ref`s a component can take its `example`/`examples` from it;
 * callers without the component map at hand simply omit it.
 * `siblingProperties` is the parent object's full property set, for callers
 * that see more of it than this schema shows (see `elementContextName`).
 * `reservedNames` is set only on the re-entry for a field's array items or
 * map values: the inline names that field's siblings mint, which a union
 * among the items or values must step around exactly as `schemaToTypeRef`
 * does when it hands the same set down (`reservedNamesFor`).
 *
 * The recursion follows the document's own inline structure only: a `$ref`
 * is resolved solely to read a component's property list for typing (an
 * augmentation's inherited fields, a sibling set), never descended into, so
 * the depth is bounded by the document's inline nesting and no component
 * graph — self-extending, mutually extending, or reused at several levels —
 * can make it run away.
 */
export function extractInlineModelsFromProperties(
  schema: SchemaObject,
  results: Model[],
  parentName?: string,
  componentSchemas?: Record<string, SchemaObject>,
  siblingProperties?: ReadonlyMap<string, SchemaObject>,
  reservedNames?: ReadonlySet<string>,
): void {
  const properties = schema.properties ?? {};
  const allOfSchemas = schema.allOf ?? [];
  // Every property the parent object exposes, so array items and map values
  // can step aside from a sibling that would mint their name (see
  // `elementContextName`). A caller that sees more siblings than this schema
  // shows — an `allOf` member, an envelope field — passes them in.
  const siblings = siblingProperties ?? collectProperties(schema);
  // The names a union under `fieldName` must not take: the set handed down
  // for array items / map values, else what the field's siblings mint.
  const reservedFor = (fieldName: string): ReadonlySet<string> =>
    reservedNames ?? reservedInlineNames(fieldName, siblings, parentName);

  for (const sub of allOfSchemas) {
    if (sub.properties) {
      extractInlineModelsFromProperties(sub, results, parentName, componentSchemas, siblings, reservedNames);
    }
  }

  for (const [fieldName, rawFieldSchema] of Object.entries(properties)) {
    if (!isDeclaredProperty(rawFieldSchema, componentSchemas)) continue;
    // Dispatch on the shape `schemaToTypeRef` named: it strips nullable
    // wrappers before deciding whether a field is an object, array, or map,
    // so a nullable field must be unwrapped here the same way or its inline
    // object / array items / map values are referenced but never extracted.
    const fieldSchema = unwrapNullableField(rawFieldSchema);
    // One keyword types the field (`classifyInlineSchema`, the order
    // `schemaToTypeRef` follows), so exactly one branch below runs and the
    // models it builds are the ones the field's type references: a schema
    // carrying both `items` and `oneOf` yields the union's variants, never an
    // item model under a variant's name.
    const kind = classifyInlineSchema(fieldSchema);
    // Direct inline object with properties (with or without explicit type: 'object',
    // including the nullable `type: ['object', 'null']` form)
    if (kind === 'object') {
      const baseName = toPascalCase(fieldName);
      const modelName = qualifyInlineModelName(baseName, parentName);
      results.push(buildInlineModel(modelName, fieldSchema, componentSchemas));
      extractInlineObjectModels(modelName, fieldSchema, results, componentSchemas);
    }

    // Array: schemaToTypeRef types the items with the field's own context
    // name and parent, so every inline model reachable through the items — a
    // plain inline object, the variants of an `items.oneOf`, a nested array
    // or map — is named exactly as if the items schema were the field itself
    // (`shapes` → `CreateDrawingRequestShape`, `SquareCreateDrawingRequestShape`).
    // Re-enter with a synthetic property named by `elementContextName` — the
    // field itself, or `<field>_item` when a sibling would take the singular
    // name — so the branches in this function do the extraction with
    // byte-for-byte identical naming.
    if (kind === 'array') {
      for (const [name, item] of tupleEntries(fieldSchema, fieldName, parentName, siblings)) {
        extractInlineModelsFromProperties(
          { properties: { [name]: item } },
          results,
          parentName,
          componentSchemas,
          undefined,
          reservedFor(fieldName),
        );
      }
    }
    const arrayItems = kind === 'array' ? fieldSchema.items : undefined;
    if (arrayItems) {
      const itemContext = elementContextName(fieldName, 'item', siblings, parentName, arrayItems);
      extractInlineModelsFromProperties(
        { properties: { [itemContext]: arrayItems } },
        results,
        parentName,
        componentSchemas,
        undefined,
        reservedFor(fieldName),
      );
    }

    // Map (`additionalProperties` / `patternProperties` on a property-less
    // object): schemaToTypeRef types the values the same way it types array
    // items, so a map of inline objects references `${Parent}${SingularField}`
    // (`layers` on `CreateDrawingRequest` → `CreateDrawingRequestLayer`), or
    // `<Parent><Field>Value` when a sibling takes the singular name. Re-enter
    // with the value schema as a synthetic property of that name.
    if (kind === 'map') {
      const valueSchema = mapValueSchema(fieldSchema);
      if (valueSchema) {
        const valueContext = elementContextName(fieldName, 'value', siblings, parentName, valueSchema);
        extractInlineModelsFromProperties(
          { properties: { [valueContext]: valueSchema } },
          results,
          parentName,
          componentSchemas,
          undefined,
          reservedFor(fieldName),
        );
      }
    }

    // A field expressed via `allOf`, read as `schemaToTypeRef` reads it
    // (`readInlineAllOf`, the one decision):
    //  - `'merged'` — a `$ref` member plus an inline object member
    //    (`isInlineAllOfMember`), or several inline members one of which
    //    declares properties inline (`declaresInlineProperties`; the one
    //    member that types the schema and carries a union apart, which is
    //    `'unwrapped'`, #732): the field
    //    is typed as the model `<Parent><Field>`; merge the referenced
    //    component(s) and the inline members into that model
    //    (`materializeMergedAllOf`), with every inherited property typed
    //    under its component — `Base.meta` stays `BaseMeta`, a
    //    self-reference `Base.child` stays `BaseChild` — and only the inline
    //    members' own properties, a variant's included, qualified under the
    //    merged model and recursed into. The component pass already
    //    materialized whatever the inherited properties reference, so nothing
    //    is duplicated; a component that extends itself through a field
    //    simply points back at a model that exists, and a component reused by
    //    several nested augmentations hands each of them its full field
    //    list. The model is built whatever fields the merge yields, since the
    //    reference that names it exists;
    //  - `'unwrapped'` — a single non-`$ref` member, or the one member that
    //    types the schema beside members that only annotate or limit it, a
    //    union included: typed as the field itself, so re-enter with it as
    //    the field (same siblings);
    //  - `'reference'` — `$ref` members only: a plain reference to the first
    //    component, nothing to materialize.
    if (kind === 'allOf' && fieldSchema.allOf) {
      const reading = readInlineAllOf(fieldSchema.allOf, fieldSchema, componentSchemas);
      if (reading === 'merged') {
        const modelName = qualifyInlineModelName(toPascalCase(fieldName), parentName);
        materializeMergedAllOf(modelName, fieldSchema, results, componentSchemas);
      } else if (reading === 'unwrapped') {
        // Re-enter with the member as the field (same siblings), carrying the
        // wrapper's limits, flag and link (`unwrappedAllOfMember`).
        extractInlineModelsFromProperties(
          { properties: { [fieldName]: unwrappedAllOfMember(fieldSchema) } },
          results,
          parentName,
          componentSchemas,
          siblings,
          reservedNames,
        );
      }
    }

    // oneOf/anyOf containing objects — extract every inline object variant as a
    // model so each gets its own typed class, under the names the union
    // TypeRef references them by (`nameInlineVariants`, the one place that
    // decides them): variant 0 keeps the bare qualified inline name
    // (`ApiKeyCreatedDataOwner`), later variants take their const-
    // discriminator value (`UserApiKeyCreatedDataOwner`), their title, a
    // distinguishing property (`DrawingShapeWithSide`) or, for identical
    // property sets, the position counter — never a name a sibling property
    // mints (`reservedInlineNames`), nor a title another shape takes under
    // the same root (`isContestedTitle`), so no variant overwrites another
    // field's model.
    const unionVariants = kind === 'union' ? (fieldSchema.oneOf ?? fieldSchema.anyOf) : undefined;
    if (unionVariants) {
      const inlineObjectVariants = unionVariants.filter((v) => isInlineObjectSchema(v));
      // Decided once, for the object variants' models and for the collection
      // contexts, which step around those models' children.
      const variantNames: ReadonlyMap<SchemaObject, string> =
        inlineObjectVariants.length > 0
          ? nameInlineVariants(
              fieldSchema,
              qualifyInlineModelName(toPascalCase(fieldName), parentName),
              reservedFor(fieldName),
            )
          : new Map();
      if (inlineObjectVariants.length > 0) {
        const existingByName = new Map(results.map((r) => [r.name, r]));
        for (const variant of inlineObjectVariants) {
          const variantName = variantNames.get(variant);
          if (variantName === undefined) continue;
          const existing = existingByName.get(variantName);
          if (existing) {
            // The name is already in `results`: a context-free title shared
            // by a variant of the identical shape — the one case the naming
            // rules let two variants take one name — references the model
            // already built. Anything else is a clash the naming rules did
            // not reach (a title coinciding with another field's model, two
            // roots read into one list), and the union's reference will
            // resolve to the model that keeps the name, so say so rather
            // than drop the variant silently.
            warnOnVariantNameClash(existing, variant, variantName, parentName, componentSchemas, results);
            continue;
          }
          const model = buildInlineModel(variantName, variant, componentSchemas);
          existingByName.set(variantName, model);
          results.push(model);
          extractInlineObjectModels(variantName, variant, results, componentSchemas);
          // A multi-type variant (`type: ['object', 'array']`) types the
          // items of its array member under the variant's name
          // (`<Variant>Item`, see `variantMemberSchemas`); re-enter with
          // them as a same-named synthetic property so the models line up.
          extractInlineModelsFromProperties(
            { properties: variantMemberSchemas(variant, variantName) },
            results,
            variantName,
            componentSchemas,
          );
        }
      }
      // Every other variant that mints a name is typed under the context
      // `nonObjectVariantContexts` gives it — `<field>_item` / `<field>_value`
      // for an array or map; the field itself or `<field>_variant_<n>` for a
      // nested union, a nullable wrapper around an object, an `allOf`, an
      // inline enum — apart from the object variants' and each other's names,
      // so whatever it mints is extracted the same way: re-entered as a
      // property of that name, the branches above materialize it exactly as
      // the reference names it (`ReqShapesItem` for a `shapes` variant's
      // items; `ReqShapeVariant2`, `BReqShapeVariant2` for the inline object
      // variants of a union nested under the second variant). The context
      // already stepped around the siblings; the re-entry sees none, exactly
      // as `schemaToTypeRef` types the variant.
      for (const [variant, { context, reserved }] of nonObjectVariantContexts(
        fieldName,
        unionVariants,
        siblings,
        parentName,
        variantNames,
        reservedNames,
      )) {
        const member = unwrapNullableField(variant);
        extractInlineModelsFromProperties(
          { properties: { [context]: member } },
          results,
          parentName,
          componentSchemas,
          undefined,
          reserved,
        );
      }
    }
  }
}

/**
 * Warn when a union variant named `variantName` finds a model of that name
 * already in the results list and the two are not the same shape: the
 * variant is not extracted, and the union's reference resolves to the model
 * that keeps the name. The comparison is between the models themselves —
 * the one in the list, however it was built (an ordinary object, an `allOf`
 * merge, a variant), and the one the variant would have produced, with the
 * nested models each would build — by `deepModelFingerprint`, so a `detail`
 * that is `{ radius }` under the first and `{ diameter }` under the variant
 * counts as a different shape although both parents reference one
 * `DrawingCircleDetail`, and an ordinary object of exactly the variant's
 * shape, nested models included, shares the name silently, as a sibling
 * variant of the identical shape does. The warning names the nested models
 * that differ when the parents' own fields agree. Once per variant, since
 * each is visited once.
 */
function warnOnVariantNameClash(
  existing: Model,
  variant: SchemaObject,
  variantName: string,
  parentName: string | undefined,
  componentSchemas: Record<string, SchemaObject> | undefined,
  results: readonly Model[],
): void {
  const candidate = buildInlineModel(variantName, variant, componentSchemas);
  const built: Model[] = [candidate];
  extractInlineObjectModels(variantName, variant, built, componentSchemas);
  if (deepModelFingerprint(existing, results) === deepModelFingerprint(candidate, built)) return;
  const fieldList = (model: Model): string => model.fields.map((f) => f.name).join(', ') || '(no fields)';
  const site = parentName ? ` under ${parentName}` : '';
  const differing =
    modelFingerprint(existing) === modelFingerprint(candidate)
      ? `; nested models differ: ${differingNestedModels(existing, results, candidate, built).join(', ')}`
      : '';
  console.warn(
    `[oagen] Warning: Inline model "${variantName}" is minted twice with different shapes${site} ` +
      `(fields: ${fieldList(existing)} | ${fieldList(candidate)}${differing}) ` +
      `— keeping the first; the second union's reference resolves to it`,
  );
}

/**
 * `modelFingerprint` of `model` extended with the deep fingerprint of every
 * inline model its fields and variants reference, read from `models`, the
 * list it was built into — so two models of the same fields whose nested
 * models differ compare as different shapes. A referenced name no model in
 * the list defines is a component's and stays a name, the same on both
 * sides; a model that reaches itself is read once per path. Sorted by name,
 * so field order plays no part here either.
 */
export function deepModelFingerprint(model: Model, models: readonly Model[]): string {
  const byName = new Map(models.map((m) => [m.name, m]));
  const visiting = new Set<string>();
  const deep = (m: Model): string => {
    visiting.add(m.name);
    const nested = [...new Set(collectModelTypeRefs(m).flatMap((ref) => collectModelRefs(ref)))].sort().map((name) => {
      const referenced = byName.get(name);
      return referenced && !visiting.has(name) ? `${name}=${deep(referenced)}` : name;
    });
    visiting.delete(m.name);
    return `${modelFingerprint(m)}@{${nested.join(',')}}`;
  };
  return deep(model);
}

/** The names of the inline models `a` and `b` reference, directly or below, whose deep fingerprints differ or that only one side defines; sorted. */
function differingNestedModels(a: Model, aModels: readonly Model[], b: Model, bModels: readonly Model[]): string[] {
  const reachable = (model: Model, models: readonly Model[]): Map<string, string> => {
    const byName = new Map(models.map((m) => [m.name, m]));
    const found = new Map<string, string>();
    const visit = (m: Model): void => {
      for (const name of collectModelTypeRefs(m).flatMap((ref) => collectModelRefs(ref))) {
        const referenced = byName.get(name);
        if (!referenced || found.has(name)) continue;
        found.set(name, deepModelFingerprint(referenced, models));
        visit(referenced);
      }
    };
    visit(model);
    return found;
  };
  const left = reachable(a, aModels);
  const right = reachable(b, bModels);
  const names = new Set([...left.keys(), ...right.keys()]);
  return [...names].filter((name) => left.get(name) !== right.get(name)).sort();
}

/** One property of a merged inline `allOf` and the component it is inherited from (null: an inline member's own). */
export interface MergedProperty {
  name: string;
  schema: SchemaObject;
  origin: ComponentOrigin | null;
  /** `true` when only `oneOf`/`anyOf` variants declare it: it holds on a branch, not on every instance. */
  conditional?: true;
}

/** An inline `allOf` read as one object shape; see `mergeAllOfMembers`. */
export interface MergedAllOf {
  /** Every property the members declare, each name once, in the order first declared. */
  properties: MergedProperty[];
  /** The catch-all values from the wrapper and its always-applying members, as on a component (#937). */
  additionalProperties: SchemaObject | undefined;
  /** The wrapper's `required` and every always-applying member's, in order; a variant's is not read. */
  required: string[];
  /** The `$ref` members a component schema answered, each once, in order (a member's component chain included); the bases are `provenance.bases`. */
  resolvedRefs: string[];
  /** The `$ref` members no component schema answers, each once, in order; they contribute nothing. */
  unresolvedRefs: string[];
  /**
   * The bases the merged model names and the base each property's field is
   * taken from unchanged (`Model.bases`, `Field.inheritedFrom`), by the
   * rules a component's own `allOf` follows (`provenanceOf`): the
   * components the `$ref` members land on, a member's direct base only —
   * `resolvedRefs` lists every `$ref` followed, a base's own chain
   * included — and none for an enum, array or primitive component (#755).
   */
  provenance: ModelProvenance;
  /** The wrapper layer's text (`allOfWrapperLayer`): the wrapper's own, else the first annotating member's — a member that declares no type (#555 review); a typing member's stays on that member, a `$ref` member's on its component. */
  description: string | undefined;
  /** The wrapper layer's link, read like its description. */
  externalDocs: ExternalDocs | undefined;
  /** The wrapper's own limits conjoined with its inline members' (a `$ref` member contributes only its sibling keywords). */
  constraints: Constraints | undefined;
  /** `true` when the wrapper itself, or an annotating member, says `deprecated: true`; a typing member's flag is not read (a `$ref` member's stays on its model). */
  deprecated: boolean | undefined;
  /** The wrapper layer's extensions (`extensionsOf`), read like its link; a typing member's stay on that member, a `$ref` member's on its component. */
  extensions: Extensions | undefined;
}

/**
 * The guard of a walk over a member's `allOf` members and union variants
 * that reads a schema in one of two capacities, the second reading all the
 * first does and more: outside the unions that count a `$ref`, where a
 * `$ref` declares nothing, and under one, where it counts
 * (`declaresInlineProperties`: on a branch of two or more variants;
 * `unionReferencesOf`: under any union). The function it returns says
 * whether `schema` is to be read in the capacity given, and records it: a
 * schema is read once in each, and one already read under a union is not
 * read again outside one, which could find nothing more. So a walk ends on
 * a schema that holds itself, and one object written in both places is
 * read in both (Greptile, #717 review: one set for both capacities read
 * the shared `X = { $ref: Pet }` of `{ allOf: [X], oneOf: [X] }` outside
 * the union first and skipped it under it, so the member named no
 * component, where the same member written with two copies of `X` named
 * `Pet`).
 */
function unionWalkGuard(): (schema: SchemaObject, underUnion: boolean) => boolean {
  const outside = new Set<SchemaObject>();
  const under = new Set<SchemaObject>();
  return (schema, underUnion) => {
    if (under.has(schema) || (!underUnion && outside.has(schema))) return false;
    (underUnion ? under : outside).add(schema);
    return true;
  };
}

/**
 * Whether a schema declares object properties inline: `properties` of its
 * own, or — through a nested `allOf` member or a `oneOf`/`anyOf` variant —
 * a schema that does. A `$ref` declares none here, whatever its component
 * holds: it is a reference, and the component keeps its own fields.
 *
 * This is the question every site that reads an inline `allOf` asks of a
 * member — `allOfTypesSchema` (through `classifyInlineSchema`),
 * `schemaToTypeRef`, `mintedInlineNameEntries` and
 * `extractInlineModelsFromProperties` — so they agree on whether the `allOf`
 * mints a merged model: a member written as `{ oneOf: [{ properties: … },
 * …] }` carries fields `mergeAllOfMembers` reads, so it counts exactly as a
 * member written as `{ properties: … }` does (workos/oagen#283: it did not,
 * and `allOf: [{ $ref }, { oneOf: […] }]` was typed as the bare reference
 * while the variants' fields were dropped). A `$ref` written as a union's
 * variant is another question, asked beside this one wherever several
 * members type the `allOf` (`referencesThroughUnion`; #717): it names a
 * component under a union of one variant and under a nullable wrapper as
 * it does under a union of several, which alone is counted here. Counted
 * so, a member says that a merge would read fields from it, not that the
 * `allOf` is one: the one member that types an `allOf` and carries a union
 * is that union, whatever its variants declare (`carriesUnion`,
 * `readInlineAllOf`; #732).
 */
export function declaresInlineProperties(schema: SchemaObject): boolean {
  return declaresProperties(schema, () => true);
}

/**
 * Whether a merge would read a property from a schema that declares them
 * inline as `declaresInlineProperties` reads it — `properties` of its own,
 * of a nested `allOf` member or of a `oneOf`/`anyOf` variant, at any depth
 * — with each `$ref` variant of a union of two or more variants counted by
 * what the merge reads through it (`variantDeclaresProperties`), not
 * whatever it names. What a `required` list written beside the schema has
 * to add to (`readInlineAllOf`): a `$ref` variant to a primitive, an
 * array, an enum, a union of none but those or an object with no property
 * declares nothing a `required` constrains (#732: the `$ref` counted
 * whatever it named, so `{ allOf: [{ anyOf: [{ $ref: Nick }, { type:
 * 'integer' }] }], required: [name] }` over a string `Nick` was a model
 * with no fields), while one to a component that reaches its properties
 * through a nullable wrapper, a union or an alias declares them as the
 * object itself does: `{ allOf: [{ anyOf: [{ $ref: MaybeOwner }, { type:
 * 'string' }] }], required: [name] }` over `MaybeOwner: { oneOf: [{
 * properties: { name } }, { type: 'null' }] }` is the merged model with
 * `name` required, as over `Owner` (Greptile, #732 review: the component
 * was asked as a `$ref` member's is, `contributesProperties`, which read
 * no union then, so the list was dropped with the merge).
 */
function declaresMergedProperties(schema: SchemaObject, componentSchemas?: Record<string, SchemaObject>): boolean {
  return declaresProperties(schema, (reference) => variantDeclaresProperties(reference, componentSchemas));
}

/**
 * Whether a merge reads a property from `variant`, a `oneOf`/`anyOf`
 * variant: so when the reader the merge flattens a variant with
 * (`readVariant`, through `declareVariant`) declares one — the variant's
 * own, its `allOf` members', those of a nullable wrapper's one variant and
 * of each branch of a union nested in it, and, through a `$ref`, the
 * variant itself or one met under it, those the component it names
 * declares, read the same way. Asked by running that reader, so the two
 * cannot disagree on what a component reached through a wrapper, a union
 * or a chain of aliases declares. The component is the document's where no
 * map is handed in (`documentComponentSchemas`), as the merge reads it.
 */
function variantDeclaresProperties(variant: SchemaObject, componentSchemas?: Record<string, SchemaObject>): boolean {
  const declared = new Map<string, PropertyDeclarations>();
  readVariant(declared, variant, componentSchemas ?? documentComponentSchemas(), new Set(), new Set());
  return declared.size > 0;
}

/** The one walk `declaresInlineProperties` and `declaresMergedProperties` make; `countsReference` says whether a `$ref` variant of a union of two or more variants counts. */
function declaresProperties(schema: SchemaObject, countsReference: (reference: SchemaObject) => boolean): boolean {
  const enter = unionWalkGuard();
  // `onBranch`: under a variant of a union of two or more non-null
  // variants, where a `$ref` declares what its component declares — the
  // merge flattens the component's properties in (`declareVariant`), so
  // `allOf: [{ $ref: Pet }, { oneOf: [{ $ref: Owner }, { $ref: Shelter }]
  // }]` is the merged model, not a bare reference to `Pet` with the union
  // dropped (#398). A nullable wrapper is no union, nor is a union of one
  // variant: each is read as its one variant, as the type builder reads it
  // (`nullableAxisBranch`, per keyword; `loneUnionVariant`), so `{ oneOf: [{
  // $ref: PetId }], nullable: true }` beside a `description` stays the
  // reference (#555). Beside another member that types the `allOf`, the
  // `$ref` such a member is read as counts as a `$ref` member's does
  // (`unionReferencesOf`; #717).
  const declares = (s: SchemaObject, onBranch: boolean): boolean => {
    if (!enter(s, onBranch)) return false;
    // On a branch a `$ref` declares what its component declares: nothing,
    // for one to a schema that says nothing of what an instance is, which
    // brings no object to a merge (`referenceReadInPlace`; #731), whatever
    // the caller counts a `$ref` as.
    if (s.$ref) return onBranch && referenceReadInPlace(s) === undefined && countsReference(s);
    if (s.properties) return true;
    if ((s.allOf ?? []).some((sub) => declares(sub, onBranch))) return true;
    return unionAxesOf(s).some((axis) => {
      const branch = nullableAxisBranch(s, axis);
      if (branch) return declares(branch, onBranch);
      const variants = axis.filter((variant) => !isNullSchema(variant));
      return variants.some((variant) => declares(variant, onBranch || variants.length > 1));
    });
  };
  return declares(schema, false);
}

/**
 * The `$ref`s an `allOf` member names through a union of its own: every
 * `$ref` written as a variant of a `oneOf` or an `anyOf` the member
 * carries — its own, one an `allOf` member of its own writes, or one a
 * variant writes, at any depth — as the document writes it, in order. None
 * for a member that is a `$ref` itself: the reference is then the member.
 *
 * JSON Schema reads `{ oneOf: [{ $ref: Pet }] }` as it reads `{ $ref: Pet
 * }`, and beside an object member `{ oneOf: [{ $ref: Pet }, { type: 'null'
 * }] }` too, so a member that names a component this way is one of the
 * objects its `allOf` conjoins, exactly as a `$ref` member is, however many
 * variants the union holds and whichever keyword spells it — the reading
 * both merge readers already make of it (`mergeAllOfMembers`,
 * `readComponentAllOfMember`: a nullable wrapper's one variant as one more
 * member, any other variant flattened, `declareVariant`). The weighers of
 * an `allOf` member counted such a `$ref` only under a union of two or more
 * variants (`declaresInlineProperties`), so a union of one, or a nullable
 * wrapper around one, counted neither as a reference nor as a member that
 * brings properties (workos/oagen#717: `allOf: [{ oneOf: [{ $ref: Pet }] },
 * { $ref: Owner }]` was the reference to `Owner`, `Pet` dropped without a
 * word; `allOf: [{ oneOf: [{ $ref: Pet }] }, { oneOf: [{ $ref: Owner }] }]`
 * no reading at all, and `unknown`; and `{ oneOf: [{ $ref: Pet }], anyOf:
 * [{ $ref: Owner }] }` two unions that compose nothing, typed by the
 * `oneOf` alone — while each of the three as a component was the model of
 * `name` and `ownerId`).
 *
 * The one answer every weigher of an `allOf` member asks
 * (`referencesThroughUnion`): `readInlineAllOf`, `allOfTypesSchema` — and
 * through it `classifyInlineSchema`, `besideUnionsCompose` and the fold —
 * the splice (`splicesIntoAllOf`) and the conjunction of two declarations
 * (`conjoinTypedDeclarations`). A schema met again on the walk names
 * nothing more, in the capacity it was read in (`unionWalkGuard`): one
 * object the member holds both outside its unions and under one — `{
 * allOf: [X], oneOf: [X] }` with one `X = { $ref: Pet }`, which a
 * `transformSpec` hook or a YAML anchor writes — is named by the union, as
 * two copies of it are.
 *
 * A `$ref` to a schema that says nothing of what an instance is
 * (`saysWhatInstanceIs`: `Described: { description: 'Any owner.' }`,
 * `NotNull: { not: { type: 'null' } }`, an alias of one) names no
 * component a merge conjoins, and is not among them: the member is
 * weighed as the `$ref` in its place is, and that `$ref`, as a member, is
 * the keywords written in its place and no second `$ref`
 * (`referenceReadInPlace`; workos/oagen#731). So `{ oneOf: [{ $ref:
 * Described }] }` is weighed as `{ oneOf: [{ description: 'Any owner.' }]
 * }` is — a member that brings no object to a merge — and `allOf: [{
 * oneOf: [{ $ref: Described }] }, { $ref: Owner }]` is the reference to
 * `Owner`, as `allOf: [{ $ref: Described }, { $ref: Owner }]` is (each was
 * the merge, a copy of `Owner` under a name of its own). Only the weight
 * changes: the union is typed, limited and asked about `null` as it was,
 * where a `$ref` among the variants is a type whatever it names (#715).
 */
export function unionReferencesOf(member: SchemaObject): SchemaObject[] {
  const enter = unionWalkGuard();
  const references: SchemaObject[] = [];
  const read = (s: SchemaObject, underUnion: boolean): void => {
    if (!enter(s, underUnion)) return;
    if (s.$ref !== undefined) {
      // One to a schema that says nothing of what an instance is names no
      // component a merge conjoins, under a union as beside one, where it
      // is the keywords written in its place (`referenceReadInPlace`; #731).
      if (underUnion && referenceReadInPlace(s) === undefined) references.push(s);
      return;
    }
    for (const sub of s.allOf ?? []) read(sub, underUnion);
    for (const variants of unionAxesOf(s)) for (const variant of variants) read(variant, true);
  };
  read(member, false);
  return references;
}

/**
 * Whether an `allOf` member that is no `$ref` names a component through a
 * union of its own (`unionReferencesOf`): `{ oneOf: [{ $ref: Pet }] }`, `{
 * anyOf: [{ $ref: Pet }, { type: 'null' }] }`, OAS 3.0 `{ oneOf: [{ $ref:
 * Pet }], nullable: true }`, a union of one around either, an `allOf`
 * around one. Such a member is one of the objects the `allOf` conjoins, as
 * a `$ref` member is and whatever the `$ref` names: beside another member
 * that types the schema the `allOf` is a merge (`readInlineAllOf`), never
 * the other member alone and never no reading (#717). (A union of one
 * `$ref` in a merge that reaches no property is read as that `$ref` before
 * this question: `namedSchemasInPlace`; workos/oagen#864.) Alone, or beside
 * members that only annotate or limit it, it is still the member the
 * `allOf` is read as — the union of one variant or the nullable wrapper
 * the type builder types it as (#445, #555).
 */
export function referencesThroughUnion(member: SchemaObject): boolean {
  return unionReferencesOf(member).length > 0;
}

/**
 * Whether an `allOf` member carries a union of its own, as the type
 * builder types one: a `oneOf` or an `anyOf` that types the schema it is
 * written on (`unionTypesSchema`; one of bare limits types nothing) — of
 * several variants or of one, whatever the variants are — written by the
 * member itself, by a member of an `allOf` of its own, or by the one
 * variant of a nullable wrapper it writes, at any depth. A nullable
 * wrapper is no union (`nullableAxisBranch`, per keyword): it is the
 * variant it wraps, and carries what that variant carries. None for a
 * `$ref`: nothing beside one is read.
 *
 * A merge flattens such a member (`mergeAllOfMembers`): each variant's
 * properties become optional fields of one model, and a variant that is
 * no object — a primitive, an array, a `$ref` to a component that is one —
 * contributes nothing. That is the reading where the `allOf` conjoins the
 * member with another that types the schema. Where it is the one member
 * that does (`allOfTypingMember`), the others only annotating or limiting
 * it, there is nothing to conjoin it with, and the `allOf` is the member:
 * the union the same member alone is read as (`readInlineAllOf`,
 * `'unwrapped'`; workos/oagen#732: `allOf: [{ anyOf: [{ $ref: Owner }, {
 * type: 'string' }] }, { description }]` was the merged model `{ name? }`,
 * the `string` variant dropped, and with `anyOf: [{ $ref: Nick }, { type:
 * 'integer' }]` over a string `Nick` a model with no fields, where the
 * lone member, and the same text written beside the `allOf`, gave `Owner |
 * string` and `string | integer`). A schema met again on the walk carries
 * nothing more, and neither does a value that is no Schema Object
 * (`isSchemaObject`), which has no keyword to ask. Asked of a member the
 * readers can read as written (`isReadableSchema`): one they cannot is
 * left to the reading it had (`readInlineAllOf`).
 */
export function carriesUnion(member: SchemaObject): boolean {
  const seen = new Set<SchemaObject>();
  const carries = (s: SchemaObject): boolean => {
    if (!isSchemaObject(s) || seen.has(s)) return false;
    seen.add(s);
    if (s.$ref !== undefined) return false;
    const union = unionAxesOf(s).some((variants) => {
      const branch = nullableAxisBranch(s, variants);
      return branch ? carries(branch) : unionTypesSchema(variants);
    });
    return union || (s.allOf ?? []).some(carries);
  };
  return carries(member);
}

/**
 * Whether an `allOf` member is an inline object member — one that, beside a
 * `$ref` member, makes the `allOf` an augmentation model rather than a plain
 * reference (`schemaToTypeRef`): not a `$ref`, and either `type: 'object'`
 * or declaring properties inline (`declaresInlineProperties`).
 */
export function isInlineAllOfMember(member: SchemaObject): boolean {
  return !member.$ref && (member.type === 'object' || declaresInlineProperties(member));
}

/** How an inline `allOf` is read; see `readInlineAllOf`. */
export type InlineAllOfReading = 'merged' | 'unwrapped' | 'reference';

/**
 * The one decision every site makes of an inline `allOf` — `schemaToTypeRef`
 * when it types the schema, `mintedInlineNameEntries` when it predicts the
 * names, the field extractor and `extractInlineModelDeep` when they build
 * the models, `extractDirectResource` when it reads the body of an exact
 * `2xx` status code — so a model is built exactly when a reference names it:
 *
 *   - `'merged'`: a `$ref` member beside an inline object member
 *     (`isInlineAllOfMember`), or, without a `$ref`, several members one of
 *     which declares properties inline (`declaresInlineProperties`) —
 *     beside another member that types the schema, or as an inline object
 *     that carries no union; the one member that types the schema and
 *     carries a union is `'unwrapped'`, below. The
 *     schema is the merged model `mergeAllOfMembers` reads, built with
 *     whatever fields the merge yields: an empty `properties: {}` is an
 *     inline object with no fields, as it is as a plain field or a union
 *     variant (`isInlineObjectSchema`), so its model is built with none
 *     rather than left for the reference to dangle on.
 *   - `'unwrapped'`: a single non-`$ref` member with nothing beside it that
 *     adds to it, typed and extracted as the schema itself
 *     (`unwrappedAllOfMember`, which carries the wrapper's limits, flag and
 *     link onto it). A `required` list the wrapper writes beside a lone
 *     member the merge would read properties from (`declaresMergedProperties`:
 *     its own, a nested member's or a variant's, a `$ref` variant's
 *     component's included) adds to
 *     it: the schema is then the merged model, which reads both lists
 *     (workos/oagen#359 review: the unwrap carried the member's `required`
 *     only, so `{ allOf: [{ properties: { name } }], required: [name] }`
 *     left `name` optional). Beside a member that declares none — an
 *     array, a primitive, an enum — `required` constrains nothing, and the
 *     member is the schema. Members beside it that declare no type of
 *     their own (`declaresType`: a `description`, a `deprecated`, a
 *     `maxLength`, an `x-*` key, `items` that declare none themselves) add
 *     nothing to it either — they annotate or limit the schema, as the
 *     wrapper's own keywords do — so the one member that declares a type
 *     is the schema when every other member declares none
 *     (`allOfTypingMember`): `allOf: [{ type: 'string', enum: ['cat',
 *     'dog'] }, { description: 'The kind of pet.' }]` is that enum,
 *     documented by the second member, exactly as `{ allOf: [{ type:
 *     'string', enum: [...] }], description }` is (workos/oagen#555: it
 *     was `unknown`, the description lost with it), and `allOf: [{ type:
 *     'array', items: { $ref: Owner } }, { items: { description } }]` is
 *     an `Owner[]` whose items the second member documents
 *     (`annotatedTypingMember`; the #555 review). A member that carries a
 *     union of its own (`carriesUnion`: a `oneOf` or an `anyOf` of several
 *     variants or of one) is read so whatever its variants are — `$ref`s
 *     to components of any kind, inline objects, primitives — since a
 *     merge would flatten them into one model with nothing beside the
 *     member to conjoin it with: `allOf: [{ anyOf: [{ $ref: Owner }, {
 *     type: 'string' }] }, { description }]` is `Owner | string`, described
 *     by the second member, as `{ allOf: [{ anyOf: [...] }], description }`
 *     is (workos/oagen#732: any member that declared properties inline, a
 *     `$ref` variant of a union of two or more variants counted among
 *     them, made the `allOf` `'merged'` before the one typing member was
 *     asked for, so this was the model `{ name? }`, the `string` variant
 *     dropped, and `anyOf: [{ $ref: Nick }, { type: 'integer' }]` over a
 *     string `Nick` a model with no fields). A `required` list written
 *     beside such a member — `wrapper`'s, or another member's — adds to
 *     the objects it names, as beside a lone member, and the schema is
 *     then the merged model; the list the member writes itself is its
 *     own. An inline object that carries no union stays `'merged'` beside
 *     members that only annotate or limit it, and so does a nullable
 *     wrapper around one, which is no union — and a union member the type
 *     builder cannot read as written (`isReadableSchema`: a keyword
 *     written as another kind of value at any depth, `enum: 'cat'` under a
 *     variant), which keeps the reading it had, so a document that parsed
 *     still parses.
 *     Two members that each declare a type, neither of them properties —
 *     two primitives, say — are read as neither, and `allOfTypesSchema`
 *     leaves such a schema to its own keywords.
 *   - `'reference'`: a single `$ref` member with nothing beside it that adds
 *     to the component — a `description`, limits — is that component, and
 *     nothing is minted. A second `$ref` member — one to a schema that
 *     says what an instance is: one to a schema that says nothing of it
 *     only annotates the `allOf` (below; #731), and one to a component
 *     the first names too, or to one either extends, adds nothing to it
 *     (below; #733), and one in a merge that reaches no property is the
 *     schema that it names, written in its place (below; #864) — or a
 *     `required` list
 *     (`wrapper`'s own, or a member's) adds to it: the schema is then the
 *     merged model, which carries every component's properties and every
 *     `required` (workos/oagen#359 review: `allOf: [{ $ref: Pet },
 *     { $ref: Owner }]` was `Pet`, `Owner`'s fields gone; `allOf: [{ $ref:
 *     Pet }], required: [name]` was `Pet` with `name` optional). A
 *     `required` adds to the component only when the component declares
 *     properties the merge would read — its own, its `allOf` chain's, or
 *     those of the one variant a nullable `oneOf`/`anyOf` wrapper it is
 *     wraps (`contributesProperties`; workos/oagen#768: the wrapper was
 *     not followed, so `{ allOf: [{ $ref: MaybeOwner }], required: [name]
 *     }` over `MaybeOwner: { oneOf: [{ properties: { name } }, { type:
 *     'null' }] }` dropped the list and was the reference, where over the
 *     type-list spelling of `MaybeOwner` it was the merged model): JSON
 *     Schema applies `required` to an object instance only, so beside a
 *     `$ref` to an array, a primitive, an enum, a union of several
 *     variants or a nullable wrapper around one of these it constrains
 *     nothing, and the reference stands (the same review: `{ allOf: [{
 *     $ref: Pets }], required: [name] }` with `Pets` an array became an
 *     empty object model). A ref no component answers declares nothing
 *     here, and stays the reference.
 *
 * A member that is itself an `allOf` is read by what it holds
 * (workos/oagen#675), since JSON Schema reads `{ allOf: [{ allOf: [A] }, B]
 * }` as it reads `{ allOf: [A, B] }`. The members are read with each bare
 * `allOf` among them spliced open into its own members wherever several
 * members type the schema (`splicedAllOfMembers`, the reading
 * `spliceNestedAllOf` makes of the schema itself), so `allOf: [{ allOf: [{
 * $ref: Owner }] }, { $ref: Tag }]` and `allOf: [{ allOf: [{ $ref: Owner }]
 * }, { allOf: [{ $ref: Tag }] }]` are `'merged'`, as `allOf: [{ $ref:
 * Owner }, { $ref: Tag }]` is (the first was `'reference'` and typed `Tag`,
 * `Owner`'s fields lost; the second no reading, and `unknown`), and
 * `allOf: [{ allOf: [{ type: 'string' }] }, { allOf: [{ minLength: 1 }] }]`
 * is `'unwrapped'`. The one member that types the schema is still the
 * member it is read as, a wrapper included (`allOf: [{ allOf: [{ $ref:
 * Owner }] }]` is `'unwrapped'`, and its member the reference). A member
 * that composes an object through an `allOf` of its own and is not
 * spliced open (`composesObjectMember`: a lone wrapper; one that writes
 * `additionalProperties`, or a `type` naming `null`, beside its `allOf`) is
 * one of the objects a merge conjoins, as a `$ref` or an inline object
 * member is: beside a `$ref` or another typing member the schema is
 * `'merged'` rather than read as the other member alone, and a `required`
 * list written beside it adds to it as it adds to a `$ref` (`{ allOf: [{
 * allOf: [{ $ref: Owner }] }], required: [name] }` is `'merged'`, as `{
 * allOf: [{ $ref: Owner }], required: [name] }` is; it was `'unwrapped'`,
 * the list lost).
 *
 * A member that names a component through a union of its own
 * (`referencesThroughUnion`: `{ oneOf: [{ $ref: Pet }] }`, `{ anyOf: [{
 * $ref: Pet }, { type: 'null' }] }`, OAS 3.0 `{ oneOf: [{ $ref: Pet }],
 * nullable: true }`, a union of one around either, an `allOf` on the way)
 * is one of the objects a merge conjoins too, as the `$ref` in its place
 * is and whatever the `$ref` names (workos/oagen#717): beside a `$ref`
 * member, or any other member that types the schema, the `allOf` is
 * `'merged'` — `allOf: [{ oneOf: [{ $ref: Pet }] }, { $ref: Owner }]` and
 * `allOf: [{ oneOf: [{ $ref: Pet }] }, { oneOf: [{ $ref: Owner }] }]` are
 * the model of `name` and `ownerId` the same schemas are as components
 * (the first was `'reference'` and typed `Owner`, `Pet` dropped; the
 * second no reading, and `unknown`) — and a `required` list adds to it as
 * it adds to the `$ref`, when the component declares properties (`{ allOf:
 * [{ oneOf: [{ $ref: Pet }] }], required: [name] }` is `'merged'`; it was
 * the union of one `Pet`, the list lost). The merge reads the member as it
 * always read one (`mergeAllOfMembers`): a nullable wrapper's one variant
 * as one more member, any other variant flattened as branch-only fields.
 * Alone, or beside members that only annotate or limit it, such a member
 * is still the member the `allOf` is read as (`'unwrapped'`): the union of
 * one variant, or the nullable reference, the type builder types it as
 * (#445, #555) — and the union of two or more variants, as any member
 * that carries a union is (#732). A `required` list adds to it only when
 * a component it names declares properties the merge would read: beside
 * `{ anyOf: [{ $ref: Nick }, { type: 'integer' }] }` over a string `Nick`
 * it constrains nothing, alone or beside such members (#732: the `$ref`
 * variant counted whatever it named, and the schema was a model with no
 * fields). What the merge reads through a `$ref` variant of a union of two
 * or more is asked of the reader it flattens the variant with
 * (`variantDeclaresProperties`), so a component that reaches its
 * properties through a nullable wrapper (`MaybeOwner: { oneOf: [{
 * properties: { name } }, { type: 'null' }] }`, OAS 3.0 `nullable: true`
 * beside the `oneOf`), a union of its own or a chain of aliases keeps the
 * list, and the merge, as the object itself does.
 *
 * A `$ref` member to a schema that says nothing of what an instance is
 * (`saysWhatInstanceIs`) — `Described: { description: 'Any owner.' }`,
 * `NotNull: { not: { type: 'null' } }`, limits, flags, a `title`, an
 * `example`, `{}`, a union of bare limits, a JSON Schema boolean, an alias
 * of one, a wrapper around nothing else — is no second `$ref`: beside a
 * schema that says what one is (`allOfSaysWhatInstanceIs`: another member,
 * a `$ref` or written inline, or `wrapper` by a keyword of its own) it
 * only annotates, limits or vetoes `null` for the `allOf`, and the members
 * are read with the keywords it names written in its place
 * (`splicedAllOfMembers`, `referencesReadInPlace`; workos/oagen#731). So
 * `allOf: [{ $ref: Owner }, { $ref: NotNull }]` is `'reference'` and typed
 * `Owner`, as `allOf: [{ $ref: Owner }, { not: { type: 'null' } }]` is,
 * and `allOf: [{ $ref: Owner }, { $ref: Described }]` over a nullable
 * `Owner` is `nullable<Owner>`, as `allOf: [{ $ref: Owner }, {
 * description: 'Any owner.' }]` is (each was `'merged'`, any two `$ref`
 * members being a merge whatever the second named: `PetOwner`, a second
 * model with `Owner`'s fields, and `oagen diff` between the two spellings
 * exited 2) — whichever member comes first, however many such `$ref`s
 * there are, and wherever the `allOf` is written. Two `$ref`s that each
 * name a schema that says what an instance is are a merge still where the
 * merge reaches a property (below; #864), with or
 * without such a `$ref` beside them, and so is a `$ref` beside an inline
 * object member. The schema that says what an instance is may be written
 * inline as well (workos/oagen#769): with `When: { format: 'date-time',
 * description: 'When to remind.' }`, `allOf: [{ type: 'string' }, { $ref:
 * When }]` is `'unwrapped'`, the `string` with that `format` and that text
 * `allOf: [{ type: 'string' }, { format: 'date-time', description: 'When
 * to remind.' }]` is (it was `'reference'`, and `unknown`). And it may be
 * `wrapper` itself, by a keyword beside its `allOf` (workos/oagen#790):
 * `{ type: 'string', allOf: [{ $ref: When }] }` is the same `string`,
 * typed by the keyword beside the `allOf` (it was `'reference'` and
 * `unknown` too, where the same keyword written as a member was read).
 * Where nothing says what an instance is
 * the `$ref`s stay as written and the `allOf` is read as it was: one
 * `$ref` to such a schema is the reference, typed `unknown` as its
 * component is (#569), alone or beside members that only annotate or
 * limit it, and two are the model with no fields two `$ref`s always were
 * (#715).
 *
 * A `$ref` member to a component another `$ref` member's component already
 * is, is no second `$ref` either (`typingReferences`; workos/oagen#733):
 * one to the component an earlier `$ref` names, and one to a component
 * another's extends, reaching it through its own `allOf` chain — it, or a
 * component it is only another name for (`extendsComponent`: `TagAlias: {
 * $ref: Tag }` beside `{ $ref: TagOutput }` adds nothing either). Every
 * instance of the narrower component is an
 * instance of the wider, so the wider adds nothing to the `allOf`: with
 * `TagOutput: { allOf: [{ $ref: Tag }, { required: ['label'] }] }`, `allOf:
 * [{ $ref: Tag }, { $ref: TagOutput }]` is `'reference'` and typed
 * `TagOutput`, as `allOf: [{ $ref: TagOutput }]` is, in either member
 * order, and `allOf: [{ $ref: Tag }, { $ref: Tag }]` is `Tag` (each was
 * `'merged'`, any two `$ref` members being a merge whatever they named:
 * a model with `TagOutput`'s fields under the name of the place the
 * `allOf` is written at, one copy per place, and `oagen diff` to the
 * document that writes `{ $ref: TagOutput }` exited 2). So is the `allOf`
 * two members' declarations of one property conjoin into
 * (`combineDeclarations`): `tag: { $ref: Tag }` on a base and `tag: {
 * $ref: TagOutput }` on the member that narrows it is a `tag` typed
 * `TagOutput`, where it was `PetOutputTag`. Whatever else the `allOf`
 * holds is read as beside the one `$ref` that stands: a member that only
 * annotates or limits it leaves it `'reference'`, and an inline object
 * member, a `required` list that adds to it or a `$ref` to a component
 * neither extends make it `'merged'`, every member read by the merge as
 * before. Its `null` is the one the merge of both admitted
 * (`allOfVetoesNull`). The `allOf` a component is composed of is not read
 * so: `wrapper` standing for a component's own schema, every `$ref`
 * member counts, as it did.
 *
 * A merge that can read no property is no merge (`splicedAllOfMembers`,
 * `namedSchemasInPlace`; workos/oagen#864). Two `$ref` members to
 * components that are no object bring no property: two string components,
 * two array components, an enum beside a string component, a string beside
 * an integer component. Neither does a union of one `$ref` to such a
 * component beside another member that types the schema. The members are
 * then read with the first `$ref` as written and each later `$ref` as the
 * schema that it names. With `Name: { type: 'string', maxLength: 20 }` and
 * `Text: { type: 'string' }`, `allOf: [{ $ref: Name }, { $ref: Text }]` is
 * `'reference'` and typed `string` with the `maxLength`, as `allOf: [{
 * $ref: Name }, { type: 'string' }]` is. `allOf: [{ oneOf: [{ $ref: Name
 * }] }, { anyOf: [{ $ref: Text }] }]` is the same `string`. (Each was
 * `'merged'`: a model with no fields under the name of the place, at a
 * field, an array item, a map value, a union variant, a parameter, a
 * header, a request body, a response body and a webhook payload.) The
 * first `$ref` stands whatever the later ones name, because the readers
 * do not weigh an inline member that is no object beside a `$ref`:
 * `allOf: [{ $ref: Name }, { type: 'integer' }]` is the same `string`. A
 * merge that reaches a property stays a merge: two object components, an
 * object component beside a string component, a union of models beside a
 * string component. So do two `$ref`s to components that only annotate
 * (#715), and two members written inline (#555), which hold no `$ref`
 * that could stand.
 *
 * `allOfTypesSchema` admits no other shape as an `allOf`. `wrapper` is the
 * schema the `allOf` is written on, for its own `required`, for whether
 * it is a component's own, and for whether it says what an instance is
 * beside its `allOf`; a site reading bare members passes none.
 * `componentSchemas` resolves the `$ref`; a site handed none reads the
 * document's components (`componentSchemaOf`), so every site decides
 * alike.
 */
export function readInlineAllOf(
  members: readonly SchemaObject[],
  wrapper?: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): InlineAllOfReading {
  // The members as every reader reads them, the bare `allOf`s among them
  // spliced open (`splicedAllOfMembers`; #675), with the `required` such a
  // member writes read as `wrapper`'s own, which carries it once spliced.
  const spliced = splicedAllOfMembers(members, componentSchemas, wrapper);
  const refs = typingReferences(spliced.members, componentSchemas, wrapper);
  return readSplicedAllOf(spliced, refs, wrapper, componentSchemas);
}

/**
 * How `schema`'s `allOf` is read (`readInlineAllOf`) with, for a
 * `'reference'`, the `$ref` member it is the reference to
 * (`allOfReferenceMember`) — both by `componentSchemas`, from one reading
 * of the members: for a walker that is handed a component map
 * (`resolveBareSchema`, `componentEntries`), which may be another than the
 * document's, or one handed where no document is being read.
 * `allOfReferenceMember` reads the document's components alone, as the
 * reading made beside it does where no map is handed, so beside a reading
 * made by another map it named the member that map had ruled out: `{
 * allOf: [{ $ref: Tag }, { $ref: TagOutput }] }` is the reference to
 * `TagOutput` by the map in which `TagOutput` extends `Tag` (#733), and
 * was then read as `Tag`, the first `$ref` written, so a data path under
 * what `TagOutput` adds resolved to nothing (Greptile, #733 review). The
 * same goes for a `$ref` read as the keywords in its place (#731): `{
 * allOf: [{ $ref: Described }, { $ref: Owner }] }` is `Owner` here by the
 * map that says so. `reference` is `undefined` for any other reading, and
 * for a `'reference'` that holds no `$ref` (no reading at all).
 */
export function readAllOfReference(
  schema: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): { reading: InlineAllOfReading; reference: SchemaObject | undefined } {
  const spliced = splicedAllOfMembers(schema.allOf ?? [], componentSchemas, schema);
  const refs = typingReferences(spliced.members, componentSchemas, schema);
  const reading = readSplicedAllOf(spliced, refs, schema, componentSchemas);
  return { reading, reference: reading === 'reference' ? refs[0] : undefined };
}

/**
 * `readInlineAllOf`, of members already read as every reader reads them
 * (`spliced`: `splicedAllOfMembers`) and the `$ref` members among them that
 * type the schema (`refs`: `typingReferences`), so a reader that names the
 * reference too (`readAllOfReference`) names the one this reading weighed.
 */
function readSplicedAllOf(
  spliced: SplicedMembers,
  refs: readonly SchemaObject[],
  wrapper: SchemaObject | undefined,
  componentSchemas: Record<string, SchemaObject> | undefined,
): InlineAllOfReading {
  const { members } = spliced;
  const wrapperRequires = (wrapper?.required?.length ?? 0) > 0 || spliced.required.length > 0;
  const conjoins = (member: SchemaObject): boolean => conjoinsObjectMember(member, componentSchemas);
  // A `required` list adds to a member that is no `$ref` as it adds to one:
  // when the merge would read a property from it — one it writes itself,
  // or one a variant of a union of two or more reaches through its `$ref`,
  // whatever stands between the reference and the object, a nullable
  // wrapper, a union or an alias (`declaresMergedProperties`) — or what it
  // composes, or a component its union of one names, declares properties
  // (`contributesProperties`). A `$ref` variant to a component the merge
  // reads none from — a primitive, an array, an enum, a union of those —
  // gives the list nothing to constrain (#732), in a member the readers
  // can read as written (`isReadableSchema`): one they cannot is left to
  // the reading it had, where such a variant counted whatever it named
  // (`declaresInlineProperties`).
  const requiredAddsTo = (member: SchemaObject): boolean =>
    (isReadableSchema(member)
      ? declaresMergedProperties(member, componentSchemas)
      : declaresInlineProperties(member)) ||
    composesObjectMember(member, componentSchemas) ||
    unionReferencesOf(member).some((reference) => contributesProperties(reference, componentSchemas));
  const requires = wrapperRequires || members.some((s) => (s.required?.length ?? 0) > 0);
  // The `$ref` members that type the schema (`typingReferences`): one to a
  // schema that says nothing of what an instance is, beside one of these,
  // was read above as the keywords in its place and is none of them (#731),
  // and neither is one to a component another of them already is — the
  // component it names too, or one that extends it (#733).
  if (refs.length > 0) {
    if (members.some(isInlineAllOfMember) || refs.length > 1 || members.some(conjoins)) return 'merged';
    return requires && contributesProperties(refs[0]!, componentSchemas) ? 'merged' : 'reference';
  }
  if (members.length === 1) return wrapperRequires && requiredAddsTo(members[0]!) ? 'merged' : 'unwrapped';
  // One member types the schema and the others only annotate or limit it
  // (#555): read as that member, as a lone member is, the others part of
  // the wrapper.
  const typing = allOfTypingMember(members);
  if (typing !== undefined) {
    // A member that carries a union (`carriesUnion`) is that union, of
    // several variants or of one, whatever its variants are: a merge would
    // flatten them into one model, with nothing beside the member to
    // conjoin it with (#732). A `required` list written beside it — the
    // wrapper's, or another member's — adds to it as it adds to a lone
    // member; the list the member writes itself is its own, read with it.
    // A member the type builder cannot read as written (`isReadableSchema`:
    // a keyword written as another kind of value, at any depth) is not
    // read so: it keeps the reading it had, below, so a document that
    // parsed still does. That is asked first, since `carriesUnion` asks
    // the readers' own helpers, which such a keyword fails.
    if (isReadableSchema(typing) && carriesUnion(typing)) {
      const besideRequires = wrapperRequires || members.some((s) => s !== typing && (s.required?.length ?? 0) > 0);
      return besideRequires && requiredAddsTo(typing) ? 'merged' : 'unwrapped';
    }
    // A member that carries no union is the merged model when it declares
    // properties inline, and else the member, unless a `required` list —
    // any member's — adds to it.
    if (declaresInlineProperties(typing)) return 'merged';
    return requires && requiredAddsTo(typing) ? 'merged' : 'unwrapped';
  }
  // Several typing members are a merge when one of them declares
  // properties inline or is an object the `allOf` conjoins (`conjoins`;
  // #675, #717), and otherwise, or with none, no reading at all.
  if (members.some(declaresInlineProperties)) return 'merged';
  return members.some(conjoins) ? 'merged' : 'reference';
}

/**
 * Whether an `allOf` member composes an object through an `allOf` of its
 * own: not a `$ref`, and its `allOf` chain reaches properties a merge
 * reads (`contributesProperties`: a member's own, or those of the
 * component a `$ref` under it names). Such a member is one of the objects
 * the `allOf` conjoins, as a `$ref` member or an inline object member is
 * (`isInlineAllOfMember`), whatever it writes beside its `allOf`: the
 * members a splice leaves as written (`spliceNestedAllOf`) — a lone
 * wrapper, and one that says more than its members do, `{
 * additionalProperties: false, allOf: [{ $ref: Owner }] }` or `{ type:
 * ['object', 'null'], allOf: [{ $ref: Owner }] }` — which the merge reads
 * through (`mergeAllOfMembers` follows a member's own `allOf`). So
 * `readInlineAllOf` never reads an `allOf` as another member alone beside
 * one, and `allOfTypesSchema` admits two of them as an `allOf` that types
 * the schema (workos/oagen#675: `allOf: [{ additionalProperties: false,
 * allOf: [{ $ref: Owner }] }, { $ref: Tag }]` was the reference to `Tag`).
 */
export function composesObjectMember(member: SchemaObject, componentSchemas?: Record<string, SchemaObject>): boolean {
  return member.$ref === undefined && member.allOf !== undefined && contributesProperties(member, componentSchemas);
}

/**
 * Whether an `allOf` member that is no `$ref` and declares no properties
 * inline is one of the objects its `allOf` conjoins all the same, as a
 * `$ref` member or an inline object member is: it composes one through an
 * `allOf` of its own (`composesObjectMember`; #675), or names a component
 * through a union of its own (`referencesThroughUnion`; #717). Beside
 * another member that types the schema such a member makes the `allOf` a
 * merge. The one test `readInlineAllOf` and `allOfTypesSchema` both make of
 * several typing members none of which is a `$ref` or declares properties,
 * so an `allOf` types the schema exactly when it has a reading.
 */
export function conjoinsObjectMember(member: SchemaObject, componentSchemas?: Record<string, SchemaObject>): boolean {
  return composesObjectMember(member, componentSchemas) || referencesThroughUnion(member);
}

/**
 * The one member of an `allOf` that declares a type of its own
 * (`declaresType`) when exactly one does, the others annotating or
 * limiting it — a `description`, `deprecated`, `readOnly`, an `example`, a
 * `maxLength`, an `x-*` key, or `items` that declare no type themselves
 * (`{ items: { description: 'An owner.' } }`, which documents the typing
 * member's items: `annotatedTypingMember`) — which `readInlineAllOf` reads
 * as the schema (`'unwrapped'`, and `allOfTypesSchema` admits as an `allOf`
 * that types it). The member as written: the wrapper's keywords and the
 * annotating members' land on it elsewhere (`annotatedTypingMember`,
 * `unwrappedAllOfMember`, `allOfWrapperLayer`). `undefined` when no member
 * declares a type, or more than one does: two inline objects merge, a
 * `$ref` beside an inline object augments it, and two primitives — or an
 * array beside `{ items: { type: 'string' } }` — are read as neither (#555).
 */
export function allOfTypingMember(members: readonly SchemaObject[]): SchemaObject | undefined {
  const typing = members.filter(declaresType);
  return typing.length === 1 ? typing[0] : undefined;
}

/**
 * The members of `schema`'s `allOf` that declare no type of their own
 * (`declaresType`), in document order — each annotating or limiting the
 * schema rather than typing it, so what they write is the schema's own, as
 * a wrapper's keywords are: their limits conjoin (`extractConstraints`),
 * their `description`, link, examples, flags, `default` and `x-*` keys
 * are the schema's wherever it declares none itself (`allOfWrapperLayer`,
 * `buildFieldFromSchema`, `extractParams`), and their `items` document the
 * typing member's (`annotatedTypingMember`). Whatever the other members —
 * one typing member unwrapped (`allOfTypingMember`), a `$ref` read as the
 * reference, a merge — a member that declares no type documents the field
 * the schema is written on and the model built from the schema itself
 * (`mergeAllOfMembers`, `extractAllOfModel`), never a component another
 * member references (#555: `allOf: [{ $ref: Kind }, { description }]` was
 * typed `Kind` with no description on the field, and `{ deprecated: true }`
 * or `{ readOnly: true }` beside the `$ref` was dropped). The members are
 * the schema's as every reader reads them (`spliceNestedAllOf`; #675), so
 * what a bare `allOf` spliced open writes beside its `allOf`, and each
 * member of its own that declares no type, is among them: `allOf: [{
 * description: 'The owner.', allOf: [{ $ref: Owner }] }, { $ref: Tag }]`
 * and `allOf: [{ $ref: Owner }, { allOf: [{ description: 'The owner.' }]
 * }]` are documented "The owner.", as `allOf: [{ description: 'The owner.'
 * }, …]` is. And so is the schema a `$ref` member names when it says
 * nothing of what an instance is, beside a schema that says what one is
 * (`referencesReadInPlace`; #731, #769): `allOf: [{ $ref:
 * Owner }, { $ref: Described }]` over `Described: { description: 'Any
 * owner.' }` is documented "Any owner.", the component being no model
 * that could keep its text. Empty for a schema with no `allOf`.
 */
export function annotatingAllOfMembers(schema: SchemaObject): SchemaObject[] {
  return (spliceNestedAllOf(schema).allOf ?? []).filter((member) => !declaresType(member));
}

/**
 * The member an `allOf` read as `'unwrapped'` (`readInlineAllOf`) is typed
 * and extracted as, as written: the one typing member
 * (`allOfTypingMember`), or the first member where none types, its `items`
 * — when it declares any — carrying what each annotating member's `items`
 * write and they leave unset, the first such member's first
 * (`withAnnotatedItems`, the reading `combineDeclarations` gives the same
 * two declarations of one property; #431), so `allOf: [{ type: 'array',
 * items: { $ref: Owner } }, { items: { description: 'An owner.' } }]` is
 * `{ type: 'array', items: { $ref: Owner, description: 'An owner.' } }` —
 * an `Owner[]` whose items the member documents, and an inline enum lifted
 * from such items carries the text (#555 review: `items` counted as a
 * type, so the member was a second typing member and the schema
 * `unknown`). The wrapper's own keywords and the members' other keys are
 * not read here: `unwrappedAllOfMember` carries the limits, flag and
 * documentation, the type builder the layer's documentation
 * (`allOfWrapperLayer`). Read by both, by `typesAsUnknown`,
 * `mintedInlineNameEntries` and `resolveBareSchema`, so every site reads
 * one member: the one `writtenTypingMember` picks.
 */
export function annotatedTypingMember(wrapper: SchemaObject): SchemaObject {
  const member = writtenTypingMember(wrapper) ?? {};
  return annotatingAllOfMembers(wrapper)
    .filter((other) => other !== member)
    .reduce((typing, other) => withAnnotatedItems(typing, other), member);
}

/**
 * The member an `allOf` read as `'unwrapped'` (`readInlineAllOf`) is read
 * as, as the document writes it: the one member that declares a type
 * (`allOfTypingMember`) among the members as every reader reads them
 * (`spliceNestedAllOf`; #675), or the first where none types. Read
 * through the splice, it is the member the reading picks and not the one
 * the members as written would give: in `allOf: [{ allOf: [{ minLength: 1
 * }] }, { allOf: [{ type: 'string' }] }]` both members declare a type as
 * written (a wrapper does, `declaresType`), and the `allOf` is read as the
 * second, the wrapper around the limit only limiting it. A member that
 * types the `allOf` is one of its own members as written, never a part
 * spliced out of one: a wrapper that types the `allOf` alone is kept as
 * written (`splicedAllOfMembers`), and where several members type it the
 * `allOf` is read as none of them.
 * The one pick for every reader that asks which member an `allOf` is read
 * as — `annotatedTypingMember`, which lays the annotating members'
 * `items` on it, `referenceTypesAsUnknown`, and the pointer walk, which
 * types a pointer ending at `allOf/<n>` as the `allOf` exactly when it
 * ends at this member (`pointerSteps`; Greptile, #675 review: the walk
 * picked among the members as written, so in the `allOf` above a pointer
 * to `allOf/0`, a limit alone, was the `string`, and one to `allOf/1`
 * `unknown`). `undefined` for an `allOf` with no member.
 */
export function writtenTypingMember(wrapper: SchemaObject): SchemaObject | undefined {
  const members = spliceNestedAllOf(wrapper).allOf ?? [];
  return allOfTypingMember(members) ?? members[0];
}

/**
 * `wrapper` as the layer the member its `allOf` is read as sits under: its
 * own keywords, with the documentation and `deprecated` of each annotating
 * member (`annotatingAllOfMembers`) folded in. The layers compose
 * outermost-first by the one wrapper rule (`withWrapperDocs`): the
 * wrapper's own `description`, link, examples and `x-*` keys win, then the
 * first annotating member's that declares one, then the next — so
 * `{ allOf: [{ type: 'string' }, { description: 'A' }, { description:
 * 'B' }] }` is documented `A`, and `{ allOf: [...], description: 'own' }`
 * `own`. `deprecated` is `true` when the wrapper or any annotating member
 * says so, as `Field.deprecated` reads the levels of a field. The wrapper
 * itself when it has no annotating member. Read wherever a wrapper's
 * documentation lands on what it unwraps to (`unwrappedAllOfMember`, the
 * type builder's unwrapped branch), wherever a wrapper's own text is
 * read as the schema's (`unwrapCollapsedWrappers`), and by the model built
 * from the wrapper itself — a component `allOf` (`extractAllOfModel`) or an
 * inline merge (`mergeAllOfMembers`) — whose `description`, link,
 * `deprecated` and `x-*` keys are the layer's, so `Owner: { allOf: [{ $ref:
 * Base }, { properties: { name } }, { description: 'An owner.',
 * deprecated: true }] }` is a deprecated `Owner` described "An owner.", as
 * the same keys beside the `allOf` make it (#555 review: the model read the
 * wrapper's own keys alone, and `oagen diff` between the two spellings
 * reported `deprecatedChanged`).
 */
export function allOfWrapperLayer(wrapper: SchemaObject): SchemaObject {
  const annotating = annotatingAllOfMembers(wrapper);
  if (annotating.length === 0) return wrapper;
  // Innermost first: the last member's documentation, each earlier member's
  // over it, then the wrapper's own over all — `withWrapperDocs` carries
  // only what the outer layer declares, so a blank `description` on the
  // wrapper leaves a member's text standing.
  const docs = annotating.reduceRight<SchemaObject>((inner, member) => withWrapperDocs(inner, member), {});
  const deprecated = wrapper.deprecated === true || annotating.some((member) => member.deprecated === true);
  return { ...wrapper, ...withWrapperDocs(docs, wrapper), ...(deprecated && { deprecated: true }) };
}

/**
 * Whether `schema` contributes properties to an `allOf` merge — declares
 * `properties` of its own, or through its `$ref`, its `allOf` chain (a
 * member's `$ref` followed the same way) or the one variant of a nullable
 * `oneOf`/`anyOf` wrapper it is (`nullableWrapperVariant`), the reading
 * `mergeAllOfMembers` makes of a member, which reads such a variant in the
 * member's own capacity. So `{ $ref: NullableTagOutput }` contributes
 * `TagOutput`'s properties over `NullableTagOutput: { anyOf: [{ $ref:
 * TagOutput }, { type: 'null' }] }` as it does over `NullableTagOutput: {
 * type: ['object', 'null'], allOf: [{ $ref: TagOutput }] }`, the type-list
 * spelling of the same component, whose `allOf` was always followed
 * (workos/oagen#768: a union was never followed, so the reference to the
 * one spelling was an object two declarations of a property conjoin, and
 * one whose `required` list a merge adds to, and the reference to the
 * other was neither). Any other union a component carries — two or more
 * variants that are not `null`, a union of one with no `null` — is not
 * read there, so it does not count. False for a `$ref` to an array, a
 * primitive, an enum, a component that is such a union alone or a nullable
 * wrapper around one of these, and for a ref no component answers. A chain
 * that returns to a schema it has read declares nothing more.
 *
 * `throughWrappers: false` gives the reading before a wrapper was
 * followed, for the one reader that must tell a pair it always conjoined
 * from one it conjoins since (`conjoinTypedDeclarations`).
 */
function contributesProperties(
  schema: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
  throughWrappers = true,
): boolean {
  const seen = new Set<SchemaObject>();
  const declares = (s: SchemaObject | undefined): boolean => {
    if (!s || seen.has(s)) return false;
    seen.add(s);
    if (s.$ref) return declares(componentSchemaOf(s.$ref, componentSchemas));
    if (Object.keys(s.properties ?? {}).length > 0) return true;
    if ((s.allOf ?? []).some(declares)) return true;
    return throughWrappers && declares(nullableWrapperVariant(s));
  };
  return declares(schema);
}

/**
 * The variant the nullable `oneOf`/`anyOf` wrapper `schema` is collapses
 * to, or `undefined` when it is no such wrapper: the question the two
 * walks that ask what a component is made of put to every schema on the
 * way (`contributesProperties`, `composedOf`). A schema that is a nullable
 * wrapper is, `null` apart, the variant it wraps, as a schema that writes
 * a nullable `type` beside an `allOf` is what the `allOf` describes, so
 * each walk follows the variant as it follows the members of an `allOf`
 * (workos/oagen#768).
 *
 * The wrapper is the one a declaration written in place is opened as
 * (`openedNullableUnion`), by the one reading both make
 * (`collapsedNullableUnions`, which asks `unwrapNullableSchema`): a `oneOf`
 * or an `anyOf` that leaves one variant once every `null` variant is set
 * aside — `{ type: 'null' }`, `{ const: null }`, `{ enum: [null] }`, or
 * OAS 3.0 `nullable: true` standing for one beside the union — whatever
 * nullable `type` is written beside it. The variant is the outermost
 * wrapper's, as the document writes it: a wrapper around a wrapper is
 * followed in turn by the walk. `undefined` for a schema that writes no
 * union; for one that writes `properties` beside its union, an inline
 * object as written (`isInlineObjectSchema`); for a union of two or more
 * variants that are not `null`, a union of one with no `null`, a union of
 * consts read as an enum and a union beside a type list naming several
 * types, none of which is collapsed; and for a schema the readers cannot
 * read as written (`readsAsWritten`), since the walks reach every
 * component a `$ref` names, whatever it holds.
 *
 * A union written beside an `allOf` is a wrapper where that `allOf` only
 * annotates or limits the schema (#613), which is asked of the members as
 * written: each declares no type (`declaresType`). Beside any other
 * `allOf` the union is not followed: one that types the schema makes the
 * union a member of it, and telling the two apart takes the readers' own
 * reading of the members (`allOfTypesSchema`), which asks
 * `contributesProperties` of a member that composes an object — the walk
 * this is asked from.
 */
function nullableWrapperVariant(schema: SchemaObject): SchemaObject | undefined {
  if (!isSchemaObject(schema) || (schema.oneOf === undefined && schema.anyOf === undefined)) return undefined;
  // Under its own name: a type guard that fails narrows what it was asked of away.
  const wrapper: SchemaObject = schema;
  if (isInlineObjectSchema(schema) || !readsAsWritten(wrapper)) return undefined;
  if ((wrapper.allOf ?? []).some((member) => isSchemaObject(member) && declaresType(member))) return undefined;
  return collapsedNullableUnions(wrapper).collapsed[0]?.variant;
}

/**
 * Each nullable `oneOf`/`anyOf` wrapper `schema` is, outermost first, with
 * the variant it collapses to, and `wrapped`, the schema under every one
 * of them: what the one function that strips such a wrapper makes of it
 * (`unwrapNullableSchema`, through its `carry`, which is called exactly
 * where a union level collapses). No wrapper for a union that is none.
 * The one reading of "this schema is a nullable wrapper" for the reader
 * that opens a declaration written as one (`openedNullableUnion`) and for
 * the walks that follow a component that is one
 * (`nullableWrapperVariant`), each of which asks it only of a schema a
 * reader can read as written.
 */
function collapsedNullableUnions(schema: SchemaObject): {
  wrapped: SchemaObject;
  collapsed: { wrapper: SchemaObject; variant: SchemaObject }[];
} {
  const collapsed: { wrapper: SchemaObject; variant: SchemaObject }[] = [];
  const wrapped = unwrapNullableSchema(schema, (variant, wrapper) => {
    collapsed.push({ wrapper, variant });
    return variant;
  });
  return { wrapped, collapsed };
}

/**
 * The member of an `allOf` read as `'unwrapped'` (`readInlineAllOf`), read
 * as the schema itself: the lone member, or the one member that declares a
 * type among members that only annotate or limit it, its items documented
 * by theirs (`annotatedTypingMember`; #555). The wrapper's own keywords,
 * conjoined with every member's, are the
 * schema's limits (see `extractConstraints`), so they ride along with the
 * member and the model built from it carries the same constraints, and so
 * does the `format` they write where the member writes none
 * (`wrapperFormatEntry`; #745), so a reader that types the member in the
 * wrapper's place types what the type builder types the wrapper as; its
 * `deprecated` is the wrapper layer's alone — the wrapper's own, or an
 * annotating member's — as `Field.deprecated` reads it, and its
 * documentation — text, link, examples, extensions — is that layer's
 * wherever the layer has any (`allOfWrapperLayer`), by the one wrapper rule
 * `schemaToTypeRef` applies to the member it types (`withWrapperDocs`), so
 * the model built from the member and an inline enum lifted from it are
 * documented by the wrapper alike. Nested under a nullable wrapper, the
 * outer wrapper's documentation has already landed on this one
 * (`unwrapNullableField`), so the layers compose outermost-first. Read on
 * a schema `readInlineAllOf` reads as `'unwrapped'`; the first member
 * stands in where no member declares a type, a shape no site unwraps.
 */
export function unwrappedAllOfMember(wrapper: SchemaObject): SchemaObject {
  const member = annotatedTypingMember(wrapper);
  // The wrapper layer's documentation — text, link, examples, extensions —
  // rides onto the member by the one wrapper rule (`withWrapperDocs`), the
  // wrapper's winning, as the type builder gives the same wrapper on a field.
  const layer = allOfWrapperLayer(wrapper);
  // The copy stands for the member it was spread from (`derivedCopy`), so a
  // reader that guards by identity meets a merge under the wrapper once.
  const limited = derivedCopy(
    { ...member, ...extractConstraints(wrapper), ...wrapperFormatEntry(member, wrapper) },
    member,
  );
  return withWrapperDocs(withWrapperDeprecation(limited, layer), layer);
}

/**
 * The declarations one property name received from the members of an
 * `allOf`, in the order first declared; see `declareProperty`.
 */
export interface PropertyDeclarations {
  name: string;
  /** The always-applying declaration that types the property (`combineDeclarations`), with the component it is inherited from (`null` for the schema's own). */
  unconditional?: { schema: SchemaObject; origin: MergedProperty['origin'] };
  /** Each branch-only declaration — a `oneOf`/`anyOf` variant's — in order. */
  conditional: SchemaObject[];
}

/**
 * Whether a declaration says what an instance is: a `type`, a `$ref`,
 * `properties`, `items` that say so themselves, an `enum` or `const`, a
 * composition, or an `additionalProperties`/`patternProperties` map. One
 * that declares none — a bare `description`, `title`, `example`,
 * `deprecated`, `default`, a validation keyword on its own (`minimum: 1`),
 * or `items` that only document or limit an array's items (`items: {
 * description }`, `items: {}`, read by this same test) — annotates or
 * constrains a type another declaration gives, and is never read as the
 * type itself (`combineDeclarations`, `allOfTypingMember`): `allOf:
 * [{ type: 'array', items: { $ref: Owner } }, { items: { description: 'An
 * owner.' } }]` is an `Owner[]` whose items the second member documents,
 * as the same two declarations of one property are read (#431), not two
 * typing members read as neither (#555 review: `items` counted as a type,
 * and the schema was `unknown`).
 */
export function declaresType(schema: SchemaObject): boolean {
  return (
    schema.type !== undefined ||
    schema.$ref !== undefined ||
    schema.properties !== undefined ||
    (schema.items !== undefined && declaresType(schema.items)) ||
    schema.enum !== undefined ||
    schema.const !== undefined ||
    schema.allOf !== undefined ||
    schema.oneOf !== undefined ||
    schema.anyOf !== undefined ||
    schema.additionalProperties !== undefined ||
    schema.patternProperties !== undefined
  );
}

/**
 * The declarations `combineDeclarations` builds for the document being read,
 * by the two each is built from, so every reader that merges the same two
 * declarations again meets one object for the combination, however often
 * the merges build it: a root's title walk (`markContestedTitlesUnderRoot`;
 * workos/oagen#531) and the extraction of a merged `allOf` whose merge
 * reaches its own conjunction (`materializeMergedAllOf`; workos/oagen#566)
 * each end at a conjunction they have already read because it is the same
 * object — or a copy standing for it, once a wrapper it keeps is stripped
 * (`sourceDeclaration`). Keyed by the declarations themselves, which the
 * document owns;
 * what a pair combines into depends on the document's components
 * (`composesObject`), so the memo is reset with them
 * (`resetCombinedDeclarations`).
 */
let combinedDeclarations = new WeakMap<SchemaObject, WeakMap<SchemaObject, SchemaObject>>();

/** Forget every combined declaration: a document's components are being set (`extractSchemas`) or released (`clearSchemaNameTransform`). */
export function resetCombinedDeclarations(): void {
  combinedDeclarations = new WeakMap();
}

/**
 * The always-applying declaration of one property once a second arrives, in
 * document order — the one rule for a name two members declare, applied by
 * `declareProperty` for every `allOf` merge (a merged model's, a component's)
 * and by the one property walk (`collectObjectProperties`) for a list
 * envelope's companions, a wrapper's stop field and every `dataPath`
 * segment, so a model's field and a list's stop field are typed from the
 * same declaration (workos/oagen#308 merge review: the walk conjoined two
 * `result` objects while the model kept the first, so `endOfIteration`
 * named `result.total_pages` on a model whose `result` had no such field).
 *
 * The first declaration that declares a type (`declaresType`) types the
 * property, whatever comes after it; a declaration that declares none never
 * does, before or after, and only fills in the keywords the typing one
 * leaves unset, its `items` — typeless too — those the typing one's items
 * leave unset (`annotateDeclaration`) — so `has_more: { type: 'boolean' }`
 * beside an `allOf` member's `has_more: { description: 'More pages' }` is
 * a described boolean whichever is read first, and `data: { type: 'array',
 * items: { $ref: Pet } }` beside `data: { items: { description: 'A pet' } }`
 * a `Pet[]` whose items carry the text. Two typing declarations conjoin as JSON Schema
 * applies both: two inline objects (`isInlineObjectSchema`) merge their
 * properties — a name both declare by this same rule — and unite their
 * `required`, combine the values of their `additionalProperties` as two
 * maps combine theirs (`conjoinedCatchAllValues`; #918), the later's other
 * keywords (a `description`) over the earlier's; two arrays, each under a
 * nullable wrapper of any spelling or
 * none (`arraySchemaOf`), merge as the bare arrays they wrap, so the `items`
 * land in the one array that is then read, whichever declaration wore the
 * wrapper — an array a `$ref` names among them, read as the same array
 * written in the `$ref`'s place (`namedArrayOf`; below) —: the two `items`
 * combined by this same rule when both declare
 * them, else the one declared — so `data: User[]` is not downgraded in
 * either order by `items` that declare no type (`{ description }`, `{}`)
 * or by a declaration that only constrains the array (`minItems: 1`), two
 * inline object `items` conjoin, and `string[]` then `integer[]` stays
 * `string[]` (workos/oagen#431: the later `items` replaced the earlier
 * whenever they had any keyword, so a member documenting the items made
 * `data` an `unknown[]`); the later's other keywords over the earlier's;
 * and `type: ['array', 'null']` exactly when both declarations admit
 * `null`, each asked as written (`schemaAdmitsNull`), else `type:
 * 'array'`, as for two objects and two maps — `tags: { type: ['array',
 * 'null'], items: { $ref: Tag } }` beside `tags: { type: 'array', items: {
 * $ref: Tag } }` is a `Tag[]` in either member order, however the one
 * declaration writes its `null`, and a `Tag[] | null` only when both write
 * one (workos/oagen#770: the pair was nullable when either declaration
 * was, so a nullable array redeclared as a plain one stayed nullable where
 * the same pair of maps beside it did not); two maps, each a `type:
 * 'object'` that declares no `properties`, which the type builder types
 * `map<…>` when it is declared alone, under a nullable wrapper of any
 * spelling or none (`mapSchemaOf`), conjoin their values as two arrays
 * conjoin their `items` (`conjoinMapDeclarations`): the values of each
 * are the ones it is typed by (`mapValueSchema`: its
 * `additionalProperties`, else its first `patternProperties` entry),
 * combined by this same rule when both declare them, else the one
 * declared — a map that writes none, `true`,
 * `{}`, `false` or a `$ref` that leads to `false` declares none — so
 * `tags: { type: 'object', additionalProperties: { $ref: Tag } }` beside
 * `tags: { type: 'object', additionalProperties: { $ref: TagOutput } }`,
 * over `TagOutput: { allOf: [{ $ref: Tag }, { required: ['label'] }] }`,
 * is `{ type: 'object', additionalProperties: { allOf: [{ $ref: Tag }, {
 * $ref: TagOutput }], type: 'object' } }`, a `Record<string, TagOutput>`
 * in either member order, as the pair written with `patternProperties` is
 * (workos/oagen#744: no step read two maps, so the pair kept the first
 * and the property stayed a `Record<string, Tag>`, where the same pair of
 * arrays was a `TagOutput[]`); the conjunction is one map, `type:
 * ['object', 'null']` exactly when both declarations admit `null`
 * (`schemaAdmitsNull`), else `type: 'object'`, with what a field reads
 * from each declaration (`fieldSettings`) — its text, `default`, examples
 * and keys, the later's over the earlier's, a flag either sets — and the
 * limits of both, the stricter bound standing (`combineConstraints`) —
 * and the first declaration itself where the second adds none of it, or
 * where either is one no reader could read at every depth
 * (`isReadableSchema`), a later declaration meeting the conjunction under
 * the same condition (`novelConjunctions`); any two declarations that each
 * describe an object — an inline object, a `$ref` to an object component
 * or to a nullable `oneOf`/`anyOf` wrapper around one (below),
 * or an `allOf` that reaches one (`describesObject`, `composesObject`,
 * the component the document's: `componentSchemaOf`), written as it is or
 * under a nullable `oneOf`/`anyOf` wrapper (`openedNullableUnion`; below)
 * — become the `allOf` of both in document order, which every reader
 * reads as any inline
 * `allOf` (`mergeAllOfMembers`, `collectObjectProperties`), carrying the
 * keywords a field reads from either (`declarationKeywords`, the later's
 * over the earlier's) and `null` exactly when every declaration admits it
 * (`schemaAdmitsNull`: a type list naming `null`, OAS 3.0 `nullable:
 * true` beside a `type`, a `$ref` to a component that admits it, an
 * `allOf` whose every member that types it does — the reading the type
 * builder types the same `allOf` written by hand by; #676), as JSON
 * Schema applies both — `Meta |
 * null` beside a nullable inline `allOf`, a second nullable `$ref` or a
 * nullable inline object is `PetPageResult | null`, beside a declaration
 * that rejects `null` is `PetPageResult`, in either member order
 * (workos/oagen#653 review: the conjunction admitted none, and two inline
 * objects took the later's `type` or either's `nullable: true`); the
 * conjunction writes its `type` — two inline objects' the names both
 * admit beside `object` (`conjoinedObjectType`: `['object', 'string']`
 * twice stays so), an `allOf`'s the names both declarations admit when
 * `object` is among them, else `object` (`conjunctionType`: `{ type:
 * ['object', 'string'], allOf: [{ properties: { a } }] }` beside `{ allOf:
 * [{ properties: { b } }] }` stays `['object', 'string']`, beside `{ $ref:
 * Meta }` it is `object`; a pair one of whose members would type such a
 * name itself keeps the first) — with `null` beside it exactly
 * when admitted, so a part's rejection of `null` is kept for a third
 * declaration to read (the review's round 7: a typed wrapper's `type:
 * object` was spliced away, and a later nullable `$ref` restored the
 * `null`) — so
 * `result: { $ref: PetPage }` beside
 * `result: { properties: { total_pages } }` is a `PetPage` that also has
 * `total_pages`, whichever is read first (workos/oagen#432: the first was
 * kept, so `result` had `items` or `total_pages`, never both, and a
 * `dataPath` through the other was rejected), and so is `result: { $ref:
 * PetPage }` beside `result: { allOf: [{ properties: { total_pages } }]
 * }`, or beside `result: { $ref: Meta }`, with `nullable: true`, `type:
 * 'object'` or a `description` written beside the `allOf` or not
 * (workos/oagen#571: only an inline object beside a composing declaration
 * was conjoined, so these pairs kept the first and `result` had the
 * component's fields or the inline ones by member order). The members of
 * the conjunction are the parts of both (`conjunctionMembers`): a
 * declaration that is a bare `allOf` — nothing beside it but the lifted
 * keywords, a `required` the conjunction hoists, a `type` naming `object`
 * (alone, nullable, or beside other names, which the conjunction's own
 * `type` settles), a `title` or another annotation that constrains
 * nothing (`splicesOpen`) — is spliced open into its members, so `{ allOf: [{
 * $ref: A }] }` beside `{ allOf: [{ $ref: B }] }` is `{ allOf: [{ $ref: A
 * }, { $ref: B }] }`, which the readers type, where the `allOf` of the two
 * wrappers as written is `unknown` to them; a part the first already has
 * — the same object, or a `$ref` to a component it names
 * (`namesOneComponent`) — adds nothing, so two `$ref`s naming one
 * component, or a `$ref` beside its own wrapper, keep the first (a first
 * of several parts is rebuilt as the conjunction where the conjunction
 * admits `null`, and so is a first that declares a `null` the conjunction
 * does not admit, so the admission is the same in either order); a `$ref`
 * to a component another part's component extends stays a part, and the
 * readers type the conjunction by the `$ref` that stands
 * (`typingReferences`): `tag: { $ref: Tag }` beside `tag: { $ref:
 * TagOutput }`, over `TagOutput: { allOf: [{ $ref: Tag }, { required:
 * ['label'] }] }`, is `{ allOf: [{ $ref: Tag }, { $ref: TagOutput }], type:
 * 'object' }`, a `tag` typed `TagOutput` in either member order — every
 * `TagOutput` being a `Tag`, `Tag` adds nothing to it — with the keywords
 * and the `null` of both declarations, as the conjunction always carried
 * them (workos/oagen#733: it was read as a merge of two `$ref`s,
 * `PetOutputTag`, a copy of `TagOutput` for each model that narrowed the
 * property); and a
 * pair whose members the readers would not all read — one that is no
 * `$ref`, no inline object member (`isInlineAllOfMember`) and no
 * annotating or limiting member (`declaresType`): an `allOf` of `$ref`s
 * under a `discriminator` or `additionalProperties` — keeps the first too,
 * as before, rather than lose a part to the reference reading
 * (workos/oagen#653 review). A `$ref` to a component that dispatches a
 * union describes an object too, its conjunction read as the same `allOf`
 * written by hand (the shared fields, the union left to the component:
 * `mergeAllOfMembers`, workos/oagen#429), and a `$ref` to an array, an
 * enum or a primitive component, to a union of several variants or to a
 * nullable wrapper around one of these is no object to conjoin. Any other pair
 * — an object beside a string, say — keeps the first as written, with no
 * warning, as two arrays of different items do — typed `object` where it
 * is a merge that admits `null` for its members' sake and the second
 * rejects it (`keptAsWritten`; #676), as every pair that keeps the first
 * is. Returns `held` itself when `next`
 * adds nothing to it, so a lone declaration keeps its identity. The same two
 * declarations combine into the same object throughout the document
 * (`combinedDeclarations`), so a reader that guards by identity meets a
 * conjunction once, however often the merges build it — through whatever
 * wrapper it strips from it, the copy read as the conjunction
 * (`sourceDeclaration`) — (workos/oagen#551 memoized the title walk alone;
 * workos/oagen#566: the extractor still got a new object from every merge,
 * and re-entered it without end).
 *
 * A declaration that is a nullable `oneOf`/`anyOf` wrapper — a union that
 * leaves one variant once its `null` variants are set aside, in every
 * spelling the readers strip (`unwrapNullableSchema`: `{ type: 'null' }`,
 * `{ const: null }`, `{ enum: [null] }`, OAS 3.0 `nullable: true` beside
 * the union, a wrapper around a wrapper) — describes what that variant
 * describes, and is conjoined as the declaration it wraps
 * (`openedNullableUnion`): `tag: { anyOf: [{ $ref: Tag }, { type: 'null' }]
 * }` beside `tag: { anyOf: [{ $ref: TagOutput }, { type: 'null' }] }` is `{
 * allOf: [{ $ref: Tag }, { $ref: TagOutput }], type: ['object', 'null'] }`,
 * a `TagOutput | null` over `TagOutput: { allOf: [{ $ref: Tag }, …] }`, as
 * the same pair written `{ type: ['object', 'null'], allOf: [{ $ref: … }]
 * }` is; beside a plain `tag: { $ref: TagOutput }`, in either member order,
 * it is `{ allOf: [{ $ref: Tag }, { $ref: TagOutput }], type: 'object' }`,
 * a `TagOutput` — `null` exactly when both declarations admit it, each
 * asked as written (`schemaAdmitsNull`), as for every other pair; and the
 * wrapped declaration may be a `$ref`, an `allOf` or an inline object, the
 * same on both sides or not, a wrapper on one side beside a nullable
 * `type` on the other. The wrapper's own keywords ride on the conjunction
 * as any declaration's do (`declarationKeywords`), the members of an
 * `allOf` it writes beside its union stay members, and the limits a field
 * reads through it from its variant are kept as a member that declares no
 * type (workos/oagen#743: `describesObject` was asked of the declaration
 * as written, and a union of a `$ref` and `null` is neither an inline
 * object nor a `$ref`/`allOf` that composes one, so the pair kept the first
 * and a property redeclared as a nullable union of `TagOutput` stayed a
 * `Tag | null`, where the type-list spelling of the same pair, and a
 * nullable array of each, conjoined). A union of two or more variants that
 * are not `null` is no wrapper: such a declaration describes no object
 * here, and its pair keeps the first as written, as before. So does a
 * pair that holds a declaration no reader could read at every depth, the
 * wrapper or the other (`isReadableSchema`), which parsed with the first
 * kept and the second unread, and so does a later declaration that meets
 * a conjunction a wrapper opened (`novelConjunctions`). A wrapper that
 * writes `properties` beside its union, an inline object as written
 * (`isInlineObjectSchema`), is conjoined as that object, as it was.
 *
 * A `$ref` to a component that is such a wrapper itself describes what the
 * wrapper wraps (`contributesProperties`, which follows the one variant
 * as it follows the `allOf` of the type-list spelling), and is conjoined
 * as the `$ref` to that spelling of the same component is, the reference
 * a part of the conjunction: with `NullableTagOutput: { anyOf: [{ $ref:
 * TagOutput }, { type: 'null' }] }`, `tag: { anyOf: [{ $ref: Tag }, {
 * type: 'null' }] }` beside `tag: { $ref: NullableTagOutput }` is `{
 * allOf: [{ $ref: Tag }, { $ref: NullableTagOutput }], type: ['object',
 * 'null'] }`, which the readers type `NullableTagOutput | null` — every
 * `NullableTagOutput` that is not `null` is a `Tag`, so `Tag` adds
 * nothing to it (`extendsComponent`, whose chain follows the wrapper
 * too) — as `tag: { $ref: NullableTagOutput }` declared once is, and as
 * the pair is over `NullableTagOutput: { type: ['object', 'null'], allOf:
 * [{ $ref: TagOutput }] }`; through an alias of the component and a JSON
 * Pointer to a schema written so alike (workos/oagen#768: no walk
 * followed a union, so the reference described no object, the pair kept
 * the first and the field stayed a `Tag | null` for the one spelling of
 * the component, where it was `NullableTagOutput | null` for the other).
 * And a `$ref` that names an array — an array component, an alias of one,
 * the schema a pointer lands on (`namedArraySchemaOf`), under the wrappers
 * an array written in place is read through — is conjoined as that array,
 * with the component's own keywords and what the declaration writes
 * beside its `$ref` over them (`namedArrayOf`): `tag: { type: 'array',
 * items: { $ref: Tag } }` beside `tag: { $ref: TagOutputList }`, over
 * `TagOutputList: { type: 'array', items: { $ref: TagOutput } }`, is `{
 * type: 'array', items: { allOf: [{ $ref: Tag }, { $ref: TagOutput }],
 * type: 'object' } }`, a `TagOutput[]`, where it stayed a `Tag[]`; two
 * `$ref`s that name one array add nothing to each other and keep the
 * first. Each such pair kept the first before, the second unread, so it
 * is conjoined only where a reader can read both declarations at every
 * depth (`isReadableSchema`), and what it writes meets a later
 * declaration on the same condition (`novelConjunctions`).
 *
 * A declaration the memo cannot hold (`keysMemo`) — a JSON Schema boolean,
 * `meta: true` beside another member's `meta: { type: 'string' }` — writes
 * no keyword and adds nothing: the combination is the other declaration
 * itself, as it is with `{}` in its place, and two of them are the first
 * (workos/oagen#728: each was handed to the memo, so a property a boolean
 * declares beside another declaration of it failed the parse with `Invalid
 * value used as weak map key`).
 */
export function combineDeclarations(held: SchemaObject, next: SchemaObject): SchemaObject {
  if (!keysMemo(next)) return held;
  if (!keysMemo(held)) return next;
  let byNext = combinedDeclarations.get(held);
  if (!byNext) combinedDeclarations.set(held, (byNext = new WeakMap()));
  let combined = byNext.get(next);
  if (!combined) byNext.set(next, (combined = combineAfresh(held, next)));
  return combined;
}

/**
 * Whether a declaration can key `combinedDeclarations`: any object. A JSON
 * Schema boolean cannot, nor can a number or a string, and each adds
 * nothing to the declaration it meets (`combineDeclarations`). A list
 * written where a schema goes is no Schema Object either (`isSchemaObject`)
 * but is an object, so it is remembered and combined as it always was.
 */
function keysMemo(declaration: unknown): boolean {
  return typeof declaration === 'object' && declaration !== null;
}

/** What `combineDeclarations` returns, built anew on every call. */
function combineAfresh(held: SchemaObject, next: SchemaObject): SchemaObject {
  // A conjunction no reader made before met no later declaration either,
  // so it is combined with one a reader can read, typed or not, and with
  // no other (`novelConjunctions`).
  if (novelConjunctions.has(held) && !isReadableSchema(next)) return held;
  const combined = combineUnrecorded(held, next);
  // Whatever is made of such a conjunction is one too: its conjunction
  // with a third declaration, and the copy a typeless one annotates.
  if (combined !== held && combined !== next && novelConjunctions.has(held)) novelConjunctions.add(combined);
  return combined;
}

/** The combination itself, by what each declaration declares (`combineDeclarations`). */
function combineUnrecorded(held: SchemaObject, next: SchemaObject): SchemaObject {
  if (!declaresType(held) && declaresType(next)) return annotateDeclaration(next, held);
  if (declaresType(held) && declaresType(next)) return conjoinTypedDeclarations(held, next);
  return declaresType(held) ? annotateDeclaration(held, next) : mergeAnnotations(held, next);
}

/**
 * The conjunctions no reader made before the step that makes them did,
 * and every declaration combined from one since (`combineAfresh`): those
 * that exist because a nullable `oneOf`/`anyOf` wrapper was opened
 * (`openedNullableUnion`; workos/oagen#743), those of two maps
 * (`conjoinMapDeclarations`; workos/oagen#744), and those of a pair one
 * of whose declarations describes an object only through a nullable
 * wrapper what it names is or composes, or names its array
 * (`contributesProperties`, `namedArrayOf`; workos/oagen#768), whose
 * first stood as written before, whatever the second declared. Where one of these stands,
 * the first declaration stood as written before, a wrapper that described
 * no object, and whatever a later member declared for the property was
 * read by no conjunction: `tag: { anyOf: [{ $ref: Tag }, { type: 'null' }]
 * }`, redeclared as the nullable union of `TagOutput` and then as `{
 * allOf: [{ $ref: Other }], required: 5 }`, kept the first and parsed. So
 * a later declaration is combined with one of these only where a reader
 * can read it at every depth (`isReadableSchema`), as the two a wrapper
 * is opened for are, and is otherwise left unread, the conjunction
 * standing as the first did (`combineAfresh`) — a typed declaration,
 * which the conjunction would hold as a part, and a typeless one alike,
 * whose keywords it would carry: `{ required: 5 }` beside a wrapper is
 * read by no reader, and beside an `allOf` that merges inline objects by
 * the one that iterates it. A conjunction of two declarations that
 * always conjoined — two `$ref`s, a `$ref` beside an inline object — is
 * none of these, and meets a third as it always did. A step that comes
 * to conjoin a pair none conjoined before records what it writes here
 * the same way. Keyed by the conjunctions themselves, which the memo of
 * the document being read holds (`combinedDeclarations`).
 */
const novelConjunctions = new WeakSet<SchemaObject>();

/**
 * Two declarations neither of which declares a type (`declaresType`), as
 * one: `held`'s keys over `next`'s, their `items` — annotations both —
 * combined by this same rule when both declare them, else whichever does.
 * Together they annotate whatever typing declaration arrives after them
 * (`annotateDeclaration`), so everything either writes is kept, `items`
 * included: `{ description: 'Tags' }` then `{ items: { description: 'A
 * tag' } }` then `{ type: 'array', items: { type: 'string', enum: [...]
 * } }` is the array described "Tags" whose items carry "A tag", as the
 * array first gives (#587 review: the second declaration's `items` were
 * dropped as supplying none, before any declaration had items to
 * annotate). `held` itself when nothing is added.
 */
function mergeAnnotations(held: SchemaObject, next: SchemaObject): SchemaObject {
  const unset = Object.entries(next).filter(([key]) => !Object.hasOwn(held, key));
  const items =
    held.items !== undefined && next.items !== undefined ? combineDeclarations(held.items, next.items) : held.items;
  if (unset.length === 0 && items === held.items) return held;
  return { ...Object.fromEntries(unset), ...held, ...(items !== held.items && { items }) };
}

/**
 * `typing` with what `annotating` — a declaration that declares no type
 * (`declaresType`), before or after it — writes and `typing` leaves unset
 * filled in, the one reading `combineDeclarations` gives such a pair. Its
 * `items`, which declare no type either, fill in the typing declaration's
 * own items the same way (`withAnnotatedItems`) and supply none where it
 * declares none: `{ type: 'array', items: { $ref: Pet } }` beside `{ items:
 * { description: 'A pet' } }` is a `Pet[]` whose items carry the text,
 * whichever is read first (#431), and `{ type: 'string' }` beside it stays
 * a `string`. Two typeless declarations are first merged into one
 * (`mergeAnnotations`), so their `items` wait for the typing declaration
 * rather than being dropped. `typing` itself when nothing is added.
 */
function annotateDeclaration(typing: SchemaObject, annotating: SchemaObject): SchemaObject {
  const { items: _items, ...keywords } = annotating;
  const unset = Object.entries(keywords).filter(([key]) => !Object.hasOwn(typing, key));
  const filled = unset.length === 0 ? typing : { ...Object.fromEntries(unset), ...typing };
  return withAnnotatedItems(filled, annotating);
}

/**
 * `typing` with its `items`, when it declares any, carrying what
 * `annotating`'s `items` write and they leave unset
 * (`combineDeclarations`: `annotating` declares no type, so neither do its
 * items) — the reading of a typeless `items` beside a typed one wherever
 * two declarations meet: a property two members declare
 * (`annotateDeclaration`) and the one typing member of an `allOf` beside a
 * member that only documents its items (`annotatedTypingMember`; #555
 * review). `typing` itself when either declares no `items`, or the items
 * gain nothing.
 */
function withAnnotatedItems(typing: SchemaObject, annotating: SchemaObject): SchemaObject {
  if (typing.items === undefined || annotating.items === undefined) return typing;
  const items = combineDeclarations(typing.items, annotating.items);
  return items === typing.items ? typing : { ...typing, items };
}

/**
 * The `additionalProperties` of the conjunction of two inline objects
 * (`conjoinTypedDeclarations`), which the catch-all field of its model
 * reads (#918). When the two declare values (`declaresCatchAllValues`),
 * the values are combined by the rule of `combineDeclarations`, as two
 * maps conjoin their values (`conjoinMapDeclarations`). When one declares
 * values, they are its values. So the field is the same in either member
 * order. `undefined` when neither declares values: then the later keyword
 * stands, as for each other keyword, and the model has no such field.
 */
function conjoinedCatchAllValues(first: SchemaObject, second: SchemaObject): SchemaObject | undefined {
  const schemas = documentComponentSchemas();
  const [held, added] = [first, second].map((object) =>
    declaresCatchAllValues(object, schemas) ? (object.additionalProperties as SchemaObject) : undefined,
  );
  return held && added ? combineDeclarations(held, added) : (held ?? added);
}

/** Two typing declarations of one property, conjoined as `combineDeclarations` describes; `first` when they do not combine. */
function conjoinTypedDeclarations(first: SchemaObject, second: SchemaObject): SchemaObject {
  if (isInlineObjectSchema(first) && isInlineObjectSchema(second)) {
    const properties: Record<string, SchemaObject | undefined> = { ...first.properties };
    for (const [key, schema] of Object.entries(second.properties ?? {})) {
      if (!isDeclaredProperty(schema)) continue;
      const held = properties[key];
      properties[key] = isDeclaredProperty(held) ? combineDeclarations(held, schema) : schema;
    }
    const required = [...new Set([...(first.required ?? []), ...(second.required ?? [])])];
    // `null` exactly when both admit it (`schemaAdmitsNull`), in the
    // one spelling, whichever side wrote it and however (workos/oagen#653
    // review: the later's `type` or either's `nullable: true` won, so one
    // nullable object beside a plain one was nullable by member order). A
    // flag that stands for a `null` variant of a declaration's own union
    // is that union's and stays with it, written out as the variant
    // (`withFlaggedNullVariant`; #677: it was dropped with the others, so
    // `{ properties, oneOf: [...], nullable: true }` declared by two members
    // lost the `null` the 3.1 spelling's variant kept).
    const { nullable: _firstFlag, ...firstBare } = withFlaggedNullVariant(first);
    const { nullable: _secondFlag, ...secondBare } = withFlaggedNullVariant(second);
    const values = conjoinedCatchAllValues(first, second);
    return {
      ...firstBare,
      ...secondBare,
      properties,
      ...conjoinedObjectType(first, second),
      ...(required.length > 0 && { required }),
      ...(values !== undefined && { additionalProperties: values }),
    };
  }
  // An array is one written in place (`arraySchemaOf`) or one a `$ref`
  // names (`namedArrayOf`): the array an array component declares, which
  // the pair is conjoined as, as the same array written in the `$ref`'s
  // place is (workos/oagen#768: a `$ref` was never looked through, so
  // `tag: { type: 'array', items: { $ref: Tag } }` redeclared `{ $ref:
  // TagOutputList }` kept the first and stayed a `Tag[]`, where the `$ref`
  // alone is a `TagOutput[]`).
  const firstWritten = arraySchemaOf(first);
  const firstArray = firstWritten ?? namedArrayOf(first, second);
  const secondWritten = firstArray && arraySchemaOf(second);
  const secondArray = firstArray && (secondWritten ?? namedArrayOf(second, first));
  if (firstArray && secondArray) {
    // Two declarations that name one array — two `$ref`s to one array
    // component, or to it and to an alias of it — add nothing to each
    // other, and keep the first, as two `$ref`s to one object component do
    // below; unless the first admits a `null` the second rejects, which the
    // conjunction then says.
    const namesOneArray =
      firstWritten === undefined &&
      secondWritten === undefined &&
      sourceDeclaration(firstArray) === sourceDeclaration(secondArray);
    if (namesOneArray && (!schemaAdmitsNull(first) || schemaAdmitsNull(second))) return first;
    const items =
      firstArray.items && secondArray.items
        ? combineDeclarations(firstArray.items, secondArray.items)
        : (secondArray.items ?? firstArray.items);
    const { nullable: _firstFlag, ...firstBare } = firstArray;
    const { nullable: _secondFlag, ...secondBare } = secondArray;
    // `null` exactly when both declarations admit it, each asked as written
    // (`schemaAdmitsNull`), as two objects, two maps and the conjunction
    // below ask (workos/oagen#770: the pair was nullable when either
    // declaration was, so a nullable array redeclared as a plain one stayed
    // nullable where the same pair of maps beside it did not).
    const nullable = schemaAdmitsNull(first) && schemaAdmitsNull(second);
    const conjunction: SchemaObject = {
      ...firstBare,
      ...secondBare,
      ...(items !== undefined && { items }),
      type: nullable ? ['array', 'null'] : 'array',
    };
    // No reader made the conjunction of a pair one of which names its array
    // before, so it meets a later declaration only where a reader can read
    // that one too (`novelConjunctions`).
    if (firstWritten === undefined || secondWritten === undefined) novelConjunctions.add(conjunction);
    return conjunction;
  }
  // Two maps conjoin their values as two arrays conjoin their `items`
  // (`conjoinMapDeclarations`; workos/oagen#744: neither an inline object
  // with `properties` nor a `$ref` that composes one, a map fell through
  // every step, so the pair kept the first and a property redeclared with
  // narrower values kept the wider ones).
  const maps = conjoinMapDeclarations(first, second);
  if (maps !== undefined) return maps;
  // A nullable `oneOf`/`anyOf` wrapper describes what the declaration under
  // it describes (`openedNullableUnion`), so each side is asked through
  // its wrapper, and brings the parts of what it wraps. What a wrapper says
  // of `null`, and of the property it declares, is read from the
  // declaration as written, as every other declaration's is
  // (workos/oagen#743: asked as written, `{ anyOf: [{ $ref: Tag }, { type:
  // 'null' }] }` described no object, so the pair kept the first, and a
  // property redeclared `{ anyOf: [{ $ref: TagOutput }, { type: 'null' }] }`
  // stayed a `Tag`).
  const firstOpened = openedNullableUnion(first, second);
  const secondOpened = openedNullableUnion(second, first);
  const firstObject = firstOpened?.wrapped ?? first;
  const secondObject = secondOpened?.wrapped ?? second;
  const describe = describesObject(firstObject) && describesObject(secondObject);
  // A declaration that describes an object only through a nullable wrapper
  // what it names is or composes — `{ $ref: NullableTagOutput }` over
  // `NullableTagOutput: { anyOf: [{ $ref: TagOutput }, { type: 'null' }] }`
  // — described none before the wrapper was followed
  // (`contributesProperties`; workos/oagen#768), so its pair kept the first
  // and nothing in the second was read to conjoin it. Such a pair is
  // conjoined where a reader can read both declarations at every depth
  // (`isReadableSchema`), as a pair a wrapper written in place is opened
  // for (`openedNullableUnion`), and keeps the first otherwise, as it did.
  const sinceWrappers = describe && !(describesObject(firstObject, false) && describesObject(secondObject, false));
  if (describe && (!sinceWrappers || (isReadableSchema(first) && isReadableSchema(second)))) {
    const held = conjunctionMembers(firstObject, firstOpened?.beside);
    const added = conjunctionMembers(secondObject, secondOpened?.beside);
    // A part the first already has — the same object, or a `$ref` to the
    // component one of its `$ref`s names — adds nothing to it.
    const members = [...held.members];
    for (const member of added.members) {
      if (!members.some((present) => present === member || namesOneComponent(present, member))) members.push(member);
    }
    const required = [...new Set([...held.required, ...added.required])];
    // `null` exactly when both declarations admit it, as JSON Schema
    // applies both (workos/oagen#653 review: the conjunction admitted none,
    // so `Meta | null` beside a nullable inline `allOf` lost its `null`).
    const nullable = schemaAdmitsNull(first) && schemaAdmitsNull(second);
    // Nothing added — two `$ref`s naming one component, a `$ref` beside its
    // own wrapper — keeps the first, as a lone declaration does, unless the
    // conjunction's `type` must say what the first does not. A first of
    // several parts is rebuilt as the conjunction when the conjunction
    // admits `null`, its `type` naming it, so the admission and the
    // keywords both declarations write are the same in either member order
    // (the #653 review's round 6). And a first that admits `null` is
    // rebuilt when the conjunction admits none, because the second
    // declaration rejects it. `{ allOf: [{ $ref: A }, { $ref: B }] }` beside
    // `{ type: 'object', allOf: [{ $ref: A }] }` is the conjunction typed
    // `object`, as it is with the two declarations swapped.
    //
    // The first admits `null` when it declares one (`declaresNull`), or when
    // the vote says so (`schemaAdmitsNull`). The vote follows a `$ref` to a
    // nullable component, which the readers type under `nullable`, and
    // `declaresNull` follows no `$ref` the schema is read as. `{ $ref: Owner
    // }` over a nullable `Owner` beside `{ type: 'object', allOf: [{ $ref:
    // Owner }] }` is `Owner` in either member order. workos/oagen#785: the
    // first was asked through `declaresNull` only. So the `$ref` declared
    // first was kept as written, with its `null`, where the same pair in the
    // other order keeps the declaration that rejects `null`.
    const addsNothing = members.length === held.members.length && required.length === held.required.length;
    const firstAdmits = declaresNull(first) || schemaAdmitsNull(first);
    const settlesNull = held.members.length > 1 ? nullable || firstAdmits : !nullable && firstAdmits;
    if (addsNothing && !settlesNull) return first;
    // The readers read a member that is a `$ref` or an inline object member
    // (`isInlineAllOfMember`), one that names a component through a union
    // of its own, however many variants it holds (`referencesThroughUnion`;
    // #717: a `$ref` counted under a union of two or more variants alone,
    // so `{ allOf: [{ oneOf: [{ $ref: Pet }] }, { $ref: Owner }] }` beside
    // `{ $ref: Tag }` kept the first, `Tag` dropped, where two variants
    // conjoined all three), or one that declares no type and only
    // annotates or limits the schema (`declaresType`; `allOfWrapperLayer`,
    // `extractConstraints`), and type the `allOf` by one that is a `$ref`,
    // declares properties inline or names a component that way
    // (`allOfTypesSchema`). A member that is
    // none of these — a composition no splicing opens, an `allOf` of
    // `$ref`s under a `discriminator` or `additionalProperties` — is read
    // for the object it composes alone (`composesObjectMember`; #675: it
    // was dropped by the reference reading, or left the conjunction
    // `unknown`), what it writes beside its `allOf` unread, so such a pair
    // keeps the first as written, as before (workos/oagen#653 review;
    // round 5: `{ description }` spliced out of a wrapper failed this
    // test, and the pair kept the first where the base merged both).
    const brings = (member: SchemaObject): boolean =>
      member.$ref !== undefined || declaresInlineProperties(member) || referencesThroughUnion(member);
    const readable =
      members.every(
        (member) =>
          member.$ref !== undefined ||
          isInlineAllOfMember(member) ||
          referencesThroughUnion(member) ||
          !declaresType(member),
      ) && members.some(brings);
    if (!readable) return keptAsWritten(first, second);
    // The conjunction writes its `type`: the names both declarations admit
    // (`conjunctionType`: `object`, unless both admit more), with `null`
    // beside them when both admit it, so a part's rejection of `null` is
    // kept on the conjunction for a third declaration to read (the #653
    // review's round 7: `{ type: 'object', allOf: [{ $ref: A }] }` beside
    // `{ $ref: B }` spliced the `type` away, and a nullable `{ $ref: C }`
    // then found three nullable parts and restored the `null`).
    const type = conjunctionType(firstObject, secondObject, nullable);
    // A name beyond `object` is the conjunction's to say, on its `type`
    // alone: the readers type each copy of a type list by the members that
    // say something of its type (`typeListCopy`), so a member that names
    // the type itself — a `$ref` to a component typed `['object',
    // 'string']`, an inline object typed so, neither of which splices open
    // — would type the `string` copy as the object it describes. Such a
    // pair keeps the first, its alternatives as written, rather than lose
    // them (round 9).
    const beyond = (Array.isArray(type) ? type : [type]).filter((name) => name !== 'object' && name !== 'null');
    const typedByMember = (member: SchemaObject): boolean => {
      const names = admittedTypeNames(member);
      return names !== undefined && beyond.some((name) => admits(new Set(names), name));
    };
    if (beyond.length > 0 && members.some(typedByMember)) return keptAsWritten(first, second);
    const conjunction: SchemaObject = {
      ...declarationKeywords(first),
      ...declarationKeywords(second),
      allOf: members,
      type,
      ...(required.length > 0 && { required }),
    };
    if (firstOpened !== undefined || secondOpened !== undefined || sinceWrappers) novelConjunctions.add(conjunction);
    return conjunction;
  }
  return keptAsWritten(first, second);
}

/**
 * Two typing declarations of one property that are each typed as a map,
 * conjoined (`conjoinTypedDeclarations`) as two arrays conjoin their
 * `items`; `undefined` when either is no map, and the pair is read by the
 * steps after this one, as it was.
 *
 * A declaration is a map here exactly when the type builder types it by
 * its map branch when it is declared alone, under `nullable` or not
 * (`mapSchemaOf`): `type: 'object'` with no `properties`, written as it
 * is, under a nullable wrapper of any spelling — a type list naming
 * `null`, OAS 3.0 `nullable: true`, a `oneOf`/`anyOf` that leaves it once
 * its `null` variants are set aside — or as an `allOf` read as its one
 * member, the three however they nest. An `additionalProperties` or
 * `patternProperties` written with no `type: 'object'` (typed `unknown`),
 * an object that declares `properties`, with `additionalProperties` beside
 * them or not (a model), a type list naming another type beside `object`
 * (a union), a `$ref` to a map component (a reference to the model the
 * component is) and a `const` or one-value `enum` that pins an object
 * (typed by the value it pins, a map of `unknown` whatever is declared
 * beside it) are none, and their pairs keep the first as written, as
 * before.
 *
 * The values of each map are the ones it is typed by (`mapValueSchema`:
 * its `additionalProperties`, else its first `patternProperties` entry),
 * and the conjunction's are the two combined by the one rule for two
 * declarations (`combineDeclarations`) when both declare them, else the
 * one declared, written under `additionalProperties` whichever keyword
 * each side wrote them under (as `typedDeclaration` writes a map's): `{
 * type: 'object', additionalProperties: { $ref: Tag } }` beside `{ type:
 * 'object', additionalProperties: { $ref: TagOutput } }`, over `TagOutput:
 * { allOf: [{ $ref: Tag }, { required: ['label'] }] }`, is `{ type:
 * 'object', additionalProperties: { allOf: [{ $ref: Tag }, { $ref:
 * TagOutput }], type: 'object' } }`, a `Record<string, TagOutput>` in
 * either member order, and so is the pair that writes its values under
 * `patternProperties: { '^x-': … }`, under two patterns that differ, or
 * under one keyword each: either way each side says what every value is,
 * as it does alone. A map that declares no values — none written,
 * `additionalProperties: true` or `{}`, or a `$ref` that leads to either
 * (`mapValueSchema`; #767), or values that are `false` or a `$ref` that
 * leads to it, which declare nothing (`isDeclaredProperty`; #746) — takes
 * the other's, as an array with no `items` takes the other's `items`; two
 * that declare none are a map of `unknown`, as each is.
 *
 * The conjunction is one map: `type: ['object', 'null']` exactly when both
 * declarations admit `null`, each asked as written (`schemaAdmitsNull`),
 * else `type: 'object'`, as for two objects; carrying what a field reads
 * from each declaration, through whatever wrapper it wears
 * (`fieldSettings`: the wrapper's own and its annotating members', never a
 * variant's or a typing member's) — its text, link, `default`, examples
 * and `x-*` keys, the later declaration's over the earlier's; a flag
 * (`deprecated`, `readOnly`, `writeOnly`) either declaration sets, as the
 * levels of one declaration set it and as JSON Schema reads several
 * occurrences of each, so a later `deprecated: false` lifts none; and the
 * limits a field reads from both (`schemaConstraints`), the stricter bound
 * of each standing (`combineConstraints`), as JSON Schema applies both.
 * Where the second declaration adds none of this — the same values, no
 * `null` rejected, nothing a field would read that the first does not say
 * — the first is returned itself, so a map redeclared as it is stays the
 * declaration it was (and the field its base's: `inheritedFrom`).
 *
 * Both declarations are read only where a reader can read them at every
 * depth (`isReadableSchema`): a map declared second was dropped unread
 * before (workos/oagen#744), so a document may hold anything there and
 * parse; such a pair keeps the first as written. And the conjunction is
 * one no reader made before (`novelConjunctions`), so a third declaration
 * of the property is combined with it under the same condition, and is
 * otherwise left unread, the conjunction standing as the first map did.
 */
function conjoinMapDeclarations(first: SchemaObject, second: SchemaObject): SchemaObject | undefined {
  const firstMap = mapSchemaOf(first);
  if (firstMap === undefined || !isReadableSchema(first) || !isReadableSchema(second)) return undefined;
  const secondMap = mapSchemaOf(second);
  if (secondMap === undefined) return undefined;
  const heldValues = declaredMapValues(firstMap);
  const addedValues = declaredMapValues(secondMap);
  const values = heldValues && addedValues ? combineDeclarations(heldValues, addedValues) : (heldValues ?? addedValues);
  const componentSchemas = documentComponentSchemas();
  const held = fieldSettings(first, componentSchemas);
  const settings: SchemaObject = {
    ...held,
    ...fieldSettings(second, componentSchemas),
    ...combinedKeywords(schemaConstraints(first, componentSchemas), schemaConstraints(second, componentSchemas)),
  };
  const nullable = schemaAdmitsNull(first) && schemaAdmitsNull(second);
  const addsNothing =
    values === heldValues &&
    (nullable || !schemaAdmitsNull(first)) &&
    stableStringify(settings) === stableStringify(held);
  if (addsNothing) return first;
  const conjunction: SchemaObject = {
    ...settings,
    type: nullable ? ['object', 'null'] : 'object',
    ...(values !== undefined && { additionalProperties: values }),
  };
  // No reader made this conjunction before, so it meets a later declaration
  // only where a reader can read that one too (`novelConjunctions`).
  novelConjunctions.add(conjunction);
  return conjunction;
}

/**
 * The schema a map declares its values by, for the reader that conjoins
 * two maps (`conjoinMapDeclarations`): the one the type builder types them
 * from (`mapValueSchema`), when it declares any (`isDeclaredProperty`).
 * `undefined` for a map that writes none, for `additionalProperties: true`
 * or `{}`, which admit any value, written there or as a `$ref` that leads
 * to either (#767), and for values written `false` or as a `$ref` that
 * leads to it (#746), which say what no value is and leave nothing to
 * conjoin: alone, each of these is a map of `unknown`.
 */
function declaredMapValues(map: SchemaObject): SchemaObject | undefined {
  const values = mapValueSchema(map);
  return values !== null && isDeclaredProperty(values) ? values : undefined;
}

/**
 * `first`, the declaration a pair that does not conjoin keeps as written
 * (`conjoinTypedDeclarations`), admitting no `null` the pair did not admit
 * before the readers typed a merge by its members (#676). A `first` that
 * is a merge admitting `null` for its members' sake alone
 * (`mergeDeclaresNull`: `{ allOf: [{ $ref: A }, { $ref: B }] }` over two
 * nullable components) beside a `second` that rejects `null`
 * (`nullVote`) is kept typed `object`, its members and keywords
 * as written — the bare model it was, and the model the same two
 * declarations written by hand as one `allOf` are, where that reading
 * rejects `null` for the second's sake. A `nullable: true` it writes with
 * no `type`, which declared nothing, is left off: beside the `type` it
 * would. Any other `first` is itself, and so is one beside a `second` that
 * admits `null` or says nothing of what an instance is (`'abstains'`: a
 * `$ref` to a component of nothing but annotations and limits, a wrapper
 * around nothing but such members), which has no vote in the `allOf` of
 * both either (#715: any `second` that did not admit `null` took the
 * `null` away, so `{ allOf: [{ $ref: A }, { $ref: B }] }` beside `{ $ref:
 * Described }` was the bare model, where beside `{ description }` it
 * stayed nullable).
 */
function keptAsWritten(first: SchemaObject, second: SchemaObject): SchemaObject {
  if (!mergeDeclaresNull(first) || nullVote(second) !== 'rejects') return first;
  const { nullable: _flag, ...rest } = first;
  return { ...rest, type: 'object' };
}

/**
 * `schema` with the `null` variant OAS 3.0 `nullable: true` stands for
 * (`unionFlaggedNullable`) written among the variants of each union it
 * writes, in the flag's place; `schema` itself when no flag stands for
 * one. For the one reader that moves the declarations' flags off them
 * (`conjoinTypedDeclarations`, which writes the conjunction's own `type`):
 * beside that `type` a flag would no longer stand for the variant, so the
 * variant is written out, as a 3.1 document writes it.
 */
function withFlaggedNullVariant(schema: SchemaObject): SchemaObject {
  if (!unionFlaggedNullable(schema)) return schema;
  const { nullable: _flag, ...rest } = schema;
  const nullVariant: SchemaObject = { type: 'null' };
  return {
    ...rest,
    ...(schema.oneOf && { oneOf: [...schema.oneOf, nullVariant] }),
    ...(schema.anyOf && { anyOf: [...schema.anyOf, nullVariant] }),
  };
}

/**
 * The `type` of two inline object declarations conjoined
 * (`conjoinTypedDeclarations`): the names both admit — the intersection
 * of their type lists, a lone `type` read as a list of one, a declaration
 * that writes none constraining nothing — with `null` exactly when both
 * admit it (`schemaAdmitsNull`), as JSON Schema applies both: `type:
 * ['object', 'string']` twice stays `['object', 'string']`, so a string
 * is still an instance of the conjunction (the #653 review's round 7:
 * the conjunction wrote `object`, and the string alternative both
 * declarations admit was lost); `['object', 'string']` beside `['object',
 * 'integer']` is `object`, the only name both admit, while `['object',
 * 'number']` beside `['object', 'integer']` is `['object', 'integer']`,
 * since `number` admits an integer (`namesBothAdmit`); `['object',
 * 'string', 'null']` beside `['object', 'string']` is `['object',
 * 'string']`. A list of one is written as the name; no `type` at all when
 * neither declaration writes one and the conjunction admits no `null`,
 * as neither did.
 */
function conjoinedObjectType(first: SchemaObject, second: SchemaObject): { type?: string | string[] } {
  const namesOf = (schema: SchemaObject): string[] | undefined =>
    Array.isArray(schema.type)
      ? schema.type.filter((name) => name !== 'null')
      : schema.type !== undefined
        ? [schema.type]
        : undefined;
  const held = namesOf(first);
  const added = namesOf(second);
  const shared = held && added ? namesBothAdmit(held, added) : (held ?? added);
  const nullable = schemaAdmitsNull(first) && schemaAdmitsNull(second);
  if (shared === undefined && !nullable) return {};
  const names = [...(shared && shared.length > 0 ? shared : ['object']), ...(nullable ? ['null'] : [])];
  return { type: names.length === 1 ? names[0] : names };
}

/**
 * The type names two lists both admit, as JSON Schema reads them
 * (`admits`: a list admits a name it writes, and `number` admits an
 * `integer`), each name once in the order first written, the narrower of
 * `number` and `integer` in the wider's place — so `['object', 'number',
 * 'string']` beside `['object', 'integer', 'string']` is `['object',
 * 'integer', 'string']` in either order, since every integer is a number
 * (the #653 review's round 8: the names were matched by spelling, and
 * both numeric names were dropped).
 */
function namesBothAdmit(held: readonly string[], added: readonly string[]): string[] {
  const heldSet = new Set(held);
  const addedSet = new Set(added);
  const names: string[] = [];
  for (const name of held) {
    if (admits(addedSet, name)) names.push(name);
    else if (name === 'number' && addedSet.has('integer')) names.push('integer');
  }
  for (const name of added) if (admits(heldSet, name) && !names.includes(name)) names.push(name);
  return names;
}

/**
 * The `type` of two declarations conjoined as an `allOf`
 * (`conjoinTypedDeclarations`): the names both admit
 * (`admittedTypeNames`, `namesBothAdmit`) when `object` is among them,
 * else `object`, which both describe — with `null` beside them when the
 * conjunction admits it. So `{ type: ['object', 'string'], allOf: [{
 * properties: { a } }] }` beside `{ allOf: [{ properties: { b } }] }`,
 * which says nothing of type, stays `['object', 'string']` and a string
 * is still an instance of the conjunction, as it is of two inline objects
 * typed so (`conjoinedObjectType`; the #653 review's round 9: the `allOf`
 * conjunction wrote `object`, and the string alternative the first
 * declaration kept on its own was lost); beside `{ $ref: Meta }`, a
 * component typed `object`, it is `object`, the only name both admit.
 */
function conjunctionType(first: SchemaObject, second: SchemaObject, nullable: boolean): string | string[] {
  const held = admittedTypeNames(first);
  const added = admittedTypeNames(second);
  const shared = held && added ? namesBothAdmit(held, added) : (held ?? added);
  const names = [...(shared?.includes('object') ? shared : ['object']), ...(nullable ? ['null'] : [])];
  return names.length === 1 ? names[0]! : names;
}

/**
 * The type names a declaration admits, `null` apart
 * (`schemaAdmitsNull` settles that), or `undefined` when it says
 * nothing of type and so constrains none: the names of its own `type`, a
 * lone one read as a list of one; a `$ref`'s the names its component
 * admits (`componentSchemaOf`), nothing written beside the `$ref` read; an
 * `allOf`'s the names every member that says something admits, as JSON
 * Schema applies them all (`namesBothAdmit`), beside the schema's own; a
 * `oneOf`/`anyOf`'s the names any variant admits, when every variant says
 * something. A schema met again on the path being read (`path`) says
 * nothing through the loop.
 *
 * Each schema is read once per document (`admittedNames`) where its answer
 * turned on no schema met again: with no loop under it, what a schema
 * admits does not depend on the path it was reached by, so a component
 * many members name is read for the first of them and answered for the
 * rest. `T1: { allOf: [{ $ref: T0 }, { $ref: T0 }] }`, `T2` the same over
 * `T1`, and so on, read `T0` twice per level, a million times for the
 * twentieth component and without end for the fortieth — and so does the
 * same tower with each level under a nullable `oneOf`/`anyOf`, which a
 * property redeclared as a `$ref` to its top now reaches
 * (workos/oagen#768: such a `$ref` described no object, the pair kept the
 * first, and this was never asked of it). An answer read through a loop
 * depends on where the loop was entered, and is read anew each time, as
 * it was.
 */
function admittedTypeNames(schema: SchemaObject, path: Set<SchemaObject> = new Set()): string[] | undefined {
  return typeNamesRead(schema, path).names;
}

/** `admittedTypeNames`, with whether the answer turned on no schema met again on the path (`settled`), which is when it is kept. */
function typeNamesRead(schema: SchemaObject, path: Set<SchemaObject>): AdmittedNames {
  const kept = isSchemaObject(schema) ? admittedNames.get(schema) : undefined;
  if (kept !== undefined) return kept;
  if (path.has(schema)) return { names: undefined, settled: false };
  path.add(schema);
  let settled = true;
  const read = (under: SchemaObject): string[] | undefined => {
    const answer = typeNamesRead(under, path);
    settled &&= answer.settled;
    return answer.names;
  };
  let names: string[] | undefined;
  try {
    if (schema.$ref !== undefined) {
      const target = componentSchemaOf(schema.$ref);
      names = target === undefined ? undefined : read(target);
    } else {
      const said: string[][] = [];
      if (schema.type !== undefined) {
        said.push((Array.isArray(schema.type) ? schema.type : [schema.type]).filter((name) => name !== 'null'));
      }
      for (const member of schema.allOf ?? []) {
        const admitted = read(member);
        if (admitted !== undefined) said.push(admitted);
      }
      const variants = (schema.oneOf ?? schema.anyOf)?.map((variant) => read(variant));
      if (variants !== undefined && variants.length > 0 && variants.every((admitted) => admitted !== undefined)) {
        said.push([...new Set(variants.flatMap((admitted) => admitted ?? []))]);
      }
      names = said.length === 0 ? undefined : said.reduce((held, added) => namesBothAdmit(held, added));
    }
  } finally {
    path.delete(schema);
  }
  const answer: AdmittedNames = { names, settled };
  if (settled && isSchemaObject(schema)) admittedNames.set(schema, answer);
  return answer;
}

/** What `typeNamesRead` answers: the names a schema admits, and whether no schema met again on the path decided them. */
interface AdmittedNames {
  names: string[] | undefined;
  settled: boolean;
}

/** What each schema read so far admits (`admittedTypeNames`), by the schema, where no loop decided it. The answer follows a `$ref` to the document's components, so it is forgotten with the spliced schemas (`resetSplicedSchemas`). */
let admittedNames = new WeakMap<SchemaObject, AdmittedNames>();

/**
 * The parts a declaration brings to a conjunction
 * (`conjoinTypedDeclarations`), with the `required` it writes beside them:
 * its own `allOf` members, each read the same way, when nothing is written
 * beside the `allOf` that the conjunction does not carry itself — the
 * keywords it lifts (`declarationKeywords`: the declaration's own ride on
 * the conjunction; a wrapper nested inside it keeps its own as a member
 * that declares no type, which the readers conjoin onto the schema as the
 * wrapper's own keywords: the limits with the stricter bound winning,
 * `extractConstraints`, the documentation where the schema writes none,
 * `allOfWrapperLayer`), a `required`, which JSON
 * Schema applies to the instance at any depth of a conjunction, so the
 * conjunction carries it, a `type` naming `object` — alone, nullable, or
 * beside other names — which the conjunction settles for itself from
 * every declaration (its names: `conjunctionType`, which reads a wrapper's
 * `type` at any depth; its `null` admission: `schemaAdmitsNull`),
 * and an annotation that constrains nothing, a `title` or a `$comment`
 * (`splicesOpen`), which names no field once spliced — else the
 * declaration itself. JSON Schema reads `{ allOf:
 * [A, B] }` and `{ allOf: [{ allOf: [A] }, B] }` alike, but the readers
 * read a member that is a `$ref` or declares properties inline, so a
 * wrapper around a `$ref` is spliced open: `{ allOf: [{ $ref: A }] }`
 * beside `{ allOf: [{ $ref: B }] }` is `{ allOf: [{ $ref: A }, { $ref: B
 * }] }`, and `{ allOf: [{ $ref: A }], required: ['a'] }` beside `{ $ref: B
 * }` is `{ allOf: [{ $ref: A }, { $ref: B }], required: ['a'] }`
 * (workos/oagen#653 review: the conjunction was the `allOf` of the two
 * wrappers as written, which no reader typed — `unknown` — and beside a
 * bare `$ref` the wrapper was dropped by the reference reading). The
 * wrappers inside the declaration are opened by the one reading of a bare
 * `allOf`'s members (`bareAllOfParts`), which an inline `allOf` written
 * by hand is read by too (`spliceNestedAllOf`; workos/oagen#675).
 *
 * `declaration` is the declaration itself, or the one a nullable
 * `oneOf`/`anyOf` wrapper around it wraps, with `beside` what that wrapper
 * brings beside it (`openedNullableUnion`; workos/oagen#743), which comes
 * first among the members.
 */
function conjunctionMembers(
  declaration: SchemaObject,
  beside: readonly SchemaObject[] = [],
): { members: SchemaObject[]; required: string[] } {
  if (!splicesOpen(declaration)) return { members: [...beside, declaration], required: [] };
  // The declaration's own keywords ride on the conjunction
  // (`declarationKeywords`); a wrapper spliced open inside it keeps its own
  // as a member (`bareAllOfParts`; workos/oagen#653 review, round 5: `{
  // allOf: [{ allOf: [{ $ref: A }], minProperties: 2 }] }` lost the limit).
  // A `$ref` among the parts stays as written here: the conjunction is a
  // schema every reader reads in turn, a `$ref` to a schema that says
  // nothing of what an instance is as the keywords in its place
  // (`splicedAllOfMembers`; #731).
  const parts = bareAllOfParts(declaration.allOf ?? [], () => true, undefined, false);
  return {
    members: [...beside, ...parts.members],
    required: [...new Set([...(declaration.required ?? []), ...parts.required])],
  };
}

/**
 * A declaration that is a nullable `oneOf`/`anyOf` wrapper, opened for the
 * reader that conjoins it with another declaration of its property
 * (`conjoinTypedDeclarations`); `undefined` when `declaration` is no such
 * wrapper, and is conjoined as written.
 *
 * The wrapper is the one every reader strips, asked of the one function
 * that strips it (`unwrapNullableSchema`, through `collapsedNullableUnions`,
 * the reading the walks that follow a component that is such a wrapper
 * make too: `nullableWrapperVariant`): a `oneOf` or an `anyOf` that
 * leaves one variant once every `null` variant is set aside — `{ type:
 * 'null' }`, `{ const: null }`, `{ enum: [null] }` (`isNullSchema`), or OAS
 * 3.0 `nullable: true` standing for one beside the union
 * (`unionFlaggedNullable`) — at any depth, a wrapper around a wrapper
 * opened in turn, whatever nullable `type` is written on the way.
 * `wrapped` is what is left under them: the `$ref`, the `allOf` or the
 * inline object the type builder types the declaration by, inside
 * `nullable`. So `{ anyOf: [{ $ref: Tag }, { type: 'null' }] }` is `{ $ref:
 * Tag }` here, which describes the object `Tag` describes
 * (`describesObject`) and is the one part the declaration brings
 * (`conjunctionMembers`), as `{ type: ['object', 'null'], allOf: [{ $ref:
 * Tag }] }` brings it.
 *
 * What the wrapper says of `null` is not answered here. The reader asks
 * the declaration as written (`schemaAdmitsNull`, `declaresNull`) and
 * admits `null` for the conjunction exactly when both declarations do, as
 * it does for a declaration that says so by its `type`. Nor are the
 * wrapper's own keywords — its text, its flags, the limits written on it:
 * they ride on the conjunction with every declaration's
 * (`declarationKeywords`). A keyword the type builder reads none of where
 * it collapses the wrapper — a `required`, a `discriminator`,
 * `additionalProperties`, a `type` that names no `object` — is none of the
 * conjunction's either: `{ required: ['label'], anyOf: [{ $ref: Tag }, {
 * type: 'null' }] }` is `nullable<Tag>` as the one declaration of a
 * property, and is conjoined as `{ $ref: Tag }`.
 *
 * `beside` is what else a field reads from the wrapper, as members for
 * the conjunction to hold before the parts of `wrapped`: the members of
 * an `allOf` written beside the union, which only annotate or limit the
 * schema wherever the union is a wrapper (`nullableAxisBranch`; #613) and
 * stay members as those of a bare `allOf` do; and the limits a field
 * reads through the wrapper from the variant it collapses to
 * (`extractConstraints`: a variant that is no `$ref`, and a wrapper or an
 * `allOf` under it the same way), as one member that declares no type —
 * `{ anyOf: [{ allOf: [{ $ref: Tag }], minProperties: 2 }, { type: 'null'
 * }] }` beside `{ $ref: TagOutput }` is still limited to two properties,
 * where the variant's own keywords are otherwise left behind when its
 * `allOf` is spliced open. What a variant documents itself by — its
 * `description`, its `deprecated` — is the variant's and reaches no field
 * through the wrapper, with one declaration or with two.
 *
 * `undefined` for a declaration that writes no union; for one that writes
 * `properties` beside its union, an inline object as written
 * (`isInlineObjectSchema`), which is conjoined as that object, as it was;
 * for a union that is no nullable wrapper — two or more variants that are
 * not `null`, one variant and no `null`, a union beside an `allOf` that
 * types the schema, a union of consts read as an enum — which describes
 * no object to conjoin; and for a pair a reader could not read at every
 * depth (`isReadableSchema`: a `null` where a schema goes, a keyword that
 * holds another kind of value), the wrapper or `other`, the declaration
 * it would be conjoined with. Before a wrapper was opened such a pair
 * kept the first, and nothing in the second was read to conjoin it: not
 * inside a wrapper declared second (workos/oagen#743), and not in a
 * declaration that is no wrapper beside one (Greptile, #743 review: only
 * the wrapper was asked, so `{ allOf: [{ $ref: Other }], required: 5 }`
 * beside a wrapper reached the readers of a conjunction, which iterate
 * the `required` it writes, and failed a parse that had kept the first).
 * So a document may hold anything in either and parse; the wrapper stays
 * unopened, and the pair keeps the first as written.
 *
 * Named for what it returns: `openedNullableUnion(declaration,
 * other)?.wrapped ?? declaration` is the declaration under its wrapper,
 * or itself. The step that conjoins two maps sees through the same
 * wrapper by the same unwrap (`mapSchemaOf`, as the step for two arrays
 * does by `arraySchemaOf`), and carries what a field reads through it by
 * the field's own reading (`conjoinMapDeclarations`; workos/oagen#744).
 */
function openedNullableUnion(
  declaration: SchemaObject,
  other: SchemaObject,
): { wrapped: SchemaObject; beside: SchemaObject[] } | undefined {
  if (!isSchemaObject(declaration) || (declaration.oneOf === undefined && declaration.anyOf === undefined)) {
    return undefined;
  }
  if (isInlineObjectSchema(declaration) || !isReadableSchema(declaration) || !isReadableSchema(other)) {
    return undefined;
  }
  // Each wrapper the unwrap collapses, outermost first, with the variant
  // it collapses to; none when the union is no nullable wrapper.
  const { wrapped, collapsed } = collapsedNullableUnions(declaration);
  const [outermost] = collapsed;
  if (outermost === undefined) return undefined;
  const { wrapper, variant } = outermost;
  const annotating = bareAllOfParts(wrapper.allOf ?? [], () => true, undefined, false).members;
  // Read as a field reads them through the wrapper (`extractConstraints`):
  // a variant that is a `$ref` keeps its limits on the model it names.
  const limits = isSchemaObject(variant) && variant.$ref === undefined ? extractConstraints(variant) : undefined;
  return { wrapped, beside: [...annotating, ...(limits ? [{ ...limits }] : [])] };
}

/**
 * Whether `schema` says what an instance is: by a keyword of its own
 * (`typesItself`, the test `nullVote` makes — `properties`, a `type`, an
 * `enum`, a `const`, `items` that say so themselves, an
 * `additionalProperties` or `patternProperties` map, a `oneOf`/`anyOf`
 * that types it), or through what it is made of — the schema its `$ref`
 * names (`componentSchemaOf`: a component, or the schema a pointer into
 * one lands on), at every hop of a chain of aliases, and the members of
 * its `allOf`, at any depth. `declaresType` answers for a schema as
 * written, where any `$ref` and any `allOf` is a type; this answers for
 * what they hold.
 *
 * So `Described: { description: 'Any owner.' }`, `NotNull: { not: { type:
 * 'null' } }`, `{ minProperties: 1 }`, `{ deprecated: true }`, `{ title }`,
 * `{ example }`, `{ required: ['name'] }`, `{}`, a union of bare limits
 * (`{ anyOf: [{ required: ['a'] }, { maxProperties: 1 }] }`), an alias of
 * one (`{ $ref: Described }`) and a wrapper around nothing else (`{ allOf:
 * [{ description }] }`, `{ allOf: [{ $ref: Described }, { $ref: NotNull }]
 * }`, `{ description, allOf: [{ minProperties: 1 }] }`) say nothing of
 * what an instance is: each only annotates, limits or vetoes `null` for
 * the schema it is a member of, and has no vote on `null` (`nullVote`;
 * #715) or only vetoes it (#716). A `$ref` no schema answers says what an
 * instance is — it is the reference the type builder types it as — and so
 * does a schema that reaches itself (`Loop: { allOf: [{ $ref: Loop }, {
 * description }] }`), which the model readers build a model for. A value
 * that is no Schema Object says nothing: a JSON Schema boolean (`true`
 * admits every instance, as `{}` does), or anything else a document
 * writes where a schema goes.
 *
 * A `$ref` with keywords beside it says what an instance is by what it
 * names, and, in a document that reads what stands beside a `$ref`
 * (`siblings`: an OAS 3.1 one), by those keywords too (`saysBesideRef`;
 * workos/oagen#790): `{ $ref: When, type: 'string' }` over `When: {
 * format: 'date-time' }` says what an instance is there, as the `{ type:
 * 'string', allOf: [{ $ref: When }] }` it is one schema with does. In an
 * OAS 3.0 document nothing beside a `$ref` is read, and it says what `When`
 * says: nothing.
 *
 * What a schema says does not turn on the path it is reached by — one
 * that reaches itself says what an instance is from wherever it is read —
 * so each schema is read once per document (`instanceVerdicts`), and a
 * component many members name is answered for all of them.
 */
export function saysWhatInstanceIs(
  schema: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
  siblings: SiblingDocs = documentRefSiblings(),
): boolean {
  // The answers are kept for the document's own components and its own
  // reading of a `$ref`, and for this one reading where the caller resolves
  // against a map, or reads by a version, of its own.
  const kept =
    (componentSchemas === undefined || componentSchemas === documentComponentSchemas()) &&
    siblings === documentRefSiblings();
  const verdicts = kept ? instanceVerdicts : new WeakMap<SchemaObject, boolean>();
  return instanceReader(componentSchemas, siblings, verdicts)(schema);
}

/**
 * `saysWhatInstanceIs` for one map of components and one reading of what
 * stands beside a `$ref`, its answers kept in `verdicts`: the walk, which a
 * reader that asks many schemas of one document makes with one memo
 * (`refSiblingsAsAllOf`).
 */
function instanceReader(
  componentSchemas: Record<string, SchemaObject> | undefined,
  siblings: SiblingDocs,
  verdicts: WeakMap<SchemaObject, boolean>,
): (schema: SchemaObject) => boolean {
  const path = new Set<SchemaObject>();
  const says = (s: SchemaObject): boolean => {
    if (!isSchemaObject(s)) return false;
    const settled = verdicts.get(s);
    if (settled !== undefined) return settled;
    if (path.has(s)) return true;
    path.add(s);
    let verdict: boolean;
    if (s.$ref !== undefined) {
      const target = componentSchemaOf(s.$ref, componentSchemas);
      verdict = target === undefined || says(target) || saysBesideRef(s, componentSchemas, siblings, says);
    } else {
      const members: readonly SchemaObject[] = Array.isArray(s.allOf) ? s.allOf : [];
      verdict = typesReadably(s) || members.some(says);
    }
    path.delete(s);
    verdicts.set(s, verdict);
    return verdict;
  };
  return says;
}

/**
 * `typesItself`, for a schema nothing asked it of before
 * (`saysWhatInstanceIs`; #731): the schema a `$ref` member of an `allOf`
 * names, which the readers followed for its properties alone, or not at
 * all. Where `typesItself` cannot read the schema — `{ items: null }`, a
 * `oneOf` that holds no list — the answer is that it says what an
 * instance is, so its `$ref` stays the `$ref` it was and the document
 * parses as it did, whatever a later reader then makes of the schema.
 * Asked too of a member written inline (#769) and of the schema an `allOf`
 * is written on (#790), by `allOfSaysWhatInstanceIs`.
 */
function typesReadably(schema: SchemaObject): boolean {
  try {
    return typesItself(schema);
  } catch {
    return true;
  }
}

/** Whether each schema read so far says what an instance is (`saysWhatInstanceIs`), by the schema, which the document owns. The answer follows a `$ref` to the document's components, so it is forgotten with the spliced schemas (`resetSplicedSchemas`). */
let instanceVerdicts = new WeakMap<SchemaObject, boolean>();

/**
 * Whether an `allOf` holds a schema that says what an instance is
 * (`saysWhatInstanceIs`), however it is written: one of `members`, its
 * members, is a `$ref` to one (`{ $ref: Owner }`, `{ $ref: Text }` over
 * `Text: { type: 'string' }`) or says so itself — an inline `{ type:
 * 'string' }`, an array, an `enum`, a `const`, an object, a union that
 * types it (`{ oneOf: [{ $ref: Owner }] }`), or a wrapper around any of
 * them (`{ allOf: [{ type: 'string' }] }`), at any depth — or `owner`, the
 * schema the `allOf` is written on, says so by a keyword of its own
 * beside the `allOf` (`saysBesideAllOf`: `{ type: 'string', allOf: [{
 * $ref: When }] }`). Beside such a schema a `$ref` to a schema that says
 * nothing of what an instance is only annotates the `allOf`, and is read
 * as the keywords written in its place (`referencesReadInPlace`; #731):
 * with `When: { format: 'date-time', description: 'When to remind.' }`,
 * `allOf: [{ type: 'string' }, { $ref: When }]` is the `string` with that
 * `format` and that text `allOf: [{ type: 'string' }, { format:
 * 'date-time', description: 'When to remind.' }]` and `allOf: [{ $ref:
 * Text }, { $ref: When }]` are (workos/oagen#769: only a `$ref` was asked,
 * so the member that types the `allOf` written inline left the `$ref`
 * beside it the reference the `allOf` was read as, `unknown`, its
 * `format` and text lost, and `oagen diff` between the spellings was
 * breaking; workos/oagen#790: the schema the `allOf` is written on was
 * not asked either, so `{ type: 'string', allOf: [{ $ref: When }] }` was
 * `unknown` where the `type` written as a member gave the `string`).
 *
 * Where nothing says what an instance is — the `$ref` alone, beside
 * members that only annotate or limit it (`{ description }`, `{
 * deprecated: true }`, `{ maxProperties: 5 }`), or beside another `$ref`
 * like it — the `allOf` is read as it was: the first `$ref` is the
 * reference it is read as, typed `unknown` as its component is (#569),
 * and two are the model with no fields they were (#715).
 *
 * A member written inline, and `owner`, are asked only where every member
 * and `owner` are schemas the readers can read as written
 * (`isReadableSchema`): one that writes a keyword as another kind of value
 * (`{ enum: 5 }`, `{ items: null }`), at any depth, would be read where it
 * never was, since beside the `$ref` that was the reference no reader read
 * the other members for a type. Such an `allOf` is asked what every
 * `allOf` was asked before (#731) — whether a member is a `$ref` to a
 * schema that says what an instance is, or holds one under an `allOf` or
 * a union of its own, at any depth — so a document that parsed still
 * does. So is an `allOf` written on a schema that writes a `$ref`, of
 * whatever value (`{ $ref: false, allOf: [...] }`): neither that schema
 * nor a member written inline is asked there, since such a schema is read
 * as its `$ref` and nothing of its `allOf` is read with it (#618). (The
 * `$ref` an OAS 3.1 document reads with the keywords beside it is written
 * as the last member of that `allOf` before any reader runs,
 * `refSiblingsAsAllOf`, so no reader hands such a schema in.) An `allOf`
 * that holds no list holds no such schema. A site handed the members
 * alone passes no `owner`, and they answer for themselves. `says` is the
 * reading a member is asked by, `saysWhatInstanceIs` unless the question
 * is part of that reading itself (`saysBesideRef`).
 */
function allOfSaysWhatInstanceIs(
  members: readonly SchemaObject[],
  componentSchemas: Record<string, SchemaObject> | undefined,
  owner: SchemaObject | undefined,
  says: (schema: SchemaObject) => boolean = (schema) => saysWhatInstanceIs(schema, componentSchemas),
): boolean {
  if (!Array.isArray(members)) return false;
  const seen = new Set<SchemaObject>();
  const names = (s: SchemaObject): boolean => {
    if (!isSchemaObject(s) || seen.has(s)) return false;
    seen.add(s);
    if (s.$ref !== undefined) return says(s);
    const under = [s.allOf, s.oneOf, s.anyOf].flatMap((list): SchemaObject[] => (Array.isArray(list) ? list : []));
    return under.some(names);
  };
  if (members.some(names)) return true;
  // Beside a `$ref` on the schema nothing is asked: not the schema, and
  // not a member written inline (#618).
  if (owner !== undefined && (!isSchemaObject(owner) || owner.$ref !== undefined)) return false;
  const said = saysBesideAllOf(owner) || members.some(says);
  return said && members.every(readsAsWritten) && (owner === undefined || readsAsWritten(owner));
}

/** `isReadableSchema`, kept per schema: the document owns it, and every reader of an `allOf` asks (`allOfSaysWhatInstanceIs`). */
function readsAsWritten(schema: SchemaObject): boolean {
  if (!isSchemaObject(schema)) return isReadableSchema(schema);
  let readable = readableSchemas.get(schema);
  if (readable === undefined) readableSchemas.set(schema, (readable = isReadableSchema(schema)));
  return readable;
}

/** Whether each schema asked so far is one the readers can read as written (`readsAsWritten`), by the schema. What a schema writes does not turn on the document's components, so the answers are forgotten with the spliced schemas only to be let go of (`resetSplicedSchemas`). */
let readableSchemas = new WeakMap<SchemaObject, boolean>();

/**
 * Whether `owner`, the schema an `allOf` is written on, says what an
 * instance is by a keyword of its own beside the `allOf` (`typesItself`: a
 * `type`, an `enum`, a `const`, `properties`, `items` that say so, a map,
 * a union that types it): `{ type: 'string', allOf: [...] }`, `{ enum:
 * ['a', 'b'], allOf: [...] }`. Its `allOf` is not asked, the members
 * answering for themselves (`allOfSaysWhatInstanceIs`, which also asks
 * whether the readers can read it as written). A schema that is a `$ref`
 * is asked nothing here: it is read as the reference (#618), and what an
 * OAS 3.1 document reads beside a `$ref` is asked by `saysBesideRef`. No
 * schema says nothing.
 */
function saysBesideAllOf(owner: SchemaObject | undefined): boolean {
  return owner !== undefined && isSchemaObject(owner) && owner.$ref === undefined && typesReadably(owner);
}

/**
 * Whether `schema`, a `$ref` with keywords beside it, says what an
 * instance is by those keywords, in a document that reads them
 * (`siblings`: `'override'`, an OAS 3.1 document, where `$ref` is an
 * applicator and the keywords beside it apply with it; JSON Schema
 * 2020-12 §8.2.3.1). `{ $ref: R, ...K }` is one schema with `{ ...K,
 * allOf: [...K.allOf, { $ref: R }] }`, so it is asked what that `allOf`
 * is asked (`allOfSaysWhatInstanceIs`): whether `K` says what an instance
 * is by a keyword of its own — a `type`, a type list, `items`, an `enum`,
 * a `const`, `properties`, a map, a `oneOf`/`anyOf` that types it — or a
 * member of the `allOf` it writes beside the `$ref` does, where the
 * readers can read `K` and those members as written. `says` is the
 * reading the answer is part of (`instanceReader`).
 *
 * A `$ref` that leads to `false` says nothing whatever stands beside it:
 * `false` admits no instance, and no keyword beside it makes it admit one
 * (`isDeclaredProperty`; #746). Not asked in an OAS 3.0 document, where
 * nothing beside a `$ref` applies.
 */
function saysBesideRef(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
  siblings: SiblingDocs,
  says: (schema: SchemaObject) => boolean,
): boolean {
  if (siblings !== 'override' || typeof schema.$ref !== 'string') return false;
  const { $ref, ...owner } = schema;
  // The `$ref` alone says what it names says, which the caller has asked.
  if (Object.keys(owner).length === 0) return false;
  if (!isDeclaredProperty(schema, componentSchemas)) return false;
  const members: SchemaObject[] = [...(Array.isArray(owner.allOf) ? owner.allOf : []), { $ref }];
  return allOfSaysWhatInstanceIs(members, componentSchemas, owner, says);
}

/**
 * Whether `schema` is a `$ref` the document reads as a member of an
 * `allOf` written on the keywords beside it (workos/oagen#790): `{ $ref:
 * When, type: 'string' }` over `When: { format: 'date-time', description:
 * 'When to remind.' }` as `{ type: 'string', allOf: [{ $ref: When }] }`.
 * Every clause holds for such a `$ref`:
 *
 * 1. the document reads what stands beside a `$ref` (`siblings` is
 *    `'override'`: OAS 3.1; in OAS 3.0 the keywords beside a Reference
 *    Object are ignored, and the schema stays the reference);
 * 2. the `$ref` is a string that names a schema of the document
 *    (`componentSchemaOf`: a component, or the schema a JSON Pointer lands
 *    on);
 * 3. it does not lead to `false`, which stays the `false` it is whatever
 *    stands beside it (`isDeclaredProperty`; #746);
 * 4. what it names says nothing of what an instance is
 *    (`saysWhatInstanceIs`: a component that only annotates or limits,
 *    `{}`, `true`, an alias of one). A `$ref` to a schema that says what
 *    an instance is keeps precedence over a `type` beside it, as before:
 *    `{ $ref: Text, type: 'integer' }` is `Text`. Only its `null` is read
 *    beside it there: a `type` that names no `null` rejects the `null` of
 *    the reference (`referenceSiblingsRejectNull` in `schemas.ts`; #785);
 * 5. what stands beside it says what an instance is, and the readers can
 *    read it as written (`saysBesideRef`, the test part A makes of the
 *    schema an `allOf` is written on). Beside annotations, limits or a
 *    `format` alone the schema stays the reference, documented and
 *    limited by them (#569).
 *
 * `says` is the reading the fourth and fifth clause are part of; a reader
 * that asks one schema passes none.
 */
export function refReadAsAllOfMember(
  schema: unknown,
  componentSchemas?: Record<string, SchemaObject>,
  siblings: SiblingDocs = documentRefSiblings(),
  says: (schema: SchemaObject) => boolean = (s) => saysWhatInstanceIs(s, componentSchemas, siblings),
): boolean {
  if (siblings !== 'override' || !isSchemaObject(schema) || typeof schema.$ref !== 'string') return false;
  const target = componentSchemaOf(schema.$ref, componentSchemas);
  return target !== undefined && !says(target) && saysBesideRef(schema, componentSchemas, siblings, says);
}

/**
 * The document with every `$ref` that is read as a member of an `allOf`
 * (`refReadAsAllOfMember`) written as that `allOf`: `{ $ref: R, ...K }`
 * as `{ ...K, allOf: [...K.allOf, { $ref: R }] }`, the schema JSON Schema
 * 2020-12 reads it as. Run once, on the document `parseSpec` is about to
 * read and before any reader, so every reader — the type builder, the
 * extractors, the pagination walk, the JSON Pointer walk, about a hundred
 * functions that test `$ref` first — meets the `allOf`, and reads the two
 * spellings as one by construction (workos/oagen#790: `{ $ref: When,
 * type: 'string' }` was the reference to `When`, typed `unknown`, in
 * every one of them).
 *
 * Read on the document as written, then rewritten. Which `$ref`s are read
 * so is decided for every schema before one is rewritten, by the one test
 * (`saysWhatInstanceIs`, which reads a `$ref` with a `type` beside it as
 * typed), so the order of the components, and a chain of such `$ref`s, do
 * not turn the answer.
 *
 * The `$ref` is written after the members of an `allOf` the schema
 * already writes beside it, never before them: a JSON Pointer into that
 * `allOf` (`#/components/schemas/Alias/allOf/0`) names the member it named
 * in the document as written, and the one index the rewrite adds is a
 * path the source does not have, which no `$ref` of a document that
 * bundles can name. Every other keyword stays where it stood.
 *
 * Only where a schema stands. The walk (`schemasReadIn`) starts from every
 * component of `components.schemas` and every schema the readers type
 * something from (`schemaRootsOf`, the roots the contested-title walk
 * reads), and goes down through the keywords a schema holds schemas under
 * (`heldUnderKeyword`: every step a JSON Pointer takes). A `default`, an
 * `example`, a `const`, an `enum` member, an `x-*` value, a discriminator
 * mapping and a `properties` map that names a property `$ref` are data,
 * never read as a schema. Each object is read once, so a schema that holds
 * itself ends the walk.
 *
 * The document handed in is never written to. It is returned itself where
 * no `$ref` is read so — every OAS 3.0 document, and every document that
 * writes none (`siblings` is the document's reading by its version,
 * `siblingDocsMode`). Else the answer is a copy (`copyOfDocument`), with
 * those schemas rewritten in it. A second run over the copy finds none and
 * returns it.
 *
 * The pass rewrites a schema, and never data. One object can stand as a
 * schema in one place and as data in another: a YAML alias does that, and
 * so does a `transformSpec` hook. The copy gives such an object one copy
 * for each of the two. The walk then reads the copy. Where the walk reads
 * the copy of a `$ref` that the pass found in the document, the pass
 * writes the `allOf`. As a result, each place the walk reads holds the
 * `allOf`, and the data stays as written (Greptile on #803).
 *
 * The same is true for an object outside the schemas that holds a schema,
 * such as the Media Type Object of a body. A second place can hold that
 * object as data: the `example` of a parameter, or an extension of an
 * operation. The copy gives that place a copy of its own, with the schema
 * as written (#872).
 */
export function refSiblingsAsAllOf<T>(document: T, siblings: SiblingDocs): T {
  if (siblings !== 'override' || !isRecord(document)) return document;
  const written = schemasReadIn(document);
  const says = instanceReader(written.components, siblings, new WeakMap());
  const read = new Set<unknown>(
    written.schemas.filter(
      (schema) =>
        Object.keys(schema).some((keyword) => keyword !== '$ref') &&
        refReadAsAllOfMember(schema, written.components, siblings, says),
    ),
  );
  if (read.size === 0) return document;
  const { copy, sources } = copyOfDocument(document, written);
  // The answers come from the document. A reader keeps its answers by object,
  // so no reader reads a copy before its rewrite.
  for (const twin of schemasReadIn(copy).schemas) {
    if (!read.has(sources.get(twin))) continue;
    const { $ref, allOf } = twin;
    delete twin.$ref;
    delete twin.allOf;
    // After the members the schema writes, so that no index of the source moves.
    twin.allOf = [...(Array.isArray(allOf) ? allOf : []), { $ref }];
  }
  return copy;
}

/**
 * The document with each `type` list of one type that is not `null`
 * written as that type: `type: ['array']` as `type: 'array'`
 * (workos/oagen#919). In OAS 3.1 the two say the same thing. Thus each
 * reader reads the two spellings as one, and no reader meets such a list.
 *
 * Before, many readers read only the string. `{ type: ['array'], items: {
 * type: 'string' } }` was `unknown` with a warning at a property, and
 * `string[]` as a response body. `type: ['object']` was `unknown` at each
 * site, where `type: 'object'` is a map.
 *
 * A list with `null` stays as written, and so does a list of several
 * types: the readers read each of them as a nullable type or as a union.
 * The pass runs first. Thus each later pass meets the string too.
 *
 * The walk and the copy are the ones of `refSiblingsAsAllOf`
 * (`schemasReadIn`, `copyOfDocument`). Thus the pass writes only where a
 * schema stands, and data stays as written. The document handed in is
 * never written to. The pass returns the document itself where it holds
 * no such list. Else the answer is a copy.
 */
export function typeListsOfOneType<T>(document: T): T {
  if (!isRecord(document)) return document;
  const written = schemasReadIn(document);
  const listed = new Set<unknown>(written.schemas.filter((schema) => oneTypeOfList(schema) !== undefined));
  if (listed.size === 0) return document;
  const { copy, sources } = copyOfDocument(document, written);
  for (const twin of schemasReadIn(copy).schemas) {
    const type = listed.has(sources.get(twin)) ? oneTypeOfList(twin) : undefined;
    if (type !== undefined) twin.type = type;
  }
  return copy;
}

/** The one type that the `type` list of `schema` names, where the list holds one string that is not `null`. */
function oneTypeOfList(schema: SchemaObject): string | undefined {
  const type: unknown = schema.type;
  if (!Array.isArray(type) || type.length !== 1) return undefined;
  const [only]: unknown[] = type;
  return typeof only === 'string' && only !== 'null' ? only : undefined;
}

/**
 * Use a simple unevaluatedItems tail when present (#988), keeping complex
 * rules as constraints. Otherwise supply `items: {}` where omitted (#866).
 * A `false` rule with no position to check, on an array with no prefix,
 * gives no tail. An untyped union branch that is a closed tuple gets
 * `items: false` and the `type` of its array schema
 * (`limitedTupleBranches`; #1067).
 * JSON Schema reads an array without item constraints as
 * an array of any value, and `items: {}` says the same thing. The readers
 * read `items: {}` as `unknown[]`. Thus each reader reads the two spellings
 * as one, and no reader asks whether an array declares `items`.
 *
 * Before, about forty places read `schema.items`, and each gave its own
 * answer for an array without them. `{ type: 'array' }` was `unknown` with
 * a warning where it was written. As a component it was a model without
 * fields, and each `$ref` to it was that model.
 *
 * Which schema gets the `items` is one test (`isArrayWithoutItems`). The
 * `items: {}` does not hide the items that a composition brings: the
 * readers read an `allOf`, `oneOf` or `anyOf` that types the schema before
 * the `items` of the schema (`classifyInlineSchema`). Thus `{ type:
 * 'array', allOf: [{ $ref: Tags }] }` is still the array that `Tags` is.
 *
 * Run after `refSiblingsAsAllOf`. Thus `{ $ref: Labels, type: 'array' }`
 * of an OAS 3.1 document is first the `allOf` that the readers read it as,
 * and then it gets the `items`.
 *
 * The walk and the copy are the ones of that pass (`schemasReadIn`,
 * `copyOfDocument`). Thus the pass writes only where a schema stands. A
 * `default`, an `example`, a `const`, an `enum` member and an `x-*` value
 * are data, and they stay as written. The document handed in is never
 * written to. The pass returns the document itself where each array
 * declares `items` and no branch is such a tuple. Else the answer is a
 * copy, and each `items` it writes is an object of its own.
 */
export function arraysWithItems<T>(document: T, siblings: SiblingDocs = documentRefSiblings()): T {
  if (!isRecord(document)) return document;
  const written = schemasReadIn(document);
  const bare = new Set<unknown>(written.schemas.filter(isArrayWithoutItems));
  const tuples = limitedTupleBranches(written.schemas, written.components, siblings);
  if (bare.size === 0 && tuples.size === 0) return document;
  const { copy, sources } = copyOfDocument(document, written);
  const read = schemasReadIn(copy);
  for (const twin of read.schemas) {
    const source = sources.get(twin);
    if (!isSchemaObject(source)) continue;
    if (tuples.has(source)) {
      Object.assign(twin, { type: 'array', items: false });
      continue;
    }
    if (!bare.has(source)) continue;
    const tail = twin.unevaluatedItems;
    if (tail === undefined || tail === true || twin.contains === true) {
      twin.items = {};
      if (tail === undefined && twin.contains !== true) implicitArrayItems.add(twin.items);
      continue;
    }
    // A composition, conditional or contains can evaluate positions beyond
    // our prefix. Leave the rule on Constraints in that case. With no
    // prefix the IR has no closed tuple to carry a false tail either.
    if (canEvaluateTail(source, written.components)) continue;
    const prefix = tuplePrefix(twin).length;
    // A false rule on an array with no prefix stays on Constraints. Where
    // a length limit admits no item, that rule has no position to check
    // (workos/oagen#1067): the array reads as one without the rule.
    if (!prefix && namedSchema(tail, read.components) === false) {
      if (evaluatesEachItem(source, written.components, siblings)) implicitArrayItems.add((twin.items = {}));
      continue;
    }
    // Each other rule is the tail, with a length limit or without one. A
    // false rule on a tuple is the closed tail. A rule that is a schema
    // types the tail, as the same schema written as `items` does (#988).
    // Thus the item type stays when the limit goes, and the reader of the
    // type closes only a tuple whose tail types no item (`closedByLimit`).
    if (tail === false || isSchemaObject(tail)) Object.assign(twin, { items: tail });
  }
  return copy;
}

/**
 * The union branches that the pass types as closed tuples: a branch of an
 * array schema (`type: 'array'`) that writes a prefix and no tail, and
 * types nothing else. The branch has no tail where it writes `items:
 * false`, or where it writes no `items` and its length limit leaves no
 * position after the prefix (`admitsNoItemFrom`). `{ type: 'array', anyOf:
 * [{ items: A }, { prefixItems: [B], maxItems: 1 }] }` admits `[B]` by its
 * second branch. Without a `type` the branch is `unknown` to the readers,
 * and the IR carries its limit and not its prefix. As the closed tuple
 * `[B]`, the IR carries the two, so an `unevaluatedItems` rule beside the
 * union has no position to check, and an edit that brings the prefix is a
 * change of the type (workos/oagen#1067). The same branch with `items:
 * false` is the same tuple. A branch with other `items` is an array to
 * the readers as written.
 */
function limitedTupleBranches(
  schemas: readonly SchemaObject[],
  components: Record<string, SchemaObject>,
  siblings: SiblingDocs,
): Set<unknown> {
  const tuples = new Set<unknown>();
  for (const owner of schemas) {
    // The branch is a variant only where the union types the schema.
    if (owner.type !== 'array' || classifyInlineSchema(owner) !== 'union') continue;
    for (const variants of unionAxesOf(owner)) {
      if (!Array.isArray(variants)) continue;
      for (const branch of variants) {
        if (!isSchemaObject(branch)) continue;
        const { items, ...rest } = branch;
        const tail: unknown = items;
        const prefix = tuplePrefix(branch).length;
        if (prefix === 0 || (tail !== undefined && tail !== false) || unionTypesSchema([rest])) continue;
        if (tail === false || admitsNoItemFrom(branch, prefix, components, siblings)) tuples.add(branch);
      }
    }
  }
  return tuples;
}

// Check the original declarations before this pass fills in missing items.
// An allOf member that adds a title or a length limit cannot evaluate an
// item beyond the tuple's prefix. A longer prefix or its own tail can.
// The same test applies to each branch of a union or a conditional.
function canEvaluateTail(schema: SchemaObject, components: Record<string, SchemaObject>): boolean {
  const length = tuplePrefix(schema).length;
  const pending = new Set([schema]);
  for (const member of pending) {
    // No item matches contains: false, so it evaluates no position.
    if (member.contains !== undefined && member.contains !== false) return true;
    const branches: unknown[] = [];
    for (const union of [member.oneOf, member.anyOf]) {
      if (!union) continue;
      // A union without a list of branches is not valid. Keep its rule
      // on Constraints, and let the union reader report the value.
      if (!Array.isArray(union) || !union.length) return true;
      branches.push(...union);
    }
    // Without if, then and else have no effect.
    if (member.if !== undefined) branches.push(member.if, member.then, member.else);
    for (const branch of branches) if (isSchemaObject(branch)) pending.add(branch);
    if (
      member !== schema &&
      (member.items !== undefined || member.unevaluatedItems !== undefined || tuplePrefix(member).length > length)
    )
      return true;
    if (member.$ref) {
      const target = schemaRefTarget(member.$ref, components);
      // A reference to a typed component can replace the wrapper's
      // tuple type. Keep the wrapper's rule on the field in that case.
      if (!isSchemaObject(target) || typesItself(target)) return true;
      pending.add(target);
    }
    if (Array.isArray(member.allOf)) {
      for (const child of member.allOf) if (isSchemaObject(child)) pending.add(child);
    }
  }
  return false;
}

/**
 * Whether `schema` is an array schema that declares no `items`: its `type`
 * names `array` (`'array'`, or a list that holds `'array'`), and it holds
 * no `items`. A schema that writes a `$ref` is none: the readers read it
 * as the reference (`classifyInlineSchema`, by the same test), and nothing
 * but annotations beside it. An `items` that the document writes as
 * `false` or `null` stays as it is. A schema with no `type` is no array
 * schema, so `{ prefixItems: [...] }` and `{ maxItems: 3 }` stay as
 * written.
 */
function isArrayWithoutItems(schema: SchemaObject): boolean {
  if (schema.$ref || schema.items !== undefined) return false;
  const type: unknown = schema.type;
  return type === 'array' || (Array.isArray(type) && type.includes('array'));
}

/**
 * The document with each `oneOf`/`anyOf` variant that is a `$ref` to a
 * schema of nothing but `null` (`nullSchemaNamed`) written as that schema
 * (workos/oagen#917). The readers read the schema in place of the `$ref`
 * as the `null` variant (`isNullSchema`), which makes the union nullable.
 * Thus each reader reads the two spellings as one.
 *
 * Before, each reader read such a `$ref` as a variant of its own. With
 * `Nothing: { type: 'null' }`, `age: { oneOf: [{ $ref: Nothing }, { type:
 * 'integer' }] }` was `union(nullable<Nothing> | integer)`, where `{ type:
 * 'null' }` in place of the `$ref` gives `nullable<integer>`. A pass, and
 * not the test of a `null` variant, makes the change: many readers read a
 * `$ref` variant before they ask that test.
 *
 * Only a variant changes. A `$ref` to `Nothing` at each other place stays
 * the reference. A `$ref` to a schema that admits `null` beside another
 * type stays a variant. So does a `$ref` to a schema that admits no `null`,
 * also with `type: 'null'` beside the `$ref` (#873). In an OAS 3.1
 * document, a `$ref` with a keyword beside it that can reject the `null`
 * stays the reference too (`besideRefMayRejectNull`). `siblings` is the
 * reading of the document by its version (`siblingDocsMode`).
 *
 * Run after `refSiblingsAsAllOf`. Thus a `$ref` that the readers read with
 * the keywords beside it is an `allOf` here, and it stays as it is. The
 * walk and the copy are the ones of that pass (`schemasReadIn`,
 * `copyOfDocument`). The document handed in is never written to. The pass
 * returns the document itself where no variant is such a `$ref`. Else the
 * answer is a copy. Each variant that the pass writes is a new object with
 * the keywords of the schema of the copy that the `$ref` names, in a new
 * list. The copy can hold one list under a `oneOf` and under an `allOf`,
 * and the `allOf` keeps each `$ref` as written (Greptile on #924).
 */
export function nullRefVariantsInline<T>(document: T, siblings: SiblingDocs): T {
  if (!isRecord(document)) return document;
  const written = schemasReadIn(document);
  const variants = new Set<unknown>(
    written.schemas
      .flatMap(unionListsOf)
      .flatMap((list) => list.filter((variant) => nullSchemaNamed(variant, written.components, siblings))),
  );
  if (variants.size === 0) return document;
  const { copy, sources } = copyOfDocument(document, written);
  const read = schemasReadIn(copy);
  const inline = (variant: SchemaObject): SchemaObject => {
    const named = variants.has(sources.get(variant)) ? nullSchemaNamed(variant, read.components, siblings) : undefined;
    return named ? { ...named } : variant;
  };
  for (const twin of read.schemas) {
    for (const keyword of ['oneOf', 'anyOf'] as const) {
      const list = twin[keyword];
      if (Array.isArray(list) && list.some((variant) => variants.has(sources.get(variant)))) {
        twin[keyword] = list.map(inline);
      }
    }
  }
  return copy;
}

/** Record exactly the branches omitted when typing a union. Use the
 * normalized document, where references to null have already been read,
 * while keeping all original indices for the source report. */
export function nullVariantsOf(document: Record<string, unknown>): WeakSet<object> {
  const result = new WeakSet<object>();
  for (const schema of schemasReadIn(document).schemas) {
    for (const list of unionListsOf(schema)) {
      for (const variant of list) {
        if (isSchemaObject(variant) && isNullSchema(variant)) result.add(variant);
      }
    }
  }
  return result;
}

/** The `oneOf` and the `anyOf` list that `schema` writes. A value that is no list holds no variant. */
function unionListsOf(schema: SchemaObject): unknown[][] {
  return [schema.oneOf, schema.anyOf].filter((list): list is SchemaObject[] => Array.isArray(list));
}

/**
 * The schema of nothing but `null` (`isNullSchema`) at the end of the
 * chain of `$ref`s that starts at `variant`, or `undefined`. Each `$ref`
 * names a component, or the schema that a pointer into one lands on
 * (`schemaRefTarget`). The test of the `$ref` is the first test of
 * `classifyInlineSchema`. A variant that writes no `$ref` gives
 * `undefined`. So does a chain that names nothing, that leads back to
 * itself, or that has a `$ref` with a keyword beside it that can reject
 * `null` (`besideRefMayRejectNull`).
 */
function nullSchemaNamed(
  variant: unknown,
  components: Record<string, SchemaObject>,
  siblings: SiblingDocs,
): SchemaObject | undefined {
  if (!isSchemaObject(variant) || !variant.$ref) return undefined;
  const seen = new Set<unknown>();
  let named: unknown = variant;
  while (isSchemaObject(named) && named.$ref && !seen.has(named)) {
    if (besideRefMayRejectNull(named, siblings)) return undefined;
    seen.add(named);
    named = schemaRefTarget(named.$ref, components);
  }
  return isSchemaObject(named) && isNullSchema(named) ? named : undefined;
}

/**
 * Whether a keyword beside the `$ref` of `schema` can reject `null`, in an
 * OAS 3.1 document (`siblings` is `'override'`): a `type` that names no
 * `null` (`typeNamesNull`), or an `allOf` with a member. The readers read
 * the `$ref` with those keywords, and a rejection removes the `null` of
 * the reference (`referenceSiblingsRejectNull` in `schemas.ts`; #785).
 * This pass runs before the readers, so each member of an `allOf` counts,
 * whatever it says. An OAS 3.0 document ignores the keywords beside a
 * `$ref`.
 */
function besideRefMayRejectNull(schema: SchemaObject, siblings: SiblingDocs): boolean {
  if (siblings !== 'override') return false;
  const { type, allOf } = schema;
  return (type !== undefined && !typeNamesNull(schema)) || (Array.isArray(allOf) && allOf.length > 0);
}

/**
 * What a schema holds under `keyword`: one schema (`'schema'`), a map or a
 * list of schemas (`'schemas'`), or data (`'data'`). The keywords that hold
 * schemas are the steps a JSON Pointer takes (`SCHEMA_KEYWORDS`,
 * `NAMED_SCHEMA_MAPS`, `SCHEMA_LIST_KEYWORDS`). Each other keyword holds
 * data: a `default`, an `example`, a `const`, an `enum`, an `x-*` value, a
 * `discriminator`. A map written as a list holds data, and so does a list
 * written as a map. The walk and the copy ask this one function
 * (`schemasReadIn`, `copyOfDocument`), so the two agree on each place.
 */
function heldUnderKeyword(keyword: string, held: unknown): 'schema' | 'schemas' | 'data' {
  if (SCHEMA_KEYWORDS.has(keyword)) return 'schema';
  if (NAMED_SCHEMA_MAPS.has(keyword)) return Array.isArray(held) ? 'data' : 'schemas';
  return SCHEMA_LIST_KEYWORDS.has(keyword) && Array.isArray(held) ? 'schemas' : 'data';
}

/**
 * What the walk of `refSiblingsAsAllOf` reads in a document
 * (`schemasReadIn`). `copyOfDocument` takes the whole value, so each pass
 * that copies a document gives each place the same standing.
 */
interface SchemasRead {
  /** The `components.schemas` map, or an empty map where the document declares none. */
  components: Record<string, SchemaObject>;
  /** Each object that holds the schema of a site under the key `schema`. */
  holders: ReadonlySet<object>;
  /** Each object with fixed fields that the walk reads, with the keys through which the walk reads it. */
  readThrough: ReadonlyMap<object, ReadonlySet<string>>;
  /** Each schema that the readers read, once. */
  schemas: SchemaObject[];
}

/**
 * The walk of `refSiblingsAsAllOf`: each schema of `document` that the
 * readers read, once. `components` is the `components.schemas` map, or an
 * empty map where the document declares none. The walk starts from each
 * component and from the schema of each site (`schemaRootsOf`). `holders`
 * holds each object that holds the schema of a site under the key
 * `schema`, and `readThrough` holds each object with fixed fields that the
 * walk reads outside the schemas. The walk reads where the schemas stand
 * and asks nothing of them, so it keeps no answer about a schema.
 */
function schemasReadIn(document: Record<string, unknown>): SchemasRead {
  const components = isRecord(document['components']) ? document['components'] : undefined;
  const declared = components?.['schemas'];
  const schemas = (isRecord(declared) ? declared : {}) as Record<string, SchemaObject>;
  const sites = schemaRootsOf(document, components);
  const roots = new Set<unknown>([...Object.values(schemas), ...sites.roots]);
  const seen = new Set<SchemaObject>();
  const pending: unknown[] = [...roots];
  while (pending.length > 0) {
    const schema = pending.pop();
    if (!isSchemaObject(schema) || seen.has(schema)) continue;
    seen.add(schema);
    for (const keyword of Object.keys(schema)) {
      const held: unknown = schema[keyword];
      if (typeof held !== 'object' || held === null) continue;
      const holds = heldUnderKeyword(keyword, held);
      if (holds === 'schema') pending.push(held);
      else if (holds === 'schemas') for (const member of Object.values(held)) pending.push(member);
    }
  }
  return { components: schemas, holders: sites.holders, readThrough: sites.readThrough, schemas: [...seen] };
}

/**
 * How the document holds a value, by the place the value stands in:
 *
 * - `'document'`: outside the schemas (an Operation Object, a Media Type
 *   Object, a `content` map, a `parameters` list);
 * - `'schema'`: as a schema;
 * - `'schemas'`: as a map or a list of schemas (`properties`, `allOf`,
 *   `components.schemas`);
 * - `'data'`: as data of a schema (a `default`, an `example`, a `const`, an
 *   `enum`, an `x-*` value), as data of an object with fixed fields that
 *   the walk reads (the `example` of a parameter, an extension of an
 *   operation), or in such data.
 */
type Standing = 'document' | 'schema' | 'schemas' | 'data';

/**
 * A copy of `document`, with the value each copy comes from (`sources`).
 * Each list and each plain object gets one copy for each way the document
 * holds it (`Standing`). Thus two places that hold an object the same way
 * share one copy, and a value that holds itself gets one copy for each
 * way. An object that is a schema in one place and data in another gets
 * two copies. Thus a rewrite of the schema does not change the data.
 * Before, the two places held one copy, and the `allOf` written for the
 * schema changed the `default` or the `example` (Greptile on #803).
 *
 * The place decides how the value stands:
 *
 * - Outside the schemas, a place is an object and a key. Two kinds of
 *   place hold schemas. The `components` object holds the map of the
 *   schemas (`declared`) under the key `schemas`. A holder (`holders`)
 *   holds the schema of a site under the key `schema`: the readers type a
 *   body, a parameter and a header from that key (`readSchemaSites`). Each
 *   other place stays outside the schemas. Thus an `example` that is the
 *   same object as a schema gets a copy of its own. A value that an
 *   `example` or an extension holds under a key `schema` also gets a copy
 *   of its own, and so does the `schema` of a parameter that no operation
 *   reads.
 * - The walk reads an object with fixed fields through some of its keys
 *   (`readThrough`). Outside the schemas, such an object holds data under
 *   each other key. Such a key is the `example` or the `examples` of a
 *   Parameter Object, a Header Object or a Media Type Object. An `x-`
 *   extension of an Operation Object is such a key too, and so are the
 *   `examples` and the `securitySchemes` of the `components` object. The
 *   readers put those values in the IR as the document writes them. A map
 *   and a list have no fixed fields, so they hold each entry outside the
 *   schemas. A key of a `headers` map is the name of a header, also when
 *   the name is `example`.
 * - A schema holds schemas under the keywords the walk follows, and data
 *   under each other keyword (`heldUnderKeyword`). A list holds no keyword.
 * - A map or a list of schemas holds schemas.
 * - Data holds data.
 *
 * Before, the object decided outside the schemas, and not the place. A
 * value under a key `schema` was a schema where a site read the same
 * object. Thus the `example` `{ schema: X }` of a parameter held the
 * `allOf` where `X` was also the schema of a body. The map of the schemas
 * was a map of schemas in each place, so an extension that was the same
 * object held the rewritten components (follow-up of #803).
 *
 * Then each key but `schema` of an object that the walk reads kept its
 * value outside the schemas, where an object has one copy. The `example`
 * of a parameter could be the same object as the Media Type Object of a
 * body. That `example` then held the rewritten schema of the body, and so
 * did an extension of an operation (#872).
 *
 * One case stays shared. The copy knows a place by its object and its key,
 * and not by the path to the object. A map or a list that the walk reads
 * holds each entry outside the schemas, also an entry that the walk steps
 * over. Such an entry is an `x-` key of `paths`, a `103` response, or a
 * component that nothing references. An object that the walk does not
 * read holds each value outside the schemas too. Such a place can hold an
 * object that the walk reads in a second place, and it then holds the
 * rewritten schema of that object. No reader puts the value of such a
 * place in the IR.
 *
 * `read` is the value that `schemasReadIn` returns for `document`. The
 * copy takes the whole value, and not the parts of it. Thus a pass cannot
 * make a copy that gives a place a different standing.
 *
 * Anything else — a string, a number, an object of a class of its own — is
 * the copy's as it is the document's. Keys are written as own properties,
 * `__proto__` among them.
 */
function copyOfDocument<T>(document: T, read: SchemasRead): { copy: T; sources: Map<object, object> } {
  const { components: declared, holders, readThrough } = read;
  const components: unknown = isRecord(document) ? document['components'] : undefined;
  const standingUnder = (standing: Standing, holder: object, key: string, held: unknown): Standing => {
    if (standing === 'data') return 'data';
    if (standing === 'schemas') return 'schema';
    if (standing === 'schema') return heldUnderKeyword(key, held);
    if (key === 'schemas' && holder === components && held === declared) return 'schemas';
    if (key === 'schema' && holders.has(holder)) return 'schema';
    // An object with fixed fields holds data under each key through which the walk does not read it.
    const keys = readThrough.get(holder);
    return keys === undefined || keys.has(key) ? 'document' : 'data';
  };
  const copies: Record<Standing, Map<object, object>> = {
    document: new Map(),
    schema: new Map(),
    schemas: new Map(),
    data: new Map(),
  };
  const sources = new Map<object, object>();
  const open: Array<readonly [source: object, standing: Standing]> = [];
  const copyOf = (value: unknown, standing: Standing): unknown => {
    if (typeof value !== 'object' || value === null) return value;
    const made = copies[standing].get(value);
    if (made !== undefined) return made;
    let fresh: object;
    if (Array.isArray(value)) fresh = [];
    else {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return value;
      fresh = prototype === null ? (Object.create(null) as object) : {};
    }
    if (implicitArrayItems.has(value)) implicitArrayItems.add(fresh);
    copies[standing].set(value, fresh);
    sources.set(fresh, value);
    open.push([value, standing]);
    return fresh;
  };
  const copy = copyOf(document, 'document') as T;
  while (open.length > 0) {
    const [source, standing] = open.pop()!;
    const target = copies[standing].get(source)!;
    if (Array.isArray(source)) {
      for (const item of source) (target as unknown[]).push(copyOf(item, standingUnder(standing, source, '', item)));
      continue;
    }
    for (const key of Object.keys(source)) {
      const held = (source as Record<string, unknown>)[key];
      Object.defineProperty(target, key, {
        value: copyOf(held, standingUnder(standing, source, key, held)),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return { copy, sources };
}

/**
 * What a `$ref` to a schema that says nothing of what an instance is
 * (`saysWhatInstanceIs`) is read as where it only annotates the `allOf` it
 * is a member of — beside a schema that says what one is
 * (`allOfSaysWhatInstanceIs`, `referencesReadInPlace`): the keywords
 * written in its place. JSON
 * Schema applies `{ allOf: [{ $ref: Owner }, { $ref: Described }] }` over
 * `Described: { description: 'Any owner.' }` as it applies `{ allOf: [{
 * $ref: Owner }, { description: 'Any owner.' }] }`, but the readers decide
 * an `allOf` by the members written on it, and a `$ref` was a `$ref` to
 * them whatever it named: two `$ref` members are a merge, so the `allOf`
 * was a new model with `Owner`'s fields — `PetOwner`, a second class for
 * the one component — where the inline spelling is the reference to
 * `Owner`, and `oagen diff` between the two spellings was breaking
 * (workos/oagen#731). `nullVote` already read such a `$ref` as the
 * keywords in its place for `null` (#715, #716); this is the same reading
 * for everything else a member says. It is `undefined` for every other
 * `$ref`, which is how a reader that weighs a `$ref` written elsewhere
 * asks whether it names a component at all (`unionReferencesOf`,
 * `declaresInlineProperties`).
 *
 * The parts, in place of the member: what the member writes beside its
 * `$ref` that the schema reads (`declarationKeywords`: limits,
 * documentation, flags, `x-*` keys, and the `format` the value's type
 * takes, `formatKeyword`, #745 — nothing else is read beside a `$ref`,
 * #618), as one member that declares no type, when it writes any; then the
 * schema the `$ref` names, the document's own object — or, when that is
 * itself a `$ref`, an alias, what it is read as in turn, so `{ $ref: Alias
 * }` over `Alias: { $ref: Described, description: 'Alias text.' }` is `{
 * description: 'Alias text.' }` then `{ description: 'Any owner.' }`, the
 * nearer text first, as a bare `$ref` to `Alias` reads it. A schema that
 * wraps annotating members in an `allOf` of its own stands in the member's
 * place as that wrapper, which the splice opens as it opens one written
 * there (`bareAllOfParts`). A value that is no Schema Object stands in it
 * as written — a JSON Schema boolean (`Anything: true`), or a number, a
 * string or a list, which the readers read as one (#728) — as the same
 * value written as the member does.
 *
 * `undefined` for a member that is no `$ref`, and for a `$ref` that stays
 * the reference it is: one to a schema that says what an instance is, to
 * a schema that reaches itself, or to none at all — and one to `null`,
 * which no reader of a member reads.
 */
function referenceReadInPlace(
  member: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): readonly SchemaObject[] | undefined {
  if (!isSchemaObject(member) || member.$ref === undefined) return undefined;
  const kept = componentSchemas === undefined || componentSchemas === documentComponentSchemas();
  const settled = kept ? referencesInPlace.get(member) : undefined;
  if (settled !== undefined) return settled ?? undefined;
  const parts = saysWhatInstanceIs(member, componentSchemas) ? undefined : partsInPlace(member, componentSchemas);
  if (kept) referencesInPlace.set(member, parts ?? null);
  return parts;
}

/**
 * The parts of a `$ref` to a schema that says nothing of what an instance
 * is (`referenceReadInPlace`), an alias followed to what it names. A value
 * that is no Schema Object (`isSchemaObject`) stands in the `$ref`'s place
 * as it is written — a JSON Schema boolean (`Anything: true`), and a
 * number, a string or a list, which the readers of an `allOf` read as they
 * read a boolean member (#728) — so the `$ref` to it reads as the same
 * value written as the member does. `undefined` where the chain ends at
 * `null`, which no reader of a member reads: that `$ref` stays the `$ref`
 * it was. Such a chain never returns to a schema it has read: one that
 * does says what an instance is (`saysWhatInstanceIs`).
 */
function partsInPlace(
  reference: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): SchemaObject[] | undefined {
  const target: SchemaObject | null | undefined = componentSchemaOf(reference.$ref!, componentSchemas);
  if (target === undefined || target === null) return undefined;
  const named = isSchemaObject(target) && target.$ref !== undefined ? partsInPlace(target, componentSchemas) : [target];
  if (named === undefined) return undefined;
  // What the member writes beside its `$ref` for the value: the keywords a
  // field reads, and the `format` its type takes (`formatKeyword`; #745).
  const keywords: SchemaObject = { ...declarationKeywords(reference), ...formatKeyword(reference) };
  // A null veto beside a reference does not vote on the containing
  // allOf (#785). Moving it onto a separate member would change the type.
  if (isSchemaObject(keywords.not) && isNullSchema(keywords.not)) delete keywords.not;
  return Object.keys(keywords).length > 0 ? [keywords, ...named] : named;
}

/** What each `$ref` member read so far is read as in its place (`referenceReadInPlace`): its parts, or `null` for one that stays the reference. Keyed by the member, which the document owns, so every reader meets one object for what a member writes beside its `$ref`; forgotten with the spliced schemas (`resetSplicedSchemas`). */
let referencesInPlace = new WeakMap<SchemaObject, readonly SchemaObject[] | null>();

/**
 * `members`, the members of an `allOf`, with each `$ref` to a schema that
 * says nothing of what an instance is read as the keywords written in its
 * place (`referenceReadInPlace`; workos/oagen#731): `[{ $ref: Owner }, {
 * $ref: Described }]` over `Described: { description: 'Any owner.' }` is
 * `[{ $ref: Owner }, { description: 'Any owner.' }]`, in whatever position
 * the `$ref` stands and however many there are. `members` itself when it
 * holds no such `$ref`. The first step of the one reading of an `allOf`'s
 * members (`splicedAllOfMembers`, `bareAllOfParts`), taken where the
 * `allOf` holds a schema that says what an instance is
 * (`allOfSaysWhatInstanceIs`), so the
 * `$ref` members left are the ones that type the schema, and a reader
 * that asks a member whether it declares a type (`declaresType`), counts
 * the `$ref`s (`readInlineAllOf`), picks the reference
 * (`allOfReferenceMember`) or reads the annotating members
 * (`annotatingAllOfMembers`) asks the schema such a `$ref` names what it
 * asks a member written inline.
 *
 * Each `$ref` is read by itself here, so a schema two of the members name
 * stands in each one's place, as the same keywords written twice do.
 */
function referencesReadInPlace(
  members: readonly SchemaObject[],
  componentSchemas: Record<string, SchemaObject> | undefined,
): readonly SchemaObject[] {
  // An `allOf` that holds no list has no member to read in place, and is left to the readers as it was.
  if (!Array.isArray(members)) return members;
  let read: SchemaObject[] | undefined;
  members.forEach((member, index) => {
    const parts = referenceReadInPlace(member, componentSchemas);
    if (parts !== undefined) read ??= members.slice(0, index);
    read?.push(...(parts ?? [member]));
  });
  return read ?? members;
}

/**
 * `members`, the members of an `allOf`, with each member that is a bare
 * `allOf` (`splicesOpen`) and that `opens` admits — asked with the parts
 * the member's own `allOf` reads as — read as what it says: JSON Schema
 * applies `{ allOf: [{ allOf: [A] }, B] }` as it applies `{ allOf: [A, B]
 * }`, at any depth. Such a wrapper is replaced, in place, by what it
 * writes for the schema beside its `allOf` — its limits, documentation,
 * flags and extensions (`declarationKeywords`), as one member that
 * declares no type, which the readers conjoin onto the schema as they do
 * the schema's own keywords (`extractConstraints`, the stricter bound
 * winning; `allOfWrapperLayer`, where the schema writes none itself) —
 * and then by its own members, each read the same way. The `required` it
 * writes is returned beside the members, in document order and each name
 * once, for the schema the `allOf` is written on to carry: JSON Schema
 * applies it to the instance at any depth of a conjunction. Nothing else
 * a bare `allOf` may write is a part: a `title`, a `$comment` and an `xml`
 * constrain nothing, and its `type`, with the `null` it admits, is the
 * caller's to settle (`opens`). A member that is no bare `allOf`, or that
 * `opens` keeps closed, stays the document's own object, as written.
 * `spliced` says whether any member was opened. The one reading of "the
 * members of a bare `allOf`": a conjunction of two declarations reads its
 * parts by it (`conjunctionMembers`), and every reader of an inline
 * `allOf` its members (`splicedAllOfMembers`; workos/oagen#675).
 *
 * Where the `allOf` being read holds a schema that says what an instance
 * is (`inPlace`: `allOfSaysWhatInstanceIs`, decided once for that
 * `allOf` and handed down), a `$ref` among the members of a wrapper being
 * opened to a schema that says nothing of it is the keywords written in
 * its place (`referenceReadInPlace`; workos/oagen#731), a wrapper among
 * them opened in turn. `standing` holds the schemas already standing in
 * place under the member being opened, and each stands there once, where
 * the document first reaches it, members in order and each wrapper before
 * the member after it: JSON Schema applies `{ allOf: [X, X] }` as it
 * applies `{ allOf: [X] }`, so a schema two `$ref`s under one wrapper name
 * — two of its members, or two wrappers on the way — adds nothing the
 * second time. So opening a member is as long as the schemas it reaches
 * are many, however they name each other (`A1: { allOf: [{ $ref: A0 }, {
 * $ref: A0 }] }`, `A2` the same over `A1`, and so on is read once per
 * component, not twice per level), and what stands first is what the
 * inline spelling writes first: with `D: { description: 'D' }`, `B: {
 * allOf: [{ $ref: D }, { description: 'B' }] }` and `A: { allOf: [{ $ref:
 * B }, { $ref: D }] }`, a `$ref` to `A` reads `D`'s text, then `B`'s, as
 * `allOf: [{ allOf: [D, { description: 'B' }] }, D]` written out does
 * (Greptile, #739 review: the members of a wrapper were all placed before
 * the first of them was opened, so the `D` under `B` found `D` standing
 * already and `B`'s text came first).
 */
function bareAllOfParts(
  members: readonly SchemaObject[],
  opens: (wrapper: SchemaObject, parts: readonly SchemaObject[]) => boolean,
  componentSchemas: Record<string, SchemaObject> | undefined,
  inPlace: boolean,
  standing?: Set<SchemaObject>,
): { members: SchemaObject[]; required: string[]; spliced: boolean } {
  const out: SchemaObject[] = [];
  const required: string[] = [];
  let spliced = false;
  const requires = (names: readonly string[] | undefined): void => {
    for (const name of names ?? []) if (!required.includes(name)) required.push(name);
  };
  for (const written of members) {
    // A `$ref` to a schema that says nothing of what an instance is: the
    // parts written in its place, each read before the member after it.
    const parts = inPlace ? referenceReadInPlace(written, componentSchemas) : undefined;
    if (parts !== undefined) spliced = true;
    for (const member of parts ?? [written]) {
      // A part that stands under the member being opened already adds
      // nothing more; one that does not stands from here on.
      if (parts !== undefined && standing !== undefined) {
        if (standing.has(member)) continue;
        standing.add(member);
      }
      // What comes to stand under this member: the set of the member
      // being opened above, or one of this member's own.
      const under = inPlace ? (standing ?? new Set<SchemaObject>()) : undefined;
      const placed = under?.size ?? 0;
      const inner = splicesOpen(member)
        ? bareAllOfParts(member.allOf ?? [], opens, componentSchemas, inPlace, under)
        : undefined;
      if (inner === undefined || !opens(member, inner.members)) {
        // A wrapper left closed keeps what its own `allOf` reads to
        // itself: nothing under it stands in the member being opened.
        if (under && under.size > placed) for (const schema of [...under].slice(placed)) under.delete(schema);
        out.push(member);
        continue;
      }
      spliced = true;
      requires(member.required);
      const keywords = declarationKeywords(member);
      if (Object.keys(keywords).length > 0) out.push(keywords);
      out.push(...inner.members);
      requires(inner.required);
    }
  }
  return { members: out, required, spliced };
}

/**
 * Whether a declaration is a bare `allOf` — one a conjunction splices
 * open (`conjunctionMembers`), and, written as a member of an inline
 * `allOf`, a reader of that `allOf` too (`splicedAllOfMembers`, which
 * leaves a wrapper its `type` where a conjunction settles it,
 * `splicesIntoAllOf`; workos/oagen#675): every keyword beside the `allOf`
 * is one the conjunction carries — a lifted keyword (`LIFTED_DECLARATION_KEYWORDS`),
 * an `x-*` extension, `required`, `nullable`, a `type` naming `object`
 * alone or beside other names, which the conjunction writes for itself
 * from what every declaration admits (`conjunctionType`; round 9: a
 * wrapper typed `['object', 'string']` stayed a member, and typed the
 * `string` copy of the conjunction as the object it composes), or an
 * annotation that constrains nothing — a
 * `title`, a `$comment`, an `xml` — which accepts the same instances as
 * its members do (workos/oagen#653 review: a `title` kept the wrapper
 * closed, so the pair kept the first by member order). One that also
 * writes a `discriminator`, `additionalProperties`, a `oneOf`/`anyOf`,
 * `properties` or anything else says more than its members do, and stays
 * a member as written.
 */
function splicesOpen(schema: SchemaObject): boolean {
  if (schema.allOf === undefined) return false;
  // A negation can veto null and conditionals select branches only in
  // their own schema. Preserve the wrapper that gives them that scope.
  if (schema.not !== undefined || schema.if !== undefined || schema.then !== undefined || schema.else !== undefined)
    return false;
  return Object.entries(schema).every(
    ([key, value]) =>
      value === undefined ||
      key === 'allOf' ||
      key === 'required' ||
      key === 'nullable' ||
      UNCONSTRAINING_KEYWORDS.has(key) ||
      (key === 'type' && (value === 'object' || (Array.isArray(value) && value.includes('object')))) ||
      LIFTED_DECLARATION_KEYWORD_SET.has(key) ||
      key.startsWith('x-'),
  );
}

/**
 * `schema` with the members of its `allOf` as every reader reads them: a
 * member that is a bare `allOf` spliced open into its own members, at any
 * depth (`splicedAllOfMembers`; workos/oagen#675). JSON Schema applies `{
 * allOf: [{ allOf: [A] }, B] }` as it applies `{ allOf: [A, B] }`, but
 * the readers decide an `allOf` by the members written on it — a `$ref`,
 * an inline object, the one member that types it (`readInlineAllOf`) — so
 * a `$ref` inside a wrapper was no `$ref` to them: `owner: { allOf: [{
 * allOf: [{ $ref: Owner }] }, { $ref: Tag }] }` was read as the reference
 * to `Tag`, `Owner`'s fields lost, and with both members wrapped the
 * schema was `unknown`, where `{ allOf: [{ $ref: Owner }, { $ref: Tag }] }`
 * is the merged `PetOwner { name, label }`. Spliced, the nested spelling
 * is the flat one to every reader, and `oagen diff` between the two
 * reports nothing.
 *
 * A member is a bare `allOf` when what it writes beside its `allOf` can
 * be said of the `allOf` it sits in (`splicesOpen`, the test a
 * conjunction of two declarations opens a wrapper by): limits,
 * documentation and flags (`LIFTED_DECLARATION_KEYWORDS`) and `x-*` keys,
 * which take the wrapper's place as one member that declares no type —
 * `{ description: 'The owner.', allOf: [{ $ref: Owner }] }` beside `{
 * $ref: Tag }` is read as `{ description: 'The owner.' }`, `{ $ref: Owner
 * }` and `{ $ref: Tag }` are, the text the schema's own where it writes
 * none (`allOfWrapperLayer`); a `required`, which the copy carries beside
 * the schema's own; a `title`, a `$comment`, an `xml` and a `nullable`
 * with no `type` beside it, which constrain nothing; and `type: 'object'`
 * when the wrapper's own parts hold a `$ref`, declare properties inline
 * or name a component through a union (`referencesThroughUnion`; #717),
 * since the readers then type the wrapper by its `allOf` and not
 * by its `type` (`splicesIntoAllOf`) — the `null` that `type` rejects
 * apart, which the one reader that asks reads from the members as written
 * (`unsplicedAllOf`; #676). Any other wrapper says more than
 * its members do and stays a member as written: one that writes
 * `properties`, a `oneOf`/`anyOf`, a `discriminator`,
 * `additionalProperties`, an `enum` or a `const`; one typed anything but
 * `object`, or whose `type` admits `null` (`['object', 'null']`, OAS 3.0
 * `nullable: true` beside it), which the readers take the wrapper's word
 * for; and one typed `object` around members that only annotate or limit
 * it, which is the object its `type` says. Such a wrapper around a `$ref`
 * is still one of the objects the `allOf` merges (`composesObjectMember`).
 *
 * A `$ref` member to a schema that says nothing of what an instance is
 * is read as the keywords written in its place, beside a schema that says
 * what one is (`referencesReadInPlace`; workos/oagen#731) — a member
 * (workos/oagen#769), or `schema` itself by a keyword beside its `allOf`
 * (`allOfSaysWhatInstanceIs`; workos/oagen#790) — so `{ allOf: [{ $ref:
 * Owner }, { $ref: Described }] }` over `Described: { description: 'Any
 * owner.' }` is `{ allOf: [{ $ref: Owner }, { description: 'Any owner.' }]
 * }` to every reader, `{ allOf: [{ type: 'string' }, { $ref: Described }]
 * }` and `{ type: 'string', allOf: [{ $ref: Described }] }` are the same
 * two with `{ description: 'Any owner.' }` in the `$ref`'s place, and
 * `oagen diff` between the spellings of each reports nothing either.
 *
 * Returns `schema` itself when nothing splices — no `allOf`, a `$ref`
 * (nothing beside one is read), no member opened or read in place — else a copy that
 * stands for it (`derivedCopy`), made once per schema, so every reader
 * meets one object for it, the members left closed the document's own.
 * The last step of every fold of an inline schema
 * (`foldSiblingProperties`), after a union and the `properties` written
 * beside the `allOf` have joined its members, and read by the readers
 * that are handed a schema as written (`annotatingAllOfMembers`,
 * `annotatedTypingMember`, `allOfReferenceMember`), a component's among
 * them — and by the reader of a composed component's own members
 * (`componentAllOfMembers`, with the `required` the spliced members write,
 * `ownRequired`; workos/oagen#714), so a union inside a bare `allOf` among
 * them is a direct member's, dispatched or flattened as one.
 */
export function spliceNestedAllOf(schema: SchemaObject): SchemaObject {
  if (schema.$ref !== undefined || schema.allOf === undefined) return schema;
  let spliced = splicedSchemas.get(schema);
  if (spliced === undefined) {
    const parts = splicedAllOfMembers(schema.allOf, undefined, schema);
    if (parts.spliced) {
      const required = [...new Set([...(schema.required ?? []), ...parts.required])];
      spliced = derivedCopy({ ...schema, allOf: [...parts.members], ...(required.length > 0 && { required }) }, schema);
      // Splicing a spliced schema changes nothing, and gives the same object.
      splicedSchemas.set(spliced, spliced);
      unsplicedSchemas.set(spliced, schema);
    } else spliced = schema;
    splicedSchemas.set(schema, spliced);
  }
  return spliced;
}

/**
 * `members`, the members of an `allOf`, as every reader reads them
 * (workos/oagen#675), with the `required` the members spliced open write:
 * the reading `spliceNestedAllOf` makes of a schema, for a reader that is
 * handed the members alone (`readInlineAllOf`, `allOfTypesSchema`), so it
 * decides alike whether or not the schema was spliced first.
 *
 * A bare `allOf` among them (`bareAllOfParts`, by `splicesIntoAllOf`) is
 * spliced open into its own members wherever another member declares a
 * type beside it (`declaresType`, which a wrapper does): `allOf: [{
 * allOf: [{ $ref: Owner }] }, { $ref: Tag }]` is `allOf: [{ $ref: Owner
 * }, { $ref: Tag }]`. One member that declares a type is the member the
 * `allOf` is read as (`readInlineAllOf`: `'unwrapped'`), a wrapper
 * included, its own `allOf` read in turn and what it writes its own —
 * `allOf: [{ allOf: [{ $ref: Owner }] }]` and `allOf: [{ description:
 * 'Inner.', allOf: [{ $ref: Owner }] }, { deprecated: true }]` are read
 * as before, the reference to `Owner`, the second deprecated and its
 * member's text the member's own (#399, #555) — and so is the one member
 * that types the `allOf` beside wrappers that only annotate or limit it,
 * which are spliced open around it: `allOf: [{ allOf: [{ $ref: Owner }]
 * }, { allOf: [{ description: 'The owner.' }] }]` is `allOf: [{ allOf: [{
 * $ref: Owner }] }, { description: 'The owner.' }]`. A lone wrapper that
 * says nothing of what an instance is (`saysWhatInstanceIs`) is spliced
 * open the same way where `owner`, the schema the `allOf` is written on,
 * says so by a keyword of its own (`saysBesideAllOf`): the schema is typed
 * by that keyword and the wrapper only annotates or limits it, so `{ type:
 * 'string', allOf: [{ allOf: [{ format: 'date-time' }] }] }` is `{ type:
 * 'string', allOf: [{ format: 'date-time' }] }`, the `string` with that
 * `format` (workos/oagen#790: left as written, the wrapper was the member
 * the `allOf` was read as, which types nothing, so the schema was
 * `unknown`, its own `type` lost, while two such wrappers, or one beside
 * the schema's `properties`, were opened). `members` itself when nothing
 * is spliced open.
 *
 * Before any of that, a `$ref` member to a schema that says nothing of
 * what an instance is (`saysWhatInstanceIs`: `Described: { description:
 * 'Any owner.' }`, `NotNull: { not: { type: 'null' } }`, an alias of one,
 * a wrapper around nothing else) is read as the keywords written in its
 * place (`referencesReadInPlace`; workos/oagen#731) wherever the `allOf`
 * holds a schema that says what one is (`allOfSaysWhatInstanceIs`:
 * another member, a `$ref` to one or one written inline, workos/oagen#769;
 * or `owner`, the schema the `allOf` is written on, by a keyword of its
 * own, workos/oagen#790): `allOf: [{
 * $ref: Owner }, { $ref: Described }]` is `allOf: [{ $ref: Owner }, {
 * description: 'Any owner.' }]`, the member the document's own
 * `Described`, `allOf: [{ type: 'string' }, { $ref: Described }]` is
 * `allOf: [{ type: 'string' }, { description: 'Any owner.' }]`, and so is
 * `allOf: [{ $ref: Described }]` written beside `type: 'string'`
 * (`owner`), and `allOf: [{ $ref: Owner }, { $ref: Limits }]` over
 * `Limits: { description: 'The owner.', allOf: [{ minProperties: 1 }] }`
 * is `allOf: [{ $ref: Owner }, { description: 'The owner.' }, {
 * minProperties: 1 }]`, the wrapper opened as one written there is. So
 * the `$ref` members left are the ones that
 * type the schema, and what such a component writes is the schema's as an
 * inline member's is: its limits conjoin (`extractConstraints`), its
 * `required` list adds to the `$ref` beside it, its `not` vetoes `null`
 * (`allOfVetoesNull`), and its text, link, flags, `default`, examples and
 * `x-*` keys are the wrapper layer's (`annotatingAllOfMembers`), since it
 * names no model that could keep them. A `$ref` inside a bare `allOf` is
 * read the same way, by what the `allOf` being read names as a whole.
 * `componentSchemas` resolves the `$ref`s; a reader handed none reads the
 * document's components. A reader handed the members alone passes no
 * `owner`, and they answer for themselves.
 *
 * Last, a merge that can read no property is no model
 * (`namedSchemasInPlace`; workos/oagen#864). The members are a merge
 * (`readSplicedAllOf`) because two `$ref` members type the `allOf`, or
 * because a member names a component through a union of one `$ref`. No
 * member reaches a property. Then the first `$ref` stands, and each later
 * `$ref` is the schema that it names, written in its place: `allOf: [{
 * $ref: Name }, { $ref: Text }]` over `Text: { type: 'string', minLength:
 * 2 }` is `allOf: [{ $ref: Name }, { type: 'string', minLength: 2 }]`.
 * Each reader reads those members as it reads the same members in a
 * document. So the `allOf` is the reference to `Name`, and the limits of
 * `Text` conjoin with the limits of `Name`. (Each such `allOf` was a model
 * with no fields, and `oagen diff` to the inline spelling exited 2.) The
 * splice runs again on the new members, because a schema put in place can
 * be a bare `allOf`. The step repeats until no member changes. The new
 * members are kept only when they are no merge: an `allOf` that stays a
 * merge keeps the members that it had.
 */
export function splicedAllOfMembers(
  members: readonly SchemaObject[],
  componentSchemas?: Record<string, SchemaObject>,
  owner?: SchemaObject,
): SplicedMembers {
  return withNamedSchemasInPlace(openedAllOfMembers(members, componentSchemas, owner), componentSchemas, owner);
}

/**
 * The last step of `splicedAllOfMembers` (workos/oagen#864): `opened` with
 * the members of a merge that reads no property read with the first `$ref`
 * as written and each later `$ref` as the schema that it names
 * (`namedSchemasInPlace`). The splice runs again on the members of each
 * step, and the step repeats until no member changes. `opened` itself
 * where the step does not apply, and where the members that it gives are
 * a merge still.
 */
function withNamedSchemasInPlace(
  opened: SplicedMembers,
  componentSchemas: Record<string, SchemaObject> | undefined,
  owner: SchemaObject | undefined,
): SplicedMembers {
  let read = opened;
  const standing = new Set<SchemaObject>();
  for (;;) {
    const next = namedSchemasInPlace(read, componentSchemas, owner, standing);
    if (next === undefined) break;
    const again = openedAllOfMembers(next, componentSchemas, owner);
    read = { members: again.members, required: [...new Set([...read.required, ...again.required])], spliced: true };
  }
  if (read === opened) return opened;
  const refs = typingReferences(read.members, componentSchemas, owner);
  return readSplicedAllOf(read, refs, owner, componentSchemas) === 'merged' ? opened : read;
}

/**
 * Whether the last step of `splicedAllOfMembers` changes the members of the
 * `allOf` that `schema` writes: they are a merge that reads no property,
 * and are read with the first `$ref` as written and each later `$ref` as
 * the schema that it names (`withNamedSchemasInPlace`; workos/oagen#864).
 * Asked of a schema as written, before the splice. For a reader that must
 * know where the schema of a later member stands: in the members that the
 * splice gives, and not in the `allOf` of the document.
 */
export function readsNamedSchemasInPlace(
  schema: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): boolean {
  if (!isSchemaObject(schema) || !Array.isArray(schema.allOf)) return false;
  const opened = openedAllOfMembers(schema.allOf, componentSchemas, schema);
  return withNamedSchemasInPlace(opened, componentSchemas, schema) !== opened;
}

/** The members of an `allOf` as every reader reads them (`splicedAllOfMembers`), with the `required` that the opened members write, and whether a member changed. */
interface SplicedMembers {
  members: readonly SchemaObject[];
  required: readonly string[];
  spliced: boolean;
}

/**
 * One step of the last reading that `splicedAllOfMembers` makes
 * (workos/oagen#864): `spliced.members` with the first `$ref` member as
 * written and each later `$ref` member as the schema that it names
 * (`namedSchemaParts`). `undefined` where the members stay as they are.
 *
 * The step applies where all of these hold:
 *
 *   - The members name two components or more, or one component through a
 *     union of one `$ref` (`loneReferenceVariant`).
 *   - No member is an inline object (`type: 'object'`). No member, and no
 *     property of `owner`, reaches a property or itself
 *     (`reachesPropertyOrItself`). A merge that reads a property stays a
 *     merge: two object components, an object component beside a string
 *     component, a union of models beside a string component.
 *   - `owner` writes no `additionalProperties` and no `patternProperties`
 *     beside its `allOf`. A component that writes a map there can be a
 *     model with a catch-all field, which is a field too.
 *   - `owner` writes no `oneOf` and no `anyOf` that types it beside its
 *     `allOf`. Such a union is a member of the `allOf` that the fold makes
 *     (`foldSiblingUnions`), and the step reads the folded members.
 *   - Each `$ref` names a Schema Object that says what an instance is
 *     (`saysWhatInstanceIs`). Two `$ref`s to components that only annotate
 *     stay the model with no fields that they were (#715).
 *   - The readers can read each member, `owner` and each schema put in
 *     place as written (`isReadableSchema`). Before, no reader read a
 *     keyword of a merged component but its `properties`. A component that
 *     writes a keyword as another kind of value (`enum: 5`) stays unread,
 *     and its document parses as it did.
 *   - The members read as `'merged'` (`readSplicedAllOf`).
 *
 * A member that is a union of one `$ref` is read as that `$ref`, as a
 * `$ref` member is (#717). The keywords that the member writes beside the
 * union stay in its place, as one member that declares no type.
 *
 * The schemas stand in the order of the document, each `$ref` before the
 * member after it, because the readers do not agree on which member they
 * keep a keyword from. A field takes its text from the first member that
 * writes one, and a `$ref` to a primitive component takes its `pattern`
 * from the last. So a component that two `$ref`s name stands in the place
 * of each of them, as the same schema written two times does: with `Wrapped:
 * { allOf: [{ $ref: A }, { $ref: Z }] }`, `allOf: [{ $ref: Name }, { $ref:
 * Z }, { $ref: Wrapped }]` is read as `[{ $ref: Name }, Z, A, Z]` and keeps
 * the `pattern` of `Z`, as that list written inline does (Greptile, review
 * of #915: a schema stood one time only, at the place where a round of the
 * step first put it, so the list was `[{ $ref: Name }, Z, A]` and the
 * `pattern` was the one of `A`).
 *
 * `standing` holds each schema that the step put in place for this
 * `allOf`. A schema that stands three times or more is left out between
 * its first place and its last place: JSON Schema applies `{ allOf: [X, Y,
 * X, Y, X] }` as it applies `{ allOf: [X, Y, Y, X] }`, and no reader keeps
 * a keyword from a place in the middle. So the list is as long as the
 * schemas are many, however many `$ref`s name each of them.
 */
function namedSchemasInPlace(
  spliced: SplicedMembers,
  componentSchemas: Record<string, SchemaObject> | undefined,
  owner: SchemaObject | undefined,
  standing: Set<SchemaObject>,
): SchemaObject[] | undefined {
  const { members } = spliced;
  if (!Array.isArray(members)) return undefined;
  // Beside a `$ref` on the schema, nothing of its `allOf` is read (#618).
  if (owner !== undefined && (!isSchemaObject(owner) || owner.$ref !== undefined)) return undefined;
  // A schema that writes a map beside its `allOf` can be a model with a catch-all field.
  if (owner?.additionalProperties !== undefined || owner?.patternProperties !== undefined) return undefined;
  // Most lists end here: fewer than two `$ref` members, and no member that writes a union.
  let references = 0;
  let unions = 0;
  for (const member of members) {
    if (!isSchemaObject(member)) return undefined;
    if (member.$ref !== undefined) references += 1;
    else if (member.oneOf !== undefined || member.anyOf !== undefined) unions += 1;
  }
  if (references < 2 && unions === 0) return undefined;
  const named = members.map((member) => (member.$ref !== undefined ? member : loneReferenceVariant(member)));
  const count = named.filter((reference) => reference !== undefined).length;
  const throughUnion = named.some((reference, index) => reference !== undefined && reference !== members[index]);
  if (count === 0 || (count === 1 && !throughUnion)) return undefined;
  if (members.some((member) => member.type === 'object')) return undefined;
  if (!members.every(readsAsWritten) || (owner !== undefined && !readsAsWritten(owner))) return undefined;
  // A union that types the schema beside its `allOf` is a member of the `allOf`
  // that the fold makes (`foldSiblingUnions`). The members are read there.
  const types = (variants: readonly SchemaObject[] | undefined): boolean =>
    Array.isArray(variants) && unionTypesSchema(variants);
  if (owner !== undefined && (types(owner.oneOf) || types(owner.anyOf))) return undefined;
  if (reachesPropertyOrItself([owner && { properties: owner.properties }, ...members], componentSchemas)) {
    return undefined;
  }
  for (const reference of named) {
    if (reference === undefined) continue;
    if (typeof reference.$ref !== 'string') return undefined;
    const target: unknown = componentSchemaOf(reference.$ref, componentSchemas);
    if (!isSchemaObject(target) || !readsAsWritten(target)) return undefined;
    if (!saysWhatInstanceIs(reference, componentSchemas)) return undefined;
  }
  const refs = typingReferences(members, componentSchemas, owner);
  if (readSplicedAllOf(spliced, refs, owner, componentSchemas) !== 'merged') return undefined;
  const out: SchemaObject[] = [];
  // Where each schema that the step put in place stands in `out`, in order.
  const places = new Map<SchemaObject, number[]>();
  const place = (schema: SchemaObject): void => {
    const held = places.get(schema);
    if (held === undefined) places.set(schema, [out.length]);
    else held.push(out.length);
    out.push(schema);
  };
  let stands = false;
  for (const [index, member] of members.entries()) {
    const reference = named[index];
    if (reference === undefined) {
      if (standing.has(member)) place(member);
      else out.push(member);
      continue;
    }
    if (reference !== member) {
      const keywords = keywordsBesideUnion(member);
      if (keywords !== undefined) out.push(keywords);
    }
    if (!stands) {
      stands = true;
      out.push(reference);
      continue;
    }
    const parts = namedSchemaParts(reference, componentSchemas);
    if (parts === undefined) return undefined;
    for (const part of parts) {
      standing.add(part);
      place(part);
    }
  }
  // A schema that stands three times or more adds nothing between its
  // first place and its last place.
  const between = new Set<number>();
  for (const held of places.values()) for (const at of held.slice(1, -1)) between.add(at);
  return between.size === 0 ? out : out.filter((_, at) => !between.has(at));
}

/**
 * The `$ref` that `member` is a union of: the one variant of its `oneOf`
 * or of its `anyOf`, where that variant is a `$ref` and the member writes
 * nothing else but keywords that a field reads
 * (`LIFTED_DECLARATION_KEYWORDS`), `x-*` keys and annotations that
 * constrain nothing. JSON Schema applies `{ oneOf: [{ $ref: Name }] }` as
 * it applies `{ $ref: Name }`, so such a member names its component as a
 * `$ref` member does (workos/oagen#717). `undefined` for each other
 * member: a `$ref`, a union of two variants or more, a nullable wrapper (a
 * `null` variant, or OAS 3.0 `nullable: true`), and a member that writes
 * the two union keywords, a `type` or a `discriminator`.
 */
function loneReferenceVariant(member: SchemaObject): SchemaObject | undefined {
  if (member.$ref !== undefined) return undefined;
  const axes = (['oneOf', 'anyOf'] as const).filter((key) => member[key] !== undefined);
  const [axis] = axes;
  if (axis === undefined || axes.length !== 1) return undefined;
  const variants: unknown = member[axis];
  if (!Array.isArray(variants) || variants.length !== 1) return undefined;
  const variant: unknown = variants[0];
  if (!isSchemaObject(variant) || variant.$ref === undefined) return undefined;
  const annotates = Object.entries(member).every(
    ([key, value]) =>
      key === axis ||
      value === undefined ||
      LIFTED_DECLARATION_KEYWORD_SET.has(key) ||
      UNCONSTRAINING_KEYWORDS.has(key) ||
      key.startsWith('x-'),
  );
  return annotates ? variant : undefined;
}

/**
 * The keywords that `member`, a union of one `$ref` (`loneReferenceVariant`),
 * writes beside its union for the schema (`declarationKeywords`), as one
 * member that declares no type. `undefined` when it writes none. One
 * object for each member, so each reader gets the same object.
 */
function keywordsBesideUnion(member: SchemaObject): SchemaObject | undefined {
  let keywords = unionKeywords.get(member);
  if (keywords === undefined) {
    const written = declarationKeywords(member);
    keywords = Object.keys(written).length > 0 ? written : null;
    unionKeywords.set(member, keywords);
  }
  return keywords ?? undefined;
}

/** The keywords that each union of one `$ref` read so far writes beside its union (`keywordsBesideUnion`): `null` for a member that writes none. Forgotten with the spliced schemas (`resetSplicedSchemas`). */
let unionKeywords = new WeakMap<SchemaObject, SchemaObject | null>();

/**
 * The parts that stand in the place of `reference`, a `$ref` member that a
 * merge with no property reads as the schema that it names
 * (`namedSchemasInPlace`): the keywords that the member writes beside its
 * `$ref`, as one member that declares no type, then the schema, an alias
 * followed to the schema that it names (`partsInPlace`, the reading of
 * #731). `undefined` where a part is no Schema Object or is a schema that
 * the readers cannot read as written (`isReadableSchema`): that `$ref`
 * stays the `$ref`. One list for each member of the document, so each
 * reader gets the same objects.
 */
function namedSchemaParts(
  reference: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): readonly SchemaObject[] | undefined {
  const kept = componentSchemas === undefined || componentSchemas === documentComponentSchemas();
  const settled = kept ? partsOfNamedSchemas.get(reference) : undefined;
  if (settled !== undefined) return settled ?? undefined;
  const written = partsInPlace(reference, componentSchemas);
  const parts = written?.every((part) => isSchemaObject(part) && readsAsWritten(part)) ? written : undefined;
  if (kept) partsOfNamedSchemas.set(reference, parts ?? null);
  return parts;
}

/** The parts of each `$ref` member read so far as the schema that it names (`namedSchemaParts`): `null` for a member that stays the `$ref`. The answer follows a `$ref` to the document's components, so it is forgotten with the spliced schemas (`resetSplicedSchemas`). */
let partsOfNamedSchemas = new WeakMap<SchemaObject, readonly SchemaObject[] | null>();

/**
 * Whether a merge can read a property through one of `schemas`, or one of
 * them reaches itself. A schema reaches a property when it, the schema
 * that its `$ref` names, a member of its `allOf` or a variant of its
 * `oneOf` or `anyOf` writes `properties` with one property or more, at any
 * depth. A schema reaches itself when that walk comes back to a schema on
 * its own path.
 *
 * The test is wider than the merge (`mergeAllOfMembers` reads no variant
 * that a component dispatches, and no property that is `false`). Where it
 * is true, the `allOf` stays the merge that it was (`namedSchemasInPlace`).
 * Each schema is read one time, so the walk is as long as the schemas are
 * many. A value that is no Schema Object reaches nothing.
 */
function reachesPropertyOrItself(
  schemas: readonly unknown[],
  componentSchemas: Record<string, SchemaObject> | undefined,
): boolean {
  const read = new Set<SchemaObject>();
  const path = new Set<SchemaObject>();
  const reaches = (schema: unknown): boolean => {
    if (!isSchemaObject(schema)) return false;
    if (path.has(schema)) return true;
    if (read.has(schema)) return false;
    read.add(schema);
    path.add(schema);
    let found: boolean;
    if (schema.$ref !== undefined) {
      found = typeof schema.$ref === 'string' && reaches(componentSchemaOf(schema.$ref, componentSchemas));
    } else if (isSchemaObject(schema.properties) && Object.keys(schema.properties).length > 0) {
      found = true;
    } else {
      const lists: unknown[] = [schema.allOf, schema.oneOf, schema.anyOf];
      found = lists.some((list) => Array.isArray(list) && list.some(reaches));
    }
    path.delete(schema);
    return found;
  };
  return schemas.some(reaches);
}

/**
 * `splicedAllOfMembers` without its last step: each `$ref` to a schema
 * that says nothing of what an instance is read in its place (#731), and
 * each bare `allOf` spliced open (#675). The step for a merge that reads
 * no property runs this reading again on the members that it makes
 * (`namedSchemasInPlace`; workos/oagen#864).
 */
function openedAllOfMembers(
  members: readonly SchemaObject[],
  componentSchemas?: Record<string, SchemaObject>,
  owner?: SchemaObject,
): SplicedMembers {
  // First, where the `allOf` holds a schema that says what an instance
  // is — a member, however it is written (#769), or the schema that owns
  // it (#790) — each `$ref` to a schema that says nothing of it is the
  // keywords written in its place (`referencesReadInPlace`; #731), so
  // every test below, and every reader after it, asks them what it asks a
  // member written inline. Where nothing says so the `$ref`s stay as
  // written: the first is the reference the `allOf` is read as, as before.
  const written = members;
  const inPlace = allOfSaysWhatInstanceIs(written, componentSchemas, owner);
  if (inPlace) members = referencesReadInPlace(written, componentSchemas);
  const asWritten = { members, required: [], spliced: members !== written };
  if (!members.some((member) => member.allOf !== undefined)) return asWritten;
  // A lone member that declares a type — a wrapper declares one
  // (`declaresType`) — is the member the `allOf` is read as, as written:
  // unless it says nothing of what an instance is and the schema that owns
  // the `allOf` does (#790). Then the schema is typed by its own keywords
  // and the wrapper only annotates it, as it does beside a member that
  // types the `allOf`, and is spliced open below as it is there.
  const declaring = members.filter(declaresType);
  const annotates = (member: SchemaObject): boolean => !saysWhatInstanceIs(member, componentSchemas);
  if (declaring.length < 2 && !(inPlace && saysBesideAllOf(owner) && declaring.every(annotates))) return asWritten;
  const read = members.map((member) => bareAllOfParts([member], splicesIntoAllOf, componentSchemas, inPlace));
  const typing = read.filter((parts) => parts.members.some(declaresType));
  const out: SchemaObject[] = [];
  const required: string[] = [];
  let spliced = false;
  read.forEach((parts, index) => {
    // So is the one member that types the `allOf` beside wrappers that
    // only annotate or limit it.
    if (!parts.spliced || (typing.length === 1 && parts === typing[0])) {
      out.push(members[index]!);
      return;
    }
    spliced = true;
    out.push(...parts.members);
    for (const name of parts.required) if (!required.includes(name)) required.push(name);
  });
  return spliced ? { members: out, required, spliced } : asWritten;
}

/**
 * The `$ref` member an `allOf` read as a plain reference names
 * (`readInlineAllOf`: `'reference'`): the first among its members, each
 * bare `allOf` spliced open (`spliceNestedAllOf`), so `{ allOf: [{ allOf:
 * [{ $ref: Owner }] }, { description }] }` names `Owner` as `{ allOf: [{
 * $ref: Owner }, { description }] }` does — the first that types the
 * schema: a `$ref` to a schema that says nothing of what an instance is,
 * written before one to a schema that says so, is no member of the
 * spliced `allOf` but the keywords in its place (#731), so `{ allOf: [{
 * $ref: Described }, { $ref: Owner }] }` names `Owner` too, and a `$ref`
 * to a component a later `$ref`'s component extends adds nothing beside
 * it (`typingReferences`; #733), so `{ allOf: [{ $ref: Tag }, { $ref:
 * TagOutput }] }` over `TagOutput: { allOf: [{ $ref: Tag }, …] }` names
 * `TagOutput`. A component's own schema names its first `$ref` member, as
 * it did. `undefined` for a schema whose `allOf` holds none. Read by the
 * document's components, as `readInlineAllOf` reads where it is handed no
 * map: a walker that is handed one asks `readAllOfReference`, which names
 * the member by the map it read the `allOf` by.
 */
export function allOfReferenceMember(schema: SchemaObject): SchemaObject | undefined {
  return typingReferences(spliceNestedAllOf(schema).allOf ?? [], undefined, schema)[0];
}

/** The schema each schema with an `allOf` splices to (`spliceNestedAllOf`): itself when no member is spliced open. Keyed by the schema, which the document owns; forgotten per document (`resetSplicedSchemas`), where the folded schemas are. */
let splicedSchemas = new WeakMap<SchemaObject, SchemaObject>();

/** Forget every spliced schema: a document's components are being set (`extractSchemas`) or released (`clearSchemaNameTransform`). */
export function resetSplicedSchemas(): void {
  splicedSchemas = new WeakMap();
  unsplicedSchemas = new WeakMap();
  instanceVerdicts = new WeakMap();
  readableSchemas = new WeakMap();
  referencesInPlace = new WeakMap();
  unionKeywords = new WeakMap();
  partsOfNamedSchemas = new WeakMap();
  componentChains = new WeakMap();
  typingReferenceLists = new WeakMap();
  admittedNames = new WeakMap();
}

/** The schema each spliced copy was made from (`spliceNestedAllOf`), its `allOf` as it stood before any member was opened. Forgotten with the copies (`resetSplicedSchemas`). */
let unsplicedSchemas = new WeakMap<SchemaObject, SchemaObject>();

/**
 * `schema` with the members of its `allOf` as they stood before a bare
 * `allOf` among them was spliced open (`spliceNestedAllOf`): the schema a
 * spliced copy was made from, else `schema` itself. For the one reader
 * that asks a wrapper what its members cannot say for it — whether the
 * schema admits `null` (`allOfAdmitsNull`; #676): a wrapper typed `object`
 * rejects `null` whatever its members admit, and the splice, which opens
 * it around a `$ref` since no other reader asks its `type`
 * (`splicesIntoAllOf`), leaves no trace of that `type`.
 */
export function unsplicedAllOf(schema: SchemaObject): SchemaObject {
  return unsplicedSchemas.get(schema) ?? schema;
}

/**
 * Whether a bare `allOf` (`splicesOpen`) written as a member of an
 * `allOf` may be spliced open into `parts`, the members its own `allOf`
 * reads as (`splicedAllOfMembers`): so unless its `type` says something
 * they do not. A conjunction writes its own `type` from every declaration
 * at any depth (`conjunctionType`, `schemaAdmitsNull`), so it opens
 * a wrapper whatever `type` naming `object` it writes; an `allOf` written
 * in the document has no `type` of its own to settle, so a wrapper keeps
 * its `type` — and stays a member as written — where the readers read
 * it: a list naming another type or `null`, OAS 3.0 `nullable: true`
 * beside it (`{ allOf: [{ type: ['object', 'null'], allOf: [{ $ref: Owner
 * }] }] }` is `nullable<Owner>`, the wrapper's word for it), or `object`
 * around parts none of which is a `$ref`, declares properties inline or
 * names a component through a union of its own (`referencesThroughUnion`)
 * (`{ type: 'object', allOf: [{ minProperties: 1 }] }` is the map its
 * `type` says). Around a `$ref` or properties the readers type the
 * wrapper by its `allOf` (`allOfTypesSchema`) and its `type: 'object'`
 * adds nothing but the rejection of `null`, which is read from the
 * members as written (`unsplicedAllOf`; #676) — and around a union that
 * names a component they do the same, the union of one `$ref` weighed as
 * the `$ref` is (#717: `{ type: 'object', description: 'The pet.', allOf:
 * [{ oneOf: [{ $ref: Pet }] }] }` beside `{ $ref: Owner }` stayed closed,
 * its text its own, where the same wrapper around `{ $ref: Pet }` opened
 * and documented the merged model).
 */
function splicesIntoAllOf(wrapper: SchemaObject, parts: readonly SchemaObject[]): boolean {
  const { type } = wrapper;
  if (type === undefined) return true;
  const object = type === 'object' || (Array.isArray(type) && type.length === 1 && type[0] === 'object');
  if (!object || wrapper.nullable === true) return false;
  return parts.some(
    (part) => part.$ref !== undefined || declaresInlineProperties(part) || referencesThroughUnion(part),
  );
}

/**
 * Whether a typing declaration describes an object whose properties an
 * `allOf` merge reads, in either of its two spellings: an inline object
 * (`isInlineObjectSchema`) or a `$ref`/`allOf` that composes one
 * (`composesObject`). Two such declarations of one property conjoin as the
 * `allOf` of both (`conjoinTypedDeclarations`), whichever spelling each
 * uses (workos/oagen#571: only an inline object beside a composing one
 * was conjoined, so a `$ref` beside an inline `allOf`, or two `$ref`s,
 * kept the first). Asked of the schema as handed in: a declaration under a
 * nullable `oneOf`/`anyOf` wrapper is asked through its wrapper by the
 * caller (`openedNullableUnion`; workos/oagen#743), and a union of
 * several variants describes no object here. `throughWrappers` is
 * `contributesProperties`'s: `false` asks as the step asked before a
 * `$ref`'s chain was followed through a nullable wrapper
 * (workos/oagen#768).
 */
function describesObject(schema: SchemaObject, throughWrappers = true): boolean {
  return isInlineObjectSchema(schema) || composesObject(schema, throughWrappers);
}

/**
 * Whether a typing declaration that is no inline object — a `$ref`, or an
 * `allOf` — is an object whose properties an `allOf` merge reads
 * (`contributesProperties`): a `$ref` to a component that declares
 * properties, its own or its `allOf` chain's, or an `allOf` that reaches
 * one — a component that is a nullable `oneOf`/`anyOf` wrapper around one
 * among them, in either spelling of its `null`: `{ $ref: NullableTagOutput
 * }` over `NullableTagOutput: { anyOf: [{ $ref: TagOutput }, { type:
 * 'null' }] }` is the object `TagOutput` describes, as it is over the
 * type-list spelling of the same component (workos/oagen#768). A `$ref` to
 * an array, a primitive, an enum, a union of several variants or a
 * nullable wrapper around one of these, or one no component answers, is
 * not, so no object declaration beside it turns it into an object merge
 * (`combineDeclarations`).
 */
function composesObject(schema: SchemaObject, throughWrappers = true): boolean {
  return (
    (schema.$ref !== undefined || schema.allOf !== undefined) &&
    contributesProperties(schema, undefined, throughWrappers)
  );
}

/**
 * The array a declaration names, for the reader that conjoins two arrays
 * declared for one property (`conjoinTypedDeclarations`): the array the
 * schema its `$ref` leads to is (`namedArraySchemaOf`), `undefined` for a
 * declaration that names none. Such a pair kept the first before
 * (workos/oagen#768), nothing in the second read to conjoin it, so the
 * `$ref` is followed only where a reader can read both declarations at
 * every depth (`isReadableSchema`), `other` being the declaration it would
 * be conjoined with, as a nullable wrapper is opened only for such a pair
 * (`openedNullableUnion`); else the pair keeps the first, as it did.
 *
 * The array is the one the component declares, with its own keywords, as
 * the same array written in the `$ref`'s place: `{ $ref: TagOutputList }`
 * over `TagOutputList: { type: 'array', items: { $ref: TagOutput },
 * minItems: 2, description: 'The list.' }` brings the items, the limit and
 * the text. What the declaration writes beside its `$ref` — the keywords a
 * field reads from there (`declarationKeywords`: `{ $ref: TagOutputList,
 * description: 'Every tag.', maxItems: 9 }`) — is the declaration's own,
 * and is laid over the component's, as the field of the `$ref` declared
 * alone reads it.
 *
 * The conjunction of two arrays goes down into their items, so the array
 * a `$ref` names is one that ends: an array that comes back to itself
 * under its own items names none (`namedArraySchemaOf`), and its pair
 * keeps the first as it did, whatever the other declaration is.
 */
function namedArrayOf(declaration: SchemaObject, other: SchemaObject): SchemaObject | undefined {
  if (!isReadableSchema(declaration) || !isReadableSchema(other)) return undefined;
  const named = namedArraySchemaOf(declaration);
  if (named === undefined || declaration.$ref === undefined) return named;
  const beside = declarationKeywords(declaration);
  // The copy stands for the array it was spread from (`derivedCopy`), so two
  // declarations that name one array are still told to (`sourceDeclaration`).
  return Object.keys(beside).length === 0 ? named : derivedCopy({ ...named, ...beside }, named);
}

/**
 * Whether two declarations are each a `$ref` to the same component — the
 * one object, by identity (`componentSchemaOf`), whatever each `$ref` is
 * spelled — so conjoining them would read that component twice
 * (`conjoinTypedDeclarations`). `componentSchemas` resolves the `$ref`s;
 * without it they are the document's.
 */
function namesOneComponent(
  first: SchemaObject,
  second: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): boolean {
  if (first.$ref === undefined || second.$ref === undefined) return false;
  const target = componentSchemaOf(first.$ref, componentSchemas);
  return target !== undefined && target === componentSchemaOf(second.$ref, componentSchemas);
}

/**
 * Whether the component the `$ref` `narrow` names extends the one the
 * `$ref` `wide` names: another component, which it reaches through its own
 * chain (`composedOf`) — its `$ref`, for an alias, the members of its
 * `allOf`, and the one variant of a nullable `oneOf`/`anyOf` wrapper, each
 * followed the same way at any depth — so that every instance of the
 * first is, `null` apart, an instance of the second, and the second adds
 * nothing to a conjunction that holds the first. With `Tag { label?, color
 * }` and `TagOutput: { allOf: [{ $ref: Tag }, { required: ['label'] }] }`,
 * `{ $ref: TagOutput }` extends `{ $ref: Tag }`: JSON Schema applies every
 * member of an `allOf`, so a `TagOutput` is a `Tag` whatever else
 * `TagOutput` says, and so is `TagFinal: { allOf: [{ $ref: TagOutput }, …]
 * }`, an alias `TagAlias: { $ref: TagOutput }`, and a component that names
 * `Tag` inside a member that is an `allOf` of its own (workos/oagen#733:
 * no reader asked, so a property a base declares `{ $ref: Tag }` and a
 * member redeclares `{ $ref: TagOutput }` was the `allOf` of both, and
 * that `allOf`, like one written by hand, a merge of two `$ref`s — a new
 * model with `TagOutput`'s fields under the field's own name, one copy
 * for every model that narrows the property so).
 *
 * A `$ref`, an `allOf` and a nullable `oneOf`/`anyOf` wrapper are
 * followed, and nothing else. A wrapper is a union that leaves one variant
 * once its `null` variants are set aside, as a declaration written in
 * place is opened (`nullableWrapperVariant`): it is that variant, `null`
 * apart, as the merge reads it (`mergeAllOfMembers`: in the member's own
 * capacity) and as a nullable `type` beside an `allOf` is what the `allOf`
 * describes — so `MaybeTagOutput: { anyOf: [{ $ref: TagOutput }, { type:
 * 'null' }] }` extends `Tag` as `MaybeTagOutput: { type: ['object',
 * 'null'], allOf: [{ $ref: TagOutput }] }` does, and so does `Maybe: {
 * allOf: [{ anyOf: [{ $ref: Tag }, { type: 'null' }] }, { required:
 * ['label'] }] }`, which writes the wrapper as a member (workos/oagen#768:
 * no union was followed, so `{ allOf: [{ $ref: Tag }, { $ref:
 * MaybeTagOutput }] }` was a copy of `TagOutput` for the one spelling of
 * the component and the reference for the other, and so was the `allOf`
 * a property redeclared as the `$ref` conjoins into). A component that
 * names another under any other `oneOf` or `anyOf` — of several variants,
 * or of one with no `null` — or under a `not`, a property, `items` or a
 * map's values is not every time an instance of it, or is read by the
 * model readers as something else (the fields of a union of one variant
 * are branch-only, optional whatever the component requires), and does
 * not extend it. Neither do two components that each reach the other (`A: {
 * allOf: [{ $ref: B }, …] }` beside `B: { allOf: [{ $ref: A }, …] }`):
 * neither is the narrower, and both stand. A `$ref` no schema answers
 * extends nothing and is extended by nothing, and so is one to a value
 * that is no Schema Object (`isSchemaObject`).
 *
 * The wider component may be reached under another name. A component that
 * is a `$ref`, or an `allOf` of one `$ref` member, beside nothing but
 * documentation (`namedComponent`) adds no constraint of its own: `TagAlias:
 * { $ref: Tag }` accepts exactly what `Tag` accepts, so every `TagOutput`
 * is a `TagAlias` too, and `{ $ref: TagOutput }` extends `{ $ref: TagAlias
 * }` as it extends `{ $ref: Tag }` — through a chain of such names
 * (`TagAliasAlias: { $ref: TagAlias }`), and for the narrower under a name
 * of its own (`OutputAlias: { $ref: TagOutput }` extends `TagAlias`). The
 * wider is read through its names to a component the narrower's chain
 * reaches; a name that says anything of its own — a limit, a `required`
 * list, a `type`, `nullable`, a second member — is a component like any
 * other, reached only by a chain that names it. Two names for one
 * component with neither naming the other (`TagAlias` beside `OtherAlias:
 * { $ref: Tag }`) are the same instances under two models: neither is the
 * narrower, neither extends the other, and both stand, as two components
 * that reach each other do.
 *
 * Asked of objects alone, the components a merge reads properties from:
 * the wider one declares properties, its own or its chain's, as
 * `contributesProperties` reads them (so the narrower does), and nothing
 * the narrower is made of says an instance is anything else — an `enum`,
 * or a `type` naming another type than `object` and `null`. Two `$ref`s
 * to components that declare no properties (arrays, enums, primitives,
 * maps, schemas of nothing but annotations), and one to a component that
 * writes an `enum` or `type: 'string'` beside an `allOf` that names an
 * object, are not read here. (Two `$ref`s to components that bring no
 * property to a merge are read as the first of them, by another rule:
 * `namedSchemasInPlace`; workos/oagen#864.)
 *
 * Nothing is asked of `null` here. JSON Schema never admits a `null`
 * through an `allOf` that a member rejects, but the parser reads a
 * nullable `type` written beside an `allOf` as the nullable wrapper around
 * what the `allOf` describes, so `Loose: { type: ['object', 'null'],
 * allOf: [{ $ref: Tag }] }` admits `null` to it where `Tag` admits none,
 * as `Loose: { anyOf: [{ $ref: Tag }, { type: 'null' }] }` does.
 * Whether a conjunction that holds both admits `null` is therefore still
 * settled by both: every member of an `allOf` votes, the `$ref` that adds
 * nothing among them (`allOfVetoesNull`).
 *
 * The one test of "this component already is that one", asked of the
 * `$ref` members of an inline `allOf` (`typingReferences`, for
 * `readInlineAllOf` and `allOfReferenceMember`, and through them every
 * reader of one) — one written by hand, and the one two declarations of a
 * property conjoin into, whose members are the parts of both
 * (`conjoinTypedDeclarations`). `componentSchemas` resolves the `$ref`s;
 * without it they are the document's (`componentSchemaOf`).
 */
export function extendsComponent(
  narrow: SchemaObject,
  wide: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): boolean {
  if (!isSchemaObject(narrow) || !isSchemaObject(wide)) return false;
  if (narrow.$ref === undefined || wide.$ref === undefined) return false;
  const from: unknown = componentSchemaOf(narrow.$ref, componentSchemas);
  const to: unknown = componentSchemaOf(wide.$ref, componentSchemas);
  if (!isSchemaObject(from) || !isSchemaObject(to) || from === to) return false;
  const reached = composedOf(to, componentSchemas);
  if (!reached.declaresProperties || reached.schemas.has(from)) return false;
  const made = composedOf(from, componentSchemas);
  if (made.namesOtherType) return false;
  if (made.schemas.has(to)) return true;
  // The wider is another name for a component the narrower reaches, and the
  // narrower no other name for one the wider reaches: two names for one
  // component are told apart by neither.
  const names = (chain: ComponentChain, of: ComponentChain): boolean =>
    chain.names.some((named) => of.schemas.has(named));
  return names(reached, made) && !names(made, reached);
}

/**
 * What a component is made of (`composedOf`): every schema its chain
 * holds, the component among them; whether any of them declares
 * properties; and whether any says the instance is something other than
 * an object — an `enum`, or a `type` naming anything but `object` and
 * `null`.
 */
interface ComponentChain {
  schemas: ReadonlySet<SchemaObject>;
  declaresProperties: boolean;
  namesOtherType: boolean;
  /** The components the component is another name for (`namedComponent`), nearest first: what an alias names, and what that names in turn. */
  names: readonly SchemaObject[];
}

/**
 * The schemas `component` is made of through its own chain, itself among
 * them: the schema its `$ref` names, for an alias (nothing written beside
 * a `$ref` is read; #618), else the members of its `allOf` and the one
 * variant of a nullable `oneOf`/`anyOf` wrapper it is
 * (`nullableWrapperVariant`; workos/oagen#768), and what each of those is
 * made of in turn — a `$ref` member's component, the members of an inline
 * member's own `allOf`, the variant a member that is a wrapper wraps.
 * Every instance of the component is, `null` apart, an instance of each,
 * as JSON Schema applies them all (`extendsComponent`).
 * With them, whether any declares properties, the reading
 * `contributesProperties` makes of the same chain, and whether any says
 * an instance is something other than an object (`namesObjectAlone`).
 *
 * Each schema is read once per walk, which ends a component that names
 * itself, through a hop or outright, and reads a component many members
 * name — a diamond, or `A1: { allOf: [{ $ref: A0 }, { $ref: A0 }] }` with
 * `A2` the same over `A1`, and so on — once however many paths lead to it.
 * The walk keeps its own list of what is left to read, so a chain is as
 * deep as the document makes it. A value that is no Schema Object
 * (`isSchemaObject`) — a JSON Schema boolean among the members, an `allOf`
 * that holds no list, a `$ref` no schema answers — is made of nothing.
 * The answer is kept per component for the document's own components
 * (`componentChains`), and read anew where the caller resolves against a
 * map of its own.
 */
function composedOf(
  component: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): ComponentChain {
  const kept = componentSchemas === undefined || componentSchemas === documentComponentSchemas();
  const settled = kept ? componentChains.get(component) : undefined;
  if (settled !== undefined) return settled;
  const schemas = new Set<SchemaObject>();
  let declaresProperties = false;
  let namesOtherType = false;
  const unread: unknown[] = [component];
  while (unread.length > 0) {
    const schema = unread.pop();
    if (!isSchemaObject(schema) || schemas.has(schema)) continue;
    schemas.add(schema);
    if (schema.$ref !== undefined) {
      unread.push(componentSchemaOf(schema.$ref, componentSchemas));
      continue;
    }
    if (isSchemaObject(schema.properties) && Object.keys(schema.properties).length > 0) declaresProperties = true;
    if (schema.enum !== undefined || !namesObjectAlone(schema.type)) namesOtherType = true;
    if (Array.isArray(schema.allOf)) for (const member of schema.allOf) unread.push(member);
    unread.push(nullableWrapperVariant(schema));
  }
  // What the component is another name for, each once: a name that comes
  // back to one already read names nothing more.
  const names = new Set<SchemaObject>();
  let named = namedComponent(component, componentSchemas);
  while (named !== undefined && named !== component && !names.has(named)) {
    names.add(named);
    named = namedComponent(named, componentSchemas);
  }
  const chain: ComponentChain = { schemas, declaresProperties, namesOtherType, names: [...names] };
  if (kept) componentChains.set(component, chain);
  return chain;
}

/**
 * The component `schema` is only another name for, or `undefined`: the one
 * its `$ref` names, when `schema` is a `$ref` or an `allOf` of exactly one
 * `$ref` member, and nothing written beside the `$ref` or beside the
 * `allOf` does more than document it (`documentsSchema`). Such a schema
 * adds no constraint of its own, so it accepts exactly the instances the
 * component it names accepts: `TagAlias: { $ref: Tag }`, `{ description:
 * 'A tag.', $ref: Tag }`, `{ allOf: [{ $ref: Tag }] }` and `{ title: 'Tag',
 * allOf: [{ $ref: Tag }], deprecated: true }` are each another name for
 * `Tag`. Anything else beside the `$ref` makes the schema say something
 * of its own, read by the parser or not, and it is no mere name: a limit
 * (`{ $ref: Tag, minProperties: 1 }`), a `required` list, a `type`,
 * `nullable`, `properties`, a `not`, an `enum` or a `const`, a union, or a
 * second member of the `allOf` (`{ allOf: [{ $ref: Tag }, { description
 * }] }`). The document's version is not asked: what is written beside a
 * `$ref` is weighed alike in OAS 3.0 and 3.1, as the readers read a limit
 * written there in both. `undefined` too where the `$ref` names no Schema
 * Object.
 */
function namedComponent(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): SchemaObject | undefined {
  const documented = (written: SchemaObject, typing: string): boolean =>
    Object.entries(written).every(([key, value]) => key === typing || value === undefined || documentsSchema(key));
  let reference: unknown = schema;
  if (schema.$ref === undefined) {
    const members: unknown = schema.allOf;
    if (!Array.isArray(members) || members.length !== 1 || !documented(schema, 'allOf')) return undefined;
    [reference] = members;
  }
  if (!isSchemaObject(reference) || reference.$ref === undefined || !documented(reference, '$ref')) return undefined;
  const named: unknown = componentSchemaOf(reference.$ref, componentSchemas);
  return isSchemaObject(named) ? named : undefined;
}

/** Whether a `type` names no type but `object`, `null` beside it or not, or is not written: what an object's schema, and every member of its `allOf`, may say of type (`composedOf`). */
function namesObjectAlone(type: unknown): boolean {
  if (type === undefined) return true;
  return (Array.isArray(type) ? type : [type]).every((name) => name === 'object' || name === 'null');
}

/** What each component read so far is made of (`composedOf`), by the component, which the document owns. The answer follows a `$ref` to the document's components, so it is forgotten with the spliced schemas (`resetSplicedSchemas`). */
let componentChains = new WeakMap<SchemaObject, ComponentChain>();

/**
 * The `$ref` members of an `allOf` that type it, in document order: every
 * `$ref` among `members` — the members as every reader reads them
 * (`splicedAllOfMembers`), so one to a schema that says nothing of what an
 * instance is, beside a schema that does, is already the
 * keywords in its place and none of these (#731) — less each one that adds
 * nothing beside another (workos/oagen#733): a `$ref` to a component an
 * earlier `$ref` names too (`namesOneObject`), and a `$ref` to a component
 * another `$ref`'s component extends (`extendsComponent`), whichever comes
 * first. JSON Schema applies `{ allOf: [{ $ref: Tag }, { $ref: TagOutput
 * }] }` over `TagOutput: { allOf: [{ $ref: Tag }, { required: ['label'] }]
 * }` as it applies `{ allOf: [{ $ref: TagOutput }] }`, every `TagOutput`
 * being a `Tag`, and `{ allOf: [{ $ref: Tag }, { $ref: Tag }] }` as it
 * applies `{ allOf: [{ $ref: Tag }] }`; so only `{ $ref: TagOutput }`, or
 * the first `{ $ref: Tag }`, types the `allOf`, in either member order and
 * with any number of such `$ref`s (`[{ $ref: Tag }, { $ref: TagOutput }, {
 * $ref: TagFinal }]` over a chain of three is typed by `{ $ref: TagFinal
 * }`). The readers decided an `allOf` by the `$ref`s written on it, two
 * being a merge whatever they named, so each of these was a new model
 * with the narrower component's fields under the name of the place it
 * was written at — `PetOutputTag`, a copy of `TagOutput` — where the
 * `$ref` that stands, written alone, is the reference to the component.
 * Two `$ref`s neither of whose components extends the other both type
 * the `allOf`, as before, and so do two whose components each reach the
 * other, and two names for one component neither of which names the
 * other (`TagAlias: { $ref: Tag }` beside `OtherAlias: { $ref: Tag }`):
 * the same instances under two models, with no narrower one to stand for
 * both.
 *
 * The one reading of "the `$ref`s that type an `allOf`", for the reader
 * that counts them (`readInlineAllOf`: one is the reference, two a merge;
 * two that bring no property to a merge are one before they come here,
 * `namedSchemasInPlace`, workos/oagen#864)
 * and the one that picks the reference (`allOfReferenceMember`), so an
 * `allOf` is read as a reference exactly where its reference is picked.
 * The members themselves stay as written: a `$ref` left out here is still
 * a member of the `allOf` to the readers of one that is a merge for
 * another member's sake (`mergeAllOfMembers`: an inline object member, a
 * `required` list that adds, a third `$ref` neither extends), of its
 * limits (`extractConstraints`, which reads what is written beside a
 * `$ref` member) and of its `null` (`nullVote`; `allOfVetoesNull`).
 *
 * `written` is the schema the `allOf` is written on. A component's own
 * `allOf` (`isComponentSchema`) is read as it was, every `$ref` member
 * among these: it is what composes the component's model, which is a
 * model of its own whatever its members name — no copy of another — and
 * names each `$ref` member among its `bases` (`componentAllOfMembers`).
 * Empty for an `allOf` that holds no list.
 */
export function typingReferences(
  members: readonly SchemaObject[],
  componentSchemas?: Record<string, SchemaObject>,
  written?: SchemaObject,
): readonly SchemaObject[] {
  if (!Array.isArray(members)) return [];
  const refs = members.filter((member) => isSchemaObject(member) && member.$ref !== undefined);
  if (refs.length < 2 || isComponentSchema(written, componentSchemas)) return refs;
  const kept = componentSchemas === undefined || componentSchemas === documentComponentSchemas();
  const settled = kept ? typingReferenceLists.get(members) : undefined;
  if (settled !== undefined) return settled;
  const addsNothing = (reference: SchemaObject, index: number): boolean =>
    refs.some((other, at) => {
      if (at === index) return false;
      if (extendsComponent(other, reference, componentSchemas)) return true;
      return at < index && namesOneObject(other, reference, componentSchemas);
    });
  const typing = refs.filter((reference, index) => !addsNothing(reference, index));
  if (kept) typingReferenceLists.set(members, typing);
  return typing;
}

/**
 * Whether `schema` is a component's own schema: the entry a
 * `components/schemas` map holds, or a copy a reader made of it
 * (`sourceDeclaration`: its nullable wrapper stripped, its sibling
 * properties folded in, its bare `allOf`s spliced open). Its `allOf` is
 * what composes the component's model, never a schema typed where it is
 * written, and is read as it was (`typingReferences`). `componentSchemas`
 * is the map; without it, the document's (`documentComponentSchemas`).
 */
function isComponentSchema(
  schema: SchemaObject | undefined,
  componentSchemas: Record<string, SchemaObject> | undefined,
): boolean {
  const schemas = componentSchemas ?? documentComponentSchemas();
  if (schema === undefined || schemas === undefined) return false;
  let own = componentSchemaSets.get(schemas);
  if (own === undefined) {
    own = new WeakSet();
    for (const component of Object.values(schemas)) if (isSchemaObject(component)) own.add(component);
    componentSchemaSets.set(schemas, own);
  }
  return own.has(sourceDeclaration(schema));
}

/** The schemas each `components/schemas` map holds (`isComponentSchema`), by the map, so asking whether a schema is a component's own is one lookup however many components the document has. */
const componentSchemaSets = new WeakMap<Record<string, SchemaObject>, WeakSet<SchemaObject>>();

/** The `$ref`s that type each list of members read so far (`typingReferences`), by the list — the document's own `allOf`, or the one a schema splices to (`spliceNestedAllOf`), which every reader of that schema is handed — so the many readers of one `allOf` weigh its `$ref`s against each other once. The answer follows a `$ref` to the document's components, so it is forgotten with the spliced schemas (`resetSplicedSchemas`). */
let typingReferenceLists = new WeakMap<readonly SchemaObject[], readonly SchemaObject[]>();

/** Whether two `$ref`s name one component (`namesOneComponent`) that is an object as `extendsComponent` asks it of one — it declares properties, its own or its chain's, and nothing it is made of says an instance is anything else (`composedOf`): the second then adds nothing to an `allOf` that holds the first (`typingReferences`). */
function namesOneObject(
  first: SchemaObject,
  second: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): boolean {
  if (!isSchemaObject(first) || !isSchemaObject(second)) return false;
  if (!namesOneComponent(first, second, componentSchemas)) return false;
  const component: unknown = componentSchemaOf(first.$ref!, componentSchemas);
  if (!isSchemaObject(component)) return false;
  const made = composedOf(component, componentSchemas);
  return made.declaresProperties && !made.namesOtherType;
}

/**
 * What a declaration says of its property beside the type: the keywords a
 * field reads from its own schema (`LIFTED_DECLARATION_KEYWORDS`) and its
 * extensions, which an `allOf` conjoining it with another declaration
 * carries for the field it types (`combineDeclarations`), as a variant's
 * narrower declaration carries a schema's own beside it
 * (`conjoinSiblingProperties`).
 */
export function declarationKeywords(schema: SchemaObject): SchemaObject {
  const keywords = Object.entries(schema).filter(([key]) => LIFTED_DECLARATION_KEYWORDS.includes(key));
  return { ...Object.fromEntries(keywords), ...extensionsOf(schema, SCHEMA_CONSUMED_EXTENSIONS) };
}

/**
 * Record one declaration of `name` in `ledger`: the one precedence rule
 * every `allOf` merge applies, whether the declaration arrives from a direct
 * member, a nested `allOf` member or a `oneOf`/`anyOf` variant, at any
 * depth. Of the always-applying declarations, the first that declares a
 * type wins, whatever is declared before or after it, and a typeless one
 * only annotates it (`combineDeclarations`); the entry's origin is the
 * typing declaration's. A branch-only declaration (`onBranch`) is only a
 * fallback, kept in order for the reader to use when no member always
 * declares the name — `mergeAllOfMembers` as the union of the distinct
 * branch declarations, the component readers (`extractAllOfModel`,
 * `extractDiscriminatedAllOfVariantModels`) as the first branch's. Names are
 * matched by own name (a `Map`), so `constructor`, `toString` and
 * `__proto__` are properties like any other.
 */
export function declareProperty(
  ledger: Map<string, PropertyDeclarations>,
  name: string,
  schema: SchemaObject,
  origin: MergedProperty['origin'],
  onBranch: boolean,
): void {
  let entry = ledger.get(name);
  if (!entry) ledger.set(name, (entry = { name, conditional: [] }));
  if (onBranch) entry.conditional.push(schema);
  else if (!entry.unconditional) entry.unconditional = { schema, origin };
  else {
    const held = entry.unconditional;
    const combined = combineDeclarations(held.schema, schema);
    // The origin is the typing declaration's. A declaration conjoined from
    // two components' (`combined` is neither as written) is no component's
    // own — no component model builds what it nests — so it becomes the
    // merged model's own, built under its name like a union of branches.
    const typesIt = !declaresType(held.schema) && declaresType(schema);
    const conjoined = combined !== held.schema && combined !== schema && held.origin?.name !== origin?.name;
    entry.unconditional = { schema: combined, origin: conjoined ? null : typesIt ? origin : held.origin };
  }
}

/**
 * Declare into `ledger`, as branch-only (`declareProperty`), every
 * property a `oneOf`/`anyOf` variant declares — one declaration per name,
 * the variant read as the one conjunction it is (`readVariant`): its own
 * `properties`, those of its `allOf` members, those of the one variant of
 * a nullable wrapper it carries (`nullableAxisBranch`, per keyword) and —
 * through a `$ref`, the variant itself or one met anywhere under it —
 * those the component it names declares, read the same way (its own
 * properties, its `allOf` chain, a union of its own), all always-applying
 * within the variant and settled as every `allOf` merge settles a name two
 * members declare (`combineDeclarations`: the first typing declaration
 * types it, a typeless one only annotates it), so a variant `{ allOf: [{
 * properties: { value: { type: 'string' } } }, { properties: { value: {
 * description: 'doc' } } }] }` declares one `value`, a described string
 * (#398 review: each member's declaration was a branch of its own, so the
 * variant declared `value` twice and the field was typed `string |
 * unknown`, where the component kept `string`); and those of every
 * variant of the unions nested in it (`unionAxesOf`, both keywords),
 * branch-only within the variant — the union of their distinct
 * declarations where nothing in the variant always declares the name
 * (`unionOfDeclarations`, as the merge types such a property). A
 * variant's `required` is not read: its properties are present only on
 * that branch. The one branch reader the component reader
 * (`readComponentAllOfMember`) and the inline merge (`mergeAllOfMembers`)
 * flatten a variant with, so a flattened union declares the same
 * properties as a component and inline (#398: the component reader read a
 * variant's own `properties` and its `allOf` wrappers' only, so `{ oneOf:
 * [{ oneOf: [{ a }, { b }] }, { c }] }` gave `c` alone and a `$ref`
 * variant gave nothing, while the inline merge read nested unions but
 * followed no `$ref`). A schema met again within one variant's reading
 * declares nothing more, which ends a component that names itself under a
 * variant; the guard is the variant's own, so a component two variants
 * name declares into each variant's conjunction — `{ allOf: [{ $ref: C },
 * { payload: { b } }] }` beside `{ allOf: [{ $ref: C }, { payload: { c }
 * }] }`, `C.payload { a }`, is `payload: { a, b } | { a, c }` (#398 review
 * round 2: the guard was shared across the variants, so the second read
 * `{ c }` alone). A union nested in the variant is read the same way, one
 * level down: each of its branches is a conjunction of its own, settled
 * before it joins the variant's ledger as branch-only, with a guard of its
 * own — so the same two branches nested in a variant are `payload: { a, b
 * } | { a, c }` too (#398 review round 4: the nested branches were read
 * into the variant's ledger as one more set of alternatives, `{ a } | { b }
 * | { c }`, sharing its guard, so the second skipped `C`). `walking` is
 * the path above the variant — the conjunctions it is nested in — which a
 * schema met again on ends, so a component naming itself under a nested
 * union still terminates.
 */
export function declareVariant(
  ledger: Map<string, PropertyDeclarations>,
  variant: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
  walking: ReadonlySet<SchemaObject> = new Set(),
): void {
  const own = new Map<string, PropertyDeclarations>();
  readVariant(own, variant, componentSchemas, new Set(), walking);
  for (const { name, unconditional, conditional } of own.values()) {
    declareProperty(ledger, name, unconditional?.schema ?? unionOfDeclarations(conditional), null, true);
  }
}

/**
 * Read a `oneOf`/`anyOf` variant, or a schema met under one, into
 * `ledger` as `declareVariant` describes: what always applies within the
 * variant — its properties, an `allOf` member's, a nullable wrapper's one
 * variant's, the component a `$ref` names — as always-applying, and each
 * branch of a union nested in it as a conjunction of its own
 * (`declareVariant`, one level down), branch-only in this ledger. `seen` is
 * this one conjunction's: a schema met again within it declares nothing
 * more; `walking` is the path above it, which a schema met again on ends.
 */
function readVariant(
  ledger: Map<string, PropertyDeclarations>,
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
  seen: Set<SchemaObject>,
  walking: ReadonlySet<SchemaObject>,
): void {
  if (seen.has(schema) || walking.has(schema)) return;
  seen.add(schema);
  if (schema.$ref) {
    const target = schemaRefTarget(schema.$ref, componentSchemas);
    if (target) readVariant(ledger, target, componentSchemas, seen, walking);
    return;
  }
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    if (isDeclaredProperty(value, componentSchemas)) declareProperty(ledger, key, value, null, false);
  }
  for (const sub of schema.allOf ?? []) readVariant(ledger, sub, componentSchemas, seen, walking);
  for (const variants of unionAxesOf(schema)) {
    const branch = nullableAxisBranch(schema, variants);
    if (branch) {
      readVariant(ledger, branch, componentSchemas, seen, walking);
      continue;
    }
    // Each nested branch is a conjunction of its own; the path it is on is
    // this conjunction and everything above it.
    const above = new Set([...walking, ...seen]);
    for (const nested of variants) declareVariant(ledger, nested, componentSchemas, above);
  }
}

/**
 * Merge an inline `allOf` into one object shape, remembering where each
 * property comes from. Every site that types an inline `allOf` reads it
 * through this one function — a model field (of a component or of any
 * inline model), a request body, a response body of every kind (primary,
 * secondary media type, error, `default` and range), a response header, a
 * webhook payload or parameter, array items, map values, a union's `allOf`
 * variant, and a field nested under a discriminated component variant — so
 * the same schema has the same fields wherever it appears.
 *
 * Members are read in document order, the wrapper's own `properties` and
 * `required` first. A `$ref` member is resolved against `componentSchemas`
 * by its component name, as `extractAllOfModel` does, and contributes its
 * component's `properties` — its own, written beside its `allOf`, and those
 * of its `allOf` chain, in the order `extractAllOfModel` reads them
 * (`componentAllOfMembers`) — tagged with that component's model name, so the merged
 * model can type them exactly as the component's own model does; a ref no
 * component answers contributes nothing and is listed in `unresolvedRefs`.
 * The component tagged is the one whose own model carries the field under
 * its name: an `allOf` component that inherits it stays the origin of
 * everything reached inside its chain (`DogMeta`), and so does a bare
 * alias (`Hop: { $ref: Base }`), whose model is built as `allOf: [{ $ref:
 * Base }]`'s is and carries the field as `HopMeta` (#618) — nothing a
 * `$ref` on the way writes beside itself is read, a bare alias's `required`
 * or `properties` included (#618 review, #622) — while a nullable
 * alias (`Alias: { oneOf: [{ $ref: Base }, { type: 'null' }] }`) declares
 * nothing of its own and builds no model, so a reference met inside one
 * starts its own origin (`Base.meta` stays `BaseMeta`; workos/oagen#308
 * round 4).
 * An inline member contributes its `properties`, those of its nested
 * `allOf` members and, for each `oneOf`/`anyOf` it carries (`unionAxesOf`:
 * a member writing both carries two, a nullable wrapper among them decided
 * per keyword, `nullableAxisBranch`; #398 read only the `oneOf`), those of
 * every variant — read through the variant's own `allOf` members, its
 * nested unions and the component a `$ref` variant names, by the one
 * branch reader the component reader flattens a variant with
 * (`declareVariant`) — tagged as the merged model's own (workos/oagen#283:
 * a variant's fields were dropped, so an inline `allOf: [base, { oneOf:
 * [{ a }, { b }] }]` lost `a` and `b` while the same schema as a component
 * kept them). A union written beside the `allOf` is one more member, the
 * last (`foldSiblingProperties`), so `{ allOf: [base], oneOf: [...] }` is
 * read as `allOf: [base, { oneOf: [...] }]` is.
 *
 * `required` is collected from the wrapper and from every member that always
 * applies; a variant's `required` is not read, since its properties are
 * present only on that branch, so they are optional on the merged model,
 * exactly as `extractAllOfModel` flattens a component's variants. A union a
 * `$ref` member's component carries is read as that component's own model
 * reads it (#429): flattened into the merge when the model flattens it, so
 * `Dog: { allOf: [{ $ref: Pet }] }` with `Pet: { properties: { id }, oneOf:
 * [{ ownerId }, { shelterId }] }` carries `ownerId` and `shelterId` inline
 * as `Dog`'s and `Pet`'s models do; left to the component when its model
 * dispatches it (`componentUnionDispatches`: the variants pin a property
 * to distinct consts, or the document declares a `discriminator` on the
 * union or on the `allOf` wrapper around it, `wrapperDiscriminatorOf`), so
 * the merge carries the base fields the dispatcher model carries and no
 * variant's. The keyword reaches the union here exactly where it reaches
 * it in the component's own model, by the helpers the component reader
 * asks: through an inline `allOf` wrapper (`wrapperDiscriminatorWithin`),
 * and past a `$ref` inside the component's chain to anything but a
 * component its own `allOf` composes (`handedPastRef`) — so `Meta: {
 * discriminator: { mapping }, allOf: [{ $ref: Base }, { $ref: Paging }] }`
 * over `Paging: { oneOf: [...] }` dispatches, and a merge naming `Meta`
 * leaves the union to it (review of #725). Where the component carries
 * several unions and a keyword,
 * the keyword goes with one of them, as the component's own model reads
 * it (`axisDiscriminatorOf`; #718): that one is left to the component and
 * every other is flattened into the merge. An inline member's union is
 * always flattened: an inline `allOf` never dispatches.
 *
 * A property keeps the always-applying declaration `declareProperty` settles
 * on — the first that declares a type, a typeless one before or after it
 * only annotating it, two typing objects or arrays conjoined
 * (`combineDeclarations`); a declaration conjoined from two components' is
 * the merged model's own — whatever a variant says: a
 * variant can only narrow what every instance
 * carries. A property only variants declare is typed as the union of its
 * distinct declarations (`unionOfDeclarations`; the flags, documentation
 * and limits make no shape, at a declaration's top level or inside its
 * array items and map values): one declaration, or several of one shape, is
 * that declaration (the first, carrying only the flags, documentation and
 * limits they agree on); several shapes become a `oneOf` of them, each the
 * first declaration of its shape, deprecated only when every declaration of
 * the shape is, which the type builder reads as it reads any inline union —
 * string consts pinned differently per variant (`kind: cat` | `kind: dog`)
 * collapse to an inline enum, other literals and types to a union — so the
 * field is never typed from one variant's value alone. Such a property is
 * marked `conditional`: it holds on a branch, so its `const` does not name a
 * response body (`extractDirectResource`, workos/oagen#396). Properties keep
 * the order they were first declared in.
 *
 * A schema reached twice is read once in each capacity it is reached in —
 * as an inline member (the merged model's own, unions included), through a
 * `$ref` member (inherited, a union its component dispatches left to the
 * component) or under a variant (`required` unread, once per variant that
 * reaches it: each variant is read as a conjunction of its own,
 * `declareVariant`, so a component two variants name declares into both)
 * — and only an inline reading stands for the others: a schema shared
 * between a variant and a member (a YAML anchor, an object a
 * `transformSpec` hook reuses, a `$ref` written twice) still contributes
 * its `required` and is still followed when the member is reached, and a
 * component's own object reused as an inline member still has a dispatched
 * union flattened after the `$ref` reading left it to the component
 * (`done`). The walk reads property lists only — it never descends into a
 * property — so it is finite for any component graph: a schema already
 * read in the same capacity is not read again, and a variant's walk ends
 * where it meets a schema again, which is what stops a component that
 * extends itself. `required` lists each name once.
 *
 * Where each declaration comes from is noted as the component reader notes
 * it, through the same functions (`AllOfProvenance`: `landingOrigin` for
 * the component a declaration is recorded under, `noteLanding` where a
 * `$ref` member lands, `declareUnder`, `noteRequired`), and read by the
 * one function that reads it for a component (`provenanceOf`): the bases
 * the model of this `allOf` names and the base each field is taken from
 * unchanged (`provenance`), so the model an inline `allOf` builds names
 * its bases exactly as the same `allOf` written as a component does
 * (#755: the merge kept each property's origin for typing alone, and its
 * models named no base).
 */
export function mergeAllOfMembers(
  schema: SchemaObject,
  componentSchemas: Record<string, SchemaObject> | undefined,
): MergedAllOf {
  const declared = new Map<string, PropertyDeclarations>();
  // Where the declarations come from, noted as the component reader notes
  // it (`AllOfProvenance`): every `required` name with who lists it, and
  // the bases the `$ref` members land on (#755).
  const noted = newAllOfProvenance();
  const resolvedRefs: string[] = [];
  const unresolvedRefs: string[] = [];
  // The schemas read so far, by capacity: `inline` (an always-applying
  // member read as the merged model's own, every union flattened) and
  // `inherited` (reached through a `$ref` member, a union its component
  // dispatches left to the component). An inline reading is complete, so
  // it stands for both; an inherited reading is not, so the same schema
  // reached again inline is read once more for what that capacity
  // contributes — a component's own object reused as an inline member (an
  // object a `transformSpec` hook shares) still has a dispatched union
  // flattened. A schema already read in the same capacity is not read
  // again, which is what stops a component that extends itself. A schema
  // under a variant is read by the variant's own walk (`declareVariant`),
  // `required` unread, once per variant that reaches it.
  const done = {
    inline: new Set<SchemaObject>(),
    inherited: new Set<SchemaObject>(),
  };
  // `wrapperDiscriminator`: the `discriminator` the `allOf` wrapper `s` sits
  // in hands its members for a union among them (`wrapperDiscriminatorOf`:
  // the keyword as written, or the decision which of several unions it goes
  // with), by which an inherited union dispatches as its component's model
  // does. `viaComponent`: whether a `$ref` on the chain `s` was reached by
  // names a component, which decides what the schema the chain lands on is
  // handed (`handedPastRef`).
  const visit = (
    s: SchemaObject,
    origin: MergedProperty['origin'],
    wrapperDiscriminator?: SchemaObject['discriminator'],
    viaComponent = false,
  ): void => {
    const capacity = origin === null ? 'inline' : 'inherited';
    if (done.inline.has(s) || done[capacity].has(s)) return;
    done[capacity].add(s);
    if (s.$ref) {
      const key = componentKeyOf(s.$ref);
      const target = schemaRefTarget(s.$ref, componentSchemas);
      // Answered by whether a component is there, never by whether it is
      // truthy: `Anything: false` is a component, one that declares
      // nothing, as `Anything: true` is (workos/oagen#728: its `$ref` was
      // listed as one no component answers, so a response body merging it
      // with an inline member was typed by the reference alone, `unknown`,
      // the member's fields lost).
      const refs = target !== undefined ? resolvedRefs : unresolvedRefs;
      if (!refs.includes(s.$ref)) refs.push(s.$ref);
      if (target === undefined) return;
      // The component the properties belong to is the one whose own model
      // carries them under its name. A ref inside an `allOf` component's own
      // chain stays that component's: its model inherits through its
      // members, nullable ones included, and types their fields under its
      // own name (`DogMeta`); so does one inside a bare alias's (`Hop: {
      // $ref: Base }`), whose model is built as `allOf: [{ $ref: Base }]`'s
      // is and types the field `HopMeta` (#618), and one inside a component
      // composed of the `oneOf` and the `anyOf` it writes together
      // (`composesOwnChain`; #680). Any other component met on
      // the way declares nothing of its own that this reference adds to —
      // a nullable alias (`Alias: { oneOf: [{ $ref: Base }, { type: 'null'
      // }] }`), a chain of them — and builds no model for the fields, so
      // the reference starts its own origin, as a top-level ref member does
      // (workos/oagen#308 round 4: `HolderValue.meta` named `AliasMeta`,
      // which nothing built, where `BaseMeta` exists). A pointer deeper into
      // a component (#539) names a schema and no model of its own, so it
      // declares as a member written inline does: under the origin at hand.
      // The component reader's own decision (`landingOrigin`), and a landing
      // that starts an origin is a base of the merged model as it is of a
      // component's (`noteLanding`; #755), whether or not the component was
      // read already.
      const owner = landingOrigin(key, target, origin);
      noteLanding(noted, owner, origin);
      // Nothing written beside the `$ref` is read — not a bare alias's
      // `required`, `properties`, `allOf` or union (#618 review, #622) —
      // as the component reader reads none (`componentAllOfMembers`). What
      // the `allOf` around the `$ref` hands its members for a union among
      // them goes on with a reference that stays inside the same
      // component's chain, the keyword as written and the decision alike,
      // as the component reader hands it to a `$ref` member (#718 for the
      // decision; MichaelDeBoey's review of #725 for the keyword: it was
      // cleared past every `$ref`, so a merge naming `Meta: { discriminator:
      // { mapping }, allOf: [{ $ref: Base }, { $ref: Paging }] }` over
      // `Paging: { oneOf: [...] }` flattened the variants `Meta` dispatches
      // by that keyword, and carried a field the pagination walk, reading
      // as the model does, reported as none of its). A reference that
      // starts an origin of its own is handed nothing: the keyword is the
      // merge's, never the component's. What the chain lands on is then
      // handed it by the reader's own rule (`handedPastRef`, below).
      visit(target, owner, owner === origin ? wrapperDiscriminator : undefined, viaComponent || key !== undefined);
      return;
    }
    // What the schema a chain of references lands on is handed, by the
    // component reader's own rule (`handedPastRef`): nothing for a
    // component its own `allOf` composes, which is read by its own
    // composition's keyword (only a wrapper written inline, or one a
    // pointer names with no component on the way, is part of the `allOf`
    // it sits in; #714), and what the chain was handed for anything else —
    // a component that writes the union itself, a nullable alias, a
    // pointer's schema.
    wrapperDiscriminator = handedPastRef(wrapperDiscriminator, s, viaComponent);
    for (const [key, value] of Object.entries(s.properties ?? {})) {
      if (isDeclaredProperty(value, componentSchemas)) declareUnder(noted, declared, key, value, origin);
    }
    if (s.required) for (const r of s.required) noteRequired(noted, r, origin);
    // A member that is itself an `allOf` is part of the `allOf` it sits in,
    // so what that `allOf` hands its members for a union among them goes on
    // to the member's own, as the component reader hands it on
    // (`wrapperDiscriminatorWithin`, `readComponentAllOf`; #714: it stopped
    // at the member, so `Pet: { allOf: [{ $ref: Base }, { allOf: [{ oneOf:
    // [...] }] }], discriminator: { mapping } }` named in a merge had the
    // fields of the variants `Pet` dispatches flattened in). A component
    // composed with `allOf` that a `$ref` names is visited with none.
    const forMembers = wrapperDiscriminatorWithin(s, wrapperDiscriminator, componentSchemas);
    for (const sub of s.allOf ?? []) visit(sub, origin, forMembers);
    // A nullable union wrapper — one non-null variant beside `null`, decided
    // per keyword by `nullableAxisBranch`, `nullableUnionBranch`'s
    // definition, the one `unwrapNullableSchema` collapses by, which
    // `readComponentAllOfMember` reads a component's member through and the
    // envelope collector reads every member through (`resolveBareSchema`) —
    // is that variant, applying as the member does: an instance that is not
    // null is the variant, and beside an object member it is never null. So
    // the variant is read in the member's own capacity — its `$ref`
    // followed, its `required` read, its properties always-applying —
    // wherever the member sits, a `$ref` member's component included
    // (workos/oagen#308: read as a branch, `Base`'s `has_more` ended the
    // iteration but was missing from the model). Any other union is
    // flattened, each variant read as the component reader reads it
    // (`declareVariant`) — unless a `$ref` member's component dispatches
    // it, in which case it belongs to that component's model
    // (`componentUnionDispatches`; #429). Each axis is decided on its own,
    // so a member writing a nullable `oneOf` beside an `anyOf` has the
    // `anyOf` flattened, as two members would (#398 review: the wrapper was
    // decided on the member, which reads one keyword, and the `anyOf` was
    // never read). The wrapper's `discriminator` goes with the one variant,
    // as the component reader hands it on (`readComponentAllOfMember`), so a
    // union a `$ref` member's component dispatches under a nullable wrapper
    // is left to it here too (#398 review round 5: the merge followed the
    // wrapper without it, and flattened the fields the component leaves out)
    // — the member's own, written on the wrapper, first (round 6).
    for (const variants of unionAxesOf(s)) {
      const branch = nullableAxisBranch(s, variants);
      // The keyword the union is read with, as the component reader reads
      // it (`axisDiscriminatorOf`): the one the composition decided the
      // union of, else the schema's own, else the one handed down — so a
      // union the keyword does not go with is flattened into the merge, as
      // it is into the component's own model (#718).
      const explicit = axisDiscriminatorOf(s, variants, wrapperDiscriminator, componentSchemas);
      if (branch) {
        visit(branch, origin, explicit);
        continue;
      }
      if (origin !== null && componentUnionDispatches(variants, origin.name, componentSchemas, explicit)) continue;
      for (const variant of variants) declareVariant(declared, variant, componentSchemas);
    }
  };
  visit(schema, null);
  const properties: MergedProperty[] = [...declared.values()].map(({ name, unconditional, conditional }) =>
    unconditional
      ? { name, schema: unconditional.schema, origin: unconditional.origin }
      : { name, schema: unionOfDeclarations(conditional), origin: null, conditional: true },
  );
  // Limits conjoin the way properties merge, so the merged model declares what
  // an instance must satisfy, including the limits of referenced members.
  // The text, link, flag and extensions are the wrapper layer's: the
  // wrapper's own, with an annotating member's — one that declares no type
  // — where it declares none (`allOfWrapperLayer`; #555 review: `allOf:
  // [{ properties: { a } }, { description: 'D', deprecated: true }]` built
  // a model with neither, while the same keys beside the `allOf` were its
  // own). A typing member's stay on that member, a `$ref` member's on its
  // component.
  const layer = allOfWrapperLayer(schema);
  const merged: MergedAllOf = {
    properties,
    additionalProperties: catchAllValuesOf(schema, componentSchemas),
    required: [...noted.required],
    resolvedRefs,
    unresolvedRefs,
    provenance: provenanceOf(declared, noted),
    description: layer.description,
    externalDocs: readExternalDocs(layer.externalDocs),
    constraints: allOfModelConstraints(schema, componentSchemas),
    deprecated: layer.deprecated === true || undefined,
    extensions: extensionsOf(layer, SCHEMA_CONSUMED_EXTENSIONS),
  };
  return withObjectLimits(merged, schema, componentSchemas, true);
}

/**
 * The validation keywords `extractConstraints` reads: the limits a field
 * reads from its own schema, and the ones an array's items or a map's
 * values carry on their type (#545). Lifted by `unionOfDeclarations` at a
 * declaration's top level with the rest of `LIFTED_DECLARATION_KEYWORDS`,
 * and inside its array items and map values on their own
 * (`withAgreedNestedLimits`).
 */
const LIFTED_LIMIT_KEYWORDS: readonly string[] = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minContains',
  'maxContains',
  'minProperties',
  'maxProperties',
  'pattern',
  'uniqueItems',
  'dependentRequired',
  'contentEncoding',
  'contentMediaType',
  'contains',
  'dependentSchemas',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
  'not',
  'if',
  'then',
  'else',
];

/**
 * The keywords a field reads from its own schema — the flags and
 * documentation `buildFieldFromSchema` reads and the validation keywords
 * `extractConstraints` reads (`LIFTED_LIMIT_KEYWORDS`) — which
 * `unionOfDeclarations` lifts onto a combined declaration when every
 * declaration agrees on them, and which therefore make no shape of their
 * own there, at a declaration's top level or inside its array items and
 * map values (`withoutLiftedKeywords`); the request-body fold carries the
 * same keywords onto the discriminator it rebuilds, by the same agreement
 * (`flattenDiscriminatedUnionBody`, each declaration read as a field written
 * as it is read, `fieldSettings`).
 */
export const LIFTED_DECLARATION_KEYWORDS: readonly string[] = [
  'readOnly',
  'writeOnly',
  'deprecated',
  'description',
  'default',
  'example',
  'examples',
  'externalDocs',
  ...LIFTED_LIMIT_KEYWORDS,
];
const LIFTED_DECLARATION_KEYWORD_SET: ReadonlySet<string> = new Set(LIFTED_DECLARATION_KEYWORDS);
const LIFTED_LIMIT_KEYWORD_SET: ReadonlySet<string> = new Set(LIFTED_LIMIT_KEYWORDS);

/** The annotations no reader lifts and that constrain nothing: a schema that writes one accepts the instances it accepts without it (`splicesOpen`, `documentsSchema`). */
const UNCONSTRAINING_KEYWORDS: ReadonlySet<string> = new Set(['title', '$comment', 'xml']);

/**
 * Whether a keyword only documents the schema it is written on and
 * constrains no instance: a keyword a field reads that is no limit
 * (`LIFTED_DECLARATION_KEYWORDS` less `LIFTED_LIMIT_KEYWORDS`: text, a
 * link, examples, a `default`, `deprecated`, `readOnly`, `writeOnly`), an
 * `x-*` key, or an annotation no reader lifts (`UNCONSTRAINING_KEYWORDS`).
 * Anything else may say what an instance is or must satisfy — a limit, a
 * `required` list, a `type`, `nullable`, `properties`, a `not`, an `enum`
 * or a `const`, a union — and so may a keyword no reader knows.
 */
function documentsSchema(key: string): boolean {
  if (key.startsWith('x-') || UNCONSTRAINING_KEYWORDS.has(key)) return true;
  return LIFTED_DECLARATION_KEYWORD_SET.has(key) && !LIFTED_LIMIT_KEYWORD_SET.has(key);
}

/**
 * The keywords under which a declaration nests the one schema its array
 * items or map values are typed from (`ArrayType.items`,
 * `MapType.valueType`): the lifted keywords written there make no shape
 * either (`withoutLiftedKeywords`), `deprecated` there follows the shape's
 * agreement (`shapeVariant`), and so do the limits, which the items' or
 * values' type carries (`withAgreedNestedLimits`; #545).
 */
const NESTED_DECLARATION_KEYWORDS = ['items', 'additionalProperties'] as const;

/**
 * `schema` as `unionOfDeclarations` compares it: without
 * `LIFTED_DECLARATION_KEYWORDS` at its top level, and without them inside
 * its `items` and `additionalProperties` schemas, recursively
 * (`NESTED_DECLARATION_KEYWORDS`), since none of them shapes an array's
 * items or a map's values: `{ type: array, items: { type: string } }`
 * beside `{ type: array, items: { type: string, readOnly: true } }`, or
 * with `maxLength: 5` on the items, is one `string[]` (workos/oagen#397
 * review: it was `(string[] | string[])`, and two maps `(map | map)`).
 * Inside `properties` they stay: a field reads them, so two objects whose
 * `t` differs in `readOnly` are two shapes.
 */
function withoutLiftedKeywords(schema: SchemaObject): SchemaObject {
  const stripped = omitKeys(schema, LIFTED_DECLARATION_KEYWORD_SET);
  for (const keyword of NESTED_DECLARATION_KEYWORDS) {
    const nested = schema[keyword];
    if (isRecord(nested)) stripped[keyword] = withoutLiftedKeywords(nested);
  }
  return stripped;
}

/**
 * The schema that stands for one shape in `unionOfDeclarations`: the first
 * declaration of the shape (`group`, in order), as written, except that
 * `deprecated: true` is kept only when every declaration of the shape has
 * it, at the top level and inside `items` and `additionalProperties` alike
 * (`NESTED_DECLARATION_KEYWORDS`): one live declaration means the shape is
 * not deprecated, as the single-shape outcome already reads it. Before
 * (workos/oagen#397 review), the first declaration decided, so `[{ object
 * t, deprecated }, { object t }, { integer }]` gave a deprecated
 * `<Model>Kind` and the swapped order a live one, with `diffSpecs`
 * reporting a `deprecatedChanged` between them; `{ const: cat, deprecated
 * }`, `{ const: cat }` and `{ const: dog }` gave a deprecated `CAT`. Every
 * other keyword stays the first declaration's, so an enum member or a
 * variant model still carries its own description and limits.
 */
function shapeVariant(group: readonly SchemaObject[]): SchemaObject {
  const first = group[0]!;
  let variant = first;
  if (first.deprecated === true && !group.every((declaration) => declaration.deprecated === true)) {
    variant = omitKeys(first, new Set(['deprecated']));
  }
  for (const keyword of NESTED_DECLARATION_KEYWORDS) {
    const nested = first[keyword];
    if (!isRecord(nested)) continue;
    const agreed = shapeVariant(group.map((declaration) => declaration[keyword]).filter(isRecord));
    if (agreed !== nested) variant = { ...variant, [keyword]: agreed };
  }
  return variant;
}

/**
 * The one schema that types a property several variants declare: the first
 * declaration when every declaration has the same shape (`schemaShapeKey`
 * of the declaration less `LIFTED_DECLARATION_KEYWORDS`, at its top level
 * and inside its array items and map values — `withoutLiftedKeywords` — so
 * documentation, flags and limits ignored), else a `oneOf` of the distinct
 * shapes, each the first declaration of its shape, in order, deprecated only
 * when every declaration of that shape is (`shapeVariant`). See
 * `mergeAllOfMembers`; a component's flattened union types such a property
 * the same way (`declaredComponentProperty`; #398).
 *
 * Declarations written in several spellings are one shape when the parser
 * types them identically (`typedDeclaration`; workos/oagen#669): `data: {
 * $ref: Pets }` beside `data: { type: 'array', items: { $ref: Pet } }` —
 * or beside a JSON Pointer to such an array, or `{ allOf: [<the array>] }`
 * — is one `Pet[]`, and `has_more: { $ref: Flag }` beside `has_more: {
 * type: 'boolean' }` one `boolean`. Compared as written they were two
 * shapes, the field a union of one type with itself (`Pet[] | Pet[]`),
 * and a list envelope whose array two variants spelled differently was no
 * list (`detectListEnvelope`). A shape written several ways is its first
 * declaration as typed, carrying the keywords and extensions its
 * declarations agree on, each as a field written that way reads it — a
 * bare `$ref` to an array or primitive component reads the component's —
 * so the outcome is the same whichever spelling comes first; a shape
 * written one way is its first declaration as written, as before. A `null`
 * only some spellings of a shape admit is the property's: `string` beside
 * `type: ['string', 'null']`, or beside `oneOf: [{ type: 'string' }, {
 * type: 'null' }]`, is `nullable<string>` (the first was `nullable<string
 * | string>`). A declaration typed under a name minted where it stands —
 * an inline object, an inline enum — and one the type builder reports are
 * compared as written, the first less the `null` its own `type` or flag
 * admits, so an inline object beside the same object typed `['object',
 * 'null']` is one nullable model.
 *
 * A field reads its flags, documentation and limits from its own schema
 * (`buildFieldFromSchema`, `extractConstraints`), never from a union's
 * variants, so a combined declaration carries every keyword of
 * `LIFTED_DECLARATION_KEYWORDS` the declarations agree on, value for value:
 * two `kind` declarations both `readOnly: true` with different consts make a
 * read-only enum field; a keyword the declarations disagree on, or one only
 * some declare, is not the field's. Every declaration as written has a say,
 * a repeat of an earlier shape included. The keywords and the extensions
 * (`agreedExtensions`) are read by this agreement under both outcomes: the
 * one declaration a single shape is typed from carries the agreed keywords
 * and keys in place of its own, so two `type: 'string'` declarations, one
 * `readOnly` or documented otherwise, are a plain `string` field
 * (workos/oagen#397: they were `(string | string)`, or the first's
 * description). The declarations themselves are kept as written inside the
 * `oneOf`, so an enum member or a variant model still carries its own
 * description and limits — `deprecated` apart, which a shape's variant keeps
 * only when every declaration of the shape has it, so a `oneOf` of two
 * object declarations and an integer, the first object deprecated and the
 * second not, types a live variant model whichever object comes first. A
 * `null` any declaration admits (`nullable: true`, or a `type` list naming
 * `null`) is a value the property takes on that branch, so the union admits
 * it: the admission moves to a `{ type: 'null' }` variant of the `oneOf` —
 * the one place the type builder reads a union's nullability from, and one
 * a union of string consts would otherwise lose when it collapses to an
 * enum — and off the declarations. A declaration that is itself a union
 * keeps the `null` its own variants admit: a `null` variant among them, or
 * OAS 3.0 `nullable: true` standing for one (`admitsNull`; #677) — a
 * nullable wrapper around one variant too, unless another spelling of
 * that variant is declared beside it (#669).
 */
export function unionOfDeclarations(declarations: readonly SchemaObject[]): SchemaObject {
  if (declarations.length === 1) return declarations[0]!;
  // The extensions and the keywords are decided first, across every
  // declaration as written, apart from the shape dedupe below: a declaration
  // dropped as a repeat of an earlier shape still has its say, so `x-since`
  // written as `1`, `2` and `1` by three declarations is nobody's
  // (workos/oagen#369 review, which read the keys off the distinct shapes
  // alone and kept the `1`).
  const extensions = agreedExtensions(declarations);
  const agreed = agreedDeclarationKeys(declarations, LIFTED_DECLARATION_KEYWORDS);
  // The keywords the field reads by that agreement make no shape, nor do
  // they inside array items or map values; every declaration of a shape is
  // kept, in order, for the shape's own `deprecated` agreement.
  const spellings = new Set(declarations.map(declarationShapeKey));
  // One spelling: the first declaration, carrying the agreed keywords and
  // extensions in place of its own.
  if (spellings.size === 1) return settledShape(declarations, agreed, extensions);
  // Several spellings. Those the parser types identically are one shape
  // (#669): each declaration is read as the type builder types it
  // (`typedDeclaration`), the `null` it admits set aside, and grouped by
  // what is left, in the order first declared. A declaration typed under a
  // name minted where it stands is compared as written, less the `null`
  // its own `type` or flag admits.
  const shapes = new Map<string, DeclaredShape>();
  for (const declaration of declarations) {
    const typed = typedDeclaration(declaration);
    const read = typed ? typed.schema : withoutNull(declaration);
    const key = typed ? `typed:${typed.shape}` : `written:${declarationShapeKey(read)}`;
    const shape = shapes.get(key) ?? { written: [], read: [], spellings: new Set(), nullable: false };
    shapes.set(key, shape);
    shape.written.push(declaration);
    shape.read.push(read);
    shape.spellings.add(declarationShapeKey(declaration));
    // A `null` the declaration admits by the test this union always made
    // (`admitsNull`), or through any wrapper the type builder strips.
    if (admitsNull(declaration) || typed?.nullable) shape.nullable = true;
    if (!typed && admitsNull(declaration)) shape.admitting ??= declaration;
  }
  let anyAdmitsNull = false;
  const variants = [...shapes.values()].map((shape) => {
    // A shape written one way is its first declaration as written, the
    // limits inside its items and values read by the agreement of every
    // declaration of that shape (`withAgreedNestedLimits`), whether or not
    // another shape is declared beside it (#545 review): a limit one array
    // declaration's items write and another's leave out is no limit of the
    // items whichever array is declared first.
    if (shape.spellings.size === 1) {
      const variant = withAgreedNestedLimits(shapeVariant(shape.written), shape.written);
      anyAdmitsNull ||= admitsNull(variant);
      return variant;
    }
    // A shape written several ways is its first declaration as read,
    // carrying what its declarations agree on, each as a field written that
    // way reads it; the `null` any of them admits is the property's.
    anyAdmitsNull ||= shape.nullable;
    return settledShape(shape.read);
  });
  if (variants.length > 1) {
    return {
      ...agreed,
      ...extensions,
      oneOf: anyAdmitsNull ? [...variants.map(withoutNull), { type: 'null' }] : variants,
    };
  }
  // One shape after all: that declaration, admitting `null` when a spelling
  // of it does — on its own `type` where the declarations write it there
  // and the type builder reads it there (an inline object or enum, so the
  // model or enum is built as from that spelling alone), else under a
  // nullable wrapper.
  const [only] = shapes.values();
  const [variant] = variants;
  if (!anyAdmitsNull) return variant!;
  const own = only!.admitting && withOwnNull(variant!, only!.admitting);
  return own && declaresNull(own) ? own : withNullVariant(variant!);
}

/**
 * The declarations of one shape (`unionOfDeclarations`): as `written`, in
 * order; each as `read` — as the type builder types it
 * (`typedDeclaration`), or as written for one typed under a name minted
 * where it stands, the `null` it admits set aside either way; the distinct
 * `spellings` among them (`declarationShapeKey` of each as written);
 * whether any admits `null` (`nullable`); and, for a shape compared as
 * written, the first declaration that does (`admitting`).
 */
interface DeclaredShape {
  written: SchemaObject[];
  read: SchemaObject[];
  spellings: Set<string>;
  nullable: boolean;
  admitting?: SchemaObject;
}

/** The shape `unionOfDeclarations` compares a declaration by: `schemaShapeKey` of it less the keywords a field reads by agreement, at its top level and inside its array items and map values (`withoutLiftedKeywords`). */
function declarationShapeKey(declaration: SchemaObject): string {
  return schemaShapeKey(withoutLiftedKeywords(declaration));
}

/**
 * The one schema that stands for `declarations`, all of one shape
 * (`unionOfDeclarations`): the first, `deprecated` where every one is
 * (`shapeVariant`), the limits inside its items and values read by their
 * agreement (`withAgreedNestedLimits`), carrying the keywords and
 * extensions they agree on (`agreed`, `extensions`: by default the
 * declarations' own agreement) in place of its own.
 */
function settledShape(
  declarations: readonly SchemaObject[],
  agreed: Record<string, unknown> = agreedDeclarationKeys(declarations, LIFTED_DECLARATION_KEYWORDS),
  extensions: Extensions | undefined = agreedExtensions(declarations),
): SchemaObject {
  const first = withAgreedNestedLimits(shapeVariant(declarations), declarations);
  const disputed = new Set(
    LIFTED_DECLARATION_KEYWORDS.filter((key) => Object.hasOwn(first, key) && !Object.hasOwn(agreed, key)),
  );
  return withAgreedExtensions(disputed.size > 0 ? omitKeys(first, disputed) : first, extensions);
}

/**
 * `shape`, the declaration one shape is typed from (`shapeVariant`), with
 * the limits inside its array items and map values
 * (`NESTED_DECLARATION_KEYWORDS`, recursively) read by the agreement of
 * `declarations`, the declarations of that shape, as a single shape's own
 * are read by every declaration's: a limit the items or values of every
 * declaration write the same way stays, one any declaration leaves unset
 * or writes otherwise is dropped (`agreedDeclarationKeys`). The items' or
 * values' type carries those limits (#545), and the value takes one
 * branch, so a `maxLength: 5` one declaration's items write and another's
 * leave out is no limit of the field's items; before, nothing in the IR
 * read them there. Read per shape, so two array declarations beside an
 * integer agree on their items as they would without it, whichever array
 * comes first (#545 review: the first array's `pattern` was every item's).
 * Every other lifted keyword written inside the items or values —
 * `readOnly`, `description`, `default`, … — stays the first declaration's,
 * as it did, since a field reads none of them there.
 */
function withAgreedNestedLimits(shape: SchemaObject, declarations: readonly SchemaObject[]): SchemaObject {
  let out = shape;
  for (const keyword of NESTED_DECLARATION_KEYWORDS) {
    const nested = shape[keyword];
    if (!isRecord(nested)) continue;
    const nestedDeclarations = declarations.map((declaration) => declaration[keyword]).filter(isRecord);
    const agreed = agreedDeclarationKeys(nestedDeclarations, LIFTED_LIMIT_KEYWORDS);
    const disputed = new Set(
      LIFTED_LIMIT_KEYWORDS.filter((key) => Object.hasOwn(nested, key) && !Object.hasOwn(agreed, key)),
    );
    const settled = withAgreedNestedLimits(disputed.size > 0 ? omitKeys(nested, disputed) : nested, nestedDeclarations);
    if (settled !== nested) out = { ...out, [keyword]: settled };
  }
  return out;
}

/**
 * The entries of `keys` every one of `declarations` declares with one
 * value — compared by `stableStringify`, so an object value agrees whatever
 * its key order — each as the first declaration writes it. A key any
 * declaration leaves unset, or declares with another value, is left out.
 * The one agreement rule for a property several variants declare, read for
 * the lifted keywords and for the extensions alike (`unionOfDeclarations`),
 * and for the text of a flattened body's discriminator
 * (`flattenDiscriminatedUnionBody`).
 */
export function agreedDeclarationKeys(
  declarations: readonly SchemaObject[],
  keys: Iterable<string>,
): Record<string, unknown> {
  const agreed: Record<string, unknown> = {};
  for (const key of keys) {
    const values = declarations.map((declaration) => declaration[key]);
    if (values[0] === undefined) continue;
    const first = stableStringify(values[0]);
    if (values.every((value) => value !== undefined && stableStringify(value) === first)) agreed[key] = values[0];
  }
  return agreed;
}

/**
 * The extensions every one of `declarations` agrees on
 * (`agreedDeclarationKeys` over the first declaration's keys, the consumed
 * ones left out as `extensionsOf` leaves them); `undefined` when none. A
 * property several variants declare carries exactly these, whether or not
 * the declarations share one shape: no one declaration is the schema for a
 * key OpenAPI gives no meaning to, and an emitter may act on it, so a key
 * the declarations dispute is nobody's.
 */
export function agreedExtensions(declarations: readonly SchemaObject[]): Extensions | undefined {
  const keys = Object.keys(extensionsOf(declarations[0]!, SCHEMA_CONSUMED_EXTENSIONS) ?? {});
  const agreed = agreedDeclarationKeys(declarations, keys);
  return Object.keys(agreed).length > 0 ? agreed : undefined;
}

/** `schema` with `extensions` in place of its own (consumed keys kept where they are); `schema` itself when neither has any. */
export function withAgreedExtensions(schema: SchemaObject, extensions: Extensions | undefined): SchemaObject {
  const own = extensionsOf(schema, SCHEMA_CONSUMED_EXTENSIONS);
  if (!own && !extensions) return schema;
  const kept = Object.entries(schema).filter(([key]) => !(own && Object.hasOwn(own, key)));
  return { ...Object.fromEntries(kept), ...extensions };
}

/**
 * Whether a declaration admits `null` on its own: OAS 3.0 `nullable:
 * true`, or a `type` list naming `null`. A flag that stands for a `null`
 * variant of the declaration's own `oneOf`/`anyOf` (`unionFlaggedNullable`)
 * is that union's, not the declaration's: it stays where it is, as the
 * `null` variant it stands for stays among the union's variants, and the
 * type builder reads it there (#677: the flag moved to the union of
 * declarations, so `kind` declared `{ oneOf: [{ type: 'string' }, { type:
 * 'integer' }], nullable: true }` on one branch and `boolean` on another
 * was `nullable<(string | integer) | boolean>` in a 3.0.3 document and
 * `nullable<string | integer> | boolean` in the 3.1.0 one).
 */
function admitsNull(schema: SchemaObject): boolean {
  if (unionFlaggedNullable(schema)) return false;
  return schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes('null'));
}

/** `schema` with its own `null` admission removed (see `admitsNull`, which a flag standing for a union's `null` variant is not); the type list collapses to its one remaining entry. */
function withoutNull(schema: SchemaObject): SchemaObject {
  if (unionFlaggedNullable(schema)) return schema;
  const { nullable: _nullable, ...rest } = schema;
  if (Array.isArray(rest.type)) {
    const types = rest.type.filter((t) => t !== 'null');
    rest.type = types.length === 1 ? types[0] : types;
  }
  return rest;
}

/** `schema`, which admits no `null` (`withoutNull`), admitting it as `admitting` does (`admitsNull`): by its `type` list, else by OAS 3.0 `nullable: true`. */
function withOwnNull(schema: SchemaObject, admitting: SchemaObject): SchemaObject {
  return Array.isArray(admitting.type) && admitting.type.includes('null')
    ? { ...schema, type: admitting.type }
    : { ...schema, nullable: true };
}

/**
 * Build the model for an inline `allOf` read as `'merged'` (`readInlineAllOf`)
 * under `name`, and materialize what its own properties reference, into
 * `results`. The model is built whatever fields the merge yields — none for
 * an `allOf` whose inline members declare only an empty `properties: {}` —
 * since the reference `schemaToTypeRef` made under the same reading exists
 * and must resolve. The model is `buildMergedModel`'s, so an inherited
 * property is typed as its component's model types it (`Base.meta` stays
 * `BaseMeta`) and is not read into again — the component pass materialized
 * whatever it references, and a component that extends itself through a
 * field (`Node.child: allOf: [{ $ref: Node }, …]`) is typed as the
 * `NodeChild` that exists instead of being re-extracted without end. Only
 * the merged model's own properties — the inline members' and the variants'
 * — are re-entered, under `name`, with the full merged property set as
 * siblings. An own property that is itself a merge on the path to this one
 * is not built again: a component that extends itself through a field its
 * inline member redeclares (`Note.reply: allOf: [{ $ref: Note }, {
 * properties: { quoted, reply: { properties: { depth } } } }]`) conjoins
 * `Note.reply` with the inline `reply` into one object every merge of
 * `Note` owns (`combinedDeclarations`), so `NoteReply { id, reply, quoted }`
 * re-enters it as `NoteReplyReply { id, reply, quoted, depth }`, whose own
 * `reply` is that same conjunction — typed as the `NoteReplyReply` being
 * built for it (`materializingMergedAllOfName`), and left there (the
 * typeless `reply: { description }` and the array `replies` forms, and two
 * components that do this to each other, end the same way; workos/oagen#566:
 * each merge built a new conjunction that was re-entered under a longer name
 * without end). The path is keyed by the declaration a schema stands for
 * (`sourceDeclaration`), not by the schema handed in, so the same holds
 * under a nullable wrapper of any spelling, or a single-member `allOf`
 * wrapper: a typeless redeclaration annotates the conjunction without
 * stripping the wrapper, every unwrap of it makes a copy
 * (`unwrapNullableField`), and the copy is read as the declaration it was
 * spread from (workos/oagen#566 review: the guard never met the same copy
 * twice, and a nullable `Note.reply` beside `reply: { description }` still
 * overflowed). Shared by the field extractor and `extractInlineModelDeep`,
 * so a field nested under a discriminated component variant is built exactly
 * as the same field anywhere else.
 */
export function materializeMergedAllOf(
  name: string,
  schema: SchemaObject,
  results: Model[],
  componentSchemas: Record<string, SchemaObject> | undefined,
): void {
  // Already being built on this path: the reference that named this
  // re-entry resolves to the model under construction (see above). The
  // path is keyed by the declaration `schema` stands for, so a copy a
  // stripped wrapper left is the merge it was spread from.
  const declaration = sourceDeclaration(schema);
  if (materializingMergedAllOf.has(declaration)) return;
  materializingMergedAllOf.set(declaration, name);
  try {
    const merged = mergeAllOfMembers(schema, componentSchemas);
    // Properties are matched by own name throughout the merge (a `Map` there,
    // `Object.fromEntries` here), so a property named `constructor`,
    // `toString` or `__proto__` is kept and re-entered like any other.
    const own = {
      properties: Object.fromEntries(merged.properties.filter((p) => p.origin === null).map((p) => [p.name, p.schema])),
      additionalProperties: merged.additionalProperties,
    };
    // The catch-all can combine several members' values. Type and build
    // them under the merge's name, with every named property as a sibling.
    const siblings = new Map(merged.properties.map((p) => [p.name, p.schema]));
    const model = buildMergedModel(name, merged, siblings, componentSchemas);
    const catchAll = catchAllFieldOf(name, own, componentSchemas, siblings);
    if (catchAll) model.fields.push(catchAll);
    results.push(model);
    extractInlineObjectModels(name, own, results, componentSchemas, siblings);
  } finally {
    materializingMergedAllOf.delete(declaration);
  }
}

/**
 * The merged `allOf` schemas `materializeMergedAllOf` is building models
 * for, by the name each is built under: the path of merges the extraction
 * is inside, from a component's field or a body down to the own property
 * being re-entered. A merge that reaches one of them again is the one
 * conjunction built once more (`combinedDeclarations`), so the field is
 * typed as the model on the path (`materializingMergedAllOfName`, read by
 * `schemaToTypeRef`) and the re-entry builds nothing (workos/oagen#566).
 *
 * The identity rule: a merge is the declaration that carries its `allOf` —
 * a document's own object, or the conjunction `combineDeclarations`
 * memoizes for two of them — and every schema is keyed by the declaration
 * it stands for (`sourceDeclaration`), so a copy a reader spreads from one
 * — a nullable wrapper stripped, sibling properties folded, a wrapper's
 * documentation or limits carried onto the branch it collapses to, a type
 * list read one type at a time (`derivedCopy`, at each such site) — is the
 * declaration it was spread
 * from, and the extractor and the type builder meet one key for a merge
 * whichever wrapper each strips. A transform that memoizes its copy per
 * declaration composes with the rule, since the one copy is itself a
 * stable key; one that records its copy resolves to the declaration. Under
 * a nullable wrapper the two spellings that flag the schema (`nullable:
 * true`, `type: ['object', 'null']`) key the field's declaration itself,
 * and a `oneOf: [{ allOf }, { type: 'null' }]` or single-member `allOf`
 * wrapper keys the branch or member that carries the `allOf`, which the
 * wrapper and a conjunction annotating it share. Empty between extractions.
 */
let materializingMergedAllOf = new Map<SchemaObject, string>();

/** The name `materializeMergedAllOf` is building the model for the declaration `schema` stands for under (`sourceDeclaration`), on the path the extraction is inside; `undefined` off it. */
export function materializingMergedAllOfName(schema: SchemaObject): string | undefined {
  return materializingMergedAllOf.get(sourceDeclaration(schema));
}

/**
 * `build()` with no merge in progress as far as `schemaToTypeRef` sees
 * (`materializingMergedAllOfName`): how an inherited property is typed, so
 * it carries exactly the TypeRef its component's model carries — typed
 * outside any merge — whatever merge of the same declaration is being built
 * on the path, as `recordInheritedModelRefs` requires of the copy.
 */
function typedOutsideMerges<T>(build: () => T): T {
  const inside = materializingMergedAllOf;
  materializingMergedAllOf = new Map();
  try {
    return build();
  } finally {
    materializingMergedAllOf = inside;
  }
}

/**
 * The merged shape as one object schema, for a site that builds its model
 * from a schema rather than from the merged list (`extractDirectResource`:
 * the primary success body and each further success code's — every other
 * body site builds from the list): every property under its name in
 * merged order, the collected `required`, the wrapper's limits conjoined
 * with its inline members', and the wrapper layer's `description`,
 * `deprecated`, link and `x-*` keys, exactly as `buildMergedModel` carries
 * them onto the model a field's merge builds — a member's stay on that
 * member, a `$ref` member's on its component. So the model built from the
 * schema (`buildInlineModel`) is documented as the model built from the
 * list is: a response body `{ allOf: [{ $ref: Base }, { properties: { name
 * } }, { description: 'A pet.' }] }` is described "A pet.", as the same
 * schema is as a request body, a field, a secondary media type's or an
 * error body (#604: the text alone was left off here, kept off from before
 * the merge read the wrapper layer at all, so `CreatePetResponse` had none
 * while `CreatePetRequest` did).
 */
export function mergedObjectSchema(merged: MergedAllOf): SchemaObject {
  return copyObjectLimits(merged, {
    type: 'object',
    properties: Object.fromEntries(merged.properties.map((p) => [p.name, p.schema])),
    ...(merged.additionalProperties ? { additionalProperties: merged.additionalProperties } : {}),
    required: merged.required,
    ...(merged.description !== undefined ? { description: merged.description } : {}),
    ...(merged.deprecated ? { deprecated: true } : {}),
    ...combinedKeywords(merged.constraints, undefined),
    ...(merged.externalDocs ? { externalDocs: merged.externalDocs } : {}),
    ...merged.extensions,
  });
}

/**
 * Build the model for a merged `allOf` field. An inherited property is typed
 * with its component as naming context and the component's own sibling set,
 * so it carries the same TypeRef as in the component's model (`BaseMeta`,
 * `BaseChild`, ...); the merged model's own properties are typed under its
 * name with the full merged property set as siblings. The model names the
 * bases the `$ref` members land on, and each field the base it is taken
 * from unchanged, as a component's own `allOf` model does
 * (`merged.provenance`, `withProvenance`; #755: it named neither).
 */
function buildMergedModel(
  name: string,
  merged: MergedAllOf,
  mergedSiblings: ReadonlyMap<string, SchemaObject>,
  componentSchemas?: Record<string, SchemaObject>,
): Model {
  const requiredSet = new Set(merged.required);
  const componentSiblings = new Map<string, Map<string, SchemaObject>>();
  const fields = merged.properties.map((p) => {
    if (p.origin === null) {
      return buildFieldFromSchema(p.name, p.schema, name, requiredSet, componentSchemas, mergedSiblings);
    }
    const origin = p.origin;
    const siblings = componentSiblings.get(origin.name) ?? collectProperties(origin.schema, componentSchemas);
    componentSiblings.set(origin.name, siblings);
    // The field is a copy of the component's own, typed as the component's
    // model typed it (`typedOutsideMerges`): whatever inline model its
    // references name is the one the component's field references, so they
    // are recorded under that field and follow its model wherever it goes.
    const field = typedOutsideMerges(() =>
      buildFieldFromSchema(p.name, p.schema, origin.name, requiredSet, componentSchemas, siblings),
    );
    recordInheritedModelRefs(field.type, origin.name, p.name);
    return field;
  });
  const model: Model = {
    name,
    description: merged.description,
    ...(merged.externalDocs ? { externalDocs: merged.externalDocs } : {}),
    fields,
    ...(merged.deprecated ? { deprecated: true } : {}),
    ...(merged.constraints ? { constraints: merged.constraints } : {}),
    ...(merged.extensions ? { extensions: merged.extensions } : {}),
  };
  return copyObjectLimits(merged, withProvenance(model, merged.provenance));
}

/**
 * The schema that types a map's values, in the precedence `schemaToTypeRef`
 * uses: a non-empty `additionalProperties` object wins, otherwise the first
 * `patternProperties` entry. `additionalProperties: {}` means "any value"
 * (typed `unknown`, nothing to extract) and does not fall through to
 * `patternProperties`, matching the type-ref branch.
 *
 * `additionalProperties: false` allows no member but the patterns', so the
 * values are the first pattern's, and so they are under a `$ref` that
 * leads to that `false` (`namedSchema`; #746: the `$ref` is an
 * object, so it was the value schema, `unknown`, and `{ patternProperties:
 * { '^x-': { type: 'string' } }, additionalProperties: { $ref: Never } }`
 * was `map<unknown>` where `additionalProperties: false` leaves
 * `map<string>`). With no pattern to type the values, such a `$ref` is
 * the value schema it was, read for a type: `unknown`, as `false` there
 * leaves the values. `componentSchemas` is the map the `$ref` is resolved
 * in, the document's own when none is handed.
 *
 * Every `$ref` there is read so: `additionalProperties` says what the
 * schema it names says (`namedSchema`), and the precedence above is the
 * named schema's (#767: a `$ref` has a key, so one to `true` or to `{}`
 * was the value schema, and `{ patternProperties: { '^x-': { type:
 * 'string' } }, additionalProperties: { $ref: Any } }` over `Any: true`
 * was `map<unknown>` where `additionalProperties: true` leaves
 * `map<string>`). A `$ref` to `true` leaves the values to the first
 * pattern, as `true` does; a `$ref` to `{}` types them `unknown` on its
 * own, as `{}` does; and a `$ref` to a schema with a keyword — a typed
 * component, one that only annotates (`{ description }`) — is the value
 * schema, the reference itself, typed as any `$ref` is. So is a `$ref`
 * with a keyword written beside it in an OAS 3.1 document, which reads the
 * keyword with the `$ref`: `{ $ref: Any, description: 'Extra keys.' }` is
 * a schema with a keyword there, and the `true` it names in an OAS 3.0
 * document, which reads nothing beside a `$ref` (`namedSchema`).
 */
export function mapValueSchema(
  schema: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): SchemaObject | null {
  const additional = schema.additionalProperties;
  const named = namedSchema(additional, componentSchemas);
  if (named && typeof named === 'object') {
    return Object.keys(named).length > 0 ? (additional as SchemaObject) : null;
  }
  const patterns = schema.patternProperties ? Object.values(schema.patternProperties) : [];
  // A boolean types no value. With no pattern to type them either, a `$ref`
  // that leads to `false` is the value schema it was (#746).
  return patterns[0] ?? (!named && isSchemaObject(additional) ? additional : null);
}

/**
 * The model for an inline object: its properties as fields, typed under
 * `name`, with its description and constraints. Shared with the named-union
 * extractor in schemas.ts, which materializes a union's inline object variants
 * exactly as the union branch below does.
 *
 * The catch-all field of its `additionalProperties` is the last field, as
 * for a component (`catchAllFieldOf`; #918). Before, only a component had
 * that field, so the same object inline at a property or as a body lost
 * the other keys, and `oagen diff` between the two spellings reported a
 * breaking change. `extractInlineObjectModels` builds the models that the
 * values of the field name.
 */
export function buildInlineModel(
  name: string,
  schema: SchemaObject,
  componentSchemas?: Record<string, SchemaObject>,
): Model {
  const requiredSet = new Set(schema.required ?? []);
  const fields: Field[] = [];
  const siblings = collectProperties(schema);

  for (const [fieldName, fieldSchema] of Object.entries(schema.properties ?? {})) {
    if (!isDeclaredProperty(fieldSchema, componentSchemas)) continue;
    fields.push(buildFieldFromSchema(fieldName, fieldSchema, name, requiredSet, componentSchemas, siblings));
  }
  const catchAll = catchAllFieldOf(name, schema, componentSchemas, siblings);
  if (catchAll) fields.push(catchAll);

  const model: Model = {
    name,
    description: schema.description,
    ...externalDocsEntry(schema.externalDocs),
    fields,
    ...deprecatedEntry(schema),
    ...constraintsEntry(schema),
    ...schemaExtensionsEntry(schema),
  };
  return copyObjectLimits(schema, withObjectLimits(model, schema, componentSchemas));
}
