import { isCatchAllField } from '../ir/body-field.js';
import { catchAllFields, indexed } from './source-indices.js';
import type { Field, Model, TypeRef, UnionType } from '../ir/types.js';
import { assertNever, sameArrayPrefix } from '../ir/types.js';
import type { Change, FieldChange, ModelModified, ModelRemoved, ModelRenamed, VariantChange } from './types.js';
import { MODEL_MODIFIED, WHOLE, classified, flagParts, listParts } from './breaking-parts.js';
import {
  classifyConstraintsChange,
  classifyFieldChange,
  constraintsDetails,
  defaultShift,
  deprecationDetails,
  deprecationFlip,
  descriptionShift,
  extensionsShift,
} from './classify.js';
import { constraintsShift, constraintsSides, pairVariants } from './constraints.js';
import { effectiveDiscriminator, matchingDiscriminators } from './discriminator.js';
import type { DirectionIndex, ModelDirection } from './direction.js';
import { directionOf } from './direction.js';
import type { Renames } from './renames.js';
import {
  compatibleTupleChange,
  oneShape,
  renamedFieldType,
  type DocumentShapes,
  type DocumentTypes,
} from './shapes.js';

/**
 * `directions` (from `buildDirectionIndex`) lets requiredness, default and limits
 * changes be judged against the side of the wire each model is used on. Omit
 * it and every model is treated as unknown-direction, i.e. the conservative
 * classification.
 *
 * `shapes` (from `documentTypes`) lets `diffFields` read a field type
 * through to its shape (#867). Without `shapes`, `diffFields` compares a
 * field type by name only.
 *
 * `renames` (the `models` of `detectRenames`) gives the models that only
 * changed their name (#868). Each is one `model-renamed` change, in the
 * place of the `model-removed` of the old name, and the new name has no
 * `model-added`. Without `renames`, each such model is a `model-removed`
 * and a `model-added`.
 */
export function diffModels(
  oldModels: Model[],
  newModels: Model[],
  directions?: DirectionIndex,
  shapes?: DocumentShapes,
  renames?: Renames['models'],
): Change[] {
  const changes: Change[] = [];
  const oldByName = new Map(oldModels.map((m) => [m.name, m]));
  const newByName = new Map(newModels.map((m) => [m.name, m]));
  const renamedTo = new Set(renames?.values());

  for (const [name] of newByName) {
    if (!oldByName.has(name) && !renamedTo.has(name)) {
      changes.push({ kind: 'model-added', name, classification: 'additive' });
    }
  }

  for (const [name] of oldByName) {
    if (newByName.has(name)) continue;
    const newName = renames?.get(name);
    changes.push(
      newName === undefined
        ? classified<ModelRemoved>({ kind: 'model-removed', name }, WHOLE)
        : classified<ModelRenamed>({ kind: 'model-renamed', oldName: name, newName }, WHOLE),
    );
  }

  for (const [name, newModel] of newByName) {
    const oldModel = oldByName.get(name);
    if (!oldModel) continue;

    const direction = directionOf(directions, name);
    const fieldChanges = diffFields(oldModel, newModel, direction, shapes);
    const variantChanges = diffVariants(oldModel, newModel, direction);
    // A flipped flag alone is a change: nothing the model's callers compile
    // against moves, but a changelog has to say it.
    const deprecation = deprecationFlip(oldModel, newModel);
    // So is a change to the model's own extensions, which are not shape
    // either; the flag is present only when they differ (`extensionsShift`).
    const extensions = extensionsShift(oldModel, newModel);
    // And to the model's own description: the text an emitter writes beside
    // the type (`descriptionShift`).
    const description = descriptionShift(oldModel, newModel);
    // And so is one to the model's own limits — an object schema's
    // `minProperties`, `maxProperties` and `dependentRequired`, a named
    // union's keywords — judged by direction as a field's are (#599).
    const limits = constraintsShift(oldModel, newModel);
    const limitsBreaking =
      limits !== undefined &&
      classifyConstraintsChange(limits.tightened, direction, limits.widensResponse) === 'breaking';
    if (fieldChanges.length > 0 || variantChanges.length > 0 || deprecation || extensions || description || limits) {
      // What makes the model breaking, part by part: its own limits, each
      // field change and each variant change that breaks. The
      // classification is read from this list (`classified`), and an
      // approval names its entries (#754).
      const parts = [
        ...flagParts({ constraintsChanged: limitsBreaking }),
        ...listParts(MODEL_MODIFIED, 'fieldChanges', fieldChanges),
        ...listParts(MODEL_MODIFIED, 'variantChanges', variantChanges),
      ];
      changes.push(
        classified<ModelModified>(
          {
            kind: 'model-modified',
            name,
            fieldChanges,
            ...(variantChanges.length > 0 ? { variantChanges } : {}),
            deprecatedChanged: deprecation !== undefined,
            ...deprecation,
            ...(extensions ? { extensionsChanged: true, ...extensions } : {}),
            ...(description ? { descriptionChanged: true, ...description } : {}),
            ...(limits
              ? {
                  constraintsChanged: true,
                  ...constraintsSides(limits),
                  details: constraintsDetails(limits, direction),
                }
              : {}),
          },
          parts,
        ),
      );
    }
  }

  return changes;
}

