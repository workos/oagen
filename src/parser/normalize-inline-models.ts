import type { Enum, EnumRef, Model, ModelRef, Service, TypeRef, Webhook } from '../ir/types.js';
import {
  walkTypeRef,
  collectResponseHeaders,
  collectModelRefs,
  collectModelTypeRefs,
  collectRequestBodyTypes,
  collectResponseBodyTypes,
  collectOperationTypeRefs,
  collectWebhookTypeRefs,
  renameModelRefs,
  renameTypeRefModels,
} from '../ir/types.js';
import { isCatchAllField } from '../ir/body-field.js';
import { numberedName } from '../utils/naming.js';
import { modelFingerprint } from './operations.js';
import { isComponentModelRef } from './schemas.js';
import { unionShapeKey } from './union-shape.js';
import { shapeWithEnumFlags } from './enum-members.js';
import {
  deprecatedFoldWarning,
  fieldAdmits,
  foldLiveCopy,
  inheritedModelRefsOf,
  isInheritedModelRef,
  liftedFieldModelsOf,
  looserFields,
  modelAdmits,
  modelShares,
  recordFieldModelRename,
  shapeFingerprint,
  typeShapeKey,
  type FieldInlineModelGroup,
  type InlineModelBundle,
  type ShapeReadOptions,
} from './inline-models.js';

/**
 * What the merge passes need to keep two definitions of one name apart — a
 * deprecated and a live one, an inline one and a component that does not
 * admit it, or an inline model and an enum (see `settleSharedNames`): the
 * site each inline model came from (`bundles`), so the copy that must leave
 * the shared name can be renamed and exactly its own references repointed;
 * every name already in play (`reserved`) — the component models and enums,
 * and every inline model of every pass — so the new name is free; and the
 * enum names among them (`enums`), which no inline model may keep, whatever
 * its shape: when the component fields are settled before the operations
 * are read (`settleFieldInlineModels`), the names `spec.enums` holds — the
 * component enums and the inline enums lifted from the component schemas'
 * own fields, union variants and array items; when the merges run, every
 * enum name in play — those, and every inline enum an operation's or a
 * webhook's reference carries (`reservedNamesByKind`). A name minted here is
 * added to `reserved`, so both passes, and every mint within one, agree, and
 * to `minted`, so a later pass can tell a copy whose fields reference a
 * model an earlier pass renamed — a parent whose child left a shared name —
 * from one that merely shares a name (`settleSharedNames`); a minted name is
 * taken against every name in play, so it names that one model and nothing
 * else. Absent, `minted` is created on first use, so a caller that gives
 * none still gets it within a pass; the parser hands one set to every pass.
 * The model a mint names is recorded too, under the name its copies left,
 * with how many sites share it (`mintedFor`), so an identical copy that
 * must leave that name later — an operation's nested object beside the
 * component field's that the settle moved before any operation was read —
 * joins the model rather than minting another (`renameClusters`); it is
 * created on first use and handed to every pass the same way.
 */
export interface InlineModelNaming {
  bundles: InlineModelBundle[];
  reserved: Set<string>;
  enums: ReadonlySet<string>;
  minted?: Set<string>;
  mintedFor?: Map<string, Map<Model, number>>;
  /**
   * The component schemas' names among the owners a pass settles copies
   * against (`settleSharedNames`). A component admits no copy while
   * deprecated (`ownerFlagAdmits`, #441); every other owner — a model a
   * component's field minted, the object the schema pass lifted from a
   * field or the field extractor's settled copy of it — still admits a
   * deprecated copy and yields its name to a live one. Absent, every owner
   * is a component but those standing in for one (`yielding`).
   */
  components?: ReadonlySet<string>;
}

/**
 * Bundle the models each component field produced with the references that
 * field owns: its own type, looked up in `models` (the components), and
 * every reference an `allOf` merge has copied from it so far
 * (`inheritedModelRefsOf`), so a renamed child is repointed from the field
 * that produced it and from each copy of that field, and from nowhere else.
 * A field the model no longer has falls back to every field of its
 * component. A rename is recorded for the field (`recordFieldModelRename`),
 * so a reference an `allOf` merge copies from it afterwards — an operation's
 * or a webhook's, read after the fields are settled — is created under the
 * settled name. Read once before the operations (`settleFieldInlineModels`)
 * and again, with the copies made since, before the merges.
 *
 * `models` also holds the models the schema pass lifted from the same
 * inline schemas (`extractSchemas`: a component field's object, array items
 * or union variant, named as the field extractor names them), each
 * remembered by the field it was read from (`liftedFieldModelsOf`). Those
 * lifted from the group's own field are the group's twins, read from the
 * same schema: the group's copy folds onto its twin when the fields are
 * settled, and from then on the twin's own field references — minted for
 * the same nested objects the group holds — are the site's. The twins join
 * the bundle's `models`, so a rename of one of the group's models is
 * repointed in them as in the copy, and a copy whose child was renamed
 * still folds onto its twin. A twin is claimed by origin, never by name:
 * `Foo.barThing` and `FooBar.thing` both spell `FooBarThing`, only one of
 * them is lifted, and the other field's site leaves it alone. Claimed from
 * the moment it is lifted, the twin is in the site at the settle too, so a
 * child renamed there (against a component of its name) is repointed in
 * the twin as in the copy, and the copy still folds onto it rather than
 * take a name of its own and leave the twin referenced by nothing. A direct
 * caller whose schemas were not read by `extractSchemas` has no twins, and
 * its groups are bundled with their own models alone. The twin is among the
 * bundle's `models`, so a reference a header, parameter or fallback body
 * wrote by sharing it joins the field's site like one sharing a field model
 * (`attachSharedRefs`, run over the bundles once the operations are read)
 * and follows the site's renames.
 *
 * The fields of a component the SDK only sends (`sent`: the names
 * `sentOnlyComponentNames` gives) are sites the SDK sends
 * (`InlineModelBundle.sent`): their models share a component named like
 * them on an identical shape only, as an operation's request body does.
 */
export function fieldInlineModelBundles(
  groups: FieldInlineModelGroup[],
  models: Model[],
  sent: ReadonlySet<string> = new Set(),
): InlineModelBundle[] {
  const byName = new Map(models.map((m) => [m.name, m]));
  return groups.map(({ parentName, fieldName, models: fieldModels, catchAll }) => {
    const parent = byName.get(parentName);
    if (catchAll) {
      // The catch-all field is found by what it is (`isCatchAllField`): a
      // property of the component can have its name. No `allOf` merge
      // copies that field and the schema pass lifts no model from it, so
      // the records keyed `Parent.field` hold nothing of it. Those of a
      // property named `additionalProperties` are not its own.
      const field = parent?.fields.find(isCatchAllField);
      return {
        qualifier: parentName,
        roots: field ? [field.type] : (parent?.fields.map((f) => f.type) ?? []),
        models: [...fieldModels],
        catchAll: true,
        ...(sent.has(parentName) ? { sent: true } : {}),
      };
    }
    const field = parent?.fields.find((f) => f.name === fieldName);
    const own = field ? [field.type] : (parent?.fields.map((f) => f.type) ?? []);
    return {
      qualifier: parentName,
      roots: [...own, ...inheritedModelRefsOf(parentName, fieldName)],
      models: [...fieldModels, ...liftedFieldModelsOf(parentName, fieldName)],
      renamed: (from, to) => recordFieldModelRename(parentName, fieldName, from, to),
      ...(sent.has(parentName) ? { sent: true } : {}),
    };
  });
}

/**
 * The same field sites (`fieldInlineModelBundles`, one per group in order)
 * brought up to date for the merges, in place, once the operations and
 * webhooks are read: each site's roots gain the references an `allOf` merge
 * has copied from the field since (`inheritedModelRefsOf`), and its models
 * are the field models that survived the settle (`kept`) and the twins the
 * schema pass lifted — a copy that folded at the settle is dropped from the
 * site, so a site is never taken for the owner of a name it lost
 * (`attachSharedRefs` reads a site's names off its models: `Foo.barThing`
 * and `FooBar.thing` both folded onto the one lifted `FooBarThing`, and
 * `Foo.barThing`'s reference must reach that twin's site). The site objects
 * are kept rather than rebuilt, so what a fold carried onto one at the
 * settle (`InlineModelBundle.carried`) is still there when the field merge
 * renames the model it was carried onto.
 */
export function refreshFieldInlineModelBundles(
  bundles: InlineModelBundle[],
  groups: FieldInlineModelGroup[],
  kept: readonly Model[],
): InlineModelBundle[] {
  const survivors = new Set(kept);
  groups.forEach(({ parentName, fieldName, catchAll }, i) => {
    const bundle = bundles[i];
    if (!bundle) return;
    // The site of a catch-all field has no copied reference and no twin (`fieldInlineModelBundles`).
    if (catchAll) {
      bundle.models = bundle.models.filter((model) => survivors.has(model));
      return;
    }
    for (const ref of inheritedModelRefsOf(parentName, fieldName))
      if (!bundle.roots.includes(ref)) bundle.roots.push(ref);
    const twins = liftedFieldModelsOf(parentName, fieldName);
    bundle.models = bundle.models.filter((model) => survivors.has(model) || twins.includes(model));
  });
  return bundles;
}

/**
 * Every type name the document will have minted by the time the IR is
 * finished, so a merge pass that must rename an inline model takes a name
 * nothing else has: the component models and enums, every inline model of
 * either pass (header models, list-envelope companions and union variants
 * included), and every inline enum — named on its `EnumRef` when the field,
 * parameter or header was typed, and only lifted into `spec.enums` after the
 * merges have run — found in any model's fields or named-union variants, or
 * anywhere on an operation or webhook. `reservedNamesByKind` gives the same
 * set beside the enum names among it.
 */
export function reservedTypeNames(
  models: Model[],
  enums: Enum[],
  inlineModels: Model[],
  fieldInlineModels: Model[],
  services: Service[],
  webhooks: Webhook[] = [],
): Set<string> {
  return reservedNamesByKind(models, enums, inlineModels, fieldInlineModels, services, webhooks).all;
}

/**
 * `reservedTypeNames` (`all`) beside the enum names among them (`enums`):
 * every enum in `enums` and every inline enum a model's field or variant, an
 * operation's reference or a webhook's carries — every enum name in play,
 * which no inline model the merge passes settle may keep
 * (`InlineModelNaming.enums`). One walk decides both, so the two sets
 * always agree on what an `EnumRef` names.
 */
export function reservedNamesByKind(
  models: Model[],
  enums: Enum[],
  inlineModels: Model[],
  fieldInlineModels: Model[],
  services: Service[],
  webhooks: Webhook[] = [],
): { all: Set<string>; enums: Set<string> } {
  const all = new Set<string>();
  const enumNames = new Set<string>();
  const visit = (ref: TypeRef): void => {
    walkTypeRef(ref, {
      enum: (r) => {
        all.add(r.name);
        enumNames.add(r.name);
      },
    });
  };
  for (const model of [...models, ...inlineModels, ...fieldInlineModels]) {
    all.add(model.name);
    for (const ref of collectModelTypeRefs(model)) visit(ref);
  }
  for (const e of enums) {
    all.add(e.name);
    enumNames.add(e.name);
  }
  for (const service of services) {
    for (const op of service.operations) for (const ref of collectOperationTypeRefs(op)) visit(ref);
  }
  for (const webhook of webhooks) for (const ref of collectWebhookTypeRefs(webhook)) visit(ref);
  return { all, enums: enumNames };
}

/**
 * Which references a merge pass may repoint when it renames an inline model,
 * by the reference's identity rather than its name alone: one minted for an
 * inline model, never an explicit `$ref` to a same-named component
 * (`isComponentModelRef`); and a reference an `allOf` merge copied from
 * another component's field (`isInheritedModelRef`) only for that field's
 * own site (`includeInherited`), since it belongs to that site. Handed to
 * `renameTypeRefModels`, so a union's discriminator mapping follows a
 * repointed variant and stays on a `$ref` left in place.
 */
