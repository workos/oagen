import type { Field, Model, TypeRef } from './types.js';
import { unionComponentOf } from './union-component.js';

/**
 * Which field of a request body a name refers to. A group of
 * `x-mutually-exclusive-body-groups` names fields of the body, and each
 * member of the group has the type of the field that it names. The parser
 * asks this module for that field when it types a member
 * (`settleBodyGroupMembers`). The public-client surface asks it when it
 * narrows a body and reads a member again (`toPublicClientSurface`). The two
 * go through one function, so a member has the same type in the two.
 */

/** A field of a request body, with the name of the model that declares it (`declaredBodyField`). */
export interface DeclaredField {
  /** The name of the model that has the field. */
  owner: string;
  field: Field;
}

/**
 * The field named `name` of the request body `body`, with the model that
 * declares it. `models` holds the models of the spec by name. The result is
 * `undefined` when the body has no field of that name.
 *
 * - A body that is a model has the fields of that model. A field that the
 *   model has through `allOf` is a field of the model. A union component
 *   with inline variants is such a model too: the parser gives it the
 *   properties of each inline variant as its own `fields`. An emitter writes
 *   the body from those fields, so the field of the component is the result,
 *   and not the field of the variant model.
 * - A union component that has no field of that name itself is read by its
 *   variants. That is each union component whose variants are `$ref`s.
 * - An alias of a union component that has no field of that name itself is
 *   read by the variants of that component (`unionComponentOf`). For
 *   example, the body is `Alias: { $ref: NewPet }`, and `NewPet` is
 *   `oneOf: [Dog, Cat]` with a discriminator mapping. The parser gives such
 *   an alias no field, so `breed` is the field of `Dog`.
 * - A body that is an inline union is read by its variants: a `oneOf`, an
 *   `anyOf`, a `type` list. No model has the fields of the body then.
 * - When two or more variants of a union declare the field, the result is
 *   the field of the last one. A variant that is a union itself is read at
 *   its place, by this same rule.
 * - A `nullable` wrapper is read as the type that it wraps.
 * - Each other body has no field: an array, a map, a primitive, an enum.
 *   An operation without `requestBody` has none.
 *
 * A model on `path` is not read again, so a union that names itself ends,
 * with or without an alias on the way.
 *
 * Example: the body is `oneOf: [Dog, Cat]`, and the two models declare
 * `size`. The result for `size` is the field of `Cat`, with the owner
 * `Cat`. The result for `breed`, which only `Dog` declares, is the field of
 * `Dog`.
 */
export function declaredBodyField(
  body: TypeRef | undefined,
  name: string,
  models: ReadonlyMap<string, Model>,
  path: ReadonlySet<string> = new Set(),
): DeclaredField | undefined {
  if (!body) return undefined;
  if (body.kind === 'nullable') return declaredBodyField(body.inner, name, models, path);
  const lastOf = (variants: readonly TypeRef[], on: ReadonlySet<string>): DeclaredField | undefined => {
    let found: DeclaredField | undefined;
    for (const variant of variants) found = declaredBodyField(variant, name, models, on) ?? found;
    return found;
  };
  if (body.kind === 'union') return lastOf(body.variants, path);
  if (body.kind !== 'model' || path.has(body.name)) return undefined;
  const model = models.get(body.name);
  if (!model) return undefined;
  const field = model.fields.find((f) => f.name === name);
  if (field) return { owner: model.name, field };
  const component = unionComponentOf(model.name, models);
  if (!component || path.has(component.union.name)) return undefined;
  const names = [...component.aliases.map((alias) => alias.name), component.union.name];
  return lastOf(component.variants, new Set([...path, ...names]));
}