/** What `diffVariants` reads of a union: a named union's `Model`, or an inline `UnionType`. */
type UnionSource = Pick<Model, 'variants' | 'discriminator'> & Pick<UnionType, 'compositionKind'>;

/**
 * Changes to a named union's `variants` and `discriminator`. A variant is
 * matched by type equality (`typeRefsEqual`), not by position, so reordering
 * reports nothing. A model whose `variants` is absent while its discriminator
 * mapping names its variants (an allOf+oneOf dispatcher) is read as a union of
 * the mapping's targets (`dispatchedVariants`), so both forms report alike.
 *
 * An added variant is additive from either side of the wire: a caller may now
 * construct it but need not, and a reader may now receive it — no direction
 * is consulted, as one is for a value an enum gains
 * (`classifyEnumValueAdded`; #762); a required field the union model
 * itself gains is judged by `diffFields` on its own, by direction. A removed
 * variant is breaking, since callers may construct or match it.
 *
 * A mapping entry that comes with an added variant — a new key whose target is
 * a model no variant of the old union names, under any wrapper — or goes with
 * a removed one is part of that variant's change: it is carried as the variant
 * entry's `details` (`mapping added for 'bird'`, `mapping removed for 'dog'`),
 * not reported on its own, so a variant added to a discriminated union is
 * additive whether the spec writes the `mapping` or the parser derives it
 * (`diffMapping`). Every other discriminator change is breaking, since it
 * changes how an existing payload is dispatched: the discriminator added,
 * removed or moved to another property, a key retargeted, a key added for a
 * model the old union already dispatched to (bare or wrapped: `nullable<Cat>`
 * added beside `Cat` brings no new model, so a key for `Cat` added with it is
 * an alias) or for no variant, or a key removed while its model stays. So is a
 * change of composition keyword between two unions (`anyOf` → `oneOf` rejects
 * values that match more than one branch; the reverse loosens what callers may
 * receive). A model that gains or loses `variants` altogether reports each
 * variant added or removed, not a composition change. An inline union is read
 * the same way (`addedUnionVariants`).
 *
 * A kept variant whose type carries other limits — a primitive variant's
 * `pattern`, an array variant's items' `maxLength` — is a
 * `variant-constraints-changed` entry, since `typeRefsEqual` passes over
 * limits (#599): the new variants are paired with the old as `pairVariants`
 * pairs them (by type, or as a union the old one only widened, the same
 * limits preferred, so a reorder of two variants of one type reports
 * nothing), and each pair's limits are compared at every level of the type
 * (`constraintsShift`) and judged by `direction` as a field's are
 * (`classifyConstraintsChange`): breaking when tightened on a union that is
 * not response-only, additive otherwise. So an inline-union variant that
 * gained a variant is reported removed and added, as it always was, and —
 * when a variant it kept carries other limits — re-limited beside them. A
 * model variant carries none (the model's own are compared with the model).
 * `addedUnionVariants` passes `limits: false`, since it reads none of these
 * entries and the pairing would otherwise read the widening it is deciding
 * once more at every level (Greptile, #659 review round 1).
 */