function inlineRefAdmit(includeInherited: boolean): (ref: ModelRef) => boolean {
  return (ref) => !isComponentModelRef(ref) && (includeInherited || !isInheritedModelRef(ref));
}

/** The site each inline model of `naming` came from, by identity (`InlineModelBundle.models`). */
function bundlesByModel(naming: InlineModelNaming | undefined): Map<Model, InlineModelBundle> {
  const bundleOf = new Map<Model, InlineModelBundle>();
  for (const bundle of naming?.bundles ?? []) {
    for (const model of bundle.models) bundleOf.set(model, bundle);
  }
  return bundleOf;
}

/**
 * One definition per name among `models`, the pass's own choice: the one
 * with the most fields, the first declared on a tie, with a warning when
 * the definitions differ. Every other copy of the name is folded onto it
 * (`foldOnto`): with `naming`, the copy's site is carried onto the winner,
 * so a later rename of the winner through its own site repoints the copy's
 * references too — a component field's model that lost its name to a
 * homonymous field's larger model (`Foo.barThings` and `FooBar.things` both
 * minting `FooBarThing`) still follows that model off an enum's name. The
 * rule the final field merge applies, applied as soon as the field models
 * are settled, so the model a later pass meets under a name is the one that
 * survives it. A copy with a site that references a model of its own the
 * winner does not has left the name before this runs (`settleSharedNames`),
 * so no fold here leaves a nested model referenced by nothing.
 *
 * One rule comes before the field count (`takesName`; #863). A model of
 * the values of a catch-all field yields the name to a model of another
 * site, in either order. Before #863 that model was not built, and the
 * other model had the name. Thus the field that had the right model keeps
 * it: `HolderAdditional.properties`, a map of `{ x }`, stays
 * `map<HolderAdditionalProperty>` with `{ x }` beside the catch-all of
 * `Holder`, whose values mint the same name.
 */
function keepLargestByName(models: Model[], naming?: InlineModelNaming): Model[] {
  const bundleOf = bundlesByModel(naming);
  const byName = new Map<string, Model>();
  for (const model of models) {
    const existing = byName.get(model.name);
    if (existing && !haveSameFields(existing, model)) {
      // Two inline models resolved to one name but describe different shapes
      // (e.g. two operationIds that PascalCase to the same word). Only one can
      // survive, so say which, instead of silently handing every other
      // reference a model with someone else's fields.
      const kept =
        yieldsName(model, bundleOf) !== yieldsName(existing, bundleOf)
          ? 'keeping the one that is not the values of a catch-all field'
          : model.fields.length === existing.fields.length
            ? 'keeping the first definition'
            : 'keeping the one with more fields';
      console.warn(
        `[oagen] Warning: Inline model "${model.name}" has more than one definition with different fields or field types (${model.fields.length} vs ${existing.fields.length}) — ${kept}`,
      );
    }
    if (!existing || takesName(model, existing, bundleOf)) {
      byName.set(model.name, model);
    }
  }
  const folded = new Map<Model, Model>();
  for (const model of models) {
    const winner = byName.get(model.name)!;
    if (winner !== model) foldOnto(model, winner, bundleOf, folded);
  }
  return [...byName.values()];
}

/**
 * Settle every name an inline model shares with another definition before a
 * merge pass folds same-named models together, so a live operation or field
 * never resolves to a model marked `deprecated`, and no reference resolves to
 * a component of another shape, whatever order the document declares them
 * in.
 *
 * `owners` are the models whose name, shape and flag are authoritative — the
 * component schemas (and, in the field pass, every model the response pass
 * already settled, when the caller does not say which are components) — and
 * `contenders` the inline models competing for their names. For each name,
 * the flag the name carries is its owner's or, with no owner, live as soon
 * as any contender is live (a name every contender deprecates stays
 * deprecated, and the pass leaves it alone).
 *
 * A contender whose flag disagrees with the name's
 *
 * - folds onto the live definition — the one `keepLargestByName` would keep
 *   among the live contenders — when there is no owner and it is identical
 *   to every live contender in everything but the flag
 *   (`differOnlyByDeprecation`): the shared name keeps the live definition,
 *   with a warning, in either order; the deprecated schema's own field or
 *   operation still carries its flag. Live contenders that disagree among
 *   themselves are settled by document order (first declared, or the one with
 *   more fields), as they always were; a deprecated copy never inherits that
 *   tie and is qualified instead, so its name is the same in every order;
 * - folds onto a live owner, with the same warning — or, when the owner is
 *   looser, one naming what it no longer requires (`deprecatedFoldWarning`,
 *   `looserFields`) — when the owner shares its name with it
 *   (`ownerSharesWith`, the flag read apart from the shape by
 *   `ownerFlagAdmits`): the copy is dropped and its references resolve to
 *   the owner, the deprecated schema's own field, parameter or envelope
 *   field still carrying the flag (a request body or response has no flag
 *   of its own to carry it). An owner is never renamed and never takes a
 *   contender's flag; a deprecated owner shares its name with no live copy,
 *   whatever their shapes, so a live inline copy never folds onto a
 *   deprecated component, and a deprecated component shares it with no
 *   deprecated copy either (`InlineModelNaming.components`, #441), so a
 *   deprecated copy keeps the qualified name its live self had (below);
 * - otherwise leaves the name with the other copies the owner does not
 *   share (`settleRefusedCopies`, below), or, with no owner, takes a name of
 *   its own (`renameInlineCopy`).
 *
 * A contender whose flag agrees with an owner's
 *
 * - folds onto a live owner when the owner shares its name with it
 *   (`ownerSharesWith`: `modelAdmits` — the same fields and types, the owner
 *   no stricter on requiredness or nullability, everything else identical —
 *   or an identical shape for a copy the SDK sends): the copy is dropped and
 *   its references, which already carry the name, resolve to the owner, and
 *   its site joins the owner's (`foldOnto`), so a later rename of an owner
 *   that has a site — a field model, a lifted twin — repoints them with the
 *   owner's own. An owner is never replaced, whatever the copy's field
 *   count, so every `$ref` to a component keeps the shape the document
 *   declares;
 * - otherwise takes a name of its own (`renameInlineCopy`), with a note. Two
 *   contenders of one name without an owner are left to the pass's own choice
 *   (`keepLargestByName`).
 *
 * A contender named like an enum (`naming.enums`) with no owner of that
 * name takes a name of its own whatever its shape or flag, with a note —
 * identical copies one name per shape, as under an owner (`renameClusters`):
 * an enum admits no model, so no inline model is ever declared under an
 * enum's name. A name both a component model and an enum hold is the
 * document's own clash and is settled as the model's: a model component
 * and an enum component whose keys resolve to one name — `Size: { type:
 * 'object', properties }` beside `Sizes: { type: 'string', enum }`, both
 * `Size` (#668) — are both kept, a `Size` in `models` and a `Size` in
 * `enums`, since each `$ref` is typed as the component its key names, and
 * reported by `extractSchemas`: `[oagen] Warning: Component schemas "Size"
 * (a model) and "Sizes" (an enum) both resolve to "Size" — keeping both,
 * each $ref typed as the component it names; a schemaNameTransform can
 * give one a name of its own`. There the IR does declare a model and an
 * enum under one name, and a `schemaNameTransform` that returns another
 * name for one of the keys (its `originalName`) parts the two. A
 * contender of that name is measured against the model as against any
 * owner, and never against the enum.
 *
 * A renamed copy takes its site's qualifier prefixed (`mintQualifiedName`) —
 * `GetLegacyWidgetWidget` or `GetWidgetWidget` for a response of
 * `getLegacyWidget` or `getWidget` pinned by `object: widget`,
 * `GetPetResponse2` or `CreateNoteRequest2` for a body already named from
 * its operation, `PetOwner2` for a field of `Pet` — minted against every name
 * in play, and the references minted for it are repointed, by identity
 * (`repointInlineModelRefs`): the references its site owns — the operation's
 * response or body, the component field and every `allOf` copy of that
 * field — and those in the fields of the models minted beside it
 * (`InlineModelBundle`); never an explicit `$ref` to a same-named component,
 * in the same response map or anywhere else, and never a reference another
 * site's field lent.
 *
 * Every copy that must leave a name leaves it clustered by shape, whichever
 * rule above moves it — the owner's shape, its flag, an enum holding the
 * name, a renamed child (below): identical copies share one renamed model
 * under the first site's qualified name, every site repointed to it, with
 * one note saying how many sites share it; a copy of another shape takes a
 * name of its own. Two deprecated `address` objects beside a live
 * `PetOwnerAddress` of another shape are one `PetOwnerAddress2`, as they
 * would be one `PetOwnerAddress` without the component. Under an owner, the
 * copies it does not share are settled among themselves as the copies of a
 * name with no owner are (`settleRefusedCopies`): the flag read apart
 * (`shapeFingerprint`), so a deprecated copy and its live twin share one
 * model, the live definition kept and the deprecated copy folded onto it
 * with the warning above, each cluster named by its first site whatever
 * its flag — so flipping one copy's flag never changes a copy's name, and
 * two identical responses beside a deprecated `Widget` keep sharing
 * `GetLegacyWidgetWidget` once one of them is deprecated (#441). Elsewhere
 * — a name an enum holds, a holder that references a renamed model — the
 * flag is part of the shape (`renameClusters`, `modelFingerprint`), so a
 * deprecated copy and a live one never cluster. Copies that leave the name
 * in different passes share it the same way (`naming.mintedFor`): a
 * component field's copy, settled before any operation is read, takes the
 * model, and an operation's identical copy joins it here — of either flag
 * under an owner, the model live as soon as one of them is — as does a
 * deprecated copy identical to a field model that yielded the name to a
 * live copy (`yielding`).
 *
 * Names are decided bottom-up — a name after every name its contenders'
 * fields reference, as the list-envelope pass decides nested companions —
 * so when a parent is compared its children are already named: a parent
 * whose child was just renamed no longer looks identical to its twin, or
 * admitted by its component, and keeps its own model, referencing the
 * renamed child. Under a component, that is the rule above (a copy the
 * owner does not share is qualified). Among the contenders of one flag
 * without an owner, where the shared name otherwise keeps whichever
 * definition the pass's own choice settles on (`keepLargestByName`, by
 * document order), a contender whose fields reference a model this pass or
 * an earlier one renamed (`naming.minted`; a reference the site itself
 * minted, never an explicit `$ref` or one lent by another component's
 * field) is settled the same way as a copy an owner does not share:
 * clustered by shape, each cluster qualified by its first site, with a note
 * — its shape is its site's own now, and folding it by name would leave the
 * renamed child referenced by nothing, or hand every other site the child
 * the pass had just kept off the shared name. The contenders that follow no
 * rename are settled by the pass's own choice, as they always were, but for
 * one that choice would fold onto a definition that does not reference a
 * model it references itself (a reference its site minted, as above, to a
 * model no owner holds): it leaves the name the same way, since folded by
 * name it would leave that model referenced by nothing (`strands`). When
 * every contender follows a rename, the first cluster keeps the name as
 * that choice would keep the first definition. A contender under a name a
 * rename minted — the leader of a cluster, which the other sites of the
 * cluster were repointed to — keeps it. The deprecated copies of a live
 * name are compared with the live contenders that follow no rename, those
 * the pass's choice would drop included, or, when every one follows a
 * rename, with the first cluster.
 *
 * A contender without a site — none the parser produces; a direct caller's —
 * cannot be renamed and is left under the shared name, with a warning: the
 * owner's definition stands and the caller drops the copy.
 *
 * Returns the contenders that still compete for a name, the renamed ones
 * under their new name, and the folded copies keyed to the definition that
 * replaced them — the live twin, or the owner that admitted the copy — so a
 * caller that keeps an owner list can seat the live copy where the folded
 * one was.
 */
