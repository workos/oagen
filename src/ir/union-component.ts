import type { Field, Model, TypeRef } from './types.js';

/**
 * Which models are a union component: a model with `variants`, an object
 * model that has its variants in its discriminator mapping only, or a model
 * that leads to one of the two through its bases. The public-client surface
 * asks this module when it reads a request body (`toPublicClientSurface`).
 * `declaredBodyField` asks it when it reads the field that a member of a
 * body group names. The two go through one function, so such a model is
 * the same union for the two.
 */

/** The name of the model that `ref` names, through a `nullable` wrapper. */
function modelNameOf(ref: TypeRef): string | undefined {
  if (ref.kind === 'nullable') return modelNameOf(ref.inner);
  return ref.kind === 'model' ? ref.name : undefined;
}

/** A union component as a reader reads it: by its own name, or by the name of a model that composes it (`unionComponentOf`). */
export interface UnionComponent {
  /** The model that has the variants: in `variants`, or in its discriminator mapping only (`unionVariantsOf`). */
  union: Model;
  /** The variants of `union`. */
  variants: TypeRef[];
  /** The models that lead to `union` through their bases, from the model that the caller named: the models of each path, each one time. Empty when that model is `union`. */
  aliases: Model[];
}

/**
 * The variants of a model that is a union by itself, or `undefined` for a
 * model that is none. The IR has two such models:
 *
 * - A union component: a model with `variants`.
 * - A model with a `discriminator` and without `variants`. The parser
 *   gives that model for a component that composes a union with other
 *   members: `allOf: [{ $ref: Base }, { oneOf: [...] }]`, `properties`
 *   beside the `oneOf`, a `oneOf` beside an `anyOf`. The model is an object
 *   model, and its mapping alone names the variants (`Model.discriminator`).
 *   So the variants are the models that the mapping names, each one time,
 *   in the order of the mapping.
 *
 * The parser gives the second model only when it finds a discriminator
 * mapping for the union: the `mapping` of the keyword, or one property that
 * each variant pins to a value. Without such a mapping, the parser gives
 * the model the properties of each variant as optional fields. The IR then
 * has no link from the model to the variants, and the model is not a union
 * for the run. A discriminator with an empty mapping names no variant, so
 * such a model is not a union either.
 */
export function unionVariantsOf(model: Model): TypeRef[] | undefined {
  if (model.variants) return model.variants;
  // Dispatch to an allOf child does not constrain which objects the parent
  // accepts. A public mark on a child cannot opt the parent into a union.
  if (model.discriminator?.allOfParent) return undefined;
  const targets = [...new Set(Object.values(model.discriminator?.mapping ?? {}))];
  return targets.length > 0 ? targets.map((name): TypeRef => ({ kind: 'model', name })) : undefined;
}

/**
 * The union that the model named `name` composes, read from the IR alone:
 * the model itself when it is a union by itself (`unionVariantsOf`), or the
 * union that its bases lead to. `aliases` holds the models on the way.
 *
 * A model can lead to a union through its bases in three ways:
 *
 * - An alias: a component that is only a `$ref` to another component
 *   (`Alias: { $ref: NewPet }`), or an `allOf` of that one `$ref`. Text,
 *   flags, limits and `x-*` keys beside the reference do not change that.
 * - A component that adds to the union: `allOf: [{ $ref: NewPet }, {
 *   properties: { note } }]`, or `properties` beside that `allOf`.
 * - A component with a second base: `allOf: [{ $ref: Base }, { $ref:
 *   NewPet }]`.
 *
 * The parser gives each of them a model of its own, with the component
 * that it names among its `bases` and with no `variants`. That model has
 * the discriminator mapping of the union, or the properties of the
 * variants as optional fields. A value of the model is a value of one
 * variant, with the properties that the model adds. For example,
 * `Alias: { $ref: NewPet }` over `NewPet: oneOf [Dog, Cat]` gives
 * `Alias { bases: [NewPet] }`, and the body `$ref: Alias` has the variants
 * `Dog` and `Cat`.
 *
 * A base that leads to a union comes before the mapping of the model
 * itself: the mapping of such a model is a copy of the mapping of that
 * union. The walk follows each base, and a model can lead to an alias.
 * `aliases` holds the models of each path to the union, each one time. So
 * the order of the bases does not change the result. For example, `Hound`
 * extends `Pet`, and `W` is `allOf: [{ $ref: Pet }, { $ref: Hound }]`. `W`
 * leads to `Pet` through `Hound` too, in each order of its two bases.
 *
 * A model with two bases that lead to two unions gives `undefined`: the run
 * does not read a model that composes two unions through its bases. That
 * holds at each depth, so a model that leads to such a model gives
 * `undefined` too.
 *
 * The walk reads each model one time, and a model that two paths share is
 * a model of the two paths. So the work grows with the number of the models
 * and of their bases, and not with the number of the paths: a chain in
 * which each component extends the two components before it has more paths
 * than a run can read. A chain of bases that comes back to itself ends for
 * the same reason. In such a chain, a model with a mapping that leads to
 * another model with a mapping is not a union by itself.
 *
 * The run reads the link from `Model.bases` only. The parser keeps the
 * base of an alias only while a variant of the union agrees with each field
 * of the alias. The alias of a union with a discriminator mapping has no
 * field of a variant, so it keeps its base. Without such a mapping, the
 * parser removes the base in some documents: when a variant requires a
 * property, for example, or when two variants declare one property with two
 * types. The parser gives no base for a union component with no variant
 * either. Such a model has no link to the union, and the run reads it as an
 * object model.
 *
 * This function says which union a model extends. It does not say that a
 * body which names the model is that union: `unionComponentOf` adds one
 * test for that. A view of the public-client surface asks this function
 * for each model that a narrowed body reaches (`BodyViews.modelIn`): each
 * model that extends a narrowed union loses what the union loses, a variant
 * that extends its own union too.
 */