function diffVariants(
  oldModel: UnionSource,
  newModel: UnionSource,
  direction: ModelDirection = 'unknown',
  limits = true,
): VariantChange[] {
  const changes: VariantChange[] = [];
  const oldVariants = dispatchedVariants(oldModel);
  const newVariants = dispatchedVariants(newModel);

  if (oldModel.compositionKind && newModel.compositionKind && oldModel.compositionKind !== newModel.compositionKind) {
    changes.push({
      kind: 'composition-changed',
      variant: newModel.compositionKind,
      classification: 'breaking',
      details: `composition changed from '${oldModel.compositionKind}' to '${newModel.compositionKind}'`,
    });
  }

  const added = newVariants.filter((variant) => !oldVariants.some((v) => typeRefsEqual(v, variant)));
  const removed = oldVariants.filter((variant) => !newVariants.some((v) => typeRefsEqual(v, variant)));

  const oldDisc = effectiveDiscriminator(oldModel.discriminator);
  const newDisc = effectiveDiscriminator(newModel.discriminator);
  // The mapping is compared entry by entry only while both sides dispatch on
  // the same property; a discriminator added, removed or moved is one change.
  const mapping =
    oldDisc && newDisc && oldDisc.property === newDisc.property
      ? diffMapping(oldDisc.mapping, newDisc.mapping, oldVariants, newVariants)
      : { added: new Map<string, string[]>(), removed: new Map<string, string[]>(), changed: [] };

  // Parent dispatch changes the tags an SDK reads or writes, without
  // changing the parent's validation variants. Report one mapping change
  // so an added response tag can be approved as a discriminator change.
  if (oldDisc && newDisc && oldDisc.property === newDisc.property && oldDisc.allOfParent && newDisc.allOfParent) {
    const keys = [
      ...mapping.changed,
      ...[...mapping.added.values()].flat(),
      ...[...mapping.removed.values()].flat(),
    ].sort();
    if (!keys.length) return changes;
    const breaking =
      mapping.changed.length > 0 ||
      (mapping.added.size > 0 && direction !== 'request') ||
      (mapping.removed.size > 0 && direction !== 'response');
    changes.push({
      kind: 'discriminator-changed',
      variant: newDisc.property,
      classification: breaking ? 'breaking' : 'additive',
      details: `mapping changed for ${quoteKeys(keys)}`,
    });
    return changes;
  }

  changes.push(...variantEntries('added', added, newVariants, newDisc, mapping.added));
  changes.push(...variantEntries('removed', removed, oldVariants, oldDisc, mapping.removed));

  if (oldDisc || newDisc) {
    if (!oldDisc || !newDisc) {
      changes.push({
        kind: 'discriminator-changed',
        variant: (newDisc ?? oldDisc)!.property,
        classification: 'breaking',
        details: newDisc ? 'discriminator added' : 'discriminator removed',
      });
    } else if (oldDisc.property !== newDisc.property) {
      changes.push({
        kind: 'discriminator-changed',
        variant: newDisc.property,
        classification: 'breaking',
        details: `property changed from '${oldDisc.property}' to '${newDisc.property}'`,
      });
    } else if (mapping.changed.length > 0) {
      changes.push({
        kind: 'discriminator-changed',
        variant: newDisc.property,
        classification: 'breaking',
        details: `mapping changed for ${quoteKeys(mapping.changed)}`,
      });
    }
  }

  if (!limits) return changes;
  for (const [i, old] of pairVariants(oldVariants, newVariants)) {
    const variant = newVariants[i];
    const shift = constraintsShift({ type: old }, { type: variant });
    if (!shift) continue;
    changes.push(
      indexed<VariantChange>(
        {
          kind: 'variant-constraints-changed',
          variant: variantLabel(variant),
          classification: classifyConstraintsChange(shift.tightened, direction, shift.widensResponse),
          ...constraintsSides(shift),
          details: constraintsDetails(shift, direction),
        },
        oldVariants.indexOf(old),
        i,
      ),
    );
  }

  return changes;
}

/**
 * The variants a model dispatches to: its `variants` when it has them, else —
 * for an allOf+oneOf dispatcher, whose `variants` is absent and whose
 * `discriminator.mapping` alone names them — one model ref per distinct
 * mapping target, in mapping order. A model with neither has none.
 */
function dispatchedVariants(model: UnionSource): TypeRef[] {
  if (model.variants) return model.variants;
  const names = new Set(Object.values(model.discriminator?.mapping ?? {}));
  return [...names].map((name) => ({ kind: 'model', name }));
}