function settleSharedNames(
  owners: Map<string, Model>,
  contenders: Model[],
  naming: InlineModelNaming | undefined,
  yielding?: ReadonlySet<Model>,
): { kept: Model[]; folded: Map<Model, Model> } {
  const byName = new Map<string, Model[]>();
  for (const model of contenders) {
    const group = byName.get(model.name) ?? [];
    group.push(model);
    byName.set(model.name, group);
  }
  const bundleOf = bundlesByModel(naming);
  const flagOf = (deprecated: boolean): string => (deprecated ? 'deprecated' : 'live');
  /**
   * Whether `owner` is a model a component's field minted rather than a
   * component schema (`InlineModelNaming.components`; without the names,
   * one standing in for a component, `yielding`): it still admits a
   * deprecated copy while deprecated (`ownerFlagAdmits`, #441).
   */
  const fieldMinted = (owner: Model): boolean =>
    naming?.components ? !naming.components.has(owner.name) : !!yielding?.has(owner);
  // Every name the merge passes have minted so far (`renameInlineCopy`),
  // shared with the passes before and after this one through `naming`.
  const minted = naming ? (naming.minted ??= new Set<string>()) : new Set<string>();
  /**
   * Whether one of `copy`'s own references — a field's or a variant's,
   * minted by its site: never an explicit `$ref`, never one lent by another
   * component's field — names a model a merge pass renamed.
   */
  const followsRename = (copy: Model): boolean => {
    let found = false;
    for (const ref of collectModelTypeRefs(copy)) {
      walkTypeRef(ref, {
        model: (r) => {
          if (inlineRefAdmit(false)(r) && minted.has(r.name)) found = true;
        },
      });
    }
    return found;
  };
  /**
   * Whether `copy`, folded onto `kept`, would leave a model of its own
   * referenced by nothing: whether one of its own references (as
   * `followsRename` reads them) names a model `kept` does not reference —
   * never its own name, which then resolves to `kept`, nor an owner's,
   * which no pass drops.
   */
  const strands = (copy: Model, kept: Model): boolean => {
    const keptNames = new Set(collectModelTypeRefs(kept).flatMap(collectModelRefs));
    let found = false;
    for (const ref of collectModelTypeRefs(copy)) {
      walkTypeRef(ref, {
        model: (r) => {
          if (inlineRefAdmit(false)(r) && r.name !== copy.name && !owners.has(r.name) && !keptNames.has(r.name)) {
            found = true;
          }
        },
      });
    }
    return found;
  };

  const folded = new Map<Model, Model>();

  for (const name of bottomUp(byName)) {
    const group = byName.get(name)!;
    let owner = owners.get(name);
    // An owner that may yield (`yielding`: a component field's model standing
    // in for a component in the response merge) does not hold its name
    // against a live copy when it is deprecated itself: a live copy owns a
    // shared name, so the owner leaves through its own site, with the note a
    // deprecated copy gets (`PetNoteOwner2` for `Pet.note.owner` beside
    // `getA`'s live owner), and the live copies settle the name among
    // themselves as they would with no owner. A component is never yielded;
    // its name and flag are the document's.
    if (owner && yielding?.has(owner) && owner.deprecated && group.some((m) => !m.deprecated)) {
      const bundle = naming && bundleOf.get(owner);
      if (bundle) {
        const renamed = renameInlineCopy(owner, name, bundle, naming);
        shareMinted(naming, name, owner, 1);
        console.warn(`[oagen] Renamed inline model "${name}" → "${renamed}": it is deprecated while "${name}" is live`);
        owners.delete(name);
        owner = undefined;
      }
    }
    // A name an enum holds (`naming.enums`) is no model's, whatever the
    // copy's shape or flag: nothing admits it and nothing folds onto it, so
    // every copy leaves the name through its site, identical copies sharing
    // one model under the new name as they do under an owner's
    // (`renameClusters`). Live and deprecated copies never share a model
    // (`differOnlyByDeprecation`), so each flag's copies cluster on their
    // own. A name both a component model and an enum hold is the document's
    // own clash and is settled as the model's, below.
    if (!owner && naming?.enums.has(name)) {
      for (const deprecated of [false, true]) {
        renameClusters(
          name,
          group.filter((copy) => !!copy.deprecated === deprecated),
          naming,
          bundleOf,
          folded,
          `enum "${name}" owns the name`,
          `[oagen] Warning: Inline model "${name}" is named like enum "${name}" and has no site to be renamed from — keeping both under the shared name`,
        );
      }
      continue;
    }
    let nameDeprecated: boolean;
    /** The live contenders a deprecated copy may fold onto; empty under an owner, which every copy is measured against instead (`ownerSharesWith`). */
    let live: Model[] = [];
    if (owner) {
      nameDeprecated = !!owner.deprecated;
    } else {
      nameDeprecated = group.every((m) => m.deprecated);
      const holders = group.filter((m) => !!m.deprecated === nameDeprecated);
      // A holder of the name that follows a rename — a parent whose child
      // left a shared name — is its site's own shape now, and leaves the
      // name by its site rather than by the pass's choice between twins
      // (`keepLargestByName`), which would drop it and orphan the child, or
      // keep it and hand every other site the child the pass kept off the
      // name. A holder under a name a rename minted is the leader the other
      // sites of its cluster were repointed to, and keeps it. The twins that
      // follow no rename are settled as always, but for one that would
      // strand a model of its own (below); when every holder follows one,
      // the first cluster keeps the name as the pass's choice would keep the
      // first definition. The copies of the other flag below are measured
      // against the holders that follow no rename, or that first cluster.
      const own = holders.filter((m) => !minted.has(m.name) && followsRename(m));
      const rest = holders.filter((m) => !own.includes(m));
      const leaving = clustersBy(own, modelFingerprint);
      const first = rest.length === 0 ? (leaving.shift() ?? []) : [];
      renameClusters(
        name,
        leaving.flat(),
        naming,
        bundleOf,
        folded,
        `it references a renamed model and "${name}" keeps another definition`,
        `[oagen] Warning: Inline model "${name}" references a renamed model, is named like another definition and has no site to be renamed from — keeping the usual definition under the shared name`,
      );
      live = holders.filter((m) => rest.includes(m) || first.includes(m));
      // A holder the pass's choice would fold onto another definition
      // (`keepLargestByName`: the most fields, the first on a tie) leaves the
      // name by its site too when it references a model of its own that
      // definition does not: folded by name, it would leave that model
      // referenced by nothing. Its nested models were decided before it, so
      // it is read with their final names, and its own parent, decided
      // after it, follows its rename. The copies of the other flag below are
      // still measured against every holder in `live`, so whether one folds
      // never depends on which definition document order keeps on a tie.
      if (live.length > 1) {
        const kept = preferredDefinition(live, bundleOf);
        renameClusters(
          name,
          live.filter((m) => m !== kept && strands(m, kept)),
          naming,
          bundleOf,
          folded,
          `it references a model the definition kept under "${name}" does not`,
          `[oagen] Warning: Inline model "${name}" references a model the definition kept under "${name}" does not and has no site to be renamed from — keeping the usual definition under the shared name`,
        );
      }
      if (live.length === 0 || holders.length === group.length) continue;
    }

    if (owner) {
      // Under an owner, every copy is measured against it first: one the
      // owner shares its name with (`ownerSharesWith`, the flag read by
      // `ownerFlagAdmits`) is folded onto it — a deprecated copy onto a live
      // owner with the warning two inline copies get, since the shared name
      // keeps the live definition, naming what a looser owner no longer
      // requires (`looserFields`); a deprecated owner shares with no live
      // copy, and a deprecated component with no copy at all (#441). The
      // copies the owner does not share leave its name settled among
      // themselves as the copies of a name with no owner are
      // (`settleRefusedCopies`): one model per shape, the flag read apart,
      // named by its first site, the live definition kept — so a deprecated
      // copy of a deprecated `Widget` is `GetLegacyWidgetWidget` as its
      // live self was, and two sites sharing it keep sharing it when one of
      // them is deprecated. The note names why the cluster leaves: a flag
      // the owner's does not admit — a live copy's beside a deprecated
      // owner, the live definition a mixed cluster keeps included, or a
      // deprecated copy's beside a live owner that does not admit its shape
      // — or, for deprecated copies beside a deprecated owner, the shape,
      // or the component that would share the shape were it live
      // (`refusedByFlag`).
      const held = owner;
      const refused: Model[] = [];
      for (const copy of group) {
        const bundle = naming && bundleOf.get(copy);
        if (ownerSharesWith(held, copy, bundle, fieldMinted(held))) {
          if (!!copy.deprecated !== nameDeprecated) console.warn(deprecatedFoldWarning(name, looserFields(held, copy)));
          foldOnto(copy, held, bundleOf, folded);
          continue;
        }
        refused.push(copy);
      }
      const differs: [string, string] = [
        `its shape differs from component schema "${name}"`,
        `[oagen] Warning: Inline model "${name}" has a different shape than component schema "${name}" and has no site to be renamed from — using the component schema`,
      ];
      const flagged = (flag: boolean): [string, string] => [
        `it is ${flagOf(flag)} while "${name}" is ${flagOf(!flag)}`,
        `[oagen] Warning: Inline model "${name}" is ${flagOf(flag)} in one definition and ${flagOf(!flag)} in another, with different shapes, and has no site to be renamed from — keeping the usual definition under the shared name`,
      ];
      settleRefusedCopies(name, refused, naming, bundleOf, folded, (cluster) => {
        const anyLive = cluster.some((m) => !m.deprecated);
        if (!nameDeprecated) return anyLive ? differs : flagged(true);
        if (anyLive) return flagged(false);
        const first = cluster[0]!;
        return refusedByFlag(held, first, naming && bundleOf.get(first), fieldMinted(held))
          ? [
              `"${name}" is deprecated and admits no copy`,
              `[oagen] Warning: Inline model "${name}" is named like component schema "${name}", which is deprecated and admits no copy, and has no site to be renamed from — using the component schema`,
            ]
          : differs;
      });
      continue;
    }

    // Without an owner, the copies whose flag disagrees with the name's and
    // that no live twin takes in leave it the same way, clustered by shape
    // in document order: two identical deprecated `address` objects beside
    // live inline copies they do not twin are one `PetOwnerAddress2` rather
    // than a `PetOwnerAddress2` and a `PetOwnerAddress3`. The note names the
    // copies' flag and the name's; every copy here carries the one flag the
    // name does not.
    const disagreeing: Model[] = [];
    for (const copy of group) {
      if (!!copy.deprecated === nameDeprecated || folded.has(copy)) continue;
      // Without an owner, a deprecated copy folds only when every live copy
      // of the name is its twin but for the flag: then whichever live
      // definition the shared name carries, the copy is interchangeable with
      // it. Live copies that disagree among themselves (requiredness, say)
      // are settled by document order, as always; a deprecated copy must not
      // inherit that order, so it is qualified whenever they disagree.
      if (live.length > 0 && live.every((l) => differOnlyByDeprecation(l, copy))) {
        console.warn(deprecatedFoldWarning(name, []));
        foldOnto(copy, preferredDefinition(live, bundleOf), bundleOf, folded);
        continue;
      }
      disagreeing.push(copy);
    }
    renameClusters(
      name,
      disagreeing,
      naming,
      bundleOf,
      folded,
      `it is ${flagOf(!nameDeprecated)} while "${name}" is ${flagOf(nameDeprecated)}`,
      `[oagen] Warning: Inline model "${name}" is ${flagOf(!nameDeprecated)} in one definition and ${flagOf(nameDeprecated)} in another, with different shapes, and has no site to be renamed from — keeping the usual definition under the shared name`,
    );
  }

  return { kept: contenders.filter((m) => !folded.has(m)), folded };
}

