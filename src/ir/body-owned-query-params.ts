import { sharedBodyFieldNames } from './body-field.js';
import { inOperationKeyOrder } from './operation-key-order.js';
import { isBodyGroupMember } from './parameter-group-kind.js';
import type { HttpMethod, Model, Operation, Parameter } from './types.js';

/**
 * The two lists that hold the query parameters of an operation,
 * `Operation.queryParams` and `Operation.bodyOwnedQueryParams`, and the
 * order of those parameters in the document (`Operation.queryParamOrder`).
 *
 * A document can declare one name as a query parameter and as a property of
 * the request body. That is one value with two places. On a method that
 * sends a body, the value goes in the body only: the parser puts the
 * parameter in `bodyOwnedQueryParams`, and an emitter does not write it into
 * the URL. The parser reads the schema of the body for that
 * (`collectBodyPropertyNames` in `parser/operations.ts`).
 *
 * The public-client surface narrows a body after the parser read it
 * (`toPublicClientSurface`). It has the models and not the schema. So it
 * asks the models which names changed (`bodyOwnedQueryParamNames`), and it
 * moves only the parameters with those names (`splitQueryParams`). The
 * parser and the surface write the two lists and the order key through this
 * module, so a parameter that moves gets its place in the document.
 */

/** The methods whose request body carries the fields of the operation. Each other method keeps each query parameter. */
export const BODY_CARRYING_METHODS: ReadonlySet<HttpMethod> = new Set<HttpMethod>(['post', 'put', 'patch']);

/** The two lists of query parameters of an operation, with the trace of their order (`Operation.queryParamOrder`). */
export interface QueryParamLists {
  queryParams: Parameter[];
  /** Absent when the body owns no query parameter. */
  bodyOwnedQueryParams?: Parameter[];
  /** Present only when each of the two lists has a parameter. */
  queryParamOrder?: string[];
}

/**
 * Each query parameter of the operation, in the order of the document: the
 * parameters of `queryParams` and of `bodyOwnedQueryParams`.
 * `Operation.queryParamOrder` gives the place of each name. Without that
 * key, the order is `queryParams` and then `bodyOwnedQueryParams`. That is
 * the order of the document when one of the two lists is empty, and the
 * order that an IR of an older version of the parser can give.
 *
 * A parameter whose name is not in the key comes after the parameters whose
 * names are in it, in that same order of the two lists.
 */
export function documentQueryParams(
  op: Pick<Operation, 'queryParams' | 'bodyOwnedQueryParams' | 'queryParamOrder'>,
): Parameter[] {
  const all = [...op.queryParams, ...(op.bodyOwnedQueryParams ?? [])];
  const order = op.queryParamOrder;
  if (!order) return all;
  const places = new Map(order.map((name, index) => [name, index]));
  const placeOf = (param: Parameter): number => places.get(param.name) ?? order.length;
  // `sort` is stable, so two parameters without a place keep their order.
  return all.sort((a, b) => placeOf(a) - placeOf(b));
}

/**
 * The two lists for the query parameters `all`, which are in the order of
 * the document (`documentQueryParams`). `owns` says which parameters the
 * body owns. Each list keeps the order of the document, and
 * `queryParamOrder` is there only when each list has a parameter.
 */
export function queryParamLists(all: readonly Parameter[], owns: (param: Parameter) => boolean): QueryParamLists {
  const owned = new Set(all.filter(owns));
  const queryParams = all.filter((param) => !owned.has(param));
  if (owned.size === 0) return { queryParams };
  const bodyOwnedQueryParams = all.filter((param) => owned.has(param));
  if (queryParams.length === 0) return { queryParams, bodyOwnedQueryParams };
  return { queryParams, bodyOwnedQueryParams, queryParamOrder: all.map((param) => param.name) };
}

/**
 * The operation with `lists` as its lists of query parameters. Each key has
 * the place that the parser gives it (`inOperationKeyOrder`):
 * `bodyOwnedQueryParams` after `queryParams`, and `queryParamOrder` after
 * the two. So the JSON text of an operation does not depend on who wrote
 * the lists.
 */
function withQueryParamLists(op: Operation, lists: QueryParamLists): Operation {
  const { queryParamOrder: _order, ...rest } = op;
  const next: Operation = { ...rest, queryParams: lists.queryParams };
  // The parser writes the key `bodyOwnedQueryParams` in each operation, with no value when the body owns no parameter.
  if (lists.bodyOwnedQueryParams || 'bodyOwnedQueryParams' in op)
    next.bodyOwnedQueryParams = lists.bodyOwnedQueryParams;
  if (lists.queryParamOrder) next.queryParamOrder = lists.queryParamOrder;
  return inOperationKeyOrder(next);
}

