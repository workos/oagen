/**
 * Reading a Schema Object's `$ref` (#539).
 *
 * The bundler never inlines internal refs (`dereference: false`), so every
 * schema `$ref` reaches the readers as written. A `$ref` is a JSON Pointer
 * (RFC 6901), and one into `components/schemas` names either a component —
 * `#/components/schemas/Pet`, exactly one token after the map — or a schema
 * deeper inside one: `#/components/schemas/Pet/properties/owner` is `Pet`'s
 * `owner` schema, `#/components/schemas/Pets/items` the array component's
 * items. Every reader that follows a schema `$ref` reads it through this one
 * module, so none takes a pointer's last token for a component's key (which
 * named a model `Owner` that nothing declared, or an unrelated component
 * `Owner`): `componentKeyOf` answers for the readers that ask which
 * component a `$ref` names, `schemaRefTarget` for the ones that follow it
 * to the schema it points at. A `$ref` into any other section of the
 * document — a Response, Parameter or Request Body Object is no Schema
 * Object, and a pointer under `paths` is not followed — names nothing here.
 *
 * Tokens are decoded as the bundler decodes them when it checks that the
 * `$ref` resolves (`unescapePointerFragment` from `@redocly/openapi-core`,
 * which `pathItemRefTarget` reads a Path Item `$ref` with too): per token,
 * the JSON Pointer escapes undone as RFC 6901 §4 says, `~1` to `/` before
 * `~0` to `~`, then the percent-escapes a `$ref` carries as a URI fragment
 * decoded (RFC 6901 §6). So `#/components/schemas/a~1b` names the key
 * `a/b`, `#/components/schemas/Pet/properties/x~1y` the property `x/y`,
 * `#/components/schemas/Pet%20Owner` the key `Pet Owner` and
 * `#/components/schemas/Note/properties/due%20date` the property `due
 * date`. The bundler keeps the `$ref` string as written, so the parser
 * decodes it itself, and in the bundler's order, so every `$ref` the
 * bundler resolved is followed to the same place here (a `%2F` decodes
 * inside its token and never splits one).
 */
import { unescapePointerFragment } from '@redocly/openapi-core';
import { discriminatorComponents } from '../ir/declared-schema.js';
import type { Constraints, ModelRef, TypeRef } from '../ir/types.js';
import type { SchemaObject } from './schemas.js';

const SCHEMA_REF_PREFIX = '#/components/schemas/';

/**
 * The reference tokens of a schema `$ref` into `components/schemas`, each
 * decoded as the bundler decodes it (`unescapePointerFragment`: the JSON
 * Pointer escapes undone, `~1` first, so `~01` is `~1` and not `/`, then
 * the percent-escapes): `['Pet']` for `#/components/schemas/Pet`, `['Pet',
 * 'properties', 'owner']` for a pointer into it, `['Pet Owner']` for
 * `#/components/schemas/Pet%20Owner`. `undefined` for a `$ref` that is not
 * a string, that points anywhere else in the document, or that ends at the
 * map itself.
 */
export function schemaRefTokens(ref: unknown): string[] | undefined {
  if (typeof ref !== 'string' || !ref.startsWith(SCHEMA_REF_PREFIX)) return undefined;
  const rest = ref.slice(SCHEMA_REF_PREFIX.length);
  return rest === '' ? undefined : rest.split('/').map(unescapePointerFragment);
}

/**
 * The `components/schemas` key a `$ref` names — the pointer is exactly
 * `#/components/schemas/<key>` — or `undefined` for a pointer deeper into a
 * component, which names a schema and no component, and for a `$ref` into
 * another section. The one test every reader that decides by key makes
 * (whether a `$ref` is to an array, primitive or enum component, the name a
 * variant or a mapping target takes), so a pointer into `Pet` is never
 * mistaken for a component named by its last token.
 */
export function componentKeyOf(ref: unknown): string | undefined {
  const tokens = schemaRefTokens(ref);
  return tokens?.length === 1 ? tokens[0] : undefined;
}

