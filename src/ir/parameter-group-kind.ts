import type { Operation, Parameter, ParameterGroup } from './types.js';

/**
 * Whether a parameter array of the operation holds the object `member`. The
 * parser puts the objects of those arrays into the variants of a group of
 * `x-mutually-exclusive-parameter-groups`. A member of a group of
 * `x-mutually-exclusive-body-groups` is an object of its own: no array holds
 * it.
 */
function isListedParameter(op: Operation, member: Parameter): boolean {
  const lists = [op.pathParams, op.queryParams, op.bodyOwnedQueryParams, op.headerParams, op.cookieParams];
  return lists.some((list) => list?.includes(member));
}

/**
 * Whether `member` of the group `group` of the operation `op` names a field
 * of the request body. When it does not, it is a parameter of the operation.
 *
 * `ParameterGroup.kind` gives the answer: each member of a group with the
 * kind `'body'` is a field of the body, and each member of a group with the
 * kind `'parameter'` is a parameter. The parser writes that key in each
 * group. So the answer does not change when the IR is written to JSON and
 * read again, and the name of the member is not a part of it: a query
 * parameter and a field of a variant can have one name.
 *
 * A group without the key is a group of an IR that an older version of the
 * parser wrote, or of an IR built by hand. Only the objects tell the two
 * kinds apart then (`isListedParameter`): a member that is the same object as
 * a parameter of `op` is a parameter, and each other member is a field of
 * the body. Such an IR that does not share the objects has no parameter in a
 * group. A group with a kind that is not one of the two is read in the same
 * way.
 *
 * Example: `lookup: { by_q: [q] }` is a group of
 * `x-mutually-exclusive-parameter-groups`, and `q` is a query parameter. The
 * parser gives the group `kind: 'parameter'`, and the result is `false` for
 * `q`, before and after a trip through JSON. Without the key, the result is
 * `false` before the trip and `true` after it.
 */
export function isBodyGroupMember(op: Operation, group: ParameterGroup, member: Parameter): boolean {
  if (group.kind === 'body') return true;
  if (group.kind === 'parameter') return false;
  return !isListedParameter(op, member);
}