/**
 * The model names a discriminator mapping can dispatch `ref` to: the model
 * itself, or the models under a nullable or multi-type variant's wrapper (the
 * parser keeps the wrapper around the model it extracts for such a variant).
 * A primitive, enum, literal, array or map variant is never a mapping target.
 */
function variantModelNames(ref: TypeRef): string[] {
  switch (ref.kind) {
    case 'model':
      return [ref.name];
    case 'nullable':
      return variantModelNames(ref.inner);
    case 'union':
      return ref.variants.flatMap(variantModelNames);
    case 'primitive':
    case 'enum':
    case 'literal':
    case 'array':
    case 'map':
      return [];
  }
  return assertNever(ref);
}

/** How the two mappings of one discriminator property differ, each key read once. */
interface MappingDiff {
  /** Keys the new mapping adds for a model no old variant names, by that model's name. */
  added: Map<string, string[]>;
  /** Keys the old mapping had for a model no new variant names, by that model's name. */
  removed: Map<string, string[]>;
  /** Keys added, removed or retargeted on their own, sorted: each changes how an existing payload is dispatched. */
  changed: string[];
}

/**
 * Compare two mappings key by key and sort each differing key into the
 * variant addition or removal it belongs to, or into `changed`. Whether a
 * model is new is decided on its name after every wrapper is flattened on both
 * sides (`variantModelNames`), not on the variant's type: `nullable<Cat>`
 * added beside a kept `Cat` is a new variant but no new model, so a key for
 * `Cat` added with it is an alias and `changed`. A key only the new mapping has
 * belongs to an addition when its target names a model no old variant names;
 * a key only the old mapping has belongs to a removal when its target names a
 * model no new variant names; a key on both sides with different targets, or
 * on one side for a model the other side still dispatches to (or for no
 * variant), is `changed`. Keys are visited sorted, so the lists are
 * deterministic whatever the document order.
 */
function diffMapping(
  oldMapping: Record<string, string>,
  newMapping: Record<string, string>,
  oldVariants: readonly TypeRef[],
  newVariants: readonly TypeRef[],
): MappingDiff {
  const oldNames = new Set(oldVariants.flatMap(variantModelNames));
  const newNames = new Set(newVariants.flatMap(variantModelNames));
  const addedNames = new Set([...newNames].filter((name) => !oldNames.has(name)));
  const removedNames = new Set([...oldNames].filter((name) => !newNames.has(name)));
  const diff: MappingDiff = { added: new Map(), removed: new Map(), changed: [] };
  const push = (into: Map<string, string[]>, name: string, key: string): void => {
    into.set(name, [...(into.get(name) ?? []), key]);
  };
  // Own keys only, so a value spelled like an inherited property
  // (`constructor`) on one side is compared against nothing, not against
  // `Object.prototype`'s.
  const own = (mapping: Record<string, string>, key: string): string | undefined =>
    Object.hasOwn(mapping, key) ? mapping[key] : undefined;
  const keys = [...new Set([...Object.keys(oldMapping), ...Object.keys(newMapping)])].sort();
  for (const key of keys) {
    const oldTarget = own(oldMapping, key);
    const newTarget = own(newMapping, key);
    if (oldTarget === newTarget) continue;
    if (oldTarget === undefined && newTarget !== undefined && addedNames.has(newTarget)) {
      push(diff.added, newTarget, key);
    } else if (newTarget === undefined && oldTarget !== undefined && removedNames.has(oldTarget)) {
      push(diff.removed, oldTarget, key);
    } else {
      diff.changed.push(key);
    }
  }
  return diff;
}

/**
 * A variant's discriminator describes all values that select its models on
 * that side of the diff. Its `details` describe only the keys that came or
 * went with it. For instance, a retargeted key selects the new variant but
 * the dispatch change is reported separately by `discriminator-changed`.
 */