/**
 * The `$ref` that leads to the reference `tokens` (`schemaRefTokens`), in
 * the one spelling every `$ref` to that place shares: each token
 * percent-encoded, then its `~` escaped (`~0`), so reading it back gives
 * the same tokens — `#/components/schemas/Pet%20Owner` for the key `Pet
 * Owner`, however a document's own `$ref` escapes it. For a reader that
 * compares two references by the place they name
 * (`typedDeclaration`; #669), never by their text.
 */
export function schemaRefOf(tokens: readonly string[]): string {
  return SCHEMA_REF_PREFIX + tokens.map((token) => encodeURIComponent(token).split('~').join('~0')).join('/');
}

/**
 * The schema a `$ref` points at in `schemas`: the component it names by
 * key, or the schema a deeper pointer lands on inside one
 * (`schemaAtPointer`). `undefined` when the `$ref` points outside
 * `components/schemas`, at a key the map lacks, or at no schema. The
 * answer for a schema written `true` is `true` in the two spellings: a
 * component (`Any: true`), and the place where a pointer lands (#788).
 * The one walk every reader that follows a schema `$ref` makes — to merge an
 * `allOf` member's properties, read a variant's const, take a referenced
 * schema's `example` or `default` — so a pointer is followed to the schema
 * it names wherever a component ref is followed.
 */
export function schemaRefTarget(
  ref: unknown,
  schemas: Record<string, SchemaObject> | undefined,
): SchemaObject | undefined {
  const tokens = schemaRefTokens(ref);
  if (!tokens || !schemas || !Object.hasOwn(schemas, tokens[0])) return undefined;
  const component = schemas[tokens[0]];
  return component === undefined ? undefined : schemaAtPointer(component, tokens.slice(1));
}

/**
 * Keywords under which a Schema Object holds other schemas, and how: one
 * schema (`items`), a list of them indexed by position (`allOf/0`), or a map
 * of them by name (`properties/owner`). A pointer steps from one schema to
 * the next through these alone; any other token (`type`, `enum/0`,
 * `properties` with no name after it, an `x-` key) leads to no schema.
 */
const SCHEMA_KEYWORDS: ReadonlyMap<string, 'one' | 'list' | 'map'> = new Map<string, 'one' | 'list' | 'map'>([
  ['items', 'one'],
  ['additionalProperties', 'one'],
  ['unevaluatedProperties', 'one'],
  ['unevaluatedItems', 'one'],
  ['additionalItems', 'one'],
  ['contains', 'one'],
  ['propertyNames', 'one'],
  ['not', 'one'],
  ['if', 'one'],
  ['then', 'one'],
  ['else', 'one'],
  ['allOf', 'list'],
  ['oneOf', 'list'],
  ['anyOf', 'list'],
  ['prefixItems', 'list'],
  ['properties', 'map'],
  ['patternProperties', 'map'],
  ['dependentSchemas', 'map'],
  ['$defs', 'map'],
  ['definitions', 'map'],
]);

