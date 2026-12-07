import type { Field, Model, TypeRef } from './types.js';
import { ownFieldsOf, unionComponentOf } from './union-component.js';

/**
 * Which field of a request body a name refers to. A group of
 * `x-mutually-exclusive-body-groups` names fields of the body, and each
 * member of the group has the type of the field that it names. The parser
 * asks this module for that field when it types a member
 * (`settleBodyGroupMembers`). The public-client surface asks it when it
 * narrows a body and reads a member again (`toPublicClientSurface`). The two
 * go through one function, so a member has the same type in the two.
 *
 * The module answers a second question from the same models: which names
 * each value of a request body has a field for (`sharedBodyFieldNames`). The
 * public-client surface asks it for a body before and after it narrows that
 * body, to find the query parameters that the body gets or loses
 * (`Operation.bodyOwnedQueryParams`).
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

/**
 * The doc text of the field that holds the values of the
 * `additionalProperties` keyword of a model. The parser writes it on that
 * field, and on no other field (`catchAllFieldOf` in `parser/schemas.ts`).
 */
export const CATCH_ALL_FIELD_DESCRIPTION = 'Additional properties not captured by named fields';

/**
 * Whether `field` holds the values of the `additionalProperties` keyword of
 * its model (`Model.fields`). That field takes the keys that no named field
 * has. It is not a property named `additionalProperties` on the wire, so it
 * is not a field that a query parameter of that name can go into.
 *
 * The parser gives that field the name `additionalProperties`, a map type,
 * and the doc text `CATCH_ALL_FIELD_DESCRIPTION`. A document can declare a
 * property with that name too, also with a map type. Such a property is a
 * field as each other, and only the doc text tells the two apart. So a
 * model can have the two: the property, and after it the field of the
 * keyword.
 */
export function isCatchAllField(field: Field): boolean {
  return (
    field.name === 'additionalProperties' &&
    field.type.kind === 'map' &&
    field.description === CATCH_ALL_FIELD_DESCRIPTION
  );
}

/**
 * The names of the fields that each value of the request body `body` has,
 * as the models give them. `models` holds the models of the spec by name.
 *
 * - A body that is a model has each field of `Model.fields`. One field is
 *   not a named field: the map that holds the values of the
 *   `additionalProperties` keyword (`isCatchAllField`).
 * - A union component is read by its variants (`Model.variants`). A value of
 *   the union is a value of one variant, so only a name that each variant
 *   has is in the result. The own `fields` of such a component hold the
 *   properties of its inline variants, and are not read. An alias of a
 *   union component is read by the variants of that component, as in
 *   `declaredBodyField` (`unionComponentOf`).
 * - A model that dispatches on a discriminator without `Model.variants` has
 *   its own fields. A value of it is also a value of one model of
 *   `discriminator.mapping`, so the result holds the names that each of
 *   those models has too. `unionComponentOf` reads such a model as a union
 *   of the models of its mapping, and a model that leads to a union through
 *   its bases as that union. The result then holds the fields that those
 *   models have themselves (`ownFieldsOf`), and the names that each variant
 *   has. A model that the mapping of its own union names is one variant,
 *   and it is read by its own fields and by its own mapping.
 * - A body that is an inline union is read by its variants: a `oneOf`, an
 *   `anyOf`, a `type` list. A variant that is not a model has no field, so
 *   such a union has no name in the result.
 * - A `nullable` wrapper is read as the type that it wraps.
 * - Each other body has no field: an array, a map, a primitive, an enum.
 *   An operation without `requestBody` has none, and a model that `models`
 *   does not hold has none.
 *
 * A model on `path` is not read again and gives no name, so a union that
 * names itself ends.
 *
 * The parser asks the same question of the schema, when it reads which
 * query parameters the body owns (`collectBodyPropertyNames` in
 * `parser/operations.ts`). The two give one answer for a body that is a
 * model with properties of its own (also through `allOf`), and for a union
 * of such models. The models do not give the answer of the schema for each
 * body:
 *
 * - A model that the parser builds from an `allOf` with a `oneOf` member, or
 *   from `properties` beside a `oneOf`, holds the fields of each branch.
 *   The models do not tell a field of one branch from a field of each
 *   value, so this function gives the two.
 * - A model that dispatches on a discriminator whose `mapping` names a part
 *   of the variants holds only the variants of that `mapping`. This
 *   function gives a name that each of those has, also when a variant
 *   outside the `mapping` does not have it.
 * - A property that no model of the body holds is not in the result: a
 *   property beside a `oneOf` of `$ref`s in an inline body, and a property
 *   written `false`.
 *
 * So no reader takes the result as the place of a parameter. The
 * public-client surface compares the result for a body before and after it
 * narrows that body, and moves only a query parameter whose answer changes
 * (`bodyOwnedQueryParamNames` in `body-owned-query-params.ts`).
 *
 * Example: the body is `oneOf: [Dog, Cat]`. `Dog` declares `name` and
 * `breed`, and `Cat` declares `name` and `indoor`. The result is `name`.
 * For the body `oneOf: [Dog]` the result is `name` and `breed`.
 */
export function sharedBodyFieldNames(
  body: TypeRef | undefined,
  models: ReadonlyMap<string, Model>,
  path: ReadonlySet<string> = new Set(),
): Set<string> {
  if (!body) return new Set();
  if (body.kind === 'nullable') return sharedBodyFieldNames(body.inner, models, path);
  const inEach = (variants: readonly TypeRef[], on: ReadonlySet<string>): Set<string> => {
    let shared: Set<string> | undefined;
    for (const variant of variants) {
      const names = sharedBodyFieldNames(variant, models, on);
      shared = shared ? new Set([...shared].filter((name) => names.has(name))) : names;
    }
    return shared ?? new Set();
  };
  if (body.kind === 'union') return inEach(body.variants, path);
  if (body.kind !== 'model' || path.has(body.name)) return new Set();
  const model = models.get(body.name);
  if (!model) return new Set();
  const component = unionComponentOf(model.name, models);
  if (component) {
    if (path.has(component.union.name)) return new Set();
    const names = [...component.aliases.map((alias) => alias.name), component.union.name];
    const own = ownFieldsOf(component, models).filter((field) => !isCatchAllField(field));
    return new Set([...own.map((field) => field.name), ...inEach(component.variants, new Set([...path, ...names]))]);
  }
  const on = new Set([...path, model.name]);
  const own = new Set(model.fields.filter((field) => !isCatchAllField(field)).map((field) => field.name));
  const dispatched = Object.values(model.discriminator?.mapping ?? {});
  if (dispatched.length === 0) return own;
  const mapped = inEach(
    dispatched.map((name): TypeRef => ({ kind: 'model', name })),
    on,
  );
  return new Set([...own, ...mapped]);
}