function variantEntries(
  change: 'added' | 'removed',
  variants: readonly TypeRef[],
  all: readonly TypeRef[],
  discriminator: Model['discriminator'],
  moved: ReadonlyMap<string, string[]>,
): VariantChange[] {
  if (variants.length === 0) return [];
  const byModel = new Map<string, string[]>();
  for (const [value, model] of Object.entries(discriminator?.mapping ?? {})) {
    const values = byModel.get(model);
    if (values) values.push(value);
    else byModel.set(model, [value]);
  }
  return variants.map((variant) => {
    const names = variantModelNames(variant);
    const keys = (index: ReadonlyMap<string, string[]>) =>
      [...new Set(names.flatMap((name) => index.get(name) ?? []))].sort();
    const values = keys(byModel);
    const changed = keys(moved);
    const index = all.indexOf(variant);
    return indexed<VariantChange>(
      {
        kind: `variant-${change}`,
        variant: variantLabel(variant),
        classification: change === 'added' ? 'additive' : 'breaking',
        ...(discriminator && values.length > 0
          ? { discriminator: { property: discriminator.property, value: values.length === 1 ? values[0] : values } }
          : {}),
        ...(changed.length > 0 ? { details: `mapping ${change} for ${quoteKeys(changed)}` } : {}),
      },
      change === 'removed' ? index : undefined,
      change === 'added' ? index : undefined,
    );
  });
}

function quoteKeys(keys: readonly string[]): string {
  return keys.map((k) => `'${k}'`).join(', ');
}

/**
 * The labels of the variants an inline union gained (`Bird`, `integer`), when
 * that is all that changed between `oldType` and `newType`; `undefined` when
 * they are not two such unions (#428). Both are unions, or the same
 * `nullable`, array or map wrapper around two, and the new union is the old
 * one with variants inserted: the old variants in their order — an inline
 * union is otherwise compared as one type, variant by variant in order
 * (`typeRefsEqual`), so a reorder or a repeat is not this — and every other
 * variant one no old variant is. An old variant is still there when the
 * variant in its place is the same — composition keyword included, through
 * every wrapper and nested union (`sameCompositionKinds`), which
 * `typeRefsEqual` alone passes over — or is itself a union, bare or under the
 * same wrapper, that only gained variants by this same rule: a union that
 * widens a variant which is itself a union is still only a widening, and
 * what the inner union gained is listed with what the outer one did, in
 * order (#458 review). The composition keyword is the same, and what else
 * moved is judged as for a named union (`diffVariants`): a mapping key the
 * new variants bring — an inner union's included, since a target is new when
 * no old variant names it under any wrapper — is part of their addition,
 * while the discriminator added, removed, moved or remapped for an old
 * variant is not a widening. Nor is a member added to an `allOf`, which
 * narrows it. Such a change is additive as a named union's `variant-added`
 * is, from either side of the wire: a caller may send the new variant but
 * need not, and a reader may receive it. A kept
 * variant whose limits moved is still kept: `typeRefsEqual` passes over
 * limits, this reads none (`diffVariants` is called with `limits: false`),
 * and `diffFields` reports them beside the widening as a
 * `field-constraints-changed` entry (#599), a kept variant of a widened
 * inner union included (`pairVariants` pairs the two unions).
 */
export function addedUnionVariants(oldType: TypeRef, newType: TypeRef): string[] | undefined {
  if (oldType.kind === 'nullable' && newType.kind === 'nullable') {
    return addedUnionVariants(oldType.inner, newType.inner);
  }
  if (oldType.kind === 'array' && newType.kind === 'array') {
    if (!sameArrayPrefix(oldType, newType, (a, b) => typeRefsEqual(a, b) && sameCompositionKinds(a, b)))
      return undefined;
    return addedUnionVariants(oldType.items, newType.items);
  }
  if (oldType.kind === 'map' && newType.kind === 'map') {
    return addedUnionVariants(oldType.valueType, newType.valueType);
  }
  if (oldType.kind !== 'union' || newType.kind !== 'union') return undefined;
  // The same keyword, written or not on both sides: `diffVariants` compares
  // two written ones only, and the request-body parser writes none on a
  // `oneOf`, so `anyOf` beside it would pass for no change.
  if (oldType.compositionKind !== newType.compositionKind || oldType.compositionKind === 'allOf') return undefined;
  const added: string[] = [];
  let kept = 0;
  let widened = 0;
  for (const variant of newType.variants) {
    const old = oldType.variants[kept];
    // The next old variant, in its place as it was (nothing gained) or
    // widened by this same rule (what its inner union gained). `typeRefsEqual`
    // passes over a union's composition keyword, so it is read beside it: an
    // `anyOf: [Dog, Fish]` become `oneOf: [Dog, Fish]` is neither the same
    // variant nor a widening (Greptile).
    const gained =
      old === undefined
        ? undefined
        : typeRefsEqual(old, variant) && sameCompositionKinds(old, variant)
          ? []
          : addedUnionVariants(old, variant);
    if (gained) {
      kept++;
      if (gained.length > 0) widened++;
      added.push(...gained);
    } else if (oldType.variants.some((o) => typeRefsEqual(o, variant))) {
      return undefined;
    } else {
      added.push(variantLabel(variant));
    }
  }
  if (kept < oldType.variants.length || added.length === 0) return undefined;
  // The discriminator and its mapping, judged by the named-union rules on the
  // two unions as written, so a key an inner union's new variant brings is
  // for a model no old variant names. A widened variant shows up there as its
  // old form removed and its new form added, one removal per widening, both
  // accounted for above; any other entry is a change this is not.
  const changes = diffVariants(oldType, newType, 'unknown', false);
  const removed = changes.filter((change) => change.kind === 'variant-removed').length;
  if (removed !== widened) return undefined;
  if (changes.some((change) => change.kind !== 'variant-added' && change.kind !== 'variant-removed')) return undefined;
  return added;
}