/**
 * Whether `owner`, a component — or, with `fieldMinted`, a model a
 * component's field minted — shares its name with `copy` (`modelShares`):
 * when it admits the shape (`modelAdmits`) — or, for a copy the SDK sends
 * (`bundle.sent`: a request body, a parameter, a field object of a component
 * only those reach), only when the shapes are identical, since a caller
 * typed against a looser component could leave out what the operation
 * requires — the flag read apart from the shape either way
 * (`ownerFlagAdmits`: a live owner shares with a copy of either flag, a
 * deprecated component with none, a deprecated field model only with a
 * deprecated copy, #441). The same question `ownerShares` answers for the
 * shape registry.
 */
function ownerSharesWith(
  owner: Model,
  copy: Model,
  bundle: InlineModelBundle | undefined,
  fieldMinted = false,
): boolean {
  return modelShares(owner, copy, !!bundle?.sent, fieldMinted);
}

/**
 * Whether `owner`, a deprecated component, would share its name with `copy`
 * (`ownerSharesWith`) were it live: what the component's flag alone refuses
 * (`ownerFlagAdmits`, #441), told from a shape the component would not
 * share either way, for the note the copy leaves the name with. False for a
 * live owner, which shares or refuses on the shape alone, and for a model a
 * component's field minted (`fieldMinted`), whose flag refuses no deprecated
 * copy.
 */
function refusedByFlag(
  owner: Model,
  copy: Model,
  bundle: InlineModelBundle | undefined,
  fieldMinted: boolean,
): boolean {
  return !fieldMinted && !!owner.deprecated && ownerSharesWith({ ...owner, deprecated: undefined }, copy, bundle);
}

/**
 * Move `copy` off `name` to a free name qualified by its site
 * (`mintQualifiedName`), reserve it, record it as minted
 * (`InlineModelNaming.minted`, so a parent referencing it is told from a
 * mere namesake), and repoint exactly the references its site minted
 * (`repointSite`). Returns the new name.
 */
function renameInlineCopy(copy: Model, name: string, bundle: InlineModelBundle, naming: InlineModelNaming): string {
  const renamed = mintQualifiedName(name, bundle.qualifier, naming.reserved);
  naming.reserved.add(renamed);
  naming.minted?.add(renamed);
  copy.name = renamed;
  repointSite(bundle, name, renamed, copy);
  return renamed;
}

/**
 * Repoint exactly the references a site minted for `name` to `renamed`
 * (`inlineRefAdmit`): the site's own roots, copies of its field included;
 * then the references in the models minted beside it, which never include
 * what another site's field lent them — every reference kind alike, a
 * union's discriminator mapping following its variant
 * (`renameTypeRefModels`, `renameModelRefs`); then, for `model` — the model
 * of the site leaving `name` — the sites of the copies that folded onto it
 * (`InlineModelBundle.carried`, read by the model's identity), whose
 * references under `name` are references to it. A site that copies
 * references later is told (`InlineModelBundle.renamed`).
 */
function repointSite(bundle: InlineModelBundle, name: string, renamed: string, model: Model): void {
  const renames = new Map([[name, renamed]]);
  for (const root of bundle.roots) renameTypeRefModels(root, renames, inlineRefAdmit(true));
  for (const m of bundle.models) renameModelRefs(m, renames, inlineRefAdmit(false));
  for (const entry of bundle.carried ?? []) {
    if (entry.owner !== model) continue;
    for (const root of entry.roots) renameTypeRefModels(root, renames, inlineRefAdmit(true));
    for (const m of entry.models) renameModelRefs(m, renames, inlineRefAdmit(false));
  }
  bundle.renamed?.(name, renamed);
}

/**
 * Fold `copy` onto `winner` — the definition that replaces it under the
 * shared name: a component or a model the document declares, the live twin
 * of a deprecated copy, or the leader of its cluster — and carry its site
 * into the winner's (`InlineModelBundle.carried`), keyed to the winner. The
 * copy's references name the winner from now on, so when the winner is
 * renamed through its own site, the references in the copy's roots and in
 * the models minted beside it that carry the winner's name are repointed
 * with the winner's own (`repointSite`): a field model folded onto while an
 * operation's enum of its name is not yet known still carries the
 * operation's response with it when the field merge moves it off the
 * enum's name. The carried site is read by the winner's identity, never by
 * name: a rename of another model of the winner's site leaves it alone,
 * since a model of the copy's site under that name is the copy's site's
 * own, decided on its own (a parent decided after its children, say, which
 * may keep the name the winner's site's model leaves). A site carried onto
 * the copy earlier is carried on to the winner. A winner without a site — a
 * component — is never renamed, so nothing is carried.
 */
function foldOnto(
  copy: Model,
  winner: Model,
  bundleOf: ReadonlyMap<Model, InlineModelBundle>,
  folded: Map<Model, Model>,
): void {
  folded.set(copy, winner);
  const site = bundleOf.get(copy);
  const into = bundleOf.get(winner);
  if (!site || !into || site === into) return;
  const carried = (into.carried ??= []);
  carried.push({ owner: winner, roots: site.roots, models: site.models.filter((m) => m !== copy) });
  for (const entry of site.carried ?? []) {
    if (entry.owner === copy) carried.push({ owner: winner, roots: entry.roots, models: entry.models });
  }
}

/**
 * Move `copies` — contenders of `name` that may not keep it, whether a
 * component of another shape or an enum holds it — off the name, one model
 * per shape: the copies are clustered by shape in document order
 * (`modelFingerprint`), the first of a cluster with a site is renamed
 * through it (`renameInlineCopy`) and every later one is repointed to that
 * name (`repointSite`) and folded onto it, so identical copies that must
 * leave a name share one model under the new one, as they would share the
 * bare name with no claimant (`keepLargestByName`). A cluster identical to a
 * model already minted for copies leaving `name` (`naming.mintedFor`) — by
 * an earlier pass, as the settle moves a component field's copy before any
 * operation is read, or by a field model yielding the name — that is still
 * a site's model joins it the same way, every copy repointed and folded
 * onto it, rather than minting another. Each cluster's rename is noted as
 * `[oagen] Renamed inline model "<name>" → "<renamed>": <reason>`, with the
 * number of sites when more than one shares the model, those an earlier
 * rename moved onto it included. A copy without a site cannot be renamed
 * and is left under `name`, `noSite` said for each. The copies must agree
 * on `deprecated`: a cluster never joins a live copy to a deprecated one
 * (`differOnlyByDeprecation`). The copies an owner does not share are
 * clustered with the flag read apart instead (`settleRefusedCopies`).
 */
function renameClusters(
  name: string,
  copies: readonly Model[],
  naming: InlineModelNaming | undefined,
  bundleOf: ReadonlyMap<Model, InlineModelBundle>,
  folded: Map<Model, Model>,
  reason: string,
  noSite: string,
): void {
  for (const cluster of clustersBy(copies, modelFingerprint)) {
    const leader = mintedLeader(name, modelFingerprint(cluster[0]!), modelFingerprint, naming, bundleOf, folded);
    renameCluster(name, cluster, leader, naming, bundleOf, folded, reason, noSite);
  }
}

/**
 * Settle `copies` — the contenders of `name` an owner does not share, every
 * one of which must leave it — among themselves, as the copies of a name
 * with no owner are settled: clustered by shape with the model's own
 * `deprecated` read apart (`shapeFingerprint`, the reading
 * `differOnlyByDeprecation` gives a deprecated copy beside its live twin),
 * one model per cluster under the first site's qualified name whatever that
 * site's flag (`renameCluster`), so flipping one copy's flag never changes a
 * copy's name: two identical live `object: widget` responses beside a
 * deprecated `Widget` share `GetLegacyWidgetWidget`, and still do once
 * either of them is deprecated (#441 review). A cluster that mixes flags
 * keeps the live definition — its members are identical but for the flag
 * and the documentation, so the first site's model with the flag cleared,
 * documented as the first live member is when that site is a deprecated
 * one (`takeModelDocumentation`: the model's text, each field's and what an
 * inline enum of a field lifts, as a deprecated copy folding onto its live
 * twin leaves the twin's; #673) — and each deprecated
 * member folds onto it with the warning a deprecated copy folding onto its
 * live twin gets (`deprecatedFoldWarning`), its own field, parameter or
 * envelope field still carrying the flag; a cluster is deprecated only when
 * every member is. A model an earlier pass minted for copies leaving `name`
 * (`mintedLeader`) is joined by shape the same way: a live operation copy
 * joining the `PetOwner2` a deprecated `Pet.owner` left the name for makes
 * it live, as its live twin would under no owner, the field keeping its own
 * flag and text and the model taking the live copy's. `noteFor` says why a
 * cluster leaves, and what to say for a member without a site, which stays
 * under `name`.
 */
function settleRefusedCopies(
  name: string,
  copies: readonly Model[],
  naming: InlineModelNaming | undefined,
  bundleOf: ReadonlyMap<Model, InlineModelBundle>,
  folded: Map<Model, Model>,
  noteFor: (cluster: readonly Model[]) => readonly [reason: string, noSite: string],
): void {
  for (const cluster of clustersBy(copies, shapeFingerprint)) {
    const leader = mintedLeader(name, shapeFingerprint(cluster[0]!), shapeFingerprint, naming, bundleOf, folded);
    const joining = cluster.filter((copy) => naming !== undefined && bundleOf.has(copy));
    const members = leader ? [leader, ...joining] : joining;
    const firstLive = members.find((member) => !member.deprecated);
    if (firstLive) {
      for (const member of members) if (member.deprecated) console.warn(deprecatedFoldWarning(name, []));
    }
    const [reason, noSite] = noteFor(cluster);
    const kept = renameCluster(name, cluster, leader, naming, bundleOf, folded, reason, noSite);
    // The model the cluster ends under is its first member's. Deprecated
    // beside a live member, it goes live and is documented as the first
    // live one is, in document order: the copy whose definition a name
    // with no owner would keep (`preferredDefinition`): the fold one
    // operation's success bodies get (`foldLiveCopy`).
    if (kept && firstLive) foldLiveCopy(kept, firstLive);
  }
}

/** `copies` clustered by `shapeOf`, each cluster in the copies' order and the clusters in the order of their first copy. */
function clustersBy(copies: readonly Model[], shapeOf: (model: Model) => string): Model[][] {
  const clusters = new Map<string, Model[]>();
  for (const copy of copies) {
    const shape = shapeOf(copy);
    clusters.set(shape, [...(clusters.get(shape) ?? []), copy]);
  }
  return [...clusters.values()];
}

/**
 * The model an earlier rename minted for copies leaving `name`
 * (`naming.mintedFor`) that a cluster of shape `shape` joins: one of that
 * shape under `shapeOf` that is still a site's — one no site holds, or one
 * folded here, may be gone from the IR.
 */
function mintedLeader(
  name: string,
  shape: string,
  shapeOf: (model: Model) => string,
  naming: InlineModelNaming | undefined,
  bundleOf: ReadonlyMap<Model, InlineModelBundle>,
  folded: Map<Model, Model>,
): Model | undefined {
  return [...(naming?.mintedFor?.get(name)?.keys() ?? [])].find(
    (model) => bundleOf.has(model) && !folded.has(model) && shapeOf(model) === shape,
  );
}

/**
 * Move one cluster of copies off `name` (`renameClusters`): onto `leader`
 * when an earlier rename minted one, else the first copy with a site is
 * renamed through it (`renameInlineCopy`) and leads; every later copy is
 * repointed to the leader's name (`repointSite`) and folded onto it. The
 * rename is noted with `reason` and the number of sites sharing the model;
 * `noSite` is said for a copy without a site. Returns the model the cluster
 * ends under, or none when no copy had a site and no leader was minted.
 */
