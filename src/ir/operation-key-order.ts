import type { Operation } from './types.js';

/**
 * The order of the keys of an `Operation`, as the JSON text of the IR has
 * them. One list decides that order for the two places that write an
 * operation:
 *
 * - The parser builds each operation through `inOperationKeyOrder`
 *   (`buildOperation` in `parser/operations.ts`). It adds `callbacks` later,
 *   when each webhook has a name, so `callbacks` is the last key.
 * - The public-client surface writes each operation that it changes through
 *   the same function (`toPublicClientSurface`). A pass of that run can add
 *   a key that the operation of the document does not have. For example,
 *   the run reads `requestBodyDescription` again when it drops the media
 *   type that `requestBody` was read from. Such a key is then in the place
 *   that the parser gives it, and not in the last place.
 *
 * So a key of an operation has one place: in the IR of the parser, and on
 * the surface.
 *
 * The type makes the list complete: a key of `Operation` that is absent
 * here stops the type check. To add a key to `Operation`, add it here in
 * the place that it must have in the JSON text.
 */
const OPERATION_KEYS: Record<keyof Operation, true> = {
  name: true,
  operationId: true,
  summary: true,
  description: true,
  externalDocs: true,
  httpMethod: true,
  path: true,
  servers: true,
  pathParams: true,
  queryParams: true,
  bodyOwnedQueryParams: true,
  queryParamOrder: true,
  headerParams: true,
  cookieParams: true,
  requestBody: true,
  requestBodyEncoding: true,
  requestBodyContentType: true,
  requestBodyRequired: true,
  requestBodyDescription: true,
  requestBodyContentTypes: true,
  requestBodyContents: true,
  response: true,
  responseHeaders: true,
  responseContentTypes: true,
  responseContents: true,
  responseDescription: true,
  responseStatusCode: true,
  successResponses: true,
  errors: true,
  defaultResponse: true,
  rangeResponses: true,
  pagination: true,
  injectIdempotencyKey: true,
  deprecated: true,
  async: true,
  security: true,
  parameterGroups: true,
  tags: true,
  extensions: true,
  callbacks: true,
};

/** Each key of an `Operation`, in the order of the JSON text of the IR. */
export const OPERATION_KEY_ORDER: readonly (keyof Operation)[] = Object.keys(OPERATION_KEYS) as (keyof Operation)[];

const PLACE_OF = new Map<string, number>(OPERATION_KEY_ORDER.map((key, place) => [key, place]));

/**
 * The operation with its keys in the order of `OPERATION_KEY_ORDER`. The
 * values do not change, and a key with the value `undefined` stays a key.
 * An operation that has its keys in that order is returned as it is, the
 * same object.
 *
 * A key that the list does not have stays behind the key that it follows.
 * An object that is not typed as an `Operation` can have such a key.
 *
 * Example: a pass makes `{ ...operation, requestBodyDescription }` from an
 * operation without that key, so the key is the last one. The result of
 * this function has it after `requestBodyRequired`.
 */
export function inOperationKeyOrder(operation: Operation): Operation {
  const keys = Object.keys(operation);
  let place = -1;
  let ordered = true;
  const places = keys.map((key) => {
    const own = PLACE_OF.get(key);
    if (own !== undefined) {
      if (own < place) ordered = false;
      place = own;
    }
    return place;
  });
  if (ordered) return operation;
  const values = operation as unknown as Record<string, unknown>;
  // `sort` is stable, so the keys with one place keep their order: a key of
  // the list, and then each key that follows it and that the list does not have.
  const sorted = keys.map((key, index) => ({ key, place: places[index] })).sort((a, b) => a.place - b.place);
  return Object.fromEntries(sorted.map(({ key }) => [key, values[key]])) as unknown as Operation;
}