/**
 * Whether two types `typeRefsEqual` reads as one carry the same composition
 * keyword on every union in them, through each `nullable`, array or map
 * wrapper and each nested union: `typeRefsEqual` compares a union by its
 * variants and discriminator alone, and a keyword change is no widening
 * (`anyOf` → `oneOf` rejects values that match more than one branch).
 */
export function sameCompositionKinds(a: TypeRef, b: TypeRef): boolean {
  if (a.kind === 'nullable' && b.kind === 'nullable') return sameCompositionKinds(a.inner, b.inner);
  if (a.kind === 'array' && b.kind === 'array') {
    return sameArrayPrefix(a, b, sameCompositionKinds) && sameCompositionKinds(a.items, b.items);
  }
  if (a.kind === 'map' && b.kind === 'map') return sameCompositionKinds(a.valueType, b.valueType);
  if (a.kind !== 'union' || b.kind !== 'union') return true;
  if (a.compositionKind !== b.compositionKind) return false;
  return a.variants.every((variant, i) => {
    const other = b.variants[i];
    return other !== undefined && sameCompositionKinds(variant, other);
  });
}

/** A short, human-readable label for a union variant in a change report. */
function variantLabel(ref: TypeRef): string {
  switch (ref.kind) {
    case 'model':
    case 'enum':
      return ref.name;
    case 'primitive':
      return ref.format ? `${ref.type}:${ref.format}` : ref.type;
    case 'literal':
      return `literal:${String(ref.value)}`;
    case 'nullable':
      return `nullable<${variantLabel(ref.inner)}>`;
    case 'array':
      if (ref.prefixItems) {
        const items = ref.prefixItems.map(variantLabel);
        if (!ref.closed) items.push(`...${variantLabel(ref.items)}[]`);
        return `[${items.join(', ')}]`;
      }
      return `array<${variantLabel(ref.items)}>`;
    case 'map':
      return `map<${variantLabel(ref.valueType)}>`;
    case 'union':
      return `union<${ref.variants.map(variantLabel).join('|')}>`;
  }
  return assertNever(ref);
}

/** The parser keeps a referenced enum's default on its definition. A
 * field or alias can supply a nearer default, including an explicit null.
 * Inline enums carry their own values and may share a component's name. */
function effectiveField(field: Field, document?: DocumentTypes): Field {
  if (field.default !== undefined || !document) return field;
  let type = field.type;
  while (type.kind === 'nullable') type = type.inner;
  if (type.kind !== 'enum' || type.values !== undefined) return field;
  const fallback = document.enums.get(type.name)?.default;
  return fallback === undefined ? field : { ...field, default: fallback };
}

/**
 * What changed between two field lists, matched by name: a model's fields, or
 * a list envelope's (`PaginationMeta.envelopeFields`, which `diffOperations`
 * compares the same way, #439). A kept field is compared on its type
 * (`typeRefsEqual`, which passes over limits), its limits — its own
 * `constraints` and those its type carries at every level under it, an
 * array's `items`, a map's `valueType`, a union's variants
 * (`constraintsShift`; #599), reported as a `field-constraints-changed`
 * entry beside whatever else changed and judged by `direction`
 * (`classifyConstraintsChange`) — its requiredness, default, access flags,
 * `deprecated` flag, extensions and description.
 *
 * With `shapes`, a type that `typeRefsEqual` finds different is also read
 * through to its shape (`renamedFieldType`, #867). A type that has the
 * same shape and a different name is an additive `field-type-changed`
 * entry. Its `details` name the two types (`renameDetails`). The models
 * diff or the enums diff reports the rename. The limits of the two types
 * are then compared with the pairs of a type that kept its name: two
 * variants that are one shape are the same type (`SameVariant`). Without
 * `shapes`, each such type is a breaking `field-type-changed` entry.
 */