function renameCluster(
  name: string,
  cluster: readonly Model[],
  leader: Model | undefined,
  naming: InlineModelNaming | undefined,
  bundleOf: ReadonlyMap<Model, InlineModelBundle>,
  folded: Map<Model, Model>,
  reason: string,
  noSite: string,
): Model | undefined {
  for (const copy of cluster) {
    const bundle = naming && bundleOf.get(copy);
    if (!naming || !bundle) {
      console.warn(noSite);
      continue;
    }
    if (leader === undefined) {
      renameInlineCopy(copy, name, bundle, naming);
      leader = copy;
      continue;
    }
    repointSite(bundle, name, leader.name, copy);
    foldOnto(copy, leader, bundleOf, folded);
  }
  const sites = cluster.filter((copy) => naming && bundleOf.has(copy)).length;
  if (naming && leader && sites > 0) {
    const shared = shareMinted(naming, name, leader, sites);
    console.warn(
      `[oagen] Renamed inline model "${name}" → "${leader.name}": ${reason}${shared > 1 ? ` (shared by ${shared} sites)` : ''}`,
    );
  }
  return leader;
}

/**
 * Count `sites` more sites sharing `model`, minted for copies leaving `name`
 * (`InlineModelNaming.mintedFor`), and return how many share it now.
 */
function shareMinted(naming: InlineModelNaming, name: string, model: Model, sites: number): number {
  const mintedFor = (naming.mintedFor ??= new Map());
  const sharing = mintedFor.get(name) ?? new Map<Model, number>();
  mintedFor.set(name, sharing);
  const shared = (sharing.get(model) ?? 0) + sites;
  sharing.set(model, shared);
  return shared;
}

/**
 * The names in `groups`, each after every name the models under it reference
 * (through their fields and named-union variants, at any depth of array,
 * map, union or nullable wrapper) — a post-order walk, so a cycle is cut
 * where it closes and every name appears once. Insertion order breaks ties, so the result is as stable
 * as the document.
 */
function bottomUp(groups: ReadonlyMap<string, Model[]>): string[] {
  const order: string[] = [];
  const visited = new Set<string>();
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    visited.add(name);
    for (const model of groups.get(name) ?? []) {
      for (const ref of collectModelTypeRefs(model)) {
        walkTypeRef(ref, {
          model: (r) => {
            // An explicit `$ref` names a component, never a contender.
            if (!isComponentModelRef(r) && groups.has(r.name)) visit(r.name);
          },
        });
      }
    }
    order.push(name);
  };
  for (const name of groups.keys()) visit(name);
  return order;
}

/** The definition `keepLargestByName` keeps of a name: the one with the most fields, the first declared on a tie (`takesName`). */
function preferredDefinition(models: Model[], bundleOf: ReadonlyMap<Model, InlineModelBundle>): Model {
  let best = models[0]!;
  for (const model of models) if (takesName(model, best, bundleOf)) best = model;
  return best;
}

/** Whether `model` is of the values of a catch-all field (`InlineModelBundle.catchAll`): such a model yields a shared name to a model of another site. */
function yieldsName(model: Model, bundleOf: ReadonlyMap<Model, InlineModelBundle>): boolean {
  return bundleOf.get(model)?.catchAll === true;
}

/**
 * Whether `model` takes a shared name from `held`, the definition that has
 * it so far (`keepLargestByName`). A model of the values of a catch-all
 * field yields to a model of another site (`yieldsName`). Between two
 * models of one kind, the one with more fields takes the name, and `held`
 * keeps it on a tie.
 */
function takesName(model: Model, held: Model, bundleOf: ReadonlyMap<Model, InlineModelBundle>): boolean {
  const yields = yieldsName(held, bundleOf);
  return yields === yieldsName(model, bundleOf) ? model.fields.length > held.fields.length : yields;
}

/**
 * A free name for a copy that must leave `name`: `qualifier` prefixed, as a
 * list-envelope companion or header model is qualified
 * (`GetLegacyWidgetWidget`), or — when the name already starts with the
 * qualifier, as a request body named from its operation does — the name
 * itself; then, while that is taken, a numeric suffix (`CreateNoteRequest2`,
 * `…3`; `GetPetError404No2` and `PetTagV2No2` for a name that ends in a
 * digit, see numberedName), the fallback a header model uses. `reserved`
 * holds every name in play, so the search stops at the first free suffix and
 * the result collides with nothing any pass has minted or will mint.
 */
function mintQualifiedName(name: string, qualifier: string, reserved: ReadonlySet<string>): string {
  const base = name.startsWith(qualifier) ? name : `${qualifier}${name}`;
  if (base !== name && !reserved.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = numberedName(base, n);
    if (!reserved.has(candidate)) return candidate;
  }
}

/**
 * Whether `a` and `b` are the same model but for `deprecated` — one flagged,
 * the other not, and otherwise identical in everything the header registry's
 * `modelFingerprint` reads: every field's name, type, requiredness, limits,
 * default and access flags, and the model's own limits, type parameters and
 * discriminator (names and documentation aside). Only such a pair is
 * interchangeable under one name; a difference in requiredness alone would
 * make a deprecated response promise a field the wire may omit.
 */
function differOnlyByDeprecation(a: Model, b: Model): boolean {
  if (!!a.deprecated === !!b.deprecated) return false;
  return shapeFingerprint(a) === shapeFingerprint(b);
}

/**
 * Same field names with the same types, in any order, and the same
 * named-union variants. Types are compared by their JSON serialization: the
 * parser builds a given shape's TypeRef with the same key order every time,
 * so equal shapes serialize identically. An inline enum serializes with its
 * per-value deprecation (`shapeWithEnumFlags`), so a member deprecated on
 * one side only is a different type. The catch-all field and a property
 * with its name and its type are not the same field (`isCatchAllField`).
 */
function haveSameFields(a: Model, b: Model): boolean {
  const signatures = (m: Model) =>
    new Set([
      ...m.fields.map((f) => `${f.name}:${isCatchAllField(f)}:${JSON.stringify(shapeWithEnumFlags(f.type))}`),
      ...(m.variants ?? []).map((v, i) => `variant${i}:${JSON.stringify(shapeWithEnumFlags(v))}`),
    ]);
  const aSignatures = signatures(a);
  const bSignatures = signatures(b);
  return aSignatures.size === bSignatures.size && [...aSignatures].every((s) => bSignatures.has(s));
}

/** Every type reference in play: each model's fields and variants, each operation's, each webhook's. */
function typeRefsInPlay(
  models: readonly Model[],
  services: readonly Service[],
  webhooks: readonly Webhook[],
): TypeRef[] {
  const refs: TypeRef[] = [];
  for (const model of models) refs.push(...collectModelTypeRefs(model));
  for (const service of services) for (const op of service.operations) refs.push(...collectOperationTypeRefs(op));
  for (const webhook of webhooks) refs.push(...collectWebhookTypeRefs(webhook));
  return refs;
}

/**
 * Repoint every model reference in `models`, `services` and `webhooks`
 * through `renames` in one pass — fields, named-union variants and
 * discriminator mappings alike — each reference read once, so a name one
 * entry vacates and another takes is never chained through; and, when
 * `inlineEnumName` is given, rename every inline enum reference — one
 * carrying its `values`, named by the extractor after the model and field
 * it sits in — through it the same way, returning each name so renamed with
 * the first reference renamed from it, which carries the name it was given
 * until a later pass renames it in turn. A component enum reference carries
 * no values and is left as written.
 */
function rewriteModelRefs(
  models: Model[],
  services: Service[],
  renames: ReadonlyMap<string, string>,
  webhooks: Webhook[] = [],
  inlineEnumName?: (name: string) => string,
): Map<string, EnumRef> {
  for (const model of models) renameModelRefs(model, renames);
  for (const service of services) {
    for (const op of service.operations) {
      renameTypeRefModels(op.response, renames);
      if (op.requestBody) renameTypeRefModels(op.requestBody, renames);
      // The iterator's item type is its own reference when an explicit
      // `dataPath` typed it from the document (`resolveDataPathFromSchema`),
      // not the one `response` holds, so it is rewritten on its own.
      if (op.pagination) renameTypeRefModels(op.pagination.itemType, renames);
      for (const field of op.pagination?.envelopeFields ?? []) renameTypeRefModels(field.type, renames);
      for (const error of op.errors) if (error.type) renameTypeRefModels(error.type, renames);
      for (const header of collectResponseHeaders(op)) renameTypeRefModels(header.type, renames);
      for (const { type } of collectResponseBodyTypes(op)) renameTypeRefModels(type, renames);
      for (const { type } of collectRequestBodyTypes(op)) renameTypeRefModels(type, renames);
      // The operation's callbacks, nested ones included, as a webhook's are (#382).
      for (const callback of op.callbacks ?? []) {
        for (const ref of collectWebhookTypeRefs(callback)) renameTypeRefModels(ref, renames);
      }
    }
  }
  for (const webhook of webhooks) {
    for (const ref of collectWebhookTypeRefs(webhook)) renameTypeRefModels(ref, renames);
  }
  const enumRenames = new Map<string, EnumRef>();
  if (!inlineEnumName) return enumRenames;
  for (const ref of typeRefsInPlay(models, services, webhooks)) {
    walkTypeRef(ref, {
      enum: (r) => {
        if (!r.values) return;
        const name = inlineEnumName(r.name);
        if (name === r.name) return;
        if (!enumRenames.has(r.name)) enumRenames.set(r.name, r);
        r.name = name;
      },
    });
  }
  return enumRenames;
}

/**
 * Fold the operations' and webhooks' inline models into the component
 * models. A component's name, shape and flag are authoritative, and among
 * the inline models a live copy owns a shared name, so `settleSharedNames`
 * runs first: an inline model named like a component keeps the name only
 * when the component admits it (and is then dropped, its references
 * resolving to the component) and takes a qualified name otherwise, so a
 * component is never replaced; the fold below (`keepLargestByName`) only
 * ever joins inline models that agree on `deprecated`. An inline model named
 * like one of the document's enums (`naming.enums`) — a request body or
 * primary response named from its operation, a model nested under one, a
 * list-envelope companion — takes a qualified name the same way, whatever
 * its shape. A copy the caller gave no site to rename from (`naming`) is
 * dropped in favour of the component, with the settle pass's warning; one
 * named like an enum is kept beside it, with a warning, since nothing
 * stands in for it.
 *
 * `declared` are the other models the document declares — the components'
 * own field models, settled first (`settleFieldInlineModels`) and merged
 * later (`mergeFieldInlineModels`) — which own their names here exactly as
 * the components do, as they do in the shape registry: an inline model
 * named like one folds onto it when it admits the shape and takes a
 * qualified name otherwise, decided bottom-up before its parent is compared
 * with anything. Read by name alone, a nested object of a response named
 * like a component field's model would pass for it under a parent the
 * lifted model admits, and be left behind, renamed, once the field merge
 * told the two apart. They are not returned: the caller merges them itself.
 */
export function mergeInlineResponseModels(
  schemaModels: Model[],
  inlineModels: Model[],
  naming?: InlineModelNaming,
  declared: Model[] = [],
): Model[] {
  return [
    ...schemaModels,
    ...settleAgainstComponents([...schemaModels, ...declared], inlineModels, naming, new Set(declared)),
  ];
}

