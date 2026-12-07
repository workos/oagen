import type { Field, Model, TypeRef } from './types.js';

/**
 * Which models are a union component: a model with `variants`, or an alias
 * of such a model. The public-client surface asks this module when it reads
 * a request body (`toPublicClientSurface`). `declaredBodyField` asks it when
 * it reads the field that a member of a body group names. The two go
 * through one function, so an alias is the same union for the two.
 */

/** The name of the model that `ref` names, through a `nullable` wrapper. */
function modelNameOf(ref: TypeRef): string | undefined {
  if (ref.kind === 'nullable') return modelNameOf(ref.inner);
  return ref.kind === 'model' ? ref.name : undefined;
}

/** A union component as a reader reads it: by its own name, or by the name of an alias of it (`unionComponentOf`). */
export interface UnionComponent {
  /** The model that has the variants. */
  union: Model;
  /** The variants of `union`. */
  variants: TypeRef[];
  /** The aliases that lead to `union`, from the model that the caller named. Empty when that model is `union`. */
  aliases: Model[];
}

/**
 * The union component that the model named `name` is: the model itself
 * when it has `variants`, or the union component that its aliases lead to.
 * This is the one function that says if a model is a union component. Each
 * reader of a body asks it. In `toPublicClientSurface`: pass 1 for the
 * marks, pass 2 for the bodies, their views and the fields of a body
 * (`bodyModelOf`), pass 3 for the copies of an earlier run. And
 * `declaredBodyField`, for the field that a member of a body group names.
 *
 * An alias is a component that is only a `$ref` to another component
 * (`Alias: { $ref: NewPet }`), or an `allOf` of that one `$ref`. Text,
 * flags, limits and `x-*` keys beside the reference do not change that.
 * The parser gives an alias a model of its own, with the component that it
 * names as its one base and with no `variants`. For a union component,
 * that model has the discriminator mapping of the union, or the properties
 * of the variants as optional fields. A value of the alias is a value of
 * one variant, so a body that refers to the alias is the body of the
 * union. For example, `Alias: { $ref: NewPet }` over
 * `NewPet: oneOf [Dog, Cat]` gives `Alias { bases: [NewPet] }`, and the
 * body `$ref: Alias` has the variants `Dog` and `Cat`.
 *
 * A model with one base is an alias only when it declares no field of its
 * own: a variant of the union declares each of its fields
 * (`declaresField`). The parser gives an alias no other field. A component
 * that adds a property to the union (`allOf: [{ $ref: NewPet }]` with
 * `properties` beside it) has a field that no variant declares. It is not
 * an alias, and the run reads it as the object model that it is. The IR
 * does not tell a property of the component from a property of a variant.
 * So a component that declares again a property of a variant is read as an
 * alias: each of its values is a value of one variant.
 *
 * An alias can name an alias. The walk follows the one base of each model
 * and ends at a model with `variants`. It does not read a model two times,
 * so a chain that comes back to itself gives `undefined`.
 *
 * The run reads the link from `Model.bases` only. The parser keeps the
 * base of an alias only while a variant of the union agrees with each field
 * of the alias. The alias of a union with a discriminator mapping has no
 * field, so it keeps its base. Without such a mapping, the parser removes
 * the base in some documents: when a variant requires a property, for
 * example, or when two variants declare one property with two types. The
 * parser gives no base for a union component with no variant either. Such
 * a model has no link to the union, and the run reads it as an object
 * model.
 */
export function unionComponentOf(name: string, models: ReadonlyMap<string, Model>): UnionComponent | undefined {
  const aliases: Model[] = [];
  const read = new Set<string>();
  let model = models.get(name);
  while (model && !model.variants) {
    const base = model.bases?.length === 1 ? modelNameOf(model.bases[0]) : undefined;
    if (base === undefined || read.has(model.name)) return undefined;
    read.add(model.name);
    aliases.push(model);
    model = models.get(base);
  }
  if (!model?.variants) return undefined;
  const variants = model.variants;
  const declared = (field: Field): boolean =>
    variants.some((variant) => declaresField(variant, field.name, (other) => models.get(other), new Set()));
  if (aliases.some((alias) => !alias.fields.every(declared))) return undefined;
  return { union: model, variants, aliases };
}

/**
 * Whether variant `ref` of a union declares a field named `name`. A union
 * is read by its variants, as a body is: the own `fields` of a
 * union component hold the properties of its inline variants only. Each other model
 * is read by its fields and by its bases: an alias of a union component
 * with a discriminator mapping has no field, and the variants of that
 * component declare its fields. `read` gives the model of a name, as the reader reads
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