export function diffFields(
  oldModel: Pick<Model, 'fields'>,
  newModel: Pick<Model, 'fields'>,
  direction: ModelDirection = 'unknown',
  shapes?: DocumentShapes,
): FieldChange[] {
  const changes: FieldChange[] = [];
  const oldByName = new Map(oldModel.fields.map((f) => [f.name, effectiveField(f, shapes?.old)]));
  const newByName = new Map(newModel.fields.map((f) => [f.name, effectiveField(f, shapes?.new)]));

  for (const [name, field] of newByName) {
    if (!oldByName.has(name)) {
      // For requiredness, only `field-added` consults direction. `field-required-changed`
      // deliberately stays direction-blind: downstream changelog tooling reads
      // its `breaking` classification as "made required", so downgrading it
      // would invert the wording rather than just soften the severity.
      changes.push(classifyFieldChange('field-added', name, field.required, direction));
    }
  }

  for (const [name] of oldByName) {
    if (!newByName.has(name)) {
      changes.push(classifyFieldChange('field-removed', name));
    }
  }

  for (const [name, newField] of newByName) {
    const oldField = oldByName.get(name);
    if (!oldField) continue;

    // True when the new type is the same shape with a different name (#867).
    const renamed = renamedFieldType(oldField.type, newField.type, shapes);
    if (!typeRefsEqual(oldField.type, newField.type)) {
      const added = addedUnionVariants(oldField.type, newField.type);
      if (primitivesDifferOnlyByFormat(oldField.type, newField.type)) {
        changes.push({
          ...classifyFieldChange('field-format-changed', name),
          details: formatChangeDetails(oldField.type, newField.type),
        });
      } else if (added) {
        changes.push({
          kind: 'field-type-changed',
          fieldName: name,
          classification: 'additive',
          details: `variant${added.length > 1 ? 's' : ''} ${added.join(', ')} added`,
        });
      } else if (renamed) {
        changes.push({
          kind: 'field-type-changed',
          fieldName: name,
          classification: 'additive',
          details: renameDetails(oldField.type, newField.type),
        });
      } else {
        // Shared models must preserve both the values a caller sends and those it can receive.
        const additive =
          direction !== 'unknown' &&
          (direction === 'response' || compatibleTupleChange(oldField.type, newField.type, 'writer')) &&
          (direction === 'request' || compatibleTupleChange(oldField.type, newField.type, 'reader'));
        const tuple =
          oldField.type.kind === 'array' &&
          newField.type.kind === 'array' &&
          (oldField.type.prefixItems || newField.type.prefixItems);
        changes.push({
          kind: 'field-type-changed',
          fieldName: name,
          classification: additive ? 'additive' : 'breaking',
          details: tuple
            ? `type changed from ${variantLabel(oldField.type)} to ${variantLabel(newField.type)}`
            : 'type changed',
        });
      }
    }

    // The limits the field and its type carry, at every level, which
    // `typeRefsEqual` passes over; reported beside, not instead of, a type
    // change, and softened on a response-only model as `field-added` is.
    // For a type with a new name, two variants are also the same type when
    // they are one shape. `pairVariants` then makes the pairs that it makes
    // for a type that kept its name (Greptile, #887 review round 1).
    const limits = constraintsShift(
      oldField,
      newField,
      renamed ? (old, variant) => oneShape(old, variant, shapes) : 'byType',
    );
    if (limits) {
      changes.push({
        ...classifyFieldChange('field-constraints-changed', name, limits.tightened, direction, limits.widensResponse),
        ...constraintsSides(limits),
        details: constraintsDetails(limits, direction),
      });
    }

    if (oldField.required !== newField.required) {
      changes.push(classifyFieldChange('field-required-changed', name, newField.required));
    }

    const defaults = defaultShift(oldField, newField);
    if (defaults) {
      changes.push({
        ...classifyFieldChange('field-default-changed', name, oldField.required && newField.required, direction),
        ...defaults,
      });
    }

    if (!!oldField.readOnly !== !!newField.readOnly || !!oldField.writeOnly !== !!newField.writeOnly) {
      changes.push(classifyFieldChange('field-access-changed', name));
    }

    const deprecation = deprecationFlip(oldField, newField);
    if (deprecation) {
      changes.push({
        ...classifyFieldChange('field-deprecated-changed', name),
        ...deprecation,
        details: deprecationDetails(deprecation.newDeprecated),
      });
    }

    // The field's own extensions are not shape either; reported beside, not
    // instead of, whatever else changed about the field.
    const extensions = extensionsShift(oldField, newField);
    if (extensions) {
      changes.push({ ...classifyFieldChange('field-extensions-changed', name), ...extensions });
    }

    // Nor is its description, the text an emitter writes beside the field;
    // reported beside whatever else changed, likewise.
    const description = descriptionShift(oldField, newField);
    if (description) {
      changes.push({ ...classifyFieldChange('field-description-changed', name), ...description });
    }
  }

  for (const change of changes) {
    if (change.fieldName !== 'additionalProperties') continue;
    const before = oldByName.get(change.fieldName);
    const after = newByName.get(change.fieldName);
    catchAllFields.set(change, { old: !!before && isCatchAllField(before), new: !!after && isCatchAllField(after) });
  }
  return changes;
}