/**
 * The operation with `queryParamOrder` as its two lists give it now. A
 * reader that removes a parameter from `queryParams` or from
 * `bodyOwnedQueryParams` asks this function then: the public-client surface
 * removes each query parameter with a name of `omitFields`.
 *
 * The key loses each name that no parameter of the two lists has, and the
 * key leaves when one of the two lists is empty (`queryParamLists`). An
 * operation without the key gets none: the two lists then have no trace of
 * the order of the document. The result is `op` itself when the key does
 * not change.
 *
 * Example: `queryParams` is `[q]`, `bodyOwnedQueryParams` is `[name]`, and
 * the key is `['q', 'secret', 'name']` because a reader removed `secret`.
 * The result has the key `['q', 'name']`. When the reader removes `name`
 * too, the result has no key.
 */
export function settleQueryParamOrder(op: Operation): Operation {
  const order = op.queryParamOrder;
  if (order === undefined) return op;
  const owned = new Set(op.bodyOwnedQueryParams ?? []);
  const next = queryParamLists(documentQueryParams(op), (param) => owned.has(param)).queryParamOrder;
  if (next && next.length === order.length && next.every((name, index) => name === order[index])) return op;
  const { queryParamOrder: _order, ...rest } = op;
  return inOperationKeyOrder(next ? { ...rest, queryParamOrder: next } : rest);
}

/**
 * The operation with each query parameter in the list that `owns` gives it.
 * `owns` gets the parameter, and whether `bodyOwnedQueryParams` holds it
 * now. A parameter that moves has the same object in the other list, at its
 * place in the document (`documentQueryParams`), and `queryParamOrder`
 * follows the two lists (`queryParamLists`).
 *
 * The result is `op` itself when no parameter moves. So an operation whose
 * parameters all stay keeps its lists, its order and its objects.
 */
export function splitQueryParams(op: Operation, owns: (param: Parameter, owned: boolean) => boolean): Operation {
  const ownedNow = new Set(op.bodyOwnedQueryParams ?? []);
  const all = documentQueryParams(op);
  const ownedNext = new Set(all.filter((param) => owns(param, ownedNow.has(param))));
  if (all.every((param) => ownedNext.has(param) === ownedNow.has(param))) return op;
  return withQueryParamLists(
    op,
    queryParamLists(all, (param) => ownedNext.has(param)),
  );
}

/**
 * The names of the members of the groups of
 * `x-mutually-exclusive-parameter-groups` of the operation. A parameter in
 * such a group stays a parameter: the extension names it as one, and an
 * emitter sends a group in the body on a method that sends a body. A member
 * of a group of `x-mutually-exclusive-body-groups` is a field of the body,
 * and its name is not in the result (`isBodyGroupMember`).
 */
export function groupedParameterNames(op: Operation): Set<string> {
  const names = new Set<string>();
  for (const group of op.parameterGroups ?? []) {
    for (const variant of group.variants) {
      for (const member of variant.parameters) {
        if (!isBodyGroupMember(op, group, member)) names.add(member.name);
      }
    }
  }
  return names;
}

/**
 * The names that the request body of the operation can take from the query
 * parameters, as the models give them.
 *
 * A name is in the result when three conditions are true:
 *
 * - The method sends a body (`BODY_CARRYING_METHODS`). A `GET` or a `DELETE`
 *   keeps each query parameter.
 * - Each value of the body has a field of that name
 *   (`sharedBodyFieldNames`). A name that only one variant of a union has is
 *   not such a name: a value of another variant has no place for it.
 * - No group of `x-mutually-exclusive-parameter-groups` names it
 *   (`groupedParameterNames`).
 *
 * These are the conditions of the parser, with one difference. The parser
 * reads the schema of the body, and this function reads the models. The two
 * agree for a body that is a model with properties of its own, and for a
 * union of such models. They do not agree for each body
 * (`sharedBodyFieldNames`). So the parser does not ask this function, and
 * the result does not say where a parameter of the document is.
 *
 * The public-client surface asks this function two times, for the body of
 * the document and for the narrowed body, and it moves a parameter only
 * when the answer for its name changes. A body that the models do not read
 * as the schema does gives the same answer the two times while it is the
 * body, and the parameter then stays where the parser put it. The limit of
 * that rule is in `followBodyOwnedQueryParams` of `public-client.ts`.
 *
 * Example: `POST /pets` has the body `oneOf: [Dog, Cat]` and the query
 * parameters `name` and `breed`. The two models declare `name`, and only
 * `Dog` declares `breed`. The result holds `name`. For the body
 * `oneOf: [Dog]` it holds `name` and `breed`: the answer for `breed`
 * changes.
 */
export function bodyOwnedQueryParamNames(op: Operation, models: ReadonlyMap<string, Model>): Set<string> {
  if (!BODY_CARRYING_METHODS.has(op.httpMethod)) return new Set();
  const grouped = groupedParameterNames(op);
  return new Set([...sharedBodyFieldNames(op.requestBody, models)].filter((name) => !grouped.has(name)));
}