/**
 * Settle the components' own inline field models against the components —
 * the first merge step, run as soon as both are extracted and before any
 * operation or webhook is read (see `parseSpec`): a field object, array
 * item or union variant named like a component shares the name when the
 * component admits it — a deprecated one beside a live component included,
 * the field keeping the flag; only an identical one when the SDK only sends
 * its component (`InlineModelBundle.sent`) — and is dropped, the field
 * resolving to the component; one the component does not admit, one of
 * either flag beside a deprecated component included (#441), takes its
 * qualified name now (`PetOwner2`), its field and every `allOf` copy of it repointed
 * (`settleSharedNames`). Settling the fields first means every
 * later comparison with a component — the shape registry's, the response
 * merge's — reads the component's children by their final names, so a body
 * that `$ref`s a component `GetPetResponseOwner` is never admitted by a
 * component whose `owner` was an inline object of another shape that only
 * later becomes `GetPetResponseOwner2`. A field model named like one of the
 * document's enums (`naming.enums`) — a `Pet.owner` object beside a
 * component enum `PetOwner` — takes its qualified name here too (`PetOwner2`),
 * whatever its shape, so no field model is declared under an enum's name.
 * The IR does declare a model and an enum under one name where the
 * document does: a model component and an enum component whose keys
 * resolve to one name — `Size: { type: 'object', properties }` beside
 * `Sizes: { type: 'string', enum }`, both `Size` (#668) — are both kept, a
 * `Size` in `models` and a `Size` in `enums`, since each `$ref` is typed
 * as the component its key names, and reported by `extractSchemas`:
 * `[oagen] Warning: Component schemas "Size" (a model) and "Sizes" (an
 * enum) both resolve to "Size" — keeping both, each $ref typed as the
 * component it names; a schemaNameTransform can give one a name of its
 * own`. A `schemaNameTransform` that returns another name for one of the
 * keys (its `originalName`) parts the two. A field model named like both —
 * `Pet.owner` beside a model component `PetOwner` and an enum component
 * `pet_owner` — is settled against the model component as against any
 * component (`settleSharedNames`): it shares the name when the component
 * admits it and takes its qualified name otherwise. Returns the field
 * models still competing for a name, the renamed
 * ones under their new names; the response merge that follows settles the
 * operations' and webhooks' models against them as against the components
 * (`mergeInlineResponseModels`, `declared`), and the field merge folds them
 * in (`mergeFieldInlineModels`). A copy dropped here for the object the
 * schema pass itself lifted from the same field needs no record: that
 * object is in the field's site from the moment it is lifted
 * (`fieldInlineModelBundles`, `liftedFieldModelsOf`).
 */
export function settleFieldInlineModels(
  components: Model[],
  fieldInlineModels: Model[],
  naming?: InlineModelNaming,
): Model[] {
  return settleAgainstComponents(components, fieldInlineModels, naming);
}

/**
 * `contenders` settled against `components` (`settleSharedNames`), minus
 * those that folded onto one and those still named like one — a kept copy
 * still carrying a component's name had no site to be renamed from, and the
 * component's definition stands — then one definition per name among what
 * is left (`keepLargestByName`, the pass's own choice, the folded copies'
 * sites carried), so what the caller returns, and what a later pass meets
 * under a name, is the definition that survives. `yielding` names the
 * components that are field models standing in for components, which yield
 * a name to a live copy when deprecated (`settleSharedNames`).
 */
function settleAgainstComponents(
  components: Model[],
  contenders: Model[],
  naming?: InlineModelNaming,
  yielding?: ReadonlySet<Model>,
): Model[] {
  const owners = new Map(components.map((m) => [m.name, m]));
  const { kept } = settleSharedNames(owners, contenders, naming, yielding);
  return keepLargestByName(
    kept.filter((model) => !owners.has(model.name)),
    naming,
  );
}

/**
 * Fold the field extractor's inline models into the models gathered so far.
 * `componentNames` tells a clash with a real component schema apart from one
 * between two inline models: the components are the owners the field models
 * are settled against, and every other existing model — the response pass's
 * inline survivors — competes with the field models for its name like any
 * inline copy.
 *
 * `settleSharedNames` runs first with the components (every existing model,
 * when the caller does not say which are components) as owners: a field
 * model named like a component keeps the name only when the component
 * admits it (and is then dropped, the field resolving to the component) and
 * takes a qualified name otherwise, so a component is never replaced; and a
 * deprecated and a live definition of one name are told apart. The parser
 * has already settled its field models against the components
 * (`settleFieldInlineModels`) and the response pass's models against the
 * field models (`mergeInlineResponseModels`, `declared`), so for it no
 * survivor shares a field model's name any more and this step only folds
 * the field models in; a direct caller's field models are settled here,
 * and a field model of theirs named like an inline survivor of another
 * shape is dropped in favour of the survivor, with a warning naming both
 * shapes, as the earlier definition of an inline name is kept everywhere.
 * The fold below only joins models that agree on the flag. A field model
 * named like one of the document's enums
 * (`naming.enums`) — a `Pet.owner` object beside a component enum
 * `PetOwner` — takes a qualified name (`PetOwner2`) whatever its shape, as
 * the response pass's models do; the parser's field models meet that rule
 * when they are settled (`settleFieldInlineModels`), a direct caller's here.
 * A copy without a site to rename from (`naming`) is dropped in favour of
 * the component, with the settle pass's warning; one named like an enum is
 * kept beside it, with a warning.
 */
export function mergeFieldInlineModels(
  existingModels: Model[],
  fieldInlineModels: Model[],
  componentNames?: Set<string>,
  naming?: InlineModelNaming,
): Model[] {
  const isComponent = (m: Model): boolean => !componentNames || componentNames.has(m.name);
  const owners = new Map(existingModels.filter(isComponent).map((m) => [m.name, m]));
  const { kept, folded } = settleSharedNames(
    owners,
    [...existingModels.filter((m) => !isComponent(m)), ...fieldInlineModels],
    naming,
  );
  const keptSet = new Set(kept);
  // An existing inline model folded onto a live field copy of its shape
  // gives the copy its place; a field copy folded onto anything is simply
  // dropped.
  const promoted = new Set<Model>();
  const retainedModels: Model[] = [];
  for (const model of existingModels) {
    if (isComponent(model) || keptSet.has(model)) {
      retainedModels.push(model);
      continue;
    }
    const winner = folded.get(model);
    if (winner) {
      retainedModels.push(winner);
      promoted.add(winner);
    }
  }

  const modelsByName = new Map(retainedModels.map((m) => [m.name, m]));
  const fieldList = (m: Model): string => m.fields.map((f) => f.name).join(', ') || '(no fields)';

  const deduplicatedFieldModels = fieldInlineModels.filter((model) => {
    if (!keptSet.has(model) || promoted.has(model)) return false;
    const existing = modelsByName.get(model.name);
    if (!existing) return true;
    // Still named like a component: it could not be renamed (no site), and
    // the component's definition stands.
    if (isComponent(existing)) return false;

    const existingFieldNames = new Set(existing.fields.map((f) => f.name));
    const inlineFieldNames = new Set(model.fields.map((f) => f.name));
    const hasDifference =
      model.fields.some((f) => !existingFieldNames.has(f.name)) ||
      existing.fields.some((f) => !inlineFieldNames.has(f.name));
    if (hasDifference) {
      console.warn(
        `[oagen] Warning: Two inline models are named "${model.name}" (fields: ${fieldList(existing)} | ${fieldList(model)}) — keeping the first, the second is dropped`,
      );
    }
    return false;
  });

  return [...retainedModels, ...keepLargestByName(deduplicatedFieldModels, naming)];
}

function hasModelConstDiscriminant(model: Model): boolean {
  return model.fields.some(
    (f) => (f.name === 'object' || f.name === 'type') && f.type.kind === 'literal' && typeof f.type.value === 'string',
  );
}

function isModelReferencedByOthers(name: string, models: Model[], excludeNames: Set<string>): boolean {
  for (const model of models) {
    if (excludeNames.has(model.name)) continue;
    for (const ref of collectModelTypeRefs(model)) {
      let found = false;
      walkTypeRef(ref, {
        model: (r) => {
          if (r.name === name) found = true;
        },
      });
      if (found) return true;
    }
  }
  return false;
}

/**
 * The shape `base` has once `json` folds onto it, as a model of its own:
 * `json`'s fields and its named-union metadata — `variants`,
 * `compositionKind` and `discriminator`, each present or absent exactly as
 * on `json`, so a fold never turns a named union back into a plain object —
 * the two models' own limits (minProperties, dependentRequired, ...) merged
 * with `json`'s winning where both speak, `base`'s own link and `x-*` keys
 * or `json`'s where it has none, and `base`'s name, description and
 * `deprecated`: deprecation names the type the SDK exposes, and that is
 * `base`, so a deprecated `<Name>Json` folded into a live `<Name>` leaves
 * `<Name>` live. The bases `json` is built on (`Model.bases`) come with its
 * fields, each field's `inheritedFrom` included — less a base whose own
 * chain of bases, read through `models`, reaches `base` by either name:
 * `base` itself (`PetJson: { allOf: [{ $ref: Pet }], properties: { extra }
 * }` folded onto `Pet`) or a model built on it (`PetJson` on `Animal` on
 * `Pet`), since a model is no base of its own and the fold would close
 * the chain into a cycle; that entry is dropped and the fields it lent
 * are `base`'s own (#591, Greptile review: the fields came with their
 * origin and the bases were dropped, so a folded model named a base it did
 * not list; round two: `Pet` folded under `Animal`, which extends `Pet`).
 * A base that dispatches by rules `json` does not preserve is never folded
 * (`collapseJsonSuffixModels` refuses it), so this only ever adds union
 * metadata to a plain base or replaces a union's with identical rules. The
 * plan reads it to decide what the folded base admits before anything is
 * written; `applyFold` writes it. Every site that copies one model's shape
 * onto another goes through these two.
 */
function foldedShape(base: Model, json: Model, models: readonly Model[]): Model {
  const self = new Set([base.name, json.name]);
  const byName = new Map(models.map((model) => [model.name, model]));
  const reachesSelf = (name: string, visiting: Set<string>): boolean => {
    if (self.has(name)) return true;
    if (visiting.has(name)) return false;
    visiting.add(name);
    return (byName.get(name)?.bases ?? []).some((ref) => ref.kind === 'model' && reachesSelf(ref.name, visiting));
  };
  const ownOf = (ref: TypeRef | undefined): boolean => ref?.kind === 'model' && reachesSelf(ref.name, new Set());
  const fields = json.fields.map((field) => {
    if (!ownOf(field.inheritedFrom)) return field;
    const { inheritedFrom: _self, ...own } = field;
    return own;
  });
  const bases = (json.bases ?? []).filter((ref) => !ownOf(ref));
  const shape: Model = { ...base, fields };
  delete shape.bases;
  delete shape.variants;
  delete shape.compositionKind;
  delete shape.discriminator;
  if (bases.length > 0) shape.bases = bases;
  if (json.variants) shape.variants = json.variants;
  if (json.compositionKind) shape.compositionKind = json.compositionKind;
  if (json.discriminator) shape.discriminator = json.discriminator;
  if (json.constraints || base.constraints) shape.constraints = { ...base.constraints, ...json.constraints };
  if (!base.externalDocs && json.externalDocs) shape.externalDocs = json.externalDocs;
  if (!base.extensions && json.extensions) shape.extensions = json.extensions;
  return shape;
}

/** Write `foldedShape(base, json, models)` onto `base`, in place. */
function applyFold(base: Model, json: Model, models: readonly Model[]): void {
  const shape = foldedShape(base, json, models);
  delete base.bases;
  delete base.variants;
  delete base.compositionKind;
  delete base.discriminator;
  Object.assign(base, shape);
}

/**
 * The kind of a name the `…Json` fold reads: a model's, or an inline
 * enum's. A name is read among the names of its own kind and no other
 * (#534), so the fold keeps the two apart wherever it reads one.
 */
type NameKind = 'model' | 'enum';

/**
 * A `<Name>Json` model, the `<Name>` model it may fold onto, and every name
 * the `…Json` model reaches (`reachedNames`), by kind — the only names its
 * fold may rename.
 */