export function unionBehind(name: string, models: ReadonlyMap<string, Model>): UnionComponent | undefined {
  const start = models.get(name);
  if (!start) return undefined;
  if (start.variants) return { union: start, variants: start.variants, aliases: [] };
  // The walk. `reached` holds each model without `variants` that the bases lead to, `start` first.
  // A union component ends its path. `readers` gives, for a model, the models that name it as a base.
  const reached: Model[] = [];
  const components = new Set<Model>();
  const readers = new Map<Model, Model[]>();
  const read = new Set<Model>();
  const next = [start];
  while (next.length > 0) {
    const model = next.pop() as Model;
    if (read.has(model)) continue;
    read.add(model);
    reached.push(model);
    const bases: Model[] = [];
    for (const ref of model.bases ?? []) {
      const baseName = modelNameOf(ref);
      const base = baseName === undefined ? undefined : models.get(baseName);
      if (base && base !== model) bases.push(base);
    }
    for (const base of bases) {
      const above = readers.get(base);
      if (above) above.push(model);
      else readers.set(base, [model]);
      if (base.variants) components.add(base);
    }
    // The first base is read first, so `reached` has the order of the bases.
    for (let i = bases.length - 1; i >= 0; i--) if (!bases[i].variants) next.push(bases[i]);
  }
  /** The models of the walk that lead to one of `targets`, through one base or more. */
  const leadTo = (targets: Model[]): Set<Model> => {
    const found = new Set<Model>();
    const work = [...targets];
    while (work.length > 0) {
      for (const reader of readers.get(work.pop() as Model) ?? []) {
        if (found.has(reader)) continue;
        found.add(reader);
        work.push(reader);
      }
    }
    return found;
  };
  // A model with a mapping is a union by itself only when it leads to no other union: its mapping
  // is else a copy of the mapping of that union.
  const withMapping = reached.filter((model) => unionVariantsOf(model) !== undefined);
  const extend = leadTo([...components, ...withMapping]);
  const unions = [...components, ...withMapping.filter((model) => !extend.has(model))];
  const variants = unions.length === 1 ? unionVariantsOf(unions[0]) : undefined;
  if (!variants) return undefined;
  const lead = leadTo(unions);
  return { union: unions[0], variants, aliases: reached.filter((model) => lead.has(model)) };
}