/**
 * The schema the pointer `tokens` lead to from `root`, as RFC 6901 §4
 * evaluates them — each token a key of the object at hand, or the index of
 * a list element (digits with no leading zero; `-` names nothing) — read
 * through the keywords a schema holds schemas under (`SCHEMA_KEYWORDS`), so
 * the walk lands on a Schema Object or nothing: `[]` is `root` itself,
 * `['properties', 'owner']` its `owner` property, `['allOf', '1',
 * 'properties', 'id']` the `id` of its second `allOf` member. The walk is
 * structural and never follows a `$ref` on the way: a pointer through one
 * (`Pet/properties/owner/properties/name` where `owner` is itself a `$ref`)
 * leads nowhere, as it does for any JSON Pointer evaluator; a pointer that
 * lands on a `$ref` schema is that schema, which the reader resolves in
 * turn.
 *
 * A pointer that lands on `true` gets the answer `true` (#788). `true` is
 * a schema: it admits every instance. `schemaRefTarget` gives the same
 * answer for a `$ref` that names a component written `true` (`Any:
 * true`). Thus a pointer to a schema written `true` is one more spelling
 * of that `$ref`, and every reader that follows a `$ref` reads the two
 * spellings the same: a member that says nothing of the instance, a
 * schema with no vote on `null`, a schema that declares no property.
 * Before, the answer was no schema. Each reader then read the `$ref` as
 * one that it could not follow, and the settle reported `no schema at
 * that pointer`.
 *
 * Only a schema written `true` gets that answer. The walk goes through
 * the keywords that hold schemas (`SCHEMA_KEYWORDS`). A `true` that is
 * the value of a keyword (`nullable: true`, `uniqueItems: true`) is not
 * on such a path. A `true` below a value (`const`, `default`, `example`,
 * an `x-*` key) is not on such a path.
 *
 * The answer is `undefined` for a token that names nothing, for a value
 * that is no schema (`null`, a number, a string, a list), and for a
 * pointer that continues below a boolean. The answer is `undefined` for
 * `false` also, as before: a property written `false` is no field of its
 * model (#746), and a pointer to it names no field.
 */
export function schemaAtPointer(root: SchemaObject, tokens: readonly string[]): SchemaObject | undefined {
  if (tokens.length === 0) return root;
  const landed = writtenAtPointer(root, tokens);
  return isRecord(landed) || landed === true ? (landed as SchemaObject) : undefined;
}

/**
 * What the pointer `tokens` (one at least) lead to from `root`, as the
 * document wrote it: `schemaAtPointer`'s walk, answered with whatever the
 * last step names where a schema goes — a Schema Object, a JSON Schema
 * boolean, or anything else a document holds there. `undefined` for a
 * token that names nothing, and for a step that is not the last and lands
 * on no object. The walk goes through the keywords that hold schemas
 * (`SCHEMA_KEYWORDS`) and no others. Thus a `true` in its answer is a
 * schema written `true`: `properties/<name>`, `items`, `not`, a `$defs`
 * entry. It is not a flag (`nullable: true`, `x-internal: true`) and not a
 * value (`const: true`, `enum/0`).
 */
function writtenAtPointer(root: SchemaObject, tokens: readonly string[]): unknown {
  let current: SchemaObject = root;
  for (let index = 0; index < tokens.length; index++) {
    const keyword = tokens[index];
    const holds = SCHEMA_KEYWORDS.get(keyword);
    const value: unknown = Object.hasOwn(current, keyword) ? current[keyword] : undefined;
    let next: unknown;
    if (holds === 'one') {
      next = value;
    } else if (holds === 'list' && Array.isArray(value)) {
      const token = tokens[++index];
      next =
        token !== undefined && isArrayIndex(token) && Number(token) < value.length ? value[Number(token)] : undefined;
    } else if (holds === 'map' && isRecord(value)) {
      const token = tokens[++index];
      next = token !== undefined && Object.hasOwn(value, token) ? value[token] : undefined;
    }
    if (index >= tokens.length - 1) return next;
    if (!isRecord(next)) return undefined;
    current = next as SchemaObject;
  }
  return current;
}

/**
 * What a `$ref` points at in `schemas`, as the document wrote it:
 * `schemaRefTarget`'s walk, answered with whatever is written at the place
 * the `$ref` names — the component under its key, or the value a deeper
 * pointer lands on, which is a Schema Object, a JSON Schema boolean
 * (`Never: false`, a property written `false`) or anything else a document
 * holds where a schema goes. `undefined` when the `$ref` names no place:
 * it points outside `components/schemas`, at a key the map lacks, or
 * through a token that names nothing. For the reader that asks what is
 * written there before it asks for a schema (`namedSchema`, which
 * `isDeclaredProperty` answers from): `schemaRefTarget` answers a pointer
 * that lands on `false`, or on a value that is no schema, as it answers
 * one that lands nowhere.
 */
