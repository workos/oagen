import { describe, it, expect } from 'vitest';
import { planOperation, resolveResponseModelName } from '../../src/engine/operation-plan.js';
import type { Operation } from '../../src/ir/types.js';

function makeOp(overrides: Partial<Operation> = {}): Operation {
  return {
    name: 'test',
    httpMethod: 'get',
    path: '/test',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'string' },
    errors: [],
    injectIdempotencyKey: false,
    ...overrides,
  };
}

describe('planOperation', () => {
  it('DELETE operation', () => {
    const plan = planOperation(makeOp({ httpMethod: 'delete' }));
    expect(plan).toMatchInlineSnapshot(`
      {
        "hasBody": false,
        "hasQueryParams": false,
        "isArrayResponse": false,
        "isAsync": true,
        "isDelete": true,
        "isIdempotentPost": false,
        "isModelResponse": false,
        "isPaginated": false,
        "operation": {
          "errors": [],
          "headerParams": [],
          "httpMethod": "delete",
          "injectIdempotencyKey": false,
          "name": "test",
          "path": "/test",
          "pathParams": [],
          "queryParams": [],
          "response": {
            "kind": "primitive",
            "type": "string",
          },
        },
        "paginatedItemModelName": null,
        "pathParamsInOptions": false,
        "responseModelName": null,
      }
    `);
  });

  it('GET with model response', () => {
    const plan = planOperation(makeOp({ response: { kind: 'model', name: 'Organization' } }));
    expect(plan).toMatchInlineSnapshot(`
      {
        "hasBody": false,
        "hasQueryParams": false,
        "isArrayResponse": false,
        "isAsync": true,
        "isDelete": false,
        "isIdempotentPost": false,
        "isModelResponse": true,
        "isPaginated": false,
        "operation": {
          "errors": [],
          "headerParams": [],
          "httpMethod": "get",
          "injectIdempotencyKey": false,
          "name": "test",
          "path": "/test",
          "pathParams": [],
          "queryParams": [],
          "response": {
            "kind": "model",
            "name": "Organization",
          },
        },
        "paginatedItemModelName": null,
        "pathParamsInOptions": false,
        "responseModelName": "Organization",
      }
    `);
  });

  it('POST with body and injectIdempotencyKey', () => {
    const plan = planOperation(
      makeOp({
        httpMethod: 'post',
        injectIdempotencyKey: true,
        requestBody: { kind: 'model', name: 'CreateOrgPayload' },
        response: { kind: 'model', name: 'Organization' },
      }),
    );
    expect(plan).toMatchInlineSnapshot(`
      {
        "hasBody": true,
        "hasQueryParams": false,
        "isArrayResponse": false,
        "isAsync": true,
        "isDelete": false,
        "isIdempotentPost": true,
        "isModelResponse": true,
        "isPaginated": false,
        "operation": {
          "errors": [],
          "headerParams": [],
          "httpMethod": "post",
          "injectIdempotencyKey": true,
          "name": "test",
          "path": "/test",
          "pathParams": [],
          "queryParams": [],
          "requestBody": {
            "kind": "model",
            "name": "CreateOrgPayload",
          },
          "response": {
            "kind": "model",
            "name": "Organization",
          },
        },
        "paginatedItemModelName": null,
        "pathParamsInOptions": false,
        "responseModelName": "Organization",
      }
    `);
  });

  it('single path param, no body/query → pathParamsInOptions false', () => {
    const plan = planOperation(
      makeOp({
        pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      }),
    );
    expect(plan.pathParamsInOptions).toBe(false);
  });

  it('single path param + body → pathParamsInOptions true', () => {
    const plan = planOperation(
      makeOp({
        pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
        requestBody: { kind: 'model', name: 'UpdatePayload' },
      }),
    );
    expect(plan.pathParamsInOptions).toBe(true);
  });

  it('single path param + query → pathParamsInOptions true', () => {
    const plan = planOperation(
      makeOp({
        pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
        queryParams: [{ name: 'limit', type: { kind: 'primitive', type: 'integer' }, required: false }],
      }),
    );
    expect(plan.pathParamsInOptions).toBe(true);
  });

  it('multiple path params → pathParamsInOptions true', () => {
    const plan = planOperation(
      makeOp({
        pathParams: [
          { name: 'org_id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'user_id', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      }),
    );
    expect(plan.pathParamsInOptions).toBe(true);
  });

  it('paginated operation', () => {
    const plan = planOperation(
      makeOp({
        pagination: {
          strategy: 'cursor',
          param: 'after',
          dataPath: 'data',
          itemType: { kind: 'model', name: 'Organization' },
        },
        response: { kind: 'model', name: 'OrganizationList' },
      }),
    );
    expect(plan.isPaginated).toBe(true);
    expect(plan.responseModelName).toBe('OrganizationList');
    expect(plan.paginatedItemModelName).toBe('Organization');
  });

  it('paginated operation with non-model itemType → null paginatedItemModelName', () => {
    const plan = planOperation(
      makeOp({
        pagination: {
          strategy: 'cursor',
          param: 'after',
          dataPath: 'data',
          itemType: { kind: 'primitive', type: 'string' },
        },
        response: { kind: 'model', name: 'StringList' },
      }),
    );
    expect(plan.isPaginated).toBe(true);
    expect(plan.paginatedItemModelName).toBeNull();
  });

  it('non-paginated operation → null paginatedItemModelName', () => {
    const plan = planOperation(makeOp({ response: { kind: 'model', name: 'Organization' } }));
    expect(plan.isPaginated).toBe(false);
    expect(plan.paginatedItemModelName).toBeNull();
  });

  it('array response extracts inner model name', () => {
    const plan = planOperation(
      makeOp({
        response: { kind: 'array', items: { kind: 'model', name: 'User' } },
      }),
    );
    expect(plan.responseModelName).toBe('User');
    expect(plan.isModelResponse).toBe(true);
    expect(plan.isArrayResponse).toBe(true);
  });

  it('unpaginated array-of-model response → isArrayResponse true', () => {
    const plan = planOperation(
      makeOp({
        response: { kind: 'array', items: { kind: 'model', name: 'Secret' } },
      }),
    );
    expect(plan.isArrayResponse).toBe(true);
    expect(plan.isPaginated).toBe(false);
  });

  it('paginated operation with array response → isArrayResponse false', () => {
    const plan = planOperation(
      makeOp({
        pagination: {
          strategy: 'cursor',
          param: 'after',
          dataPath: 'data',
          itemType: { kind: 'model', name: 'Organization' },
        },
        response: { kind: 'array', items: { kind: 'model', name: 'Organization' } },
      }),
    );
    expect(plan.isPaginated).toBe(true);
    // Paginated responses use the pagination wrapper, not raw arrays.
    expect(plan.isArrayResponse).toBe(false);
  });

  it('single-model response → isArrayResponse false', () => {
    const plan = planOperation(makeOp({ response: { kind: 'model', name: 'Organization' } }));
    expect(plan.isArrayResponse).toBe(false);
  });

  it('array of primitives → isArrayResponse false (no model to deserialize)', () => {
    const plan = planOperation(
      makeOp({
        response: { kind: 'array', items: { kind: 'primitive', type: 'string' } },
      }),
    );
    expect(plan.isArrayResponse).toBe(false);
  });

  it('nullable response extracts inner model name', () => {
    const plan = planOperation(
      makeOp({
        response: { kind: 'nullable', inner: { kind: 'model', name: 'Session' } },
      }),
    );
    expect(plan.responseModelName).toBe('Session');
    expect(plan.isModelResponse).toBe(true);
  });

  it('union response extracts first model variant', () => {
    const plan = planOperation(
      makeOp({
        response: {
          kind: 'union',
          variants: [
            { kind: 'primitive', type: 'string' },
            { kind: 'model', name: 'Connection' },
          ],
        },
      }),
    );
    expect(plan.responseModelName).toBe('Connection');
    expect(plan.isModelResponse).toBe(true);
  });

  it('primitive response → null responseModelName', () => {
    const plan = planOperation(
      makeOp({
        response: { kind: 'primitive', type: 'boolean' },
      }),
    );
    expect(plan.responseModelName).toBeNull();
    expect(plan.isModelResponse).toBe(false);
  });

  it('enum response → null responseModelName', () => {
    const plan = planOperation(
      makeOp({
        response: { kind: 'enum', name: 'Status' },
      }),
    );
    expect(plan.responseModelName).toBeNull();
    expect(plan.isModelResponse).toBe(false);
  });

  it('async defaults to true when not set', () => {
    const plan = planOperation(makeOp());
    expect(plan.isAsync).toBe(true);
  });

  it('respects async: false', () => {
    const plan = planOperation(makeOp({ async: false }));
    expect(plan.isAsync).toBe(false);
  });

  it('respects async: true', () => {
    const plan = planOperation(makeOp({ async: true }));
    expect(plan.isAsync).toBe(true);
  });
});

describe('resolveResponseModelName', () => {
  // This test held the opposite rule before: null for DELETE regardless of
  // the response type. That rule dropped the body of each DELETE operation
  // that declares one.
  it('returns the model for DELETE when the response declares one', () => {
    expect(resolveResponseModelName(makeOp({ httpMethod: 'delete', response: { kind: 'model', name: 'Foo' } }))).toBe(
      'Foo',
    );
  });
});

// A `$ref` to a component that admits `null` is `nullable<model>` wherever it
// stands (#615) — an array's items, a union's variant, a pagination item type
// — and the plan reads the model through that wrapper, as it already read a
// nullable response.
describe('planOperation with nullable items (#615)', () => {
  it('unpaginated array of `nullable<model>` → isArrayResponse true, with the model name', () => {
    const plan = planOperation(
      makeOp({
        response: { kind: 'array', items: { kind: 'nullable', inner: { kind: 'model', name: 'PetOwner' } } },
      }),
    );
    expect(plan.isArrayResponse).toBe(true);
    expect(plan.responseModelName).toBe('PetOwner');
    expect(plan.isModelResponse).toBe(true);
  });

  it('nullable array of `nullable<model>` → the same', () => {
    const plan = planOperation(
      makeOp({
        response: {
          kind: 'nullable',
          inner: { kind: 'array', items: { kind: 'nullable', inner: { kind: 'model', name: 'PetOwner' } } },
        },
      }),
    );
    expect(plan.responseModelName).toBe('PetOwner');
    expect(plan.isModelResponse).toBe(true);
    // Not a bare `type: array` response: emitters read the wrapper from `op.response`.
    expect(plan.isArrayResponse).toBe(false);
  });

  it('array of `nullable<primitive>` → isArrayResponse false, no model', () => {
    const plan = planOperation(
      makeOp({
        response: { kind: 'array', items: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } } },
      }),
    );
    expect(plan.isArrayResponse).toBe(false);
    expect(plan.responseModelName).toBeNull();
  });

  it('paginated list whose itemType is `nullable<model>` → paginatedItemModelName set', () => {
    const plan = planOperation(
      makeOp({
        pagination: {
          strategy: 'cursor',
          param: 'after',
          dataPath: 'data',
          itemType: { kind: 'nullable', inner: { kind: 'model', name: 'PetOwner' } },
        },
        response: { kind: 'model', name: 'PetOwnerList' },
      }),
    );
    expect(plan.isPaginated).toBe(true);
    expect(plan.paginatedItemModelName).toBe('PetOwner');
    expect(plan.responseModelName).toBe('PetOwnerList');
    expect(plan.isArrayResponse).toBe(false);
  });

  it('union whose only model variant is `nullable<model>` → that model', () => {
    const plan = planOperation(
      makeOp({
        response: {
          kind: 'union',
          variants: [
            { kind: 'primitive', type: 'string' },
            { kind: 'nullable', inner: { kind: 'model', name: 'PetOwner' } },
          ],
        },
      }),
    );
    expect(plan.responseModelName).toBe('PetOwner');
  });
});

describe('a DELETE operation that declares a response body', () => {
  it('has the model of that body', () => {
    const plan = planOperation(
      makeOp({ httpMethod: 'delete', response: { kind: 'model', name: 'DeleteVaultKeyResponse' } }),
    );
    expect(plan.isDelete).toBe(true);
    expect(plan.responseModelName).toBe('DeleteVaultKeyResponse');
    expect(plan.isModelResponse).toBe(true);
  });

  it('has that model under a nullable wrapper', () => {
    const op = makeOp({
      httpMethod: 'delete',
      response: { kind: 'nullable', inner: { kind: 'model', name: 'Role' } },
    });
    expect(resolveResponseModelName(op)).toBe('Role');
    expect(planOperation(op).isModelResponse).toBe(true);
  });

  it('has no model when the response declares none', () => {
    const plan = planOperation(makeOp({ httpMethod: 'delete', response: { kind: 'primitive', type: 'unknown' } }));
    expect(plan.isDelete).toBe(true);
    expect(plan.responseModelName).toBeNull();
    expect(plan.isModelResponse).toBe(false);
  });
});
