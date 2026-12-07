import type { Model, Parameter, ParameterGroup, Service, TypeRef } from '../ir/types.js';
import { typeRefConstraints } from '../ir/types.js';
import { declaredBodyField } from '../ir/body-field.js';

/**
 * The type of each member of a group of `x-mutually-exclusive-body-groups`.
 *
 * A member of such a group names a field of the request body. So a member
 * has the type and the doc text of the field of the model that declares it:
 * the same `TypeRef`, with the same model name or enum name. The parser does
 * not type a member from the schema a second time. A second type gets a name
 * of its own (`Size` beside the `CreatePetRequestSize` of the field), and no
 * model or enum of the spec has that name.
 *
 * `declaredBodyField` finds the field (`src/ir/body-field.ts`). It reads
 * `Operation.requestBody` and the models, so each body gives its fields: a
 * `oneOf` or an `anyOf` of inline objects or of `$ref`s, a `$ref` to a union
 * component, a variant that has the field through `allOf`, and a body that
 * is one model.
 *
 * The parser calls `settleBodyGroupMembers` two times. The operation reader
 * calls it when each operation has its models (`extractOperations`). Then
 * `parseSpec` calls it again after the last pass that can rename a model or
 * an enum, with the models of the spec. The second call gives the result.
 */

/**
 * The label of the operation of each group of
 * `x-mutually-exclusive-body-groups` that the parser built, for the warning.
 * `ParameterGroup.kind` says which group is a body group, not this map.
 */
const bodyGroupOperations = new WeakMap<ParameterGroup, string>();

/** The type of a member until its field is known, and of a member that names no field of the body. */
function unresolvedMemberType(): TypeRef {
  return { kind: 'primitive', type: 'string' };
}

/**
 * A member of a body group as the operation reader builds it: the name, and
 * the type `string` until `settleBodyGroupMembers` reads the field. A member
 * is optional in the type of its group, so `required` is `false`.
 */
export function bodyGroupMember(name: string): Parameter {
  return { name, type: unresolvedMemberType(), required: false, description: undefined };
}

/**
 * Record the label `operationContext` of the operation of the body group
 * `group`: the `operationId` as written, or the method and the path. The
 * warning of `settleBodyGroupMembers` names the operation by that label.
 */
export function recordBodyGroup(group: ParameterGroup, operationContext: string): void {
  bodyGroupOperations.set(group, operationContext);
}

/**
 * Keep the limits of a member those of its type. Only a member whose field
 * is written as a pointer into a component has limits of its own: the pass
 * that settles the pointer gives them to each site that holds the type
 * (`alignSiteLimits` in `schema-pointers.ts`), between the two calls of
 * `settleBodyGroupMembers`. When the second call gives the member another
 * type, the limits follow that type. A member without limits gets none.
 */
function alignMemberLimits(member: Parameter): void {
  if (member.constraints === undefined) return;
  let bare = member.type;
  while (bare.kind === 'nullable') bare = bare.inner;
  const limits = typeRefConstraints(bare);
  if (limits) member.constraints = { ...limits };
  else delete member.constraints;
}

/**
 * Give each member of each body group the type and the doc text of the
 * field of the request body that it names (`declaredBodyField`). A body
 * group is a group with `kind: 'body'` (`ParameterGroup.kind`). The members
 * of a group of `x-mutually-exclusive-parameter-groups` are parameters of
 * the operation, and each has its type already. `models` holds each model
 * that a body of `services` can name.
 *
 * A member that names no field of the body gets the type `string` and no
 * doc text. That occurs when no variant of the body declares the name, and
 * when the operation has no `requestBody`. With `report`, the function then
 * prints one warning for the member: an SDK with that member can send a
 * value that the API does not read.
 */
export function settleBodyGroupMembers(
  services: readonly Service[],
  models: readonly Model[],
  { report }: { report: boolean },
): void {
  let byName: Map<string, Model> | undefined;
  for (const service of services) {
    for (const op of service.operations) {
      for (const group of op.parameterGroups ?? []) {
        if (group.kind !== 'body') continue;
        const operationContext = bodyGroupOperations.get(group) ?? `${op.httpMethod.toUpperCase()} ${op.path}`;
        byName ??= new Map(models.map((model) => [model.name, model]));
        for (const variant of group.variants) {
          for (const member of variant.parameters) {
            const declared = declaredBodyField(op.requestBody, member.name, byName);
            member.type = declared?.field.type ?? unresolvedMemberType();
            member.description = declared?.field.description;
            alignMemberLimits(member);
            if (declared || !report) continue;
            console.warn(
              `[oagen] Warning: x-mutually-exclusive-body-groups.${group.name}.variants.${variant.name} ` +
                `references "${member.name}" in ${operationContext}, but the request body has no field of that name. ` +
                `Falling back to type: string.`,
            );
          }
        }
      }
    }
  }
}