/**
 * The union component that the model named `name` is, for a request body
 * that names the model: the model itself when it is a union by itself, or
 * the union that it composes through its bases (`unionBehind`). This is
 * the one function that says if a model is a union component. Each reader
 * of a body asks it. In `toPublicClientSurface`: pass 1 for the marks,
 * pass 2 for the bodies, their views and the fields of a body
 * (`bodyModelOf`). And `declaredBodyField`, for the field that a member of
 * a body group names.
 *
 * So three kinds of model are a union for a body:
 *
 * - a union component (`NewPet: oneOf [Dog, Cat]`);
 * - an object model with a discriminator mapping: a component that
 *   composes an inline union with a base or with properties
 *   (`unionVariantsOf`). The variants are the models that its mapping
 *   names;
 * - a model that leads to one of the two through its bases: an alias, or a
 *   component that adds a property or a second base to the union.
 *
 * One model that leads to a union is not that union: a model that the
 * discriminator mapping of the union names. The mapping names the model of
 * each variant, so such a model is one variant. For example, `Pet` is
 * `oneOf [Dog, Cat]` with `mapping: { dog: Dog, cat: Cat }`, and `Dog` is
 * `allOf: [{ $ref: Pet }, { properties: { bark } }]`. The parser gives
 * `Dog` the base `Pet` and a copy of the mapping. A body `$ref: Dog` sends
 * a `Dog`, and never a `Cat`: it is not the union, and the mark of `Cat`
 * does not keep its operation. The same holds for a model that extends
 * such a variant, also when the union is one of its bases too (`allOf: [{
 * $ref: Pet }, { $ref: Dog }]`, in each order). And it holds for an object
 * model whose own mapping names the model itself. A union component (a model with `variants`) is always a
 * union.
 *
 * The IR does not tell a property that the component declares from a
 * property of a variant, when the parser gives the component the
 * properties of the variants as fields. `narrowAlias` of the public-client
 * surface says which fields such a model keeps.
 */
export function unionComponentOf(name: string, models: ReadonlyMap<string, Model>): UnionComponent | undefined {
  const found = unionBehind(name, models);
  if (!found) return undefined;
  const named = new Set(Object.values(found.union.discriminator?.mapping ?? {}));
  const onTheWay = found.union.variants ? found.aliases : [...found.aliases, found.union];
  return onTheWay.some((model) => named.has(model.name)) ? undefined : found;
}

/**
 * The fields that the models of union `component` have themselves, beside
 * the fields of its variants: the fields of each model that leads to the
 * union, and of the union itself when it is an object model that has its
 * variants in its mapping only. Each value of a body that names such a
 * model has a place for a field that the model adds to the union. The own
 * `fields` of a union component are not in the result: they hold the
 * properties of its inline variants.
 *
 * The IR does not say where a field of such a model comes from, so each
 * model gives its fields by one of three rules:
 *
 * - A model that has the mapping of the union gives each of its fields:
 *   the union has its variants in its mapping only, or an entry of the
 *   mapping of the model names a variant. The parser found a mapping for
 *   the union there, so the model has no property of a variant as a field.
 * - A model without that mapping, of which a variant declares each field,
 *   gives none. That is an alias: the parser gives it the properties of
 *   each variant as optional fields, and the variants give those names.
 * - A model without that mapping that has a field that no variant declares
 *   gives each of its fields. It adds to the union. Its other fields can be
 *   properties of one variant, and the IR does not tell them from a
 *   property that the component declares again. So the result can hold a
 *   field of one variant, and it never lacks a field that such a component
 *   declares itself.
 *
 * `models` holds the models that the variants name.
 */
export function ownFieldsOf(component: UnionComponent, models: ReadonlyMap<string, Model>): Field[] {
  const { union, variants } = component;
  const holders = union.variants ? component.aliases : [...component.aliases, union];
  const named = new Set([...variants.map(modelNameOf), ...Object.values(union.discriminator?.mapping ?? {})]);
  const hasMapping = (holder: Model): boolean =>
    !union.variants || Object.values(holder.discriminator?.mapping ?? {}).some((target) => named.has(target));
  const declared = (field: Field): boolean =>
    variants.some((variant) => declaresField(variant, field.name, (other) => models.get(other), new Set()));
  return holders.flatMap((holder) => (hasMapping(holder) || !holder.fields.every(declared) ? holder.fields : []));
}

/**
 * Whether variant `ref` of a union declares a field named `name`. A union
 * is read by its variants, as a body is: the own `fields` of a
 * union component hold the properties of its inline variants only. Each other model
 * is read by its fields and by its bases: a model that leads to a union
 * with a discriminator mapping has no field of a variant, and the variants
 * of that union declare their fields. `read` gives the model of a name, as the reader reads
 * it. `done` holds the models that the walk read, so a model that refers to
 * itself ends.
 */
export function declaresField(
  ref: TypeRef,
  name: string,
  read: (name: string) => Model | undefined,
  done: Set<string>,
): boolean {
  if (ref.kind === 'nullable') return declaresField(ref.inner, name, read, done);
  const inner = ref;
  if (inner.kind === 'union') return inner.variants.some((v) => declaresField(v, name, read, done));
  if (inner.kind !== 'model' || done.has(inner.name)) return false;
  done.add(inner.name);
  const model = read(inner.name);
  if (!model) return false;
  if (model.variants) return model.variants.some((v) => declaresField(v, name, read, done));
  return (
    model.fields.some((f) => f.name === name) || (model.bases ?? []).some((b) => declaresField(b, name, read, done))
  );
}