/**
 * Gives the `details` of a `field-type-changed`, `param-type-changed` or
 * `header-type-changed` entry for a type that has the same shape and a
 * different name (`renamedFieldType`; #867, #920). The text
 * names the two types with the labels that a variant uses: `type renamed
 * from Owner to PetOwner`, `type renamed from array<Owner> to
 * array<PetOwner>`. A label does not show a model that only a
 * discriminator mapping names. When the two labels are equal, the text is
 * `type renamed`.
 */
export function renameDetails(oldType: TypeRef, newType: TypeRef): string {
  const [from, to] = [variantLabel(oldType), variantLabel(newType)];
  return from === to ? 'type renamed' : `type renamed from ${from} to ${to}`;
}

/**
 * True when both refs are primitives with the same base `type` but different
 * `format`. Used to downgrade format-only diffs from breaking type changes to
 * additive `field-format-changed` / `param-format-changed` events: the wire
 * base type is unchanged, so the diff is a hint to language emitters rather
 * than a source-level break.
 */
export function primitivesDifferOnlyByFormat(a: TypeRef, b: TypeRef): boolean {
  if (a.kind !== 'primitive' || b.kind !== 'primitive') return false;
  if (a.type !== b.type) return false;
  return (a.format ?? '') !== (b.format ?? '');
}

export function formatChangeDetails(a: TypeRef, b: TypeRef): string {
  const oldFmt = a.kind === 'primitive' ? a.format : undefined;
  const newFmt = b.kind === 'primitive' ? b.format : undefined;
  return `format ${oldFmt ?? '<unset>'} → ${newFmt ?? '<unset>'}`;
}

export function typeRefsEqual(a: TypeRef, b: TypeRef): boolean {
  if (a.kind !== b.kind) return false;

  switch (a.kind) {
    case 'primitive':
      return b.kind === 'primitive' && a.type === b.type && (a.format ?? '') === ((b as typeof a).format ?? '');
    case 'array':
      return b.kind === 'array' && sameArrayPrefix(a, b, typeRefsEqual) && typeRefsEqual(a.items, b.items);
    case 'model':
      return b.kind === 'model' && a.name === b.name;
    case 'enum':
      return b.kind === 'enum' && a.name === b.name;
    case 'literal':
      return b.kind === 'literal' && a.value === b.value;
    case 'nullable':
      return b.kind === 'nullable' && typeRefsEqual(a.inner, b.inner);
    case 'union': {
      if (b.kind !== 'union') return false;
      if (a.variants.length !== b.variants.length) return false;
      if (!a.variants.every((v, i) => typeRefsEqual(v, b.variants[i]))) return false;
      return matchingDiscriminators(a.discriminator, b.discriminator, (x, y) => x.name === y.name);
    }
    case 'map':
      return b.kind === 'map' && typeRefsEqual(a.valueType, b.valueType);
  }
  return assertNever(a);
}