interface FoldCandidate {
  readonly jsonModel: Model;
  readonly baseModel: Model;
  readonly reached: Readonly<Record<NameKind, ReadonlySet<string>>>;
}

/**
 * Every name `jsonModel` reaches, by the kind that holds it. Under `model`:
 * its own name and the model references among its fields, variants and
 * mapping targets, and those of every model they name in turn (`byName`),
 * whatever that model is called; a reference no model of `byName` answers
 * is reached and goes no further. Under `enum`: the inline enum references
 * among the same. The two are kept apart because each kind follows only
 * names of its own kind (`foldReading`, #534).
 */
function reachedNames(jsonModel: Model, byName: ReadonlyMap<string, Model>): FoldCandidate['reached'] {
  const reached = { model: new Set([jsonModel.name]), enum: new Set<string>() };
  const walked = new Set([jsonModel]);
  const pending = [jsonModel];
  const reach = (name: string): void => {
    reached.model.add(name);
    const model = byName.get(name);
    if (model && !walked.has(model)) {
      walked.add(model);
      pending.push(model);
    }
  };
  for (let model = pending.pop(); model; model = pending.pop()) {
    for (const ref of collectModelTypeRefs(model)) {
      walkTypeRef(ref, {
        model: (r) => reach(r.name),
        enum: (r) => {
          if (r.values) reached.enum.add(r.name);
        },
      });
    }
    for (const target of Object.values(model.discriminator?.mapping ?? {})) reach(target);
  }
  return reached;
}

/**
 * How every name reads once a set of folds is applied (`foldReading`): one
 * reader per kind, the options every shape comparison of the fold reads
 * under (`ShapeReadOptions`).
 */
interface FoldReading {
  readonly readModelName: (name: string) => string;
  readonly readEnumName: (name: string) => string;
}

/**
 * How every name reads once the `accepted` folds are applied, as a function
 * of the names the models hold now, each kind read among the names of its
 * own kind: a name a fold renames (`innermostFold`: one its `…Json` model
 * reaches as that kind, that begins with that model's name as whole words)
 * reads with that prefix replaced by its base's reading, and the name that
 * gives is read in turn as the same kind, so a child that lands on a name
 * another child of its kind vacates follows it, while one that lands on a
 * name the other kind vacates stops there (#534). `PetJson` reads as `Pet`,
 * `PetJsonWithA` as `PetWithA`, and a model `PetJsonJsonThing` as `PetThing`
 * by way of a child model `PetJsonThing` — as `PetJsonThing` when the fold
 * reaches no model of that name, an inline enum `PetJsonThing` beside it
 * reading as `PetThing` on its own — and `NoteJsonPetJsonToy` as
 * `NotePetToy` under the folds of `NoteJsonPetJson` and `NoteJson`,
 * whichever the document declares first. Every step shortens the name, so
 * the reading ends, and it ends on a name that reads as itself, so no name
 * a model or an enum is renamed to is renamed again. A name no fold renames
 * reads as it is — `PetJsonPatch` beside a `PetJson` that never reaches it,
 * `PetJsonification` whether reached or not: the fold renames no literal
 * and no component enum.
 */
function foldReading(accepted: readonly FoldCandidate[]): FoldReading {
  const read: Record<NameKind, Map<string, string>> = { model: new Map(), enum: new Map() };
  const reading = (name: string, kind: NameKind): string => {
    const known = read[kind].get(name);
    if (known !== undefined) return known;
    const fold = innermostFold(accepted, name, kind);
    // The base is a model whatever kind the name is: a `PetJsonMode` enum
    // reads as `Pet`'s reading plus `Mode`.
    const result = fold
      ? reading(reading(fold.baseModel.name, 'model') + name.slice(fold.jsonModel.name.length), kind)
      : name;
    read[kind].set(name, result);
    return result;
  };
  return { readModelName: (name) => reading(name, 'model'), readEnumName: (name) => reading(name, 'enum') };
}

/**
 * The accepted fold that renames `name`, a name of `kind`, first: of those
 * whose `…Json` model reaches it as that kind (`FoldCandidate.reached`) and
 * whose name it begins with as whole words — the next character, if any,
 * is no lower-case letter, so it starts a word of its own as `splitWords`
 * reads one (`PetJsonPatch`, `PetJson2`, never `PetJsonification`) — the
 * one with the longest name; none when no fold renames it. A model
 * `PetJsonMode` is renamed by a fold that reaches the model, never by one
 * that reaches only an inline enum of that name (#534).
 */
function innermostFold(accepted: readonly FoldCandidate[], name: string, kind: NameKind): FoldCandidate | undefined {
  let innermost: FoldCandidate | undefined;
  for (const candidate of accepted) {
    const prefix = candidate.jsonModel.name;
    if (!candidate.reached[kind].has(name) || !name.startsWith(prefix) || /[a-z]/.test(name.charAt(prefix.length)))
      continue;
    if (!innermost || prefix.length > innermost.jsonModel.name.length) innermost = candidate;
  }
  return innermost;
}

/** The names of the models `model` dispatches to — every model reference among its variants — read under `readModelName`. */
function variantModelNames(model: Model, readModelName: (name: string) => string): Set<string> {
  const names = new Set<string>();
  for (const variant of model.variants ?? []) walkTypeRef(variant, { model: (r) => names.add(readModelName(r.name)) });
  return names;
}

/**
 * Fold every `<Name>Json` model that is a superset of a `<Name>` model onto
 * it: `<Name>` takes the `…Json` model's shape, every reference to the
 * `…Json` model resolves to `<Name>`, and every `<Name>Json…` child — a
 * model or inline enum the `…Json` model reaches (`reachedNames`) whose
 * name begins with `<Name>Json` as whole words, one the extractor named
 * under it or a component it references — is renamed `<Name>…`, or
 * collapsed onto the model that ends under that name when there is one. A
 * model merely spelled that way (`PetJsonPatch` beside a `PetJson` that
 * never reaches it, `PetJsonification`) is no child: it keeps its name and
 * has no say in the fold.
 *
 * Pass 1 keeps, as a candidate, each `…Json` model whose base admits the
 * fold on its own terms (the guards below, read against the models as the
 * document left them). Pass 2 decides the candidates together, so the
 * result depends on the document's names and shapes and never on the order
 * it declares them in: every name is read as it ends once the accepted
 * folds are applied (`foldReading` — a model's name among the models' and
 * an inline enum's among the inline enums', each kind following only names
 * of its own kind (#534); every model reference through
 * `ShapeReadOptions.readModelName` and every inline enum reference through
 * `readEnumName`), a base as the shape it takes (`foldedShape`), and
 *
 * - a candidate whose base dispatches by union rules the `…Json` model does
 *   not preserve, or declares a field the `…Json` model's does not admit
 *   (`fieldAdmits`), is refused;
 * - the models that end under one name are one group: with a model the
 *   folds leave under its own name among them, that model is the holder and
 *   must admit every other (`modelAdmits`), which collapses onto it;
 *   without one, every member must be equivalent (each admits each) and the
 *   first declared keeps the name while the others collapse onto it. A
 *   member not admitted refuses the fold that renames it — the innermost,
 *   when several do — with the union-rules warning when that fold's base
 *   dispatches to the name, else a shape warning. Two folds whose children
 *   would end under one name with different shapes refuse each other.
 * - a name an enum holds and no model keeps admits no model: a member
 *   renamed onto one — a component enum, or an inline enum a model,
 *   operation or webhook carries, read under the folds (the entry the
 *   component pass lifted under such an enum's old name, in `enums`, is
 *   read the same way: it holds that name only as long as the reference
 *   does) — refuses the fold that renames it, so a fold never puts a model
 *   and an enum under one name. A renamed model that lands on the name a
 *   renamed inline enum leaves is no such member: the model stops there
 *   while the enum reads on (#534).
 *
 * A refusal changes how the remaining names read, so the decision is
 * repeated over the folds still accepted until none is refused; a fold is
 * only ever refused, never re-admitted, so this ends. Only then is anything
 * written: each base takes its shape (`applyFold`), every reference is
 * repointed through the reading at once (`rewriteModelRefs`), the folded
 * `…Json` models and the collapsed members are dropped, and the names are
 * set. Nothing is collapsed by name alone, and nothing is half-applied.
 *
 * An inline enum a fold renames or removes was lifted into `enums` under
 * its old name by the component pass (a `…Json` component's field enum):
 * once no reference carries that name — every reference was renamed, or
 * the only one sat on a field the fold replaced (a base's own, which its
 * `…Json` model's of the same name takes the place of down a chain:
 * `PetJson.mode` under `PetJsonJson.mode`) or on a collapsed member
 * (`PetJsonCarrier.mode`, collapsed onto `PetCarrier`), and went with it —
 * the entry is dropped and the collectors that run after the fold lift the
 * reference that carries its reading afresh, the renamed reference or the
 * twin of the one that went (the field or member that took its place reads
 * to the same name) — onto the base's own enum when one has its members
 * (`PetJsonStatus` folds into `PetStatus`), under the new name otherwise
 * (`PetJsonMode` becomes `PetMode`), stepping around a different enum or a
 * model of that name as they do for any inline enum (`PetMode2` beside a
 * component model `PetMode`). So a model that lands on the old name
 * (`PetJsonJsonJsonMode` on `PetJsonMode`) never meets the entry there.
 * Each entry dropped is recorded in `foldedEnums` under its old name with
 * that reference, so the caller can note the name the collectors settle
 * on. An enum in `componentNames` is declared by the document and stays
 * whether referenced or not, as does an entry no reference carried going
 * in: the fold answers only for the references it renames or removes.
 */