export function schemaRefValue(ref: unknown, schemas: Record<string, SchemaObject> | undefined): unknown {
  const tokens = schemaRefTokens(ref);
  if (!tokens || !schemas || !Object.hasOwn(schemas, tokens[0])) return undefined;
  const component: unknown = schemas[tokens[0]];
  if (tokens.length === 1) return component;
  return isRecord(component) ? writtenAtPointer(component as SchemaObject, tokens.slice(1)) : undefined;
}

/** Whether `token` is an array index as RFC 6901 §4 spells one: `0`, or digits with no leading zero. */
function isArrayIndex(token: string): boolean {
  if (token === '0') return true;
  if (token === '' || token[0] === '0') return false;
  for (const char of token) if (char < '0' || char > '9') return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The model references `schemaToTypeRef` builds for a `$ref` that names no
 * component — a pointer deeper into one, or a `$ref` into another section
 * — each named by the `$ref` as written, a name no model can have. What
 * such a site is typed as is the type the parser gives the schema where it
 * stands (`Pet.owner`'s field type for `Pet/properties/owner`), which no
 * reader knows until every model is built, so the reference is settled
 * once they are (`resolveSchemaPointers`), in place, and until then it is
 * marked here: a merge pass never repoints it (no model carries its name),
 * and a copy keeps the mark (`cloneTypeRef`).
 */
const pendingSchemaRefs = new WeakSet<ModelRef>();

/** A reference to be settled by `resolveSchemaPointers`, named by the `$ref` it was built from. */
export function pendingSchemaRef(ref: string): ModelRef {
  const pending: ModelRef = { kind: 'model', name: ref };
  pendingSchemaRefs.add(pending);
  return pending;
}

/** Whether `ref` is a reference `resolveSchemaPointers` has yet to settle. */
export function isPendingSchemaRef(ref: ModelRef): boolean {
  return pendingSchemaRefs.has(ref);
}

/** Mark `ref` as pending: for a copy of a pending reference (`cloneTypeRef`), which a structural clone would leave unmarked. */
export function markPendingSchemaRef(ref: ModelRef): void {
  pendingSchemaRefs.add(ref);
}

/** Forget the mark once `ref` is settled into the type the pointer names. */
export function settlePendingSchemaRef(ref: ModelRef): void {
  pendingSchemaRefs.delete(ref);
}

/**
 * The limits of the site a pending reference was built at — what is
 * written beside the `$ref`, with the wrapper's or `allOf` members' around
 * it, read as `schemaConstraints` reads any site (#545) — kept until the
 * reference is settled, since no `ModelRef` carries limits: the settled
 * type then carries them conjoined with the pointed schema's own, as a
 * `$ref` to a primitive component carries the component's conjoined with
 * the site's, and the field or parameter reads the same
 * (`resolveSchemaPointers`; #545 review). A copy of a pending reference
 * keeps them (`cloneTypeRef`).
 */
const pendingSiteLimits = new WeakMap<ModelRef, Constraints>();

/** Record `limits` as what the site of the pending `ref` writes around it, in place of any recorded before; a wrapper's reading is conjoined with its branch's by the caller (`withTypeConstraints`), since it leaves a `$ref` branch out. */
export function recordPendingSiteLimits(ref: ModelRef, limits: Constraints | undefined): void {
  if (limits) pendingSiteLimits.set(ref, limits);
  else pendingSiteLimits.delete(ref);
}

/** The limits recorded for the site of the pending `ref`, `undefined` when it writes none. */
export function pendingSiteLimitsOf(ref: ModelRef): Constraints | undefined {
  return pendingSiteLimits.get(ref);
}

/**
 * The `format` of the site a pending reference was built at — what is
 * written beside the `$ref`, or in the wrapper or the `allOf` members
 * around it, read at the places the site's limits are (`schemaFormat`;
 * #745) — kept until the reference is settled, as the site's limits are
 * (`pendingSiteLimits`): the type the site settles into takes it where
 * that type has none of its own, as a `$ref` to a primitive component
 * typed without a format takes the one written beside the reference
 * (`resolveSchemaPointers`). A copy of a pending reference keeps it
 * (`cloneTypeRef`).
 */
const pendingSiteFormats = new WeakMap<ModelRef, string>();

/** Record `format` as what the site of the pending `ref` writes around it, in place of any recorded before; `undefined` forgets it. The caller records the format written nearest the reference alone (`withTypeFormat`). */
export function recordPendingSiteFormat(ref: ModelRef, format: string | undefined): void {
  if (format !== undefined) pendingSiteFormats.set(ref, format);
  else pendingSiteFormats.delete(ref);
}

/** The `format` recorded for the site of the pending `ref`, `undefined` when it writes none. */
export function pendingSiteFormatOf(ref: ModelRef): string | undefined {
  return pendingSiteFormats.get(ref);
}

/**
 * The pending references whose site vetoes `null`: each is the member an
 * `allOf` that vetoes `null` is read as (`withoutVetoedNull`; #716), so
 * the type it is settled to admits none, whatever the schema the pointer
 * lands on admits — `{ allOf: [{ $ref: '#/components/schemas/Holder/
 * properties/name' }, { not: { type: 'null' } }] }` over a nullable `name`
 * is the bare `string`, as the same `allOf` around a `$ref` to a nullable
 * component is the bare component. The type builder cannot take the
 * `nullable` wrapper off a reference that has no type yet, so the veto is
 * kept here until the reference is settled (`resolveSchemaPointers`), as
 * the site's limits are (`pendingSiteLimits`). A copy of a pending
 * reference keeps it (`cloneTypeRef`).
 */
const pendingNullVetoes = new WeakSet<ModelRef>();

/** Record whether the site of the pending `ref` vetoes `null` (`pendingNullVetoes`). */
export function recordPendingNullVeto(ref: ModelRef, vetoed: boolean): void {
  if (vetoed) pendingNullVetoes.add(ref);
  else pendingNullVetoes.delete(ref);
}

/** Whether the site of the pending `ref` vetoes `null` (`pendingNullVetoes`). */
export function pendingNullVetoed(ref: ModelRef): boolean {
  return pendingNullVetoes.has(ref);
}

/**
 * The entries of a discriminator `mapping` whose target is a pointer
 * deeper into a component (`#/components/schemas/Zoo/properties/dog`;
 * #539 review, #619), each to be written as the model the schema it
 * points at is built as once every model is. Such a target names no
 * component — the bundler rewrites one to a component it hoists the schema
 * into, and that rewrite is undone before the parser reads the document
 * (`loadAndBundleSpec`), so the entry reaches the parser as written — and
 * the model it names is known only once the models are built: `ZooDog`
 * for the variant written as that pointer, and `ShelterDog`, the model
 * `Shelter.dog` is built as, for a target outside the variants
 * (`Shelter/properties/dog`). So a site that builds a discriminated union
 * — a named union, an inline one, an allOf+oneOf dispatcher — records each
 * such entry here (`deferMappingEntry`): against the variant's own
 * reference when the target's schema is a pointer variant's, matched by
 * identity (`deferPointerMappingEntries`), else against a pending
 * reference of the target's own (`pendingSchemaRef`). Once
 * `resolveSchemaPointers` has settled the variants, it settles each
 * target's own reference at the mapping site and writes every entry as the
 * model its reference names (`settleDeferredMappingEntries`). A copy of the
 * union carries its entries with its copied variants, and a copy of each
 * reference of a target's own (`carryDeferredMappingEntries`, from
 * `cloneTypeRef`). An entry the document did not write is deferred the same
 * way: the one a mapping derived from the variants' consts holds for a
 * variant written as such a pointer (`dog` for the variant
 * `Shelter/properties/dog` pinning `kind: dog`), which is that very entry
 * (`derivedMappings`; #682). Keyed by the mapping object, so a mapping the
 * IR no longer holds is forgotten with it.
 */
interface DeferredMappingEntry {
  /** The discriminator value whose entry is deferred. */
  value: string;
  /** The reference the entry follows: the pointer variant, or its nullable wrapper, as the union holds it — or, for a target outside the variants, a pending reference of the target's own. */
  variant: TypeRef;
}

const deferredMappingEntries = new WeakMap<Record<string, string>, DeferredMappingEntry[]>();

/** Record that `mapping`'s entry for `value` follows `variant` — a pointer variant to be settled, or a pending reference of the target's own — and is to be written as the model it settles to. */
export function deferMappingEntry(mapping: Record<string, string>, value: string, variant: TypeRef): void {
  const entries = deferredMappingEntries.get(mapping) ?? [];
  entries.push({ value, variant });
  deferredMappingEntries.set(mapping, entries);
}

/**
 * The mappings a union derived from its variants' consts — under the
 * `discriminator` keyword with no `mapping:` (`'keyword'`), or with no
 * keyword at all (`'implicit'`) — while one of their entries is a pointer
 * variant's, deferred like an explicit entry naming that pointer (#682). A
 * derived mapping names models alone, and whether a pointer variant is one
 * is known only once it is settled: one that settles to a model names it,
 * and one that settles to anything else is unnamed, so the union derives
 * nothing, as it does beside any unnamed variant
 * (`resolveSchemaPointers` withdraws the mapping: `{}` under the keyword,
 * no discriminator without it). An explicit mapping is the document's own
 * and is never withdrawn: its entry is left as written. Keyed by the
 * mapping object, as the deferred entries are.
 */
const derivedMappings = new WeakMap<Record<string, string>, DerivedMappingSource>();

/** How a derived mapping came to be: under the `discriminator` keyword with no `mapping:`, or with no keyword (the implicit discriminator). */
export type DerivedMappingSource = 'keyword' | 'implicit';

/** Record that `mapping` was derived from the union's variants (`derivedMappings`), a pointer variant's entry among them. */
export function markDerivedMapping(mapping: Record<string, string>, source: DerivedMappingSource): void {
  derivedMappings.set(mapping, source);
}

/** How `mapping` was derived (`markDerivedMapping`); `undefined` for the document's own mapping, and for a derived one with no pointer variant's entry. */
export function derivedMappingSource(mapping: Record<string, string> | undefined): DerivedMappingSource | undefined {
  return mapping === undefined ? undefined : derivedMappings.get(mapping);
}

/**
 * Carry the deferred entries of `from`'s mapping onto `to`'s, each against
 * the copy of its variant at the same position, or against a copy of its
 * own reference (`copy`) for a target outside the variants — for
 * `cloneTypeRef`, which copies a union's variants and mapping alike, so
 * the copy's entries settle with the copy's references and follow their
 * renames, never the original's. A derived mapping's copy is a derived
 * mapping (`markDerivedMapping`), withdrawn as the original is.
 */
export function carryDeferredMappingEntries(
  from: { variants: readonly TypeRef[]; mapping: Record<string, string> },
  to: { variants: readonly TypeRef[]; mapping: Record<string, string> },
  copy: (ref: TypeRef) => TypeRef,
): void {
  for (const { value, variant } of deferredMappingEntries.get(from.mapping) ?? []) {
    const index = from.variants.indexOf(variant);
    const carried = index >= 0 ? to.variants[index] : copy(variant);
    if (carried !== undefined) deferMappingEntry(to.mapping, value, carried);
  }
  const components = discriminatorComponents.get(from.mapping);
  if (components) discriminatorComponents.set(to.mapping, { ...components, variants: to.variants });
  const source = derivedMappings.get(from.mapping);
  if (source !== undefined) derivedMappings.set(to.mapping, source);
}

/**
 * Write every deferred entry of `mapping` whose reference has settled to a
 * model — directly or under its nullable wrapper — as that model's name,
 * and forget the entries. A variant's reference, and a redirected inline
 * variant's (`deferPointerMappingEntries`), is settled by the walk before
 * this runs; a reference of a target's own — one outside the variants —
 * is still pending, and is settled here through `settleTarget`, at the
 * mapping site. An entry whose reference settled to no model — a pointer
 * to a string, or one that led nowhere, which the warning said — is left
 * as written; where the mapping is one the union derived
 * (`derivedMappingSource`), the caller withdraws it instead, since a
 * derived mapping names models alone. Returns every entry's reference, as the type it settled
 * into, so the caller can hand the models among them over with the union
 * (`attachSharedRefs`) when the union does not hold them as variants: a
 * rename of such a model then reaches its entries as it reaches a
 * variant's. Run once the variants are settled (`resolveSchemaPointers`).
 */
export function settleDeferredMappingEntries(
  mapping: Record<string, string> | undefined,
  settleTarget: (target: ModelRef, value: string) => void,
): TypeRef[] {
  const references: TypeRef[] = [];
  if (mapping === undefined) return references;
  const entries = deferredMappingEntries.get(mapping);
  if (entries === undefined) return references;
  deferredMappingEntries.delete(mapping);
  for (const { value, variant } of entries) {
    if (variant.kind === 'model' && isPendingSchemaRef(variant)) settleTarget(variant, value);
    references.push(variant);
    const model = settledVariantModel(variant);
    if (model !== undefined && Object.hasOwn(mapping, value)) mapping[value] = model.name;
  }
  return references;
}

/** The model `variant` names, directly or under its nullable wrapper, once settled; `undefined` while pending or for any other type. */
function settledVariantModel(variant: TypeRef): ModelRef | undefined {
  if (variant.kind === 'nullable') return settledVariantModel(variant.inner);
  return variant.kind === 'model' && !isPendingSchemaRef(variant) ? variant : undefined;
}

/** Whether `variant`, directly or under its nullable wrapper, is a reference `resolveSchemaPointers` has yet to settle. */
export function isPendingVariant(variant: TypeRef): boolean {
  if (variant.kind === 'nullable') return isPendingVariant(variant.inner);
  return variant.kind === 'model' && isPendingSchemaRef(variant);
}

/**
 * `type` as a site that vetoes `null` admits it (`withoutVetoedNull`;
 * #716): without the `nullable` wrapper it is under, and, where it is a
 * union, without the wrapper any of its variants is under, at any depth of
 * unions, since a union admits `null` through every variant that does —
 * `nullable<string> | integer` is `string | integer`, and `Cat | Dog` over
 * two nullable components is no `nullable<Cat> | nullable<Dog>` (Greptile,
 * #726: the wrapper was taken off the type alone, so a union kept the
 * `null` a variant admits). What a type nests is not the value itself and
 * keeps its own: an array's items, a map's values, a model's fields. A
 * reference still pending has no type to take a wrapper off, and is marked
 * for the pass that settles it (`recordPendingNullVeto`).
 *
 * A union's variants are rewritten in place: the union is this site's own,
 * built for it or cloned into it, and stays the object, with the list, a
 * discriminator's deferred mapping entries were recorded against. An entry
 * recorded against a variant's nullable wrapper — a variant written
 * `oneOf: [{ $ref: <pointer> }, { type: 'null' }]` that the mapping names
 * — follows the variant that takes the wrapper's place, so a copy of the
 * union still carries the entry with its own variant
 * (`carryDeferredMappingEntries` finds it by position; Greptile, #726: the
 * entry kept following the wrapper the union no longer held, and a copy
 * made before the pointers settle carried it as a target outside the
 * variants, which no pass settles under a wrapper).
 */
export function withoutNull(type: TypeRef): TypeRef {
  let bare = type;
  while (bare.kind === 'nullable') bare = bare.inner;
  if (bare.kind === 'model' && isPendingSchemaRef(bare)) recordPendingNullVeto(bare, true);
  if (bare.kind === 'union') {
    const { variants } = bare;
    const entries = bare.discriminator ? (deferredMappingEntries.get(bare.discriminator.mapping) ?? []) : [];
    variants.forEach((variant, index) => {
      const admitted = withoutNull(variant);
      if (admitted === variant) return;
      variants[index] = admitted;
      for (const entry of entries) if (entry.variant === variant) entry.variant = admitted;
    });
  }
  return bare;
}