export function collapseJsonSuffixModels(
  models: Model[],
  services: Service[],
  webhooks: Webhook[] = [],
  enums: Enum[] = [],
  componentNames: ReadonlySet<string> = new Set(),
  foldedEnums: Map<string, EnumRef> = new Map(),
): Model[] {
  const normalizedModels = [...models];
  const byName = new Map(normalizedModels.map((m) => [m.name, m]));

  // Pass 1: the candidates, each pair on its own, as the document left them.
  const candidates: FoldCandidate[] = [];
  for (const model of normalizedModels) {
    if (!model.name.endsWith('Json')) continue;

    const baseName = model.name.slice(0, -4);
    const baseModel = byName.get(baseName);
    if (!baseModel || model.fields.length <= baseModel.fields.length) continue;

    const jsonFields = new Set(model.fields.map((f) => f.name));
    const isSuperset = baseModel.fields.every((f) => jsonFields.has(f.name));
    if (!isSuperset) continue;

    // Guard: both models have a const discriminant — they are distinct entities
    if (hasModelConstDiscriminant(model) && hasModelConstDiscriminant(baseModel)) continue;

    // Guard: a third model explicitly references the Json-suffix model
    if (isModelReferencedByOthers(model.name, normalizedModels, new Set([model.name, baseName]))) continue;

    // Guard: a live Json model never folds onto a deprecated base — every
    // live reference to it would then resolve to a deprecated type. (The
    // other way round still folds: `<Name>` keeps its own, live, flag.)
    if (baseModel.deprecated && !model.deprecated) {
      console.warn(
        `[oagen] Not merging "${model.name}" into "${baseName}": "${baseName}" is deprecated and "${model.name}" is live`,
      );
      continue;
    }

    candidates.push({ jsonModel: model, baseModel, reached: reachedNames(model, byName) });
  }

  // Pass 2: the folds that hold together, decided as a whole.
  const unionRulesWarning = ({ jsonModel, baseModel }: FoldCandidate): string =>
    `[oagen] Warning: Json-suffix model "${jsonModel.name}" does not preserve the union rules of "${baseModel.name}" — keeping both`;
  const shapeWarning = ({ jsonModel, baseModel }: FoldCandidate, detail: string): string =>
    `[oagen] Warning: Json-suffix model "${jsonModel.name}" does not preserve the shape of "${baseModel.name}": ${detail} — keeping both`;
  const enumWarning = ({ jsonModel, baseModel }: FoldCandidate, child: Model, name: string): string =>
    `[oagen] Warning: Json-suffix model "${jsonModel.name}" is not merged into "${baseModel.name}": "${child.name}" would be renamed "${name}", and enum "${name}" owns the name — keeping both`;

  let accepted = candidates;
  let read = foldReading(accepted);
  for (;;) {
    const { readModelName, readEnumName } = read;
    const options: ShapeReadOptions = read;
    const jsonOf = new Map(accepted.map((candidate) => [candidate.baseModel, candidate.jsonModel]));
    // A `…Json` model that is itself a base (`PetJson` under `PetJsonJson`)
    // passes on the shape it ends with, as the folds are applied.
    const shapeOf = (model: Model): Model => {
      const json = jsonOf.get(model);
      return json ? foldedShape(model, shapeOf(json), models) : model;
    };
    const refused = new Set<FoldCandidate>();
    const refuse = (candidate: FoldCandidate, warning: string): void => {
      if (refused.has(candidate)) return;
      refused.add(candidate);
      console.warn(warning);
    };

    for (const candidate of accepted) {
      const { jsonModel, baseModel } = candidate;

      // Guard: the base is a union — a named union's variants, composition
      // keyword and discriminator, or an allOf+oneOf dispatcher's mapping
      // (such a base may have no fields at all) — that the Json model does
      // not preserve: it has no variants or rules, or different ones.
      // Folding would turn the dispatcher into a plain object, or swap its
      // variants or rules, under operations that already use it (two
      // undiscriminated unions share the rules `oneOf` while dispatching to
      // different members). The variants and the mapping's targets are read
      // under the folds on both sides, so `PetJsonWithName` matches
      // `PetWithName`, and an inline `PetJsonState` enum matches `PetState`
      // with the same members and no other; a literal, or a component
      // enum, as it is. The models the variants name are compared below, as
      // every folded child is. Identical shapes fold as before.
      const baseShape = unionShapeKey(baseModel, (v) => typeShapeKey(v, options), { modelName: readModelName });
      const jsonShape = unionShapeKey(jsonModel, (v) => typeShapeKey(v, options), { modelName: readModelName });
      if (baseShape !== '' && baseShape !== jsonShape) {
        refuse(candidate, unionRulesWarning(candidate));
        continue;
      }

      // Guard: a field both declare must be one the Json model's describes
      // every value of the base's for (`fieldAdmits`: the same type, limits,
      // default and flags, the Json model's no stricter on requiredness or
      // nullability), since the base takes the Json model's fields under
      // operations that already use it. A field that shares only its name
      // — `a: integer` beside `a: string`, or required beside optional —
      // would retype the base, so the fold is refused.
      const jsonFields = new Map(jsonModel.fields.map((f) => [f.name, f]));
      const retyped = baseModel.fields.find((f) => !fieldAdmits(jsonFields.get(f.name)!, f, options));
      if (retyped) refuse(candidate, shapeWarning(candidate, `field "${retyped.name}" has a different shape`));
    }

    // Guard: the models that end under one name. A `<Json>…` child that
    // collapses — a variant model of the union, a nested object, or any
    // model the `…Json` model reaches — must be admitted by the model it
    // collapses onto (both read under the folds), since the child's
    // references then resolve to it and a field the child adds would be
    // lost: a variant of another shape is a different variant even when the
    // fold would give it the base's name. The flag is read as `modelAdmits`
    // reads it (`flagAdmits`): a deprecated child collapses onto a live
    // holder, as a deprecated `<Name>Json` folds onto a live `<Name>`, a
    // live child never onto a deprecated one, and a deprecated child onto a
    // deprecated holder, as a deprecated `<Name>Json` folds onto a
    // deprecated `<Name>` — the holder is the model under a folded name,
    // not a declared owner measured against an inline copy, so
    // `ownerFlagAdmits` (#441) is not asked here and a deprecated pair of
    // children never refuses the merge of two components. A name an enum holds and no
    // model keeps admits no child: a component enum, or an inline enum a
    // model, operation or webhook carries, read as the folds leave it
    // (`readEnumName`), which the collectors lift after the fold — a `toy`
    // query enum `PetToy` of a `pet` service would step past a renamed
    // `PetJsonToy`, and the parameter's type would hang on the fold. The
    // entry the component pass lifted under an inline enum's old name
    // (`enums`) is read the same way, since it holds that name only as long
    // as a reference does: it is dropped below once the fold leaves none
    // carrying it, whether every reference was renamed or the only one went
    // with the folded `…Json` model or collapsed member that carried it (a
    // twin on the base or the holder reads to the same name); a component
    // enum is declared and keeps its name. The names are read
    // per kind, so a renamed model that lands on a name a renamed inline
    // enum leaves (`PetJsonJsonMode` on `PetJsonMode`, whose enum reads on
    // as `PetMode`) meets no enum there (#534). A model the document
    // already keeps under such a name is a holder like any other: a child
    // collapsing onto it adds no type under the name.
    const enumNames = new Set<string>();
    for (const { name } of enums) enumNames.add(componentNames.has(name) ? name : readEnumName(name));
    for (const ref of typeRefsInPlay(normalizedModels, services, webhooks)) {
      walkTypeRef(ref, { enum: (r) => enumNames.add(r.values ? readEnumName(r.name) : r.name) });
    }
    const folded = new Set(accepted.map((candidate) => candidate.jsonModel));
    const groups = new Map<string, Model[]>();
    for (const model of normalizedModels) {
      if (folded.has(model)) continue;
      const name = readModelName(model.name);
      const group = groups.get(name);
      if (group) group.push(model);
      else groups.set(name, [model]);
    }
    for (const [name, members] of groups) {
      const holder = members.find((member) => member.name === name);
      if (!holder && enumNames.has(name)) {
        for (const member of members) {
          const fold = innermostFold(accepted, member.name, 'model')!;
          refuse(fold, enumWarning(fold, member, name));
        }
        continue;
      }
      if (members.length < 2) continue;
      const admits = (owner: Model, member: Model): boolean => modelAdmits(shapeOf(owner), shapeOf(member), options);
      const refuseMember = (member: Model, detail: string): void => {
        const fold = innermostFold(accepted, member.name, 'model')!;
        refuse(
          fold,
          variantModelNames(fold.baseModel, readModelName).has(name)
            ? unionRulesWarning(fold)
            : shapeWarning(fold, detail),
        );
      };
      if (holder) {
        for (const member of members) {
          if (member !== holder && !admits(holder, member)) {
            refuseMember(member, `"${member.name}" would fold onto "${name}", which has a different shape`);
          }
        }
        continue;
      }
      const equivalent = (a: Model, b: Model): boolean => admits(a, b) && admits(b, a);
      for (const member of members) {
        const other = members.find((candidate) => candidate !== member && !equivalent(member, candidate));
        if (other) {
          refuseMember(
            member,
            `"${member.name}" would fold onto "${name}" beside "${other.name}", which has a different shape`,
          );
        }
      }
    }

    if (refused.size === 0) break;
    accepted = accepted.filter((candidate) => !refused.has(candidate));
    read = foldReading(accepted);
  }

  // Apply: shapes, then names, then every reference the kept models, the
  // operations and the webhooks hold, at once.
  const renames = new Map<string, string>();
  for (const model of normalizedModels) {
    const name = read.readModelName(model.name);
    if (name !== model.name) renames.set(model.name, name);
  }
  // The enum names a reference carries as the document stands, before a
  // fold takes any away: the lifted entries the fold answers for below.
  const carried = new Set<string>();
  for (const ref of typeRefsInPlay(normalizedModels, services, webhooks)) {
    walkTypeRef(ref, { enum: (r) => carried.add(r.name) });
  }
  // The deepest fold first: a base that is itself a folded `…Json` model
  // (`PetJson` under `PetJsonJson`) takes its shape before its own base
  // copies it, so `Pet` ends with `PetJsonJson`'s fields and keys whatever
  // the declaration order. A chain's `…Json` names grow by `Json` a link.
  const deepestFirst = [...accepted].sort((a, b) => b.jsonModel.name.length - a.jsonModel.name.length);
  for (const { baseModel, jsonModel } of deepestFirst) applyFold(baseModel, jsonModel, models);

  const removed = new Set<Model>(accepted.map((candidate) => candidate.jsonModel));
  // The model that keeps each name: the one the folds leave under it, else
  // the first declared of those that end under it.
  const keepers = new Map<string, Model>();
  for (const model of normalizedModels) {
    if (removed.has(model)) continue;
    const name = read.readModelName(model.name);
    if (!keepers.has(name) || model.name === name) keepers.set(name, model);
  }
  for (const candidate of accepted) {
    const { jsonModel, baseModel } = candidate;
    console.warn(
      `[oagen] Merged "${jsonModel.name}" into "${read.readModelName(baseModel.name)}" (${jsonModel.fields.length} fields, superset)`,
    );
    // e.g. when AuditLogSchemaJson → AuditLogSchema, also rename
    // AuditLogSchemaJsonTarget → AuditLogSchemaTarget, or collapse it onto
    // an AuditLogSchemaTarget that already exists.
    for (const model of normalizedModels) {
      if (removed.has(model) || innermostFold(accepted, model.name, 'model') !== candidate) continue;
      const name = read.readModelName(model.name);
      if (keepers.get(name) === model) {
        console.warn(`[oagen] Renamed child "${model.name}" → "${name}"`);
      } else {
        removed.add(model);
        console.warn(`[oagen] Collapsed child "${model.name}" into existing "${name}"`);
      }
    }
  }
  for (const model of normalizedModels) if (!removed.has(model)) model.name = read.readModelName(model.name);
  const kept = normalizedModels.filter((m) => !removed.has(m));
  // A folded `…Json` model's fields and variants are its base's now, and a
  // collapsed member is gone, so each reference is rewritten once.
  const enumRenames = rewriteModelRefs(kept, services, renames, webhooks, read.readEnumName);

  // A lifted enum the fold left unreferenced: an entry a reference carried
  // going in and none carries now, because every reference to it was
  // renamed (`enumRenames`), or because the only one sat on a field the
  // fold replaced — a base's own, which its `…Json` model's of the same
  // name takes the place of down a chain — or on a collapsed member, and
  // went with it. The entry is dropped either way, and noted under a
  // reference that carries its reading now, one carrying its values, which
  // the collectors lift: the first renamed from it, else the twin of the
  // one that went — the field or member that took its place reads to the
  // same name (`fieldAdmits`, `modelAdmits`), so a twin always carries it.
  // A component enum stays, as does an entry no reference carried going in.
  const inPlay = new Set<string>();
  const carriers = new Map<string, EnumRef>();
  for (const ref of typeRefsInPlay(kept, services, webhooks)) {
    walkTypeRef(ref, {
      enum: (r) => {
        inPlay.add(r.name);
        if (r.values && !carriers.has(r.name)) carriers.set(r.name, r);
      },
    });
  }
  const drop = (oldName: string, ref: EnumRef): void => {
    const index = enums.findIndex((e) => e.name === oldName);
    if (index < 0) return;
    enums.splice(index, 1);
    foldedEnums.set(oldName, ref);
  };
  for (const [oldName, ref] of enumRenames) {
    if (!componentNames.has(oldName) && !inPlay.has(oldName)) drop(oldName, ref);
  }
  for (const name of enums.map((e) => e.name)) {
    if (componentNames.has(name) || !carried.has(name) || inPlay.has(name)) continue;
    drop(name, carriers.get(read.readEnumName(name))!);
  }

  return kept;
}
